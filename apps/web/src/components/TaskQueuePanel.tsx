import { ChevronRight, ChevronUp, Crosshair, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Link } from "react-router-dom";

import type { ApprovalItem, GitLabAuthorizationWait } from "../api.ts";
import { TaskTable, type TaskTableState } from "./TaskTable.tsx";
import { formatTimestamp, relativeTime } from "./shared.ts";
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
  projectId,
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
  onOpenTaskDetail,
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
  projectId?: number;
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
  onOpenTaskDetail: () => void;
  onRetry: () => void;
  onSelectTask: (taskId: string) => void;
}) {
  const [attentionOpen, setAttentionOpen] = useState(false);
  const [showAllAttention, setShowAllAttention] = useState(false);
  const attentionId = useId();
  const attentionToggle = useRef<HTMLButtonElement>(null);
  const known = state === "ready" || groups.length > 0;
  const plans = showAllAttention ? attention : attention.filter((item) => item.needsYourReview);
  const attentionCount = plans.length + authorizationWaits.length;
  function closeAttention() {
    setAttentionOpen(false);
    attentionToggle.current?.focus();
  }
  const drawer = attentionOpen ? (
    <section aria-label="待我处理" className="queue-attention" id={attentionId} onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeAttention();
    }}>
      <div className="queue-attention-header">
        <button className="queue-attention-close" onClick={closeAttention} type="button" aria-label="收起待我处理">
          <ChevronUp aria-hidden="true" size={15} /><strong>待我处理</strong><span>{attentionCount}</span>
        </button>
        <div className="segmented" role="group" aria-label="待处理事项范围">
          <button aria-pressed={!showAllAttention} className={!showAllAttention ? "selected" : ""}
            onClick={() => setShowAllAttention(false)} type="button">与我有关</button>
          <button aria-pressed={showAllAttention} className={showAllAttention ? "selected" : ""}
            onClick={() => setShowAllAttention(true)} type="button">全部人</button>
        </div>
      </div>
      {plans.length ? <section className="queue-attention-group">
        <h3>计划审批 <span>{plans.length}</span></h3>
        <ul>{plans.map((item) => (
          <li key={item.id}>
            <a href={item.links.plannotatorUrl ?? item.links.planArchiveUrl}>
              <span className="queue-attention-entry">
                <strong>{approvalPlanTypeLabel(item.type)} {approvalTargetLabel(item)}{item.target.title ? ` · ${item.target.title}` : ""}</strong>
                <small>{item.project.pathWithNamespace}</small>
              </span>
              <span className="queue-attention-action">
                <time dateTime={item.updatedAt} title={formatTimestamp(item.updatedAt)}>{relativeTime(item.updatedAt)}</time>
                <ChevronRight aria-hidden="true" size={14} />
              </span>
            </a>
          </li>
        ))}</ul>
      </section> : null}
      {authorizationWaits.length ? <section className="queue-attention-group">
        <h3>认证阻塞的任务 <span>{authorizationWaits.length}</span></h3>
        <ul>{authorizationWaits.map((item) => {
          const params = new URLSearchParams({ task: item.taskId });
          if (projectId !== undefined) params.set("project", String(projectId));
          const taskLink = `/tasks?${params}`;
          return <li className="queue-attention-auth" key={item.taskId}>
            <Link to={taskLink} onClick={(event) => {
              if (event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) onOpenTaskDetail();
            }}><span className="queue-attention-entry"><strong>{item.title ?? "等待授权的任务"}</strong>
              <small>{item.project.pathWithNamespace}</small></span>
              {item.waitingSince ? <time dateTime={item.waitingSince} title={formatTimestamp(item.waitingSince)}>{relativeTime(item.waitingSince)}</time> : null}
            </Link>
            <a href={`/api/auth/gitlab/start?returnTo=${encodeURIComponent(taskLink)}`}>重新授权</a>
          </li>;
        })}</ul>
      </section> : null}
      {attentionCount === 0 ? <p>没有可以处理的事项。</p> : null}
    </section>
  ) : undefined;
  return (
    <div className="queue-panel">
      <div className="panel-head queue-panel-head">
        <div className="queue-heading">
          <h2>任务队列</h2>
          <span className="cnt" title="已加载对象数与当前筛选的运行总数">
            {known ? groups.length : "—"} 个对象 · {totalCount ?? "—"} 次运行
          </span>
          <button aria-controls={attentionOpen ? attentionId : undefined} aria-expanded={attentionOpen} className="text-button queue-attention-toggle"
            onClick={() => setAttentionOpen((open) => !open)} ref={attentionToggle} type="button">待我处理 <strong>{attentionCount}</strong></button>
        </div>
        {projectScope ? <div className="segmented" role="group" aria-label="任务项目范围">
          <button aria-pressed={projectScope.starredOnly} className={projectScope.starredOnly ? "selected" : ""}
            onClick={() => projectScope.change(true)} type="button">星标项目</button>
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
        preface={drawer}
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
