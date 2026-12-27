import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { projectIdValid } from "../settings/scope-links.ts";
import { type ProjectSettingsProps, ProjectConnectionTab, ProjectRunnerSettings, ProjectUsageTab } from "./ProjectProfileTabs.tsx";
import { BreakingCard, DependenciesPage, DependencyCard, NoticesPage } from "./ProfileDependencies.tsx";
import { IntegratedDetailPage, IntegratedListPage } from "./ProfileIntegrated.tsx";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useParams } from "react-router-dom";

import type { ProfileHarvestView, ProfileOutputFilterView, ProfileRule, ProfileSettings, ProjectProfileView as ProfileData } from "@ci-agent/shared";
import { DEFAULT_PROFILE_SETTINGS, PROFILE_SETTINGS_LIMITS } from "@ci-agent/shared";
import { ApiError, fetchProfileHarvest, fetchProfileOutputFilter, fetchProjectProfile, saveProfileSettings, type ProjectConnectPreviewItem } from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { GroupEditor, ProjectSettingsFields } from "../../components/GroupEditor.tsx";
import { autoDisabledCount, autoPromotedSince, PROFILE_HARVEST_POLL_MS, profileEvents, profileHarvestInFlight, queueCounts, relativeDay, ruleId, statusCounts, summarizeActiveProfileRules } from "./model.ts";
import { HarvestCard, HarvestRunsSection, HarvestSettingsPage } from "./ProfileHarvest.tsx";
import { OutputFilterCard, OutputFilterPage } from "./ProfileOutputFilter.tsx";
import { ProjectSummary } from "./ProjectSummary.tsx";
import { ProjectReviewReadiness } from "./ProjectReviewReadiness.tsx";
import { ProjectIntro } from "../../components/onboarding/ProjectGuide.tsx";
import { useTaskMessages } from "../../components/task-i18n.ts";
import { PromptPreviewPage } from "./ProfilePromptPreview.tsx";
import { conventionPages, ProfileConventionsLayout, ProfileConventionsOverview } from "./ProfileConventions.tsx";
import { CandidateQueuePage } from "./ProfileQueue.tsx";
import { RuleEditorPage, RuleListPage } from "./ProfileRulesPages.tsx";
import { OutcomeStatsPage } from "./ProfileStatsPage.tsx";
import { ProjectRelatedTasks } from "./ProjectRelatedTasks.tsx";

/**
 * 项目画像 (docs/design/project-profile-design.md §2.1.4): one page per
 * project. `/profile` opens 依赖画像 (ProfileIntegrated.tsx, §2.7.5); `/profile/:projectId/…` is the profile
 * with its tabs. Phase 2 adds the harvest card, its settings, the full
 * candidate queue and the false-positive page; phase 3 the dependency and
 * change-notice cards and pages (ProfileDependencies.tsx).
 */
export function ProjectProfileView(settings: ProjectSettingsProps) {
  return (
    <Routes>
      {/* §2.7.5: the default page is 依赖画像; the project search moved into its head. */}
      <Route index element={<Navigate to="integrated" replace />} />
      <Route path="integrated" element={<IntegratedListPage />} />
      <Route path="integrated/:projectId" element={<IntegratedDetailPage />} />
      <Route path=":projectId/*" element={<ProjectProfileRoute {...settings} />} />
    </Routes>
  );
}

export interface ProfileContext {
  projectId: string;
  profile: ProfileData;
  /** Replaces one rule in place after a write. */
  putRule: (rule: ProfileRule) => void;
  putSettings: (settings: ProfileSettings) => void;
  reload: () => Promise<void>;
  /** Harvesting state (§2.2); null until read, or when the read failed (`harvestError`). */
  harvest: ProfileHarvestView | null;
  harvestError: string | null;
  putHarvest: (harvest: ProfileHarvestView) => void;
  reloadHarvest: () => Promise<void>;
  /** Output-side filter (§2.2.8); null until read, or when the read failed (`outputFilterError`). */
  outputFilter: ProfileOutputFilterView | null;
  outputFilterError: string | null;
  reloadOutputFilter: () => Promise<void>;
  now: Date;
}

function ProjectProfileRoute(settings: ProjectSettingsProps) {
  const { projectId = "" } = useParams();
  if (!projectIdValid(projectId)) return <Navigate replace to="/projects/manage" />;
  return <ProjectProfileShell settings={settings} key={projectId} projectId={projectId} />;
}

function ProjectProfileShell({ projectId, settings }: { projectId: string; settings: ProjectSettingsProps }) {
  const { onUnauthorized } = settings;
  const en = useTaskMessages().locale === "en";
  const location = useLocation();
  const activeTab = location.pathname.split("/")[3] ?? "";
  const inConventions = conventionPages.some(([page]) => page === activeTab);
  const [preferenceRevision, setPreferenceRevision] = useState(0);
  const [profile, setProfile] = useState<ProfileData | null>(null);
  // Keep the last explicit connection check within this project. Other tabs never probe GitLab.
  const [connection, setConnection] = useState<ProjectConnectPreviewItem | null>();
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);

  const [harvest, setHarvest] = useState<ProfileHarvestView | null>(null);
  const [harvestError, setHarvestError] = useState<string | null>(null);
  const [outputFilter, setOutputFilter] = useState<ProfileOutputFilterView | null>(null);
  const [outputFilterError, setOutputFilterError] = useState<string | null>(null);

  const profileRequest = useRef(0);
  const reload = useCallback(async () => {
    const request = ++profileRequest.current;
    try {
      const next = await fetchProjectProfile(projectId);
      if (request !== profileRequest.current) return;
      if (String(next.projectId) !== projectId) throw new Error("项目编号不匹配");
      setProfile(next);
      setAccessDenied(false);
      setError(null);
    } catch (caught) {
      if (request !== profileRequest.current) return;
      setAccessDenied(caught instanceof ApiError && (caught.status === 403 || caught.status === 404));
      if (caught instanceof ApiError && [401, 403, 404].includes(caught.status)) {
        setProfile(null);
        onUnauthorized?.(caught);
      }
      setError(caught instanceof ApiError ? caught.message : "无法读取项目画像");
    }
  }, [projectId, onUnauthorized]);

  const reloadHarvest = useCallback(async () => {
    try {
      setHarvest(await fetchProfileHarvest(projectId));
      setHarvestError(null);
    } catch (caught) {
      setHarvestError(caught instanceof ApiError ? caught.message : "无法读取收集状态");
    }
  }, [projectId]);

  const reloadOutputFilter = useCallback(async () => {
    try {
      setOutputFilter(await fetchProfileOutputFilter(projectId));
      setOutputFilterError(null);
    } catch (caught) {
      setOutputFilterError(caught instanceof ApiError ? caught.message : "无法读取输出侧过滤状态");
    }
  }, [projectId]);

  useEffect(() => {
    setProfile(null);
    setHarvest(null);
    setHarvestError(null);
    setOutputFilter(null);
    setOutputFilterError(null);
    void reload();
    void reloadHarvest();
    void reloadOutputFilter();
    return () => { profileRequest.current++; };
  }, [reload, reloadHarvest, reloadOutputFilter]);

  // A harvest still pending or running is followed until it ends; then the
  // rules are read again so its new candidates show without a page refresh.
  const harvestActive = harvest ? profileHarvestInFlight(harvest) : false;
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && !harvestActive) void reload();
    wasActive.current = harvestActive;
    if (!harvestActive) return undefined;
    const timer = window.setInterval(() => void reloadHarvest(), PROFILE_HARVEST_POLL_MS);
    return () => window.clearInterval(timer);
  }, [harvestActive, reload, reloadHarvest]);

  if (error && !profile) {
    return (
      <div className="pp-page">
        <InlineNotice title={en ? "Could not open project" : "无法打开项目画像"} tone="error" action={<button className="text-button" onClick={() => void reload()} type="button">{en ? "Retry" : "重试"}</button>}>
          {error}
        </InlineNotice>
        <p className="pp-note"><Link to="/projects/manage">{en ? "Choose a different project" : "换一个项目"}</Link></p>
        <ProjectIntro restricted unavailable denied={accessDenied} />
      </div>
    );
  }
  if (!profile) return <div className="pp-page"><p className="pp-note">{en ? "Loading…" : "加载中…"}</p></div>;

  const context: ProfileContext = {
    projectId,
    profile,
    putRule: (rule) => setProfile((current) => current && {
      ...current,
      rules: current.rules.some((item) => item.seq === rule.seq)
        ? current.rules.map((item) => (item.seq === rule.seq ? rule : item))
        : [...current.rules, rule],
    }),
    putSettings: (settings) => setProfile((current) => current && { ...current, settings }),
    reload,
    harvest,
    harvestError,
    putHarvest: setHarvest,
    reloadHarvest,
    outputFilter,
    outputFilterError,
    reloadOutputFilter,
    now: new Date(),
  };
  const tab = (to: string, label: ReactNode, end = false) => (
    <NavLink className={({ isActive }) => (isActive ? "pp-tab active" : "pp-tab")} end={end} to={`/profile/${projectId}${to}`}>
      {label}
    </NavLink>
  );
  const checklistOpen = !activeTab && location.hash === "#first-review" && profile.role !== "reporter";
  const routes = (
    <Routes>
      <Route index element={<>
        {checklistOpen && <ProjectReviewReadiness projectId={profile.projectId} connection={connection} overview />}
        <OverviewPage context={context} />
      </>} />
      <Route path="settings" element={
        <ProjectRunnerSettings profile={profile} {...settings} onSaved={() => setPreferenceRevision((value) => value + 1)}>
          <SettingsCard context={context} />
        </ProjectRunnerSettings>
      } />
      <Route path="usage" element={<ProjectUsageTab projectId={profile.projectId} />} />
      <Route path="connection" element={<ProjectConnectionTab key={location.key + ":" + profile.role} projectId={profile.projectId}
        status={connection} setStatus={setConnection} canConfigure={profile.role !== "reporter"} />} />
      <Route path="conventions" element={<ProfileConventionsOverview context={context} />} />
      <Route path="rules" element={<RuleListPage context={context} />} />
      <Route path="rules/new" element={<RuleEditorPage context={context} />} />
      <Route path="rules/:seq" element={<RuleEditorPage context={context} />} />
      <Route path="queue" element={<CandidateQueuePage context={context} />} />
      <Route path="stats" element={<OutcomeStatsPage context={context} />} />
      <Route path="harvest" element={<HarvestSettingsPage context={context} />} />
      <Route path="filter" element={<OutputFilterPage context={context} />} />
      <Route path="preview" element={<PromptPreviewPage context={context} />} />
      <Route path="dependencies" element={<DependenciesPage context={context} />} />
      <Route path="notices" element={<NoticesPage context={context} />} />
    </Routes>
  );

  return (
    <div className="pp-page">
      <div className="pp-head">
        <ProjectSummary profile={profile} preferenceRevision={preferenceRevision} connection={connection} checklistOpen={checklistOpen} />
        {activeTab === "settings" && (profile.role === "developer" || profile.role === "maintainer") &&
          <Link className="text-button scope-switch" to="/projects/manage" state={location.state}>{en ? "Switch scope" : "切换范围"}</Link>}
      </div>
      {profile.actingAsSystemManager ? (
        <InlineNotice tone="info">{en ? "You are viewing this project as an administrator. Changes will be audited." : "你以系统管理员身份查看本项目，修改会在审计里标注。"}</InlineNotice>
      ) : null}
      {error ? <InlineNotice tone="error" title="刷新失败">{error}</InlineNotice> : null}
      <nav aria-label={en ? "Project home" : "项目主页"} className="pp-tabs">
        {tab("", en ? "Overview" : "概览", true)}
        <Link aria-current={inConventions ? "page" : undefined} className={inConventions ? "pp-tab active" : "pp-tab"}
          to={`/profile/${projectId}/rules`}>{en ? "Conventions" : "项目约定"}</Link>
        {tab("/settings", en ? "Settings" : "设置")}
        {tab("/usage", en ? "Usage" : "用量")}
        {tab("/connection", en ? "Connection" : "接入")}
      </nav>
      {(!activeTab || profile.role === "reporter") && <ProjectIntro restricted={profile.role === "reporter"} />}
      {inConventions
        ? <ProfileConventionsLayout activePage={activeTab} context={context}>{routes}</ProfileConventionsLayout>
        : activeTab === "settings" ? <ProjectSettingsFields>{routes}</ProjectSettingsFields>
        : routes}
    </div>
  );
}

function OverviewPage({ context }: { context: ProfileContext }) {
  const { profile, projectId, now } = context;
  const counts = statusCounts(profile.rules);
  const queue = queueCounts(profile.rules);
  const { active, injected, cited, uncited } = summarizeActiveProfileRules(profile.rules);
  const events = profileEvents(profile.rules).slice(0, 2);
  const recent = active
    .filter((rule) => rule.lastCitedAt && !events.some((event) => event.seq === rule.seq))
    .sort((a, b) => (b.lastCitedAt ?? "").localeCompare(a.lastCitedAt ?? ""))
    .slice(0, Math.max(0, 4 - events.length));
  return (
    <>
      <ProjectRelatedTasks key={profile.projectId} projectId={profile.projectId} />
      <div className="pp-cards">
        <section className="pp-card">
          <div className="pp-card-head"><h2><span className="pp-num">①</span>评审偏好</h2><span className="pp-phase p1">一期</span></div>
          <p className="pp-lead">review、fix 与审查视图任务按本次改动路径挑选生效规则注入 prompt，上限 {profile.settings.injectTokenBudget} token / {profile.settings.injectMaxRules} 条。</p>
          <div className="pp-stats">
            <div className="pp-stat ok"><b>{counts.active}</b><span>生效</span></div>
            <div className="pp-stat warn"><b>{counts.candidate}</b><span>候选待确认</span></div>
            <div className="pp-stat mut"><b>{counts.disabled}</b><span>停用</span></div>
            <div className="pp-stat"><b>{autoPromotedSince(profile.rules, now)}</b><span>自动通过（近 30 天）</span></div>
            <div className="pp-stat"><b>{autoDisabledCount(profile.rules)}</b><span>负信号自动停用</span></div>
          </div>
          <div className="pp-stats pp-stats-sub">
            <span>累计注入 <b>{injected}</b></span>
            <span>命中（违反）<b>{cited}</b></span>
            <span>从未命中 <b>{uncited}</b></span>
          </div>
          {events.length + recent.length > 0 ? (
            <div className="pp-mini">
              {events.map((event) => (
                <Link key={`e${event.seq}`} to={`/profile/${projectId}/rules/${event.seq}`}>
                  <span className="pp-mini-title"><span className="pp-rid">{ruleId(event.seq)}</span> {event.title}</span>
                  <span className={event.kind === "auto_disabled" ? "pp-when pp-danger" : "pp-when"}>{event.text}</span>
                </Link>
              ))}
              {recent.map((rule) => (
                <Link key={rule.seq} to={`/profile/${projectId}/rules/${rule.seq}`}>
                  <span className="pp-mini-title"><span className="pp-rid">{ruleId(rule.seq)}</span> {rule.title}</span>
                  <span className="pp-when">命中 {relativeDay(rule.lastCitedAt, now)}</span>
                </Link>
              ))}
            </div>
          ) : (
            <p className="pp-note">{counts.active === 0 ? "还没有生效规则。" : "生效规则还没有被引用过。"}</p>
          )}
          <div className="pp-card-foot">
            <Link className="text-button" to={`/profile/${projectId}/rules`}>管理偏好</Link>
            <Link className="text-button" to={`/profile/${projectId}/queue`}>候选审批 · {queue.pending + queue.due}</Link>
            <Link className="text-button" to={`/profile/${projectId}/preview`}>预览 prompt</Link>
            {profile.role !== "reporter" ? (
              <Link className="text-button" to={`/profile/${projectId}/rules/new`}>{profile.role === "maintainer" ? "新建偏好" : "提议偏好"}</Link>
            ) : null}
          </div>
        </section>
        <HarvestCard context={context} />
        <OutputFilterCard context={context} />
        <DependencyCard context={context} />
        <BreakingCard context={context} />
      </div>
      <HarvestRunsSection context={context} />
    </>
  );
}

export function SettingsCard({ context }: { context: Pick<ProfileContext, "profile" | "projectId" | "putSettings"> }) {
  const { profile, projectId, putSettings } = context;
  const editable = profile.role === "maintainer";
  const [draft, setDraft] = useState(profile.settings);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  useEffect(() => setDraft(profile.settings), [profile.settings]);
  const differs = (a: ProfileSettings, b: ProfileSettings) => SETTING_KEYS.some((key) => a[key] !== b[key]);
  const dirty = differs(draft, profile.settings);
  const limits = PROFILE_SETTINGS_LIMITS;

  const valid = Number.isInteger(draft.injectTokenBudget) && Number.isInteger(draft.injectMaxRules)
    && draft.injectTokenBudget >= limits.injectTokenBudget.min && draft.injectTokenBudget <= limits.injectTokenBudget.max
    && draft.injectMaxRules >= limits.injectMaxRules.min && draft.injectMaxRules <= limits.injectMaxRules.max;
  const save = async () => {
    if (!editable || !dirty || saving || !valid) return;
    setMessage(null);
    setSaving(true);
    try {
      putSettings(await saveProfileSettings(projectId, Object.fromEntries(SETTING_KEYS.map((key) => [key, draft[key]]))));
      setMessage({ tone: "success", text: "画像设置已保存" });
    } catch (caught) {
      setMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "保存失败" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="settings-section group-settings pp-settings">
      <div className="settings-label">
        <h3>画像设置</h3>
        {!editable && <p>只有 Maintainer 能修改。</p>}
        <Link to={`/profile/${projectId}/harvest`}>收集设置</Link>
      </div>
      <div className="group-setting-list">
        <GroupEditor field="profile-settings" busy={saving} dirty={editable && dirty}
          saved={message?.tone === "success"} onSelect={() => { setDraft(profile.settings); setMessage(null); }}
          rows={[{ label: "注入与引用", value: `${profile.settings.injectTokenBudget} token · 最多 ${profile.settings.injectMaxRules} 条规则`,
            source: profile.settings.citeFooter ? "附带引用" : "不附引用" }]}>
          {cancel => <div className="project-setting-body">
            <div className="pp-settings-card">
              <label className="pp-field">
                <span>注入预算（token）</span>
                <input disabled={!editable || saving} max={limits.injectTokenBudget.max} min={limits.injectTokenBudget.min}
                  onChange={(event) => setDraft({ ...draft, injectTokenBudget: Number(event.currentTarget.value) })}
                  step={100} type="number" value={draft.injectTokenBudget} />
              </label>
              <label className="pp-field">
                <span>条数上限</span>
                <input disabled={!editable || saving} max={limits.injectMaxRules.max} min={limits.injectMaxRules.min}
                  onChange={(event) => setDraft({ ...draft, injectMaxRules: Number(event.currentTarget.value) })}
                  type="number" value={draft.injectMaxRules} />
              </label>
              <label className="pp-check">
                <input checked={draft.citeFooter} disabled={!editable || saving}
                  onChange={(event) => setDraft({ ...draft, citeFooter: event.currentTarget.checked })} type="checkbox" />
                评论尾部注明「依据项目约定 P-n」
              </label>
            </div>
            <p className={valid ? "" : "run-pref-note err"} role={valid ? undefined : "alert"}>
              注入预算 {limits.injectTokenBudget.min}–{limits.injectTokenBudget.max} token，最多注入 {limits.injectMaxRules.min}–{limits.injectMaxRules.max} 条规则。
              中文按 1 字 ≈ 1 token 估算，超出预算时先裁掉正反示例，再按排序截掉规则。
            </p>
            <p>候选生效策略与负信号自动停用可在「收集设置」中调整。</p>
            {editable && <div className="pp-settings-actions">
              <button className="btn" disabled={saving || !differs(draft, { ...draft, ...DEFAULT_PROFILE_SETTINGS })}
                onClick={() => setDraft({ ...draft, ...Object.fromEntries(SETTING_KEYS.map((key) => [key, DEFAULT_PROFILE_SETTINGS[key]])) })}
                type="button">恢复默认</button>
              <button className="btn" disabled={saving} onClick={cancel} type="button">取消</button>
              <button className="btn btn-primary" disabled={!dirty || saving || !valid} onClick={() => void save()} type="button">
                {saving ? "保存中…" : "保存设置"}
              </button>
            </div>}
            {message?.tone === "error" && <InlineNotice tone="error">{message.text}</InlineNotice>}
          </div>}
        </GroupEditor>
        {message?.tone === "success" && <p className="run-pref-note" role="status">{message.text}</p>}
      </div>
    </section>
  );
}

const SETTING_KEYS = ["injectTokenBudget", "injectMaxRules", "citeFooter"] as const;
