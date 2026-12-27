import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { DEFAULT_RETENTION_CONFIG, loadConfig } from "../apps/server/src/config.ts";
import { PrismaTaskStore, toRetentionCandidate } from "../apps/server/src/prisma-store.ts";
import { applyStoredStateRetention } from "../apps/server/src/retention.ts";
import { hasAxRuntimeState, InMemoryStore, type RetentionSweepResult, type TaskStore } from "../apps/server/src/store.ts";

/**
 * Docker deployments never write an AX route (`runnerSandbox` / an `ax` runner
 * execution checkpoint) or a controlled-runtime marker, and never set the AX
 * retirement hook. Ordinary retention locks Tasks to coordinate with
 * createSession, without entering controlled retirement. No database is used.
 */

const cutoff = "2026-01-01T00:00:00.000Z";
const retention = {
  terminalTaskCompletedBefore: cutoff,
  closedLifecycleClosedBefore: cutoff,
  closedSessionExpiredBefore: cutoff,
  promptTextCreatedBefore: cutoff,
  maxLogsPerTask: 100,
};

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, status: "COMPLETED", createdAt: new Date("2025-01-01"), completedAt: new Date("2025-01-02"),
    reportStatus: "SENT", statusNoteId: null, statusNoteState: null, runOwner: null, runClaimUntil: null,
    runnerExecutionJson: null, payloadJson: { object_kind: "merge_request" }, ...overrides,
  };
}

function recordingPrisma(rows: Array<ReturnType<typeof row>>) {
  const calls: Array<{ name: string; args: any }> = [];
  const call = (name: string, result: (args: any) => unknown) => async (args: any) => {
    calls.push({ name, args });
    return result(args);
  };
  const deleted = (args: any) => ({ count: args?.where?.taskId?.in?.length ?? 0 });
  const prisma = {
    $queryRaw: async (query: { sql: string; values: string[] }) => {
      calls.push({ name: "$queryRaw", args: query.sql });
      return query.sql.includes("FOR UPDATE") ? query.values.map((id) => ({ id })) : [];
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(prisma),
    task: {
      findMany: call("task.findMany", (args) => args.where.id
        ? rows.filter((row) => args.where.id.in.includes(row.id))
        : rows.slice(args.skip, args.skip + args.take)),
      deleteMany: call("task.deleteMany", (args) => ({ count: args.where.id.in.length })),
    },
    agentLog: { deleteMany: call("agentLog.deleteMany", deleted) },
    agentSession: { findMany: call("agentSession.findMany", () => []), deleteMany: call("agentSession.deleteMany", deleted) },
    skillSnapshot: { deleteMany: call("skillSnapshot.deleteMany", deleted) },
    promptBlockSnapshot: { deleteMany: call("promptBlockSnapshot.deleteMany", deleted) },
    gitLabContextSnapshot: { deleteMany: call("gitLabContextSnapshot.deleteMany", deleted) },
    reviewView: { findMany: call("reviewView.findMany", () => []) },
    mergeRequestLifecycle: { findMany: call("mergeRequestLifecycle.findMany", () => []) },
  };
  return { calls, store: new PrismaTaskStore(prisma as never) };
}

/** Ids a per-task delete targeted; the prompt-expiry and log-compaction deletes filter by other columns. */
const deletedIds = (calls: Array<{ name: string; args: any }>, name: string): string[] =>
  calls.filter((entry) => entry.name === name)
    .flatMap((entry) => (name === "task.deleteMany" ? entry.args.where.id?.in : entry.args.where.taskId?.in) ?? []);

describe("terminal retention for rows without AX or controlled state", () => {
  it("locks ordinary tasks for session safety without entering controlled retirement", async () => {
    const { calls, store } = recordingPrisma([row("a"), row("b", { status: "FAILED" }), row("c", { payloadJson: {} })]);
    const result = await store.applyRetention(retention);

    expect(result.terminalTasksDeleted).toBe(3);
    for (const name of ["agentLog.deleteMany", "agentSession.deleteMany", "skillSnapshot.deleteMany",
      "promptBlockSnapshot.deleteMany", "gitLabContextSnapshot.deleteMany", "task.deleteMany"]) {
      expect(deletedIds(calls, name), name).toEqual(["a", "b", "c"]);
    }
    const raw = calls.filter((entry) => entry.name === "$queryRaw").map((entry) => String(entry.args));
    expect(raw.some((sql) => /TaskControl|AxCredentialReservation|AxSessionRuntime/.test(sql))).toBe(false);
    expect(raw.some((sql) => sql.includes("FOR UPDATE SKIP LOCKED"))).toBe(true);

    // Skip live Sessions and unretired AX runtimes before paging.
    const candidates = calls.find((entry) => entry.name === "task.findMany")!.args;
    expect(Object.keys(candidates.where).sort()).toEqual(["NOT", "OR", "completedAt", "session", "status"]);
    expect(candidates.where.session).toEqual({ isNot: { OR: [{ status: "OPEN" }, { axRuntime: { isNot: null } }] } });
    expect(candidates).toMatchObject({ skip: 0, take: 500, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, payloadJson: true, runnerExecutionJson: true } });
    // Review views are still asked about exactly the same candidates.
    expect(calls.find((entry) => entry.name === "reviewView.findMany")!.args.where.reviewTaskId.in).toEqual(["a", "b", "c"]);
  });

  it("keeps a row that still records an AX route and deletes the rest as before", async () => {
    const sandbox = { version: 1, backend: "ax", name: "ci-agent-x", atespace: "space", image: "runner@sha256:x" };
    const { calls, store } = recordingPrisma([
      row("ordinary"),
      row("ax-route", { payloadJson: { runnerSandbox: sandbox } }),
      row("ax-checkpoint", { runnerExecutionJson: { backend: "ax", revision: 1 } }),
    ]);
    expect((await store.applyRetention(retention)).terminalTasksDeleted).toBe(1);
    expect(deletedIds(calls, "task.deleteMany")).toEqual(["ordinary"]);
    expect(deletedIds(calls, "agentLog.deleteMany")).toEqual(["ordinary"]);
    expect(calls.find((entry) => entry.name === "reviewView.findMany")!.args.where.reviewTaskId.in).toEqual(["ordinary"]);
  });

  it("skips closed Sessions only when an AX runtime row still references them", async () => {
    const { calls, store } = recordingPrisma([]);
    await store.applyRetention(retention);
    const closed = calls.find((entry) => entry.name === "agentSession.findMany")!.args.where;
    expect(closed).toMatchObject({ status: "CLOSED", axRuntime: { is: null } });
  });

  it("recognizes an AX route only by an explicit ax backend", () => {
    expect(hasAxRuntimeState({ payload: undefined })).toBe(false);
    expect(hasAxRuntimeState({ payload: null, runnerExecution: null })).toBe(false);
    expect(hasAxRuntimeState({ payload: { object_kind: "note" } })).toBe(false);
    expect(hasAxRuntimeState({ payload: { runnerSandbox: { backend: "docker" } } })).toBe(false);
    expect(hasAxRuntimeState({ payload: {}, runnerExecution: { backend: "docker" } })).toBe(false);
    expect(hasAxRuntimeState({ payload: { runnerSandbox: { backend: "ax" } } })).toBe(true);
    expect(hasAxRuntimeState({ payload: {}, runnerExecution: { backend: "ax" } })).toBe(true);
  });

  it("applies the same guard in the in-memory store", async () => {
    const store = new InMemoryStore();
    const create = async (iid: number, payload: Record<string, unknown>) => {
      const task = await store.createTask({
        trigger: "ISSUE_ASSIGNED_PLAN",
        project: { id: 7, pathWithNamespace: "group/project", defaultBranch: "main" },
        issue: { iid, title: `Issue ${iid}`, state: "opened" },
        agent: "claude",
        payload,
      });
      await store.updateTask(task.id, { status: "COMPLETED", completedAt: "2025-01-02T00:00:00.000Z" });
      return task.id;
    };
    const ordinary = await create(1, { object_kind: "issue" });
    const routed = await create(2, { object_kind: "issue", runnerSandbox: { backend: "ax" } });
    expect((await store.applyRetention(retention)).terminalTasksDeleted).toBe(1);
    expect(await store.getTask(ordinary)).toBeUndefined();
    expect(await store.getTask(routed)).toBeDefined();
  });
});

describe("terminal retention candidate collection", () => {
  it("keeps only the id and the controlled flag of a collected row, never its payload", () => {
    const ordinary = toRetentionCandidate({ id: "a", payloadJson: { object_kind: "merge_request", big: "x".repeat(1000) }, runnerExecutionJson: null });
    expect(ordinary).toStrictEqual({ id: "a", controlled: false });
    expect(Object.keys(ordinary!).sort()).toEqual(["controlled", "id"]);
    expect(toRetentionCandidate({ id: "b", payloadJson: { runnerControlledRetirement: { remoteDeletion: "CONFIRMED" } }, runnerExecutionJson: null }))
      .toStrictEqual({ id: "b", controlled: true });
  });

  it("keeps unproven or orphaned control rows without blocking ordinary tasks in the next page", async () => {
    const held = Array.from({ length: 500 }, (_, i) => row(String(i), i % 2
      ? { payloadJson: { runnerControlledStop: {} } }
      : { taskControl: { taskId: String(i) } }));
    const { calls, store } = recordingPrisma([...held,
      row("docker", { runnerExecutionJson: { backend: "docker" } }),
      row("native", { runnerExecutionJson: { backend: "substrate" } }),
    ]);
    expect((await store.applyRetention(retention)).terminalTasksDeleted).toBe(2);
    expect(deletedIds(calls, "task.deleteMany")).toEqual(["docker", "native"]);
  });

  it("drops a row that still records an AX route", () => {
    expect(toRetentionCandidate({ id: "c", payloadJson: { runnerSandbox: { backend: "ax" } }, runnerExecutionJson: null })).toBeUndefined();
    expect(toRetentionCandidate({ id: "d", payloadJson: {}, runnerExecutionJson: { backend: "ax" } })).toBeUndefined();
  });
});

describe("stored-state retention AX retirement hook", () => {
  const empty: RetentionSweepResult = {
    terminalTasksDeleted: 0, closedLifecyclesDeleted: 0, logsDeleted: 0, sessionsDeleted: 0, skillSnapshotsDeleted: 0, promptBlocksDeleted: 0,
  };
  async function setup() {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-retention-ax-hook-"));
    const order: string[] = [];
    const store = {
      applyRetention: vi.fn(async () => { order.push("store"); return empty; }),
      listOpenMergeRequestLifecycles: vi.fn(async () => []),
      getMergeRequestLifecycle: vi.fn(async () => undefined),
    } as unknown as TaskStore;
    const config = loadConfig({ WORKSPACE_ROOT: root, BROWSER_ARTIFACT_ROOT: path.join(root, "browser-artifacts") });
    return { store, config, order };
  }

  it("runs exactly as before when no hook is supplied", async () => {
    const { store, config } = await setup();
    await applyStoredStateRetention({ store, config, now: new Date("2026-05-03T00:00:00.000Z") });
    expect(store.applyRetention).toHaveBeenCalledOnce();
  });

  it("retires remote sandboxes with the task TTL and delete budget before the store sweep", async () => {
    const { store, config, order } = await setup();
    const now = new Date("2026-05-03T00:00:00.000Z");
    const retireRemoteSandboxes = vi.fn(async () => { order.push("retire"); });
    await applyStoredStateRetention({ store, config, now, retireRemoteSandboxes });
    const settings = config.retention ?? DEFAULT_RETENTION_CONFIG;
    expect(retireRemoteSandboxes).toHaveBeenCalledWith({
      completedBefore: new Date(now.getTime() - settings.terminalTaskTtlDays * 24 * 60 * 60 * 1000),
      maxDeletes: settings.workspaceDeletesPerSweep, pauseMs: settings.workspaceDeletePauseMs,
    });
    expect(order).toEqual(["retire", "store"]);
  });
});
