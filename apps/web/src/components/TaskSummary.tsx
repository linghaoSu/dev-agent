import { latestTranscriptItem, parseAgentTranscript, parseObservedModels, parseReviewMessage, preferenceOriginSuffix, reviewScreenshots, reviewViewOwnerTaskId, transcriptItemGist } from "@ci-agent/shared";
import { taskMessages, useTaskMessages, type TaskLocale } from "./task-i18n.ts";
import type { TaskGroupRowReviewView, TaskPreferenceField } from "@ci-agent/shared";
import type { ReviewPayloadComment } from "@ci-agent/shared";

import { credentialSourceLabel, operationalStatusLabel, reportNoticeTone, reportTimeLabel, taskWaitReason, workerPhaseLabel } from "../task-status.ts";
import { RecordingText } from "./RecordingReference.tsx";
import { TaskFact } from "./BrowserArtifactsPanel.tsx";
import { FixPreviewSummary, previewOf } from "./FixPreviewSummary.tsx";
import { reportMatchesTask } from "./TaskProgress.tsx";
import { Link, useInRouterContext, useLocation } from "react-router-dom";
import { AuditTimeline } from "./AuditTimeline.tsx";
import { InlineNotice } from "./ui/inline-notice.tsx";
import { TokenUsagePanel } from "./TokenUsagePanel.tsx";
import { formatReportStatus, formatTime, trimLine } from "./shared.ts";
import { ReviewComment, reviewPayloadOf, transcriptTitle, transcriptTone } from "./transcript.tsx";
import { ChevronDown, CornerLeftUp, ExternalLink, FolderGit2, GitBranch, Layers, ListChecks, ScrollText, SlidersHorizontal } from "lucide-react";
import type { AgentLog, Task, TaskAuthSource, TaskDetail } from "../api.ts";
import { reviewViewChildStatusText, type ReviewViewChildTask } from "../task-groups.ts";

const WORKER_PHASE_ORDER = ["PREPARING", "EXECUTING", "REPORTING"] as const;

const DEGRADED_REASON_TEXT: Record<NonNullable<TaskAuthSource["degradedReason"]>, string> = {
  copilot_not_connected: "未连接",
  proxy_token_unavailable: "代理令牌不可用",
  copilot_token_invalid: "GitHub 令牌失效",
  copilot_unreachable: "GitHub 暂时不可达",
};

const NATIVE_METHOD_TEXT: Record<NonNullable<TaskAuthSource["nativeMethod"]>, string> = {
  apiKey: "API Key",
  oauth: "OAuth 登录凭证",
  unknown: "自定义凭证",
};

const DEGRADED_REASON_EN: typeof DEGRADED_REASON_TEXT = {
  copilot_not_connected: "Not connected",
  proxy_token_unavailable: "Proxy token unavailable",
  copilot_token_invalid: "Invalid GitHub token",
  copilot_unreachable: "GitHub temporarily unreachable",
};

const NATIVE_METHOD_EN: typeof NATIVE_METHOD_TEXT = {
  apiKey: "API Key", oauth: "OAuth login", unknown: "Custom credential",
};

/**
 * D4 summary line. Degradation is spelled out rather than showing only the
 * effective provider: "GitHub Copilot" and "Copilot 请求被拒后跑在原生凭证上"
 * are different facts and the second one is the one worth surfacing.
 */
export function authSourceLabel(authSource: TaskAuthSource, locale: TaskLocale = "zh-CN"): string {
  const english = locale === "en";
  const methods = english ? NATIVE_METHOD_EN : NATIVE_METHOD_TEXT;
  const reasons = english ? DEGRADED_REASON_EN : DEGRADED_REASON_TEXT;
  const native = english ? "Native credential" : "原生凭证";
  const gateway = (agent: string, provider: string) => english
    ? `${agent} API Key (${provider} gateway)` : `${agent} API Key（${provider} 网关）`;
  const detail = authSource.actual === "copilot" || authSource.actual === "custom"
    ? authSource.gateway === "agy-native-oauth" && authSource.model === "agy-default" ? undefined : authSource.model
    : authSource.nativeMethod ? methods[authSource.nativeMethod] : undefined;
  const head = authSource.gateway === "codex-apikey" ? gateway("Codex", "OpenAI")
    : authSource.gateway === "claude-apikey" ? gateway("Claude", "Anthropic")
    : authSource.gateway === "gemini-apikey" ? gateway("Gemini", "Google")
    : authSource.gateway === "agy-native-oauth" ? (english ? "Antigravity · Google sign-in" : "Antigravity · Google 账号登录")
    : authSource.degradedReason
    ? `GitHub Copilot → ${native}`
    : authSource.actual === "copilot" ? "GitHub Copilot"
      : authSource.actual === "custom" ? (english ? "Custom provider" : "自定义 Provider") : native;
  const suffix = authSource.degradedReason
    ? `${english ? "Fallback · " : "降级："}${reasons[authSource.degradedReason]}`
    : detail;
  if (!suffix) return head;
  return english ? `${head} (${suffix})` : `${head}（${suffix}）`;
}

/**
 * "凭证" fact: which credential this run was attributed to, as snapshotted at
 * launch — never re-read from the credential, so a later rename keeps showing
 * the name that was actually used.
 *
 * Deliberately its own fact rather than an extension of `authSourceLabel`: a
 * task stamped before #82 carries no attribution, and the 认证来源 line for it
 * must stay byte-identical to today's. Label and layer must BOTH be present —
 * half an attribution has nothing to show. `ownerUsername` and `credentialId`
 * are not shown: the first would @-mention and broadcast who bound the
 * credential, the second means nothing to an operator.
 */
export function credentialAttributionFact(
  authSource: TaskAuthSource | undefined,
  locale: TaskLocale = "zh-CN",
): { label: string; value: string } | null {
  const label = authSource?.label;
  const source = authSource?.source;
  if (!label || !source) {
    return null;
  }
  return {
    label: taskMessages[locale].credential,
    value: locale === "en" ? `${label} (${source})` : `${label}（来自 ${credentialSourceLabel(source)}）`,
  };
}

/**
 * Moved into `@ci-agent/shared` so the GitLab status note and this detail view
 * cannot drift apart. Re-exported here for its existing importers.
 */
export { preferenceOriginSuffix } from "@ci-agent/shared";

function preferenceSuffix(field: TaskPreferenceField | undefined, locale: TaskLocale): string {
  if (locale !== "en") return preferenceOriginSuffix(field);
  if (!field || field.source === "explicit" || field.source === "deployment") return "";
  const source = field.source === "user" ? "personal" : field.source;
  return field.source === "group" && field.ref ? ` (group ${field.ref})` : ` (${source})`;
}

/**
 * "Agent" fact. Always present — it moved here out of the branch strip so the
 * three "how this run was configured" rows read as one group, and a task with
 * no preference record must not lose the agent along the way.
 */
export function agentFact(task: Pick<Task, "agent">): { label: string; value: string } {
  return { label: "Agent", value: task.agent };
}

/**
 * "推理强度" fact. Never rendered for opencode: the runner strips `--variant`
 * from interactive attaches, and a reasoning level that only half applies is
 * worse than none — a qualifier on the row would describe `commands.ts`'s
 * static behaviour rather than anything that happened to this task.
 */
export function effortFact(task: Pick<Task, "authSource" | "agent">, locale: TaskLocale = "zh-CN"): { label: string; value: string } | null {
  const effort = task.authSource?.preference?.effort;
  if (!effort || task.agent === "opencode") {
    return null;
  }
  return { label: taskMessages[locale].runtime.effort, value: `${effort.value}${preferenceSuffix(effort, locale)}` };
}

/**
 * The row that explains an absence: this deployment resolves no layered
 * preference at all, so a model an operator saved on the project or group was
 * stored and displayed but never injected. Only when the launch record itself
 * claims no layer — a run that DID resolve from one needs no explanation.
 */
export function preferenceDisabledFact(
  task: Pick<Task, "authSource">,
  locale: TaskLocale = "zh-CN",
): { label: string; value: string } | null {
  const authSource = task.authSource;
  if (!authSource?.preferenceDisabled || authSource.preference) {
    return null;
  }
  if (locale === "en") return { label: "Preferences", value: "Layered preferences are disabled. Project and group preferences do not apply." };
  return { label: "运行偏好", value: "当前部署未启用分层偏好，项目/群组配置暂不生效" };
}

/**
 * "模型" fact: what the console REQUESTED (stamped at launch) next to what the
 * runner's own output says was SERVED. Copilot echoes `claude-fable-5-1` for a
 * `claude-fable-5.1` request, so spelling differences are normalised before
 * deciding whether to flag a mismatch; a real substitution still shows both.
 * opencode's JSON stream carries no model field, so only the request is shown
 * there, marked as such rather than implying the log confirmed it.
 */
export function modelFactFor(
  task: Pick<Task, "authSource" | "agent">,
  observed: string[],
  locale: TaskLocale = "zh-CN",
): { label: string; value: string } | null {
  const requested = task.authSource?.model;
  const origin = preferenceSuffix(task.authSource?.preference?.model, locale);
  const label = taskMessages[locale].model;
  if (!requested && observed.length === 0) {
    return null;
  }
  if (observed.length === 0) {
    const hint = locale === "en" ? " (requested at launch, actual model unavailable in logs)" : "（启动时指定，日志未上报实际模型）";
    return { label, value: `${requested}${origin}${hint}` };
  }
  if (!requested) {
    return { label, value: observed.join(" / ") };
  }
  // Claude's `init.model` echoes the request, so it lands in `observed` too;
  // only the ids that are NOT the request belong in the "实际" column.
  const differing = observed.filter((model) => !sameModel(requested, model));
  return {
    label,
    value: differing.length === 0 ? `${requested}${origin}` : locale === "en"
      ? `Requested ${requested}${origin} → Actual ${differing.join(" / ")}`
      : `请求 ${requested}${origin} → 实际 ${differing.join(" / ")}`,
  };
}

/**
 * Same model, different spelling: Copilot echoes `claude-fable-5-1` for
 * `claude-fable-5.1`; the native Anthropic route resolves `claude-opus-4-6`
 * to its dated snapshot `claude-opus-4-6-20260205`; and Claude Code accepts
 * the bare family alias `opus` / `sonnet` / `haiku` / `fable`, echoing the
 * full id. All three collapse here; a different family or tier still differs.
 */
function sameModel(requested: string, observed: string): boolean {
  const want = normaliseModelId(requested);
  const got = normaliseModelId(observed);
  if (want === got) {
    return true;
  }
  return CLAUDE_FAMILY_ALIASES.has(want) && got.startsWith(`claude${want}`);
}

const CLAUDE_FAMILY_ALIASES = new Set(["opus", "sonnet", "haiku", "fable"]);

function normaliseModelId(id: string): string {
  return id.toLowerCase().replace(/-?\d{8}$/, "").replace(/[.\-_]/g, "");
}

/**
 * Phases before the current one are "done", the current one is "now". The
 * server only reports where the worker is, so anything after stays neutral.
 */
function StageTrack({ phase }: { phase: NonNullable<Task["workerPhase"]> }) {
  const { locale, text } = useTaskMessages();
  const currentIndex = WORKER_PHASE_ORDER.indexOf(phase as (typeof WORKER_PHASE_ORDER)[number]);
  return (
    <ol className="stage-track" aria-label={text.runtime.stages}>
      {WORKER_PHASE_ORDER.map((item, index) => {
        const state = currentIndex < 0 ? "" : index < currentIndex ? "done" : index === currentIndex ? "now" : "";
        return (
          <li className={state ? `stage ${state}` : "stage"} key={item} aria-current={index === currentIndex ? "step" : undefined}>
            {workerPhaseLabel(item, locale)}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Findings from the agent's LATEST review payload. A review's final answer ends
 * with one JSON object, sometimes after a prose preface, so this is usually
 * empty until the run ends — but an agent that reports in rounds, or a resumed
 * run whose earlier payload is still in the log, shows up here without a trip
 * to the transcript. The latest payload wins even when its `comments` is empty:
 * that is the agent withdrawing earlier findings, and the reporter publishes
 * exactly that.
 */
export function extractedReviewComments(logs: AgentLog[], isReviewTask: boolean): ReviewPayloadComment[] {
  return lastReviewPayload(logs, isReviewTask)?.comments ?? [];
}

function lastReviewPayload(logs: AgentLog[], isReviewTask: boolean) {
  const items = parseAgentTranscript(logs);
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== "assistant") continue;
    const payload = isReviewTask ? parseReviewMessage(item.message)?.payload : reviewPayloadOf(item.message);
    if (payload) {
      return payload;
    }
  }
}

function ProjectSettingsLink({ to }: { to: string }) {
  const { text } = useTaskMessages();
  const { pathname, search, hash } = useLocation();
  return <Link state={{ settingsReturn: { pathname, search, hash } }} to={to}>
    <SlidersHorizontal size={13} />{text.runtime.settings}
  </Link>;
}

export function TaskSummary({
  auditEvents = [],
  isReviewTask = false,
  reviewOverview = false,
  logs,
  observedModels,
  reviewView,
  sessionUsername,
  task,
  tokenUsage,
  usageTaskRef,
  viewTasks,
  onOpenTask,
  onOpenTrace,
}: {
  auditEvents?: TaskDetail["auditEvents"];
  isReviewTask?: boolean;
  reviewOverview?: boolean;
  logs: AgentLog[];
  observedModels?: string[];
  /** The view of this review (or, on a view task, of the review it belongs to), from the queue row. */
  reviewView?: TaskGroupRowReviewView;
  sessionUsername?: string;
  task: Task;
  tokenUsage?: TaskDetail["tokenUsage"];
  usageTaskRef?: TaskDetail["usageTaskRef"];
  /** On a review: the view / comparison tasks it produced, from the queue row. */
  viewTasks?: ReviewViewChildTask[];
  /** Switches the detail to a related task: the view task's run, or a view task's review. */
  onOpenTask?: (taskId: string, tab?: "transcript") => void;
  onOpenTrace?: () => void;
}) {
  const { locale, text } = useTaskMessages();
  const { runtime, review } = text;
  const inRouter = useInRouterContext();
  const lastLog = logs.at(-1);
  const reviewPayload = lastReviewPayload(logs, isReviewTask || reviewOverview);
  const extractedComments = reviewPayload?.comments ?? [];
  // Raw stdout is mostly Codex JSON frames, which are unreadable here. Run it
  // through the same parser the transcript tab uses and show the last item's
  // semantic title instead; fall back to the raw line when nothing parses.
  // Latest by TIMESTAMP, not array position: lifecycle merging folds a
  // command's completion back to where the command started, so the last
  // element can be an older stderr warning that has since been resolved.
  const lastItem = latestTranscriptItem(parseAgentTranscript(logs, { terminalOutput: true }));
  // Resolve split recording references before truncating the first line.
  const gist = lastItem && transcriptItemGist(lastItem.kind === "assistant" ? {
    ...lastItem,
    message: reviewScreenshots(
      (reviewPayload && parseReviewMessage(lastItem.message)?.payload.changeSummary) ?? lastItem.message,
      { savedOnly: !reviewPayload },
    ).text,
  } : lastItem);
  const reportNoticeToneValue = reportNoticeTone(task.reportStatus);
  const modelFact = modelFactFor(task, observedModels ?? parseObservedModels(logs), locale);
  const targetUrl = task.mergeRequest?.webUrl ?? task.issue?.webUrl;
  const reviewOwnerId = reviewViewOwnerTaskId(task);
  const waiting = taskWaitReason(task);
  const facts = [
    task.headSha ? { label: "Head", value: task.headSha.slice(0, 12) } : null,
    typeof task.generation === "number" ? { label: runtime.generation, value: String(task.generation) } : null,
    task.lastReviewedSha ? { label: runtime.reviewed, value: task.lastReviewedSha.slice(0, 12) } : null,
    task.trigger === "MR_REVIEW_VIEW" ? { label: runtime.type, value: review.view } : null,
    task.trigger === "MR_REVIEW_VIEW_COMPARE" ? { label: runtime.type, value: review.compare } : null,
    waiting ? { label: runtime.stage, value: operationalStatusLabel(task, locale) }
      : task.workerPhase ? { label: runtime.stage, value: workerPhaseLabel(task.workerPhase, locale) } : null,
    // opencode's record exists only to carry the requested model: it keeps its
    // own per-provider credentials, so "原生凭证" would mislabel a task whose
    // model id is literally `github-copilot/…`. Attribution is a different
    // fact — whose credential ran — and holds for opencode too, so it is its
    // own row outside this condition.
    task.authSource && (task.agent !== "opencode" || task.authSource.actual === "custom")
      ? { label: runtime.authentication, value: authSourceLabel(task.authSource, locale) }
      : null,
    credentialAttributionFact(task.authSource, locale),
    agentFact(task),
    modelFact,
    effortFact(task, locale),
    preferenceDisabledFact(task, locale),
    task.runClaimUntil ? { label: runtime.claimExpires, value: formatTime(task.runClaimUntil) } : null,
    task.reportStatus ? { label: runtime.report, value: formatReportStatus(task, locale) } : null,
    task.triggerActor ? { label: text.actor, value: `@${task.triggerActor.username}` } : null,
    task.approvalActor ? { label: runtime.approver, value: `@${task.approvalActor.username}` } : null,
    { label: runtime.author, value: sessionUsername
      ? `${runtime.sessionUser} @${sessionUsername}`
      : task.approvalActor ? runtime.approver : task.triggerActor ? runtime.initiator : runtime.bot },
    task.nextReportAt ? { label: reportTimeLabel(task, locale), value: formatTime(task.nextReportAt) } : null,
    typeof task.reportAttempts === "number" ? { label: runtime.attempts, value: String(task.reportAttempts) } : null,
    typeof task.reportableGeneration === "number" ? { label: runtime.reportGeneration, value: String(task.reportableGeneration) } : null,
    task.reportableHeadSha ? { label: runtime.reportHead, value: task.reportableHeadSha.slice(0, 12) } : null,
    { label: runtime.created, value: formatTime(task.createdAt) },
  ].filter(Boolean) as Array<{ label: string; value: string }>;

  const runtimeContext = (
    <>
      {/* Design's ".stage-track": the worker's three phases, current one lit. */}
      {task.workerPhase && !waiting ? <StageTrack phase={task.workerPhase} /> : null}

      {/* Branch / project context strip — the identity itself lives in the panel head. */}
      <div className="branch-strip">
        {task.mergeRequest ? (
          <>
            <GitBranch size={13} />
            <span title={task.mergeRequest.sourceBranch}>{task.mergeRequest.sourceBranch}</span>
            <strong>→</strong>
            <span title={task.mergeRequest.targetBranch}>{task.mergeRequest.targetBranch}</span>
            <span className="sep">·</span>
          </>
        ) : null}
        {task.issue?.state ? (
          <>
            <ListChecks size={13} />
            <span>Issue {task.issue.state}</span>
            <span className="sep">·</span>
          </>
        ) : null}
        <span>{task.project.pathWithNamespace}</span>
        {task.containerId ? (
          <>
            <span className="sep">·</span>
            <span><span className="k">{runtime.container}</span> {task.containerId}</span>
          </>
        ) : null}
      </div>
    </>
  );

  const relatedLinks = (
    <div className="task-link-row">
      {targetUrl ? (
        <a href={targetUrl} target="_blank" rel="noreferrer">
          <ExternalLink size={13} />
          {text.target}
        </a>
      ) : null}
      {reviewOverview ? (
        <>
          <a href={`/profile/${task.project.id}`}><FolderGit2 size={13} />{runtime.openProject}</a>
          {inRouter ? <ProjectSettingsLink to={`/profile/${task.project.id}/settings`} />
            : <a href={`/profile/${task.project.id}/settings`}><SlidersHorizontal size={13} />{runtime.settings}</a>}
        </>
      ) : null}
      {task.project.webUrl ? (
        <a href={task.project.webUrl} target="_blank" rel="noreferrer">
          <ExternalLink size={13} />
          {reviewOverview ? runtime.gitlabProject : runtime.project}
        </a>
      ) : null}
      {reviewView && onOpenTask && !reviewOwnerId ? (
        <button className="link-button" onClick={() => onOpenTask(reviewView.viewTaskId, "transcript")} type="button">
          <ScrollText size={13} />
          {review.viewTrace}
        </button>
      ) : null}
      {reviewOwnerId && onOpenTask ? (
        <button className="link-button" onClick={() => onOpenTask(reviewOwnerId)} type="button">
          <CornerLeftUp size={13} />
          {review.parent}
        </button>
      ) : null}
    </div>
  );

  const runtimeDetails = (
    <>
      <div className="task-facts">
        {facts.map((fact) => (
          <TaskFact key={`${fact.label}-${fact.value}`} label={fact.label} value={fact.value} />
        ))}
      </div>

      {viewTasks?.length ? <ReviewViewTasksSection viewTasks={viewTasks} onOpenTask={onOpenTask} /> : null}

      <TokenUsagePanel taskId={task.id} tokenUsage={tokenUsage} usageTaskRef={usageTaskRef} />

      <div className="last-log">
        <span>{runtime.latestLog}</span>
        {lastItem ? (
          // The agent's own words when it has any — an assistant conclusion is
          // the answer this line exists to show, and the generic kind label
          // ("Agent 输出") sent the operator to the transcript tab to learn
          // anything. Commands and tool calls have no prose, so they keep
          // their semantic title.
          <strong className={`last-log-item tone-${transcriptTone(lastItem)}`}>
            {gist || transcriptTitle(lastItem)}
          </strong>
        ) : (
          <strong>{lastLog ? trimLine(lastLog.message) : runtime.noOutput}</strong>
        )}
      </div>
      {!reviewOverview && task.lastReportError && reportNoticeToneValue ? (
        <div className={`notice ${reportNoticeToneValue}`}>{task.lastReportError}</div>
      ) : null}
    </>
  );

  if (reviewOverview) {
    const reportComplete = task.status === "COMPLETED" && reportMatchesTask(task);
    const hasOpenReport = Boolean(task.reportStatus && task.reportStatus !== "REPORTED");
    return (
      <div className="task-summary review-overview">
        {reportComplete || hasOpenReport ? (
          <InlineNotice
            className="review-overview-report"
            testId="review-report-status"
            title={reportComplete ? review.posted : formatReportStatus(task, locale)}
            tone={reportComplete ? "success" : reportNoticeToneValue ?? "info"}
          >
            {hasOpenReport ? task.lastReportError : reviewPayload?.changeSummary
              ? <RecordingText text={reviewPayload.changeSummary} /> : null}
          </InlineNotice>
        ) : null}
        {task.errorMessage ? <div className="notice error">{task.errorMessage}</div> : null}
        <section className="review-overview-findings" aria-labelledby="review-overview-results" key={`findings-${task.id}`}>
          <h3 id="review-overview-results">{review.results}
            {reviewPayload ? <small>{review.count(extractedComments.length)}</small> : null}
          </h3>
          {extractedComments.map((comment, index) => (
            <details key={`${comment.path ?? ""}:${comment.line ?? ""}:${index}`}>
              <summary>
                {comment.category ? <small className="review-finding-category">{comment.category}</small> : null}
                <span>
                  <strong>{comment.title ?? trimLine(comment.body)}</strong>
                  {comment.path ? <code>{comment.path}{comment.line === undefined ? "" : `:${comment.line}`}</code> : null}
                </span>
                <ChevronDown aria-hidden="true" size={15} />
              </summary>
              <div className="review-finding-body"><ReviewComment comment={comment} /></div>
            </details>
          ))}
          {!reviewPayload ? <p className="empty-hint">{review.empty}</p> : null}
          {reviewPayload && !extractedComments.length ? <p className="empty-hint">{review.noChanges}</p> : null}
        </section>
        <AuditTimeline locale={locale} events={auditEvents} onOpenTrace={onOpenTrace} recent />
        <details className="review-overview-runtime" key={`runtime-${task.id}`}>
          <summary>{review.details} <ChevronDown aria-hidden="true" size={15} /></summary>
          <div>
            {runtimeContext}
            {runtimeDetails}
            {auditEvents.length > 3 ? <AuditTimeline locale={locale} events={auditEvents} /> : null}
          </div>
        </details>
        <section className="review-overview-resources" aria-labelledby="review-overview-resources">
          <h3 id="review-overview-resources">{review.resources}</h3>
          {relatedLinks}
        </section>
      </div>
    );
  }

  const preview = previewOf(task);
  return (
    <div className="task-summary">
      {runtimeContext}
      {relatedLinks}
      {preview && <FixPreviewSummary key={task.id + preview.current.sha} task={task} preview={preview} locale={locale} />}
      {runtimeDetails}
      {task.errorMessage && !preview?.current.evidence?.failedStage ? <div className="notice error">{task.errorMessage}</div> : null}
      {extractedComments.length > 0 ? (
        <section className="extracted-comments" aria-label={review.comments}>
          <p className="sec-title">{review.preview}<em>{extractedComments.length}{locale === "en" ? "" : " 条"}</em></p>
          <ul>
            {extractedComments.map((comment, index) => (
              <li key={`${comment.path ?? ""}:${comment.line ?? ""}:${index}`}>
                <ReviewComment comment={comment} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/**
 * A review's view tasks on its detail: each runs on its own (and can be
 * cancelled on its own from its detail), so each gets its status, the page
 * it builds and a way into its own run.
 */
function ReviewViewTasksSection({
  viewTasks,
  onOpenTask,
}: {
  viewTasks: ReviewViewChildTask[];
  onOpenTask?: (taskId: string, tab?: "transcript") => void;
}) {
  const { locale, text: { review } } = useTaskMessages();
  return (
    <section aria-label={review.views} className="review-view-tasks">
      <p className="sec-title">{review.views}<em>{viewTasks.length}{locale === "en" ? "" : " 个"}</em></p>
      <ul>
        {viewTasks.map((child) => (
          <li data-status={child.status} key={child.task.id}>
            <div className="rv-task-line">
              <strong>{child.kind === "compare" ? review.compare
                : child.kind === "diff" ? review.diff
                : child.kind !== "hover" ? review.view
                : child.viewId ? review.typeInfo : review.prewarm}</strong>
              <span className="rv-task-status">{reviewViewChildStatusText(child, locale)}</span>
            </div>
            <div className="task-link-row">
              {child.viewId ? (
                <a href={`/reviews/${encodeURIComponent(child.viewId)}`} rel="noreferrer" target="_blank">
                  <Layers size={13} />
                  {review.open}
                </a>
              ) : null}
              {onOpenTask ? (
                <button className="link-button" onClick={() => onOpenTask(child.task.id)} type="button">
                  <ScrollText size={13} />
                  {review.viewTask} <code>{child.task.id.slice(0, 8)}</code>
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      <p className="review-view-tasks-hint">{review.independent}</p>
    </section>
  );
}
