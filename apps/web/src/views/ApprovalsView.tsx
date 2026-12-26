import { useTaskMessages } from "../components/task-i18n.ts";
import { EmptyPanel } from "../components/EmptyPanel.tsx";
import { approvalActor, approvalPlanTypeLabel, approvalTargetLabel } from "../task-status.ts";
import { getActorDisplayName, relativeTime } from "../components/shared.ts";
import { Search } from "lucide-react";
import { useState } from "react";
import type { ApprovalItem } from "../api.ts";
import type { ApprovalActorFilter, ApprovalGroupBy, ApprovalTypeFilter } from "../task-status.ts";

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
  const { locale, text } = useTaskMessages();
  const actorFilters = [
    { value: "mine", label: text.mine },
    { value: "all", label: text.everyone },
  ] as const;
  const typeFilters = [
    { value: "all", label: text.all },
    { value: "issue", label: approvalPlanTypeLabel("issue", locale) },
    { value: "merge_request", label: approvalPlanTypeLabel("merge_request", locale) },
  ] as const;
  const groupOptions = [
    { value: "project", label: text.byProject },
    { value: "type", label: text.byType },
  ] as const;
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const archive = async (approval: ApprovalItem) => {
    if (!window.confirm(text.confirmArchive)) {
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
    <div className="approvals-view" lang={locale}>
      <div className="approvals-toolbar">
        <div className="segmented" role="group" aria-label={text.actorFilter}>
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
        <div className="segmented" role="group" aria-label={text.typeFilter}>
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
        <div className="segmented segmented-wrap" role="group" aria-label={text.projectFilter}>
          <button
            aria-pressed={projectFilter === "all"}
            className={projectFilter === "all" ? "selected" : undefined}
            onClick={() => onProjectFilterChange("all")}
            type="button"
          >
            {text.allProjects}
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
        <div className="segmented approvals-group-toggle" role="group" aria-label={text.groupBy}>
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
            hint={actorFilter === "mine" && actorCounts.all > 0 ? text.showOthers : text.adjustFilters}
            icon={<Search size={24} />}
            label={actorFilter === "mine" && actorCounts.all > 0 ? text.noOwn : text.noMatches}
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
  const { locale, text } = useTaskMessages();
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
        <span className="approval-type">{approvalPlanTypeLabel(approval.type, locale)}</span>
        <span className="status-chip pending">{text.pending}</span>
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
          {actor ? getActorDisplayName(actor) : text.automatic} · {text.submitted(relativeTime(approval.createdAt, Date.now(), locale))}
        </span>
      </div>
      <div className="approval-actions">
        {approval.links.plannotatorUrl ? (
          <a className="text-button" href={approval.links.plannotatorUrl} target="_blank" rel="noreferrer">
            {text.reviewPlan}
          </a>
        ) : (
          <span className="status-badge">{text.generating}</span>
        )}
        <a className="text-button" href={approval.links.planArchiveUrl} target="_blank" rel="noreferrer">
          {text.planArchive}
        </a>
        {approval.links.gitlabTargetUrl ? (
          <a className="text-button" href={approval.links.gitlabTargetUrl} target="_blank" rel="noreferrer">
            {text.target}
          </a>
        ) : null}
        <span className="approval-actions-spacer" />
        <button
          className="danger-button"
          disabled={archiveDisabled}
          onClick={onArchive}
          type="button"
        >
          {archiving ? text.archiving : text.archive}
        </button>
      </div>
    </article>
  );
}
