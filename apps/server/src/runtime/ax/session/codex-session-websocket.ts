import { once } from "node:events";
import { createServer } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
// @ts-expect-error ws is installed without declarations in this repository.
import WebSocket, { WebSocketServer } from "ws";
import { bindAxCodexSessionChannel } from "./codex-session-channel.ts";
import type { createAxCodexSessionPolicy } from "./codex-session-policy.ts";

type Ws = InstanceType<typeof WebSocket>;
const handshakeMs = 10_000;

/** Terminate the workspace and credential WebSockets on the host. The only
 * host listener accepts the private socket wired to the selected AX workspace. */
export async function startAxCodexSessionWebSocketBridge(input: {
  workspace: Duplex;
  credential: Duplex;
  policy: ReturnType<typeof createAxCodexSessionPolicy>;
  signal: AbortSignal;
}) {
  const { workspace, credential, policy, signal } = input;
  await policy.assertOwner();
  signal.throwIfAborted();
  const front = createServer((_request, response) => response.writeHead(403).end());
  const back = createTcpServer({ allowHalfOpen: true });
  const listener = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  const lifecycle = new AbortController();
  const active = AbortSignal.any([lifecycle.signal, signal]);
  let workspaceWire: ReturnType<typeof connect> | undefined;
  let nativeWire: Socket | undefined;
  let credentialWire: Socket | undefined;
  let native: Ws | undefined;
  let terminal: Ws | undefined;
  let closeChannel: (() => void) | undefined;
  const close = () => {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    signal.removeEventListener("abort", close);
    closeChannel?.();
    terminal?.terminate();
    native?.terminate();
    workspaceWire?.destroy();
    nativeWire?.destroy();
    credentialWire?.destroy();
    workspace.destroy();
    credential.destroy();
    front.close();
    back.close();
    listener.close();
  };
  signal.addEventListener("abort", close, { once: true });
  workspace.once("error", close).once("close", close);
  credential.once("error", close).once("close", close);
  front.on("error", close);
  back.on("error", close);
  try {
    if (signal.aborted) close();
    active.throwIfAborted();
    front.listen(0, "127.0.0.1");
    await once(front, "listening", { signal: active });
    const port = (front.address() as AddressInfo).port;
    workspaceWire = connect(port, "127.0.0.1");
    workspaceWire.on("error", close).on("close", close);
    await once(workspaceWire, "connect", { signal: active });
    const acceptedPort = workspaceWire.localPort;
    if (!acceptedPort) throw new Error("AX workspace WebSocket peer is unavailable");

    active.throwIfAborted();
    const ready = new Promise<Ws>((resolve, reject) => {
      const abort = () => reject(new Error("AX workspace WebSocket closed before upgrade"));
      active.addEventListener("abort", abort, { once: true });
      front.on("upgrade", (request, socket, head) => {
        if (terminal || request.socket.remotePort !== acceptedPort || request.url !== "/") {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        listener.handleUpgrade(request, socket, head, (client: Ws) => {
          terminal = client;
          terminal.pause();
          terminal.on("error", close).on("close", close);
          active.removeEventListener("abort", abort);
          resolve(terminal);
        });
      });
    });
    void ready.catch(() => {});
    back.listen(0, "127.0.0.1");
    await once(back, "listening", { signal: active });
    const backPort = (back.address() as AddressInfo).port;
    const accepted = once(back, "connection", { signal: active }) as Promise<[Socket]>;
    nativeWire = connect(backPort, "127.0.0.1");
    nativeWire.on("error", close).on("close", close);
    const [[wire]] = await Promise.all([accepted, once(nativeWire, "connect", { signal: active })]);
    credentialWire = wire;
    back.close();
    if (wire.remotePort !== nativeWire.localPort) throw new Error("AX credential WebSocket peer changed during connect");
    wire.on("error", close).on("close", close);
    credential.pipe(wire).pipe(credential);

    native = new WebSocket(`ws://127.0.0.1:${backPort}/`, { createConnection: () => nativeWire,
      maxPayload: 16 * 1024 * 1024, handshakeTimeout: handshakeMs, perMessageDeflate: false });
    native.on("error", close).on("close", close);
    const upstream = once(native, "open", { signal: active }).then(() => native!.pause());
    // A failed upstream handshake can precede workspace startup. Always
    // observe both promises and close both native peers on failure.
    const connected = Promise.all([ready, upstream]).then(async ([client]) => {
      active.throwIfAborted();
      await policy.assertOwner();
      closeChannel = bindAxCodexSessionChannel({ workspace: client, native: native!, policy, signal: active }).close;
      native!.resume();
      client.resume();
    });
    void connected.catch(close);
    workspace.pipe(workspaceWire).pipe(workspace);
    return { connected, close };
  } catch (error) {
    close();
    throw error;
  }
}
