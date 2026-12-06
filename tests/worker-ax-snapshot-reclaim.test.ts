// Phase 2 2.3-6b-5: an AX snapshot task (the review view) claimed again after a restart or a release
// (docs/design/review-view-ax-continuation.md §2.2; the !631 review asked for a case with prepareTaskAxWorkspace unmocked).
//
// prepareTaskAxWorkspace runs for real. Mocked modules (paths checked against the importing files):
// - ../apps/server/src/ax-workspace.ts ("../../../ax-workspace.ts" in ax-task-workspace.ts): the upload of a preparation and
//   the reading of its receipt, as tests/ax-task-workspace-preparation.test.ts replaces them;
// - ../apps/server/src/runtime/ax/execution/checkpoint.ts: runAxExecution, which
//   here checkpoints the execution it is given (a preparation) or the task's saved one (following it) to its exit on
//   the real in-memory store;
// - ../apps/server/src/workspace-snapshot.ts ("./workspace-snapshot.ts"): the host snapshot;
// - ../apps/server/src/runtime/ax/execution/ax-task-agent.ts ("./runtime/ax/execution/ax-task-agent.ts"): the two agent dispatch entry points.
// The Worker's claim of a RUNNING task, ensureTaskAxSandbox, prepareAxSnapshotTask and failRun run for real. A test
// handler stands for the review view's (both declare AX supported since 2.3-8) so the cases need no review view rows.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { SavedTaskExecutionRecovery } from "../apps/server/src/ports/task-execution-recovery.ts";
import type { AgentTaskHandler } from "../apps/server/src/ports/task-handler.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createCodexApiKeyCredentialDelivery, createCredentialDeliveryRegistry } from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { RunnerExecutionCheckpoint, Task } from "../packages/shared/src/types.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";
import { createEnforceWorker, defaultTaskHandlers } from "./helpers/enforce-worker.ts";

const lower = vi.hoisted(() => ({ upload: vi.fn(), receipt: vi.fn(), run: vi.fn(), snapshot: vi.fn(), agent: vi.fn(), provider: vi.fn(), tokens: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-workspace.ts", async (original) => ({ ...await original<object>(),
  prepareAxWorkspaceExecution: lower.upload, readAxPreparedWorkspace: lower.receipt }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async (original) => ({ ...await original<object>(), runAxExecution: lower.run }));
vi.mock("../apps/server/src/workspace-snapshot.ts", async (original) => ({ ...await original<object>(), prepareReviewViewSnapshot: lower.snapshot }));
vi.mock("../apps/server/src/runtime/ax/execution/ax-task-agent.ts", async (original) => ({ ...await original<object>(), runTaskAxNativeAgent: lower.agent, runTaskAxProviderAgent: lower.provider }));
// The followed round's credential tokens ("./runtime/ax/credentials/ax-credential-refresh.ts" in worker.ts), read from its sandbox in production.
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts", async (original) => ({ ...await original<object>(), readAxExecutionCredentialTokens: lower.tokens }));

const HEAD = "a".repeat(40);
const IMAGE = "ci-agent-ax-runner:local";
const NATIVE_TOKEN = "synthetic-native-access-token-0123456789";
const INTERRUPTED = "审查视图在生成途中被中断（服务重启或发版），不能接着已开始的轮次继续生成，请在页面上重新生成";
let root: string | undefined;
afterEach(async () => {
  vi.clearAllMocks();
  for (const fn of Object.values(lower)) fn.mockReset();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

function viewHandler(trigger: "MR_REVIEW_VIEW" | "MR_REVIEW_VIEW_COMPARE"): AgentTaskHandler {
  return {
    kind: "agent", triggers: [trigger], workspace: "snapshot", reportsToGitLab: false,
    backendSupport: () => ({ status: "supported" }),
    snapshotShas: async () => [],
    prompt: () => "view prompt",
    async prepare() { return { state: {} }; },
    async complete() {},
    async fail() { throw new Error("fixture() replaces this fail"); },
  };
}

/** A review view task left RUNNING by an earlier claim (expired), with its sandbox and `saved` AX records. */
async function reclaimed(saved: { checkpoint?: { executionId: string; phase: RunnerExecutionCheckpoint["phase"] }; agentRan?: boolean; gateway?: boolean;
  trigger?: "MR_REVIEW_VIEW" | "MR_REVIEW_VIEW_COMPARE"; replaceTerminalClaim?: boolean; finish?: boolean }) {
  root = await mkdtemp(path.join(tmpdir(), "worker-ax-reclaim-"));
  const home = path.join(root, "auth");
  await mkdir(home);
  await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }), { mode: 0o600 });
  const hostSnapshot = path.join(root, "host-snapshot");
  await mkdir(hostSnapshot);
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: home });
  const store = new InMemoryStore();
  const trigger = saved.trigger ?? "MR_REVIEW_VIEW";
  const created = await store.createTask({ trigger, agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" },
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: HEAD, payload: {} });
  const workspacePath = `/workspace/.ci-agent-runtime/repositories/1-commits-${created.id}`;
  const ref = { name: `ci-agent-${createHash("sha256").update(created.id).digest("hex").slice(0, 40)}`, atespace: "ci-agent" };
  const execution = (executionId: string) => ({ task: { ...ref }, executionId, requestHash: "e".repeat(64),
    requestPath: `/workspace/.ci-agent-runtime/state/.ci-agent/executions/${executionId}/request.json`,
    directory: `/workspace/.ci-agent-runtime/state/.ci-agent/executions/${executionId}` });
  const agentResult = (executionId: string) => ({ ...execution(executionId), agentResult: { execution: execution(executionId), exitCode: 0, providerResolved: {} } });
  const tokens = createProxyTaskTokenService(store);
  const sealedToken = saved.gateway ? await tokens.issue({ taskId: created.id, credentialId: "cred-openai" }) : undefined;
  const issue = vi.spyOn(tokens, "issue");
  await store.updateTask(created.id, {
    status: "RUNNING", runOwner: "earlier-claim", runClaimUntil: new Date(Date.now() - 60_000).toISOString(), workerPhase: "EXECUTING",
    workspacePath,
    payload: { runnerSandbox: { version: 1, backend: "ax", ...ref, image: IMAGE },
      ...(saved.gateway ? { providerResolved: { actual: "custom", gateway: "codex-apikey", credentialId: "cred-openai" } } : {}),
      ...(saved.agentRan ? { axNativeResult: agentResult("agent-earlier-round") } : {}) },
    ...(saved.checkpoint ? { runnerExecution: { backend: "ax", revision: 3, phase: saved.checkpoint.phase, offsets: { stdout: 0, stderr: 0 },
      ...(saved.checkpoint.phase === "running" ? { processId: "pid" } : { processId: "pid", exitCode: 0 }),
      execution: execution(saved.checkpoint.executionId) } } : {}),
  } as never);
  const sandboxes = new Map<string, AxTask>();
  const guest = { stopProcess: vi.fn(), writeFile: vi.fn(async () => undefined) };
  const recoverSavedExecution = vi.fn<SavedTaskExecutionRecovery["recoverSavedExecution"]>(input =>
    lower.run({ ...input, store, guest, timeoutMs: 1000 }));
  const ax = { finishWorkspaceWriter: vi.fn(async () => undefined), guest, recoverSavedExecution, db: { $queryRaw: async () => [{ now: new Date() }] },
    atespace: "ci-agent", image: IMAGE, timeoutMs: 1000,
    client: { ensureTask: vi.fn(async (sandbox: AxTask) => {
      if (!sandboxes.has(sandbox.metadata.name)) sandboxes.set(sandbox.metadata.name, { ...sandbox, status: { phase: "Suspended" } });
      return sandboxes.get(sandbox.metadata.name)!;
    }), resumeTask: vi.fn(async (metadata: { name: string }) => {
      const sandbox = sandboxes.get(metadata.name)!;
      sandbox.status = { phase: "Running" };
      return sandbox;
    }), waitForReady: vi.fn(async (metadata: unknown) => ({ metadata })), getTask: vi.fn(), suspendTask: vi.fn() },
    workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main" } } as unknown as NonNullable<WorkerPreparationDependencies["ax"]>;
  lower.snapshot.mockResolvedValue({ path: hostSnapshot, elapsedMs: 1, retain: () => () => undefined, release: vi.fn(async () => undefined) });
  lower.upload.mockImplementation(async (_guest: unknown, taskRef: typeof ref, executionId: string) => ({ ...execution(executionId), task: { ...taskRef } }));
  lower.receipt.mockResolvedValue({ workspacePath, headSha: HEAD });
  // A preparation (given its execution) is checkpointed through its phases; with none given, the task's saved execution is
  // followed to its exit, as runAxExecution's recovery does.
  lower.run.mockImplementation(async (input: { taskId: string; runOwner: string; execution?: RunnerExecutionCheckpoint["execution"] }) => {
    const current = (await store.getTask(input.taskId))!.runnerExecution;
    if (sealedToken && !input.execution) expect(await tokens.resolve(sealedToken.token)).toBeDefined();
    let checkpoint = (input.execution
      ? { backend: "ax", revision: current ? current.revision + 1 : 0, phase: "prepared", execution: input.execution, offsets: { stdout: 0, stderr: 0 } }
      : { ...current!, revision: current!.revision + 1 }) as RunnerExecutionCheckpoint;
    for (const phase of input.execution ? ["prepared", "starting", "running", "exited"] as const : ["exited"] as const) {
      checkpoint = { ...checkpoint, phase, ...(phase === "running" || phase === "exited" ? { processId: "pid" } : {}),
        ...(phase === "exited" ? { exitCode: 0 } : {}) } as RunnerExecutionCheckpoint;
      expect(await store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: checkpoint.revision - 1, checkpoint })).toBeDefined();
      checkpoint = { ...checkpoint, revision: checkpoint.revision + 1 };
    }
    return 0;
  });
  lower.agent.mockResolvedValue(0);
  lower.tokens.mockResolvedValue([NATIVE_TOKEN]);
  const preparation: WorkerPreparationDependencies = { ax,
    ...(saved.gateway ? { credentialDeliveries: createCredentialDeliveryRegistry([createCodexApiKeyCredentialDelivery({ tokens, config })]) } : {}) };
  const handler = viewHandler(trigger);
  const settled = vi.fn<NonNullable<AgentTaskHandler["onSettled"]>>(async () => {
    const task = (await store.getTask(created.id))!;
    expect(task.runOwner).toBeDefined();
    expect(task.workerPhase).toBe("EXECUTING");
    if (saved.replaceTerminalClaim) await store.updateTask(created.id, { runOwner: "replacement-owner" });
  });
  if (saved.finish) {
    handler.complete = async ({ task, runOwner }) => {
      expect(await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        status: "COMPLETED", completedAt: new Date().toISOString(),
      })).toBeDefined();
    };
    handler.onSettled = settled;
  }
  const production = defaultTaskHandlers(store, config, preparation).registry.forTrigger(trigger) as AgentTaskHandler;
  handler.fail = (failedTask, input, runOwner, ports) => production.fail(failedTask, input, runOwner, ports);
  preparation.taskHandlers = defaultTaskHandlers(store, config, preparation, { handlers: [handler] });
  const docker = { executePrompt: vi.fn(), executePromptInContainer: vi.fn(), checkAuth: vi.fn(), ensurePersistentContainer: vi.fn() };
  const worker = await createEnforceWorker(store, config, docker as unknown as AgentRunner, undefined, preparation);
  return { worker, store, task: created as Task, issue, settled, recoverSavedExecution };
}

const follows = () => lower.run.mock.calls.filter((call) => (call[0] as { execution?: unknown }).execution === undefined);
const preparations = () => lower.run.mock.calls.filter((call) => (call[0] as { execution?: unknown }).execution !== undefined);

describe("an AX review view claimed again (2.3-6b-5)", () => {
  it("follows a later round the earlier claim left running to its exit, then fails closed with an explanation", async () => {
    const f = await reclaimed({ checkpoint: { executionId: "agent-earlier-round", phase: "running" }, agentRan: true });
    await f.worker.processTask(f.task.id);
    expect(f.recoverSavedExecution).toHaveBeenCalledOnce();
    expect(f.recoverSavedExecution).toHaveBeenCalledWith({
      taskId: f.task.id, runOwner: expect.any(String),
      redactor: expect.anything(), signal: expect.any(AbortSignal),
    });
    expect(f.recoverSavedExecution.mock.calls[0]![0].runOwner).not.toBe("earlier-claim");
    expect(follows()).toHaveLength(1);
    // Followed with the round's own redaction: its credential tokens, besides the GitLab token.
    const redactor = (follows()[0]![0] as { redactor: { redact(text: string): string } }).redactor;
    expect(lower.tokens).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ executionId: "agent-earlier-round" }), "codex");
    expect(redactor.redact(`token ${NATIVE_TOKEN}`)).not.toContain(NATIVE_TOKEN);
    expect(preparations()).toHaveLength(0);
    expect(lower.upload).not.toHaveBeenCalled();
    expect(lower.agent).not.toHaveBeenCalled();
    const after = (await f.store.getTask(f.task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toContain(INTERRUPTED);
    // Followed to its exit first, so the refusal failed the task at once instead of retaining it (D-72 MR-4).
    expect((await f.store.getLogs(f.task.id)).map((log) => log.message)).toContain("AX deterministic refusal; failing the task instead of retaining it for recovery");
  });

  it("observes the sealed Codex API-key planning round, then refuses to start another round", async () => {
    const f = await reclaimed({ checkpoint: { executionId: "agent-earlier-round", phase: "running" }, gateway: true });
    await f.worker.processTask(f.task.id);
    expect(follows()).toHaveLength(1);
    expect(preparations()).toHaveLength(0);
    expect(lower.provider).not.toHaveBeenCalled();
    expect(lower.agent).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
    expect(await f.store.getTask(f.task.id)).toMatchObject({
      status: "FAILED", errorMessage: expect.stringContaining(INTERRUPTED),
    });
  });

  it("fails closed at once, following nothing, when an agent round already finished", async () => {
    const f = await reclaimed({ checkpoint: { executionId: "agent-earlier-round", phase: "exited" }, agentRan: true });
    await f.worker.processTask(f.task.id);
    expect(f.recoverSavedExecution).not.toHaveBeenCalled();
    expect(lower.run).not.toHaveBeenCalled();
    expect(lower.agent).not.toHaveBeenCalled();
    const after = (await f.store.getTask(f.task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toContain(INTERRUPTED);
  });

  it("fails closed when an agent ran and a later input install's execution is the task's last checkpoint (!658 review)", async () => {
    // After the first round, the next round's input install checkpoints its own ws- execution: only axNativeResult,
    // which the resume's status record keeps (recordNativeResumeStatus), still says that the agent ran.
    const f = await reclaimed({ checkpoint: { executionId: "ws-later-install", phase: "exited" }, agentRan: true });
    await f.worker.processTask(f.task.id);
    expect(lower.upload).not.toHaveBeenCalled();
    expect(lower.agent).not.toHaveBeenCalled();
    const after = (await f.store.getTask(f.task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toContain(INTERRUPTED);
  });

  it("follows an unfinished input install of a run no agent started yet, then prepares again (unmocked) and runs", async () => {
    const f = await reclaimed({ checkpoint: { executionId: "ws-earlier-install", phase: "running" } });
    await f.worker.processTask(f.task.id);
    expect(follows()).toHaveLength(1);
    // A workspace operation carries no agent credential: none is read for it.
    expect(lower.tokens).not.toHaveBeenCalled();
    // The real prepareTaskAxWorkspace uploads and runs the preparation again (the same input replays in the sandbox).
    expect(lower.upload).toHaveBeenCalledOnce();
    expect(preparations()).toHaveLength(1);
    expect(lower.agent).toHaveBeenCalledOnce();
    expect((await f.store.getTask(f.task.id))!.status).not.toBe("FAILED");
  });

  it("prepares again and runs when the earlier claim stopped after its preparation, with nothing to follow", async () => {
    const f = await reclaimed({ checkpoint: { executionId: "ws-earlier-prepare", phase: "exited" } });
    await f.worker.processTask(f.task.id);
    expect(follows()).toHaveLength(0);
    expect(lower.upload).toHaveBeenCalledOnce();
    expect(lower.agent).toHaveBeenCalledOnce();
    expect((await f.store.getTask(f.task.id))!.status).not.toBe("FAILED");
  });
});


describe("an AX read-only snapshot completion", () => {
  it.each(["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE"] as const)("releases the finished %s process claim", async (trigger) => {
    const f = await reclaimed({ checkpoint: { executionId: "ws-earlier-prepare", phase: "exited" }, trigger, finish: true });
    await f.worker.processTask(f.task.id);
    const terminal = (await f.store.getTask(f.task.id))!;
    await expect(f.settled.mock.results[0]?.value).resolves.toBeUndefined();
    expect(terminal.status).toBe("COMPLETED");
    expect(terminal.runOwner).toBeUndefined();
    expect(terminal.runClaimUntil).toBeUndefined();
    expect(terminal.workerPhase).toBeUndefined();
  });

  it("does not release a completed snapshot claim held by another owner", async () => {
    const f = await reclaimed({ checkpoint: { executionId: "ws-earlier-prepare", phase: "exited" }, finish: true, replaceTerminalClaim: true });
    await f.worker.processTask(f.task.id);
    await expect(f.settled.mock.results[0]?.value).resolves.toBeUndefined();
    expect(await f.store.getTask(f.task.id)).toMatchObject({
      status: "COMPLETED", runOwner: "replacement-owner", workerPhase: "EXECUTING",
      runClaimUntil: expect.any(String),
    });
  });
});
