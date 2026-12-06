import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import type { ProjectProfileView } from "@ci-agent/shared";
import { preferenceSourceLabel } from "@ci-agent/shared";
import { fetchEffectivePreference, type EffectivePreferenceView, type PreferenceSource } from "../../api.ts";
import { AGENT_LABEL } from "../../components/credentials/MyCredentialsSection.tsx";
import { ROLE_LABEL } from "./model.ts";

function sourceLabel(source: PreferenceSource): string {
  if (source.scopeKind === "default") return preferenceSourceLabel("deployment");
  return preferenceSourceLabel(source.scopeKind);
}

export function ProjectSummary({ profile }: { profile: ProjectProfileView }) {
  const { projectId, projectPath, role } = profile;
  const path = projectPath?.split("/");
  const name = path?.at(-1) ?? `项目 ${projectId}`;
  const groupPath = path?.slice(0, -1).join("/") || undefined;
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
  }, [canReadPreferences, groupPath, projectId]);

  const groupUnknown = preferences?.layeredPreferenceEffective &&
    (preferences.groupPathMissing || !groupPath);
  const resolvedAgent = preferences?.defaultAgent;
  const agent = !groupUnknown || resolvedAgent?.source.scopeKind === "project" ? resolvedAgent : undefined;
  const resolvedModel = agent?.value ? preferences?.perAgent[agent.value]?.model : undefined;
  const model = !groupUnknown || resolvedModel?.source.scopeKind === "project" ? resolvedModel : undefined;
  const settingsQuery = new URLSearchParams({ scope: `project:${projectId}` });
  if (projectPath) settingsQuery.set("label", projectPath);
  const unavailable = !canReadPreferences
    ? "Developer 可查看"
    : preferences === undefined ? "正在读取…" : "暂时无法读取";

  return (
    <header className="project-summary">
      <div>
        <div className="pp-crumb"><Link to="/profile">项目</Link> {groupPath ? <>› {groupPath}</> : null}</div>
        <h1>{name}</h1>
        {projectPath ? <div className="pp-note"><code>{projectPath}</code></div> : null}
      </div>
      <dl className="project-summary-details">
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
          <Link to={`/settings/project?${settingsQuery}`}>项目设置</Link>
        </div>
      ) : null}
    </header>
  );
}
