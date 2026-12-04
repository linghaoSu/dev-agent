import { describe, expect, it, vi } from "vitest";
import { InMemoryStore, normalizeLogPageInput } from "../apps/server/src/store.ts";
import { PrismaTaskStore, type PrismaAgentLogRow, type PrismaTaskStoreClient } from "../apps/server/src/prisma-store.ts";

async function seedTask(store: InMemoryStore, iid: number) {
  return store.createTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: { iid, sourceBranch: "feature", targetBranch: "main" },
    agent: "codex", payload: { object_kind: "merge_request" },
  });
}

describe("task log sequence pages", () => {
  it("resumes without duplicate rows while another task consumes global sequences", async () => {
    const store = new InMemoryStore();
    const a = await seedTask(store, 1), b = await seedTask(store, 2);
    const first = await store.addLog(a.id, "stdout", "one");
    await store.addLog(b.id, "stdout", "other task");
    const second = await store.addLog(a.id, "system", "two");
    const page = await store.getLogPage(a.id, { limit: 1 });
    expect(page).toMatchObject({ logs: [{ id: first.id, sequence: "1" }], cursor: "1", hasMore: true });
    const resumed = await store.getLogPage(a.id, { after: page.cursor, limit: 1 });
    expect(resumed).toMatchObject({ logs: [{ id: second.id, sequence: "3" }], cursor: "3", hasMore: false });
    expect(resumed).not.toHaveProperty("historyGap");
    expect(await store.getLogPage(a.id, { after: resumed.cursor })).toEqual({ logs: [], cursor: "3", hasMore: false });
    expect(first).not.toHaveProperty("sequence");
    expect((await store.getLogs(a.id))[0]).not.toHaveProperty("sequence");
  });

  it("keeps sequence cursors after retention and never renumbers surviving rows", async () => {
    const store = new InMemoryStore();
    const task = await seedTask(store, 1);
    await store.addLog(task.id, "stdout", "removed");
    await store.addLog(task.id, "stdout", "retained");
    await store.applyRetention({
      terminalTaskCompletedBefore: "2000-01-01T00:00:00Z",
      closedLifecycleClosedBefore: "2000-01-01T00:00:00Z",
      closedSessionExpiredBefore: "2000-01-01T00:00:00Z",
      promptTextCreatedBefore: "2000-01-01T00:00:00Z", maxLogsPerTask: 1,
    });
    const page = await store.getLogPage(task.id, { after: "1" });
    expect(page.logs.map((log) => [log.message, log.sequence])).toEqual([["retained", "2"]]);
    expect(page).not.toHaveProperty("historyGap");
  });

  it("uses exact bigint cursor filters and strings beyond JavaScript's safe integer range", async () => {
    const sequence = 9_007_199_254_740_993n;
    const row = { id: "log-id", taskId: "task-id", stream: "stdout", message: "message", timestamp: new Date(0), sequence } as PrismaAgentLogRow;
    const findMany = vi.fn(async () => [row, { ...row, id: "next", sequence: sequence + 1n }]);
    const store = new PrismaTaskStore({ agentLog: { findMany } } as unknown as PrismaTaskStoreClient);
    const page = await store.getLogPage("task-id", { after: "9007199254740992", limit: 1 });
    expect(findMany).toHaveBeenCalledWith({
      where: { taskId: "task-id", sequence: { gt: 9_007_199_254_740_992n } },
      orderBy: [{ sequence: "asc" }], take: 2,
    });
    expect(page).toMatchObject({ logs: [{ id: "log-id", sequence: "9007199254740993" }], cursor: "9007199254740993", hasMore: true });
    expect(() => JSON.stringify(page)).not.toThrow();
  });

  it("keeps the requested cursor when the durable page is empty", async () => {
    const findMany = vi.fn(async (_args: unknown) => []);
    const store = new PrismaTaskStore({ agentLog: { findMany } } as unknown as PrismaTaskStoreClient);
    expect(await store.getLogPage("task-id", { after: "9223372036854775807", limit: 200 }))
      .toEqual({ logs: [], cursor: "9223372036854775807", hasMore: false });
    expect(findMany.mock.calls[0]![0]).toMatchObject({ take: 201 });
  });

  it.each(["-1", "+1", "01", "1.0", "1e2", " 1", "9223372036854775808", "9".repeat(100)])("rejects invalid cursor %s", (after) => {
    expect(() => normalizeLogPageInput({ after })).toThrow("after must");
  });

  it.each([0, 201, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects unbounded limit %s", (limit) => {
    expect(() => normalizeLogPageInput({ limit })).toThrow("limit must");
  });
});
