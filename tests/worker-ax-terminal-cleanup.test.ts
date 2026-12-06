import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import type { CredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { expireAxOwnedTerminalClaim, listAxTerminalCleanupTaskIds } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { AX_SESSION_EXECUTION_PREFIX } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import * as workerModule from "../apps/server/src/worker.ts";
import type { WorkerAxRuntime } from "../apps/server/src/worker.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

/**
 * D-72 MR-1 through the production factory (createWorkerForQueue → createWorkerPreparationDependencies → Worker):
 * - R10c: a recovered automatic review this claim supersedes is cleaned at once on AX (claim expired on the database
 *   clock, the AX terminal cleanup run, the task's proxy tokens revoked); a Docker task, or a worker without AX, is not.
 * - R10b: reconcileAxTerminalCredentials also serves the AX background sweep (`periodic`), counting what it settled and
 *   writing no per-task log for an unconfirmed cleanup; Docker returns at once.
 *
 * Mocked: terminal cleanup operation (its own behaviour is tested in tests/ax-task-provider-cleanup.test.ts and the
 * reservation integration tests). The claim, the classification and the worker's cleanup call run for real.
 */
const h = { cleanup: vi.fn() };

afterEach(() => {
  h.cleanup.mockReset();
  vi.restoreAllMocks();
});

const PROJECT = { id: 1, pathWithNamespace: "test/ax", webUrl: "https://gitlab.example/test/ax", defaultBranch: "main" };
const UNCONFIRMED = "AX terminal credential cleanup remains unconfirmed; reservation retained";

function config(): AppConfig {
  return {
    port: 8787, publicBaseUrl: "http://localhost:8787", gitlabUrl: "https://gitlab.example", gitlabToken: "token",
    botUsername: "labmate", agentGitUserName: "bot", agentGitUserEmail: "bot@example.com", ignoredUsers: [],
    mrAutoFixEnabled: false, defaultAgent: "codex", runnerImage: "runner:latest", workspaceRoot: "/tmp/ci-agent", defaultBranch: "main",
  };
}

/**
 * A stand-in AX runtime: the database clock, the reservation table and (the !650 / !652 sandbox leak, docs/development/ax-runtime.md) the tasks whose
 * workspace stage never exited are all these paths read.
 */
function axRuntime(rows: Array<{ taskId: string }> = [], unfinished: Array<{ id: string }> = []) {
  const findMany = vi.fn(async () => rows);
  const taskFindMany = vi.fn(async () => unfinished);
  const tokenFindMany = vi.fn(async () => []);
  const db = { $queryRaw: async (query?: { strings?: readonly string[] }) =>
    query?.strings?.some((part) => part.includes("ProxyTaskToken")) ? tokenFindMany() : [{ now: new Date() }],
    axCredentialReservation: { findMany }, task: { findMany: taskFindMany } } as unknown as WorkerAxRuntime["db"];
  const runtime = { db, listTerminalCleanupTasks: () => listAxTerminalCleanupTaskIds(db), cleanupTerminalExecution: h.cleanup,
    guest: {}, timeoutMs: 1000, workspaceConfig: { gitlabToken: "fixture-token" } } as unknown as WorkerAxRuntime;
  return { runtime, findMany, taskFindMany, tokenFindMany };
}

function productionWorker(store: InMemoryStore, extra: Partial<Pick<workerModule.CreateWorkerForQueueInput, "ax" | "axRollout" | "credentialDelivery" | "queue">>) {
  const ax = extra.ax ?? extra.axRollout;
  if (ax) ax.expireOwnedTerminalClaim = (input) => expireAxOwnedTerminalClaim(ax.db, store, input);
  return workerModule.createWorkerForQueue({
    store, config: config(), runner: { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner,
    queue: { enqueue: async () => undefined, enqueueReportRetry: async () => undefined } as never,
    ...extra,
  });
}

/**
 * An AX execution on record, as a task past its workspace preparation has it (the terminal cleanup claims only such a
 * task): four checkpoints written under an earlier run's claim, which is then released, as a retained run leaves it.
 */
async function sealAxExecution(store: InMemoryStore, taskId: string) {
  await store.updateTask(taskId, { runOwner: "earlier-run", runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
  let revision = -1;
  for (const phase of ["prepared", "starting", "running", "exited"] as const) {
    await store.checkpointRunnerExecution({ taskId, runOwner: "earlier-run", expectedRevision: revision,
      checkpoint: { backend: "ax", revision: ++revision, phase, offsets: { stdout: 0, stderr: 0 },
        execution: { task: { name: "sandbox", atespace: "space" }, executionId: "workspace-prepare", requestHash: "a".repeat(64),
          requestPath: "/workspace/request.json", directory: "/workspace/execution" },
        ...(phase === "running" || phase === "exited" ? { processId: "prepare-pid" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) } });
  }
  await store.updateTask(taskId, { runOwner: undefined, runClaimUntil: undefined });
}

/**
 * A RUNNING automatic review whose earlier run released its claim (as a retained AX run's finalizeRun does), recorded at
 * generation 1 while the MR lifecycle is at generation 2: the next claim supersedes it in classifyRecoveredMergeRequestTask.
 * `ax`: an AX execution on record; `ax-sandbox-only`: only the sandbox route (nothing ran, nothing to clean).
 */
async function recoveredStaleReview(store: InMemoryStore, route: "ax" | "ax-sandbox-only" | "docker") {
  const task = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project: PROJECT,
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: "a".repeat(40),
    payload: route === "docker" ? {} : { runnerSandbox: { backend: "ax", name: "sandbox", atespace: "space" } } });
  await store.updateTask(task.id, { status: "RUNNING", generation: 1, runOwner: undefined, runClaimUntil: undefined });
  if (route === "ax") await sealAxExecution(store, task.id);
  await store.upsertMergeRequestLifecycle({ projectId: PROJECT.id, mergeRequestIid: 1, status: "OPEN", generation: 2, headSha: "b".repeat(40),
    containerId: "synthetic-lifecycle-container", workspacePath: "/tmp/ci-agent/lifecycle" });
  return task;
}

const delivery = () => ({ revoke: vi.fn(async () => 1) }) as unknown as CredentialDelivery & { revoke: ReturnType<typeof vi.fn> };

describe("a recovered AX review superseded at its claim (D-72 MR-1, R10c)", () => {
  it("expires the claim on the database clock, runs the AX terminal cleanup and revokes the task's tokens", async () => {
    const store = new InMemoryStore();
    const task = await recoveredStaleReview(store, "ax");
    const { runtime } = axRuntime();
    const credentialDelivery = delivery();
    let seen: { status?: string; claimExpired?: boolean } = {};
    h.cleanup.mockImplementation(async ({ taskId }: { taskId: string }) => {
      const current = (await store.getTask(taskId))!;
      // claimAxTerminalCleanup takes only an expired or released claim.
      seen = { status: current.status, claimExpired: !current.runClaimUntil || Date.parse(current.runClaimUntil) <= Date.now() };
      return "released";
    });

    await productionWorker(store, { ax: runtime, credentialDelivery }).processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("SUPERSEDED");
    expect(h.cleanup).toHaveBeenCalledOnce();
    expect(h.cleanup).toHaveBeenCalledWith(expect.objectContaining({ taskId: task.id }));
    expect(seen).toEqual({ status: "SUPERSEDED", claimExpired: true });
    // A retained AX run kept its proxy tokens for recovery (2.8 N4); this task will not recover.
    expect(credentialDelivery.revoke).toHaveBeenCalledWith({ taskId: task.id });
  });

  it("logs an unconfirmed cleanup and leaves the reservation to the AX background sweep", async () => {
    const store = new InMemoryStore();
    const task = await recoveredStaleReview(store, "ax");
    h.cleanup.mockRejectedValueOnce(new Error("synthetic stop receipt missing"));

    await productionWorker(store, { ax: axRuntime().runtime, credentialDelivery: delivery() }).processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("SUPERSEDED");
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain(UNCONFIRMED);
  });

  it("calls no cleanup for one with only its sandbox route (no AX execution), still revoking its tokens (D-72 MR-3)", async () => {
    const store = new InMemoryStore();
    const task = await recoveredStaleReview(store, "ax-sandbox-only");
    const credentialDelivery = delivery();

    await productionWorker(store, { ax: axRuntime().runtime, credentialDelivery }).processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("SUPERSEDED");
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(credentialDelivery.revoke).toHaveBeenCalledWith({ taskId: task.id });
    expect((await store.getLogs(task.id)).map((log) => log.message)).not.toContain(UNCONFIRMED);
  });

  it("leaves a Docker task alone on a worker that has AX loaded (the 2.9 rollout)", async () => {
    const store = new InMemoryStore();
    const task = await recoveredStaleReview(store, "docker");
    const credentialDelivery = delivery();

    await productionWorker(store, { axRollout: axRuntime().runtime, credentialDelivery }).processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("SUPERSEDED");
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(credentialDelivery.revoke).not.toHaveBeenCalled();
  });

  it("changes nothing on a Docker deployment (no AX handed to the factory)", async () => {
    const store = new InMemoryStore();
    const task = await recoveredStaleReview(store, "docker");
    const credentialDelivery = delivery();

    await productionWorker(store, { credentialDelivery }).processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("SUPERSEDED");
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(credentialDelivery.revoke).not.toHaveBeenCalled();
  });
});

describe("a recovered AX review superseded by a newer pending head", () => {
  /** Runs a recovered review superseded by a newer pending head; `sealed`: an AX execution on record. */
  async function supersededByPendingHead(sealed: boolean) {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project: PROJECT,
      mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: "a".repeat(40),
      payload: { runnerSandbox: { backend: "ax", name: "sandbox", atespace: "space" } } });
    await store.updateTask(task.id, { status: "RUNNING", generation: 1, runOwner: undefined, runClaimUntil: undefined });
    if (sealed) await sealAxExecution(store, task.id);
    const pending = await store.createTask({ trigger: "MR_UPDATED_REVIEW", agent: "codex", project: PROJECT,
      mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: "c".repeat(40), payload: {} });
    // Same generation, this task active on its own head, and a newer head pending behind it.
    await store.upsertMergeRequestLifecycle({ projectId: PROJECT.id, mergeRequestIid: 1, status: "OPEN", generation: 1, headSha: "a".repeat(40),
      activeTaskId: task.id, activeHeadSha: "a".repeat(40), pendingTaskId: pending.id, pendingHeadSha: "c".repeat(40),
      containerId: "synthetic-lifecycle-container", workspacePath: "/tmp/ci-agent/lifecycle" });
    const enqueue = vi.fn(async () => undefined);
    h.cleanup.mockResolvedValue("released");

    const credentialDelivery = delivery();
    await productionWorker(store, { ax: axRuntime().runtime, credentialDelivery,
      queue: { enqueue, enqueueReportRetry: async () => undefined } as never }).processTask(task.id);

    // finalizeMergeRequestReviewTask supersedes it in favour of the pending head (the FAILED it is given is not what lands).
    expect((await store.getTask(task.id))?.status).toBe("SUPERSEDED");
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain("Recovered process claim superseded by newer pending merge request head");
    expect(credentialDelivery.revoke).toHaveBeenCalledWith({ taskId: task.id });
    return { task, enqueue };
  }

  it("cleans it at once, before the pending head's review is enqueued", async () => {
    const { task, enqueue } = await supersededByPendingHead(true);
    expect(h.cleanup).toHaveBeenCalledOnce();
    expect(h.cleanup).toHaveBeenCalledWith(expect.objectContaining({ taskId: task.id }));
    // Its writer or credential must be free before the pending head's review can start.
    for (const order of enqueue.mock.invocationCallOrder) expect(h.cleanup.mock.invocationCallOrder[0]).toBeLessThan(order);
  });

  it("只有沙箱路由：不调清理、仍吊销令牌", async () => {
    // Only the sandbox route: nothing ran, nothing holds a reservation, so no cleanup is called (D-72 MR-3); the token
    // revocation is asserted inside the helper.
    await supersededByPendingHead(false);
    expect(h.cleanup).not.toHaveBeenCalled();
  });
});

describe("reconcileAxTerminalCredentials on the AX background sweep (D-72 MR-1, R10b)", () => {
  it("still cleans known candidates on startup when only the token retry lookup fails", async () => {
    const store = new InMemoryStore();
    const { runtime, tokenFindMany } = axRuntime([{ taskId: "writer" }], [{ id: "workspace" }]);
    tokenFindMany.mockRejectedValueOnce(new Error("synthetic statement timeout"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.cleanup.mockResolvedValue("released");

    await expect(productionWorker(store, { ax: runtime }).reconcileAxTerminalCredentials()).resolves.toMatchObject({ released: 2 });
    expect(h.cleanup.mock.calls.map(([input]) => input.taskId)).toEqual(["writer", "workspace"]);
    expect(warn).toHaveBeenCalledWith("AX terminal token retry lookup failed; continuing with existing cleanup candidates");
  });

  it("cleans cancelled, superseded and (MR-2) failed tasks past the grace period, logging an unconfirmed one once", async () => {
    const store = new InMemoryStore();
    const ended = async (status: "CANCELLED" | "FAILED" | "RUNNING", completedMsAgo?: number) => {
      const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: PROJECT, payload: {} });
      await store.updateTask(task.id, { status, ...(completedMsAgo !== undefined ? { completedAt: new Date(Date.now() - completedMsAgo).toISOString() } : {}) });
      return task.id;
    };
    const cancelled = await ended("CANCELLED", 5 * 60_000);
    const stuck = await ended("CANCELLED", 5 * 60_000);
    // D-72 MR-2: a failed task that still holds a reservation row is settled too.
    const failed = await ended("FAILED", 5 * 60_000);
    // An old leftover without an end time is cleaned as before.
    const noEndTime = await ended("CANCELLED");
    // Just ended: the run that ended it is still on its way to its own cleanup.
    const justCancelled = await ended("CANCELLED", 1_000);
    const justFailed = await ended("FAILED", 1_000);
    const running = await ended("RUNNING");
    const { runtime, findMany } = axRuntime([cancelled, stuck, failed, noEndTime, justCancelled, justFailed, running].map((taskId) => ({ taskId })));
    h.cleanup.mockImplementation(async ({ taskId }: { taskId: string }) => {
      if (taskId === stuck) throw new Error("synthetic stop receipt missing");
      return "released";
    });
    const addLog = vi.spyOn(store, "addLog");
    const worker = productionWorker(store, { axRollout: runtime });

    const first = await worker.reconcileAxTerminalCredentials({ periodic: true });

    expect(first).toEqual({ released: 3, unconfirmed: 1, newlyUnconfirmed: [stuck], errors: { [stuck]: "synthetic stop receipt missing" } });
    expect(findMany).toHaveBeenCalledOnce();
    expect(h.cleanup.mock.calls.map(([input]) => (input as { taskId: string }).taskId).sort()).toEqual([cancelled, stuck, failed, noEndTime].sort());
    expect(addLog).toHaveBeenCalledOnce();
    expect(addLog).toHaveBeenCalledWith(stuck, "system", "AX terminal cleanup remains unconfirmed; reservation retained and retried every 30 seconds: synthetic stop receipt missing");

    // The next sweep retries it without logging it again.
    const second = await worker.reconcileAxTerminalCredentials({ periodic: true });
    expect(second).toMatchObject({ unconfirmed: 1, newlyUnconfirmed: [], errors: {} });
    expect(addLog).toHaveBeenCalledOnce();
  });

  it("asks listAxTerminalCleanupTaskIds for the tasks (its SQL is tested against PostgreSQL)", async () => {
    const { runtime, findMany } = axRuntime([]);
    await productionWorker(new InMemoryStore(), { axRollout: runtime }).reconcileAxTerminalCredentials({ periodic: true });
    // The stand-in table does not evaluate the query; ax-credential-reservation.integration.test.ts runs the same function on PostgreSQL.
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { backend: "ax", attemptId: { not: "manual" }, NOT: { attemptId: { startsWith: AX_SESSION_EXECUTION_PREFIX } } }, distinct: ["taskId"] }));
  });

  it("also cleans a superseded task whose workspace stage never exited, which holds no reservation row (the !650 / !652 sandbox leak, docs/development/ax-runtime.md)", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: PROJECT, payload: {} });
    await store.updateTask(task.id, { status: "SUPERSEDED", completedAt: new Date(Date.now() - 5 * 60_000).toISOString() });
    const { runtime, taskFindMany } = axRuntime([], [{ id: task.id }]);
    h.cleanup.mockResolvedValue("released");

    expect(await productionWorker(store, { ax: runtime }).reconcileAxTerminalCredentials({ periodic: true }))
      .toEqual({ released: 1, unconfirmed: 0, newlyUnconfirmed: [], errors: {} });

    expect(h.cleanup).toHaveBeenCalledOnce();
    expect(h.cleanup).toHaveBeenCalledWith(expect.objectContaining({ taskId: task.id }));
    // Which tasks qualify is decided by the query (run on PostgreSQL in ax-credential-reservation.integration.test.ts).
    expect(taskFindMany).toHaveBeenCalledOnce();
  });

  it("still logs an unconfirmed cleanup at startup (no options), as before", async () => {
    const store = new InMemoryStore();
    h.cleanup.mockRejectedValueOnce(new Error("synthetic stop receipt missing"));
    const addLog = vi.spyOn(store, "addLog");

    await productionWorker(store, { ax: axRuntime([{ taskId: "task-stuck" }]).runtime }).reconcileAxTerminalCredentials();

    expect(addLog).toHaveBeenCalledWith("task-stuck", "system", "AX startup credential cleanup remains unconfirmed; reservation retained: synthetic stop receipt missing");
  });

  it("writes the failure redacted into the first log line and the result, not only that it is unconfirmed", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: PROJECT, payload: {} });
    await store.updateTask(task.id, { status: "SUPERSEDED", completedAt: new Date(Date.now() - 5 * 60_000).toISOString() });
    // A Guest error as grpc-js words it, here carrying the deployment's GitLab token (fixture-token) to be redacted.
    h.cleanup.mockRejectedValue(Object.assign(new Error("13 INTERNAL: guest refused fixture-token"), { code: 13 }));
    const addLog = vi.spyOn(store, "addLog");

    const settled = await productionWorker(store, { ax: axRuntime([], [{ id: task.id }]).runtime }).reconcileAxTerminalCredentials({ periodic: true });

    expect(settled.newlyUnconfirmed).toEqual([task.id]);
    expect(settled.errors[task.id]).toContain("13 INTERNAL: guest refused");
    expect(settled.errors[task.id]).not.toContain("fixture-token");
    const line = addLog.mock.calls.find(([id]) => id === task.id)![2];
    expect(line).toMatch(/^AX terminal cleanup remains unconfirmed; reservation retained and retried every 30 seconds: 13 INTERNAL: guest refused /);
    expect(line).not.toContain("fixture-token");
  });

  it("returns at once on a Docker deployment", async () => {
    expect(await productionWorker(new InMemoryStore(), {}).reconcileAxTerminalCredentials({ periodic: true })).toEqual({ released: 0, unconfirmed: 0, newlyUnconfirmed: [], errors: {} });
    expect(h.cleanup).not.toHaveBeenCalled();
  });
});
