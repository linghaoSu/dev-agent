import { AdminCredentialsSection } from "../../components/AdminCredentialsSection.tsx";
import { WorkerAssignments } from "../../components/WorkerAssignments.tsx";
import { ConfigRow } from "../../components/ConfigRow.tsx";
import { CredentialBindingsSection } from "../../components/CredentialBindingsSection.tsx";
import { ReviewViewIgnoreRulesSection } from "../../components/ReviewViewIgnoreRulesSection.tsx";
import { SystemReviewViewSection } from "../../components/ReviewViewSettingSection.tsx";
import { SystemReviewAutoResolveSection } from "../../components/ReviewAutoResolveSettingSection.tsx";
import { RunPreferenceSection } from "../../components/RunPreferenceSection.tsx";
import { SkillBindingSection, skillBindingFocus } from "../../components/SkillBindingSection.tsx";
import { VersionInfoSection } from "../../components/VersionInfoSection.tsx";
import { useLocation, useSearchParams } from "react-router-dom";
import { WEB_AGENT_EFFORT_OPTIONS } from "../../agent-effort.ts";
import type { AgentName } from "../../api.ts";
import { RunnerSection, deploymentVariables } from "../SettingsView.tsx";
import { useSettingsContext } from "./SettingsLayout.tsx";

export function SystemSettingsPage() {
  const [searchParams] = useSearchParams();
  const { hash } = useLocation();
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

  return (
    <div className="set-group">
      <div className="set-group-head">
        <h2>部署级操作</h2>
        <span>
          写入服务端，对所有用户生效 · 需要 <span className="mono">AGENT_AUTH_MANAGER_USERS</span> 白名单 + write scope
        </span>
      </div>

      <section className="settings-section">
        <div className="settings-label">
          <h3>Runner 状态</h3>
          <p>执行容器镜像与版本，由部署环境管理。凭证一行跟随下方「Runner 凭证路由」。默认 Runner 决定新任务由哪个 Agent 执行；GitLab 评论中的 <span className="mono">--agent</span> 与控制台重跑可逐任务覆盖。</p>
        </div>
        {overviewError ? <p className="runner-load-note" role="alert">凭证路由加载失败：{overviewError}</p> : null}
        <RunnerSection authSources={overview} error={runnersError} overview={runners} />
        {canManageAgentAuth && <WorkerAssignments key={gitlabUserId} />}
      </section>

      <RunnerCredentialRoutesSection
        canManage={canManageAgentAuth}
        onChanged={reloadAfterSettingsChange}
        refreshToken={runnersRefreshToken}
        {...(gitlabUserId !== undefined ? { currentUserId: gitlabUserId } : {})}
      />

      <DeploymentVariablesSection canManage={canManageAgentAuth} {...(gitlabUsername ? { gitlabUsername } : {})} />

      {/* 系统设置 · 版本信息 (consolidation-plan-2026-11 exception): same managers as 部署变量. */}
      <VersionInfoSection canManage={canManageAgentAuth} />

      <AdminCredentialsSection canManage={canManageAgentAuth} />
      {/*
        `readOnly` is the SERVER's answer (`isAgentAuthManager`), not the
        context's — the latter folds in `canManageAgentAuth`, which is false on
        every OAuth-less deployment because `/api/auth/gitlab/me` cannot answer
        there. Using it would lock a page that is writable today.
      */}
      <RunPreferenceSection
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
      />
      {/* Top layer of §14.8; readable by everyone, writable by the same managers. */}
      <SystemReviewViewSection {...(onUnauthorized ? { onUnauthorized } : {})} />
      {/* Auto-resolve of the bot's review threads: top layer, same managers. */}
      <SystemReviewAutoResolveSection {...(onUnauthorized ? { onUnauthorized } : {})} />
      {/* §18.2: readable by everyone; editing and the preview are for the same managers. */}
      <ReviewViewIgnoreRulesSection scope={{ kind: "system" }} {...(onUnauthorized ? { onUnauthorized } : {})} />
      {/* Writes are admin-only (AGENT_AUTH_MANAGER_USERS); the server refuses others. */}
      {skillRegistryEnabled ? <SkillBindingSection scope={{ kind: "system" }} scopeLabel="系统"
        openBinding={hash === "#skill-binding"} {...skillBindingFocus(searchParams)} {...(onUnauthorized ? { onUnauthorized } : {})} /> : null}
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
  canManage,
  currentUserId,
  onChanged,
  refreshToken,
}: {
  canManage: boolean;
  currentUserId?: number;
  onChanged: () => void;
  refreshToken: number;
}) {
  if (!canManage) return null;
  return (
    <section className="settings-section">
      <div className="settings-label">
        <h3>Runner 凭证路由</h3>
        <p>分别选择三个 Runner 使用的部署级凭证；项目或 group 可覆盖这里的选择。</p>
      </div>
      <CredentialBindingsSection
        heading="部署级路由"
        hint="切换只影响新任务；运行中的容器继续使用启动时注入的凭证。"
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
    <section className="settings-section">
      <div className="settings-label">
        <h3>部署变量</h3><span className="admin-creds-badge">仅管理员可见</span>
        <p>只读，由部署环境注入。控制台不读取其值。</p>
      </div>
      <div className="settings-card">
        {deploymentVariables.map((variable) => (
          <ConfigRow
            key={variable.name}
            label={variable.name}
            title={variable.note}
            tone="placeholder"
            value="由部署环境注入"
          />
        ))}
        {gitlabUsername ? (
          <ConfigRow label="当前登录账号" value={`@${gitlabUsername}`} />
        ) : null}
      </div>
    </section>
  );
}
