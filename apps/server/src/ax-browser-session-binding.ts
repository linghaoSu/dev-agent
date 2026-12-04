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

const safeHandle = /^[a-zA-Z0-9_-]{1,128}$/;

function executionHash(execution: AxExecutionIdentity): string {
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
  const hash = executionHash(input.execution);
  if (row?.status !== "RUNNING" || (row.generation ?? 0) !== input.generation || row.runOwner !== input.runOwner ||
      !row.runClaimUntil || row.runClaimUntil <= await databaseClock(tx) ||
      checkpoint?.backend !== "ax" || checkpoint.phase !== "running" || !checkpoint.processId ||
      executionHash(checkpoint.execution) !== hash) return null;
  return hash;
}

export function postgresAxBrowserSessions(db: Pick<PrismaClient, "$transaction" | "axBrowserSessionBinding">) {
  async function activeBinding(task: Task): Promise<{ gridSessionId: string | null; displayId: string | null } | null> {
    const { id, generation, runOwner, runnerExecution } = task;
    if (!runOwner || runnerExecution?.backend !== "ax") return null;
    return db.$transaction(async (tx) => {
      const hash = await currentExecution(tx, { taskId: id, generation: generation ?? 0, runOwner, execution: runnerExecution.execution });
      if (!hash) return null;
      return tx.axBrowserSessionBinding.findFirst({
        where: { taskId: id, generation: generation ?? 0, runOwner, executionHash: hash, closedAt: null },
        select: { gridSessionId: true, displayId: true },
      });
    });
  }

  return {
    /** The broker may dispatch only when this returns true. */
    async reserve(input: PendingBrowserSession): Promise<boolean> {
      if (!safeHandle.test(input.requestId)) return false;
      return db.$transaction(async (tx) => {
        const hash = await currentExecution(tx, input);
        if (!hash) return false;
        const key = { taskId: input.taskId, generation: input.generation };
        const result = await tx.axBrowserSessionBinding.createMany({
          data: { ...key, runOwner: input.runOwner, executionHash: hash, requestId: input.requestId },
          skipDuplicates: true,
        });
        return result.count === 1;
      });
    },
    /** Called only with the exact successful Grid response and broker-owned display. */
    async confirm(input: PendingBrowserSession, receipt: GridCreateReceipt): Promise<boolean> {
      if (!safeHandle.test(receipt.gridSessionId) || !safeHandle.test(receipt.displayId)) return false;
      try {
        // Record an authoritative response even if the owner lapsed while Grid
        // was creating it. It cannot become previewable under a new owner.
        const result = await db.axBrowserSessionBinding.updateMany({
          where: {
            taskId: input.taskId, generation: input.generation, runOwner: input.runOwner,
            executionHash: executionHash(input.execution), requestId: input.requestId, gridSessionId: null,
          },
          data: receipt,
        });
        return result.count === 1;
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return false;
        throw error;
      }
    },
    async markClosed(input: PendingBrowserSession, receipt: GridCreateReceipt): Promise<boolean> {
      const result = await db.axBrowserSessionBinding.updateMany({
        where: {
          taskId: input.taskId, generation: input.generation, runOwner: input.runOwner,
          executionHash: executionHash(input.execution), requestId: input.requestId, ...receipt, closedAt: null,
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
    /** Trust the broker's frozen request only while it still owns the running task. */
    async permitsCommand(input: PendingBrowserSession, display: GridCreateReceipt): Promise<boolean> {
      return db.$transaction(async (tx) => {
        const hash = await currentExecution(tx, input);
        if (!hash) return false;
        return Boolean(await tx.axBrowserSessionBinding.findFirst({
          where: {
            taskId: input.taskId, generation: input.generation, runOwner: input.runOwner, executionHash: hash,
            requestId: input.requestId, ...display, closedAt: null,
          },
          select: { requestId: true },
        }));
      });
    },
    /** Used for each authenticated upgrade, even after the detail URL was issued. */
    async matchesLiveDisplay(task: Task, display: GridCreateReceipt): Promise<boolean> {
      const binding = await activeBinding(task);
      return Boolean(binding?.gridSessionId === display.gridSessionId && binding.displayId === display.displayId);
    },
  };
}
