import {
  REVIEW_VIEW_COMPARE_TOKEN_PHASE,
  REVIEW_VIEW_ENDED_STATUSES,
  type ReviewViewGenerationTrigger,
  type ReviewViewOpenUsage,
  type ReviewViewUsagePart,
  type ReviewViewUsageSide,
  type ReviewViewUsageSummary,
  type Task,
  type TriggerType,
} from "@ci-agent/shared";

import { REVIEW_VIEW_SOURCE_TRIGGERS, reviewViewTaskPayloadOf } from "./task.ts";
import type { DeferredReviewViewState, ReviewViewOpenState, ReviewViewStore, TaskLogStore, TaskQueueStore, TokenUsageEvent } from "../../store.ts";

/**
 * review-view-design §14: what a project's review views cost next to the
 * reviews they follow, over a trailing window. Shown beside the console switch
 * so a maintainer decides with the project's own numbers, not the site-wide
 * average.
 */

export const REVIEW_VIEW_USAGE_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

function emptySide(): ReviewViewUsageSide {
  return { taskCount: 0, totalTokens: 0, uncachedTokens: 0 };
}

/**
 * §15.4: which of the review view's three costs a token event is — building
 * the view, its automatic comparison round, or an explanation asked for by
 * hand — or undefined for an event of any other trigger.
 */
export function reviewViewUsagePart(
  trigger: TriggerType | undefined,
  phase: string | undefined,
): ReviewViewUsagePart | undefined {
  if (trigger === "MR_REVIEW_VIEW") {
    return phase === REVIEW_VIEW_COMPARE_TOKEN_PHASE ? "autoCompare" : "generate";
  }
  return trigger === "MR_REVIEW_VIEW_COMPARE" ? "manualCompare" : undefined;
}

/**
 * Splits one project's token events into the view side (`MR_REVIEW_VIEW`,
 * its comparison round, and `MR_REVIEW_VIEW_COMPARE`, §15.4) and the review
 * side (the triggers a view is built after). "Uncached" is
 * `totalTokens - cachedInputTokens`: the part billed at full price, the same
 * under the OpenAI and Anthropic usage shapes (agent-transcript.ts). Events of
 * other triggers, and of tasks retention already removed, are left out.
 */
export function summarizeReviewViewUsage(
  events: readonly Pick<TokenUsageEvent, "taskId" | "totalTokens" | "cachedInputTokens" | "phase">[],
  tasks: readonly Pick<Task, "id" | "trigger">[],
  window: { since: string; until: string; days: number },
): ReviewViewUsageSummary {
  const triggers = new Map(tasks.map((task) => [task.id, task.trigger]));
  const view = emptySide();
  const review = emptySide();
  const viewParts: Record<ReviewViewUsagePart, ReviewViewUsageSide> = {
    generate: emptySide(),
    autoCompare: emptySide(),
    manualCompare: emptySide(),
  };
  const viewTasks = new Set<string>();
  const reviewTasks = new Set<string>();
  const partTasks: Record<ReviewViewUsagePart, Set<string>> = {
    generate: new Set(),
    autoCompare: new Set(),
    manualCompare: new Set(),
  };
  const add = (side: ReviewViewUsageSide, event: (typeof events)[number]): void => {
    side.totalTokens += event.totalTokens;
    side.uncachedTokens += Math.max(0, event.totalTokens - event.cachedInputTokens);
  };
  for (const event of events) {
    const trigger = triggers.get(event.taskId);
    const part = reviewViewUsagePart(trigger, event.phase);
    if (part) {
      add(view, event);
      add(viewParts[part], event);
      viewTasks.add(event.taskId);
      partTasks[part].add(event.taskId);
    } else if (trigger !== undefined && REVIEW_VIEW_SOURCE_TRIGGERS.has(trigger)) {
      add(review, event);
      reviewTasks.add(event.taskId);
    }
  }
  view.taskCount = viewTasks.size;
  review.taskCount = reviewTasks.size;
  for (const part of Object.keys(viewParts) as ReviewViewUsagePart[]) {
    viewParts[part].taskCount = partTasks[part].size;
  }
  return {
    windowDays: window.days,
    since: window.since,
    until: window.until,
    view,
    viewParts,
    review,
    ratio: {
      total: ratio(view.totalTokens, review.totalTokens),
      uncached: ratio(view.uncachedTokens, review.uncachedTokens),
    },
  };
}

/** Null when either side is empty: no views yet says nothing, and x/0 is not a figure. */
function ratio(view: number, review: number): number | null {
  return view > 0 && review > 0 ? view / review : null;
}

/** §20.8: what a view task's tokens were for: how the run was started, and whether its view was ever looked at. */
export interface ReviewViewTaskOpenInfo {
  viewId: string;
  /** Tasks from before tracking read as `immediate`: automatic generation was the only kind besides regenerate. */
  trigger: ReviewViewGenerationTrigger;
  /** The view row carries a generation trigger, i.e. it was generated since open tracking existed. */
  tracked: boolean;
  /** Tracked, ended (closed / superseded / expired), and never opened. */
  neverOpened: boolean;
}

/** The view ids `MR_REVIEW_VIEW` tasks were run for, to look their open state up in one query. */
export function reviewViewIdsOfTasks(tasks: Iterable<Pick<Task, "trigger" | "payload">>): string[] {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (task.trigger !== "MR_REVIEW_VIEW") continue;
    const payload = reviewViewTaskPayloadOf(task.payload);
    if (payload) ids.add(payload.viewId);
  }
  return [...ids];
}

/** §20.8: undefined for a task that is not a view task. A view retention already removed is untracked. */
export function reviewViewTaskOpenInfo(
  task: Pick<Task, "trigger" | "payload"> | undefined,
  states: ReadonlyMap<string, ReviewViewOpenState>,
): ReviewViewTaskOpenInfo | undefined {
  if (task?.trigger !== "MR_REVIEW_VIEW") return undefined;
  const payload = reviewViewTaskPayloadOf(task.payload);
  if (!payload) return undefined;
  const state = states.get(payload.viewId);
  if (state) {
    // Both sides must postdate open tracking: a same-head re-review reuses the
    // row (and stamps its trigger), but a task run before the upgrade did not
    // know about opens, so its tokens never count as 「从未打开」.
    const tracked = payload.generationTrigger !== undefined && state.generationTrigger !== undefined;
    return {
      viewId: payload.viewId,
      trigger: payload.generationTrigger ?? "immediate",
      tracked,
      neverOpened: tracked && state.firstOpenedAt === undefined && REVIEW_VIEW_ENDED_STATUSES.includes(state.status),
    };
  }
  // The row is gone: retention keeps a tombstone while the MR's lifecycle
  // exists (§20.8), so this is a view older than the window; nothing is known
  // about its opens. Its tokens still count under how it was started.
  return { viewId: payload.viewId, trigger: payload.generationTrigger ?? "immediate", tracked: false, neverOpened: false };
}

/**
 * §20.8: of the views whose tasks spent tokens in the window, how many ended
 * without ever being opened, and what their tasks spent (both phases of
 * `MR_REVIEW_VIEW`; `MR_REVIEW_VIEW_COMPARE` is asked for on an open page, so
 * never belongs here).
 */
export function summarizeReviewViewOpens(
  events: readonly Pick<TokenUsageEvent, "taskId" | "totalTokens" | "cachedInputTokens">[],
  tasks: readonly Pick<Task, "id" | "trigger" | "payload">[],
  states: readonly ReviewViewOpenState[],
): ReviewViewOpenUsage {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const stateById = new Map(states.map((state) => [state.id, state]));
  const generated = new Set<string>();
  const neverOpened = new Set<string>();
  let neverOpenedTokens = 0;
  let neverOpenedUncachedTokens = 0;
  for (const event of events) {
    const info = reviewViewTaskOpenInfo(byId.get(event.taskId), stateById);
    if (!info?.tracked) continue;
    generated.add(info.viewId);
    if (!info.neverOpened) continue;
    neverOpened.add(info.viewId);
    neverOpenedTokens += event.totalTokens;
    neverOpenedUncachedTokens += Math.max(0, event.totalTokens - event.cachedInputTokens);
  }
  return {
    generatedViews: generated.size,
    neverOpenedViews: neverOpened.size,
    neverOpenedTokens,
    neverOpenedUncachedTokens,
  };
}

/** §20.4: of the rows created to wait for an open, how many still wait and how many ended never generated. */
export function summarizeDeferredReviewViews(rows: readonly DeferredReviewViewState[]): { waitingViews: number; notGeneratedViews: number } {
  let waitingViews = 0;
  let notGeneratedViews = 0;
  for (const row of rows) {
    if (row.status === "DEFERRED") waitingViews += 1;
    else if (!row.viewTaskId && REVIEW_VIEW_ENDED_STATUSES.includes(row.status)) notGeneratedViews += 1;
  }
  return { waitingViews, notGeneratedViews };
}

export async function getReviewViewUsage(
  store: Pick<TaskQueueStore, "listTasksByIds"> & Pick<ReviewViewStore, "listReviewViewOpenStates" | "listDeferredReviewViews"> & Pick<TaskLogStore, "listTokenUsageEvents">,
  projectId: number,
  now: Date = new Date(),
): Promise<ReviewViewUsageSummary> {
  const since = new Date(now.getTime() - REVIEW_VIEW_USAGE_WINDOW_DAYS * DAY_MS).toISOString();
  const until = now.toISOString();
  const events = await store.listTokenUsageEvents(since, until, { projectId });
  const tasks = await store.listTasksByIds([...new Set(events.map((event) => event.taskId))]);
  const states = await store.listReviewViewOpenStates(reviewViewIdsOfTasks(tasks));
  const deferred = await store.listDeferredReviewViews({ since, projectId });
  return {
    ...summarizeReviewViewUsage(events, tasks, { since, until, days: REVIEW_VIEW_USAGE_WINDOW_DAYS }),
    opens: { ...summarizeReviewViewOpens(events, tasks, states), ...summarizeDeferredReviewViews(deferred) },
  };
}
