import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { readTlsClientHello } from "./tls-client-hello.ts";

type OAuthOrigin = "chatgpt.com" | "auth.openai.com";
const authorities = new Map<string, OAuthOrigin>([["chatgpt.com:443", "chatgpt.com"], ["auth.openai.com:443", "auth.openai.com"]]);

/** A task-private native OAuth tunnel. OAuth and model TLS terminate at their original upstreams. */
export async function startDockerCodexOAuthEgress(input: {
  root: string;
  signal?: AbortSignal;
  stillCurrent(): Promise<boolean>;
  connect(origin: OAuthOrigin, signal: AbortSignal): Promise<Socket>;
}) {
  input.signal?.throwIfAborted();
  if (!path.isAbsolute(input.root)) throw new Error("Codex OAuth staging requires an absolute path");
  const directory = await mkdtemp(path.join(input.root, ".oauth-"));
  const socketPath = path.join(directory, "p");
  const lifetime = new AbortController();
  const active = new Set<Duplex>();
  const remember = (socket: Duplex) => {
    active.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => active.delete(socket));
  };
  const reject = (client: Duplex, status: string) => {
    if (!client.destroyed) client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  const server = createServer({ headersTimeout: 10_000 }, (_request, reply) => reply.writeHead(403).end());
  server.maxConnections = 8;
  server.on("connection", remember);
  server.on("upgrade", (_request, client) => reject(client, "403 Forbidden"));
  server.on("connect", (request, client, initialBytes) => {
    const origin = authorities.get(request.url ?? "");
    if (!origin) { reject(client, "403 Forbidden"); return; }
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000), ...(input.signal ? [input.signal] : [])]);
    let accepted = false;
    void (async () => {
      if (signal.aborted || !await input.stillCurrent() || signal.aborted) { reject(client, "401 Unauthorized"); return; }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      accepted = true;
      const hello = await readTlsClientHello(client, initialBytes, origin, signal);
      if (signal.aborted || client.destroyed || !await input.stillCurrent() || signal.aborted) {
        client.destroy();
        return;
      }
      const upstream = await input.connect(origin, signal);
      remember(upstream);
      client.once("close", () => upstream.destroy());
      upstream.once("close", () => client.destroy());
      if (signal.aborted || client.destroyed || !await input.stillCurrent() || signal.aborted) {
        upstream.destroy();
        return;
      }
      for (const buffer of hello) upstream.write(buffer);
      client.pipe(upstream).pipe(client);
    })().catch(() => {
      if (accepted) client.destroy();
      else reject(client, "502 Bad Gateway");
    });
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    lifetime.abort();
    input.signal?.removeEventListener("abort", abort);
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of active) socket.destroy();
    await stopped;
    await rm(directory, { recursive: true, force: true });
  })();
  const abort = () => { void close().catch(() => undefined); };
  try {
    if (Buffer.byteLength(socketPath) >= 108 || socketPath.includes(",")) throw new Error("Invalid Codex OAuth socket path");
    await once(server.listen(socketPath), "listening");
    input.signal?.addEventListener("abort", abort, { once: true });
    input.signal?.throwIfAborted();
    return { socketPath, close };
  } catch (error) {
    await close();
    throw error;
  }
}
