/**
 * The task queue's grouping, defined once (docs/design/task-list-grouping.md).
 *
 * The console shows one parent row per MR / issue and the tasks under it. The
 * Postgres store groups by a stored `groupKey` column, the in-memory store and
 * the console compute it with `taskGroupKey`, and the migration backfills the
 * column with the same format — so all three must agree on these rules.
 */

import type { ProjectRef, Task } from "./types.ts";

export type TaskGroupKind = "mr" | "issue" | "scan" | "project" | "task";

/** The trigger folded into its review instead of listed as a row of its own. */
export const REVIEW_VIEW_TRIGGER = "MR_REVIEW_VIEW";
/** §18.8.5: a review view's hover-type task, nested under the review like the view task. */
export const REVIEW_VIEW_HOVER_TRIGGER = "MR_REVIEW_VIEW_HOVER";

/** Task kinds that may appear beneath a review or as a filtered row of their own. */
export const REVIEW_VIEW_CHILD_TRIGGERS = [REVIEW_VIEW_TRIGGER, REVIEW_VIEW_HOVER_TRIGGER, "MR_REVIEW_VIEW_COMPARE"] as const;

export interface TaskGroupKeyFields {
  id: string;
  project: { id: number };
  mergeRequest?: { iid: number };
  issue?: { iid: number };
  trigger?: string;
  payload?: unknown;
}

/** The trigger of dependency scans, grouped by batch (project-profile §2.7.7). */
export const DEPENDENCY_SCAN_TRIGGER = "PROFILE_DEPENDENCY_SCAN";

/**
 * The batch a dependency-scan task belongs to: the sweep or manual scan that
 * queued it (`profileDependencyScan.batchTaskId`), else the task itself.
 */
export function dependencyScanBatchId(task: { id: string; payload?: unknown }): string {
  const payload = task.payload;
  if (payload && typeof payload === "object") {
    const scan = (payload as Record<string, unknown>)["profileDependencyScan"];
    if (scan && typeof scan === "object") {
      const batch = (scan as Record<string, unknown>)["batchTaskId"];
      if (typeof batch === "string" && batch) return batch;
    }
  }
  return task.id;
}

/**
 * `mr:<projectId>:<iid>`, `issue:<projectId>:<iid>`, `scan:<batchTaskId>` for
 * a dependency scan and the symbol scans it queued, else
 * `project:<projectId>:<trigger>`: a project-level task (no MR, no issue —
 * the profile harvest, its history backfill, change notices, and whatever
 * project-level trigger comes next) groups with the project's other tasks of
 * the same trigger. `task:<id>` is left only for a task without a trigger
 * (and for keys written before the project rule existed). The MR wins when a
 * task carries both MR and issue.
 */
export function taskGroupKey(task: TaskGroupKeyFields): string {
  return taskGroupKeyWithoutId(task) ?? `${task.trigger === DEPENDENCY_SCAN_TRIGGER ? "scan" : "task"}:${task.id}`;
}

/**
 * The group key when it does not depend on the task's own id, else
 * `undefined`: a dependency scan without a batch is its own batch, and a task
 * without a trigger its own group. A store inserting a row uses this to tell
 * whether the key can be written before the database assigns the id.
 */
export function taskGroupKeyWithoutId(task: Omit<TaskGroupKeyFields, "id">): string | undefined {
  if (task.trigger === DEPENDENCY_SCAN_TRIGGER) {
    const batch = dependencyScanBatchId({ id: "", payload: task.payload });
    return batch ? `scan:${batch}` : undefined;
  }
  if (task.mergeRequest) {
    return `mr:${task.project.id}:${task.mergeRequest.iid}`;
  }
  if (task.issue) {
    return `issue:${task.project.id}:${task.issue.iid}`;
  }
  if (task.trigger) {
    return projectTaskGroupKey(task.project.id, task.trigger);
  }
  return undefined;
}

/** The group of a project's tasks of one trigger that have no MR or issue. */
export function projectTaskGroupKey(projectId: number, trigger: string): string {
  return `project:${projectId}:${trigger}`;
}

export type ParsedTaskGroupKey =
  | { kind: "mr" | "issue"; projectId: number; iid: number }
  | { kind: "scan"; batchTaskId: string }
  | { kind: "project"; projectId: number; trigger: string }
  | { kind: "task"; taskId: string };

export function parseTaskGroupKey(key: string): ParsedTaskGroupKey | undefined {
  const match = /^(mr|issue):(\d+):(\d+)$/.exec(key);
  if (match) {
    return { kind: match[1] as "mr" | "issue", projectId: Number(match[2]), iid: Number(match[3]) };
  }
  const project = /^project:(\d+):([A-Z][A-Z0-9_]*)$/.exec(key);
  if (project) {
    return { kind: "project", projectId: Number(project[1]), trigger: project[2]! };
  }
  if (key.startsWith("scan:") && key.length > "scan:".length) {
    return { kind: "scan", batchTaskId: key.slice("scan:".length) };
  }
  if (key.startsWith("task:") && key.length > "task:".length) {
    return { kind: "task", taskId: key.slice("task:".length) };
  }
  return undefined;
}

/**
 * Whether a task is a row of its group. Review-view tasks are not: they are
 * folded into the review they belong to, and so are left out of the group's
 * count, its ordering, the filter match and the status tiles.
 */
export function isTaskGroupRow(task: { trigger: string }): boolean {
  return task.trigger !== REVIEW_VIEW_TRIGGER && task.trigger !== REVIEW_VIEW_HOVER_TRIGGER;
}

/**
 * Whether a task makes its group show up under `filter`. Under "all" only
 * group rows count (a view is folded into its review). Under a status filter
 * every task counts: a review view still running after its review finished
 * must keep its group in 运行中 so it can be found and cancelled on its own.
 */
export function discoversTaskGroup(task: { trigger: string }, filter: string): boolean {
  return filter !== "all" || isTaskGroupRow(task);
}

/** Position of a group in the queue: newest activity first, key as the tiebreak. */
export interface TaskGroupCursor {
  lastActivityAt: string;
  key: string;
}

export function compareTaskGroups(left: TaskGroupCursor, right: TaskGroupCursor): number {
  return right.lastActivityAt.localeCompare(left.lastActivityAt) || right.key.localeCompare(left.key);
}

/** Strictly after the cursor in the newest-first order — what the Postgres `having` expresses. */
export function taskGroupComesAfterCursor(group: TaskGroupCursor, cursor: TaskGroupCursor): boolean {
  return compareTaskGroups(cursor, group) < 0;
}

export interface TaskGroupSummary<T extends Task = Task> {
  key: string;
  kind: TaskGroupKind;
  project: ProjectRef;
  /** The MR or issue iid; absent for a project-level or single-task group. */
  iid?: number;
  title?: string;
  webUrl?: string;
  /** Rows matching the filter. Review-view tasks are not rows. */
  taskCount: number;
  /** A single-run MR or issue has more visible entries. Absent if the page cannot tell. */
  expandable?: boolean;
  /** `createdAt` of the newest matching row. */
  lastActivityAt: string;
  latestTask: T;
  /** A dependency-scan batch (`scan:`): projects scanned and their progress, over the rows the viewer may see. */
  scanBatch?: TaskGroupScanBatch;
}

export interface TaskGroupScanBatch {
  projects: number;
  completed: number;
  failed: number;
  /** Pending or running. */
  active: number;
}

/** Progress of a dependency-scan batch from its rows (the sweep task itself scans no one project). */
export function summarizeScanBatch(rows: ReadonlyArray<{ project: { id: number }; status: string; payload?: unknown }>): TaskGroupScanBatch {
  const scanned = rows.filter((row) => scanKindOf(row.payload) !== "manifest-sweep");
  const failed = { has: (status: string) => status === "FAILED" || status === "CANCELLED" || status.startsWith("BLOCKED") };
  return {
    projects: new Set(scanned.map((row) => row.project.id)).size,
    completed: scanned.filter((row) => row.status === "COMPLETED").length,
    failed: scanned.filter((row) => failed.has(row.status)).length,
    active: scanned.filter((row) => row.status === "PENDING" || row.status === "RUNNING").length,
  };
}

function scanKindOf(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const scan = (payload as Record<string, unknown>)["profileDependencyScan"];
  if (!scan || typeof scan !== "object") return undefined;
  const kind = (scan as Record<string, unknown>)["kind"];
  return typeof kind === "string" ? kind : undefined;
}

/**
 * Summary of one group from its matching rows, newest first. The caller has
 * already dropped review-view tasks and applied the filter.
 */
export function summarizeTaskGroup<T extends Task>(key: string, rows: T[], taskCount = rows.length): TaskGroupSummary<T> {
  const latest = rows[0];
  if (!latest) {
    throw new Error(`summarizeTaskGroup: group ${key} has no rows`);
  }
  const parsed = parseTaskGroupKey(key);
  const kind: TaskGroupKind = parsed?.kind ?? "task";
  // Title and link from the newest row that has one: older tasks may predate
  // a rename, and some triggers do not record the title at all.
  const target = (task: T) => kind === "mr" ? task.mergeRequest : kind === "issue" ? task.issue : undefined;
  const title = rows.map((task) => target(task)?.title).find(Boolean);
  const webUrl = rows.map((task) => target(task)?.webUrl).find(Boolean);
  return {
    key,
    kind,
    project: latest.project,
    ...(parsed && (parsed.kind === "mr" || parsed.kind === "issue") ? { iid: parsed.iid } : {}),
    ...(title ? { title } : {}),
    ...(webUrl ? { webUrl } : {}),
    taskCount,
    lastActivityAt: latest.createdAt,
    latestTask: latest,
    ...(kind === "scan" ? { scanBatch: summarizeScanBatch(rows) } : {}),
  };
}

/** The review a review-view task belongs to, from its payload (`modules/review-view/task.ts`). */
export function reviewViewOwnerTaskId(task: { trigger: string; payload?: unknown }): string | undefined {
  if (task.trigger !== REVIEW_VIEW_TRIGGER && task.trigger !== REVIEW_VIEW_HOVER_TRIGGER) return undefined;
  const payload = task.payload;
  if (!payload || typeof payload !== "object") return undefined;
  // §18.8.5: a hover task belongs to the same review, through its own payload key;
  // §19.3.2 a comparison diff task on the hover lane, through `reviewViewDiff`.
  const record = payload as Record<string, unknown>;
  const view = task.trigger === REVIEW_VIEW_HOVER_TRIGGER ? (record["reviewViewHover"] ?? record["reviewViewDiff"]) : record["reviewView"];
  if (!view || typeof view !== "object") return undefined;
  const owner = (view as Record<string, unknown>)["reviewTaskId"];
  return typeof owner === "string" && owner ? owner : undefined;
}

/** The review view of a review row, as the console shows it. */
export interface TaskGroupRowReviewView {
  viewId?: string;
  /** The ReviewView row's status when it still exists, else the view task's. */
  status: string;
  viewTaskId: string;
  viewTaskStatus: string;
}

export interface TaskGroupRow<T extends Task = Task> {
  task: T;
  reviewView?: TaskGroupRowReviewView;
}

export interface FoldedTaskGroupRow<T extends Task = Task> {
  task: T;
  /** Review-view tasks of this review, newest first. */
  viewTasks: T[];
}

/**
 * Folds review-view tasks into the review rows they belong to.
 *
 * Input is every task of one group, newest first. A view task whose review is
 * not in the group (no owner in its payload, or the review was retention-
 * deleted) stays a row of its own rather than disappearing.
 */
export function foldReviewViewTasks<T extends Task>(tasks: T[]): FoldedTaskGroupRow<T>[] {
  const ids = new Set(tasks.map((task) => task.id));
  const viewsByOwner = new Map<string, T[]>();
  const rows: FoldedTaskGroupRow<T>[] = [];
  for (const task of tasks) {
    const owner = reviewViewOwnerTaskId(task);
    if (owner && ids.has(owner)) {
      const list = viewsByOwner.get(owner) ?? [];
      list.push(task);
      viewsByOwner.set(owner, list);
      continue;
    }
    rows.push({ task, viewTasks: [] });
  }
  for (const row of rows) {
    row.viewTasks = viewsByOwner.get(row.task.id) ?? [];
  }
  return rows;
}
