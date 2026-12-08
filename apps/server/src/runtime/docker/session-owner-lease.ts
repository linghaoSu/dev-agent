import { Prisma, type PrismaClient } from "@prisma/client";

type DockerOpening = { id: string; taskId: string; createdAt: Date };

const exactOwner = Prisma.sql`
  r.backend = 'docker' AND r."taskId" = s."taskId" AND r."executionJson"->>'sessionId' = s.id
  AND r."executionJson"->>'sessionCreatedAt' = to_char(s."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  AND r."dockerSessionOwnerLeaseUntil" IS NOT NULL
`;
const liveOwner = Prisma.sql`
  SELECT 1 FROM "AxCredentialReservation" r WHERE ${exactOwner}
    AND r."dockerSessionOwnerLeaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
`;

/** Startup rechecks this after locking an opening it is about to close. */
export async function hasLiveDockerSessionOwner(
  tx: { $queryRaw<T>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> },
  opening: DockerOpening,
): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ live: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM "AgentSession" s WHERE s.id = ${opening.id}
      AND s."taskId" = ${opening.taskId} AND s."createdAt" = ${opening.createdAt} AND s.status = 'OPEN'
      AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') AND EXISTS (${liveOwner})) AS live`;
  return row?.live === true;
}

/** Close only leased Docker openings. The existing reservation sweep retires their exact containers. */
export async function closeAbandonedDockerSessions(db: PrismaClient): Promise<void> {
  const expired = Prisma.sql`
    SELECT 1 FROM "AxCredentialReservation" r WHERE ${exactOwner}
      AND r."dockerSessionOwnerLeaseUntil" <= (clock_timestamp() AT TIME ZONE 'UTC')
  `;
  const openings = await db.$queryRaw<DockerOpening[]>`
    SELECT s.id, s."taskId", s."createdAt" FROM "AgentSession" s WHERE s.status = 'OPEN' AND EXISTS (${expired})`;
  for (const opening of openings) {
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "AgentSession" WHERE id = ${opening.id} AND "taskId" = ${opening.taskId} FOR UPDATE`;
      await tx.$executeRaw`
        UPDATE "AgentSession" s SET status = 'CLOSED' WHERE s.id = ${opening.id}
          AND s."taskId" = ${opening.taskId} AND s."createdAt" = ${opening.createdAt} AND s.status = 'OPEN'
          AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND NOT EXISTS (SELECT 1 FROM "AxSessionRuntime" ax WHERE ax."sessionId" = s.id)
          AND EXISTS (${expired}) AND NOT EXISTS (${liveOwner})`;
    });
  }
}
