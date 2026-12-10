import { Link } from "react-router-dom";

import { TaskDetail } from "../components/TaskDetail.tsx";
import { TaskQueuePanel } from "../components/TaskQueuePanel.tsx";
import { StatusTile } from "../components/status.tsx";
import type { AgentLog, Task, TaskDetail as TaskDetailData, TaskStatusCounts } from "../api.ts";
import type { Filter } from "../task-status.ts";
import type { TaskGroupQueue } from "../use-task-groups.ts";

export interface TasksViewProps {
  detail: TaskDetailData | null;
  filter: Filter;
  logs: AgentLog[];
  projectId?: number;
  starredOnly: boolean;
  selectedId: string | null;
  selectedTask: Task | null;
  rerunningTaskId: string | null;
  /** The grouped queue (docs/design/task-list-grouping.md). */
  queue: TaskGroupQueue;
  onCancelTask: (task: Task) => void;
  onFilterChange: (filter: Filter) => void;
  onProjectScopeChange: (starred: boolean) => void;
  onRerunTask: (task: Task, agent?: Task["agent"]) => void;
  onSelectTask: (taskId: string) => void;
  onSessionChange?: () => Promise<void>;
  currentUsername?: string;
}

export function TasksView({
  detail,
  filter,
  logs,
  projectId,
  starredOnly,
  selectedId,
  selectedTask,
  rerunningTaskId,
  queue,
  onCancelTask,
  onFilterChange,
  onProjectScopeChange,
  onRerunTask,
  onSelectTask,
  onSessionChange,
  currentUsername,
}: TasksViewProps) {
  const rerunInProgress = selectedTask ? rerunningTaskId === selectedTask.id : false;
  const detailLoading = Boolean(selectedId) && !detail;
  // Whole-queue totals; unknown (a skeleton, not a 0) until the first page lands.
  const statusCounts: TaskStatusCounts | null = queue.statusCounts;
  const tableState = !queue.loaded ? "loading" : queue.error && queue.groups.length === 0 ? "error" : "ready";
  const totalCount = statusCounts ? (filter === "all" ? statusCounts.all : statusCounts[filter]) : null;
  const selectedRow = queue.selectedRow;

  return (
    <div className="tasks-view">
      {projectId !== undefined ? (
        <div className="notice">
          项目任务 · {queue.groups.find((group) => group.project.id === projectId)?.project.pathWithNamespace ?? projectId}
          {" · "}<Link to="/tasks?scope=all">查看全部项目任务</Link>
        </div>
      ) : null}
      <section className="stats-row" aria-label="任务状态汇总">
        <StatusTile label="运行中" value={statusCounts?.running ?? null} tone="teal" />
        <StatusTile label="认证阻塞" value={statusCounts?.blocked ?? null} tone="amber" />
        <StatusTile label="失败" value={statusCounts?.failed ?? null} tone="red" />
        <StatusTile label="已完成" value={statusCounts?.completed ?? null} tone="gray" />
      </section>

      <div className="tasks-body">
        <TaskQueuePanel
          expanded={queue.expanded}
          projectScope={projectId === undefined ? { starredOnly, change: onProjectScopeChange } : undefined}
          filter={filter}
          groups={queue.groups}
          hasMore={queue.hasMore}
          loadingMore={queue.loadingMore}
          loadMoreFailed={queue.loadMoreFailed}
          locatedNotice={queue.locatedNotice}
          rowsByKey={queue.rowsByKey}
          selectedId={selectedId}
          selectedRowTaskId={selectedRow?.activeTaskId}
          state={tableState}
          totalCount={totalCount}
          unloadedKeys={queue.unloadedKeys}
          onDismissLocatedNotice={queue.dismissLocatedNotice}
          onFilterChange={onFilterChange}
          onGroupClick={queue.clickGroup}
          onLoadMore={() => void queue.loadMore()}
          onRetry={() => void queue.refresh()}
          onSelectTask={onSelectTask}
        />
        <TaskDetail
          detail={detail}
          loading={detailLoading}
          logs={logs}
          rerunInProgress={rerunInProgress}
          selectedRow={selectedRow?.row}
          selectedTask={selectedTask}
          onCancelTask={onCancelTask}
          onRerunTask={onRerunTask}
          onSessionChange={onSessionChange}
          currentUsername={currentUsername}
          onSelectTask={onSelectTask}
        />
      </div>
    </div>
  );
}
