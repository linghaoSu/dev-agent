import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { promisify } from "node:util";
import { GitLabClient } from "../packages/gitlab/src/index.ts";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { commitsTls, gitHttp } from "../fixtures/docker-issue-plan/gitlab.mts";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import { taskForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { projectCapacityDelay } from "../apps/server/src/project-capacity.ts";
import { registerDockerGeminiReviewGateway } from "../apps/server/src/http/gateway-proxy.ts";
import { cancelTaskIfActive } from "../apps/server/src/http/task-enqueue.ts";
import { buildIssueRunnerContextReuse, buildMergeRequestRunnerContextReuse, rerunTask } from "../apps/server/src/http/task-rerun.ts";
import { formatGitLabTaskNote, GitLabReporter, type ReviewReportOutcome } from "../apps/server/src/reporter.ts";
import { reconcileProcessTasks, reconcileReportRetries } from "../apps/server/src/reconciliation.ts";
import {
  scheduleClaimedQueuedStatusNote,
  needsTerminalStatusNoteRecovery,
  scheduleTerminalStatusNoteUpdate,
  terminalStatusNoteFallbackReason,
  terminalStatusNotePendingMessage,
  type StatusReporter,
  type TerminalStatusReporter,
} from "../apps/server/src/status-note.ts";
import {
  runCredentialScopeGate,
  CREDENTIAL_SCOPE_RETRY_LIMIT,
  CREDENTIAL_SCOPE_RETRY_MS,
  type CredentialScopeGateOutcome,
} from "../apps/server/src/credential-gate.ts";
import { InMemoryStore, type CreateTaskInput, type RunPreferenceScope } from "../apps/server/src/store.ts";
import { createCopilotCredentialDelivery, createCredentialDeliveryRegistry, createCustomCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { resetMirrorDegradedForTests } from "../apps/server/src/run-preference.ts";
import { payloadWithoutProviderPreResolved, providerResolvedFromTask } from "../apps/server/src/provider-config.ts";
import { CopilotAuthManager } from "../apps/server/src/provider-auth.ts";
import { createWorkerPreparationDependencies, type WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { WorkspaceProvider, type PublishVerifiedRebaseInput } from "../apps/server/src/workspace.ts";
import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import type { SubstrateActorService } from "../apps/server/src/runtime/substrate/actor-service.ts";
import type { SubstrateReviewInput } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { isPinnedSubstrateReview, payloadWithSubstrateReview } from "../apps/server/src/runner-route.ts";
import { createEnforceWorker, defaultTaskHandlers, type HoverPrewarmTestHook } from "./helpers/enforce-worker.ts";
import { changeNoticeDir } from "../apps/server/src/modules/project-profile/change-notice.ts";
import type { AgentTaskHandler, TaskPrecheck } from "../apps/server/src/ports/task-handler.ts";
import { ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import { createTaskQueue, type TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { tryAcquireWorkspaceLease } from "../apps/server/src/workspace-lease.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import { readTaskPlanEffect, taskExecutionEvidence } from "../apps/server/src/task-execution-evidence.ts";
import { CODEX_USAGE_V2_LOG, codexUsageBaselineLog, createTaskRedactor, parseAgentTokenUsage } from "../packages/shared/src/index.ts";
import type { AgentLog, AgentName, Task } from "../packages/shared/src/index.ts";
import { defaultReviewViewHoverConfig, type AppConfig } from "../apps/server/src/config.ts";
import type { CredentialAuditRecord } from "../apps/server/src/credential-scope.ts";

type IsAny<T> = 0 extends (1 & T) ? true : false;
type IsEqual<Actual, Expected> =
  (<T>() => T extends Actual ? 1 : 2) extends (<T>() => T extends Expected ? 1 : 2)
    ? (<T>() => T extends Expected ? 1 : 2) extends (<T>() => T extends Actual ? 1 : 2) ? true : false
    : false;
type ReportStatusField = Task["reportStatus"];
type ReportStatusIsNotAny = IsAny<ReportStatusField> extends true ? false : true;
type ReportStatusHasExactUnion = IsEqual<
  ReportStatusField,
  "PENDING" | "SENDING" | "RETRY_SCHEDULED" | "REPORTED" | "FAILED_FINAL" | "SUPPRESSED" | undefined
>;
const reportStatusIsNotAny: ReportStatusIsNotAny = true;
const reportStatusHasExactUnion: ReportStatusHasExactUnion = true;
void reportStatusIsNotAny;
void reportStatusHasExactUnion;

class DelayedLogStore extends InMemoryStore {
  activeWrites = 0;
  maxConcurrentWrites = 0;

  override async addLog(taskId: string, stream: AgentLog["stream"], message: string): Promise<AgentLog> {
    this.activeWrites += 1;
    this.maxConcurrentWrites = Math.max(this.maxConcurrentWrites, this.activeWrites);
    try {
      await new Promise((resolve) => setTimeout(resolve, message === "runner output 1" ? 20 : 1));
      return await super.addLog(taskId, stream, message);
    } finally {
      this.activeWrites -= 1;
    }
  }
}

class LateRunnerLogStore extends InMemoryStore {
  emitLateRunnerLog?: () => void;

  override async addLog(taskId: string, stream: AgentLog["stream"], message: string): Promise<AgentLog> {
    if (stream === "stdout" && message.includes("我误用 `pnpm test")) {
      await Promise.resolve();
      this.emitLateRunnerLog?.();
      await Promise.resolve();
    }
    if (stream === "stdout" && message.includes("修复计划如下")) {
      await Promise.resolve();
      await Promise.resolve();
    }
    return super.addLog(taskId, stream, message);
  }
}

class RejectingRunnerLogStore extends InMemoryStore {
  override async addLog(taskId: string, stream: AgentLog["stream"], message: string): Promise<AgentLog> {
    if (stream === "stdout" && message === "lost line") {
      throw new Error("database write failed");
    }
    return super.addLog(taskId, stream, message);
  }
}

class BindingSensitiveReportRetryQueue implements TaskQueueAdapter {
  readonly reportRetryJobs: Array<{ taskId: string; delayMs: number }> = [];

  async enqueue(_taskId: string): Promise<void> {
    return undefined;
  }

  async enqueueReportRetry(taskId: string, delayMs: number): Promise<void> {
    this.reportRetryJobs.push({ taskId, delayMs });
  }

  start(): void {
    return undefined;
  }

  async close(): Promise<void> {
    return undefined;
  }
}

function assertReportFields(task: Task): void {
  void task.reportStatus;
  void task.reportAttempts;
  void task.nextReportAt;
  void task.lastReportError;
}

async function checkPlanInboxAfterPush(store: InMemoryStore, task: Task, backend: "docker" | "substrate") {
  const [pending] = await store.listPendingPlanArtifacts();
  expect(pending).toMatchObject({
    artifact: { headSha: task.headSha, taskId: task.id },
    task: { id: task.id, headSha: task.headSha, status: "COMPLETED" },
  });
  expect(isPinnedSubstrateReview(pending!.task)).toBe(backend === "substrate");
  const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest!.iid);
  expect(lifecycle?.headSha).toBe(task.headSha);
  await store.upsertMergeRequestLifecycle({ ...lifecycle!, headSha: "d".repeat(40) });
  expect(await store.listPendingPlanArtifacts()).toEqual([]);
}

describe("Worker", () => {
  it.each([0, 1])("wakes a capacity waiter once on normal exit, even after a duplicate delivery (exit %i)", async exit => {
    const store = new InMemoryStore();
    const active = await store.createTask(createStatusInput());
    const waiting = await store.createTask({ ...createStatusInput(), dedupeSuffix: "waiting" });
    const retryAt = new Date(Date.now() + 30_000).toISOString();
    await store.updateTask(waiting.id, projectCapacityDelay(waiting.id, waiting.payload, {
      limit: 1, attempts: 2, excludedTriggers: [], retryAt,
    }));
    const enqueueTask = vi.fn(async () => undefined);
    const executePrompt = vi.fn(async () => exit);
    const worker = await createEnforceWorker(store, { ...createConfig(), taskQueueProjectConcurrency: 1 },
      { executePrompt } as unknown as DockerAgentRunner, undefined, { enqueueTask });
    const release = vi.spyOn(store, "releaseProjectSlot");
    await worker.processTask(active.id);
    await worker.processTask(active.id);
    expect((await store.getTask(active.id))?.status).toBe(exit ? "FAILED" : "COMPLETED");
    expect(executePrompt).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(enqueueTask).toHaveBeenCalledWith(waiting.id, { delayMs: 1, projectSlotHandoff: true });
    const next = (await store.getTask(waiting.id))!;
    expect(next.status).toBe("PENDING");
    expect(Date.parse(next.processAfter!)).toBeLessThanOrEqual(Date.now());
    expect(taskForOperatorApi(next).waitingReason).toBe("project_capacity");
  });

  it("backs off one project, lets another run and survives cancellation, a lost timer and duplicate deliveries", async () => {
    const store = new InMemoryStore();
    const input = createStatusInput();
    const active = await store.createTask({ ...input, dedupeSuffix: "active" });
    const cancelled = await store.createTask({ ...input, dedupeSuffix: "cancelled" });
    const next = await store.createTask({ ...input, dedupeSuffix: "next", payload: { projectId: 456, projectConcurrency: 99 } });
    const other = await store.createTask({ ...input, project: { id: 456, pathWithNamespace: "other/project" } });
    await store.claimProcessTask({ taskId: active.id, runOwner: "active", workerPhase: "EXECUTING",
      now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString() });
    const executePrompt = vi.fn(async () => 0);
    const enqueueTask = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("queue unavailable"));
    const worker = await createEnforceWorker(store, { ...createConfig(), taskQueueProjectConcurrency: 1 },
      { executePrompt } as unknown as DockerAgentRunner, undefined, { enqueueTask });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // A duplicate delivery saw RUNNING immediately before the owner returned the task to the queue.
      vi.spyOn(store, "getTask").mockResolvedValueOnce({ ...next, status: "RUNNING" });
      await worker.processTask(next.id);
      const delayed = (await store.getTask(next.id))!;
      const firstDelay = Date.parse(delayed.processAfter!) - Date.now();
      expect(firstDelay).toBeGreaterThanOrEqual(1_600);
      expect(firstDelay).toBeLessThanOrEqual(2_400);
      expect(taskForOperatorApi(delayed)).toMatchObject({ status: "PENDING", waitingReason: "project_capacity" });
      expect(taskForOperatorApi(delayed).payload).not.toHaveProperty("projectCapacityWait");
      expect(payloadWithoutProviderPreResolved(delayed.payload)).not.toHaveProperty("projectCapacityWait");
      const restore = vi.fn(async () => undefined);
      await reconcileProcessTasks({ store, queue: { enqueue: restore } });
      expect(restore).toHaveBeenCalledWith(next.id, { delayMs: firstDelay });
      await worker.processTask(cancelled.id);
      expect(await cancelTaskIfActive(cancelled.id, store)).toBe(true);
      expect(taskForOperatorApi((await store.getTask(cancelled.id))!).waitingReason).toBeUndefined();
      await worker.processTask(other.id);
      expect(await store.getTask(other.id)).toMatchObject({ status: "COMPLETED" });
      vi.setSystemTime(new Date(delayed.processAfter!));
      await worker.processTask(next.id);
      const second = (await store.getTask(next.id))!;
      expect(Date.parse(second.processAfter!) - Date.now()).toBeGreaterThan(firstDelay);
      expect(executePrompt).toHaveBeenCalledOnce();
      expect(await cancelTaskIfActive(active.id, store)).toBe(true);
      vi.setSystemTime(new Date(second.processAfter!));
      await Promise.all([worker.processTask(cancelled.id), worker.processTask(active.id),
        worker.processTask(next.id), worker.processTask(next.id)]);
      expect(executePrompt).toHaveBeenCalledTimes(2);
      const completed = (await store.getTask(next.id))!;
      expect(completed.status).toBe("COMPLETED");
      expect(taskForOperatorApi(completed).waitingReason).toBeUndefined();
      expect((await store.getTask(cancelled.id))?.status).toBe("CANCELLED");
    } finally { vi.useRealTimers(); }
  });

  it.each([
    "docker", "docker-claim-lost", "docker-executing", "substrate", "reclaimed", "key",
    "docker-cancel", "substrate-cancel", "docker-unmetered", "substrate-unmetered", "docker-failed", "substrate-failed",
  ] as const)("runs an explicit read-only AGY Issue plan with an account (%s)", async backend => {
    const root = await mkdtemp(path.join(tmpdir(), "agy-issue-"));
    const artifactDir = path.join(root, "plans");
    try {
      const agent = "addon-agy";
      const headSha = "b".repeat(40);
      const store = new InMemoryStore();
      const issue = { iid: 7, title: "Plan CSV export" };
      const native = backend.startsWith("substrate") || backend === "reclaimed";
      const cancelAtPublication = backend.endsWith("-cancel");
      const credentialId = await seedEnforceCredential(store, { agent, method: backend === "key" ? "apikey" : "oauth",
        addonLoginMethod: backend === "key" ? undefined : "interactive" });
      const binding = await store.createCredentialBinding({ credentialId, runnerAgent: agent, targetKind: "system", boundByUserId: 1 });
      await writeCredentialMaterial(path.join(root, credentialId), agent, backend === "key" ? "apiKey" : "json",
        backend === "key" ? "synthetic-key" : JSON.stringify({ agyOAuth: "fixture-account" }));
      const triggerActor = { gitlabUserId: 42, username: "alice" };
      const task = await store.createTask({ ...createStatusInput(), agent, issue, trigger: "ISSUE_ASSIGNED_PLAN", triggerActor,
        command: { kind: "issue-plan", agent, instruction: "Check delimiters" }, payload: { providerRequest: { agent } } });
      const failed = backend.endsWith("-failed");
      const usage = failed || backend.endsWith("-unmetered") || backend === "key" ? undefined
        : { input_tokens: 252, cached_input_tokens: 24, output_tokens: 58 };
      if (backend === "reclaimed") {
        await store.updateTask(task.id, { status: "RUNNING", workerPhase: "EXECUTING", headSha,
          runOwner: "expired-worker", runClaimUntil: new Date(0).toISOString(),
          payload: { providerRequest: { agent }, runnerSubstrateReview: true, substrateIssueBranch: "main",
            providerResolved: { actual: "custom", gateway: "agy-native-oauth", model: "agy-default", credentialId,
              addonBindingId: binding.id } } });
        // The previous Worker wrote the usage frame before losing its claim.
        await store.addLog(task.id, "stdout", JSON.stringify({ type: "turn.completed", usage, thread_id: task.id }));
      }
      const markdown = "# Issue Plan\n\nVerify CSV export against the fixture data.";
      const dispatch = vi.fn<SubstrateReviewDispatcher["dispatch"]>(async () => failed
        ? { status: "failed", targetSha: headSha, stage: "agy-cli-exit", exitCode: 1 }
        : { status: "planned", targetSha: headSha, markdown, ...(usage && { activity: { steps: [], usage } }) });
      const executePrompt = vi.fn(async (_options: unknown, events: RunnerEvents) => {
        if (failed) {
          events.onStdout('{"type":"turn.failed","error":');
          events.onStdout('{"code":"agy-cli-exit"}}\n');
          return 1;
        }
        events.onStdout(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: markdown, usage }) + "\n");
        return 0;
      });
      const workspacePath = path.join(root, "checkout");
      const workspace = new WorkspaceProvider({ gitlabUrl: "https://gitlab.example", gitlabToken: "fixture",
        defaultBranch: "main", workspaceRoot: root });
      const prepareIssue = vi.fn(async () => {
        await mkdir(workspacePath);
        return { workspacePath, headSha };
      });
      const worker = await createEnforceWorker(store, { ...createConfig(), credentialsRoot: root,
        publicBaseUrl: "https://ci-agent.example", plannotatorExecutable: "plannotator", plannotatorMode: "local",
        plannotatorArtifactDir: artifactDir, codingAgentAddons: [{ id: agent, displayName: "AGY", operations: ["review"],
          login: ["apikey", "interactive"], image: "example.org/agy@sha256:" + "a".repeat(64),
          substrateGeminiImage: "example.org/agy-review@sha256:" + "b".repeat(64) }],
      }, { executePrompt, checkAuth: vi.fn(async () => 0) } as unknown as DockerAgentRunner, undefined, {
        substrateReview: native ? {
          supports: () => true, requiresPlan: () => true, modelProviderFor: () => "gemini-apikey", dispatch,
          resolveIssueHead: async () => ({ targetBranch: "main", targetSha: headSha }),
        } : undefined,
        workspaceProvider: { prepareIssue, prepareMergeRequest: vi.fn(), isWorkspaceDirty: vi.fn(),
          discardIssueWorkspace: workspace.discardIssueWorkspace.bind(workspace) },
        contextProvider: {
          getIssueContext: async () => ({
            taskId: task.id, contextSnapshotId: "agy-issue", trigger: task.trigger, selector: "issue-plan",
            issue: { ...issue, state: "opened", description: "Include headers." }, notes: [],
            contextFetchedAt: "2026-12-11T00:00:00Z", maxItems: 10, maxBytes: 1000, includedBytes: 0,
            truncated: false, omittedItemCount: 0, redaction: { applied: false, rules: [] },
          }),
          hasNewerRelevantIssueNote: async () => {
            if (cancelAtPublication) await cancelTaskIfActive(task.id, store);
            return false;
          },
        },
        plannotatorProxy: {
          startAnnotation: async () => ({ url: "https://ci-agent.example/plan", json: {} }),
        } as unknown as WorkerPreparationDependencies["plannotatorProxy"],
      });
      if (backend === "docker-executing") {
        await store.updateTask(task.id, { status: "RUNNING", workerPhase: "EXECUTING", headSha,
          runOwner: "expired-worker", runClaimUntil: new Date(0).toISOString(),
          payload: { providerRequest: { agent }, providerResolved: { actual: "default", nativeMethod: "oauth",
            credentialId, addonBindingId: binding.id } } });
        await worker.processTask(task.id);
        expect(await store.getTask(task.id)).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("停止自动重试") });
        expect(prepareIssue).not.toHaveBeenCalled();
        expect(executePrompt).not.toHaveBeenCalled();
        return;
      }
      if (backend === "docker-claim-lost") {
        // Lose only the reply to the real claim, after the credential gate but before any runner work.
        const claim = store.claimProcessTask.bind(store);
        vi.spyOn(store, "claimProcessTask").mockImplementationOnce(async input => {
          await claim(input);
          throw new Error("claim acknowledgement lost");
        });
        await expect(worker.processTask(task.id)).rejects.toThrow("claim acknowledgement lost");
        expect(await store.getTask(task.id)).toMatchObject({ status: "RUNNING", workerPhase: "PREPARING" });
        expect(prepareIssue).not.toHaveBeenCalled();
        expect(executePrompt).not.toHaveBeenCalled();
        await store.updateTask(task.id, { runClaimUntil: new Date(0).toISOString() });
        expect(await store.listRecoverableProcessTasks(new Date().toISOString())).toMatchObject([{ id: task.id }]);
      }
      await worker.processTask(task.id);
      const saved = (await store.getTask(task.id))!;
      const plan = await store.getIssuePlanArtifactForTask(task.id);
      expect(dispatch).toHaveBeenCalledTimes(native ? 1 : 0);
      expect(executePrompt, saved.errorMessage).toHaveBeenCalledTimes(backend.startsWith("docker") ? 1 : 0);
      const ledger = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", { credentialId });
      expect(ledger).toMatchObject(usage ? [{ agent, taskId: task.id, credentialId, usageActorGitlabUserId: triggerActor.gitlabUserId,
        inputTokens: 252, cachedInputTokens: 24, outputTokens: 58, totalTokens: 310 }] : []);
      const logs = await store.getLogs(task.id);
      expect(parseAgentTokenUsage(logs).samples).toHaveLength(usage ? 1 : 0);
      if (native) expect(logs.filter(log => log.stream === "stdout" && log.message.includes('"turn.completed"'))).toHaveLength(usage ? 1 : 0);
      if (failed) {
        expect(saved).toMatchObject({ status: "FAILED", errorMessage: "AGY CLI 非零退出，具体原因未知。" });
        expect(plan).toBeUndefined();
        const events = await store.listAuditEvents({ taskId: task.id, actions: ["execution_failure"] });
        expect(taskExecutionEvidence(task, events).failure).toEqual({ stage: "process", category: "agy-cli-exit", exitCode: 1 });
        return;
      }
      if (cancelAtPublication) {
        expect(saved.status, saved.errorMessage).toBe("CANCELLED");
        expect(prepareIssue).toHaveBeenCalledTimes(native ? 0 : 1);
        await expect(stat(workspacePath)).rejects.toMatchObject({ code: "ENOENT" });
        expect(plan).toBeUndefined();
        expect(await readdir(artifactDir)).toEqual([]);
        return;
      }
      if (backend === "key") {
        expect(saved.errorMessage).toContain("Google");
        expect(plan).toBeUndefined();
        return;
      }
      expect(saved.status, saved.errorMessage).toBe("COMPLETED");
      expect(providerResolvedFromTask(saved)?.credentialId).toBe(credentialId);
      expect(isPinnedSubstrateReview(saved)).toBe(native);
      const { authSource } = taskForOperatorApi(saved);
      expect(authSource).toMatchObject(native
        ? { actual: "custom", gateway: "agy-native-oauth", credentialId }
        : { actual: "default", nativeMethod: "oauth", credentialId });
      expect(authSource?.model).toBeUndefined();
      const launches = await store.listAuditEvents({ taskId: task.id, actions: ["credential_used"] });
      // A reclaimed run uses its existing provider stamp without recording another launch.
      expect(launches).toMatchObject(backend === "reclaimed" ? [] :
        [{ credentialId, actor: triggerActor, taskId: task.id, issueIid: issue.iid }]);
      if (!native) {
        expect(executePrompt.mock.calls[0]![0]).toMatchObject({ workspaceReadOnly: true, env: { DEV_AGENT_AGY_ISSUE_PLAN: "1" } });
      } else {
        expect(prepareIssue).not.toHaveBeenCalled();
        expect(providerResolvedFromTask(saved)?.gateway).toBe("agy-native-oauth");
      }
      expect(await readFile(plan!.sourcePath, "utf8")).toContain("Verify CSV export");
      expect(plan?.plannotatorJson).toEqual({ readOnly: true });
      expect(plan?.plannotatorUrl).toContain("/web/plans/" + plan!.id);
      expect(plan?.implementationTaskId).toBeUndefined();
      expect(await store.listProjectTasksByTrigger(task.project.id, "ISSUE_PLAN_APPROVED_IMPLEMENTATION", 10)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["apikey", "interactive", "unavailable"] as const)("pins the scoped AGY login for native review (%s)", async mode => {
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "agy-review-"));
    try {
      const agent = "addon-agy";
      const model = "gemini-3.8-flash";
      const headSha = "a".repeat(40);
      const store = new InMemoryStore();
      const method = mode === "apikey" ? "apikey" : "oauth";
      const credentialId = await seedEnforceCredential(store, { agent, method, addonLoginMethod: mode === "interactive" ? "interactive" : undefined });
      const binding = await store.createCredentialBinding({ credentialId, runnerAgent: agent, targetKind: "system", boundByUserId: 1 });
      await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { [agent]: { model } } });
      if (mode === "interactive") {
        await writeCredentialMaterial(path.join(credentialsRoot, credentialId), agent, "json", JSON.stringify({ agyOAuth: "synthetic-agy-secret" }));
      } else {
        await writeCredentialMaterial(path.join(credentialsRoot, credentialId), agent, "apiKey", "synthetic-agy-secret");
      }
      const { task } = await store.reserveMergeRequestReviewTask({ ...createStatusInput(), agent, trigger: "SLASH_REVIEW",
        command: { kind: "review", scope: "diff" }, headSha, payload: { providerRequest: { agent } },
        mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" } });
      if (!task) throw new Error("Expected a reserved review task");
      const dispatch = vi.fn<SubstrateReviewDispatcher["dispatch"]>(async () => ({
        status: "completed", targetSha: headSha, review: { changeSummary: "Reviewed sum.js", comments: [] },
      }));
      const executePrompt = vi.fn();
      const worker = await createEnforceWorker(store, { ...createConfig(), credentialsRoot, codingAgentAddons: [
        { id: agent, displayName: "Agy", login: mode === "interactive" ? ["apikey", "interactive"] : ["apikey"], image: "example.org/agy@sha256:" + "a".repeat(64),
          substrateGeminiImage: "example.org/agy-review@sha256:" + "b".repeat(64) },
      ] }, { executePrompt } as unknown as DockerAgentRunner, undefined, {
        substrateReview: { supports: () => true, requiresInitialReview: () => true, modelProviderFor: () => "gemini-apikey", dispatch },
      });
      await worker.processTask(task.id);
      const saved = (await store.getTask(task.id))!;
      expect(executePrompt).not.toHaveBeenCalled();
      if (mode === "unavailable") {
        expect(dispatch).not.toHaveBeenCalled();
        expect(saved.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
        expect(providerResolvedFromTask(saved)).toBeUndefined();
      } else {
        expect(isPinnedSubstrateReview(saved)).toBe(true);
        expect(saved.status, saved.errorMessage).toBe("COMPLETED");
        expect(providerResolvedFromTask(dispatch.mock.calls[0]![0])).toMatchObject({
          actual: "custom", credentialId, addonBindingId: binding.id,
          gateway: mode === "interactive" ? "agy-native-oauth" : "gemini-apikey",
          model: mode === "interactive" ? "agy-default" : model,
        });
        if (mode === "apikey") expect(taskForOperatorApi(saved).authSource).toMatchObject({ gateway: "gemini-apikey", model });
        expect(JSON.stringify([saved.payload, await store.getLogs(task.id)])).not.toContain("synthetic-agy-secret");
      }
    } finally { await rm(credentialsRoot, { recursive: true, force: true }); }
  });

  it.each(["gateway", "legacy", "interactive", "unsupported", "unconfigured", "issuance"] as const)("delivers a Docker AGY MR review grant (%s)", async mode => {
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "agy-docker-review-"));
    const workspacePath = path.join(credentialsRoot, "checkout");
    const app = Fastify();
    try {
      await mkdir(workspacePath);
      const store = new InMemoryStore();
      const agent = "addon-agy", model = "gemini-3.8-flash", headSha = "a".repeat(40);
      const image = "example.org/agy@sha256:" + "a".repeat(64);
      const config: AppConfig = { ...createConfig(), credentialsRoot, codingAgentAddons: [{
        id: agent, displayName: "AGY", login: ["apikey", "interactive"], image, ...(mode !== "legacy" && { dockerGeminiReview: true }),
      }] };
      const credentialId = await seedEnforceCredential(store, { agent, method: mode === "interactive" ? "oauth" : "apikey",
        addonLoginMethod: mode === "interactive" ? "interactive" : undefined });
      const scope = { credentialId, runnerAgent: agent, targetKind: "system", boundByUserId: 1 } as const;
      const grant = await store.createCredentialBinding(scope);
      const key = "synthetic-agy-secret";
      if (mode !== "unconfigured") await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { [agent]: { model } } });
      if (mode === "interactive") {
        await writeCredentialMaterial(path.join(credentialsRoot, credentialId), agent, "json", JSON.stringify({ agyOAuth: key }));
      } else {
        await writeCredentialMaterial(path.join(credentialsRoot, credentialId), agent, "apiKey", key);
      }
      const { task } = await store.reserveMergeRequestReviewTask({ ...createStatusInput(), agent, trigger: "SLASH_REVIEW",
        command: { kind: "review", scope: "diff" }, headSha, payload: { providerRequest: { agent } },
        mergeRequest: { iid: 7, sourceBranch: "feature", targetBranch: "main" } });
      if (!task) throw new Error("Expected a reserved review task");
      const tokens = createProxyTaskTokenService(store);
      const issue = vi.spyOn(tokens, "issue");
      if (mode === "issuance") issue.mockRejectedValueOnce(new Error("synthetic issuance failure"));
      const delivery = createCopilotCredentialDelivery({ tokens, config });
      const upstream = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ ok: true }));
      await registerDockerGeminiReviewGateway(app, { store, config, taskTokens: delivery, modelUpstream: { fetch: upstream } });
      const resource = "/v1beta/models/" + model + ":generateContent";
      const statuses: number[] = [];
      const runner = {
        imageLabels: vi.fn(async () => mode === "unsupported" ? {} : { "io.dev-agent.agy-review-gateway": "1" }),
        ensurePersistentContainer: vi.fn(async (_options: { env: unknown; volumeMounts: unknown; managedMountDestinations: string[] }) =>
          "ci-agent-mr-123-7"),
        checkAuth: vi.fn(async () => 0),
        executePromptInContainer: vi.fn(async ({ env }: { env: Record<string, string> }, events: RunnerEvents) => {
          if (mode === "gateway") {
            const token = env.DEV_AGENT_AGY_REVIEW_TOKEN!;
            const url = new URL(env.DEV_AGENT_AGY_REVIEW_GATEWAY!).pathname + resource;
            const send = async (payload: object, query = "", presented = token) => statuses.push((await app.inject({
              method: "POST", url: url + query, headers: { "x-goog-api-key": presented }, payload,
            })).statusCode);
            await send({ model }, "", key);
            await send({ model });
            await send({ model: "other" });
            await send({ model }, "?key=extra");
            await send({ model, contents: [{ text: token }] });
            await store.deleteCredentialBinding(grant.id);
            await store.createCredentialBinding(scope);
            await send({ model });
          }
          events.onStdout(JSON.stringify({ type: "result", subtype: "success", is_error: false,
            result: JSON.stringify({ changeSummary: "Reviewed sum.js", comments: [] }) }) + "\n");
          return 0;
        }),
      };
      const worker = await createEnforceWorker(store, config, runner as unknown as DockerAgentRunner, undefined, {
        credentialDelivery: delivery,
        credentialDeliveries: createCredentialDeliveryRegistry([delivery, createCustomCredentialDelivery({ tokens, config })]),
        workspaceProvider: { prepareMergeRequest: async () => ({ workspacePath, headSha }),
          prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn() },
      });
      await worker.processTask(task.id);
      const saved = (await store.getTask(task.id))!;
      const direct = mode === "legacy" || mode === "interactive";
      expect(runner.checkAuth).toHaveBeenCalledTimes(direct ? 1 : 0);
      expect(issue).toHaveBeenCalledTimes(mode === "gateway" || mode === "issuance" ? 1 : 0);
      const creation = runner.ensurePersistentContainer.mock.calls[0]?.[0];
      if (direct) {
        expect(runner.imageLabels).not.toHaveBeenCalled();
        expect(creation).toMatchObject({ env: { DEV_AGENT_AUTH_DIR: "/run/secrets/dev-agent-addon" } });
        expect(runner.executePromptInContainer).toHaveBeenCalledOnce();
        if (mode === "interactive") {
          expect(saved.status, saved.errorMessage).toBe("COMPLETED");
          expect(providerResolvedFromTask(saved)).toMatchObject({ actual: "default", nativeMethod: "oauth", credentialId, addonBindingId: grant.id });
          expect(providerResolvedFromTask(saved)?.model).toBeUndefined();
          expect(JSON.stringify(runner.executePromptInContainer.mock.calls)).not.toContain(model);
          expect(JSON.stringify([runner.executePromptInContainer.mock.calls, saved.payload, await store.getLogs(task.id)])).not.toContain(key);
        }
        return;
      }
      expect(runner.imageLabels).toHaveBeenCalledWith(image);
      if (mode === "unsupported") expect(creation).toBeUndefined();
      else {
        // Compare this destination so a retained pre-upgrade container with an old key mount is recreated.
        expect(creation?.managedMountDestinations).toContain("/run/secrets/dev-agent-addon");
        expect(JSON.stringify([creation?.env, creation?.volumeMounts])).not.toMatch(/DEV_AGENT_AUTH_DIR|\/run\/secrets\/dev-agent-addon|ci-agent-task-/);
      }
      if (mode !== "gateway") {
        expect(runner.executePromptInContainer).not.toHaveBeenCalled();
        expect(saved.status).toBe("FAILED");
        return;
      }
      expect(saved.status, saved.errorMessage).toBe("COMPLETED");
      expect(providerResolvedFromTask(saved)).toMatchObject({ actual: "custom", gateway: "gemini-apikey", model,
        credentialId, addonBindingId: grant.id });
      expect(taskForOperatorApi(saved).authSource).toMatchObject({ gateway: "gemini-apikey", model });
      expect(statuses).toEqual([401, 200, 403, 403, 403, 401]);
      const launch = runner.executePromptInContainer.mock.calls[0]![0];
      expect(JSON.stringify(launch)).not.toMatch(/DEV_AGENT_AUTH_DIR|\/run\/secrets\/dev-agent-addon|synthetic-agy-secret/);
      const token = launch.env.DEV_AGENT_AGY_REVIEW_TOKEN!;
      expect(token).toMatch(/^ci-agent-task-/);
      expect(await tokens.resolve(token)).toBeUndefined();
      expect(upstream).toHaveBeenCalledOnce();
      expect(upstream.mock.calls[0]).toMatchObject(["https://generativelanguage.googleapis.com" + resource,
        { headers: { "x-goog-api-key": key }, redirect: "error" }]);
      expect(JSON.stringify([upstream.mock.calls, saved.payload, await store.getLogs(task.id)])).not.toContain(token);
    } finally { await app.close(); await rm(credentialsRoot, { recursive: true, force: true }); }
  });

  it.each(["unbind", "service"] as const)("rechecks the original Docker addon grant after the auth probe (%s)", async change => {
    const store = new InMemoryStore();
    const agent = "addon-agy";
    const credentialId = await seedEnforceCredential(store, { agent, method: "apikey" });
    const scope = { credentialId, runnerAgent: agent, targetKind: "system", boundByUserId: 1 } as const;
    const grant = await store.createCredentialBinding(scope);
    const task = await store.createTask({ ...createStatusInput(), agent });
    await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { [agent]: { model: "gemini-3.8-flash" } } });
    const config: AppConfig = { ...createConfig(), codingAgentAddons: [{
      id: agent, displayName: "AGY", login: ["apikey"], image: "example.org/agy@sha256:" + "a".repeat(64),
    }] };
    const runner = {
      checkAuth: vi.fn(async () => {
        if (change === "service") config.codingAgentAddons![0]!.serviceId = "different";
        else {
          await store.deleteCredentialBinding(grant.id);
          await store.createCredentialBinding(scope);
        }
        return 0;
      }),
      executePrompt: vi.fn(async () => 0),
    };
    const worker = await createEnforceWorker(store, config, runner as unknown as DockerAgentRunner);
    await worker.processTask(task.id);
    expect(runner.checkAuth).toHaveBeenCalledOnce();
    expect(runner.executePrompt).not.toHaveBeenCalled();
    const saved = (await store.getTask(task.id))!;
    expect(saved.status).toBe("FAILED");
    expect(providerResolvedFromTask(saved)).toMatchObject({ credentialId, addonBindingId: grant.id });
  });

  it("pins Substrate before an interrupted claim returns and refuses Docker recovery without its dispatcher", async () => {
    const store = new InMemoryStore();
    const { task } = await store.reserveMergeRequestReviewTask({ ...createStatusInput(), trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "diff" }, headSha: "a".repeat(40),
      mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" } });
    if (!task) throw new Error("Expected a reserved review task");
    const claim = store.claimProcessTask.bind(store);
    const claimSpy = vi.spyOn(store, "claimProcessTask").mockImplementationOnce(async input => {
      await claim(input);
      return undefined; // The process lost its connection after commit.
    });
    const executePrompt = vi.fn();
    const runner = { executePrompt } as unknown as DockerAgentRunner;
    const native = await createEnforceWorker(store, createConfig(), runner, undefined, {
      substrateReview: { supports: () => true, requiresInitialReview: () => true, dispatch: vi.fn() },
    });
    await native.processTask(task.id);
    const claimed = await store.getTask(task.id);
    expect(claimed).toMatchObject({ status: "RUNNING", payload: { runnerSubstrateReview: true } });
    await store.updateTask(task.id, { runClaimUntil: new Date(0).toISOString() });
    const dockerOnly = await createEnforceWorker(store, createConfig(), runner);
    await dockerOnly.processTask(task.id);
    expect(claimSpy).toHaveBeenCalledOnce();
    expect(executePrompt).not.toHaveBeenCalled();
    expect(await store.getTask(task.id)).toMatchObject({ runOwner: claimed!.runOwner, status: "RUNNING" });
  });

  it("releases the original Docker review receipt after its terminal state commits", async () => {
    const store = new InMemoryStore();
    const { task } = await store.reserveMergeRequestReviewTask({ ...createStatusInput(), trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "diff" }, headSha: "a".repeat(40),
      mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" } });
    if (!task) throw new Error("Expected a reserved Docker review task");
    const runOwner = "fixture-review-owner";
    const running = await store.updateTask(task.id, { status: "RUNNING", runOwner,
      runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
    const releaseTerminal = vi.fn(async (id: string, owner?: string) => {
      expect(owner).toBe(runOwner);
      expect(await store.getTask(id)).toMatchObject({ status: "COMPLETED" });
    });
    const worker = await createEnforceWorker(store, createConfig(), {} as DockerAgentRunner, undefined, {
      retainedDockerReceipts: { releaseTerminal, recover: async () => "fenced" },
    });
    const finalizer = worker as unknown as { finalizeMergeRequestTask(task: Task,
      input: { status: "COMPLETED"; completedAt: string }, owner: string): Promise<unknown> };
    const completion = { status: "COMPLETED", completedAt: new Date().toISOString() } as const;
    await finalizer.finalizeMergeRequestTask(running, completion, "stale-owner");
    expect(releaseTerminal).not.toHaveBeenCalled();
    await finalizer.finalizeMergeRequestTask(running, completion, runOwner);
    expect(releaseTerminal).toHaveBeenCalledOnce();
    expect(releaseTerminal).toHaveBeenCalledWith(task.id, runOwner);
  });

  it("uses only the task's Codex usage markers alongside a recovered Docker review transcript", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createStatusInput(), trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "diff" }, headSha: "a".repeat(40),
      mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" } });
    const completed = await store.updateTask(task.id, { status: "COMPLETED", reportStatus: "PENDING" });
    const version = await store.addLog(task.id, "system", CODEX_USAGE_V2_LOG);
    const start = await store.addLog(task.id, "system", codexUsageBaselineLog("thread-a", {
      inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, totalTokens: 120,
    }));
    await store.addLog(task.id, "system", "interrupted worker");
    await store.addLog(task.id, "stdout", "partial live output");
    const recovered: AgentLog = { id: "retained", taskId: task.id, stream: "stdout", timestamp: task.createdAt,
      message: JSON.stringify({ type: "turn.completed", thread_id: "thread-a", usage: {
        input_tokens: 120, output_tokens: 30, cached_input_tokens: 50, reasoning_output_tokens: 8,
      } }) };
    Object.assign(store, { getRetainedDockerReviewReportLogs: async () => [recovered] });
    const worker = await createEnforceWorker(store, createConfig(), {} as DockerAgentRunner);
    const logs = await (worker as unknown as { agentReportLogs(task: Task): Promise<AgentLog[]> }).agentReportLogs(completed);
    expect(logs).toEqual([version, start, recovered]);
    expect(parseAgentTokenUsage(logs).total.totalTokens).toBe(30);
  });

  it.each([
    ["pending", "Waiting for the original execution receipt. "],
    ["fenced", "The saved execution could not be verified for this task and claim. "],
    ["unconfirmed", ""],
  ] as const)("preserves a reclaimed Docker review when receipt recovery is %s", async (outcome, detail) => {
    const store = new InMemoryStore();
    const { task } = await store.reserveMergeRequestReviewTask({ ...createStatusInput(), trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "diff" }, headSha: "a".repeat(40),
      mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" },
      payload: { providerResolved: { actual: "copilot" } } });
    if (!task) throw new Error("Expected a reserved Docker review task");
    const originalOwner = "fixture-expired-owner";
    const containerId = "fixture-retained-container";
    await store.updateTask(task.id, { status: "RUNNING", workerPhase: "EXECUTING", containerId,
      runOwner: originalOwner, runClaimUntil: new Date(0).toISOString() });
    const recover = vi.fn(async () => {
      if (outcome === "unconfirmed") throw new Error("Engine inspect unavailable");
      return outcome;
    });
    const releaseTerminal = vi.fn(async () => undefined);
    const enqueueReportRetry = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(), executePromptInContainer: vi.fn() };
    const worker = await createEnforceWorker(store, createConfig(), runner as unknown as DockerAgentRunner, undefined, {
      retainedDockerReceipts: { recover, releaseTerminal }, enqueueReportRetry,
    });

    await worker.processTask(task.id);

    const current = await store.getTask(task.id);
    expect(current).toMatchObject({
      status: "RUNNING", workerPhase: "EXECUTING", containerId, runOwner: expect.any(String),
      errorMessage: `A previous retained Docker execution is unconfirmed. ${detail}Its workspace was preserved without restarting it.`,
    });
    expect(current?.runOwner).not.toBe(originalOwner);
    expect(recover).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledWith(task.id, current?.runOwner, expect.any(AbortSignal));
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(releaseTerminal).not.toHaveBeenCalled();
    expect(enqueueReportRetry).not.toHaveBeenCalled();
  });

  it("requeues an initial log serialization conflict before preparing or launching, then completes once", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, { workspacePath: "/tmp/ci-agent/startup-conflict" });
    const addLog = store.addLog.bind(store);
    let rejected = false;
    vi.spyOn(store, "addLog").mockImplementation(async (id, stream, message) => {
      if (!rejected && message.startsWith("Starting ")) {
        rejected = true;
        throw Object.assign(new Error("transaction write conflict"), { code: "P2034" });
      }
      return addLog(id, stream, message);
    });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const enqueueTask = vi.fn(async () => {
      expect(await store.getTask(task.id)).toMatchObject({ status: "PENDING", runOwner: undefined,
        runClaimUntil: undefined, payload: { processStartupConflictRetryCount: 1 } });
      expect(Date.parse((await store.getTask(task.id))!.processAfter!)).toBeGreaterThan(Date.now());
    });
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, { enqueueTask });
    await worker.processTask(task.id);
    expect(enqueueTask).toHaveBeenCalledWith(task.id, { delayMs: 1_000 });
    expect(runner.executePrompt).not.toHaveBeenCalled();
    await store.updateTask(task.id, { processAfter: undefined });
    await worker.processTask(task.id);
    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect(runner.executePrompt).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("keeps a startup retry recoverable when enqueue fails (recovery log unavailable: %s)", async logUnavailable => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const addLog = store.addLog.bind(store);
    vi.spyOn(store, "addLog").mockImplementation(async (id, stream, message) => {
      if (message.startsWith("Starting ")) {
        throw Object.assign(new Error("write conflict"), { code: "P2034" });
      }
      if (logUnavailable) throw new Error("log persistence unavailable");
      return addLog(id, stream, message);
    });
    const enqueueTask = vi.fn(async () => { throw new Error("READONLY Redis is temporarily read-only"); });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, { enqueueTask });

    await expect(worker.processTask(task.id)).resolves.toBeUndefined();

    const pending = await store.getTask(task.id);
    expect(pending).toMatchObject({ status: "PENDING", runOwner: undefined, runClaimUntil: undefined,
      workerPhase: undefined, payload: { object_kind: "note", processStartupConflictRetryCount: 1 } });
    const retryAt = Date.parse(pending!.processAfter!);
    expect(retryAt).toBeGreaterThan(Date.now());
    expect(enqueueTask).toHaveBeenCalledWith(task.id, { delayMs: 1_000 });
    expect(runner.executePrompt).not.toHaveBeenCalled();
    const queue: TaskQueueAdapter = {
      enqueue: vi.fn(async () => undefined),
      enqueueReportRetry: async () => undefined,
      start: () => undefined,
      close: async () => undefined,
    };
    await reconcileProcessTasks({ store, queue, now: new Date(retryAt + 1) });
    expect(queue.enqueue).toHaveBeenCalledWith(task.id, { delayMs: 0, recoverPending: true });
  });

  it("continues execution when startup audit persistence has a serialization conflict", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const createAuditEvent = store.createAuditEvent.bind(store);
    vi.spyOn(store, "createAuditEvent").mockImplementation(async input => {
      if (input.action === "phase_entered" && input.result === "PREPARING") {
        throw Object.assign(new Error("audit write conflict"), { code: "P2034" });
      }
      return createAuditEvent(input);
    });
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    await (await createEnforceWorker(store, createConfig(), runner, undefined, { enqueueTask })).processTask(task.id);
    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect(enqueueTask).not.toHaveBeenCalled();
    expect(runner.executePrompt).toHaveBeenCalledTimes(1);
  });

  it.each(["cancelled", "new-owner"])("does not requeue a startup conflict after %s wins claim release", async race => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    vi.spyOn(store, "addLog").mockRejectedValueOnce(Object.assign(new Error("write conflict"), { code: "P2034" }));
    const update = store.updateTaskIfStatusAndRunOwner.bind(store);
    vi.spyOn(store, "updateTaskIfStatusAndRunOwner").mockImplementation(async (id, status, owner, patch) => {
      if (patch.status === "PENDING") await store.updateTask(id, race === "cancelled"
        ? { status: "CANCELLED" } : { runOwner: "replacement-owner" });
      return update(id, status, owner, patch);
    });
    const enqueueTask = vi.fn(async () => undefined);
    const revoke = vi.fn(async () => undefined);
    const credentialDelivery = { revoke } as unknown as NonNullable<WorkerPreparationDependencies["credentialDelivery"]>;
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    await (await createEnforceWorker(store, createConfig(), runner, undefined, { enqueueTask, credentialDelivery })).processTask(task.id);
    expect(await store.getTask(task.id)).toMatchObject(race === "cancelled"
      ? { status: "CANCELLED" } : { status: "RUNNING", runOwner: "replacement-owner" });
    expect(enqueueTask).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("finalizes repeated startup conflicts after three delayed retries instead of leaving a running claim", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const addLog = store.addLog.bind(store);
    vi.spyOn(store, "addLog").mockImplementation(async (id, stream, message) => {
      if (message.startsWith("Starting ")) throw Object.assign(new Error("write conflict"), { code: "P2034" });
      return addLog(id, stream, message);
    });
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, { enqueueTask });
    for (let attempt = 0; attempt < 4; attempt++) {
      await store.updateTask(task.id, { processAfter: undefined });
      await worker.processTask(task.id);
    }
    expect((await store.getTask(task.id))?.status).toBe("FAILED");
    expect(enqueueTask).toHaveBeenCalledTimes(3);
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("handles a non-retryable initial log failure as a terminal failure instead of leaving PREPARING", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    vi.spyOn(store, "addLog").mockRejectedValueOnce(new Error("log persistence unavailable"));
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    await (await createEnforceWorker(store, createConfig(), runner, undefined, { enqueueTask })).processTask(task.id);
    expect(await store.getTask(task.id)).toMatchObject({ status: "FAILED", errorMessage: "log persistence unavailable" });
    expect(enqueueTask).not.toHaveBeenCalled();
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("returns a workspace-busy task to the queue without blocking other work", async () => {
    const store = new InMemoryStore();
    const busyTask = await store.createTask(createStatusInput());
    await store.updateTask(busyTask.id, { workspacePath: "/tmp/ci-agent/busy" });
    const readyTask = await store.createTask({
      ...createStatusInput(),
      project: {
        id: 456,
        pathWithNamespace: "group/ready",
        webUrl: "https://gitlab.example/group/ready",
        defaultBranch: "main",
      },
    });
    await store.updateTask(readyTask.id, { workspacePath: "/tmp/ci-agent/ready" });
    const releaseBusy = tryAcquireWorkspaceLease("/tmp/ci-agent/busy")!;
    const runner = {
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const enqueueTask = vi.fn(async () => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, { enqueueTask });

    try {
      await worker.processTask(busyTask.id);
      expect(await store.getTask(busyTask.id)).toMatchObject({
        status: "PENDING",
        runOwner: undefined,
        runClaimUntil: undefined,
      });
      // First retry: 2s with ±20% jitter (WORKSPACE_BUSY_RETRY_INITIAL_SECONDS).
      expect(enqueueTask).toHaveBeenCalledWith(busyTask.id, { delayMs: expect.any(Number) });
      const [, { delayMs }] = enqueueTask.mock.calls[0] as unknown as [string, { delayMs: number }];
      expect(delayMs).toBeGreaterThanOrEqual(1_600);
      expect(delayMs).toBeLessThanOrEqual(2_400);

      await worker.processTask(readyTask.id);
      expect(runner.executePrompt).toHaveBeenCalledTimes(1);
      expect((await store.getTask(readyTask.id))?.status).toBe("COMPLETED");
    } finally {
      releaseBusy();
    }
  });

  it("does not requeue a workspace-busy task cancelled during claim release", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, { workspacePath: "/tmp/ci-agent/cancelled-busy" });
    const releaseBusy = tryAcquireWorkspaceLease("/tmp/ci-agent/cancelled-busy")!;
    const updateClaim = store.updateTaskIfStatusAndRunOwner.bind(store);
    vi.spyOn(store, "updateTaskIfStatusAndRunOwner").mockImplementation(async (id, status, runOwner, patch) => {
      if (patch.status === "PENDING") await store.updateTask(id, { status: "CANCELLED" });
      return updateClaim(id, status, runOwner, patch);
    });
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, { enqueueTask });

    try {
      await worker.processTask(task.id);
      expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
      expect(enqueueTask).not.toHaveBeenCalled();
      expect(runner.executePrompt).not.toHaveBeenCalled();
    } finally {
      releaseBusy();
    }
  });

  it("releases the workspace lease taken during preparation when the run throws afterwards", async () => {
    // consolidation-plan-2026-11 H3a: the lease is written into the run state in preparation and read back in `finally`;
    // a throw after the write must still release it.
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, { workspacePath: "/tmp/ci-agent/h3a-lease-after-throw" });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner exploded");
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner);

    await worker.processTask(task.id);

    expect(runner.executePrompt).toHaveBeenCalledTimes(1);
    expect((await store.getTask(task.id))?.status).toBe("FAILED");
    const release = tryAcquireWorkspaceLease("/tmp/ci-agent/h3a-lease-after-throw");
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("releases the workspace lease when preparation throws after taking it", async () => {
    // consolidation-plan-2026-11 H3b1: preparation writes the lease into the run state, then loses the EXECUTING claim and
    // throws; the `finally` must still release what preparation took.
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, { workspacePath: "/tmp/ci-agent/h3b1-lease-prepare-throw" });
    const updateClaim = store.updateTaskIfStatusAndRunOwner.bind(store);
    vi.spyOn(store, "updateTaskIfStatusAndRunOwner").mockImplementation(async (id, status, runOwner, patch) => {
      if (patch.workerPhase === "EXECUTING") return undefined;
      return updateClaim(id, status, runOwner, patch);
    });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner);

    await worker.processTask(task.id);

    expect(runner.executePrompt).not.toHaveBeenCalled();
    const logs = await store.getLogs(task.id);
    expect(logs.some((log) => log.message.includes("Task claimed by another worker before runner execution"))).toBe(true);
    const release = tryAcquireWorkspaceLease("/tmp/ci-agent/h3b1-lease-prepare-throw");
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("keeps an exception pending from the catch only when the run's teardown did not end early", async () => {
    // consolidation-plan-2026-11 H3c: the finally body's early `return` (the AX recovery found the task no longer this run's)
    // used to sit inside processTaskOwned's own finally, where it discarded an exception still pending from the catch.
    // finalizeRun now reports that early return and processTaskOwned's finally returns on it, keeping the discard.
    for (const endedEarly of [true, false]) {
      const store = new InMemoryStore();
      const task = await store.createTask(createStatusInput());
      const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(store, createConfig(), runner);
      const stages = worker as unknown as Record<"prepareRun" | "failRun" | "finalizeRun", (...args: unknown[]) => Promise<unknown>>;
      const failRun = stages.failRun.bind(worker);
      const finalizeRun = stages.finalizeRun.bind(worker);
      vi.spyOn(stages, "prepareRun").mockRejectedValue(new Error("preparation exploded"));
      vi.spyOn(stages, "failRun").mockImplementation(async (...args: unknown[]) => {
        await failRun(...args);
        throw args[2];
      });
      vi.spyOn(stages, "finalizeRun").mockImplementation(async (...args: unknown[]) => {
        await finalizeRun(...args);
        return endedEarly;
      });

      if (endedEarly) {
        await expect(worker.processTask(task.id)).resolves.toBeUndefined();
      } else {
        await expect(worker.processTask(task.id)).rejects.toThrow("preparation exploded");
      }
      expect(runner.executePrompt).not.toHaveBeenCalled();
    }
  });

  describe("agent task handler extension points (consolidation-plan-2026-11 1.3 H4)", () => {
    // PROFILE_HARVEST's module handler replaced by a recording handler (the transition table is empty since 1.2 M8d-3).

    async function run(options: { precheck?: TaskPrecheck; skipAgent?: boolean; runnerThrows?: boolean; completeThrows?: boolean; prepareWorkspace?: string }) {
      const store = new InMemoryStore();
      const task = await store.createTask({ ...createStatusInput(), trigger: "PROFILE_HARVEST" });
      const calls: string[] = [];
      const runnerWorkspaces: Array<string | undefined> = [];
      const handler: AgentTaskHandler<{ built: true }> = {
        kind: "agent",
        triggers: ["PROFILE_HARVEST"],
        workspace: "platform",
        reportsToGitLab: false,
            precheck: async () => { calls.push("precheck"); return options.precheck ?? {}; },
        afterStandDown: async (_task, status) => { calls.push(`afterStandDown:${status}`); },
        beforePrepare: async (ctx) => { calls.push(`beforePrepare:${ctx.task.status}`); },
        prepare: async (ctx) => {
          calls.push("prepare");
          // H5a: a prepare that records its own workspace hands the rewritten task back.
          const rewritten = options.prepareWorkspace
            ? await store.updateTaskIfStatusAndRunOwner(ctx.task.id, "RUNNING", ctx.runOwner, { workspacePath: options.prepareWorkspace })
            : undefined;
          return { state: { built: true }, ...(rewritten ? { task: rewritten } : {}), ...(options.skipAgent ? { skipAgent: true } : {}) };
        },
        complete: async (ctx, moduleState) => {
          calls.push(`complete:${moduleState.built}`);
          if (options.completeThrows) throw new Error("draft rejected");
          await store.updateTaskIfStatusAndRunOwner(ctx.task.id, "RUNNING", ctx.runOwner, { status: "COMPLETED", completedAt: new Date().toISOString() });
        },
        fail: async (failedTask, input, runOwner) => {
          calls.push(`fail:${input.status}`);
          const failed = await store.updateTaskIfStatusAndRunOwner(failedTask.id, "RUNNING", runOwner!, input);
          return { ...(failed ? { task: failed } : {}), shouldReport: false };
        },
        onSettled: async (_task, latestStatus, _ports, { settledByThisRun }) => { calls.push(`onSettled:${latestStatus}:${settledByThisRun}`); },
        // An agent handler of a moved module trigger must bring its prompt (1.3 H7a); the runner is a stub here.
        prompt: (_task, kit) => [kit.header, kit.contractPrecedence].join("\n\n"),
      };
      const runner = {
        executePrompt: vi.fn(async (runnerOptions: { workspaceHostPath?: string }) => {
          calls.push("runner");
          runnerWorkspaces.push(runnerOptions.workspaceHostPath);
          if (options.runnerThrows) throw new Error("agent crashed");
          return 0;
        }),
      } as unknown as DockerAgentRunner;
      const config = createConfig();
      const preparation: WorkerPreparationDependencies = {};
      preparation.taskHandlers = defaultTaskHandlers(store, config, preparation, { handlers: [handler] });
      const worker = await createEnforceWorker(store, config, runner, undefined, preparation);
      await worker.processTask(task.id);
      lastRunnerWorkspaces = runnerWorkspaces;
      return { calls, status: (await store.getTask(task.id))?.status };
    }
    let lastRunnerWorkspaces: Array<string | undefined> = [];

    it("runs an agent through the handler: precheck, beforePrepare, prepare, the runner, complete, onSettled", async () => {
      expect(await run({})).toEqual({
        calls: ["precheck", "beforePrepare:RUNNING", "prepare", "runner", "complete:true", "onSettled:COMPLETED:true"],
        status: "COMPLETED",
      });
    });

    it("completes without the runner when prepare says skipAgent", async () => {
      expect(await run({ skipAgent: true })).toEqual({
        calls: ["precheck", "beforePrepare:RUNNING", "prepare", "complete:true", "onSettled:COMPLETED:true"],
        status: "COMPLETED",
      });
    });

    it("fails through the handler when the run throws", async () => {
      expect(await run({ runnerThrows: true })).toEqual({
        calls: ["precheck", "beforePrepare:RUNNING", "prepare", "runner", "fail:FAILED", "onSettled:FAILED:true"],
        status: "FAILED",
      });
    });

    it("runs the agent in the task prepare handed back (H5a)", async () => {
      expect(await run({ prepareWorkspace: "/tmp/ci-agent/h5a-prepared-workspace" })).toEqual({
        calls: ["precheck", "beforePrepare:RUNNING", "prepare", "runner", "complete:true", "onSettled:COMPLETED:true"],
        status: "COMPLETED",
      });
      expect(lastRunnerWorkspaces).toEqual(["/tmp/ci-agent/h5a-prepared-workspace"]);
    });

    it("leaves the task PENDING and unclaimed when precheck says wait (H5a)", async () => {
      // Claiming moves a task to RUNNING: still PENDING means it was never claimed.
      expect(await run({ precheck: { wait: true } })).toEqual({ calls: ["precheck"], status: "PENDING" });
    });

    it("fails through the handler when complete throws (H5a)", async () => {
      expect(await run({ completeThrows: true })).toEqual({
        calls: ["precheck", "beforePrepare:RUNNING", "prepare", "runner", "complete:true", "fail:FAILED", "onSettled:FAILED:true"],
        status: "FAILED",
      });
    });

    it("stands the task down without claiming it when precheck says so", async () => {
      expect(await run({ precheck: { standDown: { status: "CANCELLED", reason: "nothing to do" } } })).toEqual({
        calls: ["precheck", "afterStandDown:CANCELLED"],
        status: "CANCELLED",
      });
    });
  });

  describe("change notice tasks through their agent handler (consolidation-plan-2026-11 1.3 H5a)", () => {
    async function noticeRun(getMergeRequest: (store: InMemoryStore, taskId: string) => Promise<unknown>) {
      const store = new InMemoryStore();
      const task = await store.createTask({
        ...createStatusInput(),
        trigger: "PROFILE_CHANGE_NOTICE",
        payload: { changeNotice: { mergeRequestIid: 7, manual: false } },
      });
      const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
      const reportFailure = vi.fn(async () => undefined);
      const reporter = { reportFailure, reportSuccess: vi.fn(async () => undefined) } as unknown as GitLabReporter;
      const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
        gitlabClient: { getMergeRequest: vi.fn(async () => getMergeRequest(store, task.id)) } as never,
      });
      await worker.processTask(task.id);
      const latest = (await store.getTask(task.id))!;
      const logs = (await store.getLogs(task.id)).map((log) => log.message);
      const dirLeft = await stat(changeNoticeDir("/tmp/ci-agent", task.id)).then(() => true, () => false);
      const settledRuns = (worker as unknown as { agentSettledRuns: Set<string> }).agentSettledRuns;
      return { latest, logs, runner, reportFailure, dirLeft, settledRuns };
    }

    it("completes without the agent when the MR was not merged, and releases the scratch directory", async () => {
      const { latest, logs, runner, dirLeft, settledRuns } = await noticeRun(async () => ({ state: "opened" }));
      expect(latest.status).toBe("COMPLETED");
      expect(logs).toContain("没有被下游使用的接口变化，未生成草稿");
      expect(logs).toContain("Task completed");
      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(dirLeft).toBe(false);
      expect(settledRuns.size).toBe(0);
    });

    it("classifies an auth failure as BLOCKED_AUTH and anything else as FAILED, without a GitLab report", async () => {
      for (const [message, status] of [["GitLab auth failed (401)", "BLOCKED_AUTH"], ["GitLab is down", "FAILED"]] as const) {
        const { latest, logs, runner, reportFailure, settledRuns } = await noticeRun(async () => {
          throw new Error(message);
        });
        expect(latest).toMatchObject({ status, errorMessage: message });
        expect(logs).toContain(`Task failed: ${message}`);
        expect(runner.executePrompt).not.toHaveBeenCalled();
        expect(reportFailure).not.toHaveBeenCalled();
        expect(settledRuns.size).toBe(0);
      }
    });

    it("stays CANCELLED when it is cancelled while its input is prepared", async () => {
      const { latest, logs, runner, dirLeft, settledRuns } = await noticeRun(async (store, taskId) => {
        await store.updateTask(taskId, { status: "CANCELLED" });
        return { state: "opened" };
      });
      expect(latest.status).toBe("CANCELLED");
      expect(logs).toContain("Task cancelled: Task claimed by another worker before the change notice input was recorded");
      expect(logs.some((message) => message.startsWith("Task failed"))).toBe(false);
      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(dirLeft).toBe(false);
      expect(settledRuns.size).toBe(0);
    });

    it.each([false, true])("stores a workspace notice draft from a merged MR's downstream impact (native: %s)", async native => {
      const store = new InMemoryStore();
      const model = "native-profile-fixture-model";
      if (native) await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { codex: { model } } });
      await store.replaceProjectManifest(123, {
        scan: {
          projectId: 123, pathWithNamespace: "group/project", scopeGroup: "group", visibility: "internal", repositoryAccess: "enabled", forkedFromId: null,
          defaultBranch: "main", manifestStatus: "ok", manifestSha: "m", manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null,
          symbolStatus: null, symbolSha: null, symbolScannedAt: null, lastError: null,
        },
        apiRoots: [{ projectId: 123, rootPath: "api", kind: "proto", goModule: "account.io/api", npmPackages: ["@acme-proto/account"], mirrorProjectIds: [], scannedSha: "m", scannedAt: "2026-11-18T00:00:00.000Z" }],
        packages: [],
        dependencies: [],
      });
      await store.saveExportChangeSet({
        projectId: 123, mergeRequestIid: 7, baseSha: "b", headSha: "h", status: "ready",
        items: [{ changeId: "api:p1", surface: "proto", packageName: "@acme-proto/account", exportName: "User.email", schemaRef: "field:account.io.api.user.v1.User.email", change: "removed", effect: "deploy", before: "string email = 6", declPath: "api/user.proto", declLine: 20 }],
        impact: { "api:p1": { projects: 2, references: 24, byLanguage: { ts: { projects: 2, references: 24 }, go: { projects: 0, references: 0 } }, consumers: [100, 101], goConsumers: [] } },
      });
      const task = await store.createTask({
        ...createStatusInput(),
        trigger: "PROFILE_CHANGE_NOTICE",
        ...(native ? { headSha: "d".repeat(40), command: undefined } : {}),
        payload: { changeNotice: { mergeRequestIid: 7, manual: false } },
      });
      const draft = { summary: "User.email 删除，改用 contacts", items: [{ changeId: "api:p1", wire: "部署后响应里不再有 email", upgrade: "升级后读 contacts", examples: { ts: "user.contacts[0].value" } }] };
      const workspaces: Array<string | undefined> = [];
      const runner = {
        executePrompt: vi.fn(async (options: { workspaceHostPath?: string }, events: RunnerEvents) => {
          workspaces.push(options.workspaceHostPath);
          const text = "草稿如下：\n```json\n" + JSON.stringify(draft) + "\n```";
          events.onStdout?.(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })}\n`);
          return 0;
        }),
      } as unknown as DockerAgentRunner;
      const gitlab = {
        getProject: vi.fn(async () => ({ id: task.project.id, path_with_namespace: task.project.pathWithNamespace, default_branch: "main" })),
        getMergeRequest: vi.fn(async () => ({ state: "merged", title: "feat(user)!: 邮箱改为多联系方式", description: "email 改用 contacts", diff_refs: { head_sha: "h", base_sha: "b" } })),
      };
      let staged: SubstrateReviewInput | undefined;
      const startActor = vi.fn();
      const substrateReview = native ? new SubstrateReviewDispatcher({
        project: task.project, gitlabOrigin: "https://gitlab.example", modelProvider: "codex-native-oauth",
        allowProjectChangeNotice: true, gitlab, actors: { start: startActor }, runs: { get: async () => undefined },
        receipts: {
          stageInput: async (_taskId, _owner, _runId, input) => { staged = input; return true; },
          stagedInput: async () => staged,
          result: async () => startActor.mock.calls.length ? { targetSha: task.headSha!, status: "profile-draft", draft: JSON.stringify(draft) } : undefined,
        },
        plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "profile" }, templateVersion: "v1", rules: [] }),
      }) : undefined;
      const resolve = vi.fn();
      const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
        gitlabClient: gitlab as never, substrateReview, skillResolver: { resolve },
      });

      await worker.processTask(task.id);
      expect(resolve).not.toHaveBeenCalled();

      if (native) {
        expect(workspaces).toEqual([]);
        expect(startActor).toHaveBeenCalledTimes(1);
        expect(staged).toMatchObject({ targetSha: task.headSha, baseSha: task.headSha, targetBranch: "main",
          workspaceKind: "project-reference", prompt: expect.stringContaining("/run/ci-agent-project-input/change-notice.json") });
        expect(JSON.parse(staged!.changeNotice!.inputJson)).toMatchObject({ mergeRequest: { iid: 7 },
          changes: [expect.objectContaining({ changeId: "api:p1" })] });
      } else expect(workspaces).toEqual([changeNoticeDir("/tmp/ci-agent", task.id)]);
      expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
      const logs = (await store.getLogs(task.id)).map((log) => log.message);
      expect(logs).toContain("变更须知草稿已生成：1 项，待 Maintainer 确认");
      expect(logs).toContain("Task completed");
      const [notice] = await store.listChangeNotices({ providerProjectIds: [123] });
      expect(notice).toMatchObject({ status: "draft", mergeRequestIid: 7 });
      expect(notice!.items).toEqual([expect.objectContaining({ changeId: "api:p1", wire: "部署后响应里不再有 email" })]);
      expect(await stat(changeNoticeDir("/tmp/ci-agent", task.id)).then(() => true, () => false)).toBe(false);
    });

    it("leaves no settled-run entry behind when a recovery fails the task outside any run", async () => {
      const store = new InMemoryStore();
      const task = await store.createTask({ ...createStatusInput(), trigger: "PROFILE_CHANGE_NOTICE" });
      await store.claimProcessTask({ taskId: task.id, runOwner: "stale-owner", workerPhase: "EXECUTING", now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString() });
      const worker = await createEnforceWorker(store, createConfig(), { executePrompt: vi.fn() } as unknown as DockerAgentRunner);
      const finalize = (worker as unknown as {
        finalizeMergeRequestTask(task: Task, input: { status: "FAILED"; completedAt: string; errorMessage?: string }, runOwner?: string): Promise<{ task?: unknown }>;
      }).finalizeMergeRequestTask.bind(worker);

      const result = await finalize((await store.getTask(task.id))!, { status: "FAILED", completedAt: new Date().toISOString(), errorMessage: "recovered" }, "stale-owner");

      expect(result.task).toBeDefined();
      expect((await store.getTask(task.id))?.status).toBe("FAILED");
      expect((worker as unknown as { agentSettledRuns: Set<string> }).agentSettledRuns.size).toBe(0);
    });
  });

  it("uses Chinese fallback text for terminal status note helper output", async () => {
    const store = new InMemoryStore();
    const pendingTask = await store.createTask(createStatusInput());
    await store.updateTask(pendingTask.id, {
      status: "COMPLETED",
      lastReportError: "terminal status note update pending: ",
    });
    const terminalTask = await store.createTask(createStatusInput());
    await store.updateTask(terminalTask.id, { status: "PENDING" });

    expect(terminalStatusNoteFallbackReason((await store.getTask(pendingTask.id)) as Task)).toBe(
      "终态状态 note 更新仍在等待中。",
    );
    expect(terminalStatusNoteFallbackReason((await store.getTask(terminalTask.id)) as Task)).toBe("任务已到达终态。");
  });

  it("returns a late claim to the queue without starting a new Docker runner during drain", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const executePrompt = vi.fn(async () => 0);
    const worker = await createEnforceWorker(store, createConfig(), { executePrompt } as unknown as DockerAgentRunner);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const claim = store.claimProcessTask.bind(store);
    vi.spyOn(store, "claimProcessTask").mockImplementationOnce(async input => {
      const claimed = await claim(input);
      await pending;
      return claimed;
    });
    const processing = worker.processTask(task.id);
    await vi.waitFor(() => expect(store.claimProcessTask).toHaveBeenCalledOnce());
    const stopped = worker.shutdown();
    release();
    await Promise.all([processing, stopped]);
    expect(executePrompt).not.toHaveBeenCalled();
    expect(await store.getTask(task.id)).toMatchObject({ status: "PENDING", runOwner: undefined });
  });

  it("drains a Docker runner without cancelling it, hands off its slot and restores pending tasks on restart", async () => {
    const store = new InMemoryStore();
    const active = await store.createTask(createStatusInput());
    const waiting = await store.createTask({ ...createStatusInput(), dedupeSuffix: "capacity-waiter" });
    const pending = await store.createTask({ ...createStatusInput(), dedupeSuffix: "pending-during-drain" });
    let finish!: (exit: number) => void;
    const execution = new Promise<number>(resolve => { finish = resolve; });
    const executePrompt = vi.fn(async (_options: { abortSignal: AbortSignal }) => execution);
    const enqueueTask = vi.fn(async () => undefined);
    const worker = await createEnforceWorker(store, { ...createConfig(), taskQueueProjectConcurrency: 1 },
      { executePrompt } as unknown as DockerAgentRunner, undefined, { enqueueTask });
    const processing = worker.processTask(active.id);
    await vi.waitFor(() => expect(executePrompt).toHaveBeenCalledOnce());
    await worker.processTask(waiting.id);
    expect(taskForOperatorApi((await store.getTask(waiting.id))!).waitingReason).toBe("project_capacity");
    enqueueTask.mockClear();
    let drained = false;
    const stopped = worker.shutdown().then(() => { drained = true; });
    try {
      await worker.processTask(pending.id);
      expect(drained).toBe(false);
      expect(executePrompt.mock.calls[0]![0].abortSignal.aborted).toBe(false);
      expect(await store.getTask(pending.id)).toMatchObject({ status: "PENDING" });
      expect(enqueueTask).not.toHaveBeenCalled();
    } finally {
      finish(0);
      await Promise.all([processing, stopped]);
    }
    expect(await store.getTask(active.id)).toMatchObject({ status: "COMPLETED" });
    expect(enqueueTask).toHaveBeenCalledOnce();
    expect(enqueueTask).toHaveBeenCalledWith(waiting.id, { delayMs: 1, projectSlotHandoff: true });
    const enqueue = vi.fn(async () => undefined);
    await reconcileProcessTasks({ store, queue: { enqueue } });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(waiting.id, { delayMs: 0, recoverPending: true });
    expect(enqueue).toHaveBeenCalledWith(pending.id, { delayMs: 0, recoverPending: true });
  });

  it("does not let an expired worker complete a task after another owner reclaims it", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    let releaseRunner: ((exitCode: number) => void) | undefined;
    let markRunnerStarted: (() => void) | undefined;
    const runnerStarted = new Promise<void>((resolve) => {
      markRunnerStarted = resolve;
    });
    const runner = {
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        markRunnerStarted?.();
        return new Promise<number>((resolve) => {
          releaseRunner = resolve;
        });
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    const processing = worker.processTask(task.id);
    await runnerStarted;
    await store.updateTask(task.id, { runClaimUntil: new Date(10_000).toISOString() });
    const reclaimed = await store.claimProcessTask({
      taskId: task.id,
      runOwner: "worker-b",
      claimUntil: new Date(220_000).toISOString(),
      workerPhase: "EXECUTING",
      now: new Date(100_000).toISOString(),
    });

    expect(reclaimed?.runOwner).toBe("worker-b");
    releaseRunner?.(0);
    await processing;

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("RUNNING");
    expect(updated?.runOwner).toBe("worker-b");
    expect(updated?.completedAt).toBeUndefined();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
  });

  it("aborts the runner and ignores late logs when a running task is superseded", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    let runnerSignal: AbortSignal | undefined;
    let markRunnerStarted: (() => void) | undefined;
    const runnerStarted = new Promise<void>((resolve) => {
      markRunnerStarted = resolve;
    });
    const runner = {
      executePrompt: vi.fn(async (options: { abortSignal?: AbortSignal }, events: RunnerEvents) => {
        runnerSignal = options.abortSignal;
        markRunnerStarted?.();
        return new Promise<number>((resolve) => {
          runnerSignal?.addEventListener("abort", () => {
            events.onStdout("late runner output");
            resolve(143);
          }, { once: true });
        });
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    try {
      const processing = worker.processTask(task.id);
      await runnerStarted;
      await store.updateTask(task.id, {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: "Superseded by newer MR auto-fix trigger",
        reportStatus: "SUPPRESSED",
        runOwner: undefined,
        runClaimUntil: undefined,
        workerPhase: undefined,
      });

      await vi.advanceTimersByTimeAsync(1_000);
      await processing;

      expect(runnerSignal?.aborted).toBe(true);
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      const updated = await store.getTask(task.id);
      expect(updated?.status).toBe("SUPERSEDED");
      const logs = await store.getLogs(task.id);
      expect(logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stream: "system",
            message: "Runner cancellation requested: task is SUPERSEDED",
          }),
        ]),
      );
      expect(logs.map((log) => log.message)).not.toContain("late runner output");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts auth preflight and does not start the runner when a running task is superseded", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    let authSignal: AbortSignal | undefined;
    let markAuthStarted: (() => void) | undefined;
    const authStarted = new Promise<void>((resolve) => {
      markAuthStarted = resolve;
    });
    const runner = {
      checkAuth: vi.fn(async (options: { abortSignal?: AbortSignal }, events: RunnerEvents) => {
        authSignal = options.abortSignal;
        markAuthStarted?.();
        return new Promise<number>((resolve) => {
          authSignal?.addEventListener("abort", () => {
            events.onStdout("late auth output");
            resolve(0);
          }, { once: true });
        });
      }),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    try {
      const processing = worker.processTask(task.id);
      await authStarted;
      await store.updateTask(task.id, {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: "Superseded by newer MR auto-fix trigger",
        reportStatus: "SUPPRESSED",
        runOwner: undefined,
        runClaimUntil: undefined,
        workerPhase: undefined,
      });

      await vi.advanceTimersByTimeAsync(1_000);
      await processing;

      expect(authSignal?.aborted).toBe(true);
      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      const updated = await store.getTask(task.id);
      expect(updated?.status).toBe("SUPERSEDED");
      const logs = await store.getLogs(task.id);
      expect(logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stream: "system",
            message: "Runner cancellation requested: task is SUPERSEDED",
          }),
        ]),
      );
      expect(logs.map((log) => log.message)).not.toContain("late auth output");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews the process claim while the runner is still executing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    let releaseRunner: ((exitCode: number) => void) | undefined;
    let markRunnerStarted: (() => void) | undefined;
    const runnerStarted = new Promise<void>((resolve) => {
      markRunnerStarted = resolve;
    });
    const runner = {
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
        markRunnerStarted?.();
        return new Promise<number>((resolve) => {
          releaseRunner = resolve;
        });
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner);

    try {
      const processing = worker.processTask(task.id);
      await runnerStarted;
      expect((await store.getTask(task.id))?.runClaimUntil).toBe(new Date(30 * 60_000).toISOString());

      await vi.advanceTimersByTimeAsync(15 * 60_000);

      expect((await store.getTask(task.id))?.runClaimUntil).toBe(new Date(45 * 60_000).toISOString());
      releaseRunner?.(0);
      await processing;
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates the queued status note when a task starts running", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      statusNoteId: "status-note-1",
      statusNoteState: "CREATED",
    });
    let releaseRunner: ((exitCode: number) => void) | undefined;
    const runner = {
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) =>
        new Promise<number>((resolve) => {
          releaseRunner = resolve;
        })
      ),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    const processing = worker.processTask(task.id);

    await vi.waitFor(() =>
      expect(reporter.reportSuppressedStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          id: task.id,
          status: "RUNNING",
          statusNoteId: "status-note-1",
        }),
        {
          status: "RUNNING",
          title: "CI Agent 任务运行中",
          lines: ["Runner 正在准备工作区和运行环境。"],
        },
      )
    );
    await expect(store.getLogs(task.id)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stream: "gitlab",
          message: "Updated GitLab status note status-note-1 as RUNNING",
        }),
      ]),
    );
    releaseRunner?.(0);
    await processing;
  });

  it("renews the process claim while merge request preparation is still running", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "full" },
      payload: { object_kind: "note" },
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "old-sha",
    });
    let releasePrepare: (() => void) | undefined;
    let markPrepareStarted: (() => void) | undefined;
    const prepareStarted = new Promise<void>((resolve) => {
      markPrepareStarted = resolve;
    });
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => {
        markPrepareStarted?.();
        await new Promise<void>((resolve) => {
          releasePrepare = resolve;
        });
        return { workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" };
      }),
      prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider: workspaceProvider as WorkerPreparationDependencies["workspaceProvider"],
    });

    try {
      const processing = worker.processTask(task.id);
      await prepareStarted;
      expect((await store.getTask(task.id))?.runClaimUntil).toBe(new Date(30 * 60_000).toISOString());

      await vi.advanceTimersByTimeAsync(15 * 60_000);

      expect((await store.getTask(task.id))?.runClaimUntil).toBe(new Date(45 * 60_000).toISOString());
      releasePrepare?.();
      await processing;
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a legacy null-generation manual MR task that predates the current lifecycle generation", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "full" },
      payload: { object_kind: "note" },
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "old-sha",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: task.project.id,
      mergeRequestIid: 7,
      generation: 2,
      generationStartedAt: new Date(Date.now() + 1_000).toISOString(),
      containerId: "ci-agent-mr-7-g2",
      workspacePath: "/tmp/ci-agent/group/project/mr-7-g2",
      headSha: "new-sha",
      status: "OPEN",
    });
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
      prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      workspaceProvider: workspaceProvider as WorkerPreparationDependencies["workspaceProvider"],
    });

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("CANCELLED");
    expect(updated?.generation).toBe(1);
    expect(updated?.errorMessage).toBe("Merge request lifecycle generation changed");
    expect(workspaceProvider.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
  });

  it("launches the task's agent from its own image override", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createStatusInput(), agent: "claude" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const config = {
      ...createConfig(),
      runnerImages: { claude: "ci/claude-runner:2", opencode: "ci/opencode-runner:1" },
    };
    const worker = await createEnforceWorker(store, config, runner, undefined);

    await worker.processTask(task.id);

    // The override used to be parsed for the status page only; both the auth
    // probe and the real run must launch from the same per-agent image.
    expect(runner.checkAuth).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "claude", runnerImage: "ci/claude-runner:2" }),
      expect.any(Object),
    );
    expect(runner.executePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "claude", runnerImage: "ci/claude-runner:2" }),
      expect.any(Object),
    );
  });

  it("blocks auth failures before running the main prompt", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        events.onStderr("codex login required");
        return 1;
      }),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const config = {
      ...createConfig(),
      codexHome: "/run/codex-home",
      codexHomeHost: "/host/codex-home",
      codexExecutable: "/usr/local/bin/codex",
      codexExecutableHost: "/host/bin/codex",
    };
    const worker = await createEnforceWorker(store, config, runner, reporter);

    await worker.processTask(task.id);

    expect(runner.checkAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: task.id,
        agent: "codex",
        runnerImage: "runner:latest",
        env: expect.objectContaining({ CODEX_HOME: "/run/codex-home" }),
        executables: { codex: "/usr/local/bin/codex" },
        volumeMounts: expect.arrayContaining([
          // Enforce mounts the resolved credential's own host directory, not the global codex home.
          expect.objectContaining({ source: "/host/credentials/enforce-system-codex", destination: "/run/codex-home" }),
          { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
        ]),
      }),
      expect.any(Object),
    );
    expect(runner.executePrompt).not.toHaveBeenCalled();
    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("BLOCKED_AUTH");
    expect(updated?.errorMessage).toContain("codex auth check failed");
    expect(reporter.reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, status: "BLOCKED_AUTH" }),
      expect.stringContaining("codex auth check failed"),
    );
    await expect(store.getLogs(task.id)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stream: "system", message: "Checking codex auth" }),
        expect.objectContaining({ stream: "stderr", message: "codex login required" }),
      ]),
    );
  });

  it.each([
    "without registry",
    "with issued token",
    "with issuance failure",
  ] as const)("reuses the credential gate for a Docker custom provider (%s)", async (delivery) => {
    const apiKey = "custom-provider-key";
    const encryptionKey = Buffer.alloc(32, 7);
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createStatusInput(), agent: "opencode" });
    await store.createCredential({
      id: "provider_1",
      method: "openai_chat",
      label: "provider",
      ownerGitlabUserId: 1,
      ownerUsername: "carol",
      encryptedMaterial: encryptCustomProviderSecret(
        { baseUrl: "https://provider.example/v1", apiKey },
        encryptionKey,
      ),
    });
    await store.createCredentialBinding({
      id: "binding_1",
      credentialId: "provider_1",
      runnerAgent: "opencode",
      targetKind: "system",
      boundByUserId: 1,
    });
    const resolveCredentialAttribution = vi.fn(async () => {
      throw new Error("second lookup unavailable");
    });
    const runner = {
      checkAuth: vi.fn(async () => 1),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const config = ownCredentialSetup({
      ...createConfig(),
      credentialsRootHost: "/host/credentials",
      gitlabUserTokenEncryptionKey: encryptionKey.toString("base64"),
      providerProxyToken: "synthetic-static-copilot-token",
    });
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    if (delivery === "with issuance failure") issue.mockRejectedValueOnce(new Error("synthetic issuance failure"));
    const credentialDelivery = createCopilotCredentialDelivery({ tokens, config });
    const worker = await createEnforceWorker(store, config, runner, undefined, {
      ...(delivery === "without registry" ? {} : {
        credentialDelivery,
        credentialDeliveries: createCredentialDeliveryRegistry([
          credentialDelivery,
          createCustomCredentialDelivery({ tokens, config }),
        ]),
      }),
      credentialScopeGate: async () => ({
        kind: "allowed",
        halt: false,
        resolution: {
          ok: true,
          credentialId: "provider_1",
          bindingId: "binding_1",
          ownerGitlabUserId: 1,
          ownerUsername: "carol",
          label: "provider",
          method: "openai_chat",
          modelMapping: { model: "public/glm-5.3" },
          source: "system",
          exclusions: [],
        },
        attribution: {
          credentialId: "provider_1",
          ownerUsername: "carol",
          label: "provider",
          source: "system",
        },
      }),
      resolveCredentialAttribution,
    });

    await worker.processTask(task.id);

    expect(resolveCredentialAttribution).not.toHaveBeenCalled();
    expect(runner.checkAuth).not.toHaveBeenCalled();
    if (delivery === "with issuance failure") {
      expect(issue).toHaveBeenCalledOnce();
      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(await store.getTask(task.id)).toMatchObject({
        status: "FAILED",
        errorMessage: expect.stringContaining("自定义网关的代理令牌签发失败"),
      });
      return;
    }

    const token = delivery === "with issued token" ? (await issue.mock.results[0]!.value).token : apiKey;
    expect(runner.executePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({
          CI_AGENT_CUSTOM_PROVIDER_API_KEY: token,
          OPENCODE_CONFIG_CONTENT: expect.stringContaining("ci-agent-custom"),
        }),
        extraArgs: ["--model", "ci-agent-custom/public/glm-5.3"],
      }),
      expect.any(Object),
    );
    if (delivery === "with issued token") {
      expect(issue).toHaveBeenCalledOnce();
      const launch = JSON.stringify(vi.mocked(runner.executePrompt).mock.calls[0]![0].env);
      expect(launch).not.toContain(apiKey);
      expect(launch).not.toContain(config.providerProxyToken);
      expect(launch).toContain("/proxy/gateway/provider_1");
    }
  });


  it.each([
    ["unbind", "before-auth"],
    ["disable", "before-auth"],
    ["unbind", "during-auth"],
    ["disable", "during-auth"],
  ] as const)(
    "fails closed when the admitted credential is %s %s",
    async (change, timing) => {
      const store = new InMemoryStore();
      const task = await store.createTask(createStatusInput());
      await seedEnforceCredential(store);
      await store.createCredentialBinding({
        id: "binding_1",
        credentialId: "cred_1",
        runnerAgent: "codex",
        targetKind: "project",
        targetRef: "123",
        boundByUserId: 1,
      });
      const invalidate = async () => {
        if (change === "unbind") {
          await store.deleteCredentialBinding("binding_1");
        } else {
          await store.updateCredential("cred_1", { disabledReason: "manual" });
        }
      };
      const runner = {
        checkAuth: vi.fn(async () => {
          if (timing === "during-auth") await invalidate();
          return 0;
        }),
        executePrompt: vi.fn(async () => 0),
      } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(
        store,
        ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
        runner,
        undefined,
        {
          credentialScopeGate: async () => {
            if (timing === "before-auth") await invalidate();
            return {
              kind: "allowed",
              halt: false,
              resolution: {
                ok: true,
                credentialId: "cred_1",
                bindingId: "binding_1",
                ownerGitlabUserId: 1,
                ownerUsername: "carol",
                label: "seed",
                method: "oauth",
                source: "project",
                layerRef: "123",
                exclusions: [],
              },
              attribution: {
                credentialId: "cred_1",
                ownerUsername: "carol",
                label: "seed",
                source: "project",
              },
            };
          },
        },
      );

      await worker.processTask(task.id);

      expect(runner.checkAuth).toHaveBeenCalledTimes(timing === "during-auth" ? 1 : 0);
      expect(runner.executePrompt).not.toHaveBeenCalled();
      const failed = await store.getTask(task.id);
      expect(failed?.status).toBe("FAILED");
      expect(failed?.errorMessage).not.toContain("cred_1");
      expect(failed?.errorMessage).not.toContain("binding_1");
    },
  );

  it("keeps native opencode auth checks for the default Provider", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createStatusInput(), agent: "opencode" });
    // Enforce refuses an opencode native launch without a model ("opencode 原生路由缺少模型").
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, {
      perAgent: { opencode: { model: "anthropic/claude-sonnet-4-5" } },
    });
    const runner = {
      checkAuth: vi.fn(async () => 1),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner);

    await worker.processTask(task.id);

    expect(runner.checkAuth).toHaveBeenCalledOnce();
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.status).toBe("BLOCKED_AUTH");
  });

  it.each(["claude", "codex"] as const)("uses the launch-specific auth check for Copilot %s", async (agent) => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createStatusInput(), agent });
    await seedEnforceCredential(store, { method: "copilot" });
    const runner = {
      checkAuth: vi.fn(async () => 1),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const config = ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" });
    const worker = await createEnforceWorker(store, config, runner, undefined, {
      resolveCredentialAttribution: copilotCredentialAttribution(),
      credentialDelivery: createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }),
    });

    await worker.processTask(task.id);

    if (agent === "claude") {
      expect(runner.checkAuth).toHaveBeenCalledOnce();
      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect((await store.getTask(task.id))?.status).toBe("BLOCKED_AUTH");
    } else {
      expect(runner.checkAuth).not.toHaveBeenCalled();
      expect(runner.executePrompt).toHaveBeenCalledOnce();
      expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    }
  });

  it("mounts only the task agent's credential dir under enforce, not the default agent's", async () => {
    const store = new InMemoryStore();
    // defaultAgent 与 task.agent 故意不同：调用点若把 task.agent 写成
    // config.defaultAgent，legacy 下不可观测，只有这条会红。
    const task = await store.createTask({ ...createStatusInput(), agent: "claude" });
    await seedEnforceCredential(store, { agent: "claude" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const config = ownCredentialSetup({
      ...createConfig(),
      credentialsRootHost: "/host/credentials",
      defaultAgent: "codex" as const,
      codexHome: "/run/secrets/codex-home",
      codexHomeHost: "/host/codex-home",
      claudeConfigDir: "/run/secrets/claude",
      claudeConfigHost: "/host/claude-home",
      opencodeConfigDir: "/run/secrets/opencode",
      opencodeConfigHost: "/host/opencode-home",
    });
    const worker = await createEnforceWorker(store, config, runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    const call = (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const mounts = call.volumeMounts;
    // 收窄后挂的是凭证目录，不再是任何一条全局目录。
    expect(mounts).toContainEqual({
      source: "/host/credentials/cred_1",
      destination: "/run/secrets/claude",
      readOnly: false,
    });
    expect(mounts).not.toContainEqual(
      expect.objectContaining({ destination: "/run/secrets/codex-home" }),
    );
    expect(mounts).not.toContainEqual(
      expect.objectContaining({ destination: "/run/secrets/opencode" }),
    );
    expect(call.env.CLAUDE_CONFIG_DIR).toBe("/run/secrets/claude");
    expect(call.env.CODEX_HOME).toBeUndefined();
    expect(call.env.OPENCODE_CONFIG_DIR).toBeUndefined();
  });

  it("fails the task closed when enforce cannot resolve a credential", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      { credentialScopeGate: async () => ({ kind: "skipped", halt: false }) },
    );

    await worker.processTask(task.id);

    expect(runner.executePrompt).not.toHaveBeenCalled();
    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("FAILED");
    expect(updated?.errorMessage).toContain("未找到可用凭证");
  });

  it("keeps deployment details out of the failure message when enforce finds no credential", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      { credentialScopeGate: async () => ({ kind: "skipped", halt: false }) },
    );

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    // errorMessage 会经终态状态备注外泄给项目 REPORTER+，口径与 P2-3 的闸门一致。
    expect(updated?.errorMessage).not.toContain("CREDENTIAL_SCOPE_MODE");
    expect(updated?.errorMessage).toContain("未找到可用凭证");
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages.some((message) => message.includes("凭证作用域已启用"))).toBe(true);
  });

  it("refuses to launch a copilot credential whose proxy route cannot work", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { method: "copilot" });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      // providerProxyToken 未配置 → copilot 路由压根无法工作。
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      {
        resolveCredentialAttribution: async () => ({
          credentialId: "cred_1",
          ownerUsername: "carol",
          label: "seed",
          source: "project" as const,
          method: "copilot" as const,
        }),
      },
    );

    await worker.processTask(task.id);

    // P3-4 起路由由 method 决定，所以拒绝点从「注入体与路由不符」（P2-4 的
    // assertInjectionUnderEnforce，仍由 credential-injection.test 直接覆盖）
    // 前移到路由自身的前置校验。关键不变量一致：不建容器、不静默改走原生。
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.status).toBe("FAILED");
    // errorMessage 会经终态状态备注贴到 MR：只能是通用文案，部署配置项名字
    // 与凭证 id 只许进 addLog。
    const failed = await store.getTask(task.id);
    expect(failed?.errorMessage).toContain("Copilot 路由当前不可用");
    expect(failed?.errorMessage).not.toContain("PROVIDER_AUTH_DIR");
    expect(failed?.errorMessage).not.toContain("cred_1");
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages.some((message) => message.includes("PROVIDER_AUTH_DIR"))).toBe(true);
  });

  it("fails with the lookup-error message instead of using global credentials when the lookup fails without a gate", async () => {
    // No gate outcome (an unwired / recovery path) means no PENDING retry
    // channel: the lookup error fails the task, never launches on the
    // deployment-wide credentials.
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store);
    vi.spyOn(store, "getCredential").mockRejectedValue(new Error("db unreachable"));
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const config = ownCredentialSetup({
      ...createConfig(),
      credentialsRootHost: "/host/credentials",
      codexHomeHost: "/host/codex-home",
      claudeConfigHost: "/host/claude-home",
      opencodeConfigHost: "/host/opencode-home",
    });
    const worker = await createEnforceWorker(store, config, runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    const failed = await store.getTask(task.id);
    expect(failed?.status).toBe("FAILED");
    expect(failed?.errorMessage).toContain("凭证门禁 / 凭证注入查询异常");
    expect(failed?.errorMessage).not.toContain("db unreachable");
    expect(runner.executePrompt).not.toHaveBeenCalled();
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages.some((message) => message.includes("凭证注入查询异常：db unreachable"))).toBe(true);
    expect(messages.some((message) => message.includes("launching with global credentials"))).toBe(false);
    vi.restoreAllMocks();
  });


  it("narrows retained MR containers to the resolved credential dir and tags them with it", async () => {
    const mrInput = {
      ...createStatusInput(),
      trigger: "MR_ASSIGNED_REVIEW" as const,
      command: undefined,
      payload: {
        object_kind: "merge_request",
        providerPreResolved: { agent: "codex", credentialId: "cred_1", resolvedAt: new Date().toISOString() },
      },
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "old-sha",
    };
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
      prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runFor = async (credentialId = "cred_1") => {
      const store = new InMemoryStore();
      const task = await store.createTask({
        ...mrInput,
        payload: { ...mrInput.payload, providerPreResolved: { ...mrInput.payload.providerPreResolved, credentialId } },
      });
      await seedEnforceCredential(store, { id: credentialId });
      const runner = {
        ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
        executePromptInContainer: vi.fn(async () => 0),
        executePrompt: vi.fn(async () => 0),
      } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(
        store,
        ownCredentialSetup({
          ...createConfig(),
          credentialsRootHost: "/host/credentials",
          codexHomeHost: "/host/codex-home",
          claudeConfigHost: "/host/claude-home",
          opencodeConfigHost: "/host/opencode-home",
        }),
        runner,
        undefined,
        {
          workspaceProvider: workspaceProvider as WorkerPreparationDependencies["workspaceProvider"],
          resolveCredentialAttribution: enforceCredentialAttribution(credentialId),
        },
      );
      await worker.processTask(task.id);
      return (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    };

    const enforced = await runFor();
    // worker 侧接线后 retained 路径按本次解析的凭证目录收窄；另两条全局目录既不
    // 挂也不再出现在 env 里，凭证目录进 managed 集合。
    expect(enforced.volumeMounts).toContainEqual(
      expect.objectContaining({ source: "/host/credentials/cred_1", destination: "/run/secrets/codex-home" }),
    );
    expect(enforced.volumeMounts).not.toContainEqual(
      expect.objectContaining({ destination: "/run/secrets/claude" }),
    );
    expect(enforced.env.CODEX_HOME).toBe("/run/secrets/codex-home");
    expect(enforced.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(enforced.env.OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(enforced.labels["ci-agent.credential-id"]).toBe("cred_1");
    expect(enforced.managedMountDestinations).toContain("/run/secrets/codex-home");

    // §5.3 口径：同一 MR 解析到别的凭证时标签就是新值，因而与旧容器不一致、
    // 会按现有比对逻辑重建。这里只锁本任务的输出契约，不断言 docker 侧行为。
    const switched = await runFor("cred_2");
    expect(switched.labels["ci-agent.credential-id"]).toBe("cred_2");
  });

  it("records the container's credential on the lifecycle row and creates no container when there is none", async () => {
    const mrInput = {
      ...createStatusInput(),
      trigger: "MR_ASSIGNED_REVIEW" as const,
      command: undefined,
      payload: {
        object_kind: "merge_request",
        providerPreResolved: { agent: "codex", credentialId: "cred_1", resolvedAt: new Date().toISOString() },
      },
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "old-sha",
    };
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
      prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    } as unknown as WorkerPreparationDependencies["workspaceProvider"];
    const runFor = async (
      store: InMemoryStore,
      payload: Record<string, unknown>,
    ) => {
      const task = await store.createTask({ ...mrInput, payload: { ...mrInput.payload, ...payload } });
      const runner = {
        ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
        executePromptInContainer: vi.fn(async () => 0),
        executePrompt: vi.fn(async () => 0),
      } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(
        store,
        ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
        runner,
        undefined,
        {
          workspaceProvider,
          // actorless 自动修复：没有身份就没有归属，盖印也不写 credentialId。
          ...(payload.providerPreResolved
            ? { resolveCredentialAttribution: enforceCredentialAttribution() }
            : {}),
        },
      );
      await worker.processTask(task.id);
      return {
        task: await store.getTask(task.id),
        created: (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]?.[0],
      };
    };

    const store = new InMemoryStore();
    await seedEnforceCredential(store, { id: "cred_1" });
    expect((await runFor(store, {})).created).toBeDefined();
    expect((await store.getMergeRequestLifecycle(123, 7))?.credentialId).toBe("cred_1");
    expect((await store.listOpenMergeRequestLifecyclesByCredential("cred_1")).map((row) => row.key))
      .toEqual(["123:7"]);

    // 下一次运行确认没有凭证（无 credentialId）：不再以全局凭证目录建 retained 容器，
    // 与非 retained 路径同一断言 fail-closed；容器没重建，行上的 cred_1 仍与事实一致。
    const denied = await runFor(store, { providerPreResolved: undefined });
    expect(denied.created).toBeUndefined();
    expect(denied.task?.status).toBe("FAILED");
    expect(denied.task?.errorMessage).toContain("未找到可用凭证");
    expect((await store.getMergeRequestLifecycle(123, 7))?.credentialId).toBe("cred_1");
  });

  it("keeps the previous credential expectations when the creation-time lookup throws", async () => {
    const store = new InMemoryStore();
    await seedEnforceCredential(store, { id: "cred_1" });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 7,
      containerId: "ci-agent-mr-123-7",
      workspacePath: "/tmp/ci-agent/group/project/mr-7",
      status: "OPEN",
      credentialId: "cred_1",
    });
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_ASSIGNED_REVIEW" as const,
      command: undefined,
      payload: {
        object_kind: "merge_request",
        providerPreResolved: { agent: "codex", credentialId: "cred_1", resolvedAt: new Date().toISOString() },
      },
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "old-sha",
    });
    // 第一次 getCredential 抛错（DB 抖动），沿用 lifecycle 记下的凭证再解析一次。
    let failures = 1;
    const realGet = store.getCredential.bind(store);
    vi.spyOn(store, "getCredential").mockImplementation(async (id: string) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("db flaked");
      }
      return realGet(id);
    });
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials", codexHomeHost: "/host/codex-home" }),
      runner,
      undefined,
      {
        workspaceProvider: {
          prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
          prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
          isWorkspaceDirty: vi.fn(async () => false),
          discardIssueWorkspace: vi.fn(async () => undefined),
        } as unknown as WorkerPreparationDependencies["workspaceProvider"],
        resolveCredentialAttribution: enforceCredentialAttribution(),
      },
    );

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).not.toBe("FAILED");
    const created = (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // 上一次的期望：单条凭证挂载。退回三目录全挂会立刻判 mismatch 并重建。
    expect(created.volumeMounts).toContainEqual(
      expect.objectContaining({ source: "/host/credentials/cred_1", destination: "/run/secrets/codex-home" }),
    );
    expect(created.volumeMounts).not.toContainEqual(
      expect.objectContaining({ source: "/host/codex-home" }),
    );
    expect(created.labels["ci-agent.credential-id"]).toBe("cred_1");
  });

  it("creates no retained container and fails with the lookup-error message when both creation-time lookups throw", async () => {
    const store = new InMemoryStore();
    await seedEnforceCredential(store, { id: "cred_1" });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 7,
      containerId: "ci-agent-mr-123-7",
      workspacePath: "/tmp/ci-agent/group/project/mr-7",
      status: "OPEN",
      credentialId: "cred_1",
    });
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_ASSIGNED_REVIEW" as const,
      command: undefined,
      payload: {
        object_kind: "merge_request",
        providerPreResolved: { agent: "codex", credentialId: "cred_1", resolvedAt: new Date().toISOString() },
      },
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "old-sha",
    });
    // 同一个抖动窗口内两次 getCredential 都抛错：写入侧若按「确认无凭证」清空行，
    // 这个仍挂着 cred_1 目录的容器会从按凭证反查里永久消失，解绑也不再停它。
    vi.spyOn(store, "getCredential").mockImplementation(async () => {
      throw new Error("db flaked");
    });
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials", codexHomeHost: "/host/codex-home" }),
      runner,
      undefined,
      {
        workspaceProvider: {
          prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
          prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
          isWorkspaceDirty: vi.fn(async () => false),
          discardIssueWorkspace: vi.fn(async () => undefined),
        } as unknown as WorkerPreparationDependencies["workspaceProvider"],
        resolveCredentialAttribution: enforceCredentialAttribution(),
      },
    );

    await worker.processTask(task.id);

    // 上一次的凭证也解析不出：不得以全局凭证目录建一个会跨任务存活的 retained 容器。
    // 任务已是 RUNNING、没有 PENDING 重试通道，直接以查询异常失败。
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    const failed = await store.getTask(task.id);
    expect(failed?.status).toBe("FAILED");
    expect(failed?.errorMessage).toContain("凭证门禁 / 凭证注入查询异常");
    expect(failed?.errorMessage).not.toContain("db flaked");
    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n"))
      .toContain("上一次凭证也无法解析，不创建 retained 容器：db flaked");
    // 抛错 ≠ 确认无凭证：行上的 cred_1 不被清空。
    expect((await store.getMergeRequestLifecycle(123, 7))?.credentialId).toBe("cred_1");
    expect((await store.listOpenMergeRequestLifecyclesByCredential("cred_1")).map((row) => row.key))
      .toEqual(["123:7"]);
    vi.restoreAllMocks();
  });

  it("creates no retained container when the creation-time lookup throws and the lifecycle has no previous credential", async () => {
    const store = new InMemoryStore();
    await seedEnforceCredential(store, { id: "cred_1" });
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_ASSIGNED_REVIEW" as const,
      command: undefined,
      payload: {
        object_kind: "merge_request",
        providerPreResolved: { agent: "codex", credentialId: "cred_1", resolvedAt: new Date().toISOString() },
      },
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "old-sha",
    });
    vi.spyOn(store, "getCredential").mockRejectedValue(new Error("db flaked"));
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials", codexHomeHost: "/host/codex-home" }),
      runner,
      undefined,
      {
        workspaceProvider: {
          prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
          prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
          isWorkspaceDirty: vi.fn(async () => false),
          discardIssueWorkspace: vi.fn(async () => undefined),
        } as unknown as WorkerPreparationDependencies["workspaceProvider"],
        resolveCredentialAttribution: enforceCredentialAttribution(),
      },
    );

    await worker.processTask(task.id);

    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    const failed = await store.getTask(task.id);
    expect(failed?.status).toBe("FAILED");
    expect(failed?.errorMessage).toContain("凭证门禁 / 凭证注入查询异常");
    vi.restoreAllMocks();
  });

  it("stops the container it just created when the credential was invalidated mid-creation", async () => {
    // 容器先起、lifecycle 行后写。这中间（docker pull/create/start 可达数十秒）解绑
    // 或删除落下来时，按凭证反查还看不到这一行，失效器就漏停了这个容器——它会带着
    // 一条已失效的凭证目录被后续任务反复复用，且没有巡检会补停它。
    const runFor = async (invalidate: (store: InMemoryStore) => Promise<void>) => {
      const store = new InMemoryStore();
      await seedEnforceCredential(store, { id: "cred_1" });
      const task = await store.createTask({
        ...createStatusInput(),
        trigger: "MR_ASSIGNED_REVIEW" as const,
        command: undefined,
        payload: {
          object_kind: "merge_request",
          providerPreResolved: { agent: "codex", credentialId: "cred_1", resolvedAt: new Date().toISOString() },
        },
        mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
        headSha: "old-sha",
      });
      const runner = {
        // 容器创建期间凭证失效：在 ensure 内部触发，正是评审描述的窗口。
        ensurePersistentContainer: vi.fn(async () => {
          await invalidate(store);
          return "ci-agent-mr-123-7";
        }),
        stopPersistentContainer: vi.fn(async () => undefined),
        executePromptInContainer: vi.fn(async () => 0),
        executePrompt: vi.fn(async () => 0),
      } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(
        store,
        ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
        runner,
        undefined,
        {
          workspaceProvider: {
            prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
            prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
            isWorkspaceDirty: vi.fn(async () => false),
            discardIssueWorkspace: vi.fn(async () => undefined),
          } as unknown as WorkerPreparationDependencies["workspaceProvider"],
          resolveCredentialAttribution: enforceCredentialAttribution(),
        },
      );
      await worker.processTask(task.id);
      return { store, runner, taskId: task.id };
    };

    const deleted = await runFor((store) => store.deleteCredential("cred_1").then(() => undefined));
    expect(deleted.runner.stopPersistentContainer).toHaveBeenCalledWith("ci-agent-mr-123-7");
    expect((await deleted.store.getTask(deleted.taskId))?.status).not.toBe("COMPLETED");
    // 凭证 id 只留在日志里，errorMessage 会经终态备注外泄给 REPORTER+。
    expect((await deleted.store.getTask(deleted.taskId))?.errorMessage).not.toContain("cred_1");

    const disabled = await runFor(async (store) => {
      await store.updateCredential("cred_1", { disabledReason: "owner_blocked" });
    });
    expect(disabled.runner.stopPersistentContainer).toHaveBeenCalledWith("ci-agent-mr-123-7");
  });

  it("keeps a still-usable credential's container after creation", async () => {
    const store = new InMemoryStore();
    await seedEnforceCredential(store, { id: "cred_1" });
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_ASSIGNED_REVIEW" as const,
      command: undefined,
      payload: {
        object_kind: "merge_request",
        providerPreResolved: { agent: "codex", credentialId: "cred_1", resolvedAt: new Date().toISOString() },
      },
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "old-sha",
    });
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      stopPersistentContainer: vi.fn(async () => undefined),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      {
        workspaceProvider: {
          prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
          prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
          isWorkspaceDirty: vi.fn(async () => false),
          discardIssueWorkspace: vi.fn(async () => undefined),
        } as unknown as WorkerPreparationDependencies["workspaceProvider"],
        resolveCredentialAttribution: enforceCredentialAttribution(),
      },
    );

    await worker.processTask(task.id);

    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();
  });

  it("labels a recovered retained container with the stamped credential, not the creation-time snapshot", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_ASSIGNED_REVIEW" as const,
      command: undefined,
      payload: {
        object_kind: "merge_request",
        providerPreResolved: { agent: "codex", credentialId: "cred_old", resolvedAt: new Date().toISOString() },
        // 上一次运行的盖印：绑定在创建与启动之间改过，标签必须跟实际用的那条走，
        // 否则 P2-7 按标签停容器时会漏掉被解绑的凭证。
        providerResolved: { actual: "default", credentialId: "cred_1" },
      },
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "old-sha",
    });
    await seedEnforceCredential(store, { id: "cred_1" });
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({
        ...createConfig(),
        credentialsRootHost: "/host/credentials",
      }),
      runner,
      undefined,
      {
        workspaceProvider: {
          prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
          prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
          isWorkspaceDirty: vi.fn(async () => false),
          discardIssueWorkspace: vi.fn(async () => undefined),
        } as unknown as WorkerPreparationDependencies["workspaceProvider"],
        resolveCredentialAttribution: enforceCredentialAttribution(),
      },
    );

    await worker.processTask(task.id);

    const created = (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(created.labels["ci-agent.credential-id"]).toBe("cred_1");
  });

  // P3-4：enforce 下 provider 路由的唯一依据是凭证行的 method，providers.json
  // 在这条路径上已无影响力，代理不可用也不再换路由继续跑。
  it("按凭证 method 路由到 copilot，并且不产出 degradedReason", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { method: "copilot" });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const config = ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" });
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    const worker = await createEnforceWorker(store, config, runner, undefined, {
      resolveCredentialAttribution: copilotCredentialAttribution(),
      credentialDelivery: createCopilotCredentialDelivery({ tokens, config }),
    });

    await worker.processTask(task.id);

    const call = (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(issue).toHaveBeenCalledOnce();
    const issued = await issue.mock.results[0]!.value;
    expect(call.env.OPENAI_API_KEY).toBe(issued.token);
    const resolved = ((await store.getTask(task.id))?.payload as { providerResolved?: Record<string, unknown> })
      .providerResolved;
    expect(resolved).toMatchObject({ actual: "copilot" });
    expect(resolved).not.toHaveProperty("degradedReason");
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages.some((message) => message.includes("falling back to native credentials"))).toBe(false);
  });

  it("does not report a native method from an unmounted legacy home", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const codexHome = await mkdtemp(path.join(tmpdir(), "worker-legacy-home-"));
    const executePrompt = vi.fn(async () => 0);
    const runner = { executePrompt } as unknown as DockerAgentRunner;
    try {
      await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "fixture-legacy-key" }));
      const worker = await createEnforceWorker(store, ownCredentialSetup({ ...createConfig(), codexHome }), runner);
      await worker.processTask(task.id);
      expect(executePrompt).not.toHaveBeenCalled();
      const saved = (await store.getTask(task.id))!;
      expect(providerResolvedFromTask(saved)).toMatchObject({ actual: "default" });
      expect(providerResolvedFromTask(saved)?.nativeMethod).toBeUndefined();
    } finally {
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  it("原生凭证的 nativeMethod 直接取自 method，不再读全局凭证文件", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      { resolveCredentialAttribution: enforceCredentialAttribution() },
    );

    await worker.processTask(task.id);

    const call = (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(call.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(((await store.getTask(task.id))?.payload as { providerResolved?: Record<string, unknown> }).providerResolved)
      .toMatchObject({ actual: "default", nativeMethod: "oauth" });
  });

  it.each([
    { agent: "codex", scopeKind: "project", scopeRef: "123" },
    { agent: "claude", scopeKind: "group", scopeRef: "group" },
  ] as const)("injects and records Copilot $scopeKind effort for $agent while keeping the binding model", async ({ agent, scopeKind, scopeRef }) => {
    resetMirrorDegradedForTests();
    const store = new InMemoryStore();
    await store.upsertRunPreference({ scopeKind: "system" }, {
      perAgent: { [agent]: { effort: "low" } },
    });
    await store.upsertRunPreference({ scopeKind, scopeRef }, {
      perAgent: { [agent]: { model: "native-preference-model", effort: "high" } },
    });
    const task = await store.createTask({
      ...createStatusInput(), agent, triggerActor: { gitlabUserId: 42, username: "alice" },
    });
    await seedEnforceCredential(store, { method: "copilot" });
    const boundCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModelsForCredential").mockResolvedValue({
      models: [{ id: "bound-model", supportedEndpoints: ["/responses"] }], fetchedAt: new Date().toISOString(),
    });
    const modelMapping = agent === "codex" ? { model: "bound-model" } : {
      ANTHROPIC_MODEL: "bound-model",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "bound-model",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "bound-model",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "bound-model",
    };
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const config = ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" });
    const worker = await createEnforceWorker(store, config, runner, undefined, {
      credentialDelivery: createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }),
      resolveCredentialAttribution: async () => ({ ...await copilotCredentialAttribution()(), modelMapping }),
    });
    try {
      await worker.processTask(task.id);

      expect(runner.executePrompt).toHaveBeenCalledOnce();
      const call = (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      if (agent === "codex") {
        expect(call.commandConfig).toEqual({ agent: "codex", overrides: expect.arrayContaining(["model=bound-model", "model_reasoning_effort=high"]) });
      } else {
        expect(call.env.ANTHROPIC_MODEL).toBe("bound-model");
        expect(call.extraArgs).toEqual(expect.arrayContaining(["--effort", "high"]));
      }
      expect(providerResolvedFromTask({ payload: (await store.getTask(task.id))?.payload })?.preference).toEqual({
        effort: { value: "high", source: scopeKind, ref: scopeRef },
      });
    } finally {
      boundCatalog.mockRestore();
    }
  });

  it.each(["available", "missing", "empty", "unavailable"] as const)("checks a bound Copilot model against its own account catalog (%s)", async (catalogState) => {
    const legacyCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModels").mockResolvedValue({
      models: [{ id: "deployment-only-model" }], fetchedAt: "2026-09-18T00:00:00.000Z",
    });
    const boundCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModelsForCredential");
    if (catalogState === "unavailable") {
      boundCatalog.mockRejectedValue(new Error("catalog temporarily unavailable"));
    } else {
      boundCatalog.mockResolvedValue({
        models: catalogState === "empty" ? [] : [{
          id: catalogState === "available" ? "personal-model" : "other-personal-model", supportedEndpoints: ["/responses"],
        }],
        fetchedAt: "2026-09-18T00:00:00.000Z",
      });
    }
    try {
      const store = new InMemoryStore();
      const task = await store.createTask(createStatusInput());
      await seedEnforceCredential(store, { id: "personal-b", method: "copilot" });
      const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
      const config = ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" });
      const worker = await createEnforceWorker(store, config, runner, undefined, {
        credentialDelivery: createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }),
        resolveCredentialAttribution: async () => ({
          ...await copilotCredentialAttribution("personal-b")(), modelMapping: { model: "personal-model" },
        }),
      });
      await worker.processTask(task.id);
      expect(boundCatalog).toHaveBeenCalledWith("personal-b");
      expect(legacyCatalog).not.toHaveBeenCalled();
      if (catalogState === "available" || catalogState === "unavailable") {
        expect(runner.executePrompt).toHaveBeenCalledTimes(1);
        expect((runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls[0]![0].commandConfig?.overrides).toContain("model=personal-model");
      } else {
        expect(runner.executePrompt).not.toHaveBeenCalled();
        expect((await store.getTask(task.id))?.errorMessage).toContain(catalogState === "empty"
          ? "当前 Copilot 账号没有可用的聊天模型"
          : "Copilot 目录中没有模型 personal-model");
      }
    } finally {
      legacyCatalog.mockRestore();
      boundCatalog.mockRestore();
    }
  });

  it("RUNNING 恢复路径绕过闸门时，缺代理令牌让任务失败而不是注入 undefined", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { method: "copilot" });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      // providerProxyToken 未配置：闸门探测只在 PENDING 跑，这条路径只剩
      // providerLaunchForResolved 自身的前置校验兜底。
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      {
        credentialScopeGate: async () => ({ kind: "skipped", halt: false }),
        resolveCredentialAttribution: copilotCredentialAttribution(),
      },
    );

    await worker.processTask(task.id);

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.status).toBe("FAILED");
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages.some((message) => message.includes("Provider preflight failed"))).toBe(true);
  });

  it("解析一次即复用：路由与盖印不得各解析一遍", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store);
    const resolveCredentialAttribution = vi.fn(enforceCredentialAttribution());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      { resolveCredentialAttribution },
    );

    await worker.processTask(task.id);

    // 两次解析之间绑定可能变化，路由与记录就会指向不同的凭证。
    expect(resolveCredentialAttribution).toHaveBeenCalledTimes(1);
  });

  it.each(["checkout", "runner-start", "model-access"] as const)(
    "reports the same %s failure stage from Docker and signed Substrate results", async failure => {
      for (const backend of ["docker", "substrate"] as const) {
        const native = backend === "substrate";
        const store = new InMemoryStore();
        const headSha = "a".repeat(40), baseSha = "b".repeat(40);
        const mergeRequest = { iid: 29, sourceBranch: "feature", targetBranch: "main", title: "Fixture review" };
        const task = await store.createTask({ ...createStatusInput(), trigger: "SLASH_REVIEW", generation: 1, mergeRequest, headSha,
          command: { kind: "review", scope: "diff" }, payload: native ? { providerResolved: { actual: "custom", gateway: "codex-native-oauth",
            credentialId: "fixture-credential", model: "fixture-model" } } : {} });
        const projectId = task.project.id;
        const getMergeRequest = async () => ({ state: "opened", iid: mergeRequest.iid, project_id: projectId,
          source_project_id: projectId, source_branch: mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch,
          diff_refs: { base_sha: baseSha, start_sha: baseSha, head_sha: headSha } });
        let staged: SubstrateReviewInput | undefined;
        const substrateReview = native ? new SubstrateReviewDispatcher({
          project: task.project, modelProvider: "codex-native-oauth", gitlabOrigin: "https://gitlab.example",
          gitlab: { getMergeRequest, getProject: async () => ({ id: projectId, path_with_namespace: task.project.pathWithNamespace }) },
          receipts: { stagedInput: async () => staged, stageInput: async (_id, _owner, _run, input) => { staged = input; return true; },
            // Ordinary reviews send the generic model stage. View rounds can also report model-access.
            result: async () => ({ status: "failed", targetSha: headSha, stage: failure === "model-access" ? "model" : failure, exitCode: 1 }) },
          plan: vi.fn(), actors: { start: vi.fn() }, runs: { get: async runId => ({
            runId, taskId: task.id, targetSha: headSha, revision: 1, templateVersion: "v1", planHash: "fixture",
            actor: { atespace: "ci", name: "fixture" }, actorTemplate: { atespace: "ci", name: "codex" },
            progress: { state: "running", actorUid: "fixture-private-uid" },
          }) },
        }) : undefined;
        const message = "You do not have access to this model at https://private.example/request";
        const run = vi.fn(async (_options: unknown, events: RunnerEvents) => {
          events.onStdout(JSON.stringify({ type: "turn.failed", error: { message } }) + "\n");
          return 1;
        });
        const runner = { executePromptInContainer: run, ensurePersistentContainer: async () => {
          if (failure === "runner-start") throw Object.assign(new Error(message), { code: "EACCES" });
        } } as unknown as DockerAgentRunner;
        const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
          substrateReview, gitlabClient: { getMergeRequest, createDraftMergeRequest: vi.fn() },
          workspaceProvider: { prepareMergeRequest: async () => {
            if (failure === "checkout") throw Object.assign(new Error(message), { code: "ENOSPC" });
            return { workspacePath: "/tmp/fixture/mr-29", headSha };
          }, prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn() },
        });
        await worker.processTask(task.id);
        const events = await store.listAuditEvents({ taskId: task.id, actions: ["execution_receipt", "execution_failure"] });
        const evidence = taskExecutionEvidence(task, events);
        expect(evidence).toMatchObject({
          backend: native || failure === "model-access" ? backend : "unknown",
          failure: { stage: failure === "model-access" ? "model" : failure,
            category: failure === "model-access" ? (native ? "model" : "model-access")
              : native ? failure : failure === "checkout" ? "ENOSPC" : "EACCES" },
        });
        expect(run).toHaveBeenCalledTimes(!native && failure === "model-access" ? 1 : 0);
        expect(JSON.stringify(events)).not.toMatch(/private\.example|fixture-private-uid|do not have access/);
      }
    },
  );

  it("does not classify runner infrastructure preflight failures as auth blocks", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      checkAuth: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        events.onStderr("docker: invalid mount config");
        return 125;
      }),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    await worker.processTask(task.id);

    expect(runner.executePrompt).not.toHaveBeenCalled();
    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("FAILED");
    expect(updated?.errorMessage).toContain("codex preflight failed with exit code 125");
    expect(taskExecutionEvidence(task, await store.listAuditEvents({ taskId: task.id }))).toEqual({
      backend: "unknown", failure: { stage: "runner-start", category: "runner-start", exitCode: 125 },
    });
    expect(reporter.reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, status: "FAILED" }),
      expect.stringContaining("codex preflight failed"),
    );
  });

  it("waits for runner logs before reporting success", async () => {
    const store = new DelayedLogStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, events: RunnerEvents) {
        events.onStdout("runner output 1");
        events.onStdout("runner output 2");
        return 0;
      },
    } as unknown as DockerAgentRunner;
    const reportSuccess = vi.fn<GitLabReporter["reportSuccess"]>();
    const reporter = {
      reportSuccess,
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    await worker.processTask(task.id);

    expect(reportSuccess).toHaveBeenCalledTimes(1);
    const reportedLogs = reportSuccess.mock.calls[0]?.[1] as AgentLog[] | undefined;
    const messages = reportedLogs?.map((log) => log.message) ?? [];
    expect(messages.indexOf("runner output 1")).toBeLessThan(messages.indexOf("runner output 2"));
    expect(store.maxConcurrentWrites).toBe(1);
  });

  it("passes full task logs to success reports", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, events: RunnerEvents) {
        for (let index = 0; index < 45; index += 1) {
          events.onStdout(`runner output ${index}`);
        }
        return 0;
      },
    } as unknown as DockerAgentRunner;
    const reportSuccess = vi.fn<GitLabReporter["reportSuccess"]>();
    const reporter = {
      reportSuccess,
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    await worker.processTask(task.id);

    const reportedLogs = reportSuccess.mock.calls[0]?.[1] as AgentLog[] | undefined;
    expect(reportedLogs?.map((log) => log.message)).toContain("runner output 0");
    expect(reportedLogs?.map((log) => log.message)).toContain("runner output 44");
  });

  it.each([["docker", "completed"], ["native", "failed"], ["native", "retained"]] as const)(
    "hands off capacity only once a private %s question settles (%s)", async (route, outcome) => {
      const store = new InMemoryStore();
      const task = await store.createTask({ ...createStatusInput(), command: undefined,
        payload: route === "native" ? { runnerSubstratePrivateQuestion: true } : { runnerRoute: "docker" } });
      await store.updateTask(task.id, { status: "PENDING", ...{ privateReviewQuestion: true } });
      const waiting = await store.createTask({ ...createStatusInput(), dedupeSuffix: "waiting" });
      await store.updateTask(waiting.id, projectCapacityDelay(waiting.id, waiting.payload, {
        limit: 1, attempts: 2, excludedTriggers: [], retryAt: new Date(Date.now() + 30_000).toISOString(),
      }));
      const enqueueTask = vi.fn(async () => undefined);
      const dispatch = vi.fn(async () => {
        const status = outcome === "retained" ? "RUNNING" : outcome === "completed" ? "COMPLETED" : "FAILED";
        await store.updateTask(task.id, { status });
        return outcome;
      });
      const worker = await createEnforceWorker(store, { ...createConfig(), taskQueueProjectConcurrency: 1 },
        {} as DockerAgentRunner, undefined, { enqueueTask, privateQuestions: { dispatchDocker: dispatch, dispatchSubstrate: dispatch } });
      await worker.processTask(task.id);
      expect(dispatch).toHaveBeenCalledOnce();
      if (outcome === "retained") expect(enqueueTask).not.toHaveBeenCalled();
      else expect(enqueueTask).toHaveBeenCalledWith(waiting.id, { delayMs: 1, projectSlotHandoff: true });
    });

  it.each(["docker", "ax", "unrouted", "native", "mixed", "unsupported"])("keeps private %s questions away from public execution", async route => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createStatusInput(), command: undefined,
      payload: route === "unrouted" ? {} : ["native", "mixed", "unsupported"].includes(route)
        ? { runnerSubstratePrivateQuestion: true, ...(route === "mixed" ? { runnerRoute: "docker" } : {}) }
        : { runnerRoute: route } });
    await store.updateTask(task.id, { status: "PENDING", ...{ privateReviewQuestion: true } });
    const dispatchDocker = vi.fn(async () => { throw new Error("private evidence"); });
    const dispatchSubstrate = vi.fn(async () => { throw new Error("private evidence"); });
    const executePrompt = vi.fn();
    const worker = await createEnforceWorker(store, createConfig(), { executePrompt } as unknown as DockerAgentRunner,
      undefined, { privateQuestions: { dispatchDocker, ...(route === "unsupported" ? {} : { dispatchSubstrate }) } });
    await worker.processTask(task.id);
    expect(dispatchDocker).toHaveBeenCalledTimes(route === "docker" ? 1 : 0);
    expect(dispatchSubstrate).toHaveBeenCalledTimes(route === "native" ? 1 : 0);
    expect(executePrompt).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.status).toBe("PENDING");
    expect(JSON.stringify(await store.getLogs(task.id))).not.toContain("private evidence");
  });

  it.each(["initial", "retry", "new request", "revised", "changed archive", "failed receipt", "shutdown during admission"] as const)("routes the native %s MR fix plan through OAuth before any approval", async scenario => {
    const mode = scenario === "retry" || scenario === "failed receipt" || scenario === "shutdown during admission" ? "initial" : scenario;
    const tempDir = await mkdtemp(path.join(tmpdir(), "ci-agent-substrate-plan-"));
    const store = new InMemoryStore();
    const headSha = "a".repeat(40);
    const request = createStatusInput();
    const mergeRequest = { iid: 29, title: "Fix empty task list", sourceBranch: "feature", targetBranch: "main" };
    const previousSource = path.join(tempDir, "original-mr-plan.md");
    const previousMarkdown = "# Existing MR plan\n\nKeep the selected list filter.";
    let previousPlan;
    if (mode !== "initial") {
      const previous = await store.createTask({ ...request, mergeRequest, headSha, generation: 1, trigger: "MR_FIX_PLAN" });
      await store.updateTask(previous.id, { status: "COMPLETED" });
      await writeFile(previousSource, previousMarkdown);
      const artifact = await store.createMergeRequestPlanArtifact({
        taskId: previous.id, projectId: request.project.id, mergeRequestIid: mergeRequest.iid, headSha, generation: 1,
        sourceBranch: mergeRequest.sourceBranch, targetBranch: mergeRequest.targetBranch, planHash: planHash(previousMarkdown),
        sourcePath: previousSource, sourceTokenHash: "fixture-source", publicSourceUrl: "https://ci-agent.example/previous/source",
        plannotatorUrl: "https://ci-agent.example/previous",
      });
      previousPlan = { source: "plan_artifact", taskId: previous.id, artifactId: artifact.id, planHash: artifact.planHash,
        projectId: request.project.id, mergeRequestIid: mergeRequest.iid, headSha, generation: 1 };
    }
    let retryContext;
    if (scenario === "retry") {
      const previous = await store.createTask({ ...request, mergeRequest, headSha, generation: 1, trigger: "MR_FIX_PLAN" });
      await store.updateTask(previous.id, { status: "FAILED", errorMessage: "Previous plan failed before starting" });
      await store.addLog(previous.id, "system", "Synthetic previous plan diagnostic");
      retryContext = await buildMergeRequestRunnerContextReuse({ store, command: { kind: "fix", instruction: "Handle an empty task list" },
        projectId: request.project.id, mergeRequestIid: mergeRequest.iid, headSha, generation: 1 });
      expect(retryContext.previous?.taskId).toBe(previous.id);
    }
    const task = await store.createTask({
      ...request, mergeRequest, headSha, generation: 1,
      trigger: previousPlan && scenario !== "new request" ? "MR_FIX_PLAN_REVISED" : "MR_FIX_PLAN",
      command: previousPlan && scenario !== "new request" ? { kind: "plan", action: "revise", feedback: "Keep empty groups visible" }
        : { kind: "fix", instruction: "Handle an empty task list" },
      payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture-credential", model: "fixture-model" },
        runnerContextReuse: retryContext ?? { inheritContext: true, target: "mr_fix_plan", ...(previousPlan ? { previous: previousPlan } : {}) } },
    });
    if (mode !== "initial") await store.upsertMergeRequestLifecycle({ projectId: task.project.id, mergeRequestIid: 29,
      generation: 1, headSha, status: "OPEN", containerId: "", workspacePath: "" });
    const executePrompt = vi.fn();
    const prepareMergeRequest = vi.fn();
    const reportSuccess = vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined);
    const reporter = { reportSuccess, reportFailure: vi.fn() } as unknown as GitLabReporter;
    let staged: SubstrateReviewInput | undefined;
    const markdown = "# MR Fix Plan: Empty list\n\n## Atomic tasks\n\nHandle the empty task list and verify the default filter.";
    const stageInput = vi.fn(async (_taskId: string, _owner: string, _runId: string, input: SubstrateReviewInput) => {
      staged = input;
      return true;
    });
    const start = vi.fn();
    const dispatcher = new SubstrateReviewDispatcher({
      project: task.project, gitlabOrigin: "https://gitlab.example", allowMrFixPlan: true, modelProvider: "codex-native-oauth",
      gitlab: {
        getProject: async () => ({ id: task.project.id, path_with_namespace: task.project.pathWithNamespace }),
        getMergeRequest: async () => ({ state: "opened", iid: 29, project_id: task.project.id, source_project_id: task.project.id,
          sha: headSha, target_branch: "main", diff_refs: { head_sha: headSha, base_sha: "b".repeat(40) } }),
      },
      receipts: { stageInput, stagedInput: async () => staged, result: async () => {
        if (!start.mock.calls.length) return undefined;
        if (mode === "changed archive") await writeFile(previousSource, "# Replaced archive");
        if (scenario === "failed receipt") return { status: "failed", targetSha: headSha, stage: "final-answer" };
        return { status: "planned", targetSha: headSha, markdown };
      } },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "codex" }, templateVersion: "v1", rules: [] }),
      actors: { start }, runs: { get: async () => undefined },
    });
    const worker = await createEnforceWorker(store, {
      ...createConfig(), publicBaseUrl: "https://ci-agent.example", plannotatorArtifactDir: tempDir,
      plannotatorExecutable: "plannotator", plannotatorMode: "local",
    }, { executePrompt } as unknown as DockerAgentRunner, reporter, {
      substrateReview: dispatcher,
      plannotatorProxy: {
        startAnnotation: vi.fn(async ({ artifactId }: { artifactId: string }) => ({
          url: `https://ci-agent.example/web/plannotator/${artifactId}/`, json: { mode: "local-proxy" },
        })),
      } as unknown as WorkerPreparationDependencies["plannotatorProxy"],
      workspaceProvider: { prepareMergeRequest, prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(),
        discardIssueWorkspace: vi.fn() },
    });
    try {
      if (scenario === "shutdown during admission") {
        let resume!: () => void;
        const gate = new Promise<void>(resolve => { resume = resolve; });
        const reads = vi.spyOn(store, "getTask").mockImplementationOnce(async () => { await gate; return task; });
        const admission = worker.processTask(task.id);
        expect(reads).toHaveBeenCalledWith(task.id);
        const drain = worker.shutdown();
        await worker.processTask(task.id);
        expect(reads).toHaveBeenCalledOnce();
        resume();
        await Promise.all([admission, drain]);
        expect((await store.getTask(task.id))?.status).toBe("PENDING");
        expect(stageInput).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        expect(executePrompt).not.toHaveBeenCalled();
        return;
      }
      await worker.processTask(task.id);
      const stored = await store.getTask(task.id);
      expect(stored && isPinnedSubstrateReview(stored)).toBe(true);
      expect(stageInput).toHaveBeenCalledWith(task.id, expect.any(String), task.id, expect.objectContaining({
        outputKind: "mr-fix-plan", targetSha: headSha,
      }));
      if (scenario === "failed receipt") {
        const message = "Substrate 在读取最终答复时失败";
        expect(stored).toMatchObject({ status: "FAILED", errorMessage: message });
        expect(reporter.reportFailure).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }), message);
        expect(reportSuccess).not.toHaveBeenCalled();
        return;
      }
      if (previousPlan) {
        expect(staged?.prompt).toContain(previousMarkdown);
        if (scenario !== "new request") expect(staged?.prompt).toContain("Keep empty groups visible");
      } else expect(staged?.prompt).toContain("write a repair plan");
      if (scenario === "retry") expect(staged?.prompt).toContain("Synthetic previous plan diagnostic");
      if (mode === "changed archive") {
        expect(stored).toMatchObject({ status: "FAILED", errorMessage: "Substrate previous MR plan source hash does not match its pinned reference" });
        expect(await store.getMergeRequestPlanArtifactForTask(task.id)).toBeUndefined();
        expect(reportSuccess).not.toHaveBeenCalled();
        expect(start).toHaveBeenCalledOnce();
        expect(executePrompt).not.toHaveBeenCalled();
        return;
      }
      expect(stored?.status).toBe("COMPLETED");
      expect(await store.getMergeRequestLifecycle(task.project.id, 29)).toMatchObject({
        status: "OPEN", generation: 1, headSha, containerId: "", workspacePath: "",
      });
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({
        runId: task.id, taskId: task.id, targetSha: headSha, actorTemplate: { atespace: "ci", name: "codex" },
      }), expect.any(AbortSignal), expect.any(Function));
      const artifact = await store.getMergeRequestPlanArtifactForTask(task.id);
      expect(artifact).toMatchObject({ approvalStatus: "PENDING", headSha, taskId: task.id });
      expect(artifact?.implementationTaskId).toBeUndefined();
      const archivedMarkdown = await readFile(artifact!.sourcePath, "utf8");
      expect(archivedMarkdown).toContain("Handle the empty task list and verify the default filter.");
      expect(planHash(archivedMarkdown)).toBe(artifact!.planHash);
      expect(reportSuccess).toHaveBeenCalledTimes(1);
      expect(await store.listProjectTasksByTrigger(task.project.id, "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", 10)).toEqual([]);
      if (scenario === "initial") await checkPlanInboxAfterPush(store, task, "substrate");
      expect(prepareMergeRequest).not.toHaveBeenCalled();
      expect(executePrompt).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    { stale: false, revised: false, changedSource: false }, { stale: true, revised: false, changedSource: false },
    { stale: false, revised: true, changedSource: false }, { stale: false, revised: true, changedSource: true },
    { stale: false, revised: "first", changedSource: false }, { stale: false, revised: "retry", changedSource: false },
  ])("uses the saved Issue context before publishing (stale: $stale / revised: $revised / source changed: $changedSource)", async ({ stale, revised, changedSource }) => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "ci-agent-substrate-issue-plan-"));
    const store = new InMemoryStore();
    const headSha = "a".repeat(40);
    const issue = { iid: 9, title: "Plan CSV export" };
    const project = createStatusInput().project;
    if (revised === "retry") {
      const prior = await store.createTask({ trigger: "ISSUE_PLAN_REVISED", agent: "codex", project, issue, payload: {} });
      await store.updateTask(prior.id, { status: "FAILED", completedAt: new Date().toISOString() });
      await store.addLog(prior.id, "system", "Original export failed during setup");
    }
    const previousPlan = revised === true ? await (async () => {
      const previous = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project, issue, payload: {} });
      await store.updateTask(previous.id, { status: "COMPLETED" });
      const original = "# Original export plan\n\nNormal CSV with UTF-8 output.";
      const sourcePath = path.join(tempDir, "previous.md");
      await writeFile(sourcePath, original);
      const artifact = await store.createIssuePlanArtifact({
        id: "previous-artifact", taskId: previous.id, projectId: project.id, issueIid: issue.iid, planHash: planHash(original),
        sourcePath, sourceTokenHash: "old-token-hash", publicSourceUrl: "https://ci-agent.example/source",
        plannotatorUrl: "https://ci-agent.example/previous",
      });
      return { source: "plan_artifact", taskId: previous.id, artifactId: artifact.id, planHash: artifact.planHash,
        projectId: project.id, issueIid: issue.iid };
    })() : undefined;
    const revision = revised ? { kind: "plan" as const, action: "revise" as const, feedback: "Add a streaming variant",
      ...(revised === "first" ? { agent: "codex" as const } : {}) } : undefined;
    const runnerContextReuse = previousPlan ? { inheritContext: true, target: "issue_plan", previous: previousPlan }
      : revision ? await buildIssueRunnerContextReuse({ store, command: revision, projectId: project.id, issueIid: issue.iid }) : undefined;
    const task = await store.createTask({
      ...createStatusInput(), trigger: revised ? "ISSUE_PLAN_REVISED" : "ISSUE_ASSIGNED_PLAN",
      command: revision, issue,
      payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture-credential", model: "fixture-model" },
        ...(revision?.agent ? { providerRequest: { agent: revision.agent } } : {}),
        ...(runnerContextReuse ? { runnerContextReuse } : {}),
      },
    });
    expect(task.payload).toMatchObject({ providerResolved: { gateway: "codex-native-oauth" } });
    let staged: SubstrateReviewInput | undefined;
    const start = vi.fn();
    const reportSuccess = vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined);
    const reporter = { reportSuccess, reportFailure: vi.fn() } as unknown as GitLabReporter;
    const executePrompt = vi.fn();
    const prepareIssue = vi.fn();
    const hasNewerRelevantIssueNote = vi.fn(async () => stale);
    const dispatcher = new SubstrateReviewDispatcher({
      project: task.project, gitlabOrigin: "https://gitlab.example", allowIssuePlan: true, modelProvider: "codex-native-oauth",
      gitlab: {
        getProject: async () => ({ id: task.project.id, path_with_namespace: task.project.pathWithNamespace, default_branch: "main" }),
        getMergeRequest: vi.fn(),
        getIssue: async () => ({ iid: issue.iid, state: "opened" }),
        getBranchHeadSha: async () => headSha,
      },
      receipts: { stagedInput: async () => staged, stageInput: async (_taskId, _owner, _runId, input) => {
        staged = input;
        return true;
      }, result: async () => {
        if (!start.mock.calls.length) return undefined;
        if (changedSource) {
          const current = await store.getTask(task.id);
          await store.updateTask(task.id, { payload: { ...current?.payload as Record<string, unknown>, runnerContextReuse: {
            inheritContext: true, target: "issue_plan", previous: { ...previousPlan, planHash: "another-plan-hash" },
          } } });
        }
        return { targetSha: headSha, status: "planned", markdown: "# Issue Plan: CSV export\n\nImplement a CSV download and verify validation." };
      } },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "codex" }, templateVersion: "v1", rules: [] }),
      actors: { start }, runs: { get: async () => undefined },
    });
    const worker = await createEnforceWorker(store, {
      ...createConfig(), publicBaseUrl: "https://ci-agent.example", plannotatorArtifactDir: tempDir,
      plannotatorExecutable: "plannotator", plannotatorMode: "local",
    }, { executePrompt } as unknown as DockerAgentRunner, reporter, {
      substrateReview: dispatcher,
      plannotatorProxy: {
        startAnnotation: vi.fn(async ({ artifactId }: { artifactId: string }) => ({
          url: `https://ci-agent.example/web/plannotator/${artifactId}/`, json: { mode: "local-proxy" },
        })),
      } as unknown as WorkerPreparationDependencies["plannotatorProxy"],
      workspaceProvider: { prepareIssue, prepareMergeRequest: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn() },
      contextProvider: {
        getIssueContext: async () => ({
          taskId: task.id, contextSnapshotId: "issue-fixture", trigger: task.trigger, selector: "issue-plan",
          issue: { ...issue, state: "opened", description: "Include headers in every download." }, notes: [],
          contextFetchedAt: "2026-12-11T00:00:00Z", maxItems: 10, maxBytes: 1000, includedBytes: 0,
          truncated: false, omittedItemCount: 0, redaction: { applied: false, rules: [] },
        }), hasNewerRelevantIssueNote,
      },
    });
    try {
      await worker.processTask(task.id);
      const stored = await store.getTask(task.id);
      if (changedSource) {
        expect(stored).toMatchObject({ status: "FAILED", errorMessage: "Native Substrate plan revision source changed before completion" });
        expect(await store.getIssuePlanArtifactForTask(task.id)).toBeUndefined();
        expect(reportSuccess).not.toHaveBeenCalled();
        expect(start).toHaveBeenCalledTimes(1);
        return;
      }
      expect(stored, stored?.errorMessage).toMatchObject({ status: "COMPLETED", headSha });
      expect(staged).toMatchObject({ outputKind: "issue-plan", issueIid: 9, targetSha: headSha,
        baseSha: headSha, targetBranch: "main", prompt: expect.stringContaining("Include headers in every download.") });
      if (revised) {
        expect(staged?.prompt).toContain(revised === "first" ? "Previous context: not found for this target."
          : revised === "retry" ? "Original export failed during setup" : "Original export plan");
        expect(staged?.prompt).toContain("Add a streaming variant");
      }
      expect(hasNewerRelevantIssueNote).toHaveBeenCalledWith(expect.objectContaining({ contextSnapshotId: "issue-fixture" }));
      expect(start).toHaveBeenCalledTimes(1);
      const artifact = await store.getIssuePlanArtifactForTask(task.id);
      expect(await readTaskPlanEffect(task, store)).toEqual(stale ? undefined : { stage: "generated", source: "plan" });
      if (stale) expect(artifact).toBeUndefined();
      else {
        expect(artifact).toMatchObject({ taskId: task.id, issueIid: 9, approvalStatus: "PENDING" });
        expect(artifact?.implementationTaskId).toBeUndefined();
        expect(artifact?.draftMergeRequestIid).toBeUndefined();
        const markdown = await readFile(artifact!.sourcePath, "utf8");
        expect(markdown).toContain("Implement a CSV download and verify validation.");
        expect(planHash(markdown)).toBe(artifact!.planHash);
        await writeFile(artifact!.sourcePath, markdown + " changed");
        expect(await readTaskPlanEffect(task, store)).toBeUndefined();
        await rm(artifact!.sourcePath);
        expect(await readTaskPlanEffect(task, store)).toBeUndefined();
      }
      expect(await store.listProjectTasksByTrigger(task.project.id, "ISSUE_PLAN_APPROVED_IMPLEMENTATION", 10)).toEqual([]);
      expect(reportSuccess).toHaveBeenCalledTimes(1);
      expect(executePrompt).not.toHaveBeenCalled();
      expect(prepareIssue).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    "first", "assigned", "invalid head", "new push", "reopened", "push during verification", "lagging diff", "wrong branch",
  ] as const)("warms only the verified native review head once the Worker is ready (%s)", async scenario => {
    const store = new InMemoryStore();
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
    const previous = "d".repeat(40), newer = "e".repeat(40);
    const generation = scenario === "reopened" ? 2 : 1;
    const mergeRequest = { iid: 29, sourceBranch: "feature", targetBranch: "main", title: "Draft: Add a table" };
    const assigned = scenario === "assigned";
    const task = await store.createTask({ ...createStatusInput(), trigger: assigned ? "MR_ASSIGNED_REVIEW" : "SLASH_REVIEW", generation, mergeRequest, headSha,
      command: assigned ? undefined : { kind: "review", scope: "diff" }, payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth",
        credentialId: "fixture-credential", model: "fixture-model" } } });
    const projectId = task.project.id;
    const lifecycle = () => store.getMergeRequestLifecycle(projectId, mergeRequest.iid);
    const prior = { projectId, mergeRequestIid: mergeRequest.iid, generation, status: "OPEN" as const,
      headSha: assigned ? headSha : previous, lastReviewedSha: previous, containerId: "retained", workspacePath: "/workspace/retained" };
    const first = scenario === "first" || scenario === "invalid head";
    if (!first) await store.upsertMergeRequestLifecycle(prior);
    const getBranchHeadSha = vi.fn(async () => {
      if (scenario === "push during verification") await store.upsertMergeRequestLifecycle({ ...prior, headSha: newer });
      return scenario === "lagging diff" ? previous : headSha;
    });
    await store.updateProjectSettings(projectId, { reviewViewMode: "on", reviewViewTiming: "immediate" });
    const getMergeRequest = async () => ({ draft: true, state: "opened", iid: mergeRequest.iid, project_id: projectId,
      source_project_id: projectId, source_branch: scenario === "wrong branch" ? "other" : mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch,
      diff_refs: { base_sha: baseSha, start_sha: startSha, head_sha: scenario === "invalid head" ? previous : headSha } });
    const order: string[] = [];
    const start = vi.fn().mockImplementation(async () => {
      order.push("allocated");
      return { progress: { state: "running" } };
    });
    if (!assigned) start.mockImplementationOnce(async () => {
      order.push("waiting");
      return { progress: { state: "starting" }, capacityWait: true };
    });
    let staged: SubstrateReviewInput | undefined;
    const substrateReview = new SubstrateReviewDispatcher({
      project: task.project, modelProvider: "codex-native-oauth", gitlabOrigin: "https://gitlab.example",
      gitlab: { getMergeRequest, getProject: async () => ({ id: projectId, path_with_namespace: task.project.pathWithNamespace }) },
      receipts: { stagedInput: async () => staged, stageInput: async (_id, _owner, _run, input) => { staged = input; return true; },
        result: async () => {
          if (scenario === "first" && start.mock.calls.length < 2) return;
          if (assigned && !start.mock.calls.length) return;
          order.push("result");
          return { status: "completed", targetSha: headSha, review: { changeSummary: "Reviewed the table", comments: [] } };
        } },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "review" }, templateVersion: "v1", rules: [] }),
      actors: { start }, runs: { get: async () => undefined },
    });
    const queued = vi.fn();
    const runPrewarm = vi.fn(async () => ({ status: "prewarmed" as const, preparedRoots: 1 }));
    const preparation: WorkerPreparationDependencies & HoverPrewarmTestHook = {
      substrateReview, gitlabClient: { getMergeRequest, getBranchHeadSha, createDraftMergeRequest: vi.fn() },
      nativeViewHover: { language: "go", runPrewarm, supports: () => true, run: vi.fn() },
      enqueueTask: async id => { queued(await store.getTask(id)); },
    };
    const config = createConfig();
    config.reviewViewHover = defaultReviewViewHoverConfig(config.workspaceRoot);
    const worker = await createEnforceWorker(store, config, {} as DockerAgentRunner, undefined, preparation);
    const hook = preparation.reviewLifecycle!.hooks.find(h => h.onReviewStarted)!;
    const begin = hook.onReviewStarted!;
    const observed = vi.fn();
    hook.onReviewStarted = async (ctx, ports) => {
      order.push("prewarm");
      observed(await lifecycle());
      return begin(ctx, ports);
    };
    await worker.processTask(task.id);
    if (scenario === "invalid head" || scenario === "push during verification" || scenario === "lagging diff" || scenario === "wrong branch") {
      if (scenario === "invalid head") expect((await store.getTask(task.id))?.errorMessage).toContain("no longer matches");
      else expect((await lifecycle())?.headSha).toBe(scenario === "push during verification" ? newer : previous);
      expect(observed).not.toHaveBeenCalled();
      expect(queued).not.toHaveBeenCalled();
      return;
    }
    if (scenario === "first") expect(order).toEqual(["waiting", "allocated", "prewarm", "result"]);
    if (assigned) expect(order).toEqual(["allocated", "prewarm", "result"]);
    expect(observed).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({ ...(!first ? prior : {}), generation, headSha, status: "OPEN" }));
    await eventually(() => expect(queued).toHaveBeenCalledWith(expect.objectContaining({
      trigger: "MR_REVIEW_VIEW_HOVER", headSha, generation,
      payload: expect.objectContaining({ reviewViewHover: { reviewTaskId: task.id, prewarm: { baseSha, startSha } } }),
    })));
    const prewarm = (await store.listTasks()).find(row => row.trigger === "MR_REVIEW_VIEW_HOVER")!;
    await worker.processTask(prewarm.id);
    expect(await store.getTask(prewarm.id)).toMatchObject({ status: "COMPLETED" });
    expect(runPrewarm).toHaveBeenCalledOnce();
  });

  it.each(["SLASH_REVIEW", "MR_ASSIGNED_REVIEW"] as const)(
    "refuses a native %s without a fixed head before Docker selection", async trigger => {
      const store = new InMemoryStore();
      const task = await store.createTask({
        ...createStatusInput(), trigger, command: undefined,
        mergeRequest: { iid: 29, title: "Check title", sourceBranch: "feature", targetBranch: "main" },
      });
      const start = vi.fn();
      const substrateReview = new SubstrateReviewDispatcher({
        project: task.project, modelProvider: "codex-native-oauth", gitlabOrigin: "https://gitlab.example",
        gitlab: { getProject: vi.fn(), getMergeRequest: vi.fn() },
        receipts: { stagedInput: async () => undefined, stageInput: vi.fn(), result: async () => undefined },
        plan: vi.fn(), actors: { start }, runs: { get: async () => undefined },
      });
      expect(substrateReview.requiresInitialReview({ ...task, project: { ...task.project, id: task.project.id + 1 } })).toBe(false);
      const prepareMergeRequest = vi.fn();
      const executePrompt = vi.fn();
      const worker = await createEnforceWorker(store, createConfig(), { executePrompt } as unknown as DockerAgentRunner, undefined, {
        substrateReview,
        workspaceProvider: { prepareMergeRequest, prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn() },
      });
      await worker.processTask(task.id);
      expect(await store.getTask(task.id)).toMatchObject({
        status: "FAILED", errorMessage: "Native Substrate review requires a verified MR head SHA",
      });
      expect(prepareMergeRequest).not.toHaveBeenCalled();
      expect(executePrompt).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    },
  );

  it.each([
    { mode: "provider", payload: { providerRequest: { provider: "custom" } },
      error: "Native Substrate plan requires its selected Codex OAuth provider", native: true },
    { mode: "context", payload: { runnerContextReuse: { inheritContext: true, target: "issue_plan" } },
      error: "Native Substrate plan context or fixed target is unsupported", native: true },
    { mode: "out of scope", payload: {}, error: "ordinary Issue workspace selected", native: false },
  ])("checks the $mode condition before any planned Runner starts", async ({ payload, error, native }) => {
    const store = new InMemoryStore();
    const issue = { iid: 9, title: "Plan CSV export" };
    const task = await store.createTask({ ...createStatusInput(), command: undefined, trigger: "ISSUE_ASSIGNED_PLAN", issue,
      payload: { ...payload, providerResolved: { actual: "custom", gateway: "codex-native-oauth",
        credentialId: "fixture-credential", model: "fixture-model" } },
    });
    const headSha = "b".repeat(40);
    const start = vi.fn();
    const stageInput = vi.fn(async () => true);
    const dispatcher = new SubstrateReviewDispatcher({
      project: native ? task.project : { ...task.project, id: task.project.id + 1 },
      gitlabOrigin: "https://gitlab.example", allowIssuePlan: true, modelProvider: "codex-native-oauth",
      gitlab: { getProject: async () => ({ id: task.project.id, path_with_namespace: task.project.pathWithNamespace, default_branch: "main" }),
        getMergeRequest: vi.fn(), getIssue: async () => ({ iid: issue.iid, state: "opened" }), getBranchHeadSha: async () => headSha },
      receipts: { stagedInput: async () => undefined, stageInput, result: async () => undefined },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "codex" }, templateVersion: "v1", rules: [] }),
      actors: { start }, runs: { get: async () => undefined },
    });
    if (native) {
      await store.saveGitLabContextSnapshot({
        taskId: task.id, contextSnapshotId: "issue-fixture", trigger: task.trigger, selector: "issue-plan",
        issue: { ...issue, state: "opened", description: "Include headers in every download." }, notes: [],
        contextFetchedAt: "2026-12-11T00:00:00Z", maxItems: 10, maxBytes: 1000, includedBytes: 0,
        truncated: false, omittedItemCount: 0, redaction: { applied: false, rules: [] },
      });
    }
    const executePrompt = vi.fn();
    const prepareIssue = vi.fn(async () => { throw new Error("ordinary Issue workspace selected"); });
    const worker = await createEnforceWorker(store, createConfig(), { executePrompt } as unknown as DockerAgentRunner, undefined, {
      substrateReview: dispatcher,
      workspaceProvider: { prepareIssue, prepareMergeRequest: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn() },
    });

    await worker.processTask(task.id);

    expect(await store.getTask(task.id)).toMatchObject({ status: "FAILED", errorMessage: error });
    expect(prepareIssue).toHaveBeenCalledTimes(native ? 0 : 1);
    expect(executePrompt).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stageInput).not.toHaveBeenCalled();
  });

  it.each(["approved", "unapproved", "lost push response", "scoped", "scoped unapproved", "scoped promoted"] as const)(
    "publishes only the archived approved MR candidate (%s)", async mode => {
    const approved = !mode.endsWith("unapproved");
    const scoped = mode.startsWith("scoped");
    const tempDir = await mkdtemp(path.join(tmpdir(), "ci-agent-native-approved-mr-"));
    const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "core.hooksPath=/dev/null", ...args,
    ], { cwd })).stdout.trim();
    try {
      await git(tempDir, "init", "--initial-branch=main", "--object-format=sha1", "--template=");
      await git(tempDir, "commit", "--allow-empty", "-m", "Base");
      const base = await git(tempDir, "rev-parse", "HEAD");
      await git(tempDir, "switch", "-c", "candidate");
      await writeFile(path.join(tempDir, "change"), "fixture");
      await git(tempDir, "add", "change");
      await git(tempDir, "commit", "-m", "Candidate");
      const candidateSha = await git(tempDir, "rev-parse", "HEAD");
      const candidateTree = await git(tempDir, "rev-parse", "HEAD^{tree}");
      await git(tempDir, "update-ref", "refs/ci-agent/candidate", candidateSha);
      await git(tempDir, "bundle", "create", "candidate.bundle", "refs/ci-agent/candidate", "^main");
      const bytes = await readFile(path.join(tempDir, "candidate.bundle"));
      const bundleSha256 = createHash("sha256").update(bytes).digest("hex");
      const store = new InMemoryStore();
      const project = { id: 123, pathWithNamespace: "sample/project", defaultBranch: "main" };
      const mergeRequest = { iid: 29, title: "Fix the fixture", sourceBranch: "topic", targetBranch: "main" };
      const approver = { gitlabUserId: 79, username: "approver", name: "Approver", email: "approver@example.test" };
      const planTask = await store.createTask({ trigger: "MR_FIX_PLAN", agent: "codex", project, mergeRequest, generation: 1, headSha: base, payload: {} });
      const markdown = "# Approved fixture change";
      const sourcePath = path.join(tempDir, "approved.md");
      await writeFile(sourcePath, markdown);
      const plan = await store.createMergeRequestPlanArtifact({ taskId: planTask.id, projectId: project.id, mergeRequestIid: mergeRequest.iid,
        headSha: base, generation: 1, sourceBranch: "topic", targetBranch: "main", sourcePath, planHash: planHash(markdown),
        sourceTokenHash: "fixture", publicSourceUrl: "https://example.test/plan", plannotatorUrl: "https://example.test/annotation" });
      expect(await readTaskPlanEffect({ ...planTask, generation: 2 }, store)).toBeUndefined();
      expect(await readTaskPlanEffect({ ...planTask, project: { ...project, id: 999 } }, store)).toBeUndefined();
      const task = await store.createTask({ project, mergeRequest, headSha: base, generation: 1, agent: "codex",
        trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", approvalActor: approver,
        payload: { approvedPlan: { artifactId: plan.id, planHash: plan.planHash, approvalNoteId: "42" },
          providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture-credential", model: "fixture-model" } } });
      if (approved) await store.approveMergeRequestPlanArtifact({ artifactId: plan.id, approvalNoteId: "42", implementationTaskId: task.id,
        approvalActor: approver, expectedHeadSha: base, expectedGeneration: 1 });
      await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
        generation: 1, status: "OPEN", headSha: base, containerId: "", workspacePath: "" });
      let remoteHead = base;
      let draft = scoped;
      const getMergeRequest = async () => ({
        iid: mergeRequest.iid, state: "opened", draft, project_id: project.id, source_project_id: project.id, target_project_id: project.id,
        source_branch: mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch, sha: remoteHead,
        diff_refs: { head_sha: remoteHead, base_sha: base, start_sha: base },
      });
      vi.spyOn(GitLabClient.prototype, "getMergeRequest").mockImplementation(getMergeRequest);
      vi.spyOn(GitLabClient.prototype, "getRepositoryBranch").mockImplementation(async () => ({
        name: mergeRequest.sourceBranch, can_push: true, commit: { id: remoteHead },
      }));
      const push = vi.fn(async (input: { headSha: string }) => {
        remoteHead = input.headSha;
        if (mode === "lost push response") {
          await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
            generation: 1, status: "OPEN", headSha: remoteHead, containerId: "", workspacePath: "" });
          throw new Error("GitLab stored the ref before disconnecting");
        }
        return { headSha: remoteHead };
      });
      const prepareMergeRequest = vi.fn();
      const createCommit = vi.fn(async () => {
        if (mode === "scoped promoted") draft = false;
        return { headSha: candidateSha };
      });
      const executePrompt = vi.fn();
      const reportSuccess = vi.fn();
      const enqueueTask = vi.fn(async () => undefined);
      let staged: SubstrateReviewInput | undefined;
      let candidate: { baseSha: string; targetSha: string; candidateSha: string; candidateTree: string;
        bundleSha256: string; bytes: Uint8Array } | undefined;
      const startActor = vi.fn<SubstrateActorService["start"]>(async actorPlan => {
        candidate = { baseSha: base, targetSha: base, candidateSha, candidateTree, bundleSha256, bytes };
        return { ...actorPlan, planHash: "fixture", actor: { atespace: actorPlan.atespace, name: "fixture-run" },
          revision: 1, progress: { state: "running" } };
      });
      const stageInput = vi.fn(async (taskId: string, owner: string, runId: string, input: SubstrateReviewInput) => {
        expect(taskId).toBe(task.id);
        expect(runId).toBe(task.id);
        expect((await store.getTask(taskId))?.runOwner).toBe(owner);
        staged = input;
        return true;
      });
      const substrateReview = new SubstrateReviewDispatcher({
        project, gitlabOrigin: "https://gitlab.example", allowApprovedMrImplementation: true, modelProvider: "codex-native-oauth",
        scopedMrImplementation: scoped ? { project, mergeRequestIid: mergeRequest.iid, sourceBranch: mergeRequest.sourceBranch,
          headSha: base, gitlabUserId: approver.gitlabUserId } : undefined,
        gitlab: { getMergeRequest, getBranchHeadSha: async () => base, getProject: async () => ({
          id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: project.defaultBranch,
        }) },
        actors: { start: startActor }, runs: { get: async () => undefined },
        receipts: { stageInput, stagedInput: async () => staged, gitCandidate: async () => candidate, result: async () => undefined },
        plan: async () => ({ atespace: "test", actorTemplate: { atespace: "test", name: "codex" }, templateVersion: "v1", rules: [] }),
      });
      const worker = await createEnforceWorker(store, createConfig(), { executePrompt } as unknown as DockerAgentRunner,
        { reportSuccess, reportFailure: vi.fn() } as unknown as GitLabReporter, {
          enqueueTask,
          substrateReview,
          gitlabClient: { getMergeRequest: async () => ({ ...await getMergeRequest(), sha: base,
            diff_refs: { head_sha: base, base_sha: base, start_sha: base } }) } as unknown as GitLabClient,
          workspaceProvider: { prepareMergeRequest, prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn(),
            prepareVerifiedImplementationReference: async cwd => { await git(cwd, "fetch", "--no-tags", "--", tempDir, "main"); },
            createVerifiedImplementationCommit: createCommit, publishVerifiedImplementationCommit: push },
          userAuth: { hasWriteScope: () => true, authenticateUserId: async id => id === approver.gitlabUserId ? {
            id, ...approver, accessToken: "synthetic-approver-token", scopes: ["api", "write_repository"],
          } : undefined },
        });
      await worker.processTask(task.id);
      if (mode === "lost push response") {
        expect(await store.getTask(task.id)).toMatchObject({
          status: "RUNNING",
          payload: { substrateApprovedMrPublication: { published: false, headSha: candidateSha } },
        });
        expect(enqueueTask).toHaveBeenCalledWith(task.id, { delayMs: 30_000 });
        expect(reportSuccess).not.toHaveBeenCalled();
        await store.updateTask(task.id, { processAfter: undefined });
        await worker.processTask(task.id);
      }
      expect(prepareMergeRequest).not.toHaveBeenCalled();
      expect(executePrompt).not.toHaveBeenCalled();
      const saved = await store.getTask(task.id);
      if (mode === "scoped promoted") {
        expect(createCommit).toHaveBeenCalledOnce();
        expect(saved).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("GitLab merge request no longer matches") });
        expect(push).not.toHaveBeenCalled();
        expect(reportSuccess).not.toHaveBeenCalled();
        return;
      }
      if (!approved) {
        expect(saved, saved?.errorMessage).toMatchObject({ status: "FAILED" });
        expect(stageInput).not.toHaveBeenCalled();
        expect(startActor).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
        expect(reportSuccess).not.toHaveBeenCalled();
        return;
      }
      expect(saved, saved?.errorMessage).toMatchObject({ status: "COMPLETED", reportableHeadSha: candidateSha, reportableGeneration: 1 });
      expect(taskExecutionEvidence(saved!, []).publishedHeadSha).toBe(candidateSha);
      const publication = { stage: "pushed", source: "source-branch", headSha: candidateSha };
      const withPreview = (taskId: string, sha: string) => taskExecutionEvidence({ ...saved!,
        payload: { ...(saved!.payload as object), fixPreview: { taskId, sha, source: "playwright", count: 1 } },
      }, []).effect;
      expect(withPreview("another-task", candidateSha)).toEqual(publication);
      expect(withPreview(saved!.id, base)).toEqual(publication);
      expect(await store.getMergeRequestLifecycle(project.id, mergeRequest.iid)).toMatchObject({ headSha: candidateSha });
      expect(stageInput).toHaveBeenCalledOnce();
      expect(staged).toMatchObject({ targetSha: base, baseSha: base, sourceBranch: "topic",
        outputKind: "approved-mr-implementation", approvedPlan: { artifactId: plan.id, planHash: plan.planHash,
          approvalNoteId: "42", approverUserId: approver.gitlabUserId } });
      expect(staged?.prompt).toContain(markdown);
      expect(staged?.prompt).toContain("实施候选已准备:");
      expect(staged?.prompt).toContain(`live source branch at ${base}`);
      expect(staged?.prompt).toContain("Do not fetch, commit or push");
      expect(staged?.prompt).not.toContain("synthetic-approver-token");
      expect(startActor).toHaveBeenCalledOnce();
      expect(startActor.mock.calls[0]?.[0]).toMatchObject({ runId: task.id, taskId: task.id, targetSha: base });
      expect(createCommit).toHaveBeenCalledOnce();
      expect(createCommit).toHaveBeenCalledWith(expect.objectContaining({ baseSha: base, candidateTree,
        identity: expect.objectContaining({ name: approver.name, email: approver.email }) }));
      expect(push).toHaveBeenCalledOnce();
      expect(push).toHaveBeenCalledWith(expect.objectContaining({ sourceBranch: "topic", baseSha: base, headSha: candidateSha }));
      expect(reportSuccess).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["approved", "advanced default branch"] as const)(
    "keeps approved Issue execution tied to the archived checkout (%s)", async mode => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "ci-agent-native-issue-write-"));
    const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "core.hooksPath=/dev/null", ...args,
    ], { cwd })).stdout.trim();
    try {
      await git(tempDir, "init", "--initial-branch=main", "--object-format=sha1", "--template=");
      await git(tempDir, "commit", "--allow-empty", "-m", "Base");
      const base = await git(tempDir, "rev-parse", "HEAD");
      await git(tempDir, "switch", "-c", "candidate");
      await writeFile(path.join(tempDir, "change"), "fixture");
      await git(tempDir, "add", "change");
      await git(tempDir, "commit", "-m", "Candidate");
      const candidateSha = await git(tempDir, "rev-parse", "HEAD");
      const candidateTree = await git(tempDir, "rev-parse", "HEAD^{tree}");
      await git(tempDir, "update-ref", "refs/ci-agent/candidate", candidateSha);
      await git(tempDir, "bundle", "create", "candidate.bundle", "refs/ci-agent/candidate", "^main");
      const bytes = await readFile(path.join(tempDir, "candidate.bundle"));
      const bundleSha256 = createHash("sha256").update(bytes).digest("hex");
      const store = new InMemoryStore();
      const project = { id: 123, pathWithNamespace: "sample/project", defaultBranch: "main" };
      const issue = { iid: 29, title: "Fix the sample issue" };
      const approver = { gitlabUserId: 79, username: "approver", name: "Approver", email: "approver@example.test" };
      const planTask = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project, issue, headSha: base,
        payload: payloadWithSubstrateReview({ substrateIssueBranch: "main" }) });
      await store.updateTask(planTask.id, { status: "COMPLETED" });
      const markdown = "# Approved fixture change";
      const sourcePath = path.join(tempDir, "approved.md");
      await writeFile(sourcePath, markdown);
      const plan = await store.createIssuePlanArtifact({ taskId: planTask.id, projectId: project.id, issueIid: issue.iid,
        sourcePath, planHash: planHash(markdown), sourceTokenHash: "fixture", publicSourceUrl: "https://example.test/plan",
        plannotatorUrl: "https://example.test/annotation" });
      const task = await store.createTask({ project, issue, agent: "codex", trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        statusNoteId: "41", approvalActor: approver, payload: { approvedPlan: { artifactId: plan.id, planHash: plan.planHash, approvalNoteId: "42" },
          providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture-credential", model: "fixture-model" } } });
      await store.approveIssuePlanArtifact({ artifactId: plan.id, implementationTaskId: task.id,
        approvalActor: approver, approvalNoteId: "42" });
      const date = "2026-12-11T00:00:00Z";
      let pushedBranch: string | undefined;
      vi.spyOn(GitLabClient.prototype, "getProject").mockResolvedValue({ id: project.id,
        path_with_namespace: project.pathWithNamespace, default_branch: "main" });
      vi.spyOn(GitLabClient.prototype, "getIssue").mockResolvedValue({ iid: issue.iid, state: "opened", updated_at: date });
      vi.spyOn(GitLabClient.prototype, "getRepositoryBranch").mockImplementation(async (_project, branch) => ({
        name: branch, can_push: true, ...(branch === "main" ? { commit: { id: base } }
          : branch === pushedBranch ? { commit: { id: candidateSha } } : {}),
      }));
      const draft = { iid: 45, webUrl: "https://example.test/draft" };
      let created = false;
      const createDraft = vi.spyOn(GitLabClient.prototype, "createDraftMergeRequest").mockImplementation(async () => {
        created = true;
        throw new Error("Response lost after creating the Draft");
      });
      vi.spyOn(GitLabClient.prototype, "findIssueImplementationMergeRequest")
        .mockImplementation(async () => created ? draft : undefined);
      const push = vi.fn(async (input: { branchName: string; headSha: string }) => {
        pushedBranch = input.branchName;
        return { headSha: input.headSha };
      });
      const prepareIssue = vi.fn();
      const legacyPush = vi.fn();
      const resolveIssueHead = vi.fn(async () => ({
        targetBranch: "main", targetSha: mode === "approved" ? base : "f".repeat(40),
      }));
      const dispatch = vi.fn(async (current: Task, _owner: string, prompt: () => Promise<string>) => {
        expect(current.headSha).toBe(base);
        const rendered = await prompt();
        expect(rendered).toContain(markdown);
        expect(rendered).toContain("实施候选已准备:");
        expect(rendered).not.toContain("synthetic-approver-token");
        return { status: "git-candidate" as const, targetSha: base, candidate: { candidateSha, candidateTree, bundleSha256, bytes } };
      });
      const updateIssueNote = vi.fn();
      const reporter = new GitLabReporter({ createIssueNote: vi.fn(), createMergeRequestNote: vi.fn(), updateIssueNote },
        "https://example.test");
      const expectTerminalNote = (status: string) => {
        const note = updateIssueNote.mock.lastCall?.[0];
        expect(note?.noteId).toBe("41");
        expect(note.body).toContain(`- 状态: \`${status}\``);
        expect(note.body).toContain(`[已批准计划 · ${plan.planHash.slice(0, 8)}](https://example.test/web/plans/${plan.id})`);
      };
      const worker = await createEnforceWorker(store, createConfig(), {} as DockerAgentRunner, reporter, {
          substrateReview: { supports: () => true, requiresApprovedIssueImplementation: () => true,
            modelProvider: "codex-native-oauth", resolveIssueHead, dispatch },
          gitlabClient: {
            createDraftMergeRequest: vi.fn(),
            getMergeRequest: async () => ({ iid: draft.iid, state: "opened", source_project_id: project.id,
              target_project_id: project.id, source_branch: pushedBranch, target_branch: "main", sha: candidateSha }),
            getCommit: async () => ({ id: candidateSha, parent_ids: [base] }),
            getBranchHeadSha: async (_project, branch) => branch === pushedBranch ? candidateSha : base,
            compareRefs: async () => ({ diffs: [{ old_path: "sum.js", new_path: "sum.js" }] }),
          },
          contextProvider: {
            getIssueContext: async () => ({ contextSnapshotId: "issue", taskId: task.id, trigger: task.trigger,
              selector: "issue-plan", contextFetchedAt: date, projectId: project.id,
              maxItems: 20, maxBytes: 1000, includedBytes: 0, truncated: false, omittedItemCount: 0,
              redaction: { applied: false, rules: [] }, notes: [],
              issue: { ...issue, state: "opened", description: "", updatedAt: date } }),
            hasNewerRelevantIssueNote: async () => false,
          },
          workspaceProvider: {
            prepareMergeRequest: vi.fn(), prepareIssue, isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn(),
            commitAndPushIssueBranch: legacyPush, publishVerifiedIssueImplementationCommit: push,
            prepareVerifiedImplementationReference: async cwd => { await git(cwd, "fetch", "--no-tags", "--", tempDir, "main"); },
            createVerifiedImplementationCommit: async () => ({ headSha: candidateSha }),
          },
          userAuth: { hasWriteScope: () => true, authenticateUserId: async () => ({
            id: approver.gitlabUserId, ...approver, accessToken: "synthetic-approver-token", scopes: ["api", "write_repository"],
          }) },
        });
      await worker.processTask(task.id);
      expect(prepareIssue).not.toHaveBeenCalled();
      expect(legacyPush).not.toHaveBeenCalled();
      if (mode === "advanced default branch") {
        expect(await store.getTask(task.id)).toMatchObject({ status: "FAILED" });
        expectTerminalNote("FAILED");
        expect(dispatch).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
        expect(createDraft).not.toHaveBeenCalled();
        return;
      }
      expect(await store.getTask(task.id)).toMatchObject({ status: "RUNNING", headSha: base });
      await store.updateTask(task.id, { processAfter: "2000-01-01T00:00:00Z" });
      await worker.processTask(task.id);
      expect(prepareIssue).not.toHaveBeenCalled();
      expect(legacyPush).not.toHaveBeenCalled();
      expect(push).toHaveBeenCalledOnce();
      expect(createDraft).toHaveBeenCalledOnce();
      expect(resolveIssueHead).toHaveBeenCalledOnce();
      expect(await store.getTask(task.id)).toMatchObject({ status: "COMPLETED", headSha: base });
      expectTerminalNote("COMPLETED");
      expect(await store.getIssuePlanArtifact(plan.id)).toMatchObject({ draftMergeRequestIid: draft.iid });
      const finished = (await store.getTask(task.id))!;
      expect(taskExecutionEvidence(finished, []).effect).toEqual({ stage: "pushed", source: "source-branch", headSha: candidateSha });
      expect(taskExecutionEvidence({ ...finished, approvalActor: { ...approver, gitlabUserId: 80 } }, []).effect).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  describe.each(["docker", "substrate"])("%s commits publication recovery", backend => {
    it.each(["confirmed", "transient", "revokedBeforeReport", "task", "actor", "revoked", "branch", "project", "generation", "advanced", "tree", "mode"])(
      "only reconciles a verified candidate after process loss (%s)", async scenario => {
        const store = new InMemoryStore();
        const native = backend === "substrate";
        const source = "a".repeat(40), target = "b".repeat(40), candidate = "c".repeat(40);
        const task = await store.createTask({
          ...createStatusInput(), trigger: "CI_COMMITS", headSha: source, generation: 1,
          triggerActor: { gitlabUserId: 79, username: "actor" }, command: { kind: "ci-commits" },
          mergeRequest: { iid: 29, sourceBranch: "topic", targetBranch: "main" },
        });
        const key = native ? "substrateRebasePublication" : "dockerCommitsPublication";
        const payload = {
          ciCommits: { targetProjectId: task.project.id, targetHeadSha: target },
          [key]: {
            taskId: scenario === "task" ? "other-task" : task.id, iid: 29, actorId: scenario === "actor" ? 44 : 79,
            withRebase: scenario === "mode", projectId: task.project.id, projectPath: task.project.pathWithNamespace,
            sourceProjectId: task.project.id, sourceProjectPath: task.project.pathWithNamespace,
            sourceSha: source, targetSha: target, sourceBranch: "topic", targetBranch: "main",
            generation: 1, candidateSha: candidate, candidateTree: scenario === "tree" ? "" : "d".repeat(40),
            bundleSha256: "e".repeat(64), published: !native,
          },
        };
        await store.updateTask(task.id, { status: "RUNNING", runOwner: "interrupted", runClaimUntil: "2000-01-01T00:00:00Z",
          workerPhase: "EXECUTING", containerId: native ? "" : "retained", payload: native ? payloadWithSubstrateReview(payload) : payload });
        const intent = (await store.getTask(task.id))!;
        const pending = { ...payload, [key]: { ...payload[key], published: false } };
        const effect = taskExecutionEvidence({ ...intent, payload: native ? payloadWithSubstrateReview(pending) : pending }, []).effect;
        expect(effect).toEqual(["task", "actor", "tree", "mode"].includes(scenario)
          ? undefined : { stage: "committed", source: "git", headSha: candidate });
        await store.upsertMergeRequestLifecycle({ projectId: task.project.id, mergeRequestIid: 29,
          generation: scenario === "generation" ? 2 : 1, headSha: source, status: "OPEN", containerId: "", workspacePath: "" });
        const readRemote = vi.spyOn(GitLabClient.prototype, "getMergeRequest").mockResolvedValue({
          state: "opened", iid: 29, project_id: task.project.id, source_project_id: task.project.id,
          target_project_id: task.project.id, source_branch: scenario === "branch" ? "renamed" : "topic", target_branch: "main",
        });
        vi.spyOn(GitLabClient.prototype, "getProject").mockResolvedValue({
          id: task.project.id, path_with_namespace: scenario === "project" ? "renamed/project" : task.project.pathWithNamespace,
        });
        vi.spyOn(GitLabClient.prototype, "getRepositoryBranch").mockResolvedValue({
          name: "topic", can_push: true, commit: { id: scenario === "advanced" ? "f".repeat(40) : candidate },
        });
        const run = vi.fn(), publish = vi.fn(), reportSuccess = vi.fn(), enqueueReportRetry = vi.fn(async () => undefined);
        let revoked = scenario === "revoked";
        const reportSuppressedStatus = vi.fn();
        try {
          const worker = await createEnforceWorker(store, createConfig(), { executePromptInContainer: run } as unknown as DockerAgentRunner,
            { reportSuccess, reportSuppressedStatus, reportFailure: vi.fn() } as unknown as GitLabReporter, {
              enqueueReportRetry,
              substrateReview: { supports: () => native, requiresRebase: () => native, dispatch: run },
              workspaceProvider: { prepareMergeRequest: run, prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(),
                discardIssueWorkspace: vi.fn(), publishVerifiedRebase: publish },
              userAuth: { hasWriteScope: () => true, authenticateUserId: async id => revoked || id !== 79 ? undefined : ({
                id, username: "actor", accessToken: "synthetic-actor-token", scopes: ["api", "write_repository"],
              }) },
            });
          if (scenario === "transient") {
            readRemote.mockRejectedValueOnce(Object.assign(new Error("temporary GitLab failure"), { statusCode: 503 }));
            await expect(worker.processTask(task.id)).rejects.toThrow("temporary GitLab failure");
            expect((await store.getTask(task.id))?.status).toBe("RUNNING");
            const queue = { enqueue: vi.fn() };
            await reconcileProcessTasks({ store, queue });
            expect(queue.enqueue).not.toHaveBeenCalled();
            await store.updateTask(task.id, { runClaimUntil: new Date(0).toISOString() });
            await reconcileProcessTasks({ store, queue });
            expect(queue.enqueue).toHaveBeenCalledWith(task.id, { delayMs: 0, recoverPublication: true });
            enqueueReportRetry.mockRejectedValueOnce(new Error("lost enqueue"));
          }
          await Promise.all([worker.processTask(task.id), worker.processTask(task.id)]);
          const finished = (await store.getTask(task.id))!;
          expect(run).not.toHaveBeenCalled();
          expect(publish).not.toHaveBeenCalled();
          const confirmed = ["confirmed", "transient", "revokedBeforeReport"].includes(scenario);
          expect(finished.status).toBe(confirmed ? "COMPLETED" : "FAILED");
          if (!confirmed) return;
          expect(finished).toMatchObject({ reportableHeadSha: candidate, reportStatus: "PENDING", payload: { [key]: { published: true } } });
          expect(taskExecutionEvidence(finished, []).publishedHeadSha).toBe(candidate);
          expect(taskExecutionEvidence(finished, []).effect).toEqual({ stage: "pushed", source: "source-branch", headSha: candidate });
          expect(taskExecutionEvidence({ ...finished, reportableHeadSha: source }, []).publishedHeadSha).toBeUndefined();
          expect(taskExecutionEvidence({ ...finished, reportableGeneration: 2 }, []).publishedHeadSha).toBeUndefined();
          expect(finished.runOwner).toBeUndefined();
          expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 0);
          if (scenario === "revokedBeforeReport") {
            await store.updateTask(task.id, { statusNoteId: "741", lastReportError: terminalStatusNotePendingMessage("existing note") });
            revoked = true;
          }
          await Promise.all([worker.processReportRetry(task.id, new Date()), worker.processReportRetry(task.id, new Date())]);
          await worker.processReportRetry(task.id, new Date());
          expect(publish).not.toHaveBeenCalled();
          if (revoked) {
            expect((await store.getTask(task.id))?.reportStatus).toBe("SUPPRESSED");
            expect(reportSuccess).not.toHaveBeenCalled();
            expect(reportSuppressedStatus).not.toHaveBeenCalled();
            return;
          }
          expect(reportSuccess).toHaveBeenCalledOnce();
          const queue = createTaskQueue(undefined);
          const rerun = await rerunTask({ sourceTask: finished, store, moduleRerunnable: () => undefined, config: createConfig(), queue });
          expect(rerun).toMatchObject({ statusCode: 409, body: { taskId: task.id, error: expect.stringContaining("/ci-commits") } });
          await queue.close();
        } finally {
          vi.restoreAllMocks();
        }
      },
    );
  });

  it.each([
    { supported: true, refused: false, commits: true, retryFetch: true, outcome: "publishes Substrate commits on the original base after a fetch retry" },
    { supported: true, refused: false, commits: true, retry: "fresh", outcome: "publishes a new native /ci-commits after a source change" },
    { supported: true, refused: false, commits: true, retry: "fresh", docker: true, outcome: "publishes a new Docker /ci-commits after a source change" },
    { supported: true, refused: false, commits: true, retry: "race", outcome: "keeps a newer head observed during native branch verification" },
    { supported: true, refused: false, commits: true, retry: "denied", outcome: "keeps the old head when the native actor lost branch access" },
    { supported: true, refused: false, commits: true, interrupted: "push", outcome: "reconciles the native push without an acknowledgement" },
    { supported: true, refused: false, commits: true, docker: true, retryFetch: true, outcome: "publishes the Docker rewrite after local and fetch retries" },
    { supported: true, refused: false, commits: true, docker: true, interrupted: "push", outcome: "reconciles the Docker push without an acknowledgement" },
    { supported: true, refused: false, commits: true, docker: true, interrupted: "before", outcome: "reconciles Docker after a failed completion write" },
    { supported: true, refused: false, commits: true, docker: true, unconfirmed: true, outcome: "keeps an unconfirmed Docker writer fenced" },
    { supported: true, refused: false, commits: true, interrupted: "before", outcome: "recovers a failed completion write" },
    { supported: true, refused: false, commits: true, interrupted: "after", outcome: "recovers a lost completion acknowledgement" },
    { supported: true, refused: false, commits: true, unchanged: true, outcome: "rejects the original commit as a completed reorganization" },
    { supported: true, refused: false, outcome: "reports the authorized publication" },
    { supported: true, refused: true, outcome: "stops an ambiguous resolution before publication" },
    { supported: false, refused: false, outcome: "fails before launching another runtime" },
  ])("verified Git publication $outcome", async ({ supported, refused, commits, unchanged, interrupted, docker, unconfirmed, retry, retryFetch }) => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "ci-agent-native-rebase-"));
    const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "core.hooksPath=/dev/null", ...args,
    ], { cwd })).stdout.trim();
    try {
      await git(tempDir, "init", "--initial-branch=main", "--object-format=sha1", "--template=");
      await git(tempDir, "commit", "--allow-empty", "-m", "Source");
      const base = await git(tempDir, "rev-parse", "HEAD");
      if (commits) {
        await git(tempDir, "switch", "--detach");
        for (const value of ["first", "final"]) {
          await writeFile(path.join(tempDir, "feature"), value);
          await git(tempDir, "add", "feature");
          await git(tempDir, "commit", "-m", "wip " + value);
        }
      }
      const source = await git(tempDir, "rev-parse", "HEAD");
      await git(tempDir, "branch", "topic");
      if (commits) await git(tempDir, "switch", "main");
      await git(tempDir, "commit", "--allow-empty", "-m", "Target");
      const target = await git(tempDir, "rev-parse", "HEAD");
      const repositories = path.join(tempDir, ".git", "fixtures");
      const remote = path.join(repositories, "group/project.git");
      let gitlabUrl = pathToFileURL(repositories).href;
      let fetchAttempts = 0;
      if (retryFetch) {
        const tls = await commitsTls(tempDir);
        const server = createServer(tls.options, (request, reply) => {
          const url = new URL(request.url!, gitlabUrl);
          if (url.searchParams.get("service") === "git-upload-pack" && ++fetchAttempts === 1) {
            return reply.writeHead(503).end();
          }
          gitHttp(request, reply, repositories, url);
        });
        onTestFinished(() => { server.close(); tls.restore(); });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        gitlabUrl = `https://127.0.0.1:${address.port}`;
      }
      const provider = new WorkspaceProvider({ gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main",
        workspaceRoot: tempDir, gitUserName: "Fixture Bot", gitUserEmail: "fixture-bot@example.test" });
      if (commits) {
        await mkdir(remote, { recursive: true });
        await git(remote, "init", "--bare", "--template=", "--object-format=sha1");
        if (retryFetch) await git(remote, "config", "http.receivepack", "true");
        await git(tempDir, "push", remote, "topic", "main");
        await git(tempDir, "switch", "--detach", source);
        if (!unchanged) {
          await git(tempDir, "reset", "--soft", base);
          await git(tempDir, "commit", "-m", "feat: combine work", "-m", "Co-authored-by: Fixture Bot <fixture-bot@example.test>");
        }
        if (!docker) {
          await git(tempDir, "update-ref", "refs/ci-agent/candidate", "HEAD");
          await git(tempDir, "bundle", "create", "result.bundle", "refs/ci-agent/candidate", "^" + base);
        }
      }
      const candidateSha = await git(tempDir, "rev-parse", "HEAD");
      const tree = await git(tempDir, "rev-parse", "HEAD^{tree}");
      const bytes = commits && !docker ? await readFile(path.join(tempDir, "result.bundle")) : Buffer.alloc(0);
      if (docker) await git(tempDir, "switch", "--detach", source);
      const store = new InMemoryStore();
      const triggerActor = { gitlabUserId: 79, username: "actor", name: "Actor", email: "actor@example.test" };
      const request: CreateTaskInput = {
        ...createStatusInput(), trigger: commits ? "CI_COMMITS" : "CI_REBASE", triggerActor, headSha: source, generation: 1,
        agent: docker ? "claude" : "codex",
        command: commits ? { kind: "ci-commits", ...(!retry && { instruction: "合并为一个提交" }) } : { kind: "ci-rebase" },
        mergeRequest: { iid: 29, sourceBranch: "topic", targetBranch: "main" },
        payload: { [commits ? "ciCommits" : "ciRebase"]: { targetProjectId: 123, targetHeadSha: target },
          ...(docker ? {} : { providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture-credential", model: "fixture-model" } }) },
      };
      const prior = retry ? await git(tempDir, "rev-parse", source + "^") : source;
      let task = await store.createTask(retry ? { ...request, headSha: prior, dedupeSuffix: "ci-commits:1" } : request);
      await store.upsertMergeRequestLifecycle({ projectId: task.project.id, mergeRequestIid: 29,
        generation: 1, headSha: prior, status: "OPEN", containerId: "", workspacePath: "" });
      let remoteHead = source;
      vi.spyOn(GitLabClient.prototype, "getMergeRequest").mockResolvedValue({
        state: "opened", iid: 29, project_id: task.project.id, source_project_id: task.project.id,
        target_project_id: task.project.id, source_branch: "topic", target_branch: "main",
      });
      vi.spyOn(GitLabClient.prototype, "getProject").mockResolvedValue({ id: task.project.id, path_with_namespace: task.project.pathWithNamespace });
      vi.spyOn(GitLabClient.prototype, "getRepositoryBranch").mockImplementation(async () => {
        const retrying = retry && task.headSha === source;
        if (retrying && retry === "race") await store.upsertMergeRequestLifecycle({ projectId: task.project.id, mergeRequestIid: 29,
          generation: 1, headSha: "d".repeat(40), status: "OPEN", containerId: "", workspacePath: "" });
        return { name: "topic", can_push: !(retrying && retry === "denied"), commit: { id: remoteHead } };
      });
      const releaseWriter = vi.fn(async () => undefined);
      const enqueueReportRetry = vi.fn(async () => undefined);
      const publishVerifiedRebase = vi.fn(async (input: PublishVerifiedRebaseInput) => {
        if (commits) {
          if (retryFetch) expect(fetchAttempts).toBe(2);
          expect(releaseWriter).not.toHaveBeenCalled();
          const key = docker ? "dockerCommitsPublication" : "substrateRebasePublication";
          expect((await store.getTask(task.id))?.payload).toMatchObject({
            [key]: { taskId: task.id, actorId: 79, candidateSha, candidateTree: tree, published: false },
          });
          expect(input.workspacePath).not.toBe(tempDir);
          expect(input.auth.token).toBe("synthetic-actor-token");
          const result = await provider.publishVerifiedRebase(input);
          remoteHead = await git(remote, "rev-parse", "refs/heads/topic");
          if (interrupted === "push") throw new TypeError("lost push acknowledgement");
          return result;
        }
        remoteHead = candidateSha;
        return { headSha: candidateSha, alreadyPublished: false };
      });
      let failed = false;
      if (interrupted && interrupted !== "push") {
        const update = store.updateTaskIfStatusAndRunOwner.bind(store);
        vi.spyOn(store, "updateTaskIfStatusAndRunOwner").mockImplementation(async (id, status, owner, patch) => {
          if (!failed && patch.status === "COMPLETED") {
            failed = true;
            if (interrupted === "after") await update(id, status, owner, patch);
            throw new Error("interrupted completion write");
          }
          return update(id, status, owner, patch);
        });
      }
      const reportSuccess = vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined);
      const executePrompt = vi.fn();
      const prepareMergeRequest = vi.fn(async () => ({ workspacePath: tempDir, headSha: source }));
      const ensurePersistentContainer = vi.fn();
      const gitCredentialEnv = vi.fn();
      let attempts = 0;
      const executePromptInContainer = vi.fn(async (options: {
        env: Record<string, string>; prompt: string; onWorkspaceExitProof: (proof: "confirmed" | "unconfirmed") => void;
      }) => {
        expect(options.prompt).toContain("Do NOT run git push");
        expect(options.env).toMatchObject({ GITLAB_TOKEN: "", GITLAB_FE_PR_TOKEN: "", GIT_AUTHOR_EMAIL: triggerActor.email });
        expect(options.env).not.toHaveProperty("CI_AGENT_GLAB_TOKEN");
        expect(JSON.stringify(options.env)).not.toContain("synthetic-actor-token");
        options.onWorkspaceExitProof(unconfirmed ? "unconfirmed" : "confirmed");
        if (++attempts === 1 && !interrupted && !unconfirmed) return 0;
        await git(tempDir, "switch", "--detach", candidateSha);
        return 0;
      });
      const worker = await createEnforceWorker(store, createConfig(),
        { executePrompt, ensurePersistentContainer, executePromptInContainer, stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
        { reportSuccess, reportFailure: vi.fn() } as unknown as GitLabReporter, {
          enqueueReportRetry,
          ownDockerMrWorkspace: async () => releaseWriter,
          substrateReview: { supports: () => supported && !docker, requiresRebase: () => !docker, modelProvider: "codex-native-oauth",
            dispatch: async (_task, _owner, prompt) => {
              const text = await prompt();
              if (commits) {
                if (!retry) expect(text).toContain("合并为一个提交");
                expect(text).toContain("keep original merge-base");
                expect(text).toContain(target);
                expect(text).toContain("Do NOT run git push");
                expect(text).not.toContain("plan only");
              } else expect(text).toContain("Rebase the frozen source");
              expect(text).not.toContain("synthetic-actor-token");
              if (refused) return { status: "failed", targetSha: source, exitCode: 71 };
              return { status: "git-candidate", targetSha: _task.headSha!, candidate: {
                candidateSha, candidateTree: tree, bundleSha256: createHash("sha256").update(bytes).digest("hex"), bytes,
              } };
            },
          },
          workspaceProvider: {
            prepareMergeRequest, prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn(),
            readDockerHead: provider.readDockerHead.bind(provider),
            exportDockerCommitsCandidate: provider.exportDockerCommitsCandidate.bind(provider),
            prepareVerifiedRebaseReferences: retryFetch ? provider.prepareVerifiedRebaseReferences.bind(provider) : async cwd => {
              if (commits) await git(cwd, "remote", "add", "origin", pathToFileURL(remote).href);
              await git(cwd, "fetch", "--no-tags", "--", commits ? "origin" : tempDir, "topic", "main");
            },
            publishVerifiedRebase,
          },
          userAuth: { gitCredentialEnv, hasWriteScope: () => true, authenticateUserId: async () => ({
            id: 79, username: "actor", name: "Actor", email: "actor@example.test", accessToken: "synthetic-actor-token", scopes: ["api", "write_repository"],
          }) },
        });
      await worker.processTask(task.id);
      if (retry) {
        // The remote moved from the first commit to the second while the
        // original request was active. No automatic review updated the MR.
        expect((await store.getTask(task.id))?.status).toBe("FAILED");
        expect((await store.getMergeRequestLifecycle(123, 29))?.headSha).toBe(prior);
        expect(await git(remote, "rev-list", "--count", base + "..topic")).toBe("2");
        expect(publishVerifiedRebase).not.toHaveBeenCalled();
        expect(reportSuccess).not.toHaveBeenCalled();
        prepareMergeRequest.mockClear();
        releaseWriter.mockClear();
        task = await store.createTask({ ...request, dedupeSuffix: "ci-commits:2" });
        await worker.processTask(task.id);
        if (retry !== "fresh") {
          expect((await store.getTask(task.id))?.status).toBe("FAILED");
          expect((await store.getMergeRequestLifecycle(123, 29))?.headSha).toBe(retry === "race" ? "d".repeat(40) : prior);
          expect(publishVerifiedRebase).not.toHaveBeenCalled();
          expect(reportSuccess).not.toHaveBeenCalled();
          return;
        }
        expect(await git(remote, "rev-list", "--count", base + "..topic")).toBe("1");
        expect(await git(remote, "rev-parse", "topic^{tree}")).toBe(await git(tempDir, "rev-parse", source + "^{tree}"));
        expect((await store.getMergeRequestLifecycle(123, 29))?.headSha).toBe(candidateSha);
      }
      expect(executePrompt).not.toHaveBeenCalled();
      expect(prepareMergeRequest).toHaveBeenCalledTimes(docker ? 1 : 0);
      if (docker) {
        expect(ensurePersistentContainer).toHaveBeenCalledWith(expect.objectContaining({
          labels: expect.objectContaining({ "ci-agent.git-auth": "none" }),
          env: expect.objectContaining({ GITLAB_TOKEN: "", GITLAB_FE_PR_TOKEN: "" }),
        }));
        expect(gitCredentialEnv).not.toHaveBeenCalled();
        expect(executePromptInContainer).toHaveBeenCalledTimes(interrupted || unconfirmed ? 1 : 2);
        expect(releaseWriter).toHaveBeenCalledTimes(unconfirmed ? 0 : 1);
      }
      if (unconfirmed) {
        expect(publishVerifiedRebase).not.toHaveBeenCalled();
        expect(remoteHead).toBe(source);
        expect(await store.getTask(task.id)).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("未发布提交") });
        return;
      }
      const published = supported && !refused && !unchanged;
      if (interrupted) {
        if (interrupted !== "push") expect(failed).toBe(true);
        expect(await store.getTask(task.id)).toMatchObject({ status: "COMPLETED", reportStatus: "PENDING" });
        expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 0);
        await worker.processReportRetry(task.id, new Date());
        expect(await store.getTask(task.id)).toMatchObject({ status: "COMPLETED", reportStatus: "REPORTED" });
      }
      if (commits && published) expect(remoteHead).toBe(candidateSha);
      expect(publishVerifiedRebase).toHaveBeenCalledTimes(published ? 1 : 0);
      expect(await store.getTask(task.id)).toMatchObject(unchanged
        ? { status: "FAILED", errorMessage: expect.stringContaining("候选提交与原始提交相同") } : refused
        ? { status: "FAILED", errorMessage: expect.stringContaining("无法确认冲突解决方案") } : supported
        ? { status: "COMPLETED", reportableHeadSha: candidateSha }
        : { status: "FAILED", errorMessage: "Native rebase requires a pinned same-project target" });
      expect(reportSuccess).toHaveBeenCalledTimes(published ? 1 : 0);
    } finally {
      vi.restoreAllMocks();
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 45_000);

  it("waits for late runner stdout before publishing MR plan artifacts", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "ci-agent-worker-plan-"));
    const store = new LateRunnerLogStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_FIX_PLAN",
      agent: "claude",
      command: { kind: "fix", instruction: "修复" },
      mergeRequest: {
        iid: 29,
        title: "Draft: 支持裸指令",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "abc123",
    });
    const runner = {
      ensurePersistentContainer: vi.fn(async () => undefined),
      stopPersistentContainer: vi.fn(async () => undefined),
      async executePromptInContainer(_options: unknown, events: RunnerEvents) {
        store.emitLateRunnerLog = () => events.onStdout(agentMessage("修复计划如下：\n\n**范围**\n只修最终计划归档。"));
        events.onStdout(agentMessage("我误用 `pnpm test -- --run ...` 导致 Vitest 跑了全量套件。"));
        return 0;
      },
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const plannotatorProxy = {
      startAnnotation: vi.fn(async ({ artifactId }: { artifactId: string }) => ({
        url: `https://ci-agent.example/web/plannotator/${artifactId}/`,
        json: { mode: "local-proxy" },
      })),
    } as unknown as WorkerPreparationDependencies["plannotatorProxy"];
    const worker = await createEnforceWorker(
      store,
      {
        ...createConfig(),
        publicBaseUrl: "https://ci-agent.example",
        plannotatorArtifactDir: tempDir,
        plannotatorExecutable: "plannotator",
        plannotatorMode: "local",
      },
      runner,
      reporter,
      {
        plannotatorProxy,
        workspaceProvider: {
          prepareMergeRequest: vi.fn(async () => ({
            workspacePath: "/tmp/ci-agent-mr-29",
            headSha: "abc123",
          })),
          prepareIssue: vi.fn(),
          isWorkspaceDirty: vi.fn(async () => false),
          discardIssueWorkspace: vi.fn(async () => undefined),
        },
      },
    );

    try {
      await worker.processTask(task.id);

      const artifact = await store.getLatestMergeRequestPlanArtifact(task.project.id, 29);
      expect(artifact).toBeDefined();
      const markdown = await readFile(artifact?.sourcePath ?? "", "utf8");
      expect(markdown).toContain("修复计划如下");
      expect(markdown).not.toContain("我误用 `pnpm test");
      await checkPlanInboxAfterPush(store, task, "docker");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("arms a watchdog for initial successful report sends before GitLab writeback", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processTask(task.id);

    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, reportStatus: "SENDING" }),
      expect.any(Array),
    );
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.runOwner).toBeUndefined();
    expect(updated?.runClaimUntil).toBeUndefined();
    expect(updated?.workerPhase).toBeUndefined();
  });

  it("delays final reports while the queued status note is still being created", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, { statusNoteState: "CREATING" });
    const runner = {
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    try {
      await worker.processTask(task.id);

      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      let updated = await store.getTask(task.id);
      expect(updated?.status).toBe("COMPLETED");
      expect(updated?.reportStatus).toBe("RETRY_SCHEDULED");
      expect(updated?.lastReportError).toBe("GitLab status note creation in progress");
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);

      await store.updateTask(task.id, {
        statusNoteId: "987654321012",
        statusNoteState: "CREATED",
      });
      await worker.processReportRetry(task.id, new Date(now.getTime() + 60_000));

      expect(reporter.reportSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          id: task.id,
          statusNoteId: "987654321012",
          statusNoteState: "CREATED",
        }),
        expect.any(Array),
      );
      updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe("REPORTED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers stale queued status note creation claims on report retry", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(now.getTime() + 60_000).toISOString(),
      lastReportError: "GitLab status note creation in progress",
      statusNoteState: "CREATING",
    });
    await store.addLog(task.id, "stdout", "previous runner output");
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(now.getTime() + 60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        id: task.id,
        statusNoteState: "FAILED",
      }),
      expect.arrayContaining([expect.objectContaining({ message: "previous runner output" })]),
    );
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.statusNoteState).toBe("FAILED");
    await expect(store.getLogs(task.id)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ message: "Recovered stale GitLab status note creation claim" })]),
    );
  });

  it("does not replace normal final report retries when queued status note creation finishes late", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const claimedTask = await store.claimStatusNoteCreation(task.id);
    let releaseQueuedNote!: () => void;
    const queuedNoteBlocked = new Promise<void>((resolve) => {
      releaseQueuedNote = resolve;
    });
    const statusReporter: StatusReporter = {
      reportQueued: vi.fn(async () => {
        await queuedNoteBlocked;
        return "late-note-1";
      }),
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => undefined),
    };

    scheduleClaimedQueuedStatusNote(claimedTask, store, statusReporter);
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab status note creation in progress",
    });

    releaseQueuedNote();

    await vi.waitFor(async () => {
      expect(await store.getTask(task.id)).toMatchObject({
        statusNoteId: "late-note-1",
        statusNoteState: "CREATED",
      });
    });
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("RETRY_SCHEDULED");
    expect(updated?.nextReportAt).toBe(new Date(60_000).toISOString());
    expect(updated?.lastReportError).toBe("GitLab status note creation in progress");
    expect(statusReporter.reportSuppressedStatus).not.toHaveBeenCalled();
  });

  it("updates a pending terminal status note when queued status note creation finishes late", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const claimedTask = await store.claimStatusNoteCreation(task.id);
    let releaseQueuedNote!: () => void;
    const queuedNoteBlocked = new Promise<void>((resolve) => {
      releaseQueuedNote = resolve;
    });
    const statusReporter: StatusReporter = {
      reportQueued: vi.fn(async () => {
        await queuedNoteBlocked;
        return "late-note-1";
      }),
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => undefined),
    };
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);

    scheduleClaimedQueuedStatusNote(claimedTask, store, statusReporter);
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
    });
    await scheduleTerminalStatusNoteUpdate(
      task.id,
      "COMPLETED",
      "Report skipped because merge request head changed",
      store,
      statusReporter,
      enqueueReportRetry,
    );

    expect(enqueueReportRetry).toHaveBeenCalledTimes(1);
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 0);
    expect(statusReporter.reportSuppressedStatus).not.toHaveBeenCalled();
    await expect(store.getTask(task.id)).resolves.toMatchObject({
      reportStatus: "PENDING",
      lastReportError: "terminal status note update pending: Report skipped because merge request head changed",
      statusNoteState: "CREATING",
    });

    releaseQueuedNote();

    await vi.waitFor(() => expect(statusReporter.reportSuppressedStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        id: task.id,
        status: "COMPLETED",
        statusNoteId: "late-note-1",
      }),
      expect.objectContaining({
        status: "COMPLETED",
        title: "CI Agent 任务已完成",
        lines: ["Report skipped because merge request head changed"],
      }),
    ));
    await vi.waitFor(async () => {
      expect(await store.getTask(task.id)).toMatchObject({
        reportStatus: "SUPPRESSED",
        nextReportAt: undefined,
        lastReportError: undefined,
        statusNoteId: "late-note-1",
        statusNoteState: "CREATED",
      });
    });
  });

  it("clears terminal status note retry state after no-queue fallback succeeds", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "CANCELLED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "Task cancelled by user",
      statusNoteId: "status-note-1",
      statusNoteState: "CREATED",
    });
    const reportSuppressedStatus = vi.fn<GitLabReporter["reportSuppressedStatus"]>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(undefined);
    const statusReporter: TerminalStatusReporter = {
      reportSuppressedStatus,
    };

    await scheduleTerminalStatusNoteUpdate(
      task.id,
      "CANCELLED",
      "Task cancelled by user",
      store,
      statusReporter,
    );

    await vi.waitFor(() => expect(reportSuppressedStatus).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => {
      expect(await store.getTask(task.id)).toMatchObject({
        reportStatus: "SUPPRESSED",
        reportAttempts: 1,
        nextReportAt: undefined,
        lastReportError: undefined,
      });
    });
  });

  it("does not enqueue durable retry when direct terminal status note update succeeds", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      statusNoteId: "status-note-1",
      statusNoteState: "CREATED",
    });
    const statusReporter: TerminalStatusReporter = {
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => undefined),
    };
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);

    await scheduleTerminalStatusNoteUpdate(
      task.id,
      "COMPLETED",
      "Report skipped because merge request head changed",
      store,
      statusReporter,
      enqueueReportRetry,
    );

    expect(statusReporter.reportSuppressedStatus).toHaveBeenCalledTimes(1);
    expect(enqueueReportRetry).not.toHaveBeenCalled();
    await expect(store.getTask(task.id)).resolves.toMatchObject({
      reportStatus: "SUPPRESSED",
      reportAttempts: 0,
      nextReportAt: undefined,
      lastReportError: undefined,
    });
  });

  it("keeps terminal retry routing after queued terminal status note update failures", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      statusNoteId: "status-note-1",
      statusNoteState: "CREATED",
    });
    const statusReporter: TerminalStatusReporter = {
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => {
        throw new TypeError("fetch failed");
      }),
    };
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);

    try {
      await scheduleTerminalStatusNoteUpdate(
        task.id,
        "COMPLETED",
        "Report skipped because merge request head changed",
        store,
        statusReporter,
        enqueueReportRetry,
      );

      expect(enqueueReportRetry).toHaveBeenCalledTimes(1);
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
      expect(enqueueReportRetry).not.toHaveBeenCalledWith(task.id, 0);
      await expect(store.getTask(task.id)).resolves.toMatchObject({
        reportStatus: "RETRY_SCHEDULED",
        reportAttempts: 0,
        nextReportAt: new Date(now.getTime() + 60_000).toISOString(),
        lastReportError: "terminal status note update pending: Report skipped because merge request head changed",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps terminal retry routing after no-queue fallback update failures", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      statusNoteId: "status-note-1",
      statusNoteState: "CREATED",
    });
    const statusReporter: TerminalStatusReporter = {
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => {
        throw new TypeError("fetch failed");
      }),
    };

    try {
      await scheduleTerminalStatusNoteUpdate(
        task.id,
        "COMPLETED",
        "Report skipped because merge request head changed",
        store,
        statusReporter,
      );

      await vi.waitFor(() => expect(statusReporter.reportSuppressedStatus).toHaveBeenCalledTimes(2));
      await vi.waitFor(async () => {
        const updated = await store.getTask(task.id);
        expect(updated).toMatchObject({
          reportStatus: "RETRY_SCHEDULED",
          reportAttempts: 1,
          lastReportError: "terminal status note update pending: Report skipped because merge request head changed",
        });
        expect(new Date(updated?.nextReportAt ?? 0).getTime()).toBeGreaterThanOrEqual(now.getTime() + 5 * 60_000);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates terminal status notes through durable report retry jobs", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "CANCELLED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "Task cancelled by user",
      reportStatus: "PENDING",
      reportAttempts: 0,
      lastReportError: "terminal status note update pending: Task cancelled by user",
      statusNoteId: "status-note-1",
      statusNoteState: "CREATED",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for terminal status note retries");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(reporter.reportSuppressedStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        id: task.id,
        status: "CANCELLED",
        statusNoteId: "status-note-1",
      }),
      expect.objectContaining({
        status: "CANCELLED",
        title: "CI Agent 任务已取消",
        lines: ["Task cancelled by user"],
      }),
    );
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("SUPPRESSED");
    expect(updated?.reportAttempts).toBe(1);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toBeUndefined();
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("reports a system summary when runner log persistence fails", async () => {
    const store = new RejectingRunnerLogStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, events: RunnerEvents) {
        events.onStdout("lost line");
        return 0;
      },
    } as unknown as DockerAgentRunner;
    const reportSuccess = vi.fn<GitLabReporter["reportSuccess"]>();
    const reporter = {
      reportSuccess,
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    await worker.processTask(task.id);

    const reportedLogs = reportSuccess.mock.calls[0]?.[1] as AgentLog[] | undefined;
    expect(reportedLogs?.map((log) => log.message)).toContain(
      "Failed to persist 1 runner log line(s): database write failed",
    );
  });

  it("records retry state and enqueues delayed retry when success report writeback is retryable", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, events: RunnerEvents) {
        events.onStdout("runner output");
        return 0;
      },
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        throw new Error("GitLab request failed 503: unavailable");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    try {
      await worker.processTask(task.id);

      const updated = await store.getTask(task.id);
      if (updated) {
        assertReportFields(updated);
      }
      expect(updated?.status).toBe("COMPLETED");
      expect(updated?.reportStatus).toBe("RETRY_SCHEDULED");
      expect(updated?.reportAttempts).toBe(0);
      expect(updated?.nextReportAt).toBe(new Date(now.getTime() + 60_000).toISOString());
      expect(updated?.lastReportError).toContain("GitLab request failed 503");
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not strand initial report failures when delayed retry enqueue fails", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, _events: RunnerEvents) {
        return 0;
      },
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        throw new Error("GitLab request failed 503: unavailable");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => {
      throw new Error("queue unavailable");
    });
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    try {
      await worker.processTask(task.id);

      const updated = await store.getTask(task.id);
      expect(updated?.status).toBe("COMPLETED");
      expect(updated?.reportStatus).toBe("FAILED_FINAL");
      expect(updated?.reportAttempts).toBe(0);
      expect(updated?.nextReportAt).toBeUndefined();
      expect(updated?.lastReportError).toContain("queue unavailable");
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not strand initial failure reports when delayed retry enqueue fails", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, _events: RunnerEvents) {
        return 1;
      },
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        throw new Error("GitLab request failed 503: unavailable");
      }),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => {
      throw new Error("queue unavailable");
    });
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    try {
      await worker.processTask(task.id);

      const updated = await store.getTask(task.id);
      expect(updated?.status).toBe("FAILED");
      expect(updated?.reportStatus).toBe("FAILED_FINAL");
      expect(updated?.reportAttempts).toBe(0);
      expect(updated?.nextReportAt).toBeUndefined();
      expect(updated?.lastReportError).toContain("queue unavailable");
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect(reporter.reportFailure).toHaveBeenCalledWith(
        expect.objectContaining({ id: task.id, status: "FAILED" }),
        expect.stringContaining("Runner exited with code 1"),
      );
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds report retries as delayed queue work", async () => {
    const queue: TaskQueueAdapter = {
      enqueue: vi.fn(async (_taskId: string) => undefined),
      enqueueReportRetry: vi.fn(async (_taskId: string, _delayMs: number) => undefined),
      start: vi.fn(),
      close: vi.fn(async () => undefined),
    };

    const dependencies = createWorkerPreparationDependencies({ queue });

    expect(dependencies.enqueueReportRetry).toBeDefined();
    await dependencies.enqueueReportRetry?.("task-report-retry", 60_000);
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith("task-report-retry", 60_000);
  });

  it("binds report retry enqueue with queue adapter this-context intact", async () => {
    const queue = new BindingSensitiveReportRetryQueue();
    const dependencies = createWorkerPreparationDependencies({ queue });
    const enqueueReportRetry = dependencies.enqueueReportRetry;

    expect(enqueueReportRetry).toBeDefined();
    await enqueueReportRetry?.("task-report-retry", 60_000);

    expect(queue.reportRetryJobs).toEqual([{ taskId: "task-report-retry", delayMs: 60_000 }]);
  });

  it("dispatches normal and report retry jobs through separate in-memory queue handlers", async () => {
    const queue = createTaskQueue(undefined);
    const events: string[] = [];

    try {
      await queue.enqueue("task-normal");
      await queue.enqueueReportRetry("task-report", 0);
      queue.start({
        processTask: async (taskId: string) => {
          events.push(`task:${taskId}`);
        },
        processReportRetry: async (taskId: string, now: Date) => {
          expect(now).toBeInstanceOf(Date);
          events.push(`report:${taskId}`);
        },
      });

      await eventually(() => {
        expect(events).toEqual(["task:task-normal", "report:task-report"]);
      });
    } finally {
      await queue.close();
    }
  });

  it("delays in-memory report retry jobs until the requested delay elapses", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const queue = createTaskQueue(undefined);
    const events: string[] = [];
    const retryDispatchTimes: Date[] = [];

    try {
      queue.start({
        processTask: async (taskId: string) => {
          events.push(`task:${taskId}`);
        },
        processReportRetry: async (taskId: string, now: Date) => {
          expect(now).toBeInstanceOf(Date);
          retryDispatchTimes.push(now);
          events.push(`report:${taskId}`);
        },
      });
      await queue.enqueueReportRetry("task-report", 60_000);

      await vi.advanceTimersByTimeAsync(59_999);
      expect(events).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(events).toEqual(["report:task-report"]);
      expect(retryDispatchTimes[0]?.getTime()).toBeGreaterThanOrEqual(now.getTime() + 60_000);
    } finally {
      await queue.close();
      vi.useRealTimers();
    }
  });

  it("processes due report retry jobs without rerunning the agent", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    await store.addLog(task.id, "stdout", "previous runner output");
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, status: "COMPLETED" }),
      expect.arrayContaining([expect.objectContaining({ message: "previous runner output" })]),
    );
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.reportAttempts).toBe(1);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toBeUndefined();
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("persists review diagnostics and confirmed discussions on a successful review report", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const funnel = { candidateBlocks: 2, parsedBlocks: 1, extractedComments: 1 };
    const findingDiscussions = [{ findingIndex: 0, discussionId: "reported-finding", noteUrl: "/merge_requests/1#note_10" }];
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => ({ funnel, findingDiscussions })),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.reviewExtractionFunnel).toEqual(funnel);
    expect(updated?.publishedReviewDiscussions).toEqual(findingDiscussions);
  });

  it("persists the review parse failure record alongside the funnel", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const funnel = { candidateBlocks: 2, parsedBlocks: 1, extractedComments: 1 };
    const parseFailure = {
      kind: "parse" as const,
      parseErrors: 1,
      schemaErrors: 0,
      details: [{ kind: "parse" as const, message: "Unexpected token }", rawPreview: "{\"comments\":[],}" }],
      detectedAt: "2026-08-07T00:00:00.000Z",
    };
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => ({ funnel, parseFailure })),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    const updated = await store.getTask(task.id);
    // Non-blocking: the GitLab report still succeeded despite the parse failure.
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.reviewExtractionFunnel).toEqual(funnel);
    expect(updated?.reviewParseFailure).toEqual(parseFailure);
  });

  /**
   * Issue #58 review: the diagnostics are derived purely from the agent logs,
   * so a GitLab outage must not be able to keep them out of the store. With
   * GitLab returning 5xx on every attempt the report legitimately ends up
   * FAILED_FINAL -- but the parse-failure record and the funnel are already
   * persisted, because the worker writes them via `reviewOutcomeFor` before it
   * enters the GitLab writeback window.
   */
  it("persists the parse failure even when the GitLab writeback keeps failing", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
    });
    const funnel = { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 };
    const parseFailure = {
      kind: "schema" as const,
      parseErrors: 0,
      schemaErrors: 1,
      details: [{ kind: "schema" as const, message: "Required", path: "comments.0.category" }],
      detectedAt: "2026-08-07T00:00:00.000Z",
    };
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reviewOutcomeFor: vi.fn<GitLabReporter["reviewOutcomeFor"]>(() => ({ funnel, parseFailure })),
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        throw new Error("GitLab request failed 503: unavailable");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("queue unavailable"));
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    const updated = await store.getTask(task.id);
    // The report itself is terminally failed...
    expect(updated?.reportStatus).toBe("FAILED_FINAL");
    expect(updated?.lastReportError).toBeTruthy();
    // ...but the diagnostics made it into the store anyway.
    expect(updated?.reviewParseFailure).toEqual(parseFailure);
    expect(updated?.reviewExtractionFunnel).toEqual(funnel);
  });

  /**
   * Issue #58 review: the diagnostics write must NOT share the 45s GitLab
   * writeback budget. A slow DB (4s) plus a slow-but-succeeding GitLab (44s)
   * sums to 48s; when both ran inside one `withReportWritebackTimeout` window
   * that tripped `ReportWritebackTimeoutError`, scheduling a retry that
   * re-sends the already-created -- and NOT idempotent -- review discussions.
   */
  it("does not let a slow diagnostics write consume the GitLab writeback budget", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await store.createTask(createStatusInput());
      await store.updateTask(task.id, {
        status: "COMPLETED",
        completedAt: new Date(0).toISOString(),
        reportStatus: "RETRY_SCHEDULED",
        reportAttempts: 0,
        nextReportAt: new Date(60_000).toISOString(),
      });
      const funnel = { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 };
      const DIAGNOSTICS_MS = 4_000;
      const GITLAB_MS = 44_000;
      // Combined: 48s -- comfortably over the 45s writeback budget, but
      // neither half exceeds its own.
      const updateTaskSpy = vi.spyOn(store, "updateTask").mockImplementation(async (id, patch) => {
        if (patch && typeof patch === "object" && "reviewExtractionFunnel" in patch) {
          await new Promise((resolve) => setTimeout(resolve, DIAGNOSTICS_MS));
        }
        return InMemoryStore.prototype.updateTask.call(store, id, patch);
      });
      const runner = {
        executePrompt: vi.fn(async () => {
          throw new Error("runner should not run for report retry jobs");
        }),
      } as unknown as DockerAgentRunner;
      const reporter = {
        reviewOutcomeFor: vi.fn<GitLabReporter["reviewOutcomeFor"]>(() => ({ funnel })),
        reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
          await new Promise((resolve) => setTimeout(resolve, GITLAB_MS));
          return { funnel };
        }),
        reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
      } as unknown as GitLabReporter;
      const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
      const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

      try {
        const pending = worker.processReportRetry(task.id, new Date(60_000));
        await vi.advanceTimersByTimeAsync(DIAGNOSTICS_MS + GITLAB_MS + 1_000);
        await pending;

        const updated = await store.getTask(task.id);
        // No timeout, no retry: the report is REPORTED, not RETRY_SCHEDULED.
        expect(updated?.reportStatus).toBe("REPORTED");
        expect(updated?.lastReportError).toBeUndefined();
        expect(updated?.reviewExtractionFunnel).toEqual(funnel);
        // The GitLab report ran exactly once -- no duplicate discussions.
        expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
      } finally {
        updateTaskSpy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a stale parse failure when a later report parses cleanly", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
      reviewParseFailure: {
        kind: "schema",
        parseErrors: 0,
        schemaErrors: 1,
        details: [{ kind: "schema", message: "stale", path: "comments.0" }],
        detectedAt: "2026-08-01T00:00:00.000Z",
      },
    });
    const funnel = { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 };
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => ({ funnel })),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    const updated = await store.getTask(task.id);
    expect(updated?.reviewParseFailure).toBeUndefined();
  });

  it("does not persist a funnel for non-review tasks", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.reviewExtractionFunnel).toBeUndefined();
  });

  it("does not retry or fail the report when persisting the review extraction funnel throws", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const funnel = { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 };
    const updateTaskSpy = vi.spyOn(store, "updateTask").mockImplementation(async (id, patch) => {
      if (patch && typeof patch === "object" && "reviewExtractionFunnel" in patch) {
        throw new Error("simulated store failure while persisting funnel");
      }
      return InMemoryStore.prototype.updateTask.call(store, id, patch);
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => ({ funnel })),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    try {
      await worker.processReportRetry(task.id, new Date(60_000));

      expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      const updated = await store.getTask(task.id);
      // Report writeback (GitLab discussions) already succeeded; a funnel-persistence
      // failure must be swallowed rather than triggering the report retry path, which
      // would resend the (non-idempotent) review discussions to GitLab.
      expect(updated?.reportStatus).toBe("REPORTED");
      expect(updated?.reportAttempts).toBe(1);
      expect(updated?.nextReportAt).toBeUndefined();
      expect(updated?.lastReportError).toBeUndefined();
      await expect(store.getLogs(task.id)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining("Failed to record review extraction funnel"),
          }),
        ]),
      );
    } finally {
      updateTaskSpy.mockRestore();
    }
  });

  it("does not retry or fail the report when persisting the review extraction funnel hangs", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const funnel = { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 };
    // A store write that never settles (connection pool exhaustion, lock wait)
    // must not keep reportSuccess pending until the 45s report writeback
    // timeout fires -- that would schedule a retry which re-sends the
    // already-created, non-idempotent review discussions.
    const updateTaskSpy = vi.spyOn(store, "updateTask").mockImplementation(async (id, patch) => {
      if (patch && typeof patch === "object" && "reviewExtractionFunnel" in patch) {
        return new Promise(() => {});
      }
      return InMemoryStore.prototype.updateTask.call(store, id, patch);
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => ({ funnel })),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    try {
      const pending = worker.processReportRetry(task.id, new Date(60_000));
      // Well inside the 45s report writeback budget.
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;

      expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      const updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe("REPORTED");
      expect(updated?.reportAttempts).toBe(1);
      expect(updated?.nextReportAt).toBeUndefined();
      expect(updated?.lastReportError).toBeUndefined();
      await expect(store.getLogs(task.id)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining("Failed to record review extraction funnel"),
          }),
        ]),
      );
    } finally {
      updateTaskSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not let stale report retry writeback failures overwrite a newer report claim result", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    let releaseReport: (() => void) | undefined;
    let markReportStarted: (() => void) | undefined;
    const reportStarted = new Promise<void>((resolve) => {
      markReportStarted = resolve;
    });
    const reportReleased = new Promise<void>((resolve) => {
      releaseReport = resolve;
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        markReportStarted?.();
        await reportReleased;
        throw new Error("GitLab request failed 503: unavailable");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    const processing = worker.processReportRetry(task.id, new Date(60_000));
    await reportStarted;
    await store.updateTask(task.id, {
      reportStatus: "REPORTED",
      reportAttempts: 1,
      nextReportAt: undefined,
      lastReportError: undefined,
    });
    releaseReport?.();
    await processing;

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.reportAttempts).toBe(1);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toBeUndefined();
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("recovers pending report sends without rerunning the agent", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "PENDING",
      reportAttempts: 0,
    });
    await store.addLog(task.id, "stdout", "previous runner output");
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for recovered report sends");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, status: "COMPLETED" }),
      expect.arrayContaining([expect.objectContaining({ message: "previous runner output" })]),
    );
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toBeUndefined();
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("processes failed-task report retry jobs with reportFailure without rerunning the agent", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "Runner exited with code 1",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, status: "FAILED" }),
      "Runner exited with code 1",
    );
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.reportAttempts).toBe(1);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toBeUndefined();
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("suppresses report retry jobs when the merge request lifecycle is closed", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_UPDATED_REVIEW",
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "abc123",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: task.project.id,
      mergeRequestIid: 7,
      containerId: "ci-agent-mr-7",
      workspacePath: "/tmp/ci-agent-mr-7",
      headSha: "abc123",
      activeTaskId: task.id,
      activeHeadSha: "abc123",
      status: "CLOSED",
    });
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
      statusNoteId: "123456789012",
      statusNoteState: "CREATED",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("SUPPRESSED");
    expect(updated?.reportAttempts).toBe(0);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toBeUndefined();
    await vi.waitFor(() =>
      expect(reporter.reportSuppressedStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          id: task.id,
          status: "COMPLETED",
          statusNoteId: "123456789012",
        }),
        expect.objectContaining({ status: "COMPLETED", title: "CI Agent 任务已完成" }),
      )
    );
    await expect(store.getLogs(task.id)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("Report skipped") })]),
    );
  });

  it("arms a claim watchdog before post-claim lifecycle checks can fail", async () => {
    const store = new InMemoryStore();
    const events: string[] = [];
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_UPDATED_REVIEW",
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "abc123",
    });
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
        reportStatus: "SENDING",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => {
      events.push("watchdog");
    });
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });
    const lifecycleSpy = vi.spyOn(store, "getMergeRequestLifecycle").mockImplementation(async () => {
      events.push("lifecycle");
      throw new Error("lifecycle unavailable");
    });

    try {
      await expect(worker.processReportRetry(task.id, new Date(60_000))).rejects.toThrow("lifecycle unavailable");
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
      expect(events).toEqual(["watchdog", "lifecycle"]);
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect((await store.getTask(task.id))?.nextReportAt).toBe(new Date(120_000).toISOString());
    } finally {
      lifecycleSpy.mockRestore();
    }
  });

  it("suppresses stale report retries when the lifecycle generation changed", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_UPDATED_REVIEW",
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "old-sha",
      generation: 1,
    });
    await store.upsertMergeRequestLifecycle({
      projectId: task.project.id,
      mergeRequestIid: 7,
      generation: 2,
      generationStartedAt: new Date(30_000).toISOString(),
      containerId: "ci-agent-mr-7",
      workspacePath: "/tmp/ci-agent-mr-7",
      headSha: "new-sha",
      activeHeadSha: "new-sha",
      status: "OPEN",
    });
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
        reportStatus: "SENDING",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
      reportableGeneration: 1,
      reportableHeadSha: "old-sha",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("SUPPRESSED");
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toContain("generation changed");
  });

  it("does not let stale report suppression overwrite a newer report result", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_UPDATED_REVIEW",
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "old-sha",
      generation: 1,
    });
    await store.upsertMergeRequestLifecycle({
      projectId: task.project.id,
      mergeRequestIid: 7,
      generation: 2,
      generationStartedAt: new Date(30_000).toISOString(),
      containerId: "ci-agent-mr-7",
      workspacePath: "/tmp/ci-agent-mr-7",
      headSha: "new-sha",
      activeHeadSha: "new-sha",
      status: "OPEN",
    });
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
      reportableGeneration: 1,
      reportableHeadSha: "old-sha",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });
    const updateTask = store.updateTask.bind(store);
    const updateTaskIfReportState = store.updateTaskIfReportState.bind(store);
    const newerReportPatch = {
      reportStatus: "REPORTED" as const,
      reportAttempts: 1,
      nextReportAt: undefined,
      lastReportError: undefined,
    };
    const updateTaskSpy = vi.spyOn(store, "updateTask").mockImplementation(async (taskId, patch) => {
      if (patch.reportStatus === "SUPPRESSED") {
        await updateTask(taskId, newerReportPatch);
      }
      return updateTask(taskId, patch);
    });
    const updateReportStateSpy = vi.spyOn(store, "updateTaskIfReportState").mockImplementation(async (input) => {
      if (input.patch.reportStatus === "SUPPRESSED") {
        await updateTask(input.id, newerReportPatch);
      }
      return updateTaskIfReportState(input);
    });

    try {
      await worker.processReportRetry(task.id, new Date(60_000));

      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      const updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe("REPORTED");
      expect(updated?.reportAttempts).toBe(1);
      expect(updated?.nextReportAt).toBeUndefined();
      expect(updated?.lastReportError).toBeUndefined();
    } finally {
      updateTaskSpy.mockRestore();
      updateReportStateSpy.mockRestore();
    }
  });

  it("does not let unclaimed stale report suppression overwrite a newer report result", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_ASSIGNED_REVIEW",
      command: undefined,
      payload: { object_kind: "merge_request" },
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "old-sha",
    });
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
      prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider: workspaceProvider as WorkerPreparationDependencies["workspaceProvider"],
      enqueueReportRetry: vi.fn(async (_taskId: string, _delayMs: number) => undefined),
    });
    const finalizeMergeRequestReviewTask = store.finalizeMergeRequestReviewTask.bind(store);
    const updateTask = store.updateTask.bind(store);
    const updateTaskIfReportState = store.updateTaskIfReportState.bind(store);
    const newerReportPatch = {
      reportStatus: "REPORTED" as const,
      reportAttempts: 1,
      nextReportAt: undefined,
      lastReportError: undefined,
    };
    const updateTaskSpy = vi.spyOn(store, "updateTask").mockImplementation(async (taskId, patch) => {
      if (patch.reportStatus === "SUPPRESSED") {
        await updateTask(taskId, newerReportPatch);
      }
      return updateTask(taskId, patch);
    });
    const finalizeSpy = vi.spyOn(store, "finalizeMergeRequestReviewTask").mockImplementation(async (input) => {
      const finalized = await finalizeMergeRequestReviewTask(input);
      await store.upsertMergeRequestLifecycle({
        projectId: task.project.id,
        mergeRequestIid: 7,
        generation: 2,
        generationStartedAt: new Date(30_000).toISOString(),
        containerId: "ci-agent-mr-7-g2",
        workspacePath: "/tmp/ci-agent/group/project/mr-7-g2",
        headSha: "new-sha",
        activeTaskId: "newer-task",
        activeHeadSha: "new-sha",
        status: "OPEN",
      });
      return finalized;
    });
    const updateReportStateSpy = vi.spyOn(store, "updateTaskIfReportState").mockImplementation(async (input) => {
      if (input.patch.reportStatus === "SUPPRESSED") {
        await updateTask(input.id, newerReportPatch);
      }
      return updateTaskIfReportState(input);
    });

    try {
      await worker.processTask(task.id);

      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      const updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe("REPORTED");
      expect(updated?.reportAttempts).toBe(1);
      expect(updated?.nextReportAt).toBeUndefined();
      expect(updated?.lastReportError).toBeUndefined();
    } finally {
      updateTaskSpy.mockRestore();
      finalizeSpy.mockRestore();
      updateReportStateSpy.mockRestore();
    }
  });

  it("enqueues delayed retries before publishing RETRY_SCHEDULED state", async () => {
    const store = new InMemoryStore();
    const events: string[] = [];
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        throw new Error("GitLab request failed 503: unavailable");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, delayMs: number) => {
      events.push(`enqueue:${delayMs}`);
    });
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });
    const updateTaskIfReportState = store.updateTaskIfReportState.bind(store);
    const updateSpy = vi.spyOn(store, "updateTaskIfReportState").mockImplementation(async (input) => {
      if (input.patch.reportStatus === "RETRY_SCHEDULED") {
        events.push("state:RETRY_SCHEDULED");
      }
      return updateTaskIfReportState(input);
    });

    try {
      await worker.processReportRetry(task.id, new Date(60_000));

      expect(events).toEqual(["enqueue:60000", "enqueue:300000", "state:RETRY_SCHEDULED"]);
      const updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe("RETRY_SCHEDULED");
      expect(updated?.nextReportAt).toBe(new Date(360_000).toISOString());
    } finally {
      updateSpy.mockRestore();
    }
  });

  it("does not require a reportable head token for non-head-scoped manual MR report retries", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "SLASH_REVIEW",
      command: { kind: "review", scope: "full" },
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      generation: 1,
    });
    await store.upsertMergeRequestLifecycle({
      projectId: task.project.id,
      mergeRequestIid: 7,
      generation: 1,
      generationStartedAt: new Date(0).toISOString(),
      containerId: "ci-agent-mr-7",
      workspacePath: "/tmp/ci-agent-mr-7",
      status: "OPEN",
    });
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
      reportableGeneration: 1,
      reportableHeadSha: undefined,
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, status: "COMPLETED" }),
      expect.any(Array),
    );
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("REPORTED");
    expect(updated?.lastReportError).toBeUndefined();
  });

  it("processes policy terminal report retry jobs with the matching reporter method", async () => {
    const cases = [
      {
        status: "COMPLETED_WITH_POLICY_VIOLATION",
        errorMessage: undefined,
        expectedReporter: "reportSuccess",
      },
      {
        status: "FAILED_POLICY",
        errorMessage: "workspace contains GitLab token material",
        expectedReporter: "reportFailure",
      },
      {
        status: "BLOCKED_AUTH",
        errorMessage: "Auth doctor failed",
        expectedReporter: "reportFailure",
      },
    ] as const;

    for (const retryCase of cases) {
      const store = new InMemoryStore();
      const task = await store.createTask(createStatusInput());
      await store.updateTask(task.id, {
        status: retryCase.status,
        completedAt: new Date(0).toISOString(),
        errorMessage: retryCase.errorMessage,
        reportStatus: "RETRY_SCHEDULED",
        reportAttempts: 0,
        nextReportAt: new Date(60_000).toISOString(),
        lastReportError: "GitLab request failed 503: unavailable",
      });
      const runner = {
        executePrompt: vi.fn(async () => {
          throw new Error("runner should not run for report retry jobs");
        }),
      } as unknown as DockerAgentRunner;
      const reporter = {
        reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
        reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
      } as unknown as GitLabReporter;
      const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
      const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

      await worker.processReportRetry(task.id, new Date(60_000));

      expect(runner.executePrompt).not.toHaveBeenCalled();
      if (retryCase.expectedReporter === "reportSuccess") {
        expect(reporter.reportSuccess).toHaveBeenCalledWith(
          expect.objectContaining({ id: task.id, status: "COMPLETED_WITH_POLICY_VIOLATION" }),
          expect.any(Array),
        );
        expect(reporter.reportFailure).not.toHaveBeenCalled();
      } else {
        expect(reporter.reportFailure).toHaveBeenCalledWith(
          expect.objectContaining({ id: task.id, status: retryCase.status }),
          retryCase.errorMessage,
        );
        expect(reporter.reportSuccess).not.toHaveBeenCalled();
      }
      const updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe("REPORTED");
      expect(updated?.reportAttempts).toBe(1);
      expect(updated?.nextReportAt).toBeUndefined();
      expect(updated?.lastReportError).toBeUndefined();
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    }
  });

  it("advances report retry backoff through due retry jobs and stops at max attempts", async () => {
    const attempts = [
      { existingAttempts: 0, expectedAttempts: 1, expectedDelayMs: 5 * 60_000 },
      { existingAttempts: 1, expectedAttempts: 2, expectedDelayMs: 15 * 60_000 },
      { existingAttempts: 2, expectedAttempts: 3, expectedDelayMs: undefined },
    ] as const;

    for (const attempt of attempts) {
      const store = new InMemoryStore();
      const task = await store.createTask(createStatusInput());
      await store.updateTask(task.id, {
        status: "COMPLETED",
        completedAt: new Date(0).toISOString(),
        reportStatus: "RETRY_SCHEDULED",
        reportAttempts: attempt.existingAttempts,
        nextReportAt: new Date(60_000).toISOString(),
      });
      const runner = {
        executePrompt: vi.fn(async () => {
          throw new Error("runner should not run for report retry jobs");
        }),
      } as unknown as DockerAgentRunner;
      const reporter = {
        reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
          throw new Error("GitLab request failed 503: unavailable");
        }),
        reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
      } as unknown as GitLabReporter;
      const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
      const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

      await worker.processReportRetry(task.id, new Date(60_000));

      const updated = await store.getTask(task.id);
      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(updated?.reportAttempts).toBe(attempt.expectedAttempts);
      if (attempt.expectedDelayMs === undefined) {
        expect(updated?.reportStatus).toBe("FAILED_FINAL");
        expect(updated?.nextReportAt).toBeUndefined();
        expect(updated?.lastReportError).toContain("GitLab request failed 503");
        expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
      } else {
        expect(updated?.reportStatus).toBe("RETRY_SCHEDULED");
        expect(updated?.nextReportAt).toBe(
          new Date(60_000 + attempt.expectedDelayMs).toISOString(),
        );
        expect(updated?.lastReportError).toContain("GitLab request failed 503");
        expect(enqueueReportRetry).toHaveBeenNthCalledWith(1, task.id, 60_000);
        expect(enqueueReportRetry).toHaveBeenNthCalledWith(2, task.id, attempt.expectedDelayMs);
      }
    }
  });

  it.each(["watchdog", "backoff"])("recovers the original retry date after queue closure races %s enqueue", async stage => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const now = new Date(60_000);
    await store.updateTask(task.id, {
      status: "COMPLETED", completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED", reportAttempts: 0, nextReportAt: now.toISOString(),
    });
    let reject!: (reason: Error) => void;
    const enqueuing = new Promise<void>((_resolve, fail) => { reject = fail; });
    const blockedDelay = stage === "watchdog" ? 60_000 : 5 * 60_000;
    const enqueueReportRetry = vi.fn(async (_taskId: string, delayMs: number) => {
      if (delayMs === blockedDelay) await enqueuing;
    });
    const reportSuccess = vi.fn(async () => { throw new Error("GitLab request failed 503: unavailable"); });
    const worker = await createEnforceWorker(store, createConfig(), {} as DockerAgentRunner,
      { reportSuccess } as unknown as GitLabReporter, { enqueueReportRetry });
    const retry = worker.processReportRetry(task.id, now);
    await vi.waitFor(() => expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, blockedDelay));
    let drained = false;
    const stopped = worker.shutdown().then(() => { drained = true; });
    try {
      const reads = vi.spyOn(store, "getTask");
      await worker.processReportRetry(task.id, now);
      expect(reads).not.toHaveBeenCalled();
      expect(drained).toBe(false);
    } finally {
      reject(new Error("Task queue is closed"));
      await Promise.all([retry, stopped]);
    }
    expect(reportSuccess).toHaveBeenCalledOnce();
    expect(await store.getTask(task.id)).toMatchObject({
      reportStatus: "RETRY_SCHEDULED", reportAttempts: 1, nextReportAt: new Date(360_000).toISOString(),
    });
    const recovered = vi.fn(async () => undefined);
    await reconcileReportRetries({ store, queue: { enqueueReportRetry: recovered }, now: new Date(90_000) });
    expect(recovered).toHaveBeenCalledOnce();
    expect(recovered).toHaveBeenCalledWith(task.id, 270_000);
  });

  it("does not strand due retry failures when delayed retry enqueue fails", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        throw new Error("GitLab request failed 503: unavailable");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("queue unavailable"));
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    const updated = await store.getTask(task.id);
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(updated?.reportStatus).toBe("FAILED_FINAL");
    expect(updated?.reportAttempts).toBe(1);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toContain("queue unavailable");
    expect(enqueueReportRetry).toHaveBeenNthCalledWith(1, task.id, 60_000);
    expect(enqueueReportRetry).toHaveBeenNthCalledWith(2, task.id, 5 * 60_000);
  });

  it.each([
    { status: "FAILED", errorMessage: "Runner exited with code 1" },
    { status: "FAILED_POLICY", errorMessage: "workspace contains GitLab token material" },
  ] as const)("does not strand due $status report retry failures when delayed retry enqueue fails", async (retryCase) => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: retryCase.status,
      completedAt: new Date(0).toISOString(),
      errorMessage: retryCase.errorMessage,
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        throw new Error("GitLab request failed 503: unavailable");
      }),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("queue unavailable"));
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    const updated = await store.getTask(task.id);
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, status: retryCase.status }),
      retryCase.errorMessage,
    );
    expect(updated?.status).toBe(retryCase.status);
    expect(updated?.reportStatus).toBe("FAILED_FINAL");
    expect(updated?.reportAttempts).toBe(1);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toContain("queue unavailable");
    expect(enqueueReportRetry).toHaveBeenNthCalledWith(1, task.id, 60_000);
    expect(enqueueReportRetry).toHaveBeenNthCalledWith(2, task.id, 5 * 60_000);
  });

  it("records terminal report failure when a due retry writeback is non-retryable", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        throw new Error("GitLab request failed 403: forbidden");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    const updated = await store.getTask(task.id);
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
    expect(updated?.reportStatus).toBe("FAILED_FINAL");
    expect(updated?.reportAttempts).toBe(1);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toContain("GitLab request failed 403");
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("records terminal report failure when a failed-task retry writeback is non-retryable", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "Runner exited with code 1",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        throw new Error("GitLab request failed 403: forbidden");
      }),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    const updated = await store.getTask(task.id);
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportFailure).toHaveBeenCalledTimes(1);
    expect(updated?.reportStatus).toBe("FAILED_FINAL");
    expect(updated?.reportAttempts).toBe(1);
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toContain("GitLab request failed 403");
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("no-ops stale and not-yet-due report retry jobs without runner execution", async () => {
    const cases = [
      {
        name: "already reported",
        reportStatus: "REPORTED",
        reportAttempts: 1,
        nextReportAt: new Date(0).toISOString(),
        lastReportError: "previous retryable report failure",
      },
      {
        name: "terminal report failure",
        reportStatus: "FAILED_FINAL",
        reportAttempts: 3,
        nextReportAt: new Date(0).toISOString(),
        lastReportError: "terminal report failure",
      },
      {
        name: "maxed retry attempts",
        reportStatus: "RETRY_SCHEDULED",
        reportAttempts: 3,
        nextReportAt: new Date(0).toISOString(),
        lastReportError: "retry attempts exhausted",
      },
      {
        name: "not due yet",
        reportStatus: "RETRY_SCHEDULED",
        reportAttempts: 1,
        nextReportAt: new Date(120_000).toISOString(),
        lastReportError: "retry is waiting",
      },
    ] as const;

    for (const retryCase of cases) {
      const store = new InMemoryStore();
      const task = await store.createTask(createStatusInput());
      await store.updateTask(task.id, {
        status: "COMPLETED",
        completedAt: new Date(0).toISOString(),
        reportStatus: retryCase.reportStatus,
        reportAttempts: retryCase.reportAttempts,
        nextReportAt: retryCase.nextReportAt,
        lastReportError: retryCase.lastReportError,
      });
      const runner = {
        executePrompt: vi.fn(async () => {
          throw new Error(`runner should not run for ${retryCase.name}`);
        }),
      } as unknown as DockerAgentRunner;
      const reporter = {
        reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
        reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
      } as unknown as GitLabReporter;
      const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
      const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

      await worker.processReportRetry(task.id, new Date(60_000));

      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      const updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe(retryCase.reportStatus);
      expect(updated?.reportAttempts).toBe(retryCase.reportAttempts);
      expect(updated?.nextReportAt).toBe(retryCase.nextReportAt);
      expect(updated?.lastReportError).toBe(retryCase.lastReportError);
      expect(enqueueReportRetry).not.toHaveBeenCalled();
    }
  });

  it("terminalizes report retry state for non-reportable task statuses", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "CANCELLED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "stale retry state",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(enqueueReportRetry).not.toHaveBeenCalled();
    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("FAILED_FINAL");
    expect(updated?.nextReportAt).toBeUndefined();
    expect(updated?.lastReportError).toContain("non-reportable task status CANCELLED");
  });

    it("re-enqueues early redelivered report retry jobs while a claim lease is active", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
        reportStatus: "SENDING",
      reportAttempts: 1,
      nextReportAt: new Date(120_000).toISOString(),
      lastReportError: "report send in progress",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processReportRetry(task.id, new Date(60_000));

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    expect((await store.getTask(task.id))?.reportStatus).toBe("SENDING");
  });

  it("arms a claim watchdog before report retry writeback can be stranded", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });
    const updateTaskIfReportState = store.updateTaskIfReportState.bind(store);
    const updateSpy = vi.spyOn(store, "updateTaskIfReportState").mockImplementation(async (input) => {
      if (input.patch.reportStatus === "REPORTED") {
        throw new Error("store unavailable");
      }
      return updateTaskIfReportState(input);
    });

    try {
      await expect(worker.processReportRetry(task.id, new Date(60_000))).rejects.toThrow("store unavailable");
      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
      const updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe("SENDING");
      expect(updated?.reportAttempts).toBe(1);
      expect(updated?.nextReportAt).toBe(new Date(120_000).toISOString());
      expect(updated?.lastReportError).toBe("report send in progress");
    } finally {
      updateSpy.mockRestore();
    }
  });

  it("times out active report retry writeback before the claim watchdog can duplicate it", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "GitLab request failed 503: unavailable",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(() => new Promise<ReviewReportOutcome | undefined>(() => undefined)),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    try {
      const retry = worker.processReportRetry(task.id, new Date(60_000));
      await vi.advanceTimersByTimeAsync(45_000);
      await retry;

      expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
      expect(enqueueReportRetry).toHaveBeenNthCalledWith(1, task.id, 60_000);
      expect(enqueueReportRetry).toHaveBeenNthCalledWith(2, task.id, 5 * 60_000);
      const updated = await store.getTask(task.id);
      expect(updated?.reportStatus).toBe("RETRY_SCHEDULED");
      expect(updated?.reportAttempts).toBe(1);
      expect(updated?.nextReportAt).toBe(new Date(360_000).toISOString());
      expect(updated?.lastReportError).toContain("timed out");

      await worker.processReportRetry(task.id, new Date(120_000));
      expect(reporter.reportSuccess).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-checks merge request report eligibility after claiming an initial report send", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_UPDATED_REVIEW",
      command: undefined,
      payload: { object_kind: "merge_request" },
      mergeRequest: {
        iid: 7,
        title: "Feature MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "old-sha",
    });
    const workspaceProvider = {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/mr-7", headSha: "old-sha" })),
      prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/group/project/issue-1", headSha: "issue-sha" })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    };
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
      executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
      executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const claimReportRetry = store.claimReportRetry.bind(store);
    const claimSpy = vi.spyOn(store, "claimReportRetry").mockImplementation(async (...args) => {
      const claimed = await claimReportRetry(...args);
      if (claimed?.mergeRequest) {
        await store.upsertMergeRequestLifecycle({
          projectId: claimed.project.id,
          mergeRequestIid: claimed.mergeRequest.iid,
          generation: (claimed.reportableGeneration ?? claimed.generation ?? 1) + 1,
          generationStartedAt: new Date(1).toISOString(),
          containerId: claimed.containerId ?? "",
          workspacePath: claimed.workspacePath ?? "",
          headSha: "new-sha",
          status: "OPEN",
        });
      }
      return claimed;
    });
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      workspaceProvider: workspaceProvider as WorkerPreparationDependencies["workspaceProvider"],
      enqueueReportRetry,
    });

    try {
      await worker.processTask(task.id);

      const updated = await store.getTask(task.id);
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect(updated?.status).toBe("COMPLETED");
      expect(updated?.reportStatus).toBe("SUPPRESSED");
      expect(updated?.lastReportError).toContain("lifecycle generation changed");
      expect(enqueueReportRetry).not.toHaveBeenCalled();
    } finally {
      claimSpy.mockRestore();
    }
  });

  it("does not terminalize an active report send when duplicate watchdog re-enqueue fails", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "SENDING",
      reportAttempts: 0,
      nextReportAt: new Date(120_000).toISOString(),
      lastReportError: "report send in progress",
    });
    const runner = {
      executePrompt: vi.fn(async () => {
        throw new Error("runner should not run for report retry jobs");
      }),
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, {
      enqueueReportRetry: vi.fn(async () => {
        throw new Error("queue unavailable");
      }),
    });

    await worker.processReportRetry(task.id, new Date(60_000));

    const updated = await store.getTask(task.id);
    expect(updated?.reportStatus).toBe("SENDING");
    expect(updated?.nextReportAt).toBe(new Date(120_000).toISOString());
    expect(updated?.lastReportError).toBe("report send in progress");
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it("records terminal report failure without scheduling retry for non-retryable writeback errors", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, _events: RunnerEvents) {
        return 0;
      },
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => {
        throw new Error("GitLab request failed 403: forbidden");
      }),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    if (updated) {
      assertReportFields(updated);
    }
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.reportStatus).toBe("FAILED_FINAL");
    expect(updated?.reportAttempts).toBe(0);
    expect(updated?.lastReportError).toContain("GitLab request failed 403");
    expect(enqueueReportRetry).toHaveBeenCalledTimes(1);
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("records retry state when failure report writeback is retryable", async () => {
    const now = new Date("2026-05-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, _events: RunnerEvents) {
        return 1;
      },
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        throw new Error("GitLab request failed 503: unavailable");
      }),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    try {
      await worker.processTask(task.id);

      const updated = await store.getTask(task.id);
      expect(updated?.status).toBe("FAILED");
      expect(updated?.reportStatus).toBe("RETRY_SCHEDULED");
      expect(updated?.reportAttempts).toBe(0);
      expect(updated?.nextReportAt).toBe(new Date(now.getTime() + 60_000).toISOString());
      expect(updated?.lastReportError).toContain("GitLab request failed 503");
      expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records terminal state when failure report writeback is non-retryable", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      async executePrompt(_options: unknown, _events: RunnerEvents) {
        return 1;
      },
    } as unknown as DockerAgentRunner;
    const reporter = {
      reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => {
        throw new Error("GitLab request failed 403: forbidden");
      }),
    } as unknown as GitLabReporter;
    const enqueueReportRetry = vi.fn(async (_taskId: string, _delayMs: number) => undefined);
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter, { enqueueReportRetry });

    await worker.processTask(task.id);

    const updated = await store.getTask(task.id);
    expect(updated?.status).toBe("FAILED");
    expect(updated?.reportStatus).toBe("FAILED_FINAL");
    expect(updated?.reportAttempts).toBe(0);
    expect(updated?.lastReportError).toContain("GitLab request failed 403");
    expect(enqueueReportRetry).toHaveBeenCalledTimes(1);
    expect(enqueueReportRetry).toHaveBeenCalledWith(task.id, 60_000);
  });

  it("logs the injected model and effort as three fields, naming the layer only when it won", async () => {
    // #82 P1b-3. providerAuthDir holds models.json; the run preference rows
    // live in the store, and only `enforce` lets them reach the CLI.
    const providerAuthDir = await mkdtemp(path.join(tmpdir(), "ci-agent-worker-model-"));
    try {
      resetMirrorDegradedForTests();
      const store = new InMemoryStore();
      await store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, {
        perAgent: { codex: { model: "row-model", effort: "high" } },
      });
      const task = await store.createTask(createStatusInput());
      const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(
        store,
        ownCredentialSetup({ ...createConfig(), providerAuthDir }),
        runner,
      );

      await worker.processTask(task.id);

      const line = (await store.getLogs(task.id)).map((log) => log.message)
        .find((message) => message.startsWith("Using model for"));
      expect(line).toBe("Using model for codex: agent=codex model=row-model（model 来自 项目 123） effort=high（effort 来自 项目 123）");
    } finally {
      await rm(providerAuthDir, { recursive: true, force: true });
    }
  });

  it("stamps the winning preference layer on the task", async () => {
    // #82 P1b-6: the task detail view reads this record.
    const providerAuthDir = await mkdtemp(path.join(tmpdir(), "ci-agent-worker-pref-"));
    try {
      resetMirrorDegradedForTests();
      const store = new InMemoryStore();
      await store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, {
        perAgent: { codex: { model: "row-model" } },
      });
      const task = await store.createTask(createStatusInput());
      const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(
        store,
        ownCredentialSetup({ ...createConfig(), providerAuthDir }),
        runner,
      );

      await worker.processTask(task.id);

      const stamped = await store.getTask(task.id);
      expect(providerResolvedFromTask({ payload: stamped?.payload })?.preference)
        .toEqual({ model: { value: "row-model", source: "project", ref: "123" } });
    } finally {
      await rm(providerAuthDir, { recursive: true, force: true });
    }
  });

  it("stamps no preference layer when the resolution degraded", async () => {
    resetMirrorDegradedForTests();
    const store = new InMemoryStore();
    vi.spyOn(store, "listRunPreferences").mockRejectedValue(new Error("db unreachable"));
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const worker = await createEnforceWorker(store, ownCredentialSetup({ ...createConfig() }), runner);

    await worker.processTask(task.id);
    warn.mockRestore();

    const stamped = await store.getTask(task.id);
    expect(providerResolvedFromTask({ payload: stamped?.payload })?.preference).toBeUndefined();
    // The existing degradation trace must stay: it is the only signal an
    // operator gets that the rows were not read at all.
    expect((await store.getLogs(task.id)).map((log) => log.message))
      .toContain("运行偏好解析失败，本次按系统默认模型启动");
  });

  it("logs no model line when nothing is pinned", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner);

    await worker.processTask(task.id);

    const messages = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
    expect(messages).not.toContain("Using model for");
  });

  it("resolves the preference scope from the task and records a failed resolution in the task log", async () => {
    // #82 P1b-3: without the fourth argument at the call site the chain would
    // be empty and both sessions would silently run a different model, with
    // every other assertion still green.
    resetMirrorDegradedForTests();
    const store = new InMemoryStore();
    const chains: RunPreferenceScope[][] = [];
    vi.spyOn(store, "listRunPreferences").mockImplementation(async (scopes) => {
      chains.push([...scopes]);
      throw new Error("db unreachable");
    });
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      { resolveCredentialAttribution: enforceCredentialAttribution() },
    );

    await worker.processTask(task.id);
    warn.mockRestore();

    expect(chains).toHaveLength(1);
    expect(chains[0]).toEqual(expect.arrayContaining([
      { scopeKind: "project", scopeRef: "123" },
      { scopeKind: "group", scopeRef: "group" },
    ]));
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages).toContain("运行偏好解析失败，本次按系统默认模型启动");
    expect((await store.getTask(task.id))?.status).not.toBe("FAILED");
  });

  it("does not claim a credential for a task it lost the stamp CAS on", async () => {
    // A cancellation racing the stamp means the run is not ours to describe.
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const realUpdate = store.updateTaskIfStatusAndRunOwner.bind(store);
    vi.spyOn(store, "updateTaskIfStatusAndRunOwner").mockImplementation(async (id, status, runOwner, patch) => {
      if (patch.payload) return undefined;
      return realUpdate(id, status, runOwner, patch);
    });
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      resolveCredentialAttribution: async () => ({
        credentialId: "cred_1",
        ownerUsername: "alice",
        label: "team-key",
        source: "system",
      }),
    });

    await worker.processTask(task.id);

    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n")).not.toContain("使用凭证");
    vi.restoreAllMocks();
  });

  it("blocks a non merge request task before it can claim a run", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const claimProcessTask = vi.spyOn(store, "claimProcessTask");
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async ({ task: current }) => blockedGateOutcome(current.id),
    });

    await worker.processTask(task.id);

    const blocked = await store.getTask(task.id);
    expect(blocked?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(blocked?.completedAt).toBeTruthy();
    expect(blocked?.errorMessage).toBe("未找到可用凭证：请项目 Maintainer 绑定 codex 凭证后重新触发");
    expect(claimProcessTask).not.toHaveBeenCalled();
    expect(runner.executePrompt).not.toHaveBeenCalled();
    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(logs.some((message) => message.includes("reason=no_binding"))).toBe(true);
    const audits = await store.listAuditEvents({ taskId: task.id });
    expect(audits.map((event) => event.action)).toEqual(["credential_denied"]);
    claimProcessTask.mockRestore();
  });

  it("supersedes a stale merge request review without ever consulting the credential gate", async () => {
    // The gate sits after supersede on purpose: a task that is about to be
    // silently superseded must not first post a denial note to every MR
    // participant, nor pollute the credential_denied audit stream that
    // operators watch before switching to enforce.
    const store = new InMemoryStore();
    const stale = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_UPDATED_REVIEW",
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "old-sha",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: stale.project.id,
      mergeRequestIid: 7,
      containerId: "ci-agent-mr-7",
      workspacePath: "/tmp/ci-agent-mr-7",
      headSha: "new-sha",
      activeTaskId: "other-task",
      activeHeadSha: "new-sha",
      status: "OPEN",
    });
    const credentialScopeGate = vi.fn(async () => blockedGateOutcome());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, { credentialScopeGate });

    await worker.processTask(stale.id);

    expect((await store.getTask(stale.id))?.status).toBe("SUPERSEDED");
    expect(credentialScopeGate).not.toHaveBeenCalled();
  });

  it("blocks a PENDING merge request task and releases the lifecycle for the next review", async () => {
    for (const trigger of ["MR_UPDATED_REVIEW", "MR_AUTO_FIX"] as const) {
      const store = new InMemoryStore();
      const task = await store.createTask({
        ...createStatusInput(),
        trigger,
        mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
        headSha: "abc123",
      });
      await store.upsertMergeRequestLifecycle({
        projectId: task.project.id,
        mergeRequestIid: 7,
        containerId: "ci-agent-mr-7",
        workspacePath: "/tmp/ci-agent-mr-7",
        headSha: "abc123",
        activeTaskId: task.id,
        activeHeadSha: "abc123",
        status: "OPEN",
      });
      const createMergeRequestNote = vi.fn(async () => ({ id: 1 }));
      const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
        credentialScopeGate: async ({ task: current }) => blockedGateOutcome(current.id),
        gitlabClient: { createMergeRequestNote } as never,
      });

      await worker.processTask(task.id);

      const blocked = await store.getTask(task.id);
      // Not PENDING (the old finalize path was a no-op here) and not CANCELLED
      // (that is only the intermediate state used to release the lifecycle).
      expect(blocked?.status, trigger).toBe("BLOCKED_CREDENTIAL_SCOPE");
      expect(blocked?.completedAt).toBeTruthy();
      expect(blocked?.errorMessage).toContain("未找到可用凭证");
      expect(createMergeRequestNote).toHaveBeenCalledTimes(1);
      expect((await store.listAuditEvents({ taskId: task.id })).map((event) => event.action))
        .toEqual(["credential_denied"]);
      expect((await store.getLogs(task.id)).some((log) => log.message.includes("reason=no_binding"))).toBe(true);
      const lifecycle = await store.getMergeRequestLifecycle(task.project.id, 7);
      expect(lifecycle?.activeTaskId, trigger).not.toBe(task.id);
    }
  });

  it("hands the merge request slot to the follow-up task after a denial", async () => {
    const store = new InMemoryStore();
    // A /review holds the slot (a queued automatic review with a newer head
    // already waiting would hand the slot over before the gate even runs).
    const active = await store.createTask({
      ...createStatusInput(),
      trigger: "SLASH_REVIEW",
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "abc123",
    });
    const followUp = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_UPDATED_REVIEW",
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "def456",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: active.project.id,
      mergeRequestIid: 7,
      containerId: "ci-agent-mr-7",
      workspacePath: "/tmp/ci-agent-mr-7",
      headSha: "abc123",
      activeTaskId: active.id,
      activeHeadSha: "abc123",
      pendingTaskId: followUp.id,
      pendingHeadSha: "def456",
      status: "OPEN",
    });
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async ({ task: current }) => blockedGateOutcome(current.id),
      enqueueTask,
    });

    await worker.processTask(active.id);

    expect((await store.getTask(active.id))?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(enqueueTask).toHaveBeenCalledWith(followUp.id);
    const lifecycle = await store.getMergeRequestLifecycle(active.project.id, 7);
    expect(lifecycle?.activeTaskId).toBe(followUp.id);
  });

  it("finishes the queued status note and writes no report fields on a denial", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    // The task must already carry a status note, otherwise
    // scheduleTerminalStatusNoteUpdate returns before touching reportStatus and
    // the assertions below hold no matter what the implementation writes.
    await store.updateTask(task.id, { statusNoteId: "note_1" });
    const enqueueReportRetry = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const reportSuppressedStatus = vi.fn(async () => undefined);
    const worker = await createEnforceWorker(
      store,
      createConfig(),
      runner,
      { reportSuppressedStatus } as unknown as GitLabReporter,
      { credentialScopeGate: async ({ task: current }) => blockedGateOutcome(current.id), enqueueReportRetry },
    );

    await worker.processTask(task.id);

    const blocked = await store.getTask(task.id);
    expect(blocked?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(reportSuppressedStatus).toHaveBeenCalledTimes(1);
    // A denial is "never allowed to start", not "ran and failed": a note left
    // in PENDING makes reconciliation post a second, different message on the
    // next restart.
    expect(blocked?.reportStatus).toBe("SUPPRESSED");
    expect(blocked?.reportDecisionAt).toBeUndefined();
    expect(enqueueReportRetry).not.toHaveBeenCalled();
    expect(blocked && needsTerminalStatusNoteRecovery(blocked)).toBe(false);
  });

  it("retries a gate that throws instead of launching, then blocks with the lookup-error message", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      trigger: "MR_UPDATED_REVIEW" as const,
      mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "abc123",
    });
    const enqueueTask = vi.fn(async () => undefined);
    const createMergeRequestNote = vi.fn(async () => ({ id: 1 }));
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async () => {
        throw new Error("credential store unavailable");
      },
      enqueueTask,
      gitlabClient: { createMergeRequestNote } as never,
    });

    for (let round = 0; round < CREDENTIAL_SCOPE_RETRY_LIMIT; round += 1) {
      await worker.processTask(task.id);
      const pending = await store.getTask(task.id);
      expect(pending?.status).toBe("PENDING");
      expect((pending?.payload as { credentialScopeRetryCount?: number }).credentialScopeRetryCount)
        .toBe(round + 1);
    }
    expect(enqueueTask).toHaveBeenCalledTimes(CREDENTIAL_SCOPE_RETRY_LIMIT);
    expect(enqueueTask).toHaveBeenCalledWith(task.id, { delayMs: CREDENTIAL_SCOPE_RETRY_MS });
    expect(runner.executePrompt).not.toHaveBeenCalled();
    const logs = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
    expect(logs).toContain("凭证门禁异常：reason=credential_lookup_error");
    expect(logs).toContain("error=credential store unavailable");
    expect(logs).not.toContain("launching anyway");

    await worker.processTask(task.id);

    const blocked = await store.getTask(task.id);
    expect(blocked?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(blocked?.errorMessage).toContain("凭证门禁 / 凭证注入查询异常");
    expect(blocked?.errorMessage).not.toContain("未找到可用凭证");
    expect(blocked?.errorMessage).not.toContain("credential store unavailable");
    expect(enqueueTask).toHaveBeenCalledTimes(CREDENTIAL_SCOPE_RETRY_LIMIT);
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(createMergeRequestNote).toHaveBeenCalledTimes(1);
    const body = (createMergeRequestNote.mock.calls[0] as unknown as [{ body: string }])[0].body;
    expect(body).toContain("凭证门禁 / 凭证注入查询异常");
    expect(body).not.toContain("credential store unavailable");
    const audits = await store.listAuditEvents({ taskId: task.id });
    expect(audits.filter((event) => event.action === "credential_denied")
      .map((event) => JSON.parse(event.result).reason))
      .toEqual(Array(CREDENTIAL_SCOPE_RETRY_LIMIT + 1).fill("credential_lookup_error"));
  });

  it("retries an admission-time credential injection lookup that throws, then blocks", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store);
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async () => ({
        kind: "allowed",
        halt: false,
        resolution: {
          ok: true,
          credentialId: "cred_1",
          bindingId: "binding_1",
          ownerGitlabUserId: 1,
          ownerUsername: "carol",
          label: "seed",
          method: "oauth",
          source: "project",
          layerRef: "123",
          exclusions: [],
        },
        attribution: { credentialId: "cred_1", ownerUsername: "carol", label: "seed", source: "project" },
      }),
      enqueueTask,
    });

    // Installed only once the worker is built: createEnforceWorker's own fixture
    // seeding (seedSystemCredentials → store.getCredential) is test setup, not a
    // worker path, and must not consume the injected outage. From here on every
    // getCredential the worker makes rejects.
    vi.spyOn(store, "getCredential").mockRejectedValue(new Error("db unreachable"));

    await worker.processTask(task.id);

    const pending = await store.getTask(task.id);
    expect(pending?.status).toBe("PENDING");
    expect((pending?.payload as { credentialScopeRetryCount?: number }).credentialScopeRetryCount).toBe(1);
    expect(enqueueTask).toHaveBeenCalledWith(task.id, { delayMs: CREDENTIAL_SCOPE_RETRY_MS });
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n"))
      .toContain("凭证注入查询异常：reason=credential_lookup_error");

    for (let round = 1; round < CREDENTIAL_SCOPE_RETRY_LIMIT; round += 1) {
      await worker.processTask(task.id);
    }
    expect((await store.getTask(task.id))?.status).toBe("PENDING");
    await worker.processTask(task.id);

    const blocked = await store.getTask(task.id);
    expect(blocked?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(blocked?.errorMessage).toContain("凭证门禁 / 凭证注入查询异常");
    expect(blocked?.errorMessage).not.toContain("db unreachable");
    expect(enqueueTask).toHaveBeenCalledTimes(CREDENTIAL_SCOPE_RETRY_LIMIT);
    expect(runner.executePrompt).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("keeps a concurrently appended payload key while bumping the retry count", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async ({ task: current, retryCount }) => {
        // Stands in for appendPendingMergeRequestAutoFixSource landing while the
        // gate is out doing its GitLab round trips.
        await store.updateTask(task.id, {
          payload: { ...(current.payload as Record<string, unknown>), autoFixSources: ["pipeline-2"] },
        });
        return retryGateOutcome(retryCount, current.id);
      },
      enqueueTask,
    });

    await worker.processTask(task.id);

    const payload = (await store.getTask(task.id))?.payload as Record<string, unknown>;
    expect(payload.credentialScopeRetryCount).toBe(1);
    expect(payload.autoFixSources).toEqual(["pipeline-2"]);
  });

  it("writes nothing at all when the blocking CAS is lost", async () => {
    for (const withMergeRequest of [false, true]) {
      const store = new InMemoryStore();
      const task = await store.createTask({
        ...createStatusInput(),
        ...(withMergeRequest
          ? {
            trigger: "MR_UPDATED_REVIEW" as const,
            mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
            headSha: "abc123",
          }
          : {}),
      });
      const createMergeRequestNote = vi.fn(async () => ({ id: 1 }));
      const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
        credentialScopeGate: async () => {
          // Someone else finishes the task between the read and the write.
          await store.updateTask(task.id, { status: "CANCELLED", completedAt: new Date().toISOString() });
          return blockedGateOutcome(task.id);
        },
        gitlabClient: { createMergeRequestNote } as never,
      });

      await worker.processTask(task.id);

      expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
      expect(createMergeRequestNote).not.toHaveBeenCalled();
      expect(await store.listAuditEvents({ taskId: task.id })).toHaveLength(0);
      expect((await store.getLogs(task.id)).some((log) => log.message.includes("reason="))).toBe(false);
    }
  });

  it("posts the denial guidance on the merge request or the issue", async () => {
    const cases = [
      {
        overrides: {
          trigger: "MR_UPDATED_REVIEW" as const,
          mergeRequest: { iid: 7, title: "Feature MR", sourceBranch: "feature", targetBranch: "main" },
          headSha: "abc123",
        },
        method: "createMergeRequestNote" as const,
      },
      {
        overrides: {
          trigger: "ISSUE_ASSIGNED_PLAN" as const,
          issue: { iid: 3, title: "Issue", webUrl: "https://gitlab.example/issues/3" },
        },
        method: "createIssueNote" as const,
      },
    ];
    for (const testCase of cases) {
      const store = new InMemoryStore();
      const task = await store.createTask({ ...createStatusInput(), ...testCase.overrides });
      const note = vi.fn(async () => ({ id: 1 }));
      const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
      const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
        credentialScopeGate: async ({ task: current }) => blockedGateOutcome(current.id),
        gitlabClient: { [testCase.method]: note } as never,
      });

      await worker.processTask(task.id);

      expect(note).toHaveBeenCalledTimes(1);
      expect((note.mock.calls[0] as unknown as [{ body: string }])[0].body).toBe(blockedGateOutcome().comment);
    }
  });

  it("blocks a console-created task with neither merge request nor issue and calls no GitLab client", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const gitlabClient = {
      createMergeRequestNote: vi.fn(async () => ({ id: 1 })),
      createIssueNote: vi.fn(async () => ({ id: 1 })),
    };
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async ({ task: current }) => blockedGateOutcome(current.id),
      gitlabClient: gitlabClient as never,
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect((await store.listAuditEvents({ taskId: task.id })).map((event) => event.action).filter((action) => action.startsWith("credential_")))
      .toEqual(["credential_denied"]);
    expect(gitlabClient.createMergeRequestNote).not.toHaveBeenCalled();
    expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("names the failing gate in the note failure log", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createStatusInput(),
      issue: { iid: 3, title: "Issue", webUrl: "https://gitlab.example/issues/3" },
    });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async ({ task: current }) => blockedGateOutcome(current.id),
    });

    await worker.processTask(task.id);

    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(logs.some((message) => message.startsWith("Failed to post credential scope comment:"))).toBe(true);
    expect(logs.some((message) => message.includes("actor OAuth"))).toBe(false);
  });

  it("does not log a note client failure for credential-blocked tasks without MR or issue", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "PROFILE_HARVEST",
      project: { id: 1, pathWithNamespace: "group/project" },
      agent: "codex",
      payload: {},
    });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async ({ task: current }) => blockedGateOutcome(current.id),
    });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(logs.some((message) => message.startsWith("Failed to post credential scope comment:"))).toBe(false);
  });

  it("records credential_used once, at the stamp, matching the stamped credential", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig() }),
      runner,
      undefined,
      {
        credentialScopeGate: async () => ({ kind: "skipped", halt: false }),
        resolveCredentialAttribution: async () => ({
          credentialId: "cred_1",
          ownerUsername: "carol",
          label: "team-label",
          source: "project",
          method: "oauth",
        }),
      },
    );

    await worker.processTask(task.id);

    const audits = (await store.listAuditEvents({ taskId: task.id })).filter((event) => event.action.startsWith("credential_"));
    expect(audits.map((event) => event.action)).toEqual(["credential_used"]);
    const payload = (await store.getTask(task.id))?.payload as {
      providerResolved?: { credentialId?: string };
    };
    expect(audits[0].credentialId).toBe(payload.providerResolved?.credentialId);
    expect(JSON.parse(audits[0].result)).toEqual({
      source: "project",
      ownerUsername: "carol",
      agent: "codex",
      method: "oauth",
    });
  });

  it("records no credential_used for a task that never reached the stamp", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    // Another instance takes the run between the gate and the claim.
    await store.claimProcessTask({
      taskId: task.id,
      runOwner: "other-worker",
      claimUntil: new Date(Date.now() + 60_000).toISOString(),
      workerPhase: "PREPARING",
      now: new Date().toISOString(),
    });
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig() }),
      runner,
      undefined,
      {
        resolveCredentialAttribution: async () => ({
          credentialId: "cred_1",
          ownerUsername: "carol",
          label: "team-label",
          source: "project",
          method: "oauth",
        }),
      },
    );

    await worker.processTask(task.id);

    expect(await store.listAuditEvents({ taskId: task.id })).toHaveLength(0);
  });

  it("still launches when the credential_used audit write fails", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit table down"));
    const worker = await createEnforceWorker(
      store,
      ownCredentialSetup({ ...createConfig(), credentialsRootHost: "/host/credentials" }),
      runner,
      undefined,
      { resolveCredentialAttribution: enforceCredentialAttribution() },
    );

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect((await store.getLogs(task.id)).some((log) =>
      log.message.startsWith("Failed to record credential audit:")
    )).toBe(true);
    vi.restoreAllMocks();
  });

  it("bumps the retry count and re-enqueues an unavailable access check", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async ({ task: current, retryCount }) => retryGateOutcome(retryCount, current.id),
      enqueueTask,
    });

    await worker.processTask(task.id);

    const pending = await store.getTask(task.id);
    expect(pending?.status).toBe("PENDING");
    expect((pending?.payload as { credentialScopeRetryCount?: number }).credentialScopeRetryCount).toBe(1);
    // The original payload keys survive: this is a spread, not a replace.
    expect((pending?.payload as { object_kind?: string }).object_kind).toBe("note");
    expect(enqueueTask).toHaveBeenCalledWith(task.id, { delayMs: 30_000 });
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("converges on blocked after the retry budget is spent", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    // The real gate, so the count that decides retry-vs-block is the one the
    // worker read back off the payload rather than one the test handed over.
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: ({ task: current, retryCount }) =>
        runCredentialScopeGate({
          task: current,
          publicBaseUrl: "http://localhost:8787",
          actorless: false,
          retryCount,
          resolve: async () => ({
            ok: false,
            reason: "access_check_unavailable",
            retryable: true,
            exclusions: [],
          }),
        }),
      enqueueTask,
    });

    for (let round = 0; round < CREDENTIAL_SCOPE_RETRY_LIMIT; round += 1) {
      await worker.processTask(task.id);
      const pending = await store.getTask(task.id);
      expect(pending?.status).toBe("PENDING");
      expect((pending?.payload as { credentialScopeRetryCount?: number }).credentialScopeRetryCount)
        .toBe(round + 1);
    }
    expect(enqueueTask).toHaveBeenCalledTimes(CREDENTIAL_SCOPE_RETRY_LIMIT);

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(enqueueTask).toHaveBeenCalledTimes(CREDENTIAL_SCOPE_RETRY_LIMIT);
  });

  /**
   * P3-4：路由阶段的拒绝比解析阶段的多一个 `via` 键、reason 也在
   * CredentialDeniedReason 之外，所以收尾机制「能不能消费它」必须端到端测一次，
   * 而不是只测闸门内部的纯函数。
   */
  it("路由探测失败时走与解析层同一条 denied 收尾，且备注不含子原因", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: ({ task: current, retryCount }) =>
        runCredentialScopeGate({
          task: current,
          publicBaseUrl: "http://localhost:8787",
          actorless: false,
          retryCount,
          resolve: async () => ({
            ok: true,
            credentialId: "cred_1",
            bindingId: "bind_1",
            ownerGitlabUserId: 7,
            ownerUsername: "carol",
            label: "seed",
            source: "system",
            method: "copilot",
            exclusions: [],
          }),
          copilotRoute: async () => ({ ok: false, reason: "copilot_token_invalid" }),
        }),
    });

    await worker.processTask(task.id);

    const blocked = await store.getTask(task.id);
    expect(blocked?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(blocked?.errorMessage).toBe("未找到可用凭证：请项目 Maintainer 绑定 codex 凭证后重新触发");
    expect(blocked?.errorMessage).not.toContain("copilot_token_invalid");
    expect(runner.executePrompt).not.toHaveBeenCalled();
    const audits = await store.listAuditEvents({ taskId: task.id });
    expect(audits.map((event) => event.action)).toEqual(["credential_denied"]);
    expect(JSON.parse(audits[0]!.result!) as Record<string, unknown>)
      .toMatchObject({ reason: "copilot_token_invalid", retryable: false, via: "copilot_route" });
    expect(audits[0]!.credentialId).toBe("cred_1");
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages.some((message) => message.includes("reason=copilot_token_invalid"))).toBe(true);
    // 「不可达」与「已吊销」是既有安全区分；这条是后者，措辞才允许提失效。
    expect(messages.some((message) => message.includes("Copilot 路由不可用"))).toBe(true);
  });

  it("copilot_unreachable 回 PENDING 并被重入队，文案不表述为失效/吊销", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: ({ task: current, retryCount }) =>
        runCredentialScopeGate({
          task: current,
          publicBaseUrl: "http://localhost:8787",
          actorless: false,
          retryCount,
          resolve: async () => ({
            ok: true,
            credentialId: "cred_1",
            bindingId: "bind_1",
            ownerGitlabUserId: 7,
            ownerUsername: "carol",
            label: "seed",
            source: "system",
            method: "copilot",
            exclusions: [],
          }),
          copilotRoute: async () => ({ ok: false, reason: "copilot_unreachable" }),
        }),
      enqueueTask,
    });

    await worker.processTask(task.id);

    const pending = await store.getTask(task.id);
    expect(pending?.status).toBe("PENDING");
    expect((pending?.payload as { credentialScopeRetryCount?: number }).credentialScopeRetryCount).toBe(1);
    expect(enqueueTask).toHaveBeenCalledWith(task.id, { delayMs: 30_000 });
    expect(runner.executePrompt).not.toHaveBeenCalled();
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages.some((message) => /失效|吊销/.test(message))).toBe(false);
  });

  it("does not re-enqueue when the retry count CAS is lost", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const enqueueTask = vi.fn(async () => undefined);
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async () => {
        await store.updateTask(task.id, { status: "CANCELLED", completedAt: new Date().toISOString() });
        return retryGateOutcome(0);
      },
      enqueueTask,
    });

    await worker.processTask(task.id);

    expect(enqueueTask).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
  });

  it("blocks instead of waiting forever when there is no way to re-enqueue", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const createMergeRequestNote = vi.fn(async () => ({ id: 1 }));
    const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
      credentialScopeGate: async ({ task: current, retryCount }) => retryGateOutcome(retryCount, current.id),
      gitlabClient: { createMergeRequestNote } as never,
    });

    await worker.processTask(task.id);

    const blocked = await store.getTask(task.id);
    expect(blocked?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(blocked?.errorMessage).toContain("未找到可用凭证");
    expect((await store.listAuditEvents({ taskId: task.id })).map((event) => event.action))
      .toEqual(["credential_denied"]);
  });

});

/**
 * Gate outcomes built by hand: these worker tests are about the side effects
 * each `kind` triggers, and runCredentialScopeGate's own three-state matrix is
 * covered in tests/credential-gate.test.ts.
 */
function deniedAudit(taskId: string): CredentialAuditRecord {
  return {
    action: "credential_denied",
    source: "system",
    projectId: 123,
    taskId,
    result: JSON.stringify({ reason: "no_binding", retryable: false }),
  };
}

function blockedGateOutcome(taskId = "task"): Extract<CredentialScopeGateOutcome, { kind: "blocked" }> {
  return {
    kind: "blocked",
    halt: true,
    reason: "no_binding",
    audit: deniedAudit(taskId),
    logLine: "凭证解析被拒：reason=no_binding agent=codex projectId=123",
    errorMessage: "未找到可用凭证：请项目 Maintainer 绑定 codex 凭证后重新触发",
    comment: "### CI Agent 未找到可用凭证",
  };
}

function retryGateOutcome(
  retryCount: number,
  taskId = "task",
): Extract<CredentialScopeGateOutcome, { kind: "retry" }> {
  return {
    kind: "retry",
    halt: true,
    reason: "access_check_unavailable",
    delayMs: 30_000,
    nextRetryCount: retryCount + 1,
    audit: deniedAudit(taskId),
    logLine: "凭证解析被拒：reason=access_check_unavailable agent=codex projectId=123",
  };
}

/**
 * enforce 下 worker 会按盖印的 credentialId 解析注入，解析不到就 fail-closed。
 * 任何断言「enforce 能正常起容器」的用例都需要这对凭证行 + 归属解析器。
 */
/**
 * #82 P2-5: credential tokens into the task redactor, and the post-run sweep.
 *
 * Every case here must be built with a resolved injection; otherwise the
 * token source set may be empty and the case passes without exercising the
 * feature.
 */
describe("credential token redaction", () => {
  const CODEX_TOKEN = "codex-access-token-value-1";
  // 32+ chars: below that, readCredentialTokenFields' claude heuristic ignores
  // the leaf (a shorter value is more likely a scope name than a token), and a
  // fixture that ignored the gate would test nothing.
  const CLAUDE_TOKEN = "claude-oauth-token-value-0123456789";
  const OPENCODE_TOKEN = "opencode-key-token-value-1";

  async function seedCredentialDir(
    agent: "codex" | "claude" | "opencode",
    token: string,
  ): Promise<{ credentialsRoot: string; write: (value: string) => Promise<void> }> {
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "p2-5-creds-"));
    const dir = path.join(credentialsRoot, "cred_1");
    const write = async (value: string) => {
      if (agent === "codex") {
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: value } }));
      } else if (agent === "claude") {
        await mkdir(dir, { recursive: true });
        await writeFile(
          path.join(dir, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: value } }),
        );
      } else {
        await mkdir(path.join(dir, "data"), { recursive: true });
        await writeFile(
          path.join(dir, "data", "auth.json"),
          JSON.stringify({ anthropic: { type: "api", key: value } }),
        );
      }
    };
    await write(token);
    return { credentialsRoot, write };
  }

  function enforceConfig(credentialsRoot: string): AppConfig {
    return ownCredentialSetup({
      ...createConfig(),
      credentialsRoot,
      credentialsRootHost: "/host/credentials",
      codexHome: "/run/secrets/codex-home",
      claudeConfigDir: "/run/secrets/claude",
      opencodeConfigDir: "/run/secrets/opencode",
    });
  }

  it.each([
    ["codex", CODEX_TOKEN],
    ["claude", CLAUDE_TOKEN],
    ["opencode", OPENCODE_TOKEN],
  ] as const)("keeps a %s credential token out of the stored logs", async (agent, token) => {
    const { credentialsRoot } = await seedCredentialDir(agent, token);
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createStatusInput(), agent });
    await seedEnforceCredential(store, { agent });
    if (agent === "opencode") {
      await store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, {
        perAgent: { opencode: { model: "anthropic/claude-sonnet-4-5" } },
      });
    }
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        events.onStdout(`agent printed ${token} to stdout\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    const messages = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
    expect(messages).not.toContain(token);
    expect(messages).toContain("[REDACTED]");
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  it("keeps a custom provider API key out of stored logs", async () => {
    const apiKey = "custom-provider-secret-key";
    const encryptionKey = Buffer.alloc(32, 9);
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createStatusInput(), agent: "claude" });
    await store.createCredential({
      id: "provider_1",
      method: "anthropic_messages",
      label: "provider",
      ownerGitlabUserId: 1,
      ownerUsername: "carol",
      encryptedMaterial: encryptCustomProviderSecret(
        { baseUrl: "https://provider.example/v1", apiKey },
        encryptionKey,
      ),
    });
    const runner = {
      executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        events.onStdout(`provider echoed ${apiKey}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, ownCredentialSetup({
      ...createConfig(),
      gitlabUserTokenEncryptionKey: encryptionKey.toString("base64"),
    }), runner, undefined, {
      resolveCredentialAttribution: async () => ({
        credentialId: "provider_1",
        ownerUsername: "carol",
        label: "provider",
        source: "project",
        method: "anthropic_messages",
        modelMapping: { model: "claude-sonnet-5" },
      }),
    });

    await worker.processTask(task.id);

    const messages = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
    expect(messages).not.toContain(apiKey);
    expect(messages).toContain("[REDACTED]");
  });

  /**
   * The GitLab note is built from the stored logs BEFORE the `finally` block
   * runs, so a sweep that only happened there would fix the database and leave
   * the refreshed token in a comment that is externally visible, keeps an edit
   * trail, and may already have been emailed out. OAuth access tokens expire
   * hourly, so any long run crosses a refresh.
   */
  it("keeps a token refreshed mid-run out of the GitLab success note", async () => {
    const refreshed = "codex-refreshed-token-value-9876";
    const { credentialsRoot, write } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        // What a `cat ~/.codex/auth.json` or a stack trace does after the CLI
        // has rotated the token: a value no redactor built at launch knows.
        await write(refreshed);
        events.onStdout(`refreshed to ${refreshed}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    // Snapshotted at call time: InMemoryStore redacts log rows IN PLACE, so
    // holding the array the reporter was handed would let the later `finally`
    // sweep retroactively "fix" it and the assertion would pass either way.
    // GitLab has no such undo, which is the whole point.
    let notedAtReport = "";
    const reportSuccess = vi.fn<GitLabReporter["reportSuccess"]>(async (_task, logs) => {
      notedAtReport = (logs as AgentLog[]).map((log) => log.message).join("\n");
      return undefined;
    });
    const reporter = {
      reportSuccess,
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, reporter, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    expect(reportSuccess).toHaveBeenCalledTimes(1);
    // Not vacuous: the line carrying the token really did reach the reporter.
    expect(notedAtReport).toContain("refreshed to");
    expect(notedAtReport).not.toContain(refreshed);
    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n")).not.toContain(refreshed);
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  /** Same hole on the failing path: the failure note quotes runner output. */
  it("keeps a token refreshed mid-run out of errorMessage", async () => {
    const refreshed = "codex-refreshed-token-value-5555";
    const { credentialsRoot, write } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => {
        await write(refreshed);
        throw new Error(`docker run failed with ${refreshed}`);
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    const failed = await store.getTask(task.id);
    expect(failed?.status).toBe("FAILED");
    expect(failed?.errorMessage).toContain("docker run failed");
    expect(failed?.errorMessage).not.toContain(refreshed);
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  it("redacts prompt block text while leaving contentHash on the original", async () => {
    const { credentialsRoot } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });
    // Written BEFORE the run so the worker's own write path is what has to
    // clean it: the run rewrites the task's blocks, and asserting on a block
    // planted afterwards would only re-test the store method.
    await store.setPromptBlocks(task.id, [
      { ordinal: 0, blockId: "manual", contentHash: "hash-original", content: `leaked ${CODEX_TOKEN}` },
    ]);

    await worker.processTask(task.id);

    const blocks = await store.getPromptBlocks(task.id);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block.content).not.toContain(CODEX_TOKEN);
    }
    // Every hash still equals the one recorded with the composition, i.e. it
    // covers the prompt AS SENT to the runner rather than the redacted copy
    // kept for reading. Comparing against the composition rather than merely
    // checking the field is non-empty is what makes that testable.
    const hashesByBlockId = new Map(
      ((await store.getTask(task.id))?.promptComposition?.blocks ?? []).map((block) => [block.id, block.hash]),
    );
    expect(hashesByBlockId.size).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block.contentHash).toBe(hashesByBlockId.get(block.blockId));
    }

    // And a block the run never touched is still reached by the post-run sweep,
    // with its hash intact — it proves which prompt ran, not what is readable.
    await store.setPromptBlocks(task.id, [
      { ordinal: 0, blockId: "manual", contentHash: "hash-original", content: `leaked ${CODEX_TOKEN}` },
    ]);
    await store.redactStoredTaskText(task.id, {
      text: createTaskRedactor({ secrets: [CODEX_TOKEN], patterns: false }),
      snapshot: createTaskRedactor({ secrets: [CODEX_TOKEN], patterns: false }),
    });
    const swept = await store.getPromptBlocks(task.id);
    expect(swept[0]!.content).toBe("leaked [REDACTED]");
    expect(swept[0]!.contentHash).toBe("hash-original");
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  /**
   * A token the container's CLI minted mid-run did not exist at any write, so
   * only the post-run sweep can reach it.
   */
  it("redacts a token that only appeared after the run started", async () => {
    const { credentialsRoot, write } = await seedCredentialDir("codex", CODEX_TOKEN);
    const REFRESHED = "codex-refreshed-token-val-2";
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        // The write-side redactor cannot know this value yet.
        await write(REFRESHED);
        events.onStdout(`refreshed to ${REFRESHED}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    const messages = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
    expect(messages).not.toContain(REFRESHED);
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  /**
   * The snapshot is written during preparation, BEFORE credentials are
   * resolved, so it carries none of the run's tokens. A sweep that only applied
   * the newly-appeared values would leave a token that existed at launch in the
   * snapshot forever — which is why the snapshot branch takes the full set.
   */
  it("sweeps a launch-time token out of a context snapshot the write side never saw", async () => {
    const { credentialsRoot } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    const redactStoredTaskText = vi.spyOn(store, "redactStoredTaskText");
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    // The token never changed, so the difference set is empty — yet the
    // snapshot redactor must still hold it.
    const redactors = redactStoredTaskText.mock.calls[0]![1];
    expect(redactors.text.rewrites).toBe(false);
    expect(redactors.snapshot.redact(`ctx ${CODEX_TOKEN}`)).toBe("ctx [REDACTED]");
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  it("still sweeps when the run failed", async () => {
    const { credentialsRoot } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    const redactStoredTaskText = vi.spyOn(store, "redactStoredTaskText");
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => {
        throw new Error("runner exploded");
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    expect(redactStoredTaskText).toHaveBeenCalledTimes(1);
    expect(redactStoredTaskText.mock.calls[0]![1].snapshot.rewrites).toBe(true);
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  /**
   * TASK_QUEUE_CONCURRENCY above 1 runs several processTask calls on one Worker
   * instance, and each has its own credential token set. The persist redactor
   * therefore lives on the run, not the instance: an instance-level cache keyed
   * by the secret set would miss on every alternating log line and rebuild the
   * whole regex chain per row — correct, but pointless. Both halves are checked
   * here, since the correctness half alone stays green either way.
   */
  it("keeps each concurrent task's redactor to itself without rebuilding per log line", async () => {
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "p2-5-concurrent-"));
    const tokens = { cred_1: "concurrent-token-alpha-001", cred_2: "concurrent-token-beta-0002" };
    for (const [dir, token] of Object.entries(tokens)) {
      await mkdir(path.join(credentialsRoot, dir), { recursive: true });
      await writeFile(
        path.join(credentialsRoot, dir, "auth.json"),
        JSON.stringify({ tokens: { access_token: token } }),
      );
    }
    const store = new InMemoryStore();
    await seedEnforceCredential(store, { agent: "codex", id: "cred_1" });
    await seedEnforceCredential(store, { agent: "codex", id: "cred_2" });
    const first = await store.createTask(createStatusInput());
    const second = await store.createTask(createStatusInput());
    const credentialByTask = new Map([[first.id, "cred_1"], [second.id, "cred_2"]]);

    const LINES = 40;
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (options: { taskId: string }, events: RunnerEvents) => {
        const token = tokens[credentialByTask.get(options.taskId) as keyof typeof tokens];
        for (let index = 0; index < LINES; index += 1) {
          events.onStdout(`line ${index} ${token}\n`);
          // Yield between lines so the two runs genuinely interleave rather
          // than each finishing before the other starts.
          await Promise.resolve();
        }
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: async (task: { id: string }) => ({
        credentialId: credentialByTask.get(task.id)!,
        ownerUsername: "carol",
        label: "seed",
        source: "project" as const,
        method: "oauth" as const,
      }),
    } as unknown as WorkerPreparationDependencies);
    const buildRedactor = vi.spyOn(
      worker as unknown as { persistRedactorFor: (extras: Array<string | undefined>) => unknown },
      "persistRedactorFor",
    );

    await Promise.all([worker.processTask(first.id), worker.processTask(second.id)]);

    for (const [taskId, dir] of credentialByTask) {
      const messages = (await store.getLogs(taskId)).map((log) => log.message).join("\n");
      const own = tokens[dir as keyof typeof tokens];
      const other = dir === "cred_1" ? tokens.cred_2 : tokens.cred_1;
      expect(messages).toContain("[REDACTED]");
      expect(messages).not.toContain(own);
      // The other task's token was never in this task's output to begin with;
      // asserted so a "redact everything everywhere" shortcut is still visible
      // as a behaviour change rather than passing silently.
      expect(messages).not.toContain(other);
    }
    // A per-line rebuild would be ~2 * LINES calls. The run rebuilds a handful
    // of times (actor token, credential tokens, snapshot writes) regardless of
    // how much the agent printed.
    expect(buildRedactor.mock.calls.length).toBeLessThan(LINES);
    buildRedactor.mockRestore();
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  /**
   * The pattern fallback DOES reach GitLab, and that is deliberate.
   *
   * A successful run's status note is built from the AgentLog rows read back at
   * the end of the run, and those were written through the persist redactor. So
   * pattern-shaped agent output shows up in the note as `[REDACTED]`. Locked
   * positively here because it looks like a bug from the note's side — without
   * this case, someone "fixing" it would silently open the hole back up and
   * every other test would stay green.
   */
  it("lets the pattern fallback reach the GitLab success note through the log digest", async () => {
    const jwtLike = `eyJhbGciOiJIUzI1NiJ9.${"e".repeat(30)}.${"f".repeat(30)}`;
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        events.onStdout(`token in output: ${jwtLike}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const reportSuccess = vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined);
    const reporter = {
      reportSuccess,
      reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
    } as unknown as GitLabReporter;
    // Default config: the fallback is on unless SECRET_PATTERN_REDACTION_ENABLED
    // says otherwise, so this is what a stock deployment does.
    const worker = await createEnforceWorker(store, createConfig(), runner, reporter);

    await worker.processTask(task.id);

    expect(reportSuccess).toHaveBeenCalledTimes(1);
    const reportedLogs = (reportSuccess.mock.calls[0]?.[1] ?? []) as AgentLog[];
    // Not vacuous: the line really did make it into the reported logs.
    expect(reportedLogs.some((log) => log.message.includes("token in output"))).toBe(true);
    const body = formatGitLabTaskNote({
      task: (await store.getTask(task.id))!,
      status: "COMPLETED",
      title: "CI Agent 任务已完成",
      logs: reportedLogs,
      taskUrl: "https://ci.example/tasks/1",
    });
    expect(body).not.toContain(jwtLike);
    expect(body).toContain("[REDACTED]");
  });

  /**
   * The reverse lock for the pattern fallback: errorMessage becomes an
   * externally visible GitLab status note, so a pattern firing on something
   * that was not a secret would rewrite a note we cannot take back.
   */
  it("never lets the pattern fallback touch errorMessage", async () => {
    const jwtLike = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(30)}.${"b".repeat(30)}`;
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => {
        throw new Error(`upstream rejected ${jwtLike}`);
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner);

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.errorMessage).toContain(jwtLike);
  });

  /**
   * The other half of the same rule. errorMessage travels to a GitLab status
   * note, so the pattern fallback must stay out of it — but a credential token
   * is a known VALUE, and value redaction rewrites nothing that was not the
   * secret itself. Leaving it out sent the owner's access token to every
   * member who can see the MR.
   */
  it("keeps a credential token out of errorMessage while leaving pattern-shaped text alone", async () => {
    const { credentialsRoot } = await seedCredentialDir("codex", CODEX_TOKEN);
    const jwtLike = `eyJhbGciOiJIUzI1NiJ9.${"c".repeat(30)}.${"d".repeat(30)}`;
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => {
        throw new Error(`glab failed with ${CODEX_TOKEN} and ${jwtLike}`);
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    const errorMessage = (await store.getTask(task.id))?.errorMessage ?? "";
    expect(errorMessage).not.toContain(CODEX_TOKEN);
    expect(errorMessage).toContain("[REDACTED]");
    expect(errorMessage).toContain(jwtLike);
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  it("redacts the credential token read during execution from the failure log and releases the lease when the run throws", async () => {
    // consolidation-plan-2026-11 H3b2: the execution (Worker.executeRun) writes the credential secrets and the preparation the
    // lease into the run state; the runner then throws, and the failure path and `finally` must use what those wrote.
    const { credentialsRoot } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await store.updateTask(task.id, { workspacePath: "/tmp/ci-agent/h3b2-execute-throw" });
    await seedEnforceCredential(store, { agent: "codex" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => {
        throw new Error(`runner died holding ${CODEX_TOKEN}`);
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    expect(runner.executePrompt).toHaveBeenCalledTimes(1);
    const failureLogs = (await store.getLogs(task.id)).map((log) => log.message).filter((message) => message.includes("runner died holding"));
    expect(failureLogs.length).toBeGreaterThan(0);
    for (const message of failureLogs) {
      expect(message).not.toContain(CODEX_TOKEN);
      expect(message).toContain("[REDACTED]");
    }
    const release = tryAcquireWorkspaceLease("/tmp/ci-agent/h3b2-execute-throw");
    expect(release).toBeTypeOf("function");
    release?.();
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  /**
   * The non-zero-exit path builds its hint from the runner's own output rather
   * than from a thrown error, and it feeds the same errorMessage and status
   * note. It carries its own redactor call, so it needs its own lock.
   */
  it("keeps a credential token out of the failure hint taken from runner output", async () => {
    const { credentialsRoot } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        events.onStderr(`API Error: request failed with token ${CODEX_TOKEN}\n`);
        return 3;
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    const errorMessage = (await store.getTask(task.id))?.errorMessage ?? "";
    // The hint really was extracted — otherwise the assertion below is vacuous.
    expect(errorMessage).toContain("API Error: request failed with token");
    expect(errorMessage).not.toContain(CODEX_TOKEN);
  });

  it("leaves the task's outcome alone when the sweep itself fails", async () => {
    const { credentialsRoot } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    vi.spyOn(store, "redactStoredTaskText").mockRejectedValue(new Error("UPDATE failed"));
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    const completed = await store.getTask(task.id);
    expect(completed?.status).toBe("COMPLETED");
    expect(completed?.errorMessage).toBeUndefined();
    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n"))
      .toContain("Post-run credential redaction failed");
    vi.restoreAllMocks();
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  /**
   * A sweep that stopped at the row ceiling leaves plain-text tokens behind in
   * everything past it. Silently returning the same shape a complete sweep
   * returns would let an operator conclude the task was fully scrubbed.
   */
  it("records a system log when the sweep hit its log row ceiling", async () => {
    const { credentialsRoot, write } = await seedCredentialDir("codex", CODEX_TOKEN);
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    await seedEnforceCredential(store, { agent: "codex" });
    vi.spyOn(store, "redactStoredTaskText").mockResolvedValue({
      logs: 50_000,
      promptBlocks: 0,
      contextSnapshots: 0,
      logScanTruncated: true,
    });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => {
        await write("codex-refreshed-token-val-9");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, enforceConfig(credentialsRoot), runner, undefined, {
      resolveCredentialAttribution: enforceCredentialAttribution(),
    });

    await worker.processTask(task.id);

    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n"))
      .toContain("后置脱敏提前结束（日志扫描或重写达到上限）");
    vi.restoreAllMocks();
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  /**
   * The zero-downtime guarantee, stated as a test: on the shipped default the
   * feature reads no credential file and issues no UPDATE.
   */
  it("does not sweep at all under the default legacy configuration", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createStatusInput());
    const redactStoredTaskText = vi.spyOn(store, "redactStoredTaskText");
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, createConfig(), runner);

    await worker.processTask(task.id);

    expect(redactStoredTaskText).not.toHaveBeenCalled();
  });
});

async function seedEnforceCredential(
  store: InMemoryStore,
  options: { agent?: AgentName; id?: string; method?: "oauth" | "apikey" | "copilot"; addonLoginMethod?: "interactive" } = {},
): Promise<string> {
  const created = await store.createCredential({
    id: options.id ?? "cred_1",
    // copilot 凭证不带 agent（store 侧硬约束）。
    ...(options.method === "copilot" ? {} : { agent: options.agent ?? "codex" }),
    method: options.method ?? "oauth",
    addonLoginMethod: options.addonLoginMethod,
    label: "seed",
    ownerGitlabUserId: 1,
    ownerUsername: "carol",
    storageDir: options.id ?? "cred_1",
  });
  return created.id;
}

function enforceCredentialAttribution(credentialId = "cred_1") {
  return async () => ({
    credentialId,
    ownerUsername: "carol",
    label: "seed",
    source: "project" as const,
    method: "oauth" as const,
  });
}

/** copilot 凭证不带 agent，method 是路由在 enforce 下的唯一依据。 */
function copilotCredentialAttribution(credentialId = "cred_1") {
  return async () => ({
    credentialId,
    ownerUsername: "carol",
    label: "seed",
    source: "system" as const,
    method: "copilot" as const,
  });
}

function createStatusInput(): CreateTaskInput {
  return {
    trigger: "SESSION_ASK",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    agent: "codex",
    command: { kind: "ask", message: "status?" },
    payload: { object_kind: "note" },
  };
}

function agentMessage(text: string): string {
  return `${JSON.stringify({
    type: "item.completed",
    item: {
      type: "agent_message",
      text,
    },
  })}\n`;
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

async function eventually(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastError;
}
