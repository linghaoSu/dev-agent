import { describe, expect, it } from "vitest";
import { CodexSessionObserver } from "../packages/runner/src/substrate/codex-session-observer.ts";

const root = "00000000-0000-0000-0000-000000000001";
const session = "00000000-0000-0000-0000-000000000002";
const workspace = "/workspace";
const unknown = { main: "unknown", descendants: "unknown" };
const thread = { id: root, sessionId: session, parentThreadId: null, cwd: workspace, status: { type: "idle" } };

describe("the private Codex session observer", () => {
  it("counts the folder prompt only after initialization and a verified empty live roster", async () => {
    let page: unknown = { data: [], nextCursor: null };
    const observer = new CodexSessionObserver(workspace, async line => {
      const { id, method } = JSON.parse(line);
      expect(method).toBe("thread/loaded/list");
      observer.nativeFrame(page ? { id, result: page } : { id, error: { code: -1 } });
    });
    const signal = new AbortController().signal;
    expect(await observer.snapshot(signal)).toEqual(unknown);
    observer.tuiFrame({ method: "initialized" });
    expect(await observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
    expect(observer.ownedRootThreadId()).toBeUndefined();
    for (page of [null, {}, { data: [] }, { data: [], nextCursor: "more" }, { data: [root], nextCursor: null }]) {
      expect(await observer.snapshot(signal)).toEqual(unknown);
    }
    observer.disconnect();
    page = { data: [], nextCursor: null };
    expect(await observer.snapshot(signal)).toEqual(unknown);
  });

  it.each(["thread/start", "thread/fork", "thread/resume", "turn/start", "command/exec"])(
    "rejects preflight observations across a concurrent %s, even after a failed response", async method => {
      const observer = new CodexSessionObserver(workspace, async line => {
        observer.nativeFrame({ id: JSON.parse(line).id, result: { data: [], nextCursor: null } });
      });
      const signal = new AbortController().signal;
      observer.tuiFrame({ method: "initialized" });
      const pending = observer.snapshot(signal);
      observer.tuiFrame({ id: 2, method, params: { cwd: workspace, threadId: root } });
      observer.nativeFrame({ id: 2, error: { code: -1 } });
      expect(await pending).toEqual(unknown);
      expect(await observer.snapshot(signal)).toEqual(unknown);
    });

  it("binds the reported root from the native response to the TUI request and consumes private census replies", async () => {
    const calls: string[] = [];
    const observer = new CodexSessionObserver(workspace, async line => {
      const { id, method } = JSON.parse(line);
      calls.push(method);
      expect(observer.nativeFrame({
        id, result: method === "thread/loaded/list" ? { data: [root], nextCursor: null } : { thread },
      })).toBe(false);
    });
    const signal = new AbortController().signal;
    expect(observer.nativeFrame({ id: 1, result: { thread } })).toBe(true);
    expect(await observer.snapshot(signal)).toEqual(unknown);
    expect(observer.ownedRootThreadId()).toBeUndefined();
    expect(observer.tuiFrame({ id: 1, method: "thread/start", params: { cwd: workspace } })).toBe(true);
    observer.nativeFrame({ id: 1, result: { thread } });
    expect(await observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
    expect(calls).toEqual(["thread/loaded/list", "thread/read"]);
    expect(observer.ownedRootThreadId()).toBe(root);
    observer.tuiFrame({ id: 2, method: "thread/resume", params: { threadId: root } });
    observer.nativeFrame({ id: 2, result: { thread: { ...thread, parentThreadId: session } } });
    expect(observer.ownedRootThreadId()).toBeUndefined();
  });

  it("keeps the owned root and rechecks the roster when the TUI attaches to and detaches a child", async () => {
    const child = "00000000-0000-0000-0000-000000000003";
    const main = { ...thread, status: { type: "active" } };
    const descendant = { ...main, id: child, parentThreadId: root };
    const active = { main: "active", descendants: "active" };
    const signal = new AbortController().signal;
    const observer = new CodexSessionObserver(workspace, async line => {
      const { id, method, params } = JSON.parse(line);
      observer.nativeFrame({ id, result: method === "thread/loaded/list" ? { data: [root, child], nextCursor: null }
        : { thread: params.threadId === child ? descendant : main } });
    });
    observer.tuiFrame({ id: 1, method: "thread/start", params: { cwd: workspace } });
    observer.nativeFrame({ id: 1, result: { thread: main } });
    expect(await observer.snapshot(signal)).toEqual(active);

    observer.tuiFrame({ id: 2, method: "thread/resume", params: { threadId: child } });
    observer.nativeFrame({ id: 2, result: { thread: descendant } });
    const beforeDetach = observer.snapshot(signal);
    observer.tuiFrame({ id: 3, method: "thread/unsubscribe", params: { threadId: child } });
    expect(await beforeDetach).toEqual(unknown);
    expect(observer.ownedRootThreadId()).toBe(root);
    expect(await observer.snapshot(signal)).toEqual(active);

    observer.tuiFrame({ id: 4, method: "thread/unsubscribe", params: { threadId: root } });
    expect(await observer.snapshot(signal)).toEqual(unknown);
    observer.tuiFrame({ id: 5, method: "thread/resume", params: { threadId: root } });
    observer.nativeFrame({ id: 5, result: { thread: main } });
    expect(await observer.snapshot(signal)).toEqual(active);
  });

  it("keeps the real root and live child when Codex starts a hidden title thread", async () => {
    const child = "00000000-0000-0000-0000-000000000003";
    const title = "00000000-0000-0000-0000-000000000004";
    const titleThread = { ...thread, id: title, sessionId: title, status: { type: "active" } };
    const childThread = { ...thread, id: child, parentThreadId: root, status: { type: "active" } };
    const threads = new Map<string, typeof thread | typeof childThread>([[root, thread], [child, childThread]]);
    const controller = new AbortController();
    const observer = new CodexSessionObserver(workspace, async line => {
      const { id, method, params } = JSON.parse(line);
      observer.nativeFrame({ id, result: method === "thread/loaded/list" ? { data: [...threads.keys()], nextCursor: null }
        : { thread: threads.get(params.threadId) } });
    });
    const live = { main: "idle", descendants: "active" };
    observer.tuiFrame({ id: 1, method: "thread/start", params: { cwd: workspace } });
    observer.nativeFrame({ id: 1, result: { thread } });
    expect(await observer.snapshot(controller.signal)).toEqual(live);
    const stale = observer.snapshot(controller.signal);
    observer.tuiFrame({ id: 2, method: "thread/start", params: { cwd: workspace, ephemeral: true,
      threadSource: { feature: "thread_title" } } });
    expect(await stale).toEqual(unknown);
    expect(await observer.snapshot(controller.signal)).toEqual(unknown);
    expect(observer.ownedRootThreadId()).toBe(root);

    threads.set(title, titleThread);
    observer.nativeFrame({ id: 2, result: { thread: titleThread } });
    expect(await observer.snapshot(controller.signal)).toEqual(unknown);
    observer.tuiFrame({ id: 3, method: "thread/unsubscribe", params: { threadId: title } });
    expect(await observer.snapshot(controller.signal)).toEqual(unknown);
    threads.delete(title);
    observer.nativeFrame({ id: 3, result: { status: "unsubscribed" } });
    expect(observer.ownedRootThreadId()).toBe(root);
    expect(await observer.snapshot(controller.signal)).toEqual(live);
  });

  it("drops in-flight census results after disconnect and shields late replies from the TUI", async () => {
    let sentId!: (id: string) => void;
    const sent = new Promise<string>(resolve => { sentId = resolve; });
    const observer = new CodexSessionObserver(workspace, async line => sentId(JSON.parse(line).id));
    observer.tuiFrame({ id: 1, method: "thread/resume", params: { threadId: root } });
    observer.nativeFrame({ id: 1, result: { thread } });
    const result = observer.snapshot(new AbortController().signal);
    const id = await sent;
    observer.disconnect();
    expect(observer.ownedRootThreadId()).toBeUndefined();
    expect(observer.nativeFrame({ id, result: { data: [root], nextCursor: null } })).toBe(false);
    expect(await result).toEqual(unknown);
  });
});

describe("explicit selection of the latest completed Session turn", () => {
  const turnId = "00000000-0000-0000-0000-000000000013";
  const other = "00000000-0000-0000-0000-000000000014";
  const turn = { id: turnId, status: "completed", items: [
    { id: "u", type: "userMessage", content: [{ type: "text", text: "selected input" }] },
    { type: "commandExecution", output: "hidden output" },
    { type: "reasoning", summary: ["hidden reasoning"] },
    { type: "agentMessage", phase: "commentary", text: "hidden commentary" },
    { id: "a", type: "agentMessage", phase: "final_answer", text: "selected answer" },
  ] };
  const signal = new AbortController().signal;

  function fixture(historyMode = "paginated") {
    const requests: Array<{ id: string; method: string; params: unknown }> = [];
    const observer = new CodexSessionObserver(workspace, async line => { requests.push(JSON.parse(line)); });
    observer.tuiFrame({ id: 1, method: "thread/resume", params: { threadId: root } });
    observer.nativeFrame({ id: 1, result: { thread: { ...thread, historyMode, turns: [turn] } } });
    function complete(status = "completed", threadId = root, id = turnId) {
      observer.nativeFrame({ method: "turn/completed", params: { threadId, turn: { id, status } } });
    }
    function start() {
      observer.tuiFrame({ id: 2, method: "turn/start", params: { threadId: root } });
      observer.nativeFrame({ id: 2, result: { turn: { id: turnId } } });
      observer.nativeFrame({ method: "turn/started", params: { threadId: root, turn: { id: turnId } } });
      for (const item of turn.items) observer.nativeFrame({ method: "item/completed", params: { threadId: root, turnId, item } });
    }
    function reply(turns: Array<{ id: string; items: Array<{ id?: string; type: string }> }>) {
      const { id } = requests.at(-1)!;
      const data = turns.flatMap(t => t.items.filter(item => item.id).map(item => ({ item, turnId: t.id })));
      expect(observer.nativeFrame({ id, result: { data } })).toBe(false);
    }
    return { observer, requests, complete, start, reply };
  }

  it("never reads resumed history or an unrelated turn, then projects one explicit selection and reads confirmation afresh", async () => {
    const { observer, requests, complete, start, reply } = fixture();
    observer.nativeFrame({ method: "turn/started", params: { threadId: root, turn: { id: other } } });
    complete("completed", root, other);
    expect(await observer.readLatestCompletedTurn(signal)).toBeUndefined();
    start();
    complete("completed", other);
    expect(requests).toEqual([]);
    complete();
    expect(await observer.readLatestCompletedTurn(signal, other)).toBeUndefined();
    expect(requests).toEqual([]);
    const selected = observer.readLatestCompletedTurn(signal);
    expect(await observer.readLatestCompletedTurn(signal)).toBeUndefined();
    expect(requests).toEqual([{ id: expect.any(String), method: "thread/items/read", params: { threadId: root, turnId, itemIds: ["u", "a"] } }]);
    reply([turn]);
    expect(await selected).toEqual({ threadId: root, turnId, preview: { text: "selected input", answer: "selected answer" } });
    const confirmation = observer.readLatestCompletedTurn(signal, turnId);
    expect(requests).toHaveLength(2);
    reply([{ ...turn, id: other }]);
    expect(await confirmation).toBeUndefined();
  });

  it.each(["legacy", "image", "over budget"])("never sends a history query for %s", async kind => {
    const { observer, requests, complete, start } = fixture(kind === "legacy" ? "legacy" : "paginated");
    start();
    const item = kind === "image" ? { type: "userMessage", id: "img", content: [{ type: "image" }] } :
      { type: "agentMessage", id: "extra", text: "x".repeat(256 * 1024) };
    if (kind !== "legacy") observer.nativeFrame({ method: "item/completed", params: { threadId: root, turnId, item } });
    complete();
    expect(await observer.readLatestCompletedTurn(signal)).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it.each(["failed", "interrupted", "inProgress", "other thread"])("does not query the transcript after %s", async state => {
    const { observer, requests, complete, start } = fixture();
    start();
    if (state === "other thread") complete("completed", other);
    else complete(state);
    expect(await observer.readLatestCompletedTurn(signal)).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it.each(["aborted", "disconnect", "next input", "switch root", "RPC error", "oversized", "trailing turn"])(
    "drops the entire projection on %s and keeps late RPC text out of WebTTY", async change => {
      const { observer, requests, complete, start, reply } = fixture();
      start();
      complete();
      const controller = new AbortController();
      const selected = observer.readLatestCompletedTurn(controller.signal);
      if (change === "aborted") controller.abort();
      if (change === "disconnect") observer.disconnect();
      if (change === "next input") observer.tuiFrame({ id: 4, method: "turn/start", params: { threadId: root } });
      if (change === "switch root") observer.tuiFrame({ id: 4, method: "thread/start", params: { cwd: workspace } });
      if (change === "RPC error") {
        expect(observer.nativeFrame({ id: requests[0].id, error: { code: -32603, message: "unavailable" } })).toBe(false);
      }
      // A late success cannot replace an error or invalidated selection.
      reply(change === "oversized" ? [{ ...turn, items: turn.items.map(item => item.id === "a" ? { ...item, text: "x".repeat(16_385) } : item) }]
        : change === "trailing turn" ? [turn, turn] : [turn]);
      expect(await selected).toBeUndefined();
    });
});
