import { Crosshair, Star, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";

import type { ApprovalItem } from "../api.ts";
import { useTaskMessages } from "./task-i18n.ts";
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
  attentionNotice,
  onOpenAttention,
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
  onRetry,
  onSelectTask,
}: {
  attention: ApprovalItem[];
  attentionNotice?: ReactNode;
  onOpenAttention: () => void;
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
  onRetry: () => void;
  onSelectTask: (taskId: string, recording?: boolean) => void;
}) {
  const { locale, text } = useTaskMessages();
  const [attentionOpen, setAttentionOpen] = useState(false);
  const attentionId = useId();
  const known = state === "ready" || groups.length > 0;
  const [searchParams, setSearchParams] = useSearchParams();
  const allProjects = new URLSearchParams(searchParams);
  allProjects.delete("project");
  allProjects.set("scope", "all");
  const allButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (restoreFocus.current) allButton.current?.focus({ preventScroll: true });
    restoreFocus.current = false;
  }, [projectId, filter]);
  const projectPath = projectId === undefined ? undefined
    : groups.find((group) => group.project.id === projectId)?.project.pathWithNamespace || `项目 #${projectId}`;
  const clearProject = () => {
    restoreFocus.current = true;
    setSearchParams(allProjects);
  };
  return (
    <div className="queue-panel">
      <div className="panel-head queue-panel-head">
        <div className="queue-heading">
          <h2>任务队列</h2>
          <span className="cnt" title="已加载对象数与当前筛选的运行总数">
            {known ? groups.length : "—"} 个对象 · {totalCount ?? "—"} 次运行
          </span>
          <button lang={locale} aria-controls={attentionId} aria-expanded={attentionOpen} className="text-button queue-attention-toggle"
            onClick={() => {
              if (!attentionOpen) onOpenAttention();
              setAttentionOpen(!attentionOpen);
            }} type="button">{text.attention} <strong>{attentionNotice ? "—" : attention.length}</strong></button>
        </div>
        {projectPath ? <div className="queue-project" role="group" aria-label="任务项目范围">
          <span title={projectPath}>{projectPath.split("/").at(-1)}</span>
          <Link to={{ pathname: "/tasks", search: allProjects.toString() }} onClick={event => {
            restoreFocus.current = event.button === 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
          }}>查看全部项目</Link>
        </div> : projectScope ? <div className="segmented queue-scope" role="group" aria-label="任务项目范围">
          <button aria-pressed={projectScope.starredOnly} className={projectScope.starredOnly ? "selected" : ""}
            onClick={() => projectScope.change(true)} type="button"><Star aria-hidden="true" size={13} />星标项目</button>
          <button ref={allButton} aria-pressed={!projectScope.starredOnly} className={!projectScope.starredOnly ? "selected" : ""}
            onClick={() => { if (projectScope.starredOnly) projectScope.change(false); }} type="button">全部项目</button>
        </div> : null}
        <div className="segmented queue-filters" role="group" aria-label="任务状态筛选">
          {FILTER_ORDER.map((item) => (
            <button aria-pressed={filter === item} className={filter === item ? "selected" : ""}
              key={item} onClick={() => onFilterChange(item)} type="button">
              {FILTER_LABELS[item]}
            </button>
          ))}
        </div>
      </div>

      <section lang={locale} aria-label={text.attention} className="queue-attention" hidden={!attentionOpen} id={attentionId}>
        {attentionNotice ?? (attention.length ? <>
          <h3>{text.plans}</h3>
          <ul>{attention.map((item) => (
            <li key={item.id}>
              <a href={item.links.plannotatorUrl ?? item.links.planArchiveUrl}>
                <strong>{approvalPlanTypeLabel(item.type, locale)} {approvalTargetLabel(item)}{item.target.title ? ` · ${item.target.title}` : ""}</strong>
                <span>{item.project.pathWithNamespace}</span>
              </a>
            </li>
          ))}</ul>
        </> : <p>{text.noPlans}</p>)}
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
        resetFilters={filter !== "all" && (projectPath || projectScope?.starredOnly) ?
          <button type="button" className="text-button" onClick={() => {
            const next = new URLSearchParams(allProjects);
            next.delete("filter");
            restoreFocus.current = true;
            setSearchParams(next);
          }}>{locale === "en" ? "Clear all filters" : "清除全部筛选"}</button> : null}
        showAllProjects={projectPath ? { from: "project", onClick: clearProject }
          : projectScope?.starredOnly ? { from: "starred", onClick: () => projectScope.change(false) } : undefined}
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
