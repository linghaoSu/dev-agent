import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ProjectConnectionTab, ProjectRunnerSettings, ProjectUsageTab } from "./ProjectProfileTabs.tsx";
import { BreakingCard, DependenciesPage, DependencyCard, NoticesPage } from "./ProfileDependencies.tsx";
import { IntegratedDetailPage, IntegratedListPage } from "./ProfileIntegrated.tsx";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";

import type { ProfileHarvestView, ProfileOutputFilterView, ProfileRule, ProfileSettings, ProjectProfileView as ProfileData } from "@ci-agent/shared";
import { DEFAULT_PROFILE_SETTINGS, PROFILE_SETTINGS_LIMITS } from "@ci-agent/shared";
import { ApiError, fetchProfileHarvest, fetchProfileOutputFilter, fetchProjectConnectStatus, fetchProjectProfile, saveProfileSettings, type ProjectConnectPreviewItem, type ApprovalItem } from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { autoDisabledCount, autoPromotedSince, PROFILE_HARVEST_POLL_MS, profileEvents, profileHarvestInFlight, queueCounts, relativeDay, ruleId, statusCounts, summarizeActiveProfileRules } from "./model.ts";
import { HarvestCard, HarvestRunsSection, HarvestSettingsPage } from "./ProfileHarvest.tsx";
import { OutputFilterCard, OutputFilterPage } from "./ProfileOutputFilter.tsx";
import { ProjectSummary } from "./ProjectSummary.tsx";
import { PromptPreviewPage } from "./ProfilePromptPreview.tsx";
import { conventionPages, ProfileConventionsLayout, ProfileConventionsOverview } from "./ProfileConventions.tsx";
import { CandidateQueuePage } from "./ProfileQueue.tsx";
import { RuleEditorPage, RuleListPage } from "./ProfileRulesPages.tsx";
import { OutcomeStatsPage } from "./ProfileStatsPage.tsx";
import { ProjectOverviewFacts } from "./ProjectOverviewFacts.tsx";
import { ProjectReviewReadiness } from "./ProjectReviewReadiness.tsx";

/**
 * 项目画像 (docs/design/project-profile-design.md §2.1.4): one page per
 * project. `/profile` opens 依赖画像 (ProfileIntegrated.tsx, §2.7.5); `/profile/:projectId/…` is the profile
 * with its tabs. Phase 2 adds the harvest card, its settings, the full
 * candidate queue and the false-positive page; phase 3 the dependency and
 * change-notice cards and pages (ProfileDependencies.tsx).
 */
type OverviewAccess = { approvals?: ApprovalItem[] | null; canWrite?: boolean };

export function ProjectProfileView({ approvals, canWrite }: OverviewAccess) {
  return (
    <Routes>
      {/* §2.7.5: the default page is 依赖画像; the project search moved into its head. */}
      <Route index element={<Navigate to="integrated" replace />} />
      <Route path="integrated" element={<IntegratedListPage />} />
      <Route path="integrated/:projectId" element={<IntegratedDetailPage />} />
      <Route path=":projectId/*" element={<ProjectProfileRoute approvals={approvals} canWrite={canWrite} />} />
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

function ProjectProfileRoute({ approvals, canWrite }: OverviewAccess) {
  const { projectId = "" } = useParams();
  return <ProjectProfileShell key={projectId} projectId={projectId} approvals={approvals} canWrite={canWrite} />;
}

function ProjectProfileShell({ projectId, approvals, canWrite = false }: OverviewAccess & { projectId: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [readinessChoice, setReadinessChoice] = useState<boolean>();
  const [readinessCount, setReadinessCount] = useState<number>();
  const activeTab = location.pathname.split("/")[3] ?? "";
  const inConventions = conventionPages.some(([page]) => page === activeTab);
  const [preferenceRevision, setPreferenceRevision] = useState(0);
  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [harvest, setHarvest] = useState<ProfileHarvestView | null>(null);
  const [harvestError, setHarvestError] = useState<string | null>(null);
  const [outputFilter, setOutputFilter] = useState<ProfileOutputFilterView | null>(null);
  const [outputFilterError, setOutputFilterError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setProfile(await fetchProjectProfile(projectId));
      setError(null);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "无法读取项目画像");
    }
  }, [projectId]);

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
        <InlineNotice title="无法打开项目画像" tone="error" action={<button className="text-button" onClick={() => void reload()} type="button">重试</button>}>
          {error}
        </InlineNotice>
        <p className="pp-note"><Link to="/profile">换一个项目</Link></p>
      </div>
    );
  }
  if (!profile) return <div className="pp-page"><p className="pp-note">加载中…</p></div>;

  const readinessOpen = readinessChoice ?? profile.hasRetainedReportedReview !== true;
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
  const routes = (
    <Routes>
      <Route index element={<>
        <div className="project-overview-readiness" id="project-overview-readiness" hidden={!readinessOpen}>
          {readinessOpen && <OverviewReadiness projectId={profile.projectId} hasReportedReview={profile.hasRetainedReportedReview}
            canCheckConnection={profile.role === "maintainer"} onConfirmed={setReadinessCount} />}
        </div>
        <ProjectOverviewFacts profile={profile} preferenceRevision={preferenceRevision} approvals={approvals} canWrite={canWrite} />
      </>} />
      <Route path="settings" element={<>
        <ProjectRunnerSettings profile={profile} onSaved={() => {
          setPreferenceRevision((value) => value + 1);
          setReadinessCount(undefined);
        }} />
        <SettingsCard context={context} />
      </>} />
      <Route path="usage" element={<ProjectUsageTab projectId={profile.projectId} />} />
      <Route path="connection" element={<ProjectConnectionTab projectId={profile.projectId} />} />
      <Route path="conventions" element={<>
        <ProfileConventionsOverview context={context} />
        <ConventionsOperations context={context} />
      </>} />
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
        <ProjectSummary profile={profile} readinessOpen={!activeTab && readinessOpen}
          readinessCount={!activeTab ? readinessCount : undefined} onOpenReadiness={() => {
          if (!activeTab) setReadinessChoice(!readinessOpen);
          else {
            setReadinessChoice(true);
            void navigate(`/profile/${projectId}`);
          }
        }} />
      </div>
      {profile.actingAsSystemManager ? (
        <InlineNotice tone="info">你以系统管理员身份查看本项目，修改会在审计里标注。</InlineNotice>
      ) : null}
      {error ? <InlineNotice tone="error" title="刷新失败">{error}</InlineNotice> : null}
      <nav aria-label="项目主页" className="pp-tabs">
        {tab("", "概览", true)}
        <Link aria-current={inConventions ? "page" : undefined} className={inConventions ? "pp-tab active" : "pp-tab"}
          to={`/profile/${projectId}/rules`}>项目约定</Link>
        {tab("/settings", "设置")}
        {tab("/usage", "用量")}
        {tab("/connection", "接入")}
      </nav>
      {inConventions
        ? <ProfileConventionsLayout activePage={activeTab} context={context}>{routes}</ProfileConventionsLayout>
        : routes}
    </div>
  );
}

function OverviewReadiness({ projectId, canCheckConnection, hasReportedReview, onConfirmed }: {
  projectId: number;
  canCheckConnection: boolean;
  hasReportedReview?: boolean;
  onConfirmed: (count: number) => void;
}) {
  const [connection, setConnection] = useState<ProjectConnectPreviewItem | null>();
  useEffect(() => {
    if (!canCheckConnection) return;
    let current = true;
    void fetchProjectConnectStatus([projectId]).then(
      ({ projects }) => { if (current) setConnection(projects[0] ?? null); },
      () => { if (current) setConnection(null); },
    );
    return () => { current = false; };
  }, [canCheckConnection, projectId]);
  return <ProjectReviewReadiness projectId={projectId} connection={canCheckConnection ? connection : null}
    hasReportedReview={hasReportedReview} onConfirmed={onConfirmed} overview />;
}

function ConventionsOperations({ context }: { context: ProfileContext }) {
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
      <div className="pp-cards">
        <section className="pp-card">
          <div className="pp-card-head"><h2>评审偏好与画像运行记录</h2></div>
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

function SettingsCard({ context }: { context: ProfileContext }) {
  const { profile, projectId, putSettings } = context;
  const editable = profile.role === "maintainer";
  const [draft, setDraft] = useState(profile.settings);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  useEffect(() => setDraft(profile.settings), [profile.settings]);
  const differs = (a: ProfileSettings, b: ProfileSettings) => SETTING_KEYS.some((key) => a[key] !== b[key]);
  const dirty = differs(draft, profile.settings);
  const limits = PROFILE_SETTINGS_LIMITS;

  const save = async () => {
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
    <section className="settings-section pp-settings">
      <div className="settings-label">
        <h3>画像设置</h3>
        <p>注入预算按中文 1 字 ≈ 1 token 估算；超出时先裁掉正反示例，再按排序截掉规则。{editable ? "" : "只有 Maintainer 能修改。"}</p>
      </div>
      <div className="settings-card pp-settings-card">
        <label className="pp-field">
          <span>注入预算（token）</span>
          <input
            disabled={!editable}
            max={limits.injectTokenBudget.max}
            min={limits.injectTokenBudget.min}
            onChange={(event) => setDraft({ ...draft, injectTokenBudget: Number(event.currentTarget.value) })}
            step={100}
            type="number"
            value={draft.injectTokenBudget}
          />
        </label>
        <label className="pp-field">
          <span>条数上限</span>
          <input
            disabled={!editable}
            max={limits.injectMaxRules.max}
            min={limits.injectMaxRules.min}
            onChange={(event) => setDraft({ ...draft, injectMaxRules: Number(event.currentTarget.value) })}
            type="number"
            value={draft.injectMaxRules}
          />
        </label>
        <label className="pp-check">
          <input
            checked={draft.citeFooter}
            disabled={!editable}
            onChange={(event) => setDraft({ ...draft, citeFooter: event.currentTarget.checked })}
            type="checkbox"
          />
          评论尾部注明「依据项目约定 P-n」
        </label>
        <p className="pp-faint pp-settings-more">
          候选生效策略与负信号自动停用在 <Link to={`/profile/${projectId}/harvest`}>收集设置</Link>。
        </p>
        {editable ? (
          <div className="pp-settings-actions">
            <button
              className="text-button"
              disabled={saving || !differs(draft, { ...draft, ...DEFAULT_PROFILE_SETTINGS })}
              onClick={() => setDraft({ ...draft, ...Object.fromEntries(SETTING_KEYS.map((key) => [key, DEFAULT_PROFILE_SETTINGS[key]])) })}
              type="button"
            >
              恢复默认
            </button>
            <button className="text-button primary-button" disabled={!dirty || saving} onClick={() => void save()} type="button">
              {saving ? "保存中…" : "保存设置"}
            </button>
          </div>
        ) : null}
        {message ? <InlineNotice tone={message.tone}>{message.text}</InlineNotice> : null}
      </div>
    </section>
  );
}

const SETTING_KEYS = ["injectTokenBudget", "injectMaxRules", "citeFooter"] as const;
