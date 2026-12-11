import { describe, expect, it } from "vitest";
import { CodexSessionObserver } from "../packages/runner/src/substrate/codex-session-observer.ts";

const root = "00000000-0000-0000-0000-000000000001";
const session = "00000000-0000-0000-0000-000000000002";
const workspace = "/workspace";
const unknown = { main: "unknown", descendants: "unknown" };
const thread = { id: root, sessionId: session, parentThreadId: null, cwd: workspace, status: { type: "idle" } };

describe("the private Codex session observer", () => {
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
