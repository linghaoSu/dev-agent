import { createHash, randomUUID } from "node:crypto";
import IORedis from "../apps/server/node_modules/ioredis";
import { describe, expect, it } from "vitest";
import type { Task } from "../packages/shared/src/index.ts";
import type { AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { CliPairingService, createCliPairingStorage } from "../apps/server/src/http/cli-pairing.ts";

// Explicit loopback test Redis only. No container start, FLUSH or shared-key scan.
const testUrl = process.env.CLI_PAIRING_TEST_REDIS_URL;
describe.skipIf(!testUrl)("CLI pairing Redis replicas", () => {
  it("shares approval and atomically consumes one grant across independent Redis clients", async () => {
    const url = new URL(testUrl!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password) throw new Error("CLI_PAIRING_TEST_REDIS_URL must be an unauthenticated loopback test Redis");
    const prefix = `ci-agent:cli-watch:{test-${randomUUID()}}:v1`;
    const storageA = createCliPairingStorage(testUrl!, prefix), storageB = createCliPairingStorage(testUrl!, prefix);
    const a = (storageA as unknown as { redis: IORedis }).redis;
    const b = (storageB as unknown as { redis: IORedis }).redis;
    const keys = new Set([`${prefix}:rate:`, `${prefix}:rate-task:redis-test-task`]);
    try {
      const user: AuthenticatedGitLabUser = { id: 42, username: "test-reader", scopes: ["read_api"], accessToken: "synthetic-not-exported", accessTokenExpiresAt: "2099-01-01T00:00:00Z" };
      const task = { id: "redis-test-task", project: { id: 17, pathWithNamespace: "test/project" } } as Task;
      let accessLevel: number | "unavailable" = 20;
      const auth = { enabled: true, authenticateUserId: async () => user, projectAccessLevel: async () => accessLevel };
      const make = (storage: typeof storageA) => new CliPairingService({ publicBaseUrl: "http://localhost:8787", auth, getTask: async () => task, storage });
      const first = make(storageA), second = make(storageB);
      const pairing = await first.create(task.id);
      keys.add(`${prefix}:pairing:${pairing.pairingId}`);
      const browser = await second.beginApproval(pairing.pairingId, user);
      const approvals = await Promise.allSettled([first.approve(pairing.pairingId, browser.csrfToken, user, "http://localhost:8787"), second.approve(pairing.pairingId, browser.csrfToken, user, "http://localhost:8787")]);
      expect(approvals.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const polls = await Promise.allSettled([first.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`), second.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)]);
      expect(polls.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const issued = polls.find((r) => r.status === "fulfilled");
      if (issued?.status !== "fulfilled" || issued.value.status !== "approved") throw new Error("No approved grant");
      const grantHash = createHash("sha256").update(issued.value.watchGrant).digest("hex");
      keys.add(`${prefix}:grant:${grantHash}`);
      expect(await first.authenticateWatch(task.id, `Bearer ${issued.value.watchGrant}`)).toBe(task);
      expect(await second.authenticateWatch(task.id, `Bearer ${issued.value.watchGrant}`)).toBe(task);
      expect(await a.pttl(`${prefix}:grant:${grantHash}`)).toBeGreaterThan(0);
      const persisted = (await b.get(`${prefix}:grant:${grantHash}`))!;
      expect(persisted).not.toContain(issued.value.watchGrant);
      expect(persisted).not.toContain(user.accessToken);
      accessLevel = "unavailable";
      await expect(second.authenticateWatch(task.id, `Bearer ${issued.value.watchGrant}`)).rejects.toMatchObject({ statusCode: 503, message: "CLI watch authorization unavailable" });
      expect(await a.get(`${prefix}:grant:${grantHash}`)).toBe(persisted);
      accessLevel = 20;
      expect(await first.authenticateWatch(task.id, `Bearer ${issued.value.watchGrant}`)).toBe(task);
      await expect(second.poll(pairing.pairingId, `Bearer ${pairing.pollSecret}`)).rejects.toMatchObject({ statusCode: 410 });
      const serverId = (await b.info("server")).match(/^run_id:(.+)$/m)?.[1];
      const clientId = String(await a.call("CLIENT", "ID"));
      const reconnected = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Own Redis client did not reconnect")), 5_000);
        a.once("ready", () => { clearTimeout(timer); resolve(); });
      });
      // Close only this test client's TCP connection; keep server and TTL grant.
      await b.call("CLIENT", "KILL", "ID", clientId, "SKIPME", "yes");
      await reconnected;
      expect((await b.info("server")).match(/^run_id:(.+)$/m)?.[1]).toBe(serverId);
      expect(await first.authenticateWatch(task.id, `Bearer ${issued.value.watchGrant}`)).toBe(task);
      expect(await a.get(`${prefix}:grant:${grantHash}`)).toBe(persisted);
      expect(await a.pttl(`${prefix}:grant:${grantHash}`)).toBeGreaterThan(0);
      await a.pexpire(`${prefix}:grant:${grantHash}`, 0);
      await expect(second.authenticateWatch(task.id, `Bearer ${issued.value.watchGrant}`)).rejects.toMatchObject({ statusCode: 401 });
    } finally {
      // Exact keys from this test's random namespace, never keys from another run.
      try { await b.del(...keys); } finally { await Promise.all([storageA.close(), storageB.close()]); }
    }
  });
});
