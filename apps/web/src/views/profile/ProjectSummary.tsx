import { ChevronDown, FolderGit2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import type { ProjectProfileView } from "@ci-agent/shared";
import { fetchEffectivePreference, type EffectivePreferenceView } from "../../api.ts";
import { ProjectStarButton } from "../../components/ProjectStarButton.tsx";
import { parentGroupPath, sourceLabel } from "../../components/RunPreferenceSection.tsx";
import { AGENT_LABEL } from "../../components/credentials/MyCredentialsSection.tsx";
import { ROLE_LABEL } from "./model.ts";
import type { ProjectReadinessProgress } from "./ProjectReviewReadiness.tsx";

export function ProjectSummary({ profile, readiness, onToggleReadiness }: {
  profile: ProjectProfileView; readiness?: ProjectReadinessProgress; onToggleReadiness?: () => void;
}) {
  const { projectId, projectPath, role } = profile;
  const name = projectPath?.split("/").at(-1) ?? `项目 ${projectId}`;
  const groupPath = parentGroupPath(projectPath);
  return (
    <header className="project-summary">
      <div className="pp-crumb"><Link to="/projects">项目</Link>{groupPath && <span title={groupPath}>› {groupPath}</span>}</div>
      <div className="project-summary-identity">
        <FolderGit2 aria-hidden="true" size={19} />
        <div>
          <div className="project-tree-row"><h1>{name}</h1><ProjectStarButton projectId={projectId} name={name} /></div>
          {projectPath && <code className="pp-note" title={projectPath}>{projectPath}</code>}
        </div>
      </div>
      <dl className="project-summary-details">
        <div><dt>接入状态</dt><dd><Link to={`/profile/${projectId}/connection`} className={readiness?.connected ? "project-connected" : undefined}>
          {readiness?.connected ? "已接入" : readiness?.connected === false ? "待检查" : "查看接入"}
        </Link></dd></div>
        {readiness && onToggleReadiness && <div><dt>就绪</dt><dd>
          <button type="button" className="text-button project-readiness-control" aria-controls="project-readiness-detail"
            aria-expanded={readiness.open} onClick={onToggleReadiness}>
            {readiness.confirmed}/4 {readiness.confirmed === 4 ? "就绪" : "待处理"}
            <ChevronDown aria-hidden="true" size={12} />
          </button>
        </dd></div>}
        <div><dt>我的权限</dt><dd>{ROLE_LABEL[role].split(" · ")[0]}</dd></div>
      </dl>
    </header>
  );
}

export function ProjectRunSummary({ profile, preferenceRevision, readiness }: {
  profile: ProjectProfileView; preferenceRevision: number; readiness?: ProjectReadinessProgress;
}) {
  const { projectId, projectPath, role } = profile;
  const groupPath = parentGroupPath(projectPath);
  const [preferences, setPreferences] = useState<EffectivePreferenceView | null>();
  const canReadPreferences = role !== "reporter";
  useEffect(() => {
    if (!canReadPreferences) return;
    let live = true;
    setPreferences(undefined);
    fetchEffectivePreference({ projectId: String(projectId), groupPath }).then(
      (value) => { if (live) setPreferences(value); },
      () => { if (live) setPreferences(null); },
    );
    return () => { live = false; };
  }, [canReadPreferences, groupPath, preferenceRevision, projectId]);

  const groupUnknown = preferences?.layeredPreferenceEffective &&
    (preferences.groupPathMissing || !groupPath);
  const resolvedAgent = preferences?.defaultAgent;
  const agent = !groupUnknown || resolvedAgent?.source.scopeKind === "project" ? resolvedAgent : undefined;
  const resolvedModel = agent?.value ? preferences?.perAgent[agent.value]?.model : undefined;
  const model = !groupUnknown || resolvedModel?.source.scopeKind === "project" ? resolvedModel : undefined;
  const unavailable = !canReadPreferences ? "Developer 可查看" : preferences === undefined ? "正在读取…" : "暂时无法读取";
  return (
    <section className="pp-card project-run-summary">
      <div className="pp-card-head"><h2>当前生效的 Agent 与凭证</h2></div>
      <dl className="project-summary-details">
        <div><dt>默认 Agent</dt><dd>{agent?.value ? AGENT_LABEL[agent.value] : groupUnknown ? "来源待确认" : preferences ? "未配置" : unavailable}</dd>
          {agent?.value && <dd className="pp-note">{sourceLabel(agent.source)}</dd>}</div>
        {model?.value && <div><dt>模型</dt><dd>{model.value}</dd><dd className="pp-note">{sourceLabel(model.source)}</dd></div>}
        <div><dt>凭证</dt><dd>{readiness?.credential.label ?? "暂无法确认"}</dd>
          {readiness?.credential.source && <dd className="pp-note">来源 {readiness.credential.source}</dd>}
          {readiness && readiness.credential.label !== readiness.credential.status && <dd className="pp-note">{readiness.credential.status}</dd>}
        </div>
      </dl>
      {canReadPreferences && <div className="pp-note">
        {preferences?.layeredPreferenceEffective === false && "此部署的项目与群组偏好未应用。 "}
        <Link to={`/profile/${projectId}/settings`}>项目设置</Link>
      </div>}
    </section>
  );
}
