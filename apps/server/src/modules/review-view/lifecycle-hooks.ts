/**
 * 审查视图的评审结果输入钩子（ports/review-lifecycle.ts；consolidation-plan-2026-11「1.2 的 MR 拆分」M8a）。
 * 三个方法从 worker.ts 原样搬来：onReviewStarted ← enqueueHoverPrewarm，beforeWriteback ← prepareReviewViewBeforeWriteback，
 * afterWriteback ← afterReviewViewWriteback。判断、日志原文、超时与容错都不变；建任务、写日志、入队改经任务入队端口。
 * 阶段二 2.0 E3：beforeWriteback 在建视图行之前先按任务入队端口的 runnerRefusal 判定，视图任务会被拒时不建行；
 * onReviewStarted 同样先判定，被拒时不排悬停预热（预热只为视图服务）。
 */
import type { GitLabMergeRequestDetails } from "@ci-agent/gitlab";

import { reviewViewHoverConfig, type AppConfig } from "../../config.ts";
import type { ModulePorts } from "../../ports/capability-module.ts";
import type { ReviewLifecycleHooks } from "../../ports/review-lifecycle.ts";
import { anchoredSnippet } from "../../diff-snippet.ts";
import type { ReviewViewStore } from "../../store.ts";
import { createReviewViewHoverPrewarmTask } from "./hover-task.ts";
import {
  REVIEW_VIEW_SOURCE_TRIGGERS,
  createReviewViewTask,
  ensureReviewViewEntry,
  reviewViewGate,
  reviewViewIdOfReviewTask,
  reviewViewRunnerRefusal,
  supersedeQueuedReviewViews,
  type ReviewViewTaskStore,
} from "./task.ts";

/** How long the entry may take before the review is written back without a view (was REVIEW_VIEW_ENTRY_TIMEOUT_MS in worker.ts). */
export const REVIEW_VIEW_ENTRY_TIMEOUT_MS = 20_000;

/** 只给本模块的 afterWriteback：写回前建出或链上的视图行。 */
export interface ReviewViewWritebackState {
  viewId: string;
}

/**
 * What the review lifecycle hooks read and write through the store: their own
 * calls, plus what the task.ts functions they hand the store to need
 * (`reviewViewGate`, `ensureReviewViewEntry`, `supersedeQueuedReviewViews`,
 * `createReviewViewTask`; consolidation plan 1.4, B1c).
 */
type ReviewViewLifecycleStore = Pick<ReviewViewStore, "getReviewView" | "updateReviewView"> & ReviewViewTaskStore;

export interface ReviewViewLifecycleDeps {
  store: ReviewViewLifecycleStore;
  config: AppConfig;
  /** 读 MR（diff refs、合并状态）的客户端；每次调用时取，没有时按现在的做法跳过。 */
  mergeRequestClient: () => { getMergeRequest?(projectId: number, mergeRequestIid: number): Promise<GitLabMergeRequestDetails> } | undefined;
}

export async function retryReviewStore(deps: Pick<ReviewViewLifecycleDeps, "store" | "config">, tasks: ModulePorts["tasks"],
  review: import("@ci-agent/shared").Task, refs: { baseSha: string; startSha: string }, retryStoreAfter: string, signal: AbortSignal) {
  // The package-only lane serves the visual review even without a review view.
  // The runtime has already checked the project's preparedVueStore policy.
  if (!reviewViewHoverConfig(deps.config)) return;
  signal.throwIfAborted();
  const task = await createReviewViewHoverPrewarmTask({ tasks, review, baseSha: refs.baseSha, startSha: refs.startSha, retryStoreAfter });
  if (task) await tasks.enqueue(task.id);
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function reviewViewLifecycleHooks(deps: ReviewViewLifecycleDeps): ReviewLifecycleHooks<ReviewViewWritebackState> {
  const { store, config } = deps;
  return {
    /**
     * review-view-design §18.8.5 pre-warm: when a review starts on an MR whose project gets review
     * views, an `MR_REVIEW_VIEW_HOVER` pre-warm task is queued for its head
     * (once per head). Best effort: never fails or delays the review.
     */
    async onReviewStarted({ task: review }, ports: ModulePorts) {
      try {
        if (!reviewViewHoverConfig(config) || !review.mergeRequest || !review.headSha) return;
        const gate = await reviewViewGate({ store, config }, { id: review.project.id, pathWithNamespace: review.project.pathWithNamespace });
        if (!gate.enabled) return;
        // Phase 2 2.0 E3: the pre-warm only serves the view; a view task the runner environment would refuse gets no row
        // (beforeWriteback), so nothing would read it. Silent, as when the project has no review views.
        if (await reviewViewRunnerRefusal(ports.tasks, review) !== undefined) return;
        const client = deps.mergeRequestClient();
        const details = await client?.getMergeRequest?.(review.project.id, review.mergeRequest.iid);
        const baseSha = details?.diff_refs?.base_sha;
        if (!baseSha) return;
        const task = await createReviewViewHoverPrewarmTask({ tasks: ports.tasks, review, baseSha, startSha: details?.diff_refs?.start_sha ?? baseSha });
        if (task) await ports.tasks.enqueue(task.id);
      } catch (error) {
        await ports.tasks.addLog(review.id, `类型信息依赖预热未排队：${messageFromError(error)}`).catch(() => undefined);
      }
    },

    /**
     * review-view-design §2.1 / §2.4: decides, before the review is written back, whether it gets
     * a review view, and creates the row so the status note can carry its link.
     * Runs on its own time budget outside the 45s GitLab window, and it can never fail the report:
     * any error means "no view" and is only logged.
     */
    async beforeWriteback({ task, extraction }, ports: ModulePorts) {
      if (!REVIEW_VIEW_SOURCE_TRIGGERS.has(task.trigger) && !reviewViewIdOfReviewTask(task)) {
        return undefined;
      }
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        // Phase 2 2.0 E3: a view task the routed runner environment would refuse is skipped by the table before the row
        // exists — no row and no link, instead of a FAILED view left by every such review.
        // A project without review views keeps its own reason (ensureReviewViewEntry below), so the gate is read only after a refusal.
        const refusal = await reviewViewRunnerRefusal(ports.tasks, task);
        if (refusal !== undefined && (await reviewViewGate({ store, config }, task.project)).enabled) {
          if (REVIEW_VIEW_SOURCE_TRIGGERS.has(task.trigger)) {
            await ports.tasks.addLog(task.id, `Review view not generated: ${refusal}`);
          }
          return undefined;
        }
        const client = deps.mergeRequestClient();
        const getMergeRequest = client?.getMergeRequest?.bind(client);
        // No parsed review: the same "review JSON was not parsed" verdict as before (no outcome at all).
        const outcome = extraction.parsedBlocks > 0 || extraction.parseFailed
          ? { funnel: { parsedBlocks: extraction.parsedBlocks }, ...(extraction.parseFailed ? { parseFailure: true } : {}) }
          : undefined;
        const entry = await Promise.race([
          ensureReviewViewEntry(task, outcome, {
            store,
            config,
            ...(getMergeRequest ? { getMergeRequest } : {}),
          }),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
              reject(new Error(`review view entry timed out after ${REVIEW_VIEW_ENTRY_TIMEOUT_MS}ms`));
            }, REVIEW_VIEW_ENTRY_TIMEOUT_MS);
          }),
        ]);
        if (entry.kind === "none") {
          if (REVIEW_VIEW_SOURCE_TRIGGERS.has(task.trigger)) {
            await ports.tasks.addLog(task.id, `Review view not generated: ${entry.reason}`);
          }
          return undefined;
        }
        if (entry.created) {
          await ports.tasks.addLog(
            task.id,
            entry.view.status === "SKIPPED"
              ? `Review view ${entry.view.id} skipped: ${entry.view.statusReason ?? "no reason"}`
              : entry.deferred
              ? `Review view ${entry.view.id} created; generated on its first open (timing on_open)`
              : `Review view ${entry.view.id} created`,
          );
        }
        return {
          ...(entry.url ? { entryLink: { url: entry.url, ...(entry.deferred ? { deferred: true } : {}) } } : {}),
          // The row ensureReviewViewEntry just read or wrote, diff included (no write to it in between): the profile output
          // filter used to read the same row again by id for this.
          diffSnippet: (path: string | undefined, line: number | undefined) => anchoredSnippet(entry.view.diff ?? undefined, path, line),
          state: { viewId: entry.view.id },
        };
      } catch (error) {
        await ports.tasks
          .addLog(task.id, `Review view entry failed, reporting without it: ${messageFromError(error)}`)
          .catch(() => undefined);
        return undefined;
      } finally {
        if (timeout) {
          clearTimeout(timeout);
        }
      }
    },

    /**
     * After a successful writeback: keep the discussion ids the comments landed
     * in, then create and enqueue the view task — once per row, whatever the
     * number of report attempts. Best-effort; the report already succeeded.
     */
    async afterWriteback({ task, outcome, state }, ports: ModulePorts) {
      if (!state) {
        return;
      }
      try {
        const view = await store.getReviewView(state.viewId);
        // A manual re-review of a head that already has a view links that view,
        // but its findings are not the ones the view indexes into: only the
        // review the row was built from may record discussions or start a run.
        if (!view || view.reviewTaskId !== task.id) {
          return;
        }
        if (outcome.findingDiscussions) {
          // A same-head review that took the row over meanwhile records its own links.
          await store.updateReviewView(view.id, { findingDiscussions: [...outcome.findingDiscussions] }, { reviewTaskId: task.id });
        }
        if (view.status === "DEFERRED") {
          // review-view-design §20.5: no task until the first open; older heads still waiting stand down now.
          const superseded = await supersedeQueuedReviewViews(store, view);
          if (superseded > 0) {
            await ports.tasks.addLog(task.id, `Review view: ${superseded} view(s) of older heads stood down`);
          }
          return;
        }
        if (view.status !== "GENERATING" || view.viewTaskId) {
          return;
        }
        // review-view-design §16.2 (2026-11-11): no debounce — the view starts as soon as its review
        // completes; a head change interrupts it (§16.7).
        const created = await createReviewViewTask({
          store,
          tasks: ports.tasks,
          view,
          sourceTask: task,
          reviewTaskId: task.id,
          coldStart: false,
          // Per review: a same-head re-review that took over an interrupted row (review-view-design §16.7.1) needs its own task.
          dedupeNonce: `auto:${task.id}`,
          generationTrigger: "immediate",
        });
        if (!created.ok) {
          await ports.tasks.addLog(task.id, `Review view task not created: ${created.reason}`);
          return;
        }
        await ports.tasks.addLog(task.id, `Review view task ${created.task.id} queued for view ${view.id}`);
        const superseded = await supersedeQueuedReviewViews(store, view);
        if (superseded > 0) {
          await ports.tasks.addLog(task.id, `Review view: ${superseded} queued view task(s) of older heads stood down`);
        }
        await ports.tasks.enqueue(created.task.id);
      } catch (error) {
        await ports.tasks.addLog(task.id, `Review view follow-up failed: ${messageFromError(error)}`).catch(() => undefined);
      }
    },
  };
}
