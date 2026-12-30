import { setTimeout as sleep } from "node:timers/promises";
import type { PersonalTaskStatus, Task } from "@ci-agent/shared";
import { taskConsoleUrl } from "./reporter.ts";
import type { TaskStore } from "./store.ts";
import { isReportFailureStatus, isReportSuccessStatus } from "./worker-support/report-status.ts";

// Both readers use the persisted task and accepted requesters. Delivery receipts never determine site visibility.
export function personalTaskStatus(task: Task, requesters: readonly number[], viewer: number | undefined,
  publicBaseUrl: string): PersonalTaskStatus | undefined {
  if (!viewer || task.privateReviewQuestion || !requesters.includes(viewer)) return;
  const action = task.status === "PENDING" && task.awaitingActorOauthUserId === viewer && task.awaitingActorOauthSince;
  const phase = action ? "action_required"
    : task.status === "PENDING" ? "queued"
    : task.status === "RUNNING" ? "running"
    : isReportSuccessStatus(task.status) ? "succeeded"
    : isReportFailureStatus(task.status) ? "failed"
    : task.status === "CANCELLED" || task.status === "SUPERSEDED" ? "cancelled" : undefined;
  if (!phase) return;
  return {
    taskId: task.id, project: task.project.pathWithNamespace, phase, status: task.status,
    ...(action ? { actionSince: action } : {}), url: taskConsoleUrl(publicBaseUrl, task.id),
  };
}

export type PersonalTaskDelivery = (taskId: string) => Promise<void>;

const deliveries = new WeakMap<TaskStore, PersonalTaskDelivery>();

export function watchPersonalTasks(store: TaskStore, deliver: PersonalTaskDelivery) {
  deliveries.set(store, deliver);
  return () => deliveries.delete(store);
}

// Never wait for messaging from a webhook, a task claim, or a cancellation.
export function personalTaskChanged(store: TaskStore, taskId: string): void {
  const deliver = deliveries.get(store);
  if (!deliver) return;
  void Promise.resolve().then(() => deliver(taskId)).catch(async () => {
    await sleep(500);
    if (deliveries.get(store) === deliver) await deliver(taskId);
  }).catch(() => console.warn("Personal task update unavailable", { taskId }));
}
