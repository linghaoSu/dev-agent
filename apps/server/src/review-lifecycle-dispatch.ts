/**
 * 评审结果输入钩子的调度（ports/review-lifecycle.ts；consolidation-plan-2026-11「1.2 的 MR 拆分」M8a）。
 * worker 在评审开始与写回前后调用；这里只管按注册顺序调用、隔离单个钩子的失败、在钩子之间转交入口链接与片段查询、
 * 把每个钩子自己的 state 带回给它的 afterWriteback。从 worker.ts 提出来，便于单独测多钩子的语义（P3 追加画像钩子时用得上）。
 */
import type { ReviewViewFindingDiscussion, Task } from "@ci-agent/shared";

import type { ModulePorts } from "./ports/capability-module.ts";
import type {
  DiffSnippetLookup,
  ReviewExtractionSummary,
  ReviewLifecycleHooks,
  ReviewRunContext,
  WritebackEntryLink,
} from "./ports/review-lifecycle.ts";

export interface ReviewLifecycle {
  hooks: readonly ReviewLifecycleHooks[];
  ports: ModulePorts;
}

/** What the hooks handed over before a writeback: each hook's own state, and the first entry link / snippet lookup any gave. */
export interface ReviewHooksBeforeWriteback {
  states: unknown[];
  entryLink?: WritebackEntryLink;
  diffSnippet?: DiffSnippetLookup;
  /**
   * Comment indexes to keep off GitLab, every hook's together in registration order, each once (the project
   * profile's output filter, 1.2 P3-1). Absent when no hook gave any.
   */
  dropCommentIndexes?: number[];
  /** Lines for the end of the summary note, in registration order (1.2 P3-1). Absent when no hook gave any. */
  summaryLines?: string[];
}

/** A system log line on the review task; never throws. */
export type ReviewHookLog = (message: string) => Promise<unknown>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The review a module's hooks see; none without a merge request. */
export function reviewRunContext(task: Task): ReviewRunContext | undefined {
  if (!task.mergeRequest) return undefined;
  return {
    task,
    mergeRequest: { projectId: task.project.id, iid: task.mergeRequest.iid, headSha: task.headSha ?? "" },
    ...(task.workspacePath ? { workspace: { path: task.workspacePath } } : {}),
  };
}

/** Each module's onReviewStarted, in registration order, not awaited; a failure is only logged. */
export function startReviewHooks(lifecycle: ReviewLifecycle | undefined, task: Task, log: ReviewHookLog): void {
  const context = reviewRunContext(task);
  if (!lifecycle || !context) return;
  for (const hook of lifecycle.hooks) {
    if (!hook.onReviewStarted) continue;
    void Promise.resolve()
      .then(() => hook.onReviewStarted!(context, lifecycle.ports))
      .catch((error: unknown) => log(`Review start hook failed: ${messageOf(error)}`));
  }
}

/**
 * Each module's beforeWriteback, in registration order; one that throws counts as having returned nothing. The comment
 * indexes to drop and the summary lines are gathered for the writeback (1.2 P3-1); the other fields of a contribution
 * (logs) are not read yet.
 */
export async function reviewHooksBeforeWriteback(
  lifecycle: ReviewLifecycle | undefined,
  task: Task,
  extraction: ReviewExtractionSummary,
  log: ReviewHookLog,
): Promise<ReviewHooksBeforeWriteback | undefined> {
  const context = reviewRunContext(task);
  if (!lifecycle || !context) return undefined;
  const result: ReviewHooksBeforeWriteback = { states: [] };
  for (const [index, hook] of lifecycle.hooks.entries()) {
    if (!hook.beforeWriteback) continue;
    const event = {
      ...context,
      extraction,
      ...(result.entryLink ? { entryLink: result.entryLink } : {}),
      ...(result.diffSnippet ? { diffSnippet: result.diffSnippet } : {}),
    };
    // Through Promise.resolve().then so a hook that throws synchronously is caught like a rejected one.
    const contribution = await Promise.resolve().then(() => hook.beforeWriteback!(event, lifecycle.ports)).catch(async (error: unknown) => {
      await log(`Review writeback hook failed: ${messageOf(error)}`);
      return undefined;
    });
    result.states[index] = contribution?.state;
    result.entryLink ??= contribution?.entryLink;
    result.diffSnippet ??= contribution?.diffSnippet;
    for (const drop of contribution?.dropCommentIndexes ?? []) {
      if (!result.dropCommentIndexes?.includes(drop)) (result.dropCommentIndexes ??= []).push(drop);
    }
    if (contribution?.summaryLines?.length) (result.summaryLines ??= []).push(...contribution.summaryLines);
  }
  return result;
}

/** Each module's afterWriteback, in registration order, with the state its own beforeWriteback returned. Best effort. */
export async function reviewHooksAfterWriteback(
  lifecycle: ReviewLifecycle | undefined,
  task: Task,
  before: ReviewHooksBeforeWriteback | undefined,
  outcome: { findingDiscussions?: readonly ReviewViewFindingDiscussion[]; citedSeqs?: readonly number[] },
  log: ReviewHookLog,
): Promise<void> {
  const context = reviewRunContext(task);
  if (!lifecycle || !context) return;
  for (const [index, hook] of lifecycle.hooks.entries()) {
    if (!hook.afterWriteback) continue;
    const event = {
      ...context,
      outcome: {
        ...(outcome.findingDiscussions ? { findingDiscussions: outcome.findingDiscussions } : {}),
        ...(outcome.citedSeqs ? { citedSeqs: outcome.citedSeqs } : {}),
      },
      ...(before?.states[index] !== undefined ? { state: before.states[index] } : {}),
    };
    await Promise.resolve()
      .then(() => hook.afterWriteback!(event, lifecycle.ports))
      .catch((error: unknown) => log(`Review follow-up hook failed: ${messageOf(error)}`));
  }
}
