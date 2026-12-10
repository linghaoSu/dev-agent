import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
// @ts-expect-error ws is installed without declarations in this repository.
import WebSocket, { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { answerAxApprovedTurn } from "../apps/server/src/runtime/ax/session/codex-approved-turn.ts";
import { createAxCodexSessionPolicy } from "../apps/server/src/runtime/ax/session/codex-session-policy.ts";
import { startAxCodexSessionWebSocketBridge } from "../apps/server/src/runtime/ax/session/codex-session-websocket.ts";

it("authorizes a real WebSocket over the two AX relay streams", async () => {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const wireListener = createServer();
  const owner = new AbortController();
  let upstreamMessages = 0;
  upstream.on("connection", (socket: InstanceType<typeof WebSocket>) => {
    socket.on("message", (body: Buffer) => {
      upstreamMessages++;
      const request = JSON.parse(body.toString());
      socket.send(JSON.stringify({ id: request.id, result: { data: [], nextCursor: null } }));
    });
  });
  try {
    await once(upstream, "listening");
    wireListener.listen(0, "127.0.0.1");
    await once(wireListener, "listening");
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const credential = connect(upstreamPort, "127.0.0.1");
    const workspacePort = (wireListener.address() as AddressInfo).port;
    const arriving = once(wireListener, "connection") as Promise<[Socket]>;
    const clientWire = connect(workspacePort, "127.0.0.1");
    const [[workspace]] = await Promise.all([arriving, once(credential, "connect"), once(clientWire, "connect")]);
    const policy = createAxCodexSessionPolicy({ workspace: "/workspace/.ci-agent-runtime/repositories/review",
      executorId: "remote", assertOwner: async () => owner.signal.throwIfAborted(),
      projectTrust: async () => "trusted", requirements: async () => null });
    const bridge = await startAxCodexSessionWebSocketBridge({ workspace, credential, policy, signal: owner.signal });
    const terminal = new WebSocket(`ws://127.0.0.1:${workspacePort}/`, { createConnection: () => clientWire });
    try {
      await Promise.all([once(terminal, "open"), bridge.connected]);
      const read = async (message: { id: number; method: string }) => {
        const received = once(terminal, "message");
        terminal.send(JSON.stringify(message));
        return JSON.parse(String((await received)[0]));
      };
      expect(await read({ id: 1, method: "account/logout" })).toMatchObject({ id: 1, error: { code: -32601 } });
      expect(await read({ id: 2, method: "model/list" })).toMatchObject({ id: 2, result: { data: [] } });
      expect(upstreamMessages).toBe(1);
    } finally {
      terminal.terminate();
      bridge.close();
    }
  } finally {
    owner.abort();
    upstream.close();
    wireListener.close();
  }
});

it("uses project instructions for the isolated AX reply to an approved terminal turn", async () => {
  const native = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const source = "10000000-0000-4000-8000-000000000001";
  const turn = "20000000-0000-4000-8000-000000000002";
  const isolated = "30000000-0000-4000-8000-000000000003";
  const answer = "40000000-0000-4000-8000-000000000004";
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  native.on("connection", (socket: InstanceType<typeof WebSocket>) => {
    socket.on("message", (body: Buffer) => {
      const { id, method, params } = JSON.parse(body.toString());
      calls.push({ method, params });
      if (id === undefined) return;
      const send = (data: unknown) => socket.send(JSON.stringify(data));
      if (method === "initialize") send({ id, result: {} });
      if (method === "thread/turns/list") send({ id, result: { data: [{ id: turn, status: "completed", items: [
        { type: "userMessage", content: [{ type: "text", text: "Synthetic terminal input" }] },
        { type: "agentMessage", text: "Synthetic terminal answer" },
      ] }] } });
      if (method === "thread/start") send({ id, result: {
        thread: { id: isolated, ephemeral: true }, sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never",
      } });
      if (method === "turn/start") {
        send({ id, result: { turn: { id: answer } } });
        send({ method: "item/completed", params: { threadId: isolated, item: { type: "agentMessage", text: "Synthetic public answer" } } });
        send({ method: "turn/completed", params: { threadId: isolated, turn: { id: answer, status: "completed" } } });
      }
    });
  });
  try {
    await once(native, "listening");
    const stream = connect((native.address() as AddressInfo).port, "127.0.0.1");
    await once(stream, "connect");
    const projectPrompt = "Use the project glossary when explaining checks.";
    expect(await answerAxApprovedTurn({
      stream, threadId: source, turnId: turn, question: "Why was this checked?", signal: AbortSignal.timeout(5_000),
      assertAuthorization: async () => {}, allowText: () => true, projectPrompt,
    })).toBe("Synthetic public answer");
    expect(calls.map(call => call.method)).toEqual(["initialize", "initialized", "thread/turns/list", "thread/start", "turn/start"]);
    expect(calls[2]?.params).toMatchObject({ threadId: source });
    expect(calls[3]?.params).toMatchObject({
      ephemeral: true, sandbox: "read-only", approvalPolicy: "never", environments: [],
      developerInstructions: expect.stringContaining(projectPrompt),
    });
    expect(calls[4]?.params).toMatchObject({ threadId: isolated, environments: [] });
  } finally {
    for (const socket of native.clients) socket.terminate();
    native.close();
  }
});
