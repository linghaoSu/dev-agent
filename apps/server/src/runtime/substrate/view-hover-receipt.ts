import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { DiffSnapshot } from "@ci-agent/shared";
import {
  VIEW_HOVER_INPUT_MAX_BYTES, type NativeHoverOutcome, type NativeHoverProtocol, type SubstrateViewHoverInput,
} from "../../ports/review-view-hover.ts";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

interface Claim { taskId: string; runOwner: string; }
export type HoverReceiptPartition = "go" | "ts" | "vue";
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
function actorScope(actor: SubstrateActorIdentity, joins = Prisma.empty) {
  return Prisma.sql`${saved}
    JOIN "SubstrateActorRun" AS run ON run."runId" = receipt."runId" AND run."taskId" = task.id
      AND run."targetSha" = view."headSha"
    ${joins}
    WHERE ${live} AND run.atespace = ${actor.atespace} AND run."actorName" = ${actor.name}
      AND run."actorUid" = ${actor.uid} AND run.state IN ('starting', 'running')`;
}

export class SubstrateViewHoverReceipts {
  constructor(private readonly db: Db, private readonly gitlabOrigin: string, private readonly protocol: NativeHoverProtocol) {}

  stage(claim: Claim, value: Omit<SubstrateViewHoverInput, "runId">, diff: DiffSnapshot,
    partition?: HoverReceiptPartition): Promise<SubstrateViewHoverInput | undefined> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ viewId: string; viewTaskId: string; diff: unknown; digest: string }[]>(Prisma.sql`
        SELECT view.id AS "viewId", view."viewTaskId", view."diffJson" AS diff, ${diffDigest} AS digest ${scope}
          WHERE ${live} AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner}
            AND view."headSha" = ${value.headSha} AND view."baseSha" = ${value.baseSha} FOR UPDATE OF task, view, lifecycle
      `);
      if (!row || !isDeepStrictEqual(row.diff, diff)) return undefined;
      const identity = partition ? [claim.taskId, row.viewTaskId, partition] : [claim.taskId, row.viewTaskId];
      const runId = "view-hover-" + createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 40);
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

  async preparedDependencyDigest(claim: Claim, runId: string, language: "go" | "vue",
    refs: { baseSha: string; startSha: string; headSha: string }) {
    const rows = await this.db.$queryRaw<{ digest: string }[]>(Prisma.sql`
      SELECT DISTINCT producer."payloadJson"#>>'{substrateViewPrewarm,result,dependencyDigest}' AS digest
      ${saved}
      JOIN "Task" AS producer ON producer."projectId" = view."projectId" AND producer."mergeRequestIid" = view."mergeRequestIid"
        AND producer.generation IS NOT DISTINCT FROM task.generation AND producer."headSha" = view."headSha"
        AND producer."payloadJson"#>>'{reviewViewHover,reviewTaskId}' = view."reviewTaskId"
      JOIN "SubstrateHoverCache" AS cache ON cache."sourceRunId" = producer."payloadJson"#>>'{substrateViewPrewarm,input,runId}'
      WHERE ${live} AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND receipt."runId" = ${runId}
        AND view."headSha" = ${refs.headSha} AND view."baseSha" = ${refs.baseSha} AND view."startSha" = ${refs.startSha}
        AND producer.status = 'COMPLETED' AND producer.trigger = 'MR_REVIEW_VIEW_HOVER'
        AND producer."payloadJson"#>>'{substrateViewPrewarm,input,language}' = ${language}
        AND producer."payloadJson"#>>'{substrateViewPrewarm,input,baseSha}' = view."baseSha"
        AND producer."payloadJson"#>>'{substrateViewPrewarm,input,startSha}' = view."startSha"
        AND producer."payloadJson"#>>'{substrateViewPrewarm,result,status}' = 'prewarmed'
        AND cache.state = 'ready'
        AND producer."payloadJson"#>>'{substrateViewPrewarm,result,dependencyDigest}' ~ '^[a-f0-9]{64}$'
      LIMIT 2
    `);
    return rows.length === 1 ? rows[0]?.digest : undefined;
  }

  async input(actor: SubstrateActorIdentity) {
    const cacheEvidence = Prisma.sql`
      LEFT JOIN "SubstrateHoverCache" AS cache ON cache.key = run."sourceCacheKey" AND cache."tagUid" = run."sourceTagUid"
        AND cache."tagName" = run."sourceTagName" AND cache.atespace = run.atespace AND cache.state = 'ready'
      LEFT JOIN "SubstrateActorRun" AS source ON source."runId" = cache."sourceRunId" AND source."actorUid" = cache."sourceActorUid"
      LEFT JOIN "Task" AS producer ON producer.id = source."taskId" AND producer.status = 'COMPLETED'
        AND producer."projectId" = task."projectId" AND producer."mergeRequestIid" = task."mergeRequestIid"
        AND producer.generation IS NOT DISTINCT FROM task.generation AND producer."headSha" = run."targetSha"
        AND producer."payloadJson"#>>'{reviewViewHover,reviewTaskId}' = view."reviewTaskId"
        AND producer."payloadJson"#>>'{substrateViewPrewarm,input,runId}' = source."runId"
        AND producer."payloadJson"#>>'{substrateViewPrewarm,input,baseSha}' = view."baseSha"
        AND producer."payloadJson"#>>'{substrateViewPrewarm,input,startSha}' = view."startSha"
    `;
    const [row] = await this.db.$queryRaw<{ input: unknown; cacheKey: string | null; startSha: string; language: string | null; dependencyDigest: string | null }[]>(Prisma.sql`
      SELECT receipt.input, run."sourceCacheKey" AS "cacheKey", view."startSha" AS "startSha",
        producer."payloadJson"#>>'{substrateViewPrewarm,input,language}' AS language,
        producer."payloadJson"#>>'{substrateViewPrewarm,result,dependencyDigest}' AS "dependencyDigest"
      ${actorScope(actor, cacheEvidence)} AND receipt.result IS NULL
    `);
    const input = this.protocol.parseInput(row?.input, this.gitlabOrigin);
    if (!input || !row?.cacheKey) return input;
    if (!row.dependencyDigest) return undefined;
    return this.protocol.parseInput({
      ...input, preparedCache: { language: row.language, startSha: row.startSha, dependencyDigest: row.dependencyDigest },
    }, this.gitlabOrigin);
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
