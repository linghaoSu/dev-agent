import { credentialServerDir } from "./credential-dirs.ts";
import { agyPlanFailureMessages, isAgyPlanFailure, isCodingAgentAddon } from "@ci-agent/shared";
import { groupPathsOf } from "./credential-resolver.ts";
import { addonCredentialIssue, addonOperationRefusal, agyIssueLoginRequired, agyPatchRole, codingAgentAddon, isAgyIssuePlan, substrateAddonGateway, usesDockerGeminiReview } from "./coding-agent-addons.ts";
import { agyPatchInstructions, isAgyPatchTask, parseAgyPatch, renderAgyPatchPlan, requireAgyPatchTask, withAgyPatchTree } from "./agy-mr-patch.ts";
import { readAddonApiKey, readAddonAuth } from "./credential-storage.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ProfileInjectionRecord } from "@ci-agent/shared";
import path from "node:path";
import { hostAgentInputWriter } from "./agent-input-writer.ts";
import { GitLabClient, GitLabRequestError, type CreateDraftMergeRequestRequest, type GitLabCreatedMergeRequest } from "@ci-agent/gitlab";
import type { AgentRunner, BatchExecutionOptions, ExecutePromptOptions } from "@ci-agent/runner";
import { TaskExecutionUnconfirmedError } from "@ci-agent/runner/src/agent-runner.ts";
import { codexForkFrameForOutput, composeRedactors, finalAssistantMessage, tokenUsagePhaseLog, createPatternRedactor, createSecretRedactor, createTaskRedactor, GITLAB_REVIEW_NOTE_RERUN_REASON, parseAgentTranscript, preferenceSourceLabel, redactDeep, type AgentLog, type AgentName, type GitLabContextSnapshot, type IssueContextSnapshot, type MergeRequestContextSnapshot, type SecretRedactor, type Task } from "@ci-agent/shared";
import { canRunDockerPlaywrightReview, isDockerVisualTask, usesDockerPlaywright } from "./docker-playwright-preview.ts";
import { ISSUE_PLANNED_IMPLEMENTATION_LABELS, gitlabUserAuthConfigured, reviewIncrementalConfig, workspaceBusyConfig, type AppConfig } from "./config.ts";
import type { PromptContribution, ReviewContextPort } from "./ports/review-context.ts";
import type { ModulePorts } from "./ports/capability-module.ts";
import { createDockerTaskRuntime, dockerApprovedIssuePlanPath, isolatedCodexResponsesBinding, isolatedCodexOAuthIssue } from "./runtime/docker/task-runtime.ts";
import type { RetainedReviewExecutionRecovery } from "./ports/task-execution-recovery.ts";
import type { DispatchPrivateQuestion } from "./ports/review-view-question.ts";
import type { ReviewLifecycleHooks } from "./ports/review-lifecycle.ts";
import {
  reviewHooksAfterWriteback as dispatchAfterWriteback,
  reviewHooksBeforeWriteback as dispatchBeforeWriteback,
  startReviewHooks,
  type ReviewHooksBeforeWriteback,
} from "./review-lifecycle-dispatch.ts";
import { MODULE_TRIGGERS, type TaskHandlerRegistry } from "./task-handlers.ts";
import { applyTaskPrecheck, runLaneTask, type LaneTaskRunnerDeps } from "./lane-task-runner.ts";
import type { AgentInputWriter, AgentMainRoundInput, AgentRoundOutcome, AgentRoundRunner, AgentTaskContext, AgentTaskHandler } from "./ports/task-handler.ts";
import type { PreparedProjectPlatformInputs, ProjectReferenceInput } from "./ports/project-platform-input.ts";
import { type AgentTokenUsageTotals, CODEX_USAGE_V2_LOG, codexUsageBaselineLog, isCodexUsageLog } from "@ci-agent/shared";
import { codexRolloutModel, findCodexExecSession, promoteLatestCodexExecSession, updateCodexExecSessionBinding } from "./agents/codex/session-history.ts";
import { assertReviewBrowserAllowed, resolveVisualReview, reviewBrowserOffAtClaim, visualReviewNote } from "./review-visual-verification.ts";
import { pinVisualReview } from "./runtime/substrate/visual-review.ts";
import { isPublicMergeRequestAsk, isPinnedSubstratePrivateQuestion, isPinnedSubstrateReview, isWaitingForSubstrateWorker, projectCapacityWaitAttempts, savedRunnerRoute, SUBSTRATE_WORKER_WAIT_KEY } from "./runner-route.ts";
import { enqueueProjectSlot, LIMITED_RUN_PREFIX, PROCESS_TASK_CLAIM_TIMEOUT_MS } from "./project-capacity.ts";
import type { SubstrateReviewDispatcher } from "./runtime/substrate/review-dispatch.ts";
import type { SubstrateReviewGateway } from "./runtime/substrate/review-receipt.ts";
import { nativeViewInputFiles, nativeViewInputsPath, nativeViewRoundRunner } from "./runtime/substrate/view-round-runner.ts";
import { reviewViewTaskPayloadOf } from "./ports/review-view-payload.ts";
import { captureNativeViewExplanation } from "./runtime/substrate/view-explanation-input.ts";
import { mergeRunnerContextReusePayload, NATIVE_RESUME_FALLBACK_PREFIX, runnerContextReuseFromPayload, type NativeResumeStatus, type PlanRevisionContext, type ResolvedPlanRevisionContext, type ResolvedRunnerContextReuse, type RunnerContextReuse } from "./context-reuse.ts";
import type { GitLabContextProviderLike } from "./gitlab-context.ts";
import { buildLocalPlannotatorProxyUrl, type LocalPlannotatorProxy } from "./local-plannotator.ts";
import { buildPublicPlanSourceUrl, generateArtifactAccessToken, getPlanArtifactPublishDecision, hashArtifactAccessToken, planHash, planReviewUrl, runPlannotatorAnnotate, validatePublicPlanUrl, writePlanArtifactSource } from "./plan-artifacts.ts";
import { buildPromptWithComposition, promptOptionsFromResolved, type PromptBlockText, type PromptOptions } from "./prompts.ts";
import { classifyGitLabReportError, nextReportDelayMs, taskConsoleUrl, type GitLabReporter, type ReviewReportOutcome } from "./reporter.ts";
import { reviewResultOfLogs } from "./review-result.ts";
import { resolvePromptLanguage, taskPromptLanguage } from "./prompt-language.ts";
import { addonVersionForClaim } from "./addon-pilot.ts";
import { buildReviewQuestionPrompt } from "./review-question-prompt.ts";
import { decideIncrementalReview, incrementalReviewStatement, previousCompletedReview, REVIEW_INCREMENTAL_PAYLOAD_KEY } from "./review-incremental.ts";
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
import { REVIEW_TASK_VIEW_ID_KEY, REVIEW_TRIGGERS, triggerTraits } from "./trigger-traits.ts";
import { buildRetainedContainerLabels } from "./retained-container.ts";
import {
  credentialMounts,
  EMPTY_GITLAB_TOKEN_ENV,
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
import { deriveGlabProxyKey, GLAB_TOKEN_ENV, taskGlabProxyEnv } from "./glab-proxy-grant.ts";
import {
  PROXY_TOKEN_ENV_NAME_ENV,
  PROXY_TOKEN_FILE_ENV,
} from "./proxy-token-file.ts";
import type { ResolvedRunPreference } from "./preference-resolver.ts";
import { type CopilotBearerCheck, CopilotRouteUnavailableError, launchPreferenceFromTask, legacyCopilotProxyToken, mergeProviderResolvedPayload, preferenceRecordFromLaunch, providerCommandConfig, providerConfigInput, providerLaunchForAgent, providerLaunchForResolved, providerRequestFromTask, providerResolvedFromTask, runnerCallbackBaseUrl, UnroutableCredentialError, type ProviderInjection, type ProviderLaunchResult, withClaudeApiKeyGateway, withCodexApiKeyGateway, withCodexOAuthGateway, withDockerGeminiReview } from "./provider-config.ts";
import { CopilotAuthManager, CopilotUnreachableError, ProviderAuthError } from "./provider-auth.ts";
import { extractRunnerFailureHint, reviewViewRunnerEvents } from "./runner-failure-hint.ts";
import { mkdir, readFile, rm } from "node:fs/promises";
import { claimQueuedStatusNoteCreation, drainStatusNoteWork, ensurePublicQuestionStatusNote, ensureSingleStatusNote, isTerminalStatusNoteRetry, resetQueuedStatusNoteClaim, scheduleClaimedQueuedStatusNote, scheduleRunningStatusNoteUpdate as scheduleRunningStatusNoteUpdateWork, scheduleTerminalStatusNoteUpdate as scheduleTerminalStatusNoteUpdateWork, terminalStatusNoteFallbackReason, terminalStatusNotePendingMessage, terminalStatusNoteStatus, type TerminalStatusNoteStatus, updateTerminalStatusNote, updateWaitingStatusNote, waitForRunningStatusNote } from "./status-note.ts";
import type { AgentCredentialRecord, ClaimProcessTaskInput, CredentialMethod, TaskStore, UpdateTaskPatch } from "./store.ts";
import { isMergeRequestWritingTask, isNoPlanTask, PREEMPTED_BY_NEWER_HEAD_MESSAGE, type MergeRequestLifecycle } from "./store.ts";
import { headMovedDispatcher } from "./module-request-hooks.ts";
import type { ModuleLifecycleHooks } from "./ports/module-hooks.ts";
import { headChangeCategory, interruptOldHeadTasks, revokeSupersededTaskProxyTokens } from "./head-change.ts";
import { loadCustomProvider } from "./custom-provider.ts";
import { parseEncryptionKey } from "./token-cipher.ts";
import type { TaskQueueAdapter } from "./task-queue.ts";
import { formatIssuePlanWorkspaceChangesLog, hasWorkspaceChanges } from "./workspace-changes.ts";
import { workspaceContainerPathForTask } from "./workspace-container-path.ts";
import { mrWorkspacePresent, type WorkspaceProvider } from "./workspace.ts";
import { withWorkspaceGitLog } from "./workspace-git-retry.ts";
import { hasCommitsPublication, publishVerifiedRebaseCandidate, readCommitsPublication, readPublishedRebase } from "./runtime/substrate/rebase-publication.ts";
import { commitsWithRebase, frozenRebaseRefs, type FrozenRebaseRefs } from "./rebase-task-payload.ts";
import { actorIdentityFromTaskPayload, resolveActorWriteAuth, resolveTaskGitIdentity, type ActorWriteAuth, type ActorWriteAuthResolver, type ActorWriteAuthUser } from "./actor-identity.ts";
import { autoFixFromTaskPayload } from "./auto-fix-payload.ts";
import { canReadFixPreview, fixPreviewCheck, previewFailureMessage, previewSummary, readFixPreviewMr, verifyFixPreview, type FixPreviewAttempt, type FixPreviewClient } from "./worker-support/fix-preview.ts";
import { workspaceAcquiredLog, workspaceBusyRetryDelayMs, WorkspaceWaits, type WorkspaceWaitStage } from "./workspace-busy.ts";
import { leaseHolder, mergeRequestLeaseKey, tryAcquireMergeRequestLease, tryAcquireWorkspaceLease, type LeaseHolder } from "./workspace-lease.ts";
import { dockerArchiveApproval, loadSubstrateApprovedImplementation, readApprovedSubstrateIssueTarget } from "./runtime/substrate/approved-implementation.ts";
import { publishIssueDraft, publishSubstrateApprovedIssueDraft } from "./runtime/substrate/approved-issue-publication.ts";
import { publishDockerIssueBranch } from "./runtime/docker/approved-issue.ts";
import { directWriteBinding, isNativeDirectMr } from "./runtime/substrate/direct-implementation.ts";
import { recordTaskBranch } from "./worker-support/branch-readback.ts";
import { beforeDockerMrDispatch, dockerApprovedMr, hasDockerMrPublication, implementationAttempt, publishDockerMr, readDockerMrPublication, recoveryFor, verifyMrAttempt, type MrRecovery } from "./runtime/docker/approved-mr.ts";
import { publishSubstrateApprovedMrCandidate, readPublishedSubstrateApprovedMr, type MrCandidate } from "./runtime/substrate/approved-mr-publication.ts";
import { SubstratePublicationPending } from "./runtime/substrate/publication-pending.ts";
import { readPinnedIssuePlanMarkdown, requireApprovedIssuePlanArtifact, resolveAxIssuePlanText } from "./worker-support/issue-plan-text-source.ts";
import { IssuePolicyError, STALE_ISSUE_CONTEXT_MESSAGE, UNKNOWN_ISSUE_CONTEXT_FRESHNESS_MESSAGE, approvedIssueBranchName, approvedIssueCommitSubject, approvedPlanPayload, formatPlanArtifactSubagentDetails, hasIssueContextFreshnessWarning, hasIssuePublication, hasStaleIssueContextWarning, isApprovedIssueImplementationTask, isApprovedMergeRequestPlanImplementationTask, isIssueContextTask, isIssueImplementationTask, isIssuePlanTask, isMergeRequestPlanTask, issueImplementationCommitBody, issueImplementationDraftDescription, taskWritesToRepo } from "./worker-support/issue-plan.ts";
import { ReportWritebackTimeoutError, StatusNoteCreationInProgressError, allowsReviewedHeadRerun, buildPlanArchiveUrl, codexSessionBindingForCurrentTask, generationForLegacyMergeRequestTask, invalidReportRetryPatch, isAutomaticMergeRequestReviewTask, isRecoverableReportStatus, isRunnerInfrastructureExitCode, isStandaloneMergeRequestFixTask, mergeRequestContainerName, mergeRequestContextPriorityNoteIds, mergeRequestContextSelector, messageFromError, nativeResumeBindingForTask, nativeResumeBindingInvalidReason, processDelayMs, processTaskRunOwner, redactPlanArtifactSecret, releaseProcessClaimPatch, runnerContextTargetForTask, summarizePlanAnnotationError, summarizeWorkerTask } from "./worker-support/misc.ts";
import { createTaskRunState, type TaskRunState } from "./worker-support/task-run-state.ts";
import { dockerExitFailure, executionFailure, ExecutionPreparationError, observedRun } from "./task-execution-evidence.ts";
import type { ResolvedTaskSkills, SkillResolver } from "./skills/resolver.ts";
import { secretIntegrationValues } from "./integration-params.ts";
import { isDueReportSend, isReportFailureStatus, isReportSuccessStatus, isReportableStatus } from "./worker-support/report-status.ts";
import { actorOAuthExpiredComment, actorOAuthPromptComment, actorOAuthTimeoutComment, actorOAuthUnavailableComment } from "./worker-support/actor-oauth.ts";
import { GitLabUserAuthUnavailableError, hasReadScope } from "./http/gitlab-user-auth.ts";
import { REPORTER_ACCESS } from "./http/route-access.ts";
import { retireTerminalTurnQuestion } from "./review-question/retired-terminal-turn.ts";
import { isRetiredTerminalTurnQuestion, PUBLIC_MR_QUESTION_EVIDENCE_KEY, publicMrQuestionEvidenceHash, publicMrQuestionFromTask, matchesPublicMrQuestionCommand } from "./review-question/public-task.ts";
import type { PublishedReviewEvidence } from "./review-question/published-evidence.ts";

function publishedMr(task: Task) {
  if (!dockerApprovedMr(task)) return readPublishedSubstrateApprovedMr(task);
  const saved = readDockerMrPublication(task);
  return saved?.published ? saved : undefined;
}

type WorkerWorkspaceProvider =
  Pick<WorkspaceProvider, "prepareMergeRequest" | "prepareIssue" | "isWorkspaceDirty" | "discardIssueWorkspace"> &
  Partial<Pick<
    WorkspaceProvider,
    "commitAndPushIssueBranch" | "configureLocalGitIdentity" | "getWorkspaceChanges" | "fetchMergeRequestCommits"
    | "prepareVerifiedRebaseReferences" | "publishVerifiedRebase" | "exportDockerCommitsCandidate"
    | "readDockerHead" | "restoreMrChanges"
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
} & Partial<FixPreviewClient & Pick<GitLabClient, "getCommit" | "getIssue" | "findIssueImplementationMergeRequest" | "listMergeRequestClosesIssuesPage" | "getMergeRequestDiscussion" | "getMergeRequestNote" | "listMergeRequestDiffs" | "listMergeRequestDiffVersions" | "getMergeRequestDiffVersion">>;


/** A custom gateway task's per-task token could not be issued (phase2 2.8 N7b); the cause is in the task log. */
const CUSTOM_GATEWAY_TOKEN_FAILED = "自定义网关的代理令牌签发失败，本次任务未启动，请稍后重试";
const CODEX_OAUTH_BINDING_CHANGED = "这次任务原先选定的 Codex OAuth 绑定不可用，请恢复原凭证关联后再发起任务。";
const REPORT_RETRY_CLAIM_TIMEOUT_MS = 60_000;

export const REPORT_WRITEBACK_TIMEOUT_MS = 45_000;
export const FUNNEL_PERSIST_TIMEOUT_MS = 5_000;
const SUBSTRATE_DETACHED_RETRY_MS = 1_000;
const SUBSTRATE_RECOVERY_RETRY_MS = 30_000;
// Leave time to persist the next retry or the completed write after a slow GitLab call.
export const WORKER_DRAIN_TIMEOUT_MS = REPORT_WRITEBACK_TIMEOUT_MS + 5_000;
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
  resumeUsage?: AgentTokenUsageTotals;
  gatewayHistory?: GatewayHistoryUse;
}

interface NativeResumePreparation {
  status: NativeResumeStatus;
  sessionId?: string;
  sessionFilePath?: string;
  resumeUsage?: AgentTokenUsageTotals;
  gatewayHistory?: GatewayHistoryUse;
}

export interface WorkerActorWriteAuth extends ActorWriteAuthResolver {
  hasWriteScope(user: Pick<ActorWriteAuthUser, "scopes">): boolean;
  developerOAuthExpiry?(userId: number, projectId: number): Promise<string | undefined>;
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


type PrivateQuestionRuntime = {
  dispatchDocker?: DispatchPrivateQuestion;
  dispatchSubstrate?: DispatchPrivateQuestion;
};

export interface WorkerPreparationDependencies {
  projectToolRuntime?: import("./runtime/project-tool-runtime.ts").ProjectToolRuntime;
  ownDockerMrWorkspace?: ReturnType<typeof import("./runtime/docker/mr-workspace-fence.ts").createDockerMrWorkspaceFence>;
  ownDockerDisposableCredential?: ReturnType<typeof import("./runtime/docker/credential-reservation.ts").createDockerDisposableCredentialOwner>;
  privateQuestions?: PrivateQuestionRuntime;
  retainedDockerReceipts?: RetainedReviewExecutionRecovery;
  /** Explicit deployment or fixture admission for the disposable Docker Issue pilot. */
  dockerPlaywrightBrowser?: (task: Task) => BatchExecutionOptions["playwrightBrowser"];
  workspaceProvider?: WorkerWorkspaceProvider;
  substrateReview?: Pick<SubstrateReviewDispatcher, "supports" | "dispatch"> & Partial<Pick<SubstrateReviewDispatcher,
    "forTask" | "supportsViewGeneration" | "dispatchViewRound" | "skillStore" | "usesPlaywright" | "previewOriginFor" | "modelProvider" | "modelProviderFor" | "resolveIssueHead" | "buildCodeIndexes" | "fullUpdateOnly"
    | "requiresInitialReview" | "requiresAddonRoute" | "requiresViewTask" | "requiresRebase" | "requiresUpdatedReview" | "requiresProjectChangeNotice" | "requiresPlan"
    | "requiresApprovedMrImplementation" | "requiresApprovedIssueImplementation" | "assertPlanPrerequisites">>;
  /** Resolves bound skill packages; absent means the deployment has no skill registry. */
  skillResolver?: Pick<SkillResolver, "resolve">;
  enqueueTask?: (taskId: string, options?: { delayMs?: number; projectSlotHandoff?: true }) => Promise<void>;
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
   * built over the process's token service (also given to the sessions and the app). Absent means no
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
  refreshCredentialQuota?: (credentialId: string, runStartedAt?: number) => Promise<void>;
}

export interface CreateWorkerForQueueInput {
  projectToolRuntime?: WorkerPreparationDependencies["projectToolRuntime"];
  substrateReview?: WorkerPreparationDependencies["substrateReview"];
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
  refreshCredentialQuota?: WorkerPreparationDependencies["refreshCredentialQuota"];
}

export function createWorkerPreparationDependencies({
  privateQuestions,
  workspaceProvider,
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
  refreshCredentialQuota,
}: {
  privateQuestions?: PrivateQuestionRuntime;
  workspaceProvider?: WorkerWorkspaceProvider;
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
  refreshCredentialQuota?: WorkerPreparationDependencies["refreshCredentialQuota"];
}): WorkerPreparationDependencies {
  return {
    workspaceProvider,
    ...(privateQuestions ? { privateQuestions } : {}),
    skillResolver,
    enqueueTask: (taskId, options) => queue.enqueue(taskId, options),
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
    ...(refreshCredentialQuota ? { refreshCredentialQuota } : {}),
  };
}

export function createWorkerForQueue({
  projectToolRuntime,
  substrateReview,
  ownDockerMrWorkspace,
  ownDockerDisposableCredential,
  privateQuestions,
  retainedDockerReceipts,
  store,
  config,
  runner,
  reporter,
  workspaceProvider,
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
  refreshCredentialQuota,
}: CreateWorkerForQueueInput): Worker {
  const receipts = config.runnerBackend === "docker" && reporter ? retainedDockerReceipts : undefined;
  const preparation = createWorkerPreparationDependencies({
    privateQuestions,
    workspaceProvider,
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
    refreshCredentialQuota,
  });
  if (substrateReview) preparation.substrateReview = substrateReview;
  if (projectToolRuntime) preparation.projectToolRuntime = projectToolRuntime;
  preparation.ownDockerMrWorkspace = ownDockerMrWorkspace;
  if (receipts) preparation.retainedDockerReceipts = receipts;
  preparation.ownDockerDisposableCredential = ownDockerDisposableCredential;
  return new Worker(store, config, receipts?.runner ?? runner, reporter, preparation);
}

function isNativeIssuePlanText(task: Pick<Task, "trigger" | "issue" | "mergeRequest">, reuse: RunnerContextReuse): boolean {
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
  mrHandoff?: MrRecovery;
  retireMrContainer?: boolean;
  /** consolidation-plan-2026-11「1.3 的 MR 拆分」H4: the module's agent task handler for this trigger, if one is registered. */
  agentHandler?: AgentTaskHandler;
  substrateReview?: NonNullable<WorkerPreparationDependencies["substrateReview"]>;
}

/** consolidation-plan-2026-11「1.3 的 MR 拆分」H3b1: what the preparation hands to the execution and completion (Worker.prepareRun). */
interface PreparedRun {
  agyProposal?: ReturnType<typeof parseAgyPatch>;
  /** The prepared, runnable task (after an agent task handler's prepare, the task it handed back). */
  runnableTask: Task;
  startReviewAfterLifecycle?: { prior?: MergeRequestLifecycle };
  gitLabContextSnapshot: GitLabContextSnapshot | undefined;
  runnerContextPreparation: RunnerContextPreparation;
  /** The task the runner starts with; the execution reassigns its own copy and writes it back here (Worker.executeRun). */
  executionTask: Task;
  /** Local HEAD observed on CLI exit. Re-read it after executor cleanup before exporting any candidate. */
  dockerCommitsHead?: string;
  /** In-memory observations for ordinary MR pushes without a preview. */
  dockerWrite?: { checkout?: string; before?: string; actor?: { id?: number; email: string } };
  /** H4: what the agent task handler's `prepare` returned (M8d-3: replaced by what its `runAgent` returned), handed to its `complete`. */
  moduleState?: unknown;
  projectInputPath?: string;
  projectReferenceInput?: ProjectReferenceInput;
  viewExplanation?: ReturnType<ReturnType<typeof captureNativeViewExplanation>["read"]>;
  nativeViewInputs?: ReturnType<typeof nativeViewInputFiles>;
}

/** A read-only authorization check may be retried without launching or writing anything. */
class PublicationRefusedError extends Error {}
class PublicQuestionAuthorizationUnavailable extends GitLabUserAuthUnavailableError {}

export class Worker {
  // Task admission and in-flight work tracking on both backends.
  private shuttingDown = false;
  private readonly activeWork = new Set<Promise<void>>();
  private readonly nativeObservers = new Set<AbortController>();

  constructor(
    private readonly store: TaskStore,
    private readonly config: AppConfig,
    runner: AgentRunner,
    private readonly reporter?: GitLabReporter,
    private readonly preparation: WorkerPreparationDependencies = {},
  ) {
    this.workspaceWaits = new WorkspaceWaits(workspaceBusyConfig(config));
    this.dockerTaskRuntime = createDockerTaskRuntime(runner, config, store, preparation.retainedDockerReceipts,
      () => preparation.workspaceProvider, preparation.projectToolRuntime);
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
   * Detach Substrate observers and let Docker jobs and GitLab writes settle.
   * Docker runner abort means cancellation, which can stop a live write.
   * Remote executions keep their saved routes for the next boot.
   */
  async shutdown(timeoutMs = WORKER_DRAIN_TIMEOUT_MS): Promise<void> {
    this.shuttingDown = true;
    for (const controller of this.nativeObservers) controller.abort(new Error("Worker shutdown"));
    const deadline = Date.now() + timeoutMs;
    let failed = false;
    while (this.activeWork.size) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Worker drain did not finish within ${timeoutMs}ms; unfinished claims retained`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const results = await Promise.race([
        Promise.allSettled([...this.activeWork]),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), remaining); timer.unref?.(); }),
      ]).finally(() => clearTimeout(timer));
      if (results === "timeout") throw new Error(`Worker drain did not finish within ${timeoutMs}ms; unfinished claims retained`);
      failed ||= results.some((result) => result.status === "rejected");
    }
    if (failed) throw new Error("Worker drain failed; unfinished claims retained");
  }

  processTask(taskId: string): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    // Register before the first store read: a claim RPC may return after shutdown.
    const controller = new AbortController();
    const work = this.processTaskOwned(taskId, controller);
    this.activeWork.add(work);
    const finished = () => { this.activeWork.delete(work); this.nativeObservers.delete(controller); };
    void work.then(finished, finished);
    return work;
  }

  private projectCapacity(task: Task, now: Date): ClaimProcessTaskInput["projectCapacity"] {
    const limit = this.config.taskQueueProjectConcurrency;
    if (!limit) return undefined;
    const attempts = projectCapacityWaitAttempts(task) + 1;
    const delayMs = workspaceBusyRetryDelayMs(attempts, workspaceBusyConfig(this.config));
    return {
      limit, attempts, retryAt: new Date(now.getTime() + delayMs).toISOString(),
      excludedTriggers: ["SESSION_OPEN", "SESSION_CLOSE",
        ...MODULE_TRIGGERS.filter(trigger => this.preparation.taskHandlers?.registry.forTrigger(trigger)?.kind === "lane")],
    };
  }

  private async handoffProjectSlot(taskId: string, runOwner: string): Promise<void> {
    try {
      const next = await this.store.releaseProjectSlot(taskId, runOwner, new Date());
      await enqueueProjectSlot(next, this.preparation.enqueueTask);
    } catch {
      // The saved expiry and the original retry timer survive lost notifications.
      await this.store.addLog(taskId, "system", "Project capacity handoff deferred to reconciliation").catch(() => undefined);
    }
  }

  private async queueCapacityRetry(task: Task): Promise<void> {
    if (this.shuttingDown) return;
    const delayMs = Math.max(1, processDelayMs(task.processAfter, new Date()));
    try {
      await this.preparation.enqueueTask?.(task.id, { delayMs });
    } catch {
      // Complete this delivery so BullMQ's stable job ID cannot prevent
      // the periodic database sweep from restoring the persisted delay.
      await this.store.addLog(task.id, "system", "Project capacity retry remains pending for reconciliation").catch(() => undefined);
    }
  }

  /**
   * consolidation-plan-2026-11「1.3 的 MR 拆分」H3a: processTaskOwned 的准入段，原样搬来。
   * 读任务、终态早退、车道处理器分派、AX 路由早退、PENDING 门禁、认领与恢复分类；
   * 原来的每一处 `return` 改为返回 undefined，processTaskOwned 收到 undefined 即直接返回。
   */
  private async admitTask(taskId: string, runnerAbortController: AbortController): Promise<AdmittedTask | undefined> {
    const task = await this.store.getTask(taskId);
    if (this.shuttingDown) return undefined;
    if (!task) {
      this.workspaceWaits.forget(taskId);
      return undefined;
    }
    if (task.status !== "PENDING" && task.status !== "RUNNING") {
      this.workspaceWaits.forget(taskId);
      return undefined;
    }
    if (isRetiredTerminalTurnQuestion(task)) {
      await retireTerminalTurnQuestion(task, this.store);
      return undefined;
    }
    if (task.privateReviewQuestion) {
      // A private question must never fall through to public execution or reporting.
      const native = isPinnedSubstratePrivateQuestion(task);
      if (native) this.nativeObservers.add(runnerAbortController);
      const route = savedRunnerRoute(task);
      if (isPinnedSubstrateReview(task) || (native ? route !== undefined : route !== "docker")) return undefined;
      const dispatch = native ? this.preparation.privateQuestions?.dispatchSubstrate : this.preparation.privateQuestions?.dispatchDocker;
      if (task.trigger === "SESSION_ASK" && task.agent === "codex" && !task.command &&
          (task.status === "PENDING" || task.runOwner)) {
        const now = new Date();
        if (projectCapacityWaitAttempts(task) && processDelayMs(task.processAfter, now) > 0) {
          await this.queueCapacityRetry(task);
          return undefined;
        }
        // Expired executions must settle or clean up even at the project limit.
        const projectCapacity = task.status === "PENDING" && this.projectCapacity(task, now);
        const runOwner = processTaskRunOwner();
        const expiredRunOwner = task.status === "RUNNING" ? task.runOwner : undefined;
        const result = await dispatch?.({
          ...(projectCapacity && { projectCapacity: { ...projectCapacity, transactionRetry: this.config.transactionRetry } }),
          ...(native && task.headSha ? { targetSha: task.headSha } : {}),
          taskId, runOwner, signal: runnerAbortController.signal,
          expiredRunOwner,
          claimUntil: new Date(Date.now() + PROCESS_TASK_CLAIM_TIMEOUT_MS),
          watchClaim: () => this.startRunnerCancellationWatcher(taskId, runOwner, runnerAbortController, () => undefined, true),
        }).catch(async () => {
          // The database owns retries. A failed BullMQ job retains this task's stable job ID.
          if (!native) await this.store.addLog(taskId, "system", "Private Docker question delivery interrupted; waiting for recovery").catch(() => undefined);
        });
        if (result === "deferred" && projectCapacity) {
          await this.queueCapacityRetry({ ...task, processAfter: projectCapacity.retryAt });
        } else if (this.config.taskQueueProjectConcurrency && (result === "completed" || result === "failed")) {
          await this.handoffProjectSlot(taskId, expiredRunOwner ?? runOwner);
        }
      }
      return undefined;
    }
    const laneHandler = this.preparation.taskHandlers?.registry.forTrigger(task.trigger);
    const agentHandler = laneHandler?.kind === "agent" ? laneHandler : undefined;
    if (laneHandler?.kind === "lane") {
      // consolidation-plan-2026-11「1.3 的 MR 拆分」H1: a module's lane task (no agent, no credentials, no leases).
      await runLaneTask(laneHandler, task, this.laneTaskRunnerDeps(this.preparation.taskHandlers!.ports));
      return undefined;
    }
    if (savedRunnerRoute(task) === "ax") {
      await this.store.addLog(task.id, "system", "AX execution has been retired; refusing Docker fallback");
      return undefined;
    }
    const pinnedSubstrate = isPinnedSubstrateReview(task);
    const nativeReview = this.preparation.substrateReview?.forTask?.(task) ?? this.preparation.substrateReview;
    // Ordinary Docker tasks have no route marker. A returned claim keeps its original startedAt.
    const selectRoute = task.status === "PENDING" && !task.startedAt && !savedRunnerRoute(task);
    const nativeAddon = selectRoute && this.preparation.substrateReview?.requiresAddonRoute?.(task);
    const substrateReview = pinnedSubstrate || nativeAddon || (selectRoute
      && (agentHandler ? (nativeReview?.requiresProjectChangeNotice?.(task) || nativeReview?.requiresViewTask?.(task) || (agentHandler.runAgent && nativeReview?.supportsViewGeneration?.(task)) || (task.trigger === "MR_REVIEW_VIEW_COMPARE" && nativeReview?.supports(task))) : (nativeReview?.requiresInitialReview?.(task) || nativeReview?.requiresRebase?.(task) || nativeReview?.requiresUpdatedReview?.(task) || nativeReview?.requiresPlan?.(task) || nativeReview?.requiresApprovedMrImplementation?.(task) || nativeReview?.requiresApprovedIssueImplementation?.(task)
        || (!Object.keys(this.config.integrationParams ?? {}).length && nativeReview?.supports(task)))))
      ? nativeReview : undefined;
    const reconcileOnly = task.status === "RUNNING" && hasCommitsPublication(task);
    if (pinnedSubstrate && !substrateReview && !reconcileOnly) {
      await this.store.addLog(task.id, "system", "Substrate review requires its configured trial runtime");
      return undefined;
    }
    if (substrateReview) this.nativeObservers.add(runnerAbortController);
    let credentialScopeOutcome: WorkerCredentialGateOutcome | undefined;
    if (task.status === "PENDING") {
      const processDelay = processDelayMs(task.processAfter, new Date());
      if (processDelay > 0) {
        if (projectCapacityWaitAttempts(task)) await this.queueCapacityRetry(task);
        else if (!this.shuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: processDelay });
        return undefined;
      }
    }
    if (task.status === "PENDING") {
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

    const [promptLanguage, reviewBrowserOff] = await Promise.all([
      taskPromptLanguage(task) ?? resolvePromptLanguage(this.store, task.project).then(choice => choice.value),
      reviewBrowserOffAtClaim(this.store, task),
    ]);
    if (this.shuttingDown || runnerAbortController.signal.aborted) return undefined;
    // PostgreSQL preserves the original retained Docker phase inside the claim
    // transaction. A stale pre-claim read must not permit checkout or redispatch.
    const retainedDocker = !pinnedSubstrate && !substrateReview && Boolean(task.mergeRequest) && agentHandler?.workspace !== "snapshot";
    const now = new Date();
    const projectCapacity = this.projectCapacity(task, now);
    const runningTask = await this.store.claimProcessTask({
      taskId: task.id,
      runOwner: (projectCapacity ? LIMITED_RUN_PREFIX : "") + processTaskRunOwner(),
      claimUntil: new Date(now.getTime() + PROCESS_TASK_CLAIM_TIMEOUT_MS).toISOString(),
      workerPhase: "PREPARING",
      preserveDockerRetainedPhase: retainedDocker,
      ...(projectCapacity && { projectCapacity }),
      substrateReview: pinnedSubstrate || Boolean(substrateReview),
      ...(task.status === "PENDING" && isCodingAgentAddon(task.agent) && {
        addonVersion: addonVersionForClaim(codingAgentAddon(this.config, task.agent), task, substrateReview ? "substrate" : "docker"),
      }),
      promptLanguage,
      reviewBrowserOff,
      now: now.toISOString(),
    });
    if (!runningTask) {
      if (projectCapacity) {
        const delayed = await this.store.getTask(task.id);
        if (delayed?.processAfter === projectCapacity.retryAt && projectCapacityWaitAttempts(delayed)) {
          await this.queueCapacityRetry(delayed);
          if (projectCapacity.attempts === 1) {
            await this.store.addLog(task.id, "system", "Project concurrency limit reached. Waiting for capacity.").catch(() => undefined);
          }
        }
      }
      return undefined;
    }
    if (projectCapacityWaitAttempts(task)) {
      await this.store.addLog(task.id, "system", "Project capacity available. Task claimed.").catch(() => undefined);
    }
    const runOwner = runningTask.runOwner;
    if (!runOwner) {
      await this.store.addLog(task.id, "system", "Process claim missing run owner");
      return undefined;
    }
    if (this.shuttingDown && task.status === "PENDING" && runningTask.workerPhase === "PREPARING") {
      // The claim returned after admission closed. No runner started under
      // this owner. Keep the pinned route and never reset a retained Exec.
      await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        status: "PENDING", ...releaseProcessClaimPatch(),
      });
      return undefined;
    }
    const retainedExecutionUnconfirmed = retainedDocker && runningTask.workerPhase === "EXECUTING";
    if (hasDockerMrPublication(runningTask)) return { task, runningTask, runOwner, credentialScopeOutcome };
    if (reconcileOnly || hasCommitsPublication(runningTask)) {
      await this.reconcileCommitsPublication(runningTask, runOwner, runnerAbortController.signal);
      return undefined;
    }
    if (!runnerAbortController.signal.aborted && task.status === "RUNNING" &&
        await this.classifyRecoveredMergeRequestTask(runningTask, retainedExecutionUnconfirmed)) {
      if (retainedExecutionUnconfirmed) {
        // A replacement claim has a different owner from the sealed Exec.
        await this.dockerTaskRuntime.releaseTerminalReviewReceipt(taskId).catch(() => undefined);
      }
      return undefined;
    }
    if (retainedExecutionUnconfirmed && dockerApprovedMr(runningTask) && implementationAttempt(runningTask)?.serverPublishedMr) {
      return { task, runningTask, runOwner, credentialScopeOutcome };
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
    return {
      task, runningTask, runOwner, credentialScopeOutcome,
      ...(agentHandler ? { agentHandler } : {}),
      ...(substrateReview ? { substrateReview } : {}),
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
    // The adapter declaration may have changed while the task was queued.
    const refusal = addonOperationRefusal(this.config, runningTask.agent, runningTask.trigger, admitted.substrateReview ? "substrate" : "docker", runningTask.project, runningTask.command);
    if (refusal) throw new Error(refusal);
    if (isAgyIssuePlan(runningTask)) {
      if (task.status === "RUNNING" && !admitted.substrateReview) {
        // Reclaim resets Docker's phase. Only resume unfinished preparation, before the launch stamp.
        if (task.workerPhase !== "PREPARING" || providerResolvedFromTask(runningTask)) {
          throw new Error("无法确认原 Docker AGY 规划是否已执行，已停止自动重试。");
        }
      } else {
        const interactive = task.status === "RUNNING"
          ? providerResolvedFromTask(runningTask)?.gateway === "agy-native-oauth"
          : credentialScopeOutcome?.kind === "allowed" && credentialScopeOutcome.resolution.method === "oauth";
        if (!interactive) throw new Error(agyIssueLoginRequired);
      }
    }
    if (!admitted.substrateReview && runningTask.agent === "addon-agy" &&
        (runningTask.trigger === "SLASH_REVIEW" || runningTask.trigger === "MR_ASSIGNED_REVIEW")) {
      const agyLogin = credentialScopeOutcome?.kind === "allowed" ? credentialScopeOutcome.resolution.method : undefined;
      if (agyLogin !== "oauth" && usesDockerGeminiReview(this.config, runningTask)) {
        await this.dockerTaskRuntime.requireGeminiReviewImage(runnerImageForAgent(this.config, runningTask.agent, runningTask));
      } else if (providerResolvedFromTask(runningTask)?.gateway === "gemini-apikey") {
        throw new Error("原 Docker AGY 评审网关已停用，请核对扩展配置");
      }
    }
    const agyPatch = agyPatchRole(this.config, runningTask.agent, runningTask.trigger, runningTask.project);
    if (agyPatch || isAgyPatchTask(runningTask, "plan") || isAgyPatchTask(runningTask, "publish")) {
      if (!agyPatch || Object.keys(this.config.integrationParams ?? {}).length || !this.config.plannotatorExecutable
        || (admitted.substrateReview && !admitted.substrateReview.supports(runningTask))) {
        throw new Error("The isolated AGY proposal route or plan archive is unavailable");
      }
      requireAgyPatchTask(this.config, runningTask, agyPatch);
    }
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
    const snapshotRun = (agentHandler?.workspace === "snapshot" || agyPatch === "plan") && Boolean(runningTask.mergeRequest);
    if (!admitted.substrateReview && runningTask.mergeRequest && !snapshotRun && !agyPatch && this.preparation.ownDockerMrWorkspace) {
      state.releaseDockerMrWorkspace = await this.preparation.ownDockerMrWorkspace(runningTask, runOwner, admitted.mrHandoff?.prior);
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
      await agentHandler.beforePrepare(this.agentTaskContext(runningTask, runOwner, runnerAbortController.signal), this.preparation.taskHandlers!.ports);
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
    if (admitted.mrHandoff) {
      const handoff = admitted.mrHandoff;
      const { prior, automatic } = handoff;
      const current = await loadSubstrateApprovedImplementation(this.store, runningTask.id, runOwner);
      const auth = await this.resolveFinalActorWriteAuthForTask(current.task);
      if (!auth.ok || await this.readAuthorizedDirectMrSource(current.task, auth.token, runnerAbortController.signal) !== runningTask.headSha) {
        throw new Error("原批准人的权限或 MR 源分支已变化，已停止恢复。");
      }
      if (prior && admitted.retireMrContainer && await this.dockerTaskRuntime.inspectMrExecution(prior, true) !== "stopped") {
        throw new Error("原 Docker 容器状态已变化，已暂停交接。");
      }
      if (prior && handoff.mode === "inherit") {
        if (!await mrWorkspacePresent(prior.workspacePath)) {
          handoff.mode = "fresh";
          handoff.missing = true;
        } else if (await this.preparation.workspaceProvider?.readDockerHead?.(prior.workspacePath) !== runningTask.headSha) {
          if (!automatic) throw new Error("原任务存在本地提交，请先核对候选或明确选择从头重跑。");
          const runnableTask = await this.publishDockerImplementation(current.task, runOwner, state, runnerAbortController.signal);
          await this.completeRun(state, admitted, { runnableTask }, 0, runnerAbortController);
          return;
        }
      }
      if (automatic && recoveryFor(runningTask)?.automatic && prior?.runOwner !== recoveryFor(runningTask)?.prior?.runOwner) {
        throw new Error("自动重跑已用完（1/1），现场已保留，请手动重跑。");
      }
      const recorded = await this.store.setTaskPayloadKeyIfStatus({
        id: runningTask.id, status: "RUNNING", liveRunOwner: runOwner, key: "mrRecovery", value: handoff,
        ...(automatic && prior && runningTask.workerPhase === "EXECUTING" ? { retireApprovedExecution: prior } : {}),
      });
      if (!recorded) throw new Error("重跑任务已取消或执行权已变化。");
      runningTask.payload = recorded.payload;
      await this.store.addLog(runningTask.id, "system", (automatic ? "自动重跑 1/1" : "手动重跑") +
        (handoff.mode === "inherit" ? "，将继承原工作区。" : handoff.missing ? "，原工作区已丢失，从头开始。" : "，从头开始。"));
    }
    let preparedTask: Task;
    let projectInputs: PreparedProjectPlatformInputs | undefined;
    let projectReferenceInput: ProjectReferenceInput | undefined;
    if (admitted.substrateReview) {
      if (admitted.substrateReview.requiresViewTask?.(runningTask)) {
        const supported = runningTask.trigger === "MR_REVIEW_VIEW"
          ? admitted.substrateReview.supportsViewGeneration?.(runningTask)
          : admitted.substrateReview.supports(runningTask);
        if (!supported) throw new Error("原生审查视图需要有效的提交、同项目来源以及受支持的运行上下文");
      }
      if (admitted.substrateReview.requiresInitialReview?.(runningTask)) {
        if (!runningTask.headSha) throw new Error("Native Substrate review requires a verified MR head SHA");
        if (!admitted.substrateReview.supports(runningTask)) {
          if (isCodingAgentAddon(runningTask.agent)) throw new Error("Substrate 评审需要已配置的 addon 镜像和受支持的任务上下文");
          throw new Error("Native Substrate review cannot use this task context or provider");
        }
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
    } else if (agyPatch === "publish") {
      preparedTask = runningTask;
    } else if (snapshotRun) {
      if (agyPatch === "plan") {
        const mr = runningTask.mergeRequest!;
        const details = await this.preparation.gitlabClient?.getMergeRequest?.(runningTask.project.id, mr.iid);
        if (!details || details.state !== "opened" || details.iid !== mr.iid || details.source_project_id !== runningTask.project.id
          || details.target_project_id !== runningTask.project.id || details.source_branch !== mr.sourceBranch
          || details.target_branch !== mr.targetBranch || details.diff_refs?.head_sha !== runningTask.headSha) {
          throw new Error("AGY proposal lost the original merge request head");
        }
        if (runningTask.generation === 1) await this.store.upsertMergeRequestLifecycle({
          projectId: runningTask.project.id, mergeRequestIid: mr.iid, status: "OPEN", headSha: runningTask.headSha,
          generation: 1, containerId: "", workspacePath: "", onlyIfMissing: true,
        });
      }
      // M8c-2 / M8d-3: a snapshot handler names the commits it reads besides its head.
      const prepared = await this.prepareSnapshotTask(runningTask, runOwner, {
        requiredShas: async () => (await agentHandler?.snapshotShas?.(runningTask, this.preparation.taskHandlers!.ports)) ?? [],
      }).catch(error => { throw new ExecutionPreparationError("checkout", error); });
      preparedTask = prepared.task;
      state.reviewViewSnapshot = prepared.snapshot;
    } else {
      preparedTask = await this.prepareTask(
        runningTask,
        runOwner,
        credentialScopeOutcome?.kind === "allowed" ? credentialScopeOutcome.resolution : undefined,
        credentialScopeOutcome?.kind === "allowed" ? credentialScopeOutcome.admittedCredential : undefined,
        (close) => { state.closeRetainedCredential = close; },
      );
    }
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
        nativeViewInputs?.writer ?? viewExplanation?.inputs);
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
      const prepared = await agentHandler.prepare({
        ...ctx, workspacePath: nativeEvidencePath ?? runnableTask.workspacePath,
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
        await this.completeAgentTask(agentHandler, this.agentTaskContext(runnableTask, runOwner, runnerAbortController.signal), moduleState, undefined);
        return undefined;
      }
    }
    // Docker has its own queue slot and checked-out head here. Native reviews still need a Worker.
    // Native /review skips checkout. A push without an automatic review can
    // leave an open lifecycle on the previous head. Snapshot it before GitLab
    // verification. Already staged runs on a matching head skip prompt creation.
    let startReviewAfterLifecycle: PreparedRun["startReviewAfterLifecycle"];
    if (admitted.substrateReview && runnableTask.trigger === "SLASH_REVIEW" && runnableTask.mergeRequest) {
      const prior = await this.store.getMergeRequestLifecycle(runnableTask.project.id, runnableTask.mergeRequest.iid);
      if (prior?.headSha !== runnableTask.headSha) startReviewAfterLifecycle = { prior };
    }
    if (!admitted.substrateReview && REVIEW_TRIGGERS.has(runnableTask.trigger)) {
      this.reviewHooksStarted(runnableTask);
    }
    if (isApprovedMergeRequestPlanImplementationTask(runnableTask)) {
      const check = fixPreviewCheck(this.config.mrFixPreviewChecks, runnableTask.project.id, runnableTask.mergeRequest?.iid);
      if (check && "playwrightSocket" in check) {
        const gitlab = this.preparation.gitlabClient;
        if (!gitlab?.getMergeRequest || !runnableTask.mergeRequest) throw new Error("无法核对修复预览的 MR。");
        await readFixPreviewMr(gitlab as FixPreviewClient, { ...runnableTask.mergeRequest, projectId: runnableTask.project.id, check },
          runnerAbortController.signal);
      }
    }
    const substrateIssueContext = admitted.substrateReview &&
      (isIssuePlanTask(runnableTask) || isIssueImplementationTask(runnableTask));
    const savedIssueContext = substrateIssueContext ? await this.store.getLatestGitLabContextSnapshotForTask(runnableTask.id) : undefined;
    const gitLabContextSnapshot = publicMrQuestionFromTask(runnableTask) || agyPatch === "publish" ? undefined
      : savedIssueContext ?? await this.prepareGitLabContext(runnableTask);
    if (substrateIssueContext && gitLabContextSnapshot?.selector !== "issue-plan") {
      throw new Error("Substrate Issue plan requires its saved GitLab context");
    }
    const runnerContextPreparation = admitted.substrateReview || agyPatch || recoveryFor(runnableTask) ? { task: runnableTask }
      : await this.prepareRunnerContextReuse(runnableTask, runOwner);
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
    );
    this.runnerAborts.set(runnableTask.id, () => {
      state.runnerCancellationObserved = true;
      state.acceptRunnerLogs = false;
      runnerAbortController.abort();
    });
    return {
      runnableTask, gitLabContextSnapshot, runnerContextPreparation, executionTask,
      startReviewAfterLifecycle,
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
    const rebase = task.trigger === "CI_REBASE" || task.trigger === "CI_COMMITS";
    if (rebase && (!substrateReview?.requiresRebase?.(task) || !substrateReview.supports(task))) {
      throw new Error(task.trigger === "CI_COMMITS"
        ? "Native commits reorganization requires a pinned same-project target"
        : "Native rebase requires a pinned same-project target");
    }
    const identity = rebase ? resolveTaskGitIdentity(task, {
      name: this.config.agentGitUserName, email: this.config.agentGitUserEmail,
    }) : undefined;
    const gateway = substrateReview?.modelProviderFor?.(task) ?? substrateReview?.modelProvider;
    const needsCredential = gateway === "codex-native-oauth" || gateway === "claude-apikey" || gateway === "gemini-apikey";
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
    const visual = await pinVisualReview(task, runOwner, this.store, this.preparation.gitlabClient, substrateReview?.usesPlaywright, signal);
    prepared.executionTask = task = visual.task;
    let publicAnswerPrompt: string | undefined;
    if (task.trigger === "SESSION_ASK") {
      const pin = publicMrQuestionFromTask(task);
      if (!pin || pin.liveSelection || gateway !== "codex-native-oauth" || task.command?.kind !== "ask"
        || pin.credentialId !== providerResolvedFromTask(task)?.credentialId || !await this.publicAskScopeCurrent(task, runOwner)) {
        throw new Error("Substrate 公开问答的评论、授权或凭证已变更");
      }
      const published = await this.preparePublishedReview(task, signal, pin.reviewTaskId);
      const recorded = publicMrQuestionEvidenceHash(task);
      if (!published || (recorded && recorded !== published.fingerprint)) throw new Error("公开评审或此前答复已变更");
      const context = await this.loadPublicAskContext(task, runOwner, signal);
      publicAnswerPrompt = buildPromptWithComposition(task, [], undefined, undefined, undefined, [], {
        axAskEvidencePrompt: buildReviewQuestionPrompt(task.command.message, context, published.text, published.previousAnswer),
        promptLanguage: taskPromptLanguage(task),
      }).prompt;
      if (state.persistRedactor.redact(publicAnswerPrompt) !== publicAnswerPrompt) throw new Error("公开问答中包含敏感信息");
      if (!recorded) {
        const pinned = await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner,
          key: PUBLIC_MR_QUESTION_EVIDENCE_KEY, value: published.fingerprint });
        if (!pinned) throw new Error("公开问答在绑定评审意见前失去了任务所有权");
        prepared.executionTask = task = pinned;
      }
    }
    const hasPlanContext = isMergeRequestPlanTask(task) || task.trigger === "ISSUE_PLAN_REVISED";
    const reuse = hasPlanContext ? runnerContextReuseFromPayload(task.payload) : undefined;
    let skillPackages: ResolvedTaskSkills["packages"] = [];
    let waitingForWorker = isWaitingForSubstrateWorker(task);
    let startHooksOnReady = REVIEW_TRIGGERS.has(task.trigger) && !prepared.startReviewAfterLifecycle;
    const onWorkerWait = async (waiting: boolean) => {
      // Readiness also fires on immediate allocation, recovery and subsequent result polls.
      if (!waiting && startHooksOnReady && !signal.aborted) {
        startHooksOnReady = false;
        this.reviewHooksStarted(task);
      }
      if (!isPinnedSubstrateReview(task) || waiting === waitingForWorker) return;
      try {
        const updated = await this.store.setTaskPayloadKeyIfStatus({
          id: task.id, status: "RUNNING", liveRunOwner: runOwner,
          key: SUBSTRATE_WORKER_WAIT_KEY, value: waiting ? task.id : null,
        });
        if (!updated) return;
        waitingForWorker = waiting;
        void scheduleRunningStatusNoteUpdateWork(task.id, this.store, this.reporter, { runOwner, waiting });
        await this.store.addLog(task.id, "system", waiting
          ? "Substrate 暂无可用 Worker 容量，正在重试同一任务"
          : "Substrate Worker 已就绪");
      } catch {
        await this.store.addLog(task.id, "system", "无法更新 Substrate Worker 等待状态").catch(() => undefined);
      }
    };
    // A rejected rewrite on an unassigned MR can leave its old head behind.
    // Snapshot it before the dispatcher verifies this new command's GitLab refs.
    const prior = task.trigger === "CI_COMMITS" && task.mergeRequest
      ? await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid) : undefined;
    const projectTools = this.preparation.projectToolRuntime?.forReview(task, runOwner, signal,
      () => this.taskRedactionSecrets([...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction]));
    const result = await substrateReview!.dispatch(task, runOwner, async verifiedSourceBranch => {
      if (publicAnswerPrompt !== undefined) return publicAnswerPrompt;
      // The dispatcher has verified the pinned MR and project. Only now can
      // the native review establish the head its prewarm will claim.
      if (prepared.startReviewAfterLifecycle) {
        startHooksOnReady = await this.verifyNativeReviewLifecycle(task, runOwner, prepared.startReviewAfterLifecycle.prior, verifiedSourceBranch, signal);
      } else if (task.mergeRequest && task.headSha && task.generation === 1 &&
          (isMergeRequestPlanTask(task) || taskWritesToRepo(task))) {
        await this.store.upsertMergeRequestLifecycle({
          projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid,
          generation: task.generation, headSha: task.headSha, status: "OPEN",
          containerId: "", workspacePath: "", onlyIfMissing: true,
        });
      }
      if (task.trigger === "CI_REBASE") return "Rebase the frozen source onto the frozen target using Git.";
      if (task.trigger === "CI_COMMITS") {
        if (prior?.status === "OPEN" && prior.generation === task.generation && prior.headSha && prior.headSha !== task.headSha) {
          const refs = frozenRebaseRefs(task);
          const auth = await this.resolveFinalActorWriteAuthForTask(task);
          if (!refs || !auth.ok) throw new Error("无法确认提交整理任务的原授权和源分支版本。");
          state.actorTokensForRedaction.push(auth.token);
          state.rebuildPersistRedactor();
          if (await this.readRebaseSource(task, refs, auth.token, signal) !== refs.sourceSha) {
            throw new Error("MR 源提交已变化，请在当前 MR 重新发送 /ci-commits。");
          }
          const current = await this.ensureTaskRunnableForRunner(task, runOwner);
          signal.throwIfAborted();
          if (hasCommitsPublication(current) || !(Date.parse(current.runClaimUntil ?? "") > Date.now())) {
            throw new Error("提交整理任务已进入发布阶段或租约已过期。");
          }
          const updated = await this.store.upsertMergeRequestLifecycle({
            projectId: prior.projectId, mergeRequestIid: prior.mergeRequestIid, generation: prior.generation,
            containerId: prior.containerId, workspacePath: prior.workspacePath, status: "OPEN",
            onlyIfHeadSha: prior.headSha, headSha: refs.sourceSha,
          });
          if (updated.status !== "OPEN" || updated.generation !== prior.generation || updated.headSha !== refs.sourceSha) {
            throw new Error("提交整理任务对应的 MR 版本已经变更。");
          }
        }
        const { prompt, composition, blockTexts } = buildPromptWithComposition(task, [], undefined, undefined, undefined, [], {
          axRebaseCandidate: true, playwrightBrowser: false, promptLanguage: taskPromptLanguage(task),
        });
        await this.persistPromptComposition(task.id, composition, blockTexts, state.persistRedactor);
        return prompt;
      }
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
      const { projectPrompt, promptLanguage } = await this.promptPreferences(task);
      const contributions = await this.reviewPromptContext(task);
      const profile = contributions.find(item => item.slot === "conventions");
      const contextReuse = reuse && { ...reuse, previous: await this.resolvePlanRevisionContext(reuse, task, true) };
      const updated = task.trigger === "MR_UPDATED_REVIEW";
      const incrementalReview = updated ? await this.incrementalReviewFor(task, runOwner, signal, true) : undefined;
      const reviewAutoResolve = updated ? await this.reviewAutoResolveFor(task, runOwner, prepared.gitLabContextSnapshot) : undefined;
      // Project instructions are free-form. A recognized token may sit beside
      // unrecognized passwords, so never forward the partially masked block.
      const omitProjectInstructions = Boolean(projectPrompt &&
        (isAutomaticMergeRequestReviewTask(task) || task.trigger === "SLASH_REVIEW") &&
        state.persistRedactor.redact(projectPrompt) !== projectPrompt);
      const warnings = omitProjectInstructions
        ? ["Project instructions omitted for credential safety. Report any checks requiring unavailable credentials as unverified."]
        : [];
      if (visual.warning) warnings.push(visual.warning);
      warnings.push(...await projectTools?.prepare() ?? []);
      const { prompt, composition, blockTexts } = buildPromptWithComposition(task, resolved?.snapshots ?? [], prepared.gitLabContextSnapshot, contextReuse, undefined, warnings, {
        ...(isAgyPatchTask(task, "plan") ? { agyPatchInstructions } : {}),
        promptLanguage, incrementalReview, reviewAutoResolve, projectInputPath: prepared.projectInputPath,
        playwrightBrowser: substrateReview?.usesPlaywright?.(task) ?? false,
        playwrightPreviewOrigin: substrateReview?.previewOriginFor?.(task),
        projectPrompt: omitProjectInstructions ? undefined : projectPrompt, modulePrompts: this.modulePrompts(), roleText: this.roleTexts.get(task.id), projectProfile: profile?.text,
        upstreamImpact: contributions.find(item => item.slot === "upstreamImpact")?.text,
        upstreamNotice: contributions.find(item => item.slot === "upstreamNotice")?.text,
        roleSkillText: this.roleSkillTexts.get(task.id),
        nativeApprovedPlanMarkdown: approved?.markdown, nativeDirectWrite: directWrite,
      });
      if (state.persistRedactor.redact(prompt) !== prompt) throw new Error("Substrate review prompt contains credentials");
      if (omitProjectInstructions) {
        await this.store.addLog(task.id, "system", "项目全局 Prompt 检测到凭据，本次评审已跳过该项目指令。需要这些凭据的检查仍待验证。");
      }
      await this.persistPromptComposition(task.id, composition, blockTexts, state.persistRedactor);
      return prompt;
    }, async phase => {
      const current = await this.ensureTaskRunnableForRunner(task, runOwner);
      if (needsCredential) await this.assertCredentialResolutionStillUsable(task, selected);
      const restart = (current.payload as { mrRestartRequest?: string })?.mrRestartRequest;
      if (current.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && restart && !recoveryFor(current)?.automatic) {
        await loadSubstrateApprovedImplementation(this.store, current.id, runOwner);
        const auth = await this.resolveFinalActorWriteAuthForTask(current);
        if (!auth.ok || await this.readAuthorizedDirectMrSource(current, auth.token, signal) !== current.headSha) {
          throw new Error("批准人或原 MR 源分支已变化，不能自动恢复。");
        }
        const route = substrateReview?.forTask?.(current);
        if (!route) throw new Error("无法核验原生实施任务的项目授权。");
        await route.verifyScopedMrPublication(current, signal);
        if (!await this.store.setTaskPayloadKeyIfStatus({ id: current.id, status: "RUNNING", liveRunOwner: runOwner,
          key: "mrRecovery", value: { automatic: true, mode: "inherit", missing: false, actorUid: restart } })) {
          throw new Error("原生实施任务的执行权已变化。");
        }
        await this.store.addLog(current.id, "system", "自动重跑 1/1，原生 Runner 从已验证的工作区继续。");
      }
      if (phase === "review-browser-start") {
        await assertReviewBrowserAllowed(current, this.store, this.preparation.gitlabClient,
          probe => Boolean(substrateReview?.usesPlaywright?.(probe)), signal);
      }
      if (publicAnswerPrompt !== undefined && (!await this.publicAskScopeCurrent(task, runOwner)
          || publicMrQuestionEvidenceHash(current) !== publicMrQuestionEvidenceHash(task))) {
        throw new Error("公开问答的评论或授权发生变化");
      }
      return current;
    }, signal, prepared.projectReferenceInput, async () => {
      if (!skillPackages.length) return undefined;
      const { readReviewSkillPackages } = await import("./runtime/substrate/review-skills.ts");
      return readReviewSkillPackages(skillPackages);
    }, identity && { name: identity.name, email: identity.email }, prepared.viewExplanation, onWorkerWait,
    async (message) => { await this.store.addLog(task.id, "system", message); },
    (runId, actorUid) => { state.observedRun = observedRun("substrate", task.id, runId, actorUid); }, projectTools);
    if (result.status === "failed" && result.stage) {
      state.executionFailure = executionFailure(result.stage, result.exitCode, result.finalAnswerFailure);
    }
    if (result.status === "failed" && rebase) {
      if (task.trigger === "CI_COMMITS") {
        throw new Error("无法安全整理提交: 整理后的代码树与原分支不一致或提交方案无效，已停止发布。");
      }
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
      if (hasPlanContext && !isDeepStrictEqual(reuse, runnerContextReuseFromPayload(current.payload))) {
        throw new Error("Native Substrate plan revision source changed before completion");
      }
      if (reuse?.inheritContext) await this.resolvePlanRevisionContext(reuse, current, true);
    }
    const { substrateAssistantLog, substrateReviewLog } = await import("./runtime/substrate/review-dispatch.ts");
    if (isAgyPatchTask(task, "plan")) {
      if (result.status !== "planned") throw new Error("AGY did not return a proposal");
      prepared.agyProposal = parseAgyPatch(result.markdown);
      return 0;
    }
    let message: string;
    if (rebase && result.status === "git-candidate") {
      const refs = frozenRebaseRefs(task);
      if (!refs || result.targetSha !== refs.sourceSha) throw new Error("Native rebase candidate targets another task");
      await this.publishRebaseCandidate(task, runOwner, refs, result.candidate, state, signal);
      message = substrateAssistantLog(
        task.trigger === "CI_COMMITS"
          ? `已整理提交: 已发布并确认提交 ${result.candidate.candidateSha}`
          : `已完成 rebase: 已发布并确认提交 ${result.candidate.candidateSha}`,
        task.id,
      );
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
      message = substrateAssistantLog(result.status === "explained" ? result.explanation : result.draft, task.id);
    } else {
      if (approvedMr || approvedIssue || rebase) throw new Error("Native publication requires a signed Git candidate");
      message = result.status === "planned" || result.status === "answered" ? substrateAssistantLog(result.markdown, task.id)
        : result.status === "profile-draft" ? substrateAssistantLog(result.draft, task.id) : substrateReviewLog(result.review, task.id, task.agent);
    }
    // AGY calls Google directly. Only the signed plan's final usage covers the whole turn.
    const usage = result.status === "explained" || result.status === "profile-harvest" ? result.usage
      : result.status === "planned" && isAgyIssuePlan(task) ? result.activity?.usage : undefined;
    const logs = await this.store.getLogs(task.id);
    const frames = usage ? [JSON.stringify({ type: "turn.completed", usage, thread_id: task.id }), message] : [message];
    for (const frame of frames) {
      if (!logs.some(log => log.stream === "stdout" && log.message === frame)) await this.store.addLog(task.id, "stdout", frame);
    }
    return 0;
  }

  private async publishNativeApprovedMr(task: Task, owner: string,
    candidate: MrCandidate, state: TaskRunState, signal: AbortSignal) {
    const workspace = this.preparation.workspaceProvider;
    const route = this.preparation.substrateReview?.forTask?.(task);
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
      beforePush: route && (current => route.verifyScopedMrPublication(current, signal)),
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
        observeDraft: (current, scope, iid) => recordTaskBranch(this.store, this.preparation.gitlabClient, current, owner,
          { ...scope, iid }, { id: auth.actor.gitlabUserId, email: auth.email }, signal),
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
    const { projectPrompt, promptLanguage } = await this.promptPreferences(task);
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
      dispatch: async (taskView, attempt, roundSignal) => {
        const files = input.files(taskView);
        const serialized = JSON.stringify(files);
        if (state.persistRedactor.redact(serialized) !== serialized) throw new Error("Native view inputs contain credentials");
        // Optional rounds must not erase a receipt from the main round.
        const receipt = await substrateReview.dispatchViewRound!(taskView, runOwner, view.baseSha, { viewId: view.id, attempt, files }, async () => {
          const { prompt, composition, blockTexts } = buildPromptWithComposition(taskView, resolved?.snapshots ?? [], prepared.gitLabContextSnapshot, undefined, undefined, [], {
            projectPrompt, promptLanguage, modulePrompts: this.modulePrompts(), roleText: this.roleTexts.get(task.id), projectProfile,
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
        }, (runId, actorUid) => { state.observedRun = observedRun("substrate", task.id, runId, actorUid); });
        state.executionFailure = receipt.status === "failed" && receipt.stage
          ? executionFailure(receipt.stage, receipt.exitCode, receipt.finalAnswerFailure) : undefined;
        return receipt;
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

  private async publishDockerImplementation(task: Task, owner: string, state: TaskRunState, signal: AbortSignal) {
    const gitlab = this.preparation.gitlabClient;
    if (!gitlab?.getCommit) throw new Error("缺少核对 GitLab 提交所需的客户端。");
    return publishDockerMr(task, owner, {
      store: this.store, workspace: this.preparation.workspaceProvider ?? {},
      authorize: async current => {
        const auth = await this.resolveFinalActorWriteAuthForTask(current);
        if (!auth.ok || auth.actor.gitlabUserId !== current.approvalActor?.gitlabUserId) {
          throw new Error("原批准人的 GitLab 授权不可用。");
        }
        state.actorTokensForRedaction.push(auth.token);
        state.rebuildPersistRedactor();
        return auth;
      },
      readSource: (current, token, check) => this.readAuthorizedDirectMrSource(current, token, check),
      readCommit: gitlab.getCommit.bind(gitlab),
    }, signal);
  }

  private async readAuthorizedDirectMrSource(task: Task, token: string, signal?: AbortSignal) {
    const target = task.mergeRequest;
    if (!target) throw new Error("Native publication requires the direct merge request");
    const gitlab = new GitLabClient({ baseUrl: this.config.gitlabUrl, token, authType: "bearer" });
    const mr = await gitlab.getMergeRequest(task.project.id, target.iid, signal);
    const docker = dockerApprovedMr(task);
    const source = docker && target.sourceProject ? target.sourceProject : task.project;
    if (docker) {
      const project = await gitlab.getProject(source.id, signal);
      if (project.id !== source.id || project.path_with_namespace !== source.pathWithNamespace || project.archived) {
        throw new Error("原 MR 源项目已变化或已归档。");
      }
    }
    if (mr.state !== "opened" || mr.iid !== target.iid || mr.source_project_id !== source.id
      || mr.target_project_id !== task.project.id || mr.source_branch !== target.sourceBranch || mr.target_branch !== target.targetBranch) {
      throw new Error("Native publication source no longer matches the original direct merge request");
    }
    const branch = await gitlab.getRepositoryBranch(source.id, target.sourceBranch);
    signal?.throwIfAborted();
    if (branch.name !== target.sourceBranch || branch.can_push !== true || !branch.commit?.id) {
      throw new Error("The approver cannot write to the original merge request source branch");
    }
    return branch.commit.id;
  }

  private async pinSubstrateReviewModel(task: Task, runOwner: string, configured: SubstrateReviewGateway,
    selected?: CredentialAttributionWithMethod): Promise<Task> {
    const { agent } = task;
    const addon = substrateAddonGateway(codingAgentAddon(this.config, agent));
    const expected = agent === "codex" ? "codex-native-oauth" : agent === "claude" ? "claude-apikey" : addon?.gateway;
    if (configured !== expected) throw new Error("Substrate review model provider is not configured for this agent");
    const prior = providerResolvedFromTask(task);
    // The same AGY image accepts two different credentials. Only keys use the Gemini gateway.
    const agyOAuth = agent === "addon-agy" && configured === "gemini-apikey" &&
      (selected ? selected.method === "oauth" : prior?.gateway === "agy-native-oauth");
    const gateway = agyOAuth ? "agy-native-oauth" : configured;
    if (prior) {
      if (prior.actual !== "custom" || prior.gateway !== gateway || !prior.model || !prior.credentialId) {
        throw new Error("Substrate review cannot change the task's saved model provider");
      }
      if (addon) await this.assertCredentialResolutionStillUsable(task, selected);
      return task;
    }
    const method = agent === "codex" || agyOAuth || (addon?.gateway === "claude-apikey" && selected?.method === "oauth") ? "oauth" : "apikey";
    if (selected?.method !== method) throw new Error("Substrate review requires a scoped model credential");
    await this.assertCredentialResolutionStillUsable(task, selected);
    if (addon) {
      const credential = await this.store.getCredential(selected.credentialId);
      if (!credential || credential.agent !== agent || credential.method !== method || addonCredentialIssue(this.config, credential)) {
        throw new Error("Substrate addon review requires the bound credential");
      }
      const dir = credentialServerDir(this.config, credential.storageDir ?? credential.id);
      if (agyOAuth) {
        if (credential.addonLoginMethod !== "interactive" || !(await readAddonAuth(dir))?.agyOAuth) {
          throw new Error("请先完成 Antigravity 的 Google 账号登录");
        }
      } else if (!await readAddonApiKey(dir)) {
        throw new Error("Substrate addon review requires an API key in auth.json");
      }
    }
    const launch = await providerLaunchForResolved(providerConfigInput(this.config, undefined, undefined, { store: this.store }),
      { agent, credentialId: selected.credentialId, method }, launchPreferenceFromTask(this.store, task));
    const model = launch.model ?? (agyOAuth ? "agy-default" : undefined);
    if (!model || launch.preferenceDegraded) throw new Error("Substrate review could not resolve the task's model");
    const effortPrefix = "model_reasoning_effort=";
    const extraArgs = launch.injection.extraArgs;
    const modelEffort = agent === "codex"
      ? launch.injection.codexConfigOverrides.find(value => value.startsWith(effortPrefix))?.slice(effortPrefix.length)
      : extraArgs.includes("--effort") ? extraArgs[extraArgs.indexOf("--effort") + 1] : undefined;
    const saved = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
      payload: mergeProviderResolvedPayload(task.payload, { provider: "custom", gateway }, {
        model, modelEffort, credential: selected, preference: preferenceRecordFromLaunch(launch),
        addonBindingId: addon ? selected.bindingId : undefined,
      }),
    });
    if (!saved) throw new Error("Substrate review claim changed before model selection");
    await this.store.addLog(task.id, "system", credentialAttributionLogLine(selected));
    await this.recordCredentialUsedAudit(saved, selected);
    return saved;
  }

  /**
   * consolidation-plan-2026-11「1.3 的 MR 拆分」H3b2: processTaskOwned 的执行段，原样搬来（立即执行函数不动，只换了所在的方法）。
   * agent 运行（单轮、批量轮次、对比轮、原生续跑）、停止取消监视、提升会话、刷日志、运行后清扫；返回 runner 的退出码。
   * 执行段会改写的 executionTask 与两个审查视图结果，在 finally 里写回 prepared，抛错时也写回；完成段从 prepared 读。
   * 跨段的可变状态仍是 state 的字段，catch 与 finally 读到的就是这里写进去的值。
   */
  private async executeRun(state: TaskRunState, admitted: AdmittedTask, prepared: PreparedRun, runnerAbortController: AbortController): Promise<number> {
    if (isAgyPatchTask(prepared.executionTask, "plan")
      && await this.store.getMergeRequestPlanArtifactForTask(prepared.executionTask.id)) return 0;
    if (isAgyPatchTask(prepared.executionTask, "publish")) {
      const task = prepared.executionTask;
      const head = await this.publishNativeApprovedMr(task, admitted.runOwner, { approvedAgyPatch: this.config }, state, runnerAbortController.signal);
      const approved = approvedPlanPayload(task);
      const message = JSON.stringify({ type: "item.completed", item: { type: "agent_message", id: `agy-published-${task.id}`,
        text: `服务端已按 GitLab 用户 #${task.approvalActor!.gitlabUserId} 批准的 AGY 计划 ` +
          "`" + approved.planHash + "` 发布并回读确认提交 `" + head + "`。" } });
      if (!(await this.store.getLogs(task.id)).some(log => log.message === message)) await this.store.addLog(task.id, "stdout", message);
      return 0;
    }
    if (admitted.substrateReview) return this.executeSubstrateReview(state, admitted, prepared, runnerAbortController.signal);
    const { runOwner, credentialScopeOutcome } = admitted;
    const { rebuildPersistRedactor, sweepAfterRun, recordRunnerLog, drainRunnerLogs, flushRunnerLogs } = state;
    const { gitLabContextSnapshot, runnerContextPreparation } = prepared;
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
          await this.ensureIssuePolicyHooks(executionTask);
        }
        const skills = await this.store.getSkills(executionTask.id);
        // A local candidate still needs the approving user's Git identity.
        const containerActorAuth = taskWritesToRepo(executionTask)
          ? await this.resolveFinalActorWriteAuthForTask(executionTask)
          : ({ ok: false, reason: "no_actor" } as ActorWriteAuth);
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
        const glabProxyKey = deriveGlabProxyKey(this.config, parseEncryptionKey(this.config.gitlabUserTokenEncryptionKey));
        const agyProposal = isAgyPatchTask(executionTask, "plan");
        const agyIssue = isAgyIssuePlan(executionTask);
        const commitsCandidate = executionTask.trigger === "CI_COMMITS" || isApprovedMergeRequestPlanImplementationTask(executionTask);
        if (commitsCandidate && !containerActorAuth.ok) throw new Error("无法确认原任务的 GitLab 授权。");
        const glabEnv = executionTask.trigger === "PROFILE_CHANGE_NOTICE" || agyProposal || agyIssue || commitsCandidate
          ? {}
          : taskGlabProxyEnv(this.config, glabProxyKey)(executionTask, {
              allowCurrentProjectWrite: taskWritesToRepo(executionTask),
              ...(containerActorAuth.ok && containerActorAuth.actor.gitlabUserId !== undefined
                ? { gitlabUserId: containerActorAuth.actor.gitlabUserId }
                : {}),
              ...(runOwner ? { runOwner } : {}),
            });
        state.actorTokensForRedaction = [
          ...(containerActorAuth.ok
            ? [containerActorAuth.token, actorGitCredentialEnv?.[GIT_CREDENTIAL_GRANT_ENV]]
            : []),
          glabEnv[GLAB_TOKEN_ENV],
        ].filter((value): value is string => Boolean(value));
        rebuildPersistRedactor();
        if (containerActorAuth.ok && actorGitCredentialEnv) {
          state.stopActorTokenWatch?.();
          state.stopActorTokenWatch = this.watchRotatedActorToken(containerActorAuth.actor.gitlabUserId!, (token) => {
            if (state.actorTokensForRedaction.includes(token)) return;
            state.actorTokensForRedaction = [...state.actorTokensForRedaction, token];
            rebuildPersistRedactor();
          });
        }
        const actorEnvOverride: Record<string, string> = {
          ...glabEnv,
          ...(containerActorAuth.ok
            ? {
                ...(commitsCandidate ? {} : { GITLAB_TOKEN: containerActorAuth.token }),
                GIT_AUTHOR_NAME: containerActorAuth.name,
                GIT_AUTHOR_EMAIL: containerActorAuth.email,
                GIT_COMMITTER_NAME: containerActorAuth.name,
                GIT_COMMITTER_EMAIL: containerActorAuth.email,
                ...actorGitCredentialEnv,
              }
            : {}),
        };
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
        const credential = credentialScopeOutcome?.kind === "allowed"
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
        // A reclaimed Docker preparation uses the normal recovery resolver instead of the PENDING gate.
        if (agyIssue && !credentialScopeOutcome && routableCredential?.method !== "oauth") throw new Error(agyIssueLoginRequired);
        const recorded = providerResolvedFromTask(executionTask);
        const addon = isCodingAgentAddon(executionTask.agent);
        // A recovery may have resolved a different grant. Check before replacing the original stamp.
        if (addon && recorded) await this.assertCredentialResolutionStillUsable(executionTask, routableCredential);
        const codexNativeOAuthGateway = routableCredential?.method === "oauth" && this.usesCodexNativeOAuthGateway(executionTask);
        if (recorded?.gateway === "codex-native-oauth" &&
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
        const codexApiKeyGateway = routableCredential?.method === "apikey" && executionTask.agent === "codex";
        const claudeApiKeyGateway = routableCredential?.method === "apikey" && executionTask.agent === "claude";
        const dockerGeminiReview = routableCredential?.method !== "oauth" && usesDockerGeminiReview(this.config, executionTask);
        if (dockerGeminiReview && (routableCredential?.method !== "apikey" || !routableCredential.bindingId)) {
          throw new Error("Docker AGY 评审需要有效的 Gemini API Key 绑定");
        }
        const deliveredMethod = codexApiKeyGateway ? "codex-apikey" : codexNativeOAuthGateway ? "codex-native-oauth"
          : claudeApiKeyGateway || dockerGeminiReview ? "custom" : routableCredential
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
          imageSupportsTokenFile: proxyTokenHostRootConfigured
            && !proxyTokenRetained
            && taskProxyTokenExpected
            // Only a Copilot token can be delivered as a file.
            && deliveredMethod === "copilot"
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
          proxyBaseUrl: runnerCallbackBaseUrl(this.config),
          proxyTokenDeliveryCapability: proxyTokenCapability,
          taskProxyTokenExpected,
          loadCustomProvider: (credentialId: string) =>
            loadCustomProvider(this.store, credentialId, parseEncryptionKey(this.config.gitlabUserTokenEncryptionKey)),
        };
        const baseProviderLaunch: ProviderLaunchResult = await (routableCredential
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
            state.executionFailure = executionFailure("model", undefined, "model-unavailable");
            await this.store.addLog(executionTask.id, "system", `Provider preflight failed: ${error.message}`);
            throw new Error(error.userMessage);
          }
          if (error instanceof ProviderAuthError) {
            state.executionFailure = executionFailure("model", undefined, "auth");
            await this.store.addLog(executionTask.id, "system", `Provider preflight failed: ${error.message}`);
            throw new Error(error.message);
          }
          throw error;
        });
        const providerLaunch = codexApiKeyGateway && routableCredential
          ? withCodexApiKeyGateway(baseProviderLaunch,
            providerInput.proxyBaseUrl, routableCredential.credentialId)
          : codexNativeOAuthGateway ? withCodexOAuthGateway(baseProviderLaunch,
            providerInput.proxyBaseUrl, routableCredential.credentialId, "codex-native-oauth")
          : claudeApiKeyGateway && routableCredential
            ? withClaudeApiKeyGateway(baseProviderLaunch,
              providerInput.proxyBaseUrl, routableCredential.credentialId)
            : dockerGeminiReview ? withDockerGeminiReview(baseProviderLaunch, providerInput.proxyBaseUrl) : baseProviderLaunch;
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
        // Persist the selected native method so the task remains attributable
        // even when its credential binding later changes.
        const nativeMethod = providerLaunch.resolved.provider === "default" && routableCredential
          ? nativeMethodOf(routableCredential.method)
          : undefined;
        if (addon && recorded && recorded.model !== providerLaunch.model) {
          throw new Error("扩展任务的原模型已变更，请重新触发任务");
        }
        const launchPayload = mergeProviderResolvedPayload(executionTask.payload, providerLaunch.resolved, {
          nativeMethod,
          model: providerLaunch.model,
          credential,
          addonBindingId: addon ? routableCredential?.bindingId : undefined,
          preference: preferenceRecordFromLaunch(providerLaunch),
        });
        // Never accept a browser grant from a webhook or a previous execution.
        delete launchPayload.dockerPlaywrightReview;
        delete launchPayload.dockerVisualReview;
        const directIssue = executionTask.trigger === "ISSUE_PLANNED_IMPLEMENTATION";
        const directOrigin = directIssue ? this.config.playwrightBrowser?.directIssueOrigins?.[String(executionTask.project.id)] : undefined;
        const browserAvailable = async (probe: Task) => {
          if (!this.config.browserArtifactRoot || !canRunDockerPlaywrightReview(this.config, probe)) return false;
          if (!directIssue) return true;
          const { directActorId } = directWriteBinding(probe);
          return Boolean(await this.preparation.userAuth?.developerOAuthExpiry?.(directActorId, probe.project.id));
        };
        const visual = isDockerVisualTask(executionTask) && (!directIssue || directOrigin)
          ? await resolveVisualReview({ ...executionTask, payload: launchPayload }, this.store, this.preparation.gitlabClient,
              browserAvailable, runnerAbortController.signal, true)
          : undefined;
        if (visual) launchPayload.dockerVisualReview = visual;
        const browserReview = visual?.status === "enabled";
        if (browserReview) launchPayload.dockerPlaywrightReview = executionTask.id;
        const stamped = await this.store.updateTaskIfStatusAndRunOwner(executionTask.id, "RUNNING", runOwner, { payload: launchPayload });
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
            dockerGeminiReview,
            getCredential: (id) => admittedCredential?.id === id
              ? Promise.resolve(admittedCredential.row)
              : this.store.getCredential(id),
          });
        } catch (error) {
          // 查询失败不再回落全局凭证：此处已无重试通道，直接以查询异常失败。
          await this.store.addLog(executionTask.id, "system", `凭证注入查询异常：${messageFromError(error)}`);
          throw new Error(credentialLookupErrorNoRetryMessage());
        }
        const injection = await this.requireInjection(executionTask.id, resolvedInjection, providerLaunch.resolved.provider);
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
              void this.store.addLog(executionTask.id, "system", message).catch(() => undefined);
            },
          ),
        ];
        rebuildPersistRedactor();
        const inheritedHistory = runnerContextPreparation.gatewayHistory;
        const codexGateway = !dockerGeminiReview && providerLaunch.resolved.gateway;
        if (inheritedHistory && (!codexGateway || inheritedHistory.credentialId !== injection.credentialId)) {
          await inheritedHistory.pin.release({ kind: "stopped" }).catch(() => undefined);
          throw new Error("Codex gateway history credential changed before launch");
        }
        const gatewayHistory = codexGateway
          ? inheritedHistory?.pin ?? await this.preparation.codexGatewayHistory?.prepare(injection.credentialId, { taskId: executionTask.id }) : undefined;
        const historyMount = gatewayHistory && codexGatewayHistoryMount(this.config, gatewayHistory.sessionsHostPath);
        if (gatewayHistory) releaseHistory = () => gatewayHistory.release({ kind: "stopped" });
        codexHistoryDir = gatewayHistory?.home ?? codexHistoryDirForRun(injection);
        // 条件是「credentialId 已盖印」：无闸门结果的未接线路径该字段可能为空，整段不执行。
        // native 任务不经代理，给它签令牌只会留下永不使用的行。
        const proxyCredentialId = providerResolvedFromTask(executionTask)?.credentialId;
        const gatewayRoute = providerLaunch.resolved.provider === "copilot" || providerLaunch.resolved.provider === "custom";
        const tokenKind = codexApiKeyGateway ? "Codex API key gateway" : codexNativeOAuthGateway ? "Codex OAuth gateway"
          : claudeApiKeyGateway ? "Claude API key gateway"
          : providerLaunch.resolved.provider === "custom" ? "custom gateway" : "Copilot";
        if (proxyCredentialId && gatewayRoute && issuingDelivery) {
          try {
            state.issuedProxyToken = await issuingDelivery.issue({
              taskId: executionTask.id,
              credentialId: proxyCredentialId,
              ...(executionTask.containerId && !browserReview ? { containerId: executionTask.containerId } : {}),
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
            const failure = codexApiKeyGateway ? "Codex API Key 网关代理令牌签发失败，本次任务未启动，请稍后重试"
              : codexNativeOAuthGateway ? "Codex OAuth 网关代理令牌签发失败，本次任务未启动，请稍后重试"
              : claudeApiKeyGateway ? "Claude API Key 网关代理令牌签发失败，本次任务未启动，请稍后重试"
                : CUSTOM_GATEWAY_TOKEN_FAILED;
            throw new Error(failure);
          }
          if (providerLaunch.resolved.provider === "copilot" && proxyCredentialId && !state.issuedProxyToken) {
            const failure = "Copilot 代理令牌签发失败，本次任务未启动，请稍后重试";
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
        const browserPolicy = this.config.playwrightBrowser;
        const allowedOrigins = directIssue ? (directOrigin ? [directOrigin] : undefined)
          : browserPolicy?.projectOrigins[String(executionTask.project.id)];
        let playwrightBrowser: BatchExecutionOptions["playwrightBrowser"];
        if (browserReview || (!executionTask.containerId && executionTask.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION")) {
          playwrightBrowser = (browserReview ? undefined : this.preparation.dockerPlaywrightBrowser?.(executionTask)) ??
            (browserPolicy && allowedOrigins && this.config.browserArtifactRoot && usesDockerPlaywright(this.config, executionTask) ? {
              origins: allowedOrigins, proxyUrl: browserPolicy.proxyUrl, dockerRelay: true as const,
              chromiumSandbox: false,
              ...(gitlabUserAuthConfigured(this.config) ? { preview: true as const } : {}),
            } : undefined);
        }
        if (browserReview && (!stamped || !playwrightBrowser || !state.issuedProxyToken || injection.hostDir)) {
          throw new Error("Docker Playwright review requires a task-bound model gateway");
        }
        if (visual && stamped) {
          const note = visualReviewNote(visual.status);
          if (note) await this.store.addLog(executionTask.id, "system", note);
        } else if (executionTask.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && allowedOrigins && !playwrightBrowser) {
          await this.store.addLog(executionTask.id, "system", "当前任务不满足 Playwright 隔离要求，将继续执行，页面未验证。");
        }
        // §19.6.2: an MR_UPDATED_REVIEW may review only what changed since the last completed review.
        const incrementalReview = executionTask.trigger === "MR_UPDATED_REVIEW"
          ? await this.incrementalReviewFor(executionTask, runOwner, runnerAbortController.signal)
          : undefined;
        // Auto-resolve: the bot's open review threads, for the re-review to verify on this head.
        const reviewAutoResolve = executionTask.trigger === "MR_UPDATED_REVIEW" ? await this.reviewAutoResolveFor(executionTask, runOwner, gitLabContextSnapshot) : undefined;
        // Keep the MR container and workspace available for subsequent sessions.
        // The browser agent writes only a disposable checkout of the verified head.
        // A direct Issue already owns a disposable checkout. The server must publish from that same directory.
        const reviewSnapshot = agyProposal ? state.reviewViewSnapshot : browserReview && !directIssue ? await prepareReviewViewSnapshot({
          workspaceRoot: this.config.workspaceRoot, task: executionTask, headSha: executionTask.headSha!,
          sourceWorkspace: executionTask.workspacePath, isolatedReview: true,
        }) : undefined;
        if (reviewSnapshot) state.reviewViewSnapshot = reviewSnapshot;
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
        const { projectPrompt, promptLanguage } = await this.promptPreferences(executionTask);
        const toolInstructions = await this.preparation.projectToolRuntime?.prepare(
          executionTask, runOwner, "docker", runnerAbortController.signal,
          this.taskRedactionSecrets([...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction]),
          playwrightBrowser && usesDockerPlaywright(this.config, executionTask) ? "none" : this.config.runnerDockerNetwork,
        ) ?? [];
        const buildRunnerOptions = (taskForRun: Task, resumeSessionId?: string): BatchExecutionOptions => {
          const env: Record<string, string> = {
            ...runnerEnvForTask(taskForRun, this.config, injection, Boolean(playwrightBrowser)),
            ...(reviewSnapshot || browserReview ? {} : actorEnvOverride),
            ...providerInjection.env,
            ...(historyMount ? { CODEX_HOME: path.posix.dirname(historyMount.destination) } : {}),
          };
          for (const key of proxyTokenEnvKeysToDrop) delete env[key];
          if (reviewSnapshot || browserReview) {
            delete env.GITLAB_FE_PR_TOKEN;
            delete env.GITLAB_TOKEN;
            delete env.GITLAB_URL;
          }
          Object.assign(env, proxyTokenEnv);
          const dockerNetwork = playwrightBrowser && usesDockerPlaywright(this.config, taskForRun)
            ? "none" : this.config.runnerDockerNetwork;
          const isolatedIssue = taskForRun.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" &&
            (isolatedCodexOAuthIssue(this.config, taskForRun, { dockerNetwork, playwrightBrowser }) ||
              isolatedCodexResponsesBinding(taskForRun, { dockerNetwork, playwrightBrowser, env }, copilotResponses));
          const { prompt, composition, blockTexts } = buildPromptWithComposition(
            taskForRun,
            skills,
            gitLabContextSnapshot,
            runnerContextPreparation.contextReuse,
            env,
            browserReview ? [
              ...toolInstructions,
              directIssue
                ? "The project's HTTPS preview shows the deployed version. Record observations as deployed behavior only. Verify unpublished changes separately in the workspace. Never credit a preview observation as verification of those changes."
                : "This MR matched a visual verification rule. Try a safe interaction on the approved preview for this change, check its result and capture a screenshot. If blocked, continue the review and report what remains unverified.",
            ] : toolInstructions,
            {
              promptLanguage,
              ...(agyProposal ? { agyPatchInstructions } : {}),
              ...(projectPrompt ? { projectPrompt } : {}),
              integrationParamPrefixes: this.config.integrationParamPrefixes ?? [],
              playwrightBrowser: Boolean(playwrightBrowser),
              ...(isolatedIssue ? { approvedIssuePlanFile: dockerApprovedIssuePlanPath } : {}),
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
          const volumeMounts = agyProposal || agyIssue
            ? credentialMounts(taskForRun.agent, credentialInjection?.hostDir, this.config).map(mount => ({ ...mount, readOnly: true }))
            : taskForRun.containerId && !reviewSnapshot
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
                  playwrightBrowser: Boolean(playwrightBrowser),
                  ...(state.proxyTokenFileHost ? { proxyTokenFile: state.proxyTokenFileHost } : {}),
                },
              );
          return {
            taskId: taskForRun.id,
            agent: taskForRun.agent,
            prompt,
            projectPath: taskForRun.project.pathWithNamespace,
            sourceBranch: taskForRun.mergeRequest?.sourceBranch,
            runnerImage: runnerImageForAgent(this.config, taskForRun.agent, taskForRun),
            env,
            executables: runnerExecutables(this.config),
            volumeMounts,
            dockerNetwork,
            ...(playwrightBrowser ? { playwrightBrowser: {
              ...playwrightBrowser,
              recordVideo: playwrightBrowser.recordVideo ?? this.config.browserRecordingEnabled,
            } } : {}),
            containerName: reviewSnapshot ? undefined : taskForRun.containerId,
            workspaceHostPath: reviewSnapshot?.path ?? taskForRun.workspacePath,
            workspaceContainerPath: workspaceContainerPathForTask(taskForRun),
            ...(agyIssue ? { workspaceReadOnly: true } : {}),
            abortSignal: runnerAbortController.signal,
            ...(resumeSessionId ? { continuation: { kind: "resume", id: resumeSessionId } } : {}),
            commandConfig: providerCommandConfig(providerInjection),
            extraArgs: providerInjection.extraArgs,
          };
        };
        let runnerOptions = buildRunnerOptions(executionTask, runnerContextPreparation.codexResumeSessionId);
        // Scope the new counting rules to newly launched Docker Codex runs.
        // Existing transcripts, Substrate receipts and private turns are independent.
        if (runnerOptions.agent === "codex" && !executionTask.privateReviewQuestion) {
          await this.store.addLog(executionTask.id, "system", CODEX_USAGE_V2_LOG);
        }
        const browserDirectory = runnerOptions.env?.BROWSER_TASK_ARTIFACT_DIR;
        if (playwrightBrowser?.dockerRelay && browserDirectory) {
          // Docker's authorization probe also mounts this directory.
          // Establish the service as its owner before Docker can create it.
          await mkdir(browserDirectory, { recursive: true, mode: 0o700 });
        }
        await this.persistPromptComposition(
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
        if (providerLaunch.resolved.provider !== "custom" && !codexCopilotProxy) {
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
         */
        const runAgent = async (
          options: BatchExecutionOptions = runnerOptions,
          sink: (stream: AgentLog["stream"], message: string) => void = recordRunnerLog,
        ): Promise<number> => {
          const current = await this.ensureTaskRunnableForRunner(executionTask, runOwner);
          // checkAuth runs in a separate container. Recheck after it as well so
          // an unbind/disable during that probe cannot reach the real runner.
          await this.assertCredentialResolutionStillUsable(executionTask, routableCredential);
          if (browserReview) await assertReviewBrowserAllowed(current, this.store, this.preparation.gitlabClient,
            browserAvailable, runnerAbortController.signal, true);
          // Keep untrusted proposal text out of live Markdown, GitLab summaries and persistent task logs.
          let proposalOutput = "";
          const events = {
            onStdout: (line: string) => {
              if (!agyProposal) sink("stdout", line);
              else if (proposalOutput.length <= 32_768) proposalOutput += line.slice(0, 32_769);
            },
            onStderr: (line: string) => { if (!agyProposal) sink("stderr", line); },
          };
          const launchTask = executionTask;
          const { id, containerId: containerName, workspacePath, headSha } = launchTask;
          // The claim uses a fresh UUID for each Worker attempt. Only actual
          // prompt exits count, never the separate auth probe or launch intent.
          const onExit = (code: number) => {
            if (Number.isInteger(code) && code >= 0 && code <= 255 && !isRunnerInfrastructureExitCode(code)) {
              state.observedRun = observedRun("docker", id, runOwner, options.executionId ?? "");
            }
            return code;
          };
          const onLaunchError = (error: unknown): never => {
            if (error instanceof TaskExecutionUnconfirmedError) throw error;
            throw new ExecutionPreparationError("runner-start", error);
          };
          if (!containerName || reviewSnapshot) {
            const ownCredential = this.preparation.ownDockerDisposableCredential;
            const reserveCredential: ExecutePromptOptions["reserveDisposableCredential"] =
              ownCredential && options.agent === "codex" && injection.method === "oauth" && injection.hostDir
                ? (attemptId, engineId) => ownCredential({ credentialId: injection.credentialId, taskId: id, runOwner, attemptId, engineId })
                : undefined;
            const viewEvents = launchTask.trigger === "MR_REVIEW_VIEW" || launchTask.trigger === "MR_REVIEW_VIEW_COMPARE"
              ? reviewViewRunnerEvents(events) : undefined;
            try {
              const exit = await this.dockerTaskRuntime.startTask({
                task: launchTask, runOwner, options, events: viewEvents ?? events, reserveCredential, copilotResponses,
              }).then(onExit, onLaunchError);
              if (agyProposal && exit === 0) prepared.agyProposal = parseAgyPatch(proposalOutput, true);
              return exit;
            } finally {
              viewEvents?.flush();
            }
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
            containerName, bindEngineExec: coldReview, serverPublishedMr: dockerApprovedMr(launchTask),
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
              detachCaptureOnAbort: () => this.shuttingDown && !state.runnerCancellationObserved,
            } : {}),
            beforeRetainedDispatch: async ({ containerId, imageId, engine }) => {
              const current = await this.ensureTaskRunnableForRunner(launchTask, runOwner);
              return Boolean(workspacePath && headSha && current.containerId === containerName &&
                current.workspacePath === workspacePath && current.headSha === headSha &&
                await this.store.recordDockerRetainedExecution({ taskId: id, runOwner, containerName,
                  containerId, imageId, workspacePath, headSha, ...engine, ...(dockerApprovedMr(launchTask) && { serverPublishedMr: true }) }));
            },
          } }).then(onExit, onLaunchError);
        };

        /**
         * One agent run with the current `runnerOptions`, resuming
         * `resumeSessionId` when given. A failed resume with no outstanding execution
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

          // Pin the actual inherited prefix before the first stdout chunk. The
          // referenced plan may be older, or a different copy of this thread.
          if (runnerOptions.agent === "codex" && !executionTask.privateReviewQuestion) {
            const marker = await this.codexResumeUsageMarker(executionTask, runnerContextPreparation.contextReuse,
              runnerContextPreparation.resumeUsage, resumeSessionId).catch(() => undefined);
            await this.store.addLog(executionTask.id, "system", marker ??
              "无法核实本次 Codex 续跑的用量起点，沿用原上下文的计量记录，增量待复核。");
          }
          let resumeExitCode: number;
          try {
            resumeExitCode = await runAgent();
          } catch (error) {
            if (error instanceof TaskExecutionUnconfirmedError) throw error;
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

          runnerOptions = buildRunnerOptions(taskForRun());
          await this.persistPromptComposition(
            executionTask.id,
            lastPromptComposition,
            lastPromptBlockTexts,
            state.persistRedactor,
          );
          return { exitCode: await runAgent(runnerOptions, recordRunnerLog), resumed: false };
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
          if (exitCode !== 0) {
            // Parallel groups share the task's output tail. Use only this attempt's sanitized lines.
            const hint = extractRunnerFailureHint(logs.map(log => log.message), { reviewView: true });
            return { ok: false, reason: hint ?? `Runner exited with code ${exitCode}` };
          }
          const finalMessage = finalAssistantMessage(parseAgentTranscript(logs));
          return finalMessage ? { ok: true, finalMessage } : { ok: false, reason: "agent 没有给出最终消息" };
        };
        const failedRoundOutcome = (error: unknown): AgentRoundOutcome => ({
          ok: false,
          reason: this.redactorFor([...state.actorTokensForRedaction, ...state.credentialSecretsForRedaction]).redact(messageFromError(error)),
        });
        const runAgentHandler = admitted.agentHandler?.runAgent ? admitted.agentHandler : undefined;
        if (!runAgentHandler) {
          const mr = executionTask.mergeRequest;
          if (mr && isNativeDirectMr(executionTask)) {
            const checkout = executionTask.workspacePath;
            const before = checkout && await this.preparation.workspaceProvider?.readDockerHead?.(checkout).catch(() => undefined);
            prepared.dockerWrite = { checkout, before, actor: containerActorAuth.ok
              ? { id: containerActorAuth.actor.gitlabUserId, email: containerActorAuth.email } : undefined };
          }
          const run = await runResumable(
            () => executionTask,
            runnerContextPreparation.codexResumeSessionId,
            runnerContextPreparation.codexResumeSessionFilePath,
          );
          if (executionTask.trigger !== "CI_COMMITS" || !executionTask.mergeRequest) return run.exitCode;
          const refs = frozenRebaseRefs(executionTask);
          const { headSha, workspacePath } = executionTask;
          const workspace = this.preparation.workspaceProvider;
          if (!refs || !headSha || !workspacePath || !workspace?.readDockerHead) {
            throw new Error("无法核实提交整理候选和原始版本。");
          }
          // The CLI can retry local work only. Publication has a single entry point outside the container.
          let code = run.exitCode;
          for (let attempt = 0; code === 0; attempt++) {
            await stopIfCancelled();
            await drainRunnerLogs();
            const answer = finalAssistantMessage(parseAgentTranscript(await this.store.getLogs(executionTask.id)));
            if (/^无法安全整理提交[：:]/.test(answer?.trimStart() ?? "")) {
              throw new Error("无法安全整理提交: 任务拒绝了当前变更，未发布新提交。");
            }
            const head = await workspace.readDockerHead(workspacePath);
            if (head !== headSha) {
              prepared.dockerCommitsHead = head;
              break;
            }
            if (attempt >= 2) {
              throw new Error("无法安全整理提交: 源分支提交未变化，未发布新提交。");
            }
            const auth = await this.resolveActorWriteAuthForTask(executionTask);
            if (!auth.ok || !containerActorAuth.ok || auth.actor.gitlabUserId !== containerActorAuth.actor.gitlabUserId ||
                await this.readRebaseSource(executionTask, refs, auth.token, runnerAbortController.signal) !== headSha) {
              throw new Error("原任务的授权或源分支已变更，停止整理提交。");
            }
            await this.store.addLog(executionTask.id, "system", `本地仍是原提交，正在自动纠正提交整理结果（${attempt + 1}/2）。`);
            code = await runAgent({
              ...runnerOptions, continuation: undefined,
              prompt: runnerOptions.prompt + `\n\nThe local HEAD still points to ${headSha}. `
                + "Inspect the net change from the original merge-base, use git reset --soft on that base and rebuild the requested logical commits. "
                + "Do not discard unrelated work. Follow the original grouping, rebase, tree and message checks. Do NOT run git push.",
            });
          }
          return code;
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
          runRound: async ({ taskView, session, tokenPhase, parallel }) => {
            const options: BatchExecutionOptions = {
              ...buildRunnerOptions(taskView, session.kind === "resume" ? session.id : undefined),
              ...(session.kind === "fork" ? { continuation: { kind: "fork", id: session.id } } : {}),
              ...(parallel
                ? { executionId: parallel.executionId, abortSignal: AbortSignal.any([runnerAbortController.signal, parallel.signal]) }
                : {}),
            };
            await this.persistPromptComposition(executionTask.id, lastPromptComposition, lastPromptBlockTexts, state.persistRedactor);
            const held: Array<{ stream: AgentLog["stream"]; message: string }> = [];
            let exitCode: number | undefined;
            let runError: unknown;
            try {
              exitCode = await runAgent(options, (stream, message) => {
                held.push({ stream, message });
              });
            } catch (error) {
              runError = error;
            }
            // Synchronous from here to the last line: the round's output
            // lands in the log as one block, redacted like any runner
            // line. A fork's usage counts on from its parent's.
            const logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">> = [];
            state.reviewViewRoundLogs = logs;
            if (tokenPhase) recordRunnerLog("system", tokenUsagePhaseLog(tokenPhase));
            const forkFrame = session.kind === "fork"
              ? codexForkFrameForOutput(held.filter((line) => line.stream === "stdout").map((line) => line.message).join(""), session.id)
              : undefined;
            if (forkFrame) recordRunnerLog("stdout", forkFrame);
            for (const line of held) {
              recordRunnerLog(line.stream, line.message);
            }
            if (tokenPhase) recordRunnerLog("system", tokenUsagePhaseLog(undefined));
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
        };
        // M8d-3: the handler's state comes back from runAgent and goes on to its complete (it is not rewritten in place).
        const agentRun = await runAgentHandler.runAgent!(
          this.agentTaskContext(prepared.runnableTask, runOwner, runnerAbortController.signal),
          prepared.moduleState,
          rounds,
          this.preparation.taskHandlers!.ports,
        );
        prepared.moduleState = agentRun.state;
        // M8d-3: what the end-of-run promotion's `!batched` said before.
        finalPromotion = agentRun.finalPromotion;
        return agentRun.exitCode;
      })();
      void state.stopRunnerCancellationWatch?.();
      state.stopRunnerCancellationWatch = undefined;
      // A batched review view promoted each cold round's session as it went (it skips this one),
      // and a view going on to its comparison round promoted its own before.
      if (exitCode === 0 && finalPromotion !== "skip" && !sessionPromoted) {
        await this.promoteCodexSessionHistory(
          executionTask,
          recordRunnerLog,
          codexHistoryDir,
        );
      }
      await flushRunnerLogs();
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
   * 非 0 退出（取提示后抛错）、对比 / 变更须知 / 画像收集 / 审查视图的完成分派、issue、完成写回、SUPERSEDED / CANCELLED 分支、回写 GitLab。
   * 原来的 `return` 是提前结束完成段，含义不变；抛错由 processTaskOwned 的 catch（failRun）接住，与原来相同。
   */
  private async completeRun(state: TaskRunState, admitted: AdmittedTask, run: Pick<PreparedRun, "runnableTask" | "moduleState" | "agyProposal">, exitCode: number, runnerAbortController: AbortController): Promise<void> {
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
      const hint = extractRunnerFailureHint(runnerOutputTail, {
        redact, reviewView: task.trigger === "MR_REVIEW_VIEW" || task.trigger === "MR_REVIEW_VIEW_COMPARE",
      });
      if (!admitted.substrateReview) {
        state.executionFailure = dockerExitFailure(exitCode, runnerOutputTail, hint, isAgyIssuePlan(task));
        const { category } = state.executionFailure;
        if (isAgyPlanFailure(category)) throw new Error(agyPlanFailureMessages[category]);
      }
      throw new Error(`Runner exited with code ${exitCode}${hint ? `: ${hint}` : ""}`);
    }
    if (admitted.agentHandler) {
      const finalMessage = finalAssistantMessage(parseAgentTranscript(await this.store.getLogs(task.id)));
      await this.completeAgentTask(admitted.agentHandler, this.agentTaskContext(runnableTask, runOwner, runnerAbortController.signal), run.moduleState, finalMessage);
      return;
    }
    const completionStatus = "COMPLETED";
    if (runnableTask.mergeRequest && isMergeRequestPlanTask(runnableTask) && this.config.plannotatorExecutable) {
      if (run.agyProposal) {
        const content = JSON.stringify(run.agyProposal);
        if (state.persistRedactor.redact(content) !== content) throw new Error("AGY proposal contains credentials");
      }
      await this.publishMergeRequestPlanArtifact(runnableTask, runnerAbortController.signal, run.agyProposal);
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
        if (isIssuePlanTask(runnableTask) && (this.config.plannotatorExecutable || isAgyIssuePlan(runnableTask))) {
          const freshnessCheckedTask = await this.annotateStaleIssueContext(runnableTask, runOwner);
          if (!hasStaleIssueContextWarning(freshnessCheckedTask)) {
            await this.publishIssuePlanArtifact(freshnessCheckedTask, runOwner);
          }
        }
        await this.discardIssueWorkspaceBeforeWriteback(runnableTask, runOwner, runnerAbortController.signal);
      }
    }

    await this.ensureTaskRunnableForCompletion(runnableTask, runOwner);
    const check = fixPreviewCheck(this.config.mrFixPreviewChecks, runnableTask.project.id, runnableTask.mergeRequest?.iid);
    let confirmedPreviewHead: string | undefined;
    if (check && isApprovedMergeRequestPlanImplementationTask(runnableTask)) {
      const gitlab = this.preparation.gitlabClient;
      const mr = runnableTask.mergeRequest;
      const latest = await this.store.getTask(task.id);
      const publisher = latest && (isPinnedSubstrateReview(latest) || isAgyPatchTask(latest, "publish") || hasDockerMrPublication(latest)) ? latest : undefined;
      const sha = publisher ? publishedMr(publisher)?.headSha
        : runnableTask.workspacePath && await this.preparation.workspaceProvider?.readDockerHead?.(runnableTask.workspacePath);
      if (!mr || !sha || !runnableTask.headSha || !canReadFixPreview(gitlab)) {
        throw new Error("无法核对修复提交或读取预览证据。");
      }
      await this.store.addLog(task.id, "system", "正在核对修复提交、预览部署和 Playwright 复验结果。");
      // Docker stopped watching the runner on exit. A later cancellation should
      // interrupt the GitLab wait without invalidating the completed Docker exec.
      const wait = new AbortController();
      const stop = admitted.substrateReview ? undefined
        : this.startRunnerCancellationWatcher(task.id, runOwner, wait, () => undefined);
      const signal = AbortSignal.any([runnerAbortController.signal, wait.signal]);
      let attempt: FixPreviewAttempt | undefined;
      const proof = await verifyFixPreview(gitlab, {
        projectId: runnableTask.project.id, iid: mr.iid, sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch,
        taskId: task.id, before: runnableTask.headSha, sha, check,
        // The verifier checked the MR, the remote branch and a nonempty diff.
        // Docker's checkout alone cannot authorize a lifecycle change.
        onConfirmedPush: () => { confirmedPreviewHead = sha; },
        onAttempt: result => { attempt = result; },
      }, signal).catch(async error => {
        if (!signal.aborted && (publisher || (confirmedPreviewHead && attempt?.evidence.reason !== "binding_changed"))) {
          await this.advanceLifecycleHeadAfterPush(latest ?? runnableTask, confirmedPreviewHead);
        }
        // The publisher already read this SHA back from GitLab.
        // If GitLab drops out before the diff check, resume verification only.
        const retryReadback = latest && attempt?.evidence.reason === "evidence_missing" &&
          (hasDockerMrPublication(latest) || isAgyPatchTask(latest, "publish") ||
            (latest.agent === "codex" && isPinnedSubstrateReview(latest) && !savedRunnerRoute(latest)));
        if ((confirmedPreviewHead || retryReadback) && !signal.aborted && await this.store.setTaskPayloadKeyIfStatus({
          id: task.id, status: "RUNNING", liveRunOwner: runOwner, key: "fixPreviewRetry", value: { taskId: task.id, sha, ...attempt },
        })) {
          throw new Error(`修复已推送至 ${sha}。点击重跑仅复验该提交，不会再次推送。\n${previewFailureMessage(error)}`);
        }
        throw error;
      }).finally(stop);
      if (!await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: runOwner,
        key: "fixPreview", value: { ...proof, ...attempt } })) throw new Error("修复任务已结束，未记录预览结果。");
      await this.store.addLog(task.id, "system", previewSummary(task.id, { fixPreview: { ...proof, ...attempt } })!);
      await this.ensureTaskRunnableForCompletion(runnableTask, runOwner);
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
    await this.advanceLifecycleHeadAfterPush(reportableTask, confirmedPreviewHead);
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
   * 只读运行状态与准入结果；原来的 `return` 是提前结束 catch，含义不变。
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
    if (!admitted.substrateReview && (await this.dockerTaskRuntime.observeExecutionFailure({ task: currentTask, error })).status === "unconfirmed") {
      if (await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { errorMessage: message })) {
        await this.store.addLog(task.id, "system", message);
      }
      return;
    }
    if (admitted.substrateReview && this.shuttingDown && runnerAbortController.signal.aborted) {
      state.substrateRecovery = { shutdown: true, message: "Substrate Worker detached for shutdown" };
      return;
    }
    if ((admitted.substrateReview || isAgyPatchTask(task, "publish") || hasDockerMrPublication(currentTask) || hasIssuePublication(currentTask)) && error instanceof SubstratePublicationPending) {
      const key = "substratePublicationReconciliationAttempts";
      const value = (currentTask.payload as Record<string, unknown> | undefined)?.[key];
      const attempts = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
      if (attempts < 8 && await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: runOwner,
        key, value: attempts + 1 })) {
        state.substrateRecovery = { shutdown: false, message: hasDockerMrPublication(currentTask) || hasIssuePublication(currentTask) ? error.message : isAgyPatchTask(task, "publish")
          ? "AGY publication needs GitLab reconciliation" : "Substrate publication needs GitLab reconciliation", retryDelayMs: 30_000 };
        return;
      }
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
            if (!this.shuttingDown) await this.preparation.enqueueTask(task.id, { delayMs: STARTUP_CONFLICT_RETRY_MS });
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
    if (admitted.agentHandler && !admitted.agentHandler.reportsToGitLab) {
      // H5a: a module task that never reports to GitLab ends at its handler's fail, where its inline branch ended
      // (no status note, as before); the handler reads its own status from the message.
      const failed = await this.finalizeMergeRequestTask(currentTask, {
        status: "FAILED",
        completedAt: new Date().toISOString(),
        errorMessage: message,
      }, runOwner);
      if (failed.task) {
        this.agentSettledRuns.add(agentRunKey(task.id, runOwner));
        if (failed.task.status === "FAILED") await this.auditExecutionFailure(currentTask, state);
      }
      else await this.store.addLog(task.id, "system", `Task failure ignored because task is no longer running: ${message}`);
      return;
    }
    let policyFailure = error instanceof IssuePolicyError;
    if (currentTask?.issue && (state.preserveIssueWorkspaceOnFailure)) {
      await this.recordPreservedIssueWorkspace(currentTask);
    } else if (currentTask?.issue) {
      try {
        await this.discardIssueWorkspaceBeforeWriteback(currentTask, runOwner);
      } catch (cleanupError) {
        message = messageFromError(cleanupError);
        policyFailure = true;
      }
    }
    const status = policyFailure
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
    await this.auditExecutionFailure(failedTask, state);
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
   * 原来 finally 里有一处 `return`（Substrate 恢复时发现任务已不归本次运行）：finally 里的 return 会吞掉 try / catch 正在抛出的异常。
   * 搬进方法后这处 return 只能结束本方法，所以改为返回 true，由 processTaskOwned 的 finally 照旧 `return`，吞异常的效果不变；走完全程返回 false。
   */
  private async finalizeRun(
    state: TaskRunState,
    admitted: AdmittedTask,
    taskId: string,
    stopClaimHeartbeat: () => Promise<void>,
    finishedTask: Task,
    runStartedAt: number,
  ): Promise<boolean> {
    const { task, runOwner } = admitted;
    const { sweepAfterRun } = state;
    state.stopActorTokenWatch?.();
    // After startup, revocation remains idempotent even if cancellation
    // already revoked this execution's token.
    // A failed startup has not issued a token. In particular, a stale
    // claimant must not revoke a replacement worker's token for this Task.
    const revoke = (state.startupCompleted || state.issuedProxyToken) && { taskId };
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
      if (state.substrateRecovery) await drainStatusNoteWork(this.store, task.id);
    } finally {
      const watchStopped = state.stopRunnerCancellationWatch?.();
      const heartbeatStopped = stopClaimHeartbeat();
      await Promise.all([watchStopped, heartbeatStopped]);
    }
    await sweepAfterRun();
    if (state.substrateRecovery) {
      // All old RPCs, checkpoint/log writes, ticks and finally cleanup have
      // settled. Only this unique owner may now expose the task to recovery.
      const current = await this.store.getTask(task.id);
      if (!current || current.status !== "RUNNING" || current.runOwner !== runOwner) return true;
      const retryDelayMs = state.substrateRecovery.shutdown ? SUBSTRATE_DETACHED_RETRY_MS : state.substrateRecovery.retryDelayMs ?? SUBSTRATE_RECOVERY_RETRY_MS;
      await this.store.addLog(task.id, "system", state.substrateRecovery.message);
      const retained = await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        ...(state.substrateRecovery.shutdown && !admitted.substrateReview ? { status: "PENDING" as const } : {}),
        ...releaseProcessClaimPatch(),
        processAfter: state.substrateRecovery.shutdown ? undefined : new Date(Date.now() + retryDelayMs).toISOString(),
      });
      if (retained && !this.shuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: retryDelayMs });
    } else if (this.preparation.refreshCredentialQuota) {
      const credentialId = retainedCredentialIdForTask(finishedTask);
      if (credentialId) {
        void this.preparation.refreshCredentialQuota(credentialId, runStartedAt).catch((error: unknown) =>
          this.preparation.taskHandlers?.ports.log(`Task ${task.id}: credential quota refresh failed: ${messageFromError(error)}`));
      }
    }
    return false;
  }

  private async prepareDockerHandoff(admitted: AdmittedTask): Promise<boolean> {
    const { runningTask: task, runOwner } = admitted;
    const payload = task.payload as { mrWorkspaceMode?: "inherit" | "fresh"; approvedPlan?: { retryOfTaskId?: string } };
    const automatic = task.workerPhase === "EXECUTING";
    const saved = recoveryFor(task);
    if (!automatic && saved) {
      admitted.mrHandoff = saved;
      return true;
    }
    const previousId = automatic ? task.id : payload.mrWorkspaceMode && payload.approvedPlan?.retryOfTaskId;
    if (!previousId) return true;
    const source = automatic ? task : await this.store.getTask(previousId);
    if (!source || (!automatic && source.status !== "FAILED" && source.status !== "CANCELLED")) {
      throw new Error("无法确认原实施任务已停止。");
    }
    if (!automatic && beforeDockerMrDispatch(source)) {
      admitted.mrHandoff = { mode: "fresh", missing: payload.mrWorkspaceMode !== "fresh", automatic };
      return true;
    }
    const prior = verifyMrAttempt(source, task, this.config.workspaceRoot);
    const stopped = (source.payload as { mrStopped?: string }).mrStopped;
    const status = !prior ? "unknown" : prior.runOwner === stopped ? "stopped"
      : await this.dockerTaskRuntime.inspectMrExecution(prior).catch(() => "unknown");
    if (!prior || status !== "stopped") {
      const message = status === "running" ? "原 Docker 进程仍在运行，等待退出。" : "无法核实原 Docker 执行身份或停写状态，原工作区已保留。";
      if (await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { errorMessage: message }) && task.errorMessage !== message) {
        await this.store.addLog(task.id, "system", message);
      }
      return false;
    }
    admitted.retireMrContainer = prior.runOwner !== stopped;
    admitted.mrHandoff = { prior, automatic, mode: !automatic && payload.mrWorkspaceMode === "fresh" ? "fresh" : "inherit", missing: false };
    return true;
  }

  private async processTaskOwned(taskId: string, runnerAbortController: AbortController): Promise<void> {
    const admitted = await this.admitTask(taskId, runnerAbortController);
    if (!admitted) return;
    const { task, runningTask, runOwner } = admitted;
    const runStartedAt = Date.now();
    const state = createTaskRunState({
      persistRedactorFor: (extraSecrets) => this.persistRedactorFor(extraSecrets),
      addLog: (id, stream, message) => this.store.addLog(id, stream, message),
      sweepStoredTaskText: (id, sources, before) => this.sweepStoredTaskText(id, sources, before),
    }, task);
    const stopClaimHeartbeat = this.startProcessClaimHeartbeat(runningTask.id, runOwner);
    let workspaceExecutionStarted = false;
    let workspaceExecutionUnconfirmed = false;
    let activeRun: PreparedRun | undefined;
    try {
      if (!admitted.substrateReview && hasIssuePublication(runningTask)) {
        return await this.completeRun(state, admitted, { runnableTask: runningTask }, 0, runnerAbortController);
      }
      if (hasDockerMrPublication(runningTask)) {
        const runnableTask = await this.publishDockerImplementation(runningTask, runOwner, state, runnerAbortController.signal);
        return await this.completeRun(state, admitted, { runnableTask }, 0, runnerAbortController);
      }
      if (dockerApprovedMr(runningTask) && !admitted.substrateReview && !await this.prepareDockerHandoff(admitted)) return;
      const run = await this.prepareRun(state, admitted, runnerAbortController);
      if (!run) return;
      activeRun = run;
      workspaceExecutionStarted = Boolean(state.releaseDockerMrWorkspace);
      const exitCode = await this.executeRun(state, admitted, run, runnerAbortController).finally(async () => {
        await this.preparation.projectToolRuntime?.close(taskId, runOwner);
        if (!state.observedRun) return;
        // Losing a claim or a diagnostics write must not retry a successful
        // publication. Unknown evidence is rejected by strict acceptance.
        const current = await this.store.getTask(taskId).catch(() => undefined);
        if (current?.status !== "RUNNING" || current.runOwner !== runOwner) return;
        await this.auditLifecycle(current, "execution_receipt", state.observedRun.backend, state.observedRun.runId)
          .catch(() => undefined);
      });
      await this.closeRetainedCredential(state);
      const workspaceWriterExited = !state.releaseDockerMrWorkspace || state.dockerRetainedWorkspaceStopped || state.dockerWorkspaceExitProof === "confirmed";
      if (dockerApprovedMr(run.executionTask) && (state.dockerRetainedWorkspaceStopped || state.dockerWorkspaceExitProof === "confirmed")) {
        await this.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: runOwner, key: "mrStopped", value: runOwner });
      }
      if (exitCode === 0 && !admitted.substrateReview && dockerApprovedMr(run.executionTask)) {
        if (!workspaceWriterExited || state.observedRun?.backend !== "docker") throw new Error("无法确认 Docker 实施进程已经退出，已暂停发布。");
        run.runnableTask = await this.publishDockerImplementation(run.executionTask, runOwner, state, runnerAbortController.signal);
      }
      if (run.dockerWrite && run.executionTask.mergeRequest && !runnerAbortController.signal.aborted) {
        const { checkout, before, actor } = run.dockerWrite;
        const { iid, sourceBranch, targetBranch } = run.executionTask.mergeRequest;
        const headSha = workspaceWriterExited && state.observedRun?.backend === "docker" && checkout &&
          checkout === run.executionTask.workspacePath && before && before === run.executionTask.headSha
          ? await this.preparation.workspaceProvider?.readDockerHead?.(checkout).catch(() => undefined) : undefined;
        await recordTaskBranch(this.store, this.preparation.gitlabClient, run.executionTask, runOwner,
          { iid, sourceBranch, targetBranch, headSha: headSha ?? "" }, actor, runnerAbortController.signal);
      }
      if (exitCode === 0 && !admitted.substrateReview && task.trigger === "CI_COMMITS") {
        // Keep the MR writer fence through publication. No actor credential ever reaches the retained checkout.
        const workspace = this.preparation.workspaceProvider;
        const refs = frozenRebaseRefs(run.executionTask);
        const { workspacePath } = run.executionTask;
        if (!refs || !workspacePath || !run.dockerCommitsHead || !workspace?.exportDockerCommitsCandidate || !workspaceWriterExited) {
          throw new Error("无法确认提交整理的执行状态或候选版本，未发布提交。");
        }
        const candidate = await workspace.exportDockerCommitsCandidate(
          workspacePath, refs, run.dockerCommitsHead, commitsWithRebase(run.executionTask), runnerAbortController.signal);
        await this.publishRebaseCandidate(run.executionTask, runOwner, refs, candidate, state, runnerAbortController.signal);
        await this.store.addLog(task.id, "system", `已整理提交: 已发布并确认提交 ${candidate.candidateSha}`);
      }
      await this.completeRun(state, admitted, run, exitCode, runnerAbortController);
    } catch (error) {
      if (error instanceof ExecutionPreparationError) {
        state.executionFailure = error.failure;
        error = error.cause;
      }
      workspaceExecutionUnconfirmed = error instanceof TaskExecutionUnconfirmedError;
      await this.closeRetainedCredential(state).catch(() =>
        this.store.addLog(taskId, "system", "Retained Docker credential shutdown is unconfirmed").catch(() => undefined));
      if (task.trigger === "CI_COMMITS") {
        const latest = await this.store.getTask(task.id);
        if (latest && hasCommitsPublication(latest)) {
          // A failed completion write may have committed before its acknowledgement was lost.
          await this.reconcileCommitsPublication(latest, runOwner, runnerAbortController.signal);
          return;
        }
      }
      await this.failRun(state, admitted, error, runnerAbortController);
    } finally {
      await this.closeRetainedCredential(state).catch(() =>
        this.store.addLog(taskId, "system", "Retained Docker credential shutdown is unconfirmed").catch(() => undefined));
      const unconfirmed = !state.dockerRetainedWorkspaceStopped && (state.dockerWorkspaceExitProof === "unconfirmed" || workspaceExecutionUnconfirmed ||
        (workspaceExecutionStarted && !state.reviewViewSnapshot && runnerAbortController.signal.aborted && state.dockerWorkspaceExitProof !== "confirmed"));
      if (unconfirmed) state.releaseDockerMrWorkspace = undefined;
      if (!admitted.substrateReview && task.trigger === "SLASH_REVIEW" && task.agent === "codex") {
        await this.dockerTaskRuntime.releaseTerminalReviewReceipt(taskId, runOwner).catch(() => undefined);
      }
      // finalizeRun returns true where the original finally body returned early; returning here keeps that early
      // return discarding an exception still pending from the try or the catch, as it did inside the finally.
      const finishedTask = activeRun?.executionTask ?? activeRun?.runnableTask ?? task;
      const suppress = await this.finalizeRun(state, admitted, taskId, stopClaimHeartbeat, finishedTask, runStartedAt);
      if (runOwner.startsWith(LIMITED_RUN_PREFIX) && !unconfirmed) {
        await this.handoffProjectSlot(taskId, runOwner);
      }
      if (suppress) return;
    }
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
      runnerImageForAgent(this.config, task.agent, task),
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
    if (!this.shuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: step.delayMs });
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
  private async advanceLifecycleHeadAfterPush(task: Task, confirmedPreviewHead?: string): Promise<void> {
    if (!task.mergeRequest || !isMergeRequestWritingTask(task)) return;
    const publishedHead = isPinnedSubstrateReview(task) || isAgyPatchTask(task, "publish") || hasDockerMrPublication(task) || task.trigger === "CI_COMMITS"
      ? publishedMr(task)?.headSha ?? readPublishedRebase(task)?.candidateSha : confirmedPreviewHead;
    const getMergeRequest = this.preparation.gitlabClient?.getMergeRequest;
    if (!publishedHead && !getMergeRequest) return;
    try {
      // Publication already verified the branch. MR diff metadata can lag behind the push.
      const details = publishedHead ? undefined
        : await getMergeRequest!.call(this.preparation.gitlabClient, task.project.id, task.mergeRequest.iid);
      const pushedHead = publishedHead ?? details?.diff_refs?.head_sha ?? details?.sha;
      const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
      if (
        !pushedHead ||
        lifecycle?.status !== "OPEN" ||
        (task.generation !== undefined && lifecycle.generation !== task.generation)
      ) {
        return;
      }
      if (publishedHead && lifecycle.headSha && lifecycle.headSha !== task.headSha && lifecycle.headSha !== publishedHead) return;
      // Head change (head-change.ts): an automatic review still bound to the
      // pre-push head gives its slot to a review of the pushed head.
      await this.replaceAutomaticReviewAfterPush(task, lifecycle, pushedHead);
      const current = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
      if (!current || current.status !== "OPEN" || current.generation !== lifecycle.generation) return;
      if (current.headSha !== pushedHead) {
        const updated = await this.store.upsertMergeRequestLifecycle({
          projectId: task.project.id,
          mergeRequestIid: task.mergeRequest.iid,
          generation: current.generation,
          containerId: current.containerId,
          workspacePath: current.workspacePath,
          // A webhook may have advanced the same generation during verification.
          onlyIfHeadSha: lifecycle.headSha,
          headSha: pushedHead,
          status: "OPEN",
        });
        if (updated.status !== "OPEN" || updated.generation !== lifecycle.generation || updated.headSha !== pushedHead) return;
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
      onlyIfHeadSha: lifecycle.headSha,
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
    action: "container_started" | "task_superseded" | "phase_entered" | "runner_auth_checked" | "execution_receipt" | "execution_failure",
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

  private async auditExecutionFailure(task: Task, state: TaskRunState): Promise<void> {
    if (!state.executionFailure) return;
    const { stage, category, exitCode } = state.executionFailure;
    await this.auditLifecycle(task, "execution_failure", stage, exitCode ? `${category} (exit ${exitCode})` : category)
      .catch(() => undefined);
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

  private async preparePublishedReview(task: Task, signal: AbortSignal, reviewTaskId?: string): Promise<PublishedReviewEvidence | undefined> {
    const gitlab = this.preparation.gitlabClient;
    if (!gitlab?.getCurrentUser || !gitlab.getMergeRequest || !gitlab.getMergeRequestDiscussion) return;
    const { loadMrAskPublishedReview } = await import("./review-question/published-evidence.ts");
    const redactor = this.persistRedactorFor([]);
    return loadMrAskPublishedReview({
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
        throw new PublicQuestionAuthorizationUnavailable("GitLab 暂时无法读取已发布的评审意见", { cause: error });
      }
      throw error;
    });
  }

  private async prepareRunnerContextReuse(
    task: Task,
    runOwner: string,
  ): Promise<RunnerContextPreparation> {
    const reuse = runnerContextReuseFromPayload(task.payload);
    if (!reuse) {
      return { task };
    }
    const resolvedReuse: ResolvedRunnerContextReuse = {
      ...reuse,
      previous: await this.resolvePlanRevisionContext(reuse, task),
    };
    if (!reuse.inheritContext || !reuse.previous) {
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
        resumeUsage: nativeResume.resumeUsage,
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

  private async resolveNativeTaskContext(previous: PlanRevisionContext, task: Task): Promise<ResolvedPlanRevisionContext> {
    const mismatch = () => new Error("Substrate previous task context does not belong to this merge request");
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
    const recentLogs = (await this.store.getLogs(previousTask.id)).filter(log => !isCodexUsageLog(log)).slice(-8)
      .map((log) => ({ stream: log.stream, message: log.message, timestamp: log.timestamp }));
    return {
      ...textOnly,
      ...(recentLogs.length ? { recentLogs } : {}),
      ...(contextSnapshot ? { contextSnapshot } : {}),
    };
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
    if (substrateTextOnly) {
      if (!reuse.inheritContext) return undefined;
      if (task.trigger === "MR_FIX_PLAN" && reuse.target === "mr_fix_plan" && previous.source === "task" && !reuse.nativeResume) {
        return this.resolveNativeTaskContext(previous, task);
      }
      if ((previous.source !== "plan_artifact" && task.trigger !== "ISSUE_PLAN_REVISED") ||
          previous.sessionId || previous.staleLifecycleReference) {
        throw new Error("Substrate plan revision requires its pinned persisted source");
      }
      if (!reuse.nativeResume && isNativeIssuePlanText(task, reuse)) {
        return resolveAxIssuePlanText(this.store, task, previous, this.persistRedactorFor([]));
      }
      if (!isMergeRequestPlanTask(task) || reuse.target !== "mr_fix_plan" || previous.source !== "plan_artifact" || reuse.nativeResume) {
        throw new Error("Substrate plan revision requires a pinned MR plan artifact without native resume");
      }
      const backend = "Substrate";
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
      ? (await this.store.getLogs(previous.taskId)).filter(log => !isCodexUsageLog(log)).slice(-8).map((log) => ({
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

  private async codexResumeUsageMarker(
    task: Task, reuse: ResolvedRunnerContextReuse | undefined, totals: AgentTokenUsageTotals | undefined, source: string,
  ): Promise<string | undefined> {
    const provider = providerResolvedFromTask(task);
    const credentialId = provider?.credentialId;
    if (!totals || !credentialId || !reuse?.previous?.taskId || !this.store.hasCodexUsageReceipt) return;
    if (!await this.store.hasCodexUsageReceipt({ task, source, credentialId, gateway: provider?.gateway,
      target: reuse.target, boundTaskId: reuse.previous.taskId, totals })) return;
    return codexUsageBaselineLog(source, totals);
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
          resumeUsage: result.usage,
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
    // Merge into the current payload to retain results persisted during this run.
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
    if (this.shuttingDown) return Promise.resolve();
    const work = this.processReportRetryOwned(taskId, now);
    this.activeWork.add(work);
    const finished = () => { this.activeWork.delete(work); };
    void work.then(finished, finished);
    return work;
  }

  private async processReportRetryOwned(taskId: string, now: Date): Promise<void> {
    const task = await this.store.getTask(taskId);
    if (this.shuttingDown || !task || !this.reporter) {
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
    if (isRetiredTerminalTurnQuestion(task)) {
      await this.updateReportState(task, { reportStatus: "SUPPRESSED", nextReportAt: undefined,
        lastReportError: undefined, ...releaseProcessClaimPatch() });
      return;
    }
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
    // An old pending status-note update must pass the same publication and actor
    // checks as a new successful commits report before it can edit an MR note.
    if (!(claimedTask.trigger === "CI_COMMITS" && claimedTask.status === "COMPLETED") &&
        (terminalStatusNoteUpdate || isTerminalStatusNoteRetry(claimedTask, isReportableStatus))) {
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
    if (task.trigger === "CI_COMMITS" && !task.statusNoteId && task.statusNoteState && typeof reporter.recoverCommitsStatusNote === "function") {
      target = await ensureSingleStatusNote(task, this.store, reporter, signal);
    }
    if (publicMrQuestionFromTask(task) && !task.statusNoteId && task.statusNoteState === "RETRYABLE") {
      if (!await this.publicMrQuestionAuthorized(task, signal)) {
        throw new PublicationRefusedError("公开问答的 MR、评论或登录授权已变更");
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
    if (error instanceof PublicationRefusedError && !options.lastReportError &&
        isReportSuccessStatus(task.status) && publicMrQuestionFromTask(task) &&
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
      if (!this.shuttingDown) await this.preparation.enqueueReportRetry(task.id, delayMs);
    } catch (enqueueError) {
      // queue.close() can race an enqueue already in flight. Startup restores
      // RETRY_SCHEDULED from the database, including its original backoff.
      if (!this.shuttingDown) {
        await this.updateReportClaim(task, {
          reportStatus: "FAILED_FINAL",
          reportAttempts,
          nextReportAt: undefined,
          lastReportError: messageFromError(enqueueError),
          ...releaseProcessClaimPatch(),
        });
        return;
      }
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
    if (isPinnedSubstrateReview(task) || task.trigger === "CI_COMMITS") await waitForRunningStatusNote(task.id, this.store);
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
  ): () => Promise<void> {
    let pending: Promise<void> | undefined;
    const renewClaim = async (): Promise<void> => {
      try {
        await this.store.updateTaskIfStatusAndRunOwner(taskId, "RUNNING", runOwner, {
          runClaimUntil: new Date(Date.now() + PROCESS_TASK_CLAIM_TIMEOUT_MS).toISOString(),
        });
      } catch (error) {
        await this.store.addLog(
          taskId,
          "system",
          `Process claim heartbeat failed: ${messageFromError(error)}`,
        ).catch(() => undefined);
      }
    };
    const heartbeat = setInterval(() => {
      void renewClaim();
      return;
      // One renewal at a time, so stop() can wait for the last one.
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
        const sameOwner = latestTask?.status === "RUNNING" && latestTask.runOwner === runOwner &&
          !(privateQuestion && latestTask.runClaimUntil && Date.parse(latestTask.runClaimUntil) <= Date.now());
        if (sameOwner) {
          return;
        }
        cancelling = true;
        const reason = !latestTask
          ? "task no longer exists"
          : latestTask.status !== "RUNNING"
            ? `task is ${latestTask.status}`
            : "process claim owner changed";
        onCancel();
        abortController.abort();
        await this.store.addLog(taskId, "system", `Runner cancellation requested: ${reason}`).catch(() => undefined);
      } catch (error) {
        await this.store.addLog(
          taskId,
          "system",
          privateQuestion ? "Private question cancellation watcher failed" : `Runner cancellation watcher failed: ${messageFromError(error)}`,
        ).catch(() => undefined);
      } finally {
        cancelling = false;
      }
    };
    const check = () => {
      // One check at a time, so stop() can wait for the last one.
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
    if (latestTask.trigger === "CI_COMMITS" && latestTask.status === "COMPLETED" && !isDueReportSend(latestTask, now)) return;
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

  private async withReportWritebackTimeout(write: (signal: AbortSignal) => Promise<void> | undefined): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      const writing = write(controller.signal) ?? Promise.resolve();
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
      if (!this.shuttingDown) await this.preparation.enqueueReportRetry(task.id, REPORT_RETRY_CLAIM_TIMEOUT_MS);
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
      if (!this.shuttingDown) await this.preparation.enqueueReportRetry(task.id, REPORT_RETRY_CLAIM_TIMEOUT_MS);
      return true;
    } catch (error) {
      if (this.shuttingDown) return true;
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
      if (!this.shuttingDown) await this.preparation.enqueueReportRetry(task.id, delayMs);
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

  private async publishIssuePlanArtifact(task: Task, runOwner: string): Promise<void> {
    const executable = this.config.plannotatorExecutable;
    const readOnly = isAgyIssuePlan(task);
    if (!task.issue) {
      return;
    }
    // Task recovery may resume after publication: keep the original link.
    const existing = isPinnedSubstrateReview(task)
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
    validatePublicPlanUrl(publicSourceUrl);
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
    const archiveUrl = buildPlanArchiveUrl(this.config.publicBaseUrl, artifactId);
    const artifact = await this.store.createIssuePlanArtifact({
      id: artifactId,
      taskId: task.id,
      projectId: task.project.id,
      issueIid: task.issue.iid,
      planHash: hash,
      sourcePath: source.sourcePath,
      sourceTokenHash: hashArtifactAccessToken(token),
      publicSourceUrl,
      plannotatorUrl: readOnly ? archiveUrl : publicSourceUrl,
      plannotatorJson: readOnly ? { readOnly: true } : { pending: true },
    }, runOwner);
    if (!artifact) {
      // The fresh UUID directory was never published. Leave all existing archives untouched.
      await rm(path.dirname(source.sourcePath), { recursive: true, force: true });
      throw new Error("Task no longer has a live worker claim for Issue plan publication");
    }
    if (readOnly || !executable) {
      await this.store.addLog(task.id, "system", `Plan archive ready: ${archiveUrl} (plan hash ${hash})`);
      return;
    }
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

  private async publishMergeRequestPlanArtifact(task: Task, signal: AbortSignal, replacement?: PreparedRun["agyProposal"]): Promise<void> {
    const executable = this.config.plannotatorExecutable;
    if (!task.mergeRequest || !task.headSha || !executable) {
      return;
    }
    // Task recovery can resume after publication but before Task finalization.
    // Reuse even a superseded artifact so an older task cannot publish again
    // and supersede the current approval target.
    const existing = isPinnedSubstrateReview(task) || isAgyPatchTask(task, "plan")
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
    validatePublicPlanUrl(publicSourceUrl);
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
    let verifiedPlan: string | undefined;
    if (isAgyPatchTask(task, "plan")) {
      const scope = requireAgyPatchTask(this.config, task, "plan");
      const workspace = this.preparation.workspaceProvider;
      if (!task.runOwner || !workspace?.prepareVerifiedImplementationReference) throw new Error("AGY proposal verification is unavailable");
      if (!replacement) throw new Error("Missing AGY proposal");
      verifiedPlan = await withAgyPatchTree(replacement, scope.baseSha,
        path => workspace.prepareVerifiedImplementationReference!(path, scope), signal,
        async ({ candidateTree }) => renderAgyPatchPlan(task, replacement, candidateTree));
      await this.ensureTaskRunnableForCompletion(task, task.runOwner);
    }
    const source = await writePlanArtifactSource({ config: this.config, task, artifactId, logs, verifiedPlan });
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
    if (verifiedPlan && replacement) {
      await this.store.addLog(task.id, "stdout", JSON.stringify({ type: "item.completed", item: {
        type: "agent_message", id: `agy-preview-${task.id}`,
        text: "AGY 单行候选 `" + replacement.path + ":" + replacement.line + "`，计划 `" + hash + "`。请在计划归档中核对完整差异。",
      } }));
    }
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

  private async finalizeIssueImplementation(task: Task, runOwner: string, signal: AbortSignal): Promise<void> {
    if (!task.issue || !task.workspacePath) {
      throw new IssuePolicyError("issue implementation requires issue workspace metadata");
    }
    const artifact = isApprovedIssueImplementationTask(task) ? await requireApprovedIssuePlanArtifact(this.store, task) : undefined;
    const provider = this.preparation.workspaceProvider as Partial<WorkerWorkspaceProvider> | undefined;
    if (!provider?.commitAndPushIssueBranch) {
      throw new IssuePolicyError("issue workspace policy hooks are required");
    }
    const branchName = approvedIssueBranchName(task);
    const targetBranch = task.project.defaultBranch ?? this.config.defaultBranch;
    const actorAuth = await this.resolveFinalActorWriteAuthForTask(task, true);
    // The auth resolution above may have slept through a 30s retry window; the
    // task can be cancelled (or reclaimed) meanwhile. Re-check before the first
    // irreversible write so a cancelled task never pushes or opens an MR.
    await this.ensureTaskStillRunning(task.id, "Task cancelled before issue implementation writeback", runOwner);
    const commitInput = {
      project: task.project,
      issue: task.issue,
      workspacePath: task.workspacePath,
      branchName,
      message: approvedIssueCommitSubject(task),
      body: issueImplementationCommitBody(task, artifact, ISSUE_PLANNED_IMPLEMENTATION_LABELS),
      // OAuth Git-over-HTTPS requires the literal username "oauth2"; using the
      // actor's GitLab username fails when their account has 2FA enabled.
      ...(actorAuth.ok ? { auth: { token: actorAuth.token, username: "oauth2" } } : {}),
    };
    const draftClient = actorAuth.ok
      ? new GitLabClient({ baseUrl: this.config.gitlabUrl, token: actorAuth.token, authType: "bearer" })
      : this.preparation.gitlabClient;
    if (!draftClient) throw new IssuePolicyError("GitLab Draft MR client is unavailable");
    let draft: GitLabCreatedMergeRequest;
    let commit: { branchName: string; headSha: string };
    if (artifact) {
      const readHead = draftClient.getBranchHeadSha?.bind(draftClient);
      const findDraft = draftClient.findIssueImplementationMergeRequest?.bind(draftClient);
      if (!readHead || !findDraft) throw new IssuePolicyError("GitLab Issue publication readback is unavailable");
      const archiveApproval = !this.preparation.userAuth && !gitlabUserAuthConfigured(this.config) && task.approvalActor?.gitlabUserId === undefined
        ? dockerArchiveApproval(task) : undefined;
      const branch = await publishDockerIssueBranch(task, runOwner, this.store, targetBranch, commitInput,
        provider.commitAndPushIssueBranch.bind(provider), readHead, signal, archiveApproval);
      commit = branch;
      draft = await publishIssueDraft(task, runOwner, artifact, branch, {
        store: this.store, findDraft, createDraft: request => draftClient.createDraftMergeRequest(request),
        reviewers: current => this.issueImplementationReviewerIds(current),
        annotationUrl: plan => planReviewUrl(plan, this.config.publicBaseUrl),
      }, signal, async () => {
        if (await readHead(task.project.id, targetBranch, signal) !== task.headSha) {
          throw new IssuePolicyError("Issue default branch changed before Draft MR creation");
        }
      });
    } else {
      commit = await provider.commitAndPushIssueBranch(commitInput);
      const reviewerIds = await this.issueImplementationReviewerIds(task);
      draft = await draftClient.createDraftMergeRequest({
        projectId: task.project.id, sourceBranch: commit.branchName, targetBranch,
        title: `Draft: ${task.issue.title ?? `Resolve issue #${task.issue.iid}`}`,
        description: issueImplementationDraftDescription(task, undefined, ISSUE_PLANNED_IMPLEMENTATION_LABELS),
        removeSourceBranch: true, ...(reviewerIds ? { reviewerIds } : {}),
      });
      if (!draft) throw new IssuePolicyError("GitLab Draft MR client did not return a merge request");
    }
    await recordTaskBranch(this.store, this.preparation.gitlabClient, task, runOwner,
      { iid: draft.iid, sourceBranch: commit.branchName, targetBranch, headSha: commit.headSha },
      actorAuth.ok ? { id: actorAuth.actor.gitlabUserId, email: actorAuth.email } : undefined);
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
    try {
      const changes = await this.dockerTaskRuntime.observeIssuePlanWorkspace({
        task, runOwner, workspacePath: task.workspacePath, preparedHeadSha: task.headSha,
        redactorFor: (secrets) => this.persistRedactorFor(secrets), signal,
      });
      if (!changes || !hasWorkspaceChanges(changes)) {
        return;
      }
      await this.store.addLog(task.id, "system", formatIssuePlanWorkspaceChangesLog(changes));
    } catch (error) {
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

  private async discardIssueWorkspaceBeforeWriteback(task: Task, runOwner: string, signal?: AbortSignal): Promise<void> {
    if (!task.issue || !task.workspacePath) {
      return;
    }
    await this.dockerTaskRuntime.discardIssueWorkspace({
      task, runOwner, workspacePath: task.workspacePath,
      redactorFor: (secrets) => this.persistRedactorFor(secrets), signal,
    });
  }

  private async agentReportLogs(task: Task): Promise<AgentLog[]> {
    const payload = task.payload as Record<string, unknown> | undefined;
    const checkpoint = task.runnerExecution as (NonNullable<Task["runnerExecution"]> & { controlledRuntime?: unknown }) | undefined;
    if (!checkpoint?.controlledRuntime && !payload?.runnerControlledStop && !payload?.runnerControlledBackend) {
      if (canUseRetainedDockerReviewTranscript(task)) {
        const recovered = await this.store.getRetainedDockerReviewReportLogs?.(task);
        if (recovered) {
          const usageLogs = (await this.store.getLogs(task.id)).filter(isCodexUsageLog);
          return [...usageLogs, ...recovered];
        }
      }
      return this.store.getLogs(task.id);
    }
    throw new Error("Controlled AX reports are no longer supported");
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

  private async verifyNativeReviewLifecycle(
    task: Task, runOwner: string, prior: MergeRequestLifecycle | undefined, sourceBranch: string | undefined, signal: AbortSignal,
  ): Promise<boolean> {
    const { mergeRequest, generation, headSha } = task;
    if (!mergeRequest || !headSha || !generation || (!prior && generation !== 1)) return false;
    if (prior) {
      if (!sourceBranch || sourceBranch !== mergeRequest.sourceBranch || prior.status !== "OPEN" || prior.generation !== generation ||
          (prior.activeHeadSha && prior.activeHeadSha !== headSha) ||
          (prior.pendingHeadSha && prior.pendingHeadSha !== headSha)) return false;
      // Diff metadata can lag a push. A delayed /review must not roll a
      // confirmed publication back, even if the stale MR diff still matches.
      const remote = await this.preparation.gitlabClient?.getBranchHeadSha?.(
        task.project.id, sourceBranch, signal,
      ).catch(() => undefined);
      if (remote !== headSha) return false;
      signal.throwIfAborted();
      await this.ensureTaskRunnableForRunner(task, runOwner);
    }
    const lifecycle = await this.store.upsertMergeRequestLifecycle({
      projectId: task.project.id, mergeRequestIid: mergeRequest.iid, generation, headSha, status: "OPEN",
      containerId: prior?.containerId ?? "", workspacePath: prior?.workspacePath ?? "",
      ...(prior ? { onlyIfHeadSha: prior.headSha ?? null } : { onlyIfMissing: true }),
    });
    return lifecycle.status === "OPEN" && lifecycle.generation === generation && lifecycle.headSha === headSha;
  }

  /**
   * A review has its Docker workspace or Substrate Worker: each module's onReviewStarted, not awaited — the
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
    const publicQuestion = publicMrQuestionFromTask(task);
    if (publicQuestion && !await this.publicMrQuestionAuthorized(task, signal)) {
      throw new PublicationRefusedError("公开问答的 MR、评论或登录授权已变更");
    }
    const baselineLogs = await this.tokenUsageBaselineLogs(task);
    const reviewViewUrl = hooks?.entryLink?.url;
    const preview = isApprovedMergeRequestPlanImplementationTask(task) && previewSummary(task.id, task.payload);
    const footerLines = preview ? [...(hooks?.summaryLines ?? []), preview] : hooks?.summaryLines;
    // The modules' writeback hooks decided before the window which findings stay off GitLab and which lines end
    // the summary (the project profile's output filter and upstream impact line, 1.2 P3-1).
    const options = {
      ...(baselineLogs.length > 0 ? { baselineLogs } : {}),
      ...(reviewViewUrl ? { reviewViewUrl } : {}),
      ...(reviewViewUrl && hooks?.entryLink?.deferred ? { reviewViewDeferred: true } : {}),
      ...(hooks?.dropCommentIndexes?.length ? { hiddenFindingIndexes: hooks.dropCommentIndexes } : {}),
      ...(footerLines?.length ? { footerLines } : {}),
    };
    let target = task;
    if (task.trigger === "CI_COMMITS" && !task.statusNoteId && typeof this.reporter?.recoverCommitsStatusNote === "function") {
      target = await ensureSingleStatusNote(task, this.store, this.reporter, signal);
    }
    if (publicQuestion && this.reporter) {
      const fingerprint = publicMrQuestionEvidenceHash(task);
      if (!fingerprint) throw new PublicationRefusedError("公开问答缺少原始评审意见绑定");
      const published = await this.preparePublishedReview(task, signal, publicQuestion.reviewTaskId);
      if (published?.fingerprint !== fingerprint) {
        throw new PublicationRefusedError("公开问答引用的评审意见或答复已变更或删除");
      }
      if (!task.statusNoteId) {
        target = await ensurePublicQuestionStatusNote(task, this.store, this.reporter, signal);
        const currentEvidence = await this.preparePublishedReview(target, signal, publicQuestion.reviewTaskId);
        if (currentEvidence?.fingerprint !== fingerprint) {
          throw new PublicationRefusedError("公开问答引用的评审意见或答复已变更或删除");
        }
      }
      if (!await this.publicMrQuestionAuthorized(target, signal)) {
        throw new PublicationRefusedError("公开问答的 MR、评论或登录授权已变更");
      }
      const latest = await this.store.getTask(task.id);
      signal.throwIfAborted();
      if (!latest || latest.status !== task.status || latest.reportStatus !== "SENDING" ||
          latest.nextReportAt !== task.nextReportAt || latest.statusNoteId !== target.statusNoteId ||
          latest.headSha !== task.headSha || latest.generation !== task.generation ||
          publicMrQuestionEvidenceHash(latest) !== fingerprint) {
        throw new PublicationRefusedError("公开问答在回写前失去了原始任务或评论绑定");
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
    admittedCredential?: AdmittedCredential,
    onRetainedCredential?: (close: () => Promise<void>) => void,
  ): Promise<Task> {
    // Automatic plans are admitted without an actor. Backfilling the webhook
    // user here would change whose credentials a retry can resolve.
    if (!task.triggerActor && !(task.trigger === "MR_FIX_PLAN" && autoFixFromTaskPayload(task.payload))) {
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
    let identity = resolveTaskGitIdentity(task, { name: this.config.agentGitUserName, email: this.config.agentGitUserEmail });
    if (isApprovedMergeRequestPlanImplementationTask(task)) {
      await this.ensureApprovedMergeRequestPlanFresh(task, runOwner);
      await loadSubstrateApprovedImplementation(this.store, task.id, runOwner);
      // The webhook may omit the email. Git hooks and the local commit must see the same approved identity.
      const auth = await this.resolveFinalActorWriteAuthForTask(task);
      if (!auth.ok) throw new Error("无法确认原批准人的 GitLab 授权。");
      identity = { name: auth.name, email: auth.email, actor: auth.actor, source: "approval" };
    }
    await this.store.addLog(task.id, "system", "Preparing merge request workspace");
    if (!task.mergeRequest) throw new Error("WorkspaceProvider is required to prepare merge request tasks");
    const preparedWorkspace = await this.dockerTaskRuntime.prepareMergeRequestWorkspace({
      task: { ...task, mergeRequest: task.mergeRequest }, runOwner, identity,
    }).catch(error => { throw new ExecutionPreparationError("checkout", error); });
    if (task.trigger === "CI_COMMITS" && (!frozenRebaseRefs(task) || task.headSha !== preparedWorkspace.headSha)) {
      throw new Error("无法确认提交整理任务的原始分支版本，请在当前 MR 重新发送 /ci-commits。");
    }
    const recovery = recoveryFor(task);
    if (recovery?.mode === "inherit" && recovery.prior && task.headSha === preparedWorkspace.headSha) {
      const workspace = this.preparation.workspaceProvider;
      if (!workspace.restoreMrChanges || await workspace.restoreMrChanges(
        recovery.prior.workspacePath, preparedWorkspace.workspacePath, preparedWorkspace.headSha) !== "inherit") {
        throw new Error("继承期间原工作区发生变化，已停止执行。");
      }
      await this.store.addLog(task.id, "system", "已核对原工作区的暂存、未暂存和未跟踪文件，使用新会话继续。");
    }
    await this.seedCodegraphIndex(task, preparedWorkspace.workspacePath);
    const reviewNote = task.rerunReason === GITLAB_REVIEW_NOTE_RERUN_REASON;
    if (task.headSha && task.headSha !== preparedWorkspace.headSha && (reviewNote || isNoPlanTask(task) || isApprovedMergeRequestPlanImplementationTask(task))) {
      const reason = reviewNote ? "Merge request head changed after the GitLab review note was verified"
        : isApprovedMergeRequestPlanImplementationTask(task) ? "MR 源提交已变化，请重新核对修复计划。"
        : "MR 源提交已变化，未执行直接写入。请核对当前版本后重新发送 --no-plan 命令。";
      await this.cancelRunningTask(task.id, reason, runOwner);
      throw new Error(reason);
    }
    const headSha = task.headSha ?? preparedWorkspace.headSha;
    // A native MR can open the lifecycle with an empty Docker container ID.
    const containerName = task.containerId || mergeRequestContainerName(task);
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
      const dockerGeminiReview = usesDockerGeminiReview(this.config, task);
      const resolveInjection = (credentialId: string | undefined) => resolveCredentialInjection({
        config: this.config,
        agent: task.agent,
        credentialId,
        codexApiKeyGateway: true,
        codexNativeOAuthGateway,
        claudeApiKeyGateway: true,
        dockerGeminiReview,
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
      const usesGeminiGateway = dockerGeminiReview && createInjection?.method === "apikey";
      const ensuredInjection = await this.requireInjection(task.id, createInjection, usesCodexGateway || usesClaudeGateway || usesGeminiGateway ? "custom" : undefined);
      const gatewayHistory = usesCodexGateway
        ? await this.preparation.codexGatewayHistory?.prepare(ensuredInjection.credentialId, { taskId: task.id }) : undefined;
      const historyMount = gatewayHistory && codexGatewayHistoryMount(this.config, gatewayHistory.sessionsHostPath);
      const createCredentialInjection = { hostDir: ensuredInjection.hostDir };
      const labels = buildRetainedContainerLabels({
        projectId: task.project.id,
        mergeRequestIid: mergeRequest.iid,
        generation: task.generation,
        workspacePath: preparedWorkspace.workspacePath,
        runnerImage: runnerImageForAgent(this.config, task.agent, task),
        // 此处早于盖印块，只能读预解析（创建时）或 RUNNING 恢复路径上已有的盖印值。
        credentialId: createCredentialId,
      });
      if (usesCodexGateway) labels[CODEX_GATEWAY_HISTORY_LABEL] = "true";
      // A commits candidate must not inherit Git tools or glab state from a
      // token-bearing exec. Previously the two creation environments differed.
      labels["ci-agent.git-auth"] = task.trigger === "CI_COMMITS" || isApprovedMergeRequestPlanImplementationTask(task) ? "none" : "exec";
      // The gate ran before workspace preparation. Revalidate its exact
      // binding immediately before Docker can create/start a retained
      // container; an unbind or disable during preparation must fail closed.
      await this.assertCredentialResolutionStillUsable(task, credential);
      const options = {
        containerName,
        agent: task.agent,
        runnerImage: runnerImageForAgent(this.config, task.agent, task),
        workspaceHostPath: preparedWorkspace.workspacePath,
        workspaceContainerPath: workspaceContainerPathForTask(task),
        labels,
        env: {
          ...runnerEnvForTask(task, this.config, ensuredInjection),
          ...EMPTY_GITLAB_TOKEN_ENV,
          ...(historyMount ? { CODEX_HOME: path.posix.dirname(historyMount.destination) } : {}),
        },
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
      const closeCredential = await this.dockerTaskRuntime.prepareRetainedWorkspace(options, reserveCredential, task.project.id)
        .catch(error => { throw new ExecutionPreparationError("runner-start", error); });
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
   * has to `sync` it instead of building one from scratch. Never fails the task.
   */
  private async seedCodegraphIndex(task: Task, workspacePath: string): Promise<void> {
    if (this.config.codegraphInitEnabled === false || !this.config.workspaceRoot) return;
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
    }).catch(error => { throw new ExecutionPreparationError("checkout", error); });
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
    }).catch(error => { throw new ExecutionPreparationError("runner-start", error); });
    if (exitCode === undefined) return;
    const elapsed = `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
    if (exitCode !== 0) {
      const failureKind = isRunnerInfrastructureExitCode(exitCode) ? "preflight" : "auth check";
      await this.auditLifecycle(task, "runner_auth_checked", "failed", `${task.agent} ${failureKind} 退出码 ${exitCode}（${elapsed}）`);
      throw new ExecutionPreparationError("runner-start", new Error(`${task.agent} ${failureKind} failed with exit code ${exitCode}`),
        exitCode, isRunnerInfrastructureExitCode(exitCode) ? undefined : "auth");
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

  private async loadPublicAskContext(task: Task, runOwner: string, signal: AbortSignal): Promise<string> {
    const client = this.preparation.gitlabClient;
    if (!task.mergeRequest || !client?.getMergeRequest || !client.listMergeRequestDiffVersions || !client.getMergeRequestDiffVersion) {
      throw new PublicationRefusedError("/ask 缺少固定的 MR 差异读取入口");
    }
    const { loadReviewQuestionContext } = await import("./review-question-context.ts");
    return loadReviewQuestionContext({
      task, signal,
      gitlab: {
        getMergeRequest: client.getMergeRequest.bind(client),
        listMergeRequestDiffVersions: client.listMergeRequestDiffVersions.bind(client),
        getMergeRequestDiffVersion: client.getMergeRequestDiffVersion.bind(client),
      },
      stillCurrent: () => this.publicAskScopeCurrent(task, runOwner),
    });
  }

  private async publicAskScopeCurrent(task: Task, runOwner: string): Promise<boolean> {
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
    const pin = publicMrQuestionFromTask(current);
    if (!pin) return !publicMrQuestionFromTask(task);
    const original = publicMrQuestionFromTask(task);
    if (!original || JSON.stringify(pin) !== JSON.stringify(original)) return false;
    return this.publicMrQuestionAuthorized(current);
  }

  private async publicMrQuestionAuthorized(task: Task, signal?: AbortSignal): Promise<boolean> {
    const pin = publicMrQuestionFromTask(task);
    const iid = task.mergeRequest?.iid;
    if (!pin || !iid) return false;
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, iid);
    if (lifecycle?.status !== "OPEN" || lifecycle.generation !== task.generation || lifecycle.headSha !== task.headSha) return false;
    const credential = await this.store.getCredential(pin.credentialId);
    const user = await this.preparation.userAuth?.authenticateUserId(pin.gitlabUserId).catch(error => {
      if (error instanceof GitLabUserAuthUnavailableError) {
        throw new PublicQuestionAuthorizationUnavailable("GitLab temporarily unavailable while authorizing the public question", { cause: error });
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
        throw new PublicQuestionAuthorizationUnavailable("GitLab temporarily unavailable while authorizing the public question", { cause: error });
      }
      throw error;
    });
    readSignal.throwIfAborted();
    return access >= REPORTER_ACCESS && live?.state === "opened" && live.iid === iid && live.project_id === task.project.id &&
      live.sha === task.headSha && String(note?.id) === String(pin.noteId) && note?.author?.id === pin.gitlabUserId &&
      matchesPublicMrQuestionCommand(note.body, task.command) &&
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
    const dockerAsk = !latestTask.privateReviewQuestion &&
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
      if (terminal && runOwner && task.trigger === "SLASH_REVIEW" && task.agent === "codex") {
        await this.dockerTaskRuntime.releaseTerminalReviewReceipt(finalized.task.id, runOwner).catch(() => undefined);
      }
    }
    return finalized;
  }

  private async publishRebaseCandidate(task: Task, runOwner: string, refs: FrozenRebaseRefs,
    candidate: import("./runtime/substrate/git-candidate.ts").SubstrateGitCandidate, state: TaskRunState, signal: AbortSignal) {
    const workspace = this.preparation.workspaceProvider;
    if (!workspace?.prepareVerifiedRebaseReferences || !workspace.publishVerifiedRebase) {
      throw new Error("Verified Git publisher is unavailable");
    }
    await publishVerifiedRebaseCandidate(task, runOwner, candidate, {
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
  }

  /** A durable candidate permanently closes the execution path, even when the push acknowledgement was lost. */
  private async reconcileCommitsPublication(task: Task, runOwner: string, signal: AbortSignal): Promise<void> {
    const queueConfirmedReport = async (completed: Task) => {
      if (completed.reportStatus !== "PENDING") return;
      await this.advanceLifecycleHeadAfterPush(completed);
      // No inline report follows recovery. Let the periodic sweep take over if enqueue fails.
      const released = await this.store.updateTaskIfStatusAndRunOwner(completed.id, "COMPLETED", runOwner, releaseProcessClaimPatch());
      if (released?.reportStatus !== "PENDING") return;
      try {
        await this.preparation.enqueueReportRetry?.(completed.id, 0);
      } catch {
        await this.store.addLog(completed.id, "system", "提交整理回执未能入队，等待下一轮恢复。").catch(() => undefined);
      }
    };
    if (task.status === "COMPLETED") return queueConfirmedReport(task);
    if (task.status !== "RUNNING" || task.runOwner !== runOwner || signal.aborted || !task.mergeRequest) return;
    const publication = readCommitsPublication(task);
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    let confirmed = false;
    if (publication && lifecycle?.status === "OPEN" && lifecycle.generation === publication.generation &&
        (!lifecycle.headSha || lifecycle.headSha === publication.sourceSha || lifecycle.headSha === publication.candidateSha)) {
      const auth = await this.resolveActorWriteAuthForTask(task);
      if (auth.ok && auth.token) {
        try {
          confirmed = await this.readRebaseSource(task, publication, auth.token, signal) === publication.candidateSha;
        } catch (error) {
          // A transient read error leaves RUNNING for another read-only reconciliation.
          if (!(error instanceof PublicationRefusedError) && classifyGitLabReportError(error).retryable) throw error;
        }
      }
    }
    if (signal.aborted) return;
    if (confirmed && publication && !await this.store.setTaskPayloadKeyIfStatus({
      id: task.id, status: "RUNNING", liveRunOwner: runOwner, key: publication.key,
      value: { ...publication.intent, published: true },
    })) return;
    const result = await this.finalizeStandaloneMergeRequestFixTask(task, {
      completedAt: new Date().toISOString(),
      ...(confirmed ? { status: "COMPLETED" } : { status: "FAILED",
        errorMessage: "无法确认原任务的提交整理结果，未重复推送。请核对原授权、MR 和源分支提交。" }),
    }, runOwner);
    if (!result.task || !result.shouldReport) return;
    const latest = await this.store.getTask(task.id);
    if (latest?.status === "COMPLETED") return queueConfirmedReport(latest);
    await this.preparation.enqueueReportRetry?.(task.id, 0).catch(() => undefined);
  }

  private async readRebaseSource(task: Task, scope: FrozenRebaseRefs, token: string, signal?: AbortSignal) {
    const { iid } = task.mergeRequest!;
    const gitlab = new GitLabClient({ baseUrl: this.config.gitlabUrl, token, authType: "bearer" });
    const mr = await gitlab.getMergeRequest(scope.targetProject.id, iid, signal);
    if (mr.state !== "opened" || mr.iid !== iid || mr.source_project_id !== scope.sourceProject.id ||
        mr.target_project_id !== scope.targetProject.id || mr.source_branch !== scope.sourceBranch ||
        mr.target_branch !== scope.targetBranch) {
      throw new PublicationRefusedError("The rebase merge request or its branches changed");
    }
    if (task.trigger === "CI_COMMITS") {
      const projects = scope.sourceProject.id === scope.targetProject.id
        ? [scope.sourceProject] : [scope.sourceProject, scope.targetProject];
      await Promise.all(projects.map(async expected => {
        const project = await gitlab.getProject(expected.id, signal);
        if (project.id !== expected.id || project.path_with_namespace !== expected.pathWithNamespace || project.archived) {
          throw new PublicationRefusedError("The commits project no longer matches its frozen Git remote");
        }
      }));
    }
    const branch = await gitlab.getRepositoryBranch(scope.sourceProject.id, scope.sourceBranch);
    if (branch.name !== scope.sourceBranch || branch.can_push !== true || !branch.commit?.id) {
      throw new PublicationRefusedError("The actor cannot write to the original rebase source branch");
    }
    return branch.commit.id;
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
    if ((task.trigger === "CI_COMMITS" || (task.trigger === "CI_REBASE" && isPinnedSubstrateReview(task))) && input.status === "COMPLETED") {
      const latest = await this.store.getTask(task.id);
      const publication = latest && readPublishedRebase(latest);
      if (!publication?.published) throw new Error("Rebase cannot complete before GitLab confirms its candidate");
      if (task.trigger === "CI_COMMITS" && (lifecycle?.status !== "OPEN" || lifecycle.generation !== publication.generation ||
          (lifecycle.headSha && lifecycle.headSha !== task.headSha && lifecycle.headSha !== publication.candidateSha))) {
        throw new Error("提交整理任务对应的 MR 版本已经变更。");
      }
      patch.reportableGeneration = publication.generation;
      patch.reportableHeadSha = publication.candidateSha;
    }
    if ((task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || isNativeDirectMr(task)) && input.status === "COMPLETED"
      && (isPinnedSubstrateReview(task) || isAgyPatchTask(task, "publish") || hasDockerMrPublication(task))) {
      const latest = await this.store.getTask(task.id);
      const publication = latest && publishedMr(latest);
      if (!publication) throw new Error("Native implementation cannot complete before confirming its published commit");
      patch.reportableGeneration = publication.generation;
      patch.reportableHeadSha = publication.headSha;
    }
    const finalized = runOwner
      ? await this.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, patch)
      : await this.store.updateTaskIfStatus(task.id, "RUNNING", patch);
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
    options: { readOnly?: boolean; requiredShas: () => Promise<string[]> },
  ): Promise<{ task: Task; snapshot: ReviewViewSnapshot }> {
    if (!task.mergeRequest || !task.headSha) {
      throw new Error("Review view task has no merge request head");
    }
    const mergeRequest = task.mergeRequest;
    // §19.3.2 a comparison of a view only reads its commits: a closed MR or an older generation still has them.
    const stillRunnable = (message: string) =>
      options.readOnly ? this.ensureTaskStillRunning(task.id, message, runOwner) : this.ensureMergeRequestTaskRunnable(task, task.headSha, message, runOwner);
    await stillRunnable("Task cancelled before review view preparation started");
    const agyProposal = isAgyPatchTask(task, "plan");
    if (!options.readOnly && !agyProposal) await this.refreshSkills(task);
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, mergeRequest.iid);
    const provider = this.preparation.workspaceProvider;
    const snapshot = await prepareReviewViewSnapshot({
      workspaceRoot: this.config.workspaceRoot,
      task,
      headSha: task.headSha,
      requiredShas: await options.requiredShas(),
      ...(agyProposal ? { isolatedReview: true } : lifecycle?.workspacePath ? { sourceWorkspace: lifecycle.workspacePath } : {}),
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
    task: Task, runOwner: string, signal: AbortSignal, native = false,
  ): Promise<string | undefined> {
    const config = reviewIncrementalConfig(this.config);
    if (!config.enabled || !task.mergeRequest || (!native && !task.workspacePath) || !task.headSha) return undefined;
    const log = (message: string) => this.store.addLog(task.id, "system", message).catch(() => undefined);
    // An intake-only checkout has no history before the diff base or separate GitLab index Actor.
    const dispatcher = native ? this.preparation.substrateReview : undefined;
    const nativeReview = dispatcher?.forTask?.(task) ?? dispatcher;
    if (nativeReview?.fullUpdateOnly) {
      await log("增量重审：隔离取源仅提供本次 MR 范围，全量审查");
      return undefined;
    }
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
      if (!baseSha) {
        await log("增量重审：读不到 MR 的 base，全量审查");
        return undefined;
      }
      // The code index service, through the review context port (consolidation-plan-2026-11 §2.3); none → review it all.
      const codeImpactProvider = this.preparation.reviewContext?.codeImpact;
      const buildNativeIndexes = nativeReview?.buildCodeIndexes;
      const codeImpact = found && !buildNativeIndexes
        ? await codeImpactProvider?.snapshot(task.project.id, task.headSha, found.review.headSha!) : undefined;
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
      } : undefined;
      const readCodeImpact = buildNativeIndexes && found && codeImpactProvider
        ? () => codeImpactProvider.snapshot(task.project.id, task.headSha!, found.review.headSha!, async commits =>
          (await buildNativeIndexes(task, runOwner, found.review.headSha!, commits, signal, async stage => {
            const reason = {
              fetch: "无法读取固定提交", tree: "提交文件清单不受支持", archive: "无法生成隔离源码快照",
              coverage: "无法确认调用方覆盖", vue: "隔离索引不支持 Vue 调用方分析",
              artifact: "索引产物不可用", timeout: "生成索引超时",
            }[stage];
            await log("增量重审：原生索引失败（" + reason + "）");
          })) ?? new Map())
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
      } else await this.store.updateTask(task.id, { payload: recordScope(task) });
      await log(
        `增量重审：只审 ${scope.fromHeadSha.slice(0, 8)}..${scope.toHeadSha.slice(0, 8)} 的 ${scope.files.length} 个文件（${scope.changedLines}/${scope.totalLines} 行），` +
          `${scope.affected.length} 个调用方，带上上一轮的 ${scope.previousFindings.length} 条发现`,
      );
      return incrementalReviewStatement(scope);
    } catch (error) {
      if (native) signal.throwIfAborted();
      await log(native ? "增量重审：无法验证 Substrate 的 Git 证据，全量审查"
        : `增量重审：判断失败，全量审查：${messageFromError(error)}`);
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
  private async reviewAutoResolveFor(task: Task, runOwner: string, snapshot: GitLabContextSnapshot | undefined): Promise<string | undefined> {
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
      const candidates = reviewAutoResolveCandidates(discussions, this.config.botUsername, snapshot);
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

  private async promptPreferences(task: Task) {
    const { projectPrompt } = await this.store.getProjectSettings(task.project.id);
    return { projectPrompt, promptLanguage: taskPromptLanguage(task) };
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
      if (!this.shuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: ACTOR_OAUTH_RETRY_MS });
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
      if (!this.shuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: remaining });
      return true;
    }
    // First time we see it unauthorized: suspend, comment, and schedule cancel.
    try {
      return await this.suspendForActorOAuth(task, auth);
    } catch (error) {
      if (!(error instanceof GitLabUserAuthUnavailableError)) throw error;
      await this.store.addLog(task.id, "system", "GitLab actor authentication unavailable; retrying write task");
      if (!this.shuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: ACTOR_OAUTH_RETRY_MS });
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
      if (!this.shuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: ACTOR_OAUTH_RETRY_MS });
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
    if (!this.shuttingDown) await this.preparation.enqueueTask?.(task.id, { delayMs: ACTOR_OAUTH_WAIT_MS });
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
   * assertInjectionUnderEnforce 的 worker 包装：详细成因只进日志，errorMessage 只带
   * userMessage（会经终态备注外泄给项目 REPORTER+）。
   */
  private usesCodexNativeOAuthGateway(task: Task): boolean {
    return task.agent === "codex" && (providerResolvedFromTask(task)?.gateway === "codex-native-oauth" ||
      Boolean(this.preparation.credentialDeliveries?.forMethod("codex-native-oauth")));
  }

  private async requireInjection(
    taskId: string,
    injection: CredentialInjection | undefined,
    actualProvider?: string,
  ): Promise<CredentialInjection> {
    try {
      assertInjectionUnderEnforce(injection, actualProvider);
      return injection;
    } catch (error) {
      if (error instanceof MissingCredentialInjectionError) {
        const logged = this.store.addLog(taskId, "system", error.message);
        await logged;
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
    if (!this.shuttingDown) await this.preparation.enqueueTask(task.id, { delayMs: outcome.delayMs });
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
    if (!task.mergeRequest && !task.issue) {
      return false;
    }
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
      if (!this.shuttingDown) await this.preparation.enqueueTask(followUpTaskId);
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
    if (recovered.receiptDigest) {
      await this.auditLifecycle(task, "execution_receipt", "docker", recovered.receiptDigest).catch(() => undefined);
    }
    await this.preparation.credentialDelivery?.revoke({ taskId: task.id }).catch(() => undefined);
    if (finalized.task.status === "SUPERSEDED") {
      await this.enqueueFollowUpTask(task.id, finalized.followUpTaskId);
      await this.scheduleTerminalStatusNoteUpdate(task.id, "SUPERSEDED", "Superseded by newer merge request head");
    } else if (isReportableStatus(finalized.task.status) && finalized.shouldReport) {
      try {
        if (!this.shuttingDown) await this.preparation.enqueueReportRetry?.(task.id, 0);
      } catch {
        // The transaction already left a durable PENDING report for reconciliation.
        await this.store.addLog(task.id, "system", "Retained Docker review report enqueue failed").catch(() => undefined);
      }
    }
    return "applied";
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
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by newer merge request lifecycle generation",
        );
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
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by active merge request review",
        );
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
        await this.scheduleTerminalStatusNoteUpdate(
          task.id,
          "SUPERSEDED",
          "Superseded by active merge request head",
        );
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
    await this.dockerTaskRuntime.cancelLiveTask(taskId, errorMessage);
    await this.scheduleTerminalStatusNoteUpdate(taskId, "CANCELLED", errorMessage);
    return true;
  }

  /**
   * The PENDING gate's resolution is a snapshot. In enforce mode, verify its
   * exact binding and credential again at each process-launch boundary so an
   * administrator's unbind/disable takes effect before any agent code runs.
   */
  private async assertCredentialResolutionStillUsable(
    task: Task,
    resolution: Pick<CredentialAttributionWithMethod, "bindingId" | "credentialId"> | undefined,
    containerName = task.containerId,
  ): Promise<void> {
    const addon = isCodingAgentAddon(task.agent);
    const saved = addon ? providerResolvedFromTask(task) : undefined;
    if (saved) {
      if (!saved.addonBindingId || !saved.credentialId || (resolution &&
          (resolution.bindingId !== saved.addonBindingId || resolution.credentialId !== saved.credentialId))) {
        throw new Error("扩展任务的原凭证绑定已失效，请确认授权后重新触发任务");
      }
      resolution ??= { bindingId: saved.addonBindingId, credentialId: saved.credentialId };
    }
    if (!resolution?.bindingId) {
      if (addon) throw new Error("扩展任务需要已授权的凭证绑定");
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
            : addon && (binding.boundByUserId !== credential.ownerGitlabUserId || credential.agent !== task.agent ||
              (binding.runnerAgent !== undefined && binding.runnerAgent !== task.agent) || addonCredentialIssue(this.config, credential) ||
              (binding.targetKind === "project" && binding.targetRef !== String(task.project.id)) ||
              (binding.targetKind === "group" && !groupPathsOf(task.project.pathWithNamespace).includes(binding.targetRef ?? "")))
            ? "addon authorization changed"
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
    // Never turn a failed publication/authorization check into a bot-authored success update.
    if (task.trigger === "CI_COMMITS" && task.status === "COMPLETED") return false;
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
      this.preparation.enqueueReportRetry && ((id, delayMs) => this.shuttingDown
        ? Promise.resolve()
        : this.preparation.enqueueReportRetry!(id, delayMs)),
    );
  }

  private async scheduleRunningStatusNoteUpdate(taskId: string): Promise<void> {
    await scheduleRunningStatusNoteUpdateWork(taskId, this.store, this.reporter);
  }

  private async mergeRequestReportSuppressionReason(task: Task): Promise<string | undefined> {
    if (isRetiredTerminalTurnQuestion(task)) return "terminal turn questions were removed";
    if (!task.mergeRequest) {
      return undefined;
    }
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (task.status === "COMPLETED" && (task.trigger === "CI_COMMITS" || (task.trigger === "CI_REBASE" && isPinnedSubstrateReview(task)))) {
      const publication = readPublishedRebase(task);
      if (!publication?.published || task.reportableHeadSha !== publication.candidateSha ||
          task.reportableGeneration !== publication.generation || lifecycle?.status !== "OPEN" ||
          lifecycle.generation !== publication.generation || (task.trigger === "CI_COMMITS" &&
            lifecycle.headSha && lifecycle.headSha !== task.headSha && lifecycle.headSha !== publication.candidateSha)) {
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
    if (task.status === "COMPLETED" && (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" || isNativeDirectMr(task))
      && (isPinnedSubstrateReview(task) || isAgyPatchTask(task, "publish") || hasDockerMrPublication(task))) {
      const published = publishedMr(task);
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
      !isPublicMergeRequestAsk(task) &&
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

/** The old review's view link must not ride along into the review of a new head. */
function withoutReviewViewLink(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) || !(REVIEW_TASK_VIEW_ID_KEY in payload)) {
    return payload;
  }
  const { [REVIEW_TASK_VIEW_ID_KEY]: _dropped, ...rest } = payload as Record<string, unknown>;
  return rest;
}
