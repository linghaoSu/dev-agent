import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import type { ProjectProfileView } from "@ci-agent/shared";
import { fetchEffectivePreference, type EffectivePreferenceView } from "../../api.ts";
import { ProjectStarButton } from "../../components/ProjectStarButton.tsx";
import { parentGroupPath, sourceLabel } from "../../components/RunPreferenceSection.tsx";
import { AGENT_LABEL } from "../../components/credentials/MyCredentialsSection.tsx";
import { ROLE_LABEL } from "./model.ts";

export function ProjectSummary({ profile, preferenceRevision, reviewReadiness }: {
  profile: ProjectProfileView; preferenceRevision: number; reviewReadiness?: number;
}) {
  const { projectId, projectPath, role } = profile;
  const path = projectPath?.split("/");
  const name = path?.at(-1) ?? `项目 ${projectId}`;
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
  const unavailable = !canReadPreferences
    ? "Developer 可查看"
    : preferences === undefined ? "正在读取…" : "暂时无法读取";

  return (
    <header className="project-summary">
      <div>
        <div className="pp-crumb"><Link to="/projects">项目</Link> {groupPath ? <>› {groupPath}</> : null}</div>
        <div className="project-tree-row"><h1>{name}</h1><ProjectStarButton projectId={projectId} name={name} /></div>
        {projectPath ? <div className="pp-note"><code>{projectPath}</code></div> : null}
      </div>
      <dl className="project-summary-details">
        {reviewReadiness !== undefined && <div><dt>就绪</dt><dd>{reviewReadiness}/4 已确认</dd></div>}
        <div>
          <dt>我的权限</dt>
          <dd>{ROLE_LABEL[role]}</dd>
        </div>
        <div>
          <dt>默认 Agent</dt>
          <dd>{agent?.value ? AGENT_LABEL[agent.value] : groupUnknown ? "来源待确认" : preferences ? "未配置" : unavailable}</dd>
          {agent?.value ? <dd className="pp-note">{sourceLabel(agent.source)}</dd> : null}
        </div>
        {model?.value ? (
          <div>
            <dt>模型</dt>
            <dd>{model.value}</dd>
            <dd className="pp-note">{sourceLabel(model.source)}</dd>
          </div>
        ) : null}
      </dl>
      {canReadPreferences ? (
        <div className="pp-note project-summary-settings">
          {groupUnknown ? "群组偏好来源未确认。 " : null}
          {preferences?.layeredPreferenceEffective === false ? "此部署的项目与群组偏好未应用。 " : null}
          <Link to={`/profile/${projectId}/settings`}>项目设置</Link>
        </div>
      ) : null}
    </header>
  );
}
