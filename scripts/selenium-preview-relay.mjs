#!/usr/bin/env node
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import WebSocket, { WebSocketServer } from "ws";

const MAX_CONNECTION_MS = 60_000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * One relay per disposable Selenium display. Run behind the authenticated
 * preview ingress and never repoint the relay to a different display.
 */
export function createPreviewRelay({ taskId, upstreamUrl, authorizeDisplay, connectionMs = MAX_CONNECTION_MS }) {
  if (typeof taskId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error("Invalid preview task id");
  if (!Number.isSafeInteger(connectionMs) || connectionMs < 1 || connectionMs > MAX_CONNECTION_MS) {
    throw new Error("Invalid preview connection duration");
  }
  const upstream = new URL(upstreamUrl);
  if (upstream.protocol !== "ws:" || upstream.hostname !== "127.0.0.1" || upstream.pathname !== "/websockify" ||
      upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error("Preview requires the task display's local noVNC WebSocket");
  }

  const route = `/web/browser-preview/${taskId}/websockify`;
  const server = createServer((_request, response) => response.writeHead(404).end());
  const listeners = new WebSocketServer({
    noServer: true, maxPayload: MAX_FRAME_BYTES,
    handleProtocols: (protocols) => protocols.has("binary") ? "binary" : false,
  });
  const connections = new Map();
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  let stopping;

  server.on("upgrade", async (request, socket, head) => {
    if (stopping || request.url !== route) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (authorizeDisplay) {
      const authorization = new AbortController();
      const deny = () => {
        authorization.abort();
        socket.destroy();
      };
      const timeout = setTimeout(deny, Math.min(connectionMs, 5_000));
      timeout.unref();
      socket.once("close", deny);
      let allowed = false;
      try {
        allowed = await authorizeDisplay(authorization.signal);
      } catch {
        // An unavailable binding store must never open a viewer socket.
      } finally {
        clearTimeout(timeout);
        socket.removeListener("close", deny);
      }
      if (authorization.signal.aborted || socket.destroyed) return;
      if (!allowed || stopping) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
    }

    listeners.handleUpgrade(request, socket, head, (viewer) => {
      const deadline = performance.now() + connectionMs;
      const display = new WebSocket(upstream, viewer.protocol ? [viewer.protocol] : [], {
        maxPayload: MAX_FRAME_BYTES, handshakeTimeout: Math.min(connectionMs, 5_000),
      });
      let closed = false;
      const stop = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        viewer.terminate();
        display.terminate();
      };
      const timer = setTimeout(stop, connectionMs);
      timer.unref();
      const settled = Promise.all([viewer, display].map(socket => new Promise(resolve => socket.once("close", resolve))));
      connections.set(stop, settled);
      void settled.then(() => connections.delete(stop));
      viewer.on("close", stop).on("error", stop);
      display.on("close", stop).on("error", stop);

      const forward = (target, data, isBinary) => {
        if (closed) return;
        if (performance.now() >= deadline || target.readyState !== WebSocket.OPEN ||
            target.bufferedAmount > MAX_FRAME_BYTES) {
          stop();
          return;
        }
        target.send(data, { binary: isBinary }, (error) => {
          if (error) stop();
        });
      };
      viewer.on("message", (data, isBinary) => forward(display, data, isBinary));
      display.on("message", (data, isBinary) => forward(viewer, data, isBinary));
    });
  });

  return {
    server,
    stop() {
      if (stopping) return stopping;
      const closedServer = new Promise(resolve => server.close(() => listeners.close(resolve)));
      stopping = Promise.all([closedServer, ...connections.values()]);
      for (const stop of connections.keys()) stop();
      for (const socket of sockets) socket.destroy();
      return stopping;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [taskId, upstreamUrl, listenPort, listenHost = "127.0.0.1"] = process.argv.slice(2);
  if (!listenPort || !/^\d+$/.test(listenPort) || Number(listenPort) > 65_535 || Number(listenPort) === 0) {
    throw new Error("Usage: node scripts/selenium-preview-relay.mjs TASK_ID ws://127.0.0.1:7900/websockify PORT [HOST]");
  }
  const relay = createPreviewRelay({ taskId, upstreamUrl });
  relay.server.listen(Number(listenPort), listenHost);
  process.once("SIGTERM", () => void relay.stop());
  process.once("SIGINT", () => void relay.stop());
}
