import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import type { ProjectProfileView } from "@ci-agent/shared";
import { fetchEffectivePreference, type EffectivePreferenceView, type ProjectConnectPreviewItem } from "../../api.ts";
import { ProjectConnectionBadge } from "../../components/ProjectConnectSection.tsx";
import { ProjectStarButton } from "../../components/ProjectStarButton.tsx";
import { parentGroupPath, sourceLabel } from "../../components/RunPreferenceSection.tsx";
import { AGENT_LABEL } from "../../components/credentials/MyCredentialsSection.tsx";
import { GroupBreadcrumbs } from "../settings/GroupSettingsPage.tsx";
import { ROLE_LABEL } from "./model.ts";

export function ProjectSummary({ profile, preferenceRevision, connection, checklistOpen }: {
  profile: ProjectProfileView;
  preferenceRevision: number;
  connection: ProjectConnectPreviewItem | null | undefined;
  checklistOpen: boolean;
}) {
  const { projectId, role } = profile;
  const projectPath = connection?.pathWithNamespace || profile.projectPath;
  const path = projectPath?.split("/");
  const name = path?.at(-1) ?? `项目 ${projectId}`;
  const groupPath = parentGroupPath(projectPath);
  const [preferences, setPreferences] = useState<EffectivePreferenceView | null>();
  const canReadPreferences = role !== "reporter";

  useEffect(() => {
    if (!canReadPreferences) return;
    let live = true;
    setPreferences(undefined);
    fetchEffectivePreference({ projectId: String(projectId) }).then(
      (value) => { if (live) setPreferences(value); },
      () => { if (live) setPreferences(null); },
    );
    return () => { live = false; };
  }, [canReadPreferences, preferenceRevision, projectId, profile.projectPath]);

  const groupUnknown = preferences?.layeredPreferenceEffective &&
    preferences.groupPathMissing;
  // The profile path is the last task's snapshot. It can predate a project transfer.
  const chain = canReadPreferences ? preferences?.chain : undefined;
  const verifiedGroup = connection?.pathWithNamespace ? groupPath :
    !groupUnknown && chain?.[0]?.scopeKind === "project" && chain[0].scopeRef === String(projectId)
      ? chain.find(layer => layer.scopeKind === "group")?.scopeRef : null;
  const resolvedAgent = preferences?.defaultAgent;
  const agent = !groupUnknown || resolvedAgent?.source.scopeKind === "project" ? resolvedAgent : undefined;
  const resolvedModel = agent?.value ? preferences?.perAgent[agent.value]?.model : undefined;
  const model = !groupUnknown || resolvedModel?.source.scopeKind === "project" ? resolvedModel : undefined;
  const unavailable = !canReadPreferences
    ? "Developer 可查看"
    : preferences === undefined ? "正在读取…" : "暂时无法读取";

  return (
    <header className="project-summary">
      <div className="project-summary-identity">
        <div className="project-tree-row">
          {verifiedGroup ? <GroupBreadcrumbs path={verifiedGroup} fromProject /> : <Link to="/projects">项目</Link>}
          <h1>{name}</h1><ProjectStarButton projectId={projectId} name={name} />
        </div>
        {projectPath ? <div className="pp-note">
          {verifiedGroup && verifiedGroup !== groupPath ? "最近任务路径 · " : null}<code>{projectPath}</code>
        </div> : null}
      </div>
      <div className="project-summary-info">
        <dl className="project-summary-facts">
          <div><dt>接入状态</dt><dd>
            {connection?.code === "insufficient_permission" || (!connection && role !== "maintainer")
              ? "Maintainer 可检测"
              : <Link to={`/profile/${projectId}/connection`}>
                {connection ? <ProjectConnectionBadge status={connection.status} /> :
                  connection === null ? "检测失败" : "未检测"}
              </Link>}
          </dd></div>
          <div><dt>首评审就绪</dt><dd>
            {canReadPreferences ? <Link to={`/profile/${projectId}${checklistOpen ? "" : "#first-review"}`}>
              {checklistOpen ? "收起清单" : "查看清单"}
            </Link> : "Developer 可查看"}
          </dd></div>
          <div><dt>我的权限</dt><dd>{ROLE_LABEL[role]}</dd></div>
        </dl>
        {canReadPreferences ? (
          <details key={projectId}>
            <summary>默认 Agent · {agent?.value ? AGENT_LABEL[agent.value] ?? agent.value : groupUnknown ? "来源待确认" : preferences ? "未配置" : unavailable}</summary>
            {agent?.value ? <div className="pp-note">Agent 来源 · {sourceLabel(agent.source)}</div> : null}
            {model?.value ? (
              <div>模型 · {model.value} <span className="pp-note">（{sourceLabel(model.source)}）</span></div>
            ) : null}
          </details>
        ) : <span>默认 Agent · {unavailable}</span>}
        <div className="pp-note project-summary-links">
          <Link to={`/tasks?project=${projectId}`}>查看项目任务</Link>
          {canReadPreferences ? <Link to={`/profile/${projectId}/settings`}>项目设置</Link> : null}
        </div>
      </div>
      {canReadPreferences && (groupUnknown || preferences?.layeredPreferenceEffective === false) ? (
        <div className="pp-note project-summary-notice">
          {groupUnknown ? "群组偏好来源未确认。 " : null}
          {preferences?.layeredPreferenceEffective === false ? "此部署的项目与群组偏好未应用。 " : null}
        </div>
      ) : null}
    </header>
  );
}
