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
