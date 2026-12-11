import { createHash } from "node:crypto";
import { expireAxOwnedTerminalClaim } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { status as grpcStatus } from "@grpc/grpc-js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runAxExecution } from "../apps/server/src/runtime/ax/execution/checkpoint.ts";
import { createTaskRedactor } from "../packages/shared/src/index.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { AxCredentialBusyError } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { AxAgentExecutionPendingError, AxMrWriterBusyError } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { AxDeterministicRefusalError } from "../apps/server/src/runtime/ax/task/refusal.ts";
import { payloadWithRunnerRoute } from "../apps/server/src/runner-route.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import type { CredentialScopeGateOutcome } from "../apps/server/src/credential-gate.ts";
import { createCopilotCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { moduleTaskHandlers } from "../apps/server/src/modules/index.ts";
import { prepareAxFilesForStage } from "../apps/server/src/runtime/ax/execution/task-files.ts";
import { ensureAxWorkerSandbox, observeAxWorkerExecutionFailure, prepareAxWorkerWorkspace } from "../apps/server/src/runtime/ax/worker-runtime.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import * as providerConfig from "../apps/server/src/provider-config.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";
import * as workerModule from "../apps/server/src/worker.ts";
import { startAxWorkerTask } from "../apps/server/src/runtime/ax/execution/worker-task-start.ts";
import type { WorkerAxRuntime } from "../apps/server/src/worker.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";

/**
 * D-72 MR-3 through the production factory (createWorkerForQueue → the Worker's failRun / finalizeRun): an AX task held
 * for recovery counts its consecutive retentions without progress in its payload, and at 20 fails instead, after stopping
 * the remote execution, releasing its reservations and revoking its proxy tokens. Shutdown detaches and a claim another
 * worker took over are not counted; progress (a moved checkpoint revision) resets the count; Docker never counts.
 *
 * Mocked: the AX workspace preparation, the AX agent entries (the provider one throws AxAgentExecutionPendingError, as an
 * unconfirmed remote result does), the AX terminal cleanup (its own tests cover it), and the provider launch (a Copilot
 * credential route). The Worker's retention decision, counting, failure, cleanup call and token revocation run for real.
 */
const remote = vi.hoisted(() => ({ prepare: vi.fn(), operate: vi.fn(), run: vi.fn(), providerRun: vi.fn(), finish: vi.fn(), cleanup: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts", () => ({ prepareTaskAxWorkspace: remote.prepare, operateTaskAxWorkspace: remote.operate }));
vi.mock("../apps/server/src/runtime/ax/execution/ax-task-agent.ts", async (original) => ({ ...await original<object>(),
  runTaskAxNativeAgent: remote.run, runTaskAxProviderAgent: remote.providerRun }));
vi.mock("../apps/server/src/provider-config.ts", async (original) => {
  const actual = await original<typeof import("../apps/server/src/provider-config.ts")>();
  return { ...actual, providerLaunchForResolved: vi.fn(actual.providerLaunchForResolved) };
});

const PROJECT = { id: 1, pathWithNamespace: "test/ax", webUrl: "https://gitlab.example/test/ax", defaultBranch: "main" };
const WORKSPACE = "/workspace/.ci-agent-runtime/repositories/mr-1";
const RETAINED = "AX execution retained for recovery: synthetic reply lost";

let root: string | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const fn of Object.values(remote)) fn.mockReset();
  vi.mocked(providerConfig.providerLaunchForResolved).mockClear();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

function axRuntime(config: AppConfig): WorkerAxRuntime {
  const sandboxes = new Map<string, AxTask>();
  return { prepareTaskFiles: prepareAxFilesForStage(config), finishWorkspaceWriter: remote.finish, cleanupTerminalExecution: remote.cleanup, guest: { stopProcess: vi.fn(async () => ({ state: "PROCESS_STATE_EXITED", exitCode: 0 })) },
    db: { $queryRaw: async () => [{ now: new Date() }] }, atespace: "ci-agent", image: "ci-agent-ax-runner:local",
    client: { getTask: vi.fn(async (ref: AxTask["metadata"]) => sandboxes.get(ref.name)), ensureTask: vi.fn(async (task: AxTask) => {
      if (!sandboxes.has(task.metadata.name)) sandboxes.set(task.metadata.name, { ...task, status: { phase: "Suspended" } });
      return sandboxes.get(task.metadata.name)!;
    }), resumeTask: vi.fn(async (metadata: AxTask["metadata"]) => {
      const task = sandboxes.get(metadata.name)!;
      task.status = { phase: "Running" };
      return task;
    }), waitForReady: vi.fn(async (metadata: AxTask["metadata"]) => ({ metadata })) },
    workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main" }, timeoutMs: 1000 } as unknown as WorkerAxRuntime;
}

function productionWorker(store: InMemoryStore, config: AppConfig, runner: DockerAgentRunner, extra: Partial<workerModule.CreateWorkerForQueueInput>) {
  const registry = createTaskHandlerRegistry(moduleTaskHandlers({
    store, config,
    prepareDefaultBranchCheckout: async () => { throw new Error("unused"); },
    log: () => undefined, gitlabClient: () => undefined, enqueueTask: () => undefined, tasks: () => undefined, harvestGitLab: () => undefined,
  }));
  const ax = extra.axRollout;
  if (ax) {
    ax.ensureTaskSandbox = (input) => ensureAxWorkerSandbox(ax, store, input);
    ax.prepareMergeRequestWorkspace = (input) => prepareAxWorkerWorkspace(ax, store, input);
    ax.observeExecutionFailure = (input) => observeAxWorkerExecutionFailure(ax, input);
    ax.startTask = (input) => startAxWorkerTask(store, config, ax, input);
    ax.expireOwnedTerminalClaim = (input) => expireAxOwnedTerminalClaim(ax.db, store, input);
  }
  return workerModule.createWorkerForQueue({
    store, config, runner,
    reporter: { reportSuccess: vi.fn(async () => {}), reportFailure: vi.fn(async () => {}) } as unknown as GitLabReporter,
    queue: { enqueue: async () => undefined, enqueueReportRetry: async () => undefined } as never,
    taskHandlers: { registry, ports: {} as ModulePorts },
    ...extra,
  });
}

/** An AX (rollout) review on a Copilot credential, its provider execution failing with an unconfirmed remote result. */
async function axReview(options: { payload?: Record<string, unknown>; checkpointed?: boolean | "running" } = {}) {
  root = await mkdtemp(path.join(tmpdir(), "worker-ax-retention-"));
  const home = path.join(root, "auth");
  await mkdir(home);
  await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }), { mode: 0o600 });
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: home });
  config.axProjects = ["1"];
  config.providerProxyToken = "synthetic-static-proxy-token";
  const store = new InMemoryStore();
  const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: PROJECT,
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: "a".repeat(40), payload: options.payload ?? {} });
  const credentialId = "cred-copilot";
  await store.createCredential({ id: credentialId, method: "copilot", label: "fixture", ownerGitlabUserId: 79, ownerUsername: "owner",
    encryptedMaterial: Buffer.from("synthetic-material") } as never);
  await store.createCredentialBinding({ id: "binding-copilot", credentialId, runnerAgent: "codex", targetKind: "project", targetRef: "1", boundByUserId: 79 });
  const attribution = { credentialId, ownerUsername: "owner", label: "fixture", source: "project" as const, method: "copilot" as const };
  vi.mocked(providerConfig.providerLaunchForResolved).mockImplementation(async () => ({
    resolved: { provider: "copilot", requested: "copilot" }, model: "synthetic-copilot-model", preferenceResolved: false, preferenceEffective: false,
    injection: { env: { OPENAI_API_KEY: "synthetic-static-proxy-token" }, extraArgs: [], proxyTokenEnvKey: "OPENAI_API_KEY",
      codexConfigOverrides: ["model_providers.ci-agent-copilot.base_url=https://bot.example/proxy/copilot"] } }));
  remote.prepare.mockImplementation(async (input: { store: InMemoryStore; taskId: string; runOwner: string; taskRef: { name: string; atespace: string };
    expectedHeadSha?: string }) => {
    await input.store.updateTask(input.taskId, { workspacePath: WORKSPACE, headSha: input.expectedHeadSha });
    // An AX execution on record (the workspace preparation, revision 3), as every task past its preparation has.
    if (options.checkpointed) {
      let revision = -1;
      const phases = options.checkpointed === "running" ? ["prepared", "starting", "running"] as const : ["prepared", "starting", "running", "exited"] as const;
      for (const phase of phases) {
        await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision,
          checkpoint: { backend: "ax", revision: ++revision, phase, offsets: { stdout: 0, stderr: 0 },
            execution: { task: input.taskRef, executionId: "workspace-prepare", requestHash: "a".repeat(64),
              requestPath: "/workspace/request.json", directory: "/workspace/execution" },
            ...(phase === "running" || phase === "exited" ? { processId: "prepare-pid" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) } });
      }
    }
    return { workspacePath: WORKSPACE, headSha: input.expectedHeadSha };
  });
  remote.providerRun.mockRejectedValue(new AxAgentExecutionPendingError(new Error("synthetic reply lost")));
  const tokens = createProxyTaskTokenService(store);
  const revoke = vi.spyOn(tokens, "revoke");
  const ax = axRuntime(config);
  const worker = productionWorker(store, config, { executePrompt: vi.fn() } as unknown as DockerAgentRunner, {
    axRollout: ax, credentialDelivery: createCopilotCredentialDelivery({ tokens, config }),
    resolveCredentialAttribution: async () => attribution,
    credentialScopeGate: async (): Promise<CredentialScopeGateOutcome> => ({ kind: "allowed", halt: false, attribution,
      resolution: { ...attribution, ok: true, bindingId: "binding-copilot", ownerGitlabUserId: 79, exclusions: [] } }),
  });
  return { store, task, worker, revoke, ax };
}

const retentionOf = (payload: unknown) => (payload as Record<string, unknown> | undefined)?.axRecoveryRetention;

describe("the AX recovery retention count (D-72 MR-3)", () => {
  it("counts a retention under the task's own claim and keeps the task running", async () => {
    const { store, task, worker } = await axReview();
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("RUNNING");
    expect(retentionOf(after.payload)).toEqual({ count: 1, revision: -1, reason: "synthetic reply lost" });
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain(RETAINED);
    expect(remote.cleanup).not.toHaveBeenCalled();
  });

  it("retains as before without counting, and logs it, when the count cannot be saved", async () => {
    const { store, task, worker } = await axReview();
    vi.spyOn(store, "setTaskPayloadKeyIfStatus").mockRejectedValueOnce(new Error("synthetic database refusal"));
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("RUNNING");
    expect(retentionOf(after.payload)).toBeUndefined();
    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(logs).toContain("AX recovery retention count was not saved; this retention is not counted");
    expect(logs).toContain(RETAINED);
  });

  it("starts again from one when the execution made progress since the last retention", async () => {
    // The saved count belongs to an older checkpoint revision than the task's (none, -1): progress since then.
    const { store, task, worker } = await axReview({ payload: { axRecoveryRetention: { count: 19, revision: 4 } } });
    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("RUNNING");
    expect(retentionOf((await store.getTask(task.id))?.payload)).toMatchObject({ count: 1, revision: -1 });
  });

  it("does not count a retention whose claim another worker took over", async () => {
    const { store, task, worker } = await axReview();
    remote.providerRun.mockImplementationOnce(async () => {
      await store.updateTask(task.id, { runOwner: "another-worker" });
      throw new AxAgentExecutionPendingError(new Error("synthetic reply lost"));
    });
    await worker.processTask(task.id);

    expect(retentionOf((await store.getTask(task.id))?.payload)).toBeUndefined();
  });

  it("does not count a detach for shutdown", async () => {
    const { store, task, worker } = await axReview();
    remote.providerRun.mockImplementationOnce(async (input: { options: { abortSignal: AbortSignal } }) => {
      await new Promise((resolve) => input.options.abortSignal.addEventListener("abort", resolve, { once: true }));
      throw new AxAgentExecutionPendingError(new Error("synthetic detach"));
    });
    const running = worker.processTask(task.id);
    await vi.waitFor(() => expect(remote.providerRun).toHaveBeenCalled());
    await worker.shutdown(1000);
    await running;

    expect(retentionOf((await store.getTask(task.id))?.payload)).toBeUndefined();
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain("AX worker detached for shutdown");
  });
});

describe("the retention limit (D-72 MR-3)", () => {
  it("reaches the cap when an exited Guest process repeatedly has no durable result", async () => {
    const { store, task, worker } = await axReview({ checkpointed: true });
    const startProcess = vi.fn(async () => ({ processId: "agent-fixture", state: "PROCESS_STATE_RUNNING", exitCode: 0 }));
    const followProcess = vi.fn(async () => ({
      process: { processId: "agent-fixture", state: "PROCESS_STATE_EXITED", exitCode: 0 },
      offsets: { stdout: 0, stderr: 0 },
    }));
    const guest = {
      startProcess, followProcess,
      async *readFile() { throw Object.assign(new Error("result not found"), { code: grpcStatus.NOT_FOUND }); },
    } as unknown as AxGuestClient;
    remote.providerRun.mockImplementation(async ({ taskId, runOwner }: { taskId: string; runOwner: string }) => {
      const current = (await store.getTask(taskId))!.runnerExecution!;
      const execution = { ...current.execution, executionId: "agent-fixture" };
      try {
        return await runAxExecution({ store, guest, taskId, runOwner, execution, timeoutMs: 1000, redactor: createTaskRedactor({ secrets: [] }) });
      } catch (error) {
        throw new AxAgentExecutionPendingError(error);
      }
    });
    remote.cleanup.mockResolvedValue("released");

    for (let attempt = 1; attempt < 20; attempt++) {
      await worker.processTask(task.id);
      const retained = (await store.getTask(task.id))!;
      expect(retained.status).toBe("RUNNING");
      expect(retained.runnerExecution).toMatchObject({ revision: 7, phase: "unconfirmed", processId: "agent-fixture" });
      expect(retentionOf(retained.payload)).toMatchObject({ count: attempt, revision: 7 });
      // The queue normally waits until processAfter before trying again.
      await store.updateTask(task.id, { processAfter: new Date(0).toISOString() });
    }

    await worker.processTask(task.id);
    expect(await store.getTask(task.id)).toMatchObject({
      status: "FAILED", errorMessage: expect.stringContaining("连续 20 次未能恢复"),
    });
    expect(startProcess).toHaveBeenCalledOnce();
    expect(followProcess).toHaveBeenCalledTimes(20);
    expect(remote.cleanup).toHaveBeenCalledOnce();
  }, 20_000);

  it("fails the task at the 20th retention after cleaning it up and revoking its tokens", async () => {
    const { store, task, worker, revoke } = await axReview({ checkpointed: true, payload: { axRecoveryRetention: { count: 19, revision: 3 } } });
    let seenAtCleanup: { status?: string; claimExpired?: boolean } = {};
    remote.cleanup.mockImplementation(async ({ taskId }: { taskId: string }) => {
      const current = (await store.getTask(taskId))!;
      seenAtCleanup = { status: current.status, claimExpired: !current.runClaimUntil || Date.parse(current.runClaimUntil) <= Date.now() };
      return "released";
    });

    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe("AX 运行环境连续 20 次未能恢复这个任务（最后一次原因：synthetic reply lost）。"
      + "已停止远端执行并释放占用，任务失败。可以重新触发；如果反复出现，请联系 CI Agent 管理员。");
    expect(remote.cleanup).toHaveBeenCalledOnce();
    expect(seenAtCleanup).toEqual({ status: "FAILED", claimExpired: true });
    // A retained run kept its token for recovery (2.8 N4): failing it must revoke the task's tokens.
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
    expect((await store.getLogs(task.id)).map((log) => log.message)).not.toContain(RETAINED);
  });

  it("still fails it when the cleanup is unconfirmed, saying so and leaving it to the AX background sweep", async () => {
    const { store, task, worker, revoke } = await axReview({ checkpointed: true, payload: { axRecoveryRetention: { count: 19, revision: 3 } } });
    remote.cleanup.mockRejectedValue(new Error("synthetic stop receipt missing"));

    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe("AX 运行环境连续 20 次未能恢复这个任务（最后一次原因：synthetic reply lost）。任务失败。"
      + "可以重新触发；如果反复出现，请联系 CI Agent 管理员。远端执行或占用还没有确认释放，系统会自动重试清理。");
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain("AX terminal credential cleanup remains unconfirmed; reservation retained");
  });

  it("says the branch was pushed and the Draft MR is unconfirmed for an Issue implementation stuck there (R9e, Q5)", async () => {
    const { store, task, worker } = await axReview({ checkpointed: true, payload: { axRecoveryRetention: { count: 19, revision: 3 },
      axIssueDraftPublication: { projectId: 1, sourceBranch: "issue-9", targetBranch: "main", headSha: "c".repeat(40), taskId: "previous" } } });
    remote.cleanup.mockResolvedValue("released");

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))?.errorMessage).toContain("分支已推送，Draft MR 未确认，请到 GitLab 检查或手动创建。");
  });
});

describe("what the retention limit does not count or clean (D-72 MR-3)", () => {
  it.each([
    ["the MR writer", () => new AxMrWriterBusyError()],
    ["the native credential", () => new AxCredentialBusyError()],
  ])("does not count a wait for %s another execution holds, even at the limit", async (_label, busy) => {
    const { store, task, worker } = await axReview({ payload: { axRecoveryRetention: { count: 19, revision: -1 } } });
    remote.providerRun.mockRejectedValueOnce(new AxAgentExecutionPendingError(busy()));
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("RUNNING");
    expect(retentionOf(after.payload)).toEqual({ count: 19, revision: -1 });
    expect(remote.cleanup).not.toHaveBeenCalled();
  });

  it("calls no cleanup for a task with no AX execution yet (only its sandbox route) and says nothing is left behind", async () => {
    const { store, task, worker, revoke } = await axReview({ payload: { axRecoveryRetention: { count: 19, revision: -1 } } });
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toContain("已停止远端执行并释放占用，任务失败。");
    expect(after.errorMessage).not.toContain("系统会自动重试清理");
    expect(remote.cleanup).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
    expect((await store.getLogs(task.id)).map((log) => log.message)).not.toContain("AX terminal credential cleanup remains unconfirmed; reservation retained");
  });
});

describe("a Docker deployment (D-72 MR-3)", () => {
  it("never counts or caps: a failing Docker task fails as before", async () => {
    root = await mkdtemp(path.join(tmpdir(), "worker-docker-retention-"));
    const providerAuthDir = path.join(root, "providers");
    await mkdir(providerAuthDir, { recursive: true });
    await writeFile(path.join(providerAuthDir, "github-copilot.json"),
      JSON.stringify({ githubToken: "gh-token", login: "octocat", connectedAt: new Date().toISOString() }), "utf8");
    vi.stubGlobal("fetch", vi.fn(async (request: string | URL | Request) => {
      if (String(request).endsWith("/copilot_internal/v2/token")) {
        return Response.json({ token: "copilot-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
      }
      throw new Error(`unexpected request: ${String(request)}`);
    }));
    const actual = await vi.importActual<typeof import("../apps/server/src/provider-config.ts")>("../apps/server/src/provider-config.ts");
    vi.mocked(providerConfig.providerLaunchForResolved).mockImplementation(actual.providerLaunchForResolved);
    const config: AppConfig = {
      port: 8787, publicBaseUrl: "http://localhost:8787", gitlabUrl: "https://gitlab.example", gitlabToken: "token",
      botUsername: "labmate", agentGitUserName: "bot", agentGitUserEmail: "bot@example.com", ignoredUsers: [],
      mrAutoFixEnabled: false, defaultAgent: "codex", runnerImage: "runner:latest", workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main", providerProxyToken: "synthetic-static-proxy-token", providerAuthDir,
    };
    const store = new InMemoryStore();
    await store.createCredential({ id: "cred_1", method: "copilot", label: "seed", ownerGitlabUserId: 1, ownerUsername: "carol",
      encryptedMaterial: Buffer.from("ciphertext") });
    const task = await store.createTask({ trigger: "SESSION_ASK", project: { ...PROJECT, id: 123, pathWithNamespace: "group/project" },
      agent: "codex", command: { kind: "ask", message: "status?" },
      payload: { object_kind: "note", providerRequest: { provider: "copilot" } } });
    const runner = { checkAuth: vi.fn(async () => 0), executePrompt: vi.fn(async () => { throw new Error("synthetic docker failure"); }) } as unknown as DockerAgentRunner;

    await productionWorker(store, config, runner, {
      resolveCredentialAttribution: async () => ({ credentialId: "cred_1", ownerUsername: "carol", label: "seed", source: "project" as const, method: "copilot" as const }),
      credentialDelivery: createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }),
    }).processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(retentionOf(after.payload)).toBeUndefined();
    expect(remote.cleanup).not.toHaveBeenCalled();
  });
});

/**
 * D-72 MR-4 through the same production factory: a deterministic refusal (AxDeterministicRefusalError) cannot change on a
 * retry. With no unfinished execution (none yet, or the last one exited) the Worker fails it at once with the refusal's own
 * explanation, not counted, through MR-3's path (cleanup when an AX execution exists, token revocation); with an execution
 * still running it is retained and counted as before. The provider entry stands in for whichever stage threw it: the
 * Worker decides by the error's type and the task's checkpoint, not by where it came from.
 */
describe("a deterministic refusal (D-72 MR-4)", () => {
  const REFUSAL = "合成的拒绝说明。";
  const REFUSAL_LOG = "AX deterministic refusal; failing the task instead of retaining it for recovery";

  it.each(["confirmed", "missing marker", "replacement sandbox", "replaced lease"] as const)(
    "uses exact AX startup evidence before deciding whether to retain a worker task (%s)", async mode => {
      const { store, task, worker, ax } = await axReview();
      const name = `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`;
      const incarnation = { id: "original-startup", created: { seconds: "1796688000", nanos: 100 } };
      await store.updateTask(task.id, { payload: { runnerSandbox: { version: 1, backend: "ax", name,
        atespace: ax.atespace, image: ax.image, incarnation } } });
      const ensure = vi.mocked(ax.client.ensureTask).mockImplementation(async requested => {
        if (mode === "replaced lease") await store.updateTask(task.id, { runOwner: "replacement-owner" });
        return { ...requested, metadata: { ...requested.metadata, creationTimestamp: { ...incarnation.created,
          nanos: mode === "replacement sandbox" ? 101 : 100 } }, status: { phase: "Failed", id: incarnation.id, conditions: [
          { type: "Ready", status: "False", reason: "ActorResumeFailed", message: "opaque upstream interruption" },
          ...(mode === "missing marker" ? [] : [{ type: "ResumeFailureConfirmed", status: "True", reason: "OriginalActorReleased" }]),
        ] } };
      });
      vi.mocked(ax.client.waitForReady).mockRejectedValue(new Error("AX sandbox is Failed"));
      await worker.processTask(task.id);
      const current = (await store.getTask(task.id))!;
      expect(current.runnerExecution).toBeUndefined();
      expect(ensure).toHaveBeenCalledOnce();
      expect(ax.client.resumeTask).not.toHaveBeenCalled();
      expect(remote.prepare).not.toHaveBeenCalled();
      expect(remote.providerRun).not.toHaveBeenCalled();
      if (mode === "confirmed") {
        expect(current).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("AX 控制面确认原工位启动失败") });
        expect(retentionOf(current.payload)).toBeUndefined();
        expect((await store.getLogs(task.id)).map(log => log.message)).toContain(REFUSAL_LOG);
        await worker.processTask(task.id);
        expect(ensure).toHaveBeenCalledOnce();
      } else {
        expect(current.status).toBe("RUNNING");
        if (mode === "replaced lease") expect(current.runOwner).toBe("replacement-owner");
        else expect(retentionOf(current.payload)).toMatchObject({ count: 1 });
      }
    },
  );

  it("fails at once without counting when there is no AX execution yet, calling no cleanup but revoking tokens", async () => {
    const { store, task, worker, revoke } = await axReview();
    remote.providerRun.mockRejectedValue(new AxDeterministicRefusalError(REFUSAL));
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe("合成的拒绝说明。已释放占用，任务失败，请重新触发。");
    expect(retentionOf(after.payload)).toBeUndefined();
    expect(remote.cleanup).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(logs).toContain(REFUSAL_LOG);
    expect(logs).not.toContain(`AX execution retained for recovery: ${REFUSAL}`);
  });

  it("fails at once after its last execution exited, cleaning up first, even below the retention limit", async () => {
    const { store, task, worker, revoke } = await axReview({ checkpointed: true, payload: { axRecoveryRetention: { count: 3, revision: 3 } } });
    remote.providerRun.mockRejectedValue(new AxDeterministicRefusalError(REFUSAL));
    remote.cleanup.mockResolvedValue("released");
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe("合成的拒绝说明。已释放占用，任务失败，请重新触发。");
    expect(retentionOf(after.payload)).toEqual({ count: 3, revision: 3 });
    expect(remote.cleanup).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
  });

  it("says the cleanup is unconfirmed when it is", async () => {
    const { store, task, worker, revoke } = await axReview({ checkpointed: true });
    remote.providerRun.mockRejectedValue(new AxDeterministicRefusalError(REFUSAL));
    remote.cleanup.mockRejectedValue(new Error("synthetic stop receipt missing"));
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe("合成的拒绝说明。任务失败，请重新触发。远端执行或占用还没有确认释放，系统会自动重试清理。");
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
  });

  it("still fails at once when its log line cannot be written", async () => {
    const { store, task, worker, revoke } = await axReview();
    remote.providerRun.mockRejectedValue(new AxDeterministicRefusalError(REFUSAL));
    const addLog = store.addLog.bind(store);
    vi.spyOn(store, "addLog").mockImplementation(async (taskId, stream, message) => {
      if (message === REFUSAL_LOG) throw new Error("synthetic database refusal");
      return addLog(taskId, stream, message);
    });
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe("合成的拒绝说明。已释放占用，任务失败，请重新触发。");
    expect(retentionOf(after.payload)).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
  });

  // R7b through the Worker's own check (requireInjection on AX): the credential row is gone between admission and launch,
  // so no injection resolves. A failed log line (the deployment hint) must not replace the refusal.
  it.each([false, true])("fails at once when no credential injection resolves (log write fails: %s)", async (logFails) => {
    const { store, task, worker, revoke } = await axReview();
    vi.spyOn(store, "getCredential").mockResolvedValue(undefined);
    const addLog = store.addLog.bind(store);
    const hints: string[] = [];
    vi.spyOn(store, "addLog").mockImplementation(async (taskId, stream, message) => {
      if (message === "凭证作用域已启用，但本次运行未解析到可用凭证") {
        hints.push(message);
        if (logFails) throw new Error("synthetic database refusal");
      }
      return addLog(taskId, stream, message);
    });
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(hints).toHaveLength(1);
    expect(after.status).toBe("FAILED");
    // credential-injection.ts userMessage(undefined) ends without a sentence mark; one is added before the suffix.
    expect(after.errorMessage).toBe("未找到可用凭证：请项目 Maintainer 绑定 对应 agent 凭证后重新触发。已释放占用，任务失败，请重新触发。");
    expect(retentionOf(after.payload)).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
    expect(remote.providerRun).not.toHaveBeenCalled();
  });

  it("is retained and counted as before while an execution is still running", async () => {
    const { store, task, worker } = await axReview({ checkpointed: "running" });
    remote.providerRun.mockRejectedValue(new AxDeterministicRefusalError(REFUSAL));
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("RUNNING");
    expect(remote.providerRun).toHaveBeenCalledOnce();
    expect(retentionOf(after.payload)).toMatchObject({ count: 1, revision: 2 });
    expect(remote.cleanup).not.toHaveBeenCalled();
    expect((await store.getLogs(task.id)).map((log) => log.message)).not.toContain(REFUSAL_LOG);
  });

  it("fails a recovery whose sealed route is a provider without a credential row (the recovery mismatch)", async () => {
    const sealed = { task: { name: "task-1", atespace: "ci-agent" }, executionId: "agent-initial", requestHash: "a".repeat(64),
      requestPath: "/workspace/request.json", directory: "/workspace/execution" };
    const { store, task, worker } = await axReview({ checkpointed: true, payload: {
      providerResolved: { actual: "copilot", requested: "copilot" },
      axNativeResult: { ...sealed, agentResult: { execution: sealed, exitCode: 0, providerResolved: { actual: "copilot" } } } } });
    remote.cleanup.mockResolvedValue("released");
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    // The technical part in parentheses ends without a sentence mark, so one is added before the suffix.
    expect(after.errorMessage).toBe("这个任务原先封存的 AX 执行使用的凭证路由不支持恢复，无法继续。"
      + "（AX recovery requires its original native provider attribution）。已释放占用，任务失败，请重新触发。");
    expect(remote.providerRun).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
  });

  it("marks an invalid public plan address as a refusal on AX only (R9c)", async () => {
    const { worker } = await axReview();
    const check = (payload: Record<string, unknown>) => {
      try {
        (worker as unknown as { validatePublicPlanUrlFor(task: object, url: string): void })
          .validatePublicPlanUrlFor({ payload }, "http://localhost:8787/plans/1");
      } catch (error) { return error; }
      return undefined;
    };
    const ax = check(payloadWithRunnerRoute({}, "ax"));
    expect(ax).toBeInstanceOf(AxDeterministicRefusalError);
    expect((ax as Error).message).toBe("部署的公开地址（PUBLIC_BASE_URL）无效或不是外部可达的地址，计划无法发布到批注页面。"
      + "请联系 CI Agent 管理员修正后重新触发。（PUBLIC_BASE_URL must be externally reachable for plan annotations）");
    const docker = check(payloadWithRunnerRoute({}, "docker"));
    expect(docker).not.toBeInstanceOf(AxDeterministicRefusalError);
    expect((docker as Error).message).toBe("PUBLIC_BASE_URL must be externally reachable for plan annotations");
  });
});
