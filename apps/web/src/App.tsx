import { CodingAgentAddons } from "./coding-agent-addons.ts";
import { Activity, Bell, ChevronLeft, ChevronRight, Ellipsis, ExternalLink, FolderGit2, FolderOpen, KeyRound, ListChecks, Moon, Package, RefreshCw, Search, Server, Settings, Sun } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, Navigate, Route, Routes, matchPath, useLocation, useSearchParams } from "react-router-dom";
import { ApiError, archiveApproval, cancelTask, fetchApprovals, fetchAuthSession, fetchTaskDetail, fetchTokenUsageDashboard, logout, rerunTask, type ApprovalItem, type AuthSession, type Task, type TaskDetail, type TokenUsageDashboard } from "./api.ts";
import type { CancelPhase } from "./components/TaskProgress.tsx";
import { isTaskDetailStable } from "./components/shared.ts";
import { QuickAccessPalette, isMacPlatform } from "./components/QuickAccessPalette.tsx";
import { ConsoleLanguageSelect } from "./components/ConsoleLanguageSelect.tsx";
import { TaskLocaleContext, useBrowserTaskLocale } from "./components/task-i18n.ts";
import { GuideButton, GuideProvider } from "./components/onboarding/Guide.tsx";
import { QueueGuide } from "./components/onboarding/QueueGuide.tsx";
import { InlineNotice } from "./components/ui/inline-notice.tsx";
import { OAuthHelp } from "./components/onboarding/ConnectionChecks.tsx";
import { getQuickAccessMessages } from "./components/quick-access-i18n.ts";
import { ProjectStarsContext, useProjectStars } from "./use-project-stars.ts";
import { useTheme, usePolling } from "./hooks.ts";
import { taskGroupKey } from "@ci-agent/shared";
import { approvalNotificationBody, filterApprovals, groupApprovals, isApprovalMine, taskMatchesFilter, type ApprovalActorFilter, type ApprovalGroupBy, type ApprovalTypeFilter, type Filter } from "./task-status.ts";
import { ApprovalsView } from "./views/ApprovalsView.tsx";
import { ProjectsView } from "./views/ProjectsView.tsx";
import { ProjectProfileView } from "./views/profile/ProjectProfileView.tsx";
import { PersonalCredentialsPage, PersonalSettingsPage } from "./views/settings/PersonalSettingsPage.tsx";
import { SkillPackagesView } from "./views/skills/SkillPackagesView.tsx";
import { GroupBreadcrumbs, GroupSettingsPage } from "./views/settings/GroupSettingsPage.tsx";
import { ProjectManagement } from "./views/settings/ProjectManagement.tsx";
import { groupScope, legacySettingsLink, localSettingsReturn } from "./views/settings/scope-links.ts";
import { SettingsLayout } from "./views/settings/SettingsLayout.tsx";
import { SystemSettingsPage } from "./views/settings/SystemSettingsPage.tsx";
import { TasksView } from "./views/TasksView.tsx";
import { knownTasks } from "./task-groups.ts";
import { useTaskGroupQueue } from "./use-task-groups.ts";
import { TokenUsageDashboardView } from "./views/TokenUsageDashboardView.tsx";

export { BrowserArtifactsPanel } from "./components/BrowserArtifactsPanel.tsx";
export { RawLogStream } from "./components/RawLogStream.tsx";
export { TokenUsagePanel } from "./components/TokenUsagePanel.tsx";
export { TokenUsageDashboardView } from "./views/TokenUsageDashboardView.tsx";
export { TranscriptStream, turnStaysOpen } from "./components/transcript.tsx";

type View = "tasks" | "dashboard" | "approvals" | "skills" | "profile" | "settings";

const navItems = [
  { to: "/tasks", view: "tasks" as const, icon: ListChecks, primary: true },
  { to: "/projects", view: "profile" as const, icon: FolderOpen, primary: true },
  { to: "/dashboard", view: "dashboard" as const, icon: Activity, primary: true },
  { to: "/skills", view: "skills" as const, icon: Package, primary: true },
  { to: "/approvals", view: "approvals" as const, icon: Bell },
];

const APPROVAL_NOTIFICATION_KEY = "ci-agent.approvalNotificationsEnabled";
const APPROVAL_NOTIFICATION_SCOPE_KEY = "ci-agent.approvalNotificationScope";
const filterValues = new Set<Filter>(["all", "running", "blocked", "failed", "completed"]);
const approvalTypeValues = new Set<ApprovalTypeFilter>(["all", "issue", "merge_request"]);
const approvalGroupValues = new Set<ApprovalGroupBy>(["project", "type"]);
const approvalActorValues = new Set<ApprovalActorFilter>(["mine", "all"]);

export type ApprovalNotificationScope = ApprovalActorFilter;

function readNotificationScope(): ApprovalNotificationScope {
  const stored = window.localStorage.getItem(APPROVAL_NOTIFICATION_SCOPE_KEY);
  return stored === "all" ? "all" : "mine";
}

function viewFromPath(pathname: string): View {
  if (pathname.startsWith("/dashboard")) {
    return "dashboard";
  }
  if (pathname.startsWith("/approvals")) {
    return "approvals";
  }
  if (pathname.startsWith("/skills")) {
    return "skills";
  }
  if (pathname.startsWith("/profile") || pathname === "/projects" || pathname.startsWith("/projects/")) {
    return "profile";
  }
  if (pathname.startsWith("/settings")) {
    return "settings";
  }
  return "tasks";
}

function readParam<T extends string>(params: URLSearchParams, key: string, allowed: Set<T>, fallback: T): T {
  const value = params.get(key);
  return value && allowed.has(value as T) ? (value as T) : fallback;
}

/** Two-letter monogram for the avatar fallback in the topbar. */
function initials(username: string): string {
  return username.slice(0, 2).toUpperCase();
}

// The GitLab host is never sent to the browser on its own; profileUrl is the only
// field that carries it, so fall back to the username alone when it is absent.
function instanceCrumb(user: AuthSession["user"]): string {
  if (!user.profileUrl) {
    return user.username;
  }
  try {
    return `${new URL(user.profileUrl).host} · ${user.username}`;
  } catch {
    return user.username;
  }
}

// The review view is a standalone full-width page reached from GitLab notes
// (docs/design/review-view-design.md §7); it keeps the console shell, its
// pollers and its navigation out of the way. Loaded on demand.
const ReviewViewPage = lazy(() => import("./views/review/ReviewViewPage.tsx").then((module) => ({ default: module.ReviewViewPage })));

export function Root() {
  const location = useLocation();
  const compareId = matchPath("/reviews/:id/compare", location.pathname)?.params.id;
  const reviewId = compareId ?? matchPath("/reviews/:id", location.pathname)?.params.id;
  if (reviewId) {
    return (
      <Suspense fallback={null}>
        <ReviewViewPage compare={Boolean(compareId)} id={reviewId} key={reviewId} />
      </Suspense>
    );
  }
  return <App />;
}

export function App() {
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [theme, toggleTheme] = useTheme();
  const taskLocale = useBrowserTaskLocale();
  const en = taskLocale === "en";
  const quickAccessMessages = getQuickAccessMessages(taskLocale);
  const pages = quickAccessMessages.pages;
  useEffect(() => {
    const previous = document.documentElement.lang;
    document.documentElement.lang = taskLocale;
    return () => { document.documentElement.lang = previous; };
  }, [taskLocale]);

  /** For the 404 fallback, which runs from a poll callback that must not depend on the queue. */
  const tasksRef = useRef<Task[]>([]);
  /** The queue hook is created after the 401 handler it needs; this lets the handler reach its reset. */
  const resetQueueRef = useRef<() => void>(() => undefined);
  const [approvalRows, setApprovals] = useState<ApprovalItem[]>([]);
  const [approvalRead, setApprovalRead] = useState<{ viewer: number; failed: boolean }>();
  const [cancellation, setCancellation] = useState<{ id: string; phase: CancelPhase }>();
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [approvalNotificationsEnabled, setApprovalNotificationsEnabled] = useState(() =>
    window.localStorage.getItem(APPROVAL_NOTIFICATION_KEY) === "true",
  );
  const [approvalNotificationScope, setApprovalNotificationScope] = useState<ApprovalNotificationScope>(readNotificationScope);
  const [auth, setAuth] = useState<AuthSession | null>();
  const viewerId = auth?.user.id;
  const approvalState = approvalRead?.viewer === viewerId ? approvalRead : undefined;
  const approvals = approvalState && !approvalState.failed ? approvalRows : [];
  useEffect(() => setCancellation(undefined), [auth?.user.id]);
  const projectStars = useProjectStars(auth?.user.id);
  /** Notification callbacks are created before `auth` settles; read the latest via ref. */
  const authRef = useRef<AuthSession | null | undefined>(undefined);
  const [rerunningTaskId, setRerunningTaskId] = useState<string | null>(null);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [approvalsError, setApprovalsError] = useState<string | null>(null);
  const [tokenUsageDashboard, setTokenUsageDashboard] = useState<TokenUsageDashboard | null>(null);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [runnersRefreshToken, setRunnersRefreshToken] = useState(0);
  const [quickAccessOpen, setQuickAccessOpen] = useState(false);
  const [quickAccessRefreshRevision, setQuickAccessRefreshRevision] = useState(0);
  const knownApprovalIds = useRef<Set<string> | null>(null);

  const requestedView = viewFromPath(location.pathname);
  const [moreNavOpen, setMoreNavOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const accountButton = useRef<HTMLButtonElement>(null);
  const groupPath = matchPath("/settings/group", location.pathname) ? groupScope(searchParams) : null;
  const managingProjects = Boolean(matchPath("/projects/manage", location.pathname));
  const projectSettings = Boolean(matchPath("/profile/:projectId/settings", location.pathname));
  const settingsOrigin = localSettingsReturn(location.state?.settingsReturn);
  const settingsReturn = requestedView === "settings"
    ? settingsOrigin ?? { pathname: groupPath ? "/projects" : "/tasks" }
    : { pathname: location.pathname, search: location.search, hash: location.hash };

  useEffect(() => {
    setMoreNavOpen(false);
    setAccountOpen(false);
  }, [location.pathname, location.hash]);
  const activeView = requestedView === "skills" && auth && !auth.skillRegistryEnabled
    ? "tasks"
    : requestedView;
  const selectedId = searchParams.get("task");
  const projectParam = activeView === "tasks" ? searchParams.get("project") : null;
  const projectId = projectParam && /^[1-9]\d*$/.test(projectParam) && Number(projectParam) <= 2_147_483_647
    ? Number(projectParam)
    : undefined;
  const queueScope = searchParams.get("scope");
  const visibleDetail = detail?.task.id === selectedId && (projectId === undefined || detail.task.project.id === projectId) ? detail : null;
  // A scope switch can intentionally hide the selected task. Remember that
  // choice on this history entry only, never on a copied link or another user.
  const queueSelection = location.state?.queueSelection;
  const fromQueue = queueSelection?.taskId === selectedId && queueSelection?.userId === auth?.user.id;
  const enteringTask = (location.pathname === "/tasks" || location.pathname === "/") &&
    selectedId && !fromQueue && projectId === undefined && queueScope !== "all";
  const targetProject = visibleDetail?.task.project.id;
  const linkedScope = enteringTask && targetProject !== undefined && (projectStars.ids || projectStars.error)
    ? projectStars.ids?.includes(targetProject) ? "starred" : "all"
    : undefined;
  const starredOnly = projectId === undefined && (linkedScope ?? queueScope) !== "all";
  const filter = readParam(searchParams, "filter", filterValues, "all");
  const approvalProjectFilter = searchParams.get("aproject") ?? "all";
  const approvalTypeFilter = readParam(searchParams, "atype", approvalTypeValues, "all");
  const approvalGroupBy = readParam(searchParams, "agroup", approvalGroupValues, "project");
  const approvalActorFilter = readParam(searchParams, "aactor", approvalActorValues, "mine");
  const selectedIdRef = useRef(selectedId);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    if (authRef.current?.user.id !== auth?.user.id) {
      knownApprovalIds.current = null;
      setApprovalRead(undefined);
      setApprovals([]);
      setApprovalsError(null);
    }
    authRef.current = auth;
  }, [auth]);

  useEffect(() => {
    void fetchAuthSession().then(setAuth).catch(() => setAuth(null));
  }, []);

  // react-router hands out a new `setSearchParams` on every URL change. Anything
  // memoised on it (and, transitively, the polling callbacks) would be rebuilt
  // each time `?task=` is written, restarting the pollers mid-request. Route
  // through a ref so the update helpers stay stable for the app's lifetime.
  const setSearchParamsRef = useRef({ setSearchParams, state: location.state });
  useEffect(() => {
    setSearchParamsRef.current = { setSearchParams, state: location.state };
  }, [setSearchParams, location.state]);

  const updateParams = useCallback(
    (mutate: (params: URLSearchParams) => void, options?: { replace?: boolean; queueTask?: string | null }) => {
      const current = setSearchParamsRef.current;
      current.setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          mutate(next);
          if (prev.get("task") !== next.get("task")) next.delete("session");
          return next;
        },
        {
          replace: options?.replace,
          state: options?.queueTask
            ? { queueSelection: { userId: authRef.current?.user.id, taskId: options.queueTask } }
            : current.state,
        },
      );
    },
    [],
  );

  const setDefaultedParam = useCallback(
    (key: string, value: string, fallback: string) => {
      updateParams((params) => {
        if (value === fallback) {
          params.delete(key);
        } else {
          params.set(key, value);
        }
      });
    },
    [updateParams],
  );

  const selectTask = useCallback(
    (taskId: string, options?: { replace?: boolean }) => {
      selectedIdRef.current = taskId;
      updateParams((params) => params.set("task", taskId), { ...options, queueTask: taskId });
    },
    [updateParams],
  );

  const handleUnauthorized = useCallback((loadError: unknown) => {
    if (!(loadError instanceof ApiError) || loadError.status !== 401) {
      return false;
    }
    setAuth(null);
    resetQueueRef.current();
    setApprovals([]);
    setDetail(null);
    setDetailError(null);
    setTasksError(null);
    setApprovalsError(null);
    setTokenUsageDashboard(null);
    setDashboardError(null);
    return true;
  }, []);

  const handleSkillUnauthorized = useCallback(() => {
    setAuth(null);
    resetQueueRef.current();
    setApprovals([]);
    setDetail(null);
  }, []);

  const changeProjectScope = useCallback((starred: boolean) => {
    const scope = starred ? "starred" : "all";
    if (scope === queueScope && !enteringTask) return;
    const taskId = selectedIdRef.current;
    updateParams((params) => {
      if (taskId) params.set("task", taskId);
      params.set("scope", scope);
    }, { queueTask: taskId });
  }, [enteringTask, queueScope, updateParams]);

  useEffect(() => {
    if (!linkedScope || location.pathname !== "/tasks" || selectedIdRef.current !== selectedId) return;
    updateParams((params) => params.set("scope", linkedScope), { replace: true, queueTask: selectedId });
  }, [linkedScope, location.pathname, selectedId, updateParams]);

  const defaultStarredIsEmpty = useCallback(() => {
    updateParams((params) => params.set("scope", "all"), { replace: true });
  }, [updateParams]);
  const queue = useTaskGroupQueue({
    enabled: Boolean(auth) && !(enteringTask && !linkedScope && !detailError),
    autoSelectHead: Boolean(matchPath("/tasks", location.pathname)),
    filter,
    projectId,
    starred: starredOnly,
    onEmptyHead: location.pathname === "/tasks" && !enteringTask && starredOnly && queueScope === null && filter === "all"
      ? defaultStarredIsEmpty : undefined,
    starRevision: projectStars.revision,
    selectedId,
    selectTask,
    onUnauthorized: handleUnauthorized,
  });
  resetQueueRef.current = queue.reset;
  tasksRef.current = knownTasks(queue.groups);
  const refreshTasks = queue.refresh;

  const notifyNewApprovals = useCallback(
    (next: ApprovalItem[]) => {
      const known = knownApprovalIds.current;
      knownApprovalIds.current = new Set(next.map((approval) => approval.id));
      if (!known || !approvalNotificationsEnabled || !("Notification" in window) || Notification.permission !== "granted") {
        return;
      }
      const viewer = authRef.current?.user;
      for (const approval of next) {
        if (known.has(approval.id)) {
          continue;
        }
        if (approvalNotificationScope === "mine" && viewer && !isApprovalMine(approval, viewer)) {
          continue;
        }
        new Notification(`新待审批计划: ${approval.project.pathWithNamespace}`, {
          body: approvalNotificationBody(approval),
        });
      }
    },
    [approvalNotificationScope, approvalNotificationsEnabled],
  );

  const applyApprovals = useCallback(
    (next: ApprovalItem[]) => {
      if (viewerId === undefined || authRef.current?.user.id !== viewerId) return;
      setApprovalRead({ viewer: viewerId, failed: false });
      setApprovals(next);
      notifyNewApprovals(next);
      setApprovalsError(null);
    },
    [notifyNewApprovals, viewerId],
  );

  const handleApprovalsError = useCallback(
    (loadError: unknown) => {
      if (viewerId === undefined || authRef.current?.user.id !== viewerId || handleUnauthorized(loadError)) return;
      setApprovalRead({ viewer: viewerId, failed: true });
      setApprovalsError(null);
    },
    [handleUnauthorized, viewerId],
  );

  const refreshApprovals = usePolling({
    enabled: Boolean(auth),
    // Keep the last successful cadence during a read failure, without exposing its links.
    intervalMs: activeView === "approvals" || (activeView === "tasks" && approvalState && approvalRows.some(item => item.needsYourReview))
      ? 10_000 : 60_000,
    load: fetchApprovals,
    onData: applyApprovals,
    onError: handleApprovalsError,
  });

  const archivePendingApproval = useCallback(async (approval: ApprovalItem) => {
    try {
      await archiveApproval(approval.id);
      await refreshApprovals();
    } catch (archiveError) {
      if (archiveError instanceof ApiError && archiveError.status === 409) await refreshApprovals();
      if (authRef.current?.user.id !== viewerId || handleUnauthorized(archiveError)) return;
      setApprovalsError(archiveError instanceof Error ? archiveError.message : String(archiveError));
    }
  }, [handleUnauthorized, refreshApprovals, viewerId]);

  const loadTokenUsageDashboard = useCallback(() => fetchTokenUsageDashboard(), []);

  const applyTokenUsageDashboard = useCallback((next: TokenUsageDashboard) => {
    setTokenUsageDashboard(next);
    setDashboardError(null);
  }, []);

  const handleDashboardError = useCallback(
    (loadError: unknown) => {
      if (handleUnauthorized(loadError)) return;
      setDashboardError(loadError instanceof Error ? loadError.message : String(loadError));
    },
    [handleUnauthorized],
  );

  const refreshDashboard = useCallback(async () => {
    try {
      applyTokenUsageDashboard(await loadTokenUsageDashboard());
    } catch (loadError) {
      handleDashboardError(loadError);
    }
  }, [applyTokenUsageDashboard, handleDashboardError, loadTokenUsageDashboard]);

  usePolling({
    enabled: Boolean(auth) && activeView === "dashboard",
    intervalMs: 60_000,
    load: loadTokenUsageDashboard,
    onData: applyTokenUsageDashboard,
    onError: handleDashboardError,
  });

  const toggleApprovalNotifications = useCallback(async (enabled: boolean) => {
    if (enabled && "Notification" in window && Notification.permission === "default") {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setApprovalNotificationsEnabled(false);
        window.localStorage.setItem(APPROVAL_NOTIFICATION_KEY, "false");
        return;
      }
    }
    setApprovalNotificationsEnabled(enabled);
    window.localStorage.setItem(APPROVAL_NOTIFICATION_KEY, String(enabled));
  }, []);

  const changeApprovalNotificationScope = useCallback((scope: ApprovalNotificationScope) => {
    setApprovalNotificationScope(scope);
    window.localStorage.setItem(APPROVAL_NOTIFICATION_SCOPE_KEY, scope);
  }, []);

  const changeApprovalProjectFilter = useCallback((project: string) => setDefaultedParam("aproject", project, "all"), [setDefaultedParam]);
  const changeApprovalTypeFilter = useCallback((type: ApprovalTypeFilter) => setDefaultedParam("atype", type, "all"), [setDefaultedParam]);
  const changeApprovalGroupBy = useCallback((groupBy: ApprovalGroupBy) => setDefaultedParam("agroup", groupBy, "project"), [setDefaultedParam]);
  const changeApprovalActorFilter = useCallback((actor: ApprovalActorFilter) => setDefaultedParam("aactor", actor, "mine"), [setDefaultedParam]);

  const rerunSelectedTask = useCallback(
    async (task: Task, agent?: Task["agent"], workspaceMode?: "inherit" | "fresh") => {
      setRerunningTaskId(task.id);
      try {
        const result = await rerunTask(task.id, { agent, workspaceMode });
        setTasksError(null);
        await refreshTasks();
        if (result.status === "verified") {
          if (selectedIdRef.current === result.taskId) setDetail(null);
        } else selectTask(result.taskId);
      } catch (rerunError) {
        setTasksError(rerunError instanceof Error ? rerunError.message : String(rerunError));
        // A failed preview can publish a new phase result without creating a
        // task or changing FAILED. Reload only the still-selected original.
        if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && selectedIdRef.current === task.id) setDetail(null);
      } finally {
        setRerunningTaskId(null);
      }
    },
    [refreshTasks, selectTask],
  );

  const detailRead = useRef(0);
  useEffect(() => () => { detailRead.current++; }, [auth?.user.id, projectId, selectedId]);
  const loadDetail = useCallback(async () => {
    if (!selectedId) {
      return null;
    }
    // Terminal readbacks run even when the poller is stopped. Both paths
    // share a sequence so a pre-close snapshot or error cannot win later.
    const read = ++detailRead.current;
    const current = () => read === detailRead.current && selectedIdRef.current === selectedId;
    const next = await fetchTaskDetail(selectedId).catch(error => {
      if (!current()) return null;
      throw error;
    });
    if (!next || !current()) return null;
    if (projectId !== undefined && next.task.project.id !== projectId) throw new ApiError(404, "Task not found");
    // A recovered response can match the previous snapshot and skip onData.
    setDetailError(null);
    // Only a current read can clear a lost reply. A denial also needs fresh
    // permission, and acceptance stays fenced until the task turns terminal.
    setCancellation(current => {
      if (!current || current.id !== next.task.id) return current;
      if (current.phase === "unknown" || current.phase === "ignored" ||
          (current.phase === "denied" && next.queueWait?.canCancel === true)) return undefined;
      return current;
    });
    return next;
  }, [projectId, selectedId]);
  const applyPolledDetail = useCallback((next: TaskDetail | null) => {
    if (next) setDetail(next);
  }, []);

  /**
   * A stale `?task=` (deleted by retention, or copied from another
   * deployment) would otherwise pin a "Task not found" banner on every poll
   * with nothing to dismiss it. Fall back to the head of the loaded queue;
   * merely clearing is not enough, because the list usually landed first
   * and the poller drops identical responses, so `applyTasks` would not run
   * again to pick a selection.
   */
  const handleMissingTask = useCallback(
    (loadError: unknown, taskId: string | null) => {
      if (!(loadError instanceof ApiError) || loadError.status !== 404) return false;
      if (selectedIdRef.current === taskId) {
        const head = tasksRef.current.find((task) => task.id !== taskId);
        if (head) {
          selectTask(head.id, { replace: true });
        } else {
          selectedIdRef.current = null;
          updateParams((params) => params.delete("task"), { replace: true });
        }
      }
      return true;
    },
    [selectTask, updateParams],
  );

  const handleDetailError = useCallback(
    (loadError: unknown) => {
      if (selectedIdRef.current !== selectedId || handleUnauthorized(loadError) || handleMissingTask(loadError, selectedId)) return;
      setDetailError(loadError instanceof Error ? loadError.message : String(loadError));
    },
    [handleMissingTask, handleUnauthorized, selectedId],
  );

  const refreshDetail = useCallback(async (requireFreshState = false) => {
    const taskId = selectedId;
    try {
      const next = await loadDetail();
      if (!next) return;
      if (selectedIdRef.current === taskId) {
        setDetail(next);
        return next;
      }
    } catch (loadError) {
      if (handleUnauthorized(loadError) || handleMissingTask(loadError, taskId) || selectedIdRef.current !== taskId) return;
      setDetailError(loadError instanceof Error ? loadError.message : String(loadError));
      if (requireFreshState) throw loadError;
    }
  }, [handleMissingTask, handleUnauthorized, loadDetail, selectedId]);

  const refreshActiveDetail = usePolling({
    enabled: Boolean(auth && selectedId && (!visibleDetail || !isTaskDetailStable(visibleDetail.task)
      || visibleDetail.browserRecordingPending || visibleDetail.projectSlot?.state === "held")),
    intervalMs: 5_000,
    load: loadDetail,
    onData: applyPolledDetail,
    onError: handleDetailError,
  });

  const refreshAll = useCallback(async () => {
    await Promise.all([
      refreshTasks(),
      refreshApprovals(),
      refreshActiveDetail() ?? refreshDetail(),
      ...(activeView === "dashboard" ? [refreshDashboard()] : []),
    ]);
    if (activeView === "settings" || projectSettings) {
      setRunnersRefreshToken((value) => value + 1);
    }
    setQuickAccessRefreshRevision((value) => value + 1);
  }, [activeView, projectSettings, refreshApprovals, refreshDashboard, refreshActiveDetail, refreshDetail, refreshTasks]);

  useEffect(() => {
    setDetail(null);
    setDetailError(null);
  }, [selectedId]);

  const observeTask = () => {
    // A manual tick supersedes any in-flight pre-cancel read in this poller.
    void (refreshActiveDetail() ?? refreshDetail());
  };
  const cancelSelectedTask = async (task: Task) => {
    if (selectedIdRef.current !== task.id || (cancellation?.id === task.id && cancellation.phase === "sending")) return;
    const request = { id: task.id, phase: "sending" as const };
    setCancellation(request);
    let phase: CancelPhase;
    try {
      phase = await cancelTask(task.id) ? "accepted" : "ignored";
    } catch (error) {
      if (handleUnauthorized(error)) return;
      phase = error instanceof ApiError && (error.status === 403 || error.status === 404) ? "denied" : "unknown";
    }
    setCancellation(current => current === request ? { id: task.id, phase } : current);
    if (selectedIdRef.current === task.id) observeTask();
    void refreshTasks();
    if (phase === "accepted") void refreshApprovals();
  };

  const visibleApprovals = useMemo(
    () => filterApprovals(approvals, {
      project: approvalProjectFilter,
      type: approvalTypeFilter,
      actor: approvalActorFilter,
      viewer: auth?.user,
    }),
    [approvalActorFilter, approvalProjectFilter, approvalTypeFilter, approvals, auth?.user],
  );
  const approvalGroups = useMemo(() => groupApprovals(visibleApprovals, approvalGroupBy), [approvalGroupBy, visibleApprovals]);
  // Project pills follow the actor scope so "mine" doesn't offer projects with nothing in them.
  const approvalProjects = useMemo(
    () => [...new Set(
      filterApprovals(approvals, { project: "all", type: "all", actor: approvalActorFilter, viewer: auth?.user })
        .map((approval) => approval.project.pathWithNamespace),
    )].sort(),
    [approvalActorFilter, approvals, auth?.user],
  );
  const myApprovalCount = useMemo(
    () => (auth ? approvals.filter((approval) => isApprovalMine(approval, auth.user)).length : 0),
    [approvals, auth],
  );

  const selectedTask = visibleDetail?.task
    ?? (queue.selectedRow?.row.task.id === selectedId ? queue.selectedRow.row.task : undefined)
    ?? tasksRef.current.find((task) => task.id === selectedId)
    ?? null;
  const preferGroup = queue.preferGroup;
  const changeFilter = useCallback((next: Filter) => {
    if (next === filter) return;
    if (selectedTask?.id === selectedId && !taskMatchesFilter(selectedTask, next)) {
      preferGroup(next, taskGroupKey(selectedTask));
      selectedIdRef.current = null;
      updateParams((params) => {
        params.delete("task");
        if (next === "all") params.delete("filter");
        else params.set("filter", next);
      });
    } else setDefaultedParam("filter", next, "all");
  }, [filter, preferGroup, selectedId, selectedTask, setDefaultedParam, updateParams]);
  const visibleError = activeView === "approvals"
    ? approvalsError
    : activeView === "dashboard"
      ? dashboardError
      : activeView === "skills" || activeView === "profile"
        ? null
      // With nothing loaded the queue shows its own error and retry in the list.
      : tasksError ?? (activeView === "tasks" ? detailError : null) ?? (queue.groups.length ? queue.error : null);
  const approvalCount = approvals.length;
  const approvalNotice = !approvalState
    ? <p role="status">{en ? "Checking pending plans…" : "正在核对待审批计划…"}</p>
    : approvalState.failed ? <InlineNotice tone="error" action={
      <button type="button" className="text-button" onClick={refreshApprovals}>{en ? "Check again" : "重新检查"}</button>
    }>{en ? "Could not refresh pending plans." : "暂时无法核对待审批计划。"}</InlineNotice> : null;

  if (auth === undefined) {
    return (
      <main className="oauth-login">
        <p>正在验证 GitLab 身份…</p>
      </main>
    );
  }
  if (auth === null) {
    const returnTo = encodeURIComponent(`${window.location.pathname}${window.location.search}${window.location.hash}`);
    return (
      <main className="oauth-login">
        <h1>使用 GitLab 登录</h1>
        <p>授权 CI Agent 读取项目并以你的身份执行写操作；项目权限仍由你的 GitLab 成员权限决定。</p>
        <a className="text-button" href={`/api/auth/gitlab/start?returnTo=${returnTo}`}>使用 GitLab 登录</a>
        <TaskLocaleContext.Provider value={taskLocale}><OAuthHelp /></TaskLocaleContext.Provider>
      </main>
    );
  }

  const inPreferences = location.pathname === "/settings/personal";
  const personalSettings = inPreferences || location.pathname === "/settings/credentials";
  const viewTitles: Record<View, string> = {
    tasks: pages.tasks, dashboard: pages.usage, approvals: pages.approvals,
    skills: pages.skills, profile: pages.projects, settings: en ? "Settings" : "设置",
  };
  const preferencesLabel = en ? pages.preferences : "偏好";
  const credentialsLabel = en ? "Credentials" : "凭证";
  const personalLabel = en ? "My settings" : "我的设置";
  const systemLabel = auth.canManageAgentAuth ? pages.systemAdmin : pages.deploymentStatus;
  const activeTitle = personalSettings ? (inPreferences ? preferencesLabel : credentialsLabel)
    : groupPath ? `${groupPath.split("/").at(-1)} · ${en ? "Group settings" : "群组设置"}`
    : activeView === "settings" ? systemLabel : viewTitles[activeView];
  const docsLabel = en ? "Documentation (opens in a new tab)" : "文档（在新标签页打开）";
  const quickAccessShortcutHint = isMacPlatform() ? "⌘K" : "Ctrl K";
  const returnTitle = viewTitles[viewFromPath(settingsReturn.pathname ?? "/tasks")];
  const visibleNav = navItems.filter((item) =>
    (item.to !== "/skills" || auth.skillRegistryEnabled));
  // Queue groups already have the viewer's access checks and activity order.
  const recentProjects: Task["project"][] = [];
  for (const { project } of queue.groups) {
    if (project.id > 0 && !recentProjects.some((item) => item.id === project.id)) recentProjects.push(project);
    if (recentProjects.length === 3) break;
  }
  const projectSection = activeView === "profile" || groupPath !== null;
  const renderNavItem = (item: typeof navItems[number]) => (
    <NavLink
      aria-current={item.to === "/projects" && projectSection ? "page" : undefined}
      className={({ isActive }) => (isActive || (item.to === "/projects" && projectSection) ? "nav-item active" : "nav-item")}
      key={item.to}
      state={queueSelection ? { queueSelection } : undefined}
      to={{ pathname: item.to, search: location.search }}
    >
      <item.icon aria-hidden="true" size={15} />
      <span>{viewTitles[item.view]}</span>
      {item.to === "/approvals" && approvalCount > 0 ? <em className="nav-badge">{approvalCount}</em> : null}
    </NavLink>
  );

  const shell = (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <img alt="" height={30} src={theme === "dark" ? "/logo-dark.svg" : "/logo.svg"} width={30} />
          </div>
          <div>
            <strong>CI Agent</strong>
            <span>{en ? "GitLab bot" : "GitLab 机器人"}</span>
          </div>
        </div>
        {personalSettings ? (
          <nav aria-label={en ? "Personal settings navigation" : "个人设置导航"} className="nav-list personal-settings-nav">
            <Link aria-label={en ? `Back to ${returnTitle}` : `返回${returnTitle}`} className="nav-item settings-return" to={settingsReturn}>
              <ChevronLeft aria-hidden="true" size={14} />
              <span>{returnTitle}</span>
            </Link>
            <div className="personal-settings-owner">
              <strong>{personalLabel}</strong>
              <span title={instanceCrumb(auth.user)}>@{auth.user.username}</span>
            </div>
            <NavLink className="nav-item" state={{ settingsReturn }} to="/settings/personal#preferences">{preferencesLabel}</NavLink>
            <NavLink className="nav-item" state={{ settingsReturn }} to="/settings/credentials">{pages.credentials}</NavLink>
          </nav>
        ) : <nav
          className="nav-list"
          aria-label={en ? "Main navigation" : "主导航"}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setMoreNavOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !moreNavOpen) return;
            setMoreNavOpen(false);
            moreButton.current?.focus();
          }}
        >
          {visibleNav.filter((item) => item.primary).map(renderNavItem)}
          <button
            aria-controls="nav-extras"
            aria-expanded={moreNavOpen}
            aria-label={en ? "More navigation" : "更多导航"}
            className="nav-item nav-more"
            onClick={() => setMoreNavOpen((open) => !open)}
            ref={moreButton}
            type="button"
          >
            <Ellipsis aria-hidden="true" size={18} />
            <span className="nav-more-label">{en ? "More" : "更多"}</span>
          </button>
          <div className="nav-extras" data-open={moreNavOpen} id="nav-extras">
            {visibleNav.filter((item) => !item.primary).map(renderNavItem)}
            <NavLink
              className={({ isActive }) => (isActive ? "nav-item active" : "nav-item")}
              state={{ settingsReturn }}
              to="/settings/system"
            >
              <Server aria-hidden="true" size={15} />
              <span>{systemLabel}</span>
            </NavLink>
            {auth.user.profileUrl ? (
              <a className="nav-item nav-profile" href={auth.user.profileUrl} target="_blank" rel="noreferrer">
                <ExternalLink aria-hidden="true" size={15} />
                <span>{pages.gitlabProfile}</span>
              </a>
            ) : null}
          </div>
        </nav>}
        {!personalSettings && recentProjects.length > 0 && (
          <nav aria-label={quickAccessMessages.groups.recentProjects} className="recent-projects">
            <h2>{quickAccessMessages.groups.recentProjects}</h2>
            {recentProjects.map(({ id, pathWithNamespace }) => (
              <Link className="nav-item" key={id} title={pathWithNamespace} to={`/profile/${id}`}>
                <FolderGit2 aria-hidden="true" size={15} />
                <span>{pathWithNamespace.split("/").at(-1)}</span>
              </Link>
            ))}
          </nav>
        )}
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div className="topbar-copy">
            {groupPath && <GroupBreadcrumbs path={groupPath} />}
            {personalSettings && <span className="personal-crumb">{personalLabel}<ChevronRight aria-hidden="true" size={14} /></span>}
              <h1 title={groupPath ?? instanceCrumb(auth.user)}>{activeTitle}</h1>
            {activeView === "settings" && !personalSettings
              ? <Link className="settings-return" to={settingsReturn}>{en ? "Back" : "返回"}</Link>
              : managingProjects || (projectSettings && settingsOrigin)
                ? <Link className="settings-return" to={settingsOrigin ?? "/projects"}>{en ? "Back" : "返回"}</Link>
                : null}
          </div>
          <div className="topbar-actions">
            <GuideButton />
            <button
              aria-keyshortcuts="Meta+K Control+K"
              aria-label={quickAccessMessages.triggerLabel}
              className="text-button topbar-quick-access"
              onClick={() => setQuickAccessOpen(true)}
              type="button"
            >
              <Search aria-hidden="true" size={13} />
              <span>{quickAccessMessages.triggerLabel}</span>
              <kbd className="topbar-kbd">{quickAccessShortcutHint}</kbd>
            </button>
            <a
              aria-label={docsLabel}
              className="text-button topbar-docs"
              href={auth.docsUrl}
              rel="noopener noreferrer"
              target="_blank"
              title={docsLabel}
            >
              {pages.docs}
              <ExternalLink aria-hidden="true" size={12} />
            </a>
            <button className="icon-button" onClick={() => void refreshAll()} aria-label={en ? quickAccessMessages.actions.refreshData : "刷新"} type="button">
              <RefreshCw size={15} />
            </button>
            <button
              className="icon-button"
              onClick={toggleTheme}
              aria-label={theme === "dark" ? quickAccessMessages.actions.switchToLight : quickAccessMessages.actions.switchToDark}
              type="button"
            >
              {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <div className="topbar-identity">
              <div
                className="account-nav"
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setAccountOpen(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && accountOpen) {
                    event.preventDefault();
                    setAccountOpen(false);
                    accountButton.current?.focus();
                    return;
                  }
                  if (event.target instanceof HTMLSelectElement) return;
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  const links = [...event.currentTarget.querySelectorAll<HTMLAnchorElement>(".account-links a")];
                  const current = links.findIndex((link) => link === event.target);
                  const step = event.key === "ArrowDown" ? 1 : -1;
                  const index = current === -1 ? (step > 0 ? 0 : links.length - 1)
                    : (current + step + links.length) % links.length;
                  setAccountOpen(true);
                  requestAnimationFrame(() => links[index]?.focus());
                }}
              >
                <button
                  aria-controls="account-links"
                  aria-expanded={accountOpen}
                  aria-label={en ? `Account menu for @${auth.user.username}` : `@${auth.user.username} 的个人菜单`}
                  className="operator-identity"
                  title={instanceCrumb(auth.user)}
                  onClick={() => setAccountOpen((open) => !open)}
                  ref={accountButton}
                  type="button"
                >
                  {auth.user.avatarUrl ? (
                    <img alt="" className="operator-avatar" src={auth.user.avatarUrl} />
                  ) : (
                    <span aria-hidden="true" className="operator-initials">{initials(auth.user.username)}</span>
                  )}
                </button>
                <nav aria-label={en ? "Account menu" : "个人菜单"} className="account-links" hidden={!accountOpen} id="account-links"
                  onClick={event => { if (event.target instanceof Element && event.target.closest("a")) setAccountOpen(false); }}>
                  <Link className="nav-item" state={{ settingsReturn }} to="/settings/personal#preferences">
                    <Settings aria-hidden="true" size={15} />{preferencesLabel}
                  </Link>
                  <Link className="nav-item" state={{ settingsReturn }} to="/settings/credentials">
                    <KeyRound aria-hidden="true" size={15} />{credentialsLabel}
                  </Link>
                  {accountOpen && <ConsoleLanguageSelect />}
                </nav>
              </div>
              {!auth.canWrite ? (
                <a
                  className="text-button"
                  href={`/api/auth/gitlab/start?returnTo=${encodeURIComponent(window.location.pathname + window.location.search + window.location.hash)}`}
                >
                  {en ? "Grant write access" : "提升授权"}
                </a>
              ) : null}
              <button
                className="text-button"
                onClick={() =>
                  void logout().then(
                    () => setAuth(null),
                    (logoutError: unknown) => setTasksError(logoutError instanceof Error ? logoutError.message : String(logoutError)),
                  )
                }
                type="button"
              >
                {en ? "Sign out" : "退出"}
              </button>
            </div>
          </div>
        </header>

        {visibleError ? <div className="notice error topbar-notice">{visibleError}</div> : null}

        <div className="view-scroll">
          {projectStars.error && (activeView === "profile" || location.pathname === "/projects")
            ? <div className="notice error" role="alert">{projectStars.error}</div> : null}
          <Routes>
            <Route path="/" element={<Navigate to={{ pathname: "/tasks", search: location.search }} replace />} />
            <Route
              path="/tasks"
              element={
                <TasksView
                  onOpenAttention={refreshApprovals}
                  attentionNotice={approvalNotice}
                  attention={approvals.filter((item) => item.needsYourReview && (projectId === undefined || item.project.id === projectId))}
                  detail={visibleDetail}
                  filter={filter}
                  logs={visibleDetail?.logs ?? []}
                  projectId={projectId}
                  selectedTask={selectedTask}
                  rerunningTaskId={rerunningTaskId}
                  queue={queue}
                  selectedId={selectedId}
                  sessionRef={searchParams.get("session")}
                  onCancelTask={cancelSelectedTask}
                  onObserve={observeTask}
                  cancelPhase={cancellation?.id === selectedId ? cancellation.phase : undefined}
                  canWrite={auth.canWrite}
                  stale={Boolean(detailError)}
                  approval={approvals.find(item => item.task.id === selectedId)}
                  onFilterChange={changeFilter}
                  projectScope={projectId === undefined ? { starredOnly, change: changeProjectScope } : undefined}
                  onRerunTask={(task, agent, mode) => void rerunSelectedTask(task, agent, mode)}
                  onSelectTask={selectTask}
                  onSessionChange={() => refreshDetail(true)}
                  currentUsername={auth.user.username}
                />
              }
            />
            <Route
              path="/dashboard"
              element={<TokenUsageDashboardView dashboard={tokenUsageDashboard} />}
            />
            <Route
              path="/approvals"
              element={approvalNotice ??
                <ApprovalsView
                  actorFilter={approvalActorFilter}
                  actorCounts={{ mine: myApprovalCount, all: approvals.length }}
                  groupBy={approvalGroupBy}
                  groups={approvalGroups}
                  projectFilter={approvalProjectFilter}
                  projects={approvalProjects}
                  typeFilter={approvalTypeFilter}
                  onActorFilterChange={changeApprovalActorFilter}
                  onGroupByChange={changeApprovalGroupBy}
                  onArchive={archivePendingApproval}
                  onProjectFilterChange={changeApprovalProjectFilter}
                  onTypeFilterChange={changeApprovalTypeFilter}
                />
              }
            />
            {auth.skillRegistryEnabled ? (
              <Route
                path="/skills/*"
                element={
                  <SkillPackagesView
                    key={instanceCrumb(auth.user)}
                    userId={auth.user.id}
                    canAdmin={Boolean(auth.canAdminSkills)}
                    onUnauthorized={handleSkillUnauthorized}
                  />
                }
              />
            ) : null}
            <Route path="/projects" element={<ProjectsView key={auth.user?.id} />} />
            <Route path="/projects/manage" element={<ProjectManagement key={auth.user?.id} gitlabUserId={auth.user?.id}
              skillRegistryEnabled={Boolean(auth.skillRegistryEnabled)} />} />
            <Route path="/profile/*" element={<ProjectProfileView key={auth.user?.id} gitlabUserId={auth.user?.id}
              skillRegistryEnabled={Boolean(auth.skillRegistryEnabled)} runnersRefreshToken={runnersRefreshToken}
              onUnauthorized={handleUnauthorized} />} />
            <Route path="/settings/project" element={
              <Navigate replace state={location.state} to={legacySettingsLink(searchParams, location.hash)} />
            } />
            <Route
              path="/settings"
              element={
                <SettingsLayout
                  key={auth.user?.id}
                  approvalNotificationsEnabled={approvalNotificationsEnabled}
                  approvalNotificationScope={approvalNotificationScope}
                  canManageAgentAuth={auth.canManageAgentAuth}
                  canWriteCredentials={auth.canWrite}
                  skillRegistryEnabled={Boolean(auth.skillRegistryEnabled)}
                  gitlabUserId={auth.user?.id}
                  gitlabUsername={auth.user?.username}
                  runnersRefreshToken={runnersRefreshToken}
                  theme={theme}
                  onApprovalNotificationsChange={(enabled) => void toggleApprovalNotifications(enabled)}
                  onApprovalNotificationScopeChange={changeApprovalNotificationScope}
                  onToggleTheme={toggleTheme}
                  onUnauthorized={handleUnauthorized}
                />
              }
            >
              {/* `*` does not match an empty remainder, so bare /settings
                  needs its own index route; without it the layout renders with
                  an empty <Outlet/>. Both are needed: index covers /settings
                  and /settings/, `*` covers stale sub-paths. */}
              <Route
                index
                element={<Navigate to={{ pathname: "/settings/personal", search: location.search }} replace />}
              />
              <Route path="personal" element={<PersonalSettingsPage />} />
              <Route path="credentials" element={<PersonalCredentialsPage />} />
              <Route path="group" element={groupPath
                ? <GroupSettingsPage key={groupPath} path={groupPath} />
                : <Navigate replace state={location.state} to="/projects/manage" />} />
              <Route path="system" element={<SystemSettingsPage />} />
              <Route
                path="*"
                element={<Navigate to={{ pathname: "/settings/personal", search: location.search }} replace />}
              />
            </Route>
            <Route path="*" element={<Navigate to={{ pathname: "/tasks", search: location.search }} replace />} />
          </Routes>
        </div>
      </section>
      {activeView === "tasks" && !quickAccessOpen && <QueueGuide accountOpen={accountOpen}
        openAccount={() => setAccountOpen(true)} task={visibleDetail?.task} />}
      <QuickAccessPalette
        approvals={approvals}
        auth={auth}
        onOpenChange={setQuickAccessOpen}
        onRefreshAll={refreshAll}
        onToggleTheme={toggleTheme}
        onUnauthorized={handleUnauthorized}
        open={quickAccessOpen}
        recentProjects={recentProjects}
        refreshRevision={quickAccessRefreshRevision}
        settingsReturn={settingsReturn}
        starredIds={projectStars.ids}
        tasks={tasksRef.current}
        theme={theme}
      />
    </div>
  );
  return <CodingAgentAddons.Provider value={auth?.codingAgentAddons ?? []}>
    <TaskLocaleContext.Provider value={taskLocale}>
      <ProjectStarsContext.Provider value={projectStars}>
        <GuideProvider key={auth.user.id} userId={auth.user.id} docsUrl={auth.docsUrl}
          empty={!selectedId && !starredOnly && projectId === undefined && filter === "all" && queue.loaded
            && !queue.error && queue.statusCounts?.all === 0 && !queue.groups.length && !quickAccessOpen}>
          {shell}
        </GuideProvider>
      </ProjectStarsContext.Provider>
    </TaskLocaleContext.Provider>
  </CodingAgentAddons.Provider>;
}
