import { Prisma, type PrismaClient } from "@prisma/client";
import type { SubstrateActorIdentity } from "./review-receipt.ts";
import { authenticatedSessionBoot, type SessionBootIdentity, type SessionBootRequest } from "./session-boot-proof.ts";

export type BoundSessionBoot = SessionBootIdentity & { bootId: string; taskId: string };

/** The first Actor boot pins the root-owned key. Future boots must authenticate with that same key. */
export class SubstrateSessionBootStore {
  constructor(private readonly db: Pick<PrismaClient, "$transaction" | "$queryRaw">) {}

  async current(taskId: string, sessionId: string, actorUid: string): Promise<BoundSessionBoot | undefined> {
    const [bound] = await this.db.$queryRaw<BoundSessionBoot[]>(Prisma.sql`
      SELECT run."actorUid", run."sessionId", run."taskId", run."targetSha" AS "headSha",
        run."sessionBootId" AS "bootId", opening."gitlabUserId"
      FROM "SubstrateActorRun" AS run
      JOIN "AgentSession" AS opening ON opening.id = run."sessionId" AND opening."taskId" = run."taskId"
      WHERE run."taskId" = ${taskId} AND run."sessionId" = ${sessionId} AND run."actorUid" = ${actorUid}
        AND run.state IN ('starting', 'running') AND run."sessionBootId" IS NOT NULL AND opening."gitlabUserId" > 0
    `);
    return bound;
  }

  bind(actor: SubstrateActorIdentity, request: SessionBootRequest): Promise<BoundSessionBoot | undefined> {
    if (!authenticatedSessionBoot(actor.uid, request, Date.now())) return Promise.resolve(undefined);
    return this.db.$transaction(async tx => {
      const reservation = await tx.substrateActorRun.findUnique({ where: { actorUid_historyKey: { actorUid: actor.uid, historyKey: "" } },
        select: { taskId: true, sessionId: true, runId: true } });
      if (!reservation?.sessionId) return;
      const { taskId, sessionId, runId } = reservation;
      const [task] = await tx.$queryRaw<{ headSha: string | null }[]>(Prisma.sql`
        SELECT "headSha" FROM "Task" WHERE id = ${taskId} FOR UPDATE
      `);
      const [opening] = await tx.$queryRaw<{ gitlabUserId: number; active: boolean; now: Date }[]>(Prisma.sql`
        SELECT "gitlabUserId", "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') AS active,
          clock_timestamp() AT TIME ZONE 'UTC' AS now
        FROM "AgentSession" WHERE id = ${sessionId} AND "taskId" = ${taskId}
          AND "gitlabUserId" > 0 AND status = 'OPEN' FOR UPDATE
      `);
      if (!task?.headSha || !opening?.active || Math.abs(opening.now.getTime() - request.issuedAt) > 60_000) return;
      const [bound] = await tx.$queryRaw<{ actorUid: string; targetSha: string; state: string;
        sessionBootPublicKey: string | null; sessionBootId: string | null; sessionBootIssuedAt: Date | null }[]>(Prisma.sql`
        SELECT "actorUid", "targetSha", state::text AS state, "sessionBootPublicKey", "sessionBootId", "sessionBootIssuedAt"
        FROM "SubstrateActorRun" WHERE "runId" = ${runId} AND "sessionId" = ${sessionId} AND atespace = ${actor.atespace}
          AND "actorName" = ${actor.name} AND "actorUid" = ${actor.uid} FOR UPDATE
      `);
      if (!bound || bound.targetSha !== task.headSha || !["starting", "running"].includes(bound.state) ||
        (bound.sessionBootPublicKey !== null && bound.sessionBootPublicKey !== request.publicKey)) return;
      const repeated = bound.sessionBootId === request.bootId && bound.sessionBootIssuedAt?.getTime() === request.issuedAt;
      if (!repeated) {
        if (bound.sessionBootId === request.bootId ||
          (bound.sessionBootIssuedAt && request.issuedAt <= bound.sessionBootIssuedAt.getTime())) return;
        await tx.substrateActorRun.update({ where: { runId }, data: {
          sessionBootPublicKey: request.publicKey, sessionBootId: request.bootId, sessionBootIssuedAt: new Date(request.issuedAt),
        } });
      }
      return { actorUid: actor.uid, sessionId, taskId, headSha: task.headSha, bootId: request.bootId,
        gitlabUserId: opening.gitlabUserId };
    });
  }
}
