import { EmptyPanel } from "../components/EmptyPanel.tsx";
import { approvalActor, approvalPlanTypeLabel, approvalTargetLabel } from "../task-status.ts";
import { getActorDisplayName, relativeTime } from "../components/shared.ts";
import { Search } from "lucide-react";
import { useState } from "react";
import type { ApprovalItem } from "../api.ts";
import type { ApprovalActorFilter, ApprovalGroupBy, ApprovalTypeFilter } from "../task-status.ts";

const actorFilters: Array<{ value: ApprovalActorFilter; label: string }> = [
  { value: "mine", label: "我触发的" },
  { value: "all", label: "全部人" },
];

const typeFilters: Array<{ value: ApprovalTypeFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "issue", label: "Issue 计划" },
  { value: "merge_request", label: "MR 修复计划" },
];

const groupOptions: Array<{ value: ApprovalGroupBy; label: string }> = [
  { value: "project", label: "按项目" },
  { value: "type", label: "按类型" },
];

/** The design shows the project's last path segment in the filter pills. */
function projectPillLabel(path: string): string {
  return path.split("/").pop() ?? path;
}

export function ApprovalsView({
  actorFilter,
  actorCounts,
  groupBy,
  groups,
  projectFilter,
  projects,
  typeFilter,
  onActorFilterChange,
  onArchive,
  onGroupByChange,
  onProjectFilterChange,
  onTypeFilterChange,
}: {
  actorFilter: ApprovalActorFilter;
  actorCounts: Record<ApprovalActorFilter, number>;
  groupBy: ApprovalGroupBy;
  groups: Array<{ key: string; items: ApprovalItem[] }>;
  projectFilter: string;
  projects: string[];
  typeFilter: ApprovalTypeFilter;
  onActorFilterChange: (actor: ApprovalActorFilter) => void;
  onArchive: (approval: ApprovalItem) => Promise<void>;
  onGroupByChange: (groupBy: ApprovalGroupBy) => void;
  onProjectFilterChange: (project: string) => void;
  onTypeFilterChange: (type: ApprovalTypeFilter) => void;
}) {
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const archive = async (approval: ApprovalItem) => {
    if (!window.confirm("归档不会审批或发送反馈，Plannotator 将不再恢复；以后仍可重新生成计划。确认归档？")) {
      return;
    }
    setArchivingId(approval.id);
    try {
      await onArchive(approval);
    } finally {
      setArchivingId(null);
    }
  };

  return (
    <div className="approvals-view">
      <div className="approvals-toolbar">
        <div className="segmented" role="group" aria-label="触发人筛选">
          {actorFilters.map((option) => (
            <button
              aria-pressed={actorFilter === option.value}
              className={actorFilter === option.value ? "selected" : undefined}
              key={option.value}
              onClick={() => onActorFilterChange(option.value)}
              type="button"
            >
              {option.label}
              <em className="approval-group-count">{actorCounts[option.value]}</em>
            </button>
          ))}
        </div>
        <div className="segmented" role="group" aria-label="类型筛选">
          {typeFilters.map((option) => (
            <button
              aria-pressed={typeFilter === option.value}
              className={typeFilter === option.value ? "selected" : undefined}
              key={option.value}
              onClick={() => onTypeFilterChange(option.value)}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </div>
        <div className="segmented segmented-wrap" role="group" aria-label="项目筛选">
          <button
            aria-pressed={projectFilter === "all"}
            className={projectFilter === "all" ? "selected" : undefined}
            onClick={() => onProjectFilterChange("all")}
            type="button"
          >
            全部项目
          </button>
          {projects.map((project) => (
            <button
              // The visible label is the trailing segment, so two projects
              // ending in the same name would be indistinguishable — the
              // accessible name carries the full path.
              aria-label={project}
              aria-pressed={projectFilter === project}
              className={projectFilter === project ? "selected" : undefined}
              key={project}
              onClick={() => onProjectFilterChange(project)}
              title={project}
              type="button"
            >
              {projectPillLabel(project)}
            </button>
          ))}
        </div>
        <div className="segmented approvals-group-toggle" role="group" aria-label="分组方式">
          {groupOptions.map((option) => (
            <button
              aria-pressed={groupBy === option.value}
              className={groupBy === option.value ? "selected" : undefined}
              key={option.value}
              onClick={() => onGroupByChange(option.value)}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div className="approval-groups">
        {groups.map((group) => (
          <section className="approval-group" key={group.key}>
            <p className="sec-title">
              {group.key}
              <em className="approval-group-count">{group.items.length}</em>
            </p>
            <div className="approval-grid">
              {group.items.map((approval) => (
                <ApprovalCard
                  approval={approval}
                  archiving={archivingId === approval.id}
                  archiveDisabled={archivingId !== null}
                  key={approval.id}
                  onArchive={() => void archive(approval)}
                />
              ))}
            </div>
          </section>
        ))}
        {groups.length === 0 ? (
          <EmptyPanel
            hint={actorFilter === "mine" && actorCounts.all > 0 ? "切换到「全部人」查看其他人触发的待审批" : "调整类型或项目筛选"}
            icon={<Search size={24} />}
            label={actorFilter === "mine" && actorCounts.all > 0 ? "没有你触发的待审批" : "当前筛选无匹配审批"}
          />
        ) : null}
      </div>
    </div>
  );
}

function ApprovalCard({
  approval,
  archiving,
  archiveDisabled,
  onArchive,
}: {
  approval: ApprovalItem;
  archiving: boolean;
  archiveDisabled: boolean;
  onArchive: () => void;
}) {
  const actor = approvalActor(approval);
  return (
    <article className="approval-card">
      <div className="approval-card-top">
        <div className="approval-card-title">
          <span className="approval-ref">{approvalTargetLabel(approval)}</span>
          <strong title={approval.target.title}>
            {approval.target.title ?? approval.planHash.slice(0, 12)}
          </strong>
        </div>
        <span className="approval-type">{approvalPlanTypeLabel(approval.type)}</span>
        <span className="status-chip pending">待审批</span>
      </div>
      <div className="approval-meta">
        <span>{approval.project.pathWithNamespace}</span>
        {approval.target.kind === "merge_request" ? (
          <>
            <span className="sep">·</span>
            <span className="approval-branch">
              <span title={approval.target.sourceBranch}>{approval.target.sourceBranch}</span>
              <span className="arrow">→</span>
              <span title={approval.target.targetBranch}>{approval.target.targetBranch}</span>
            </span>
          </>
        ) : null}
        <span className="sep">·</span>
        <span>
          {actor ? getActorDisplayName(actor) : "自动触发"} · {relativeTime(approval.createdAt)}提交
        </span>
      </div>
      <div className="approval-actions">
        {approval.links.plannotatorUrl ? (
          <a className="text-button" href={approval.links.plannotatorUrl} target="_blank" rel="noreferrer">
            Plannotator 审阅
          </a>
        ) : (
          <span className="status-badge">Plannotator 生成中</span>
        )}
        <a className="text-button" href={approval.links.planArchiveUrl} target="_blank" rel="noreferrer">
          计划归档
        </a>
        {approval.links.gitlabTargetUrl ? (
          <a className="text-button" href={approval.links.gitlabTargetUrl} target="_blank" rel="noreferrer">
            GitLab 目标
          </a>
        ) : null}
        <span className="approval-actions-spacer" />
        <button
          className="danger-button"
          disabled={archiveDisabled}
          onClick={onArchive}
          type="button"
        >
          {archiving ? "归档中" : "归档并关闭"}
        </button>
      </div>
    </article>
  );
}
