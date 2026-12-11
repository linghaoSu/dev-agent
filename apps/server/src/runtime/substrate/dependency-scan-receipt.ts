import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  GO_SCAN_INPUT_MAX_BYTES, parseGoDependencyScanInput, parseGoDependencyScanResult,
} from "@ci-agent/shared";
import type { SubstrateActorIdentity } from "./review-receipt.ts";

type Input = NonNullable<ReturnType<typeof parseGoDependencyScanInput>>;
type Result = NonNullable<ReturnType<typeof parseGoDependencyScanResult>>;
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

export class SubstrateDependencyScanReceipts {
  constructor(private readonly db: ReceiptDb, private readonly repositoryOrigin: string) {}

  async staged(claim: TaskClaim): Promise<Input | undefined> {
    const [row] = await this.db.$queryRaw<{ input: unknown }[]>(Prisma.sql`
      SELECT receipt.input ${scanTaskJoin} WHERE ${liveSymbolTask}
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner}
    `);
    return parseGoDependencyScanInput(row?.input, this.repositoryOrigin);
  }

  stage(claim: TaskClaim, value: Omit<Input, "runId">): Promise<Input | undefined> {
    return this.db.$transaction(async tx => {
      const [task] = await tx.$queryRaw<{ generation: number }[]>(Prisma.sql`
        SELECT COALESCE(task.generation, 0) AS generation FROM "Task" AS task WHERE ${liveSymbolTask}
          AND id = ${claim.taskId} AND "runOwner" = ${claim.runOwner} FOR UPDATE
      `);
      if (!task) return undefined;
      const runId = "scan-" + createHash("sha256").update(JSON.stringify([claim.taskId, task.generation])).digest("hex").slice(0, 40);
      const input = parseGoDependencyScanInput({ ...value, runId, modules: [...new Set(value.modules)].sort() }, this.repositoryOrigin);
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

  async input(actor: SubstrateActorIdentity): Promise<Input | undefined> {
    const [row] = await this.db.$queryRaw<{ input: unknown }[]>(Prisma.sql`
      SELECT receipt.input ${sameActor(actor)} AND receipt.result IS NULL
    `);
    return parseGoDependencyScanInput(row?.input, this.repositoryOrigin);
  }

  recordResult(actor: SubstrateActorIdentity, runId: string, result: Result): Promise<"accepted" | "conflict" | "missing"> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ result: unknown }[]>(Prisma.sql`
        SELECT receipt.result ${sameActor(actor)} AND receipt."runId" = ${runId} AND receipt."targetSha" = ${result.targetSha}
          FOR UPDATE OF task, actor, receipt
      `);
      if (!row) return "missing";
      if (row.result !== null) {
        return isDeepStrictEqual(parseGoDependencyScanResult(row.result), parseGoDependencyScanResult(result)) ? "accepted" : "conflict";
      }
      await tx.substrateDependencyScanReceipt.update({ where: { runId }, data: { result } });
      return "accepted";
    });
  }

  async result(claim: TaskClaim, runId: string): Promise<Result | undefined> {
    const [row] = await this.db.$queryRaw<{ result: unknown }[]>(Prisma.sql`
      SELECT receipt.result ${scanTaskJoin} WHERE ${liveSymbolTask}
        AND task.id = ${claim.taskId} AND task."runOwner" = ${claim.runOwner} AND receipt."runOwner" = task."runOwner"
        AND receipt."runId" = ${runId}
    `);
    return parseGoDependencyScanResult(row?.result);
  }
}
