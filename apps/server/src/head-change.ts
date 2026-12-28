import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

import type { Task, TriggerType } from "@ci-agent/shared";

import { createProxyTaskTokenService } from "./proxy-task-token.ts";
import { PREEMPTED_BY_NEWER_HEAD_MESSAGE, type TaskStore } from "./store.ts";
import { triggerTraits } from "./trigger-traits.ts";

/**
 * A code change (a new MR head) interrupts the work still bound to the old
 * head — never a new task merely arriving. User decision 2026-11-11.
 *
 * The one table of what a head change interrupts, by category:
 * - `automaticReview`: owns the MR lifecycle slot; interrupted inside
 *   `reserveMergeRequestReviewTask` (store), which also makes the new head's
 *   automatic review active in the same transaction.
 * - `review` (/review, console rerun) and `fix` (every fix / implementation
 *   trigger): outside the lifecycle slot; interrupted by
 *   `interruptOldHeadTasks` below.
 * - `view` (review view generation, comparison and hover types): interrupted
 *   by `preemptStaleReviewViews` (modules/review-view/task.ts), which also settles the
 *   view row (and drops the hover row of a hover task, §18.8.5).
 *
 * Everything else (/ask, sessions, CI rebase, issue work, skill commands)
 * runs on regardless. A whitelist on purpose: a trigger added later is not
 * interrupted until it is listed here (tests/head-change.test.ts enumerates
 * every trigger).
 */
export type HeadChangeCategory = "automaticReview" | "review" | "fix" | "view";

export const HEAD_CHANGE_INTERRUPTED_TRIGGERS: ReadonlyMap<TriggerType, HeadChangeCategory> = new Map<TriggerType, HeadChangeCategory>([
  ["MR_ASSIGNED_REVIEW", "automaticReview"],
  ["MR_UPDATED_REVIEW", "automaticReview"],
  ["SLASH_REVIEW", "review"],
  ["MR_FIX_PLAN", "fix"],
  ["MR_FIX_PLAN_REVISED", "fix"],
  ["MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "fix"],
  ["MR_REVIEW_FOLLOWUP", "fix"],
  ["MR_AUTO_FIX", "fix"],
  ["SLASH_FIX", "fix"],
  ["SLASH_BATCH", "fix"],
  ["MR_REVIEW_VIEW", "view"],
  ["MR_REVIEW_VIEW_COMPARE", "view"],
  ["MR_REVIEW_VIEW_HOVER", "view"],
]);

export function headChangeCategory(trigger: TriggerType): HeadChangeCategory | undefined {
  return HEAD_CHANGE_INTERRUPTED_TRIGGERS.get(trigger);
}

export interface InterruptOldHeadTasksInput {
  store: TaskStore;
  projectId: number;
  mergeRequestIid: number;
  /** The MR's new head. Tasks bound to any other head are interrupted. */
  headSha: string;
  /** Only tasks of this lifecycle generation (when both sides know theirs). */
  generation?: number;
  /** The task whose own push moved the head is never interrupted by it. */
  exceptTaskIds?: ReadonlySet<string>;
  /**
   * For a RUNNING task that pushes from its container: did its own push
   * produce `headSha`? (A write task pushes with the actor's token, so its
   * push comes back as a webhook while it is still running.) Answering true
   * — or throwing — leaves the task running.
   */
  isOwnPush?: (task: Task, headSha: string) => Promise<boolean>;
  /** Stops the runner of an interrupted RUNNING task (best effort). */
  stopRunner: (taskId: string, reason: string) => Promise<void>;
  /** Rewrites the task's GitLab status note as superseded (best effort). */
  writeStatusNote: (taskId: string, reason: string) => Promise<void>;
}

/**
 * The `review` and `fix` categories of a head change: every such task of the
 * MR still PENDING or RUNNING on an older, known head becomes SUPERSEDED, its
 * runner is stopped and its status note says so. Logs and token usage stay.
 * A task with no head yet (a queued slash command) is left alone: it will run
 * on the new head. Returns the interrupted task ids.
 */
export async function interruptOldHeadTasks(input: InterruptOldHeadTasksInput): Promise<string[]> {
  const reason = PREEMPTED_BY_NEWER_HEAD_MESSAGE;
  const tasks = await input.store.listActiveMergeRequestTasks(input.projectId, input.mergeRequestIid);
  // The lifecycle slot's own tasks are the reservation's to settle: superseding
  // its active task here would strand the head recorded as pending behind it.
  const lifecycle = await input.store.getMergeRequestLifecycle(input.projectId, input.mergeRequestIid);
  const slotTaskIds = new Set([lifecycle?.activeTaskId, lifecycle?.pendingTaskId].filter((id): id is string => Boolean(id)));
  const interrupted: string[] = [];
  for (const task of tasks) {
    const category = headChangeCategory(task.trigger);
    if ((category !== "review" && category !== "fix") || slotTaskIds.has(task.id)) {
      continue;
    }
    if (!task.headSha || task.headSha === input.headSha || input.exceptTaskIds?.has(task.id)) {
      continue;
    }
    if (input.generation !== undefined && task.generation !== undefined && task.generation !== input.generation) {
      continue;
    }
    if (task.status === "RUNNING" && task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") {
      const intent = (task.payload as { mrPublication?: { headSha?: string }; substrateApprovedMrPublication?: { headSha?: string } });
      if (intent?.mrPublication?.headSha === input.headSha || intent?.substrateApprovedMrPublication?.headSha === input.headSha) continue;
    }
    if (task.status === "RUNNING" && (triggerTraits(task.trigger).pushesFromContainer ||
        task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") && input.isOwnPush) {
      const own = await input.isOwnPush(task, input.headSha).catch(() => true);
      if (own) {
        await input.store.addLog(
          task.id,
          "system",
          `Merge request head moved to ${input.headSha.slice(0, 8)} by this task's own push; not interrupted`,
        ).catch(() => undefined);
        continue;
      }
    }
    const patch = {
      status: "SUPERSEDED" as const,
      completedAt: new Date().toISOString(),
      errorMessage: reason,
    };
    const superseded = task.status === "PENDING"
      ? await input.store.updateTaskIfStatus(task.id, "PENDING", patch)
      : await input.store.updateTaskIfStatus(task.id, "RUNNING", {
        ...patch,
        runOwner: undefined,
        runClaimUntil: undefined,
        workerPhase: undefined,
      });
    if (!superseded) {
      continue;
    }
    await revokeSupersededTaskProxyTokens(input.store, task.id);
    interrupted.push(task.id);
    await input.store.addLog(
      task.id,
      "system",
      `Task interrupted: merge request head moved to ${input.headSha.slice(0, 8)} (task was on ${task.headSha.slice(0, 8)})`,
    ).catch(() => undefined);
    if (task.status === "RUNNING") {
      // Already SUPERSEDED: a runner that fails to stop here is stopped by the
      // worker's cancellation watcher.
      await Promise.resolve().then(() => input.stopRunner(task.id, reason)).catch(() => undefined);
    }
    await Promise.resolve().then(() => input.writeStatusNote(task.id, reason)).catch(() => undefined);
  }
  return interrupted;
}

/** Called with the task ID returned by a successful supersession. */
export async function revokeSupersededTaskProxyTokens(store: TaskStore, taskId: string): Promise<void> {
  // Stop confirmation and token authority are separate. The task-only filter
  // excludes Session tokens, whose lifecycle is independent.
  await createProxyTaskTokenService(store).revoke({ taskId }).catch(async () => {
    await store.addLog(taskId, "system", "Failed to revoke superseded task proxy tokens").catch(() => undefined);
  });
}

const execFileAsync = promisify(execFileCallback);

/**
 * Own-push check for the webhook path: the write task's workspace already
 * contains `headSha` (it is HEAD or an ancestor of HEAD), so the push came
 * from this task. Throws when the workspace cannot be read; callers treat a
 * throw as "own push" and leave the task running rather than kill a write in
 * progress on a guess.
 */
export async function workspaceContainsHead(task: Pick<Task, "workspacePath">, headSha: string): Promise<boolean> {
  if (!task.workspacePath) {
    throw new Error("task has no workspace");
  }
  // Throws when the workspace is not a readable repository at all.
  await execFileAsync("git", ["-C", task.workspacePath, "rev-parse", "--git-dir"], { timeout: 10_000 });
  try {
    // A commit this workspace has never seen was not pushed from it.
    await execFileAsync("git", ["-C", task.workspacePath, "cat-file", "-e", `${headSha}^{commit}`], { timeout: 10_000 });
  } catch {
    return false;
  }
  try {
    await execFileAsync("git", ["-C", task.workspacePath, "merge-base", "--is-ancestor", headSha, "HEAD"], { timeout: 10_000 });
    return true;
  } catch (error) {
    // exit 1: not an ancestor of what this task has built.
    if ((error as { code?: unknown }).code === 1) {
      return false;
    }
    throw error;
  }
}
