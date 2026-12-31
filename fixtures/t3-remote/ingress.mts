// Loopback only. A fresh CI browser cookie stands in for the signed-in GitLab user.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";

export async function ingress(dir: string, target: string, live: () => Promise<boolean>) {
  const access = randomUUID();
  const agent = new https.Agent({ ca: await readFile(dir + "/ca.pem"), cert: await readFile(dir + "/client.pem"),
    key: await readFile(dir + "/client.key"), servername: "atenet-router.ate-system.svc", keepAlive: true });
  const sockets = new Set<Duplex>();
  let upgrades = 0;
  const relay = async (req: http.IncomingMessage, res: http.ServerResponse | undefined, head?: Buffer) => {
    const cookies = (req.headers.cookie ?? "").split(/;\s*/);
    const fail = (code: number) => res ? res.writeHead(code).end() : req.socket.destroy();
    if (!cookies.includes("fixture=" + access) || !await live()) return fail(401);
    const headers = { ...req.headers, cookie: cookies.filter(c => !c.startsWith("fixture=")).join("; "),
      "ate-target-actor": target };
    const upstream = https.request({ host: "127.0.0.1", port: 18443, agent, path: req.url, method: req.method, headers });
    upstream.on("error", () => { if (res?.headersSent) res.destroy(); else fail(502); });
    upstream.on("response", r => {
      if (!res) {
        console.log("Ingress refused WebSocket upgrade", r.statusCode);
        r.resume();
        return fail(502);
      }
      if (r.statusCode! >= 500) console.log("Ingress HTTP error", r.statusCode);
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    upstream.on("upgrade", (r, remote, extra) => {
      const client = req.socket;
      upgrades++;
      client.write("HTTP/1.1 101 Switching Protocols\r\n");
      for (let i = 0; i < r.rawHeaders.length; i += 2) client.write(r.rawHeaders[i] + ": " + r.rawHeaders[i + 1] + "\r\n");
      client.write("\r\n");
      if (extra.length) client.write(extra);
      if (head?.length) remote.write(head);
      for (const socket of [client, remote]) {
        sockets.add(socket);
        socket.on("error", () => socket.destroy());
        socket.on("close", () => { sockets.delete(socket); client.destroy(); remote.destroy(); });
      }
      remote.pipe(client).pipe(remote);
    });
    if (res) req.pipe(upstream);
    else upstream.end();
  };
  const server = http.createServer((req, res) => void relay(req, res).catch(() => res.destroy()));
  server.on("upgrade", (req, socket, head) => void relay(req, undefined, head).catch(() => socket.destroy()));
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  assert.equal((await fetch(origin)).status, 401);
  return {
    access, origin, get upgrades() { return upgrades; },
    async checkRevoked() {
      assert.equal((await fetch(origin, { headers: { cookie: "fixture=" + access } })).status, 401);
    },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      server.closeAllConnections();
      agent.destroy();
    },
  };
}
