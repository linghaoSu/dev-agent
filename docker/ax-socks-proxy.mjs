import http from "node:http";
import net from "node:net";
import { once } from "node:events";

/** Credential values never appear in errors, logs, child env or command args. */
export function parseSocksProxy(value) {
  try {
    if (typeof value !== "string" || value.length > 4096 || /[\0\r\n]/.test(value)) throw new Error();
    const url = new URL(value);
    if (!["socks5:", "socks5h:"].includes(url.protocol) || !url.hostname || !url.port ||
        url.pathname && url.pathname !== "/" || url.search || url.hash) throw new Error();
    const username = Buffer.from(decodeURIComponent(url.username));
    const password = Buffer.from(decodeURIComponent(url.password));
    if (username.length > 255 || password.length > 255 || !!username.length !== !!password.length) throw new Error();
    return { hostname: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port), username, password };
  } catch { throw new Error("Invalid AX SOCKS proxy configuration"); }
}

function readSocket(socket) {
  let buffer = Buffer.alloc(0);
  let waiting;
  let failed = false;
  const pump = () => {
    if (!waiting || buffer.length < waiting.size) return;
    const pending = waiting; waiting = undefined;
    const value = buffer.subarray(0, pending.size); buffer = buffer.subarray(pending.size);
    pending.resolve(value);
  };
  const data = (value) => { buffer = Buffer.concat([buffer, value]); pump(); };
  const failure = () => { failed = true; waiting?.reject(new Error("AX proxy transport failed")); waiting = undefined; };
  socket.on("data", data); socket.on("error", failure); socket.on("close", failure);
  return {
    read(size) { return new Promise((resolve, reject) => {
      if (failed) return reject(new Error("AX proxy transport failed"));
      waiting = { size, resolve, reject }; pump();
    }); },
    detach() { socket.off("data", data); socket.off("error", failure); socket.off("close", failure); return buffer; },
  };
}

async function openSocksTunnel(proxy, hostname, port, track, downstream) {
  const host = Buffer.from(hostname.replace(/^\[|\]$/g, ""));
  if (host.length > 255) throw new Error("Invalid AX proxy destination");
  const address = net.isIPv4(hostname)
    ? Buffer.from([1, ...hostname.split(".").map(Number)])
    : Buffer.concat([Buffer.from([3, host.length]), host]);
  const upstream = track(net.connect(proxy.port, proxy.hostname));
  upstream.on("error", () => upstream.destroy());
  upstream.setTimeout(15_000, () => upstream.destroy());
  downstream.once("close", () => upstream.destroy());
  const reader = readSocket(upstream);
  try {
    await once(upstream, "connect");
    upstream.write(Buffer.from(proxy.username.length ? [5, 1, 2] : [5, 1, 0]));
    const method = await reader.read(2);
    if (method[0] !== 5 || method[1] !== (proxy.username.length ? 2 : 0)) throw new Error();
    if (method[1] === 2) {
      upstream.write(Buffer.concat([Buffer.from([1, proxy.username.length]), proxy.username, Buffer.from([proxy.password.length]), proxy.password]));
      const auth = await reader.read(2);
      if (auth[0] !== 1 || auth[1] !== 0) throw new Error();
    }
    upstream.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([port >> 8, port & 255])]));
    const reply = await reader.read(4);
    if (reply[0] !== 5 || reply[1] !== 0) throw new Error();
    if (reply[3] === 1) await reader.read(6);
    else if (reply[3] === 4) await reader.read(18);
    else if (reply[3] === 3) { const size = await reader.read(1); await reader.read(size[0] + 2); }
    else throw new Error();
    upstream.pause();
    return { upstream, rest: reader.detach() };
  } catch {
    reader.detach();
    upstream.destroy();
    throw new Error("AX proxy transport failed");
  }
}

const hopHeaders = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

function forwardedHeaders(headers) {
  const connectionHeaders = new Set(headers.connection?.toLowerCase().split(",").map(value => value.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopHeaders.has(name) && !connectionHeaders.has(name)));
}

/** The operator's broker stays CONNECT-only unless the browser supplies its verified origin policy. */
export async function startSocksProxy(value, allowedOrigins, addresses = new Map()) {
  const proxy = parseSocksProxy(value);
  const sockets = new Set();
  const track = (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); return socket; };
  const server = http.createServer(async (incoming, reply) => {
    if (allowedOrigins === undefined) return reply.writeHead(405).end();
    const target = URL.parse(incoming.url ?? "");
    if (target?.protocol !== "http:" || target.username || target.password || target.hash || !allowedOrigins.has(target.origin)) {
      return reply.writeHead(403).end();
    }
    let upstream;
    const fail = () => reply.headersSent ? reply.destroy() : reply.writeHead(502).end();
    try {
      const tunnel = await openSocksTunnel(proxy, addresses.get(target.hostname) ?? target.hostname,
        Number(target.port || "80"), track, reply);
      upstream = tunnel.upstream;
      if (tunnel.rest.length) upstream.unshift(tunnel.rest);
      const outbound = http.request(target, {
        method: incoming.method,
        createConnection: () => upstream,
        timeout: 60_000,
        headers: { ...forwardedHeaders(incoming.headers), host: target.host, connection: "close" },
      }, response => {
        response.on("error", () => reply.destroy());
        reply.writeHead(response.statusCode ?? 502, forwardedHeaders(response.headers));
        response.pipe(reply);
      });
      outbound.on("socket", socket => socket.resume());
      outbound.on("error", fail);
      outbound.on("timeout", () => outbound.destroy());
      incoming.on("error", () => outbound.destroy());
      incoming.pipe(outbound);
    } catch {
      upstream?.destroy();
      fail();
    }
  });
  if (allowedOrigins !== undefined) {
    server.maxConnections = 32;
    server.on("upgrade", (_request, socket) => socket.destroy());
  }
  server.on("connection", track);
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("connect", async (request, client, head) => {
    const browser = allowedOrigins !== undefined;
    const authority = request.url ?? "";
    const target = URL.parse((browser ? "https://" : "http://") + authority);
    if (browser && (!/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+):[0-9]{1,5}$/i.test(authority) ||
        !target || !allowedOrigins.has(target.origin))) {
      return client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
    try {
      if (!target?.hostname || target.username || target.password || target.pathname !== "/" || target.search || target.hash ||
          (!browser && !["443", "80"].includes(target.port || "80"))) throw new Error();
      const { upstream, rest } = await openSocksTunnel(proxy, addresses.get(target.hostname) ?? target.hostname,
        Number(target.port || (browser ? "443" : "80")), track, client);
      upstream.setTimeout(0);
      upstream.on("close", () => client.destroy());
      client.on("error", () => upstream.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (rest.length) client.write(rest);
      if (head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    } catch {
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let closing;
  return {
    url: "http://127.0.0.1:" + server.address().port,
    close: () => closing ??= (async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); })(),
  };
}
