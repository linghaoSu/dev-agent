import { exhausted } from "./credential-quota.ts";
import { completedModelRequestDetail } from "./model-request.ts";
import { projectCapacityDelay, projectStopPatch, type ProjectCapacity } from "./project-capacity.ts";
import { isSharedFallbackTarget } from "./credential-system-fallback.ts";
import type { VisualRules } from "./review-visual-verification.ts";
import { CATALOG_INTERNAL_TRIGGERS, CONNECTED_RECEIPT_PATTERN, DISCONNECTED_RECEIPT_PATTERN, connectedProject } from "./project-catalog.ts";
import { createHash, randomUUID } from "node:crypto";
import { readDockerLiveQuestionPin } from "./runtime/docker/live-question-task.ts";
import type { DockerLiveTurnNoteInput } from "./runtime/docker/live-question-note.ts";
import { isDeepStrictEqual } from "node:util";
import { gitLabWebhookNoteId } from "@ci-agent/gitlab";
import { publicMrQuestionDedupeSuffix, publicMrQuestionFromTask } from "./review-question/public-task.ts";
import { isPublicMergeRequestAsk, isPinnedSubstrateReview, payloadWithSubstrateReview, PROJECT_CAPACITY_WAIT_KEY, projectCapacityWaitAttempts, savedRunnerRoute, SUBSTRATE_WORKER_WAIT_KEY } from "./runner-route.ts";
import { isReportableStatus, isReportFailureStatus } from "./worker-support/report-status.ts";
import { taskPromptLanguage } from "./prompt-language.ts";
import { taskAddonVersion, type AddonVersionPin } from "./addon-pilot.ts";

import type {
  AgentLog,
  AgentName,
  AgentSession,
  ActorIdentity,
  ConnectedProject,
  AgentTokenUsageParserState,
  AgentTokenUsageSample,
  AgentTokenUsageTotals,
  GitLabContextSnapshot,
  DiffSnapshot,
  GitLabWebhookPayload,
  IssueRef,
  MergeRequestRef,
  NormalizedReviewView,
  ProjectRef,
  RunnerExecutionCheckpoint,
  ReviewViewComparisonKind,
  ReviewViewComparisonStatus,
  ReviewViewFindingDiscussion,
  ReviewViewHoverFile,
  ReviewViewHoverReferenceSet,
  ReviewViewHoverReferenceSkip,
  ReviewViewHoverReferenceTable,
  ReviewViewHoverSnippet,
  ReviewViewComponentDoc,
  ReviewViewDiffLineMap,
  ReviewViewHoverStatus,
  ReviewViewHoverSummary,
  ReviewViewProgress,
  ReviewViewStats,
  ReviewViewStatus,
  ReviewViewGenerationTrigger,
  ReviewViewViewerState,
  ReviewViewViewerUpdate,
  ValidationReport,
  SkillSnapshot,
  SlashCommand,
  Task,
  TriggerType,
  WorkerPhase,
} from "@ci-agent/shared";
import {
  createAgentTokenUsageParserState,
  ingestAgentTokenUsageLog,
  PROFILE_EMBEDDING_TOKEN_PHASE,
  compareTaskGroups,
  discoversTaskGroup,
  isTaskGroupRow,
  REVIEW_VIEW_CHILD_TRIGGERS,
  summarizeTaskGroup,
  taskGroupComesAfterCursor,
  taskGroupKey,
  taskMatchesFilter,
  redactDeep,
  type SecretRedactor,
  type TaskGroupCursor,
  type TaskGroupSummary,
  type TaskQueueFilter,
  DEFAULT_REVIEW_AUTO_RESOLVE_SYSTEM_MODE,
  GITLAB_REVIEW_NOTE_RERUN_REASON,
  MANUAL_REVIEW_RERUN_REASON,
  MANUAL_TASK_RERUN_REASON,
  DEFAULT_REVIEW_VIEW_SYSTEM_MODE,
  DEFAULT_REVIEW_VIEW_TIMING,
  REVIEW_VIEW_SCOPE_MODES,
  REVIEW_VIEW_SYSTEM_MODES,
  REVIEW_VIEW_TIMING_SCOPE_MODES,
  REVIEW_VIEW_TIMINGS,
  type PromptLanguage,
  type ReviewViewTiming,
  type ReviewViewTimingScopeMode,
  type ReviewViewScopeMode,
  type ReviewViewSystemMode,
  type ReviewViewIgnoreRule,
  type ReviewViewIgnoreRulePreviewTarget,
} from "@ci-agent/shared";
import { InMemoryProfileEmbeddingStore, type ProfileEmbeddingStore } from "./store-profile-embeddings.ts";
import { InMemoryDependencyTables, type DependencyStore } from "./store-dependency-tables.ts";
import type { FindingOutcomeRecord, ProfileBackfillRecord, ProfileHarvestStateRecord, ProfileRule, ProfileScope, ProfileSettings } from "@ci-agent/shared";
import { DEFAULT_PROFILE_SETTINGS, PROFILE_SYSTEM_TRIGGERS, REVIEW_RE_REQUESTED_RERUN_REASON, defaultProfileHarvestState } from "@ci-agent/shared";
import { aggregateAutoFixPayload, type AutoFixSourceSummary } from "./auto-fix-payload.ts";
import {
  profileContentChanged,
  PROFILE_HARVEST_TOKENS_SETTLED_KEY,
  type FindingOutcomeInput,
  type ProfileBackfillCreateInput,
  type ProfileBackfillGuard,
  type ProfileBackfillPatch,
  type ProfileHarvestStatePatch,
  type ProfileRuleCreateInput,
  type ProfileRuleEvidenceInput,
  type ProfileRuleGuard,
  type ProfileRuleUpdate,
  type ProfileRuleUpdateResult,
  type ProfileRuleStatsEntry,
  type ProfileRuleUsage,
  type ProfileSettingsPatch,
} from "./store-profile-records.ts";
import { runnerContextReuseFromPayload } from "./context-reuse.ts";
import { providerResolvedFromTask } from "./provider-config.ts";
import { isAgentName } from "./default-agent.ts";
import { assertAgentModelChoice } from "./model-selection.ts";
import { REVIEW_TRIGGERS, TRIGGER_TRAITS, triggerTraits } from "./trigger-traits.ts";
import {
  DELETED_NAME_RESERVATION_MS,
  SkillSourceConflictError,
  type CreateSkillSourceInput,
  type SkillBindingInput,
  type SkillBindingRecord,
  type SkillBindingScope,
  type SkillImportRecord,
  type SkillImportScope,
  type SkillSourcePatch,
  type SkillSourceRecord,
} from "./skills/types.ts";

export interface CreateTaskInput {
  trigger: TriggerType;
  project: ProjectRef;
  mergeRequest?: MergeRequestRef;
  issue?: IssueRef;
  agent: AgentName;
  command?: SlashCommand;
  payload: unknown;
  triggerActor?: ActorIdentity;
  approvalActor?: ActorIdentity;
  dedupeSuffix?: string;
  /** A GitLab note verified by the ordinary Docker /ask webhook. */
  verifiedDockerAskNoteId?: number;
  /** Reuse a retained task with the same key even after it reaches a terminal state. */
  dedupeAcrossStatuses?: boolean;
  headSha?: string;
  /** A replacement review after a push must not preempt a newer webhook. */
  onlyIfHeadSha?: string;
  lastReviewedSha?: string;
  processAfter?: string;
  rerunReason?: string;
  /** Only a retry or a verified follow-up may carry a first-run choice into a new row. */
  retryPromptLanguage?: PromptLanguage;
  /** A retry may retain a browser restriction, never a grant. */
  retryReviewBrowserOff?: boolean;
  lifecycleEventTime?: string;
  /**
   * Whether this delivery may REOPEN a CLOSED lifecycle. Defaults to true when
   * absent, so only a producer that has seen the payload can withhold it.
   * Set from lifecycleReopenEligibleFromPayload (apps/server/src/http/task-enqueue.ts),
   * which documents why `action: "open"` is the one shape that must not reopen.
   */
  lifecycleReopenEligible?: boolean;
  generation?: number;
  containerId?: string;
  workspacePath?: string;
  statusNoteId?: string;
  /**
   * Creates the row ALREADY in this terminal state instead of `PENDING` (#82
   * P2-2). The launch gate's credential-denial record must never exist as
   * `PENDING` even momentarily: `listRecoverableProcessTasks` returns every
   * `PENDING` task unconditionally, so the 60s reclaim sweep would enqueue a
   * task that was rejected precisely because no credential is available — and
   * its payload has no webhook body to run on.
   *
   * A terminal input never competes for merge-request write exclusivity (it
   * writes nothing), and it dedupes against a same-key task in ANY state so a
   * redelivery after a restart collides with the record it already produced.
   */
  terminalStatus?: Extract<Task["status"], "BLOCKED_CREDENTIAL_SCOPE">;
  /** Only meaningful together with `terminalStatus`. */
  errorMessage?: string;
  /**
   * Seeds the row as "a terminal status note still owes GitLab a write", so a
   * note that fails right after creation is picked up by the existing
   * `needsTerminalStatusNoteRecovery` sweep rather than being lost. The writer
   * clears it once the note lands.
   */
  statusNoteState?: Extract<Task["statusNoteState"], "CREATING">;
}

export interface CreateTaskResult {
  task: Task;
  created: boolean;
  conflict?: boolean;
  /** A previous delivery of this GitLab comment already reserved its task. */
  noteReplay?: boolean;
}

export interface MergeRequestLifecycle {
  key: string;
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  generationStartedAt: string;
  containerId: string;
  workspacePath: string;
  headSha?: string;
  lastReviewedSha?: string;
  activeTaskId?: string;
  activeHeadSha?: string;
  pendingTaskId?: string;
  pendingHeadSha?: string;
  /** Credential the container was started with; absent until the rollout writes it. */
  credentialId?: string;
  status: "OPEN" | "CLOSED";
  closedAt?: string;
  updatedAt: string;
}

export interface ReserveMergeRequestReviewTaskResult {
  task?: Pick<Task, "id" | "headSha" | "status">;
  enqueueTaskId?: string;
  status: "enqueue" | "pending_latest_head" | "ignored";
  reason?: "head_sha_already_active" | "head_sha_already_reviewed" | "merge_request_closed" | "stale_lifecycle_generation";
  /**
   * Set when this reservation interrupted an automatic review still RUNNING
   * on an older head: that task is already SUPERSEDED (same transaction), and
   * the caller stops its runner and writes its status note.
   */
  preemptedTaskId?: string;
}

/** errorMessage of an automatic review interrupted by a newer MR head. */
export const PREEMPTED_BY_NEWER_HEAD_MESSAGE = "Superseded by newer merge request head";

/**
 * A head change takes the lifecycle slot from an automatic review
 * (MR_ASSIGNED_REVIEW / MR_UPDATED_REVIEW) still bound to an older, known head,
 * whether it is RUNNING (interrupted) or still queued (superseded unrun). The
 * other categories a head change interrupts (/review, fixes, views) live
 * outside the lifecycle slot; see head-change.ts.
 */
export function preemptsAutomaticReviewOnHeadChange(
  active: { status: string; trigger: TriggerType },
  activeHeadSha: string | null | undefined,
  headSha: string,
): boolean {
  return (active.status === "RUNNING" || active.status === "PENDING") &&
    (active.trigger === "MR_ASSIGNED_REVIEW" || active.trigger === "MR_UPDATED_REVIEW") &&
    Boolean(activeHeadSha) &&
    activeHeadSha !== headSha;
}

export interface FinalizeMergeRequestReviewTaskInput {
  taskId: string;
  status: "COMPLETED" | "FAILED" | "BLOCKED_AUTH" | "BLOCKED_CREDENTIAL_SCOPE";
  completedAt: string;
  errorMessage?: string;
  runOwner?: string;
}

export interface FinalizeMergeRequestReviewTaskResult {
  task: Pick<Task, "id" | "status">;
  shouldReport: boolean;
  followUpTaskId?: string;
}

export interface CancelMergeRequestReviewTaskInput {
  taskId: string;
  completedAt: string;
  errorMessage?: string;
}

export interface CancelMergeRequestReviewTaskResult {
  task: Pick<Task, "id" | "status">;
  cancelled: boolean;
  followUpTaskId?: string;
}

export interface ClaimProcessTaskInput {
  taskId: string;
  runOwner: string;
  claimUntil: string;
  workerPhase: WorkerPhase;
  preserveDockerRetainedPhase?: boolean;
  /** Agent dispatch only. Lanes have no runner selection. */
  substrateReview?: boolean;
  /** Set only by the deployment's agent worker. Recovery never waits for its own slot. */
  projectCapacity?: ProjectCapacity;
  promptLanguage?: PromptLanguage;
  reviewBrowserOff?: boolean;
  addonVersion?: AddonVersionPin;
  now: string;
}

function withPromptPreferences(payload: unknown, taskId: string, value?: PromptLanguage, browserOff?: boolean) {
  if (!value && !browserOff) return payload;
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { webhook: payload };
  return { ...record, ...(value && { taskPromptLanguage: { taskId, value } }),
    ...(browserOff && { reviewBrowserOffTaskId: taskId }) };
}

export function newTaskIdentity(input: CreateTaskInput) {
  const id = randomUUID();
  let payload = withPromptPreferences(input.payload, id, input.retryPromptLanguage, input.retryReviewBrowserOff);
  if (payload && typeof payload === "object" && !Array.isArray(payload) && "taskBranchReadback" in payload) {
    const { taskBranchReadback: _receipt, ...rest } = payload;
    payload = rest;
  }
  return { id, payload };
}

// Read the current payload under the same lock as the lease. A stale claimant
// must not change an expired RUNNING task from Docker to Substrate or vice versa.
export function processClaimRoute(
  input: ClaimProcessTaskInput,
  { status, startedAt }: { status: string; startedAt?: string | Date | null },
  payload: unknown,
): { payload?: unknown; processAfter?: undefined } | undefined {
  if (input.substrateReview === undefined) return {};
  const pinned = isPinnedSubstrateReview({ payload });
  if (pinned !== input.substrateReview && (pinned || status !== "PENDING" || savedRunnerRoute({ payload }))) return undefined;
  const newRoute = input.substrateReview && status === "PENDING";
  const newLanguage = taskPromptLanguage({ id: input.taskId, payload }) ? undefined : input.promptLanguage;
  // A busy workspace can return an already claimed, pre-pilot review to PENDING.
  const newVersion = status === "PENDING" && !startedAt && input.addonVersion && !taskAddonVersion({ id: input.taskId, payload });
  const wasWaiting = payload && typeof payload === "object" && Object.hasOwn(payload, PROJECT_CAPACITY_WAIT_KEY);
  if (!newRoute && !newLanguage && !wasWaiting && !input.reviewBrowserOff && !newVersion) return {};
  const resumed = wasWaiting ? { processAfter: undefined } : {};
  if (wasWaiting) {
    const cleaned = { ...payload as Record<string, unknown> };
    delete cleaned[PROJECT_CAPACITY_WAIT_KEY];
    payload = cleaned;
  }
  payload = withPromptPreferences(payload, input.taskId, newLanguage, input.reviewBrowserOff);
  if (newVersion) {
    const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { webhook: payload };
    payload = { ...record, addonVersion: input.addonVersion };
  }
  if (!newRoute) return { payload, ...resumed };
  const nativePayload = payloadWithSubstrateReview(payload);
  delete nativePayload[SUBSTRATE_WORKER_WAIT_KEY];
  delete nativePayload.substrateVisualVerification;
  delete nativePayload.substrateVisualVerificationTrigger;
  return { payload: nativePayload, ...resumed };
}

// MR plans and write commands copy Docker's retained location before the
// Worker picks a route. Detach only that exact copy on the first native claim.
// Leave the lifecycle intact for Docker reconnection and eventual cleanup.
export function nativeMrClaimWorkspace(task: Task, lifecycle: MergeRequestLifecycle) {
  if (task.status !== "PENDING" || task.startedAt || task.runnerExecution || isPinnedSubstrateReview(task)
    || !isMergeRequestPlanOrWritingTask(task)
    || lifecycle.status !== "OPEN" || lifecycle.generation !== task.generation
    || !task.containerId || task.containerId !== lifecycle.containerId
    || !task.workspacePath || task.workspacePath !== lifecycle.workspacePath) return {};
  return { containerId: "", workspacePath: "" };
}

export interface ApplyRetentionInput {
  terminalTaskCompletedBefore: string;
  closedLifecycleClosedBefore: string;
  closedSessionExpiredBefore: string;
  /**
   * Prompt block text older than this is dropped, independent of whether its
   * task is still retained. Prompt text is the most sensitive thing the system
   * stores, so it does not inherit the task's much longer TTL.
   */
  promptTextCreatedBefore: string;
  maxLogsPerTask: number;
  /**
   * Optional so the ~15 existing `applyRetention({...})` literals across the
   * test suite keep compiling. Omitted means "skip the proxy-token sweep".
   */
  proxyTaskTokenExpiredBefore?: string;
  /**
   * CLOSED review views whose `closedAt` is older than this are deleted, with
   * their viewer state (or become `EXPIRED` tombstones, §18.3.1). Optional for the same reason as above; omitted means
   * "skip the review-view sweep".
   */
  closedReviewViewClosedBefore?: string;
  /**
   * `FindingOutcome` rows decided before this are deleted (project-profile
   * design §3.4: 365 days). Optional like the cutoffs above; omitted skips it.
   */
  findingOutcomeDecidedBefore?: string;
}

export interface RetentionSweepResult {
  terminalTasksDeleted: number;
  closedLifecyclesDeleted: number;
  logsDeleted: number;
  sessionsDeleted: number;
  skillSnapshotsDeleted: number;
  promptBlocksDeleted: number;
  /** Absent (no cutoff given, or a store that never sweeps them) reads as 0. */
  proxyTaskTokensDeleted?: number;
  /** Absent reads as 0, like `proxyTaskTokensDeleted`. Tombstones deleted with their lifecycle count here. */
  reviewViewsDeleted?: number;
  /** §18.3.1: aged-out views of an older generation that were turned into tombstones. */
  reviewViewsExpired?: number;
  /** Absent (no cutoff given) reads as 0. */
  findingOutcomesDeleted?: number;
}

export type ProxyTaskTokenFilter = { taskId: string; sessionId?: string } | { credentialId: string } | { tokenHash: string };
// ---- Review views (docs/design/review-view-design.md §5) ----

/**
 * One row of `ReviewView`. Keyed for dedupe by
 * `(projectId, mergeRequestIid, generation, headSha)`: a manual regenerate
 * rewrites the same row instead of adding one.
 */
export interface ReviewViewRecord {
  id: string;
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  headSha: string;
  baseSha: string;
  startSha: string;
  /** No foreign key: task retention and the view's lifecycle are independent. */
  reviewTaskId: string;
  viewTaskId?: string;
  status: ReviewViewStatus;
  statusReason?: string;
  schemaVersion: number;
  diff?: DiffSnapshot;
  view?: NormalizedReviewView;
  validation?: ValidationReport;
  findingDiscussions?: ReviewViewFindingDiscussion[];
  stats?: ReviewViewStats;
  /** §13.2 batch progress while GENERATING; written by the batch runner (S2). */
  progress?: ReviewViewProgress;
  /** §16: the READY view this one was recomputed from incrementally. */
  baselineViewId?: string;
  /** §20.8: first opened by anyone with access; absent = never (or before tracking). */
  firstOpenedAt?: string;
  /** GitLab user id of that first opener; absent without OAuth. */
  firstOpenedByUserId?: number;
  /** §20.3: what started the latest generation; absent on rows from before tracking. */
  generationTrigger?: ReviewViewGenerationTrigger;
  /** §20.4: the row was (also) created to be generated on its first open; never cleared. */
  deferredAt?: string;
  createdAt: string;
  readyAt?: string;
  supersededAt?: string;
  closedAt?: string;
  updatedAt: string;
}

// ---- Webhook inbox (docs/operations/webhook-inbox.md) ----

/**
 * PENDING waits for `nextAttemptAt`; REPLAYING is leased until `claimUntil`;
 * SUCCEEDED and FAILED are final (FAILED = the replay budget ran out).
 */
export type WebhookInboxStatus = "PENDING" | "REPLAYING" | "SUCCEEDED" | "FAILED";

export interface WebhookInboxEntry {
  id: string;
  status: WebhookInboxStatus;
  /** GitLab `object_kind`; verified notes use the inbox verification marker. */
  eventKind: string;
  projectId?: number;
  mergeRequestIid?: number;
  issueIid?: number;
  payload: unknown;
  /** Replays run so far; the original delivery is not counted. */
  attempts: number;
  nextAttemptAt: string;
  claimUntil?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface EnqueueWebhookInboxInput {
  eventKind: string;
  projectId?: number;
  mergeRequestIid?: number;
  issueIid?: number;
  payload: unknown;
  lastError: string;
  nextAttemptAt: string;
}

export interface ClaimWebhookInboxInput {
  now: string;
  claimUntil: string;
  limit: number;
}

/** Ends the lease of a REPLAYING row; a row no longer REPLAYING is left alone. */
export interface SettleWebhookInboxInput {
  id: string;
  status: Exclude<WebhookInboxStatus, "REPLAYING">;
  attempts: number;
  nextAttemptAt?: string;
  lastError?: string;
  completedAt?: string;
}

export interface CreateReviewViewInput {
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  headSha: string;
  baseSha: string;
  startSha: string;
  reviewTaskId: string;
  /** §20.4: `DEFERRED` also stamps `deferredAt`. */
  status: Extract<ReviewViewStatus, "GENERATING" | "SKIPPED" | "DEFERRED">;
  statusReason?: string;
  stats?: ReviewViewStats;
}

export interface CreateReviewViewResult {
  view: ReviewViewRecord;
  /** False when a row with the same dedupe key already existed; that row is returned unchanged. */
  created: boolean;
}

/** `null` clears a column; an absent key leaves it alone. */
/** §20.8: what the usage statistics need of a view, without its content. */
export interface ReviewViewOpenState {
  id: string;
  status: ReviewViewStatus;
  firstOpenedAt?: string;
  generationTrigger?: ReviewViewGenerationTrigger;
}

/** §20.6.1: one finished view, for the estimate. */
export interface ReviewViewReadyTiming {
  viewTaskId: string;
  readyAt: string;
  changedLines: number;
}

/** §20.8: a row that was created DEFERRED. */
export interface DeferredReviewViewState {
  id: string;
  projectId: number;
  reviewTaskId: string;
  status: ReviewViewStatus;
  /** Absent while it never got a task: it was never generated. */
  viewTaskId?: string;
  deferredAt: string;
}

export interface ReviewViewPatch {
  /** Clear the old index atomically when opening a new generation of the same view. */
  clearHoverIndex?: boolean;
  /** §16.7.1: a same-head re-review takes over a row its predecessor's view was interrupted on. */
  reviewTaskId?: string;
  baseSha?: string;
  startSha?: string;
  status?: ReviewViewStatus;
  statusReason?: string | null;
  viewTaskId?: string | null;
  diff?: DiffSnapshot | null;
  view?: NormalizedReviewView | null;
  validation?: ValidationReport | null;
  findingDiscussions?: ReviewViewFindingDiscussion[] | null;
  stats?: ReviewViewStats | null;
  progress?: ReviewViewProgress | null;
  baselineViewId?: string | null;
  generationTrigger?: ReviewViewGenerationTrigger | null;
  deferredAt?: string | null;
  readyAt?: string | null;
  supersededAt?: string | null;
  closedAt?: string | null;
}

/**
 * Compare-and-set condition for `updateReviewView`. Every given field must
 * match for the patch to apply; `viewTaskId: null` means "no view task yet".
 */
export interface ReviewViewUpdateGuard {
  statuses?: readonly ReviewViewStatus[];
  viewTaskId?: string | null;
  /** §20.5: the row must still point at this review (a same-head re-review may have taken it over). */
  reviewTaskId?: string;
}

export interface SupersedeReviewViewsInput {
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  /** The head of the view that just became READY; its own row is never touched. */
  currentHeadSha: string;
  supersededAt: string;
}

/** `listReviewViewPreviewTargets`: at most one of `projectId` / `groupPath`; neither = every project. */
export interface ReviewViewPreviewTargetFilter {
  projectId?: number;
  /** Projects whose path is under this group (`a/b` → `a/b/…`). */
  groupPath?: string;
  limit: number;
}

/** `listReviewViews`: the views of one lifecycle, optionally narrowed by status and head. */
export interface ListReviewViewsFilter {
  projectId: number;
  mergeRequestIid: number;
  /** `"all"`: every generation of the MR (§18.3.2's segmented version list). */
  generation: number | "all";
  statuses?: readonly ReviewViewStatus[];
  /** Leaves out the rows of this head. */
  excludeHeadSha?: string;
}

export interface CloseReviewViewsInput {
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  closedAt: string;
}

/** Statuses `closeReviewViews` turns into CLOSED (§5.2). */
export const CLOSABLE_REVIEW_VIEW_STATUSES: readonly ReviewViewStatus[] = ["GENERATING", "READY", "FAILED", "SUPERSEDED", "DEFERRED"];

/** §20.4: what a DEFERRED row says once the MR ends before anyone opened it. */
export const DEFERRED_CLOSED_REASON = "MR 已结束，视图从未被打开，未生成。";

/**
 * §18.8.3「只服务当前视图」: the statuses of the latest view of an OPEN
 * lifecycle, the only views that get (and keep) a hover index. A view that
 * turns SUPERSEDED or CLOSED loses its index at the transition; FAILED,
 * SKIPPED and deleted views never get one written.
 */
export const HOVER_REVIEW_VIEW_STATUSES: readonly ReviewViewStatus[] = ["GENERATING", "READY"];
/** The historical statuses whose hover index is deleted (§18.8.3). */
export const HISTORICAL_REVIEW_VIEW_STATUSES: readonly ReviewViewStatus[] = ["SUPERSEDED", "CLOSED"];

/**
 * One row of `ReviewViewComparison` (review-view-design §15.3): two views of
 * one lifecycle, compared automatically inside the newer view's task
 * (`auto`) or explained on request (`manual`). Unique per
 * `(fromViewId, toViewId, kind)`; deleted with either view.
 */
export interface ReviewViewComparisonRecord {
  id: string;
  projectId: number;
  mergeRequestIid: number;
  fromViewId: string;
  toViewId: string;
  kind: ReviewViewComparisonKind;
  status: ReviewViewComparisonStatus;
  statusReason?: string;
  /** manual: the MR_REVIEW_VIEW_COMPARE task; auto: the view task. */
  taskId?: string;
  /** manual: who asked for the explanation. */
  triggeredByUserId?: number;
  tokens?: number;
  /** auto: `ReviewViewAutoComparisonContent`; manual: `ReviewViewCompareExplanation`. */
  content?: unknown;
  validation?: ValidationReport;
  createdAt: string;
  readyAt?: string;
  closedAt?: string;
  updatedAt: string;
}

export interface CreateReviewViewComparisonInput {
  projectId: number;
  mergeRequestIid: number;
  fromViewId: string;
  toViewId: string;
  kind: ReviewViewComparisonKind;
  status: Extract<ReviewViewComparisonStatus, "GENERATING" | "READY" | "FAILED">;
  statusReason?: string;
  taskId?: string;
  triggeredByUserId?: number;
}

/** `null` clears a column; an absent key leaves it alone. */
export interface ReviewViewComparisonPatch {
  status?: ReviewViewComparisonStatus;
  statusReason?: string | null;
  taskId?: string | null;
  triggeredByUserId?: number | null;
  tokens?: number | null;
  content?: unknown | null;
  validation?: ValidationReport | null;
  readyAt?: string | null;
  closedAt?: string | null;
}

/** Compare-and-set condition for `updateReviewViewComparison`; `taskId: null` means "no task yet". */
export interface ReviewViewComparisonGuard {
  statuses?: readonly ReviewViewComparisonStatus[];
  taskId?: string | null;
  liveRunOwner?: string;
}

/** `listReviewViewComparisons`: newest first by `createdAt`. */
export interface ListReviewViewComparisonsFilter {
  projectId?: number;
  mergeRequestIid?: number;
  fromViewId?: string;
  toViewId?: string;
  kind?: ReviewViewComparisonKind;
  statuses?: readonly ReviewViewComparisonStatus[];
  /** Only rows whose `tokens` is recorded. */
  withTokens?: boolean;
  limit?: number;
}

/**
 * §18.8.18 what the stored table says about one definition: its set, why it
 * was left out, or `missing` (the pass never queued it), plus what was searched.
 */
export type ReviewViewHoverReferenceLookup =
  | { kind: "set"; set: ReviewViewHoverReferenceSet; scope?: string[] }
  | { kind: "skipped"; reason: ReviewViewHoverReferenceSkip; scope?: string[] }
  | { kind: "missing"; scope?: string[] };

export function referenceLookup(table: ReviewViewHoverReferenceTable, key: string): ReviewViewHoverReferenceLookup {
  const scope = table.scope?.length ? { scope: [...table.scope] } : {};
  if (table.sets && Object.hasOwn(table.sets, key)) return { kind: "set", set: structuredClone(table.sets[key]!), ...scope };
  if (table.skipped && Object.hasOwn(table.skipped, key)) return { kind: "skipped", reason: table.skipped[key]!, ...scope };
  return { kind: "missing", ...scope };
}

/** Statuses `closeReviewViews` turns into CLOSED along with the views. */
/** §19.3.2 a comparison diff of one view. */
export type ReviewViewDiffStatus = "PENDING" | "READY" | "FAILED";

export interface ReviewViewDiffRecord {
  viewId: string;
  /** `range:<fromSha>..<toSha>`. */
  key: string;
  fromSha: string;
  toSha: string;
  status: ReviewViewDiffStatus;
  error: string | null;
  diff: DiffSnapshot | null;
  map: ReviewViewDiffLineMap | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveReviewViewDiffInput {
  viewId: string;
  key: string;
  fromSha: string;
  toSha: string;
  status: ReviewViewDiffStatus;
  error?: string | null;
  diff?: DiffSnapshot | null;
  map?: ReviewViewDiffLineMap | null;
}

/** `saveReviewViewHover` (§18.8.3). */
export interface SaveReviewViewHoverInput {
  status: ReviewViewHoverStatus;
  /** `updatedAt` comes from the row. */
  summary: Omit<ReviewViewHoverSummary, "updatedAt">;
  /** Keyed by fileId. Given → every stored slice of the view is replaced; absent → slices untouched. */
  files?: Record<string, ReviewViewHoverFile>;
  /**
   * §18.8.14 dependency snippets, keyed by `def.snippet`. Given → stored;
   * absent → cleared when `files` is given (they belong to the slices),
   * untouched otherwise.
   */
  snippets?: Record<string, ReviewViewHoverSnippet>;
  /** §18.8.18 the references pass; same rule as `snippets` (they belong to the slices). */
  references?: ReviewViewHoverReferenceTable;
  /** §18.8.21 component documentation pages, keyed by doc key; same rule as `snippets`. */
  docs?: Record<string, ReviewViewComponentDoc>;
}

export const CLOSABLE_REVIEW_VIEW_COMPARISON_STATUSES: readonly ReviewViewComparisonStatus[] = ["GENERATING", "READY", "FAILED"];

export interface ProxyTaskTokenRecord {
  sessionId?: string;
  gitlabUserId?: number;
  tokenHash: string;
  taskId: string;
  credentialId: string;
  containerId?: string;
  expiresAt: string;
  revokedAt?: string;
  createdAt: string;
}

export interface CreateProxyTaskTokenInput {
  sessionId?: string;
  gitlabUserId?: number;
  tokenHash: string;
  taskId: string;
  credentialId: string;
  containerId?: string;
  expiresAt: string;
}

/** Rows actually rewritten per table. Zero everywhere means nothing matched. */
export interface RedactStoredTaskTextResult {
  logs: number;
  promptBlocks: number;
  contextSnapshots: number;
  /**
   * Whether the log scan stopped early — because it hit its row ceiling, or
   * because it hit the ceiling on rows it is willing to rewrite in one sweep.
   *
   * Reported rather than swallowed: past that point a token that first appeared
   * mid-run stays in plain text, and an operator who cannot tell a completed
   * sweep from a truncated one will assume the former.
   */
  logScanTruncated?: boolean;
}

/**
 * Whether a post-run sweep can change anything.
 *
 * `rewrites`, not `active`: a redactor carrying the pattern fallback holds no
 * value, so an `active` check would skip exactly the case the fallback exists
 * for.
 */
export function redactStoredTaskTextIsNoop(
  redactors: { text: SecretRedactor; snapshot: SecretRedactor },
): boolean {
  return !redactors.text.rewrites && !redactors.snapshot.rewrites;
}

/** Match the resumed counters to the same thread in the existing usage ledger. */
export interface CodexUsageReceipt {
  task: Task;
  source: string;
  credentialId: string;
  gateway?: string;
  target: string;
  boundTaskId: string;
  totals: AgentTokenUsageTotals;
}

/** Old Codex frames without total_tokens included reasoning twice. Compare on
 * both known bases, but use the native input + output for the new delta. */
export function codexReceiptCounters({ totals }: CodexUsageReceipt): AgentTokenUsageTotals[] {
  const { inputTokens, outputTokens, cachedInputTokens, totalTokens, reasoningOutputTokens } = totals;
  const counts = { inputTokens, outputTokens, cachedInputTokens, totalTokens };
  return reasoningOutputTokens ? [counts, { ...counts, totalTokens: totalTokens + reasoningOutputTokens }] : [counts];
}

export interface TokenUsageEvent extends AgentTokenUsageTotals {
  id: string;
  logId: string;
  frameIndex: number;
  taskId: string;
  // Immutable GitLab project id — the authority for access checks. Optional
  // only for events ingested before the column existed.
  projectId?: number;
  projectPath: string;
  source?: string;
  model?: string;
  agent?: string;
  triggerActorUsername?: string;
  /** Available only in credential-scoped queries. */
  credentialId?: string;
  usageActorGitlabUserId?: number;
  /** Optional breakdown, e.g. review comparison, profile embedding or plan questions. */
  phase?: string;
  timestamp: string;
}

/** Ledger increments have no transcript position or reliable per-turn attribution. */
export function taskUsageSample(event: TokenUsageEvent): AgentTokenUsageSample {
  const { timestamp, inputTokens, outputTokens, cachedInputTokens, totalTokens } = event;
  return { timestamp, label: "执行账本", inputTokens, outputTokens, cachedInputTokens, totalTokens };
}

export interface OpenMergeRequestSession {
  task: Task;
  session: AgentSession;
}

export interface CreateSessionContext {
  containerId?: string;
  workspacePath?: string;
  /** Server-derived OAuth owner; never taken from a request body. */
  owner?: { gitlabUserId: number; gitlabUsername: string };
  /** Native review source, rechecked under the task lock when opening. */
  substrateSource?: { headSha: string; generation: number };
  /** The retained Docker workspace and revision must still belong to the selected task. */
  dockerSource?: { headSha: string; generation: number; containerId: string };
  /** An idempotent open must not silently turn a concurrent close into a reopen. */
  expectedOpenSessionId?: string;
}

export class SessionActionError extends Error {
  constructor(readonly reason: string, readonly statusCode: number, message: string) {
    super(message);
    this.name = "SessionActionError";
  }
}

export interface GitLabUserCredential {
  gitlabUserId: number;
  username: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  profileUrl?: string;
  encryptedAccessToken: string;
  encryptedRefreshToken: string;
  accessTokenExpiresAt: string;
  scopes: string[];
  selectorHash: string;
}

// ---- Agent credential scope (#82): domain types, errors and helpers ----

export type CredentialMethod =
  | "apikey"
  | "oauth"
  | "copilot"
  | "openai_responses"
  | "openai_chat"
  | "anthropic_messages"
  | "openai_chat_as_anthropic";
export type CredentialTargetKind = "project" | "group" | "system";

export interface AgentCredentialRecord {
  quota?: import("@ci-agent/shared").CredentialQuota;
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
  id: string;
  /** Present only for runner-native (`apikey` / `oauth`) credentials. */
  agent?: AgentName;
  addonServiceId?: string;
  addonLoginMethod?: string;
  method: CredentialMethod;
  label: string;
  ownerGitlabUserId: number;
  ownerUsername: string;
  storageDir?: string;
  /** Remote provider secret: AES-256-GCM ciphertext. Never present in a `CredentialSummary`. */
  encryptedMaterial?: Uint8Array;
  fingerprint?: string;
  verifiedOk?: boolean;
  verifiedAt?: string;
  verificationCode?: string;
  disabledReason?: string;
  createdAt: string;
  updatedAt: string;
}

/** Outbound projection: no secret material, no verification detail. */
export interface CredentialSummary {
  id: string;
  agent?: AgentName;
  method: CredentialMethod;
  label: string;
  ownerGitlabUserId: number;
  ownerUsername: string;
  verifiedOk?: boolean;
  disabledReason?: string;
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
}

export interface CredentialBindingRecord {
  projectFallback?: boolean;
  fallbackIds?: string[];
  suspendedFor?: string[];
  id: string;
  credentialId: string;
  /** Runner slot selected by this binding. Absent only on pre-migration rows. */
  runnerAgent?: AgentName;
  /** Provider model slot overrides for this runner binding. Empty/absent uses provider defaults. */
  modelMapping?: Record<string, string>;
  targetKind: CredentialTargetKind;
  /** Always absent for the `system` scope. */
  targetRef?: string;
  targetLabel?: string;
  boundByUserId: number;
  boundAt: string;
}

/** Joined shape so the API layer never has to fan out per binding. */
export interface CredentialBindingWithCredential extends CredentialBindingRecord {
  exhausted?: boolean;
  quota?: import("@ci-agent/shared").CredentialQuota;
  credential: CredentialSummary & Pick<AgentCredentialRecord, "addonServiceId" | "addonLoginMethod">;
}

export type CreateCredentialInput =
  Omit<AgentCredentialRecord, "id" | "createdAt" | "updatedAt"> & { id?: string };

/**
 * Three-state patch: a missing key or `undefined` leaves the column alone,
 * an explicit `null` clears it. Clearing is what re-enabling an
 * `owner_blocked` credential and re-running verification depend on.
 */
export type UpdateCredentialPatch = {
  quota?: import("@ci-agent/shared").CredentialQuota | null;
  reserveQuotaPercent?: number | null;
  reserveQuotaWeeklyPercent?: number | null;
  label?: string;
  /**
   * Owner is the one pair of columns with no `null` form: both are NOT NULL and
   * a credential must always have someone accountable for it, so ownership can
   * only be handed over, never cleared.
   */
  ownerGitlabUserId?: number;
  ownerUsername?: string;
  storageDir?: string | null;
  encryptedMaterial?: Uint8Array | null;
  fingerprint?: string | null;
  verifiedOk?: boolean | null;
  verifiedAt?: string | null;
  verificationCode?: string | null;
  disabledReason?: string | null;
};

export type CredentialUpdateGuard = Pick<AgentCredentialRecord,
  "ownerGitlabUserId" | "ownerUsername" | "agent" | "method" | "storageDir" | "fingerprint" | "disabledReason">;

export type CreateCredentialBindingInput =
  Omit<CredentialBindingRecord, "id" | "boundAt"> & { id?: string; boundAt?: string; resumeId?: string };

export interface CredentialBindingTarget {
  targetKind: CredentialTargetKind;
  targetRef?: string;
}

/** Store-level invariant violation (bad agent/method combo, empty targetRef). */
export class CredentialInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialInputError";
  }
}

/** The same credential is already bound to the same target. */
export class CredentialBindingConflictError extends Error {
  constructor(readonly credentialId: string, readonly target: CredentialBindingTarget) {
    super(
      `credential ${credentialId} is already bound to ${target.targetKind}:${target.targetRef ?? "system"}`,
    );
    this.name = "CredentialBindingConflictError";
  }
}

export function assertCredentialAgentMethod(method: CredentialMethod, agent: AgentName | undefined): void {
  if (
    method === "copilot" || method === "openai_responses" || method === "openai_chat"
    || method === "anthropic_messages" || method === "openai_chat_as_anthropic"
  ) {
    if (agent !== undefined) {
      throw new CredentialInputError("remote provider credentials must not carry an agent");
    }
    return;
  }
  if (agent === undefined) {
    throw new CredentialInputError(`${method} credentials require an agent`);
  }
}

/**
 * Returns the normalized `targetRef` for a scope: `undefined` for `system`,
 * the trimmed value otherwise.
 *
 * A blank non-system `targetRef` must never reach a query: Prisma treats
 * `where: { targetRef: undefined }` as "no condition", which would silently
 * widen the lookup to every binding of that kind — a cross-group credential
 * leak.
 */
export function normalizeCredentialTargetRef(
  targetKind: CredentialTargetKind,
  targetRef: string | undefined,
): string | undefined {
  if (targetKind === "system") return undefined;
  const trimmed = targetRef?.trim();
  if (!trimmed) {
    throw new CredentialInputError(`${targetKind} bindings require a non-empty targetRef`);
  }
  return trimmed;
}

/**
 * Normalizes a caller-supplied ISO timestamp to UTC.
 *
 * `PrismaTaskStore` round-trips these columns through `Date`, so a value with
 * an offset (`...+08:00`) comes back as UTC. `InMemoryStore` keeps strings
 * verbatim, and binding order is a plain string compare on `boundAt` — without
 * this, an offset timestamp would sort against UTC ones lexically and pick the
 * wrong "latest binding" that §3.2 resolution depends on.
 */
export function normalizeCredentialTimestamp(value: string, field: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new CredentialInputError(`${field} must be a valid ISO timestamp`);
  }
  return parsed.toISOString();
}

export function toCredentialSummary(credential: AgentCredentialRecord): CredentialSummary {
  return {
    id: credential.id,
    ...(credential.agent !== undefined ? { agent: credential.agent } : {}),
    method: credential.method,
    label: credential.label,
    ownerGitlabUserId: credential.ownerGitlabUserId,
    ownerUsername: credential.ownerUsername,
    ...(credential.verifiedOk !== undefined ? { verifiedOk: credential.verifiedOk } : {}),
    ...(credential.disabledReason !== undefined ? { disabledReason: credential.disabledReason } : {}),
    ...(credential.reserveQuotaPercent !== undefined ? { reserveQuotaPercent: credential.reserveQuotaPercent } : {}),
    ...(credential.reserveQuotaWeeklyPercent !== undefined ? { reserveQuotaWeeklyPercent: credential.reserveQuotaWeeklyPercent } : {}),
  };
}

function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function cloneCredential(credential: AgentCredentialRecord): AgentCredentialRecord {
  return {
    ...credential,
    ...(credential.encryptedMaterial ? { encryptedMaterial: Uint8Array.from(credential.encryptedMaterial) } : {}),
  };
}

function cloneCredentialBinding(binding: CredentialBindingRecord): CredentialBindingRecord {
  return {
    ...binding,
    ...(binding.fallbackIds ? { fallbackIds: [...binding.fallbackIds] } : {}),
    ...(binding.suspendedFor ? { suspendedFor: [...binding.suspendedFor] } : {}),
    ...(binding.modelMapping ? { modelMapping: { ...binding.modelMapping } } : {}),
  };
}

function compareCredentials(a: AgentCredentialRecord, b: AgentCredentialRecord): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function compareCredentialBindings(a: CredentialBindingRecord, b: CredentialBindingRecord): number {
  return b.boundAt.localeCompare(a.boundAt) || b.id.localeCompare(a.id);
}

// ---- Scope settings (review-view-design §14.8) ----

/**
 * Per-project switches. Not a run preference: the PUT changes one field
 * rather than replacing the row. A project without a row reads as `defaultProjectSettings`.
 */
export interface ProjectSettingsRecord {
  projectId: number;
  promptLanguage?: PromptLanguage;
  projectPrompt?: string;
  reviewViewMode: ReviewViewScopeMode;
  /** §18.2: this project's own ignore rules. */
  reviewViewIgnoreRules: ReviewViewIgnoreRule[];
  /** Auto-resolve verified bot review threads on a new commit; layered like `reviewViewMode`. */
  reviewAutoResolveMode: ReviewViewScopeMode;
  reviewVisualVerification: boolean | null;
  reviewVisualRules?: VisualRules | null;
  /** §20.2: when this project's views are generated. */
  reviewViewTiming: ReviewViewTimingScopeMode;
  credentialDistribution?: import("@ci-agent/shared").CredentialDistributionMap;
  updatedByUserId?: number;
  /** Absent for a project that never saved a setting. */
  updatedAt?: string;
}

/** A missing key leaves the field alone. */
export interface ProjectSettingsPatch {
  promptLanguage?: PromptLanguage | null;
  projectPrompt?: string | null;
  reviewViewMode?: ReviewViewScopeMode;
  reviewViewIgnoreRules?: ReviewViewIgnoreRule[];
  reviewAutoResolveMode?: ReviewViewScopeMode;
  reviewVisualVerification?: boolean | null;
  reviewVisualRules?: VisualRules | null;
  reviewViewTiming?: ReviewViewTimingScopeMode;
  credentialDistribution?: import("@ci-agent/shared").CredentialDistributionMap | null;
}

export function defaultProjectSettings(projectId: number): ProjectSettingsRecord {
  return { projectId, reviewViewMode: "inherit", reviewViewIgnoreRules: [], reviewAutoResolveMode: "inherit", reviewVisualVerification: null, reviewViewTiming: "inherit" };
}

/** Per-group switches, keyed by the group's full path like a run preference's group scope. */
export interface GroupSettingsRecord {
  groupPath: string;
  promptLanguage?: PromptLanguage;
  reviewViewMode: ReviewViewScopeMode;
  /** §18.2: this group's own ignore rules. */
  reviewViewIgnoreRules: ReviewViewIgnoreRule[];
  reviewAutoResolveMode: ReviewViewScopeMode;
  reviewVisualVerification: boolean | null;
  reviewVisualRules?: VisualRules | null;
  reviewViewTiming: ReviewViewTimingScopeMode;
  credentialDistribution?: import("@ci-agent/shared").CredentialDistributionMap;
  updatedByUserId?: number;
  updatedAt?: string;
}

export interface GroupSettingsPatch {
  promptLanguage?: PromptLanguage | null;
  reviewViewMode?: ReviewViewScopeMode;
  reviewViewIgnoreRules?: ReviewViewIgnoreRule[];
  reviewAutoResolveMode?: ReviewViewScopeMode;
  reviewVisualVerification?: boolean | null;
  reviewVisualRules?: VisualRules | null;
  reviewViewTiming?: ReviewViewTimingScopeMode;
  credentialDistribution?: import("@ci-agent/shared").CredentialDistributionMap | null;
}

export function defaultGroupSettings(groupPath: string): GroupSettingsRecord {
  return { groupPath, reviewViewMode: "inherit", reviewViewIgnoreRules: [], reviewAutoResolveMode: "inherit", reviewVisualVerification: null, reviewViewTiming: "inherit" };
}

/** The deployment-wide switches edited from the console (one row). */
export interface SystemSettingsRecord {
  promptLanguage?: PromptLanguage;
  reviewViewMode: ReviewViewSystemMode;
  /** §18.2: the system's ignore rules. */
  reviewViewIgnoreRules: ReviewViewIgnoreRule[];
  reviewAutoResolveMode: ReviewViewSystemMode;
  reviewVisualVerification: boolean;
  reviewVisualRules?: VisualRules | null;
  /** §20.2: the default timing for every scope that did not choose. */
  reviewViewTiming: ReviewViewTiming;
  updatedByUserId?: number;
  updatedAt?: string;
}

export interface SystemSettingsPatch {
  promptLanguage?: PromptLanguage | null;
  reviewViewMode?: ReviewViewSystemMode;
  reviewViewIgnoreRules?: ReviewViewIgnoreRule[];
  reviewAutoResolveMode?: ReviewViewSystemMode;
  reviewVisualVerification?: boolean;
  reviewVisualRules?: VisualRules | null;
  reviewViewTiming?: ReviewViewTiming;
}

export function defaultSystemSettings(): SystemSettingsRecord {
  return {
    reviewViewMode: DEFAULT_REVIEW_VIEW_SYSTEM_MODE,
    reviewViewIgnoreRules: [],
    reviewAutoResolveMode: DEFAULT_REVIEW_AUTO_RESOLVE_SYSTEM_MODE,
    reviewVisualVerification: false,
    reviewViewTiming: DEFAULT_REVIEW_VIEW_TIMING,
  };
}

/**
 * A stored mode string as the domain type. An unknown value — a row written by
 * a newer build, or by hand — reads as the default rather than failing every
 * review that consults it.
 */
export function parseReviewViewScopeMode(raw: string | null | undefined): ReviewViewScopeMode {
  return (REVIEW_VIEW_SCOPE_MODES as readonly string[]).includes(raw ?? "") ? raw as ReviewViewScopeMode : "inherit";
}

export function parseReviewViewSystemMode(
  raw: string | null | undefined,
  fallback: ReviewViewSystemMode = DEFAULT_REVIEW_VIEW_SYSTEM_MODE,
): ReviewViewSystemMode {
  return (REVIEW_VIEW_SYSTEM_MODES as readonly string[]).includes(raw ?? "")
    ? raw as ReviewViewSystemMode
    : fallback;
}

/** §20.2: an unknown stored timing reads as `inherit` (group / project) or the system default. */
export function parseReviewViewTimingScopeMode(raw: string | null | undefined): ReviewViewTimingScopeMode {
  return (REVIEW_VIEW_TIMING_SCOPE_MODES as readonly string[]).includes(raw ?? "") ? raw as ReviewViewTimingScopeMode : "inherit";
}

export function parseReviewViewTiming(raw: string | null | undefined): ReviewViewTiming {
  return (REVIEW_VIEW_TIMINGS as readonly string[]).includes(raw ?? "") ? raw as ReviewViewTiming : DEFAULT_REVIEW_VIEW_TIMING;
}

export interface TokenUsageEventFilter {
  projectId?: number;
  /** Includes older unattributed frames only for tasks with a matching credential_used audit in the same project. */
  credentialId?: string;
}

export interface TokenUsageCredential {
  credentialId: string;
}

export const PLAN_QUESTION_TOKEN_PHASE = "plan_question";

export interface PlanQuestionUsage extends AgentTokenUsageTotals {
  taskId: string;
  project: ProjectRef;
  credentialId: string;
  usageActorGitlabUserId: number;
  model: string;
  responseId: string;
}

/** Link the charge to the original plan without appending a log or reopening its execution. */
export function planQuestionUsageEvent(usage: PlanQuestionUsage) {
  const { taskId, project, credentialId, responseId, usageActorGitlabUserId, model } = usage;
  const key = createHash("sha256").update(JSON.stringify([taskId, credentialId, responseId])).digest("hex");
  return {
    logId: "plan-question-" + key, frameIndex: 0, taskId, projectId: project.id, projectPath: project.pathWithNamespace,
    phase: PLAN_QUESTION_TOKEN_PHASE, agent: "codex", model, credentialId, usageActorGitlabUserId,
    timestamp: new Date().toISOString(), inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens, totalTokens: usage.totalTokens,
  };
}

export function taskUsageAttribution(
  payload: unknown,
  actor: ActorIdentity | undefined,
  phase: string | undefined,
  usage?: TokenUsageCredential | "backfill",
) {
  // Replaying logs cannot establish which credential was bound when they were produced.
  if (usage === "backfill") return {};
  const credentialId = phase === PROFILE_EMBEDDING_TOKEN_PHASE
    ? usage?.credentialId
    : providerResolvedFromTask({ payload })?.credentialId;
  return credentialId ? { credentialId, usageActorGitlabUserId: actor?.gitlabUserId } : {};
}

// ---- Run preference (#82): domain types, errors and helpers ----

export type RunPreferenceScopeKind = "project" | "group" | "user" | "system";

/**
 * Structurally identical to `ModelSelection` (model-selection.ts) on purpose:
 * the migration source is `models.json` and the injection side already
 * translates `effort` into each CLI's own flag, so storing a second per-agent
 * vocabulary here would mean doing that translation twice — and a dual read
 * whose two sources名字不同 would silently drop whatever the file has.
 */
export type RunPreferencePerAgent = Partial<Record<AgentName, { model?: string; effort?: string }>>;

export interface RunPreferenceRecord {
  id: string;
  scopeKind: RunPreferenceScopeKind;
  /** Absent exactly when `scopeKind === "system"`. */
  scopeRef?: string;
  defaultAgent?: AgentName;
  perAgent?: RunPreferencePerAgent;
  updatedByUserId?: number;
  createdAt: string;
  updatedAt: string;
}

export interface RunPreferenceScope {
  scopeKind: RunPreferenceScopeKind;
  scopeRef?: string;
}

/**
 * Three-state patch, same shape as `UpdateCredentialPatch`: a missing key
 * leaves the field alone, `null` clears it. `perAgent` merges per agent key —
 * an agent set to `null` is removed, `perAgent: null` empties the whole map.
 */
export interface RunPreferencePatch {
  defaultAgent?: AgentName | null;
  perAgent?: Partial<Record<AgentName, { model?: string | null; effort?: string | null } | null>> | null;
}

/** Store-level invariant violation (unknown agent, blank scopeRef, bad model id). */
export class RunPreferenceInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunPreferenceInputError";
  }
}

const RUN_PREFERENCE_SCOPE_KINDS: readonly RunPreferenceScopeKind[] = ["project", "group", "user", "system"];

/**
 * Returns the normalized `scopeRef`: `undefined` for `system`, the trimmed
 * value otherwise. Same reason as `normalizeCredentialTargetRef`: Prisma reads
 * `where: { scopeRef: undefined }` as "no condition", which would widen a
 * project lookup to every row of that kind.
 */
export function normalizeRunPreferenceScopeRef(
  scopeKind: RunPreferenceScopeKind,
  scopeRef: string | undefined,
): string | undefined {
  if (!RUN_PREFERENCE_SCOPE_KINDS.includes(scopeKind)) {
    throw new RunPreferenceInputError(`unknown run preference scope kind: ${scopeKind}`);
  }
  if (scopeKind === "system") return undefined;
  const trimmed = scopeRef?.trim();
  if (!trimmed) {
    throw new RunPreferenceInputError(`${scopeKind} run preferences require a non-empty scopeRef`);
  }
  return trimmed;
}

function assertRunPreferenceAgent(agent: string): AgentName {
  if (!isAgentName(agent)) {
    throw new RunPreferenceInputError(`unknown agent in run preference: ${agent}`);
  }
  return agent;
}

function assertRunPreferenceChoice(agent: AgentName, choice: { model?: string; effort?: string }): void {
  try {
    assertAgentModelChoice(agent, choice);
  } catch (error) {
    // The settings route needs `ProviderAuthError` to keep its 400; store
    // callers judge by `RunPreferenceInputError`. Only the boundary converts.
    throw new RunPreferenceInputError(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Tolerant read-side parse of the `perAgent` JSON column: unknown agent keys
 * and non-string fields are dropped rather than propagated into a launch.
 * Mirrors `getModelSelection`'s handling of a hand-edited `models.json`.
 */
export function parseRunPreferencePerAgent(value: unknown): RunPreferencePerAgent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const parsed: RunPreferencePerAgent = {};
  for (const [agent, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isAgentName(agent)) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const { model, effort } = raw as Record<string, unknown>;
    const choice: { model?: string; effort?: string } = {};
    if (typeof model === "string" && model.trim()) choice.model = model.trim();
    if (typeof effort === "string" && effort.trim()) choice.effort = effort.trim();
    if (Object.keys(choice).length > 0) parsed[agent] = choice;
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/**
 * Applies a `RunPreferencePatch` to the stored fields, shared by both store
 * implementations so the merge semantics cannot drift between them.
 */
export function mergeRunPreference(
  current: Pick<RunPreferenceRecord, "defaultAgent" | "perAgent">,
  patch: RunPreferencePatch,
): { defaultAgent?: AgentName; perAgent?: RunPreferencePerAgent } {
  let defaultAgent = current.defaultAgent;
  if (patch.defaultAgent !== undefined) {
    defaultAgent = patch.defaultAgent === null ? undefined : assertRunPreferenceAgent(patch.defaultAgent);
  }
  let perAgent: RunPreferencePerAgent | undefined = current.perAgent
    ? structuredClone(current.perAgent)
    : undefined;
  if (patch.perAgent !== undefined) {
    if (patch.perAgent === null) {
      perAgent = undefined;
    } else {
      const next: RunPreferencePerAgent = { ...(perAgent ?? {}) };
      for (const [rawAgent, choicePatch] of Object.entries(patch.perAgent)) {
        const agent = assertRunPreferenceAgent(rawAgent);
        if (choicePatch === null) {
          delete next[agent];
          continue;
        }
        if (choicePatch === undefined) continue;
        const merged = { ...(next[agent] ?? {}) };
        for (const field of ["model", "effort"] as const) {
          if (!(field in choicePatch)) continue;
          const value = choicePatch[field]?.trim() ?? "";
          if (value) merged[field] = value;
          else delete merged[field];
        }
        assertRunPreferenceChoice(agent, merged);
        if (Object.keys(merged).length > 0) next[agent] = merged;
        else delete next[agent];
      }
      perAgent = Object.keys(next).length > 0 ? next : undefined;
    }
  }
  return {
    ...(defaultAgent !== undefined ? { defaultAgent } : {}),
    ...(perAgent !== undefined ? { perAgent } : {}),
  };
}

/** Whether a patch changed where the package is fetched from (bumps the generation). */
export function skillSourceConfigChanged(
  before: Pick<SkillSourceRecord, "location" | "ref" | "subdir">,
  after: Pick<SkillSourceRecord, "location" | "ref" | "subdir">,
): boolean {
  return before.location !== after.location || before.ref !== after.ref || before.subdir !== after.subdir;
}

/** A soft-deleted package frees its name only after the reservation window (D10). */
export function skillSourceNameReleased(record: Pick<SkillSourceRecord, "deletedAt">, now: Date = new Date()): boolean {
  return record.deletedAt !== undefined &&
    now.getTime() - new Date(record.deletedAt).getTime() >= DELETED_NAME_RESERVATION_MS;
}

function skillBindingKey(scope: SkillBindingScope): string {
  return `${scope.scopeKind}:${scope.scopeKind === "system" ? "" : scope.scopeRef ?? ""}`;
}

function runPreferenceKey(scope: RunPreferenceScope): string {
  return `${scope.scopeKind}:${normalizeRunPreferenceScopeRef(scope.scopeKind, scope.scopeRef) ?? ""}`;
}

/** Same reason as `cloneCredential`: a caller mutating `perAgent` must not edit the store. */
function cloneRunPreference(record: RunPreferenceRecord): RunPreferenceRecord {
  return {
    ...record,
    ...(record.perAgent ? { perAgent: structuredClone(record.perAgent) } : {}),
  };
}

export interface IssuePlanArtifact {
  id: string;
  taskId: string;
  projectId: number;
  issueIid: number;
  planHash: string;
  sourcePath: string;
  sourceTokenHash: string;
  publicSourceUrl: string;
  plannotatorUrl: string;
  plannotatorJson?: unknown;
  approvalStatus: "PENDING" | "APPROVED" | "SUPERSEDED";
  approvalNoteId?: string;
  approvedByUsername?: string;
  approvalActor?: ActorIdentity;
  implementationTaskId?: string;
  draftMergeRequestIid?: number;
  draftMergeRequestWebUrl?: string;
  createdAt: string;
  approvedAt?: string;
  supersededAt?: string;
  updatedAt: string;
}

export interface MergeRequestPlanArtifact {
  id: string;
  taskId: string;
  projectId: number;
  mergeRequestIid: number;
  headSha: string;
  generation: number;
  sourceBranch: string;
  targetBranch: string;
  planHash: string;
  sourcePath: string;
  sourceTokenHash: string;
  publicSourceUrl: string;
  plannotatorUrl: string;
  plannotatorJson?: unknown;
  approvalStatus: "PENDING" | "APPROVED" | "SUPERSEDED";
  approvalNoteId?: string;
  approvedByUsername?: string;
  approvalActor?: ActorIdentity;
  implementationTaskId?: string;
  createdAt: string;
  approvedAt?: string;
  supersededAt?: string;
  updatedAt: string;
}

export type PendingPlanArtifact =
  | { type: "issue"; artifact: IssuePlanArtifact; task: Task }
  | { type: "merge_request"; artifact: MergeRequestPlanArtifact; task: Task };

export interface CreateIssuePlanArtifactInput {
  id?: string;
  taskId: string;
  projectId: number;
  issueIid: number;
  planHash: string;
  sourcePath: string;
  sourceTokenHash: string;
  publicSourceUrl: string;
  plannotatorUrl: string;
  plannotatorJson?: unknown;
}

export interface CreateMergeRequestPlanArtifactInput {
  id?: string;
  taskId: string;
  projectId: number;
  mergeRequestIid: number;
  headSha: string;
  generation: number;
  sourceBranch: string;
  targetBranch: string;
  planHash: string;
  sourcePath: string;
  sourceTokenHash: string;
  publicSourceUrl: string;
  plannotatorUrl: string;
  plannotatorJson?: unknown;
}

export interface UpdateIssuePlanArtifactAnnotationInput {
  artifactId: string;
  plannotatorUrl: string;
  plannotatorJson?: unknown;
}

export interface UpdateMergeRequestPlanArtifactAnnotationInput {
  artifactId: string;
  plannotatorUrl: string;
  plannotatorJson?: unknown;
}

export interface ApproveIssuePlanArtifactInput {
  artifactId: string;
  approvalNoteId: string;
  approvedByUsername?: string;
  approvalActor?: ActorIdentity;
  implementationTaskId: string;
  expectedPendingPlan?: PendingPlanVersion;
}

export interface ApproveMergeRequestPlanArtifactInput {
  artifactId: string;
  approvalNoteId: string;
  approvedByUsername?: string;
  approvalActor?: ActorIdentity;
  implementationTaskId: string;
  expectedHeadSha?: string;
  expectedGeneration?: number;
  expectedPendingPlan?: PendingPlanVersion;
}

export interface ApproveIssuePlanArtifactResult {
  status: "approved" | "duplicate" | "stale";
  artifact: IssuePlanArtifact;
}

export interface ApproveMergeRequestPlanArtifactResult {
  status: "approved" | "duplicate" | "stale";
  artifact: MergeRequestPlanArtifact;
}

export interface CompleteIssuePlanDraftMergeRequestInput {
  artifactId: string;
  draftMergeRequestIid: number;
  draftMergeRequestWebUrl?: string;
}

export interface RetryMergeRequestPlanArtifactImplementationInput {
  expectedPrevious?: { taskId: string; updatedAt: string };
  artifactId: string;
  approvalNoteId: string;
  approvedByUsername?: string;
  approvalActor?: ActorIdentity;
  implementationTaskId: string;
  expectedHeadSha?: string;
  expectedGeneration?: number;
}

export interface RetryIssuePlanArtifactImplementationInput {
  /** A webhook must enqueue only when it wins the binding transition. */
  requireTransition?: boolean;
  artifactId: string;
  expectedPreviousImplementationTaskId: string;
  approvalNoteId: string;
  approvedByUsername?: string;
  approvalActor?: ActorIdentity;
  implementationTaskId: string;
}

export type IssuePlanActionKind = "status" | "revise" | "approve";
export type IssuePlanActionSource = "gitlab" | "archive";

export interface IssuePlanAction {
  id: string;
  artifactId?: string;
  projectId: number;
  issueIid: number;
  action: IssuePlanActionKind;
  source: IssuePlanActionSource;
  actorUsername?: string;
  actorGitLabUserId?: number;
  actorAvatarUrl?: string;
  actorProfileUrl?: string;
  feedback?: string;
  gitlabNoteId?: string;
  resultStatus: string;
  resultTaskId?: string;
  createdAt: string;
}

export interface MergeRequestPlanAction {
  id: string;
  artifactId?: string;
  projectId: number;
  mergeRequestIid: number;
  action: IssuePlanActionKind;
  source: IssuePlanActionSource;
  actorUsername?: string;
  actorGitLabUserId?: number;
  actorAvatarUrl?: string;
  actorProfileUrl?: string;
  feedback?: string;
  gitlabNoteId?: string;
  resultStatus: string;
  resultTaskId?: string;
  createdAt: string;
}

export type ContextClearScope = "all" | "fix";

export interface ContextClearMarker {
  id: string;
  projectId: number;
  mergeRequestIid?: number;
  issueIid?: number;
  scope: ContextClearScope;
  actorUsername?: string;
  gitlabNoteId?: string;
  createdAt: string;
}

export interface CreateContextClearMarkerInput {
  projectId: number;
  mergeRequestIid?: number;
  issueIid?: number;
  scope: ContextClearScope;
  actorUsername?: string;
  gitlabNoteId?: string;
}

export interface GetLatestContextClearMarkerInput {
  projectId: number;
  mergeRequestIid?: number;
  issueIid?: number;
  scope: Exclude<ContextClearScope, "all">;
}

export interface CreateIssuePlanActionInput {
  artifactId?: string;
  projectId: number;
  issueIid: number;
  action: IssuePlanActionKind;
  source: IssuePlanActionSource;
  actorUsername?: string;
  actorGitLabUserId?: number;
  actorAvatarUrl?: string;
  actorProfileUrl?: string;
  feedback?: string;
  gitlabNoteId?: string;
  resultStatus: string;
  resultTaskId?: string;
}

export interface CreateMergeRequestPlanActionInput {
  artifactId?: string;
  projectId: number;
  mergeRequestIid: number;
  action: IssuePlanActionKind;
  source: IssuePlanActionSource;
  actorUsername?: string;
  actorGitLabUserId?: number;
  actorAvatarUrl?: string;
  actorProfileUrl?: string;
  feedback?: string;
  gitlabNoteId?: string;
  resultStatus: string;
  resultTaskId?: string;
}

export interface CloseMergeRequestLifecycleOptions {
  eventTime?: string;
  expectedGeneration?: number;
}

/** The source of truth for the union below; the audit API validates `?action=` against it. */
export const AUDIT_ACTIONS = [
  "assign_review",
  "plan_approve",
  "plan_archive",
  "plan_revise",
  "fix_approve",
  "cancel",
  "rerun",
  "session_bind",
  "session_open",
  "session_close",
  "agent_auth_update",
  "repo_connect",
  "repo_disconnect",
  "container_started",
  "task_superseded",
  "phase_entered",
  "runner_auth_checked",
  "execution_receipt",
  "model_request",
  "model_dispatch",
  "execution_failure",
  "credential_create",
  "credential_update",
  "credential_delete",
  "credential_verify",
  "credential_bind",
  "credential_select",
  "credential_unbind",
  "task_token_revoke",
  "credential_used",
  "credential_denied",
  "credential_disabled",
  "credential_containers_invalidated",
  "preference_update",
  "skill_source_create",
  "skill_source_update",
  "skill_source_sync",
  "skill_source_delete",
  "skill_source_delist",
  "skill_source_purged",
  "skill_import",
  "skill_binding_update",
  "webhook_replay",
  "gitlab_note",
  "project_setting_update",
  "group_setting_update",
  "system_setting_update",
  "review_view_compare",
  "profile_rule_create",
  "profile_rule_update",
  "profile_rule_confirm",
  "profile_rule_reject",
  "profile_rule_disable",
  "profile_rule_enable",
  "profile_rule_restore",
  "profile_rule_merge",
  "profile_setting_update",
  "profile_filter_override",
  "profile_dependency_scan",
  "profile_notice_generate",
  "profile_notice_update",
  "profile_notice_publish",
  "profile_notice_withdraw",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEvent {
  id: string;
  actor?: ActorIdentity;
  action: AuditAction;
  source: "gitlab" | "console" | "plannotator" | "session" | "system";
  result: string;
  taskId?: string;
  projectId: number;
  mergeRequestIid?: number;
  issueIid?: number;
  artifactId?: string;
  credentialId?: string;
  /** Free-form, operator-facing sentence for the timeline; plain text, redacted at the source. */
  detail?: string;
  createdAt: string;
}

export type CreateAuditEventInput = Omit<AuditEvent, "id" | "createdAt">;

/** Verified comment requests and console reruns. Derived tasks can inherit another task's triggerActor. */
export function taskRequesterGitLabUserIds(task: Task, events: readonly AuditEvent[]): number[] {
  const ids = new Set<number>();
  const add = (id?: number) => {
    if (id && Number.isSafeInteger(id) && id > 0 && id <= 2147483647) ids.add(id);
  };
  // The creator can be visible to recovery before the first audit. A rerun may copy the old webhook.
  if (verifiedGitLabReviewNoteId(task) !== undefined) {
    add(gitLabReviewNoteSource(task.payload)?.userId);
  } else if (task.rerunReason === MANUAL_REVIEW_RERUN_REASON || task.rerunReason === MANUAL_TASK_RERUN_REASON) {
    add(task.triggerActor?.gitlabUserId);
  }
  for (const event of events) {
    if (event.taskId !== task.id || event.projectId !== task.project.id) continue;
    const note = event.source === "gitlab" && event.action === "gitlab_note" &&
      (event.result === "queued" || event.result === "duplicate");
    // Legacy "200" rows describe an operation on the old task.
    const rerun = event.source === "console" && event.action === "rerun" &&
      (event.result === "queued" || event.result === "running");
    if (note || rerun) add(event.actor?.gitlabUserId);
  }
  return [...ids].sort((a, b) => a - b);
}
/** A persisted Docker row keeps its id across CLOSED → OPEN. */
export type SessionOpening = Pick<AgentSession, "id" | "createdAt">;
export type ExpiredSession = SessionOpening & Pick<AgentSession, "taskId" | "expiresAt">;
export type ExpiringSessionTarget = SessionOpening & Pick<AgentSession, "taskId"> & { via: "timer" | "ax_reconcile" };

export function sameSessionOpening(current: SessionOpening | undefined, expected: SessionOpening): boolean {
  return current !== undefined && current.id === expected.id && current.createdAt === expected.createdAt;
}

export type SessionExpirySource = "sweep" | "timer" | "ax_reconcile" | "ax_heartbeat" | "startup";

export function sessionExpiryAudit(session: ExpiredSession, task: {
  projectId: number; mergeRequestIid?: number | null; issueIid?: number | null;
}, via: SessionExpirySource) {
  return {
    taskId: session.taskId,
    projectId: task.projectId,
    mergeRequestIid: task.mergeRequestIid ?? undefined,
    issueIid: task.issueIid ?? undefined,
    action: "session_close",
    source: "system",
    result: "expired",
    detail: JSON.stringify({ sessionId: session.id, openedAt: session.createdAt, expiresAt: session.expiresAt, via }),
  } satisfies CreateAuditEventInput;
}

/**
 * Descending keyset cursor. `createdAt` alone is not a key: two audit rows can
 * share a millisecond, so the id is the tiebreak that keeps a page boundary
 * from dropping or repeating one of them.
 */
export interface AuditEventCursor {
  createdAt: string;
  id: string;
}

export interface AuditEventFilter {
  taskId?: string;
  /** Restrict a batch read to these tasks. An empty selection yields no events. */
  taskIds?: readonly string[];
  detail?: string;
  actorGitLabUserId?: number;
  actorUsername?: string;
  projectId?: number;
  credentialId?: string;
  /** An empty array means "do not filter", so a caller passing [] never gets a silently empty page. */
  actions?: readonly AuditAction[];
  from?: string;
  to?: string;
  /** Defaults to "asc", which is what every pre-existing caller expects. */
  order?: "asc" | "desc";
  /** Unbounded by default. Clamping belongs to the route; the store is the primitive. */
  limit?: number;
  /** Only meaningful with order "desc": rows strictly older than the cursor. */
  before?: AuditEventCursor;
}

/**
 * `limit` is pushed down to the database while the actor filters still run in
 * memory afterwards, so the combination would truncate first and filter second
 * and hand back a short page that looks like the end of the data. Both stores
 * call this rather than documenting the hazard.
 */
export function assertAuditEventFilterSupported(filter: AuditEventFilter): void {
  if (filter.limit !== undefined && (filter.actorGitLabUserId !== undefined || filter.actorUsername !== undefined)) {
    throw new Error(
      "listAuditEvents: limit cannot be combined with actor filters (in-memory actor filtering runs after take)",
    );
  }
}

/**
 * The shared ordering key for audit pages: `createdAt` first, id as the tiebreak.
 *
 * The tiebreak exists to give descending pagination a stable page boundary; ids
 * are random uuids, so for rows sharing a millisecond it orders them arbitrarily
 * rather than causally. Ascending display callers must not read the order of
 * same-millisecond rows as "what happened first".
 */
export function compareAuditEvents(a: AuditEventCursor, b: AuditEventCursor): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

export type UpdateTaskPatch = Partial<
  Pick<
    Task,
    | "status"
    | "payload"
    | "triggerActor"
    | "approvalActor"
    | "startedAt"
    | "completedAt"
    | "errorMessage"
    | "headSha"
    | "lastReviewedSha"
    | "processAfter"
    | "generation"
    | "awaitingActorOauthSince"
    | "awaitingActorOauthUserId"
    | "containerId"
    | "workspacePath"
    | "reportStatus"
    | "reportAttempts"
    | "nextReportAt"
    | "lastReportError"
    | "runOwner"
    | "runClaimUntil"
    | "workerPhase"
    | "reportableGeneration"
    | "reportableHeadSha"
    | "reportDecisionAt"
    | "statusNoteId"
    | "statusNoteState"
    | "promptComposition"
    | "feSkillsProbe"
    | "reviewExtractionFunnel"
    | "reviewParseFailure"
    | "publishedReviewDiscussions"
  >
  >;

export class StaleReopenError extends Error {
  constructor() { super("Merge request lifecycle changed before reopening"); }
}

export type MergeRequestLifecycleInput =
  Omit<MergeRequestLifecycle, "key" | "updatedAt" | "generation" | "generationStartedAt" | "credentialId"> &
  Partial<Pick<MergeRequestLifecycle, "generation" | "generationStartedAt">> & {
    onlyIfMissing?: boolean;
    /** Compare with the observed HEAD (null for an existing row without a HEAD). */
    onlyIfHeadSha?: string | null;
    /** Require a still-closed generation and matching HEAD, or reject the stale reopen. */
    reopenFromGeneration?: number;
    /**
     * `undefined` = 不动（保留旧值）；`null` = 显式清空。清空是必需的：容器标签在
     * 本次没有凭证时不写该键，lifecycle 行若保留上一次的值，按凭证反查就会把这个
     * 无关容器停掉，且与标签不再一致。
     */
    credentialId?: string | null;
  };

export interface StatusNoteReportClaim {
  reportAttempts: number;
  nextReportAt: string;
}

/**
 * Writes a single payload key under a status CAS, re-reading the row inside the
 * same transaction. A worker-side read-modify-write of the whole payload would
 * silently drop whatever another writer (e.g. appendPendingMergeRequestAutoFixSource,
 * which holds only the merge request lock) merged in between the read and the write.
 */
export interface SetTaskPayloadKeyIfStatusInput {
  id: string;
  status: Task["status"];
  /** Also require this claim owner (D-72 MR-3: only the run holding the claim may write its retention count). */
  runOwner?: string;
  /** Require this owner and an unexpired process claim. Takes precedence over runOwner. */
  liveRunOwner?: string;
  ifAbsent?: boolean;
  retireApprovedExecution?: DockerRetainedExecutionIntent;
  key: string;
  value: unknown;
}

/**
 * The terminal statuses whose AX reservations the terminal cleanup settles (stop the saved execution, write back and
 * release). FAILED since D-72 MR-2: a failed task can still hold its MR / Issue writer or a reservation (the generic
 * failure path does not release the writer), and later recovery caps (D-72 MR-3, MR-4) fail tasks that hold them.
 */
export type AxTerminalCleanupStatus = "CANCELLED" | "SUPERSEDED" | "FAILED";
export const AX_TERMINAL_CLEANUP_STATUSES: readonly AxTerminalCleanupStatus[] = ["CANCELLED", "SUPERSEDED", "FAILED"];
export function isAxTerminalCleanupStatus(status: string | undefined): status is AxTerminalCleanupStatus {
  return AX_TERMINAL_CLEANUP_STATUSES.some((candidate) => candidate === status);
}

export interface CheckpointRunnerExecutionInput {
  /** Terminal AX cleanup can observe the saved attempt, never launch another. */
  cleanupStatus?: AxTerminalCleanupStatus;
  taskId: string;
  runOwner: string;
  /** -1 means no checkpoint exists yet. */
  expectedRevision: number;
  checkpoint: RunnerExecutionCheckpoint;
  /** Already redacted; committed atomically with the offsets that consumed them. */
  logs?: Array<Pick<AgentLog, "stream" | "message">>;
  /** AX preparation metadata; saved under the same lease/revision transaction. */
  preparedWorkspace?: { headSha: string; workspacePath: string };
}

export function assertRunnerCleanupCheckpoint(task: Task, input: CheckpointRunnerExecutionInput): void {
  if (input.cleanupStatus === undefined) return;
  if (!isAxTerminalCleanupStatus(input.cleanupStatus) || !task.runnerExecution ||
      input.preparedWorkspace || ["prepared", "starting"].includes(input.checkpoint.phase)) {
    throw new Error("AX terminal cleanup cannot prepare or start an execution");
  }
}

export function assertPreparedRunnerWorkspace(task: Task, input: CheckpointRunnerExecutionInput): void {
  const workspace = input.preparedWorkspace;
  if (!workspace) return;
  if (task.runnerExecution?.phase !== "exited" || task.runnerExecution.exitCode !== 0 ||
      input.checkpoint.phase !== "exited" || input.checkpoint.exitCode !== 0 ||
      !/^[a-f0-9]{40}$/.test(workspace.headSha) || (task.headSha !== undefined && task.headSha !== workspace.headSha) ||
      !/^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(workspace.workspacePath) ||
      /\/(?:\.|\.\.)$/.test(workspace.workspacePath)) throw new Error("Invalid prepared AX workspace metadata");
}

export function assertRunnerExecutionCheckpoint(previous: RunnerExecutionCheckpoint | undefined, next: RunnerExecutionCheckpoint): void {
  const identity = next.execution;
  if (next.backend !== "ax" || !Number.isSafeInteger(next.revision) || next.revision < 0 ||
      next.revision !== (previous?.revision ?? -1) + 1 ||
      !identity || (identity.playwright !== undefined && identity.playwright !== true) || !/^[a-zA-Z0-9_-]{1,128}$/.test(identity.executionId) || !/^[a-f0-9]{64}$/.test(identity.requestHash) ||
      !identity.task || [identity.task.name, identity.task.atespace].some((value) => typeof value !== "string" || value.length > 63 || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(value)) ||
      [identity.requestPath, identity.directory].some((value) => typeof value !== "string" || !value.startsWith("/") || value.includes("\0")) ||
      !next.offsets || [next.offsets.stdout, next.offsets.stderr].some((value) => !Number.isSafeInteger(value) || value < 0) ||
      (["prepared", "starting"].includes(next.phase) && (next.processId !== undefined || next.offsets.stdout !== 0 || next.offsets.stderr !== 0)) ||
      (next.processId !== undefined && (!next.processId || next.processId.includes("\0"))) ||
      (next.phase === "exited" ? !Number.isInteger(next.exitCode) || next.exitCode! < 0 || next.exitCode! > 255 : next.exitCode !== undefined) ||
      (next.phase === "running" && !next.processId)) {
    throw new Error("Invalid runner execution checkpoint");
  }
  if (!previous) {
    if (next.phase !== "prepared" || next.processId || next.offsets.stdout || next.offsets.stderr) throw new Error("AX execution must begin prepared");
    return;
  }
  // A new attempt is explicit and allowed only after a confirmed prior exit.
  const newAttempt = previous.phase === "exited" && next.phase === "prepared" && previous.execution.executionId !== identity.executionId;
  if (newAttempt) {
    if (next.processId || next.offsets.stdout || next.offsets.stderr) throw new Error("New AX attempt must begin without a process or output");
    return;
  }
  const transitions: Record<RunnerExecutionCheckpoint["phase"], string[]> = {
    prepared: ["prepared", "starting"], starting: ["running", "unconfirmed", "exited"],
    running: ["running", "unconfirmed", "exited"], unconfirmed: ["unconfirmed", "running", "exited"], exited: ["exited"],
  };
  const sameIdentity = (["executionId", "requestHash", "requestPath", "directory", "playwright"] as const).every((key) => previous.execution[key] === identity[key]) &&
    previous.execution.task.name === identity.task.name && previous.execution.task.atespace === identity.task.atespace;
  if (!transitions[previous.phase]?.includes(next.phase) || !sameIdentity ||
      (previous.processId !== undefined && previous.processId !== next.processId) ||
      next.offsets.stdout < previous.offsets.stdout || next.offsets.stderr < previous.offsets.stderr ||
      (previous.phase === "exited" && next.exitCode !== previous.exitCode)) {
    throw new Error("AX execution checkpoint would replay or replace an existing attempt");
  }
}

export interface UpdateTaskIfReportStateInput {
  id: string;
  reportStatus: NonNullable<Task["reportStatus"]>;
  reportAttempts: number;
  nextReportAt?: string;
  patch: UpdateTaskPatch;
  cleanupRetainedDockerReviewTranscript?: boolean;
}

export interface AppendPendingMergeRequestAutoFixSourceInput {
  projectId: number;
  mergeRequestIid: number;
  headSha: string;
  dedupeSuffix: string;
  webhookPayload: GitLabWebhookPayload;
  source: AutoFixSourceSummary;
  decision?: unknown;
  processAfter?: string;
}

export interface LatestMergeRequestContextTask {
  task: Task;
  staleLifecycleReference: boolean;
}

/**
 * Cursor-paged read of the task queue.
 *
 * Keyset rather than offset: the queue is ordered newest-first and new tasks
 * arrive at the head constantly, so an offset shifts under the reader and a
 * scroll would skip or repeat rows. `(createdAt, id)` is a total order —
 * `createdAt` alone is not unique, and two tasks created in the same
 * millisecond would straddle a page boundary and drop one.
 */
export interface ListTaskPageInput {
  /** Rows to return. The caller is responsible for bounding this. */
  limit: number;
  /** Exclusive: return rows strictly older than this position. */
  cursor?: TaskPageCursor;
  /** Queue filter, applied in the database. Defaults to no restriction. */
  filter?: TaskQueueFilter;
  /**
   * Skip the whole-queue status counts and return an empty list for them.
   *
   * The counts are identical for every page of one request, so a caller that
   * reads several pages to fill one response asks for them once. Each set is a
   * full-queue aggregate, and this endpoint is polled continuously.
   */
  skipStatusCounts?: boolean;
}

export interface TaskPageCursor {
  createdAt: string;
  id: string;
}

export interface TaskPage {
  tasks: Task[];
  /** Position to resume from, absent when the page reached the end. */
  nextCursor?: TaskPageCursor;
  /**
   * Per-filter totals for the whole queue, broken down by project.
   *
   * Broken down rather than pre-summed because the totals must respect the
   * caller's project access: a single global count would tell a user how many
   * tasks exist in projects they cannot read. The endpoint sums the projects
   * the caller is entitled to.
   */
  statusCounts: TaskProjectStatusCounts[];
}

/**
 * Group-paged read of the task queue (docs/design/task-list-grouping.md).
 *
 * A page holds whole groups — one MR, one issue, or one task with neither —
 * ordered by their newest matching task. Review-view tasks are not rows: they
 * are left out of every count, match and ordering here.
 */
export interface ListTaskGroupPageInput {
  projectId?: number;
  projectIds?: readonly number[];
  kind?: "mr" | "issue";
  /** Groups to return. The caller is responsible for bounding this. */
  limit: number;
  /** Exclusive: return groups strictly after this position. */
  cursor?: TaskGroupCursor;
  filter?: TaskQueueFilter;
  /** As on `ListTaskPageInput`: one count set per request is enough. */
  skipStatusCounts?: boolean;
}

export interface TaskGroupPage {
  groups: TaskGroupSummary[];
  /** Position to resume from, absent when the page reached the end. */
  nextCursor?: TaskGroupCursor;
  /** Per-project totals of group rows (review-view tasks excluded). */
  statusCounts: TaskProjectStatusCounts[];
}

export interface TaskProjectStatusCounts extends TaskStatusCounts {
  projectId: number;
}

export interface TaskStatusCounts {
  all: number;
  running: number;
  blocked: number;
  failed: number;
  completed: number;
}

export interface PromptBlockSnapshotInput {
  ordinal: number;
  blockId: string;
  /** sha256 of the ORIGINAL text, so it still matches promptCompositionJson. */
  contentHash: string;
  /** Redacted text. */
  content: string;
}

export interface PromptBlockSnapshot extends PromptBlockSnapshotInput {
  id: string;
  taskId: string;
  createdAt: string;
}

export const TASK_LOG_PAGE_DEFAULT_LIMIT = 100;
export const TASK_LOG_PAGE_MAX_LIMIT = 200;
const MAX_LOG_SEQUENCE = 9_223_372_036_854_775_807n;

export type SequencedAgentLog = AgentLog & { sequence: string };
export type GetLogPageInput = { after?: string; limit?: number };
export type TaskLogPage = { logs: SequencedAgentLog[]; cursor: string; hasMore: boolean };

export function normalizeLogPageInput(input: GetLogPageInput = {}): { after: string; limit: number } {
  const after = input.after ?? "0";
  if (typeof after !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(after) || BigInt(after) > MAX_LOG_SEQUENCE) {
    throw new Error("after must be a canonical nonnegative 64-bit sequence");
  }
  const limit = input.limit ?? TASK_LOG_PAGE_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > TASK_LOG_PAGE_MAX_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${TASK_LOG_PAGE_MAX_LIMIT}`);
  }
  return { after, limit };
}

export interface ProjectProfileStore extends DependencyStore {
  // ---- Project profile (project-profile-design §3.1) ----

  /** Every rule of the scope, whatever its status, by seq, with its evidence. */
  listProfileRules(scope: ProfileScope): Promise<ProfileRule[]>;
  /** Assigns the next seq of the scope. */
  createProfileRule(scope: ProfileScope, input: ProfileRuleCreateInput): Promise<ProfileRule>;
  updateProfileRule(
    scope: ProfileScope,
    seq: number,
    update: ProfileRuleUpdate,
    guard?: ProfileRuleGuard,
  ): Promise<ProfileRuleUpdateResult<ProfileRule>>;
  /**
   * Moves `fromSeq`'s evidence onto `intoSeq` (skipping what the target
   * already has) and rejects `fromSeq` as merged, in one step. `fromSeq` must
   * be a candidate and `intoSeq` must not be rejected or expired.
   */
  mergeProfileRule(
    scope: ProfileScope,
    fromSeq: number,
    intoSeq: number,
  ): Promise<ProfileRuleUpdateResult<{ from: ProfileRule; into: ProfileRule }>>;
  /** Counts injections and citations; unknown seqs are ignored. */
  recordProfileRuleUsage(scope: ProfileScope, usage: ProfileRuleUsage): Promise<void>;
  /**
   * §2.2.10: the output filter's vector store. Not a Prisma model: Postgres
   * creates it after a readiness check; the in-memory store hands out one that
   * reports `unavailable`. Optional so partial test doubles need not have it.
   */
  profileEmbeddingStore?(): ProfileEmbeddingStore;
  /** Defaults for a scope that never saved settings. */
  getProfileSettings(scope: ProfileScope): Promise<ProfileSettings>;
  updateProfileSettings(scope: ProfileScope, patch: ProfileSettingsPatch, updatedByUserId?: number): Promise<ProfileSettings>;
  /**
   * Appends evidence to a rule, skipping any `(kind, sourceKey)` it already
   * has (§2.2.3: a re-run harvest writes no duplicate). Returns how many rows
   * were added; 0 for an unknown seq.
   */
  addProfileRuleEvidence(scope: ProfileScope, seq: number, evidence: readonly ProfileRuleEvidenceInput[]): Promise<number>;
  /** Writes each harvest's recomputed outcome counters and stale mark; unknown seqs are ignored, `updatedAt` is left alone. */
  updateProfileRuleStats(scope: ProfileScope, entries: readonly ProfileRuleStatsEntry[]): Promise<void>;

  // ---- Project profile harvesting (project-profile-design §2.2, §3.2) ----

  /** The defaults (`enabled: false`) for a project that never saved a state. */
  getProfileHarvestState(projectId: number): Promise<ProfileHarvestStateRecord>;
  /** Upsert; a missing key leaves the field alone, null clears it. */
  updateProfileHarvestState(projectId: number, patch: ProfileHarvestStatePatch): Promise<ProfileHarvestStateRecord>;
  /**
   * Enabled, not paused, and `nextRunAt` unset or at/before `now`; never-run
   * projects (no `nextRunAt`) first, then by `nextRunAt`, then `projectId`.
   */
  listDueProfileHarvests(now: string, limit: number): Promise<ProfileHarvestStateRecord[]>;
  /** Unique by `(reviewTaskId, findingIndex)`: an existing outcome is kept, not overwritten. Returns how many were written. */
  recordFindingOutcomes(records: readonly FindingOutcomeInput[]): Promise<number>;
  /** By `decidedAt` ascending; `since` is inclusive. */
  listFindingOutcomes(projectId: number, options?: { since?: string }): Promise<FindingOutcomeRecord[]>;
  /**
   * §2.2.6 / §2.2.9, for the scheduler: candidates of every scope that were
   * last touched before `staleBefore` (to expire) or whose `promotionDueAt` is
   * at or before `dueBy` (to promote). By scope, then seq.
   */
  listProfileCandidatesForMaintenance(input: { staleBefore: string; dueBy: string; limit: number }): Promise<ProfileRule[]>;
  /**
   * The month rolled over (§2.2.9): every state whose `monthKey` is not
   * `monthKey` gets `monthTokens = 0` and `monthKey`, and loses a
   * `monthly_cap` pause. Returns how many states changed.
   */
  rollProfileHarvestMonth(monthKey: string): Promise<number>;
  /** Add observed harvest usage and mark the matching task in one write. */
  settleProfileHarvestTokens(projectId: number, taskId: string, monthKey: string, tokens: number): Promise<ProfileHarvestStateRecord>;
  /** §2.2.12 history backfill: at most one per project. */
  getProfileBackfill(projectId: number): Promise<ProfileBackfillRecord | undefined>;
  /** Creates the project's backfill; `created: false` (and the existing one) when it already has one. */
  createProfileBackfill(input: ProfileBackfillCreateInput): Promise<{ created: boolean; backfill: ProfileBackfillRecord }>;
  /** Applies the patch while the guard holds; `undefined` when there is no backfill or the guard failed. */
  updateProfileBackfill(projectId: number, patch: ProfileBackfillPatch, guard?: ProfileBackfillGuard): Promise<ProfileBackfillRecord | undefined>;
  /** Paused backfills still bound to a batch task (server start, §2.2.12). */
  listPausedProfileBackfillsWithBatch(): Promise<number[]>;
  /** Running backfills whose next batch is due (`nextBatchAt` unset or ≤ now), most overdue first. */
  listDueProfileBackfills(now: string, limit: number): Promise<ProfileBackfillRecord[]>;
}

export interface ReviewViewStore {
  // ---- Review views (docs/design/review-view-design.md §5) ----
  /** Inserts a row unless one with the same `(projectId, mergeRequestIid, generation, headSha)` exists. */
  createReviewView(input: CreateReviewViewInput): Promise<CreateReviewViewResult>;
  getReviewView(id: string): Promise<ReviewViewRecord | undefined>;
  /** The newest row of the MR, optionally restricted to a lifecycle generation and head. */
  getLatestReviewView(
    projectId: number,
    mergeRequestIid: number,
    generation?: number,
    headSha?: string,
  ): Promise<ReviewViewRecord | undefined>;
  /** Newest first (`compareReviewViewsNewestFirst`). */
  listReviewViews(filter: ListReviewViewsFilter): Promise<ReviewViewRecord[]>;
  /**
   * §18.2.5 ignore rule preview: the newest view with a diff of each MR in the
   * scope (one project, or every project under a group path, or all), newest
   * first, at most `limit`. Path and title come from the review task, null
   * once retention removed it.
   */
  listReviewViewPreviewTargets(filter: ReviewViewPreviewTargetFilter): Promise<ReviewViewIgnoreRulePreviewTarget[]>;
  /**
   * Applies `patch` when `guard` (if any) holds; returns the updated row, or
   * undefined when it did not apply. A patch to SUPERSEDED or CLOSED deletes
   * the view's hover index (§18.8.3).
   */
  updateReviewView(id: string, patch: ReviewViewPatch, guard?: ReviewViewUpdateGuard): Promise<ReviewViewRecord | undefined>;
  /**
   * §20.8: stamps the first open — only while `firstOpenedAt` is still empty,
   * in one compare-and-set. True when this call was the first.
   */
  markReviewViewOpened(id: string, input: { at: string; userId?: number }): Promise<boolean>;
  /** §20.8: the open-tracking columns of these views, without their content. Unknown ids are left out. */
  listReviewViewOpenStates(ids: readonly string[]): Promise<ReviewViewOpenState[]>;
  /**
   * §20.6.1: the most recent views that became READY since `since` (newest
   * created first, at most `limit`), as their task id and size, for the
   * generation time estimate. No content is read.
   */
  listReviewViewReadyTimings(filter: { since: string; limit: number }): Promise<ReviewViewReadyTiming[]>;
  /** §20.11: whether anyone has opened any view of this lifecycle round. */
  anyReviewViewOpened(filter: { projectId: number; mergeRequestIid: number; generation: number }): Promise<boolean>;
  /**
   * §20.8: the rows created DEFERRED since `since` (by `deferredAt`), without
   * content, optionally of one project: how many still wait for an open and
   * how many ended without ever being generated.
   */
  listDeferredReviewViews(filter: { since: string; projectId?: number }): Promise<DeferredReviewViewState[]>;
  /**
   * READY views of the same lifecycle on other heads → SUPERSEDED. Returns how
   * many changed. Their hover indexes are deleted (§18.8.3).
   */
  supersedeReviewViews(input: SupersedeReviewViewsInput): Promise<number>;
  /**
   * Marks every GENERATING / READY / FAILED / SUPERSEDED view of the closed
   * generation CLOSED, content untouched. SKIPPED rows keep their status but
   * get `closedAt` too, so retention can age them out with the rest. The
   * generation's hover indexes are deleted (§18.8.3).
   */
  closeReviewViews(input: CloseReviewViewsInput): Promise<number>;
  getReviewViewViewerState(viewId: string, gitlabUserId: number): Promise<ReviewViewViewerState | undefined>;
  /** `PUT …/viewer`: each field the update has replaces the stored one; a missing row starts empty. */
  saveReviewViewViewerState(viewId: string, gitlabUserId: number, update: ReviewViewViewerUpdate): Promise<ReviewViewViewerState>;
  /** §19.5.1 the user's most recently written state among `viewIds` (one MR's views). */
  latestReviewViewViewerState(viewIds: readonly string[], gitlabUserId: number): Promise<{ viewId: string; state: ReviewViewViewerState; updatedAt: string } | undefined>;
  /**
   * §15.3: inserts a comparison unless one with the same
   * `(fromViewId, toViewId, kind)` exists; that one is returned unchanged.
   */
  createReviewViewComparison(input: CreateReviewViewComparisonInput): Promise<{ comparison: ReviewViewComparisonRecord; created: boolean }>;
  getReviewViewComparison(id: string): Promise<ReviewViewComparisonRecord | undefined>;
  findReviewViewComparison(fromViewId: string, toViewId: string, kind: ReviewViewComparisonKind): Promise<ReviewViewComparisonRecord | undefined>;
  listReviewViewComparisons(filter: ListReviewViewComparisonsFilter): Promise<ReviewViewComparisonRecord[]>;
  /** Applies `patch` when `guard` (if any) holds; returns the updated row, or undefined when it did not apply. */
  updateReviewViewComparison(
    id: string,
    patch: ReviewViewComparisonPatch,
    guard?: ReviewViewComparisonGuard,
  ): Promise<ReviewViewComparisonRecord | undefined>;
  /**
   * §18.8: creates or replaces the view's hover index. `files` given → the
   * file slices are replaced whole, in one transaction with the summary.
   * Only a view in `HOVER_REVIEW_VIEW_STATUSES` takes it (§18.8.3); for any
   * other view — historical, FAILED, deleted — nothing is stored. Without a
   * producer guard, a row left behind is removed. With a guard, a mismatch
   * or ineligible view returns false and leaves the row for its owner to clean.
   * Pass null to match a historical view with no bound producer.
   */
  saveReviewViewHover(viewId: string, input: SaveReviewViewHoverInput, expectedViewTaskId?: string | null): Promise<boolean>;
  /** Deletes the index and its slices only if the optional producer guard matches. */
  deleteReviewViewHover(viewId: string, expectedViewTaskId?: string | null): Promise<void>;
  /**
   * §18.8.3 cleanup: deletes up to `limit` hover indexes of SUPERSEDED or
   * CLOSED views; returns how many. Callers loop until it returns less than
   * `limit`.
   */
  deleteHistoricalReviewViewHovers(limit: number): Promise<number>;
  /** §18.8.5 startup recovery: view ids whose hover index is still `pending`. */
  listPendingReviewViewHovers(): Promise<string[]>;
  /** The stored summary; `updatedAt` is the row's last write. */
  getReviewViewHoverSummary(viewId: string): Promise<ReviewViewHoverSummary | undefined>;
  /** One file's slice, read without loading the rest of the index. */
  getReviewViewHoverFile(viewId: string, fileId: string): Promise<ReviewViewHoverFile | undefined>;
  /** §18.8.14 one stored dependency snippet, by its `def.snippet` key. */
  getReviewViewHoverSnippet(viewId: string, key: string): Promise<ReviewViewHoverSnippet | undefined>;
  /**
   * §18.8.18 one definition's stored references, by its key: the set, or why
   * the pass left it out. Undefined when the index has no references table
   * (pending, made before it, or an older runner image).
   */
  getReviewViewHoverReferences(viewId: string, key: string): Promise<ReviewViewHoverReferenceLookup | undefined>;
  /** §18.8.21 one component's stored documentation page, by its doc key. */
  getReviewViewHoverComponentDoc(viewId: string, key: string): Promise<ReviewViewComponentDoc | undefined>;
  /** §18.8.21 the keys of the stored component docs (`docsJson`), for an on-demand card's nearest version. */
  listReviewViewHoverComponentDocKeys(viewId: string): Promise<string[]>;

  // ---- §19.3 comparison diffs ----
  getReviewViewDiff(viewId: string, key: string): Promise<ReviewViewDiffRecord | undefined>;
  /**
   * Inserts the PENDING row unless one exists (any status); `created` says
   * which. Undefined when the view is gone.
   */
  claimReviewViewDiff(input: Pick<SaveReviewViewDiffInput, "viewId" | "key" | "fromSha" | "toSha">): Promise<{ record: ReviewViewDiffRecord; created: boolean } | undefined>;
  /** Writes the row whatever it held; undefined when the view is gone. */
  saveReviewViewDiff(input: SaveReviewViewDiffInput): Promise<ReviewViewDiffRecord | undefined>;
  deleteReviewViewDiff(viewId: string, key: string): Promise<void>;
}

export interface SkillRegistryStore {
  // ---- Skill packages (prompt-skill-separation stage 3) ----

  /** Includes soft-deleted rows only when `includeDeleted`; they still reserve the name. */
  getSkillSource(name: string, options?: { includeDeleted?: boolean }): Promise<SkillSourceRecord | undefined>;
  /**
   * Every non-deleted package, newest first; soft-deleted ones too with
   * `includeDeleted`. Search and visibility filtering happen in the caller.
   */
  listSkillSources(options?: { includeDeleted?: boolean }): Promise<SkillSourceRecord[]>;
  /**
   * Throws `SkillSourceConflictError` when the name is taken by a live package
   * or by one deleted less than 30 days ago (D10).
   */
  createSkillSource(input: CreateSkillSourceInput): Promise<SkillSourceRecord>;
  updateSkillSource(name: string, patch: SkillSourcePatch): Promise<SkillSourceRecord | undefined>;
  /**
   * Permanent delete (D10 purge): removes the row, live or soft-deleted, and
   * its imports, so the name is free at once. Bindings are left alone and
   * resolve as stale.
   */
  deleteSkillSource(name: string): Promise<boolean>;
  listSkillImports(scopes: readonly SkillImportScope[]): Promise<SkillImportRecord[]>;
  /** Idempotent: importing twice returns the existing row. */
  addSkillImport(scope: SkillImportScope, sourceName: string, importedByUserId?: number): Promise<SkillImportRecord>;
  removeSkillImport(scope: SkillImportScope, sourceName: string): Promise<boolean>;
  /** Rows for the given scopes; scopes without a row are absent. */
  listSkillBindings(scopes: readonly SkillBindingScope[]): Promise<SkillBindingRecord[]>;
  /** Every scope's row; used to find what still references a package before it is purged. */
  listAllSkillBindings(): Promise<SkillBindingRecord[]>;
  /** Replaces the scope's whole binding row. */
  putSkillBinding(scope: SkillBindingScope, input: SkillBindingInput, updatedByUserId?: number): Promise<SkillBindingRecord>;
  deleteSkillBinding(scope: SkillBindingScope): Promise<boolean>;
}

export interface TaskSnapshotStore {
  setSkills(taskId: string, snapshots: SkillSnapshot[]): Promise<void>;
  getSkills(taskId: string): Promise<SkillSnapshot[]>;
  /**
   * Replaces a task's stored prompt block text.
   *
   * Callers MUST redact before calling: this text carries the MR diff, the
   * GitLab context and the runner environment as they were sent to the agent.
   */
  setPromptBlocks(taskId: string, blocks: PromptBlockSnapshotInput[]): Promise<void>;
  getPromptBlocks(taskId: string): Promise<PromptBlockSnapshot[]>;
  /**
   * Ordinals that still have retained text, without reading any of it.
   *
   * The task detail endpoint is polled every few seconds and only needs to
   * know which blocks are openable; loading hundreds of kilobytes of prompt on
   * every poll to then discard it is the whole cost of the feature for none of
   * the benefit.
   */
  listPromptBlockOrdinals(taskId: string): Promise<Array<{ ordinal: number; contentHash: string }>>;
  /** One block by position, so opening it does not read the rest. */
  getPromptBlock(taskId: string, ordinal: number): Promise<PromptBlockSnapshot | undefined>;
  saveGitLabContextSnapshot(snapshot: GitLabContextSnapshot): Promise<GitLabContextSnapshot>;
  getGitLabContextSnapshot(id: string): Promise<GitLabContextSnapshot | undefined>;
  getLatestGitLabContextSnapshotForTask(taskId: string): Promise<GitLabContextSnapshot | undefined>;
}

export interface PendingPlanVersion {
  artifactId: string;
  planHash: string;
}

export type PlanRevisionTaskInput = CreateTaskInput & (
  | { trigger: "ISSUE_PLAN_REVISED"; issue: IssueRef }
  | { trigger: "MR_FIX_PLAN_REVISED"; mergeRequest: MergeRequestRef; headSha: string; generation: number }
);

export function matchesPendingPlanVersion<T extends { id: string; planHash: string; approvalStatus: string }>(
  artifact: T | undefined | null,
  expected: PendingPlanVersion,
): artifact is T {
  return artifact?.id === expected.artifactId && artifact.planHash === expected.planHash && artifact.approvalStatus === "PENDING";
}

export function matchesApprovedRetry(current: MergeRequestPlanArtifact | undefined, expected: MergeRequestPlanArtifact) {
  return current?.id === expected.id && current.approvalStatus === "APPROVED" &&
    current.updatedAt === expected.updatedAt && current.planHash === expected.planHash &&
    current.approvalNoteId === expected.approvalNoteId && current.approvalActor?.gitlabUserId === expected.approvalActor?.gitlabUserId &&
    !!expected.implementationTaskId && current.implementationTaskId === expected.implementationTaskId;
}

export interface PlanArtifactStore {
  tryCreateApprovedMrRetry(input: CreateTaskInput, expected: MergeRequestPlanArtifact): Promise<CreateTaskResult | undefined>;
  tryCreatePlanRevisionTask(input: PlanRevisionTaskInput, expected: PendingPlanVersion): Promise<CreateTaskResult | undefined>;
  createIssuePlanArtifact(input: CreateIssuePlanArtifactInput): Promise<IssuePlanArtifact>;
  /** A worker must still own the run when it replaces a pending plan. */
  createIssuePlanArtifact(input: CreateIssuePlanArtifactInput, liveRunOwner: string): Promise<IssuePlanArtifact | undefined>;
  getIssuePlanArtifact(id: string): Promise<IssuePlanArtifact | undefined>;
  getIssuePlanArtifactForTask(taskId: string): Promise<IssuePlanArtifact | undefined>;
  getIssuePlanArtifactForSourceToken(id: string, sourceTokenHash: string): Promise<IssuePlanArtifact | undefined>;
  getLatestIssuePlanArtifact(projectId: number, issueIid: number): Promise<IssuePlanArtifact | undefined>;
  listPendingPlanArtifacts(): Promise<PendingPlanArtifact[]>;
  updateIssuePlanArtifactAnnotation(input: UpdateIssuePlanArtifactAnnotationInput): Promise<IssuePlanArtifact | undefined>;
  supersedeIssuePlanArtifact(id: string): Promise<IssuePlanArtifact | undefined>;
  approveIssuePlanArtifact(input: ApproveIssuePlanArtifactInput): Promise<ApproveIssuePlanArtifactResult>;
  retryIssuePlanArtifactImplementation(input: RetryIssuePlanArtifactImplementationInput): Promise<IssuePlanArtifact | undefined>;
  completeIssuePlanDraftMergeRequest(input: CompleteIssuePlanDraftMergeRequestInput): Promise<IssuePlanArtifact | undefined>;
  createIssuePlanAction(input: CreateIssuePlanActionInput): Promise<IssuePlanAction>;
  listIssuePlanActions(projectId: number, issueIid: number, gitlabNoteId?: string): Promise<IssuePlanAction[]>;
  createMergeRequestPlanArtifact(input: CreateMergeRequestPlanArtifactInput): Promise<MergeRequestPlanArtifact>;
  getMergeRequestPlanArtifact(id: string): Promise<MergeRequestPlanArtifact | undefined>;
  getMergeRequestPlanArtifactForTask(taskId: string): Promise<MergeRequestPlanArtifact | undefined>;
  getMergeRequestPlanArtifactForSourceToken(id: string, sourceTokenHash: string): Promise<MergeRequestPlanArtifact | undefined>;
  getLatestMergeRequestPlanArtifact(
    projectId: number,
    mergeRequestIid: number,
    headSha?: string,
    generation?: number,
  ): Promise<MergeRequestPlanArtifact | undefined>;
  updateMergeRequestPlanArtifactAnnotation(
    input: UpdateMergeRequestPlanArtifactAnnotationInput,
  ): Promise<MergeRequestPlanArtifact | undefined>;
  supersedeMergeRequestPlanArtifact(id: string): Promise<MergeRequestPlanArtifact | undefined>;
  approveMergeRequestPlanArtifact(
    input: ApproveMergeRequestPlanArtifactInput,
  ): Promise<ApproveMergeRequestPlanArtifactResult>;
  retryMergeRequestPlanArtifactImplementation(
    input: RetryMergeRequestPlanArtifactImplementationInput,
  ): Promise<MergeRequestPlanArtifact | undefined>;
  createMergeRequestPlanAction(input: CreateMergeRequestPlanActionInput): Promise<MergeRequestPlanAction>;
  listMergeRequestPlanActions(projectId: number, mergeRequestIid: number, gitlabNoteId?: string): Promise<MergeRequestPlanAction[]>;
}

export interface AgentCredentialStore {
  // ---- Agent credential scope (#82) ----

  createCredential(input: CreateCredentialInput): Promise<AgentCredentialRecord>;
  /** Internal use only: the returned rows carry secret material. */
  getCredential(id: string): Promise<AgentCredentialRecord | undefined>;
  /** Internal use only: the returned rows carry secret material. */
  listCredentialsByOwner(ownerGitlabUserId: number): Promise<AgentCredentialRecord[]>;
  /** Internal use only: the returned rows carry secret material. */
  listAllCredentials(): Promise<AgentCredentialRecord[]>;
  listCredentialSummariesByOwner(ownerGitlabUserId: number): Promise<CredentialSummary[]>;
  listAllCredentialSummaries(): Promise<CredentialSummary[]>;
  updateCredential(id: string, patch: UpdateCredentialPatch, expected?: CredentialUpdateGuard): Promise<AgentCredentialRecord | undefined>;
  deleteCredential(id: string): Promise<boolean>;

  createCredentialBinding(input: CreateCredentialBindingInput, select?: boolean | "append"): Promise<CredentialBindingRecord>;
  getCredentialBinding(id: string): Promise<CredentialBindingRecord | undefined>;
  prioritizeCredentialBinding(
    id: string,
    boundAt: string,
    runner?: AgentName,
  ): Promise<CredentialBindingRecord | undefined>;
  updateCredentialFallbacks(expected: CredentialBindingRecord, ids: string[]): Promise<boolean>;
  updateCredentialBindingModelMapping(
    id: string,
    modelMapping: Record<string, string>,
    expected?: { modelMapping?: Record<string, string> },
  ): Promise<CredentialBindingRecord | undefined>;
  deleteCredentialBinding(id: string, expected?: CredentialBindingRecord): Promise<boolean>;
  listCredentialBindingsByCredential(credentialId: string): Promise<CredentialBindingRecord[]>;
  listCredentialBindingsByTarget(
    targetKind: CredentialTargetKind,
    targetRef?: string,
  ): Promise<CredentialBindingWithCredential[]>;
  listCredentialBindingsForTargets(
    targets: readonly CredentialBindingTarget[],
  ): Promise<CredentialBindingWithCredential[]>;
  /**
   * Distinct bound scopes of one kind, with how many credentials each carries.
   * The scope picker uses it to list "已绑定的范围" without paging through every
   * project the caller belongs to: bindings are few, memberships are not.
   * Membership filtering is the caller's job — this is a plain table read.
   */
  countCredentialBindingsByTargetKind(
    targetKind: Exclude<CredentialTargetKind, "system">,
  ): Promise<Array<{ targetRef: string; bindingCount: number }>>;
  createProxyTaskToken(input: CreateProxyTaskTokenInput): Promise<ProxyTaskTokenRecord>;
  /**
   * Primary-key read with no expiry/revocation filtering: the verdict belongs to
   * the caller, which needs to tell "no such token" apart from "revoked" and
   * "expired" when writing tests and debugging a 401.
   */
  getProxyTaskToken(tokenHash: string): Promise<ProxyTaskTokenRecord | undefined>;
  /**
   * Idempotent bulk revoke: only rows whose `revokedAt` is still null are
   * touched, and the return value is how many this call actually flipped. The
   * taskId targets business tokens unless sessionId is supplied; credentialId
   * targets every scope, and tokenHash targets one exact persisted launch.
   */
  revokeProxyTaskTokens(
    filter: ProxyTaskTokenFilter,
    revokedAt?: string,
  ): Promise<number>;
}

export interface GitLabUserCredentialStore {
  upsertGitLabUserCredential(input: GitLabUserCredential): Promise<GitLabUserCredential>;
  getGitLabUserCredentialBySelectorHash(selectorHash: string): Promise<GitLabUserCredential | undefined>;
  getGitLabUserCredential(gitlabUserId: number): Promise<GitLabUserCredential | undefined>;
  replaceGitLabUserTokens(
    gitlabUserId: number,
    expectedSelectorHash: string,
    patch: Pick<GitLabUserCredential, "encryptedAccessToken" | "encryptedRefreshToken" | "accessTokenExpiresAt" | "scopes">,
  ): Promise<GitLabUserCredential | undefined>;
  deleteGitLabUserCredential(gitlabUserId: number, expectedSelectorHash: string): Promise<void>;
}

export interface PreferenceSettingsStore {
  /** Explicit language choices (including "none") stop inheritance. No project instructions are needed. */
  listPromptLanguageOverrides(): Promise<{ projectIds: number[]; groupPaths: string[] }>;
  // ---- Run preference (#82) ----

  getRunPreference(scope: RunPreferenceScope): Promise<RunPreferenceRecord | undefined>;
  /**
   * Fetches several scopes at once for resolution. Scopes with no row are
   * simply absent; the order is unspecified, callers sort by their own chain.
   */
  listRunPreferences(scopes: readonly RunPreferenceScope[]): Promise<RunPreferenceRecord[]>;
  /**
   * Creates the row when absent, otherwise merges the patch field by field.
   * An empty patch still creates an empty row, and a row emptied by the patch
   * is kept: "explicitly cleared at this level" and "never configured here"
   * are different answers for the resolver, and only `deleteRunPreference`
   * means the latter.
   */
  upsertRunPreference(
    scope: RunPreferenceScope,
    patch: RunPreferencePatch,
    updatedByUserId?: number | null,
  ): Promise<RunPreferenceRecord>;
  deleteRunPreference(scope: RunPreferenceScope): Promise<boolean>;

  // ---- Scope settings (review-view-design §14.8) ----

  /** The project's switches; defaults when it never saved any. */
  getProjectSettings(projectId: number): Promise<ProjectSettingsRecord>;
  updateProjectSettings(
    projectId: number,
    patch: ProjectSettingsPatch,
    updatedByUserId?: number,
  ): Promise<ProjectSettingsRecord>;
  /** One record per requested path, in the order asked; defaults for a group that never saved any. */
  listGroupSettings(groupPaths: readonly string[]): Promise<GroupSettingsRecord[]>;
  updateGroupSettings(
    groupPath: string,
    patch: GroupSettingsPatch,
    updatedByUserId?: number,
  ): Promise<GroupSettingsRecord>;
  getSystemSettings(): Promise<SystemSettingsRecord>;
  updateSystemSettings(patch: SystemSettingsPatch, updatedByUserId?: number): Promise<SystemSettingsRecord>;
}

export interface MergeRequestLifecycleStore {
  listOpenMergeRequestLifecyclesByCredential(credentialId: string): Promise<MergeRequestLifecycle[]>;
  createContextClearMarker(input: CreateContextClearMarkerInput): Promise<ContextClearMarker>;
  getLatestContextClearMarker(input: GetLatestContextClearMarkerInput): Promise<ContextClearMarker | undefined>;
  getMergeRequestLifecycle(projectId: number, mergeRequestIid: number): Promise<MergeRequestLifecycle | undefined>;
  listOpenMergeRequestLifecycles(): Promise<MergeRequestLifecycle[]>;
  upsertMergeRequestLifecycle(input: MergeRequestLifecycleInput): Promise<MergeRequestLifecycle>;
  closeMergeRequestLifecycle(
    projectId: number,
    mergeRequestIid: number,
    options?: CloseMergeRequestLifecycleOptions,
  ): Promise<MergeRequestLifecycle | undefined>;
}

export interface TaskLogStore {
  hasCodexUsageReceipt?(receipt: CodexUsageReceipt): Promise<boolean>;
  recordPlanQuestionUsage(usage: PlanQuestionUsage): Promise<void>;
  recordModelRequest(receipt: import("./model-request.ts").ModelRequestReceipt): Promise<void>;
  addLog(taskId: string, stream: AgentLog["stream"], message: string, usage?: TokenUsageCredential): Promise<AgentLog>;
  getLogs(taskId: string, options?: { operatorDetail: boolean }): Promise<AgentLog[]>;
  getRetainedDockerReviewReportLogs?(task: Pick<Task, "id" | "generation" | "headSha">): Promise<AgentLog[] | undefined>;
  /** Task-scoped insertion order; global sequence gaps do not prove retention loss. */
  getLogPage(taskId: string, input?: GetLogPageInput): Promise<TaskLogPage>;
  /** `filter.projectId` drops events without a project id (ingested before the column existed). */
  listTokenUsageEvents(startAt: string, endAt: string, filter?: TokenUsageEventFilter): Promise<TokenUsageEvent[]>;
  listTaskUsageSamples(projectId: number, taskId: string): Promise<AgentTokenUsageSample[]>;
  /** Current local OAuth identities only, without loading token material. */
  listUsageActorNames(gitlabUserIds: number[]): Promise<Map<number, string>>;
  backfillTokenUsage(): Promise<number>;
}

export interface AuditStore {
  createAuditEvent(input: CreateAuditEventInput): Promise<AuditEvent>;
  listAuditEvents(filter: AuditEventFilter): Promise<AuditEvent[]>;
}

export interface SessionStore {
  bindDockerLiveTurnNote?(input: DockerLiveTurnNoteInput): Promise<boolean>;
  consumeAxMrSessionNote?(projectId: number, mergeRequestIid: number, noteId: number): Promise<boolean>;
  createSession(
    taskId: string,
    agent: AgentName,
    attachTokenHash: string | undefined,
    expiresAt: string,
    context?: CreateSessionContext,
  ): Promise<AgentSession>;
  getSession(taskId: string): Promise<AgentSession | undefined>;
  closeSession(taskId: string, expectedSessionId?: string, expectedGitlabUserId?: number, expectedOpenedAt?: string): Promise<AgentSession | undefined>;
  bindSessionUser(taskId: string, gitlabUserId: number, gitlabUsername: string): Promise<AgentSession | undefined>;
  setSessionAttachToken(taskId: string, tokenHash: string, gitlabUserId: number, expiresAt: string): Promise<AgentSession | undefined>;
  consumeSessionAttachToken(taskId: string, tokenHash: string, now: string): Promise<AgentSession | undefined>;
  resolveLatestOpenMergeRequestSession(
    projectId: number,
    mergeRequestIid: number,
    now: string,
  ): Promise<OpenMergeRequestSession | undefined>;
  /** Every durable OPEN Session of one MR, regardless of which replica owns its runtime. */
  listOpenMergeRequestSessions(projectId: number, mergeRequestIid: number): Promise<OpenMergeRequestSession[]>;
  closeExpiredOpenSessions(now: string, target?: ExpiringSessionTarget, onRowFailure?: (taskId: string) => void): Promise<ExpiredSession[]>;
  closeOpenSessions(now?: string, onRowFailure?: (taskId: string) => void): Promise<string[]>;
}

export interface WebhookInboxStore {
  // ---- Webhook inbox (docs/operations/webhook-inbox.md) ----
  enqueueWebhookInboxEntry(input: EnqueueWebhookInboxInput): Promise<WebhookInboxEntry>;
  /**
   * Leases up to `limit` due rows — PENDING past `nextAttemptAt`, or REPLAYING
   * whose lease expired (the replaying process died) — oldest due first. A row
   * is handed to exactly one caller even when two claim at once.
   */
  claimDueWebhookInboxEntries(input: ClaimWebhookInboxInput): Promise<WebhookInboxEntry[]>;
  settleWebhookInboxEntry(input: SettleWebhookInboxInput): Promise<WebhookInboxEntry | undefined>;
  /** Newest first. */
  listWebhookInboxEntries(filter?: { statuses?: readonly WebhookInboxStatus[]; limit?: number }): Promise<WebhookInboxEntry[]>;
  /** Deletes SUCCEEDED / FAILED rows completed before `completedBefore`; returns how many. */
  pruneWebhookInboxEntries(completedBefore: string): Promise<number>;
}

/** Dispatch fence for an ordinary exec inside a retained Docker workspace. */
export interface DockerRetainedExecutionIntent {
  taskId: string;
  runOwner: string;
  containerName: string;
  containerId: string;
  imageId: string;
  workspacePath: string;
  headSha: string;
  execId?: string;
  commandHash?: string;
  serverPublishedMr?: true;
  engineId?: string;
}

export interface ProjectQueueHistoryQuery {
  projectId: number;
  trigger: TriggerType;
  agent: Task["agent"];
  since: string;
  before: string;
  limit: number;
}

export interface TaskQueueStore {
  recordDockerRetainedExecution(input: DockerRetainedExecutionIntent): Promise<boolean>;
  /** Applied Prisma migrations (系统设置 · 版本信息); absent on stores without a migration table. */
  appliedMigrations?(): Promise<{ count: number; latest: string } | undefined>;
  createTask(input: CreateTaskInput): Promise<Task>;
  tryCreateTask(input: CreateTaskInput): Promise<CreateTaskResult>;
  findGitLabReviewNoteTask(input: CreateTaskInput): Promise<Task | undefined>;
  reserveMergeRequestReviewTask(input: CreateTaskInput): Promise<ReserveMergeRequestReviewTaskResult>;
  finalizeMergeRequestReviewTask(input: FinalizeMergeRequestReviewTaskInput): Promise<FinalizeMergeRequestReviewTaskResult>;
  cancelMergeRequestReviewTask(input: CancelMergeRequestReviewTaskInput): Promise<CancelMergeRequestReviewTaskResult>;
  listTasks(): Promise<Task[]>;
  /**
   * One page of the task queue, newest first.
   *
   * Separate from `listTasks` on purpose: `listTasks` is used by internal
   * callers that genuinely need every task (dashboard aggregation, reconcile),
   * while this is the console's paged read.
   */
  listTaskPage(input: ListTaskPageInput): Promise<TaskPage>;
  /** One page of the queue grouped by MR / issue, newest activity first. */
  listProjectStars(gitlabUserId: number): Promise<number[]>;
  setProjectStar(gitlabUserId: number, projectId: number, starred: boolean): Promise<void>;
  listTaskGroupPage(input: ListTaskGroupPageInput): Promise<TaskGroupPage>;
  /** Every task of one group, review-view tasks included, newest first. */
  listTaskGroupTasks(groupKey: string): Promise<Task[]>;
  listTasksAwaitingActorOAuth(gitlabUserId: number): Promise<Task[]>;
  getTask(id: string): Promise<Task | undefined>;
  isBrowserRecordingPending?(taskId: string): Promise<boolean>;
  /** Tasks with these ids, in no particular order; unknown ids are skipped. */
  listTasksByIds(ids: readonly string[]): Promise<Task[]>;
  updateTask(id: string, patch: UpdateTaskPatch): Promise<Task>;
  updateTaskIfStatus(id: string, status: Task["status"], patch: UpdateTaskPatch): Promise<Task | undefined>;
  updateTaskIfStatusAndRunOwner(
    id: string,
    status: Task["status"],
    runOwner: string,
    patch: UpdateTaskPatch,
  ): Promise<Task | undefined>;
  setTaskPayloadKeyIfStatus(input: SetTaskPayloadKeyIfStatusInput): Promise<Task | undefined>;
  checkpointRunnerExecution(input: CheckpointRunnerExecutionInput): Promise<Task | undefined>;
  claimStatusNoteCreation(id: string, reportClaim?: StatusNoteReportClaim): Promise<Task | undefined>;
  claimProcessTask(input: ClaimProcessTaskInput): Promise<Task | undefined>;
  /** Advance one capacity retry after the owning worker finishes. The claim still checks capacity. */
  releaseProjectSlot(taskId: string, runOwner: string, now: Date): Promise<string | undefined>;
  projectSlotActor(taskId: string): Promise<{ releasedAt: Date | null } | undefined>;
  listRecoverableProcessTasks(now: string): Promise<Task[]>;
  /** Every PENDING or RUNNING task, oldest first, whatever its claim (read-only; the startup warning about AX tasks left without AX reads it). */
  listUnfinishedTasks(): Promise<Task[]>;
  listRecoverableReportTasks(): Promise<Task[]>;
  claimReportRetry(
    id: string,
    reportAttempts: number,
    nextReportAt: string,
    claimUntil: string,
  ): Promise<Task | undefined>;
  updateTaskIfReportState(input: UpdateTaskIfReportStateInput): Promise<Task | undefined>;
  appendPendingMergeRequestAutoFixSource(input: AppendPendingMergeRequestAutoFixSourceInput): Promise<Task | undefined>;
  updateTaskIfStatusAndMergeRequestLifecycleNotClosed(
    id: string,
    status: Task["status"],
    projectId: number,
    mergeRequestIid: number,
    patch: UpdateTaskPatch,
  ): Promise<Task | undefined>;
  pendingTasks(): Promise<Task[]>;
  listActiveMergeRequestTasks(projectId: number, mergeRequestIid: number, options?: { includePrivate?: boolean }): Promise<Task[]>;
  /**
   * Whether this MR has ever had an automatic review task (`MR_ASSIGNED_REVIEW`
   * or `MR_UPDATED_REVIEW`), in any status. A failed review leaves no trace on
   * the lifecycle row, and other MR tasks create one, so this is what tells
   * "already had a review attempt" apart from "first review still owed".
   */
  hasAutomaticMergeRequestReviewTask(projectId: number, mergeRequestIid: number): Promise<boolean>;
  /**
   * The distinct source project ids recorded on the tasks of each listed MR
   * (`null` where a task recorded none). An MR with no tasks is absent. Used to
   * keep fork MRs' workspaces out of CodeGraph seeding (codegraph-seed.ts).
   */
  listMergeRequestSourceProjectIds(projectId: number, mergeRequestIids: number[]): Promise<Map<number, Array<number | null>>>;
  listActiveMergeRequestPlanTasks(
    projectId: number,
    mergeRequestIid: number,
    headSha?: string,
    generation?: number,
  ): Promise<Task[]>;
  getLatestMergeRequestNoPlanTask(
    projectId: number,
    mergeRequestIid: number,
    headSha: string,
    generation: number,
  ): Promise<Task | undefined>;
  listActiveIssuePlanTasks(projectId: number, issueIid: number): Promise<Task[]>;
  getLatestIssueContextTask(projectId: number, issueIid: number, options?: { finishedOnly?: boolean }): Promise<Task | undefined>;
  getLatestMergeRequestContextTask(
    projectId: number,
    mergeRequestIid: number,
    headSha?: string,
    generation?: number,
  ): Promise<LatestMergeRequestContextTask | undefined>;
  /**
   * The MR's most recently started review, fix or plan task (`MERGE_REQUEST_SESSION_SOURCE_TRIGGERS`), whatever its
   * status. `/session open` reads its runner record to say why there is no container to resume (phase 2 2.10-4).
   */
  getLatestStartedMergeRequestTask(projectId: number, mergeRequestIid: number): Promise<Task | undefined>;
  findSubstrateMergeRequestSessionSource(projectId: number, mergeRequestIid: number, headSha: string, generation: number): Promise<Task | undefined>;
  /**
   * §2.2.12 range and estimate: when the bot first served the project (its
   * earliest task or token usage event: tasks are purged after
   * `terminalTaskTtlDays`, usage events are kept), the MRs with a retained
   * review task, and when the earliest retained review task was created.
   */
  getProjectTaskSummary(projectId: number): Promise<ProjectTaskSummary>;
  /** A project's tasks of one trigger, newest first. */
  listProjectTasksByTrigger(projectId: number, trigger: TriggerType, limit: number): Promise<Task[]>;
  /** Public first claims, newest creation first. Never read prompts or task payloads for queue estimates. */
  listProjectQueueHistory(input: ProjectQueueHistoryQuery): Promise<{ createdAt: string; startedAt: string }[]>;
  /**
   * Project profile §2.7.1: ids of the projects that have any task besides
   * the profile's own system tasks (`PROFILE_SYSTEM_TRIGGERS`), ascending.
   */
  listIntegratedProjectIds(): Promise<number[]>;
  /** Undefined scope is reserved for authorized global readers. */
  listConnectedProjects(projectIds?: readonly number[]): Promise<ConnectedProject[]>;
  /**
   * The project's `path_with_namespace` as its newest task recorded it (from
   * the webhook), or undefined when no task is kept. A trusted path: a
   * console request's `?path=` is only what the caller claims.
   */
  getKnownProjectPath(projectId: number): Promise<string | undefined>;
  /** The newest task with this dedupe key, any status (a deployment-wide once-a-day job, project-profile §2.5.2). */
  findTaskByDedupeKey(dedupeKey: string): Promise<Task | undefined>;
  /**
   * Re-redacts text this task has ALREADY stored. Idempotent.
   *
   * Exists because two of the three writers run before the run's credential
   * tokens are known: the GitLab context snapshot is saved during preparation,
   * and a token the container's CLI refreshes mid-run did not exist at any
   * write. This is the sweep that closes both gaps once the run is over.
   *
   * Two redactors, because the two gaps are different sizes. Logs and prompt
   * blocks went through the task-level redactor on the way in, so only values
   * that appeared LATER are still missing; the snapshot went in with neither,
   * so it needs the run's full set.
   *
   * `contentHash` is deliberately not recomputed: it proves which prompt ran,
   * while the text is only for reading.
   */
  redactStoredTaskText(
    taskId: string,
    redactors: { text: SecretRedactor; snapshot: SecretRedactor },
  ): Promise<RedactStoredTaskTextResult>;
  applyRetention(input: ApplyRetentionInput): Promise<RetentionSweepResult>;
}

export interface TaskStore extends
  TaskQueueStore,
  ProjectProfileStore,
  ReviewViewStore,
  PlanArtifactStore,
  TaskSnapshotStore,
  SkillRegistryStore,
  AgentCredentialStore,
  GitLabUserCredentialStore,
  PreferenceSettingsStore,
  MergeRequestLifecycleStore,
  TaskLogStore,
  AuditStore,
  SessionStore,
  WebhookInboxStore {}

function isWebhookInboxEntryDue(entry: WebhookInboxEntry, now: string): boolean {
  return (entry.status === "PENDING" && entry.nextAttemptAt <= now) ||
    (entry.status === "REPLAYING" && entry.claimUntil !== undefined && entry.claimUntil < now);
}

/**
 * Whether a task sorts strictly after a cursor in the newest-first order.
 *
 * Mirrors the Postgres `createdAt < c OR (createdAt = c AND id < c.id)` keyset
 * exactly, so a cursor means the same thing in both stores.
 */
function comesAfterCursor(task: Task, cursor: TaskPageCursor): boolean {
  const byTime = task.createdAt.localeCompare(cursor.createdAt);
  return byTime < 0 || (byTime === 0 && task.id.localeCompare(cursor.id) < 0);
}

function statusCountsByProject(tasks: Task[], countAll: (task: Task) => boolean = () => true): TaskProjectStatusCounts[] {
  const byProject = new Map<number, TaskProjectStatusCounts>();
  for (const task of tasks) {
    const counts = byProject.get(task.project.id)
      ?? { projectId: task.project.id, all: 0, running: 0, blocked: 0, failed: 0, completed: 0 };
    if (countAll(task)) counts.all += 1;
    for (const name of ["running", "blocked", "failed", "completed"] as const) {
      if (taskMatchesFilter(task, name)) {
        counts[name] += 1;
      }
    }
    byProject.set(task.project.id, counts);
  }
  return [...byProject.values()];
}

export class InMemoryStore implements TaskStore {
  private readonly tasks = new Map<string, Task>();
  private readonly dockerRetainedExecutions = new Map<string, DockerRetainedExecutionIntent>();
  private readonly proxyTaskTokens = new Map<string, ProxyTaskTokenRecord>();
  private readonly auditEvents = new Map<string, AuditEvent>();
  private readonly logs = new Map<string, AgentLog[]>();
  private readonly logSequences = new WeakMap<AgentLog, bigint>();
  private nextLogSequence = 0n;
  private readonly tokenUsageStates = new Map<string, AgentTokenUsageParserState>();
  private readonly tokenUsageEvents = new Map<string, TokenUsageEvent>();
  private readonly sessions = new Map<string, AgentSession>();
  private readonly gitlabUserCredentials = new Map<number, GitLabUserCredential>();
  private readonly agentCredentials = new Map<string, AgentCredentialRecord>();
  private readonly credentialBindings = new Map<string, CredentialBindingRecord>();
  /** Keyed by `scopeKind:scopeRef`, which makes the system row unique by construction. */
  private readonly runPreferences = new Map<string, RunPreferenceRecord>();
  private readonly projectSettings = new Map<number, ProjectSettingsRecord>();
  private readonly groupSettings = new Map<string, GroupSettingsRecord>();
  private systemSettings: SystemSettingsRecord | undefined;
  /** Keyed by `scopeKind:scopeRef`. */
  /** Project profile phase 3 dependency tables (§3.3). */
  private readonly dependencyTables = new InMemoryDependencyTables();
  private readonly profileRules = new Map<string, ProfileRule[]>();
  private readonly profileSettings = new Map<string, ProfileSettings>();
  private readonly profileHarvestStates = new Map<number, ProfileHarvestStateRecord>();
  private readonly profileBackfills = new Map<number, ProfileBackfillRecord>();
  /** Keyed by `reviewTaskId:findingIndex`. */
  private readonly findingOutcomes = new Map<string, FindingOutcomeRecord>();
  private readonly skills = new Map<string, SkillSnapshot[]>();
  private readonly skillSources = new Map<string, SkillSourceRecord>();
  private readonly skillImports = new Map<string, SkillImportRecord>();
  private readonly skillBindings = new Map<string, SkillBindingRecord>();
  private readonly promptBlocks = new Map<string, PromptBlockSnapshot[]>();
  private readonly gitLabContextSnapshots = new Map<string, GitLabContextSnapshot>();
  private readonly issuePlanArtifacts = new Map<string, IssuePlanArtifact>();
  private readonly issuePlanActions = new Map<string, IssuePlanAction>();
  private readonly mergeRequestPlanArtifacts = new Map<string, MergeRequestPlanArtifact>();
  private readonly mergeRequestPlanActions = new Map<string, MergeRequestPlanAction>();
  private readonly contextClearMarkers = new Map<string, ContextClearMarker>();
  private readonly mergeRequestLifecycles = new Map<string, MergeRequestLifecycle>();
  private readonly mergeRequestLocks = new Map<string, Promise<void>>();
  private readonly reviewViews = new Map<string, ReviewViewRecord>();
  private readonly webhookInbox = new Map<string, WebhookInboxEntry>();
  /** Keyed by `viewId:gitlabUserId`. */
  private readonly reviewViewViewerStates = new Map<string, ReviewViewViewerState & { viewId: string; updatedAt: string }>();
  private readonly reviewViewComparisons = new Map<string, ReviewViewComparisonRecord>();
  /** §19.3.2, keyed by `viewId\0key`; dropped with the view. */
  private readonly reviewViewDiffs = new Map<string, ReviewViewDiffRecord>();
  /** §18.8.3, keyed by viewId; dropped with the view. */
  private readonly reviewViewHovers = new Map<string, {
    status: ReviewViewHoverStatus;
    summary: Omit<ReviewViewHoverSummary, "updatedAt">;
    files: Map<string, ReviewViewHoverFile>;
    snippets?: Map<string, ReviewViewHoverSnippet>;
    references?: ReviewViewHoverReferenceTable;
    docs?: Map<string, ReviewViewComponentDoc>;
    updatedAt: string;
  }>();
  private lastSessionCreatedAtMs = 0;

  async createTask(input: CreateTaskInput): Promise<Task> {
    return (await this.tryCreateTask(input)).task;
  }

  async tryCreateTask(input: CreateTaskInput): Promise<CreateTaskResult> {
    return this.tryCreateTaskUnlocked(input);
  }

  async tryCreateApprovedMrRetry(input: CreateTaskInput, expected: MergeRequestPlanArtifact) {
    const latest = this.latestMergeRequestPlanArtifact(expected.projectId, expected.mergeRequestIid, expected.headSha, expected.generation);
    if (!latest || !matchesApprovedRetry(latest, expected)) return undefined;
    const prior = this.tasks.get(latest.implementationTaskId!);
    if (prior?.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || (prior.status !== "FAILED" && prior.status !== "CANCELLED") ||
      Object.hasOwn(prior.payload ?? {}, "mrPublication") || Object.hasOwn(prior.payload ?? {}, "substrateApprovedMrPublication")) return undefined;
    const result = this.tryCreateTaskUnlocked(input);
    if (result.created) this.mergeRequestPlanArtifacts.set(latest.id, {
      ...latest, implementationTaskId: result.task.id, updatedAt: new Date().toISOString(),
    });
    return result;
  }

  async tryCreatePlanRevisionTask(input: PlanRevisionTaskInput, expected: PendingPlanVersion): Promise<CreateTaskResult | undefined> {
    const latest = input.trigger === "ISSUE_PLAN_REVISED"
      ? this.latestIssuePlanArtifact(input.project.id, input.issue.iid)
      : this.latestMergeRequestPlanArtifact(input.project.id, input.mergeRequest.iid, input.headSha, input.generation);
    if (!matchesPendingPlanVersion(latest, expected)) return undefined;
    const active = this.activePlanAsideFrom(latest);
    if (active) return { task: active, created: false, conflict: true };
    return this.tryCreateTaskUnlocked({ ...input, dedupeAcrossStatuses: true });
  }

  private activePlanAsideFrom(artifact: IssuePlanArtifact | MergeRequestPlanArtifact): Task | undefined {
    return Array.from(this.tasks.values()).find(task =>
      task.id !== artifact.taskId && task.project.id === artifact.projectId &&
      (task.status === "PENDING" || task.status === "RUNNING") &&
      ("mergeRequestIid" in artifact
        ? task.mergeRequest?.iid === artifact.mergeRequestIid && task.headSha === artifact.headSha &&
          (task.generation ?? 1) === artifact.generation && (task.trigger === "MR_FIX_PLAN" || task.trigger === "MR_FIX_PLAN_REVISED")
        : task.issue?.iid === artifact.issueIid && (task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED")));
  }

  async findGitLabReviewNoteTask(input: CreateTaskInput): Promise<Task | undefined> {
    const noteId = verifiedGitLabReviewNoteId(input);
    if (noteId !== undefined) return this.lookupGitLabReviewNote(input, noteId);
  }

  private lookupGitLabReviewNote(input: CreateTaskInput, noteId: number): Task | undefined {
    const source = gitLabReviewNoteSource(input.payload);
    return Array.from(this.tasks.values()).find(task =>
      task.trigger === "SLASH_REVIEW" && task.command?.kind === "review" && task.project.id === input.project.id &&
      task.mergeRequest?.iid === input.mergeRequest?.iid &&
      ((gitLabWebhookNoteId(task.payload) === noteId && (task.rerunReason === GITLAB_REVIEW_NOTE_RERUN_REASON ||
        (!task.rerunReason && source !== undefined && isDeepStrictEqual(gitLabReviewNoteSource(task.payload), source)))) ||
        this.logs.get(task.id)?.some(log => log.stream === "gitlab" && log.message === gitLabJoinedReviewNoteMessage(noteId))));
  }

  private tryCreateTaskUnlocked(input: CreateTaskInput): CreateTaskResult {
    const dedupeKey = makeTaskDedupeKey(input);
    const reviewNoteId = verifiedGitLabReviewNoteId(input);
    if (input.terminalStatus) {
      const priorRecord = Array.from(this.tasks.values()).find((task) => task.dedupeKey === dedupeKey);
      if (priorRecord) {
        return { task: priorRecord, created: false };
      }
      const now = new Date().toISOString();
      const record: Task = {
        ...terminalTaskBase(input, dedupeKey, now),
        status: input.terminalStatus,
        errorMessage: input.errorMessage,
        completedAt: now,
        ...(input.statusNoteState ? { statusNoteState: input.statusNoteState } : {}),
      };
      this.tasks.set(record.id, record);
      return { task: record, created: true };
    }
    if (reviewNoteId !== undefined) {
      const replay = this.lookupGitLabReviewNote(input, reviewNoteId);
      if (replay) return { task: replay, created: false };
    }
    const note = gitLabCommandNote(input);
    if (note) {
      const replay = Array.from(this.tasks.values()).find((task) =>
        task.project.id === input.project.id && task.trigger === input.trigger &&
        task.issue?.iid === input.issue?.iid && task.mergeRequest?.iid === input.mergeRequest?.iid &&
        gitLabCommandNote(task)?.id === note.id);
      if (replay) return { task: replay, created: false, noteReplay: true };
    }
    if (input.dedupeAcrossStatuses || isAxPublicMrQuestionNoteInput(input) ||
        (isNoPlanTaskInput(input) && input.rerunReason !== "manual_task_rerun")) {
      const replay = Array.from(this.tasks.values()).find((task) => task.dedupeKey === dedupeKey);
      if (replay) {
        return { task: replay, created: false };
      }
    }
    const existing = Array.from(this.tasks.values()).find(
      (task) =>
        task.dedupeKey === dedupeKey &&
        (task.status === "PENDING" || task.status === "RUNNING") &&
        (reviewNoteId === undefined || canJoinReviewNote(input, task)),
    );
    if (existing) {
      if (reviewNoteId !== undefined) this.appendLog(existing, "gitlab", gitLabJoinedReviewNoteMessage(reviewNoteId));
      return { task: existing, created: false };
    }
    if (isExclusiveMergeRequestWriteInput(input)) {
      const conflict = Array.from(this.tasks.values()).find((task) =>
        task.project.id === input.project.id &&
        task.mergeRequest?.iid === input.mergeRequest?.iid &&
        task.headSha === input.headSha &&
        (task.generation ?? 1) === (input.generation ?? 1) &&
        (isNoPlanTaskInput(input) ? isMergeRequestPlanOrWritingTask(task) : isMergeRequestWritingTask(task)) &&
        isActiveTask(task),
      );
      if (conflict) {
        return { task: conflict, created: false, conflict: true };
      }
    }

    const task: Task = {
      ...newTaskIdentity(input),
      trigger: input.trigger,
      status: "PENDING",
      project: input.project,
      mergeRequest: input.mergeRequest,
      issue: input.issue,
      agent: input.agent,
      command: input.command,
      dedupeKey,
      triggerActor: input.triggerActor,
      approvalActor: input.approvalActor,
      headSha: input.headSha,
      lastReviewedSha: input.lastReviewedSha,
      processAfter: input.processAfter,
      rerunReason: input.rerunReason,
      generation: input.generation,
      containerId: input.containerId,
      workspacePath: input.workspacePath,
      statusNoteId: input.statusNoteId,
      statusNoteState: input.statusNoteId ? "CREATED" : undefined,
      reportAttempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.tasks.set(task.id, task);
    this.seedTokenUsageStateFromPrevious(task);
    return { task, created: true };
  }

  async createAuditEvent(input: CreateAuditEventInput): Promise<AuditEvent> {
    const event = { ...input, id: randomUUID(), createdAt: new Date().toISOString() };
    this.auditEvents.set(event.id, event);
    return event;
  }

  async recordModelRequest(receipt: import("./model-request.ts").ModelRequestReceipt): Promise<void> {
    const task = this.tasks.get(receipt.taskId);
    if (task?.agent !== "codex" || task.privateReviewQuestion) return;
    const prior = this.auditEvents.get(receipt.id);
    if (prior && (prior.taskId !== receipt.taskId || prior.action !== receipt.action ||
      prior.result !== "usage_missing" || receipt.result !== "processed")) return;
    this.auditEvents.set(receipt.id, {
      ...receipt, projectId: task.project.id, createdAt: prior?.createdAt ?? new Date().toISOString(),
      detail: prior ? completedModelRequestDetail(prior.detail, receipt.detail) : receipt.detail,
    });
  }

  async listAuditEvents(filter: AuditEventFilter): Promise<AuditEvent[]> {
    assertAuditEventFilterSupported(filter);
    const order = filter.order ?? "asc";
    const actions = filter.actions?.length ? new Set<string>(filter.actions) : undefined;
    const matched = [...this.auditEvents.values()]
      .filter((event) =>
        (filter.taskId === undefined || event.taskId === filter.taskId) &&
        (filter.taskIds === undefined || (event.taskId !== undefined && filter.taskIds.includes(event.taskId))) &&
        (filter.detail === undefined || event.detail === filter.detail) &&
        (filter.projectId === undefined || event.projectId === filter.projectId) &&
        (filter.credentialId === undefined || event.credentialId === filter.credentialId) &&
        (actions === undefined || actions.has(event.action)) &&
        (filter.actorGitLabUserId === undefined || event.actor?.gitlabUserId === filter.actorGitLabUserId) &&
        (filter.actorUsername === undefined || event.actor?.username === filter.actorUsername) &&
        (filter.from === undefined || event.createdAt >= filter.from) &&
        (filter.to === undefined || event.createdAt <= filter.to) &&
        (filter.before === undefined || compareAuditEvents(event, filter.before) < 0))
      .sort((a, b) => (order === "desc" ? compareAuditEvents(b, a) : compareAuditEvents(a, b)));
    return filter.limit === undefined ? matched : matched.slice(0, filter.limit);
  }

  async reserveMergeRequestReviewTask(input: CreateTaskInput): Promise<ReserveMergeRequestReviewTaskResult> {
    const mergeRequest = requireMergeRequestForLatestHead(input);
    const headSha = requireHeadShaForLatestHead(input);
    return this.withMergeRequestLock(input.project.id, mergeRequest.iid, async () => {
      const currentLifecycle = await this.getMergeRequestLifecycle(input.project.id, mergeRequest.iid);
      if (input.onlyIfHeadSha !== undefined && currentLifecycle?.headSha !== input.onlyIfHeadSha) return { status: "ignored" };
      const lifecycle = lifecycleForReservation(currentLifecycle, input);
      if (currentLifecycle?.status === "CLOSED" && !lifecycle) {
        return { status: "ignored", reason: "merge_request_closed" };
      }
      if (isStaleOpenLifecycleReservation(currentLifecycle, input)) {
        return { status: "ignored", reason: "stale_lifecycle_generation" };
      }
      const generation = lifecycle?.generation ?? input.generation ?? 1;
      const reopeningLifecycle = currentLifecycle?.status === "CLOSED" && lifecycle?.status === "OPEN";
      const reservationInput = {
        ...input,
        generation,
        ...(reopeningLifecycle ? { containerId: undefined, workspacePath: undefined } : {}),
      };

      if (
        input.rerunReason !== REVIEW_RE_REQUESTED_RERUN_REASON &&
        (this.hasCompletedReviewForHead(input.project.id, mergeRequest.iid, headSha, generation) ||
          lifecycle?.lastReviewedSha === headSha)
      ) {
        return { status: "ignored", reason: "head_sha_already_reviewed" };
      }

      let activeTask = lifecycle?.activeTaskId ? this.tasks.get(lifecycle.activeTaskId) : undefined;
      if (
        activeTask &&
        activeTask.status === "PENDING" &&
        !activeTask.headSha &&
        isAutomaticMergeRequestReviewTrigger(activeTask.trigger)
      ) {
        await this.updateTask(activeTask.id, {
          status: "SUPERSEDED",
          completedAt: new Date().toISOString(),
          errorMessage: "Superseded by known merge request head",
        });
        activeTask = undefined;
      }
      let adoptedLegacyActiveTask = false;
      let preemptedTaskId: string | undefined;
      let creationInput: CreateTaskInput = reservationInput;
      if (!activeTask || !isActiveTask(activeTask)) {
        const headlessRunningTask = this.findRunningHeadlessMergeRequestReviewTask(input.project.id, mergeRequest.iid, generation);
        if (headlessRunningTask) {
          await this.supersedePendingMergeRequestReviewTasks(input.project.id, mergeRequest.iid, generation, new Set([
            headlessRunningTask.id,
            ...(lifecycle?.pendingTaskId ? [lifecycle.pendingTaskId] : []),
          ]));
          const pendingTask = await this.reservePendingLatestHead(reservationInput, lifecycle, headlessRunningTask);
          return { task: summarizeTask(pendingTask), status: "pending_latest_head" };
        }
        await this.supersedePendingHeadlessMergeRequestReviewTasks(input.project.id, mergeRequest.iid, generation);
        activeTask = this.findActiveMergeRequestReviewTask(input.project.id, mergeRequest.iid, lifecycle?.pendingTaskId, generation);
        adoptedLegacyActiveTask = Boolean(activeTask);
      } else {
        await this.supersedePendingHeadlessMergeRequestReviewTasks(input.project.id, mergeRequest.iid, generation);
      }
      if (activeTask && isActiveTask(activeTask)) {
        if (adoptedLegacyActiveTask && activeTask.status === "RUNNING") {
          await this.supersedePendingMergeRequestReviewTasks(input.project.id, mergeRequest.iid, generation, new Set([
            activeTask.id,
            ...(lifecycle?.pendingTaskId ? [lifecycle.pendingTaskId] : []),
          ]));
        }
        const activeHeadSha = activeTask.headSha ?? (
          lifecycle?.activeTaskId === activeTask.id ? lifecycle.activeHeadSha : undefined
        );
        if (activeHeadSha === headSha) {
          await this.adoptActiveMergeRequestReviewTask(reservationInput, lifecycle, activeTask, activeHeadSha);
          if (activeTask.status === "PENDING") {
            return {
              task: summarizeTask(activeTask),
              enqueueTaskId: activeTask.id,
              status: "enqueue",
            };
          }
          return {
            task: summarizeTask(activeTask),
            status: "ignored",
            reason: "head_sha_already_active",
          };
        }

        if (adoptedLegacyActiveTask || !preemptsAutomaticReviewOnHeadChange(activeTask, activeHeadSha, headSha)) {
          const pendingTask = await this.reservePendingLatestHead(reservationInput, lifecycle, activeTask);
          return { task: summarizeTask(pendingTask), status: "pending_latest_head" };
        }
        // Mirror of PrismaTaskStore: the running automatic review on the older
        // head is superseded now and the new head takes the active slot below.
        await this.updateTask(activeTask.id, {
          status: "SUPERSEDED",
          completedAt: new Date().toISOString(),
          errorMessage: PREEMPTED_BY_NEWER_HEAD_MESSAGE,
          runOwner: undefined,
          runClaimUntil: undefined,
          workerPhase: undefined,
        });
        preemptedTaskId = activeTask.id;
        creationInput = inputForPendingLatestHead(reservationInput, activeHeadSha);
      }

      const pendingTask = lifecycle?.pendingTaskId ? this.tasks.get(lifecycle.pendingTaskId) : undefined;
      if (pendingTask && isActiveTask(pendingTask) && pendingTask.headSha !== headSha) {
        await this.updateTask(pendingTask.id, {
          status: "SUPERSEDED",
          completedAt: new Date().toISOString(),
          errorMessage: "Superseded by newer merge request head",
        });
      }
      const reservation = pendingTask && isActiveTask(pendingTask) && pendingTask.headSha === headSha
        ? { task: pendingTask, created: false }
        : this.tryCreateTaskUnlocked(creationInput);
      const activeHeadSha = reservation.task.headSha ?? headSha;
      await this.upsertMergeRequestLifecycleUnlocked({
        projectId: reservationInput.project.id,
        mergeRequestIid: mergeRequest.iid,
        generation,
        generationStartedAt: lifecycle?.generationStartedAt ?? reservationInput.lifecycleEventTime ?? new Date().toISOString(),
        containerId: reservationInput.containerId ?? lifecycle?.containerId ?? "",
        workspacePath: reservationInput.workspacePath ?? lifecycle?.workspacePath ?? "",
        headSha: activeHeadSha,
        lastReviewedSha: lifecycle?.lastReviewedSha,
        activeTaskId: reservation.task.id,
        activeHeadSha,
        pendingTaskId: undefined,
        pendingHeadSha: undefined,
        status: "OPEN",
        closedAt: lifecycle?.closedAt,
      });
      return {
        task: summarizeTask(reservation.task),
        enqueueTaskId: reservation.task.id,
        status: "enqueue",
        ...(preemptedTaskId ? { preemptedTaskId } : {}),
      };
    });
  }

  async finalizeMergeRequestReviewTask(
    input: FinalizeMergeRequestReviewTaskInput,
  ): Promise<FinalizeMergeRequestReviewTaskResult> {
    const task = this.requireTask(input.taskId);
    if (!task.mergeRequest) {
      if (input.runOwner && task.runOwner !== input.runOwner) {
        return { task: summarizeTask(task), shouldReport: false };
      }
      const finalized = await this.updateTask(task.id, finalTaskPatch(task, input));
      return { task: summarizeTask(finalized), shouldReport: true };
    }
    return this.withMergeRequestLock(
      task.project.id,
      task.mergeRequest.iid,
      () => this.finalizeMergeRequestReviewTaskUnlocked(input),
    );
  }

  private async finalizeMergeRequestReviewTaskUnlocked(
    input: FinalizeMergeRequestReviewTaskInput,
  ): Promise<FinalizeMergeRequestReviewTaskResult> {
    const task = this.requireTask(input.taskId);
    if (!task.mergeRequest) {
      if (input.runOwner && task.runOwner !== input.runOwner) {
        return { task: summarizeTask(task), shouldReport: false };
      }
      const finalized = await this.updateTask(task.id, finalTaskPatch(task, input));
      return { task: summarizeTask(finalized), shouldReport: true };
    }
    const lifecycle = await this.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (input.runOwner && task.runOwner !== input.runOwner) {
      return { task: summarizeTask(task), shouldReport: false };
    }
    if (lifecycle?.status === "CLOSED") {
      const cancelled = await this.cancelFinalizingTask(task, input.completedAt);
      return { task: summarizeTask(cancelled), shouldReport: false };
    }

    if (task.status !== "PENDING" && task.status !== "RUNNING") {
      return { task: summarizeTask(task), shouldReport: false };
    }

    // A close/reopen may win between the Worker's last check and this transaction.
    if (lifecycle && task.trigger === "SLASH_REVIEW" && isPinnedSubstrateReview(task) &&
        lifecycle.generation !== (task.generation ?? 1)) {
      const superseded = await this.supersedeTask(task, input);
      return { task: summarizeTask(superseded), shouldReport: false };
    }

    // Scoped public questions own their answer, independent of the MR review slot.
    if (isPublicMergeRequestAsk(task) || readDockerLiveQuestionPin(task)) {
      if (!input.runOwner || task.status !== "RUNNING") return { task: summarizeTask(task), shouldReport: false };
      if (!task.headSha || task.generation === undefined || lifecycle?.status !== "OPEN" ||
          lifecycle.generation !== task.generation || lifecycle.headSha !== task.headSha) {
        const superseded = await this.supersedeTask(task, input);
        return { task: summarizeTask(superseded), shouldReport: false };
      }
      const finalized = await this.updateTask(task.id, { ...finalTaskPatch(task, input), lastReviewedSha: task.lastReviewedSha });
      return { task: summarizeTask(finalized), shouldReport: true };
    }

    // Supersede only when someone else really holds the slot: a live holder,
    // or a lifecycle that has moved past this task's head. A pointer left on a
    // task that already ended (cancelled outside the lifecycle-aware path) at
    // this same head is a free slot, the reading the reservation takes;
    // superseding on it would discard a finished review with no follow-up.
    const activeHolder = lifecycle?.activeTaskId ? this.tasks.get(lifecycle.activeTaskId) : undefined;
    if (
      lifecycle && lifecycle.activeTaskId && !lifecycleMatchesTask(lifecycle, task) &&
      ((activeHolder && isActiveTask(activeHolder)) || headMovedPast(lifecycle.headSha, task.headSha))
    ) {
      const superseded = await this.supersedeTask(task, input);
      return { task: summarizeTask(superseded), shouldReport: false };
    }

    if (lifecycle?.pendingTaskId && lifecycle.pendingHeadSha === task.headSha) {
      const duplicatePendingTask = this.tasks.get(lifecycle.pendingTaskId);
      if (duplicatePendingTask && isActiveTask(duplicatePendingTask)) {
        await this.supersedeTask(duplicatePendingTask, input);
      }
    } else if (lifecycle?.pendingTaskId && lifecycle.pendingHeadSha && lifecycle.pendingHeadSha !== task.headSha) {
      const superseded = await this.supersedeTask(task, input);
      const nextLifecycle = {
        ...lifecycle,
        headSha: lifecycle.pendingHeadSha,
        activeTaskId: lifecycle.pendingTaskId,
        activeHeadSha: lifecycle.pendingHeadSha,
        pendingTaskId: undefined,
        pendingHeadSha: undefined,
        updatedAt: new Date().toISOString(),
      };
      this.mergeRequestLifecycles.set(lifecycle.key, nextLifecycle);
      return {
        task: summarizeTask(superseded),
        shouldReport: false,
        followUpTaskId: lifecycle.pendingTaskId,
      };
    }

    if (task.status !== "RUNNING") {
      return { task: summarizeTask(task), shouldReport: false };
    }

    const finalized = await this.updateTask(task.id, {
      ...finalTaskPatch(task, input),
      reportableGeneration: task.generation ?? lifecycle?.generation ?? 1,
      reportableHeadSha: task.headSha ?? lifecycle?.headSha,
    });
    const key = makeMergeRequestLifecycleKey(task.project.id, task.mergeRequest.iid);
    const nextLifecycle: MergeRequestLifecycle = {
      ...(lifecycle ?? {
        key,
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        generation: task.generation ?? 1,
        generationStartedAt: task.startedAt ?? task.createdAt,
        containerId: task.containerId ?? "",
        workspacePath: task.workspacePath ?? "",
        status: "OPEN" as const,
        updatedAt: new Date().toISOString(),
      }),
      // Never moves the head back: preparation recorded the head the workspace
      // checked out, and a task queued for an older one must not overwrite it
      // (the old-head regression: a /fix finishing wrote its pre-push head back).
      headSha: lifecycle?.headSha ?? task.headSha,
      lastReviewedSha: input.status === "COMPLETED" ? task.headSha : lifecycle?.lastReviewedSha,
      activeTaskId: undefined,
      activeHeadSha: undefined,
      pendingTaskId: undefined,
      pendingHeadSha: undefined,
      updatedAt: new Date().toISOString(),
    };
    this.mergeRequestLifecycles.set(key, nextLifecycle);
    return { task: summarizeTask(finalized), shouldReport: true };
  }

  async cancelMergeRequestReviewTask(
    input: CancelMergeRequestReviewTaskInput,
  ): Promise<CancelMergeRequestReviewTaskResult> {
    const task = this.requireTask(input.taskId);
    if (!task.mergeRequest) {
      return { task: summarizeTask(task), cancelled: false };
    }
    return this.withMergeRequestLock(task.project.id, task.mergeRequest.iid, async () => {
      const currentTask = this.requireTask(input.taskId);
      if (!isActiveTask(currentTask)) {
        return { task: summarizeTask(currentTask), cancelled: false };
      }

      const cancelled = await this.updateTask(currentTask.id, {
        status: "CANCELLED",
        completedAt: input.completedAt,
        ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
        runOwner: undefined,
        runClaimUntil: undefined,
        workerPhase: undefined,
      });
      const lifecycle = await this.getMergeRequestLifecycle(currentTask.project.id, currentTask.mergeRequest!.iid);
      if (
        lifecycle?.status !== "OPEN" ||
        lifecycle.generation !== (currentTask.generation ?? 1)
      ) {
        return { task: summarizeTask(cancelled), cancelled: true };
      }

      if (lifecycle.pendingTaskId === currentTask.id) {
        this.mergeRequestLifecycles.set(lifecycle.key, {
          ...lifecycle,
          pendingTaskId: undefined,
          pendingHeadSha: undefined,
          updatedAt: new Date().toISOString(),
        });
        return { task: summarizeTask(cancelled), cancelled: true };
      }
      if (lifecycle.activeTaskId !== currentTask.id) {
        return { task: summarizeTask(cancelled), cancelled: true };
      }

      const pendingTask = lifecycle.pendingTaskId ? this.tasks.get(lifecycle.pendingTaskId) : undefined;
      const followUpTaskId = pendingTask?.status === "PENDING" &&
          (pendingTask.generation ?? 1) === lifecycle.generation
        ? pendingTask.id
        : undefined;
      const followUpHeadSha = followUpTaskId ? lifecycle.pendingHeadSha ?? pendingTask?.headSha : undefined;
      this.mergeRequestLifecycles.set(lifecycle.key, {
        ...lifecycle,
        ...(followUpHeadSha ? { headSha: followUpHeadSha } : {}),
        activeTaskId: followUpTaskId,
        activeHeadSha: followUpHeadSha,
        pendingTaskId: undefined,
        pendingHeadSha: undefined,
        updatedAt: new Date().toISOString(),
      });
      return { task: summarizeTask(cancelled), cancelled: true, followUpTaskId };
    });
  }

  async listTasks(): Promise<Task[]> {
    return Array.from(this.tasks.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listTaskPage(input: ListTaskPageInput): Promise<TaskPage> {
    // Same total order the Postgres store uses, so a cursor means the same
    // thing in tests as in production.
    const ordered = Array.from(this.tasks.values()).filter(task => !task.privateReviewQuestion).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
    );
    const filter = input.filter ?? "all";
    const matching = ordered.filter((task) => taskMatchesFilter(task, filter));
    // Strictly-past-the-cursor by POSITION, not by locating the cursor row.
    // Looking the row up required it to still exist and still match the filter
    // — but a RUNNING task at a page boundary routinely completes before the
    // next request, and then the lookup failed and the scroll ended early with
    // matching tasks still unread. Comparing positions is also exactly what
    // the Postgres keyset does, so the two stores agree.
    const remaining = input.cursor
      ? matching.filter((task) => comesAfterCursor(task, input.cursor!))
      : matching;
    const tasks = remaining.slice(0, input.limit);
    const last = tasks.at(-1);
    const reachedEnd = tasks.length >= remaining.length;
    if (input.skipStatusCounts) {
      return {
        tasks,
        ...(last && !reachedEnd ? { nextCursor: { createdAt: last.createdAt, id: last.id } } : {}),
        statusCounts: [],
      };
    }
    return {
      tasks,
      ...(last && !reachedEnd ? { nextCursor: { createdAt: last.createdAt, id: last.id } } : {}),
      statusCounts: statusCountsByProject(ordered),
    };
  }

  private readonly projectStars = new Map<number, Set<number>>();

  async listProjectStars(gitlabUserId: number): Promise<number[]> {
    return [...(this.projectStars.get(gitlabUserId) ?? [])];
  }

  async setProjectStar(gitlabUserId: number, projectId: number, starred: boolean): Promise<void> {
    const projects = this.projectStars.get(gitlabUserId) ?? new Set<number>();
    if (starred) projects.add(projectId);
    else projects.delete(projectId);
    this.projectStars.set(gitlabUserId, projects);
  }

  async listTaskGroupPage(input: ListTaskGroupPageInput): Promise<TaskGroupPage> {
    const filter = input.filter ?? "all";
    const projectIds = input.projectIds && new Set(input.projectIds);
    // Same total order inside a group as the Postgres store's latest-task
    // pick, so both name the same task as the group's newest.
    const everyTask = Array.from(this.tasks.values()).filter(task =>
      !task.privateReviewQuestion &&
      (input.projectId === undefined || task.project.id === input.projectId) &&
      (projectIds === undefined || projectIds.has(task.project.id)) &&
      (!input.kind || taskGroupKey(task).startsWith(`${input.kind}:`)));
    const rows = everyTask
      .filter((task) => discoversTaskGroup(task, filter))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const byKey = new Map<string, Task[]>();
    for (const task of rows) {
      if (!taskMatchesFilter(task, filter)) continue;
      const key = taskGroupKey(task);
      const list = byKey.get(key) ?? [];
      list.push(task);
      byKey.set(key, list);
    }
    const ordered = [...byKey.entries()]
      .map(([key, tasks]) => summarizeTaskGroup(key, tasks))
      .sort(compareTaskGroups);
    const remaining = input.cursor
      ? ordered.filter((group) => taskGroupComesAfterCursor(group, input.cursor!))
      : ordered;
    const groups = remaining.slice(0, input.limit);
    const singleObjects = new Map(groups.filter((group) =>
      group.taskCount === 1 && (group.kind === "mr" || group.kind === "issue"))
      .map((group) => [group.key, group]));
    const withViewTasks = new Set<string>();
    for (const task of everyTask) {
      if (!REVIEW_VIEW_CHILD_TRIGGERS.some((trigger) => trigger === task.trigger)) continue;
      const key = taskGroupKey(task);
      const group = singleObjects.get(key);
      if (group && task.id !== group.latestTask.id) withViewTasks.add(key);
    }
    for (const [key, group] of singleObjects) {
      if (!withViewTasks.has(key)) group.expandable = false;
      else if (filter === "all") group.expandable = true;
    }
    const last = groups.at(-1);
    return {
      groups,
      ...(last && groups.length < remaining.length
        ? { nextCursor: { lastActivityAt: last.lastActivityAt, key: last.key } }
        : {}),
      // The "all" tile counts group rows; a status tile counts every task in it (`discoversTaskGroup`).
      statusCounts: input.skipStatusCounts ? [] : statusCountsByProject(everyTask, isTaskGroupRow),
    };
  }

  async listTaskGroupTasks(groupKey: string): Promise<Task[]> {
    return Array.from(this.tasks.values())
      .filter((task) => !task.privateReviewQuestion && taskGroupKey(task) === groupKey)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  async listTasksAwaitingActorOAuth(gitlabUserId: number): Promise<Task[]> {
    return Array.from(this.tasks.values())
      .filter((task) =>
        task.status === "PENDING" &&
        task.awaitingActorOauthUserId === gitlabUserId,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async getTask(id: string): Promise<Task | undefined> {
    return this.tasks.get(id);
  }

  async listTasksByIds(ids: readonly string[]): Promise<Task[]> {
    return [...new Set(ids)].flatMap((id) => {
      const task = this.tasks.get(id);
      return task ? [task] : [];
    });
  }

  private applyTaskPatch(task: Task, patch: UpdateTaskPatch): Task {
    const next = { ...task, ...patch, ...(patch.status === "CANCELLED" && projectStopPatch(task)) };
    this.tasks.set(task.id, next);
    return next;
  }

  async updateTask(id: string, patch: UpdateTaskPatch): Promise<Task> {
    return this.applyTaskPatch(this.requireTask(id), patch);
  }

  async updateTaskIfStatus(id: string, status: Task["status"], patch: UpdateTaskPatch): Promise<Task | undefined> {
    const task = this.tasks.get(id);
    if (!task || task.status !== status) {
      return undefined;
    }
    return this.applyTaskPatch(task, patch);
  }

  async setTaskPayloadKeyIfStatus(input: SetTaskPayloadKeyIfStatusInput): Promise<Task | undefined> {
    const task = this.tasks.get(input.id);
    const owner = input.liveRunOwner ?? input.runOwner;
    if (!task || task.status !== input.status || (owner !== undefined && task.runOwner !== owner) ||
        (input.liveRunOwner !== undefined && !(Date.parse(task.runClaimUntil ?? "") > Date.now()))) {
      return undefined;
    }
    const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload)
      ? task.payload as Record<string, unknown>
      : {};
    if (input.ifAbsent && Object.hasOwn(payload, input.key)) return;
    if (input.retireApprovedExecution) {
      if (!input.liveRunOwner || task.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || !input.retireApprovedExecution.serverPublishedMr
        || payload.mrPublication || !isDeepStrictEqual(input.retireApprovedExecution, this.dockerRetainedExecutions.get(input.id))) return;
      this.dockerRetainedExecutions.delete(input.id);
    }
    const next = { ...task, ...(input.retireApprovedExecution ? { workerPhase: "PREPARING" as const } : {}),
      payload: { ...payload, [input.key]: input.value } };
    this.tasks.set(input.id, next);
    return next;
  }

  async updateTaskIfStatusAndRunOwner(
    id: string,
    status: Task["status"],
    runOwner: string,
    patch: UpdateTaskPatch,
  ): Promise<Task | undefined> {
    const task = this.tasks.get(id);
    if (!task || task.status !== status || task.runOwner !== runOwner) {
      return undefined;
    }
    return this.applyTaskPatch(task, patch);
  }

  async recordDockerRetainedExecution(input: DockerRetainedExecutionIntent): Promise<boolean> {
    const task = this.tasks.get(input.taskId);
    if (!task || task.status !== "RUNNING" || task.workerPhase !== "EXECUTING" || task.runOwner !== input.runOwner ||
        !task.runClaimUntil || Date.parse(task.runClaimUntil) <= Date.now() || task.runnerExecution ||
        task.containerId !== input.containerName || task.workspacePath !== input.workspacePath || task.headSha !== input.headSha) return false;
    const prior = this.dockerRetainedExecutions.get(input.taskId);
    if (prior && (Object.keys({ ...prior, ...input }) as Array<keyof DockerRetainedExecutionIntent>)
      .some(key => input[key] !== prior[key])) return false;
    if (input.serverPublishedMr) {
      if (task.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") return false;
      this.tasks.set(input.taskId, { ...task, payload: { ...task.payload as object, mrImplementation: { ...input } } });
    }
    this.dockerRetainedExecutions.set(input.taskId, { ...input });
    return true;
  }

  async checkpointRunnerExecution(input: CheckpointRunnerExecutionInput): Promise<Task | undefined> {
    const task = this.tasks.get(input.taskId);
    if (!task || task.status !== (input.cleanupStatus ?? "RUNNING") || task.runOwner !== input.runOwner ||
        !task.runClaimUntil || !(Date.parse(task.runClaimUntil) > Date.now()) ||
        (task.runnerExecution?.revision ?? -1) !== input.expectedRevision) return undefined;
    assertRunnerCleanupCheckpoint(task, input);
    assertRunnerExecutionCheckpoint(task.runnerExecution, input.checkpoint);
    assertPreparedRunnerWorkspace(task, input);
    if (input.logs?.some((log) => typeof log.message !== "string" || !["stdout", "stderr", "system"].includes(log.stream))) {
      throw new Error("Invalid execution checkpoint log");
    }
    const next = { ...task, ...input.preparedWorkspace, runnerExecution: structuredClone(input.checkpoint) };
    this.tasks.set(task.id, next);
    for (const log of input.logs ?? []) this.appendLog(next, log.stream, log.message);
    return next;
  }

  async claimStatusNoteCreation(id: string, reportClaim?: StatusNoteReportClaim): Promise<Task | undefined> {
    const task = this.tasks.get(id);
    if (!task || task.statusNoteId) return;
    const successful = task.status === "COMPLETED" || task.status === "COMPLETED_WITH_POLICY_VIOLATION";
    const eligible = reportClaim
      ? (successful || (isReportFailureStatus(task.status) && task.statusNoteState === "RETRYABLE")) &&
        task.reportStatus === "SENDING" && (task.reportAttempts ?? 0) === reportClaim.reportAttempts &&
        task.nextReportAt === reportClaim.nextReportAt &&
        (task.statusNoteState === undefined || task.statusNoteState === "RETRYABLE")
      : isActiveTask(task) && task.statusNoteState === undefined;
    if (!eligible) {
      return undefined;
    }
    const next = { ...task, statusNoteState: "CREATING" as const };
    this.tasks.set(id, next);
    return next;
  }

  async claimProcessTask(input: ClaimProcessTaskInput): Promise<Task | undefined> {
    const task = this.tasks.get(input.taskId);
    if (!task || !isClaimableForProcess(task, input.now)) {
      return undefined;
    }
    const route = processClaimRoute(input, task, task.payload);
    if (!route) return undefined;
    const capacity = input.projectCapacity;
    if (capacity && task.status === "PENDING") {
      const running = [...this.tasks.values()].filter(other => {
        if (other.project.id !== task.project.id || capacity.excludedTriggers.includes(other.trigger)) return false;
        const wait = (other.payload as Record<string, { stoppingOwner?: string; stoppingUntil?: number }> | undefined)?.[PROJECT_CAPACITY_WAIT_KEY];
        return other.status === "RUNNING" || (other.status === "CANCELLED" && !!wait?.stoppingOwner &&
          (wait.stoppingUntil ?? 0) > Date.parse(input.now));
      });
      if (running.length >= capacity.limit) {
        this.tasks.set(task.id, { ...task, ...projectCapacityDelay(task.id, task.payload, capacity) });
        return undefined;
      }
    }
    const lifecycle = input.substrateReview && task.mergeRequest && !this.dockerRetainedExecutions.has(task.id)
      ? this.mergeRequestLifecycles.get(makeMergeRequestLifecycleKey(task.project.id, task.mergeRequest.iid))
      : undefined;
    const next: Task = {
      ...task,
      ...route,
      ...(lifecycle && nativeMrClaimWorkspace(task, lifecycle)),
      status: "RUNNING",
      startedAt: task.startedAt ?? input.now,
      runOwner: input.runOwner,
      runClaimUntil: input.claimUntil,
      workerPhase: input.preserveDockerRetainedPhase && (this.dockerRetainedExecutions.has(task.id) ||
        (task.status === "RUNNING" && task.workerPhase === "EXECUTING" && task.containerId)) ? "EXECUTING" : input.workerPhase,
    };
    this.tasks.set(task.id, next);
    return next;
  }

  async projectSlotActor(_taskId: string): Promise<{ releasedAt: Date | null } | undefined> {
    return undefined;
  }

  async releaseProjectSlot(taskId: string, runOwner: string, now: Date): Promise<string | undefined> {
    const task = this.tasks.get(taskId);
    if (!task) return;
    if (task.status === "CANCELLED") {
      const payload = task.payload as Record<string, { stoppingOwner?: string; stoppingUntil?: number }> | undefined;
      const wait = payload?.[PROJECT_CAPACITY_WAIT_KEY];
      if (wait?.stoppingOwner !== runOwner) return;
      this.tasks.set(taskId, { ...task, payload: { ...payload, [PROJECT_CAPACITY_WAIT_KEY]: {
        taskId, stoppingUntil: wait.stoppingUntil, workerSettledAt: now.getTime(),
      } } });
    } else if (!isReportableStatus(task.status) || (task.runOwner && task.runOwner !== runOwner)) return;
    const retryAt = now.toISOString();
    const waiting = [...this.tasks.values()].filter(row => row.project.id === task.project.id &&
      projectCapacityWaitAttempts(row) && row.processAfter! > retryAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
    if (!waiting) return;
    const data = waiting.payload as Record<string, object>;
    this.tasks.set(waiting.id, { ...waiting, processAfter: retryAt,
      payload: { ...data, [PROJECT_CAPACITY_WAIT_KEY]: { ...data[PROJECT_CAPACITY_WAIT_KEY], retryAt } } });
    return waiting.id;
  }

  async listRecoverableProcessTasks(now: string): Promise<Task[]> {
    const tasks = Array.from(this.tasks.values());
    const expiredRunning = tasks
      .filter((task) => isExpiredRunningProcessTask(task, now))
      .filter((task) => !isSessionCommandTask(task))
      .sort(compareRecoverableRunningTasks);
    const pending = tasks
      .filter((task) => task.status === "PENDING")
      .filter((task) => !isSessionCommandTask(task))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return [...expiredRunning, ...pending];
  }

  async listUnfinishedTasks(): Promise<Task[]> {
    return Array.from(this.tasks.values())
      .filter((task) => task.status === "PENDING" || task.status === "RUNNING")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listRecoverableReportTasks(): Promise<Task[]> {
    return Array.from(this.tasks.values())
      .filter((task) => hasRecoverableReportState(task.reportStatus) || hasTerminalStatusNoteRecoveryState(task))
      .sort(compareRecoverableReportTasks);
  }

  async claimReportRetry(
    id: string,
    reportAttempts: number,
    nextReportAt: string,
    claimUntil: string,
  ): Promise<Task | undefined> {
    const task = this.tasks.get(id);
    if (
      !task ||
      !isClaimableReportSend(task, nextReportAt) ||
      (task.reportAttempts ?? 0) !== reportAttempts ||
      (task.nextReportAt ?? "") !== nextReportAt
    ) {
      return undefined;
    }
    const next = {
      ...task,
      reportStatus: "SENDING" as const,
      nextReportAt: claimUntil,
      lastReportError: "report send in progress",
    };
    this.tasks.set(id, next);
    return next;
  }

  async updateTaskIfReportState(input: UpdateTaskIfReportStateInput): Promise<Task | undefined> {
    const task = this.tasks.get(input.id);
    if (
      !task ||
      task.reportStatus !== input.reportStatus ||
      (task.reportAttempts ?? 0) !== input.reportAttempts ||
      (task.nextReportAt ?? "") !== (input.nextReportAt ?? "")
    ) {
      return undefined;
    }
    const next = { ...task, ...input.patch };
    this.tasks.set(input.id, next);
    return next;
  }

  async appendPendingMergeRequestAutoFixSource(
    input: AppendPendingMergeRequestAutoFixSourceInput,
  ): Promise<Task | undefined> {
    return this.withMergeRequestLock(input.projectId, input.mergeRequestIid, async () => {
      const task = Array.from(this.tasks.values())
        .filter((candidate) =>
          candidate.project.id === input.projectId &&
          candidate.mergeRequest?.iid === input.mergeRequestIid &&
          (candidate.trigger === "MR_AUTO_FIX" || candidate.trigger === "MR_FIX_PLAN") &&
          candidate.status === "PENDING" &&
          candidate.headSha === input.headSha &&
          candidate.dedupeKey.endsWith(`:${input.dedupeSuffix}`)
        )
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (!task) {
        return undefined;
      }
      const next = {
        ...task,
        payload: aggregateAutoFixPayload(task.payload, input),
        processAfter: input.processAfter,
      };
      this.tasks.set(task.id, next);
      return next;
    });
  }

  async updateTaskIfStatusAndMergeRequestLifecycleNotClosed(
    id: string,
    status: Task["status"],
    projectId: number,
    mergeRequestIid: number,
    patch: UpdateTaskPatch,
  ): Promise<Task | undefined> {
    const task = this.tasks.get(id);
    const lifecycle = await this.getMergeRequestLifecycle(projectId, mergeRequestIid);
    if (!task || task.status !== status || lifecycle?.status === "CLOSED") {
      return undefined;
    }
    const next = { ...task, ...patch };
    this.tasks.set(id, next);
    return next;
  }

  async pendingTasks(): Promise<Task[]> {
    return (await this.listTasks()).filter((task) => task.status === "PENDING").reverse();
  }

  async listMergeRequestSourceProjectIds(projectId: number, mergeRequestIids: number[]): Promise<Map<number, Array<number | null>>> {
    const wanted = new Set(mergeRequestIids);
    const result = new Map<number, Array<number | null>>();
    for (const task of await this.listTasks()) {
      const iid = task.mergeRequest?.iid;
      if (task.privateReviewQuestion || task.project.id !== projectId || iid === undefined || !wanted.has(iid)) continue;
      const ids = result.get(iid) ?? [];
      const id = task.mergeRequest?.sourceProject?.id ?? null;
      if (!ids.includes(id)) ids.push(id);
      result.set(iid, ids);
    }
    return result;
  }

  async hasAutomaticMergeRequestReviewTask(projectId: number, mergeRequestIid: number): Promise<boolean> {
    return [...this.tasks.values()].some((task) =>
      task.project.id === projectId &&
      task.mergeRequest?.iid === mergeRequestIid &&
      (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "MR_UPDATED_REVIEW"));
  }

  async listActiveMergeRequestTasks(projectId: number, mergeRequestIid: number, options?: { includePrivate?: boolean }): Promise<Task[]> {
    return (await this.listTasks()).filter((task) =>
      (options?.includePrivate || !task.privateReviewQuestion) && task.project.id === projectId &&
      task.mergeRequest?.iid === mergeRequestIid &&
      (task.status === "PENDING" || task.status === "RUNNING"),
    ).reverse();
  }

  async listActiveMergeRequestPlanTasks(
    projectId: number,
    mergeRequestIid: number,
    headSha?: string,
    generation?: number,
  ): Promise<Task[]> {
    return (await this.listTasks()).filter((task) =>
      task.project.id === projectId &&
      task.mergeRequest?.iid === mergeRequestIid &&
      (headSha === undefined || task.headSha === headSha) &&
      (generation === undefined || task.generation === generation) &&
      isMergeRequestPlanTask(task) &&
      isActiveTask(task),
    ).reverse();
  }

  async getLatestMergeRequestNoPlanTask(
    projectId: number,
    mergeRequestIid: number,
    headSha: string,
    generation: number,
  ): Promise<Task | undefined> {
    return (await this.listTasks()).find((task) =>
      task.project.id === projectId &&
      task.mergeRequest?.iid === mergeRequestIid &&
      task.headSha === headSha &&
      (task.generation ?? 1) === generation &&
      isNoPlanTask(task),
    );
  }

  async listActiveIssuePlanTasks(projectId: number, issueIid: number): Promise<Task[]> {
    return (await this.listTasks()).filter((task) =>
      task.project.id === projectId &&
      task.issue?.iid === issueIid &&
      isIssuePlanTask(task) &&
      isActiveTask(task),
    ).reverse();
  }

  async getLatestIssueContextTask(projectId: number, issueIid: number, options?: { finishedOnly?: boolean }): Promise<Task | undefined> {
    return (await this.listTasks()).find((task) =>
      task.project.id === projectId &&
      task.issue?.iid === issueIid &&
      isIssueContextReuseTask(task) && (!options?.finishedOnly || !isActiveTask(task)),
    );
  }

  async getLatestMergeRequestContextTask(
    projectId: number,
    mergeRequestIid: number,
    _headSha?: string,
    generation?: number,
  ): Promise<LatestMergeRequestContextTask | undefined> {
    const candidates = (await this.listTasks()).filter((task) =>
      task.project.id === projectId &&
      task.mergeRequest?.iid === mergeRequestIid &&
      isMergeRequestContextReuseTask(task),
    );
    const current = candidates.find((task) =>
      (generation === undefined || task.generation === generation)
    );
    if (current) {
      return { task: current, staleLifecycleReference: false };
    }
    const fallback = candidates[0];
    return fallback
      ? { task: fallback, staleLifecycleReference: generation !== undefined && fallback.generation !== generation }
      : undefined;
  }

  async getLatestStartedMergeRequestTask(projectId: number, mergeRequestIid: number): Promise<Task | undefined> {
    return (await this.listTasks())
      .filter((task) => task.project.id === projectId && task.mergeRequest?.iid === mergeRequestIid && task.startedAt &&
        MERGE_REQUEST_SESSION_SOURCE_TRIGGERS.includes(task.trigger))
      .sort((left, right) => right.startedAt!.localeCompare(left.startedAt!) || right.id.localeCompare(left.id))[0];
  }

  async findSubstrateMergeRequestSessionSource(projectId: number, mergeRequestIid: number, headSha: string, generation: number): Promise<Task | undefined> {
    return (await this.listTasks())
      .filter(task => task.project.id === projectId && task.mergeRequest?.iid === mergeRequestIid &&
        task.headSha === headSha && (task.generation ?? 1) === generation && task.agent === "codex" && isSubstrateSessionSource(task))
      .sort((left, right) => right.startedAt!.localeCompare(left.startedAt!) || right.id.localeCompare(left.id))[0];
  }

  async addLog(taskId: string, stream: AgentLog["stream"], message: string, usage?: TokenUsageCredential): Promise<AgentLog> {
    const task = this.requireTask(taskId);
    return this.appendLog(task, stream, message, usage);
  }

  private appendLog(task: Task, stream: AgentLog["stream"], message: string, usage?: TokenUsageCredential): AgentLog {
    const taskId = task.id;
    const log: AgentLog = {
      id: randomUUID(),
      taskId,
      stream,
      message,
      timestamp: new Date().toISOString(),
    };
    const list = this.logs.get(taskId) ?? [];
    this.logSequences.set(log, ++this.nextLogSequence);
    list.push(log);
    this.logs.set(taskId, list);
    this.ingestTokenUsageLog(task, log, usage);
    return log;
  }

  async getLogs(taskId: string): Promise<AgentLog[]> {
    return this.logs.get(taskId) ?? [];
  }

  async getLogPage(taskId: string, input: GetLogPageInput = {}): Promise<TaskLogPage> {
    const { after, limit } = normalizeLogPageInput(input);
    const sequence = BigInt(after);
    const rows: SequencedAgentLog[] = [];
    for (const log of this.logs.get(taskId) ?? []) {
      const current = this.logSequences.get(log)!;
      if (current <= sequence) continue;
      rows.push({ ...log, sequence: current.toString() });
      if (rows.length > limit) break;
    }
    const logs = rows.slice(0, limit);
    return { logs, cursor: logs.at(-1)?.sequence ?? after, hasMore: rows.length > limit };
  }

  async hasCodexUsageReceipt(receipt: CodexUsageReceipt): Promise<boolean> {
    const { task, source, credentialId, gateway, target, boundTaskId } = receipt;
    const actor = task.triggerActor?.gitlabUserId;
    if (!actor) return false;
    for (const prior of this.tasks.values()) {
      if (prior.id === task.id || prior.privateReviewQuestion || prior.agent !== "codex" ||
          prior.project.id !== task.project.id || prior.mergeRequest?.iid !== task.mergeRequest?.iid ||
          prior.issue?.iid !== task.issue?.iid || (prior.generation ?? 1) !== (task.generation ?? 1) ||
          prior.triggerActor?.gitlabUserId !== actor ||
          (prior.id !== boundTaskId && runnerContextReuseFromPayload(prior.payload)?.target !== target)) continue;
      const provider = providerResolvedFromTask(prior);
      if (provider?.credentialId !== credentialId || provider?.gateway !== gateway) continue;
      const counters = this.tokenUsageStates.get(prior.id)?.previousBySource.find(row => row.source === source)?.totals;
      if (!counters || !codexReceiptCounters(receipt).some(row => row.inputTokens === counters.inputTokens &&
          row.outputTokens === counters.outputTokens && row.cachedInputTokens === counters.cachedInputTokens &&
          row.totalTokens === counters.totalTokens)) continue;
      for (const event of this.tokenUsageEvents.values()) {
        if (event.taskId === prior.id && event.source === source) return true;
      }
    }
    return false;
  }

  async recordPlanQuestionUsage(usage: PlanQuestionUsage): Promise<void> {
    const event = planQuestionUsageEvent(usage);
    const id = event.logId + ":0";
    if (!this.tokenUsageEvents.has(id)) this.tokenUsageEvents.set(id, { id, ...event });
  }

  async listTokenUsageEvents(startAt: string, endAt: string, filter: TokenUsageEventFilter = {}): Promise<TokenUsageEvent[]> {
    const start = Date.parse(startAt);
    const end = Date.parse(endAt);
    const legacy = new Set<string>();
    if (filter.credentialId !== undefined) {
      for (const audit of this.auditEvents.values()) {
        if (audit.credentialId === filter.credentialId && audit.action === "credential_used" && audit.taskId) {
          legacy.add(`${audit.projectId}:${audit.taskId}`);
        }
      }
    }
    return [...this.tokenUsageEvents.values()]
      .filter((event) => {
        if (filter.credentialId === undefined && event.phase === PLAN_QUESTION_TOKEN_PHASE) return false;
        const timestamp = Date.parse(event.timestamp);
        return timestamp >= start && timestamp <= end &&
          (filter.projectId === undefined || event.projectId === filter.projectId) &&
          (filter.credentialId === undefined || event.credentialId === filter.credentialId ||
            (event.credentialId === undefined && legacy.has(`${event.projectId}:${event.taskId}`)));
      })
      .map(event => {
        if (filter.credentialId !== undefined) return event;
        const { credentialId: _credential, usageActorGitlabUserId: _actor, ...publicEvent } = event;
        return publicEvent;
      })
      // Stable sort + Map insertion order keeps same-millisecond events in
      // ingestion order; the previous id tie-break was random (UUID-derived).
      .sort((left, right) => left.timestamp.localeCompare(right.timestamp));
  }

  async listTaskUsageSamples(projectId: number, taskId: string): Promise<AgentTokenUsageSample[]> {
    return [...this.tokenUsageEvents.values()]
      .filter(event => event.projectId === projectId && event.taskId === taskId && event.phase !== PLAN_QUESTION_TOKEN_PHASE)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      .map(taskUsageSample);
  }

  async listUsageActorNames(gitlabUserIds: number[]): Promise<Map<number, string>> {
    const names = new Map<number, string>();
    for (const id of gitlabUserIds) {
      const user = this.gitlabUserCredentials.get(id);
      if (user) names.set(id, user.username);
    }
    return names;
  }

  async backfillTokenUsage(): Promise<number> {
    const initialSize = this.tokenUsageEvents.size;
    for (const task of this.tasks.values()) {
      for (const log of this.logs.get(task.id) ?? []) {
        this.ingestTokenUsageLog(task, log, "backfill");
      }
    }
    return this.tokenUsageEvents.size - initialSize;
  }

  async createSession(
    taskId: string,
    agent: AgentName,
    attachTokenHash: string | undefined,
    expiresAt: string,
    context: CreateSessionContext = {},
  ): Promise<AgentSession> {
    const task = this.tasks.get(taskId);
    assertTaskSessionCreationAllowed(task, context);
    if (context.workspacePath && (context.dockerSource || task?.trigger === "SESSION_OPEN")) {
      for (const session of this.sessions.values()) {
        if (session.taskId !== taskId && session.workspacePath === context.workspacePath && session.status === "OPEN" &&
            Date.parse(session.expiresAt) > Date.now() && (context.dockerSource || this.tasks.get(session.taskId)?.trigger !== "SESSION_OPEN")) {
          throw new SessionActionError("session_busy", 409, "Another session owns this workspace");
        }
      }
    }
    const existing = this.sessions.get(taskId);
    assertExpectedOpenSession(existing, context);
    if (context.owner && existing?.status === "OPEN") return existingOwnedSession(existing, context.owner.gitlabUserId);
    const createdAtMs = Math.max(Date.now(), this.lastSessionCreatedAtMs + 1);
    this.lastSessionCreatedAtMs = createdAtMs;
    const session: AgentSession = {
      id: !context.owner && existing ? existing.id : randomUUID(),
      taskId,
      agent,
      status: "OPEN",
      containerId: context.containerId,
      workspacePath: context.workspacePath,
      attachTokenHash,
      expiresAt,
      createdAt: !context.owner && existing?.status === "OPEN" ? existing.createdAt : new Date(createdAtMs).toISOString(),
      ...(context.owner ?? {}),
    };
    this.sessions.set(taskId, session);
    return session;
  }

  async getSession(taskId: string): Promise<AgentSession | undefined> {
    return this.sessions.get(taskId);
  }

  async closeSession(taskId: string, expectedSessionId?: string, expectedGitlabUserId?: number, expectedOpenedAt?: string): Promise<AgentSession | undefined> {
    const session = this.sessions.get(taskId);
    if (!session || (expectedSessionId !== undefined && session.id !== expectedSessionId) ||
        (expectedOpenedAt !== undefined && session.createdAt !== expectedOpenedAt) || (expectedGitlabUserId !== undefined && session.gitlabUserId !== expectedGitlabUserId)) {
      return undefined;
    }
    const next = { ...session, status: "CLOSED" as const };
    this.sessions.set(taskId, next);
    return next;
  }

  async bindSessionUser(taskId: string, gitlabUserId: number, gitlabUsername: string): Promise<AgentSession | undefined> {
    const session = this.sessions.get(taskId);
    if (!session || session.status !== "OPEN" || session.gitlabUserId && session.gitlabUserId !== gitlabUserId) return undefined;
    const next = { ...session, gitlabUserId, gitlabUsername };
    this.sessions.set(taskId, next);
    return next;
  }

  async setSessionAttachToken(taskId: string, tokenHash: string, gitlabUserId: number, expiresAt: string): Promise<AgentSession | undefined> {
    const session = this.sessions.get(taskId);
    if (!session || session.status !== "OPEN" || session.gitlabUserId !== gitlabUserId) return undefined;
    const next = { ...session, attachTokenHash: tokenHash, attachTokenUserId: gitlabUserId, attachTokenExpiresAt: expiresAt };
    this.sessions.set(taskId, next);
    return next;
  }

  async consumeSessionAttachToken(taskId: string, tokenHash: string, now: string): Promise<AgentSession | undefined> {
    const session = this.sessions.get(taskId);
    if (!session || session.status !== "OPEN" || session.attachTokenHash !== tokenHash ||
      !session.attachTokenExpiresAt || session.attachTokenUserId !== session.gitlabUserId ||
      new Date(session.attachTokenExpiresAt).getTime() <= new Date(now).getTime()) return undefined;
    const next = { ...session, attachTokenHash: undefined, attachTokenUserId: undefined, attachTokenExpiresAt: undefined };
    this.sessions.set(taskId, next);
    return next;
  }

  async resolveLatestOpenMergeRequestSession(
    projectId: number,
    mergeRequestIid: number,
    now: string,
  ): Promise<OpenMergeRequestSession | undefined> {
    const nowMs = new Date(now).getTime();
    return Array.from(this.sessions.values())
      .filter((session) => session.status === "OPEN")
      .filter((session) => new Date(session.expiresAt).getTime() > nowMs)
      .map((session) => {
        const task = this.tasks.get(session.taskId);
        return task ? { task, session } : undefined;
      })
      .filter((entry): entry is OpenMergeRequestSession => {
        if (!entry) {
          return false;
        }
        return entry.task.project.id === projectId && entry.task.mergeRequest?.iid === mergeRequestIid;
      })
      .sort(compareOpenMergeRequestSessions)[0];
  }

  async listOpenMergeRequestSessions(projectId: number, mergeRequestIid: number): Promise<OpenMergeRequestSession[]> {
    return Array.from(this.sessions.values())
      .filter((session) => session.status === "OPEN")
      .map((session) => ({ task: this.tasks.get(session.taskId), session }))
      .filter((entry): entry is OpenMergeRequestSession =>
        entry.task?.project.id === projectId && entry.task.mergeRequest?.iid === mergeRequestIid);
  }

  private writeSessionExpiryAudit(session: ExpiredSession, task: Task, via: SessionExpirySource): void {
    const event = sessionExpiryAudit(session, {
      projectId: task.project.id, mergeRequestIid: task.mergeRequest?.iid, issueIid: task.issue?.iid,
    }, via);
    const id = randomUUID();
    this.auditEvents.set(id, { ...event, id, createdAt: new Date().toISOString() });
  }

  async closeExpiredOpenSessions(now: string, target?: ExpiringSessionTarget): Promise<ExpiredSession[]> {
    const nowMs = Date.parse(now);
    const closed: ExpiredSession[] = [];
    for (const [taskId, session] of this.sessions.entries()) {
      if (session.status !== "OPEN" || !(Date.parse(session.expiresAt) <= nowMs) ||
          (target && (target.taskId !== taskId || !sameSessionOpening(session, target)))) continue;
      const task = this.tasks.get(taskId);
      if (!task) continue;
      const identity = { id: session.id, taskId, expiresAt: session.expiresAt, createdAt: session.createdAt };
      this.writeSessionExpiryAudit(identity, task, target?.via ?? "sweep");
      this.sessions.set(taskId, { ...session, status: "CLOSED" });
      closed.push(identity);
    }
    return closed;
  }

  async closeOpenSessions(now = new Date().toISOString()): Promise<string[]> {
    const nowMs = Date.parse(now);
    const closedTaskIds: string[] = [];
    for (const [taskId, session] of this.sessions.entries()) {
      if (session.status !== "OPEN") continue;
      if (Date.parse(session.expiresAt) <= nowMs) {
        const task = this.tasks.get(taskId);
        if (!task) continue;
        this.writeSessionExpiryAudit(session, task, "startup");
      }
      this.sessions.set(taskId, { ...session, status: "CLOSED" });
      closedTaskIds.push(taskId);
    }
    return closedTaskIds;
  }

  async upsertGitLabUserCredential(input: GitLabUserCredential): Promise<GitLabUserCredential> {
    this.gitlabUserCredentials.set(input.gitlabUserId, { ...input, scopes: [...input.scopes] });
    return input;
  }

  async getGitLabUserCredentialBySelectorHash(selectorHash: string): Promise<GitLabUserCredential | undefined> {
    return Array.from(this.gitlabUserCredentials.values()).find((credential) => credential.selectorHash === selectorHash);
  }

  async getGitLabUserCredential(gitlabUserId: number): Promise<GitLabUserCredential | undefined> {
    return this.gitlabUserCredentials.get(gitlabUserId);
  }

  async replaceGitLabUserTokens(
    gitlabUserId: number,
    expectedSelectorHash: string,
    patch: Pick<GitLabUserCredential, "encryptedAccessToken" | "encryptedRefreshToken" | "accessTokenExpiresAt" | "scopes">,
  ): Promise<GitLabUserCredential | undefined> {
    const current = this.gitlabUserCredentials.get(gitlabUserId);
    if (!current || current.selectorHash !== expectedSelectorHash) return undefined;
    const next = { ...current, ...patch, scopes: [...patch.scopes] };
    this.gitlabUserCredentials.set(gitlabUserId, next);
    return next;
  }

  async deleteGitLabUserCredential(gitlabUserId: number, expectedSelectorHash: string): Promise<void> {
    if (this.gitlabUserCredentials.get(gitlabUserId)?.selectorHash === expectedSelectorHash) {
      this.gitlabUserCredentials.delete(gitlabUserId);
    }
  }

  // ---- Agent credential scope (#82) ----

  async createCredential(input: CreateCredentialInput): Promise<AgentCredentialRecord> {
    assertCredentialAgentMethod(input.method, input.agent);
    const now = new Date().toISOString();
    const record: AgentCredentialRecord = {
      ...stripUndefined(input),
      id: input.id ?? randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    if (record.encryptedMaterial) {
      record.encryptedMaterial = Uint8Array.from(record.encryptedMaterial);
    }
    if (record.verifiedAt !== undefined) {
      record.verifiedAt = normalizeCredentialTimestamp(record.verifiedAt, "verifiedAt");
    }
    if (this.agentCredentials.has(record.id)) {
      throw new CredentialInputError(`credential ${record.id} already exists`);
    }
    this.agentCredentials.set(record.id, record);
    return cloneCredential(record);
  }

  async getCredential(id: string): Promise<AgentCredentialRecord | undefined> {
    const record = this.agentCredentials.get(id);
    return record ? cloneCredential(record) : undefined;
  }

  async listCredentialsByOwner(ownerGitlabUserId: number): Promise<AgentCredentialRecord[]> {
    return (await this.listAllCredentials()).filter(
      (credential) => credential.ownerGitlabUserId === ownerGitlabUserId,
    );
  }

  async listAllCredentials(): Promise<AgentCredentialRecord[]> {
    return Array.from(this.agentCredentials.values())
      .sort(compareCredentials)
      .map(cloneCredential);
  }

  async listCredentialSummariesByOwner(ownerGitlabUserId: number): Promise<CredentialSummary[]> {
    return (await this.listCredentialsByOwner(ownerGitlabUserId)).map(toCredentialSummary);
  }

  async listAllCredentialSummaries(): Promise<CredentialSummary[]> {
    return (await this.listAllCredentials()).map(toCredentialSummary);
  }

  async updateCredential(id: string, patch: UpdateCredentialPatch, expected?: CredentialUpdateGuard): Promise<AgentCredentialRecord | undefined> {
    const current = this.agentCredentials.get(id);
    if (!current) return undefined;
    if (expected && (current.ownerGitlabUserId !== expected.ownerGitlabUserId || current.ownerUsername !== expected.ownerUsername
      || current.agent !== expected.agent || current.method !== expected.method || current.storageDir !== expected.storageDir
      || current.fingerprint !== expected.fingerprint || current.disabledReason !== expected.disabledReason)) return undefined;
    const next: AgentCredentialRecord = { ...current, updatedAt: new Date().toISOString() };
    for (const [key, value] of Object.entries(patch) as [keyof UpdateCredentialPatch, unknown][]) {
      if (value === undefined) continue;
      if (value === null) {
        delete (next as unknown as Record<string, unknown>)[key];
        continue;
      }
      (next as unknown as Record<string, unknown>)[key] =
        value instanceof Uint8Array
          ? Uint8Array.from(value)
          : key === "verifiedAt"
            ? normalizeCredentialTimestamp(value as string, "verifiedAt")
            : value;
    }
    if (patch.quota === undefined && (patch.encryptedMaterial !== undefined || next.ownerGitlabUserId !== current.ownerGitlabUserId ||
        next.fingerprint !== current.fingerprint)) delete next.quota;
    this.agentCredentials.set(id, next);
    return cloneCredential(next);
  }

  async deleteCredential(id: string): Promise<boolean> {
    if (!this.agentCredentials.delete(id)) return false;
    for (const [bindingId, binding] of this.credentialBindings.entries()) {
      if (binding.credentialId === id) {
        this.credentialBindings.delete(bindingId);
      }
    }
    return true;
  }

  async createCredentialBinding(input: CreateCredentialBindingInput, select?: boolean | "append"): Promise<CredentialBindingRecord> {
    const targetRef = normalizeCredentialTargetRef(input.targetKind, input.targetRef);
    if (!this.agentCredentials.has(input.credentialId)) {
      throw new CredentialInputError(`credential ${input.credentialId} does not exist`);
    }
    const duplicate = Array.from(this.credentialBindings.values()).find(
      (binding) =>
        binding.credentialId === input.credentialId &&
        binding.runnerAgent === input.runnerAgent &&
        binding.targetKind === input.targetKind &&
        binding.targetRef === targetRef,
    );
    const resume = input.resumeId !== undefined && select === "append" && isSharedFallbackTarget(input.targetKind) &&
      input.runnerAgent && duplicate?.id === input.resumeId && !duplicate.projectFallback &&
      duplicate.suspendedFor?.includes(input.runnerAgent);
    if ((duplicate || input.resumeId !== undefined) && !resume) {
      throw new CredentialBindingConflictError(input.credentialId, { targetKind: input.targetKind, targetRef });
    }
    const record: CredentialBindingRecord = {
      id: input.id ?? randomUUID(),
      credentialId: input.credentialId,
      ...(input.runnerAgent !== undefined ? { runnerAgent: input.runnerAgent } : {}),
      ...(input.modelMapping !== undefined ? { modelMapping: { ...input.modelMapping } } : {}),
      targetKind: input.targetKind,
      ...(targetRef !== undefined ? { targetRef } : {}),
      ...(input.targetLabel !== undefined ? { targetLabel: input.targetLabel } : {}),
      boundByUserId: input.boundByUserId,
      boundAt: input.boundAt !== undefined
        ? normalizeCredentialTimestamp(input.boundAt, "boundAt")
        : new Date().toISOString(),
    };
    if (resume && duplicate) {
      record.id = duplicate.id;
      if (duplicate.modelMapping) record.modelMapping = { ...duplicate.modelMapping };
      else delete record.modelMapping;
      if (duplicate.fallbackIds) record.fallbackIds = [...duplicate.fallbackIds];
    }
    if (input.projectFallback) record.projectFallback = true;
    if (input.suspendedFor) record.suspendedFor = [...input.suspendedFor];
    if (select === "append" && record.runnerAgent) {
      const runner = record.runnerAgent;
      const occupied = [...this.credentialBindings.values()].some(b => {
        if (b.targetKind !== record.targetKind || b.targetRef !== record.targetRef) return false;
        const credential = this.agentCredentials.get(b.credentialId);
        const matches = b.runnerAgent ? b.runnerAgent === runner :
          credential?.method === "copilot" ? runner === "codex" || runner === "claude" : credential?.agent === runner;
        return matches && (b.projectFallback || !b.suspendedFor?.includes(runner));
      });
      if (occupied) {
        record.projectFallback = true;
        record.suspendedFor = [runner];
      }
    } else if (select && record.runnerAgent) this.suspendOtherBindings(record, record.runnerAgent);
    this.credentialBindings.set(record.id, record);
    return cloneCredentialBinding(record);
  }

  async getCredentialBinding(id: string): Promise<CredentialBindingRecord | undefined> {
    const record = this.credentialBindings.get(id);
    return record ? cloneCredentialBinding(record) : undefined;
  }

  private suspendOtherBindings(selected: CredentialBindingRecord, runner: AgentName): void {
    const previous = [...this.credentialBindings.values()]
      .filter(b => b.targetKind === selected.targetKind && b.targetRef === selected.targetRef &&
        b.runnerAgent === runner && !b.suspendedFor?.includes(runner))
      .sort(compareCredentialBindings)[0];
    if (previous && previous.id !== selected.id && isSharedFallbackTarget(selected.targetKind) && selected.projectFallback) {
      previous.projectFallback = true;
    } else if (previous && previous.id !== selected.id && selected.runnerAgent === runner &&
        this.agentCredentials.get(previous.credentialId)?.ownerGitlabUserId === this.agentCredentials.get(selected.credentialId)?.ownerGitlabUserId) {
      selected.fallbackIds = [previous.id, ...(previous.fallbackIds ?? []).filter(id => id !== selected.id)];
      delete previous.fallbackIds;
    }
    for (const binding of this.credentialBindings.values()) {
      if (binding.id === selected.id || binding.targetKind !== selected.targetKind ||
          binding.targetRef !== selected.targetRef || (binding.runnerAgent && binding.runnerAgent !== runner)) continue;
      if (!binding.suspendedFor?.includes(runner)) {
        binding.suspendedFor = [...(binding.suspendedFor ?? []), runner];
      }
    }
  }

  async prioritizeCredentialBinding(
    id: string,
    boundAt: string,
    runner?: AgentName,
  ): Promise<CredentialBindingRecord | undefined> {
    const current = this.credentialBindings.get(id);
    if (!current) return undefined;
    const next = {
      ...current,
      boundAt: normalizeCredentialTimestamp(boundAt, "boundAt"),
    };
    if (runner) {
      this.suspendOtherBindings(next, runner);
      delete next.projectFallback;
      next.suspendedFor = (current.suspendedFor ?? []).filter((agent) => agent !== runner);
    }
    this.credentialBindings.set(id, next);
    return cloneCredentialBinding(next);
  }

  async updateCredentialFallbacks(expected: CredentialBindingRecord, ids: string[]): Promise<boolean> {
    const row = this.credentialBindings.get(expected.id);
    if (!row || !isDeepStrictEqual(row, expected)) return false;
    row.fallbackIds = [...ids];
    return true;
  }

  async updateCredentialBindingModelMapping(
    id: string,
    modelMapping: Record<string, string>,
    expected?: { modelMapping?: Record<string, string> },
  ): Promise<CredentialBindingRecord | undefined> {
    const current = this.credentialBindings.get(id);
    if (!current) return undefined;
    if (expected && !isDeepStrictEqual(current.modelMapping, expected.modelMapping)) return undefined;
    const next = { ...current };
    if (Object.keys(modelMapping).length > 0) next.modelMapping = { ...modelMapping };
    else delete next.modelMapping;
    this.credentialBindings.set(id, next);
    return cloneCredentialBinding(next);
  }

  async deleteCredentialBinding(id: string, expected?: CredentialBindingRecord): Promise<boolean> {
    if (expected && !isDeepStrictEqual(this.credentialBindings.get(id), expected)) return false;
    return this.credentialBindings.delete(id);
  }

  async listCredentialBindingsByCredential(credentialId: string): Promise<CredentialBindingRecord[]> {
    return Array.from(this.credentialBindings.values())
      .filter((binding) => binding.credentialId === credentialId)
      .sort(compareCredentialBindings)
      .map(cloneCredentialBinding);
  }

  async listCredentialBindingsByTarget(
    targetKind: CredentialTargetKind,
    targetRef?: string,
  ): Promise<CredentialBindingWithCredential[]> {
    return this.listCredentialBindingsForTargets([{ targetKind, targetRef }]);
  }

  async listCredentialBindingsForTargets(
    targets: readonly CredentialBindingTarget[],
  ): Promise<CredentialBindingWithCredential[]> {
    const normalized = targets.map((target) => ({
      targetKind: target.targetKind,
      targetRef: normalizeCredentialTargetRef(target.targetKind, target.targetRef),
    }));
    if (normalized.length === 0) return [];
    return Array.from(this.credentialBindings.values())
      .filter((binding) =>
        normalized.some(
          (target) => target.targetKind === binding.targetKind && target.targetRef === binding.targetRef,
        ),
      )
      .sort(compareCredentialBindings)
      .flatMap((binding) => {
        const credential = this.agentCredentials.get(binding.credentialId);
        return credential ? [{
          ...cloneCredentialBinding(binding),
          ...(exhausted(credential.quota, Date.now(), {
            shortPercent: credential.reserveQuotaPercent,
            weeklyPercent: credential.reserveQuotaWeeklyPercent,
          }) ? { exhausted: true } : {}),
          ...(credential.quota ? { quota: credential.quota } : {}),
          credential: { ...toCredentialSummary(credential), addonServiceId: credential.addonServiceId,
            addonLoginMethod: credential.addonLoginMethod },
        }] : [];
      });
  }

  async countCredentialBindingsByTargetKind(
    targetKind: Exclude<CredentialTargetKind, "system">,
  ): Promise<Array<{ targetRef: string; bindingCount: number }>> {
    const counts = new Map<string, number>();
    for (const binding of this.credentialBindings.values()) {
      // Orphan rows are skipped for the same reason the Prisma query joins on
      // the credential: a count the picker cannot explain is worse than none.
      if (binding.targetKind !== targetKind || !binding.targetRef) continue;
      if (!this.agentCredentials.has(binding.credentialId)) continue;
      counts.set(binding.targetRef, (counts.get(binding.targetRef) ?? 0) + 1);
    }
    return Array.from(counts, ([targetRef, bindingCount]) => ({ targetRef, bindingCount }))
      .sort((a, b) => a.targetRef.localeCompare(b.targetRef));
  }

  async listOpenMergeRequestLifecyclesByCredential(credentialId: string): Promise<MergeRequestLifecycle[]> {
    const open = await this.listOpenMergeRequestLifecycles();
    return open.filter((lifecycle) => lifecycle.credentialId === credentialId);
  }

  // ---- Run preference (#82) ----

  async getRunPreference(scope: RunPreferenceScope): Promise<RunPreferenceRecord | undefined> {
    const record = this.runPreferences.get(runPreferenceKey(scope));
    return record ? cloneRunPreference(record) : undefined;
  }

  async listRunPreferences(scopes: readonly RunPreferenceScope[]): Promise<RunPreferenceRecord[]> {
    const keys = new Set(scopes.map(runPreferenceKey));
    return [...keys].flatMap((key) => {
      const record = this.runPreferences.get(key);
      return record ? [cloneRunPreference(record)] : [];
    });
  }

  async upsertRunPreference(
    scope: RunPreferenceScope,
    patch: RunPreferencePatch,
    updatedByUserId?: number | null,
  ): Promise<RunPreferenceRecord> {
    const scopeRef = normalizeRunPreferenceScopeRef(scope.scopeKind, scope.scopeRef);
    const key = runPreferenceKey(scope);
    const current = this.runPreferences.get(key);
    const merged = mergeRunPreference(current ?? {}, patch);
    const now = new Date().toISOString();
    const next: RunPreferenceRecord = {
      id: current?.id ?? randomUUID(),
      scopeKind: scope.scopeKind,
      ...(scopeRef !== undefined ? { scopeRef } : {}),
      ...merged,
      ...(updatedByUserId === null
        ? {}
        : updatedByUserId !== undefined
          ? { updatedByUserId }
          : current?.updatedByUserId !== undefined
            ? { updatedByUserId: current.updatedByUserId }
            : {}),
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    };
    this.runPreferences.set(key, next);
    return cloneRunPreference(next);
  }

  async deleteRunPreference(scope: RunPreferenceScope): Promise<boolean> {
    return this.runPreferences.delete(runPreferenceKey(scope));
  }

  async listPromptLanguageOverrides() {
    return {
      projectIds: [...this.projectSettings.values()].filter(row => row.promptLanguage).map(row => row.projectId),
      groupPaths: [...this.groupSettings.values()].filter(row => row.promptLanguage).map(row => row.groupPath),
    };
  }

  async getProjectSettings(projectId: number): Promise<ProjectSettingsRecord> {
    const record = this.projectSettings.get(projectId);
    return record ? { ...record } : defaultProjectSettings(projectId);
  }

  async updateProjectSettings(
    projectId: number,
    patch: ProjectSettingsPatch,
    updatedByUserId?: number,
  ): Promise<ProjectSettingsRecord> {
    const current = this.projectSettings.get(projectId) ?? defaultProjectSettings(projectId);
    const next: ProjectSettingsRecord = {
      ...current,
      ...(patch.promptLanguage !== undefined && { promptLanguage: patch.promptLanguage ?? undefined }),
      ...(patch.reviewViewMode !== undefined ? { reviewViewMode: patch.reviewViewMode } : {}),
      ...(patch.reviewViewIgnoreRules !== undefined ? { reviewViewIgnoreRules: patch.reviewViewIgnoreRules } : {}),
      ...(patch.reviewAutoResolveMode !== undefined ? { reviewAutoResolveMode: patch.reviewAutoResolveMode } : {}),
      ...(patch.reviewVisualVerification !== undefined ? { reviewVisualVerification: patch.reviewVisualVerification } : {}),
      ...(patch.reviewVisualRules !== undefined ? { reviewVisualRules: patch.reviewVisualRules } : {}),
      ...(patch.reviewViewTiming !== undefined ? { reviewViewTiming: patch.reviewViewTiming } : {}),
      ...(patch.credentialDistribution && Object.keys(patch.credentialDistribution).length > 0
        ? { credentialDistribution: { ...patch.credentialDistribution } }
        : {}),
      ...(typeof patch.projectPrompt === "string" ? { projectPrompt: patch.projectPrompt } : {}),
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (patch.projectPrompt === null) delete next.projectPrompt;
    if (patch.credentialDistribution === null || (patch.credentialDistribution && Object.keys(patch.credentialDistribution).length === 0)) {
      delete next.credentialDistribution;
    }
    this.projectSettings.set(projectId, next);
    return { ...next };
  }

  async listGroupSettings(groupPaths: readonly string[]): Promise<GroupSettingsRecord[]> {
    return groupPaths.map((groupPath) => {
      const record = this.groupSettings.get(groupPath);
      return record ? { ...record } : defaultGroupSettings(groupPath);
    });
  }

  async updateGroupSettings(
    groupPath: string,
    patch: GroupSettingsPatch,
    updatedByUserId?: number,
  ): Promise<GroupSettingsRecord> {
    const current = this.groupSettings.get(groupPath) ?? defaultGroupSettings(groupPath);
    const next: GroupSettingsRecord = {
      ...current,
      ...(patch.promptLanguage !== undefined && { promptLanguage: patch.promptLanguage ?? undefined }),
      ...(patch.reviewViewMode !== undefined ? { reviewViewMode: patch.reviewViewMode } : {}),
      ...(patch.reviewViewIgnoreRules !== undefined ? { reviewViewIgnoreRules: patch.reviewViewIgnoreRules } : {}),
      ...(patch.reviewAutoResolveMode !== undefined ? { reviewAutoResolveMode: patch.reviewAutoResolveMode } : {}),
      ...(patch.reviewVisualVerification !== undefined ? { reviewVisualVerification: patch.reviewVisualVerification } : {}),
      ...(patch.reviewVisualRules !== undefined ? { reviewVisualRules: patch.reviewVisualRules } : {}),
      ...(patch.reviewViewTiming !== undefined ? { reviewViewTiming: patch.reviewViewTiming } : {}),
      ...(patch.credentialDistribution && Object.keys(patch.credentialDistribution).length > 0
        ? { credentialDistribution: { ...patch.credentialDistribution } }
        : {}),
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (patch.credentialDistribution === null || (patch.credentialDistribution && Object.keys(patch.credentialDistribution).length === 0)) {
      delete next.credentialDistribution;
    }
    this.groupSettings.set(groupPath, next);
    return { ...next };
  }

  async getSystemSettings(): Promise<SystemSettingsRecord> {
    return this.systemSettings ? { ...this.systemSettings } : defaultSystemSettings();
  }

  async updateSystemSettings(patch: SystemSettingsPatch, updatedByUserId?: number): Promise<SystemSettingsRecord> {
    const next: SystemSettingsRecord = {
      ...(this.systemSettings ?? defaultSystemSettings()),
      ...(patch.promptLanguage !== undefined && { promptLanguage: patch.promptLanguage ?? undefined }),
      ...(patch.reviewViewMode !== undefined ? { reviewViewMode: patch.reviewViewMode } : {}),
      ...(patch.reviewViewIgnoreRules !== undefined ? { reviewViewIgnoreRules: patch.reviewViewIgnoreRules } : {}),
      ...(patch.reviewAutoResolveMode !== undefined ? { reviewAutoResolveMode: patch.reviewAutoResolveMode } : {}),
      ...(patch.reviewVisualVerification !== undefined ? { reviewVisualVerification: patch.reviewVisualVerification } : {}),
      ...(patch.reviewVisualRules !== undefined ? { reviewVisualRules: patch.reviewVisualRules } : {}),
      ...(patch.reviewViewTiming !== undefined ? { reviewViewTiming: patch.reviewViewTiming } : {}),
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.systemSettings = next;
    return { ...next };
  }

  async listProfileRules(scope: ProfileScope): Promise<ProfileRule[]> {
    return structuredClone(this.profileRules.get(profileScopeKey(scope)) ?? []).map(stripEvidenceKeys);
  }

  async createProfileRule(scope: ProfileScope, input: ProfileRuleCreateInput): Promise<ProfileRule> {
    const key = profileScopeKey(scope);
    const rules = this.profileRules.get(key) ?? [];
    const now = new Date().toISOString();
    const { status, origin, createdBy, confirmedBy, evidence, ...content } = input;
    const rule: ProfileRule = {
      ...structuredClone(content),
      ...scope,
      id: randomUUID(),
      seq: rules.reduce((max, rule) => Math.max(max, rule.seq), 0) + 1,
      status,
      origin,
      version: 1,
      injectCount: 0,
      citeCount: 0,
      acceptCount: 0,
      rejectCount: 0,
      ...(createdBy?.username ? { createdByUsername: createdBy.username } : {}),
      ...(confirmedBy ? { confirmedAt: now, ...(confirmedBy.username ? { confirmedByUsername: confirmedBy.username } : {}) } : {}),
      evidence: dedupeEvidence(evidence ?? []).map((item) => storedEvidence(item)),
      createdAt: now,
      updatedAt: now,
    };
    this.profileRules.set(key, [...rules, rule]);
    return stripEvidenceKeys(structuredClone(rule));
  }

  async updateProfileRule(
    scope: ProfileScope,
    seq: number,
    update: ProfileRuleUpdate,
    guard: ProfileRuleGuard = {},
  ): Promise<ProfileRuleUpdateResult<ProfileRule>> {
    const rule = this.profileRules.get(profileScopeKey(scope))?.find((candidate) => candidate.seq === seq);
    if (!rule) return { ok: false, reason: "not_found" };
    if (!profileGuardHolds(rule, guard)) return { ok: false, reason: "conflict", rule: stripEvidenceKeys(structuredClone(rule)) };
    applyProfileRuleUpdate(rule, update, new Date().toISOString());
    return { ok: true, rule: stripEvidenceKeys(structuredClone(rule)) };
  }

  async mergeProfileRule(
    scope: ProfileScope,
    fromSeq: number,
    intoSeq: number,
  ): Promise<ProfileRuleUpdateResult<{ from: ProfileRule; into: ProfileRule }>> {
    const rules = this.profileRules.get(profileScopeKey(scope)) ?? [];
    const from = rules.find((rule) => rule.seq === fromSeq);
    const into = rules.find((rule) => rule.seq === intoSeq);
    if (!from || !into || fromSeq === intoSeq) return { ok: false, reason: "not_found" };
    if (!profileMergeAllowed(from, into)) {
      return { ok: false, reason: "conflict", rule: { from: stripEvidenceKeys(structuredClone(from)), into: stripEvidenceKeys(structuredClone(into)) } };
    }
    const now = new Date().toISOString();
    const has = new Set(into.evidence.map(evidenceKey));
    const moving = from.evidence.filter((item) => !has.has(evidenceKey(item)));
    into.evidence.push(...moving);
    from.evidence = from.evidence.filter((item) => has.has(evidenceKey(item)));
    into.updatedAt = now;
    applyProfileRuleUpdate(from, { status: "rejected", mergedIntoSeq: intoSeq, statusNote: `已合并到 P-${intoSeq}` }, now);
    return { ok: true, rule: { from: stripEvidenceKeys(structuredClone(from)), into: stripEvidenceKeys(structuredClone(into)) } };
  }

  async recordProfileRuleUsage(scope: ProfileScope, usage: ProfileRuleUsage): Promise<void> {
    for (const rule of this.profileRules.get(profileScopeKey(scope)) ?? []) {
      if (usage.injectedSeqs?.includes(rule.seq)) {
        rule.injectCount += 1;
        rule.lastInjectedAt = usage.at;
      }
      if (usage.citedSeqs?.includes(rule.seq)) {
        rule.citeCount += 1;
        rule.lastCitedAt = usage.at;
      }
    }
  }

  private readonly embeddings = new InMemoryProfileEmbeddingStore("unavailable");

  profileEmbeddingStore(): ProfileEmbeddingStore {
    return this.embeddings;
  }

  async getProfileSettings(scope: ProfileScope): Promise<ProfileSettings> {
    return { ...(this.profileSettings.get(profileScopeKey(scope)) ?? DEFAULT_PROFILE_SETTINGS) };
  }

  async updateProfileSettings(scope: ProfileScope, patch: ProfileSettingsPatch, _updatedByUserId?: number): Promise<ProfileSettings> {
    const key = profileScopeKey(scope);
    const next: ProfileSettings = { ...(this.profileSettings.get(key) ?? DEFAULT_PROFILE_SETTINGS), updatedAt: new Date().toISOString() };
    for (const [field, value] of Object.entries(patch)) {
      // `null` clears an optional setting.
      if (value === null) delete (next as unknown as Record<string, unknown>)[field];
      else if (value !== undefined) (next as unknown as Record<string, unknown>)[field] = value;
    }
    this.profileSettings.set(key, next);
    return { ...next };
  }

  async addProfileRuleEvidence(scope: ProfileScope, seq: number, evidence: readonly ProfileRuleEvidenceInput[]): Promise<number> {
    const rule = this.profileRules.get(profileScopeKey(scope))?.find((candidate) => candidate.seq === seq);
    if (!rule) return 0;
    const has = new Set(rule.evidence.map(evidenceKey));
    const adding = dedupeEvidence(evidence).filter((item) => !has.has(`${item.kind}\u0000${item.sourceKey}`));
    if (adding.length === 0) return 0;
    rule.evidence.push(...adding.map((item) => storedEvidence(item)));
    rule.evidence.sort((a, b) => a.observedAt.localeCompare(b.observedAt));
    rule.updatedAt = new Date().toISOString();
    return adding.length;
  }

  async updateProfileRuleStats(scope: ProfileScope, entries: readonly ProfileRuleStatsEntry[]): Promise<void> {
    const rules = this.profileRules.get(profileScopeKey(scope)) ?? [];
    for (const entry of entries) {
      const rule = rules.find((candidate) => candidate.seq === entry.seq);
      if (!rule) continue;
      rule.acceptCount = entry.acceptCount;
      rule.rejectCount = entry.rejectCount;
      if (entry.staleSince === null) delete rule.staleSince;
      else rule.staleSince = entry.staleSince;
    }
  }

  async getProfileHarvestState(projectId: number): Promise<ProfileHarvestStateRecord> {
    return structuredClone(this.profileHarvestStates.get(projectId) ?? defaultProfileHarvestState(projectId));
  }

  async updateProfileHarvestState(projectId: number, patch: ProfileHarvestStatePatch): Promise<ProfileHarvestStateRecord> {
    const now = new Date().toISOString();
    const current = this.profileHarvestStates.get(projectId) ?? { ...defaultProfileHarvestState(projectId), createdAt: now };
    const next = applyProfileHarvestStatePatch(structuredClone(current), patch);
    next.updatedAt = now;
    this.profileHarvestStates.set(projectId, next);
    return structuredClone(next);
  }

  async listDueProfileHarvests(now: string, limit: number): Promise<ProfileHarvestStateRecord[]> {
    const at = new Date(now).getTime();
    return Array.from(this.profileHarvestStates.values())
      .filter((state) => state.enabled && !state.pausedReason && (!state.nextRunAt || new Date(state.nextRunAt).getTime() <= at))
      .sort(compareDueProfileHarvests)
      .slice(0, Math.max(0, limit))
      .map((state) => structuredClone(state));
  }

  async recordFindingOutcomes(records: readonly FindingOutcomeInput[]): Promise<number> {
    const now = new Date().toISOString();
    let written = 0;
    for (const record of records) {
      const key = `${record.reviewTaskId}:${record.findingIndex}`;
      if (this.findingOutcomes.has(key)) continue;
      this.findingOutcomes.set(key, { ...structuredClone(stripUndefined(record)), id: randomUUID(), createdAt: now });
      written += 1;
    }
    return written;
  }

  async listProfileCandidatesForMaintenance(input: { staleBefore: string; dueBy: string; limit: number }): Promise<ProfileRule[]> {
    const staleBefore = new Date(input.staleBefore).getTime();
    const dueBy = new Date(input.dueBy).getTime();
    return Array.from(this.profileRules.values())
      .flat()
      .filter((rule) => rule.status === "candidate" && (
        new Date(rule.updatedAt).getTime() < staleBefore
        || (rule.promotionDueAt !== undefined && new Date(rule.promotionDueAt).getTime() <= dueBy)
      ))
      .sort((a, b) => a.scopeKind.localeCompare(b.scopeKind) || a.scopeRef.localeCompare(b.scopeRef) || a.seq - b.seq)
      .slice(0, Math.max(0, input.limit))
      .map((rule) => stripEvidenceKeys(structuredClone(rule)));
  }

  async rollProfileHarvestMonth(monthKey: string): Promise<number> {
    let changed = 0;
    for (const state of this.profileHarvestStates.values()) {
      if (state.monthKey === monthKey) continue;
      state.monthKey = monthKey;
      state.monthTokens = 0;
      if (state.pausedReason === "monthly_cap") delete state.pausedReason;
      state.updatedAt = new Date().toISOString();
      changed += 1;
    }
    return changed;
  }

  async settleProfileHarvestTokens(projectId: number, taskId: string, monthKey: string, tokens: number): Promise<ProfileHarvestStateRecord> {
    const task = this.tasks.get(taskId);
    const previous = this.profileHarvestStates.get(projectId);
    const value = task?.payload;
    const payload = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    if (task?.trigger !== "PROFILE_HARVEST" || task.project.id !== projectId ||
        typeof payload[PROFILE_HARVEST_TOKENS_SETTLED_KEY] === "number" ||
        (previous?.monthKey && previous.monthKey > monthKey)) return this.getProfileHarvestState(projectId);
    const now = new Date().toISOString();
    const state = previous ?? { ...defaultProfileHarvestState(projectId), createdAt: now };
    state.monthTokens = state.monthKey === monthKey ? state.monthTokens + tokens : tokens;
    state.monthKey = monthKey;
    state.updatedAt = now;
    this.profileHarvestStates.set(projectId, state);
    task.payload = { ...payload, [PROFILE_HARVEST_TOKENS_SETTLED_KEY]: tokens };
    return structuredClone(state);
  }

  async getProfileBackfill(projectId: number): Promise<ProfileBackfillRecord | undefined> {
    const backfill = this.profileBackfills.get(projectId);
    return backfill ? structuredClone(backfill) : undefined;
  }

  async createProfileBackfill(input: ProfileBackfillCreateInput): Promise<{ created: boolean; backfill: ProfileBackfillRecord }> {
    const existing = this.profileBackfills.get(input.projectId);
    if (existing) return { created: false, backfill: structuredClone(existing) };
    const now = new Date().toISOString();
    const backfill = newProfileBackfill(input, now);
    this.profileBackfills.set(input.projectId, backfill);
    return { created: true, backfill: structuredClone(backfill) };
  }

  async updateProfileBackfill(projectId: number, patch: ProfileBackfillPatch, guard: ProfileBackfillGuard = {}): Promise<ProfileBackfillRecord | undefined> {
    const current = this.profileBackfills.get(projectId);
    if (!current || !profileBackfillGuardHolds(current, guard)) return undefined;
    const next = applyProfileBackfillPatch(structuredClone(current), patch, new Date().toISOString());
    this.profileBackfills.set(projectId, next);
    return structuredClone(next);
  }

  async listDueProfileBackfills(now: string, limit: number): Promise<ProfileBackfillRecord[]> {
    const at = new Date(now).getTime();
    return Array.from(this.profileBackfills.values())
      .filter((backfill) => backfill.status === "running" && (!backfill.nextBatchAt || new Date(backfill.nextBatchAt).getTime() <= at))
      .sort((a, b) => (a.nextBatchAt ?? "").localeCompare(b.nextBatchAt ?? "") || a.projectId - b.projectId)
      .slice(0, Math.max(0, limit))
      .map((backfill) => structuredClone(backfill));
  }

  async listPausedProfileBackfillsWithBatch(): Promise<number[]> {
    return [...this.profileBackfills.values()].filter((item) => item.status === "paused" && item.currentTaskId).map((item) => item.projectId);
  }

  async getProjectTaskSummary(projectId: number): Promise<ProjectTaskSummary> {
    let first: string | undefined;
    let firstReview: string | undefined;
    const reviewed = new Set<number>();
    for (const task of this.tasks.values()) {
      if (task.project.id !== projectId) continue;
      if (!first || task.createdAt < first) first = task.createdAt;
      if (task.mergeRequest && PROFILE_REVIEW_TRIGGERS.includes(task.trigger)) {
        reviewed.add(task.mergeRequest.iid);
        if (!firstReview || task.createdAt < firstReview) firstReview = task.createdAt;
      }
    }
    for (const event of this.tokenUsageEvents.values()) {
      if (event.phase === PLAN_QUESTION_TOKEN_PHASE) continue;
      if (event.projectId === projectId && (!first || event.timestamp < first)) first = event.timestamp;
    }
    return {
      ...(first ? { firstTaskAt: new Date(first).toISOString() } : {}),
      ...(firstReview ? { reviewTasksRetainedFrom: firstReview } : {}),
      reviewedMergeRequestIids: [...reviewed].sort((a, b) => a - b),
    };
  }

  async listProjectTasksByTrigger(projectId: number, trigger: TriggerType, limit: number): Promise<Task[]> {
    return Array.from(this.tasks.values())
      .filter((task) => task.project.id === projectId && task.trigger === trigger)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, Math.max(0, limit))
      .map((task) => structuredClone(task));
  }

  async listProjectQueueHistory(input: ProjectQueueHistoryQuery) {
    return Array.from(this.tasks.values())
      .filter(task => task.project.id === input.projectId && task.trigger === input.trigger && task.agent === input.agent &&
        !task.privateReviewQuestion && task.status !== "CANCELLED" && task.status !== "IGNORED" &&
        task.createdAt >= input.since && task.createdAt < input.before && task.startedAt && task.startedAt < input.before)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, input.limit)
      .map(task => ({ createdAt: task.createdAt, startedAt: task.startedAt! }));
  }

  async listIntegratedProjectIds(): Promise<number[]> {
    const system = new Set<TriggerType>(PROFILE_SYSTEM_TRIGGERS);
    return [...new Set(Array.from(this.tasks.values()).filter((task) => !system.has(task.trigger)).map((task) => task.project.id))].sort((a, b) => a - b);
  }

  async listConnectedProjects(projectIds?: readonly number[]): Promise<ConnectedProject[]> {
    const scope = projectIds === undefined ? undefined : new Set(projectIds);
    const included = (id: number) => id > 0 && (!scope || scope.has(id));
    const tasks = new Map<number, Task>();
    for (const task of this.tasks.values()) {
      if (!included(task.project.id) || task.privateReviewQuestion || CATALOG_INTERNAL_TRIGGERS.includes(task.trigger)) continue;
      const previous = tasks.get(task.project.id);
      if (!previous || previous.createdAt < task.createdAt || (previous.createdAt === task.createdAt && previous.id < task.id)) {
        tasks.set(task.project.id, task);
      }
    }
    const receipts = new Map<number, AuditEvent>();
    const connected = new RegExp(CONNECTED_RECEIPT_PATTERN);
    const disconnected = new RegExp(DISCONNECTED_RECEIPT_PATTERN);
    for (const audit of this.auditEvents.values()) {
      if (!included(audit.projectId) || audit.source !== "console" ||
        !(audit.action === "repo_connect" && connected.test(audit.result)) &&
        !(audit.action === "repo_disconnect" && disconnected.test(audit.result))) continue;
      const previous = receipts.get(audit.projectId);
      if (!previous || previous.createdAt < audit.createdAt ||
        (previous.createdAt === audit.createdAt && previous.id < audit.id)) receipts.set(audit.projectId, audit);
    }
    return [...new Set([...tasks.keys(), ...receipts.keys()])].sort((a, b) => a - b).flatMap((id) => {
      const task = tasks.get(id);
      const receipt = receipts.get(id);
      const row = connectedProject(id, task && { path: task.project.pathWithNamespace, createdAt: task.createdAt, status: task.status },
        receipt && { connected: receipt.action === "repo_connect", path: receipt.detail, createdAt: receipt.createdAt });
      return row ? [row] : [];
    });
  }

  async listFindingOutcomes(projectId: number, options: { since?: string } = {}): Promise<FindingOutcomeRecord[]> {
    const since = options.since ? new Date(options.since).getTime() : undefined;
    return Array.from(this.findingOutcomes.values())
      .filter((record) => record.projectId === projectId && (since === undefined || new Date(record.decidedAt).getTime() >= since))
      .sort((a, b) => a.decidedAt.localeCompare(b.decidedAt) || a.reviewTaskId.localeCompare(b.reviewTaskId) || a.findingIndex - b.findingIndex)
      .map((record) => structuredClone(record));
  }

  getDependencyScanProject: DependencyStore["getDependencyScanProject"] = (...args) => this.dependencyTables.getDependencyScanProject(...args);
  listDependencyScanProjects: DependencyStore["listDependencyScanProjects"] = (...args) => this.dependencyTables.listDependencyScanProjects(...args);
  upsertDependencyScanProject: DependencyStore["upsertDependencyScanProject"] = (...args) => this.dependencyTables.upsertDependencyScanProject(...args);
  updateDependencyScanProject: DependencyStore["updateDependencyScanProject"] = (...args) => this.dependencyTables.updateDependencyScanProject(...args);
  replaceProjectManifest: DependencyStore["replaceProjectManifest"] = (...args) => this.dependencyTables.replaceProjectManifest(...args);
  replaceProjectDependencies: DependencyStore["replaceProjectDependencies"] = (...args) => this.dependencyTables.replaceProjectDependencies(...args);
  updateProjectPackageFlags: DependencyStore["updateProjectPackageFlags"] = (...args) => this.dependencyTables.updateProjectPackageFlags(...args);
  listProjectPackages: DependencyStore["listProjectPackages"] = (...args) => this.dependencyTables.listProjectPackages(...args);
  listProjectDependencies: DependencyStore["listProjectDependencies"] = (...args) => this.dependencyTables.listProjectDependencies(...args);
  listApiSchemaRoots: DependencyStore["listApiSchemaRoots"] = (...args) => this.dependencyTables.listApiSchemaRoots(...args);
  replaceDependencySymbolUsage: DependencyStore["replaceDependencySymbolUsage"] = async (...args) => {
    const claim = args[3]?.claim;
    if (claim) {
      const task = this.tasks.get(claim.taskId);
      if (task?.status !== "RUNNING" || task.trigger !== "PROFILE_DEPENDENCY_SCAN"
        || task.project.id !== args[0] || task.runOwner !== claim.runOwner
        || !(Date.parse(task.runClaimUntil ?? "") > Date.now())) return false;
    }
    return this.dependencyTables.replaceDependencySymbolUsage(...args);
  };
  listDependencySymbolUsage: DependencyStore["listDependencySymbolUsage"] = (...args) => this.dependencyTables.listDependencySymbolUsage(...args);
  saveExportChangeSet: DependencyStore["saveExportChangeSet"] = (...args) => this.dependencyTables.saveExportChangeSet(...args);
  getExportChangeSet: DependencyStore["getExportChangeSet"] = (...args) => this.dependencyTables.getExportChangeSet(...args);
  listExportChangeSets: DependencyStore["listExportChangeSets"] = (...args) => this.dependencyTables.listExportChangeSets(...args);
  saveChangeNoticeDraft: DependencyStore["saveChangeNoticeDraft"] = (...args) => this.dependencyTables.saveChangeNoticeDraft(...args);
  getChangeNotice: DependencyStore["getChangeNotice"] = (...args) => this.dependencyTables.getChangeNotice(...args);
  updateChangeNotice: DependencyStore["updateChangeNotice"] = (...args) => this.dependencyTables.updateChangeNotice(...args);
  listChangeNotices: DependencyStore["listChangeNotices"] = (...args) => this.dependencyTables.listChangeNotices(...args);
  pruneDependencyScope: DependencyStore["pruneDependencyScope"] = (...args) => this.dependencyTables.pruneDependencyScope(...args);

  async findTaskByDedupeKey(dedupeKey: string): Promise<Task | undefined> {
    const found = Array.from(this.tasks.values())
      .filter((task) => task.dedupeKey === dedupeKey)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return found ? structuredClone(found) : undefined;
  }

  async getSkillSource(name: string, options: { includeDeleted?: boolean } = {}): Promise<SkillSourceRecord | undefined> {
    const record = this.skillSources.get(name);
    if (!record || (record.deletedAt && !options.includeDeleted)) {
      return undefined;
    }
    return structuredClone(record);
  }

  async listSkillSources(options: { includeDeleted?: boolean } = {}): Promise<SkillSourceRecord[]> {
    return [...this.skillSources.values()]
      .filter((record) => options.includeDeleted || !record.deletedAt)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((record) => structuredClone(record));
  }

  async createSkillSource(input: CreateSkillSourceInput): Promise<SkillSourceRecord> {
    const existing = this.skillSources.get(input.name);
    const now = new Date();
    if (existing && !skillSourceNameReleased(existing, now)) {
      throw new SkillSourceConflictError(`包名 ${input.name} 已被占用`);
    }
    const record: SkillSourceRecord = {
      ...stripUndefined(input),
      incarnation: randomUUID(),
      generation: 0,
      visibility: "public",
      status: "active",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    this.skillSources.set(input.name, record);
    for (const [key, entry] of this.skillImports) {
      if (entry.sourceName === input.name) this.skillImports.delete(key);
    }
    return structuredClone(record);
  }

  async updateSkillSource(name: string, patch: SkillSourcePatch): Promise<SkillSourceRecord | undefined> {
    const current = this.skillSources.get(name);
    if (!current) {
      return undefined;
    }
    const { clear, expectGeneration, ...fields } = patch;
    if (expectGeneration !== undefined && current.generation !== expectGeneration) {
      return undefined;
    }
    const next: SkillSourceRecord = { ...current, ...stripUndefined(fields), updatedAt: new Date().toISOString() };
    for (const key of clear ?? []) delete next[key];
    if (skillSourceConfigChanged(current, next)) next.generation = current.generation + 1;
    this.skillSources.set(name, next);
    return structuredClone(next);
  }

  async deleteSkillSource(name: string): Promise<boolean> {
    if (!this.skillSources.delete(name)) return false;
    for (const [key, entry] of this.skillImports) {
      if (entry.sourceName === name) this.skillImports.delete(key);
    }
    return true;
  }

  async listSkillImports(scopes: readonly SkillImportScope[]): Promise<SkillImportRecord[]> {
    const keys = new Set(scopes.map((scope) => `${scope.scopeKind}:${scope.scopeRef}`));
    return [...this.skillImports.values()]
      .filter((entry) => keys.has(`${entry.scopeKind}:${entry.scopeRef}`))
      .map((entry) => ({ ...entry }));
  }

  async addSkillImport(scope: SkillImportScope, sourceName: string, importedByUserId?: number): Promise<SkillImportRecord> {
    const key = `${scope.scopeKind}:${scope.scopeRef}:${sourceName}`;
    const existing = this.skillImports.get(key);
    if (existing) {
      return { ...existing };
    }
    const record: SkillImportRecord = {
      id: randomUUID(),
      ...scope,
      sourceName,
      ...(importedByUserId !== undefined ? { importedByUserId } : {}),
      createdAt: new Date().toISOString(),
    };
    this.skillImports.set(key, record);
    return { ...record };
  }

  async removeSkillImport(scope: SkillImportScope, sourceName: string): Promise<boolean> {
    return this.skillImports.delete(`${scope.scopeKind}:${scope.scopeRef}:${sourceName}`);
  }

  async listSkillBindings(scopes: readonly SkillBindingScope[]): Promise<SkillBindingRecord[]> {
    return scopes.flatMap((scope) => {
      const record = this.skillBindings.get(skillBindingKey(scope));
      return record ? [structuredClone(record)] : [];
    });
  }

  async listAllSkillBindings(): Promise<SkillBindingRecord[]> {
    return [...this.skillBindings.values()].map((record) => structuredClone(record));
  }

  async putSkillBinding(scope: SkillBindingScope, input: SkillBindingInput, updatedByUserId?: number): Promise<SkillBindingRecord> {
    const key = skillBindingKey(scope);
    const current = this.skillBindings.get(key);
    const now = new Date().toISOString();
    const record: SkillBindingRecord = {
      id: current?.id ?? randomUUID(),
      scopeKind: scope.scopeKind,
      ...(scope.scopeKind !== "system" && scope.scopeRef ? { scopeRef: scope.scopeRef } : {}),
      roles: structuredClone(input.roles),
      extraSkills: structuredClone(input.extraSkills),
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    };
    this.skillBindings.set(key, record);
    return structuredClone(record);
  }

  async deleteSkillBinding(scope: SkillBindingScope): Promise<boolean> {
    return this.skillBindings.delete(skillBindingKey(scope));
  }

  async setSkills(taskId: string, snapshots: SkillSnapshot[]): Promise<void> {
    this.skills.set(taskId, snapshots);
  }

  async getSkills(taskId: string): Promise<SkillSnapshot[]> {
    return this.skills.get(taskId) ?? [];
  }

  async setPromptBlocks(taskId: string, blocks: PromptBlockSnapshotInput[]): Promise<void> {
    const createdAt = new Date().toISOString();
    this.promptBlocks.set(
      taskId,
      blocks.map((block) => ({ ...block, id: `${taskId}:${block.ordinal}`, taskId, createdAt })),
    );
  }

  async getPromptBlocks(taskId: string): Promise<PromptBlockSnapshot[]> {
    return [...(this.promptBlocks.get(taskId) ?? [])].sort((a, b) => a.ordinal - b.ordinal);
  }

  async listPromptBlockOrdinals(taskId: string): Promise<Array<{ ordinal: number; contentHash: string }>> {
    return (this.promptBlocks.get(taskId) ?? [])
      .map((block) => ({ ordinal: block.ordinal, contentHash: block.contentHash }))
      .sort((a, b) => a.ordinal - b.ordinal);
  }

  async getPromptBlock(taskId: string, ordinal: number): Promise<PromptBlockSnapshot | undefined> {
    return (this.promptBlocks.get(taskId) ?? []).find((block) => block.ordinal === ordinal);
  }

  async saveGitLabContextSnapshot(snapshot: GitLabContextSnapshot): Promise<GitLabContextSnapshot> {
    this.requireTask(snapshot.taskId);
    this.gitLabContextSnapshots.set(snapshot.contextSnapshotId, snapshot);
    return snapshot;
  }

  async getGitLabContextSnapshot(id: string): Promise<GitLabContextSnapshot | undefined> {
    return this.gitLabContextSnapshots.get(id);
  }

  async redactStoredTaskText(
    taskId: string,
    redactors: { text: SecretRedactor; snapshot: SecretRedactor },
  ): Promise<RedactStoredTaskTextResult> {
    const result: RedactStoredTaskTextResult = { logs: 0, promptBlocks: 0, contextSnapshots: 0 };
    if (redactStoredTaskTextIsNoop(redactors)) {
      return result;
    }
    if (redactors.text.rewrites) {
      for (const log of this.logs.get(taskId) ?? []) {
        const message = redactors.text.redact(log.message);
        if (message !== log.message) {
          log.message = message;
          result.logs += 1;
        }
      }
      const blocks = this.promptBlocks.get(taskId);
      if (blocks) {
        this.promptBlocks.set(taskId, blocks.map((block) => {
          const content = redactors.text.redact(block.content);
          if (content === block.content) {
            return block;
          }
          result.promptBlocks += 1;
          return { ...block, content };
        }));
      }
    }
    if (redactors.snapshot.rewrites) {
      for (const [id, snapshot] of this.gitLabContextSnapshots) {
        if (snapshot.taskId !== taskId) {
          continue;
        }
        const redacted = redactDeep(snapshot, redactors.snapshot);
        // Deep equality by serialisation: `redactDeep` rebuilds every plain
        // object it walks, so reference identity says nothing about whether a
        // value actually changed.
        if (JSON.stringify(redacted) !== JSON.stringify(snapshot)) {
          this.gitLabContextSnapshots.set(id, redacted);
          result.contextSnapshots += 1;
        }
      }
    }
    return result;
  }

  async getLatestGitLabContextSnapshotForTask(taskId: string): Promise<GitLabContextSnapshot | undefined> {
    return Array.from(this.gitLabContextSnapshots.values())
      .filter((snapshot) => snapshot.taskId === taskId)
      .sort((a, b) => b.contextFetchedAt.localeCompare(a.contextFetchedAt))[0];
  }

  createIssuePlanArtifact(input: CreateIssuePlanArtifactInput): Promise<IssuePlanArtifact>;
  createIssuePlanArtifact(input: CreateIssuePlanArtifactInput, liveRunOwner: string): Promise<IssuePlanArtifact | undefined>;
  async createIssuePlanArtifact(input: CreateIssuePlanArtifactInput, liveRunOwner?: string): Promise<IssuePlanArtifact | undefined> {
    const task = this.requireTask(input.taskId);
    if (liveRunOwner !== undefined && (task.status !== "RUNNING" || task.runOwner !== liveRunOwner ||
        !(Date.parse(task.runClaimUntil ?? "") > Date.now()))) return undefined;
    const now = new Date().toISOString();
    for (const artifact of this.issuePlanArtifacts.values()) {
      if (
        artifact.projectId === input.projectId &&
        artifact.issueIid === input.issueIid &&
        artifact.approvalStatus === "PENDING"
      ) {
        this.issuePlanArtifacts.set(artifact.id, {
          ...artifact,
          approvalStatus: "SUPERSEDED",
          supersededAt: now,
          updatedAt: now,
        });
      }
    }
    const artifact: IssuePlanArtifact = {
      id: input.id ?? randomUUID(),
      taskId: input.taskId,
      projectId: input.projectId,
      issueIid: input.issueIid,
      planHash: input.planHash,
      sourcePath: input.sourcePath,
      sourceTokenHash: input.sourceTokenHash,
      publicSourceUrl: input.publicSourceUrl,
      plannotatorUrl: input.plannotatorUrl,
      plannotatorJson: input.plannotatorJson,
      approvalStatus: "PENDING",
      createdAt: now,
      updatedAt: now,
    };
    this.issuePlanArtifacts.set(artifact.id, artifact);
    return artifact;
  }

  async getIssuePlanArtifact(id: string): Promise<IssuePlanArtifact | undefined> {
    return this.issuePlanArtifacts.get(id);
  }

  async getIssuePlanArtifactForTask(taskId: string): Promise<IssuePlanArtifact | undefined> {
    return Array.from(this.issuePlanArtifacts.values())
      .filter((artifact) => artifact.taskId === taskId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  async getIssuePlanArtifactForSourceToken(id: string, sourceTokenHash: string): Promise<IssuePlanArtifact | undefined> {
    const artifact = this.issuePlanArtifacts.get(id);
    return artifact?.sourceTokenHash === sourceTokenHash ? artifact : undefined;
  }

  async getLatestIssuePlanArtifact(projectId: number, issueIid: number): Promise<IssuePlanArtifact | undefined> {
    return this.latestIssuePlanArtifact(projectId, issueIid);
  }

  private latestIssuePlanArtifact(projectId: number, issueIid: number): IssuePlanArtifact | undefined {
    return Array.from(this.issuePlanArtifacts.values())
      .filter((artifact) =>
        artifact.projectId === projectId &&
        artifact.issueIid === issueIid &&
        artifact.approvalStatus !== "SUPERSEDED"
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  async listPendingPlanArtifacts(): Promise<PendingPlanArtifact[]> {
    const directTasks = Array.from(this.tasks.values()).filter((task) =>
      (task.trigger === "ISSUE_PLANNED_IMPLEMENTATION" || isNoPlanTask(task)) && isEffectiveNoPlanTask(task));
    const issueArtifacts = Array.from(this.issuePlanArtifacts.values())
      .filter((artifact) => artifact.approvalStatus === "PENDING")
      .filter((artifact) => !directTasks.some((task) => task.trigger === "ISSUE_PLANNED_IMPLEMENTATION" &&
        task.project.id === artifact.projectId && task.issue?.iid === artifact.issueIid && task.createdAt > artifact.createdAt))
      .flatMap((artifact) => {
        const task = this.tasks.get(artifact.taskId);
        return task ? [{ type: "issue" as const, artifact, task }] : [];
      });
    const mergeRequestArtifacts: PendingPlanArtifact[] = [];
    // The latest published plan is a boundary even after it has been archived.
    // With no live head, looking up the latest *unarchived* plan revives an older head.
    const latestByMr = new Map<string, MergeRequestPlanArtifact>();
    for (const artifact of this.mergeRequestPlanArtifacts.values()) {
      const key = makeMergeRequestLifecycleKey(artifact.projectId, artifact.mergeRequestIid);
      const prior = latestByMr.get(key);
      if (!prior || prior.generation <= artifact.generation) latestByMr.set(key, artifact);
    }
    for (const artifact of latestByMr.values()) {
      if (artifact.approvalStatus !== "PENDING") continue;
      const { projectId, mergeRequestIid, headSha, generation } = artifact;
      const current = this.mergeRequestLifecycles.get(makeMergeRequestLifecycleKey(projectId, mergeRequestIid));
      if (current && (current.status !== "OPEN" || current.generation !== generation)) continue;
      if (current?.headSha && current.headSha !== headSha) continue;
      if (directTasks.some((task) => task.project.id === projectId && task.mergeRequest?.iid === mergeRequestIid &&
        task.headSha === headSha && (task.generation ?? 1) === generation && task.createdAt > artifact.createdAt)) continue;
      const task = this.tasks.get(artifact.taskId);
      if (task) mergeRequestArtifacts.push({ type: "merge_request", artifact, task });
    }
    return [...issueArtifacts, ...mergeRequestArtifacts]
      .sort((left, right) => right.artifact.createdAt.localeCompare(left.artifact.createdAt));
  }

  async updateIssuePlanArtifactAnnotation(
    input: UpdateIssuePlanArtifactAnnotationInput,
  ): Promise<IssuePlanArtifact | undefined> {
    const artifact = this.issuePlanArtifacts.get(input.artifactId);
    if (!artifact) {
      return undefined;
    }
    const updated = {
      ...artifact,
      plannotatorUrl: input.plannotatorUrl,
      plannotatorJson: input.plannotatorJson,
      updatedAt: new Date().toISOString(),
    };
    this.issuePlanArtifacts.set(updated.id, updated);
    return updated;
  }

  async supersedeIssuePlanArtifact(id: string): Promise<IssuePlanArtifact | undefined> {
    const artifact = this.issuePlanArtifacts.get(id);
    if (!artifact || artifact.approvalStatus !== "PENDING") {
      return undefined;
    }
    const now = new Date().toISOString();
    const updated = {
      ...artifact,
      approvalStatus: "SUPERSEDED" as const,
      supersededAt: now,
      updatedAt: now,
    };
    this.issuePlanArtifacts.set(updated.id, updated);
    return updated;
  }

  async approveIssuePlanArtifact(input: ApproveIssuePlanArtifactInput): Promise<ApproveIssuePlanArtifactResult> {
    const initial = this.requireIssuePlanArtifact(input.artifactId);
    const latest = this.latestIssuePlanArtifact(initial.projectId, initial.issueIid);
    const artifact = this.requireIssuePlanArtifact(input.artifactId);
    if (latest?.id !== artifact.id || artifact.approvalStatus === "SUPERSEDED" ||
        (input.expectedPendingPlan && (!matchesPendingPlanVersion(artifact, input.expectedPendingPlan) || this.activePlanAsideFrom(artifact)))) {
      return { status: "stale", artifact };
    }
    if (artifact.implementationTaskId || artifact.approvalStatus === "APPROVED") {
      return { status: "duplicate", artifact };
    }
    const now = new Date().toISOString();
    const approved: IssuePlanArtifact = {
      ...artifact,
      approvalStatus: "APPROVED",
      approvalNoteId: input.approvalNoteId,
      approvedByUsername: input.approvedByUsername,
      approvalActor: input.approvalActor,
      implementationTaskId: input.implementationTaskId,
      approvedAt: now,
      updatedAt: now,
    };
    this.issuePlanArtifacts.set(approved.id, approved);
    return { status: "approved", artifact: approved };
  }

  async retryIssuePlanArtifactImplementation(
    input: RetryIssuePlanArtifactImplementationInput,
  ): Promise<IssuePlanArtifact | undefined> {
    const artifact = this.issuePlanArtifacts.get(input.artifactId);
    if (!artifact) {
      return undefined;
    }
    const latest = this.latestIssuePlanArtifact(artifact.projectId, artifact.issueIid);
    if (
      latest?.id !== artifact.id ||
      artifact.approvalStatus !== "APPROVED"
    ) {
      return undefined;
    }
    if (artifact.implementationTaskId === input.implementationTaskId) return input.requireTransition ? undefined : artifact;
    if (artifact.draftMergeRequestIid || artifact.implementationTaskId !== input.expectedPreviousImplementationTaskId) {
      return undefined;
    }
    const updated: IssuePlanArtifact = {
      ...artifact,
      approvalNoteId: input.approvalNoteId,
      approvedByUsername: input.approvedByUsername,
      approvalActor: input.approvalActor ?? artifact.approvalActor,
      implementationTaskId: input.implementationTaskId,
      updatedAt: new Date().toISOString(),
    };
    this.issuePlanArtifacts.set(updated.id, updated);
    return updated;
  }

  async completeIssuePlanDraftMergeRequest(
    input: CompleteIssuePlanDraftMergeRequestInput,
  ): Promise<IssuePlanArtifact | undefined> {
    const artifact = this.issuePlanArtifacts.get(input.artifactId);
    if (!artifact) {
      return undefined;
    }
    const updated: IssuePlanArtifact = {
      ...artifact,
      draftMergeRequestIid: input.draftMergeRequestIid,
      draftMergeRequestWebUrl: input.draftMergeRequestWebUrl,
      updatedAt: new Date().toISOString(),
    };
    this.issuePlanArtifacts.set(updated.id, updated);
    return updated;
  }

  async createIssuePlanAction(input: CreateIssuePlanActionInput): Promise<IssuePlanAction> {
    const action: IssuePlanAction = {
      id: randomUUID(),
      artifactId: input.artifactId,
      projectId: input.projectId,
      issueIid: input.issueIid,
      action: input.action,
      source: input.source,
      actorUsername: input.actorUsername,
      actorGitLabUserId: input.actorGitLabUserId,
      actorAvatarUrl: input.actorAvatarUrl,
      actorProfileUrl: input.actorProfileUrl,
      feedback: input.feedback,
      gitlabNoteId: input.gitlabNoteId,
      resultStatus: input.resultStatus,
      resultTaskId: input.resultTaskId,
      createdAt: new Date().toISOString(),
    };
    this.issuePlanActions.set(action.id, action);
    return action;
  }

  async listIssuePlanActions(projectId: number, issueIid: number, gitlabNoteId?: string): Promise<IssuePlanAction[]> {
    return Array.from(this.issuePlanActions.values())
      .filter((action) => action.projectId === projectId && action.issueIid === issueIid)
      .filter((action) => gitlabNoteId === undefined || action.gitlabNoteId === gitlabNoteId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async createMergeRequestPlanArtifact(input: CreateMergeRequestPlanArtifactInput): Promise<MergeRequestPlanArtifact> {
    this.requireTask(input.taskId);
    const now = new Date().toISOString();
    for (const artifact of this.mergeRequestPlanArtifacts.values()) {
      if (
        artifact.projectId === input.projectId &&
        artifact.mergeRequestIid === input.mergeRequestIid &&
        artifact.headSha === input.headSha &&
        artifact.generation === input.generation &&
        artifact.approvalStatus === "PENDING"
      ) {
        this.mergeRequestPlanArtifacts.set(artifact.id, {
          ...artifact,
          approvalStatus: "SUPERSEDED",
          supersededAt: now,
          updatedAt: now,
        });
      }
    }
    const artifact: MergeRequestPlanArtifact = {
      id: input.id ?? randomUUID(),
      taskId: input.taskId,
      projectId: input.projectId,
      mergeRequestIid: input.mergeRequestIid,
      headSha: input.headSha,
      generation: input.generation,
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      planHash: input.planHash,
      sourcePath: input.sourcePath,
      sourceTokenHash: input.sourceTokenHash,
      publicSourceUrl: input.publicSourceUrl,
      plannotatorUrl: input.plannotatorUrl,
      plannotatorJson: input.plannotatorJson,
      approvalStatus: "PENDING",
      createdAt: now,
      updatedAt: now,
    };
    this.mergeRequestPlanArtifacts.set(artifact.id, artifact);
    return artifact;
  }

  async getMergeRequestPlanArtifact(id: string): Promise<MergeRequestPlanArtifact | undefined> {
    return this.mergeRequestPlanArtifacts.get(id);
  }

  async getMergeRequestPlanArtifactForTask(taskId: string): Promise<MergeRequestPlanArtifact | undefined> {
    return Array.from(this.mergeRequestPlanArtifacts.values())
      .filter((artifact) => artifact.taskId === taskId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  async getMergeRequestPlanArtifactForSourceToken(
    id: string,
    sourceTokenHash: string,
  ): Promise<MergeRequestPlanArtifact | undefined> {
    const artifact = this.mergeRequestPlanArtifacts.get(id);
    return artifact?.sourceTokenHash === sourceTokenHash ? artifact : undefined;
  }

  async getLatestMergeRequestPlanArtifact(
    projectId: number,
    mergeRequestIid: number,
    headSha?: string,
    generation?: number,
  ): Promise<MergeRequestPlanArtifact | undefined> {
    return this.latestMergeRequestPlanArtifact(projectId, mergeRequestIid, headSha, generation);
  }

  private latestMergeRequestPlanArtifact(
    projectId: number,
    mergeRequestIid: number,
    headSha?: string,
    generation?: number,
  ): MergeRequestPlanArtifact | undefined {
    return Array.from(this.mergeRequestPlanArtifacts.values())
      .filter((artifact) =>
        artifact.projectId === projectId &&
        artifact.mergeRequestIid === mergeRequestIid &&
        (headSha === undefined || artifact.headSha === headSha) &&
        (generation === undefined || artifact.generation === generation) &&
        artifact.approvalStatus !== "SUPERSEDED"
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  async updateMergeRequestPlanArtifactAnnotation(
    input: UpdateMergeRequestPlanArtifactAnnotationInput,
  ): Promise<MergeRequestPlanArtifact | undefined> {
    const artifact = this.mergeRequestPlanArtifacts.get(input.artifactId);
    if (!artifact) {
      return undefined;
    }
    const updated = {
      ...artifact,
      plannotatorUrl: input.plannotatorUrl,
      plannotatorJson: input.plannotatorJson,
      updatedAt: new Date().toISOString(),
    };
    this.mergeRequestPlanArtifacts.set(updated.id, updated);
    return updated;
  }

  async supersedeMergeRequestPlanArtifact(id: string): Promise<MergeRequestPlanArtifact | undefined> {
    const artifact = this.mergeRequestPlanArtifacts.get(id);
    if (!artifact || artifact.approvalStatus !== "PENDING") {
      return undefined;
    }
    const now = new Date().toISOString();
    const updated = {
      ...artifact,
      approvalStatus: "SUPERSEDED" as const,
      supersededAt: now,
      updatedAt: now,
    };
    this.mergeRequestPlanArtifacts.set(updated.id, updated);
    return updated;
  }

  async approveMergeRequestPlanArtifact(
    input: ApproveMergeRequestPlanArtifactInput,
  ): Promise<ApproveMergeRequestPlanArtifactResult> {
    const initial = this.requireMergeRequestPlanArtifact(input.artifactId);
    const latest = this.latestMergeRequestPlanArtifact(
      initial.projectId,
      initial.mergeRequestIid,
      initial.headSha,
      initial.generation,
    );
    const artifact = this.requireMergeRequestPlanArtifact(input.artifactId);
    if (
      latest?.id !== artifact.id ||
      artifact.approvalStatus === "SUPERSEDED" ||
      (input.expectedHeadSha !== undefined && input.expectedHeadSha !== artifact.headSha) ||
      (input.expectedGeneration !== undefined && input.expectedGeneration !== artifact.generation) ||
      (input.expectedPendingPlan && (!matchesPendingPlanVersion(artifact, input.expectedPendingPlan) || this.activePlanAsideFrom(artifact)))
    ) {
      return { status: "stale", artifact };
    }
    if (artifact.implementationTaskId || artifact.approvalStatus === "APPROVED") {
      return { status: "duplicate", artifact };
    }
    const now = new Date().toISOString();
    const approved: MergeRequestPlanArtifact = {
      ...artifact,
      approvalStatus: "APPROVED",
      approvalNoteId: input.approvalNoteId,
      approvedByUsername: input.approvedByUsername,
      approvalActor: input.approvalActor,
      implementationTaskId: input.implementationTaskId,
      approvedAt: now,
      updatedAt: now,
    };
    this.mergeRequestPlanArtifacts.set(approved.id, approved);
    return { status: "approved", artifact: approved };
  }

  async retryMergeRequestPlanArtifactImplementation(
    input: RetryMergeRequestPlanArtifactImplementationInput,
  ): Promise<MergeRequestPlanArtifact | undefined> {
    const artifact = this.mergeRequestPlanArtifacts.get(input.artifactId);
    if (!artifact) {
      return undefined;
    }
    const latest = this.latestMergeRequestPlanArtifact(
      artifact.projectId,
      artifact.mergeRequestIid,
      artifact.headSha,
      artifact.generation,
    );
    if (
      latest?.id !== artifact.id ||
      (input.expectedPrevious && (artifact.implementationTaskId !== input.expectedPrevious.taskId ||
        artifact.updatedAt !== input.expectedPrevious.updatedAt)) ||
      artifact.approvalStatus !== "APPROVED" ||
      (input.expectedHeadSha !== undefined && input.expectedHeadSha !== artifact.headSha) ||
      (input.expectedGeneration !== undefined && input.expectedGeneration !== artifact.generation)
    ) {
      return undefined;
    }
    const updated: MergeRequestPlanArtifact = {
      ...artifact,
      approvalNoteId: input.approvalNoteId,
      approvedByUsername: input.approvedByUsername,
      approvalActor: input.approvalActor ?? artifact.approvalActor,
      implementationTaskId: input.implementationTaskId,
      updatedAt: new Date().toISOString(),
    };
    this.mergeRequestPlanArtifacts.set(updated.id, updated);
    return updated;
  }

  async createMergeRequestPlanAction(input: CreateMergeRequestPlanActionInput): Promise<MergeRequestPlanAction> {
    const action: MergeRequestPlanAction = {
      id: randomUUID(),
      artifactId: input.artifactId,
      projectId: input.projectId,
      mergeRequestIid: input.mergeRequestIid,
      action: input.action,
      source: input.source,
      actorUsername: input.actorUsername,
      actorGitLabUserId: input.actorGitLabUserId,
      actorAvatarUrl: input.actorAvatarUrl,
      actorProfileUrl: input.actorProfileUrl,
      feedback: input.feedback,
      gitlabNoteId: input.gitlabNoteId,
      resultStatus: input.resultStatus,
      resultTaskId: input.resultTaskId,
      createdAt: new Date().toISOString(),
    };
    this.mergeRequestPlanActions.set(action.id, action);
    return action;
  }

  async listMergeRequestPlanActions(projectId: number, mergeRequestIid: number, gitlabNoteId?: string): Promise<MergeRequestPlanAction[]> {
    return Array.from(this.mergeRequestPlanActions.values())
      .filter((action) => action.projectId === projectId && action.mergeRequestIid === mergeRequestIid)
      .filter((action) => gitlabNoteId === undefined || action.gitlabNoteId === gitlabNoteId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async createContextClearMarker(input: CreateContextClearMarkerInput): Promise<ContextClearMarker> {
    const marker: ContextClearMarker = {
      id: randomUUID(),
      projectId: input.projectId,
      mergeRequestIid: input.mergeRequestIid,
      issueIid: input.issueIid,
      scope: input.scope,
      actorUsername: input.actorUsername,
      gitlabNoteId: input.gitlabNoteId,
      createdAt: new Date().toISOString(),
    };
    this.contextClearMarkers.set(marker.id, marker);
    return marker;
  }

  async getLatestContextClearMarker(input: GetLatestContextClearMarkerInput): Promise<ContextClearMarker | undefined> {
    return Array.from(this.contextClearMarkers.values())
      .filter((marker) =>
        marker.projectId === input.projectId &&
        (input.mergeRequestIid === undefined || marker.mergeRequestIid === input.mergeRequestIid) &&
        (input.issueIid === undefined || marker.issueIid === input.issueIid) &&
        (marker.scope === "all" || marker.scope === input.scope)
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  async getMergeRequestLifecycle(projectId: number, mergeRequestIid: number): Promise<MergeRequestLifecycle | undefined> {
    return this.mergeRequestLifecycles.get(makeMergeRequestLifecycleKey(projectId, mergeRequestIid));
  }

  async listOpenMergeRequestLifecycles(): Promise<MergeRequestLifecycle[]> {
    return Array.from(this.mergeRequestLifecycles.values())
      .filter((lifecycle) => lifecycle.status === "OPEN")
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }

  async upsertMergeRequestLifecycle(input: MergeRequestLifecycleInput): Promise<MergeRequestLifecycle> {
    return this.withMergeRequestLock(
      input.projectId,
      input.mergeRequestIid,
      () => this.upsertMergeRequestLifecycleUnlocked(input),
    );
  }

  private async upsertMergeRequestLifecycleUnlocked(input: MergeRequestLifecycleInput): Promise<MergeRequestLifecycle> {
    const key = makeMergeRequestLifecycleKey(input.projectId, input.mergeRequestIid);
    const current = this.mergeRequestLifecycles.get(key);
    const { onlyIfMissing, onlyIfHeadSha, reopenFromGeneration, ...lifecycleInput } = input;
    if (reopenFromGeneration !== undefined && (current?.status !== "CLOSED" ||
      current.generation !== reopenFromGeneration || current.headSha !== input.headSha)) throw new StaleReopenError();
    if (current && onlyIfMissing) return current;
    if (current && onlyIfHeadSha !== undefined && (current.headSha ?? null) !== onlyIfHeadSha) return current;
    if (
      current?.status === "CLOSED" &&
      input.status === "OPEN" &&
      (input.generation ?? current.generation) <= current.generation
    ) {
      return current;
    }
    if (
      current?.status === "OPEN" &&
      input.status === "OPEN" &&
      input.generation !== undefined &&
      input.generation < current.generation
    ) {
      return current;
    }
    const reopeningClosedLifecycle = current?.status === "CLOSED" && input.status === "OPEN";
    const next: MergeRequestLifecycle = {
      ...current,
      ...lifecycleInput,
      key,
      generation: input.generation ?? current?.generation ?? 1,
      generationStartedAt: input.generationStartedAt ?? current?.generationStartedAt ?? new Date().toISOString(),
      lastReviewedSha: "lastReviewedSha" in input
        ? input.lastReviewedSha
        : reopeningClosedLifecycle
          ? undefined
          : current?.lastReviewedSha,
      closedAt: input.status === "OPEN" ? undefined : input.closedAt ?? current?.closedAt,
      credentialId: input.credentialId === null
        ? undefined
        : input.credentialId ?? current?.credentialId,
      updatedAt: new Date().toISOString(),
    };
    this.mergeRequestLifecycles.set(key, next);
    return next;
  }

  async closeMergeRequestLifecycle(
    projectId: number,
    mergeRequestIid: number,
    options: CloseMergeRequestLifecycleOptions = {},
  ): Promise<MergeRequestLifecycle | undefined> {
    return this.withMergeRequestLock(
      projectId,
      mergeRequestIid,
      () => this.closeMergeRequestLifecycleUnlocked(projectId, mergeRequestIid, options),
    );
  }

  private async closeMergeRequestLifecycleUnlocked(
    projectId: number,
    mergeRequestIid: number,
    options: CloseMergeRequestLifecycleOptions,
  ): Promise<MergeRequestLifecycle | undefined> {
    const current = await this.getMergeRequestLifecycle(projectId, mergeRequestIid);
    const closeTime = options.eventTime ?? new Date().toISOString();
    if (
      current &&
      options.expectedGeneration !== undefined &&
      current.generation !== options.expectedGeneration
    ) {
      return current;
    }
    if (
      current?.status === "OPEN" &&
      options.eventTime &&
      new Date(options.eventTime).getTime() < new Date(current.generationStartedAt).getTime()
    ) {
      return current;
    }
    if (
      current?.status === "CLOSED" &&
      options.eventTime &&
      current.closedAt &&
      new Date(options.eventTime).getTime() <= new Date(current.closedAt).getTime()
    ) {
      return current;
    }
    if (!current) {
      const key = makeMergeRequestLifecycleKey(projectId, mergeRequestIid);
      const tombstone: MergeRequestLifecycle = {
        key,
        projectId,
        mergeRequestIid,
        generation: options.expectedGeneration ?? 1,
        generationStartedAt: closeTime,
        containerId: "",
        workspacePath: "",
        activeTaskId: undefined,
        activeHeadSha: undefined,
        pendingTaskId: undefined,
        pendingHeadSha: undefined,
        status: "CLOSED",
        closedAt: closeTime,
        updatedAt: new Date().toISOString(),
      };
      this.mergeRequestLifecycles.set(key, tombstone);
      return tombstone;
    }
    const next = {
      ...current,
      status: "CLOSED" as const,
      activeTaskId: undefined,
      activeHeadSha: undefined,
      pendingTaskId: undefined,
      pendingHeadSha: undefined,
      closedAt: closeTime,
      updatedAt: new Date().toISOString(),
    };
    this.mergeRequestLifecycles.set(current.key, next);
    return next;
  }

  async applyRetention(input: ApplyRetentionInput): Promise<RetentionSweepResult> {
    // §20.5: a view waiting for its first open, or generating from it, still
    // needs its review task (source and findings); it is kept until the view ends.
    const heldByDeferredViews = new Set(Array.from(this.reviewViews.values())
      .filter((view) => view.status === "DEFERRED" || view.status === "GENERATING")
      .map((view) => view.reviewTaskId));
    const terminalTaskIds = new Set(Array.from(this.tasks.values())
      .filter((task) =>
        !heldByDeferredViews.has(task.id) &&
        this.sessions.get(task.id)?.status !== "OPEN" &&
        isTerminalTaskStatus(task.status) &&
        Boolean(task.completedAt) &&
        !hasRecoverableReportState(task.reportStatus) &&
        !hasTerminalStatusNoteRecoveryState(task) &&
        !hasAxRuntimeState(task) &&
        new Date(task.completedAt ?? 0).getTime() < new Date(input.terminalTaskCompletedBefore).getTime()
      )
      .map((task) => task.id));
    let logsDeleted = 0;
    let sessionsDeleted = 0;
    let skillSnapshotsDeleted = 0;
    let promptBlocksDeleted = 0;

    for (const taskId of terminalTaskIds) {
      logsDeleted += this.logs.get(taskId)?.length ?? 0;
      this.logs.delete(taskId);
      const session = this.sessions.get(taskId);
      if (session) {
        sessionsDeleted += 1;
        this.sessions.delete(taskId);
      }
      const snapshots = this.skills.get(taskId);
      if (snapshots) {
        skillSnapshotsDeleted += snapshots.length;
        this.skills.delete(taskId);
      }
      promptBlocksDeleted += this.promptBlocks.get(taskId)?.length ?? 0;
      this.promptBlocks.delete(taskId);
      this.tokenUsageStates.delete(taskId);
      this.tasks.delete(taskId);
      this.dockerRetainedExecutions.delete(taskId);
    }

    const closedSessionCutoff = new Date(input.closedSessionExpiredBefore).getTime();
    for (const [taskId, session] of Array.from(this.sessions.entries())) {
      if (
        session.status === "CLOSED" &&
        new Date(session.expiresAt).getTime() < closedSessionCutoff
      ) {
        sessionsDeleted += 1;
        this.sessions.delete(taskId);
      }
    }

    for (const [taskId, list] of Array.from(this.logs.entries())) {
      const compactable = list.filter(log => log.stream !== "gitlab" || !log.message.startsWith(GITLAB_JOINED_REVIEW_NOTE_LOG_PREFIX));
      if (compactable.length <= input.maxLogsPerTask) continue;
      const expired = new Set(compactable.slice(0, compactable.length - input.maxLogsPerTask));
      logsDeleted += expired.size;
      this.logs.set(taskId, list.filter(log => !expired.has(log)));
    }

    const closedLifecycleCutoff = new Date(input.closedLifecycleClosedBefore).getTime();
    let closedLifecyclesDeleted = 0;
    for (const [key, lifecycle] of Array.from(this.mergeRequestLifecycles.entries())) {
      if (
        lifecycle.status === "CLOSED" &&
        lifecycle.closedAt &&
        new Date(lifecycle.closedAt).getTime() < closedLifecycleCutoff
      ) {
        closedLifecyclesDeleted += 1;
        this.mergeRequestLifecycles.delete(key);
      }
    }

    // Prompt text expires on its own clock, so a LIVE task's prompt is dropped
    // once it ages out — the task itself is untouched. This is the point of the
    // separate TTL: the most sensitive record has the shortest life.
    const promptTextCutoff = new Date(input.promptTextCreatedBefore).getTime();
    for (const [taskId, blocks] of Array.from(this.promptBlocks.entries())) {
      const retained = blocks.filter((block) => new Date(block.createdAt).getTime() >= promptTextCutoff);
      if (retained.length === blocks.length) {
        continue;
      }
      promptBlocksDeleted += blocks.length - retained.length;
      if (retained.length === 0) {
        this.promptBlocks.delete(taskId);
      } else {
        this.promptBlocks.set(taskId, retained);
      }
    }

    let proxyTaskTokensDeleted = 0;
    if (input.proxyTaskTokenExpiredBefore) {
      // `expiresAt` alone is the criterion: an already-revoked row is a subset
      // of the expired ones once the cutoff passes, and keying off revokedAt
      // would give revoked and naturally-expired tokens different lifetimes.
      const proxyTokenCutoff = new Date(input.proxyTaskTokenExpiredBefore).getTime();
      for (const [tokenHash, token] of Array.from(this.proxyTaskTokens.entries())) {
        if (new Date(token.expiresAt).getTime() < proxyTokenCutoff) {
          proxyTaskTokensDeleted += 1;
          this.proxyTaskTokens.delete(tokenHash);
        }
      }
    }

    let reviewViewsDeleted = 0;
    let reviewViewsExpired = 0;
    if (input.closedReviewViewClosedBefore) {
      const reviewViewCutoff = new Date(input.closedReviewViewClosedBefore).getTime();
      const lifecycleOf = (view: ReviewViewRecord) =>
        Array.from(this.mergeRequestLifecycles.values()).find((lifecycle) =>
          lifecycle.projectId === view.projectId && lifecycle.mergeRequestIid === view.mergeRequestIid
        );
      const dropDependents = (id: string) => {
        for (const [comparisonId, comparison] of Array.from(this.reviewViewComparisons.entries())) {
          if (comparison.fromViewId === id || comparison.toViewId === id) this.reviewViewComparisons.delete(comparisonId);
        }
        for (const [key, state] of Array.from(this.reviewViewViewerStates.entries())) {
          if (state.viewId === id) this.reviewViewViewerStates.delete(key);
        }
        this.reviewViewHovers.delete(id);
        for (const [key, diff] of Array.from(this.reviewViewDiffs.entries())) {
          if (diff.viewId === id) this.reviewViewDiffs.delete(key);
        }
      };
      for (const [id, view] of Array.from(this.reviewViews.entries())) {
        if (view.status === "EXPIRED") {
          // §18.3.1: a tombstone lives no longer than its lifecycle.
          if (!lifecycleOf(view)) {
            reviewViewsDeleted += 1;
            this.reviewViews.delete(id);
            dropDependents(id);
          }
          continue;
        }
        if (
          isRetainableReviewViewStatus(view.status) &&
          view.closedAt &&
          new Date(view.closedAt).getTime() < reviewViewCutoff
        ) {
          dropDependents(id);
          if (keepsReviewViewTombstone(view, lifecycleOf(view))) {
            reviewViewsExpired += 1;
            this.reviewViews.set(id, reviewViewTombstone(view, new Date().toISOString()));
          } else {
            reviewViewsDeleted += 1;
            this.reviewViews.delete(id);
          }
        }
      }
    }

    let findingOutcomesDeleted = 0;
    if (input.findingOutcomeDecidedBefore) {
      const findingOutcomeCutoff = new Date(input.findingOutcomeDecidedBefore).getTime();
      for (const [key, record] of Array.from(this.findingOutcomes.entries())) {
        if (new Date(record.decidedAt).getTime() < findingOutcomeCutoff) {
          findingOutcomesDeleted += 1;
          this.findingOutcomes.delete(key);
        }
      }
    }

    return {
      terminalTasksDeleted: terminalTaskIds.size,
      closedLifecyclesDeleted,
      logsDeleted,
      sessionsDeleted,
      skillSnapshotsDeleted,
      promptBlocksDeleted,
      proxyTaskTokensDeleted,
      ...(input.closedReviewViewClosedBefore ? { reviewViewsDeleted, reviewViewsExpired } : {}),
      ...(input.findingOutcomeDecidedBefore ? { findingOutcomesDeleted } : {}),
    };
  }

  async enqueueWebhookInboxEntry(input: EnqueueWebhookInboxInput): Promise<WebhookInboxEntry> {
    const now = new Date().toISOString();
    const entry: WebhookInboxEntry = {
      id: randomUUID(),
      status: "PENDING",
      eventKind: input.eventKind,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.mergeRequestIid !== undefined ? { mergeRequestIid: input.mergeRequestIid } : {}),
      ...(input.issueIid !== undefined ? { issueIid: input.issueIid } : {}),
      payload: structuredClone(input.payload),
      attempts: 0,
      nextAttemptAt: input.nextAttemptAt,
      lastError: input.lastError,
      createdAt: now,
      updatedAt: now,
    };
    this.webhookInbox.set(entry.id, entry);
    return structuredClone(entry);
  }

  async claimDueWebhookInboxEntries(input: ClaimWebhookInboxInput): Promise<WebhookInboxEntry[]> {
    const due = Array.from(this.webhookInbox.values())
      .filter((entry) => isWebhookInboxEntryDue(entry, input.now))
      .sort((left, right) => left.nextAttemptAt.localeCompare(right.nextAttemptAt) || left.id.localeCompare(right.id))
      .slice(0, input.limit);
    const updatedAt = new Date().toISOString();
    return due.map((entry) => {
      entry.status = "REPLAYING";
      entry.claimUntil = input.claimUntil;
      entry.updatedAt = updatedAt;
      return structuredClone(entry);
    });
  }

  async settleWebhookInboxEntry(input: SettleWebhookInboxInput): Promise<WebhookInboxEntry | undefined> {
    const entry = this.webhookInbox.get(input.id);
    if (!entry || entry.status !== "REPLAYING") {
      return undefined;
    }
    entry.status = input.status;
    entry.attempts = input.attempts;
    if (input.nextAttemptAt !== undefined) entry.nextAttemptAt = input.nextAttemptAt;
    if (input.lastError !== undefined) entry.lastError = input.lastError;
    if (input.completedAt !== undefined) entry.completedAt = input.completedAt;
    delete entry.claimUntil;
    entry.updatedAt = new Date().toISOString();
    return structuredClone(entry);
  }

  async listWebhookInboxEntries(
    filter: { statuses?: readonly WebhookInboxStatus[]; limit?: number } = {},
  ): Promise<WebhookInboxEntry[]> {
    const rows = Array.from(this.webhookInbox.values())
      .filter((entry) => !filter.statuses?.length || filter.statuses.includes(entry.status))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
    return structuredClone(filter.limit === undefined ? rows : rows.slice(0, filter.limit));
  }

  async pruneWebhookInboxEntries(completedBefore: string): Promise<number> {
    let deleted = 0;
    for (const [id, entry] of this.webhookInbox) {
      if (
        (entry.status === "SUCCEEDED" || entry.status === "FAILED") &&
        entry.completedAt !== undefined &&
        entry.completedAt < completedBefore
      ) {
        this.webhookInbox.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }

  async createReviewView(input: CreateReviewViewInput): Promise<CreateReviewViewResult> {
    const existing = Array.from(this.reviewViews.values()).find((view) =>
      view.projectId === input.projectId &&
      view.mergeRequestIid === input.mergeRequestIid &&
      view.generation === input.generation &&
      view.headSha === input.headSha
    );
    if (existing) {
      return { view: structuredClone(existing), created: false };
    }
    const now = new Date().toISOString();
    const record: ReviewViewRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      mergeRequestIid: input.mergeRequestIid,
      generation: input.generation,
      headSha: input.headSha,
      baseSha: input.baseSha,
      startSha: input.startSha,
      reviewTaskId: input.reviewTaskId,
      status: input.status,
      ...(input.statusReason !== undefined ? { statusReason: input.statusReason } : {}),
      ...(input.status === "DEFERRED" ? { deferredAt: now } : {}),
      schemaVersion: 1,
      ...(input.stats !== undefined ? { stats: structuredClone(input.stats) } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.reviewViews.set(record.id, record);
    return { view: structuredClone(record), created: true };
  }

  async getReviewView(id: string): Promise<ReviewViewRecord | undefined> {
    const view = this.reviewViews.get(id);
    return view ? structuredClone(view) : undefined;
  }

  async getLatestReviewView(
    projectId: number,
    mergeRequestIid: number,
    generation?: number,
    headSha?: string,
  ): Promise<ReviewViewRecord | undefined> {
    const latest = Array.from(this.reviewViews.values())
      .filter((view) =>
        view.projectId === projectId &&
        view.mergeRequestIid === mergeRequestIid &&
        (generation === undefined || view.generation === generation) &&
        (headSha === undefined || view.headSha === headSha)
      )
      .sort(compareReviewViewsNewestFirst)[0];
    return latest ? structuredClone(latest) : undefined;
  }

  async listReviewViews(filter: ListReviewViewsFilter): Promise<ReviewViewRecord[]> {
    return Array.from(this.reviewViews.values())
      .filter((view) =>
        view.projectId === filter.projectId &&
        view.mergeRequestIid === filter.mergeRequestIid &&
        (filter.generation === "all" || view.generation === filter.generation) &&
        (filter.statuses === undefined || filter.statuses.includes(view.status)) &&
        (filter.excludeHeadSha === undefined || view.headSha !== filter.excludeHeadSha)
      )
      .sort(compareReviewViewsNewestFirst)
      .map((view) => structuredClone(view));
  }

  async getKnownProjectPath(projectId: number): Promise<string | undefined> {
    let newest: Task | undefined;
    for (const task of this.tasks.values()) {
      if (task.project.id === projectId && (!newest || task.createdAt > newest.createdAt)) newest = task;
    }
    return newest?.project.pathWithNamespace;
  }

  async listReviewViewPreviewTargets(filter: ReviewViewPreviewTargetFilter): Promise<ReviewViewIgnoreRulePreviewTarget[]> {
    const seen = new Set<string>();
    const targets: ReviewViewIgnoreRulePreviewTarget[] = [];
    for (const view of Array.from(this.reviewViews.values()).sort(compareReviewViewsNewestFirst)) {
      if (!view.diff || (filter.projectId !== undefined && view.projectId !== filter.projectId)) continue;
      const task = this.tasks.get(view.reviewTaskId);
      const projectPath = task?.project.pathWithNamespace ?? null;
      if (filter.groupPath !== undefined && !projectPath?.startsWith(`${filter.groupPath}/`)) continue;
      const key = `${view.projectId}!${view.mergeRequestIid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({
        viewId: view.id,
        projectId: view.projectId,
        projectPath,
        mergeRequestIid: view.mergeRequestIid,
        title: task?.mergeRequest?.title ?? null,
        headSha: view.headSha,
        createdAt: view.createdAt,
      });
      if (targets.length >= filter.limit) break;
    }
    return targets;
  }

  async updateReviewView(
    id: string,
    patch: ReviewViewPatch,
    guard: ReviewViewUpdateGuard = {},
  ): Promise<ReviewViewRecord | undefined> {
    const current = this.reviewViews.get(id);
    if (!current || !reviewViewGuardHolds(current, guard)) {
      return undefined;
    }
    const { clearHoverIndex, ...fields } = patch;
    const next = applyReviewViewPatch(current, fields, new Date().toISOString());
    this.reviewViews.set(id, next);
    if (clearHoverIndex || (patch.status && HISTORICAL_REVIEW_VIEW_STATUSES.includes(patch.status))) this.reviewViewHovers.delete(id);
    return structuredClone(next);
  }

  async markReviewViewOpened(id: string, input: { at: string; userId?: number }): Promise<boolean> {
    const current = this.reviewViews.get(id);
    if (!current || current.firstOpenedAt !== undefined) return false;
    // Not `updatedAt`: an open is not an edit of the view (the enqueue grace period counts from it).
    this.reviewViews.set(id, {
      ...current,
      firstOpenedAt: input.at,
      ...(input.userId !== undefined ? { firstOpenedByUserId: input.userId } : {}),
    });
    return true;
  }

  async listReviewViewReadyTimings(filter: { since: string; limit: number }): Promise<ReviewViewReadyTiming[]> {
    const since = new Date(filter.since).getTime();
    return Array.from(this.reviewViews.values())
      .filter((view) => view.readyAt !== undefined && view.viewTaskId !== undefined && new Date(view.readyAt).getTime() >= since)
      .sort(compareReviewViewsNewestFirst)
      .slice(0, filter.limit)
      .map((view) => ({ viewTaskId: view.viewTaskId!, readyAt: view.readyAt!, changedLines: view.stats?.changedLines ?? 0 }));
  }

  async anyReviewViewOpened(filter: { projectId: number; mergeRequestIid: number; generation: number }): Promise<boolean> {
    return Array.from(this.reviewViews.values()).some((view) =>
      view.projectId === filter.projectId &&
      view.mergeRequestIid === filter.mergeRequestIid &&
      view.generation === filter.generation &&
      view.firstOpenedAt !== undefined &&
      view.viewTaskId !== undefined
    );
  }

  async listDeferredReviewViews(filter: { since: string; projectId?: number }): Promise<DeferredReviewViewState[]> {
    const since = new Date(filter.since).getTime();
    return Array.from(this.reviewViews.values())
      .filter((view) =>
        view.deferredAt !== undefined &&
        new Date(view.deferredAt).getTime() >= since &&
        (filter.projectId === undefined || view.projectId === filter.projectId)
      )
      .map((view) => ({
        id: view.id,
        projectId: view.projectId,
        reviewTaskId: view.reviewTaskId,
        status: view.status,
        ...(view.viewTaskId !== undefined ? { viewTaskId: view.viewTaskId } : {}),
        deferredAt: view.deferredAt!,
      }));
  }

  async listReviewViewOpenStates(ids: readonly string[]): Promise<ReviewViewOpenState[]> {
    const states: ReviewViewOpenState[] = [];
    for (const id of new Set(ids)) {
      const view = this.reviewViews.get(id);
      if (!view) continue;
      states.push({
        id: view.id,
        status: view.status,
        ...(view.firstOpenedAt !== undefined ? { firstOpenedAt: view.firstOpenedAt } : {}),
        ...(view.generationTrigger !== undefined ? { generationTrigger: view.generationTrigger } : {}),
      });
    }
    return states;
  }

  async supersedeReviewViews(input: SupersedeReviewViewsInput): Promise<number> {
    let changed = 0;
    for (const view of Array.from(this.reviewViews.values())) {
      if (
        view.projectId === input.projectId &&
        view.mergeRequestIid === input.mergeRequestIid &&
        view.generation === input.generation &&
        view.headSha !== input.currentHeadSha &&
        view.status === "READY"
      ) {
        this.reviewViews.set(view.id, applyReviewViewPatch(view, {
          status: "SUPERSEDED",
          supersededAt: input.supersededAt,
        }, input.supersededAt));
        this.reviewViewHovers.delete(view.id);
        changed += 1;
      }
    }
    return changed;
  }

  async closeReviewViews(input: CloseReviewViewsInput): Promise<number> {
    let changed = 0;
    for (const view of Array.from(this.reviewViews.values())) {
      if (
        view.projectId !== input.projectId ||
        view.mergeRequestIid !== input.mergeRequestIid ||
        view.generation !== input.generation
      ) {
        continue;
      }
      if (CLOSABLE_REVIEW_VIEW_STATUSES.includes(view.status)) {
        this.reviewViews.set(view.id, applyReviewViewPatch(view, {
          status: "CLOSED",
          closedAt: input.closedAt,
          ...(view.status === "DEFERRED" ? { statusReason: DEFERRED_CLOSED_REASON } : {}),
        }, input.closedAt));
        this.reviewViewHovers.delete(view.id);
        changed += 1;
      } else if (view.status === "SKIPPED" && !view.closedAt) {
        this.reviewViews.set(view.id, applyReviewViewPatch(view, { closedAt: input.closedAt }, input.closedAt));
      }
    }
    // §15.3.4: the comparisons whose newer view belongs to the closed generation turn read-only too.
    for (const comparison of Array.from(this.reviewViewComparisons.values())) {
      const toView = this.reviewViews.get(comparison.toViewId);
      if (
        toView?.projectId === input.projectId &&
        toView.mergeRequestIid === input.mergeRequestIid &&
        toView.generation === input.generation &&
        CLOSABLE_REVIEW_VIEW_COMPARISON_STATUSES.includes(comparison.status)
      ) {
        this.reviewViewComparisons.set(comparison.id, applyComparisonPatch(comparison, {
          status: "CLOSED",
          closedAt: input.closedAt,
        }, input.closedAt));
      }
    }
    return changed;
  }

  async getReviewViewViewerState(viewId: string, gitlabUserId: number): Promise<ReviewViewViewerState | undefined> {
    const state = this.reviewViewViewerStates.get(`${viewId}:${gitlabUserId}`);
    return state ? viewerStateCopy(state) : undefined;
  }

  async saveReviewViewViewerState(viewId: string, gitlabUserId: number, update: ReviewViewViewerUpdate): Promise<ReviewViewViewerState> {
    const key = `${viewId}:${gitlabUserId}`;
    const current = this.reviewViewViewerStates.get(key);
    const next = {
      viewId,
      viewedHunkIds: [...(update.viewedHunkIds ?? current?.viewedHunkIds ?? [])],
      decidedUnitIds: [...(update.decidedUnitIds ?? current?.decidedUnitIds ?? [])],
      fold: { ...(update.fold ?? current?.fold ?? {}) },
      seenLines: structuredClone(update.seenLines ?? current?.seenLines ?? {}),
      ...((update.carry ?? current?.carry) ? { carry: structuredClone(update.carry ?? current?.carry)! } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.reviewViewViewerStates.set(key, next);
    return viewerStateCopy(next);
  }

  async latestReviewViewViewerState(viewIds: readonly string[], gitlabUserId: number): Promise<{ viewId: string; state: ReviewViewViewerState; updatedAt: string } | undefined> {
    const wanted = new Set(viewIds);
    let latest: (ReviewViewViewerState & { viewId: string; updatedAt: string }) | undefined;
    for (const [key, state] of this.reviewViewViewerStates) {
      if (!wanted.has(state.viewId) || key !== `${state.viewId}:${gitlabUserId}`) continue;
      if (!latest || state.updatedAt > latest.updatedAt) latest = state;
    }
    return latest ? { viewId: latest.viewId, state: viewerStateCopy(latest), updatedAt: latest.updatedAt } : undefined;
  }

  async saveReviewViewHover(viewId: string, input: SaveReviewViewHoverInput, expectedViewTaskId?: string | null): Promise<boolean> {
    const view = this.reviewViews.get(viewId);
    if (expectedViewTaskId !== undefined && (view?.viewTaskId ?? null) !== expectedViewTaskId) return false;
    if (!view || !HOVER_REVIEW_VIEW_STATUSES.includes(view.status)) {
      if (expectedViewTaskId === undefined) this.reviewViewHovers.delete(viewId);
      return false;
    }
    const current = this.reviewViewHovers.get(viewId);
    const files = input.files
      ? new Map(Object.entries(input.files).map(([fileId, file]) => [fileId, structuredClone(file)]))
      : current?.files ?? new Map<string, ReviewViewHoverFile>();
    const snippets = input.snippets
      ? new Map(Object.entries(input.snippets).map(([key, snippet]) => [key, structuredClone(snippet)]))
      : input.files ? undefined : current?.snippets;
    const references = input.references ? structuredClone(input.references) : input.files ? undefined : current?.references;
    const docs = input.docs
      ? new Map(Object.entries(input.docs).map(([key, doc]) => [key, structuredClone(doc)]))
      : input.files ? undefined : current?.docs;
    this.reviewViewHovers.set(viewId, {
      status: input.status,
      summary: structuredClone({ ...input.summary, status: input.status }),
      files,
      ...(snippets ? { snippets } : {}),
      ...(references ? { references } : {}),
      ...(docs ? { docs } : {}),
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  async deleteReviewViewHover(viewId: string, expectedViewTaskId?: string | null): Promise<void> {
    if (expectedViewTaskId !== undefined && (this.reviewViews.get(viewId)?.viewTaskId ?? null) !== expectedViewTaskId) return;
    this.reviewViewHovers.delete(viewId);
  }

  async listPendingReviewViewHovers(): Promise<string[]> {
    return Array.from(this.reviewViewHovers.entries()).filter(([, hover]) => hover.status === "pending").map(([viewId]) => viewId);
  }

  async deleteHistoricalReviewViewHovers(limit: number): Promise<number> {
    let deleted = 0;
    for (const viewId of Array.from(this.reviewViewHovers.keys())) {
      if (deleted >= limit) break;
      const view = this.reviewViews.get(viewId);
      if (view && HISTORICAL_REVIEW_VIEW_STATUSES.includes(view.status)) {
        this.reviewViewHovers.delete(viewId);
        deleted += 1;
      }
    }
    return deleted;
  }

  async getReviewViewHoverSummary(viewId: string): Promise<ReviewViewHoverSummary | undefined> {
    const hover = this.reviewViewHovers.get(viewId);
    return hover ? { ...structuredClone(hover.summary), status: hover.status, updatedAt: hover.updatedAt } : undefined;
  }

  async getReviewViewHoverFile(viewId: string, fileId: string): Promise<ReviewViewHoverFile | undefined> {
    const file = this.reviewViewHovers.get(viewId)?.files.get(fileId);
    return file ? structuredClone(file) : undefined;
  }

  async getReviewViewDiff(viewId: string, key: string): Promise<ReviewViewDiffRecord | undefined> {
    const record = this.reviewViewDiffs.get(`${viewId}\0${key}`);
    return record ? structuredClone(record) : undefined;
  }

  async claimReviewViewDiff(input: Pick<SaveReviewViewDiffInput, "viewId" | "key" | "fromSha" | "toSha">): Promise<{ record: ReviewViewDiffRecord; created: boolean } | undefined> {
    if (!this.reviewViews.has(input.viewId)) return undefined;
    const existing = this.reviewViewDiffs.get(`${input.viewId}\0${input.key}`);
    if (existing) return { record: structuredClone(existing), created: false };
    const record = await this.saveReviewViewDiff({ ...input, status: "PENDING" });
    return record ? { record, created: true } : undefined;
  }

  async saveReviewViewDiff(input: SaveReviewViewDiffInput): Promise<ReviewViewDiffRecord | undefined> {
    if (!this.reviewViews.has(input.viewId)) return undefined;
    const id = `${input.viewId}\0${input.key}`;
    const now = new Date().toISOString();
    const record: ReviewViewDiffRecord = {
      viewId: input.viewId,
      key: input.key,
      fromSha: input.fromSha,
      toSha: input.toSha,
      status: input.status,
      error: input.error ?? null,
      diff: input.diff ? structuredClone(input.diff) : null,
      map: input.map ? structuredClone(input.map) : null,
      createdAt: this.reviewViewDiffs.get(id)?.createdAt ?? now,
      updatedAt: now,
    };
    this.reviewViewDiffs.set(id, record);
    return structuredClone(record);
  }

  async deleteReviewViewDiff(viewId: string, key: string): Promise<void> {
    this.reviewViewDiffs.delete(`${viewId}\0${key}`);
  }

  async getReviewViewHoverSnippet(viewId: string, key: string): Promise<ReviewViewHoverSnippet | undefined> {
    const snippet = this.reviewViewHovers.get(viewId)?.snippets?.get(key);
    return snippet ? structuredClone(snippet) : undefined;
  }

  async getReviewViewHoverReferences(viewId: string, key: string): Promise<ReviewViewHoverReferenceLookup | undefined> {
    const table = this.reviewViewHovers.get(viewId)?.references;
    return table ? referenceLookup(table, key) : undefined;
  }

  async getReviewViewHoverComponentDoc(viewId: string, key: string): Promise<ReviewViewComponentDoc | undefined> {
    const doc = this.reviewViewHovers.get(viewId)?.docs?.get(key);
    return doc ? structuredClone(doc) : undefined;
  }

  async listReviewViewHoverComponentDocKeys(viewId: string): Promise<string[]> {
    return [...(this.reviewViewHovers.get(viewId)?.docs?.keys() ?? [])];
  }

  async createReviewViewComparison(
    input: CreateReviewViewComparisonInput,
  ): Promise<{ comparison: ReviewViewComparisonRecord; created: boolean }> {
    const existing = await this.findReviewViewComparison(input.fromViewId, input.toViewId, input.kind);
    if (existing) {
      return { comparison: existing, created: false };
    }
    if (!this.reviewViews.has(input.fromViewId) || !this.reviewViews.has(input.toViewId)) {
      throw new Error("Review view comparison references a view that does not exist");
    }
    const now = new Date().toISOString();
    const record: ReviewViewComparisonRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      mergeRequestIid: input.mergeRequestIid,
      fromViewId: input.fromViewId,
      toViewId: input.toViewId,
      kind: input.kind,
      status: input.status,
      ...(input.statusReason !== undefined ? { statusReason: input.statusReason } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.triggeredByUserId !== undefined ? { triggeredByUserId: input.triggeredByUserId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.reviewViewComparisons.set(record.id, record);
    return { comparison: structuredClone(record), created: true };
  }

  async getReviewViewComparison(id: string): Promise<ReviewViewComparisonRecord | undefined> {
    const comparison = this.reviewViewComparisons.get(id);
    return comparison ? structuredClone(comparison) : undefined;
  }

  async findReviewViewComparison(
    fromViewId: string,
    toViewId: string,
    kind: ReviewViewComparisonKind,
  ): Promise<ReviewViewComparisonRecord | undefined> {
    const found = Array.from(this.reviewViewComparisons.values()).find((comparison) =>
      comparison.fromViewId === fromViewId && comparison.toViewId === toViewId && comparison.kind === kind
    );
    return found ? structuredClone(found) : undefined;
  }

  async listReviewViewComparisons(filter: ListReviewViewComparisonsFilter): Promise<ReviewViewComparisonRecord[]> {
    const rows = Array.from(this.reviewViewComparisons.values())
      .filter((comparison) =>
        (filter.projectId === undefined || comparison.projectId === filter.projectId) &&
        (filter.mergeRequestIid === undefined || comparison.mergeRequestIid === filter.mergeRequestIid) &&
        (filter.fromViewId === undefined || comparison.fromViewId === filter.fromViewId) &&
        (filter.toViewId === undefined || comparison.toViewId === filter.toViewId) &&
        (filter.kind === undefined || comparison.kind === filter.kind) &&
        (filter.statuses === undefined || filter.statuses.includes(comparison.status)) &&
        (!filter.withTokens || comparison.tokens !== undefined)
      )
      .sort(compareComparisonsNewestFirst);
    return (filter.limit !== undefined ? rows.slice(0, filter.limit) : rows).map((row) => structuredClone(row));
  }

  async updateReviewViewComparison(
    id: string,
    patch: ReviewViewComparisonPatch,
    guard: ReviewViewComparisonGuard = {},
  ): Promise<ReviewViewComparisonRecord | undefined> {
    const current = this.reviewViewComparisons.get(id);
    if (!current || !reviewViewComparisonGuardHolds(current, guard)) {
      return undefined;
    }
    if (guard.liveRunOwner) {
      const task = current.taskId ? this.tasks.get(current.taskId) : undefined;
      if (!task || task.status !== "RUNNING" || task.runOwner !== guard.liveRunOwner
        || !task.runClaimUntil || Date.parse(task.runClaimUntil) <= Date.now()) return undefined;
    }
    const next = applyComparisonPatch(current, patch, new Date().toISOString());
    this.reviewViewComparisons.set(id, next);
    return structuredClone(next);
  }

  async createProxyTaskToken(input: CreateProxyTaskTokenInput): Promise<ProxyTaskTokenRecord> {
    if (this.tasks.get(input.taskId)?.privateReviewQuestion) {
      throw new Error("Business tokens are unavailable for private review questions");
    }
    const record: ProxyTaskTokenRecord = {
      tokenHash: input.tokenHash,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId, gitlabUserId: input.gitlabUserId } : {}),
      taskId: input.taskId,
      credentialId: input.credentialId,
      ...(input.containerId !== undefined ? { containerId: input.containerId } : {}),
      expiresAt: input.expiresAt,
      createdAt: new Date().toISOString(),
    };
    this.proxyTaskTokens.set(record.tokenHash, record);
    return record;
  }

  async getProxyTaskToken(tokenHash: string): Promise<ProxyTaskTokenRecord | undefined> {
    return this.proxyTaskTokens.get(tokenHash);
  }

  async revokeProxyTaskTokens(
    filter: ProxyTaskTokenFilter,
    revokedAt: string = new Date().toISOString(),
  ): Promise<number> {
    let revoked = 0;
    for (const [tokenHash, token] of this.proxyTaskTokens.entries()) {
      const matches = "taskId" in filter
        ? token.taskId === filter.taskId && token.sessionId === filter.sessionId
        : "credentialId" in filter ? token.credentialId === filter.credentialId : token.tokenHash === filter.tokenHash;
      if (!matches || token.revokedAt !== undefined) {
        continue;
      }
      this.proxyTaskTokens.set(tokenHash, { ...token, revokedAt });
      revoked += 1;
    }
    return revoked;
  }

  private async reservePendingLatestHead(
    input: CreateTaskInput,
    lifecycle: MergeRequestLifecycle | undefined,
    activeTask: Task,
  ): Promise<Task> {
    const headSha = requireHeadShaForLatestHead(input);
    const activeHeadSha = activeTask.headSha ?? (
      lifecycle?.activeTaskId === activeTask.id ? lifecycle.activeHeadSha : undefined
    );
    const pendingInput = inputForPendingLatestHead(input, activeHeadSha);
    const currentPendingTask = lifecycle?.pendingTaskId ? this.tasks.get(lifecycle.pendingTaskId) : undefined;
    let pendingTask: Task;
    if (currentPendingTask && isActiveTask(currentPendingTask) && currentPendingTask.headSha === headSha) {
      pendingTask = currentPendingTask;
    } else {
      if (currentPendingTask && isActiveTask(currentPendingTask)) {
        await this.updateTask(currentPendingTask.id, {
          status: "SUPERSEDED",
          completedAt: new Date().toISOString(),
          errorMessage: "Superseded by newer merge request head",
        });
      }
      pendingTask = this.tryCreateTaskUnlocked(pendingInput).task;
    }

    await this.upsertMergeRequestLifecycleUnlocked({
      projectId: pendingInput.project.id,
      mergeRequestIid: requireMergeRequestForLatestHead(pendingInput).iid,
      generation: pendingInput.generation ?? lifecycle?.generation ?? activeTask.generation ?? 1,
      generationStartedAt: lifecycle?.generationStartedAt ?? pendingInput.lifecycleEventTime ?? new Date().toISOString(),
      containerId: pendingInput.containerId ?? lifecycle?.containerId ?? activeTask.containerId ?? "",
      workspacePath: pendingInput.workspacePath ?? lifecycle?.workspacePath ?? activeTask.workspacePath ?? "",
      headSha,
      lastReviewedSha: lifecycle?.lastReviewedSha,
      activeTaskId: activeTask.id,
      activeHeadSha,
      pendingTaskId: pendingTask.id,
      pendingHeadSha: pendingTask.headSha ?? headSha,
      status: "OPEN",
      closedAt: lifecycle?.closedAt,
    });
    return pendingTask;
  }

  private async adoptActiveMergeRequestReviewTask(
    input: CreateTaskInput,
    lifecycle: MergeRequestLifecycle | undefined,
    activeTask: Task,
    activeHeadSha: string,
  ): Promise<void> {
    const mergeRequest = requireMergeRequestForLatestHead(input);
    await this.upsertMergeRequestLifecycleUnlocked({
      projectId: input.project.id,
      mergeRequestIid: mergeRequest.iid,
      generation: input.generation ?? lifecycle?.generation ?? activeTask.generation ?? 1,
      generationStartedAt: lifecycle?.generationStartedAt ?? input.lifecycleEventTime ?? new Date().toISOString(),
      containerId: input.containerId ?? lifecycle?.containerId ?? activeTask.containerId ?? "",
      workspacePath: input.workspacePath ?? lifecycle?.workspacePath ?? activeTask.workspacePath ?? "",
      headSha: activeHeadSha,
      lastReviewedSha: lifecycle?.lastReviewedSha,
      activeTaskId: activeTask.id,
      activeHeadSha,
      ...(lifecycle?.pendingTaskId ? { pendingTaskId: lifecycle.pendingTaskId } : {}),
      ...(lifecycle?.pendingHeadSha ? { pendingHeadSha: lifecycle.pendingHeadSha } : {}),
      status: "OPEN",
      closedAt: lifecycle?.closedAt,
    });
  }
  private hasCompletedReviewForHead(
    projectId: number,
    mergeRequestIid: number,
    headSha: string,
    generation: number,
  ): boolean {
    return Array.from(this.tasks.values()).some((task) =>
      task.project.id === projectId &&
      task.mergeRequest?.iid === mergeRequestIid &&
      task.headSha === headSha &&
      (task.generation ?? 1) === generation &&
      task.status === "COMPLETED" && !isPublicMergeRequestAsk(task),
    );
  }

  private findActiveMergeRequestReviewTask(
    projectId: number,
    mergeRequestIid: number,
    excludedTaskId: string | undefined,
    generation: number,
  ): Task | undefined {
    return Array.from(this.tasks.values())
      .filter((task) =>
        task.id !== excludedTaskId &&
        task.project.id === projectId &&
        task.mergeRequest?.iid === mergeRequestIid &&
        (task.generation ?? 1) === generation &&
        Boolean(task.headSha) &&
        isAutomaticMergeRequestReviewTrigger(task.trigger) &&
        isActiveTask(task),
      )
      .sort(compareLegacyActiveTasks)[0];
  }

  private findRunningHeadlessMergeRequestReviewTask(
    projectId: number,
    mergeRequestIid: number,
    generation: number,
  ): Task | undefined {
    return Array.from(this.tasks.values())
      .filter((task) =>
        task.project.id === projectId &&
        task.mergeRequest?.iid === mergeRequestIid &&
        (task.generation ?? 1) === generation &&
        task.status === "RUNNING" &&
        !task.headSha &&
        isAutomaticMergeRequestReviewTrigger(task.trigger),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  }

  private async supersedePendingHeadlessMergeRequestReviewTasks(
    projectId: number,
    mergeRequestIid: number,
    generation: number,
  ): Promise<void> {
    const completedAt = new Date().toISOString();
    const tasks = Array.from(this.tasks.values()).filter((task) =>
      task.project.id === projectId &&
      task.mergeRequest?.iid === mergeRequestIid &&
      (task.generation ?? 1) === generation &&
      task.status === "PENDING" &&
      !task.headSha &&
      isAutomaticMergeRequestReviewTrigger(task.trigger),
    );
    await Promise.all(tasks.map((task) =>
      this.updateTask(task.id, {
        status: "SUPERSEDED",
        completedAt,
        errorMessage: "Superseded by known merge request head",
      })
    ));
  }

  private async supersedePendingMergeRequestReviewTasks(
    projectId: number,
    mergeRequestIid: number,
    generation: number,
    excludedTaskIds: Set<string>,
  ): Promise<void> {
    const completedAt = new Date().toISOString();
    const tasks = Array.from(this.tasks.values()).filter((task) =>
      !excludedTaskIds.has(task.id) &&
      task.project.id === projectId &&
      task.mergeRequest?.iid === mergeRequestIid &&
      (task.generation ?? 1) === generation &&
      task.status === "PENDING" &&
      isAutomaticMergeRequestReviewTrigger(task.trigger),
    );
    await Promise.all(tasks.map((task) =>
      this.updateTask(task.id, {
        status: "SUPERSEDED",
        completedAt,
        errorMessage: "Superseded by running merge request review",
      })
    ));
  }

  private async supersedeTask(task: Task, input: FinalizeMergeRequestReviewTaskInput): Promise<Task> {
    return this.updateTask(task.id, {
      status: "SUPERSEDED",
      completedAt: input.completedAt,
      errorMessage: input.errorMessage,
    });
  }

  private async cancelFinalizingTask(task: Task, completedAt: string): Promise<Task> {
    if (task.status !== "PENDING" && task.status !== "RUNNING") {
      return task;
    }
    return this.updateTask(task.id, {
      status: "CANCELLED",
      completedAt,
      errorMessage: "Merge request lifecycle is closed",
    });
  }

  private async withMergeRequestLock<T>(
    projectId: number,
    mergeRequestIid: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = makeMergeRequestLifecycleKey(projectId, mergeRequestIid);
    const previous = this.mergeRequestLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.catch(() => undefined).then(() => current);
    this.mergeRequestLocks.set(key, chained);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.mergeRequestLocks.get(key) === chained) {
        this.mergeRequestLocks.delete(key);
      }
    }
  }

  private seedTokenUsageStateFromPrevious(task: Task): void {
    if (this.tokenUsageStates.has(task.id)) {
      return;
    }
    const previousTaskId = runnerContextReuseFromPayload(task.payload)?.previous?.taskId;
    if (!previousTaskId) {
      return;
    }
    const previousState = this.tokenUsageStates.get(previousTaskId);
    if (!previousState) {
      return;
    }
    // Snapshot the predecessor's per-source cumulative baseline into this task's
    // own state now, so later retention of the predecessor cannot strand the
    // delta baseline and cause the continuation to recount from zero.
    // modelBySource rides along so continuation frames without a model keep
    // their attribution.
    this.tokenUsageStates.set(
      task.id,
      createAgentTokenUsageParserState(previousState.previousBySource, previousState.modelBySource),
    );
  }

  private ingestTokenUsageLog(task: Task, log: AgentLog, usage?: TokenUsageCredential | "backfill"): void {
    if (task.privateReviewQuestion) return;
    const existing = this.tokenUsageStates.get(task.id);
    if (!existing) {
      this.seedTokenUsageStateFromPrevious(task);
    }
    const state = this.tokenUsageStates.get(task.id) ?? createAgentTokenUsageParserState();
    const result = ingestAgentTokenUsageLog(log, state);
    this.tokenUsageStates.set(task.id, result.state);
    for (const increment of result.increments) {
      // NOTE: when a partial stdout JSON frame spans two logs, the parser flushes
      // it while processing the *next* log, so logId here is that next log rather
      // than the stdout log carrying the usage payload. This keeps (logId,
      // frameIndex) unique and dedup-correct; it only affects logId as an audit
      // pointer, not token counts.
      const id = `${log.id}:${increment.frameIndex}`;
      if (this.tokenUsageEvents.has(id)) {
        continue;
      }
      this.tokenUsageEvents.set(id, {
        id,
        logId: log.id,
        frameIndex: increment.frameIndex,
        taskId: task.id,
        projectId: task.project.id,
        projectPath: task.project.pathWithNamespace,
        source: increment.source,
        model: increment.model,
        agent: task.agent,
        triggerActorUsername: task.triggerActor?.username,
        ...taskUsageAttribution(task.payload, task.approvalActor ?? task.triggerActor, increment.phase, usage),
        ...(increment.phase ? { phase: increment.phase } : {}),
        timestamp: increment.timestamp,
        inputTokens: increment.inputTokens,
        outputTokens: increment.outputTokens,
        cachedInputTokens: increment.cachedInputTokens,
        totalTokens: increment.totalTokens,
      });
    }
  }

  private requireTask(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) {
      throw new Error(`Task not found: ${id}`);
    }
    return task;
  }

  private requireIssuePlanArtifact(id: string): IssuePlanArtifact {
    const artifact = this.issuePlanArtifacts.get(id);
    if (!artifact) {
      throw new Error(`Issue plan artifact ${id} not found`);
    }
    return artifact;
  }

  private requireMergeRequestPlanArtifact(id: string): MergeRequestPlanArtifact {
    const artifact = this.mergeRequestPlanArtifacts.get(id);
    if (!artifact) {
      throw new Error(`Merge request plan artifact ${id} not found`);
    }
    return artifact;
  }
}

/**
 * Shared row shape for a task created directly in a terminal state, so the
 * in-memory and Prisma stores cannot drift on which fields a record task
 * carries.
 */
function terminalTaskBase(input: CreateTaskInput, dedupeKey: string, now: string): Task {
  return {
    id: randomUUID(),
    trigger: input.trigger,
    status: "PENDING",
    project: input.project,
    mergeRequest: input.mergeRequest,
    issue: input.issue,
    agent: input.agent,
    command: input.command,
    dedupeKey,
    payload: input.payload,
    triggerActor: input.triggerActor,
    approvalActor: input.approvalActor,
    headSha: input.headSha,
    generation: input.generation,
    statusNoteId: input.statusNoteId,
    statusNoteState: input.statusNoteId ? "CREATED" : undefined,
    reportAttempts: 0,
    createdAt: now,
  };
}

/** Rows retention may delete once `closedAt` ages out: CLOSED, and SKIPPED rows of a closed lifecycle. */
export function isRetainableReviewViewStatus(status: ReviewViewStatus): boolean {
  return status === "CLOSED" || status === "SKIPPED";
}

/**
 * §18.3.1: an aged-out view leaves a tombstone instead of disappearing while
 * its MR's lifecycle still exists, so the version list can still show it as
 * 「已过期」 after a reopen, and (§20.8) the 30-day usage figures can still read
 * whether it was opened — the view's own TTL (15 days) is shorter than their
 * window. The tombstone goes when the lifecycle does (30 days after close).
 */
export function keepsReviewViewTombstone(
  view: Pick<ReviewViewRecord, "generation">,
  lifecycle: Pick<MergeRequestLifecycle, "generation"> | undefined,
): boolean {
  return lifecycle !== undefined && lifecycle.generation >= view.generation;
}

/** What a tombstone keeps: identity, head, times and stats; no content (§18.3.1). */
export function reviewViewTombstone(view: ReviewViewRecord, now: string): ReviewViewRecord {
  const { diff: _diff, view: _view, validation: _validation, findingDiscussions: _discussions, progress: _progress, ...kept } = view;
  return { ...kept, status: "EXPIRED", updatedAt: now };
}

export function reviewViewGuardHolds(view: ReviewViewRecord, guard: ReviewViewUpdateGuard): boolean {
  if (guard.statuses && !guard.statuses.includes(view.status)) {
    return false;
  }
  if (guard.viewTaskId !== undefined && (view.viewTaskId ?? null) !== guard.viewTaskId) {
    return false;
  }
  if (guard.reviewTaskId !== undefined && view.reviewTaskId !== guard.reviewTaskId) {
    return false;
  }
  return true;
}

export function reviewViewComparisonGuardHolds(comparison: ReviewViewComparisonRecord, guard: ReviewViewComparisonGuard): boolean {
  if (guard.statuses && !guard.statuses.includes(comparison.status)) {
    return false;
  }
  return guard.taskId === undefined || (comparison.taskId ?? null) === guard.taskId;
}

/** Newest first, as `compareReviewViewsNewestFirst`. */
export function compareComparisonsNewestFirst(left: ReviewViewComparisonRecord, right: ReviewViewComparisonRecord): number {
  const byTime = right.createdAt.localeCompare(left.createdAt);
  return byTime !== 0 ? byTime : right.id.localeCompare(left.id);
}

function applyComparisonPatch(
  comparison: ReviewViewComparisonRecord,
  patch: ReviewViewComparisonPatch,
  now: string,
): ReviewViewComparisonRecord {
  return applyReviewViewPatch(comparison as unknown as ReviewViewRecord, patch as ReviewViewPatch, now) as unknown as ReviewViewComparisonRecord;
}

/** Newest first; `id` breaks a same-millisecond tie so both stores agree. */
export function compareReviewViewsNewestFirst(left: ReviewViewRecord, right: ReviewViewRecord): number {
  const byTime = right.createdAt.localeCompare(left.createdAt);
  return byTime !== 0 ? byTime : right.id.localeCompare(left.id);
}

function applyReviewViewPatch(view: ReviewViewRecord, patch: ReviewViewPatch, now: string): ReviewViewRecord {
  const next: Record<string, unknown> = { ...view, updatedAt: now };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      delete next[key];
    } else {
      next[key] = structuredClone(value);
    }
  }
  return next as unknown as ReviewViewRecord;
}

export function makeTaskDedupeKey(input: CreateTaskInput): string {
  if (input.trigger === "SESSION_ASK" && input.command?.kind === "ask" && input.mergeRequest && input.verifiedDockerAskNoteId) {
    return dockerAskNoteDedupeKey(input.project.id, input.mergeRequest.iid, input.verifiedDockerAskNoteId);
  }
  // project-profile-design §2.2.2: one harvest per project and day (the suffix
  // carries the date), whichever agent or model the project's override names.
  if (input.trigger === "PROFILE_HARVEST" && input.dedupeSuffix) {
    return `${input.project.id}:profile-harvest:${input.dedupeSuffix}`;
  }
  // §2.5.8: one draft per merged MR (plus manual regenerations), whichever agent the project uses.
  if (input.trigger === "PROFILE_CHANGE_NOTICE" && input.dedupeSuffix) {
    return `${input.project.id}:profile-change-notice:${input.dedupeSuffix}`;
  }
  // §2.5.2: one scan per project and kind+sha / day, whichever agent the task carries (it runs none).
  if (input.trigger === "PROFILE_DEPENDENCY_SCAN" && input.dedupeSuffix) {
    // The daily sweep spans the deployment: its key has no project, whichever project files it.
    return input.dedupeSuffix.startsWith("sweep:")
      ? `profile-dependency-scan:${input.dedupeSuffix}`
      : `${input.project.id}:profile-dependency-scan:${input.dedupeSuffix}`;
  }
  const commandKind = input.command?.kind ?? "auto";
  const target = input.mergeRequest
    ? `mr:${input.mergeRequest.iid}`
    : input.issue
      ? `issue:${input.issue.iid}`
      : "unknown";
  return [
    input.project.id,
    target,
    input.trigger,
    commandKind,
    input.agent,
    dedupeHeadKey(input),
    ...(input.generation && input.generation > 1 ? [`g${input.generation}`] : []),
    ...(input.dedupeSuffix ? [input.dedupeSuffix] : []),
  ].join(":");
}

export function dockerAskNoteDedupeKey(projectId: number, mergeRequestIid: number, noteId: number): string {
  return `${projectId}:mr:${mergeRequestIid}:docker-ask-note:${noteId}`;
}

export function verifiedGitLabReviewNoteId(
  input: Pick<CreateTaskInput, "trigger" | "command" | "mergeRequest" | "rerunReason" | "payload">,
): number | undefined {
  if (input.trigger === "SLASH_REVIEW" && input.command?.kind === "review" && input.mergeRequest &&
      input.rerunReason === GITLAB_REVIEW_NOTE_RERUN_REASON) return gitLabWebhookNoteId(input.payload);
}

// These webhook producers retain the note at one of two paths. Never treat a
// manual rerun (which can copy the entire original payload) as another delivery.
const GITLAB_COMMAND_REASONS: Partial<Record<TriggerType, string[]>> = {
  ISSUE_PLAN_REVISED: ["plan_revision"],
  ISSUE_PLAN_APPROVED_IMPLEMENTATION: ["plan_approved", "plan_approved_retry"],
  MR_FIX_PLAN: ["mr_fix_plan"],
  MR_FIX_PLAN_REVISED: ["mr_plan_revision"],
  MR_FIX_PLAN_APPROVED_IMPLEMENTATION: ["mr_plan_approved", "mr_plan_approved_retry"],
  SLASH_FIX: ["mr_fix_no_plan"],
  SLASH_BATCH: ["mr_fix_no_plan"],
  CI_REBASE: ["ci_rebase"],
  CI_COMMITS: ["ci_commits"],
};

export function gitLabCommandNote(input: Pick<CreateTaskInput, "trigger" | "payload" | "rerunReason">) {
  const reasons = GITLAB_COMMAND_REASONS[input.trigger];
  if (!input.rerunReason || !reasons?.includes(input.rerunReason)) return;
  const root = input.trigger === "ISSUE_PLAN_REVISED";
  const id = gitLabWebhookNoteId(root ? input.payload : (input.payload as { webhook?: unknown } | undefined)?.webhook);
  if (id !== undefined) return { id, reasons, path: root ? ["object_attributes"] : ["webhook", "object_attributes"] };
}

export function gitLabReviewNoteSource(payload: unknown): { userId: number; username: string; body: string } | undefined {
  const webhook = payload as GitLabWebhookPayload | undefined;
  const userId = webhook?.user?.id;
  const username = webhook?.user?.username;
  const body = webhook?.object_attributes?.note;
  if (typeof userId === "number" && typeof username === "string" && typeof body === "string") return { userId, username, body };
}

/** Coalesced notes inherit the active task's lifetime, including after log compaction. */
export const GITLAB_JOINED_REVIEW_NOTE_LOG_PREFIX = "Joined GitLab review note #";

export function gitLabJoinedReviewNoteMessage(noteId: number): string {
  return `${GITLAB_JOINED_REVIEW_NOTE_LOG_PREFIX}${noteId}`;
}

// A verified note can arrive before Docker resolves its checkout. Keep the legacy no-head
// key, but do not join different known revisions. Replays of the same note were handled first.
type ReviewRevision = { headSha?: string | null; rerunReason?: string | null; payload: unknown };
function reviewRevision(task: ReviewRevision) {
  if (task.headSha) return task.headSha;
  if (task.rerunReason !== GITLAB_REVIEW_NOTE_RERUN_REASON) return;
  const commit = (task.payload as GitLabWebhookPayload | undefined)?.merge_request?.last_commit;
  const head = commit?.id ?? commit?.sha;
  return typeof head === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ? head : undefined;
}

export function canJoinReviewNote(input: CreateTaskInput, existing: ReviewRevision): boolean {
  const requested = reviewRevision(input), active = reviewRevision(existing);
  return !requested || !active || requested === active;
}

function dedupeHeadKey(input: CreateTaskInput): string {
  if (verifiedGitLabReviewNoteId(input) !== undefined) return "no-head";
  if (input.trigger === "MR_REVIEW_FOLLOWUP" && input.dedupeSuffix) {
    return "followup-any-head";
  }
  return input.headSha ?? "no-head";
}

export function makeMergeRequestLifecycleKey(projectId: number, mergeRequestIid: number): string {
  return `${projectId}:${mergeRequestIid}`;
}

function requireMergeRequestForLatestHead(input: CreateTaskInput): MergeRequestRef {
  if (!input.mergeRequest) {
    throw new Error("Latest-head reservation requires a merge request");
  }
  return input.mergeRequest;
}

function requireHeadShaForLatestHead(input: CreateTaskInput): string {
  if (!input.headSha) {
    throw new Error("Latest-head reservation requires headSha");
  }
  return input.headSha;
}

function isActiveTask(task: Task): boolean {
  return task.status === "PENDING" || task.status === "RUNNING";
}

function isIssuePlanTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED";
}

function isMergeRequestPlanTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "MR_FIX_PLAN" || task.trigger === "MR_FIX_PLAN_REVISED";
}

export function isNoPlanTask(task: Pick<Task, "trigger" | "command">): boolean {
  return triggerTraits(task.trigger).noPlanCapable &&
    (task.command?.kind === "fix" || task.command?.kind === "batch") &&
    task.command.noPlan === true;
}

export const EFFECTIVE_DIRECT_IMPLEMENTATION_STATUSES: readonly Task["status"][] = [
  "PENDING", "RUNNING", "COMPLETED", "COMPLETED_WITH_POLICY_VIOLATION",
];

export function isEffectiveNoPlanTask(task: Pick<Task, "status">): boolean {
  return EFFECTIVE_DIRECT_IMPLEMENTATION_STATUSES.includes(task.status);
}

/** A delivery can only reserve its original, public AX question for this pinned note. */
export function isAxPublicMrQuestionNoteInput(input: CreateTaskInput): boolean {
  if (!isPublicMergeRequestAsk(input)) return false;
  const question = publicMrQuestionFromTask(input);
  return question !== undefined && input.dedupeSuffix === publicMrQuestionDedupeSuffix(question.noteId);
}

export function isNoPlanTaskInput(input: CreateTaskInput): boolean {
  return isNoPlanTask(input);
}

export function isExclusiveMergeRequestWriteInput(input: CreateTaskInput): boolean {
  return input.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || isNoPlanTaskInput(input);
}

export function isMergeRequestPlanOrWritingTask(task: Pick<Task, "trigger" | "command">): boolean {
  return isMergeRequestPlanTask(task) ||
    isMergeRequestWritingTask(task);
}

export function isMergeRequestWritingTask(task: Pick<Task, "trigger" | "command">): boolean {
  // Server publication still owns the MR write slot and advances the lifecycle.
  return task.trigger === "CI_COMMITS" || task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || triggerTraits(task.trigger).pushesFromContainer;
}

function isIssueContextReuseTask(task: Pick<Task, "trigger">): boolean {
  return isIssuePlanTask(task) ||
    task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" ||
    task.trigger === "ISSUE_PLANNED_IMPLEMENTATION";
}

function isMergeRequestContextReuseTask(task: Pick<Task, "trigger">): boolean {
  return isMergeRequestPlanTask(task) ||
    task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ||
    task.trigger === "MR_AUTO_FIX" ||
    task.trigger === "MR_REVIEW_FOLLOWUP" ||
    task.trigger === "CI_REBASE" ||
    task.trigger === "CI_COMMITS" ||
    task.trigger === "SLASH_FIX" ||
    task.trigger === "SLASH_BATCH";
}

/**
 * Tasks that run in the MR's runner container and workspace, the ones `/session open` resumes: the review triggers
 * and the fix / plan triggers that reuse MR context. Derived from those two definitions, not listed again.
 */
export const MERGE_REQUEST_SESSION_SOURCE_TRIGGERS: readonly TriggerType[] = (Object.keys(TRIGGER_TRAITS) as TriggerType[])
  .filter((trigger) => REVIEW_TRIGGERS.has(trigger) || isMergeRequestContextReuseTask({ trigger }));

/** An expired retirement lease may still have an unconfirmed remote delete. */
export function assertTaskSessionCreationAllowed(task: Task | undefined, context: CreateSessionContext = {}): void {
  if (task?.runOwner?.startsWith("ax-retirement-")) throw new SessionActionError("task_retiring", 409, "AX 沙箱正在回收，不能创建或重新打开会话");
  const source = context.substrateSource ?? context.dockerSource;
  if (source && !context.owner) throw new SessionActionError("session_owner_required", 403, "An authenticated session owner is required");
  if (!context.owner) return;
  const matches = context.dockerSource
    ? !context.substrateSource && isDockerSessionSource(task) && task.containerId === context.dockerSource.containerId &&
      task.workspacePath === context.workspacePath
    : isSubstrateSessionSource(task) && !context.workspacePath;
  if (!matches || !source || !task || task.headSha !== source.headSha || (task.generation ?? 1) !== source.generation ||
      context.containerId || !Number.isSafeInteger(context.owner.gitlabUserId) ||
      context.owner.gitlabUserId <= 0 || !context.owner.gitlabUsername.trim()) {
    throw new SessionActionError("task_changed", 409, "Session source changed; refresh the task");
  }
}

export function isDockerSessionSource(task: Task | undefined): task is Task & Required<Pick<Task, "mergeRequest" | "headSha" | "workspacePath" | "containerId">> {
  return Boolean(task && task.status === "COMPLETED" && task.startedAt && task.mergeRequest && !task.privateReviewQuestion &&
    MERGE_REQUEST_SESSION_SOURCE_TRIGGERS.includes(task.trigger) && !isPinnedSubstrateReview(task) && savedRunnerRoute(task) !== "ax" &&
    task.workspacePath?.trim() && task.containerId?.trim() && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(task.headSha ?? "") &&
    (!task.runOwner || Date.parse(task.runClaimUntil ?? "") <= Date.now()));
}

export function matchesDockerSessionWorkspace(task: Task, lifecycle: MergeRequestLifecycle | undefined): boolean {
  return lifecycle?.status === "OPEN" && lifecycle.generation === (task.generation ?? 1) &&
    lifecycle.headSha === task.headSha && lifecycle.workspacePath === task.workspacePath && lifecycle.containerId === task.containerId;
}

export function isSubstrateSessionSource(task: Task | undefined): task is Task {
  const source = task?.mergeRequest?.sourceProject;
  const agyReview = task?.agent === "addon-agy" && !task.privateReviewQuestion && !task.workspacePath &&
    (task.trigger === "SLASH_REVIEW" || task.trigger === "MR_ASSIGNED_REVIEW") &&
    (!source || (source.id === task.project.id && source.pathWithNamespace === task.project.pathWithNamespace));
  return Boolean(task && (task.agent === "codex" || agyReview) && task.status === "COMPLETED" && task.mergeRequest && task.startedAt &&
    /^[a-f0-9]{40}$/.test(task.headSha ?? "") && isPinnedSubstrateReview(task) && !task.containerId && !task.runnerExecution &&
    (!task.runOwner || Date.parse(task.runClaimUntil ?? "") <= Date.now()));
}

export function existingOwnedSession<T extends { gitlabUserId?: number; expiresAt: string }>(session: T, gitlabUserId: number): T {
  if (session.gitlabUserId !== gitlabUserId) throw new SessionActionError("session_owned_by_other_user", 403, "Session belongs to another GitLab user");
  if (!(Date.parse(session.expiresAt) > Date.now())) throw new SessionActionError("session_expired", 409, "Session expired; close it before reopening");
  return session;
}

export function assertExpectedOpenSession(session: { id: string; status: string } | null | undefined, context: CreateSessionContext): void {
  if (context.expectedOpenSessionId && (session?.id !== context.expectedOpenSessionId || session.status !== "OPEN")) {
    throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
  }
}

/**
 * A task that still records an AX route (an `ax` runner execution checkpoint or
 * an `ax` runner sandbox in its payload) is the only durable pointer to a remote
 * sandbox. Retention keeps it until AX retirement has deleted that sandbox and
 * stripped both fields. Docker tasks never carry either field.
 */
export function hasAxRuntimeState(task: { payload: unknown; runnerExecution?: unknown }): boolean {
  return (task.runnerExecution as { backend?: unknown } | null | undefined)?.backend === "ax" ||
    (task.payload as { runnerSandbox?: { backend?: unknown } } | null | undefined)?.runnerSandbox?.backend === "ax";
}

function isTerminalTaskStatus(status: Task["status"]): boolean {
  return status !== "PENDING" && status !== "RUNNING";
}

export function hasRecoverableReportState(status: Task["reportStatus"]): boolean {
  return status === "PENDING" || status === "SENDING" || status === "RETRY_SCHEDULED";
}

export function hasTerminalStatusNoteRecoveryState(task: Task): boolean {
  return isTerminalTaskStatus(task.status) &&
    (Boolean(task.statusNoteId) || task.statusNoteState === "CREATING") &&
    task.reportStatus === undefined;
}

function compareRecoverableReportTasks(left: Task, right: Task): number {
  return recoverableReportSortKey(left).localeCompare(recoverableReportSortKey(right)) ||
    left.createdAt.localeCompare(right.createdAt);
}

function recoverableReportSortKey(task: Task): string {
  return task.nextReportAt ?? "0000-01-01T00:00:00.000Z";
}

function isClaimableForProcess(task: Task, now: string): boolean {
  if (task.processAfter && new Date(task.processAfter).getTime() > new Date(now).getTime()) {
    return false;
  }
  return task.status === "PENDING" || isExpiredRunningProcessTask(task, now);
}

function isExpiredRunningProcessTask(task: Task, now: string): boolean {
  if (task.status !== "RUNNING") {
    return false;
  }
  if (!task.runClaimUntil) {
    return true;
  }
  const claimUntil = new Date(task.runClaimUntil).getTime();
  const nowMs = new Date(now).getTime();
  return Number.isFinite(claimUntil) && Number.isFinite(nowMs) && claimUntil <= nowMs;
}

function isSessionCommandTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "SESSION_OPEN" || task.trigger === "SESSION_CLOSE";
}

function compareOpenMergeRequestSessions(left: OpenMergeRequestSession, right: OpenMergeRequestSession): number {
  return right.session.createdAt.localeCompare(left.session.createdAt) ||
    right.task.createdAt.localeCompare(left.task.createdAt) ||
    right.task.id.localeCompare(left.task.id);
}

function compareRecoverableRunningTasks(left: Task, right: Task): number {
  return recoverableProcessClaimSortKey(left).localeCompare(recoverableProcessClaimSortKey(right)) ||
    left.createdAt.localeCompare(right.createdAt);
}

function recoverableProcessClaimSortKey(task: Task): string {
  return task.runClaimUntil ?? "9999-12-31T23:59:59.999Z";
}

function isAutomaticMergeRequestReviewTrigger(trigger: TriggerType): boolean {
  return trigger === "MR_ASSIGNED_REVIEW" || trigger === "MR_UPDATED_REVIEW";
}

function compareLegacyActiveTasks(left: Task, right: Task): number {
  return legacyActiveTaskPriority(left) - legacyActiveTaskPriority(right) ||
    left.createdAt.localeCompare(right.createdAt);
}

function legacyActiveTaskPriority(task: Task): number {
  return task.status === "RUNNING" ? 0 : 1;
}

function inputForPendingLatestHead(input: CreateTaskInput, activeHeadSha: string | undefined): CreateTaskInput {
  const headSha = requireHeadShaForLatestHead(input);
  if (activeHeadSha && activeHeadSha !== headSha && input.trigger === "MR_ASSIGNED_REVIEW") {
    return {
      ...input,
      trigger: "MR_UPDATED_REVIEW",
      rerunReason: "head_sha_changed",
    };
  }
  return input;
}

/**
 * Shared by BOTH store implementations (InMemory here, Prisma via import) so
 * the reopen rule cannot drift between them. See
 * lifecycleReopenEligibleFromPayload in apps/server/src/http/task-enqueue.ts for the
 * delivery evidence behind the `lifecycleReopenEligible` half.
 *
 * Returns the event time to stamp the new generation with, or undefined when
 * the delivery may not reopen — so callers get the narrowing for free.
 */
export function reopenEventTimeForClosedLifecycle(
  closedAt: string | undefined,
  input: CreateTaskInput,
): string | undefined {
  if (!input.lifecycleEventTime || !closedAt) {
    return undefined;
  }
  if (input.lifecycleReopenEligible === false) {
    return undefined;
  }
  const eventTime = new Date(input.lifecycleEventTime).getTime();
  const closed = new Date(closedAt).getTime();
  if (!Number.isFinite(eventTime) || !Number.isFinite(closed) || eventTime <= closed) {
    return undefined;
  }
  return input.lifecycleEventTime;
}

function lifecycleForReservation(
  lifecycle: MergeRequestLifecycle | undefined,
  input: CreateTaskInput,
): MergeRequestLifecycle | undefined {
  if (!lifecycle || lifecycle.status === "OPEN") {
    return lifecycle;
  }
  const generationStartedAt = reopenEventTimeForClosedLifecycle(lifecycle.closedAt, input);
  if (!generationStartedAt) {
    return undefined;
  }
  return {
    ...lifecycle,
    generation: lifecycle.generation + 1,
    generationStartedAt,
    containerId: "",
    workspacePath: "",
    headSha: undefined,
    lastReviewedSha: undefined,
    activeTaskId: undefined,
    activeHeadSha: undefined,
    pendingTaskId: undefined,
    pendingHeadSha: undefined,
    status: "OPEN",
    closedAt: undefined,
  };
}

function isStaleOpenLifecycleReservation(
  lifecycle: MergeRequestLifecycle | undefined,
  input: CreateTaskInput,
): boolean {
  if (!lifecycle || lifecycle.status !== "OPEN") {
    return false;
  }
  if (input.generation !== undefined && input.generation !== lifecycle.generation) {
    return true;
  }
  if (!input.lifecycleEventTime) {
    return false;
  }
  const eventTime = new Date(input.lifecycleEventTime).getTime();
  const generationStartedAt = new Date(lifecycle.generationStartedAt).getTime();
  return Number.isFinite(eventTime) &&
    Number.isFinite(generationStartedAt) &&
    eventTime < generationStartedAt;
}

function summarizeTask(task: Task): Pick<Task, "id" | "headSha" | "status"> {
  return {
    id: task.id,
    headSha: task.headSha,
    status: task.status,
  };
}

/** True when the lifecycle records a head and the task was for a different one. */
export function headMovedPast(lifecycleHeadSha: string | null | undefined, taskHeadSha: string | null | undefined): boolean {
  return Boolean(lifecycleHeadSha && taskHeadSha && lifecycleHeadSha !== taskHeadSha);
}

function lifecycleMatchesTask(lifecycle: MergeRequestLifecycle, task: Task): boolean {
  return lifecycle.activeTaskId === task.id &&
    (!lifecycle.activeHeadSha || lifecycle.activeHeadSha === task.headSha);
}

function finalTaskPatch(task: Task, input: FinalizeMergeRequestReviewTaskInput): UpdateTaskPatch {
  return {
    status: input.status,
    completedAt: input.completedAt,
    errorMessage: input.errorMessage,
    lastReviewedSha: input.status === "COMPLETED" ? task.headSha : task.lastReviewedSha,
    reportStatus: "PENDING",
    reportableGeneration: task.generation ?? 1,
    reportableHeadSha: task.headSha,
    reportDecisionAt: input.completedAt,
  };
}

function isClaimableReportSend(task: Task, expectedNextReportAt: string): boolean {
  if (task.reportStatus === "PENDING") {
    return expectedNextReportAt === "" && !task.nextReportAt;
  }
  if (task.reportStatus === "RETRY_SCHEDULED" || task.reportStatus === "SENDING") {
    return task.nextReportAt === expectedNextReportAt;
  }
  return false;
}

function viewerStateCopy(state: ReviewViewViewerState): ReviewViewViewerState {
  return {
    viewedHunkIds: [...state.viewedHunkIds],
    decidedUnitIds: [...state.decidedUnitIds],
    fold: { ...state.fold },
    seenLines: structuredClone(state.seenLines ?? {}),
    ...(state.carry ? { carry: structuredClone(state.carry) } : {}),
  };
}

// ---- Project profile helpers (shared by the in-memory store and its tests) ----

export const profileScopeKey = (scope: ProfileScope): string => `${scope.scopeKind}:${scope.scopeRef}`;

type StoredEvidence = ProfileRule["evidence"][number] & { sourceKey?: string };

function evidenceKey(item: StoredEvidence): string {
  return `${item.kind}\u0000${item.sourceKey ?? item.id}`;
}

function dedupeEvidence<T extends { kind: string; sourceKey: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.kind}\u0000${item.sourceKey}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function storedEvidence(item: ProfileRuleEvidenceInput): StoredEvidence {
  return {
    id: randomUUID(),
    kind: item.kind,
    ...(item.mergeRequestIid !== undefined ? { mergeRequestIid: item.mergeRequestIid } : {}),
    ...(item.url ? { url: item.url } : {}),
    ...(item.quote ? { quote: item.quote } : {}),
    ...(item.authorUsername ? { authorUsername: item.authorUsername } : {}),
    observedAt: item.observedAt,
    ...(item.backfill ? { backfill: true as const } : {}),
    sourceKey: item.sourceKey,
  };
}

export interface ProjectTaskSummary {
  firstTaskAt?: string;
  reviewTasksRetainedFrom?: string;
  reviewedMergeRequestIids: number[];
}

/** Review triggers whose MRs count as reviewed by the bot (§2.2.12). */
export const PROFILE_REVIEW_TRIGGERS: readonly TriggerType[] = ["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW"];

export function newProfileBackfill(input: ProfileBackfillCreateInput, now: string): ProfileBackfillRecord {
  return {
    projectId: input.projectId,
    status: "running",
    rangeFrom: input.rangeFrom,
    rangeTo: input.rangeTo,
    mergeRequests: structuredClone(input.mergeRequests),
    total: input.mergeRequests.length,
    cursorIndex: 0,
    skippedIids: [],
    tokenBudget: input.tokenBudget,
    tokensUsed: 0,
    outcomesWritten: 0,
    candidatesCreated: 0,
    evidenceAdded: 0,
    batches: 0,
    ...(input.currentTaskId ? { currentTaskId: input.currentTaskId } : {}),
    ...(input.nextBatchAt ? { nextBatchAt: input.nextBatchAt } : {}),
    consecutiveFailures: 0,
    ...(input.startedByUserId !== undefined ? { startedByUserId: input.startedByUserId } : {}),
    ...(input.startedByUsername ? { startedByUsername: input.startedByUsername } : {}),
    startedAt: now,
    updatedAt: now,
  };
}

export function profileBackfillGuardHolds(backfill: Pick<ProfileBackfillRecord, "status" | "currentTaskId" | "tokenBudget" | "total">, guard: ProfileBackfillGuard): boolean {
  if (guard.total !== undefined && backfill.total !== guard.total) return false;
  if (guard.statuses && !guard.statuses.includes(backfill.status)) return false;
  if (guard.tokenBudget !== undefined && backfill.tokenBudget !== guard.tokenBudget) return false;
  if (guard.currentTaskId !== undefined && (backfill.currentTaskId ?? null) !== guard.currentTaskId) return false;
  return true;
}

function applyProfileBackfillPatch(backfill: ProfileBackfillRecord, patch: ProfileBackfillPatch, now: string): ProfileBackfillRecord {
  const record = backfill as unknown as Record<string, unknown>;
  const { add, ...fields } = patch;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (value === null) delete record[key];
    else record[key] = structuredClone(value);
  }
  for (const [key, value] of Object.entries(add ?? {})) {
    if (typeof value === "number") record[key] = (record[key] as number) + value;
  }
  backfill.updatedAt = now;
  return backfill;
}

function applyProfileHarvestStatePatch(state: ProfileHarvestStateRecord, patch: ProfileHarvestStatePatch): ProfileHarvestStateRecord {
  const record = state as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete record[key];
    else record[key] = structuredClone(value);
  }
  return state;
}

/** `listDueProfileHarvests` order: never-scheduled first, then the most overdue, then by project. */
export function compareDueProfileHarvests(a: ProfileHarvestStateRecord, b: ProfileHarvestStateRecord): number {
  if (!a.nextRunAt !== !b.nextRunAt) return a.nextRunAt ? 1 : -1;
  return (a.nextRunAt ?? "").localeCompare(b.nextRunAt ?? "") || a.projectId - b.projectId;
}

/** The in-memory rows keep `sourceKey` for dedupe; the API shape does not carry it. */
function stripEvidenceKeys(rule: ProfileRule): ProfileRule {
  return { ...rule, evidence: rule.evidence.map(({ sourceKey: _sourceKey, ...item }: StoredEvidence) => item) };
}

export function profileGuardHolds(rule: Pick<ProfileRule, "version" | "status">, guard: ProfileRuleGuard): boolean {
  return (guard.version === undefined || rule.version === guard.version)
    && (guard.statuses === undefined || guard.statuses.includes(rule.status));
}

export function profileMergeAllowed(from: Pick<ProfileRule, "status">, into: Pick<ProfileRule, "status">): boolean {
  return from.status === "candidate" && (into.status === "active" || into.status === "candidate" || into.status === "disabled");
}

function applyProfileRuleUpdate(rule: ProfileRule, update: ProfileRuleUpdate, now: string): void {
  if (update.content && profileContentChanged(rule, update.content)) {
    const { why, ...content } = structuredClone(update.content);
    Object.assign(rule, content);
    if (why) rule.why = why;
    else delete rule.why;
    rule.version += 1;
  }
  if (update.status !== undefined) rule.status = update.status;
  if (update.statusNote !== undefined) {
    if (update.statusNote === null) delete rule.statusNote;
    else rule.statusNote = update.statusNote;
  }
  if (update.mergedIntoSeq !== undefined) {
    if (update.mergedIntoSeq === null) delete rule.mergedIntoSeq;
    else rule.mergedIntoSeq = update.mergedIntoSeq;
  }
  if (update.promotionDueAt !== undefined) {
    if (update.promotionDueAt === null) delete rule.promotionDueAt;
    else rule.promotionDueAt = update.promotionDueAt;
  }
  if (update.confirmedBy) {
    rule.confirmedAt = now;
    if (update.confirmedBy.username) rule.confirmedByUsername = update.confirmedBy.username;
    else delete rule.confirmedByUsername;
  }
  rule.updatedAt = now;
}
