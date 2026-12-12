import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ProfileInjectionRecord } from "@ci-agent/shared";
import path from "node:path";
import { hostAgentInputWriter } from "./agent-input-writer.ts";
import { GitLabClient, GitLabRequestError, type CreateDraftMergeRequestRequest, type GitLabCreatedMergeRequest } from "@ci-agent/gitlab";
import type { AgentRunner, BatchExecutionOptions, ExecutePromptOptions } from "@ci-agent/runner";
import { TaskExecutionUnconfirmedError } from "@ci-agent/runner/src/agent-runner.ts";
import { codexForkFrameForOutput, composeRedactors, finalAssistantMessage, tokenUsagePhaseLog, createPatternRedactor, createSecretRedactor, createTaskRedactor, GITLAB_REVIEW_NOTE_RERUN_REASON, parseAgentTranscript, preferenceSourceLabel, redactDeep, type AgentLog, type AgentName, type GitLabContextSnapshot, type IssueContextSnapshot, type MergeRequestContextSnapshot, type SecretRedactor, type Task } from "@ci-agent/shared";
import { cleanupTerminalBrowserResources } from "./browser-cleanup.ts";
import { usesDockerPlaywright } from "./docker-playwright-preview.ts";
import { ISSUE_PLANNED_IMPLEMENTATION_LABELS, gitlabUserAuthConfigured, reviewIncrementalConfig, workspaceBusyConfig, type AppConfig } from "./config.ts";
import type { PreparedTaskFiles } from "./ports/task-execution-files.ts";
import type { PromptContribution, ReviewContextPort } from "./ports/review-context.ts";
import type { ModulePorts } from "./ports/capability-module.ts";
import { cleanupRecoveredAxTask, deferAxWorkerCapacityWait, hasSealedAxWorkerExecution, isAxWorkerClaimLive, operateAxWorkerWorkspace, renewAxWorkerClaim, type WorkerAxRuntime } from "./runtime/ax/worker-runtime.ts";
import { createDockerTaskRuntime, dockerApprovedIssuePlanPath, isolatedCodexIssueBinding, isolatedCodexOAuthIssue } from "./runtime/docker/task-runtime.ts";
import type { RetainedReviewExecutionRecovery } from "./ports/task-execution-recovery.ts";
import type { DispatchDockerPrivateQuestion, PrivateReviewQuestionTask } from "./ports/review-view-question.ts";
import type { ReviewLifecycleHooks } from "./ports/review-lifecycle.ts";
import {
  reviewHooksAfterWriteback as dispatchAfterWriteback,
  reviewHooksBeforeWriteback as dispatchBeforeWriteback,
  startReviewHooks,
  type ReviewHooksBeforeWriteback,
} from "./review-lifecycle-dispatch.ts";
import type { TaskHandlerRegistry } from "./task-handlers.ts";
import { applyTaskPrecheck, runLaneTask, type LaneTaskRunnerDeps } from "./lane-task-runner.ts";
import type { AgentInputWriter, AgentMainRoundInput, AgentRoundOutcome, AgentRoundRunner, AgentTaskContext, AgentTaskHandler } from "./ports/task-handler.ts";
import type { PreparedProjectPlatformInputs, ProjectReferenceInput } from "./ports/project-platform-input.ts";
import { codexRolloutModel, findCodexExecSession, promoteLatestCodexExecSession, updateCodexExecSessionBinding } from "./agents/codex/session-history.ts";
import { decideRunnerRoute, hasAxRecord, hasControlledAxRolloutRoute, isPublicMergeRequestAsk, isPinnedSubstrateReview, payloadWithRunnerRoute, payloadWithSubstrateReview, savedRunnerRoute, type RunnerRoute } from "./runner-route.ts";
import type { SubstrateReviewDispatcher } from "./runtime/substrate/review-dispatch.ts";
import { nativeViewInputFiles, nativeViewInputsPath, nativeViewRoundRunner } from "./runtime/substrate/view-round-runner.ts";
import { reviewViewTaskPayloadOf } from "./ports/review-view-payload.ts";
import { captureNativeViewExplanation } from "./runtime/substrate/view-explanation-input.ts";
import { backendSupport } from "./trigger-backend-support.ts";
import { mergeRunnerContextReusePayload, NATIVE_RESUME_FALLBACK_PREFIX, runnerContextReuseFromPayload, type NativeResumeStatus, type PlanRevisionContext, type ResolvedPlanRevisionContext, type ResolvedRunnerContextReuse, type RunnerContextReuse } from "./context-reuse.ts";
import type { GitLabContextProviderLike } from "./gitlab-context.ts";
import { buildLocalPlannotatorProxyUrl, type LocalPlannotatorProxy } from "./local-plannotator.ts";
import { buildPublicPlanSourceUrl, generateArtifactAccessToken, getPlanArtifactPublishDecision, hashArtifactAccessToken, planHash, planReviewUrl, runPlannotatorAnnotate, validatePublicPlanUrl, writePlanArtifactSource } from "./plan-artifacts.ts";
import { buildPromptWithComposition, promptOptionsFromResolved, type PromptBlockText, type PromptOptions } from "./prompts.ts";
import { classifyGitLabReportError, nextReportDelayMs, taskConsoleUrl, type GitLabReporter, type ReviewReportOutcome } from "./reporter.ts";
import { reviewResultOfLogs } from "./review-result.ts";
import { buildPrivateReviewQuestionPrompt, buildReviewQuestionPrompt } from "./review-question-prompt.ts";
import { decideIncrementalReview, incrementalReviewMarkerOf, incrementalReviewStatement, previousCompletedReview, REVIEW_INCREMENTAL_PAYLOAD_KEY } from "./review-incremental.ts";
import {
  applyReviewAutoResolve,
  decideReviewAutoResolve,
  resolvedDiscussionsOfLogs,
  REVIEW_AUTO_RESOLVE_PAYLOAD_KEY,
  reviewAutoResolveCandidates,
  reviewAutoResolveMarker,
  reviewAutoResolveMarkerOf,
  reviewAutoResolveStatement,
  type ReviewAutoResolveClient,
} from "./review-auto-resolve.ts";
import { prepareReviewViewSnapshot, type ReviewViewSnapshot } from "./workspace-snapshot.ts";
import { REVIEW_TASK_VIEW_ID_KEY, triggerTraits } from "./trigger-traits.ts";
import { buildRetainedContainerLabels } from "./retained-container.ts";
import {
  browserTaskArtifactDir,
  runnerEnvForMergeRequest,
  managedMountDestinations,
  runnerEnvForTask,
  runnerExecutables,
  runnerImageForAgent,
  runnerVolumeMountsForMergeRequestLifecycle,
  runnerVolumeMountsForTask,
} from "./runner-options.ts";
import type { CodexGatewayHistory } from "./runtime/docker/codex-gateway-history.ts";
import { CODEX_GATEWAY_HISTORY_LABEL, codexGatewayHistoryMount, codexHistoryDirForRun, resolveCodexHistoryDir } from "./runtime/docker/codex-history-dir.ts";
import { credentialAttributionLogLine, type CredentialAttribution, type CredentialAttributionResolver } from "./credential-attribution.ts";
import {
  axRolloutCredentialWarning,
  blockedOutcomeFrom,
  credentialAuditToStoreInput,
  credentialLookupErrorNoRetryMessage,
  credentialLookupErrorOutcome,
  credentialScopeRetryCountOf,
  credentialUsedAuditRecord,
  hasMethod,
  type CredentialAttributionWithMethod,
  type CredentialScopeGateOutcome,
  type CredentialScopeGateRunner,
} from "./credential-gate.ts";
import { CREDENTIAL_SCOPE_RETRY_COUNT_KEY, payloadWithoutCredentialScopeRetryCount } from "./credential-scope.ts";
import {
  assertInjectionUnderEnforce,
  MissingCredentialInjectionError,
  resolveCredentialInjection,
  type CredentialInjection,
} from "./credential-injection.ts";
import {
  credentialTokenSourceDirs,
  newSecretsSince,
  patternRedactionEnabled,
  readCredentialSecrets,
  type CredentialRedactionSource,
} from "./credential-redaction.ts";
import { providerPreResolvedFromTask } from "./task-launch-request.ts";
import { deliveredMethodOf, type CredentialDelivery, type CredentialDeliveryRegistry } from "./credential-delivery.ts";
import { GIT_CREDENTIAL_GRANT_ENV } from "./git-credential-grant.ts";
import {
  PROXY_TOKEN_ENV_NAME_ENV,
  PROXY_TOKEN_FILE_ENV,
} from "./proxy-token-file.ts";
import type { ResolvedRunPreference } from "./preference-resolver.ts";
import { type CopilotBearerCheck, CopilotRouteUnavailableError, launchPreferenceFromTask, legacyCopilotProxyToken, mergeProviderResolvedPayload, preferenceRecordFromLaunch, providerCommandConfig, providerConfigInput, providerLaunchForAgent, providerLaunchForResolved, providerRequestFromTask, providerResolvedFromTask, runnerCallbackBaseUrl, UnroutableCredentialError, type ProviderInjection, type ProviderLaunchResult, withClaudeApiKeyGateway, withCodexApiKeyGateway, withCodexOAuthGateway } from "./provider-config.ts";
import { CopilotAuthManager, CopilotUnreachableError, ProviderAuthError } from "./provider-auth.ts";
import { extractRunnerFailureHint } from "./runner-failure-hint.ts";
import { mkdir, readFile } from "node:fs/promises";
import { claimQueuedStatusNoteCreation, drainAxStatusNoteWork, ensurePublicQuestionStatusNote, isTerminalStatusNoteRetry, resetQueuedStatusNoteClaim, scheduleClaimedQueuedStatusNote, scheduleRunningStatusNoteUpdate as scheduleRunningStatusNoteUpdateWork, scheduleTerminalStatusNoteUpdate as scheduleTerminalStatusNoteUpdateWork, terminalStatusNoteFallbackReason, terminalStatusNotePendingMessage, terminalStatusNoteStatus, type TerminalStatusNoteStatus, updateTerminalStatusNote, updateWaitingStatusNote } from "./status-note.ts";
import type { AgentCredentialRecord, CredentialMethod, TaskStore, UpdateTaskPatch } from "./store.ts";
import { isAxTerminalCleanupStatus, PREEMPTED_BY_NEWER_HEAD_MESSAGE, type MergeRequestLifecycle } from "./store.ts";
import { AxDeterministicRefusalError, AxWorkerCapacityWaitError, axDeterministicRefusalMessage, axRefusal } from "./runtime/ax/task/refusal.ts";
import { AxRoundOutput } from "./runtime/ax/execution/round-output.ts";
import { isTaskExecutionOccupancyWait } from "./runtime/task-execution-pending.ts";
import { resolveControlledCodexBinding } from "./agents/codex/controlled-launch-options.ts";
import { headMovedDispatcher } from "./module-request-hooks.ts";
import type { ModuleLifecycleHooks } from "./ports/module-hooks.ts";
import { headChangeCategory, interruptOldHeadTasks, revokeSupersededTaskProxyTokens } from "./head-change.ts";
import { loadCustomProvider } from "./custom-provider.ts";
import { parseEncryptionKey } from "./token-cipher.ts";
import type { TaskQueueAdapter } from "./task-queue.ts";
import { extractLatestIssuePlanWorkspaceChanges, formatIssuePlanWorkspaceChangesLog, hasWorkspaceChanges } from "./workspace-changes.ts";
import { workspaceContainerPathForTask } from "./workspace-container-path.ts";
import type { WorkspaceProvider } from "./workspace.ts";
import { withWorkspaceGitLog } from "./workspace-git-retry.ts";
import { publishSubstrateRebaseCandidate, readPublishedSubstrateRebase } from "./runtime/substrate/rebase-publication.ts";
import { frozenRebaseRefs } from "./rebase-task-payload.ts";
import { AX_REBASE_PUBLICATION_KEY, frozenAxRebase, readAxRebasePublication, type RebaseProjects } from "./runtime/ax/workspace/ax-rebase-publication.ts";
import { actorIdentityFromTaskPayload, resolveActorWriteAuth, resolveTaskGitIdentity, type ActorWriteAuth, type ActorWriteAuthResolver, type ActorWriteAuthUser } from "./actor-identity.ts";
import { workspaceAcquiredLog, WorkspaceWaits, type WorkspaceWaitStage } from "./workspace-busy.ts";
import { leaseHolder, mergeRequestLeaseKey, tryAcquireMergeRequestLease, tryAcquireWorkspaceLease, type LeaseHolder } from "./workspace-lease.ts";
import { loadSubstrateApprovedImplementation, readApprovedSubstrateIssueTarget } from "./runtime/substrate/approved-implementation.ts";
import { publishSubstrateApprovedIssueDraft } from "./runtime/substrate/approved-issue-publication.ts";
import { isNativeDirectMr } from "./runtime/substrate/direct-implementation.ts";
import { publishSubstrateApprovedMrCandidate, readPublishedSubstrateApprovedMr } from "./runtime/substrate/approved-mr-publication.ts";
import { SubstratePublicationPending } from "./runtime/substrate/publication-pending.ts";
import { readPinnedIssuePlanMarkdown, requireApprovedIssuePlanArtifact, resolveAxIssuePlanText } from "./worker-support/issue-plan-text-source.ts";
import { IssuePolicyError, STALE_ISSUE_CONTEXT_MESSAGE, UNKNOWN_ISSUE_CONTEXT_FRESHNESS_MESSAGE, approvedIssueBranchName, approvedIssueCommitSubject, approvedPlanPayload, formatPlanArtifactSubagentDetails, hasIssueContextFreshnessWarning, hasStaleIssueContextWarning, isApprovedIssueImplementationTask, isApprovedMergeRequestPlanImplementationTask, isIssueContextTask, isIssueImplementationTask, isIssuePlanTask, isMergeRequestPlanTask, issueImplementationCommitBody, issueImplementationDraftDescription, taskWritesToRepo } from "./worker-support/issue-plan.ts";
import { ReportWritebackTimeoutError, StatusNoteCreationInProgressError, allowsReviewedHeadRerun, buildPlanArchiveUrl, codexSessionBindingForCurrentTask, generationForLegacyMergeRequestTask, invalidReportRetryPatch, isAutomaticMergeRequestReviewTask, isRecoverableReportStatus, isRunnerInfrastructureExitCode, isStandaloneMergeRequestFixTask, mergeRequestContainerName, mergeRequestContextPriorityNoteIds, mergeRequestContextSelector, messageFromError, nativeResumeBindingForTask, nativeResumeBindingInvalidReason, processDelayMs, processTaskRunOwner, redactPlanArtifactSecret, releaseProcessClaimPatch, runnerContextTargetForTask, summarizePlanAnnotationError, summarizeWorkerTask } from "./worker-support/misc.ts";
import { createTaskRunState, type TaskRunState } from "./worker-support/task-run-state.ts";
import type { ResolvedTaskSkills, SkillResolver } from "./skills/resolver.ts";
import { secretIntegrationValues } from "./integration-params.ts";
import { isDueReportSend, isReportFailureStatus, isReportSuccessStatus, isReportableStatus } from "./worker-support/report-status.ts";
import { actorOAuthExpiredComment, actorOAuthPromptComment, actorOAuthTimeoutComment, actorOAuthUnavailableComment } from "./worker-support/actor-oauth.ts";
import { GitLabUserAuthUnavailableError, hasReadScope } from "./http/gitlab-user-auth.ts";
import { REPORTER_ACCESS } from "./http/route-access.ts";
import { readDockerLiveQuestionExecution, readDockerLiveQuestionPin } from "./runtime/docker/live-question-task.ts";
import type { createDockerLiveQuestionWorker } from "./runtime/docker/live-question-worker.ts";
import { AX_LIVE_QUESTION_DISPATCH_KEY, AX_PUBLIC_MR_QUESTION_EVIDENCE_KEY, axPublicMrQuestionEvidenceHash, axPublicMrQuestionFromTask, matchesAxPublicMrQuestionCommand, readAxLiveQuestionRequest } from "./review-question/public-task.ts";
import type { InteractiveSessionRuntime } from "./ports/interactive-session-runtime.ts";
import { checkpointAxLiveQuestion } from "./runtime/ax/session/live-question.ts";
import type { AxPublishedReviewEvidence } from "./runtime/ax/review/ax-mr-ask-published-review.ts";
// Type-only: the controlled modules are imported dynamically on the AX path, so
// a Docker Worker never loads them.
import type { TaskControlAxMrWriteScope, TaskControlState } from "./task-control.ts";
import type { ControlledMrLocalProof } from "./runtime/ax/workspace/ax-workspace-types.ts";

type WorkerWorkspaceProvider =
  Pick<WorkspaceProvider, "prepareMergeRequest" | "prepareIssue" | "isWorkspaceDirty" | "discardIssueWorkspace"> &
  Partial<Pick<
    WorkspaceProvider,
    "commitAndPushIssueBranch" | "configureLocalGitIdentity" | "getWorkspaceChanges" | "fetchMergeRequestCommits"
    | "prepareVerifiedRebaseReferences" | "publishVerifiedRebase"
    | "prepareVerifiedImplementationReference" | "createVerifiedImplementationCommit" | "publishVerifiedImplementationCommit"
    | "publishVerifiedIssueImplementationCommit"
    | "prepareVerifiedViewEvidence"
  >>;

function canUseRetainedDockerReviewTranscript(task: Task): boolean {
  return task.status === "COMPLETED" && task.trigger === "SLASH_REVIEW" && task.agent === "codex" &&
    Boolean(task.mergeRequest) && !task.privateReviewQuestion && !task.runnerExecution && savedRunnerRoute(task) !== "ax";
}

/** H4: the key of one run in Worker.agentSettledRuns. */
function agentRunKey(taskId: string, runOwner: string): string {
  return `${taskId}\u0000${runOwner}`;
}

type DraftMergeRequestClient = {
  createDraftMergeRequest(request: CreateDraftMergeRequestRequest): Promise<GitLabCreatedMergeRequest>;
  createMergeRequestNote?(request: { projectId: number | string; mergeRequestIid: number; body: string }): Promise<unknown>;
  createIssueNote?(request: { projectId: number | string; issueIid: number; body: string }): Promise<unknown>;
  /** The bot token's own user for Issue reviewer attribution and published MR ask notes. */
  getCurrentUser?(signal?: AbortSignal): Promise<{ id?: number; username?: string }>;
  // 1.2 M8d-4: only the reads the worker itself makes (the lifecycle head after a push, the incremental re-review's base,
  // the profile's diffs); the review view's other reads go through its handler's deps since M8d-3.
} & Partial<Pick<GitLabClient, "getMergeRequest" | "getMergeRequestDiscussion" | "getMergeRequestNote" | "listMergeRequestDiffs" | "listMergeRequestDiffVersions" | "getMergeRequestDiffVersion">>;


/** A custom gateway task's per-task token could not be issued (phase2 2.8 N7b); the cause is in the task log. */
const CUSTOM_GATEWAY_TOKEN_FAILED = "自定义网关的代理令牌签发失败，本次任务未启动，请稍后重试";
const CODEX_OAUTH_BINDING_CHANGED = "这次任务原先选定的 Codex OAuth 绑定不可用，请恢复原凭证关联后再发起任务。";
const REPORT_RETRY_CLAIM_TIMEOUT_MS = 60_000;

export const REPORT_WRITEBACK_TIMEOUT_MS = 45_000;
export const FUNNEL_PERSIST_TIMEOUT_MS = 5_000;
/** AX only: delay before a task detached by shutdown is offered to a Worker again. */
const AX_DETACHED_RETRY_MS = 1_000;
/** AX only: delay before a retained AX execution is observed again. */
const AX_RECOVERY_RETRY_MS = 30_000;
/**
 * D-72 MR-3: consecutive recovery retentions without execution progress (the checkpoint revision unchanged) after which an
 * AX task fails instead (about 10 minutes at AX_RECOVERY_RETRY_MS). A code constant, not a deployment setting (user
 * decision Q1). The count lives in the task payload under AX_RECOVERY_RETENTION_KEY (a rerun does not inherit it).
 */
const AX_RECOVERY_RETENTION_LIMIT = 20;
const AX_RECOVERY_RETENTION_KEY = "axRecoveryRetention";
/**
 * D-72 MR-1: how long the AX background sweep leaves a cancelled or superseded task to the run it stopped. That run's
 * cancellation watcher, abort and finalizeRun take seconds; it then holds the cleanup lease itself.
 */
const AX_TERMINAL_CLEANUP_SWEEP_GRACE_MS = 120_000;
/** AX only: Worker drain budget; equals index.ts's per-step shutdown budget. */
const AX_WORKER_DRAIN_TIMEOUT_MS = 15_000;
const PROCESS_TASK_CLAIM_TIMEOUT_MS = 30 * 60_000;
/** How long a write task waits for its actor to complete OAuth before auto-cancelling. */
const ACTOR_OAUTH_WAIT_MS = 15 * 60_000;
const ACTOR_OAUTH_RETRY_MS = 30_000;
/** Delay before a claimed task whose startup write hit a serialization conflict (P2034) is retried. */
const STARTUP_CONFLICT_RETRY_MS = 1_000;
/** Startup conflict retries per task; the next conflict fails the task as before. */
const STARTUP_CONFLICT_MAX_RETRIES = 3;
/** How often a write run re-reads its actor's stored token for redaction (see watchRotatedActorToken). */
const ACTOR_TOKEN_REDACTION_POLL_MS = 10_000;

class ActorOAuthExpiredError extends Error {}

const PROCESS_TASK_HEARTBEAT_INTERVAL_MS = PROCESS_TASK_CLAIM_TIMEOUT_MS / 2;

const RUNNER_CANCELLATION_WATCH_INTERVAL_MS = 1_000;
/** How much of an unconfirmed AX terminal cleanup's error the task log and server warning keep. */
const AX_TERMINAL_CLEANUP_ERROR_CHARS = 500;


const ISSUE_CONTEXT_MAX_ITEMS = 20;

const ISSUE_CONTEXT_MAX_BYTES = 24_000;

const MR_CONTEXT_MAX_ITEMS = 40;

const MR_CONTEXT_MAX_BYTES = 48_000;

interface ReportWritebackReadinessOptions {
  recoverStaleStatusNoteClaim?: boolean;
}

type GatewayHistoryUse = { credentialId: string; pin: NonNullable<Awaited<ReturnType<CodexGatewayHistory["prepare"]>>> };

interface RunnerContextPreparation {
  task: Task;
  contextReuse?: ResolvedRunnerContextReuse;
  codexResumeSessionId?: string;
  codexResumeSessionFilePath?: string;
  gatewayHistory?: GatewayHistoryUse;
  /** Phase 2 2.3-6b-3: on AX, the resumed session's history file, a private file of the first round's execution. */
  axResumeFiles?: import("@ci-agent/runner/src/ax/execution.ts").AxPrivateFile[];
}

/**
 * Phase 2 2.3-6b-3: why an AX review view did not resume its review's session, for the log and the task's nativeResume
 * (docs/design/review-view-ax-continuation.md §4, Q1 = C: as Docker, with the AX-only reasons told apart).
 */
function axNativeResumeFallbackReason(reason: string): string {
  // AX only: the source's history was not exported or is unusable. The rest (another agent, generation, head or
  // credential, a source reclaimed, missing or not on AX) would not resume on Docker either.
  return /^(source_history_|source_has_no_main_conversation$)/.test(reason)
    ? `AX history unavailable: ${reason}` : `Previous context not resumed on AX: ${reason}`;
}

interface NativeResumePreparation {
  status: NativeResumeStatus;
  sessionId?: string;
  sessionFilePath?: string;
  gatewayHistory?: GatewayHistoryUse;
}

export interface WorkerActorWriteAuth extends ActorWriteAuthResolver {
  hasWriteScope(user: Pick<ActorWriteAuthUser, "scopes">): boolean;
  /**
   * Env that lets the container's git askpass fetch the actor's current token
   * at push time (see `git-credential-grant.ts`). Absent, or undefined, keeps
   * the launch-time token as the only credential.
   */
  gitCredentialEnv?(
    grant: { taskId: string; gitlabUserId: number; runOwner: string },
    /** The task being launched: its route decides the base URL (provider-config.ts runnerCallbackBaseUrl, 2.9). */
    task: Pick<Task, "payload" | "runnerExecution">,
  ): Record<string, string> | undefined;
  /** Tokens served to this process's runs, delivered before the response leaves (ActorTokenFeed). */
  subscribeActorTokens?(gitlabUserId: number, onToken: (token: string) => void): () => void;
  /** Current stored token without refreshing; used to redact tokens rotated mid-run. */
  storedAccessToken?(gitlabUserId: number): Promise<string | undefined>;
}

export type { WorkerAxRuntime } from "./runtime/ax/worker-runtime.ts";

type PrivateQuestionRuntime = PrivateReviewQuestionTask & {
  dispatchDocker?: DispatchDockerPrivateQuestion;
  axResponses?: import("./runtime/ax/execution/ax-task-agent.ts").AxPrivateQuestionResponses;
  readEvidence(task: Task, runOwner: string, signal: AbortSignal): Promise<string | undefined>;
};

export interface WorkerPreparationDependencies {
  dockerLiveQuestion?: ReturnType<typeof createDockerLiveQuestionWorker>;
  liveQuestionChannel?: InteractiveSessionRuntime["liveQuestionChannel"];
  ownDockerMrWorkspace?: ReturnType<typeof import("./runtime/docker/mr-workspace-fence.ts").createDockerMrWorkspaceFence>;
  ownDockerDisposableCredential?: ReturnType<typeof import("./runtime/docker/credential-reservation.ts").createDockerDisposableCredentialOwner>;
  privateQuestions?: PrivateQuestionRuntime;
  retainedDockerReceipts?: RetainedReviewExecutionRecovery;
  /** Explicit deployment or fixture admission for the disposable Docker Issue pilot. */
  dockerPlaywrightBrowser?: (task: Task) => BatchExecutionOptions["playwrightBrowser"];
  workspaceProvider?: WorkerWorkspaceProvider;
  /**
   * Present only with RUNNER_BACKEND=ax: the main backend is AX, and every agent task runs there. Without it (and without
   * `axRollout`) the worker runs the Docker path unchanged.
   */
  ax?: WorkerAxRuntime;
  /**
   * consolidation-plan-2026-11 2.9 R4a: the AX runtime of the rollout (RUNNER_AX_PROJECTS with docker as the main backend).
   * Only the tasks routed to AX at their claim (R2b) run on it; every other task stays on Docker. Never set together with `ax`.
   */
  axRollout?: WorkerAxRuntime;
  substrateReview?: Pick<SubstrateReviewDispatcher, "supports" | "dispatch"> & Partial<Pick<SubstrateReviewDispatcher,
    "supportsViewGeneration" | "dispatchViewRound" | "skillStore" | "usesPlaywright" | "modelProvider" | "modelProviderFor" | "resolveIssueHead" | "buildCodeIndexes"
    | "requiresInitialReview" | "requiresRebase" | "requiresUpdatedReview" | "requiresProjectChangeNotice" | "requiresPlan"
    | "requiresApprovedMrImplementation" | "requiresApprovedIssueImplementation" | "assertPlanPrerequisites">>;
  /** Resolves bound skill packages; absent means the deployment has no skill registry. */
  skillResolver?: Pick<SkillResolver, "resolve">;
  enqueueTask?: (taskId: string, options?: { delayMs?: number }) => Promise<void>;
  /**
   * The capability modules' review result input hooks and the platform ports handed to them (ports/review-lifecycle.ts,
   * 1.2 M8a). index.ts passes the review view's hooks from the composition root and the process's one set of ports;
   * absent means no module runs anything around a review's start or writeback (tests/helpers/enforce-worker.ts fills
   * in the composition root's hooks for the tests; tests/startup.test.ts guards that index.ts passes them).
   */
  reviewLifecycle?: { hooks: readonly ReviewLifecycleHooks[]; ports: ModulePorts };
  /**
   * The modules' MR lifecycle hooks (ports/module-hooks.ts; consolidation-plan-2026-11「1.2 的 MR 拆分」M8c-1): a review or
   * fix starting, and a bot push moving the head, tell the modules the head moved (the review view cancels views of older
   * heads, review-view-design §16.7). index.ts passes the composition root's hooks; absent means no module hears of it
   * (tests/helpers/enforce-worker.ts fills in the composition root's hooks for the tests).
   */
  moduleLifecycleHooks?: readonly ModuleLifecycleHooks[];
  enqueueReportRetry?: (taskId: string, delayMs: number) => Promise<void>;
  contextProvider?: GitLabContextProviderLike;
  gitlabClient?: DraftMergeRequestClient;
  plannotatorProxy?: LocalPlannotatorProxy;
  userAuth?: WorkerActorWriteAuth;
  /** Absent (production, until stage 2) means launches record no attribution. */
  resolveCredentialAttribution?: CredentialAttributionResolver;
  /** Absent (tests only) means the gate never runs. */
  credentialScopeGate?: CredentialScopeGateRunner;
  /**
   * The credential delivery (credential-delivery.ts, consolidation-plan-2026-11「1.6 的 MR 拆分」C2, C2b): a business
   * task's token issuance, its env / file delivery and every revocation go through it. index.ts hands in the one it
   * built over the process's token service (also given to the AX backend, the sessions and the app). Absent means no
   * per-task token is ever issued and the token goes by env (the deployment's static one), as before.
   */
  credentialDelivery?: CredentialDelivery;
  /**
   * phase2 2.8 N7b: which delivery issues a business task's token, by the credential's method (Copilot, custom gateway).
   * Absent means Copilot only, through `credentialDelivery` (the pre-N7b behaviour). Revocation keeps going through
   * `credentialDelivery`: every method shares its one token table.
   */
  credentialDeliveries?: CredentialDeliveryRegistry;
  codexGatewayHistory?: Pick<CodexGatewayHistory, "prepare">;
  /**
   * The review context port: the code impact (the code index service; absent = incremental re-reviews review
   * it all), the API changes used downstream (the project profile; absent = no review view risk entries) and the
   * modules' prompt context (1.2 P3-3: the profile's rules, upstream impact block and notices; absent = none of them).
   */
  reviewContext?: Pick<ReviewContextPort, "codeImpact" | "interfaceChangeImpact"> & Partial<Pick<ReviewContextPort, "promptContext">>;
  /**
   * 任务处理器注册表与交给模块处理器的端口（consolidation-plan-2026-11「1.3 的 MR 拆分」H1）。
   * 模块注册了车道处理器的触发类型由 lane-task-runner.ts 跑；absent（用例）= 全部走现有路径。
   */
  taskHandlers?: { registry: TaskHandlerRegistry; ports: ModulePorts };
}

export interface CreateWorkerForQueueInput {
  substrateReview?: WorkerPreparationDependencies["substrateReview"];
  dockerLiveQuestion?: WorkerPreparationDependencies["dockerLiveQuestion"];
  liveQuestionChannel?: WorkerPreparationDependencies["liveQuestionChannel"];
  ownDockerMrWorkspace?: WorkerPreparationDependencies["ownDockerMrWorkspace"];
  ownDockerDisposableCredential?: WorkerPreparationDependencies["ownDockerDisposableCredential"];
  privateQuestions?: PrivateQuestionRuntime;
  /** Pair the receipt observer's runner with the recovery operations. */
  retainedDockerReceipts?: RetainedReviewExecutionRecovery & { runner: AgentRunner };
  store: TaskStore;
  config: AppConfig;
  runner: AgentRunner;
  reporter?: GitLabReporter;
  workspaceProvider?: WorkerWorkspaceProvider;
  ax?: WorkerAxRuntime;
  axRollout?: WorkerAxRuntime;
  skillResolver?: Pick<SkillResolver, "resolve">;
  contextProvider?: GitLabContextProviderLike;
  gitlabClient?: DraftMergeRequestClient;
  queue: TaskQueueAdapter;
  plannotatorProxy?: LocalPlannotatorProxy;
  userAuth?: WorkerActorWriteAuth;
  resolveCredentialAttribution?: CredentialAttributionResolver;
  credentialScopeGate?: CredentialScopeGateRunner;
  credentialDelivery?: CredentialDelivery;
  credentialDeliveries?: CredentialDeliveryRegistry;
  codexGatewayHistory?: Pick<CodexGatewayHistory, "prepare">;
  reviewContext?: Pick<ReviewContextPort, "codeImpact" | "interfaceChangeImpact"> & Partial<Pick<ReviewContextPort, "promptContext">>;
  reviewLifecycle?: WorkerPreparationDependencies["reviewLifecycle"];
  moduleLifecycleHooks?: WorkerPreparationDependencies["moduleLifecycleHooks"];
  taskHandlers?: WorkerPreparationDependencies["taskHandlers"];
}

export function createWorkerPreparationDependencies({
  privateQuestions,
  workspaceProvider,
  ax,
  axRollout,
  skillResolver,
  queue,
  contextProvider,
  gitlabClient,
  plannotatorProxy,
  userAuth,
  resolveCredentialAttribution,
  credentialScopeGate,
  credentialDelivery,
  credentialDeliveries,
  codexGatewayHistory,
  reviewContext,
  reviewLifecycle,
  moduleLifecycleHooks,
  taskHandlers,
}: {
  privateQuestions?: PrivateQuestionRuntime;
  workspaceProvider?: WorkerWorkspaceProvider;
  ax?: WorkerAxRuntime;
  axRollout?: WorkerAxRuntime;
  skillResolver?: Pick<SkillResolver, "resolve">;
  contextProvider?: GitLabContextProviderLike;
  gitlabClient?: DraftMergeRequestClient;
  queue: TaskQueueAdapter;
  plannotatorProxy?: LocalPlannotatorProxy;
  userAuth?: WorkerActorWriteAuth;
  resolveCredentialAttribution?: CredentialAttributionResolver;
  credentialScopeGate?: CredentialScopeGateRunner;
  credentialDelivery?: CredentialDelivery;
  credentialDeliveries?: CredentialDeliveryRegistry;
  codexGatewayHistory?: Pick<CodexGatewayHistory, "prepare">;
  reviewContext?: Pick<ReviewContextPort, "codeImpact" | "interfaceChangeImpact"> & Partial<Pick<ReviewContextPort, "promptContext">>;
  reviewLifecycle?: WorkerPreparationDependencies["reviewLifecycle"];
  moduleLifecycleHooks?: WorkerPreparationDependencies["moduleLifecycleHooks"];
  taskHandlers?: WorkerPreparationDependencies["taskHandlers"];
}): WorkerPreparationDependencies {
  return {
    workspaceProvider,
    ...(privateQuestions ? { privateQuestions } : {}),
    ...(ax ? { ax } : {}),
    ...(axRollout ? { axRollout } : {}),
    skillResolver,
    enqueueTask: (taskId: string, options?: { delayMs?: number }) => queue.enqueue(taskId, options),
    enqueueReportRetry: (taskId: string, delayMs: number) => queue.enqueueReportRetry(taskId, delayMs),
    contextProvider,
    gitlabClient,
    plannotatorProxy,
    userAuth,
    resolveCredentialAttribution,
    credentialScopeGate,
    ...(credentialDelivery ? { credentialDelivery } : {}),
    ...(credentialDeliveries ? { credentialDeliveries } : {}),
    codexGatewayHistory,
    ...(reviewContext ? { reviewContext } : {}),
    ...(reviewLifecycle ? { reviewLifecycle } : {}),
    ...(moduleLifecycleHooks ? { moduleLifecycleHooks } : {}),
    ...(taskHandlers ? { taskHandlers } : {}),
  };
}

export function createWorkerForQueue({
  substrateReview,
  dockerLiveQuestion,
  liveQuestionChannel,
  ownDockerMrWorkspace,
  ownDockerDisposableCredential,
  privateQuestions,
  retainedDockerReceipts,
  store,
  config,
  runner,
  reporter,
  workspaceProvider,
  ax,
  axRollout,
  skillResolver,
  contextProvider,
  gitlabClient,
  queue,
  plannotatorProxy,
  userAuth,
  resolveCredentialAttribution,
  credentialScopeGate,
  credentialDelivery,
  credentialDeliveries,
  codexGatewayHistory,
  reviewContext,
  reviewLifecycle,
  moduleLifecycleHooks,
  taskHandlers,
}: CreateWorkerForQueueInput): Worker {
  const receipts = config.runnerBackend === "docker" && reporter ? retainedDockerReceipts : undefined;
  const preparation = createWorkerPreparationDependencies({
    privateQuestions,
    workspaceProvider,
    ax,
    axRollout,
    skillResolver,
    contextProvider,
    gitlabClient,
    queue,
    plannotatorProxy,
    userAuth,
    resolveCredentialAttribution,
    credentialScopeGate,
    credentialDelivery,
    credentialDeliveries,
    codexGatewayHistory,
    reviewContext,
    reviewLifecycle,
    moduleLifecycleHooks,
    taskHandlers,
  });
  if (dockerLiveQuestion) preparation.dockerLiveQuestion = dockerLiveQuestion;
  if (substrateReview) preparation.substrateReview = substrateReview;
  if (liveQuestionChannel) preparation.liveQuestionChannel = liveQuestionChannel;
  preparation.ownDockerMrWorkspace = ownDockerMrWorkspace;
  if (receipts) preparation.retainedDockerReceipts = receipts;
  preparation.ownDockerDisposableCredential = ownDockerDisposableCredential;
  return new Worker(store, config, receipts?.runner ?? runner, reporter, preparation);
}

/** D-72 MR-3: the retention count after this one; reset when the execution's checkpoint revision moved since the last. */
function nextAxRecoveryRetention(task: Pick<Task, "payload" | "runnerExecution">): { count: number; revision: number } {
  const revision = task.runnerExecution?.revision ?? -1;
  const saved = (task.payload as Record<string, unknown> | undefined)?.[AX_RECOVERY_RETENTION_KEY] as { count?: unknown; revision?: unknown } | undefined;
  const count = saved?.revision === revision && typeof saved.count === "number" && Number.isSafeInteger(saved.count) && saved.count > 0 ? saved.count : 0;
  return { count: count + 1, revision };
}

/**
 * D-72 MR-3: the failure explanation a user sees (status note / GitLab report). An Issue implementation whose branch was
 * pushed and whose Draft MR is not confirmed (axIssueDraftPublication without its receipt, R9e) says so (decision Q5).
 */
function axRecoveryRetentionFailureMessage(task: Pick<Task, "payload">, count: number, reason: string, cleanupConfirmed: boolean): string {
  const publication = (task.payload as Record<string, unknown> | undefined)?.axIssueDraftPublication as { draftMergeRequestIid?: unknown } | undefined;
  const draftUnconfirmed = publication && typeof publication === "object" && publication.draftMergeRequestIid === undefined;
  return `AX 运行环境连续 ${count} 次未能恢复这个任务（最后一次原因：${reason}）。` +
    (cleanupConfirmed ? "已停止远端执行并释放占用，任务失败。" : "任务失败。") +
    (draftUnconfirmed ? "分支已推送，Draft MR 未确认，请到 GitLab 检查或手动创建。" : "") +
    "可以重新触发；如果反复出现，请联系 CI Agent 管理员。" +
    (cleanupConfirmed ? "" : "远端执行或占用还没有确认释放，系统会自动重试清理。");
}

/**
 * MR tasks whose inherited context AX hands over as text in a new sandbox. Plan
 * revisions keep their own pinned-artifact path, and Issue tasks are unchanged.
 */
function isAxTextTaskContext(task: Pick<Task, "trigger" | "mergeRequest">, reuse: RunnerContextReuse): boolean {
  return Boolean(task.mergeRequest) && task.trigger !== "MR_FIX_PLAN_REVISED" && reuse.target === "mr_fix_plan" &&
    (reuse.previous?.source === "task" || reuse.previous?.source === "plan_artifact");
}

function isAxIssuePlanText(task: Pick<Task, "trigger" | "issue" | "mergeRequest">, reuse: RunnerContextReuse): boolean {
  return (task.trigger === "ISSUE_PLAN_REVISED" || task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION") &&
    Boolean(task.issue) && !task.mergeRequest && reuse.target === "issue_plan";
}

/** Timeline sentence for a superseded task; the generation is the hook operators recognise. */
function supersededDetail(task: Pick<Task, "generation" | "errorMessage">): string {
  const generation = typeof task.generation === "number" ? `代次 ${task.generation} · ` : "";
  return `${generation}${task.errorMessage ?? "Superseded by newer merge request head"}`;
}

/**
 * 闸门 outcome + 放行时已预取的凭证行。注入查询（getCredential）提前到 PENDING 阶段做，
 * 是为了让它抛错时能走闸门同一条重试链路；启动阶段复用这一行，不再查第二次。
 */
type AdmittedCredential = { id: string; row: AgentCredentialRecord | undefined };
type WorkerCredentialGateOutcome = CredentialScopeGateOutcome & {
  admittedCredential?: AdmittedCredential;
};

/** consolidation-plan-2026-11「1.3 的 MR 拆分」H3a: what processTaskOwned's admission hands to the run (Worker.admitTask). */
interface AdmittedTask {
  /** The task as read before the claim (its status says whether this is a rerun after a restart). */
  task: Task;
  /** The task as claimed (RUNNING, PREPARING). */
  runningTask: Task;
  runOwner: string;
  /** The credential scope gate's outcome; undefined when the task was RUNNING (recovered) rather than PENDING. */
  credentialScopeOutcome: WorkerCredentialGateOutcome | undefined;
  /** consolidation-plan-2026-11「1.3 的 MR 拆分」H4: the module's agent task handler for this trigger, if one is registered. */
  agentHandler?: AgentTaskHandler;
  /**
   * 2.9 R2b / 2.0 E4: the task routed to AX, but its type is rejected there (trigger-backend-support.ts). The run fails
   * with this explanation at the start of prepareRun, through the ordinary failure path (status note, reservation release).
   */
  axRejection?: string;
  /**
   * 2.9 R4a: the AX runtime this task runs on (the main backend's, or the rollout's when the task was routed to AX at its
   * claim); undefined for a Docker task. The run segments read it instead of the process-wide `preparation.ax`.
   */
  ax?: WorkerAxRuntime;
  substrateReview?: NonNullable<WorkerPreparationDependencies["substrateReview"]>;
}

/** consolidation-plan-2026-11「1.3 的 MR 拆分」H3b1: what the preparation hands to the execution and completion (Worker.prepareRun). */
interface PreparedRun {
  /** The prepared, runnable task (after an agent task handler's prepare, the task it handed back). */
  runnableTask: Task;
  gitLabContextSnapshot: GitLabContextSnapshot | undefined;
  runnerContextPreparation: RunnerContextPreparation;
  /** The task the runner starts with; the execution reassigns its own copy and writes it back here (Worker.executeRun). */
  executionTask: Task;
  axAskRecovery?: import("@ci-agent/runner/src/ax/execution.ts").AxExecution;
  /** H4: what the agent task handler's `prepare` returned (M8d-3: replaced by what its `runAgent` returned), handed to its `complete`. */
  moduleState?: unknown;
  projectInputPath?: string;
  projectReferenceInput?: ProjectReferenceInput;
  viewExplanation?: ReturnType<ReturnType<typeof captureNativeViewExplanation>["read"]>;
  nativeViewInputs?: ReturnType<typeof nativeViewInputFiles>;
}

/** A read-only authorization check may be retried without launching or writing anything. */
class AxPublicQuestionAuthorizationUnavailable extends GitLabUserAuthUnavailableError {}

export class Worker {
  // AX only (preparation.ax): shutdown admission and in-flight work tracking.
  private axShuttingDown = false;
  private readonly activeAxWork = new Set<Promise<void>>();
  private readonly activeAxControllers = new Set<AbortController>();

  constructor(
    private readonly store: TaskStore,
    private readonly config: AppConfig,
    runner: AgentRunner,
    private readonly reporter?: GitLabReporter,
    private readonly preparation: WorkerPreparationDependencies = {},
  ) {
    this.workspaceWaits = new WorkspaceWaits(workspaceBusyConfig(config));
    this.dockerTaskRuntime = createDockerTaskRuntime(runner, config, store, preparation.retainedDockerReceipts,
      () => preparation.workspaceProvider);
  }

  /** Tasks waiting for a busy lease: backoff, log summaries, one status note per holder. */
  private readonly workspaceWaits: WorkspaceWaits;
  private readonly dockerTaskRuntime: ReturnType<typeof createDockerTaskRuntime>;
  /**
   * Stops the runner of a task executing in THIS process at once, instead of
   * at the cancellation watcher's next poll. Used when a stale review view is
   * preempted for the lease it holds (§16.7).
   */
  private readonly runnerAborts = new Map<string, () => void>();
  /** D-72 MR-2: terminal tasks whose periodic AX cleanup stayed unconfirmed and was already logged (once per process). */
  private readonly axTerminalCleanupUnconfirmed = new Set<string>();
  /** H4: runs (`taskId` + runOwner) whose agent task handler's complete or fail ended the task — onSettled's settledByThisRun. */
  private readonly agentSettledRuns = new Set<string>();
  /** The bot's GitLab user id, resolved once per process (Issue implementation bot reviewer). */
  private botReviewerUserId?: number;

  /**
   * Redacts the bot PAT out of text this worker stores or reports.
   *
   * Built from values rather than env keys: the same PAT is handed to the
   * runner under both GITLAB_TOKEN and GITLAB_FE_PR_TOKEN, and a task run on
   * behalf of an actor swaps in that user's OAuth token — see
   * `redactorForTask`, which adds the per-task token on top of this.
   */
  private get baseRedactor(): SecretRedactor {
    // providerProxyToken: injected into copilot-routed runners as their "API
    // key"; a task can echo its env into logs, so it must never survive into
    // stored output (a previous review review).
    this.cachedBaseRedactor ??= createSecretRedactor([
      this.config.gitlabToken,
      this.config.providerProxyToken,
      ...secretIntegrationValues(this.config.integrationParams),
    ]);
    return this.cachedBaseRedactor;
  }

  private cachedBaseRedactor?: SecretRedactor;

  /** Slot bindings that resolved but could not load, recorded at preparation for the prompt's routing statement. */
  private readonly unavailableRoleSkills = new Map<string, NonNullable<PromptOptions["unavailableRoleSkill"]>>();
  /** Text methodologies (D17) resolved for a task's slot; read when its prompt is built. */
  private readonly roleTexts = new Map<string, NonNullable<PromptOptions["roleText"]>>();
  /** Supplementary text (D19) the slot's binding adds to its skill; read when its prompt is built. */
  private readonly roleSkillTexts = new Map<string, NonNullable<PromptOptions["roleSkillText"]>>();


  private catalogManager?: CopilotAuthManager;

  /**
   * The base redactor plus any token used only for this run.
   *
   * An actor-impersonated task talks to GitLab as the end user, so its token
   * is not in the config at all and would survive `baseRedactor` untouched.
   */
  /**
   * Polls the actor's stored access token while a write run is live. When the
   * container's askpass fetched a token refreshed after launch, that value is
   * unknown to the run's redactor; the poll hands it over within one interval.
   */
  private watchRotatedActorToken(gitlabUserId: number, onToken: (token: string) => void): () => void {
    // Same process: the credential route publishes before it responds.
    const unsubscribe = this.preparation.userAuth?.subscribeActorTokens?.(gitlabUserId, onToken);
    // Other replicas: re-read the stored token on an interval.
    const read = this.preparation.userAuth?.storedAccessToken;
    if (!read) return () => unsubscribe?.();
    const poll = (): void => {
      void read(gitlabUserId).then((token) => {
        if (token) onToken(token);
      }).catch(() => undefined);
    };
    const timer = setInterval(poll, ACTOR_TOKEN_REDACTION_POLL_MS);
    timer.unref?.();
    return () => {
      clearInterval(timer);
      unsubscribe?.();
    };
  }

  private taskRedactionSecrets(extras: Array<string | undefined>): string[] {
    return [
      this.config.gitlabToken,
      this.config.providerProxyToken,
      ...secretIntegrationValues(this.config.integrationParams),
      ...extras,
    ].filter((secret): secret is string => Boolean(secret));
  }

  private redactorFor(extras: Array<string | undefined>): SecretRedactor {
    return extras.length === 0 ? this.baseRedactor : createSecretRedactor(this.taskRedactionSecrets(extras));
  }

  /**
   * `redactorFor` plus the shape-based fallback, for the three kinds of text
   * this worker PERSISTS: runner log rows, prompt block snapshots and the
   * GitLab context snapshot.
   *
   * Kept separate from `redactorFor` on purpose: that one also feeds
   * `task.errorMessage`, and a pattern firing on something that was not a
   * secret would rewrite a GitLab FAILURE note we cannot take back.
   *
   * The fallback is NOT, however, confined to our own database. A successful
   * run's status note is built by `buildGitLabDigest` from the `AgentLog` rows
   * read back at the end of `processTask`, so agent output matching one of the
   * patterns reaches GitLab as `[REDACTED]`. That is accepted: the note is a
   * projection of the log, and letting it stay more raw than the table would
   * open a hole in the redaction rather than close one.
   */
  private persistRedactorFor(extraSecrets: Array<string | undefined>): SecretRedactor {
    const extras = extraSecrets.filter((secret): secret is string => Boolean(secret));
    if (extras.length === 0) {
      // The snapshot writers take this path on every run and the result depends
      // only on config, so one instance-wide value is concurrency-safe.
      // Per-task secret sets are deliberately NOT cached here: a queue
      // concurrency above 1 interleaves tasks with different sets on one
      // Worker, so `processTask` holds its own redactor instead.
      return (this.cachedPersistRedactor ??= this.composePersistRedactor([]));
    }
    return this.composePersistRedactor(extras);
  }

  private composePersistRedactor(extras: Array<string | undefined>): SecretRedactor {
    return composeRedactors(
      this.redactorFor(extras),
      ...(patternRedactionEnabled(this.config) ? [createPatternRedactor()] : []),
    );
  }

  private cachedPersistRedactor?: SecretRedactor;

  /**
   * Re-redacts this task's stored text once the run is over.
   *
   * Two things are only knowable here. A credential file that the agent's CLI
   * refreshed mid-run holds a token that did not exist at any write, and the
   * GitLab context snapshot was persisted during preparation — before the run's
   * credentials had even been resolved — so it went to disk with none of them.
   *
   * Hence two redactors with different secret sets: logs and prompt blocks
   * already went through the task-level redactor, so only values that appeared
   * afterwards are still missing; the snapshot needs the run's complete set.
   * Neither carries the pattern fallback — the write side already applied it,
   * and re-running it would rescan every row for nothing.
   *
   * Failure here never touches the task's outcome. The run is finished and its
   * status is already reported; a redaction sweep that could not complete is an
   * operational problem, not a task failure.
   *
   * Returns the secret set known after this sweep (the given one plus whatever
   * the files hold now), so a caller that sweeps mid-teardown can keep
   * redacting with it. Callers that sweep BEFORE writing anything outward must
   * use that return value: a token refreshed mid-run is unknown to the launch
   * redactor, and the GitLab note is an irreversible external write that a
   * later sweep cannot reach.
   */
  private async sweepStoredTaskText(
    taskId: string,
    sources: readonly CredentialRedactionSource[],
    before: readonly string[],
  ): Promise<string[]> {
    if (sources.length === 0) {
      return [...before];
    }
    try {
      const warnings: string[] = [];
      const after = await readCredentialSecrets(sources, (message) => warnings.push(message));
      const redactors = {
        text: createTaskRedactor({ secrets: newSecretsSince(before, after), patterns: false }),
        snapshot: createTaskRedactor({ secrets: [...before, ...after], patterns: false }),
      };
      if (redactors.text.rewrites || redactors.snapshot.rewrites) {
        const result = await this.store.redactStoredTaskText(taskId, redactors);
        if (result.logScanTruncated) {
          warnings.push(
            "后置脱敏提前结束（日志扫描或重写达到上限），超出部分的日志未再脱敏；仅运行期新出现的凭证 token 可能残留",
          );
        }
      }
      for (const warning of warnings) {
        await this.store.addLog(taskId, "system", warning);
      }
      return [...before, ...newSecretsSince(before, after)];
    } catch (error) {
      await this.store
        .addLog(taskId, "system", `Post-run credential redaction failed: ${messageFromError(error)}`)
        .catch(() => undefined);
      return [...before];
    }
  }

  /**
   * AX only: stop admitting work, abort local AX observers, then wait for their
   * checkpoints and finally blocks — never longer than `timeoutMs`. Remote
   * executions keep running; their saved routes are recovered on the next boot.
   */
  async shutdown(timeoutMs = AX_WORKER_DRAIN_TIMEOUT_MS): Promise<void> {
    if (!this.axLoaded && !this.preparation.substrateReview) return;
    this.axShuttingDown = true;
    for (const controller of this.activeAxControllers) controller.abort(new Error("AX worker shutdown"));
    const deadline = Date.now() + timeoutMs;
    let failed = false;
    while (this.activeAxWork.size) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`AX worker drain did not finish within ${timeoutMs}ms; unfinished claims retained`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const results = await Promise.race([
        Promise.allSettled([...this.activeAxWork]),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), remaining); timer.unref?.(); }),
      ]).finally(() => clearTimeout(timer));
      if (results === "timeout") throw new Error(`AX worker drain did not finish within ${timeoutMs}ms; unfinished claims retained`);
      failed ||= results.some((result) => result.status === "rejected");
    }
    if (failed) throw new Error("AX worker drain failed; unfinished claims retained");
  }

  /** 2.9 R4a: AX is loaded in this process (main backend or rollout): shutdown admission, draining and AX recovery apply. */
  private get axLoaded(): WorkerAxRuntime | undefined {
    return this.preparation.ax ?? this.preparation.axRollout;
  }

  /**
   * 2.9 R4a: the AX runtime of a task the run segments handed on (its route was written at the claim, 2.9 R2b): the main
   * backend's, or the rollout's for a task routed to AX; undefined for a Docker task.
   */
  private axFor(task: Pick<Task, "payload" | "runnerExecution">): WorkerAxRuntime | undefined {
    if (isPinnedSubstrateReview(task)) return undefined;
    return this.preparation.ax ?? (this.preparation.axRollout && savedRunnerRoute(task) === "ax" ? this.preparation.axRollout : undefined);
  }

  processTask(taskId: string): Promise<void> {
    if (!this.axLoaded && !this.preparation.substrateReview) return this.processTaskOwned(taskId);
    if (this.axShuttingDown) return Promise.resolve();
    // Register before the first store read: a claim RPC may return after shutdown.
    const controller = new AbortController();
    this.activeAxControllers.add(controller);
    const work = this.processTaskOwned(taskId, controller);
    this.activeAxWork.add(work);
    const finished = () => { this.activeAxWork.delete(work); this.activeAxControllers.delete(controller); };
    void work.then(finished, finished);
    return work;
  }

  /**
   * consolidation-plan-2026-11「1.3 的 MR 拆分」H3a: processTaskOwned 的准入段，原样搬来。
   * 读任务、终态早退、车道处理器分派、AX 路由早退、PENDING 门禁、认领与恢复分类；
   * 原来的每一处 `return` 改为返回 undefined，processTaskOwned 收到 undefined 即直接返回。
   */
  private async admitTask(taskId: string, runnerAbortController: AbortController): Promise<AdmittedTask | undefined> {
    const task = await this.store.getTask(taskId);
    if (!task) {
      this.workspaceWaits.forget(taskId);
      return undefined;
    }
    if (task.status !== "PENDING" && task.status !== "RUNNING") {
      this.workspaceWaits.forget(taskId);
      return undefined;
    }
    const dockerQuestion = readDockerLiveQuestionPin(task);
    if (dockerQuestion) {
      const runtime = this.preparation.dockerLiveQuestion;
      if (this.preparation.ax || !runtime) {
        if (!this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: STARTUP_CONFLICT_RETRY_MS });
        return undefined;
      }
      // Only the original Session process can read an undispatched approved turn. Leave it due for that process.
      if (await runtime.shouldDeferToOwner(task, dockerQuestion)) return undefined;
    }
    const privateQuestion = task.privateReviewQuestion === true;
    if (privateQuestion && savedRunnerRoute(task) === "docker") {
      if (task.trigger === "SESSION_ASK" && task.agent === "codex" && !task.command &&
          (task.status === "PENDING" || task.runOwner)) {
        const runOwner = processTaskRunOwner();
        await this.preparation.privateQuestions?.dispatchDocker?.({
          taskId, runOwner, signal: runnerAbortController.signal,
          expiredRunOwner: task.status === "RUNNING" ? task.runOwner : undefined,
          claimUntil: new Date(Date.now() + PROCESS_TASK_CLAIM_TIMEOUT_MS),
          watchClaim: () => this.startRunnerCancellationWatcher(taskId, runOwner, runnerAbortController, () => undefined, undefined, true),
        }).catch(async () => {
          // The database owns retries. A failed BullMQ job retains this task's stable job ID.
          await this.store.addLog(taskId, "system", "Private Docker question delivery interrupted; waiting for recovery").catch(() => undefined);
        });
      }
      return undefined;
    }
    if (privateQuestion && (!this.preparation.privateQuestions || savedRunnerRoute(task) !== "ax" || !this.axFor(task) ||
        task.trigger !== "SESSION_ASK" || task.agent !== "codex" || task.command !== undefined)) return undefined;
    const laneHandler = privateQuestion ? undefined : this.preparation.taskHandlers?.registry.forTrigger(task.trigger);
    const agentHandler = laneHandler?.kind === "agent" ? laneHandler : undefined;
    if (laneHandler?.kind === "lane") {
      // consolidation-plan-2026-11「1.3 的 MR 拆分」H1: a module's lane task (no agent, no credentials, no leases).
      await runLaneTask(laneHandler, task, this.laneTaskRunnerDeps(this.preparation.taskHandlers!.ports));
      return undefined;
    }
    // A saved AX route names a remote sandbox only an AX Worker may touch; a
    // Docker Worker never runs it, and an AX Worker never adopts a RUNNING task
    // that has no route (it would change the backend under a live claim).
    const liveQuestion = axPublicMrQuestionFromTask(task)?.liveSelection;
    const savedAxRoute = (liveQuestion && savedRunnerRoute(task) === "ax") || task.runnerExecution?.backend === "ax" ||
      (task.payload as { runnerSandbox?: { backend?: string } } | undefined)?.runnerSandbox?.backend === "ax";
    // 2.9 R2b: with docker as the main backend and RUNNER_AX_PROJECTS set, each task is routed when it is claimed
    // (runner-route.ts). Without the list, or on an AX main backend, nothing below changes.
    const pinnedSubstrate = isPinnedSubstrateReview(task);
    const nativeReview = this.preparation.substrateReview;
    const substrateReview = pinnedSubstrate || (task.status === "PENDING" && !savedRunnerRoute(task)
      && (agentHandler ? (nativeReview?.requiresProjectChangeNotice?.(task) || (agentHandler.runAgent && nativeReview?.supportsViewGeneration?.(task)) || (task.trigger === "MR_REVIEW_VIEW_COMPARE" && nativeReview?.supports(task))) : (nativeReview?.requiresInitialReview?.(task) || nativeReview?.requiresRebase?.(task) || nativeReview?.requiresUpdatedReview?.(task) || nativeReview?.requiresPlan?.(task) || nativeReview?.requiresApprovedMrImplementation?.(task) || nativeReview?.requiresApprovedIssueImplementation?.(task)
        || (!Object.keys(this.config.integrationParams ?? {}).length && nativeReview?.supports(task)))))
      ? nativeReview : undefined;
    if (pinnedSubstrate && !substrateReview) {
      await this.store.addLog(task.id, "system", "Substrate review requires its configured trial runtime");
      return undefined;
    }
    const rollout = substrateReview ? undefined : await this.decideRolloutRoute(task);
    let axRejection: string | undefined;
    // 2.0 E4: a type AX rejects still routes to AX (it is not quietly run on Docker); it fails with the explanation. Checked
    // on every claim until the task has any AX execution record, not only when the route is first decided: a task whose
    // route was written but which was interrupted before it failed is refused again when reclaimed (2.9 R4a), while one
    // that really started on AX is never failed midway.
    const axRecords = task.payload as { runnerSandbox?: unknown; axNativeResult?: unknown } | undefined;
    const startedOnAx = Boolean(task.runnerExecution || axRecords?.runnerSandbox || axRecords?.axNativeResult);
    if (rollout?.route === "ax" && !startedOnAx && !privateQuestion) {
      // decideRolloutRoute decides only under the rollout (a Docker main backend with the list).
      const support = backendSupport(task.trigger, "ax", task.payload, this.preparation.taskHandlers!.registry, { rollout: true });
      if (support.status === "rejected") axRejection = support.reason;
    }
    // A task routed to AX that no AX runtime of this process can run (no rollout backend handed over) waits, as a saved
    // AX route on a Docker Worker always has, and is never run on Docker instead.
    // 2.9 R4a: the AX runtime this task runs on: the main backend's, or the rollout's for a task routed to AX.
    const axRuntime = substrateReview ? undefined : this.preparation.ax ?? (rollout?.route === "ax" ? this.preparation.axRollout : undefined);
    if ((savedAxRoute || (rollout?.route === "ax" && !axRejection)) && !axRuntime) {
      await this.store.addLog(task.id, "system", "AX task requires its AX Worker; refusing Docker fallback");
      return undefined;
    }
    // D-72 MR-5 (R2b): on an AX main backend a RUNNING task carrying the route this backend wrote at its claim, but no AX
    // record yet, was interrupted before it touched AX (a crash between the claim and the sandbox binding). It goes back to
    // PENDING below, under its own claim, as a shutdown detach before any AX record does. Without the route it may have
    // started on Docker before the switch, so it is still refused.
    const unstartedAxClaim = Boolean(this.preparation.ax && task.status === "RUNNING" && !savedAxRoute && !startedOnAx &&
      savedRunnerRoute(task) === "ax");
    if (!substrateReview && this.preparation.ax && task.status === "RUNNING" && !savedAxRoute && !unstartedAxClaim) {
      await this.store.addLog(task.id, "system", "Running task has no saved AX route; refusing a backend change");
      return undefined;
    }
    let credentialScopeOutcome: WorkerCredentialGateOutcome | undefined;
    if (task.status === "PENDING" || privateQuestion) {
      const processDelay = processDelayMs(task.processAfter, new Date());
      if (processDelay > 0) {
        if (!this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: processDelay });
        return undefined;
      }
    }
    if (task.status === "PENDING" && !privateQuestion && !dockerQuestion) {
      // H4: a registered agent task handler's precheck (PENDING only; the review view's stand-down since M8d-3).
      if (agentHandler && !(await applyTaskPrecheck(agentHandler, task, { store: this.store, ports: this.preparation.taskHandlers!.ports }))) {
        return undefined;
      }
      if (await this.enforceActorOAuthGate(task)) {
        return undefined;
      }
      if (await this.supersedeIfMergeRequestActivePointerMoved(task)) {
        return undefined;
      }
      if (await this.deferUnlessMergeRequestReviewTaskReserved(task)) {
        return undefined;
      }
      // The last PENDING gate: the task is now known not to be a stale head and
      // not to have lost its reservation, so a denial here cannot overwrite a
      // SUPERSEDED verdict — and it is still ahead of claimProcessTask, so a
      // denied task never creates a container.
      credentialScopeOutcome = await this.enforceCredentialScopeGate(task);
      if (credentialScopeOutcome?.halt) {
        return undefined;
      }
    }

    if (runnerAbortController.signal.aborted) return undefined;
    // PostgreSQL preserves the original retained Docker phase inside the claim
    // transaction. A stale pre-claim read must not permit checkout or redispatch.
    const retainedDocker = !substrateReview && !axRuntime && Boolean(task.mergeRequest) && agentHandler?.workspace !== "snapshot";
    const now = new Date();
    const runningTask = await this.store.claimProcessTask({
      taskId: task.id,
      runOwner: processTaskRunOwner(),
      claimUntil: new Date(now.getTime() + PROCESS_TASK_CLAIM_TIMEOUT_MS).toISOString(),
      workerPhase: "PREPARING",
      preserveDockerRetainedPhase: retainedDocker,
      now: now.toISOString(),
    });
    if (!runningTask) {
      return undefined;
    }
    const runOwner = runningTask.runOwner;
    if (!runOwner) {
      await this.store.addLog(task.id, "system", "Process claim missing run owner");
      return undefined;
    }
    const retainedExecutionUnconfirmed = retainedDocker && runningTask.workerPhase === "EXECUTING";
    if (!privateQuestion && !runnerAbortController.signal.aborted && task.status === "RUNNING" &&
        await this.classifyRecoveredMergeRequestTask(runningTask, retainedExecutionUnconfirmed)) {
      if (retainedExecutionUnconfirmed) {
        // A replacement claim has a different owner from the sealed Exec.
        await this.dockerTaskRuntime.releaseTerminalReviewReceipt(taskId).catch(() => undefined);
      }
      return undefined;
    }
    if (retainedExecutionUnconfirmed) {
      const recovery = await this.recoverRetainedDockerReview(runningTask, runOwner, runnerAbortController.signal);
      if (recovery === "applied") return undefined;
      const detail = {
        pending: "Waiting for the original execution receipt. ",
        fenced: "The saved execution could not be verified for this task and claim. ",
        unavailable: "Retained Docker recovery is unavailable on this worker. ",
        unconfirmed: "",
      }[recovery];
      const reason = `A previous retained Docker execution is unconfirmed. ${detail}Its workspace was preserved without restarting it.`;
      if (task.errorMessage !== reason &&
          await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { errorMessage: reason })) {
        await this.store.addLog(task.id, "system", reason);
      }
      return undefined;
    }
    if (!substrateReview && unstartedAxClaim) return this.requeueUnstartedAxClaim(runningTask, runOwner);
    let routedTask = runningTask;
    // D-72 MR-5: an AX main backend records its route at the claim too, so a crash before the sandbox binding is
    // recognisable when the task is reclaimed (above).
    if (substrateReview && !pinnedSubstrate) {
      const written = await this.store.updateTaskIfStatusAndRunOwner(runningTask.id, "RUNNING", runOwner, {
        payload: payloadWithSubstrateReview(runningTask.payload),
      });
      if (!written) return undefined;
      routedTask = written;
    } else if (!substrateReview && this.preparation.ax && savedRunnerRoute(runningTask) !== "ax") {
      const written = await this.store.updateTaskIfStatusAndRunOwner(runningTask.id, "RUNNING", runOwner, {
        payload: payloadWithRunnerRoute(runningTask.payload, "ax"),
      });
      if (!written) return undefined;
      routedTask = written;
    }
    if (rollout && !rollout.saved) {
      // 2.9 R2b: the route is written once, at the claim, and never changed (retries and requeues read it back).
      const staleWorkspace = rollout.staleAxWorkspace && runningTask.workspacePath ? runningTask.workspacePath : undefined;
      const written = await this.store.updateTaskIfStatusAndRunOwner(runningTask.id, "RUNNING", runOwner, {
        payload: payloadWithRunnerRoute(runningTask.payload, rollout.route),
        ...(staleWorkspace ? { workspacePath: "" } : {}),
      });
      if (!written) return undefined;
      if (staleWorkspace) {
        await this.store.addLog(task.id, "system", `Preparing a fresh Docker workspace; ${staleWorkspace} belongs to an earlier task's AX sandbox`);
      }
      routedTask = written;
    }
    return {
      task, runningTask: routedTask, runOwner, credentialScopeOutcome,
      ...(agentHandler ? { agentHandler } : {}),
      ...(axRejection ? { axRejection } : {}),
      ...(axRuntime ? { ax: axRuntime } : {}),
      ...(substrateReview ? { substrateReview } : {}),
    };
  }

  /**
   * D-72 MR-5 (R2b): returns a RUNNING task an AX main backend claimed but never started on AX to PENDING, under the claim
   * just taken, and enqueues it again. Read fresh after the claim: an AX record written meanwhile keeps it where it is.
   */
  private async requeueUnstartedAxClaim(claimed: Task, runOwner: string): Promise<undefined> {
    const records = claimed.payload as { runnerSandbox?: unknown; axNativeResult?: unknown } | undefined;
    if (claimed.runnerExecution || records?.runnerSandbox || records?.axNativeResult) return undefined;
    const requeued = await this.store.updateTaskIfStatusAndRunOwner(claimed.id, "RUNNING", runOwner, {
      status: "PENDING", ...releaseProcessClaimPatch(),
    });
    if (!requeued) return undefined;
    await this.store.addLog(claimed.id, "system", "AX task was claimed but interrupted before its sandbox was bound; returned to the queue");
    // Delayed, as the shutdown detach requeues: a BullMQ job without a delay has the task id as its job id, which the job
    // running this claim still holds, so it would be dropped as a duplicate until the next reconciliation sweep.
    if (!this.axShuttingDown) await this.preparation.enqueueTask?.(claimed.id, { delayMs: AX_DETACHED_RETRY_MS });
    return undefined;
  }

  /**
   * 2.9 R2b: the route of an agent task under the rollout (docker main backend, RUNNER_AX_PROJECTS set); undefined
   * otherwise, so a deployment without the list keeps its process-wide backend and writes no route. `saved`: the task
   * already carries its route (written at an earlier claim, or an AX record), so nothing is written again.
   */
  private async decideRolloutRoute(task: Task): Promise<{ route: RunnerRoute; saved: boolean; staleAxWorkspace?: true } | undefined> {
    const axProjects = this.config.axProjects ?? [];
    if (this.preparation.ax || axProjects.length === 0) return undefined;
    const registry = this.preparation.taskHandlers!.registry;
    const reuse = runnerContextReuseFromPayload(task.payload);
    // A continuation follows its previous task's backend; one gone to the TTL sweep falls back to the list.
    const previous = reuse?.inheritContext && reuse.previous?.taskId ? await this.store.getTask(reuse.previous.taskId) : undefined;
    const decision = decideRunnerRoute(task, { primary: "docker", axProjects }, registry, previous);
    if (decision.route === "server") throw new Error(`Task ${task.id} (${task.trigger}) is a lane task; it never reaches the agent claim`);
    return {
      route: decision.route,
      saved: decision.reason === "saved" || decision.reason === "saved_ax" || decision.reason === "started_without_route",
      ...(decision.staleAxWorkspace ? { staleAxWorkspace: true as const } : {}),
    };
  }

  /**
   * consolidation-plan-2026-11「1.3 的 MR 拆分」H3b1: processTaskOwned 的准备段，原样搬来。
   * 启动日志、MR 与工作区租约、工作区准备或快照、仍可运行检查、画像收集与变更须知的准备、评审钩子、
   * 审查视图与对比的准备、generatedOnly 直接完成、GitLab 上下文、runner 上下文复用、EXECUTING、取消监视与控制台取消登记。
   * 原来的 6 处 `return` 改为返回 undefined（processTaskOwned 收到后在 try 内返回，finally 照常执行）；抛错原样抛给 processTaskOwned 的 catch。
   * 写进运行状态的租约、快照、临时目录与取消监视都是 state 的字段，抛错时 catch 与 finally 读到的就是这里写进去的值。
   */
  private async prepareRun(state: TaskRunState, admitted: AdmittedTask, runnerAbortController: AbortController): Promise<PreparedRun | undefined> {
    const { task, runningTask, runOwner, credentialScopeOutcome, agentHandler } = admitted;
    // 2.0 E4 (2.9 R2b): a type rejected on AX fails here with its explanation, through failRun like any other failure.
    if (admitted.axRejection) throw new Error(admitted.axRejection);
    if (this.axLoaded) runnerAbortController.signal.throwIfAborted();
    // A retry after a busy lease is the same start: one "Starting" line and
    // one PREPARING audit for the whole wait, not one per attempt.
    if (!this.workspaceWaits.has(task.id)) {
      await this.store.addLog(task.id, "system", `Starting ${task.trigger} with ${task.agent}`);
      await this.auditLifecycle(
        runningTask,
        "phase_entered",
        "PREPARING",
        `${task.trigger} · ${task.agent}${typeof runningTask.generation === "number" ? ` · 代次 ${runningTask.generation}` : ""}`,
      );
    }
    state.startupCompleted = true;
    // Same-MR mutual exclusion must exist BEFORE preparation: the shared
    // persistent container is inspected and possibly recreated inside
    // prepareMergeRequestTask, while the workspace lease is only acquired
    // after prepare returns a path. Two concurrent tasks of one MR with
    // opposite probe outcomes would otherwise recreate the container out
    // from under each other's running agent (a previous review review). The lease key
    // is the MR identity (project + iid), so distinct MRs still prepare in
    // parallel; it is held until processTaskOwned's finally, covering execution.
    //
    // The RUNNING status note is written only once the leases are held: a
    // task that has to wait says so once instead (deferForBusyWorkspace).
    const holder: LeaseHolder = { taskId: runningTask.id, trigger: runningTask.trigger };
    // §17.2: a review view (and its comparison) runs in its own snapshot and
    // a disposable container, so it takes neither lease: it never makes a
    // /review or /fix wait, and nothing it waits for can move its tree.
    const snapshotRun = agentHandler?.workspace === "snapshot" && Boolean(runningTask.mergeRequest);
    if (!admitted.substrateReview && !admitted.ax && runningTask.mergeRequest && !snapshotRun && this.preparation.ownDockerMrWorkspace) {
      state.releaseDockerMrWorkspace = await this.preparation.ownDockerMrWorkspace(runningTask, runOwner);
      if (!state.releaseDockerMrWorkspace) {
        await this.deferForBusyWorkspace(runningTask, runOwner,
          mergeRequestLeaseKey(runningTask.project.id, runningTask.mergeRequest.iid), "before-prepare");
        return undefined;
      }
    }
    // §16.7 safety net: a review or fix starting on this MR cancels views
    // still generating on a head the lifecycle has moved past (the webhook
    // and the bot-push path normally did so already). A view on the current
    // head is never touched: same head never interrupts the view (§16.7.1).
    const claimCategory = headChangeCategory(runningTask.trigger);
    if (runningTask.mergeRequest && claimCategory !== undefined && claimCategory !== "view") {
      // M8c-1: through the modules' lifecycle hooks; each hook's error is swallowed, as the direct call's was.
      await headMovedDispatcher(this.preparation.moduleLifecycleHooks ?? [])(
        { projectId: runningTask.project.id, mergeRequestIid: runningTask.mergeRequest.iid },
        (viewTaskId, reason) => this.stopRunnerOf(viewTaskId, reason),
      );
    }
    if (agentHandler?.beforePrepare) {
      await agentHandler.beforePrepare(this.agentTaskContext(runningTask, runOwner, runnerAbortController.signal, this.runAgentInputs(admitted, state)), this.preparation.taskHandlers!.ports);
    }
    if (runningTask.mergeRequest && !snapshotRun) {
      const { iid } = runningTask.mergeRequest;
      state.releaseMergeRequest = tryAcquireMergeRequestLease(runningTask.project.id, iid, runningTask.generation, holder);
      if (!state.releaseMergeRequest) {
        await this.deferForBusyWorkspace(
          runningTask,
          runOwner,
          mergeRequestLeaseKey(runningTask.project.id, iid),
          "before-prepare",
        );
        return undefined;
      }
    }
    if (!admitted.substrateReview && runningTask.workspacePath && !snapshotRun) {
      const workspacePath = runningTask.workspacePath;
      state.releaseWorkspace = tryAcquireWorkspaceLease(workspacePath, holder);
      if (!state.releaseWorkspace) {
        await this.deferForBusyWorkspace(runningTask, runOwner, workspacePath, "before-prepare");
        return undefined;
      }
    }
    await this.workspaceLeasesAcquired(runningTask, "before-prepare");
    let preparedTask: Task;
    const axAskRecovery = admitted.ax && runningTask.trigger === "SESSION_ASK"
      ? await this.findAxAskRecovery(runningTask, runOwner, admitted.ax, runnerAbortController.signal)
      : undefined;
    // Phase 2 2.3-5c: a read-only snapshot task on AX. The handler must declare AX supported: E4 only refuses under the
    // rollout, while an AX main backend relies on the enqueue gate alone, so a task queued before that gate (or any task
    // of a type still rejected on AX) keeps the original snapshot path below, unchanged.
    let axSnapshot: Awaited<ReturnType<Worker["prepareAxSnapshotTask"]>> | undefined;
    let projectInputs: PreparedProjectPlatformInputs | undefined;
    let projectReferenceInput: ProjectReferenceInput | undefined;
    if (admitted.substrateReview) {
      if (admitted.substrateReview.requiresInitialReview?.(runningTask)) {
        if (!runningTask.headSha) throw new Error("Native Substrate review requires a verified MR head SHA");
        if (!admitted.substrateReview.supports(runningTask)) throw new Error("Native Substrate review cannot use this task context or provider");
        if (Object.keys(this.config.integrationParams ?? {}).length) throw new Error("Native Substrate review cannot supply the configured integration environment");
      }
      preparedTask = runningTask;
      const savedIssueBranch = (runningTask.payload as Record<string, unknown> | undefined)?.substrateIssueBranch;
      const approvedIssue = isApprovedIssueImplementationTask(runningTask);
      const plannedIssue = approvedIssue ? await readApprovedSubstrateIssueTarget(this.store, runningTask) : undefined;
      if (plannedIssue && savedIssueBranch && (savedIssueBranch !== plannedIssue.targetBranch || runningTask.headSha !== plannedIssue.targetSha)) {
        throw new Error("Native Issue implementation no longer matches the archived plan checkout");
      }
      if ((isIssuePlanTask(runningTask) || isIssueImplementationTask(runningTask)) && !savedIssueBranch) {
        if (!admitted.substrateReview.resolveIssueHead) throw new Error("Substrate Issue target resolver is unavailable");
        const target = await admitted.substrateReview.resolveIssueHead(runningTask, runnerAbortController.signal);
        if (plannedIssue && (target.targetBranch !== plannedIssue.targetBranch || target.targetSha !== plannedIssue.targetSha)) {
          throw new Error("Native Issue default branch changed after the approved plan");
        }
        const pinned = await this.store.updateTaskIfStatusAndRunOwner(runningTask.id, "RUNNING", runOwner, {
          headSha: target.targetSha,
          payload: { ...(runningTask.payload as Record<string, unknown> | undefined), substrateIssueBranch: target.targetBranch },
        });
        if (!pinned) throw new Error("Substrate Issue target lost its active task claim");
        preparedTask = pinned;
      }
      if (runningTask.trigger === "PROFILE_CHANGE_NOTICE" || runningTask.trigger === "PROFILE_HARVEST") {
        const harvest = runningTask.trigger === "PROFILE_HARVEST";
        if (!agentHandler) throw new Error("Missing registered profile handler");
        projectInputs = {
          workspacePath: "/workspace",
          writer: { path: `/run/ci-agent-project-input/${harvest ? "harvest-input" : "change-notice"}.json`, writeInput: async (input, reference) => {
            if (Boolean(reference) === harvest) throw new Error("Unexpected profile evidence identity");
            const json = JSON.stringify(input);
            if (state.persistRedactor.redact(json) !== json) throw new Error("Project profile input contains credentials");
            projectReferenceInput = reference ? { mergeRequestIid: reference.mergeRequestIid, inputJson: json } : { harvest: true, inputJson: json };
          } },
        };
      }
    } else if (snapshotRun && admitted.ax && agentHandler?.backendSupport("ax", runningTask.payload).status === "supported") {
      axSnapshot = await this.prepareAxSnapshotTask(runningTask, runOwner, admitted.ax, agentHandler, runnerAbortController.signal,
        // An input installation is a remote execution too; once the agent phase is over, completion finishes naturally.
        () => { if (!state.axAgentPhaseOver) this.enterAxExecution(runnerAbortController); });
      preparedTask = axSnapshot.task;
      state.reviewViewSnapshot = axSnapshot.snapshot;
      state.axAgentInputs = axSnapshot.agentInputs;
      state.axCarriedSessions = { files: new Map(), latest: undefined };
    } else if (snapshotRun) {
      // M8c-2 / M8d-3: a snapshot handler names the commits it reads besides its head.
      const prepared = await this.prepareSnapshotTask(runningTask, runOwner, {
        requiredShas: async () => (await agentHandler?.snapshotShas?.(runningTask, this.preparation.taskHandlers!.ports)) ?? [],
      });
      preparedTask = prepared.task;
      state.reviewViewSnapshot = prepared.snapshot;
    } else if (admitted.ax && agentHandler?.workspace === "platform") {
      if (!admitted.ax.prepareProjectInputs) throw new Error("AX 项目任务没有可用的可信工作区");
      projectInputs = await admitted.ax.prepareProjectInputs({
        task: runningTask, runOwner, signal: runnerAbortController.signal,
        redactor: state.persistRedactor,
        beforeExecution: () => { if (!state.axAgentPhaseOver) this.enterAxExecution(runnerAbortController); },
      });
      preparedTask = await this.ensureTaskRunnableForRunner(runningTask, runOwner);
    } else if (axAskRecovery) {
      preparedTask = runningTask;
    } else {
      preparedTask = await this.prepareTask(
        runningTask,
        runOwner,
        credentialScopeOutcome?.kind === "allowed" ? credentialScopeOutcome.resolution : undefined,
        runnerAbortController.signal,
        credentialScopeOutcome?.kind === "allowed" ? credentialScopeOutcome.admittedCredential : undefined,
        (close) => { state.closeRetainedCredential = close; },
      );
    }
    if (this.axLoaded) runnerAbortController.signal.throwIfAborted();
    if (!admitted.substrateReview && !state.releaseWorkspace && preparedTask.workspacePath && !snapshotRun) {
      const workspacePath = preparedTask.workspacePath;
      state.releaseWorkspace = tryAcquireWorkspaceLease(workspacePath, holder);
      if (!state.releaseWorkspace) {
        await this.deferForBusyWorkspace(preparedTask, runOwner, workspacePath, "after-prepare");
        return undefined;
      }
      await this.workspaceLeasesAcquired(preparedTask, "after-prepare");
    }
    let runnableTask = await this.ensureTaskRunnableForRunner(preparedTask, runOwner);
    // H4: a registered agent task handler builds its input here; the inline module branches below are for the rest.
    let moduleState: unknown;
    let projectInputPath: string | undefined;
    const nativeViewComparison = Boolean(admitted.substrateReview && runnableTask.trigger === "MR_REVIEW_VIEW_COMPARE");
    const viewExplanation = nativeViewComparison ? captureNativeViewExplanation(runnableTask.headSha!) : undefined;
    const nativeViewInputs = admitted.substrateReview && runnableTask.trigger === "MR_REVIEW_VIEW" ? nativeViewInputFiles() : undefined;
    if ((viewExplanation && !agentHandler) || (nativeViewInputs && !agentHandler?.runAgent)) {
      throw new Error("Native view execution requires its ordinary agent task handler");
    }
    if (agentHandler) {
      const ctx = this.agentTaskContext(runnableTask, runOwner, runnerAbortController.signal,
        nativeViewInputs?.writer ?? viewExplanation?.inputs ?? this.runAgentInputs(admitted, state));
      let nativeEvidencePath: string | undefined;
      if (nativeViewComparison || nativeViewInputs) {
        const workspace = this.preparation.workspaceProvider;
        if (!workspace?.prepareVerifiedViewEvidence || !runnableTask.headSha) throw new Error("Native comparison evidence is unavailable");
        const shas = nativeViewInputs ? await agentHandler.snapshotShas?.(runnableTask, this.preparation.taskHandlers!.ports) : undefined;
        const evidence = await workspace.prepareVerifiedViewEvidence(runnableTask.project, runnableTask.headSha, ctx.signal, shas);
        state.moduleRelease = evidence.release;
        nativeEvidencePath = evidence.workspacePath;
        await this.ensureTaskStillRunning(runnableTask.id, "Native comparison evidence lost its claim", runOwner);
      }
      // Phase 2 2.3-5c: on AX the server reads git in its own snapshot; the task's workspace is the agent's sandbox path.
      const prepared = await agentHandler.prepare({
        ...ctx, workspacePath: nativeEvidencePath ?? axSnapshot?.snapshot.path ?? runnableTask.workspacePath,
        ...(nativeEvidencePath ? { trustedBare: true } : {}),
        ...(projectInputs ? { projectInputs } : {}),
      }, this.preparation.taskHandlers!.ports);
      moduleState = prepared.state;
      projectInputPath = prepared.projectInputPath;
      // H5a: the module's scratch directory (or the like), released in finalizeRun whatever the outcome.
      if (prepared.release) {
        const previousRelease = state.moduleRelease;
        state.moduleRelease = async () => {
          try { await prepared.release?.(); }
          finally { await previousRelease?.(); }
        };
      }
      // H5a: prepare may have rewritten the task (a change notice records its scratch directory as the workspace).
      if (prepared.task) runnableTask = prepared.task;
      if (prepared.skipAgent) {
        await this.completeAgentTask(agentHandler, this.agentTaskContext(runnableTask, runOwner, runnerAbortController.signal, this.runAgentInputs(admitted, state)), moduleState, undefined);
        return undefined;
      }
    }
    // §18.8.5 pre-warm: the hover types' dependencies install beside the review, not after it. After
    // prepare: a /review is queued without a head and only gets one when its workspace is checked out.
    if (claimCategory === "automaticReview" || claimCategory === "review") this.reviewHooksStarted(runnableTask);
    if (isApprovedMergeRequestPlanImplementationTask(runnableTask) && !admitted.substrateReview) {
      await this.ensureApprovedMergeRequestPlanFresh(runnableTask, runOwner);
    }
    const substrateIssueContext = admitted.substrateReview &&
      (isIssuePlanTask(runnableTask) || isIssueImplementationTask(runnableTask));
    const savedIssueContext = substrateIssueContext ? await this.store.getLatestGitLabContextSnapshotForTask(runnableTask.id) : undefined;
    const gitLabContextSnapshot = axPublicMrQuestionFromTask(runnableTask) ? undefined
      : savedIssueContext ?? await this.prepareGitLabContext(runnableTask);
    if (substrateIssueContext && gitLabContextSnapshot?.selector !== "issue-plan") {
      throw new Error("Substrate Issue plan requires its saved GitLab context");
    }
    const runnerContextPreparation = admitted.substrateReview ? { task: runnableTask }
      : await this.prepareRunnerContextReuse(runnableTask, runOwner, axSnapshot ? { ax: admitted.ax!, signal: runnerAbortController.signal } : undefined);
    const executionTask = runnerContextPreparation.task;
    const executingTask = await this.store.updateTaskIfStatusAndRunOwner(executionTask.id, "RUNNING", runOwner, {
      workerPhase: "EXECUTING",
      runClaimUntil: new Date(Date.now() + PROCESS_TASK_CLAIM_TIMEOUT_MS).toISOString(),
    });
    if (!executingTask) {
      throw new Error("Task claimed by another worker before runner execution");
    }
    await this.auditLifecycle(
      executingTask,
      "phase_entered",
      "EXECUTING",
      executingTask.command?.kind === "review"
        ? `/review --scope ${executingTask.command.scope}`
        : executingTask.command?.kind ?? executingTask.trigger,
    );
    state.stopRunnerCancellationWatch = this.startRunnerCancellationWatcher(
      runnableTask.id,
      runOwner,
      runnerAbortController,
      () => {
        state.runnerCancellationObserved = true;
        state.acceptRunnerLogs = false;
      },
      admitted.ax,
    );
    this.runnerAborts.set(runnableTask.id, () => {
      state.runnerCancellationObserved = true;
      state.acceptRunnerLogs = false;
      runnerAbortController.abort();
    });
    return {
      runnableTask, gitLabContextSnapshot, runnerContextPreparation, executionTask, axAskRecovery,
      ...(agentHandler ? { moduleState } : {}),
      ...(projectInputPath ? { projectInputPath } : {}),
      ...(viewExplanation ? { viewExplanation: viewExplanation.read() } : {}),
      ...(nativeViewInputs ? { nativeViewInputs } : {}),
      ...(projectReferenceInput ? { projectReferenceInput } : {}),
    };
  }

  private async executeSubstrateReview(state: TaskRunState, admitted: AdmittedTask, prepared: PreparedRun, signal: AbortSignal): Promise<number> {
    const { runOwner, substrateReview, credentialScopeOutcome } = admitted;
    let task = prepared.executionTask;
    const selected = credentialScopeOutcome?.kind === "allowed" ? credentialScopeOutcome.resolution : undefined;
    const isNativePlan = substrateReview?.requiresPlan?.(task);
    const directWrite = isNativeDirectMr(task) || task.trigger === "ISSUE_PLANNED_IMPLEMENTATION";
    const approvedMr = task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || isNativeDirectMr(task);
    const approvedIssue = isIssueImplementationTask(task);
    const hasIntegrationEnvironment = Object.keys(this.config.integrationParams ?? {}).length > 0;
    substrateReview?.assertPlanPrerequisites?.(task, hasIntegrationEnvironment);
    if (approvedMr && (!substrateReview?.requiresApprovedMrImplementation?.(task) || !substrateReview.supports(task) || hasIntegrationEnvironment)) {
      throw new Error("Native Substrate MR implementation requires matching approval, direct source and supported execution context");
    }
    if (approvedIssue && (!substrateReview?.requiresApprovedIssueImplementation?.(task)
      || !substrateReview.supports(task) || hasIntegrationEnvironment)) {
      throw new Error("Native Substrate Issue implementation requires matching approval and supported execution context");
    }
    const rebase = task.trigger === "CI_REBASE";
    if (rebase && (!substrateReview?.requiresRebase?.(task) || !substrateReview.supports(task))) {
      throw new Error("Native rebase requires a pinned same-project target");
    }
    const identity = rebase ? resolveTaskGitIdentity(task, {
      name: this.config.agentGitUserName, email: this.config.agentGitUserEmail,
    }) : undefined;
    const gateway = substrateReview?.modelProviderFor?.(task) ?? substrateReview?.modelProvider;
    const needsCredential = gateway === "codex-native-oauth" || gateway === "claude-apikey";
    if (needsCredential) {
      task = await this.pinSubstrateReviewModel(task, runOwner, gateway, selected);
      prepared.executionTask = task;
    } else if (selected || retainedCredentialIdForTask(task) || await this.preparation.resolveCredentialAttribution?.(task)) {
      throw new Error("Substrate fixture review cannot replace a task's selected model credential");
    }
    if (prepared.nativeViewInputs) return this.executeSubstrateViewGeneration(task, state, admitted, prepared, signal);
    if (prepared.viewExplanation && state.persistRedactor.redact(prepared.viewExplanation.text) !== prepared.viewExplanation.text) {
      throw new Error("Native comparison input contains credentials");
    }
    let publicAnswerPrompt: string | undefined;
    if (task.trigger === "SESSION_ASK") {
      const pin = axPublicMrQuestionFromTask(task);
      if (!pin || pin.liveSelection || gateway !== "codex-native-oauth" || task.command?.kind !== "ask"
        || pin.credentialId !== providerResolvedFromTask(task)?.credentialId || !await this.axAskScopeCurrent(task, runOwner)) {
        throw new Error("Substrate 公开问答的评论、授权或凭证已变更");
      }
      const published = await this.prepareAxAskPublishedReview(task, signal, pin.reviewTaskId);
      const recorded = axPublicMrQuestionEvidenceHash(task);
      if (!published || (recorded && recorded !== published.fingerprint)) throw new Error("公开评审或此前答复已变更");
      const context = await this.loadAxAskContext(task, runOwner, signal);
      publicAnswerPrompt = buildReviewQuestionPrompt(task.command.message, context, published.text, published.previousAnswer);
      if (state.persistRedactor.redact(publicAnswerPrompt) !== publicAnswerPrompt) throw new Error("公开问答中包含敏感信息");
      if (!recorded) {
        const pinned = await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner,
          key: AX_PUBLIC_MR_QUESTION_EVIDENCE_KEY, value: published.fingerprint });
        if (!pinned) throw new Error("公开问答在绑定评审意见前失去了任务所有权");
        prepared.executionTask = task = pinned;
      }
    }
    const isRevision = task.trigger === "MR_FIX_PLAN_REVISED" || task.trigger === "ISSUE_PLAN_REVISED";
    const reuse = isRevision ? runnerContextReuseFromPayload(task.payload) : undefined;
    let skillPackages: ResolvedTaskSkills["packages"] = [];
    const result = await substrateReview!.dispatch(task, runOwner, async () => {
      if (publicAnswerPrompt !== undefined) return publicAnswerPrompt;
      // A slash command can be the first event for an MR. The dispatcher has now
      // verified the GitLab head. Native tasks skip the retained workspace step
      // that normally establishes this row for approval and publication.
      if (task.mergeRequest && task.headSha && task.generation === 1 &&
          (task.trigger === "SLASH_REVIEW" || isMergeRequestPlanTask(task) || taskWritesToRepo(task))) {
        await this.store.upsertMergeRequestLifecycle({
          projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid,
          generation: task.generation, headSha: task.headSha, status: "OPEN",
          containerId: "", workspacePath: "", onlyIfMissing: true,
        });
      }
      if (rebase) return "Rebase the frozen source onto the frozen target using Git.";
      // Change notices use the signed project input only, as in the ordinary workspace path.
      const notice = task.trigger === "PROFILE_CHANGE_NOTICE" || task.trigger === "PROFILE_HARVEST";
      if (notice) await this.store.setSkills(task.id, []);
      const resolved = notice ? undefined : await this.refreshSkills(task);
      skillPackages = resolved?.packages ?? [];
      if ((skillPackages.length && !substrateReview?.skillStore)
        || this.unavailableRoleSkills.has(task.id) || hasIntegrationEnvironment) {
        throw new Error("Substrate review trial cannot supply this task's skill packages or integration environment");
      }
      const approved = !directWrite && (approvedMr || approvedIssue) ? await loadSubstrateApprovedImplementation(this.store, task.id, runOwner) : undefined;
      const { projectPrompt } = await this.store.getProjectSettings(task.project.id);
      const contributions = await this.reviewPromptContext(task);
      const profile = contributions.find(item => item.slot === "conventions");
      const contextReuse = reuse && { ...reuse, previous: await this.resolvePlanRevisionContext(reuse, task, true) };
      const updated = task.trigger === "MR_UPDATED_REVIEW";
      const incrementalReview = updated ? await this.incrementalReviewFor(task, runOwner, signal, undefined, true) : undefined;
      const reviewAutoResolve = updated ? await this.reviewAutoResolveFor(task, runOwner) : undefined;
      const { prompt, composition, blockTexts } = buildPromptWithComposition(task, resolved?.snapshots ?? [], prepared.gitLabContextSnapshot, contextReuse, undefined, [], {
        incrementalReview, reviewAutoResolve, projectInputPath: prepared.projectInputPath,
        playwrightBrowser: substrateReview?.usesPlaywright?.(task) ?? false,
        projectPrompt, modulePrompts: this.modulePrompts(), roleText: this.roleTexts.get(task.id), projectProfile: profile?.text,
        upstreamImpact: contributions.find(item => item.slot === "upstreamImpact")?.text,
        upstreamNotice: contributions.find(item => item.slot === "upstreamNotice")?.text,
        roleSkillText: this.roleSkillTexts.get(task.id),
        nativeApprovedPlanMarkdown: approved?.markdown, nativeDirectWrite: directWrite,
      });
      if (state.persistRedactor.redact(prompt) !== prompt) throw new Error("Substrate review prompt contains credentials");
      await this.persistPromptComposition(task.id, composition, blockTexts, state.persistRedactor);
      return prompt;
    }, async () => {
      const current = await this.ensureTaskRunnableForRunner(task, runOwner);
      if (needsCredential) await this.assertCredentialResolutionStillUsable(task, selected);
      if (publicAnswerPrompt !== undefined && (!await this.axAskScopeCurrent(task, runOwner)
          || axPublicMrQuestionEvidenceHash(current) !== axPublicMrQuestionEvidenceHash(task))) {
        throw new Error("公开问答的评论或授权发生变化");
      }
      return current;
    }, signal, prepared.projectReferenceInput, async () => {
      if (!skillPackages.length) return undefined;
      const { readReviewSkillPackages } = await import("./runtime/substrate/review-skills.ts");
      return readReviewSkillPackages(skillPackages);
    }, identity && { name: identity.name, email: identity.email }, prepared.viewExplanation);
    if (result.status === "failed" && rebase) {
      switch (result.exitCode) {
        case 70: throw new Error("无法安全 rebase: 源分支包含合并提交，请先整理为线性历史。");
        case 71: throw new Error("无法安全 rebase: 无法确认冲突解决方案，请在源分支手动处理后重试。");
        case 72: throw new Error("无法安全 rebase: 重放后的提交数量不匹配，已停止发布。");
        default: throw new Error("无法安全 rebase: 未生成可验证的候选提交，请检查源分支和目标分支后重试。");
      }
    }
    if (result.status === "failed") {
      if (!result.stage && result.exitCode !== undefined) return result.exitCode;
      const { substrateFailureMessage } = await import("./runtime/substrate/review-receipt.ts");
      throw new Error(substrateFailureMessage(result));
    }
    const current = await this.ensureTaskRunnableForCompletion(task, runOwner);
    if (isNativePlan) {
      if (!substrateReview?.requiresPlan?.(current) || current.headSha !== task.headSha
        || current.issue?.iid !== task.issue?.iid || current.mergeRequest?.iid !== task.mergeRequest?.iid
        || current.generation !== task.generation) throw new Error("Native Substrate plan target changed before completion");
      substrateReview.assertPlanPrerequisites?.(current, hasIntegrationEnvironment);
      if (!isDeepStrictEqual(providerResolvedFromTask(task), providerResolvedFromTask(current))) {
        throw new Error("Native Substrate plan model binding changed before completion");
      }
      if (isRevision && !isDeepStrictEqual(reuse, runnerContextReuseFromPayload(current.payload))) {
        throw new Error("Native Substrate plan revision source changed before completion");
      }
      if (reuse?.inheritContext) await this.resolvePlanRevisionContext(reuse, current, true);
    }
    const { substrateAssistantLog, substrateReviewLog } = await import("./runtime/substrate/review-dispatch.ts");
    let message: string;
    if (rebase && result.status === "git-candidate") {
      const workspace = this.preparation.workspaceProvider;
      if (!task.mergeRequest || !workspace?.prepareVerifiedRebaseReferences || !workspace.publishVerifiedRebase) {
        throw new Error("Native rebase publisher is unavailable");
      }
      const refs = frozenRebaseRefs(task);
      if (!refs || result.targetSha !== refs.sourceSha) throw new Error("Native rebase candidate targets another task");
      await publishSubstrateRebaseCandidate(task, runOwner, result.candidate, {
        store: this.store,
        workspace: { prepareVerifiedRebaseReferences: workspace.prepareVerifiedRebaseReferences.bind(workspace),
          publishVerifiedRebase: workspace.publishVerifiedRebase.bind(workspace) },
        authorize: async current => {
          const auth = await this.resolveFinalActorWriteAuthForTask(current);
          if (!auth.ok) return undefined;
          state.actorTokensForRedaction.push(auth.token);
          state.rebuildPersistRedactor();
          return { token: auth.token, username: "oauth2" };
        },
        readCurrentSource: (current, auth, proofSignal) => this.readRebaseSource(current, refs, auth.token, proofSignal),
      }, signal);
      message = substrateAssistantLog(`已完成 rebase: 已发布并确认提交 ${result.candidate.candidateSha}`, task.id);
    } else if (result.status === "git-candidate") {
      if ((!approvedMr && !approvedIssue) || result.targetSha !== task.headSha) {
        throw new Error("Native implementation candidate targets another task");
      }
      if (approvedIssue) {
        const draft = await this.publishNativeApprovedIssue(task, runOwner, result.candidate, state, signal);
        message = substrateAssistantLog(`已修复: 已创建并确认 Draft MR !${draft.iid}`, task.id);
      } else {
        const headSha = await this.publishNativeApprovedMr(task, runOwner, result.candidate, state, signal);
        message = substrateAssistantLog(`已修复: 已发布并确认提交 ${headSha}`, task.id);
      }
    } else if (result.status === "view-round-completed") {
      throw new Error("A native view round requires the review-view orchestrator");
    } else if (result.status === "explained" || result.status === "profile-harvest") {
      if (result.usage) {
        const usage = JSON.stringify({ type: "turn.completed", usage: result.usage });
        if (!(await this.store.getLogs(task.id)).some(log => log.stream === "stdout" && log.message === usage)) {
          await this.store.addLog(task.id, "stdout", usage);
        }
      }
      message = substrateAssistantLog(result.status === "explained" ? result.explanation : result.draft, task.id);
    } else {
      if (approvedMr || approvedIssue || rebase) throw new Error("Native publication requires a signed Git candidate");
      message = result.status === "planned" || result.status === "answered" ? substrateAssistantLog(result.markdown, task.id)
        : result.status === "profile-draft" ? substrateAssistantLog(result.draft, task.id) : substrateReviewLog(result.review, task.id, task.agent);
    }
    if (!(await this.store.getLogs(task.id)).some(log => log.stream === "stdout" && log.message === message)) {
      await this.store.addLog(task.id, "stdout", message);
    }
    return 0;
  }

  private async publishNativeApprovedMr(task: Task, owner: string,
    candidate: import("./runtime/substrate/git-candidate.ts").SubstrateGitCandidate, state: TaskRunState, signal: AbortSignal) {
    const workspace = this.preparation.workspaceProvider;
    if (!task.mergeRequest || !workspace?.prepareVerifiedImplementationReference ||
      !workspace.createVerifiedImplementationCommit || !workspace.publishVerifiedImplementationCommit) {
      throw new Error("Native approved MR publisher is unavailable");
    }
    const { headSha } = await publishSubstrateApprovedMrCandidate(task, owner, candidate, {
      store: this.store,
      workspace: { prepareVerifiedImplementationReference: workspace.prepareVerifiedImplementationReference.bind(workspace),
        createVerifiedImplementationCommit: workspace.createVerifiedImplementationCommit.bind(workspace),
        publishVerifiedImplementationCommit: workspace.publishVerifiedImplementationCommit.bind(workspace) },
      authorize: async current => {
        const auth = await this.resolveFinalActorWriteAuthForTask(current);
        if (!auth.ok) return undefined;
        state.actorTokensForRedaction.push(auth.token);
        state.rebuildPersistRedactor();
        return { token: auth.token, username: "oauth2", name: auth.name, email: auth.email };
      },
      readSource: (current, auth, proofSignal) => this.readAuthorizedDirectMrSource(current, auth.token, proofSignal),
    }, signal);
    return headSha;
  }

  private async publishNativeApprovedIssue(task: Task, owner: string,
    candidate: import("./runtime/substrate/git-candidate.ts").SubstrateGitCandidate, state: TaskRunState, signal: AbortSignal) {
    const workspace = this.preparation.workspaceProvider;
    const freshness = this.preparation.contextProvider;
    if (!task.issue || !workspace?.prepareVerifiedImplementationReference || !workspace.createVerifiedImplementationCommit
      || !workspace.publishVerifiedIssueImplementationCommit || !freshness?.hasNewerRelevantIssueNote) {
      throw new Error("Native approved Issue publisher is unavailable");
    }
    const auth = await this.resolveFinalActorWriteAuthForTask(task, true);
    if (!auth.ok) throw new Error("Native Issue implementation requires the approver's GitLab authorization");
    state.actorTokensForRedaction.push(auth.token);
    state.rebuildPersistRedactor();
    const gitlab = new GitLabClient({ baseUrl: this.config.gitlabUrl, token: auth.token, authType: "bearer" });
    const draft = await publishSubstrateApprovedIssueDraft(task.id, owner, candidate,
      { token: auth.token, username: "oauth2", name: auth.name, email: auth.email }, {
        store: this.store,
        workspace: { prepareVerifiedImplementationReference: workspace.prepareVerifiedImplementationReference.bind(workspace),
          createVerifiedImplementationCommit: workspace.createVerifiedImplementationCommit.bind(workspace),
          publishVerifiedIssueImplementationCommit: workspace.publishVerifiedIssueImplementationCommit.bind(workspace) },
        checkIssue: async (current, _auth, proofSignal) => {
          proofSignal.throwIfAborted();
          const [snapshot, issue, project] = await Promise.all([
            this.store.getLatestGitLabContextSnapshotForTask(current.id),
            gitlab.getIssue(current.project.id, current.issue!.iid),
            gitlab.getProject(current.project.id, proofSignal),
          ]);
          const targetBranch = (current.payload as Record<string, unknown> | undefined)?.substrateIssueBranch;
          if (project.id !== current.project.id || project.path_with_namespace !== current.project.pathWithNamespace ||
            project.default_branch !== targetBranch || issue.iid !== current.issue!.iid || issue.state !== "opened" ||
            snapshot?.selector !== "issue-plan" || !issue.updated_at ||
            (snapshot as IssueContextSnapshot).issue.updatedAt !== issue.updated_at ||
            await freshness.hasNewerRelevantIssueNote!(snapshot as IssueContextSnapshot)) {
            throw new Error("Native Issue context changed before publication");
          }
          proofSignal.throwIfAborted();
        },
        readBranch: async (current, branch, _auth, proofSignal) => {
          proofSignal.throwIfAborted();
          try {
            const result = await gitlab.getRepositoryBranch(current.project.id, branch);
            return result.name === branch ? result.commit?.id : undefined;
          } catch (error) {
            if (error instanceof GitLabRequestError && error.statusCode === 404) return undefined;
            throw error;
          }
        },
        findDraft: scope => gitlab.findIssueImplementationMergeRequest(scope),
        createDraft: input => gitlab.createDraftMergeRequest(input),
        reviewers: current => this.issueImplementationReviewerIds(current),
        annotationUrl: artifact => planReviewUrl(artifact, this.config.publicBaseUrl),
      }, signal);
    await this.store.addLog(task.id, "gitlab", `Draft merge request created: !${draft.iid}${draft.webUrl ? ` ${draft.webUrl}` : ""}`);
    return draft;
  }

  private async executeSubstrateViewGeneration(task: Task, state: TaskRunState, admitted: AdmittedTask,
    prepared: PreparedRun, signal: AbortSignal): Promise<number> {
    const { runOwner, agentHandler, substrateReview, credentialScopeOutcome } = admitted;
    const selected = credentialScopeOutcome?.kind === "allowed" ? credentialScopeOutcome.resolution : undefined;
    const input = prepared.nativeViewInputs!;
    const payload = reviewViewTaskPayloadOf(task.payload);
    const view = payload && await this.store.getReviewView(payload.viewId);
    if (!view || view.viewTaskId !== task.id || !agentHandler?.runAgent || !substrateReview?.dispatchViewRound
      || substrateReview.modelProvider !== "codex-native-oauth") throw new Error("Native view generation scope changed");

    const resolved = await this.refreshSkills(task);
    if ((resolved?.packages.length && !substrateReview.skillStore) || this.unavailableRoleSkills.has(task.id)
      || Object.keys(this.config.integrationParams ?? {}).length) {
      throw new Error("Substrate view generation cannot supply this task's skills or integration environment");
    }
    const { projectPrompt } = await this.store.getProjectSettings(task.project.id);
    const contributions = await this.reviewPromptContext(task);
    const projectProfile = contributions.find(item => item.slot === "conventions")?.text;
    const assertClaim = async () => {
      signal.throwIfAborted();
      const current = await this.ensureTaskRunnableForRunner(task, runOwner);
      await this.assertCredentialResolutionStillUsable(task, selected);
      return current;
    };
    const rounds = nativeViewRoundRunner({
      task: () => task, signal,
      dispatch: (taskView, attempt, roundSignal) => {
        const files = input.files(taskView);
        const serialized = JSON.stringify(files);
        if (state.persistRedactor.redact(serialized) !== serialized) throw new Error("Native view inputs contain credentials");
        return substrateReview.dispatchViewRound!(taskView, runOwner, view.baseSha, { viewId: view.id, attempt, files }, async () => {
          const { prompt, composition, blockTexts } = buildPromptWithComposition(taskView, resolved?.snapshots ?? [], prepared.gitLabContextSnapshot, undefined, undefined, [], {
            projectPrompt, modulePrompts: this.modulePrompts(), roleText: this.roleTexts.get(task.id), projectProfile,
            upstreamImpact: contributions.find(item => item.slot === "upstreamImpact")?.text,
            upstreamNotice: contributions.find(item => item.slot === "upstreamNotice")?.text,
            viewGenerationInputPath: nativeViewInputsPath, roleSkillText: this.roleSkillTexts.get(task.id),
          });
          if (state.persistRedactor.redact(prompt) !== prompt) throw new Error("Native view prompt contains credentials");
          await this.persistPromptComposition(task.id, composition, blockTexts, state.persistRedactor);
          return prompt;
        }, assertClaim, roundSignal, async () => {
          if (!resolved?.packages.length) return undefined;
          const { readReviewSkillPackages } = await import("./runtime/substrate/review-skills.ts");
          return readReviewSkillPackages(resolved.packages);
        });
      },
      publish: async (logs, tokenPhase) => {
        await assertClaim();
        const previous = new Set((await this.store.getLogs(task.id)).filter(log => log.stream === "stdout").map(log => log.message));
        if (!logs.some(log => !previous.has(log.message))) return;
        if (tokenPhase) state.recordRunnerLog("system", tokenUsagePhaseLog(tokenPhase));
        for (const log of logs) if (!previous.has(log.message)) state.recordRunnerLog(log.stream, log.message);
        if (tokenPhase) state.recordRunnerLog("system", tokenUsagePhaseLog(undefined));
        await state.drainRunnerLogs();
      },
      beginRound: async heading => {
        await state.drainRunnerLogs();
        state.recordRunnerLog("system", heading);
        await state.drainRunnerLogs();
        await assertClaim();
      },
      record: message => state.recordRunnerLog("system", message),
      log: async message => { state.recordRunnerLog("system", message); await state.drainRunnerLogs(); },
      drain: state.drainRunnerLogs,
      stopIfCancelled: async () => { await assertClaim(); },
    });
    const result = await agentHandler.runAgent(
      this.agentTaskContext(task, runOwner, signal, input.writer), prepared.moduleState, rounds, this.preparation.taskHandlers!.ports);
    prepared.moduleState = result.state;
    return result.exitCode;
  }

  private async readAuthorizedDirectMrSource(task: Task, token: string, signal?: AbortSignal) {
    const target = task.mergeRequest;
    if (!target) throw new Error("Native publication requires the direct merge request");
    const gitlab = new GitLabClient({ baseUrl: this.config.gitlabUrl, token, authType: "bearer" });
    const mr = await gitlab.getMergeRequest(task.project.id, target.iid, signal);
    if (mr.state !== "opened" || mr.iid !== target.iid || mr.source_project_id !== task.project.id
      || mr.target_project_id !== task.project.id || mr.source_branch !== target.sourceBranch || mr.target_branch !== target.targetBranch) {
      throw new Error("Native publication source no longer matches the original direct merge request");
    }
    const branch = await gitlab.getRepositoryBranch(task.project.id, target.sourceBranch);
    signal?.throwIfAborted();
    if (branch.name !== target.sourceBranch || branch.can_push !== true || !branch.commit?.id) {
      throw new Error("The approver cannot write to the original merge request source branch");
    }
    return branch.commit.id;
  }

  private async pinSubstrateReviewModel(task: Task, runOwner: string, gateway: "codex-native-oauth" | "claude-apikey",
    selected?: CredentialAttributionWithMethod): Promise<Task> {
    const agent = gateway === "claude-apikey" ? "claude" : "codex";
    if (task.agent !== agent) throw new Error("Substrate review model provider is not configured for this agent");
    const prior = providerResolvedFromTask(task);
    if (prior) {
      if (prior.actual !== "custom" || prior.gateway !== gateway || !prior.model || !prior.credentialId) {
        throw new Error("Substrate review cannot change the task's saved model provider");
      }
      return task;
    }
    const method = agent === "claude" ? "apikey" : "oauth";
    if (selected?.method !== method) throw new Error("Substrate review requires a scoped model credential");
    await this.assertCredentialResolutionStillUsable(task, selected);
    const launch = await providerLaunchForResolved(providerConfigInput(this.config, undefined, undefined, { store: this.store }),
      { agent, credentialId: selected.credentialId, method }, launchPreferenceFromTask(this.store, task));
    if (!launch.model || launch.preferenceDegraded) throw new Error("Substrate review could not resolve the task's model");
    const effortPrefix = "model_reasoning_effort=";
    const extraArgs = launch.injection.extraArgs;
    const modelEffort = agent === "codex"
      ? launch.injection.codexConfigOverrides.find(value => value.startsWith(effortPrefix))?.slice(effortPrefix.length)
      : extraArgs.includes("--effort") ? extraArgs[extraArgs.indexOf("--effort") + 1] : undefined;
    const saved = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
      payload: mergeProviderResolvedPayload(task.payload, { provider: "custom", gateway }, {
        model: launch.model, modelEffort, credential: selected, preference: preferenceRecordFromLaunch(launch),
      }),
    });
    if (!saved) throw new Error("Substrate review claim changed before model selection");
    await this.store.addLog(task.id, "system", credentialAttributionLogLine(selected));
    await this.recordCredentialUsedAudit(saved, selected);
    return saved;
  }

  /**
   * consolidation-plan-2026-11「1.3 的 MR 拆分」H3b2: processTaskOwned 的执行段，原样搬来（立即执行函数不动，只换了所在的方法）。
   * agent 运行（单轮、批量轮次、对比轮、原生续跑）、停止取消监视、提升会话、刷日志、AX 状态 note、运行后清扫；返回 runner 的退出码。
   * 执行段会改写的 executionTask 与两个审查视图结果，在 finally 里写回 prepared，抛错时也写回；完成段从 prepared 读。
   * 跨段的可变状态仍是 state 的字段，catch 与 finally 读到的就是这里写进去的值。
   */
  private async executeRun(state: TaskRunState, admitted: AdmittedTask, prepared: PreparedRun, runnerAbortController: AbortController): Promise<number> {
    if (admitted.substrateReview) return this.executeSubstrateReview(state, admitted, prepared, runnerAbortController.signal);
    const { task, runOwner, credentialScopeOutcome } = admitted;
    const { rebuildPersistRedactor, sweepAfterRun, recordRunnerLog, drainRunnerLogs, flushRunnerLogs } = state;
    const { gitLabContextSnapshot, runnerContextPreparation, axAskRecovery } = prepared;
    let { executionTask } = prepared;
    // When a handler drives its own rounds: set by rounds.promoteSession, and by what its runAgent returned.
    let sessionPromoted = false;
    let finalPromotion: "skip" | undefined;
    let releaseHistory: (() => Promise<void>) | undefined;
    try {
      // promote 在 IIFE 之外执行，但目录必须与本次启动实际挂载的那个一致。
      let codexHistoryDir: string | undefined;
      const exitCode = await (async (): Promise<number> => {
        if (executionTask.issue) {
          // Before native execution there is no completed writer to authorize
          // AX cleanup. Preserve preparation if actor preflight fails.
          if (admitted.ax && isIssueImplementationTask(executionTask)) state.preserveIssueWorkspaceOnFailure = true;
          await this.ensureIssuePolicyHooks(executionTask);
        }
        const skills = await this.store.getSkills(executionTask.id);
        // For write tasks the agent pushes/creates MRs itself inside the container;
        // override the injected GITLAB_TOKEN + git identity with the actor's own
        // OAuth token so GitLab attributes the work to them.
        const axRebaseCandidate = Boolean(admitted.ax && executionTask.trigger === "CI_REBASE");
        const containerActorAuth = taskWritesToRepo(executionTask) && !axRebaseCandidate
          ? await this.resolveFinalActorWriteAuthForTask(executionTask)
          : ({ ok: false, reason: "no_actor" } as ActorWriteAuth);
        if (admitted.ax && isIssueImplementationTask(executionTask) && !containerActorAuth.ok) {
          throw new IssuePolicyError("AX issue implementation requires actor write credentials");
        }
        if (admitted.ax && isIssueImplementationTask(executionTask)) state.preserveIssueWorkspaceOnFailure = false;
        // The launch-time token can expire or be retired by a refresh before
        // the agent pushes; the grant env lets the container's askpass fetch
        // the actor's current token instead (git-credential-grant.ts).
        // Only runs whose agent pushes from inside the container need it; issue
        // implementation pushes server-side with the actor's token at that moment.
        const actorGitCredentialEnv = containerActorAuth.ok && runOwner && triggerTraits(executionTask.trigger).pushesFromContainer
          ? this.preparation.userAuth?.gitCredentialEnv?.({
              taskId: executionTask.id,
              gitlabUserId: containerActorAuth.actor.gitlabUserId!,
              runOwner,
            }, executionTask)
          : undefined;
        state.actorTokensForRedaction = containerActorAuth.ok
          ? [containerActorAuth.token, actorGitCredentialEnv?.[GIT_CREDENTIAL_GRANT_ENV]].filter((value): value is string => Boolean(value))
          : [];
        rebuildPersistRedactor();
        if (containerActorAuth.ok && actorGitCredentialEnv) {
          state.stopActorTokenWatch?.();
          state.stopActorTokenWatch = this.watchRotatedActorToken(containerActorAuth.actor.gitlabUserId!, (token) => {
            if (state.actorTokensForRedaction.includes(token)) return;
            state.actorTokensForRedaction = [...state.actorTokensForRedaction, token];
            rebuildPersistRedactor();
          });
        }
        const actorEnvOverride: Record<string, string> = containerActorAuth.ok
          ? {
              GITLAB_TOKEN: containerActorAuth.token,
              // AX agents push through fe-pr inside the sandbox, as the actor.
              ...(admitted.ax ? { GITLAB_FE_PR_TOKEN: containerActorAuth.token,
                GITLAB_FE_PR_TOKEN_NAME: containerActorAuth.actor.username } : {}),
              GIT_AUTHOR_NAME: containerActorAuth.name,
              GIT_AUTHOR_EMAIL: containerActorAuth.email,
              GIT_COMMITTER_NAME: containerActorAuth.name,
              GIT_COMMITTER_EMAIL: containerActorAuth.email,
              ...actorGitCredentialEnv,
            }
          : {};
        let lastPromptComposition: ReturnType<typeof buildPromptWithComposition>["composition"] | undefined;
        let lastPromptBlockTexts: PromptBlockText[] | undefined;
        // The effective provider is resolved
        // once per task start (per-task request from the payload, if any,
        // wins over the console's global selection) and handed to the CLI
        // via env / -c flags. Console switches apply to the NEXT launch; the
        // shared mounted config dirs are never rewritten.
        // The preflight below can refuse the launch (a model id the Copilot
        // catalog does not serve): logged as a system line AND rethrown so the
        // outer handler fails the task with the same actionable message,
        // instead of a container that 400s on every inference call.
        // The PENDING gate already resolved the credential used to admit this
        // exact run. Reuse it for routing and stamping: resolving again can
        // fail or observe a changed binding after the task was admitted. The
        // standalone resolver remains only when this run has no allowed gate
        // outcome (recovery, compatibility or skipped paths).
        //
        // 解析上移到 provider 路由之前：enforce 下路由的唯一依据是这条凭证的
        // method。同一个值随后被盖印块复用，不得再解析第二次——两次解析之间绑定
        // 可能变化，路由与记录就会指向不同的凭证。
        // A sealed AX attempt has already selected its provider. Recovery only
        // observes that request; today's binding/preferences must not restamp it.
        const isAxAsk = Boolean(admitted.ax && executionTask.trigger === "SESSION_ASK");
        const axResumedExecution = isAxAsk ? axAskRecovery !== undefined
          : Boolean(admitted.ax && await hasSealedAxWorkerExecution(admitted.ax, executionTask));
        // phase2 2.8 N4: a sealed provider (Copilot / custom gateway credential row) attempt recovers on the provider path,
        // keeping its recorded route; anything else that is not native still cannot be recovered.
        let sealedProviderRoute: "copilot" | "custom" | undefined;
        if (axResumedExecution) {
          const sealedProvider = providerResolvedFromTask(executionTask);
          if ((await import("./runtime/ax/execution/ax-task-agent.ts")).isAxProviderRoute(sealedProvider)) {
            sealedProviderRoute = sealedProvider.actual;
            state.axRecoveredProviderExecution = true;
          }
          // D-72 MR-4: a sealed route that is neither native nor a credential-bound provider never becomes recoverable.
          else if (sealedProvider?.actual !== "default") {
            throw axRefusal("这个任务原先封存的 AX 执行使用的凭证路由不支持恢复，无法继续。",
              "AX recovery requires its original native provider attribution");
          }
        }
        const credential = axResumedExecution ? undefined : credentialScopeOutcome?.kind === "allowed"
          ? credentialScopeOutcome.resolution
          : await Promise.resolve()
            .then(() => this.preparation.resolveCredentialAttribution?.(executionTask))
            .catch(async (error: unknown) => {
              // 没有门禁结果的恢复/兼容路径：解析抛错不再按「无凭证」继续路由，
              // 也没有 PENDING 重试通道，直接以查询异常失败。原文只进日志。
              await this.store.addLog(executionTask.id, "system", `凭证门禁异常：${messageFromError(error)}`);
              throw new Error(credentialLookupErrorNoRetryMessage());
            });
        const routableCredential = credential && hasMethod(credential) ? credential : undefined;
        const recorded = providerResolvedFromTask(executionTask);
        const controlled = (executionTask.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend;
        const codexNativeOAuthGateway = routableCredential?.method === "oauth" && this.usesCodexNativeOAuthGateway(executionTask);
        if (!axResumedExecution && recorded?.gateway === "codex-native-oauth" &&
            (!codexNativeOAuthGateway || routableCredential.credentialId !== recorded.credentialId)) {
          throw new Error(CODEX_OAUTH_BINDING_CHANGED);
        }
        // 代理令牌的交付方式：四条与 provider 无关的事实先算出「上限」，copilot 分支
        // 内部再与 provider / 令牌是否到手合取。镜像探测只在确实可能走文件交付时才
        // 真的调 docker，native 热路径不多一次 inspect。
        const proxyTokenRetained = Boolean(executionTask.containerId);
        const proxyTokenHostRootConfigured = Boolean(this.config.credentialsRootHost);
        // enforce 下路由的唯一依据已是本次解析出的 method，所以「本次签得出令牌」
        // 也必须同源：盖印快照（copilotCredentialIdForTask）在首次启动时还没写，
        // 只读它会让 enforce 下的 copilot 任务既拿不到任务级令牌，又在没有静态
        // 令牌时被路由函数的前置校验直接拒掉。解析不出 method 时才回落读快照。
        const credentialDelivery = this.preparation.credentialDelivery;
        // phase2 2.8 N7b: the delivery that issues this task's token, by the credential's method (Copilot, custom gateway).
        // Existing controlled sandboxes and sealed native executions retain their launch contract.
        const codexApiKeyGateway = routableCredential?.method === "apikey" && executionTask.agent === "codex"
          && controlled === undefined;
        const claudeApiKeyGateway = routableCredential?.method === "apikey" && executionTask.agent === "claude";
        const deliveredMethod = codexApiKeyGateway ? "codex-apikey" : codexNativeOAuthGateway ? "codex-native-oauth"
          : claudeApiKeyGateway ? "custom" : routableCredential
          ? deliveredMethodOf(routableCredential.method)
          : copilotCredentialIdForTask(executionTask) ? "copilot" as const : undefined;
        const issuingDelivery = !deliveredMethod ? undefined
          : this.preparation.credentialDeliveries ? this.preparation.credentialDeliveries.forMethod(deliveredMethod)
          : deliveredMethod === "copilot" ? credentialDelivery : undefined;
        const taskProxyTokenExpected = Boolean(issuingDelivery);
        // No delivery: no per-task token is expected, so the image is not probed and the capability is "env", as before.
        const proxyTokenCapability = !credentialDelivery ? "env" : credentialDelivery.capability({
          retained: proxyTokenRetained,
          hostRootConfigured: proxyTokenHostRootConfigured,
          // 2.9 R4a: an AX task never probes the local Docker image (on an AX main backend the runner has none to probe).
          imageSupportsTokenFile: proxyTokenHostRootConfigured
            && !proxyTokenRetained
            && taskProxyTokenExpected
            // Only a Copilot token can be delivered as a file.
            && deliveredMethod === "copilot"
            && !admitted.ax
            ? await this.runnerImageSupportsTokenFile(executionTask)
            : false,
        });
        const providerInput = {
          ...providerConfigInput(
            this.config,
            () => this.copilotBearerUsable(),
            () => this.copilotCatalog(routableCredential?.credentialId),
            { store: this.store },
          ),
          // 2.9: a rollout AX run calls back through PUBLIC_BASE_URL (Copilot and gateway proxies alike).
          proxyBaseUrl: codexNativeOAuthGateway && admitted.ax
            ? this.config.publicBaseUrl : runnerCallbackBaseUrl(this.config, executionTask),
          proxyTokenDeliveryCapability: proxyTokenCapability,
          taskProxyTokenExpected,
          loadCustomProvider: (credentialId: string) =>
            loadCustomProvider(this.store, credentialId, parseEncryptionKey(this.config.gitlabUserTokenEncryptionKey)),
        };
        const baseProviderLaunch: ProviderLaunchResult = axResumedExecution
          ? { resolved: { provider: sealedProviderRoute ?? "default" }, injection: { env: {}, codexConfigOverrides: [], extraArgs: [] },
              preferenceResolved: false, preferenceEffective: false }
          : await (routableCredential
          ? providerLaunchForResolved(
            providerInput,
            {
              credentialId: routableCredential.credentialId,
              method: routableCredential.method,
              agent: executionTask.agent,
              ...(routableCredential.modelMapping ? { modelMapping: routableCredential.modelMapping } : {}),
            },
            launchPreferenceFromTask(this.store, executionTask),
          )
          : providerLaunchForAgent(
            providerInput,
            executionTask.agent,
            providerRequestFromTask(executionTask),
            launchPreferenceFromTask(this.store, executionTask),
          )
        ).catch(async (error: unknown) => {
          // 成因（凭证 id、部署配置项名）只进 addLog；errorMessage 会经终态状态
          // 备注贴到 MR，只能带通用文案——与 assertInjectionUnderEnforce 同口径。
          if (error instanceof UnroutableCredentialError || error instanceof CopilotRouteUnavailableError) {
            await this.store.addLog(executionTask.id, "system", `Provider preflight failed: ${error.message}`);
            throw new Error(error.userMessage);
          }
          if (error instanceof ProviderAuthError) {
            await this.store.addLog(executionTask.id, "system", `Provider preflight failed: ${error.message}`);
            throw new Error(error.message);
          }
          throw error;
        });
        const providerLaunch = codexApiKeyGateway && routableCredential
          ? withCodexApiKeyGateway(baseProviderLaunch,
            admitted.ax ? this.config.publicBaseUrl : providerInput.proxyBaseUrl, routableCredential.credentialId)
          : codexNativeOAuthGateway ? withCodexOAuthGateway(baseProviderLaunch,
            providerInput.proxyBaseUrl, routableCredential.credentialId, "codex-native-oauth")
          : claudeApiKeyGateway && routableCredential
            ? withClaudeApiKeyGateway(baseProviderLaunch,
              admitted.ax ? this.config.publicBaseUrl : providerInput.proxyBaseUrl, routableCredential.credentialId)
            : baseProviderLaunch;
        state.credentialSecretsForRedaction = [
          ...state.credentialSecretsForRedaction,
          ...(providerLaunch.redactSecrets ?? []),
        ];
        rebuildPersistRedactor();
        let providerInjection: ProviderInjection = providerLaunch.injection;
        if (providerLaunch.resolved.provider === "copilot") {
          await this.store.addLog(executionTask.id, "system", `Routing ${executionTask.agent} through provider proxy (copilot)`);
        } else if (providerInjection.codexConfigOverrides.length > 0 || providerInjection.extraArgs.length > 0) {
          await this.store.addLog(
            executionTask.id,
            "system",
            `Using model for ${executionTask.agent}: ${formatModelInjectionLog(executionTask.agent, providerLaunch)}`,
          );
        }
        if (providerLaunch.preferenceDegraded) {
          // Not gated on the injection being non-empty: a launch that silently
          // ignored the operator's configured preference is exactly the event
          // the task detail must show, and the server's stdout warning is
          // nowhere the user will look.
          await this.store.addLog(executionTask.id, "system", "运行偏好解析失败，本次按系统默认模型启动");
        }
        if (providerLaunch.resolved.degradedReason) {
          await this.store.addLog(
            executionTask.id,
            "system",
            `Requested copilot, falling back to native credentials: ${providerLaunch.resolved.degradedReason}`,
          );
        }
        // D4: stamp the RESOLVED provider so the task detail can report what
        // actually ran, not what the console happens to be set to now. Guarded
        // by the same status+owner CAS as every other worker payload patch, so
        // a cancellation racing this write cannot resurrect the task.
        // AX recovery keeps the attribution its sealed attempt already stamped.
        if (!axResumedExecution) {
          // Persist the selected native method so the task remains attributable
          // even when its credential binding later changes.
          const nativeMethod = providerLaunch.resolved.provider === "default" && routableCredential
            ? nativeMethodOf(routableCredential.method)
            : undefined;
          const stamped = await this.store.updateTaskIfStatusAndRunOwner(executionTask.id, "RUNNING", runOwner, {
            payload: mergeProviderResolvedPayload(executionTask.payload, providerLaunch.resolved, {
              nativeMethod,
              // A controlled Codex launch on the default provider records the
              // model it is pinned to (runnerControlledBackend is AX-only).
              model: providerLaunch.model ?? (this.config.taskControl && executionTask.agent === "codex"
                && (providerLaunch.resolved.provider === "default" || providerLaunch.resolved.gateway === "codex-native-oauth")
                && (executionTask.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend ? this.config.taskControl.codexModel : undefined),
              credential,
              preference: preferenceRecordFromLaunch(providerLaunch),
            }),
          });
          if (stamped) {
            executionTask = { ...executionTask, payload: stamped.payload };
            // Only after the CAS: a lost race means the task was cancelled or
            // taken over, and claiming a credential for it would be a lie.
            if (credential) {
              await this.store.addLog(executionTask.id, "system", credentialAttributionLogLine(credential));
              // Same condition as the attribution log: the CAS passed and there
              // is an attribution, which together mean this credential really
              // did start a container.
              await this.recordCredentialUsedAudit(executionTask, credential);
            }
          }
        }
        // 盖印之后才解析：providerResolved.credentialId 是本次运行的事实记录，
        // RUNNING 恢复路径也能读到同一个值。
        // PENDING 闸门放行时已预取过这一行（查询抛错在那里按可重试处理）；同一 id
        // 直接复用。只有没有闸门结果的恢复/兼容路径才在这里查库。
        const admittedCredential = credentialScopeOutcome?.kind === "allowed"
          ? credentialScopeOutcome.admittedCredential
          : undefined;
        let resolvedInjection: CredentialInjection | undefined;
        try {
          resolvedInjection = await resolveCredentialInjection({
            config: this.config,
            agent: executionTask.agent,
            credentialId: providerResolvedFromTask(executionTask)?.credentialId,
            codexApiKeyGateway: codexApiKeyGateway || providerResolvedFromTask(executionTask)?.gateway === "codex-apikey",
            codexNativeOAuthGateway: codexNativeOAuthGateway || recorded?.gateway === "codex-native-oauth",
            claudeApiKeyGateway: claudeApiKeyGateway || providerResolvedFromTask(executionTask)?.gateway === "claude-apikey",
            getCredential: (id) => admittedCredential?.id === id
              ? Promise.resolve(admittedCredential.row)
              : this.store.getCredential(id),
          });
        } catch (error) {
          // 查询失败不再回落全局凭证：此处已无重试通道，直接以查询异常失败。
          await this.store.addLog(executionTask.id, "system", `凭证注入查询异常：${messageFromError(error)}`);
          throw new Error(credentialLookupErrorNoRetryMessage());
        }
        const injection = await this.requireInjection(executionTask.id, resolvedInjection, providerLaunch.resolved.provider, Boolean(admitted.ax));
        // 2.9 R4a: for the first rollout round each listed project's AX tasks are meant to use a native OAuth credential bound
        // to that project alone (consolidation-plan-2026-11 2.9, user decision). A Docker task may refresh a shared OAuth
        // credential without the AX lock, so a group-, system- or explicitly-bound one can be rotated under the AX sandbox.
        // Only warn: the run goes on as before. Written once the injection check above passed (debt-list D-55): a task with no
        // binding is refused there, so it never runs on the deployment's own native login and gets no warning.
        const rolloutWarning = admitted.ax && !this.preparation.ax && !axResumedExecution
          ? axRolloutCredentialWarning({ agent: executionTask.agent, provider: providerLaunch.resolved.provider, credential })
          : undefined;
        if (rolloutWarning) await this.store.addLog(executionTask.id, "system", rolloutWarning);
        // 字段存在 = 已接线：hostDir 为空（copilot / 目录缺失）必须零凭证挂载，
        // 而不是回落全局目录。
        const credentialInjection = { hostDir: injection.hostDir };
        // Read AFTER injection resolution, because which directory the
        // container got decides which directory holds the tokens it will use.
        state.credentialRedactionSources = credentialTokenSourceDirs(executionTask.agent, injection);
        state.credentialSecretsForRedaction = [
          ...state.credentialSecretsForRedaction,
          ...await readCredentialSecrets(
            state.credentialRedactionSources,
            (message) => {
              if (admitted.ax) recordRunnerLog("system", message);
              else void this.store.addLog(executionTask.id, "system", message).catch(() => undefined);
            },
          ),
        ];
        rebuildPersistRedactor();
        const inheritedHistory = runnerContextPreparation.gatewayHistory;
        const codexGateway = providerLaunch.resolved.gateway;
        if (inheritedHistory && (!codexGateway || inheritedHistory.credentialId !== injection.credentialId)) {
          await inheritedHistory.pin.release({ kind: "stopped" }).catch(() => undefined);
          throw new Error("Codex gateway history credential changed before launch");
        }
        const gatewayHistory = codexGateway && !admitted.ax
          ? inheritedHistory?.pin ?? await this.preparation.codexGatewayHistory?.prepare(injection.credentialId, { taskId: executionTask.id }) : undefined;
        const historyMount = gatewayHistory && codexGatewayHistoryMount(this.config, gatewayHistory.sessionsHostPath);
        if (gatewayHistory) releaseHistory = () => gatewayHistory.release({ kind: "stopped" });
        codexHistoryDir = gatewayHistory?.home ?? codexHistoryDirForRun(injection);
        // 条件是「credentialId 已盖印」：无闸门结果的未接线路径该字段可能为空，整段不执行。
        // native 任务不经代理，给它签令牌只会留下永不使用的行。
        const proxyCredentialId = providerResolvedFromTask(executionTask)?.credentialId;
        // Not on AX recovery (phase2 2.8 N4): the sealed execution already carries its token, and issuing rotates (revokes)
        // the Task's older tokens, the one that execution is using among them.
        const gatewayRoute = providerLaunch.resolved.provider === "copilot" || providerLaunch.resolved.provider === "custom";
        const tokenKind = codexApiKeyGateway ? "Codex API key gateway" : codexNativeOAuthGateway ? "Codex OAuth gateway"
          : claudeApiKeyGateway ? "Claude API key gateway"
          : providerLaunch.resolved.provider === "custom" ? "custom gateway" : "Copilot";
        if (proxyCredentialId && gatewayRoute && issuingDelivery && !axResumedExecution) {
          try {
            state.issuedProxyToken = await issuingDelivery.issue({
              taskId: executionTask.id,
              credentialId: proxyCredentialId,
              ...(executionTask.containerId ? { containerId: executionTask.containerId } : {}),
            });
            // 明文进本轮 secret 集合，persistRedactor 与后置 sweep 两条路径同时覆盖它。
            state.credentialSecretsForRedaction = [...state.credentialSecretsForRedaction, state.issuedProxyToken.token];
            rebuildPersistRedactor();
            await this.store.addLog(executionTask.id, "system", `Issued per-task ${tokenKind} proxy token`);
          } catch (error) {
            await this.store.addLog(
              executionTask.id,
              "system",
              `Per-task ${tokenKind} proxy token issue failed: ${messageFromError(error)}`,
            );
          }
        }
        // Resolve token delivery after issuing so a failed write can still use the issued token in env.
        const proxyTokenEnvKey = providerInjection.proxyTokenEnvKey;
        let proxyTokenEnv: Record<string, string> = {};
        let proxyTokenEnvKeysToDrop: string[] = [];
        if (proxyTokenEnvKey) {
          // phase2 2.8 N7b: a custom gateway has no fallback. The gateway does not take the deployment's static Copilot
          // token, and the real key must not reach the runner (2.8 N7 decision, 2026-12-01): the task fails here instead.
          if (providerLaunch.resolved.provider === "custom" && !state.issuedProxyToken) {
            // Nothing was sealed for this attempt. A prepared AX sandbox alone must not retain the failed task.
            const failure = codexApiKeyGateway ? "Codex API Key 网关代理令牌签发失败，本次任务未启动，请稍后重试"
              : codexNativeOAuthGateway ? "Codex OAuth 网关代理令牌签发失败，本次任务未启动，请稍后重试"
              : claudeApiKeyGateway ? "Claude API Key 网关代理令牌签发失败，本次任务未启动，请稍后重试"
                : CUSTOM_GATEWAY_TOKEN_FAILED;
            if (admitted.ax) throw new AxDeterministicRefusalError(failure);
            throw new Error(failure);
          }
          if (providerLaunch.resolved.provider === "copilot" && proxyCredentialId && !state.issuedProxyToken) {
            const failure = "Copilot 代理令牌签发失败，本次任务未启动，请稍后重试";
            if (admitted.ax) throw new AxDeterministicRefusalError(failure);
            throw new Error(failure);
          }
          // A launch without a scoped credential may still use the legacy route.
          const token = state.issuedProxyToken?.token ?? legacyCopilotProxyToken(this.config);
          const tokenDelivery = issuingDelivery ?? credentialDelivery;
          const delivery = !tokenDelivery ? "env" : tokenDelivery.deliveryFor({
            capability: proxyTokenCapability,
            tokenAvailable: Boolean(state.issuedProxyToken),
          });
          if (delivery === "file") {
            try {
              // "file" is only ever chosen with a delivery and an issued token.
              const handle = await tokenDelivery!.writeTokenFile(executionTask.id, state.issuedProxyToken!.token);
              state.proxyTokenFileHost = handle.hostPath;
              state.cleanupProxyTokenFile = handle.cleanup;
            } catch (error) {
              await this.store.addLog(
                executionTask.id,
                "system",
                `Proxy token file write failed, falling back to env injection: ${messageFromError(error)}`,
              );
            }
          }
          if (!state.proxyTokenFileHost) {
            // injection 可能已经带上了两个路径 env（预期签得出但实际回退）。留着它们
            // 会让容器同时看到「指向不存在文件的路径」和明文令牌，违反 entrypoint
            // 契约「路径 env 存在 ⟺ 文件已落盘」。
            proxyTokenEnvKeysToDrop = [PROXY_TOKEN_FILE_ENV, PROXY_TOKEN_ENV_NAME_ENV];
            if (token) {
              proxyTokenEnv = { [proxyTokenEnvKey]: token };
            } else {
              // 既无每任务令牌（签发抖动失败）也无部署级静态令牌：一次 DB 抖动不该把
              // 「任务照跑」升级成「任务 FAILED」。按 native 降级，盖印的 copilot 选路
              // 结果保持不变（它记录的是选路，与实际 env 的差异由这条日志说明）。
              // 重算而不是置空：native 分支会产出分层运行偏好的 `--model` /
              // codexConfigOverrides，置空等于把本部署配置的模型悄悄换成 CLI 默认值。
              // `provider: "default"` 让 resolveProviderForLaunch 立即返回，不会重跑
              // Copilot 预检（bearer 交换 / 目录检查）。
              const nativeLaunch = await providerLaunchForAgent(
                providerConfigInput(
                  this.config,
                  () => this.copilotBearerUsable(),
                  () => this.copilotCatalog(),
                  { store: this.store },
                ),
                executionTask.agent,
                { ...providerRequestFromTask(executionTask), provider: "default" },
                launchPreferenceFromTask(this.store, executionTask),
              ).catch(() => undefined);
              await this.store.addLog(
                executionTask.id,
                "system",
                nativeLaunch
                  ? "Copilot proxy token unavailable (issuance failed and no static token); falling back to native provider"
                  : "Copilot proxy token unavailable (issuance failed and no static token); falling back to native provider with CLI default model",
              );
              providerInjection = nativeLaunch?.injection ?? { env: {}, codexConfigOverrides: [], extraArgs: [] };
              proxyTokenEnvKeysToDrop = [...proxyTokenEnvKeysToDrop, proxyTokenEnvKey, "ANTHROPIC_BASE_URL"];
            }
          }
        }
        // AX: skills and capability files travel as private execution files of the sandbox.
        const ax = admitted.ax;
        const browserPolicy = this.config.playwrightBrowser;
        const allowedOrigins = browserPolicy?.projectOrigins[String(executionTask.project.id)];
        const browserGateway = providerResolvedFromTask(executionTask)?.gateway;
        let playwrightBrowser: BatchExecutionOptions["playwrightBrowser"];
        if (!executionTask.containerId && executionTask.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION") {
          if (!ax) {
            playwrightBrowser = this.preparation.dockerPlaywrightBrowser?.(executionTask) ??
              (browserPolicy && allowedOrigins && this.config.browserArtifactRoot && usesDockerPlaywright(this.config, executionTask) ? {
                origins: allowedOrigins, proxyUrl: browserPolicy.proxyUrl, dockerRelay: true as const,
                chromiumSandbox: false,
                ...(gitlabUserAuthConfigured(this.config) ? { preview: true as const } : {}),
              } : undefined);
          } else if (!(executionTask.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend &&
              (providerLaunch.resolved.provider === "default" || browserGateway === "claude-apikey" || browserGateway === "codex-native-oauth")) {
            playwrightBrowser = browserPolicy && allowedOrigins && this.config.browserArtifactRoot ? {
              origins: allowedOrigins, proxyUrl: browserPolicy.proxyUrl, chromiumSandbox: false, preview: true as const,
            } : undefined;
          }
        }
        // Phase 2 2.3-1: the private files live under one execution's home, so each AX stage (a round of a handler
        // that drives its own rounds) gets its own copy; the task's single run stays the "initial" stage.
        const resumeAxAsk = axAskRecovery !== undefined;
        const freshAxAsk = isAxAsk && !resumeAxAsk;
        let axAskEvidencePrompt: string | undefined;
        if (freshAxAsk) {
          const provenance = providerResolvedFromTask(executionTask);
          const usesOAuth = provenance?.gateway === "codex-native-oauth" ||
            (provenance?.actual === "default" && provenance.nativeMethod === "oauth");
          if (executionTask.command?.kind !== "ask" || !usesOAuth) {
            throw new AxDeterministicRefusalError("AX 公开问答需要 Codex OAuth");
          }
          const pin = axPublicMrQuestionFromTask(executionTask);
          if (!pin || provenance?.credentialId !== pin.credentialId) {
            throw new AxDeterministicRefusalError("AX 公开问答缺少原始评论或凭证绑定");
          }
          const published = await this.prepareAxAskPublishedReview(executionTask, runnerAbortController.signal, pin.reviewTaskId);
          const recorded = axPublicMrQuestionEvidenceHash(executionTask);
          if (!published || (recorded && recorded !== published.fingerprint)) {
            throw new AxDeterministicRefusalError("无法确认此前的公开评审或答复，请重新评审当前提交后提问");
          }
          if (!recorded) {
            const pinned = await this.store.setTaskPayloadKeyIfStatus({
              id: executionTask.id, status: "RUNNING", runOwner,
              key: AX_PUBLIC_MR_QUESTION_EVIDENCE_KEY, value: published.fingerprint,
            });
            if (!pinned) throw new AxDeterministicRefusalError("AX 公开问答在绑定评审意见前失去了任务所有权");
            executionTask = pinned;
          }
          const context = await this.loadAxAskContext(executionTask, runOwner, runnerAbortController.signal);
          if (executionTask.command?.kind !== "ask") throw new AxDeterministicRefusalError("AX 公开问答的原始命令已变更");
          axAskEvidencePrompt = buildReviewQuestionPrompt(executionTask.command.message, context, published.text, published.previousAnswer);
        }
        const axFilesFor = ax ? (stage: string) => ax.prepareTaskFiles({
          taskId: executionTask.id, stage, skills,
        }) : undefined;
        const axInitialFiles = !isAxAsk ? await axFilesFor?.("initial") : undefined;
        // Phase 2 2.3-6b-3: the first round resumes the review's session from its history file (prepareAxSnapshotResume).
        const axFiles = axInitialFiles && runnerContextPreparation.axResumeFiles
          ? { ...axInitialFiles, privateFiles: [...axInitialFiles.privateFiles, ...runnerContextPreparation.axResumeFiles] } : axInitialFiles;
        // §19.6.2: an MR_UPDATED_REVIEW may review only what changed since the last completed review.
        const incrementalReview = executionTask.trigger === "MR_UPDATED_REVIEW" && !axResumedExecution
          ? await this.incrementalReviewFor(executionTask, runOwner, runnerAbortController.signal, admitted.ax)
          : undefined;
        // Auto-resolve: the bot's open review threads, for the re-review to verify on this head.
        const reviewAutoResolve = executionTask.trigger === "MR_UPDATED_REVIEW" ? await this.reviewAutoResolveFor(executionTask, runOwner) : undefined;
        // project-profile-design §4: decided once per run, so a retried attempt carries the same rules. The modules'
        // prompt context (the profile's rules, upstream impact block and upstream notices) through the review context
        // port since 1.2 P3-3, placed by slot.
        const promptContext = await this.reviewPromptContext(executionTask);
        const profileBlock = promptContext.find((contribution) => contribution.slot === "conventions");
        const profileRecord = profileBlock?.compositionRecord?.key === "profile"
          ? profileBlock.compositionRecord.value as ProfileInjectionRecord : undefined;
        const upstreamImpact = promptContext.find((contribution) => contribution.slot === "upstreamImpact")?.text;
        const upstreamNotice = promptContext.find((contribution) => contribution.slot === "upstreamNotice")?.text;
        const copilotResponses = providerInjection.copilotResponsesPath && state.issuedProxyToken
          ? { path: providerInjection.copilotResponsesPath, token: state.issuedProxyToken.token } : undefined;
        const { projectPrompt } = await this.store.getProjectSettings(executionTask.project.id);
        const buildRunnerOptions = (taskForRun: Task, resumeSessionId?: string, stageFiles: PreparedTaskFiles | undefined = axFiles): BatchExecutionOptions => {
          const env: Record<string, string> = {
            ...runnerEnvForTask(taskForRun, this.config, injection, Boolean(admitted.ax)),
            ...actorEnvOverride,
            ...providerInjection.env,
            ...(historyMount ? { CODEX_HOME: path.posix.dirname(historyMount.destination) } : {}),
            ...stageFiles?.env,
          };
          if (axRebaseCandidate) {
            // CodeGraph setup can leave an untracked index in the rebase workspace.
            env.CODEGRAPH_INSTALL_ENABLED = "0";
            env.CODEGRAPH_INIT_ENABLED = "0";
          }
          for (const key of proxyTokenEnvKeysToDrop) delete env[key];
          if (playwrightBrowser) {
            delete env.SELENIUM_REMOTE_URL;
            delete env.SELENIUM_PREVIEW_URL;
            delete env.SELENIUM_VIDEO_DIR;
            delete env.SELENIUM_OPEN_WAIT_MS;
          }
          Object.assign(env, proxyTokenEnv);
          if (admitted.ax && taskForRun.trigger === "SESSION_ASK" &&
              ["GITLAB_TOKEN", "GITLAB_FE_PR_TOKEN", "GLAB_TOKEN", GIT_CREDENTIAL_GRANT_ENV].some(key => key in env)) {
            throw new AxDeterministicRefusalError("AX /ask 不能向只读问答进程传递 GitLab 凭证");
          }
          const dockerNetwork = !ax && playwrightBrowser && usesDockerPlaywright(this.config, taskForRun)
            ? "none" : this.config.runnerDockerNetwork;
          const isolatedIssue = !ax && (isolatedCodexOAuthIssue(this.config, taskForRun, { dockerNetwork, playwrightBrowser }) ||
            isolatedCodexIssueBinding(taskForRun, { dockerNetwork, playwrightBrowser, env }, copilotResponses));
          const { prompt, composition, blockTexts } = buildPromptWithComposition(
            taskForRun,
            stageFiles?.skills ?? skills,
            gitLabContextSnapshot,
            runnerContextPreparation.contextReuse,
            env,
            [],
            {
              ...(projectPrompt ? { projectPrompt } : {}),
              integrationParamPrefixes: this.config.integrationParamPrefixes ?? [],
              ...(playwrightBrowser ? { playwrightBrowser: true } : {}),
              ...(isolatedIssue ? { approvedIssuePlanFile: dockerApprovedIssuePlanPath } : {}),
              ...(axAskEvidencePrompt !== undefined ? { axAskEvidencePrompt } : {}),
              ...(axRebaseCandidate ? { axRebaseCandidate: true } : {}),
              // Capability modules' prompts (1.3 H7a): the agent task handlers registered for the trigger.
              modulePrompts: this.modulePrompts(),
              ...(prepared.projectInputPath ? { projectInputPath: prepared.projectInputPath } : {}),
              unavailableRoleSkill: this.unavailableRoleSkills.get(taskForRun.id),
              roleText: this.roleTexts.get(taskForRun.id),
              roleSkillText: this.roleSkillTexts.get(taskForRun.id),
              ...(incrementalReview ? { incrementalReview } : {}),
              ...(reviewAutoResolve ? { reviewAutoResolve } : {}),
              ...(profileBlock ? { projectProfile: profileBlock.text } : {}),
              ...(upstreamImpact ? { upstreamImpact } : {}),
              ...(upstreamNotice ? { upstreamNotice } : {}),
            },
          );
          // The record rides on the composition only: promptHash covers the text, which is already in it.
          lastPromptComposition = profileRecord ? { ...composition, profile: profileRecord } : composition;
          lastPromptBlockTexts = blockTexts;
          // Retained MR containers: lifecycle-stable mounts (ignore per-exec mount list on docker exec).
          // Ephemeral runs: task-scoped browser + shared RO caps parent.
          const volumeMounts = ax ? [] : taskForRun.containerId
            ? runnerVolumeMountsForMergeRequestLifecycle(
                taskForRun,
                this.config,
                historyMount ? [historyMount] : [],
                { agent: taskForRun.agent, credentialInjection },
              )
            : runnerVolumeMountsForTask(
                taskForRun,
                this.config,
                historyMount ? [historyMount] : [],
                {
                  agent: taskForRun.agent,
                  credentialInjection,
                  ...(state.proxyTokenFileHost ? { proxyTokenFile: state.proxyTokenFileHost } : {}),
                },
              );
          return {
            taskId: taskForRun.id,
            agent: taskForRun.agent,
            prompt,
            projectPath: taskForRun.project.pathWithNamespace,
            sourceBranch: taskForRun.mergeRequest?.sourceBranch,
            runnerImage: runnerImageForAgent(this.config, taskForRun.agent),
            env,
            executables: runnerExecutables(this.config),
            volumeMounts,
            dockerNetwork,
            ...(playwrightBrowser ? { playwrightBrowser: {
              ...playwrightBrowser,
              recordVideo: playwrightBrowser.recordVideo ?? this.config.browserRecordingEnabled,
            } } : {}),
            containerName: taskForRun.containerId,
            workspaceHostPath: taskForRun.workspacePath,
            workspaceContainerPath: ax ? taskForRun.workspacePath : workspaceContainerPathForTask(taskForRun),
            abortSignal: runnerAbortController.signal,
            ...(resumeSessionId ? { continuation: { kind: "resume", id: resumeSessionId } } : {}),
            commandConfig: providerCommandConfig(providerInjection),
            extraArgs: providerInjection.extraArgs,
          };
        };
        let runnerOptions = buildRunnerOptions(executionTask, runnerContextPreparation.codexResumeSessionId);
        const browserDirectory = runnerOptions.env?.BROWSER_TASK_ARTIFACT_DIR;
        if (playwrightBrowser?.dockerRelay && browserDirectory) {
          // Docker's authorization probe also mounts this directory.
          // Establish the service as its owner before Docker can create it.
          await mkdir(browserDirectory, { recursive: true, mode: 0o700 });
        }
        if (!resumeAxAsk) await this.persistPromptComposition(
          executionTask.id,
          lastPromptComposition,
          lastPromptBlockTexts,
          state.persistRedactor,
        );
        await this.assertCredentialResolutionStillUsable(executionTask, routableCredential);
        // Gateway credentials are selected and delivered above. Codex's `login status`
        // checks its native login store and cannot verify Copilot's Responses bearer.
        // Only skip it when the Copilot injection survived the native fallback path.
        const codexCopilotProxy = runnerOptions.agent === "codex" && providerLaunch.resolved.provider === "copilot"
          && providerInjection.proxyTokenEnvKey !== undefined;
        // AX has no local auth probe container; the sandbox launch checks its own credential.
        if (!ax && providerLaunch.resolved.provider !== "custom" && !codexCopilotProxy) {
          // A disposable Codex OAuth status check only reads the login. Leave setup that
          // writes into CODEX_HOME to the actual agent run.
          const readOnlyCodexStatus = runnerOptions.agent === "codex" && injection.method === "oauth"
            && !runnerOptions.containerName && Boolean(injection.hostDir);
          await this.checkRunnerAuth(
            executionTask,
            {
              taskId: runnerOptions.taskId,
              agent: runnerOptions.agent,
              runnerImage: runnerOptions.runnerImage,
              env: readOnlyCodexStatus
                ? { ...runnerOptions.env, RTK_INIT_ENABLED: "0", CODEGRAPH_INSTALL_ENABLED: "0" }
                : runnerOptions.env,
              executables: runnerOptions.executables,
              volumeMounts: readOnlyCodexStatus
                ? runnerOptions.volumeMounts?.map((mount) => mount.destination === runnerOptions.env?.CODEX_HOME
                  ? { ...mount, readOnly: true } : mount)
                : runnerOptions.volumeMounts,
              dockerNetwork: runnerOptions.dockerNetwork,
              containerName: runnerOptions.containerName,
              workspaceHostPath: runnerOptions.workspaceHostPath,
              workspaceContainerPath: runnerOptions.workspaceContainerPath,
              abortSignal: runnerOptions.abortSignal,
            },
            recordRunnerLog,
          );
        }
        /**
         * `options` / `sink` default to the task's single run; a §17.2
         * parallel group round passes its own options and a buffer.
         * `axStage` (phase 2 2.3-1): the AX stage of a handler's own round and its private files; the single run is "initial".
         * `axOutput` (!658 review): on AX the agent's output reaches the log through the execution's checkpoints, never `sink`;
         * its lines, already persisted and redacted, go here instead: without one, into the round being captured (runMain's
         * `captureLogs`) or nowhere; a handler's round passes its own buffer. They are never persisted again.
         */
        const runAgent = async (
          options: BatchExecutionOptions = runnerOptions,
          sink: (stream: AgentLog["stream"], message: string) => void = recordRunnerLog,
          axStage: { stage: string; files: PreparedTaskFiles; tokenPhase?: string } | undefined = undefined,
          axOutput?: (stream: "stdout" | "stderr", message: string) => void,
        ): Promise<number> => {
          // Only a run whose output is parsed takes it (!662 review): runMain while it captures, or a handler's round. An
          // ordinary AX run (a review, a fix) passes none, so its output is never held.
          // Collected within bounds per stream (runtime/ax/execution/round-output.ts), whichever AX path runs it (native or provider).
          const captured = state.reviewViewRoundLogs;
          const capturedOutput = !axOutput && captured ? new AxRoundOutput() : undefined;
          const roundOutput = axOutput ?? (capturedOutput ? (stream: "stdout" | "stderr", message: string) => capturedOutput.push(stream, message) : undefined);
          await this.ensureTaskRunnableForRunner(executionTask, runOwner);
          if (isAxAsk && !await this.axAskScopeCurrent(executionTask, runOwner)) {
            throw new AxDeterministicRefusalError("AX /ask 的任务所有权或 MR 提交已变化");
          }
          // checkAuth runs in a separate container. Recheck after it as well so
          // an unbind/disable during that probe cannot reach the real runner.
          await this.assertCredentialResolutionStillUsable(executionTask, routableCredential);
          if (ax) {
            this.enterAxExecution(runnerAbortController);
            const existingControl = (executionTask.runnerExecution as (NonNullable<Task["runnerExecution"]> & {
              controlledRuntime?: import("./task-control-types.ts").ControlledRuntimeRecord }) | undefined)?.controlledRuntime;
            const resolved = providerResolvedFromTask(executionTask);
            const controlledOAuth = resolved?.gateway === "codex-native-oauth";
            // Keep the controlled sandbox selected by prepareAxTask when its
            // OAuth credential is delivered through the task gateway.
            const controlledLaunch = existingControl || (this.config.taskControl && executionTask.agent === "codex"
              && (executionTask.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend
              && (resolved?.actual === "default" || controlledOAuth) && injection && ["oauth", "apikey"].includes(injection.method));
            if (controlledLaunch) {
              const { AxAgentExecutionPendingError } = await import("./runtime/ax/execution/ax-task-agent.ts");
              // A controlled launch is one frozen execution; a handler's extra rounds never run through it.
              if (axStage) throw new Error("Controlled AX execution runs a single stage");
              if (!ax.controlled) throw new AxAgentExecutionPendingError(new Error("Controlled AX execution requires its configured backend"));
              const runtime = await ax.controlled.prepare(executionTask, runOwner);
              const savedLaunch = existingControl?.plan.launch ?? ((executionTask.payload as { runnerControlledStop?: unknown } | undefined)?.runnerControlledStop
                ? (await ax.controlled.store.get(executionTask.id))?.launch : undefined);
              const modelBinding = resolveControlledCodexBinding({
                savedLaunch, selectedModel: resolved?.model, configuredModel: this.config.taskControl?.codexModel,
                oauthGateway: controlledOAuth,
              });
              if (!modelBinding) throw new AxAgentExecutionPendingError(new Error("Controlled native model binding is missing"));
              const { taskControlHash, assertTaskControlTaskSnapshot } = await import("./task-control.ts");
              const { ControlledMrProofError } = await import("./task-controlled-writer.ts");
              // Old saved launches remain frozen, including a missing scope.
              const writeScope = savedLaunch ? savedLaunch.writeScope
                : executionTask.mergeRequest && taskWritesToRepo(executionTask) && !axRebaseCandidate
                  ? await this.freezeControlledMrWriterScope(executionTask) : undefined;
              return ax.controlled.run(executionTask, {
                runOwner, options, injection, privateFiles: axFiles?.privateFiles, redactor: state.persistRedactor,
                runtime: { ...runtime, ...modelBinding },
                onFinalizing: () => { this.activeAxControllers.delete(runnerAbortController); },
                writeScope,
                verifyWriterHeadChange: async (state, local) => {
                  const current = await this.ensureTaskRunnableForCompletion(executionTask, runOwner);
                  const record = (current.runnerExecution as typeof current.runnerExecution & { controlledRuntime?: import("./task-control-types.ts").ControlledRuntimeRecord })?.controlledRuntime;
                  if (!state.launch.writeScope || !record || taskControlHash(record.plan.launch) !== state.bindingHash
                    || taskControlHash(current.runnerExecution!.execution) !== taskControlHash(record.plan.execution)) {
                    throw new ControlledMrProofError("Controlled writer head probe changed its original execution");
                  }
                  assertTaskControlTaskSnapshot(current, state, record.plan.execution);
                  await this.assertControlledMrRemote(current, local.finalHeadSha, state.launch.writeScope);
                },
                assertRunnable: async () => { await this.ensureTaskRunnableForRunner(executionTask, runOwner); await this.assertCredentialResolutionStillUsable(executionTask, routableCredential); } });
            }
            const axRun = await ax.startTask({
              task: executionTask, runOwner, stage: axStage?.stage ?? "initial", options, injection,
              privateFiles: (axStage?.files ?? axFiles)?.privateFiles, resumeExecution: axAskRecovery,
              ...(freshAxAsk ? { evidenceOnly: true } : {}),
              tokenPhase: axStage?.tokenPhase, withheldSecrets: providerLaunch.redactSecrets ?? [],
              redactor: state.persistRedactor, onOutput: roundOutput,
              onFinalizing: () => { this.activeAxControllers.delete(runnerAbortController); },
              onBrowserCleanupError: (message) => sink("system", `AX browser recording finalization failed: ${message}`),
            });
            if (capturedOutput && captured) {
              // One by one: a spread of many short chunks would exceed the engine's argument limit (!662 review).
              for (const entry of capturedOutput.entries()) captured.push(entry);
              const notice = capturedOutput.droppedNotice();
              if (notice) sink("system", notice);
            }
            // Phase 2 2.3-6b-4: an AX snapshot task's next round resumes or forks the session this one left.
            if (state.axCarriedSessions && executionTask.agent === "codex") {
              await this.carryAxRoundSession(executionTask.id, axStage?.stage ?? "initial", ax, state.axCarriedSessions, (message) => sink("system", message),
                // Redacted from the history before it goes on to the next round, besides its own sealed launch's values.
                [...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction]);
            }
            return axRun;
          }
          const events = {
            onStdout: (line: string) => sink("stdout", line),
            onStderr: (line: string) => sink("stderr", line),
          };
          const launchTask = executionTask;
          const { id, containerId: containerName, workspacePath, headSha } = launchTask;
          if (!containerName) {
            const ownCredential = this.preparation.ownDockerDisposableCredential;
            const reserveCredential: ExecutePromptOptions["reserveDisposableCredential"] =
              ownCredential && options.agent === "codex" && injection.method === "oauth" && injection.hostDir
                ? (attemptId, engineId) => ownCredential({ credentialId: injection.credentialId, taskId: id, runOwner, attemptId, engineId })
                : undefined;
            return this.dockerTaskRuntime.startTask({ task: launchTask, runOwner, options, events, reserveCredential, copilotResponses });
          }
          const coldReview = launchTask.trigger === "SLASH_REVIEW" && launchTask.agent === "codex" &&
            !admitted.agentHandler?.runAgent && !runnerContextPreparation.codexResumeSessionId && !options.continuation;
          // The initial receipt route only admits an issued Copilot token that
          // stays fixed in this Exec's environment. Its native credentials stay server-side.
          const issuedToken = state.issuedProxyToken?.token;
          const receiptRedactor = coldReview && !launchTask.privateReviewQuestion && !containerActorAuth.ok &&
            providerLaunch.resolved.provider === "copilot" && injection.method === "copilot" &&
            !injection.hostDir && !injection.serverDir && !state.proxyTokenFileHost &&
            issuedToken && options.env?.OPENAI_API_KEY === issuedToken ? state.persistRedactor : undefined;
          return this.dockerTaskRuntime.startTask({ task: launchTask, runOwner, options, events, retained: {
            containerName, bindEngineExec: coldReview,
            ...(state.releaseDockerMrWorkspace && !state.closeRetainedCredential ? {
              onWorkspaceExitProof: (proof: "confirmed" | "unconfirmed") => {
                if (state.dockerWorkspaceExitProof !== "unconfirmed") state.dockerWorkspaceExitProof = proof;
              },
            } : {}),
            ...(receiptRedactor ? {
              receiptRedactor,
              receiptRedaction: {
                secrets: this.taskRedactionSecrets([...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction]),
                patterns: patternRedactionEnabled(this.config),
              },
              detachCaptureOnAbort: () => this.axShuttingDown && !state.runnerCancellationObserved,
            } : {}),
            beforeRetainedDispatch: async ({ containerId, imageId, engine }) => {
              const current = await this.ensureTaskRunnableForRunner(launchTask, runOwner);
              return Boolean(workspacePath && headSha && current.containerId === containerName &&
                current.workspacePath === workspacePath && current.headSha === headSha &&
                await this.store.recordDockerRetainedExecution({ taskId: id, runOwner, containerName,
                  containerId, imageId, workspacePath, headSha, ...engine }));
            },
          } });
        };

        /**
         * One agent run with the current `runnerOptions`, resuming
         * `resumeSessionId` when given. A resume that throws or exits non-zero
         * falls back to a cold start of the same prompt (`taskForRun()` is
         * re-read after the fallback is recorded on the task).
         */
        const runResumable = async (
          taskForRun: () => Task,
          resumeSessionId: string | undefined,
          resumeSessionFilePath: string | undefined,
        ): Promise<{ exitCode: number; resumed: boolean }> => {
          if (!resumeSessionId) {
            return { exitCode: await runAgent(), resumed: false };
          }

          let resumeExitCode: number;
          try {
            resumeExitCode = await runAgent();
          } catch (error) {
            resumeExitCode = -1;
            const failedReason = `codex exec resume ${resumeSessionId} failed: ${messageFromError(error)}`;
            const recorded = await this.recordNativeResumeStatus(
              executionTask,
              runOwner,
              runnerContextPreparation.contextReuse,
              {
                attempted: true,
                succeeded: false,
                sessionId: resumeSessionId,
                failedReason,
                fallbackUsed: true,
              },
            );
            executionTask = recorded.task;
            runnerContextPreparation.contextReuse = recorded.contextReuse;
            await this.store.addLog(executionTask.id, "system", `${NATIVE_RESUME_FALLBACK_PREFIX}: ${failedReason}`);
          }

          if (resumeExitCode === 0) {
            const recorded = await this.recordNativeResumeStatus(
              executionTask,
              runOwner,
              runnerContextPreparation.contextReuse,
              {
                attempted: true,
                succeeded: true,
                sessionId: resumeSessionId,
                fallbackUsed: false,
              },
            );
            executionTask = recorded.task;
            runnerContextPreparation.contextReuse = recorded.contextReuse;
            await this.updateNativeResumeSessionBinding(executionTask, resumeSessionFilePath);
            await this.store.addLog(executionTask.id, "system", `Native Codex resume succeeded: ${resumeSessionId}`);
            // A resumed rollout was promoted (codex-tui/cli) by the task that
            // created it, so `promoteCodexSessionHistory` skips it — the model
            // has to come from the file this run appended to.
            await this.recordCodexRolloutModel(resumeSessionFilePath, recordRunnerLog);
            return { exitCode: 0, resumed: true };
          }

          if (resumeExitCode > 0) {
            const failedReason = `codex exec resume ${resumeSessionId} exited with code ${resumeExitCode}`;
            const recorded = await this.recordNativeResumeStatus(
              executionTask,
              runOwner,
              runnerContextPreparation.contextReuse,
              {
                attempted: true,
                succeeded: false,
                sessionId: resumeSessionId,
                failedReason,
                fallbackUsed: true,
              },
            );
            executionTask = recorded.task;
            runnerContextPreparation.contextReuse = recorded.contextReuse;
            await this.store.addLog(executionTask.id, "system", `${NATIVE_RESUME_FALLBACK_PREFIX}: ${failedReason}`);
          }

          // Phase 2 2.3-6b-3: on AX the cold start is its own execution. The "initial" stage is the resume, which a
          // second run of that stage would only replay; the cold one gets its own private files, without the history.
          const coldStage = ax ? (await import("./runtime/ax/execution/ax-task-agent.ts")).axRoundStage("initial-cold") : undefined;
          const coldFiles = coldStage ? await axFilesFor?.(coldStage) : undefined;
          runnerOptions = buildRunnerOptions(taskForRun(), undefined, coldFiles ?? axFiles);
          await this.persistPromptComposition(
            executionTask.id,
            lastPromptComposition,
            lastPromptBlockTexts,
            state.persistRedactor,
          );
          return { exitCode: await runAgent(runnerOptions, recordRunnerLog, coldStage && coldFiles ? { stage: coldStage, files: coldFiles } : undefined), resumed: false };
        };

        const stopIfCancelled = async (): Promise<void> => {
          if (state.runnerCancellationObserved || runnerAbortController.signal.aborted) {
            throw new Error("Task runner stopped because task is no longer runnable");
          }
          await this.ensureTaskRunnableForRunner(executionTask, runOwner);
        };
        const roundOutcomeOf = (
          exitCode: number,
          logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>,
        ): AgentRoundOutcome => {
          const finalMessage = exitCode === 0 ? finalAssistantMessage(parseAgentTranscript(logs)) : undefined;
          return exitCode !== 0
            ? { ok: false, reason: `Runner exited with code ${exitCode}` }
            : finalMessage
              ? { ok: true, finalMessage }
              : { ok: false, reason: "agent 没有给出最终消息" };
        };
        const failedRoundOutcome = (error: unknown): AgentRoundOutcome => ({
          ok: false,
          reason: this.redactorFor([...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction]).redact(messageFromError(error)),
        });
        const runAgentHandler = admitted.agentHandler?.runAgent ? admitted.agentHandler : undefined;
        if (!runAgentHandler) {
          // Every task whose handler does not drive its own rounds: one run, resuming the task's context session when it has one.
          const run = await runResumable(
            () => executionTask,
            runnerContextPreparation.codexResumeSessionId,
            runnerContextPreparation.codexResumeSessionFilePath,
          );
          return run.exitCode;
        }
        /**
         * consolidation-plan-2026-11「1.2 的 MR 拆分」M8d-1: the round primitives a handler's runAgent drives its rounds on
         * (ports/task-handler.ts AgentRoundRunner). Each one is the closure the review view's rounds used inline before, moved
         * here as is; the rounds themselves (sessions, promotion, the order of logs and cancellation checks) are the
         * handler's (the review view's: modules/review-view/rounds.ts runReviewViewRounds, since M8d-3 through its handler).
         */
        const rounds: AgentRoundRunner = {
          task: () => executionTask,
          get resumeSessionId() {
            return runnerContextPreparation.codexResumeSessionId;
          },
          get aborted() {
            return runnerAbortController.signal.aborted;
          },
          // The single round's runResumable call, and the plan round's (inside its try).
          // The plan round's two lines before its try: rebuild the runner options for the plan, persist the prompt composition.
          rebuildMain: async (taskView) => {
            runnerOptions = buildRunnerOptions(taskView, runnerContextPreparation.codexResumeSessionId);
            await this.persistPromptComposition(executionTask.id, lastPromptComposition, lastPromptBlockTexts, state.persistRedactor);
          },
          // The two overloads share this body; only a capturing round returns its lines and outcome (!575 review).
          runMain: (async ({ taskView, captureLogs, whileCapturing }: AgentMainRoundInput & { captureLogs: boolean }) => {
            const logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">> = [];
            if (captureLogs) state.reviewViewRoundLogs = logs;
            try {
              const run = await runResumable(
                taskView,
                runnerContextPreparation.codexResumeSessionId,
                runnerContextPreparation.codexResumeSessionFilePath,
              );
              await whileCapturing?.(run);
              return captureLogs ? { ...run, logs, outcome: roundOutcomeOf(run.exitCode, logs) } : run;
            } finally {
              if (captureLogs) state.reviewViewRoundLogs = undefined;
            }
          }) as AgentRoundRunner["runMain"],
          // The group round's attempt and the comparison round's runRound: options, held output, one block in the log.
          runRound: async ({ taskView, attempt, session, tokenPhase, parallel }) => {
            // Phase 2 2.3-1: on AX each try of a round is its own execution, named by the attempt the module gives (the
            // round's own identity, never the call order), so a reclaimed run restores each try's own result.
            const axStage = ax ? (await import("./runtime/ax/execution/ax-task-agent.ts")).axRoundStage(attempt) : undefined;
            // Phase 2 2.3-6b-4: on AX a session lives in the execution that left it; the round gets its carried history file
            // as a private file, and starts cold (said in the log) when there is none.
            const carried = state.axCarriedSessions && session.kind !== "cold" ? state.axCarriedSessions.files.get(session.id) : undefined;
            if (state.axCarriedSessions && session.kind === "fork" && !carried && parallel) {
              // Not run: a round run beside others (the review view's group rounds, rounds.ts) retries a failed fork cold
              // with its cold prompt, so it fails as a failed fork does rather than running a fork prompt in a new
              // session (!650 review). A fork with no such retry (the comparison round) starts cold below.
              const reason = `AX session ${session.id} was not carried to this round`;
              recordRunnerLog("system", `${reason}; the fork is not run`);
              return { outcome: { ok: false, reason }, logs: [], threw: false };
            }
            if (state.axCarriedSessions && session.kind !== "cold" && !carried) {
              // No cold retry of its own (the comparison round, resumed or forked): it runs cold under its prompt.
              recordRunnerLog("system", `AX session ${session.id} was not carried to this round; it starts cold`);
              session = { kind: "cold" };
            }
            const ownFiles = axStage ? await axFilesFor?.(axStage) : axFiles;
            const stageFiles = ownFiles && carried ? { ...ownFiles, privateFiles: [...ownFiles.privateFiles, carried] } : ownFiles;
            const options: BatchExecutionOptions = {
              ...buildRunnerOptions(taskView, session.kind === "resume" ? session.id : undefined, stageFiles),
              ...(session.kind === "fork" ? { continuation: { kind: "fork", id: session.id } } : {}),
              ...(parallel
                ? { executionId: parallel.executionId, abortSignal: AbortSignal.any([runnerAbortController.signal, parallel.signal]) }
                : {}),
            };
            await this.persistPromptComposition(executionTask.id, lastPromptComposition, lastPromptBlockTexts, state.persistRedactor);
            const held: Array<{ stream: AgentLog["stream"]; message: string }> = [];
            // On AX the round's output is already in the log (the execution's checkpoints): kept apart, within bounds per
            // stream (runtime/ax/execution/round-output.ts), never persisted again.
            const axHeld = admitted.ax ? new AxRoundOutput() : undefined;
            let exitCode: number | undefined;
            let runError: unknown;
            // Before the try as well (runAgent enters again): a round stopped for the shutdown throws out of the round, so
            // the run detaches for it instead of going on with a failed round.
            if (ax) this.enterAxExecution(runnerAbortController);
            try {
              exitCode = await runAgent(options, (stream, message) => {
                held.push({ stream, message });
              }, axStage && stageFiles ? { stage: axStage, files: stageFiles, tokenPhase } : undefined,
              axHeld ? (stream, message) => axHeld.push(stream, message) : undefined);
            } catch (error) {
              runError = error;
            }
            // Synchronous from here to the last line: the round's output
            // lands in the log as one block, redacted like any runner
            // line. A fork's usage counts on from its parent's.
            const logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">> = [];
            state.reviewViewRoundLogs = logs;
            if (!ax && tokenPhase) recordRunnerLog("system", tokenUsagePhaseLog(tokenPhase));
            const axOutputEntries = axHeld?.entries() ?? [];
            const axNotice = axHeld?.droppedNotice();
            if (axNotice) recordRunnerLog("system", axNotice);
            const forkFrame = !ax && session.kind === "fork"
              ? codexForkFrameForOutput(held.filter((line) => line.stream === "stdout").map((line) => line.message).join(""), session.id)
              : undefined;
            if (forkFrame) recordRunnerLog("stdout", forkFrame);
            for (const line of held) {
              recordRunnerLog(line.stream, line.message);
            }
            for (const entry of axOutputEntries) logs.push(entry);
            if (!ax && tokenPhase) recordRunnerLog("system", tokenUsagePhaseLog(undefined));
            state.reviewViewRoundLogs = undefined;
            const threw = runError !== undefined;
            return { outcome: threw ? failedRoundOutcome(runError) : roundOutcomeOf(exitCode!, logs), logs, threw };
          },
          // The heading every plan / group / comparison round wrote first.
          beginRound: async (heading) => {
            await drainRunnerLogs();
            recordRunnerLog("system", heading);
            await drainRunnerLogs();
            await stopIfCancelled();
          },
          promoteSession: async () => {
            // Phase 2 2.3-6b-4: on AX, the session the last round left (carryAxRoundSession); no host history exists.
            if (state.axCarriedSessions) {
              sessionPromoted = true;
              return state.axCarriedSessions.latest;
            }
            const promoted = await this.promoteCodexSessionHistory(executionTask, recordRunnerLog, codexHistoryDir);
            sessionPromoted = true;
            return promoted?.sessionId;
          },
          record: (message) => {
            recordRunnerLog("system", message);
          },
          log: async (message) => {
            recordRunnerLog("system", message);
            await drainRunnerLogs();
          },
          drain: drainRunnerLogs,
          stopIfCancelled,
          failedOutcome: failedRoundOutcome,
          // Phase 2 2.3-5a: on AX one native credential serves one execution at a time, so a handler's rounds run one by one.
          ...(admitted.ax ? { maxParallelRounds: 1 } : {}),
        };
        // M8d-3: the handler's state comes back from runAgent and goes on to its complete (it is not rewritten in place).
        const agentRun = await runAgentHandler.runAgent!(
          this.agentTaskContext(prepared.runnableTask, runOwner, runnerAbortController.signal, this.runAgentInputs(admitted, state)),
          prepared.moduleState,
          rounds,
          this.preparation.taskHandlers!.ports,
        );
        prepared.moduleState = agentRun.state;
        // M8d-3: what the end-of-run promotion's `!batched` said before.
        finalPromotion = agentRun.finalPromotion;
        return agentRun.exitCode;
      })();
      // Completion/postflight/report must finish naturally: once AX is loaded (main backend or rollout), every task's
      // controller leaves the shutdown abort set here. An AX task's user cancellation still owns the controller and its
      // cancellation watcher; a Docker task's watcher stops, as before.
      if (this.axLoaded) this.activeAxControllers.delete(runnerAbortController);
      state.axAgentPhaseOver = true;
      if (!admitted.ax) {
        void state.stopRunnerCancellationWatch?.();
        state.stopRunnerCancellationWatch = undefined;
      }
      // A batched review view promoted each cold round's session as it went (it skips this one),
      // and a view going on to its comparison round promoted its own before.
      // AX keeps no host-side Codex history to promote.
      if (exitCode === 0 && !admitted.ax && finalPromotion !== "skip" && !sessionPromoted) {
        await this.promoteCodexSessionHistory(
          executionTask,
          recordRunnerLog,
          codexHistoryDir,
        );
      }
      await flushRunnerLogs();
      if (admitted.ax) {
        try { await drainAxStatusNoteWork(this.store, task.id); }
        catch (error) { state.axStatusNoteDrainFailed = true; throw error; }
      }
      // BEFORE anything goes outward. The runner has exited, so this is the
      // first moment a token it refreshed mid-run can be read — and the last
      // moment before the failure hint, the errorMessage and the GitLab note
      // (built from these very logs) turn that text into an external,
      // irreversible write. The `finally` sweep stays as the net for paths
      // that never reach here.
      await sweepAfterRun();
      return exitCode;
    } finally {
      await releaseHistory?.().catch(() => undefined);
      prepared.executionTask = executionTask;
    }
  }

  /**
   * consolidation-plan-2026-11「1.3 的 MR 拆分」H3c: processTaskOwned 的完成段，原样搬来。
   * 非 0 退出（取提示后抛错）、AX 写者核对、对比 / 变更须知 / 画像收集 / 审查视图的完成分派、issue、完成写回、SUPERSEDED / CANCELLED 分支、回写 GitLab。
   * 原来的 `return` 是提前结束完成段，含义不变；抛错由 processTaskOwned 的 catch（failRun）接住，与原来相同。
   */
  private async completeRun(state: TaskRunState, admitted: AdmittedTask, run: Pick<PreparedRun, "runnableTask" | "moduleState">, exitCode: number, runnerAbortController: AbortController): Promise<void> {
    const { task, runOwner } = admitted;
    const { runnerOutputTail, runnerPartialLine, pushRunnerTailLine } = state;
    const { runnableTask } = run;

    if (exitCode !== 0) {
      // The exit code alone says nothing actionable; when the CLI printed a
      // real upstream complaint (a rejected model id, an API error), carry
      // it into errorMessage and the GitLab status note. Redaction happens
      // inside the extractor, BEFORE its length cap: truncating first could
      // cut a token in half, and the catch-block redactor below only matches
      // whole token values.
      for (const stream of ["stdout", "stderr"] as const) {
        pushRunnerTailLine(runnerPartialLine[stream]);
        runnerPartialLine[stream] = "";
      }
      const redact = (text: string) => this.redactorFor([...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction]).redact(text);
      let hint = extractRunnerFailureHint(runnerOutputTail, { redact });
      // AX: a finalized controlled turn that Codex itself failed still proves
      // and releases its MR writer before the failure is reported.
      if (admitted.ax && runnableTask.mergeRequest && taskWritesToRepo(runnableTask)) {
        const latest = await this.ensureTaskRunnableForCompletion(runnableTask, runOwner);
        const controlled = await this.controlledMrWriterState(latest);
        if (controlled && (await import("./task-control.ts")).failedFinalTurn(controlled)) {
          await this.controlledMrPostflightAndRelease(runnableTask, latest, runOwner, controlled, state.persistRedactor, runnerAbortController.signal);
          // The coordinator persists the turn's error frame directly, so it
          // never passed through this Worker's runner output tail.
          hint ??= extractRunnerFailureHint((await this.store.getLogs(task.id))
            .filter(log => log.stream === "stdout").slice(-50).map(log => log.message), { redact });
        }
      }
      throw new Error(`Runner exited with code ${exitCode}${hint ? `: ${hint}` : ""}`);
    }
    // AX MR writers: check the commits the agent made in the sandbox carry the
    // expected attribution before the task completes (no server-side token).
    if (admitted.ax && runnableTask.trigger === "CI_REBASE") {
      await this.publishAxRebase(runnableTask, runOwner, state, runnerAbortController.signal);
    } else if (admitted.ax && runnableTask.mergeRequest && taskWritesToRepo(runnableTask)) {
      const ax = admitted.ax;
      const latest = await this.ensureTaskRunnableForCompletion(runnableTask, runOwner);
      // A controlled writer proves its frozen scope instead (postflight).
      const controlled = await this.controlledMrWriterState(latest);
      if (controlled) (await import("./task-controlled-writer.ts")).controlledMrStop(latest, controlled);
      const result = await operateAxWorkerWorkspace(ax, {
        store: this.store, task: runnableTask, runOwner,
        stage: controlled ? "controlled-fix-postflight" : "fix-attribution",
        redactor: state.persistRedactor, signal: runnerAbortController.signal,
      },
        controlled ? { kind: "controlledMrPostflight", workspacePath: runnableTask.workspacePath!, scope: controlled.launch.writeScope! }
          : { kind: "attribution", workspacePath: runnableTask.workspacePath!, range: `${runnableTask.headSha}..HEAD` });
      if (controlled) {
        if (result.kind !== "controlledMrPostflight") throw new Error("Controlled MR postflight receipt is unavailable");
        await this.confirmControlledMrPostflight(runnableTask, runOwner, controlled, result.value);
      }
    }
    if (admitted.agentHandler) {
      const finalMessage = finalAssistantMessage(parseAgentTranscript(await this.store.getLogs(task.id)));
      await this.completeAgentTask(admitted.agentHandler, this.agentTaskContext(runnableTask, runOwner, runnerAbortController.signal, this.runAgentInputs(admitted, state)), run.moduleState, finalMessage);
      return;
    }
    const completionStatus = "COMPLETED";
    if (runnableTask.mergeRequest && isMergeRequestPlanTask(runnableTask) && this.config.plannotatorExecutable) {
      await this.publishMergeRequestPlanArtifact(runnableTask);
    }
    if (runnableTask.issue && !(admitted.substrateReview && isIssueImplementationTask(runnableTask))) {
      if (isIssueImplementationTask(runnableTask)) {
        state.preserveIssueWorkspaceOnFailure = true;
        await this.finalizeIssueImplementation(runnableTask, runOwner, runnerAbortController.signal);
        state.preserveIssueWorkspaceOnFailure = false;
        await this.discardIssueWorkspaceBeforeWriteback(runnableTask, runOwner, runnerAbortController.signal);
      } else {
        if (isIssuePlanTask(runnableTask)) {
          await this.recordIssuePlanWorkspaceChanges(runnableTask, runOwner, runnerAbortController.signal);
        }
        if (isIssuePlanTask(runnableTask) && this.config.plannotatorExecutable) {
          const freshnessCheckedTask = await this.annotateStaleIssueContext(runnableTask, runOwner);
          if (!hasStaleIssueContextWarning(freshnessCheckedTask)) {
            await this.publishIssuePlanArtifact(freshnessCheckedTask);
          }
        }
        await this.discardIssueWorkspaceBeforeWriteback(runnableTask, runOwner, runnerAbortController.signal);
      }
    }

    await this.ensureTaskRunnableForCompletion(runnableTask, runOwner);
    if (admitted.ax && (runnableTask.mergeRequest || runnableTask.issue)) {
      // Release the AX workspace writer (MR or Issue) held since preparation;
      // a controlled MR writer only against its recorded postflight proof.
      const current = await this.store.getTask(task.id), state = current && await this.controlledMrWriterState(current);
      const writer = state ? await import("./task-controlled-writer.ts") : undefined;
      const postflight = state && writer!.readControlledMrPostflight(current!, state);
      const controlledMr = state && postflight ? writer!.controlledMrWriterReleaseGuard(current!, state, {
        baseSha: state.launch.writeScope!.headSha, sourceProjectId: state.launch.writeScope!.sourceProjectId,
        sourceBranch: state.launch.writeScope!.sourceBranch, finalHeadSha: postflight.finalHeadSha, attributionHash: postflight.attributionHash }) : undefined;
      await admitted.ax.finishWorkspaceWriter({ taskId: task.id, runOwner, controlledMr });
    }
    const completedTask = runnableTask.mergeRequest
      ? await this.finalizeMergeRequestTask(runnableTask, {
          status: "COMPLETED",
          completedAt: new Date().toISOString(),
        }, runOwner)
      : {
          task: await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
            status: completionStatus,
            completedAt: new Date().toISOString(),
            lastReviewedSha: runnableTask.headSha,
            reportStatus: "PENDING",
            reportDecisionAt: new Date().toISOString(),
          }),
          shouldReport: true,
        };
    if (!completedTask.task) {
      throw new Error("Task cancelled before completion was recorded");
    }
    await this.cleanupTerminalBrowserResources(completedTask.task.id);
    if (completedTask.task.status === "SUPERSEDED") {
      await this.store.addLog(task.id, "system", "Task superseded by newer merge request head");
      await this.auditLifecycle(
        task,
        "task_superseded",
        "SUPERSEDED",
        supersededDetail((await this.store.getTask(task.id)) ?? task),
      );
      await this.enqueueFollowUpTask(task.id, completedTask.followUpTaskId);
      await this.scheduleTerminalStatusNoteUpdate(
        completedTask.task.id,
        "SUPERSEDED",
        "Superseded by newer merge request head",
      );
      return;
    }
    if (completedTask.task.status === "CANCELLED") {
      await this.store.addLog(task.id, "system", "Task cancelled: Merge request lifecycle is closed");
      await this.scheduleTerminalStatusNoteUpdate(
        completedTask.task.id,
        "CANCELLED",
        "Merge request lifecycle is closed",
      );
      return;
    }
    let reportableTask = await this.store.getTask(completedTask.task.id);
    if (!reportableTask) {
      return;
    }
    await this.store.addLog(task.id, "system", "Task completed");
    await this.advanceLifecycleHeadAfterPush(reportableTask);
    reportableTask = await this.annotateStaleIssueContext(reportableTask, runOwner);
    if (!completedTask.shouldReport) {
      await this.scheduleSuppressedStatusNoteUpdate(reportableTask, "Report skipped because task was superseded before reporting");
      return;
    }
    if (!(await this.shouldReportSuccess(reportableTask))) {
      return;
    }
    await this.store.updateTaskIfStatusAndRunOwner(reportableTask.id, reportableTask.status, runOwner, {
      workerPhase: "REPORTING",
    });
    await this.auditLifecycle(reportableTask, "phase_entered", "REPORTING", "执行完成，回写 GitLab");
    const logs = await this.agentReportLogs(reportableTask);
    await this.reportSuccessWithRetry(reportableTask, logs, new Date());
  }

  /**
   * consolidation-plan-2026-11「1.3 的 MR 拆分」H3c: processTaskOwned 的 catch 体，原样搬来。
   * 只读运行状态与准入结果；原来的 `return` 是提前结束 catch，含义不变；`throw error`（AX 状态 note 未写完）原样抛回，由 processTaskOwned 的 finally 收尾后继续抛出。
   */
  private async failRun(state: TaskRunState, admitted: AdmittedTask, error: unknown, runnerAbortController: AbortController): Promise<void> {
    const { task, runOwner } = admitted;
    const { sweepAfterRun, flushRunnerLogs } = state;
    await flushRunnerLogs();
    // Same reason as the post-run sweep on the normal path, for the throwing
    // one: idempotent, so if the run already swept this is a no-op.
    await sweepAfterRun();
    // Redacted at the single point the message originates, so every
    // downstream use — the stored errorMessage, the GitLab status note, the
    // system log lines below — is covered by one call. A docker or glab
    // failure quotes the command it ran, and that command carries the token.
    let message = this.redactorFor([...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction])
      .redact(error instanceof Error ? error.message : String(error));
    const currentTask = await this.store.getTask(task.id);
    if (currentTask?.status === "SUPERSEDED") {
      await this.cleanupTerminalBrowserResources(currentTask.id);
      await this.store.addLog(task.id, "system", `Task superseded while runner was executing: ${message}`);
      await this.auditLifecycle(currentTask, "task_superseded", "SUPERSEDED", supersededDetail(currentTask));
      if (currentTask.reportStatus !== "SUPPRESSED") {
        await this.scheduleTerminalStatusNoteUpdate(
          currentTask.id,
          "SUPERSEDED",
          currentTask.errorMessage ?? message,
        );
      }
      return;
    }
    if (currentTask?.status === "CANCELLED") {
      await this.cleanupTerminalBrowserResources(currentTask.id);
      if (currentTask.issue && currentTask.workspacePath && state.preserveIssueWorkspaceOnFailure) {
        await this.recordPreservedIssueWorkspace(currentTask);
      } else if (currentTask.issue && currentTask.workspacePath) {
        await this.discardPreparedIssueWorkspace(currentTask.id, currentTask.workspacePath);
      }
      await this.store.addLog(task.id, "system", `Task cancelled: ${message}`);
      await this.scheduleTerminalStatusNoteUpdate(
        currentTask.id,
        "CANCELLED",
        currentTask.errorMessage ?? message,
      );
      return;
    }
    if (currentTask?.mergeRequest) {
      const lifecycle = await this.store.getMergeRequestLifecycle(currentTask.project.id, currentTask.mergeRequest.iid);
      if (lifecycle?.status === "CLOSED") {
        await this.cancelRunningTask(task.id, "Merge request lifecycle is closed", runOwner);
        await this.store.addLog(task.id, "system", `Task cancelled: Merge request lifecycle is closed`);
        return;
      }
    }
    if (!currentTask || currentTask.runOwner !== runOwner) {
      const prefix = state.runnerCancellationObserved
        ? "Task runner stopped because task is no longer owned by this worker"
        : "Task failure ignored because claim owner changed";
      await this.store.addLog(task.id, "system", `${prefix}: ${message}`);
      return;
    }
    if (!admitted.substrateReview && !admitted.ax && (await this.dockerTaskRuntime.observeExecutionFailure({ task: currentTask, error })).status === "unconfirmed") {
      await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { errorMessage: message });
      return;
    }
    if (state.axStatusNoteDrainFailed) throw error;
    if (admitted.substrateReview && this.axShuttingDown && runnerAbortController.signal.aborted) {
      state.axRecovery = { shutdown: true, message: "Substrate Worker detached for shutdown" };
      return;
    }
    if (admitted.substrateReview && error instanceof SubstratePublicationPending) {
      const key = "substratePublicationReconciliationAttempts";
      const value = (currentTask.payload as Record<string, unknown> | undefined)?.[key];
      const attempts = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
      if (attempts < 8 && await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: runOwner,
        key, value: attempts + 1 })) {
        state.axRecovery = { shutdown: false, message: "Substrate publication needs GitLab reconciliation", retryDelayMs: 30_000 };
        return;
      }
    }
    if (this.axLoaded && this.axShuttingDown && runnerAbortController.signal.aborted) {
      state.axRecovery = { shutdown: true, message: "AX worker detached for shutdown" };
      return;
    }
    // No preparation or agent launch has happened when a startup database
    // operation exhausts its serialization retries. Persist the delayed
    // retry before releasing this claim; a delayed queue id can coexist with
    // the current Bull job. Ownership changes and cancellation win the CAS.
    if (!state.startupCompleted && task.status === "PENDING" && !currentTask.runnerExecution &&
        !(currentTask.payload as { runnerSandbox?: unknown } | undefined)?.runnerSandbox && this.preparation.enqueueTask &&
        typeof error === "object" && error !== null && "code" in error && error.code === "P2034") {
      const payload = currentTask.payload && typeof currentTask.payload === "object" && !Array.isArray(currentTask.payload)
        ? currentTask.payload as Record<string, unknown> : {};
      const rawCount = payload.processStartupConflictRetryCount;
      const retryCount = typeof rawCount === "number" && Number.isSafeInteger(rawCount) && rawCount >= 0 ? rawCount : 0;
      if (retryCount < STARTUP_CONFLICT_MAX_RETRIES) {
        const deferred = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
          status: "PENDING",
          payload: { ...payload, processStartupConflictRetryCount: retryCount + 1 },
          processAfter: new Date(Date.now() + STARTUP_CONFLICT_RETRY_MS).toISOString(),
          ...releaseProcessClaimPatch(),
        });
        if (deferred) {
          try {
            if (!this.axShuttingDown) await this.preparation.enqueueTask(task.id, { delayMs: STARTUP_CONFLICT_RETRY_MS });
          } catch {
            // Complete this Bull job so its taskId does not block the
            // reconciliation sweep from enqueueing the persisted PENDING task.
            await this.store.addLog(task.id, "system", "Startup conflict retry enqueue failed; pending task retained for reconciliation")
              .catch(() => undefined);
          }
        }
        return;
      }
    }
    // AX: a held reservation, a pending native execution or an unfinished /
    // unstarted remote route keeps the saved identity recoverable. An
    // observation failure must not finalize an execution whose side effects
    // are still unknown.
    // D-72 MR-3 / MR-4: an AX task that ends here instead of being retained (the retention limit, or a deterministic
    // refusal), cleaned up and failed with this explanation (its cleanup confirmed or not).
    let axFailure: { explain: (cleanupConfirmed: boolean) => string } | undefined;
    if (admitted.ax && error instanceof AxWorkerCapacityWaitError &&
        !currentTask.runnerExecution && !currentTask.workspacePath && !currentTask.containerId) {
      const wait = await deferAxWorkerCapacityWait(admitted.ax, this.store, currentTask, runOwner, message);
      if (wait.kind !== "expired") {
        if (wait.kind === "retry") {
          state.axRecovery = { shutdown: false, message: wait.message, retryDelayMs: wait.retryDelayMs };
        }
        return;
      }
      axFailure = { explain: cleanupConfirmed => "等待 AX worker 超时，任务未启动。"
        + (cleanupConfirmed ? "可稍后重新触发。" : "沙箱清理尚未确认，系统会继续重试。") };
      message = axFailure.explain(true);
    }
    // D-72 MR-4: retrying cannot change a deterministic refusal; with no unfinished execution it fails at once, not counted.
    // With one (an execution still running or unconfirmed) it is retained as before and bounded by the retention limit.
    const observation = admitted.ax && !axFailure
      ? await admitted.ax.observeExecutionFailure({ task: currentTask, error }) : undefined;
    if (observation?.status === "refused") {
      const refusal = observation.reason;
      axFailure = { explain: (cleanupConfirmed) => axDeterministicRefusalMessage(refusal, cleanupConfirmed) };
      message = axFailure.explain(true);
      await this.store.addLog(task.id, "system", "AX deterministic refusal; failing the task instead of retaining it for recovery").catch(() => undefined);
    }
    if (!axFailure && admitted.ax && (observation?.status === "recovery-pending" ||
        observation?.status === "occupancy-wait" || error instanceof AxPublicQuestionAuthorizationUnavailable)) {
      // D-72 MR-3: counted, and reset whenever the execution moved on (its checkpoint revision advanced) since the last
      // retention. A shutdown detach (above) and a claim another worker took over (returned above) are not counted, nor is
      // a wait for a credential or MR writer another execution holds (this one has not started; the holder is bounded).
      if (observation?.status === "occupancy-wait") {
        state.axRecovery = { shutdown: false, message: `AX execution retained for recovery: ${message}` };
        return;
      }
      const retention = nextAxRecoveryRetention(currentTask);
      if (retention.count < AX_RECOVERY_RETENTION_LIMIT) {
        // Only this claim's owner may write it (status and owner checked with the payload re-read in one transaction).
        const counted = await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner, key: AX_RECOVERY_RETENTION_KEY,
          value: { ...retention, reason: message } }).catch(() => undefined);
        // Not saved (the database refused it, or the claim moved): this retention is not counted and the task is retained
        // as before, so a database that keeps refusing never reaches the limit. Logged, not silent.
        if (!counted) await this.store.addLog(task.id, "system", "AX recovery retention count was not saved; this retention is not counted").catch(() => undefined);
        state.axRecovery = { shutdown: false, message: `AX execution retained for recovery: ${message}` };
        return;
      }
      const reason = message, retained = currentTask;
      axFailure = { explain: (cleanupConfirmed) => axRecoveryRetentionFailureMessage(retained, retention.count, reason, cleanupConfirmed) };
      message = axFailure.explain(true);
      await this.store.addLog(task.id, "system", `AX recovery retention limit reached after ${retention.count} attempts without progress; failing the task`);
    }
    if (admitted.agentHandler && !admitted.agentHandler.reportsToGitLab) {
      // H5a: a module task that never reports to GitLab ends at its handler's fail, where its inline branch ended
      // (no status note, browser cleanup or AX drain, as before); the handler reads its own status from the message.
      const failed = await this.finalizeMergeRequestTask(currentTask, {
        status: "FAILED",
        completedAt: new Date().toISOString(),
        errorMessage: message,
      }, runOwner);
      if (failed.task) this.agentSettledRuns.add(agentRunKey(task.id, runOwner));
      else await this.store.addLog(task.id, "system", `Task failure ignored because task is no longer running: ${message}`);
      // D-72 MR-3: the same cleanup as below for a module task failing at the retention limit (it reports nothing), with
      // the same unconfirmed explanation when the cleanup is not confirmed.
      if (axFailure && failed.task && !(await this.cleanupRecoveredAxTerminalTask(task.id, runOwner)) && failed.task.status === "FAILED") {
        await this.store.updateTaskIfStatus(task.id, "FAILED", { errorMessage: axFailure.explain(false) });
      }
      return;
    }
    let policyFailure = error instanceof IssuePolicyError;
    // A task failing at the retention limit leaves its Issue workspace as it is: the sandbox is what could not be reached.
    if (currentTask?.issue && (state.preserveIssueWorkspaceOnFailure || axFailure)) {
      await this.recordPreservedIssueWorkspace(currentTask);
    } else if (currentTask?.issue) {
      try {
        await this.discardIssueWorkspaceBeforeWriteback(currentTask, runOwner, undefined, true);
      } catch (cleanupError) {
        message = messageFromError(cleanupError);
        policyFailure = true;
      }
    }
    const status = axFailure ? "FAILED" : policyFailure
      ? "FAILED_POLICY"
      : error instanceof ActorOAuthExpiredError || error instanceof GitLabUserAuthUnavailableError
        ? "FAILED"
        : message.includes("auth") || message.includes("doctor")
        ? "BLOCKED_AUTH"
        : "FAILED";
    const failurePatch = {
      status,
      completedAt: new Date().toISOString(),
      errorMessage: message,
      reportStatus: "PENDING",
      reportDecisionAt: new Date().toISOString(),
    } as const;
    if (admitted.ax) await drainAxStatusNoteWork(this.store, task.id);
    // H4: an agent task's failure goes through finalizeMergeRequestTask, whose entry hands it to the handler's fail.
    const failedResult = currentTask?.mergeRequest || admitted.agentHandler
      ? await this.finalizeMergeRequestTask(currentTask, {
          ...failurePatch,
          status: status === "FAILED_POLICY" ? "FAILED" : status,
        }, runOwner)
      : {
          task: await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, failurePatch),
          shouldReport: true,
        };
    // H5a: recorded here, by the run, and not in finalizeMergeRequestTask, which a recovery also calls outside any run.
    if (admitted.agentHandler && failedResult.task) this.agentSettledRuns.add(agentRunKey(task.id, runOwner));
    let failedTask = failedResult.task ? await this.store.getTask(failedResult.task.id) : undefined;
    // D-72 MR-3: stop the remote execution and release its reservations now (as a cancellation's cleanup does), revoking
    // the task's proxy tokens (a retained run kept them for its recovery). Unconfirmed: the task still fails, the AX
    // background sweep retries the cleanup, and the explanation says so.
    if (axFailure && failedTask && !(await this.cleanupRecoveredAxTerminalTask(failedTask.id, runOwner)) && failedTask.status === "FAILED") {
      message = axFailure.explain(false);
      failedTask = await this.store.updateTaskIfStatus(failedTask.id, "FAILED", { errorMessage: message }) ?? failedTask;
    }
    if (failedTask) {
      await this.cleanupTerminalBrowserResources(failedTask.id);
    }
    if (!failedTask) {
      if (currentTask?.mergeRequest) {
        const lifecycle = await this.store.getMergeRequestLifecycle(currentTask.project.id, currentTask.mergeRequest.iid);
        if (lifecycle?.status === "CLOSED") {
          await this.cancelRunningTask(task.id, "Merge request lifecycle is closed", runOwner);
          await this.store.addLog(task.id, "system", "Task cancelled: Merge request lifecycle is closed");
          return;
        }
      }
      await this.store.addLog(task.id, "system", `Task failure ignored because task is no longer running: ${message}`);
      return;
    }
    if (failedTask.status === "SUPERSEDED") {
      await this.store.addLog(task.id, "system", `Task superseded by newer merge request head: ${message}`);
      await this.auditLifecycle(failedTask, "task_superseded", "SUPERSEDED", supersededDetail(failedTask));
      await this.enqueueFollowUpTask(task.id, failedResult.followUpTaskId);
      await this.scheduleTerminalStatusNoteUpdate(
        failedTask.id,
        "SUPERSEDED",
        failedTask.errorMessage ?? message,
      );
      return;
    }
    if (failedTask.status === "CANCELLED") {
      await this.store.addLog(task.id, "system", "Task cancelled: Merge request lifecycle is closed");
      await this.scheduleTerminalStatusNoteUpdate(
        failedTask.id,
        "CANCELLED",
        failedTask.errorMessage ?? "Merge request lifecycle is closed",
      );
      return;
    }
    if (failedTask.mergeRequest) {
      const lifecycle = await this.store.getMergeRequestLifecycle(failedTask.project.id, failedTask.mergeRequest.iid);
      if (lifecycle?.status === "CLOSED") {
        await this.store.updateTaskIfStatusAndRunOwner(failedTask.id, status, runOwner, {
          status: "CANCELLED",
          completedAt: new Date().toISOString(),
          errorMessage: "Merge request lifecycle is closed",
        });
        await this.store.addLog(task.id, "system", "Task cancelled: Merge request lifecycle is closed");
        await this.scheduleTerminalStatusNoteUpdate(
          failedTask.id,
          "CANCELLED",
          "Merge request lifecycle is closed",
        );
        return;
      }
    }
    if (!failedResult.shouldReport) {
      await this.scheduleSuppressedStatusNoteUpdate(failedTask, failedTask.errorMessage ?? "Report skipped because task was superseded before reporting");
      return;
    }
    await this.store.addLog(task.id, "system", `Task failed: ${message}`);
    await this.store.updateTaskIfStatusAndRunOwner(failedTask.id, failedTask.status, runOwner, {
      workerPhase: "REPORTING",
    });
    await this.auditLifecycle(failedTask, "phase_entered", "REPORTING", `任务失败，回写 GitLab：${message}`);
    await this.reportFailureWithRetry(failedTask, message, new Date());
  }

  /**
   * consolidation-plan-2026-11「1.3 的 MR 拆分」H3c: processTaskOwned 的 finally 体，原样搬来。
   * 原来 finally 里有一处 `return`（AX 恢复时发现任务已不归本次运行）：finally 里的 return 会吞掉 try / catch 正在抛出的异常。
   * 搬进方法后这处 return 只能结束本方法，所以改为返回 true，由 processTaskOwned 的 finally 照旧 `return`，吞异常的效果不变；走完全程返回 false。
   */
  private async finalizeRun(state: TaskRunState, admitted: AdmittedTask, taskId: string, stopClaimHeartbeat: () => Promise<void>): Promise<boolean> {
    const { task, runOwner } = admitted;
    const { sweepAfterRun } = state;
    state.stopActorTokenWatch?.();
    // After startup, revocation remains idempotent even if cancellation
    // already revoked this execution's token.
    // A failed startup has not issued a token. In particular, a stale
    // claimant must not revoke a replacement worker's token for this Task.
    // AX revokes only this execution's own token: a recovering replacement
    // Worker may hold another live token for the same Task.
    // phase2 2.8 N4: an execution retained for recovery keeps its token (its sealed launch carries it, and the recovering
    // Worker issues none); a run that recovered a non-native execution revokes the Task's tokens once it is done, the
    // sealed one among them. Cancellation still revokes by Task on its own path.
    let revoke = admitted.ax
      ? state.axRecovery ? undefined
        : state.issuedProxyToken ? { tokenHash: state.issuedProxyToken.tokenHash }
          : state.axRecoveredProviderExecution ? { taskId } : undefined
      : (state.startupCompleted || state.issuedProxyToken) && { taskId };
    if (revoke && admitted.ax) {
      // A claim taken over by another Worker (still RUNNING under another owner): that Worker recovers this same
      // execution and issues no token of its own, so this one is still in use; it revokes when it is done.
      const current = await this.store.getTask(taskId).catch(() => undefined);
      if (!current || (current.status === "RUNNING" && current.runOwner !== runOwner)) revoke = undefined;
    }
    if (revoke) await this.preparation.credentialDelivery?.revoke(revoke)
      .catch(() => undefined);
    await state.cleanupProxyTokenFile?.();
    this.runnerAborts.delete(taskId);
    state.releaseWorkspace?.();
    state.releaseMergeRequest?.();
    await state.releaseDockerMrWorkspace?.().catch(() =>
      this.store.addLog(taskId, "system", "Docker workspace writer release unconfirmed").catch(() => undefined));
    await state.reviewViewSnapshot?.release();
    // H5a: the agent handler's release (a change notice's scratch directory); a failure is only logged.
    if (state.moduleRelease) {
      await state.moduleRelease().catch((error: unknown) =>
        this.preparation.taskHandlers?.ports.log(`Task ${task.id}: module release failed: ${messageFromError(error)}`));
    }
    if (admitted.agentHandler) await this.settleAgentTask(admitted.agentHandler, task, runOwner);
    try {
      if (state.axRecovery) await drainAxStatusNoteWork(this.store, task.id);
    } finally {
      const watchStopped = state.stopRunnerCancellationWatch?.();
      const heartbeatStopped = stopClaimHeartbeat();
      // AX waits for an in-flight renewal/cancellation check so neither
      // outlives this claim; Docker keeps fire-and-forget stops.
      if (admitted.ax) await Promise.all([watchStopped, heartbeatStopped]);
    }
    const terminal = admitted.ax ? await this.store.getTask(task.id) : undefined;
    if (admitted.ax) {
      if (terminal?.status === "CANCELLED" || terminal?.status === "SUPERSEDED") {
        // Expire this claim on the database clock: the cleanup claim below is judged against it.
        if (terminal.runOwner === runOwner) {
          await admitted.ax.expireOwnedTerminalClaim({ taskId: task.id, status: terminal.status, runOwner });
        }
        try {
          await admitted.ax.cleanupTerminalExecution({ taskId: task.id, redactor: state.persistRedactor });
        } catch {
          await this.store.addLog(task.id, "system", "AX terminal credential cleanup remains unconfirmed; reservation retained");
        }
      }
    }
    await sweepAfterRun();
    // Reportless project handlers have no report-settlement step to release a fresh, fully exited run.
    const completedProjectTask = admitted.agentHandler?.workspace === "platform" && admitted.agentHandler.reportsToGitLab === false &&
      task.status === "PENDING" && !hasAxRecord(admitted.runningTask) &&
      terminal?.status === "COMPLETED" && terminal.runnerExecution?.backend === "ax" && terminal.runnerExecution.phase === "exited";
    if (admitted.ax && !state.axRecovery &&
        (admitted.agentHandler?.workspace === "snapshot" || terminal?.reportStatus === "SUPPRESSED" || completedProjectTask)) {
      // A status-note takeover can also skip report settlement. Release this owner's claim after cleanup.
      await this.store.updateTaskIfStatusAndRunOwner(taskId, "COMPLETED", runOwner, releaseProcessClaimPatch())
        .catch(() => this.store.addLog(taskId, "system", "AX completed task claim release failed; idle suspension waits for expiry").catch(() => undefined));
    }
    if (state.axRecovery) {
      // All old RPCs, checkpoint/log writes, ticks and finally cleanup have
      // settled. Only this unique owner may now expose the task to recovery.
      const current = await this.store.getTask(task.id);
      if (!current || current.status !== "RUNNING" || current.runOwner !== runOwner) return true;
      const route = current.runnerExecution?.backend === "ax" ||
        (current.payload as { runnerSandbox?: { backend?: string } } | undefined)?.runnerSandbox?.backend === "ax";
      const retryDelayMs = state.axRecovery.shutdown ? AX_DETACHED_RETRY_MS : state.axRecovery.retryDelayMs ?? AX_RECOVERY_RETRY_MS;
      await this.store.addLog(task.id, "system", state.axRecovery.message);
      const retained = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        ...(state.axRecovery.shutdown && !route && !admitted.substrateReview ? { status: "PENDING" as const } : {}),
        ...releaseProcessClaimPatch(),
        processAfter: state.axRecovery.shutdown ? undefined : new Date(Date.now() + retryDelayMs).toISOString(),
      });
      if (retained && !this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: retryDelayMs });
    }
    return false;
  }

  private async processTaskOwned(taskId: string, runnerAbortController = new AbortController()): Promise<void> {
    const admitted = await this.admitTask(taskId, runnerAbortController);
    if (!admitted) return;
    const { task, runningTask, runOwner } = admitted;
    const state = createTaskRunState({
      persistRedactorFor: (extraSecrets) => this.persistRedactorFor(extraSecrets),
      addLog: (id, stream, message) => this.store.addLog(id, stream, message),
      sweepStoredTaskText: (id, sources, before) => this.sweepStoredTaskText(id, sources, before),
      axBotToken: admitted.ax?.workspaceConfig.gitlabToken,
    }, task);
    const stopClaimHeartbeat = this.startProcessClaimHeartbeat(runningTask.id, runOwner, admitted.ax);
    let workspaceExecutionStarted = false;
    let workspaceExecutionUnconfirmed = false;
    try {
      if (readDockerLiveQuestionPin(runningTask) || (!admitted.ax && runningTask.trigger === "SESSION_ASK" && runningTask.command?.kind === "ask" &&
          runningTask.command.message.startsWith("approved-terminal-turn="))) {
        state.stopRunnerCancellationWatch = this.startRunnerCancellationWatcher(
          runningTask.id, runOwner, runnerAbortController, () => undefined, undefined, true);
        await this.runDockerLiveQuestion(runningTask, runOwner, runnerAbortController.signal);
        return;
      }
      if (admitted.ax && axPublicMrQuestionFromTask(runningTask)?.liveSelection) {
        state.stopRunnerCancellationWatch = this.startRunnerCancellationWatcher(
          runningTask.id, runOwner, runnerAbortController, () => undefined, admitted.ax, true);
        if (!await this.runAxLiveQuestion(runningTask, runOwner, admitted.ax, runnerAbortController.signal)) {
          state.axRecovery = { shutdown: false, message: "Approved AX question is waiting for the Session owner" };
        }
        return;
      }
      if (runningTask.privateReviewQuestion) {
        state.stopRunnerCancellationWatch = this.startRunnerCancellationWatcher(
          runningTask.id, runOwner, runnerAbortController, () => undefined, admitted.ax, true);
        await this.runPrivateReviewQuestion(runningTask, runOwner, admitted.ax!, this.preparation.privateQuestions!, runnerAbortController.signal);
        return;
      }
      if (admitted.ax && runningTask.trigger === "CI_REBASE" && readAxRebasePublication(runningTask)) {
        state.stopRunnerCancellationWatch = this.startRunnerCancellationWatcher(
          runningTask.id, runOwner, runnerAbortController, () => undefined, admitted.ax, true);
        await this.completeRun(state, admitted, { runnableTask: runningTask }, 0, runnerAbortController);
        return;
      }
      const run = await this.prepareRun(state, admitted, runnerAbortController);
      if (!run) return;
      workspaceExecutionStarted = Boolean(state.releaseDockerMrWorkspace);
      const exitCode = await this.executeRun(state, admitted, run, runnerAbortController);
      await this.closeRetainedCredential(state);
      await this.completeRun(state, admitted, run, exitCode, runnerAbortController);
    } catch (error) {
      workspaceExecutionUnconfirmed = error instanceof TaskExecutionUnconfirmedError;
      await this.closeRetainedCredential(state).catch(() =>
        this.store.addLog(taskId, "system", "Retained Docker credential shutdown is unconfirmed").catch(() => undefined));
      if (runningTask.privateReviewQuestion) {
        await this.retainPrivateReviewQuestion(runningTask.id, runOwner, state, error);
      } else {
        await this.failRun(state, admitted, error, runnerAbortController);
      }
    } finally {
      await this.closeRetainedCredential(state).catch(() =>
        this.store.addLog(taskId, "system", "Retained Docker credential shutdown is unconfirmed").catch(() => undefined));
      if (!state.dockerRetainedWorkspaceStopped && (state.dockerWorkspaceExitProof === "unconfirmed" || workspaceExecutionUnconfirmed ||
          (workspaceExecutionStarted && runnerAbortController.signal.aborted && state.dockerWorkspaceExitProof !== "confirmed"))) {
        state.releaseDockerMrWorkspace = undefined;
      }
      if (!admitted.substrateReview && !admitted.ax && task.trigger === "SLASH_REVIEW" && task.agent === "codex") {
        await this.dockerTaskRuntime.releaseTerminalReviewReceipt(taskId, runOwner).catch(() => undefined);
      }
      // finalizeRun returns true where the original finally body returned early; returning here keeps that early
      // return discarding an exception still pending from the try or the catch, as it did inside the finally.
      if (await this.finalizeRun(state, admitted, taskId, stopClaimHeartbeat)) return;
    }
  }

  private async runDockerLiveQuestion(task: Task, runOwner: string, signal: AbortSignal): Promise<void> {
    const runtime = this.preparation.dockerLiveQuestion;
    if (!runtime || !readDockerLiveQuestionPin(task)) throw new Error("Approved Docker terminal reply is unavailable");
    const result = await runtime.run(task, runOwner, signal).catch(error => {
      if (error instanceof GitLabRequestError && (error.statusCode === 429 || error.statusCode >= 500)) return "wait";
      throw new Error("Approved Docker terminal reply is unavailable");
    });
    if (result === "wait") {
      const delayMs = STARTUP_CONFLICT_RETRY_MS;
      if (await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        status: "PENDING", ...releaseProcessClaimPatch(), processAfter: new Date(Date.now() + delayMs).toISOString(),
      })) await this.preparation.enqueueTask?.(task.id, { delayMs });
      return;
    }
    const finalized = await this.finalizeMergeRequestTask(task, { status: "COMPLETED", completedAt: new Date().toISOString() }, runOwner);
    const reportable = finalized.shouldReport && await this.store.getTask(task.id);
    if (reportable && await this.shouldReportSuccess(reportable)) {
      await this.reportSuccessWithRetry(reportable, await this.agentReportLogs(reportable), new Date());
    }
  }

  private async runAxLiveQuestion(task: Task, runOwner: string, ax: WorkerAxRuntime, signal: AbortSignal): Promise<boolean> {
    const pin = axPublicMrQuestionFromTask(task);
    const request = task.command?.kind === "ask" && readAxLiveQuestionRequest(task.command.message);
    if (!pin?.liveSelection || !request || !task.mergeRequest || !task.generation || !task.headSha) {
      throw new AxDeterministicRefusalError("AX /ask 缺少已批准的终端轮次");
    }
    const stillAuthorized = () => this.axAskScopeCurrent(task, runOwner);
    if (!await stillAuthorized()) throw new AxDeterministicRefusalError("AX /ask 的评论或访问授权已变更");
    const dispatch = (task.payload as Record<string, unknown>)[AX_LIVE_QUESTION_DISPATCH_KEY];
    if (dispatch !== "answered") {
      if (dispatch !== undefined) throw new AxDeterministicRefusalError("原 AX /ask 的答复未确认，请重新批准一次提问");
      const session = await this.store.getSession(pin.reviewTaskId);
      if (session?.id !== pin.liveSelection.sessionId || session.gitlabUserId !== pin.gitlabUserId ||
          session.status !== "OPEN" || Date.parse(session.expiresAt) <= Date.now()) {
        throw new AxDeterministicRefusalError("已批准的 AX 终端会话已结束");
      }
      const scope = { ...pin.liveSelection, taskId: pin.reviewTaskId, gitlabUserId: pin.gitlabUserId, credentialId: pin.credentialId,
        projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid, generation: task.generation, headSha: task.headSha };
      const channel = await this.preparation.liveQuestionChannel?.(scope, signal);
      if (!channel) return false;
      const publicEvidence = await this.prepareAxAskPublishedReview(task, signal, pin.reviewTaskId);
      if (!publicEvidence || !await stillAuthorized() || !await this.store.setTaskPayloadKeyIfStatus({
        id: task.id, status: "RUNNING", runOwner, key: AX_PUBLIC_MR_QUESTION_EVIDENCE_KEY, value: publicEvidence.fingerprint,
      })) throw new AxDeterministicRefusalError("AX /ask 的原始评审或任务授权已变更");
      const { projectPrompt } = await this.store.getProjectSettings(task.project.id);
      const claim = { db: ax.db, taskId: task.id, runOwner, scope, sessionRunOwner: channel.runOwner };
      if (!await checkpointAxLiveQuestion(claim)) throw new AxDeterministicRefusalError("AX /ask 已进入另一次恢复");
      const answer = await channel.answer(request.question, { stillAuthorized, signal, projectPrompt }).catch(() => {
        throw new AxDeterministicRefusalError("原 AX /ask 的答复未确认，请重新批准一次提问");
      });
      const text = this.persistRedactorFor([]).redact(answer).trim();
      if (!text || text.length > 24_000 || !await stillAuthorized() || !await checkpointAxLiveQuestion(claim, text)) {
        throw new AxDeterministicRefusalError("AX /ask 的原始会话或任务授权已变更");
      }
    }
    const finalized = await this.finalizeMergeRequestTask(task, { status: "COMPLETED", completedAt: new Date().toISOString() }, runOwner);
    const reportable = finalized.shouldReport && await this.store.getTask(task.id);
    if (reportable && await this.shouldReportSuccess(reportable)) {
      await this.reportSuccessWithRetry(reportable, await this.agentReportLogs(reportable), new Date());
    }
    return true;
  }

  private async closeRetainedCredential(state: TaskRunState): Promise<void> {
    const close = state.closeRetainedCredential;
    state.closeRetainedCredential = undefined;
    if (!close) return;
    try {
      await close();
      state.dockerRetainedWorkspaceStopped = true;
    } catch (error) {
      state.releaseDockerMrWorkspace = undefined;
      throw error;
    }
  }

  private async retainPrivateReviewQuestion(taskId: string, runOwner: string, state: TaskRunState, error: unknown): Promise<void> {
    const current = await this.store.getTask(taskId);
    if (!current || current.status !== "RUNNING" || current.runOwner !== runOwner) return;
    const message = "Private AX question retained for recovery";
    if (this.axShuttingDown || isTaskExecutionOccupancyWait(error)) {
      state.axRecovery = { shutdown: this.axShuttingDown, message };
      return;
    }
    const retention = nextAxRecoveryRetention(current);
    if (retention.count < AX_RECOVERY_RETENTION_LIMIT) {
      await this.store.setTaskPayloadKeyIfStatus({ id: taskId, status: "RUNNING", runOwner,
        key: AX_RECOVERY_RETENTION_KEY, value: { ...retention, reason: message } });
      state.axRecovery = { shutdown: false, message };
      return;
    }
    const failed = await this.store.updateTaskIfStatusAndRunOwner(taskId, "RUNNING", runOwner, {
      status: "FAILED", completedAt: new Date().toISOString(), errorMessage: "Private AX question recovery limit reached",
    });
    if (failed) await this.cleanupRecoveredAxTerminalTask(taskId, runOwner);
  }

  private async runPrivateReviewQuestion(task: Task, runOwner: string, ax: WorkerAxRuntime,
    questions: PrivateQuestionRuntime, signal: AbortSignal): Promise<void> {
    const { ownAxNativeResult, runTaskAxNativeAgent, runTaskAxPrivateApiKeyQuestion, taskAxAgentExecutionId } = await import("./runtime/ax/execution/ax-task-agent.ts");
    const stageId = taskAxAgentExecutionId(task.id, "initial");
    const known = ownAxNativeResult(task, stageId);
    const binding = await questions.load(task.id, runOwner);
    const evidence = binding && await questions.readEvidence(task, runOwner, signal);
    if (known) {
      const settled = known.exitCode === 0 && evidence && await questions.settle(task.id, runOwner, known.execution);
      if (!settled && !await questions.fail(task.id, runOwner, { execution: known.execution })) {
        throw new Error("Private question settlement requires reconciliation");
      }
      return;
    }
    if (!binding || !evidence) {
      if (await questions.fail(task.id, runOwner, { beforeDispatch: true })) return;
      throw new Error("Private question authorization or evidence requires reconciliation");
    }
    const bound = providerResolvedFromTask(task);
    const keyRoute = bound?.actual === "custom" && bound.gateway === "codex-apikey";
    let credentialId = bound?.credentialId;
    if (!bound) {
      const user = await this.preparation.userAuth?.authenticateUserId(binding.gitlabUserId);
      if (!user || user.id !== binding.gitlabUserId) {
        if (await questions.fail(task.id, runOwner, { beforeDispatch: true })) return;
        throw new Error("Private question owner requires reconciliation");
      }
      const outcome = await this.preparation.credentialScopeGate?.({
        task: { ...task, triggerActor: { gitlabUserId: user.id, username: user.username } }, retryCount: 0,
      });
      if (outcome?.kind === "retry") throw new Error("Private question credential lookup is unavailable");
      if (outcome?.kind !== "allowed" || outcome.resolution.method !== "oauth") {
        if (await questions.fail(task.id, runOwner, { beforeDispatch: true })) return;
        throw new Error("Private question credential requires reconciliation");
      }
      credentialId = outcome.resolution.credentialId;
      const stamped = await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner,
        key: "providerResolved", value: { actual: "default", nativeMethod: "oauth", credentialId } });
      if (!stamped) throw new Error("Private question credential lost its claim");
      task = stamped;
    }
    const injection = !keyRoute && credentialId ? await resolveCredentialInjection({
      config: this.config, agent: "codex", credentialId, getCredential: id => this.store.getCredential(id),
    }) : undefined;
    const native = providerResolvedFromTask(task);
    if (!keyRoute && (native?.actual !== "default" || native.nativeMethod !== "oauth" ||
        !injection || injection.method !== "oauth")) {
      throw new Error("Private question native credential is unavailable");
    }
    if (keyRoute && (!questions.axResponses || (task.runnerExecution?.execution.executionId === stageId &&
        task.runnerExecution.phase === "prepared"))) {
      if (await questions.fail(task.id, runOwner, { beforeDispatch: true })) return;
      throw new Error("Private question relay was unavailable before dispatch");
    }

    const taskRef = await ax.ensureTaskSandbox({ taskId: task.id, runOwner, signal });
    const { createAxMrAskWorkspace } = await import("./runtime/ax/review/ax-mr-ask-readonly.ts");
    let workspacePath = task.workspacePath;
    if (!workspacePath) {
      workspacePath = await createAxMrAskWorkspace({ taskId: task.id, taskRef, guest: ax.guest, signal });
      if (!await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { workspacePath })) {
        throw new Error("Private question workspace lost its claim");
      }
    }
    const currentEvidence = await questions.readEvidence(task, runOwner, signal);
    if (!currentEvidence) {
      if (await questions.fail(task.id, runOwner, { beforeDispatch: true })) return;
      throw new Error("Private question evidence changed before dispatch");
    }
    const prompt = buildPrivateReviewQuestionPrompt(binding, currentEvidence);
    const redactor = this.persistRedactorFor([ax.workspaceConfig.gitlabToken]);
    if (keyRoute && questions.axResponses) {
      await runTaskAxPrivateApiKeyQuestion({
        store: this.store, db: ax.db, guest: ax.guest, taskRef, task, runOwner, responses: questions.axResponses,
        questionId: binding.questionId, prompt, stage: questions.stage, workspacePath,
        timeoutMs: ax.timeoutMs, redactor, signal,
      });
    } else {
      await runTaskAxNativeAgent({ store: this.store, db: ax.db, config: this.config, guest: ax.guest,
        taskRef, taskId: task.id, runOwner, stage: "initial", evidenceOnly: true,
        privateQuestion: {
          stage: questions.stage,
          stillCurrent: async () => (await questions.load(task.id, runOwner))?.questionId === binding.questionId,
        },
        options: { taskId: task.id, agent: "codex", workspaceContainerPath: workspacePath, projectPath: task.project.pathWithNamespace,
          prompt, runnerImage: ax.image, env: {},
          executables: runnerExecutables(this.config), abortSignal: signal },
        timeoutMs: ax.timeoutMs, injection, redactor });
    }
    const completed = (await this.store.getTask(task.id))?.runnerExecution;
    if (!completed || completed.execution.executionId !== stageId || completed.phase !== "exited") {
      throw new Error("Private question execution is not settled");
    }
    const stillAuthorized = await questions.readEvidence(task, runOwner, signal);
    if (completed.exitCode === 0 && stillAuthorized &&
        await questions.settle(task.id, runOwner, completed.execution)) return;
    if (!await questions.fail(task.id, runOwner, { execution: completed.execution })) {
      throw new Error("Private question terminal outcome lost its claim");
    }
  }

  /**
   * AX only: settle terminal Tasks' credential reservations (MR writers, native credentials) that no run cleaned: at
   * startup, those a previous process left; since D-72 MR-1 also on the AX background sweep (index.ts, every 30 s), so a
   * task cancelled between two recovery attempts (no run holds it then) is cleaned without a restart. Two callers never
   * clean the same task at once (the cleanup lease, which needs the task's claim expired or released). A user's cancel
   * and a head supersede release the claim at once, while the run they stopped is still on its way to its own cleanup
   * (with its own redactor and failure log), so `periodic` leaves a task alone until AX_TERMINAL_CLEANUP_SWEEP_GRACE_MS
   * after it ended. Since D-72 MR-2 a FAILED task is settled too (AxTerminalCleanupStatus). `periodic` logs an unconfirmed
   * cleanup once per task and process (`newlyUnconfirmed`, also for the server log), not on every 30 s retry; startup logs
   * it every time, as before. Docker returns at once.
   */
  async reconcileAxTerminalCredentials(options: { periodic?: boolean } = {}): Promise<{ released: number; unconfirmed: number; newlyUnconfirmed: string[];
    errors: Record<string, string> }> {
    // `errors`: the redacted failure of each task logged this time (newly unconfirmed, or every one at startup).
    const settled = { released: 0, unconfirmed: 0, newlyUnconfirmed: [] as string[], errors: {} as Record<string, string> };
    const ax = this.axLoaded;
    if (!ax) return settled;
    // ponytail: one startup pass over native slots; page if credential count makes startup slow.
    // Not a Session's rows on a finished task, nor manual probes (listAxTerminalCleanupTaskIds, D-72 MR-2).
    for (const taskId of await ax.listTerminalCleanupTasks()) {
      if (options.periodic) {
        const terminal = await this.store.getTask(taskId).catch(() => undefined);
        if (!terminal || !isAxTerminalCleanupStatus(terminal.status)) continue;
        if (terminal.completedAt && Date.now() - Date.parse(terminal.completedAt) < AX_TERMINAL_CLEANUP_SWEEP_GRACE_MS) continue;
      }
      const redactor = this.persistRedactorFor([ax.workspaceConfig.gitlabToken]);
      try {
        const outcome = await ax.cleanupTerminalExecution({ taskId, redactor });
        if (outcome === "released") settled.released += 1;
        this.axTerminalCleanupUnconfirmed.delete(taskId);
      } catch (error) {
        settled.unconfirmed += 1;
        // The failure itself (for example a Guest call's gRPC status), redacted and bounded: without it an unconfirmed
        // cleanup cannot be diagnosed from the logs.
        const reason = redactor.redact(messageFromError(error)).slice(0, AX_TERMINAL_CLEANUP_ERROR_CHARS);
        if (!options.periodic) {
          settled.errors[taskId] = reason;
          await this.store.addLog(taskId, "system", `AX startup credential cleanup remains unconfirmed; reservation retained: ${reason}`).catch(() => undefined);
        } else if (!this.axTerminalCleanupUnconfirmed.has(taskId)) {
          this.axTerminalCleanupUnconfirmed.add(taskId);
          settled.newlyUnconfirmed.push(taskId);
          settled.errors[taskId] = reason;
          await this.store.addLog(taskId, "system", `AX terminal cleanup remains unconfirmed; reservation retained and retried every 30 seconds: ${reason}`).catch(() => undefined);
        }
      }
    }
    return settled;
  }

  /**
   * Whether the stored GitHub token can still be exchanged for a Copilot
   * bearer. Used at launch resolution so a token revoked in GitHub's account
   * settings degrades the task to native credentials (with a recorded reason)
   * instead of starting a container that 503s on every inference call.
   *
   * Constructed per call rather than held as state: the manager is a thin
   * wrapper over the credential file, and the worker must observe a
   * disconnect performed by the API process against the shared directory.
   */
  /**
   * Copilot's catalog for the launch preflight, or `undefined` when the
   * catalog cannot be read. Failures resolve rather than throw: an unreachable
   * GitHub must not block a launch whose model was fine yesterday.
   */
  private runnerImageSupportsTokenFile(task: Task): Promise<boolean> {
    return this.dockerTaskRuntime.supportsProxyTokenFile(
      runnerImageForAgent(this.config, task.agent),
      () => this.store.addLog(task.id, "system", "Runner image lacks proxy token file support; falling back to env injection"),
    );
  }

  private async copilotCatalog(credentialId?: string) {
    // Held so the account-scoped catalog TTL survives across task starts.
    this.catalogManager ??= new CopilotAuthManager({
      dir: this.config.providerAuthDir,
      store: this.store,
      encryptionKey: parseEncryptionKey(this.config.gitlabUserTokenEncryptionKey),
    });
    return this.catalogManager.catalogForLaunch(credentialId);
  }

  private async copilotBearerUsable(): Promise<CopilotBearerCheck> {
    try {
      await new CopilotAuthManager({ dir: this.config.providerAuthDir }).getBearer();
      return "ok";
    } catch (error) {
      // Only a definitive upstream rejection means the token is bad; network
      // failures/429/5xx must degrade as "unreachable", not as a revocation
      // (a previous review review).
      return error instanceof CopilotUnreachableError ? "unreachable" : "invalid";
    }
  }

  /**
   * The lease at `key` was busy: back to the queue with exponential backoff.
   * The task log gets one line when the wait begins and a summary at most
   * once a minute; the GitLab status note says what the task waits on, once
   * per holder. Past `WORKSPACE_BUSY_MAX_WAIT_MINUTES` the wait ends in a
   * thrown error, which `processTask` fails the task with like any other.
   */
  private async deferForBusyWorkspace(
    task: Task,
    runOwner: string,
    key: string,
    stage: WorkspaceWaitStage,
  ): Promise<void> {
    const holder = leaseHolder(key);
    const step = this.workspaceWaits.recordBusy(task.id, holder, stage);
    if (step.kind === "timeout") {
      throw new Error(step.message);
    }
    const deferred = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
      status: "PENDING",
      ...releaseProcessClaimPatch(),
    });
    if (!deferred) {
      this.workspaceWaits.forget(task.id);
      return;
    }
    if (step.log) {
      await this.store.addLog(task.id, "system", step.log);
    }
    if (this.workspaceWaits.claimNoteWrite(task.id, holder)) {
      const written = await updateWaitingStatusNote(
        task.id,
        holder
          ? { trigger: holder.trigger, taskUrl: taskConsoleUrl(this.config.publicBaseUrl, holder.taskId) }
          : undefined,
        this.store,
        this.reporter,
      );
      if (written) {
        this.workspaceWaits.markNoteWritten(task.id, holder);
      }
    }
    if (!this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: step.delayMs });
  }

  /**
   * Every lease the task needs at `stage` is held. Ends a wait (one summary
   * line) and only then flips the status note to RUNNING — so a task that
   * never waited writes RUNNING here once, and one that waited writes it once
   * when the wait is really over.
   */
  private async workspaceLeasesAcquired(task: Task, stage: WorkspaceWaitStage): Promise<void> {
    const wait = this.workspaceWaits.finish(task.id, stage);
    if (wait) {
      await this.store.addLog(task.id, "system", workspaceAcquiredLog(wait, Date.now()));
    } else if (stage === "after-prepare" || this.workspaceWaits.has(task.id)) {
      // after-prepare without a wait: RUNNING was written before preparation.
      // A wait begun after preparation is not over yet: keep the waiting note.
      return;
    }
    await this.scheduleRunningStatusNoteUpdate(task.id);
  }

  /**
   * §16.7 / the old-head regression: a task that pushes from its container pushes as
   * the bot, and GitLab sends no webhook the bot does not ignore, so the
   * lifecycle head would stay at the pre-push sha and views of that head
   * would never be seen as stale. After such a task completes, the MR's head
   * as GitLab now reports it becomes the lifecycle head, and views of older
   * heads give way.
   */
  private async advanceLifecycleHeadAfterPush(task: Task): Promise<void> {
    if (!task.mergeRequest || !triggerTraits(task.trigger).pushesFromContainer) return;
    const getMergeRequest = this.preparation.gitlabClient?.getMergeRequest;
    if (!getMergeRequest) return;
    try {
      const details = await getMergeRequest.call(this.preparation.gitlabClient, task.project.id, task.mergeRequest.iid);
      const pushedHead = details.diff_refs?.head_sha ?? details.sha;
      if (task.trigger === "CI_REBASE" && this.axFor(task) && pushedHead !== task.reportableHeadSha) return;
      const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
      if (
        !pushedHead ||
        lifecycle?.status !== "OPEN" ||
        (task.generation !== undefined && lifecycle.generation !== task.generation)
      ) {
        return;
      }
      // Head change (head-change.ts): an automatic review still bound to the
      // pre-push head gives its slot to a review of the pushed head.
      await this.replaceAutomaticReviewAfterPush(task, lifecycle, pushedHead);
      const current = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
      if (current && current.headSha !== pushedHead) {
        await this.store.upsertMergeRequestLifecycle({
          projectId: task.project.id,
          mergeRequestIid: task.mergeRequest.iid,
          generation: current.generation,
          containerId: current.containerId,
          workspacePath: current.workspacePath,
          headSha: pushedHead,
          status: "OPEN",
        });
      }
      if (lifecycle.headSha !== pushedHead) {
        await this.store.addLog(
          task.id,
          "system",
          `Merge request head advanced to ${pushedHead.slice(0, 8)} after push (was ${lifecycle.headSha?.slice(0, 8) ?? "unknown"})`,
        );
      }
      // Every /review and fix still on an older head gives way — not this
      // task, whose own push moved the head (it has finished anyway).
      const interrupted = await interruptOldHeadTasks({
        store: this.store,
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        headSha: pushedHead,
        generation: lifecycle.generation,
        exceptTaskIds: new Set([task.id]),
        stopRunner: (taskId, reason) => this.stopRunnerOf(taskId, reason),
        writeStatusNote: (taskId, reason) => this.scheduleTerminalStatusNoteUpdate(taskId, "SUPERSEDED", reason),
      });
      if (interrupted.length > 0) {
        await this.store.addLog(task.id, "system", `Interrupted task(s) ${interrupted.join(", ")} still on the pre-push head`);
      }
      // Also when the lifecycle already had the head: views of older heads still give way.
      // M8c-1: through the modules' lifecycle hooks, called directly so a hook's error still reaches the catch below and
      // its log line, as the direct call's did.
      for (const hook of this.preparation.moduleLifecycleHooks ?? []) {
        await hook.onHeadMoved?.(
          { projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid },
          (viewTaskId, reason) => this.stopRunnerOf(viewTaskId, reason),
        );
      }
    } catch (error) {
      await this.store.addLog(task.id, "system", `Advancing the merge request head after push failed: ${messageFromError(error)}`).catch(() => undefined);
    }
  }

  /**
   * A bot push produces no webhook the server acts on, so the new head's
   * automatic review is reserved here — but only where an automatic review
   * was still bound to the pre-push head (queued behind the pushing task, or
   * running): that one is superseded and replaced. A push on an MR with no
   * automatic review in flight does not start one, as before.
   */
  private async replaceAutomaticReviewAfterPush(
    task: Task,
    lifecycle: MergeRequestLifecycle,
    pushedHead: string,
  ): Promise<void> {
    if (!task.mergeRequest || !lifecycle.activeTaskId) return;
    const active = await this.store.getTask(lifecycle.activeTaskId);
    if (
      !active ||
      !isAutomaticMergeRequestReviewTask(active) ||
      (active.status !== "PENDING" && active.status !== "RUNNING") ||
      !active.headSha ||
      active.headSha === pushedHead
    ) {
      return;
    }
    const reservation = await this.store.reserveMergeRequestReviewTask({
      trigger: "MR_UPDATED_REVIEW",
      project: active.project,
      mergeRequest: active.mergeRequest ?? task.mergeRequest,
      agent: active.agent,
      payload: withoutReviewViewLink(payloadWithoutCredentialScopeRetryCount(active.payload)),
      ...(active.triggerActor ? { triggerActor: active.triggerActor } : {}),
      headSha: pushedHead,
      lastReviewedSha: lifecycle.lastReviewedSha,
      rerunReason: "head_sha_changed",
      generation: lifecycle.generation,
    });
    if (reservation.preemptedTaskId) {
      await this.stopPreemptedMergeRequestReview(reservation.preemptedTaskId);
    }
    if (reservation.status === "enqueue" && reservation.enqueueTaskId) {
      await this.store.addLog(task.id, "system", `Automatic review ${reservation.enqueueTaskId} reserved for pushed head ${pushedHead.slice(0, 8)}`);
      await this.enqueueFollowUpTask(task.id, reservation.enqueueTaskId);
    }
  }

  /** In-process abort plus the runner's own cancel; the watcher covers other processes. */
  private async stopRunnerOf(taskId: string, reason: string): Promise<void> {
    this.runnerAborts.get(taskId)?.();
    await this.dockerTaskRuntime.cancelLiveTask(taskId, reason);
  }

  /**
   * Lifecycle milestone for the operator timeline. Best-effort: audit storage
   * is observability, never a gate on the run, so failures are swallowed the
   * same way session.ts does.
   */
  private async auditLifecycle(
    task: Pick<Task, "id" | "project" | "mergeRequest" | "issue">,
    action: "container_started" | "task_superseded" | "phase_entered" | "runner_auth_checked",
    result: string,
    detail?: string,
  ): Promise<void> {
    await this.store.createAuditEvent({
      action,
      source: "system",
      result,
      detail,
      taskId: task.id,
      projectId: task.project.id,
      mergeRequestIid: task.mergeRequest?.iid,
      issueIid: task.issue?.iid,
    }).catch(() => undefined);
  }

  private async prepareGitLabContext(task: Task): Promise<GitLabContextSnapshot | undefined> {
    return await this.prepareIssueContext(task) ?? await this.prepareMergeRequestContext(task);
  }

  private async prepareIssueContext(task: Task): Promise<IssueContextSnapshot | undefined> {
    if (!task.issue || !isIssueContextTask(task) || !this.preparation.contextProvider?.getIssueContext) {
      return undefined;
    }
    const contextProvider = this.preparation.contextProvider;
    const issueIid = task.issue.iid;
    const snapshot = await withWorkspaceGitLog((message) => this.store.addLog(task.id, "system", message), () => contextProvider.getIssueContext!({
      taskId: task.id,
      projectId: task.project.id,
      issueIid,
      trigger: task.trigger,
      selector: "issue-plan",
      maxItems: ISSUE_CONTEXT_MAX_ITEMS,
      maxBytes: ISSUE_CONTEXT_MAX_BYTES,
      botUsername: this.config.botUsername,
    }));
    // Redacted BEFORE the write, not on read: this snapshot is persisted whole
    // as one JSON blob (GitLabContextSnapshot.payloadJson) and carries note
    // bodies and the MR/issue description verbatim. A token pasted into a
    // comment would otherwise sit in the database indefinitely.
    const saved = await this.store.saveGitLabContextSnapshot(
      redactDeep(snapshot, this.persistRedactorFor([])),
    );
    await this.store.addLog(task.id, "system", `GitLab issue context snapshot saved: ${saved.contextSnapshotId}`);
    return saved as IssueContextSnapshot;
  }

  private async prepareMergeRequestContext(task: Task): Promise<MergeRequestContextSnapshot | undefined> {
    const selector = mergeRequestContextSelector(task);
    if (!task.mergeRequest || !selector || !this.preparation.contextProvider?.getMergeRequestContext) {
      return undefined;
    }
    const contextProvider = this.preparation.contextProvider;
    const mergeRequestIid = task.mergeRequest.iid;
    const snapshot = await withWorkspaceGitLog((message) => this.store.addLog(task.id, "system", message), () => contextProvider.getMergeRequestContext!({
      taskId: task.id,
      projectId: task.project.id,
      mergeRequestIid,
      trigger: task.trigger,
      selector,
      maxItems: MR_CONTEXT_MAX_ITEMS,
      maxBytes: MR_CONTEXT_MAX_BYTES,
      botUsername: this.config.botUsername,
      ignoredUsers: this.config.ignoredUsers,
      priorityNoteIds: mergeRequestContextPriorityNoteIds(task),
    }));
    // Same as the issue path: redacted before it is persisted, since the stored
    // blob holds every selected discussion note body verbatim.
    const saved = await this.store.saveGitLabContextSnapshot(
      redactDeep(snapshot, this.persistRedactorFor([])),
    );
    await this.store.addLog(task.id, "system", `GitLab merge request context snapshot saved: ${saved.contextSnapshotId}`);
    return saved as MergeRequestContextSnapshot;
  }

  private async prepareAxAskPublishedReview(task: Task, signal: AbortSignal, reviewTaskId?: string): Promise<AxPublishedReviewEvidence | undefined> {
    const gitlab = this.preparation.gitlabClient;
    if (!gitlab?.getCurrentUser || !gitlab.getMergeRequest || !gitlab.getMergeRequestDiscussion) return;
    const { loadAxMrAskPublishedReview } = await import("./runtime/ax/review/ax-mr-ask-published-review.ts");
    const redactor = this.persistRedactorFor([]);
    return loadAxMrAskPublishedReview({
      task, signal, reviewTaskId,
      store: this.store, botUsername: this.config.botUsername, redact: value => redactor.redact(value),
      gitlab: {
        getCurrentUser: gitlab.getCurrentUser.bind(gitlab),
        getMergeRequest: gitlab.getMergeRequest.bind(gitlab),
        getMergeRequestDiscussion: gitlab.getMergeRequestDiscussion.bind(gitlab),
        getMergeRequestNote: gitlab.getMergeRequestNote?.bind(gitlab),
      },
    }).catch(error => {
      signal.throwIfAborted();
      if (classifyGitLabReportError(error).retryable) {
        throw new AxPublicQuestionAuthorizationUnavailable("GitLab 暂时无法读取已发布的评审意见", { cause: error });
      }
      throw error;
    });
  }

  private async prepareRunnerContextReuse(
    task: Task,
    runOwner: string,
    /** Phase 2 2.3-6b-3: set for a read-only snapshot task prepared on AX (prepareAxSnapshotTask). */
    axSnapshot?: { ax: WorkerAxRuntime; signal: AbortSignal },
  ): Promise<RunnerContextPreparation> {
    if (task.trigger === "SESSION_ASK" && this.axFor(task)) return { task };
    const reuse = runnerContextReuseFromPayload(task.payload);
    if (!reuse) {
      return { task };
    }
    // Before resolvePlanRevisionContext, which refuses every AX context but a plan revision's.
    if (axSnapshot && reuse.inheritContext && reuse.target === "mr_review" && reuse.previous?.taskId) {
      return this.prepareAxSnapshotResume(task, runOwner, reuse, axSnapshot.ax, axSnapshot.signal);
    }
    const resolvedReuse: ResolvedRunnerContextReuse = {
      ...reuse,
      previous: await this.resolvePlanRevisionContext(reuse, task),
    };
    if (this.axFor(task) && reuse.inheritContext && resolvedReuse.previous && (isAxTextTaskContext(task, reuse) || isAxIssuePlanText(task, reuse))) {
      const failedReason = "AX runs this task in a new sandbox; the previous native session is not resumed";
      await this.store.addLog(task.id, "system",
        `Inherited context from task ${resolvedReuse.previous.taskId ?? "unknown"} as text: ${failedReason}`).catch(() => undefined);
      return { task, contextReuse: { ...resolvedReuse, nativeResume: { attempted: false, succeeded: false, failedReason, fallbackUsed: true } } };
    }
    // AX never resumes a native session: no host-side Codex history exists.
    if (this.axFor(task) || !reuse.inheritContext || !reuse.previous) {
      return { task, contextReuse: resolvedReuse };
    }

    const nativeResume = await this.tryPrepareNativeResume(task, reuse, resolvedReuse.previous);
    if (!nativeResume) {
      return { task, contextReuse: resolvedReuse };
    }
    if (nativeResume.sessionId && !nativeResume.status.fallbackUsed) {
      return {
        task,
        contextReuse: resolvedReuse,
        codexResumeSessionId: nativeResume.sessionId,
        codexResumeSessionFilePath: nativeResume.sessionFilePath,
        gatewayHistory: nativeResume.gatewayHistory,
      };
    }
    const payloadReuse: RunnerContextReuse = {
      ...reuse,
      nativeResume: nativeResume.status,
    };
    const nextTask = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
      payload: mergeRunnerContextReusePayload(task.payload, payloadReuse),
    }) ?? task;
    return {
      task: nextTask,
      contextReuse: {
        ...resolvedReuse,
        nativeResume: nativeResume.status,
      },
    };
  }

  /**
   * Phase 2 2.3-6b-3: a review view on AX resumes its review's Codex session, read in the review's own sandbox
   * (ax-source-sandbox-read.ts). As Docker (tryPrepareNativeResume): only Codex; a session that cannot be resumed starts
   * cold, its reason logged and recorded as nativeResume. A source that cannot be read (busy, unavailable, its identity
   * changed) fails the view with an explanation instead of starting it cold (docs/design/review-view-ax-continuation.md
   * Q3). The previous task's logs and GitLab snapshot are the text context, as for AX's other inherited contexts.
   */
  private async prepareAxSnapshotResume(task: Task, runOwner: string, reuse: RunnerContextReuse, ax: WorkerAxRuntime,
    signal: AbortSignal): Promise<RunnerContextPreparation> {
    const previous = reuse.previous!;
    const contextReuse: ResolvedRunnerContextReuse = { ...reuse, previous: await this.resolveAxTaskContext(previous, task) };
    if (task.agent !== "codex") return { task, contextReuse };
    // The run's credential as tryPrepareNativeResume resolves it (resolveCodexHistoryDir): providerResolved is stamped later.
    const credentialId = (await Promise.resolve().then(() => this.preparation.resolveCredentialAttribution?.(task)).catch(() => undefined))?.credentialId
      ?? providerResolvedFromTask(task)?.credentialId;
    const history = await ax.readReviewSourceSessionHistory({ task, sourceTaskId: previous.taskId!, credentialId,
      workspace: task.workspacePath!, signal, log: (message) => this.store.addLog(task.id, "system", message) });
    if (history.status === "resumed") {
      await this.store.addLog(task.id, "system", `AX review session ${history.sessionId} read from task ${previous.taskId}`);
      return { task, contextReuse, codexResumeSessionId: history.sessionId, axResumeFiles: history.files };
    }
    const nativeResume: NativeResumeStatus = { attempted: true, succeeded: false, failedReason: axNativeResumeFallbackReason(history.reason), fallbackUsed: true };
    await this.store.addLog(task.id, "system", `${NATIVE_RESUME_FALLBACK_PREFIX}: ${nativeResume.failedReason}`);
    const nextTask = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
      payload: mergeRunnerContextReusePayload(task.payload, { ...reuse, nativeResume }),
    }) ?? task;
    return { task: nextTask, contextReuse: { ...contextReuse, nativeResume } };
  }

  /**
   * Phase 2 2.3-6b-4: reads back the Codex session a finished AX round left in its own execution (the history every
   * Codex AX execution exports, docker/ax-session-history.mjs) and carries it to the next rounds, which resume or fork
   * it (docs/design/review-view-ax-continuation.md §3.4). The source is this task, so its workspace is both the history's
   * and the next round's. A session that cannot be carried is only logged; the round that would use it starts cold.
   */
  private async carryAxRoundSession(taskId: string, stage: string, ax: WorkerAxRuntime,
    carried: NonNullable<TaskRunState["axCarriedSessions"]>, log: (message: string) => void, currentSecrets: string[]): Promise<void> {
    carried.latest = undefined;
    try {
      const history = await ax.readRoundSessionHistory(taskId, stage, currentSecrets);
      if (history.status !== "resumed") {
        log(`AX session of stage ${stage} not carried: ${history.reason}`);
        return;
      }
      carried.files.set(history.sessionId, history.file);
      carried.latest = history.sessionId;
    } catch (error) {
      log(`AX session of stage ${stage} not carried: ${messageFromError(error)}`);
    }
  }

  private async resolvePlanRevisionContext(
    reuse: RunnerContextReuse,
    task: Task,
    substrateTextOnly = false,
  ): Promise<ResolvedPlanRevisionContext | undefined> {
    const previous = reuse.previous;
    if (!previous) {
      return undefined;
    }
    if (substrateTextOnly || this.axFor(task)) {
      if (!reuse.inheritContext) return undefined;
      if (substrateTextOnly && (previous.source !== "plan_artifact" || previous.sessionId || previous.staleLifecycleReference)) {
        throw new Error("Substrate plan revision requires its pinned persisted source");
      }
      if (!reuse.nativeResume && isAxIssuePlanText(task, reuse)) {
        return resolveAxIssuePlanText(this.store, task, previous, this.persistRedactorFor([]));
      }
      if (!reuse.nativeResume && isAxTextTaskContext(task, reuse)) return this.resolveAxTaskContext(previous, task);
      if (task.trigger !== "MR_FIX_PLAN_REVISED" || reuse.target !== "mr_fix_plan" || previous.source !== "plan_artifact" || reuse.nativeResume) {
        throw new Error("AX plan revision requires a pinned MR plan artifact without native resume");
      }
      const backend = substrateTextOnly ? "Substrate" : "AX";
      const artifact = previous.artifactId ? await this.store.getMergeRequestPlanArtifact(previous.artifactId) : undefined;
      const revision = (task.payload as { mrFixPlan?: { previousArtifactId?: string; previousPlanHash?: string; previousTaskId?: string; previousContextSource?: string } } | undefined)?.mrFixPlan;
      if (!artifact || artifact.id !== previous.artifactId || artifact.taskId !== previous.taskId ||
          artifact.projectId !== task.project.id || artifact.mergeRequestIid !== task.mergeRequest?.iid ||
          artifact.projectId !== previous.projectId || artifact.mergeRequestIid !== previous.mergeRequestIid ||
          artifact.headSha !== previous.headSha || artifact.generation !== previous.generation || artifact.planHash !== previous.planHash ||
          (revision?.previousArtifactId !== undefined && revision.previousArtifactId !== artifact.id) ||
          (revision?.previousPlanHash !== undefined && revision.previousPlanHash !== artifact.planHash) ||
          (revision?.previousTaskId !== undefined && revision.previousTaskId !== artifact.taskId) ||
          (revision?.previousContextSource !== undefined && revision.previousContextSource !== previous.source)) {
        throw new Error(`${backend} previous MR plan artifact does not match its pinned reference`);
      }
      const markdown = await readFile(artifact.sourcePath, "utf8").catch(() => {
        throw new Error(`${backend} previous MR plan source is unavailable`);
      });
      if (planHash(markdown) !== artifact.planHash) throw new Error(`${backend} previous MR plan source hash does not match its pinned reference`);
      return { ...previous, sessionId: undefined, contextSnapshotId: undefined, contextFetchedAt: undefined,
        staleLifecycleReference: artifact.generation !== (task.generation ?? 1), planMarkdown: this.persistRedactorFor([]).redact(markdown) };
    }
    const pinnedIssuePlan = reuse.inheritContext && reuse.target === "issue_plan" &&
        task.trigger === "ISSUE_PLAN_REVISED" && previous.source === "plan_artifact"
      ? await readPinnedIssuePlanMarkdown(this.store, task, previous, this.persistRedactorFor([]))
      : undefined;
    const recentLogs = previous.taskId
      ? (await this.store.getLogs(previous.taskId)).slice(-8).map((log) => ({
          stream: log.stream,
          message: log.message,
          timestamp: log.timestamp,
        }))
      : undefined;
    const contextSnapshot = previous.contextSnapshotId
      ? await this.store.getGitLabContextSnapshot(previous.contextSnapshotId)
      : previous.taskId
        ? await this.store.getLatestGitLabContextSnapshotForTask(previous.taskId)
        : undefined;
    return {
      ...previous,
      ...(pinnedIssuePlan ? { planMarkdown: pinnedIssuePlan.markdown, planMarkdownAllowsNativeResume: true as const } : {}),
      ...(recentLogs?.length ? { recentLogs } : {}),
      ...(contextSnapshot ? { contextSnapshot } : {}),
    };
  }

  /**
   * AX has no host-side Codex history to resume, so an MR task that inherits a
   * previous run gets the same persisted package Docker falls back to: the
   * previous task's recent logs and GitLab snapshot, re-read on the server and
   * rendered into the prompt of a new sandbox. The reference comes from the
   * payload, so it must belong to this merge request before any of it is read.
   */
  private async resolveAxTaskContext(previous: PlanRevisionContext, task: Task): Promise<ResolvedPlanRevisionContext> {
    const mismatch = () => new Error("AX previous task context does not belong to this merge request");
    if ((previous.projectId !== undefined && String(previous.projectId) !== String(task.project.id)) ||
        (previous.mergeRequestIid !== undefined && previous.mergeRequestIid !== task.mergeRequest?.iid)) throw mismatch();
    const textOnly = { ...previous, sessionId: undefined };
    const previousTask = previous.taskId ? await this.store.getTask(previous.taskId) : undefined;
    if (!previousTask) return textOnly;
    if (previousTask.id === task.id || previousTask.project.id !== task.project.id || previousTask.mergeRequest?.iid !== task.mergeRequest?.iid) throw mismatch();
    const contextSnapshot = previous.contextSnapshotId
      ? await this.store.getGitLabContextSnapshot(previous.contextSnapshotId)
      : await this.store.getLatestGitLabContextSnapshotForTask(previousTask.id);
    if (contextSnapshot && contextSnapshot.taskId !== previousTask.id) throw mismatch();
    const recentLogs = (await this.store.getLogs(previousTask.id)).slice(-8)
      .map((log) => ({ stream: log.stream, message: log.message, timestamp: log.timestamp }));
    return {
      ...textOnly,
      ...(recentLogs.length ? { recentLogs } : {}),
      ...(contextSnapshot ? { contextSnapshot } : {}),
    };
  }

  private async tryPrepareNativeResume(
    task: Task,
    reuse: RunnerContextReuse,
    previous: ResolvedPlanRevisionContext | undefined,
  ): Promise<NativeResumePreparation | undefined> {
    if (task.agent !== "codex") {
      return undefined;
    }
    // 目录与失效判据必须同源：providerResolved 的盖印晚于本阶段，直接读本任务的
    // payload 会让 current 恒空，换绑凭证的失效分支被「双非空才比较」永久放过。
    const { dir: codexHome, credentialId: currentCredentialId, gateway } = await resolveCodexHistoryDir({
      config: this.config,
      task,
      codexNativeOAuthGateway: this.usesCodexNativeOAuthGateway(task),
      resolveCredentialAttribution: this.preparation.resolveCredentialAttribution,
      getCredential: (id) => this.store.getCredential(id),
    });
    // 上一次的凭证从它自己的落盘结果读：那条任务早已跑完并盖印。
    const previousCredentialId = await this.previousRunCredentialId(previous);
    const binding = nativeResumeBindingForTask(task, reuse.target, previous, currentCredentialId);
    const invalidReason = nativeResumeBindingInvalidReason(binding, task, previous, {
      previous: previousCredentialId,
      current: currentCredentialId,
    });
    const fallback = async (failedReason: string): Promise<NativeResumePreparation> => {
      await this.store.addLog(task.id, "system", `${NATIVE_RESUME_FALLBACK_PREFIX}: ${failedReason}`);
      return {
        status: {
          attempted: true,
          succeeded: false,
          failedReason,
          fallbackUsed: true,
        },
      };
    };
    if (invalidReason) return fallback(invalidReason);

    if (!codexHome && !gateway) {
      return fallback("No credential history directory for this run");
    }

    let gatewayHistory: GatewayHistoryUse | undefined;
    try {
      const cwd = workspaceContainerPathForTask(task);
      let historyDir = codexHome;
      if (gateway) {
        const source = binding.taskId ? await this.store.getTask(binding.taskId) : undefined;
        const route = source && providerResolvedFromTask(source);
        if (source?.agent !== "codex" || source.project.id !== task.project.id ||
            route?.gateway !== gateway || route.credentialId !== currentCredentialId) {
          return fallback("Previous native Codex history cannot be safely transferred to the gateway; falling back to text context");
        }
        const pin = currentCredentialId
          ? await this.preparation.codexGatewayHistory?.prepare(currentCredentialId, { taskId: task.id }) : undefined;
        if (!pin || !currentCredentialId) return fallback("Gateway history is unavailable for this task");
        gatewayHistory = { credentialId: currentCredentialId, pin };
        historyDir = pin.home;
      }
      const result = await findCodexExecSession({ codexHome: historyDir, cwd, binding });
      if (result.status === "found") {
        await this.store.addLog(task.id, "system", `Native Codex resume session matched: ${result.sessionId}`);
        return {
          sessionId: result.sessionId,
          sessionFilePath: result.filePath,
          gatewayHistory,
          status: {
            attempted: true,
            succeeded: false,
            sessionId: result.sessionId,
            fallbackUsed: false,
          },
        };
      }
      await gatewayHistory?.pin.release({ kind: "stopped" }).catch(() => undefined);
      return fallback(result.reason);
    } catch {
      await gatewayHistory?.pin.release({ kind: "stopped" }).catch(() => undefined);
      return fallback("Unable to read the previous Codex session history");
    }
  }

  /**
   * 上一次上下文是哪条凭证跑出来的。那条任务已终态，`providerResolved` 早已盖印，
   * 所以这里读 payload 是可靠的——与本次运行必须现解析（盖印在后）相反。
   */
  private async previousRunCredentialId(
    previous: ResolvedPlanRevisionContext | undefined,
  ): Promise<string | undefined> {
    if (!previous?.taskId) {
      return undefined;
    }
    const previousTask = await this.store.getTask(previous.taskId).catch(() => undefined);
    return previousTask ? providerResolvedFromTask(previousTask)?.credentialId : undefined;
  }

  private async updateNativeResumeSessionBinding(task: Task, sessionFilePath: string | undefined): Promise<void> {
    if (!sessionFilePath) {
      return;
    }
    const target = runnerContextTargetForTask(task);
    if (!target) {
      return;
    }
    const addLog = (message: string) => this.store.addLog(task.id, "system", message).catch(() => undefined);
    try {
      const result = await updateCodexExecSessionBinding({
        filePath: sessionFilePath,
        binding: codexSessionBindingForCurrentTask(task, target, this.currentCredentialIdForBinding(task)),
      });
      if (result.status === "updated") {
        await addLog("Native Codex resume session rebound");
      } else {
        await addLog(`Native Codex resume session rebind skipped: ${result.reason}`);
      }
    } catch {
      await addLog("Native Codex resume session rebind failed");
    }
  }

  /**
   * Persist the prompt composition used for a run so it can be inspected for
   * provenance later. Best-effort: a failure here must not fail the task
   * before the agent has even run, so errors are logged and swallowed.
   */
  private async persistPromptComposition(
    taskId: string,
    composition: ReturnType<typeof buildPromptWithComposition>["composition"] | undefined,
    blockTexts?: PromptBlockText[],
    redactor: SecretRedactor = this.persistRedactorFor([]),
  ): Promise<void> {
    if (!composition) {
      return;
    }
    try {
      await this.store.updateTask(taskId, { promptComposition: composition });
    } catch (error) {
      await this.store
        .addLog(taskId, "system", `Failed to persist prompt composition: ${messageFromError(error)}`)
        .catch(() => undefined);
    }
    if (!blockTexts?.length) {
      return;
    }
    try {
      // Redacted HERE, before the write, and never anywhere else: this is the
      // only place the assembled prompt leaves memory. `contentHash` stays the
      // hash of the ORIGINAL text so it still matches the composition recorded
      // above — the hash proves which prompt ran, the text is for reading.
      await this.store.setPromptBlocks(taskId, blockTexts.map((block) => ({
        ordinal: block.ordinal,
        blockId: block.blockId,
        contentHash: block.contentHash,
        content: redactor.redact(block.content),
      })));
    } catch (error) {
      // Best-effort, like the composition above: prompt text is an
      // observability aid, and losing it must not fail the task.
      await this.store
        .addLog(taskId, "system", `Failed to persist prompt text: ${messageFromError(error)}`)
        .catch(() => undefined);
    }
  }

  private async recordNativeResumeStatus(
    task: Task,
    runOwner: string,
    contextReuse: ResolvedRunnerContextReuse | undefined,
    nativeResume: NativeResumeStatus,
  ): Promise<{ task: Task; contextReuse?: ResolvedRunnerContextReuse }> {
    // Merged into the payload as it is now, not as `task` held it before the run: an AX agent stage records its result
    // (axNativeResult, axNativeStageResults) on the payload while it runs, and writing the older payload back would drop
    // it, so a reclaim would no longer see that the agent ran (2.3-6b-5's fail-closed; !658 review). On Docker the
    // written payload differs only by what reached it meanwhile, which the older one dropped.
    const current = await this.store.getTask(task.id) ?? task;
    const reuse = runnerContextReuseFromPayload(current.payload);
    if (!reuse) {
      return { task, contextReuse };
    }
    const payloadReuse: RunnerContextReuse = {
      ...reuse,
      nativeResume,
    };
    const updatedTask = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
      payload: mergeRunnerContextReusePayload(current.payload, payloadReuse),
    }) ?? task;
    return {
      task: updatedTask,
      contextReuse: {
        ...(contextReuse ?? reuse),
        nativeResume,
      },
    };
  }

  private async annotateStaleIssueContext(task: Task, runOwner?: string): Promise<Task> {
    if (!task.issue || !isIssuePlanTask(task) || !this.preparation.contextProvider?.hasNewerRelevantIssueNote) {
      return task;
    }
    if (hasIssueContextFreshnessWarning(task)) {
      return task;
    }
    const snapshot = await this.store.getLatestGitLabContextSnapshotForTask(task.id);
    if (!snapshot || snapshot.selector !== "issue-plan") {
      return task;
    }
    let stale = false;
    try {
      stale = await this.preparation.contextProvider.hasNewerRelevantIssueNote(snapshot as IssueContextSnapshot);
    } catch (error) {
      await this.store.addLog(
        task.id,
        "system",
        `${UNKNOWN_ISSUE_CONTEXT_FRESHNESS_MESSAGE}: ${messageFromError(error)}`,
      );
      if (task.errorMessage?.includes(UNKNOWN_ISSUE_CONTEXT_FRESHNESS_MESSAGE)) {
        return task;
      }
      return this.annotateIssueContextReportMessage(task, UNKNOWN_ISSUE_CONTEXT_FRESHNESS_MESSAGE, runOwner);
    }
    if (!stale) {
      return task;
    }
    await this.store.addLog(task.id, "system", STALE_ISSUE_CONTEXT_MESSAGE);
    return this.annotateIssueContextReportMessage(task, STALE_ISSUE_CONTEXT_MESSAGE, runOwner);
  }

  private async annotateIssueContextReportMessage(
    task: Task,
    message: string,
    runOwner?: string,
  ): Promise<Task> {
    const patch = { errorMessage: task.errorMessage ? `${task.errorMessage}; ${message}` : message };
    return runOwner
      ? await this.store.updateTaskIfStatusAndRunOwner(task.id, task.status, runOwner, patch) ?? task
      : await this.store.updateTask(task.id, patch);
  }

  processReportRetry(taskId: string, now: Date): Promise<void> {
    if (!this.axLoaded) return this.processReportRetryOwned(taskId, now);
    if (this.axShuttingDown) return Promise.resolve();
    const work = this.processReportRetryOwned(taskId, now);
    this.activeAxWork.add(work);
    const finished = () => { this.activeAxWork.delete(work); };
    void work.then(finished, finished);
    return work;
  }

  private async processReportRetryOwned(taskId: string, now: Date): Promise<void> {
    const task = await this.store.getTask(taskId);
    if (!task || !this.reporter) {
      return;
    }
    const terminalStatusNoteUpdate = isTerminalStatusNoteRetry(task, isReportableStatus);
    if (isRecoverableReportStatus(task.reportStatus) && !isReportableStatus(task.status) && !terminalStatusNoteUpdate) {
      await this.store.updateTask(task.id, invalidReportRetryPatch(task.status));
      return;
    }
    if (!isDueReportSend(task, now)) {
      await this.requeueClaimedReportRetry(task, now);
      return;
    }
    const existingAttempts = task.reportAttempts ?? 0;
    const terminalStatusNoteFallback = terminalStatusNoteUpdate
      ? terminalStatusNoteFallbackReason(task)
      : undefined;
    const claimedTask = await this.store.claimReportRetry(
      task.id,
      existingAttempts,
      task.nextReportAt ?? "",
      new Date(now.getTime() + REPORT_RETRY_CLAIM_TIMEOUT_MS).toISOString(),
    );
    if (!claimedTask) {
      return;
    }
    if (!(await this.armReportRetryClaimWatchdog(claimedTask))) {
      return;
    }
    if (terminalStatusNoteUpdate || isTerminalStatusNoteRetry(claimedTask, isReportableStatus)) {
      await this.processTerminalStatusNoteRetry(claimedTask, now, existingAttempts, terminalStatusNoteFallback);
      return;
    }
    let shouldReport: boolean;
    try {
      shouldReport = await this.shouldReportRetry(claimedTask, existingAttempts);
    } catch (error) {
      throw error;
    }
    if (!shouldReport) {
      return;
    }
    let beforeWriteback: ReviewHooksBeforeWriteback | undefined;
    let reportOutcome: ReviewReportOutcome | undefined;
    let writtenTask: Task | undefined;
    let writtenLogs: AgentLog[] = [];
    try {
      let reportTask = await this.taskReadyForReportWriteback(claimedTask, {
        recoverStaleStatusNoteClaim: true,
      });
      if (!isReportableStatus(reportTask.status)) {
        await this.store.addLog(reportTask.id, "system", `Report retry skipped because task is ${reportTask.status}`);
        return;
      }
      reportTask = await this.annotateStaleIssueContext(reportTask);
      if (isReportSuccessStatus(claimedTask.status)) {
        const logs = await this.agentReportLogs(reportTask);
        // Outside the writeback window on purpose -- see the method comment.
        const diagnostics = await this.persistReviewDiagnosticsBeforeWriteback(reportTask, logs);
        const successTask = reportTask;
        beforeWriteback = await this.reviewHooksBeforeWriteback(successTask, diagnostics, logs);
        await this.withReportWritebackTimeout(async (signal) => {
          reportOutcome = await this.reportSuccess(successTask, logs, Boolean(diagnostics), beforeWriteback, signal);
        });
        writtenTask = successTask;
        writtenLogs = logs;
      } else if (isReportFailureStatus(claimedTask.status)) {
        await this.withReportWritebackTimeout(signal =>
          this.reportFailure(reportTask, reportTask.errorMessage ?? claimedTask.errorMessage ?? "Task failed", signal)
        );
      } else {
        return;
      }
    } catch (error) {
      await this.handleReportWritebackError(claimedTask, error, {
        baseTime: now,
        countAttempt: true,
        existingAttempts,
      });
      return;
    }
    await this.markReportReported(claimedTask, existingAttempts + 1, reportOutcome?.findingDiscussions);
    if (writtenTask) {
      await this.reviewHooksAfterWriteback(writtenTask, beforeWriteback, reportOutcome);
      await this.autoResolveReviewDiscussions(writtenTask, writtenLogs);
    }
  }

  private async processTerminalStatusNoteRetry(
    claimedTask: Task,
    now: Date,
    existingAttempts: number,
    fallbackReasonBeforeClaim?: string,
  ): Promise<void> {
    const status = terminalStatusNoteStatus(claimedTask.status);
    if (!status) {
      await this.updateReportClaim(claimedTask, invalidReportRetryPatch(claimedTask.status));
      return;
    }
    const fallbackReason = fallbackReasonBeforeClaim ?? terminalStatusNoteFallbackReason(claimedTask);
    try {
      const reportTask = await this.taskReadyForReportWriteback(claimedTask, {
        recoverStaleStatusNoteClaim: false,
      });
      let updated = false;
      await this.withReportWritebackTimeout(async () => {
        updated = await updateTerminalStatusNote(
          reportTask.id,
          status,
          fallbackReason,
          this.store,
          this.reporter,
        );
      });
      if (!updated) {
        throw new StatusNoteCreationInProgressError();
      }
    } catch (error) {
      await this.handleReportWritebackError(claimedTask, error, {
        baseTime: now,
        countAttempt: true,
        existingAttempts,
        lastReportError: terminalStatusNotePendingMessage(fallbackReason),
      });
      return;
    }
    await this.markTerminalStatusNoteUpdated(claimedTask, existingAttempts + 1);
  }

  private async reportSuccessWithRetry(task: Task, recentLogs: AgentLog[], now: Date): Promise<void> {
    if (!this.reporter) {
      return;
    }
    const sendingTask = await this.markReportSending(task, now);
    if (!sendingTask) {
      return;
    }
    await this.armInitialReportSendWatchdog(sendingTask);
    let beforeWriteback: ReviewHooksBeforeWriteback | undefined;
    let reportOutcome: ReviewReportOutcome | undefined;
    let writtenTask: Task | undefined;
    try {
      const reportTask = await this.taskReadyForReportWriteback(sendingTask);
      if (!isReportableStatus(reportTask.status)) {
        await this.store.addLog(reportTask.id, "system", `Report writeback skipped because task is ${reportTask.status}`);
        return;
      }
      // Outside the writeback window on purpose -- see the method comment.
      const diagnostics = await this.persistReviewDiagnosticsBeforeWriteback(reportTask, recentLogs);
      beforeWriteback = await this.reviewHooksBeforeWriteback(reportTask, diagnostics, recentLogs);
      await this.withReportWritebackTimeout(async (signal) => {
        reportOutcome = await this.reportSuccess(reportTask, recentLogs, Boolean(diagnostics), beforeWriteback, signal);
      });
      writtenTask = reportTask;
    } catch (error) {
      await this.handleReportWritebackError(sendingTask, error, {
        baseTime: now,
        countAttempt: false,
        existingAttempts: sendingTask.reportAttempts ?? 0,
      });
      return;
    }
    await this.markReportReportedSafely(sendingTask, sendingTask.reportAttempts ?? 0, reportOutcome?.findingDiscussions);
    if (writtenTask) {
      await this.reviewHooksAfterWriteback(writtenTask, beforeWriteback, reportOutcome);
      await this.autoResolveReviewDiscussions(writtenTask, recentLogs);
    }
  }

  private async reportFailureWithRetry(task: Task, errorMessage: string, now: Date): Promise<void> {
    if (!this.reporter) {
      return;
    }
    const sendingTask = await this.markReportSending(task, now);
    if (!sendingTask) {
      return;
    }
    await this.armInitialReportSendWatchdog(sendingTask);
    try {
      const reportTask = await this.taskReadyForReportWriteback(sendingTask);
      if (!isReportableStatus(reportTask.status)) {
        await this.store.addLog(reportTask.id, "system", `Report writeback skipped because task is ${reportTask.status}`);
        return;
      }
      await this.withReportWritebackTimeout(signal => this.reportFailure(reportTask, errorMessage, signal));
    } catch (error) {
      await this.handleReportWritebackError(sendingTask, error, {
        baseTime: now,
        countAttempt: false,
        existingAttempts: sendingTask.reportAttempts ?? 0,
      });
      return;
    }
    await this.markReportReportedSafely(sendingTask, sendingTask.reportAttempts ?? 0);
  }

  private async reportFailure(task: Task, errorMessage: string, signal: AbortSignal): Promise<void> {
    const reporter = this.reporter;
    if (!reporter) return;
    let target = task;
    if (readDockerLiveQuestionPin(task)) target = await this.verifiedDockerLiveQuestionReport(task, signal);
    if (axPublicMrQuestionFromTask(task) && !task.statusNoteId && task.statusNoteState === "RETRYABLE") {
      if (!await this.axPublicMrQuestionAuthorized(task, signal)) {
        throw new AxDeterministicRefusalError("AX 公开问答的 MR、评论或登录授权已变更");
      }
      target = await ensurePublicQuestionStatusNote(task, this.store, reporter, signal);
    }
    await reporter.reportFailure(target, errorMessage);
  }

  private async handleReportWritebackError(
    task: Task,
    error: unknown,
    options: {
      baseTime: Date;
      countAttempt: boolean;
      existingAttempts: number;
      lastReportError?: string;
    },
  ): Promise<void> {
    const lastReportError = options.lastReportError ?? messageFromError(error);
    const reportAttempts = options.countAttempt ? options.existingAttempts + 1 : options.existingAttempts;
    if (error instanceof AxDeterministicRefusalError && !options.lastReportError &&
        isReportSuccessStatus(task.status) && axPublicMrQuestionFromTask(task) &&
        (await this.store.getTask(task.id))?.statusNoteId) {
      const reason = "公开问答未发布，原提问、评审内容或访问授权已变更。";
      // Persist the note-only outcome under the original claim. A retry must
      // never publish the withheld answer if the authorization later changes.
      const noteOnly = await this.updateReportClaim(task, { lastReportError: terminalStatusNotePendingMessage(reason) });
      if (noteOnly) await this.processTerminalStatusNoteRetry(noteOnly, options.baseTime, options.existingAttempts, reason);
      return;
    }
    const classification = classifyGitLabReportError(error);
    const delayMs = classification.retryable ? nextReportDelayMs(reportAttempts) : undefined;
    if (!classification.retryable || delayMs === undefined) {
      await this.updateReportClaim(task, {
        reportStatus: "FAILED_FINAL",
        reportAttempts,
        nextReportAt: undefined,
        lastReportError,
        ...releaseProcessClaimPatch(),
      });
      return;
    }

    const nextReportAt = new Date(options.baseTime.getTime() + delayMs).toISOString();
    if (!this.preparation.enqueueReportRetry) {
      await this.updateReportClaim(task, {
        reportStatus: "FAILED_FINAL",
        reportAttempts,
        nextReportAt: undefined,
        lastReportError: "report retry enqueue unavailable",
        ...releaseProcessClaimPatch(),
      });
      return;
    }

    try {
      if (!this.axShuttingDown) await this.preparation.enqueueReportRetry(task.id, delayMs);
    } catch (enqueueError) {
      await this.updateReportClaim(task, {
        reportStatus: "FAILED_FINAL",
        reportAttempts,
        nextReportAt: undefined,
        lastReportError: messageFromError(enqueueError),
        ...releaseProcessClaimPatch(),
      });
      return;
    }
    await this.updateReportClaim(task, {
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts,
      nextReportAt,
      lastReportError,
      ...releaseProcessClaimPatch(),
    });
  }

  private async markReportReported(task: Task, reportAttempts: number, publishedReviewDiscussions?: Task["publishedReviewDiscussions"]): Promise<void> {
    await this.updateReportClaim(task, {
      reportStatus: "REPORTED",
      reportAttempts,
      nextReportAt: undefined,
      lastReportError: undefined,
      ...(publishedReviewDiscussions ? { publishedReviewDiscussions } : {}),
      ...releaseProcessClaimPatch(),
    });
  }

  private async markTerminalStatusNoteUpdated(task: Task, reportAttempts: number): Promise<void> {
    await this.updateReportClaim(task, {
      reportStatus: "SUPPRESSED",
      reportAttempts,
      nextReportAt: undefined,
      lastReportError: undefined,
      ...releaseProcessClaimPatch(),
    });
  }

  private async taskReadyForReportWriteback(
    task: Task,
    options: ReportWritebackReadinessOptions = {},
  ): Promise<Task> {
    const latestTask = await this.store.getTask(task.id);
    const reportTask = latestTask ?? task;
    if (reportTask.statusNoteState === "CREATING") {
      if (options.recoverStaleStatusNoteClaim) {
        const recoveredTask = await this.store.updateTask(task.id, { statusNoteState: "FAILED" });
        await this.store.addLog(task.id, "gitlab", "Recovered stale GitLab status note creation claim");
        return recoveredTask;
      }
      throw new StatusNoteCreationInProgressError();
    }
    return reportTask;
  }

  private startProcessClaimHeartbeat(
    taskId: string,
    runOwner: string,
    // 2.9 R4a: the task's AX runtime; lane tasks keep the main backend's.
    ax: WorkerAxRuntime | undefined = this.preparation.ax,
  ): () => Promise<void> {
    let pending: Promise<void> | undefined;
    const renewClaim = async (): Promise<void> => {
      try {
        if (ax) {
          await renewAxWorkerClaim(ax, taskId, runOwner, PROCESS_TASK_CLAIM_TIMEOUT_MS);
        } else {
          await this.store.updateTaskIfStatusAndRunOwner(taskId, "RUNNING", runOwner, {
            runClaimUntil: new Date(Date.now() + PROCESS_TASK_CLAIM_TIMEOUT_MS).toISOString(),
          });
        }
      } catch (error) {
        await this.store.addLog(
          taskId,
          "system",
          `Process claim heartbeat failed: ${messageFromError(error)}`,
        ).catch(() => undefined);
      }
    };
    const heartbeat = setInterval(() => {
      if (!ax) {
        void renewClaim();
        return;
      }
      // AX: one renewal at a time, so stop() can wait for the last one.
      if (!pending) pending = renewClaim().finally(() => { pending = undefined; });
    }, PROCESS_TASK_HEARTBEAT_INTERVAL_MS);
    (heartbeat as { unref?: () => void }).unref?.();
    return () => { clearInterval(heartbeat); return pending ?? Promise.resolve(); };
  }

  private startRunnerCancellationWatcher(
    taskId: string,
    runOwner: string,
    abortController: AbortController,
    onCancel: () => void,
    // 2.9 R4a: the task's AX runtime; lane tasks keep the main backend's.
    ax: WorkerAxRuntime | undefined = this.preparation.ax,
    privateQuestion = false,
  ): () => Promise<void> {
    let stopped = false;
    let cancelling = false;
    let pending: Promise<void> | undefined;
    const cancelIfTaskStopped = async (): Promise<void> => {
      if (stopped || cancelling || abortController.signal.aborted) {
        return;
      }
      try {
        const latestTask = await this.store.getTask(taskId);
        if (ax && (stopped || abortController.signal.aborted)) return;
        const sameOwner = latestTask?.status === "RUNNING" && latestTask.runOwner === runOwner;
        // AX: a lapsed lease means a replacement Worker may recover this run;
        // judged on the database clock. Docker keeps the owner check alone.
        const liveLease = !ax || (sameOwner && await isAxWorkerClaimLive(ax, latestTask));
        if (sameOwner && liveLease) {
          return;
        }
        cancelling = true;
        const reason = !latestTask
          ? "task no longer exists"
          : latestTask.status !== "RUNNING"
            ? `task is ${latestTask.status}`
            : sameOwner ? "process claim lease expired" : "process claim owner changed";
        onCancel();
        abortController.abort();
        await this.store.addLog(taskId, "system", `Runner cancellation requested: ${reason}`).catch(() => undefined);
        // A replacement Worker can recover this same PID; only a terminal Task
        // state authorizes stopping the remote process.
        const state = latestTask?.runnerExecution;
        if (ax && latestTask && state &&
            (await import("./prisma-store.ts")).TERMINAL_TASK_STATUSES.some((status) => status === latestTask.status)) {
          const outcome = await ax.cancelSavedProcess(taskId, state.revision);
          if (outcome.status === "stopped") {
            await this.store.addLog(taskId, "system", "AX remote process stop confirmed; terminal credential cleanup still requires reconciliation");
          } else if (outcome.status === "unconfirmed") {
            const message = privateQuestion ? "Private AX remote process stop is unconfirmed" :
              `AX remote process stop is unconfirmed: ${this.persistRedactorFor([ax.workspaceConfig.gitlabToken]).redact(messageFromError(outcome.cause))}`;
            await this.store.addLog(taskId, "system", message).catch(() => undefined);
          }
        }
      } catch (error) {
        await this.store.addLog(
          taskId,
          "system",
          privateQuestion ? "Private AX cancellation watcher failed" : `Runner cancellation watcher failed: ${messageFromError(error)}`,
        ).catch(() => undefined);
      } finally {
        cancelling = false;
      }
    };
    const check = () => {
      if (!ax) {
        void cancelIfTaskStopped();
        return;
      }
      // AX: one check at a time, so stop() can wait for the last one.
      if (!pending) pending = cancelIfTaskStopped().finally(() => { pending = undefined; });
    };
    const watcher = setInterval(check, RUNNER_CANCELLATION_WATCH_INTERVAL_MS);
    (watcher as { unref?: () => void }).unref?.();
    check();
    return () => {
      stopped = true;
      clearInterval(watcher);
      return pending ?? Promise.resolve();
    };
  }

  private async markReportSending(task: Task, now: Date): Promise<Task | undefined> {
    const latestTask = await this.store.getTask(task.id);
    if (!latestTask || !isReportableStatus(latestTask.status)) {
      return undefined;
    }
    if (!(await this.ensureMergeRequestReportEligible(latestTask, latestTask.reportAttempts ?? 0))) {
      return undefined;
    }
    const claimedTask = await this.store.claimReportRetry(
      latestTask.id,
      latestTask.reportAttempts ?? 0,
      latestTask.nextReportAt ?? "",
      new Date(now.getTime() + REPORT_RETRY_CLAIM_TIMEOUT_MS).toISOString(),
    );
    if (!claimedTask) {
      return undefined;
    }
    if (!(await this.ensureMergeRequestReportEligible(claimedTask, claimedTask.reportAttempts ?? 0))) {
      return undefined;
    }
    return claimedTask;
  }

  private async updateReportClaim(task: Task, patch: UpdateTaskPatch): Promise<Task | undefined> {
    if (task.reportStatus !== "SENDING" || !task.nextReportAt) {
      return undefined;
    }
    return this.updateReportState(task, patch);
  }

  private async updateReportState(task: Task, patch: UpdateTaskPatch): Promise<Task | undefined> {
    if (!task.reportStatus) {
      return undefined;
    }
    return this.store.updateTaskIfReportState({
      id: task.id,
      reportStatus: task.reportStatus,
      reportAttempts: task.reportAttempts ?? 0,
      nextReportAt: task.nextReportAt,
      patch,
      ...(canUseRetainedDockerReviewTranscript(task) ? { cleanupRetainedDockerReviewTranscript: true } : {}),
    });
  }

  /** AX only: keep an outward write that outlived its wait visible to shutdown(). */
  private trackAxWork(work: Promise<unknown>): void {
    const pending = work.then(() => undefined, () => undefined);
    this.activeAxWork.add(pending);
    void pending.then(() => { this.activeAxWork.delete(pending); });
  }

  private async withReportWritebackTimeout(write: (signal: AbortSignal) => Promise<void> | undefined): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      const writing = write(controller.signal) ?? Promise.resolve();
      // AX: the timeout ends this wait, not the reporter's in-flight API calls;
      // shutdown drains them too.
      if (this.axLoaded) this.trackAxWork(writing);
      await Promise.race([
        writing,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            const error = new ReportWritebackTimeoutError(REPORT_WRITEBACK_TIMEOUT_MS);
            controller.abort(error);
            reject(error);
          }, REPORT_WRITEBACK_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  private async armInitialReportSendWatchdog(task: Task): Promise<void> {
    if (!this.preparation.enqueueReportRetry) {
      return;
    }
    try {
      if (!this.axShuttingDown) await this.preparation.enqueueReportRetry(task.id, REPORT_RETRY_CLAIM_TIMEOUT_MS);
    } catch (error) {
      await this.store.addLog(
        task.id,
        "system",
        `Report send watchdog enqueue failed: ${messageFromError(error)}`,
      );
    }
  }

  private async armReportRetryClaimWatchdog(task: Task): Promise<boolean> {
    if (!this.preparation.enqueueReportRetry) {
      await this.updateReportClaim(task, {
        reportStatus: "FAILED_FINAL",
        reportAttempts: task.reportAttempts ?? 0,
        nextReportAt: undefined,
        lastReportError: "report retry watchdog enqueue unavailable",
        ...releaseProcessClaimPatch(),
      });
      return false;
    }
    try {
      if (!this.axShuttingDown) await this.preparation.enqueueReportRetry(task.id, REPORT_RETRY_CLAIM_TIMEOUT_MS);
      return true;
    } catch (error) {
      await this.updateReportClaim(task, {
        reportStatus: "FAILED_FINAL",
        reportAttempts: task.reportAttempts ?? 0,
        nextReportAt: undefined,
        lastReportError: `report retry watchdog enqueue failed: ${messageFromError(error)}`,
        ...releaseProcessClaimPatch(),
      });
      return false;
    }
  }

  private async requeueClaimedReportRetry(task: Task, now: Date): Promise<void> {
    if (
      task.reportStatus !== "SENDING" ||
      task.lastReportError !== "report send in progress" ||
      !task.nextReportAt ||
      !this.preparation.enqueueReportRetry
    ) {
      return;
    }
    const delayMs = new Date(task.nextReportAt).getTime() - now.getTime();
    if (!Number.isFinite(delayMs) || delayMs <= 0) {
      return;
    }
    try {
      if (!this.axShuttingDown) await this.preparation.enqueueReportRetry(task.id, delayMs);
    } catch (error) {
      await this.store.addLog(
        task.id,
        "system",
        `Active report send watchdog re-enqueue failed: ${messageFromError(error)}`,
      ).catch(() => undefined);
    }
  }

  private async markReportReportedSafely(task: Task, reportAttempts: number, publishedReviewDiscussions?: Task["publishedReviewDiscussions"]): Promise<void> {
    await this.markReportReported(task, reportAttempts, publishedReviewDiscussions).catch((error) =>
      this.store.addLog(task.id, "system", `Failed to record GitLab report state: ${messageFromError(error)}`)
        .catch(() => undefined)
    );
  }

  /** 会话绑定里记下的本次凭证。 */
  private currentCredentialIdForBinding(task: Task): string | undefined {
    return providerResolvedFromTask(task)?.credentialId;
  }

  private async promoteCodexSessionHistory(
    task: Task,
    recordRunnerLog: (stream: AgentLog["stream"], message: string) => void,
    codexHome: string | undefined,
  ): Promise<{ sessionId?: string; filePath: string } | undefined> {
    if (task.agent !== "codex") {
      return undefined;
    }
    if (!codexHome) {
      recordRunnerLog("system", "Codex exec session promotion skipped: no credential history directory for this run");
      return undefined;
    }

    try {
      const target = runnerContextTargetForTask(task);
      const result = await promoteLatestCodexExecSession({
        codexHome,
        cwd: workspaceContainerPathForTask(task),
        binding: target
          ? codexSessionBindingForCurrentTask(task, target, this.currentCredentialIdForBinding(task))
          : undefined,
      });
      if (result.status === "promoted") {
        recordRunnerLog("system", "Promoted Codex exec session for interactive resume");
        this.emitCodexModel(result.model, recordRunnerLog);
        return { ...(result.sessionId ? { sessionId: result.sessionId } : {}), filePath: result.filePath };
      }
      recordRunnerLog("system", `Codex exec session promotion skipped: ${result.reason}`);
    } catch {
      recordRunnerLog("system", "Codex exec session promotion failed");
    }
    return undefined;
  }

  /**
   * The only place Codex's real model is visible is its rollout file;
   * surfaced as a stdout frame in the shape `parseObservedModels` already
   * reads for Claude.
   */
  private emitCodexModel(model: string | undefined, recordRunnerLog: (stream: AgentLog["stream"], message: string) => void): void {
    if (model) {
      recordRunnerLog("stdout", `${JSON.stringify({ type: "session.model", source: "codex_rollout", model })}\n`);
    }
  }

  private async recordCodexRolloutModel(
    sessionFilePath: string | undefined,
    recordRunnerLog: (stream: AgentLog["stream"], message: string) => void,
  ): Promise<void> {
    if (!sessionFilePath) {
      return;
    }
    try {
      this.emitCodexModel(codexRolloutModel(await readFile(sessionFilePath, "utf8")), recordRunnerLog);
    } catch {
      recordRunnerLog("system", "Codex rollout model unavailable");
    }
  }

  private async ensureIssuePolicyHooks(task: Task): Promise<void> {
    // AX: the Issue workspace lives in the sandbox; its hooks run there
    // (operateAxWriteWorkspace), not through the local workspace provider.
    if (this.axFor(task) && isIssueContextTask(task) && task.workspacePath && task.headSha) {
      if (isIssueImplementationTask(task) && !this.preparation.userAuth) {
        throw new IssuePolicyError("AX issue implementation requires actor write credentials");
      }
      return;
    }
    const provider = this.preparation.workspaceProvider as Partial<WorkerWorkspaceProvider> | undefined;
    const requiredHooks: Array<keyof WorkerWorkspaceProvider> = isIssueImplementationTask(task)
      ? ["isWorkspaceDirty", "discardIssueWorkspace", "commitAndPushIssueBranch"]
      : ["discardIssueWorkspace"];
    if (
      !provider ||
      requiredHooks.some((hook) => typeof provider[hook] !== "function")
    ) {
      throw new IssuePolicyError("issue workspace policy hooks are required");
    }
    if (isIssueImplementationTask(task) && !this.preparation.gitlabClient?.createDraftMergeRequest) {
      throw new IssuePolicyError("GitLab Draft MR client is required for issue implementation");
    }
    if (!task.workspacePath || !task.headSha) {
      throw new IssuePolicyError("issue workspace policy metadata is required");
    }
  }

  private async ensureApprovedMergeRequestPlanFresh(task: Task, runOwner?: string): Promise<void> {
    if (!task.mergeRequest) {
      throw new Error("approved MR plan implementation requires a merge request");
    }
    const approvedPlan = approvedPlanPayload(task);
    const artifact = await this.store.getMergeRequestPlanArtifact(approvedPlan.artifactId);
    if (
      !artifact ||
      artifact.implementationTaskId !== task.id ||
      artifact.planHash !== approvedPlan.planHash ||
      artifact.headSha !== task.headSha ||
      artifact.generation !== (task.generation ?? 1)
    ) {
      await this.cancelRunningTask(task.id, "approved MR plan artifact does not match implementation task", runOwner);
      throw new Error("approved MR plan artifact does not match implementation task");
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (
      lifecycle?.status === "OPEN" &&
      (
        lifecycle.generation !== artifact.generation ||
        (lifecycle.headSha !== undefined && lifecycle.headSha !== artifact.headSha)
      )
    ) {
      await this.cancelRunningTask(task.id, "approved MR plan is stale for current merge request head", runOwner);
      throw new Error("approved MR plan is stale for current merge request head");
    }
  }

  private async publishIssuePlanArtifact(task: Task): Promise<void> {
    const executable = this.config.plannotatorExecutable;
    if (!task.issue || !executable) {
      return;
    }
    // AX recovery may resume after publication: keep the original link.
    const existing = this.axFor(task) || isPinnedSubstrateReview(task)
      ? await this.store.getIssuePlanArtifactForTask(task.id) : undefined;
    if (existing) {
      if ((existing.plannotatorJson as { pending?: boolean } | undefined)?.pending) {
        await this.store.updateIssuePlanArtifactAnnotation({ artifactId: existing.id,
          plannotatorUrl: existing.publicSourceUrl, plannotatorJson: { fallback: true, reason: "recovered_pending_annotation" } });
      }
      return;
    }
    const artifactId = randomUUID();
    const token = generateArtifactAccessToken();
    const publicSourceUrl = buildPublicPlanSourceUrl(this.config.publicBaseUrl, artifactId, token);
    this.validatePublicPlanUrlFor(task, publicSourceUrl);
    const logs = await this.agentReportLogs(task);
    const publishDecision = getPlanArtifactPublishDecision(logs);
    if (publishDecision.unfinishedSubagents.length > 0) {
      await this.store.addLog(
        task.id,
        "system",
        `Plan artifact publication continuing with unfinished subagent warning: ${
          formatPlanArtifactSubagentDetails(publishDecision.unfinishedSubagents)
        }`,
      );
    }
    const source = await writePlanArtifactSource({
      config: this.config,
      task,
      artifactId,
      logs,
    });
    const hash = planHash(source.markdown);
    const artifact = await this.store.createIssuePlanArtifact({
      id: artifactId,
      taskId: task.id,
      projectId: task.project.id,
      issueIid: task.issue.iid,
      planHash: hash,
      sourcePath: source.sourcePath,
      sourceTokenHash: hashArtifactAccessToken(token),
      publicSourceUrl,
      plannotatorUrl: publicSourceUrl,
      plannotatorJson: { pending: true },
    });
    const archiveUrl = buildPlanArchiveUrl(this.config.publicBaseUrl, artifact.id);
    try {
      const annotation = await this.createPlannotatorAnnotation({
        executable,
        artifactId: artifact.id,
        sourcePath: source.sourcePath,
        publicSourceUrl,
      });
      const updated = await this.store.updateIssuePlanArtifactAnnotation({
        artifactId: artifact.id,
        plannotatorUrl: annotation.url,
        plannotatorJson: annotation.json,
      });
      await this.store.addLog(
        task.id,
        "system",
        `Plan archive ready: ${archiveUrl}; annotation: ${updated?.plannotatorUrl ?? annotation.url} (plan hash ${hash})`,
      );
    } catch (error) {
      const errorMessage = redactPlanArtifactSecret(messageFromError(error));
      const updated = await this.store.updateIssuePlanArtifactAnnotation({
        artifactId: artifact.id,
        plannotatorUrl: publicSourceUrl,
        plannotatorJson: {
          fallback: true,
          reason: "plannotator_annotation_failed",
        },
      });
      await this.store.addLog(
        task.id,
        "system",
        `Plan archive ready: ${archiveUrl}; annotation: ${buildLocalPlannotatorProxyUrl(this.config.publicBaseUrl, artifact.id)}; reason: ${summarizePlanAnnotationError(errorMessage)} (plan hash ${hash}, artifact ${updated?.id ?? artifact.id})`,
      );
    }
  }

  private async publishMergeRequestPlanArtifact(task: Task): Promise<void> {
    const executable = this.config.plannotatorExecutable;
    if (!task.mergeRequest || !task.headSha || !executable) {
      return;
    }
    // AX recovery can resume after publication but before Task finalization.
    // Reuse even a superseded artifact so an older task cannot publish again
    // and supersede the current approval target.
    const existing = this.axFor(task) || isPinnedSubstrateReview(task)
      ? await this.store.getMergeRequestPlanArtifactForTask(task.id) : undefined;
    if (existing) {
      if ((existing.plannotatorJson as { pending?: boolean } | undefined)?.pending) {
        await this.store.updateMergeRequestPlanArtifactAnnotation({ artifactId: existing.id,
          plannotatorUrl: existing.publicSourceUrl, plannotatorJson: { fallback: true, reason: "recovered_pending_annotation" } });
      }
      return;
    }
    const artifactId = randomUUID();
    const token = generateArtifactAccessToken();
    const publicSourceUrl = buildPublicPlanSourceUrl(this.config.publicBaseUrl, artifactId, token);
    this.validatePublicPlanUrlFor(task, publicSourceUrl);
    const logs = await this.agentReportLogs(task);
    const publishDecision = getPlanArtifactPublishDecision(logs);
    if (publishDecision.unfinishedSubagents.length > 0) {
      await this.store.addLog(
        task.id,
        "system",
        `MR plan artifact publication continuing with unfinished subagent warning: ${
          formatPlanArtifactSubagentDetails(publishDecision.unfinishedSubagents)
        }`,
      );
    }
    const source = await writePlanArtifactSource({
      config: this.config,
      task,
      artifactId,
      logs,
    });
    const hash = planHash(source.markdown);
    const artifact = await this.store.createMergeRequestPlanArtifact({
      id: artifactId,
      taskId: task.id,
      projectId: task.project.id,
      mergeRequestIid: task.mergeRequest.iid,
      headSha: task.headSha,
      generation: task.generation ?? 1,
      sourceBranch: task.mergeRequest.sourceBranch,
      targetBranch: task.mergeRequest.targetBranch,
      planHash: hash,
      sourcePath: source.sourcePath,
      sourceTokenHash: hashArtifactAccessToken(token),
      publicSourceUrl,
      plannotatorUrl: publicSourceUrl,
      plannotatorJson: { pending: true },
    });
    const archiveUrl = buildPlanArchiveUrl(this.config.publicBaseUrl, artifact.id);
    try {
      const annotation = await this.createPlannotatorAnnotation({
        executable,
        artifactId: artifact.id,
        sourcePath: source.sourcePath,
        publicSourceUrl,
      });
      const updated = await this.store.updateMergeRequestPlanArtifactAnnotation({
        artifactId: artifact.id,
        plannotatorUrl: annotation.url,
        plannotatorJson: annotation.json,
      });
      await this.store.addLog(
        task.id,
        "system",
        `Plan archive ready: ${archiveUrl}; annotation: ${updated?.plannotatorUrl ?? annotation.url} (MR plan hash ${hash})`,
      );
    } catch (error) {
      const errorMessage = redactPlanArtifactSecret(messageFromError(error));
      const updated = await this.store.updateMergeRequestPlanArtifactAnnotation({
        artifactId: artifact.id,
        plannotatorUrl: publicSourceUrl,
        plannotatorJson: {
          fallback: true,
          reason: "plannotator_annotation_failed",
        },
      });
      await this.store.addLog(
        task.id,
        "system",
        `Plan archive ready: ${archiveUrl}; annotation: ${buildLocalPlannotatorProxyUrl(this.config.publicBaseUrl, artifact.id)}; reason: ${summarizePlanAnnotationError(errorMessage)} (MR plan hash ${hash}, artifact ${updated?.id ?? artifact.id})`,
      );
    }
  }

  private async createPlannotatorAnnotation(input: {
    executable: string;
    artifactId: string;
    sourcePath: string;
    publicSourceUrl: string;
  }) {
    if (this.config.plannotatorMode === "local") {
      if (!this.preparation.plannotatorProxy) {
        throw new Error("Local Plannotator proxy is not configured");
      }
      return this.preparation.plannotatorProxy.startAnnotation({
        artifactId: input.artifactId,
        executable: input.executable,
        sourcePath: input.sourcePath,
        publicBaseUrl: this.config.publicBaseUrl,
      });
    }
    return runPlannotatorAnnotate({
      executable: input.executable,
      sourceUrl: input.publicSourceUrl,
    });
  }

  private async finalizeIssueImplementation(task: Task, runOwner: string, signal?: AbortSignal): Promise<void> {
    if (!task.issue || !task.workspacePath) {
      throw new IssuePolicyError("issue implementation requires issue workspace metadata");
    }
    const approvedPlan = isApprovedIssueImplementationTask(task) ? approvedPlanPayload(task) : undefined;
    const artifact = approvedPlan ? await this.store.getIssuePlanArtifact(approvedPlan.artifactId) : undefined;
    if (approvedPlan && (!artifact || artifact.implementationTaskId !== task.id || artifact.planHash !== approvedPlan.planHash)) {
      throw new IssuePolicyError("approved plan artifact does not match implementation task");
    }
    const provider = this.preparation.workspaceProvider as Partial<WorkerWorkspaceProvider> | undefined;
    // 2.9 R4b: the task's own AX runtime (main backend, or the rollout's for a task routed to AX).
    const ax = this.axFor(task);
    if (!ax && !provider?.commitAndPushIssueBranch) {
      throw new IssuePolicyError("issue workspace policy hooks are required");
    }
    // Recovery after Draft MR publication must not commit again after cleanup.
    if (ax && artifact?.draftMergeRequestIid) return;
    const branchName = approvedIssueBranchName(task);
    const targetBranch = task.project.defaultBranch ?? this.config.defaultBranch;
    if (ax) {
      const current = await this.ensureTaskStillRunning(task.id, "Task cancelled before Draft MR recovery", runOwner);
      const receipt = (current.payload as Record<string, unknown>)["axIssueDraftPublication"] as Record<string, unknown> | undefined;
      if (receipt && (typeof receipt !== "object" || Array.isArray(receipt))) throw new Error("AX Issue Draft MR intent is invalid");
      if (receipt && "draftMergeRequestIid" in receipt) {
        if (receipt.projectId !== task.project.id || receipt.sourceBranch !== branchName || receipt.targetBranch !== targetBranch ||
            receipt.taskId !== task.id || receipt.planHash !== artifact?.planHash ||
            typeof receipt.headSha !== "string" || !/^[a-f0-9]{40}$/.test(receipt.headSha) ||
            typeof receipt.draftMergeRequestIid !== "number" || !Number.isSafeInteger(receipt.draftMergeRequestIid) || receipt.draftMergeRequestIid <= 0 ||
            (receipt.draftMergeRequestWebUrl !== undefined && typeof receipt.draftMergeRequestWebUrl !== "string")) {
          throw new Error("AX Issue Draft MR receipt differs from its task");
        }
        if (!await isAxWorkerClaimLive(ax, current)) throw new Error("AX Issue Draft MR recovery requires a live Task claim");
        if (artifact) await this.store.completeIssuePlanDraftMergeRequest({ artifactId: artifact.id,
          draftMergeRequestIid: receipt.draftMergeRequestIid, draftMergeRequestWebUrl: receipt.draftMergeRequestWebUrl as string | undefined });
        return;
      }
    }
    const actorAuth = await this.resolveFinalActorWriteAuthForTask(task, true);
    // The auth resolution above may have slept through a 30s retry window; the
    // task can be cancelled (or reclaimed) meanwhile. Re-check before the first
    // irreversible write so a cancelled task never pushes or opens an MR.
    await this.ensureTaskStillRunning(task.id, "Task cancelled before issue implementation writeback", runOwner);
    if (ax && !actorAuth.ok) {
      throw new IssuePolicyError("AX issue implementation requires actor write credentials");
    }
    const commitInput = {
      project: task.project,
      issue: task.issue,
      workspacePath: task.workspacePath,
      branchName,
      message: approvedIssueCommitSubject(task),
      body: issueImplementationCommitBody(task, artifact, ISSUE_PLANNED_IMPLEMENTATION_LABELS),
      ...(ax ? { preparedHeadSha: task.headSha } : {}),
      ...(ax && actorAuth.ok ? { identity: {
        name: actorAuth.name, email: actorAuth.email, source: isApprovedIssueImplementationTask(task) ? "approval" as const : "trigger" as const,
      } } : {}),
      // OAuth Git-over-HTTPS requires the literal username "oauth2"; using the
      // actor's GitLab username fails when their account has 2FA enabled.
      ...(actorAuth.ok ? { auth: { token: actorAuth.token, username: "oauth2" } } : {}),
    };
    const remote = ax ? await this.operateAxWriteWorkspace(task, runOwner,
      { kind: "commitIssue", input: commitInput }, signal) : undefined;
    const commit = remote?.kind === "commitIssue" ? remote.value : await provider!.commitAndPushIssueBranch!(commitInput);
    if (ax) {
      signal?.throwIfAborted();
      await this.ensureTaskStillRunning(task.id, "Task cancelled before Draft MR creation", runOwner);
    }
    const draftClient = actorAuth.ok
      ? new GitLabClient({ baseUrl: this.config.gitlabUrl, token: actorAuth.token, authType: "bearer" })
      : this.preparation.gitlabClient;
    let recoveredDraft: GitLabCreatedMergeRequest | undefined;
    const publication = { projectId: task.project.id, sourceBranch: commit.branchName, targetBranch,
      headSha: commit.headSha, taskId: task.id, ...(artifact ? { planHash: artifact.planHash } : {}) };
    if (ax && draftClient instanceof GitLabClient) {
      const publicationTask = (await this.store.getTask(task.id))!;
      const intent = (publicationTask.payload as Record<string, unknown>)["axIssueDraftPublication"];
      if (intent && (typeof intent !== "object" || (intent as Record<string, unknown>).planHash !== publication.planHash ||
          Object.entries(publication).some(([key, value]) => (intent as Record<string, unknown>)[key] !== value))) {
        throw new Error("AX Issue Draft MR publication differs from its saved intent");
      }
      recoveredDraft = await draftClient.findIssueImplementationMergeRequest(publication);
      const reconciledTask = await this.ensureTaskStillRunning(task.id, "Task cancelled during Draft MR reconciliation", runOwner);
      if (!await isAxWorkerClaimLive(ax, reconciledTask)) {
        throw new Error("AX Issue Draft MR publication requires a live Task claim");
      }
      if (!recoveredDraft) {
        const current = (await this.store.getTask(task.id))!;
        const payload = current.payload as Record<string, unknown>;
        if (payload["axIssueDraftPublication"]) {
          throw new Error("AX Issue Draft MR publication is unconfirmed; waiting for reconciliation");
        }
        const saved = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
          payload: { ...payload, axIssueDraftPublication: publication },
        });
        if (!saved) throw new Error("AX Issue Draft MR publication lost its Task claim");
      }
    }
    // A recovered Draft MR was already created with its reviewers; only a new one is assigned.
    const reviewerIds = recoveredDraft ? undefined : await this.issueImplementationReviewerIds(task);
    const draft = recoveredDraft ?? await draftClient?.createDraftMergeRequest({
      projectId: task.project.id,
      sourceBranch: commit.branchName,
      targetBranch,
      title: `Draft: ${task.issue.title ?? `Resolve issue #${task.issue.iid}`}`,
      description: issueImplementationDraftDescription(task, artifact, ISSUE_PLANNED_IMPLEMENTATION_LABELS,
        artifact ? planReviewUrl(artifact, this.config.publicBaseUrl) : undefined),
      removeSourceBranch: true,
      ...(reviewerIds ? { reviewerIds } : {}),
    });
    if (!draft) {
      throw new IssuePolicyError("GitLab Draft MR client did not return a merge request");
    }
    if (ax) {
      const current = await this.ensureTaskStillRunning(task.id, "Task cancelled after Draft MR creation", runOwner);
      if (!await isAxWorkerClaimLive(ax, current)) throw new Error("AX Issue Draft MR receipt requires a live Task claim");
      const saved = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        payload: { ...(current.payload as Record<string, unknown>), axIssueDraftPublication: { ...publication,
          draftMergeRequestIid: draft.iid, ...(draft.webUrl ? { draftMergeRequestWebUrl: draft.webUrl } : {}) } },
      });
      if (!saved) throw new Error("AX Issue Draft MR receipt lost its Task claim");
    }
    if (artifact) {
      await this.store.completeIssuePlanDraftMergeRequest({
        artifactId: artifact.id,
        draftMergeRequestIid: draft.iid,
        draftMergeRequestWebUrl: draft.webUrl,
      });
    }
    await this.store.addLog(
      task.id,
      "gitlab",
      `Draft merge request created: !${draft.iid}${draft.webUrl ? ` ${draft.webUrl}` : ""}`,
    );
  }
  /**
   * `ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED`: the bot as the Draft MR's
   * reviewer, so the ordinary "bot assigned as reviewer" webhook path reviews
   * it. The MR is created with the actor's token, so that event's actor is not
   * the bot and it takes the plain assigned-review branch. Best effort: when
   * the bot's id is unavailable the MR is created without a reviewer and the
   * implementation still succeeds.
   */
  private async issueImplementationReviewerIds(task: Task): Promise<number[] | undefined> {
    if (!this.config.issueImplementationBotReviewerEnabled) return undefined;
    if ((this.config.mergeRequestReviewTrigger ?? "reviewer") !== "reviewer") {
      await this.store.addLog(task.id, "system", "Draft MR bot reviewer skipped: MR_REVIEW_TRIGGER is not reviewer, so a bot reviewer would not start a review");
      return undefined;
    }
    if (this.botReviewerUserId === undefined) {
      try {
        const user = await this.preparation.gitlabClient?.getCurrentUser?.();
        if (typeof user?.id === "number" && user.id > 0 && (!user.username || user.username === this.config.botUsername)) {
          this.botReviewerUserId = user.id;
        }
      } catch (error) {
        await this.store.addLog(task.id, "system", `Draft MR bot reviewer lookup failed: ${messageFromError(error)}`);
      }
    }
    if (this.botReviewerUserId === undefined) {
      await this.store.addLog(task.id, "system", `Draft MR will be created without the bot as reviewer: GitLab user id of ${this.config.botUsername} is unavailable`);
      return undefined;
    }
    return [this.botReviewerUserId];
  }

  private async recordIssuePlanWorkspaceChanges(task: Task, runOwner: string, signal?: AbortSignal): Promise<void> {
    if (!task.issue || !task.workspacePath || !task.headSha) {
      return;
    }
    const ax = this.axFor(task);
    try {
      const changes = await (ax ?? this.dockerTaskRuntime).observeIssuePlanWorkspace({
        task, runOwner, workspacePath: task.workspacePath, preparedHeadSha: task.headSha,
        redactorFor: (secrets) => this.persistRedactorFor(secrets), signal,
      });
      if (!changes || !hasWorkspaceChanges(changes)) {
        return;
      }
      await this.store.addLog(task.id, "system", formatIssuePlanWorkspaceChangesLog(changes));
    } catch (error) {
      // AX: an unreadable remote workspace keeps the task recoverable instead.
      if (ax) throw error;
      await this.store.addLog(task.id, "system", `Issue plan workspace changes unavailable: ${messageFromError(error)}`);
    }
  }

  private async recordPreservedIssueWorkspace(task: Task): Promise<void> {
    await this.store.addLog(task.id, "system", `Issue implementation workspace preserved for manual recovery: ${task.workspacePath}`);
    if (!task.workspacePath || !task.headSha) return;
    const provider = this.preparation.workspaceProvider as Partial<WorkerWorkspaceProvider> | undefined;
    if (typeof provider?.getWorkspaceChanges !== "function") return;
    try {
      const changes = await provider.getWorkspaceChanges(task.workspacePath, task.headSha);
      await this.store.addLog(task.id, "system", `Preserved issue workspace changes: ${JSON.stringify(changes)}`);
    } catch (error) {
      await this.store.addLog(task.id, "system", `Preserved issue workspace changes unavailable: ${messageFromError(error)}`);
    }
  }

  private async discardIssueWorkspaceBeforeWriteback(task: Task, runOwner: string, signal?: AbortSignal, releaseWriter = false): Promise<void> {
    if (!task.issue || !task.workspacePath) {
      return;
    }
    const ax = this.axFor(task);
    await (ax ?? this.dockerTaskRuntime).discardIssueWorkspace({
      task, runOwner, workspacePath: task.workspacePath,
      redactorFor: (secrets) => this.persistRedactorFor(secrets), signal,
    });
    if (ax && releaseWriter) await ax.finishWorkspaceWriter({ taskId: task.id, runOwner });
  }

  /**
   * Human turns stay visible in task history, but only the final original AUTO
   * turn of a controlled task supplies a report or approval-plan artifact.
   * A recovered Docker review uses the complete report transcript from its receipt.
   */
  private async agentReportLogs(task: Task): Promise<AgentLog[]> {
    const payload = task.payload as Record<string, unknown> | undefined;
    const checkpoint = task.runnerExecution as (NonNullable<Task["runnerExecution"]> & { controlledRuntime?: unknown }) | undefined;
    if (!checkpoint?.controlledRuntime && !payload?.runnerControlledStop && !payload?.runnerControlledBackend) {
      if (canUseRetainedDockerReviewTranscript(task)) {
        const recovered = await this.store.getRetainedDockerReviewReportLogs?.(task);
        if (recovered) return recovered;
      }
      return this.store.getLogs(task.id);
    }
    const current = await this.store.getTask(task.id) ?? task;
    const currentPayload = current.payload as Record<string, unknown> | undefined;
    const currentCheckpoint = current.runnerExecution as (NonNullable<Task["runnerExecution"]> & { controlledRuntime?: unknown }) | undefined;
    // An early sandbox creation intent alone does not mean a controlled native
    // launch occurred (for example, workspace preparation can fail first).
    if (!currentCheckpoint?.controlledRuntime && !currentPayload?.runnerControlledStop) return this.store.getLogs(task.id);
    const ax = this.axFor(task);
    const control = ax?.controlled?.store ?? (ax?.db
      ? new (await import("./task-control.ts")).PrismaTaskControlStore(ax.db, undefined) : undefined);
    const state = await control?.get(task.id), completion = state?.completion;
    if (!control || !completion || state!.taskId !== task.id) throw new Error("Controlled task report requires its durable final AUTO completion");
    const logs = await control.getControlledReportLogs({ taskId: task.id, turnId: completion.turnId, epoch: completion.epoch, logCursor: completion.logCursor });
    const issuePlan = Boolean(current.issue && isIssuePlanTask(current)), mrPlan = Boolean(current.mergeRequest && isMergeRequestPlanTask(current));
    const metadata: AgentLog[] = [];
    if (issuePlan) {
      // These notices are emitted by server postflight, outside the native
      // turn. Preserve only a parsed notice for this task's prepared HEAD.
      for (const log of [...await this.store.getLogs(current.id)].reverse()) {
        if (log.taskId !== current.id || log.stream !== "system") continue;
        const notice = extractLatestIssuePlanWorkspaceChanges([log]);
        if (!notice || notice.preparedHeadSha !== current.headSha || !/^[a-f0-9]{40}$/.test(notice.currentHeadSha)
          || !Number.isSafeInteger(notice.omittedEntries) || notice.omittedEntries < 0 || !hasWorkspaceChanges(notice)) continue;
        metadata.push(log); break;
      }
    }
    const artifact = issuePlan ? await this.store.getIssuePlanArtifactForTask(current.id)
      : mrPlan ? await this.store.getMergeRequestPlanArtifactForTask(current.id) : undefined;
    // Derive the publication event from the persisted artifact, never from a
    // matching log prefix that could name a different or unpublished plan.
    if (artifact && artifact.taskId === current.id && artifact.projectId === current.project.id && /^[a-f0-9]{64}$/.test(artifact.planHash)
      && ("issueIid" in artifact ? issuePlan && artifact.issueIid === current.issue!.iid
        : mrPlan && artifact.mergeRequestIid === current.mergeRequest!.iid && artifact.headSha === current.headSha
          && artifact.generation === (current.generation ?? 1) && artifact.sourceBranch === current.mergeRequest!.sourceBranch && artifact.targetBranch === current.mergeRequest!.targetBranch)
      && (artifact.plannotatorJson as { pending?: boolean } | undefined)?.pending !== true) {
      const archiveUrl = buildPlanArchiveUrl(this.config.publicBaseUrl, artifact.id);
      const annotationUrl = planReviewUrl(artifact, this.config.publicBaseUrl);
      try {
        if (!annotationUrl) throw new Error("Plan annotation is pending");
        validatePublicPlanUrl(archiveUrl); validatePublicPlanUrl(annotationUrl);
        metadata.push({ id: `controlled-plan-${artifact.id}`, taskId: current.id, stream: "system", timestamp: artifact.updatedAt,
          message: `Plan archive ready: ${archiveUrl}; annotation: ${annotationUrl} (plan hash ${artifact.planHash})` });
      } catch { /* Invalid publication metadata cannot supply a report link. */ }
    }
    return [...logs, ...metadata];
  }

  /** Run an AX workspace write operation with the task's credentials redacted. */
  private async operateAxWriteWorkspace(task: Task, runOwner: string, operation: import("./runtime/ax/workspace/ax-workspace-types.ts").AxWorkspaceOperation, signal?: AbortSignal) {
    const ax = this.axFor(task)!;
    const current = await this.store.getTask(task.id) ?? task;
    const { readAxMrAgentResult } = await import("./runtime/ax/credentials/ax-credential-reservation.ts");
    const payload = current.payload as {
      axNativeResult?: Parameters<typeof readAxMrAgentResult>[0];
      runnerControlledStop?: import("./task-controlled-retention.ts").TaskControlledStopAttestation;
    } | undefined;
    const native = readAxMrAgentResult(payload?.axNativeResult ?? null);
    // Rebase proof replaces the live checkpoint before publication. The stop
    // attestation keeps the original execution binding for both operations.
    const stopped = task.trigger === "CI_REBASE" ? payload?.runnerControlledStop?.record : undefined;
    const tokens = native ? await (await import("./runtime/ax/credentials/ax-credential-refresh.ts"))
      .readAxExecutionCredentialTokens(ax.guest, native.execution, task.agent, stopped) : [];
    const redactor = this.persistRedactorFor([...tokens,
      ...((operation.kind === "commitIssue" || operation.kind === "publishVerifiedRebase") && operation.input.auth
        ? [operation.input.auth.token] : [])]);
    const result = await operateAxWorkerWorkspace(ax, {
      store: this.store, task, runOwner, stage: `${task.trigger === "CI_REBASE" ? "rebase" : "issue"}-${operation.kind}`,
      redactor, signal,
    }, operation);
    return redactDeep(result, redactor);
  }

  private async discardPreparedIssueWorkspace(taskId: string, workspacePath: string): Promise<void> {
    const provider = this.preparation.workspaceProvider as Partial<WorkerWorkspaceProvider> | undefined;
    if (typeof provider?.discardIssueWorkspace !== "function") {
      return;
    }
    await provider.discardIssueWorkspace(workspacePath).catch((error) =>
      this.store.addLog(taskId, "system", `Failed to discard issue workspace: ${messageFromError(error)}`)
        .catch(() => undefined)
    );
  }





  private async tokenUsageBaselineLogs(task: Task): Promise<AgentLog[]> {
    const previousTaskId = runnerContextReuseFromPayload(task.payload)?.previous?.taskId;
    return previousTaskId ? this.store.getLogs(previousTaskId) : [];
  }

  /**
   * Persists the review extraction diagnostics on their OWN time budget,
   * before the caller enters the 45s GitLab writeback window.
   *
   * Issue #58 review: running this inside `withReportWritebackTimeout` meant a
   * slow DB and a slow GitLab shared one budget. Their combined latency could
   * blow the 45s window, and the resulting `ReportWritebackTimeoutError`
   * schedules a retry that re-sends the already-created review discussions --
   * which are NOT idempotent. The diagnostics are derived purely from the
   * agent logs, so they are computed and written here, outside that window;
   * `persistReviewExtractionOutcome` bounds itself to
   * FUNNEL_PERSIST_TIMEOUT_MS and swallows its own errors, so this can neither
   * consume the GitLab budget nor abort the report.
   */
  private async persistReviewDiagnosticsBeforeWriteback(task: Task, logs: AgentLog[]): Promise<ReviewReportOutcome | undefined> {
    // Guarded rather than called directly: `reviewOutcomeFor` is an optional
    // seam on the reporter interface, and the many partial test doubles (and
    // any future reporter implementation) need not provide it.
    const outcome = this.reporter?.reviewOutcomeFor?.(task, logs);
    if (!outcome) {
      return undefined;
    }
    await this.persistReviewExtractionOutcome(task, outcome);
    return outcome;
  }

  /** A system log line on `task` for the review hook dispatch; never throws. */
  private reviewHookLog(task: Task): (message: string) => Promise<unknown> {
    return (message) => this.store.addLog(task.id, "system", message).catch(() => undefined);
  }

  /**
   * A review starts (workspace prepared, before the agent): each module's onReviewStarted, not awaited — the
   * review view queues its hover pre-warm here (review-view-design §18.8.5). Never fails or delays the review.
   */
  private reviewHooksStarted(task: Task): void {
    startReviewHooks(this.preparation.reviewLifecycle, task, this.reviewHookLog(task));
  }

  /**
   * Before a review's writeback, outside the GitLab window: each module's beforeWriteback in registration
   * order (the review view decides its row and link here, review-view-design §2.4). The review is written back either way.
   */
  private async reviewHooksBeforeWriteback(
    task: Task,
    diagnostics: ReviewReportOutcome | undefined,
    logs: AgentLog[],
  ): Promise<ReviewHooksBeforeWriteback | undefined> {
    // The counts a module may read, and the parsed comments by index (the project profile's output filter drops by
    // index, 1.2 P3-1). Parsing is pure; a reporter without the seam gives none, as the filter used to see.
    const extraction = {
      parsedBlocks: diagnostics?.funnel.parsedBlocks ?? 0,
      parseFailed: Boolean(diagnostics?.parseFailure),
      comments: this.reporter?.reviewCommentsFor?.(task, logs) ?? [],
    };
    return dispatchBeforeWriteback(this.preparation.reviewLifecycle, task, extraction, this.reviewHookLog(task));
  }

  /**
   * After a successful writeback: each module's afterWriteback in registration order, with its own state. Best effort.
   * The profile counts the rules the published findings cited here (1.2 P3-2; was the worker's recordProfileCitations).
   */
  private async reviewHooksAfterWriteback(
    task: Task,
    before: ReviewHooksBeforeWriteback | undefined,
    outcome: ReviewReportOutcome | undefined,
  ): Promise<void> {
    await dispatchAfterWriteback(this.preparation.reviewLifecycle, task, before, {
      ...(outcome?.findingDiscussions ? { findingDiscussions: outcome.findingDiscussions } : {}),
      ...(outcome?.profileCitedSeqs ? { citedSeqs: outcome.profileCitedSeqs } : {}),
    }, this.reviewHookLog(task));
  }

  private async reportSuccess(
    task: Task,
    logs: AgentLog[],
    alreadyPersisted = false,
    hooks?: Pick<ReviewHooksBeforeWriteback, "entryLink" | "dropCommentIndexes" | "summaryLines">,
    signal: AbortSignal = AbortSignal.timeout(REPORT_WRITEBACK_TIMEOUT_MS),
  ): Promise<ReviewReportOutcome | undefined> {
    const publicQuestion = axPublicMrQuestionFromTask(task);
    if (publicQuestion && !await this.axPublicMrQuestionAuthorized(task, signal)) {
      throw new AxDeterministicRefusalError("AX 公开问答的 MR、评论或登录授权已变更");
    }
    const baselineLogs = await this.tokenUsageBaselineLogs(task);
    const reviewViewUrl = hooks?.entryLink?.url;
    // The modules' writeback hooks decided before the window which findings stay off GitLab and which lines end
    // the summary (the project profile's output filter and upstream impact line, 1.2 P3-1).
    const options = {
      ...(baselineLogs.length > 0 ? { baselineLogs } : {}),
      ...(reviewViewUrl ? { reviewViewUrl } : {}),
      ...(reviewViewUrl && hooks?.entryLink?.deferred ? { reviewViewDeferred: true } : {}),
      ...(hooks?.dropCommentIndexes?.length ? { hiddenFindingIndexes: hooks.dropCommentIndexes } : {}),
      ...(hooks?.summaryLines?.length ? { footerLines: hooks.summaryLines } : {}),
    };
    let target = task;
    if (readDockerLiveQuestionPin(task)) target = await this.verifiedDockerLiveQuestionReport(task, signal);
    if (publicQuestion && this.reporter) {
      const fingerprint = axPublicMrQuestionEvidenceHash(task);
      if (!fingerprint) throw new AxDeterministicRefusalError("AX 公开问答缺少原始评审意见绑定");
      const published = await this.prepareAxAskPublishedReview(task, signal, publicQuestion.reviewTaskId);
      if (published?.fingerprint !== fingerprint) {
        throw new AxDeterministicRefusalError("AX 公开问答引用的评审意见或答复已变更或删除");
      }
      if (!task.statusNoteId) {
        target = await ensurePublicQuestionStatusNote(task, this.store, this.reporter, signal);
        const currentEvidence = await this.prepareAxAskPublishedReview(target, signal, publicQuestion.reviewTaskId);
        if (currentEvidence?.fingerprint !== fingerprint) {
          throw new AxDeterministicRefusalError("AX 公开问答引用的评审意见或答复已变更或删除");
        }
      }
      if (!await this.axPublicMrQuestionAuthorized(target, signal)) {
        throw new AxDeterministicRefusalError("AX 公开问答的 MR、评论或登录授权已变更");
      }
      const latest = await this.store.getTask(task.id);
      signal.throwIfAborted();
      if (!latest || latest.status !== task.status || latest.reportStatus !== "SENDING" ||
          latest.nextReportAt !== task.nextReportAt || latest.statusNoteId !== target.statusNoteId ||
          latest.headSha !== task.headSha || latest.generation !== task.generation ||
          axPublicMrQuestionEvidenceHash(latest) !== fingerprint) {
        throw new AxDeterministicRefusalError("AX 公开问答在回写前失去了原始任务或评论绑定");
      }
    }
    const outcome = Object.keys(options).length > 0
      ? await this.reporter?.reportSuccess(target, logs, options)
      : await this.reporter?.reportSuccess(target, logs);
    if (outcome && !alreadyPersisted) {
      // Fallback path only: reached when the reporter does not expose
      // `reviewOutcomeFor`, so nothing was written before the writeback window
      // opened. When the pre-writeback write DID run we deliberately skip this
      // one -- repeating it inside the 45s GitLab budget is exactly the
      // DB-latency-plus-GitLab-latency stacking that issue #58's review
      // flagged, and the two writes carry identical data anyway.
      //
      // Best-effort: the GitLab report has already succeeded, so neither a
      // persistence failure nor a hang here may bubble up into
      // reportSuccessWithRetry's retry logic (that would resend the
      // non-idempotent review discussions).
      //
      // The funnel and the parse-failure record are written in the SAME patch:
      // both are observability for the same extraction pass, and a single write
      // means a failure can never leave the two halves inconsistent.
      await this.persistReviewExtractionOutcome(task, outcome);
    }
    return outcome;
  }

  private async persistReviewExtractionOutcome(task: Task, outcome: ReviewReportOutcome): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const writing = this.store.updateTask(task.id, {
        reviewExtractionFunnel: outcome.funnel,
        // Always present in the patch so that a clean re-run clears a stale
        // failure from a previous attempt rather than leaving it pinned.
        reviewParseFailure: outcome.parseFailure,
      });
      if (this.axLoaded) this.trackAxWork(writing);
      await Promise.race([
        writing,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            reject(new Error(`review extraction funnel write timed out after ${FUNNEL_PERSIST_TIMEOUT_MS}ms`));
          }, FUNNEL_PERSIST_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      await this.store
        .addLog(task.id, "system", `Failed to record review extraction funnel: ${messageFromError(error)}`)
        .catch(() => undefined);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  private async prepareTask(
    task: Task,
    runOwner: string,
    credential?: CredentialAttributionWithMethod,
    signal?: AbortSignal,
    admittedCredential?: AdmittedCredential,
    onRetainedCredential?: (close: () => Promise<void>) => void,
  ): Promise<Task> {
    if (this.axFor(task)) {
      return this.prepareAxTask(task, runOwner, credential, signal);
    }
    if (!task.triggerActor) {
      const triggerActor = actorIdentityFromTaskPayload(task.payload, this.config.gitlabUrl);
      if (triggerActor) task = await this.store.updateTask(task.id, { triggerActor });
    }
    if (task.mergeRequest) {
      return this.prepareMergeRequestTask(task, runOwner, credential, admittedCredential, onRetainedCredential);
    }
    if (task.issue) {
      return this.prepareIssueTask(task, runOwner);
    }
    if (task.trigger === "PROFILE_HARVEST" || task.trigger === "PROFILE_CHANGE_NOTICE") {
      // The prompt is self-contained; no skill package has a use for it.
      await this.store.setSkills(task.id, []);
      return (await this.store.getTask(task.id)) ?? task;
    }
    await this.refreshSkills(task);
    return (await this.store.getTask(task.id)) ?? task;
  }

  /**
   * AX only: pins the MR HEAD, creates (or re-attaches) the task's sandbox and
   * prepares its workspace there. Controlled tasks use the controlled sandbox;
   * Issue implementation pushes and publishes its Draft MR from its own
   * sandbox. Docker is never a fallback. An approved Issue implementation must still match its
   * approved plan artifact before preparation starts.
   */
  private async prepareAxTask(task: Task, runOwner: string, credential?: CredentialAttributionWithMethod, signal?: AbortSignal): Promise<Task> {
    signal?.throwIfAborted();
    const ax = this.axFor(task)!;
    const publicQuestion = axPublicMrQuestionFromTask(task);
    if (task.trigger === "SESSION_ASK" && !publicQuestion) {
      throw new AxDeterministicRefusalError("旧 AX /ask 任务只能恢复原有执行");
    }
    if (task.trigger === "SESSION_ASK" && (credential?.method !== "oauth" ||
        credential.credentialId !== publicQuestion?.credentialId || !await this.axAskScopeCurrent(task, runOwner))) {
      throw new AxDeterministicRefusalError("AX /ask 缺少当前公开评审、登录授权或原凭证");
    }
    const issuePlan = task.issue && !task.mergeRequest && isIssueContextTask(task);
    // Slash tasks do not carry an initial SHA. Pin GitLab's current HEAD before
    // remote preparation, which verifies that the fetched branch still matches it.
    // Enqueue copies an open MR lifecycle's workspace so Docker reuses its retained
    // container. On AX that path belongs to an earlier Task's sandbox; a Task with no
    // AX route of its own has never prepared it and gets a fresh workspace instead.
    const lifecycleWorkspace = Boolean(task.workspacePath) && !task.runnerExecution && !task.containerId &&
      !["runnerSandbox", "runnerControlledBackend"].some(key => Object.prototype.hasOwnProperty.call(task.payload ?? {}, key));
    const canPrepareSlashHead = ["SLASH_REVIEW", "SLASH_FIX"].includes(task.trigger) && (!task.workspacePath || lifecycleWorkspace);
    const mrTask = task.mergeRequest && (task.headSha || canPrepareSlashHead) && (publicQuestion || ["SLASH_REVIEW", "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "MR_REVIEW_FOLLOWUP"].includes(task.trigger) ||
      isMergeRequestPlanTask(task) || (isStandaloneMergeRequestFixTask(task) && taskWritesToRepo(task)));
    const contextReuse = runnerContextReuseFromPayload(task.payload);
    const textPlanRevision = task.trigger === "MR_FIX_PLAN_REVISED" && contextReuse?.target === "mr_fix_plan" && contextReuse.previous?.source === "plan_artifact";
    if ((!issuePlan && !mrTask) || task.containerId || contextReuse?.nativeResume ||
        (contextReuse?.inheritContext && contextReuse.previous && !textPlanRevision && !isAxTextTaskContext(task, contextReuse) && !isAxIssuePlanText(task, contextReuse))) {
      throw new Error("AX Worker requires a pinned MR review, plan or fix, or an Issue plan or implementation, without a Docker container or native resume");
    }
    // Validate before allocating capacity, then re-read the pinned text before execution.
    if (contextReuse?.inheritContext && contextReuse.previous) await this.resolvePlanRevisionContext(contextReuse, task);
    if (isApprovedIssueImplementationTask(task)) await requireApprovedIssuePlanArtifact(this.store, task);
    if (lifecycleWorkspace) {
      const fresh = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { workspacePath: "" });
      if (!fresh) throw new Error("AX workspace reset lost its task claim");
      await this.store.addLog(task.id, "system", `Preparing a fresh AX workspace; ${task.workspacePath} belongs to an earlier task's sandbox`);
      task = fresh;
    }
    if (!task.triggerActor) {
      const triggerActor = actorIdentityFromTaskPayload(task.payload, this.config.gitlabUrl);
      if (triggerActor) task = await this.store.updateTask(task.id, { triggerActor });
    }
    if (task.mergeRequest) {
      task = await this.ensureMergeRequestGeneration(task, runOwner);
      await this.ensureMergeRequestTaskRunnable(task, task.headSha, "Task cancelled before AX preparation", runOwner);
      if (!task.headSha) {
        const snapshot = await this.prepareMergeRequestContext(task);
        const headSha = snapshot?.mergeRequest.headSha;
        if (!headSha || !/^[a-f0-9]{40}$/.test(headSha)) throw new Error("AX manual MR preparation requires a valid GitLab HEAD snapshot");
        await this.ensureMergeRequestTaskRunnable(task, headSha, "Task cancelled before AX HEAD pinning", runOwner);
        const pinned = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { headSha });
        if (!pinned) throw new Error("AX MR HEAD pinning lost its task claim");
        task = pinned;
      }
    } else await this.ensureTaskRunnableForCompletion(task, runOwner);
    // Issue planning and implementation keep their ordinary Issue lifecycle.
    // A task that already recorded a controlled sandbox keeps that sandbox.
    const controlledSandbox = (task.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend !== undefined
      || Boolean(this.config.taskControl && !publicQuestion && !issuePlan && task.agent === "codex" && credential?.method && ["oauth", "apikey"].includes(credential.method)
        && !(task.payload as { runnerSandbox?: unknown } | undefined)?.runnerSandbox
        && (this.preparation.ax || hasControlledAxRolloutRoute(task, this.config.axProjects ?? [])));
    if (controlledSandbox && !ax.controlled) {
      const { AxAgentExecutionPendingError } = await import("./runtime/ax/execution/ax-task-agent.ts");
      throw new AxAgentExecutionPendingError(new Error("Controlled AX backend configuration is unavailable; retaining its original route"));
    }
    const taskRef = controlledSandbox
      ? await ax.controlled!.ensure({ taskId: task.id, runOwner, signal })
      : await ax.ensureTaskSandbox({ taskId: task.id, runOwner, signal });
    task = (await this.store.getTask(task.id))!;
    if (publicQuestion) {
      const { createAxMrAskWorkspace } = await import("./runtime/ax/review/ax-mr-ask-readonly.ts");
      const workspacePath = await createAxMrAskWorkspace({ taskId: task.id, taskRef, guest: ax.guest, signal });
      const saved = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { workspacePath });
      if (!saved) throw new Error("Public question workspace lost its claim");
      return saved;
    }
    let lifecycleBeforePrepare: MergeRequestLifecycle | undefined;
    if (!task.workspacePath) {
      if (task.mergeRequest) lifecycleBeforePrepare = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
      const identity = resolveTaskGitIdentity(task, { name: this.config.agentGitUserName, email: this.config.agentGitUserEmail });
      if (task.issue && !task.mergeRequest) {
        await ax.prepareIssueWorkspace({
          task: { ...task, issue: task.issue }, runOwner, taskRef, identity, signal,
          redactorFor: (secrets) => this.persistRedactorFor(secrets),
        });
      } else if (task.mergeRequest) {
        await ax.prepareMergeRequestWorkspace({
          task: { ...task, mergeRequest: task.mergeRequest }, runOwner, taskRef, identity, signal,
          redactorFor: (secrets) => this.persistRedactorFor(secrets),
        });
      } else {
        throw new Error("AX workspace requires a task MR or issue");
      }
      task = (await this.store.getTask(task.id))!;
    } else if (task.runnerExecution?.backend !== "ax") {
      throw new Error("AX Worker cannot reuse a workspace from another backend");
    }
    if (task.mergeRequest && !task.headSha) throw new Error("AX prepared MR workspace has no pinned HEAD");
    if (task.mergeRequest) {
      if (!task.workspacePath) throw new Error("AX prepared MR workspace has no persisted path");
      await this.store.upsertMergeRequestLifecycle({
        projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid,
        generation: task.generation, headSha: task.headSha, status: "OPEN",
        containerId: "", workspacePath: task.workspacePath, onlyIfMissing: true,
      });
      // Preparation just proved the source branch is at the pinned HEAD. No webhook
      // reports the bot's own pushes, so the lifecycle may still hold the HEAD an
      // earlier Task started from. Advance it only if preparation saw no other change.
      const before = lifecycleBeforePrepare;
      if (before?.status === "OPEN" && before.generation === task.generation && before.headSha && before.headSha !== task.headSha) {
        await this.store.upsertMergeRequestLifecycle({
          projectId: before.projectId, mergeRequestIid: before.mergeRequestIid, generation: before.generation, status: "OPEN",
          containerId: before.containerId, workspacePath: before.workspacePath, headSha: task.headSha, onlyIfHeadSha: before.headSha,
        });
      }
    }
    await this.refreshSkills(task);
    return task.mergeRequest
      ? await this.ensureMergeRequestTaskRunnable(task, task.headSha, "Task cancelled after AX preparation", runOwner)
      : await this.ensureTaskRunnableForCompletion(task, runOwner);
  }

  private async prepareMergeRequestTask(
    task: Task,
    runOwner: string,
    credential?: CredentialAttributionWithMethod,
    admittedCredential?: AdmittedCredential,
    onRetainedCredential?: (close: () => Promise<void>) => void,
  ): Promise<Task> {
    if (!task.mergeRequest) {
      return task;
    }
    if (!this.preparation.workspaceProvider) {
      throw new Error("WorkspaceProvider is required to prepare merge request tasks");
    }
    const mergeRequest = task.mergeRequest;

    task = await this.ensureMergeRequestGeneration(task, runOwner);
    await this.ensureMergeRequestTaskRunnable(
      task,
      task.headSha,
      "Task cancelled before merge request preparation started",
      runOwner,
    );
    await this.store.addLog(task.id, "system", "Preparing merge request workspace");
    if (!task.mergeRequest) throw new Error("WorkspaceProvider is required to prepare merge request tasks");
    const preparedWorkspace = await this.dockerTaskRuntime.prepareMergeRequestWorkspace({
      task: { ...task, mergeRequest: task.mergeRequest }, runOwner,
      identity: resolveTaskGitIdentity(task, { name: this.config.agentGitUserName, email: this.config.agentGitUserEmail }),
    });
    await this.seedCodegraphIndex(task, preparedWorkspace.workspacePath);
    if (task.rerunReason === GITLAB_REVIEW_NOTE_RERUN_REASON && task.headSha && task.headSha !== preparedWorkspace.headSha) {
      const reason = "Merge request head changed after the GitLab review note was verified";
      await this.cancelRunningTask(task.id, reason, runOwner);
      throw new Error(reason);
    }
    const headSha = task.headSha ?? preparedWorkspace.headSha;
    const containerName = task.containerId ?? mergeRequestContainerName(task);
    await this.ensureMergeRequestTaskRunnable(
      task,
      headSha,
      "Task cancelled before merge request preparation completed",
      runOwner,
    );
    await this.refreshSkills(task);
    await this.ensureMergeRequestTaskRunnable(
      task,
      headSha,
      "Task cancelled before merge request container setup",
      runOwner,
    );

    let containerEnsured = false;
    try {
      // 创建期的凭证口径与容器标签同源（retainedCredentialIdForTask）。解析失败
      // **不等于**未接线：若退回三目录全挂，与上一次任务的收窄期望不符，会判
      // volume mount mismatch 而重建容器、丢会话，且只在 DB 抖动时偶发。改为先
      // 沿用 lifecycle 行记下的上一次凭证；它也不可用时才落到未接线口径。
      // 写入侧另有一层区分：「解析链路抛错」≠「确认无凭证」。抛错时不得把
      // lifecycle 行上原本正确的 credentialId 清空，否则这条容器会从按凭证反查里
      // 永久消失，解绑/禁用/删除都不再停它——凭证边界在一次 DB 抖动后静默失效。
      //
      // 无论哪条分支，最终都不得以全局凭证目录建 retained 容器（它会跨任务存活）：
      // 抛错且上一次凭证也解析不出 → 以「凭证门禁 / 凭证注入查询异常」失败；确认无凭证
      // （无 credentialId / 行已删）→ 与非 retained 路径同一断言，fail-closed。
      // 此处任务已是 RUNNING，没有 PENDING 重试通道；闸门放行路径复用预取的行，
      // 查询本身不会在这里再抛。
      let createCredentialId = credential?.credentialId ?? retainedCredentialIdForTask(task);
      let createInjection: CredentialInjection | undefined;
      let createCredentialUnknown = false;
      const codexNativeOAuthGateway = this.usesCodexNativeOAuthGateway(task);
      const resolveInjection = (credentialId: string | undefined) => resolveCredentialInjection({
        config: this.config,
        agent: task.agent,
        credentialId,
        codexApiKeyGateway: true,
        codexNativeOAuthGateway,
        claudeApiKeyGateway: true,
        getCredential: (id) => admittedCredential?.id === id
          ? Promise.resolve(admittedCredential.row)
          : this.store.getCredential(id),
      });
      try {
        if (!createCredentialId) {
          // 无闸门结果的恢复/兼容路径：与主路径同一解析器取 credentialId。
          createCredentialId = (await this.preparation.resolveCredentialAttribution?.(task))?.credentialId;
        }
        createInjection = await resolveInjection(createCredentialId);
      } catch (error) {
        const previous = (await this.store
          .getMergeRequestLifecycle(task.project.id, mergeRequest.iid)
          .catch(() => undefined))?.credentialId;
        createCredentialId = previous;
        createInjection = previous
          ? await resolveInjection(previous).catch(() => undefined)
          : undefined;
        createCredentialUnknown = true;
        if (!createInjection) {
          await this.store.addLog(
            task.id,
            "system",
            `凭证注入查询异常，且上一次凭证也无法解析，不创建 retained 容器：${messageFromError(error)}`,
          );
          throw new Error(credentialLookupErrorNoRetryMessage());
        }
        await this.store.addLog(
          task.id,
          "system",
          `Credential injection lookup unavailable while preparing the retained container, keeping the previous credential expectations: ${messageFromError(error)}`,
        );
      }
      // 确认无凭证（无 credentialId / 行已删 / 原生凭证缺宿主目录）：与非 retained 路径
      // 同一断言、同一文案，绝不退回三目录全挂。
      const recorded = providerResolvedFromTask(task);
      if (recorded?.gateway === "codex-native-oauth" &&
          (createInjection?.method !== "oauth" || createInjection.credentialId !== recorded.credentialId)) {
        throw new Error(CODEX_OAUTH_BINDING_CHANGED);
      }
      const usesCodexGateway = createInjection?.agent === "codex" &&
        (createInjection.method === "apikey" ||
          (codexNativeOAuthGateway && createInjection.method === "oauth"));
      const usesClaudeGateway = createInjection?.agent === "claude" && createInjection.method === "apikey";
      const ensuredInjection = await this.requireInjection(task.id, createInjection, usesCodexGateway || usesClaudeGateway ? "custom" : undefined);
      const gatewayHistory = usesCodexGateway
        ? await this.preparation.codexGatewayHistory?.prepare(ensuredInjection.credentialId, { taskId: task.id }) : undefined;
      const historyMount = gatewayHistory && codexGatewayHistoryMount(this.config, gatewayHistory.sessionsHostPath);
      const createCredentialInjection = { hostDir: ensuredInjection.hostDir };
      const labels = buildRetainedContainerLabels({
        projectId: task.project.id,
        mergeRequestIid: mergeRequest.iid,
        generation: task.generation,
        workspacePath: preparedWorkspace.workspacePath,
        runnerImage: runnerImageForAgent(this.config, task.agent),
        // 此处早于盖印块，只能读预解析（创建时）或 RUNNING 恢复路径上已有的盖印值。
        credentialId: createCredentialId,
      });
      if (usesCodexGateway) labels[CODEX_GATEWAY_HISTORY_LABEL] = "true";
      // Create the per-task browser directory beneath the retained MR mount.
      const browserDir = browserTaskArtifactDir(task, this.config);
      if (browserDir) {
        await mkdir(browserDir, { recursive: true });
      }
      // The gate ran before workspace preparation. Revalidate its exact
      // binding immediately before Docker can create/start a retained
      // container; an unbind or disable during preparation must fail closed.
      await this.assertCredentialResolutionStillUsable(task, credential);
      const options = {
        containerName,
        agent: task.agent,
        runnerImage: runnerImageForAgent(this.config, task.agent),
        workspaceHostPath: preparedWorkspace.workspacePath,
        workspaceContainerPath: workspaceContainerPathForTask(task),
        labels,
        env: { ...runnerEnvForMergeRequest(this.config, ensuredInjection), ...(historyMount ? { CODEX_HOME: path.posix.dirname(historyMount.destination) } : {}) },
        volumeMounts: runnerVolumeMountsForMergeRequestLifecycle(
          task,
          this.config,
          historyMount ? [historyMount] : [],
          { agent: task.agent, credentialInjection: createCredentialInjection },
        ),
        managedMountDestinations: [
          ...managedMountDestinations(this.config, ensuredInjection),
          ...(historyMount ? [historyMount.destination] : []),
        ],
        dockerNetwork: this.config.runnerDockerNetwork,
      };
      const own = this.preparation.ownDockerDisposableCredential;
      const reserveCredential = own && onRetainedCredential && task.agent === "codex" &&
          ensuredInjection.method === "oauth" && ensuredInjection.hostDir
        ? (attemptId: string, engineId: string) => own({
          credentialId: ensuredInjection.credentialId, taskId: task.id, runOwner, attemptId, engineId,
        })
        : undefined;
      const closeCredential = await this.dockerTaskRuntime.prepareRetainedWorkspace(options, reserveCredential);
      if (closeCredential) onRetainedCredential?.(closeCredential);
      containerEnsured = true;
      if (gatewayHistory) await gatewayHistory.release({
        kind: "mounted", mounts: () => this.dockerTaskRuntime.runningWorkspaceMounts(containerName),
      });
      await this.ensureMergeRequestTaskRunnable(
        task,
        headSha,
        "Task cancelled before merge request container was recorded",
        runOwner,
      );
      const updated = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        headSha,
        containerId: containerName,
        workspacePath: preparedWorkspace.workspacePath,
      });
      if (!updated) {
        throw new Error("Task cancelled before merge request task metadata was recorded");
      }
      await this.auditLifecycle(
        updated,
        "container_started",
        task.containerId ? "reused" : "ok",
        `${containerName} · ${task.project.pathWithNamespace} @ ${headSha.slice(0, 7)}`,
      );
      const lifecycle = await this.store.upsertMergeRequestLifecycle({
        projectId: task.project.id,
        mergeRequestIid: mergeRequest.iid,
        generation: updated.generation,
        containerId: containerName,
        workspacePath: preparedWorkspace.workspacePath,
        // What the workspace actually checked out, not the head this task was
        // queued for: a task queued before a push must not write the old head
        // back over the newer one (the old-head regression, §16.7).
        headSha: preparedWorkspace.headSha,
        status: "OPEN",
        // 与容器标签同门控同取值：null 显式清空，避免上一次的凭证残留在行上被
        // 按凭证反查停掉一个与之无关的容器。解析链路抛错时整个键不出现（=
        // undefined = 保留旧值），因为那不是「确认无凭证」。
        ...(!createCredentialUnknown
          ? { credentialId: createCredentialId ?? null }
          : {}),
      });
      if (lifecycle.status !== "OPEN") {
        await this.cancelRunningTask(task.id, "Merge request lifecycle is closed", runOwner);
        throw new Error("Merge request lifecycle is closed");
      }
      // 容器先起、lifecycle 行后写：这中间（docker pull/create/start 可达数十秒）
      // 管理员若解绑或删除这条凭证，按凭证反查还看不到这一行，失效器就漏停了这个
      // 容器——它会带着一条已失效（删除路径下目录已被 rm -rf）的凭证目录被后续任务
      // 反复复用，而本任务没有周期性巡检会补停它。写完行之后再核对一次凭证仍可用，
      // 把窗口收敛到「行已可见」为止。
      if (credential?.bindingId) {
        await this.assertCredentialResolutionStillUsable(task, credential, containerName);
      } else {
        await this.assertRetainedCredentialStillUsable(task, containerName, createCredentialId);
      }
      await this.ensureMergeRequestTaskRunnable(
        task,
        headSha,
        "Task cancelled before merge request task metadata was recorded",
        runOwner,
      );
      return updated;
    } catch (error) {
      if (containerEnsured && await this.isMergeRequestTaskStopped(task)) {
        await this.dockerTaskRuntime.stopRetainedWorkspace(containerName).catch((stopError) => {
          const message = messageFromError(stopError);
          void this.store.addLog(task.id, "system", `Failed to stop cancelled container: ${message}`).catch(() => undefined);
        });
      }
      throw error;
    }
  }

  private async ensureMergeRequestGeneration(task: Task, runOwner: string): Promise<Task> {
    if (!task.mergeRequest) {
      return task;
    }
    if (task.generation !== undefined) {
      return task;
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    const generation = generationForLegacyMergeRequestTask(task, lifecycle);
    const updated = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { generation });
    if (!updated) {
      throw new Error("Task claimed by another worker before merge request preparation started");
    }
    return updated;
  }

  /**
   * Gives a new (or half-indexed) Docker workspace a finished CodeGraph index
   * from another workspace of the same project, so the runner preflight only
   * has to `sync` it instead of building one from scratch. AX workspaces live
   * in the sandbox and are not seeded. Never fails the task.
   */
  private async seedCodegraphIndex(task: Task, workspacePath: string): Promise<void> {
    if (this.axFor(task) || this.config.codegraphInitEnabled === false || !this.config.workspaceRoot) return;
    try {
      const { seedCodegraphIndex, trustedSeedMergeRequestsFrom } = await import("./codegraph-seed.ts");
      const outcome = await seedCodegraphIndex({
        workspaceRoot: this.config.workspaceRoot,
        projectId: task.project.id,
        workspacePath,
        // Only this project's own MRs seed others: a fork MR's workspace (and
        // its agent-writable index) must never reach another MR.
        trustedMergeRequests: trustedSeedMergeRequestsFrom(this.store),
      });
      if (outcome.status === "seeded") {
        await this.store.addLog(task.id, "system", `CodeGraph index seeded from ${path.basename(outcome.from)}${outcome.replacedPartial ? " (replaced a partial index)" : ""}`);
      } else if (outcome.status === "failed") {
        await this.store.addLog(task.id, "system", `CodeGraph seed from ${path.basename(outcome.from)} unavailable: ${outcome.reason}`);
      }
    } catch (error) {
      await this.store.addLog(task.id, "system", `CodeGraph seed unavailable: ${error instanceof Error ? error.message : String(error)}`).catch(() => undefined);
    }
  }

  private async prepareIssueTask(task: Task, runOwner: string): Promise<Task> {
    if (!task.issue) {
      return task;
    }
    const preparedWorkspace = await this.dockerTaskRuntime.prepareIssueWorkspace({
      task: { ...task, issue: task.issue },
      runOwner,
      identity: resolveTaskGitIdentity(task, {
        name: this.config.agentGitUserName,
        email: this.config.agentGitUserEmail,
      }),
    });
    await this.seedCodegraphIndex(task, preparedWorkspace.workspacePath);
    const latestTask = await this.store.getTask(task.id);
    if (!latestTask || latestTask.status !== "RUNNING" || latestTask.runOwner !== runOwner) {
      await this.discardPreparedIssueWorkspace(task.id, preparedWorkspace.workspacePath);
      throw new Error("Task cancelled before issue preparation completed");
    }
    const updated = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
      headSha: preparedWorkspace.headSha,
      workspacePath: preparedWorkspace.workspacePath,
    });
    if (!updated) {
      await this.discardPreparedIssueWorkspace(task.id, preparedWorkspace.workspacePath);
      throw new Error("Task cancelled before issue preparation completed");
    }
    await this.refreshSkills(task);
    return (await this.store.getTask(task.id)) ?? updated;
  }

  private async checkRunnerAuth(
    task: Task,
    options: Parameters<AgentRunner["checkAuth"]>[0],
    recordRunnerLog: (stream: AgentLog["stream"], message: string) => void,
  ): Promise<void> {
    let startedAt = 0;
    const exitCode = await this.dockerTaskRuntime.checkAuth(options, {
      onStdout: (line) => recordRunnerLog("stdout", line),
      onStderr: (line) => recordRunnerLog("stderr", line),
    }, async () => {
      await this.store.addLog(task.id, "system", `Checking ${task.agent} auth`);
      startedAt = Date.now();
    });
    if (exitCode === undefined) return;
    const elapsed = `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
    if (exitCode !== 0) {
      const failureKind = isRunnerInfrastructureExitCode(exitCode) ? "preflight" : "auth check";
      await this.auditLifecycle(task, "runner_auth_checked", "failed", `${task.agent} ${failureKind} 退出码 ${exitCode}（${elapsed}）`);
      throw new Error(`${task.agent} ${failureKind} failed with exit code ${exitCode}`);
    }
    await this.auditLifecycle(task, "runner_auth_checked", "ok", `${task.agent} 认证检查通过（${elapsed}）`);
  }

  /**
   * Resolves the task's bound skill packages (prompt-skill-separation stage 4)
   * and records them as the task's skill snapshots. Package versions are
   * immutable, so unlike the old mutable the legacy skill mount there is no stability
   * window to guard: the pinned sha IS the version.
   *
   * Failures degrade to "no skills" with a task log — the prompt then uses the
   * slot's generic methodology — rather than failing preparation.
   */
  private async refreshSkills(task: Task): Promise<ResolvedTaskSkills | undefined> {
    this.unavailableRoleSkills.delete(task.id);
    this.roleTexts.delete(task.id);
    this.roleSkillTexts.delete(task.id);
    if (!this.preparation.skillResolver) {
      await this.store.setSkills(task.id, []);
      return undefined;
    }
    let resolved: ResolvedTaskSkills;
    try {
      resolved = await this.preparation.skillResolver.resolve({
        taskId: task.id,
        trigger: task.trigger,
        projectId: task.project.id,
        projectPath: task.project.pathWithNamespace,
      });
    } catch (error) {
      await this.store
        .addLog(task.id, "system", `Skill resolution failed; continuing without skills: ${messageFromError(error)}`)
        .catch(() => undefined);
      await this.store.setSkills(task.id, []);
      return undefined;
    }
    await this.store.setSkills(task.id, resolved.snapshots);
    // Same derivation as the binding preview (prompt-preview.ts), so a preview routes like the task.
    const routing = promptOptionsFromResolved(resolved);
    if (routing.unavailableRoleSkill) this.unavailableRoleSkills.set(task.id, routing.unavailableRoleSkill);
    if (routing.roleText) this.roleTexts.set(task.id, routing.roleText);
    if (routing.roleSkillText) this.roleSkillTexts.set(task.id, routing.roleSkillText);
    const summary = resolved.packages.map((item) => `${item.name}@${item.sha.slice(0, 12)}`).join(", ");
    const slot = resolved.roleSkill
      ? `; ${resolved.roleSkill.role} slot → ${resolved.roleSkill.skill}${resolved.roleSkill.text ? " + supplementary text" : ""}`
      : resolved.roleText
        ? `; ${resolved.roleText.role} slot → text methodology (${resolved.roleText.scopeKind})`
        : "";
    await this.store
      .addLog(task.id, "system", `Skill packages: ${summary || "none"}${slot}`)
      .catch(() => undefined);
    for (const warning of resolved.warnings) {
      await this.store.addLog(task.id, "system", `Skill warning: ${warning}`).catch(() => undefined);
    }
    return resolved;
  }

  private async ensureTaskRunnableForRunner(task: Task, runOwner: string): Promise<Task> {
    if (task.mergeRequest && task.headSha) {
      return this.ensureMergeRequestTaskRunnable(task, task.headSha, "Task cancelled before runner execution", runOwner);
    }
    return this.ensureTaskStillRunning(task.id, "Task cancelled before runner execution", runOwner);
  }

  private async ensureTaskRunnableForCompletion(task: Task, runOwner: string): Promise<Task> {
    if (task.trigger === "SESSION_ASK" && this.axFor(task) && !await this.axAskScopeCurrent(task, runOwner)) {
      throw new AxDeterministicRefusalError("AX /ask 的任务所有权或 MR 提交已变化");
    }
    if (task.mergeRequest && task.headSha) {
      return this.ensureMergeRequestTaskRunnable(task, task.headSha, "Task cancelled before completion was recorded", runOwner);
    }
    return this.ensureTaskStillRunning(task.id, "Task cancelled before completion was recorded", runOwner);
  }

  private async ensureTaskStillRunning(taskId: string, message: string, runOwner?: string): Promise<Task> {
    const latestTask = await this.store.getTask(taskId);
    if (!latestTask || latestTask.status !== "RUNNING" || (runOwner && latestTask.runOwner !== runOwner)) {
      throw new Error(message);
    }
    return latestTask;
  }

  /** Prove the original initial stage before bypassing workspace and evidence preparation. */
  private async findAxAskRecovery(task: Task, runOwner: string, ax: WorkerAxRuntime, signal: AbortSignal) {
    const { ownAxNativeResult, taskAxAgentExecutionId } = await import("./runtime/ax/execution/ax-task-agent.ts");
    const executionId = taskAxAgentExecutionId(task.id, "initial");
    const refuse = () => new AxDeterministicRefusalError("AX /ask 无法恢复不匹配的原有执行");
    const checkpoint = task.runnerExecution;
    const payload = task.payload as { axNativeResult?: unknown; runnerControlledBackend?: unknown } | undefined;
    if (checkpoint && checkpoint.execution.executionId !== executionId &&
        checkpoint.execution.executionId.startsWith("agent-")) throw refuse();
    const execution = checkpoint?.execution.executionId === executionId ? checkpoint.execution :
      ownAxNativeResult(task, executionId)?.execution;
    const reservation = execution ? undefined : await ax.db.axCredentialReservation?.findFirst({
      where: { taskId: task.id, attemptId: executionId, executionJson: { path: ["executionId"], equals: executionId } },
      select: { executionJson: true },
    });
    const saved = execution ?? (reservation?.executionJson
      ? (await import("./runtime/ax/credentials/ax-credential-reservation.ts")).boundExecution(reservation.executionJson) : undefined);
    if (!saved) {
      if (payload?.axNativeResult !== undefined) throw refuse();
      return undefined;
    }
    const ref = (await import("./runtime/ax/task/sandbox.ts")).taskAxSandboxRef(task);
    if (task.agent !== "codex" || task.command?.kind !== "ask" || task.containerId || !task.workspacePath ||
        (checkpoint && checkpoint.execution.executionId !== executionId && checkpoint.phase !== "exited") ||
        payload?.runnerControlledBackend !== undefined || saved.executionId !== executionId ||
        saved.task.name !== ref.name || saved.task.atespace !== ref.atespace || !await this.axAskScopeCurrent(task, runOwner)) throw refuse();
    signal.throwIfAborted();
    return saved;
  }

  private async loadAxAskContext(task: Task, runOwner: string, signal: AbortSignal): Promise<string> {
    const client = this.preparation.gitlabClient;
    if (!task.mergeRequest || !client?.getMergeRequest || !client.listMergeRequestDiffVersions || !client.getMergeRequestDiffVersion) {
      throw new AxDeterministicRefusalError("AX /ask 缺少固定的 MR 差异读取入口");
    }
    const { loadReviewQuestionContext } = await import("./review-question-context.ts");
    return loadReviewQuestionContext({
      task, signal,
      gitlab: {
        getMergeRequest: client.getMergeRequest.bind(client),
        listMergeRequestDiffVersions: client.listMergeRequestDiffVersions.bind(client),
        getMergeRequestDiffVersion: client.getMergeRequestDiffVersion.bind(client),
      },
      stillCurrent: () => this.axAskScopeCurrent(task, runOwner),
    });
  }

  private async axAskScopeCurrent(task: Task, runOwner: string): Promise<boolean> {
    const iid = task.mergeRequest?.iid;
    if (!iid || !task.headSha || !/^[a-f0-9]{40}$/.test(task.headSha) || !task.generation) return false;
    const current = await this.store.getTask(task.id);
    if (!current || current.status !== "RUNNING" || current.runOwner !== runOwner ||
        !current.runClaimUntil || Date.parse(current.runClaimUntil) <= Date.now() || current.project.id !== task.project.id ||
        current.trigger !== "SESSION_ASK" || current.agent !== "codex" || current.mergeRequest?.iid !== iid ||
        current.mergeRequest.sourceBranch !== task.mergeRequest?.sourceBranch || current.mergeRequest.targetBranch !== task.mergeRequest?.targetBranch ||
        current.headSha !== task.headSha || current.generation !== task.generation) return false;
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, iid);
    if (lifecycle?.status !== "OPEN" || lifecycle.generation !== task.generation || lifecycle.headSha !== task.headSha) return false;
    const pin = axPublicMrQuestionFromTask(current);
    if (!pin) return !axPublicMrQuestionFromTask(task);
    const original = axPublicMrQuestionFromTask(task);
    if (!original || JSON.stringify(pin) !== JSON.stringify(original)) return false;
    return this.axPublicMrQuestionAuthorized(current);
  }

  private async verifiedDockerLiveQuestionReport(task: Task, signal: AbortSignal): Promise<Task> {
    const runtime = this.preparation.dockerLiveQuestion;
    const pin = readDockerLiveQuestionPin(task);
    const refuse = () => new Error("Docker public question no longer has its verified GitLab note and authorization");
    const authorized = async () => runtime && await runtime.authorized(task, signal).catch(error => {
      if (error instanceof GitLabRequestError && (error.statusCode === 429 || error.statusCode >= 500)) {
        throw new GitLabRequestError(error.statusCode, "Docker public question authorization is temporarily unavailable");
      }
      throw refuse();
    });
    if (!pin || !this.reporter || !await authorized() ||
        (isReportSuccessStatus(task.status) && readDockerLiveQuestionExecution(task)?.phase !== "answered")) throw refuse();
    const target = task.statusNoteId ? task : await ensurePublicQuestionStatusNote(task, this.store, this.reporter, signal);
    if (!target.statusNoteId || (!task.statusNoteId && !await authorized())) throw refuse();
    const current = await this.store.getTask(task.id);
    signal.throwIfAborted();
    if (!current || current.status !== task.status || current.reportStatus !== "SENDING" || current.nextReportAt !== task.nextReportAt ||
        current.statusNoteId !== target.statusNoteId || current.headSha !== task.headSha || current.generation !== task.generation ||
        JSON.stringify(readDockerLiveQuestionPin(current)) !== JSON.stringify(pin)) throw refuse();
    return target;
  }

  private async axPublicMrQuestionAuthorized(task: Task, signal?: AbortSignal): Promise<boolean> {
    const pin = axPublicMrQuestionFromTask(task);
    const iid = task.mergeRequest?.iid;
    if (!pin || !iid) return false;
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, iid);
    if (lifecycle?.status !== "OPEN" || lifecycle.generation !== task.generation || lifecycle.headSha !== task.headSha) return false;
    const credential = await this.store.getCredential(pin.credentialId);
    const user = await this.preparation.userAuth?.authenticateUserId(pin.gitlabUserId).catch(error => {
      if (error instanceof GitLabUserAuthUnavailableError) {
        throw new AxPublicQuestionAuthorizationUnavailable("GitLab temporarily unavailable while authorizing the AX question", { cause: error });
      }
      throw error;
    });
    if (!credential || credential.agent !== "codex" || credential.method !== "oauth" || credential.disabledReason ||
        credential.ownerGitlabUserId !== pin.gitlabUserId || !user || user.id !== pin.gitlabUserId || !hasReadScope(user)) return false;
    const deadline = AbortSignal.timeout(10_000);
    const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    readSignal.throwIfAborted();
    const client = new GitLabClient({ baseUrl: this.config.gitlabUrl, token: user.accessToken, authType: "bearer" });
    const [live, note, access] = await Promise.all([
      client.getMergeRequest(task.project.id, iid, readSignal),
      client.getMergeRequestNote(task.project.id, iid, pin.noteId, { signal: readSignal, maxBytes: 64 * 1024 }),
      client.getProjectAccessLevel(task.project.id, user.id, readSignal),
    ]).catch(error => {
      signal?.throwIfAborted();
      if (error instanceof GitLabRequestError && [401, 403, 404].includes(error.statusCode)) {
        return [undefined, undefined, 0] as const;
      }
      if (deadline.aborted || classifyGitLabReportError(error).retryable) {
        throw new AxPublicQuestionAuthorizationUnavailable("GitLab temporarily unavailable while authorizing the AX question", { cause: error });
      }
      throw error;
    });
    readSignal.throwIfAborted();
    return access >= REPORTER_ACCESS && live?.state === "opened" && live.iid === iid && live.project_id === task.project.id &&
      live.sha === task.headSha && String(note?.id) === String(pin.noteId) && note?.author?.id === pin.gitlabUserId &&
      matchesAxPublicMrQuestionCommand(note.body, task.command) &&
      note.system === false && note.internal !== true && note.confidential !== true &&
      (note.internal === false || note.confidential === false);
  }

  private async ensureMergeRequestTaskRunnable(
    task: Task,
    headSha: string | undefined,
    message: string,
    runOwner?: string,
  ): Promise<Task> {
    if (!task.mergeRequest) {
      return this.ensureTaskStillRunning(task.id, message, runOwner);
    }
    const latestTask = await this.ensureTaskStillRunning(task.id, message, runOwner);
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (lifecycle?.status === "CLOSED") {
      await this.cancelRunningTask(task.id, "Merge request lifecycle is closed", runOwner);
      throw new Error("Merge request lifecycle is closed");
    }
    const automaticReviewTask = isAutomaticMergeRequestReviewTask(latestTask);
    if (lifecycle && latestTask.generation !== undefined && lifecycle.generation !== latestTask.generation) {
      await this.cancelRunningTask(task.id, "Merge request lifecycle generation changed", runOwner);
      throw new Error("Merge request lifecycle generation changed");
    }
    if (automaticReviewTask && lifecycle?.activeTaskId && lifecycle.activeTaskId !== latestTask.id) {
      await this.cancelRunningTask(task.id, "Merge request active task changed", runOwner);
      throw new Error("Merge request active task changed");
    }
    if (automaticReviewTask && headSha && lifecycle?.activeHeadSha && lifecycle.activeHeadSha !== headSha) {
      await this.cancelRunningTask(task.id, "Merge request active head changed", runOwner);
      throw new Error("Merge request active head changed");
    }
    // An ordinary Docker question can follow a completed review of this head.
    const dockerAsk = !this.axFor(latestTask) && !latestTask.privateReviewQuestion &&
      latestTask.trigger === "SESSION_ASK" && latestTask.command?.kind === "ask";
    if (!dockerAsk && !isPublicMergeRequestAsk(latestTask) && headSha && lifecycle?.lastReviewedSha === headSha && !allowsReviewedHeadRerun(latestTask)) {
      await this.cancelRunningTask(task.id, "Head SHA already reviewed", runOwner);
      throw new Error("Head SHA already reviewed");
    }
    return latestTask;
  }

  private async finalizeMergeRequestTask(
    task: Task,
    input: {
      status: "COMPLETED" | "FAILED" | "BLOCKED_AUTH" | "BLOCKED_CREDENTIAL_SCOPE";
      completedAt: string;
      errorMessage?: string;
    },
    runOwner?: string,
  ): Promise<{
    task?: Pick<Task, "id" | "status">;
    shouldReport: boolean;
    followUpTaskId?: string;
  }> {
    if (input.status !== "COMPLETED") {
      // H4: a module's agent task fails through its handler (port fail; same result shape as here).
      const handler = this.agentHandlerFor(task.trigger);
      if (handler) {
        return handler.fail(task, { status: input.status, completedAt: input.completedAt, errorMessage: input.errorMessage }, runOwner, this.preparation.taskHandlers!.ports);
      }
    }
    if (!task.mergeRequest) {
      const finalized = runOwner
        ? await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, input)
        : await this.store.updateTaskIfStatus(task.id, "RUNNING", input);
      if (finalized) {
        await this.cleanupTerminalBrowserResources(finalized.id);
      }
      return { task: finalized, shouldReport: true };
    }
    if (isStandaloneMergeRequestFixTask(task)) {
      return this.finalizeStandaloneMergeRequestFixTask(task, input, runOwner);
    }
    const finalized = await this.store.finalizeMergeRequestReviewTask({
      taskId: task.id,
      status: input.status,
      completedAt: input.completedAt,
      errorMessage: input.errorMessage,
      runOwner,
    });
    if (finalized.task) {
      const terminal = isReportableStatus(finalized.task.status) || finalized.task.status === "SUPERSEDED" || finalized.task.status === "CANCELLED";
      if (terminal && runOwner && task.trigger === "SLASH_REVIEW" && task.agent === "codex" && !this.axFor(task)) {
        await this.dockerTaskRuntime.releaseTerminalReviewReceipt(finalized.task.id, runOwner).catch(() => undefined);
      }
      await this.cleanupTerminalBrowserResources(finalized.task.id);
    }
    return finalized;
  }

  private async freezeControlledMrWriterScope(task: Task): Promise<TaskControlAxMrWriteScope> {
    if (!task.headSha) throw new Error("Controlled MR writer has no original HEAD");
    return this.assertControlledMrRemote(task, task.headSha);
  }

  /** AX controlled writer: the authenticated MR and source branch are the final-HEAD authority. */
  private async assertControlledMrRemote(task: Task, headSha: string, frozen?: TaskControlAxMrWriteScope): Promise<TaskControlAxMrWriteScope> {
    const { ControlledMrProofError, controlledMrScope } = await import("./task-controlled-writer.ts");
    const lifecycle = task.mergeRequest && await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (!lifecycle || lifecycle.status !== "OPEN" || lifecycle.generation !== task.generation) {
      throw new ControlledMrProofError("Controlled MR writer requires the original open lifecycle generation");
    }
    // Lifecycle can still contain original A if no review webhook observes a
    // push. It must not contain an unrelated C; the authenticated MR and source
    // branch below are the actual final-HEAD authority for both A and B.
    for (const observed of [lifecycle.headSha, lifecycle.pendingHeadSha, lifecycle.activeHeadSha]) {
      if (observed && observed !== task.headSha && observed !== headSha) throw new ControlledMrProofError("Controlled MR writer observed an unrelated remote HEAD");
    }
    const auth = await this.resolveFinalActorWriteAuthForTask(task);
    if (!auth.ok) throw new ControlledMrProofError("Controlled MR writer requires its actor OAuth authorization");
    const gitlab = new GitLabClient({ baseUrl: this.config.gitlabUrl, token: auth.token, authType: "bearer" });
    const mr = await gitlab.getMergeRequest(task.project.id, task.mergeRequest!.iid);
    if (!Number.isSafeInteger(mr.source_project_id) || !mr.source_branch) throw new ControlledMrProofError("Controlled MR source project is unavailable");
    const branch = await gitlab.getRepositoryBranch(mr.source_project_id!, mr.source_branch);
    return controlledMrScope(task, mr, branch, headSha, frozen);
  }

  /** AX-only authority: a writable trigger alone never grants this exception. */
  private async controlledMrWriterState(task: Task): Promise<TaskControlState | undefined> {
    const ax = this.axFor(task);
    if (!ax || !task.mergeRequest) return undefined;
    const payload = task.payload as Record<string, unknown> | undefined;
    const cp = task.runnerExecution as typeof task.runnerExecution & { controlledRuntime?: { plan?: { launch?: { writeScope?: unknown } } } };
    const stop = payload?.runnerControlledStop as { record?: { plan?: { launch?: { writeScope?: unknown } } } } | undefined;
    const hasScope = (launch: { writeScope?: unknown } | undefined): boolean => !!launch
      && Object.prototype.hasOwnProperty.call(launch, "writeScope");
    const marked = payload && (Object.prototype.hasOwnProperty.call(payload, "runnerControlledMrPostflight")
      || Object.prototype.hasOwnProperty.call(payload, "runnerControlledFailureStop"))
      || hasScope(cp?.controlledRuntime?.plan?.launch) || hasScope(stop?.record?.plan?.launch);
    // Saved legacy executions and read-only controlled Tasks have no writer
    // scope. They retain the original path without a new Control lookup.
    if (!marked) return undefined;
    const state = await ax.controlled?.store.get(task.id);
    if (!state?.launch?.writeScope) throw new Error("Controlled MR writer lost its frozen launch scope");
    return state;
  }

  private async controlledMrPostflightAndRelease(task: Task, latest: Task, runOwner: string, controlled: TaskControlState,
    redactor: SecretRedactor, signal: AbortSignal): Promise<void> {
    const ax = this.axFor(task)!;
    const writer = await import("./task-controlled-writer.ts");
    writer.controlledMrStop(latest, controlled);
    const result = await operateAxWorkerWorkspace(ax, {
      store: this.store, task, runOwner, stage: "controlled-fix-postflight", redactor, signal,
    },
      { kind: "controlledMrPostflight", workspacePath: task.workspacePath!, scope: controlled.launch.writeScope! });
    if (result.kind !== "controlledMrPostflight") throw new Error("Controlled MR postflight receipt is unavailable");
    await this.confirmControlledMrPostflight(task, runOwner, controlled, result.value);
    const current = await this.ensureTaskRunnableForCompletion(task, runOwner);
    const state = await this.controlledMrWriterState(current);
    const postflight = state && writer.readControlledMrPostflight(current, state);
    if (!state || !postflight) throw new Error("Controlled MR failed-turn postflight is unavailable");
    await ax.finishWorkspaceWriter({ taskId: task.id, runOwner,
      controlledMr: writer.controlledMrWriterReleaseGuard(current, state, { baseSha: state.launch.writeScope!.headSha,
        sourceProjectId: state.launch.writeScope!.sourceProjectId, sourceBranch: state.launch.writeScope!.sourceBranch,
        finalHeadSha: postflight.finalHeadSha, attributionHash: postflight.attributionHash }) });
  }

  private async confirmControlledMrPostflight(task: Task, runOwner: string, state: TaskControlState, local: ControlledMrLocalProof): Promise<void> {
    const writer = await import("./task-controlled-writer.ts");
    try { await this.persistControlledMrPostflight(task.id, runOwner, state, local); }
    catch (error) {
      const classification = classifyGitLabReportError(error);
      if (!(error instanceof writer.ControlledMrProofError) && !(error instanceof ActorOAuthExpiredError)
        && !(classification.statusCode && classification.statusCode >= 400 && classification.statusCode < 500 && !classification.retryable)) {
        const { AxAgentExecutionPendingError } = await import("./runtime/ax/execution/ax-task-agent.ts");
        throw new AxAgentExecutionPendingError(error);
      }
      // Only a definite remote-proof failure may become terminal. Unknown
      // database/read results keep the writer for recovery. The existing
      // release CAS locks the live owner and exact exited execution again.
      const { taskControlHash } = await import("./task-control.ts");
      const current = await this.ensureTaskRunnableForCompletion(task, runOwner);
      const actual = await this.controlledMrWriterState(current);
      if (!actual || taskControlHash(actual) !== taskControlHash(state)) throw new Error("Controlled MR failed postflight changed its frozen state");
      writer.createControlledMrPostflight(current, actual, local);
      const lifecycle = await this.store.getMergeRequestLifecycle(current.project.id, current.mergeRequest!.iid);
      if (lifecycle?.status !== "OPEN" || lifecycle.generation !== actual.launch.writeScope!.generation) {
        throw new Error("Controlled MR failed postflight cannot release an unknown lifecycle generation");
      }
      await this.axFor(task)!.finishWorkspaceWriter({ taskId: task.id, runOwner,
        controlledMr: writer.controlledMrWriterReleaseGuard(current, actual, local) });
      throw error;
    }
  }

  private async persistControlledMrPostflight(taskId: string, runOwner: string, expectedState: TaskControlState, local: ControlledMrLocalProof): Promise<void> {
    const { Prisma } = await import("@prisma/client");
    const { taskFromRow } = await import("./prisma-store.ts");
    const { taskControlHash } = await import("./task-control.ts");
    const { createControlledMrPostflight } = await import("./task-controlled-writer.ts");
    const before = await this.store.getTask(taskId);
    if (!before || before.status !== "RUNNING" || before.runOwner !== runOwner) throw new Error("Controlled MR postflight lost the original Task claim");
    const ax = this.axFor(before)!;
    const observed = createControlledMrPostflight(before, expectedState, local), expectedStateHash = taskControlHash(expectedState);
    // Auth may retry/log, and GitLab reads may wait on the network. Never hold
    // Task/Control locks while using that helper or waiting for these reads.
    await this.assertControlledMrRemote(before, local.finalHeadSha, expectedState.launch.writeScope);
    await ax.db.$transaction(async tx => {
      // The Task claim is judged on the database clock (clock_timestamp()).
      const live = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "Task" WHERE id = ${taskId}
        AND status::text = 'RUNNING' AND "runOwner" = ${runOwner} AND "runClaimUntil" > clock_timestamp() FOR UPDATE`);
      if (!live.length) throw new Error("Controlled MR postflight lost the original Task claim");
      const row = await tx.task.findUnique({ where: { id: taskId } });
      const controls = await tx.$queryRaw<Array<{ revision: number; epoch: number; mode: string; bindingHash: string; stateJson: unknown }>>(
        Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${taskId} FOR UPDATE`);
      const control = controls[0], state = control?.stateJson as TaskControlState | undefined;
      if (!row || !state || control.revision !== state.revision || control.epoch !== state.epoch || control.mode !== state.mode
        || control.bindingHash !== state.bindingHash || taskControlHash(state) !== expectedStateHash) {
        throw new Error("Controlled MR postflight changed the original control binding");
      }
      const task = taskFromRow(row), marker = createControlledMrPostflight(task, state, local);
      if (taskControlHash(marker) !== taskControlHash(observed)) throw new Error("Controlled MR postflight checkpoint changed after remote observation");
      const lifecycle = await tx.$queryRaw<Array<{ status: string; generation: number; headSha: string | null; pendingHeadSha: string | null }>>(
        Prisma.sql`SELECT status, generation, "headSha", "pendingHeadSha" FROM "MergeRequestLifecycle"
          WHERE "projectId" = ${task.project.id} AND "mergeRequestIid" = ${task.mergeRequest!.iid} FOR SHARE NOWAIT`);
      if (lifecycle[0]?.status !== "OPEN" || lifecycle[0]?.generation !== state.launch.writeScope!.generation
        || [lifecycle[0].headSha, lifecycle[0].pendingHeadSha].some(head => head && head !== task.headSha && head !== local.finalHeadSha)) {
        throw new Error("Controlled MR postflight lost the original lifecycle generation or HEAD");
      }
      const nativeKey = (await import("./runtime/ax/credentials/ax-credential-reservation.ts")).axNativeCredentialKey("codex", state.launch.credentialId);
      const native = await tx.axCredentialReservation.findFirst({ where: { taskId, key: nativeKey }, select: { key: true } });
      if (native) throw new Error("Controlled MR native credential release is unconfirmed");
      const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload as Record<string, unknown> : {};
      if (Object.prototype.hasOwnProperty.call(payload, "runnerControlledMrPostflight")
        && taskControlHash(payload.runnerControlledMrPostflight) !== taskControlHash(marker)) throw new Error("Controlled MR postflight evidence changed");
      const stillLive = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "Task" WHERE id = ${taskId}
        AND status::text = 'RUNNING' AND "runOwner" = ${runOwner} AND "runClaimUntil" > clock_timestamp()`);
      if (!stillLive.length) throw new Error("Controlled MR postflight lost the original Task claim");
      const saved = await tx.task.updateMany({ where: { id: taskId, status: "RUNNING", runOwner },
        data: { payloadJson: { ...payload, runnerControlledMrPostflight: marker } as unknown as import("@prisma/client").Prisma.InputJsonValue } });
      if (saved.count !== 1) throw new Error("Controlled MR postflight lost the original Task claim");
    }, { isolationLevel: "Serializable" });
  }

  private async readRebaseSource(task: Task, scope: RebaseProjects, token: string, signal?: AbortSignal) {
    const { iid } = task.mergeRequest!;
    const gitlab = new GitLabClient({ baseUrl: this.config.gitlabUrl, token, authType: "bearer" });
    const mr = await gitlab.getMergeRequest(scope.targetProject.id, iid, signal);
    if (mr.state !== "opened" || mr.iid !== iid || mr.source_project_id !== scope.sourceProject.id ||
        mr.target_project_id !== scope.targetProject.id || mr.source_branch !== scope.sourceBranch ||
        mr.target_branch !== scope.targetBranch) {
      throw new AxDeterministicRefusalError("The rebase merge request or its branches changed");
    }
    const branch = await gitlab.getRepositoryBranch(scope.sourceProject.id, scope.sourceBranch);
    if (branch.name !== scope.sourceBranch || branch.can_push !== true || !branch.commit?.id) {
      throw new AxDeterministicRefusalError("The actor cannot write to the original rebase source branch");
    }
    return branch.commit.id;
  }

  private async publishAxRebase(task: Task, runOwner: string, runState: TaskRunState, signal: AbortSignal): Promise<void> {
    const current = await this.ensureTaskRunnableForCompletion(task, runOwner);
    const scope = frozenAxRebase(current);
    const { workspacePath, generation } = current;
    if (!scope || !workspacePath || generation === undefined ||
        (await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest!.iid))?.status !== "OPEN") {
      throw new AxDeterministicRefusalError("AX rebase requires the original open merge request and both frozen revisions");
    }
    const auth = await this.resolveFinalActorWriteAuthForTask(current);
    if (!auth.ok) throw new AxDeterministicRefusalError("AX rebase requires the original actor's GitLab authorization");
    runState.actorTokensForRedaction.push(auth.token);
    runState.rebuildPersistRedactor();
    let intent = readAxRebasePublication(current);
    const sourceBefore = await this.readRebaseSource(current, scope, auth.token);
    if (sourceBefore !== scope.sourceSha && sourceBefore !== intent?.candidateSha) {
      throw new AxDeterministicRefusalError("The AX rebase source branch changed before publication");
    }
    const save = async (value: NonNullable<typeof intent>) => {
      signal.throwIfAborted();
      if (!await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner,
        key: AX_REBASE_PUBLICATION_KEY, value })) throw new Error("AX rebase publication lost its task claim");
    };
    if (!intent) {
      const controlled = current.payload as { runnerControlledBackend?: unknown;
        runnerControlledStop?: import("./task-controlled-retention.ts").TaskControlledStopAttestation } | undefined;
      if (controlled?.runnerControlledBackend) {
        const stop = controlled.runnerControlledStop;
        const control = await this.axFor(current)?.controlled?.store.get(task.id);
        const { assertTaskControlTaskSnapshot, taskControlHash } = await import("./task-control.ts");
        const { createTaskControlledStopAttestation } = await import("./task-controlled-retention.ts");
        if (!stop || !control || control.launch.writeScope ||
            taskControlHash(stop) !== taskControlHash(createTaskControlledStopAttestation(task.id, control, stop.record))) {
          throw new AxDeterministicRefusalError("The controlled AX rebase has no completed local candidate run");
        }
        assertTaskControlTaskSnapshot(current, control, stop.record.plan.execution);
      }
      const proof = await this.operateAxWriteWorkspace(current, runOwner, { kind: "rebaseCandidateProof", workspacePath,
        sourceBranch: scope.sourceBranch, sourceSha: scope.sourceSha, targetSha: scope.targetSha }, signal);
      if (proof.kind !== "rebaseCandidateProof" || proof.value.sourceBranch !== scope.sourceBranch ||
          proof.value.sourceSha !== scope.sourceSha || proof.value.targetSha !== scope.targetSha) {
        throw new AxDeterministicRefusalError("AX rebase proof does not match the original revisions");
      }
      intent = { ...scope, generation, workspacePath, candidateSha: proof.value.candidateSha, candidateTree: proof.value.candidateTree };
      await save(intent);
    }
    if (!intent.published) {
      const { generation: _generation, published: _published, ...candidate } = intent;
      const result = await this.operateAxWriteWorkspace(current, runOwner, { kind: "publishVerifiedRebase",
        input: { ...candidate, auth: { username: "oauth2", token: auth.token } } }, signal);
      if (result.kind !== "publishVerifiedRebase" || result.value.headSha !== intent.candidateSha) {
        throw new AxDeterministicRefusalError("AX rebase publication did not confirm the recorded candidate");
      }
    }
    if (await this.readRebaseSource(current, scope, auth.token) !== intent.candidateSha) {
      throw new AxDeterministicRefusalError("The AX rebase candidate is not the current GitLab source revision");
    }
    if (!intent.published) await save({ ...intent, published: true });
  }

  private async finalizeStandaloneMergeRequestFixTask(
    task: Task,
    input: {
      status: "COMPLETED" | "FAILED" | "BLOCKED_AUTH" | "BLOCKED_CREDENTIAL_SCOPE";
      completedAt: string;
      errorMessage?: string;
    },
    runOwner?: string,
  ): Promise<{
    task?: Pick<Task, "id" | "status">;
    shouldReport: boolean;
  }> {
    if (!task.mergeRequest) {
      return { task: undefined, shouldReport: false };
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (lifecycle?.status === "CLOSED") {
      const patch = {
        status: "CANCELLED" as const,
        completedAt: input.completedAt,
        errorMessage: "Merge request lifecycle is closed",
      };
      const cancelled = runOwner
        ? await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, patch)
        : await this.store.updateTaskIfStatus(task.id, "RUNNING", patch);
      if (cancelled) {
        await this.cleanupTerminalBrowserResources(cancelled.id);
      }
      return { task: cancelled ? summarizeWorkerTask(cancelled) : undefined, shouldReport: false };
    }
    const patch = {
      status: input.status,
      completedAt: input.completedAt,
      errorMessage: input.errorMessage,
      reportStatus: "PENDING" as const,
      reportableGeneration: task.generation,
      reportableHeadSha: task.headSha,
      reportDecisionAt: input.completedAt,
    };
    // AX controlled writer: report against the generation and final HEAD its
    // postflight proved, after re-checking them against GitLab.
    const current = this.axFor(task) ? await this.store.getTask(task.id) : undefined;
    if (task.trigger === "CI_REBASE" && input.status === "COMPLETED" && (this.axFor(task) || isPinnedSubstrateReview(task))) {
      const latest = current ?? await this.store.getTask(task.id);
      const publication = latest && (isPinnedSubstrateReview(latest)
        ? readPublishedSubstrateRebase(latest) : readAxRebasePublication(latest));
      if (!publication?.published) throw new Error("Rebase cannot complete before GitLab confirms its candidate");
      patch.reportableGeneration = publication.generation;
      patch.reportableHeadSha = publication.candidateSha;
    }
    if ((task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || isNativeDirectMr(task)) && input.status === "COMPLETED" && isPinnedSubstrateReview(task)) {
      const latest = await this.store.getTask(task.id);
      const publication = latest && readPublishedSubstrateApprovedMr(latest);
      if (!publication) throw new Error("Native implementation cannot complete before confirming its published commit");
      patch.reportableGeneration = publication.generation;
      patch.reportableHeadSha = publication.headSha;
    }
    const controlled = current && await this.controlledMrWriterState(current);
    if (controlled && input.status === "COMPLETED") {
      const postflight = (await import("./task-controlled-writer.ts")).readControlledMrPostflight(current!, controlled);
      await this.assertControlledMrRemote(current!, postflight.finalHeadSha, controlled.launch.writeScope);
      patch.reportableGeneration = controlled.launch.writeScope!.generation;
      patch.reportableHeadSha = postflight.finalHeadSha;
    }
    const finalized = runOwner
      ? await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, patch)
      : await this.store.updateTaskIfStatus(task.id, "RUNNING", patch);
    if (finalized) {
      await this.cleanupTerminalBrowserResources(finalized.id);
    }
    return { task: finalized ? summarizeWorkerTask(finalized) : undefined, shouldReport: true };
  }

  /**
   * A snapshot of the MR workspace at the task's head plus `requiredShas`, recorded as the task's workspace; no MR lease.
   * review-view-design §17.2: the workspace of an agent task handler with `workspace: "snapshot"` (the review view and its
   * comparison; no MR lease, a disposable container, `containerId` stays empty), and the lane tasks' `ctx.snapshotWorkspace` (1.3 H1).
   */
  private async prepareSnapshotTask(
    task: Task,
    runOwner: string,
    /** `record: false` (phase 2 2.3-5c, AX): the snapshot is only the server's read path and is not recorded as the task's workspace. */
    options: { readOnly?: boolean; requiredShas: () => Promise<string[]>; record?: boolean },
  ): Promise<{ task: Task; snapshot: ReviewViewSnapshot }> {
    if (!task.mergeRequest || !task.headSha) {
      throw new Error("Review view task has no merge request head");
    }
    const mergeRequest = task.mergeRequest;
    // §19.3.2 a comparison of a view only reads its commits: a closed MR or an older generation still has them.
    const stillRunnable = (message: string) =>
      options.readOnly ? this.ensureTaskStillRunning(task.id, message, runOwner) : this.ensureMergeRequestTaskRunnable(task, task.headSha, message, runOwner);
    await stillRunnable("Task cancelled before review view preparation started");
    if (!options.readOnly) await this.refreshSkills(task);
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, mergeRequest.iid);
    const provider = this.preparation.workspaceProvider;
    const snapshot = await prepareReviewViewSnapshot({
      workspaceRoot: this.config.workspaceRoot,
      task,
      headSha: task.headSha,
      requiredShas: await options.requiredShas(),
      ...(lifecycle?.workspacePath ? { sourceWorkspace: lifecycle.workspacePath } : {}),
      ...(provider?.fetchMergeRequestCommits
        ? { fetchMissing: (snapshotPath: string, shas: string[]) => provider.fetchMergeRequestCommits!(snapshotPath, task.project, mergeRequest, shas) }
        : {}),
      log: (message) => this.store.addLog(task.id, "system", message),
    });
    try {
      await this.store.addLog(
        task.id,
        "system",
        `Review view snapshot ready at ${task.headSha.slice(0, 8)} in ${Math.round(snapshot.elapsedMs / 100) / 10}s: ${snapshot.path}`,
      );
      await stillRunnable("Task cancelled before review view snapshot was recorded");
      if (options.record === false) return { task, snapshot };
      const updated = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        workspacePath: snapshot.path,
      });
      if (!updated) {
        throw new Error("Task cancelled before review view snapshot was recorded");
      }
      // Never the MR's container, even when a recovered row still names one.
      return { task: { ...updated, containerId: undefined }, snapshot };
    } catch (error) {
      await snapshot.release();
      throw error;
    }
  }

  /**
   * Phase 2 2.3-5c: the agent input writer of every agent task context of one run. A Docker task gets none here, so its
   * context writes into its workspace on this server's disk as before. A task running on AX gets the AX writer its
   * snapshot preparation made, or one that refuses: an AX task's workspace path names its sandbox, never this server's
   * disk, so its inputs are never written here.
   */
  private runAgentInputs(admitted: AdmittedTask, state: TaskRunState): AgentInputWriter | undefined {
    if (!admitted.ax) return undefined;
    return state.axAgentInputs ?? { writeFiles: async () => {
      throw new Error("An AX task has no agent input writer here; its inputs are never written to this server's disk");
    } };
  }

  /**
   * Phase 2 2.3-5c: the workspaces of a read-only snapshot task (the review view, its comparison) on AX.
   * 1. Never the controlled launch: a task that already names one is refused (prepareAxTask's controlled choice is not
   *    on this path; the controlled agent refuses these tasks too, 2.3-2).
   * 2. The merge request head, the handler's snapshotShas and the "commits" source (2.3-3) built and checked from them.
   * 3. The server's read path: the host snapshot, not recorded as the task's workspace (`record: false`).
   * 4. Its own task sandbox through the same runtime as ordinary AX preparation.
   * 5. The agent's workspace in the sandbox: that commits source at the task's head, the same commits the host snapshot
   *    reads; its receipt records the sandbox path as the task's workspace.
   * 6. The agent input writer (2.3-5b), keyed by that preparation's execution id and this claim's runOwner.
   * The host snapshot is released here on failure and otherwise in the run's teardown, as on Docker.
   *
   * Steps 1–3 validate the request before the runtime records a sandbox for a fresh task. Once the sandbox is saved,
   * ordinary recovery can retain the task even before its first Guest execution.
   *
   * Claimed again (2.3-6b-5, docs/design/review-view-ax-continuation.md §2.2): an execution the earlier claim left
   * unfinished is followed to its exit first (it may hold a credential, and a new execution cannot start beside it).
   * Then a task whose agent already ran fails closed with an explanation (D-63: a reclaimed run does not reuse its
   * earlier rounds); failRun cleans up its reservations, as for any deterministic refusal (D-72 MR-4). A task no agent
   * ran for prepares again: the same input names the same preparation, which the sandbox only replays.
   */
  /**
   * !658 review: every AX execution of a task's agent phase starts here (each agent run, a resume's cold fallback, each
   * round, each input installation). An earlier execution's finalization took the task's controller out of the shutdown
   * set (onFinalizing), so it joins the set again; once the shutdown began none starts: it throws, and the run detaches
   * for the shutdown (failRun). AX rounds run one at a time (maxParallelRounds 1, 2.3-5a), so no sibling execution
   * finalizes meanwhile.
   */
  private enterAxExecution(controller: AbortController): void {
    if (this.axShuttingDown) controller.abort(new Error("AX worker shutdown"));
    controller.signal.throwIfAborted();
    this.activeAxControllers.add(controller);
  }

  private async prepareAxSnapshotTask(task: Task, runOwner: string, ax: WorkerAxRuntime, handler: AgentTaskHandler, signal: AbortSignal,
    beforeExecution: () => void) {
    if ((task.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend !== undefined) {
      throw new Error("AX snapshot tasks never take the controlled launch");
    }
    if (!task.mergeRequest || !task.headSha) throw new Error("Review view task has no merge request head");
    const requiredShas = (await handler.snapshotShas?.(task, this.preparation.taskHandlers!.ports)) ?? [];
    const { axCommitsWorkspaceSource } = await import("./runtime/ax/workspace/ax-workspace-commits.ts");
    // Checked here (assertAxCommitsSource), before any AX record; prepareTaskAxWorkspace checks it again before upload.
    const source = axCommitsWorkspaceSource(task, requiredShas);
    const host = await this.prepareSnapshotTask(task, runOwner, { requiredShas: async () => requiredShas, record: false });
    try {
      const taskRef = await ax.ensureTaskSandbox({ taskId: task.id, runOwner, signal });
      const context = { store: this.store, guest: ax.guest, taskRef, config: ax.workspaceConfig, taskId: task.id, runOwner, db: ax.db,
        timeoutMs: ax.timeoutMs, redactor: this.persistRedactorFor([ax.workspaceConfig.gitlabToken]), signal };
      const claimed = (await this.store.getTask(task.id))!;
      if (claimed.runnerExecution && claimed.runnerExecution.phase !== "exited") {
        await this.store.addLog(task.id, "system", `Following the AX execution ${claimed.runnerExecution.execution.executionId} the earlier claim left to its exit`);
        // An agent round's output is redacted as its own run would (ax-task-agent.ts): its credential tokens and, by shape,
        // a provider route's per-task proxy token (!651 review). Unreadable tokens leave the shape redactor and the GitLab
        // token; a native credential's tokens are swept again by the terminal cleanup.
        const left = claimed.runnerExecution.execution;
        const tokens = left.executionId.startsWith("agent-")
          ? await (await import("./runtime/ax/credentials/ax-credential-refresh.ts")).readAxExecutionCredentialTokens(ax.guest, left, task.agent).catch(() => [] as string[]) : [];
        const redactor = left.executionId.startsWith("agent-")
          ? composeRedactors(context.redactor, createTaskRedactor({ secrets: tokens }), (await import("./proxy-task-token.ts")).createProxyTaskTokenRedactor())
          : context.redactor;
        await ax.recoverSavedExecution({ taskId: task.id, runOwner, redactor, signal });
      }
      const after = (await this.store.getTask(task.id))!;
      if (after.runnerExecution?.execution.executionId.startsWith("agent-") || (after.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult !== undefined) {
        throw axRefusal("审查视图在生成途中被中断（服务重启或发版），不能接着已开始的轮次继续生成，请在页面上重新生成",
          "AX snapshot task claimed again after its agent ran; earlier rounds are not reused");
      }
      // The preparation's own execution id, as prepareTaskAxWorkspace returns it (never read back from the task).
      const { executionId: preparation } = await (await import("./runtime/ax/workspace/ax-task-workspace.ts")).prepareTaskAxWorkspace({ ...context,
        stage: "prepare", expectedHeadSha: task.headSha, source });
      const prepared = await this.store.getTask(task.id);
      if (!prepared?.workspacePath) throw new Error("AX snapshot workspace was not recorded");
      const { axAgentInputWriter } = await import("./runtime/ax/workspace/ax-agent-input-writer.ts");
      // Never the MR's container, even when a recovered row still names one (as prepareSnapshotTask).
      return { task: { ...prepared, containerId: undefined }, snapshot: host.snapshot, agentInputs: axAgentInputWriter(context, preparation, runOwner, beforeExecution) };
    } catch (error) {
      await host.snapshot.release();
      throw error;
    }
  }

  /**
   * The modules' prompt context for this run (ports/review-context.ts promptContext, 1.2 P3-3): the profile's rules,
   * upstream impact block and upstream notices, which the worker computed itself before. Only for a merge request task,
   * as each of the three required; providers log and swallow their own failures, and a port that throws gives nothing.
   */
  private async reviewPromptContext(task: Task): Promise<PromptContribution[]> {
    const promptContext = this.preparation.reviewContext?.promptContext;
    if (!promptContext || !task.mergeRequest) return [];
    return promptContext({
      task,
      mergeRequest: { projectId: task.project.id, iid: task.mergeRequest.iid, headSha: task.headSha ?? "" },
    }).catch(() => []);
  }

  /**
   * §19.6.2: the scope statement of an incremental re-review, or undefined to
   * review it all (off, no previous completed review, a force push, too much
   * changed, no code index). The decision is logged; an incremental one is
   * marked on the task's payload (the next decision counts the streak).
   * Never fails the review: any error reviews it all.
   */
  private async incrementalReviewFor(
    task: Task, runOwner: string, signal: AbortSignal, ax?: WorkerAxRuntime, native = false,
  ): Promise<string | undefined> {
    if (ax && incrementalReviewMarkerOf(task.payload)) {
      const current = await this.ensureTaskStillRunning(task.id, "AX review scope lost its task claim", runOwner);
      const checkpoint = current.runnerExecution;
      const payload = { ...current.payload as Record<string, unknown> };
      const { AX_WORKSPACE_EXECUTION_PREFIX } = await import("./runtime/ax/workspace/ax-workspace.ts");
      // A prior claim may have picked a scope before Start. Its sealed request,
      // if one exists, must keep the recorded scope when the new owner observes it.
      if (checkpoint?.phase !== "exited" || !checkpoint.execution.executionId.startsWith(AX_WORKSPACE_EXECUTION_PREFIX) ||
          Object.hasOwn(checkpoint, "controlledRuntime") ||
          (payload.runnerControlledBackend && (!ax.controlled || (await ax.controlled.store.get(task.id))?.initial))) return undefined;
      delete payload[REVIEW_INCREMENTAL_PAYLOAD_KEY];
      if (!await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { payload })) return undefined;
    }
    const config = reviewIncrementalConfig(this.config);
    if (!config.enabled || !task.mergeRequest || (!native && !task.workspacePath) || !task.headSha) return undefined;
    const log = (message: string) => this.store.addLog(task.id, "system", message).catch(() => undefined);
    try {
      const tasks = await this.store.listTaskGroupTasks(`mr:${task.project.id}:${task.mergeRequest.iid}`);
      const found = previousCompletedReview(tasks, task);
      const details = await this.preparation.gitlabClient?.getMergeRequest?.(task.project.id, task.mergeRequest.iid, signal);
      const baseSha = details?.diff_refs?.base_sha;
      if (native && (details?.source_project_id !== task.project.id || details.state !== "opened"
          || details.source_branch !== task.mergeRequest.sourceBranch || details.diff_refs?.head_sha !== task.headSha)) {
        await log("增量重审：GitLab 的 MR 版本与 Substrate 任务不匹配，全量审查");
        return undefined;
      }
      if (ax && (details?.state !== "opened" || details.iid !== task.mergeRequest.iid || details.project_id !== task.project.id ||
          (details.sha ?? details.diff_refs?.head_sha) !== task.headSha ||
          (details.diff_refs?.head_sha !== undefined && details.diff_refs.head_sha !== task.headSha))) {
        await log("增量重审：GitLab 的 MR 版本与 AX 任务不匹配，全量审查");
        return undefined;
      }
      if (!baseSha) {
        await log("增量重审：读不到 MR 的 base，全量审查");
        return undefined;
      }
      // The code index service, through the review context port (consolidation-plan-2026-11 §2.3); none → review it all.
      const codeImpactProvider = this.preparation.reviewContext?.codeImpact;
      const buildNativeIndexes = native ? this.preparation.substrateReview?.buildCodeIndexes : undefined;
      const codeImpact = !ax && found && !buildNativeIndexes
        ? await codeImpactProvider?.snapshot(task.project.id, task.headSha, found.review.headSha!) : undefined;
      const withAxEvidence = ax && found && codeImpactProvider ? async <T,>(
        read: (guest: WorkerAxRuntime["guest"], task: import("@ci-agent/runner/src/ax/client.ts").AxTaskRef) => Promise<T>,
      ) => {
        const { taskAxSandboxRef } = await import("./runtime/ax/task/sandbox.ts");
        const { readClaimedAxWorkspaceTask } = await import("./runtime/ax/workspace/ax-task-workspace.ts");
        const taskRef = taskAxSandboxRef(task);
        const claimed = async () => {
          const current = await readClaimedAxWorkspaceTask({ store: this.store, db: ax.db, guest: ax.guest, taskRef,
            config: ax.workspaceConfig, taskId: task.id, runOwner, signal,
            timeoutMs: ax.timeoutMs, redactor: this.persistRedactorFor([]) });
          const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest!.iid);
          if (current.runnerExecution?.phase !== "exited" || current.runnerExecution.exitCode !== 0 || current.workspacePath !== task.workspacePath ||
              current.headSha !== task.headSha || current.project.id !== task.project.id ||
              current.mergeRequest?.iid !== task.mergeRequest!.iid || current.generation !== task.generation ||
              lifecycle?.status !== "OPEN" || lifecycle.generation !== task.generation || lifecycle.headSha !== task.headSha) {
            throw new Error("AX incremental review no longer owns the prepared MR revision");
          }
          return current.runnerExecution;
        };
        const checkpoint = await claimed();
        const evidence = await read(ax.guest, taskRef);
        const current = await claimed();
        if (current.revision !== checkpoint.revision || current.execution.requestHash !== checkpoint.execution.requestHash ||
            current.execution.executionId !== checkpoint.execution.executionId) throw new Error("AX review preparation changed");
        return evidence;
      } : undefined;
      const prepare = this.preparation.workspaceProvider?.fetchMergeRequestCommits?.bind(this.preparation.workspaceProvider);
      if (native && found && !prepare) {
        await log("增量重审：无法读取 Substrate 任务所需的固定 Git 提交，全量审查");
        return undefined;
      }
      const readGitEvidence = native && found && prepare ? async () => {
        const { readSubstrateIncrementalGit } = await import("./runtime/substrate/review-incremental-git.ts");
        const previousHead = found.review.headSha!;
        const head = task.headSha!;
        return readSubstrateIncrementalGit({ previousHead, head, base: baseSha, signal,
          prepare: (repository, fetchSignal) => prepare(repository, task.project,
            { ...task.mergeRequest!, sourceProject: undefined }, [head], fetchSignal) });
      } : withAxEvidence && found ? () => withAxEvidence(async (guest, taskRef) =>
        (await import("./runtime/ax/review/ax-review-incremental.ts")).readAxIncrementalReviewGit({
          guest, task: taskRef, workspace: task.workspacePath!,
          fromHeadSha: found.review.headSha!, toHeadSha: task.headSha!, baseSha, signal,
        })) : undefined;
      const readCodeImpact = buildNativeIndexes && found && codeImpactProvider
        ? () => codeImpactProvider.snapshot(task.project.id, task.headSha!, found.review.headSha!, async commits =>
          (await buildNativeIndexes(task, runOwner, found.review.headSha!, commits, signal)) ?? new Map())
        : withAxEvidence && found && codeImpactProvider
        ? () => codeImpactProvider.snapshot(task.project.id, task.headSha!, found.review.headSha!, shas =>
          withAxEvidence(async (guest, taskRef) => (await import("./runtime/ax/review/ax-review-code-index.ts")).buildAxReviewCodeIndexes({
            guest, task: taskRef, workspace: task.workspacePath!, head: task.headSha!, shas, signal,
          })))
        : undefined;
      const decision = await decideIncrementalReview({
        config,
        task,
        cwd: task.workspacePath ?? "",
        baseSha,
        previous: found
          ? { headSha: found.review.headSha!, findings: reviewResultOfLogs(await this.store.getLogs(found.review.id)).findings, streak: found.streak }
          : undefined,
        ...(codeImpact ? { codeImpact } : {}),
        ...(readGitEvidence ? { readGitEvidence } : {}),
        ...(readCodeImpact ? { readCodeImpact } : {}),
      });
      if (decision.kind === "full") {
        await log(`增量重审：全量审查（${decision.reason}）`);
        return undefined;
      }
      const { scope } = decision;
      const recordScope = (current: Task) => ({
        ...(current.payload && typeof current.payload === "object" && !Array.isArray(current.payload) ? (current.payload as Record<string, unknown>) : {}),
        [REVIEW_INCREMENTAL_PAYLOAD_KEY]: { fromHeadSha: scope.fromHeadSha },
      });
      if (native) {
        if (!await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: runOwner,
          key: REVIEW_INCREMENTAL_PAYLOAD_KEY, value: { fromHeadSha: scope.fromHeadSha } })) return undefined;
      } else if (ax) {
        const current = await this.ensureTaskStillRunning(task.id, "AX review scope lost its task claim", runOwner);
        if (!await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { payload: recordScope(current) })) return undefined;
      } else await this.store.updateTask(task.id, { payload: recordScope(task) });
      await log(
        `增量重审：只审 ${scope.fromHeadSha.slice(0, 8)}..${scope.toHeadSha.slice(0, 8)} 的 ${scope.files.length} 个文件（${scope.changedLines}/${scope.totalLines} 行），` +
          `${scope.affected.length} 个调用方，带上上一轮的 ${scope.previousFindings.length} 条发现`,
      );
      return incrementalReviewStatement(scope);
    } catch (error) {
      if (native) signal.throwIfAborted();
      await log(native ? "增量重审：无法验证 Substrate 的 Git 证据，全量审查"
        : ax ? "增量重审：无法验证 AX 工作区范围，全量审查" : `增量重审：判断失败，全量审查：${messageFromError(error)}`);
      return undefined;
    }
  }

  /**
   * The bot's still-open review threads for an `MR_UPDATED_REVIEW` to verify
   * on the new head, when auto-resolve is on for the project. The candidates
   * (and the notes each had) are recorded on the payload, so the writeback
   * only ever resolves threads this review was handed and nobody replied to
   * since. Never fails the review: any error leaves the threads alone.
   */
  private async reviewAutoResolveFor(task: Task, runOwner: string): Promise<string | undefined> {
    if (!task.mergeRequest) return undefined;
    const log = (message: string) => this.store.addLog(task.id, "system", message).catch(() => undefined);
    try {
      const decision = await decideReviewAutoResolve(this.store, { id: task.project.id, pathWithNamespace: task.project.pathWithNamespace });
      if (!decision.enabled) return undefined;
      const client = this.preparation.gitlabClient as Partial<ReviewAutoResolveClient> | undefined;
      if (!client?.listAllMergeRequestDiscussions) {
        await log("评审讨论自动 resolve：GitLab 客户端不支持读取讨论，跳过");
        return undefined;
      }
      const discussions = await client.listAllMergeRequestDiscussions.call(client, task.project.id, task.mergeRequest.iid);
      const candidates = reviewAutoResolveCandidates(discussions, this.config.botUsername);
      if (candidates.length === 0) {
        await log("评审讨论自动 resolve：没有未 resolve 的 bot 评审讨论");
        return undefined;
      }
      const saved = await this.store.setTaskPayloadKeyIfStatus({
        id: task.id, status: "RUNNING", liveRunOwner: runOwner,
        key: REVIEW_AUTO_RESOLVE_PAYLOAD_KEY, value: reviewAutoResolveMarker(task, candidates),
      });
      if (!saved) return undefined;
      await log(`评审讨论自动 resolve：交给 agent 验证 ${candidates.length} 条未 resolve 的 bot 评审讨论`);
      return reviewAutoResolveStatement(candidates);
    } catch (error) {
      await log(`评审讨论自动 resolve：读取讨论失败，本次不自动 resolve：${messageFromError(error)}`);
      return undefined;
    }
  }

  /**
   * After a re-review is written back: resolve the threads it verified fixed.
   * Best-effort and outside the writeback window, so a failure here never
   * retries (and re-posts) the review itself.
   */
  private async autoResolveReviewDiscussions(task: Task, logs: AgentLog[]): Promise<void> {
    if (task.trigger !== "MR_UPDATED_REVIEW" || !task.mergeRequest) return;
    const log = (message: string) => this.store.addLog(task.id, "system", message).catch(() => undefined);
    try {
      const latest = (await this.store.getTask(task.id)) ?? task;
      const marker = reviewAutoResolveMarkerOf(latest.payload);
      if (!marker || marker.candidates.length === 0) return;
      const verdicts = resolvedDiscussionsOfLogs(logs);
      if (verdicts.length === 0) {
        await log("评审讨论自动 resolve：agent 没有确认任何讨论已修复");
        return;
      }
      const outcome = await applyReviewAutoResolve({
        client: (this.preparation.gitlabClient ?? {}) as ReviewAutoResolveClient,
        task: latest,
        marker,
        verdicts,
        taskUrl: taskConsoleUrl(this.config.publicBaseUrl, task.id),
      });
      await log(
        `评审讨论自动 resolve：已 resolve ${outcome.resolved.length} 条` +
          (outcome.skipped.length > 0
            ? `，跳过 ${outcome.skipped.length} 条（${outcome.skipped.map((entry) => `${entry.discussionId.slice(0, 8)}：${entry.reason}`).join("；")}）`
            : ""),
      );
    } catch (error) {
      await log(`评审讨论自动 resolve 失败：${messageFromError(error)}`);
    }
  }

  /** H4: the registered agent task handler for a trigger, if any. */
  private agentHandlerFor(trigger: Task["trigger"]): AgentTaskHandler | undefined {
    const handler = this.preparation.taskHandlers?.registry.forTrigger(trigger);
    return handler?.kind === "agent" ? handler : undefined;
  }

  /**
   * H4: what an agent task handler's extension points get. The platform prepares the workspace (and the snapshot, for
   * `workspace: "snapshot"`) and moves the task to EXECUTING itself, so `snapshotWorkspace` is not offered here.
   */
  private agentTaskContext(task: Task, runOwner: string, signal: AbortSignal, agentInputs?: AgentInputWriter): AgentTaskContext {
    return {
      task,
      runOwner,
      signal,
      // M8c-2: the same check the inline completions ran before writing COMPLETED.
      ensureRunnableForCompletion: () => this.ensureTaskRunnableForCompletion(task, runOwner),
      markExecuting: async () => {
        await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { workerPhase: "EXECUTING" });
      },
      snapshotWorkspace: async () => {
        throw new Error("An agent task's workspace comes from the platform (AgentTaskHandler.workspace)");
      },
      // Phase 2 2.3-4: the agent's input files go into the task's workspace on this server's disk, as the review view
      // wrote them itself before. The workspace is that of the task object this context was built from (for prepare,
      // the runnableTask whose workspace was just prepared or snapshotted); it is not read again from the store.
      agentInputs: agentInputs ?? {
        writeFiles: async (directory, files, remove) => {
          if (!task.workspacePath) throw new Error("An agent task without a workspace has nowhere to write its inputs");
          await hostAgentInputWriter(task.workspacePath).writeFiles(directory, files, remove);
        },
      },
    };
  }

  /** H4: the handler's complete, after the agent run or for skipAgent; it writes the task's end state, as the inline completions do. */
  private async completeAgentTask(handler: AgentTaskHandler, ctx: AgentTaskContext, moduleState: unknown, finalMessage: string | undefined): Promise<void> {
    await handler.complete(ctx, moduleState, finalMessage === undefined ? {} : { finalMessage }, this.preparation.taskHandlers!.ports);
    this.agentSettledRuns.add(agentRunKey(ctx.task.id, ctx.runOwner));
  }

  /** H4: the handler's onSettled in the run's teardown, once the task is terminal (as the lane framework does). */
  private async settleAgentTask(handler: AgentTaskHandler, task: Task, runOwner: string): Promise<void> {
    const settledByThisRun = this.agentSettledRuns.delete(agentRunKey(task.id, runOwner));
    if (!handler.onSettled) return;
    const ports = this.preparation.taskHandlers!.ports;
    const latest = await this.store.getTask(task.id).catch(() => undefined);
    if (!latest || latest.status === "PENDING" || latest.status === "RUNNING") return;
    await Promise.resolve().then(() => handler.onSettled?.(task, latest.status, ports, { settledByThisRun }))
      .catch((error: unknown) => ports.log(`Task ${task.id}: settle cleanup failed: ${messageFromError(error)}`));
  }

  /** The registered agent task handlers' prompts, for buildPromptWithComposition (1.3 H7a); none without a registry (some tests). */
  private modulePrompts(): PromptOptions["modulePrompts"] {
    const registry = this.preparation.taskHandlers?.registry;
    if (!registry) return undefined;
    return (trigger) => registry.forTrigger(trigger);
  }

  /** The worker's own claim, heartbeat, cancellation and snapshot pieces, handed to a module's lane task (1.3 H1). */
  private laneTaskRunnerDeps(ports: ModulePorts): LaneTaskRunnerDeps {
    return {
      store: this.store,
      ports,
      enqueue: async (taskId, options) => { await this.preparation.enqueueTask?.(taskId, options); },
      runOwner: processTaskRunOwner,
      claimUntil: (now) => new Date(now.getTime() + PROCESS_TASK_CLAIM_TIMEOUT_MS).toISOString(),
      startClaimHeartbeat: (taskId, runOwner) => this.startProcessClaimHeartbeat(taskId, runOwner),
      startCancellationWatch: (taskId, runOwner, abort) => this.startRunnerCancellationWatcher(taskId, runOwner, abort, () => undefined),
      registerAbort: (taskId, abort) => {
        this.runnerAborts.set(taskId, abort);
        return () => { this.runnerAborts.delete(taskId); };
      },
      snapshotWorkspace: async (task, runOwner, input) =>
        (await this.prepareSnapshotTask(task, runOwner, { readOnly: input.readOnly, requiredShas: async () => [...input.shas] })).snapshot,
    };
  }









  /**
   * Gate write tasks (push / create MR) on the triggering user having completed
   * OAuth so their own token can be used. Returns true when the task was handled
   * here (suspended waiting for OAuth, or auto-cancelled past the deadline) and
   * the caller should stop processing.
   */
  private async enforceActorOAuthGate(task: Task): Promise<boolean> {
    const userAuth = this.preparation.userAuth;
    if (!userAuth || !taskWritesToRepo(task)) {
      return false;
    }
    let auth: ActorWriteAuth;
    try {
      auth = await resolveActorWriteAuth(task, userAuth, userAuth.hasWriteScope, this.config.gitlabUrl);
    } catch (error) {
      if (!(error instanceof GitLabUserAuthUnavailableError)) throw error;
      await this.store.addLog(task.id, "system", "GitLab actor authentication unavailable; retrying write task");
      if (!this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: ACTOR_OAUTH_RETRY_MS });
      return true;
    }
    if (auth.ok) {
      // Authorized (possibly just now): clear any prior suspension and proceed.
      if (task.awaitingActorOauthUserId !== undefined) {
        await this.store.updateTask(task.id, {
          awaitingActorOauthSince: undefined,
          awaitingActorOauthUserId: undefined,
        });
      }
      return false;
    }
    if (auth.reason === "no_actor") {
      // Nobody attributable to gate on — fall back to the bot as before.
      return false;
    }
    // Already waiting: cancel once past the deadline.
    if (task.awaitingActorOauthSince) {
      const waitedMs = Date.now() - new Date(task.awaitingActorOauthSince).getTime();
      if (waitedMs >= ACTOR_OAUTH_WAIT_MS) {
        await this.cancelAwaitingActorOAuthTask(task, auth);
        return true;
      }
      // Still within the window; re-arm the deadline check.
      const remaining = Math.max(ACTOR_OAUTH_WAIT_MS - waitedMs, 1_000);
      if (!this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: remaining });
      return true;
    }
    // First time we see it unauthorized: suspend, comment, and schedule cancel.
    try {
      return await this.suspendForActorOAuth(task, auth);
    } catch (error) {
      if (!(error instanceof GitLabUserAuthUnavailableError)) throw error;
      await this.store.addLog(task.id, "system", "GitLab actor authentication unavailable; retrying write task");
      if (!this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: ACTOR_OAUTH_RETRY_MS });
      return true;
    }
  }

  /**
   * Re-check actor authorization immediately before a write boundary. Only a
   * missing attributable actor may use the compatibility bot identity.
   */
  private async resolveFinalActorWriteAuthForTask(
    task: Task,
    includeWorkspaceRecovery = false,
  ): Promise<ActorWriteAuth> {
    const userAuth = this.preparation.userAuth;
    if (!userAuth) {
      return { ok: false, reason: "no_actor" };
    }
    let auth: ActorWriteAuth;
    try {
      auth = await resolveActorWriteAuth(task, userAuth, userAuth.hasWriteScope, this.config.gitlabUrl);
    } catch (error) {
      if (!(error instanceof GitLabUserAuthUnavailableError)) throw error;
      await this.store.addLog(task.id, "system", "GitLab actor authentication unavailable at write boundary; retrying once");
      await new Promise((resolve) => setTimeout(resolve, ACTOR_OAUTH_RETRY_MS));
      try {
        auth = await resolveActorWriteAuth(task, userAuth, userAuth.hasWriteScope, this.config.gitlabUrl);
      } catch (retryError) {
        if (!(retryError instanceof GitLabUserAuthUnavailableError)) throw retryError;
        await this.postTaskGateComment(task, actorOAuthUnavailableComment(task, includeWorkspaceRecovery), "actor OAuth");
        throw retryError;
      }
    }
    if (auth.ok || auth.reason === "no_actor") return auth;
    await this.postTaskGateComment(
      task,
      actorOAuthExpiredComment(task, auth, this.config.publicBaseUrl, includeWorkspaceRecovery),
      "actor OAuth",
    );
    await this.store.addLog(
      task.id,
      "system",
      `Write task terminated: @${auth.actor?.username ?? "user"} OAuth is unavailable (${auth.reason})`,
    );
    throw new ActorOAuthExpiredError(`Actor OAuth authorization unavailable before write (${auth.reason})`);
  }

  private async suspendForActorOAuth(task: Task, auth: Extract<ActorWriteAuth, { ok: false }>): Promise<boolean> {
    await this.store.updateTask(task.id, {
      awaitingActorOauthUserId: auth.actor?.gitlabUserId,
    });
    const rechecked = await this.resolveActorWriteAuthForTask(task);
    if (rechecked.ok || rechecked.reason === "no_actor") {
      await this.store.updateTask(task.id, {
        awaitingActorOauthSince: undefined,
        awaitingActorOauthUserId: undefined,
      });
      return false;
    }
    if (!(await this.postTaskGateComment(task, actorOAuthPromptComment(task, rechecked, this.config.publicBaseUrl), "actor OAuth"))) {
      if (!this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: ACTOR_OAUTH_RETRY_MS });
      return true;
    }
    await this.store.updateTask(task.id, {
      awaitingActorOauthSince: new Date().toISOString(),
      awaitingActorOauthUserId: rechecked.actor?.gitlabUserId,
    });
    const afterComment = await this.resolveActorWriteAuthForTask(task);
    if (afterComment.ok || afterComment.reason === "no_actor") {
      await this.store.updateTask(task.id, {
        awaitingActorOauthSince: undefined,
        awaitingActorOauthUserId: undefined,
      });
      return false;
    }
    await this.store.addLog(
      task.id,
      "system",
      `Write task suspended: waiting for @${afterComment.actor?.username ?? "user"} to complete OAuth (${afterComment.reason})`,
    );
    if (!this.axShuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: ACTOR_OAUTH_WAIT_MS });
    return true;
  }

  private async resolveActorWriteAuthForTask(task: Task): Promise<ActorWriteAuth> {
    const userAuth = this.preparation.userAuth;
    return userAuth
      ? resolveActorWriteAuth(task, userAuth, userAuth.hasWriteScope, this.config.gitlabUrl)
      : { ok: false, reason: "no_actor" };
  }

  private async cancelAwaitingActorOAuthTask(task: Task, auth: Extract<ActorWriteAuth, { ok: false }>): Promise<void> {
    const cancelled = await this.store.updateTaskIfStatus(task.id, "PENDING", {
      status: "CANCELLED",
      completedAt: new Date().toISOString(),
      errorMessage: `Auto-cancelled: @${auth.actor?.username ?? "user"} did not complete OAuth within 15 minutes`,
      awaitingActorOauthSince: undefined,
      awaitingActorOauthUserId: undefined,
    });
    if (!cancelled) {
      return;
    }
    await this.postTaskGateComment(task, actorOAuthTimeoutComment(task, auth), "actor OAuth");
    await this.store.addLog(task.id, "system", "Write task auto-cancelled: actor OAuth not completed in time");
  }

  /**
   * Records "this credential actually launched a container". Never blocks a
   * launch: an audit write that fails is worth a log line and nothing more.
   */
  private async recordCredentialUsedAudit(task: Task, credential: CredentialAttribution): Promise<void> {
    try {
      await this.store.createAuditEvent(
        credentialAuditToStoreInput(
          credentialUsedAuditRecord({ task, agent: task.agent, credential }),
        ),
      );
    } catch (error) {
      await this.store.addLog(task.id, "system", `Failed to record credential audit: ${messageFromError(error)}`);
    }
  }

  private async writeCredentialAudit(task: Task, outcome: Extract<
    CredentialScopeGateOutcome,
    { kind: "retry" | "blocked" }
  >): Promise<void> {
    try {
      await this.store.createAuditEvent(credentialAuditToStoreInput(outcome.audit));
    } catch (error) {
      await this.store.addLog(task.id, "system", `Failed to record credential audit: ${messageFromError(error)}`);
    }
  }

  /**
   * The plan's public address comes from the deployment's PUBLIC_BASE_URL alone, so on AX an invalid one is a deterministic
   * refusal (D-72 MR-4, R9c): retrying cannot fix it. Docker keeps the plain error.
   */
  private validatePublicPlanUrlFor(task: Task, url: string): void {
    try {
      validatePublicPlanUrl(url);
    } catch (error) {
      if (!this.axFor(task)) throw error;
      throw axRefusal("部署的公开地址（PUBLIC_BASE_URL）无效或不是外部可达的地址，计划无法发布到批注页面。请联系 CI Agent 管理员修正后重新触发。",
        messageFromError(error));
    }
  }

  /**
   * assertInjectionUnderEnforce 的 worker 包装：详细成因只进日志，errorMessage 只带
   * userMessage（会经终态备注外泄给项目 REPORTER+）。
   */
  private usesCodexNativeOAuthGateway(task: Task): boolean {
    const recorded = providerResolvedFromTask(task);
    const controlled = task.agent === "codex" &&
      (task.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend !== undefined;
    if (controlled && recorded) return recorded.gateway === "codex-native-oauth";
    return (controlled || isOrdinaryCodexGatewayTask(task)) &&
      (recorded?.gateway === "codex-native-oauth" ||
        Boolean(this.preparation.credentialDeliveries?.forMethod("codex-native-oauth")));
  }

  private async requireInjection(
    taskId: string,
    injection: CredentialInjection | undefined,
    actualProvider?: string,
    /** D-72 MR-4 (R7b): an AX run; the credential stays missing until someone binds one, so it is a deterministic refusal. */
    ax = false,
  ): Promise<CredentialInjection> {
    try {
      assertInjectionUnderEnforce(injection, actualProvider);
      return injection;
    } catch (error) {
      if (error instanceof MissingCredentialInjectionError) {
        // On AX a failed log write must not replace the refusal; Docker keeps its behaviour.
        const logged = this.store.addLog(taskId, "system", error.message);
        await (ax ? logged.catch(() => undefined) : logged);
        if (ax) throw new AxDeterministicRefusalError(error.userMessage);
        throw new Error(error.userMessage);
      }
      throw error;
    }
  }

  /**
   * Runs the task's credential gate and applies whatever it decided.
   * Returns the outcome so processTask can both honour `halt` and reuse an
   * allowed resolution for the launch. The gate itself decides
   * retryability; this method only dispatches side effects by `kind`.
   */
  private async enforceCredentialScopeGate(task: Task): Promise<WorkerCredentialGateOutcome | undefined> {
    const gate = this.preparation.credentialScopeGate;
    if (!gate) {
      return undefined;
    }
    const retryCount = credentialScopeRetryCountOf(task);
    let outcome: WorkerCredentialGateOutcome;
    try {
      outcome = await gate({ task, retryCount });
    } catch (error) {
      // A gate that throws (a store outage, say) is "no verdict", not "no
      // credential": retried on the gate's own schedule, then blocked — never
      // launched on the deployment-wide credentials. This call site sits
      // outside processTask's own try, so the error must not escape either.
      outcome = credentialLookupErrorOutcome({ task, retryCount, stage: "gate", error });
    }
    if (outcome.kind === "allowed") {
      // The injection lookup moves up here so a failure gets the same retry as
      // the gate; the launch reuses this row instead of querying again.
      const id = outcome.resolution.credentialId;
      try {
        outcome = { ...outcome, admittedCredential: { id, row: await this.store.getCredential(id) } };
      } catch (error) {
        outcome = credentialLookupErrorOutcome({ task, retryCount, stage: "injection", error });
      }
    }
    switch (outcome.kind) {
      case "skipped":
      case "allowed":
        return outcome;
      case "retry":
        await this.applyCredentialRetryOutcome(task, outcome);
        return outcome;
      case "blocked":
        await this.applyBlockedCredentialOutcome(task, outcome);
        return outcome;
    }
  }

  private async applyCredentialRetryOutcome(
    task: Task,
    outcome: Extract<CredentialScopeGateOutcome, { kind: "retry" }>,
  ): Promise<void> {
    // The count lands before the re-enqueue: writing it afterwards would let
    // another instance pick the task up on the old count and never converge.
    // A single-key write, not a payload read-modify-write: while this gate was
    // resolving (up to three GitLab round trips), appendPendingMergeRequestAutoFixSource
    // may have merged a new fix source into the very same PENDING payload under
    // the merge request lock, which this CAS does not hold.
    const bumped = await this.store.setTaskPayloadKeyIfStatus({
      id: task.id,
      status: "PENDING",
      key: CREDENTIAL_SCOPE_RETRY_COUNT_KEY,
      value: outcome.nextRetryCount,
    });
    if (!bumped) {
      return;
    }
    if (!this.preparation.enqueueTask) {
      // No way to come back: block rather than leave the task silently PENDING.
      await this.applyBlockedCredentialOutcome(
        task,
        blockedOutcomeFrom(outcome, { task, publicBaseUrl: this.config.publicBaseUrl }),
      );
      return;
    }
    await this.store.addLog(task.id, "system", outcome.logLine);
    await this.writeCredentialAudit(task, outcome);
    if (!this.axShuttingDown) await this.preparation.enqueueTask(task.id, { delayMs: outcome.delayMs });
  }

  private async applyBlockedCredentialOutcome(
    task: Task,
    outcome: Extract<CredentialScopeGateOutcome, { kind: "blocked" }>,
  ): Promise<void> {
    const completedAt = new Date().toISOString();
    // No reportStatus / reportDecisionAt on purpose, same as
    // cancelAwaitingActorOAuthTask: a denial is "the task was never allowed to
    // start", not "the run failed and needs a report". The status note plus the
    // guidance comment are the only outward channels.
    const patch = {
      status: "BLOCKED_CREDENTIAL_SCOPE",
      completedAt,
      errorMessage: outcome.errorMessage,
    } as const;
    if (task.mergeRequest) {
      // cancelMergeRequestReviewTask bails out before releasing the lifecycle
      // once the task is no longer active, so the release must happen while the
      // task is still PENDING; the status is then corrected from CANCELLED.
      // Leaving the lifecycle pointed at a denied task would make every later
      // review on the same MR be SUPERSEDED or deferred.
      const released = await this.store.cancelMergeRequestReviewTask({ taskId: task.id, completedAt });
      if (!released.cancelled) {
        return;
      }
      const blocked = await this.store.updateTaskIfStatus(task.id, "CANCELLED", patch);
      if (!blocked) {
        return;
      }
      await this.enqueueFollowUpTask(task.id, released.followUpTaskId);
    } else {
      const blocked = await this.store.updateTaskIfStatus(task.id, "PENDING", patch);
      if (!blocked) {
        return;
      }
    }
    await this.store.addLog(task.id, "system", outcome.logLine);
    await this.writeCredentialAudit(task, outcome);
    // These tasks already posted a "queued" status note at creation; without
    // this it would sit at "queued" forever, contradicting the guidance comment.
    await this.scheduleTerminalStatusNoteUpdate(task.id, "BLOCKED_CREDENTIAL_SCOPE", outcome.errorMessage);
    // Returns false for console-created tasks with neither MR nor issue. That
    // is expected and must not change anything written above.
    await this.postTaskGateComment(task, outcome.comment, "credential scope");
  }

  private async postTaskGateComment(task: Task, body: string, purpose: string): Promise<boolean> {
    const client = this.preparation.gitlabClient;
    try {
      if (task.mergeRequest && client?.createMergeRequestNote) {
        await client.createMergeRequestNote({
          projectId: task.project.id,
          mergeRequestIid: task.mergeRequest.iid,
          body,
        });
        return true;
      } else if (task.issue && client?.createIssueNote) {
        await client.createIssueNote({
          projectId: task.project.id,
          issueIid: task.issue.iid,
          body,
        });
        return true;
      }
      await this.store.addLog(task.id, "system", `Failed to post ${purpose} comment: GitLab note client is unavailable`);
      return false;
    } catch (error) {
      await this.store.addLog(task.id, "system", `Failed to post ${purpose} comment: ${messageFromError(error)}`);
      return false;
    }
  }

  private async supersedeIfMergeRequestActivePointerMoved(task: Task): Promise<boolean> {
    if (!isAutomaticMergeRequestReviewTask(task)) {
      return false;
    }
    if (!task.mergeRequest || !task.headSha) {
      return false;
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (
      lifecycle?.pendingTaskId === task.id &&
      (!lifecycle.pendingHeadSha || lifecycle.pendingHeadSha === task.headSha)
    ) {
      return false;
    }
    // Back-to-back pushes: this queued automatic review holds the active slot,
    // but a newer head has already been recorded behind it. Running it would
    // spend a whole review on a head whose result is discarded the moment it
    // finishes, so it gives the slot to the newer head before it starts.
    const newerHeadWaiting = lifecycle?.status === "OPEN" &&
      lifecycle.activeTaskId === task.id &&
      Boolean(lifecycle.pendingTaskId) &&
      Boolean(lifecycle.pendingHeadSha) &&
      lifecycle.pendingHeadSha !== task.headSha;
    if (
      !newerHeadWaiting && (
        lifecycle?.status !== "OPEN" ||
        !lifecycle.activeTaskId ||
        (
          lifecycle.activeTaskId === task.id &&
          (!lifecycle.activeHeadSha || lifecycle.activeHeadSha === task.headSha)
        )
      )
    ) {
      return false;
    }
    const finalized = await this.store.finalizeMergeRequestReviewTask({
      taskId: task.id,
      status: "COMPLETED",
      completedAt: new Date().toISOString(),
    });
    if (finalized.task.status !== "SUPERSEDED") {
      return false;
    }
    await this.store.addLog(task.id, "system", "Task superseded before runner execution");
    await this.enqueueFollowUpTask(task.id, finalized.followUpTaskId);
    await this.scheduleTerminalStatusNoteUpdate(
      task.id,
      "SUPERSEDED",
      "Superseded by newer merge request head before runner execution",
    );
    return true;
  }

  private async deferUnlessMergeRequestReviewTaskReserved(task: Task): Promise<boolean> {
    if (!isAutomaticMergeRequestReviewTask(task) || !task.mergeRequest) {
      return false;
    }
    if (!task.headSha) {
      const activeTasks = await this.store.listActiveMergeRequestTasks(task.project.id, task.mergeRequest.iid);
      const occupyingTask = activeTasks.find((activeTask) =>
        activeTask.id !== task.id &&
        (activeTask.status === "PENDING" || activeTask.status === "RUNNING") &&
        isAutomaticMergeRequestReviewTask(activeTask)
      );
      if (!occupyingTask) {
        return false;
      }
      const superseded = await this.store.updateTaskIfStatus(task.id, "PENDING", {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: "Superseded by active merge request review",
      });
      await this.store.addLog(task.id, "system", `Task superseded behind active merge request review ${occupyingTask.id}`);
      if (superseded) {
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by active merge request review",
        );
      }
      return true;
    }

    const reservationGeneration = await this.prepareAutomaticMergeRequestReservation(task);
    if (!reservationGeneration) {
      return true;
    }

    const reservation = await this.store.reserveMergeRequestReviewTask({
      trigger: task.trigger,
      project: task.project,
      mergeRequest: task.mergeRequest,
      agent: task.agent,
      // A reservation builds a NEW task row; carrying the spent retry budget
      // over would leave it no room for a single GitLab hiccup.
      payload: payloadWithoutCredentialScopeRetryCount(task.payload),
      headSha: task.headSha,
      lastReviewedSha: task.lastReviewedSha,
      rerunReason: task.rerunReason,
      generation: reservationGeneration.generation,
      containerId: task.containerId,
      workspacePath: task.workspacePath,
    });
    if (reservation.preemptedTaskId) {
      // This reservation interrupted an automatic review still running on an
      // older head (already SUPERSEDED in the store): stop its runner here; the
      // cancellation watcher of the worker running it is the fallback.
      await this.stopPreemptedMergeRequestReview(reservation.preemptedTaskId);
      if (reservation.status === "enqueue" && reservation.enqueueTaskId && reservation.enqueueTaskId !== task.id) {
        await this.enqueueFollowUpTask(task.id, reservation.enqueueTaskId);
      }
    }
    if (reservation.status === "enqueue" && reservation.enqueueTaskId === task.id) {
      return false;
    }
    if (reservation.status === "ignored" && reservation.reason === "merge_request_closed") {
      const cancelled = await this.store.updateTaskIfStatus(task.id, "PENDING", {
        status: "CANCELLED",
        completedAt: new Date().toISOString(),
        errorMessage: "Merge request lifecycle is closed",
      });
      if (cancelled) {
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "CANCELLED",
          "Merge request lifecycle is closed",
        );
      }
    } else if (reservation.status === "ignored" && reservation.reason === "stale_lifecycle_generation") {
      const superseded = await this.store.updateTaskIfStatus(task.id, "PENDING", {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: "Superseded by newer merge request lifecycle generation",
        generation: reservationGeneration.generation,
      });
      if (superseded) {
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by newer merge request lifecycle generation",
        );
      }
    } else if (reservation.status === "ignored" || reservation.task?.id !== task.id) {
      const superseded = await this.store.updateTaskIfStatus(task.id, "PENDING", {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: "Superseded by latest-head reservation",
      });
      if (superseded) {
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by latest-head reservation",
        );
      }
    }
    await this.store.addLog(task.id, "system", "Task deferred by latest-head reservation");
    return true;
  }

  private async prepareAutomaticMergeRequestReservation(
    task: Task,
  ): Promise<{ generation: number } | undefined> {
    if (!task.mergeRequest || !isAutomaticMergeRequestReviewTask(task)) {
      return { generation: task.generation ?? 1 };
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    const generation = task.generation ?? generationForLegacyMergeRequestTask(task, lifecycle);
    if (lifecycle?.status !== "OPEN" || generation === lifecycle.generation) {
      return { generation };
    }
    const superseded = await this.store.updateTaskIfStatus(task.id, "PENDING", {
      status: "SUPERSEDED",
      completedAt: new Date().toISOString(),
      errorMessage: "Superseded by newer merge request lifecycle generation",
      generation,
    });
    await this.store.addLog(
      task.id,
      "system",
      "Task superseded before latest-head reservation because lifecycle generation moved",
    );
    if (superseded) {
      await this.scheduleTerminalStatusNoteUpdate(
        task.id,
        "SUPERSEDED",
        "Superseded by newer merge request lifecycle generation",
      );
    }
    return undefined;
  }

  private async stopPreemptedMergeRequestReview(taskId: string): Promise<void> {
    await revokeSupersededTaskProxyTokens(this.store, taskId);
    await this.store.addLog(taskId, "system", "Task interrupted: a newer merge request head arrived").catch(() => undefined);
    await Promise.resolve()
      .then(() => this.stopRunnerOf(taskId, PREEMPTED_BY_NEWER_HEAD_MESSAGE))
      .catch(() => undefined);
    await this.scheduleTerminalStatusNoteUpdate(taskId, "SUPERSEDED", PREEMPTED_BY_NEWER_HEAD_MESSAGE)
      .catch(() => undefined);
  }

  private async enqueueFollowUpTask(taskId: string, followUpTaskId: string | undefined): Promise<void> {
    if (!followUpTaskId) {
      return;
    }
    if (!this.preparation.enqueueTask) {
      await this.store.addLog(taskId, "system", `Follow-up enqueue unavailable for task ${followUpTaskId}`);
      return;
    }
    const claimedStatusNoteTask = await claimQueuedStatusNoteCreation(followUpTaskId, this.store, this.reporter);
    try {
      if (!this.axShuttingDown) await this.preparation.enqueueTask(followUpTaskId);
      scheduleClaimedQueuedStatusNote(claimedStatusNoteTask, this.store, this.reporter);
    } catch (error) {
      if (claimedStatusNoteTask) {
        await resetQueuedStatusNoteClaim(followUpTaskId, this.store).catch(() => undefined);
      }
      await this.store.addLog(taskId, "system", `Follow-up enqueue failed: ${messageFromError(error)}`);
    }
  }

  private async recoverRetainedDockerReview(
    task: Task, runOwner: string, signal: AbortSignal,
  ): Promise<"applied" | "pending" | "fenced" | "unavailable" | "unconfirmed"> {
    const recovered = await this.dockerTaskRuntime.recoverRetainedReview(task.id, runOwner, signal);
    if (typeof recovered !== "object") return recovered;
    const { finalized } = recovered;
    await this.preparation.credentialDelivery?.revoke({ taskId: task.id }).catch(() => undefined);
    if (finalized.task.status === "SUPERSEDED") {
      await this.enqueueFollowUpTask(task.id, finalized.followUpTaskId);
      await this.scheduleTerminalStatusNoteUpdate(task.id, "SUPERSEDED", "Superseded by newer merge request head");
    } else if (isReportableStatus(finalized.task.status) && finalized.shouldReport) {
      try {
        await this.preparation.enqueueReportRetry?.(task.id, 0);
      } catch {
        // The transaction already left a durable PENDING report for reconciliation.
        await this.store.addLog(task.id, "system", "Retained Docker review report enqueue failed").catch(() => undefined);
      }
    }
    await this.cleanupTerminalBrowserResources(task.id).catch(() => undefined);
    return "applied";
  }

  private async cleanupRecoveredAxTerminalTask(taskId: string, runOwner: string | undefined): Promise<boolean> {
    const ax = this.axLoaded;
    if (!ax) return true;
    return cleanupRecoveredAxTask(ax, this.store, {
      taskId, runOwner,
      revokeCredentials: () => this.preparation.credentialDelivery?.revoke({ taskId }),
      redactor: () => this.persistRedactorFor([ax.workspaceConfig.gitlabToken]),
    });
  }

  private async classifyRecoveredMergeRequestTask(task: Task, retainedExecutionUnconfirmed: boolean): Promise<boolean> {
    // Receipt consumption also requires the slash review's original open lifecycle.
    const retainedReceiptReview = retainedExecutionUnconfirmed && this.dockerTaskRuntime.canRecoverRetainedReview &&
      task.trigger === "SLASH_REVIEW" && task.agent === "codex" && providerResolvedFromTask(task)?.actual === "copilot";
    if (!task.mergeRequest || (!isAutomaticMergeRequestReviewTask(task) && !retainedReceiptReview)) {
      return false;
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (!lifecycle || lifecycle.status === "CLOSED") {
      await this.cancelRunningTask(
        task.id,
        lifecycle ? "Merge request lifecycle is closed" : "Merge request lifecycle is unavailable",
        task.runOwner,
      );
      await this.store.addLog(
        task.id,
        "system",
        "Recovered process claim cancelled because merge request lifecycle is unavailable or closed",
      );
      await this.cleanupRecoveredAxTerminalTask(task.id, task.runOwner);
      return true;
    }
    const generation = task.generation ?? generationForLegacyMergeRequestTask(task, lifecycle);
    if (lifecycle.generation !== generation) {
      const superseded = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", task.runOwner ?? "", {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: "Superseded by newer merge request lifecycle generation",
        generation,
      });
      await this.store.addLog(
        task.id,
        "system",
        "Recovered process claim superseded by newer merge request lifecycle generation",
      );
      if (superseded) {
        await this.cleanupTerminalBrowserResources(task.id);
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by newer merge request lifecycle generation",
        );
        await this.cleanupRecoveredAxTerminalTask(task.id, task.runOwner);
      }
      return true;
    }
    // A newer head in the same generation reuses this checkout. Leave its
    // pending review behind the current task until the original exec is resolved.
    if (retainedExecutionUnconfirmed) return false;
    if (task.generation === undefined) {
      const updated = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", task.runOwner ?? "", {
        generation,
      });
      if (!updated) {
        return true;
      }
      task = updated;
    }
    if (lifecycle.activeTaskId && lifecycle.activeTaskId !== task.id) {
      const superseded = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", task.runOwner ?? "", {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: "Superseded by active merge request review",
      });
      await this.store.addLog(
        task.id,
        "system",
        "Recovered process claim superseded by another active merge request review",
      );
      if (superseded) {
        await this.cleanupTerminalBrowserResources(task.id);
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by active merge request review",
        );
        await this.cleanupRecoveredAxTerminalTask(task.id, task.runOwner);
      }
      return true;
    }
    if (task.headSha && lifecycle.activeHeadSha && lifecycle.activeHeadSha !== task.headSha) {
      const superseded = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", task.runOwner ?? "", {
        status: "SUPERSEDED",
        completedAt: new Date().toISOString(),
        errorMessage: "Superseded by active merge request head",
      });
      await this.store.addLog(
        task.id,
        "system",
        "Recovered process claim superseded by active merge request head",
      );
      if (superseded) {
        await this.cleanupTerminalBrowserResources(task.id);
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by active merge request head",
        );
        await this.cleanupRecoveredAxTerminalTask(task.id, task.runOwner);
      }
      return true;
    }
    if (task.headSha && lifecycle.pendingTaskId && lifecycle.pendingHeadSha && lifecycle.pendingHeadSha !== task.headSha) {
      const finalized = await this.finalizeMergeRequestTask(task, {
        status: "FAILED",
        completedAt: new Date().toISOString(),
        errorMessage: "Recovered expired process claim superseded by newer merge request head",
      }, task.runOwner);
      await this.store.addLog(
        task.id,
        "system",
        "Recovered process claim superseded by newer pending merge request head",
      );
      if (finalized.task?.status === "SUPERSEDED") {
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Recovered expired process claim superseded by newer merge request head",
        );
      }
      // Before the follow-up is enqueued: its run may need the MR writer or credential this task still holds.
      await this.cleanupRecoveredAxTerminalTask(task.id, task.runOwner);
      await this.enqueueFollowUpTask(task.id, finalized.followUpTaskId);
      return true;
    }
    return false;
  }

  private async cancelRunningTask(taskId: string, errorMessage: string, runOwner?: string): Promise<boolean> {
    const patch = {
      status: "CANCELLED",
      completedAt: new Date().toISOString(),
      errorMessage,
      ...releaseProcessClaimPatch(),
    } as const;
    const cancelled = runOwner
      ? await this.store.updateTaskIfStatusAndRunOwner(taskId, "RUNNING", runOwner, patch)
      : await this.store.updateTaskIfStatus(taskId, "RUNNING", patch);
    if (!cancelled) {
      return false;
    }
    // Before stopping the container, not after: a persistent container reused by
    // `docker exec` keeps its token, and anything it sends during the teardown
    // window would still be forwarded with the cancelled task's credential.
    await this.preparation.credentialDelivery?.revoke({ taskId }).catch(() => undefined);
    await this.cleanupTerminalBrowserResources(taskId);
    await this.dockerTaskRuntime.cancelLiveTask(taskId, errorMessage);
    await this.scheduleTerminalStatusNoteUpdate(taskId, "CANCELLED", errorMessage);
    return true;
  }

  private async cleanupTerminalBrowserResources(taskId: string): Promise<void> {
    try {
      const task = await this.store.getTask(taskId);
      if (!task) {
        return;
      }
      await cleanupTerminalBrowserResources(task, this.config);
      const ax = this.axFor(task);
      if (ax && (task.payload as { axBrowserPublisher?: unknown } | undefined)?.axBrowserPublisher) {
        await ax.retireTaskBrowserPublisher(taskId);
      }
    } catch (error) {
      await this.store.addLog(
        taskId,
        "system",
        `Browser resource cleanup failed: ${messageFromError(error)}`,
      ).catch(() => undefined);
    }
  }

  /**
   * The PENDING gate's resolution is a snapshot. In enforce mode, verify its
   * exact binding and credential again at each process-launch boundary so an
   * administrator's unbind/disable takes effect before any agent code runs.
   */
  private async assertCredentialResolutionStillUsable(
    task: Task,
    resolution: CredentialAttributionWithMethod | undefined,
    containerName = task.containerId,
  ): Promise<void> {
    if (!resolution?.bindingId) {
      return;
    }

    let credential: Awaited<ReturnType<TaskStore["getCredential"]>>;
    let binding: Awaited<ReturnType<TaskStore["getCredentialBinding"]>>;
    try {
      [credential, binding] = await Promise.all([
        this.store.getCredential(resolution.credentialId),
        this.store.getCredentialBinding(resolution.bindingId),
      ]);
    } catch (error) {
      await this.store.addLog(
        task.id,
        "system",
        `Credential launch revalidation failed: ${messageFromError(error)}`,
      );
      if (containerName) {
        await this.dockerTaskRuntime.stopRetainedWorkspace(containerName).catch(() => undefined);
      }
      throw new Error("凭证状态暂时无法确认，请稍后重新触发任务");
    }

    const invalidReason = !credential
      ? "credential was deleted"
      : credential.disabledReason
        ? "credential was disabled"
        : !binding
          ? "binding was removed"
          : binding.credentialId !== resolution.credentialId
            ? "binding changed credential"
            : undefined;
    if (!invalidReason) {
      return;
    }

    await this.store.addLog(
      task.id,
      "system",
      `Credential launch revalidation rejected binding ${resolution.bindingId}: ${invalidReason}.`,
    );
    if (containerName) {
      await this.dockerTaskRuntime.stopRetainedWorkspace(containerName).catch((error) => {
        void this.store.addLog(
          task.id,
          "system",
          `Failed to stop the container after credential revalidation: ${messageFromError(error)}`,
        ).catch(() => undefined);
      });
    }
    throw new Error(`未找到可用凭证：请项目 Maintainer 绑定 ${task.agent} 凭证后重新触发`);
  }

  /**
   * 关闭「容器已建、lifecycle 行还没写」这段窗口里凭证被删除/停用而失效器查不到
   * 该行的漏停。只在 enforce 且本次确实解析到凭证时生效；凭证仍可用是常态，多一次
   * 主键读。凭证已消失或已被置 disabledReason 时立刻停掉刚建的容器并让本次任务失败。
   */
  private async assertRetainedCredentialStillUsable(
    task: Task,
    containerName: string,
    credentialId: string | undefined,
  ): Promise<void> {
    if (!credentialId) {
      return;
    }
    // 读失败不是「凭证已失效」：DB 抖动不应停掉一个正常容器，交给下一次任务。
    const credential = await this.store.getCredential(credentialId).catch(() => undefined);
    const invalidReason = !credential
      ? "was deleted"
      : credential.disabledReason
        ? "was disabled"
        : undefined;
    if (!invalidReason) {
      return;
    }
    await this.store.addLog(
      task.id,
      "system",
      `Credential ${credentialId} ${invalidReason} while the retained container was being created; stopping it.`,
    );
    await this.dockerTaskRuntime.stopRetainedWorkspace(containerName).catch((error) => {
      void this.store.addLog(
        task.id,
        "system",
        `Failed to stop the container started with an invalidated credential: ${messageFromError(error)}`,
      ).catch(() => undefined);
    });
    // 措辞与 assertInjectionUnderEnforce 的 userMessage 同口径：errorMessage 会经
    // 终态备注外泄给 REPORTER+，凭证 id 只留在上面的日志里。
    throw new Error(`未找到可用凭证：请项目 Maintainer 绑定 ${task.agent} 凭证后重新触发`);
  }

  private async isMergeRequestTaskStopped(task: Task): Promise<boolean> {
    if (!task.mergeRequest) {
      return false;
    }
    const latestTask = await this.store.getTask(task.id);
    if (!latestTask || latestTask.status === "CANCELLED") {
      return true;
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    return lifecycle?.status === "CLOSED";
  }

  private async shouldReportSuccess(task: Task): Promise<boolean> {
    const latestTask = await this.store.getTask(task.id);
    if (latestTask?.status !== "COMPLETED" && latestTask?.status !== "COMPLETED_WITH_POLICY_VIOLATION") {
      return false;
    }
    return this.ensureMergeRequestReportEligible(latestTask, latestTask.reportAttempts ?? 0);
  }

  private async shouldReportRetry(task: Task, reportAttempts: number): Promise<boolean> {
    if (!task.mergeRequest) {
      return true;
    }
    return this.ensureMergeRequestReportEligible(task, reportAttempts);
  }

  private async ensureMergeRequestReportEligible(task: Task, reportAttempts: number): Promise<boolean> {
    const reason = await this.mergeRequestReportSuppressionReason(task);
    if (!reason) {
      return true;
    }
    const patch = {
      reportStatus: "SUPPRESSED",
      reportAttempts,
      nextReportAt: undefined,
      lastReportError: `report suppressed because ${reason}`,
      ...releaseProcessClaimPatch(),
    } as const;
    const suppressed = task.reportStatus
      ? await this.updateReportState(task, patch)
      : await this.store.updateTask(task.id, patch);
    if (!suppressed) {
      return false;
    }
    await this.store.addLog(task.id, "system", `Report skipped because ${reason}`);
    await this.scheduleSuppressedStatusNoteUpdate(suppressed, `Report skipped because ${reason}`);
    return false;
  }

  private async scheduleSuppressedStatusNoteUpdate(task: Task, fallbackReason: string): Promise<void> {
    const status = terminalStatusNoteStatus(task.status);
    if (!status) {
      return;
    }
    await this.scheduleTerminalStatusNoteUpdate(task.id, status, fallbackReason);
  }

  private async scheduleTerminalStatusNoteUpdate(
    taskId: string,
    status: TerminalStatusNoteStatus,
    fallbackReason: string,
  ): Promise<void> {
    await scheduleTerminalStatusNoteUpdateWork(
      taskId,
      status,
      fallbackReason,
      this.store,
      this.reporter,
      this.preparation.enqueueReportRetry && ((id, delayMs) => this.axShuttingDown
        ? Promise.resolve()
        : this.preparation.enqueueReportRetry!(id, delayMs)),
    );
  }

  private async scheduleRunningStatusNoteUpdate(taskId: string): Promise<void> {
    await scheduleRunningStatusNoteUpdateWork(taskId, this.store, this.reporter);
  }

  private async mergeRequestReportSuppressionReason(task: Task): Promise<string | undefined> {
    if (!task.mergeRequest) {
      return undefined;
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (task.status === "COMPLETED" && task.trigger === "CI_REBASE" && (this.axFor(task) || isPinnedSubstrateReview(task))) {
      const publication = isPinnedSubstrateReview(task) ? readPublishedSubstrateRebase(task) : readAxRebasePublication(task);
      if (!publication?.published || task.reportableHeadSha !== publication.candidateSha ||
          task.reportableGeneration !== publication.generation || lifecycle?.status !== "OPEN" ||
          lifecycle.generation !== publication.generation) {
        return "Rebase publication no longer matches the open merge request";
      }
      const resolver = this.preparation.userAuth;
      const auth = resolver && await resolveActorWriteAuth(task, resolver, resolver.hasWriteScope, this.config.gitlabUrl);
      if (!auth?.ok) return "Rebase actor authorization is unavailable";
      try {
        if (await this.readRebaseSource(task, publication, auth.token) !== publication.candidateSha) {
          return "Rebase source advanced before reporting";
        }
      } catch (error) {
        if (classifyGitLabReportError(error).retryable) throw error;
        return "Rebase source is no longer available";
      }
      return undefined;
    }
    if (task.status === "COMPLETED" && (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || isNativeDirectMr(task)) && isPinnedSubstrateReview(task)) {
      const published = readPublishedSubstrateApprovedMr(task);
      if (!published || task.reportableHeadSha !== published.headSha || task.reportableGeneration !== published.generation ||
        lifecycle?.status !== "OPEN" || lifecycle.generation !== published.generation) {
        return "Native implementation publication no longer matches the open merge request";
      }
      const resolver = this.preparation.userAuth;
      const auth = resolver && await resolveActorWriteAuth(task, resolver, resolver.hasWriteScope, this.config.gitlabUrl);
      if (!auth?.ok) return "Native implementation approval authorization is unavailable";
      try {
        if (await this.readAuthorizedDirectMrSource(task, auth.token) !== published.headSha) return "Native implementation branch advanced before reporting";
      } catch (error) {
        if (classifyGitLabReportError(error).retryable) throw error;
        return "Native implementation branch is no longer available";
      }
      return undefined;
    }
    // AX only (controlledMrWriterState is undefined without an AX Worker).
    // Only a completed controlled writer reports against its postflight proof.
    // A failed one may never have reached postflight (timeout, proof or OAuth
    // failure): its failure report follows the ordinary rules below, so the
    // user still learns why the run failed.
    const controlled = task.status === "COMPLETED" ? await this.controlledMrWriterState(task) : undefined;
    if (controlled) {
      if (!lifecycle || lifecycle.status !== "OPEN" || lifecycle.generation !== controlled.launch.writeScope!.generation) {
        return "controlled MR lifecycle generation is unavailable or changed";
      }
      let postflight;
      try { postflight = (await import("./task-controlled-writer.ts")).readControlledMrPostflight(task, controlled); }
      catch { return "controlled MR postflight proof is unavailable or changed"; }
      if (task.reportableGeneration !== controlled.launch.writeScope!.generation || task.reportableHeadSha !== postflight.finalHeadSha) {
        return "controlled MR report eligibility proof changed";
      }
      try { await this.assertControlledMrRemote(task, postflight.finalHeadSha, controlled.launch.writeScope); }
      catch (error) {
        // A transient authenticated read failure remains on the existing
        // report retry path. A definite source/lifecycle mismatch suppresses.
        if (error instanceof GitLabUserAuthUnavailableError || classifyGitLabReportError(error).retryable) throw error;
        return "controlled MR remote source or final HEAD changed";
      }
      return undefined;
    }
    if (isStandaloneMergeRequestFixTask(task)) {
      return lifecycle?.status === "CLOSED" ? "merge request lifecycle is closed" : undefined;
    }
    if (!lifecycle) {
      return "merge request lifecycle is unavailable";
    }
    if (lifecycle.status === "CLOSED") {
      return "merge request lifecycle is closed";
    }
    if (task.reportableGeneration === undefined) {
      return "report eligibility token is missing";
    }
    const reportableHeadSha = task.reportableHeadSha ?? (
      isAutomaticMergeRequestReviewTask(task) ? undefined : task.headSha ?? lifecycle.headSha
    );
    if (isAutomaticMergeRequestReviewTask(task) && !reportableHeadSha) {
      return "report eligibility token is missing";
    }
    if (lifecycle.generation !== task.reportableGeneration) {
      return "lifecycle generation changed";
    }
    if (reportableHeadSha && task.headSha && task.headSha !== reportableHeadSha) {
      return "task head changed";
    }
    if (reportableHeadSha && lifecycle.headSha && lifecycle.headSha !== reportableHeadSha) {
      return "newer merge request head was observed";
    }
    if (reportableHeadSha && lifecycle.pendingHeadSha && lifecycle.pendingHeadSha !== reportableHeadSha) {
      return "newer pending merge request head was observed";
    }
    if (
      !isPublicMergeRequestAsk(task) && !readDockerLiveQuestionPin(task) &&
      reportableHeadSha &&
      lifecycle.activeHeadSha &&
      lifecycle.activeTaskId !== task.id &&
      lifecycle.activeHeadSha !== reportableHeadSha
    ) {
      return "newer active merge request head was observed";
    }
    return undefined;
  }
}


/**
 * The model/effort line of a task's system log. Reads the values back off the
 * injection so the log cannot claim a pin the CLI did not receive.
 *
 * The layer suffix is gated on `preferenceEffective`: when the launch fell
 * back to `models.json` the resolution's per-field sources point at layers that
 * did not actually win, and naming them would be a lie in the operator's face.
 * The agent's own source is never named — this wiring still takes it from the
 * task, not from any preference layer.
 */
function formatModelInjectionLog(
  agent: AgentName,
  launch: {
    injection: ProviderInjection;
    preference?: ResolvedRunPreference;
    preferenceEffective: boolean;
  },
): string {
  const injected = (key: "model" | "effort"): string | undefined => {
    if (agent === "codex") {
      const prefix = key === "model" ? "model=" : "model_reasoning_effort=";
      return launch.injection.codexConfigOverrides.find((pair) => pair.startsWith(prefix))?.slice(prefix.length);
    }
    const flag = key === "model" ? "--model" : agent === "opencode" ? "--variant" : "--effort";
    const at = launch.injection.extraArgs.indexOf(flag);
    return at >= 0 ? launch.injection.extraArgs[at + 1] : undefined;
  };
  const origin = (key: "model" | "effort"): string => {
    if (!launch.preferenceEffective) return "";
    const source = key === "model" ? launch.preference?.modelSource : launch.preference?.effortSource;
    if (!source || source.source === "explicit") return "";
    // Same table as the task detail page: an operator who compares this line
    // with the console must not see one hit named two different ways.
    return `（${key} 来自 ${preferenceSourceLabel(source.source)}${source.ref ? ` ${source.ref}` : ""}）`;
  };
  const field = (key: "model" | "effort"): string => `${key}=${injected(key) ?? "default"}${origin(key)}`;
  return `agent=${agent} ${field("model")} ${field("effort")}`;
}

/**
 * retained 容器标签用的 credentialId。盖印值是「这个容器这次实际用的凭证」，
 * 必须优先于创建时的预解析快照——RUNNING 恢复路径上两者可能不同，写旧值会让
 * P2-7 按标签停容器时漏掉被解绑的那条凭证。两者皆无就不写标签。
 */
function retainedCredentialIdForTask(task: Task): string | undefined {
  return providerResolvedFromTask(task)?.credentialId
    ?? providerPreResolvedFromTask(task)?.credentialId;
}

/**
 * 代理令牌相关判定专用：**copilot** 凭证的 id，而不是「任意凭证」。
 *
 * 与 `retainedCredentialIdForTask` 的差别是判据里多了 method：原生凭证
 * （apikey / oauth）的任务不经代理，把它当成「本次签得出代理令牌」会同时造成两
 * 件坏事——native 热路径白白多探测一次镜像并写下一条与代理无关的回退日志，以及
 * 在没有静态令牌时跳过 `proxy_token_unavailable` 兜底降级、把任务路由到一条注定
 * 401 的代理链路上。
 *
 * 盖印记录优先（它是本次运行的事实），其 `actual === "copilot"` 即代表走代理；
 * 盖印前只能读预解析快照，那里带 `method`。
 */
function copilotCredentialIdForTask(task: Task): string | undefined {
  const resolved = providerResolvedFromTask(task);
  if (resolved?.credentialId) {
    return resolved.actual === "copilot" ? resolved.credentialId : undefined;
  }
  const preResolved = providerPreResolvedFromTask(task);
  return preResolved?.credentialId && preResolved.method === "copilot" ? preResolved.credentialId : undefined;
}

/**
 * 凭证行的 method 到任务记录里那个 nativeMethod 取值域的映射。
 * copilot 不是原生来源，走到这里说明路由已判为原生，只能记 unknown。
 */
function nativeMethodOf(method: CredentialMethod): "apiKey" | "oauth" | "unknown" {
  return method === "apikey" ? "apiKey" : method === "oauth" ? "oauth" : "unknown";
}

function isOrdinaryCodexGatewayTask(task: Task): boolean {
  if (task.agent !== "codex" ||
      (task.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend !== undefined) return false;
  if (task.trigger === "PROFILE_HARVEST" || task.trigger === "PROFILE_CHANGE_NOTICE") return true;
  return task.mergeRequest
    ? task.trigger === "SLASH_REVIEW" || task.trigger === "SESSION_ASK" || isAutomaticMergeRequestReviewTask(task) || isStandaloneMergeRequestFixTask(task)
    : Boolean(task.issue && isIssueContextTask(task));
}

/** The old review's view link must not ride along into the review of a new head. */
function withoutReviewViewLink(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) || !(REVIEW_TASK_VIEW_ID_KEY in payload)) {
    return payload;
  }
  const { [REVIEW_TASK_VIEW_ID_KEY]: _dropped, ...rest } = payload as Record<string, unknown>;
  return rest;
}
