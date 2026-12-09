import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";

/** The browser's synthetic transport has a single non-public HTTP destination. */
export async function startBrowserFixtureSocks(host: string, origin: string, fixturePort: number) {
  if (new URL(origin).hostname !== "localhost") throw new Error("Expected a locally resolvable browser fixture");
  const username = Buffer.from("browser-fixture");
  const password = Buffer.from(randomUUID());
  const sockets = new Set<Socket>();
  const accepted = { connections: 0, greetings: 0, authenticated: 0, destinations: 0, forwarded: 0 };
  const server = createServer(socket => {
    accepted.connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(10_000, () => socket.destroy());
    let stage = "greeting";
    let buffer = Buffer.alloc(0);
    const receive = (bytes: Buffer) => {
      buffer = Buffer.concat([buffer, bytes]);
      if (buffer.length > 1024) return socket.destroy();
      if (stage === "greeting") {
        if (buffer.length < 3) return;
        if (!buffer.subarray(0, 3).equals(Buffer.from([5, 1, 2]))) return socket.end(Buffer.from([5, 255]));
        accepted.greetings++;
        buffer = buffer.subarray(3);
        stage = "auth";
        socket.write(Buffer.from([5, 2]));
      }
      if (stage === "auth") {
        if (buffer.length < 2) return;
        const userEnd = 2 + buffer[1];
        if (buffer.length <= userEnd) return;
        const end = userEnd + 1 + buffer[userEnd];
        if (buffer.length < end) return;
        if (buffer[0] !== 1 || !buffer.subarray(2, userEnd).equals(username) ||
            !buffer.subarray(userEnd + 1, end).equals(password)) return socket.end(Buffer.from([1, 1]));
        accepted.authenticated++;
        buffer = buffer.subarray(end);
        stage = "destination";
        socket.write(Buffer.from([1, 0]));
      }
      if (buffer.length < 4) return;
      if (!buffer.subarray(0, 4).equals(Buffer.from([5, 1, 0, 1]))) {
        return socket.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
      }
      const end = 10;
      if (buffer.length < end) return;
      if (!buffer.subarray(4, 8).equals(Buffer.from([127, 0, 0, 1])) || buffer.readUInt16BE(8) !== 80) {
        return socket.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
      }
      accepted.destinations++;
      socket.off("data", receive);
      socket.pause();
      const upstream = createConnection({ host, port: fixturePort }, () => {
        if (socket.destroyed) return upstream.destroy();
        accepted.forwarded++;
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        if (buffer.length > end) upstream.write(buffer.subarray(end));
        socket.setTimeout(0);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
      socket.once("close", () => upstream.destroy());
    };
    socket.on("data", receive);
  });
  await once(server.listen(0, host), "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Synthetic SOCKS listener lacks a TCP address");
  const url = new URL(`socks5://${host}:${address.port}`);
  url.username = username.toString();
  url.password = password.toString();
  return {
    url: url.href,
    accepted: () => accepted.forwarded,
    counters: () => ({ ...accepted }),
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}
