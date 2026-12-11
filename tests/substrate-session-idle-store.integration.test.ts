import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { SubstrateSessionIdleStore } from "../apps/server/src/runtime/substrate/session-idle-store.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Db = ConstructorParameters<typeof SubstrateSessionIdleStore>[0] & Parameters<typeof truncateAllTables>[0] & {
  $queryRawUnsafe<T>(query: string): Promise<T>;
  $executeRawUnsafe(query: string, ...params: unknown[]): Promise<number>;
  $disconnect(): Promise<void>;
};

const minute = 60_000;
const generation = "observer-one";
const idle = (sequence: number, inputRevision = 0) => ({
  sequence, inputRevision, generation, main: "idle" as const, descendants: "idle" as const, pendingInput: false,
});

integration("Substrate idle close against the owned Session", () => {
  let url: string;
  let db: Db, other: Db;
  beforeAll(async () => {
    url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "sub_session_idle");
    await resetPrismaDatabase(url);
  }, 120_000);
  beforeEach(async () => {
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    db = new PrismaClient({ datasources: { db: { url } } });
    other = new PrismaClient({ datasources: { db: { url } } });
    await truncateAllTables(db);
  });
  afterEach(async () => {
    await Promise.all([db?.$disconnect(), other?.$disconnect()]);
  });

  async function fixture() {
    const store = new PrismaTaskStore(db as never);
    const gate = new SubstrateSessionIdleStore(db), peer = new SubstrateSessionIdleStore(other);
    const [clock] = await db.$queryRawUnsafe<Array<{ now: Date }>>(`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`);
    const now = clock!.now.getTime();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 42, pathWithNamespace: "test/session" }, payload: {} });
    const session = await store.createSession(task.id, "codex", undefined, new Date(now + 3 * minute).toISOString());
    await store.bindSessionUser(task.id, 7, "fixture");
    const owner = { taskId: task.id, sessionId: session.id, openedAt: session.createdAt, gitlabUserId: 7, actorUid: "actor-one", runOwner: "replica-one" };
    expect(await gate.claim(owner, generation, 2 * minute)).toBe(true);
    const seedWarning = () => db.$executeRawUnsafe(`UPDATE "SubstrateSessionIdle" SET "checkpointJson" = $1::jsonb WHERE "sessionId" = $2`,
      JSON.stringify({ generation, inputRevision: 0, idleSince: now - 21 * minute, warnedAt: now - 6 * minute,
        observed: { sequence: 1, at: now - 1000, validUntil: now + minute } }), session.id);
    return { owner, gate, peer, store, task, now, seedWarning };
  }

  it("rejects other actors, owners and openings while two replicas see the same warning", async () => {
    const { owner, gate, peer, now, seedWarning } = await fixture();
    await seedWarning();
    expect(await peer.view(owner)).toEqual({ phase: "warning", closeAt: now - minute });
    expect(await peer.view({ ...owner, gitlabUserId: 8 })).toBeUndefined();
    expect(await peer.acceptInput({ ...owner, actorUid: "other-actor" })).toBeUndefined();
    expect(await peer.acceptInput({ ...owner, openedAt: new Date(now - minute).toISOString() })).toBeUndefined();
    expect(await peer.claim({ ...owner, runOwner: "other-replica" }, generation, minute)).toBe(false);
    expect(await peer.closeWhenIdle({ ...owner, runOwner: "other-replica" }, idle(2), now + minute)).toBeUndefined();
    expect(await gate.view(owner)).toEqual(await peer.view(owner));
  });

  it("does not close using an observation captured before an accepted input", async () => {
    const { owner, gate, peer, store, task, now, seedWarning } = await fixture();
    await seedWarning();
    expect(await peer.acceptInput(owner)).toBe(1);
    expect(await gate.closeWhenIdle(owner, idle(2), now + minute)).toBe(false);
    expect((await gate.observe(owner, idle(3, 1), now + minute))?.phase).toBe("waiting");
    expect((await store.getSession(task.id))?.status).toBe("OPEN");
  });

  it("closes one time under two replicas and rejects input against the closed opening", async () => {
    const { owner, gate, peer, store, task, now, seedWarning } = await fixture();
    await seedWarning();
    const close = await Promise.all([gate.closeWhenIdle(owner, idle(2), now + minute),
      peer.closeWhenIdle(owner, idle(2), now + minute)]);
    expect(close.filter(Boolean)).toEqual([true]);
    expect((await store.getSession(task.id))?.status).toBe("CLOSED");
    expect(await gate.acceptInput(owner)).toBeUndefined();
  });
});
