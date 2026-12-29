import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  hunkLines,
  type DiffSnapshot,
  type DiffTriviaSummary,
  type IntentConflict,
  type ReviewViewDiffResponse,
  type NormalizedReviewView,
  type NormalizedUnit,
  type ReviewViewFoldOverrides,
  type ReviewViewResponse,
  type ReviewViewViewerState,
  type ValidationReport,
} from "@ci-agent/shared";

import { ApiError, getReviewView, postReviewViewAction, rebuildReviewViewTypes, regenerateReviewView, reportReviewViewOpened, startReviewView } from "../../api.ts";
import { useTheme } from "../../hooks.ts";
import { AdoptPanel } from "./AdoptPanel.tsx";
import { ComparePage, PreviousSuggestions, VersionPicker, ViewTokens, useVersions } from "./CompareViews.tsx";
import { comparisonEndsQuery, httpBackend, type ReviewViewBackend } from "./backend.ts";
import { OutdatedSection, PublishDialog, type CommentEnv } from "./Comments.tsx";
import { comparisonAnchors, gitlabOriginOf, outdatedPlacement } from "./comments.ts";
import { FindingTrackFileList, indexFindingTrack, trackItemsOutsideDiff } from "./FindingTrackViews.tsx";
import { CarryNotice, ComparisonBar, ComparisonFailed, ComparisonIntro, ComparisonPending, VersionSwitch } from "./ComparisonViews.tsx";
import { ConflictDialog, EvidenceDialog } from "./Dialogs.tsx";
import { EvidenceCodeDialog, EvidenceHoverLayer } from "./EvidenceCode.tsx";
import { evidenceGroup, groupIdsAround, isSourceEvidence } from "./evidence-source.ts";
import { applyComparisonViewed, withoutHunks, comparisonFileSearch, comparisonHoverSummary, comparisonOf, comparisonSearch, comparisonViewed, partlySeen, unmappedHunks, type Comparison } from "./comparison.ts";
import { DiffProvider, DiffToolbar, FilesDiff, GuideDiff, UnitDiff, type DiffEnv } from "./DiffSection.tsx";
import { anchorRows } from "./comments.ts";
import { findChatCode, revealChatCode, type ChatTarget } from "./question-jump.ts";
import { NativeQuestionSelection } from "./NativeQuestionSelection.tsx";
import { PrivateReviewQuestions } from "./PrivateReviewQuestions.tsx";
import { questionAnchorLabel, questionDraftScope, questionFileReference, questionReferenceKey, questionRevision, type QuestionReference, type QuestionSelection } from "./private-questions.ts";
import { fileFetcher, useComments, useHoverFiles, useLazyLines, type CommentActions, type CommentsState } from "./hooks.ts";
import { fileWithLines } from "./lazy.ts";
import { currentHover, hoverToolbarState, hoverTurnedFinal, isHistoricalView, probeApplies, probePollDelay, reconcileHover, showsHistoricalHoverLine } from "./hover.ts";
import { HistoricalHoverLine, HoverCardLayer, HoverNoticeLine, NewDiagnosticsSection, useHoverCard } from "./HoverViews.tsx";
import { activeI18nLocale } from "./i18n.ts";
import { I18nHoverCardLayer, I18nOverviewSection, useI18nCard } from "./I18nViews.tsx";
import { Icon } from "./icons.tsx";
import { rememberJump, returnOf } from "./jump-back.ts";
import { JumpReturnBar, useJumpRestore } from "./MovePreview.tsx";
import {
  adoptGroups,
  adoptPayload,
  adoptSubmitState,
  REVIEW_VIEW_ACTIONS_UI,
  closedBanner,
  dockState,
  formatTime,
  indexReview,
  initialDrafts,
  projectPathOf,
  projectWebUrl,
  readViewerState,
  regenerateState,
  resolveDepth,
  shortSha,
  unitFiles,
  noContentNewerId,
  staleBanner,
  viewedEditable,
  viewedProgress,
  writeViewerState,
  type AdoptDraft,
  type DockState,
} from "./model.ts";
import { FILES_ONLY_PROGRESS_SEARCH, filesOnlyContent, filesOnlyNotice, filesOnlyPinSearch, filesOnlyRoute, filesOnlyState, isProgressRoute, type FilesOnlyState } from "./files-only.ts";
import { applyViewed, diffViewedProgress, filesSearch, fileToggleIds, gitLabFileOrder, hasGroupLevel, homeSearch, resolveRoute, unitSearch, type Progress } from "./navigation.ts";
import { adjacentUnit, drillGroups, generatedHunkCount, unitProgress, type Step } from "./groups.ts";
import { Breadcrumb, GroupGraphView, GroupMap, GroupPage } from "./GroupViews.tsx";
import { DependencyGraphView, GuideCard, OverviewPage, SideNote, UnitMap } from "./ReadabilityViews.tsx";
import { hasRoutes, RoutesOverviewSection, RouteTablePage, useRouteTable } from "./RouteTableViews.tsx";
import {
  collapseAll,
  collapseViewed,
  expandAll,
  fileFoldKey,
  foldAfterViewed,
  isFileClosed,
  isHunkClosed,
  keyLineHunksOf,
  openItems,
  toggleFold,
  truncatedNote,
  type FoldContext,
  type FoldScopeFile,
} from "./fold.ts";
import { flashRow, keyLineMarks } from "./keylines.ts";
import { firstHunkOf, hunkAtLine, layoutOf, layoutSearch, orderedFiles, roleOf, sideNoteHunks, unitNumbers } from "./readability.ts";
import { ReviewSidebar, StateSidebar } from "./ReviewSidebar.tsx";
import { indexProfileFiltered } from "./profile-filtered.ts";
import { ReviewOverlay, ReviewOverlayHost, TooltipLayer, tip } from "./Tooltip.tsx";
import {
  ASIDE_QUERY,
  NARROW_QUERY,
  escapeOwnedElsewhere,
  isTypingTarget,
  jumpOffset,
  layoutShortcut,
  resizedSidebarWidth,
  useFloatingSidebar,
  useMediaQuery,
  useSidebarMode,
  useSidebarWidth,
  useStickyHeaders,
} from "./layout.ts";
import { isPartial, mergeAdoptDrafts, partialBanner, pendingGroupLabel, placeholderDiffSearch, realUnits, resolveUnitRoute } from "./partial.ts";
import { DeferredPage, ErrorPage, ExpiredPage, FailedPage, GeneratingPage, LoadingPage, LoginPage, NoContentPage, PlaceholderGroupPage, SkippedPage } from "./StatePages.tsx";
import { isFolded, mostlyTriviaDetail } from "./trivia.ts";
import { diffModeParam, SIDEBAR_WIDTH_RANGE, useReviewPref, wrapParam } from "./prefs.ts";
import { RichText, UnitPanel } from "./UnitPanel.tsx";
import { AsideHandle, UnitAside, UnitAsideStrip, UnitBrief, useKeyLineReading } from "./UnitAside.tsx";
import { useLineComposer, useRouteTarget, useTriviaFolds } from "./workspace-hooks.ts";

const POLL_MS = 5_000;
/** How long a requested start may stay invisible on the row before the page offers a retry. */
const START_WAIT_MS = 120_000;

type StartState =
  | { kind: "idle" }
  | { kind: "requesting"; at: number }
  | { kind: "requested"; at: number }
  | { kind: "failed"; message: string };

/** `/reviews/sample*` renders the design sample while the B2 API is not deployed; dev server only. */
function isDevSample(id: string): boolean {
  return import.meta.env.DEV && id.startsWith("sample");
}

/** The view, and for dev samples the in-memory comment backend that goes with it. */
async function loadReviewView(id: string): Promise<{ data: ReviewViewResponse; devBackend?: ReviewViewBackend }> {
  if (import.meta.env.DEV && id.startsWith("sample")) {
    const { devReviewView, devBackend } = await import("./dev-fixture.ts");
    return { data: devReviewView(id), devBackend: devBackend(id) };
  }
  return { data: await getReviewView(id) };
}

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; data: ReviewViewResponse }
  | { kind: "not_found" }
  | { kind: "unauthorized" }
  | { kind: "error"; message: string };

/**
 * Keep polling while this view, or the newer one that will supersede it, is
 * generating. A pending hover index is not polled for (§18.8.5): its backfill
 * can take minutes; the reader refreshes (「刷新」 or the page) when they want it.
 */
function needsPolling(data: ReviewViewResponse): boolean {
  return data.view.status === "GENERATING" || data.newer?.status === "GENERATING";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `/reviews/:id`, or with `compare` the §15.3.4 comparison page `/reviews/:id/compare?from=`. */
export function ReviewViewPage({ id, compare = false }: { id: string; compare?: boolean }) {
  const [theme, toggleTheme] = useTheme();
  const [overlayHost, setOverlayHost] = useState<HTMLDivElement | null>(null);
  const navigate = useNavigate();
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [regenerating, setRegenerating] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const headerRef = useRef<HTMLElement>(null);
  const realBackend = useMemo(() => httpBackend(id), [id]);
  const [devBackend, setDevBackend] = useState<ReviewViewBackend | null>(null);
  const backend = isDevSample(id) ? devBackend : realBackend;

  // Polling bumps `pollTick` on a timer; the fetch itself is a plain effect.
  // `settled` counts finished fetches, success or not: a failed refresh keeps
  // the previous `load` object, so the timer must not depend on `load` alone
  // or one network blip would stop polling for good.
  const [pollTick, setPollTick] = useState(0);
  const [settled, setSettled] = useState(0);
  useEffect(() => {
    let cancelled = false;
    loadReviewView(id)
      .then(({ data, devBackend: sample }) => {
        if (cancelled) return;
        if (sample) setDevBackend(sample);
        setLoad({ kind: "ready", data });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 404) {
          setLoad({ kind: "not_found" });
        } else if (error instanceof ApiError && error.status === 401) {
          setLoad({ kind: "unauthorized" });
        } else {
          // A failed refresh keeps whatever was already on screen.
          setLoad((previous) => (previous.kind === "ready" ? previous : { kind: "error", message: errorMessage(error) }));
        }
      })
      .finally(() => {
        if (!cancelled) setSettled((count) => count + 1);
      });
    return () => {
      cancelled = true;
    };
  }, [id, reloadToken, pollTick]);

  // §20.8: report the first successful load of each view once per page; the server keeps only the first open.
  // §20.5: a DEFERRED view this reader may start is started right after, then re-read (it polls from there).
  // The start request has its own state: a failed or not-yet-visible start
  // must not leave the page on 「正在开始生成」 with nothing polling.
  const [start, setStart] = useState<StartState>({ kind: "idle" });
  useEffect(() => setStart({ kind: "idle" }), [id]);
  const requestStart = useCallback(async () => {
    // `at` names this request: a late answer to one a retry replaced changes nothing.
    const at = Date.now();
    const settle = (next: StartState) =>
      setStart((current) => ((current.kind === "requesting" || current.kind === "requested") && current.at === at ? next : current));
    setStart({ kind: "requesting", at });
    try {
      await startReviewView(id);
      settle({ kind: "requested", at });
    } catch (error) {
      settle({ kind: "failed", message: `开始生成失败：${errorMessage(error)}` });
    } finally {
      setReloadToken((token) => token + 1);
    }
  }, [id]);
  const reportedOpen = useRef<string | null>(null);
  useEffect(() => {
    if (load.kind !== "ready" || isDevSample(id) || reportedOpen.current === id) return;
    reportedOpen.current = id;
    const canStart = load.data.view.status === "DEFERRED" && load.data.generationInfo?.deferred?.canStart === true;
    // Not chained: a report that hangs must not hold the start back (the start records the open too).
    void reportReviewViewOpened(id).catch(() => undefined);
    if (canStart) void requestStart();
  }, [id, load, requestStart]);

  // A start that went through but is not on the row yet (a task being bound
  // after a restart, §20.5) keeps the page polling for a while; past that the
  // reader gets a retry instead of a page that never changes.
  // Polled from the moment the start is sent: a start the server took but whose answer is slow still shows up.
  const waitingForStart = load.kind === "ready" && load.data.view.status === "DEFERRED" && (start.kind === "requested" || start.kind === "requesting");
  // Its own timer, so a status request that never answers still ends in a retry.
  useEffect(() => {
    // From the moment the start is sent: a request that never answers ends in a retry too.
    if (start.kind !== "requested" && start.kind !== "requesting") return;
    const at = start.at;
    const timer = window.setTimeout(() => {
      setStart((current) =>
        (current.kind === "requested" || current.kind === "requesting") && current.at === at ? { kind: "failed", message: "仍未开始生成，可以重试。" } : current);
    }, Math.max(0, at + START_WAIT_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [start]);
  useEffect(() => {
    if (load.kind !== "ready" || !(needsPolling(load.data) || waitingForStart)) return;
    const timer = window.setTimeout(() => setPollTick((tick) => tick + 1), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [load, settled, waitingForStart]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 5_200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const data = load.kind === "ready" ? load.data : null;

  useEffect(() => {
    document.title =
      load.kind === "not_found"
        ? "视图已过期删除 · CI Agent"
        : data
          ? `MR !${data.view.mergeRequestIid} ${compare ? "版本对比" : "审查视图"} · CI Agent`
          : "审查视图 · CI Agent";
  }, [load.kind, data, compare]);

  const regenerate = useCallback(async () => {
    setRegenerating(true);
    try {
      if (isDevSample(id)) {
        navigate("/reviews/sample-generating");
        setToast("开发样例：未发送请求，跳到生成中的样例。");
        return;
      }
      await regenerateReviewView(id);
      setReloadToken((token) => token + 1);
    } catch (error) {
      setToast(`重新生成失败：${errorMessage(error)}`);
    } finally {
      setRegenerating(false);
    }
  }, [id, navigate]);

  let body: JSX.Element;
  if (load.kind === "loading") {
    body = (
      <div className="rv-workspace">
        <StateSidebar kind="loading" />
        <main className="rv-main">
          <div className="rv-main-inner">
            <LoadingPage />
          </div>
        </main>
      </div>
    );
  } else if (load.kind === "not_found") {
    body = (
      <div className="rv-workspace rv-without-sidebar">
        <main className="rv-main">
          <div className="rv-main-inner">
            <ExpiredPage />
          </div>
        </main>
      </div>
    );
  } else if (load.kind === "unauthorized" || load.kind === "error") {
    body = (
      <div className="rv-workspace rv-without-sidebar">
        <main className="rv-main">
          <div className="rv-main-inner">
            {load.kind === "unauthorized" ? <LoginPage /> : <ErrorPage message={load.message} onRetry={() => setReloadToken((token) => token + 1)} />}
          </div>
        </main>
      </div>
    );
  } else {
    body = (
      <ReadyBody
        backend={backend}
        compare={compare}
        data={load.data}
        headerRef={headerRef}
        onRegenerate={regenerate}
        onReload={() => setReloadToken((token) => token + 1)}
        onRetryStart={() => void requestStart()}
        regenerating={regenerating}
        setToast={setToast}
        startFailure={start.kind === "failed" ? start.message : null}
        starting={start.kind === "requesting"}
      />
    );
  }

  return (
    <ReviewOverlayHost.Provider value={overlayHost}>
      <div className="review-view">
        <a className="rv-skip" href="#rv-main">
          跳到审查内容
        </a>
        <Header data={data} headerRef={headerRef} hideRepository={load.kind === "not_found"} onToggleTheme={toggleTheme} theme={theme} />
        {body}
        {toast ? (
          <div aria-live="polite" className="rv-toast" role="status">
            {toast}
          </div>
        ) : null}
      </div>
      <div className="review-view rv-overlays" ref={setOverlayHost}>
        <TooltipLayer />
      </div>
    </ReviewOverlayHost.Provider>
  );
}

function Header({
  data,
  headerRef,
  hideRepository,
  theme,
  onToggleTheme,
}: {
  data: ReviewViewResponse | null;
  headerRef: RefObject<HTMLElement>;
  hideRepository: boolean;
  theme: "light" | "dark";
  onToggleTheme: () => void;
}) {
  const showRepository = data && !hideRepository;
  return (
    <header className="rv-app-header" ref={headerRef}>
      <a className="rv-brand" href="/tasks">
        <span className="rv-brand-mark">
          <Icon name="brand" />
        </span>
        CI Agent
      </a>
      {showRepository ? (
        <>
          <span className="rv-header-divider" />
          <div className="rv-repository">
            <span className="rv-project rv-mono">{projectPathOf(data.mergeRequest.webUrl)}</span>
            <span className="rv-faint">/</span>
            <span className="rv-branch">
              <Icon name="branch" />
              <code>{data.mergeRequest.sourceBranch}</code>
            </span>
            <code className="rv-sha" title={data.view.headSha}>
              {shortSha(data.view.headSha)}
            </code>
          </div>
        </>
      ) : null}
      <div className="rv-header-right">
        {showRepository ? (
          <a className="rv-btn rv-ghost" href={data.mergeRequest.webUrl} rel="noopener noreferrer" target="_blank" title={data.mergeRequest.title}>
            MR !{data.view.mergeRequestIid}
            <Icon name="external" />
          </a>
        ) : null}
        <div aria-label="主题" className="rv-theme-switch" role="group">
          <button aria-pressed={theme === "dark"} onClick={theme === "dark" ? undefined : onToggleTheme} type="button">
            <Icon name="moon" />
            <span>深色</span>
          </button>
          <button aria-pressed={theme === "light"} onClick={theme === "light" ? undefined : onToggleTheme} type="button">
            <Icon name="sun" />
            <span>浅色</span>
          </button>
        </div>
      </div>
    </header>
  );
}

function ReadyBody({
  data,
  backend,
  compare,
  headerRef,
  regenerating,
  onRegenerate,
  onReload,
  onRetryStart,
  setToast,
  startFailure,
  starting,
}: {
  data: ReviewViewResponse;
  backend: ReviewViewBackend | null;
  compare: boolean;
  headerRef: RefObject<HTMLElement>;
  regenerating: boolean;
  onRegenerate: () => void;
  /** Fetches the view again (§18.8.5 「刷新」 of a pending hover index). */
  onReload: () => void;
  /** §20.5: asks for the first generation again after a failed or unseen start. */
  onRetryStart: () => void;
  setToast: (message: string) => void;
  startFailure: string | null;
  starting: boolean;
}) {
  const { view } = data;
  const [searchParams] = useSearchParams();
  const saveViewer = backend && data.capabilities.editViewer && data.currentUser ? backend.saveViewer : null;
  const viewerState = useViewerState(view.id, data.viewer, saveViewer);
  if (compare) {
    return backend ? <CompareBody backend={backend} data={data} setToast={setToast} /> : null;
  }
  const regenerate = regenerateState(data);
  // §19.3: one workspace per comparison (or the full diff): nothing of one diff's state leaks into another.
  const workspaceComparison = data.diff && searchParams.get("view") === "files" ? comparisonOf(searchParams, data.diff) : null;
  const workspaceKey = workspaceComparison ? `${workspaceComparison.fromSha}..${workspaceComparison.toSha}` : "full";
  const hasContent = Boolean(data.content && data.diff && data.content.units.length > 0);
  // §17.1: a GENERATING view shows the workspace as soon as one group is published.
  const showWorkspace = hasContent && (view.status === "READY" || view.status === "SUPERSEDED" || view.status === "CLOSED" || isPartial(data));
  if (showWorkspace && backend) {
    return <ReviewWorkspace backend={backend} data={data} headerRef={headerRef} key={workspaceKey} onRegenerate={onRegenerate} onReload={onReload} setToast={setToast} viewerState={viewerState} />;
  }
  // §19.2: the diff is out before the units — the file view opens; the「单元」tab shows the generating / failed page.
  const filesOnly = filesOnlyState(data);
  if (filesOnly && backend) {
    const progressPage =
      filesOnly === "failed" ? (
        <FailedPage busy={regenerating} onRegenerate={onRegenerate} regenerate={regenerate} response={data} />
      ) : (
        <GeneratingPage response={data} />
      );
    return (
      <ReviewWorkspace
        key={workspaceKey}
        viewerState={viewerState}
        backend={backend}
        data={data}
        filesOnly={{ state: filesOnly, progressPage }}
        headerRef={headerRef}
        onRegenerate={onRegenerate}
        onReload={onReload}
        setToast={setToast}
      />
    );
  }
  const banner = staleBanner(data);
  let page: JSX.Element;
  switch (view.status) {
    case "GENERATING":
      page = <GeneratingPage response={data} />;
      break;
    case "FAILED":
      page = <FailedPage busy={regenerating} onRegenerate={onRegenerate} regenerate={regenerate} response={data} />;
      break;
    case "SKIPPED":
      page = <SkippedPage response={data} />;
      break;
    case "DEFERRED":
      page = <DeferredPage onRetryStart={onRetryStart} response={data} startFailure={startFailure} starting={starting} />;
      break;
    default:
      // §20.6: a version superseded before it was ever generated points at the newest one, whatever its state.
      page = <NoContentPage newerId={noContentNewerId(data, banner)} response={data} />;
  }
  return (
    <div className="rv-workspace">
      <StateSidebar
        kind={view.status === "GENERATING" ? "loading" : "empty"}
        note={view.status === "GENERATING" && view.progress ? "第一组整理完成后即显示审查单元。" : undefined}
      />
      <main className="rv-main" id="rv-main" tabIndex={-1}>
        <div className="rv-main-inner">{page}</div>
      </main>
    </div>
  );
}

/** §15.3.4: the comparison page has no sidebar; the view's own state does not matter, the server says whether it compares. */
function CompareBody({ data, backend, setToast }: { data: ReviewViewResponse; backend: ReviewViewBackend; setToast: (message: string) => void }) {
  const [searchParams] = useSearchParams();
  return (
    <div className="rv-workspace rv-without-sidebar">
      <main className="rv-main" id="rv-main" tabIndex={-1}>
        <div className="rv-main-inner">
          <ComparePage backend={backend} data={data} devSample={isDevSample(data.view.id)} fromId={searchParams.get("from")} setToast={setToast} />
        </div>
      </main>
    </div>
  );
}

function ValidationStrip({ validation }: { validation: ValidationReport | undefined }) {
  if (!validation || (validation.repairs.length === 0 && validation.warnings.length === 0)) return null;
  const issues = [...validation.repairs, ...validation.warnings];
  return (
    <details className="rv-validation-strip">
      <summary className="rv-expand-title">
        <Icon name="check" />
        <span>服务端修正了 {validation.repairs.length} 处</span>
        <span className="rv-right">
          {validation.warnings.length} 条警告 <Icon className="rv-chevron" name="chevron" />
        </span>
      </summary>
      <div className="rv-validation-content">
        {issues.map((issue, position) => (
          <div className="rv-validation-item" key={`${issue.rule}-${issue.path}-${position}`}>
            <code>{issue.rule}</code>
            <div>
              <p>{issue.message}</p>
              <code className="rv-path">{issue.path}</code>
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

function ReviewWorkspace({
  data,
  backend,
  headerRef,
  onRegenerate,
  onReload,
  setToast,
  filesOnly = null,
  viewerState: viewerStateProp,
}: {
  data: ReviewViewResponse;
  backend: ReviewViewBackend;
  /** The reader's 已看 / 已决定 / fold state (§15.1.7), kept across comparisons by ReadyBody. */
  viewerState: ViewerStateApi;
  headerRef: RefObject<HTMLElement>;
  onRegenerate: () => void;
  onReload: () => void;
  setToast: (message: string) => void;
  /** §19.2: the diff without units; every route but the progress page is the file view. */
  filesOnly?: { state: FilesOnlyState; progressPage: JSX.Element } | null;
}) {
  // ReadyBody only renders this with a diff, and with content unless it is files-only.
  const contentOrEmpty = data.content;
  const emptyContent = useMemo(() => filesOnlyContent(data), [data]);
  const fullDiff = data.diff!;
  const { view } = data;
  const [searchParams, setSearchParams] = useSearchParams();
  const progressRoute = Boolean(filesOnly) && isProgressRoute(searchParams);
  const route = filesOnlyRoute(resolveRoute(searchParams), Boolean(filesOnly), searchParams);
  // §19.3: the file view compares two versions (a single commit, or any two) instead of the full diff.
  // ReadyBody remounts this per comparison, so no state of one diff leaks into another.
  const comparison = route.view === "files" && (fullDiff.commits?.length ?? 0) > 0 ? comparisonOf(searchParams, fullDiff) : null;
  const compareLoad = useComparisonLoad(backend, comparison);
  const compared = comparison && compareLoad.load.kind === "ready" ? compareLoad.load.response : null;
  const pendingDiff = useMemo(() => ({ ...fullDiff, files: [] }), [fullDiff]);
  const diff = compared ? compared.diff : comparison ? pendingDiff : fullDiff;
  const content = filesOnly || comparison ? emptyContent : contentOrEmpty!;
  // §19.2: pin the file view in the URL, so the units arriving (polling) leave the reader where they are.
  const pinFiles = filesOnlyPinSearch(searchParams, Boolean(filesOnly));
  useEffect(() => {
    if (pinFiles) setSearchParams(pinFiles, { replace: true });
  }, [pinFiles, setSearchParams]);
  const index = useMemo(() => indexReview(diff, content), [diff, content]);
  const generating = view.status === "GENERATING";
  // §17.1: `?unit=` may name a placeholder, or one that was replaced by its group's units since.
  const unitRoute = route.view === "units" ? resolveUnitRoute(content, route.unitId) : null;
  const unit = unitRoute?.kind === "unit" ? unitRoute.unit : null;
  const placeholder = unitRoute?.kind === "placeholder" ? unitRoute : null;
  // §15.1.1 / §15.1.3: the landing page is the overview (units layout) or the guide over the reading-ordered diff (diff layout).
  const layout = layoutOf(content, searchParams);
  // §18.13: the group page; a group the view does not have falls back to the landing page.
  const grouped = hasGroupLevel(content);
  const drill = useMemo(() => drillGroups(content), [content]);
  const groupEntry = route.view === "group" ? (drill.find((entry) => entry.group.groupId === route.groupId) ?? null) : null;
  const missingGroup = route.view === "group" && !groupEntry ? route.groupId : null;
  const home = route.view === "home" || missingGroup !== null;
  const guide = home && layout === "diff";
  const homeHref = filesOnly ? FILES_ONLY_PROGRESS_SEARCH : homeSearch(layout, content.layout ?? "units");
  // Numbers, the overview and the guide cover the organized units; placeholders of pending groups (§17.1) stay out.
  const readable = useMemo(() => ({ ...content, units: realUnits(content.units) }), [content]);
  const numbers = useMemo(() => unitNumbers(readable), [readable]);
  const order = useMemo(() => orderedFiles(diff, readable, index), [diff, readable, index]);
  const notes = useMemo(() => sideNoteHunks(order.placed, index), [order, index]);
  const depth = resolveDepth(searchParams.get("depth"));
  const projectUrl = projectWebUrl(data.mergeRequest.webUrl);
  // §18.5 ④: the route table, read for the overview and for its own page only.
  const routesPage = route.view === "routes";
  const routeTable = useRouteTable(backend, view.id, routesPage || (home && !guide));
  const routeEnv = { projectUrl, headSha: view.headSha, depth, numbers };
  const devSample = isDevSample(view.id);
  const omitted = compared ? Boolean(compared.diffLinesOmitted) : comparison ? false : Boolean(data.diffLinesOmitted);

  // Owned by ReadyBody: the workspace remounts per comparison (§19.3), the reader's 已看 must not.
  const viewerState = viewerStateProp;
  const { viewer, decided, markDecided, setSeen } = viewerState;
  // §19.3.4: in a comparison, 已看 is read through the line map and written as seen lines of the full diff;
  // folds are the comparison's own (its hunk ids are not the full diff's), with rewritten hunks closed.
  // Rewritten and undone hunks have no full-diff line to carry 已看, so neither takes one.
  const unmapped = useMemo(() => (compared ? unmappedHunks(compared.map, compared.toSha === fullDiff.headSha) : undefined), [compared, fullDiff.headSha]);
  const rewritten = unmapped?.rewritten;
  const undone = unmapped?.undone;
  const unseeable = useMemo(() => (unmapped ? new Set([...unmapped.rewritten, ...unmapped.undone]) : undefined), [unmapped]);
  const comparedViewed = useMemo(() => (compared ? comparisonViewed(compared.map, viewer) : undefined), [compared, viewer]);
  const [comparisonFold, setComparisonFold] = useState<ReviewViewFoldOverrides>({});
  useEffect(() => {
    if (rewritten) setComparisonFold(Object.fromEntries([...rewritten].map((hunkId) => [hunkId, "closed" as const])));
  }, [rewritten]);
  const viewed = comparedViewed ?? viewerState.viewed;
  const fold = compared ? comparisonFold : viewerState.fold;
  const setFold = compared ? setComparisonFold : viewerState.setFold;
  const toggleViewed = useMemo(() => {
    if (!compared) return viewerState.toggleViewed;
    return (hunkIds: string[], seen: boolean, fileIds: string[] = []) => {
      const usable = hunkIds.filter((hunkId) => !unseeable?.has(hunkId));
      setSeen((current) => applyComparisonViewed(current, compared.map, usable, seen, (hunkId) => compared.changedLines[hunkId] ?? 0));
      setComparisonFold((current) => foldAfterViewed(current, usable, fileIds, seen));
    };
  }, [compared, unseeable, setSeen, viewerState.toggleViewed]);
  // §19.5.1 / §19.5.2: carried from an earlier version — its「看过后有改动」hunks and「自上次查看以来」.
  const carry = viewer.carry;
  const since = useMemo(
    () => (carry && carry.fromHeadSha !== fullDiff.headSha && (fullDiff.lineage?.heads.includes(carry.fromHeadSha) ?? false)
      ? { fromSha: carry.fromHeadSha, toSha: fullDiff.headSha, commit: null }
      : null),
    [carry, fullDiff],
  );
  const changedSinceSeen = useMemo(
    () => (carry && !comparison && carry.changedSinceSeen.length > 0
      ? { hunkIds: new Set(carry.changedSinceSeen), fromSha: carry.fromHeadSha, href: since ? comparisonSearch(new URLSearchParams(), since) : "?view=files" }
      : undefined),
    [carry, comparison, since],
  );
  // §19.6.1: the previous review's findings, on the full diff only (a comparison's lines are its own).
  const findingTrack = useMemo(() => (comparison ? undefined : indexFindingTrack(fullDiff.findingTrack)), [comparison, fullDiff]);
  // project-profile-design §2.2.10: grey dots on the lines the profile filter held findings back from; full diff only.
  const profileFiltered = useMemo(() => (comparison ? undefined : indexProfileFiltered(data.profileFiltered)), [comparison, data.profileFiltered]);
  // §19.3.4: full-diff hunks seen in part from a comparison:「已看 3/7 行」on their heading.
  const partly = useMemo(() => (comparison ? undefined : partlySeen(viewer, (hunkId) => changedLineCountOf(fullDiff, hunkId))), [comparison, viewer, fullDiff]);
  // §18.13.2 / §18.13.3: the open groups, shared by the sidebar and the group graph. The group being read opens; none closes by itself.
  const currentGroupId = unit?.groupId ?? placeholder?.unit.groupId ?? groupEntry?.group.groupId ?? null;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(currentGroupId ? [currentGroupId] : []));
  useEffect(() => {
    if (currentGroupId) setExpanded((current) => (current.has(currentGroupId) ? current : new Set([...current, currentGroupId])));
  }, [currentGroupId]);
  const toggleGroup = useCallback((groupId: string, open: boolean) => {
    setExpanded((current) => {
      if (current.has(groupId) === open) return current;
      const next = new Set(current);
      if (open) next.add(groupId);
      else next.delete(groupId);
      return next;
    });
  }, []);
  useEffect(() => {
    if (missingGroup) setToast(`这个视图里没有分组 ${missingGroup}`);
  }, [missingGroup, setToast]);
  const drillState = useMemo(() => ({ index, viewed, decided }), [index, viewed, decided]);
  // §18.13.5「下一个」/ j k: reading order across groups.
  const nextStep = unit ? adjacentUnit(content, unit.unitId, 1) : null;
  const previousStep = unit ? adjacentUnit(content, unit.unitId, -1) : null;
  const breadcrumbOf = (groupId: string) => {
    const group = content.groups?.find((candidate) => candidate.groupId === groupId);
    return group ? <Breadcrumb depth={depth} group={group} homeHref={homeHref} /> : null;
  };
  const [comments, commentActions] = useComments(data, backend);
  const mainRef = useRef<HTMLElement>(null);
  // ---- §18.10 reading layout: pinned / floating sidebar, full-screen diff -----------------
  const narrow = useMediaQuery(NARROW_QUERY);
  const [sidebarMode, toggleSidebarMode] = useSidebarMode();
  const [fullscreen, setFullscreen] = useState(false);
  const toggleFullscreen = () => setFullscreen((current) => !current);
  const floating = sidebarMode === "floating" && !narrow;
  const shellRef = useRef<HTMLDivElement>(null);
  const float = useFloatingSidebar(floating && !fullscreen, shellRef);
  // §18.10.10 the dragged sidebar width, on the page root so the docks and the toast centre on the main area too.
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  useLayoutEffect(() => {
    const root = mainRef.current?.closest<HTMLElement>(".review-view");
    if (!root) return;
    if (sidebarWidth === null) root.style.removeProperty("--rv-sidebar-w");
    else root.style.setProperty("--rv-sidebar-w", `${sidebarWidth}px`);
  }, [sidebarWidth]);
  // §13.4 / §18.8.3: one request per file serves both its omitted lines and its hover slice.
  const fetcher = useMemo(
    () => fileFetcher(compared ? { file: (fileId: string) => backend.comparisonFile(compared.fromSha, compared.toSha, fileId) } : backend),
    [backend, compared],
  );
  const lazy = useLazyLines(fetcher);
  // Token ids are local to the displayed file and comparison. The interactive
  // lookup route takes full-view token ids only, so it cannot be a fallback here.
  const symbolReads = useMemo<Pick<ReviewViewBackend, "definition" | "references" | "referenceSource">>(() => {
    if (!compared) return backend;
    const ends = { fromSha: compared.fromSha, toSha: compared.toSha };
    return {
      definition: request => backend.definition({ ...request, comparison: ends }),
      references: (request, retry) => backend.references({ ...request, comparison: ends }, retry),
      referenceSource: request => backend.referenceSource({ ...request, comparison: ends }),
    };
  }, [backend, compared]);
  // §18.8.22 the hover card's「本次新增 / 修改 / 删除」reads the whole MR's diff, also in a comparison: the index's
  // definition lines are on the view's head and base. Lines fetched for the page fill an omitted diff (§13.4).
  const changeFiles = useMemo(
    () => (compared ? fullDiff.files : fullDiff.files.map((file) => fileWithLines(file, omitted, lazy.state) ?? file)),
    [compared, fullDiff, omitted, lazy.state],
  );
  // §18.8.5: a pending index that turns final waits for「刷新」, so diagnostic bars never shift what is being read.
  // The overview shows no code to shift, and has no 刷新 of its own: it takes the final index as it comes.
  const overview = home && !guide;
  // §18.8.3: hover types and new diagnostics serve only the current view. A historical one shows none of
  // them — no underline, card, diagnostics or 「生成中」 — even when it turned historical while open.
  const hoverView = { status: view.status, hasNewer: data.newer?.status === "READY" };
  const historical = isHistoricalView(hoverView);
  const latestHover = currentHover(hoverView, data.hover);
  const [heldHover, setAppliedHover] = useState(latestHover);
  const appliedHover = currentHover(hoverView, heldHover);
  // §18.8.5: the reader pressed「刷新」on a pending index; a final one arriving with that fetch is applied at once.
  const hoverAsked = useRef(false);
  useEffect(() => {
    const asked = hoverAsked.current && latestHover !== undefined && latestHover.status !== "pending";
    const next = overview || asked ? (latestHover ?? heldHover) : reconcileHover(heldHover, latestHover);
    if (asked) hoverAsked.current = false;
    if (next === heldHover) return;
    // Files fetched while the index was pending were answered without their slice.
    if (hoverTurnedFinal(heldHover, next)) fetcher.invalidate();
    setAppliedHover(next);
  }, [latestHover, overview, heldHover, fetcher]);
  // §19.3.5: in a comparison the index is read through its file ids.
  const comparisonHover = useMemo(() => (compared ? comparisonHoverSummary(appliedHover, compared.diff, fullDiff) : appliedHover), [compared, appliedHover, fullDiff]);
  const hoverFiles = useHoverFiles(fetcher, comparisonHover);
  const hoverCard = useHoverCard();
  // §18.8.4 a loading card is open: the reader is waiting for types. A final index held back is applied as if
  // they had pressed「刷新」. While the index is pending, the hovered file is read at once (a server writing
  // per file may have its slice already), then the file and the view again with backoff while the card is open.
  const { probeFile } = hoverCard;
  const probing = probeFile !== null;
  useEffect(() => {
    if (!probing) return;
    const next = probeApplies(heldHover, latestHover);
    if (!next) return;
    fetcher.invalidate();
    setAppliedHover(next);
  }, [probing, heldHover, latestHover, fetcher]);
  const reloadRef = useRef(onReload);
  reloadRef.current = onReload;
  const lookRef = useRef(hoverFiles.look);
  lookRef.current = hoverFiles.look;
  const appliedPending = appliedHover?.status === "pending";
  useEffect(() => {
    if (!probeFile || !appliedPending) return;
    let attempt = 0;
    let timer: number | undefined;
    const tick = () => {
      timer = window.setTimeout(() => {
        void lookRef.current(probeFile);
        reloadRef.current();
        attempt += 1;
        tick();
      }, probePollDelay(attempt));
    };
    void lookRef.current(probeFile);
    tick();
    return () => window.clearTimeout(timer);
  }, [probeFile, appliedPending]);
  // The index names the full diff's files; a comparison's file ids are its own (§19.3.5).
  const unindexed = useMemo(
    () => new Map(comparison ? [] : (appliedHover?.unindexedFiles ?? []).map((file) => [file.fileId, file.reason])),
    [appliedHover, comparison],
  );
  const refreshHover = () => {
    if (!latestHover || latestHover.status === "pending") {
      // Still pending as last fetched: ask the server again (no polling, §18.8.5).
      hoverAsked.current = true;
      onReload();
      return;
    }
    fetcher.invalidate();
    setAppliedHover(latestHover);
    if (latestHover.status !== "unavailable") setToast("类型信息已加载");
  };

  // §18.10.9: display preferences live in localStorage; `?diff=` / `?wrap=` override them for this page only.
  const [mode, setMode] = useReviewPref("diffMode", diffModeParam(searchParams));
  const [wrap, setWrap] = useReviewPref("wrap", wrapParam(searchParams));
  const [rawDiff, changeRawDiff] = useReviewPref("rawDiff");
  const [i18nInline, setI18nInline] = useReviewPref("i18nInline");
  const [i18nLocalePref, setI18nLocalePref] = useReviewPref("i18nLocale");
  const i18nCard = useI18nCard();
  const i18nSnapshot = diff.i18n;
  const i18nLocale = activeI18nLocale(i18nSnapshot, i18nLocalePref);
  const { expandedTrivia, toggleTrivia, expandTrivia } = useTriviaFolds();
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  // §18.14.9 the evidence ← / → steps through: the source evidence of the group the dialog was opened from.
  const [evidenceIds, setEvidenceIds] = useState<string[]>([]);
  const evidenceTrigger = useRef<Element | null>(null);
  useEffect(() => {
    const remember = (event: Event) => {
      const trigger = event.target instanceof Element ? event.target.closest("[data-evidence-id]") : null;
      if (trigger) evidenceTrigger.current = trigger;
    };
    document.addEventListener("click", remember, true);
    document.addEventListener("keydown", remember, true);
    return () => {
      document.removeEventListener("click", remember, true);
      document.removeEventListener("keydown", remember, true);
    };
  }, []);
  const [conflict, setConflict] = useState<{ conflict: IntentConflict; trigger: HTMLElement } | null>(null);
  const [adopt, setAdopt] = useState<{ focusUnitId: string | null } | null>(null);
  const [drafts, setDrafts] = useState<AdoptDraft[]>(() => initialDrafts(content.units));
  // Polling brings newly organized units (§17.1): add their items, keep what the reader edited.
  useEffect(() => setDrafts((previous) => mergeAdoptDrafts(previous, initialDrafts(content.units))), [content.units]);
  const [summary, setSummary] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);

  const dock = unit ? dockState(data, unit) : null;
  const regenerate = regenerateState(data);
  const groups = useMemo(() => adoptGroups(content.units), [content.units]);
  const selectedCount = adoptPayload(drafts, summary).items.length;
  const submit = adoptSubmitState(data, selectedCount);
  // §15.3.2: the automatic comparison cites this view's evidence and its own (`c.` ids).
  const previous = data.previousComparison;
  const comparisonEvidence = useMemo(() => new Map((previous?.evidence ?? []).map((entry) => [entry.id, entry])), [previous]);
  const evidenceOf = (id: string) => index.evidenceById.get(id) ?? comparisonEvidence.get(id);
  const evidence = evidenceId ? (evidenceOf(evidenceId) ?? null) : null;
  const openEvidence = useCallback(
    (id: string) => {
      const trigger = evidenceTrigger.current;
      const ids = trigger instanceof HTMLElement && trigger.dataset.evidenceId === id ? groupIdsAround(trigger) : [];
      setEvidenceIds(evidenceGroup(ids, id, (each) => index.evidenceById.get(each)?.kind));
      setEvidenceId(id);
    },
    [index.evidenceById],
  );
  // §18.14.9 a source evidence of this view opens its code; the others (and a comparison's own) the details dialog.
  const codeEvidence = evidence && isSourceEvidence(evidence) && index.evidenceById.get(evidence.id) === evidence ? evidence : null;
  const versions = useVersions(backend, view.projectId, view.mergeRequestIid, view.id);
  const previousCard = (compact: boolean) =>
    previous ? <PreviousSuggestions compact={compact} comparison={previous} evidenceById={evidenceOf} onOpenEvidence={openEvidence} versions={versions} /> : null;

  const archivedQuestions = data.capabilities.privateQuestionHistory === true;
  const questionSource = useMemo(() => comparison ? null : questionRevision(data, archivedQuestions), [comparison, data, archivedQuestions]);
  const readOnlyQuestions = data.capabilities.reviewQuestionsReadOnly === true;
  const questionVersion = archivedQuestions || readOnlyQuestions ? null : questionSource;
  const questionFiles = useMemo(() => new Map(changeFiles.map(file => [file.fileId, file])), [changeFiles]);
  const lines = useLineComposer(index, omitted, lazy, comments.controls.comment.enabled);
  const { composer, gapComposer, composerTarget, dragging, gapDragging } = lines;
  const questionScope = (archivedQuestions ? "history-" : readOnlyQuestions ? "read-" : "") + questionDraftScope(data.currentUser?.username, view, questionSource);
  const [questionDialog, setQuestionDialog] = useState<{ scope: string; open: boolean; items: QuestionReference[]; denied?: boolean } | null>(null);
  const privateDialog = questionDialog?.scope === questionScope ? questionDialog : null;
  const denied = privateDialog?.denied === true;
  useEffect(() => {
    setQuestionDialog(current => current?.scope === questionScope ? current : null);
  }, [questionScope]);
  // Discard references in the workspace and remount the composer to discard text,
  // pending image reads, reply targets and history together. Retry only on reopen.
  const forgetQuestions = useCallback(() => {
    setQuestionDialog(current => current?.scope === questionScope
      ? { ...current, items: [], denied: true } : current);
  }, [questionScope]);
  const setQuestions = (items: QuestionReference[], open = privateDialog?.open ?? false) =>
    setQuestionDialog({ scope: questionScope, open, items });
  const addQuestions = (items: QuestionReference[]) => {
    const updated = [...(privateDialog?.items ?? [])];
    const seen = new Set(updated.map(questionReferenceKey));
    for (const item of items) {
      const key = questionReferenceKey(item);
      if (!seen.has(key)) updated.push(item);
      seen.add(key);
    }
    setQuestions(updated);
  };

  // ---- comment environment --------------------------------------------------------
  const fullCommentEnv = useCommentEnv(comments, commentActions, backend, view.id, data.mergeRequest.webUrl, view.agent, setToast);
  const anchors = useMemo(() => {
    if (!compared) return null;
    const fullByPath = new Map(fullDiff.files.flatMap((file) => (file.newPath ? [[file.newPath, file.fileId] as const] : [])));
    const sameHeadFiles = new Map<string, string>();
    for (const file of compared.diff.files) {
      if (!file.newPath) continue;
      if (!file.newSameAsHead && compared.toSha !== fullDiff.headSha) continue;
      const fullFileId = fullByPath.get(file.newPath);
      if (fullFileId) sameHeadFiles.set(file.fileId, fullFileId);
    }
    return comparisonAnchors(compared.commentRuns, sameHeadFiles);
  }, [compared, fullDiff]);
  const commentEnv = anchors && fullCommentEnv ? {
    ...fullCommentEnv,
    state: { ...comments, discussions: anchors.visible(comments.discussions), drafts: anchors.visible(comments.drafts) },
  } : fullCommentEnv;
  const publishIndex = useMemo(() => compared ? indexReview(fullDiff, emptyContent) : index, [compared, fullDiff, index]);
  const outdated = useMemo(() => outdatedPlacement(compared ? [] : comments.discussions), [compared, comments.discussions]);
  const richText = (parts: Parameters<typeof RichText>[0]["parts"]) => (
    <RichText evidenceById={index.evidenceById} onOpenEvidence={openEvidence} parts={parts} />
  );
  // ---- §15.1.7 folding: this page's files and hunks, their defaults and the viewer's overrides ----
  const page = route.view === "files" ? "files" : guide ? "guide" : "unit";
  // §18.11: only the shown unit's key lines are marked, and only on its own page.
  const keyLines = useMemo(() => (unit && page === "unit" ? keyLineMarks(unit.keyLines) : undefined), [unit, page]);
  // §18.14: the unit page's right sidebar — open, collapsed into the annotation column, or closed (stored);
  // below 1200 px a summary bar instead, whatever is stored. Generated-file units have none.
  const wideAside = useMediaQuery(ASIDE_QUERY);
  const [asideState, setAsideState] = useReviewPref("unitAside");
  const asideUnit = unit && page === "unit" && !placeholder && unit.tier !== "static" ? unit : null;
  const asideMode = !asideUnit ? null : wideAside ? asideState : "brief";
  const reading = useKeyLineReading(mainRef, asideUnit?.keyLines ?? null);
  const keyLineHunks = useMemo(() => (unit && roleOf(unit) === "wiring" ? keyLineHunksOf(unit, index) : undefined), [unit, index]);
  const foldContext: FoldContext = { page, viewed, overrides: fold, index, ...(keyLineHunks ? { keyLineHunks } : {}) };
  const scopeFiles = useMemo(
    () => (unit ? unitFiles(unit, index) : diff.files.map((file) => ({ file, hunks: file.hunks }))).filter(({ file }) => !file.generated),
    [unit, index, diff],
  );
  // §13.4.1: the file view lists files in GitLab's「Changes」order, the same as its left tree.
  const filesInGitLabOrder = useMemo(() => gitLabFileOrder(diff.files), [diff]);
  const foldScope: FoldScopeFile[] = useMemo(
    () => scopeFiles.map(({ file, hunks }) => ({ fileId: file.fileId, shown: hunks.map((hunk) => hunk.hunkId), viewable: fileToggleIds(file, unit ? hunks : "all") })),
    [scopeFiles, unit],
  );
  const [pendingScroll, setPendingScroll] = useState<string | null>(null);
  const openAndScroll = (keys: string[], elementId: string | null, selector?: string) => {
    setFold((current) => openItems(current, keys));
    // A discussion inside a whitespace / format fold (§13.3) needs that layer open too.
    for (const key of keys) {
      const ref = index.hunkById.get(key);
      if (ref && isFolded(ref.hunk, expandedTrivia)) expandTrivia(key);
    }
    setPendingScroll(selector ?? (elementId ? `#${CSS.escape(elementId)}` : null));
  };
  useEffect(() => {
    if (!pendingScroll) return;
    const element = mainRef.current?.querySelector<HTMLElement>(pendingScroll);
    const main = mainRef.current;
    if (!element || !main) return;
    main.scrollTop += element.getBoundingClientRect().top - main.getBoundingClientRect().top - jumpOffset(main, element) - 41;
    setPendingScroll(null);
  });
  const [reference, setReference] = useState<(ChatTarget & { scope: string }) | null>(null);
  const answerReturn = useRef<string | null>(null);
  const revealReference = (target: ChatTarget, fromAnswer = false) => {
    const { hunkId, line, side } = target.anchor;
    if (!mainRef.current || !hunkId || !index.hunkById.has(hunkId)) return setToast("当前视图无法定位这段代码。");
    setReference({ fileId: target.fileId, anchor: target.anchor, start: target.start, end: target.end, scope: questionScope });
    if (fromAnswer) {
      answerReturn.current = positionScope + routerLocation.key;
      rememberJump({ scrollTop: mainRef.current.scrollTop, card: null });
      setQuestionDialog(current => current && { ...current, open: false });
    } else if (findChatCode(mainRef.current, target).length) return;
    openAndScroll([hunkId, fileFoldKey(target.fileId)], null);
    const next = new URLSearchParams(fromAnswer ? filesSearch(target.fileId) : searchParams);
    next.set("hunk", hunkId);
    next.set("side", side);
    next.set("line", String(line));
    setSearchParams(next, fromAnswer ? { state: { rvBack: { label: "回答", scope: positionScope } } } : undefined);
  };
  useEffect(() => {
    const main = mainRef.current;
    if (!reference || !main) return;
    if (reference.scope !== questionScope || denied) {
      setReference(null);
      return;
    }
    let done = false;
    let dispose: (() => void) | undefined;
    const locate = () => {
      const codes = findChatCode(main, reference);
      if (done || !codes.length) return;
      done = true;
      observer.disconnect();
      dispose = revealChatCode(codes, reference, main.querySelector(".rv-question-dialog"), () =>
        setQuestionDialog(current => current && { ...current, open: false }));
    };
    const observer = new MutationObserver(locate);
    observer.observe(main, { childList: true, subtree: true });
    const frame = requestAnimationFrame(locate);
    const timer = window.setTimeout(() => {
      if (!done) setToast("请展开对应的差异或切换为原始 diff，再定位这段代码。");
      setReference(null);
    }, 3500);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); clearTimeout(timer); dispose?.(); };
  }, [reference, setToast, questionScope, denied]);

  const foldClosed = (hunkId: string | null, fileId: string | null) => {
    const ref = hunkId ? index.hunkById.get(hunkId) : undefined;
    if (ref && !ref.file.generated && isHunkClosed(ref.hunk.hunkId, foldContext)) return true;
    const scoped = fileId ? foldScope.find((file) => file.fileId === fileId) : undefined;
    return Boolean(scoped && isFileClosed(scoped.fileId, scoped.viewable, scoped.shown, foldContext));
  };
  const openFold = (hunkId: string | null, fileId: string | null) =>
    setFold((current) => openItems(current, [...(hunkId ? [hunkId] : []), ...(fileId ? [fileFoldKey(fileId)] : [])]));
  const expandPage = () => setFold((current) => expandAll(current, foldScope));
  const collapseAllFiles = () => setFold((current) => collapseAll(current, foldScope));
  const collapsePage = () => setFold((current) => collapseViewed(current, foldScope, viewed));
  const truncated = truncatedNote(scopeFiles.map(({ file }) => file));

  const routerLocation = useLocation();
  const positionScope = JSON.stringify([data.currentUser?.username, view.projectId, view.id, view.viewTaskId,
    diff.baseSha, diff.headSha, diff.startSha]);
  const jumpReturn = returnOf(routerLocation.state, positionScope);
  const returnHunk = jumpReturn?.anchor?.hunkId;
  const diffEnv: DiffEnv = {
    page,
    targetHunkId: returnHunk ?? (route.view === "files" ? route.hunkId : null),
    locatingNote: pendingScroll !== null,
    content,
    generating,
    index,
    depth,
    mode,
    wrap,
    rawDiff,
    projectUrl,
    baseSha: diff.baseSha,
    headSha: compared ? compared.toSha : view.headSha,
    viewed,
    ...(rewritten ? { rewritten } : {}),
    ...(undone && undone.size > 0 ? { undone } : {}),
    ...(partly && partly.size > 0 ? { partlySeen: partly } : {}),
    ...(changedSinceSeen ? { changedSinceSeen } : {}),
    ...(findingTrack ? { findingTrack } : {}),
    ...(profileFiltered ? { profileFiltered } : {}),
    viewedEditable: viewedEditable(data),
    toggleViewed,
    fold: foldContext,
    toggleFold: (key, closedNow) => setFold((current) => toggleFold(current, key, closedNow)),
    openAndScroll,
    expandedTrivia,
    toggleTrivia,
    omitted,
    lazy,
    scrollRoot: mainRef,
    comments: commentEnv,
    controls: comments.controls,
    outdated,
    selection: dragging ?? composer?.selection ?? null,
    gapSelection: gapDragging ?? gapComposer?.selection ?? null,
    selectStart: lines.selectStart,
    selectLine: lines.selectLine,
    selectEnter: lines.selectEnter,
    selectGapStart: lines.selectGapStart,
    selectGapLine: lines.selectGapLine,
    selectGapEnter: lines.selectGapEnter,
    registerGapLines: lines.registerGapLines,
    composer,
    gapComposer,
    composerTarget: anchors && composerTarget ? { ...composerTarget, publishAnchor: anchors.toFull(composerTarget.anchor) } : composerTarget,
    archivedQuestions: (archivedQuestions || readOnlyQuestions) && !denied,
    ...(questionVersion && !denied ? { askQuestion: {
      target: lines.questionTarget,
      addFile: (file, hunk) => addQuestions([questionFileReference(file, questionVersion, hunk)]),
      open: ({ fileId, anchor }) => {
        if (!anchor.hunkId) return;
        const hunk = lines.linedHunk(anchor.hunkId);
        const bounds = hunk && anchorRows(hunk, anchor);
        if (!bounds || !hunk) return;
        const rows = hunkLines(hunk).slice(bounds[0], bounds[1] + 1);
        const items: QuestionSelection[] = [];
        for (const row of rows) {
          const side = row.kind === "context" ? anchor.side : row.kind === "del" ? "old" : "new";
          if (composer?.selection.side && composer.selection.side !== side) continue;
          const line = side === "old" ? row.oldLine : row.newLine;
          if (line === undefined) continue;
          const previous = items.at(-1);
          if (previous && previous.anchor.side === side && (previous.anchor.endLine ?? previous.anchor.line) === line - 1) {
            previous.anchor.endLine = line;
            previous.excerpt += "\n" + row.text;
            previous.label = questionAnchorLabel(questionFiles.get(fileId), fileId, previous.anchor);
          } else {
            const target = { hunkId: anchor.hunkId, side, line } as const;
            items.push({ ...questionVersion, fileId, anchor: target,
              label: questionAnchorLabel(questionFiles.get(fileId), fileId, target), excerpt: row.text });
          }
        }
        addQuestions(items);
      },
    } } : {}),
    closeComposer: lines.closeComposer,
    suggestion: lines.suggestion,
    onOpenEvidence: openEvidence,
    onOpenConflict: (target, trigger) => setConflict({ conflict: target, trigger }),
    numbers,
    // §19.3.5: a comparison's images and unchanged lines are read at its own ends.
    imageUrl: compared ? (fileId: string, side: "old" | "new") => `${backend.imageUrl(fileId, side)}${comparisonEndsQuery(compared)}` : backend.imageUrl,
    readLines: compared ? (fileId, side, start, end) => backend.readLines(fileId, side, start, end, compared) : backend.readLines,
    signedIn: Boolean(data.currentUser),
    mergeRequestWebUrl: data.mergeRequest.webUrl,
    hover: {
      files: hoverFiles,
      toolbar: hoverToolbarState(appliedHover, latestHover),
      onRefresh: refreshHover,
      unindexed,
      paneProps: hoverCard.paneProps,
      peekRowId: hoverCard.peek?.rowId ?? null,
      ...((hoverFiles.active || (!comparison && data.capabilities.rebuildTypes)) && diff.headSha === view.headSha && {
        openFileReferences: (anchor: HTMLElement) => hoverCard.peek?.anchor === anchor ? hoverCard.closePeek() : hoverCard.openPeek(anchor, [], "references"),
      }),
    },
    ...(i18nSnapshot
      ? {
          i18n: {
            snapshot: i18nSnapshot,
            enabled: i18nInline,
            locale: i18nLocale,
            onToggle: setI18nInline,
            onLocaleChange: setI18nLocalePref,
            card: i18nCard,
          },
        }
      : {}),
    ...(keyLines ? { keyLines, keyLinePills: asideMode !== "open", currentKeyLine: reading.current } : {}),
    ...(asideMode === "collapsed" && asideUnit
      ? { asideStrip: <UnitAsideStrip current={reading.current} evidenceById={index.evidenceById} onExpand={() => setAsideState("open")} unit={asideUnit} /> }
      : {}),
    ...(guide
      ? {
        sideNotes: notes,
        renderSideNote: (unitId: string) => {
          const noted = content.units.find((candidate) => candidate.unitId === unitId)!;
          return <SideNote depth={depth} number={numbers.get(unitId) ?? 0} richText={richText} unit={noted} />;
        },
      }
      : {}),
  };
  const goToUnit = (unitId: string) => {
    const hunkId = firstHunkOf(unitId, notes);
    const fileId = order.placed.find((entry) => entry.unitId === unitId)?.file.fileId;
    const element = hunkId ? document.getElementById(`rv-hunk-${hunkId}`) : fileId ? document.getElementById(`rv-file-${fileId}`) : null;
    const main = mainRef.current;
    if (!element || !main) return;
    main.scrollTop += element.getBoundingClientRect().top - main.getBoundingClientRect().top - jumpOffset(main, element) - 16;
  };

  const shownUnitId = unit?.unitId ?? placeholder?.unit.unitId;
  // §13.11 back from a jump: this entry remembers where the reader was.
  const targetFileId = useRouteTarget({ mainRef, index, route, searchParams, unitId: shownUnitId, omitted, lazy, linedHunk: lines.linedHunk, expandedTrivia, expandTrivia, foldClosed, openFold, holdScroll: jumpReturn !== null });
  const returnFile = jumpReturn?.anchor?.fileId;
  const returnKind = jumpReturn?.anchor?.kind;
  const needHover = hoverFiles.need;
  useEffect(() => {
    if (returnFile && returnKind === "token") needHover(returnFile);
  }, [returnFile, returnKind, needHover]);
  const restoredKey = useRef<string | null>(null);
  useEffect(() => {
    const key = positionScope + routerLocation.key;
    if (restoredKey.current === key) return;
    restoredKey.current = key;
    if (answerReturn.current === key) {
      answerReturn.current = null;
      setReference(null);
      setQuestionDialog(current => current?.scope === questionScope && !current.denied ? { ...current, open: true } : current);
    }
    if (!returnFile) return;
    if (omitted) lazy.need(returnFile);
    if (foldClosed(returnHunk ?? null, returnFile)) openFold(returnHunk ?? null, returnFile);
    const ref = returnHunk && index.hunkById.get(returnHunk);
    if (ref && isFolded(ref.hunk, expandedTrivia)) expandTrivia(ref.hunk.hunkId);
  });
  const saveDiscussion = useJumpRestore(mainRef, jumpReturn, routerLocation.key, positionScope);

  // Keep the URL on what is shown: a placeholder whose group finished moves to the group's first unit.
  // A URL without `?unit=` is the landing page (§15.1.3), which a refresh never moves, so nothing else is pinned.
  const pin = Boolean(shownUnitId && route.view === "units" && unitRoute?.redirect);
  useEffect(() => {
    if (!pin || !shownUnitId) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("unit", shownUnitId);
        next.set("depth", depth);
        return next;
      },
      { replace: true },
    );
  }, [depth, pin, setSearchParams, shownUnitId]);

  /** §18.15: the unit's first change in a file, from the islands notice. */
  const jumpToFile = (path: string) => {
    const ref = unit?.hunkIds.map((hunkId) => index.hunkById.get(hunkId)).find((candidate) => candidate?.file.newPath === path);
    if (!ref) return;
    jumpTo(path, hunkLines(ref.hunk).find((line) => line.kind === "add")?.newLine ?? ref.hunk.newStart);
  };
  const jumpTo = (path: string, line: number) => {
    const main = mainRef.current;
    const cell = main?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"][data-line="${line}"]`);
    if (!main) return;
    if (!cell) {
      // Not on screen (a folded hunk, a mechanical unit's file list, lines not loaded yet): route to its
      // hunk, which opens the unit in full and lets the route target scroll there once it renders.
      const target = hunkAtLine(diff, path, line, unit?.hunkIds);
      if (!target) {
        // §18.11.3: outside every hunk. Expanding an unchanged part reads GitLab, so it is left to the reader:
        // bring the file into view and say where the line is. A path the diff does not hold only gets the hint.
        const fileId = diff.files.find((file) => file.newPath === path)?.fileId;
        const header = fileId ? document.getElementById(`rv-file-${fileId}`) : null;
        if (header) {
          main.scrollTop += header.getBoundingClientRect().top - main.getBoundingClientRect().top - jumpOffset(main, header) - 16;
          setToast(`第 ${line} 行在未改动的部分，用文件里的「展开」查看。`);
        } else {
          setToast(`${path.split("/").pop()}:${line} 不在本次 diff 里。`);
        }
        return;
      }
      if (searchParams.get("hunk") === target.hunkId && searchParams.get("side") === target.side && searchParams.get("line") === String(line)) {
        // The URL already names this line (the reader folded it since): no navigation to react to, so open it here.
        const fileId = index.hunkById.get(target.hunkId)?.file.fileId;
        openAndScroll([target.hunkId, ...(fileId ? [fileFoldKey(fileId)] : [])], null, `[data-path="${CSS.escape(path)}"][data-line="${line}"]`);
        return;
      }
      setSearchParams((current) => {
        const next = new URLSearchParams(current);
        next.set("hunk", target.hunkId);
        next.set("side", target.side);
        next.set("line", String(line));
        return next;
      });
      return;
    }
    main.scrollTop += cell.getBoundingClientRect().top - main.getBoundingClientRect().top - jumpOffset(main, cell) - 41;
    flashRow(cell);
  };

  const approve = async () => {
    if (!unit || !dock?.approve.enabled) return;
    try {
      if (!devSample) await postReviewViewAction(view.id, { action: "approve", headSha: view.headSha });
      markDecided([unit.unitId]);
      setToast(devSample ? "开发样例：未调用 GitLab；已决定进度只保存在本机。" : "已以你的 GitLab 身份批准此 MR。");
    } catch (error) {
      setToast(`批准失败：${errorMessage(error)}`);
    }
  };

  const submitAdopt = async () => {
    if (!submit.enabled) return;
    const payload = adoptPayload(drafts, summary);
    setSubmitting(true);
    try {
      if (!devSample) await postReviewViewAction(view.id, { action: "adopt_suggestions", headSha: view.headSha, ...payload });
      const unitIds = drafts.filter((draft) => payload.items.some((item) => item.itemId === draft.itemId)).map((draft) => draft.unitId);
      markDecided(unitIds);
      setAdopt(null);
      setToast(devSample ? "开发样例：未发送评论；已决定进度只保存在本机。" : "已在 MR 上发表采纳的建议。");
    } catch (error) {
      setToast(`采纳失败：${errorMessage(error)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const closeEvidence = useCallback(() => setEvidenceId(null), []);
  const closeConflict = useCallback(() => setConflict(null), []);
  const closeAdopt = useCallback(() => setAdopt(null), []);
  const closePublish = useCallback(() => setPublishOpen(false), []);
  const openAdopt = (unitId: string | null) => setAdopt({ focusUnitId: unitId });
  const startReview = () => {
    commentActions.startReview();
    setToast("评审已开始：之后的评论会先存成 GitLab 草稿，最后一次性发布。");
  };

  const evidenceWarning = evidence ? data.validation?.warnings.find((warning) => warning.message.includes(evidence.id))?.message : undefined;
  const progress: Progress = unit
    ? viewedProgress(unit, index, viewed)
    : unseeable
      ? diffViewedProgress({ ...diff, files: diff.files.map((file) => ({ ...file, hunks: file.hunks.filter((hunk) => !unseeable.has(hunk.hunkId)) })) }, viewed)
      : diffViewedProgress(diff, viewed);
  const openAside = () => setAsideState("open");
  const asideProps = asideUnit
    ? {
        unit: asideUnit,
        position: numbers.get(asideUnit.unitId) ?? 0,
        total: content.units.length,
        depth,
        current: reading.current,
        hovered: reading.hovered,
        evidenceById: index.evidenceById,
        onOpenEvidence: openEvidence,
        onJump: (path: string, line: number, number: number) => {
          reading.setCurrent(number);
          jumpTo(path, line);
        },
      }
    : null;
  const toolbar = (
    <>
      <DiffToolbar
        {...(asideMode === "closed" ? { onOpenAside: openAside } : {})}
        fullscreen={fullscreen}
        onCollapseAll={collapseAllFiles}
        onCollapseViewed={collapsePage}
        onExpandAll={expandPage}
        onToggleFullscreen={toggleFullscreen}
        onModeChange={setMode}
        onRawDiffChange={changeRawDiff}
        onStartReview={startReview}
        onWrapChange={setWrap}
        progress={progress}
        progressLabel={comparison ? (comparison.commit ? "本提交已看" : since && since.fromSha === comparison.fromSha && since.toSha === comparison.toSha ? "新改动已看" : "本区间已看") : ""}
        truncated={truncated}
      />
      {historical ? showsHistoricalHoverLine(hoverView, diff.files) ? <HistoricalHoverLine /> : null : <HoverNoticeLine summary={appliedHover} />}
      {asideMode === "brief" && asideProps ? <UnitBrief compact={narrow} {...asideProps} /> : null}
    </>
  );
  const hunkTotal = diff.files.reduce((sum, file) => sum + file.hunks.length, 0);

  // §18.10.2: only pages with the diff toolbar go full-screen; leaving for one without it (the overview) leaves full-screen.
  const hasToolbar = !placeholder && (guide || Boolean(unit) || route.view === "files");
  useEffect(() => {
    if (!hasToolbar) setFullscreen(false);
  }, [hasToolbar]);
  // A link followed from the floating sidebar shows the new page with the sidebar tucked away again.
  const { hide: hideFloat } = float;
  const location = searchParams.toString();
  useEffect(() => hideFloat(), [location, hideFloat]);
  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => {
      const action = layoutShortcut(event, isTypingTarget(event.target));
      if (!action) return;
      if (action === "toggle-aside") {
        // §18.14.4: open ⇄ collapsed; closed opens. Below 1200 px the summary bar has its own toggle.
        if (!asideUnit || !wideAside) return;
        setAsideState(asideState === "open" ? "collapsed" : "open");
      } else if (action === "toggle-sidebar") {
        if (narrow || fullscreen) return;
        toggleSidebarMode();
      } else if (action === "next-unit" || action === "previous-unit") {
        const step = action === "next-unit" ? nextStep : previousStep;
        if (!step) return;
        setSearchParams(new URLSearchParams(unitSearch(step.unit.unitId, depth)));
      } else if (action === "toggle-fullscreen") {
        if (!hasToolbar) return;
        setFullscreen((current) => !current);
      } else {
        if (escapeOwnedElsewhere()) return;
        if (fullscreen) setFullscreen(false);
        else if (float.open) {
          // Closing explicitly: keyboard focus inside the sidebar goes back to the handle, not into a hidden panel (!205 review).
          const focusInside = shellRef.current?.contains(document.activeElement) ?? false;
          float.hide();
          if (focusInside) document.querySelector<HTMLElement>(".rv-sidebar-handle")?.focus();
        } else return;
      }
      event.preventDefault();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [narrow, fullscreen, hasToolbar, toggleSidebarMode, float, nextStep, previousStep, depth, setSearchParams, asideUnit, wideAside, asideState, setAsideState]);
  // Selecting a file only scrolls the existing toolbar. Remeasuring here forces layout before the jump.
  const stickyLocation = new URLSearchParams(searchParams);
  stickyLocation.delete("file");
  useStickyHeaders(mainRef, `${fullscreen}|${stickyLocation}|${hasToolbar}|${view.status}|${data.newer?.status}|${data.readOnly}|${asideMode}`);
  const workspaceClass = ["rv-workspace", floating ? "rv-sidebar-floating" : "", fullscreen ? "rv-fullscreen" : ""].filter(Boolean).join(" ");

  return (
    <>
      <div className={workspaceClass}>
        {fullscreen ? null : (
          <div
            className={floating ? (float.open ? "rv-sidebar-shell rv-floating rv-open" : "rv-sidebar-shell rv-floating") : "rv-sidebar-shell"}
            onBlur={
              floating
                ? (event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) float.scheduleClose();
                  }
                : undefined
            }
            onFocus={floating ? float.show : undefined}
            onMouseEnter={floating ? float.cancelClose : undefined}
            onMouseLeave={floating ? float.scheduleClose : undefined}
            ref={shellRef}
          >
        <ReviewSidebar
          content={comparison ? (contentOrEmpty ?? content) : content}
          current={unit}
          decided={decided}
          depth={depth}
          diff={diff}
          index={index}
          home={home}
          homeHref={homeHref}
          layout={layout}
          numbers={numbers}
          orderedFiles={order}
          selectedFileId={targetFileId ?? null}
          tab={route.view === "files" ? "files" : "units"}
          filesOnly={filesOnly?.state ?? null}
          versionSwitch={<VersionSwitch beforeChange={saveDiscussion} comparison={comparison} fileCount={diff.files.length} full={fullDiff} loading={compareLoad.load.kind === "pending"} since={since} />}
          {...(comparison ? { fileHref: (fileId: string) => comparisonFileSearch(comparison, fileId) } : {})}
          view={view}
          viewed={viewed}
          pin={narrow ? null : { floating, onToggle: toggleSidebarMode }}
          expanded={expanded}
          onToggleGroup={toggleGroup}
          currentGroupId={groupEntry?.group.groupId ?? null}
          profileFiltered={comparison ? undefined : data.profileFiltered}
        />
        {narrow ? null : <SidebarResizer onResize={setSidebarWidth} shellRef={shellRef} width={sidebarWidth} />}
          </div>
        )}
        {floating && !fullscreen ? <SidebarEdge onLeave={float.scheduleClose} onOpen={float.show} open={float.open} /> : null}
        <main className={dragging ? "rv-main rv-selecting" : "rv-main"} id="rv-main" ref={mainRef} tabIndex={-1}>
          <JumpReturnBar canForward={Boolean(jumpReturn?.anchor)} scope={positionScope} />
          <ViewBanners data={data} filesOnly={progressRoute ? null : (filesOnly?.state ?? null)} />
          <div className="rv-main-inner">
            {(privateDialog || questionSource || (!comparison && data.currentUser && view.status === "READY" && view.viewTaskId && data.diff?.headSha === view.headSha)) && <>
              {questionVersion && !denied && <NativeQuestionSelection key={"selection-" + questionScope}
                files={questionFiles} revision={questionVersion} add={addQuestions} />}
              <PrivateReviewQuestions
                key={denied ? "denied-" + questionScope : questionScope} denied={denied} onAccessLost={forgetQuestions}
                backend={backend} projectUrl={projectUrl}
                viewer={data.currentUser?.username} onJump={revealReference} viewId={view.id} revision={questionSource}
                archived={archivedQuestions} readOnly={readOnlyQuestions} onReload={onReload} open={privateDialog?.open ?? false}
                onJumpFile={(fileId, hunkId) => {
                  if (hunkId) openAndScroll([fileFoldKey(fileId), hunkId], "rv-hunk-" + hunkId);
                  else openAndScroll([fileFoldKey(fileId)], "rv-file-" + fileId);
                  setSearchParams(filesSearch(fileId));
                }}
                items={privateDialog?.items ?? []} onRemove={index => setQuestions((privateDialog?.items ?? []).filter((_, i) => i !== index))}
                onSent={sent => setQuestionDialog(current => current?.scope === questionScope
                  ? { ...current, items: current.items.filter(item => !sent.includes(item)) }
                  : current)}
                files={questionFiles} onRestore={addQuestions}
                onOpen={() => setQuestions(privateDialog?.items ?? [], true)}
                onClose={() => setQuestionDialog(current => current && { ...current, open: false })}
              />
            </>}
            {home && !fullscreen ? (
              <div className="rv-home-bar">
                <div className="rv-home-title">
                  <div className="rv-eyebrow">
                    <Icon name={guide ? "file" : "layers"} />
                    MR !{view.mergeRequestIid} · {guide ? "完整 diff" : "总览"}
                  </div>
                  {versions ? <VersionPicker versions={versions} viewId={view.id} /> : null}
                </div>
                <LayoutSwitch current={layout} />
              </div>
            ) : null}
            {fullscreen ? null : (
              <>
                <TriviaBanner summary={data.triviaSummary} />
                {guide ? null : <ValidationStrip validation={data.validation} />}
                <CommentsNotice actions={commentActions} state={comments} />
              </>
            )}
            {progressRoute && filesOnly ? filesOnly.progressPage : (<DiffProvider env={diffEnv}>
              {placeholder ? (
                <PlaceholderGroupPage
                  diffSearch={placeholderDiffSearch(placeholder.unit, index)}
                  fileCount={new Set(placeholder.unit.hunkIds.map((hunkId) => index.hunkById.get(hunkId)?.file.fileId).filter(Boolean)).size}
                  generating={generating}
                  group={placeholder.group}
                  label={pendingGroupLabel(placeholder.unit.groupId, view.progress, generating)}
                  unit={placeholder.unit}
                />
              ) : guide ? (
                <>
                  {fullscreen ? null : <GuideCard
                    content={readable}
                    footer={<ValidationStrip validation={data.validation} />}
                    mergeRequestWebUrl={data.mergeRequest.webUrl}
                    numbers={numbers}
                    onGoToUnit={goToUnit}
                    previous={previousCard(true)}
                    stats={`${view.stats?.changedLines ?? 0} 行 · ${hunkTotal} 个 hunk · ${diff.files.length} 个文件`}
                  />}
                  <GuideDiff order={order} toolbar={toolbar} />
                </>
              ) : routesPage ? (
                <RouteTablePage env={routeEnv} table={routeTable} />
              ) : home ? (
                <OverviewPage
                  routes={hasRoutes(routeTable) ? <RoutesOverviewSection env={routeEnv} table={routeTable} /> : undefined}
                  i18n={
                    i18nSnapshot ? (
                      <I18nOverviewSection
                        depth={depth}
                        files={diff.files}
                        headSha={view.headSha}
                        index={index}
                        projectUrl={projectUrl}
                        snapshot={i18nSnapshot}
                      />
                    ) : undefined
                  }
                  content={readable}
                  depth={depth}
                  diff={diff}
                  evidenceById={index.evidenceById}
                  index={index}
                  intentFooter={<ViewTokens stats={view.stats} />}
                  mergeRequestWebUrl={data.mergeRequest.webUrl}
                  numbers={numbers}
                  onOpenEvidence={openEvidence}
                  newDiagnostics={<NewDiagnosticsSection depth={depth} files={diff.files} index={index} summary={appliedHover} />}
                  previous={previousCard(false)}
                  groupLevel={
                    grouped ? (
                      <>
                        <section className="rv-overview-section">
                          <div className="rv-section-heading">
                            <h2>分组依赖图</h2>
                            <span className="rv-small rv-faint">{drill.filter((entry) => !entry.handled).length} 个组 · 点 ⊕ 在图里展开，点组名进入组页</span>
                          </div>
                          <GroupGraphView content={content} depth={depth} expanded={expanded} numbers={numbers} onToggle={toggleGroup} state={drillState} />
                        </section>
                        <section className="rv-overview-section">
                          <div className="rv-section-heading">
                            <h2>分组地图</h2>
                            <span className="rv-small rv-faint">按阅读顺序 · 点击组查看汇总</span>
                          </div>
                          <GroupMap depth={depth} groups={drill} state={drillState} />
                        </section>
                      </>
                    ) : undefined
                  }
                />
              ) : groupEntry ? (
                <GroupPage
                  content={content}
                  depth={depth}
                  entry={groupEntry}
                  homeHref={homeHref}
                  state={drillState}
                  unitGraph={<DependencyGraphView content={groupContent(readable, groupEntry.units)} depth={depth} />}
                  unitMap={
                    <UnitMap
                      content={groupContent(readable, groupEntry.units)}
                      depth={depth}
                      diff={diff}
                      evidenceById={index.evidenceById}
                      index={index}
                      numbers={numbers}
                      onOpenEvidence={openEvidence}
                    />
                  }
                />
              ) : unit ? (
                <div className={`rv-unit-layout rv-aside-${asideMode ?? "none"}`}>
                  <div className="rv-unit-body">
                  {fullscreen ? null : <UnitPanel
                    breadcrumb={grouped ? breadcrumbOf(unit.groupId) : null}
                    agent={view.agent}
                    content={content}
                    numbers={numbers}
                    depth={depth}
                    evidenceById={index.evidenceById}
                    onJump={jumpTo}
                    onOpenFile={jumpToFile}
                    onOpenAdopt={openAdopt}
                    onOpenEvidence={openEvidence}
                    onRegenerate={onRegenerate}
                    openAdopt={dock!.openAdopt}
                    projectUrl={projectUrl}
                    regenerate={regenerate}
                    unit={unit}
                    units={content.units}
                    viewTaskId={view.viewTaskId}
                    notResumedReason={data.generationInfo?.notResumed?.reason}
                    mergeRequest={{ projectId: view.projectId, iid: view.mergeRequestIid }}
                  />}
                  <UnitDiff onExpandAll={expandPage} toolbar={toolbar} unit={unit} />
                  </div>
                  {asideMode === "open" && asideProps ? (
                    <UnitAside {...asideProps} onClose={() => setAsideState("closed")} onCollapse={() => setAsideState("collapsed")} />
                  ) : null}
                  {asideMode === "closed" ? <AsideHandle onOpen={openAside} /> : null}
                </div>
              ) : (
                <>
                  {fullscreen ? null : comparison ? (
                    <ComparisonIntro
                      commits={fullDiff.commits ?? []}
                      comparison={comparison}
                      diff={compared ? diff : null}
                      mergeRequestIid={view.mergeRequestIid}
                      since={Boolean(since && since.fromSha === comparison.fromSha && since.toSha === comparison.toSha)}
                    />
                  ) : <section className="rv-files-intro">
                    <div className="rv-eyebrow">
                      <Icon name="file" />
                      MR !{view.mergeRequestIid} · 完整 diff
                    </div>
                    <div className="rv-files-title-row">
                      <h1>全部文件变更</h1>
                      <span className="rv-muted rv-small">
                        {diff.files.length} 个文件 · {hunkTotal} 个 hunk
                      </span>
                    </div>
                    <p className="rv-tier-reason">已看状态与单元页共享。在这里勾选文件会覆盖它的全部非生成 hunk；每个 hunk 都能跳回所属单元。</p>
                  </section>}
                  {commentEnv ? <OutdatedSection discussions={outdated.elsewhere} env={commentEnv} title="不在本视图中的过期讨论" /> : null}
                  {carry && !comparison ? <CarryNotice carry={carry} viewId={view.id} /> : null}
                  {findingTrack ? <FindingTrackFileList items={trackItemsOutsideDiff(findingTrack, diff.files)} title="上一轮的发现：所在文件已不在本次改动中" /> : null}
                  {comparison ? <ComparisonBar comparison={comparison} commits={fullDiff.commits ?? []} diff={compared ? diff : null} /> : null}
                  {comparison && compareLoad.load.kind === "pending" ? (
                    <ComparisonPending />
                  ) : comparison && compareLoad.load.kind === "failed" ? (
                    <ComparisonFailed error={compareLoad.load.error} onRetry={compareLoad.retry} />
                  ) : (
                    <FilesDiff files={filesInGitLabOrder} targetFileId={returnFile ?? targetFileId} toolbar={toolbar} />
                  )}
                </>
              )}
            </DiffProvider>)}
          </div>
        </main>
        <ReviewOverlay>
          <HoverCardLayer
            key={positionScope}
            context={{ viewId: view.id, positionScope, componentDoc: backend.componentDoc, definition: symbolReads.definition,
              ...(!comparison && data.capabilities.rebuildTypes && { rebuildTypes: () => rebuildReviewViewTypes(view.id, view.headSha, view.viewTaskId) }),
              references: symbolReads.references, referenceSource: symbolReads.referenceSource, ...(!comparison && { lookup: backend.lookup }),
              files: diff.files, index, page, depth, numbers, units: content.units, projectUrl, headSha: diff.headSha, baseSha: diff.baseSha, changeFiles }}
            controller={hoverCard}
            hover={hoverFiles}
            scrollRoot={mainRef}
          />
        </ReviewOverlay>
        <I18nHoverCardLayer
          controller={i18nCard}
          headSha={compared ? compared.toSha : view.headSha}
          projectUrl={projectUrl}
          snapshot={i18nSnapshot}
        />
      </div>

      {comments.reviewing && comments.drafts.length > 0 ? (
        <ReviewDock
          count={comments.drafts.length}
          onOpen={() => setPublishOpen(true)}
          publish={comments.controls.publish}
          {...(unit && dock && !placeholder ? { next: <NextUnitLink depth={depth} homeHref={homeHref} next={nextStep} /> } : {})}
        />
      ) : placeholder ? null : unit && dock ? (
        <ActionDock depth={depth} dock={dock} homeHref={homeHref} next={nextStep} onApprove={() => void approve()} onOpenAdopt={() => openAdopt(unit.suggestion.items.length > 0 ? unit.unitId : null)} unit={unit} />
      ) : (
        <FilesDock
          onStartReview={startReview}
          progress={comparison ? diffViewedProgress(fullDiff, viewerState.viewed) : progress}
          reviewing={comments.reviewing}
          start={comments.controls.startReview}
          truncated={truncated}
          {...(route.view !== "files" && !guide ? { units: unitProgress(content.units, index, viewed, decided), generatedHunks: generatedHunkCount(diff) } : {})}
        />
      )}

      <EvidenceHoverLayer backend={backend} evidenceById={index.evidenceById} viewId={view.id} />
      <EvidenceCodeDialog
        backend={backend}
        discussions={data.findingDiscussions}
        evidence={codeEvidence}
        group={evidenceIds}
        headSha={view.headSha}
        onClose={closeEvidence}
        onNavigate={setEvidenceId}
        onOpenInDiff={(path, line) => jumpTo(path, line)}
        projectUrl={projectUrl}
        validationNote={evidenceWarning}
        viewId={view.id}
        docSummary={hoverFiles.summary}
      />
      <EvidenceDialog
        discussions={data.findingDiscussions}
        evidence={codeEvidence ? null : evidence}
        headSha={view.headSha}
        onClose={closeEvidence}
        projectUrl={projectUrl}
        validationNote={evidenceWarning}
      />
      <ConflictDialog
        conflict={conflict?.conflict ?? null}
        evidenceById={index.evidenceById}
        headSha={view.headSha}
        headerRef={headerRef}
        onClose={closeConflict}
        projectUrl={projectUrl}
        scrollContainer={mainRef}
        trigger={conflict?.trigger ?? null}
      />
      {REVIEW_VIEW_ACTIONS_UI ? (
        <AdoptPanel
          discussions={data.findingDiscussions}
          drafts={drafts}
          focusUnitId={adopt?.focusUnitId ?? null}
          groups={groups}
          onClose={closeAdopt}
          onSubmit={() => void submitAdopt()}
          open={adopt !== null}
          setDrafts={setDrafts}
          setSummary={setSummary}
          submit={submit}
          submitting={submitting}
          summary={summary}
        />
      ) : null}
      {fullCommentEnv ? <PublishDialog env={fullCommentEnv} index={publishIndex} mergeRequestIid={view.mergeRequestIid} onClose={closePublish} open={publishOpen} /> : null}
    </>
  );
}

/**
 * §18.10.1: the floating sidebar's 8 px left-edge zone. The pointer reaching
 * it opens the sidebar; its handle opens it on click (touch, or no hover).
 */
/**
 * §18.10.10 the sidebar's right edge: drag to resize (240–480 px), ← / → by
 * 16 px, double click back to the default. Stored in this browser.
 */
function SidebarResizer({ width, onResize, shellRef }: { width: number | null; onResize: (width: number | null, persist: boolean) => void; shellRef: RefObject<HTMLDivElement> }) {
  const drag = useRef<{ start: number; x: number } | null>(null);
  const [defaultWidth, setDefaultWidth] = useState(278);
  useLayoutEffect(() => {
    const sidebar = shellRef.current?.querySelector<HTMLElement>(".rv-sidebar");
    if (!sidebar || width !== null) return;
    const observer = new ResizeObserver(() => setDefaultWidth(sidebar.offsetWidth));
    observer.observe(sidebar);
    return () => observer.disconnect();
  }, [shellRef, width]);
  const measured = width ?? defaultWidth;
  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    const started = drag.current;
    if (!started) return;
    drag.current = null;
    event.currentTarget.classList.remove("rv-dragging");
    onResize(resizedSidebarWidth(started.start, event.clientX - started.x), true);
  };
  return (
    <div
      aria-label="调整左栏宽度"
      aria-orientation="vertical"
      aria-valuemax={SIDEBAR_WIDTH_RANGE.max}
      aria-valuemin={SIDEBAR_WIDTH_RANGE.min}
      aria-valuenow={Math.round(measured)}
      className="rv-sidebar-resize"
      onDoubleClick={() => onResize(null, true)}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
        event.preventDefault();
        onResize(resizedSidebarWidth(measured, event.key === "ArrowLeft" ? -16 : 16), true);
      }}
      onLostPointerCapture={end}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.classList.add("rv-dragging");
        drag.current = { start: measured, x: event.clientX };
      }}
      onPointerMove={(event) => {
        const started = drag.current;
        if (started) onResize(resizedSidebarWidth(started.start, event.clientX - started.x), false);
      }}
      onPointerUp={end}
      role="separator"
      tabIndex={0}
      {...tip("拖动调整左栏宽度，双击恢复默认")}
    />
  );
}

function SidebarEdge({ open, onOpen, onLeave }: { open: boolean; onOpen: () => void; onLeave: () => void }) {
  return (
    <div className="rv-sidebar-edge" onMouseEnter={onOpen} onMouseLeave={onLeave}>
      <button
        aria-expanded={open}
        aria-label="打开左栏"
        className="rv-sidebar-handle"
        onClick={(event) => {
          onOpen();
          // Opened from the keyboard: take focus into the sidebar so Tab walks its links.
          if (event.detail === 0) {
            window.requestAnimationFrame(() => document.querySelector<HTMLElement>(".rv-sidebar-shell.rv-floating a[href], .rv-sidebar-shell.rv-floating button")?.focus());
          }
        }} {...tip("打开左栏（鼠标移到窗口左边缘也会打开）")} type="button">
        <Icon name="chevron" />
      </button>
    </div>
  );
}

/** The comment widgets' environment; null while comments are off (no GitLab login). */
function useCommentEnv(
  state: CommentsState,
  actions: CommentActions,
  backend: ReviewViewBackend,
  viewId: string,
  mergeRequestWebUrl: string,
  agent: string,
  toast: (message: string) => void,
): CommentEnv | null {
  const urlCtx = useMemo(() => ({ viewId, gitlabOrigin: gitlabOriginOf(mergeRequestWebUrl) }), [mergeRequestWebUrl, viewId]);
  if (state.status === "off") return null;
  return { state, actions, backend, urlCtx, agent, toast };
}

function CommentsNotice({ state, actions }: { state: CommentsState; actions: CommentActions }) {
  if (state.status === "off") {
    return (
      <p className="rv-comments-notice">
        <Icon name="finding" />
        使用 GitLab 登录后，可以在这里查看和发表 MR 讨论。
      </p>
    );
  }
  if (state.error) {
    return (
      <p className="rv-comments-notice rv-danger" role="alert">
        <Icon name="warning" />
        GitLab 讨论加载失败：{state.error}
        <button className="rv-text-button" onClick={actions.reload} type="button">
          重试
        </button>
      </p>
    );
  }
  return null;
}

/** File view dock (§13.8): 已看 x/y and「开始评审」instead of the per-unit approve / adopt. */
function FilesDock({
  progress,
  truncated,
  start,
  reviewing,
  onStartReview,
  units,
  generatedHunks = 0,
}: {
  progress: Progress;
  truncated: string;
  start: { enabled: boolean; reason?: string };
  reviewing: boolean;
  onStartReview: () => void;
  /** §18.13.4 on the landing and group pages: units first, hunks after. */
  units?: Progress;
  generatedHunks?: number;
}) {
  const hunkNote = generatedHunks > 0 ? tip(`不含 ${generatedHunks} 个生成文件 hunk`) : {};
  return (
    <section aria-label="文件视图操作" className={start.enabled ? "rv-action-dock" : "rv-action-dock rv-has-reason"}>
      {units ? (
        <span className="rv-dock-coverage">
          <Icon name="check" />
          单元 已看完 {units.seen}/{units.total}
          <span className="rv-faint" {...hunkNote}>
            · hunk 已看 {progress.seen}/{progress.total}
          </span>
          {truncated}
        </span>
      ) : (
        <span className="rv-dock-coverage" {...hunkNote}>
          <Icon name="check" />
          已看 {progress.seen}/{progress.total}
          {truncated}
        </span>
      )}
      <button className="rv-btn rv-primary" disabled={!start.enabled || reviewing} onClick={onStartReview} title={start.reason} type="button">
        {reviewing ? "评审进行中" : "开始评审"} <Icon name="arrow" />
      </button>
      {start.enabled ? null : <p className="rv-dock-disabled-reason">{start.reason}</p>}
    </section>
  );
}

/**
 * Batch review under way:「待提交 N 条」and the one-shot publish. On a unit
 * page it replaces the unit dock, so it carries that dock's「下一个」(`next`)
 * along — otherwise starting a review takes the only on-screen way forward
 * away, which in fullscreen (no sidebar) leaves just `j` / `k` (§18.13.5).
 */
export function ReviewDock({
  count,
  publish,
  onOpen,
  next,
}: {
  count: number;
  publish: { enabled: boolean; reason?: string };
  onOpen: () => void;
  next?: ReactNode;
}) {
  return (
    <section aria-label="批量评审" className={publish.enabled ? "rv-action-dock rv-review-dock" : "rv-action-dock rv-review-dock rv-has-reason"}>
      <span className="rv-dock-coverage">
        <span className="rv-draft-label">评审中</span>
        待提交 {count} 条 ·
        <button className="rv-drafts-link" onClick={onOpen} type="button">
          查看
        </button>
      </span>
      <button className="rv-btn rv-primary" disabled={!publish.enabled} onClick={onOpen} title={publish.reason} type="button">
        提交评审 <Icon name="arrow" />
      </button>
      {next}
      {publish.enabled ? null : <p className="rv-dock-disabled-reason">{publish.reason}</p>}
    </section>
  );
}

/** §15.1.1: the landing page's「以 diff 浏览 / 以单元浏览」; the choice lives in the URL only. */
function LayoutSwitch({ current }: { current: "diff" | "units" }) {
  return (
    <nav aria-label="浏览方式" className="rv-segmented rv-layout-switch">
      <Link aria-current={current === "diff" ? "page" : undefined} replace to={layoutSearch("diff")}>
        以 diff 浏览
      </Link>
      <Link aria-current={current === "units" ? "page" : undefined} replace to={layoutSearch("units")}>
        以单元浏览
      </Link>
    </nav>
  );
}

const VIEWER_SAVE_DELAY_MS = 600;

/**
 * "已看", "已决定" and the fold overrides (§6.2, §15.1.7). Always kept in this
 * browser; signed in (`save`), also saved to the server a moment after the
 * last change — and at once when the page goes away — so other browsers
 * pick them up.
 */
type ViewerStateApi = ReturnType<typeof useViewerState>;

function useViewerState(viewId: string, seed: ReviewViewViewerState | undefined, save: ((state: ReviewViewViewerState, keepalive?: boolean) => Promise<void>) | null) {
  const [viewer, setViewer] = useState(() => readViewerState(window.localStorage, viewId, seed, Boolean(save)));
  useEffect(() => writeViewerState(window.localStorage, viewId, viewer), [viewId, viewer]);
  const pending = useRef<ReviewViewViewerState | null>(null);
  const loaded = useRef(viewer);
  useEffect(() => {
    if (!save || viewer === loaded.current) return;
    pending.current = viewer;
    const timer = window.setTimeout(() => {
      pending.current = null;
      void save(viewer).catch(() => undefined);
    }, VIEWER_SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [save, viewer]);
  useEffect(() => {
    if (!save) return;
    const flush = () => {
      if (pending.current) void save(pending.current, true).catch(() => undefined);
      pending.current = null;
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [save]);
  const viewed = useMemo(() => new Set(viewer.viewedHunkIds), [viewer]);
  const decided = useMemo(() => new Set(viewer.decidedUnitIds), [viewer]);
  const fold = viewer.fold ?? EMPTY_FOLD;
  const toggleViewed = useCallback(
    (hunkIds: string[], seen: boolean, fileIds: string[] = []) =>
      setViewer((current) => ({
        ...current,
        viewedHunkIds: applyViewed(current.viewedHunkIds, hunkIds, seen),
        fold: foldAfterViewed(current.fold ?? {}, hunkIds, fileIds, seen),
        // §19.3.4: (un)ticking a whole hunk settles it; lines seen of it in a comparison no longer count apart.
        ...(current.seenLines ? { seenLines: withoutHunks(current.seenLines, hunkIds) } : {}),
      })),
    [],
  );
  const markDecided = useCallback(
    (unitIds: string[]) => setViewer((current) => ({ ...current, decidedUnitIds: [...new Set([...current.decidedUnitIds, ...unitIds])] })),
    [],
  );
  const setFold = useCallback(
    (update: (current: ReviewViewFoldOverrides) => ReviewViewFoldOverrides) =>
      setViewer((current) => {
        const next = update(current.fold ?? {});
        return next === current.fold ? current : { ...current, fold: next };
      }),
    [],
  );
  // §19.3.4: 已看 across a comparison diff and the full one (`seenLines` holds full hunks seen in part).
  const setSeen = useCallback(
    (update: (current: ReviewViewViewerState) => Pick<ReviewViewViewerState, "viewedHunkIds" | "seenLines">) =>
      setViewer((current) => ({ ...current, ...update(current) })),
    [],
  );
  return { viewer, viewed, decided, fold, toggleViewed, markDecided, setFold, setSeen };
}

const EMPTY_FOLD: ReviewViewFoldOverrides = {};

/** The changed lines (add / del) of a full-diff hunk; 0 while its lines are not loaded (no「已看 n/m 行」then). */
function changedLineCountOf(diff: DiffSnapshot, hunkId: string): number {
  for (const file of diff.files) {
    const hunk = file.hunks.find((candidate) => candidate.hunkId === hunkId);
    if (hunk) return (hunk.lines ?? []).filter((line) => line.kind !== "context").length;
  }
  return 0;
}

type ReadyComparison = Extract<ReviewViewDiffResponse, { status: "READY" }>;
export type ComparisonLoad = { kind: "idle" } | { kind: "pending" } | { kind: "failed"; error: string } | { kind: "ready"; response: ReadyComparison };

/** §19.3.3 asks after a PENDING comparison at 1, 2, 4… seconds, giving up after a minute. */
const COMPARISON_POLL_LIMIT_MS = 60_000;

/**
 * §19.3.3 the comparison the URL asks for: READY from the server's row, or
 * PENDING while a light task computes it (asked again with backoff), or
 * FAILED with the reason and a retry. Idle without a comparison.
 */
function useComparisonLoad(backend: Pick<ReviewViewBackend, "comparison">, comparison: Comparison | null): { load: ComparisonLoad; retry: () => void } {
  const [load, setLoad] = useState<ComparisonLoad>(comparison ? { kind: "pending" } : { kind: "idle" });
  const [attempt, setAttempt] = useState(0);
  const fromSha = comparison?.fromSha;
  const toSha = comparison?.toSha;
  useEffect(() => {
    if (!fromSha || !toSha) {
      setLoad({ kind: "idle" });
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    const started = Date.now();
    setLoad({ kind: "pending" });
    const ask = async (wait: number, retry: boolean) => {
      try {
        const response = await backend.comparison(fromSha, toSha, retry);
        if (cancelled) return;
        if (response.status === "READY") setLoad({ kind: "ready", response });
        else if (response.status === "FAILED") setLoad({ kind: "failed", error: response.error });
        else if (Date.now() - started > COMPARISON_POLL_LIMIT_MS) setLoad({ kind: "failed", error: "计算超时，请稍后重试" });
        else timer = window.setTimeout(() => void ask(Math.min(wait * 2, 8_000), false), wait);
      } catch (error) {
        if (!cancelled) setLoad({ kind: "failed", error: errorMessage(error) });
      }
    };
    void ask(1_000, attempt > 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [backend, fromSha, toSha, attempt]);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  return { load, retry };
}

/** §13.9: the MR is mostly formatting or moves — said once, over the unit page and the file view alike. */
function TriviaBanner({ summary }: { summary: DiffTriviaSummary | undefined }) {
  if (!summary?.mostlyTrivia) return null;
  return (
    <section aria-label="格式与移动提示" className="rv-trivia-banner">
      <Icon name="move" />
      <div>
        <strong>此 MR 主要是格式调整或代码移动</strong>
        <span>{mostlyTriviaDetail(summary)}</span>
      </div>
    </section>
  );
}

/** Partial content (§17.1), SUPERSEDED / CLOSED banners, sticky at the top of the main area (§13.8). */
function ViewBanners({ data, filesOnly = null }: { data: ReviewViewResponse; filesOnly?: FilesOnlyState | null }) {
  const partial = partialBanner(data);
  const stale = staleBanner(data);
  const closed = closedBanner(data);
  if (!partial && !stale && !closed && !filesOnly) return null;
  const superseded = data.view.status === "SUPERSEDED";
  return (
    <div className="rv-banner-stack">
      {filesOnly ? (
        <section aria-live="polite" className="rv-state-banner rv-files-only-banner">
          <Icon name={filesOnly === "failed" ? "warning" : "layers"} />
          <span>{filesOnlyNotice(data, filesOnly)}</span>
          <Link className="rv-banner-action" to={FILES_ONLY_PROGRESS_SEARCH}>
            {filesOnly === "failed" ? "查看原因" : "查看整理进度"} <Icon name="arrow" />
          </Link>
        </section>
      ) : null}
      {partial ? (
        <section aria-live="polite" className="rv-state-banner rv-partial-banner">
          <Icon name="layers" />
          <strong>{partial.title}</strong>
          <span className="rv-muted">已整理好的组可以先看；其余组完成后自动出现，页面会自动刷新。</span>
          <div
            aria-label="整理进度"
            aria-valuemax={partial.total}
            aria-valuemin={0}
            aria-valuenow={partial.done}
            className="rv-generation-progress"
            role="progressbar"
          >
            <i style={{ width: `${partial.percent}%` }} />
          </div>
        </section>
      ) : null}
      {stale ? (
        <section className="rv-state-banner">
          <Icon name="branch" />
          <span>
            {stale.kind === "ready"
              ? "已有更新的视图"
              : stale.kind === "files"
              ? "有新提交：新版本的文件视图已可用，单元整理中"
              : stale.kind === "deferred"
              ? "有新提交 · 最新版本的视图尚未生成（打开时生成）"
              : "有新提交，正在生成新视图"}
            {superseded ? "；新建评论请到新视图，已有讨论仍可回复" : ""}
          </span>
          {stale.kind === "ready" ? (
            <a className="rv-banner-action" href={`/reviews/${encodeURIComponent(stale.id)}`}>
              查看更新的视图 <Icon name="arrow" />
            </a>
          ) : stale.kind === "files" ? (
            <a className="rv-banner-action" href={`/reviews/${encodeURIComponent(stale.id)}?view=files`}>
              查看新版本文件 <Icon name="arrow" />
            </a>
          ) : stale.kind === "deferred" ? (
            <a className="rv-banner-action" href={`/reviews/${encodeURIComponent(stale.id)}`}>
              生成并查看最新版本 <Icon name="arrow" />
            </a>
          ) : null}
        </section>
      ) : null}
      {closed ? (
        <section className="rv-state-banner">
          <Icon name="lock" />
          <span>
            MR 已于 {formatTime(closed.closedAt, true)} {closed.verb}，此视图只读
            {closed.expiresAt ? `，将于 ${formatTime(closed.expiresAt, false)} 删除` : ""}
          </span>
        </section>
      ) : null}
    </div>
  );
}

/** §7 bottom dock: the primary button follows the unit's verdict; enablement comes from `dockState`. */
/** §18.13.5「下一个」: the next unit, with the group it enters when it leaves this one; the overview after the last. */
export function NextUnitLink({ next, homeHref, depth }: { next: Step | null; homeHref: string; depth: string }) {
  if (!next) {
    return (
      <Link className="rv-btn rv-ghost rv-next-unit" to={homeHref}>
        回到总览 <Icon name="arrow" />
      </Link>
    );
  }
  return (
    <Link className="rv-btn rv-ghost rv-next-unit" to={unitSearch(next.unit.unitId, depth)} {...tip("下一个单元（j）；上一个（k）")}>
      {next.entersGroup ? <span className="rv-next-group">进入下一组「{next.entersGroup.title}」</span> : null}
      <span className="rv-next-title">
        下一个<span className="rv-next-name">：{next.unit.title}</span> <Icon name="arrow" />
      </span>
    </Link>
  );
}

/**
 * Pieces of the view limited to one group's units, for the group page's unit
 * map and graph: its own reading order, and the group as the only one.
 */
function groupContent(content: NormalizedReviewView, units: NormalizedUnit[]): NormalizedReviewView {
  const ids = new Set(units.map((unit) => unit.unitId));
  const own = units.filter((unit) => !unit.placeholder);
  return {
    ...content,
    units: own,
    groups: [],
    ...(content.readingOrder ? { readingOrder: content.readingOrder.filter((id) => ids.has(id)) } : {}),
  };
}

function ActionDock({
  unit,
  dock,
  onApprove,
  onOpenAdopt,
  next,
  homeHref,
  depth,
}: {
  unit: NormalizedUnit;
  dock: DockState;
  onApprove: () => void;
  onOpenAdopt: () => void;
  /** §18.13.5: the next unit in reading order, across groups; null on the last one. */
  next: Step | null;
  homeHref: string;
  depth: string;
}) {
  const primaryApprove = dock.primary === "approve";
  const describedBy = dock.blockedReason ? "rv-dock-reason" : undefined;
  return (
    <section aria-label="审查操作" className={REVIEW_VIEW_ACTIONS_UI && dock.blockedReason ? "rv-action-dock rv-has-reason" : "rv-action-dock"}>
      <span className="rv-dock-coverage">
        <Icon name={unit.tier === "static" ? "lock" : "layers"} />
        覆盖 {unit.hunkCount} 个 hunk
      </span>
      {REVIEW_VIEW_ACTIONS_UI ? (
        <>
          <button
            aria-describedby={describedBy}
            className={primaryApprove ? "rv-btn rv-primary" : "rv-btn rv-ghost"}
            disabled={!dock.approve.enabled}
            onClick={onApprove}
            title={dock.approve.reason}
            type="button"
          >
            <Icon name="check" />
            批准
          </button>
          <button
            aria-describedby={describedBy}
            className={primaryApprove ? "rv-btn rv-ghost" : "rv-btn rv-primary"}
            disabled={!dock.openAdopt.enabled}
            onClick={onOpenAdopt}
            title={dock.openAdopt.reason}
            type="button"
          >
            采纳建议 <Icon name="arrow" />
          </button>
        </>
      ) : null}
      <NextUnitLink depth={depth} homeHref={homeHref} next={next} />
      {REVIEW_VIEW_ACTIONS_UI && dock.blockedReason ? (
        <p className="rv-dock-disabled-reason" id="rv-dock-reason">
          {dock.blockedReason}
        </p>
      ) : null}
    </section>
  );
}
