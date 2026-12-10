import { Crosshair, X } from "lucide-react";

import { TaskTable, type TaskTableState } from "./TaskTable.tsx";
import { taskGroupTargetLabel, type TaskGroup, type TaskGroupChildRow } from "../task-groups.ts";
import type { Filter } from "../task-status.ts";

const FILTER_ORDER = ["all", "running", "blocked", "failed", "completed"] satisfies Filter[];

const FILTER_LABELS: Record<Filter, string> = {
  all: "全部",
  running: "运行中",
  blocked: "阻塞",
  failed: "失败",
  completed: "完成",
};

export interface QueueProjectScope {
  starredOnly: boolean;
  change: (starred: boolean) => void;
}

export function TaskQueuePanel({
  expanded,
  filter,
  groups,
  hasMore,
  loadingMore,
  loadMoreFailed,
  locatedNotice,
  projectScope,
  rowsByKey,
  selectedId,
  selectedRowTaskId,
  state,
  totalCount,
  unloadedKeys,
  onDismissLocatedNotice,
  onFilterChange,
  onGroupClick,
  onLoadMore,
  onRetry,
  onSelectTask,
}: {
  expanded: ReadonlySet<string>;
  filter: Filter;
  groups: TaskGroup[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreFailed: boolean;
  locatedNotice?: TaskGroup;
  projectScope?: QueueProjectScope;
  rowsByKey: ReadonlyMap<string, TaskGroupChildRow[]>;
  selectedId: string | null;
  selectedRowTaskId?: string;
  state: TaskTableState;
  /** Matching rows across the whole queue, not just the loaded groups; null until known. */
  totalCount: number | null;
  unloadedKeys: ReadonlySet<string>;
  onDismissLocatedNotice: () => void;
  onFilterChange: (filter: Filter) => void;
  onGroupClick: (group: TaskGroup) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onSelectTask: (taskId: string) => void;
}) {
  const known = state === "ready" || groups.length > 0;
  return (
    <div className="queue-panel">
      <div className="panel-head">
        <h2>任务队列</h2>
        <span className="cnt" title="已加载的分组 · 当前筛选下的任务总数">
          {known ? groups.length : "—"} 组 · {totalCount ?? "—"} 个任务
        </span>
        {projectScope ? <div className="segmented" role="group" aria-label="任务项目范围">
          <button aria-pressed={projectScope.starredOnly} className={projectScope.starredOnly ? "selected" : ""}
            onClick={() => { if (!projectScope.starredOnly) projectScope.change(true); }} type="button">星标项目</button>
          <button aria-pressed={!projectScope.starredOnly} className={!projectScope.starredOnly ? "selected" : ""}
            onClick={() => { if (projectScope.starredOnly) projectScope.change(false); }} type="button">全部项目</button>
        </div> : null}
        <div className="segmented">
          {FILTER_ORDER.map((item) => (
            <button className={filter === item ? "selected" : ""} key={item} onClick={() => onFilterChange(item)} type="button">
              {FILTER_LABELS[item]}
            </button>
          ))}
        </div>
      </div>

      {locatedNotice ? (
        <div className="located-notice" role="status">
          <Crosshair aria-hidden="true" size={14} />
          <p>已定位到 <strong>{taskGroupTargetLabel(locatedNotice)}</strong>（不在已加载范围内）</p>
          <button aria-label="关闭定位提示" className="icon-button" onClick={onDismissLocatedNotice} type="button">
            <X size={14} />
          </button>
        </div>
      ) : null}

      <TaskTable
        emptyAction={filter === "all" ? undefined : () => onFilterChange("all")}
        onShowAllProjects={projectScope?.starredOnly ? () => projectScope.change(false) : undefined}
        expanded={expanded}
        groups={groups}
        hasMore={hasMore}
        loadingMore={loadingMore}
        loadMoreFailed={loadMoreFailed}
        matchingCount={totalCount ?? undefined}
        rowsByKey={rowsByKey}
        selectedId={selectedId}
        selectedRowTaskId={selectedRowTaskId}
        state={state}
        unloadedKeys={unloadedKeys}
        onGroupClick={onGroupClick}
        onLoadMore={onLoadMore}
        onRetry={onRetry}
        onSelectTask={onSelectTask}
      />
    </div>
  );
}
