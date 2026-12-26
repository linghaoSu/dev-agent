import { latestTranscriptItem, parseAgentTranscript, parseObservedModels, parseReviewMessage, preferenceOriginSuffix, reviewScreenshots, reviewViewOwnerTaskId, transcriptItemGist } from "@ci-agent/shared";
import type { TaskGroupRowReviewView } from "@ci-agent/shared";
import type { ReviewPayloadComment } from "@ci-agent/shared";

import { credentialSourceLabel, operationalStatusLabel, reportNoticeTone, reportTimeLabel, workerPhaseLabel } from "../task-status.ts";
import { RecordingText } from "./RecordingReference.tsx";
import { TaskFact } from "./BrowserArtifactsPanel.tsx";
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

/**
 * D4 summary line. Degradation is spelled out rather than showing only the
 * effective provider: "GitHub Copilot" and "Copilot 请求被拒后跑在原生凭证上"
 * are different facts and the second one is the one worth surfacing.
 */
export function authSourceLabel(authSource: TaskAuthSource): string {
  const detail = authSource.actual === "copilot" || authSource.actual === "custom"
    ? authSource.model
    : authSource.nativeMethod ? NATIVE_METHOD_TEXT[authSource.nativeMethod] : undefined;
  const head = authSource.gateway === "codex-apikey" ? "Codex API Key（OpenAI 网关）"
    : authSource.gateway === "claude-apikey" ? "Claude API Key（Anthropic 网关）"
    : authSource.gateway === "gemini-apikey" ? "Gemini API Key（Google 网关）"
    : authSource.degradedReason
    ? `GitHub Copilot → 原生凭证`
    : authSource.actual === "copilot" ? "GitHub Copilot"
      : authSource.actual === "custom" ? "自定义 Provider" : "原生凭证";
  const suffix = authSource.degradedReason
    ? `降级：${DEGRADED_REASON_TEXT[authSource.degradedReason]}`
    : detail;
  return suffix ? `${head}（${suffix}）` : head;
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
): { label: string; value: string } | null {
  const label = authSource?.label;
  const source = authSource?.source;
  if (!label || !source) {
    return null;
  }
  return {
    label: "凭证",
    value: `${label}（来自 ${credentialSourceLabel(source)}）`,
  };
}

/**
 * Moved into `@ci-agent/shared` so the GitLab status note and this detail view
 * cannot drift apart. Re-exported here for its existing importers.
 */
export { preferenceOriginSuffix } from "@ci-agent/shared";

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
export function effortFact(task: Pick<Task, "authSource" | "agent">): { label: string; value: string } | null {
  const effort = task.authSource?.preference?.effort;
  if (!effort || task.agent === "opencode") {
    return null;
  }
  return { label: "推理强度", value: `${effort.value}${preferenceOriginSuffix(effort)}` };
}

/**
 * The row that explains an absence: this deployment resolves no layered
 * preference at all, so a model an operator saved on the project or group was
 * stored and displayed but never injected. Only when the launch record itself
 * claims no layer — a run that DID resolve from one needs no explanation.
 */
export function preferenceDisabledFact(
  task: Pick<Task, "authSource">,
): { label: string; value: string } | null {
  const authSource = task.authSource;
  if (!authSource?.preferenceDisabled || authSource.preference) {
    return null;
  }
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
): { label: string; value: string } | null {
  const requested = task.authSource?.model;
  const origin = preferenceOriginSuffix(task.authSource?.preference?.model);
  if (!requested && observed.length === 0) {
    return null;
  }
  if (observed.length === 0) {
    return { label: "模型", value: `${requested}${origin}（启动时指定，日志未上报实际模型）` };
  }
  if (!requested) {
    return { label: "模型", value: observed.join(" / ") };
  }
  // Claude's `init.model` echoes the request, so it lands in `observed` too;
  // only the ids that are NOT the request belong in the "实际" column.
  const differing = observed.filter((model) => !sameModel(requested, model));
  return {
    label: "模型",
    value: differing.length === 0 ? `${requested}${origin}` : `请求 ${requested}${origin} → 实际 ${differing.join(" / ")}`,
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
  const currentIndex = WORKER_PHASE_ORDER.indexOf(phase as (typeof WORKER_PHASE_ORDER)[number]);
  return (
    <ol className="stage-track" aria-label="执行阶段">
      {WORKER_PHASE_ORDER.map((item, index) => {
        const state = currentIndex < 0 ? "" : index < currentIndex ? "done" : index === currentIndex ? "now" : "";
        return (
          <li className={state ? `stage ${state}` : "stage"} key={item} aria-current={index === currentIndex ? "step" : undefined}>
            {workerPhaseLabel(item)}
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
  const { pathname, search, hash } = useLocation();
  return <Link state={{ settingsReturn: { pathname, search, hash } }} to={to}>
    <SlidersHorizontal size={13} />查看项目设置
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
  /** On a review: the view / comparison tasks it produced, from the queue row. */
  viewTasks?: ReviewViewChildTask[];
  /** Switches the detail to a related task: the view task's run, or a view task's review. */
  onOpenTask?: (taskId: string, tab?: "transcript") => void;
  onOpenTrace?: () => void;
}) {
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
  const modelFact = modelFactFor(task, observedModels ?? parseObservedModels(logs));
  const targetUrl = task.mergeRequest?.webUrl ?? task.issue?.webUrl;
  const reviewOwnerId = reviewViewOwnerTaskId(task);
  const waitingForWorker = task.waitingReason === "substrate_worker_ready";
  const facts = [
    task.headSha ? { label: "Head", value: task.headSha.slice(0, 12) } : null,
    typeof task.generation === "number" ? { label: "代次", value: String(task.generation) } : null,
    task.lastReviewedSha ? { label: "已评审", value: task.lastReviewedSha.slice(0, 12) } : null,
    task.trigger === "MR_REVIEW_VIEW" ? { label: "任务类型", value: "审查视图" } : null,
    task.trigger === "MR_REVIEW_VIEW_COMPARE" ? { label: "任务类型", value: "版本对比" } : null,
    waitingForWorker ? { label: "阶段", value: operationalStatusLabel(task) }
      : task.workerPhase ? { label: "阶段", value: workerPhaseLabel(task.workerPhase) } : null,
    // opencode's record exists only to carry the requested model: it keeps its
    // own per-provider credentials, so "原生凭证" would mislabel a task whose
    // model id is literally `github-copilot/…`. Attribution is a different
    // fact — whose credential ran — and holds for opencode too, so it is its
    // own row outside this condition.
    task.authSource && (task.agent !== "opencode" || task.authSource.actual === "custom")
      ? { label: "认证来源", value: authSourceLabel(task.authSource) }
      : null,
    credentialAttributionFact(task.authSource),
    agentFact(task),
    modelFact,
    effortFact(task),
    preferenceDisabledFact(task),
    task.runClaimUntil ? { label: "认领至", value: formatTime(task.runClaimUntil) } : null,
    task.reportStatus ? { label: "回报", value: formatReportStatus(task) } : null,
    task.triggerActor ? { label: "触发者", value: `@${task.triggerActor.username}` } : null,
    task.approvalActor ? { label: "审批者", value: `@${task.approvalActor.username}` } : null,
    { label: "提交身份", value: sessionUsername ? `Session 用户 @${sessionUsername}` : task.approvalActor ? "审批者" : task.triggerActor ? "触发者" : "机器人" },
    task.nextReportAt ? { label: reportTimeLabel(task), value: formatTime(task.nextReportAt) } : null,
    typeof task.reportAttempts === "number" ? { label: "回报次数", value: String(task.reportAttempts) } : null,
    typeof task.reportableGeneration === "number" ? { label: "回报代次", value: String(task.reportableGeneration) } : null,
    task.reportableHeadSha ? { label: "回报 Head", value: task.reportableHeadSha.slice(0, 12) } : null,
    { label: "创建时间", value: formatTime(task.createdAt) },
  ].filter(Boolean) as Array<{ label: string; value: string }>;

  const runtimeContext = (
    <>
      {/* Design's ".stage-track": the worker's three phases, current one lit. */}
      {task.workerPhase && !waitingForWorker ? <StageTrack phase={task.workerPhase} /> : null}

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
            <span><span className="k">容器</span> {task.containerId}</span>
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
          GitLab 目标
        </a>
      ) : null}
      {reviewOverview ? (
        <>
          <a href={`/profile/${task.project.id}`}><FolderGit2 size={13} />打开项目</a>
          {inRouter ? <ProjectSettingsLink to={`/profile/${task.project.id}/settings`} />
            : <a href={`/profile/${task.project.id}/settings`}><SlidersHorizontal size={13} />查看项目设置</a>}
        </>
      ) : null}
      {task.project.webUrl ? (
        <a href={task.project.webUrl} target="_blank" rel="noreferrer">
          <ExternalLink size={13} />
          {reviewOverview ? "GitLab 项目" : "项目"}
        </a>
      ) : null}
      {reviewView && onOpenTask && !reviewOwnerId ? (
        <button className="link-button" onClick={() => onOpenTask(reviewView.viewTaskId, "transcript")} type="button">
          <ScrollText size={13} />
          视图任务运行过程
        </button>
      ) : null}
      {reviewOwnerId && onOpenTask ? (
        <button className="link-button" onClick={() => onOpenTask(reviewOwnerId)} type="button">
          <CornerLeftUp size={13} />
          所属 review 任务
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

      <TokenUsagePanel tokenUsage={tokenUsage} />

      <div className="last-log">
        <span>最新日志</span>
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
          <strong>{lastLog ? trimLine(lastLog.message) : "暂无输出"}</strong>
        )}
      </div>
      {!reviewOverview && task.lastReportError && reportNoticeToneValue ? (
        <div className={`notice ${reportNoticeToneValue}`}>{task.lastReportError}</div>
      ) : null}
    </>
  );

  if (reviewOverview) {
    const reportComplete = task.status === "COMPLETED" && task.reportStatus === "REPORTED";
    const hasOpenReport = Boolean(task.reportStatus && task.reportStatus !== "REPORTED");
    return (
      <div className="task-summary review-overview">
        {reportComplete || hasOpenReport ? (
          <InlineNotice
            className="review-overview-report"
            testId="review-report-status"
            title={reportComplete ? "评审结果已写回 GitLab" : formatReportStatus(task)}
            tone={reportComplete ? "success" : reportNoticeToneValue ?? "info"}
          >
            {hasOpenReport ? task.lastReportError : reviewPayload?.changeSummary
              ? <RecordingText text={reviewPayload.changeSummary} /> : null}
          </InlineNotice>
        ) : null}
        {task.errorMessage ? <div className="notice error">{task.errorMessage}</div> : null}
        <section className="review-overview-findings" aria-labelledby="review-overview-results" key={`findings-${task.id}`}>
          <h3 id="review-overview-results">评审结果
            {reviewPayload ? <small>已提取 {extractedComments.length} 条意见</small> : null}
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
          {!reviewPayload ? <p className="empty-hint">暂无可查看的评审结果。</p> : null}
          {reviewPayload && !extractedComments.length ? <p className="empty-hint">本次评审没有提出修改意见。</p> : null}
        </section>
        <AuditTimeline events={auditEvents} onOpenTrace={onOpenTrace} recent />
        <details className="review-overview-runtime" key={`runtime-${task.id}`}>
          <summary>运行详情 <ChevronDown aria-hidden="true" size={15} /></summary>
          <div>
            {runtimeContext}
            {runtimeDetails}
            {auditEvents.length > 3 ? <AuditTimeline events={auditEvents} /> : null}
          </div>
        </details>
        <section className="review-overview-resources" aria-labelledby="review-overview-resources">
          <h3 id="review-overview-resources">相关资源</h3>
          {relatedLinks}
        </section>
      </div>
    );
  }

  return (
    <div className="task-summary">
      {runtimeContext}
      {relatedLinks}
      {runtimeDetails}
      {task.errorMessage ? <div className="notice error">{task.errorMessage}</div> : null}
      {extractedComments.length > 0 ? (
        <section className="extracted-comments" aria-label="已提取评论">
          <p className="sec-title">已提取评论（预览）<em>{extractedComments.length} 条</em></p>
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
  return (
    <section aria-label="审查视图任务" className="review-view-tasks">
      <p className="sec-title">审查视图任务<em>{viewTasks.length} 个</em></p>
      <ul>
        {viewTasks.map((child) => (
          <li data-status={child.status} key={child.task.id}>
            <div className="rv-task-line">
              <strong>{child.kind === "compare" ? "版本对比" : child.kind === "diff" ? "提交对比" : child.kind === "hover" ? (child.viewId ? "类型信息" : "依赖预热") : "审查视图"}</strong>
              <span className="rv-task-status">{reviewViewChildStatusText(child)}</span>
            </div>
            <div className="task-link-row">
              {child.viewId ? (
                <a href={`/reviews/${encodeURIComponent(child.viewId)}`} rel="noreferrer" target="_blank">
                  <Layers size={13} />
                  打开视图
                </a>
              ) : null}
              {onOpenTask ? (
                <button className="link-button" onClick={() => onOpenTask(child.task.id)} type="button">
                  <ScrollText size={13} />
                  视图任务 <code>{child.task.id.slice(0, 8)}</code>
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      <p className="review-view-tasks-hint">视图任务独立运行，可在其详情中单独取消，不影响本次审查。</p>
    </section>
  );
}
