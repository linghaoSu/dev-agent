import { VisualVerificationSetting } from "../../components/VisualVerificationSetting.tsx";
import { useState } from "react";
import { useTaskMessages } from "../../components/task-i18n.ts";
import { AdminCredentialsSection } from "../../components/AdminCredentialsSection.tsx";
import { WorkerAssignments } from "../../components/WorkerAssignments.tsx";
import { CredentialBindingsSection } from "../../components/CredentialBindingsSection.tsx";
import { ReviewViewIgnoreRulesSection } from "../../components/ReviewViewIgnoreRulesSection.tsx";
import { AdminScopeReviewViewSection, SystemReviewViewCard, useSystemReviewViewSettings } from "../../components/ReviewViewSettingSection.tsx";
import { SystemReviewAutoResolveSection } from "../../components/ReviewAutoResolveSettingSection.tsx";
import { RunPreferenceSection } from "../../components/RunPreferenceSection.tsx";
import { SkillBindingSection, skillBindingFocus } from "../../components/SkillBindingSection.tsx";
import { VersionInfoSection } from "../../components/VersionInfoSection.tsx";
import { useLocation, useSearchParams } from "react-router-dom";
import { WEB_AGENT_EFFORT_OPTIONS } from "../../agent-effort.ts";
import type { AgentName } from "../../api.ts";
import { RunnerSection, deploymentVariables, focusSystemSection } from "../SettingsView.tsx";
import { useSettingsContext } from "./SettingsLayout.tsx";
import { AddonPilotSection, AddonPilotTitle } from "./AddonPilotSection.tsx";

export function SystemSettingsPage() {
  const en = useTaskMessages().locale === "en";
  const [searchParams] = useSearchParams();
  const { hash } = useLocation();
  const [routeRequest, setRouteRequest] = useState<{ agent: AgentName }>();
  const [activeSection, setActiveSection] = useState("runners");
  const {
    canManageAgentAuth,
    skillRegistryEnabled,
    gitlabUserId,
    gitlabUsername,
    overview,
    overviewError,
    runners,
    runnersError,
    runnersRefreshToken,
    onUnauthorized,
    onReloadOverview,
    onReloadRunners,
  } = useSettingsContext();

  // Saving a preference changes the default agent and the per-agent models that
  // BOTH the Runner cards and the credential route display. Refetching only the
  // auth sources would leave the runner card's 部署默认 / 控制台覆盖 badge
  // asserting the old choice on the same screen.
  const reloadAfterSettingsChange = () => {
    onReloadRunners();
    onReloadOverview();
  };

  // codex / claude publish fixed enums; opencode's variants belong to the saved
  // model, so they come from the server's own catalog lookup. Until the auth
  // sources arrive there is no catalog at all — an empty array here would be
  // read as "this model has no tiers", which is a claim, not a loading state.
  const opencodeSource = overview?.agents.find((agent) => agent.agent === "opencode");
  // A custom Provider is injected into opencode only for the task, so the
  // deployment catalog cannot know its variants. Keep the field free-form
  // instead of claiming the mapped model has no tiers.
  const effortCatalog: Partial<Record<AgentName, readonly string[]>> | undefined = overview && opencodeSource?.source !== "custom"
    ? {
      codex: WEB_AGENT_EFFORT_OPTIONS.codex,
      claude: WEB_AGENT_EFFORT_OPTIONS.claude,
      opencode: opencodeSource?.effortOptions ?? [],
    }
    : undefined;

  // Provider routes take their model from the selected binding and only their
  // effort from运行偏好. Saving a second model here would be a no-op.
  const providerRouted = (overview?.agents ?? [])
    .filter((agent) => agent.source === "copilot" || agent.source === "custom")
    .map((agent) => agent.agent);

  // `writable` says whether this deployment can persist a default agent at all
  // (no PROVIDER_AUTH_DIR ⇒ only the preference row keeps it). A failed or
  // pending runner read is UNKNOWN: assuming "writable" there would drop the
  // explanation today's UI gives.
  const agentSelection = runners?.defaultAgentSelection ?? null;
  const defaultAgentState = runners === null
    ? ("unknown" as const)
    : agentSelection === undefined || agentSelection === null
      ? ("unsupported" as const)
      : agentSelection.writable
        ? ("writable" as const)
        : ("unwritable" as const);

  const review = useSystemReviewViewSettings(onUnauthorized);
  const canReviewScopes = review.settings?.readOnly === false;
  const sections = {
    runners: en ? "Runners" : "Runner 状态",
    ...(canManageAgentAuth ? { workers: en ? "Worker usage" : "Worker 占用", routes: en ? "Default routes" : "部署级路由", variables: en ? "Variables" : "部署变量", version: en ? "Version" : "版本信息", registry: en ? "All credentials" : "全部凭证" } : {}),
    ...(canManageAgentAuth ? { addons: <AddonPilotTitle /> } : {}),
    defaults: en ? "Run preferences" : "运行偏好", review: en ? "Review settings" : "评审设置", ...(canReviewScopes ? { override: en ? "Review overrides" : "按范围修改审查视图" } : {}),
    ignore: en ? "Ignore rules" : "忽略规则", ...(skillRegistryEnabled ? { skills: en ? "Skill bindings" : "技能绑定" } : {}),
  };
  return (
    <div className="set-group system-settings">
      <div className="set-group-head">
        <h2>{en ? (canManageAgentAuth ? "Deployment settings" : "Deployment status") : (canManageAgentAuth ? "部署级操作" : "部署状态")}</h2>
        <span title={en ? "Administration requires write access and membership in AGENT_AUTH_MANAGER_USERS." : "部署级管理需要 AGENT_AUTH_MANAGER_USERS 白名单和写权限"}>
          {en ? "These settings apply to all users. Permissions vary by section." : "部署配置对所有用户生效，具体权限见各分区。"}
        </span>
      </div>

      <nav className="system-rail" aria-label={en ? "Deployment settings" : "部署设置分区"}>
        {Object.entries(sections).map(([key, label]) => <button key={key} type="button"
          aria-current={activeSection === key ? "location" : undefined} aria-controls={"system-" + key} onClick={() => focusSystemSection(key)}>{label}</button>)}
      </nav>
      <div className="system-sections" onFocusCapture={event => {
        const section = event.target.closest(".system-sections > [id]");
        if (section) setActiveSection(section.id.slice("system-".length));
        if (section?.id !== "system-routes") setRouteRequest(undefined);
      }}>
        <section className="runtime-panel" id="system-runners" tabIndex={-1}>
          <div className="runtime-heading"><h3>Runner 状态</h3></div>
          <div className="runtime-surface">
            {overviewError ? <p className="runner-load-note" role="alert">凭证路由加载失败：{overviewError}</p> : null}
            <RunnerSection authSources={overview} error={runnersError} overview={runners}
              onOpenRoute={canManageAgentAuth ? agent => {
                focusSystemSection("routes");
                setRouteRequest({ agent });
              } : undefined} />
            <p className="runtime-note">新任务可按项目、群组、命令或重跑选项覆盖默认 Agent。镜像由部署环境管理。</p>
          </div>
        </section>
        {canManageAgentAuth && <WorkerAssignments key={gitlabUserId} />}

        <RunnerCredentialRoutesSection
          routeRequest={routeRequest}
          canManage={canManageAgentAuth}
          onChanged={reloadAfterSettingsChange}
          refreshToken={runnersRefreshToken}
          {...(gitlabUserId !== undefined ? { currentUserId: gitlabUserId } : {})}
        />

        <DeploymentVariablesSection canManage={canManageAgentAuth} {...(gitlabUsername ? { gitlabUsername } : {})} />

        {/* 系统设置 · 版本信息 (consolidation-plan-2026-11 exception): same managers as 部署变量. */}
        {canManageAgentAuth && <div id="system-version" tabIndex={-1}><VersionInfoSection canManage={canManageAgentAuth} /></div>}

        {canManageAgentAuth && <div id="system-registry" tabIndex={-1}><AdminCredentialsSection canManage={canManageAgentAuth} /></div>}
        {canManageAgentAuth && <AddonPilotSection key={"addons-" + gitlabUserId} />}
        {/*
          `readOnly` is the SERVER's answer (`isAgentAuthManager`), not the
          context's — the latter folds in `canManageAgentAuth`, which is false on
          every OAuth-less deployment because `/api/auth/gitlab/me` cannot answer
          there. Using it would lock a page that is writable today.
        */}
        <div id="system-defaults" tabIndex={-1}><RunPreferenceSection
          providerRoutedAgents={providerRouted}
          defaultAgentState={defaultAgentState}
          onSaved={reloadAfterSettingsChange}
          readOnly={systemPreferenceReadOnly(overview)}
          refreshToken={runnersRefreshToken}
          scope={{ kind: "system" }}
          scopeLabel="部署"
          {...(effortCatalog ? { effortCatalog } : {})}
          {...(overview?.agents.find((agent) => agent.agent === "opencode")?.catalog
            ? { opencodeCatalog: overview.agents.find((agent) => agent.agent === "opencode")!.catalog!.models }
            : {})}
        /></div>
        {/* Top layer of §14.8; readable by everyone, writable by the same managers. */}
        <div id="system-review" tabIndex={-1}>
          <SystemReviewViewCard feedback={review.feedback} loadError={review.loadError} loadState={review.loadState}
            onChange={review.choose} onRetry={review.retry} onTimingChange={review.chooseTiming}
            saving={review.saving} settings={review.settings} />
        {/* Auto-resolve of the bot's review threads: top layer, same managers. */}
        <SystemReviewAutoResolveSection {...(onUnauthorized ? { onUnauthorized } : {})} />
        <VisualVerificationSetting scope={{ kind: "system" }} onUnauthorized={onUnauthorized} /></div>
        {canReviewScopes && <AdminScopeReviewViewSection refreshToken={review.revision} {...(onUnauthorized ? { onUnauthorized } : {})} />}
        {/* §18.2: readable by everyone; editing and the preview are for the same managers. */}
        <div id="system-ignore" tabIndex={-1}><ReviewViewIgnoreRulesSection scope={{ kind: "system" }} {...(onUnauthorized ? { onUnauthorized } : {})} /></div>
        {/* Writes are admin-only (AGENT_AUTH_MANAGER_USERS); the server refuses others. */}
        {skillRegistryEnabled ? <div id="system-skills" tabIndex={-1}>
          <SkillBindingSection scope={{ kind: "system" }} scopeLabel="系统"
            openBinding={hash === "#skill-binding"} {...skillBindingFocus(searchParams)} {...(onUnauthorized ? { onUnauthorized } : {})} />
        </div> : null}
      </div>
    </div>
  );
}

/**
 * The lock for the system 运行偏好 block, as a value a test can assert without
 * a DOM.
 *
 * It is the SERVER's answer (`isAgentAuthManager`), not the session's
 * `canManageAgentAuth`: the latter is false on every OAuth-less deployment
 * because `/api/auth/gitlab/me` cannot answer there, and using it would lock a
 * page that is writable today. Before the overview arrives nothing is known, so
 * the block stays locked rather than guessing writable.
 */
export function systemPreferenceReadOnly(overview: { readOnly: boolean } | null | undefined): boolean {
  return overview ? overview.readOnly : true;
}

/**
 * System-scope bindings. Unlike the sections above — which stay visible and
 * merely lock per D3 — this is a new capability, so hiding it from
 * non-managers takes nothing away that used to be readable.
 */
function RunnerCredentialRoutesSection({
  routeRequest,
  canManage,
  currentUserId,
  onChanged,
  refreshToken,
}: {
  canManage: boolean;
  currentUserId?: number;
  routeRequest: { agent: AgentName } | undefined;
  onChanged: () => void;
  refreshToken: number;
}) {
  if (!canManage) return null;
  return (
    <section className="settings-section" id="system-routes" tabIndex={-1}>
      <div className="settings-label">
        <h3>Runner 凭证路由</h3>
        <p>项目和群组可以覆盖部署级路由。切换只影响新任务，解绑可能会停止相关容器和任务。</p>
      </div>
      <CredentialBindingsSection
        heading="部署级路由"
        routeRequest={routeRequest}
        onChanged={onChanged}
        refreshToken={refreshToken}
        target={{ kind: "system" }}
        targetLabel="system"
        {...(currentUserId !== undefined ? { currentUserId } : {})}
      />
    </section>
  );
}

/**
 * Deployment variables, for the `AGENT_AUTH_MANAGER_USERS` allowlist only.
 *
 * The gate is `canManageAgentAuth` — the front-end projection of that allowlist —
 * and not `overview.readOnly`, which is false on an OAuth-less deployment and
 * would show the block to everyone there. Every variable row is the
 * 「由部署环境注入」 placeholder, never a real value, so hiding them costs
 * nothing; the trailing 「当前登录账号」 row does carry a real value and goes
 * with them, which is acceptable because 我的设置 states the same identity and
 * an OAuth-less deployment has no `gitlabUsername` to show in the first place.
 *
 * Defined after `SystemSettingsPage` so the 「部署变量」 heading still follows
 * 「Runner 凭证路由」 in source order, which the settings tests read.
 */
function DeploymentVariablesSection({ canManage, gitlabUsername }: { canManage: boolean; gitlabUsername?: string }) {
  if (!canManage) return null;
  return (
    <section className="runtime-panel" id="system-variables" tabIndex={-1}>
      <div className="runtime-heading"><h3>部署变量</h3><span className="admin-creds-note">仅管理员可见</span></div>
      <details className="runtime-surface">
        <summary>部署环境变量 <small>只读，控制台不读取变量值。</small></summary>
        <dl className="system-facts">
          {deploymentVariables.map(variable => <div key={variable.name}>
            <dt title={variable.note}><code>{variable.name}</code></dt>
            <dd>由部署环境注入</dd>
          </div>)}
          {gitlabUsername && <div><dt>当前登录账号</dt><dd>@{gitlabUsername}</dd></div>}
        </dl>
      </details>
    </section>
  );
}
