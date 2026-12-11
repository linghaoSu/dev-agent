import { Prisma, type PrismaClient } from "@prisma/client";

export interface SessionTeardownOwner {
  taskId: string;
  sessionId: string;
  gitlabUserId: number;
  openedAt: string;
  actorUid: string;
}

/** Reserve bounded time for PTY stop and native snapshot before changing an owned opening to CLOSED. */
export function holdSubstrateSessionTeardown(db: Pick<PrismaClient, "$transaction">, opening: SessionTeardownOwner): Promise<boolean> {
  return db.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${opening.taskId} FOR UPDATE`);
    const [owned] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM "AgentSession" WHERE id = ${opening.sessionId} AND "taskId" = ${opening.taskId}
        AND "gitlabUserId" = ${opening.gitlabUserId} AND "createdAt" = ${new Date(opening.openedAt)}
        AND status = 'OPEN' AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      FOR UPDATE
    `);
    if (!owned) return false;
    const updated = await tx.$executeRaw(Prisma.sql`
      UPDATE "SubstrateActorRun" SET "sessionTeardownUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + INTERVAL '120 seconds'
      WHERE "sessionId" = ${opening.sessionId} AND "taskId" = ${opening.taskId} AND "actorUid" = ${opening.actorUid}
        AND state = 'running'
    `);
    return updated === 1;
  });
}
