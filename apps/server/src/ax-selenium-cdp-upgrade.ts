import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
// @ts-expect-error ws is installed without declarations in this repository.
import WebSocket, { WebSocketServer } from "ws";
import type { PendingBrowserSession } from "./ax-browser-session-binding.ts";

const handshakeMs = 5_000;
const maxCommandPayload = 4 * 1024 * 1024;
// Page.captureScreenshot wraps a supported 8 MiB PNG as base64 in one JSON reply.
const maxReplyPayload = 12 * 1024 * 1024;

const pageMethods = new Set([
  "CSS.enable", "CSS.forcePseudoState", "DOM.enable", "DOM.getDocument", "DOM.querySelector",
  "Emulation.setDeviceMetricsOverride", "Fetch.continueRequest", "Fetch.enable", "Fetch.fulfillRequest",
  "Page.captureScreenshot", "Page.enable",
]);

function cdpFrame(data: Buffer, binary: boolean) {
  if (binary) return undefined;
  try {
    const frame = JSON.parse(data.toString()) as { id?: unknown; method?: unknown; sessionId?: unknown;
      params?: { targetId?: unknown; flatten?: unknown }; result?: { sessionId?: unknown } };
    if (frame && typeof frame === "object" && !Array.isArray(frame)) return frame;
  } catch {
    // Invalid frames must never be forwarded to the private Grid.
  }
}

function relayPage(targetId: string, client: InstanceType<typeof WebSocket>, remote: InstanceType<typeof WebSocket>, stop: () => void) {
  let attachmentId: number | undefined;
  let pageSession: string | undefined;
  const pending = new Set<number>();
  const send = (socket: InstanceType<typeof WebSocket>, body: string | Buffer, budget: number) => {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount + Buffer.byteLength(body) > budget) return stop();
    socket.send(body, { binary: false }, (error?: Error) => { if (error) stop(); });
  };
  client.on("message", (data: Buffer, binary: boolean) => {
    const frame = cdpFrame(data, binary);
    if (!frame || typeof frame.id !== "number" || !Number.isSafeInteger(frame.id) || typeof frame.method !== "string") return stop();
    if (!frame.sessionId && frame.method === "Target.getTargets") {
      return send(client, JSON.stringify({ id: frame.id, result: { targetInfos: [{ targetId, type: "page" }] } }), maxReplyPayload);
    }
    if (!frame.sessionId && !pageSession && attachmentId === undefined && frame.method === "Target.attachToTarget" &&
        frame.params?.targetId === targetId && frame.params.flatten === true) {
      attachmentId = frame.id;
      return send(remote, JSON.stringify({ id: frame.id, method: frame.method, params: { targetId, flatten: true } }), maxCommandPayload);
    }
    if (pageSession && frame.sessionId === pageSession && pageMethods.has(frame.method) && !pending.has(frame.id)) {
      if (pending.size >= 128) return stop();
      pending.add(frame.id);
      return send(remote, JSON.stringify({ id: frame.id, method: frame.method, params: frame.params, sessionId: pageSession }), maxCommandPayload);
    }
    send(client, JSON.stringify({ id: frame.id, error: { code: -32602, message: "CDP command is outside the current browser page" } }), maxReplyPayload);
  });
  remote.on("message", (data: Buffer, binary: boolean) => {
    const frame = cdpFrame(data, binary);
    if (!frame) return stop();
    if (attachmentId !== undefined && frame.id === attachmentId) {
      attachmentId = undefined;
      const sessionId = frame.result?.sessionId;
      if (typeof sessionId === "string" && /^[a-f0-9]{32}$/iu.test(sessionId)) pageSession = sessionId;
      return send(client, data, maxReplyPayload);
    }
    if (pageSession && frame.sessionId === pageSession &&
        (typeof frame.id === "number" ? pending.delete(frame.id) : typeof frame.method === "string")) {
      send(client, data, maxReplyPayload);
    }
  });
}

export function createAxSeleniumCdpUpgrade(options: {
  /** The HTTP/CDP listener accepts only the sealed task grant, never a viewer cookie. */
  authenticate: (grant: string, signal: AbortSignal) => Promise<PendingBrowserSession | undefined>;
  broker: {
    resolveCdp(input: PendingBrowserSession, sessionId: string): Promise<{
      endpoint: string; pageTargetId: string; closed: AbortSignal;
    } | undefined>;
  };
  basePath: string;
}) {
  const listener = new WebSocketServer({ noServer: true, maxPayload: maxCommandPayload, perMessageDeflate: false });
  const prefix = options.basePath.replace(/\/$/u, "");

  return async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const path = request.url;
    const route = path?.startsWith(prefix + "/session/") && /^\/session\/([a-f0-9]{32})\/se\/cdp$/u.exec(path.slice(prefix.length));
    const grant = /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.authorization ?? "")?.[1];
    if (!route || !grant) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const sessionId = route[1]!;
    const handshake = AbortSignal.timeout(handshakeMs);
    const caller = new AbortController();
    const disconnect = () => caller.abort();
    socket.once("close", disconnect);
    const signal = AbortSignal.any([handshake, caller.signal]);
    let upstream: InstanceType<typeof WebSocket> | undefined;
    const cancelHandshake = () => { upstream?.terminate(); socket.destroy(); };
    signal.addEventListener("abort", cancelHandshake, { once: true });
    try {
      const input = await options.authenticate(grant, signal);
      const target = input && await options.broker.resolveCdp(input, sessionId);
      if (!input || !target) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      signal.throwIfAborted();
      target.closed.throwIfAborted();
      const remote = upstream = new WebSocket(target.endpoint, { maxPayload: maxReplyPayload, handshakeTimeout: handshakeMs, perMessageDeflate: false });
      const abort = () => remote.terminate();
      target.closed.addEventListener("abort", abort, { once: true });
      remote.once("close", () => target.closed.removeEventListener("abort", abort));
      await new Promise<void>((resolve, reject) => {
        remote.once("open", resolve);
        remote.on("error", reject);
        remote.once("close", () => reject(new Error("CDP upstream closed")));
      });
      const refreshed = await options.authenticate(grant, signal);
      const same = refreshed && await options.broker.resolveCdp(refreshed, sessionId);
      if (!same || same.closed !== target.closed || same.endpoint !== target.endpoint || same.pageTargetId !== target.pageTargetId) throw new Error("CDP lease changed during upgrade");
      signal.throwIfAborted();
      target.closed.throwIfAborted();
      listener.handleUpgrade(request, socket, head, (client: InstanceType<typeof WebSocket>) => {
        const untilClosed = new AbortController();
        const stop = () => {
          if (untilClosed.signal.aborted) return;
          untilClosed.abort();
          client.terminate();
          remote.terminate();
        };
        client.on("close", stop).on("error", stop);
        remote.on("close", stop).on("error", stop);
        let checking = false;
        const timer = setInterval(() => {
          if (checking) return;
          checking = true;
          const deadline = AbortSignal.any([untilClosed.signal, AbortSignal.timeout(handshakeMs)]);
          deadline.addEventListener("abort", stop, { once: true });
          void options.authenticate(grant, deadline).then(current => current && options.broker.resolveCdp(current, sessionId)).then(current => {
            if (deadline.aborted || !current || current.closed !== target.closed || current.endpoint !== target.endpoint || current.pageTargetId !== target.pageTargetId) stop();
          }, stop).finally(() => {
            deadline.removeEventListener("abort", stop);
            checking = false;
          });
        }, handshakeMs);
        timer.unref();
        untilClosed.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
        relayPage(target.pageTargetId, client, remote, stop);
      });
    } catch {
      upstream?.terminate();
      socket.destroy();
    } finally {
      socket.removeListener("close", disconnect);
      signal.removeEventListener("abort", cancelHandshake);
    }
  };
}
