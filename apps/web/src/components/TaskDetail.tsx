import { useContext, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { taskMessages, useTaskMessages, type TaskLocale } from "./task-i18n.ts";
import { TaskProfileFiltered } from "./ProfileFilteredList.tsx";
import { filteredFindingBlobUrl } from "./profile-filtered-shared.ts";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  CircleStop,
  RotateCw,
  TerminalSquare,
} from "lucide-react";
import { Tooltip } from "radix-ui";
import { AuditTimeline } from "./AuditTimeline.tsx";
import { BrowserArtifactsPanel } from "./BrowserArtifactsPanel.tsx";
import { RecordingContext } from "./RecordingReference.tsx";
import { EmptyPanel } from "./EmptyPanel.tsx";
import { SkillsPanel } from "./SkillsPanel.tsx";
import { LoadingPanel } from "./LoadingPanel.tsx";
import { LogPanel } from "./LogPanel.tsx";
import { PromptProvenancePanel, buildFunnelView } from "./PromptProvenancePanel.tsx";
import { ReviewViewAction } from "./ReviewViewLink.tsx";
import { credentialAttributionFact, modelFactFor, TaskSummary } from "./TaskSummary.tsx";
import { TaskProgress, type CancelPhase } from "./TaskProgress.tsx";
import { taskWaitReason } from "../task-status.ts";
import { TerminalTab } from "./TerminalTab.tsx";
import { StatusChip } from "./status.tsx";
import { canRerunTask, getTaskTargetLabel, getTaskTitle, isTerminalStatus, labelForAgent } from "./shared.ts";
import { archiveApproval, PREFERENCE_AGENTS, type ApprovalItem, type Task, type TaskDetail as TaskDetailData } from "../api.ts";
import { CodingAgentAddons } from "../coding-agent-addons.ts";
import type { TaskGroupChildRow } from "../task-groups.ts";
import { parseObservedModels, reviewViewOwnerTaskId } from "@ci-agent/shared";

type DetailTab = "overview" | "transcript" | "terminal" | "skills" | "provenance" | "recording";

const tabDomId = (tab: DetailTab) => `task-detail-tab-${tab}`;
const panelDomId = (tab: DetailTab) => `task-detail-panel-${tab}`;

function ReadOnlyIssuePlan({ plan, canArchive, en, refresh }: {
  plan: NonNullable<TaskDetailData["readOnlyPlan"]>;
  canArchive: boolean;
  en: boolean;
  refresh?: () => Promise<TaskDetailData | void>;
}) {
  const [state, setState] = useState<"ready" | "saving" | "archived" | "error">("ready");
  const archive = async () => {
    setState("saving");
    try {
      await archiveApproval(plan.id);
      setState("archived");
      void refresh?.().catch(() => undefined);
    } catch {
      setState("error");
    }
  };
  return <div className="detail-plan">
    <a href={plan.archiveUrl} target="_blank" rel="noreferrer">{en ? "View read-only plan" : "查看只读计划"}</a>
    {plan.archived || state === "archived" ? <span>{en ? "Archived" : "已归档"}</span>
      : canArchive && plan.canArchive && <button type="button" className="text-button" onClick={archive} disabled={state === "saving"}>
        {en ? "Archive" : "归档"}
      </button>}
    {state === "error" && !plan.archived && <span role="alert">{en ? "Could not archive. Try again." : "归档失败，请重试。"}</span>}
  </div>;
}

/**
 * Alert state must never be colour-only: the tab keeps a warning glyph for
 * sighted users and a spoken suffix for assistive technology. The normal state
 * stays free of any alert wording so the name does not cry wolf.
 */
export const ALERT_TAB_SUFFIX = taskMessages["zh-CN"].parseAlert;

export function tabAccessibleName(label: string, alert?: boolean, count?: number, locale: TaskLocale = "zh-CN"): string {
  // The explicit aria-label overrides the button's subtree, so everything a
  // sighted user can see on the tab — the visible count badge included — must
  // be repeated here or assistive technology loses it.
  const base = typeof count === "number" && count > 0 ? `${label} ${count}` : label;
  if (!alert) return base;
  return locale === "en" ? `${base} (${taskMessages.en.parseAlert})` : `${base}（${ALERT_TAB_SUFFIX}）`;
}

export function TaskDetail({
  recordingRequest,
  detail,
  logs,
  selectedRow,
  selectedTask,
  loading,
  rerunInProgress,
  onCancelTask,
  onObserve,
  cancelPhase,
  canWrite = true,
  stale,
  approval,
  onRerunTask,
  onSessionChange,
  currentUsername,
  sessionRef,
  onSelectTask,
  onReturnToQueue,
}: {
  recordingRequest?: { taskId: string };
  detail: TaskDetailData | null;
  logs: TaskDetailData["logs"];
  /** The queue row of the selection; a review row carries its folded review view. */
  selectedRow?: TaskGroupChildRow;
  selectedTask: Task | null;
  loading: boolean;
  rerunInProgress: boolean;
  onCancelTask: (task: Task) => void;
  onObserve?: () => void;
  cancelPhase?: CancelPhase;
  canWrite?: boolean;
  stale?: boolean;
  approval?: ApprovalItem;
  onRerunTask: (task: Task, agent?: Task["agent"], workspaceMode?: "inherit" | "fresh") => void;
  onSessionChange?: () => Promise<TaskDetailData | void>;
  currentUsername?: string;
  sessionRef?: string | null;
  onSelectTask?: (taskId: string) => void;
  onReturnToQueue?: () => void;
}) {
  const { locale, text } = useTaskMessages();
  const addons = useContext(CodingAgentAddons);
  const [activeTab, setActiveTab] = useState<DetailTab>("overview");
  // The terminal unmounts on tab navigation; keep the last live confirmation
  // here so an idle detail poll does not discard the current Session's hint.
  const [confirmedResizeIdentity, setConfirmedResizeIdentity] = useState<string>();
  const confirmedResize = useRef<string | undefined>(undefined);
  const session = detail?.task.id === selectedTask?.id ? detail?.session : undefined;
  useLayoutEffect(() => {
    confirmedResize.current = undefined;
    setConfirmedResizeIdentity(undefined);
  }, [selectedTask?.project.id, selectedTask?.id, session?.id, session?.status, currentUsername]);

  function rememberTerminalResize(identity: string) {
    if (confirmedResize.current === identity) return;
    confirmedResize.current = identity;
    setConfirmedResizeIdentity(identity);
    // Refresh durable capability once after the first matched ACK, even if
    // normal polling has stopped. A racing tab change can use the live hint.
    void onSessionChange?.().catch(() => undefined);
  }
  // Which agent the next 重跑 uses. Undefined means "same as the source task";
  // the select shows the source agent in that case so nothing looks changed.
  // Keyed by task id so a choice made on one task cannot follow the operator
  // to the next task they select.
  const [rerunChoice, setRerunChoice] = useState<{ taskId: string; agent: Task["agent"] } | null>(null);
  const [freshTask, setFreshTask] = useState<string>();
  const rerunAgent = rerunChoice && rerunChoice.taskId === selectedTask?.id ? rerunChoice.agent : undefined;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const panelRef = useRef<HTMLDivElement>(null);
  const taskId = selectedTask?.id;
  const [requested, setRequested] = useState<{ taskId: string; mediaUrl: string }>();
  useLayoutEffect(() => {
    if (activeTab !== "recording" || requested?.taskId !== taskId) setRequested(undefined);
  }, [activeTab, taskId, requested]);
  const panelScroll = useRef<{ taskId?: string; offsets: Partial<Record<DetailTab, number>> }>({ offsets: {} });
  useLayoutEffect(() => {
    if (panelScroll.current.taskId !== taskId) panelScroll.current = { taskId, offsets: {} };
    const panel = panelRef.current;
    if (panel) panel.scrollTop = panelScroll.current.offsets[activeTab] ?? 0;
  }, [activeTab, taskId]);

  const skills = detail?.skills ?? [];
  // The detail payload carries the freshest task row; the list selection can lag
  // behind it by one poll.
  const selectedDetail = detail?.task.id === taskId ? detail : null;
  const operations = selectedDetail?.browserArtifacts?.operations ?? [];
  const resources = selectedDetail?.browserArtifacts?.resources ?? [];
  const hasRecording = Boolean(selectedDetail?.browserArtifacts?.available && (operations.length || resources.length));
  const provenanceTask = selectedDetail?.task ?? selectedTask;
  const observedModels = useMemo(() => parseObservedModels(logs), [logs]);
  const funnel = provenanceTask?.reviewExtractionFunnel;
  // Only a review task's final answer is the structured payload the reporter
  // publishes. Every other task returns ordinary prose or API data, some of
  // which happens to be shaped like a review.
  const isReviewTask = provenanceTask?.command?.kind === "review";
  const hasProvenance = Boolean(
    provenanceTask?.promptComposition || funnel || provenanceTask?.feSkillsProbe,
  );
  // Share one signal with the panel instead of re-deriving it: the tab must
  // never disagree with the funnel it links to.
  const hasFunnelParseLoss = Boolean(
    funnel && buildFunnelView(funnel, provenanceTask?.reviewParseFailure).hasParseLoss,
  );

  const tabs = [
    { id: "overview", label: text.tabs.overview },
    { id: "transcript", label: text.tabs.transcript },
    { id: "terminal", label: text.tabs.terminal },
    { id: "skills", label: text.tabs.skills, count: skills.length },
    { id: "provenance", label: text.tabs.provenance, dot: hasProvenance, alert: hasFunnelParseLoss },
    { id: "recording", label: text.tabs.recording, dot: hasRecording },
  ] satisfies Array<{ id: DetailTab; label: string; count?: number; dot?: boolean; alert?: boolean }>;

  const consumedRecording = useRef<typeof recordingRequest>(undefined);
  const recordingIndex = tabs.findIndex(tab => tab.id === "recording");
  useLayoutEffect(() => {
    if (!recordingRequest || recordingRequest === consumedRecording.current || recordingRequest.taskId !== taskId) return;
    consumedRecording.current = recordingRequest;
    setActiveTab("recording");
    setRequested(undefined);
    tabRefs.current[recordingIndex]?.focus();
  }, [recordingRequest, taskId, recordingIndex]);

  const backToQueue = onReturnToQueue && (
    <button aria-label={text.back} className="task-mobile-return" type="button" onClick={onReturnToQueue}>
      <ChevronLeft aria-hidden="true" size={14} />{text.queue}
    </button>
  );

  if (!selectedTask) {
    return (
      <aside className="detail-panel" lang={locale}>
        <div className="panel-head compact">
          {backToQueue}
          <div>
            <h2>{text.details}</h2>
            <p>{text.noSelection}</p>
          </div>
        </div>
        <EmptyPanel label={text.selectTask} />
      </aside>
    );
  }

  const autoFollow = !isTerminalStatus(selectedTask.status);
  const autoFollowKey = `${selectedTask.id}-${selectedTask.status}`;
  const taskTitle = getTaskTitle(selectedTask) ?? selectedTask.project.pathWithNamespace;
  const run = provenanceTask ?? selectedTask;
  const readOnlyPlanning = run.command?.kind === "issue-plan";
  const approvedPlan = run.approvedIssuePlan ?? run.approvedMrPlan;
  const canCancel = canWrite && !stale && !isTerminalStatus(run.status) && cancelPhase !== "denied"
    && (!taskWaitReason(run) || selectedDetail?.queueWait?.canCancel === true);
  const published = run.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && run.payload !== null &&
    typeof run.payload === "object" && ("fixPreviewRetry" in run.payload || "fixPreview" in run.payload);
  const implementation = !published && run.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
  const mode = freshTask === run.id ? "fresh" : "inherit";
  const en = locale === "en";
  const recovery = run.mrRecovery;
  const rerunLabel = published ? (rerunInProgress ? text.verifyingPreview : text.retryPreview)
    : (rerunInProgress ? text.starting : text.rerun);
  // Automatic reviews can omit the slash command. View-generation and
  // comparison tasks have their own summaries, even under the same MR.
  const reviewOverview = isTerminalStatus(run.status) && (
    run.trigger === "MR_ASSIGNED_REVIEW" || run.trigger === "MR_UPDATED_REVIEW" || run.trigger === "SLASH_REVIEW"
  );
  // The server resolves the new route and rechecks credentials on every rerun.
  // An old or withdrawn addon must never make the browser select the first CLI.
  const chosen = rerunAgent ?? run.agent;
  const choices = addons.filter(({ id, capabilities }) => {
    if (!reviewOverview || !capabilities) return id === run.agent;
    return capabilities.docker.includes("review") || capabilities.substrate.includes("review");
  });
  const unavailable = !PREFERENCE_AGENTS.includes(chosen) && !choices.some(entry => entry.id === chosen);
  const reviewView = selectedRow?.task.id === selectedTask.id || selectedRow?.task.id === reviewViewOwnerTaskId(selectedTask)
    ? selectedRow?.reviewView
    : undefined;
  const reviewChild = selectedRow?.viewTasks?.find((child) => child.task.id === selectedTask.id);
  const projectPath = selectedTask.project.pathWithNamespace;
  const projectLink = (
    <a className="detail-project" href={`/profile/${selectedTask.project.id}`} title={projectPath}>
      {projectPath.split("/").at(-1)}
    </a>
  );
  const targetType = selectedTask.mergeRequest ? "MR" : selectedTask.issue ? "Issue" : undefined;
  const agent = labelForAgent(run.agent);
  const model = modelFactFor(run, observedModels, locale)?.value ?? text.missing;
  const credential = credentialAttributionFact(run.authSource, locale)?.value ?? text.missing;

  const focusTab = (index: number) => {
    const target = tabs[(index + tabs.length) % tabs.length];
    setActiveTab(target.id);
    tabRefs.current[(index + tabs.length) % tabs.length]?.focus();
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        event.preventDefault();
        focusTab(index + 1);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        event.preventDefault();
        focusTab(index - 1);
        break;
      case "Home":
        event.preventDefault();
        focusTab(0);
        break;
      case "End":
        event.preventDefault();
        focusTab(tabs.length - 1);
        break;
      default:
        break;
    }
  };

  return (
    <aside className="detail-panel" lang={locale}>
      <div className="panel-head compact detail-head">
        <div className="detail-toolbar">
          {backToQueue}
          <div className="detail-crumb">
            {projectLink}
            {targetType && <>
              <ChevronRight aria-hidden="true" size={13} />
              <span className="task-target">{targetType} {getTaskTargetLabel(selectedTask)}</span>
            </>}
          </div>
          <div className="detail-actions">
            <ReviewViewAction task={run} view={reviewView} child={reviewChild} />
            {canWrite && !stale && canRerunTask(run) && (!readOnlyPlanning || (selectedDetail && !selectedDetail.readOnlyPlan)) &&
              (!published || run.status === "FAILED") && (!implementation || run.status === "FAILED" || run.status === "CANCELLED") ? (
              <>
                {!published && !readOnlyPlanning && <select
                  aria-label={text.runner}
                  className="agent-select rerun-agent-select"
                  disabled={rerunInProgress}
                  title={unavailable ? text.runnerUnavailable : text.runnerHint}
                  value={chosen}
                  onChange={(event) => setRerunChoice({ taskId: selectedTask.id, agent: event.currentTarget.value as Task["agent"] })}
                >
                  {unavailable && <option value={chosen} disabled>{chosen} · {text.runnerUnavailable}</option>}
                  {PREFERENCE_AGENTS.map(name => <option key={name} value={name}>{labelForAgent(name)}</option>)}
                  {choices.map(({ id, displayName }) => <option key={id} value={id}>{displayName} · {id}</option>)}
                </select>}
                {implementation && <select
                  aria-label={en ? "Rerun mode" : "重跑方式"}
                  className="agent-select mr-workspace-mode"
                  disabled={rerunInProgress}
                  value={mode}
                  onChange={event => setFreshTask(event.currentTarget.value === "fresh" ? run.id : undefined)}
                >
                  <option value="inherit">{en ? "Resume work" : "继承现场"}</option>
                  <option value="fresh">{en ? "Start over" : "从头重跑"}</option>
                </select>}
                <button
                  aria-label={rerunLabel}
                  className="text-button"
                  disabled={rerunInProgress || (!published && unavailable)}
                  onClick={() => onRerunTask(run, !published && chosen !== run.agent ? chosen : undefined, implementation ? mode : undefined)}
                  type="button"
                >
                  <RotateCw size={15} />
                  <span>{rerunLabel}</span>
                </button>
              </>
            ) : canCancel ? (
              <button
                aria-label={text.cancel}
                className="danger-button"
                title={taskWaitReason(run) ? (locale === "en"
                  ? "Once cancelled, this task will not rejoin the queue. To run later, submit a new task."
                  : "确认取消后本任务不会重新入队。改期需另行发起新任务。") : locale === "en"
                  ? "Stop this task and revoke its temporary tokens. The account credential stays available."
                  : "停止本任务并撤销其临时令牌，保留账号凭证和绑定。"}
                disabled={cancelPhase === "sending" || cancelPhase === "accepted" || cancelPhase === "unknown"}
                onClick={() => onCancelTask(run)}
                type="button"
              >
                <CircleStop size={15} />
                <span>{text.cancel}</span>
              </button>
            ) : null}
          </div>
        </div>
        <div className="detail-title">
          <Tooltip.Provider delayDuration={250}>
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <h2 tabIndex={0}>{taskTitle}</h2>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content
                  align="start"
                  className="task-title-popover"
                  collisionPadding={12}
                  side="bottom"
                  sideOffset={8}
                >
                  {taskTitle}
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          </Tooltip.Provider>
          <StatusChip task={run} locale={locale} projectSlot={selectedDetail?.projectSlot} />
        </div>
        <dl aria-label={text.summary} className="detail-run-facts">
          <div><dt>Agent</dt><dd>{agent}{run.runnerExecution?.backend && ` · ${run.runnerExecution.backend.toUpperCase()}`}</dd></div>
          <div><dt>{text.model}</dt><dd title={model}>{model}</dd></div>
          <div><dt>{text.credential}</dt><dd title={credential}>{credential}</dd></div>
          {run.triggerActor && <div className="detail-actor"><dt>{text.actor}</dt><dd title={run.triggerActor.username}>{run.triggerActor.username}</dd></div>}
        </dl>
        {selectedDetail?.readOnlyPlan && <ReadOnlyIssuePlan key={selectedDetail.readOnlyPlan.id}
          plan={selectedDetail.readOnlyPlan} canArchive={Boolean(canWrite && !stale)} en={en} refresh={onSessionChange} />}
        {approvedPlan && <div className="detail-plan">
          <a href={approvedPlan.archivePath} target="_blank" rel="noreferrer" title={approvedPlan.planHash}>
            {en ? "Approved plan" : "已批准计划"} · {approvedPlan.planHash.slice(0, 8)}
          </a>
          {run.approvalActor && <span>{en ? "Approved by" : "批准人"} @{run.approvalActor.username}</span>}
          {recovery && <span>
            {recovery.automatic && (en ? "Auto-retry 1/1 · " : "自动重跑 1/1 · ")}
            {recovery.mode === "inherit" ? (en ? "Resumed work" : "已继承现场")
              : recovery.missing ? (en ? "Workspace unavailable, started over" : "原工作区已丢失，从头重跑")
              : (en ? "Started over" : "从头重跑")}
          </span>}
        </div>}
        <div className="detail-compact-project">{projectLink}</div>
      </div>

      <div className="detail-tabs" role="tablist" aria-label={text.tabList}>
        {tabs.map((tab, index) => {
          const selected = activeTab === tab.id;
          return (
            <button
              aria-controls={panelDomId(tab.id)}
              aria-label={tabAccessibleName(tab.label, tab.alert, tab.count, locale)}
              aria-selected={selected}
              className={selected ? "detail-tab active" : "detail-tab"}
              id={tabDomId(tab.id)}
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              role="tab"
              tabIndex={selected ? 0 : -1}
              type="button"
            >
              {tab.id === "terminal" && <TerminalSquare aria-hidden="true" size={14} />}
              <span>{tab.label}</span>
              {typeof tab.count === "number" && tab.count > 0 ? <em className="tab-count">{tab.count}</em> : null}
              {tab.alert ? (
                <AlertTriangle aria-hidden="true" className="tab-alert-icon" size={13} />
              ) : tab.dot ? (
                <em className="tab-dot" aria-hidden="true" />
              ) : null}
            </button>
          );
        })}
      </div>

      <div
        aria-labelledby={tabDomId(activeTab)}
        className="detail-body"
        id={panelDomId(activeTab)}
        onScroll={event => { panelScroll.current.offsets[activeTab] = event.currentTarget.scrollTop; }}
        ref={panelRef}
        role="tabpanel"
        tabIndex={0}
      >
        {(activeTab === "overview" || stale || cancelPhase) && (
          <TaskProgress task={run} detail={selectedDetail} stale={stale} approval={approval} canCancel={canCancel}
            cancelPhase={cancelPhase} onObserve={onObserve}
            onTerminal={selectedDetail?.sessionTerminalOpen && onSessionChange && (!session?.gitlabUsername || session.gitlabUsername === currentUsername)
              ? () => focusTab(tabs.findIndex(tab => tab.id === "terminal")) : undefined} />
        )}
        {loading ? (
          <LoadingPanel label={text.loading} />
        ) : (
          <RecordingContext.Provider value={{
            taskId: run.id,
            hasRecording,
            operations: hasRecording ? operations : [],
            open: (mediaUrl) => {
              setRequested(mediaUrl ? { taskId: run.id, mediaUrl } : undefined);
              focusTab(tabs.findIndex(tab => tab.id === "recording"));
            },
          }}>
            {activeTab === "overview" ? (
              <>
                {sessionRef && selectedDetail && !stale && (
                  <div className="pref-row" data-testid="usage-session" role="status">
                    {session?.sessionRef === sessionRef && (!session.gitlabUsername || session.gitlabUsername === currentUsername)
                      ? <><strong>{text.myTerminal}</strong><span>{session.status === "OPEN" ? text.sessionOpen : text.sessionClosed}</span></>
                      : text.sessionReplaced}
                  </div>
                )}
                {selectedDetail?.substrateVisualVerification && <div className="pref-row" data-testid="visual-result">
                  <strong>{text.visual}</strong><span>{visualReviewStatus(selectedDetail, locale)}</span>
                </div>}
                <TaskSummary
                  auditEvents={selectedDetail?.auditEvents}
                  isReviewTask={isReviewTask}
                  reviewOverview={reviewOverview}
                  logs={logs}
                  observedModels={observedModels}
                  onOpenTrace={() => focusTab(tabs.findIndex(tab => tab.id === "transcript"))}
                  reviewView={reviewView}
                  onOpenTask={onSelectTask ? (taskId, tab) => {
                    onSelectTask(taskId);
                    if (tab) setActiveTab(tab);
                  } : undefined}
                  sessionUsername={detail?.session?.gitlabUsername}
                  task={run}
                  tokenUsage={selectedDetail?.tokenUsage}
                  usageTaskRef={selectedDetail?.usageTaskRef}
                  viewTasks={selectedRow?.task.id === selectedTask.id ? selectedRow.viewTasks : undefined}
                />
                {/* §2.2.10: readable and restorable here too, for a review without a review view. */}
                <TaskProfileFiltered
                  blobUrl={(finding) => filteredFindingBlobUrl(finding, selectedTask.mergeRequest?.webUrl, selectedTask.headSha)}
                  filtered={detail?.task.id === selectedTask.id ? detail.profileFiltered : undefined}
                  key={selectedTask.id}
                />
                {!reviewOverview ? <AuditTimeline locale={locale} events={selectedDetail?.auditEvents ?? []} /> : null}
              </>
            ) : null}

            {activeTab === "transcript" ? (
              <LogPanel
                autoFollow={autoFollow}
                autoFollowKey={autoFollowKey}
                embedded
                isReviewTask={isReviewTask}
                logs={logs}
                subagentThreads={detail?.subagentThreads}
                task={detail?.task ?? selectedTask}
                tokenUsage={detail?.tokenUsage}
                tokenUsageBaseline={detail?.tokenUsageBaseline}
              />
            ) : null}

            {activeTab === "terminal" && !stale ? (
              <TerminalTab detail={detail} selectedTask={selectedTask} onSessionChange={onSessionChange}
                currentUsername={currentUsername} confirmedResizeIdentity={confirmedResizeIdentity}
                onResizeConfirmed={rememberTerminalResize} />
            ) : null}

            {activeTab === "skills" ? (
              <SkillsPanel skills={skills} taskId={detail?.task.id ?? selectedTask?.id} />
            ) : null}

            {activeTab === "provenance" ? (
              <PromptProvenancePanel availableOrdinals={selectedDetail?.promptBlocksAvailable} key={run.id} task={run} />
            ) : null}

            {activeTab === "recording" ? (
              hasRecording || selectedDetail?.browserPreviewStatus ? (
                <div className="recording-body">
                  <BrowserArtifactsPanel
                    key={taskId}
                    initialMediaUrl={requested?.taskId === taskId ? requested?.mediaUrl : undefined}
                    browserArtifacts={selectedDetail?.browserArtifacts}
                    browserPreviewUrl={selectedDetail?.browserPreviewUrl}
                    browserPreviewStatus={selectedDetail?.browserPreviewStatus}
                    showHeader={false}
                  />
                </div>
              ) : (
                <EmptyPanel label={text.noRecording} hint={selectedDetail ? text.expired : undefined} />
              )
            ) : null}
          </RecordingContext.Provider>
        )}
      </div>
    </aside>
  );
}

export function visualReviewStatus(detail: TaskDetailData, locale: TaskLocale = "zh-CN"): string {
  const text = taskMessages[locale];
  const mode = detail.substrateVisualVerification;
  if (mode === "off") return text.off;
  if (mode === "unmatched") return text.unmatched;
  if (mode === "settings-error") return text.settingsError;
  if (!mode) return "";
  const trigger = detail.substrateVisualVerificationTrigger;
  const reason = trigger ? text.matched + text.triggers[trigger] + " · " : "";
  if (mode === "unavailable") return reason + text.unavailable;
  const operations = detail.browserArtifacts?.operations ?? [];
  if (operations.length) {
    const failed = operations.filter(op => op.status === "failed").length;
    const ok = operations.filter(op => op.status === "ok").length;
    const unknown = operations.length - failed - ok;
    const counts = [failed && text.failed(failed), ok && text.passed(ok), unknown && text.unknown(unknown)];
    const recording = detail.browserArtifacts?.available ? text.seeRecording : "";
    return reason + text.operations + " · " + counts.filter(Boolean).join(text.separator) + recording;
  }
  return reason + (isTerminalStatus(detail.task.status) ? text.noOperations : text.waiting);
}
