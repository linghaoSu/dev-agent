import { constants } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { lstat, mkdir, mkdtemp, open, realpath, rm, type FileHandle } from "node:fs/promises";
import type { Duplex } from "node:stream";
import path from "node:path";

export const dockerPlaywrightEgressMount = "/run/ci-agent-playwright-egress.sock";
const hopHeaders = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

function originUrl(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/") {
    throw new Error("Browser egress requires a credential-free HTTP origin");
  }
  return url;
}

function forwardedHeaders(headers: IncomingHttpHeaders) {
  const connectionHeaders = new Set(headers.connection?.toLowerCase().split(",").map(value => value.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !hopHeaders.has(name) && !connectionHeaders.has(name)));
}

function socketReply(socket: Duplex, status: string) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
}

function gatewayFailed(reply: ServerResponse) {
  if (reply.headersSent) reply.destroy();
  else reply.writeHead(502).end();
}

/** Proxy access for exactly one Docker task. The task keeps Docker network none. */
export async function startDockerPlaywrightEgress(artifactDirectory: string, policy: { origins: readonly string[]; proxyUrl: string }) {
  const upstream = originUrl(policy.proxyUrl);
  const allowed = new Set(policy.origins.map(value => originUrl(value).origin));
  if (!allowed.size || allowed.size > 32 || !path.isAbsolute(artifactDirectory)) {
    throw new Error("Browser egress requires an absolute task artifact path and permitted origins");
  }
  // Docker may create the task artifact bind as root during authentication.
  // Keep the server-owned socket outside that writable task mount.
  const root = await realpath(path.dirname(artifactDirectory));
  const staging = path.join(root, ".playwright-egress");
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const entry = await lstat(staging);
  if (!entry.isDirectory() || entry.uid !== process.getuid?.() ||
      (entry.mode & 0o777) !== 0o700 || await realpath(staging) !== staging) {
    throw new Error("Browser egress staging directory is unsafe");
  }
  const directory = await mkdtemp(path.join(staging, "task-"));
  const socketPath = path.join(directory, "p.sock");
  const proxyRequest = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  const connections = new Set<Duplex>();
  function observe(socket: Duplex) {
    connections.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => connections.delete(socket));
  }

  const server = createServer({ requestTimeout: 60_000, headersTimeout: 10_000, keepAliveTimeout: 3_000 }, (incoming, reply) => {
    let target: URL;
    try { target = new URL(incoming.url ?? ""); }
    catch { reply.writeHead(403).end(); return; }
    if (target.protocol !== "http:" || target.username || target.password || target.hash || !allowed.has(target.origin)) {
      reply.writeHead(403).end();
      return;
    }
    const request = proxyRequest(upstream, {
      method: incoming.method, path: target.href, agent: false, timeout: 60_000,
      headers: { ...forwardedHeaders(incoming.headers), host: target.host },
    }, response => {
      response.on("error", () => reply.destroy());
      reply.writeHead(response.statusCode ?? 502, forwardedHeaders(response.headers));
      response.pipe(reply);
    });
    request.on("socket", observe);
    request.on("timeout", () => request.destroy());
    request.on("error", () => gatewayFailed(reply));
    incoming.on("error", () => request.destroy());
    reply.on("close", () => request.destroy());
    incoming.pipe(request);
  });
  server.maxConnections = 32;
  server.on("connection", observe);
  server.on("upgrade", (_incoming, client) => socketReply(client, "403 Forbidden"));
  server.on("connect", (incoming, client, head) => {
    const authority = incoming.url ?? "";
    let target: URL;
    try {
      if (!/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+):[0-9]{1,5}$/i.test(authority)) throw new Error("Invalid authority");
      target = new URL("https://" + authority);
    } catch {
      socketReply(client, "403 Forbidden");
      return;
    }
    if (!allowed.has(target.origin)) {
      socketReply(client, "403 Forbidden");
      return;
    }
    const destination = target.hostname + ":" + (target.port || "443");
    const request = proxyRequest(upstream, {
      method: "CONNECT", path: destination, agent: false, timeout: 15_000, headers: { host: destination },
    });
    request.on("socket", observe);
    request.on("timeout", () => request.destroy());
    request.on("error", () => socketReply(client, "502 Bad Gateway"));
    client.once("close", () => request.destroy());
    request.once("connect", (response, tunnel, initialBytes) => {
      if (response.statusCode !== 200 || client.destroyed) {
        tunnel.destroy();
        if (!client.destroyed) socketReply(client, "502 Bad Gateway");
        return;
      }
      tunnel.setTimeout(60_000, () => tunnel.destroy());
      tunnel.once("close", () => client.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (initialBytes.length) client.write(initialBytes);
      if (head.length) tunnel.write(head);
      client.pipe(tunnel).pipe(client);
    });
    request.end();
  });
  let directoryHandle: FileHandle | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const done = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of connections) socket.destroy();
    await done;
    await directoryHandle?.close();
    await rm(directory, { recursive: true, force: true });
  })();
  try {
    if (socketPath.includes(",")) throw new Error("Browser egress mount path contains a comma");
    // The Docker bind can use the complete path even when sockaddr_un needs
    // a shorter address. Keep the directory descriptor open through close.
    if (process.platform === "linux" && Buffer.byteLength(socketPath) >= 108) {
      directoryHandle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    }
    const bindPath = directoryHandle ? "/proc/self/fd/" + directoryHandle.fd + "/p.sock" : socketPath;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(bindPath, () => { server.off("error", reject); resolve(); });
    });
    return { socketPath, close };
  } catch (error) {
    await close();
    throw error;
  }
}
