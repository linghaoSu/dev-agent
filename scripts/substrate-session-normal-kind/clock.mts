import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaClient } from "@prisma/client";
import type { SessionOpening } from "../../apps/server/src/store.ts";

type ClockDb = Pick<PrismaClient, "$executeRaw">;

/** Move only the beginning of still-confirmed inactivity in the synthetic CI database. */
export async function armFixtureWarning(db: ClockDb, opening: SessionOpening, signal: AbortSignal) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.ok(process.env.SMOKE_NONCE);
  for (;;) {
    signal.throwIfAborted();
    const changed = await db.$executeRaw`
      UPDATE "SubstrateSessionIdle" AS idle
      SET "checkpointJson" = jsonb_set(idle."checkpointJson", '{idleSince}',
        to_jsonb((extract(epoch FROM clock_timestamp()) * 1000)::bigint - ${15 * 60_000 - 48_000}))
      FROM "AgentSession" AS opening, "SubstrateActorRun" AS actor
      WHERE idle."sessionId" = ${opening.id} AND opening.id = idle."sessionId" AND opening.status = 'OPEN'
        AND opening."taskId" = ${opening.taskId} AND opening."gitlabUserId" = ${opening.gitlabUserId}
        AND opening."createdAt" = ${new Date(opening.createdAt)} AND idle."openedAt" = opening."createdAt"
        AND actor."sessionId" = opening.id AND actor."actorUid" = idle."actorUid"
        AND actor."sessionBootId" = idle."checkpointJson"->>'generation'
        AND (idle."checkpointJson" ? 'idleSince') AND NOT (idle."checkpointJson" ? 'warnedAt')
        AND (idle."checkpointJson"->'observed'->>'validUntil')::bigint > extract(epoch FROM clock_timestamp()) * 1000
    `;
    if (changed === 1) return;
    assert.equal(changed, 0);
    await delay(250, undefined, { signal });
  }
}
