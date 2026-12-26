/**
 * The grouped task queue's client-side rules (docs/design/task-list-grouping.md).
 *
 * Kept free of React so selection, merging and deep-link decisions can be
 * unit-tested: the queue arrives as pages of group summaries, children arrive
 * per expanded group, and a `?task=` link can point at any task — including a
 * review-view task, which is never a row of its own.
 */

import { compareTaskGroups, reviewViewOwnerTaskId, type TaskGroupRow, type TaskGroupSummary } from "@ci-agent/shared";
import type { Task } from "./api.ts";

export type TaskGroup = TaskGroupSummary<Task>;

/**
 * A review-view (`MR_REVIEW_VIEW`) or comparison (`MR_REVIEW_VIEW_COMPARE`)
 * task nested under the review that produced it. It is its own task — it
 * runs, and can be cancelled, on its own — but belongs to that review.
 */
export interface ReviewViewChildTask {
  task: Task;
  /** `diff` (§19.3.2): a comparison diff computed on demand for the file view. */
  kind: "view" | "compare" | "hover" | "diff";
  /** The view it generates; for a comparison, the newer view it explains. */
  viewId?: string;
  comparisonId?: string;
  /** The generated row's status while bound to this task, else the task's own. */
  status: string;
  statusReason?: string;
  /** While GENERATING: how far the batched run got. */
  progress?: { phase: string; groupsDone: number; groupsTotal: number };
}

export type TaskGroupChildRow = TaskGroupRow<Task> & {
  /** View and comparison tasks of this review, newest first. */
  viewTasks?: ReviewViewChildTask[];
};

/**
 * Loaded pages plus groups located by deep links, as one list.
 *
 * A group can arrive twice: a new task moves it to the head while an older
 * copy is still on a later page, or a located group turns up on a page. The
 * copy with the newer activity wins (it reflects the newer task). On a tie the
 * EARLIER list wins, so callers pass the freshest source first: a task that
 * finishes keeps its createdAt, and letting a later, older copy win the tie
 * pinned a parent row on RUNNING (a previous review review). The list is re-sorted by
 * the same order the server pages in.
 */
export function mergeTaskGroups(...lists: TaskGroup[][]): TaskGroup[] {
  const byKey = new Map<string, TaskGroup>();
  for (const list of lists) {
    for (const group of list) {
      const current = byKey.get(group.key);
      if (!current || group.lastActivityAt > current.lastActivityAt) {
        byKey.set(group.key, group);
      }
    }
  }
  return [...byKey.values()].sort(compareTaskGroups);
}

/** Older summaries (and pages that cannot resolve visibility) retain their disclosure. */
export function isExpandableGroup(group: TaskGroup): boolean {
  return group.kind !== "task" && group.expandable !== false;
}

/** Names of the project-level triggers, for their group rows and lone rows. */
export const PROJECT_TRIGGER_LABELS: Readonly<Record<string, string>> = {
  PROFILE_HARVEST: "画像收集",
  PROFILE_DEPENDENCY_SCAN: "依赖扫描",
  PROFILE_CHANGE_NOTICE: "变更须知",
};

/**
 * Parent-row label: `!64` / `#24`, 「依赖扫描」for a scan batch, the trigger's
 * name (or the trigger itself) for a project-level group, or the project for a lone task.
 */
export function taskGroupTargetLabel(group: TaskGroup): string {
  if (group.kind === "mr") return `!${group.iid}`;
  if (group.kind === "issue") return `#${group.iid}`;
  if (group.kind === "scan") return "依赖扫描";
  if (group.kind === "project") {
    const trigger = group.latestTask.trigger;
    return PROJECT_TRIGGER_LABELS[trigger] ?? trigger;
  }
  return group.project.pathWithNamespace;
}

/**
 * The second line of a project-level group's row: how that run was started,
 * so a history backfill and the daily harvest can share one group and still
 * be told apart. `undefined` leaves the default (short id).
 */
export function projectTaskRowLabel(task: { trigger: string; payload?: unknown }): string | undefined {
  const payload = task.payload && typeof task.payload === "object" ? task.payload as Record<string, unknown> : undefined;
  if (task.trigger === "PROFILE_HARVEST") {
    const harvest = payload?.["profileHarvest"] as { manual?: unknown; backfill?: { batch?: unknown } } | undefined;
    const batch = harvest?.backfill?.batch;
    if (typeof batch === "number") return `历史回填 · 第 ${batch} 批`;
    return harvest?.manual === true ? "手动收集" : "每日收集";
  }
  if (task.trigger === "PROFILE_CHANGE_NOTICE") {
    const notice = payload?.["changeNotice"] as { mergeRequestIid?: unknown; manual?: unknown } | undefined;
    if (typeof notice?.mergeRequestIid !== "number") return undefined;
    return `!${notice.mergeRequestIid}${notice.manual === true ? " · 手动生成" : ""}`;
  }
  return undefined;
}

/**
 * The row a selected task id highlights.
 *
 * A row matches its own task id, the id of its latest review-view task and
 * of every view / comparison task nested under it; `aliases` carries what `/api/task-groups/locate` resolved (an older,
 * regenerated view task maps to its review too).
 */
export function findSelectedRow(
  selectedId: string | null,
  rowsByKey: ReadonlyMap<string, TaskGroupChildRow[]>,
  aliases: ReadonlyMap<string, string> = new Map(),
): { groupKey: string; rowTaskId: string } | undefined {
  if (!selectedId) return undefined;
  const target = aliases.get(selectedId) ?? selectedId;
  for (const [groupKey, rows] of rowsByKey) {
    for (const row of rows) {
      if (
        row.task.id === target ||
        row.reviewView?.viewTaskId === selectedId ||
        Boolean(row.viewTasks?.some((child) => child.task.id === selectedId))
      ) {
        return { groupKey, rowTaskId: row.task.id };
      }
    }
  }
  return undefined;
}

/**
 * The group a selection belongs to without its children loaded: a lone-task
 * group is its own row, and any group's newest task is on its summary.
 */
export function groupOfSelection(selectedId: string | null, groups: TaskGroup[]): TaskGroup | undefined {
  if (!selectedId) return undefined;
  return groups.find((group) => group.latestTask.id === selectedId);
}

/**
 * Whether `?task=` must be resolved by the server: nothing loaded — no child
 * row, alias, or group summary — places it yet.
 */
export function needsLocate(
  selectedId: string | null,
  groups: TaskGroup[],
  rowsByKey: ReadonlyMap<string, TaskGroupChildRow[]>,
  aliases: ReadonlyMap<string, string>,
): boolean {
  if (!selectedId) return false;
  if (findSelectedRow(selectedId, rowsByKey, aliases)) return false;
  return !groupOfSelection(selectedId, groups);
}

export interface ParentClick {
  /** Groups expanded after the click. */
  expanded: Set<string>;
  /** Task to select, when the click selects. */
  select?: string;
}

/**
 * Clicking a parent row: a collapsed group expands and its newest matching
 * task is selected; an expanded one collapses and the selection stays. A lone
 * task just selects itself.
 */
export function clickParentRow(group: TaskGroup, expanded: ReadonlySet<string>): ParentClick {
  const next = new Set(expanded);
  if (!isExpandableGroup(group)) {
    return { expanded: next, select: group.latestTask.id };
  }
  if (next.has(group.key)) {
    next.delete(group.key);
    return { expanded: next };
  }
  next.add(group.key);
  return { expanded: next, select: group.latestTask.id };
}

/**
 * The children to render for a group: the fetched rows, or — until they
 * arrive — the newest task from the summary, so expanding never flashes empty.
 */
export function visibleChildRows(group: TaskGroup, rowsByKey: ReadonlyMap<string, TaskGroupChildRow[]>): TaskGroupChildRow[] {
  return rowsByKey.get(group.key) ?? [{ task: group.latestTask }];
}

/** Tasks the console knows about, newest first: for fallbacks that need "some task". */
export function knownTasks(groups: TaskGroup[]): Task[] {
  return groups.map((group) => group.latestTask);
}

export type SelectionPlacement =
  | { kind: "wait" }
  | { kind: "row"; groupKey: string }
  | { kind: "group"; group: TaskGroup }
  | { kind: "locate" };

/**
 * Where a `?task=` selection is in the loaded queue, or that the server must
 * be asked.
 *
 * Every input carries the filter it was loaded under, and only data of the
 * current filter counts. Right after a filter switch the previous filter's
 * pages and rows are still in state; placing against them marked the
 * selection as placed, and the new filter's page — without the group — never
 * triggered a locate (a previous review review). Until the current filter's first page
 * is in, the answer is to wait.
 */
export function placeSelection(input: {
  selectedId: string;
  filter: string;
  pages: { filter: string; groups: TaskGroup[] };
  located: { filter: string; groups: TaskGroup[] };
  rows: { filter: string; byKey: ReadonlyMap<string, TaskGroupChildRow[]> };
  aliases: ReadonlyMap<string, string>;
}): SelectionPlacement {
  if (input.pages.filter !== input.filter) return { kind: "wait" };
  const rows = input.rows.filter === input.filter ? input.rows.byKey : new Map<string, TaskGroupChildRow[]>();
  const located = input.located.filter === input.filter ? input.located.groups : [];
  const row = findSelectedRow(input.selectedId, rows, input.aliases);
  if (row) return { kind: "row", groupKey: row.groupKey };
  const group = groupOfSelection(input.selectedId, mergeTaskGroups(input.pages.groups, located));
  if (group) return { kind: "group", group };
  return { kind: "locate" };
}

/**
 * The task a selection highlights inside its row: a nested view task is
 * highlighted itself, anything else resolved to the row highlights the row.
 */
export function activeTaskIdInRow(selectedId: string | null, row: TaskGroupChildRow): string {
  if (selectedId && row.viewTasks?.some((child) => child.task.id === selectedId)) return selectedId;
  return row.task.id;
}

/**
 * Nests review-view tasks that arrived as rows of their own under their
 * review when that review is in the same list. The server already nests
 * them; a view task whose review is not in the list (retention, or a filter
 * that hides the review) keeps its own row.
 */
export function nestReviewViewRows(rows: TaskGroupChildRow[]): TaskGroupChildRow[] {
  const ids = new Set(rows.map((row) => row.task.id));
  const adopted = new Map<string, ReviewViewChildTask[]>();
  const kept: TaskGroupChildRow[] = [];
  for (const row of rows) {
    const owner = reviewViewOwnerTaskId(row.task);
    if (owner && owner !== row.task.id && ids.has(owner)) {
      const children = adopted.get(owner) ?? [];
      children.push(orphanViewChild(row));
      adopted.set(owner, children);
      continue;
    }
    kept.push(row);
  }
  if (!adopted.size) return rows;
  return kept.map((row) => {
    const extra = adopted.get(row.task.id);
    if (!extra) return row;
    const known = new Set((row.viewTasks ?? []).map((child) => child.task.id));
    const viewTasks = [...(row.viewTasks ?? []), ...extra.filter((child) => !known.has(child.task.id))]
      .sort((left, right) => right.task.createdAt.localeCompare(left.task.createdAt));
    return { ...row, viewTasks };
  });
}

function orphanViewChild(row: TaskGroupChildRow): ReviewViewChildTask {
  const payload = row.task.payload as { reviewView?: { viewId?: unknown } } | undefined;
  const viewId = typeof payload?.reviewView?.viewId === "string" ? payload.reviewView.viewId : undefined;
  return {
    task: row.task,
    kind: "view",
    ...(viewId ? { viewId } : {}),
    status: row.reviewView?.status ?? row.task.status,
  };
}

const VIEW_STATUS_EN: Record<string, string> = {
  GENERATING: "Generating", READY: "Ready", FAILED: "Generation failed", SKIPPED: "Skipped", SUPERSEDED: "Superseded",
  CLOSED: "Read-only", EXPIRED: "Expired", DEFERRED: "Generate on open", PENDING: "Queued", RUNNING: "Running",
  COMPLETED: "Completed", CANCELLED: "Cancelled", BLOCKED_AUTH: "Blocked by authentication",
};

const VIEW_STATUS_LABELS: Record<string, string> = {
  GENERATING: "整理中",
  READY: "就绪",
  FAILED: "生成失败",
  SKIPPED: "未生成",
  SUPERSEDED: "已过期",
  CLOSED: "只读",
  PENDING: "排队中",
  RUNNING: "运行中",
  COMPLETED: "已完成",
  CANCELLED: "已取消",
  BLOCKED_AUTH: "认证阻塞",
};

/**
 * One line for a nested view task: 「整理中 · 第 n/N 组」while it organises
 * groups, the row's status otherwise, with the reason when it did not finish.
 */
export function reviewViewChildStatusText(
  child: Pick<ReviewViewChildTask, "status" | "statusReason" | "progress">,
  locale: "en" | "zh-CN" = "zh-CN",
): string {
  const english = locale === "en";
  const label = (english ? VIEW_STATUS_EN : VIEW_STATUS_LABELS)[child.status] ?? child.status;
  if (child.status === "GENERATING") {
    const progress = child.progress;
    if (progress?.phase === "plan") return english ? `${label} · Planning groups` : `${label} · 规划分组`;
    if (progress && progress.groupsTotal > 0) {
      const current = Math.min(progress.groupsDone + 1, progress.groupsTotal);
      return english ? `${label} · Group ${current}/${progress.groupsTotal}` : `${label} · 第 ${current}/${progress.groupsTotal} 组`;
    }
    return label;
  }
  return child.statusReason && child.status !== "READY" && child.status !== "COMPLETED"
    ? `${label}${english ? " · " : "："}${child.statusReason}`
    : label;
}

/**
 * A dependency-scan batch's title (project-profile §2.7.7): 「依赖扫描 · N 个项目」
 * and how the batch was started; projects and progress count only what the viewer may see.
 */
export function scanBatchTitle(group: TaskGroup): string {
  const projects = group.scanBatch?.projects ?? 0;
  return projects > 0 ? `${projects} 个项目` : "清单扫描";
}

/** 「完成 3 · 失败 1 · 进行中 2」, empty parts left out. */
export function scanBatchProgress(group: TaskGroup): string {
  const batch = group.scanBatch;
  if (!batch) return "";
  return [
    `完成 ${batch.completed}`,
    batch.failed ? `失败 ${batch.failed}` : "",
    batch.active ? `进行中 ${batch.active}` : "",
  ].filter(Boolean).join(" · ");
}
