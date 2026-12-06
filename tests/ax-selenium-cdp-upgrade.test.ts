import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
// @ts-expect-error ws is installed without declarations in this repository.
import WebSocket, { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { createAxSeleniumCdpUpgrade } from "../apps/server/src/runtime/ax/selenium-cdp-upgrade.ts";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

it("allows an encoded screenshot reply and closes if reauthentication never settles", async () => {
  const provider = createServer();
  const upstream = new WebSocketServer({ server: provider });
  const sessionId = "a".repeat(32);
  const targetId = "e".repeat(32);
  const pageSession = "f".repeat(32);
  const forwarded: string[] = [];
  const closed = new AbortController();
  const png = Buffer.alloc(8 * 1024 * 1024, 1).toString("base64");
  upstream.on("connection", (socket: InstanceType<typeof WebSocket>) => {
    socket.on("message", (data: Buffer) => {
      const command = JSON.parse(data.toString()) as { id: number; method: string; sessionId?: string };
      forwarded.push(command.method);
      socket.send(JSON.stringify(command.method === "Target.attachToTarget"
        ? { id: command.id, result: { sessionId: pageSession } }
        : { id: command.id, sessionId: command.sessionId, result: { data: png } }));
    });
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
    broker: { async resolveCdp() { return { endpoint: `ws://127.0.0.1:${providerPort}/session/${sessionId}/se/cdp`, pageTargetId: targetId, closed: closed.signal }; } },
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
    async function call(command: object) {
      const response = once(client, "message", { signal: AbortSignal.timeout(3_000) });
      client.send(JSON.stringify(command));
      const [message] = await response as [Buffer];
      return JSON.parse(message.toString());
    }
    expect(await call({ id: 1, method: "Target.getTargets" })).toEqual({
      id: 1, result: { targetInfos: [{ targetId, type: "page" }] },
    });
    expect((await call({ id: 2, method: "Target.attachToTarget", params: { targetId: sessionId, flatten: true } })).error.code).toBe(-32602);
    expect((await call({ id: 3, method: "Target.attachToTarget", params: { targetId, flatten: true } })).result.sessionId).toBe(pageSession);
    expect((await call({ id: 4, method: "Page.captureScreenshot", sessionId })).error.code).toBe(-32602);
    expect((await call({ id: 5, method: "Page.captureScreenshot", sessionId: pageSession })).result.data === png).toBe(true);
    expect(forwarded).toEqual(["Target.attachToTarget", "Page.captureScreenshot"]);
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
