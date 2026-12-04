import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { RunnerExecutionCheckpoint } from "@ci-agent/shared";
import { axBrowserExecutionHash } from "./ax-browser-session-binding.ts";
import { databaseClock, TERMINAL_TASK_STATUSES } from "./prisma-store.ts";

/** The allocator locates the existing frozen display lease from this receipt.
 * A replacement allocation or a user-supplied URL is never a close target. */
export interface AxBrowserRetirementTarget {
  taskId: string;
  generation: number;
  runOwner: string;
  requestId: string;
  executionHash: string;
  gridSessionId: string;
  displayId: string;
}

export interface AxBrowserRetirementPort {
  /** Confirm actual browser closure, viewer drain, and recording settlement
   * for this same lease. The operation may be repeated under the same identity. */
  retire(target: AxBrowserRetirementTarget, signal: AbortSignal): Promise<AxBrowserRetirementTarget>;
}

const terminalStatuses = new Set<string>(TERMINAL_TASK_STATUSES);
const retirementBudgetMs = 90_000;
const maxPerSweep = 8;

function receiptMatches(target: AxBrowserRetirementTarget, receipt: AxBrowserRetirementTarget): boolean {
  return target.taskId === receipt.taskId && target.generation === receipt.generation &&
    target.runOwner === receipt.runOwner && target.requestId === receipt.requestId &&
    target.executionHash === receipt.executionHash && target.gridSessionId === receipt.gridSessionId &&
    target.displayId === receipt.displayId;
}

export function createAxBrowserRetirement(db: Pick<PrismaClient, "$queryRaw" | "$transaction">, driver: AxBrowserRetirementPort) {
  let cursor: Pick<AxBrowserRetirementTarget, "taskId" | "generation" | "requestId"> | undefined;
  async function claim(target: AxBrowserRetirementTarget, token: string): Promise<boolean> {
    return db.$transaction(async tx => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${target.taskId} FOR UPDATE`);
      const task = await tx.task.findUnique({
        where: { id: target.taskId },
        select: { status: true, generation: true, runnerExecutionJson: true },
      });
      const checkpoint = task?.runnerExecutionJson as unknown as RunnerExecutionCheckpoint | undefined;
      if (!task || !terminalStatuses.has(task.status) ||
          (task.generation ?? 0) !== target.generation || checkpoint?.backend !== "ax" ||
          axBrowserExecutionHash(checkpoint.execution) !== target.executionHash) return false;
      const now = await databaseClock(tx);
      const reserved = await tx.axBrowserSessionBinding.updateMany({
        where: { ...target, closedAt: null, OR: [{ retirementClaimUntil: null }, { retirementClaimUntil: { lte: now } }] },
        data: { retirementOwner: token, retirementClaimUntil: new Date(now.getTime() + retirementBudgetMs) },
      });
      return reserved.count === 1;
    });
  }

  async function settle(target: AxBrowserRetirementTarget, token: string): Promise<boolean> {
    return db.$transaction(async tx => {
      const now = await databaseClock(tx);
      const confirmed = await tx.axBrowserSessionBinding.updateMany({
        // The verified driver may already have written closure for this same
        // exact lease. Only the current claim owner may settle its receipt.
        where: { ...target, retirementOwner: token, retirementClaimUntil: { gt: now } },
        data: { closedAt: now, retirementOwner: null, retirementClaimUntil: null },
      });
      return confirmed.count === 1;
    });
  }

  return async function retireTerminalAxBrowsers(signal?: AbortSignal): Promise<{ closed: number; retained: number }> {
    signal?.throwIfAborted();
    const statuses = TERMINAL_TASK_STATUSES.map(status => Prisma.sql`${status}::"TaskStatus"`);
    const targets = await db.$queryRaw<AxBrowserRetirementTarget[]>(Prisma.sql`
      SELECT binding."taskId", binding.generation, binding."runOwner", binding."requestId",
        binding."executionHash", binding."gridSessionId", binding."displayId"
      FROM "AxBrowserSessionBinding" binding JOIN "Task" task ON task.id = binding."taskId"
      WHERE task.status IN (${Prisma.join(statuses)}) AND COALESCE(task.generation, 0) = binding.generation
        AND binding."closedAt" IS NULL AND binding."gridSessionId" IS NOT NULL AND binding."displayId" IS NOT NULL
        AND (binding."retirementClaimUntil" IS NULL OR binding."retirementClaimUntil" <= CURRENT_TIMESTAMP)
        AND task."runnerExecutionJson"->>'backend' = 'ax'
        ${cursor ? Prisma.sql`AND (binding."taskId", binding.generation, binding."requestId") >
          (${cursor.taskId}, ${cursor.generation}, ${cursor.requestId})` : Prisma.empty}
      ORDER BY binding."taskId", binding.generation, binding."requestId"
      LIMIT ${maxPerSweep}
    `);
    cursor = targets.length === maxPerSweep ? targets.at(-1) : undefined;
    let closed = 0, retained = 0;
    for (const target of targets) {
      signal?.throwIfAborted();
      const token = randomUUID();
      if (!await claim(target, token)) continue;
      signal?.throwIfAborted();
      const budget = AbortSignal.timeout(retirementBudgetMs);
      const retirement = signal ? AbortSignal.any([signal, budget]) : budget;
      try {
        const receipt = await driver.retire(target, retirement);
        if (retirement.aborted || !receiptMatches(target, receipt) || !await settle(target, token)) retained++;
        else closed++;
      } catch {
        // Retain the original lease for a later attempt. A timeout is not a
        // receipt, and must not authorize reuse of this display.
        retained++;
      }
    }
    signal?.throwIfAborted();
    return { closed, retained };
  };
}
