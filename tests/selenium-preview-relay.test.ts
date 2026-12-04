import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
// @ts-expect-error ws is installed without declarations in this repository.
import WebSocket, { WebSocketServer } from "ws";
import { describe, expect, it } from "vitest";

// @ts-expect-error The standalone relay script is JavaScript.
import { createPreviewRelay } from "../scripts/selenium-preview-relay.mjs";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function displayFixture(frame: string) {
  const server = createServer();
  const listeners = new WebSocketServer({ server, path: "/websockify" });
  listeners.on("connection", (socket: { send(data: Buffer): void }) => socket.send(Buffer.from(frame)));
  const url = await listen(server) + "/websockify";
  return {
    url, listeners,
    stop: async () => {
      for (const socket of listeners.clients) socket.terminate();
      await new Promise<void>(resolve => listeners.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function connect(base: string, taskId: string) {
  return new WebSocket(`${base}/web/browser-preview/${taskId}/websockify`, ["binary"], { handshakeTimeout: 2000 });
}

describe("task-bound Selenium preview relay", () => {
  it("ends a connection at its fixed deadline while the display remains available", async () => {
    const display = await displayFixture("task frame");
    const relay = createPreviewRelay({ taskId: "task-a", upstreamUrl: display.url, connectionMs: 750 });
    let viewer: InstanceType<typeof WebSocket> | undefined;
    try {
      const base = await listen(relay.server);
      const startedAt = performance.now();
      viewer = connect(base, "task-a");
      const closed = once(viewer, "close");
      const [frame] = await once(viewer, "message");
      expect(frame).toEqual(Buffer.from("task frame"));
      const [displaySocket] = display.listeners.clients;
      const displayClosed = once(displaySocket, "close");
      const updates = setInterval(() => {
        for (const socket of display.listeners.clients) socket.send(Buffer.from("more frames"));
      }, 10);
      try {
        const [followingFrame] = await once(viewer, "message");
        expect(followingFrame).toEqual(Buffer.from("more frames"));
        await Promise.all([closed, displayClosed]);
        expect(performance.now() - startedAt).toBeLessThan(2_000);
      } finally {
        clearInterval(updates);
      }
      expect(display.listeners.clients.size).toBe(0);
      expect(viewer.readyState).toBe(WebSocket.CLOSED);
    } finally {
      viewer?.terminate();
      await relay.stop();
      await display.stop();
    }
  });

  it("drains idle HTTP connections while stopping the listener", async () => {
    const relay = createPreviewRelay({ taskId: "task-a", upstreamUrl: "ws://127.0.0.1:7900/websockify" });
    await listen(relay.server);
    const incoming = once(relay.server, "connection");
    const socket = createConnection({ host: "127.0.0.1", port: (relay.server.address() as AddressInfo).port });
    const closed = once(socket, "close");
    try {
      await incoming;
      await relay.stop();
      await closed;
      expect(socket.destroyed).toBe(true);
    } finally {
      socket.destroy();
      await relay.stop();
    }
  });

  it("closes the old viewer and rejects that viewer's route on the next task", async () => {
    const oldDisplay = await displayFixture("old task");
    const newDisplay = await displayFixture("next task");
    const oldRelay = createPreviewRelay({ taskId: "task-a", upstreamUrl: oldDisplay.url });
    const newRelay = createPreviewRelay({ taskId: "task-b", upstreamUrl: newDisplay.url });
    let viewer: InstanceType<typeof WebSocket> | undefined;
    let next: InstanceType<typeof WebSocket> | undefined;
    try {
      viewer = connect(await listen(oldRelay.server), "task-a");
      const closed = once(viewer, "close");
      const [frame] = await once(viewer, "message");
      expect(frame).toEqual(Buffer.from("old task"));
      await oldRelay.stop();
      await closed;

      const base = await listen(newRelay.server);
      const oldRoute = connect(base, "task-a");
      oldRoute.once("error", () => undefined);
      const [, rejection] = await once(oldRoute, "unexpected-response");
      rejection.resume();
      oldRoute.terminate();
      expect(rejection.statusCode).toBe(404);
      expect(newDisplay.listeners.clients.size).toBe(0);

      next = connect(base, "task-b");
      const [nextFrame] = await once(next, "message");
      expect(nextFrame).toEqual(Buffer.from("next task"));
      expect(viewer.readyState).toBe(WebSocket.CLOSED);
    } finally {
      viewer?.terminate();
      next?.terminate();
      await oldRelay.stop();
      await newRelay.stop();
      await oldDisplay.stop();
      await newDisplay.stop();
    }
  });
});
