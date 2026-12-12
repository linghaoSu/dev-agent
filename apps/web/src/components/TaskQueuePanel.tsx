import { ArrowRight, ChevronUp, Crosshair, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import type { ProfileAttentionView } from "@ci-agent/shared";
import { fetchProfileAttention, fetchSkillBindingAttention, fetchSkillPackages, type ApprovalItem, type GitLabAuthorizationWait, type SkillBindingAttention, type SkillPackage } from "../api.ts";
import { packageState, settingsLink } from "../views/skills/model.ts";
import { TaskTable, type TaskTableState } from "./TaskTable.tsx";
import { formatTimestamp, relativeTime } from "./shared.ts";
import { taskGroupTargetLabel, type TaskGroup, type TaskGroupChildRow } from "../task-groups.ts";
import type { Filter } from "../task-status.ts";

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

function AttentionGroup({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (!count) return null;
  return (
    <div className="queue-attention-group">
      <h3>{title} <span>{count}</span></h3>
      <ul>{children}</ul>
    </div>
  );
}

function AttentionAction({ children }: { children: ReactNode }) {
  return <span className="queue-attention-action">{children}<ArrowRight aria-hidden="true" size={13} /></span>;
}

function AttentionEntry({ title, source }: { title: string; source: string }) {
  const pathParts = source.split("/");
  const sourceLabel = pathParts.length > 2 && !source.includes(" · ") ? `…/${pathParts.slice(-2).join("/")}` : source;
  return <span className="queue-attention-entry"><strong>{title}</strong>{" "}<small title={source}>{sourceLabel}</small></span>;
}

function attentionTime(iso: string, showToday = false): string {
  if (showToday && new Date(iso).toDateString() === new Date().toDateString()) return "今天";
  const relative = relativeTime(iso);
  if (relative !== "1 天前") return relative;
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return new Date(iso).toDateString() === yesterday.toDateString() ? "昨天" : relative;
}

export function TaskQueuePanel({
  attention,
  authorizationWaits,
  skillAttentionOwner,
  expanded,
  filter,
  groups,
  hasMore,
  loadingMore,
  loadMoreFailed,
  locatedNotice,
  projectId,
  projectScope,
  projectId,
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
  skillAttentionOwner?: string;
  expanded: ReadonlySet<string>;
  filter: Filter;
  groups: TaskGroup[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreFailed: boolean;
  locatedNotice?: TaskGroup;
  projectId?: number;
  projectScope?: QueueProjectScope;
  projectId?: number;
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
  const [profileAttention, setProfileAttention] = useState<{
    projectId: number | undefined; data?: ProfileAttentionView; error?: string;
  }>();
  const [skillAttention, setSkillAttention] = useState<{ actor: string; failed?: SkillPackage[]; error?: string }>();
  const [pinAttention, setPinAttention] = useState<{
    actor: string; projectId?: number; items?: SkillBindingAttention[]; truncated?: boolean; error?: string;
  }>();
  const attentionId = useId();
  const attentionToggle = useRef<HTMLButtonElement>(null);
  const known = state === "ready" || groups.length > 0;
  useEffect(() => {
    if (!attentionOpen) return;
    let current = true;
    void fetchProfileAttention(projectId).then(
      (data) => { if (current) setProfileAttention({ projectId, data }); },
      (error: unknown) => {
        if (current) setProfileAttention({ projectId, error: error instanceof Error ? error.message : "无法读取项目待处理事项" });
      },
    );
    return () => { current = false; };
  }, [attentionOpen, projectId]);
  useEffect(() => {
    if (!attentionOpen || !skillAttentionOwner || projectId !== undefined) return;
    let current = true;
    void fetchSkillPackages().then(
      (items) => {
        if (current) setSkillAttention({
          actor: skillAttentionOwner,
          failed: items.filter((item) => item.canManage && packageState(item).tone === "sync_failed"),
        });
      },
      (error: unknown) => {
        if (current) setSkillAttention({
          actor: skillAttentionOwner, error: error instanceof Error ? error.message : "无法读取技能包待处理事项",
        });
      },
    );
    return () => { current = false; };
  }, [attentionOpen, skillAttentionOwner, projectId]);
  useEffect(() => {
    if (!attentionOpen || !skillAttentionOwner) return;
    let current = true;
    void fetchSkillBindingAttention(projectId).then(
      (data) => { if (current) setPinAttention({ actor: skillAttentionOwner, projectId, ...data }); },
      (error: unknown) => {
        if (current) setPinAttention({
          actor: skillAttentionOwner, projectId, error: error instanceof Error ? error.message : "无法读取技能版本待处理事项",
        });
      },
    );
    return () => { current = false; };
  }, [attentionOpen, projectId, skillAttentionOwner]);
  const skills = projectId === undefined && skillAttention?.actor === skillAttentionOwner ? skillAttention : undefined;
  const pins = pinAttention?.actor === skillAttentionOwner && pinAttention?.projectId === projectId ? pinAttention : undefined;
  const outdatedSlots = pins?.items?.filter((item) => showAllAttention || item.mine) ?? [];
  const failedPackages = skills?.failed?.filter((item) =>
    showAllAttention || (item.scope === "personal" && item.owner.toLowerCase() === skillAttentionOwner?.toLowerCase())) ?? [];
  const plans = showAllAttention ? attention : attention.filter((item) => item.needsYourReview);
  const profile = profileAttention?.projectId === projectId ? profileAttention : undefined;
  const candidates = profile?.data?.candidates.filter((item) => showAllAttention || item.mine) ?? [];
  const candidatesByProject = new Map<number, ProfileAttentionView["candidates"]>();
  for (const candidate of candidates) {
    const items = candidatesByProject.get(candidate.project.id) ?? [];
    items.push(candidate);
    candidatesByProject.set(candidate.project.id, items);
  }
  const drafts = profile?.data?.drafts.filter((item) => showAllAttention || item.mine) ?? [];
  const attentionCount = plans.length + authorizationWaits.length + candidates.length + drafts.length + failedPackages.length + outdatedSlots.length;
  const completeCount = Boolean(profile?.data && !profile.data.truncated && (!skillAttentionOwner
    || (pins?.items && !pins.truncated && (projectId !== undefined || skills?.failed))));
  const countLabel = completeCount ? String(attentionCount) : attentionCount ? `${attentionCount}+` : "—";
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
      <button className="queue-attention-close" onClick={closeAttention} type="button" aria-label="收起待我处理">
        <strong>待我处理</strong><span>{countLabel}</span><ChevronUp aria-hidden="true" size={13} />收起
      </button>
      <div className="queue-attention-header">
        <p>选择事项，前往对应页面处理。</p>
        <div className="segmented" role="group" aria-label="待处理事项范围">
          <button aria-pressed={!showAllAttention} className={!showAllAttention ? "selected" : ""}
            onClick={() => setShowAllAttention(false)} type="button">与我有关</button>
          <button aria-pressed={showAllAttention} className={showAllAttention ? "selected" : ""}
            onClick={() => setShowAllAttention(true)} type="button">全部人</button>
        </div>
      </div>
      <AttentionGroup title="计划审批" count={plans.length}>{plans.map((item) => (
        <li key={item.id}>
          <a href={item.links.plannotatorUrl ?? item.links.planArchiveUrl}>
            <AttentionEntry title={`${item.target.kind === "issue" ? "Issue #" : "MR !"}${item.target.iid}${item.target.title ? ` ${item.target.title}` : ""}`}
              source={item.project.pathWithNamespace} />
            {item.createdAt ? <time dateTime={item.createdAt}>{attentionTime(item.createdAt)}</time> : null}
            <AttentionAction>{item.links.plannotatorUrl ? "去 Plannotator 审阅" : "查看实施计划"}</AttentionAction>
          </a>
        </li>
      ))}</AttentionGroup>
      <AttentionGroup title="画像规则候选" count={candidates.length}>{Array.from(candidatesByProject.values(), (items) => {
        const { project, seq, title, updatedAt } = items[0]!;
        const grouped = items.length > 1;
        return (
          <li key={project.id}>
            <Link to={`/profile/${project.id}/${grouped ? "queue" : `rules/${seq}`}`}>
              <AttentionEntry title={grouped ? `「${title}」等 ${items.length} 条` : `P-${seq} · ${title}`} source={project.path} />
              <time dateTime={updatedAt} title="最近更新">{attentionTime(updatedAt, true)}</time>
              <AttentionAction>去确认</AttentionAction>
            </Link>
          </li>
        );
      })}</AttentionGroup>
      <AttentionGroup title="变更须知草稿" count={drafts.length}>{drafts.map(({ project, id, packageName, version, updatedAt }) => (
        <li key={id}>
          <Link to={`/profile/${project.id}/notices#notice-${encodeURIComponent(id)}`}>
            <AttentionEntry title={`${packageName}${version ? ` ${version}` : ""} 的变更须知`} source={project.path} />
            <time dateTime={updatedAt} title="最近更新">{attentionTime(updatedAt, true)}</time>
            <AttentionAction>去确认发布</AttentionAction>
          </Link>
        </li>
      ))}</AttentionGroup>
      <AttentionGroup title="技能包需要处理" count={failedPackages.length + outdatedSlots.length}>
        {failedPackages.map((item) => (
          <li key={item.name}>
            <Link to={`/skills/${encodeURIComponent(item.name)}`}>
              <AttentionEntry title={item.name} source="同步失败" /><AttentionAction>查看同步</AttentionAction>
            </Link>
          </li>
        ))}
        {outdatedSlots.map((item) => (
          <li key={`${item.scope.kind}:${"ref" in item.scope ? item.scope.ref : ""}:${item.slot}:${item.skill}`}>
            <Link to={settingsLink(item.scope, { label: item.label, slot: item.slot })}>
              <AttentionEntry title={`${item.skill.split(":")[0]} 有新版本`}
                source={`${item.skill} · ${item.label} · 可升级至 ${item.version.slice(0, 12)}`} />
              <AttentionAction>去升级</AttentionAction>
            </Link>
          </li>
        ))}
      </AttentionGroup>
      <AttentionGroup title="认证阻塞的任务" count={authorizationWaits.length}>{authorizationWaits.map((item) => {
        const params = new URLSearchParams({ task: item.taskId });
        if (projectId !== undefined) params.set("project", String(projectId));
        const taskLink = `/tasks?${params}`;
        return <li className="queue-attention-auth" key={item.taskId}>
          <Link to={taskLink} onClick={(event) => {
            if (event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) onOpenTaskDetail();
          }}><AttentionEntry title={item.title ?? "等待授权的任务"} source={item.project.pathWithNamespace} />
            {item.waitingSince ? <time dateTime={item.waitingSince} title={formatTimestamp(item.waitingSince)}>{attentionTime(item.waitingSince)}</time> : null}
          </Link>
          <a href={`/api/auth/gitlab/start?returnTo=${encodeURIComponent(taskLink)}`}><AttentionAction>重新授权</AttentionAction></a>
        </li>;
      })}</AttentionGroup>
      {profile?.error ? <p role="status">{profile.error}</p> : null}
      {profile?.data?.truncated ? <p>仅显示本次检查到的项目。可从单个项目查看其待处理事项。</p> : null}
      {!profile ? <p role="status">正在读取项目待处理事项…</p> : null}
      {skills?.error ? <p role="status">{skills.error}</p> : null}
      {pins?.error ? <p role="status">{pins.error}</p> : null}
      {pins?.truncated ? <p>绑定范围较多，仅显示本次检查到的技能绑定。</p> : null}
      {skillAttentionOwner && (!pins || (projectId === undefined && !skills))
        ? <p role="status">正在读取技能包待处理事项…</p> : null}
      {!attentionCount && completeCount ? <p>没有可以处理的事项。</p> : null}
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
            onClick={() => setAttentionOpen((open) => !open)} ref={attentionToggle} type="button">
            待我处理 <strong title={completeCount ? undefined : "还有事项待检查"}>{countLabel}</strong>
          </button>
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
