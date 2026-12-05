import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerExecutionCheckpoint } from "../packages/shared/src/types.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { axSessionSandboxName, claimAxSessionRuntime, ownedAxSessionRuntime, renewAxSessionRuntime } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

/**
 * AX Session leases and expiry are judged by PostgreSQL's clock_timestamp(),
 * never by the server process clock: replicas with skewed clocks must agree on
 * who owns a Session and whether it is still open. The app clock is skewed with
 * a Date.now spy that keeps advancing; the database clock is the reference.
 */
const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type PrismaClient = Parameters<typeof claimAxSessionRuntime>[0];
type TestPrismaClient = PrismaClient & { $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number> };

integration("AX Session runtime lease uses the database clock", () => {
  let databaseUrl: string;
  let db: TestPrismaClient;
  let openClient: TestPrismaClient | undefined;

  beforeAll(async () => {
    const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "ax_session_runtime_clock");
    await resetPrismaDatabase(url);
    databaseUrl = url;
  }, 120_000);

  beforeEach(async () => {
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    openClient = db;
    await truncateAllTables(db);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const client = openClient;
    openClient = undefined;
    await client?.$disconnect();
  });

  function skewAppClock(offsetMs: number) {
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
  }

  async function databaseNow(): Promise<Date> {
    const rows = await db.$queryRawUnsafe<Array<{ now: Date }>>("SELECT clock_timestamp() AS now");
    return rows[0]!.now;
  }

  /** Offsets are relative to the database clock. */
  async function fixture() {
    const store = new PrismaTaskStore(db as never);
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/session" }, payload: {} });
    const session = await store.createSession(task.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
    await store.bindSessionUser(task.id, 7, "alice");
    const identity = { taskId: task.id, sessionId: session.id, gitlabUserId: 7 };
    const prepared: RunnerExecutionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
      execution: { task: { name: axSessionSandboxName(session.id, 7), atespace: "ci-agent-validation" }, executionId: "session-exec-1", requestHash: "a".repeat(64),
        requestPath: "/workspace/private/input/request.json", directory: "/workspace/private/execution" } };
    const setSessionExpiry = (offsetMs: number) => db.$executeRawUnsafe(
      `UPDATE "AgentSession" SET "expiresAt" = clock_timestamp() + ($1::int * interval '1 millisecond') WHERE id = $2`, offsetMs, session.id);
    const setLease = (offsetMs: number) => db.$executeRawUnsafe(
      `UPDATE "AxSessionRuntime" SET "runClaimUntil" = clock_timestamp() + ($1::int * interval '1 millisecond') WHERE "sessionId" = $2`, offsetMs, session.id);
    const lease = async () => (await db.axSessionRuntime.findUnique({ where: { sessionId: session.id } }))!;
    return { identity, prepared, setSessionExpiry, setLease, lease };
  }

  it("refuses to claim a Session the database has expired, even when the app clock lags", async () => {
    const f = await fixture();
    await f.setSessionExpiry(-5_000);
    skewAppClock(-10 * 60_000);
    await expect(claimAxSessionRuntime(db, { ...f.identity, prepared: f.prepared })).rejects.toThrow("open session");
    vi.restoreAllMocks();
    expect(await db.axSessionRuntime.findUnique({ where: { sessionId: f.identity.sessionId } })).toBeNull();
  });

  it("claims a Session the database still has open and dates the lease from the database clock, even when the app clock runs ahead", async () => {
    const f = await fixture();
    await f.setSessionExpiry(60_000);
    skewAppClock(10 * 60_000);
    const before = await databaseNow();
    const row = await claimAxSessionRuntime(db, { ...f.identity, prepared: f.prepared });
    const after = await databaseNow();
    expect(row).toBeDefined();
    // 60s lease from the database's now, not from the app clock 10 minutes ahead.
    expect(row!.runClaimUntil.getTime()).toBeGreaterThanOrEqual(before.getTime() + 60_000);
    expect(row!.runClaimUntil.getTime()).toBeLessThanOrEqual(after.getTime() + 60_000);
  });

  it("does not steal a lease the database still considers live, even when the app clock runs ahead", async () => {
    const f = await fixture();
    await f.setSessionExpiry(5 * 60_000);
    const first = (await claimAxSessionRuntime(db, { ...f.identity, prepared: f.prepared }))!;
    skewAppClock(10 * 60_000);
    expect(await claimAxSessionRuntime(db, f.identity)).toBeUndefined();
    expect((await f.lease()).runOwner).toBe(first.runOwner);
  });

  it("reclaims a lease the database has expired, even when the app clock lags", async () => {
    const f = await fixture();
    await f.setSessionExpiry(5 * 60_000);
    const first = (await claimAxSessionRuntime(db, { ...f.identity, prepared: f.prepared }))!;
    await f.setLease(-5_000);
    skewAppClock(-10 * 60_000);
    const second = await claimAxSessionRuntime(db, f.identity);
    expect(second?.runOwner).toBeDefined();
    expect(second!.runOwner).not.toBe(first.runOwner);
  });

  it("rejects the owner once the database says its lease expired, even when the app clock lags", async () => {
    const f = await fixture();
    await f.setSessionExpiry(5 * 60_000);
    const row = (await claimAxSessionRuntime(db, { ...f.identity, prepared: f.prepared }))!;
    const owner = { ...f.identity, runOwner: row.runOwner };
    await f.setLease(-5_000);
    skewAppClock(-10 * 60_000);
    await expect(ownedAxSessionRuntime(db, owner)).rejects.toThrow("live runtime claim");
    await expect(renewAxSessionRuntime(db, owner)).rejects.toThrow("live runtime claim");
  });

  it("renews from the database clock and reports Session liveness by it, whatever the app clock says", async () => {
    const f = await fixture();
    await f.setSessionExpiry(30_000);
    const row = (await claimAxSessionRuntime(db, { ...f.identity, prepared: f.prepared }))!;
    const owner = { ...f.identity, runOwner: row.runOwner };
    skewAppClock(10 * 60_000);
    const before = await databaseNow();
    expect(await renewAxSessionRuntime(db, owner)).toBe(true);
    const after = await databaseNow();
    const renewed = await f.lease();
    expect(renewed.runClaimUntil.getTime()).toBeGreaterThanOrEqual(before.getTime() + 60_000);
    expect(renewed.runClaimUntil.getTime()).toBeLessThanOrEqual(after.getTime() + 60_000);
    // The database closes the Session while the app clock lags: renewal keeps the
    // cleanup lease but reports the Session as no longer open.
    vi.restoreAllMocks();
    await f.setSessionExpiry(-5_000);
    skewAppClock(-10 * 60_000);
    expect(await renewAxSessionRuntime(db, owner)).toBe(false);
  });
});
