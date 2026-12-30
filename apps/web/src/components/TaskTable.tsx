import { AlertTriangle, CheckCircle2, ChevronRight, CircleAlert, CircleDashed, CircleX, Clock3, MonitorPlay, SearchX } from "lucide-react";
import { useCallback, useEffect, useRef, type ReactNode } from "react";
import type { ReviewViewStatus, Task } from "@ci-agent/shared";

import { formatTimestamp, relativeTime } from "./shared.ts";
import { StatusChip } from "./status.tsx";
import {
  isExpandableGroup,
  projectTaskRowLabel,
  PROJECT_TRIGGER_LABELS,
  reviewViewChildStatusText,
  scanBatchProgress,
  scanBatchTitle,
  taskGroupTargetLabel,
  visibleChildRows,
  type ReviewViewChildTask,
  type TaskGroup,
  type TaskGroupChildRow,
} from "../task-groups.ts";
import { reviewViewStatusLabel } from "../views/review/model.ts";
import { operationalStatusClass, operationalStatusLabel, taskWaitReason } from "../task-status.ts";
import { useTaskMessages } from "./task-i18n.ts";

/**
 * How close to the bottom (in px) the list must be before the next page is
 * requested. Roughly a screenful, so the rows are usually already there by the
 * time the operator reaches them.
 */
const LOAD_MORE_THRESHOLD_PX = 400;

const SKELETON_ROWS = 7;

export type TaskTableState = "loading" | "error" | "ready";

/**
 * The task queue, one parent row per MR / issue with its tasks beneath, laid
 * out by the parent object's activity. A task with neither MR nor
 * issue is a row of its own.
 */
export function TaskTable({
  emptyAction,
  resetFilters,
  expanded,
  groups,
  hasMore = false,
  loadingMore = false,
  loadMoreFailed = false,
  matchingCount,
  rowsByKey,
  selectedId,
  selectedRowTaskId,
  state = "ready",
  unloadedKeys = new Set(),
  onGroupClick,
  onLoadMore,
  onRetry,
  showAllProjects,
  onSelectTask,
}: {
  /** Shown on the empty state when a filter hides everything: back to 全部. */
  emptyAction?: () => void;
  resetFilters?: ReactNode;
  expanded: ReadonlySet<string>;
  groups: TaskGroup[];
  /** Whether the server reported another page after the current one. */
  hasMore?: boolean;
  loadingMore?: boolean;
  loadMoreFailed?: boolean;
  /** Matching tasks across the whole queue, for the load-more hint. */
  matchingCount?: number;
  rowsByKey: ReadonlyMap<string, TaskGroupChildRow[]>;
  selectedId: string | null;
  /** The row the selection resolves to — a review-view task highlights its review. */
  selectedRowTaskId?: string;
  state?: TaskTableState;
  /** Groups a deep link placed beyond the loaded pages. */
  unloadedKeys?: ReadonlySet<string>;
  onGroupClick: (group: TaskGroup) => void;
  onLoadMore?: () => void;
  onRetry?: () => void;
  showAllProjects?: { from: "project" | "starred"; onClick: () => void };
  onSelectTask: (taskId: string, recording?: boolean) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  /** Set while the list scrolls itself to a selection, so that scroll does not page. */
  const programmaticScrollRef = useRef(false);

  const onScroll = useCallback(() => {
    if (programmaticScrollRef.current) {
      programmaticScrollRef.current = false;
      return;
    }
    const node = scrollRef.current;
    // A failed page waits for the explicit retry rather than re-firing on every scroll.
    if (!node || !hasMore || loadingMore || loadMoreFailed || !onLoadMore) {
      return;
    }
    if (node.scrollHeight - node.scrollTop - node.clientHeight <= LOAD_MORE_THRESHOLD_PX) {
      onLoadMore();
    }
  }, [hasMore, loadMoreFailed, loadingMore, onLoadMore]);

  const activeRowId = selectedRowTaskId ?? selectedId;

  // A deep-linked task can sit in a group far down the list (or one appended
  // for it), so bring its row into view once it renders — once per selection,
  // so polling and scrolling afterwards are left alone.
  const scrolledForRef = useRef<string | null>(null);
  useEffect(() => {
    const row = activeRowId && scrollRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(activeRowId)}"]`);
    // A scope switch can remove the row without changing the selected task.
    if (!row) {
      scrolledForRef.current = null;
      return;
    }
    if (scrolledForRef.current === activeRowId) return;
    scrolledForRef.current = activeRowId;
    const list = scrollRef.current!;
    const before = list.scrollTop;
    row.scrollIntoView({ block: "nearest" });
    // Only a scroll that actually happened produces an event to swallow; a
    // stale flag would eat the operator's next real scroll.
    programmaticScrollRef.current = list.scrollTop !== before;
  });

  return (
    <div aria-busy={state === "loading" || loadingMore} aria-label="Tasks" className="task-table" onScroll={onScroll} ref={scrollRef}>
      {state === "loading" ? (
        <>
          <p className="queue-loading-label" role="status">正在加载任务队列…</p>
          <div aria-hidden="true" className="queue-skeleton">
            {Array.from({ length: SKELETON_ROWS }, (_, index) => (
              <div className="queue-skeleton-row" key={index}>
                <span className="skeleton square" />
                <span className="queue-skeleton-stack">
                  <span className="skeleton medium" />
                  <span className="skeleton short" />
                  <span className="skeleton tiny" />
                </span>
                <span className="skeleton" />
              </div>
            ))}
          </div>
        </>
      ) : state === "error" && groups.length === 0 ? (
        <div role="alert">
          <QueueEmptyState
            action={onRetry ? { label: "重新加载", onClick: onRetry } : undefined}
            hint="请稍后重试；已选任务与筛选会保留。"
            icon={<AlertTriangle size={28} strokeWidth={1.6} />}
            title="任务队列加载失败"
          />
        </div>
      ) : groups.length === 0 ? (
        <QueueEmptyState
          resetFilters={resetFilters}
          action={showAllProjects ? { label: "查看全部项目", onClick: showAllProjects.onClick, primary: true }
            : emptyAction ? { label: "查看全部任务", onClick: emptyAction, primary: true } : undefined}
          hint={showAllProjects?.from === "project" ? "当前项目范围内没有任务符合所选状态。"
            : showAllProjects ? "可在项目列表或项目详情添加星标。"
            : emptyAction ? "切换其他状态，或点击「全部」查看完整队列" : "机器人还没有执行过任务。"}
          icon={<SearchX size={28} strokeWidth={1.6} />}
          title={showAllProjects?.from === "starred" ? "星标项目暂无匹配任务" : emptyAction ? "当前筛选无匹配任务" : "任务队列为空"}
        />
      ) : (
        <>
          <div aria-hidden="true" className="queue-caption queue-object-grid">
            <span>任务对象</span><span>标识</span><span>运行</span><span>最近活动</span>
          </div>
          {groups.map((group) => (
            <GroupBlock
              activeRowId={activeRowId}
              selectedId={selectedId}
              expanded={expanded.has(group.key)}
              group={group}
              key={group.key}
              loadingMore={loadingMore}
              rowsByKey={rowsByKey}
              unloaded={unloadedKeys.has(group.key) && hasMore}
              onGroupClick={onGroupClick}
              onLoadMore={onLoadMore}
              onSelectTask={onSelectTask}
            />
          ))}
          {hasMore ? (
            // Also a button, not just a spinner: scroll-triggered loading fails
            // silently for keyboard navigation and when the list is shorter than
            // its container, so the explicit action has to stay reachable.
            <button
              aria-busy={loadingMore}
              className="show-more-row"
              disabled={loadingMore}
              onClick={() => onLoadMore?.()}
              type="button"
            >
              {loadingMore ? (
                <>
                  <b><span aria-hidden="true" className="loading-dots"><i /><i /><i /></span>正在加载更多…</b>
                  <small>正在读取下一页完整分组</small>
                </>
              ) : loadMoreFailed ? (
                <>
                  <b>下一页加载失败 · 重新加载</b>
                  <small>已加载的分组与当前选中任务已保留</small>
                </>
              ) : (
                <>
                  <b>加载更多 <ChevronRight aria-hidden="true" size={14} /></b>
                  {typeof matchingCount === "number" ? <small>当前筛选共 {matchingCount} 个任务</small> : null}
                </>
              )}
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

function GroupBlock({
  selectedId,
  activeRowId,
  expanded,
  group,
  loadingMore,
  rowsByKey,
  unloaded,
  onGroupClick,
  onLoadMore,
  onSelectTask,
}: {
  activeRowId: string | null;
  selectedId: string | null;
  expanded: boolean;
  group: TaskGroup;
  loadingMore: boolean;
  rowsByKey: ReadonlyMap<string, TaskGroupChildRow[]>;
  /** Placed by a deep link with unloaded groups between it and the loaded pages. */
  unloaded: boolean;
  onGroupClick: (group: TaskGroup) => void;
  onLoadMore?: () => void;
  onSelectTask: (taskId: string, recording?: boolean) => void;
}) {
  const { locale } = useTaskMessages();
  const latest = group.latestTask;
  const lone = group.kind === "task";
  const expandable = isExpandableGroup(group);
  const showChildren = expandable && expanded;
  const label = taskGroupTargetLabel(group);
  const holdsSelection = !lone && (
    latest.id === activeRowId ||
    Boolean(rowsByKey.get(group.key)?.some((row) =>
      row.task.id === activeRowId || row.viewTasks?.some((child) => child.task.id === activeRowId)))
  );
  const gap = unloaded ? (
    <div className="unloaded-gap">
      <span>中间还有未加载的分组</span>
      <span aria-hidden="true">·</span>
      <button disabled={loadingMore} onClick={() => onLoadMore?.()} type="button">加载更多</button>
    </div>
  ) : null;

  if (lone) {
    const active = latest.id === activeRowId;
    return (
      <>
        {gap}
        <section aria-label={group.project.pathWithNamespace} className="task-group">
          <button
            aria-current={active ? "true" : undefined}
            className={`task-row group-parent solo-row${active ? " active" : ""}`}
            data-task-id={latest.id}
            onClick={() => onGroupClick(group)}
            type="button"
          >
            <span className="group-info">
              <strong className="solo-title">{group.project.pathWithNamespace}</strong>
              <span className="group-meta">
                <code className="cell-trigger">{latest.trigger}</code>
                {PROJECT_TRIGGER_LABELS[latest.trigger] ? <span className="solo-trigger-label">{PROJECT_TRIGGER_LABELS[latest.trigger]}</span> : null}
                <StatusChip task={latest} locale={locale} />
              </span>
            </span>
            <span className="group-side">
              <span className="activity-time" title={formatTimestamp(group.lastActivityAt)}>{relativeTime(group.lastActivityAt)}</span>
            </span>
          </button>
        </section>
      </>
    );
  }

  const selectedRun = rowsByKey.get(group.key)?.find(row => row.task.id === selectedId)?.task;
  const recordingRun = selectedRun ?? (holdsSelection && selectedId !== latest.id ? undefined : latest);
  const children = showChildren ? visibleChildRows(group, rowsByKey) : [];
  const childrenId = `task-group-children-${group.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  return (
    <>
      {gap}
      <section aria-label={`${group.project.pathWithNamespace} ${label} ${group.title ?? ""}`.trim()} className="task-group">
        <div className="queue-recording-host">
          <button
            aria-controls={expandable ? childrenId : undefined}
            aria-current={!expandable && holdsSelection ? "true" : undefined}
            aria-expanded={expandable ? showChildren : undefined}
            className={`task-row group-parent queue-object-grid${holdsSelection ? " contains-current" : ""}`}
            data-task-id={expandable ? undefined : latest.id}
            onClick={() => onGroupClick(group)}
            type="button"
          >
            <span className="queue-object-main">
              <QueueStatusIcon task={latest} />
              <span className="group-info">
                <strong className="group-title">{group.kind === "scan" ? scanBatchTitle(group) : group.title ?? label}</strong>
                <span className="queue-object-meta" title={group.project.pathWithNamespace}>
                  {group.kind === "scan" ? scanBatchProgress(group) : group.project.pathWithNamespace.split("/").at(-1)}
                  {" · "}{operationalStatusLabel(latest, locale)}
                </span>
              </span>
            </span>
            <span className="queue-object-id">{group.kind === "mr" ? "MR " : group.kind === "issue" ? "Issue " : ""}<code>{label}</code></span>
            <span className="queue-object-count">{group.taskCount} 次</span>
            <span className="queue-object-activity">
              <span title={formatTimestamp(group.lastActivityAt)}>{relativeTime(group.lastActivityAt)}</span>
              {expandable ? <ChevronRight aria-hidden="true" className="group-chevron" size={14} /> : null}
            </span>
          </button>
          {recordingRun && <QueueRecording task={recordingRun} onSelect={onSelectTask} older={recordingRun.id !== latest.id} />}
        </div>
        {expandable ? <div className="group-children" hidden={!showChildren} id={childrenId}>
          {children.map((row) => (
            <div className="child-row-block" key={row.task.id}>
              <div className="queue-recording-host">
                <ChildRow active={row.task.id === activeRowId} row={row} onSelect={onSelectTask} />
                <QueueRecording task={row.task} onSelect={onSelectTask} />
              </div>
              {row.viewTasks?.length ? (
                <div aria-label={`${row.task.trigger} 的审查视图任务`} className="nested-view-rows" role="group">
                  {row.viewTasks.map((child) => (
                    <NestedViewRow active={child.task.id === activeRowId} child={child} key={child.task.id} onSelect={onSelectTask} />
                  ))}
                </div>
              ) : null}
            </div>
          ))}
        </div> : null}
      </section>
    </>
  );
}

function QueueRecording({ task, older, onSelect }: {
  task: Task;
  older?: boolean;
  onSelect: (taskId: string, recording: true) => void;
}) {
  if (!("hasPlayableRecording" in task) || task.hasPlayableRecording !== true) return null;
  const text = older ? "所选轮录制" : "录制";
  const label = `打开${text} · ${task.trigger} · ${formatTimestamp(task.createdAt)}`;
  return (
    <button
      aria-label={label}
      className={`queue-recording${older ? " older" : ""}`}
      data-recording-task={task.id}
      onClick={() => onSelect(task.id, true)}
      title={label}
      type="button"
    >
      <MonitorPlay aria-hidden="true" size={14} />{text}
    </button>
  );
}

function QueueStatusIcon({ task }: { task: Task }) {
  const status = operationalStatusClass(task);
  const Icon = queueStatusIcons[status] ?? CircleDashed;
  return <Icon aria-hidden="true" className={`queue-object-status ${status}`} size={16} />;
}

const queueStatusIcons: Record<string, typeof CheckCircle2> = {
  completed: CheckCircle2, completed_with_policy_violation: CircleAlert, running: Clock3, pending: Clock3,
  blocked_auth: CircleAlert, blocked_credential_scope: CircleAlert, failed: CircleX,
  failed_policy: CircleX, report_failed: CircleX, report_warning: CircleAlert, report_active: Clock3,
};

function ChildRow({ active, row, onSelect }: { active: boolean; row: TaskGroupChildRow; onSelect: (taskId: string) => void }) {
  const { task, reviewView } = row;
  const { locale } = useTaskMessages();
  const waiting = taskWaitReason(task) || task.projectSlotHeld;
  const status = operationalStatusLabel(task, locale);
  const readyChild = reviewView?.status === "READY" &&
    row.viewTasks?.some((child) => child.task.id === reviewView.viewTaskId && child.status === "READY");
  return (
    <button
      aria-current={active ? "true" : undefined}
      className={`task-row child-row${active ? " active" : ""}`}
      data-task-id={task.id}
      onClick={() => onSelect(task.id)}
      title={`${task.trigger} · ${status}`}
      type="button"
    >
      <span className="child-main">
        <span className="child-top">
          <QueueStatusIcon task={task} />
          <code className="cell-trigger">{task.trigger}</code>
          {!waiting ? <span className="sr-only">{status}</span> : null}
        </span>
        {waiting ? <small>{status}</small>
          : reviewView ? !readyChild && <small>审查视图 · {reviewViewStatusLabel(reviewView.status as ReviewViewStatus)}</small>
          : task.trigger === "PROFILE_DEPENDENCY_SCAN" ? <small>{scanRowLabel(task)}</small>
          : projectTaskRowLabel(task) ? <small>{projectTaskRowLabel(task)}</small> : null}
      </span>
      <span className="child-time" title={formatTimestamp(task.createdAt)}>{relativeTime(task.createdAt)}</span>
    </button>
  );
}

/** A row of a dependency-scan batch: what kind of scan, of which project (the sweep scans none in particular). */
function scanRowLabel(task: Task): string {
  const kind = (task.payload as { profileDependencyScan?: { kind?: string } } | undefined)?.profileDependencyScan?.kind;
  if (kind === "manifest-sweep") return "每日巡扫 · 清单";
  if (kind === "manifest") return `手动扫描 · ${task.project.pathWithNamespace}`;
  return `符号扫描 · ${task.project.pathWithNamespace}`;
}

/** Tasks with neither MR nor issue are listed alone; name the ones whose trigger code says little on its own. */
/**
 * A view or comparison task under the review that produced it: its own task
 * (selectable, cancellable on its own), drawn as belonging to that review.
 */
function NestedViewRow({ active, child, onSelect }: { active: boolean; child: ReviewViewChildTask; onSelect: (taskId: string) => void }) {
  const { task } = child;
  const label = child.kind === "compare" ? "视图对比" : child.kind === "diff" ? "提交对比"
    : child.kind === "hover" ? (child.viewId ? "类型信息" : "依赖预热") : "审查视图";
  return (
    <button
      aria-current={active ? "true" : undefined}
      className={`task-row child-row nested-view-row${active ? " active" : ""}`}
      data-task-id={task.id}
      onClick={() => onSelect(task.id)}
      title={child.statusReason ?? `${label} · ${reviewViewChildStatusText(child)}`}
      type="button"
    >
      <span className="child-main"><span className="child-top"><QueueStatusIcon task={task} />{label}<span className="sr-only">{reviewViewChildStatusText(child)}</span></span></span>
      <span className="child-time" title={formatTimestamp(task.createdAt)}>{relativeTime(task.createdAt)}</span>
    </button>
  );
}

function QueueEmptyState({
  action,
  resetFilters,
  hint,
  icon,
  title,
}: {
  action?: { label: string; onClick: () => void; primary?: boolean };
  resetFilters?: ReactNode;
  hint: string;
  icon: ReactNode;
  title: string;
}) {
  return (
    <div className="empty-state queue-empty">
      {icon}
      <div className="empty-title">{title}</div>
      <div className="empty-hint">{hint}</div>
      {action ? (
        <button className={`text-button${action.primary ? " primary-button" : ""}`} onClick={action.onClick} type="button">
          {action.label}
        </button>
      ) : null}
      {resetFilters}
    </div>
  );
}
