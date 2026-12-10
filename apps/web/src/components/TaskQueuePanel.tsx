import { Crosshair, X } from "lucide-react";
import { useId, useState } from "react";
import { Link } from "react-router-dom";

import type { ApprovalItem, GitLabAuthorizationWait } from "../api.ts";
import { TaskTable, type TaskTableState } from "./TaskTable.tsx";
import { taskGroupTargetLabel, type TaskGroup, type TaskGroupChildRow } from "../task-groups.ts";
import { approvalPlanTypeLabel, approvalTargetLabel, type Filter } from "../task-status.ts";

const FILTER_ORDER = ["all", "running", "blocked", "failed", "completed"] satisfies Filter[];

const FILTER_LABELS: Record<Filter, string> = {
  all: "全部",
  running: "运行中",
  blocked: "认证阻塞",
  failed: "失败",
  completed: "完成",
};

export interface QueueProjectScope {
  starredOnly: boolean;
  change: (starred: boolean) => void;
}

export function TaskQueuePanel({
  attention,
  authorizationWaits,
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
  attention: ApprovalItem[];
  authorizationWaits: GitLabAuthorizationWait[];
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
  const [attentionOpen, setAttentionOpen] = useState(false);
  const [showAllAttention, setShowAllAttention] = useState(false);
  const attentionId = useId();
  const known = state === "ready" || groups.length > 0;
  const plans = showAllAttention ? attention : attention.filter((item) => item.needsYourReview);
  const attentionCount = plans.length + authorizationWaits.length;
  return (
    <div className="queue-panel">
      <div className="panel-head queue-panel-head">
        <div className="queue-heading">
          <h2>任务队列</h2>
          <span className="cnt" title="已加载对象数与当前筛选的运行总数">
            {known ? groups.length : "—"} 个对象 · {totalCount ?? "—"} 次运行
          </span>
          <button aria-controls={attentionId} aria-expanded={attentionOpen} className="text-button queue-attention-toggle"
            onClick={() => setAttentionOpen((open) => !open)} type="button">待我处理 <strong>{attentionCount}</strong></button>
        </div>
        {projectScope ? <div className="segmented" role="group" aria-label="任务项目范围">
          <button aria-pressed={projectScope.starredOnly} className={projectScope.starredOnly ? "selected" : ""}
            onClick={() => { if (!projectScope.starredOnly) projectScope.change(true); }} type="button">星标项目</button>
          <button aria-pressed={!projectScope.starredOnly} className={!projectScope.starredOnly ? "selected" : ""}
            onClick={() => { if (projectScope.starredOnly) projectScope.change(false); }} type="button">全部项目</button>
        </div> : null}
        <div className="segmented" role="group" aria-label="任务状态筛选">
          {FILTER_ORDER.map((item) => (
            <button aria-pressed={filter === item} className={filter === item ? "selected" : ""}
              key={item} onClick={() => onFilterChange(item)} type="button">
              {FILTER_LABELS[item]}
            </button>
          ))}
        </div>
      </div>

      <section aria-label="待我处理" className="queue-attention" hidden={!attentionOpen} id={attentionId}>
        <div className="segmented" role="group" aria-label="待处理事项范围">
          <button aria-pressed={!showAllAttention} className={!showAllAttention ? "selected" : ""}
            onClick={() => setShowAllAttention(false)} type="button">与我有关</button>
          <button aria-pressed={showAllAttention} className={showAllAttention ? "selected" : ""}
            onClick={() => setShowAllAttention(true)} type="button">全部人</button>
        </div>
        {plans.length ? <>
          <h3>计划审批</h3>
          <ul>{plans.map((item) => (
            <li key={item.id}>
              <a href={item.links.plannotatorUrl ?? item.links.planArchiveUrl}>
                <strong>{approvalPlanTypeLabel(item.type)} {approvalTargetLabel(item)}{item.target.title ? ` · ${item.target.title}` : ""}</strong>
                <span>{item.project.pathWithNamespace}</span>
              </a>
            </li>
          ))}</ul>
        </> : null}
        {authorizationWaits.length ? <>
          <h3>等待 GitLab 授权</h3>
          <ul>{authorizationWaits.map((item) => {
            const taskLink = `/tasks?task=${encodeURIComponent(item.taskId)}`;
            return <li className="queue-attention-auth" key={item.taskId}>
              <Link to={taskLink}><strong>{item.title ?? "等待授权的任务"}</strong><span>{item.project.pathWithNamespace}</span></Link>
              <a href={`/api/auth/gitlab/start?returnTo=${encodeURIComponent(taskLink)}`}>重新授权</a>
            </li>;
          })}</ul>
        </> : null}
        {attentionCount ? null : <p>没有可以处理的事项。</p>}
      </section>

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
