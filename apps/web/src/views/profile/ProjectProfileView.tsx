import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ProjectConnectionTab, ProjectRunnerSettings, ProjectUsageTab } from "./ProjectProfileTabs.tsx";
import { DependenciesPage, NoticesPage } from "./ProfileDependencies.tsx";
import { IntegratedDetailPage, IntegratedListPage } from "./ProfileIntegrated.tsx";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useParams } from "react-router-dom";

import type { ProfileHarvestView, ProfileOutputFilterView, ProfileRule, ProfileSettings, ProjectProfileView as ProfileData } from "@ci-agent/shared";
import { DEFAULT_PROFILE_SETTINGS, PROFILE_SETTINGS_LIMITS } from "@ci-agent/shared";
import { ApiError, fetchProfileHarvest, fetchProfileOutputFilter, fetchProjectProfile, saveProfileSettings, type ApprovalItem } from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import { PROFILE_HARVEST_POLL_MS, profileHarvestInFlight } from "./model.ts";
import { HarvestSettingsPage } from "./ProfileHarvest.tsx";
import { OutputFilterPage } from "./ProfileOutputFilter.tsx";
import { ProjectRunSummary, ProjectSummary } from "./ProjectSummary.tsx";
import { PromptPreviewPage } from "./ProfilePromptPreview.tsx";
import { conventionPages, ProfileConventionsLayout, ProfileConventionsOverview } from "./ProfileConventions.tsx";
import { CandidateQueuePage } from "./ProfileQueue.tsx";
import { RuleEditorPage, RuleListPage } from "./ProfileRulesPages.tsx";
import { OutcomeStatsPage } from "./ProfileStatsPage.tsx";
import { ProjectRelatedTasks } from "./ProjectRelatedTasks.tsx";
import { ProjectOverrideSummary, ProjectPending, ProjectToday } from "./ProjectOverviewPanels.tsx";
import type { ProjectReadinessProgress } from "./ProjectReviewReadiness.tsx";

/**
 * 项目画像 (docs/design/project-profile-design.md §2.1.4): one page per
 * project. `/profile` opens 依赖画像 (ProfileIntegrated.tsx, §2.7.5); `/profile/:projectId/…` is the profile
 * with its tabs. Phase 2 adds the harvest card, its settings, the full
 * candidate queue and the false-positive page; phase 3 the dependency and
 * change-notice cards and pages (ProfileDependencies.tsx).
 */
export function ProjectProfileView({ approvals }: { approvals?: readonly ApprovalItem[] | undefined } = {}) {
  return (
    <Routes>
      {/* §2.7.5: the default page is 依赖画像; the project search moved into its head. */}
      <Route index element={<Navigate to="integrated" replace />} />
      <Route path="integrated" element={<IntegratedListPage />} />
      <Route path="integrated/:projectId" element={<IntegratedDetailPage />} />
      <Route path=":projectId/*" element={<ProjectProfileRoute approvals={approvals} />} />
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

function ProjectProfileRoute({ approvals }: { approvals: readonly ApprovalItem[] | undefined }) {
  const { projectId = "" } = useParams();
  return <ProjectProfileShell approvals={approvals} key={projectId} projectId={projectId} />;
}

function ProjectProfileShell({ projectId, approvals }: { projectId: string; approvals: readonly ApprovalItem[] | undefined }) {
  const location = useLocation();
  const activeTab = location.pathname.split("/")[3] ?? "";
  const inConventions = conventionPages.some(([page]) => page === activeTab);
  const [preferenceRevision, setPreferenceRevision] = useState(0);
  const [reviewReadiness, setReviewReadiness] = useState<ProjectReadinessProgress>();
  const [readinessOpen, setReadinessOpen] = useState<boolean>();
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
      <Route index element={<OverviewPage context={context} onReadiness={setReviewReadiness} preferenceRevision={preferenceRevision}
        readiness={reviewReadiness} approvals={approvals} expandedOverride={readinessOpen} />} />
      <Route path="settings" element={<>
        <ProjectRunnerSettings profile={profile} onSaved={() => setPreferenceRevision((value) => value + 1)} />
        <SettingsCard context={context} />
      </>} />
      <Route path="usage" element={<ProjectUsageTab projectId={profile.projectId} />} />
      <Route path="connection" element={<ProjectConnectionTab projectId={profile.projectId} />} />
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
        <ProjectSummary profile={profile}
          {...(reviewReadiness ? { readiness: reviewReadiness } : {})}
          {...(!activeTab && reviewReadiness ? { onToggleReadiness: () => setReadinessOpen(!reviewReadiness.open) } : {})} />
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

function OverviewPage({ context, onReadiness, preferenceRevision, expandedOverride, readiness, approvals }: {
  context: ProfileContext; onReadiness: (progress: ProjectReadinessProgress) => void;
  preferenceRevision: number; expandedOverride: boolean | undefined;
  readiness: ProjectReadinessProgress | undefined; approvals: readonly ApprovalItem[] | undefined;
}) {
  const { profile } = context;
  const [hasSuccessfulReview, setHasSuccessfulReview] = useState(false);
  return (
    <>
      <ProjectConnectionTab canCheckConnection={profile.role === "maintainer"} projectId={profile.projectId} summary
        hasSuccessfulReview={hasSuccessfulReview} onProgress={onReadiness}
        {...(expandedOverride !== undefined ? { expandedOverride } : {})} />
      <div className="project-overview-grid">
        <ProjectRunSummary profile={profile} preferenceRevision={preferenceRevision} {...(readiness ? { readiness } : {})} />
        <ProjectToday projectId={profile.projectId} />
        <ProjectRelatedTasks projectId={profile.projectId} onSuccessfulReview={setHasSuccessfulReview} />
        <ProjectOverrideSummary projectId={profile.projectId} readiness={readiness} />
        <ProjectPending approvals={approvals} profile={profile} />
      </div>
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
