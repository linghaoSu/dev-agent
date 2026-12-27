import type { TriggerType } from "@ci-agent/shared";
import { PROJECT_CAPACITY_WAIT_KEY } from "./runner-route.ts";
import type { TransactionRetryPolicy } from "./transaction-retry.ts";

export interface ProjectCapacity {
  limit: number;
  excludedTriggers: TriggerType[];
  retryAt: string;
  attempts: number;
  transactionRetry?: TransactionRetryPolicy;
}

/** Public and private claims must read the same set in their Serializable transactions. */
export function runningProjectTasks(projectId: number, capacity: ProjectCapacity) {
  return { projectId, status: "RUNNING" as const, trigger: { notIn: capacity.excludedTriggers } };
}

export function projectCapacityDelay(taskId: string, payload: unknown, capacity: ProjectCapacity, priorDelay = false) {
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { webhook: payload };
  const { retryAt, attempts } = capacity;
  const wait = { taskId, retryAt, attempts, ...(priorDelay && { priorDelay }) };
  return { processAfter: retryAt, payload: { ...record, [PROJECT_CAPACITY_WAIT_KEY]: wait } };
}
