import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";

import type { ProjectProfileView } from "@ci-agent/shared";
import { fetchAuthSources, type AuthSourcesOverview, fetchProjectConnectStatus, fetchTokenUsageDashboard, ProjectConnectApiError, type ProjectConnectPreviewItem, type TokenUsageDashboard } from "../../api.ts";
import { PROJECT_CONNECT_MISSING_LABELS, ProjectConnectionBadge, ProjectConnectPicker } from "../../components/ProjectConnectSection.tsx";
import { ReviewViewIgnoreRulesSection } from "../../components/ReviewViewIgnoreRulesSection.tsx";
import { SkillBindingSection, skillBindingFocus } from "../../components/SkillBindingSection.tsx";
import { ScopeSections } from "../../components/ScopeSections.tsx";
import { ProjectReviewRows } from "../../components/ProjectReviewRows.tsx";
import { ProjectTestEgressOrigins } from "../../components/ProjectTestEgressOrigins.tsx";
import { ProjectEnvironmentVariables } from "../../components/ProjectEnvironmentVariables.tsx";
import { ProjectToolEnvironments } from "../../components/ProjectToolEnvironments.tsx";
import { ProjectPromptSettingSection } from "../../components/ProjectPromptSettingSection.tsx";
import { ProjectCredentialRows } from "../../components/CredentialBindingsSection.tsx";
import { RunPreferenceSection } from "../../components/RunPreferenceSection.tsx";
import { ProjectUsageOverview, TokenUsageRangeView } from "../TokenUsageDashboardView.tsx";

import { ProjectReviewReadiness } from "./ProjectReviewReadiness.tsx";
import { ProjectExecutionChecks } from "./ProjectExecutionChecks.tsx";
import { useTaskMessages } from "../../components/task-i18n.ts";

export interface ProjectSettingsProps {
  gitlabUserId?: number;
  skillRegistryEnabled?: boolean;
  runnersRefreshToken?: number;
  onUnauthorized?: (error: unknown) => void;
}

export function ProjectRunnerSettings({ profile, children, onSaved, gitlabUserId, skillRegistryEnabled,
  runnersRefreshToken = 0, onUnauthorized }: ProjectSettingsProps & {
  profile: ProjectProfileView; children: ReactNode; onSaved: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [overview, setOverview] = useState<AuthSourcesOverview>();
  const [searchParams] = useSearchParams();
  const { hash, key } = useLocation();
  const allowed = profile.role === "developer" || profile.role === "maintainer";

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    void fetchAuthSources().then(data => { if (live) setOverview(data); }, error => {
      if (live) { setOverview(undefined); onUnauthorized?.(error); }
    });
    return () => { live = false; };
  }, [allowed, runnersRefreshToken, onUnauthorized]);

  if (!allowed) return <><p className="pp-note">项目运行设置需要 Developer 及以上权限。</p>{children}</>;
  const projectId = String(profile.projectId);
  const label = profile.projectPath ?? `项目 #${projectId}`;
  const scope = { kind: "project", ref: projectId } as const;
  const auth = onUnauthorized ? { onUnauthorized } : {};
  return (
    <ScopeSections scope="project" skills={Boolean(skillRegistryEnabled)}>
      <RunPreferenceSection scope={scope} scopeLabel={label} onSaved={onSaved} {...auth}
        opencodeCatalog={overview?.agents.find(agent => agent.agent === "opencode")?.catalog?.models}
        refreshToken={runnersRefreshToken + revision}
        projectCredentials={agent => <div id="credentials">
          <ProjectCredentialRows projectId={projectId} defaultAgent={agent} refreshToken={runnersRefreshToken}
            focusRequest={hash === "#credentials" ? key : undefined}
            {...(gitlabUserId !== undefined ? { currentUserId: gitlabUserId } : {})}
            onChanged={() => { setRevision(value => value + 1); onSaved(); }} />
        </div>}>
        <div id="review-settings"><ProjectReviewRows projectId={projectId} projectPath={profile.projectPath} {...auth} /></div>
      </RunPreferenceSection>
      <div id="project-prompt">
        <ProjectPromptSettingSection key={projectId} projectId={projectId} />
        <ProjectEnvironmentVariables key={projectId + ":" + gitlabUserId} projectId={projectId} canManage={profile.role === "maintainer"} />
        <ProjectTestEgressOrigins key={"egress:" + projectId + ":" + gitlabUserId} projectId={projectId} canManage={profile.role === "maintainer"} />
      </div>
      <div id="tool-environments">
        <ProjectToolEnvironments key={projectId + ":" + gitlabUserId} projectId={projectId} canManage={profile.role === "maintainer"} />
      </div>
      <div id="ignore-rules">
        <ReviewViewIgnoreRulesSection scope={{ kind: "project", projectId }} {...auth} />
      </div>
      {skillRegistryEnabled && <SkillBindingSection scope={scope} scopeLabel={label}
        openBinding={hash === "#skill-binding"} {...skillBindingFocus(searchParams)} {...auth} />}
      <div id="profile-settings">{children}</div>
    </ScopeSections>
  );
}

export function ProjectUsageTab({ projectId }: { projectId: number }) {
  const [overview, setOverview] = useState<{ projectId: number; usage: TokenUsageDashboard | null }>();
  useEffect(() => {
    let live = true;
    fetchTokenUsageDashboard(projectId).then(
      (dashboard) => { if (live) setOverview({ projectId, usage: dashboard }); },
      () => { if (live) setOverview({ projectId, usage: null }); },
    );
    return () => { live = false; };
  }, [projectId]);
  const usage = overview?.projectId === projectId ? overview.usage : undefined;

  return (
    <TokenUsageRangeView key={projectId} projectId={projectId} overview={usage}>
      {usage ? <ProjectUsageOverview dashboard={usage} projectId={projectId} /> : (
        <section className="pp-card">
          <div className="pp-card-head"><h2>项目 Token 用量</h2></div>
          {usage === undefined ? <p className="pp-note" role="status">正在读取用量…</p>
            : <p className="pp-note" role="alert">无法读取项目用量。</p>}
        </section>
      )}
    </TokenUsageRangeView>
  );
}

export function ProjectConnectionTab({ projectId, status, setStatus, canConfigure }: {
  projectId: number;
  canConfigure: boolean;
  status: ProjectConnectPreviewItem | null | undefined;
  setStatus: (status: ProjectConnectPreviewItem | null | undefined) => void;
}) {
  const en = useTaskMessages().locale === "en";
  const [revision, setRevision] = useState(0);
  const [probe, setProbe] = useState(0);
  const [checking, setChecking] = useState(false);
  const [fixOpen, setFixOpen] = useState(false);
  const [failureCode, setFailureCode] = useState<string>();
  const recheck = () => { setStatus(undefined); setRevision((value) => value + 1); };
  const checkConnection = useCallback(() => {
    setChecking(true);
    setProbe(value => value + 1);
  }, []);
  useEffect(() => {
    let live = true;
    // The targeted probe keeps the previous namespace until GitLab answers.
    // Losing it mid-read would discard and then reload an unrelated binding.
    if (!probe) setStatus(undefined);
    setFailureCode(undefined);
    fetchProjectConnectStatus([projectId]).then(
      ({ projects }) => {
        if (!live) return;
        setChecking(false);
        setStatus(projects.find(item => item.id === projectId) ?? null);
      },
      (error) => {
        if (!live) return;
        setChecking(false);
        setFailureCode(error instanceof ProjectConnectApiError ? error.code : undefined);
        setStatus(null);
      },
    );
    return () => { live = false; };
  }, [projectId, revision, probe, setStatus]);

  return (
    <>
      <section className="pp-card">
        <div className="pp-card-head"><h2>{en ? "Connection status" : "接入状态"}</h2>
          {status ? <ProjectConnectionBadge status={status.status} english={en} /> : null}</div>
        {checking || status === undefined ? <p className="pp-note" role="status">{en ? "Checking…" : "正在检测…"}</p> : status === null
          ? <p className="pp-note" role="alert">{en ? "Could not read the connection status." : "无法读取接入状态。"}</p> : (
            <>
              {status.error ? <p className="pp-note">{status.error}</p> : null}
              {status.missing.length ? (
                <div className="pp-card-foot">
                  {status.missing.map((key) => <span className="chip" key={key}>{en ? {
                    bot_access: "Bot access", webhook: "Webhook", merge_request_event: "MR event", issue_event: "Issue event",
                    note_event: "Note event", pipeline_event: "Pipeline event", ssl_verification: "SSL verification",
                    hook_disabled: "Disabled webhook",
                  }[key] : PROJECT_CONNECT_MISSING_LABELS[key]}</span>)}
                </div>
              ) : null}
            </>
          )}
        <div className="pp-card-foot">
          <button className="text-button project-recheck" type="button" disabled={checking || status === undefined}
            onClick={recheck}>{en ? "Check again" : "重新检测"}</button>
          {!checking && (status?.status === "unconfigured" || status?.status === "partial") ? (
            <button className="text-button project-repair" type="button" onClick={() => setFixOpen(true)}>
              {en ? "Check and repair the connection" : "检查并修复接入"}</button>
          ) : null}
          <Link className="text-button" state={{ settingsReturn: { pathname: `/profile/${projectId}/connection` } }}
            to="/projects/manage#project-connection">{en ? "Manage connections" : "管理接入"}</Link>
        </div>
        {fixOpen && <ProjectConnectPicker initialProjectId={projectId} onClose={() => { setFixOpen(false); checkConnection(); }} />}
      </section>
      <ProjectReviewReadiness connection={status} code={failureCode} key={revision} projectId={projectId}
        checkingConnection={checking} guideRecheck={canConfigure && !fixOpen ? checkConnection : undefined} />
      <ProjectExecutionChecks key={`checks:${revision}:${probe}:${status?.code ?? failureCode ?? ""}`} projectId={projectId} />
    </>
  );
}
