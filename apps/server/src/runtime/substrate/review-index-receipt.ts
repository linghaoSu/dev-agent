import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  parseSubstrateReviewIndexInput, parseSubstrateReviewIndexResult,
  type SubstrateReviewIndexInput, type SubstrateReviewIndexResult,
} from "@ci-agent/shared";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

interface IndexClaim { taskId: string; runOwner: string; }
type ReceiptDb = Pick<PrismaClient, "$transaction" | "$queryRaw">;

const liveUpdate = Prisma.sql`task.status = 'RUNNING' AND task.trigger = 'MR_UPDATED_REVIEW'
  AND task."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
  AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`;
const indexTask = Prisma.sql`FROM "SubstrateReviewIndexReceipt" AS receipt
  JOIN "Task" AS task ON task.id = receipt."taskId" AND COALESCE(task.generation, 0) = receipt.generation
    AND task."headSha" = receipt."headSha" AND task."runOwner" = receipt."runOwner"`;

function actorClaim(actor: SubstrateActorIdentity) {
  return Prisma.sql`${indexTask}
    JOIN "SubstrateActorRun" AS actor ON actor."runId" = receipt."runId"
      AND actor."taskId" = receipt."taskId" AND actor."targetSha" = receipt."headSha"
    WHERE ${liveUpdate} AND actor.atespace = ${actor.atespace} AND actor."actorName" = ${actor.name}
      AND actor."actorUid" = ${actor.uid} AND actor.state IN ('starting', 'running')`;
}

export class SubstrateReviewIndexReceipts {
  constructor(private readonly db: ReceiptDb, private readonly repositoryOrigin: string) {}

  stage(claim: IndexClaim, value: Omit<SubstrateReviewIndexInput, "runId">): Promise<SubstrateReviewIndexInput | undefined> {
    return this.db.$transaction(async tx => {
      const [task] = await tx.$queryRaw<{ generation: number }[]>(Prisma.sql`
        SELECT COALESCE(task.generation, 0) AS generation FROM "Task" AS task WHERE ${liveUpdate}
          AND id = ${claim.taskId} AND "runOwner" = ${claim.runOwner} AND "headSha" = ${value.headSha} FOR UPDATE
      `);
      if (!task) return undefined;
      const runId = "review-index-" + createHash("sha256").update(JSON.stringify([claim.taskId, task.generation,
        value.headSha, value.previousHeadSha, value.commits])).digest("hex").slice(0, 40);
      const input = parseSubstrateReviewIndexInput({ ...value, runId }, this.repositoryOrigin);
      if (!input) return undefined;
      const existing = await tx.substrateReviewIndexReceipt.findUnique({ where: { runId } });
      if (existing && (existing.taskId !== claim.taskId || existing.generation !== task.generation
        || !isDeepStrictEqual(existing.input, input))) return undefined;
      if (!existing) await tx.substrateReviewIndexReceipt.create({
        data: { runId, taskId: claim.taskId, generation: task.generation, runOwner: claim.runOwner, headSha: input.headSha, input: { ...input } },
      });
      else if (existing.runOwner !== claim.runOwner) {
        await tx.substrateReviewIndexReceipt.update({ where: { runId }, data: { runOwner: claim.runOwner } });
      }
      return input;
    });
  }

  async input(actor: SubstrateActorIdentity): Promise<SubstrateReviewIndexInput | undefined> {
    const [row] = await this.db.$queryRaw<{ input: unknown }[]>(Prisma.sql`
      SELECT receipt.input ${actorClaim(actor)} AND receipt.result IS NULL
    `);
    return parseSubstrateReviewIndexInput(row?.input, this.repositoryOrigin);
  }

  recordResult(actor: SubstrateActorIdentity, runId: string, output: unknown): Promise<"accepted" | "conflict" | "missing" | "invalid"> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ input: unknown; result: unknown }[]>(Prisma.sql`
        SELECT receipt.input, receipt.result ${actorClaim(actor)} AND receipt."runId" = ${runId} FOR UPDATE OF task, actor, receipt
      `);
      if (!row) return "missing";
      const input = parseSubstrateReviewIndexInput(row.input, this.repositoryOrigin);
      const result = input && parseSubstrateReviewIndexResult(output, input);
      if (!result) return "invalid";
      if (row.result !== null) return isDeepStrictEqual(row.result, result) ? "accepted" : "conflict";
      await tx.substrateReviewIndexReceipt.update({ where: { runId }, data: { result } });
      return "accepted";
    });
  }

  async result(claim: IndexClaim, input: SubstrateReviewIndexInput): Promise<SubstrateReviewIndexResult | undefined> {
    const [row] = await this.db.$queryRaw<{ result: unknown }[]>(Prisma.sql`
      SELECT receipt.result ${indexTask} WHERE ${liveUpdate} AND receipt."runId" = ${input.runId}
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner}
    `);
    return parseSubstrateReviewIndexResult(row?.result, input);
  }
}
