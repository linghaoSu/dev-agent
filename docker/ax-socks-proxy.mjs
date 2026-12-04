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

/** Loopback CONNECT avoids sending nested HTTP CONNECT through AX's HTTP inspector. */
export async function startSocksProxy(value) {
  const proxy = parseSocksProxy(value);
  const sockets = new Set();
  const track = (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); return socket; };
  const server = http.createServer((_request, response) => { response.writeHead(405); response.end(); });
  server.on("connection", track);
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("connect", async (request, client, head) => {
    let upstream;
    let reader;
    try {
      const destination = new URL(`http://${request.url}`);
      if (!destination.hostname || destination.username || destination.password || destination.pathname !== "/" ||
          destination.search || destination.hash || !["443", "80"].includes(destination.port || "80")) throw new Error();
      const hostname = Buffer.from(destination.hostname.replace(/^\[|\]$/g, ""));
      if (hostname.length > 255) throw new Error();
      upstream = track(net.connect(proxy.port, proxy.hostname));
      // Keep an error listener after the handshake so a reset cannot crash the bridge.
      upstream.on("error", () => client.destroy());
      upstream.setTimeout(15_000, () => upstream.destroy());
      client.on("close", () => upstream.destroy());
      client.on("error", () => upstream.destroy());
      reader = readSocket(upstream);
      await once(upstream, "connect");
      upstream.write(Buffer.from(proxy.username.length ? [5, 1, 2] : [5, 1, 0]));
      const method = await reader.read(2);
      if (method[0] !== 5 || method[1] !== (proxy.username.length ? 2 : 0)) throw new Error();
      if (method[1] === 2) {
        upstream.write(Buffer.concat([Buffer.from([1, proxy.username.length]), proxy.username, Buffer.from([proxy.password.length]), proxy.password]));
        const auth = await reader.read(2);
        if (auth[0] !== 1 || auth[1] !== 0) throw new Error();
      }
      const port = Number(destination.port || "80");
      upstream.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hostname.length]), hostname, Buffer.from([port >> 8, port & 255])]));
      const reply = await reader.read(4);
      if (reply[0] !== 5 || reply[1] !== 0) throw new Error();
      if (reply[3] === 1) await reader.read(6);
      else if (reply[3] === 4) await reader.read(18);
      else if (reply[3] === 3) { const size = await reader.read(1); await reader.read(size[0] + 2); }
      else throw new Error();
      const rest = reader.detach(); reader = undefined;
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (rest.length) client.write(rest);
      if (head.length) upstream.write(head);
      upstream.on("close", () => client.destroy());
      upstream.pipe(client); client.pipe(upstream);
    } catch {
      reader?.detach(); upstream?.destroy();
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let closing;
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => closing ??= (async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); })(),
  };
}
