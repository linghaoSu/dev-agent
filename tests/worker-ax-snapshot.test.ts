// Phase 2 2.3-5c: the Worker's AX preparation of a read-only snapshot task (the review view, its comparison).
//
// Mocked modules (paths checked against the Worker's own imports):
// - ../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts — loaded by the Worker and AX input writer.
//   prepareTaskAxWorkspace / operateTaskAxWorkspace are spies standing for the sandbox commands.
// - ../apps/server/src/workspace-snapshot.ts — the Worker imports prepareReviewViewSnapshot from "./workspace-snapshot.ts":
//   the host snapshot is a spy returning a directory, so no git repository is needed.
// The AX runtime's client and Guest are stand-ins whose calls are recorded; ensureTaskAxSandbox, the Worker's prepareRun and
// the AX input writer run for real. A test handler replaces the review view's handler to record what the platform hands it;
// the last case runs the production handler, which declares AX supported since 2.3-8.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AgentRoundRunner, AgentTaskContext, AgentTaskHandler, TaskExecutionContext } from "../apps/server/src/ports/task-handler.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";
import { createEnforceWorker, defaultTaskHandlers } from "./helpers/enforce-worker.ts";

const remote = vi.hoisted(() => ({ prepare: vi.fn(), operate: vi.fn(), snapshot: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts", async (original) => ({ ...await original<object>(),
  prepareTaskAxWorkspace: remote.prepare, operateTaskAxWorkspace: remote.operate }));
vi.mock("../apps/server/src/workspace-snapshot.ts", async (original) => ({ ...await original<object>(), prepareReviewViewSnapshot: remote.snapshot }));

const HEAD = "a".repeat(40), BASE = "b".repeat(40), START = "c".repeat(40);
const SANDBOX = "/workspace/.ci-agent-runtime/repositories/1-commits-view";
const PREPARATION = "ws-prepare-0123456789abcdef";
let root: string;
afterEach(async () => { vi.clearAllMocks(); remote.prepare.mockReset(); remote.operate.mockReset(); remote.snapshot.mockReset(); if (root) await rm(root, { recursive: true, force: true }); });

type PrepareContext = Parameters<AgentTaskHandler["prepare"]>[0];
type CompleteContext = Parameters<AgentTaskHandler["complete"]>[0];
type BeforePrepareContext = Parameters<NonNullable<AgentTaskHandler["beforePrepare"]>>[0];
interface Seen { ctx?: PrepareContext; rounds?: AgentRoundRunner }

/** A review view handler that declares AX supported (tests only), records what the platform hands it. */
function viewHandler(seen: Seen, options: { runAgent?: boolean; writeBeforePrepare?: boolean; writeOnComplete?: boolean; snapshotShas?: string[] } = {}): AgentTaskHandler {
  const handler: AgentTaskHandler = {
    kind: "agent", triggers: ["MR_REVIEW_VIEW"], workspace: "snapshot", reportsToGitLab: false,
    backendSupport: () => ({ status: "supported" }),
    snapshotShas: async () => options.snapshotShas ?? [BASE, START],
    prompt: () => "view prompt",
    async prepare(ctx: PrepareContext) {
      seen.ctx = ctx;
      await ctx.agentInputs.writeFiles(".ci-agent/review-view", { "context.json": "{}\n" });
      return { state: {}, ...(options.runAgent ? {} : { skipAgent: true }) };
    },
    async complete(ctx: CompleteContext) {
      if (options.writeOnComplete) await ctx.agentInputs.writeFiles(".ci-agent/review-view", { "late.json": "{}\n" });
    },
    // Replaced in fixture() by the production review view handler's fail, which writes the terminal status.
    async fail() { throw new Error("fixture() replaces this fail"); },
  };
  if (options.writeBeforePrepare) {
    handler.beforePrepare = async (ctx: BeforePrepareContext) => {
      // The port types beforePrepare's context as TaskExecutionContext (no agentInputs, 2.3-4); the Worker hands it the
      // whole AgentTaskContext it builds (agentTaskContext), which is what this checks.
      await (ctx as AgentTaskContext).agentInputs.writeFiles(".ci-agent/review-view", { "early.json": "{}\n" });
    };
  }
  if (options.runAgent) {
    handler.runAgent = async (_ctx: TaskExecutionContext, state: unknown, rounds: AgentRoundRunner) => {
      seen.rounds = rounds;
      return { exitCode: 0, state };
    };
  }
  return handler;
}

async function fixture(options: { handler?: AgentTaskHandler; payload?: Record<string, unknown>; taskControl?: boolean } = {}) {
  root = await mkdtemp(path.join(tmpdir(), "worker-ax-snapshot-"));
  const home = path.join(root, "auth");
  await mkdir(home);
  await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }), { mode: 0o600 });
  const hostSnapshot = path.join(root, "host-snapshot");
  await mkdir(hostSnapshot);
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: home });
  if (options.taskControl) config.taskControl = { codexModel: "synthetic" } as never;
  const store = new InMemoryStore();
  // A lifecycle-copied empty container name must not count as a Docker container (ensureTaskAxSandbox).
  const task = await store.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" },
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: HEAD, containerId: "", payload: options.payload ?? {} });
  const sandboxes = new Map<string, AxTask>();
  const guest = { stopProcess: vi.fn(), writeFile: vi.fn(async () => undefined) };
  const controlled = { ensure: vi.fn(), prepare: vi.fn(), store: {} };
  const ax = { finishWorkspaceWriter: vi.fn(async () => undefined), guest, db: { $queryRaw: async () => [{ now: new Date() }] }, atespace: "ci-agent", image: "ci-agent-ax-runner:local", controlled,
    client: { ensureTask: vi.fn(async (sandbox: AxTask) => {
      if (!sandboxes.has(sandbox.metadata.name)) sandboxes.set(sandbox.metadata.name, { ...sandbox, status: { phase: "Suspended" } });
      return sandboxes.get(sandbox.metadata.name)!;
    }), resumeTask: vi.fn(async (metadata: { name: string }) => {
      const sandbox = sandboxes.get(metadata.name)!;
      sandbox.status = { phase: "Running" };
      return sandbox;
    }), waitForReady: vi.fn(async (metadata: unknown) => ({ metadata })) },
    workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main" }, timeoutMs: 1000 } as unknown as NonNullable<WorkerPreparationDependencies["ax"]>;
  remote.snapshot.mockImplementation(async (input: { log?: (message: string) => unknown }) => {
    // The host side may miss a non-head commit the sandbox has: it logs, as on Docker, and goes on.
    await input.log?.(`Review view snapshot: commits not available: ${START.slice(0, 8)}`);
    return { path: hostSnapshot, elapsedMs: 1, retain: () => () => undefined, release: vi.fn(async () => undefined) };
  });
  remote.prepare.mockImplementation(async (context: { taskId: string }) => {
    await store.updateTask(context.taskId, { workspacePath: SANDBOX, runnerExecution: { backend: "ax", revision: 1, phase: "exited", exitCode: 0,
      execution: { task: { name: "sandbox", atespace: "ci-agent" }, executionId: PREPARATION, requestHash: "d".repeat(64), requestPath: "/r", directory: "/d" },
      offsets: { stdout: 0, stderr: 0 } } } as never);
    return { workspacePath: SANDBOX, headSha: HEAD, executionId: PREPARATION };
  });
  remote.operate.mockResolvedValue({ kind: "installInputs", value: null });
  const preparation: WorkerPreparationDependencies = { ax };
  if (options.handler) {
    // A failure ends at the handler's fail (reportsToGitLab: false), which writes the task's terminal status: the test handler
    // fails exactly as the production review view handler does (view-agent-task.ts fail).
    const production = defaultTaskHandlers(store, config, preparation).registry.forTrigger("MR_REVIEW_VIEW") as AgentTaskHandler;
    options.handler.fail = (failedTask, input, runOwner, ports) => production.fail(failedTask, input, runOwner, ports);
  }
  preparation.taskHandlers = defaultTaskHandlers(store, config, preparation, options.handler ? { handlers: [options.handler] } : {});
  const docker = { executePrompt: vi.fn(), executePromptInContainer: vi.fn(), checkAuth: vi.fn(), ensurePersistentContainer: vi.fn() };
  const worker = await createEnforceWorker(store, config, docker as unknown as AgentRunner, undefined, preparation);
  return { worker, store, task, ax, guest, controlled, hostSnapshot, docker };
}

describe("the Worker's AX preparation of a read-only snapshot task (2.3-5c)", () => {
  it("prepares its own plain sandbox, the commits workspace and the host snapshot, and hands the handler both paths and the AX writer", async () => {
    const seen: Seen = {};
    const f = await fixture({ handler: viewHandler(seen), taskControl: true });
    await f.worker.processTask(f.task.id);

    // A plain sandbox, never the controlled launch, even with TASK_CONTROL on; the empty container name did not block it.
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
    expect(f.controlled.ensure).not.toHaveBeenCalled();
    // The host snapshot and the sandbox read the same commits: the task's head and the handler's snapshotShas.
    expect(remote.snapshot).toHaveBeenCalledOnce();
    expect(remote.snapshot.mock.calls[0]![0]).toMatchObject({ headSha: HEAD, requiredShas: [BASE, START] });
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(remote.prepare.mock.calls[0]![0]).toMatchObject({ stage: "prepare", expectedHeadSha: HEAD,
      source: { kind: "commits", ownerId: f.task.id, shas: [HEAD, BASE, START] } });
    // The server reads its host snapshot; the agent's workspace is the sandbox path.
    expect(seen.ctx?.workspacePath).toBe(f.hostSnapshot);
    expect(seen.ctx?.task.workspacePath).toBe(SANDBOX);
    // The handler's inputs went to the sandbox through the Guest and installInputs, not to the server's disk.
    expect(f.guest.writeFile).toHaveBeenCalledOnce();
    expect((f.guest.writeFile.mock.calls[0] as unknown[])[1]).toMatch(/^\/workspace\/\.ci-agent-runtime\/state\/\.ci-agent\/input-staging\/[a-f0-9]{32}\/context\.json$/);
    expect(remote.operate).toHaveBeenCalledOnce();
    expect(remote.operate.mock.calls[0]![1]).toMatchObject({ kind: "installInputs", workspacePath: SANDBOX, directory: ".ci-agent/review-view" });
    // A non-head commit missing on the host side only logged; the preparation went on.
    expect((await f.store.getLogs(f.task.id)).map((log) => log.message)).toContain(`Review view snapshot: commits not available: ${START.slice(0, 8)}`);
    expect(f.docker.executePrompt).not.toHaveBeenCalled();
  });

  it("runs the handler's rounds one at a time on AX", async () => {
    const seen: Seen = {};
    const f = await fixture({ handler: viewHandler(seen, { runAgent: true }) });
    await f.worker.processTask(f.task.id).catch(() => undefined);
    expect(seen.rounds?.maxParallelRounds).toBe(1);
  });

  it("hands the same AX writer to the run's later contexts, and refuses one before it exists: never the server's disk", async () => {
    const after = await fixture({ handler: viewHandler({}, { writeOnComplete: true }) });
    await after.worker.processTask(after.task.id);
    // complete's context writes through the AX writer too (Guest + installInputs), not into the sandbox path on this disk.
    expect(after.guest.writeFile).toHaveBeenCalledTimes(2);
    expect(remote.operate).toHaveBeenCalledTimes(2);
    remote.operate.mockClear();
    await rm(root, { recursive: true, force: true });

    const before = await fixture({ handler: viewHandler({}, { writeBeforePrepare: true }) });
    await before.worker.processTask(before.task.id);
    const failed = (await before.store.getTask(before.task.id))!;
    expect(failed.status).toBe("FAILED");
    expect(failed.errorMessage).toContain("An AX task has no agent input writer here; its inputs are never written to this server's disk");
    expect(before.guest.writeFile).not.toHaveBeenCalled();
    expect(remote.operate).not.toHaveBeenCalled();
  });

  it("refuses a snapshot task that names a controlled launch, before any sandbox", async () => {
    const f = await fixture({ handler: viewHandler({}), payload: { runnerControlledBackend: { version: 1 } } });
    await f.worker.processTask(f.task.id);
    const after = (await f.store.getTask(f.task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toContain("AX snapshot tasks never take the controlled launch");
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(f.controlled.ensure).not.toHaveBeenCalled();
    expect(remote.prepare).not.toHaveBeenCalled();
  });

  it("fails before any sandbox when the host snapshot cannot be prepared (no AX record, so never retained for recovery)", async () => {
    const f = await fixture({ handler: viewHandler({}) });
    remote.snapshot.mockRejectedValueOnce(new Error("host snapshot fixture failure"));
    await f.worker.processTask(f.task.id);
    const after = (await f.store.getTask(f.task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toContain("host snapshot fixture failure");
    expect((after.payload as Record<string, unknown>).runnerSandbox).toBeUndefined();
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(remote.prepare).not.toHaveBeenCalled();
    expect((await f.store.getLogs(f.task.id)).map((log) => log.message).some((message) => message.startsWith("AX execution retained for recovery"))).toBe(false);
  });

  it("fails before the host snapshot and any sandbox when the commits source is invalid", async () => {
    const f = await fixture({ handler: viewHandler({}, { snapshotShas: ["not-a-sha"] }) });
    await f.worker.processTask(f.task.id);
    const after = (await f.store.getTask(f.task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toContain("Invalid AX commits workspace source");
    expect(remote.snapshot).not.toHaveBeenCalled();
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(remote.prepare).not.toHaveBeenCalled();
  });

  it("takes this branch for the production review view handler, which supports AX since 2.3-8", async () => {
    const f = await fixture();
    await f.worker.processTask(f.task.id).catch(() => undefined);
    // Its own sandbox and the commits workspace (the payload names no view: no other commit), never the Docker runner.
    expect(remote.snapshot).toHaveBeenCalledOnce();
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(remote.prepare.mock.calls[0]![0]).toMatchObject({ source: { kind: "commits", ownerId: f.task.id, shas: [HEAD] } });
    expect(f.docker.executePrompt).not.toHaveBeenCalled();
    expect(f.docker.executePromptInContainer).not.toHaveBeenCalled();
  });
});
