import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { createSubstrateActorSweep } from "../apps/server/src/runtime/substrate/actor-reaper.ts";
import { PrismaActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateActorService } from "../apps/server/src/runtime/substrate/actor-service.ts";
import { SubstrateSessionIdleStore } from "../apps/server/src/runtime/substrate/session-idle-store.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Db = ConstructorParameters<typeof SubstrateSessionIdleStore>[0] & Parameters<typeof truncateAllTables>[0]
  & Parameters<typeof createSubstrateActorSweep>[0] & ConstructorParameters<typeof PrismaActorRunStore>[0] & {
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
    const seedWarning = (warnedAt = now - 6 * minute) => db.$executeRawUnsafe(`UPDATE "SubstrateSessionIdle" SET "checkpointJson" = $1::jsonb WHERE "sessionId" = $2`,
      JSON.stringify({ generation, inputRevision: 0, idleSince: warnedAt - 15 * minute, warnedAt,
        observed: { sequence: 1, at: now - 1000, validUntil: now + minute } }), session.id);
    const seedActor = async (status: "COMPLETED" | "CANCELLED" | "FAILED" = "COMPLETED") => {
      const headSha = "a".repeat(40);
      await db.$transaction(async tx => {
        const review = await tx.substrateReviewReceipt.create({ data: { runId: `review-${owner.sessionId}`,
          taskId: task.id, targetSha: headSha, input: {}, result: { status: "completed" }, managerKey: "fixture-manager-key" } });
        await tx.task.update({ where: { id: task.id }, data: { status, headSha, substrateReviewRunId: review.runId } });
        await tx.substrateActorRun.create({ data: { runId: owner.sessionId, sessionId: owner.sessionId,
          taskId: task.id, actorUid: owner.actorUid, actorName: "fixture-session", atespace: "fixture",
          sessionBootId: generation, targetSha: headSha, templateSpace: "fixture", templateName: "session-fixture",
          templateVersion: "fixture", planHash: "fixture", state: "running" } });
      });
    };
    return { owner, gate, peer, store, task, now, seedActor, seedWarning };
  }

  it("reserves only the exact quiescent Actor and opening with the original warning deadline", async () => {
    const { owner, gate, peer, store, task, now, seedActor, seedWarning } = await fixture();
    await seedWarning(now - 4 * minute);
    await expect(gate.reserveSuspension(owner, idle(2), minute)).resolves.toBeUndefined();
    await seedActor();
    await expect(gate.reserveSuspension(owner, { ...idle(2), descendants: "active" }, minute)).resolves.toBeUndefined();
    await expect(peer.reserveSuspension({ ...owner, gitlabUserId: 8 }, idle(2), minute)).resolves.toBeUndefined();
    const reservation = await gate.reserveSuspension(owner, idle(2), minute);
    expect(reservation).toMatchObject({ closeAt: new Date(now + minute), generation, inputRevision: 0 });
    expect(reservation?.reservationId).toBeTruthy();
    expect(await peer.view(owner)).toEqual({ phase: "warning", closeAt: now + minute });
    expect(await peer.acceptInput(owner)).toBeUndefined();
    expect(await peer.claim(owner, "different-generation", minute)).toBe(false);
    expect(await peer.reserveSuspension(owner, idle(3), minute)).toBeUndefined();
    expect((await store.getSession(task.id))?.status).toBe("OPEN");
    const suspension = { ...owner, reservationId: reservation!.reservationId };
    expect(await peer.confirmSuspension({ ...owner, actorUid: "wrong-actor" }, suspension.reservationId, "snapshot-one")).toBe(false);
    expect(await gate.confirmSuspension(owner, suspension.reservationId, "snapshot-one")).toBe(true);
    expect(await peer.confirmSuspension(owner, suspension.reservationId, "other-snapshot")).toBe(false);
    expect(await peer.view(owner)).toEqual({ phase: "warning", closeAt: now + minute });
    expect(await peer.suspension(owner)).toEqual({ reservationId: suspension.reservationId,
      closeAt: new Date(now + minute), snapshotUid: "snapshot-one" });
    expect(await peer.suspension({ ...owner, actorUid: "wrong-actor" })).toBeUndefined();
    expect(await peer.suspension({ ...owner, gitlabUserId: 8 })).toBeUndefined();
    expect(await peer.closeSuspended(suspension)).toBe(false);
    const runs = new PrismaActorRunStore(other);
    const actor = { metadata: { name: "fixture-session", atespace: "fixture", uid: owner.actorUid, version: "1" },
      actorTemplate: { name: "session-fixture", atespace: "fixture" }, status: { state: 4, assignedNode: "" } };
    let exists = true;
    const deleteActor = vi.fn(async () => actor), resumeActor = vi.fn(), onError = vi.fn();
    const service = new SubstrateActorService(runs, {
      getActor: async () => exists ? actor : undefined, deleteActor, resumeActor,
      createActor: vi.fn(), getActorEgressPolicy: vi.fn(), createActorEgressPolicy: vi.fn(),
    });
    const sweep = createSubstrateActorSweep(other, service, "fixture", onError);
    const signal = new AbortController().signal;
    await sweep(signal);
    expect(deleteActor).not.toHaveBeenCalled();
    expect(await peer.suspension(owner)).toMatchObject({ closeAt: reservation!.closeAt, snapshotUid: "snapshot-one" });
    await db.$executeRawUnsafe(`UPDATE "SubstrateSessionIdle" SET "suspendCloseAt" = $1 WHERE "sessionId" = $2`,
      new Date(now - minute), owner.sessionId);
    expect(await peer.closeSuspended({ ...suspension, reservationId: "old-reservation" })).toBe(false);
    expect(await gate.pendingSuspensions("other")).toHaveLength(0);
    expect(await gate.pendingSuspensions("fixture")).toContainEqual(expect.objectContaining({
      sessionId: owner.sessionId, reservationId: suspension.reservationId, snapshotUid: "snapshot-one",
    }));
    expect(await gate.closeSuspended(suspension)).toBe(true);
    expect(await peer.closeSuspended(suspension)).toBe(false);
    expect((await store.getSession(task.id))?.status).toBe("CLOSED");
    expect(await peer.beginSuspendedWake(suspension, minute)).toBeUndefined();
    expect(await gate.pendingSuspensions("fixture")).toEqual([]);
    await sweep(signal);
    expect(deleteActor).toHaveBeenCalledWith(actor.metadata, signal);
    // An acknowledged delete is not a release until the control plane reports absence.
    expect((await runs.get(owner.sessionId))?.progress.state).toBe("cleanup");
    exists = false;
    await sweep(signal);
    await sweep(signal);
    expect((await runs.get(owner.sessionId))?.progress.state).toBe("released");
    expect(deleteActor).toHaveBeenCalledTimes(1);
    expect(resumeActor).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    const timing = await db.$transaction(async tx => {
      const idleRow = await tx.substrateSessionIdle.findUniqueOrThrow({ where: { sessionId: owner.sessionId } });
      const run = await tx.substrateActorRun.findUniqueOrThrow({ where: { runId: owner.sessionId } });
      return { openedAt: idleRow.openedAt, observerReleasedAt: idleRow.runClaimUntil, actorReleasedAt: run.updatedAt };
    });
    console.info("Synthetic suspended Session (advanced idle deadline, simulated Control)", timing);
  });

  it.each([true, false])("recovers only an expired observer on a matching boot (reserved=%s)", async reserved => {
    const { owner, gate, peer, seedWarning, seedActor, now } = await fixture();
    await seedActor();
    await seedWarning(now - 4 * minute);
    const reservation = reserved ? await gate.reserveSuspension(owner, idle(2), minute) : undefined;
    if (reserved) expect(reservation).toBeDefined();
    const stale = { ...owner, reservationId: reservation?.reservationId ?? null };
    expect(await peer.detachedObservers("fixture")).toHaveLength(0);
    expect(await peer.recoverObserver(stale, idle(3))).toBeUndefined();
    await db.$executeRawUnsafe(`UPDATE "SubstrateSessionIdle" SET "runClaimUntil" = $1 WHERE "sessionId" = $2`,
      new Date(now - minute), owner.sessionId);
    expect(await peer.detachedObservers("fixture")).toContainEqual(expect.objectContaining(stale));
    expect(await peer.recoverObserver(stale, { ...idle(3), generation: "stale" })).toBeUndefined();
    expect(await peer.recoverObserver(stale, idle(3, 4))).toBeUndefined();
    expect(await peer.recoverObserver({ ...stale, reservationId: "wrong" }, idle(3))).toBeUndefined();
    const recovered = await gate.recoverObserver(stale, { ...idle(3), descendants: "active" });
    expect(recovered).toBeDefined();
    expect(await peer.recoverObserver(stale, idle(4))).toBeUndefined();
    expect(await gate.suspension(owner)).toBeUndefined();
    expect(await gate.view(owner)).toEqual({ phase: "unconfirmed-or-active" });
    expect(await gate.closeWhenIdle(recovered!, idle(4), minute)).toBe(false);
    expect(await gate.view(owner)).toMatchObject({ phase: "waiting" });
    const attached = { ...owner, runOwner: "new-browser" };
    expect(await peer.claim(attached, generation, minute)).toBe(true);
    expect(await gate.claim(recovered!, generation, minute)).toBe(false);
    expect(await gate.closeWhenIdle(recovered!, idle(5), minute)).toBeUndefined();
    expect(await peer.acceptInput(attached)).toBe(1);
  });

  it("fences concurrent wakes and keeps the deadline after the exact Actor boots again", async () => {
    const { owner, gate, peer, now, seedWarning, seedActor } = await fixture();
    await seedWarning(now - 4 * minute);
    await seedActor();
    const reservation = await gate.reserveSuspension(owner, idle(2), minute);
    const suspension = { ...owner, reservationId: reservation!.reservationId };
    expect(await gate.beginSuspendedWake(suspension, minute)).toBeUndefined();
    expect(await gate.confirmSuspension(owner, suspension.reservationId, "owned-snapshot")).toBe(true);
    expect(await peer.beginSuspendedWake({ ...suspension, actorUid: "replacement" }, minute)).toBeUndefined();
    const competing = await Promise.all([gate.beginSuspendedWake(suspension, minute), peer.beginSuspendedWake(suspension, minute)]);
    const admitted = competing.filter(wake => wake !== undefined);
    expect(admitted).toHaveLength(1);
    const [wake] = admitted;
    expect(wake?.snapshotUid).toBe("owned-snapshot");
    expect(await gate.ownsWake(wake!)).toBe(true);
    expect(await gate.ownsWake({ ...wake!, wakeOwner: "other" })).toBe(false);
    expect(await gate.completeSuspendedWake(wake!, idle(3), minute)).toBe(false);
    const boot = "resumed-boot";
    await db.$transaction(tx => tx.substrateActorRun.update({ where: { runId: owner.sessionId }, data: { sessionBootId: boot } }));
    const observation = { ...idle(1), generation: boot };
    expect(await peer.completeSuspendedWake({ ...wake!, snapshotUid: "stale-snapshot" }, observation, minute)).toBe(false);
    expect(await gate.completeSuspendedWake(wake!, { ...observation, descendants: "unknown" }, minute)).toBe(false);
    expect(await gate.completeSuspendedWake(wake!, observation, minute)).toBe(true);
    expect(await peer.ownsWake(wake!)).toBe(false);
    expect(await peer.completeSuspendedWake(wake!, observation, minute)).toBe(false);
    expect(await peer.view(owner)).toEqual({ phase: "warning", closeAt: now + minute });
    expect(await gate.acceptInput({ ...owner, runOwner: wake!.wakeOwner })).toBe(1);
    expect(await peer.view(owner)).toEqual({ phase: "unconfirmed-or-active" });
  });

  it("keeps user close terminal even when the previous checkpoint arrives late", async () => {
    const { owner, gate, peer, now, store, seedWarning, seedActor } = await fixture();
    await seedActor();
    await seedWarning(now - 4 * minute);
    const reservation = await gate.reserveSuspension(owner, idle(2), minute);
    expect(reservation).toBeDefined();
    const suspension = { ...owner, reservationId: reservation!.reservationId };
    expect(await store.closeSession(owner.taskId, owner.sessionId, owner.gitlabUserId)).toMatchObject({ status: "CLOSED" });
    expect(await gate.confirmSuspension(owner, suspension.reservationId, "late-snapshot")).toBe(false);
    expect(await peer.beginSuspendedWake(suspension, minute)).toBeUndefined();
  });

  it.each(["CANCELLED", "FAILED"] as const)("does not allow a %s task to retain work even if a completed receipt exists", async status => {
    const { owner, gate, now, seedWarning, seedActor } = await fixture();
    await seedActor(status);
    await seedWarning(now - 4 * minute);
    expect(await gate.reserveSuspension(owner, idle(2), minute)).toBeUndefined();
  });

  it("rejects other actors, owners and openings while two replicas see the same warning", async () => {
    const { owner, gate, peer, now, seedWarning } = await fixture();
    await seedWarning();
    expect(await peer.view(owner)).toEqual({ phase: "warning", closeAt: now - minute });
    expect(await peer.view({ ...owner, gitlabUserId: 8 })).toBeUndefined();
    expect(await peer.acceptInput({ ...owner, actorUid: "other-actor" })).toBeUndefined();
    expect(await peer.acceptInput({ ...owner, openedAt: new Date(now - minute).toISOString() })).toBeUndefined();
    expect(await peer.claim({ ...owner, runOwner: "other-replica" }, generation, minute)).toBe(false);
    expect(await peer.closeWhenIdle({ ...owner, runOwner: "other-replica" }, idle(2), minute)).toBeUndefined();
    expect(await gate.view(owner)).toEqual(await peer.view(owner));
  });

  it("does not close using an observation captured before an accepted input", async () => {
    const { owner, gate, peer, store, task, seedWarning } = await fixture();
    await seedWarning();
    expect(await peer.acceptInput(owner)).toBe(1);
    expect(await gate.closeWhenIdle(owner, idle(2), minute)).toBe(false);
    expect((await gate.observe(owner, idle(3, 1), minute))?.phase).toBe("waiting");
    expect((await store.getSession(task.id))?.status).toBe("OPEN");
  });

  it("closes one time under two replicas and rejects input against the closed opening", async () => {
    const { owner, gate, peer, store, task, seedWarning } = await fixture();
    await seedWarning();
    const close = await Promise.all([gate.closeWhenIdle(owner, idle(2), minute),
      peer.closeWhenIdle(owner, idle(2), minute)]);
    expect(close.filter(Boolean)).toEqual([true]);
    expect((await store.getSession(task.id))?.status).toBe("CLOSED");
    expect(await gate.acceptInput(owner)).toBeUndefined();
  });
});
