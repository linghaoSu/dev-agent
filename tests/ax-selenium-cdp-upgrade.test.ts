import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
// @ts-expect-error ws is installed without declarations in this repository.
import WebSocket, { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { createAxSeleniumCdpUpgrade } from "../apps/server/src/ax-selenium-cdp-upgrade.ts";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

it("allows an encoded screenshot reply and closes if reauthentication never settles", async () => {
  const provider = createServer();
  const upstream = new WebSocketServer({ server: provider });
  const sessionId = "a".repeat(32);
  const closed = new AbortController();
  const png = Buffer.alloc(8 * 1024 * 1024, 1).toString("base64");
  upstream.on("connection", (socket: InstanceType<typeof WebSocket>) => {
    socket.once("message", () => socket.send(JSON.stringify({ id: 1, result: { data: png } })));
  });
  const providerPort = await listen(provider);
  const listener = createServer();
  let authCalls = 0;
  const upgrade = createAxSeleniumCdpUpgrade({
    basePath: "/browser",
    async authenticate() {
      if (++authCalls > 2) return await new Promise<never>(() => {});
      return {
        taskId: "fixture-task", generation: 0, runOwner: "fixture", requestId: "request",
        execution: {
          task: { atespace: "fixture", name: "task" }, executionId: "agent", requestHash: "b".repeat(64),
          requestPath: "/workspace/request.json", directory: "/workspace",
        },
      };
    },
    broker: { async resolveCdp() { return { endpoint: `ws://127.0.0.1:${providerPort}/session/${sessionId}/se/cdp`, closed: closed.signal }; } },
  });
  listener.on("upgrade", (request, socket, head) => { void upgrade(request, socket, head); });
  const port = await listen(listener);
  const client = new WebSocket(`ws://127.0.0.1:${port}/browser/session/${sessionId}/se/cdp`, {
    headers: { authorization: `Bearer ${"c".repeat(64)}` },
  });
  try {
    const stopped = once(client, "close", { signal: AbortSignal.timeout(13_000) });
    void stopped.catch(() => undefined);
    await once(client, "open", { signal: AbortSignal.timeout(3_000) });
    const response = once(client, "message", { signal: AbortSignal.timeout(3_000) });
    client.send(JSON.stringify({ id: 1, method: "Page.captureScreenshot" }));
    const [message] = await response as [Buffer];
    expect(JSON.parse(message.toString()).result.data).toBe(png);
    await stopped;
    expect(authCalls).toBe(3);
  } finally {
    closed.abort();
    client.terminate();
    await Promise.all([
      new Promise<void>(resolve => listener.close(() => resolve())),
      new Promise<void>(resolve => upstream.close(() => provider.close(() => resolve()))),
    ]);
  }
}, 15_000);
