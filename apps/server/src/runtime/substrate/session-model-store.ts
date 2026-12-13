import { Prisma, type PrismaClient } from "@prisma/client";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

export interface SessionModelBinding {
  sessionId: string;
  taskId: string;
  targetSha: string;
  gitlabUserId: number;
  credentialId: string;
  model: string;
  effort?: string;
  authorizedUntil: Date;
}

interface ActiveSessionModel extends SessionModelBinding {
  bootId: string;
}

export class SubstrateSessionModelStore {
  constructor(private readonly db: Pick<PrismaClient, "$queryRaw" | "$transaction">) {}

  stage(input: SessionModelBinding): Promise<boolean> {
    return this.db.$transaction(async tx => {
      const [task] = await tx.$queryRaw<{ headSha: string }[]>(Prisma.sql`
        SELECT "headSha" FROM "Task" WHERE id = ${input.taskId} FOR UPDATE
      `);
      if (task?.headSha !== input.targetSha) return false;
      const [opening] = await tx.$queryRaw<{ expiresAt: Date; now: Date }[]>(Prisma.sql`
        SELECT "expiresAt", clock_timestamp() AT TIME ZONE 'UTC' AS now
        FROM "AgentSession" WHERE id = ${input.sessionId} AND "taskId" = ${input.taskId}
          AND "gitlabUserId" = ${input.gitlabUserId} AND agent = 'codex' AND status = 'OPEN'
          FOR UPDATE
      `);
      if (!opening) return false;
      const authorizedUntil = new Date(Math.min(input.authorizedUntil.getTime(), opening.expiresAt.getTime()));
      if (!(authorizedUntil > opening.now)) return false;
      const existing = await tx.substrateSessionModel.findUnique({ where: { sessionId: input.sessionId },
        select: { taskId: true, targetSha: true, gitlabUserId: true, credentialId: true, model: true, effort: true } });
      const pin = { taskId: input.taskId, targetSha: input.targetSha, gitlabUserId: input.gitlabUserId,
        credentialId: input.credentialId, model: input.model, effort: input.effort ?? null };
      if (existing && Object.entries(pin).some(([key, value]) => existing[key as keyof typeof pin] !== value)) return false;
      await tx.substrateSessionModel.upsert({ select: { sessionId: true }, where: { sessionId: input.sessionId },
        update: { authorizedUntil }, create: { sessionId: input.sessionId, ...pin, authorizedUntil } });
      return true;
    });
  }

  async active(actor: SubstrateActorIdentity): Promise<ActiveSessionModel | undefined> {
    const [binding] = await this.db.$queryRaw<ActiveSessionModel[]>(Prisma.sql`
      SELECT model."sessionId", model."taskId", model."targetSha", model."gitlabUserId", model."credentialId",
        model.model, model.effort, model."authorizedUntil", run."sessionBootId" AS "bootId"
      FROM "SubstrateActorRun" AS run
      JOIN "SubstrateSessionModel" AS model ON model."sessionId" = run."sessionId" AND model."taskId" = run."taskId"
        AND model."targetSha" = run."targetSha"
      JOIN "AgentSession" AS opening ON opening.id = run."sessionId" AND opening."taskId" = run."taskId"
        AND opening."gitlabUserId" = model."gitlabUserId"
      JOIN "Task" AS task ON task.id = run."taskId" AND task."headSha" = run."targetSha"
      WHERE run."actorUid" = ${actor.uid} AND run."actorName" = ${actor.name} AND run.atespace = ${actor.atespace}
        AND run."sessionBootId" IS NOT NULL AND run.state IN ('starting', 'running') AND opening.status = 'OPEN'
        AND LEAST(opening."expiresAt", model."authorizedUntil") > (clock_timestamp() AT TIME ZONE 'UTC')
    `);
    return binding;
  }
}
