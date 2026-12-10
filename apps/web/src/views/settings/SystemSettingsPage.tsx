import { AdminCredentialsSection } from "../../components/AdminCredentialsSection.tsx";
import { CredentialBindingsSection } from "../../components/CredentialBindingsSection.tsx";
import { ReviewViewIgnoreRulesSection } from "../../components/ReviewViewIgnoreRulesSection.tsx";
import { SystemReviewViewSection } from "../../components/ReviewViewSettingSection.tsx";
import { SystemReviewAutoResolveSection } from "../../components/ReviewAutoResolveSettingSection.tsx";
import { RunPreferenceSection } from "../../components/RunPreferenceSection.tsx";
import { SkillBindingSection, skillBindingFocus } from "../../components/SkillBindingSection.tsx";
import { VersionInfoSection } from "../../components/VersionInfoSection.tsx";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { WEB_AGENT_EFFORT_OPTIONS } from "../../agent-effort.ts";
import type { AgentName } from "../../api.ts";
import { RunnerSection } from "../SettingsView.tsx";
import { useSettingsContext } from "./SettingsLayout.tsx";

const SYSTEM_SECTIONS = [
  { id: "deployment", title: "部署概览", description: "查看已部署的 Runner 和版本。运行环境由部署配置管理。" },
  { id: "defaults", title: "默认行为", description: "配置新任务的默认 Agent、模型与审查行为。群组或项目有覆盖时使用其生效配置。" },
  { id: "credentials", title: "凭证治理", description: "查看系统凭证元数据与 Runner 路由。系统路由在群组和项目都未指定时生效。" },
  { id: "methods", title: "评审方法", description: "设置各任务槽位的默认方法，以及可按需加载的技能。" },
] as const;

export function SystemSettingsPage() {
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const {
    canManageAgentAuth,
    skillRegistryEnabled,
    gitlabUserId,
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

  const section = SYSTEM_SECTIONS.find(({ id }) => id === searchParams.get("section"))
    ?? (searchParams.has("slot") ? SYSTEM_SECTIONS[3] : SYSTEM_SECTIONS[0]);

  return (
    <div className="system-settings">
      <nav aria-label="系统设置分区" className="system-settings-nav">
        {SYSTEM_SECTIONS.map(({ id, title }) => (
          <Link aria-current={section.id === id ? "page" : undefined} key={id} state={location.state} to={`?section=${id}`}>
            {title}
          </Link>
        ))}
      </nav>
      <section aria-labelledby="system-settings-section" className="system-settings-section" key={section.id}>
        <header>
          <h2 id="system-settings-section">{section.title}</h2>
          <p>{section.description}</p>
        </header>
        {overviewError && (section.id === "deployment" || section.id === "defaults") ? (
          <InlineNotice
            action={<button className="btn" onClick={onReloadOverview} type="button">重试</button>}
            title="凭证路由加载失败"
            tone="error"
          >
            {overviewError}
          </InlineNotice>
        ) : null}
        {section.id === "deployment" ? (
          <div className="system-deployment">
            <section className="settings-section">
              <div className="settings-label"><h3>Agent 运行环境</h3></div>
              {runnersError ? (
                <InlineNotice
                  action={<button className="btn" onClick={onReloadRunners} type="button">重试</button>}
                  title="Runner 状态加载失败"
                  tone="error"
                >
                  {runnersError}
                </InlineNotice>
              ) : <RunnerSection authSources={overview} error={null} overview={runners} />}
            </section>
            <VersionInfoSection canManage={canManageAgentAuth} />
          </div>
        ) : null}
        {section.id === "defaults" ? (
          <>
            {overview?.readOnly ? <InlineNotice tone="info">当前账号可以查看系统默认值。修改需要系统管理权限。</InlineNotice> : null}
            <RunPreferenceSection
              providerRoutedAgents={providerRouted}
              defaultAgentState={defaultAgentState}
              onSaved={reloadAfterSettingsChange}
              readOnly={systemPreferenceReadOnly(overview)}
              refreshToken={runnersRefreshToken}
              scope={{ kind: "system" }}
              scopeLabel="部署"
              {...(effortCatalog ? { effortCatalog } : {})}
              {...(opencodeSource?.catalog ? { opencodeCatalog: opencodeSource.catalog.models } : {})}
            />
            <SystemReviewViewSection {...(onUnauthorized ? { onUnauthorized } : {})} />
            <SystemReviewAutoResolveSection {...(onUnauthorized ? { onUnauthorized } : {})} />
            <ReviewViewIgnoreRulesSection scope={{ kind: "system" }} {...(onUnauthorized ? { onUnauthorized } : {})} />
          </>
        ) : null}
        {section.id === "credentials" ? (
          canManageAgentAuth ? (
            <>
              <RunnerCredentialRoutesSection
                canManage={canManageAgentAuth}
                onChanged={reloadAfterSettingsChange}
                refreshToken={runnersRefreshToken}
                {...(gitlabUserId !== undefined ? { currentUserId: gitlabUserId } : {})}
              />
              <AdminCredentialsSection canManage={canManageAgentAuth} />
            </>
          ) : <InlineNotice tone="info">凭证治理仅向系统管理员开放。</InlineNotice>
        ) : null}
        {section.id === "methods" ? (
          skillRegistryEnabled
            ? <SkillBindingSection scope={{ kind: "system" }} scopeLabel="系统" {...skillBindingFocus(searchParams)} {...(onUnauthorized ? { onUnauthorized } : {})} />
            : <InlineNotice tone="info">此部署使用内置任务方法。技能包登记启用后，可以在这里配置系统槽位。</InlineNotice>
        ) : null}
      </section>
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
