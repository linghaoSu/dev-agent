import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

import type { createServerApp as createServerAppBase } from "../apps/server/src/app.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { exerciseCleanupOverlap } from "./helpers/cleanup-overlap.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { createAddonRunnerSupport } from "../apps/server/src/launch-runner-support.ts";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import { enforceGateDeps, ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";
import { isPinnedSubstrateReview, payloadWithSubstrateReview } from "../apps/server/src/runner-route.ts";
import { approvedMrWorkspacePath, WorkspaceProvider } from "../apps/server/src/workspace.ts";
import type { SubstrateReviewInput } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import type { MergeRequestAutoFixDecider } from "../apps/server/src/auto-fix-decider.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { SessionManager } from "../apps/server/src/session.ts";
import { createTaskLaunchGate, type LaunchIntent, type PreflightResult, type TaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import { cancelTaskIfActive } from "../apps/server/src/http/task-enqueue.ts";
import { issueTaskContext, rerunTask } from "../apps/server/src/http/task-rerun.ts";
import { formatNoResumableSessionOpenNote } from "../apps/server/src/http/slash-commands.ts";
import { DOCKER_LIVE_TURN_APPROVAL_KEY, DOCKER_SESSION_OPEN_HEAD_KEY } from "../apps/server/src/review-question/public-task.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { InteractiveExecutableUnavailableError, type DockerAgentRunner } from "../packages/runner/src/index.ts";
import { GitLabClient, GitLabRequestError } from "../packages/gitlab/src/index.ts";
import {
  DEFAULT_FIX_INSTRUCTION,
  DEFAULT_PLAN_REVISE_FEEDBACK,
  type AgentName,
  type GitLabWebhookPayload,
  type TriggerType,
} from "../packages/shared/src/index.ts";

const createServerApp = (dependencies: Parameters<typeof createServerAppBase>[0]) => {
  const gitlabClient: NonNullable<Parameters<typeof createServerAppBase>[0]["gitlabClient"]> =
    dependencies.gitlabClient ?? {
      getMergeRequest: vi.fn(async () => ({})),
    };
  gitlabClient.getProjectMemberAccessLevel ??= vi.fn(async () => 30);
  // Booted as an enforce deployment (enforce-app.ts): an unset mode becomes
  // enforce with seeded system credentials and the real launch gate, unless
  // the test passes its own gate.
  return createEnforceServerApp({
    ...dependencies,
    gitlabClient,
  });
};

describe("first unsigned native slash review", () => {
  it.each(["opencode", "codex"] as const)("requires live GitLab proof for the resolved Codex review with %s default", async defaultAgent => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const head = "a".repeat(40);
    const now = Date.now();
    const note = { id: 417, system: false, author: { id: 7, username: "alice" }, body: "/review",
      created_at: new Date(now - 1000).toISOString() };
    const getMergeRequestNote = vi.fn(async () => note);
    const app = await createServerApp({
      config: ownCredentialSetup({ ...createConfig(), defaultAgent }), store, queue, runner: {} as DockerAgentRunner,
      nativeReviewScope: task => task.project.id === 123 && task.agent === "codex",
      gitlabClient: {
        getMergeRequestNote,
        getMergeRequest: async () => ({ id: 987, iid: 45, project_id: 123, state: "opened", sha: head }),
        listMergeRequestDiffVersions: async () => [{ id: 5, merge_request_id: 987, head_commit_sha: head,
          base_commit_sha: "b".repeat(40), start_commit_sha: "b".repeat(40), state: "collected",
          created_at: new Date(now - 2000).toISOString() }],
      },
      launchGate: {
        preflight: async intent => ({ admit: true, payload: { providerPreResolved: {
          agent: intent.explicit.agent ?? "codex", resolvedAt: new Date(now).toISOString(),
        } } }),
        resolvePreferredAgent: async () => "codex",
      },
    });
    try {
      const payload = reviewNotePayload("/review");
      payload.object_attributes!.id = 417;
      payload.merge_request!.last_commit = { id: head };
      const post = () => app.inject({ method: "POST", url: "/gitlab/webhook", payload });
      getMergeRequestNote.mockRejectedValueOnce(new GitLabRequestError(403, "denied"));
      expect((await post()).statusCode).toBe(422);
      expect(getMergeRequestNote).toHaveBeenCalledTimes(1);
      getMergeRequestNote.mockResolvedValueOnce({ ...note, body: "/review other" });
      expect((await post()).statusCode).toBe(422);
      getMergeRequestNote.mockResolvedValueOnce({ ...note, created_at: new Date(now - 3000).toISOString() });
      expect((await post()).statusCode).toBe(422);
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(getMergeRequestNote).toHaveBeenCalledTimes(3);
      getMergeRequestNote.mockRejectedValueOnce(new GitLabRequestError(404, "not visible yet"));
      const response = await post();
      expect(getMergeRequestNote).toHaveBeenCalledTimes(5);
      expect(response.statusCode).toBe(200);
      const { taskId } = response.json<{ taskId: string }>();
      expect(getMergeRequestNote).toHaveBeenCalledWith(123, 45, 417);
      expect(await store.getTask(taskId)).toMatchObject({ headSha: head, generation: 1, trigger: "SLASH_REVIEW", agent: "codex" });
      // A redelivery may repair a missed enqueue while PENDING. Both attempts use the same BullMQ job ID.
      expect((await post()).json()).toMatchObject({ taskId, deduped: true });
      expect(vi.mocked(queue.enqueue).mock.calls.map(([id]) => id)).toEqual([taskId, taskId]);
      await store.updateTask(taskId, { status: "COMPLETED" });
      expect((await post()).json()).toMatchObject({ status: "completed", taskId, deduped: true });
      expect(queue.enqueue).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });
});

describe("verified review attribution", () => {
  it.each(["docker", "substrate"])("traces each %s requester and stops a queued review when its signed head changes", async backend => {
    const store = new InMemoryStore();
    const config = ownCredentialSetup({ ...createConfig(), webhookSecret: "test-token", codegraphInitEnabled: false });
    const ensurePersistentContainer = vi.fn(), executePromptInContainer = vi.fn();
    const runner = { ensurePersistentContainer, executePromptInContainer } as unknown as DockerAgentRunner;
    const app = await createServerApp({
      config, store, queue: createQueue(), runner,
      launchGate: { preflight: async () => ({ admit: true, payload: {} }), resolvePreferredAgent: async () => undefined },
      nativeReviewScope: () => backend === "substrate",
    });
    const post = async (id: number, user: number, head: string) => {
      const payload = reviewNotePayload("/review --agent codex");
      payload.object_attributes!.id = id;
      payload.merge_request!.last_commit = { id: head };
      payload.user = { id: user, username: "requester-" + user };
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });
      expect(response.statusCode).toBe(200);
      return response.json<{ taskId: string; deduped?: boolean }>();
    };
    try {
      const a = "a".repeat(40), b = "b".repeat(40);
      const first = await post(741, 7, a);
      expect((await post(742, 8, a))).toMatchObject({ taskId: first.taskId, deduped: true });
      const second = await post(743, 9, b);
      expect(second.taskId).not.toBe(first.taskId);
      expect((await post(742, 8, b)).taskId).toBe(first.taskId);
      expect(await store.listTasks()).toHaveLength(2);
      expect((await store.getTask(first.taskId))?.triggerActor?.gitlabUserId).toBe(7);
      for (const [note, gitlabUserId, taskId] of [[741, 7, first.taskId], [742, 8, first.taskId], [743, 9, second.taskId]] as const) {
        const trace = await app.inject({ method: "GET", url: `/api/projects/123/gitlab-notes/${note}` });
        expect(trace.json().events).toContainEqual(expect.objectContaining({ gitlabUserId, taskId }));
      }
      const audit = JSON.stringify(await store.listAuditEvents({ actions: ["gitlab_note"] }));
      expect(audit).not.toContain("requester-");
      expect(audit).not.toContain("/review");

      // HEAD moved to B while A was waiting. Never run A against the checkout for B.
      expect(await store.getTask(first.taskId)).toMatchObject({ headSha: a, status: "PENDING" });
      const project = { id: 123, pathWithNamespace: "group/project" };
      const getMergeRequest = vi.fn(async () => ({
        state: "opened", iid: 45, project_id: project.id, source_project_id: project.id,
        sha: b, target_branch: "main", diff_refs: { head_sha: b, base_sha: "c".repeat(40) },
      }));
      const prepareMergeRequest = vi.fn(async () => ({ headSha: b, workspacePath: "/tmp/ci-agent/123-mr-45" }));
      const start = vi.fn(), stageInput = vi.fn();
      const native = backend === "substrate";
      const worker = await createEnforceWorker(store, config, runner, undefined, {
        workspaceProvider: { prepareMergeRequest, prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn() },
        substrateReview: native ? new SubstrateReviewDispatcher({
          project, gitlabOrigin: config.gitlabUrl, modelProvider: "openai-api-key-fixture",
          gitlab: { getMergeRequest, getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }) },
          actors: { start }, runs: { get: async () => undefined },
          receipts: { stageInput, stagedInput: vi.fn(), result: vi.fn() }, plan: vi.fn(),
        }) : undefined,
      });
      await worker.processTask(first.taskId);
      expect(await store.getTask(first.taskId)).toMatchObject({ headSha: a, status: native ? "FAILED" : "CANCELLED",
        errorMessage: expect.stringContaining(native ? "no longer matches the pinned Substrate review" : "head changed after the GitLab review note") });
      expect(await store.getTask(second.taskId)).toMatchObject({ headSha: b, status: "PENDING" });
      expect(prepareMergeRequest).toHaveBeenCalledTimes(native ? 0 : 1);
      expect(stageInput).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(ensurePersistentContainer).not.toHaveBeenCalled();
      expect(executePromptInContainer).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});

describe("authenticated native MR review", () => {
  it.each(["/review", "/review --agent codex", "assignment"])("pins the delivered HEAD for %s and reaches the native Worker without opening a Docker workspace", async command => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const config = ownCredentialSetup({ ...createConfig(), webhookSecret: "test-token" });
    const project = { id: 123, pathWithNamespace: "group/project" };
    const headSha = "a".repeat(40), baseSha = "b".repeat(40);
    const assigned = command === "assignment";
    const sensitive = command !== "/review --agent codex";
    const token = ["eyJ" + "a".repeat(12), "b".repeat(13), "c".repeat(14)].join(".");
    const projectPrompt = sensitive ? "Test token: " + token + "\nPassword: example-private-pass" : "Check the synthetic migration.";
    await store.updateProjectSettings(project.id, { projectPrompt });
    const getMergeRequest = vi.fn(async () => ({
      state: "opened", iid: 45, project_id: project.id, source_project_id: project.id,
      sha: headSha, target_branch: "main", diff_refs: { head_sha: headSha, base_sha: baseSha },
    }));
    let staged: SubstrateReviewInput | undefined;
    const stageInput = vi.fn(async (_taskId: string, _owner: string, _runId: string, value: SubstrateReviewInput) => {
      staged = value;
      return true;
    });
    const start = vi.fn();
    const dispatcher = new SubstrateReviewDispatcher({ project, gitlabOrigin: config.gitlabUrl, modelProvider: "openai-api-key-fixture",
      gitlab: { getMergeRequest, getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }) },
      actors: { start }, runs: { get: async () => undefined },
      receipts: { stageInput, stagedInput: async () => staged, result: async () => start.mock.calls.length
        ? { status: "completed", targetSha: headSha, review: { changeSummary: "Synthetic review", comments: [] } } : undefined },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "codex" }, templateVersion: "v1", rules: [] }),
    });
    const ensurePersistentContainer = vi.fn();
    const executePrompt = vi.fn();
    const prepareMergeRequest = vi.fn();
    const runner = { ensurePersistentContainer, executePrompt } as unknown as DockerAgentRunner;
    const preflight = vi.fn(async (_intent: LaunchIntent): Promise<PreflightResult> => ({ admit: true, payload: {} }));
    const app = await createServerApp({ config, store, queue, runner,
      launchGate: { preflight, resolvePreferredAgent: vi.fn(async () => undefined) },
      nativeReviewScope: dispatcher.supportsScope.bind(dispatcher), gitlabClient: { getMergeRequest } });
    try {
      const payload = assigned ? assignedMergeRequestPayload() : reviewNotePayload(command);
      if (assigned) {
        payload.object_attributes!.last_commit = { id: headSha };
      } else {
        payload.object_attributes!.id = 417;
        payload.merge_request!.last_commit = { id: headSha };
      }
      const request = { method: "POST" as const, url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload: {
        ...payload, agyMrPatch: "publish", runnerRoute: "docker", runnerSubstrateReview: false, runnerContextReuse: { inheritContext: true },
        providerRequest: { agent: "addon-uninstalled" }, providerPreResolved: { agent: "claude" }, providerResolved: { actual: "custom" },
      } };
      expect((await app.inject({ ...request, headers: { "x-gitlab-token": "invalid" } })).statusCode).toBe(401);
      const response = await app.inject(request);
      const body = response.json<{ status: string; taskId: string }>();
      expect(response.statusCode).toBe(200);
      expect(body.status).toBe("queued");
      expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
      const queued = await store.getTask(body.taskId);
      for (const field of ["agyMrPatch", "runnerRoute", "runnerSubstrateReview", "runnerContextReuse", "providerPreResolved", "providerResolved"]) {
        expect(queued?.payload).not.toHaveProperty(field);
      }
      if (assigned) {
        expect(queued).toMatchObject({ headSha, generation: 1, trigger: "MR_ASSIGNED_REVIEW", agent: "codex" });
        expect(queued?.payload).not.toHaveProperty("providerRequest");
      } else {
        const explicit = command === "/review" ? undefined : { agent: "codex" };
        expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ headSha, trigger: "SLASH_REVIEW", explicit: explicit ?? {} }));
        expect(queued).toMatchObject({ headSha, generation: 1, trigger: "SLASH_REVIEW", agent: "codex" });
        expect((queued?.payload as { providerRequest?: unknown })?.providerRequest).toEqual(explicit);

        for (const lastCommit of [undefined, { id: "bad-head" }]) {
          const rejected = await app.inject({ ...request, payload: { ...payload, merge_request: { ...payload.merge_request!, last_commit: lastCommit } } });
          expect(rejected.statusCode).toBe(422);
          expect(rejected.json()).toEqual({ status: "review_skipped", reason: "native_review_head_unavailable" });
        }
      }
      expect(queue.enqueue).toHaveBeenCalledTimes(1);

      const reporter = { reportSuccess: vi.fn(async () => undefined), reportFailure: vi.fn() } as unknown as GitLabReporter;
      const worker = await createEnforceWorker(store, config, runner, reporter, {
        substrateReview: dispatcher, workspaceProvider: {
          prepareMergeRequest, prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn(),
        },
      });
      await worker.processTask(body.taskId);
      const saved = await store.getTask(body.taskId);
      expect(saved?.status, saved?.errorMessage).toBe("COMPLETED");
      expect(saved && isPinnedSubstrateReview(saved)).toBe(true);
      expect(await store.getMergeRequestLifecycle(project.id, 45)).toMatchObject({ generation: 1, headSha, status: "OPEN" });
      expect(stageInput).toHaveBeenCalledWith(body.taskId, expect.any(String), body.taskId,
        expect.objectContaining({ targetSha: headSha, baseSha }));
      expect((await store.getProjectSettings(project.id)).projectPrompt).toBe(projectPrompt);
      expect(saved?.promptComposition?.promptHash).toBe(createHash("sha256").update(staged!.prompt).digest("hex"));
      const blocks = await store.getPromptBlocks(body.taskId);
      const logs = await store.getLogs(body.taskId);
      expect(logs.some(log => log.message.includes("已跳过该项目指令"))).toBe(sensitive);
      if (sensitive) {
        expect(staged?.prompt).toContain("Project instructions omitted for credential safety");
        expect(blocks.some(block => block.blockId === "project-prompt")).toBe(false);
        const projection = JSON.stringify({ staged, blocks, logs });
        expect(projection).not.toContain(token);
        expect(projection).not.toContain("example-private-pass");
      } else {
        expect(staged?.prompt).toContain(projectPrompt);
        expect(blocks.some(block => block.blockId === "project-prompt" && block.content.includes(projectPrompt))).toBe(true);
      }
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ targetSha: headSha, taskId: body.taskId }), expect.any(AbortSignal), expect.any(Function));
      expect(getMergeRequest).toHaveBeenCalledWith(project.id, 45, expect.any(AbortSignal));
      expect(prepareMergeRequest).not.toHaveBeenCalled();
      expect(ensurePersistentContainer).not.toHaveBeenCalled();
      expect(executePrompt).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});

describe("authenticated first native MR plan", () => {
  it("admits default slash fix when the webhook finds no earlier context", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const config = ownCredentialSetup({ ...createConfig(), webhookSecret: "test-token" });
    const project = { id: 123, pathWithNamespace: "group/project" };
    const headSha = "a".repeat(40), baseSha = "b".repeat(40);
    const getMergeRequest = vi.fn(async () => ({
      state: "opened", iid: 45, project_id: project.id, source_project_id: project.id,
      sha: headSha, target_branch: "main", diff_refs: { head_sha: headSha, base_sha: baseSha },
    }));
    const dispatcher = new SubstrateReviewDispatcher({
      project, gitlabOrigin: config.gitlabUrl, modelProvider: "codex-native-oauth", allowMrFixPlan: true,
      gitlab: { getMergeRequest, getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }) },
      actors: { start: vi.fn() }, runs: { get: async () => undefined },
      receipts: { stageInput: vi.fn(), stagedInput: vi.fn(), result: vi.fn() },
      plan: vi.fn(),
    });
    const preflight = vi.fn(async (_intent: LaunchIntent): Promise<PreflightResult> => ({ admit: true, payload: {} }));
    const app = await createServerApp({
      config, store, queue, runner: {} as DockerAgentRunner, gitlabClient: { getMergeRequest },
      launchGate: { preflight, resolvePreferredAgent: vi.fn(async () => undefined) },
    });
    try {
      const payload = reviewNotePayload("/fix Handle an empty list");
      payload.object_attributes!.id = 418;
      payload.merge_request!.last_commit = { id: headSha };
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });
      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; taskId: string }>();
      expect(body.status).toBe("queued");
      expect(queue.enqueue).toHaveBeenCalledOnce();
      expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
      const task = await store.getTask(body.taskId);
      expect(task).toMatchObject({ headSha, trigger: "MR_FIX_PLAN",
        payload: { runnerContextReuse: { inheritContext: true, target: "mr_fix_plan" } } });
      const context = task!.payload as { runnerContextReuse: { previous?: unknown; inheritContext: boolean; target: string } };
      expect(context.runnerContextReuse.previous).toBeUndefined();
      expect(dispatcher.supports(task!)).toBe(true);
      expect(dispatcher.supports({ ...task!, payload: {
        ...context,
        runnerContextReuse: { ...context.runnerContextReuse, previous: {
          source: "task", taskId: "previous-task", projectId: project.id, mergeRequestIid: 45, headSha, generation: 1,
        } },
      } })).toBe(true);
      expect(dispatcher.supports({ ...task!, payload: {
        ...context, runnerContextReuse: { ...context.runnerContextReuse, nativeResume: { attempted: true } },
      } })).toBe(false);
    } finally { await app.close(); }
  });
});

describe("task execution evidence", () => {
  it("rejects missing, spoofed, contradictory or mixed execution records without breaking historical reads", async () => {
    const store = new InMemoryStore();
    const app = await createServerApp({ config: createConfig(), store, queue: createQueue(), runner: {} as DockerAgentRunner });
    const task = await store.createTask({ ...createIssuePlanTaskInput(), payload: {
      runnerSubstrateReview: true, execution: { backend: "substrate", runId: "a".repeat(64) },
    } });
    await store.updateTask(task.id, { status: "COMPLETED" });
    const check = (expected?: string) => app.inject({ url: `/api/tasks/${task.id}${expected ? "?expectedBackend=" + expected : ""}` });
    const event = { taskId: task.id, projectId: task.project.id, action: "execution_receipt", source: "system",
      result: "substrate", detail: "a".repeat(64) } as const;
    try {
      await store.createAuditEvent({ ...event, source: "gitlab" });
      await store.createAuditEvent({ ...event, projectId: task.project.id + 1 });
      await store.createAuditEvent({ ...event, detail: "invalid" });
      expect((await check()).json()).toMatchObject({ task: { execution: { backend: "unknown" } } });
      expect((await check("substrate")).statusCode).toBe(409);
      expect((await check("other")).statusCode).toBe(400);
      await store.createAuditEvent({ ...event, result: "docker" });
      expect((await check("docker")).statusCode).toBe(409);
      await store.createAuditEvent(event);
      expect((await check()).json()).toMatchObject({ task: { execution: { backend: "mixed" } } });
      for (const backend of ["docker", "substrate"]) expect((await check(backend)).statusCode).toBe(409);
    } finally { await app.close(); }
  });
});

describe.each(["docker", "substrate"])("automatic MR repair on %s", backend => {
  it.each([
    "review_followup", "pipeline_auto_fix", "cancel_preview", "slash_fix", "slash_fix_after_docker", "restart",
    "manual", "manual_fresh", ...(backend === "docker" ? ["restart_again", "restart_missing", "manual_preparing"] : []),
    "agy_proposal", "retry_preview", "concurrent_push_retry_preview", "retry_git_readback", "agy_retry_preview", "agy_retry_git_readback",
  ])("binds the first %s to a plan, then publishes only after approval", async scenario => {
    const agy = scenario.startsWith("agy_");
    const retained = scenario === "slash_fix_after_docker";
    const retryPreview = scenario.endsWith("retry_preview") || scenario.endsWith("retry_git_readback");
    const manual = scenario.startsWith("manual"), fresh = scenario === "manual_fresh";
    const restart = manual || scenario.startsWith("restart");
    const kind = restart || retained || agy || retryPreview ? "slash_fix" : scenario === "cancel_preview" ? "pipeline_auto_fix" : scenario;
    const native = backend === "substrate";
    const pipeline = kind === "pipeline_auto_fix";
    const browser = kind === "slash_fix";
    const sandbox = await mkdtemp(join(tmpdir(), "automatic-mr-"));
    // Native's synthetic remote is outside the local checkout sweep.
    const root = restart ? join(sandbox, "checkout")
      : scenario === "slash_fix" ? join(sandbox, native ? "remote" : "checkouts/123-mr-45") : sandbox;
    if (root !== sandbox) await mkdir(root, { recursive: true });
    const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
      "-c", "user.name=Approver", "-c", "user.email=approver@example.test", "-c", "core.hooksPath=/dev/null", ...args,
    ], { cwd })).stdout.trim();
    const store = new InMemoryStore();
    const queue = createQueue();
    const finding = agy ? "Fix sum.js to add the two arguments." : "Expected 2 + 3 to stay 5 after refreshing";
    const delivery = pipeline ? failedPipelinePayload() : reviewSuggestionPayload({
      note: agy ? "/fix --agent addon-agy " + finding : browser ? "/fix " + finding : finding,
    });
    delivery.user = { id: 7, username: "alice" };
    const source = delivery.merge_request!.source_branch;
    const playwrightSocket = join(sandbox, "preview.sock");
    const config: AppConfig = { ...createReviewFollowupConfig(), mrAutoFixEnabled: pipeline, providerAuthDir: root,
      mrFixPreviewChecks: browser ? { 123: { sourceBranches: [source], previewUrl: "https://preview.example/project-{iid}/", playwrightSocket } }
        : pipeline ? { 123: { deployJob: "deploy", playwrightJob: "browser" } } : undefined,
      publicBaseUrl: "https://example.test", plannotatorArtifactDir: root, plannotatorExecutable: "plannotator", plannotatorMode: "local" };
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, { perAgent: { codex: { model: "fixture-model" } } });
    if (agy) {
      const agent = "addon-agy";
      config.credentialsRoot = config.credentialsRootHost = join(root, "credentials");
      config.workspaceRoot = join(root, "scratch");
      config.codingAgentAddons = [{ id: agent, displayName: "AGY", login: ["apikey"], operations: ["review"],
        image: "example.test/agy@sha256:" + "1".repeat(64), substrateGeminiImage: "example.test/agy-review@sha256:" + "2".repeat(64),
        approvedMrPatch: { projectId: 123, projectPath: "group/project" } }];
      const credential = await store.createCredential({ id: "agy-api", agent, method: "apikey", label: "Fixture",
        ownerGitlabUserId: 7, ownerUsername: "alice", storageDir: "agy-api" });
      await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: agent, targetKind: "system", boundByUserId: 7 });
      await writeCredentialMaterial(join(config.credentialsRoot, credential.id), agent, "apiKey", "synthetic-model-key");
      await store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, { perAgent: { [agent]: { model: "gemini-3.8-flash" } } });
    }
    if (restart) {
      config.workspaceRoot = join(sandbox, "recovery");
      config.providerAuthDir = config.plannotatorArtifactDir = sandbox;
    }
    const ref = "refs/heads/" + source;
    const file = join(root, "sum.js");
    const previewDir = scenario === "agy_proposal" ? process.env.AGY_PREVIEW_DIR : undefined;
    const observed = previewDir && JSON.parse(await readFile(join(previewDir,
      native ? "agy-native.json" : "agy-preview-docker-input.json"), "utf8"));
    const fixture = JSON.parse(await readFile("fixtures/agy-addon/proposal.json", "utf8"));
    const proposal = observed ? observed.proposal : fixture;
    if (previewDir) expect(observed).toMatchObject({ backend, proposal: fixture, cleanCheckout: true, readFile: 1 });
    const before = agy ? proposal.before : "module.exports = (a, b, count) => a + b + count;";
    const after = agy ? proposal.after : "module.exports = (a, b, count) => a + b;";
    const markdown = agy ? JSON.stringify(proposal)
      : "# MR repair plan\n\nRemove the refresh counter from the sum. Test 2 + 3.";
    const approver = { id: 79, username: "approver", name: "Approver", email: "approver@example.test" };
    const accessToken = "synthetic-approver-grant";
    const head = () => git(root, "rev-parse", ref);
    let duringRepair: (() => Promise<void>) | undefined;
    const repair = async () => {
      await duringRepair?.();
      await writeFile(file, "module.exports = (a, b, count) => a + b;\n");
      await git(root, "commit", "-am", "fix: remove refresh counter from sum");
      return git(root, "rev-parse", "HEAD");
    };
    const executePromptInContainer = vi.fn<DockerAgentRunner["executePromptInContainer"]>(async (options, events) => {
      const implementing = options.prompt.includes("Implement the latest approved MR fix plan");
      if (implementing) {
        expect(options.env).toMatchObject({ GITLAB_TOKEN: "", GITLAB_FE_PR_TOKEN: "", GIT_AUTHOR_EMAIL: approver.email });
        expect(options.env).not.toHaveProperty("GLAB_TOKEN");
        expect(options.prompt).toContain("Never push");
        await repair();
        expect(await head()).toBe(base);
      }
      events.onStdout(JSON.stringify({ type: "item.completed", item: { type: "agent_message",
        text: implementing ? "已修复: " + await head() : markdown } }) + "\n");
      return 0;
    });
    const executePrompt = vi.fn<DockerAgentRunner["executePrompt"]>(async (options, events) => {
      expect(options.agent).toBe("addon-agy");
      expect(options.env).toMatchObject({ DEV_AGENT_AGY_PROPOSAL: "1" });
      expect(Object.keys(options.env ?? {})).not.toContain("GITLAB_TOKEN");
      expect(options.volumeMounts).toEqual([{ source: join(root, "credentials", "agy-api"),
        destination: "/run/secrets/dev-agent-addon", readOnly: true }]);
      const copy = options.workspaceHostPath!;
      expect(copy).not.toBe(root);
      expect(await git(copy, "rev-parse", "HEAD")).toBe(base);
      expect(await git(copy, "remote")).toBe("");
      // A malicious adapter can only dirty the disposable checkout. Its files never enter the server-built tree.
      await writeFile(join(copy, "unapproved.js"), "extra");
      await writeFile(join(copy, "sum.js"), "wrong replacement");
      events.onStdout(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: markdown }) + "\n");
      return 0;
    });
    const inspectMrExecution = vi.fn<DockerAgentRunner["inspectMrExecution"]>().mockResolvedValue("stopped");
    const runner = { inspectMrExecution, executePrompt, executePromptInContainer, ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner;
    await git(root, "init", "--initial-branch=main", "--template=");
    const original = previewDir ? before : before + "\n";
    await writeFile(file, original);
    await git(root, "add", "sum.js");
    if (previewDir) await git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture");
    else await git(root, "commit", "-m", "Fixture");
    const base = await git(root, "rev-parse", "HEAD");
    if (previewDir) expect(base).toBe(observed.sha);
    const docker = { containerId: "retained-mr-45", workspacePath: native ? join(root, "retained-checkout") : root };
    if (retained) await store.upsertMergeRequestLifecycle({
      projectId: 123, mergeRequestIid: 45, generation: 1, status: "OPEN", headSha: base, ...docker,
    });
    if (browser) delivery.merge_request!.last_commit = { id: base };
    await git(root, "branch", source);
    await git(root, "switch", "-c", "work");
    // GitLab may already serve B on the branch and MR while the diff still names A.
    let laggingDiff = scenario === "retry_preview";
    const getMergeRequest = vi.fn(async () => ({
      state: "opened", iid: 45, project_id: 123, source_project_id: 123, target_project_id: 123, author: { username: "labmate" },
      source_branch: source, target_branch: "main", diff_refs: { head_sha: laggingDiff ? base : await head(), base_sha: base },
      ...(laggingDiff && { sha: await head() }),
      head_pipeline: { id: 1234, sha: await head() },
    }));
    const retryPipeline = vi.fn(async () => undefined);
    const gitlabClient = { getMergeRequest, getBranchHeadSha: async (_id: number | string, branch: string) => branch === "main" ? base : head(),
      createDraftMergeRequest: vi.fn(),
      getCommit: async (_id: number | string, sha: string) => {
        const [id, parents, author_email, committer_email] = (await git(root, "show", "-s", "--format=%H%n%P%n%ae%n%ce", sha)).split("\n");
        return { id, parent_ids: parents.split(" "), author_email, committer_email };
      },
      compareRefs: async (_project: number | string, from: string, to: string) => ({
        diffs: (await git(root, "diff", "--name-only", from, to)).split("\n").filter(Boolean)
          .map(path => ({ old_path: path, new_path: path })),
      }),
      listPipelineJobsWithArtifacts: vi.fn(async () => [
        { id: 980, name: "deploy", status: "success", finished_at: "2026-01-01T00:00:00Z" },
        { id: 981, name: "browser", status: "success", started_at: "2026-01-01T00:01:00Z", artifacts: [{ file_type: "junit" }] },
      ]),
      getPipelineTestReport: vi.fn(async () => ({
        test_suites: [{ name: "browser", total_count: 1, test_cases: [{ name: "sum after refresh", status: "success" }] }],
      })),
      getProjectMemberAccessLevel: async (_project: number | string, id: number) => id === approver.id || (browser && id === 7) ? 30 : 20,
      getProject: async () => ({ id: 123, path_with_namespace: "group/project" }), retryPipeline,
      listPipelineJobs: async () => [{ id: 77, name: "unit" }], getJobTrace: async () => finding };
    const inputs = new Map<string, SubstrateReviewInput>();
    const start = vi.fn();
    let candidate: { baseSha: string; targetSha: string; candidateSha: string; candidateTree: string; bundleSha256: string; bytes: Buffer } | undefined;
    const dispatcher = new SubstrateReviewDispatcher({
      project: { id: 123, pathWithNamespace: "group/project" }, gitlab: gitlabClient, gitlabOrigin: config.gitlabUrl,
      modelProvider: "codex-native-oauth", allowMrFixPlan: true, allowApprovedMrImplementation: true, allowRebase: true,
      codingAgentAddons: config.codingAgentAddons,
      actors: { start }, runs: { get: async runId => start.mock.calls.some(([plan]) => plan.runId === runId) ? {
        taskId: runId, runId, targetSha: base, revision: 1, templateVersion: "v1", planHash: "fixture",
        actor: { atespace: "ci", name: "fixture" }, actorTemplate: { atespace: "ci", name: "codex" },
        progress: { state: "running", actorUid: "private-actor-uid" },
      } : undefined },
      receipts: {
        stageInput: async (id, _owner, _run, input) => { inputs.set(id, input); return true; },
        stagedInput: async id => inputs.get(id),
        result: async id => inputs.get(id)?.outputKind === "mr-fix-plan" && start.mock.calls.length
          ? { status: "planned", targetSha: base, markdown } : undefined,
        gitCandidate: async () => candidate,
      },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: agy ? "agy" : "codex" }, templateVersion: "v1", rules: [] }),
    });
    start.mockImplementation(async ({ taskId }) => {
      if (inputs.get(taskId)?.outputKind !== "approved-mr-implementation") return;
      if (restart && !manual) await store.setTaskPayloadKeyIfStatus({ id: taskId, status: "RUNNING",
        key: "mrRestartRequest", value: "private-actor-uid" });
      const candidateSha = await repair();
      await git(root, "update-ref", "refs/ci-agent/candidate", candidateSha);
      await git(root, "bundle", "create", "candidate.bundle", "refs/ci-agent/candidate", "^main");
      const bytes = await readFile(join(root, "candidate.bundle"));
      candidate = { candidateSha, candidateTree: await git(root, "rev-parse", "HEAD^{tree}"), baseSha: base, targetSha: base,
        bytes, bundleSha256: createHash("sha256").update(bytes).digest("hex") };
    });
    const app = await createServerApp({ config, store, queue, runner, gitlabClient,
      nativeReviewScope: native ? dispatcher.supportsScope.bind(dispatcher) : undefined });
    const requests: unknown[] = [];
    const verifier = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push({ method: request.method, path: request.url, body: JSON.parse(body) });
      if (scenario.endsWith("retry_preview") && requests.length === 1) {
        response.writeHead(422, { "x-preview-stage": "api", "x-preview-proof": JSON.stringify({
          v: 1, step: "a".repeat(64), loginMs: 0, pageMs: 4, apiMs: 1, apiRef: 2, versionMatch: true,
          apiAvailable: true, reason: "comparison_failed", totalMatches: true, fieldsMatch: false,
        }) }).end("private");
        return;
      }
      if (retryPreview) {
        response.setHeader("x-preview-proof", JSON.stringify({ v: 1, step: "a".repeat(64), loginMs: 0, pageMs: 3, apiMs: 2,
          apiRef: 2, versionMatch: true, apiAvailable: true, totalMatches: true, fieldsMatch: true }));
      }
      response.end(JSON.stringify({ sha: await head(), count: 2 }));
    });
    try {
      if (browser) await once(verifier.listen(playwrightSocket), "listening");
      const readMr = GitLabClient.prototype.getMergeRequest;
      const readProject = GitLabClient.prototype.getProject;
      const projectRead = vi.spyOn(GitLabClient.prototype, "getProject").mockImplementation(gitlabClient.getProject);
      const readImplementation = vi.spyOn(GitLabClient.prototype, "getMergeRequest").mockImplementation(getMergeRequest);
      vi.spyOn(GitLabClient.prototype, "getRepositoryBranch").mockImplementation(async () => ({
        name: source, can_push: true, commit: { id: await head() },
      }));
      const reportSuccess = vi.fn();
      const pushes: string[] = [];
      const workspace = new WorkspaceProvider(config);
      const prepareMergeRequest = vi.fn(async () => ({ headSha: await head(), workspacePath: root }));
      const worker = await createEnforceWorker(store, config, runner, { reportSuccess, reportFailure: vi.fn() } as unknown as GitLabReporter, {
        substrateReview: native ? dispatcher : undefined, gitlabClient,
        enqueueReportRetry: queue.enqueueReportRetry,
        userAuth: { hasWriteScope: () => true, authenticateUserId: async id => id === approver.id
          ? { ...approver, accessToken, scopes: ["api", "write_repository"] } : undefined },
        workspaceProvider: {
          prepareMergeRequest,
          fetchMergeRequestCommits: async (cwd, _project, _mr, shas) => { await git(cwd, "fetch", "--no-tags", "--", root, ...shas); },
          readDockerHead: workspace.readDockerHead.bind(workspace),
          restoreMrChanges: workspace.restoreMrChanges.bind(workspace),
          exportDockerCommitsCandidate: async (cwd, _, candidateSha) => {
            await git(cwd, "update-ref", "refs/ci-agent/candidate", candidateSha);
            await git(cwd, "bundle", "create", "candidate.bundle", "refs/ci-agent/candidate", "^main");
            const bytes = await readFile(join(cwd, "candidate.bundle"));
            return { candidateSha, candidateTree: await git(cwd, "rev-parse", "HEAD^{tree}"),
              bytes, bundleSha256: createHash("sha256").update(bytes).digest("hex") };
          },
          prepareIssue: vi.fn(), discardIssueWorkspace: vi.fn(), isWorkspaceDirty: vi.fn(async () => false),
          prepareVerifiedImplementationReference: async cwd => { await git(cwd, "fetch", "--no-tags", "--", root, ref); },
          createVerifiedImplementationCommit: workspace.createVerifiedImplementationCommit.bind(workspace),
          publishVerifiedImplementationCommit: async ({ workspacePath, headSha, sourceBranch, baseSha, auth }) => {
            expect(auth.token).toBe(accessToken);
            expect(sourceBranch).toBe(source);
            await git(workspacePath, "push", "--force-with-lease=" + ref + ":" + baseSha, root, headSha + ":" + ref);
            pushes.push(headSha);
            if (agy || !native) throw new Error("Synthetic response lost after push");
            return { headSha };
          },
        },
      });
      const post = async (payload: GitLabWebhookPayload) => {
        const response = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{ status: string; taskId: string; reason?: string }>();
      };
      const run = async (id: string) => {
        if (retained) expect(await store.getTask(id)).toMatchObject(docker);
        await worker.processTask(id);
        const task = (await store.getTask(id))!;
        expect(task.status, task.errorMessage).toBe("COMPLETED");
        const check = (expected: string) => app.inject({ url: `/api/tasks/${id}?expectedBackend=${expected}` });
        const detail = await check(backend);
        // AGY publication is performed by the server, with no second model invocation.
        if ((retained || agy) && task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") {
          expect(detail.statusCode).toBe(409);
          expect(detail.json()).toMatchObject({ taskId: id, execution: { backend: "unknown" } });
        } else {
          expect(detail.statusCode).toBe(200);
          expect(detail.json()).toMatchObject({ task: { id, execution: { backend, runId: expect.stringMatching(/^[a-f0-9]{64}$/) } } });
          expect(detail.body).not.toContain("private-actor-uid");
          expect((await check(native ? "docker" : "substrate")).statusCode).toBe(409);
        }
        expect(isPinnedSubstrateReview(task)).toBe(native);
        expect(Boolean(task.containerId)).toBe(!native && !agy);
        if (retained) {
          expect(task).toMatchObject(native ? { containerId: "", workspacePath: "" } : docker);
          expect(await store.getMergeRequestLifecycle(123, 45)).toMatchObject(docker);
          if (native) {
            expect(prepareMergeRequest).not.toHaveBeenCalled();
            expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
            expect(runner.stopPersistentContainer).not.toHaveBeenCalled();
            expect(JSON.stringify(inputs.get(id))).not.toContain(docker.workspacePath);
          }
        }
        return task;
      };
      const queued = await post(delivery);
      expect(queued.status, queued.reason).toBe("queued");
      expect(getMergeRequest).toHaveBeenCalledWith(123, 45);
      expect(retryPipeline).toHaveBeenCalledTimes(pipeline ? 1 : 0);
      const effect = async (taskId: string) => {
        const response = await app.inject({ url: "/api/tasks/" + taskId });
        expect(response.statusCode).toBe(200);
        expect(response.json().task.payload).not.toHaveProperty("taskBranchReadback");
        return response.json().task.execution.effect;
      };
      const plan = await run(queued.taskId);
      expect(await effect(plan.id)).toEqual({ stage: "generated", source: "plan", headSha: base });
      expect(plan).toMatchObject({ trigger: "MR_FIX_PLAN", generation: 1, headSha: base, payload: { mrFixPlan: { source: { kind } } } });
      expect(plan.triggerActor?.username).toBe(pipeline ? undefined : "alice");
      expect(plan.triggerActor?.gitlabUserId).toBe(pipeline ? undefined : 7);
      const prompt = inputs.get(plan.id)?.prompt ?? executePrompt.mock.calls[0]?.[0].prompt ?? executePromptInContainer.mock.calls[0]?.[0].prompt;
      expect(prompt).toContain(finding);
      const artifact = (await store.getMergeRequestPlanArtifactForTask(plan.id))!;
      const preview = async (status: "PENDING" | "APPROVED") => {
        const page = await app.inject({ url: "/web/plans/" + artifact.id });
        expect(page.statusCode).toBe(200);
        expect(page.body).toContain("<code>" + status + "</code>");
        expect(page.body).toContain(artifact.planHash);
        const rendered = page.body.split('<article class="plan-markdown">')[1]!.split("</article>")[0]!.replaceAll("&gt;", ">");
        const archive = await readFile(artifact.sourcePath, "utf8");
        expect(planHash(archive)).toBe(artifact.planHash);
        const diff = archive.split("```diff\n")[1]!.split("\n```")[0]!;
        const candidateTree = /^Tree: ([a-f0-9]{40})$/m.exec(archive)![1]!;
        for (const text of ["Merge Request !45", "Head: " + base, "Tree: " + candidateTree, diff]) expect(rendered).toContain(text);
        return { diff, candidateTree };
      };
      if (agy) {
        const support = createAddonRunnerSupport(config, native ? dispatcher : undefined);
        expect(await support(plan)).toMatchObject({ status: "supported" });
        expect(await support({ ...plan, trigger: "SLASH_FIX" })).toMatchObject({ status: "rejected" });
        expect(plan).toMatchObject({ agent: "addon-agy", payload: { agyMrPatch: "plan" } });
        expect(prompt).toContain("exactly one JSON object");
        expect(prompt).not.toContain(accessToken);
        expect(prepareMergeRequest).not.toHaveBeenCalled();
        expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
        if (native) expect(inputs.get(plan.id)).toMatchObject({ outputKind: "mr-fix-plan", targetSha: base });
        const archive = await readFile(artifact.sourcePath, "utf8");
        expect(archive).toContain("--- a/sum.js\n+++ b/sum.js\n@@ -1,1 +1,1 @@\n-" + before + "\n+" + after);
        expect(planHash(archive)).toBe(artifact.planHash);
        const logs = JSON.stringify(await store.getLogs(plan.id));
        expect(logs).toContain("sum.js:1");
        expect(logs).not.toContain(after);
        expect(pushes).toEqual([]);
        expect(await readFile(file, "utf8")).toBe(original);
      }
      expect(artifact).toMatchObject({ approvalStatus: "PENDING", headSha: base, generation: 1 });
      expect(await store.getMergeRequestLifecycle(123, 45)).toMatchObject({ status: "OPEN", generation: 1, headSha: base });
      const approval = { ...reviewSuggestionPayload({ note: "/plan approve", noteId: 42 }), user: approver };
      expect(await post({ ...approval, user: { id: 8, username: "observer" } })).toMatchObject({ reason: "developer_access_required" });
      expect(queue.enqueue).toHaveBeenCalledOnce();
      expect(await head()).toBe(base);
      const pendingPreview = previewDir ? await preview("PENDING") : undefined;
      if (previewDir) expect(pushes).toHaveLength(0);
      const approved = await post(approval);
      expect(approved.status).toBe("queued");
      expect(await effect(approved.taskId)).toBeUndefined();
      if (scenario === "manual_preparing") {
        await store.updateTask(approved.taskId, { startedAt: new Date().toISOString(), workerPhase: "PREPARING" });
        duringRepair = async () => {
          expect((await store.getTask(approved.taskId))?.payload).toMatchObject({
            mrRecovery: { automatic: false, missing: true, mode: "fresh" },
          });
        };
      } else if (restart && !native) {
        const taskId = approved.taskId, runOwner = "interrupted-worker";
        const workspacePath = approvedMrWorkspacePath(config.workspaceRoot, 123, 45, 1, { taskId, runOwner });
        const original = { taskId, runOwner, workspacePath, containerName: "original", headSha: base, serverPublishedMr: true as const,
          execId: "3".repeat(64), commandHash: "2".repeat(64), engineId: "local", containerId: "1".repeat(64), imageId: "sha256:" + "4".repeat(64) };
        const missing = scenario === "restart_missing";
        if (!missing) {
          await git(root, "clone", "--local", "--", root, workspacePath);
          for (let i = 0; i < 17; i++) await writeFile(join(workspacePath, "draft-" + i), "preserved");
          await git(workspacePath, "add", "draft-0");
          await writeFile(join(workspacePath, "draft-0"), "edited");
        }
        const second = scenario === "restart_again";
        const prior = await store.getTask(taskId);
        await store.updateTask(taskId, { status: "RUNNING", workerPhase: "EXECUTING", runOwner,
          workspacePath, containerId: original.containerName, runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
          ...(second && { payload: { ...prior!.payload as object, mrRecovery: { automatic: true, mode: "inherit",
            prior: { ...original, runOwner: "very-first-attempt" } } } }) });
        expect(await store.recordDockerRetainedExecution(original)).toBe(true);
        const expire = async () => store.updateTask(taskId, { runClaimUntil: new Date(0).toISOString() });
        inspectMrExecution.mockResolvedValueOnce("running").mockResolvedValueOnce("unknown");
        for (const reason of ["仍在运行", "无法核实"]) {
          await expire();
          await worker.processTask(taskId);
          const waiting = await store.getTask(taskId);
          expect(waiting?.status).toBe("RUNNING");
          expect(waiting?.errorMessage).toContain(reason);
          expect(prepareMergeRequest).toHaveBeenCalledTimes(1);
          expect(pushes).toEqual([]);
        }
        await expire();
        if (second) {
          await worker.processTask(taskId);
          expect(await store.getTask(taskId)).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("1/1") });
          expect(prepareMergeRequest).toHaveBeenCalledTimes(1);
          expect(executePromptInContainer).toHaveBeenCalledTimes(1);
          expect(await readFile(join(workspacePath, "draft-0"), "utf8")).toBe("edited");
          expect(pushes).toEqual([]);
          return;
        }
        duringRepair = async () => {
          const recovery = (await store.getTask(approved.taskId))!.payload;
          expect(recovery).toMatchObject({ mrRecovery: { automatic: !manual, prior: original, missing, mode: missing || fresh ? "fresh" : "inherit" } });
          if (missing || fresh) {
            await expect(readFile(join(root, "draft-0"))).rejects.toMatchObject({ code: "ENOENT" });
            if (fresh) expect(await readFile(join(workspacePath, "draft-0"), "utf8")).toBe("edited");
            return;
          }
          expect(await git(root, "show", ":draft-0")).toBe("preserved");
          expect(await readFile(join(root, "draft-0"), "utf8")).toBe("edited");
          for (let i = 1; i < 17; i++) expect(await readFile(join(root, "draft-" + i), "utf8")).toBe("preserved");
          await git(root, "restore", "--staged", "draft-0");
        };
      }
      if (manual) {
        const previous = (await store.getTask(approved.taskId))!;
        await store.updateTask(previous.id, { status: "CANCELLED", completedAt: new Date().toISOString(),
          ...(native && { payload: payloadWithSubstrateReview(previous.payload) }) });
        const retry = await app.inject({ method: "POST", url: "/api/tasks/" + previous.id + "/rerun",
          payload: fresh ? { workspaceMode: "fresh" } : {} });
        expect(retry.statusCode, retry.body).toBe(200);
        approved.taskId = retry.json().taskId;
        expect(approved.taskId).not.toBe(previous.id);
        expect(await store.getTask(approved.taskId)).toMatchObject({ approvalActor: previous.approvalActor,
          payload: { approvedPlan: { retryOfTaskId: previous.id, approvalNoteId: "42" }, mrWorkspaceMode: fresh ? "fresh" : "inherit" } });
        expect(await store.getMergeRequestPlanArtifact(artifact.id)).toMatchObject({ implementationTaskId: approved.taskId });
      }
      if (scenario === "slash_fix") {
        // The question has a different MR and uses the fixture's read-only fetch.
        duringRepair = async () => {
          await projectRead.withImplementation(readProject, () =>
            readImplementation.withImplementation(readMr, () => exerciseCleanupOverlap(store, approved.taskId, native, sandbox)));
        };
      }
      expect(requests).toHaveLength(0);
      if (scenario === "cancel_preview") {
        gitlabClient.listPipelineJobsWithArtifacts.mockImplementationOnce(async () => {
          await cancelTaskIfActive(approved.taskId, store, "cancel while waiting for deployment");
          return [{ id: 980, name: "deploy", status: "running", finished_at: "" },
            { id: 981, name: "browser", status: "pending", started_at: "", artifacts: [] }];
        });
        await worker.processTask(approved.taskId);
        expect((await store.getTask(approved.taskId))?.status).toBe("CANCELLED");
        expect(gitlabClient.getPipelineTestReport).not.toHaveBeenCalled();
        expect(gitlabClient.listPipelineJobsWithArtifacts).toHaveBeenCalledTimes(1);
        expect(reportSuccess).toHaveBeenCalledTimes(1);
        return;
      }
      if (agy) {
        await worker.processTask(approved.taskId);
        const pending = await store.getTask(approved.taskId);
        expect(pending, pending?.errorMessage).toMatchObject({ status: "RUNNING", agent: "addon-agy", payload: {
          agyMrPatch: "publish", substrateApprovedMrPublication: { published: false, agyPath: "sum.js", approverUserId: 79 },
        } });
        expect(pushes).toEqual([await head()]);
        expect(await effect(approved.taskId)).toEqual({ stage: "committed", source: "git", headSha: await head() });
        await store.updateTask(approved.taskId, { processAfter: new Date(0).toISOString() });
      }
      if (retained) {
        // A missing audit makes strict acceptance fail. The publication still runs exactly once.
        const audit = store.createAuditEvent.bind(store);
        vi.spyOn(store, "createAuditEvent").mockImplementation(async event => {
          if (event.action === "execution_receipt") throw new Error("fixture receipt unavailable");
          return audit(event);
        });
      }
      const retry = (payload = {}) => app.inject({ method: "POST", url: `/api/tasks/${approved.taskId}/rerun`, payload });
      if (retryPreview) {
        const concurrentHead = scenario === "concurrent_push_retry_preview" ? "c".repeat(40) : undefined;
        if (concurrentHead) {
          // A newer webhook wins between reading the lifecycle and recording B.
          const save = store.upsertMergeRequestLifecycle.bind(store);
          vi.spyOn(store, "upsertMergeRequestLifecycle").mockImplementation(async input => {
            if (input.headSha && input.headSha !== base) await save({ ...input, headSha: concurrentHead });
            return save(input);
          });
        }
        const compare = scenario.endsWith("retry_git_readback")
          ? vi.spyOn(gitlabClient, "compareRefs").mockRejectedValueOnce(new Error("private GitLab outage")) : undefined;
        await worker.processTask(approved.taskId);
        const published = await head();
        expect(published).not.toBe(base);
        const failed = (await store.getTask(approved.taskId))!;
        expect(failed.status, failed.errorMessage).toBe("FAILED");
        expect(failed.errorMessage).not.toContain("private");
        if (laggingDiff) {
          expect((await store.getMergeRequestLifecycle(123, 45))?.headSha).toBe(published);
          expect((await retry()).statusCode).toBe(409);
          expect(requests).toHaveLength(1);
          laggingDiff = false;
        }
        if (concurrentHead) {
          expect((await store.getMergeRequestLifecycle(123, 45))?.headSha).toBe(concurrentHead);
          expect(failed.payload).toMatchObject({ fixPreviewRetry: { sha: published, taskId: failed.id } });
          expect((await retry()).statusCode).toBe(409);
          expect(requests).toHaveLength(1);
          expect(await head()).toBe(published);
          return;
        }
        if (compare) {
          expect(compare.mock.calls[0]).toEqual([123, base, published, expect.any(AbortSignal)]);
          expect(requests).toHaveLength(0);
          const publicationKey = native || agy ? "substrateApprovedMrPublication" : "mrPublication";
          expect(failed.payload).toMatchObject({
            [publicationKey]: { published: true, headSha: published },
            fixPreviewRetry: { taskId: failed.id, sha: published, evidence: { reason: "evidence_missing" } },
          });
          // A retry marker alone cannot replace the original publication receipt.
          const payload = failed.payload as Record<string, unknown>;
          const receipt = payload[publicationKey] as Record<string, unknown>;
          for (const invalid of [undefined, { ...receipt, published: false }, { ...receipt, headSha: base }]) {
            await store.updateTask(failed.id, { payload: { ...payload, [publicationKey]: invalid } });
            expect((await retry()).statusCode).toBe(409);
          }
          await store.updateTask(failed.id, { payload });
          expect(compare).toHaveBeenCalledOnce();
          compare.mockResolvedValueOnce({ diffs: [] });
          expect((await retry()).statusCode).toBe(409);
          expect(requests).toHaveLength(0);
        } else {
          expect(failed.payload).toMatchObject({ fixPreviewRetry: { taskId: approved.taskId, sha: published, evidence: {
            failedStage: "api", reason: "comparison_failed", fieldsMatch: false, totalMatches: true,
          } } });
        }
        if (agy && !compare) {
          expect((await retry({ agent: "codex" })).statusCode).toBe(400);
          expect((await retry({ model: "other" })).statusCode).toBe(400);
          const payload = failed.payload as Record<string, unknown>;
          const receipt = payload.substrateApprovedMrPublication as Record<string, unknown>;
          for (const invalid of [{ candidateTree: base }, { agyLine: 2 }, { approverUserId: 7 }]) {
            await store.updateTask(failed.id, { payload: { ...payload, substrateApprovedMrPublication: { ...receipt, ...invalid } } });
            expect((await retry()).statusCode).toBe(409);
          }
          await store.updateTask(failed.id, { payload });
          vi.spyOn(gitlabClient, "getProject").mockResolvedValueOnce({ id: 123, path_with_namespace: "other/project" });
          expect((await retry()).statusCode).toBe(409);
          vi.spyOn(gitlabClient, "getProjectMemberAccessLevel").mockResolvedValueOnce(20);
          expect((await retry()).statusCode).toBe(409);
          const bindings = await store.listCredentialBindingsForTargets([{ targetKind: "system" }]);
          vi.spyOn(store, "listCredentialBindingsForTargets").mockResolvedValueOnce(
            bindings.map(binding => ({ ...binding, id: "rebound-" + binding.id })));
          expect((await retry()).statusCode).toBe(409);
          expect(requests).toHaveLength(1);
        }
        const live = await getMergeRequest();
        getMergeRequest.mockResolvedValueOnce({ ...live, diff_refs: { ...live.diff_refs, head_sha: base } });
        expect((await retry()).statusCode).toBe(409);
        expect(requests).toHaveLength(compare ? 0 : 1);
        expect(await effect(approved.taskId)).toEqual({ stage: "pushed", source: "source-branch", headSha: published });
        const result = await retry();
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json()).toEqual({ status: "verified", taskId: approved.taskId });
        expect(queue.enqueueReportRetry).toHaveBeenCalledWith(approved.taskId, 0);
        await worker.processReportRetry(approved.taskId, new Date());
        const reported = await store.getTask(approved.taskId);
        expect(reported?.reportStatus, reported?.lastReportError).toBe("REPORTED");
        expect((await retry()).statusCode).toBe(409);
        expect(await head()).toBe(published);
        expect(queue.enqueue).toHaveBeenCalledTimes(2);
        if (compare) {
          expect(compare).toHaveBeenCalledTimes(3);
          expect(pushes).toEqual([published]);
        } else {
          expect(requests).toHaveLength(2);
          expect(requests.shift()).toEqual(requests[0]);
        }
      }
      const implementation = retryPreview ? (await store.getTask(approved.taskId))! : await run(approved.taskId);
      expect(implementation.status).toBe("COMPLETED");
      if (restart && !manual) expect(implementation.payload).toMatchObject({ mrRecovery: { automatic: true } });
      expect(pushes).toEqual([await head()]);
      if (!native && !agy) {
        expect(implementation.payload).toMatchObject({ mrPublication: { published: true, headSha: await head(), approverUserId: 79 } });
        expect(implementation.reportableHeadSha).toBe(await head());
      }
      expect(await effect(implementation.id)).toEqual(browser || pipeline
        ? { stage: "verified", source: browser ? "playwright" : "pipeline", headSha: await head() }
        : { stage: "pushed", source: "source-branch", headSha: await head() });
      expect(implementation).toMatchObject({ trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", approvalActor: { gitlabUserId: 79 },
        payload: { approvedPlan: { artifactId: artifact.id, planHash: artifact.planHash, approvalNoteId: "42" } } });
      expect(executePromptInContainer).toHaveBeenCalledTimes(native || agy ? 0 : 2);
      expect(start).toHaveBeenCalledTimes(native ? agy ? 1 : 2 : 0);
      if (agy) {
        await worker.processTask(approved.taskId);
        expect(await rerunTask({ sourceTask: implementation, config, store, queue, moduleRerunnable: () => undefined,
          options: { agent: "codex" } })).toMatchObject({ statusCode: 409 });
        expect(executePrompt).toHaveBeenCalledTimes(native ? 0 : 1);
        expect(pushes).toEqual([await head()]);
        expect(implementation.reportableHeadSha).toBe(await head());
        expect(implementation.payload).toMatchObject({ substrateApprovedMrPublication: {
          published: true, candidateTree: await git(root, "rev-parse", ref + "^{tree}"), planHash: artifact.planHash,
        } });
        expect(await git(root, "diff", "--name-only", base, ref)).toBe("sum.js");
        expect(await git(root, "log", "-1", "--format=%B", ref)).toContain(artifact.planHash);
        expect(JSON.stringify([implementation.payload, await store.getLogs(approved.taskId)])).not.toContain(accessToken);
      } else if (native) {
        expect(inputs.get(implementation.id)?.prompt).toContain(markdown);
        expect(inputs.get(implementation.id)?.prompt).not.toContain(accessToken);
        expect(implementation.reportableHeadSha).toBe(await head());
      }
      expect(await git(root, "rev-parse", "main", ref + "^")).toBe(base + "\n" + base);
      expect(await git(root, "show", ref + ":sum.js")).toBe(after);
      expect(await git(root, "show", "-s", "--format=%ae", ref)).toBe(approver.email);
      expect(await store.getMergeRequestLifecycle(123, 45)).toMatchObject({ headSha: await head() });
      if (browser) {
        if (retryPreview) expect(implementation.payload).toMatchObject({
          fixPreview: { evidence: { retry: true, versionMatch: true, fieldsMatch: true, totalMatches: true } },
        });
        expect(requests).toEqual([{ method: "POST", path: "/verify", body: { taskId: approved.taskId, projectId: 123, iid: 45,
          sourceBranch: source, sha: await head(), previewUrl: "https://preview.example/project-45/" } }]);
        expect(implementation.payload).toMatchObject({ fixPreview: { taskId: approved.taskId, sha: await head(), source: "playwright", count: 2 } });
        expect(reportSuccess.mock.calls.at(-1)?.[2]?.footerLines).toContainEqual(expect.stringContaining("复验通过 2 项"));
        expect(gitlabClient.listPipelineJobsWithArtifacts).not.toHaveBeenCalled();
        if (previewDir) {
          const approvedPreview = await preview("APPROVED");
          expect(approvedPreview).toEqual(pendingPreview);
          expect(await git(root, "rev-parse", ref + "^{tree}")).toBe(approvedPreview.candidateTree);
          expect(await git(root, "diff", "--numstat", base, ref)).toBe("1\t1\tsum.js");
          const bound = (await store.getMergeRequestPlanArtifact(artifact.id))!;
          expect(bound).toMatchObject({ approvalActor: { gitlabUserId: approver.id }, implementationTaskId: approved.taskId,
            approvalNoteId: "42", planHash: artifact.planHash });
          const strict = await app.inject({ url: "/api/tasks/" + approved.taskId + "?expectedBackend=" + backend });
          expect(strict.statusCode).toBe(409);
          const receipt = { source: process.env.GITHUB_SHA, backend, base, ...approvedPreview, generation: artifact.generation,
            projectId: artifact.projectId, mergeRequest: artifact.mergeRequestIid, sourceBranch: source, path: proposal.path,
            plan: plan.id, artifactId: artifact.id, planHash: bound.planHash, approvalNoteId: bound.approvalNoteId,
            approver: bound.approvalActor!.gitlabUserId, implementation: approved.taskId, publisher: "server",
            beforeApproval: { pushes: 0, observer: "developer_access_required" }, pushes: pushes.length, head: await head(),
            authorIsApprover: true, strictBackendStatus: strict.statusCode, executionBackend: strict.json().execution.backend,
            effect: await effect(approved.taskId), previewRequests: requests.length,
            synthetic: ["GitLab webhook and permissions", "runner handoff", "local Git ref", "preview verifier"] };
          await writeFile(join(previewDir, "agy-preview-" + backend + ".json"), JSON.stringify(receipt, null, 2));
        }
      } else if (pipeline) {
        expect(implementation.payload).toMatchObject({ fixPreview: { taskId: approved.taskId, sha: await head(), pipelineId: 1234, count: 1 } });
        expect(gitlabClient.getPipelineTestReport).toHaveBeenCalledTimes(1);
        expect(gitlabClient.getPipelineTestReport).toHaveBeenCalledWith(123, 1234, expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(reportSuccess.mock.calls.at(-1)?.[2]?.footerLines).toContainEqual(expect.stringContaining(await head()));
      } else {
        expect(gitlabClient.listPipelineJobsWithArtifacts).not.toHaveBeenCalled();
      }
      expect(reportSuccess).toHaveBeenCalledTimes(2);
      if (retained) {
        // The next native write must pin the newly published head, even
        // after Docker handled the implementation on this same generation.
        const published = await head();
        const next = await post({ ...reviewSuggestionPayload({
          note: native ? "/ci-rebase" : "/ci-commits", noteId: 43, mergeRequestPatch: { last_commit: { id: published } },
        }), user: approver });
        const pending = (await store.getTask(next.taskId))!;
        expect(pending).toMatchObject({ ...docker, trigger: native ? "CI_REBASE" : "CI_COMMITS", headSha: published });
        expect(dispatcher.requiresRebase(pending)).toBe(true);
        expect(dispatcher.supports(pending)).toBe(false);
        const claimed = await store.claimProcessTask({
          taskId: next.taskId, runOwner: "native", workerPhase: "PREPARING", substrateReview: true,
          now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(),
        });
        expect(dispatcher.supports(claimed!)).toBe(true);
        expect(await store.getMergeRequestLifecycle(123, 45)).toMatchObject({ ...docker, headSha: published });
      }
    } finally {
      verifier.close();
      vi.restoreAllMocks();
      await app.close();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("GitLab comment delivery", () => {
  it.each(["issue", "merge_request"] as const)("resumes a parked %s approval and retry after reservation exactly once", async target => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const mr = target === "merge_request";
    const source = await store.createTask(mr ? createReviewInput({
      trigger: "MR_FIX_PLAN", headSha: "sha-from-payload", generation: 1,
    }) : createIssuePlanTaskInput());
    await store.updateTask(source.id, { status: "COMPLETED" });
    const common = {
      taskId: source.id, projectId: 123, planHash: "plan-sha", sourcePath: "/tmp/fixture/plan.md",
      sourceTokenHash: "fixture", publicSourceUrl: "https://robot.example/plan.md",
      plannotatorUrl: "https://plannotator.example/plan", plannotatorJson: { url: "https://plannotator.example/plan" },
    };
    const artifact = mr ? await store.createMergeRequestPlanArtifact({
      ...common, mergeRequestIid: 45, headSha: "sha-from-payload", generation: 1, sourceBranch: "feature", targetBranch: "main",
    }) : await store.createIssuePlanArtifact({ ...common, issueIid: 7 });
    const read = () => mr ? store.getMergeRequestPlanArtifact(artifact.id) : store.getIssuePlanArtifact(artifact.id);
    const write = vi.fn(async () => ({ id: 901 }));
    const app = await createServerApp({
      config: { ...createConfig(), webhookInbox: { maxAttempts: 3, pollIntervalMs: 60_000, baseDelayMs: 2, maxDelayMs: 4 } },
      store, queue, runner: {} as DockerAgentRunner, gitlabClient: {
        getMergeRequest: async () => ({ sha: "sha-from-payload", state: "opened" }),
        createIssueNote: write, createMergeRequestNote: write,
      },
    });
    try {
      for (const [index, noteId] of [741, 742].entries()) {
        const payload = mr ? reviewNotePayload("/plan approve") : issuePlanNotePayload("/plan approve");
        payload.object_attributes!.id = noteId;
        const post = (body = payload) => app.inject({ method: "POST", url: "/gitlab/webhook", payload: body });
        const conflict = Object.assign(new Error("fixture conflict"), { code: "P2034" });
        const before = await read();
        if (index === 0) {
          if (mr) vi.spyOn(store, "approveMergeRequestPlanArtifact").mockRejectedValueOnce(conflict);
          else vi.spyOn(store, "approveIssuePlanArtifact").mockRejectedValueOnce(conflict);
        } else {
          if (mr) vi.spyOn(store, "retryMergeRequestPlanArtifactImplementation").mockRejectedValueOnce(conflict);
          else vi.spyOn(store, "retryIssuePlanArtifactImplementation").mockRejectedValueOnce(conflict);
        }
        expect((await post()).statusCode).toBe(202);
        const reservations = (await store.listTasks()).filter(task => task.status === "PENDING");
        expect(reservations).toHaveLength(1);
        const taskId = reservations[0]!.id;
        expect((await post({ ...payload, user: { id: 8, username: "other" } })).json()).toMatchObject({ status: "duplicate" });
        expect(await read()).toEqual(before);
        expect(queue.enqueue).toHaveBeenCalledTimes(index);
        await vi.waitFor(async () => {
          await app.webhookInbox.tick();
          expect(await read()).toMatchObject({ approvalStatus: "APPROVED", implementationTaskId: taskId,
            approvalNoteId: String(noteId), approvalActor: { gitlabUserId: 7 } });
        });
        expect(queue.enqueue).toHaveBeenCalledWith(taskId);
        await store.updateTask(taskId, { status: "FAILED", completedAt: new Date().toISOString() });
        expect((await post()).json()).toMatchObject({ status: "duplicate", taskId });
        expect(queue.enqueue).toHaveBeenCalledTimes(index + 1);
        expect(await store.listTasks()).toHaveLength(index + 2);
      }
      expect(write).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("checks Reporter access on the requested project before reading the trace", async () => {
    const store = new InMemoryStore();
    const user = { id: 42, username: "reader", scopes: ["api"], accessToken: "fixture",
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const hasProjectAccess = vi.fn(async () => false);
    const app = await createServerApp({
      config: createConfig(), store, queue: createQueue(), runner: {} as DockerAgentRunner,
      userAuth: { enabled: true, authenticate: async () => user, authenticateUserId: async () => user,
        hasProjectAccess } as unknown as Parameters<typeof createServerAppBase>[0]["userAuth"],
    });
    try {
      const lookup = vi.spyOn(store, "listAuditEvents");
      const response = await app.inject({ method: "GET", url: "/api/projects/123/gitlab-notes/741" });
      expect(response.statusCode).toBe(404);
      expect(hasProjectAccess).toHaveBeenCalledWith(user, 123, 20);
      expect(lookup).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each(["issue", "merge_request"] as const)("traces a %s command through its status note without exposing comment text", async target => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const write = vi.fn(async () => ({ id: 900 }));
    const app = await createServerApp({
      config: { ...createConfig(), webhookSecret: "synthetic-token" }, store, queue, runner: {} as DockerAgentRunner,
      gitlabClient: { getMergeRequest: async () => ({ state: "opened", sha: "sha-from-payload" }),
        createIssueNote: write, createMergeRequestNote: write },
    });
    const privateText = "synthetic-private-feedback";
    const payload = target === "issue" ? issuePlanNotePayload(`/plan revise ${privateText}`) : reviewNotePayload(`/fix ${privateText}`);
    payload.object_attributes!.id = 741;
    const post = (input = payload, token = "synthetic-token") => app.inject({
      method: "POST", url: "/gitlab/webhook", payload: input, headers: { "x-gitlab-token": token },
    });
    const trace = (projectId = 123) => app.inject({ method: "GET", url: `/api/projects/${projectId}/gitlab-notes/741` });
    try {
      expect((await post(payload, "invalid")).statusCode).toBe(401);
      expect((await trace()).statusCode).toBe(404);
      const first = (await post()).json<{ status: string; taskId: string }>();
      expect(first.status).toBe("queued");
      expect((await post()).json()).toMatchObject({ status: "duplicate", taskId: first.taskId });
      await store.updateTask(first.taskId, { status: "COMPLETED", statusNoteId: "987", statusNoteState: "CREATED", reportStatus: "REPORTED" });
      expect((await post()).json()).toMatchObject({ taskId: first.taskId });
      await store.enqueueWebhookInboxEntry({ eventKind: "verified:note", projectId: 123, payload,
        lastError: "synthetic conflict", nextAttemptAt: new Date(0).toISOString() });
      await app.webhookInbox.tick();
      expect(queue.enqueue).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
      expect((await trace(456)).statusCode).toBe(404);
      await post({ ...payload, project: { id: 456, path_with_namespace: "group/other" },
        object_attributes: { id: 741, note: `/unrecognized ${privateText}` } });
      const other = (await trace(456)).json<{ tasks: unknown[]; events: { result: string }[] }>();
      expect(other.tasks).toEqual([]);
      expect(other.events.map(event => event.result)).toContain("ignored:unknown_command");
      const response = (await trace()).json<{ tasks: unknown[]; events: { result: string }[] }>();
      expect(response.tasks).toEqual([expect.objectContaining({
        id: first.taskId, status: "COMPLETED", statusNoteState: "CREATED", statusNoteId: "987", reportStatus: "REPORTED",
      })]);
      expect(response.events.map(event => event.result)).toEqual(expect.arrayContaining([
        "received", target === "issue" ? "matched:plan_revise" : "matched:fix", "queued", "duplicate", "replayed",
      ]));
      const serialized = JSON.stringify([response, other, await store.listAuditEvents({ actions: ["gitlab_note"] })]);
      expect(serialized).not.toContain(privateText);
      expect(serialized).not.toContain("synthetic-token");
    } finally { await app.close(); }
  });

  it.each(["issue", "merge_request"] as const)("pins a %s approval to its original plan and only retries on a new comment", async target => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const write = vi.fn(async () => ({ id: 901 }));
    const app = await createServerApp({
      config: createConfig(), store, queue, runner: {} as DockerAgentRunner,
      gitlabClient: { getMergeRequest: async () => ({ state: "opened", sha: "sha-from-payload" }),
        createIssueNote: write, createMergeRequestNote: write },
    });
    const approve = async (id: number) => {
      const payload = target === "issue" ? issuePlanNotePayload() : reviewNotePayload("/plan approve");
      payload.object_attributes!.id = id;
      return (await app.inject({ method: "POST", url: "/gitlab/webhook", payload })).json<{
        status: string; taskId: string; reason?: string; retried?: boolean;
      }>();
    };
    const publish = async (planHash: string) => {
      const task = await store.createTask(target === "issue" ? createIssuePlanTaskInput()
        : createReviewInput({ trigger: "MR_FIX_PLAN", generation: 1, headSha: "sha-from-payload" }));
      await store.updateTask(task.id, { status: "COMPLETED" });
      const input = { taskId: task.id, projectId: 123, planHash, sourcePath: "/tmp/plan.md", sourceTokenHash: planHash,
        publicSourceUrl: "https://robot.example/plans/source.md", plannotatorUrl: "https://plannotator.example/a/plan" };
      return target === "issue" ? store.createIssuePlanArtifact({ ...input, issueIid: 7 })
        : store.createMergeRequestPlanArtifact({ ...input, mergeRequestIid: 45, headSha: "sha-from-payload",
            generation: 1, sourceBranch: "feature", targetBranch: "main" });
    };
    try {
      expect(await approve(801)).toMatchObject({ reason: "missing_plan" });
      await publish("first");
      expect(await approve(801)).toMatchObject({ reason: "stale_plan" });
      const first = await approve(802);
      expect(first.status).toBe("queued");
      await store.updateTask(first.taskId, { status: "FAILED" });
      expect(await approve(802)).toMatchObject({ status: "duplicate", taskId: first.taskId });
      const retry = await approve(803);
      expect(retry).toMatchObject({ status: "queued", retried: true });
      expect(retry.taskId).not.toEqual(first.taskId);
      await store.updateTask(retry.taskId, { status: "COMPLETED" });
      await new Promise(resolve => setTimeout(resolve, 5));
      const newer = await publish("second");
      expect(await approve(802)).toMatchObject({ reason: "stale_plan" });
      expect(await approve(803)).toMatchObject({ reason: "stale_plan" });
      expect((await store.listPendingPlanArtifacts()).map(item => item.artifact.id)).toEqual([newer.id]);
      expect(queue.enqueue).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });
});

describe("webhook async preparation", () => {
  it.each([
    [1, "ci-agent-mr-123-45"],
    [2, "ci-agent-mr-123-45-g2"],
  ] as const)("starts a Docker /fix plan on a containerless MR in generation %i", async (generation, containerName) => {
    const store = new InMemoryStore();
    const headSha = "sha-from-payload";
    // Substrate establishes the MR lifecycle without a Docker container or checkout.
    await store.upsertMergeRequestLifecycle({
      projectId: 123, mergeRequestIid: 45, generation, headSha, status: "OPEN", containerId: "", workspacePath: "",
    });
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, {
      perAgent: { opencode: { model: "fixture/model" } },
    });
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async () => 0),
      stopPersistentContainer: vi.fn(),
    } as unknown as DockerAgentRunner;
    const app = await createServerApp({
      config: createConfig(), store, runner, queue: createQueue(),
      gitlabClient: { getMergeRequest: vi.fn(async () => ({ sha: headSha, state: "opened" })) },
    });
    try {
      const response = await app.inject({
        method: "POST", url: "/gitlab/webhook",
        payload: reviewNotePayload("/fix --agent opencode --no-inherit-context Handle an empty list"),
      });
      const { taskId } = response.json<{ taskId: string }>();
      expect(await store.getTask(taskId)).toMatchObject({ trigger: "MR_FIX_PLAN", agent: "opencode", generation });
      const workspacePath = "/tmp/ci-agent/" + containerName;
      const worker = await createEnforceWorker(store, createConfig(), runner, undefined, {
        workspaceProvider: {
          prepareMergeRequest: async () => ({ workspacePath, headSha }),
          prepareIssue: vi.fn(), discardIssueWorkspace: vi.fn(), isWorkspaceDirty: vi.fn(async () => false),
        },
      });
      await worker.processTask(taskId);
      expect(runner.ensurePersistentContainer).toHaveBeenCalledWith(expect.objectContaining({ containerName }));
      expect(runner.executePromptInContainer).toHaveBeenCalledWith(expect.objectContaining({ containerName }), expect.any(Object));
      const location = { containerId: containerName, workspacePath, generation };
      expect(await store.getTask(taskId)).toMatchObject({ status: "COMPLETED", ...location });
      expect(await store.getMergeRequestLifecycle(123, 45)).toMatchObject({ status: "OPEN", ...location });
    } finally {
      await app.close();
    }
  });

  it("queues an assigned MR task without running Git or Docker before acknowledgement", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect((await store.getTask(body.taskId))?.workspacePath).toBeUndefined();

    await app.close();
  });

  it("queues an MR task when reviewer-mode payload already lists the bot reviewer", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "reviewer-mode-note"),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
    });
    const payload = assignedMergeRequestPayload();
    delete payload.changes;
    payload.reviewers = [{ username: "labmate" }];

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(statusReporter.reportQueued).toHaveBeenCalledWith(
        expect.objectContaining({ id: body.taskId, trigger: "MR_ASSIGNED_REVIEW" }),
      )
    );
    await vi.waitFor(async () => {
      expect(await store.getTask(body.taskId)).toMatchObject({
        statusNoteId: "reviewer-mode-note",
        statusNoteState: "CREATED",
      });
    });

    await app.close();
  });

  describe("automatic re-review only for MR updates with new commits or a newly added bot reviewer", () => {
    async function postAfterFailedReview(patch: (payload: GitLabWebhookPayload) => void, seedFailedReview = true) {
      const store = new InMemoryStore();
      if (seedFailedReview) {
        const failed = await store.createTask(createReviewInput({ headSha: "sha-0" }));
        await store.updateTask(failed.id, { status: "FAILED", completedAt: new Date().toISOString() });
      }
      const queue = createQueue();
      const app = await createServerApp({
        config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
        store,
        queue,
        runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      });
      const payload = assignedMergeRequestPayload();
      delete payload.changes;
      payload.reviewers = [{ username: "labmate" }];
      payload.object_attributes!.last_commit = { id: "sha-2" };
      patch(payload);
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
      const body = response.json<{ status: string; reason?: string; taskId?: string }>();
      const tasks = await store.listTasks();
      const audits = await store.listAuditEvents({ projectId: 123 });
      await app.close();
      return { body, tasks, audits, queue };
    }

    it.each([
      ["assignee", { assignees: { previous: [], current: [{ username: "alice" }] } }],
      ["title", { title: { previous: "Add feature", current: "Add feature (v2)" } }],
      ["labels", { labels: { previous: [], current: [{ title: "kind/bug" }] } }],
      ["description", { description: { previous: "a", current: "b" } }],
    ])("ignores an update that only changes the %s after a failed review, though the head differs", async (_name, changes) => {
      const run = await postAfterFailedReview((payload) => { payload.changes = changes; });
      expect(run.body).toMatchObject({ status: "ignored", reason: "no_new_commits_or_bot_assignment" });
      expect(run.tasks).toHaveLength(1);
      expect(run.queue.enqueue).not.toHaveBeenCalled();
      expect(run.audits.some((event) => event.action === "assign_review" && event.result === "ignored")).toBe(true);
    });

    it("reruns the review for an update that pushed new commits", async () => {
      const run = await postAfterFailedReview((payload) => {
        payload.object_attributes!.oldrev = "sha-0";
        payload.changes = { title: { previous: "a", current: "b" } };
      });
      expect(run.body.status).toBe("queued");
      expect(run.tasks).toHaveLength(2);
      expect(run.queue.enqueue).toHaveBeenCalledWith(run.body.taskId);
    });

    it("reruns the review when the bot is added back as reviewer", async () => {
      const run = await postAfterFailedReview((payload) => {
        payload.changes = { reviewers: { previous: [{ username: "alice" }], current: [{ username: "alice" }, { username: "labmate" }] } };
      });
      expect(run.body.status).toBe("queued");
      expect(run.tasks).toHaveLength(2);
    });

    // GitLab 18.11.9's delivery for "Re-request review" on the bot (a previous review, email redacted).
    function reRequest(payload: GitLabWebhookPayload) {
      payload.changes = {
        updated_at: { previous: "2026-11-23 17:20:00 +0800", current: "2026-11-23 17:21:00 +0800" },
        reviewers: {
          previous: [{ id: 1126, name: "dev-agent-bot", username: "labmate", email: "[REDACTED]", state: "unreviewed", re_requested: false }],
          current: [{ id: 1126, name: "dev-agent-bot", username: "labmate", email: "[REDACTED]", state: "unreviewed", re_requested: true }],
        },
      };
      payload.reviewers = [{ id: 1126, username: "labmate", state: "unreviewed", re_requested: true } as never];
    }

    it("reruns the review when the bot's review is re-requested from GitLab's Reviewer panel", async () => {
      const run = await postAfterFailedReview(reRequest);
      expect(run.body.status).toBe("queued");
      expect(run.tasks).toHaveLength(2);
    });

    it("reruns a re-requested review even on a head already reviewed, like /review", async () => {
      const store = new InMemoryStore();
      const reviewed = await store.createTask(createReviewInput({ headSha: "sha-2", generation: 1 }));
      await store.updateTask(reviewed.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
      await store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 45, generation: 1, status: "OPEN",
        containerId: "", workspacePath: "", headSha: "sha-2", lastReviewedSha: "sha-2" });
      const queue = createQueue();
      const app = await createServerApp({
        config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
        store,
        queue,
        runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      });
      const post = async (patch: (payload: GitLabWebhookPayload) => void) => {
        const payload = assignedMergeRequestPayload();
        delete payload.changes;
        payload.reviewers = [{ username: "labmate" }];
        payload.object_attributes!.last_commit = { id: "sha-2" };
        patch(payload);
        return (await app.inject({ method: "POST", url: "/gitlab/webhook", payload })).json<{ status: string; reason?: string; taskId?: string }>();
      };
      // A plain reviewer list event on the reviewed head stays ignored ...
      expect(await post((payload) => { payload.changes = { reviewers: { previous: [], current: [{ username: "labmate" }] } }; }))
        .toMatchObject({ status: "ignored", reason: "head_sha_already_reviewed" });
      // ... the re-request reruns it.
      const body = await post(reRequest);
      await app.close();
      expect(body.status).toBe("queued");
      expect(await store.getTask(body.taskId!)).toMatchObject({ trigger: "MR_ASSIGNED_REVIEW", headSha: "sha-2", rerunReason: "review_re_requested" });
    });

    it("still starts the first review on any update when the MR has never had an automatic review", async () => {
      const run = await postAfterFailedReview((payload) => {
        payload.changes = { assignees: { previous: [], current: [{ username: "alice" }] } };
      }, false);
      expect(run.body.status).toBe("queued");
      expect(run.tasks).toEqual([expect.objectContaining({ trigger: "MR_ASSIGNED_REVIEW", headSha: "sha-2" })]);
    });
  });

  it("queues a self-review task for a bot-authored MR when the bot reviewer event is emitted by the bot", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
        reviewers: [{ username: "labmate" }],
      })),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    payload.user = { username: "labmate" };
    delete payload.changes;
    payload.changes = { reviewers: { current: [{ username: "labmate" }] } };

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "MR_ASSIGNED_REVIEW",
      rerunReason: "assigned_to_bot",
      headSha: "sha-1",
    });

    await app.close();
  });

  it("ignores bot self-review when MR authorship cannot be proven as the bot", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "alice" },
        reviewers: [{ username: "labmate" }],
      })),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    payload.user = { username: "labmate" };
    delete payload.changes;
    payload.changes = { reviewers: { current: [{ username: "labmate" }] } };

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toEqual({ status: "ignored" });
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it("ignores generic bot MR updates even when the bot remains reviewer", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    payload.user = { username: "labmate" };
    delete payload.changes;
    payload.reviewers = [{ username: "labmate" }];

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toEqual({ status: "ignored" });
    expect(gitlabClient.getMergeRequest).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("queues an MR auto-fix task for a human review comment", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
        web_url: "https://gitlab.example/group/project/-/merge_requests/45",
      })),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload(),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body).toMatchObject({ status: "queued" });
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-api",
      mergeRequest: expect.objectContaining({ iid: 45 }),
      payload: expect.objectContaining({
        autoFix: expect.objectContaining({
          source: expect.objectContaining({
            kind: "discussion",
            discussionId: "discussion-1",
            noteId: "987",
            noteBody: "请处理这个边界情况。",
            authorUsername: "alice",
          }),
        }),
      }),
    });
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("ignores MR auto-fix comments without looking up the MR when MR auto-fix is not enabled", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
    };
    const autoFixDecider = {
      decide: vi.fn<MergeRequestAutoFixDecider["decide"]>(),
    };
    const app = await createServerApp({
      config: { ...createConfig(), webhookSecret: "test-token" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      autoFixDecider,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload({
        noteType: "Note",
        discussionId: null,
        resolvable: null,
        resolved: null,
      }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toEqual({ status: "ignored" });
    expect(gitlabClient.getMergeRequest).not.toHaveBeenCalled();
    expect(autoFixDecider.decide).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it("queues a review follow-up with the replying user as trigger actor", async () => {
    // A human reply in the bot's review discussion is an explicit trigger: both
    // the preflight and the stored row must carry the actor, or the worker gate
    // resolves `actorless` and only sees system bindings.
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-api", author: { username: "labmate" } })),
      getUserByUsername: vi.fn(async () => ({ id: 7, username: "alice" })),
    };
    const preflightIntents: LaunchIntent[] = [];
    const launchGate: TaskLaunchGate = {
      resolvePreferredAgent: vi.fn(async (): Promise<AgentName | undefined> => undefined),
      preflight: vi.fn(async (intent: LaunchIntent): Promise<PreflightResult> => {
        preflightIntents.push(intent);
        return { admit: true, payload: {} };
      }),
    };
    const app = await createServerApp({
      config: { ...createConfig(), webhookSecret: "test-token" },
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
      launchGate,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload(),
    });

    const body = response.json<{ status: string; taskId: string }>();
    expect(body).toMatchObject({ status: "queued" });
    expect(gitlabClient.getUserByUsername).toHaveBeenCalledWith("alice");
    expect(preflightIntents).toEqual([
      expect.objectContaining({
        trigger: "MR_FIX_PLAN",
        triggerActor: expect.objectContaining({ gitlabUserId: 7, username: "alice" }),
      }),
    ]);
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "MR_FIX_PLAN",
      triggerActor: { gitlabUserId: 7, username: "alice" },
      payload: expect.objectContaining({
        mrFixPlan: expect.objectContaining({
          source: expect.objectContaining({ kind: "review_followup", authorUsername: "alice" }),
        }),
      }),
    });

    await app.close();
  });

  it("queues an MR auto-fix task for a discussion-note reply", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload({ noteType: "DiscussionNote" }),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body).toMatchObject({ status: "queued" });
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "MR_FIX_PLAN",
      payload: expect.objectContaining({
        autoFix: expect.objectContaining({
          source: expect.objectContaining({ kind: "discussion", discussionId: "discussion-1" }),
        }),
      }),
    });

    await app.close();
  });

  it("ignores MR auto-fix comments when the lightweight decision says no fix is needed", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
    };
    const autoFixDecider = {
      decide: vi.fn<MergeRequestAutoFixDecider["decide"]>(async () => ({
        shouldFix: false,
        shouldSupersedeActiveFix: false,
        reason: "ordinary discussion",
      })),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      autoFixDecider,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload({
        noteType: "Note",
        discussionId: null,
        resolvable: null,
        resolved: null,
        note: "看起来没问题，我只是确认一下。",
      }),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; reason: string; decisionReason: string; taskId: string }>();
    expect(body).toMatchObject({
      status: "ignored",
      reason: "auto_fix_decision_no_fix",
      decisionReason: "ordinary discussion",
    });
    expect(autoFixDecider.decide).toHaveBeenCalledWith(expect.objectContaining({
      headSha: "sha-from-api",
      source: expect.objectContaining({
        noteBody: "看起来没问题，我只是确认一下。",
        authorUsername: "alice",
      }),
      activeAutoFixTasks: [],
    }));
    expect(queue.enqueue).not.toHaveBeenCalled();
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "MR_AUTO_FIX",
      status: "IGNORED",
      reportStatus: "SUPPRESSED",
      payload: expect.objectContaining({
        autoFix: expect.objectContaining({
          ignoredReason: "auto_fix_decision_no_fix",
          source: expect.objectContaining({
            kind: "note",
            noteBody: "看起来没问题，我只是确认一下。",
          }),
        }),
      }),
    });
    expect(await store.listTasks()).toHaveLength(1);

    await app.close();
  });

  it("keeps the active MR auto-fix when the lightweight decision says not to interrupt it", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const previous = await store.createTask(createMrAutoFixInput());
    await store.updateTask(previous.id, {
      statusNoteId: "987654321012",
      statusNoteState: "CREATED",
    });
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
      deleteMergeRequestNote: vi.fn(async () => undefined),
    };
    const autoFixDecider = {
      decide: vi.fn<MergeRequestAutoFixDecider["decide"]>(async () => ({
        shouldFix: true,
        shouldSupersedeActiveFix: false,
        reason: "active fix already covers it",
      })),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      autoFixDecider,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload({
        noteType: "Note",
        discussionId: null,
        resolvable: null,
        resolved: null,
        note: "这个补充说明不需要打断当前修复。",
      }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string; decisionReason: string; activeTaskIds: string[] }>()).toEqual({
      status: "ignored",
      reason: "auto_fix_decision_keep_active_fix",
      decisionReason: "active fix already covers it",
      activeTaskIds: [previous.id],
    });
    expect(autoFixDecider.decide).toHaveBeenCalledWith(expect.objectContaining({
      activeAutoFixTasks: [expect.objectContaining({
        id: previous.id,
        status: "PENDING",
        source: expect.objectContaining({
          kind: "discussion",
          discussionId: "discussion-1",
        }),
      })],
    }));
    expect(gitlabClient.deleteMergeRequestNote).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.getTask(previous.id)).toMatchObject({
      status: "PENDING",
      statusNoteId: "987654321012",
      statusNoteState: "CREATED",
    });
    expect(await store.listTasks()).toHaveLength(1);

    await app.close();
  });

  it("supersedes the previous active MR auto-fix task for duplicate comment triggers", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = reviewSuggestionPayload();

    const first = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });
    const second = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const firstBody = first.json<{ taskId: string }>();
    const secondBody = second.json<{ status: string; taskId: string; supersededTaskIds: string[] }>();
    expect(secondBody).toMatchObject({
      status: "queued",
      supersededTaskIds: [firstBody.taskId],
    });
    expect(secondBody.taskId).not.toBe(firstBody.taskId);
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
    expect(await store.getTask(firstBody.taskId)).toMatchObject({ status: "SUPERSEDED" });
    expect(await store.listTasks()).toHaveLength(2);

    await app.close();
  });

  it("aggregates comment-triggered MR auto-fix work during the debounce window", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
    };
    const app = await createServerApp({
      config: { ...createReviewFollowupConfig(), mrAutoFixDebounceMs: 10_000 },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    try {
      const first = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        headers: reviewFollowupHeaders(),
        payload: reviewSuggestionPayload({ discussionId: "discussion-1", noteId: "987" }),
      });
      const second = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        headers: reviewFollowupHeaders(),
        payload: reviewSuggestionPayload({ discussionId: "discussion-2", noteId: "988", note: "还有这个点也一起修。" }),
      });

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      const firstBody = first.json<{ taskId: string }>();
      const secondBody = second.json<{ status: string; taskId: string; deduped: boolean; supersededTaskIds: string[] }>();
      expect(secondBody).toEqual({
        status: "queued",
        taskId: firstBody.taskId,
        deduped: true,
        supersededTaskIds: [],
      });
      expect(queue.enqueue).toHaveBeenNthCalledWith(1, firstBody.taskId, {
        delayMs: expect.any(Number),
      });
      expect(queue.enqueue).toHaveBeenNthCalledWith(2, firstBody.taskId, {
        delayMs: expect.any(Number),
      });
      expect((queue.enqueue as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.delayMs).toBeGreaterThan(0);
      expect((queue.enqueue as ReturnType<typeof vi.fn>).mock.calls[1]?.[1]?.delayMs).toBeGreaterThan(0);
      expect(await store.listTasks()).toHaveLength(1);
      const task = await store.getTask(firstBody.taskId);
      const debounceUntil = isRecord(task?.payload) && isRecord(task.payload["autoFix"])
        ? task.payload["autoFix"]["debounceUntil"]
        : undefined;
      expect(typeof task?.processAfter).toBe("string");
      expect(debounceUntil).toBe(task?.processAfter);
      await expect(store.getTask(firstBody.taskId)).resolves.toMatchObject({
        trigger: "MR_FIX_PLAN",
        processAfter: expect.any(String),
        payload: expect.objectContaining({
          autoFix: expect.objectContaining({
            source: expect.objectContaining({ discussionId: "discussion-2", noteId: "988" }),
            sources: [
              expect.objectContaining({ discussionId: "discussion-1", noteId: "987" }),
              expect.objectContaining({ discussionId: "discussion-2", noteId: "988" }),
            ],
            debounceUntil: expect.any(String),
          }),
        }),
      });
    } finally {
      await app.close();
    }
  });

  it("queues question-shaped unresolved inline review comments without the lightweight decider", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
    };
    const autoFixDecider = {
      decide: vi.fn<MergeRequestAutoFixDecider["decide"]>(async () => ({
        shouldFix: false,
        shouldSupersedeActiveFix: false,
        reason: "ordinary question",
      })),
    };
    const app = await createServerApp({
      config: { ...createReviewFollowupConfig(), mrAutoFixDebounceMs: 10_000 },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      autoFixDecider,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        headers: reviewFollowupHeaders(),
        payload: reviewSuggestionPayload({
          noteId: "745571",
          discussionId: "discussion-question",
          note: "这里需要返回上一层吗",
          position: {
            new_path: "src/apps/csp/views/serving/ServingDetail.vue",
            new_line: 66,
          },
        }),
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; taskId: string }>();
      expect(body.status).toBe("queued");
      expect(autoFixDecider.decide).not.toHaveBeenCalled();
      await expect(store.getTask(body.taskId)).resolves.toMatchObject({
        trigger: "MR_FIX_PLAN",
        payload: expect.objectContaining({
          autoFix: expect.objectContaining({
            source: expect.objectContaining({
              noteId: "745571",
              noteBody: "这里需要返回上一层吗",
              filePath: "src/apps/csp/views/serving/ServingDetail.vue",
              line: 66,
            }),
          }),
        }),
      });
    } finally {
      await app.close();
    }
  });

  it("aggregates simultaneous unresolved inline review comments during the debounce window", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
    };
    const app = await createServerApp({
      config: { ...createReviewFollowupConfig(), mrAutoFixDebounceMs: 10_000 },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    try {
      const responses = await Promise.all([
        app.inject({
          method: "POST",
          url: "/gitlab/webhook",
          headers: reviewFollowupHeaders(),
          payload: reviewSuggestionPayload({
            noteId: "745571",
            discussionId: "discussion-1",
            note: "这里需要返回上一层吗",
          }),
        }),
        app.inject({
          method: "POST",
          url: "/gitlab/webhook",
          headers: reviewFollowupHeaders(),
          payload: reviewSuggestionPayload({
            noteId: "745572",
            discussionId: "discussion-2",
            note: "能这么`??`吗？",
          }),
        }),
        app.inject({
          method: "POST",
          url: "/gitlab/webhook",
          headers: reviewFollowupHeaders(),
          payload: reviewSuggestionPayload({
            noteId: "745573",
            discussionId: "discussion-3",
            note: "边缘case，用一个“文本模型”，也能进入图片模型体验页面中",
          }),
        }),
      ]);

      for (const response of responses) {
        expect(response.statusCode).toBe(200);
      }
      const taskIds = responses.map((response) => response.json<{ taskId: string }>().taskId);
      expect(new Set(taskIds).size).toBe(1);
      expect(await store.listTasks()).toHaveLength(1);
      await expect(store.getTask(taskIds[0]!)).resolves.toMatchObject({
        trigger: "MR_FIX_PLAN",
        processAfter: expect.any(String),
        payload: expect.objectContaining({
          autoFix: expect.objectContaining({
            source: expect.objectContaining({ noteId: expect.stringMatching(/^74557[123]$/) }),
            sources: expect.arrayContaining([
              expect.objectContaining({ noteId: "745571" }),
              expect.objectContaining({ noteId: "745572" }),
              expect.objectContaining({ noteId: "745573" }),
            ]),
          }),
        }),
      });
      const task = await store.getTask(taskIds[0]!);
      const sources = isRecord(task?.payload) && isRecord(task.payload["autoFix"]) && Array.isArray(task.payload["autoFix"]["sources"])
        ? task.payload["autoFix"]["sources"]
        : [];
      expect(sources).toHaveLength(3);
    } finally {
      await app.close();
    }
  });

  it("deletes the previous MR auto-fix status note before queueing a replacement", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const previous = await store.createTask(createMrAutoFixInput());
    await store.updateTask(previous.id, {
      status: "RUNNING",
      runOwner: "worker-a",
      runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
      workerPhase: "EXECUTING",
      statusNoteId: "987654321012",
      statusNoteState: "CREATED",
    });
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
      cancelTask: vi.fn(async () => undefined),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
      deleteMergeRequestNote: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload(),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; supersededTaskIds: string[] }>();
    expect(body).toMatchObject({
      status: "queued",
      supersededTaskIds: [previous.id],
    });
    expect(gitlabClient.deleteMergeRequestNote).toHaveBeenCalledWith({
      projectId: 123,
      mergeRequestIid: 45,
      noteId: "987654321012",
    });
    const previousAfter = await store.getTask(previous.id);
    expect(previousAfter).toMatchObject({
      status: "SUPERSEDED",
      statusNoteId: undefined,
      statusNoteState: undefined,
      reportStatus: "SUPPRESSED",
    });
    expect(previousAfter?.runOwner).toBeUndefined();
    expect(previousAfter?.runClaimUntil).toBeUndefined();
    expect(previousAfter?.workerPhase).toBeUndefined();
    expect(runner.cancelTask).toHaveBeenCalledWith(previous.id, "Superseded by newer MR auto-fix trigger");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);

    await app.close();
  });

  it("continues replacement when the previous MR auto-fix status note is already gone", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const previous = await store.createTask(createMrAutoFixInput());
    await store.updateTask(previous.id, {
      statusNoteId: "987654321012",
      statusNoteState: "CREATED",
    });
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
      deleteMergeRequestNote: vi.fn(async () => {
        throw Object.assign(new Error("not found"), { statusCode: 404 });
      }),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; supersededTaskIds: string[] }>()).toMatchObject({
      status: "queued",
      supersededTaskIds: [previous.id],
    });
    expect(await store.getTask(previous.id)).toMatchObject({ status: "SUPERSEDED" });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);

    await app.close();
  });

  it("does not queue replacement when previous MR auto-fix status note cleanup fails", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const previous = await store.createTask(createMrAutoFixInput());
    await store.updateTask(previous.id, {
      statusNoteId: "987654321012",
      statusNoteState: "CREATED",
    });
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
      deleteMergeRequestNote: vi.fn(async () => {
        throw Object.assign(new Error("GitLab request failed 500: boom"), { statusCode: 500 });
      }),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; taskId: string; reason: string }>()).toEqual({
      status: "cleanup_failed",
      taskId: previous.id,
      reason: "GitLab request failed 500: boom",
    });
    expect(await store.getTask(previous.id)).toMatchObject({
      status: "PENDING",
      statusNoteId: "987654321012",
      statusNoteState: "CREATED",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(1);

    await app.close();
  });

  it("keeps separate MR auto-fix tasks when duplicate comment triggers resolve to different heads", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn()
        .mockResolvedValueOnce({
          sha: "sha-before-followup",
          author: { username: "labmate" },
        })
        .mockResolvedValueOnce({
          sha: "sha-after-followup",
          author: { username: "labmate" },
        }),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = reviewSuggestionPayload();

    const first = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });
    const second = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const firstBody = first.json<{ taskId: string }>();
    const secondBody = second.json<{ status: string; taskId: string; supersededTaskIds: string[] }>();
    expect(secondBody.status).toBe("queued");
    expect(secondBody.taskId).not.toBe(firstBody.taskId);
    expect(secondBody.supersededTaskIds).toEqual([]);
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
    expect(await store.listTasks()).toHaveLength(2);

    await app.close();
  });

  it("supersedes the previous MR auto-fix task for a newer discussion on the same MR head", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const first = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload({ discussionId: "discussion-1" }),
    });
    const second = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload({ discussionId: "discussion-2" }),
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const firstBody = first.json<{ taskId: string }>();
    const secondBody = second.json<{ taskId: string; supersededTaskIds: string[] }>();
    expect(firstBody.taskId).not.toBe(secondBody.taskId);
    expect(secondBody.supersededTaskIds).toEqual([firstBody.taskId]);
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
    expect(await store.listTasks()).toHaveLength(2);
    expect(await store.getTask(firstBody.taskId)).toMatchObject({ status: "SUPERSEDED" });

    await app.close();
  });

  it.each([
    ["ignored-user suggestion", reviewSuggestionPayload({ username: "ci-bot" })],
    ["edited suggestion", reviewSuggestionPayload({ action: "update" })],
    ["closed MR suggestion", reviewSuggestionPayload({ mrState: "closed" })],
  ] satisfies Array<[string, GitLabWebhookPayload]>)(
    "ignores %s without queueing MR auto-fix work",
    async (_label, payload) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      };
      const gitlabClient = {
        getMergeRequest: vi.fn(async () => ({
          sha: "sha-from-api",
          author: { username: "labmate" },
        })),
      };
      const app = await createServerApp({
        config: { ...createReviewFollowupConfig(), ignoredUsers: ["ci-bot"] },
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
        gitlabClient,
      });

      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>()).toEqual({ status: "ignored" });
      expect(gitlabClient.getMergeRequest).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(await store.listTasks()).toHaveLength(0);

      await app.close();
    },
  );

  it("explains a missing source head on the MR instead of silently ignoring /ci-commits", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => 30),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(), store, queue, gitlabClient,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
    });
    const payload = reviewNotePayload("/ci-commits");
    delete payload.merge_request!.last_commit;
    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
    expect(response.json()).toEqual({ status: "ignored", reason: "missing_head_sha" });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 123, mergeRequestIid: 45, body: expect.stringContaining("/ci-commits"),
    }));
    expect(queue.enqueue).not.toHaveBeenCalled();
    await app.close();
  });

  it("runs /ci-rebase on the agent named by --agent", async () => {
    const store = new InMemoryStore();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => 30),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/ci-rebase --agent opencode"),
    });
    expect(await store.getTask(response.json<{ taskId: string }>().taskId)).toMatchObject({
      trigger: "CI_REBASE",
      agent: "opencode",
    });

    await app.close();
  });

  it("runs /fix and /fix --no-plan on the agent named by --agent instead of the deployment default", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => 30),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const planned = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/fix --agent claude 修复登录页"),
    });
    const planTaskId = planned.json<{ taskId: string }>().taskId;
    expect(await store.getTask(planTaskId)).toMatchObject({
      trigger: "MR_FIX_PLAN",
      agent: "claude",
      command: { kind: "fix", agent: "claude", instruction: "修复登录页" },
    });
    // An active plan task blocks new write work on the MR; finish it first.
    await store.updateTask(planTaskId, { status: "COMPLETED", completedAt: new Date().toISOString() });

    const direct = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/fix --no-plan --agent=opencode 直接改"),
    });
    expect(await store.getTask(direct.json<{ taskId: string }>().taskId)).toMatchObject({
      trigger: "SLASH_FIX",
      agent: "opencode",
      command: { kind: "fix", noPlan: true, agent: "opencode" },
    });

    await app.close();
  });

  it("queues no-plan fix directly after the mandatory audit with human attribution", async () => {
    const store = new InMemoryStore();
    const order: string[] = [];
    const createAuditEvent = store.createAuditEvent.bind(store);
    vi.spyOn(store, "createAuditEvent").mockImplementation(async (input) => {
      if (input.action === "fix_approve") order.push("audit");
      return createAuditEvent(input);
    });
    const queue = createQueue();
    vi.mocked(queue.enqueue).mockImplementation(async () => {
      order.push("enqueue");
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => 30),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = reviewNotePayload("/fix --no-plan --no-inherit-context implement it");
    payload.object_attributes = { ...payload.object_attributes, id: 701 };

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });

    expect(response.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(order).toEqual(["audit", "enqueue"]);
    const task = await store.getTask(response.json<{ taskId: string }>().taskId);
    expect(task).toMatchObject({
      trigger: "SLASH_FIX",
      command: { kind: "fix", noPlan: true, inheritContext: false },
      headSha: "sha-from-payload",
      generation: 1,
      triggerActor: { gitlabUserId: 7, username: "alice" },
      approvalActor: { gitlabUserId: 7, username: "alice" },
      payload: {
        noPlan: {
          noteId: "701",
          headSha: "sha-from-payload",
          generation: 1,
        },
      },
    });
    expect(await store.listAuditEvents({ taskId: task?.id, actions: ["fix_approve"] })).toEqual([
      expect.objectContaining({
        actor: expect.objectContaining({ gitlabUserId: 7, username: "alice" }),
        action: "fix_approve",
        source: "gitlab",
        result: "skipped_plan",
      }),
    ]);

    await app.close();
  });

  it("does not enqueue no-plan work when its mandatory audit fails", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const queue = createQueue();
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
    });
    const payload = reviewNotePayload("/batch --no-plan\n- [ ] implement it");
    payload.object_attributes = { ...payload.object_attributes, id: 702 };

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
    const body = response.json<{ status: string; taskId: string; reason: string }>();

    expect(body).toMatchObject({ status: "failed", reason: "audit_failed" });
    expect(queue.enqueue).not.toHaveBeenCalled();
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "SLASH_BATCH",
      status: "FAILED",
      errorMessage: expect.stringContaining("No-plan audit failed"),
    });

    await app.close();
  });

  it("marks no-plan work failed when enqueue rejects after a successful audit", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    vi.mocked(queue.enqueue).mockRejectedValue(new Error("queue unavailable"));
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
    });
    const payload = reviewNotePayload("/fix --no-plan implement it");
    payload.object_attributes = { ...payload.object_attributes, id: 703 };

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
    const body = response.json<{ status: string; taskId: string; reason: string }>();

    expect(body).toMatchObject({ status: "failed", reason: "enqueue_failed" });
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      status: "FAILED",
      errorMessage: expect.stringContaining("No-plan enqueue failed"),
    });
    expect(await store.listAuditEvents({ taskId: body.taskId, actions: ["fix_approve"] })).toHaveLength(1);

    await app.close();
  });

  it("rejects no-plan when a plan or write task is active", async () => {
    const store = new InMemoryStore();
    const active = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-payload",
      generation: 1,
      dedupeSuffix: "active-plan",
    }));
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => 30),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/fix --no-plan implement it"),
    });

    expect(response.json()).toMatchObject({
      status: "deferred",
      taskId: active.id,
      reason: "active_plan_or_write_task",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("no-plan 直接实施被拒绝"),
    }));

    await app.close();
  });

  it.each(["closed", "merged"])("rejects no-plan for a %s merge request", async (state) => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
    });
    const payload = reviewNotePayload("/fix --no-plan implement it");
    if (payload.merge_request) payload.merge_request.state = state;

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });

    expect(response.json()).toEqual({ status: "ignored", reason: "merge_request_not_open" });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it.each([
    [10, "ignored"],
    [20, "ignored"],
    [30, "queued"],
    [40, "queued"],
  ])("requires Developer access for fix commands at access level %s", async (accessLevel, expectedStatus) => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => accessLevel),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/fix implement it"),
    });

    expect(response.json<{ status: string }>().status).toBe(expectedStatus);
    expect(queue.enqueue).toHaveBeenCalledTimes(accessLevel >= 30 ? 1 : 0);
    if (accessLevel < 30) {
      expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.stringContaining("仅 Developer 及以上"),
      }));
    }

    await app.close();
  });

  it.each([
    ["batch", reviewNotePayload("/batch\n- [ ] implement it")],
    ["ci-rebase", reviewNotePayload("/ci-rebase")],
    ["ci-commits", reviewNotePayload("/ci-commits")],
    ["MR plan approve", reviewNotePayload("/plan approve")],
    ["issue plan approve", issuePlanNotePayload("/plan approve")],
  ])("rejects Reporter access for %s", async (_label, payload) => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => 20),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });

    expect(response.json()).toEqual({ status: "ignored", reason: "developer_access_required" });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it.each([
    ["fix", "/fix implement it"],
    ["ci-rebase", "/ci-rebase"],
    ["ci-commits", "/ci-commits"],
  ])("fails closed for %s without an actor id", async (_label, command) => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => 40),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = reviewNotePayload(command);
    if (payload.user) delete payload.user.id;

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });

    expect(response.json()).toEqual({ status: "ignored", reason: "developer_access_required" });
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  describe("write command access check", () => {
    const DENIED = "仅 Developer 及以上项目成员可执行该命令";
    const UNVERIFIED = "暂时无法核实权限";
    const serverError = () => new GitLabRequestError(502, "Bad Gateway");

    // Each step answers one lookup: a level, or an error to throw.
    async function attempt(steps: Array<number | Error>) {
      const store = new InMemoryStore();
      const queue = createQueue();
      const remaining = [...steps];
      const gitlabClient = {
        getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
        getProjectMemberAccessLevel: vi.fn(async () => {
          const step = remaining.shift();
          if (step === undefined) throw new Error("unexpected extra access lookup");
          if (step instanceof Error) throw step;
          return step;
        }),
        createMergeRequestNote: vi.fn(async (_note: { body: string }) => ({ id: 999 })),
      };
      const app = await createServerApp({
        config: createConfig(),
        store,
        queue,
        runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
        gitlabClient,
      });
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload("/ci-rebase") });
      await app.close();
      const notes = gitlabClient.createMergeRequestNote.mock.calls.map(([note]) => note.body);
      return { body: response.json<{ status: string; reason?: string }>(), lookups: gitlabClient.getProjectMemberAccessLevel.mock.calls.length, notes, queue };
    }

    it("lets a Developer through on the first answer", async () => {
      const result = await attempt([30]);
      expect(result.lookups).toBe(1);
      expect(["developer_access_required", "access_check_failed"]).not.toContain(result.body.reason);
      expect(result.notes.filter((note) => note.includes(DENIED) || note.includes(UNVERIFIED))).toEqual([]);
    });

    it.each([
      ["a member below Developer", [20]],
      ["a non-member (404)", [new GitLabRequestError(404, "404 Not found")]],
    ] as const)("refuses %s without retrying, with the unchanged note", async (_label, steps) => {
      const result = await attempt([...steps]);
      expect(result.lookups).toBe(1);
      expect(result.body).toEqual({ status: "ignored", reason: "developer_access_required" });
      expect(result.notes).toEqual([expect.stringContaining(DENIED)]);
      expect(result.queue.enqueue).not.toHaveBeenCalled();
    });

    it("retries a 5xx once and lets the Developer through", async () => {
      const result = await attempt([serverError(), 30]);
      expect(result.lookups).toBe(2);
      expect(["developer_access_required", "access_check_failed"]).not.toContain(result.body.reason);
      expect(result.notes.filter((note) => note.includes(DENIED) || note.includes(UNVERIFIED))).toEqual([]);
    });

    it.each([
      ["two 5xx answers", [serverError(), serverError()], 2],
      ["two network errors", [new TypeError("fetch failed"), new TypeError("fetch failed")], 2],
      // Neither is retried: a 403 will not change on a second ask, and a
      // timeout has already spent the client's whole budget.
      ["a 403", [new GitLabRequestError(403, "403 Forbidden")], 1],
      ["a timeout", [new Error("GitLab request timed out after 45000ms")], 1],
    ] as const)("says the check failed, not that access is missing, after %s", async (_label, steps, lookups) => {
      const result = await attempt([...steps]);
      expect(result.lookups).toBe(lookups);
      expect(result.body).toEqual({ status: "ignored", reason: "access_check_failed" });
      expect(result.notes).toEqual([expect.stringContaining(UNVERIFIED)]);
      expect(result.notes.join("\n")).not.toContain(DENIED);
      expect(result.queue.enqueue).not.toHaveBeenCalled();
    });
  });

  it("reports no-plan task state and rejects approval when there is no newer plan", async () => {
    const store = new InMemoryStore();
    const directTask = await store.createTask(createReviewInput({
      trigger: "SLASH_FIX",
      command: { kind: "fix", instruction: "implement it", noPlan: true },
      headSha: "sha-from-payload",
      generation: 1,
      dedupeSuffix: "direct-status",
    }));
    const queue = createQueue();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
      getProjectMemberAccessLevel: vi.fn(async () => 30),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const statusResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/plan status"),
    });
    const approveResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/plan approve"),
    });

    expect(statusResponse.json()).toMatchObject({ status: "reported", taskId: directTask.id });
    expect(approveResponse.json()).toMatchObject({
      status: "ignored",
      taskId: directTask.id,
      reason: "no_plan_implementation",
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("已通过 no-plan 直接实施，无待审批计划"),
    }));
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it.each(["FAILED", "BLOCKED_AUTH", "CANCELLED", "SUPERSEDED"] as const)(
    "keeps a pending plan usable after a newer no-plan task ends as %s",
    async (status) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(1_000));
      const store = new InMemoryStore();
      const planTask = await store.createTask(createReviewInput({
        trigger: "MR_FIX_PLAN",
        command: { kind: "fix", instruction: "plan it" },
        headSha: "sha-from-payload",
        generation: 1,
        dedupeSuffix: `plan-before-${status}`,
      }));
      await store.updateTask(planTask.id, { status: "COMPLETED", completedAt: new Date(1_500).toISOString() });
      const artifact = await store.createMergeRequestPlanArtifact({
        taskId: planTask.id,
        projectId: 123,
        mergeRequestIid: 45,
        headSha: "sha-from-payload",
        generation: 1,
        sourceBranch: "feature",
        targetBranch: "main",
        planHash: `plan-${status}`,
        sourcePath: "/tmp/mr-plan.md",
        sourceTokenHash: "mr-plan-token",
        publicSourceUrl: "https://robot.example/web/plans/mr-plan/source.md?token=secret",
        plannotatorUrl: "https://plannotator.example/a/mr-plan",
        plannotatorJson: { url: "https://plannotator.example/a/mr-plan" },
      });
      vi.setSystemTime(new Date(2_000));
      const directTask = await store.createTask(createReviewInput({
        trigger: "SLASH_FIX",
        command: { kind: "fix", instruction: "implement it", noPlan: true },
        headSha: "sha-from-payload",
        generation: 1,
        dedupeSuffix: `failed-direct-${status}`,
      }));
      await store.updateTask(directTask.id, { status, completedAt: new Date(2_500).toISOString() });
      vi.useRealTimers();

      const queue = createQueue();
      const gitlabClient = {
        getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload", state: "opened" })),
        getProjectMemberAccessLevel: vi.fn(async () => 30),
        createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
      };
      const app = await createServerApp({
        config: createConfig(),
        store,
        queue,
        runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
        gitlabClient,
      });

      const statusResponse = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: reviewNotePayload("/plan status"),
      });
      const approveResponse = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: reviewNotePayload("/plan approve"),
      });

      expect(statusResponse.json()).toMatchObject({ status: "reported" });
      expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.stringContaining(artifact.planHash),
      }));
      expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.stringContaining(`${directTask.id}\`（\`${status}`),
      }));
      expect(approveResponse.json()).toMatchObject({ status: "queued" });
      expect(queue.enqueue).toHaveBeenCalledTimes(1);

      await app.close();
    },
  );

  it.each([
    ["missing ownership", { sha: "sha-from-api" }],
    ["non-bot author", { sha: "sha-from-api", author: { username: "alice" } }],
    ["non-bot assignee", { sha: "sha-from-api", assignee: { username: "alice" } }],
    ["non-bot assignees", { sha: "sha-from-api", assignees: [{ username: "alice" }] }],
  ] satisfies Array<[string, Record<string, unknown>, Partial<NonNullable<GitLabWebhookPayload["merge_request"]>>?]>)(
    "ignores MR auto-fix when MR details have %s",
    async (
      _label,
      details,
      mergeRequestPatch?: Partial<NonNullable<GitLabWebhookPayload["merge_request"]>>,
    ) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      };
      const gitlabClient = {
        getMergeRequest: vi.fn(async () => details),
      };
      const app = await createServerApp({
        config: createReviewFollowupConfig(),
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
        gitlabClient,
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        headers: reviewFollowupHeaders(),
        payload: reviewSuggestionPayload({ mergeRequestPatch }),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string; reason: string }>()).toEqual({
        status: "ignored",
        reason: "merge_request_not_authored_or_assigned_to_bot",
      });
      expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(await store.listTasks()).toHaveLength(0);

      await app.close();
    },
  );

  it("ignores MR auto-fix when a bot-owned MR has no current head", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ author: { username: "labmate" } })),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "ignored",
      reason: "missing_head_sha",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("queues MR auto-fix when the current MR is assigned to the bot", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        assignees: [{ username: "labmate" }],
      })),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledTimes(1);

    await app.close();
  });

  it("ignores MR auto-fix when MR lookup fails", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => {
        throw new Error("GitLab unavailable");
      }),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: reviewSuggestionPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "ignored",
      reason: "merge_request_lookup_failed",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it("queues MR auto-fix work even when a webhook secret is not configured", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
      })),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mrAutoFixEnabled: true },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewSuggestionPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe("queued");
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(await store.listTasks()).toHaveLength(1);

    await app.close();
  });

  it("retries failed MR pipelines and ignores clear infrastructure failures", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        assignees: [{ username: "labmate" }],
      })),
      retryPipeline: vi.fn(async () => undefined),
      listPipelineJobs: vi.fn(async () => [
        { id: 77, name: "install", stage: "test", web_url: "https://gitlab.example/group/project/-/jobs/77" },
      ]),
      getJobTrace: vi.fn(async () => "npm ERR! network request to registry failed with EAI_AGAIN"),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: failedPipelinePayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string; retry: string; failedJobCount: number }>()).toEqual({
      status: "ignored",
      reason: "pipeline_infrastructure_failure_retried",
      retry: "requested",
      failedJobCount: 1,
    });
    expect(gitlabClient.retryPipeline).toHaveBeenCalledWith(123, 111);
    expect(gitlabClient.listPipelineJobs).toHaveBeenCalledWith(123, 111, "failed");
    expect(gitlabClient.getJobTrace).toHaveBeenCalledWith(123, 77);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it("ignores failed MR pipelines without retrying or queueing when MR auto-fix is not enabled", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      retryPipeline: vi.fn(),
      listPipelineJobs: vi.fn(),
      getJobTrace: vi.fn(),
    };
    const app = await createServerApp({
      config: { ...createConfig(), webhookSecret: "test-token" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: failedPipelinePayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toEqual({ status: "ignored" });
    expect(gitlabClient.getMergeRequest).not.toHaveBeenCalled();
    expect(gitlabClient.retryPipeline).not.toHaveBeenCalled();
    expect(gitlabClient.listPipelineJobs).not.toHaveBeenCalled();
    expect(gitlabClient.getJobTrace).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it("queues MR auto-fix for non-infrastructure failed MR pipelines", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "labmate" },
        web_url: "https://gitlab.example/group/project/-/merge_requests/45",
      })),
      retryPipeline: vi.fn(async () => undefined),
      listPipelineJobs: vi.fn(async () => [
        { id: 77, name: "unit", stage: "test", web_url: "https://gitlab.example/group/project/-/jobs/77" },
      ]),
      getJobTrace: vi.fn(async () => [
        "Running tests",
        "expected true to be false",
      ].join("\n")),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: failedPipelinePayload(),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; supersededTaskIds: string[] }>();
    expect(body).toMatchObject({
      status: "queued",
      supersededTaskIds: [],
    });
    expect(gitlabClient.retryPipeline).toHaveBeenCalledWith(123, 111);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-api",
      mergeRequest: expect.objectContaining({
        iid: 45,
        webUrl: "https://gitlab.example/group/project/-/merge_requests/45",
      }),
    });
    expect(task?.payload).toMatchObject({
      autoFix: {
        source: { kind: "pipeline" },
        pipeline: {
          id: "111",
          url: "https://gitlab.example/group/project/-/pipelines/111",
          retry: "requested",
          failedJobs: [
            {
              id: "77",
              name: "unit",
              stage: "test",
              webUrl: "https://gitlab.example/group/project/-/jobs/77",
              traceSummary: expect.stringContaining("expected true to be false"),
            },
          ],
        },
      },
    });

    await app.close();
  });

  it("ignores failed MR pipelines when MR lookup fails", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => {
        throw new Error("GitLab unavailable");
      }),
      retryPipeline: vi.fn(async () => undefined),
      listPipelineJobs: vi.fn(),
      getJobTrace: vi.fn(),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: failedPipelinePayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "ignored",
      reason: "merge_request_lookup_failed",
    });
    expect(gitlabClient.retryPipeline).not.toHaveBeenCalled();
    expect(gitlabClient.listPipelineJobs).not.toHaveBeenCalled();
    expect(gitlabClient.getJobTrace).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("ignores failed MR pipelines when the MR is not authored or assigned to the bot", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        author: { username: "alice" },
        assignees: [{ username: "bob" }],
      })),
      retryPipeline: vi.fn(async () => undefined),
      listPipelineJobs: vi.fn(),
      getJobTrace: vi.fn(),
    };
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload: failedPipelinePayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "ignored",
      reason: "merge_request_not_authored_or_assigned_to_bot",
    });
    expect(gitlabClient.retryPipeline).not.toHaveBeenCalled();
    expect(gitlabClient.listPipelineJobs).not.toHaveBeenCalled();
    expect(gitlabClient.getJobTrace).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("ignores failed pipeline webhooks that cannot be associated with an MR", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      retryPipeline: vi.fn(),
      listPipelineJobs: vi.fn(),
      getJobTrace: vi.fn(),
    };
    const payload = failedPipelinePayload();
    delete payload.merge_request;
    const app = await createServerApp({
      config: createReviewFollowupConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      headers: reviewFollowupHeaders(),
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "ignored",
      reason: "missing_merge_request",
    });
    expect(gitlabClient.retryPipeline).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("queues an MR task when GitLab sends tuple reviewer changes", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });
    const payload = assignedMergeRequestPayload();
    payload.changes = {
      reviewers: [
        [{ username: "alice" }],
        [{ username: "alice" }, { username: "labmate" }],
      ],
    };

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("queues an MR task when GitLab sends tuple assignee changes", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });
    const payload = assignedMergeRequestPayload();
    payload.changes = {
      assignees: [
        [{ username: "alice" }],
        [{ username: "alice" }, { username: "labmate" }],
      ],
    };

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("queues a reviewer-mode MR task from GitLab API reviewers when webhook omits reviewer fields", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        reviewers: [{ username: "labmate" }],
      })),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    delete payload.changes;
    delete (payload.object_attributes as { last_commit?: unknown }).last_commit;

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledOnce();
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect((await store.getTask(body.taskId))?.headSha).toBe("sha-from-api");
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("ignores reviewer-mode MR webhooks when API reviewers do not include the bot", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        reviewers: [{ username: "alice" }],
      })),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    delete payload.changes;

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toMatchObject({ status: "ignored" });
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledOnce();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toEqual([]);
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("auto-assigns the bot as reviewer on newly opened configured MRs and queues review work", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getCurrentUser: vi.fn(async () => ({ id: 9, username: "labmate" })),
      getUserByUsername: vi.fn(),
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        reviewers: [{ id: 7, username: "alice" }],
      })),
      updateMergeRequestReviewers: vi.fn(async () => ({ reviewer_ids: [7, 9] })),
    };
    const app = await createServerApp({
      config: {
        ...createConfig(),
        mergeRequestReviewTrigger: "reviewer",
        autoAssignBotReviewer: true,
        autoAssignBotReviewerProjects: ["123"],
      },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    payload.object_attributes = {
      ...payload.object_attributes,
      action: "open",
    };
    delete payload.changes;
    delete (payload.object_attributes as { last_commit?: unknown }).last_commit;

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(gitlabClient.getCurrentUser).toHaveBeenCalledOnce();
    expect(gitlabClient.getUserByUsername).not.toHaveBeenCalled();
    expect(gitlabClient.updateMergeRequestReviewers).toHaveBeenCalledWith({
      projectId: 123,
      mergeRequestIid: 45,
      reviewerIds: [7, 9],
    });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(await store.getTask(body.taskId)).toMatchObject({
      trigger: "MR_ASSIGNED_REVIEW",
      headSha: "sha-from-api",
      rerunReason: "assigned_to_bot",
    });
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("queues review without updating reviewers when the bot is already a reviewer by id", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getCurrentUser: vi.fn(async () => ({ id: 9, username: "labmate" })),
      getUserByUsername: vi.fn(),
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        reviewers: [{ id: 9 }],
      })),
      updateMergeRequestReviewers: vi.fn(async () => ({ reviewer_ids: [9] })),
    };
    const app = await createServerApp({
      config: {
        ...createConfig(),
        mergeRequestReviewTrigger: "reviewer",
        autoAssignBotReviewer: true,
      },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    payload.object_attributes = {
      ...payload.object_attributes,
      action: "open",
    };
    delete payload.changes;

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(gitlabClient.updateMergeRequestReviewers).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);

    await app.close();
  });

  it("uses the configured bot username lookup when the token user is different", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getCurrentUser: vi.fn(async () => ({ id: 8, username: "other-bot" })),
      getUserByUsername: vi.fn(async () => ({ id: 9, username: "labmate" })),
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        reviewers: [{ id: 7, username: "alice" }],
      })),
      updateMergeRequestReviewers: vi.fn(async () => ({ reviewer_ids: [7, 9] })),
    };
    const app = await createServerApp({
      config: {
        ...createConfig(),
        mergeRequestReviewTrigger: "reviewer",
        autoAssignBotReviewer: true,
      },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    payload.object_attributes = {
      ...payload.object_attributes,
      action: "open",
    };
    delete payload.changes;

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe("queued");
    expect(gitlabClient.getUserByUsername).toHaveBeenCalledWith("labmate");
    expect(gitlabClient.updateMergeRequestReviewers).toHaveBeenCalledWith({
      projectId: 123,
      mergeRequestIid: 45,
      reviewerIds: [7, 9],
    });

    await app.close();
  });

  it("does not auto-assign reviewers for non-allowlisted projects or bot-authored webhooks", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getCurrentUser: vi.fn(async () => ({ id: 9, username: "labmate" })),
      getUserByUsername: vi.fn(),
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        reviewers: [{ id: 7, username: "alice" }],
      })),
      updateMergeRequestReviewers: vi.fn(async () => ({ reviewer_ids: [7, 9] })),
    };
    const app = await createServerApp({
      config: {
        ...createConfig(),
        mergeRequestReviewTrigger: "reviewer",
        autoAssignBotReviewer: true,
        autoAssignBotReviewerProjects: ["other/project"],
      },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    payload.object_attributes = {
      ...payload.object_attributes,
      action: "open",
    };
    delete payload.changes;

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toMatchObject({ status: "ignored" });
    expect(gitlabClient.updateMergeRequestReviewers).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();

    const botPayload = assignedMergeRequestPayload();
    botPayload.user = { username: "labmate" };
    botPayload.object_attributes = {
      ...botPayload.object_attributes,
      action: "open",
    };
    delete botPayload.changes;
    const botResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: botPayload,
    });

    expect(botResponse.statusCode).toBe(200);
    expect(botResponse.json<{ status: string }>()).toMatchObject({ status: "ignored" });
    expect(gitlabClient.updateMergeRequestReviewers).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("falls back to GitLab MR details when assigned MR payload omits head sha", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-api" })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });
    const payload = assignedMergeRequestPayload();
    delete (payload.object_attributes as { last_commit?: unknown }).last_commit;

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledWith(123, 45);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect((await store.getTask(body.taskId))?.headSha).toBe("sha-from-api");
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("posts an issue assignment handoff note without queueing a plan task", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedIssuePayload(),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; deduped: boolean }>();
    expect(body).toMatchObject({
      status: "handoff_posted",
      deduped: false,
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith({
      projectId: 123,
      issueIid: 7,
      body: expect.stringContaining("CI Agent 已接手 issue"),
    });
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("/plan revise --no-inherit-context <你的要求>"),
      }),
    );
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("/plan revise <修改意见>"),
      }),
    );

    await app.close();
  });

  it.each(["docker", "substrate"] as const)("keeps the first AGY Issue plan read-only across delivery and retry on %s", async backend => {
    const config = createConfig();
    config.webhookSecret = "test-token";
    const store = new InMemoryStore();
    const queue = createQueue();
    const agent = "addon-agy";
    config.codingAgentAddons = [{ id: agent, displayName: "AGY", login: ["interactive"], operations: ["review"],
      image: "example.test/agy@sha256:" + "1".repeat(64), substrateGeminiImage: "example.test/agy-review@sha256:" + "2".repeat(64) }];
    const project = { scopeKind: "project", scopeRef: "123" } as const;
    await store.upsertRunPreference(project, { defaultAgent: "claude" });
    const previous = await store.getRunPreference(project);
    const credential = await store.createCredential({ agent, method: "oauth", addonLoginMethod: "interactive",
      label: "AGY", ownerGitlabUserId: 7, ownerUsername: "alice" });
    await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: agent,
      targetKind: "project", targetRef: "123", boundByUserId: 7 });
    const dispatcher = backend === "substrate" ? new SubstrateReviewDispatcher({
      project: { id: 123, pathWithNamespace: "group/project" }, modelProvider: "codex-native-oauth",
      allowIssuePlan: true, codingAgentAddons: config.codingAgentAddons,
      gitlab: { getIssue: vi.fn(), getBranchHeadSha: vi.fn() },
    } as unknown as ConstructorParameters<typeof SubstrateReviewDispatcher>[0]) : undefined;
    const { gitlab, cache } = enforceGateDeps(store, config);
    const launchGate = createTaskLaunchGate({ config, store, gitlab, cache, runnerSupport: createAddonRunnerSupport(config, dispatcher) });
    const gitlabClient = { getMergeRequest: vi.fn(), getProjectMemberAccessLevel: vi.fn(async () => 20),
      createIssueNote: vi.fn(async () => ({ id: 999 })) };
    config.plannotatorExecutable = "fixture-plannotator";
    const plannotatorProxy = { getSession: vi.fn(), startAnnotation: vi.fn(), stop: vi.fn() };
    const app = await createServerApp({ config, store, queue, gitlabClient, runner: {} as DockerAgentRunner, launchGate,
      plannotatorProxy: plannotatorProxy as unknown as Parameters<typeof createServerAppBase>[0]["plannotatorProxy"] });
    const send = async (payload: GitLabWebhookPayload) => {
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: reviewFollowupHeaders(), payload });
      expect(response.statusCode).toBe(200);
      return response.json<{ status: string; taskId: string; reason?: string }>();
    };
    const trace = async (id: number) =>
      (await app.inject({ method: "GET", url: "/api/projects/123/gitlab-notes/" + id })).json().events;
    const archiveDir = await mkdtemp(join(tmpdir(), "agy-issue-plan-"));
    try {
      const note = "/plan --agent addon-agy Verify rollout";
      expect(await send(reviewNotePayload(note))).toMatchObject({ status: "ignored", reason: "issue_only" });
      const closed = issuePlanNotePayload(note);
      closed.issue!.state = "closed";
      expect(await send(closed)).toMatchObject({ status: "ignored", reason: "issue_closed" });
      const first = await send(issuePlanNotePayload(note));
      expect(first.status).toBe("queued");
      const task = (await store.getTask(first.taskId))!;
      expect(task).toMatchObject({
        trigger: "ISSUE_ASSIGNED_PLAN", agent, triggerActor: { gitlabUserId: 7 },
        command: { kind: "issue-plan", agent, instruction: "Verify rollout" },
        payload: { providerRequest: { agent }, providerPreResolved: { agent, credentialId: credential.id } },
      });
      expect(task.payload).not.toHaveProperty("issueAutomation");
      expect(task.payload).not.toHaveProperty("runnerContextReuse");
      if (dispatcher) expect(dispatcher.supportsScope(task)).toBe(true);
      const duplicate = { status: "duplicate", taskId: first.taskId };
      expect(await send(issuePlanNotePayload(note))).toMatchObject(duplicate);
      const running = await store.updateTask(task.id, { status: "RUNNING", payload: {
        ...task.payload as object, providerResolved: { actual: "default", credentialId: credential.id },
      } });
      const joined = issuePlanNotePayload(note);
      joined.user = { id: 8, username: "bob" };
      joined.object_attributes!.id = 457;
      expect(await send(joined)).toMatchObject(duplicate);
      expect(await trace(456)).toContainEqual(expect.objectContaining({ taskId: task.id, result: "queued", gitlabUserId: 7 }));
      expect(await trace(457)).toContainEqual(expect.objectContaining({ taskId: task.id, result: "duplicate", gitlabUserId: 8 }));
      expect((await store.getTask(task.id))?.triggerActor?.gitlabUserId).toBe(7);
      await store.addLog(task.id, "stdout", JSON.stringify({ session_id: "plan",
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) + "\n");
      expect(await store.listTokenUsageEvents("1970-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z",
        { credentialId: credential.id })).toMatchObject([{ taskId: task.id, usageActorGitlabUserId: 7, totalTokens: 15 }]);
      await store.updateTask(task.id, { status: "FAILED", completedAt: new Date().toISOString(),
        ...(dispatcher && { payload: payloadWithSubstrateReview(running.payload) }) });
      expect(await send(issuePlanNotePayload(note))).toMatchObject(duplicate);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      const sourceTask = (await store.getTask(task.id))!;
      const retry = () => rerunTask({ sourceTask, config, store, queue, gitlabClient, moduleRerunnable: () => undefined,
        launchGate, actor: sourceTask.triggerActor });
      const retried = await retry();
      expect(retried.statusCode).toBe(200);
      const again = (await store.getTask(String(retried.body.taskId)))!;
      expect(again.command).toEqual(task.command);
      expect(again.payload).toMatchObject({ providerRequest: { agent } });
      expect(again.agent).toBe(agent);
      if (dispatcher) expect(dispatcher.supportsScope(again)).toBe(true);
      await store.updateTask(again.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
      const sourcePath = join(archiveDir, "plan.md");
      const body = "Verify CSV export against the fixture data.";
      const markdown = "# Issue Plan\n\n" + body;
      await writeFile(sourcePath, markdown, "utf8");
      const artifact = await store.createIssuePlanArtifact({ taskId: again.id, projectId: 123, issueIid: 7,
        planHash: planHash(markdown), sourcePath, sourceTokenHash: "fixture",
        publicSourceUrl: "https://example.test/plan", plannotatorUrl: "https://example.test/review", plannotatorJson: { readOnly: true } });
      expect(await send(issuePlanNotePayload(note))).toMatchObject({ status: "ignored", reason: "plan_artifact_exists" });
      expect(await send(issuePlanNotePayload("/plan status"))).toMatchObject({ status: "reported" });
      expect(gitlabClient.createIssueNote).toHaveBeenLastCalledWith(expect.objectContaining({
        body: expect.stringContaining("AGY 只读计划"),
      }));
      gitlabClient.getProjectMemberAccessLevel.mockResolvedValue(30);
      for (const action of ["revise update", "approve"]) {
        expect(await send(issuePlanNotePayload("/plan " + action))).toMatchObject({ status: "blocked", reason: "read_only_issue_plan" });
      }
      expect((await retry()).statusCode).toBe(409);
      const archive = "/web/plans/" + artifact.id;
      const checkPlan = async (archived: boolean) => {
        const details = await app.inject({ method: "GET", url: "/api/tasks/" + again.id });
        const { readOnlyPlan } = details.json<{ readOnlyPlan: { archiveUrl: string } }>();
        expect(readOnlyPlan).toMatchObject({ archiveUrl: config.publicBaseUrl + archive, id: artifact.id,
          archived, canArchive: !archived });
        const page = await app.inject({ method: "GET", url: new URL(readOnlyPlan.archiveUrl).pathname });
        expect(page.statusCode).toBe(200);
        expect(page.body).toContain("AGY 只读计划");
        expect(page.body).toContain(archived ? "<dd>Archived</dd>" : "<dd>Read-only</dd>");
        expect(page.body).toContain("<p>" + body + "</p>");
        expect(page.body).not.toMatch(/Approve Plan|Send Feedback|id="approve"|id="revise"|PENDING|example\.test\/review/);
      };
      expect((await app.inject({ method: "GET", url: "/api/approvals" })).json()).toEqual({ approvals: [] });
      await checkPlan(false);
      expect((await app.inject({ method: "GET", url: "/web/plannotator/" + artifact.id + "/" })).body).toContain("AGY 只读计划");
      expect((await app.inject({ method: "POST", url: archive + "/actions", payload: { action: "approve" } })).statusCode).toBe(409);
      expect((await app.inject({ method: "POST", url: "/api/approvals/" + artifact.id + "/archive" })).statusCode).toBe(204);
      await checkPlan(true);
      expect(plannotatorProxy.startAnnotation).not.toHaveBeenCalled();
      expect(await issueTaskContext(store, 123, 7)).toBeUndefined();
      const other = await store.createTask(createIssuePlanTaskInput());
      expect(await retry()).toMatchObject({ statusCode: 409, body: { taskId: other.id } });
      joined.object_attributes!.id = 458;
      expect(await send(joined)).toMatchObject({ status: "deferred", taskId: other.id });
      const deferred = await trace(458);
      expect(deferred).toContainEqual(expect.objectContaining({ taskId: other.id }));
      expect(deferred).not.toContainEqual(expect.objectContaining({ gitlabUserId: 8 }));
      expect(queue.enqueue).toHaveBeenCalledTimes(2);
      expect(await store.getRunPreference(project)).toEqual(previous);
    } finally {
      await Promise.all([app.close(), rm(archiveDir, { recursive: true, force: true })]);
    }
  });

  it("queues an issue plan task for kind/bug label plus bot assignment", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const statusReporter = { reportQueued: vi.fn(async () => "label-plan-note") };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: labelledIssuePayload("kind/bug"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "ISSUE_ASSIGNED_PLAN",
      issue: expect.objectContaining({ iid: 7, labels: ["kind/bug"] }),
      rerunReason: "label_plan",
    });
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();

    await app.close();
  });

  it("defers kind/bug label automation while an issue plan task is active", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createIssuePlanTaskInput());
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: labelledIssuePayload("kind/bug"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; taskId: string; reason: string }>()).toEqual({
      status: "deferred",
      taskId: activeTask.id,
      reason: "active_plan_task",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it("queues planned issue implementation directly when copilot/planned has no plan artifact", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const statusReporter = { reportQueued: vi.fn(async () => "label-implementation-note") };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: labelledIssuePayload("copilot/planned"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "ISSUE_PLANNED_IMPLEMENTATION",
      issue: expect.objectContaining({ iid: 7, labels: ["copilot/planned"] }),
      rerunReason: "label_planned_implementation",
    });
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();

    await app.close();
  });

  it("queues planned issue implementation from issue context even when a plan artifact exists", async () => {
    const store = new InMemoryStore();
    const sourceTask = await store.createTask(createIssuePlanTaskInput());
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-hash",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: labelledIssuePayload("copilot/planned"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "ISSUE_PLANNED_IMPLEMENTATION",
      issue: expect.objectContaining({ iid: 7, labels: ["copilot/planned"] }),
      rerunReason: "label_planned_implementation",
    });
    const storedArtifact = await store.getIssuePlanArtifact(artifact.id);
    expect(storedArtifact).toMatchObject({ approvalStatus: "PENDING" });
    expect(storedArtifact?.implementationTaskId).toBeUndefined();

    await app.close();
  });

  it("dedupes duplicate issue assignment handoff webhooks without another note", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const first = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedIssuePayload(),
    });
    const second = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedIssuePayload(),
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json<{ status: string; deduped: boolean }>()).toMatchObject({
      status: "handoff_skipped",
      deduped: true,
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);
    expect(gitlabClient.createIssueNote).toHaveBeenCalledTimes(1);

    await app.close();
  });

  it("dedupes concurrent issue assignment handoff webhooks while the first note is still posting", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    let releaseNote!: () => void;
    const noteBlocked = new Promise<void>((resolve) => {
      releaseNote = resolve;
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => {
        await noteBlocked;
        return { id: 999 };
      }),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const firstResponsePromise = app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedIssuePayload(),
    });
    await vi.waitFor(() => expect(gitlabClient.createIssueNote).toHaveBeenCalledTimes(1));

    const secondResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedIssuePayload(),
    });
    releaseNote();
    const firstResponse = await firstResponsePromise;

    expect(firstResponse.statusCode).toBe(200);
    expect(secondResponse.statusCode).toBe(200);
    expect(firstResponse.json<{ status: string; deduped: boolean }>()).toMatchObject({
      status: "handoff_posted",
      deduped: false,
    });
    expect(secondResponse.json<{ status: string; deduped: boolean }>()).toMatchObject({
      status: "handoff_skipped",
      deduped: true,
    });
    expect(gitlabClient.createIssueNote).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it("fails closed without queueing when issue assignment handoff writeback is unavailable", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedIssuePayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "handoff_skipped",
      reason: "issue_note_writeback_unavailable",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it.each([
    ["bot-authored", "labmate", createConfig()],
    ["ignored-user", "ci-bot", { ...createConfig(), ignoredUsers: ["ci-bot"] }],
  ] satisfies Array<[string, string, AppConfig]>)(
    "ignores %s issue assignment handoff webhooks",
    async (_label, username, config) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      };
      const gitlabClient = {
        getMergeRequest: vi.fn(),
        createIssueNote: vi.fn(async () => ({ id: 999 })),
      };
      const app = await createServerApp({
        config,
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
        gitlabClient,
      });
      const payload = assignedIssuePayload();
      payload.user = { username };

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>()).toEqual({ status: "ignored" });
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(await store.listTasks()).toHaveLength(0);

      await app.close();
    },
  );

  it("posts issue /help command guidance without queueing runner work", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/help"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; target: string }>()).toEqual({
      status: "help_posted",
      target: "issue",
    });
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith({
      projectId: 123,
      issueIid: 7,
      body: expect.stringContaining("CI Agent 帮助"),
    });
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("/plan status"),
      }),
    );
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.not.stringContaining("/review"),
      }),
    );
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);
    expect(sessions.open).not.toHaveBeenCalled();
    expect(sessions.close).not.toHaveBeenCalled();

    await app.close();
  });

  it("posts MR /help command guidance without queueing or opening sessions", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 998 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/help"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; target: string }>()).toEqual({
      status: "help_posted",
      target: "merge_request",
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith({
      projectId: 123,
      mergeRequestIid: 45,
      body: expect.stringContaining("CI Agent 帮助"),
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("/session open"),
      }),
    );
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("/session url"),
      }),
    );
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);
    expect(sessions.open).not.toHaveBeenCalled();
    expect(sessions.close).not.toHaveBeenCalled();

    await app.close();
  });

  it.each(["/fix --help", "/batch --help", "/ci-rebase --help", "/plan approve --help", "/session open --help", "/session url --help", "/session close --help", "/clear-context --help"])(
    "handles %s before write authorization and command side effects",
    async (note) => {
      const store = new InMemoryStore();
      const createContextClearMarker = vi.spyOn(store, "createContextClearMarker");
      const queue = createQueue();
      const sessions = createSessions();
      const getProjectMemberAccessLevel = vi.fn(async () => 20);
      const createMergeRequestNote = vi.fn(async () => ({ id: 996 }));
      const app = await createServerApp({
        config: createConfig(),
        store,
        queue,
        runner: {
          ensurePersistentContainer: vi.fn(),
          stopPersistentContainer: vi.fn(),
        } as unknown as DockerAgentRunner,
        gitlabClient: {
          getMergeRequest: vi.fn(),
          getProjectMemberAccessLevel,
          createMergeRequestNote,
        },
        sessions: sessions as unknown as SessionManager,
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: reviewNotePayload(note),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>()).toMatchObject({ status: "help_posted" });
      expect(getProjectMemberAccessLevel).not.toHaveBeenCalled();
      expect(createMergeRequestNote).toHaveBeenCalledTimes(1);
      expect(createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.stringContaining("适用上下文"),
      }));
      if (note.startsWith("/session ")) {
        expect(createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
          body: expect.stringContaining("Docker 任务终端和 Substrate 需"),
        }));
        if (note !== "/session open --help") {
          expect(createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
            body: expect.stringContaining("签名 Webhook"),
          }));
        }
      }
      expect(createContextClearMarker).not.toHaveBeenCalled();
      expect(sessions.close).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(await store.listTasks()).toHaveLength(0);

      await app.close();
    },
  );

  it("allows cross-context help without executing the queried command", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const createIssueNote = vi.fn(async () => ({ id: 995 }));
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      } as unknown as DockerAgentRunner,
      gitlabClient: { getMergeRequest: vi.fn(), createIssueNote },
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/review --help"),
    });

    expect(response.statusCode).toBe(200);
    expect(createIssueNote).toHaveBeenCalledTimes(1);
    expect(createIssueNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringMatching(/适用上下文：Merge Request[\s\S]*当前查询位置：Issue/),
    }));
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it("posts MR /help when the MR target is carried by object attributes", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 997 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });
    const payload = reviewNotePayload("/help");
    payload.merge_request = undefined;
    payload.object_attributes = {
      note: "/help",
      iid: 45,
      title: "Add feature",
      source_branch: "feature",
      target_branch: "main",
    };

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; target: string }>()).toEqual({
      status: "help_posted",
      target: "merge_request",
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 123,
        mergeRequestIid: 45,
        body: expect.stringContaining("/review"),
      }),
    );
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);
    expect(sessions.open).not.toHaveBeenCalled();
    expect(sessions.close).not.toHaveBeenCalled();

    await app.close();
  });

  it("reuses the current pending MR session instead of creating a duplicate task", async () => {
    const store = new InMemoryStore();
    const existingTask = await store.createTask({
      ...createReviewInput(),
      trigger: "SESSION_OPEN",
    });
    await store.createSession(
      existingTask.id,
      existingTask.agent,
      undefined,
      new Date(Date.now() + 60_000).toISOString(),
      { workspacePath: existingTask.workspacePath },
    );
    const queue = createQueue();
    const sessions = createSessions({
      hasPendingProcess: vi.fn(() => true),
      getAttachDetails: vi.fn(() => ({
        webUrl: `https://ci-agent.example/web/tasks/${existingTask.id}/terminal`,
        cliCommand: "",
        waitingForAttach: true as const,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })),
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 993 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      } as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open"),
    });

    expect(response.json()).toMatchObject({
      status: "session_opened",
      reused: true,
      waitingForAttach: true,
      taskId: existingTask.id,
      webUrl: `https://ci-agent.example/web/tasks/${existingTask.id}/terminal`,
    });
    expect(sessions.open).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(1);
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringMatching(/^通过 GitLab 登录后首次连接 WebTTY 将启动 Agent/),
    }));
    await app.close();
  });

  it.each([
    ["agent_executable_unavailable", new InteractiveExecutableUnavailableError(), "找不到 claude 的可执行文件。请联系管理员安装或配置"],
    ["busy_or_error", new Error(), "请稍后重新执行"],
  ] as const)("reports a failed Claude startup without publishing a terminal or diagnostics (%s)", async (reason, error, hint) => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/group/project/mr-45-g2",
      headSha: "sha-session",
      status: "OPEN",
    });
    error.message = "synthetic runner diagnostics";
    const terminal = new EventEmitter();
    const runner = {
      startInteractive: vi.fn(() => Object.assign(terminal, {
        waitForExecutable: async () => { throw error; },
        terminate: async () => { terminal.emit("close"); },
      })),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async (_note: { body: string }) => ({ id: 993 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open --agent claude"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "session_open_failed", reason, taskId: expect.any(String) });
    const { taskId } = response.json<{ taskId: string }>();
    expect(runner.startInteractive).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude" }));
    await expect(store.getSession(taskId)).resolves.toMatchObject({ status: "CLOSED" });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledTimes(1);
    const note = gitlabClient.createMergeRequestNote.mock.calls[0]![0].body;
    expect(note).toContain(hint);
    expect(note).toContain("/session open --agent claude");
    expect(note).not.toMatch(/可用的交互会话|WebTTY|https?:|ci-agent attach|synthetic runner diagnostics/);
    await expect(store.getTask(taskId)).resolves.toMatchObject({ status: "FAILED", errorMessage: note });
    expect((await store.getLogs(taskId)).some(log => log.message.includes(error.message))).toBe(false);
    await app.close();
  });

  it("opens an MR session against the retained lifecycle container and workspace", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/group/project/mr-45-g2",
      headSha: "sha-session",
      status: "OPEN",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(function (this: unknown) {
        expect(this).toBe(gitlabClient);
        return Promise.resolve({ id: 993 });
      }),
    };
    const statusReporter = { reportQueued: vi.fn() };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: { ...reviewNotePayload("/session open"), [DOCKER_SESSION_OPEN_HEAD_KEY]: "forged-head",
        [DOCKER_LIVE_TURN_APPROVAL_KEY]: { approvalId: "forged-approval" } },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; webUrl: string }>();
    expect(body.status).toBe("session_opened");
    expect(body).not.toHaveProperty("waitingForAttach");
    expect(body.webUrl).toContain("/web/tasks/");
    expect(sessions.open).toHaveBeenCalledWith(
      expect.objectContaining({
        id: body.taskId,
        generation: 2,
        containerId: "ci-agent-mr-123-45-g2",
        workspacePath: "/tmp/ci-agent/group/project/mr-45-g2",
      }),
    );
    const opened = await store.getTask(body.taskId);
    expect(opened?.payload).toHaveProperty(DOCKER_SESSION_OPEN_HEAD_KEY, "sha-session");
    expect(opened?.payload).not.toHaveProperty(DOCKER_LIVE_TURN_APPROVAL_KEY);
    expect(opened?.headSha).toBeUndefined();
    expect(opened).toMatchObject({
      status: "COMPLETED",
      trigger: "SESSION_OPEN",
      triggerActor: {
        username: "alice",
        email: "alice@users.noreply.gitlab.example",
      },
      generation: 2,
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/group/project/mr-45-g2",
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith({
      projectId: 123,
      mergeRequestIid: 45,
      body: expect.stringContaining("当前 MR 有一个可用的交互会话：\n\nWebTTY：https://ci-agent.example/web/tasks/task-1/terminal?token=session-token"),
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("ci-agent attach task-1 --token session-token"),
      }),
    );
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(statusReporter.reportQueued).not.toHaveBeenCalled();

    await app.close();
  });

  it("binds an /ask without --agent to the live session's agent, not the current default", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/group/project/mr-45-g2",
      headSha: "sha-session",
      status: "OPEN",
    });
    let liveTaskId: string | undefined;
    const sessions = createSessions({
      open: vi.fn(async (task: { id: string; agent: AgentName }) => {
        liveTaskId = task.id;
        await store.createSession(task.id, task.agent, "hashed-token", new Date(Date.now() + 60_000).toISOString());
        return { token: "t", webUrl: `https://ci-agent.example/web/tasks/${task.id}/terminal?token=t`, cliCommand: `ci-agent attach ${task.id} --token t` };
      }) as unknown as SessionManager["open"],
      hasActiveProcess: vi.fn((taskId: string) => taskId === liveTaskId),
      getAttachDetails: vi.fn((taskId: string) => taskId === liveTaskId
        ? { webUrl: "https://ci-agent.example/web/tasks/x/terminal?token=t", cliCommand: "ci-agent attach x --token t", expiresAt: new Date(Date.now() + 60_000).toISOString() }
        : undefined),
    });
    // The console default flips to claude AFTER the codex session opened.
    const config = createConfig();
    const app = await createServerApp({
      config,
      store,
      queue: createQueue(),
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient: { getMergeRequest: vi.fn(), createMergeRequestNote: vi.fn(async () => ({ id: 1 })) },
      sessions: sessions as unknown as SessionManager,
    });
    await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload("/session open") });
    expect(liveTaskId).toBeDefined();
    config.defaultAgent = "claude";

    const asked = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload("/ask 这个函数干嘛的") });
    expect(asked.json()).toMatchObject({ status: "queued" });
    // Follows the session (codex), so the worker keeps the retained container.
    expect(await store.getTask(asked.json<{ taskId: string }>().taskId)).toMatchObject({ trigger: "SESSION_ASK", agent: "codex" });

    await app.close();
  });

  it("keeps a session-bound /ask on the session agent when the preference layer would switch it", async () => {
    // Phase 2 obey wiring: the ask task shares the live session's retained
    // container, so its agent is LOCKED at the preflight even when a
    // preference row (simulated by the fake gate) names another CLI. The fake
    // obeys exactly when the real gate would — no explicit agent, no lock —
    // so a missing lock would come back as a claude task and fail here.
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/group/project/mr-45-g2",
      headSha: "sha-session",
      status: "OPEN",
    });
    let liveTaskId: string | undefined;
    const sessions = createSessions({
      open: vi.fn(async (task: { id: string; agent: AgentName }) => {
        liveTaskId = task.id;
        await store.createSession(task.id, task.agent, "hashed-token", new Date(Date.now() + 60_000).toISOString());
        return {
          token: "t",
          webUrl: `https://ci-agent.example/web/tasks/${task.id}/terminal?token=t`,
          cliCommand: `ci-agent attach ${task.id} --token t`,
        };
      }) as unknown as SessionManager["open"],
      hasActiveProcess: vi.fn((taskId: string) => taskId === liveTaskId),
      getAttachDetails: vi.fn((taskId: string) => taskId === liveTaskId
        ? {
          webUrl: "https://ci-agent.example/web/tasks/x/terminal?token=t",
          cliCommand: "ci-agent attach x --token t",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }
        : undefined),
    });
    const preflightIntents: LaunchIntent[] = [];
    const launchGate: TaskLaunchGate = {
      resolvePreferredAgent: vi.fn(async (_intent: LaunchIntent): Promise<AgentName | undefined> => "claude"),
      preflight: vi.fn(async (intent: LaunchIntent): Promise<PreflightResult> => {
        preflightIntents.push(intent);
        const agent = intent.explicit.agent === undefined && intent.lockAgent !== true
          ? "claude"
          : intent.agent;
        return {
          admit: true,
          payload: { providerPreResolved: { agent, resolvedAt: "2026-01-01T00:00:00.000Z" } },
        };
      }),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient: { getMergeRequest: vi.fn(), createMergeRequestNote: vi.fn(async () => ({ id: 1 })) },
      sessions: sessions as unknown as SessionManager,
      launchGate,
    });

    // The session opens on codex via an explicit --agent, which neither the
    // real gate nor the fake may override (explicit intent, no obey).
    const opened = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open --agent codex"),
    });
    expect(opened.json()).toMatchObject({ status: "session_opened" });
    expect(await store.getTask(opened.json<{ taskId: string }>().taskId)).toMatchObject({ agent: "codex" });

    // The preference layer says claude, the live session says codex: the ask
    // stays on codex because the site locked the session's agent.
    const asked = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/ask 这个函数干嘛的"),
    });
    expect(asked.json()).toMatchObject({ status: "queued" });
    expect(preflightIntents.at(-1)).toMatchObject({ agent: "codex", trigger: "SESSION_ASK", lockAgent: true });
    expect(await store.getTask(asked.json<{ taskId: string }>().taskId))
      .toMatchObject({ trigger: "SESSION_ASK", agent: "codex" });

    await app.close();
  });

  it("refuses to reuse a live session for /session open --agent on a different agent", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/group/project/mr-45-g2",
      headSha: "sha-session",
      status: "OPEN",
    });
    const queue = createQueue();
    let liveTaskId: string | undefined;
    const sessions = createSessions({
      open: vi.fn(async (task: { id: string; agent: AgentName }) => {
        liveTaskId = task.id;
        await store.createSession(task.id, task.agent, "hashed-token", new Date(Date.now() + 60_000).toISOString());
        return {
          token: "session-token",
          webUrl: `https://ci-agent.example/web/tasks/${task.id}/terminal?token=session-token`,
          cliCommand: `ci-agent attach ${task.id} --token session-token`,
        };
      }) as unknown as SessionManager["open"],
      hasActiveProcess: vi.fn((taskId: string) => taskId === liveTaskId),
      getAttachDetails: vi.fn((taskId: string) => taskId === liveTaskId
        ? {
            webUrl: `https://ci-agent.example/web/tasks/${taskId}/terminal?token=session-token`,
            cliCommand: `ci-agent attach ${taskId} --token session-token`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        : undefined),
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 991 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    // Default agent (codex) opens a session.
    expect((await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload("/session open") })).json())
      .toMatchObject({ status: "session_opened" });
    expect(liveTaskId).toBeDefined();

    // Asking for claude must not hand back the codex terminal as `reused`.
    const switched = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open --agent claude"),
    });
    expect(switched.json()).toMatchObject({
      status: "session_open_skipped",
      reason: "active_session_agent_mismatch",
      taskId: liveTaskId,
      activeAgent: "codex",
      requestedAgent: "claude",
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: expect.stringContaining("/session close") }),
    );
    expect(sessions.open).toHaveBeenCalledTimes(1);

    // /ask on another agent would make the worker recreate the shared retained
    // container under the live codex terminal — refused the same way.
    const asked = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/ask --agent claude 这个函数干嘛的"),
    });
    expect(asked.json()).toMatchObject({ status: "ask_skipped", reason: "active_session_agent_mismatch", activeAgent: "codex" });
    expect(await store.listTasks()).toHaveLength(1);
    // Same agent asks normally.
    const askedSame = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload("/ask --agent codex 这个函数干嘛的") });
    expect(askedSame.json()).toMatchObject({ status: "queued" });
    expect(await store.getTask(askedSame.json<{ taskId: string }>().taskId)).toMatchObject({ agent: "codex" });

    // Same agent, or no --agent at all, still reuses.
    expect((await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload("/session open --agent codex") })).json())
      .toMatchObject({ status: "session_opened", reused: true, taskId: liveTaskId });
    expect((await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload("/session open") })).json())
      .toMatchObject({ status: "session_opened", reused: true, taskId: liveTaskId });

    await app.close();
  });

  it("backfills a PENDING task to COMPLETED when a redelivery reuses the live session", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/group/project/mr-45-g2",
      headSha: "sha-session",
      status: "OPEN",
    });
    const queue = createQueue();
    let liveTaskId: string | undefined;
    // The first delivery opens the session for real (store row + live
    // process) but its COMPLETED write hits a transient DB error, so the
    // webhook 500s with a live session behind a PENDING task.
    let failNextCompletedWrite = true;
    const originalUpdateTask = store.updateTask.bind(store);
    store.updateTask = (async (taskId: string, patch: Record<string, unknown>) => {
      if (patch["status"] === "COMPLETED" && failNextCompletedWrite) {
        failNextCompletedWrite = false;
        throw new Error("transient db failure");
      }
      return originalUpdateTask(taskId, patch as never);
    }) as typeof store.updateTask;
    const sessions = createSessions({
      open: vi.fn(async (task: { id: string; agent: AgentName }) => {
        liveTaskId = task.id;
        await store.createSession(
          task.id,
          task.agent,
          "hashed-token",
          new Date(Date.now() + 60_000).toISOString(),
        );
        return {
          token: "session-token",
          webUrl: `https://ci-agent.example/web/tasks/${task.id}/terminal?token=session-token`,
          cliCommand: `ci-agent attach ${task.id} --token session-token`,
          itermUrl: `iterm2:/command?c=ci-agent%20attach%20${task.id}`,
        };
      }) as unknown as SessionManager["open"],
      hasActiveProcess: vi.fn((taskId: string) => taskId === liveTaskId),
      getAttachDetails: vi.fn((taskId: string) => taskId === liveTaskId
        ? {
            webUrl: `https://ci-agent.example/web/tasks/${taskId}/terminal?token=session-token`,
            cliCommand: `ci-agent attach ${taskId} --token session-token`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        : undefined),
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 991 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      } as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    const first = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open"),
    });
    expect(first.statusCode).toBe(500);
    expect(liveTaskId).toBeDefined();
    await expect(store.getTask(liveTaskId!)).resolves.toMatchObject({ status: "PENDING" });

    const redelivery = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open"),
    });

    expect(redelivery.statusCode).toBe(200);
    expect(redelivery.json()).toMatchObject({
      status: "session_opened",
      reused: true,
      taskId: liveTaskId,
    });
    await expect(store.getTask(liveTaskId!)).resolves.toMatchObject({
      status: "COMPLETED",
      completedAt: expect.any(String),
    });
    expect(sessions.open).toHaveBeenCalledTimes(1);
    expect(await store.listTasks()).toHaveLength(1);

    await app.close();
  });

  it("keeps a task CANCELLED and publishes no link when the reuse backfill loses the race", async () => {
    const store = new InMemoryStore();
    const existingTask = await store.createTask({
      ...createReviewInput(),
      trigger: "SESSION_OPEN",
    });
    await store.createSession(
      existingTask.id,
      existingTask.agent,
      undefined,
      new Date(Date.now() + 60_000).toISOString(),
      { workspacePath: existingTask.workspacePath },
    );
    const queue = createQueue();
    // A concurrent MR close / cancel wins the race: it conditionally moves the
    // PENDING task to CANCELLED and tears the live session down right before
    // the reuse backfill issues its own conditional write.
    let sessionAlive = true;
    const originalAddLog = store.addLog.bind(store);
    store.addLog = (async (taskId: string, stream: string, message: string) => {
      const result = await originalAddLog(taskId, stream as never, message);
      if (message === "Interactive session already open") {
        await store.updateTaskIfStatus(taskId, "PENDING", {
          status: "CANCELLED",
          completedAt: new Date().toISOString(),
        });
        sessionAlive = false;
      }
      return result;
    }) as typeof store.addLog;
    const sessions = createSessions({
      hasPendingProcess: vi.fn(() => sessionAlive),
      hasActiveProcess: vi.fn(() => sessionAlive),
      getAttachDetails: vi.fn(() => sessionAlive
        ? {
            webUrl: `https://ci-agent.example/web/tasks/${existingTask.id}/terminal`,
            cliCommand: "",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        : undefined),
    });
    const publishedNoteBodies: string[] = [];
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async (note: { body: string }) => {
        publishedNoteBodies.push(note.body);
        return { id: 994 };
      }),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      } as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toMatchObject({ reused: true });
    await expect(store.getTask(existingTask.id)).resolves.toMatchObject({ status: "CANCELLED" });
    for (const body of publishedNoteBodies) {
      expect(body).not.toContain("/terminal");
    }
    await app.close();
  });

  it("does not backfill COMPLETED or publish a link when the MR lifecycle is already CLOSED", async () => {
    const store = new InMemoryStore();
    const existingTask = await store.createTask({
      ...createReviewInput(),
      trigger: "SESSION_OPEN",
    });
    await store.createSession(
      existingTask.id,
      existingTask.agent,
      undefined,
      new Date(Date.now() + 60_000).toISOString(),
      { workspacePath: existingTask.workspacePath },
    );
    // The MR close handler records the CLOSED lifecycle before
    // cancelActiveMergeRequestTasks flips this task to CANCELLED. A redelivery
    // landing inside that window still sees a PENDING task behind a live
    // session, so the reuse backfill must refuse to write COMPLETED (a status
    // the PENDING/RUNNING cancel sweep would never revisit) and must not
    // publish a WebTTY link for a session the close is tearing down.
    await store.closeMergeRequestLifecycle(123, 45, { eventTime: new Date(40_000).toISOString() });
    const queue = createQueue();
    const sessions = createSessions({
      hasPendingProcess: vi.fn(() => true),
      hasActiveProcess: vi.fn(() => true),
      getAttachDetails: vi.fn(() => ({
        webUrl: `https://ci-agent.example/web/tasks/${existingTask.id}/terminal`,
        cliCommand: "",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })),
    });
    const publishedNoteBodies: string[] = [];
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async (note: { body: string }) => {
        publishedNoteBodies.push(note.body);
        return { id: 995 };
      }),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      } as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open"),
    });

    expect(response.json()).not.toMatchObject({ reused: true });
    expect((await store.getTask(existingTask.id))?.status).not.toBe("COMPLETED");
    for (const body of publishedNoteBodies) {
      expect(body).not.toContain("/terminal");
    }
    await app.close();
  });

  it("fails closed for /session open when no retained MR context exists", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 991 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; reason: string; taskId: string }>();
    expect(body).toMatchObject({
      status: "session_open_failed",
      reason: "no_resumable_context",
    });
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      status: "FAILED",
      trigger: "SESSION_OPEN",
      errorMessage: expect.stringContaining("No resumable Codex session context"),
    });
    await expect(store.getSession(body.taskId)).resolves.toBeUndefined();
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 123,
        mergeRequestIid: 45,
        body: expect.stringContaining("没有可恢复的 Codex 会话"),
      }),
    );
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(sessions.open).not.toHaveBeenCalled();

    await app.close();
  });

  it("fails closed for /session open when an open MR lifecycle lacks retained context", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 3,
      containerId: "",
      workspacePath: "",
      headSha: "sha-session-missing-context",
      status: "OPEN",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 992 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session open"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; reason: string; taskId: string }>();
    expect(body).toMatchObject({
      status: "session_open_failed",
      reason: "no_resumable_context",
    });
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      status: "FAILED",
      trigger: "SESSION_OPEN",
      generation: 3,
      errorMessage: expect.stringContaining("No resumable Codex session context"),
    });
    await expect(store.getSession(body.taskId)).resolves.toBeUndefined();
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 123,
        mergeRequestIid: 45,
        body: expect.stringContaining("没有可恢复的 Codex 会话"),
      }),
    );
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(sessions.open).not.toHaveBeenCalled();

    await app.close();
  });

  describe("/session open without a retained Docker container", () => {
    async function sessionOpenAfterReview(record: Record<string, unknown> | undefined) {
      const store = new InMemoryStore();
      const reserved = await store.reserveMergeRequestReviewTask(createReviewInput({
        headSha: "sha-original-review",
        payload: { object_kind: "merge_request", ...(record ?? {}) },
      }));
      const reviewId = reserved.task!.id;
      await store.updateTask(reviewId, { status: "RUNNING", startedAt: new Date().toISOString() });
      await store.upsertMergeRequestLifecycle({
        projectId: 123, mergeRequestIid: 45, generation: 1, containerId: "", workspacePath: "/var/lib/ci-agent/repositories/123/45",
        headSha: "sha-original-review", status: "OPEN", onlyIfMissing: true,
      });
      await store.finalizeMergeRequestReviewTask({ taskId: reviewId, status: "COMPLETED", completedAt: new Date().toISOString() });
      expect(await store.getMergeRequestLifecycle(123, 45)).toMatchObject({ containerId: "", workspacePath: "" });

      const sessions = createSessions();
      const gitlabClient = { getMergeRequest: vi.fn(), createMergeRequestNote: vi.fn(async () => ({ id: 993 })) };
      const app = await createServerApp({
        config: createConfig(),
        store,
        queue: createQueue(),
        runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
        gitlabClient,
        sessions: sessions as unknown as SessionManager,
      });
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload("/session open") });
      await app.close();
      expect(response.json()).toMatchObject({ status: "session_open_failed", reason: "no_resumable_context" });
      expect(sessions.open).not.toHaveBeenCalled();
      return (gitlabClient.createMergeRequestNote.mock.calls as unknown as [{ body: string }][])[0]![0].body;
    }

    it("keeps the old wording when the task ran on Docker or carries no runner record (tasks from before R2b)", async () => {
      for (const record of [{ runnerRoute: "docker" }, undefined]) {
        const note = await sessionOpenAfterReview(record);
        expect(note).toContain("runner 容器");
        expect(note).not.toContain("AX");
      }
    });
  });

  it("explains how to obtain a retained workspace", () => {
    expect(formatNoResumableSessionOpenNote()).toContain("runner 容器");
    expect(formatNoResumableSessionOpenNote()).not.toContain("AX");
  });

  it.each([false, true])("posts an existing Docker /session url without queueing when native Sessions are enabled=%s", async (native) => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({ headSha: "session-url-active" }));
    await store.createSession(task.id, "codex", "hashed-token", new Date(Date.now() + 60_000).toISOString());
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions({
      substrateSessionsAvailable: vi.fn(() => native),
      getAttachDetails: vi.fn((taskId) => taskId === task.id
        ? {
            webUrl: `https://ci-agent.example/web/tasks/${task.id}/terminal?token=existing-token`,
            cliCommand: `ci-agent attach ${task.id} --token existing-token`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        : undefined),
      hasActiveProcess: vi.fn((taskId) => taskId === task.id),
      closeExpired: vi.fn(async () => { throw new Error("unrelated expiry audit unavailable"); }),
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(function (this: unknown) {
        expect(this).toBe(gitlabClient);
        return Promise.resolve({ id: 996 });
      }),
    };
    const statusReporter = { reportQueued: vi.fn() };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session url"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; taskId: string }>()).toEqual({
      status: "session_url_posted",
      taskId: task.id,
    });
    expect(sessions.closeExpired).not.toHaveBeenCalled();
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith({
      projectId: 123,
      mergeRequestIid: 45,
      body: expect.stringContaining(`https://ci-agent.example/web/tasks/${task.id}/terminal?token=existing-token`),
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(`ci-agent attach ${task.id} --token existing-token`),
      }),
    );
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(statusReporter.reportQueued).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(1);
    expect(sessions.open).not.toHaveBeenCalled();
    expect(sessions.close).not.toHaveBeenCalled();

    await app.close();
  });

  it("posts a no-active response for /session url without creating runner work", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions({
      closeExpired: vi.fn(async () => []),
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 994 })),
    };
    const statusReporter = { reportQueued: vi.fn() };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session url"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; active: boolean }>()).toEqual({
      status: "session_url_posted",
      active: false,
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("没有可用的交互会话"),
      }),
    );
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.not.stringContaining("token="),
      }),
    );
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(statusReporter.reportQueued).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);
    expect(sessions.open).not.toHaveBeenCalled();
    expect(sessions.close).not.toHaveBeenCalled();

    await app.close();
  });

  it("does not repost stale /session url details when the process is missing", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput({ headSha: "session-url-stale" }));
    await store.createSession(task.id, "codex", "stale-hash", new Date(Date.now() + 60_000).toISOString());
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions({
      getAttachDetails: vi.fn((taskId) => taskId === task.id
        ? {
            webUrl: `https://ci-agent.example/web/tasks/${task.id}/terminal?token=stale-token`,
            cliCommand: `ci-agent attach ${task.id} --token stale-token`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        : undefined),
      hasActiveProcess: vi.fn(() => false),
      closeExpired: vi.fn(async () => []),
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 993 })),
    };
    const statusReporter = { reportQueued: vi.fn() };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session url"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; active: boolean }>()).toEqual({
      status: "session_url_posted",
      active: false,
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.not.stringContaining("stale-token"),
      }),
    );
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(statusReporter.reportQueued).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(1);
    expect(sessions.open).not.toHaveBeenCalled();
    expect(sessions.close).not.toHaveBeenCalled();

    await app.close();
  });

  it("skips /session url when MR note writeback is unavailable", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions();
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session url"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "session_url_skipped",
      reason: "merge_request_note_writeback_unavailable",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);
    expect(sessions.open).not.toHaveBeenCalled();
    expect(sessions.close).not.toHaveBeenCalled();

    await app.close();
  });

  it("closes only the latest active MR session for /session close", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const older = await store.createTask(createReviewInput({ headSha: "session-close-older" }));
    await store.createSession(older.id, "codex", "older-hash", new Date(Date.now() + 60_000).toISOString());
    await new Promise((resolve) => setTimeout(resolve, 1));
    const latest = await store.createTask(createReviewInput({ headSha: "session-close-latest" }));
    await store.createSession(latest.id, "codex", "latest-hash", new Date(Date.now() + 60_000).toISOString());
    const otherMr = await store.createTask(createReviewInput({
      headSha: "session-close-other",
      mergeRequest: {
        iid: 46,
        title: "Other MR",
        sourceBranch: "feature-2",
        targetBranch: "main",
      },
    }));
    await store.createSession(otherMr.id, "codex", "other-hash", new Date(Date.now() + 60_000).toISOString());
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions({
      closeExpired: vi.fn(async () => { throw new Error("unrelated expiry audit unavailable"); }),
      close: vi.fn(async (taskId: string) => {
        await store.closeSession(taskId);
      }),
    });
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createMergeRequestNote: vi.fn(async () => ({ id: 995 })),
    };
    const statusReporter = { reportQueued: vi.fn() };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      sessions: sessions as unknown as SessionManager,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/session close"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; taskId: string }>()).toEqual({
      status: "session_closed",
      taskId: latest.id,
    });
    expect(sessions.closeExpired).not.toHaveBeenCalled();
    expect(sessions.close).toHaveBeenCalledWith(latest.id);
    await expect(store.getSession(latest.id)).resolves.toMatchObject({ status: "CLOSED" });
    await expect(store.getSession(older.id)).resolves.toMatchObject({ status: "OPEN" });
    await expect(store.getSession(otherMr.id)).resolves.toMatchObject({ status: "OPEN" });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(statusReporter.reportQueued).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(3);

    await app.close();
  });

  it("fails closed for /help when target writeback is unavailable", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const sessions = createSessions();
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      sessions: sessions as unknown as SessionManager,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/help"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "help_skipped",
      reason: "merge_request_note_writeback_unavailable",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);
    expect(sessions.open).not.toHaveBeenCalled();
    expect(sessions.close).not.toHaveBeenCalled();

    await app.close();
  });

  it.each([
    ["assigned MR review", assignedMergeRequestPayload, "MR_ASSIGNED_REVIEW"],
    ["slash review", () => reviewNotePayload("/review --scope full"), "SLASH_REVIEW"],
    ["bare slash review", () => reviewNotePayload("/review"), "SLASH_REVIEW"],
    ["bare slash fix", () => reviewNotePayload("/fix"), "MR_FIX_PLAN"],
    ["slash fix", () => reviewNotePayload("/fix implement the requested change"), "MR_FIX_PLAN"],
    ["slash batch", () => reviewNotePayload("/batch\n- fix the first issue"), "MR_FIX_PLAN"],
    ["ci rebase", () => reviewNotePayload("/ci-rebase"), "CI_REBASE"],
    ["ci commits", () => reviewNotePayload("/ci-commits"), "CI_COMMITS"],
  ] satisfies Array<[string, () => GitLabWebhookPayload, TriggerType]>)(
    "creates an initial status note for queued %s tasks",
    async (_label, payloadFactory, trigger) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      };
      const statusReporter = {
        reportQueued: vi.fn(async () => "998"),
      };
      const app = await createServerApp({
        config: createConfig(),
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
        statusReporter,
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: payloadFactory(),
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; taskId: string }>();
      expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
      await vi.waitFor(() =>
        expect(statusReporter.reportQueued).toHaveBeenCalledWith(expect.objectContaining({ id: body.taskId, trigger }))
      );
      await vi.waitFor(async () => {
        expect(await store.getTask(body.taskId)).toMatchObject({
          trigger,
          statusNoteId: "998",
          statusNoteState: "CREATED",
        });
      });

      await app.close();
    },
  );

  it.each([
    ["slash fix", () => reviewNotePayload("/fix implement the requested change"), "MR_FIX_PLAN"],
    ["slash batch", () => reviewNotePayload("/batch\n- fix the first issue"), "MR_FIX_PLAN"],
    ["ci rebase", () => reviewNotePayload("/ci-rebase"), "CI_REBASE"],
    ["ci commits", () => reviewNotePayload("/ci-commits"), "CI_COMMITS"],
  ] satisfies Array<[string, () => GitLabWebhookPayload, TriggerType]>)(
    "still queues %s when MR auto-fix is disabled",
    async (_label, payloadFactory, trigger) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = {
        ensurePersistentContainer: vi.fn(),
        stopPersistentContainer: vi.fn(),
      };
      const app = await createServerApp({
        config: { ...createConfig(), mrAutoFixEnabled: false },
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: payloadFactory(),
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; taskId: string }>();
      expect(body.status).toBe("queued");
      expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
      await expect(store.getTask(body.taskId)).resolves.toMatchObject({ trigger });

      await app.close();
    },
  );

  it("queues ci-rebase directly without creating an MR fix plan", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-from-api",
        source_branch: "feature",
        target_branch: "main",
      })),
      getBranchHeadSha: vi.fn(async () => "a".repeat(40)),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const statusReporter = { reportQueued: vi.fn(async () => "ci-rebase-note") };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      statusReporter,
    });
    const payload = reviewNotePayload("/ci-rebase --no-inherit-context");
    payload.object_attributes = { ...payload.object_attributes, id: 789 };
    payload.merge_request = { ...payload.merge_request!, source: { id: 456, path_with_namespace: "fork/project" } };

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body).toMatchObject({ status: "queued" });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(gitlabClient.getBranchHeadSha).toHaveBeenCalledWith(123, "main");
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "CI_REBASE",
      command: { kind: "ci-rebase", inheritContext: false },
      headSha: "sha-from-payload",
      mergeRequest: { sourceProject: { id: 456 }, targetProject: { id: 123 } },
      payload: expect.objectContaining({
        ciRebase: expect.objectContaining({
          sourceBranch: "feature",
          targetBranch: "main",
          targetRemoteRef: "refs/remotes/origin/main",
          targetProjectId: 123,
          targetHeadSha: "a".repeat(40),
          actorUsername: "alice",
          noteId: "789",
          inheritContext: false,
        }),
        runnerContextReuse: expect.objectContaining({
          inheritContext: false,
          target: "mr_fix_plan",
        }),
      }),
    });
    await expect(store.getLatestMergeRequestPlanArtifact(123, 45)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    expect(gitlabClient.createMergeRequestNote).not.toHaveBeenCalled();

    await app.close();
  });

  it("ignores ci-rebase on issue notes", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/ci-rebase"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "ignored",
      reason: "ci_rebase_requires_merge_request",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(0);

    await app.close();
  });

  it("queues slash fix plans with inherited MR context by default and allows disabling it", async () => {
    const store = new InMemoryStore();
    const previousTask = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-payload",
      dedupeSuffix: "previous-plan",
    }));
    await store.updateTask(previousTask.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
    });
    const previousArtifact = await store.createMergeRequestPlanArtifact({
      id: "mr-context-artifact",
      taskId: previousTask.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-from-payload",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-context-plan-hash",
      sourcePath: "/tmp/mr-plan.md",
      sourceTokenHash: "token-hash",
      publicSourceUrl: "https://robot.example/web/plans/mr-context-artifact/source.md?token=secret",
      plannotatorUrl: "https://plannotator.example/a/mr-context-artifact",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mrAutoFixEnabled: false },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const inheritedResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/fix"),
    });
    const inheritedTask = await store.getTask(inheritedResponse.json<{ taskId: string }>().taskId);
    const inheritedPayload = isRecord(inheritedTask?.payload) ? inheritedTask.payload : {};
    const inheritedReuse = isRecord(inheritedPayload["runnerContextReuse"]) ? inheritedPayload["runnerContextReuse"] : {};
    expect(inheritedReuse).toMatchObject({
      inheritContext: true,
      target: "mr_fix_plan",
      previous: {
        source: "plan_artifact",
        artifactId: previousArtifact.id,
        planHash: previousArtifact.planHash,
        taskId: previousTask.id,
      },
    });
    expect(isRecord(inheritedPayload["mrFixPlan"]) ? inheritedPayload["mrFixPlan"]["inheritContext"] : undefined).toBe(true);
    expect(inheritedTask?.command).toMatchObject({
      kind: "fix",
      instruction: DEFAULT_FIX_INSTRUCTION,
    });

    await store.updateTask(inheritedTask?.id ?? "", {
      status: "COMPLETED",
      completedAt: new Date(1).toISOString(),
    });
    const disabledPayloadInput = reviewNotePayload("/fix --no-inherit-context");
    disabledPayloadInput.object_attributes = {
      ...disabledPayloadInput.object_attributes,
      id: 789,
    };
    const disabledResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: disabledPayloadInput,
    });
    const disabledTask = await store.getTask(disabledResponse.json<{ taskId: string }>().taskId);
    const disabledPayload = isRecord(disabledTask?.payload) ? disabledTask.payload : {};
    expect(isRecord(disabledPayload["runnerContextReuse"]) ? disabledPayload["runnerContextReuse"] : {}).toMatchObject({
      inheritContext: false,
      target: "mr_fix_plan",
      disabledReason: "no_inherit_context_flag",
    });
    expect(disabledTask?.command).toMatchObject({
      kind: "fix",
      instruction: DEFAULT_FIX_INSTRUCTION,
      inheritContext: false,
    });

    await app.close();
  });

  it("clears MR fix-plan context for subsequent slash fix commands", async () => {
    const store = new InMemoryStore();
    const previousTask = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-payload",
      dedupeSuffix: "previous-plan-clear-context",
    }));
    await store.updateTask(previousTask.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
    });
    await store.createMergeRequestPlanArtifact({
      id: "mr-clear-context-artifact",
      taskId: previousTask.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-from-payload",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-clear-context-plan-hash",
      sourcePath: "/tmp/mr-plan.md",
      sourceTokenHash: "clear-context-token-hash",
      publicSourceUrl: "https://robot.example/web/plans/mr-clear-context-artifact/source.md?token=secret",
      plannotatorUrl: "https://plannotator.example/a/mr-clear-context-artifact",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => {
        throw new Error("not found");
      }),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: { ...createConfig(), mrAutoFixEnabled: false },
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const clearResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/clear-context fix"),
    });

    expect(clearResponse.statusCode).toBe(200);
    expect(clearResponse.json<{ status: string; scope: string }>()).toMatchObject({
      status: "context_cleared",
      scope: "fix",
    });
    expect(gitlabClient.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("上下文继承已清理"),
    }));

    const fixPayload = reviewNotePayload("/fix implement after clearing context");
    fixPayload.object_attributes = {
      ...fixPayload.object_attributes,
      id: 790,
    };
    const fixResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: fixPayload,
    });
    const task = await store.getTask(fixResponse.json<{ taskId: string }>().taskId);
    const payload = isRecord(task?.payload) ? task.payload : {};
    const reuse = isRecord(payload["runnerContextReuse"]) ? payload["runnerContextReuse"] : {};
    expect(reuse).toMatchObject({
      inheritContext: true,
      target: "mr_fix_plan",
    });
    expect(reuse["previous"]).toBeUndefined();
    const mrFixPlan = isRecord(payload["mrFixPlan"]) ? payload["mrFixPlan"] : {};
    expect(mrFixPlan["previousTaskId"]).toBeUndefined();

    await app.close();
  });

  it("keeps an issue plan chain on the agent that wrote the plan when the default changes", async () => {
    const store = new InMemoryStore();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const planTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: {
        id: 123,
        pathWithNamespace: "group/project",
        webUrl: "https://gitlab.example/group/project",
        defaultBranch: "main",
      },
      issue: {
        iid: 7,
        title: "Plan rollout",
        description: "Need a plan.",
        state: "opened",
        webUrl: "https://gitlab.example/group/project/-/issues/7",
      },
      agent: "claude",
      payload: assignedIssuePayload(),
    });
    await store.updateTask(planTask.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
    await store.createIssuePlanArtifact({
      taskId: planTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    // The console default has since moved to codex; the chain must not follow it.
    const app = await createServerApp({
      config: { ...createConfig(), defaultAgent: "codex" },
      launchGate: {
        resolvePreferredAgent: vi.fn(async () => "codex" as const),
        preflight: vi.fn(async (intent: LaunchIntent): Promise<PreflightResult> => ({
          admit: true,
          payload: { providerPreResolved: {
            agent: intent.lockAgent ? intent.agent : "codex",
            resolvedAt: new Date().toISOString(),
          } },
        })),
      },
      store,
      queue: createQueue(),
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const mismatch = await app.inject({
      method: "POST", url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan --agent codex revise change the rollout"),
    });
    expect(mismatch.json()).toMatchObject({ status: "ignored", reason: "plan_agent_mismatch" });
    expect(await store.listActiveIssuePlanTasks(123, 7)).toEqual([]);
    const revised = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan revise tighten the rollout"),
    });
    expect(await store.getTask(revised.json<{ taskId: string }>().taskId)).toMatchObject({
      trigger: "ISSUE_PLAN_REVISED",
      agent: "claude",
    });
    await store.updateTask(revised.json<{ taskId: string }>().taskId, { status: "COMPLETED", completedAt: new Date().toISOString() });

    const approved = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });
    expect(await store.getTask(approved.json<{ taskId: string }>().taskId)).toMatchObject({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      agent: "claude",
    });

    await app.close();
  });

  it("approves the latest issue plan and queues implementation from /plan approve", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "approval-task-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: {
        id: 123,
        pathWithNamespace: "group/project",
        webUrl: "https://gitlab.example/group/project",
        defaultBranch: "main",
      },
      issue: {
        iid: 7,
        title: "Plan rollout",
        description: "Need a plan.",
        state: "opened",
        webUrl: "https://gitlab.example/group/project/-/issues/7",
      },
      agent: "codex",
      payload: assignedIssuePayload(),
      statusNoteId: "source-note",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await vi.waitFor(() =>
      expect(statusReporter.reportQueued).toHaveBeenCalledWith(
        expect.objectContaining({ id: body.taskId, trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION" }),
      )
    );
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      rerunReason: "plan_approved",
      statusNoteId: "source-note",
    });
    expect(task?.payload).toMatchObject({
      approvedPlan: {
        artifactId: artifact.id,
        planHash: "plan-sha",
        plannotatorUrl: "https://plannotator.example/a/plan",
        approvalNoteId: "456",
      },
    });
    await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({
      approvalStatus: "APPROVED",
      approvalNoteId: "456",
      approvedByUsername: "alice",
      implementationTaskId: body.taskId,
    });
    expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
    expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();

    await app.close();
  });

  it.each(["docker", "substrate"])("applies only the scoped draft grant before MR approval and retry on %s", async backend => {
    const store = new InMemoryStore(), queue = createQueue(), config = createConfig();
    const headSha = "a".repeat(40), scoped = backend === "substrate";
    const target = { projectId: 123, mergeRequestIid: 45, headSha, generation: 1 };
    await store.upsertMergeRequestLifecycle({ ...target, status: "OPEN", generationStartedAt: new Date().toISOString(),
      containerId: "", workspacePath: "" });
    const plan = await store.createTask(createReviewInput({ trigger: "MR_FIX_PLAN", generation: 1, headSha, statusNoteId: "417" }));
    await store.updateTask(plan.id, { status: "COMPLETED" });
    const artifact = await store.createMergeRequestPlanArtifact({ ...target, taskId: plan.id, sourceBranch: "feature",
      targetBranch: "main", planHash: "b".repeat(64), sourcePath: "/tmp/fixture/plan.md", sourceTokenHash: "fixture",
      publicSourceUrl: "https://example.test/plan.md", plannotatorUrl: "https://example.test/plan" });
    const grant = { project: plan.project, mergeRequestIid: 45, headSha, sourceBranch: "feature", gitlabUserId: 7 };
    const options = { project: plan.project, scopedMrImplementation: grant, modelProvider: "codex-native-oauth",
      receipts: { gitCandidate: async () => undefined }, allowApprovedMrImplementation: true } as unknown as ConstructorParameters<typeof SubstrateReviewDispatcher>[0];
    const dispatcher = new SubstrateReviewDispatcher({ ...options, scopedMrImplementation: undefined,
      project: { id: 5, pathWithNamespace: "group/primary" } }, scoped ? [new SubstrateReviewDispatcher(options)] : []);
    const live = { project_id: 123, iid: 45, source_project_id: 123, target_project_id: 123, source_branch: "feature",
      target_branch: "main", sha: headSha, diff_refs: { head_sha: headSha }, state: "opened", draft: true };
    const getMergeRequest = vi.fn(async () => live);
    const { gitlab, cache } = enforceGateDeps(store, config);
    const app = await createServerApp({ config, store, queue, runner: {} as DockerAgentRunner,
      gitlabClient: { getMergeRequest, createMergeRequestNote: async () => ({ id: 901 }) },
      nativeReviewScope: task => dispatcher.forTask(task).supportsScope(task),
      launchGate: createTaskLaunchGate({ gitlab, cache, config, store,
        runnerSupport: createAddonRunnerSupport(config, dispatcher) }) });
    let note = 500;
    const approve = async (id: number, branch = "feature") => {
      const payload = reviewNotePayload("/plan approve");
      payload.user = { id, username: "developer-" + id };
      payload.object_attributes!.id = ++note;
      payload.merge_request!.source_branch = branch;
      payload.merge_request!.last_commit = { id: headSha };
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
      expect(response.statusCode).toBe(200);
      return response.json<{ status: string; taskId: string }>();
    };
    const blocked = { status: "blocked", reason: "runner_environment_unsupported" };
    const read = () => store.getMergeRequestPlanArtifact(artifact.id);
    try {
      if (scoped) {
        const before = await store.getTask(plan.id);
        expect(await approve(8)).toMatchObject(blocked);
        expect(await approve(7, "other")).toMatchObject(blocked);
        for (const change of [{ source_branch: "other" }, { source_project_id: 9 }, { draft: false }, { sha: "c".repeat(40) }]) {
          getMergeRequest.mockResolvedValueOnce({ ...live, ...change });
          expect(await approve(7)).toMatchObject(blocked);
        }
        expect(await read()).toEqual(artifact);
        expect(await store.getTask(plan.id)).toEqual(before);
        expect(await store.listTasks()).toHaveLength(1);
        expect(queue.enqueue).not.toHaveBeenCalled();
      }
      const { status, taskId } = await approve(scoped ? 7 : 8);
      expect(status).toBe("queued");
      expect(await read()).toMatchObject({ approvalStatus: "APPROVED", implementationTaskId: taskId });
      expect(queue.enqueue).toHaveBeenCalledWith(taskId);
      if (!scoped) return;
      const original = await read();
      const payload = payloadWithSubstrateReview((await store.getTask(taskId))!.payload);
      await store.updateTask(taskId, { status: "FAILED", payload });
      expect(await approve(8)).toMatchObject(blocked);
      const rerun = () => app.inject({ method: "POST", url: `/api/tasks/${taskId}/rerun`, payload: {} });
      grant.gitlabUserId = 8;
      expect((await rerun()).json()).toMatchObject(blocked);
      grant.gitlabUserId = 7;
      getMergeRequest.mockResolvedValueOnce({ ...live, draft: false });
      expect((await rerun()).json()).toMatchObject(blocked);
      expect(await read()).toEqual(original);
      expect(await store.listTasks()).toHaveLength(2);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      const response = await rerun();
      expect(response.statusCode, response.body).toBe(200);
      const retry = response.json<{ taskId: string }>();
      expect(retry.taskId).not.toBe(taskId);
      expect(await read()).toMatchObject({ implementationTaskId: retry.taskId, approvalActor: { gitlabUserId: 7 } });
      expect(queue.enqueue).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });

  it("approves the latest MR plan by updating its original status note", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-payload",
      generation: 1,
      dedupeSuffix: "mr-plan-approval-source",
      statusNoteId: "mr-source-note",
    }));
    const artifact = await store.createMergeRequestPlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-from-payload",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-plan-sha",
      sourcePath: "/tmp/mr-plan.md",
      sourceTokenHash: "mr-plan-token",
      publicSourceUrl: "https://robot.example/web/plans/mr-plan/source.md?token=secret",
      plannotatorUrl: "https://plannotator.example/a/mr-plan",
      plannotatorJson: { url: "https://plannotator.example/a/mr-plan" },
    });
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const statusReporter = { reportQueued: vi.fn(async () => "mr-implementation-note") };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload" })),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
      statusNoteId: "mr-source-note",
    });
    expect(statusReporter.reportQueued).toHaveBeenCalledWith(expect.objectContaining({ statusNoteId: "mr-source-note" }));
    await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({ statusNoteId: "mr-source-note" });
    await expect(store.getMergeRequestPlanArtifact(artifact.id)).resolves.toMatchObject({
      approvalStatus: "APPROVED",
      implementationTaskId: body.taskId,
    });
    expect(gitlabClient.createMergeRequestNote).not.toHaveBeenCalled();

    await app.close();
  });

  it("reports issue plan status from /plan status", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask(createIssuePlanTaskInput());
    await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan status"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toEqual({ status: "reported" });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith({
      projectId: 123,
      issueIid: 7,
      body: expect.stringContaining("计划哈希: `plan-sha`"),
    });
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("https://plannotator.example/a/plan"),
      }),
    );

    await app.close();
  });

  it("queues a revised issue plan from /plan revise feedback", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "revision-task-note"),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan revise narrow rollout and add rollback"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    const task = await store.getTask(body.taskId);
    expect(task).toMatchObject({
      trigger: "ISSUE_PLAN_REVISED",
      command: {
        kind: "plan",
        action: "revise",
        feedback: "narrow rollout and add rollback",
      },
      rerunReason: "plan_revision",
      statusNoteId: "revision-task-note",
      statusNoteState: "CREATED",
    });

    await app.close();
  });

  it("queues a first manual Issue plan for the explicitly selected Codex agent only", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createServerApp({ config: { ...createConfig(), defaultAgent: "claude" }, store, queue,
      runner: { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner });
    try {
      const text = "/plan --agent codex revise add rollback";
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: issuePlanNotePayload(text) });
      const { taskId } = response.json<{ taskId: string }>();
      expect(await store.getTask(taskId)).toMatchObject({
        agent: "codex", trigger: "ISSUE_PLAN_REVISED", command: { kind: "plan", action: "revise", feedback: "add rollback" },
        payload: { providerRequest: { agent: "codex" }, runnerContextReuse: { target: "issue_plan", inheritContext: true } },
      });
      const mr = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: reviewNotePayload(text) });
      expect(mr.json()).toMatchObject({ status: "ignored", reason: "mr_plan_agent_unsupported" });
      expect(queue.enqueue).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });

  it("queues a revised issue plan from bare /plan revise", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan revise --no-inherit-context"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "ISSUE_PLAN_REVISED",
      command: {
        kind: "plan",
        action: "revise",
        feedback: DEFAULT_PLAN_REVISE_FEEDBACK,
        inheritContext: false,
      },
      payload: { runnerContextReuse: { target: "issue_plan", inheritContext: false, disabledReason: "no_inherit_context_flag" } },
      rerunReason: "plan_revision",
    });

    await app.close();
  });

  it("queues issue plan revisions with previous plan artifact context", async () => {
    const store = new InMemoryStore();
    const previousTask = await store.createTask({
      ...createIssuePlanTaskInput(),
      statusNoteId: "source-note",
    });
    await store.updateTask(previousTask.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
    });
    const artifact = await store.createIssuePlanArtifact({
      id: "issue-context-artifact",
      taskId: previousTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "issue-context-plan-hash",
      sourcePath: "/tmp/issue-plan.md",
      sourceTokenHash: "issue-token-hash",
      publicSourceUrl: "https://robot.example/web/plans/issue-context-artifact/source.md?token=secret",
      plannotatorUrl: "https://plannotator.example/a/issue-context-artifact",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan revise continue from the previous failure"),
    });

    expect(response.statusCode).toBe(200);
    const task = await store.getTask(response.json<{ taskId: string }>().taskId);
    const payload = isRecord(task?.payload) ? task.payload : {};
    expect(isRecord(payload["runnerContextReuse"]) ? payload["runnerContextReuse"] : {}).toMatchObject({
      inheritContext: true,
      target: "issue_plan",
      previous: {
        source: "plan_artifact",
        artifactId: artifact.id,
        planHash: artifact.planHash,
        taskId: previousTask.id,
        projectId: 123,
        issueIid: 7,
      },
    });
    expect(task).toMatchObject({ statusNoteId: "source-note" });

    await app.close();
  });

  it.each([true, false])("revises on AX with an active direct implementation and finished history=%s", async hasFinished => {
    const store = new InMemoryStore();
    const queue = createQueue();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(1_000));
    const finished = hasFinished ? await store.createTask({
      ...createIssuePlanTaskInput(), trigger: "ISSUE_ASSIGNED_PLAN", payload: { runnerRoute: "ax" },
    }) : undefined;
    if (finished) await store.updateTask(finished.id, { status: "FAILED", completedAt: new Date(2_000).toISOString() });
    vi.setSystemTime(new Date(3_000));
    const active = await store.createTask({
      ...createIssuePlanTaskInput(), trigger: "ISSUE_PLANNED_IMPLEMENTATION", payload: { runnerRoute: "ax" },
    });
    vi.useRealTimers();
    const app = await createServerApp({
      config: createConfig(), store, queue,
      runner: { ensurePersistentContainer: vi.fn() } as unknown as DockerAgentRunner,
    });
    try {
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook",
        payload: issuePlanNotePayload("/plan revise add rollout notes"),
      });
      expect(response.statusCode).toBe(200);
      const result = response.json<{ status: string; taskId: string }>();
      if (finished) {
        expect(result.status).toBe("queued");
        await expect(store.getTask(result.taskId)).resolves.toMatchObject({
          payload: { runnerContextReuse: { previous: { taskId: finished.id, taskStatus: "FAILED" } } },
        });
        expect(queue.enqueue).toHaveBeenCalledWith(result.taskId);
      } else {
        expect(result).toMatchObject({ status: "deferred", taskId: active.id, reason: "active_issue_context_task" });
        expect(queue.enqueue).not.toHaveBeenCalled();
      }
    } finally {
      await app.close();
    }
  });

  it("defers /plan revise while an issue plan task is still active", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createIssuePlanTaskInput());
    await store.updateTask(activeTask.id, {
      status: "RUNNING",
      startedAt: new Date(0).toISOString(),
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan revise narrow rollout and add rollback"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "deferred",
      taskId: activeTask.id,
      reason: "active_plan_task",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("已有计划任务"),
    }));
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("请等待该任务返回完整结果后"),
    }));
    await expect(store.listIssuePlanActions(123, 7)).resolves.toEqual([
      expect.objectContaining({
        action: "revise",
        resultStatus: "deferred",
        resultTaskId: activeTask.id,
      }),
    ]);

    await app.close();
  });

  it("supersedes a /plan revise task when the plan is archived concurrently before enqueue", async () => {
    const store = new InMemoryStore();
    const sourceTask = await store.createTask(createIssuePlanTaskInput());
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-hash",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const queue = createQueue();
    const originalTryCreateTask = store.tryCreateTask.bind(store);
    vi.spyOn(store, "tryCreateTask").mockImplementation(async (input) => {
      const result = await originalTryCreateTask(input);
      await store.supersedeIssuePlanArtifact(artifact.id);
      return result;
    });
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan revise narrow rollout and add rollback"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "ignored",
      reason: "stale_plan",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    const revisedTask = (await store.listTasks()).find((task) => task.trigger === "ISSUE_PLAN_REVISED");
    expect(revisedTask).toMatchObject({ status: "SUPERSEDED" });
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("选中的计划已不是当前最新待审批计划"),
    }));

    await app.close();
  });

  it("rejects /plan approve before a plan artifact exists", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toEqual({
      status: "ignored",
      reason: "missing_plan",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith({
      projectId: 123,
      issueIid: 7,
      body: expect.stringContaining("还没有可审批的 issue plan 制品。请运行 `/plan revise --no-inherit-context <你的要求>`"),
    });

    await app.close();
  });

  it("returns the existing implementation task for duplicate /plan approve", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask(createIssuePlanTaskInput());
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: "implementation-task-1",
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; taskId: string }>()).toEqual({
      status: "duplicate",
      taskId: "implementation-task-1",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith({
      projectId: 123,
      issueIid: 7,
      body: expect.stringContaining("计划审批已存在"),
    });

    await app.close();
  });

  it("requeues a failed approved issue plan implementation from /plan approve", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "retry-task-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask({
      ...createIssuePlanTaskInput(),
      statusNoteId: "source-note",
    });
    const nextReportAt = new Date(60_000).toISOString();
    await store.updateTask(sourceTask.id, {
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt,
      lastReportError: "terminal status note update pending: old plan result",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const failedImplementation = await store.createTask({
      ...createIssuePlanTaskInput(),
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: "plan-sha",
          plannotatorUrl: "https://plannotator.example/a/plan",
          publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
          approvalNoteId: "455",
        },
      },
      rerunReason: "plan_approved",
      statusNoteId: "source-note",
    });
    await store.updateTask(failedImplementation.id, {
      status: "FAILED_POLICY",
      completedAt: new Date(0).toISOString(),
      errorMessage: "workspace contains credential token material",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 2,
      nextReportAt,
      lastReportError: "terminal status note update pending: implementation failed",
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: failedImplementation.id,
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; previousTaskId: string; retried: boolean }>();
    expect(body).toMatchObject({
      status: "queued",
      previousTaskId: failedImplementation.id,
      retried: true,
    });
    expect(body.taskId).not.toBe(failedImplementation.id);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await vi.waitFor(() =>
      expect(statusReporter.reportQueued).toHaveBeenCalledWith(
        expect.objectContaining({ id: body.taskId, trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION" }),
      )
    );
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      triggerActor: {
        username: "alice",
        email: "alice@users.noreply.gitlab.example",
      },
      approvalActor: {
        username: "alice",
        email: "alice@users.noreply.gitlab.example",
      },
      rerunReason: "plan_approved_retry",
      statusNoteId: "source-note",
    });
    const retryTask = await store.getTask(body.taskId);
    const retryPayload = isRecord(retryTask?.payload) ? retryTask.payload : {};
    expect(isRecord(retryPayload["runnerContextReuse"]) ? retryPayload["runnerContextReuse"] : {}).toMatchObject({
      inheritContext: true,
      target: "issue_plan",
      previous: {
        source: "task",
        taskId: failedImplementation.id,
        taskTrigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        taskStatus: "FAILED_POLICY",
      },
    });
    await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({
      approvalStatus: "APPROVED",
      implementationTaskId: body.taskId,
      approvalNoteId: "456",
      approvedByUsername: "alice",
    });
    expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
    expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
    await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({
      statusNoteId: "source-note",
      reportStatus: "SUPPRESSED",
      reportAttempts: 1,
      nextReportAt: undefined,
      lastReportError: undefined,
    });
    await expect(store.getTask(failedImplementation.id)).resolves.toMatchObject({
      statusNoteId: "source-note",
      reportStatus: "SUPPRESSED",
      reportAttempts: 2,
      nextReportAt: undefined,
      lastReportError: undefined,
    });

    await app.close();
  });

  it("keeps the source plan task's report when it uses a different status note than the retried implementation", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "retry-task-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask({
      ...createIssuePlanTaskInput(),
      statusNoteId: "plan-note",
    });
    const nextReportAt = new Date(60_000).toISOString();
    await store.updateTask(sourceTask.id, {
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt,
      lastReportError: "terminal status note update pending: plan result",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const failedImplementation = await store.createTask({
      ...createIssuePlanTaskInput(),
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: "plan-sha",
          plannotatorUrl: "https://plannotator.example/a/plan",
          publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
          approvalNoteId: "455",
        },
      },
      rerunReason: "plan_approved",
      statusNoteId: "implementation-note",
    });
    await store.updateTask(failedImplementation.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "runner crashed",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 2,
      nextReportAt,
      lastReportError: "terminal status note update pending: implementation failed",
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: failedImplementation.id,
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      statusNoteId: "implementation-note",
    });
    await expect(store.getTask(failedImplementation.id)).resolves.toMatchObject({
      reportStatus: "SUPPRESSED",
      nextReportAt: undefined,
      lastReportError: undefined,
    });
    await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({
      statusNoteId: "plan-note",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt,
      lastReportError: "terminal status note update pending: plan result",
    });

    await app.close();
  });

  it("suppresses a PENDING report on the failed implementation task when retrying /plan approve", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "retry-task-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask({
      ...createIssuePlanTaskInput(),
      statusNoteId: "source-note",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const failedImplementation = await store.createTask({
      ...createIssuePlanTaskInput(),
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: "plan-sha",
          plannotatorUrl: "https://plannotator.example/a/plan",
          publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
          approvalNoteId: "455",
        },
      },
      rerunReason: "plan_approved",
      statusNoteId: "source-note",
    });
    await store.updateTask(failedImplementation.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "runner crashed",
      reportStatus: "PENDING",
      reportAttempts: 0,
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: failedImplementation.id,
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      statusNoteId: "source-note",
    });
    await expect(store.getTask(failedImplementation.id)).resolves.toMatchObject({
      reportStatus: "SUPPRESSED",
      nextReportAt: undefined,
      lastReportError: undefined,
    });
    expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();

    await app.close();
  });

  it("does not take over the status note while the failed implementation report is SENDING", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "retry-task-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask({
      ...createIssuePlanTaskInput(),
      statusNoteId: "source-note",
    });
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const failedImplementation = await store.createTask({
      ...createIssuePlanTaskInput(),
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: "plan-sha",
          plannotatorUrl: "https://plannotator.example/a/plan",
          publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
          approvalNoteId: "455",
        },
      },
      rerunReason: "plan_approved",
      statusNoteId: "source-note",
    });
    await store.updateTask(failedImplementation.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "runner crashed",
      reportStatus: "SENDING",
      reportAttempts: 1,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "report send in progress",
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: failedImplementation.id,
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      statusNoteId: "retry-task-note",
      statusNoteState: "CREATED",
    });
    await expect(store.getTask(failedImplementation.id)).resolves.toMatchObject({
      reportStatus: "SENDING",
      statusNoteId: "source-note",
    });

    await app.close();
  });

  it("does not reuse failed issue plan implementation context after /clear-context fix", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask(createIssuePlanTaskInput());
    const artifact = await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://plannotator.example/a/plan",
      plannotatorJson: { url: "https://plannotator.example/a/plan" },
    });
    const failedImplementation = await store.createTask({
      ...createIssuePlanTaskInput(),
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: "plan-sha",
          plannotatorUrl: "https://plannotator.example/a/plan",
          publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
          approvalNoteId: "455",
        },
      },
      rerunReason: "plan_approved",
    });
    await store.updateTask(failedImplementation.id, {
      status: "FAILED_POLICY",
      completedAt: new Date(0).toISOString(),
      errorMessage: "workspace contains credential token material",
    });
    await store.approveIssuePlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: failedImplementation.id,
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    await expect(app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/clear-context fix"),
    })).resolves.toMatchObject({ statusCode: 200 });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; previousTaskId: string; retried: boolean }>();
    expect(body).toMatchObject({
      status: "queued",
      previousTaskId: failedImplementation.id,
      retried: true,
    });
    const retryTask = await store.getTask(body.taskId);
    const retryPayload = isRecord(retryTask?.payload) ? retryTask.payload : {};
    const reuse = isRecord(retryPayload["runnerContextReuse"]) ? retryPayload["runnerContextReuse"] : {};
    expect(reuse).toMatchObject({
      inheritContext: true,
      target: "issue_plan",
    });
    expect(reuse["previous"]).toBeUndefined();
    const approvedPlan = isRecord(retryPayload["approvedPlan"]) ? retryPayload["approvedPlan"] : {};
    expect(approvedPlan["previousTaskId"]).toBeUndefined();

    await app.close();
  });

  it("requeues a failed approved MR plan implementation with previous implementation context", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload" })),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const statusReporter = { reportQueued: vi.fn(async () => "mr-retry-task-note") };
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-payload",
      generation: 1,
      dedupeSuffix: "mr-plan-source",
      payload: { webhook: { object_attributes: { discussion_id: "discussion-1" } } },
      statusNoteId: "777",
    }));
    const nextReportAt = new Date(60_000).toISOString();
    await store.updateTask(sourceTask.id, {
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt,
      lastReportError: "terminal status note update pending: old plan result",
    });
    const artifact = await store.createMergeRequestPlanArtifact({
      id: "mr-approved-retry-artifact",
      taskId: sourceTask.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-from-payload",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-approved-retry-plan",
      sourcePath: "/tmp/mr-approved-retry-plan.md",
      sourceTokenHash: "mr-approved-retry-token",
      publicSourceUrl: "https://robot.example/web/plans/mr-approved-retry/source.md?token=secret",
      plannotatorUrl: "https://plannotator.example/a/mr-approved-retry",
      plannotatorJson: { url: "https://plannotator.example/a/mr-approved-retry" },
    });
    const failedImplementation = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: artifact.planHash,
          plannotatorUrl: artifact.plannotatorUrl,
          publicSourceUrl: artifact.publicSourceUrl,
          approvalNoteId: "455",
          headSha: artifact.headSha,
          generation: artifact.generation,
        },
      },
      headSha: artifact.headSha,
      generation: artifact.generation,
      rerunReason: "mr_plan_approved",
    }));
    await store.updateTask(failedImplementation.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "push failed",
    });
    await store.approveMergeRequestPlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: failedImplementation.id,
      expectedHeadSha: artifact.headSha,
      expectedGeneration: artifact.generation,
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      statusReporter,
    });

    const approvePayload = reviewNotePayload("/plan approve");
    approvePayload.object_attributes!["discussion_id"] = "discussion-1";
    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: approvePayload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; previousTaskId: string; retried: boolean }>();
    expect(body).toMatchObject({
      status: "queued",
      previousTaskId: failedImplementation.id,
      retried: true,
    });
    expect(body.taskId).not.toBe(failedImplementation.id);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    const retryTask = await store.getTask(body.taskId);
    const retryPayload = isRecord(retryTask?.payload) ? retryTask.payload : {};
    expect(isRecord(retryPayload["runnerContextReuse"]) ? retryPayload["runnerContextReuse"] : {}).toMatchObject({
      inheritContext: true,
      target: "mr_fix_plan",
      previous: {
        source: "task",
        taskId: failedImplementation.id,
        taskTrigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
        taskStatus: "FAILED",
        headSha: artifact.headSha,
        generation: artifact.generation,
      },
    });
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    expect(gitlabClient.createMergeRequestNote).not.toHaveBeenCalled();
    await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({
      statusNoteId: "777",
      reportStatus: "SUPPRESSED",
      reportAttempts: 1,
      nextReportAt: undefined,
      lastReportError: undefined,
    });
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      statusNoteId: "777",
    });

    await app.close();
  });

  it("restores the suppressed report when the MR plan retry reservation conflicts with a write task", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload" })),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const statusReporter = { reportQueued: vi.fn(async () => "mr-retry-task-note") };
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-payload",
      generation: 1,
      dedupeSuffix: "mr-plan-source",
      payload: { webhook: { object_attributes: { discussion_id: "discussion-1" } } },
      statusNoteId: "777",
    }));
    const nextReportAt = new Date(60_000).toISOString();
    await store.updateTask(sourceTask.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt,
      lastReportError: "terminal status note update pending: old plan result",
    });
    const artifact = await store.createMergeRequestPlanArtifact({
      id: "mr-conflict-retry-artifact",
      taskId: sourceTask.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-from-payload",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-conflict-retry-plan",
      sourcePath: "/tmp/mr-conflict-retry-plan.md",
      sourceTokenHash: "mr-conflict-retry-token",
      publicSourceUrl: "https://robot.example/web/plans/mr-conflict-retry/source.md?token=secret",
      plannotatorUrl: "https://plannotator.example/a/mr-conflict-retry",
      plannotatorJson: { url: "https://plannotator.example/a/mr-conflict-retry" },
    });
    const failedImplementation = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: artifact.planHash,
          plannotatorUrl: artifact.plannotatorUrl,
          publicSourceUrl: artifact.publicSourceUrl,
          approvalNoteId: "455",
          headSha: artifact.headSha,
          generation: artifact.generation,
        },
      },
      headSha: artifact.headSha,
      generation: artifact.generation,
      rerunReason: "mr_plan_approved",
    }));
    await store.updateTask(failedImplementation.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "push failed",
    });
    await store.approveMergeRequestPlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: failedImplementation.id,
      expectedHeadSha: artifact.headSha,
      expectedGeneration: artifact.generation,
    });
    const activeWriteTask = await store.createTask(createReviewInput({
      trigger: "MR_AUTO_FIX",
      headSha: "sha-from-payload",
      generation: 1,
      dedupeSuffix: "active-write",
    }));
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      statusReporter,
    });

    const approvePayload = reviewNotePayload("/plan approve");
    approvePayload.object_attributes!["discussion_id"] = "discussion-1";
    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: approvePayload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "deferred",
      taskId: activeWriteTask.id,
      reason: "active_plan_or_write_task",
    });
    await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({
      statusNoteId: "777",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt,
      lastReportError: "terminal status note update pending: old plan result",
    });
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(sourceTask.id, expect.any(Number));

    await app.close();
  });

  it("reuses the MR plan status note across command discussions", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload" })),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const statusReporter = { reportQueued: vi.fn(async () => "mr-revision-task-note") };
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-payload",
      generation: 1,
      dedupeSuffix: "mr-plan-source-different-discussion",
      payload: { webhook: { object_attributes: { discussion_id: "discussion-1" } } },
      statusNoteId: "777",
    }));
    await store.updateTask(sourceTask.id, {
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt: new Date(60_000).toISOString(),
      lastReportError: "terminal status note update pending: old plan result",
    });
    await store.createMergeRequestPlanArtifact({
      id: "mr-different-discussion-artifact",
      taskId: sourceTask.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-from-payload",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-different-discussion-plan",
      sourcePath: "/tmp/mr-different-discussion-plan.md",
      sourceTokenHash: "mr-different-discussion-token",
      publicSourceUrl: "https://robot.example/web/plans/mr-different-discussion/source.md?token=secret",
      plannotatorUrl: "https://plannotator.example/a/mr-different-discussion",
      plannotatorJson: { url: "https://plannotator.example/a/mr-different-discussion" },
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      statusReporter,
    });
    const revisePayload = reviewNotePayload("/plan revise adjust the plan");
    revisePayload.object_attributes!["discussion_id"] = "discussion-2";

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: revisePayload,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    await expect(store.getTask(body.taskId)).resolves.toMatchObject({
      statusNoteId: "777",
    });
    await expect(store.getTask(sourceTask.id)).resolves.toMatchObject({
      reportStatus: "SUPPRESSED",
      reportAttempts: 1,
      nextReportAt: undefined,
      lastReportError: undefined,
    });

    await app.close();
  });

  it("does not reuse failed MR plan implementation context after /clear-context all", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-from-payload" })),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN",
      headSha: "sha-from-payload",
      generation: 1,
      dedupeSuffix: "mr-plan-source-clear-context",
    }));
    const artifact = await store.createMergeRequestPlanArtifact({
      id: "mr-approved-retry-clear-context-artifact",
      taskId: sourceTask.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-from-payload",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-approved-retry-clear-context-plan",
      sourcePath: "/tmp/mr-approved-retry-clear-context-plan.md",
      sourceTokenHash: "mr-approved-retry-clear-context-token",
      publicSourceUrl: "https://robot.example/web/plans/mr-approved-retry-clear-context/source.md?token=secret",
      plannotatorUrl: "https://plannotator.example/a/mr-approved-retry-clear-context",
      plannotatorJson: { url: "https://plannotator.example/a/mr-approved-retry-clear-context" },
    });
    const failedImplementation = await store.createTask(createReviewInput({
      trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
      command: { kind: "plan", action: "approve" },
      payload: {
        approvedPlan: {
          artifactId: artifact.id,
          planHash: artifact.planHash,
          plannotatorUrl: artifact.plannotatorUrl,
          publicSourceUrl: artifact.publicSourceUrl,
          approvalNoteId: "455",
          headSha: artifact.headSha,
          generation: artifact.generation,
        },
      },
      headSha: artifact.headSha,
      generation: artifact.generation,
      rerunReason: "mr_plan_approved",
      dedupeSuffix: "mr-plan-implementation-clear-context",
    }));
    await store.updateTask(failedImplementation.id, {
      status: "FAILED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "push failed",
    });
    await store.approveMergeRequestPlanArtifact({
      artifactId: artifact.id,
      approvalNoteId: "455",
      approvedByUsername: "bob",
      implementationTaskId: failedImplementation.id,
      expectedHeadSha: artifact.headSha,
      expectedGeneration: artifact.generation,
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    await expect(app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/clear-context all"),
    })).resolves.toMatchObject({ statusCode: 200 });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload("/plan approve"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; previousTaskId: string; retried: boolean }>();
    expect(body).toMatchObject({
      status: "queued",
      previousTaskId: failedImplementation.id,
      retried: true,
    });
    const retryTask = await store.getTask(body.taskId);
    const retryPayload = isRecord(retryTask?.payload) ? retryTask.payload : {};
    const reuse = isRecord(retryPayload["runnerContextReuse"]) ? retryPayload["runnerContextReuse"] : {};
    expect(reuse).toMatchObject({
      inheritContext: true,
      target: "mr_fix_plan",
    });
    expect(reuse["previous"]).toBeUndefined();
    const approvedPlan = isRecord(retryPayload["mrFixPlan"]) ? retryPayload["mrFixPlan"] : {};
    expect(approvedPlan["previousTaskId"]).toBeUndefined();

    await app.close();
  });

  it("does not expose or approve plan artifacts while annotation is pending", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const sourceTask = await store.createTask(createIssuePlanTaskInput());
    await store.createIssuePlanArtifact({
      taskId: sourceTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/ci-agent/plan-artifacts/source.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorUrl: "https://ci-agent.example/web/plans/artifact-1/source.md?token=raw-token",
      plannotatorJson: { pending: true },
    });
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const statusResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan status"),
    });
    const approveResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: issuePlanNotePayload("/plan approve"),
    });

    expect(statusResponse.statusCode).toBe(200);
    expect(approveResponse.statusCode).toBe(200);
    expect(approveResponse.json<{ status: string; reason: string }>()).toEqual({
      status: "ignored",
      reason: "annotation_pending",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    const noteCalls = gitlabClient.createIssueNote.mock.calls as unknown as Array<[{ body: string }]>;
    expect(noteCalls).toHaveLength(2);
    const noteBodies = noteCalls.map(([request]) => request.body);
    expect(noteBodies[0]).toContain("批注链接: 生成中");
    expect(noteBodies[0]).not.toContain("raw-token");
    expect(noteBodies[1]).toContain("计划批注链接仍在生成");
    expect(noteBodies[1]).not.toContain("raw-token");

    await app.close();
  });

  it("serializes queued status note creation for deduped concurrent tasks", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    let releaseStatusNote!: () => void;
    const statusNoteBlocked = new Promise<void>((resolve) => {
      releaseStatusNote = resolve;
    });
    const statusReporter = {
      reportQueued: vi.fn(async () => {
        await statusNoteBlocked;
        return "777";
      }),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
    });

    const firstResponsePromise = app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });
    await vi.waitFor(() => expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1));
    const firstResponse = await firstResponsePromise;

    const secondResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });

    expect(firstResponse.statusCode).toBe(200);
    expect(secondResponse.statusCode).toBe(200);
    const firstBody = firstResponse.json<{ taskId: string }>();
    const secondBody = secondResponse.json<{ taskId: string }>();
    expect(secondBody.taskId).toBe(firstBody.taskId);
    expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
    await expect(store.getTask(firstBody.taskId)).resolves.toMatchObject({
      statusNoteState: "CREATING",
    });
    releaseStatusNote();
    await vi.waitFor(async () => {
      expect(await store.getTask(firstBody.taskId)).toMatchObject({
        statusNoteId: "777",
        statusNoteState: "CREATED",
      });
    });

    await app.close();
  });

  it("queues MR assignment tasks even when the initial status note write fails", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => {
        throw new Error("GitLab unavailable");
      }),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    await vi.waitFor(async () => {
      expect(await store.getTask(body.taskId)).toMatchObject({ statusNoteState: "FAILED" });
    });
    expect((await store.getLogs(body.taskId)).some((log) =>
      log.stream === "gitlab" && log.message.includes("Failed to create GitLab status note: GitLab unavailable")
    )).toBe(true);

    await app.close();
  });

  it("cancels active MR tasks on lifecycle stop even when no lifecycle exists yet", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const order: string[] = [];
    const closeLifecycle = store.closeMergeRequestLifecycle.bind(store);
    vi.spyOn(store, "closeMergeRequestLifecycle").mockImplementation(async (...args) => {
      order.push("close");
      return closeLifecycle(...args);
    });
    const listActiveTasks = store.listActiveMergeRequestTasks.bind(store);
    vi.spyOn(store, "listActiveMergeRequestTasks").mockImplementation(async (...args) => {
      order.push("list-active");
      return listActiveTasks(...args);
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: closedMergeRequestPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe("lifecycle_closed");
    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
    expect(order).toEqual(["close", "list-active"]);
    expect(runner.stopPersistentContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");

    await app.close();
  });

  it("bounds the status-note writeback on the close arm so GitLab's webhook deadline is met", async () => {
    // The close arm answers a live GitLab delivery that is abandoned at ~10s.
    // A status-note PUT that stalls under the default 45s budget therefore
    // loses the delivery. Stand in for the stalling PUT with a write that
    // never settles and assert the reply still lands inside the deadline --
    // while the teardown itself still completes on the request path.
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    await store.updateTask(task.id, { statusNoteId: "note-1" });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "note-1"),
      reportSuppressedStatus: vi.fn(() => new Promise<string | undefined>(() => {})),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      statusReporter,
    });

    const startedAt = Date.now();
    let settled = false;
    const pending = app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: closedMergeRequestPayload(),
    }).then((value) => {
      settled = true;
      return value;
    });

    // Lower bracket: the bound must not be so tight that a healthy note write
    // (observed max 2.27s against hook 2062) is cut off.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(settled).toBe(false);

    const response = await pending;
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(10_000);

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe("lifecycle_closed");
    // The reply does not lie: the CLOSED write and the teardown both happened.
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect(runner.stopPersistentContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    // And the timed-out note is not dropped -- it lands in the durable retry.
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(task.id, expect.any(Number));

    await app.close();
  }, 60_000);

  it("cancels active MR tasks and writes a tombstone from slash cancel", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const task = await store.createTask(createReviewInput());
    const order: string[] = [];
    const closeLifecycle = store.closeMergeRequestLifecycle.bind(store);
    vi.spyOn(store, "closeMergeRequestLifecycle").mockImplementation(async (...args) => {
      order.push("close");
      return closeLifecycle(...args);
    });
    const listActiveTasks = store.listActiveMergeRequestTasks.bind(store);
    vi.spyOn(store, "listActiveMergeRequestTasks").mockImplementation(async (...args) => {
      order.push("list-active");
      return listActiveTasks(...args);
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: cancelNotePayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; mergeRequestIid: number }>()).toMatchObject({
      status: "cancelled",
      mergeRequestIid: 45,
    });
    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
    expect(order).toEqual(["close", "list-active"]);
    expect(runner.stopPersistentContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");

    await app.close();
  });

  it("ignores stale MR close events without cancelling the current lifecycle generation", async () => {
    const store = new InMemoryStore();
    const first = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(10_000).toISOString(),
    }));
    await store.updateTask(first.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(20_000).toISOString(),
    });
    await store.finalizeMergeRequestReviewTask({
      taskId: first.task?.id ?? "",
      status: "COMPLETED",
      completedAt: new Date(30_000).toISOString(),
    });
    await store.closeMergeRequestLifecycle(123, 45, { eventTime: new Date(40_000).toISOString() });
    const second = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(50_000).toISOString(),
    }));
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: closedMergeRequestPayload({ updatedAt: new Date(30_000).toISOString() }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toMatchObject({
      status: "ignored",
      reason: "stale_lifecycle_event",
    });
    expect((await store.getTask(second.task?.id ?? ""))?.status).toBe("PENDING");
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.status).toBe("OPEN");
    expect(lifecycle?.generation).toBe(2);
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("ignores stale slash cancel events without cancelling the current lifecycle generation", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const first = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(10_000).toISOString(),
    }));
    await store.updateTask(first.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(20_000).toISOString(),
    });
    await store.finalizeMergeRequestReviewTask({
      taskId: first.task?.id ?? "",
      status: "COMPLETED",
      completedAt: new Date(30_000).toISOString(),
    });
    await store.closeMergeRequestLifecycle(123, 45, { eventTime: new Date(40_000).toISOString() });
    const second = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(50_000).toISOString(),
    }));
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: cancelNotePayload({ updatedAt: new Date(30_000).toISOString() }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toMatchObject({
      status: "ignored",
      reason: "stale_lifecycle_event",
    });
    expect((await store.getTask(second.task?.id ?? ""))?.status).toBe("PENDING");
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.status).toBe("OPEN");
    expect(lifecycle?.generation).toBe(2);
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("does not cancel a newer generation reserved after a close event but before close side effects", async () => {
    const store = new InMemoryStore();
    const first = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-race",
      lifecycleEventTime: new Date(10_000).toISOString(),
    }));
    await store.updateTask(first.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(20_000).toISOString(),
    });
    let secondTaskId: string | undefined;
    const listActiveTasks = store.listActiveMergeRequestTasks.bind(store);
    vi.spyOn(store, "listActiveMergeRequestTasks").mockImplementation(async (...args) => {
      if (!secondTaskId) {
        const second = await store.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-race",
          lifecycleEventTime: new Date(50_000).toISOString(),
        }));
        secondTaskId = second.task?.id;
      }
      return listActiveTasks(...args);
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: closedMergeRequestPayload({ updatedAt: new Date(40_000).toISOString() }),
    });

    expect(response.statusCode).toBe(200);
    expect((await store.getTask(first.task?.id ?? ""))?.status).toBe("CANCELLED");
    expect((await store.getTask(secondTaskId ?? ""))?.status).toBe("PENDING");
    expect((await store.getTask(secondTaskId ?? ""))?.generation).toBe(2);
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("OPEN");

    await app.close();
  });

  it("uses generation-aware container fallback when closing an unprepared reopened lifecycle", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      generationStartedAt: new Date(50_000).toISOString(),
      containerId: "",
      workspacePath: "",
      headSha: "sha-g2",
      status: "OPEN",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: closedMergeRequestPayload({ updatedAt: new Date(60_000).toISOString() }),
    });

    expect(response.statusCode).toBe(200);
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
    expect(runner.stopPersistentContainer).toHaveBeenCalledWith("ci-agent-mr-123-45-g2");

    await app.close();
  });

  it("assigns the active lifecycle generation to queued MR slash tasks", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 2,
      generationStartedAt: new Date(50_000).toISOString(),
      containerId: "ci-agent-mr-123-45-g2",
      workspacePath: "/tmp/ci-agent/123-mr-45-g2",
      headSha: "sha-g2",
      status: "OPEN",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: reviewNotePayload(),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect((await store.getTask(body.taskId))?.generation).toBe(2);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);

    await app.close();
  });

  it("ignores duplicate assignment after a lifecycle stop tombstone", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const assigned = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });
    const queuedTaskId = assigned.json<{ taskId: string }>().taskId;

    await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: closedMergeRequestPayload(),
    });
    const duplicate = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });

    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json<{ status: string; reason: string }>()).toMatchObject({
      status: "ignored",
      reason: "merge_request_lifecycle_closed",
    });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect((await store.getTask(queuedTaskId))?.status).toBe("CANCELLED");

    await app.close();
  });

  it("does not enqueue an assignment when lifecycle closes during reservation", async () => {
    const store = new InMemoryStore();
    const reserve = store.reserveMergeRequestReviewTask.bind(store);
    vi.spyOn(store, "reserveMergeRequestReviewTask").mockImplementation(async (input) => {
      const result = await reserve(input);
      await store.closeMergeRequestLifecycle(123, 45);
      return result;
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toMatchObject({
      status: "ignored",
      reason: "merge_request_lifecycle_closed",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect((await store.listTasks())[0]?.status).toBe("CANCELLED");
    expect((await store.listTasks())[0]?.errorMessage).toBe("Merge request lifecycle stopped before task was enqueued");

    await app.close();
  });

  it("cancels the running review and enqueues the pending latest head", async () => {
    const store = new InMemoryStore();
    const active = await store.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-1" }));
    await store.updateTask(active.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(0).toISOString(),
    });
    const pending = await store.reserveMergeRequestReviewTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: "sha-2",
      rerunReason: "head_sha_changed",
    }));
    const queue = createQueue();
    const runner = {
      cancelTask: vi.fn(async () => undefined),
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${active.task?.id}/cancel`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ ok: boolean; cancelled: boolean; lifecycleClosed: boolean }>()).toEqual({
      ok: true,
      cancelled: true,
      lifecycleClosed: false,
    });
    expect((await store.getTask(active.task?.id ?? ""))?.status).toBe("CANCELLED");
    expect((await store.getTask(pending.task?.id ?? ""))?.status).toBe("PENDING");
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).toHaveBeenCalledWith(pending.task?.id);
    expect(runner.cancelTask).toHaveBeenCalledWith(active.task?.id, "Task cancelled");
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.status).toBe("OPEN");
    expect(lifecycle?.activeTaskId).toBe(pending.task?.id);
    expect(lifecycle?.pendingTaskId).toBeUndefined();

    await app.close();
  });

  it("cancels the pending latest head without affecting the running review", async () => {
    const store = new InMemoryStore();
    const active = await store.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-1" }));
    await store.updateTask(active.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(0).toISOString(),
    });
    const pending = await store.reserveMergeRequestReviewTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: "sha-2",
      rerunReason: "head_sha_changed",
    }));
    const queue = createQueue();
    const runner = {
      cancelTask: vi.fn(async () => undefined),
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${pending.task?.id}/cancel`,
    });

    expect(response.statusCode).toBe(200);
    expect((await store.getTask(active.task?.id ?? ""))?.status).toBe("RUNNING");
    expect((await store.getTask(pending.task?.id ?? ""))?.status).toBe("CANCELLED");
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.status).toBe("OPEN");
    expect(lifecycle?.activeTaskId).toBe(active.task?.id);
    expect(lifecycle?.pendingTaskId).toBeUndefined();

    await app.close();
  });

  it("does not overwrite terminal tasks or close the lifecycle from the API cancel route", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const task = await store.createTask(createReviewInput());
    const sibling = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: "sha-2",
      rerunReason: "head_sha_changed",
    }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      status: "OPEN",
    });
    await store.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/cancel`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ ok: boolean; cancelled: boolean; lifecycleClosed: boolean }>()).toEqual({
      ok: true,
      cancelled: false,
      lifecycleClosed: false,
    });
    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect((await store.getTask(sibling.id))?.status).toBe("PENDING");
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("OPEN");
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("cancels a fix-only MR task from the API without closing the lifecycle", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const fixTask = await store.createTask(createMrAutoFixInput({ generation: 1 }));
    const reviewTask = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: "sha-review",
      generation: 1,
    }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 1,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-from-api",
      activeTaskId: reviewTask.id,
      activeHeadSha: "sha-review",
      status: "OPEN",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${fixTask.id}/cancel`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ ok: boolean; cancelled: boolean; lifecycleClosed: boolean }>()).toEqual({
      ok: true,
      cancelled: true,
      lifecycleClosed: false,
    });
    expect((await store.getTask(fixTask.id))?.status).toBe("CANCELLED");
    expect((await store.getTask(reviewTask.id))?.status).toBe("PENDING");
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("OPEN");
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("cancels a running fix-only MR task without stopping the shared container", async () => {
    const store = new InMemoryStore();
    const fixTask = await store.createTask(createMrAutoFixInput({
      generation: 1,
      containerId: "ci-agent-mr-123-45",
    }));
    await store.updateTask(fixTask.id, {
      status: "RUNNING",
      startedAt: new Date(10_000).toISOString(),
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 1,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-from-api",
      status: "OPEN",
    });
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${fixTask.id}/cancel`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ ok: boolean; cancelled: boolean; lifecycleClosed: boolean }>()).toEqual({
      ok: true,
      cancelled: true,
      lifecycleClosed: false,
    });
    expect((await store.getTask(fixTask.id))?.status).toBe("CANCELLED");
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("OPEN");
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("does not let API cancel for an old generation close the current lifecycle", async () => {
    const store = new InMemoryStore();
    const first = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(10_000).toISOString(),
    }));
    await store.updateTask(first.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(20_000).toISOString(),
    });
    await store.finalizeMergeRequestReviewTask({
      taskId: first.task?.id ?? "",
      status: "COMPLETED",
      completedAt: new Date(30_000).toISOString(),
    });
    await store.closeMergeRequestLifecycle(123, 45, { eventTime: new Date(40_000).toISOString() });
    const second = await store.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reassign",
      lifecycleEventTime: new Date(50_000).toISOString(),
    }));
    const queue = createQueue();
    const runner = {
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(async () => undefined),
    };
    const app = await createServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/tasks/${first.task?.id}/cancel`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ ok: boolean; cancelled: boolean; lifecycleClosed: boolean }>()).toEqual({
      ok: true,
      cancelled: false,
      lifecycleClosed: false,
    });
    expect((await store.getTask(second.task?.id ?? ""))?.status).toBe("PENDING");
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.status).toBe("OPEN");
    expect(lifecycle?.generation).toBe(2);
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });
});

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

type MockSessions = Pick<SessionManager, "open" | "close" | "getAttachDetails" | "hasActiveProcess" | "hasPendingProcess"
  | "closeExpired" | "substrateSessionsAvailable">;

function createSessions(overrides: Partial<MockSessions> = {}): MockSessions {
  return {
    open: vi.fn(async () => ({
      token: "session-token",
      webUrl: "https://ci-agent.example/web/tasks/task-1/terminal?token=session-token",
      cliCommand: "ci-agent attach task-1 --token session-token",
      itermUrl: "iterm2:/command?c=ci-agent%20attach%20task-1",
    })),
    close: vi.fn(async () => undefined),
    getAttachDetails: vi.fn(() => undefined),
    hasActiveProcess: vi.fn(() => false),
    hasPendingProcess: vi.fn(() => false),
    closeExpired: vi.fn(async () => []),
    substrateSessionsAvailable: vi.fn(() => false),
    ...overrides,
  };
}

function assignedMergeRequestPayload(): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      action: "update",
      source_branch: "feature",
      target_branch: "main",
      url: "https://gitlab.example/group/project/-/merge_requests/45",
      last_commit: { id: "sha-1" },
    },
    changes: {
      assignees: { current: [{ username: "labmate" }] },
    },
  };
}

function assignedIssuePayload(): GitLabWebhookPayload {
  return {
    object_kind: "issue",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      action: "update",
      url: "https://gitlab.example/group/project/-/issues/7",
    },
    changes: {
      assignees: { current: [{ username: "labmate" }] },
    },
  };
}

function labelledIssuePayload(label: string): GitLabWebhookPayload {
  const payload = assignedIssuePayload();
  payload.object_attributes = {
    ...payload.object_attributes,
    labels: [{ title: label }],
  };
  payload.changes = {
    ...payload.changes,
    labels: { previous: [], current: [{ title: label }] },
  };
  return payload;
}

function closedMergeRequestPayload(options: { updatedAt?: string } = {}): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
    },
    object_attributes: {
      iid: 45,
      title: "Add feature",
      state: "closed",
      action: "close",
      source_branch: "feature",
      target_branch: "main",
      ...(options.updatedAt ? { updated_at: options.updatedAt } : {}),
    },
  };
}

function cancelNotePayload(options: { updatedAt?: string } = {}): GitLabWebhookPayload {
  return {
    object_kind: "note",
    event_type: "note",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
    },
    object_attributes: {
      note: "/cancel",
      ...(options.updatedAt ? { updated_at: options.updatedAt } : {}),
    },
    merge_request: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: "sha-from-payload" },
    },
  };
}

function reviewNotePayload(note = "/review --scope full"): GitLabWebhookPayload {
  return {
    object_kind: "note",
    event_type: "note",
    user: { id: 7, username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
    },
    object_attributes: {
      note,
    },
    merge_request: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: "sha-from-payload" },
    },
  };
}

function reviewSuggestionPayload(options: {
  username?: string;
  note?: string;
  resolved?: boolean | null;
  resolvable?: boolean | null;
  discussionId?: string | null;
  noteId?: string | number;
  action?: string;
  mrState?: string;
  noteType?: string;
  position?: Record<string, unknown>;
  mergeRequestPatch?: Partial<NonNullable<GitLabWebhookPayload["merge_request"]>>;
} = {}): GitLabWebhookPayload {
  const objectAttributes: Record<string, unknown> = {
    id: options.noteId ?? 987,
    note: options.note ?? "请处理这个边界情况。",
    noteable_type: "MergeRequest",
    type: options.noteType ?? "DiffNote",
  };
  if (options.discussionId !== null) {
    objectAttributes["discussion_id"] = options.discussionId ?? "discussion-1";
  }
  if (options.resolvable !== null) {
    objectAttributes["resolvable"] = options.resolvable ?? true;
  }
  if (options.resolved !== null) {
    objectAttributes["resolved"] = options.resolved ?? false;
  }
  if (options.action) {
    objectAttributes["action"] = options.action;
  }
  if (options.position) {
    objectAttributes["position"] = options.position;
  }

  return {
    object_kind: "note",
    event_type: "note",
    user: { username: options.username ?? "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: objectAttributes,
    merge_request: {
      iid: 45,
      title: "Bot draft MR",
      state: options.mrState ?? "opened",
      source_branch: "ci-agent/issue-7-task-abcd1234",
      target_branch: "main",
      web_url: "https://gitlab.example/group/project/-/merge_requests/45",
      ...options.mergeRequestPatch,
    },
  };
}

function failedPipelinePayload(): GitLabWebhookPayload {
  return {
    object_kind: "pipeline",
    event_type: "pipeline",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      id: 111,
      iid: 91,
      status: "failed",
      url: "https://gitlab.example/group/project/-/pipelines/111",
    },
    merge_request: {
      iid: 45,
      title: "Bot draft MR",
      state: "opened",
      source_branch: "ci-agent/issue-7-task-abcd1234",
      target_branch: "main",
      web_url: "https://gitlab.example/group/project/-/merge_requests/45",
    },
  };
}

function issuePlanNotePayload(note = "/plan approve"): GitLabWebhookPayload {
  return {
    object_kind: "note",
    event_type: "note",
    user: { id: 7, username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      id: 456,
      note,
    },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      web_url: "https://gitlab.example/group/project/-/issues/7",
    },
  };
}

function createReviewInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
    },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: "sha-1",
    ...patch,
  };
}

function createMrAutoFixInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    ...createReviewInput({
      trigger: "MR_AUTO_FIX",
      payload: {
        autoFix: {
          source: {
            kind: "discussion",
            discussionId: "discussion-1",
            noteBody: "请处理这个边界情况。",
          },
        },
      },
      headSha: "sha-from-api",
    }),
    ...patch,
  };
}

function createIssuePlanTaskInput(): CreateTaskInput {
  return {
    trigger: "ISSUE_ASSIGNED_PLAN",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      webUrl: "https://gitlab.example/group/project/-/issues/7",
    },
    agent: "codex",
    payload: assignedIssuePayload(),
  };
}

function createReviewFollowupConfig(): AppConfig {
  return {
    ...createConfig(),
    webhookSecret: "test-token",
    mrAutoFixEnabled: true,
    mrAutoFixDebounceMs: 0,
  };
}

function reviewFollowupHeaders(): Record<string, string> {
  return { "x-gitlab-token": "test-token" };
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
    mergeRequestReviewTrigger: "assignee",
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
