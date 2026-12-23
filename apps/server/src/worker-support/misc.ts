import { autoFixFromTaskPayload } from "../auto-fix-payload.ts";
import { isApprovedMergeRequestPlanImplementationTask, isIssueImplementationTask, isIssuePlanTask, isMergeRequestPlanTask } from "./issue-plan.ts";
import { buildContainerName } from "@ci-agent/runner";
import { GITLAB_REVIEW_NOTE_RERUN_REASON, MANUAL_REVIEW_RERUN_REASON, MANUAL_TASK_RERUN_REASON, REVIEW_RE_REQUESTED_RERUN_REASON } from "@ci-agent/shared";
import { triggerTraits } from "../trigger-traits.ts";
import { randomUUID } from "node:crypto";
import type { CodexExecSessionBinding } from "../agents/codex/session-history.ts";
import type { ResolvedPlanRevisionContext, RunnerContextTarget } from "../context-reuse.ts";
import type { UpdateTaskPatch } from "../store.ts";
import type { Task } from "@ci-agent/shared";

const STATUS_NOTE_CREATION_IN_PROGRESS_MESSAGE = "GitLab status note creation in progress";

export function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function redactPlanArtifactSecret(message: string): string {
  return message.replace(/([?&]token=)[^&\s)]+/g, "$1[redacted]");
}

export function summarizePlanAnnotationError(message: string): string {
  if (message.includes("Command failed:")) {
    return "Plannotator annotate failed";
  }
  return message;
}

export function isRunnerInfrastructureExitCode(exitCode: number): boolean {
  return exitCode === 125 || exitCode === 126 || exitCode === 127;
}

export function generationForLegacyMergeRequestTask(
  task: Task,
  lifecycle: { status: "OPEN" | "CLOSED"; generation: number; generationStartedAt: string } | undefined,
): number {
  if (lifecycle?.status !== "OPEN") {
    return 1;
  }
  const taskCreatedAt = new Date(task.createdAt).getTime();
  const generationStartedAt = new Date(lifecycle.generationStartedAt).getTime();
  if (
    Number.isFinite(taskCreatedAt) &&
    Number.isFinite(generationStartedAt) &&
    taskCreatedAt >= generationStartedAt
  ) {
    return lifecycle.generation;
  }
  return 1;
}

export class ReportWritebackTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`GitLab report writeback timed out after ${timeoutMs}ms`);
  }
}

export class StatusNoteCreationInProgressError extends Error {
  constructor() {
    super(STATUS_NOTE_CREATION_IN_PROGRESS_MESSAGE);
  }
}

export function markdownInlineCode(value: string): string {
  return `\`${value.replace(/`/g, "\\`")}\``;
}

export function buildPlanArchiveUrl(publicBaseUrl: string, artifactId: string): string {
  const base = new URL(publicBaseUrl);
  base.pathname = joinUrlPath(base.pathname, "web", "plans", artifactId);
  base.search = "";
  base.hash = "";
  return base.toString();
}

export function joinUrlPath(basePath: string, ...parts: string[]): string {
  const base = basePath.replace(/\/+$/, "");
  const suffix = parts.map((part) => part ? encodeURIComponent(part) : "").join("/");
  return `${base}/${suffix}`.replace(/^\/?/, "/");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeRequestContainerName(task: Task): string {
  if (!task.mergeRequest) {
    throw new Error("Merge request container name requires a merge request task");
  }
  const baseName = buildContainerName("mr", task.project.id, task.mergeRequest.iid);
  const generation = task.generation ?? 1;
  return generation > 1 ? `${baseName}-g${generation}` : baseName;
}

export function nativeResumeBindingForTask(
  task: Task,
  target: RunnerContextTarget,
  previous: ResolvedPlanRevisionContext | undefined,
  currentCredentialId: string | undefined,
): CodexExecSessionBinding {
  return compactNativeResumeBinding({
    sessionId: previous?.sessionId,
    taskId: previous?.taskId,
    trigger: previous?.taskTrigger,
    target,
    headSha: task.mergeRequest ? previous?.headSha ?? task.headSha : undefined,
    generation: task.mergeRequest ? previous?.generation ?? task.generation : undefined,
    projectId: task.project.id ?? previous?.projectId,
    mergeRequestIid: task.mergeRequest?.iid ?? previous?.mergeRequestIid,
    issueIid: task.issue?.iid ?? previous?.issueIid,
    // 这是匹配期望值：rollout 里记的是产出它的那条凭证，填本次的才能把「别的凭证在同
    // 一个全局目录下留下的会话」挡在外面（retained / legacy 共用全局目录时是实质约束）。
    credentialId: currentCredentialId,
  });
}

export function codexSessionBindingForCurrentTask(
  task: Task,
  target: RunnerContextTarget,
  currentCredentialId: string | undefined,
): CodexExecSessionBinding {
  return compactNativeResumeBinding({
    taskId: task.id,
    trigger: task.trigger,
    target,
    headSha: task.mergeRequest ? task.headSha : undefined,
    generation: task.mergeRequest ? task.generation : undefined,
    projectId: task.project.id,
    mergeRequestIid: task.mergeRequest?.iid,
    issueIid: task.issue?.iid,
    credentialId: currentCredentialId,
  });
}

export function runnerContextTargetForTask(task: Task): RunnerContextTarget | undefined {
  if (isIssuePlanTask(task) || isIssueImplementationTask(task)) {
    return "issue_plan";
  }
  if (isMergeRequestPlanTask(task) || isApprovedMergeRequestPlanImplementationTask(task)) {
    return "mr_fix_plan";
  }
  // Review sessions are bound so the review view task can resume them.
  if (triggerTraits(task.trigger).mrContext === "review" || task.trigger === "MR_REVIEW_VIEW") {
    return "mr_review";
  }
  return undefined;
}

export function nativeResumeBindingInvalidReason(
  binding: CodexExecSessionBinding,
  task: Task,
  previous: ResolvedPlanRevisionContext | undefined,
  credentials: { previous: string | undefined; current: string | undefined },
): string | undefined {
  if (!previous) {
    return "No previous context is available";
  }
  if (previous.staleLifecycleReference) {
    return "Previous context is stale for the current target";
  }
  if (!binding.taskId && !binding.sessionId) {
    return "Previous context has no task or session id";
  }
  if (!binding.trigger) {
    return "Previous context has no trigger";
  }
  // 双非空才判失效：切 enforce 前跑的任务没有 credentialId，把它当作「未知」而非
  // 「不同」，否则既有上下文会永久不再复用。
  // 比的是两次运行各自解析出的凭证，不是 binding 里那个——binding.credentialId 是本次
  // 的匹配期望值，拿它跟本次比永远相等。
  if (credentials.previous && credentials.current && credentials.previous !== credentials.current) {
    return "Previous context was produced with a different credential";
  }
  if (binding.target === "mr_fix_plan" || binding.target === "mr_review") {
    if (!task.mergeRequest) {
      return "Current task has no merge request scope";
    }
    if (!binding.projectId || binding.mergeRequestIid === undefined) {
      return "Native resume requires a merge request project and IID match";
    }
    if (!binding.headSha) {
      return "Native resume requires a merge request head SHA match";
    }
    return undefined;
  }
  if (binding.target === "issue_plan") {
    if (!task.issue) {
      return "Current task has no issue scope";
    }
    if (!binding.projectId || binding.issueIid === undefined) {
      return "Native resume requires an issue project and IID match";
    }
    return undefined;
  }
  return "Previous context target is unsupported";
}

export function compactNativeResumeBinding(binding: CodexExecSessionBinding): CodexExecSessionBinding {
  return Object.fromEntries(
    Object.entries(binding).filter(([, value]) => value !== undefined),
  ) as CodexExecSessionBinding;
}

export function invalidReportRetryPatch(status: Task["status"]): UpdateTaskPatch {
  return {
    reportStatus: "FAILED_FINAL",
    nextReportAt: undefined,
    lastReportError: `report retry skipped for non-reportable task status ${status}`,
    ...releaseProcessClaimPatch(),
  };
}

export function releaseProcessClaimPatch(): UpdateTaskPatch {
  return {
    runOwner: undefined,
    runClaimUntil: undefined,
    workerPhase: undefined,
  };
}

export function isRecoverableReportStatus(status: Task["reportStatus"]): boolean {
  return status === "PENDING" || status === "SENDING" || status === "RETRY_SCHEDULED";
}

export function processTaskRunOwner(): string {
  return `${process.pid}:${randomUUID()}`;
}

export function processDelayMs(processAfter: string | undefined, now: Date): number {
  if (!processAfter) {
    return 0;
  }
  const processAfterMs = new Date(processAfter).getTime();
  return Number.isFinite(processAfterMs) ? Math.max(0, processAfterMs - now.getTime()) : 0;
}

export function isAutomaticMergeRequestReviewTask(task: Task): boolean {
  return task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "MR_UPDATED_REVIEW";
}

export function summarizeWorkerTask(task: Task): Pick<Task, "id" | "status"> {
  return {
    id: task.id,
    status: task.status,
  };
}

export function isStandaloneMergeRequestFixTask(task: Pick<Task, "trigger" | "command">): boolean {
  return task.trigger === "MR_REVIEW_FOLLOWUP" ||
    task.trigger === "MR_AUTO_FIX" ||
    task.trigger === "MR_FIX_PLAN" ||
    task.trigger === "MR_FIX_PLAN_REVISED" ||
    task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ||
    task.trigger === "CI_REBASE" ||
    task.trigger === "CI_COMMITS" ||
    isSlashFixTask(task) ||
    isSlashBatchTask(task);
}

export function mergeRequestContextSelector(task: Pick<Task, "trigger" | "command">): "mr-review" | "mr-auto-fix" | undefined {
  const mrContext = triggerTraits(task.trigger).mrContext;
  if (mrContext === "review") {
    return "mr-review";
  }
  if (mrContext === "fix" || mrContext === "rebase") {
    // SLASH_FIX only carries MR fix context once its /fix command is parsed;
    // an unparsed command keeps the historical "no context" behavior.
    return task.trigger === "SLASH_FIX" && !isSlashFixTask(task) ? undefined : "mr-auto-fix";
  }
  return undefined;
}

export function mergeRequestContextPriorityNoteIds(task: Task): Array<number | string> | undefined {
  if (task.trigger !== "MR_AUTO_FIX" && task.trigger !== "MR_FIX_PLAN") {
    return undefined;
  }
  const autoFix = autoFixFromTaskPayload(task.payload);
  if (!autoFix) {
    return undefined;
  }
  const noteIds = autoFix.sources
    .map((source) => source.noteId)
    .filter((noteId): noteId is string => typeof noteId === "string" && noteId.length > 0);
  return noteIds.length > 0 ? noteIds : undefined;
}

export function isMergeRequestReviewContextTask(task: Pick<Task, "trigger">): boolean {
  return triggerTraits(task.trigger).mrContext === "review";
}

export function isSlashFixTask(task: Pick<Task, "trigger" | "command">): boolean {
  return task.trigger === "SLASH_FIX" && task.command?.kind === "fix";
}

export function isSlashBatchTask(task: Pick<Task, "trigger" | "command">): boolean {
  return task.trigger === "SLASH_BATCH" && task.command?.kind === "batch";
}

export function allowsReviewedHeadRerun(task: Task): boolean {
  if (isStandaloneMergeRequestFixTask(task) || isSlashFixTask(task) || isSlashBatchTask(task)) {
    return true;
  }
  // The review view runs on exactly the head its review just finished, and
  // its comparison (§15.3.4) on the head of the newer view it explains.
  if (task.trigger === "MR_REVIEW_VIEW" || task.trigger === "MR_REVIEW_VIEW_COMPARE" || task.trigger === "MR_REVIEW_VIEW_HOVER") {
    return true;
  }
  // A review re-requested from GitLab's Reviewer panel is a manual rerun too.
  if (isAutomaticMergeRequestReviewTask(task) && task.rerunReason === REVIEW_RE_REQUESTED_RERUN_REASON) {
    return true;
  }
  return task.trigger === "SLASH_REVIEW" &&
    task.command?.kind === "review" &&
    (task.rerunReason === MANUAL_REVIEW_RERUN_REASON || task.rerunReason === MANUAL_TASK_RERUN_REASON ||
      task.rerunReason === GITLAB_REVIEW_NOTE_RERUN_REASON);
}
