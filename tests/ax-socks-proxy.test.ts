import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";

const { parseSocksProxy, startSocksProxy } = await import(new URL("../docker/ax-socks-proxy.mjs", import.meta.url).href);

describe("AX execution-local SOCKS adapter", () => {
  const sockets = new Set<net.Socket>();
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    for (const close of closers.reverse()) await close();
    closers.length = 0;
  });

  async function fixture(refuseAuth = false, replyToRequest?: (request: string) => string) {
    const received: { user?: string; destination?: string } = {};
    const server = net.createServer((socket) => {
      sockets.add(socket); socket.on("error", () => {});
      let state = "greeting";
      let buffer = Buffer.alloc(0);
      socket.on("data", (data) => {
        if (typeof data === "string") throw new Error("SOCKS fixture expected raw bytes");
        buffer = Buffer.concat([buffer, data]);
        if (state === "greeting" && buffer.length >= 3) {
          expect(buffer.subarray(0, 3)).toEqual(Buffer.from([5, 1, 2]));
          buffer = buffer.subarray(3); state = "auth"; socket.write(Buffer.from([5, 2]));
        }
        if (state === "auth" && buffer.length >= 2) {
          const end = 3 + buffer[1] + (buffer[2 + buffer[1]] ?? 255);
          if (buffer.length < end) return;
          received.user = buffer.subarray(2, 2 + buffer[1]).toString();
          buffer = buffer.subarray(end); state = "destination";
          socket.write(Buffer.from([1, refuseAuth ? 1 : 0]));
        }
        if (state === "destination" && buffer.length >= 5) {
          const ipv4 = buffer[3] === 1;
          const end = ipv4 ? 10 : 5 + buffer[4] + 2;
          if (buffer.length < end) return;
          received.destination = ipv4 ? [...buffer.subarray(4, 8)].join(".") : buffer.subarray(5, end - 2).toString();
          buffer = buffer.subarray(end); state = "tunnel";
          // Fragment a legitimate SOCKS reply across separate writes.
          socket.write(Buffer.from([5, 0]));
          setImmediate(() => socket.write(Buffer.from([0, 1, 127, 0, 0, 1, 0, 1])));
        }
        if (state === "tunnel" && buffer.length) {
          if (replyToRequest) {
            if (buffer.includes("\r\n\r\n")) socket.end(replyToRequest(buffer.toString()));
          } else {
            socket.write(buffer);
            buffer = Buffer.alloc(0);
          }
        }
      });
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address() as net.AddressInfo;
    const url = new URL(`socks5h://127.0.0.1:${address.port}`);
    url.username = "user"; url.password = String(1234);
    return { url: url.toString(), received };
  }

  async function connect(origin: string, authority = "model.invalid:443") {
    const url = new URL(origin);
    const request = http.request({ hostname: url.hostname, port: url.port, method: "CONNECT", path: authority });
    const result = once(request, "connect"); request.end();
    const [response, socket] = await result as [http.IncomingMessage, net.Socket, Buffer];
    sockets.add(socket);
    return { status: response.statusCode, socket };
  }

  it("authenticates upstream, tunnels bytes and closes the private listener with the execution", async () => {
    const upstream = await fixture();
    const relay = await startSocksProxy(upstream.url);
    const connection = await connect(relay.url);
    expect(connection.status).toBe(200);
    const echoed = once(connection.socket, "data"); connection.socket.write("private-model-payload");
    expect((await echoed)[0].toString()).toBe("private-model-payload");
    expect(upstream.received).toEqual({ user: "user", destination: "model.invalid" });
    await relay.close();
    const url = new URL(relay.url);
    const check = net.connect(Number(url.port), url.hostname); sockets.add(check);
    expect((await once(check, "error"))[0]).toMatchObject({ code: "ECONNREFUSED" });
  });

  it("refuses failed upstream authentication without forwarding the destination or exposing credentials", async () => {
    const upstream = await fixture(true);
    const relay = await startSocksProxy(upstream.url); closers.push(relay.close);
    expect((await connect(relay.url)).status).toBe(502);
    expect(upstream.received.destination).toBeUndefined();
  });

  it("authorizes HTTPS CONNECT by the browser's exact origins before calling SOCKS", async () => {
    const upstream = await fixture();
    const relay = await startSocksProxy(upstream.url, new Set(["https://preview.invalid", "http://other.invalid"]));
    closers.push(relay.close);
    expect((await connect(relay.url, "other.invalid:443")).status).toBe(403);
    expect((await connect(relay.url, "preview.invalid:8443")).status).toBe(403);
    expect(upstream.received).toEqual({});
    const connection = await connect(relay.url, "preview.invalid:443");
    expect(connection.status).toBe(200);
    const echoed = once(connection.socket, "data");
    connection.socket.write("synthetic browser tunnel bytes");
    expect((await echoed)[0].toString()).toBe("synthetic browser tunnel bytes");
    expect(upstream.received.destination).toBe("preview.invalid");
  });

  it("forwards only allowed absolute HTTP requests through the browser broker", async () => {
    let wireRequest: string | undefined;
    const upstream = await fixture(false, request => {
      wireRequest = request;
      return "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
    });
    const relay = await startSocksProxy(upstream.url, new Set(["http://preview.invalid"]),
      new Map([["preview.invalid", "192.0.2.8"]]));
    closers.push(relay.close);
    const get = (path: string) => new Promise<{ status?: number; body: string }>((resolve, reject) => {
      http.get(relay.url, { path, headers: { host: "spoofed.invalid", "proxy-authorization": "synthetic" } }, reply => {
        reply.setEncoding("utf8");
        let body = "";
        reply.on("data", chunk => body += chunk);
        reply.on("end", () => resolve({ status: reply.statusCode, body }));
        reply.on("error", reject);
      }).on("error", reject);
    });
    expect((await get("http://other.invalid/page")).status).toBe(403);
    expect(upstream.received).toEqual({});
    expect(await get("http://preview.invalid/page?q=1")).toEqual({ status: 200, body: "ok" });
    expect(upstream.received.destination).toBe("192.0.2.8");
    expect(wireRequest).toContain("GET /page?q=1 HTTP/1.1\r\n");
    expect(wireRequest).toMatch(/\r\nhost: preview\.invalid\r\n/i);
    expect(wireRequest).not.toMatch(/proxy-authorization|spoofed\.invalid/i);
  });

  it("returns generic errors for malformed credential URLs", () => {
    for (const value of ["not a URL", "http://proxy:3128", "socks5h://proxy:10808/path", "socks5h://proxy:10808\n"]) {
      expect(() => parseSocksProxy(value)).toThrow("Invalid AX SOCKS proxy configuration");
    }
  });
});
