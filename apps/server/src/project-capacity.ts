import type { ProjectSlot, Task, TriggerType } from "@ci-agent/shared";
import { Prisma } from "@prisma/client";
import type { PrismaTaskStoreTransactionClient } from "./prisma-store.ts";
import { isPinnedSubstrateReview, PROJECT_CAPACITY_WAIT_KEY } from "./runner-route.ts";
import type { TaskStore } from "./store.ts";
import type { TaskQueueAdapter } from "./task-queue.ts";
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

export async function enqueueProjectSlot(next: string | undefined, enqueue?: TaskQueueAdapter["enqueue"]) {
  // Advance an in-memory timer and give BullMQ a distinct job ID even when
  // the previous delivery has not returned yet.
  if (next) await enqueue?.(next, { delayMs: 1, projectSlotHandoff: true });
}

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

function stoppingSlot(task: Task) {
  if (task.status !== "CANCELLED" || !task.startedAt || task.privateReviewQuestion) return;
  const wait = (task.payload as Record<string, {
    taskId?: string; stoppingOwner?: string; stoppingUntil?: number; workerSettledAt?: number;
  }> | undefined)?.[PROJECT_CAPACITY_WAIT_KEY];
  if (wait?.taskId !== task.id || typeof wait.stoppingUntil !== "number" ||
      !Number.isFinite(new Date(wait.stoppingUntil).getTime())) return;
  const until = wait.stoppingUntil;
  if (wait.stoppingOwner) return { until };
  const settled = wait.workerSettledAt;
  if (typeof settled !== "number" || !Number.isFinite(new Date(settled).getTime())) return;
  return { until, settled, checkActor: settled < until && isPinnedSubstrateReview(task) };
}

/** The list needs only current holds. Check all outstanding native cleanups in one read. */
export async function heldProjectSlots(store: Pick<TaskStore, "projectSlotActors">, tasks: Task[], now = Date.now()) {
  const held = new Set<string>();
  const native: string[] = [];
  for (const task of tasks) {
    const slot = stoppingSlot(task);
    if (!slot || slot.until <= now) continue;
    if (slot.settled === undefined) held.add(task.id);
    else if (slot.checkActor) native.push(task.id);
  }
  if (native.length) {
    for (const [id, releasedAt] of await store.projectSlotActors(native)) {
      if (releasedAt === null) held.add(id);
    }
  }
  return held;
}

/** Capacity and runner exit are separate observations. Older tasks have no reliable release timestamp. */
export async function cancelledProjectSlot(store: Pick<TaskStore, "projectSlotActors">, task: Task,
  now = Date.now()): Promise<ProjectSlot | undefined> {
  const slot = stoppingSlot(task);
  if (!slot) return;
  const { until } = slot;
  let { settled } = slot;
  if (slot.checkActor) {
    const releasedAt = (await store.projectSlotActors([task.id])).get(task.id);
    if (releasedAt !== undefined) settled = releasedAt ? Math.max(slot.settled, releasedAt.getTime()) : undefined;
  }
  if (settled !== undefined && settled < until) return { state: "released", at: new Date(settled).toISOString() };
  return { state: now >= until ? "expired" : "held", at: new Date(until).toISOString() };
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
