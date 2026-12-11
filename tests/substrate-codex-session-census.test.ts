import { describe, expect, it, vi } from "vitest";
import { CodexSessionCensus, type CodexCensusRequest } from "../packages/runner/src/substrate/codex-session-census.ts";

const identifier = (tail: number) => `99999999-0000-4000-8000-${tail.toString().padStart(12, "0")}`;
const root = { threadId: identifier(1), sessionId: identifier(2) };
const child = identifier(3), grandchild = identifier(4), mainTurn = identifier(5), childTurn = identifier(6);
const signal = new AbortController().signal;
const thread = (id: string, parentThreadId: string | null, type = "idle", sessionId = root.sessionId) => ({
  thread: { id, parentThreadId, status: { type }, sessionId },
});
const nativeItem = (item: object, threadId = root.threadId) => ({ method: "item/started", params: { threadId, item } });

function fixture() {
  const threads = new Map([[root.threadId, thread(root.threadId, null)], [child, thread(child, root.threadId)],
    [grandchild, thread(grandchild, child)]]);
  let pages = [[root.threadId, child], [grandchild]];
  const request = vi.fn<CodexCensusRequest>(async (method, params) => {
    if (method === "thread/read") return threads.get(params.threadId!);
    const page = Number(params.cursor ?? 0);
    return { data: pages[page], nextCursor: page + 1 < pages.length ? String(page + 1) : null };
  });
  return { observer: new CodexSessionCensus(root, request), request, threads,
    setPages: (next: string[][]) => { pages = next; } };
}

describe("pinned Codex app-server session census", () => {
  it("reads all pages and follows descendants past their parent", async () => {
    const f = fixture();
    expect(await f.observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
    f.threads.set(grandchild, thread(grandchild, child, "active"));
    expect(await f.observer.snapshot(signal)).toEqual({ main: "idle", descendants: "active" });
    expect(f.request).toHaveBeenCalledWith("thread/loaded/list", { cursor: "1" }, signal);
    expect(f.request).toHaveBeenCalledWith("thread/read", { threadId: grandchild, includeTurns: false }, signal);
  });

  it("counts a newly queued child before it appears in loaded threads", async () => {
    const f = fixture();
    const queued = identifier(7);
    const item = { type: "collabAgentToolCall", senderThreadId: root.threadId, receiverThreadIds: [queued], status: "inProgress",
      agentsStates: { [queued]: { status: "pendingInit" } } };
    f.observer.nativeEvent(nativeItem(item));
    expect(await f.observer.snapshot(signal)).toEqual({ main: "idle", descendants: "active" });
    f.observer.nativeEvent(nativeItem({ type: "subAgentActivity", kind: "completed", agentThreadId: queued }));
    expect(await f.observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
  });

  it("resolves a grandchild guard from its own live active then idle evidence", async () => {
    const f = fixture();
    const active = { main: "idle", descendants: "active" };
    const idle = { main: "idle", descendants: "idle" };
    expect(await f.observer.snapshot(signal)).toEqual(idle);
    const item = { type: "collabAgentToolCall", senderThreadId: child, receiverThreadIds: [grandchild],
      status: "completed", agentsStates: { [grandchild]: { status: "running" } } };
    f.observer.nativeEvent(nativeItem(item, child));
    expect(await f.observer.snapshot(signal)).toEqual(active);

    f.threads.set(grandchild, thread(grandchild, child, "active"));
    expect(await f.observer.snapshot(signal)).toEqual(active);
    f.setPages([[root.threadId, child]]);
    expect(await f.observer.snapshot(signal)).toEqual(active);
    f.setPages([[root.threadId, child, grandchild]]);
    f.threads.set(grandchild, thread(grandchild, child, "notLoaded"));
    expect(await f.observer.snapshot(signal)).toEqual(active);

    f.threads.set(grandchild, thread(grandchild, child));
    expect(await f.observer.snapshot(signal)).toEqual(idle);
  });

  it("rejects earlier idle readback when the same child receives a new turn", async () => {
    const f = fixture();
    const active = { main: "idle", descendants: "active" };
    const interacted = nativeItem({ type: "subAgentActivity", kind: "interacted", agentThreadId: child });
    f.observer.nativeEvent(interacted);
    f.threads.set(child, thread(child, root.threadId, "active"));
    expect(await f.observer.snapshot(signal)).toEqual(active);
    f.threads.set(child, thread(child, root.threadId));
    const older = f.observer.snapshot(signal);
    f.observer.nativeEvent(interacted);
    expect(await older).toEqual({ main: "unknown", descendants: "unknown" });
    expect(await f.observer.snapshot(signal)).toEqual(active);

    f.threads.set(child, thread(child, root.threadId, "active"));
    expect(await f.observer.snapshot(signal)).toEqual(active);
    f.threads.set(child, thread(child, root.threadId));
    expect(await f.observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
  });

  it.each(["completed", "interrupted", "failed"] as const)("reports %s only for the active main turn", async status => {
    const f = fixture();
    f.observer.nativeEvent({ method: "turn/started", params: { threadId: root.threadId, turn: { id: mainTurn } } });
    const ended = (threadId: string, turnId: string) => ({ method: "turn/completed", params: { threadId, turn: { id: turnId, status } } });
    expect(f.observer.nativeEvent(ended(child, childTurn))).toBeUndefined();
    expect(f.observer.nativeEvent(ended(root.threadId, childTurn))).toBeUndefined();
    expect(await f.observer.snapshot(signal)).toEqual({ main: "active", descendants: "idle" });
    expect(f.observer.nativeEvent(ended(root.threadId, mainTurn))).toEqual({ threadId: root.threadId, turnId: mainTurn, status });
    expect(f.observer.nativeEvent(ended(root.threadId, mainTurn))).toBeUndefined();
    expect(await f.observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
  });

  it("keeps a queued main turn active before the app-server confirms it", async () => {
    const f = fixture();
    f.observer.nativeRequest({ id: 21, method: "turn/start", params: { threadId: root.threadId } });
    expect(await f.observer.snapshot(signal)).toEqual({ main: "active", descendants: "idle" });
    f.observer.nativeEvent({ id: 21, error: { code: -32600 } });
    expect(await f.observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
  });

  it("correlates a terminal event received before the start reply without replaying it", async () => {
    const f = fixture();
    f.observer.nativeRequest({ id: "main", method: "turn/start", params: { threadId: root.threadId } });
    const completed = { method: "turn/completed", params: { threadId: root.threadId, turn: { id: mainTurn, status: "completed" } } };
    expect(f.observer.nativeEvent(completed)).toBeUndefined();
    expect(f.observer.nativeEvent({ id: "main", result: { turn: { id: mainTurn } } }))
      .toEqual({ threadId: root.threadId, turnId: mainTurn, status: "completed" });
    expect(f.observer.nativeEvent(completed)).toBeUndefined();
    expect(await f.observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
  });

  it("returns unknown for missing parent links, foreign trees, and protocol changes during a snapshot", async () => {
    const f = fixture();
    f.setPages([[root.threadId, grandchild]]);
    expect(await f.observer.snapshot(signal)).toEqual({ main: "unknown", descendants: "unknown" });
    f.setPages([[root.threadId, child, grandchild]]);
    f.threads.set(child, thread(child, root.threadId, "idle", identifier(9)));
    expect(await f.observer.snapshot(signal)).toEqual({ main: "unknown", descendants: "unknown" });
    f.threads.set(child, thread(child, root.threadId));
    f.request.mockImplementationOnce(async () => {
      f.observer.nativeEvent({ method: "thread/status/changed", params: { threadId: child, status: { type: "active" } } });
      return { data: [root.threadId, child], nextCursor: null };
    });
    expect(await f.observer.snapshot(signal)).toEqual({ main: "unknown", descendants: "unknown" });
  });

  it("fails closed on malformed related child evidence and on observer disconnect", async () => {
    const f = fixture();
    f.observer.nativeEvent(nativeItem({ type: "subAgentActivity", kind: "started" }));
    expect(await f.observer.snapshot(signal)).toEqual({ main: "unknown", descendants: "unknown" });
    expect(f.request).not.toHaveBeenCalled();
    const disconnected = fixture();
    disconnected.observer.disconnect();
    expect(await disconnected.observer.snapshot(signal)).toEqual({ main: "unknown", descendants: "unknown" });
    expect(disconnected.request).not.toHaveBeenCalled();
  });
});
