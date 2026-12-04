import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { AxExecutionIdentity, RunnerExecutionCheckpoint, Task } from "@ci-agent/shared";
import { databaseClock } from "./prisma-store.ts";

interface BrowserExecution {
  taskId: string;
  generation: number;
  runOwner: string;
  execution: AxExecutionIdentity;
}

export interface PendingBrowserSession extends BrowserExecution {
  requestId: string;
}

export interface GridCreateReceipt {
  gridSessionId: string;
  displayId: string;
}

/** Stable operator slot and deployment epoch, with a unique lease per use. */
export interface AxBrowserSlot {
  slotId: string;
  slotEpoch: string;
  displayId: string;
}

const safeHandle = /^[a-zA-Z0-9_-]{1,128}$/;

export function axBrowserExecutionHash(execution: AxExecutionIdentity): string {
  return createHash("sha256").update(JSON.stringify([
    execution.task.atespace, execution.task.name, execution.executionId,
    execution.requestHash, execution.requestPath, execution.directory,
  ])).digest("hex");
}

async function currentExecution(tx: Prisma.TransactionClient, input: BrowserExecution) {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${input.taskId} FOR UPDATE`);
  const row = await tx.task.findUnique({
    where: { id: input.taskId },
    select: { status: true, generation: true, runOwner: true, runClaimUntil: true, runnerExecutionJson: true },
  });
  const checkpoint = row?.runnerExecutionJson as unknown as RunnerExecutionCheckpoint | undefined;
  const hash = axBrowserExecutionHash(input.execution);
  if (row?.status !== "RUNNING" || (row.generation ?? 0) !== input.generation || row.runOwner !== input.runOwner ||
      !row.runClaimUntil || row.runClaimUntil <= await databaseClock(tx) ||
      checkpoint?.backend !== "ax" || checkpoint.phase !== "running" || !checkpoint.processId ||
      axBrowserExecutionHash(checkpoint.execution) !== hash) return null;
  return hash;
}

export function postgresAxBrowserSessions(db: Pick<PrismaClient, "$transaction" | "axBrowserSessionBinding">) {
  async function activeBinding(task: Task): Promise<{ requestId: string; gridSessionId: string | null; displayId: string | null } | null> {
    const { id, generation, runOwner, runnerExecution } = task;
    if (!runOwner || runnerExecution?.backend !== "ax") return null;
    return db.$transaction(async (tx) => {
      const hash = await currentExecution(tx, { taskId: id, generation: generation ?? 0, runOwner, execution: runnerExecution.execution });
      if (!hash) return null;
      return tx.axBrowserSessionBinding.findFirst({
        where: { taskId: id, generation: generation ?? 0, runOwner, executionHash: hash, closedAt: null },
        select: { requestId: true, gridSessionId: true, displayId: true },
      });
    });
  }

  return {
    /** The broker may dispatch only when this returns true. */
    async reserve(input: PendingBrowserSession, slot?: AxBrowserSlot): Promise<boolean> {
      if (!safeHandle.test(input.requestId) || slot &&
          ![slot.slotId, slot.slotEpoch, slot.displayId].every(value => safeHandle.test(value))) return false;
      return db.$transaction(async (tx) => {
        const hash = await currentExecution(tx, input);
        if (!hash) return false;
        const key = { taskId: input.taskId, generation: input.generation };
        const result = await tx.axBrowserSessionBinding.createMany({
          data: { ...key, runOwner: input.runOwner, executionHash: hash, requestId: input.requestId, ...slot },
          skipDuplicates: true,
        });
        return result.count === 1;
      });
    },
    /** Record the first dispatch before calling Grid. A stale owner or duplicate may not call it. */
    async beginSlotDispatch(input: PendingBrowserSession, slot: AxBrowserSlot): Promise<boolean> {
      return db.$transaction(async tx => {
        const hash = await currentExecution(tx, input);
        if (!hash) return false;
        const updated = await tx.axBrowserSessionBinding.updateMany({
          where: {
            taskId: input.taskId, generation: input.generation, runOwner: input.runOwner, executionHash: hash,
            requestId: input.requestId, slotId: slot.slotId, slotEpoch: slot.slotEpoch, displayId: slot.displayId,
            dispatchStartedAt: null, gridSessionId: null, closedAt: null,
          },
          data: { dispatchStartedAt: await databaseClock(tx) },
        });
        return updated.count === 1;
      });
    },
    /** Resolve a durable lease independently of a broker's in-memory state. */
    async readSlot(input: PendingBrowserSession, displayId: string) {
      return db.axBrowserSessionBinding.findFirst({
        where: {
          taskId: input.taskId, generation: input.generation, runOwner: input.runOwner,
          executionHash: axBrowserExecutionHash(input.execution), requestId: input.requestId, displayId, closedAt: null,
          slotId: { not: null }, slotEpoch: { not: null },
        },
        select: { slotId: true, slotEpoch: true, gridSessionId: true, dispatchStartedAt: true },
      });
    },
    /** Called only with the exact successful Grid response and broker-owned display. */
    async confirm(input: PendingBrowserSession, receipt: GridCreateReceipt, slot?: AxBrowserSlot): Promise<boolean> {
      if (slot && receipt.displayId !== slot.displayId) return false;
      if (!safeHandle.test(receipt.gridSessionId) || !safeHandle.test(receipt.displayId)) return false;
      try {
        // Record an authoritative response even if the owner lapsed while Grid
        // was creating it. It cannot become previewable under a new owner.
        const result = await db.axBrowserSessionBinding.updateMany({
          where: {
            taskId: input.taskId, generation: input.generation, runOwner: input.runOwner,
            executionHash: axBrowserExecutionHash(input.execution), requestId: input.requestId, gridSessionId: null, closedAt: null,
            ...(slot ? { slotId: slot.slotId, slotEpoch: slot.slotEpoch, displayId: slot.displayId, dispatchStartedAt: { not: null } }
              : { slotId: null }),
          },
          data: receipt,
        });
        return result.count === 1;
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return false;
        throw error;
      }
    },
    /** Only after the trusted caller proves dispatch did not occur or the
     * original request was definitively rejected before creating a session. */
    async retireRejected(input: PendingBrowserSession, evidence: "not-dispatched" | "confirmed-no-session", slot?: AxBrowserSlot): Promise<boolean> {
      if (evidence !== "not-dispatched" && evidence !== "confirmed-no-session") return false;
      const result = await db.axBrowserSessionBinding.updateMany({
        where: {
          taskId: input.taskId, generation: input.generation, runOwner: input.runOwner,
          executionHash: axBrowserExecutionHash(input.execution), requestId: input.requestId,
          gridSessionId: null, closedAt: null,
          ...(slot ? {
            slotId: slot.slotId, slotEpoch: slot.slotEpoch, displayId: slot.displayId,
            dispatchStartedAt: evidence === "not-dispatched" ? null : { not: null },
          } : { slotId: null, displayId: null }),
        },
        data: { closedAt: new Date() },
      });
      return result.count === 1;
    },
    /** A close write may have committed before the database response was lost. */
    async hasClosed(input: PendingBrowserSession, receipt: GridCreateReceipt, slot?: AxBrowserSlot): Promise<boolean> {
      if (slot && receipt.displayId !== slot.displayId) return false;
      return Boolean(await db.axBrowserSessionBinding.findFirst({
        where: {
          taskId: input.taskId, generation: input.generation, runOwner: input.runOwner,
          executionHash: axBrowserExecutionHash(input.execution), requestId: input.requestId, closedAt: { not: null },
          ...(slot ? { slotId: slot.slotId, slotEpoch: slot.slotEpoch } : { slotId: null }),
          OR: [receipt, { gridSessionId: null, displayId: slot?.displayId ?? null }],
        },
        select: { requestId: true },
      }));
    },
    async markClosed(input: PendingBrowserSession, receipt: GridCreateReceipt): Promise<boolean> {
      const result = await db.axBrowserSessionBinding.updateMany({
        where: {
          taskId: input.taskId, generation: input.generation, runOwner: input.runOwner,
          executionHash: axBrowserExecutionHash(input.execution), requestId: input.requestId, ...receipt, closedAt: null,
        },
        data: { closedAt: new Date() },
      });
      return result.count === 1;
    },
    async previewStatus(task: Task): Promise<"pending" | "ready" | undefined> {
      const binding = await activeBinding(task);
      if (!binding) return undefined;
      return binding.gridSessionId && binding.displayId ? "ready" : "pending";
    },
    /** WebDriver commands require the original running attempt and its exact Grid/display receipt. */
    async permitsCommand(input: PendingBrowserSession, display: GridCreateReceipt): Promise<boolean> {
      return db.$transaction(async tx => {
        const hash = await currentExecution(tx, input);
        if (!hash) return false;
        return Boolean(await tx.axBrowserSessionBinding.findFirst({
          where: {
            taskId: input.taskId, generation: input.generation, runOwner: input.runOwner, executionHash: hash,
            requestId: input.requestId, gridSessionId: display.gridSessionId, displayId: display.displayId, closedAt: null,
          },
          select: { requestId: true },
        }));
      });
    },
    async readLiveDisplay(task: Task) {
      const current = await activeBinding(task);
      if (!current?.gridSessionId || !current.displayId || !task.runOwner || task.runnerExecution?.backend !== "ax") return undefined;
      return {
        request: {
          taskId: task.id, generation: task.generation ?? 0, runOwner: task.runOwner, execution: task.runnerExecution.execution,
          requestId: current.requestId,
        },
        receipt: { gridSessionId: current.gridSessionId, displayId: current.displayId },
      };
    },
    /** Used for each authenticated upgrade, even after the detail URL was issued. */
    async matchesLiveDisplay(task: Task, display: GridCreateReceipt): Promise<boolean> {
      const binding = await activeBinding(task);
      return Boolean(binding?.gridSessionId === display.gridSessionId && binding.displayId === display.displayId);
    },
  };
}

/** Keep tombstones while their Task can still present an old request. An open
 * or unknown Grid request survives even if Task retention removed its Task. */
export function reapClosedAxBrowserSessions(db: Pick<PrismaClient, "$executeRaw">, cutoff: Date): Promise<number> {
  return db.$executeRaw(Prisma.sql`
    WITH retired AS (
      SELECT binding."taskId", binding.generation, binding."requestId"
      FROM "AxBrowserSessionBinding" binding
      WHERE binding."closedAt" < ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM "Task" WHERE id = binding."taskId")
      ORDER BY binding."closedAt", binding."taskId", binding.generation, binding."requestId"
      LIMIT 200
      FOR UPDATE OF binding SKIP LOCKED
    )
    DELETE FROM "AxBrowserSessionBinding" binding USING retired
    WHERE binding."taskId" = retired."taskId" AND binding.generation = retired.generation
      AND binding."requestId" = retired."requestId"
  `);
}
