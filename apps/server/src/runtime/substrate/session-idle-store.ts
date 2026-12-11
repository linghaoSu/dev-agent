import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  confirmSessionIdleClose, invalidateSessionIdle, observeSessionIdle, recordSessionInput,
  sessionIdleGuardMatches, sessionIdleView, startSessionIdle, warnSessionIdle,
  type SessionIdleObservation, type SessionIdleState,
} from "./session-idle.ts";

interface SessionOpening { taskId: string; sessionId: string; openedAt: string; gitlabUserId: number; }
export interface SubstrateIdleOwner extends SessionOpening { actorUid: string; runOwner: string; }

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
      AND agent = 'codex' AND status = 'OPEN' FOR UPDATE
  `);
  if (!session) return;
  const [clock] = await tx.$queryRaw<{ now: Date }[]>(Prisma.sql`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`);
  return clock && session.expiresAt > clock.now ? { ...session, now: clock.now } : undefined;
}

function checkpointJson(state: SessionIdleState): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(state)) as Prisma.InputJsonObject;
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
      if (current && sameOpening && (current.actorUid !== owner.actorUid || (!sameOwner && current.runClaimUntil > session.now))) return false;
      const previous = current && sameOpening ? checkpoint.parse(current.checkpointJson) : undefined;
      const state = previous?.generation === generation
        ? sameOwner && current && current.runClaimUntil > session.now ? previous : invalidateSessionIdle(previous)
        : startSessionIdle(generation, previous?.inputRevision);
      const data = {
        openedAt: new Date(owner.openedAt), actorUid: owner.actorUid, runOwner: owner.runOwner,
        runClaimUntil: new Date(Math.min(session.expiresAt.getTime(), session.now.getTime() + leaseMs)),
        checkpointJson: checkpointJson(state),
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
      if (!current || current.openedAt.toISOString() !== opening.openedAt || current.runClaimUntil <= session.now) return;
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
        lease.runOwner !== owner.runOwner || lease.runClaimUntil <= session.now) return;
      return fn(tx, checkpoint.parse(lease.checkpointJson), session.now.getTime());
    });
  }
}
