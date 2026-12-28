import type { DiffSnapshot, Task } from "@ci-agent/shared";

import { reviewViewDiffTaskPayloadOf } from "./diff-task.ts";
import { defaultReviewViewHoverConfig, type ReviewViewHoverConfig } from "../../config.ts";
import { currentViewCheck, hoverBackfillCapMs } from "./hover.ts";
import { pendingHoverSummary, planHoverTargets, presentHoverSummary } from "./hover-index.ts";
import type { ReviewViewRecord, ReviewViewStore, TaskLogStore, TaskQueueStore } from "../../store.ts";
import { createReviewViewTaskVia, type ReviewViewTaskInput, type ReviewViewTasks } from "./task-port.ts";

/**
 * §18.8.5 hover types as a queued task (`MR_REVIEW_VIEW_HOVER`): installs,
 * extraction and the Go index still run in throwaway runner containers; the
 * task gives them a lifecycle — its own queue lane and concurrency, the normal
 * claim / heartbeat / cancel path, a reclaim after a restart, and the head
 * change interruption (§16.7) — instead of an in-process promise.
 *
 * The task is bound to its view through the payload only (no column): the
 * view id, the review it belongs to (the console nests it there) and the view
 * task that enqueued it.
 */
export const REVIEW_VIEW_HOVER_PAYLOAD_KEY = "reviewViewHover";

export interface ReviewViewHoverTaskPayload {
  viewId: string;
  /** The review the view belongs to; the console nests the task under it. */
  reviewTaskId: string;
  /** The view task that enqueued it, when there was one (absent after a restart recovery). */
  viewTaskId?: string;
  /** New producers select a store. Unmarked historical tasks read only legacy files. */
  handoff?: "file" | "postgres" | "published";
}

export function isReviewViewHoverTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "MR_REVIEW_VIEW_HOVER";
}

export function reviewViewHoverTaskPayloadOf(payload: unknown): ReviewViewHoverTaskPayload | undefined {
  if (!isRecord(payload) || !isRecord(payload[REVIEW_VIEW_HOVER_PAYLOAD_KEY])) return undefined;
  const raw = payload[REVIEW_VIEW_HOVER_PAYLOAD_KEY];
  const { viewId, reviewTaskId, viewTaskId, handoff } = raw;
  if (typeof viewId !== "string" || !viewId || typeof reviewTaskId !== "string" || !reviewTaskId) return undefined;
  return { viewId, reviewTaskId, ...(typeof viewTaskId === "string" && viewTaskId ? { viewTaskId } : {}),
    ...(handoff === "file" || handoff === "postgres" || handoff === "published" ? { handoff } : {}) };
}

function mergeRequestGroupKey(view: { projectId: number; mergeRequestIid: number }): string {
  return `mr:${view.projectId}:${view.mergeRequestIid}`;
}

const isActive = (task: Pick<Task, "status">) => task.status === "PENDING" || task.status === "RUNNING";

/** The view's hover task still PENDING or RUNNING, if any. */
export async function activeReviewViewHoverTask(
  store: Pick<TaskQueueStore, "listTaskGroupTasks">,
  view: Pick<ReviewViewRecord, "id" | "projectId" | "mergeRequestIid">,
  matches: (task: Task, payload: ReviewViewHoverTaskPayload) => boolean = () => true,
): Promise<Task | undefined> {
  const tasks = await store.listTaskGroupTasks(mergeRequestGroupKey(view));
  return tasks.find(task => {
    const payload = reviewViewHoverTaskPayloadOf(task.payload);
    return payload?.viewId === view.id && isReviewViewHoverTask(task) && isActive(task) && matches(task, payload);
  });
}

/** A pending index belongs only to a task of the currently bound producer. */
export async function hasActiveReviewViewHoverTask(store: Pick<TaskQueueStore, "listTaskGroupTasks">, view: ReviewViewRecord): Promise<boolean> {
  return Boolean(await activeReviewViewHoverTask(store, view, (_task, payload) => payload.viewTaskId === view.viewTaskId));
}

/** A live task may spend longer in the queue than the extraction budget. */
export async function readHoverSummary(
  store: Pick<TaskQueueStore, "listTaskGroupTasks"> & Pick<ReviewViewStore, "getReviewViewHoverSummary">,
  view: ReviewViewRecord, config?: ReviewViewHoverConfig,
) {
  const summary = await store.getReviewViewHoverSummary(view.id);
  if (!summary || (summary.status === "pending" && await hasActiveReviewViewHoverTask(store, view))) return summary;
  return presentHoverSummary(summary, {
    now: new Date(), capMs: hoverBackfillCapMs(config ?? defaultReviewViewHoverConfig("")), closed: view.status === "CLOSED",
  });
}

type CurrentViewStore = Parameters<typeof currentViewCheck>[0];

export interface EnsureReviewViewHoverTaskInput {
  store: Pick<TaskQueueStore, "listTaskGroupTasks" | "updateTaskIfStatus"> & Pick<ReviewViewStore, "saveReviewViewHover"> & CurrentViewStore;
  /** 建任务与建任务日志经任务入队端口（M7b）。 */
  tasks: ReviewViewTasks;
  view: ReviewViewRecord;
  /** The view's diff as prepare computed it (the row only has it once the view task finishes). */
  diff: DiffSnapshot;
  /** The task the hover task copies project, MR and agent from (the view task, or the review). */
  sourceTask: Pick<Task, "id" | "project" | "mergeRequest" | "agent" | "triggerActor">;
  /** Distinguishes runs on the same view (a regenerate, a recovery); part of the dedupe key. */
  nonce: string;
  handoff?: "file" | "postgres" | "published";
}

/**
 * §18.8.5: the view's hover task, created unless one is already active. The
 * view gets its `pending` row at once, so the page says 「类型信息生成中」
 * while the task waits for a slot. Undefined when the view has nothing to
 * hover or is not current (§18.8.3) — the caller computes the cheap
 * `unavailable` verdicts (an unsupported language) inline instead.
 */
export async function ensureReviewViewHoverTask(input: EnsureReviewViewHoverTaskInput): Promise<{ task: Task; created: boolean } | undefined> {
  const { store, tasks, view, sourceTask, diff } = input;
  if (planHoverTargets(diff).targets.length === 0) return undefined;
  const viewTaskId = sourceTask.id === view.reviewTaskId ? view.viewTaskId : sourceTask.id;
  if (viewTaskId !== view.viewTaskId) return undefined;
  const active = await activeReviewViewHoverTask(store, view, (_task, payload) => payload.viewTaskId === viewTaskId);
  if (active) return { task: active, created: false };
  if (await currentViewCheck(store, view)) return undefined;
  const payload: Record<string, unknown> = {
    [REVIEW_VIEW_HOVER_PAYLOAD_KEY]: {
      viewId: view.id,
      reviewTaskId: view.reviewTaskId,
      ...(viewTaskId ? { viewTaskId } : {}),
      ...(input.handoff ? { handoff: input.handoff } : {}),
    } satisfies ReviewViewHoverTaskPayload,
  };
  const taskInput: ReviewViewTaskInput = {
    trigger: "MR_REVIEW_VIEW_HOVER",
    project: sourceTask.project,
    ...(sourceTask.mergeRequest ? { mergeRequest: sourceTask.mergeRequest } : {}),
    agent: sourceTask.agent,
    payload,
    headSha: view.headSha,
    lastReviewedSha: view.headSha,
    generation: view.generation,
    dedupeSuffix: `hover:${view.id}:${input.nonce}`,
    ...(sourceTask.triggerActor ? { triggerActor: sourceTask.triggerActor } : {}),
  };
  const created = await createReviewViewTaskVia(tasks, taskInput);
  if (!created.created) return isActive(created.task) ? { task: created.task, created: false } : undefined;
  if (!(await store.saveReviewViewHover(view.id, { status: "pending", summary: pendingHoverSummary(diff), files: {} }, viewTaskId ?? null))) {
    // §18.8.3: no longer current by the time the row was written.
    await store.updateTaskIfStatus(created.task.id, "PENDING", {
      status: "CANCELLED",
      completedAt: new Date().toISOString(),
      errorMessage: "Review view is no longer current",
    });
    return undefined;
  }
  await tasks.addLog(created.task.id, `Review view ${view.id} hover task created from ${sourceTask.id}`).catch(() => undefined);
  return { task: created.task, created: true };
}

/**
 * §18.8.5 pre-warm: an `MR_REVIEW_VIEW_HOVER` task with no view yet, queued
 * when a review starts. It installs the dependencies (and downloads the Go
 * modules) the view's hover run will need, for head and base, and extracts
 * nothing. Same lane, concurrency and head-change interruption as the hover
 * task proper; nested under the review in the console.
 */
export interface ReviewViewHoverPrewarmPayload {
  reviewStoreOnly?: true;
  reviewTaskId: string;
  baseSha: string;
  startSha: string;
}

export function reviewViewHoverPrewarmOf(payload: unknown): ReviewViewHoverPrewarmPayload | undefined {
  if (!isRecord(payload) || !isRecord(payload[REVIEW_VIEW_HOVER_PAYLOAD_KEY])) return undefined;
  const raw = payload[REVIEW_VIEW_HOVER_PAYLOAD_KEY];
  const prewarm = raw["prewarm"];
  const { reviewTaskId } = raw;
  if (!isRecord(prewarm) || typeof reviewTaskId !== "string" || !reviewTaskId) return undefined;
  const { baseSha, startSha } = prewarm;
  if (typeof baseSha !== "string" || !baseSha) return undefined;
  return { reviewTaskId, baseSha, ...(prewarm.reviewStoreOnly === true ? { reviewStoreOnly: true as const } : {}), startSha: typeof startSha === "string" && startSha ? startSha : baseSha };
}

/**
 * review-view-design §18.8.5: ordinary hover warms once per head while the
 * task is retained. A browser-only retry is keyed by its last predecessor.
 */
export async function createReviewViewHoverPrewarmTask(input: {
  /** 建任务与建任务日志经任务入队端口（M7b）。 */
  tasks: ReviewViewTasks;
  retryStoreAfter?: string;
  review: Pick<Task, "id" | "project" | "mergeRequest" | "agent" | "headSha" | "generation" | "triggerActor">;
  baseSha: string;
  startSha: string;
}): Promise<Task | undefined> {
  const { tasks, review } = input;
  if (!review.mergeRequest || !review.headSha) return undefined;
  const created = await createReviewViewTaskVia(tasks, {
    trigger: "MR_REVIEW_VIEW_HOVER",
    project: review.project,
    mergeRequest: review.mergeRequest,
    agent: review.agent,
    payload: { [REVIEW_VIEW_HOVER_PAYLOAD_KEY]: { reviewTaskId: review.id, prewarm: {
      baseSha: input.baseSha, startSha: input.startSha, ...(input.retryStoreAfter ? { reviewStoreOnly: true } : {}),
    } } },
    headSha: review.headSha,
    lastReviewedSha: review.headSha,
    ...(typeof review.generation === "number" ? { generation: review.generation } : {}),
    dedupeSuffix: input.retryStoreAfter ? `review-store-after:${input.retryStoreAfter}` : "prewarm",
    dedupeAcrossStatuses: true,
    ...(review.triggerActor ? { triggerActor: review.triggerActor } : {}),
  });
  if (!created.created) return undefined;
  await tasks.addLog(created.task.id, input.retryStoreAfter ? `补充浏览器评审依赖缓存（评审 ${review.id}）` : `Dependency pre-warm for the hover types of review ${review.id}`).catch(() => undefined);
  return created.task;
}

/** Why a hover task is no longer worth running, or undefined while it is. */
export async function staleReviewViewHoverReason(store: CurrentViewStore, task: Pick<Task, "headSha" | "payload" | "project" | "mergeRequest">): Promise<string | undefined> {
  // §19.3.2: an on-demand comparison diff serves any version's reader, current or not; it is never stale.
  if (reviewViewDiffTaskPayloadOf(task.payload)) return undefined;
  if (reviewViewHoverPrewarmOf(task.payload)) {
    // §16.7: a pre-warm is for its head only, on an open MR.
    if (!task.mergeRequest) return "任务没有绑定 MR";
    const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (lifecycle && lifecycle.status !== "OPEN") return "MR 已关闭";
    if (lifecycle?.headSha && task.headSha && lifecycle.headSha !== task.headSha) return "MR 已有新的提交，旧版本不再预热依赖";
    return undefined;
  }
  const payload = reviewViewHoverTaskPayloadOf(task.payload);
  if (!payload) return "任务没有绑定视图";
  const view = await store.getReviewView(payload.viewId);
  if (view && view.viewTaskId !== payload.viewTaskId) return "类型信息任务的视图绑定已变更";
  const notCurrent = await currentViewCheck(store, view ?? payload.viewId);
  if (notCurrent || !view) return notCurrent ?? "视图已删除";
  // §16.7: a head change interrupts work bound to the old head, hover types included.
  const lifecycle = await store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
  if (lifecycle?.headSha && task.headSha && lifecycle.headSha !== task.headSha) return "MR 已有新的提交，旧版本不再计算类型信息";
  return undefined;
}

/**
 * §16.7 / §18.8.3: every active hover task of the MR whose view is no longer
 * current, or whose head the lifecycle has moved past, becomes SUPERSEDED; a
 * running one has its containers stopped, and the view's `pending` row is
 * deleted (the deploy idle gate counts them). Returns the interrupted ids.
 */
export async function preemptStaleReviewViewHoverTasks(
  store: Pick<TaskQueueStore, "listTaskGroupTasks" | "updateTaskIfStatus"> & Pick<ReviewViewStore, "deleteReviewViewHover"> & Pick<TaskLogStore, "addLog"> & CurrentViewStore,
  mergeRequest: { projectId: number; mergeRequestIid: number },
  cancelRunner: (taskId: string, reason: string) => Promise<void>,
): Promise<string[]> {
  const tasks = (await store.listTaskGroupTasks(mergeRequestGroupKey(mergeRequest)))
    .filter((task) => isReviewViewHoverTask(task) && isActive(task));
  const interrupted: string[] = [];
  for (const task of tasks) {
    const reason = await staleReviewViewHoverReason(store, task);
    if (!reason) continue;
    const superseded = await store.updateTaskIfStatus(task.id, task.status, {
      status: "SUPERSEDED",
      completedAt: new Date().toISOString(),
      errorMessage: reason,
    });
    if (!superseded) continue;
    await store.addLog(task.id, "system", `类型信息任务已取代：${reason}`).catch(() => undefined);
    const payload = reviewViewHoverTaskPayloadOf(task.payload);
    if (payload) await store.deleteReviewViewHover(payload.viewId, payload.viewTaskId ?? null).catch(() => undefined);
    if (task.status === "RUNNING") await Promise.resolve().then(() => cancelRunner(task.id, reason)).catch(() => undefined);
    interrupted.push(task.id);
  }
  return interrupted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
