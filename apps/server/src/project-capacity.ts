import type { Task, TriggerType } from "@ci-agent/shared";
import { Prisma } from "@prisma/client";
import type { PrismaTaskStoreTransactionClient } from "./prisma-store.ts";
import { PROJECT_CAPACITY_WAIT_KEY } from "./runner-route.ts";
import type { TransactionRetryPolicy } from "./transaction-retry.ts";

export interface ProjectCapacity {
  limit: number;
  excludedTriggers: TriggerType[];
  retryAt: string;
  attempts: number;
  transactionRetry?: TransactionRetryPolicy;
}

// Only a worker that will release the slot on exit may leave one behind.
export const LIMITED_RUN_PREFIX = "limited:";
export const PROCESS_TASK_CLAIM_TIMEOUT_MS = 30 * 60_000;

/** Cancellation revokes the business lease immediately. Keep only its original
 * expiry and identity for capacity accounting while the old execution exits. */
export function projectStopPatch(task: Pick<Task, "id" | "status" | "workerPhase" | "runOwner" | "runClaimUntil" | "payload">) {
  if (task.status !== "RUNNING" || task.workerPhase !== "EXECUTING" ||
      !task.runOwner?.startsWith(LIMITED_RUN_PREFIX) || !task.runClaimUntil) return {};
  const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload)
    ? task.payload : { webhook: task.payload };
  return { payload: { ...payload, [PROJECT_CAPACITY_WAIT_KEY]: {
    taskId: task.id, stoppingOwner: task.runOwner, stoppingUntil: Date.parse(task.runClaimUntil),
  } } };
}

/** Public and private claims must read the same set in their Serializable transactions. */
export async function runningProjectTasks(tx: Pick<PrismaTaskStoreTransactionClient, "$queryRaw">,
  projectId: number, capacity: ProjectCapacity, now = Date.now()) {
  // The native observer can return before the Actor reaper has finished.
  // Session Actors are independent of the cancelled task's execution.
  const [row] = await tx.$queryRaw<{ occupied: number }[]>(Prisma.sql`
    SELECT count(*)::int AS occupied FROM "Task" t WHERE t."projectId" = ${projectId}
      ${capacity.excludedTriggers.length ? Prisma.sql`AND t.trigger::text NOT IN (${Prisma.join(capacity.excludedTriggers)})` : Prisma.empty}
      AND (t.status = 'RUNNING' OR (t.status = 'CANCELLED'
        AND t."completedAt" >= ${new Date(now - PROCESS_TASK_CLAIM_TIMEOUT_MS)}
        AND t."payloadJson"#>>'{projectCapacityWait,taskId}' = t.id
        AND t."payloadJson"#>'{projectCapacityWait,stoppingUntil}' > to_jsonb(${now}::bigint)
        AND (t."payloadJson"#>>'{projectCapacityWait,stoppingOwner}' IS NOT NULL OR EXISTS (
          SELECT 1 FROM "SubstrateActorRun" r WHERE r."taskId" = t.id AND r."runId" = t."substrateReviewRunId"
            AND r."sessionId" IS NULL AND r.state <> 'released'
        ))))`);
  return row!.occupied;
}

export function projectCapacityDelay(taskId: string, payload: unknown, capacity: ProjectCapacity, priorDelay = false) {
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { webhook: payload };
  const { retryAt, attempts } = capacity;
  const wait = { taskId, retryAt, attempts, ...(priorDelay && { priorDelay }) };
  return { processAfter: retryAt, payload: { ...record, [PROJECT_CAPACITY_WAIT_KEY]: wait } };
}
