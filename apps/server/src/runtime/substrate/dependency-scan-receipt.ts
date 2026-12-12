import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  GO_SCAN_INPUT_MAX_BYTES, parseGoDependencyScanInput, parseGoDependencyScanResult, parseIndexDependencyScanInput,
  parseIndexDependencyScanResult, SYMBOL_SCAN_INDEX_MAX_BYTES, SYMBOL_SCAN_MIXED_MAX_BYTES, type IndexScanAnalysis,
} from "@ci-agent/shared";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

type Input = NonNullable<ReturnType<typeof parseGoDependencyScanInput>>;
type Result = NonNullable<ReturnType<typeof parseGoDependencyScanResult>>;
type IndexResult = NonNullable<ReturnType<typeof parseIndexDependencyScanResult>>;
type ScanInput = Input & { analysis?: IndexScanAnalysis };
type ReceiptDb = Pick<PrismaClient, "$transaction" | "$queryRaw">;

interface TaskClaim { taskId: string; runOwner: string; }

const liveSymbolTask = Prisma.sql`
  task.status = 'RUNNING' AND task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
  AND task.trigger = 'PROFILE_DEPENDENCY_SCAN' AND task."payloadJson"->'profileDependencyScan'->>'kind' = 'symbols'
`;

const scanTaskJoin = Prisma.sql`FROM "SubstrateDependencyScanReceipt" AS receipt
  JOIN "Task" AS task ON task.id = receipt."taskId" AND COALESCE(task.generation, 0) = receipt.generation`;

function sameActor(actor: SubstrateActorIdentity) {
  return Prisma.sql`${scanTaskJoin}
    JOIN "SubstrateActorRun" AS actor ON actor."runId" = receipt."runId" AND actor."taskId" = receipt."taskId"
      AND actor."targetSha" = receipt."targetSha"
    WHERE ${liveSymbolTask} AND receipt."runOwner" = task."runOwner"
      AND actor.atespace = ${actor.atespace} AND actor."actorName" = ${actor.name} AND actor."actorUid" = ${actor.uid}
      AND actor.state IN ('starting', 'running')`;
}

function scanAnalysis(input: unknown): IndexScanAnalysis | undefined {
  if (!input || typeof input !== "object" || !("analysis" in input)) return undefined;
  return input.analysis === "typescript" || input.analysis === "mixed" ? input.analysis : undefined;
}

function parseScanInput(input: unknown, repositoryOrigin: string): ScanInput | undefined {
  const analysis = scanAnalysis(input);
  return analysis ? parseIndexDependencyScanInput(input, repositoryOrigin, analysis) : parseGoDependencyScanInput(input, repositoryOrigin);
}

export function parseDependencyScanResult(value: unknown): Result | IndexResult | undefined {
  const analysis = scanAnalysis(value);
  return analysis ? parseIndexDependencyScanResult(value, analysis) : parseGoDependencyScanResult(value);
}

export class SubstrateDependencyScanReceipts {
  constructor(private readonly db: ReceiptDb, private readonly repositoryOrigin: string) {}

  async staged(claim: TaskClaim): Promise<ScanInput | undefined> {
    const [row] = await this.db.$queryRaw<{ input: unknown }[]>(Prisma.sql`
      SELECT receipt.input ${scanTaskJoin} WHERE ${liveSymbolTask}
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner}
    `);
    return parseScanInput(row?.input, this.repositoryOrigin);
  }

  stage(claim: TaskClaim, value: Omit<ScanInput, "runId">): Promise<ScanInput | undefined> {
    return this.db.$transaction(async tx => {
      const [task] = await tx.$queryRaw<{ generation: number }[]>(Prisma.sql`
        SELECT COALESCE(task.generation, 0) AS generation FROM "Task" AS task WHERE ${liveSymbolTask}
          AND id = ${claim.taskId} AND "runOwner" = ${claim.runOwner} FOR UPDATE
      `);
      if (!task) return undefined;
      const runId = "scan-" + createHash("sha256").update(JSON.stringify([claim.taskId, task.generation])).digest("hex").slice(0, 40);
      const input = parseScanInput({ ...value, runId, modules: [...new Set(value.modules)].sort() }, this.repositoryOrigin);
      if (!input || Buffer.byteLength(JSON.stringify(input)) > GO_SCAN_INPUT_MAX_BYTES) return undefined;
      const existing = await tx.substrateDependencyScanReceipt.findUnique({ where: { runId } });
      if (existing && (existing.taskId !== claim.taskId || existing.generation !== task.generation
        || !isDeepStrictEqual(existing.input, input))) return undefined;
      if (!existing) await tx.substrateDependencyScanReceipt.create({
        data: { ...claim, runId, generation: task.generation, input, targetSha: input.targetSha },
      });
      else if (existing.runOwner !== claim.runOwner) await tx.substrateDependencyScanReceipt.update({
        where: { runId }, data: { runOwner: claim.runOwner },
      });
      return input;
    });
  }

  async input(actor: SubstrateActorIdentity): Promise<ScanInput | undefined> {
    const [row] = await this.db.$queryRaw<{ input: unknown }[]>(Prisma.sql`
      SELECT receipt.input ${sameActor(actor)} AND receipt.result IS NULL
    `);
    return parseScanInput(row?.input, this.repositoryOrigin);
  }

  recordIndex(actor: SubstrateActorIdentity, runId: string, targetSha: string, data: Buffer): Promise<"accepted" | "conflict" | "missing"> {
    if (data.length < 2 || data.length > SYMBOL_SCAN_INDEX_MAX_BYTES || data[0] !== 0x1f || data[1] !== 0x8b) {
      return Promise.resolve("conflict");
    }
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ indexGzip: Uint8Array | null; result: unknown }[]>(Prisma.sql`
        SELECT receipt."indexGzip", receipt.result ${sameActor(actor)} AND receipt."runId" = ${runId}
          AND receipt."targetSha" = ${targetSha} AND receipt.input->>'analysis' IN ('typescript', 'mixed')
          FOR UPDATE OF task, actor, receipt
      `);
      if (!row) return "missing";
      if (row.indexGzip) return data.equals(row.indexGzip) ? "accepted" : "conflict";
      if (row.result !== null) return "conflict";
      await tx.substrateDependencyScanReceipt.update({ where: { runId }, data: { indexGzip: Uint8Array.from(data) } });
      return "accepted";
    });
  }

  recordResult(actor: SubstrateActorIdentity, runId: string, result: Result | IndexResult): Promise<"accepted" | "conflict" | "missing"> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ result: unknown; input: unknown; indexLength: number | null }[]>(Prisma.sql`
        SELECT receipt.result, receipt.input, octet_length(receipt."indexGzip") AS "indexLength"
        ${sameActor(actor)} AND receipt."runId" = ${runId} AND receipt."targetSha" = ${result.targetSha}
          FOR UPDATE OF task, actor, receipt
      `);
      if (!row) return "missing";
      if (scanAnalysis(row.input) !== scanAnalysis(result)) return "conflict";
      if ("index" in result && result.index === "ready" &&
        (!row.indexLength || row.indexLength + Buffer.byteLength(JSON.stringify(result)) > SYMBOL_SCAN_MIXED_MAX_BYTES)) return "conflict";
      if (row.result !== null) {
        return isDeepStrictEqual(parseDependencyScanResult(row.result), parseDependencyScanResult(result)) ? "accepted" : "conflict";
      }
      await tx.substrateDependencyScanReceipt.update({ where: { runId }, data: { result } });
      return "accepted";
    });
  }

  async result(claim: TaskClaim, runId: string): Promise<Result | undefined> {
    const [row] = await this.db.$queryRaw<{ result: unknown }[]>(Prisma.sql`
      SELECT receipt.result ${scanTaskJoin} WHERE ${liveSymbolTask} AND (receipt.input->>'analysis') IS NULL
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND receipt."runOwner" = task."runOwner"
        AND receipt."runId" = ${runId}
    `);
    return parseGoDependencyScanResult(row?.result);
  }

  async indexResult(claim: TaskClaim, runId: string, analysis: IndexScanAnalysis) {
    const [row] = await this.db.$queryRaw<{ result: unknown; indexGzip: Uint8Array | null }[]>(Prisma.sql`
      SELECT receipt.result, receipt."indexGzip" ${scanTaskJoin} WHERE ${liveSymbolTask}
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND receipt."runOwner" = task."runOwner"
        AND receipt."runId" = ${runId} AND receipt.input->>'analysis' = ${analysis}
    `);
    const result = parseIndexDependencyScanResult(row?.result, analysis);
    return result && { result, index: row?.indexGzip ? Buffer.from(row.indexGzip) : undefined };
  }

}
