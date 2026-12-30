import type { Task } from "@ci-agent/shared";

export type RunnerRoute = "docker" | "ax";

/** payload 上记录路由的键（R2b 在领取时写入，之后不再改）。重跑的新任务不继承（provider-config.ts SOURCE_TASK_RUNTIME_FIELDS）。 */
export const RUNNER_ROUTE_PAYLOAD_KEY = "runnerRoute";
export const SUBSTRATE_WORKER_WAIT_KEY = "substrateWorkerWait";
export const PROJECT_CAPACITY_WAIT_KEY = "projectCapacityWait";

function payloadRecord(payload: unknown): Record<string, unknown> | undefined {
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : undefined;
}

export function isPinnedSubstratePrivateQuestion(task: Pick<Task, "payload">): boolean {
  return payloadRecord(task.payload)?.runnerSubstratePrivateQuestion === true;
}

export function isPinnedSubstrateReview(task: Pick<Task, "payload">): boolean {
  return payloadRecord(task.payload)?.runnerSubstrateReview === true;
}

export function hasSubstrateWorkerWaitMarker(task: Pick<Task, "id" | "payload">): boolean {
  return isPinnedSubstrateReview(task) && payloadRecord(task.payload)?.[SUBSTRATE_WORKER_WAIT_KEY] === task.id;
}

export function isWaitingForSubstrateWorker(task: Task): boolean {
  return task.status === "RUNNING" && Boolean(task.runOwner)
    && Date.parse(task.runClaimUntil ?? "") > Date.now() && hasSubstrateWorkerWaitMarker(task);
}

/** A different task or a different delay (for example OAuth) cannot inherit this wait. */
export function projectCapacityWaitAttempts(task: Pick<Task, "id" | "status" | "processAfter" | "payload">): number {
  if (task.status !== "PENDING" || !task.processAfter) return 0;
  const wait = payloadRecord(payloadRecord(task.payload)?.[PROJECT_CAPACITY_WAIT_KEY]);
  if (!wait || wait.taskId !== task.id || wait.retryAt !== task.processAfter) return 0;
  return typeof wait.attempts === "number" && Number.isSafeInteger(wait.attempts) && wait.attempts > 0 ? wait.attempts : 0;
}

export function payloadWithSubstrateReview(payload: unknown): Record<string, unknown> {
  return { ...(payloadRecord(payload) ?? {}), runnerSubstrateReview: true };
}

/** Legacy execution identities must never be dispatched to a Docker container. */
export function hasAxRecord(task: Pick<Task, "payload"> & Partial<Pick<Task, "runnerExecution">>): boolean {
  const payload = payloadRecord(task.payload);
  const sandbox = payloadRecord(payload?.runnerSandbox);
  return task.runnerExecution?.backend === "ax" || sandbox?.backend === "ax" || payload?.runnerControlledBackend !== undefined;
}

/** R2b 记录的路由；没有记录或值不认识时返回 undefined。已有 AX 记录的任务视为 AX。 */
export function savedRunnerRoute(task: Pick<Task, "payload"> & Partial<Pick<Task, "runnerExecution">>): RunnerRoute | undefined {
  if (hasAxRecord(task)) return "ax";
  const value = payloadRecord(task.payload)?.[RUNNER_ROUTE_PAYLOAD_KEY];
  return value === "docker" || value === "ax" ? value : undefined;
}

export function isPublicMergeRequestAsk(task: Pick<Task, "trigger" | "mergeRequest" | "payload" | "runnerExecution">): boolean {
  return task.trigger === "SESSION_ASK" && Boolean(task.mergeRequest) && (isPinnedSubstrateReview(task) || savedRunnerRoute(task) === "ax");
}

/** 写入路由后的新 payload（不碰存储）。 */
export function payloadWithRunnerRoute(payload: unknown, route: RunnerRoute): Record<string, unknown> {
  return { ...(payloadRecord(payload) ?? {}), [RUNNER_ROUTE_PAYLOAD_KEY]: route };
}
