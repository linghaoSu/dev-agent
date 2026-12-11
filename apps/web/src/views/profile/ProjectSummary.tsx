import { ChevronDown, FolderGit2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import type { ProjectProfileView } from "@ci-agent/shared";
import { fetchCredentialBindings, fetchEffectivePreference, type EffectivePreferenceView, type ProjectEffectiveSettings } from "../../api.ts";
import { ProjectStarButton } from "../../components/ProjectStarButton.tsx";
import { parentGroupPath, sourceLabel } from "../../components/RunPreferenceSection.tsx";
import { AGENT_LABEL } from "../../components/credentials/MyCredentialsSection.tsx";
import { ROLE_LABEL } from "./model.ts";
import { bindingTarget, credentialValue, settingSource } from "./project-effective-settings.ts";

export function ProjectSummary({ profile, readinessOpen, readinessCount, onOpenReadiness }: {
  profile: ProjectProfileView;
  readinessOpen: boolean;
  readinessCount?: number;
  onOpenReadiness: () => void;
}) {
  const { hasConnectionRecord, projectId, projectPath, role } = profile;
  const name = projectPath?.split("/").at(-1) ?? `项目 ${projectId}`;
  const roleName = role[0]!.toUpperCase() + role.slice(1);
  return (
    <header className="project-summary">
      <div className="project-summary-identity">
        <Link aria-label="返回项目" className="project-summary-icon" to="/projects"><FolderGit2 aria-hidden="true" size={19} /></Link>
        <div>
          <div className="project-tree-row"><h1>{name}</h1><ProjectStarButton projectId={projectId} name={name} /></div>
          {projectPath && <p className="pp-note project-summary-path" title={projectPath}>{projectPath}</p>}
        </div>
      </div>
      <dl className="project-summary-details">
        <div>
          <dt>接入状态</dt>
          <dd><Link to={`/profile/${projectId}/connection`}>{hasConnectionRecord ? "已记录接入" : "待核实"}</Link></dd>
        </div>
        <div>
          <dt>就绪</dt>
          <dd><button className="project-readiness-toggle" type="button" aria-expanded={readinessOpen}
            onClick={onOpenReadiness} aria-label={readinessCount === undefined ? "就绪清单" : `就绪清单，已确认 ${readinessCount} 项`}>
            {readinessCount === undefined ? "就绪清单" : <span className="project-summary-readiness-count">{readinessCount}/4</span>}
            <ChevronDown aria-hidden="true" size={14} /></button></dd>
        </div>
        <div><dt>我的权限</dt><dd title={ROLE_LABEL[role]}>{roleName}</dd></div>
      </dl>
    </header>
  );
}

export function ProjectEffectiveRuntime({ profile, preferenceRevision, effective }: {
  profile: ProjectProfileView;
  preferenceRevision: number;
  effective: ProjectEffectiveSettings | null | undefined;
}) {
  const { projectId, projectPath, role } = profile;
  const groupPath = parentGroupPath(projectPath);
  const [preferences, setPreferences] = useState<EffectivePreferenceView | null>();
  const [credentialLabel, setCredentialLabel] = useState<{ id: string; label: string }>();
  const pathMatches = Boolean(effective?.projectPath && (effective.projectPathSource === "gitlab" || effective.projectPath === projectPath));
  const credential = pathMatches ? effective?.settings.find(({ key }) => key === "credential.binding") : undefined;
  const route = credentialValue(credential);
  const bindingId = route?.status === "resolved" ? route.bindingId : undefined;
  useEffect(() => {
    const target = credential && bindingId && bindingTarget(String(projectId), credential.source);
    setCredentialLabel(undefined);
    if (!target) return;
    let current = true;
    void fetchCredentialBindings(target).then(({ bindings }) => {
      const selected = bindings.find(({ id }) => id === bindingId);
      if (current && selected) setCredentialLabel({ id: selected.id, label: selected.label });
    }, () => {});
    return () => { current = false; };
  }, [bindingId, credential, projectId]);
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
    <section className="pp-card project-overview-runtime">
      <div className="pp-card-head"><h2>当前生效的 Agent 与凭证</h2></div>
      <dl className="project-summary-details">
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
        <div>
          <dt>凭证</dt>
          <dd>{route?.status === "none" ? "没有可用凭证"
            : route?.status === "resolved" && bindingId && credentialLabel?.id === bindingId ? credentialLabel.label
              : route?.status === "resolved" ? "已找到绑定，名称暂无法确认" : "暂无法确认"}</dd>
          {route?.status === "resolved" && credential && <dd className="pp-note">来源 {settingSource(credential.source)}</dd>}
        </div>
      </dl>
      {canReadPreferences ? (
        <div className="pp-note project-summary-settings">
          {groupUnknown ? "群组偏好来源未确认。 " : null}
          {preferences?.layeredPreferenceEffective === false ? "此部署的项目与群组偏好未应用。 " : null}
          <Link to={`/profile/${projectId}/settings`}>项目设置</Link>
        </div>
      ) : null}
    </section>
  );
}
