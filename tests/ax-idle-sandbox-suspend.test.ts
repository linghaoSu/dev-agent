import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { retireTaskAxSandbox, suspendIdleAxTaskSandboxes } from "../apps/server/src/runtime/ax/task/retention.ts";
import { ensureTaskAxControlledBackend } from "../apps/server/src/runtime/ax/task/task-controlled-backend.ts";
import { taskFromRow } from "../apps/server/src/prisma-store.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";

function fixture(overrides: { phase?: string; reservations?: number; sessions?: number; liveClaim?: boolean } = {}) {
  const taskId = randomUUID();
  const ref = { name: `ci-agent-${createHash("sha256").update(taskId).digest("hex").slice(0, 40)}`, atespace: "synthetic" };
  const completedAt = new Date(Date.now() - 5 * 60_000), runClaimUntil = overrides.liveClaim ? new Date(Date.now() + 60_000) : new Date(Date.now() - 1_000);
  const row: any = { id: taskId, status: "FAILED", agent: "codex", trigger: "SLASH_FIX", dedupeKey: taskId,
    projectId: 1, projectPath: "synthetic/project", mergeRequestIid: 57, issueIid: null, sourceBranch: "feature", targetBranch: "main", sourceProjectId: null,
    generation: 1, headSha: "a".repeat(40), workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-57", triggerActorJson: { gitlabUserId: 7, username: "alice" },
    approvalActorJson: null, createdAt: new Date(Date.now() - 10 * 60_000), completedAt, runOwner: "synthetic-worker", runClaimUntil,
    runnerExecutionJson: { backend: "ax", revision: 3, phase: "exited", exitCode: 1, processId: "synthetic-process", offsets: { stdout: 0, stderr: 0 },
      execution: { task: ref, executionId: "agent-synthetic", requestHash: "b".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" } },
    payloadJson: { runnerSandbox: { version: 1, backend: "ax", ...ref, image: `runner@sha256:${"c".repeat(64)}` } } };
  const bag = { row, reservations: overrides.reservations ?? 0, sessions: overrides.sessions ?? 0 };
  const tx: any = {
    // databaseClock() reads PostgreSQL's clock_timestamp(); the row lock returns this Task.
    $queryRaw: async (query: { sql: string }) => query.sql.includes("clock_timestamp()") ? [{ now: new Date() }]
      : query.sql.includes('FROM "Task"') ? [{ id: taskId }] : [],
    task: { findUnique: async () => structuredClone(bag.row),
      update: async ({ data }: any) => { Object.assign(bag.row, structuredClone(data)); return structuredClone(bag.row); },
      updateMany: async ({ where, data }: any) => {
        if (where.id !== bag.row.id || where.runOwner !== bag.row.runOwner) return { count: 0 };
        Object.assign(bag.row, structuredClone(data)); return { count: 1 };
      },
      findMany: async () => [{ id: taskId, status: bag.row.status, privateReviewQuestion: bag.row.privateReviewQuestion }] },
    axCredentialReservation: { count: async () => bag.reservations },
    agentSession: { count: async () => bag.sessions }, axSessionRuntime: { count: async () => 0 },
  };
  const db: any = { ...tx, $transaction: async (fn: any) => { const snapshot = structuredClone(bag.row);
    try { return await fn(tx); } catch (error) { bag.row = snapshot; throw error; } } };
  let phase = overrides.phase ?? "Running";
  const client = { getTask: vi.fn(async () => phase === "absent" ? undefined : { status: { phase } } as any),
    suspendTask: vi.fn(async () => { phase = "Suspended"; return { status: { phase } } as any; }),
    deleteTask: vi.fn(async () => { phase = "absent"; }) };
  // A route-only Task (no execution) ended less than this long ago is read again on every sweep (AX_TIMEOUT_MS in production).
  const window = { completedBefore: new Date(Date.now() - 60_000), routeOnlySettledBefore: new Date(Date.now() - 30 * 60_000), max: 10, suspendTimeoutMs: 300_000 };
  return { bag, db, client, ref, window, setPhase: (value: string) => { phase = value; } };
}

describe("AX idle Task sandbox suspend", () => {
  it("retires a completed private question without taking a workspace snapshot", async () => {
    const f = fixture();
    f.bag.row.status = "COMPLETED";
    f.bag.row.privateReviewQuestion = true;
    f.bag.row.runnerExecutionJson.exitCode = 0;

    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled: new Set() })).toBe(0);

    expect(f.client.deleteTask).toHaveBeenCalledWith(f.ref);
    expect(f.client.suspendTask).not.toHaveBeenCalled();
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerSandbox");
  });

  it("suspends a finished Task's running sandbox, restores its claim exactly and reads it only once", async () => {
    const f = fixture(), settled = new Set<string>();
    const before = { runOwner: f.bag.row.runOwner, runClaimUntil: f.bag.row.runClaimUntil };
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled })).toBe(1);
    // The snapshot upload runs inside SuspendTask: it gets the long deadline, never the 10s default.
    expect(f.client.suspendTask).toHaveBeenCalledWith(f.ref, { timeoutMs: 300_000 });
    expect({ runOwner: f.bag.row.runOwner, runClaimUntil: f.bag.row.runClaimUntil }).toEqual(before);
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled })).toBe(0);
    expect(f.client.getTask).toHaveBeenCalledOnce();
  });

  it("leaves the suspended sandbox to the existing terminal TTL retirement", async () => {
    const f = fixture();
    await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled: new Set() });
    expect(await retireTaskAxSandbox(f.db, f.client, f.bag.row.id, new Date())).toBe(true);
    expect(f.client.deleteTask).toHaveBeenCalledWith(f.ref);
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerSandbox");
  });

  it.each([
    ["a credential reservation", { reservations: 1 }],
    ["an open session", { sessions: 1 }],
    ["a live run claim", { liveClaim: true }],
  ] as const)("does not touch a sandbox that still has %s", async (_name, overrides) => {
    const f = fixture(overrides);
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled: new Set() })).toBe(0);
    expect(f.client.getTask).not.toHaveBeenCalled(); expect(f.client.suspendTask).not.toHaveBeenCalled();
  });

  it("settles a sandbox that is not Running without a suspend call", async () => {
    for (const phase of ["Suspended", "absent", "Suspending", "Pending"]) {
      const f = fixture({ phase }), settled = new Set<string>();
      expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled })).toBe(0);
      expect(f.client.suspendTask).not.toHaveBeenCalled(); expect(settled.has(f.bag.row.id)).toBe(true);
    }
  });

  it("reports an unconfirmed suspend, restores the claim and retries on the next sweep", async () => {
    const f = fixture(), settled = new Set<string>(), errors: unknown[] = [];
    const owner = f.bag.row.runOwner;
    f.client.suspendTask.mockResolvedValueOnce({ status: { phase: "Running" } });
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled, onError: error => errors.push(error) })).toBe(0);
    expect(String(errors[0])).toContain("unconfirmed"); expect(f.bag.row.runOwner).toBe(owner); expect(settled.size).toBe(0);
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled })).toBe(1);
  });
});

/**
 * A Task that ended with only its sandbox route (superseded, cancelled or failed at the retention limit after its sandbox
 * was bound and before any execution): before, the claim refused it, so its sandbox stayed Running and held an AX worker
 * until someone suspended it by hand (the A case of the !650 / !652 sandbox leak, docs/development/ax-runtime.md).
 */
describe("AX idle suspend and retirement of a route-only Task", () => {
  const routeOnly = (patch: (row: any) => void = () => undefined) => {
    const f = fixture();
    f.bag.row.status = "SUPERSEDED"; f.bag.row.runnerExecutionJson = null; f.bag.row.runOwner = null; f.bag.row.runClaimUntil = null;
    patch(f.bag.row);
    return f;
  };

  it("retires an AX task that failed before launching, even inside the late-resume window", async () => {
    const f = routeOnly(row => { row.status = "FAILED"; row.workspacePath = null; });
    f.setPhase("Failed");

    await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled: new Set() });

    expect(f.client.deleteTask).toHaveBeenCalledOnce();
    expect(f.client.deleteTask).toHaveBeenCalledWith(f.ref);
    expect(f.client.suspendTask).not.toHaveBeenCalled();
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerSandbox");
  });

  it.each(["same launch", "different image", "different resources", "late running"])("checks the controlled launch before retirement after startup failure (%s)", async configuration => {
    const f = routeOnly(row => {
      row.status = "RUNNING";
      row.runOwner = "startup-owner";
      row.runClaimUntil = new Date(Date.now() + 60_000);
      row.workspacePath = null;
      row.payloadJson = {};
    });
    let sandbox: AxTask | undefined;
    const getTask = vi.fn(async () => sandbox);
    const deleteTask = vi.fn(async () => { sandbox = undefined; });
    const store = {
      getTask: async () => taskFromRow(f.bag.row),
      updateTaskIfStatusAndRunOwner: vi.fn(async (_id, status, owner, update) => {
        if (f.bag.row.status !== status || f.bag.row.runOwner !== owner) return undefined;
        f.bag.row.payloadJson = structuredClone(update.payload);
        return taskFromRow(f.bag.row);
      }),
    };
    const client = {
      getTask,
      deleteTask,
      suspendTask: vi.fn(async () => {
        sandbox = { ...sandbox!, status: { phase: "Suspended" } };
        return sandbox;
      }),
      ensureTask: vi.fn(async (launch: AxTask) => {
        sandbox = { ...launch, status: { phase: "Suspended" } };
        return sandbox;
      }),
      resumeTask: vi.fn(async () => {
        sandbox = { ...sandbox!, status: { phase: "Failed" } };
        throw new Error("synthetic AX startup failure");
      }),
      waitForReady: vi.fn(),
    };
    await expect(ensureTaskAxControlledBackend({
      store, db: f.db, client, taskId: f.bag.row.id, runOwner: f.bag.row.runOwner,
      atespace: f.ref.atespace, image: `runner@sha256:${"c".repeat(64)}`, timeoutMs: 1_000,
      resources: { requests: { cpu: "1" }, limits: { memory: "512Mi" } },
      substrate: { getActor: vi.fn(), getActorTemplate: vi.fn() },
      guest: { readFile: vi.fn() },
    })).rejects.toThrow("synthetic AX startup failure");
    expect(f.bag.row.payloadJson.runnerControlledBackend.state).toBe("create-intent");
    expect(f.bag.row.runnerExecutionJson).toBeNull();
    f.bag.row.status = "FAILED";
    f.bag.row.runClaimUntil = null;
    if (configuration === "different image") sandbox!.spec.image = `replacement@sha256:${"d".repeat(64)}`;
    if (configuration === "different resources") sandbox!.spec.resources = { requests: { cpu: "2" }, limits: { memory: "512Mi" } };
    if (configuration === "late running") sandbox!.status = { phase: "Running" };

    await suspendIdleAxTaskSandboxes(f.db, client, { ...f.window, settled: new Set() });

    if (configuration === "late running") {
      expect(client.suspendTask).toHaveBeenCalledWith(f.ref, { timeoutMs: f.window.suspendTimeoutMs });
      expect(deleteTask).not.toHaveBeenCalled();
      expect(await retireTaskAxSandbox(f.db, client, f.bag.row.id, f.window.completedBefore)).toBe(true);
    } else if (configuration !== "same launch") {
      expect(deleteTask).not.toHaveBeenCalled();
      expect(f.bag.row.payloadJson).toHaveProperty("runnerControlledBackend");
      return;
    }
    expect(deleteTask).toHaveBeenCalledOnce();
    expect(deleteTask).toHaveBeenCalledWith(f.ref);
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerSandbox");
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerControlledBackend");
  });

  it.each(["Terminating", "absent"])("finishes prelaunch retirement when a retry observes %s", async phase => {
    const f = routeOnly(row => { row.status = "FAILED"; row.workspacePath = null; });
    const settled = new Set<string>();
    const errors: unknown[] = [];
    const sweep = () => suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled, onError: error => errors.push(error) });
    f.setPhase("Failed");
    f.client.deleteTask.mockImplementationOnce(async () => { f.setPhase("Terminating"); });

    await sweep();
    expect(String(errors[0])).toContain("deletion remains unconfirmed");
    expect(f.bag.row.payloadJson).toHaveProperty("runnerSandbox");
    expect(settled.size).toBe(0);

    f.bag.row.runClaimUntil = new Date(Date.now() - 1_000);
    f.setPhase(phase);
    await sweep();
    expect(f.client.deleteTask).toHaveBeenCalledTimes(2);
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerSandbox");
  });

  it("keeps a failed sandbox with a prepared workspace for normal retention", async () => {
    const f = routeOnly(row => { row.status = "FAILED"; });
    f.setPhase("Failed");

    await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled: new Set() });

    expect(f.client.deleteTask).not.toHaveBeenCalled();
    expect(f.bag.row.payloadJson).toHaveProperty("runnerSandbox");
  });

  it("suspends its Running sandbox and, inside the late-resume window, reads it again on the next sweep", async () => {
    const f = routeOnly(), settled = new Set<string>();
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled })).toBe(1);
    expect(f.client.suspendTask).toHaveBeenCalledWith(f.ref, { timeoutMs: 300_000 });
    expect(settled.size).toBe(0);
    // A ResumeTask its run sent before it was stopped completes on AX afterwards: the next sweep suspends it again.
    f.setPhase("Running");
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled })).toBe(1);
    expect(f.client.suspendTask).toHaveBeenCalledTimes(2);
    expect({ runOwner: f.bag.row.runOwner, runClaimUntil: f.bag.row.runClaimUntil }).toEqual({ runOwner: null, runClaimUntil: null });
  });

  it("does not count a re-read that finds the sandbox not Running against the sweep's limit", async () => {
    const f = routeOnly(), settled = new Set<string>();
    f.setPhase("Suspended");
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, max: 1, settled })).toBe(0);
    expect(f.client.getTask).toHaveBeenCalledOnce();
    expect(settled.size).toBe(0);
  });

  it("settles it once it ended longer ago than the late-resume window", async () => {
    const f = routeOnly(row => { row.completedAt = new Date(Date.now() - 60 * 60_000); }), settled = new Set<string>();
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled })).toBe(1);
    expect(settled.has(f.bag.row.id)).toBe(true);
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled })).toBe(0);
    expect(f.client.getTask).toHaveBeenCalledOnce();
  });

  it("is retired at the terminal TTL: the sandbox is deleted and the route removed, so the row can expire", async () => {
    const f = routeOnly();
    expect(await retireTaskAxSandbox(f.db, f.client, f.bag.row.id, new Date())).toBe(true);
    expect(f.client.deleteTask).toHaveBeenCalledWith(f.ref);
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerSandbox");
  });

  it.each([
    ["a controlled-runtime marker", { runnerControlledBackend: { version: 1 } }],
    ["a controlled backend stop marker", { runnerControlledBackendStop: {} }],
  ] as const)("still leaves a route-only Task with %s alone", async (_name, marker) => {
    const f = routeOnly(row => { Object.assign(row.payloadJson, marker); });
    expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled: new Set() })).toBe(0);
    expect(await retireTaskAxSandbox(f.db, f.client, f.bag.row.id, new Date())).toBe(false);
    expect(f.client.getTask).not.toHaveBeenCalled(); expect(f.client.deleteTask).not.toHaveBeenCalled();
  });

  it.each([["a credential reservation", { reservations: 1 }], ["an open session", { sessions: 1 }]] as const)(
    "still leaves a route-only Task with %s alone", async (_name, overrides) => {
      const f = fixture(overrides);
      f.bag.row.status = "SUPERSEDED"; f.bag.row.runnerExecutionJson = null; f.bag.row.runClaimUntil = null;
      expect(await suspendIdleAxTaskSandboxes(f.db, f.client, { ...f.window, settled: new Set() })).toBe(0);
      expect(f.client.getTask).not.toHaveBeenCalled();
    });
});
