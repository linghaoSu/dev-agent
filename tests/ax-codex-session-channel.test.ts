import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { bindAxCodexSessionChannel } from "../apps/server/src/runtime/ax/session/codex-session-channel.ts";
import { createAxCodexSessionPolicy } from "../apps/server/src/runtime/ax/session/codex-session-policy.ts";

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  frames: Array<Record<string, unknown>> = [];
  terminate = vi.fn();
  send(body: string, callback: (error?: Error) => void) {
    this.frames.push(JSON.parse(body));
    callback();
  }
  receive(message: object) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

it("filters requests, account metadata and native thread events before sending them across AX Guests", async () => {
  const threadId = "019b3b86-58ab-73b8-b673-561f888b09dd";
  const workspace = new Socket();
  const native = new Socket();
  const owner = new AbortController();
  const policy = createAxCodexSessionPolicy({ threadId, workspace: "/workspace/.ci-agent-runtime/repositories/review",
    executorId: "remote", assertOwner: async () => { owner.signal.throwIfAborted(); },
    projectTrust: async () => "trusted", requirements: async () => null });
  bindAxCodexSessionChannel({ workspace, native, policy, signal: owner.signal });

  workspace.receive({ id: 1, method: "account/logout" });
  workspace.receive({ id: 2, method: "account/read", params: { refreshToken: true } });
  await vi.waitFor(() => expect(native.frames).toEqual([
    { jsonrpc: "2.0", id: 2, method: "account/read", params: { refreshToken: false } },
  ]));
  expect(workspace.frames).toEqual([{ jsonrpc: "2.0", id: 1,
    error: { code: -32601, message: "Unavailable in this terminal session" } }]);

  native.receive({ id: 3, result: { value: "unknown response" } });
  native.receive({ id: 2, result: { userId: "fixture-owner", account: { type: "chatgpt",
    email: "fixture@example.invalid", planType: "team", workspaceName: "private workspace" }, requiresOpenaiAuth: true } });
  native.receive({ method: "item/agentMessage/delta", params: { threadId: "different", delta: "unrelated content" } });
  native.receive({ method: "item/agentMessage/delta", params: { threadId, delta: "owned message" } });
  await vi.waitFor(() => expect(workspace.frames).toHaveLength(3));
  expect(workspace.frames.slice(1)).toEqual([
    { jsonrpc: "2.0", id: 2, result: { account: { type: "chatgpt", email: null, planType: "team", workspaceName: null }, requiresOpenaiAuth: true } },
    { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, delta: "owned message" } },
  ]);
  owner.abort();
  expect(workspace.terminate).toHaveBeenCalledOnce();
  expect(native.terminate).toHaveBeenCalledOnce();
});

it("closes the owned channel if the exact native thread start is rejected", async () => {
  const workspace = new Socket();
  const native = new Socket();
  const policy = createAxCodexSessionPolicy({ workspace: "/workspace/.ci-agent-runtime/repositories/review",
    executorId: "remote", assertOwner: async () => {}, projectTrust: async () => "trusted", requirements: async () => null });
  bindAxCodexSessionChannel({ workspace, native, policy, signal: new AbortController().signal });

  workspace.receive({ id: 1, method: "account/read" });
  await vi.waitFor(() => expect(native.frames).toHaveLength(1));
  native.receive({ id: 1, error: { code: -32000, message: "private upstream detail" } });
  await vi.waitFor(() => expect(workspace.frames).toEqual([
    { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Native terminal request failed" } },
  ]));
  expect(workspace.terminate).not.toHaveBeenCalled();

  workspace.receive({ id: 2, method: "thread/start" });
  await vi.waitFor(() => expect(native.frames[1]).toMatchObject({ id: 2, method: "thread/start" }));
  native.receive({ id: 2, error: { code: -32000, message: "private upstream detail" } });
  await vi.waitFor(() => expect(workspace.terminate).toHaveBeenCalledOnce());
  expect(native.terminate).toHaveBeenCalledOnce();
  workspace.receive({ id: 3, method: "thread/start" });
  expect(native.frames).toHaveLength(2);
  expect(workspace.frames).toHaveLength(1);
});
