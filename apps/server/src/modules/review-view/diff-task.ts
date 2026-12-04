import type { Task } from "@ci-agent/shared";

import type { ReviewViewRecord, ReviewViewStore, TaskQueueStore } from "../../store.ts";
import { createReviewViewTaskVia, type ReviewViewTaskInput, type ReviewViewTasks } from "./task-port.ts";

/**
 * docs/design/review-view-design.md §19.3.2: a comparison diff the view task
 * did not precompute is computed on demand by a light task — no agent, no
 * container: a snapshot of the view's head (holding both ends) and a few
 * seconds of git. It reuses the `MR_REVIEW_VIEW_HOVER` trigger (its lane,
 * concurrency, snapshot and cancellation) under its own payload key, so
 * nothing that reads hover payloads mistakes it for a hover run.
 */
export const REVIEW_VIEW_DIFF_PAYLOAD_KEY = "reviewViewDiff";

export interface ReviewViewDiffTaskPayload {
  viewId: string;
  /** The review the view belongs to; the console nests the task under it. */
  reviewTaskId: string;
  key: string;
  fromSha: string;
  toSha: string;
}

export function reviewViewDiffTaskPayloadOf(payload: unknown): ReviewViewDiffTaskPayload | undefined {
  if (!isRecord(payload) || !isRecord(payload[REVIEW_VIEW_DIFF_PAYLOAD_KEY])) return undefined;
  const raw = payload[REVIEW_VIEW_DIFF_PAYLOAD_KEY];
  const { viewId, reviewTaskId, key, fromSha, toSha } = raw;
  if (![viewId, reviewTaskId, key, fromSha, toSha].every((value) => typeof value === "string" && value.length > 0)) return undefined;
  return { viewId, reviewTaskId, key, fromSha, toSha } as ReviewViewDiffTaskPayload;
}

export interface EnsureReviewViewDiffTaskInput {
  store: Pick<TaskQueueStore, "getTask"> & Pick<ReviewViewStore, "claimReviewViewDiff" | "saveReviewViewDiff">;
  /** 建任务与建任务日志经任务入队端口（M7b）。 */
  tasks: ReviewViewTasks;
  view: ReviewViewRecord;
  fromSha: string;
  toSha: string;
  key: string;
}

/**
 * The comparison's row, PENDING with a task behind it unless it is already
 * there (any status). `task` is set when this call created the task — the
 * caller enqueues it. Undefined when the view is gone or has no task to copy
 * the project and MR from.
 */
export async function ensureReviewViewDiffTask(input: EnsureReviewViewDiffTaskInput): Promise<{ status: string; task?: Task } | undefined> {
  const { store, tasks, view, fromSha, toSha, key } = input;
  const claimed = await store.claimReviewViewDiff({ viewId: view.id, key, fromSha, toSha });
  if (!claimed) return undefined;
  if (!claimed.created) return { status: claimed.record.status };
  const source = (view.viewTaskId ? await store.getTask(view.viewTaskId) : undefined) ?? (await store.getTask(view.reviewTaskId));
  if (!source?.mergeRequest) {
    await store.saveReviewViewDiff({ viewId: view.id, key, fromSha, toSha, status: "FAILED", error: "视图的任务记录已不存在，无法计算这个对比" });
    return { status: "FAILED" };
  }
  const taskInput: ReviewViewTaskInput = {
    trigger: "MR_REVIEW_VIEW_HOVER",
    project: source.project,
    mergeRequest: source.mergeRequest,
    agent: source.agent,
    payload: {
      [REVIEW_VIEW_DIFF_PAYLOAD_KEY]: { viewId: view.id, reviewTaskId: view.reviewTaskId, key, fromSha, toSha } satisfies ReviewViewDiffTaskPayload,
    },
    headSha: view.headSha,
    lastReviewedSha: view.headSha,
    generation: view.generation,
    dedupeSuffix: `diff:${view.id}:${key}:${Date.now()}`,
    ...(source.triggerActor ? { triggerActor: source.triggerActor } : {}),
  };
  const created = await createReviewViewTaskVia(tasks, taskInput);
  if (!created.created) return { status: "PENDING" };
  await tasks.addLog(created.task.id, `Review view ${view.id}: diff ${fromSha.slice(0, 8)}..${toSha.slice(0, 8)} on demand`).catch(() => undefined);
  return { status: "PENDING", task: created.task };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
