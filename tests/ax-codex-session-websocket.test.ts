import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
// @ts-expect-error ws is installed without declarations in this repository.
import WebSocket, { WebSocketServer } from "ws";
import { expect, it } from "vitest";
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
