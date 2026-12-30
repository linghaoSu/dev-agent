import { useState, type ReactNode } from "react";

import type { CancelPhase } from "../components/TaskProgress.tsx";
import { TaskDetail } from "../components/TaskDetail.tsx";
import { LinkedReviewReceipt } from "../components/onboarding/QueueGuide.tsx";
import { TaskQueuePanel, type QueueProjectScope } from "../components/TaskQueuePanel.tsx";
import type { AgentLog, ApprovalItem, Task, TaskDetail as TaskDetailData } from "../api.ts";
import { isExpandableGroup } from "../task-groups.ts";
import type { Filter } from "../task-status.ts";
import type { TaskGroupQueue } from "../use-task-groups.ts";

export interface TasksViewProps {
  detail: TaskDetailData | null;
  attention: ApprovalItem[];
  attentionNotice?: ReactNode;
  onOpenAttention: () => void;
  filter: Filter;
  logs: AgentLog[];
  projectId?: number;
  projectScope?: QueueProjectScope;
  selectedId: string | null;
  sessionRef?: string | null;
  selectedTask: Task | null;
  rerunningTaskId: string | null;
  /** The grouped queue (docs/design/task-list-grouping.md). */
  queue: TaskGroupQueue;
  onCancelTask: (task: Task) => void;
  onObserve?: () => void;
  cancelPhase?: CancelPhase;
  canWrite?: boolean;
  stale?: boolean;
  approval?: ApprovalItem;
  onFilterChange: (filter: Filter) => void;
  onRerunTask: (task: Task, agent?: Task["agent"], workspaceMode?: "inherit" | "fresh") => void;
  onSelectTask: (taskId: string) => void;
  onSessionChange?: () => Promise<TaskDetailData | void>;
  currentUsername?: string;
}

// The selected detail polls more often than either queue snapshot.
function queueWithCancellation(queue: TaskGroupQueue, detail: TaskDetailData | null) {
  if (detail?.task.status !== "CANCELLED") return queue;
  const { task, projectSlot } = detail;
  const update = (row: Task): Task => ({
    ...row, status: task.status, projectSlotHeld: projectSlot ? projectSlot.state === "held" : row.projectSlotHeld,
  });
  const groups = queue.groups.map(group => group.latestTask.id === task.id
    ? { ...group, latestTask: update(group.latestTask) } : group);
  const selected = queue.selectedRow;
  if (selected?.row.task.id !== task.id) return { groups, rowsByKey: queue.rowsByKey };
  const rowsByKey = new Map(queue.rowsByKey);
  rowsByKey.set(selected.groupKey, rowsByKey.get(selected.groupKey)!.map(row =>
    row.task.id === task.id ? { ...row, task: update(row.task) } : row));
  return { groups, rowsByKey };
}

export function TasksView({
  detail,
  attention,
  attentionNotice,
  onOpenAttention,
  filter,
  logs,
  projectId,
  projectScope,
  selectedId,
  sessionRef,
  selectedTask,
  rerunningTaskId,
  queue,
  onCancelTask,
  onObserve,
  cancelPhase,
  canWrite = true,
  stale,
  approval,
  onFilterChange,
  onRerunTask,
  onSelectTask,
  onSessionChange,
  currentUsername,
}: TasksViewProps) {
  const [recording, setRecording] = useState<{ taskId: string }>();
  const [mobileDetail, setMobileDetail] = useState(Boolean(selectedId));
  const rerunInProgress = selectedTask ? rerunningTaskId === selectedTask.id : false;
  const detailLoading = Boolean(selectedId) && !detail;
  // Whole-queue totals; unknown (a skeleton, not a 0) until the first page lands.
  const statusCounts = queue.statusCounts;
  const tableState = !queue.loaded ? "loading" : queue.error && queue.groups.length === 0 ? "error" : "ready";
  const totalCount = statusCounts ? (filter === "all" ? statusCounts.all : statusCounts[filter]) : null;
  const selectedRow = queue.selectedRow;
  const { groups, rowsByKey } = queueWithCancellation(queue, stale ? null : detail);

  return (
    <div className="tasks-view">
      <LinkedReviewReceipt task={detail?.task} />
      <div className={`tasks-body${mobileDetail ? " mobile-detail-open" : ""}`}>
        <TaskQueuePanel
          attention={attention}
          attentionNotice={attentionNotice}
          onOpenAttention={onOpenAttention}
          expanded={queue.expanded}
          projectId={projectId}
          projectScope={projectScope}
          filter={filter}
          groups={groups}
          hasMore={queue.hasMore}
          loadingMore={queue.loadingMore}
          loadMoreFailed={queue.loadMoreFailed}
          locatedNotice={queue.locatedNotice}
          rowsByKey={rowsByKey}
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
          onRetry={() => void queue.refresh()}
          onSelectTask={(taskId, openRecording) => {
            setRecording(openRecording ? { taskId } : undefined);
            onSelectTask(taskId);
            setMobileDetail(true);
          }}
        />
        {/* Returning to a usage link must not inherit another task's live terminal tab. */}
        <TaskDetail
          key={sessionRef ? `${selectedId}:${sessionRef}` : undefined}
          sessionRef={sessionRef}
          recordingRequest={recording?.taskId === selectedId ? recording : undefined}
          onReturnToQueue={() => setMobileDetail(false)}
          detail={detail}
          loading={detailLoading}
          logs={logs}
          rerunInProgress={rerunInProgress}
          selectedRow={selectedRow?.row}
          selectedTask={selectedTask}
          onCancelTask={onCancelTask}
          onObserve={onObserve}
          cancelPhase={cancelPhase}
          canWrite={canWrite}
          stale={stale}
          approval={approval}
          onRerunTask={onRerunTask}
          onSessionChange={onSessionChange}
          currentUsername={currentUsername}
          onSelectTask={onSelectTask}
        />
      </div>
    </div>
  );
}
