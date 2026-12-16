import http from "node:http";
import { once } from "node:events";
import { expect, onTestFinished, vi } from "vitest";
import { registerTestIpIntake } from "../../../apps/server/src/runtime/substrate/test-ip-intake.ts";

type Receiver = Parameters<typeof registerTestIpIntake>;

// Use a numeric target from a synthetic deployment range. Replace only the
// final socket address with a loopback HTTP server, never contact a LAN peer.
export async function testApiFixture(receiver: Receiver[0], db: Receiver[1], verify: Receiver[2], taskId: string) {
  const target = "192.168.223.44";
  const origins = ["http://*.fixture.test:*", "http://" + target + ":8111"];
  const project = { id: 1, pathWithNamespace: "sample/project" };
  await db.projectTestEgress.create({ data: { projectId: project.id, origins: [...origins].reverse() } });
  registerTestIpIntake(receiver, db, verify, { project, reserved: [], cidrs: [target + "/32"] });
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url!);
    res.writeHead(200, { "access-control-allow-origin": "http://127.0.0.1:4173", "content-type": "text/plain" });
    res.end(req.url);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const dial = http.request.bind(http);
  const socket = vi.spyOn(http, "request").mockImplementation(((options: http.RequestOptions, receive: (r: http.IncomingMessage) => void) => {
    if (options.hostname !== target || options.port !== 8111 || options.agent !== false) throw new Error("Unexpected destination");
    return dial({ ...options, hostname: "127.0.0.1", port: address.port }, receive);
  }) as typeof http.request);
  onTestFinished(async () => {
    socket.mockRestore();
    server.closeAllConnections();
    server.close();
    await db.projectTestEgress.deleteMany({ where: { projectId: project.id } });
  });
  return {
    origins,
    async lease(active: boolean) {
      await db.task.update({ where: { id: taskId }, data: { runClaimUntil: active ? new Date("2100-01-01") : new Date(0) } });
    },
    check() {
      expect(hits).toEqual(["/direct?q=1", "/proxied?q=2"]);
      console.log("Verified signed Manager IP relay for Chromium, local dev proxy and expired review lease");
    },
  };
}

export type TestApiFixture = Awaited<ReturnType<typeof testApiFixture>>;
