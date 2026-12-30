import { isDeepStrictEqual } from "node:util";
import { isCodingAgentAddon } from "@ci-agent/shared";
import { exhausted } from "./credential-quota.ts";
import { completedModelRequestDetail, interruptedUsageEvent } from "./model-request.ts";
import { LIMITED_RUN_PREFIX, projectCapacityDelay, projectStopPatch, runningProjectTasks } from "./project-capacity.ts";
import { isSharedFallbackTarget } from "./credential-system-fallback.ts";
import { visualRules } from "./review-visual-verification.ts";
import { cancelledUpload, reserveBrowserSeal } from "./runtime/substrate/browser-seal.ts";
import { CATALOG_INTERNAL_TRIGGERS, CONNECTED_RECEIPT_PATTERN, DISCONNECTED_RECEIPT_PATTERN, connectedProject } from "./project-catalog.ts";
import { PROMPT_LANGUAGES, type ConnectedProject } from "@ci-agent/shared";
import { randomUUID } from "node:crypto";
import { readDockerLiveQuestionPin } from "./runtime/docker/live-question-task.ts";
import { isPinnedSubstrateReview, isPublicMergeRequestAsk } from "./runner-route.ts";
import { REPORT_FAILURE_STATUSES } from "./worker-support/report-status.ts";
import { bindDockerLiveTurnNote, type DockerLiveTurnNoteInput } from "./runtime/docker/live-question-note.ts";
import { readRetainedReviewTranscript } from "./runtime/docker/retained-review-transcript.ts";
import { hasLiveDockerSessionOwner } from "./runtime/docker/session-owner-lease.ts";
import {
  Prisma,
  type AgentCredential as PrismaAgentCredentialModel,
  type AuditEvent as PrismaAuditEventModel,
  type AgentLog as PrismaAgentLogModel,
  type AgentSession as PrismaAgentSessionModel,
  type ContextClearMarker as PrismaContextClearMarkerModel,
  type CredentialBinding as PrismaCredentialBindingModel,
  type GitLabContextSnapshot as PrismaGitLabContextSnapshotModel,
  type GitLabUserCredential as PrismaGitLabUserCredentialModel,
  type IssuePlanAction as PrismaIssuePlanActionModel,
  type IssuePlanArtifact as PrismaIssuePlanArtifactModel,
  type MergeRequestPlanAction as PrismaMergeRequestPlanActionModel,
  type MergeRequestPlanArtifact as PrismaMergeRequestPlanArtifactModel,
  type MergeRequestLifecycle as PrismaMergeRequestLifecycleModel,
  type PromptBlockSnapshot as PrismaPromptBlockSnapshotModel,
  type ProjectSetting as PrismaProjectSettingModel,
  type ProfileRule as PrismaProfileRuleModel,
  type ProfileRuleEvidence as PrismaProfileRuleEvidenceModel,
  type ProfileSetting as PrismaProfileSettingModel,
  type ProfileHarvestState as PrismaProfileHarvestStateModel,
  type ProfileBackfill as PrismaProfileBackfillModel,
  type FindingOutcome as PrismaFindingOutcomeModel,
  type DependencyScanProject as PrismaDependencyScanProjectModel,
  type ProjectPackage as PrismaProjectPackageModel,
  type ProjectDependency as PrismaProjectDependencyModel,
  type ApiSchemaRoot as PrismaApiSchemaRootModel,
  type DependencySymbolUsage as PrismaDependencySymbolUsageModel,
  type ExportChangeSet as PrismaExportChangeSetModel,
  type ChangeNotice as PrismaChangeNoticeModel,
  type GroupSetting as PrismaGroupSettingModel,
  type SystemSetting as PrismaSystemSettingModel,
  type ProxyTaskToken as PrismaProxyTaskTokenModel,
  type ReviewView as PrismaReviewViewModel,
  type ReviewViewComparison as PrismaReviewViewComparisonModel,
  type WebhookInbox as PrismaWebhookInboxModel,
  type ReviewViewViewerState as PrismaReviewViewViewerStateModel,
  type ReviewViewHoverIndex as PrismaReviewViewHoverIndexModel,
  type ReviewViewHoverFile as PrismaReviewViewHoverFileModel,
  type ReviewViewDiff as PrismaReviewViewDiffModel,
  type RunPreference as PrismaRunPreferenceModel,
  type SkillBinding as PrismaSkillBindingModel,
  type SkillImport as PrismaSkillImportModel,
  type SkillSnapshot as PrismaSkillSnapshotModel,
  type SkillSource as PrismaSkillSourceModel,
  type Task as PrismaTaskModel,
  type TokenUsageEvent as PrismaTokenUsageEventModel,
  type TokenUsageIngestState as PrismaTokenUsageIngestStateModel,
} from "@prisma/client";
import {
  DEFAULT_REVIEW_AUTO_RESOLVE_SYSTEM_MODE,
  createAgentTokenUsageParserState,
  ingestAgentTokenUsageLog,
  type ActorIdentity,
  type AgentTokenUsageParserState,
  type AgentLog,
  type AgentName,
  type AgentSession,
  type DiffSnapshot,
  type GitLabContextSnapshot,
  type NormalizedReviewView,
  type ProjectRef,
  type PromptComposition,
  type FeSkillsProbe,
  type ReportStatus,
  type ReviewParseFailureDetail,
  type ReviewViewFindingDiscussion,
  type ReviewViewHoverFile,
  type ReviewViewHoverReferenceTable,
  type ReviewViewHoverSnippet,
  type ReviewViewComponentDoc,
  type ReviewViewDiffLineMap,
  type ReviewViewHoverSummary,
  type ReviewViewProgress,
  type ReviewViewStats,
  type ReviewViewStatus,
  type ReviewViewGenerationTrigger,
  type ReviewViewFoldOverrides,
  type ReviewViewViewerState,
  type ReviewViewViewerCarry,
  type ReviewViewViewerUpdate,
  type ValidationReport,
  redactDeep,
  type SecretRedactor,
  type SkillSnapshot,
  type SlashCommand,
  type Task,
  type TriggerType,
  GITLAB_REVIEW_NOTE_RERUN_REASON,
  REVIEW_RE_REQUESTED_RERUN_REASON,
  REVIEW_VIEW_CHILD_TRIGGERS,
  REVIEW_VIEW_HOVER_TRIGGER,
  REVIEW_VIEW_TRIGGER,
  summarizeTaskGroup,
  taskFilterClauses,
  taskGroupKeyWithoutId,
  taskGroupKey,
  type TaskFilterClause,
  type TaskGroupCursor,
  type TaskQueueFilter,
  type ReviewViewIgnoreRule,
  type ReviewViewIgnoreRulePreviewTarget,
} from "@ci-agent/shared";
import {
  assertTaskSessionCreationAllowed,
  existingOwnedSession,
  assertExpectedOpenSession,
  SessionActionError,
  headMovedPast,
  PREEMPTED_BY_NEWER_HEAD_MESSAGE,
  preemptsAutomaticReviewOnHeadChange,
  isAxPublicMrQuestionNoteInput,
  isExclusiveMergeRequestWriteInput,
  EFFECTIVE_DIRECT_IMPLEMENTATION_STATUSES,
  isNoPlanTask,
  isNoPlanTaskInput,
  makeMergeRequestLifecycleKey,
  makeTaskDedupeKey,
  newTaskIdentity,
  GITLAB_JOINED_REVIEW_NOTE_LOG_PREFIX,
  gitLabJoinedReviewNoteMessage,
  canJoinReviewNote,
  gitLabReviewNoteSource,
  verifiedGitLabReviewNoteId,
  gitLabCommandNote,
  MERGE_REQUEST_SESSION_SOURCE_TRIGGERS,
  isSubstrateSessionSource,
  newProfileBackfill,
  PROFILE_REVIEW_TRIGGERS,
  processClaimRoute,
  nativeMrClaimWorkspace,
  type ClaimProcessTaskInput,
  type ProjectTaskSummary,
  type ProjectQueueHistoryQuery,
  type CancelMergeRequestReviewTaskInput,
  type CancelMergeRequestReviewTaskResult,
  type CloseMergeRequestLifecycleOptions,
  type ApplyRetentionInput,
  type ApproveIssuePlanArtifactInput,
  type ApproveIssuePlanArtifactResult,
  type CompleteIssuePlanDraftMergeRequestInput,
  type ContextClearMarker,
  type CreateContextClearMarkerInput,
  type CreateIssuePlanArtifactInput,
  type CreateIssuePlanActionInput,
  reopenEventTimeForClosedLifecycle,
  type CreateMergeRequestPlanActionInput,
  type CreateMergeRequestPlanArtifactInput,
  type CreateSessionContext,
  type CreateTaskResult,
  type CreateTaskInput,
  type PendingPlanVersion,
  type PlanRevisionTaskInput,
  matchesApprovedRetry,
  matchesPendingPlanVersion,
  type FinalizeMergeRequestReviewTaskInput,
  type FinalizeMergeRequestReviewTaskResult,
  type GetLatestContextClearMarkerInput,
  type GitLabUserCredential,
  type IssuePlanAction,
  type IssuePlanArtifact,
  type LatestMergeRequestContextTask,
  type ListTaskGroupPageInput,
  type ListTaskPageInput,
  type GetLogPageInput,
  type TaskLogPage,
  normalizeLogPageInput,
  type PromptBlockSnapshot,
  type PromptBlockSnapshotInput,
  type MergeRequestPlanAction,
  type MergeRequestPlanArtifact,
  type MergeRequestLifecycle,
  type MergeRequestLifecycleInput,
  StaleReopenError,
  type OpenMergeRequestSession,
  type PendingPlanArtifact,
  type ReserveMergeRequestReviewTaskResult,
  type RetentionSweepResult,
  type ApproveMergeRequestPlanArtifactInput,
  type ApproveMergeRequestPlanArtifactResult,
  type RetryMergeRequestPlanArtifactImplementationInput,
  type RetryIssuePlanArtifactImplementationInput,
  type TaskStore,
  type TaskGroupPage,
  type TaskPage,
  type TaskProjectStatusCounts,
  type TokenUsageEvent,
  type TokenUsageEventFilter,
  PLAN_QUESTION_TOKEN_PHASE,
  planQuestionUsageEvent,
  type PlanQuestionUsage,
  type CodexUsageReceipt,
  codexReceiptCounters,
  defaultProjectSettings,
  defaultGroupSettings,
  defaultSystemSettings,
  parseReviewViewScopeMode,
  parseReviewViewSystemMode,
  parseReviewViewTiming,
  parseReviewViewTimingScopeMode,
  type ProjectSettingsPatch,
  type ProjectSettingsRecord,
  type GroupSettingsPatch,
  type GroupSettingsRecord,
  type SystemSettingsPatch,
  type SystemSettingsRecord,
  type AppendPendingMergeRequestAutoFixSourceInput,
  type AuditEvent,
  type AuditEventFilter,
  assertAuditEventFilterSupported,
  type CreateAuditEventInput,
  type ExpiredSession,
  type ExpiringSessionTarget,
  type SessionExpirySource,
  sessionExpiryAudit,
  type UpdateIssuePlanArtifactAnnotationInput,
  type UpdateMergeRequestPlanArtifactAnnotationInput,
  type SetTaskPayloadKeyIfStatusInput,
  type CheckpointRunnerExecutionInput,
  assertPreparedRunnerWorkspace,
  assertRunnerExecutionCheckpoint,
  assertRunnerCleanupCheckpoint,
  type UpdateTaskIfReportStateInput,
  type UpdateTaskPatch,
  assertCredentialAgentMethod,
  mergeRunPreference,
  normalizeCredentialTargetRef,
  normalizeCredentialTimestamp,
  normalizeRunPreferenceScopeRef,
  skillSourceConfigChanged,
  skillSourceNameReleased,
  parseRunPreferencePerAgent,
  toCredentialSummary,
  CredentialBindingConflictError,
  CredentialInputError,
  type AgentCredentialRecord,
  type CredentialUpdateGuard,
  type CreateCredentialBindingInput,
  type CreateCredentialInput,
  type CredentialBindingRecord,
  type CredentialBindingTarget,
  type CredentialBindingWithCredential,
  type CredentialMethod,
  type CredentialSummary,
  type CredentialTargetKind,
  type CreateProxyTaskTokenInput,
  type ProxyTaskTokenRecord,
  type ProxyTaskTokenFilter,
  CLOSABLE_REVIEW_VIEW_STATUSES,
  DEFERRED_CLOSED_REASON,
  HISTORICAL_REVIEW_VIEW_STATUSES,
  HOVER_REVIEW_VIEW_STATUSES,
  referenceLookup,
  type ReviewViewHoverReferenceLookup,
  CLOSABLE_REVIEW_VIEW_COMPARISON_STATUSES,
  type CreateReviewViewComparisonInput,
  type ListReviewViewComparisonsFilter,
  type ReviewViewComparisonGuard,
  type ReviewViewComparisonPatch,
  type ReviewViewComparisonRecord,
  type SaveReviewViewHoverInput,
  type ReviewViewDiffRecord,
  type ReviewViewDiffStatus,
  type SaveReviewViewDiffInput,
  type CloseReviewViewsInput,
  type ListReviewViewsFilter,
  type ReviewViewPreviewTargetFilter,
  type CreateReviewViewInput,
  type ClaimWebhookInboxInput,
  type EnqueueWebhookInboxInput,
  type SettleWebhookInboxInput,
  type WebhookInboxEntry,
  type WebhookInboxStatus,
  type CreateReviewViewResult,
  type DeferredReviewViewState,
  type ReviewViewOpenState,
  type ReviewViewReadyTiming,
  type ReviewViewPatch,
  type ReviewViewRecord,
  type ReviewViewUpdateGuard,
  type SupersedeReviewViewsInput,
  type RunPreferencePatch,
  type RunPreferenceRecord,
  type RunPreferenceScope,
  type RunPreferenceScopeKind,
  type UpdateCredentialPatch,
  type RedactStoredTaskTextResult,
  redactStoredTaskTextIsNoop,
  keepsReviewViewTombstone,
  profileGuardHolds,
  profileMergeAllowed,
  hasAxRuntimeState,
  hasRecoverableReportState,
  hasTerminalStatusNoteRecoveryState,
  taskUsageAttribution,
  taskUsageSample,
  type TokenUsageCredential,
} from "./store.ts";
import { assertTaskControlledRetired, hasTaskControlledRetentionState, type TaskControlledRetentionRow } from "./task-controlled-retention.ts";
import {
  DEFAULT_PROFILE_SETTINGS,
  PROFILE_SYSTEM_TRIGGERS,
  defaultProfileHarvestState,
  FINDING_OUTCOME_SIGNALS,
  FINDING_OUTCOMES,
  PROFILE_BACKFILL_PAUSED_REASONS,
  PROFILE_BACKFILL_STATUSES,
  PROFILE_EVIDENCE_KINDS,
  PROFILE_HARVEST_PAUSED_REASONS,
  PROFILE_PROMOTION_POLICIES,
  PROFILE_RULE_CATEGORIES,
  PROFILE_RULE_ORIGINS,
  PROFILE_RULE_STATUSES,
  PROFILE_RULE_STRENGTHS,
  PROFILE_RULE_TRIGGERS,
  type FindingOutcomeRecord,
  type ProfileBackfillRecord,
  type ProfileHarvestStateRecord,
  type ProfileRule,
  type ProfileRuleContent,
  type ProfileScope,
  type ProfileSettings,
} from "@ci-agent/shared";
import {
  profileContentChanged,
  profileRuleFingerprint,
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
import type { SkillPackageManifest } from "./skills/package.ts";
import {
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
import { aggregateAutoFixPayload } from "./auto-fix-payload.ts";
import { isAgentName } from "./default-agent.ts";
import { KeyedLockSet, MergeRequestLockSet } from "./merge-request-lock.ts";
import { DEFAULT_TRANSACTION_RETRY_POLICY, type TransactionRetryPolicy, withTransactionRetry } from "./transaction-retry.ts";
import { runnerContextReuseFromPayload } from "./context-reuse.ts";
import { storedIgnoreRules } from "@ci-agent/shared";
import { PgProfileEmbeddingStore, type ProfileEmbeddingStore } from "./store-profile-embeddings.ts";
import {
  manifestRows,
  type DependencyScanProjectInput,
  type DependencyScanProjectPatch,
  type DependencySymbolUsageGuard,
  type ProjectDependencyInput,
  type ProjectManifestReplacement,
  type ProjectPackageFlags,
  type ChangeNoticeDraftInput,
  type ChangeNoticePatch,
} from "./store-dependency-tables.ts";
import type {
  ApiSchemaRootRecord,
  DependencyScanProjectRecord,
  ChangeNoticeRecord,
  DependencySymbolUsageRecord,
  ExportChangeSetRecord,
  ManifestScanStatus,
  ProjectDependencyRecord,
  ProjectPackageRecord,
  ProjectVisibility,
  RawManifestDependency,
  RepositoryAccessLevel,
  SymbolScanStatus,
} from "@ci-agent/shared";

type Dateish = Date | string;

export type PrismaTaskRow = PrismaTaskModel;
export type PrismaAgentCredentialRow = PrismaAgentCredentialModel;
export type PrismaCredentialBindingRow = PrismaCredentialBindingModel;
export type PrismaProxyTaskTokenRow = PrismaProxyTaskTokenModel;
export type PrismaReviewViewRow = PrismaReviewViewModel;
export type PrismaReviewViewComparisonRow = PrismaReviewViewComparisonModel;
export type PrismaWebhookInboxRow = PrismaWebhookInboxModel;
export type PrismaReviewViewViewerStateRow = PrismaReviewViewViewerStateModel;
export type PrismaReviewViewHoverIndexRow = PrismaReviewViewHoverIndexModel;
/** §18.8 the hover index write: one transaction carrying every file slice, far above Prisma's 5 s default. */
const HOVER_WRITE_TIMEOUT_MS = 120_000;
/**
 * setSkills / setPromptBlocks: delete this task's snapshot rows, then rewrite them with every
 * skill's (or prompt block's) full text. The transaction is already minimal (no extra reads,
 * no loops, no external calls); its time is the large-text write itself, which on the test
 * host's slow disk crossed Prisma's default 5 s and failed the whole task at "Preparing merge
 * request workspace" (5 tasks since 2026-10-27, two of them naming skillSnapshot.createMany).
 * Same pattern and fix as HOVER_WRITE_TIMEOUT_MS above. 30 s is ~6x the worst observed 5.1 s,
 * yet stays short because the rows held are only this task's own snapshots: no other task
 * writes them, so a long write here blocks nobody else. Splitting into batches was rejected:
 * a retry could then leave a half-written snapshot set.
 */
export const SNAPSHOT_WRITE_TIMEOUT_MS = 30_000;

export type PrismaReviewViewHoverFileRow = PrismaReviewViewHoverFileModel;
export type PrismaReviewViewDiffRow = PrismaReviewViewDiffModel;
export type PrismaRunPreferenceRow = PrismaRunPreferenceModel;
export type PrismaProjectSettingRow = PrismaProjectSettingModel;
export type PrismaGroupSettingRow = PrismaGroupSettingModel;
export type PrismaSystemSettingRow = PrismaSystemSettingModel;
export type PrismaProfileRuleEvidenceRow = PrismaProfileRuleEvidenceModel;
/** Optional so the generated client's delegate fits; every read asks for `include: PROFILE_RULE_INCLUDE`. */
export type PrismaProfileRuleRow = PrismaProfileRuleModel & { evidence?: PrismaProfileRuleEvidenceRow[] };
export type PrismaProfileSettingRow = PrismaProfileSettingModel;
export type PrismaProfileHarvestStateRow = PrismaProfileHarvestStateModel;
export type PrismaProfileBackfillRow = PrismaProfileBackfillModel;
export type PrismaFindingOutcomeRow = PrismaFindingOutcomeModel;
export type PrismaDependencyScanProjectRow = PrismaDependencyScanProjectModel;
export type PrismaProjectPackageRow = PrismaProjectPackageModel;
export type PrismaProjectDependencyRow = PrismaProjectDependencyModel;
export type PrismaApiSchemaRootRow = PrismaApiSchemaRootModel;
export type PrismaDependencySymbolUsageRow = PrismaDependencySymbolUsageModel;
export type PrismaExportChangeSetRow = PrismaExportChangeSetModel;
export type PrismaChangeNoticeRow = PrismaChangeNoticeModel;
export type PrismaSkillSourceRow = PrismaSkillSourceModel;
export type PrismaSkillImportRow = PrismaSkillImportModel;
export type PrismaSkillBindingRow = PrismaSkillBindingModel;
export type PrismaAuditEventRow = PrismaAuditEventModel;
export type PrismaAgentLogRow = PrismaAgentLogModel;
export type PrismaAgentSessionRow = PrismaAgentSessionModel;
export type PrismaSkillSnapshotRow = PrismaSkillSnapshotModel;
export type PrismaContextClearMarkerRow = PrismaContextClearMarkerModel;
export type PrismaGitLabContextSnapshotRow = PrismaGitLabContextSnapshotModel;
export type PrismaGitLabUserCredentialRow = PrismaGitLabUserCredentialModel;
export type PrismaIssuePlanActionRow = PrismaIssuePlanActionModel;
export type PrismaIssuePlanArtifactRow = PrismaIssuePlanArtifactModel;
export type PrismaMergeRequestPlanActionRow = PrismaMergeRequestPlanActionModel;
export type PrismaMergeRequestPlanArtifactRow = PrismaMergeRequestPlanArtifactModel;
export type PrismaMergeRequestLifecycleRow = PrismaMergeRequestLifecycleModel;
export type PrismaPromptBlockSnapshotRow = PrismaPromptBlockSnapshotModel;
export type PrismaTokenUsageEventRow = PrismaTokenUsageEventModel;
export type PrismaTokenUsageIngestStateRow = PrismaTokenUsageIngestStateModel;

// A private question uses a credential after the plan task ends. Keep execution reports unchanged.
const executionUsage = { OR: [{ phase: null }, { phase: { not: PLAN_QUESTION_TOKEN_PHASE } }] };

interface PrismaTaskDelegate {
  findFirst(args: Prisma.TaskFindFirstArgs): Promise<PrismaTaskRow | null>;
  findMany(args: Prisma.TaskFindManyArgs): Promise<PrismaTaskRow[]>;
  findUnique(args: Prisma.TaskFindUniqueArgs): Promise<PrismaTaskRow | null>;
  create(args: Prisma.TaskCreateArgs): Promise<PrismaTaskRow>;
  update(args: Prisma.TaskUpdateArgs): Promise<PrismaTaskRow>;
  updateMany(args: Prisma.TaskUpdateManyArgs): Promise<Prisma.BatchPayload>;
  deleteMany(args: Prisma.TaskDeleteManyArgs): Promise<Prisma.BatchPayload>;
  /**
   * Narrowed to the one shape used: count per project. Prisma's own groupBy
   * signature is conditional on the argument and does not survive being
   * restated here, so this declares the projection actually asked for.
   */
  groupBy(args: {
    by: ["projectId"];
    _count: { _all: true };
    where?: Prisma.TaskWhereInput;
  }): Promise<Array<{ projectId: number; _count: { _all: number } }>>;
}

/**
 * The queue's group page: one row per `groupKey`, ordered by its newest task.
 * A second shape of the same `groupBy`, kept off the delegate interface:
 * restated there as an overload, the real client stops being assignable.
 */
type TaskGroupKeyGroupBy = (args: {
  by: ["groupKey"];
  _count: { _all: true };
  _max: { createdAt: true };
  where?: Prisma.TaskWhereInput;
  having?: Prisma.TaskScalarWhereWithAggregatesInput;
  orderBy: Prisma.TaskOrderByWithAggregationInput[];
  take?: number;
}) => Promise<Array<{ groupKey: string | null; _count: { _all: number }; _max: { createdAt: Date | null } }>>;

interface PrismaAgentLogDelegate {
  create(args: Prisma.AgentLogCreateArgs): Promise<PrismaAgentLogRow>;
  findMany(args: Prisma.AgentLogFindManyArgs): Promise<PrismaAgentLogRow[]>;
  update(args: Prisma.AgentLogUpdateArgs): Promise<PrismaAgentLogRow>;
  deleteMany(args: Prisma.AgentLogDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaAuditEventDelegate {
  createMany(args: Prisma.AuditEventCreateManyArgs): Promise<Prisma.BatchPayload>;
  updateMany(args: Prisma.AuditEventUpdateManyArgs): Promise<Prisma.BatchPayload>;
  create(args: Prisma.AuditEventCreateArgs): Promise<PrismaAuditEventRow>;
  findMany(args: Prisma.AuditEventFindManyArgs): Promise<PrismaAuditEventRow[]>;
}

interface PrismaTokenUsageIngestStateDelegate {
  findUnique(args: Prisma.TokenUsageIngestStateFindUniqueArgs): Promise<PrismaTokenUsageIngestStateRow | null>;
  upsert(args: Prisma.TokenUsageIngestStateUpsertArgs): Promise<PrismaTokenUsageIngestStateRow>;
}

interface PrismaTokenUsageEventDelegate {
  createMany(args: Prisma.TokenUsageEventCreateManyArgs): Promise<Prisma.BatchPayload>;
  findMany(args: Prisma.TokenUsageEventFindManyArgs): Promise<PrismaTokenUsageEventRow[]>;
}

interface PrismaAgentSessionDelegate {
  findUnique(args: Prisma.AgentSessionFindUniqueArgs): Promise<(PrismaAgentSessionRow & { axRuntime?: { sessionId: string } | null }) | null>;
  findMany(args: Prisma.AgentSessionFindManyArgs): Promise<PrismaAgentSessionRow[]>;
  upsert(args: Prisma.AgentSessionUpsertArgs): Promise<PrismaAgentSessionRow>;
  update(args: Prisma.AgentSessionUpdateArgs): Promise<PrismaAgentSessionRow>;
  updateMany(args: Prisma.AgentSessionUpdateManyArgs): Promise<Prisma.BatchPayload>;
  deleteMany(args: Prisma.AgentSessionDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaSkillSnapshotDelegate {
  deleteMany(args: Prisma.SkillSnapshotDeleteManyArgs): Promise<Prisma.BatchPayload>;
  createMany(args: Prisma.SkillSnapshotCreateManyArgs): Promise<Prisma.BatchPayload>;
  findMany(args: Prisma.SkillSnapshotFindManyArgs): Promise<PrismaSkillSnapshotRow[]>;
}

interface PrismaPromptBlockSnapshotDelegate {
  deleteMany(args: Prisma.PromptBlockSnapshotDeleteManyArgs): Promise<Prisma.BatchPayload>;
  createMany(args: Prisma.PromptBlockSnapshotCreateManyArgs): Promise<Prisma.BatchPayload>;
  findMany(args: Prisma.PromptBlockSnapshotFindManyArgs): Promise<PrismaPromptBlockSnapshotRow[]>;
  update(args: Prisma.PromptBlockSnapshotUpdateArgs): Promise<PrismaPromptBlockSnapshotRow>;
}

interface PrismaGitLabContextSnapshotDelegate {
  create(args: Prisma.GitLabContextSnapshotCreateArgs): Promise<PrismaGitLabContextSnapshotRow>;
  findUnique(args: Prisma.GitLabContextSnapshotFindUniqueArgs): Promise<PrismaGitLabContextSnapshotRow | null>;
  findFirst(args: Prisma.GitLabContextSnapshotFindFirstArgs): Promise<PrismaGitLabContextSnapshotRow | null>;
  findMany(args: Prisma.GitLabContextSnapshotFindManyArgs): Promise<PrismaGitLabContextSnapshotRow[]>;
  update(args: Prisma.GitLabContextSnapshotUpdateArgs): Promise<PrismaGitLabContextSnapshotRow>;
  deleteMany(args: Prisma.GitLabContextSnapshotDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaGitLabUserCredentialDelegate {
  findMany(args: {
    where: { gitlabUserId: { in: number[] } };
    select: { gitlabUserId: true; username: true };
  }): Promise<Pick<PrismaGitLabUserCredentialRow, "gitlabUserId" | "username">[]>;
  findUnique(args: Prisma.GitLabUserCredentialFindUniqueArgs): Promise<PrismaGitLabUserCredentialRow | null>;
  upsert(args: Prisma.GitLabUserCredentialUpsertArgs): Promise<PrismaGitLabUserCredentialRow>;
  update(args: Prisma.GitLabUserCredentialUpdateArgs): Promise<PrismaGitLabUserCredentialRow>;
  updateMany(args: Prisma.GitLabUserCredentialUpdateManyArgs): Promise<Prisma.BatchPayload>;
  deleteMany(args: Prisma.GitLabUserCredentialDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaContextClearMarkerDelegate {
  create(args: Prisma.ContextClearMarkerCreateArgs): Promise<PrismaContextClearMarkerRow>;
  findFirst(args: Prisma.ContextClearMarkerFindFirstArgs): Promise<PrismaContextClearMarkerRow | null>;
}

interface PrismaIssuePlanArtifactDelegate {
  create(args: Prisma.IssuePlanArtifactCreateArgs): Promise<PrismaIssuePlanArtifactRow>;
  findMany(args: Prisma.IssuePlanArtifactFindManyArgs): Promise<PrismaIssuePlanArtifactRow[]>;
  findFirst(args: Prisma.IssuePlanArtifactFindFirstArgs): Promise<PrismaIssuePlanArtifactRow | null>;
  findUnique(args: Prisma.IssuePlanArtifactFindUniqueArgs): Promise<PrismaIssuePlanArtifactRow | null>;
  update(args: Prisma.IssuePlanArtifactUpdateArgs): Promise<PrismaIssuePlanArtifactRow>;
  updateMany(args: Prisma.IssuePlanArtifactUpdateManyArgs): Promise<Prisma.BatchPayload>;
  deleteMany(args: Prisma.IssuePlanArtifactDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaIssuePlanActionDelegate {
  create(args: Prisma.IssuePlanActionCreateArgs): Promise<PrismaIssuePlanActionRow>;
  findMany(args: Prisma.IssuePlanActionFindManyArgs): Promise<PrismaIssuePlanActionRow[]>;
}

interface PrismaMergeRequestPlanArtifactDelegate {
  create(args: Prisma.MergeRequestPlanArtifactCreateArgs): Promise<PrismaMergeRequestPlanArtifactRow>;
  findMany(args: Prisma.MergeRequestPlanArtifactFindManyArgs): Promise<PrismaMergeRequestPlanArtifactRow[]>;
  findFirst(args: Prisma.MergeRequestPlanArtifactFindFirstArgs): Promise<PrismaMergeRequestPlanArtifactRow | null>;
  findUnique(args: Prisma.MergeRequestPlanArtifactFindUniqueArgs): Promise<PrismaMergeRequestPlanArtifactRow | null>;
  update(args: Prisma.MergeRequestPlanArtifactUpdateArgs): Promise<PrismaMergeRequestPlanArtifactRow>;
  updateMany(args: Prisma.MergeRequestPlanArtifactUpdateManyArgs): Promise<Prisma.BatchPayload>;
  deleteMany(args: Prisma.MergeRequestPlanArtifactDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaMergeRequestPlanActionDelegate {
  create(args: Prisma.MergeRequestPlanActionCreateArgs): Promise<PrismaMergeRequestPlanActionRow>;
  findMany(args: Prisma.MergeRequestPlanActionFindManyArgs): Promise<PrismaMergeRequestPlanActionRow[]>;
}

interface PrismaMergeRequestLifecycleDelegate {
  findUnique(args: Prisma.MergeRequestLifecycleFindUniqueArgs): Promise<PrismaMergeRequestLifecycleRow | null>;
  findMany(args: Prisma.MergeRequestLifecycleFindManyArgs): Promise<PrismaMergeRequestLifecycleRow[]>;
  upsert(args: Prisma.MergeRequestLifecycleUpsertArgs): Promise<PrismaMergeRequestLifecycleRow>;
  update(args: Prisma.MergeRequestLifecycleUpdateArgs): Promise<PrismaMergeRequestLifecycleRow>;
  deleteMany(args: Prisma.MergeRequestLifecycleDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaAgentCredentialDelegate {
  create(args: Prisma.AgentCredentialCreateArgs): Promise<PrismaAgentCredentialRow>;
  findUnique(args: Prisma.AgentCredentialFindUniqueArgs): Promise<PrismaAgentCredentialRow | null>;
  findMany(args: Prisma.AgentCredentialFindManyArgs): Promise<PrismaAgentCredentialRow[]>;
  update(args: Prisma.AgentCredentialUpdateArgs): Promise<PrismaAgentCredentialRow>;
  delete(args: Prisma.AgentCredentialDeleteArgs): Promise<PrismaAgentCredentialRow>;
}

interface PrismaCredentialBindingDelegate {
  create(args: Prisma.CredentialBindingCreateArgs): Promise<PrismaCredentialBindingRow>;
  findUnique(args: Prisma.CredentialBindingFindUniqueArgs): Promise<PrismaCredentialBindingRow | null>;
  findMany(args: Prisma.CredentialBindingFindManyArgs): Promise<PrismaCredentialBindingRow[]>;
  update(args: Prisma.CredentialBindingUpdateArgs): Promise<PrismaCredentialBindingRow>;
  delete(args: Prisma.CredentialBindingDeleteArgs): Promise<PrismaCredentialBindingRow>;
}

interface PrismaProxyTaskTokenDelegate {
  create(args: Prisma.ProxyTaskTokenCreateArgs): Promise<PrismaProxyTaskTokenRow>;
  findUnique(args: Prisma.ProxyTaskTokenFindUniqueArgs): Promise<PrismaProxyTaskTokenRow | null>;
  updateMany(args: Prisma.ProxyTaskTokenUpdateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.ProxyTaskTokenDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaReviewViewDelegate {
  create(args: Prisma.ReviewViewCreateArgs): Promise<PrismaReviewViewRow>;
  findUnique(args: Prisma.ReviewViewFindUniqueArgs): Promise<PrismaReviewViewRow | null>;
  findFirst(args: Prisma.ReviewViewFindFirstArgs): Promise<PrismaReviewViewRow | null>;
  findMany(args: Prisma.ReviewViewFindManyArgs): Promise<PrismaReviewViewRow[]>;
  updateMany(args: Prisma.ReviewViewUpdateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.ReviewViewDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaWebhookInboxDelegate {
  create(args: Prisma.WebhookInboxCreateArgs): Promise<PrismaWebhookInboxRow>;
  findMany(args: Prisma.WebhookInboxFindManyArgs): Promise<PrismaWebhookInboxRow[]>;
  findUnique(args: Prisma.WebhookInboxFindUniqueArgs): Promise<PrismaWebhookInboxRow | null>;
  updateMany(args: Prisma.WebhookInboxUpdateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.WebhookInboxDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaReviewViewComparisonDelegate {
  create(args: Prisma.ReviewViewComparisonCreateArgs): Promise<PrismaReviewViewComparisonRow>;
  findUnique(args: Prisma.ReviewViewComparisonFindUniqueArgs): Promise<PrismaReviewViewComparisonRow | null>;
  findMany(args: Prisma.ReviewViewComparisonFindManyArgs): Promise<PrismaReviewViewComparisonRow[]>;
  updateMany(args: Prisma.ReviewViewComparisonUpdateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.ReviewViewComparisonDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

/** §18.8.3. Reads `select` past the large columns they do not need. */
interface PrismaReviewViewHoverIndexDelegate {
  upsert(args: Prisma.ReviewViewHoverIndexUpsertArgs): Promise<PrismaReviewViewHoverIndexRow>;
  findUnique(args: Prisma.ReviewViewHoverIndexFindUniqueArgs): Promise<PrismaReviewViewHoverIndexRow | null>;
  /** §18.8.3 cleanup: `select: { viewId }` only. */
  findMany(args: Prisma.ReviewViewHoverIndexFindManyArgs): Promise<Array<Pick<PrismaReviewViewHoverIndexRow, "viewId">>>;
  deleteMany(args: Prisma.ReviewViewHoverIndexDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaReviewViewHoverFileDelegate {
  findUnique(args: Prisma.ReviewViewHoverFileFindUniqueArgs): Promise<PrismaReviewViewHoverFileRow | null>;
  deleteMany(args: Prisma.ReviewViewHoverFileDeleteManyArgs): Promise<Prisma.BatchPayload>;
  createMany(args: Prisma.ReviewViewHoverFileCreateManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaReviewViewDiffDelegate {
  findUnique(args: Prisma.ReviewViewDiffFindUniqueArgs): Promise<PrismaReviewViewDiffRow | null>;
  create(args: Prisma.ReviewViewDiffCreateArgs): Promise<PrismaReviewViewDiffRow>;
  upsert(args: Prisma.ReviewViewDiffUpsertArgs): Promise<PrismaReviewViewDiffRow>;
  deleteMany(args: Prisma.ReviewViewDiffDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

interface PrismaReviewViewViewerStateDelegate {
  findUnique(args: Prisma.ReviewViewViewerStateFindUniqueArgs): Promise<PrismaReviewViewViewerStateRow | null>;
  findFirst(args: Prisma.ReviewViewViewerStateFindFirstArgs): Promise<PrismaReviewViewViewerStateRow | null>;
  upsert(args: Prisma.ReviewViewViewerStateUpsertArgs): Promise<PrismaReviewViewViewerStateRow>;
  deleteMany(args: Prisma.ReviewViewViewerStateDeleteManyArgs): Promise<Prisma.BatchPayload>;
}

/**
 * No `findUnique`: the generated compound unique input types `scopeRef` as a
 * non-nullable string, and Postgres does not deduplicate NULLs in a plain
 * unique index — the system row lives outside that key entirely (it is held
 * unique by the hand-written partial index). Same conclusion as
 * `listCredentialBindingsForTargets`.
 */
interface PrismaSkillSourceDelegate {
  create(args: Prisma.SkillSourceCreateArgs): Promise<PrismaSkillSourceModel>;
  findUnique(args: Prisma.SkillSourceFindUniqueArgs): Promise<PrismaSkillSourceModel | null>;
  findMany(args: Prisma.SkillSourceFindManyArgs): Promise<PrismaSkillSourceModel[]>;
  update(args: Prisma.SkillSourceUpdateArgs): Promise<PrismaSkillSourceModel>;
  delete(args: Prisma.SkillSourceDeleteArgs): Promise<PrismaSkillSourceModel>;
}

interface PrismaSkillImportDelegate {
  upsert(args: Prisma.SkillImportUpsertArgs): Promise<PrismaSkillImportModel>;
  findMany(args: Prisma.SkillImportFindManyArgs): Promise<PrismaSkillImportModel[]>;
  deleteMany(args: Prisma.SkillImportDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaSkillBindingDelegate {
  create(args: Prisma.SkillBindingCreateArgs): Promise<PrismaSkillBindingModel>;
  findFirst(args: Prisma.SkillBindingFindFirstArgs): Promise<PrismaSkillBindingModel | null>;
  findMany(args: Prisma.SkillBindingFindManyArgs): Promise<PrismaSkillBindingModel[]>;
  update(args: Prisma.SkillBindingUpdateArgs): Promise<PrismaSkillBindingModel>;
  deleteMany(args: Prisma.SkillBindingDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaRunPreferenceDelegate {
  create(args: Prisma.RunPreferenceCreateArgs): Promise<PrismaRunPreferenceRow>;
  findFirst(args: Prisma.RunPreferenceFindFirstArgs): Promise<PrismaRunPreferenceRow | null>;
  findMany(args: Prisma.RunPreferenceFindManyArgs): Promise<PrismaRunPreferenceRow[]>;
  update(args: Prisma.RunPreferenceUpdateArgs): Promise<PrismaRunPreferenceRow>;
  deleteMany(args: Prisma.RunPreferenceDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaProjectSettingDelegate {
  findMany(args: Prisma.ProjectSettingFindManyArgs): Promise<Pick<PrismaProjectSettingRow, "projectId">[]>;
  findUnique(args: Prisma.ProjectSettingFindUniqueArgs): Promise<PrismaProjectSettingRow | null>;
  upsert(args: Prisma.ProjectSettingUpsertArgs): Promise<PrismaProjectSettingRow>;
}

interface PrismaGroupSettingDelegate {
  findMany(args: Prisma.GroupSettingFindManyArgs): Promise<PrismaGroupSettingRow[]>;
  upsert(args: Prisma.GroupSettingUpsertArgs): Promise<PrismaGroupSettingRow>;
}

interface PrismaSystemSettingDelegate {
  findUnique(args: Prisma.SystemSettingFindUniqueArgs): Promise<PrismaSystemSettingRow | null>;
  upsert(args: Prisma.SystemSettingUpsertArgs): Promise<PrismaSystemSettingRow>;
}

interface PrismaProfileRuleDelegate {
  findMany(args: Prisma.ProfileRuleFindManyArgs): Promise<PrismaProfileRuleRow[]>;
  findFirst(args: Prisma.ProfileRuleFindFirstArgs): Promise<Pick<PrismaProfileRuleModel, "seq"> | null>;
  findUnique(args: Prisma.ProfileRuleFindUniqueArgs): Promise<PrismaProfileRuleRow | null>;
  create(args: Prisma.ProfileRuleCreateArgs): Promise<PrismaProfileRuleRow>;
  update(args: Prisma.ProfileRuleUpdateArgs): Promise<PrismaProfileRuleRow>;
  updateMany(args: Prisma.ProfileRuleUpdateManyArgs): Promise<{ count: number }>;
}

interface PrismaProfileRuleEvidenceDelegate {
  update(args: Prisma.ProfileRuleEvidenceUpdateArgs): Promise<PrismaProfileRuleEvidenceRow>;
  createMany(args: Prisma.ProfileRuleEvidenceCreateManyArgs): Promise<{ count: number }>;
}

interface PrismaProfileSettingDelegate {
  findUnique(args: Prisma.ProfileSettingFindUniqueArgs): Promise<PrismaProfileSettingRow | null>;
  upsert(args: Prisma.ProfileSettingUpsertArgs): Promise<PrismaProfileSettingRow>;
}

interface PrismaProfileHarvestStateDelegate {
  findUnique(args: Prisma.ProfileHarvestStateFindUniqueArgs): Promise<PrismaProfileHarvestStateRow | null>;
  findMany(args: Prisma.ProfileHarvestStateFindManyArgs): Promise<PrismaProfileHarvestStateRow[]>;
  upsert(args: Prisma.ProfileHarvestStateUpsertArgs): Promise<PrismaProfileHarvestStateRow>;
  updateMany(args: Prisma.ProfileHarvestStateUpdateManyArgs): Promise<{ count: number }>;
}

interface PrismaProfileBackfillDelegate {
  findUnique(args: Prisma.ProfileBackfillFindUniqueArgs): Promise<PrismaProfileBackfillRow | null>;
  findMany(args: Prisma.ProfileBackfillFindManyArgs): Promise<PrismaProfileBackfillRow[]>;
  createMany(args: Prisma.ProfileBackfillCreateManyArgs): Promise<{ count: number }>;
  updateMany(args: Prisma.ProfileBackfillUpdateManyArgs): Promise<{ count: number }>;
}

interface PrismaDependencyScanProjectDelegate {
  findUnique(args: Prisma.DependencyScanProjectFindUniqueArgs): Promise<PrismaDependencyScanProjectRow | null>;
  findMany(args: Prisma.DependencyScanProjectFindManyArgs): Promise<PrismaDependencyScanProjectRow[]>;
  upsert(args: Prisma.DependencyScanProjectUpsertArgs): Promise<PrismaDependencyScanProjectRow>;
  updateMany(args: Prisma.DependencyScanProjectUpdateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.DependencyScanProjectDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaProjectPackageDelegate {
  findMany(args: Prisma.ProjectPackageFindManyArgs): Promise<PrismaProjectPackageRow[]>;
  createMany(args: Prisma.ProjectPackageCreateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.ProjectPackageDeleteManyArgs): Promise<{ count: number }>;
  updateMany(args: Prisma.ProjectPackageUpdateManyArgs): Promise<{ count: number }>;
}

interface PrismaProjectDependencyDelegate {
  findMany(args: Prisma.ProjectDependencyFindManyArgs): Promise<PrismaProjectDependencyRow[]>;
  createMany(args: Prisma.ProjectDependencyCreateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.ProjectDependencyDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaApiSchemaRootDelegate {
  findMany(args: Prisma.ApiSchemaRootFindManyArgs): Promise<PrismaApiSchemaRootRow[]>;
  createMany(args: Prisma.ApiSchemaRootCreateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.ApiSchemaRootDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaDependencySymbolUsageDelegate {
  findMany(args: Prisma.DependencySymbolUsageFindManyArgs): Promise<PrismaDependencySymbolUsageRow[]>;
  createMany(args: Prisma.DependencySymbolUsageCreateManyArgs): Promise<{ count: number }>;
  deleteMany(args: Prisma.DependencySymbolUsageDeleteManyArgs): Promise<{ count: number }>;
}

interface PrismaExportChangeSetDelegate {
  findFirst(args: Prisma.ExportChangeSetFindFirstArgs): Promise<PrismaExportChangeSetRow | null>;
  findMany(args: Prisma.ExportChangeSetFindManyArgs): Promise<PrismaExportChangeSetRow[]>;
  upsert(args: Prisma.ExportChangeSetUpsertArgs): Promise<PrismaExportChangeSetRow>;
}

interface PrismaChangeNoticeDelegate {
  findFirst(args: Prisma.ChangeNoticeFindFirstArgs): Promise<PrismaChangeNoticeRow | null>;
  findMany(args: Prisma.ChangeNoticeFindManyArgs): Promise<PrismaChangeNoticeRow[]>;
  create(args: Prisma.ChangeNoticeCreateArgs): Promise<PrismaChangeNoticeRow>;
  updateMany(args: Prisma.ChangeNoticeUpdateManyArgs): Promise<{ count: number }>;
}

interface PrismaFindingOutcomeDelegate {
  createMany(args: Prisma.FindingOutcomeCreateManyArgs): Promise<{ count: number }>;
  findMany(args: Prisma.FindingOutcomeFindManyArgs): Promise<PrismaFindingOutcomeRow[]>;
  deleteMany(args: Prisma.FindingOutcomeDeleteManyArgs): Promise<{ count: number }>;
}

export interface PrismaTaskStoreTransactionClient {
  credentialBinding?: PrismaCredentialBindingDelegate;
  auditEvent: PrismaAuditEventDelegate;
  $queryRaw: PrismaTaskStoreClient["$queryRaw"];
  agentSession: Pick<PrismaAgentSessionDelegate, "upsert" | "findUnique" | "updateMany" | "deleteMany">;
  task: PrismaTaskDelegate;
  agentLog: Pick<PrismaAgentLogDelegate, "create" | "deleteMany">;
  tokenUsageIngestState: PrismaTokenUsageIngestStateDelegate;
  tokenUsageEvent: Pick<PrismaTokenUsageEventDelegate, "createMany">;
  skillSnapshot: Pick<PrismaSkillSnapshotDelegate, "deleteMany" | "createMany">;
  promptBlockSnapshot: PrismaPromptBlockSnapshotDelegate;
  gitLabContextSnapshot: Pick<PrismaGitLabContextSnapshotDelegate, "deleteMany">;
  issuePlanArtifact: Pick<PrismaIssuePlanArtifactDelegate, "create" | "findFirst" | "findUnique" | "update" | "updateMany">;
  mergeRequestPlanArtifact: Pick<
    PrismaMergeRequestPlanArtifactDelegate,
    "create" | "findFirst" | "findUnique" | "update" | "updateMany"
  >;
  mergeRequestLifecycle: Pick<PrismaMergeRequestLifecycleDelegate, "findUnique" | "upsert" | "update">;
  runPreference: Pick<PrismaRunPreferenceDelegate, "findFirst" | "create" | "update">;
  reviewView: Pick<PrismaReviewViewDelegate, "findUnique" | "updateMany">;
  reviewViewComparison?: Pick<PrismaReviewViewComparisonDelegate, "findUnique" | "updateMany">;
  reviewViewHoverIndex: Pick<PrismaReviewViewHoverIndexDelegate, "upsert" | "deleteMany">;
  reviewViewHoverFile: Pick<PrismaReviewViewHoverFileDelegate, "deleteMany" | "createMany">;
  profileRule: Pick<PrismaProfileRuleDelegate, "findUnique" | "update" | "updateMany">;
  profileRuleEvidence: PrismaProfileRuleEvidenceDelegate;
  profileHarvestState: Pick<PrismaProfileHarvestStateDelegate, "findUnique" | "upsert">;
  dependencyScanProject: Pick<PrismaDependencyScanProjectDelegate, "findUnique" | "upsert" | "updateMany" | "deleteMany">;
  projectPackage: Pick<PrismaProjectPackageDelegate, "deleteMany" | "createMany">;
  projectDependency: Pick<PrismaProjectDependencyDelegate, "deleteMany" | "createMany">;
  apiSchemaRoot: Pick<PrismaApiSchemaRootDelegate, "deleteMany" | "createMany">;
  dependencySymbolUsage: Pick<PrismaDependencySymbolUsageDelegate, "deleteMany" | "createMany">;
}

const RETENTION_BATCH_SIZE = 500;
/** §20.5: pages of retention candidates looked through per sweep, past tasks held by views still to generate. */
const RETENTION_MAX_CANDIDATE_PAGES = 20;
/** Log rows read per page by the post-run redaction sweep. */
export const REDACT_STORED_TEXT_LOG_PAGE = 1_000;
/**
 * Hard ceiling on rows the sweep will scan for one task. A runaway agent can
 * produce hundreds of thousands of rows; rewriting them all at task end would
 * stall the worker. Beyond this the sweep stops — the write-side redactor has
 * already covered those rows for every value known while they were written,
 * and only a token that first appeared mid-run can be left behind.
 */
export const REDACT_STORED_TEXT_MAX_LOGS = 50_000;
/**
 * Hard ceiling on rows the sweep will REWRITE for one task, separate from the
 * scan ceiling above. When the source is the shared global directory, another
 * task's CLI refreshing a token makes the diff non-empty and then EVERY row
 * matches — so the scan ceiling alone would authorise fifty thousand writes
 * while a queue slot is held open. Beyond this the sweep reports truncation
 * for the same reason it does when the scan runs out.
 */
export const REDACT_STORED_TEXT_MAX_LOG_WRITES = 5_000;
const RECOVERABLE_REPORT_STATUSES = ["PENDING", "SENDING", "RETRY_SCHEDULED"] as const satisfies readonly ReportStatus[];
const NO_PLAN_COMMAND_LIMIT = 20;
/**
 * The single source of truth for "this task will not change status again" in
 * the server store. Anything needing that judgement should read this list
 * rather than restate the members.
 */
export const TERMINAL_TASK_STATUSES = [
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "BLOCKED_AUTH",
  "SUPERSEDED",
  "IGNORED",
  "FAILED_POLICY",
  "COMPLETED_WITH_POLICY_VIOLATION",
  "BLOCKED_CREDENTIAL_SCOPE",
] as const satisfies readonly Task["status"][];

export interface PrismaTaskStoreClient {
  axMrSessionNoteReceipt?: {
    createMany(input: { data: { projectId: number; mergeRequestIid: number; noteId: bigint }; skipDuplicates: true }): Promise<{ count: number }>;
  };
  /** Optional so the narrow test doubles need not implement it; the generated client always has it. */
  $queryRawUnsafe?<T = unknown>(query: string): Promise<T>;
  task: PrismaTaskDelegate;
  promptBlockSnapshot: PrismaPromptBlockSnapshotDelegate;
  auditEvent: PrismaAuditEventDelegate;
  agentLog: PrismaAgentLogDelegate;
  tokenUsageIngestState: PrismaTokenUsageIngestStateDelegate;
  tokenUsageEvent: PrismaTokenUsageEventDelegate;
  agentSession: PrismaAgentSessionDelegate;
  skillSnapshot: PrismaSkillSnapshotDelegate;
  gitLabContextSnapshot: PrismaGitLabContextSnapshotDelegate;
  gitLabUserCredential: PrismaGitLabUserCredentialDelegate;
  projectStar: Pick<Prisma.ProjectStarDelegate, "findMany" | "createMany" | "deleteMany">;
  contextClearMarker: PrismaContextClearMarkerDelegate;
  issuePlanAction: PrismaIssuePlanActionDelegate;
  issuePlanArtifact: PrismaIssuePlanArtifactDelegate;
  mergeRequestPlanAction: PrismaMergeRequestPlanActionDelegate;
  mergeRequestPlanArtifact: PrismaMergeRequestPlanArtifactDelegate;
  mergeRequestLifecycle: PrismaMergeRequestLifecycleDelegate;
  agentCredential: PrismaAgentCredentialDelegate;
  credentialBinding: PrismaCredentialBindingDelegate;
  proxyTaskToken: PrismaProxyTaskTokenDelegate;
  reviewView: PrismaReviewViewDelegate;
  reviewViewViewerState: PrismaReviewViewViewerStateDelegate;
  reviewViewComparison: PrismaReviewViewComparisonDelegate;
  reviewViewHoverIndex: PrismaReviewViewHoverIndexDelegate;
  reviewViewHoverFile: PrismaReviewViewHoverFileDelegate;
  reviewViewDiff: PrismaReviewViewDiffDelegate;
  webhookInbox: PrismaWebhookInboxDelegate;
  runPreference: PrismaRunPreferenceDelegate;
  projectSetting: PrismaProjectSettingDelegate;
  groupSetting: PrismaGroupSettingDelegate;
  systemSetting: PrismaSystemSettingDelegate;
  profileRule: PrismaProfileRuleDelegate;
  profileRuleEvidence: PrismaProfileRuleEvidenceDelegate;
  profileSetting: PrismaProfileSettingDelegate;
  profileHarvestState: PrismaProfileHarvestStateDelegate;
  profileBackfill: PrismaProfileBackfillDelegate;
  findingOutcome: PrismaFindingOutcomeDelegate;
  dependencyScanProject: PrismaDependencyScanProjectDelegate;
  projectPackage: PrismaProjectPackageDelegate;
  projectDependency: PrismaProjectDependencyDelegate;
  apiSchemaRoot: PrismaApiSchemaRootDelegate;
  dependencySymbolUsage: PrismaDependencySymbolUsageDelegate;
  exportChangeSet: PrismaExportChangeSetDelegate;
  changeNotice: PrismaChangeNoticeDelegate;
  skillSource: PrismaSkillSourceDelegate;
  skillImport: PrismaSkillImportDelegate;
  skillBinding: PrismaSkillBindingDelegate;
  $queryRaw<T = unknown>(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<T>;
  /** Fixed internal SQL writes. Tests with narrow fake delegates may omit this method. */
  $executeRaw?(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<number>;
  $transaction<R>(
    fn: (prisma: PrismaTaskStoreTransactionClient) => Promise<R>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel; timeout?: number; maxWait?: number },
  ): Promise<R>;
}

export class PrismaTaskStore implements TaskStore {
  private readonly mergeRequestLocks = new MergeRequestLockSet();

  /**
   * Serializes latest-head reservations of one project inside this process.
   * SSI predicate locks are taken per btree leaf page, and the Task / lifecycle
   * indexes lead with `(projectId, mergeRequestIid, …)`, so reservations of
   * neighbouring merge requests (!163–!166) read and insert on the same pages
   * and abort each other although they share no row. A reservation is one short
   * transaction and webhooks are sparse, so queueing them costs nothing that
   * matters; the retry policy stays for conflicts with other writers (the
   * worker's finalize/claim transactions, a second server process).
   */
  private readonly projectReservationLocks = new KeyedLockSet();

  /**
   * `redactScanMaxLogs` exists so the truncation branch is reachable in a test
   * without writing fifty thousand rows; production always takes the default.
   */
  constructor(
    private readonly prisma: PrismaTaskStoreClient,
    private readonly options: {
      redactScanMaxLogs?: number;
      redactScanLogPage?: number;
      redactScanMaxLogWrites?: number;
      transactionRetry?: TransactionRetryPolicy;
    } = {},
  ) {}

  /** What `prisma migrate deploy` has applied; migration names sort by their timestamp prefix. */
  async appliedMigrations(): Promise<{ count: number; latest: string } | undefined> {
    if (!this.prisma.$queryRawUnsafe) return undefined;
    const rows = await this.prisma.$queryRawUnsafe<Array<{ count: number; latest: string | null }>>(
      'SELECT COUNT(*)::int AS count, MAX(migration_name) AS latest FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL',
    );
    const row = rows[0];
    return row?.latest ? { count: Number(row.count), latest: row.latest } : undefined;
  }

  private get redactScanMaxLogs(): number {
    return this.options.redactScanMaxLogs ?? REDACT_STORED_TEXT_MAX_LOGS;
  }

  private get redactScanMaxLogWrites(): number {
    return this.options.redactScanMaxLogWrites ?? REDACT_STORED_TEXT_MAX_LOG_WRITES;
  }

  private get redactScanLogPage(): number {
    return this.options.redactScanLogPage ?? REDACT_STORED_TEXT_LOG_PAGE;
  }

  async createTask(input: CreateTaskInput): Promise<Task> {
    return (await this.tryCreateTask(input)).task;
  }

  async createAuditEvent(input: CreateAuditEventInput): Promise<AuditEvent> {
    return auditEventFromRow(await this.prisma.auditEvent.create({
      data: {
        actorJson: input.actor ? toJson(input.actor) : undefined,
        action: input.action,
        source: input.source,
        result: input.result,
        taskId: input.taskId,
        projectId: input.projectId,
        mergeRequestIid: input.mergeRequestIid,
        issueIid: input.issueIid,
        artifactId: input.artifactId,
        credentialId: input.credentialId,
        detail: input.detail,
      },
    }));
  }

  async recordModelRequest({ interrupted, ...receipt }: import("./model-request.ts").ModelRequestReceipt): Promise<void> {
    const task = await this.prisma.task.findUnique({
      where: { id: receipt.taskId }, select: { agent: true, privateReviewQuestion: true, projectId: true,
        ...(interrupted && { projectPath: true, triggerActorJson: true, approvalActorJson: true }) },
    });
    if (task?.agent !== "codex" || task.privateReviewQuestion) return;
    const record = async (audit: PrismaAuditEventDelegate) => {
      const { count } = await audit.createMany({ data: { ...receipt, projectId: task.projectId }, skipDuplicates: true });
      if (count || receipt.result !== "processed") return count;
      // An interrupted stream can identify the response before a replay supplies its usage.
      const where = { id: receipt.id, taskId: receipt.taskId, action: receipt.action, result: "usage_missing" };
      const [prior] = await audit.findMany({ where, select: { detail: true } });
      if (!prior) return 0;
      return (await audit.updateMany({
        where, data: { result: receipt.result, detail: completedModelRequestDetail(prior.detail, receipt.detail) },
      })).count;
    };
    if (!interrupted) { await record(this.prisma.auditEvent); return; }
    // Only the first confirmed receipt may supply a missing CLI turn.
    await this.prisma.$transaction(async tx => {
      if (!await record(tx.auditEvent)) return;
      const event = interruptedUsageEvent(receipt, interrupted, { id: task.projectId, pathWithNamespace: task.projectPath },
        actorFromJson(task.triggerActorJson), actorFromJson(task.approvalActorJson));
      await tx.tokenUsageEvent.createMany({ data: event, skipDuplicates: true });
    });
  }

  async listAuditEvents(filter: AuditEventFilter): Promise<AuditEvent[]> {
    assertAuditEventFilterSupported(filter);
    const order = filter.order ?? "asc";
    const before = filter.before;
    const rows = await this.prisma.auditEvent.findMany({
      where: {
        taskId: filter.taskIds ? { equals: filter.taskId, in: [...filter.taskIds] } : filter.taskId,
        detail: filter.detail,
        projectId: filter.projectId,
        credentialId: filter.credentialId,
        // An empty `actions` means "no action filter"; `{ in: [] }` would mean
        // "match nothing", which is the opposite of the contract.
        ...(filter.actions?.length ? { action: { in: [...filter.actions] } } : {}),
        createdAt: filter.from || filter.to
          ? {
              ...(filter.from ? { gte: new Date(filter.from) } : {}),
              ...(filter.to ? { lte: new Date(filter.to) } : {}),
            }
          : undefined,
        ...(before
          ? {
            AND: [{
              OR: [
                { createdAt: { lt: new Date(before.createdAt) } },
                { createdAt: new Date(before.createdAt), id: { lt: before.id } },
              ],
            }],
          }
          : {}),
      },
      orderBy: [{ createdAt: order }, { id: order }],
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });
    return rows.map(auditEventFromRow).filter((event) =>
      (filter.actorGitLabUserId === undefined || event.actor?.gitlabUserId === filter.actorGitLabUserId) &&
      (filter.actorUsername === undefined || event.actor?.username === filter.actorUsername));
  }

  async tryCreateTask(input: CreateTaskInput): Promise<CreateTaskResult> {
    const dedupeKey = makeTaskDedupeKey(input);
    return this.withSerializableRetry(async () =>
      this.prisma.$transaction(async (tx) => {
        return this.findOrCreateTask(tx, input, dedupeKey);
      }, { isolationLevel: "Serializable" }),
    );
  }

  // A PENDING task is visible to the reclaim sweep even before queue.enqueue.
  // Insert it and move the approval in one commit, preserving the original actor.
  async tryCreateApprovedMrRetry(input: CreateTaskInput, expected: MergeRequestPlanArtifact) {
    return this.withSerializableRetry(() => this.prisma.$transaction(async tx => {
      const latest = await tx.mergeRequestPlanArtifact.findFirst({
        where: { projectId: expected.projectId, mergeRequestIid: expected.mergeRequestIid,
          headSha: expected.headSha, generation: expected.generation, approvalStatus: { not: "SUPERSEDED" } },
        orderBy: { createdAt: "desc" },
      });
      if (!latest || !matchesApprovedRetry(mergeRequestPlanArtifactFromRow(latest), expected)) return undefined;
      // Keep the binding until the old Actor seals its workspace or is confirmed released.
      const [prior] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT t.id FROM "Task" t
        LEFT JOIN "SubstrateReviewReceipt" receipt ON receipt."taskId" = t.id AND receipt."runId" = t."substrateReviewRunId"
        LEFT JOIN "SubstrateActorRun" actor ON actor."taskId" = t.id AND actor."runId" = t."substrateReviewRunId"
        WHERE t.id = ${latest.implementationTaskId} AND t.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION'
          AND t.status IN ('FAILED', 'CANCELLED') AND NOT (t."payloadJson" ?| ARRAY['mrPublication', 'substrateApprovedMrPublication'])
          AND receipt."gitCandidate" IS NULL
          AND (actor."runId" IS NULL OR actor.state = 'released' OR receipt."mrWorkspace" IS NOT NULL)
        FOR UPDATE OF t`;
      if (!prior) return undefined;
      const result = await this.findOrCreateTask(tx, input, makeTaskDedupeKey(input));
      if (result.created) await tx.mergeRequestPlanArtifact.update({
        where: { id: latest.id }, data: { implementationTaskId: result.task.id },
      });
      return result;
    }, { isolationLevel: "Serializable" }));
  }

  async tryCreatePlanRevisionTask(input: PlanRevisionTaskInput, expected: PendingPlanVersion): Promise<CreateTaskResult | undefined> {
    const dedupeKey = makeTaskDedupeKey(input);
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const latest = input.trigger === "ISSUE_PLAN_REVISED"
          ? await tx.issuePlanArtifact.findFirst({
              where: { projectId: input.project.id, issueIid: input.issue.iid, approvalStatus: { not: "SUPERSEDED" } },
              orderBy: { createdAt: "desc" },
            })
          : await tx.mergeRequestPlanArtifact.findFirst({
              where: { projectId: input.project.id, mergeRequestIid: input.mergeRequest.iid,
                headSha: input.headSha, generation: input.generation, approvalStatus: { not: "SUPERSEDED" } },
              orderBy: { createdAt: "desc" },
            });
        if (!matchesPendingPlanVersion(latest, expected)) return undefined;
        const active = await tx.task.findFirst({ where: activePlanAsideFrom(latest) });
        if (active) return { task: taskFromRow(active), created: false, conflict: true };
        return this.findOrCreateTask(tx, { ...input, dedupeAcrossStatuses: true }, dedupeKey);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async findGitLabReviewNoteTask(input: CreateTaskInput): Promise<Task | undefined> {
    const noteId = verifiedGitLabReviewNoteId(input);
    if (noteId === undefined) return;
    return this.lookupGitLabReviewNote(this.prisma, input, noteId);
  }

  private async lookupGitLabReviewNote(db: Pick<PrismaTaskStoreTransactionClient, "task">, input: CreateTaskInput,
    noteId: number): Promise<Task | undefined> {
    // Old webhook rows retain the actor and body before a note is verified. Console reruns may copy that payload.
    const source = gitLabReviewNoteSource(input.payload);
    const legacyMatch: Prisma.TaskWhereInput[] = source ? [{ rerunReason: null, AND: [
      { payloadJson: { path: ["user", "id"], equals: source.userId } },
      { payloadJson: { path: ["user", "username"], equals: source.username } },
      { payloadJson: { path: ["object_attributes", "note"], equals: source.body } },
    ] }] : [];
    const row = await db.task.findFirst({
      where: {
        projectId: input.project.id, mergeRequestIid: input.mergeRequest!.iid, trigger: "SLASH_REVIEW",
        commandJson: { path: ["kind"], equals: "review" },
        OR: [
          { logs: { some: { stream: "gitlab", message: gitLabJoinedReviewNoteMessage(noteId) } } },
          { AND: [
            { OR: [{ rerunReason: GITLAB_REVIEW_NOTE_RERUN_REASON }, ...legacyMatch] },
            { OR: ["id", "note_id"].flatMap(field => [noteId, String(noteId)].map(value => ({
              payloadJson: { path: ["object_attributes", field], equals: value },
            }))) },
          ] },
        ],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return row ? taskFromRow(row) : undefined;
  }

  async reserveMergeRequestReviewTask(input: CreateTaskInput): Promise<ReserveMergeRequestReviewTaskResult> {
    const lockMergeRequest = requireMergeRequestForLatestHead(input);
    return this.mergeRequestLocks.run(input.project.id, lockMergeRequest.iid, () =>
      this.reserveMergeRequestReviewTaskUnlocked(input),
    );
  }

  private async reserveMergeRequestReviewTaskUnlocked(
    input: CreateTaskInput,
  ): Promise<ReserveMergeRequestReviewTaskResult> {
    const mergeRequest = requireMergeRequestForLatestHead(input);
    const headSha = requireHeadShaForLatestHead(input);
    const where = {
      projectId_mergeRequestIid: {
        projectId: input.project.id,
        mergeRequestIid: mergeRequest.iid,
      },
    };

    return this.withSerializableRetry(() => this.projectReservationLocks.run(String(input.project.id), () =>
      this.prisma.$transaction(async (tx) => {
        const currentLifecycle = await tx.mergeRequestLifecycle.findUnique({ where });
        if (input.onlyIfHeadSha !== undefined && currentLifecycle?.headSha !== input.onlyIfHeadSha) return { status: "ignored" };
        const lifecycle = lifecycleRowForReservation(currentLifecycle, input);
        if (currentLifecycle?.status === "CLOSED" && !lifecycle) {
          return { status: "ignored", reason: "merge_request_closed" };
        }
        if (isStaleOpenLifecycleRowReservation(currentLifecycle, input)) {
          return { status: "ignored", reason: "stale_lifecycle_generation" };
        }
        const generation = lifecycle?.generation ?? input.generation ?? 1;
        const reopeningLifecycle = currentLifecycle?.status === "CLOSED" && lifecycle?.status === "OPEN";
        const reservationInput = {
          ...input,
          generation,
          ...(reopeningLifecycle ? { containerId: undefined, workspacePath: undefined } : {}),
        };

        const reviewedRows = await tx.task.findMany({
          where: {
            projectId: input.project.id,
            mergeRequestIid: mergeRequest.iid,
            headSha,
            status: "COMPLETED",
            ...taskGenerationWhere(generation),
          },
        });
        const reviewed = reviewedRows.some(row => (row.generation ?? 1) === generation && !isPublicMergeRequestAsk(taskFromRow(row)));
        // A re-requested review reruns an already reviewed head, like `/review`.
        if (input.rerunReason !== REVIEW_RE_REQUESTED_RERUN_REASON && (reviewed || lifecycle?.lastReviewedSha === headSha)) {
          return { status: "ignored", reason: "head_sha_already_reviewed" };
        }

        let activeRow = lifecycle?.activeTaskId
          ? await tx.task.findUnique({ where: { id: lifecycle.activeTaskId } })
          : null;
        if (
          activeRow &&
          activeRow.status === "PENDING" &&
          !activeRow.headSha &&
          isAutomaticMergeRequestReviewTrigger(activeRow.trigger)
        ) {
          await tx.task.update({
            where: { id: activeRow.id },
            data: taskPatchData({
              status: "SUPERSEDED",
              completedAt: new Date().toISOString(),
              errorMessage: "Superseded by known merge request head",
            }),
          });
          activeRow = null;
        }
        let adoptedLegacyActiveRow = false;
        let preemptedTaskId: string | undefined;
        let creationInput: CreateTaskInput = reservationInput;
        if (!activeRow || !isActiveTaskRow(activeRow)) {
          const headlessRunningRow = await this.findRunningHeadlessMergeRequestReviewTask(tx, input.project.id, mergeRequest.iid, generation);
          if (headlessRunningRow) {
            await this.supersedePendingMergeRequestReviewTasks(tx, input.project.id, mergeRequest.iid, generation, new Set([
              headlessRunningRow.id,
              ...(lifecycle?.pendingTaskId ? [lifecycle.pendingTaskId] : []),
            ]));
            const pendingTask = await this.reservePendingLatestHead(tx, reservationInput, lifecycle, headlessRunningRow);
            return { task: summarizeTask(taskFromRow(pendingTask)), status: "pending_latest_head" };
          }
          await this.supersedePendingHeadlessMergeRequestReviewTasks(tx, input.project.id, mergeRequest.iid, generation);
          activeRow = await this.findActiveMergeRequestReviewTask(
            tx,
            input.project.id,
            mergeRequest.iid,
            lifecycle?.pendingTaskId ?? undefined,
            generation,
          );
          adoptedLegacyActiveRow = Boolean(activeRow);
        } else {
          await this.supersedePendingHeadlessMergeRequestReviewTasks(tx, input.project.id, mergeRequest.iid, generation);
        }
        if (activeRow && isActiveTaskRow(activeRow)) {
          if (adoptedLegacyActiveRow && activeRow.status === "RUNNING") {
            await this.supersedePendingMergeRequestReviewTasks(tx, input.project.id, mergeRequest.iid, generation, new Set([
              activeRow.id,
              ...(lifecycle?.pendingTaskId ? [lifecycle.pendingTaskId] : []),
            ]));
          }
          const activeHeadSha = activeRow.headSha ?? (
            lifecycle?.activeTaskId === activeRow.id ? lifecycle.activeHeadSha ?? undefined : undefined
          );
          if (activeHeadSha === headSha) {
            await this.adoptActiveMergeRequestReviewTask(tx, reservationInput, lifecycle, activeRow, activeHeadSha);
            if (activeRow.status === "PENDING") {
              return {
                task: summarizeTask(taskFromRow(activeRow)),
                enqueueTaskId: activeRow.id,
                status: "enqueue",
              };
            }
            return {
              task: summarizeTask(taskFromRow(activeRow)),
              status: "ignored",
              reason: "head_sha_already_active",
            };
          }

          if (adoptedLegacyActiveRow || !preemptsAutomaticReviewOnHeadChange(activeRow, activeHeadSha, headSha)) {
            const pendingTask = await this.reservePendingLatestHead(tx, reservationInput, lifecycle, activeRow);
            return { task: summarizeTask(taskFromRow(pendingTask)), status: "pending_latest_head" };
          }
          // A new head interrupts an automatic review still running on an older
          // one: it is superseded here, in the same transaction, and the new
          // head takes the active slot below. The caller stops its runner; the
          // worker's cancellation watcher catches a miss.
          await tx.task.update({
            where: { id: activeRow.id },
            data: taskPatchData({
              status: "SUPERSEDED",
              completedAt: new Date().toISOString(),
              errorMessage: PREEMPTED_BY_NEWER_HEAD_MESSAGE,
              runOwner: undefined,
              runClaimUntil: undefined,
              workerPhase: undefined,
            }),
          });
          preemptedTaskId = activeRow.id;
          creationInput = inputForPendingLatestHead(reservationInput, activeHeadSha);
        }

        const pendingRow = lifecycle?.pendingTaskId
          ? await tx.task.findUnique({ where: { id: lifecycle.pendingTaskId } })
          : null;
        if (pendingRow && isActiveTaskRow(pendingRow) && pendingRow.headSha !== headSha) {
          await tx.task.update({
            where: { id: pendingRow.id },
            data: taskPatchData({
              status: "SUPERSEDED",
              completedAt: new Date().toISOString(),
              errorMessage: "Superseded by newer merge request head",
            }),
          });
        }
        const reservation = pendingRow && isActiveTaskRow(pendingRow) && pendingRow.headSha === headSha
          ? { task: taskFromRow(pendingRow), created: false }
          : await this.findOrCreateTask(tx, creationInput, makeTaskDedupeKey(creationInput));
        const activeHeadSha = reservation.task.headSha ?? headSha;
        await tx.mergeRequestLifecycle.upsert({
          where,
          create: lifecycleData({
            projectId: reservationInput.project.id,
            mergeRequestIid: mergeRequest.iid,
            generation,
            generationStartedAt: lifecycle?.generationStartedAt
              ? toIso(lifecycle.generationStartedAt)
              : reservationInput.lifecycleEventTime ?? new Date().toISOString(),
            containerId: reservationInput.containerId ?? lifecycle?.containerId ?? "",
            workspacePath: reservationInput.workspacePath ?? lifecycle?.workspacePath ?? "",
            headSha: activeHeadSha,
            lastReviewedSha: lifecycle?.lastReviewedSha ?? undefined,
            activeTaskId: reservation.task.id,
            activeHeadSha,
            status: "OPEN",
          }),
          update: pruneUndefined({
            containerId: reservationInput.containerId ?? lifecycle?.containerId ?? "",
            workspacePath: reservationInput.workspacePath ?? lifecycle?.workspacePath ?? "",
            generation,
            generationStartedAt: lifecycle?.generationStartedAt ?? (
              reservationInput.lifecycleEventTime ? new Date(reservationInput.lifecycleEventTime) : new Date()
            ),
            headSha: activeHeadSha,
            lastReviewedSha: lifecycleLastReviewedShaForUpdate(lifecycle),
            activeTaskId: reservation.task.id,
            activeHeadSha,
            pendingTaskId: null,
            pendingHeadSha: null,
            status: "OPEN",
            closedAt: null,
          }),
        });
        return {
          task: summarizeTask(reservation.task),
          enqueueTaskId: reservation.task.id,
          status: "enqueue",
          ...(preemptedTaskId ? { preemptedTaskId } : {}),
        };
      }, { isolationLevel: "Serializable" })),
    );
  }

  async finalizeMergeRequestReviewTask(
    input: FinalizeMergeRequestReviewTaskInput,
  ): Promise<FinalizeMergeRequestReviewTaskResult> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction((tx) => finalizeMergeRequestReviewInTransaction(tx, input), { isolationLevel: "Serializable" }),
    );
  }

  async cancelMergeRequestReviewTask(
    input: CancelMergeRequestReviewTaskInput,
  ): Promise<CancelMergeRequestReviewTaskResult> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const taskRow = await tx.task.findUnique({ where: { id: input.taskId } });
        if (!taskRow) {
          throw new Error(`Task not found: ${input.taskId}`);
        }
        const task = taskFromRow(taskRow);
        if (!task.mergeRequest || !isActiveTaskRow(taskRow)) {
          return { task: summarizeTask(task), cancelled: false };
        }

        const cancelledRow = await tx.task.update({
          where: { id: task.id },
          data: taskPatchData({
            status: "CANCELLED",
            ...projectStopPatch(task),
            completedAt: input.completedAt,
            ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
            runOwner: undefined,
            runClaimUntil: undefined,
            workerPhase: undefined,
          }),
        });
        const lifecycleWhere = {
          projectId_mergeRequestIid: {
            projectId: task.project.id,
            mergeRequestIid: task.mergeRequest.iid,
          },
        };
        const lifecycle = await tx.mergeRequestLifecycle.findUnique({ where: lifecycleWhere });
        if (
          lifecycle?.status !== "OPEN" ||
          lifecycle.generation !== (task.generation ?? 1)
        ) {
          return { task: summarizeTask(taskFromRow(cancelledRow)), cancelled: true };
        }

        if (lifecycle.pendingTaskId === task.id) {
          await tx.mergeRequestLifecycle.update({
            where: lifecycleWhere,
            data: { pendingTaskId: null, pendingHeadSha: null },
          });
          return { task: summarizeTask(taskFromRow(cancelledRow)), cancelled: true };
        }
        if (lifecycle.activeTaskId !== task.id) {
          return { task: summarizeTask(taskFromRow(cancelledRow)), cancelled: true };
        }

        const pendingRow = lifecycle.pendingTaskId
          ? await tx.task.findUnique({ where: { id: lifecycle.pendingTaskId } })
          : null;
        const followUpTaskId = pendingRow?.status === "PENDING" &&
            (pendingRow.generation ?? 1) === lifecycle.generation
          ? pendingRow.id
          : undefined;
        const followUpHeadSha = followUpTaskId
          ? lifecycle.pendingHeadSha ?? pendingRow?.headSha ?? undefined
          : undefined;
        await tx.mergeRequestLifecycle.update({
          where: lifecycleWhere,
          data: {
            ...(followUpHeadSha ? { headSha: followUpHeadSha } : {}),
            activeTaskId: followUpTaskId ?? null,
            activeHeadSha: followUpHeadSha ?? null,
            pendingTaskId: null,
            pendingHeadSha: null,
          },
        });
        return {
          task: summarizeTask(taskFromRow(cancelledRow)),
          cancelled: true,
          followUpTaskId,
        };
      }, { isolationLevel: "Serializable" }),
    );
  }

  async listTasks(): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({ orderBy: { createdAt: "desc" } });
    return rows.map(taskFromRow);
  }

  async listTaskPage(input: ListTaskPageInput): Promise<TaskPage> {
    const filter = input.filter ?? "all";
    const filterWhere = taskFilterWhere(filter);
    // Fetch one extra row: its presence is what says whether another page
    // exists, without a second count query per scroll.
    const rows = await this.prisma.task.findMany({
      // AND, not a spread: both the filter and the cursor are OR-disjunctions,
      // and merging them into one `where` object would silently drop the
      // filter's `OR` — paging in rows the filter excludes.
      where: { AND: [filterWhere, ...(input.cursor ? [{ OR: cursorWhere(input.cursor) }] : [])] },
      // Must match the cursor's tiebreak exactly, or two tasks created in the
      // same millisecond straddle a page boundary and one is never returned.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: input.limit + 1,
    });
    const hasMore = rows.length > input.limit;
    const page = hasMore ? rows.slice(0, input.limit) : rows;
    const last = page.at(-1);
    // The tiles report the WHOLE queue, not the current page, so they are
    // grouped counts rather than anything derived from `page`.
    const statusCounts = input.skipStatusCounts ? [] : await this.taskStatusCounts();
    return {
      tasks: page.map(taskFromRow),
      ...(hasMore && last ? { nextCursor: { createdAt: last.createdAt.toISOString(), id: last.id } } : {}),
      statusCounts,
    };
  }

  async listProjectStars(gitlabUserId: number): Promise<number[]> {
    const rows = await this.prisma.projectStar.findMany({ where: { gitlabUserId }, select: { projectId: true } });
    return rows.map(({ projectId }) => projectId);
  }

  async setProjectStar(gitlabUserId: number, projectId: number, starred: boolean): Promise<void> {
    const key = { gitlabUserId, projectId };
    if (starred) await this.prisma.projectStar.createMany({ data: key, skipDuplicates: true });
    else await this.prisma.projectStar.deleteMany({ where: key });
  }

  async listTaskGroupPage(input: ListTaskGroupPageInput): Promise<TaskGroupPage> {
    const filter = input.filter ?? "all";
    // Under "all" a view task is folded into its review; under a status filter
    // it keeps its group visible (`discoversTaskGroup` in @ci-agent/shared).
    const scope: Prisma.TaskWhereInput = {
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.projectIds === undefined ? {} : { AND: [{ projectId: { in: [...input.projectIds] } }] }),
      ...(input.kind ? { groupKey: { startsWith: `${input.kind}:` } } : {}),
    };
    const rowWhere: Prisma.TaskWhereInput = filter === "all"
      ? { AND: [scope, taskFilterWhere(filter), TASK_GROUP_ROW_WHERE] }
      : { AND: [scope, taskFilterWhere(filter)] };
    // One extra group says whether another page exists. The aggregate runs
    // over every matching row, which the `(groupKey, createdAt)` index serves.
    const groupByKey = this.prisma.task.groupBy as unknown as TaskGroupKeyGroupBy;
    const buckets = await groupByKey.call(this.prisma.task, {
      by: ["groupKey"],
      _count: { _all: true },
      _max: { createdAt: true },
      where: rowWhere,
      ...(input.cursor ? { having: groupCursorHaving(input.cursor) } : {}),
      // Must match the cursor's tiebreak, or two groups whose newest tasks
      // share a millisecond straddle a page boundary and one is never sent.
      orderBy: [{ _max: { createdAt: "desc" } }, { groupKey: "desc" }],
      take: input.limit + 1,
    });
    const hasMore = buckets.length > input.limit;
    const page = (hasMore ? buckets.slice(0, input.limit) : buckets)
      .filter((bucket): bucket is { groupKey: string; _count: { _all: number }; _max: { createdAt: Date } } =>
        bucket.groupKey !== null && bucket._max.createdAt !== null);
    // Each group's newest matching task in one read: its createdAt is the
    // aggregate just computed, so the lookup is an index hit per group.
    const singleObjectKeys = page
      .filter((bucket) => bucket._count._all === 1 && /^(mr|issue):/.test(bucket.groupKey))
      .map((bucket) => bucket.groupKey);
    // Under "all" an extra public view task is displayed even if its parent
    // was deleted. Under a status filter the same presence is only a hint:
    // the detail read resolves the owner before attaching non-matching views.
    const [latestRows, viewBuckets] = await Promise.all([
      page.length === 0 ? [] : this.prisma.task.findMany({
        where: {
          AND: [
            rowWhere,
            { OR: page.map((bucket) => ({ groupKey: bucket.groupKey, createdAt: bucket._max.createdAt })) },
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      }),
      singleObjectKeys.length === 0 ? [] : groupByKey.call(this.prisma.task, {
        by: ["groupKey"],
        _count: { _all: true },
        _max: { createdAt: true },
        where: { AND: [scope, {
          groupKey: { in: singleObjectKeys },
          privateReviewQuestion: false,
          trigger: { in: [...REVIEW_VIEW_CHILD_TRIGGERS] },
        }] },
        orderBy: [{ groupKey: "desc" }],
      }),
    ]);
    const viewCountsByKey = new Map(viewBuckets.map(({ groupKey, _count }) => [groupKey, _count._all]));
    const singleObjects = new Set(singleObjectKeys);
    const latestByKey = new Map<string, PrismaTaskRow>();
    for (const row of latestRows) {
      if (row.groupKey && !latestByKey.has(row.groupKey)) {
        latestByKey.set(row.groupKey, row);
      }
    }
    const groups = page.flatMap((bucket) => {
      const latest = latestByKey.get(bucket.groupKey);
      // Absent only if the task was deleted between the two reads.
      if (!latest) return [];
      const summary = summarizeTaskGroup(bucket.groupKey, [taskFromRow(latest)], bucket._count._all);
      if (singleObjects.has(bucket.groupKey)) {
        const viewCount = viewCountsByKey.get(bucket.groupKey) ?? 0;
        const additional = viewCount > (REVIEW_VIEW_CHILD_TRIGGERS.some((trigger) => trigger === latest.trigger) ? 1 : 0);
        if (!additional) summary.expandable = false;
        else if (filter === "all") summary.expandable = true;
      }
      return [summary];
    });
    const last = page.at(-1);
    return {
      groups,
      ...(hasMore && last
        ? { nextCursor: { lastActivityAt: last._max.createdAt.toISOString(), key: last.groupKey } }
        : {}),
      statusCounts: input.skipStatusCounts ? [] : await this.taskStatusCounts(TASK_GROUP_ROW_WHERE, scope),
    };
  }

  async listTaskGroupTasks(groupKey: string): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({
      where: { groupKey, privateReviewQuestion: false },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return rows.map(taskFromRow);
  }

  private async taskStatusCounts(allRows: Prisma.TaskWhereInput = {}, scope: Prisma.TaskWhereInput = {}): Promise<TaskProjectStatusCounts[]> {
    // Grouped by project so the endpoint can sum only the projects the caller
    // can read. Five grouped counts rather than one scan per filter per
    // project; each is served by the `(status, createdAt)` index.
    // "All" counts group rows only. The status tiles include view tasks,
    // which appear on their own under a status filter.
    const scoped = (filter: TaskQueueFilter): Prisma.TaskWhereInput => ({ AND: [scope, taskFilterWhere(filter)] });
    const [all, running, blocked, failed, completed] = await Promise.all([
      this.prisma.task.groupBy({ by: ["projectId"], _count: { _all: true }, where: { AND: [allRows, scope, { privateReviewQuestion: false }] } }),
      this.prisma.task.groupBy({ by: ["projectId"], _count: { _all: true }, where: scoped("running") }),
      this.prisma.task.groupBy({ by: ["projectId"], _count: { _all: true }, where: scoped("blocked") }),
      this.prisma.task.groupBy({ by: ["projectId"], _count: { _all: true }, where: scoped("failed") }),
      this.prisma.task.groupBy({ by: ["projectId"], _count: { _all: true }, where: scoped("completed") }),
    ]);
    const byProject = new Map<number, TaskProjectStatusCounts>();
    const merge = (
      groups: Array<{ projectId: number; _count: { _all: number } }>,
      key: keyof Omit<TaskProjectStatusCounts, "projectId">,
    ) => {
      for (const group of groups) {
        const counts = byProject.get(group.projectId)
          ?? { projectId: group.projectId, all: 0, running: 0, blocked: 0, failed: 0, completed: 0 };
        counts[key] = group._count._all;
        byProject.set(group.projectId, counts);
      }
    };
    merge(all, "all");
    merge(running, "running");
    merge(blocked, "blocked");
    merge(failed, "failed");
    merge(completed, "completed");
    return [...byProject.values()];
  }

  async listTasksAwaitingActorOAuth(gitlabUserId: number): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({
      where: { status: "PENDING", awaitingActorOauthUserId: gitlabUserId },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(taskFromRow);
  }

  async findTaskByDedupeKey(dedupeKey: string): Promise<Task | undefined> {
    const row = await this.prisma.task.findFirst({ where: { dedupeKey }, orderBy: { createdAt: "desc" } });
    return row ? taskFromRow(row) : undefined;
  }

  async isBrowserRecordingPending(taskId: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ pending: boolean }[]>(Prisma.sql`
      SELECT true AS pending FROM "Task" task
      JOIN "SubstrateReviewReceipt" receipt ON receipt."runId" = task."substrateReviewRunId"
        AND receipt."taskId" = task.id AND receipt."targetSha" = task."headSha"
      JOIN "SubstrateActorRun" run ON run."runId" = receipt."runId"
        AND run."taskId" = task.id AND run."targetSha" = task."headSha"
      WHERE task.id = ${taskId} AND ${cancelledUpload}`);
    return rows.length > 0;
  }

  async getTask(id: string): Promise<Task | undefined> {
    const row = await this.prisma.task.findUnique({ where: { id } });
    return row ? taskFromRow(row) : undefined;
  }

  async listTasksByIds(ids: readonly string[]): Promise<Task[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const rows = await this.prisma.task.findMany({ where: { id: { in: unique } } });
    return rows.map(taskFromRow);
  }

  async updateTask(id: string, patch: UpdateTaskPatch): Promise<Task> {
    const data = taskPatchData(patch);
    const row = await this.prisma.task.update({ where: { id }, data });
    return taskFromRow(row);
  }

  private async cancelRunningTask(id: string, patch: UpdateTaskPatch, runOwner?: string) {
    const result = await this.prisma.$transaction(async tx => {
      await reserveBrowserSeal(tx, id, runOwner);
      // Serialize with PREPARING -> EXECUTING and preserve concurrent payload changes.
      const [slot] = await tx.$queryRaw<Array<{ runOwner: string; runClaimUntil: Date; workerPhase: Task["workerPhase"]; payloadJson: Prisma.JsonValue }>>(Prisma.sql`
        SELECT "runOwner", "runClaimUntil", "workerPhase", "payloadJson" FROM "Task"
        WHERE id = ${id} AND status = 'RUNNING' AND "runOwner" LIKE ${LIMITED_RUN_PREFIX + "%"}
          AND "runClaimUntil" IS NOT NULL FOR UPDATE`);
      return tx.task.updateMany({ where: { id, status: "RUNNING", runOwner },
        data: taskPatchData({ ...patch, runOwner: undefined, runClaimUntil: undefined, workerPhase: undefined,
          ...(slot && projectStopPatch({ id, status: "RUNNING", workerPhase: slot.workerPhase, runOwner: slot.runOwner,
            runClaimUntil: slot.runClaimUntil.toISOString(), payload: patch.payload ?? slot.payloadJson })) }) });
    });
    return result.count ? this.getTask(id) : undefined;
  }

  async updateTaskIfStatus(id: string, status: Task["status"], patch: UpdateTaskPatch): Promise<Task | undefined> {
    if (status === "RUNNING" && patch.status === "CANCELLED") return this.cancelRunningTask(id, patch);
    const result = await this.prisma.task.updateMany({
      where: { id, status },
      data: taskPatchData(patch),
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getTask(id);
  }

  async setTaskPayloadKeyIfStatus(input: SetTaskPayloadKeyIfStatusInput): Promise<Task | undefined> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const owner = input.liveRunOwner ?? input.runOwner;
        let now: Date | undefined;
        if (input.liveRunOwner !== undefined) {
          await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${input.id} FOR UPDATE`);
          now = await databaseClock(tx);
        }
        const row = await tx.task.findFirst({ where: { id: input.id, status: input.status,
          ...(owner !== undefined ? { runOwner: owner } : {}), ...(now ? { runClaimUntil: { gt: now } } : {}) } });
        if (!row) {
          return undefined;
        }
        // Re-read inside the transaction: the payload merged by a concurrent
        // writer between the caller's read and this write must survive.
        const current = row.payloadJson;
        const payload = current && typeof current === "object" && !Array.isArray(current)
          ? current as Record<string, unknown>
          : {};
        if (input.ifAbsent && Object.hasOwn(payload, input.key)) return;
        if (input.retireApprovedExecution) {
          const intent = input.retireApprovedExecution;
          if (!input.liveRunOwner || row.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || !intent.serverPublishedMr
            || payload.mrPublication || !isDeepStrictEqual(row.dockerRetainedExecutionJson, intent)) return;
        }
        const updated = await tx.task.update({
          where: { id: input.id },
          data: { ...taskPatchData({ payload: { ...payload, [input.key]: input.value } }),
            ...(input.retireApprovedExecution && { dockerRetainedExecutionJson: Prisma.DbNull, workerPhase: "PREPARING" as const }) },
        });
        return taskFromRow(updated);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async updateTaskIfStatusAndRunOwner(
    id: string,
    status: Task["status"],
    runOwner: string,
    patch: UpdateTaskPatch,
  ): Promise<Task | undefined> {
    if (status === "RUNNING" && patch.status === "CANCELLED") return this.cancelRunningTask(id, patch, runOwner);
    const result = await this.prisma.task.updateMany({
      where: { id, status, runOwner },
      data: taskPatchData(patch),
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getTask(id);
  }

  async recordDockerRetainedExecution(input: import("./store.ts").DockerRetainedExecutionIntent): Promise<boolean> {
    if (!this.prisma.$executeRaw) return false;
    const intent = JSON.stringify(input);
    const approved = input.serverPublishedMr === true;
    const updated = await this.prisma.$executeRaw`UPDATE "Task" SET "dockerRetainedExecutionJson" = ${intent}::jsonb,
        "payloadJson" = CASE WHEN ${approved} THEN jsonb_set("payloadJson", '{mrImplementation}', ${intent}::jsonb) ELSE "payloadJson" END
      WHERE id = ${input.taskId} AND status = 'RUNNING' AND "workerPhase" = 'EXECUTING'
        AND "runOwner" = ${input.runOwner} AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND (NOT ${approved} OR trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION')
        AND "containerId" = ${input.containerName} AND "workspacePath" = ${input.workspacePath} AND "headSha" = ${input.headSha}
        AND "runnerExecutionJson" IS NULL
        AND ("dockerRetainedExecutionJson" IS NULL OR "dockerRetainedExecutionJson" = ${intent}::jsonb)`;
    return updated === 1;
  }

  async claimStatusNoteCreation(id: string, reportClaim?: import("./store.ts").StatusNoteReportClaim): Promise<Task | undefined> {
    const result = await this.prisma.task.updateMany({
      where: {
        id,
        statusNoteId: null,
        ...(reportClaim ? {
          reportStatus: "SENDING",
          reportAttempts: reportClaim.reportAttempts,
          nextReportAt: new Date(reportClaim.nextReportAt),
          OR: [
            { status: { in: ["COMPLETED", "COMPLETED_WITH_POLICY_VIOLATION"] },
              OR: [{ statusNoteState: null }, { statusNoteState: "RETRYABLE" }] },
            { status: { in: [...REPORT_FAILURE_STATUSES] }, statusNoteState: "RETRYABLE" },
          ],
        } : {
          status: { in: ["PENDING", "RUNNING"] },
          statusNoteState: null,
        }),
      },
      data: taskPatchData({ statusNoteState: "CREATING" }),
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getTask(id);
  }

  async checkpointRunnerExecution(input: CheckpointRunnerExecutionInput): Promise<Task | undefined> {
    return this.withSerializableRetry(() => this.prisma.$transaction(async (tx) => {
      const row = await tx.task.findUnique({ where: { id: input.taskId } });
      if (!row || row.status !== (input.cleanupStatus ?? "RUNNING") || row.runOwner !== input.runOwner ||
          !row.runClaimUntil || row.runClaimUntil <= await databaseClock(tx)) return undefined;
      const task = taskFromRow(row);
      if ((task.runnerExecution?.revision ?? -1) !== input.expectedRevision) return undefined;
      assertRunnerCleanupCheckpoint(task, input);
      assertRunnerExecutionCheckpoint(task.runnerExecution, input.checkpoint);
      assertPreparedRunnerWorkspace(task, input);
      const updated = await tx.task.update({ where: { id: row.id }, data: {
        runnerExecutionJson: input.checkpoint as unknown as Prisma.InputJsonValue,
        ...input.preparedWorkspace,
      } });
      const logs = [];
      for (const log of input.logs ?? []) logs.push(await tx.agentLog.create({ data: { taskId: row.id, ...log } }));
      await ingestPrismaTokenUsage(tx, row, logs);
      if (!(row.runClaimUntil > await databaseClock(tx))) throw new Error("Worker lease expired before execution checkpoint commit");
      return taskFromRow(updated);
    }, { isolationLevel: "Serializable" }));
  }

  async claimProcessTask(input: ClaimProcessTaskInput): Promise<Task | undefined> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const row = await tx.task.findUnique({ where: { id: input.taskId } });
        if (!row || !isClaimableForProcessRow(row, input.now)) {
          return undefined;
        }
        const route = processClaimRoute(input, row, row.payloadJson);
        if (!route) return undefined;
        const capacity = input.projectCapacity;
        if (capacity && row.status === "PENDING") {
          // Count and claim share a Serializable transaction across server
          // processes. A stale owner must reconcile before its run frees a slot.
          if (await runningProjectTasks(tx, row.projectId, capacity, Date.parse(input.now)) >= capacity.limit) {
            await tx.task.update({ where: { id: row.id },
              data: taskPatchData(projectCapacityDelay(row.id, row.payloadJson, capacity)) });
            return undefined;
          }
        }
        const lifecycle = input.substrateReview && row.containerId && row.mergeRequestIid !== null && row.dockerRetainedExecutionJson === null
          ? await tx.mergeRequestLifecycle.findUnique({ where: { projectId_mergeRequestIid: {
            projectId: row.projectId, mergeRequestIid: row.mergeRequestIid,
          } } })
          : undefined;
        const claimed = await tx.task.update({
          where: { id: input.taskId },
          data: taskPatchData({
            ...route,
            ...(lifecycle && nativeMrClaimWorkspace(taskFromRow(row), lifecycleFromRow(lifecycle))),
            status: "RUNNING",
            startedAt: optionalIso(row.startedAt) ?? input.now,
            runOwner: input.runOwner,
            runClaimUntil: input.claimUntil,
            workerPhase: input.preserveDockerRetainedPhase && (row.dockerRetainedExecutionJson !== null ||
              (row.status === "RUNNING" && row.workerPhase === "EXECUTING" && row.containerId)) ? "EXECUTING" : input.workerPhase,
          }),
        });
        return taskFromRow(claimed);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async projectSlotActors(taskIds: string[]): Promise<Map<string, Date | null>> {
    const actors = await this.prisma.$queryRaw<Array<{ id: string; releasedAt: Date | null }>>(Prisma.sql`
      SELECT t.id, CASE WHEN r.state = 'released' THEN r."updatedAt" END AS "releasedAt"
      FROM "Task" t JOIN "SubstrateActorRun" r ON r."taskId" = t.id AND r."runId" = t."substrateReviewRunId"
      WHERE t.id IN (${Prisma.join(taskIds)}) AND r."sessionId" IS NULL`);
    return new Map(actors.map(actor => [actor.id, actor.releasedAt]));
  }

  async releaseProjectSlot(taskId: string, runOwner: string, now: Date): Promise<string | undefined> {
    // Normal writeback may have cleared runOwner. Cancellation revokes it
    // immediately and always requires the matching stopping owner instead.
    const [next] = await this.prisma.$queryRaw<Array<{ id: string | null; runId: string | null }>>(Prisma.sql`
      WITH stopped AS (
        UPDATE "Task" SET "payloadJson" = jsonb_set("payloadJson" #- '{projectCapacityWait,stoppingOwner}',
          '{projectCapacityWait,workerSettledAt}', to_jsonb(${now.getTime()}::bigint))
        WHERE id = ${taskId} AND status = 'CANCELLED'
          AND "payloadJson"#>>'{projectCapacityWait,stoppingOwner}' = ${runOwner}
        RETURNING "projectId", "substrateReviewRunId"
      ), released AS (
        SELECT "projectId" FROM stopped WHERE "substrateReviewRunId" IS NULL
        UNION ALL
        SELECT "projectId" FROM "Task" WHERE id = ${taskId} AND ("runOwner" IS NULL OR "runOwner" = ${runOwner})
          AND status::text IN ('COMPLETED', 'COMPLETED_WITH_POLICY_VIOLATION', ${Prisma.join(REPORT_FAILURE_STATUSES)})
      ), advanced AS (${advanceProjectWaiter(now)})
      SELECT (SELECT id FROM advanced) AS id, (SELECT "substrateReviewRunId" FROM stopped) AS "runId"`);
    // Both observers check after committing their own exit. The last one sees
    // both facts, even when the Worker and the reaper use different servers.
    return next?.runId ? this.releaseActorProjectSlot(taskId, next.runId, now) : next?.id ?? undefined;
  }

  async releaseActorProjectSlot(taskId: string, runId: string, now: Date): Promise<string | undefined> {
    const [next] = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH released AS (
        UPDATE "Task" t SET "payloadJson" = jsonb_set("payloadJson", '{projectCapacityWait,actorHandoff}', 'true'::jsonb)
        WHERE t.id = ${taskId} AND t.status = 'CANCELLED' AND t."substrateReviewRunId" = ${runId}
          AND t."payloadJson"#>>'{projectCapacityWait,workerSettledAt}' IS NOT NULL
          AND t."payloadJson"#>>'{projectCapacityWait,actorHandoff}' IS NULL
          AND t."payloadJson"#>'{projectCapacityWait,stoppingUntil}' > to_jsonb(${now.getTime()}::bigint)
          AND NOT EXISTS (SELECT 1 FROM "SubstrateActorRun" r WHERE r."taskId" = t.id AND r."runId" = ${runId}
            AND r."sessionId" IS NULL AND r.state <> 'released')
        RETURNING "projectId"
      ) ${advanceProjectWaiter(now)}`);
    return next?.id;
  }

  async listRecoverableProcessTasks(now: string): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({
      where: {
        status: { in: ["PENDING", "RUNNING"] },
      },
      orderBy: { createdAt: "asc" },
    });
    const expiredRunning = rows
      .filter((row) => isExpiredRunningProcessRow(row, now))
      .filter((row) => !isSessionCommandTrigger(row.trigger))
      .sort(compareRecoverableRunningRows);
    const pending = rows.filter((row) => row.status === "PENDING" && !isSessionCommandTrigger(row.trigger));
    return [...expiredRunning, ...pending].map(taskFromRow);
  }

  async listUnfinishedTasks(): Promise<Task[]> {
    // The same [status, createdAt] index the recovery query above uses.
    const rows = await this.prisma.task.findMany({ where: { status: { in: ["PENDING", "RUNNING"] } }, orderBy: { createdAt: "asc" } });
    return rows.map(taskFromRow);
  }

  async listRecoverableReportTasks(): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({
      where: {
        OR: [
          { reportStatus: { in: [...RECOVERABLE_REPORT_STATUSES] } },
          {
            status: { in: [...TERMINAL_TASK_STATUSES] },
            reportStatus: null,
            OR: [
              { statusNoteId: { not: null } },
              { statusNoteState: "CREATING" },
            ],
          },
        ],
      },
      orderBy: [
        { nextReportAt: { sort: "asc", nulls: "first" } },
        { createdAt: "asc" },
      ],
    });
    return rows.map(taskFromRow);
  }

  async claimReportRetry(
    id: string,
    reportAttempts: number,
    nextReportAt: string,
    claimUntil: string,
  ): Promise<Task | undefined> {
    const reportClaimWhere = nextReportAt === ""
      ? { reportStatus: "PENDING" as const, nextReportAt: null }
      : { reportStatus: { in: ["RETRY_SCHEDULED", "SENDING"] }, nextReportAt: new Date(nextReportAt) };
    const result = await this.prisma.task.updateMany({
      where: {
        id,
        ...reportAttemptsMatchWhere(reportAttempts),
        ...reportClaimWhere,
      },
      data: taskPatchData({
        reportStatus: "SENDING",
        nextReportAt: claimUntil,
        lastReportError: "report send in progress",
      }),
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getTask(id);
  }

  async updateTaskIfReportState(input: UpdateTaskIfReportStateInput): Promise<Task | undefined> {
    const update = {
      where: {
        id: input.id,
        reportStatus: input.reportStatus,
        nextReportAt: input.nextReportAt ? new Date(input.nextReportAt) : null,
        ...reportAttemptsMatchWhere(input.reportAttempts),
      },
      data: taskPatchData(input.patch),
    };
    const { reportStatus } = input.patch;
    const settles = input.cleanupRetainedDockerReviewTranscript &&
      (reportStatus === "REPORTED" || reportStatus === "SUPPRESSED" || reportStatus === "FAILED_FINAL");
    const result = await this.prisma.task.updateMany(settles ? {
      ...update, where: { ...update.where, dockerRetainedReviewTranscript: { is: null } },
    } : update);
    if (result.count) return this.getTask(input.id);
    if (!settles) return undefined;

    // Only settle a present transcript in the same transaction as its report claim.
    const withTranscript = { ...update.where, dockerRetainedReviewTranscript: { isNot: null } };
    if (!await this.prisma.task.findFirst({ where: withTranscript, select: { id: true } })) return undefined;
    const settled = await this.withSerializableRetry(() => this.prisma.$transaction(async tx => {
      const result = await tx.task.updateMany({ ...update, where: withTranscript });
      if (!result.count) return false;
      await tx.$queryRaw`DELETE FROM "DockerRetainedReviewTranscript" WHERE "taskId" = ${input.id} RETURNING "taskId"`;
      return true;
    }, { isolationLevel: "Serializable" }));
    return settled ? this.getTask(input.id) : undefined;
  }

  async appendPendingMergeRequestAutoFixSource(
    input: AppendPendingMergeRequestAutoFixSourceInput,
  ): Promise<Task | undefined> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const row = await tx.task.findFirst({
          where: {
            projectId: input.projectId,
            mergeRequestIid: input.mergeRequestIid,
            trigger: { in: ["MR_AUTO_FIX", "MR_FIX_PLAN"] },
            status: "PENDING",
            headSha: input.headSha,
            dedupeKey: { endsWith: `:${input.dedupeSuffix}` },
          },
          orderBy: { createdAt: "asc" },
        });
        if (!row) {
          return undefined;
        }
        const updated = await tx.task.update({
          where: { id: row.id },
          data: taskPatchData({
            payload: aggregateAutoFixPayload(row.payloadJson, input),
            processAfter: input.processAfter,
          }),
        });
        return taskFromRow(updated);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async updateTaskIfStatusAndMergeRequestLifecycleNotClosed(
    id: string,
    status: Task["status"],
    projectId: number,
    mergeRequestIid: number,
    patch: UpdateTaskPatch,
  ): Promise<Task | undefined> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const [task, lifecycle] = await Promise.all([
          tx.task.findUnique({ where: { id } }),
          tx.mergeRequestLifecycle.findUnique({
            where: { projectId_mergeRequestIid: { projectId, mergeRequestIid } },
          }),
        ]);
        if (!task || task.status !== status || lifecycle?.status === "CLOSED") {
          return undefined;
        }
        const row = await tx.task.update({
          where: { id },
          data: taskPatchData(patch),
        });
        return taskFromRow(row);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async pendingTasks(): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(taskFromRow);
  }

  async listMergeRequestSourceProjectIds(projectId: number, mergeRequestIids: number[]): Promise<Map<number, Array<number | null>>> {
    const result = new Map<number, Array<number | null>>();
    if (mergeRequestIids.length === 0) return result;
    // One query over the (projectId, mergeRequestIid) rows; distinct keeps it to
    // one row per MR and source project rather than one per task.
    const rows = await this.prisma.task.findMany({
      where: { projectId, mergeRequestIid: { in: mergeRequestIids }, privateReviewQuestion: false },
      select: { mergeRequestIid: true, sourceProjectId: true },
      distinct: ["mergeRequestIid", "sourceProjectId"],
    });
    for (const row of rows) {
      if (row.mergeRequestIid === null) continue;
      const ids = result.get(row.mergeRequestIid) ?? [];
      ids.push(row.sourceProjectId);
      result.set(row.mergeRequestIid, ids);
    }
    return result;
  }

  async hasAutomaticMergeRequestReviewTask(projectId: number, mergeRequestIid: number): Promise<boolean> {
    const row = await this.prisma.task.findFirst({
      where: { projectId, mergeRequestIid, trigger: { in: ["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW"] } },
      select: { id: true },
    });
    return row !== null;
  }

  async listActiveMergeRequestTasks(projectId: number, mergeRequestIid: number, options?: { includePrivate?: boolean }): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({
      where: {
        projectId,
        ...(options?.includePrivate ? {} : { privateReviewQuestion: false }),
        mergeRequestIid,
        status: { in: ["PENDING", "RUNNING"] },
      },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(taskFromRow);
  }

  async listActiveMergeRequestPlanTasks(
    projectId: number,
    mergeRequestIid: number,
    headSha?: string,
    generation?: number,
  ): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({
      where: {
        projectId,
        mergeRequestIid,
        ...(headSha !== undefined ? { headSha } : {}),
        ...(generation !== undefined ? { generation } : {}),
        trigger: { in: ["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED"] },
        status: { in: ["PENDING", "RUNNING"] },
      },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(taskFromRow);
  }

  async getLatestMergeRequestNoPlanTask(
    projectId: number,
    mergeRequestIid: number,
    headSha: string,
    generation: number,
  ): Promise<Task | undefined> {
    const rows = await this.prisma.task.findMany({
      where: {
        projectId,
        mergeRequestIid,
        headSha,
        ...taskGenerationWhere(generation),
        trigger: { in: ["SLASH_FIX", "SLASH_BATCH"] },
      },
      orderBy: { createdAt: "desc" },
      take: NO_PLAN_COMMAND_LIMIT,
    });
    return rows.map(taskFromRow).find(isNoPlanTask);
  }

  async listActiveIssuePlanTasks(projectId: number, issueIid: number): Promise<Task[]> {
    const rows = await this.prisma.task.findMany({
      where: {
        projectId,
        issueIid,
        trigger: { in: ["ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED"] },
        status: { in: ["PENDING", "RUNNING"] },
      },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(taskFromRow);
  }

  async getLatestIssueContextTask(projectId: number, issueIid: number, options?: { finishedOnly?: boolean }): Promise<Task | undefined> {
    const row = await this.prisma.task.findFirst({
      where: {
        projectId,
        issueIid,
        ...(options?.finishedOnly ? { status: { notIn: ["PENDING", "RUNNING"] as PrismaTaskModel["status"][] } } : {}),
        trigger: { in: ["ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "ISSUE_PLANNED_IMPLEMENTATION"] },
      },
      orderBy: { createdAt: "desc" },
    });
    return row ? taskFromRow(row) : undefined;
  }

  async getLatestMergeRequestContextTask(
    projectId: number,
    mergeRequestIid: number,
    _headSha?: string,
    generation?: number,
  ): Promise<LatestMergeRequestContextTask | undefined> {
    const currentRow = await this.prisma.task.findFirst({
      where: {
        projectId,
        mergeRequestIid,
        ...(generation !== undefined ? { generation } : {}),
        trigger: {
          in: [
            "MR_FIX_PLAN",
            "MR_FIX_PLAN_REVISED",
            "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
            "MR_AUTO_FIX",
            "MR_REVIEW_FOLLOWUP",
            "CI_REBASE",
            "CI_COMMITS",
            "SLASH_FIX",
            "SLASH_BATCH",
          ],
        },
      },
      orderBy: { createdAt: "desc" },
    });
    if (currentRow) {
      return { task: taskFromRow(currentRow), staleLifecycleReference: false };
    }
    const fallbackRow = await this.prisma.task.findFirst({
      where: {
        projectId,
        mergeRequestIid,
        trigger: {
          in: [
            "MR_FIX_PLAN",
            "MR_FIX_PLAN_REVISED",
            "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
            "MR_AUTO_FIX",
            "MR_REVIEW_FOLLOWUP",
            "CI_REBASE",
            "CI_COMMITS",
            "SLASH_FIX",
            "SLASH_BATCH",
          ],
        },
      },
      orderBy: { createdAt: "desc" },
    });
    return fallbackRow
      ? { task: taskFromRow(fallbackRow), staleLifecycleReference: generation !== undefined && fallbackRow.generation !== generation }
      : undefined;
  }

  async getLatestStartedMergeRequestTask(projectId: number, mergeRequestIid: number): Promise<Task | undefined> {
    const row = await this.prisma.task.findFirst({
      where: { projectId, mergeRequestIid, startedAt: { not: null }, trigger: { in: [...MERGE_REQUEST_SESSION_SOURCE_TRIGGERS] } },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
    });
    return row ? taskFromRow(row) : undefined;
  }

  async findSubstrateMergeRequestSessionSource(projectId: number, mergeRequestIid: number, headSha: string, generation: number): Promise<Task | undefined> {
    const generationFilter = generation === 1
      ? Prisma.sql`(task.generation = 1 OR task.generation IS NULL)`
      : Prisma.sql`task.generation = ${generation}`;
    const rows = await this.prisma.$queryRaw<PrismaTaskRow[]>(Prisma.sql`
      SELECT task.* FROM "Task" task
      WHERE task."projectId" = ${projectId} AND task."mergeRequestIid" = ${mergeRequestIid}
        AND task."headSha" = ${headSha} AND task.status = 'COMPLETED' AND task.agent = 'codex'
        AND task."startedAt" IS NOT NULL AND ${generationFilter}
        AND EXISTS (${selectedCompletedReviewReceipt(Prisma.sql`task.id`, Prisma.sql`task."substrateReviewRunId"`, headSha)})
      ORDER BY task."startedAt" DESC, task.id DESC
    `);
    return rows.map(taskFromRow).find(isSubstrateSessionSource);
  }

  async createContextClearMarker(input: CreateContextClearMarkerInput): Promise<ContextClearMarker> {
    const row = await this.prisma.contextClearMarker.create({
      data: contextClearMarkerCreateData(input),
    });
    return contextClearMarkerFromRow(row);
  }

  async getLatestContextClearMarker(input: GetLatestContextClearMarkerInput): Promise<ContextClearMarker | undefined> {
    const row = await this.prisma.contextClearMarker.findFirst({
      where: {
        projectId: input.projectId,
        ...(input.mergeRequestIid !== undefined ? { mergeRequestIid: input.mergeRequestIid } : {}),
        ...(input.issueIid !== undefined ? { issueIid: input.issueIid } : {}),
        scope: { in: ["all", input.scope] },
      },
      orderBy: { createdAt: "desc" },
    });
    return row ? contextClearMarkerFromRow(row) : undefined;
  }

  async addLog(taskId: string, stream: AgentLog["stream"], message: string, usage?: TokenUsageCredential): Promise<AgentLog> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const task = await tx.task.findUnique({ where: { id: taskId } });
        if (!task) {
          throw new Error(`Task not found: ${taskId}`);
        }
        const row = await tx.agentLog.create({ data: { taskId, stream, message } });
        await ingestPrismaTokenUsage(tx, task, [row], usage);
        return logFromRow(row);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async getLogs(taskId: string, options?: { operatorDetail: boolean }): Promise<AgentLog[]> {
    const rows = await this.prisma.agentLog.findMany({
      where: { taskId },
      // Insertion order, not wall-clock. The runner splits one JSON frame
      // across consecutive addLog calls and reassembly depends on their
      // order, but `timestamp` is TIMESTAMP(3): two rows written in the same
      // millisecond tie, and resolving that tie backwards concatenates the
      // halves in reverse — reproducing the malformed-JSON corruption the
      // reassembly exists to prevent.
      orderBy: [{ sequence: "asc" }, { timestamp: "asc" }],
    });
    return rows.map(row => logFromRow(options?.operatorDetail && row.operatorMessage
      ? { ...row, message: row.operatorMessage } : row));
  }

  getRetainedDockerReviewReportLogs(task: Pick<Task, "id" | "generation" | "headSha">): Promise<AgentLog[] | undefined> {
    return readRetainedReviewTranscript(this.prisma, task);
  }

  async getLogPage(taskId: string, input: GetLogPageInput = {}): Promise<TaskLogPage> {
    const { after, limit } = normalizeLogPageInput(input);
    const rows = await this.prisma.agentLog.findMany({
      where: { taskId, sequence: { gt: BigInt(after) } },
      orderBy: [{ sequence: "asc" }],
      take: limit + 1,
    });
    const logs = rows.slice(0, limit).map((row) => ({ ...logFromRow(row), sequence: row.sequence.toString() }));
    return { logs, cursor: logs.at(-1)?.sequence ?? after, hasMore: rows.length > limit };
  }

  async hasCodexUsageReceipt(receipt: CodexUsageReceipt): Promise<boolean> {
    const { task, source, credentialId, gateway, target, boundTaskId } = receipt;
    const actor = task.triggerActor?.gitlabUserId;
    if (!actor) return false;
    // Match the exact prefix of the selected rollout. Neither the latest task
    // on the MR nor the largest count on a sibling branch is authoritative.
    const counters = codexReceiptCounters(receipt).map(totals =>
      Prisma.sql`s."stateJson" @> ${JSON.stringify({ previousBySource: [{ source, totals }] })}::jsonb`);
    const [match] = await this.prisma.$queryRaw<{ found: boolean }[]>(Prisma.sql`
      SELECT EXISTS (
        SELECT 1 FROM "Task" t JOIN "TokenUsageIngestState" s ON s."taskId" = t.id
        WHERE t.id <> ${task.id} AND NOT t."privateReviewQuestion" AND t.agent = 'codex'
          AND t."projectId" = ${task.project.id}
          AND t."mergeRequestIid" IS NOT DISTINCT FROM ${task.mergeRequest?.iid ?? null}::integer
          AND t."issueIid" IS NOT DISTINCT FROM ${task.issue?.iid ?? null}::integer
          AND COALESCE(t.generation, 1) = ${task.generation ?? 1}
          AND t."triggerActorJson"->>'gitlabUserId' = ${String(actor)}
          AND t."payloadJson"->'providerResolved'->>'credentialId' = ${credentialId}
          AND t."payloadJson"->'providerResolved'->>'gateway' IS NOT DISTINCT FROM ${gateway ?? null}::text
          AND (t.id = ${boundTaskId} OR t."payloadJson"->'runnerContextReuse'->>'target' = ${target})
          AND (${Prisma.join(counters, " OR ")})
          AND EXISTS (SELECT FROM "TokenUsageEvent" e WHERE e."taskId" = t.id AND e.source = ${source})
      ) AS found`);
    return match?.found === true;
  }

  async recordPlanQuestionUsage(usage: PlanQuestionUsage): Promise<void> {
    await this.prisma.tokenUsageEvent.createMany({ data: planQuestionUsageEvent(usage), skipDuplicates: true });
  }

  async listTokenUsageEvents(startAt: string, endAt: string, filter: TokenUsageEventFilter = {}): Promise<TokenUsageEvent[]> {
    const start = new Date(startAt), end = new Date(endAt);
    if (filter.credentialId !== undefined) {
      // Scope by ledger time. A task may have launched on an earlier day, and several
      // launches for the same credential must still match each usage event only once.
      const rows = await this.prisma.$queryRaw<PrismaTokenUsageEventRow[]>(Prisma.sql`
        SELECT e.* FROM "TokenUsageEvent" e
        WHERE e."timestamp" BETWEEN ${start} AND ${end}
          ${filter.projectId === undefined ? Prisma.empty : Prisma.sql`AND e."projectId" = ${filter.projectId}`}
          AND (e."credentialId" = ${filter.credentialId} OR (e."credentialId" IS NULL AND EXISTS (
            SELECT 1 FROM "AuditEvent" a
            WHERE a."taskId" = e."taskId" AND a."projectId" = e."projectId"
              AND a.action = 'credential_used' AND a."credentialId" = ${filter.credentialId}
          )))
        ORDER BY e."timestamp", e.id`);
      return rows.map(row => tokenUsageEventFromRow(row, true));
    }
    const rows = await this.prisma.tokenUsageEvent.findMany({
      where: {
        ...executionUsage,
        timestamp: { gte: start, lte: end },
        ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      },
      orderBy: [{ timestamp: "asc" }, { id: "asc" }],
    });
    return rows.map(row => tokenUsageEventFromRow(row, false));
  }

  async listTaskUsageSamples(projectId: number, taskId: string) {
    const rows = await this.prisma.tokenUsageEvent.findMany({
      where: { ...executionUsage, projectId, taskId },
      orderBy: [{ timestamp: "asc" }, { id: "asc" }],
    });
    return rows.map(row => taskUsageSample(tokenUsageEventFromRow(row, false)));
  }

  async listUsageActorNames(gitlabUserIds: number[]): Promise<Map<number, string>> {
    const users = await this.prisma.gitLabUserCredential.findMany({
      where: { gitlabUserId: { in: gitlabUserIds } },
      select: { gitlabUserId: true, username: true },
    });
    return new Map(users.map(({ gitlabUserId, username }) => [gitlabUserId, username]));
  }

  async backfillTokenUsage(): Promise<number> {
    let inserted = 0;
    // Token ingestion happens inline on every addLog, so any task that received
    // logs after this feature shipped already has a TokenUsageIngestState row.
    // Only tasks with no state row can still be missing events, so restrict the
    // (otherwise unbounded, per-task-N+1) backfill to those — it converges once
    // and stops re-scanning full history on every startup.
    const tasks = await this.prisma.task.findMany({
      where: { privateReviewQuestion: false, tokenUsageIngestState: { is: null } },
      orderBy: { createdAt: "asc" },
    });
    for (const task of tasks) {
      const logs = await this.prisma.agentLog.findMany({
        where: { taskId: task.id },
        // Same ordering as `getLogs`: a JSON frame split across two addLog
        // calls reassembles only in insertion order, and TIMESTAMP(3) ties
        // for rows written in the same millisecond. Reading the halves
        // backwards here would persist wrong usage events permanently, since
        // the ingest state row written afterwards stops the backfill retrying.
        orderBy: [{ sequence: "asc" }, { timestamp: "asc" }],
      });
      if (logs.length === 0) {
        continue;
      }
      inserted += await this.withSerializableRetry(() =>
        this.prisma.$transaction(
          (tx) => ingestPrismaTokenUsage(tx, task, logs, "backfill"),
          { isolationLevel: "Serializable" },
        ),
      );
    }
    return inserted;
  }

  async consumeAxMrSessionNote(projectId: number, mergeRequestIid: number, noteId: number): Promise<boolean> {
    const receipts = this.prisma.axMrSessionNoteReceipt;
    if (!receipts) throw new Error("AX MR session note receipt store unavailable");
    const result = await receipts.createMany({
      data: { projectId, mergeRequestIid, noteId: BigInt(noteId) },
      skipDuplicates: true,
    });
    return result.count === 1;
  }

  async createSession(
    taskId: string,
    agent: AgentName,
    attachTokenHash: string | undefined,
    expiresAt: string,
    context: CreateSessionContext = {},
  ): Promise<AgentSession> {
    return this.prisma.$transaction(async (tx) => {
      // Use the same row lock as AX retirement; no AX client/schema is loaded here.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`);
      const task = await tx.task.findUnique({ where: { id: taskId } });
      assertTaskSessionCreationAllowed(task ? taskFromRow(task) : undefined, context);
      if (context.substrateSource) {
        const receipt = task?.substrateReviewRunId && await tx.$queryRaw<Array<{ runId: string }>>(
          selectedCompletedReviewReceipt(Prisma.sql`${taskId}`, Prisma.sql`${task.substrateReviewRunId}`, context.substrateSource.headSha),
        );
        if (!receipt || !receipt.length) {
          throw new SessionActionError("task_not_resumable", 409, "A confirmed Substrate review result is required");
        }
      }
      if (context.workspacePath && (context.dockerSource || task?.trigger === "SESSION_OPEN")) {
        // The MR command and the task terminal may race on different task rows before either attaches.
        await tx.$queryRaw(Prisma.sql`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(${"session-open:" + context.workspacePath}))`);
        const other = await tx.task.findFirst({ where: {
          id: { not: taskId }, ...(!context.dockerSource && { trigger: { not: "SESSION_OPEN" } }),
          session: { is: { workspacePath: context.workspacePath, status: "OPEN", expiresAt: { gt: new Date() } } },
        }, select: { id: true } });
        if (other) throw new SessionActionError("session_busy", 409, "Another session owns this workspace");
      }
      const freshIdentity = Boolean(context.owner);
      // Close/expiry writers also lock the Session row. Read OPEN/CLOSED
      // after that lock so a concurrent close cannot turn a reuse into an
      // unversioned reopen.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "AgentSession" WHERE "taskId" = ${taskId} FOR UPDATE`);
      const existing = await tx.agentSession.findUnique({ where: { taskId }, include: { axRuntime: true } });
      assertExpectedOpenSession(existing, context);
      if (context.owner && existing?.status === "OPEN") return existingOwnedSession(sessionFromRow(existing), context.owner.gitlabUserId);
      if (existing?.axRuntime) throw new SessionActionError("session_cleanup_incomplete", 409, "AX Session cleanup is incomplete; cannot reopen the session");
      const row = await tx.agentSession.upsert({
        where: { taskId },
        create: {
          taskId,
          ...agentFields(agent),
          status: "OPEN",
          containerId: context.containerId ?? null,
          workspacePath: context.workspacePath ?? null,
          attachTokenHash: attachTokenHash ?? null,
          expiresAt: new Date(expiresAt),
          ...(context.owner ?? {}),
        },
        update: {
          ...(freshIdentity ? { id: randomUUID() } : {}),
          // Owned task terminals get a fresh close target. Legacy Runner
          // openings keep their row UUID and advance the timestamp.
          ...(existing?.status === "CLOSED" || freshIdentity ? {
            createdAt: new Date(Math.max(Date.now(), (existing?.createdAt.getTime() ?? 0) + 1)),
          } : {}),
          ...agentFields(agent),
          status: "OPEN",
          containerId: context.containerId ?? null,
          workspacePath: context.workspacePath ?? null,
          attachTokenHash: attachTokenHash ?? null,
          attachTokenUserId: null,
          attachTokenExpiresAt: null,
          gitlabUserId: context.owner?.gitlabUserId ?? null,
          gitlabUsername: context.owner?.gitlabUsername ?? null,
          expiresAt: new Date(expiresAt),
        },
      });
      return sessionFromRow(row);
    });
  }

  async getSession(taskId: string): Promise<AgentSession | undefined> {
    const row = await this.prisma.agentSession.findUnique({ where: { taskId } });
    return row ? sessionFromRow(row) : undefined;
  }

  async closeSession(taskId: string, expectedSessionId?: string, expectedGitlabUserId?: number, expectedOpenedAt?: string): Promise<AgentSession | undefined> {
    if (expectedSessionId !== undefined) {
      const changed = await this.prisma.agentSession.updateMany({ where: { taskId, id: expectedSessionId,
        ...(expectedOpenedAt !== undefined ? { createdAt: new Date(expectedOpenedAt) } : {}),
        ...(expectedGitlabUserId !== undefined ? { gitlabUserId: expectedGitlabUserId } : {}) }, data: { status: "CLOSED" } });
      if (changed.count !== 1) return undefined;
      const row = await this.prisma.agentSession.findUnique({ where: { taskId } });
      return row?.id === expectedSessionId && (expectedOpenedAt === undefined || row.createdAt.toISOString() === expectedOpenedAt)
        ? sessionFromRow(row) : undefined;
    }
    const current = await this.prisma.agentSession.findUnique({ where: { taskId } });
    if (!current || (expectedGitlabUserId !== undefined && current.gitlabUserId !== expectedGitlabUserId)) {
      return undefined;
    }
    const row = await this.prisma.agentSession.update({
      where: { taskId },
      data: { status: "CLOSED" },
    });
    return sessionFromRow(row);
  }

  async bindSessionUser(taskId: string, gitlabUserId: number, gitlabUsername: string): Promise<AgentSession | undefined> {
    const result = await this.prisma.agentSession.updateMany({
      where: { taskId, status: "OPEN", OR: [{ gitlabUserId: null }, { gitlabUserId }] },
      data: { gitlabUserId, gitlabUsername },
    });
    if (result.count !== 1) return undefined;
    const row = await this.prisma.agentSession.findUnique({ where: { taskId } });
    return row ? sessionFromRow(row) : undefined;
  }

  async setSessionAttachToken(taskId: string, tokenHash: string, gitlabUserId: number, expiresAt: string): Promise<AgentSession | undefined> {
    const result = await this.prisma.agentSession.updateMany({
      where: { taskId, status: "OPEN", gitlabUserId },
      data: { attachTokenHash: tokenHash, attachTokenUserId: gitlabUserId, attachTokenExpiresAt: new Date(expiresAt) },
    });
    if (result.count !== 1) return undefined;
    const row = await this.prisma.agentSession.findUnique({ where: { taskId } });
    return row ? sessionFromRow(row) : undefined;
  }

  async consumeSessionAttachToken(taskId: string, tokenHash: string, now: string): Promise<AgentSession | undefined> {
    const result = await this.prisma.agentSession.updateMany({
      where: {
        taskId,
        status: "OPEN",
        attachTokenHash: tokenHash,
        attachTokenExpiresAt: { gt: new Date(now) },
        gitlabUserId: { not: null },
      },
      data: { attachTokenHash: null, attachTokenUserId: null, attachTokenExpiresAt: null },
    });
    if (result.count !== 1) return undefined;
    const row = await this.prisma.agentSession.findUnique({ where: { taskId } });
    return row ? sessionFromRow(row) : undefined;
  }

  async upsertGitLabUserCredential(input: GitLabUserCredential): Promise<GitLabUserCredential> {
    const data = {
      username: input.username,
      name: input.name ?? null,
      email: input.email ?? null,
      avatarUrl: input.avatarUrl ?? null,
      profileUrl: input.profileUrl ?? null,
      encryptedAccessToken: input.encryptedAccessToken,
      encryptedRefreshToken: input.encryptedRefreshToken,
      accessTokenExpiresAt: new Date(input.accessTokenExpiresAt),
      scopes: input.scopes,
      selectorHash: input.selectorHash,
    };
    return gitLabUserCredentialFromRow(await this.prisma.gitLabUserCredential.upsert({
      where: { gitlabUserId: input.gitlabUserId },
      create: { gitlabUserId: input.gitlabUserId, ...data },
      update: data,
    }));
  }

  async getGitLabUserCredentialBySelectorHash(selectorHash: string): Promise<GitLabUserCredential | undefined> {
    const row = await this.prisma.gitLabUserCredential.findUnique({ where: { selectorHash } });
    return row ? gitLabUserCredentialFromRow(row) : undefined;
  }

  async getGitLabUserCredential(gitlabUserId: number): Promise<GitLabUserCredential | undefined> {
    const row = await this.prisma.gitLabUserCredential.findUnique({ where: { gitlabUserId } });
    return row ? gitLabUserCredentialFromRow(row) : undefined;
  }

  async replaceGitLabUserTokens(
    gitlabUserId: number,
    expectedSelectorHash: string,
    patch: Pick<GitLabUserCredential, "encryptedAccessToken" | "encryptedRefreshToken" | "accessTokenExpiresAt" | "scopes">,
  ): Promise<GitLabUserCredential | undefined> {
    const updated = await this.prisma.gitLabUserCredential.updateMany({
      where: { gitlabUserId, selectorHash: expectedSelectorHash },
      data: {
        encryptedAccessToken: patch.encryptedAccessToken,
        encryptedRefreshToken: patch.encryptedRefreshToken,
        accessTokenExpiresAt: new Date(patch.accessTokenExpiresAt),
        scopes: patch.scopes,
      },
    });
    if (updated.count === 0) return undefined;
    const current = await this.prisma.gitLabUserCredential.findUnique({ where: { selectorHash: expectedSelectorHash } });
    return current ? gitLabUserCredentialFromRow(current) : undefined;
  }

  async deleteGitLabUserCredential(gitlabUserId: number, expectedSelectorHash: string): Promise<void> {
    await this.prisma.gitLabUserCredential.deleteMany({ where: { gitlabUserId, selectorHash: expectedSelectorHash } });
  }

  // ---- Agent credential scope (#82) ----

  async createCredential(input: CreateCredentialInput): Promise<AgentCredentialRecord> {
    assertCredentialAgentMethod(input.method, input.agent);
    const verifiedAt = input.verifiedAt !== undefined
      ? normalizeCredentialTimestamp(input.verifiedAt, "verifiedAt")
      : undefined;
    try {
      const row = await this.prisma.agentCredential.create({
        data: {
          ...(input.id !== undefined ? { id: input.id } : {}),
          agent: input.agent ?? null,
          addonServiceId: input.addonServiceId ?? null,
          addonLoginMethod: input.addonLoginMethod ?? null,
          method: input.method,
          label: input.label,
          ownerGitlabUserId: input.ownerGitlabUserId,
          ownerUsername: input.ownerUsername,
          storageDir: input.storageDir ?? null,
          encryptedMaterial: input.encryptedMaterial ? Uint8Array.from(input.encryptedMaterial) : null,
          fingerprint: input.fingerprint ?? null,
          verifiedOk: input.verifiedOk ?? null,
          verifiedAt: verifiedAt !== undefined ? new Date(verifiedAt) : null,
          verificationCode: input.verificationCode ?? null,
          disabledReason: input.disabledReason ?? null,
          ...(input.reserveQuotaPercent !== undefined ? { reserveQuotaPercent: input.reserveQuotaPercent } : {}),
          ...(input.reserveQuotaWeeklyPercent !== undefined ? { reserveQuotaWeeklyPercent: input.reserveQuotaWeeklyPercent } : {}),
        },
      });
      return credentialFromRow(row);
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new CredentialInputError(`credential ${input.id} already exists`);
      }
      throw error;
    }
  }

  async getCredential(id: string): Promise<AgentCredentialRecord | undefined> {
    const row = await this.prisma.agentCredential.findUnique({ where: { id } });
    return row ? credentialFromRow(row) : undefined;
  }

  async listCredentialsByOwner(ownerGitlabUserId: number): Promise<AgentCredentialRecord[]> {
    const rows = await this.prisma.agentCredential.findMany({
      where: { ownerGitlabUserId },
      orderBy: CREDENTIAL_ORDER_BY,
    });
    return rows.map(credentialFromRow);
  }

  async listAllCredentials(): Promise<AgentCredentialRecord[]> {
    const rows = await this.prisma.agentCredential.findMany({ orderBy: CREDENTIAL_ORDER_BY });
    return rows.map(credentialFromRow);
  }

  async listCredentialSummariesByOwner(ownerGitlabUserId: number): Promise<CredentialSummary[]> {
    return (await this.listCredentialsByOwner(ownerGitlabUserId)).map(toCredentialSummary);
  }

  async listAllCredentialSummaries(): Promise<CredentialSummary[]> {
    return (await this.listAllCredentials()).map(toCredentialSummary);
  }

  async updateCredential(id: string, patch: UpdateCredentialPatch, expected?: CredentialUpdateGuard): Promise<AgentCredentialRecord | undefined> {
    const data: Prisma.AgentCredentialUncheckedUpdateInput = {};
    if (patch.quota !== undefined) data.quota = patch.quota ? toJson(patch.quota) : Prisma.DbNull;
    else if (patch.encryptedMaterial !== undefined || patch.ownerGitlabUserId !== undefined ||
      (patch.fingerprint !== undefined && patch.fingerprint !== expected?.fingerprint)) data.quota = Prisma.DbNull;
    // Prisma already distinguishes "absent key = leave alone" from
    // "null = clear", so only explicit `undefined` values need filtering.
    if (patch.label !== undefined) data.label = patch.label;
    if (patch.reserveQuotaPercent !== undefined) data.reserveQuotaPercent = patch.reserveQuotaPercent;
    if (patch.reserveQuotaWeeklyPercent !== undefined) data.reserveQuotaWeeklyPercent = patch.reserveQuotaWeeklyPercent;
    if (patch.ownerGitlabUserId !== undefined) data.ownerGitlabUserId = patch.ownerGitlabUserId;
    if (patch.ownerUsername !== undefined) data.ownerUsername = patch.ownerUsername;
    if (patch.storageDir !== undefined) data.storageDir = patch.storageDir;
    if (patch.encryptedMaterial !== undefined) {
      data.encryptedMaterial = patch.encryptedMaterial === null ? null : Uint8Array.from(patch.encryptedMaterial);
    }
    if (patch.fingerprint !== undefined) data.fingerprint = patch.fingerprint;
    if (patch.verifiedOk !== undefined) data.verifiedOk = patch.verifiedOk;
    if (patch.verifiedAt !== undefined) {
      data.verifiedAt = patch.verifiedAt === null
        ? null
        : new Date(normalizeCredentialTimestamp(patch.verifiedAt, "verifiedAt"));
    }
    if (patch.verificationCode !== undefined) data.verificationCode = patch.verificationCode;
    if (patch.disabledReason !== undefined) data.disabledReason = patch.disabledReason;
    try {
      return credentialFromRow(await this.prisma.agentCredential.update({ where: { id,
        ...(expected ? { ownerGitlabUserId: expected.ownerGitlabUserId, ownerUsername: expected.ownerUsername,
          agent: expected.agent ?? null, method: expected.method, storageDir: expected.storageDir ?? null,
          fingerprint: expected.fingerprint ?? null, disabledReason: expected.disabledReason ?? null } : {}),
      }, data }));
    } catch (error) {
      if (isRecordNotFound(error)) return undefined;
      throw error;
    }
  }

  async deleteCredential(id: string): Promise<boolean> {
    try {
      await this.prisma.agentCredential.delete({ where: { id } });
      return true;
    } catch (error) {
      if (isRecordNotFound(error)) return false;
      throw error;
    }
  }

  // Serialize selections even for an empty scope. The old and new selections
  // change together, so deleting the winner never revives a displaced binding.
  private async selectBinding(
    target: CredentialBindingTarget,
    runner: AgentName,
    write: (delegate: PrismaCredentialBindingDelegate, fallback?: boolean) => Promise<PrismaCredentialBindingRow>,
    append = false,
  ): Promise<PrismaCredentialBindingRow> {
    return this.prisma.$transaction(async (tx) => {
      const key = JSON.stringify([target.targetKind, target.targetRef ?? null]);
      await tx.$queryRaw(Prisma.sql`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const delegate = tx.credentialBinding!;
      if (append) {
        const existing = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT b.id FROM "CredentialBinding" b JOIN "AgentCredential" c ON c.id = b."credentialId"
          WHERE b."targetKind" = ${target.targetKind} AND b."targetRef" IS NOT DISTINCT FROM ${target.targetRef ?? null}::text
            AND (b."runnerAgent" = ${runner} OR (b."runnerAgent" IS NULL AND
              (c.agent = ${runner} OR (c.method = 'copilot' AND ${runner}::text IN ('codex', 'claude')))))
            AND (b."projectFallback" OR NOT (${runner} = ANY(b."suspendedFor")))
          LIMIT 1 FOR UPDATE OF b`);
        return write(delegate, existing.length > 0);
      }
      const [previous] = await tx.$queryRaw<Array<{ id: string; owner: number; fallbackIds: string[] }>>(Prisma.sql`
        SELECT b.id, c."ownerGitlabUserId" AS owner, b."fallbackIds"
        FROM "CredentialBinding" b JOIN "AgentCredential" c ON c.id = b."credentialId"
        WHERE b."targetKind" = ${target.targetKind} AND b."targetRef" IS NOT DISTINCT FROM ${target.targetRef ?? null}::text
          AND b."runnerAgent" = ${runner} AND NOT (${runner} = ANY(b."suspendedFor"))
        ORDER BY b."boundAt" DESC, b.id DESC LIMIT 1 FOR UPDATE OF b`);
      let selected = await write(delegate);
      if (previous && previous.id !== selected.id && selected.runnerAgent === runner) {
        const [owner] = await tx.$queryRaw<Array<{ id: number }>>(Prisma.sql`
          SELECT "ownerGitlabUserId" AS id FROM "AgentCredential" WHERE id = ${selected.credentialId}`);
        if (isSharedFallbackTarget(target.targetKind) && "projectFallback" in target && target.projectFallback) {
          await delegate.update({ where: { id: previous.id }, data: { projectFallback: true } });
        } else if (owner?.id === previous.owner) {
          const fallbackIds = [previous.id, ...previous.fallbackIds.filter(id => id !== selected.id)];
          selected = await delegate.update({ where: { id: selected.id }, data: { fallbackIds } });
          await delegate.update({ where: { id: previous.id }, data: { fallbackIds: [] } });
        }
      }
      await tx.$queryRaw(Prisma.sql`
        UPDATE "CredentialBinding" SET "suspendedFor" = array_append("suspendedFor", ${runner}::text)
        WHERE "targetKind" = ${target.targetKind} AND "targetRef" IS NOT DISTINCT FROM ${target.targetRef ?? null}::text
          AND ("runnerAgent" = ${runner} OR "runnerAgent" IS NULL)
          AND id <> ${selected.id} AND NOT (${runner} = ANY("suspendedFor"))
        RETURNING id`);
      return selected;
    });
  }

  async createCredentialBinding(input: CreateCredentialBindingInput, select?: boolean | "append"): Promise<CredentialBindingRecord> {
    const targetRef = normalizeCredentialTargetRef(input.targetKind, input.targetRef);
    try {
      const create = (delegate: PrismaCredentialBindingDelegate, fallback = false) => delegate.create({
        data: {
          ...(input.id !== undefined ? { id: input.id } : {}),
          credentialId: input.credentialId,
          runnerAgent: input.runnerAgent ?? null,
          ...(fallback || input.projectFallback ? { projectFallback: true } : {}),
          suspendedFor: fallback && input.runnerAgent ? [input.runnerAgent] : input.suspendedFor ?? [],
          modelMapping: input.modelMapping ? toJson(input.modelMapping) : Prisma.DbNull,
          targetKind: input.targetKind,
          targetRef: targetRef ?? null,
          targetLabel: input.targetLabel ?? null,
          boundByUserId: input.boundByUserId,
          ...(input.boundAt !== undefined
            ? { boundAt: new Date(normalizeCredentialTimestamp(input.boundAt, "boundAt")) }
            : {}),
        },
      });
      if (input.resumeId !== undefined) {
        const runner = input.runnerAgent;
        if (select !== "append" || !runner || !isSharedFallbackTarget(input.targetKind) || !targetRef) {
          throw new CredentialInputError("Invalid shared scope binding");
        }
        const id = input.resumeId;
        const row = await this.selectBinding({ targetKind: input.targetKind, targetRef }, runner, (delegate, fallback) =>
          delegate.update({
            where: { id, targetKind: input.targetKind, targetRef, runnerAgent: runner, credentialId: input.credentialId,
              projectFallback: false, suspendedFor: { has: runner } },
            data: { boundAt: new Date(), boundByUserId: input.boundByUserId, projectFallback: !!fallback,
              suspendedFor: fallback ? [runner] : [] },
          }), true);
        return credentialBindingFromRow(row);
      }
      const row = select && input.runnerAgent
        ? await this.selectBinding({ targetKind: input.targetKind, targetRef }, input.runnerAgent, create, select === "append")
        : await create(this.prisma.credentialBinding);
      return credentialBindingFromRow(row);
    } catch (error) {
      if (isUniqueConstraintViolation(error) || (input.resumeId !== undefined && isRecordNotFound(error))) {
        throw new CredentialBindingConflictError(input.credentialId, { targetKind: input.targetKind, targetRef });
      }
      if (isForeignKeyViolation(error)) {
        throw new CredentialInputError(`credential ${input.credentialId} does not exist`);
      }
      throw error;
    }
  }

  async getCredentialBinding(id: string): Promise<CredentialBindingRecord | undefined> {
    const row = await this.prisma.credentialBinding.findUnique({ where: { id } });
    return row ? credentialBindingFromRow(row) : undefined;
  }

  async prioritizeCredentialBinding(
    id: string,
    boundAt: string,
    runner?: AgentName,
  ): Promise<CredentialBindingRecord | undefined> {
    const current = await this.getCredentialBinding(id);
    if (!current) return undefined;
    try {
      const update = (delegate: PrismaCredentialBindingDelegate) => delegate.update({
        where: { id },
        data: {
          boundAt: new Date(normalizeCredentialTimestamp(boundAt, "boundAt")),
        },
      });
      const row = runner
        ? await this.selectBinding(current, runner, async (delegate) => {
          const binding = await delegate.findUnique({ where: { id } });
          if (!binding) return update(delegate);
          return delegate.update({ where: { id }, data: {
            boundAt: new Date(normalizeCredentialTimestamp(boundAt, "boundAt")),
            projectFallback: false,
            suspendedFor: binding.suspendedFor.filter((agent) => agent !== runner),
          } });
        })
        : await update(this.prisma.credentialBinding);
      return credentialBindingFromRow(row);
    } catch (error) {
      if (isRecordNotFound(error)) return undefined;
      throw error;
    }
  }

  async updateCredentialFallbacks(expected: CredentialBindingRecord, ids: string[]): Promise<boolean> {
    try {
      await this.prisma.credentialBinding.update({
        where: { id: expected.id, boundAt: new Date(expected.boundAt),
          suspendedFor: { equals: expected.suspendedFor ?? [] }, fallbackIds: { equals: expected.fallbackIds ?? [] } },
        data: { fallbackIds: ids },
      });
      return true;
    } catch (error) {
      if (isRecordNotFound(error)) return false;
      throw error;
    }
  }

  async updateCredentialBindingModelMapping(
    id: string,
    modelMapping: Record<string, string>,
    expected?: { modelMapping?: Record<string, string> },
  ): Promise<CredentialBindingRecord | undefined> {
    try {
      const row = await this.prisma.credentialBinding.update({
        where: {
          id,
          ...(expected?.modelMapping ? { modelMapping: { equals: toJson(expected.modelMapping) } }
            : expected ? { OR: [{ modelMapping: { equals: Prisma.AnyNull } }, { modelMapping: { equals: {} } }] }
              : {}),
        },
        data: { modelMapping: Object.keys(modelMapping).length > 0 ? toJson(modelMapping) : Prisma.DbNull },
      });
      return credentialBindingFromRow(row);
    } catch (error) {
      if (isRecordNotFound(error)) return undefined;
      throw error;
    }
  }

  async deleteCredentialBinding(id: string, expected?: CredentialBindingRecord): Promise<boolean> {
    try {
      await this.prisma.credentialBinding.delete({ where: {
        id,
        ...(expected ? {
          targetKind: expected.targetKind, targetRef: expected.targetRef ?? null,
          credentialId: expected.credentialId, runnerAgent: expected.runnerAgent ?? null,
          fallbackIds: { equals: expected.fallbackIds ?? [] },
          boundAt: new Date(expected.boundAt), suspendedFor: { equals: expected.suspendedFor ?? [] },
          ...(expected.modelMapping ? { modelMapping: { equals: toJson(expected.modelMapping) } }
            : { OR: [{ modelMapping: { equals: Prisma.AnyNull } }, { modelMapping: { equals: {} } }] }),
        } : {}),
      } });
      return true;
    } catch (error) {
      if (isRecordNotFound(error)) return false;
      throw error;
    }
  }

  async listCredentialBindingsByCredential(credentialId: string): Promise<CredentialBindingRecord[]> {
    const rows = await this.prisma.credentialBinding.findMany({
      where: { credentialId },
      orderBy: CREDENTIAL_BINDING_ORDER_BY,
    });
    return rows.map(credentialBindingFromRow);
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
    // Each branch carries an already-validated literal: a bare
    // `targetRef: undefined` would be dropped by Prisma and widen the query to
    // every binding of that kind.
    const or = targets.map((target) => ({
      targetKind: target.targetKind,
      targetRef: normalizeCredentialTargetRef(target.targetKind, target.targetRef) ?? null,
    }));
    if (or.length === 0) return [];
    const rows = await this.prisma.credentialBinding.findMany({
      where: { OR: or },
      orderBy: CREDENTIAL_BINDING_ORDER_BY,
      include: { credential: true },
    });
    return (rows as (PrismaCredentialBindingRow & { credential: PrismaAgentCredentialRow })[]).map((row) => {
      const credential = credentialFromRow(row.credential);
      return {
        ...credentialBindingFromRow(row),
        ...(exhausted(credential.quota, Date.now(), {
          shortPercent: credential.reserveQuotaPercent,
          weeklyPercent: credential.reserveQuotaWeeklyPercent,
        }) ? { exhausted: true } : {}),
        ...(credential.quota ? { quota: credential.quota } : {}),
        credential: { ...toCredentialSummary(credential), addonServiceId: credential.addonServiceId,
          addonLoginMethod: credential.addonLoginMethod },
      };
    });
  }

  async countCredentialBindingsByTargetKind(
    targetKind: Exclude<CredentialTargetKind, "system">,
  ): Promise<Array<{ targetRef: string; bindingCount: number }>> {
    // findMany + fold rather than groupBy: the delegate interface above is a
    // hand-written subset and one row per binding is a small read (bindings are
    // counted in the hundreds), while `@@index([targetKind, targetRef])` keeps
    // the scan on the index.
    const rows = await this.prisma.credentialBinding.findMany({
      where: { targetKind, NOT: { targetRef: null } },
      orderBy: CREDENTIAL_BINDING_ORDER_BY,
    });
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!row.targetRef) continue;
      counts.set(row.targetRef, (counts.get(row.targetRef) ?? 0) + 1);
    }
    return Array.from(counts, ([targetRef, bindingCount]) => ({ targetRef, bindingCount }))
      .sort((a, b) => a.targetRef.localeCompare(b.targetRef));
  }

  async listOpenMergeRequestLifecyclesByCredential(credentialId: string): Promise<MergeRequestLifecycle[]> {
    const rows = await this.prisma.mergeRequestLifecycle.findMany({
      where: { status: "OPEN", credentialId },
      orderBy: { updatedAt: "asc" },
    });
    return rows.map(lifecycleFromRow);
  }

  // ---- Run preference (#82) ----

  async getRunPreference(scope: RunPreferenceScope): Promise<RunPreferenceRecord | undefined> {
    const row = await this.prisma.runPreference.findFirst({ where: runPreferenceWhere(scope) });
    return row ? runPreferenceFromRow(row) : undefined;
  }

  async listRunPreferences(scopes: readonly RunPreferenceScope[]): Promise<RunPreferenceRecord[]> {
    const where = scopes.map(runPreferenceWhere);
    // `OR: []` matches every row in Prisma, which would return other scopes'
    // preferences to a caller that asked for none.
    if (where.length === 0) return [];
    const rows = await this.prisma.runPreference.findMany({ where: { OR: where } });
    return rows.map(runPreferenceFromRow);
  }

  async upsertRunPreference(
    scope: RunPreferenceScope,
    patch: RunPreferencePatch,
    updatedByUserId?: number | null,
  ): Promise<RunPreferenceRecord> {
    const where = runPreferenceWhere(scope);
    const run = async (): Promise<RunPreferenceRecord> =>
      this.prisma.$transaction(async (tx) => {
        const current = await tx.runPreference.findFirst({ where });
        const parsed = current ? runPreferenceFromRow(current) : undefined;
        const merged = mergeRunPreference(parsed ?? {}, patch);
        const data = {
          defaultAgent: merged.defaultAgent ?? null,
          perAgent: merged.perAgent ? toJson(merged.perAgent) : Prisma.DbNull,
          ...(updatedByUserId === undefined ? {} : { updatedByUserId }),
        };
        if (!current) {
          return runPreferenceFromRow(await tx.runPreference.create({
            data: { scopeKind: scope.scopeKind, scopeRef: where.scopeRef, ...data },
          }));
        }
        return runPreferenceFromRow(await tx.runPreference.update({ where: { id: current.id }, data }));
      }, { isolationLevel: "Serializable" });
    // Concurrent field edits share the same JSON column. Re-read and merge
    // after a conflicting update or a race on the partial unique index.
    return this.withSerializableRetry(async () => {
      try {
        return await run();
      } catch (error) {
        if (isUniqueConstraintViolation(error)) return run();
        throw error;
      }
    });
  }

  async deleteRunPreference(scope: RunPreferenceScope): Promise<boolean> {
    const { count } = await this.prisma.runPreference.deleteMany({ where: runPreferenceWhere(scope) });
    return count > 0;
  }

  async listPromptLanguageOverrides() {
    const where = { promptLanguage: { in: [...PROMPT_LANGUAGES] } };
    const [projects, groups] = await Promise.all([
      this.prisma.projectSetting.findMany({ where, select: { projectId: true } }),
      this.prisma.groupSetting.findMany({ where, select: { groupPath: true } }),
    ]);
    return { projectIds: projects.map(row => row.projectId), groupPaths: groups.map(row => row.groupPath) };
  }

  async getProjectSettings(projectId: number): Promise<ProjectSettingsRecord> {
    const row = await this.prisma.projectSetting.findUnique({ where: { projectId } });
    return row ? projectSettingsFromRow(row) : defaultProjectSettings(projectId);
  }

  async updateProjectSettings(
    projectId: number,
    patch: ProjectSettingsPatch,
    updatedByUserId?: number,
  ): Promise<ProjectSettingsRecord> {
    const data = {
      ...(patch.promptLanguage !== undefined && { promptLanguage: patch.promptLanguage }),
      ...(patch.projectPrompt !== undefined ? { projectPrompt: patch.projectPrompt } : {}),
      ...(patch.reviewViewMode !== undefined ? { reviewViewMode: patch.reviewViewMode } : {}),
      ...ignoreRulesData(patch.reviewViewIgnoreRules),
      ...(patch.reviewAutoResolveMode !== undefined ? { reviewAutoResolveMode: patch.reviewAutoResolveMode } : {}),
      ...(patch.reviewVisualVerification !== undefined ? { reviewVisualVerification: patch.reviewVisualVerification } : {}),
      ...(patch.reviewVisualRules !== undefined && { reviewVisualRules: patch.reviewVisualRules ?? Prisma.DbNull }),
      ...(patch.reviewViewTiming !== undefined ? { reviewViewTiming: patch.reviewViewTiming } : {}),
      ...(patch.credentialDistribution !== undefined
        ? {
          credentialDistribution: patch.credentialDistribution && Object.keys(patch.credentialDistribution).length > 0
            ? toJson(patch.credentialDistribution)
            : Prisma.DbNull,
        }
        : {}),
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
    };
    const row = await this.prisma.projectSetting.upsert({
      where: { projectId },
      create: { projectId, ...data },
      // An empty patch still bumps `updatedAt`, like any other save.
      update: { ...data, updatedAt: new Date() },
    });
    return projectSettingsFromRow(row);
  }

  async listGroupSettings(groupPaths: readonly string[]): Promise<GroupSettingsRecord[]> {
    if (groupPaths.length === 0) return [];
    const rows = await this.prisma.groupSetting.findMany({ where: { groupPath: { in: [...new Set(groupPaths)] } } });
    const byPath = new Map(rows.map((row) => [row.groupPath, groupSettingsFromRow(row)]));
    return groupPaths.map((groupPath) => byPath.get(groupPath) ?? defaultGroupSettings(groupPath));
  }

  async updateGroupSettings(
    groupPath: string,
    patch: GroupSettingsPatch,
    updatedByUserId?: number,
  ): Promise<GroupSettingsRecord> {
    const data = {
      ...(patch.promptLanguage !== undefined && { promptLanguage: patch.promptLanguage }),
      ...(patch.reviewViewMode !== undefined ? { reviewViewMode: patch.reviewViewMode } : {}),
      ...ignoreRulesData(patch.reviewViewIgnoreRules),
      ...(patch.reviewAutoResolveMode !== undefined ? { reviewAutoResolveMode: patch.reviewAutoResolveMode } : {}),
      ...(patch.reviewVisualVerification !== undefined ? { reviewVisualVerification: patch.reviewVisualVerification } : {}),
      ...(patch.reviewVisualRules !== undefined && { reviewVisualRules: patch.reviewVisualRules ?? Prisma.DbNull }),
      ...(patch.reviewViewTiming !== undefined ? { reviewViewTiming: patch.reviewViewTiming } : {}),
      ...(patch.credentialDistribution !== undefined
        ? {
          credentialDistribution: patch.credentialDistribution && Object.keys(patch.credentialDistribution).length > 0
            ? toJson(patch.credentialDistribution)
            : Prisma.DbNull,
        }
        : {}),
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
    };
    const row = await this.prisma.groupSetting.upsert({
      where: { groupPath },
      create: { groupPath, ...data },
      update: { ...data, updatedAt: new Date() },
    });
    return groupSettingsFromRow(row);
  }

  async getSystemSettings(): Promise<SystemSettingsRecord> {
    const row = await this.prisma.systemSetting.findUnique({ where: { id: SYSTEM_SETTING_ROW_ID } });
    return row ? systemSettingsFromRow(row) : defaultSystemSettings();
  }

  async updateSystemSettings(patch: SystemSettingsPatch, updatedByUserId?: number): Promise<SystemSettingsRecord> {
    const data = {
      ...(patch.promptLanguage !== undefined && { promptLanguage: patch.promptLanguage }),
      ...(patch.reviewViewMode !== undefined ? { reviewViewMode: patch.reviewViewMode } : {}),
      ...ignoreRulesData(patch.reviewViewIgnoreRules),
      ...(patch.reviewAutoResolveMode !== undefined ? { reviewAutoResolveMode: patch.reviewAutoResolveMode } : {}),
      ...(patch.reviewVisualVerification !== undefined ? { reviewVisualVerification: patch.reviewVisualVerification } : {}),
      ...(patch.reviewVisualRules !== undefined && { reviewVisualRules: patch.reviewVisualRules ?? Prisma.DbNull }),
      ...(patch.reviewViewTiming !== undefined ? { reviewViewTiming: patch.reviewViewTiming } : {}),
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
    };
    const row = await this.prisma.systemSetting.upsert({
      where: { id: SYSTEM_SETTING_ROW_ID },
      create: { id: SYSTEM_SETTING_ROW_ID, ...data },
      update: { ...data, updatedAt: new Date() },
    });
    return systemSettingsFromRow(row);
  }

  async listProfileRules(scope: ProfileScope): Promise<ProfileRule[]> {
    const rows = await this.prisma.profileRule.findMany({
      where: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef },
      include: PROFILE_RULE_INCLUDE,
      orderBy: { seq: "asc" },
    });
    return rows.map(profileRuleFromRow);
  }

  async createProfileRule(scope: ProfileScope, input: ProfileRuleCreateInput): Promise<ProfileRule> {
    const { status, origin, createdBy, confirmedBy, evidence, ...content } = input;
    const seen = new Set<string>();
    const evidenceRows = (evidence ?? []).filter((item) => {
      const key = `${item.kind}\u0000${item.sourceKey}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // max(seq)+1, held by the (scope, seq) unique index: a concurrent create
    // that took the same seq makes this one retry with the next.
    for (let attempt = 0; ; attempt += 1) {
      const last = await this.prisma.profileRule.findFirst({
        where: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef },
        orderBy: { seq: "desc" },
        select: { seq: true },
      });
      try {
        const row = await this.prisma.profileRule.create({
          data: {
            scopeKind: scope.scopeKind,
            scopeRef: scope.scopeRef,
            seq: (last?.seq ?? 0) + 1,
            status,
            origin,
            ...profileContentData(content),
            fingerprint: profileRuleFingerprint(content),
            ...(createdBy?.userId !== undefined ? { createdByUserId: createdBy.userId } : {}),
            ...(createdBy?.username ? { createdByUsername: createdBy.username } : {}),
            ...(confirmedBy ? profileConfirmData(confirmedBy, new Date()) : {}),
            ...(evidenceRows.length > 0
              ? {
                evidence: {
                  create: evidenceRows.map((item) => ({
                    kind: item.kind,
                    sourceKey: item.sourceKey,
                    mergeRequestIid: item.mergeRequestIid ?? null,
                    url: item.url ?? null,
                    quote: item.quote ?? null,
                    authorUsername: item.authorUsername ?? null,
                    observedAt: new Date(item.observedAt),
                    harvestTaskId: item.harvestTaskId ?? null,
                    backfill: item.backfill === true,
                  })),
                },
              }
              : {}),
          },
          include: PROFILE_RULE_INCLUDE,
        });
        return profileRuleFromRow(row);
      } catch (error) {
        if (!isUniqueConstraintViolation(error) || attempt >= 4) throw error;
      }
    }
  }

  async updateProfileRule(
    scope: ProfileScope,
    seq: number,
    update: ProfileRuleUpdate,
    guard: ProfileRuleGuard = {},
  ): Promise<ProfileRuleUpdateResult<ProfileRule>> {
    const where = { scopeKind_scopeRef_seq: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef, seq } };
    const row = await this.prisma.profileRule.findUnique({ where, include: PROFILE_RULE_INCLUDE });
    if (!row) return { ok: false, reason: "not_found" };
    const current = profileRuleFromRow(row);
    if (!profileGuardHolds(current, guard)) return { ok: false, reason: "conflict", rule: current };
    const contentChanged = update.content !== undefined && profileContentChanged(current, update.content);
    // The row as read is the precondition: a write that raced this one
    // between the read and here changed version or status, and loses.
    const { count } = await this.prisma.profileRule.updateMany({
      where: { id: row.id, version: row.version, status: row.status },
      data: {
        ...(contentChanged ? { ...profileContentData(update.content!), fingerprint: profileRuleFingerprint(update.content!), version: { increment: 1 } } : {}),
        ...profileStatusData(update),
        updatedAt: new Date(),
      },
    });
    const after = await this.prisma.profileRule.findUnique({ where, include: PROFILE_RULE_INCLUDE });
    if (!after) return { ok: false, reason: "not_found" };
    return count === 0 ? { ok: false, reason: "conflict", rule: profileRuleFromRow(after) } : { ok: true, rule: profileRuleFromRow(after) };
  }

  async mergeProfileRule(
    scope: ProfileScope,
    fromSeq: number,
    intoSeq: number,
  ): Promise<ProfileRuleUpdateResult<{ from: ProfileRule; into: ProfileRule }>> {
    if (fromSeq === intoSeq) return { ok: false, reason: "not_found" };
    const key = (seq: number) => ({ scopeKind_scopeRef_seq: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef, seq } });
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const from = await tx.profileRule.findUnique({ where: key(fromSeq), include: PROFILE_RULE_INCLUDE });
        const into = await tx.profileRule.findUnique({ where: key(intoSeq), include: PROFILE_RULE_INCLUDE });
        if (!from || !into) return { ok: false as const, reason: "not_found" as const };
        if (!profileMergeAllowed(profileRuleFromRow(from), profileRuleFromRow(into))) {
          return { ok: false as const, reason: "conflict" as const, rule: { from: profileRuleFromRow(from), into: profileRuleFromRow(into) } };
        }
        const now = new Date();
        const { count } = await tx.profileRule.updateMany({
          where: { id: from.id, status: "candidate" },
          data: { status: "rejected", mergedIntoSeq: intoSeq, statusNote: `已合并到 P-${intoSeq}`, updatedAt: now },
        });
        if (count === 0) {
          return { ok: false as const, reason: "conflict" as const, rule: { from: profileRuleFromRow(from), into: profileRuleFromRow(into) } };
        }
        const has = new Set((into.evidence ?? []).map((item) => `${item.kind}\u0000${item.sourceKey}`));
        for (const item of from.evidence ?? []) {
          if (!has.has(`${item.kind}\u0000${item.sourceKey}`)) {
            await tx.profileRuleEvidence.update({ where: { id: item.id }, data: { ruleId: into.id } });
          }
        }
        const intoAfter = await tx.profileRule.update({ where: { id: into.id }, data: { updatedAt: now }, include: PROFILE_RULE_INCLUDE });
        const fromAfter = await tx.profileRule.findUnique({ where: { id: from.id }, include: PROFILE_RULE_INCLUDE });
        return { ok: true as const, rule: { from: profileRuleFromRow(fromAfter!), into: profileRuleFromRow(intoAfter) } };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
  }

  async recordProfileRuleUsage(scope: ProfileScope, usage: ProfileRuleUsage): Promise<void> {
    const at = new Date(usage.at);
    const base = { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef };
    if (usage.injectedSeqs?.length) {
      await this.prisma.profileRule.updateMany({
        where: { ...base, seq: { in: [...new Set(usage.injectedSeqs)] } },
        data: { injectCount: { increment: 1 }, lastInjectedAt: at },
      });
    }
    if (usage.citedSeqs?.length) {
      await this.prisma.profileRule.updateMany({
        where: { ...base, seq: { in: [...new Set(usage.citedSeqs)] } },
        data: { citeCount: { increment: 1 }, lastCitedAt: at },
      });
    }
  }

  private embeddings?: PgProfileEmbeddingStore;

  profileEmbeddingStore(): ProfileEmbeddingStore {
    this.embeddings ??= new PgProfileEmbeddingStore(this.prisma);
    return this.embeddings;
  }

  async getProfileSettings(scope: ProfileScope): Promise<ProfileSettings> {
    const row = await this.prisma.profileSetting.findUnique({ where: { scopeKind_scopeRef: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef } } });
    return row ? profileSettingsFromRow(row) : { ...DEFAULT_PROFILE_SETTINGS };
  }

  async updateProfileSettings(scope: ProfileScope, patch: ProfileSettingsPatch, updatedByUserId?: number): Promise<ProfileSettings> {
    const data = { ...patch, ...(updatedByUserId !== undefined ? { updatedByUserId } : {}) };
    const row = await this.prisma.profileSetting.upsert({
      where: { scopeKind_scopeRef: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef } },
      create: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef, ...data },
      update: { ...data, updatedAt: new Date() },
    });
    return profileSettingsFromRow(row);
  }

  async addProfileRuleEvidence(scope: ProfileScope, seq: number, evidence: readonly ProfileRuleEvidenceInput[]): Promise<number> {
    const rule = await this.prisma.profileRule.findUnique({
      where: { scopeKind_scopeRef_seq: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef, seq } },
      include: PROFILE_RULE_INCLUDE,
    });
    if (!rule) return 0;
    const has = new Set((rule.evidence ?? []).map((item) => `${item.kind}\u0000${item.sourceKey}`));
    const adding = evidence.filter((item) => {
      const key = `${item.kind}\u0000${item.sourceKey}`;
      if (has.has(key)) return false;
      has.add(key);
      return true;
    });
    if (adding.length === 0) return 0;
    // skipDuplicates covers a concurrent writer that added the same key
    // between the read above and here: the unique index keeps one row.
    const { count } = await this.prisma.profileRuleEvidence.createMany({
      data: adding.map((item) => profileEvidenceData(rule.id, item)),
      skipDuplicates: true,
    });
    if (count > 0) await this.prisma.profileRule.update({ where: { id: rule.id }, data: { updatedAt: new Date() } });
    return count;
  }

  async updateProfileRuleStats(scope: ProfileScope, entries: readonly ProfileRuleStatsEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const rows = await this.prisma.profileRule.findMany({
      where: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef, seq: { in: [...new Set(entries.map((entry) => entry.seq))] } },
      orderBy: { seq: "asc" },
    });
    for (const entry of entries) {
      const row = rows.find((candidate) => candidate.seq === entry.seq);
      if (!row) continue;
      const staleSince = entry.staleSince === null ? null : new Date(entry.staleSince);
      if (
        row.acceptCount === entry.acceptCount &&
        row.rejectCount === entry.rejectCount &&
        (row.staleSince?.getTime() ?? null) === (staleSince?.getTime() ?? null)
      ) continue;
      // `updatedAt` passed through: a harvest's counters are not an edit.
      await this.prisma.profileRule.update({
        where: { id: row.id },
        data: { acceptCount: entry.acceptCount, rejectCount: entry.rejectCount, staleSince, updatedAt: row.updatedAt },
      });
    }
  }

  async getProfileHarvestState(projectId: number): Promise<ProfileHarvestStateRecord> {
    const row = await this.prisma.profileHarvestState.findUnique({ where: { projectId } });
    return row ? profileHarvestStateFromRow(row) : defaultProfileHarvestState(projectId);
  }

  async updateProfileHarvestState(projectId: number, patch: ProfileHarvestStatePatch): Promise<ProfileHarvestStateRecord> {
    const data = profileHarvestStateData(patch);
    const row = await this.prisma.profileHarvestState.upsert({
      where: { projectId },
      create: { projectId, ...data },
      update: { ...data, updatedAt: new Date() },
    });
    return profileHarvestStateFromRow(row);
  }

  async listDueProfileHarvests(now: string, limit: number): Promise<ProfileHarvestStateRecord[]> {
    if (limit <= 0) return [];
    const rows = await this.prisma.profileHarvestState.findMany({
      where: {
        enabled: true,
        pausedReason: null,
        OR: [{ nextRunAt: null }, { nextRunAt: { lte: new Date(now) } }],
      },
      orderBy: [{ nextRunAt: { sort: "asc", nulls: "first" } }, { projectId: "asc" }],
      take: limit,
    });
    return rows.map(profileHarvestStateFromRow);
  }

  async recordFindingOutcomes(records: readonly FindingOutcomeInput[]): Promise<number> {
    if (records.length === 0) return 0;
    // ON CONFLICT DO NOTHING on (reviewTaskId, findingIndex): a re-run
    // harvest keeps the first decision instead of failing.
    const { count } = await this.prisma.findingOutcome.createMany({
      data: records.map(findingOutcomeData),
      skipDuplicates: true,
    });
    return count;
  }

  // ---- Project profile phase 3: dependency scan tables (§3.3) ----

  async getDependencyScanProject(projectId: number): Promise<DependencyScanProjectRecord | undefined> {
    const row = await this.prisma.dependencyScanProject.findUnique({ where: { projectId } });
    return row ? dependencyScanProjectFromRow(row) : undefined;
  }

  async listDependencyScanProjects(filter: { projectIds?: readonly number[] } = {}): Promise<DependencyScanProjectRecord[]> {
    const rows = await this.prisma.dependencyScanProject.findMany({
      ...(filter.projectIds ? { where: { projectId: { in: [...filter.projectIds] } } } : {}),
      orderBy: { projectId: "asc" },
    });
    return rows.map(dependencyScanProjectFromRow);
  }

  async upsertDependencyScanProject(input: DependencyScanProjectInput): Promise<DependencyScanProjectRecord> {
    const data = dependencyScanProjectData(input) as Prisma.DependencyScanProjectUncheckedUpdateInput;
    const row = await this.prisma.dependencyScanProject.upsert({
      where: { projectId: input.projectId },
      create: { projectId: input.projectId, ...data } as Prisma.DependencyScanProjectUncheckedCreateInput,
      update: withoutSymbolState(data),
    });
    return dependencyScanProjectFromRow(row);
  }

  async updateDependencyScanProject(
    projectId: number,
    patch: DependencyScanProjectPatch,
    guard?: { expectedScannedAt: string | null },
  ): Promise<DependencyScanProjectRecord | undefined> {
    const { count } = await this.prisma.dependencyScanProject.updateMany({
      where: { projectId, ...(guard ? { manifestScannedAt: guard.expectedScannedAt === null ? null : new Date(guard.expectedScannedAt) } : {}) },
      data: dependencyScanProjectData(patch),
    });
    return count === 0 ? undefined : this.getDependencyScanProject(projectId);
  }

  async replaceProjectManifest(projectId: number, replacement: ProjectManifestReplacement): Promise<boolean> {
    const rows = manifestRows(projectId, replacement);
    const scan = dependencyScanProjectData({ ...replacement.scan, projectId }) as Prisma.DependencyScanProjectUncheckedUpdateInput;
    return this.withSerializableRetry(async () =>
      this.prisma.$transaction(async (tx) => {
        if (replacement.expectedScannedAt !== undefined) {
          // Inside the serializable transaction: a scan that wrote the project meanwhile wins.
          const current = await tx.dependencyScanProject.findUnique({ where: { projectId } });
          if ((current?.manifestScannedAt?.toISOString() ?? null) !== replacement.expectedScannedAt) return false;
        }
        await tx.projectPackage.deleteMany({ where: { projectId } });
        await tx.projectDependency.deleteMany({ where: { consumerProjectId: projectId } });
        await tx.apiSchemaRoot.deleteMany({ where: { projectId } });
        if (rows.apiRoots.length > 0) await tx.apiSchemaRoot.createMany({ data: rows.apiRoots.map(apiSchemaRootData) });
        if (rows.packages.length > 0) await tx.projectPackage.createMany({ data: rows.packages.map(projectPackageData) });
        if (rows.dependencies.length > 0) await tx.projectDependency.createMany({ data: rows.dependencies.map(projectDependencyData) });
        await tx.dependencyScanProject.upsert({
          where: { projectId },
          create: { projectId, ...scan } as Prisma.DependencyScanProjectUncheckedCreateInput,
          update: withoutSymbolState(scan),
        });
        return true;
      }, { isolationLevel: "Serializable" }),
    );
  }

  async replaceProjectDependencies(
    consumerProjectId: number,
    dependencies: readonly ProjectDependencyInput[],
    resolvedCatalogVersion: string,
    expectedManifestSha: string | null,
  ): Promise<boolean> {
    const data = dependencies.map((dep) => projectDependencyData({ ...dep, consumerProjectId, id: randomUUID() }));
    return this.withSerializableRetry(async () =>
      this.prisma.$transaction(async (tx) => {
        // The guard first, inside the serializable transaction: a manifest rewritten meanwhile wins.
        const { count } = await tx.dependencyScanProject.updateMany({
          where: { projectId: consumerProjectId, manifestSha: expectedManifestSha },
          data: { resolvedCatalogVersion },
        });
        if (count === 0) return false;
        await tx.projectDependency.deleteMany({ where: { consumerProjectId } });
        if (data.length > 0) await tx.projectDependency.createMany({ data });
        return true;
      }, { isolationLevel: "Serializable" }),
    );
  }

  async updateProjectPackageFlags(flags: readonly ProjectPackageFlags[]): Promise<number> {
    if (flags.length === 0) return 0;
    // Compared here, not in SQL: `NOT { sourceProjectId: x }` is NULL (no match) on a NULL column.
    const current = await this.prisma.projectPackage.findMany({
      where: { projectId: { in: [...new Set(flags.map((flag) => flag.projectId))] } },
    });
    let changed = 0;
    for (const flag of flags) {
      const row = current.find(
        (candidate) => candidate.projectId === flag.projectId && candidate.ecosystem === flag.ecosystem && candidate.packageName === flag.packageName,
      );
      if (!row || (row.primary === flag.primary && row.role === flag.role && row.sourceProjectId === flag.sourceProjectId)) continue;
      const { count } = await this.prisma.projectPackage.updateMany({
        where: { projectId: flag.projectId, ecosystem: flag.ecosystem, packageName: flag.packageName },
        data: { primary: flag.primary, role: flag.role, sourceProjectId: flag.sourceProjectId },
      });
      changed += count;
    }
    return changed;
  }

  async listProjectPackages(filter: { projectId?: number } = {}): Promise<ProjectPackageRecord[]> {
    const rows = await this.prisma.projectPackage.findMany({
      ...(filter.projectId !== undefined ? { where: { projectId: filter.projectId } } : {}),
      orderBy: [{ projectId: "asc" }, { ecosystem: "asc" }, { packageName: "asc" }],
    });
    return rows.map(projectPackageFromRow);
  }

  async listProjectDependencies(filter: { consumerProjectId?: number; providerProjectId?: number }): Promise<ProjectDependencyRecord[]> {
    const rows = await this.prisma.projectDependency.findMany({
      where: {
        ...(filter.consumerProjectId !== undefined ? { consumerProjectId: filter.consumerProjectId } : {}),
        ...(filter.providerProjectId !== undefined ? { providerProjectId: filter.providerProjectId } : {}),
      },
      orderBy: [{ consumerProjectId: "asc" }, { ecosystem: "asc" }, { packageName: "asc" }, { manifestPath: "asc" }],
    });
    return rows.map(projectDependencyFromRow);
  }

  async listApiSchemaRoots(filter: { projectId?: number } = {}): Promise<ApiSchemaRootRecord[]> {
    const rows = await this.prisma.apiSchemaRoot.findMany({
      ...(filter.projectId !== undefined ? { where: { projectId: filter.projectId } } : {}),
      orderBy: [{ projectId: "asc" }, { rootPath: "asc" }],
    });
    return rows.map(apiSchemaRootFromRow);
  }

  async replaceDependencySymbolUsage(
    consumerProjectId: number,
    rows: readonly DependencySymbolUsageRecord[],
    scan: { symbolStatus: "ok"; symbolSha: string; symbolScannedAt: string },
    guard?: DependencySymbolUsageGuard,
  ): Promise<boolean> {
    const data = rows.map((row): Prisma.DependencySymbolUsageCreateManyInput => ({
      consumerProjectId,
      language: row.language,
      packageName: row.packageName,
      entry: row.entry,
      exportName: row.exportName,
      schemaRef: row.schemaRef,
      precision: row.precision,
      count: row.count,
      samplesJson: row.samples as unknown as Prisma.InputJsonValue,
      scannedSha: row.scannedSha,
      scannedAt: new Date(row.scannedAt),
    }));
    return this.withSerializableRetry(async () =>
      this.prisma.$transaction(async (tx) => {
        const claim = guard?.claim;
        if (claim) {
          const [live] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
            SELECT id FROM "Task" WHERE id = ${claim.taskId} AND "projectId" = ${consumerProjectId}
              AND trigger = 'PROFILE_DEPENDENCY_SCAN' AND status = 'RUNNING' AND "runOwner" = ${claim.runOwner}
              AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE
          `);
          if (!live) return false;
        }
        const { count } = await tx.dependencyScanProject.updateMany({
          where: { projectId: consumerProjectId, ...(guard ? { manifestSha: guard.expectedManifestSha } : {}) },
          data: { symbolStatus: scan.symbolStatus, symbolSha: scan.symbolSha, symbolScannedAt: new Date(scan.symbolScannedAt) },
        });
        if (guard && count === 0) return false;
        await tx.dependencySymbolUsage.deleteMany({ where: { consumerProjectId } });
        if (data.length > 0) await tx.dependencySymbolUsage.createMany({ data });
        return true;
      }),
    );
  }

  async pruneDependencyScope(keep: { projectIds: readonly number[]; consumerProjectIds: readonly number[] }): Promise<number> {
    const projects = [...keep.projectIds];
    const consumers = [...keep.consumerProjectIds];
    return this.withSerializableRetry(async () =>
      this.prisma.$transaction(async (tx) => {
        await tx.dependencySymbolUsage.deleteMany({ where: { NOT: { consumerProjectId: { in: consumers } } } });
        await tx.projectDependency.deleteMany({ where: { NOT: { consumerProjectId: { in: consumers } } } });
        await tx.projectDependency.deleteMany({ where: { NOT: { providerProjectId: { in: projects } } } });
        await tx.projectPackage.deleteMany({ where: { NOT: { projectId: { in: projects } } } });
        await tx.apiSchemaRoot.deleteMany({ where: { NOT: { projectId: { in: projects } } } });
        const { count } = await tx.dependencyScanProject.deleteMany({ where: { NOT: { projectId: { in: projects } } } });
        return count;
      }, { isolationLevel: "Serializable" }),
    );
  }

  async listDependencySymbolUsage(filter: { consumerProjectId?: number; packageName?: string }): Promise<DependencySymbolUsageRecord[]> {
    const rows = await this.prisma.dependencySymbolUsage.findMany({
      where: {
        ...(filter.consumerProjectId !== undefined ? { consumerProjectId: filter.consumerProjectId } : {}),
        ...(filter.packageName !== undefined ? { packageName: filter.packageName } : {}),
      },
      orderBy: [{ consumerProjectId: "asc" }, { packageName: "asc" }, { entry: "asc" }, { exportName: "asc" }],
    });
    return rows.map((row) => ({
      consumerProjectId: row.consumerProjectId,
      language: row.language === "go" ? "go" : "ts",
      packageName: row.packageName,
      entry: row.entry,
      exportName: row.exportName,
      schemaRef: row.schemaRef,
      precision: row.precision === "field" || row.precision === "text" ? row.precision : "symbol",
      count: row.count,
      samples: Array.isArray(row.samplesJson) ? (row.samplesJson as unknown as Array<{ path: string; line: number }>) : [],
      scannedSha: row.scannedSha,
      scannedAt: row.scannedAt.toISOString(),
    }));
  }

  async saveExportChangeSet(input: Omit<ExportChangeSetRecord, "id" | "computedAt">): Promise<ExportChangeSetRecord> {
    const data = {
      mergeRequestIid: input.mergeRequestIid,
      status: input.status,
      itemsJson: input.items as unknown as Prisma.InputJsonValue,
      impactJson: input.impact as unknown as Prisma.InputJsonValue,
      computedAt: new Date(),
    };
    const row = await this.prisma.exportChangeSet.upsert({
      where: { projectId_baseSha_headSha: { projectId: input.projectId, baseSha: input.baseSha, headSha: input.headSha } },
      create: { projectId: input.projectId, baseSha: input.baseSha, headSha: input.headSha, ...data },
      update: data,
    });
    return exportChangeSetFromRow(row);
  }

  async getExportChangeSet(filter: { id: string } | { projectId: number; baseSha: string; headSha: string }): Promise<ExportChangeSetRecord | undefined> {
    const row = await this.prisma.exportChangeSet.findFirst({ where: "id" in filter ? { id: filter.id } : filter });
    return row ? exportChangeSetFromRow(row) : undefined;
  }

  async listExportChangeSets(filter: { projectId: number; mergeRequestIid?: number }): Promise<ExportChangeSetRecord[]> {
    const rows = await this.prisma.exportChangeSet.findMany({
      where: { projectId: filter.projectId, ...(filter.mergeRequestIid !== undefined ? { mergeRequestIid: filter.mergeRequestIid } : {}) },
      orderBy: { computedAt: "desc" },
    });
    return rows.map(exportChangeSetFromRow);
  }

  async saveChangeNoticeDraft(input: ChangeNoticeDraftInput): Promise<ChangeNoticeRecord> {
    const data = {
      packageName: input.packageName,
      goModule: input.goModule,
      exportChangeSetId: input.exportChangeSetId,
      taskId: input.taskId,
      version: input.version,
      summary: input.summary,
      itemsJson: input.items as unknown as Prisma.InputJsonValue,
      impactJson: input.impact as unknown as Prisma.InputJsonValue,
    };
    const draft = await this.prisma.changeNotice.findFirst({
      where: { providerProjectId: input.providerProjectId, mergeRequestIid: input.mergeRequestIid, status: "draft" },
    });
    if (draft) {
      await this.prisma.changeNotice.updateMany({ where: { id: draft.id, status: "draft" }, data: { ...data, editedByUserId: null } });
      const row = await this.prisma.changeNotice.findFirst({ where: { id: draft.id } });
      if (row) return changeNoticeFromRow(row);
    }
    const row = await this.prisma.changeNotice.create({
      data: { providerProjectId: input.providerProjectId, mergeRequestIid: input.mergeRequestIid, status: "draft", ...data },
    });
    return changeNoticeFromRow(row);
  }

  async getChangeNotice(id: string): Promise<ChangeNoticeRecord | undefined> {
    const row = await this.prisma.changeNotice.findFirst({ where: { id } });
    return row ? changeNoticeFromRow(row) : undefined;
  }

  async updateChangeNotice(id: string, expectedStatus: ChangeNoticeRecord["status"], patch: ChangeNoticePatch, expectedUpdatedAt?: string): Promise<ChangeNoticeRecord | undefined> {
    const { items, publishedAt, withdrawnAt, ...rest } = patch;
    const { count } = await this.prisma.changeNotice.updateMany({
      // The reviewed revision too, when given: a draft regenerated meanwhile is not overwritten.
      where: { id, status: expectedStatus, ...(expectedUpdatedAt !== undefined ? { updatedAt: new Date(expectedUpdatedAt) } : {}) },
      data: {
        ...rest,
        ...(items !== undefined ? { itemsJson: items as unknown as Prisma.InputJsonValue } : {}),
        ...(publishedAt !== undefined ? { publishedAt: publishedAt ? new Date(publishedAt) : null } : {}),
        ...(withdrawnAt !== undefined ? { withdrawnAt: withdrawnAt ? new Date(withdrawnAt) : null } : {}),
      },
    });
    return count === 0 ? undefined : this.getChangeNotice(id);
  }

  async listChangeNotices(filter: { providerProjectIds?: readonly number[]; mergeRequestIid?: number; statuses?: readonly ChangeNoticeRecord["status"][]; createdSince?: string }): Promise<ChangeNoticeRecord[]> {
    const rows = await this.prisma.changeNotice.findMany({
      where: {
        ...(filter.providerProjectIds ? { providerProjectId: { in: [...filter.providerProjectIds] } } : {}),
        ...(filter.mergeRequestIid !== undefined ? { mergeRequestIid: filter.mergeRequestIid } : {}),
        ...(filter.statuses ? { status: { in: [...filter.statuses] } } : {}),
        ...(filter.createdSince ? { createdAt: { gte: new Date(filter.createdSince) } } : {}),
      },
    });
    return rows
      .map(changeNoticeFromRow)
      .sort((a, b) => (b.publishedAt ?? b.createdAt).localeCompare(a.publishedAt ?? a.createdAt));
  }

  async listProfileCandidatesForMaintenance(input: { staleBefore: string; dueBy: string; limit: number }): Promise<ProfileRule[]> {
    if (input.limit <= 0) return [];
    const rows = await this.prisma.profileRule.findMany({
      where: {
        status: "candidate",
        OR: [{ updatedAt: { lt: new Date(input.staleBefore) } }, { promotionDueAt: { lte: new Date(input.dueBy) } }],
      },
      include: PROFILE_RULE_INCLUDE,
      orderBy: [{ scopeKind: "asc" }, { scopeRef: "asc" }, { seq: "asc" }],
      take: input.limit,
    });
    return rows.map(profileRuleFromRow);
  }

  async rollProfileHarvestMonth(monthKey: string): Promise<number> {
    const otherMonth = { OR: [{ monthKey: null }, { monthKey: { not: monthKey } }] };
    // The pause first: the second update moves monthKey, after which these rows no longer match.
    await this.prisma.profileHarvestState.updateMany({
      where: { ...otherMonth, pausedReason: "monthly_cap" },
      data: { pausedReason: null },
    });
    const { count } = await this.prisma.profileHarvestState.updateMany({
      where: otherMonth,
      data: { monthKey, monthTokens: 0, updatedAt: new Date() },
    });
    return count;
  }

  async settleProfileHarvestTokens(projectId: number, taskId: string, monthKey: string, tokens: number): Promise<ProfileHarvestStateRecord> {
    return this.withSerializableRetry(() => this.prisma.$transaction(async tx => {
      const task = await tx.task.findUnique({ where: { id: taskId } });
      const previous = await tx.profileHarvestState.findUnique({ where: { projectId } });
      const value = task?.payloadJson;
      const payload = value && typeof value === "object" && !Array.isArray(value) ? value : {};
      if (task?.trigger !== "PROFILE_HARVEST" || task.projectId !== projectId ||
          typeof payload[PROFILE_HARVEST_TOKENS_SETTLED_KEY] === "number" ||
          (previous?.monthKey && previous.monthKey > monthKey)) {
        return previous ? profileHarvestStateFromRow(previous) : defaultProfileHarvestState(projectId);
      }
      await tx.task.update({ where: { id: taskId }, data: {
        payloadJson: toJson({ ...payload, [PROFILE_HARVEST_TOKENS_SETTLED_KEY]: tokens }),
      } });
      const state = await tx.profileHarvestState.upsert({
        where: { projectId },
        create: { projectId, monthKey, monthTokens: tokens },
        update: { monthKey, monthTokens: previous?.monthKey === monthKey ? { increment: tokens } : tokens },
      });
      return profileHarvestStateFromRow(state);
    }, { isolationLevel: "Serializable" }));
  }

  async getProfileBackfill(projectId: number): Promise<ProfileBackfillRecord | undefined> {
    const row = await this.prisma.profileBackfill.findUnique({ where: { projectId } });
    return row ? profileBackfillFromRow(row) : undefined;
  }

  async createProfileBackfill(input: ProfileBackfillCreateInput): Promise<{ created: boolean; backfill: ProfileBackfillRecord }> {
    // ON CONFLICT DO NOTHING on the primary key: two clicks start one backfill.
    const record = newProfileBackfill(input, new Date().toISOString());
    const { count } = await this.prisma.profileBackfill.createMany({ data: [profileBackfillCreateData(record)], skipDuplicates: true });
    const backfill = await this.getProfileBackfill(input.projectId);
    if (!backfill) throw new Error(`Profile backfill for project ${input.projectId} vanished after create`);
    return { created: count > 0, backfill };
  }

  async updateProfileBackfill(projectId: number, patch: ProfileBackfillPatch, guard: ProfileBackfillGuard = {}): Promise<ProfileBackfillRecord | undefined> {
    // One conditional UPDATE: the guard and the write cannot be split by another writer.
    const { count } = await this.prisma.profileBackfill.updateMany({
      where: {
        projectId,
        ...(guard.statuses ? { status: { in: [...guard.statuses] } } : {}),
        ...(guard.currentTaskId !== undefined ? { currentTaskId: guard.currentTaskId } : {}),
        ...(guard.tokenBudget !== undefined ? { tokenBudget: guard.tokenBudget } : {}),
        ...(guard.total !== undefined ? { total: guard.total } : {}),
      },
      data: profileBackfillUpdateData(patch),
    });
    return count > 0 ? this.getProfileBackfill(projectId) : undefined;
  }

  async listDueProfileBackfills(now: string, limit: number): Promise<ProfileBackfillRecord[]> {
    if (limit <= 0) return [];
    const rows = await this.prisma.profileBackfill.findMany({
      where: { status: "running", OR: [{ nextBatchAt: null }, { nextBatchAt: { lte: new Date(now) } }] },
      orderBy: [{ nextBatchAt: { sort: "asc", nulls: "first" } }, { projectId: "asc" }],
      take: limit,
    });
    return rows.map(profileBackfillFromRow);
  }

  async listPausedProfileBackfillsWithBatch(): Promise<number[]> {
    const rows = await this.prisma.profileBackfill.findMany({ where: { status: "paused", currentTaskId: { not: null } }, take: 1000 });
    return rows.map((row) => row.projectId);
  }

  async getProjectTaskSummary(projectId: number): Promise<ProjectTaskSummary> {
    const reviewWhere = { projectId, trigger: { in: [...PROFILE_REVIEW_TRIGGERS] }, mergeRequestIid: { not: null } };
    const [first, firstUsage, firstReview, reviewed] = await Promise.all([
      this.prisma.task.findFirst({ where: { projectId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
      // Tasks are purged after terminalTaskTtlDays; token usage events are kept.
      this.prisma.tokenUsageEvent.findMany({ where: { projectId, ...executionUsage }, orderBy: { timestamp: "asc" }, take: 1 }),
      this.prisma.task.findFirst({ where: reviewWhere, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
      this.prisma.task.findMany({
        where: reviewWhere,
        distinct: ["mergeRequestIid"],
        select: { mergeRequestIid: true },
      }) as unknown as Promise<Array<{ mergeRequestIid: number | null }>>,
    ]);
    const iids = [...new Set(reviewed.map((row) => row.mergeRequestIid).filter((iid): iid is number => iid !== null))].sort((a, b) => a - b);
    const starts = [first?.createdAt, firstUsage[0]?.timestamp].filter((at): at is Date => at instanceof Date);
    const firstAt = starts.length > 0 ? new Date(Math.min(...starts.map((at) => at.getTime()))) : undefined;
    return {
      ...(firstAt ? { firstTaskAt: toIso(firstAt) } : {}),
      ...(firstReview ? { reviewTasksRetainedFrom: toIso(firstReview.createdAt) } : {}),
      reviewedMergeRequestIids: iids,
    };
  }

  async listProjectTasksByTrigger(projectId: number, trigger: TriggerType, limit: number): Promise<Task[]> {
    if (limit <= 0) return [];
    const rows = await this.prisma.task.findMany({
      where: { projectId, trigger },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    });
    return rows.map(taskFromRow);
  }

  async listProjectQueueHistory(input: ProjectQueueHistoryQuery) {
    const rows = await this.prisma.task.findMany({
      where: {
        projectId: input.projectId, trigger: input.trigger, ...agentFields(input.agent), privateReviewQuestion: false,
        status: { notIn: ["CANCELLED", "IGNORED"] },
        createdAt: { gte: new Date(input.since), lt: new Date(input.before) },
        startedAt: { lt: new Date(input.before) },
      },
      select: { createdAt: true, startedAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: input.limit,
    });
    return rows.map(row => ({ createdAt: row.createdAt.toISOString(), startedAt: row.startedAt!.toISOString() }));
  }

  async listIntegratedProjectIds(): Promise<number[]> {
    // The (projectId, …) indexes lead with projectId: one grouped scan, no new index (§2.7.1).
    const groups = await this.prisma.task.groupBy({
      by: ["projectId"],
      _count: { _all: true },
      where: { trigger: { notIn: [...PROFILE_SYSTEM_TRIGGERS] } },
    });
    return groups.map((group) => group.projectId).sort((a, b) => a - b);
  }

  async listConnectedProjects(projectIds?: readonly number[]): Promise<ConnectedProject[]> {
    if (projectIds?.length === 0) return [];
    const scope = projectIds ? Prisma.sql`AND "projectId" IN (${Prisma.join(projectIds)})` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<Array<{
      projectId: number;
      taskPath: string | null;
      taskStatus: NonNullable<ConnectedProject["lastTask"]>["status"] | null;
      taskAt: Date | null;
      action: string | null;
      receiptPath: string | null;
      receiptAt: Date | null;
    }>>(Prisma.sql`
      WITH last_task AS (
        SELECT DISTINCT ON ("projectId") "projectId", "projectPath", status, "createdAt"
        FROM "Task"
        WHERE "projectId" > 0 AND NOT "privateReviewQuestion" ${scope}
          AND trigger NOT IN (${Prisma.join(CATALOG_INTERNAL_TRIGGERS.map((trigger) => Prisma.sql`${trigger}::"TriggerType"`))})
        ORDER BY "projectId", "createdAt" DESC, id DESC
      ), last_receipt AS (
        SELECT DISTINCT ON ("projectId") "projectId", action, detail, "createdAt"
        FROM "AuditEvent"
        WHERE "projectId" > 0 AND source = 'console' ${scope}
          AND ((action = 'repo_connect' AND result ~ ${CONNECTED_RECEIPT_PATTERN})
            OR (action = 'repo_disconnect' AND result ~ ${DISCONNECTED_RECEIPT_PATTERN}))
        ORDER BY "projectId", "createdAt" DESC, id DESC
      )
      SELECT "projectId", t."projectPath" AS "taskPath", t.status AS "taskStatus", t."createdAt" AS "taskAt",
        r.action, r.detail AS "receiptPath", r."createdAt" AS "receiptAt"
      FROM last_task t FULL JOIN last_receipt r USING ("projectId")
      ORDER BY "projectId"
    `);
    return rows.flatMap(({ projectId, taskPath, taskStatus, taskAt, action, receiptPath, receiptAt }) => {
      const task = taskPath !== null && taskStatus && taskAt
        ? { path: taskPath, status: taskStatus, createdAt: toIso(taskAt) } : undefined;
      const receipt = receiptAt ? { connected: action === "repo_connect", path: receiptPath ?? undefined, createdAt: toIso(receiptAt) } : undefined;
      const project = connectedProject(projectId, task, receipt);
      return project ? [project] : [];
    });
  }

  async listFindingOutcomes(projectId: number, options: { since?: string } = {}): Promise<FindingOutcomeRecord[]> {
    const rows = await this.prisma.findingOutcome.findMany({
      where: { projectId, ...(options.since ? { decidedAt: { gte: new Date(options.since) } } : {}) },
      orderBy: [{ decidedAt: "asc" }, { reviewTaskId: "asc" }, { findingIndex: "asc" }],
    });
    return rows.map(findingOutcomeFromRow);
  }

  async getSkillSource(name: string, options: { includeDeleted?: boolean } = {}): Promise<SkillSourceRecord | undefined> {
    const row = await this.prisma.skillSource.findUnique({ where: { name } });
    if (!row || (row.deletedAt && !options.includeDeleted)) {
      return undefined;
    }
    return skillSourceFromRow(row);
  }

  async listSkillSources(options: { includeDeleted?: boolean } = {}): Promise<SkillSourceRecord[]> {
    const rows = await this.prisma.skillSource.findMany({
      ...(options.includeDeleted ? {} : { where: { deletedAt: null } }),
      orderBy: { createdAt: "desc" },
    });
    return rows.map(skillSourceFromRow);
  }

  async createSkillSource(input: CreateSkillSourceInput): Promise<SkillSourceRecord> {
    const existing = await this.prisma.skillSource.findUnique({ where: { name: input.name } });
    if (existing) {
      if (!skillSourceNameReleased(skillSourceFromRow(existing))) {
        throw new SkillSourceConflictError(`包名 ${input.name} 已被占用`);
      }
      // Cascades the old package's imports: a reused name is a new package.
      await this.prisma.skillSource.delete({ where: { name: input.name } });
    }
    try {
      return skillSourceFromRow(await this.prisma.skillSource.create({
        data: {
          name: input.name,
          incarnation: randomUUID(),
          owner: input.owner,
          ownerUserId: input.ownerUserId ?? null,
          ownerGroupPath: input.ownerGroupPath ?? null,
          marketplaceName: input.marketplaceName ?? null,
          pluginName: input.pluginName ?? null,
          kind: input.kind,
          location: input.location,
          ref: input.ref ?? null,
          subdir: input.subdir ?? null,
          description: input.description ?? null,
        },
      }));
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new SkillSourceConflictError(`包名 ${input.name} 已被占用`);
      }
      throw error;
    }
  }

  async updateSkillSource(name: string, patch: SkillSourcePatch): Promise<SkillSourceRecord | undefined> {
    const { clear, manifest, lastSyncedAt, deletedAt, expectGeneration, ...fields } = patch;
    const current = await this.prisma.skillSource.findUnique({ where: { name } });
    if (!current || (expectGeneration !== undefined && current.generation !== expectGeneration)) {
      return undefined;
    }
    const before = skillSourceFromRow(current);
    const after = {
      location: fields.location ?? before.location,
      ref: clear?.includes("ref") ? undefined : fields.ref ?? before.ref,
      subdir: clear?.includes("subdir") ? undefined : fields.subdir ?? before.subdir,
    };
    const data: Prisma.SkillSourceUpdateInput = {
      ...(skillSourceConfigChanged(before, after) ? { generation: { increment: 1 } } : {}),
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
      ...(manifest !== undefined ? { manifestJson: toJson(manifest) } : {}),
      ...(lastSyncedAt !== undefined ? { lastSyncedAt: new Date(lastSyncedAt) } : {}),
      ...(deletedAt !== undefined ? { deletedAt: new Date(deletedAt) } : {}),
      ...Object.fromEntries((clear ?? []).map((key) => [key, null])),
    };
    try {
      // The generation in `where` makes the CAS atomic against a concurrent
      // config change between the read above and this write.
      return skillSourceFromRow(await this.prisma.skillSource.update({
        where: { name, ...(expectGeneration !== undefined ? { generation: expectGeneration } : {}) },
        data,
      }));
    } catch (error) {
      if (isRecordNotFound(error)) return undefined;
      throw error;
    }
  }

  async deleteSkillSource(name: string): Promise<boolean> {
    try {
      // SkillImport rows go with it (FK cascade).
      await this.prisma.skillSource.delete({ where: { name } });
      return true;
    } catch (error) {
      if (isRecordNotFound(error)) return false;
      throw error;
    }
  }

  async listSkillImports(scopes: readonly SkillImportScope[]): Promise<SkillImportRecord[]> {
    // `OR: []` matches every row in Prisma.
    if (scopes.length === 0) return [];
    const rows = await this.prisma.skillImport.findMany({
      where: { OR: scopes.map((scope) => ({ scopeKind: scope.scopeKind, scopeRef: scope.scopeRef })) },
    });
    return rows.map(skillImportFromRow);
  }

  async addSkillImport(scope: SkillImportScope, sourceName: string, importedByUserId?: number): Promise<SkillImportRecord> {
    const row = await this.prisma.skillImport.upsert({
      where: { scopeKind_scopeRef_sourceName: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef, sourceName } },
      create: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef, sourceName, importedByUserId: importedByUserId ?? null },
      update: {},
    });
    return skillImportFromRow(row);
  }

  async listSkillBindings(scopes: readonly SkillBindingScope[]): Promise<SkillBindingRecord[]> {
    // `OR: []` matches every row in Prisma.
    if (scopes.length === 0) return [];
    const rows = await this.prisma.skillBinding.findMany({ where: { OR: scopes.map(skillBindingWhere) } });
    return rows.map(skillBindingFromRow);
  }

  async listAllSkillBindings(): Promise<SkillBindingRecord[]> {
    return (await this.prisma.skillBinding.findMany({})).map(skillBindingFromRow);
  }

  async putSkillBinding(scope: SkillBindingScope, input: SkillBindingInput, updatedByUserId?: number): Promise<SkillBindingRecord> {
    const where = skillBindingWhere(scope);
    const data = {
      roles: toJson(input.roles),
      extraSkills: toJson(input.extraSkills),
      ...(updatedByUserId !== undefined ? { updatedByUserId } : {}),
    };
    const run = async (): Promise<SkillBindingRecord> => {
      const current = await this.prisma.skillBinding.findFirst({ where });
      if (!current) {
        return skillBindingFromRow(await this.prisma.skillBinding.create({
          data: { scopeKind: scope.scopeKind, scopeRef: where.scopeRef, ...data },
        }));
      }
      return skillBindingFromRow(await this.prisma.skillBinding.update({ where: { id: current.id }, data }));
    };
    try {
      return await run();
    } catch (error) {
      // A concurrent creator won the unique index; the retry updates their row.
      if (isUniqueConstraintViolation(error)) return run();
      throw error;
    }
  }

  async deleteSkillBinding(scope: SkillBindingScope): Promise<boolean> {
    const { count } = await this.prisma.skillBinding.deleteMany({ where: skillBindingWhere(scope) });
    return count > 0;
  }

  async removeSkillImport(scope: SkillImportScope, sourceName: string): Promise<boolean> {
    const { count } = await this.prisma.skillImport.deleteMany({
      where: { scopeKind: scope.scopeKind, scopeRef: scope.scopeRef, sourceName },
    });
    return count > 0;
  }

  async resolveLatestOpenMergeRequestSession(
    projectId: number,
    mergeRequestIid: number,
    now: string,
  ): Promise<OpenMergeRequestSession | undefined> {
    const rows = await this.prisma.agentSession.findMany({
      where: {
        status: "OPEN",
        expiresAt: { gt: new Date(now) },
      },
      orderBy: [
        { createdAt: "desc" },
        { taskId: "desc" },
      ],
    });
    for (const row of rows.sort(compareOpenSessionRows)) {
      const taskRow = await this.prisma.task.findUnique({ where: { id: row.taskId } });
      if (!taskRow || taskRow.projectId !== projectId || taskRow.mergeRequestIid !== mergeRequestIid) {
        continue;
      }
      return { task: taskFromRow(taskRow), session: sessionFromRow(row) };
    }
    return undefined;
  }

  bindDockerLiveTurnNote(input: DockerLiveTurnNoteInput): Promise<boolean> {
    return bindDockerLiveTurnNote(this.prisma, input);
  }

  async listOpenMergeRequestSessions(projectId: number, mergeRequestIid: number): Promise<OpenMergeRequestSession[]> {
    const rows = await this.prisma.agentSession.findMany({
      where: { status: "OPEN", task: { projectId, mergeRequestIid } },
      orderBy: { createdAt: "asc" },
    });
    const sessions: OpenMergeRequestSession[] = [];
    for (const row of rows) {
      const taskRow = await this.prisma.task.findUnique({ where: { id: row.taskId } });
      if (taskRow?.projectId === projectId && taskRow.mergeRequestIid === mergeRequestIid) {
        sessions.push({ task: taskFromRow(taskRow), session: sessionFromRow(row) });
      }
    }
    return sessions;
  }

  private async writeSessionExpiryAudit(tx: PrismaTaskStoreTransactionClient, identity: ExpiredSession, via: SessionExpirySource): Promise<void> {
    const task = await tx.task.findUnique({ where: { id: identity.taskId },
      select: { projectId: true, mergeRequestIid: true, issueIid: true } });
    if (!task) throw new Error("Expired Session task disappeared during close");
    await tx.auditEvent.create({ data: sessionExpiryAudit(identity, task, via) });
  }

  async closeExpiredOpenSessions(now: string, target?: ExpiringSessionTarget, onRowFailure?: (taskId: string) => void): Promise<ExpiredSession[]> {
    const rows = await this.prisma.agentSession.findMany({
      where: {
        ...(target ? { id: target.id, taskId: target.taskId, createdAt: new Date(target.createdAt) } : {}),
        status: "OPEN", expiresAt: { lte: new Date(now) },
      },
      select: { id: true, taskId: true, expiresAt: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    });
    const closed: ExpiredSession[] = [];
    for (const row of rows) {
      const identity = { id: row.id, taskId: row.taskId, expiresAt: row.expiresAt.toISOString(), createdAt: row.createdAt.toISOString() };
      try {
        const changed = await this.prisma.$transaction(async tx => {
          const result = await tx.agentSession.updateMany({
            where: { id: row.id, taskId: row.taskId, status: "OPEN", expiresAt: row.expiresAt, createdAt: row.createdAt },
            data: { status: "CLOSED" },
          });
          if (result.count !== 1) return false;
          await this.writeSessionExpiryAudit(tx, identity, target?.via ?? "sweep");
          return true;
        });
        if (changed) closed.push(identity);
      } catch (error) {
        if (!onRowFailure) throw error;
        onRowFailure(identity.taskId);
      }
    }
    return closed;
  }

  async closeOpenSessions(now = new Date().toISOString(), onRowFailure?: (taskId: string) => void): Promise<string[]> {
    const nowMs = Date.parse(now);
    const rows = await this.prisma.agentSession.findMany({
      where: { status: "OPEN", axRuntime: { is: null } },
      orderBy: { createdAt: "asc" },
    });
    const closed: string[] = [];
    for (const row of rows) {
      let expiredAuditAttempted = false;
      try {
        // The common live-owner path need not lock a Task that its terminal is using.
        if (row.expiresAt.getTime() > nowMs && await hasLiveDockerSessionOwner(this.prisma, row)) continue;
        const changed = await this.prisma.$transaction(async tx => {
          // Match AX claim's lock order and recheck a runtime created after the snapshot.
          await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${row.taskId} FOR UPDATE`);
          await tx.$queryRaw(Prisma.sql`SELECT id FROM "AgentSession" WHERE "taskId" = ${row.taskId} FOR UPDATE`);
          const current = await tx.agentSession.findUnique({ where: { taskId: row.taskId }, include: { axRuntime: true } });
          if (!current || current.id !== row.id || current.createdAt.getTime() !== row.createdAt.getTime()
              || current.status !== "OPEN" || current.axRuntime) return false;
          if (current.expiresAt.getTime() > nowMs && await hasLiveDockerSessionOwner(tx, current)) return false;
          if ((await tx.agentSession.updateMany({ where: { id: row.id, status: "OPEN" }, data: { status: "CLOSED" } })).count !== 1) return false;
          if (current.expiresAt.getTime() <= nowMs) {
            expiredAuditAttempted = true;
            await this.writeSessionExpiryAudit(tx, {
              id: current.id, taskId: current.taskId, expiresAt: current.expiresAt.toISOString(), createdAt: current.createdAt.toISOString(),
            }, "startup");
          }
          return true;
        });
        if (changed) closed.push(row.taskId);
      } catch (error) {
        // Unknown and still-live sessions cannot safely survive startup reconciliation.
        if (!expiredAuditAttempted || !onRowFailure) throw error;
        onRowFailure(row.taskId);
      }
    }
    return closed;
  }

  async setSkills(taskId: string, snapshots: SkillSnapshot[]): Promise<void> {
    await this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.skillSnapshot.deleteMany({ where: { taskId } });
        if (snapshots.length === 0) {
          return;
        }
        await tx.skillSnapshot.createMany({
          data: snapshots.map((snapshot) => ({
            id: snapshot.id,
            taskId,
            name: snapshot.name,
            source: snapshot.source,
            contentHash: snapshot.contentHash,
            content: snapshot.content,
            filePath: snapshot.filePath ?? null,
            packageName: snapshot.packageName ?? null,
            packageSha: snapshot.packageSha ?? null,
            role: snapshot.role ?? null,
            createdAt: new Date(snapshot.createdAt),
          })),
        });
      }, { isolationLevel: "Serializable", timeout: SNAPSHOT_WRITE_TIMEOUT_MS }),
    );
  }

  async getSkills(taskId: string): Promise<SkillSnapshot[]> {
    const rows = await this.prisma.skillSnapshot.findMany({
      where: { taskId },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(skillFromRow);
  }

  async setPromptBlocks(taskId: string, blocks: PromptBlockSnapshotInput[]): Promise<void> {
    // Replace wholesale in one transaction: a task can build its prompt more
    // than once (a retry, a resumed session), and a partial overwrite would
    // interleave blocks from two different prompts under one task.
    await this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.promptBlockSnapshot.deleteMany({ where: { taskId } });
        if (blocks.length === 0) {
          return;
        }
        await tx.promptBlockSnapshot.createMany({
          data: blocks.map((block) => ({
            id: `${taskId}:${block.ordinal}`,
            taskId,
            ordinal: block.ordinal,
            blockId: block.blockId,
            contentHash: block.contentHash,
            content: block.content,
          })),
        });
      }, { isolationLevel: "Serializable", timeout: SNAPSHOT_WRITE_TIMEOUT_MS }),
    );
  }

  async listPromptBlockOrdinals(taskId: string): Promise<Array<{ ordinal: number; contentHash: string }>> {
    // `select` keeps the content column out of the query entirely — the point
    // of this method is to avoid reading it. The hash is a fixed 64 bytes and
    // is what lets the caller reject text that no longer matches the task's
    // recorded composition.
    const rows = await this.prisma.promptBlockSnapshot.findMany({
      where: { taskId },
      orderBy: { ordinal: "asc" },
      select: { ordinal: true, contentHash: true },
    });
    return rows.map((row) => ({ ordinal: row.ordinal, contentHash: row.contentHash }));
  }

  async getPromptBlock(taskId: string, ordinal: number): Promise<PromptBlockSnapshot | undefined> {
    const rows = await this.prisma.promptBlockSnapshot.findMany({
      where: { taskId, ordinal },
      take: 1,
    });
    const row = rows[0];
    return row ? promptBlockFromRow(row) : undefined;
  }

  async getPromptBlocks(taskId: string): Promise<PromptBlockSnapshot[]> {
    const rows = await this.prisma.promptBlockSnapshot.findMany({
      where: { taskId },
      orderBy: { ordinal: "asc" },
    });
    return rows.map(promptBlockFromRow);
  }

  async saveGitLabContextSnapshot(snapshot: GitLabContextSnapshot): Promise<GitLabContextSnapshot> {
    const row = await this.prisma.gitLabContextSnapshot.create({
      data: contextSnapshotData(snapshot),
    });
    return contextSnapshotFromRow(row);
  }

  /**
   * Pages deliberately: a long-running task writes tens of thousands of log
   * rows. Loading them all at once would put the whole log table of a busy worker in
   * memory at the moment the run ends.
   */
  async redactStoredTaskText(
    taskId: string,
    redactors: { text: SecretRedactor; snapshot: SecretRedactor },
  ): Promise<RedactStoredTaskTextResult> {
    const result: RedactStoredTaskTextResult = { logs: 0, promptBlocks: 0, contextSnapshots: 0 };
    if (redactStoredTaskTextIsNoop(redactors)) {
      return result;
    }
    if (redactors.text.rewrites) {
      let scanned = 0;
      let cursor: string | undefined;
      const maxLogs = this.redactScanMaxLogs;
      const maxWrites = this.redactScanMaxLogWrites;
      const pageSize = this.redactScanLogPage;
      while (scanned < maxLogs) {
        const rows: PrismaAgentLogRow[] = await this.prisma.agentLog.findMany({
          where: { taskId },
          orderBy: [{ sequence: "asc" }],
          take: pageSize,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        if (rows.length === 0) {
          break;
        }
        let writeCapped = false;
        for (const row of rows) {
          const message = redactors.text.redact(row.message);
          if (message !== row.message) {
            if (result.logs >= maxWrites) {
              writeCapped = true;
              break;
            }
            await this.prisma.agentLog.update({ where: { id: row.id }, data: { message } });
            result.logs += 1;
          }
        }
        if (writeCapped) {
          result.logScanTruncated = true;
          break;
        }
        scanned += rows.length;
        cursor = rows[rows.length - 1]!.id;
        if (rows.length < pageSize) {
          break;
        }
        // A full page that exhausts the ceiling MAY leave rows unseen. Probing
        // one row past the cursor separates "stopped early" from "the row count
        // happened to be an exact multiple of the page size and we are done" —
        // without the probe the latter raises a truncation warning that is
        // simply false, which is the opposite of what this flag is for.
        if (scanned >= maxLogs) {
          const more: PrismaAgentLogRow[] = await this.prisma.agentLog.findMany({
            where: { taskId },
            orderBy: [{ sequence: "asc" }],
            take: 1,
            cursor: { id: cursor },
            skip: 1,
          });
          if (more.length > 0) {
            result.logScanTruncated = true;
          }
        }
      }
      const blocks = await this.prisma.promptBlockSnapshot.findMany({ where: { taskId } });
      for (const block of blocks) {
        const content = redactors.text.redact(block.content);
        if (content !== block.content) {
          // contentHash untouched on purpose: it hashes the ORIGINAL text and
          // is what proves which prompt the runner actually received.
          await this.prisma.promptBlockSnapshot.update({ where: { id: block.id }, data: { content } });
          result.promptBlocks += 1;
        }
      }
    }
    if (redactors.snapshot.rewrites) {
      const snapshots = await this.prisma.gitLabContextSnapshot.findMany({ where: { taskId } });
      for (const row of snapshots) {
        const payload = contextSnapshotFromRow(row);
        const redacted = redactDeep(payload, redactors.snapshot);
        if (JSON.stringify(redacted) !== JSON.stringify(payload)) {
          await this.prisma.gitLabContextSnapshot.update({
            where: { id: row.id },
            data: { payloadJson: toJson(redacted) },
          });
          result.contextSnapshots += 1;
        }
      }
    }
    return result;
  }

  async getGitLabContextSnapshot(id: string): Promise<GitLabContextSnapshot | undefined> {
    const row = await this.prisma.gitLabContextSnapshot.findUnique({ where: { id } });
    return row ? contextSnapshotFromRow(row) : undefined;
  }

  async getLatestGitLabContextSnapshotForTask(taskId: string): Promise<GitLabContextSnapshot | undefined> {
    const row = await this.prisma.gitLabContextSnapshot.findFirst({
      where: { taskId },
      orderBy: { contextFetchedAt: "desc" },
    });
    return row ? contextSnapshotFromRow(row) : undefined;
  }

  createIssuePlanArtifact(input: CreateIssuePlanArtifactInput): Promise<IssuePlanArtifact>;
  createIssuePlanArtifact(input: CreateIssuePlanArtifactInput, liveRunOwner: string): Promise<IssuePlanArtifact | undefined>;
  async createIssuePlanArtifact(input: CreateIssuePlanArtifactInput, liveRunOwner?: string): Promise<IssuePlanArtifact | undefined> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        if (liveRunOwner !== undefined) {
          const [owned] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
            SELECT id FROM "Task" WHERE id = ${input.taskId} AND status = 'RUNNING' AND "runOwner" = ${liveRunOwner}
              AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE
          `);
          if (!owned) return undefined;
        }
        const now = new Date();
        await tx.issuePlanArtifact.updateMany({
          where: {
            projectId: input.projectId,
            issueIid: input.issueIid,
            approvalStatus: "PENDING",
          },
          data: {
            approvalStatus: "SUPERSEDED",
            supersededAt: now,
          },
        });
        const row = await tx.issuePlanArtifact.create({
          data: issuePlanArtifactCreateData(input),
        });
        return issuePlanArtifactFromRow(row);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async getIssuePlanArtifact(id: string): Promise<IssuePlanArtifact | undefined> {
    const row = await this.prisma.issuePlanArtifact.findUnique({ where: { id } });
    return row ? issuePlanArtifactFromRow(row) : undefined;
  }

  async getIssuePlanArtifactForTask(taskId: string): Promise<IssuePlanArtifact | undefined> {
    const row = await this.prisma.issuePlanArtifact.findFirst({ where: { taskId }, orderBy: { createdAt: "desc" } });
    return row ? issuePlanArtifactFromRow(row) : undefined;
  }

  async getIssuePlanArtifactForSourceToken(id: string, sourceTokenHash: string): Promise<IssuePlanArtifact | undefined> {
    const row = await this.prisma.issuePlanArtifact.findFirst({
      where: { id, sourceTokenHash },
    });
    return row ? issuePlanArtifactFromRow(row) : undefined;
  }

  async getLatestIssuePlanArtifact(projectId: number, issueIid: number): Promise<IssuePlanArtifact | undefined> {
    const row = await this.prisma.issuePlanArtifact.findFirst({
      where: {
        projectId,
        issueIid,
        approvalStatus: { not: "SUPERSEDED" },
      },
      orderBy: { createdAt: "desc" },
    });
    return row ? issuePlanArtifactFromRow(row) : undefined;
  }

  async listPendingPlanArtifacts(): Promise<PendingPlanArtifact[]> {
    const effective = Prisma.join(EFFECTIVE_DIRECT_IMPLEMENTATION_STATUSES.map((status) => Prisma.sql`${status}::"TaskStatus"`));
    const [issueRows, mergeRequestRows] = await Promise.all([
      this.prisma.$queryRaw<PrismaIssuePlanArtifactRow[]>(Prisma.sql`
        SELECT p.* FROM "IssuePlanArtifact" p
        WHERE p."approvalStatus" = 'PENDING' AND NOT EXISTS (
          SELECT 1 FROM "Task" t
          WHERE t."projectId" = p."projectId" AND t."issueIid" = p."issueIid"
            AND t.trigger = 'ISSUE_PLANNED_IMPLEMENTATION' AND t.status IN (${effective})
            AND t."createdAt" > p."createdAt"
        )
      `),
      // Rank before filtering by approval status. An archived newer head must not
      // expose its predecessor when lifecycle data is missing or arrives late.
      this.prisma.$queryRaw<PrismaMergeRequestPlanArtifactRow[]>(Prisma.sql`
        SELECT p.*
        FROM "MergeRequestPlanArtifact" p
        LEFT JOIN "MergeRequestLifecycle" l USING ("projectId", "mergeRequestIid")
        WHERE p."approvalStatus" = 'PENDING'
          AND (l.key IS NULL OR (l.status = 'OPEN' AND l.generation = p.generation))
          AND (NULLIF(l."headSha", '') IS NULL OR l."headSha" = p."headSha")
          AND p.id = (
            SELECT a.id FROM "MergeRequestPlanArtifact" a
            WHERE a."projectId" = p."projectId" AND a."mergeRequestIid" = p."mergeRequestIid"
            ORDER BY a.generation DESC, a."createdAt" DESC, (a."approvalStatus" = 'SUPERSEDED'), a.id DESC LIMIT 1
          )
          AND NOT EXISTS (
            SELECT 1 FROM "Task" t
            WHERE t."projectId" = p."projectId" AND t."mergeRequestIid" = p."mergeRequestIid"
              AND t."headSha" = p."headSha" AND COALESCE(t.generation, 1) = p.generation
              AND t.trigger IN ('SLASH_FIX', 'SLASH_BATCH') AND t.status IN (${effective})
              AND t."commandJson"->>'kind' IN ('fix', 'batch') AND t."commandJson" @> '{"noPlan":true}'::jsonb
              AND t."createdAt" > p."createdAt"
          )
      `),
    ]);
    const issueArtifacts = issueRows.map(issuePlanArtifactFromRow);
    const mergeRequestArtifacts = mergeRequestRows.map(mergeRequestPlanArtifactFromRow);
    const taskIds = [...new Set([...issueArtifacts, ...mergeRequestArtifacts].map((artifact) => artifact.taskId))];
    const taskRows = taskIds.length > 0
      ? await this.prisma.task.findMany({ where: { id: { in: taskIds } } })
      : [];
    const tasksById = new Map(taskRows.map((row) => [row.id, taskFromRow(row)]));
    return [
      ...issueArtifacts.map((artifact) => {
        const task = tasksById.get(artifact.taskId);
        return task ? { type: "issue" as const, artifact, task } : undefined;
      }),
      ...mergeRequestArtifacts.map((artifact) => {
        const task = tasksById.get(artifact.taskId);
        return task ? { type: "merge_request" as const, artifact, task } : undefined;
      }),
    ]
      .filter((entry): entry is PendingPlanArtifact => Boolean(entry))
      .sort((left, right) => right.artifact.createdAt.localeCompare(left.artifact.createdAt));
  }

  async updateIssuePlanArtifactAnnotation(
    input: UpdateIssuePlanArtifactAnnotationInput,
  ): Promise<IssuePlanArtifact | undefined> {
    const result = await this.prisma.issuePlanArtifact.updateMany({
      where: { id: input.artifactId },
      data: {
        plannotatorUrl: input.plannotatorUrl,
        plannotatorJson: input.plannotatorJson === undefined ? undefined : toJson(input.plannotatorJson),
      },
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getIssuePlanArtifact(input.artifactId);
  }

  async supersedeIssuePlanArtifact(id: string): Promise<IssuePlanArtifact | undefined> {
    const result = await this.prisma.issuePlanArtifact.updateMany({
      where: { id, approvalStatus: "PENDING" },
      data: {
        approvalStatus: "SUPERSEDED",
        supersededAt: new Date(),
      },
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getIssuePlanArtifact(id);
  }

  async approveIssuePlanArtifact(input: ApproveIssuePlanArtifactInput): Promise<ApproveIssuePlanArtifactResult> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const current = await tx.issuePlanArtifact.findUnique({ where: { id: input.artifactId } });
        if (!current) {
          throw new Error(`Issue plan artifact ${input.artifactId} not found`);
        }
        const latest = await tx.issuePlanArtifact.findFirst({
          where: {
            projectId: current.projectId,
            issueIid: current.issueIid,
            approvalStatus: { not: "SUPERSEDED" },
          },
          orderBy: { createdAt: "desc" },
        });
        if (latest?.id !== current.id || current.approvalStatus === "SUPERSEDED") {
          return { status: "stale", artifact: issuePlanArtifactFromRow(current) };
        }
        if (input.expectedPendingPlan && (!matchesPendingPlanVersion(current, input.expectedPendingPlan) ||
            await tx.task.findFirst({ where: activePlanAsideFrom(current), select: { id: true } }))) {
          return { status: "stale", artifact: issuePlanArtifactFromRow(current) };
        }
        if (current.implementationTaskId || current.approvalStatus === "APPROVED") {
          return { status: "duplicate", artifact: issuePlanArtifactFromRow(current) };
        }
        const approved = await tx.issuePlanArtifact.update({
          where: { id: current.id },
          data: {
            approvalStatus: "APPROVED",
            approvalNoteId: input.approvalNoteId,
            approvedByUsername: input.approvedByUsername,
            approvalActorJson: input.approvalActor ? toJson(input.approvalActor) : undefined,
            implementationTaskId: input.implementationTaskId,
            approvedAt: new Date(),
          },
        });
        return { status: "approved", artifact: issuePlanArtifactFromRow(approved) };
      }, { isolationLevel: "Serializable" }),
    );
  }

  async retryIssuePlanArtifactImplementation(
    input: RetryIssuePlanArtifactImplementationInput,
  ): Promise<IssuePlanArtifact | undefined> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const current = await tx.issuePlanArtifact.findUnique({ where: { id: input.artifactId } });
        if (!current) {
          return undefined;
        }
        const latest = await tx.issuePlanArtifact.findFirst({
          where: {
            projectId: current.projectId,
            issueIid: current.issueIid,
            approvalStatus: { not: "SUPERSEDED" },
          },
          orderBy: { createdAt: "desc" },
        });
        if (
          latest?.id !== current.id ||
          current.approvalStatus !== "APPROVED"
        ) {
          return undefined;
        }
        if (current.implementationTaskId === input.implementationTaskId) {
          return input.requireTransition ? undefined : issuePlanArtifactFromRow(current);
        }
        if (current.draftMergeRequestIid || current.implementationTaskId !== input.expectedPreviousImplementationTaskId) {
          return undefined;
        }
        const updated = await tx.issuePlanArtifact.update({
          where: { id: current.id },
          data: {
            approvalNoteId: input.approvalNoteId,
            approvedByUsername: input.approvedByUsername,
            approvalActorJson: input.approvalActor ? toJson(input.approvalActor) : undefined,
            implementationTaskId: input.implementationTaskId,
          },
        });
        return issuePlanArtifactFromRow(updated);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async completeIssuePlanDraftMergeRequest(
    input: CompleteIssuePlanDraftMergeRequestInput,
  ): Promise<IssuePlanArtifact | undefined> {
    const result = await this.prisma.issuePlanArtifact.updateMany({
      where: { id: input.artifactId },
      data: {
        draftMergeRequestIid: input.draftMergeRequestIid,
        draftMergeRequestWebUrl: input.draftMergeRequestWebUrl,
      },
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getIssuePlanArtifact(input.artifactId);
  }

  async createIssuePlanAction(input: CreateIssuePlanActionInput): Promise<IssuePlanAction> {
    const row = await this.prisma.issuePlanAction.create({
      data: issuePlanActionCreateData(input),
    });
    return issuePlanActionFromRow(row);
  }

  async listIssuePlanActions(projectId: number, issueIid: number, gitlabNoteId?: string): Promise<IssuePlanAction[]> {
    const rows = await this.prisma.issuePlanAction.findMany({
      where: { projectId, issueIid, gitlabNoteId },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(issuePlanActionFromRow);
  }

  async createMergeRequestPlanArtifact(
    input: CreateMergeRequestPlanArtifactInput,
  ): Promise<MergeRequestPlanArtifact> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const now = new Date();
        await tx.mergeRequestPlanArtifact.updateMany({
          where: {
            projectId: input.projectId,
            mergeRequestIid: input.mergeRequestIid,
            headSha: input.headSha,
            generation: input.generation,
            approvalStatus: "PENDING",
          },
          data: {
            approvalStatus: "SUPERSEDED",
            supersededAt: now,
          },
        });
        const row = await tx.mergeRequestPlanArtifact.create({
          data: mergeRequestPlanArtifactCreateData(input),
        });
        return mergeRequestPlanArtifactFromRow(row);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async getMergeRequestPlanArtifact(id: string): Promise<MergeRequestPlanArtifact | undefined> {
    const row = await this.prisma.mergeRequestPlanArtifact.findUnique({ where: { id } });
    return row ? mergeRequestPlanArtifactFromRow(row) : undefined;
  }

  async getMergeRequestPlanArtifactForTask(taskId: string): Promise<MergeRequestPlanArtifact | undefined> {
    const row = await this.prisma.mergeRequestPlanArtifact.findFirst({
      where: { taskId }, orderBy: { createdAt: "desc" },
    });
    return row ? mergeRequestPlanArtifactFromRow(row) : undefined;
  }

  async getMergeRequestPlanArtifactForSourceToken(
    id: string,
    sourceTokenHash: string,
  ): Promise<MergeRequestPlanArtifact | undefined> {
    const row = await this.prisma.mergeRequestPlanArtifact.findFirst({
      where: { id, sourceTokenHash },
    });
    return row ? mergeRequestPlanArtifactFromRow(row) : undefined;
  }

  async getLatestMergeRequestPlanArtifact(
    projectId: number,
    mergeRequestIid: number,
    headSha?: string,
    generation?: number,
  ): Promise<MergeRequestPlanArtifact | undefined> {
    const row = await this.prisma.mergeRequestPlanArtifact.findFirst({
      where: {
        projectId,
        mergeRequestIid,
        ...(headSha !== undefined ? { headSha } : {}),
        ...(generation !== undefined ? { generation } : {}),
        approvalStatus: { not: "SUPERSEDED" },
      },
      orderBy: { createdAt: "desc" },
    });
    return row ? mergeRequestPlanArtifactFromRow(row) : undefined;
  }

  async updateMergeRequestPlanArtifactAnnotation(
    input: UpdateMergeRequestPlanArtifactAnnotationInput,
  ): Promise<MergeRequestPlanArtifact | undefined> {
    const result = await this.prisma.mergeRequestPlanArtifact.updateMany({
      where: { id: input.artifactId },
      data: {
        plannotatorUrl: input.plannotatorUrl,
        plannotatorJson: input.plannotatorJson === undefined ? undefined : toJson(input.plannotatorJson),
      },
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getMergeRequestPlanArtifact(input.artifactId);
  }

  async supersedeMergeRequestPlanArtifact(id: string): Promise<MergeRequestPlanArtifact | undefined> {
    const result = await this.prisma.mergeRequestPlanArtifact.updateMany({
      where: { id, approvalStatus: "PENDING" },
      data: {
        approvalStatus: "SUPERSEDED",
        supersededAt: new Date(),
      },
    });
    if (result.count === 0) {
      return undefined;
    }
    return this.getMergeRequestPlanArtifact(id);
  }

  async approveMergeRequestPlanArtifact(
    input: ApproveMergeRequestPlanArtifactInput,
  ): Promise<ApproveMergeRequestPlanArtifactResult> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const current = await tx.mergeRequestPlanArtifact.findUnique({ where: { id: input.artifactId } });
        if (!current) {
          throw new Error(`Merge request plan artifact ${input.artifactId} not found`);
        }
        const latest = await tx.mergeRequestPlanArtifact.findFirst({
          where: {
            projectId: current.projectId,
            mergeRequestIid: current.mergeRequestIid,
            headSha: current.headSha,
            generation: current.generation,
            approvalStatus: { not: "SUPERSEDED" },
          },
          orderBy: { createdAt: "desc" },
        });
        if (
          latest?.id !== current.id ||
          current.approvalStatus === "SUPERSEDED" ||
          (input.expectedHeadSha !== undefined && input.expectedHeadSha !== current.headSha) ||
          (input.expectedGeneration !== undefined && input.expectedGeneration !== current.generation)
        ) {
          return { status: "stale", artifact: mergeRequestPlanArtifactFromRow(current) };
        }
        if (input.expectedPendingPlan && (!matchesPendingPlanVersion(current, input.expectedPendingPlan) ||
            await tx.task.findFirst({ where: activePlanAsideFrom(current), select: { id: true } }))) {
          return { status: "stale", artifact: mergeRequestPlanArtifactFromRow(current) };
        }
        if (current.implementationTaskId || current.approvalStatus === "APPROVED") {
          return { status: "duplicate", artifact: mergeRequestPlanArtifactFromRow(current) };
        }
        const approved = await tx.mergeRequestPlanArtifact.update({
          where: { id: current.id },
          data: {
            approvalStatus: "APPROVED",
            approvalNoteId: input.approvalNoteId,
            approvedByUsername: input.approvedByUsername,
            approvalActorJson: input.approvalActor ? toJson(input.approvalActor) : undefined,
            implementationTaskId: input.implementationTaskId,
            approvedAt: new Date(),
          },
        });
        return { status: "approved", artifact: mergeRequestPlanArtifactFromRow(approved) };
      }, { isolationLevel: "Serializable" }),
    );
  }

  async retryMergeRequestPlanArtifactImplementation(
    input: RetryMergeRequestPlanArtifactImplementationInput,
  ): Promise<MergeRequestPlanArtifact | undefined> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const current = await tx.mergeRequestPlanArtifact.findUnique({ where: { id: input.artifactId } });
        if (!current) {
          return undefined;
        }
        const latest = await tx.mergeRequestPlanArtifact.findFirst({
          where: {
            projectId: current.projectId,
            mergeRequestIid: current.mergeRequestIid,
            headSha: current.headSha,
            generation: current.generation,
            approvalStatus: { not: "SUPERSEDED" },
          },
          orderBy: { createdAt: "desc" },
        });
        if (
          latest?.id !== current.id ||
          (input.expectedPrevious && (current.implementationTaskId !== input.expectedPrevious.taskId ||
            current.updatedAt.toISOString() !== input.expectedPrevious.updatedAt)) ||
          current.approvalStatus !== "APPROVED" ||
          (input.expectedHeadSha !== undefined && input.expectedHeadSha !== current.headSha) ||
          (input.expectedGeneration !== undefined && input.expectedGeneration !== current.generation)
        ) {
          return undefined;
        }
        const updated = await tx.mergeRequestPlanArtifact.update({
          where: { id: current.id },
          data: {
            approvalNoteId: input.approvalNoteId,
            approvedByUsername: input.approvedByUsername,
            approvalActorJson: input.approvalActor ? toJson(input.approvalActor) : undefined,
            implementationTaskId: input.implementationTaskId,
          },
        });
        return mergeRequestPlanArtifactFromRow(updated);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async createMergeRequestPlanAction(input: CreateMergeRequestPlanActionInput): Promise<MergeRequestPlanAction> {
    const row = await this.prisma.mergeRequestPlanAction.create({
      data: mergeRequestPlanActionCreateData(input),
    });
    return mergeRequestPlanActionFromRow(row);
  }

  async listMergeRequestPlanActions(projectId: number, mergeRequestIid: number, gitlabNoteId?: string): Promise<MergeRequestPlanAction[]> {
    const rows = await this.prisma.mergeRequestPlanAction.findMany({
      where: { projectId, mergeRequestIid, gitlabNoteId },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(mergeRequestPlanActionFromRow);
  }

  async getMergeRequestLifecycle(projectId: number, mergeRequestIid: number): Promise<MergeRequestLifecycle | undefined> {
    const row = await this.prisma.mergeRequestLifecycle.findUnique({
      where: { projectId_mergeRequestIid: { projectId, mergeRequestIid } },
    });
    return row ? lifecycleFromRow(row) : undefined;
  }

  async listOpenMergeRequestLifecycles(): Promise<MergeRequestLifecycle[]> {
    const rows = await this.prisma.mergeRequestLifecycle.findMany({
      where: { status: "OPEN" },
      orderBy: { updatedAt: "asc" },
    });
    return rows.map(lifecycleFromRow);
  }

  async upsertMergeRequestLifecycle(input: MergeRequestLifecycleInput): Promise<MergeRequestLifecycle> {
    return this.mergeRequestLocks.run(input.projectId, input.mergeRequestIid, () =>
      this.upsertMergeRequestLifecycleUnlocked(input),
    );
  }

  private async upsertMergeRequestLifecycleUnlocked(
    input: MergeRequestLifecycleInput,
  ): Promise<MergeRequestLifecycle> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const where = { projectId_mergeRequestIid: { projectId: input.projectId, mergeRequestIid: input.mergeRequestIid } };
        const current = await tx.mergeRequestLifecycle.findUnique({ where });
        if (input.reopenFromGeneration !== undefined && (current?.status !== "CLOSED" ||
          current.generation !== input.reopenFromGeneration || current.headSha !== input.headSha)) throw new StaleReopenError();
        if (current && input.onlyIfMissing) return lifecycleFromRow(current);
        if (current && input.onlyIfHeadSha !== undefined && current.headSha !== input.onlyIfHeadSha) return lifecycleFromRow(current);
        if (
          current?.status === "CLOSED" &&
          input.status === "OPEN" &&
          (input.generation ?? current.generation) <= current.generation
        ) {
          return lifecycleFromRow(current);
        }
        if (
          current?.status === "OPEN" &&
          input.status === "OPEN" &&
          input.generation !== undefined &&
          input.generation < current.generation
        ) {
          return lifecycleFromRow(current);
        }
        const data = lifecycleData(input);
        const updateData = current?.status === "CLOSED" && input.status === "OPEN" && input.lastReviewedSha === undefined
          ? { ...data, lastReviewedSha: null }
          : data;
        const row = await tx.mergeRequestLifecycle.upsert({
          where,
          create: data,
          update: updateData,
        });
        return lifecycleFromRow(row);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async closeMergeRequestLifecycle(
    projectId: number,
    mergeRequestIid: number,
    options: CloseMergeRequestLifecycleOptions = {},
  ): Promise<MergeRequestLifecycle | undefined> {
    return this.mergeRequestLocks.run(projectId, mergeRequestIid, () =>
      this.closeMergeRequestLifecycleUnlocked(projectId, mergeRequestIid, options),
    );
  }

  private async closeMergeRequestLifecycleUnlocked(
    projectId: number,
    mergeRequestIid: number,
    options: CloseMergeRequestLifecycleOptions = {},
  ): Promise<MergeRequestLifecycle | undefined> {
    return this.withSerializableRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const closeTime = options.eventTime ?? new Date().toISOString();
        const where = { projectId_mergeRequestIid: { projectId, mergeRequestIid } };
        const current = await tx.mergeRequestLifecycle.findUnique({ where });
        if (
          current &&
          options.expectedGeneration !== undefined &&
          current.generation !== options.expectedGeneration
        ) {
          return lifecycleFromRow(current);
        }
        if (
          current?.status === "OPEN" &&
          options.eventTime &&
          new Date(options.eventTime).getTime() < new Date(current.generationStartedAt).getTime()
        ) {
          return lifecycleFromRow(current);
        }
        if (
          current?.status === "CLOSED" &&
          options.eventTime &&
          current.closedAt &&
          new Date(options.eventTime).getTime() <= new Date(current.closedAt).getTime()
        ) {
          return lifecycleFromRow(current);
        }
        const data = {
          key: makeMergeRequestLifecycleKey(projectId, mergeRequestIid),
          projectId,
          mergeRequestIid,
          generation: options.expectedGeneration ?? 1,
          generationStartedAt: new Date(closeTime),
          containerId: "",
          workspacePath: "",
          activeTaskId: null,
          activeHeadSha: null,
          pendingTaskId: null,
          pendingHeadSha: null,
          status: "CLOSED",
          closedAt: new Date(closeTime),
        };
        const row = await tx.mergeRequestLifecycle.upsert({
          where,
          create: data,
          update: {
            status: "CLOSED",
            activeTaskId: null,
            activeHeadSha: null,
            pendingTaskId: null,
            pendingHeadSha: null,
            closedAt: new Date(closeTime),
          },
        });
        return lifecycleFromRow(row);
      }, { isolationLevel: "Serializable" }),
    );
  }

  async applyRetention(input: ApplyRetentionInput): Promise<RetentionSweepResult> {
    // §20.5: a view waiting for its first open, or generating from it, still
    // needs its review task (source and findings); it is kept until the view
    // ends. Candidates are paged past held ones (checked a page at a time, so
    // no query carries more ids than a page), so a backlog of held tasks never
    // fills every batch and stalls the rest of retention.
    // A terminal task can still host a live console. The session owner closes
    // it, and AX cleanup releases any remaining runtime, before task expiry.
    const expiredTask: Prisma.TaskWhereInput = {
      status: { in: [...TERMINAL_TASK_STATUSES] },
      session: { isNot: { OR: [{ status: "OPEN" }, { axRuntime: { isNot: null } }] } },
      completedAt: { lt: new Date(input.terminalTaskCompletedBefore) },
      OR: [
        { reportStatus: null },
        { reportStatus: { notIn: [...RECOVERABLE_REPORT_STATUSES] } },
      ],
      // Inside NOT, a bare `statusNoteState = 'CREATING'` is NULL for a task
      // without a status note, which made NOT(...) NULL and kept every such
      // task forever. IS NOT NULL keeps the comparison two-valued.
      NOT: {
        AND: [
          { reportStatus: null },
          {
            OR: [
              { statusNoteId: { not: null } },
              { statusNoteState: { not: null, equals: "CREATING" } },
            ],
          },
        ],
      },
    };
    const terminalTaskRows: RetentionCandidate[] = [];
    for (let page = 0; page < RETENTION_MAX_CANDIDATE_PAGES && terminalTaskRows.length < RETENTION_BATCH_SIZE; page += 1) {
      const candidates = await this.prisma.task.findMany({
        where: expiredTask,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: page * RETENTION_BATCH_SIZE,
        take: RETENTION_BATCH_SIZE,
        select: { id: true, payloadJson: true, runnerExecutionJson: true, taskControl: { select: { taskId: true } } },
      });
      if (candidates.length === 0) break;
      // Skip stranded runtime evidence before it can fill a page of otherwise eligible candidates.
      const unrouted = candidates.flatMap((task) => toRetentionCandidate(task) ?? []);
      const held = new Set(unrouted.length === 0 ? [] : (await this.prisma.reviewView.findMany({
        where: { status: { in: ["DEFERRED", "GENERATING"] }, reviewTaskId: { in: unrouted.map((task) => task.id) } },
        select: { reviewTaskId: true },
      })).map((view) => view.reviewTaskId));
      terminalTaskRows.push(...unrouted.filter((task) => !held.has(task.id)).slice(0, RETENTION_BATCH_SIZE - terminalTaskRows.length));
      if (candidates.length < RETENTION_BATCH_SIZE) break;
    }
    // Rows with controlled-runtime markers also own a TaskControl aggregate,
    // whose FK is ON DELETE RESTRICT: they are removed together with it, under
    // the Task lock, only once their retirement is proven.
    const controlledTaskIds = terminalTaskRows.filter((task) => task.controlled).map((task) => task.id);
    const ordinaryTaskIds = terminalTaskRows.filter((task) => !task.controlled).map((task) => task.id);
    const terminalTaskIds: string[] = [];

    let logsDeleted = 0;
    let sessionsDeleted = 0;
    let skillSnapshotsDeleted = 0;
    let terminalTasksDeleted = 0;
    // Prompt text expires on its own clock, independent of the task's: a LIVE
    // task's prompt is dropped once it ages out. That is the point of the
    // separate TTL — the most sensitive record has the shortest life.
    const expiredPromptBlocks = await this.prisma.promptBlockSnapshot.deleteMany({
      where: { createdAt: { lt: new Date(input.promptTextCreatedBefore) } },
    });
    let promptBlocksDeleted = expiredPromptBlocks.count;

    if (ordinaryTaskIds.length > 0) {
      const removed = await this.prisma.$transaction(async (tx) => {
        // createSession takes this same lock. Skip busy tasks and re-read the
        // session in a fresh statement before removing even the first log.
        const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id FROM "Task" WHERE id IN (${Prisma.join(ordinaryTaskIds)}) ORDER BY id FOR UPDATE SKIP LOCKED`);
        const ids = (await tx.task.findMany({
          where: { ...expiredTask, id: { in: locked.map((task) => task.id) } },
          select: { id: true },
        })).map((task) => task.id);
        if (!ids.length) return { ids, logs: 0, sessions: 0, skills: 0, tasks: 0 };
        const where = { taskId: { in: ids } };
        const logs = await tx.agentLog.deleteMany({ where });
        const sessions = await tx.agentSession.deleteMany({ where });
        const skills = await tx.skillSnapshot.deleteMany({ where });
        await tx.promptBlockSnapshot.deleteMany({ where });
        await tx.gitLabContextSnapshot.deleteMany({ where });
        const tasks = await tx.task.deleteMany({ where: { id: { in: ids } } });
        return { ids, logs: logs.count, sessions: sessions.count, skills: skills.count, tasks: tasks.count };
      }, { isolationLevel: "ReadCommitted" });
      terminalTaskIds.push(...removed.ids);
      logsDeleted += removed.logs;
      sessionsDeleted += removed.sessions;
      skillSnapshotsDeleted += removed.skills;
      terminalTasksDeleted += removed.tasks;
    }
    if (controlledTaskIds.length > 0) {
      const removed = await this.deleteRetiredControlledTasks(controlledTaskIds, new Date(input.terminalTaskCompletedBefore));
      terminalTaskIds.push(...removed.ids);
      logsDeleted += removed.logs;
      sessionsDeleted += removed.sessions;
      skillSnapshotsDeleted += removed.skills;
      terminalTasksDeleted += removed.tasks;
    }

    // Legacy runners can reopen the same UUID between selection and deletion.
    const expiredSession: Prisma.AgentSessionWhereInput = {
      status: "CLOSED",
      axRuntime: { is: null },
      expiresAt: { lt: new Date(input.closedSessionExpiredBefore) },
    };
    const closedSessionRows = await this.prisma.agentSession.findMany({
      where: {
        ...expiredSession,
        ...(terminalTaskIds.length > 0 ? { taskId: { notIn: terminalTaskIds } } : {}),
      },
      take: RETENTION_BATCH_SIZE,
    });
    const compactedLogIds = await this.findCompactedLogIds(terminalTaskIds, input.maxLogsPerTask);

    const closedLifecycleRows = await this.prisma.mergeRequestLifecycle.findMany({
      where: {
        status: "CLOSED",
        closedAt: { lt: new Date(input.closedLifecycleClosedBefore) },
      },
      orderBy: { closedAt: "asc" },
      take: RETENTION_BATCH_SIZE,
    });
    const closedLifecycleKeys = closedLifecycleRows.map((lifecycle) => lifecycle.key);
    const closedLifecycles = closedLifecycleKeys.length > 0
      ? await this.prisma.mergeRequestLifecycle.deleteMany({ where: { key: { in: closedLifecycleKeys } } })
      : { count: 0 };
    if (closedSessionRows.length > 0) {
      const closedSessions = await this.prisma.agentSession.deleteMany({
        where: { id: { in: closedSessionRows.map((session) => session.id) }, ...expiredSession },
      });
      sessionsDeleted += closedSessions.count;
    }
    if (compactedLogIds.length > 0) {
      const compactedLogs = await this.prisma.agentLog.deleteMany({
        where: { id: { in: compactedLogIds } },
      });
      logsDeleted += compactedLogs.count;
    }

    let proxyTaskTokensDeleted = 0;
    if (input.proxyTaskTokenExpiredBefore) {
      // `expiresAt` alone: revoked rows are a subset of expired ones once the
      // cutoff passes, so a revokedAt clause would only give revoked tokens a
      // different (shorter) life than naturally expired ones.
      const expiredProxyTokens = await this.prisma.proxyTaskToken.deleteMany({
        where: { expiresAt: { lt: new Date(input.proxyTaskTokenExpiredBefore) } },
      });
      proxyTaskTokensDeleted = expiredProxyTokens.count;
    }

    let findingOutcomesDeleted = 0;
    if (input.findingOutcomeDecidedBefore) {
      const deleted = await this.prisma.findingOutcome.deleteMany({
        where: { decidedAt: { lt: new Date(input.findingOutcomeDecidedBefore) } },
      });
      findingOutcomesDeleted = deleted.count;
    }

    let reviewViewsDeleted = 0;
    let reviewViewsExpired = 0;
    if (input.closedReviewViewClosedBefore) {
      // A NULL closedAt never satisfies `lt`, so an open SKIPPED row is kept.
      const agedOut = await this.prisma.reviewView.findMany({
        where: {
          status: { in: ["CLOSED", "SKIPPED"] },
          closedAt: { lt: new Date(input.closedReviewViewClosedBefore) },
        },
        select: { id: true, projectId: true, mergeRequestIid: true, generation: true },
      });
      const tombstones = await this.prisma.reviewView.findMany({
        where: { status: "EXPIRED" },
        select: { id: true, projectId: true, mergeRequestIid: true, generation: true },
      });
      const mergeRequests = new Map<string, { projectId: number; mergeRequestIid: number }>();
      for (const row of [...agedOut, ...tombstones]) {
        mergeRequests.set(`${row.projectId}:${row.mergeRequestIid}`, { projectId: row.projectId, mergeRequestIid: row.mergeRequestIid });
      }
      // The lifecycle sweep above ran first, so a lifecycle deleted today is already gone here.
      const lifecycles = mergeRequests.size > 0
        ? await this.prisma.mergeRequestLifecycle.findMany({
          where: { OR: [...mergeRequests.values()] },
          select: { projectId: true, mergeRequestIid: true, generation: true },
        })
        : [];
      const lifecycleOf = (row: { projectId: number; mergeRequestIid: number }) =>
        lifecycles.find((lifecycle) => lifecycle.projectId === row.projectId && lifecycle.mergeRequestIid === row.mergeRequestIid);
      // §18.3.1: an aged-out view of an older generation leaves a tombstone; the
      // rest, and tombstones whose lifecycle is gone, are deleted. Viewer state,
      // comparisons and the hover index (with its file slices) go with a deleted
      // row through ON DELETE CASCADE; a tombstone has them deleted explicitly.
      const expireIds = agedOut.filter((row) => keepsReviewViewTombstone(row, lifecycleOf(row))).map((row) => row.id);
      const deleteIds = [
        ...agedOut.filter((row) => !keepsReviewViewTombstone(row, lifecycleOf(row))).map((row) => row.id),
        ...tombstones.filter((row) => !lifecycleOf(row)).map((row) => row.id),
      ];
      if (expireIds.length > 0) {
        // No transaction needed: dependents go first, so a sweep that stops
        // halfway leaves a CLOSED row the next sweep turns into a tombstone.
        await this.prisma.reviewViewViewerState.deleteMany({ where: { viewId: { in: expireIds } } });
        await this.prisma.reviewViewComparison.deleteMany({
          where: { OR: [{ fromViewId: { in: expireIds } }, { toViewId: { in: expireIds } }] },
        });
        await this.prisma.reviewViewHoverIndex.deleteMany({ where: { viewId: { in: expireIds } } });
        await this.prisma.reviewViewDiff.deleteMany({ where: { viewId: { in: expireIds } } });
        await this.prisma.reviewView.updateMany({
          where: { id: { in: expireIds }, status: { in: ["CLOSED", "SKIPPED"] } },
          data: {
            status: "EXPIRED",
            diffJson: Prisma.DbNull,
            viewJson: Prisma.DbNull,
            validationJson: Prisma.DbNull,
            findingDiscussionsJson: Prisma.DbNull,
            progressJson: Prisma.DbNull,
          },
        });
        reviewViewsExpired = expireIds.length;
      }
      if (deleteIds.length > 0) {
        const deleted = await this.prisma.reviewView.deleteMany({ where: { id: { in: deleteIds } } });
        reviewViewsDeleted = deleted.count;
      }
    }

    return {
      terminalTasksDeleted,
      closedLifecyclesDeleted: closedLifecycles.count,
      logsDeleted,
      sessionsDeleted,
      skillSnapshotsDeleted,
      promptBlocksDeleted,
      proxyTaskTokensDeleted,
      ...(input.closedReviewViewClosedBefore ? { reviewViewsDeleted, reviewViewsExpired } : {}),
      ...(input.findingOutcomeDecidedBefore ? { findingOutcomesDeleted } : {}),
    };
  }

  /**
   * Deletes terminal tasks that carry controlled-runtime markers, together with
   * their TaskControl aggregate, in one transaction under the Task lock. A task
   * is removed only when its retirement attestation matches the exact confirmed
   * normal stop and no runtime resource (checkpoint, live claim, credential
   * reservation, open Session, AX Session runtime) is left; otherwise it is
   * kept, and nothing of it is deleted. Only AX controlled runs write these
   * markers, so Docker deployments never reach this path.
   */
  private async deleteRetiredControlledTasks(taskIds: string[], completedBefore: Date): Promise<{
    ids: string[]; logs: number; sessions: number; skills: number; tasks: number;
  }> {
    return this.prisma.$transaction(async (tx) => {
      const eligible: string[] = [];
      // Lock the bounded batch once; per-row round trips would outlive the
      // transaction deadline on a remote database.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id IN (${Prisma.join(taskIds)}) ORDER BY id FOR UPDATE`);
      const rows = await tx.task.findMany({ where: { id: { in: taskIds } } });
      const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`
        SELECT * FROM "TaskControl" WHERE "taskId" IN (${Prisma.join(taskIds)}) ORDER BY "taskId" FOR UPDATE`);
      // SQL NULL is required: a JSON null checkpoint is not a retirement tombstone.
      const resources = await tx.$queryRaw<Array<{ taskId: string; resourceFree: boolean }>>(Prisma.sql`
        SELECT t.id AS "taskId", (t."runnerExecutionJson" IS NULL AND t."runClaimUntil" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "AxCredentialReservation" r WHERE r."taskId" = t.id)
          AND NOT EXISTS (SELECT 1 FROM "AgentSession" s WHERE s."taskId" = t.id AND s.status = 'OPEN')
          AND NOT EXISTS (SELECT 1 FROM "AxSessionRuntime" a JOIN "AgentSession" s ON s.id = a."sessionId" WHERE s."taskId" = t.id)) AS "resourceFree"
        FROM "Task" t WHERE t.id IN (${Prisma.join(taskIds)})`);
      const controlByTask = new Map(controls.map((row) => [row.taskId, row]));
      const freeTasks = new Set(resources.filter((row) => row.resourceFree).map((row) => row.taskId));
      for (const row of rows) {
        // The candidate query ran outside the lock; re-check its conditions.
        if (!TERMINAL_TASK_STATUSES.includes(row.status as typeof TERMINAL_TASK_STATUSES[number])
          || !row.completedAt || row.completedAt >= completedBefore || !freeTasks.has(row.id)) continue;
        const task = taskFromRow(row);
        if (hasRecoverableReportState(task.reportStatus) || hasTerminalStatusNoteRecoveryState(task)
          || hasAxRuntimeState(task) || !hasTaskControlledRetentionState(row.payloadJson)) continue;
        try { assertTaskControlledRetired(task, controlByTask.get(row.id)); } catch { continue; }
        eligible.push(row.id);
      }
      if (eligible.length === 0) return { ids: eligible, logs: 0, sessions: 0, skills: 0, tasks: 0 };
      const where = { taskId: { in: eligible } };
      const logs = await tx.agentLog.deleteMany({ where });
      const sessions = await tx.agentSession.deleteMany({ where });
      const skills = await tx.skillSnapshot.deleteMany({ where });
      await tx.promptBlockSnapshot.deleteMany({ where });
      await tx.gitLabContextSnapshot.deleteMany({ where });
      const deleted = await tx.$queryRaw<Array<{ taskId: string }>>(
        Prisma.sql`DELETE FROM "TaskControl" WHERE "taskId" IN (${Prisma.join(eligible)}) RETURNING "taskId"`);
      if (deleted.length !== eligible.length) throw new Error("Controlled retention lost its locked aggregate");
      const tasks = await tx.task.deleteMany({ where: { id: { in: eligible } } });
      if (tasks.count !== eligible.length) throw new Error("Terminal retention lost its locked Task");
      // TokenUsageEvent has an independent accounting lifecycle and remains intact.
      return { ids: eligible, logs: logs.count, sessions: sessions.count, skills: skills.count, tasks: tasks.count };
    });
  }

  // Plain (Read Committed) statements on purpose: the inbox is where a webhook
  // goes when Serializable transactions keep aborting, so parking it must not
  // be able to abort the same way.
  async enqueueWebhookInboxEntry(input: EnqueueWebhookInboxInput): Promise<WebhookInboxEntry> {
    const row = await this.prisma.webhookInbox.create({
      data: {
        status: "PENDING",
        eventKind: input.eventKind,
        projectId: input.projectId ?? null,
        mergeRequestIid: input.mergeRequestIid ?? null,
        issueIid: input.issueIid ?? null,
        payloadJson: toJson(input.payload),
        nextAttemptAt: new Date(input.nextAttemptAt),
        lastError: input.lastError,
      },
    });
    return webhookInboxEntryFromRow(row);
  }

  async claimDueWebhookInboxEntries(input: ClaimWebhookInboxInput): Promise<WebhookInboxEntry[]> {
    const now = new Date(input.now);
    const due = {
      OR: [
        { status: "PENDING", nextAttemptAt: { lte: now } },
        { status: "REPLAYING", claimUntil: { lt: now } },
      ],
    };
    const candidates = await this.prisma.webhookInbox.findMany({
      where: due,
      orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
      take: input.limit,
    });
    const claimed: WebhookInboxEntry[] = [];
    for (const candidate of candidates) {
      // Re-checking "due" in the UPDATE's own WHERE is the claim: Postgres
      // re-evaluates it on the locked row, so of two concurrent claimers only
      // one sees count 1.
      const result = await this.prisma.webhookInbox.updateMany({
        where: { id: candidate.id, ...due },
        data: { status: "REPLAYING", claimUntil: new Date(input.claimUntil) },
      });
      if (result.count !== 1) {
        continue;
      }
      const row = await this.prisma.webhookInbox.findUnique({ where: { id: candidate.id } });
      if (row) {
        claimed.push(webhookInboxEntryFromRow(row));
      }
    }
    return claimed;
  }

  async settleWebhookInboxEntry(input: SettleWebhookInboxInput): Promise<WebhookInboxEntry | undefined> {
    const result = await this.prisma.webhookInbox.updateMany({
      where: { id: input.id, status: "REPLAYING" },
      data: {
        status: input.status,
        attempts: input.attempts,
        claimUntil: null,
        ...(input.nextAttemptAt !== undefined ? { nextAttemptAt: new Date(input.nextAttemptAt) } : {}),
        ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
        ...(input.completedAt !== undefined ? { completedAt: new Date(input.completedAt) } : {}),
      },
    });
    if (result.count !== 1) {
      return undefined;
    }
    const row = await this.prisma.webhookInbox.findUnique({ where: { id: input.id } });
    return row ? webhookInboxEntryFromRow(row) : undefined;
  }

  async listWebhookInboxEntries(
    filter: { statuses?: readonly WebhookInboxStatus[]; limit?: number } = {},
  ): Promise<WebhookInboxEntry[]> {
    const rows = await this.prisma.webhookInbox.findMany({
      ...(filter.statuses?.length ? { where: { status: { in: [...filter.statuses] } } } : {}),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });
    return rows.map(webhookInboxEntryFromRow);
  }

  async pruneWebhookInboxEntries(completedBefore: string): Promise<number> {
    const result = await this.prisma.webhookInbox.deleteMany({
      where: {
        status: { in: ["SUCCEEDED", "FAILED"] },
        completedAt: { lt: new Date(completedBefore) },
      },
    });
    return result.count;
  }

  async createReviewView(input: CreateReviewViewInput): Promise<CreateReviewViewResult> {
    try {
      const row = await this.prisma.reviewView.create({
        data: {
          projectId: input.projectId,
          mergeRequestIid: input.mergeRequestIid,
          generation: input.generation,
          headSha: input.headSha,
          baseSha: input.baseSha,
          startSha: input.startSha,
          reviewTaskId: input.reviewTaskId,
          status: input.status,
          statusReason: input.statusReason ?? null,
          ...(input.status === "DEFERRED" ? { deferredAt: new Date() } : {}),
          ...(input.stats !== undefined ? { stats: toJson(input.stats) } : {}),
        },
      });
      return { view: reviewViewFromRow(row), created: true };
    } catch (error) {
      if (!isUniqueConstraintViolation(error)) {
        throw error;
      }
      // Lost the insert race on the dedupe key: the winner's row is the answer.
      const existing = await this.prisma.reviewView.findUnique({
        where: {
          projectId_mergeRequestIid_generation_headSha: {
            projectId: input.projectId,
            mergeRequestIid: input.mergeRequestIid,
            generation: input.generation,
            headSha: input.headSha,
          },
        },
      });
      if (!existing) {
        throw error;
      }
      return { view: reviewViewFromRow(existing), created: false };
    }
  }

  async getReviewView(id: string): Promise<ReviewViewRecord | undefined> {
    const row = await this.prisma.reviewView.findUnique({ where: { id } });
    return row ? reviewViewFromRow(row) : undefined;
  }

  async getLatestReviewView(
    projectId: number,
    mergeRequestIid: number,
    generation?: number,
    headSha?: string,
  ): Promise<ReviewViewRecord | undefined> {
    const row = await this.prisma.reviewView.findFirst({
      where: { projectId, mergeRequestIid, generation, headSha },
      // Same order as compareReviewViewsNewestFirst in the memory store.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return row ? reviewViewFromRow(row) : undefined;
  }

  async listReviewViews(filter: ListReviewViewsFilter): Promise<ReviewViewRecord[]> {
    const rows = await this.prisma.reviewView.findMany({
      where: {
        projectId: filter.projectId,
        mergeRequestIid: filter.mergeRequestIid,
        ...(filter.generation === "all" ? {} : { generation: filter.generation }),
        ...(filter.statuses ? { status: { in: [...filter.statuses] } } : {}),
        ...(filter.excludeHeadSha !== undefined ? { headSha: { not: filter.excludeHeadSha } } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return rows.map(reviewViewFromRow);
  }

  async getKnownProjectPath(projectId: number): Promise<string | undefined> {
    const row = await this.prisma.task.findFirst({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      select: { projectPath: true },
    });
    return row?.projectPath ?? undefined;
  }

  async listReviewViewPreviewTargets(filter: ReviewViewPreviewTargetFilter): Promise<ReviewViewIgnoreRulePreviewTarget[]> {
    // A group scope is judged per view, by the path its own review task
    // recorded: a project that moved out of the group keeps old tasks there,
    // but its later views belong to the new group. So the group's tasks pick
    // the views, before any limit is applied.
    let reviewTaskIds: string[] | undefined;
    if (filter.groupPath !== undefined) {
      const prefix = `${filter.groupPath}/`;
      const tasks = await this.prisma.task.findMany({
        where: { projectPath: { startsWith: prefix } },
        select: { id: true, projectPath: true },
      });
      // `startsWith` becomes LIKE, where `_` and `%` in a group path are
      // wildcards: re-check the prefix literally.
      reviewTaskIds = tasks.filter((task) => task.projectPath.startsWith(prefix)).map((task) => task.id);
      if (reviewTaskIds.length === 0) return [];
    }
    // Several views per MR are common; read a margin and keep each MR's newest.
    const rows = await this.prisma.reviewView.findMany({
      where: {
        diffJson: { not: Prisma.DbNull },
        ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
        ...(reviewTaskIds ? { reviewTaskId: { in: reviewTaskIds } } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, projectId: true, mergeRequestIid: true, headSha: true, createdAt: true, reviewTaskId: true },
      take: filter.limit * 10,
    });
    const tasks = await this.prisma.task.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.reviewTaskId))] } },
      select: { id: true, projectPath: true, mergeRequestTitle: true },
    });
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const seen = new Set<string>();
    const newest = rows.filter((row) => {
      const key = `${row.projectId}!${row.mergeRequestIid}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, filter.limit);
    return newest.map((row) => ({
      viewId: row.id,
      projectId: row.projectId,
      projectPath: byId.get(row.reviewTaskId)?.projectPath ?? null,
      mergeRequestIid: row.mergeRequestIid,
      title: byId.get(row.reviewTaskId)?.mergeRequestTitle ?? null,
      headSha: row.headSha,
      createdAt: toIso(row.createdAt),
    }));
  }

  async updateReviewView(
    id: string,
    patch: ReviewViewPatch,
    guard: ReviewViewUpdateGuard = {},
  ): Promise<ReviewViewRecord | undefined> {
    // Compare-and-set in one statement: the guard sits in the WHERE clause, so
    // two writers racing on the same row cannot both see it hold.
    const update = {
      where: {
        id,
        ...(guard.statuses ? { status: { in: [...guard.statuses] } } : {}),
        ...(guard.viewTaskId !== undefined ? { viewTaskId: guard.viewTaskId } : {}),
        ...(guard.reviewTaskId !== undefined ? { reviewTaskId: guard.reviewTaskId } : {}),
      },
      data: reviewViewPatchData(patch),
    };
    const result = patch.clearHoverIndex
      ? await this.prisma.$transaction(async tx => {
        const updated = await tx.reviewView.updateMany(update);
        if (updated.count) await tx.reviewViewHoverIndex.deleteMany({ where: { viewId: id } });
        return updated;
      }, { timeout: HOVER_WRITE_TIMEOUT_MS, maxWait: HOVER_WRITE_TIMEOUT_MS })
      : await this.prisma.reviewView.updateMany(update);
    if (result.count === 0) {
      return undefined;
    }
    // §18.8.3: a view that turns historical loses its hover index.
    if (patch.status && HISTORICAL_REVIEW_VIEW_STATUSES.includes(patch.status)) {
      await this.prisma.reviewViewHoverIndex.deleteMany({ where: { viewId: id } });
    }
    return this.getReviewView(id);
  }

  async markReviewViewOpened(id: string, input: { at: string; userId?: number }, attempt = 0): Promise<boolean> {
    // Compare-and-set on the empty column: concurrent first opens stamp it once.
    // `updatedAt` is written back unchanged (@updatedAt would move it): an open
    // is not an edit, and the enqueue grace period counts from it (§20.8). The
    // read `updatedAt` is part of the condition: a write in between (a
    // regenerate resetting the row) must not have its time rolled back.
    const current = await this.prisma.reviewView.findUnique({ where: { id }, select: { updatedAt: true, firstOpenedAt: true } });
    if (!current || current.firstOpenedAt !== null) return false;
    const result = await this.prisma.reviewView.updateMany({
      where: { id, firstOpenedAt: null, updatedAt: current.updatedAt },
      data: {
        firstOpenedAt: new Date(input.at),
        ...(input.userId !== undefined ? { firstOpenedByUserId: input.userId } : {}),
        updatedAt: current.updatedAt,
      },
    });
    if (result.count > 0) return true;
    // The row moved under us; try again against its new state.
    return attempt < 3 ? this.markReviewViewOpened(id, input, attempt + 1) : false;
  }

  async listReviewViewReadyTimings(filter: { since: string; limit: number }): Promise<ReviewViewReadyTiming[]> {
    const rows = await this.prisma.reviewView.findMany({
      where: { readyAt: { gte: new Date(filter.since) }, viewTaskId: { not: null } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: filter.limit,
      select: { viewTaskId: true, readyAt: true, stats: true },
    });
    return rows.map((row) => ({
      viewTaskId: row.viewTaskId!,
      readyAt: toIso(row.readyAt!),
      changedLines: (row.stats as unknown as ReviewViewStats | null)?.changedLines ?? 0,
    }));
  }

  async anyReviewViewOpened(filter: { projectId: number; mergeRequestIid: number; generation: number }): Promise<boolean> {
    const row = await this.prisma.reviewView.findFirst({
      // §20.11: an open counts once the view was generated for it (a task is bound);
      // opening a link that only said 「已关闭」 or 「无权限」 does not.
      where: { ...filter, firstOpenedAt: { not: null }, viewTaskId: { not: null } },
      select: { id: true },
    });
    return row !== null;
  }

  async listDeferredReviewViews(filter: { since: string; projectId?: number }): Promise<DeferredReviewViewState[]> {
    const rows = await this.prisma.reviewView.findMany({
      where: {
        deferredAt: { gte: new Date(filter.since) },
        ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      },
      select: { id: true, projectId: true, reviewTaskId: true, status: true, viewTaskId: true, deferredAt: true },
    });
    return rows.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      reviewTaskId: row.reviewTaskId,
      status: row.status as ReviewViewStatus,
      ...(row.viewTaskId !== null ? { viewTaskId: row.viewTaskId } : {}),
      deferredAt: toIso(row.deferredAt!),
    }));
  }

  async listReviewViewOpenStates(ids: readonly string[]): Promise<ReviewViewOpenState[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const rows = await this.prisma.reviewView.findMany({
      where: { id: { in: unique } },
      select: { id: true, status: true, firstOpenedAt: true, generationTrigger: true },
    });
    return rows.map((row) => ({
      id: row.id,
      status: row.status as ReviewViewStatus,
      ...(row.firstOpenedAt !== null ? { firstOpenedAt: toIso(row.firstOpenedAt) } : {}),
      ...(row.generationTrigger !== null ? { generationTrigger: row.generationTrigger as ReviewViewGenerationTrigger } : {}),
    }));
  }

  async supersedeReviewViews(input: SupersedeReviewViewsInput): Promise<number> {
    const result = await this.prisma.reviewView.updateMany({
      where: {
        projectId: input.projectId,
        mergeRequestIid: input.mergeRequestIid,
        generation: input.generation,
        headSha: { not: input.currentHeadSha },
        status: "READY",
      },
      data: { status: "SUPERSEDED", supersededAt: new Date(input.supersededAt) },
    });
    await this.deleteHistoricalHoversOf(input);
    return result.count;
  }

  /**
   * §18.8.3: the hover indexes of the lifecycle's historical views, after a
   * transition. Every historical view of the generation, not only the ones
   * this call changed: a leftover of an earlier failed delete goes too.
   */
  private async deleteHistoricalHoversOf(input: { projectId: number; mergeRequestIid: number; generation: number }): Promise<void> {
    await this.prisma.reviewViewHoverIndex.deleteMany({
      where: {
        view: {
          projectId: input.projectId,
          mergeRequestIid: input.mergeRequestIid,
          generation: input.generation,
          status: { in: [...HISTORICAL_REVIEW_VIEW_STATUSES] },
        },
      },
    });
  }

  async closeReviewViews(input: CloseReviewViewsInput): Promise<number> {
    // §20.4: a view nobody opened says so once closed; the general close below leaves its reason.
    const deferred = await this.prisma.reviewView.updateMany({
      where: {
        projectId: input.projectId,
        mergeRequestIid: input.mergeRequestIid,
        generation: input.generation,
        status: "DEFERRED",
      },
      data: { status: "CLOSED", closedAt: new Date(input.closedAt), statusReason: DEFERRED_CLOSED_REASON },
    });
    const closed = await this.prisma.reviewView.updateMany({
      where: {
        projectId: input.projectId,
        mergeRequestIid: input.mergeRequestIid,
        generation: input.generation,
        status: { in: [...CLOSABLE_REVIEW_VIEW_STATUSES] },
      },
      data: { status: "CLOSED", closedAt: new Date(input.closedAt) },
    });
    // SKIPPED keeps its status but gets a closedAt so retention ages it out.
    // `closedAt: null` keeps a repeated close from moving the timestamp.
    await this.prisma.reviewView.updateMany({
      where: {
        projectId: input.projectId,
        mergeRequestIid: input.mergeRequestIid,
        generation: input.generation,
        status: "SKIPPED",
        closedAt: null,
      },
      data: { closedAt: new Date(input.closedAt) },
    });
    // §15.3.4: the comparisons whose newer view belongs to the closed generation turn read-only too.
    await this.prisma.reviewViewComparison.updateMany({
      where: {
        projectId: input.projectId,
        mergeRequestIid: input.mergeRequestIid,
        status: { in: [...CLOSABLE_REVIEW_VIEW_COMPARISON_STATUSES] },
        toView: { generation: input.generation },
      },
      data: { status: "CLOSED", closedAt: new Date(input.closedAt) },
    });
    await this.deleteHistoricalHoversOf(input);
    return deferred.count + closed.count;
  }

  async getReviewViewViewerState(viewId: string, gitlabUserId: number): Promise<ReviewViewViewerState | undefined> {
    const row = await this.prisma.reviewViewViewerState.findUnique({
      where: { viewId_gitlabUserId: { viewId, gitlabUserId } },
    });
    return row ? viewerStateFromRow(row) : undefined;
  }

  async saveReviewViewViewerState(viewId: string, gitlabUserId: number, update: ReviewViewViewerUpdate): Promise<ReviewViewViewerState> {
    const data = {
      ...(update.viewedHunkIds ? { viewedHunkIds: update.viewedHunkIds } : {}),
      ...(update.decidedUnitIds ? { decidedUnitIds: update.decidedUnitIds } : {}),
      ...(update.fold ? { foldJson: update.fold } : {}),
      ...(update.seenLines ? { seenLinesJson: update.seenLines } : {}),
      ...(update.carry ? { carryJson: toJson(update.carry) } : {}),
    };
    const row = await this.prisma.reviewViewViewerState.upsert({
      where: { viewId_gitlabUserId: { viewId, gitlabUserId } },
      create: { viewId, gitlabUserId, ...data },
      update: data,
    });
    return viewerStateFromRow(row);
  }

  async latestReviewViewViewerState(viewIds: readonly string[], gitlabUserId: number): Promise<{ viewId: string; state: ReviewViewViewerState; updatedAt: string } | undefined> {
    if (viewIds.length === 0) return undefined;
    const row = await this.prisma.reviewViewViewerState.findFirst({
      where: { gitlabUserId, viewId: { in: [...viewIds] } },
      orderBy: { updatedAt: "desc" },
    });
    return row ? { viewId: row.viewId, state: viewerStateFromRow(row), updatedAt: row.updatedAt.toISOString() } : undefined;
  }

  async createReviewViewComparison(
    input: CreateReviewViewComparisonInput,
  ): Promise<{ comparison: ReviewViewComparisonRecord; created: boolean }> {
    try {
      const row = await this.prisma.reviewViewComparison.create({
        data: {
          projectId: input.projectId,
          mergeRequestIid: input.mergeRequestIid,
          fromViewId: input.fromViewId,
          toViewId: input.toViewId,
          kind: input.kind,
          status: input.status,
          statusReason: input.statusReason ?? null,
          taskId: input.taskId ?? null,
          triggeredByUserId: input.triggeredByUserId ?? null,
        },
      });
      return { comparison: reviewViewComparisonFromRow(row), created: true };
    } catch (error) {
      if (!isUniqueConstraintViolation(error)) {
        throw error;
      }
      // Lost the insert race on (fromViewId, toViewId, kind): the winner's row is the answer.
      const existing = await this.findReviewViewComparison(input.fromViewId, input.toViewId, input.kind);
      if (!existing) {
        throw error;
      }
      return { comparison: existing, created: false };
    }
  }

  async getReviewViewComparison(id: string): Promise<ReviewViewComparisonRecord | undefined> {
    const row = await this.prisma.reviewViewComparison.findUnique({ where: { id } });
    return row ? reviewViewComparisonFromRow(row) : undefined;
  }

  async findReviewViewComparison(
    fromViewId: string,
    toViewId: string,
    kind: ReviewViewComparisonRecord["kind"],
  ): Promise<ReviewViewComparisonRecord | undefined> {
    const row = await this.prisma.reviewViewComparison.findUnique({
      where: { fromViewId_toViewId_kind: { fromViewId, toViewId, kind } },
    });
    return row ? reviewViewComparisonFromRow(row) : undefined;
  }

  async listReviewViewComparisons(filter: ListReviewViewComparisonsFilter): Promise<ReviewViewComparisonRecord[]> {
    const rows = await this.prisma.reviewViewComparison.findMany({
      where: {
        ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
        ...(filter.mergeRequestIid !== undefined ? { mergeRequestIid: filter.mergeRequestIid } : {}),
        ...(filter.fromViewId !== undefined ? { fromViewId: filter.fromViewId } : {}),
        ...(filter.toViewId !== undefined ? { toViewId: filter.toViewId } : {}),
        ...(filter.kind !== undefined ? { kind: filter.kind } : {}),
        ...(filter.statuses ? { status: { in: [...filter.statuses] } } : {}),
        ...(filter.withTokens ? { tokens: { not: null } } : {}),
      },
      // Same order as compareComparisonsNewestFirst in the memory store.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...(filter.limit !== undefined ? { take: filter.limit } : {}),
    });
    return rows.map(reviewViewComparisonFromRow);
  }

  async updateReviewViewComparison(
    id: string,
    patch: ReviewViewComparisonPatch,
    guard: ReviewViewComparisonGuard = {},
  ): Promise<ReviewViewComparisonRecord | undefined> {
    const write = async (comparison: Pick<PrismaReviewViewComparisonDelegate, "findUnique" | "updateMany">) => {
      const result = await comparison.updateMany({
        where: {
          id,
          ...(guard.statuses ? { status: { in: [...guard.statuses] } } : {}),
          ...(guard.taskId !== undefined ? { taskId: guard.taskId } : {}),
        },
        data: reviewViewComparisonPatchData(patch),
      });
      if (!result.count) return undefined;
      const row = await comparison.findUnique({ where: { id } });
      return row ? reviewViewComparisonFromRow(row) : undefined;
    };
    if (!guard.liveRunOwner) return write(this.prisma.reviewViewComparison);
    return this.prisma.$transaction(async tx => {
      const [owned] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM "Task" WHERE id = ${guard.taskId} AND status = 'RUNNING' AND "runOwner" = ${guard.liveRunOwner}
          AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE
      `);
      if (!owned || !tx.reviewViewComparison) return undefined;
      return write(tx.reviewViewComparison);
    });
  }

  async saveReviewViewHover(viewId: string, input: SaveReviewViewHoverInput, expectedViewTaskId?: string | null): Promise<boolean> {
    const summaryJson = toJson({ ...input.summary, status: input.status });
    // §18.8.14 snippets ride with the slices: replaced with them, cleared when they are replaced without any.
    const snippetsJson = input.snippets ? toJson(input.snippets) : input.files ? Prisma.DbNull : undefined;
    // §18.8.18 the references table follows the same rule.
    const referencesJson = input.references ? toJson(input.references) : input.files ? Prisma.DbNull : undefined;
    // §18.8.21 component documentation, likewise.
    const docsJson = input.docs ? toJson(input.docs) : input.files ? Prisma.DbNull : undefined;
    const columns = {
      ...(snippetsJson !== undefined ? { snippetsJson } : {}),
      ...(referencesJson !== undefined ? { referencesJson } : {}),
      ...(docsJson !== undefined ? { docsJson } : {}),
    };
    const isCurrent = (view: { status: string } | null) =>
      Boolean(view && HOVER_REVIEW_VIEW_STATUSES.includes(view.status as ReviewViewStatus));
    let stored: boolean;
    try {
      stored = await this.withSerializableRetry(() =>
        this.prisma.$transaction(async (tx) => {
          // §18.8.3: only the current view takes an index; a historical one drops what is left.
          const view = expectedViewTaskId === undefined
            ? await tx.reviewView.findUnique({ where: { id: viewId }, select: { status: true } })
            : await lockReviewViewHoverProducer(tx, viewId, expectedViewTaskId);
          if (!isCurrent(view)) {
            if (expectedViewTaskId !== undefined) return false;
            await tx.reviewViewHoverIndex.deleteMany({ where: { viewId } });
            return false;
          }
          await tx.reviewViewHoverIndex.upsert({
            where: { viewId },
            create: { viewId, status: input.status, summaryJson, ...columns },
            update: { status: input.status, summaryJson, ...columns },
          });
          if (!input.files) return true;
          await tx.reviewViewHoverFile.deleteMany({ where: { viewId } });
          const files = Object.entries(input.files);
          if (files.length === 0) return true;
          await tx.reviewViewHoverFile.createMany({
            data: files.map(([fileId, file]) => ({ viewId, fileId, dataJson: toJson(file) })),
          });
          return true;
        // A large index (thousands of identifiers, MBs of JSON) on a slow disk takes longer than
        // Prisma's default 5 s interactive-transaction timeout; the commit then fails and nothing is kept.
        }, { isolationLevel: "Serializable", timeout: HOVER_WRITE_TIMEOUT_MS, maxWait: HOVER_WRITE_TIMEOUT_MS }),
      );
    } catch (error) {
      // The view was deleted (retention) while its index was computing: the
      // upsert's insert hits the ReviewView foreign key, or the cascade removed
      // the index row under the file insert. Nothing is left to attach it to.
      if (isForeignKeyViolation(error) || isRecordNotFound(error)) return false;
      throw error;
    }
    if (!stored || expectedViewTaskId !== undefined) return stored;
    // A transition committed between the check above and this write deletes
    // the index only if it ran its delete after this commit; read again so
    // the other order cannot leave a historical view with an index either.
    const after = await this.prisma.reviewView.findUnique({ where: { id: viewId }, select: { status: true } });
    if (isCurrent(after)) return true;
    await this.prisma.reviewViewHoverIndex.deleteMany({ where: { viewId } });
    return false;
  }

  async deleteReviewViewHover(viewId: string, expectedViewTaskId?: string | null): Promise<void> {
    if (expectedViewTaskId === undefined) {
      await this.prisma.reviewViewHoverIndex.deleteMany({ where: { viewId } });
      return;
    }
    await this.prisma.$transaction(async tx => {
      if (await lockReviewViewHoverProducer(tx, viewId, expectedViewTaskId)) {
        await tx.reviewViewHoverIndex.deleteMany({ where: { viewId } });
      }
    });
  }

  async listPendingReviewViewHovers(): Promise<string[]> {
    const rows = await this.prisma.reviewViewHoverIndex.findMany({
      where: { status: "pending" },
      select: { viewId: true },
      orderBy: { viewId: "asc" },
    });
    return rows.map((row) => row.viewId);
  }

  async deleteHistoricalReviewViewHovers(limit: number): Promise<number> {
    const rows = await this.prisma.reviewViewHoverIndex.findMany({
      where: { view: { status: { in: [...HISTORICAL_REVIEW_VIEW_STATUSES] } } },
      select: { viewId: true },
      orderBy: { viewId: "asc" },
      take: limit,
    });
    if (rows.length === 0) return 0;
    // File slices go with ON DELETE CASCADE. The count is what was found, so
    // a row a concurrent transition removed first does not end the caller's loop early.
    await this.prisma.reviewViewHoverIndex.deleteMany({
      where: { viewId: { in: rows.map((row) => row.viewId) } },
    });
    return rows.length;
  }

  async getReviewViewHoverSummary(viewId: string): Promise<ReviewViewHoverSummary | undefined> {
    const row = await this.prisma.reviewViewHoverIndex.findUnique({
      where: { viewId },
      select: { status: true, summaryJson: true, updatedAt: true },
    });
    if (!row) return undefined;
    const summary = row.summaryJson as unknown as Omit<ReviewViewHoverSummary, "updatedAt">;
    return {
      ...summary,
      status: row.status as ReviewViewHoverSummary["status"],
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async getReviewViewHoverFile(viewId: string, fileId: string): Promise<ReviewViewHoverFile | undefined> {
    const row = await this.prisma.reviewViewHoverFile.findUnique({
      where: { viewId_fileId: { viewId, fileId } },
      select: { dataJson: true },
    });
    return row ? row.dataJson as unknown as ReviewViewHoverFile : undefined;
  }

  async getReviewViewDiff(viewId: string, key: string): Promise<ReviewViewDiffRecord | undefined> {
    const row = await this.prisma.reviewViewDiff.findUnique({ where: { viewId_key: { viewId, key } } });
    return row ? reviewViewDiffFromRow(row) : undefined;
  }

  async claimReviewViewDiff(
    input: Pick<SaveReviewViewDiffInput, "viewId" | "key" | "fromSha" | "toSha">,
  ): Promise<{ record: ReviewViewDiffRecord; created: boolean } | undefined> {
    try {
      const row = await this.prisma.reviewViewDiff.create({
        data: { viewId: input.viewId, key: input.key, fromSha: input.fromSha, toSha: input.toSha, status: "PENDING" },
      });
      return { record: reviewViewDiffFromRow(row), created: true };
    } catch (error) {
      if (isForeignKeyViolation(error)) return undefined;
      if (!isUniqueConstraintViolation(error)) throw error;
      const existing = await this.getReviewViewDiff(input.viewId, input.key);
      return existing ? { record: existing, created: false } : undefined;
    }
  }

  async saveReviewViewDiff(input: SaveReviewViewDiffInput): Promise<ReviewViewDiffRecord | undefined> {
    const data = {
      fromSha: input.fromSha,
      toSha: input.toSha,
      status: input.status,
      error: input.error ?? null,
      diffJson: input.diff ? toJson(input.diff) : Prisma.DbNull,
      mapJson: input.map ? toJson(input.map) : Prisma.DbNull,
    };
    try {
      const row = await this.prisma.reviewViewDiff.upsert({
        where: { viewId_key: { viewId: input.viewId, key: input.key } },
        create: { viewId: input.viewId, key: input.key, ...data },
        update: data,
      });
      return reviewViewDiffFromRow(row);
    } catch (error) {
      if (isForeignKeyViolation(error)) return undefined;
      throw error;
    }
  }

  async deleteReviewViewDiff(viewId: string, key: string): Promise<void> {
    await this.prisma.reviewViewDiff.deleteMany({ where: { viewId, key } });
  }

  async getReviewViewHoverSnippet(viewId: string, key: string): Promise<ReviewViewHoverSnippet | undefined> {
    const row = await this.prisma.reviewViewHoverIndex.findUnique({
      where: { viewId },
      select: { snippetsJson: true },
    });
    const snippets = row?.snippetsJson as Record<string, ReviewViewHoverSnippet> | null | undefined;
    return snippets && typeof snippets === "object" && Object.hasOwn(snippets, key) ? snippets[key] : undefined;
  }

  async getReviewViewHoverReferences(viewId: string, key: string): Promise<ReviewViewHoverReferenceLookup | undefined> {
    const row = await this.prisma.reviewViewHoverIndex.findUnique({
      where: { viewId },
      select: { referencesJson: true },
    });
    const table = row?.referencesJson as ReviewViewHoverReferenceTable | null | undefined;
    return table && typeof table === "object" ? referenceLookup(table, key) : undefined;
  }

  async getReviewViewHoverComponentDoc(viewId: string, key: string): Promise<ReviewViewComponentDoc | undefined> {
    const row = await this.prisma.reviewViewHoverIndex.findUnique({
      where: { viewId },
      select: { docsJson: true },
    });
    const docs = row?.docsJson as Record<string, ReviewViewComponentDoc> | null | undefined;
    return docs && typeof docs === "object" && Object.hasOwn(docs, key) ? docs[key] : undefined;
  }

  async listReviewViewHoverComponentDocKeys(viewId: string): Promise<string[]> {
    const row = await this.prisma.reviewViewHoverIndex.findUnique({ where: { viewId }, select: { docsJson: true } });
    const docs = row?.docsJson as Record<string, unknown> | null | undefined;
    return docs && typeof docs === "object" && !Array.isArray(docs) ? Object.keys(docs) : [];
  }

  async createProxyTaskToken(input: CreateProxyTaskTokenInput): Promise<ProxyTaskTokenRecord> {
    // Same Task row lock as private question settlement. Ordinary callers may
    // still issue before a Task exists, as in the legacy gateway path.
    const [row] = await this.prisma.$queryRaw<PrismaProxyTaskTokenRow[]>(Prisma.sql`
      WITH task_scope AS MATERIALIZED (SELECT "privateReviewQuestion" FROM "Task" WHERE id = ${input.taskId} FOR UPDATE)
      INSERT INTO "ProxyTaskToken" ("tokenHash", "sessionId", "gitlabUserId", "taskId", "credentialId", "containerId", "expiresAt")
      SELECT ${input.tokenHash}, ${input.sessionId ?? null}, ${input.gitlabUserId ?? null}, ${input.taskId},
        ${input.credentialId}, ${input.containerId ?? null}, ${new Date(input.expiresAt)}
      WHERE NOT EXISTS (SELECT 1 FROM task_scope WHERE "privateReviewQuestion")
      RETURNING *`);
    if (!row) throw new Error("Business tokens are unavailable for private review questions");
    return proxyTaskTokenFromRow(row);
  }

  async getProxyTaskToken(tokenHash: string): Promise<ProxyTaskTokenRecord | undefined> {
    const row = await this.prisma.proxyTaskToken.findUnique({ where: { tokenHash } });
    return row ? proxyTaskTokenFromRow(row) : undefined;
  }

  async revokeProxyTaskTokens(
    filter: ProxyTaskTokenFilter,
    revokedAt: string = new Date().toISOString(),
  ): Promise<number> {
    const result = await this.prisma.proxyTaskToken.updateMany({
      // `revokedAt: null` is what makes a repeated call return 0 instead of
      // moving the timestamp: revoking twice is normal (cancel then finish).
      where: { ...filter, ...("taskId" in filter ? { sessionId: filter.sessionId ?? null } : {}), revokedAt: null },
      data: { revokedAt: new Date(revokedAt) },
    });
    return result.count;
  }

  private async findOrCreateTask(
    tx: PrismaTaskStoreTransactionClient,
    input: CreateTaskInput,
    dedupeKey: string,
  ): Promise<CreateTaskResult> {
    if (input.terminalStatus) {
      const priorRecord = await tx.task.findFirst({ where: { dedupeKey } });
      if (priorRecord) {
        return { task: taskFromRow(priorRecord), created: false };
      }
      const now = new Date();
      const row = await createTaskRow(tx, {
        ...taskCreateData(input, dedupeKey),
        status: input.terminalStatus,
        errorMessage: input.errorMessage,
        completedAt: now,
        ...(input.statusNoteState ? { statusNoteState: input.statusNoteState } : {}),
      });
      return { task: taskFromRow(row), created: true };
    }
    const reviewNoteId = verifiedGitLabReviewNoteId(input);
    if (reviewNoteId !== undefined) {
      const replay = await this.lookupGitLabReviewNote(tx, input, reviewNoteId);
      if (replay) return { task: replay, created: false };
    }
    const note = gitLabCommandNote(input);
    if (note) {
      // This check and the insert share the serializable transaction. The
      // delivery identity survives changes to the agent, MR head or plan.
      const replay = await tx.task.findFirst({
        where: {
          projectId: input.project.id, trigger: input.trigger, issueIid: input.issue?.iid ?? null,
          mergeRequestIid: input.mergeRequest?.iid ?? null, rerunReason: { in: note.reasons },
          OR: ["id", "note_id"].flatMap(field => [note.id, String(note.id)].map(value => ({
            payloadJson: { path: [...note.path, field], equals: value },
          }))),
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      if (replay) return { task: taskFromRow(replay), created: false, noteReplay: true };
    }
    const replayFirst = input.dedupeAcrossStatuses || isAxPublicMrQuestionNoteInput(input);
    if (replayFirst || (isNoPlanTaskInput(input) && input.rerunReason !== "manual_task_rerun")) {
      const replay = await tx.task.findFirst({
        where: { dedupeKey },
        orderBy: replayFirst ? [{ createdAt: "asc" }, { id: "asc" }] : undefined,
      });
      if (replay) {
        return { task: taskFromRow(replay), created: false };
      }
    }
    const active: Prisma.TaskWhereInput = { dedupeKey, status: { in: ["PENDING", "RUNNING"] } };
    const existing = reviewNoteId === undefined
      ? await tx.task.findFirst({ where: active })
      : (await tx.task.findMany({ where: active })).find(row => canJoinReviewNote(input, {
        headSha: row.headSha, rerunReason: row.rerunReason, payload: row.payloadJson,
      }));
    if (existing) {
      if (reviewNoteId !== undefined) await tx.agentLog.create({ data: {
        taskId: existing.id, stream: "gitlab", message: gitLabJoinedReviewNoteMessage(reviewNoteId),
      } });
      return { task: taskFromRow(existing), created: false };
    }
    if (isExclusiveMergeRequestWriteInput(input)) {
      const conflict = await tx.task.findFirst({
        where: {
          projectId: input.project.id,
          mergeRequestIid: input.mergeRequest?.iid,
          headSha: input.headSha,
          ...taskGenerationWhere(input.generation ?? 1),
          trigger: {
            in: isNoPlanTaskInput(input)
              ? [
                "MR_FIX_PLAN",
                "MR_FIX_PLAN_REVISED",
                "MR_REVIEW_FOLLOWUP",
                "MR_AUTO_FIX",
                "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
                "CI_REBASE",
                "CI_COMMITS",
                "SLASH_FIX",
                "SLASH_BATCH",
              ]
              : [
              "MR_REVIEW_FOLLOWUP",
              "MR_AUTO_FIX",
              "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
              "CI_REBASE",
              "CI_COMMITS",
              "SLASH_FIX",
              "SLASH_BATCH",
            ],
          },
          status: { in: ["PENDING", "RUNNING"] },
        },
        orderBy: { createdAt: "asc" },
      });
      if (conflict) {
        return { task: taskFromRow(conflict), created: false, conflict: true };
      }
    }

    const row = await createTaskRow(tx, taskCreateData(input, dedupeKey));
    await seedPrismaTokenUsageState(tx, row);
    return { task: taskFromRow(row), created: true };
  }

  private async findCompactedLogIds(excludedTaskIds: string[], maxLogsPerTask: number): Promise<string[]> {
    const excludedTaskFilter = excludedTaskIds.length > 0
      ? Prisma.sql`AND "taskId" NOT IN (${Prisma.join(excludedTaskIds)})`
      : Prisma.empty;
    // Ranked newest-first by INSERTION order. The id is a random UUID, so
    // ranking by it decided arbitrarily which of two rows written in the same
    // millisecond survived — dropping the newer one, and with it half of a
    // split JSON frame, leaving the other half to render as malformed JSON.
    // The sequence column is monotonic and matches the in-memory store, which
    // retains by insertion order.
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id"
      FROM (
        SELECT
          "id",
          ROW_NUMBER() OVER (PARTITION BY "taskId" ORDER BY "sequence" DESC) AS "retentionRank"
        FROM "AgentLog"
        WHERE NOT ("stream" = 'gitlab' AND starts_with("message", ${GITLAB_JOINED_REVIEW_NOTE_LOG_PREFIX}))
        ${excludedTaskFilter}
      ) AS ranked
      WHERE ranked."retentionRank" > ${maxLogsPerTask}
      LIMIT ${RETENTION_BATCH_SIZE}
    `);
    return rows.map((row) => row.id);
  }

  private async reservePendingLatestHead(
    tx: PrismaTaskStoreTransactionClient,
    input: CreateTaskInput,
    lifecycle: PrismaMergeRequestLifecycleRow | null,
    activeRow: PrismaTaskRow,
  ): Promise<PrismaTaskRow> {
    const mergeRequest = requireMergeRequestForLatestHead(input);
    const headSha = requireHeadShaForLatestHead(input);
    const activeHeadSha = activeRow.headSha ?? (
      lifecycle?.activeTaskId === activeRow.id ? lifecycle.activeHeadSha ?? undefined : undefined
    );
    const pendingInput = inputForPendingLatestHead(input, activeHeadSha);
    const pendingDedupeKey = makeTaskDedupeKey(pendingInput);
    const currentPending = lifecycle?.pendingTaskId
      ? await tx.task.findUnique({ where: { id: lifecycle.pendingTaskId } })
      : null;
    let pendingRow: PrismaTaskRow;
    if (currentPending && isActiveTaskRow(currentPending) && currentPending.headSha === headSha) {
      pendingRow = currentPending;
    } else {
      if (currentPending && isActiveTaskRow(currentPending)) {
        await tx.task.update({
          where: { id: currentPending.id },
          data: taskPatchData({
            status: "SUPERSEDED",
            completedAt: new Date().toISOString(),
            errorMessage: "Superseded by newer merge request head",
          }),
        });
      }
      const reservation = await this.findOrCreateTask(tx, pendingInput, pendingDedupeKey);
      const row = await tx.task.findUnique({ where: { id: reservation.task.id } });
      if (!row) {
        throw new Error(`Task not found: ${reservation.task.id}`);
      }
      pendingRow = row;
    }

    await tx.mergeRequestLifecycle.upsert({
      where: {
        projectId_mergeRequestIid: {
          projectId: pendingInput.project.id,
          mergeRequestIid: mergeRequest.iid,
        },
      },
      create: lifecycleData({
        projectId: pendingInput.project.id,
        mergeRequestIid: mergeRequest.iid,
        generation: pendingInput.generation ?? lifecycle?.generation ?? activeRow.generation ?? 1,
        generationStartedAt: lifecycle?.generationStartedAt
          ? toIso(lifecycle.generationStartedAt)
          : pendingInput.lifecycleEventTime ?? new Date().toISOString(),
        containerId: pendingInput.containerId ?? lifecycle?.containerId ?? activeRow.containerId ?? "",
        workspacePath: pendingInput.workspacePath ?? lifecycle?.workspacePath ?? activeRow.workspacePath ?? "",
        headSha,
        lastReviewedSha: lifecycle?.lastReviewedSha ?? undefined,
        activeTaskId: activeRow.id,
        activeHeadSha,
        pendingTaskId: pendingRow.id,
        pendingHeadSha: pendingRow.headSha ?? headSha,
        status: "OPEN",
        closedAt: lifecycle?.closedAt ? toIso(lifecycle.closedAt) : undefined,
      }),
      update: pruneUndefined({
        containerId: pendingInput.containerId ?? lifecycle?.containerId ?? activeRow.containerId ?? "",
        workspacePath: pendingInput.workspacePath ?? lifecycle?.workspacePath ?? activeRow.workspacePath ?? "",
        generation: pendingInput.generation ?? lifecycle?.generation ?? activeRow.generation ?? 1,
        generationStartedAt: lifecycle?.generationStartedAt ?? (
          pendingInput.lifecycleEventTime ? new Date(pendingInput.lifecycleEventTime) : new Date()
        ),
        headSha,
        lastReviewedSha: lifecycleLastReviewedShaForUpdate(lifecycle),
        activeTaskId: activeRow.id,
        activeHeadSha: activeHeadSha ?? null,
        pendingTaskId: pendingRow.id,
        pendingHeadSha: pendingRow.headSha ?? headSha,
        status: "OPEN",
        closedAt: null,
      }),
    });
    return pendingRow;
  }

  private async adoptActiveMergeRequestReviewTask(
    tx: PrismaTaskStoreTransactionClient,
    input: CreateTaskInput,
    lifecycle: PrismaMergeRequestLifecycleRow | null,
    activeRow: PrismaTaskRow,
    activeHeadSha: string,
  ): Promise<void> {
    const mergeRequest = requireMergeRequestForLatestHead(input);
    await tx.mergeRequestLifecycle.upsert({
      where: {
        projectId_mergeRequestIid: {
          projectId: input.project.id,
          mergeRequestIid: mergeRequest.iid,
        },
      },
      create: lifecycleData({
        projectId: input.project.id,
        mergeRequestIid: mergeRequest.iid,
        generation: input.generation ?? lifecycle?.generation ?? activeRow.generation ?? 1,
        generationStartedAt: lifecycle?.generationStartedAt
          ? toIso(lifecycle.generationStartedAt)
          : input.lifecycleEventTime ?? new Date().toISOString(),
        containerId: input.containerId ?? lifecycle?.containerId ?? activeRow.containerId ?? "",
        workspacePath: input.workspacePath ?? lifecycle?.workspacePath ?? activeRow.workspacePath ?? "",
        headSha: activeHeadSha,
        lastReviewedSha: lifecycle?.lastReviewedSha ?? undefined,
        activeTaskId: activeRow.id,
        activeHeadSha,
        ...(lifecycle?.pendingTaskId ? { pendingTaskId: lifecycle.pendingTaskId } : {}),
        ...(lifecycle?.pendingHeadSha ? { pendingHeadSha: lifecycle.pendingHeadSha } : {}),
        status: "OPEN",
        closedAt: lifecycle?.closedAt ? toIso(lifecycle.closedAt) : undefined,
      }),
      update: pruneUndefined({
        containerId: input.containerId ?? lifecycle?.containerId ?? activeRow.containerId ?? "",
        workspacePath: input.workspacePath ?? lifecycle?.workspacePath ?? activeRow.workspacePath ?? "",
        generation: input.generation ?? lifecycle?.generation ?? activeRow.generation ?? 1,
        generationStartedAt: lifecycle?.generationStartedAt ?? (
          input.lifecycleEventTime ? new Date(input.lifecycleEventTime) : new Date()
        ),
        headSha: activeHeadSha,
        lastReviewedSha: lifecycleLastReviewedShaForUpdate(lifecycle),
        activeTaskId: activeRow.id,
        activeHeadSha,
        pendingTaskId: lifecycle?.pendingTaskId ?? undefined,
        pendingHeadSha: lifecycle?.pendingHeadSha ?? undefined,
        status: "OPEN",
        closedAt: null,
      }),
    });
  }

  private async findActiveMergeRequestReviewTask(
    tx: PrismaTaskStoreTransactionClient,
    projectId: number,
    mergeRequestIid: number,
    excludedTaskId: string | undefined,
    generation: number,
  ): Promise<PrismaTaskRow | null> {
    const rows = await tx.task.findMany({
      where: {
        projectId,
        mergeRequestIid,
        status: { in: ["PENDING", "RUNNING"] },
      },
      orderBy: { createdAt: "asc" },
    });
    return rows
      .filter((task) =>
        task.id !== excludedTaskId &&
        (task.generation ?? 1) === generation &&
        Boolean(task.headSha) &&
        isAutomaticMergeRequestReviewTrigger(task.trigger)
      )
      .sort(compareLegacyActiveTaskRows)[0] ?? null;
  }

  private async findRunningHeadlessMergeRequestReviewTask(
    tx: PrismaTaskStoreTransactionClient,
    projectId: number,
    mergeRequestIid: number,
    generation: number,
  ): Promise<PrismaTaskRow | null> {
    const rows = await tx.task.findMany({
      where: {
        projectId,
        mergeRequestIid,
        status: "RUNNING",
        ...taskGenerationWhere(generation),
      },
      orderBy: { createdAt: "asc" },
    });
    return rows.find((task) =>
      (task.generation ?? 1) === generation &&
      !task.headSha &&
      isAutomaticMergeRequestReviewTrigger(task.trigger)
    ) ?? null;
  }

  private async supersedePendingHeadlessMergeRequestReviewTasks(
    tx: PrismaTaskStoreTransactionClient,
    projectId: number,
    mergeRequestIid: number,
    generation: number,
  ): Promise<void> {
    const rows = await tx.task.findMany({
      where: {
        projectId,
        mergeRequestIid,
        status: "PENDING",
        ...taskGenerationWhere(generation),
      },
      orderBy: { createdAt: "asc" },
    });
    const completedAt = new Date().toISOString();
    await Promise.all(rows
      .filter((task) =>
        (task.generation ?? 1) === generation &&
        !task.headSha &&
        isAutomaticMergeRequestReviewTrigger(task.trigger)
      )
      .map((task) =>
        tx.task.update({
          where: { id: task.id },
          data: taskPatchData({
            status: "SUPERSEDED",
            completedAt,
            errorMessage: "Superseded by known merge request head",
          }),
        })
      ));
  }

  private async supersedePendingMergeRequestReviewTasks(
    tx: PrismaTaskStoreTransactionClient,
    projectId: number,
    mergeRequestIid: number,
    generation: number,
    excludedTaskIds: Set<string>,
  ): Promise<void> {
    const rows = await tx.task.findMany({
      where: {
        projectId,
        mergeRequestIid,
        status: "PENDING",
        ...taskGenerationWhere(generation),
      },
      orderBy: { createdAt: "asc" },
    });
    const completedAt = new Date().toISOString();
    await Promise.all(rows
      .filter((task) =>
        !excludedTaskIds.has(task.id) &&
        (task.generation ?? 1) === generation &&
        isAutomaticMergeRequestReviewTrigger(task.trigger)
      )
      .map((task) =>
        tx.task.update({
          where: { id: task.id },
          data: taskPatchData({
            status: "SUPERSEDED",
            completedAt,
            errorMessage: "Superseded by running merge request review",
          }),
        })
      ));
  }

  /**
   * Every Serializable transaction in this store goes through here, so one
   * policy (`transaction-retry.ts`) decides how long a P2034 / 40001 / 40P01 is
   * worth retrying. Jitter is the load-bearing part: lockstep retries by two
   * conflicting writers reproduce the same conflict, so the backoff must
   * de-correlate them, not merely delay them.
   */
  private async withSerializableRetry<T>(operation: () => Promise<T>): Promise<T> {
    return withTransactionRetry(operation, {
      policy: this.options.transactionRetry ?? DEFAULT_TRANSACTION_RETRY_POLICY,
      sleep: (ms) => this.sleep(ms),
    });
  }

  protected async sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }
}

// Advance only the oldest future capacity timer. Already-due jobs have a
// delivery, and a subsequent Docker authorization delay must remain intact.
function advanceProjectWaiter(now: Date) {
  return Prisma.sql`
    UPDATE "Task" SET "processAfter" = ${now}, "payloadJson" =
      jsonb_set("payloadJson", '{projectCapacityWait,retryAt}', to_jsonb(${now.toISOString()}::text))
    WHERE id = (
      SELECT t.id FROM "Task" t JOIN released r ON r."projectId" = t."projectId"
      WHERE t.status = 'PENDING' AND t."processAfter" > ${now}
        AND t."payloadJson"#>>'{projectCapacityWait,taskId}' = t.id
        AND t."payloadJson"#>>'{projectCapacityWait,retryAt}' = to_char(t."processAfter", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ORDER BY t."createdAt", t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED
    ) RETURNING id`;
}

/** Shared database-only finalization. The caller owns the Serializable transaction. */
export async function finalizeMergeRequestReviewInTransaction(
  tx: PrismaTaskStoreTransactionClient,
  input: FinalizeMergeRequestReviewTaskInput,
): Promise<FinalizeMergeRequestReviewTaskResult> {
  const taskRow = await tx.task.findUnique({ where: { id: input.taskId } });
  if (!taskRow) {
    throw new Error(`Task not found: ${input.taskId}`);
  }
  const task = taskFromRow(taskRow);
  if (input.runOwner && task.runOwner !== input.runOwner) {
    return { task: summarizeTask(task), shouldReport: false };
  }
  if (!task.mergeRequest) {
    const row = await tx.task.update({
      where: { id: task.id },
      data: taskPatchData(finalTaskPatch(task, input)),
    });
    return { task: summarizeTask(taskFromRow(row)), shouldReport: true };
  }

  const lifecycleWhere = {
    projectId_mergeRequestIid: {
      projectId: task.project.id,
      mergeRequestIid: task.mergeRequest.iid,
    },
  };
  const lifecycle = await tx.mergeRequestLifecycle.findUnique({ where: lifecycleWhere });
  if (lifecycle?.status === "CLOSED") {
    const cancelled = await cancelFinalizingTask(tx, taskRow, input.completedAt);
    return { task: summarizeTask(taskFromRow(cancelled)), shouldReport: false };
  }

  if (taskRow.status !== "PENDING" && taskRow.status !== "RUNNING") {
    return { task: summarizeTask(task), shouldReport: false };
  }

  // A close/reopen may win between the Worker's last check and this transaction.
  if (lifecycle && task.trigger === "SLASH_REVIEW" && isPinnedSubstrateReview(task) &&
      lifecycle.generation !== (task.generation ?? 1)) {
    const superseded = await supersedeTask(tx, taskRow, input);
    return { task: summarizeTask(taskFromRow(superseded)), shouldReport: false };
  }

  // Scoped public questions own their answer, independent of the MR review slot.
  if (isPublicMergeRequestAsk(task) || readDockerLiveQuestionPin(task)) {
    if (!input.runOwner || task.status !== "RUNNING") return { task: summarizeTask(task), shouldReport: false };
    if (!task.headSha || task.generation === undefined || lifecycle?.status !== "OPEN" ||
        lifecycle.generation !== task.generation || lifecycle.headSha !== task.headSha) {
      const superseded = await supersedeTask(tx, taskRow, input);
      return { task: summarizeTask(taskFromRow(superseded)), shouldReport: false };
    }
    const finalized = await tx.task.update({
      where: { id: task.id },
      data: taskPatchData({ ...finalTaskPatch(task, input), lastReviewedSha: task.lastReviewedSha }),
    });
    return { task: summarizeTask(taskFromRow(finalized)), shouldReport: true };
  }

  // Supersede only when someone else really holds the slot: a live holder,
  // or a lifecycle that has moved past this task's head. A pointer left on
  // a task that already ended (cancelled outside the lifecycle-aware path)
  // at this same head is a free slot, the reading the reservation takes;
  // superseding on it would discard a finished review with no follow-up.
  const activeHolder = lifecycle?.activeTaskId && !lifecycleMatchesTaskRow(lifecycle, taskRow)
    ? await tx.task.findUnique({ where: { id: lifecycle.activeTaskId } })
    : null;
  if (
    lifecycle && lifecycle.activeTaskId && !lifecycleMatchesTaskRow(lifecycle, taskRow) &&
    ((activeHolder && isActiveTaskRow(activeHolder)) || headMovedPast(lifecycle.headSha, taskRow.headSha))
  ) {
    const superseded = await supersedeTask(tx, taskRow, input);
    return { task: summarizeTask(taskFromRow(superseded)), shouldReport: false };
  }

  if (lifecycle?.pendingTaskId && lifecycle.pendingHeadSha === task.headSha) {
    const duplicatePendingTask = await tx.task.findUnique({ where: { id: lifecycle.pendingTaskId } });
    if (duplicatePendingTask && isActiveTaskRow(duplicatePendingTask)) {
      await supersedeTask(tx, duplicatePendingTask, input);
    }
  } else if (lifecycle?.pendingTaskId && lifecycle.pendingHeadSha && lifecycle.pendingHeadSha !== task.headSha) {
    const followUpTaskId = lifecycle.pendingTaskId;
    const followUpHeadSha = lifecycle.pendingHeadSha;
    const superseded = await supersedeTask(tx, taskRow, input);
    await tx.mergeRequestLifecycle.update({
      where: lifecycleWhere,
      data: {
        headSha: followUpHeadSha,
        activeTaskId: followUpTaskId,
        activeHeadSha: followUpHeadSha,
        pendingTaskId: null,
        pendingHeadSha: null,
      },
    });
    return {
      task: summarizeTask(taskFromRow(superseded)),
      shouldReport: false,
      followUpTaskId,
    };
  }

  if (taskRow.status !== "RUNNING") {
    return { task: summarizeTask(task), shouldReport: false };
  }

  const finalized = await tx.task.update({
    where: { id: task.id },
    data: taskPatchData({
      ...finalTaskPatch(task, input),
      reportableGeneration: task.generation ?? lifecycle?.generation ?? 1,
      reportableHeadSha: task.headSha ?? lifecycle?.headSha ?? undefined,
    }),
  });
  await tx.mergeRequestLifecycle.upsert({
    where: lifecycleWhere,
    create: lifecycleData({
      projectId: task.project.id,
      mergeRequestIid: task.mergeRequest.iid,
      generation: task.generation ?? 1,
      generationStartedAt: task.startedAt ?? task.createdAt,
      containerId: task.containerId ?? "",
      workspacePath: task.workspacePath ?? "",
      headSha: task.headSha,
      lastReviewedSha: input.status === "COMPLETED" ? task.headSha : lifecycle?.lastReviewedSha ?? undefined,
      status: "OPEN",
    }),
    update: pruneUndefined({
      // Never moves the head back (same rule as the in-memory store).
      headSha: lifecycle?.headSha ?? task.headSha,
      lastReviewedSha: input.status === "COMPLETED" ? task.headSha : lifecycleLastReviewedShaForUpdate(lifecycle),
      activeTaskId: null,
      activeHeadSha: null,
      pendingTaskId: null,
      pendingHeadSha: null,
    }),
  });
  return { task: summarizeTask(taskFromRow(finalized)), shouldReport: true };
}

async function supersedeTask(
  tx: PrismaTaskStoreTransactionClient,
  task: PrismaTaskRow,
  input: FinalizeMergeRequestReviewTaskInput,
): Promise<PrismaTaskRow> {
  return tx.task.update({
    where: { id: task.id },
    data: taskPatchData({
      status: "SUPERSEDED",
      completedAt: input.completedAt,
      errorMessage: input.errorMessage,
    }),
  });
}

async function cancelFinalizingTask(
  tx: PrismaTaskStoreTransactionClient,
  task: PrismaTaskRow,
  completedAt: string,
): Promise<PrismaTaskRow> {
  if (task.status !== "PENDING" && task.status !== "RUNNING") {
    return task;
  }
  return tx.task.update({
    where: { id: task.id },
    data: taskPatchData({
      status: "CANCELLED",
      completedAt,
      errorMessage: "Merge request lifecycle is closed",
    }),
  });
}

/** What terminal retention keeps of a candidate row across pages. */
export type RetentionCandidate = { id: string; controlled: boolean };

/**
 * Classifies a terminal-retention candidate as soon as its page is read, so the
 * sweep holds only ids and a flag rather than every collected row's payload:
 * any retained control row still needs a complete proof under lock before deletion.
 */
export function toRetentionCandidate(task: {
  id: string;
  payloadJson: Prisma.JsonValue;
  runnerExecutionJson: Prisma.JsonValue | null;
  taskControl?: { taskId: string } | null;
}): RetentionCandidate | undefined {
  if (hasAxRuntimeState({ payload: task.payloadJson, runnerExecution: task.runnerExecutionJson })) return undefined;
  const controlled = hasTaskControlledRetentionState(task.payloadJson);
  // An independently retained aggregate would block a bulk Task delete (ON DELETE RESTRICT).
  // Route only plausible retirements to the locked verifier. Never infer release from age.
  if (task.taskControl && !controlled) return undefined;
  if (controlled) {
    const receipt = (task.payloadJson as { runnerControlledRetirement?: { remoteDeletion?: unknown } }).runnerControlledRetirement;
    if (receipt?.remoteDeletion !== "CONFIRMED") return undefined;
  }
  return { id: task.id, controlled };
}

/**
 * Keyset cursor as a `where` disjunction: strictly older by `createdAt`, or
 * the same instant and a lower id. Written out rather than using Prisma's
 * `cursor`/`skip`, which requires the cursor row to still satisfy the filter —
 * and a task's status can change between two pages of a scroll.
 */
function cursorWhere(cursor: { createdAt: string; id: string }): Prisma.TaskWhereInput[] {
  const createdAt = new Date(cursor.createdAt);
  return [
    { createdAt: { lt: createdAt } },
    { createdAt, id: { lt: cursor.id } },
  ];
}

/** Rows of a queue group: everything but the review-view tasks folded into their reviews. */
const TASK_GROUP_ROW_WHERE: Prisma.TaskWhereInput = {
  trigger: { notIn: [REVIEW_VIEW_TRIGGER, REVIEW_VIEW_HOVER_TRIGGER] as PrismaTaskModel["trigger"][] },
};

/** Groups strictly after the cursor: `max < c OR (max = c AND key < k)`, as the in-memory store compares. */
function groupCursorHaving(cursor: TaskGroupCursor): Prisma.TaskScalarWhereWithAggregatesInput {
  const lastActivityAt = new Date(cursor.lastActivityAt);
  return {
    OR: [
      { createdAt: { _max: { lt: lastActivityAt } } },
      { AND: [{ createdAt: { _max: { equals: lastActivityAt } } }, { groupKey: { lt: cursor.key } }] },
    ],
  };
}

/** Translates the shared filter rules into a Prisma `where`. */
function taskFilterWhere(filter: TaskQueueFilter): Prisma.TaskWhereInput {
  const clauses = taskFilterClauses(filter);
  return { privateReviewQuestion: false, ...(clauses ? { OR: clauses.map(clauseWhere) } : {}) };
}

function clauseWhere(clause: TaskFilterClause): Prisma.TaskWhereInput {
  return {
    ...(clause.statuses ? { status: { in: clause.statuses as PrismaTaskModel["status"][] } } : {}),
    ...(clause.notStatuses ? { status: { notIn: clause.notStatuses as PrismaTaskModel["status"][] } } : {}),
    ...(clause.reportStatuses ? { reportStatus: { in: clause.reportStatuses } } : {}),
    // `notIn` skips NULLs in SQL, and a task with no report status at all is
    // exactly the ordinary case this arm must keep — so spell out the null.
    ...(clause.notReportStatuses
      ? { OR: [{ reportStatus: null }, { reportStatus: { notIn: clause.notReportStatuses } }] }
      : {}),
  };
}

function promptBlockFromRow(row: PrismaPromptBlockSnapshotRow): PromptBlockSnapshot {
  return {
    id: row.id,
    taskId: row.taskId,
    ordinal: row.ordinal,
    blockId: row.blockId,
    contentHash: row.contentHash,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
  };
}

function selectedCompletedReviewReceipt(taskId: Prisma.Sql, runId: Prisma.Sql, headSha: string): Prisma.Sql {
  return Prisma.sql`
    SELECT receipt."runId" FROM "SubstrateReviewReceipt" receipt
    WHERE receipt."taskId" = ${taskId} AND receipt."runId" = ${runId} AND receipt."targetSha" = ${headSha}
      AND receipt."managerKey" IS NOT NULL AND receipt.result->>'status' = 'completed'
  `;
}

function agentFields(agent: AgentName) {
  return isCodingAgentAddon(agent) ? { agent: "addon" as const, agentAddon: agent } : { agent, agentAddon: null };
}

function agentFromRow(row: Pick<PrismaTaskRow, "agent" | "agentAddon">): AgentName {
  if (row.agent !== "addon") return row.agent;
  if (!isCodingAgentAddon(row.agentAddon)) throw new Error("Missing coding agent addon id");
  return row.agentAddon;
}

export function taskFromRow(row: PrismaTaskRow): Task {
  return {
    id: row.id,
    ...(row.privateReviewQuestion ? { privateReviewQuestion: true } : {}),
    trigger: row.trigger,
    status: row.status,
    project: {
      id: row.projectId,
      pathWithNamespace: row.projectPath,
      webUrl: optional(row.projectWebUrl),
      defaultBranch: optional(row.projectDefaultBranch),
    },
    mergeRequest: row.mergeRequestIid === null
      ? undefined
      : {
          iid: row.mergeRequestIid,
          title: optional(row.mergeRequestTitle),
          sourceBranch: row.sourceBranch ?? "",
          targetBranch: row.targetBranch ?? "",
          sourceProject: sourceProjectFromRow(row),
          targetProject: {
            id: row.projectId,
            pathWithNamespace: row.projectPath,
            webUrl: optional(row.projectWebUrl),
            defaultBranch: optional(row.projectDefaultBranch),
          },
          webUrl: optional(row.mergeRequestWebUrl),
        },
    issue: row.issueIid === null
      ? undefined
      : {
          iid: row.issueIid,
          title: optional(row.issueTitle),
          description: optional(row.issueDescription),
          state: optional(row.issueState),
          webUrl: optional(row.issueWebUrl),
        },
    agent: agentFromRow(row),
    command: row.commandJson ? row.commandJson as SlashCommand : undefined,
    dedupeKey: row.dedupeKey,
    payload: row.payloadJson,
    triggerActor: actorFromJson(row.triggerActorJson),
    approvalActor: actorFromJson(row.approvalActorJson),
    headSha: optional(row.headSha),
    lastReviewedSha: optional(row.lastReviewedSha),
    processAfter: optionalIso(row.processAfter),
    rerunReason: optional(row.rerunReason),
    awaitingActorOauthSince: optionalIso(row.awaitingActorOauthSince),
    awaitingActorOauthUserId: row.awaitingActorOauthUserId ?? undefined,
    generation: row.generation ?? undefined,
    containerId: optional(row.containerId),
    workspacePath: optional(row.workspacePath),
    runnerExecution: row.runnerExecutionJson ? row.runnerExecutionJson as unknown as Task["runnerExecution"] : undefined,
    reportStatus: reportStatusFromRow(row.reportStatus),
    reportAttempts: row.reportAttempts ?? 0,
    nextReportAt: optionalIso(row.nextReportAt),
    lastReportError: optional(row.lastReportError),
    runOwner: optional(row.runOwner),
    runClaimUntil: optionalIso(row.runClaimUntil),
    workerPhase: workerPhaseFromRow(row.workerPhase),
    reportableGeneration: row.reportableGeneration ?? undefined,
    reportableHeadSha: optional(row.reportableHeadSha),
    reportDecisionAt: optionalIso(row.reportDecisionAt),
    statusNoteId: row.statusNoteId ?? undefined,
    statusNoteState: statusNoteStateFromRow(row.statusNoteState),
    promptComposition: promptCompositionFromJson(row.promptCompositionJson),
    feSkillsProbe: feSkillsProbeFromJson(row.feSkillsProbeJson),
    reviewExtractionFunnel: reviewExtractionFunnelFromRow(row.reviewExtractionFunnelJson),
    reviewParseFailure: reviewParseFailureFromRow(row.reviewParseFailureJson),
    ...(Array.isArray(row.publishedReviewDiscussionsJson) ? {
      publishedReviewDiscussions: row.publishedReviewDiscussionsJson as unknown as Task["publishedReviewDiscussions"],
    } : {}),
    createdAt: toIso(row.createdAt),
    startedAt: optionalIso(row.startedAt),
    completedAt: optionalIso(row.completedAt),
    errorMessage: optional(row.errorMessage),
  };
}

function auditEventFromRow(row: PrismaAuditEventRow): AuditEvent {
  return {
    id: row.id,
    actor: actorFromJson(row.actorJson),
    action: row.action as AuditEvent["action"],
    source: row.source as AuditEvent["source"],
    result: row.result,
    taskId: optional(row.taskId),
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid ?? undefined,
    issueIid: row.issueIid ?? undefined,
    artifactId: optional(row.artifactId),
    credentialId: optional(row.credentialId),
    detail: optional(row.detail),
    createdAt: toIso(row.createdAt),
  };
}

function actorFromJson(value: Prisma.JsonValue | null): ActorIdentity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value["username"] !== "string") {
    return undefined;
  }
  return value as unknown as ActorIdentity;
}

function promptCompositionFromJson(value: Prisma.JsonValue | null): PromptComposition | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Array.isArray(value["blocks"]) ||
    typeof value["promptHash"] !== "string"
  ) {
    return undefined;
  }
  const composition = value as unknown as PromptComposition;
  // #61 T3.1: `skippedBlocks` is optional and absent from every row written
  // before it existed, so a malformed value must degrade to "not recorded"
  // rather than reaching PromptCompositionPanel, where `.map` on a non-array
  // would take down the whole task-detail panel.
  const skipped = value["skippedBlocks"];
  if (skipped !== undefined && !isPromptSkippedBlockList(skipped)) {
    const { skippedBlocks: _malformed, ...rest } = composition;
    return rest;
  }
  return composition;
}

function isPromptSkippedBlockList(value: Prisma.JsonValue): boolean {
  return Array.isArray(value) && value.every((entry) =>
    !!entry &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    typeof entry["id"] === "string" &&
    typeof entry["reason"] === "string" &&
    typeof entry["ownedBy"] === "string" &&
    (entry["verdict"] === "available" || entry["verdict"] === "degraded" || entry["verdict"] === "unavailable")
  );
}

function feSkillsProbeFromJson(value: Prisma.JsonValue | null): FeSkillsProbe | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value["status"] !== "string" ||
    !Array.isArray(value["missing"]) ||
    !Array.isArray(value["skills"])
  ) {
    return undefined;
  }
  return value as unknown as FeSkillsProbe;
}

function logFromRow(row: PrismaAgentLogRow): AgentLog {
  return {
    id: row.id,
    taskId: row.taskId,
    stream: row.stream as AgentLog["stream"],
    message: row.message,
    timestamp: toIso(row.timestamp),
  };
}

/** Keep rebinding serialized with the index mutation, including across replicas. */
async function lockReviewViewHoverProducer(tx: Pick<PrismaTaskStoreTransactionClient, "$queryRaw">, viewId: string, producerId: string | null) {
  const [view] = await tx.$queryRaw<Array<{ status: string }>>(Prisma.sql`
    SELECT status FROM "ReviewView" WHERE id = ${viewId} AND "viewTaskId" IS NOT DISTINCT FROM ${producerId} FOR SHARE
  `);
  return view ?? null;
}

/** Worker leases are judged by PostgreSQL's clock, the same source TaskControl
 * and AX Session authorization use, so an app/DB clock skew cannot make the two
 * persistence paths disagree about one `runOwner`. Also used by the AX credential
 * reservation and controlled backend stop leases. */
export async function databaseClock(tx: Pick<PrismaTaskStoreTransactionClient, "$queryRaw">): Promise<Date> {
  const rows = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
  return rows[0]!.now;
}

async function seedPrismaTokenUsageState(
  tx: PrismaTaskStoreTransactionClient,
  task: PrismaTaskRow,
): Promise<void> {
  const previousTaskId = runnerContextReuseFromPayload(task.payloadJson)?.previous?.taskId;
  if (!previousTaskId) {
    return;
  }
  const previous = await tx.tokenUsageIngestState.findUnique({ where: { taskId: previousTaskId } });
  const previousState = previous?.stateJson as unknown as AgentTokenUsageParserState | undefined;
  if (!previousState) {
    return;
  }
  // Snapshot the predecessor's per-source cumulative baseline into this task's
  // own persisted state at creation time, so later retention of the predecessor
  // (TokenUsageIngestState cascades on Task delete) cannot strand the delta
  // baseline and make the continuation recount already-billed tokens from zero.
  // modelBySource rides along so continuation frames without a model keep
  // their attribution.
  const state = createAgentTokenUsageParserState(
    previousState.previousBySource,
    previousState.modelBySource,
  );
  await tx.tokenUsageIngestState.upsert({
    where: { taskId: task.id },
    create: { taskId: task.id, stateJson: toJson(state) },
    update: {},
  });
}

async function ingestPrismaTokenUsage(
  tx: PrismaTaskStoreTransactionClient,
  task: PrismaTaskRow,
  logs: PrismaAgentLogRow[],
  usage?: TokenUsageCredential | "backfill",
): Promise<number> {
  // Usage events outlive Task retention, so visibility must be enforced before insertion.
  if (task.privateReviewQuestion) return 0;
  const current = await tx.tokenUsageIngestState.findUnique({ where: { taskId: task.id } });
  let state: AgentTokenUsageParserState;
  if (current) {
    state = current.stateJson as unknown as AgentTokenUsageParserState;
  } else {
    // Fallback for tasks whose state was never seeded (e.g. backfill of history
    // created before this seeding existed). Prefer the createTask-time snapshot;
    // this predecessor read only matters when that snapshot is absent.
    const previousTaskId = runnerContextReuseFromPayload(task.payloadJson)?.previous?.taskId;
    const previous = previousTaskId
      ? await tx.tokenUsageIngestState.findUnique({ where: { taskId: previousTaskId } })
      : null;
    const previousState = previous?.stateJson as unknown as AgentTokenUsageParserState | undefined;
    state = createAgentTokenUsageParserState(previousState?.previousBySource, previousState?.modelBySource);
  }

  const events: Prisma.TokenUsageEventCreateManyInput[] = [];
  const triggerActor = actorFromJson(task.triggerActorJson);
  const usageActor = actorFromJson(task.approvalActorJson) ?? triggerActor;
  for (const row of logs) {
    const result = ingestAgentTokenUsageLog(logFromRow(row), state);
    state = result.state;
    events.push(...result.increments.map((increment) => ({
      logId: row.id,
      frameIndex: increment.frameIndex,
      taskId: task.id,
      projectId: task.projectId,
      projectPath: task.projectPath,
      source: increment.source,
      model: increment.model,
      agent: agentFromRow(task),
      triggerActorUsername: triggerActor?.username,
      ...taskUsageAttribution(task.payloadJson, usageActor, increment.phase, usage),
      phase: increment.phase ?? null,
      timestamp: new Date(increment.timestamp),
      inputTokens: BigInt(increment.inputTokens),
      outputTokens: BigInt(increment.outputTokens),
      cachedInputTokens: BigInt(increment.cachedInputTokens),
      totalTokens: BigInt(increment.totalTokens),
    })));
  }

  // A completed round summarizes several responses. If one gateway write was
  // missed, bill only the remainder of that same round.
  let billable = events;
  if (events.length && task.agent === "codex" && isPinnedSubstrateReview({ payload: task.payloadJson }) &&
      ["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE", "PROFILE_HARVEST"].includes(task.trigger)) {
    const paid = await tx.$queryRaw<Array<{ source: string; input: bigint; output: bigint; cached: bigint; total: bigint }>>(Prisma.sql`
      SELECT source, SUM("inputTokens")::bigint AS input, SUM("outputTokens")::bigint AS output,
        SUM("cachedInputTokens")::bigint AS cached, SUM("totalTokens")::bigint AS total
      FROM "TokenUsageEvent"
      WHERE "taskId" = ${task.id} AND "logId" LIKE 'substrate-responses-%' AND source IS NOT NULL
      GROUP BY source`);
    const runs = new Map(paid.map(row => [row.source, row]));
    billable = events.flatMap(event => {
      const prior = event.source && runs.get(event.source);
      if (!prior) return [event];
      const inputTokens = BigInt(event.inputTokens) - prior.input;
      const outputTokens = BigInt(event.outputTokens) - prior.output;
      const cachedInputTokens = BigInt(event.cachedInputTokens) - prior.cached;
      const totalTokens = BigInt(event.totalTokens) - prior.total;
      if (totalTokens <= 0n || inputTokens < 0n || outputTokens < 0n || cachedInputTokens < 0n || cachedInputTokens > inputTokens) return [];
      return [{ ...event, inputTokens, outputTokens, cachedInputTokens, totalTokens }];
    });
  }
  const created = billable.length > 0
    ? await tx.tokenUsageEvent.createMany({ data: billable, skipDuplicates: true })
    : { count: 0 };
  await tx.tokenUsageIngestState.upsert({
    where: { taskId: task.id },
    create: { taskId: task.id, stateJson: toJson(state) },
    update: { stateJson: toJson(state) },
  });
  return created.count;
}

function tokenUsageEventFromRow(row: PrismaTokenUsageEventRow, includeAttribution: boolean): TokenUsageEvent {
  return {
    id: row.id,
    logId: row.logId,
    frameIndex: row.frameIndex,
    taskId: row.taskId,
    projectId: row.projectId ?? undefined,
    projectPath: row.projectPath,
    source: optional(row.source),
    model: optional(row.model),
    agent: optional(row.agent),
    triggerActorUsername: optional(row.triggerActorUsername),
    ...(includeAttribution && row.credentialId && {
      credentialId: row.credentialId,
      usageActorGitlabUserId: row.usageActorGitlabUserId ?? undefined,
    }),
    ...(row.phase !== null && row.phase !== undefined ? { phase: row.phase } : {}),
    timestamp: toIso(row.timestamp),
    inputTokens: Number(row.inputTokens),
    outputTokens: Number(row.outputTokens),
    cachedInputTokens: Number(row.cachedInputTokens),
    totalTokens: Number(row.totalTokens),
  };
}

function sessionFromRow(row: PrismaAgentSessionRow): AgentSession {
  return {
    id: row.id,
    taskId: row.taskId,
    agent: agentFromRow(row),
    status: row.status as AgentSession["status"],
    containerId: optional(row.containerId),
    workspacePath: optional(row.workspacePath),
    attachTokenHash: optional(row.attachTokenHash),
    attachTokenUserId: row.attachTokenUserId ?? undefined,
    attachTokenExpiresAt: optionalIso(row.attachTokenExpiresAt),
    gitlabUserId: row.gitlabUserId ?? undefined,
    gitlabUsername: optional(row.gitlabUsername),
    expiresAt: toIso(row.expiresAt),
    createdAt: toIso(row.createdAt),
  };
}

function gitLabUserCredentialFromRow(row: PrismaGitLabUserCredentialRow): GitLabUserCredential {
  return {
    gitlabUserId: row.gitlabUserId,
    username: row.username,
    name: optional(row.name),
    email: optional(row.email),
    avatarUrl: optional(row.avatarUrl),
    profileUrl: optional(row.profileUrl),
    encryptedAccessToken: row.encryptedAccessToken,
    encryptedRefreshToken: row.encryptedRefreshToken,
    accessTokenExpiresAt: toIso(row.accessTokenExpiresAt),
    scopes: row.scopes,
    selectorHash: row.selectorHash,
  };
}

function skillFromRow(row: PrismaSkillSnapshotRow): SkillSnapshot {
  return {
    id: row.id,
    taskId: row.taskId,
    name: row.name,
    source: row.source as SkillSnapshot["source"],
    contentHash: row.contentHash,
    content: row.content,
    // Spread rather than assign: a pre-#65 row (or a temporary skill) has SQL
    // NULL here, and an explicit `filePath: undefined` would make the index
    // render "undefined" instead of falling back to the locate instruction.
    ...(row.filePath === null || row.filePath === undefined ? {} : { filePath: row.filePath }),
    ...(row.packageName ? { packageName: row.packageName } : {}),
    ...(row.packageSha ? { packageSha: row.packageSha } : {}),
    ...(row.role ? { role: row.role } : {}),
    createdAt: toIso(row.createdAt),
  };
}

function contextSnapshotFromRow(row: PrismaGitLabContextSnapshotRow): GitLabContextSnapshot {
  return row.payloadJson as unknown as GitLabContextSnapshot;
}

function contextClearMarkerFromRow(row: PrismaContextClearMarkerRow): ContextClearMarker {
  return {
    id: row.id,
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid ?? undefined,
    issueIid: row.issueIid ?? undefined,
    scope: row.scope as ContextClearMarker["scope"],
    actorUsername: optional(row.actorUsername),
    gitlabNoteId: optional(row.gitlabNoteId),
    createdAt: toIso(row.createdAt),
  };
}

function issuePlanArtifactFromRow(row: PrismaIssuePlanArtifactRow): IssuePlanArtifact {
  return {
    id: row.id,
    taskId: row.taskId,
    projectId: row.projectId,
    issueIid: row.issueIid,
    planHash: row.planHash,
    sourcePath: row.sourcePath,
    sourceTokenHash: row.sourceTokenHash,
    publicSourceUrl: row.publicSourceUrl,
    plannotatorUrl: row.plannotatorUrl,
    plannotatorJson: row.plannotatorJson,
    approvalStatus: row.approvalStatus as IssuePlanArtifact["approvalStatus"],
    approvalNoteId: optional(row.approvalNoteId),
    approvedByUsername: optional(row.approvedByUsername),
    approvalActor: actorFromJson(row.approvalActorJson),
    implementationTaskId: optional(row.implementationTaskId),
    draftMergeRequestIid: row.draftMergeRequestIid ?? undefined,
    draftMergeRequestWebUrl: optional(row.draftMergeRequestWebUrl),
    createdAt: toIso(row.createdAt),
    approvedAt: optionalIso(row.approvedAt),
    supersededAt: optionalIso(row.supersededAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function issuePlanActionFromRow(row: PrismaIssuePlanActionRow): IssuePlanAction {
  return {
    id: row.id,
    artifactId: optional(row.artifactId),
    projectId: row.projectId,
    issueIid: row.issueIid,
    action: row.action as IssuePlanAction["action"],
    source: row.source as IssuePlanAction["source"],
    actorUsername: optional(row.actorUsername),
    actorGitLabUserId: row.actorGitLabUserId ?? undefined,
    actorAvatarUrl: optional(row.actorAvatarUrl),
    actorProfileUrl: optional(row.actorProfileUrl),
    feedback: optional(row.feedback),
    gitlabNoteId: optional(row.gitlabNoteId),
    resultStatus: row.resultStatus,
    resultTaskId: optional(row.resultTaskId),
    createdAt: toIso(row.createdAt),
  };
}

function mergeRequestPlanArtifactFromRow(row: PrismaMergeRequestPlanArtifactRow): MergeRequestPlanArtifact {
  return {
    id: row.id,
    taskId: row.taskId,
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid,
    headSha: row.headSha,
    generation: row.generation,
    sourceBranch: row.sourceBranch,
    targetBranch: row.targetBranch,
    planHash: row.planHash,
    sourcePath: row.sourcePath,
    sourceTokenHash: row.sourceTokenHash,
    publicSourceUrl: row.publicSourceUrl,
    plannotatorUrl: row.plannotatorUrl,
    plannotatorJson: row.plannotatorJson,
    approvalStatus: row.approvalStatus as MergeRequestPlanArtifact["approvalStatus"],
    approvalNoteId: optional(row.approvalNoteId),
    approvedByUsername: optional(row.approvedByUsername),
    approvalActor: actorFromJson(row.approvalActorJson),
    implementationTaskId: optional(row.implementationTaskId),
    createdAt: toIso(row.createdAt),
    approvedAt: optionalIso(row.approvedAt),
    supersededAt: optionalIso(row.supersededAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function mergeRequestPlanActionFromRow(row: PrismaMergeRequestPlanActionRow): MergeRequestPlanAction {
  return {
    id: row.id,
    artifactId: optional(row.artifactId),
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid,
    action: row.action as MergeRequestPlanAction["action"],
    source: row.source as MergeRequestPlanAction["source"],
    actorUsername: optional(row.actorUsername),
    actorGitLabUserId: row.actorGitLabUserId ?? undefined,
    actorAvatarUrl: optional(row.actorAvatarUrl),
    actorProfileUrl: optional(row.actorProfileUrl),
    feedback: optional(row.feedback),
    gitlabNoteId: optional(row.gitlabNoteId),
    resultStatus: row.resultStatus,
    resultTaskId: optional(row.resultTaskId),
    createdAt: toIso(row.createdAt),
  };
}

function lifecycleFromRow(row: PrismaMergeRequestLifecycleRow): MergeRequestLifecycle {
  return {
    key: row.key,
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid,
    generation: row.generation,
    generationStartedAt: toIso(row.generationStartedAt),
    containerId: row.containerId,
    workspacePath: row.workspacePath,
    headSha: optional(row.headSha),
    lastReviewedSha: optional(row.lastReviewedSha),
    activeTaskId: optional(row.activeTaskId),
    activeHeadSha: optional(row.activeHeadSha),
    pendingTaskId: optional(row.pendingTaskId),
    pendingHeadSha: optional(row.pendingHeadSha),
    credentialId: optional(row.credentialId),
    status: row.status as MergeRequestLifecycle["status"],
    closedAt: optionalIso(row.closedAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function lifecycleLastReviewedShaForUpdate(lifecycle: PrismaMergeRequestLifecycleRow | null): string | null | undefined {
  return lifecycle ? lifecycle.lastReviewedSha : undefined;
}

function lifecycleData(input: MergeRequestLifecycleInput): Prisma.MergeRequestLifecycleUncheckedCreateInput {
  return {
    key: makeMergeRequestLifecycleKey(input.projectId, input.mergeRequestIid),
    projectId: input.projectId,
    mergeRequestIid: input.mergeRequestIid,
    generation: input.generation,
    generationStartedAt: input.generationStartedAt ? new Date(input.generationStartedAt) : undefined,
    containerId: input.containerId,
    workspacePath: input.workspacePath,
    headSha: input.headSha,
    lastReviewedSha: input.lastReviewedSha,
    ...(input.activeTaskId !== undefined ? { activeTaskId: input.activeTaskId } : {}),
    ...(input.activeHeadSha !== undefined ? { activeHeadSha: input.activeHeadSha } : {}),
    ...(input.pendingTaskId !== undefined ? { pendingTaskId: input.pendingTaskId } : {}),
    ...(input.pendingHeadSha !== undefined ? { pendingHeadSha: input.pendingHeadSha } : {}),
    ...(input.credentialId !== undefined ? { credentialId: input.credentialId } : {}),
    status: input.status,
    closedAt: input.closedAt ? new Date(input.closedAt) : input.status === "OPEN" ? null : undefined,
  };
}

/**
 * Creates a task row with its queue group key. The few keys that name the
 * task's own id (a dependency scan that is its own batch, a task without a
 * trigger) only exist once the row does, so those are written in a second
 * statement of the same transaction.
 */
async function createTaskRow(
  tx: PrismaTaskStoreTransactionClient,
  data: Prisma.TaskUncheckedCreateInput,
): Promise<PrismaTaskRow> {
  const row = await tx.task.create({ data });
  if (row.groupKey) {
    return row;
  }
  // A dependency scan without a batch id is the batch itself (`scan:<own id>`).
  return tx.task.update({ where: { id: row.id }, data: { groupKey: taskGroupKey({ id: row.id, project: { id: row.projectId }, trigger: row.trigger, payload: row.payloadJson }) } });
}

function activePlanAsideFrom(artifact: PrismaIssuePlanArtifactModel | PrismaMergeRequestPlanArtifactModel): Prisma.TaskWhereInput {
  return {
    id: { not: artifact.taskId },
    projectId: artifact.projectId,
    status: { in: ["PENDING", "RUNNING"] },
    ...("mergeRequestIid" in artifact ? {
      mergeRequestIid: artifact.mergeRequestIid, headSha: artifact.headSha,
      ...taskGenerationWhere(artifact.generation),
      trigger: { in: ["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED"] },
    } : {
      issueIid: artifact.issueIid,
      trigger: { in: ["ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED"] },
    }),
  };
}

function taskCreateData(input: CreateTaskInput, dedupeKey: string): Prisma.TaskUncheckedCreateInput {
  const groupKey = taskGroupKeyWithoutId(input);
  const { id, payload } = newTaskIdentity(input);
  return {
    id,
    trigger: input.trigger,
    status: "PENDING",
    projectId: input.project.id,
    projectPath: input.project.pathWithNamespace,
    projectWebUrl: input.project.webUrl,
    projectDefaultBranch: input.project.defaultBranch,
    mergeRequestIid: input.mergeRequest?.iid,
    mergeRequestTitle: input.mergeRequest?.title,
    mergeRequestWebUrl: input.mergeRequest?.webUrl,
    sourceProjectId: input.mergeRequest?.sourceProject?.id,
    sourceProjectPath: input.mergeRequest?.sourceProject?.pathWithNamespace,
    sourceProjectWebUrl: input.mergeRequest?.sourceProject?.webUrl,
    sourceProjectDefaultBranch: input.mergeRequest?.sourceProject?.defaultBranch,
    issueIid: input.issue?.iid,
    issueTitle: input.issue?.title,
    issueDescription: input.issue?.description,
    issueState: input.issue?.state,
    issueWebUrl: input.issue?.webUrl,
    // A key naming the task's own id only exists once the row does; `createTaskRow` fills that one in.
    ...(groupKey ? { groupKey } : {}),
    sourceBranch: input.mergeRequest?.sourceBranch,
    targetBranch: input.mergeRequest?.targetBranch,
    ...agentFields(input.agent),
    commandJson: input.command ? toJson(input.command) : undefined,
    payloadJson: toJson(payload),
    triggerActorJson: input.triggerActor ? toJson(input.triggerActor) : undefined,
    approvalActorJson: input.approvalActor ? toJson(input.approvalActor) : undefined,
    dedupeKey,
    headSha: input.headSha,
    lastReviewedSha: input.lastReviewedSha,
    processAfter: input.processAfter ? new Date(input.processAfter) : undefined,
    rerunReason: input.rerunReason,
    generation: input.generation,
    containerId: input.containerId,
    workspacePath: input.workspacePath,
    ...(input.statusNoteId ? { statusNoteId: input.statusNoteId, statusNoteState: "CREATED" } : {}),
  };
}

function contextSnapshotData(snapshot: GitLabContextSnapshot): Prisma.GitLabContextSnapshotUncheckedCreateInput {
  return {
    id: snapshot.contextSnapshotId,
    taskId: snapshot.taskId,
    selector: snapshot.selector,
    trigger: snapshot.trigger,
    contextFetchedAt: new Date(snapshot.contextFetchedAt),
    payloadJson: toJson(snapshot),
    latestIncludedNoteId: snapshot.latestIncludedNoteId === undefined ? undefined : String(snapshot.latestIncludedNoteId),
    latestQueriedNoteId: snapshot.latestQueriedNoteId === undefined ? undefined : String(snapshot.latestQueriedNoteId),
    maxItems: snapshot.maxItems,
    maxBytes: snapshot.maxBytes,
    includedBytes: snapshot.includedBytes,
    truncated: snapshot.truncated,
    omittedItemCount: snapshot.omittedItemCount,
  };
}

function issuePlanArtifactCreateData(input: CreateIssuePlanArtifactInput): Prisma.IssuePlanArtifactUncheckedCreateInput {
  return {
    id: input.id,
    taskId: input.taskId,
    projectId: input.projectId,
    issueIid: input.issueIid,
    planHash: input.planHash,
    sourcePath: input.sourcePath,
    sourceTokenHash: input.sourceTokenHash,
    publicSourceUrl: input.publicSourceUrl,
    plannotatorUrl: input.plannotatorUrl,
    plannotatorJson: input.plannotatorJson === undefined ? undefined : toJson(input.plannotatorJson),
    approvalStatus: "PENDING",
  };
}

function issuePlanActionCreateData(input: CreateIssuePlanActionInput): Prisma.IssuePlanActionUncheckedCreateInput {
  return {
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
  };
}

function contextClearMarkerCreateData(input: CreateContextClearMarkerInput): Prisma.ContextClearMarkerUncheckedCreateInput {
  return {
    projectId: input.projectId,
    mergeRequestIid: input.mergeRequestIid,
    issueIid: input.issueIid,
    scope: input.scope,
    actorUsername: input.actorUsername,
    gitlabNoteId: input.gitlabNoteId,
  };
}

function mergeRequestPlanArtifactCreateData(
  input: CreateMergeRequestPlanArtifactInput,
): Prisma.MergeRequestPlanArtifactUncheckedCreateInput {
  return {
    id: input.id,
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
    plannotatorJson: input.plannotatorJson === undefined ? undefined : toJson(input.plannotatorJson),
    approvalStatus: "PENDING",
  };
}

function mergeRequestPlanActionCreateData(
  input: CreateMergeRequestPlanActionInput,
): Prisma.MergeRequestPlanActionUncheckedCreateInput {
  return {
    artifactId: input.artifactId,
    projectId: input.projectId,
    mergeRequestIid: input.mergeRequestIid,
    action: input.action,
    source: input.source,
    actorUsername: input.actorUsername,
    actorAvatarUrl: input.actorAvatarUrl,
    actorProfileUrl: input.actorProfileUrl,
    feedback: input.feedback,
    gitlabNoteId: input.gitlabNoteId,
    resultStatus: input.resultStatus,
    resultTaskId: input.resultTaskId,
  };
}

function sourceProjectFromRow(row: PrismaTaskRow): ProjectRef | undefined {
  if (row.sourceProjectId === null || row.sourceProjectPath === null) {
    return undefined;
  }
  return {
    id: row.sourceProjectId,
    pathWithNamespace: row.sourceProjectPath,
    webUrl: optional(row.sourceProjectWebUrl),
    defaultBranch: optional(row.sourceProjectDefaultBranch),
  };
}

function taskPatchData(patch: UpdateTaskPatch): Prisma.TaskUpdateManyMutationInput {
  const data: Prisma.TaskUpdateManyMutationInput = {};
  if (patch.status !== undefined) {
    data.status = patch.status;
  }
  if (patch.startedAt !== undefined) {
    data.startedAt = new Date(patch.startedAt);
  }
  if (patch.completedAt !== undefined) {
    data.completedAt = new Date(patch.completedAt);
  }
  if (patch.errorMessage !== undefined) {
    data.errorMessage = patch.errorMessage;
  }
  if (patch.payload !== undefined) {
    data.payloadJson = toJson(patch.payload);
  }
  if ("triggerActor" in patch) {
    data.triggerActorJson = patch.triggerActor ? toJson(patch.triggerActor) : Prisma.JsonNull;
  }
  if ("approvalActor" in patch) {
    data.approvalActorJson = patch.approvalActor ? toJson(patch.approvalActor) : Prisma.JsonNull;
  }
  if (patch.headSha !== undefined) {
    data.headSha = patch.headSha;
  }
  if (patch.lastReviewedSha !== undefined) {
    data.lastReviewedSha = patch.lastReviewedSha;
  }
  if ("processAfter" in patch) {
    data.processAfter = patch.processAfter ? new Date(patch.processAfter) : null;
  }
  if ("awaitingActorOauthSince" in patch) {
    data.awaitingActorOauthSince = patch.awaitingActorOauthSince ? new Date(patch.awaitingActorOauthSince) : null;
  }
  if ("awaitingActorOauthUserId" in patch) {
    data.awaitingActorOauthUserId = patch.awaitingActorOauthUserId ?? null;
  }
  if (patch.containerId !== undefined) {
    data.containerId = patch.containerId;
  }
  if (patch.generation !== undefined) {
    data.generation = patch.generation;
  }
  if (patch.workspacePath !== undefined) {
    data.workspacePath = patch.workspacePath;
  }
  if ("reportStatus" in patch) {
    data.reportStatus = patch.reportStatus ?? null;
  }
  if (patch.reportAttempts !== undefined) {
    data.reportAttempts = patch.reportAttempts;
  }
  if ("nextReportAt" in patch) {
    data.nextReportAt = patch.nextReportAt ? new Date(patch.nextReportAt) : null;
  }
  if ("lastReportError" in patch) {
    data.lastReportError = patch.lastReportError ?? null;
  }
  if ("runOwner" in patch) {
    data.runOwner = patch.runOwner ?? null;
  }
  if ("runClaimUntil" in patch) {
    data.runClaimUntil = patch.runClaimUntil ? new Date(patch.runClaimUntil) : null;
  }
  if ("workerPhase" in patch) {
    data.workerPhase = patch.workerPhase ?? null;
  }
  if ("reportableGeneration" in patch) {
    data.reportableGeneration = patch.reportableGeneration ?? null;
  }
  if ("reportableHeadSha" in patch) {
    data.reportableHeadSha = patch.reportableHeadSha ?? null;
  }
  if ("reportDecisionAt" in patch) {
    data.reportDecisionAt = patch.reportDecisionAt ? new Date(patch.reportDecisionAt) : null;
  }
  if ("statusNoteId" in patch) {
    data.statusNoteId = patch.statusNoteId ?? null;
  }
  if ("statusNoteState" in patch) {
    data.statusNoteState = patch.statusNoteState ?? null;
  }
  if ("promptComposition" in patch) {
    data.promptCompositionJson = patch.promptComposition ? toJson(patch.promptComposition) : Prisma.JsonNull;
  }
  if ("feSkillsProbe" in patch) {
    data.feSkillsProbeJson = patch.feSkillsProbe ? toJson(patch.feSkillsProbe) : Prisma.JsonNull;
  }
  if ("reviewExtractionFunnel" in patch) {
    data.reviewExtractionFunnelJson = patch.reviewExtractionFunnel ? toJson(patch.reviewExtractionFunnel) : Prisma.JsonNull;
  }
  if ("reviewParseFailure" in patch) {
    data.reviewParseFailureJson = patch.reviewParseFailure ? toJson(patch.reviewParseFailure) : Prisma.JsonNull;
  }
  if ("publishedReviewDiscussions" in patch) {
    data.publishedReviewDiscussionsJson = patch.publishedReviewDiscussions ? toJson(patch.publishedReviewDiscussions) : Prisma.JsonNull;
  }
  return data;
}

function reportAttemptsMatchWhere(reportAttempts: number): Pick<Prisma.TaskWhereInput, "reportAttempts"> {
  return { reportAttempts };
}

function optional(value: string | null): string | undefined {
  return value ?? undefined;
}

function reportStatusFromRow(value: string | null | undefined): ReportStatus | undefined {
  if (
    value === "PENDING" ||
    value === "SENDING" ||
    value === "RETRY_SCHEDULED" ||
    value === "REPORTED" ||
    value === "FAILED_FINAL" ||
    value === "SUPPRESSED"
  ) {
    return value;
  }
  if (value === "FAILED") {
    return "FAILED_FINAL";
  }
  return undefined;
}

function statusNoteStateFromRow(value: string | null | undefined): Task["statusNoteState"] {
  if (value === "CREATING" || value === "CREATED" || value === "FAILED" || value === "RETRYABLE") {
    return value;
  }
  return undefined;
}

function reviewExtractionFunnelFromRow(value: Prisma.JsonValue | null | undefined): Task["reviewExtractionFunnel"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const candidateBlocks = record["candidateBlocks"];
  const parsedBlocks = record["parsedBlocks"];
  const extractedComments = record["extractedComments"];
  if (
    typeof candidateBlocks !== "number" ||
    typeof parsedBlocks !== "number" ||
    typeof extractedComments !== "number"
  ) {
    return undefined;
  }
  return { candidateBlocks, parsedBlocks, extractedComments };
}

/**
 * Rehydrates a persisted `ReviewParseFailure`. Defensive rather than strict:
 * the record is observability only, so an unrecognized or partially-written
 * row degrades to `undefined` (the field simply doesn't show up in the API)
 * instead of failing the whole task read.
 */
function reviewParseFailureFromRow(value: Prisma.JsonValue | null | undefined): Task["reviewParseFailure"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const kind = record["kind"];
  if (kind !== "parse" && kind !== "schema" && kind !== "both") {
    return undefined;
  }
  const parseErrors = record["parseErrors"];
  const schemaErrors = record["schemaErrors"];
  const detectedAt = record["detectedAt"];
  if (typeof parseErrors !== "number" || typeof schemaErrors !== "number" || typeof detectedAt !== "string") {
    return undefined;
  }
  const rawDetails = Array.isArray(record["details"]) ? record["details"] : [];
  const details: ReviewParseFailureDetail[] = [];
  for (const entry of rawDetails) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const detail = entry as Record<string, unknown>;
    const detailKind = detail["kind"];
    const message = detail["message"];
    if ((detailKind !== "parse" && detailKind !== "schema") || typeof message !== "string") {
      continue;
    }
    details.push({
      kind: detailKind,
      message,
      ...(typeof detail["path"] === "string" ? { path: detail["path"] } : {}),
      ...(typeof detail["rawPreview"] === "string" ? { rawPreview: detail["rawPreview"] } : {}),
    });
  }
  const rejectedComments = record["rejectedComments"];
  return {
    kind,
    parseErrors,
    schemaErrors,
    ...(typeof rejectedComments === "number" ? { rejectedComments } : {}),
    details,
    detectedAt,
  };
}

function taskGenerationWhere(generation: number): Prisma.TaskWhereInput {
  return generation === 1
    ? { OR: [{ generation: 1 }, { generation: null }] }
    : { generation };
}

function workerPhaseFromRow(value: string | null | undefined): Task["workerPhase"] {
  if (value === "PREPARING" || value === "EXECUTING" || value === "REPORTING") {
    return value;
  }
  return undefined;
}

function optionalIso(value: Dateish | null): string | undefined {
  return value === null ? undefined : toIso(value);
}

function toIso(value: Dateish): string {
  return value instanceof Date ? value.toISOString() : value;
}

function skillSourceFromRow(row: PrismaSkillSourceModel): SkillSourceRecord {
  return {
    name: row.name,
    incarnation: row.incarnation,
    generation: row.generation,
    owner: row.owner,
    ...(row.ownerUserId !== null ? { ownerUserId: row.ownerUserId } : {}),
    ...(row.ownerGroupPath !== null ? { ownerGroupPath: row.ownerGroupPath } : {}),
    ...(row.marketplaceName !== null ? { marketplaceName: row.marketplaceName } : {}),
    ...(row.pluginName !== null ? { pluginName: row.pluginName } : {}),
    kind: row.kind as SkillSourceRecord["kind"],
    location: row.location,
    ...(row.ref !== null ? { ref: row.ref } : {}),
    ...(row.subdir !== null ? { subdir: row.subdir } : {}),
    ...(row.description !== null ? { description: row.description } : {}),
    visibility: "public",
    status: row.status === "delisted" ? "delisted" : "active",
    ...(row.currentSha !== null ? { currentSha: row.currentSha } : {}),
    ...(row.manifestJson !== null ? { manifest: row.manifestJson as unknown as SkillPackageManifest } : {}),
    ...(row.lastSyncedAt !== null ? { lastSyncedAt: row.lastSyncedAt.toISOString() } : {}),
    ...(row.lastError !== null ? { lastError: row.lastError } : {}),
    ...(row.deletedAt !== null ? { deletedAt: row.deletedAt.toISOString() } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function skillBindingWhere(scope: SkillBindingScope): { scopeKind: string; scopeRef: string | null } {
  return { scopeKind: scope.scopeKind, scopeRef: scope.scopeKind === "system" ? null : scope.scopeRef ?? null };
}

function skillBindingFromRow(row: PrismaSkillBindingModel): SkillBindingRecord {
  return {
    id: row.id,
    scopeKind: row.scopeKind as SkillBindingRecord["scopeKind"],
    ...(row.scopeRef !== null ? { scopeRef: row.scopeRef } : {}),
    roles: (row.roles ?? {}) as unknown as SkillBindingRecord["roles"],
    extraSkills: (Array.isArray(row.extraSkills) ? row.extraSkills : []) as unknown as SkillBindingRecord["extraSkills"],
    ...(row.updatedByUserId !== null ? { updatedByUserId: row.updatedByUserId } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function skillImportFromRow(row: PrismaSkillImportModel): SkillImportRecord {
  return {
    id: row.id,
    sourceName: row.sourceName,
    scopeKind: row.scopeKind as SkillImportRecord["scopeKind"],
    scopeRef: row.scopeRef,
    ...(row.importedByUserId !== null ? { importedByUserId: row.importedByUserId } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function isUniqueConstraintViolation(error: unknown): boolean {
  return hasPrismaErrorCode(error, "P2002");
}

function isRecordNotFound(error: unknown): boolean {
  return hasPrismaErrorCode(error, "P2025");
}

function isForeignKeyViolation(error: unknown): boolean {
  return hasPrismaErrorCode(error, "P2003");
}

function hasPrismaErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code;
}

const CREDENTIAL_ORDER_BY: Prisma.AgentCredentialOrderByWithRelationInput[] = [
  { createdAt: "asc" },
  { id: "asc" },
];

const CREDENTIAL_BINDING_ORDER_BY: Prisma.CredentialBindingOrderByWithRelationInput[] = [
  { boundAt: "desc" },
  { id: "desc" },
];

function credentialFromRow(row: PrismaAgentCredentialRow): AgentCredentialRecord {
  return {
    ...(row.quota ? { quota: row.quota as unknown as NonNullable<AgentCredentialRecord["quota"]> } : {}),
    ...(row.reserveQuotaPercent !== null && row.reserveQuotaPercent !== undefined ? { reserveQuotaPercent: row.reserveQuotaPercent } : {}),
    ...(row.reserveQuotaWeeklyPercent !== null && row.reserveQuotaWeeklyPercent !== undefined
      ? { reserveQuotaWeeklyPercent: row.reserveQuotaWeeklyPercent }
      : {}),
    id: row.id,
    ...(row.agent !== null ? { agent: row.agent as AgentName } : {}),
    ...(row.addonServiceId !== null ? { addonServiceId: row.addonServiceId } : {}),
    ...(row.addonLoginMethod !== null ? { addonLoginMethod: row.addonLoginMethod } : {}),
    method: row.method as CredentialMethod,
    label: row.label,
    ownerGitlabUserId: row.ownerGitlabUserId,
    ownerUsername: row.ownerUsername,
    ...(row.storageDir !== null ? { storageDir: row.storageDir } : {}),
    ...(row.encryptedMaterial !== null ? { encryptedMaterial: Uint8Array.from(row.encryptedMaterial) } : {}),
    ...(row.fingerprint !== null ? { fingerprint: row.fingerprint } : {}),
    ...(row.verifiedOk !== null ? { verifiedOk: row.verifiedOk } : {}),
    ...(row.verifiedAt !== null ? { verifiedAt: toIso(row.verifiedAt) } : {}),
    ...(row.verificationCode !== null ? { verificationCode: row.verificationCode } : {}),
    ...(row.disabledReason !== null ? { disabledReason: row.disabledReason } : {}),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function runPreferenceWhere(scope: RunPreferenceScope): { scopeKind: string; scopeRef: string | null } {
  return {
    scopeKind: scope.scopeKind,
    scopeRef: normalizeRunPreferenceScopeRef(scope.scopeKind, scope.scopeRef) ?? null,
  };
}

/** `SystemSetting` holds a single row under this id. */
const SYSTEM_SETTING_ROW_ID = "system";

/** §18.2.4: a patch's ignore rules as column data; undefined leaves the column alone. */
function ignoreRulesData(rules: ReviewViewIgnoreRule[] | undefined): { reviewViewIgnoreRules?: Prisma.InputJsonValue } {
  return rules === undefined ? {} : { reviewViewIgnoreRules: toJson(rules) };
}

/** A stored table read back; a malformed entry is dropped rather than failing every review that reads it. */
function ignoreRulesFromColumn(value: unknown, allowOff: boolean): ReviewViewIgnoreRule[] {
  return storedIgnoreRules(value, { allowOff }, (message) => console.warn(`[review-view] ${message}`));
}

function projectSettingsFromRow(row: PrismaProjectSettingRow): ProjectSettingsRecord {
  return {
    promptLanguage: PROMPT_LANGUAGES.find(value => value === row.promptLanguage),
    projectId: row.projectId,
    ...(row.projectPrompt !== null ? { projectPrompt: row.projectPrompt } : {}),
    reviewViewMode: parseReviewViewScopeMode(row.reviewViewMode),
    reviewViewIgnoreRules: ignoreRulesFromColumn(row.reviewViewIgnoreRules, true),
    reviewAutoResolveMode: parseReviewViewScopeMode(row.reviewAutoResolveMode),
    reviewVisualVerification: row.reviewVisualVerification,
    ...(row.reviewVisualRules !== null && { reviewVisualRules: visualRules.parse(row.reviewVisualRules) }),
    reviewViewTiming: parseReviewViewTimingScopeMode(row.reviewViewTiming),
    ...(parseCredentialDistribution(row.credentialDistribution)
      ? { credentialDistribution: parseCredentialDistribution(row.credentialDistribution) }
      : {}),
    ...(row.updatedByUserId !== null ? { updatedByUserId: row.updatedByUserId } : {}),
    updatedAt: toIso(row.updatedAt),
  };
}

function groupSettingsFromRow(row: PrismaGroupSettingRow): GroupSettingsRecord {
  return {
    promptLanguage: PROMPT_LANGUAGES.find(value => value === row.promptLanguage),
    groupPath: row.groupPath,
    reviewViewMode: parseReviewViewScopeMode(row.reviewViewMode),
    reviewViewIgnoreRules: ignoreRulesFromColumn(row.reviewViewIgnoreRules, true),
    reviewAutoResolveMode: parseReviewViewScopeMode(row.reviewAutoResolveMode),
    reviewVisualVerification: row.reviewVisualVerification,
    ...(row.reviewVisualRules !== null && { reviewVisualRules: visualRules.parse(row.reviewVisualRules) }),
    reviewViewTiming: parseReviewViewTimingScopeMode(row.reviewViewTiming),
    ...(parseCredentialDistribution(row.credentialDistribution)
      ? { credentialDistribution: parseCredentialDistribution(row.credentialDistribution) }
      : {}),
    ...(row.updatedByUserId !== null ? { updatedByUserId: row.updatedByUserId } : {}),
    updatedAt: toIso(row.updatedAt),
  };
}

function parseCredentialDistribution(
  value: unknown,
): import("@ci-agent/shared").CredentialDistributionMap | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: import("@ci-agent/shared").CredentialDistributionMap = {};
  for (const agent of Object.keys(value).filter(isAgentName)) {
    const mode = (value as Record<string, unknown>)[agent];
    if (mode === "priority" || mode === "weighted_quota" || mode === "highest_quota") {
      result[agent] = mode;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function systemSettingsFromRow(row: PrismaSystemSettingRow): SystemSettingsRecord {
  return {
    promptLanguage: PROMPT_LANGUAGES.find(value => value === row.promptLanguage),
    reviewViewMode: parseReviewViewSystemMode(row.reviewViewMode),
    reviewViewIgnoreRules: ignoreRulesFromColumn(row.reviewViewIgnoreRules, false),
    reviewAutoResolveMode: parseReviewViewSystemMode(row.reviewAutoResolveMode, DEFAULT_REVIEW_AUTO_RESOLVE_SYSTEM_MODE),
    reviewVisualVerification: row.reviewVisualVerification,
    ...(row.reviewVisualRules !== null && { reviewVisualRules: visualRules.parse(row.reviewVisualRules) }),
    reviewViewTiming: parseReviewViewTiming(row.reviewViewTiming),
    ...(row.updatedByUserId !== null ? { updatedByUserId: row.updatedByUserId } : {}),
    updatedAt: toIso(row.updatedAt),
  };
}

function runPreferenceFromRow(row: PrismaRunPreferenceRow): RunPreferenceRecord {
  const perAgent = parseRunPreferencePerAgent(row.perAgent);
  return {
    id: row.id,
    scopeKind: row.scopeKind as RunPreferenceScopeKind,
    ...(row.scopeRef !== null ? { scopeRef: row.scopeRef } : {}),
    ...(isAgentName(row.defaultAgent) ? { defaultAgent: row.defaultAgent } : {}),
    ...(perAgent ? { perAgent } : {}),
    ...(row.updatedByUserId !== null ? { updatedByUserId: row.updatedByUserId } : {}),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function credentialBindingFromRow(row: PrismaCredentialBindingRow): CredentialBindingRecord {
  const modelMapping = credentialModelMappingFromJson(row.modelMapping);
  return {
    id: row.id,
    credentialId: row.credentialId,
    ...(row.projectFallback ? { projectFallback: true } : {}),
    ...(row.fallbackIds?.length ? { fallbackIds: row.fallbackIds } : {}),
    ...(row.suspendedFor?.length ? { suspendedFor: row.suspendedFor } : {}),
    ...(isAgentName(row.runnerAgent) ? { runnerAgent: row.runnerAgent } : {}),
    ...(modelMapping ? { modelMapping } : {}),
    targetKind: row.targetKind as CredentialTargetKind,
    ...(row.targetRef !== null ? { targetRef: row.targetRef } : {}),
    ...(row.targetLabel !== null ? { targetLabel: row.targetLabel } : {}),
    boundByUserId: row.boundByUserId,
    boundAt: toIso(row.boundAt),
  };
}

function credentialModelMappingFromJson(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim() !== "",
  );
  return entries.length > 0 ? Object.fromEntries(entries.map(([key, model]) => [key, model.trim()])) : undefined;
}

function webhookInboxEntryFromRow(row: PrismaWebhookInboxRow): WebhookInboxEntry {
  return {
    id: row.id,
    status: row.status as WebhookInboxStatus,
    eventKind: row.eventKind,
    ...(row.projectId !== null ? { projectId: row.projectId } : {}),
    ...(row.mergeRequestIid !== null ? { mergeRequestIid: row.mergeRequestIid } : {}),
    ...(row.issueIid !== null ? { issueIid: row.issueIid } : {}),
    payload: row.payloadJson,
    attempts: row.attempts,
    nextAttemptAt: toIso(row.nextAttemptAt),
    ...(row.claimUntil !== null ? { claimUntil: toIso(row.claimUntil) } : {}),
    ...(row.lastError !== null ? { lastError: row.lastError } : {}),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    ...(row.completedAt !== null ? { completedAt: toIso(row.completedAt) } : {}),
  };
}

function reviewViewFromRow(row: PrismaReviewViewRow): ReviewViewRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid,
    generation: row.generation,
    headSha: row.headSha,
    baseSha: row.baseSha,
    startSha: row.startSha,
    reviewTaskId: row.reviewTaskId,
    ...(row.viewTaskId !== null ? { viewTaskId: row.viewTaskId } : {}),
    status: row.status as ReviewViewStatus,
    ...(row.statusReason !== null ? { statusReason: row.statusReason } : {}),
    schemaVersion: row.schemaVersion,
    ...(row.diffJson !== null ? { diff: row.diffJson as unknown as DiffSnapshot } : {}),
    ...(row.viewJson !== null ? { view: row.viewJson as unknown as NormalizedReviewView } : {}),
    ...(row.validationJson !== null ? { validation: row.validationJson as unknown as ValidationReport } : {}),
    ...(row.findingDiscussionsJson !== null
      ? { findingDiscussions: row.findingDiscussionsJson as unknown as ReviewViewFindingDiscussion[] }
      : {}),
    ...(row.stats !== null ? { stats: row.stats as unknown as ReviewViewStats } : {}),
    ...(row.progressJson !== null ? { progress: row.progressJson as unknown as ReviewViewProgress } : {}),
    ...(row.baselineViewId !== null ? { baselineViewId: row.baselineViewId } : {}),
    ...(row.firstOpenedAt !== null ? { firstOpenedAt: toIso(row.firstOpenedAt) } : {}),
    ...(row.firstOpenedByUserId !== null ? { firstOpenedByUserId: row.firstOpenedByUserId } : {}),
    ...(row.generationTrigger !== null ? { generationTrigger: row.generationTrigger as ReviewViewGenerationTrigger } : {}),
    ...(row.deferredAt !== null ? { deferredAt: toIso(row.deferredAt) } : {}),
    createdAt: toIso(row.createdAt),
    ...(row.readyAt !== null ? { readyAt: toIso(row.readyAt) } : {}),
    ...(row.supersededAt !== null ? { supersededAt: toIso(row.supersededAt) } : {}),
    ...(row.closedAt !== null ? { closedAt: toIso(row.closedAt) } : {}),
    updatedAt: toIso(row.updatedAt),
  };
}

/** Absent keys are left alone; `null` clears the column (`DbNull` for JSON). */
function reviewViewPatchData(patch: ReviewViewPatch): Prisma.ReviewViewUpdateManyMutationInput {
  const json = (value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull =>
    value === null ? Prisma.DbNull : toJson(value);
  const date = (value: string | null): Date | null => (value === null ? null : new Date(value));
  return {
    ...(patch.reviewTaskId !== undefined ? { reviewTaskId: patch.reviewTaskId } : {}),
    ...(patch.baseSha !== undefined ? { baseSha: patch.baseSha } : {}),
    ...(patch.startSha !== undefined ? { startSha: patch.startSha } : {}),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.statusReason !== undefined ? { statusReason: patch.statusReason } : {}),
    ...(patch.viewTaskId !== undefined ? { viewTaskId: patch.viewTaskId } : {}),
    ...(patch.diff !== undefined ? { diffJson: json(patch.diff) } : {}),
    ...(patch.view !== undefined ? { viewJson: json(patch.view) } : {}),
    ...(patch.validation !== undefined ? { validationJson: json(patch.validation) } : {}),
    ...(patch.findingDiscussions !== undefined ? { findingDiscussionsJson: json(patch.findingDiscussions) } : {}),
    ...(patch.stats !== undefined ? { stats: json(patch.stats) } : {}),
    ...(patch.progress !== undefined ? { progressJson: json(patch.progress) } : {}),
    ...(patch.baselineViewId !== undefined ? { baselineViewId: patch.baselineViewId } : {}),
    ...(patch.generationTrigger !== undefined ? { generationTrigger: patch.generationTrigger } : {}),
    ...(patch.deferredAt !== undefined ? { deferredAt: date(patch.deferredAt) } : {}),
    ...(patch.readyAt !== undefined ? { readyAt: date(patch.readyAt) } : {}),
    ...(patch.supersededAt !== undefined ? { supersededAt: date(patch.supersededAt) } : {}),
    ...(patch.closedAt !== undefined ? { closedAt: date(patch.closedAt) } : {}),
  };
}

function reviewViewComparisonFromRow(row: PrismaReviewViewComparisonRow): ReviewViewComparisonRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid,
    fromViewId: row.fromViewId,
    toViewId: row.toViewId,
    kind: row.kind as ReviewViewComparisonRecord["kind"],
    status: row.status as ReviewViewComparisonRecord["status"],
    ...(row.statusReason !== null ? { statusReason: row.statusReason } : {}),
    ...(row.taskId !== null ? { taskId: row.taskId } : {}),
    ...(row.triggeredByUserId !== null ? { triggeredByUserId: row.triggeredByUserId } : {}),
    ...(row.tokens !== null ? { tokens: row.tokens } : {}),
    ...(row.contentJson !== null ? { content: row.contentJson as unknown } : {}),
    ...(row.validationJson !== null ? { validation: row.validationJson as unknown as ValidationReport } : {}),
    createdAt: toIso(row.createdAt),
    ...(row.readyAt !== null ? { readyAt: toIso(row.readyAt) } : {}),
    ...(row.closedAt !== null ? { closedAt: toIso(row.closedAt) } : {}),
    updatedAt: toIso(row.updatedAt),
  };
}

/** Absent keys are left alone; `null` clears the column (`DbNull` for JSON). */
function reviewViewComparisonPatchData(patch: ReviewViewComparisonPatch): Prisma.ReviewViewComparisonUpdateManyMutationInput {
  const json = (value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull =>
    value === null ? Prisma.DbNull : toJson(value);
  const date = (value: string | null): Date | null => (value === null ? null : new Date(value));
  return {
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.statusReason !== undefined ? { statusReason: patch.statusReason } : {}),
    ...(patch.taskId !== undefined ? { taskId: patch.taskId } : {}),
    ...(patch.triggeredByUserId !== undefined ? { triggeredByUserId: patch.triggeredByUserId } : {}),
    ...(patch.tokens !== undefined ? { tokens: patch.tokens } : {}),
    ...(patch.content !== undefined ? { contentJson: json(patch.content) } : {}),
    ...(patch.validation !== undefined ? { validationJson: json(patch.validation) } : {}),
    ...(patch.readyAt !== undefined ? { readyAt: date(patch.readyAt) } : {}),
    ...(patch.closedAt !== undefined ? { closedAt: date(patch.closedAt) } : {}),
  };
}

function reviewViewDiffFromRow(row: PrismaReviewViewDiffRow): ReviewViewDiffRecord {
  return {
    viewId: row.viewId,
    key: row.key,
    fromSha: row.fromSha,
    toSha: row.toSha,
    status: row.status as ReviewViewDiffStatus,
    error: row.error,
    diff: (row.diffJson as unknown as DiffSnapshot | null) ?? null,
    map: (row.mapJson as unknown as ReviewViewDiffLineMap | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function viewerStateFromRow(row: PrismaReviewViewViewerStateRow): ReviewViewViewerState {
  return {
    viewedHunkIds: stringArrayFromJson(row.viewedHunkIds),
    decidedUnitIds: stringArrayFromJson(row.decidedUnitIds),
    fold: foldFromJson(row.foldJson),
    seenLines: seenLinesFromJson(row.seenLinesJson),
    ...(row.carryJson && typeof row.carryJson === "object" && !Array.isArray(row.carryJson) ? { carry: row.carryJson as unknown as ReviewViewViewerCarry } : {}),
  };
}

function seenLinesFromJson(value: Prisma.JsonValue): Record<string, number[]> {
  const seen: Record<string, number[]> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, indexes] of Object.entries(value)) {
      if (!Array.isArray(indexes)) continue;
      const kept = indexes.filter((index): index is number => typeof index === "number" && Number.isSafeInteger(index) && index >= 0);
      if (kept.length > 0) seen[key] = kept;
    }
  }
  return seen;
}

function foldFromJson(value: Prisma.JsonValue): ReviewViewFoldOverrides {
  const fold: ReviewViewFoldOverrides = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, state] of Object.entries(value)) {
      if (state === "open" || state === "closed") fold[key] = state;
    }
  }
  return fold;
}

function stringArrayFromJson(value: Prisma.JsonValue): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function proxyTaskTokenFromRow(row: PrismaProxyTaskTokenRow): ProxyTaskTokenRecord {
  return {
    tokenHash: row.tokenHash,
    ...(row.sessionId != null ? { sessionId: row.sessionId, gitlabUserId: row.gitlabUserId! } : {}),
    taskId: row.taskId,
    credentialId: row.credentialId,
    ...(row.containerId !== null ? { containerId: row.containerId } : {}),
    expiresAt: toIso(row.expiresAt),
    ...(row.revokedAt !== null ? { revokedAt: toIso(row.revokedAt) } : {}),
    createdAt: toIso(row.createdAt),
  };
}

function requireMergeRequestForLatestHead(input: CreateTaskInput): NonNullable<CreateTaskInput["mergeRequest"]> {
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

function isActiveTaskRow(task: PrismaTaskRow): boolean {
  return task.status === "PENDING" || task.status === "RUNNING";
}

function isSessionCommandTrigger(trigger: Task["trigger"]): boolean {
  return trigger === "SESSION_OPEN" || trigger === "SESSION_CLOSE";
}

function isClaimableForProcessRow(task: PrismaTaskRow, now: string): boolean {
  if (task.processAfter && task.processAfter.getTime() > new Date(now).getTime()) {
    return false;
  }
  return task.status === "PENDING" || isExpiredRunningProcessRow(task, now);
}

function isExpiredRunningProcessRow(task: PrismaTaskRow, now: string): boolean {
  if (task.status !== "RUNNING") {
    return false;
  }
  if (!task.runClaimUntil) {
    return true;
  }
  const claimUntil = toIso(task.runClaimUntil);
  const claimUntilMs = new Date(claimUntil).getTime();
  const nowMs = new Date(now).getTime();
  return Number.isFinite(claimUntilMs) && Number.isFinite(nowMs) && claimUntilMs <= nowMs;
}

function compareRecoverableRunningRows(left: PrismaTaskRow, right: PrismaTaskRow): number {
  return recoverableProcessClaimSortKey(left).localeCompare(recoverableProcessClaimSortKey(right)) ||
    toIso(left.createdAt).localeCompare(toIso(right.createdAt));
}

function compareOpenSessionRows(left: PrismaAgentSessionRow, right: PrismaAgentSessionRow): number {
  return right.createdAt.getTime() - left.createdAt.getTime() ||
    right.taskId.localeCompare(left.taskId);
}

function recoverableProcessClaimSortKey(task: PrismaTaskRow): string {
  return optionalIso(task.runClaimUntil) ?? "9999-12-31T23:59:59.999Z";
}

function isAutomaticMergeRequestReviewTrigger(trigger: Task["trigger"]): boolean {
  return trigger === "MR_ASSIGNED_REVIEW" || trigger === "MR_UPDATED_REVIEW";
}

function compareLegacyActiveTaskRows(left: PrismaTaskRow, right: PrismaTaskRow): number {
  return legacyActiveTaskRowPriority(left) - legacyActiveTaskRowPriority(right) ||
    left.createdAt.getTime() - right.createdAt.getTime();
}

function legacyActiveTaskRowPriority(task: PrismaTaskRow): number {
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

function lifecycleRowForReservation(
  lifecycle: PrismaMergeRequestLifecycleRow | null,
  input: CreateTaskInput,
): PrismaMergeRequestLifecycleRow | null {
  if (!lifecycle || lifecycle.status === "OPEN") {
    return lifecycle;
  }
  const generationStartedAt = reopenEventTimeForClosedLifecycle(lifecycle.closedAt?.toISOString(), input);
  if (!generationStartedAt) {
    return null;
  }
  return {
    ...lifecycle,
    generation: lifecycle.generation + 1,
    generationStartedAt: new Date(generationStartedAt),
    containerId: "",
    workspacePath: "",
    headSha: null,
    lastReviewedSha: null,
    activeTaskId: null,
    activeHeadSha: null,
    pendingTaskId: null,
    pendingHeadSha: null,
    status: "OPEN",
    closedAt: null,
  };
}

function isStaleOpenLifecycleRowReservation(
  lifecycle: PrismaMergeRequestLifecycleRow | null,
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
  const generationStartedAt = lifecycle.generationStartedAt.getTime();
  return Number.isFinite(eventTime) &&
    Number.isFinite(generationStartedAt) &&
    eventTime < generationStartedAt;
}

function summarizeTask(task: ReturnType<typeof taskFromRow>): Pick<ReturnType<typeof taskFromRow>, "id" | "headSha" | "status"> {
  return {
    id: task.id,
    headSha: task.headSha,
    status: task.status,
  };
}

function lifecycleMatchesTaskRow(lifecycle: PrismaMergeRequestLifecycleRow, task: PrismaTaskRow): boolean {
  return lifecycle.activeTaskId === task.id &&
    (!lifecycle.activeHeadSha || lifecycle.activeHeadSha === task.headSha);
}

function finalTaskPatch(
  task: ReturnType<typeof taskFromRow>,
  input: FinalizeMergeRequestReviewTaskInput,
): UpdateTaskPatch {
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

function pruneUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, entryValue]) => entryValue !== undefined),
  ) as T;
}

// ---- Project profile rows ----

const PROFILE_RULE_INCLUDE = { evidence: { orderBy: { observedAt: "asc" as const } } };

function profileContentData(content: ProfileRuleContent) {
  return {
    title: content.title,
    body: content.body,
    why: content.why ?? null,
    category: content.category,
    strength: content.strength,
    pathGlobs: toJson(content.pathGlobs),
    languages: toJson(content.languages),
    triggers: toJson(content.triggers),
    examplesJson: content.examples.bad || content.examples.good ? toJson(content.examples) : Prisma.DbNull,
    pinned: content.pinned,
  };
}

function profileConfirmData(actor: { userId?: number; username?: string }, at: Date) {
  return { confirmedAt: at, confirmedByUserId: actor.userId ?? null, confirmedByUsername: actor.username ?? null };
}

function profileStatusData(update: ProfileRuleUpdate) {
  return {
    ...(update.status !== undefined ? { status: update.status } : {}),
    ...(update.statusNote !== undefined ? { statusNote: update.statusNote } : {}),
    ...(update.mergedIntoSeq !== undefined ? { mergedIntoSeq: update.mergedIntoSeq } : {}),
    ...(update.promotionDueAt !== undefined ? { promotionDueAt: update.promotionDueAt === null ? null : new Date(update.promotionDueAt) } : {}),
    ...(update.confirmedBy ? profileConfirmData(update.confirmedBy, new Date()) : {}),
  };
}

function enumOr<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? value as T : fallback;
}

function stringArrayColumn(value: Prisma.JsonValue | null): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function profileRuleFromRow(row: PrismaProfileRuleRow): ProfileRule {
  const examples = row.examplesJson && typeof row.examplesJson === "object" && !Array.isArray(row.examplesJson)
    ? row.examplesJson as { bad?: unknown; good?: unknown }
    : {};
  return {
    id: row.id,
    scopeKind: row.scopeKind === "group" ? "group" : "project",
    scopeRef: row.scopeRef,
    seq: row.seq,
    status: enumOr(row.status, PROFILE_RULE_STATUSES, "disabled"),
    title: row.title,
    body: row.body,
    ...(row.why ? { why: row.why } : {}),
    category: enumOr(row.category, PROFILE_RULE_CATEGORIES, "correctness"),
    strength: enumOr(row.strength, PROFILE_RULE_STRENGTHS, "should"),
    pathGlobs: stringArrayColumn(row.pathGlobs),
    languages: stringArrayColumn(row.languages),
    triggers: stringArrayColumn(row.triggers).filter((item): item is ProfileRule["triggers"][number] =>
      (PROFILE_RULE_TRIGGERS as readonly string[]).includes(item)),
    examples: {
      ...(typeof examples.bad === "string" && examples.bad ? { bad: examples.bad } : {}),
      ...(typeof examples.good === "string" && examples.good ? { good: examples.good } : {}),
    },
    pinned: row.pinned,
    origin: enumOr(row.origin, PROFILE_RULE_ORIGINS, "manual"),
    version: row.version,
    ...(row.mergedIntoSeq !== null ? { mergedIntoSeq: row.mergedIntoSeq } : {}),
    ...(row.confidence !== null ? { confidence: row.confidence } : {}),
    injectCount: row.injectCount,
    ...(row.lastInjectedAt ? { lastInjectedAt: toIso(row.lastInjectedAt) } : {}),
    citeCount: row.citeCount,
    ...(row.lastCitedAt ? { lastCitedAt: toIso(row.lastCitedAt) } : {}),
    ...(row.createdByUsername ? { createdByUsername: row.createdByUsername } : {}),
    ...(row.confirmedByUsername ? { confirmedByUsername: row.confirmedByUsername } : {}),
    ...(row.confirmedAt ? { confirmedAt: toIso(row.confirmedAt) } : {}),
    ...(row.statusNote ? { statusNote: row.statusNote } : {}),
    ...(row.promotionDueAt ? { promotionDueAt: toIso(row.promotionDueAt) } : {}),
    ...(row.staleSince ? { staleSince: toIso(row.staleSince) } : {}),
    acceptCount: row.acceptCount,
    rejectCount: row.rejectCount,
    evidence: (row.evidence ?? []).map((item) => ({
      id: item.id,
      kind: enumOr(item.kind, PROFILE_EVIDENCE_KINDS, "manual"),
      ...(item.mergeRequestIid !== null ? { mergeRequestIid: item.mergeRequestIid } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(item.quote ? { quote: item.quote } : {}),
      ...(item.authorUsername ? { authorUsername: item.authorUsername } : {}),
      observedAt: toIso(item.observedAt),
      ...(item.backfill ? { backfill: true as const } : {}),
    })),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function profileSettingsFromRow(row: PrismaProfileSettingRow): ProfileSettings {
  return {
    injectTokenBudget: row.injectTokenBudget,
    injectMaxRules: row.injectMaxRules,
    citeFooter: row.citeFooter,
    promotionPolicy: enumOr(row.promotionPolicy, PROFILE_PROMOTION_POLICIES, "manual"),
    promotionThreshold: row.promotionThreshold,
    promotionDelayDays: row.promotionDelayDays,
    negativeAutoDisable: row.negativeAutoDisable,
    negativeDisableThreshold: row.negativeDisableThreshold,
    negativeDisableRate: row.negativeDisableRate,
    outputFilterEnabled: row.outputFilterEnabled,
    outputFilterThreshold: row.outputFilterThreshold,
    ...(row.embeddingCredentialId ? { embeddingCredentialId: row.embeddingCredentialId } : {}),
    ...(row.embeddingModel ? { embeddingModel: row.embeddingModel } : {}),
    updatedAt: toIso(row.updatedAt),
  };
}

function profileEvidenceData(ruleId: string, item: ProfileRuleEvidenceInput) {
  return {
    ruleId,
    kind: item.kind,
    sourceKey: item.sourceKey,
    mergeRequestIid: item.mergeRequestIid ?? null,
    url: item.url ?? null,
    quote: item.quote ?? null,
    authorUsername: item.authorUsername ?? null,
    observedAt: new Date(item.observedAt),
    harvestTaskId: item.harvestTaskId ?? null,
    backfill: item.backfill === true,
  };
}

const PROFILE_HARVEST_DATE_KEYS = ["cursorAt", "lastRunAt", "nextRunAt", "lastManualAt", "coveredFromAt"] as const;

function profileHarvestStateData(patch: ProfileHarvestStatePatch) {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if ((PROFILE_HARVEST_DATE_KEYS as readonly string[]).includes(key)) {
      data[key] = value === null ? null : new Date(value as string);
    } else if (key === "modelOverride") {
      data[key] = value === null ? Prisma.DbNull : toJson(value);
    } else {
      data[key] = value;
    }
  }
  return data as Omit<Prisma.ProfileHarvestStateUncheckedCreateInput, "projectId">;
}

const PROFILE_BACKFILL_DATE_KEYS = ["rangeFrom", "nextBatchAt", "pausedAt", "completedAt"] as const;

function profileBackfillCreateData(record: ProfileBackfillRecord): Prisma.ProfileBackfillCreateManyInput {
  return {
    projectId: record.projectId,
    status: record.status,
    rangeFrom: new Date(record.rangeFrom),
    rangeTo: new Date(record.rangeTo),
    mergeRequests: toJson(record.mergeRequests),
    total: record.total,
    tokenBudget: record.tokenBudget,
    currentTaskId: record.currentTaskId ?? null,
    nextBatchAt: record.nextBatchAt ? new Date(record.nextBatchAt) : null,
    startedByUserId: record.startedByUserId ?? null,
    startedByUsername: record.startedByUsername ?? null,
    startedAt: new Date(record.startedAt),
    updatedAt: new Date(record.updatedAt),
  };
}

function profileBackfillUpdateData(patch: ProfileBackfillPatch): Prisma.ProfileBackfillUpdateManyMutationInput {
  const { add, ...fields } = patch;
  const data: Record<string, unknown> = { updatedAt: new Date() };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if ((PROFILE_BACKFILL_DATE_KEYS as readonly string[]).includes(key)) data[key] = value === null ? null : new Date(value as string);
    else if (key === "skippedIids") data[key] = value === null ? Prisma.DbNull : toJson(value);
    else if (key === "mergeRequests") data[key] = toJson(value);
    else data[key] = value;
  }
  for (const [key, value] of Object.entries(add ?? {})) {
    if (typeof value === "number" && value !== 0) data[key] = { increment: value };
  }
  return data as Prisma.ProfileBackfillUpdateManyMutationInput;
}

function profileBackfillFromRow(row: PrismaProfileBackfillRow): ProfileBackfillRecord {
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  return {
    projectId: row.projectId,
    status: enumOr(row.status, PROFILE_BACKFILL_STATUSES, "paused"),
    ...(row.pausedReason ? { pausedReason: enumOr(row.pausedReason, PROFILE_BACKFILL_PAUSED_REASONS, "user") } : {}),
    rangeFrom: toIso(row.rangeFrom),
    rangeTo: toIso(row.rangeTo),
    mergeRequests: list(row.mergeRequests) as ProfileBackfillRecord["mergeRequests"],
    total: row.total,
    cursorIndex: row.cursorIndex,
    skippedIids: list(row.skippedIids).filter((iid): iid is number => typeof iid === "number"),
    tokenBudget: row.tokenBudget,
    tokensUsed: row.tokensUsed,
    outcomesWritten: row.outcomesWritten,
    candidatesCreated: row.candidatesCreated,
    evidenceAdded: row.evidenceAdded,
    batches: row.batches,
    ...(row.currentTaskId ? { currentTaskId: row.currentTaskId } : {}),
    ...(row.nextBatchAt ? { nextBatchAt: toIso(row.nextBatchAt) } : {}),
    consecutiveFailures: row.consecutiveFailures,
    ...(row.lastError ? { lastError: row.lastError } : {}),
    ...(row.stuckIid !== null ? { stuckIid: row.stuckIid } : {}),
    ...(row.startedByUserId !== null ? { startedByUserId: row.startedByUserId } : {}),
    ...(row.startedByUsername ? { startedByUsername: row.startedByUsername } : {}),
    ...(row.pausedByUsername ? { pausedByUsername: row.pausedByUsername } : {}),
    ...(row.pausedAt ? { pausedAt: toIso(row.pausedAt) } : {}),
    startedAt: toIso(row.startedAt),
    ...(row.completedAt ? { completedAt: toIso(row.completedAt) } : {}),
    updatedAt: toIso(row.updatedAt),
  };
}

function profileHarvestStateFromRow(row: PrismaProfileHarvestStateRow): ProfileHarvestStateRecord {
  const override = row.modelOverride && typeof row.modelOverride === "object" && !Array.isArray(row.modelOverride)
    ? row.modelOverride as { agent?: unknown; model?: unknown }
    : undefined;
  const pausedReason = row.pausedReason && (PROFILE_HARVEST_PAUSED_REASONS as readonly string[]).includes(row.pausedReason)
    ? row.pausedReason as ProfileHarvestStateRecord["pausedReason"]
    : undefined;
  return {
    projectId: row.projectId,
    enabled: row.enabled,
    ...(row.cursorAt ? { cursorAt: toIso(row.cursorAt) } : {}),
    ...(row.cursorIid !== null ? { cursorIid: row.cursorIid } : {}),
    ...(row.lastTaskId ? { lastTaskId: row.lastTaskId } : {}),
    ...(row.lastRunAt ? { lastRunAt: toIso(row.lastRunAt) } : {}),
    ...(row.nextRunAt ? { nextRunAt: toIso(row.nextRunAt) } : {}),
    ...(row.lastManualAt ? { lastManualAt: toIso(row.lastManualAt) } : {}),
    monthTokens: row.monthTokens,
    ...(row.monthKey ? { monthKey: row.monthKey } : {}),
    monthlyTokenCap: row.monthlyTokenCap,
    runInputTokenCap: row.runInputTokenCap,
    ...(override
      ? {
        modelOverride: {
          ...(typeof override.agent === "string" ? { agent: override.agent } : {}),
          ...(typeof override.model === "string" ? { model: override.model } : {}),
        },
      }
      : {}),
    consecutiveFailures: row.consecutiveFailures,
    // A reason this build does not know still pauses: read it as the failures pause.
    ...(pausedReason ? { pausedReason } : row.pausedReason ? { pausedReason: "consecutive_failures" as const } : {}),
    ...(row.lastError ? { lastError: row.lastError } : {}),
    ...(row.updatedByUserId !== null ? { updatedByUserId: row.updatedByUserId } : {}),
    ...(row.coveredFromAt ? { coveredFromAt: toIso(row.coveredFromAt) } : {}),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function findingOutcomeData(record: FindingOutcomeInput): Prisma.FindingOutcomeCreateManyInput {
  return {
    projectId: record.projectId,
    mergeRequestIid: record.mergeRequestIid,
    reviewTaskId: record.reviewTaskId,
    findingIndex: record.findingIndex,
    discussionId: record.discussionId ?? null,
    category: record.category ?? null,
    severity: record.severity ?? null,
    path: record.path ?? null,
    line: record.line ?? null,
    excerpt: record.excerpt ?? null,
    ruleSeqs: record.ruleSeqs ? toJson(record.ruleSeqs) : Prisma.DbNull,
    outcome: record.outcome,
    signal: record.signal,
    decidedAt: new Date(record.decidedAt),
    harvestTaskId: record.harvestTaskId ?? null,
  };
}

function findingOutcomeFromRow(row: PrismaFindingOutcomeRow): FindingOutcomeRecord {
  const ruleSeqs = Array.isArray(row.ruleSeqs)
    ? row.ruleSeqs.filter((item): item is number => typeof item === "number" && Number.isInteger(item))
    : undefined;
  return {
    id: row.id,
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid,
    reviewTaskId: row.reviewTaskId,
    findingIndex: row.findingIndex,
    ...(row.discussionId ? { discussionId: row.discussionId } : {}),
    ...(row.category ? { category: row.category } : {}),
    ...(row.severity ? { severity: row.severity } : {}),
    ...(row.path ? { path: row.path } : {}),
    ...(row.line !== null ? { line: row.line } : {}),
    ...(row.excerpt ? { excerpt: row.excerpt } : {}),
    ...(ruleSeqs ? { ruleSeqs } : {}),
    outcome: enumOr(row.outcome, FINDING_OUTCOMES, "ignored"),
    signal: enumOr(row.signal, FINDING_OUTCOME_SIGNALS, "open_at_merge"),
    decidedAt: toIso(row.decidedAt),
    ...(row.harvestTaskId ? { harvestTaskId: row.harvestTaskId } : {}),
    createdAt: toIso(row.createdAt),
  };
}

// ---- Project profile phase 3 row mapping (§3.3) ----

const MANIFEST_STATUSES: readonly ManifestScanStatus[] = ["ok", "no_access", "empty", "error"];
const SYMBOL_STATUSES: readonly SymbolScanStatus[] = ["ok", "queued", "failed", "unsupported"];
const VISIBILITIES: readonly ProjectVisibility[] = ["public", "internal", "private"];
const REPOSITORY_ACCESS: readonly RepositoryAccessLevel[] = ["enabled", "private", "disabled"];

function oneOf<T extends string>(value: string | null | undefined, allowed: readonly T[], fallback: T): T {
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/**
 * A manifest write of an existing row leaves the symbol-scan state alone: a symbol scan that finished
 * while the manifest scan ran keeps its result. Only a new row starts with the input's.
 */
function withoutSymbolState<T extends Record<string, unknown>>(data: T): T {
  const { symbolStatus: _status, symbolSha: _sha, symbolScannedAt: _at, ...rest } = data;
  return rest as T;
}

function dependencyScanProjectData(input: DependencyScanProjectPatch & { projectId?: number }) {
  const { projectId: _projectId, rawDeps, manifestScannedAt, symbolScannedAt, ...rest } = input;
  return {
    ...rest,
    ...(rawDeps !== undefined ? { rawDepsJson: rawDeps === null ? Prisma.DbNull : (rawDeps as unknown as Prisma.InputJsonValue) } : {}),
    ...(manifestScannedAt !== undefined ? { manifestScannedAt: manifestScannedAt ? new Date(manifestScannedAt) : null } : {}),
    ...(symbolScannedAt !== undefined ? { symbolScannedAt: symbolScannedAt ? new Date(symbolScannedAt) : null } : {}),
  };
}

function dependencyScanProjectFromRow(row: PrismaDependencyScanProjectRow): DependencyScanProjectRecord {
  return {
    projectId: row.projectId,
    pathWithNamespace: row.pathWithNamespace,
    scopeGroup: row.scopeGroup,
    visibility: oneOf(row.visibility, VISIBILITIES, "private"),
    repositoryAccess: oneOf(row.repositoryAccess, REPOSITORY_ACCESS, "enabled"),
    forkedFromId: row.forkedFromId,
    defaultBranch: row.defaultBranch,
    manifestStatus: oneOf(row.manifestStatus, MANIFEST_STATUSES, "error"),
    manifestSha: row.manifestSha,
    manifestScannedAt: row.manifestScannedAt?.toISOString() ?? null,
    rawDeps: Array.isArray(row.rawDepsJson) ? (row.rawDepsJson as unknown as RawManifestDependency[]) : null,
    resolvedCatalogVersion: row.resolvedCatalogVersion,
    symbolStatus: row.symbolStatus ? oneOf(row.symbolStatus, SYMBOL_STATUSES, "failed") : null,
    symbolSha: row.symbolSha,
    symbolScannedAt: row.symbolScannedAt?.toISOString() ?? null,
    lastError: row.lastError,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function projectPackageData(row: ProjectPackageRecord): Prisma.ProjectPackageCreateManyInput {
  return { ...row, scannedAt: new Date(row.scannedAt) };
}

function projectPackageFromRow(row: PrismaProjectPackageRow): ProjectPackageRecord {
  return {
    ...row,
    ecosystem: row.ecosystem === "go" ? "go" : "npm",
    role: row.role === "mirror" ? "mirror" : "source",
    scannedAt: row.scannedAt.toISOString(),
  };
}

function projectDependencyData(row: ProjectDependencyRecord): Prisma.ProjectDependencyCreateManyInput {
  return { ...row, scannedAt: new Date(row.scannedAt) };
}

function projectDependencyFromRow(row: PrismaProjectDependencyRow): ProjectDependencyRecord {
  return {
    ...row,
    ecosystem: row.ecosystem === "go" ? "go" : "npm",
    depKind: row.depKind as ProjectDependencyRecord["depKind"],
    scannedAt: row.scannedAt.toISOString(),
  };
}

function apiSchemaRootData(row: ApiSchemaRootRecord): Prisma.ApiSchemaRootCreateManyInput {
  return { ...row, scannedAt: new Date(row.scannedAt) };
}

function apiSchemaRootFromRow(row: PrismaApiSchemaRootRow): ApiSchemaRootRecord {
  return { ...row, kind: "proto", scannedAt: row.scannedAt.toISOString() };
}

function exportChangeSetFromRow(row: PrismaExportChangeSetRow): ExportChangeSetRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    mergeRequestIid: row.mergeRequestIid,
    baseSha: row.baseSha,
    headSha: row.headSha,
    status: row.status === "partial" || row.status === "failed" ? row.status : "ready",
    items: Array.isArray(row.itemsJson) ? (row.itemsJson as unknown as ExportChangeSetRecord["items"]) : [],
    impact: row.impactJson && typeof row.impactJson === "object" && !Array.isArray(row.impactJson) ? (row.impactJson as unknown as ExportChangeSetRecord["impact"]) : {},
    computedAt: row.computedAt.toISOString(),
  };
}

function changeNoticeFromRow(row: PrismaChangeNoticeRow): ChangeNoticeRecord {
  const impact = row.impactJson && typeof row.impactJson === "object" && !Array.isArray(row.impactJson)
    ? (row.impactJson as unknown as ChangeNoticeRecord["impact"])
    : { projects: 0, references: 0 };
  return {
    id: row.id,
    providerProjectId: row.providerProjectId,
    mergeRequestIid: row.mergeRequestIid,
    packageName: row.packageName,
    goModule: row.goModule,
    exportChangeSetId: row.exportChangeSetId,
    taskId: row.taskId,
    version: row.version,
    status: row.status === "published" || row.status === "withdrawn" ? row.status : "draft",
    summary: row.summary,
    items: Array.isArray(row.itemsJson) ? (row.itemsJson as unknown as ChangeNoticeRecord["items"]) : [],
    impact,
    editedByUserId: row.editedByUserId,
    confirmedByUserId: row.confirmedByUserId,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    withdrawnAt: row.withdrawnAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
