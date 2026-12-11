import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { DiffSnapshot } from "@ci-agent/shared";
import {
  VIEW_HOVER_INPUT_MAX_BYTES, type NativeHoverOutcome, type NativeHoverProtocol, type SubstrateViewHoverInput,
} from "../../ports/review-view-hover.ts";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

interface Claim { taskId: string; runOwner: string; }
type Db = Pick<PrismaClient, "$transaction" | "$queryRaw">;

const diffDigest = Prisma.sql`encode(sha256(convert_to(view."diffJson"::text, 'UTF8')), 'hex')`;
const scope = Prisma.sql`
  FROM "Task" AS task JOIN "ReviewView" AS view
    ON view.id = task."payloadJson"#>>'{reviewViewHover,viewId}'
    AND view."viewTaskId" = task."payloadJson"#>>'{reviewViewHover,viewTaskId}'
    AND view."reviewTaskId" = task."payloadJson"#>>'{reviewViewHover,reviewTaskId}'
    AND view."projectId" = task."projectId" AND view."mergeRequestIid" = task."mergeRequestIid"
    AND view.generation = task.generation AND view."headSha" = task."headSha"
  JOIN "MergeRequestLifecycle" AS lifecycle
    ON lifecycle."projectId" = view."projectId" AND lifecycle."mergeRequestIid" = view."mergeRequestIid"
    AND lifecycle.generation = view.generation AND (lifecycle."headSha" IS NULL OR lifecycle."headSha" = view."headSha")`;
const live = Prisma.sql`task.status = 'RUNNING' AND task.trigger = 'MR_REVIEW_VIEW_HOVER'
  AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
  AND lifecycle.status = 'OPEN' AND view.status = 'READY'
  AND NOT EXISTS (SELECT 1 FROM "ReviewView" AS newer WHERE newer."projectId" = view."projectId"
    AND newer."mergeRequestIid" = view."mergeRequestIid" AND newer.generation = view.generation AND newer.status = 'READY'
    AND (newer."createdAt", newer.id) > (view."createdAt", view.id))`;
const saved = Prisma.sql`${scope}
  JOIN "SubstrateViewHoverReceipt" AS receipt ON receipt."taskId" = task.id AND receipt."viewId" = view.id
    AND receipt."diffDigest" = ${diffDigest} AND receipt."runOwner" = task."runOwner"`;
function actorScope(actor: SubstrateActorIdentity) {
  return Prisma.sql`${saved}
    JOIN "SubstrateActorRun" AS run ON run."runId" = receipt."runId" AND run."taskId" = task.id
      AND run."targetSha" = view."headSha"
    WHERE ${live} AND run.atespace = ${actor.atespace} AND run."actorName" = ${actor.name}
      AND run."actorUid" = ${actor.uid} AND run.state IN ('starting', 'running')`;
}

export class SubstrateViewHoverReceipts {
  constructor(private readonly db: Db, private readonly gitlabOrigin: string, private readonly protocol: NativeHoverProtocol) {}

  stage(claim: Claim, value: Omit<SubstrateViewHoverInput, "runId">, diff: DiffSnapshot): Promise<SubstrateViewHoverInput | undefined> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ viewId: string; viewTaskId: string; diff: unknown; digest: string }[]>(Prisma.sql`
        SELECT view.id AS "viewId", view."viewTaskId", view."diffJson" AS diff, ${diffDigest} AS digest ${scope}
          WHERE ${live} AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner}
            AND view."headSha" = ${value.headSha} AND view."baseSha" = ${value.baseSha} FOR UPDATE OF task, view, lifecycle
      `);
      if (!row || !isDeepStrictEqual(row.diff, diff)) return undefined;
      const runId = "view-hover-" + createHash("sha256").update(JSON.stringify([claim.taskId, row.viewTaskId])).digest("hex").slice(0, 40);
      const input = this.protocol.parseInput({ ...value, runId }, this.gitlabOrigin);
      if (!input || Buffer.byteLength(JSON.stringify(input)) > VIEW_HOVER_INPUT_MAX_BYTES) return undefined;
      const existing = await tx.substrateViewHoverReceipt.findUnique({ where: { runId } });
      if (existing) {
        const persisted = this.protocol.parseInput(existing.input, this.gitlabOrigin);
        if (!persisted || existing.viewId !== row.viewId || existing.taskId !== claim.taskId || existing.diffDigest !== row.digest
          || !isDeepStrictEqual(persisted, { ...input, budgetMs: persisted.budgetMs })) return undefined;
        if (existing.runOwner !== claim.runOwner) {
          await tx.substrateViewHoverReceipt.update({ where: { runId }, data: { runOwner: claim.runOwner } });
        }
        return persisted;
      }
      await tx.substrateViewHoverReceipt.create({
        data: { ...claim, runId, viewId: row.viewId, diffDigest: row.digest, input: input as unknown as Prisma.InputJsonValue },
      });
      return input;
    });
  }

  async input(actor: SubstrateActorIdentity) {
    const [row] = await this.db.$queryRaw<{ input: unknown }[]>(Prisma.sql`
      SELECT receipt.input ${actorScope(actor)} AND receipt.result IS NULL
    `);
    return this.protocol.parseInput(row?.input, this.gitlabOrigin);
  }

  record(actor: SubstrateActorIdentity, runId: string, value: unknown): Promise<"accepted" | "conflict" | "missing" | "invalid"> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ input: unknown; result: Prisma.JsonValue | null }[]>(Prisma.sql`
        SELECT receipt.input, receipt.result ${actorScope(actor)} AND receipt."runId" = ${runId}
          FOR UPDATE OF task, view, lifecycle, run, receipt
      `);
      const input = this.protocol.parseInput(row?.input, this.gitlabOrigin);
      if (!row || !input) return "missing";
      const result = this.protocol.parseResult(value, input);
      if (!result) return "invalid";
      if (row.result !== null) return isDeepStrictEqual(row.result, result) ? "accepted" : "conflict";
      await tx.substrateViewHoverReceipt.update({ where: { runId }, data: { result: result as unknown as Prisma.InputJsonValue } });
      return "accepted";
    });
  }

  async read(claim: Claim, runId: string) {
    const [row] = await this.db.$queryRaw<{ result: NativeHoverOutcome | null }[]>(Prisma.sql`
      SELECT receipt.result ${saved} WHERE ${live} AND task.id = ${claim.taskId}
        AND task."runOwner" = ${claim.runOwner} AND receipt."runId" = ${runId}
    `);
    return row && { result: row.result };
  }
}
