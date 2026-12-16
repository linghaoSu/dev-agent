import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { registerTestIpIntake } from "../../../apps/server/src/runtime/substrate/test-ip-intake.ts";

type Receiver = Parameters<typeof registerTestIpIntake>;
const privateIp = "172.16.246.71";
const publicIp = "93.184.216.34";

async function testCertificate() {
  const dir = await mkdtemp(join(tmpdir(), "preview-tls-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=fixture",
      "-addext", "subjectAltName=DNS:unrelated.invalid", "-keyout", "key.pem", "-out", "cert.pem"], { cwd: dir, stdio: "ignore" });
    return { key: await readFile(join(dir, "key.pem")), cert: await readFile(join(dir, "cert.pem")) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// Use the default deployment policy. Only the final sockets are replaced:
// neither public nor private traffic leaves the isolated test environment.
export async function testApiFixture(receiver: Receiver[0], db: Receiver[1], verify: Receiver[2], taskId: string) {
  const origins = ["http://*.fixture.test:*", "http://" + publicIp + ":8080", "https://" + privateIp + ":31212", "https://" + publicIp + ":8443"];
  const project = { id: 1, pathWithNamespace: "sample/project" };
  await db.projectTestEgress.create({ data: { projectId: project.id, origins: [...origins].reverse() } });
  registerTestIpIntake(receiver, db, verify, { project, reserved: [] });
  const hits: string[] = [];
  const handler = (scheme: string): http.RequestListener => (req, res) => {
    hits.push(scheme + req.url);
    res.writeHead(200, { "access-control-allow-origin": "http://127.0.0.1:4173", "content-type": "text/plain" });
    res.end(req.url);
  };
  const tls = await testCertificate();
  const plain = http.createServer(handler("http"));
  const secure = https.createServer(tls, handler("https"));
  onTestFinished(() => {
    for (const server of [plain, secure]) {
      server.closeAllConnections();
      server.close();
    }
  });
  await Promise.all([plain, secure].map(server => once(server.listen(0, "127.0.0.1"), "listening")));
  const address = plain.address(), peer = secure.address();
  if (!address || typeof address === "string" || !peer || typeof peer === "string") throw new Error("Missing fixture port");
  const dial = http.request.bind(http), dialTls = https.request.bind(https);
  const socket = vi.spyOn(http, "request").mockImplementation(((options: http.RequestOptions, receive: (r: http.IncomingMessage) => void) => {
    if (options.hostname !== publicIp || options.port !== 8080 || options.agent !== false) throw new Error("Unexpected destination");
    return dial({ ...options, hostname: "127.0.0.1", port: address.port }, receive);
  }) as typeof http.request);
  const tlsChecks: Array<[string, boolean | undefined]> = [];
  const tlsSocket = vi.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, receive: (r: http.IncomingMessage) => void) => {
    const approved = (options.hostname === privateIp && options.port === 31212) ||
      (options.hostname === publicIp && options.port === 8443);
    if (!approved || options.agent !== false) throw new Error("Unexpected TLS destination");
    tlsChecks.push([options.hostname!, options.rejectUnauthorized]);
    // The same self-signed certificate has no matching IP SAN. Preserve the real
    // TLS decision, without installing a test CA or changing the process defaults.
    return dialTls({ ...options, hostname: "127.0.0.1", port: peer.port }, receive);
  }) as typeof https.request);
  onTestFinished(() => {
    socket.mockRestore();
    tlsSocket.mockRestore();
  });
  return {
    origins,
    async lease(active: boolean) {
      await db.task.update({ where: { id: taskId }, data: { runClaimUntil: active ? new Date("2100-01-01") : new Date(0) } });
    },
    check() {
      expect(tlsChecks).toEqual([[privateIp, false], [privateIp, false], [publicIp, true], [publicIp, true]]);
      expect(hits).toEqual(["https/direct?q=1", "http/direct?q=2", "https/proxied?q=3", "http/proxied?q=4"]);
      console.log("Verified signed Manager IP relay for Chromium, local dev proxy and expired review lease with private self-signed HTTPS accepted and public TLS rejected without deployment CIDRs");
    },
  };
}

export type TestApiFixture = Awaited<ReturnType<typeof testApiFixture>>;
