import { Prisma } from "@prisma/client";
import type { PrismaTaskStoreTransactionClient } from "../../prisma-store.ts";

const clock = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;

// Only the signed recording-started observation can arm this reservation.
// Copy identity, not a reusable credential. A new owner must attest again.
export const sealIdentity = Prisma.sql`jsonb_build_object(
  'uid', run."actorUid", 'name', run."actorName", 'space', run.atespace,
  'key', receipt."managerKey", 'sha', task."headSha", 'generation', task.generation,
  'owner', COALESCE(task."runOwner", run."browserSeal"->>'owner'))`;

export const approvedBrowser = Prisma.sql`task.trigger = 'ISSUE_PLAN_APPROVED_IMPLEMENTATION'
  AND task.agent = 'codex' AND task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
  AND receipt.input->>'outputKind' = 'approved-issue-implementation'
  AND receipt.input->'browserArtifactsVersion' = '1'::jsonb AND receipt.input->>'workspaceKind' IS NULL
  AND receipt.result IS NULL AND receipt."gitCandidate" IS NULL AND receipt."managerKey" IS NOT NULL
  AND run.state = 'running' AND run."actorUid" IS NOT NULL AND run."historyKey" = ''
  AND run."sessionId" IS NULL AND run."reviewScope" IS NULL`;

// This predicate must never qualify a model call, preview, candidate or task result.
export const cancelledUpload = Prisma.sql`task.status = 'CANCELLED' AND task."runOwner" IS NULL
  AND task."runClaimUntil" IS NULL AND run."browserSealUntil" > ${clock}
  AND run."browserSeal" = ${sealIdentity} AND ${approvedBrowser}`;

// Lock Task before Actor, as in claimCleanup. The ordinary cancellation clears
// the business lease in this transaction even when no recording qualifies.
export async function reserveBrowserSeal(tx: PrismaTaskStoreTransactionClient, id: string, owner?: string) {
  const [locked] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM "Task" WHERE id = ${id} AND status = 'RUNNING'
      AND trigger = 'ISSUE_PLAN_APPROVED_IMPLEMENTATION'
      ${owner === undefined ? Prisma.empty : Prisma.sql`AND "runOwner" = ${owner}`} FOR UPDATE`);
  if (!locked) return;
  await tx.$queryRaw(Prisma.sql`
    UPDATE "SubstrateActorRun" AS run SET "browserSealUntil" = ${clock} + interval '30 seconds'
    FROM "Task" task JOIN "SubstrateReviewReceipt" receipt ON task."substrateReviewRunId" = receipt."runId"
      AND receipt."taskId" = task.id AND receipt."targetSha" = task."headSha"
    WHERE task.id = ${id} AND task."runOwner" IS NOT NULL AND task."runClaimUntil" > ${clock}
      AND run."runId" = receipt."runId" AND run."taskId" = task.id AND run."targetSha" = task."headSha"
      AND run."browserSealUntil" IS NULL AND run."browserSeal" = ${sealIdentity} AND ${approvedBrowser}
    RETURNING run."runId"`);
}
