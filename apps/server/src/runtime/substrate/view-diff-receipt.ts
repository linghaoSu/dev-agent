import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { SubstrateActorIdentity } from "./review-receipt.ts";
import {
  parseSubstrateViewDiffInput, parseSubstrateViewDiffResult, VIEW_DIFF_BODY_MAX_BYTES, type SubstrateViewDiffInput,
} from "./view-diff-contract.ts";

interface TaskClaim { taskId: string; runOwner: string; }
type Db = Pick<PrismaClient, "$transaction" | "$queryRaw">;

const viewRange = Prisma.sql`
  FROM "Task" AS task
  JOIN "ReviewView" AS view ON view.id = task."payloadJson"->'reviewViewDiff'->>'viewId'
    AND view."projectId" = task."projectId" AND view."mergeRequestIid" = task."mergeRequestIid"
    AND view.generation = task.generation AND view."headSha" = task."headSha"
    AND view."reviewTaskId" = task."payloadJson"->'reviewViewDiff'->>'reviewTaskId'
  JOIN "ReviewViewDiff" AS diff ON diff."viewId" = view.id AND diff.key = task."payloadJson"->'reviewViewDiff'->>'key'
    AND diff."fromSha" = task."payloadJson"->'reviewViewDiff'->>'fromSha'
    AND diff."toSha" = task."payloadJson"->'reviewViewDiff'->>'toSha'`;
const live = Prisma.sql`task.status = 'RUNNING' AND task.trigger = 'MR_REVIEW_VIEW_HOVER'
  AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`;
const savedRange = Prisma.sql`${viewRange}
  JOIN "SubstrateViewDiffReceipt" AS receipt ON receipt."taskId" = task.id AND receipt."viewId" = view.id
    AND receipt.input->'full' = view."diffJson" AND receipt.input->>'fromSha' = diff."fromSha" AND receipt.input->>'toSha' = diff."toSha"`;

function actorRange(actor: SubstrateActorIdentity) {
  return Prisma.sql`${savedRange}
    JOIN "SubstrateActorRun" AS actor ON actor."runId" = receipt."runId" AND actor."taskId" = task.id
      AND actor."targetSha" = view."headSha"
    WHERE ${live} AND receipt."runOwner" = task."runOwner"
      AND actor.atespace = ${actor.atespace} AND actor."actorName" = ${actor.name} AND actor."actorUid" = ${actor.uid}
      AND actor.state IN ('starting', 'running')`;
}

export class SubstrateViewDiffReceipts {
  constructor(private readonly db: Db, private readonly repositoryOrigin: string) {}

  stage(claim: TaskClaim, value: Omit<SubstrateViewDiffInput, "runId">): Promise<SubstrateViewDiffInput | undefined> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ viewId: string; generation: number; snapshot: unknown; status: string }[]>(Prisma.sql`
        SELECT view.id AS "viewId", view.generation, view."diffJson" AS snapshot, diff.status ${viewRange}
          WHERE ${live} AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner}
            AND diff."fromSha" = ${value.fromSha} AND diff."toSha" = ${value.toSha} FOR UPDATE OF task, view, diff
      `);
      if (!row || !isDeepStrictEqual(row.snapshot, value.full)) return undefined;
      const runId = "view-diff-" + createHash("sha256").update(JSON.stringify([claim.taskId, row.generation])).digest("hex").slice(0, 40);
      const input = parseSubstrateViewDiffInput({ ...value, runId }, this.repositoryOrigin);
      if (!input || Buffer.byteLength(JSON.stringify(input)) > VIEW_DIFF_BODY_MAX_BYTES) return undefined;
      const existing = await tx.substrateViewDiffReceipt.findUnique({ where: { runId } });
      if (existing) {
        if (existing.taskId !== claim.taskId || existing.viewId !== row.viewId || !isDeepStrictEqual(existing.input, input)) return undefined;
        if (existing.runOwner !== claim.runOwner) await tx.substrateViewDiffReceipt.update({ where: { runId }, data: { runOwner: claim.runOwner } });
      } else {
        if (row.status !== "PENDING") return undefined;
        await tx.substrateViewDiffReceipt.create({
          data: { ...claim, runId, viewId: row.viewId, input: input as unknown as Prisma.InputJsonValue },
        });
      }
      return input;
    });
  }

  async input(actor: SubstrateActorIdentity): Promise<SubstrateViewDiffInput | undefined> {
    const [row] = await this.db.$queryRaw<{ input: unknown }[]>(Prisma.sql`
      SELECT receipt.input ${actorRange(actor)} AND receipt."outcomeHash" IS NULL AND diff.status = 'PENDING'
    `);
    return parseSubstrateViewDiffInput(row?.input, this.repositoryOrigin);
  }

  record(actor: SubstrateActorIdentity, runId: string, value: unknown): Promise<"accepted" | "conflict" | "missing" | "invalid"> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ input: unknown; viewId: string; key: string; status: string; outcomeHash: string | null }[]>(Prisma.sql`
        SELECT receipt.input, view.id AS "viewId", diff.key, diff.status, receipt."outcomeHash" ${actorRange(actor)}
          AND receipt."runId" = ${runId} FOR UPDATE OF task, view, diff, actor, receipt
      `);
      const input = parseSubstrateViewDiffInput(row?.input, this.repositoryOrigin);
      if (!row || !input) return "missing";
      const result = parseSubstrateViewDiffResult(value, input);
      if (!result) return "invalid";
      const outcomeHash = createHash("sha256").update(JSON.stringify(result)).digest("hex");
      if (row.outcomeHash) return row.outcomeHash === outcomeHash ? "accepted" : "conflict";
      if (row.status !== "PENDING") return "conflict";
      await tx.reviewViewDiff.update({
        where: { viewId_key: { viewId: row.viewId, key: row.key } },
        data: result.status === "ready" ? {
          status: "READY", error: null,
          diffJson: result.diff as unknown as Prisma.InputJsonValue,
          mapJson: result.map as Prisma.InputJsonValue,
        } : { status: "FAILED", error: "比较差异计算失败" },
      });
      await tx.substrateViewDiffReceipt.update({
        where: { runId }, data: { outcomeHash, fileCount: result.status === "ready" ? result.diff.files.length : null },
      });
      return "accepted";
    });
  }

  async active(claim: TaskClaim, runId: string): Promise<boolean> {
    const [row] = await this.db.$queryRaw<{ present: boolean }[]>(Prisma.sql`
      SELECT TRUE AS present ${savedRange} WHERE ${live} AND task.id = ${claim.taskId}
        AND task."runOwner" = ${claim.runOwner} AND receipt."runOwner" = task."runOwner" AND receipt."runId" = ${runId}
    `);
    return Boolean(row?.present);
  }

  fail(claim: TaskClaim): Promise<void> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ viewId: string; key: string }[]>(Prisma.sql`
        SELECT view.id AS "viewId", diff.key ${viewRange} WHERE ${live}
          AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND diff.status = 'PENDING'
          FOR UPDATE OF task, view, diff
      `);
      if (row) await tx.reviewViewDiff.update({
        where: { viewId_key: { viewId: row.viewId, key: row.key } },
        data: { status: "FAILED", error: "比较差异计算失败" },
      });
    });
  }

  async outcome(claim: TaskClaim, runId: string) {
    const [row] = await this.db.$queryRaw<{ fileCount: number | null }[]>(Prisma.sql`
      SELECT receipt."fileCount" ${savedRange} WHERE ${live}
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND receipt."runOwner" = task."runOwner"
        AND receipt."runId" = ${runId} AND receipt."outcomeHash" IS NOT NULL
    `);
    return row && (row.fileCount === null ? { status: "failed" } as const : { status: "ready", fileCount: row.fileCount } as const);
  }
}
