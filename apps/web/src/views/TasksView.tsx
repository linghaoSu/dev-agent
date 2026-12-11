import { Link } from "react-router-dom";
import { useState } from "react";

import { TaskDetail } from "../components/TaskDetail.tsx";
import { TaskQueuePanel, type QueueProjectScope } from "../components/TaskQueuePanel.tsx";
import type { AgentLog, ApprovalItem, GitLabAuthorizationWait, Task, TaskDetail as TaskDetailData } from "../api.ts";
import { isExpandableGroup } from "../task-groups.ts";
import type { Filter } from "../task-status.ts";
import type { TaskGroupQueue } from "../use-task-groups.ts";

export interface TasksViewProps {
  detail: TaskDetailData | null;
  attention: ApprovalItem[];
  authorizationWaits: GitLabAuthorizationWait[];
  filter: Filter;
  logs: AgentLog[];
  projectId?: number;
  projectScope?: QueueProjectScope;
  selectedId: string | null;
  selectedTask: Task | null;
  rerunningTaskId: string | null;
  /** The grouped queue (docs/design/task-list-grouping.md). */
  queue: TaskGroupQueue;
  onCancelTask: (task: Task) => void;
  onFilterChange: (filter: Filter) => void;
  onRerunTask: (task: Task, agent?: Task["agent"]) => void;
  onSelectTask: (taskId: string) => void;
  onSessionChange?: () => Promise<void>;
  currentUsername?: string;
  showSkillAttention?: boolean;
}

export function TasksView({
  detail,
  attention,
  authorizationWaits,
  filter,
  logs,
  projectId,
  projectScope,
  selectedId,
  selectedTask,
  rerunningTaskId,
  queue,
  onCancelTask,
  onFilterChange,
  onRerunTask,
  onSelectTask,
  onSessionChange,
  currentUsername,
  showSkillAttention = false,
}: TasksViewProps) {
  const [mobileDetail, setMobileDetail] = useState(Boolean(selectedId));
  const rerunInProgress = selectedTask ? rerunningTaskId === selectedTask.id : false;
  const detailLoading = Boolean(selectedId) && !detail;
  // Whole-queue totals; unknown (a skeleton, not a 0) until the first page lands.
  const statusCounts = queue.statusCounts;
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
      <div className={`tasks-body${mobileDetail ? " mobile-detail-open" : ""}`}>
        <TaskQueuePanel
          attention={attention}
          authorizationWaits={authorizationWaits}
          skillAttentionOwner={showSkillAttention ? currentUsername : undefined}
          expanded={queue.expanded}
          projectScope={projectScope}
          projectId={projectId}
          filter={filter}
          groups={queue.groups}
          hasMore={queue.hasMore}
          loadingMore={queue.loadingMore}
          loadMoreFailed={queue.loadMoreFailed}
          locatedNotice={queue.locatedNotice}
          projectId={projectId}
          rowsByKey={queue.rowsByKey}
          selectedId={selectedId}
          selectedRowTaskId={selectedRow?.activeTaskId}
          state={tableState}
          totalCount={totalCount}
          unloadedKeys={queue.unloadedKeys}
          onDismissLocatedNotice={queue.dismissLocatedNotice}
          onFilterChange={onFilterChange}
          onGroupClick={(group) => {
            queue.clickGroup(group);
            if (!isExpandableGroup(group)) setMobileDetail(true);
          }}
          onLoadMore={() => void queue.loadMore()}
          onOpenTaskDetail={() => setMobileDetail(true)}
          onRetry={() => void queue.refresh()}
          onSelectTask={(taskId) => { onSelectTask(taskId); setMobileDetail(true); }}
        />
        <button className="text-button task-mobile-return" type="button" onClick={() => setMobileDetail(false)}>返回任务队列</button>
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
