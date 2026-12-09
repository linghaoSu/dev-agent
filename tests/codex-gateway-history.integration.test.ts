import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { acquireAxCredentialReservation } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { CodexGatewayHistory } from "../apps/server/src/runtime/docker/codex-gateway-history.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

type PrismaClient = Parameters<typeof acquireAxCredentialReservation>[0] & Parameters<typeof truncateAllTables>[0];

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const unmounted = async () => [];
const cutoff = () => new Date(Date.now() - 24 * 60 * 60 * 1000);
const absent = (home: string) => expect(stat(home)).rejects.toMatchObject({ code: "ENOENT" });

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

integration("Codex gateway history across PostgreSQL connections", () => {
  let first: PrismaClient;
  let second: PrismaClient;
  let history: CodexGatewayHistory;
  let other: CodexGatewayHistory;
  let databaseUrl: string;
  let root: string;

  beforeAll(async () => {
    databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "codex_gateway_history");
    await resetPrismaDatabase(databaseUrl);
  }, 120_000);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "codex-gateway-history-"));
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    first = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    second = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await truncateAllTables(first);
    history = new CodexGatewayHistory(first, root, "/docker-host/credentials");
    other = new CodexGatewayHistory(second, root, "/docker-host/credentials");
  });

  afterEach(async () => {
    await Promise.all([first?.$disconnect(), second?.$disconnect(), rm(root, { recursive: true, force: true })]);
  });

  async function task(id: string, options: { projectId?: number; iid?: number; generation?: number; issueIid?: number } = {}) {
    await first.task.create({ data: {
      id, agent: "codex", trigger: "SLASH_REVIEW", status: "RUNNING", dedupeKey: id, payloadJson: {},
      projectId: options.projectId ?? 1, projectPath: "project/example", mergeRequestIid: options.iid,
      issueIid: options.issueIid, generation: options.generation,
    } });
    return { taskId: id };
  }

  async function key(method = "apikey") {
    return (await first.agentCredential.create({ data: {
      agent: "codex", method, label: "fixture", ownerGitlabUserId: 1, ownerUsername: "owner",
    } })).id;
  }

  async function age(home: string) {
    await first.codexGatewayHistoryGeneration.update({
      where: { id: path.basename(home) }, data: { lastUsedAt: new Date(0) },
    });
  }

  async function waitForDatabaseLock() {
    for (let i = 0; i < 150; i += 1) {
      const [row] = await first.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      ) AS waiting`;
      if (row?.waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Expected a PostgreSQL advisory lock waiter");
  }

  it.each(["apikey", "chatgpt_oauth", "oauth"])("shares %s history only within the same credential and business scope", async (method) => {
    const credential = await key(method);
    expect(await history.prepare(credential, await task("no-target"))).toBeUndefined();
    expect(await readdir(root)).toEqual([]);
    const firstOwner = await task("mr-one", { iid: 5 });
    const secondOwner = await task("mr-next", { iid: 5, generation: 1 });
    const [original, same] = await Promise.all([history.prepare(credential, firstOwner), other.prepare(credential, secondOwner)]);
    expect(original).toBeDefined();
    expect(same).toBeDefined();
    if (!original || !same) throw new Error("Expected a shared MR history generation");
    expect(same.home).toBe(original.home);
    expect(same.sessionsHostPath).toBe(path.join("/docker-host/credentials", path.relative(root, original.home), "sessions"));
    for (const different of [
      await history.prepare(credential, await task("new-generation", { iid: 5, generation: 2 })),
      await history.prepare(credential, await task("other-project", { iid: 5, projectId: 2 })),
      await history.prepare(credential, await task("issue", { issueIid: 5 })),
      await history.prepare(await key(method), await task("other-key", { iid: 5 })),
    ]) {
      expect(different).toBeDefined();
      expect(different?.home).not.toBe(original.home);
    }
    expect(await readdir(path.join(original.home, "sessions"))).toEqual([]);
  });

  it("keeps a durable pin until Docker reports a mount, and protects it thereafter while mounted", async () => {
    const requestedKey = await key();
    const pin = (await history.prepare(requestedKey, await task("start-pending", { iid: 3 })))!;
    await age(pin.home);
    await other.retire(cutoff(), unmounted, 3);
    expect((await stat(pin.home)).isDirectory()).toBe(true);
    await expect(pin.release({ kind: "mounted", mounts: unmounted })).rejects.toThrow("mount is not visible");
    const mounted = async () => [pin.sessionsHostPath];
    await pin.release({ kind: "mounted", mounts: mounted });
    await other.retire(cutoff(), mounted, 3);
    expect((await stat(pin.home)).isDirectory()).toBe(true);
    await other.retire(cutoff(), unmounted, 3);
    await absent(pin.home);
  });

  it("serializes a concurrent retention decision and preparation even before a Docker mount exists", async () => {
    const requestedKey = await key(), owner = await task("run", { iid: 4 });
    const previous = (await history.prepare(requestedKey, owner))!;
    await previous.release({ kind: "stopped" });
    await age(previous.home);
    await writeFile(path.join(previous.home, "sessions", "retired.jsonl"), "previous");
    const inspect = gate(), inspected = gate();
    const retirement = history.retire(cutoff(), async () => {
      inspected.release();
      await inspect.promise;
      return [];
    }, 1);
    await inspected.promise;
    const concurrent = other.prepare(requestedKey, owner);
    try {
      await waitForDatabaseLock();
    } finally {
      inspect.release();
      await retirement;
    }
    const fresh = (await concurrent)!;
    expect(fresh.home).not.toBe(previous.home);
    await absent(previous.home);
    expect(await readdir(path.join(fresh.home, "sessions"))).toEqual([]);
    await age(fresh.home);
    await history.retire(cutoff(), unmounted, 1);
    expect((await stat(fresh.home)).isDirectory()).toBe(true);
  });

  it("an expired inspect transaction cannot delete the history a second process prepares", async () => {
    const requestedKey = await key(), owner = await task("timeout", { iid: 8 });
    const previous = (await history.prepare(requestedKey, owner))!;
    await previous.release({ kind: "stopped" });
    await age(previous.home);
    await writeFile(path.join(previous.home, "sessions", "preserved.jsonl"), "history");
    const inspect = gate(), entered = gate();
    const timed = new CodexGatewayHistory(first, root, "/docker-host/credentials", { timeout: 1_000 });
    const retiring = timed.retire(cutoff(), async () => {
      entered.release();
      await inspect.promise;
      return [];
    }, 1);
    const failure = expect(retiring).rejects.toThrow();
    await entered.promise;
    try {
      // Only the expiration of the first connection's transaction lets this
      // prepare finish while its Docker inspection callback is still paused.
      const fresh = (await other.prepare(requestedKey, owner))!;
      expect(fresh.home).toBe(previous.home);
      expect(await second.codexGatewayHistoryPin.count({ where: { generationId: path.basename(fresh.home) } })).toBe(1);
    } finally {
      inspect.release();
    }
    await failure;
    expect(await readdir(path.join(previous.home, "sessions"))).toEqual(["preserved.jsonl"]);
  });

  it("does not remove a newly prepared generation when resuming an old physical deletion", async () => {
    const requestedKey = await key(), owner = await task("recreate", { iid: 11 });
    const previous = (await history.prepare(requestedKey, owner))!;
    await previous.release({ kind: "stopped" });
    // A crashed collector already committed retirement but did not remove the directory.
    await first.codexGatewayHistoryGeneration.update({
      where: { id: path.basename(previous.home) }, data: { retiredAt: new Date() },
    });
    const fresh = (await other.prepare(requestedKey, owner))!;
    expect(fresh.home).not.toBe(previous.home);
    await history.retire(cutoff(), unmounted, 1);
    await absent(previous.home);
    expect((await stat(fresh.home)).isDirectory()).toBe(true);
  });

  it("protects an open session after a restart until it closes", async () => {
    const requestedKey = await key();
    const owner = await task("completed-task", { iid: 5 });
    await first.task.update({ where: { id: owner.taskId }, data: { status: "COMPLETED" } });
    const session = await first.agentSession.create({ data: { taskId: owner.taskId, agent: "codex", status: "OPEN", expiresAt: new Date(Date.now() + 60_000) } });
    const pin = (await history.prepare(requestedKey, { ...owner, sessionId: session.id }))!;
    await age(pin.home);
    await other.retire(cutoff(), unmounted, 1);
    expect((await stat(pin.home)).isDirectory()).toBe(true);
    await first.agentSession.update({ where: { id: session.id }, data: { status: "CLOSED" } });
    await other.retire(cutoff(), unmounted, 1);
    await absent(pin.home);
  });

  it("marks deleted credential history and lets the sweep remove only safe scopes", async () => {
    const requestedKey = await key(), anotherKey = await key();
    const owner = await task("owner", { iid: 2 });
    const active = (await history.prepare(requestedKey, owner))!;
    const idle = (await history.prepare(requestedKey, await task("idle", { iid: 3 })))!;
    await idle.release({ kind: "stopped" });
    const unaffected = (await other.prepare(anotherKey, owner))!;
    await expect(history.removeCredential(requestedKey)).rejects.toThrow("requires a deleted credential");
    await first.agentCredential.delete({ where: { id: requestedKey } });
    await history.removeCredential(requestedKey);
    expect(await first.codexGatewayHistoryGeneration.count({
      where: { credentialId: requestedKey, discardWhenIdle: true },
    })).toBe(2);
    await expect(other.prepare(requestedKey, await task("other-scope", { iid: 7 }))).rejects.toThrow("credential is unavailable");
    expect((await stat(idle.home)).isDirectory()).toBe(true);
    await other.retire(cutoff(), unmounted, 10);
    await absent(idle.home);
    expect((await stat(active.home)).isDirectory()).toBe(true);
    expect((await stat(unaffected.home)).isDirectory()).toBe(true);
    await first.task.update({ where: { id: owner.taskId }, data: { status: "COMPLETED" } });
    await other.retire(cutoff(), unmounted, 10);
    await absent(active.home);
    expect((await stat(unaffected.home)).isDirectory()).toBe(true);
  });

  it("sweeps recent history when a committed credential deletion loses its cleanup callback", async () => {
    const requestedKey = await key(), owner = await task("deleted-key", { iid: 5 });
    const historyUse = (await history.prepare(requestedKey, owner))!;
    await historyUse.release({ kind: "stopped" });
    await first.agentCredential.delete({ where: { id: requestedKey } });
    await other.retire(cutoff(), unmounted, 1);
    await absent(historyUse.home);
  });

});
