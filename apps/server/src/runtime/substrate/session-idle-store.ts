import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  confirmSessionIdleClose, confirmSessionIdleSuspend, invalidateSessionIdle, observeSessionIdle, recordSessionInput,
  restoreSuspendedSessionWarning, sessionIdleGuardMatches, sessionIdleSuspendGuardMatches, sessionIdleView, startSessionIdle, warnSessionIdle,
  type SessionIdleObservation, type SessionIdleState,
} from "./session-idle.ts";

interface SessionOpening { taskId: string; sessionId: string; openedAt: string; gitlabUserId: number; }
export interface SubstrateIdleOwner extends SessionOpening { actorUid: string; runOwner: string; }
interface SuspensionIdentity extends SessionOpening { actorUid: string; reservationId: string; }
interface SuspensionWake extends SuspensionIdentity { wakeOwner: string; snapshotUid: string; }

const observerPrefix = "detached-idle:";
const checkpoint = z.object({
  generation: z.string().min(1), inputRevision: z.number().int().nonnegative(),
  observed: z.object({ sequence: z.number().int().positive(), at: z.number().int(), validUntil: z.number().int() }).strict().optional(),
  idleSince: z.number().int().optional(), warnedAt: z.number().int().optional(),
}).strict();

async function lockOpening(tx: Prisma.TransactionClient, opening: SessionOpening) {
  // Use the same lock order as Session creation and AX acquisition.
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${opening.taskId} FOR UPDATE`);
  const [session] = await tx.$queryRaw<{ expiresAt: Date }[]>(Prisma.sql`
    SELECT "expiresAt"
    FROM "AgentSession" WHERE id = ${opening.sessionId} AND "taskId" = ${opening.taskId}
      AND "createdAt" = ${new Date(opening.openedAt)} AND "gitlabUserId" = ${opening.gitlabUserId}
      AND (agent = 'codex' OR (agent = 'addon' AND "agentAddon" = 'addon-agy')) AND status = 'OPEN' FOR UPDATE
  `);
  if (!session) return;
  const [clock] = await tx.$queryRaw<{ now: Date }[]>(Prisma.sql`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`);
  return clock && session.expiresAt > clock.now ? { ...session, now: clock.now } : undefined;
}

function checkpointJson(state: SessionIdleState): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(state)) as Prisma.InputJsonObject;
}

async function lockSessionActor(tx: Prisma.TransactionClient, owner: SessionOpening & { actorUid: string }) {
  const [run] = await tx.$queryRaw<{ sessionBootId: string }[]>(Prisma.sql`
    SELECT run."sessionBootId" FROM "SubstrateActorRun" run
    JOIN "Task" task ON task.id = run."taskId" AND task."headSha" = run."targetSha"
    WHERE run."taskId" = ${owner.taskId} AND run."sessionId" = ${owner.sessionId}
      AND run."actorUid" = ${owner.actorUid} AND run.state = 'running' AND task.status = 'COMPLETED'
      AND EXISTS (SELECT 1 FROM "SubstrateReviewReceipt" receipt
        WHERE receipt."taskId" = task.id AND receipt."runId" = task."substrateReviewRunId"
          AND receipt."targetSha" = run."targetSha" AND receipt."managerKey" IS NOT NULL
          AND receipt.result->>'status' = 'completed')
    FOR UPDATE OF run
  `);
  return run;
}

/** Browser input, observer updates and closing share the durable opening lock across replicas. */
export class SubstrateSessionIdleStore {
  constructor(private readonly db: Pick<PrismaClient, "$transaction">) {}

  claim(owner: SubstrateIdleOwner, generation: string, leaseMs: number): Promise<boolean> {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, owner);
      if (!session || !Number.isSafeInteger(leaseMs) || leaseMs <= 0 || !generation) return false;
      const current = await tx.substrateSessionIdle.findUnique({ where: { sessionId: owner.sessionId } });
      const sameOpening = current?.openedAt.toISOString() === owner.openedAt;
      const sameOwner = current?.runOwner === owner.runOwner;
      const foreground = !owner.runOwner.startsWith(observerPrefix);
      if (!foreground && !sameOwner) return false;
      const takeover = foreground && current?.runOwner.startsWith(observerPrefix);
      if (current && sameOpening && (current.actorUid !== owner.actorUid || current.suspendReservation ||
          (!sameOwner && !takeover && current.runClaimUntil > session.now))) return false;
      const previous = current && sameOpening ? checkpoint.parse(current.checkpointJson) : undefined;
      const state = previous?.generation === generation
        ? (sameOwner || takeover) && current && current.runClaimUntil > session.now ? previous : invalidateSessionIdle(previous)
        : startSessionIdle(generation, previous?.inputRevision);
      const data = {
        openedAt: new Date(owner.openedAt), actorUid: owner.actorUid, runOwner: owner.runOwner,
        runClaimUntil: new Date(Math.min(session.expiresAt.getTime(), session.now.getTime() + leaseMs)),
        checkpointJson: checkpointJson(state),
        ...(!sameOpening && { suspendReservation: null, suspendCloseAt: null, suspendSnapshotUid: null }),
      };
      await tx.substrateSessionIdle.upsert({ where: { sessionId: owner.sessionId },
        create: { sessionId: owner.sessionId, ...data }, update: data });
      return true;
    });
  }

  async view(opening: SessionOpening) {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, opening);
      if (!session) return;
      const current = await tx.substrateSessionIdle.findUnique({ where: { sessionId: opening.sessionId } });
      if (!current || current.openedAt.toISOString() !== opening.openedAt) return;
      if (current.suspendSnapshotUid && current.suspendCloseAt) {
        return { phase: "warning" as const, closeAt: current.suspendCloseAt.getTime() };
      }
      if (current.runClaimUntil <= session.now) return;
      return sessionIdleView(checkpoint.parse(current.checkpointJson), session.now.getTime());
    });
  }

  async inputRevision(opening: SessionOpening): Promise<number | undefined> {
    return this.db.$transaction(async tx => {
      if (!await lockOpening(tx, opening)) return;
      const current = await tx.substrateSessionIdle.findUnique({ where: { sessionId: opening.sessionId } });
      return current?.openedAt.toISOString() === opening.openedAt ? checkpoint.parse(current.checkpointJson).inputRevision : 0;
    });
  }

  acceptInput(owner: SubstrateIdleOwner): Promise<number | undefined> {
    return this.update(owner, async (tx, state) => {
      const next = recordSessionInput(state);
      await this.save(tx, owner, next);
      return next.inputRevision;
    });
  }

  invalidate(owner: SubstrateIdleOwner): Promise<void | undefined> {
    return this.update(owner, (tx, state) => this.save(tx, owner, invalidateSessionIdle(state)));
  }

  observe(owner: SubstrateIdleOwner, activity: SessionIdleObservation, observationLeaseMs: number) {
    return this.update(owner, async (tx, state, now) => {
      const confirmed = observeSessionIdle(state, activity, now, now + observationLeaseMs);
      const next = confirmed === state ? state : warnSessionIdle(confirmed, now);
      if (next !== state) await this.save(tx, owner, next);
      return sessionIdleView(next, now);
    });
  }

  closeWhenIdle(owner: SubstrateIdleOwner, activity: SessionIdleObservation, observationLeaseMs: number): Promise<boolean | undefined> {
    return this.update(owner, async (tx, state, now) => {
      const checked = confirmSessionIdleClose(state, activity, now, now + observationLeaseMs);
      if (checked.state !== state) await this.save(tx, owner, checked.state);
      if (!checked.guard || !sessionIdleGuardMatches(checked.state, checked.guard, now)) return false;
      const closed = await tx.agentSession.updateMany({
        where: { id: owner.sessionId, taskId: owner.taskId, createdAt: new Date(owner.openedAt),
          gitlabUserId: owner.gitlabUserId, status: "OPEN" },
        data: { status: "CLOSED", attachTokenHash: null, attachTokenExpiresAt: null, attachTokenUserId: null },
      });
      return closed.count === 1;
    });
  }

  /** Restart only the census after an observer loss or an unstarted suspend RPC. */
  async detachedObservers(atespace: string) {
    const rows = await this.db.$transaction(tx => tx.$queryRaw<(Omit<SubstrateIdleOwner, "openedAt"> & {
      openedAt: Date; actorName: string; reservationId: string | null;
    })[]>(Prisma.sql`
      SELECT run."taskId", idle."sessionId", opening."gitlabUserId", idle."openedAt", idle."actorUid",
        idle."runOwner", run."actorName", idle."suspendReservation" AS "reservationId"
      FROM "SubstrateSessionIdle" idle
      JOIN "SubstrateActorRun" run ON run."sessionId" = idle."sessionId" AND run."actorUid" = idle."actorUid"
      JOIN "AgentSession" opening ON opening.id = idle."sessionId" AND opening."taskId" = run."taskId"
        AND opening."createdAt" = idle."openedAt" AND opening.status = 'OPEN' AND opening."gitlabUserId" > 0
      WHERE run.atespace = ${atespace} AND run.state = 'running' AND idle."suspendSnapshotUid" IS NULL
        AND idle."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC')
        AND opening."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      ORDER BY idle."runClaimUntil" LIMIT 20
    `));
    return rows.map(row => ({ ...row, openedAt: row.openedAt.toISOString() }));
  }

  recoverObserver(owner: SubstrateIdleOwner & { reservationId: string | null }, activity: SessionIdleObservation) {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, owner);
      if (!session) return;
      const idle = await tx.substrateSessionIdle.findUnique({ where: { sessionId: owner.sessionId } });
      if (idle?.openedAt.toISOString() !== owner.openedAt || idle.actorUid !== owner.actorUid ||
          idle.runOwner !== owner.runOwner || idle.runClaimUntil > session.now || idle.suspendSnapshotUid ||
          idle.suspendReservation !== owner.reservationId || (await lockSessionActor(tx, owner))?.sessionBootId !== activity.generation) return;
      const previous = checkpoint.parse(idle.checkpointJson);
      if (previous.generation !== activity.generation || previous.inputRevision !== activity.inputRevision ||
          activity.sequence <= (previous.observed?.sequence ?? 0)) return;
      const runOwner = observerPrefix + randomUUID();
      await tx.substrateSessionIdle.update({ where: { sessionId: owner.sessionId }, data: {
        runOwner, runClaimUntil: new Date(session.now.getTime() + 25_000),
        suspendReservation: null, suspendCloseAt: null, checkpointJson: checkpointJson(invalidateSessionIdle(previous)),
      } });
      return { ...owner, runOwner };
    });
  }

  async pendingSuspensions(atespace: string) {
    const rows = await this.db.$transaction(tx => tx.$queryRaw<(Omit<SubstrateIdleOwner, "openedAt"> & { openedAt: Date;
      reservationId: string; snapshotUid: string | null; actorName: string })[]>(Prisma.sql`
      SELECT run."taskId", idle."sessionId", opening."gitlabUserId", idle."openedAt", idle."actorUid",
        idle."runOwner", idle."suspendReservation" AS "reservationId", idle."suspendSnapshotUid" AS "snapshotUid",
        run."actorName"
      FROM "SubstrateSessionIdle" idle
      JOIN "SubstrateActorRun" run ON run."sessionId" = idle."sessionId" AND run."actorUid" = idle."actorUid"
      JOIN "AgentSession" opening ON opening.id = idle."sessionId" AND opening."taskId" = run."taskId"
        AND opening."createdAt" = idle."openedAt" AND opening.status = 'OPEN' AND opening."gitlabUserId" IS NOT NULL
      WHERE run.atespace = ${atespace} AND run.state = 'running' AND idle."suspendReservation" IS NOT NULL
        AND (idle."suspendCloseAt" <= (clock_timestamp() AT TIME ZONE 'UTC')
          OR (idle."suspendSnapshotUid" IS NULL AND idle."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC')))
      ORDER BY idle."suspendCloseAt" LIMIT 20
    `));
    return rows.map(row => ({ ...row, openedAt: row.openedAt.toISOString() }));
  }

  /** Reconnects consult the persisted fence before asking Control to wake an Actor. */
  suspension(opening: SessionOpening & { actorUid: string }) {
    return this.db.$transaction(async tx => {
      if (!await lockOpening(tx, opening)) return;
      const current = await tx.substrateSessionIdle.findUnique({ where: { sessionId: opening.sessionId } });
      if (current?.openedAt.toISOString() !== opening.openedAt || current.actorUid !== opening.actorUid ||
          !current.suspendReservation || !current.suspendCloseAt) return;
      return { reservationId: current.suspendReservation, closeAt: current.suspendCloseAt, snapshotUid: current.suspendSnapshotUid };
    });
  }

  /** The attachment owner must exclude new sockets before reserving a suspend. */
  reserveSuspension(owner: SubstrateIdleOwner, activity: SessionIdleObservation, observationLeaseMs: number) {
    return this.update(owner, async (tx, state, now) => {
      const checked = confirmSessionIdleSuspend(state, activity, now, now + observationLeaseMs);
      if (!checked.guard || !sessionIdleSuspendGuardMatches(checked.state, checked.guard, now)) return;
      if ((await lockSessionActor(tx, owner))?.sessionBootId !== activity.generation) return;
      const reservationId = randomUUID();
      const closeAt = new Date(checked.guard.closeAt);
      await tx.substrateSessionIdle.update({ where: { sessionId: owner.sessionId }, data: {
        // Keep recovery out until the ninety-second native RPC has finished.
        runClaimUntil: new Date(now + 95_000),
        checkpointJson: checkpointJson(checked.state), suspendReservation: reservationId, suspendCloseAt: closeAt,
      } });
      return { reservationId, closeAt, generation: activity.generation, inputRevision: activity.inputRevision };
    });
  }

  /** Call with the exact Actor's durable snapshot UID returned by the Control client. */
  confirmSuspension(owner: SubstrateIdleOwner, reservationId: string, snapshotUid: string): Promise<boolean> {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, owner);
      if (!session || !snapshotUid) return false;
      const current = await tx.substrateSessionIdle.findUnique({ where: { sessionId: owner.sessionId } });
      if (current?.openedAt.toISOString() !== owner.openedAt || current.actorUid !== owner.actorUid ||
          current.runOwner !== owner.runOwner || current.suspendReservation !== reservationId || !current.suspendCloseAt ||
          !(await lockSessionActor(tx, owner))?.sessionBootId) return false;
      if (current.suspendSnapshotUid) return current.suspendSnapshotUid === snapshotUid;
      await tx.substrateSessionIdle.update({ where: { sessionId: owner.sessionId },
        data: { suspendSnapshotUid: snapshotUid, runClaimUntil: session.now } });
      return true;
    });
  }

  /** Only the exact suspended opening may claim a wake, and the original cutoff still applies. */
  beginSuspendedWake(opening: SuspensionIdentity, leaseMs: number): Promise<SuspensionWake | undefined> {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, opening);
      if (!session || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) return;
      const suspended = await tx.substrateSessionIdle.findUnique({ where: { sessionId: opening.sessionId } });
      if (suspended?.openedAt.toISOString() !== opening.openedAt || suspended.actorUid !== opening.actorUid ||
          suspended.suspendReservation !== opening.reservationId || !suspended.suspendSnapshotUid ||
          !suspended.suspendCloseAt || session.now >= suspended.suspendCloseAt || session.now < suspended.runClaimUntil ||
          !(await lockSessionActor(tx, opening))?.sessionBootId) return;
      const wakeOwner = randomUUID();
      await tx.substrateSessionIdle.update({ where: { sessionId: opening.sessionId }, data: { runOwner: wakeOwner,
        runClaimUntil: new Date(Math.min(suspended.suspendCloseAt.getTime(), session.now.getTime() + leaseMs)) } });
      return { ...opening, wakeOwner, snapshotUid: suspended.suspendSnapshotUid };
    });
  }

  async ownsWake(wake: SuspensionWake): Promise<boolean> {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, wake);
      if (!session) return false;
      const current = await tx.substrateSessionIdle.findUnique({ where: { sessionId: wake.sessionId } });
      return current?.openedAt.toISOString() === wake.openedAt && current.actorUid === wake.actorUid &&
        current.runOwner === wake.wakeOwner && current.suspendReservation === wake.reservationId &&
        current.suspendSnapshotUid === wake.snapshotUid && current.runClaimUntil > session.now;
    });
  }

  /** The caller verifies the matching Control snapshot before restoring this authenticated boot. */
  completeSuspendedWake(wake: SuspensionWake, activity: SessionIdleObservation, observationLeaseMs: number): Promise<boolean> {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, wake);
      if (!session) return false;
      const current = await tx.substrateSessionIdle.findUnique({ where: { sessionId: wake.sessionId } });
      if (current?.openedAt.toISOString() !== wake.openedAt || current.actorUid !== wake.actorUid ||
          current.runOwner !== wake.wakeOwner || current.suspendReservation !== wake.reservationId ||
          current.suspendSnapshotUid !== wake.snapshotUid || !current.suspendCloseAt || session.now >= current.runClaimUntil ||
          (await lockSessionActor(tx, wake))?.sessionBootId !== activity.generation) return false;
      const now = session.now.getTime();
      const restored = restoreSuspendedSessionWarning(checkpoint.parse(current.checkpointJson), current.suspendCloseAt.getTime(),
        activity.generation, activity, now, now + observationLeaseMs);
      if (!restored) return false;
      await tx.substrateSessionIdle.update({ where: { sessionId: wake.sessionId }, data: { checkpointJson: checkpointJson(restored),
        suspendReservation: null, suspendCloseAt: null, suspendSnapshotUid: null } });
      return true;
    });
  }

  /** A confirmed detached suspension can close on time without waking the Actor. */
  closeSuspended(opening: SuspensionIdentity): Promise<boolean> {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, opening);
      if (!session) return false;
      const suspended = await tx.substrateSessionIdle.findUnique({ where: { sessionId: opening.sessionId } });
      if (suspended?.openedAt.toISOString() !== opening.openedAt || suspended.actorUid !== opening.actorUid ||
          suspended.suspendReservation !== opening.reservationId || !suspended.suspendSnapshotUid ||
          !suspended.suspendCloseAt || session.now < suspended.suspendCloseAt) return false;
      const closed = await tx.agentSession.updateMany({
        where: { id: opening.sessionId, taskId: opening.taskId, createdAt: new Date(opening.openedAt),
          gitlabUserId: opening.gitlabUserId, status: "OPEN" },
        data: { status: "CLOSED", attachTokenHash: null, attachTokenExpiresAt: null, attachTokenUserId: null },
      });
      return closed.count === 1;
    });
  }

  private async save(tx: Prisma.TransactionClient, owner: SubstrateIdleOwner, state: SessionIdleState): Promise<void> {
    await tx.substrateSessionIdle.update({ where: { sessionId: owner.sessionId }, data: { checkpointJson: checkpointJson(state) } });
  }

  private update<T>(owner: SubstrateIdleOwner, fn: (tx: Prisma.TransactionClient, state: SessionIdleState, now: number) => Promise<T>):
  Promise<T | undefined> {
    return this.db.$transaction(async tx => {
      const session = await lockOpening(tx, owner);
      if (!session) return;
      const lease = await tx.substrateSessionIdle.findUnique({ where: { sessionId: owner.sessionId } });
      if (!lease || lease.openedAt.toISOString() !== owner.openedAt || lease.actorUid !== owner.actorUid ||
        lease.runOwner !== owner.runOwner || lease.runClaimUntil <= session.now || lease.suspendReservation) return;
      return fn(tx, checkpoint.parse(lease.checkpointJson), session.now.getTime());
    });
  }
}
