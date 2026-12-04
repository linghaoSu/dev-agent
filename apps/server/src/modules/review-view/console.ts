/**
 * 审查视图任务在控制台的展示与单独取消（ports/task-handler.ts 的 TaskConsoleHooks，consolidation-plan-2026-11「1.3 的 MR 拆分」H6）。
 * 处理体从 app.ts 的 describeReviewViewChild / cancelReviewViewTaskOnly 逐字搬来；按操作员权限裁剪任务本身（task 字段）
 * 与带内核参数的取消（cancelTaskIfActive 加代理令牌吊销）留在平台。
 */
import type { Task } from "@ci-agent/shared";

import type { ModuleChildTaskSummary, TaskConsoleHooks } from "../../ports/task-handler.ts";
import type { TaskStore } from "../../store.ts";
import { failCompareExplanationRun, reviewViewCompareTaskPayloadOf, settleStaleComparison } from "./compare-task.ts";
import { reviewViewHoverDiffRef } from "./hover-diff-store.ts";
import { reviewViewDiffTaskPayloadOf } from "./diff-task.ts";
import { hasActiveReviewViewHoverTask, reviewViewHoverTaskPayloadOf } from "./hover-task.ts";
import { reviewViewTaskPayloadOf, settleStaleGeneratingView } from "./task.ts";

export interface ReviewViewConsoleDeps {
  store: TaskStore;
  settleCancelledHover?: ((task: Task) => Promise<void>) | undefined;
}

export function reviewViewConsoleHooks({ store, settleCancelledHover }: ReviewViewConsoleDeps): TaskConsoleHooks {
  /**
   * A view or comparison task as its review's detail shows it: the status of
   * the row it generates while that row is still bound to it (a regenerate
   * rebinds the row to a newer task, after which this task's own status is
   * its outcome). A row left GENERATING by a task that ended is settled here,
   * through the same path the view pages use.
   */
  async function describeReviewViewChild(task: Task): Promise<ModuleChildTaskSummary> {
    // §19.3.2: a comparison diff computed on demand rides the hover lane under its own payload.
    const diffPayload = reviewViewDiffTaskPayloadOf(task.payload);
    if (task.trigger === "MR_REVIEW_VIEW_HOVER" && diffPayload) {
      return { kind: "diff", viewId: diffPayload.viewId, status: task.status, ...(task.errorMessage ? { statusReason: task.errorMessage } : {}) };
    }
    if (task.trigger === "MR_REVIEW_VIEW_HOVER") {
      // §18.8.5: the task's own status; the types it produced show on the view page.
      const viewId = reviewViewHoverTaskPayloadOf(task.payload)?.viewId;
      return {
        kind: "hover",
        ...(viewId ? { viewId } : {}),
        status: task.status,
        ...(task.errorMessage ? { statusReason: task.errorMessage } : {}),
      };
    }
    if (task.trigger === "MR_REVIEW_VIEW_COMPARE") {
      const payload = reviewViewCompareTaskPayloadOf(task.payload);
      let comparison = payload ? await store.getReviewViewComparison(payload.comparisonId) : undefined;
      if (comparison?.taskId === task.id) comparison = await settleStaleComparison(store, comparison);
      const own = comparison?.taskId === task.id ? comparison : undefined;
      return {
        kind: "compare",
        ...(payload ? { viewId: payload.toViewId, comparisonId: payload.comparisonId } : {}),
        status: own?.status ?? task.status,
        ...(own?.statusReason ? { statusReason: own.statusReason } : !own && task.errorMessage ? { statusReason: task.errorMessage } : {}),
      };
    }
    const viewId = reviewViewTaskPayloadOf(task.payload)?.viewId;
    let view = viewId ? await store.getReviewView(viewId) : undefined;
    if (view?.viewTaskId === task.id) view = await settleStaleGeneratingView(store, view);
    const own = view?.viewTaskId === task.id ? view : undefined;
    return {
      kind: "view",
      ...(viewId ? { viewId } : {}),
      status: own?.status ?? task.status,
      ...(own?.statusReason ? { statusReason: own.statusReason } : !own && task.errorMessage ? { statusReason: task.errorMessage } : {}),
      ...(own?.status === "GENERATING" && own.progress
        ? { progress: { phase: own.progress.phase, groupsDone: own.progress.groupsDone, groupsTotal: own.progress.groupsTotal } }
        : {}),
    };
  }

  /**
   * Console cancel of a review-view or comparison task: that task alone. It
   * holds no review reservation, so the review that produced it, the MR
   * lifecycle and its pointers are never touched. The row it was generating
   * leaves GENERATING at once (FAILED with the reason, so it can be
   * regenerated) instead of waiting for the next read to notice.
   */
  async function cancelReviewViewTaskOnly(task: Task, cancelTask: (errorMessage: string) => Promise<boolean>): Promise<boolean> {
    const errorMessage = "Review view task cancelled by user";
    const cancelled = await cancelTask(errorMessage);
    if (!cancelled) return false;
    if (task.trigger === "MR_REVIEW_VIEW_COMPARE") {
      await failCompareExplanationRun(store, task, `对比任务已在控制台取消。`).catch(() => undefined);
      return true;
    }
    const cancelledDiff = reviewViewDiffTaskPayloadOf(task.payload);
    if (task.trigger === "MR_REVIEW_VIEW_HOVER" && cancelledDiff) {
      // §19.3.2: a cancelled comparison is asked for again from scratch by the next reader.
      const row = await store.getReviewViewDiff(cancelledDiff.viewId, cancelledDiff.key).catch(() => undefined);
      if (row?.status === "PENDING") await store.deleteReviewViewDiff(cancelledDiff.viewId, cancelledDiff.key).catch(() => undefined);
      return true;
    }
    if (task.trigger === "MR_REVIEW_VIEW_HOVER") {
      // §18.8.5: the run stops its containers and drops its result; a PENDING task never ran, so its row goes here.
      const payload = reviewViewHoverTaskPayloadOf(task.payload);
      if (payload && task.status === "PENDING") {
        await settleCancelledHover?.(task).catch(() =>
          store.addLog(task.id, "system", "类型信息取消成功，临时差异清理未完成").catch(() => undefined));
        try {
          const view = await store.getReviewView(payload.viewId);
          if (view && reviewViewHoverDiffRef(view, task) && !(await hasActiveReviewViewHoverTask(store, view))) {
            await store.deleteReviewViewHover(payload.viewId, payload.viewTaskId ?? null);
          }
        } catch {
          await store.addLog(task.id, "system", "类型信息取消成功，待生成索引清理未完成").catch(() => undefined);
        }
      }
      return true;
    }
    const viewId = reviewViewTaskPayloadOf(task.payload)?.viewId;
    const view = viewId ? await store.getReviewView(viewId) : undefined;
    if (view?.viewTaskId === task.id) {
      await settleStaleGeneratingView(store, view).catch(() => undefined);
    }
    return true;
  }

  /**
   * A comparison task belongs to the review whose view it explains (the
   * newer side, `toViewId`). Its payload names views, not the review, so
   * the owner is read from the view row. (Moved from http/task-list.ts, H6b-2.)
   */
  async function comparisonOwnerTaskId(task: Task): Promise<string | undefined> {
    if (task.trigger !== "MR_REVIEW_VIEW_COMPARE") return undefined;
    const toViewId = reviewViewCompareTaskPayloadOf(task.payload)?.toViewId;
    return toViewId ? (await store.getReviewView(toViewId))?.reviewTaskId : undefined;
  }

  /** The review row's view summary: its latest view task and the row it generates. (Moved from http/task-list.ts, H6b-2.) */
  async function reviewViewRowFields(childTasks: readonly Task[]): Promise<Record<string, unknown> | undefined> {
    const latestView = childTasks.find((task) => task.trigger === "MR_REVIEW_VIEW");
    if (!latestView) return undefined;
    const viewId = reviewViewTaskPayloadOf(latestView.payload)?.viewId;
    const view = viewId ? await store.getReviewView(viewId) : undefined;
    return {
      reviewView: {
        ...(viewId ? { viewId } : {}),
        status: view?.status ?? latestView.status,
        viewTaskId: latestView.id,
        viewTaskStatus: latestView.status,
      },
    };
  }

  return {
    triggers: ["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE", "MR_REVIEW_VIEW_HOVER"],
    describe: (task) => describeReviewViewChild(task),
    cancel: cancelReviewViewTaskOnly,
    // A review view is rebuilt through POST /api/review-views/:id/regenerate, which rebinds the view row; a plain
    // task rerun would leave it unbound. Its comparison is asked for again from the comparison page, which rebinds
    // the row. review-view-design §18.8.5: hover types come back with the view's 「重新生成」, which queues a new hover task.
    rerunnable: false,
    parentTaskId: (task) => comparisonOwnerTaskId(task),
    parentRowFields: (childTasks) => reviewViewRowFields(childTasks),
  };
}
