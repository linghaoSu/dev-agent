import type {
  ActorIdentity as SharedActorIdentity,
  AddonCapabilities,
  AddonLoginMethod,
  CodingAgentAddonId,
  AgentLog,
  AgentName,
  AgentTokenUsageBaseline,
  AgentTokenUsageSummary,
  CredentialUsageReport,
  MergeRequestReviewViewRef,
  PromptLanguage,
  PromptLanguagePreview,
  PromptLanguageSettings,
  PromptLayer,
  PromptSegment,
  ReviewViewAction,
  ReviewViewComparisonMeta,
  ReviewViewCompareResponse,
  ReviewViewRouteTable,
  ReviewViewUsagePart,
  ReviewViewGenerationTrigger,
  ReviewViewVersion,
  ReviewViewViewerUpdate,
  ReviewViewCommentRequest,
  ReviewViewCommentResult,
  ReviewViewDiscussionsResponse,
  ReviewViewDraft,
  ReviewViewComponentDoc,
  ReviewViewDefinitionSource,
  ReviewViewDefinitionUnavailable,
  ReviewViewLookupRequest,
  ReviewViewLookupResponse,
  ReviewViewReferences,
  ReviewViewReferencesUnavailable,
  ReviewViewFileLines,
  ReviewViewFileResponse,
  ReviewViewDiffResponse,
  ReviewViewPublishRequest,
  ReviewViewResponse,
  ReviewViewUpload,
  GroupReviewViewSettings,
  ProjectReviewViewSettings,
  ReviewViewScopeMode,
  ReviewViewSystemMode,
  ReviewViewTiming,
  ReviewViewTimingScopeMode,
  ReviewViewUsageSummary,
  SystemReviewViewSettings,
  SystemReviewAutoResolveSettings,
  GroupReviewAutoResolveSettings,
  ProjectReviewAutoResolveSettings,
  ReviewViewIgnoreRule,
  ReviewViewIgnoreRulePreview,
  ReviewViewIgnoreRulePreviewTarget,
  ReviewViewIgnoreRuleScope,
  ReviewViewIgnoreRuleSettings,
  ProjectSlot,
  QueueWaitAdvice,
  Task as SharedTask,
  TaskAuthCredentialSource,
  TaskExecutionEvidence,
  TaskExecutionFailure,
  TaskGroupRow,
  TaskGroupSummary,
} from "@ci-agent/shared";

/**
 * Operator API payload types.
 *
 * `GET /api/tasks` and `GET /api/tasks/:taskId` serialise tasks through
 * `taskForOperatorApi()`, which spreads the server-side `Task` without a field
 * whitelist. Deriving these types from `@ci-agent/shared` (instead of keeping a
 * hand-copied duplicate here) means a server-side field rename or addition is a
 * typecheck error in the web client rather than a silent drift.
 */
export type {
  AgentLog,
  AgentName,
  FeSkillsProbe,
  PromptLayer,
  PromptSegment,
  PromptComposition,
  ReportStatus,
  ReviewExtractionFunnel,
  ReviewParseFailure,
  StatusNoteState,
  TaskStatus,
  TriggerType,
  WorkerPhase,
} from "@ci-agent/shared";

import { commentErrorMessage } from "./views/review/comments.ts";

/**
 * `taskForOperatorApi()` runs every actor through `publicActor()`, which
 * destructures `email` away before returning the identity. Modelling that here
 * keeps the stripping explicit: re-exporting the shared `ActorIdentity` as-is
 * would let the web client read `actor.email` under a clean typecheck even
 * though the field is never present on the wire.
 */
export type ActorIdentity = Omit<SharedActorIdentity, "email">;

/**
 * Read-only D4 field the operator API derives per response (never a task
 * column): which upstream this task's launch actually resolved to. Re-exported
 * from the shared package so console and server cannot drift.
 */
export type { TaskAuthCredentialSource, TaskAuthSource, TaskPreferenceField, TaskPreferenceSource, TaskRunPreference } from "@ci-agent/shared";

/**
 * Identical to the server-side `Task` apart from the actor email stripping
 * described above; every other field is passed through verbatim.
 */
export type Task = Omit<SharedTask, "triggerActor" | "approvalActor"> & {
  triggerActor?: ActorIdentity;
  approvalActor?: ActorIdentity;
};

export interface ConsoleAddon {
  id: CodingAgentAddonId;
  displayName: string;
  login: AddonLoginMethod[];
  capabilities?: AddonCapabilities;
}

export interface AuthSession {
  codingAgentAddons?: ConsoleAddon[];
  user: {
    id: number;
    username: string;
    name?: string;
    email?: string;
    avatarUrl?: string;
    profileUrl?: string;
    scopes: string[];
    accessTokenExpiresAt: string;
  };
  docsUrl: string;
  canWrite: boolean;
  canManageAgentAuth: boolean;
  /** False only when the deployment turned the registry off (SKILL_REGISTRY_ENABLED=0). */
  skillRegistryEnabled?: boolean;
  canAdminSkills?: boolean;
}

export interface AuditEvent {
  id: string;
  actor?: ActorIdentity;
  action: string;
  source: string;
  result: string;
  taskId?: string;
  credentialId?: string;
  /** Operator-facing sentence written at the event site; absent on older rows. */
  detail?: string;
  createdAt: string;
}

export interface CodexSubagentMessage {
  kind: "message" | "reasoning" | "command" | "file_change";
  text: string;
  timestamp?: string;
}

/**
 * A delegated agent's own work, recovered server-side from Codex's rollout
 * files. The stdout stream a task is parsed from carries only the root
 * thread, so this is the sole source of what a subagent actually did.
 */
export interface CodexSubagentThread {
  threadId: string;
  parentThreadId: string;
  nickname?: string;
  agentPath?: string;
  role?: string;
  startedAt?: string;
  completedAt?: string;
  messages: CodexSubagentMessage[];
}

export interface TaskDetail {
  readOnlyPlan?: { id: string; archiveUrl: string; archived: boolean; canArchive: boolean };
  projectSlot?: ProjectSlot;
  queueWait?: QueueWaitAdvice;
  substrateVisualVerification?: "off" | "unmatched" | "enabled" | "unavailable" | "settings-error";
  substrateVisualVerificationTrigger?: keyof VisualRules;
  task: Task;
  logs: AgentLog[];
  tokenUsage?: AgentTokenUsageSummary;
  usageTaskRef?: string;
  /** Carry-over for a resumed Codex session; see `agentTokenUsageBaseline`. */
  tokenUsageBaseline?: AgentTokenUsageBaseline;
  subagentThreads?: CodexSubagentThread[];
  browserArtifacts?: BrowserArtifactsPreview;
  browserRecordingPending?: true;
  browserPreviewUrl?: string;
  browserPreviewStatus?: "pending" | "ready";
  session?: {
    id: string;
    sessionRef?: string;
    status: "OPEN" | "CLOSED";
    expiresAt: string;
    gitlabUsername?: string;
  };
  /** false: task terminal unavailable. Omitted: legacy Runner flow. */
  sessionTerminalOpen?: boolean;
  /** Same-owner Session with a confirmed remote size. This is a negotiation hint. */
  sessionTerminalResize?: true;
  auditEvents: AuditEvent[];
  /** Verified comment requesters and console rerunners, deduplicated per task. */
  requesterGitLabUserIds?: number[];
  personalStatus?: import("@ci-agent/shared").PersonalTaskStatus;
  /** Ordinals whose text is still retained; the rest have aged out. */
  promptBlocksAvailable?: number[];
  skills: SkillSummary[];
  /** project-profile-design §2.2.10: findings the output filter kept off GitLab; absent with none. */
  profileFiltered?: import("@ci-agent/shared").ReviewViewProfileFiltered;
}

export interface PromptBlockContent {
  ordinal: number;
  blockId: string;
  contentHash: string;
  content: string;
  createdAt: string;
}

export async function fetchPromptBlock(taskId: string, ordinal: number): Promise<PromptBlockContent> {
  const response = await fetch(
    `/api/tasks/${encodeURIComponent(taskId)}/prompt-blocks/${encodeURIComponent(String(ordinal))}`,
    { credentials: "same-origin" },
  );
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load prompt block"));
  }
  return response.json() as Promise<PromptBlockContent>;
}

/** A task's whole prompt, rebuilt from its stored blocks and cut into layered segments. */
export interface PromptSegmentsView {
  segments: PromptSegment[];
  /** False when some block texts expired or were never stored. */
  complete: boolean;
  /** False for tasks from before every block was tracked: task lines and result contracts are missing. */
  fullyTracked: boolean;
}

export async function fetchPromptSegments(taskId: string): Promise<PromptSegmentsView> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/prompt-segments`, { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "提示词全文加载失败"));
  }
  return response.json() as Promise<PromptSegmentsView>;
}

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  allowedTools?: string[];
  argumentHint?: string;
  disableModelInvocation?: boolean;
  extra: Array<{ key: string; value: string }>;
}

export interface SkillSummary {
  id: string;
  name: string;
  source: string;
  contentHash: string;
  /** Parsed server-side from the full file, so it survives the body truncation. */
  frontmatter?: SkillFrontmatter;
  /** Prose after the frontmatter, truncated; the full file is fetched on demand. */
  bodyPreview: string;
  contentBytes: number;
}

export interface SkillDetail {
  id: string;
  name: string;
  source: string;
  contentHash: string;
  frontmatter?: SkillFrontmatter;
  body: string;
  content: string;
}

export async function fetchSkillDetail(taskId: string, skillId: string): Promise<SkillDetail> {
  const response = await fetch(
    `/api/tasks/${encodeURIComponent(taskId)}/skills/${encodeURIComponent(skillId)}`,
    { credentials: "same-origin" },
  );
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load skill"));
  }
  return response.json() as Promise<SkillDetail>;
}

export interface SessionAttachDetails {
  webUrl: string;
  cliCommand: string;
  itermUrl?: string;
  expiresAt: string;
}

export type TokenUsageProject = AgentTokenUsageSummary["total"] & { projectPath: string };

export type TokenUsageDimension = "project" | "model" | "agent" | "actor";

export type TokenUsageBreakdownRow = AgentTokenUsageSummary["total"] & {
  key: string;
  projectId?: number;
  estimatedCostUsd?: number;
  unpricedTokens: number;
};

/**
 * Period-over-period comparison against the preceding interval of the same
 * calendar length. `changeRatio` / `costChangeRatio` are OMITTED (not zero)
 * when the previous interval had no usage, so the UI must distinguish "no
 * change" from "no baseline" and render "—" for the latter.
 */
export interface TokenUsageComparison {
  startAt: string;
  endAt: string;
  total: AgentTokenUsageSummary["total"];
  estimatedCostUsd?: number;
  changeRatio?: number;
  costChangeRatio?: number;
}

/**
 * P95 across per-task aggregates inside the period. The sample counts are
 * always present; the `p95*` fields are omitted when the server judged the
 * sample too small for a meaningful percentile, which is a different state
 * from "no data at all" (`percentiles` itself absent).
 */
export interface TokenUsagePercentiles {
  taskSamples: number;
  p95TotalTokens?: number;
  p95EstimatedCostUsd?: number;
  durationSamples: number;
  p95DurationMs?: number;
}

/** Per-task row for the "Top 消耗任务" table. */
export type TokenUsageTaskRow = AgentTokenUsageSummary["total"] & {
  taskId: string;
  taskRef?: string;
  projectPath: string;
  projectId?: number;
  /** "!123" for a merge request, "#123" for an issue. Absent when neither. */
  reference?: string;
  referenceUrl?: string;
  title?: string;
  agent?: string;
  model?: string;
  status?: Task["status"];
  estimatedCostUsd?: number;
  unpricedTokens: number;
  durationMs?: number;
};

/** Only authenticated, retained Responses receipts. These are not ledger events. */
export interface TokenUsageTaskEvidence {
  taskRef: string;
  status: Task["status"];
  authorizationSource: TaskAuthCredentialSource | null;
  sessionStatus: "OPEN" | "CLOSED" | null;
  sessionRef: string | null;
  durationMs: number | null;
  backend: TaskExecutionEvidence["backend"];
  failureStage: TaskExecutionFailure["stage"] | null;
  resources: { queueSlotHeld: boolean; runnerReceipt: "observed" | "unconfirmed" };
  scope: "retained_codex_responses_receipts";
  requestCount: number | null;
  retryCount: number | null;
  expiredAuthorizationCount: number | null;
  requests: Array<{
    requestRef: string;
    gateway: "task_token" | "substrate_actor";
    outcome: "processed" | "rejected" | "usage_missing" | "unconfirmed";
    /** Present on an observed HTTP 429. Null if no usable provider time was provided. */
    rateLimitRetryAt?: string | null;
    durationMs: number;
    totalTokens: number | null;
  }>;
}

/** review-view-design §15.4: one of the review view's three costs within a period. */
export interface TokenUsageReviewViewPart {
  total: AgentTokenUsageSummary["total"];
  /** Distinct tasks with events of this part. */
  taskCount: number;
}

export interface TokenUsagePeriod {
  startAt: string;
  total: AgentTokenUsageSummary["total"];
  estimatedCostUsd?: number;
  unpricedTokens: number;
  projects: TokenUsageProject[];
  breakdowns: Record<TokenUsageDimension, TokenUsageBreakdownRow[]>;
  /** §15.4: views built, their automatic comparison round, explanations asked for by hand; absent from older servers. */
  reviewView?: Record<ReviewViewUsagePart, TokenUsageReviewViewPart>;
  /** §20.8: view tasks by what started them, and the never-opened views' share; absent from older servers. */
  reviewViewGeneration?: Record<ReviewViewGenerationTrigger | "neverOpened", TokenUsageReviewViewPart>;
  /** §20.4: views that waited for an open and ended never generated. */
  reviewViewNotGenerated?: number;
  previous?: TokenUsageComparison;
  percentiles?: TokenUsagePercentiles;
  topTasks?: TokenUsageTaskRow[];
}

export interface TokenUsageDailyPoint {
  date: string;
  total: AgentTokenUsageSummary["total"];
  estimatedCostUsd?: number;
  unpricedTokens: number;
  taskCount: number;
}

export interface OperationsPeriodStats {
  taskCount: number;
  completed: number;
  failed: number;
  cancelled: number;
  superseded: number;
  active: number;
  successRate?: number;
  avgDurationMs?: number;
  durationSamples: number;
}

export interface OperationsDailyPoint {
  date: string;
  completed: number;
  failed: number;
  other: number;
  total: number;
}

export interface OperationsCountRow {
  key: string;
  count: number;
}

export interface TokenUsageOperations {
  snapshot: { pending: number; running: number };
  periods: Record<"day" | "week" | "month", OperationsPeriodStats>;
  triggers: OperationsCountRow[];
  agents: OperationsCountRow[];
  statuses: OperationsCountRow[];
  daily: OperationsDailyPoint[];
}

export interface TokenUsageDashboard {
  generatedAt: string;
  timeZone: "Asia/Shanghai";
  periods: Record<"day" | "week" | "month", TokenUsagePeriod>;
  daily: TokenUsageDailyPoint[];
  operations: TokenUsageOperations;
}

export interface TokenUsageRange {
  timeZone: "Asia/Shanghai";
  period: TokenUsagePeriod;
  daily: TokenUsageDailyPoint[];
  operations: { range: OperationsPeriodStats };
  byTrigger: TokenUsageBreakdownRow[];
  topTasks: TokenUsageTaskRow[];
}

/**
 * `GET /api/runners`. `active` / `idle` are the only two states — every agent
 * ships in the same runner image, so there is no "not installed" third state.
 */
export type RunnerState = "active" | "idle";

export interface RunnerStatus {
  login?: AddonLoginMethod[];
  capabilities?: AddonCapabilities;
  id: Task["agent"];
  displayName: string;
  state: RunnerState;
  isDefault: boolean;
  /** In-flight (PENDING or RUNNING) tasks currently assigned to this runner. */
  activeTaskCount: number;
  /**
   * Null when the deployment injected no version. Never guessed from the image
   * tag, so the UI must render a placeholder rather than a made-up number.
   */
  version: string | null;
  image: string;
}

export interface DefaultAgentSelectionState {
  agent: Task["agent"];
  /** `console` when a persisted selection overrides the deployment's `DEFAULT_AGENT`. */
  source: "deployment" | "console";
  deploymentDefault: Task["agent"];
  /** False when the server has no directory to persist a selection into. */
  writable: boolean;
}

export interface RunnerStatusResponse {
  runners: RunnerStatus[];
  defaultAgent: Task["agent"];
  /** Absent on deployments built without a selection store. */
  defaultAgentSelection?: DefaultAgentSelectionState;
  /** True when the caller may not change the default agent. */
  readOnly: boolean;
  /**
   * The change reached the file the server launches from, but not the newer
   * run-preference row. Harmless today; worth surfacing so an operator knows
   * the row is behind until the server restarts.
   */
  preferenceMirrorFailed?: boolean;
}

export interface BrowserArtifactsPreview {
  available: boolean;
  operations: BrowserArtifactOperation[];
  resources?: BrowserArtifactResource[];
}

export interface BrowserArtifactResource {
  name: string;
  type?: string;
  url?: string;
  note?: string;
  status: "created" | "cleaned";
  createdAt?: string;
  cleanedAt?: string;
}

export interface BrowserArtifactOperation {
  operationId: string;
  timestamp?: string;
  videoTimeMs?: number;
  action?: string;
  url?: string;
  status?: string;
  /** Why this operation's screenshot could not be captured (a previous review). */
  screenshotError?: string;
  sessionId: string;
  screenshotUrl?: string;
  videoUrl?: string;
}

export interface ApprovalItem {
  id: string;
  needsYourReview?: boolean;
  type: "issue" | "merge_request";
  approvalStatus: "PENDING";
  planHash: string;
  createdAt: string;
  updatedAt: string;
  project: Task["project"];
  task: Task;
  target:
    | {
        kind: "issue";
        iid: number;
        title?: string;
        webUrl?: string;
      }
    | {
        kind: "merge_request";
        iid: number;
        title?: string;
        sourceBranch: string;
        targetBranch: string;
        headSha: string;
        generation: number;
        webUrl?: string;
      };
  links: {
    plannotatorUrl?: string;
    plannotatorPending: boolean;
    planArchiveUrl: string;
    gitlabTargetUrl?: string;
  };
}

export type ReviewScope = "diff" | "full";

export interface TaskRerunResult {
  status: "queued" | "running" | "verified";
  taskId: string;
  deduped?: boolean;
}

export type ReviewRerunResult = TaskRerunResult;

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly reason?: string) {
    super(message);
    this.name = "ApiError";
  }
}

export async function fetchAuthSession(): Promise<AuthSession> {
  const response = await fetch("/api/auth/gitlab/me", { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "GitLab authentication required"));
  }
  return response.json() as Promise<AuthSession>;
}

export async function logout(): Promise<void> {
  const response = await fetch("/api/auth/gitlab/logout", { method: "POST", credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to log out"));
  }
}

/* ---- Unified auth sources (D1) ---------------------------------------- */

/** Which upstream an agent currently runs on. `none` = nothing usable yet. */
export type AuthSourceKind = "apiKey" | "oauth" | "copilot" | "custom" | "none";

export interface AuthSourceVerification {
  ok: boolean;
  /**
   * Null when the verdict is real but has no honest timestamp — a Copilot
   * route verified by the connection itself, with no bearer exchange this
   * process can point at. The UI then omits the time rather than inventing one.
   */
  at: string | null;
  /**
   * Closed-vocabulary reason code. The human `message` is derived from it
   * server-side; the probe's own output is NEVER carried here, because this
   * object is served by the GET that every console user can read.
   */
  code:
    | "ok"
    | "exit_nonzero"
    | "timeout"
    | "runner_unavailable"
    | "credential_changed"
    | "copilot_exchange_failed"
    | "provider_probe_failed"
    | "upstream_unconfirmed";
  message?: string;
}

export interface AuthSourceEntry {
  agent: AgentName;
  source: AuthSourceKind;
  /** Whether the SELECTED source can launch a task right now. */
  configured: boolean;
  /** Native credential presence, independent of the selected source. */
  nativeConfigured: boolean;
  nativeMethod?: "apiKey" | "oauth" | "unknown";
  nativeUpdatedAt?: string;
  verified: AuthSourceVerification | null;
  /** Effective upstream models — copilot source only (override over default). */
  models?: string[];
  /** Console-chosen default model for the native route; absent = CLI default. */
  model?: string;
  /** Console-chosen reasoning effort/variant; absent = the CLI's own default. */
  effort?: string;
  /**
   * Values the effort control may offer. Fixed per agent for codex/claude;
   * for opencode these are the selected model's variants, so an empty list
   * means "this model has no reasoning tiers", not "unknown".
   */
  effortOptions: string[];
  /**
   * Per-slot Copilot model mapping, present for every Copilot-routable agent
   * regardless of the selected source, so the mapping can be prepared before
   * switching. `model` is the stored override; absent = the suggested default.
   * `inCatalog` is only set when the upstream catalog could be read.
   */
  copilotModels?: {
    slots: Array<{ key: string; label: string; defaultModel: string; model?: string; inCatalog?: boolean }>;
  };
  /** Set when at least one effective slot model is missing from the catalog. */
  copilotModelsWarning?: string;
  /** opencode only — the last `opencode models --verbose` probe result. */
  catalog?: { fetchedAt: string; models: OpencodeCatalogModel[] };
}

/** One `provider/model` the opencode CLI reports, with what the UI hints on. */
export interface OpencodeCatalogModel {
  id: string;
  provider: string;
  name?: string;
  reasoning?: boolean;
  contextTokens?: number;
  variants: string[];
}

/** One entry of the model catalog the Copilot upstream advertises. */
export interface CopilotCatalogModel {
  id: string;
  name?: string;
  vendor?: string;
}

/**
 * `GET /api/auth-sources`. Deliberately readable by ANY console user: D3 shows
 * a non-manager the real state behind a per-card lock, so this endpoint must
 * not 403 — only PUT/verify do.
 */
export interface AuthSourcesOverview {
  copilot: {
    connected: boolean;
    login?: string;
    tokenExpiresAt?: string;
    connectedAt?: string;
    /** Only when connected and the catalog fetch succeeded. */
    catalog?: { models: CopilotCatalogModel[]; fetchedAt: string };
    /** Connected but the catalog fetch failed — short, token-free text. */
    catalogError?: string;
  };
  agents: AuthSourceEntry[];
  readOnly: boolean;
  /** See `RunnerStatusResponse.preferenceMirrorFailed`. */
  preferenceMirrorFailed?: boolean;
}

export async function fetchAuthSources(): Promise<AuthSourcesOverview> {
  const response = await fetch("/api/auth-sources", { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load auth sources"));
  }
  return response.json() as Promise<AuthSourcesOverview>;
}

/**
 * D3 copy for a refused mutation. The server's reason is an English operator
 * string ("GitLab user is not an agent auth manager"); the console names the
 * allowlist the reader actually has to be added to.
 */
const AUTH_SOURCE_FORBIDDEN = "需要管理员权限（AGENT_AUTH_MANAGER_USERS）";

/* ---- 管理员凭证全局视图 (#82) ------------------------------------------- */

/**
 * One row of `GET /api/admin/credentials`. A hand-written mirror of the
 * server's `CredentialView` plus `systemBound` — the web workspace must not
 * import from `apps/server`.
 *
 * No `bindingCount` / `bindings`: the admin list deliberately does not fan out
 * per row. Where a credential is bound is answered by the project/group pages.
 */
export interface AdminCredentialRow {
  id: string;
  agent?: AgentName;
  method: CredentialMethod;
  label: string;
  ownerGitlabUserId: number;
  ownerUsername: string;
  verifiedOk?: boolean;
  verifiedAt?: string;
  verificationText?: string;
  disabledReason?: string;
  /** Server-resolved Chinese text for `disabledReason`; render this, never the enum. */
  disabledReasonText?: string;
  readOnlyMigrated?: boolean;
  /** Has a system-scope binding: under enforce it is the fallback for every unbound project. */
  systemBound?: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * The 503 branch here is depth, not a reachable screen: without OAuth the app
 * renders the login page instead of the settings view, so this section never
 * mounts.
 */
export async function fetchAdminCredentials(): Promise<AdminCredentialRow[]> {
  const response = await fetch("/api/admin/credentials", { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, adminCredentialError(response.status, await errorMessage(response, "加载凭证列表失败")));
  }
  return (await response.json() as { credentials: AdminCredentialRow[] }).credentials;
}

export async function deleteAdminCredential(id: string): Promise<void> {
  const response = await fetch(`/api/admin/credentials/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new ApiError(response.status, adminCredentialError(response.status, await errorMessage(response, "删除凭证失败")));
  }
}

function adminCredentialError(status: number, fallback: string): string {
  if (status === 403) return AUTH_SOURCE_FORBIDDEN;
  if (status === 503) return "凭证管理需要配置 GitLab OAuth";
  return fallback;
}

/* ---- 个人凭证 (#82) ------------------------------------------------------ */

/**
 * Mirrors the server's `CredentialView` (apps/server/src/http/credentials.ts)
 * field for field. The outbound shape is guaranteed by the server's single
 * `toCredentialView` projection: never storageDir, fingerprint, a raw
 * verificationCode or any key material.
 */
export interface CredentialView {
  quota?: import("@ci-agent/shared").CredentialQuota;
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
  id: string;
  agent?: AgentName;
  /** Copilot rows are created through the GitHub device flow. */
  method: CredentialMethod;
  label: string;
  ownerGitlabUserId: number;
  ownerUsername: string;
  verifiedOk?: boolean;
  verifiedAt?: string;
  /** Already resolved to operator text by the server; never index a code table on it here. */
  verificationText?: string;
  disabledReason?: string;
  disabledReasonText?: string;
  interactiveLoginBlocked?: boolean;
  resumeLoginId?: string;
  /** Migration output that cannot verify itself; the console disables its 验证 button. */
  readOnlyMigrated?: boolean;
  /** A copilot row whose device flow never completed: no material, nothing to verify. */
  copilotPending?: boolean;
  /** Pending for over 15 minutes; the console suggests deleting it. */
  copilotPendingExpired?: boolean;
  createdAt: string;
  updatedAt: string;
  bindingCount?: number;
}

/**
 * `ApiError` carries only a status, but the credential routes are read by
 * `code`: a 409 and a 503 from verify mean entirely different things and must
 * not collapse into one "验证失败" sentence.
 */
export class CodedApiError extends ApiError {
  constructor(status: number, message: string, readonly code?: string) {
    super(status, message);
    this.name = "CodedApiError";
  }
}

async function codedError(response: Response, fallback: string): Promise<CodedApiError> {
  let body: { error?: unknown; code?: unknown } = {};
  try {
    body = (await response.clone().json()) as typeof body;
  } catch {
    body = {};
  }
  const message = typeof body.error === "string" ? body.error : fallback;
  return new CodedApiError(response.status, message, typeof body.code === "string" ? body.code : undefined);
}

export type CustomProviderProtocol = "openai_responses" | "openai_chat" | "anthropic_messages" | "openai_chat_as_anthropic";
export type CredentialMethod = "apikey" | "oauth" | "copilot" | CustomProviderProtocol;
export type CustomGatewayProfile = "claude_compatible" | "openai_compatible";
export interface CustomProviderConnection {
  provider: "custom";
  method: CustomProviderProtocol;
  profile: CustomGatewayProfile;
}

export type CreateCredentialInput = {
  agent: AgentName;
  method: "apikey" | "oauth";
  label: string;
  value: string;
  source?: "pasted" | "interactive";
} | {
  method: CustomProviderProtocol;
  label: string;
  baseUrl: string;
  apiKey: string;
  /** OpenCode-only multi-model profile; ignored by codex/claude. */
  models?: Array<{ id: string; name?: string }>;
};

/** The 200 shape of `POST /api/credentials/:id/verify`. */
export interface CredentialVerifyResult {
  /**
   * `at` and `message` are always present server-side (`outcomeFrom` always
   * fills `verificationTextFor(code)`), so they are required here: declaring
   * them optional would render an empty cell exactly where the words matter.
   */
  verified: { ok: boolean; at: string; code: string; message: string };
  /**
   * Redacted probe output, returned only on this one response and never
   * persisted anywhere — not on the row, not in storage.
   */
  detail?: string;
  credential: {
    id: string;
    agent?: AgentName;
    method: CredentialMethod;
    label: string;
    ownerGitlabUserId: number;
    ownerUsername: string;
    verifiedOk?: boolean;
    disabledReason?: string;
  };
  /** Named gateway profile for custom providers. Derived, never a Task stamp. */
  connection?: CustomProviderConnection;
}

export async function fetchMyCredentials(): Promise<CredentialView[]> {
  const response = await fetch("/api/credentials", { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "加载凭证列表失败");
  const data = (await response.json()) as { credentials?: CredentialView[] };
  return data.credentials ?? [];
}

export async function fetchCredentialUsage(id: string, dates?: { from: string; to: string }, signal?: AbortSignal): Promise<CredentialUsageReport> {
  const query = dates ? `?from=${encodeURIComponent(dates.from)}&to=${encodeURIComponent(dates.to)}` : "";
  const response = await fetch(`/api/credentials/${encodeURIComponent(id)}/usage${query}`, { credentials: "same-origin", signal });
  if (!response.ok) throw await codedError(response, "加载用量明细失败");
  return response.json();
}

export interface CredentialAuditPage {
  events: AuditEvent[];
  nextCursor?: { before: string; beforeId: string };
  /**
   * The window the server actually used. The default one is relative to `now`,
   * so a follow-up page must send this back verbatim or rows sitting on the old
   * boundary fall out of both pages.
   */
  window: { from?: string; to?: string };
}

export async function fetchCredentialAudit(
  id: string,
  options: {
    limit?: number;
    cursor?: { before: string; beforeId: string };
    from?: string;
    to?: string;
  } = {},
): Promise<CredentialAuditPage> {
  const params: string[] = [];
  const add = (key: string, value: string) => params.push(`${key}=${encodeURIComponent(value)}`);
  if (options.limit !== undefined) add("limit", String(options.limit));
  if (options.from) add("from", options.from);
  if (options.to) add("to", options.to);
  if (options.cursor) {
    add("before", options.cursor.before);
    add("beforeId", options.cursor.beforeId);
  }
  const query = params.join("&");
  const response = await fetch(
    `/api/credentials/${encodeURIComponent(id)}/audit${query ? `?${query}` : ""}`,
    { credentials: "same-origin" },
  );
  if (!response.ok) throw await codedError(response, "加载使用历史失败");
  const data = (await response.json()) as Partial<CredentialAuditPage>;
  return { events: data.events ?? [], window: data.window ?? {}, ...(data.nextCursor ? { nextCursor: data.nextCursor } : {}) };
}

export async function createCredential(input: CreateCredentialInput): Promise<CredentialView> {
  const response = await fetch("/api/credentials", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw await codedError(response, "创建凭证失败");
  return response.json() as Promise<CredentialView>;
}

export async function fetchCustomProviderModels(input: {
  method: CustomProviderProtocol;
  baseUrl: string;
  apiKey: string;
}): Promise<{ models: CopilotCatalogModel[]; fetchedAt: string; connection?: CustomProviderConnection }> {
  const response = await fetch("/api/provider-models", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw await codedError(response, "连接 Provider 失败");
  return response.json() as Promise<{
    models: CopilotCatalogModel[];
    fetchedAt: string;
    connection?: CustomProviderConnection;
  }>;
}

/**
 * A non-2xx is never a verdict. 409 and 503 describe the credential's own
 * state or the deployment, and the caller renders them as such; only a 200
 * with `verified.ok === false` means the secret failed.
 */
export async function verifyCredential(id: string): Promise<CredentialVerifyResult> {
  const response = await fetch(`/api/credentials/${id}/verify`, { method: "POST", credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "验证请求失败");
  return response.json() as Promise<CredentialVerifyResult>;
}

export async function deleteCredential(id: string): Promise<void> {
  const response = await fetch(`/api/credentials/${id}`, { method: "DELETE", credentials: "same-origin" });
  // 204 carries no body; parsing one would throw on the success path.
  if (!response.ok) throw await codedError(response, "删除凭证失败");
}

export async function updateCredential(
  id: string,
  patch: { label?: string; reserveQuotaPercent?: number | null; reserveQuotaWeeklyPercent?: number | null },
): Promise<CredentialView> {
  const response = await fetch(`/api/credentials/${encodeURIComponent(id)}`, {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!response.ok) throw await codedError(response, "更新凭证失败");
  return response.json() as Promise<CredentialView>;
}

/* ---- 凭证交互登录 (#82 P2-9) --------------------------------------------- */

/** The 201 of `POST /api/credentials/:id/interactive-login`. */
export interface InteractiveLoginView {
  sessionId: string;
  credentialId: string;
  agent: AgentName;
  status: "starting" | "running" | "verifying" | "closed";
  expiresAt: string;
  /** Server-issued ws path; never assembled client-side. */
  websocketPath: string;
  verified?: { ok: boolean; at: string; code: string; message: string };
}

export async function startInteractiveLogin(id: string, pausedSessionId?: string): Promise<InteractiveLoginView> {
  // A lost POST response does not mean the remote process failed to start.
  // Reconnect only to the owner's active session returned by the server.
  const live = (session?: InteractiveLoginView) => session?.credentialId === id &&
    session.status === "running" && Date.parse(session.expiresAt) > Date.now();
  const existing = await readInteractiveLogin(id);
  // A dismissed login may finish while detached. Only retrieve that attempt's
  // terminal or verdict, never start or attach a replacement on 「继续原登录」.
  if (pausedSessionId) {
    if (existing?.credentialId === id && existing.sessionId === pausedSessionId &&
        (live(existing) || existing.status === "verifying" || (existing.status === "closed" && existing.verified))) {
      return existing;
    }
    throw new Error("原登录会话已结束或已变更。如需重新登录，请再点「交互登录」。");
  }
  if (existing?.status === "verifying") throw new Error("登录已结束，正在验证凭证，请稍后查看结果");
  if (existing && live(existing)) return existing;
  if (existing && existing.status !== "closed") throw new Error("登录会话正在启动或已过期，请稍后重新进入");
  try {
    const response = await fetch(`/api/credentials/${id}/interactive-login`, {
      method: "POST",
      credentials: "same-origin",
    });
    if (!response.ok) throw await codedError(response, "启动交互登录失败");
    const started = await response.json() as InteractiveLoginView;
    if (live(started)) return started;
    throw new Error("登录会话已过期，请重新进入");
  } catch (error) {
    if (error instanceof ApiError && error.status !== 409 && error.status < 500) throw error;
    const resumed = await readInteractiveLogin(id).catch(() => undefined);
    if (resumed && live(resumed)) return resumed;
    throw error;
  }
}

export async function readInteractiveLogin(id: string): Promise<InteractiveLoginView | undefined> {
  const response = await fetch(`/api/credentials/${id}/interactive-login`, { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "读取登录会话失败");
  return ((await response.json()) as { session?: InteractiveLoginView }).session;
}

/**
 * `abandon` skips the server-side re-verification: the owner is giving up on
 * this attempt, so the credential keeps whatever state it had before.
 */
export async function stopInteractiveLogin(id: string, options: { sessionId: string; abandon?: boolean }): Promise<void> {
  const query = `sessionId=${encodeURIComponent(options.sessionId)}${options.abandon ? "&abandon=1" : ""}`;
  const response = await fetch(`/api/credentials/${id}/interactive-login?${query}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  if (!response.ok) throw await codedError(response, options.abandon ? "放弃登录失败" : "结束登录会话失败");
}

/* ---- 连接我的 Copilot (#82 P3-1) ---------------------------------------- */

/**
 * The 201 of `POST /api/credentials/copilot/device-flow`. The row exists as
 * soon as this resolves — it is `copilotPending` until a poll succeeds, so a
 * user who abandons the flow sees a row they can delete rather than nothing.
 */
export interface CopilotCredentialDeviceFlow {
  credentialId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  expiresInSeconds: number;
}

export async function startMyCopilotDeviceFlow(target: { label: string } | { credentialId: string }): Promise<CopilotCredentialDeviceFlow> {
  const response = await fetch("/api/credentials/copilot/device-flow", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(target),
  });
  if (!response.ok) throw await codedError(response, "发起 Copilot 连接失败");
  return response.json() as Promise<CopilotCredentialDeviceFlow>;
}

export async function cancelMyCopilotDeviceFlow({ credentialId, deviceCode }: CopilotCredentialDeviceFlow): Promise<void> {
  const response = await fetch(`/api/credentials/${credentialId}/copilot/device-flow/cancel`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceCode }),
  });
  if (!response.ok) throw await codedError(response, "取消 Copilot 授权失败");
}

export async function pollMyCopilotDeviceFlow(
  credentialId: string,
  deviceCode: string,
): Promise<{ pending: true; slowDown?: boolean } | { pending: false; credential: CredentialView }> {
  const response = await fetch(`/api/credentials/${credentialId}/copilot/device-flow/poll`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceCode }),
  });
  if (!response.ok) throw await codedError(response, "Copilot 授权轮询失败");
  return response.json() as Promise<
    { pending: true; slowDown?: boolean } | { pending: false; credential: CredentialView }
  >;
}

/* ---- GitLab 仓库接入 (#83) --------------------------------------------- */

export type ProjectConnectMissing =
  | "bot_access"
  | "webhook"
  | "merge_request_event"
  | "issue_event"
  | "note_event"
  | "pipeline_event"
  | "ssl_verification"
  | "hook_disabled";

export type ProjectConnectStatus = "configured" | "partial" | "unconfigured" | "unknown";

export interface ProjectConnectPreviewItem {
  id: number;
  name?: string;
  pathWithNamespace: string;
  webUrl: string;
  status: ProjectConnectStatus;
  missing: ProjectConnectMissing[];
  /** Bot's effective access level in the project (0 = not a member). */
  botAccessLevel: number;
  /** `status === "unknown"`: why the probe failed (shown with a per-row 重试). */
  error?: string;
  /** Machine-readable reason for `unknown`, e.g. `insufficient_permission`. */
  code?: string;
}

/** One matched project before any probing (`connect-candidates`). */
export interface ProjectConnectCandidate {
  id: number;
  /** Lower ranks are exact matches and stay first across loaded search pages. */
  matchRank?: 0 | 1 | 2;
  name?: string;
  pathWithNamespace: string;
  webUrl: string;
}

/** `GET /api/gitlab/projects/connect-candidates` response. */
export interface ProjectConnectCandidates {
  pattern: string;
  botUsername: string;
  webhookUrl: string;
  sslVerification: boolean;
  /** GitLab hook flags the deployment requires, e.g. `merge_requests_events`. */
  requiredEvents: string[];
  projects: ProjectConnectCandidate[];
  /** The legacy wildcard listing stopped at the server's page cap (2000 projects). */
  truncated: boolean;
  nextPage?: number;
}

/** Ids per `connect-status` call (one console page); the server answers 400 `too_many_ids` above it. */
export const PROJECT_CONNECT_STATUS_BATCH = 20;

/** `GET /api/gitlab/connect-config`: non-secret deployment facts for the 仓库接入 copy. */
export interface ProjectConnectConfig {
  gitlabUrl: string;
  publicBaseUrl: string;
  webhookUrl: string;
  sslVerification: boolean;
  botUsername: string;
  reviewTrigger?: "reviewer" | "assignee";
  requiredEvents: string[];
  oauthEnabled: boolean;
}

export async function fetchProjectConnectConfig(): Promise<ProjectConnectConfig> {
  const response = await fetch("/api/gitlab/connect-config", { credentials: "same-origin" });
  if (!response.ok) throw await projectConnectError(response, "仓库接入配置加载失败");
  return response.json() as Promise<ProjectConnectConfig>;
}

export type ProjectConnectStepAction = "skipped" | "added" | "updated" | "created" | "failed" | "not_run";

export interface ProjectConnectStepResult {
  action: ProjectConnectStepAction;
  error?: string;
}

export interface ProjectConnectResult {
  id: number;
  pathWithNamespace?: string;
  webUrl?: string;
  status: "ok" | "partial" | "failed";
  member: ProjectConnectStepResult;
  hook: ProjectConnectStepResult;
  /** Set when the project was skipped before any write (permission lost, gone, archived). */
  error?: string;
  /** Whether the repo_connect audit row was persisted; absent on legacy servers. */
  audit?: { recorded: boolean; error?: string };
}

export type ProjectDisconnectHookAction = "removed" | "not_found" | "failed" | "not_run";
export type ProjectDisconnectMemberAction = "removed" | "not_found" | "inherited_skipped" | "failed" | "not_run";

/** `POST /api/gitlab/projects/disconnect` per-project outcome. */
export interface ProjectDisconnectResult {
  id: number;
  pathWithNamespace?: string;
  webUrl?: string;
  status: "ok" | "partial" | "failed";
  hook: { action: ProjectDisconnectHookAction; error?: string };
  member: { action: ProjectDisconnectMemberAction; error?: string };
  /** Set when the project was skipped before any write (permission lost, gone, archived). */
  error?: string;
  /** Whether the repo_disconnect audit row was persisted. */
  audit?: { recorded: boolean; error?: string };
}

/**
 * Server error body for the connect routes carries a machine `code` next to the
 * message; `too_many_ids` also carries the `limit` so the notice can quote it.
 *
 * Overlaps `CodedApiError` below and could extend it once the two error paths
 * are unified.
 */
export class ProjectConnectApiError extends ApiError {
  constructor(
    status: number,
    message: string,
    readonly code?: string,
    readonly limit?: number,
    readonly retryAfterSeconds?: number,
  ) {
    super(status, message);
    this.name = "ProjectConnectApiError";
  }
}

async function projectConnectError(response: Response, fallback: string): Promise<ProjectConnectApiError> {
  let body: { error?: unknown; code?: unknown; limit?: unknown; retryAfterSeconds?: unknown } = {};
  try {
    body = await response.clone().json() as typeof body;
  } catch {
    // Non-JSON body; keep the fallback message.
  }
  return new ProjectConnectApiError(
    response.status,
    typeof body.error === "string" && body.error ? body.error : fallback,
    typeof body.code === "string" ? body.code : undefined,
    typeof body.limit === "number" ? body.limit : undefined,
    typeof body.retryAfterSeconds === "number" ? body.retryAfterSeconds : undefined,
  );
}

/** Read-only match step: `GET /api/gitlab/projects/connect-candidates`. No per-project probing, never writes. */
export async function fetchProjectConnectCandidates(pattern: string, page?: number): Promise<ProjectConnectCandidates> {
  const query = `pattern=${encodeURIComponent(pattern)}${page === undefined ? "" : `&page=${encodeURIComponent(page)}`}`;
  const read = () => fetch(`/api/gitlab/projects/connect-candidates?${query}`, { credentials: "same-origin" });
  // Retry only the paginated search GET. HTTP errors (including 429) keep their own handling.
  const response = await read().catch(async (error: unknown) => {
    if (page === undefined || !(error instanceof TypeError)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      return await read();
    } catch (retryError) {
      if (!(retryError instanceof TypeError)) throw retryError;
      throw new Error("无法连接到服务，请检查网络后重试。", { cause: retryError });
    }
  });
  if (!response.ok) throw await projectConnectError(response, "仓库匹配失败");
  return response.json() as Promise<ProjectConnectCandidates>;
}

/**
 * Read-only probe step: `POST /api/gitlab/projects/connect-status` for at most
 * PROJECT_CONNECT_STATUS_BATCH ids. Rows the server could not decide come back
 * with `status: "unknown"` instead of failing the batch.
 */
export async function fetchProjectConnectStatus(projectIds: number[]): Promise<{ projects: ProjectConnectPreviewItem[] }> {
  const response = await fetch("/api/gitlab/projects/connect-status", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectIds }),
  });
  if (!response.ok) throw await projectConnectError(response, "仓库状态检测失败");
  return response.json() as Promise<{ projects: ProjectConnectPreviewItem[] }>;
}

/** Removes this deployment's webhook and the bot's direct membership (inherited access untouched). */
export async function disconnectProjects(projectIds: number[]): Promise<{ results: ProjectDisconnectResult[] }> {
  const response = await fetch("/api/gitlab/projects/disconnect", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectIds }),
  });
  if (!response.ok) throw await projectConnectError(response, "解除接入失败");
  return response.json() as Promise<{ results: ProjectDisconnectResult[] }>;
}

/** Writes only the confirmed ids; the server never re-expands a wildcard here. */
export async function connectProjects(projectIds: number[]): Promise<{ results: ProjectConnectResult[] }> {
  const response = await fetch("/api/gitlab/projects/connect", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectIds }),
  });
  if (!response.ok) throw await projectConnectError(response, "仓库接入失败");
  return response.json() as Promise<{ results: ProjectConnectResult[] }>;
}

export interface TaskStatusCounts {  all: number;
  running: number;
  blocked: number;
  failed: number;
  completed: number;
}

export interface TaskPage {
  tasks: Task[];
  /** Absent at the end of the queue. Opaque — pass it back verbatim. */
  nextCursor?: string;
  /** Whole-queue totals for the status tiles, not this page's. */
  statusCounts: TaskStatusCounts;
}

/** `GET /api/task-groups`: a page of whole MR / issue groups (docs/design/task-list-grouping.md). */
export interface TaskGroupPage {
  groups: TaskGroupSummary<Task>[];
  /** Absent at the end of the queue. Opaque — pass it back verbatim. */
  nextCursor?: string;
  /** Whole-queue row totals (review-view tasks excluded), not this page's. */
  statusCounts: TaskStatusCounts;
}

export interface TaskGroupTasks {
  /** Null when no row of the group matches the filter. */
  group: TaskGroupSummary<Task> | null;
  tasks: TaskGroupRow<Task>[];
}

export interface TaskGroupLocation {
  groupKey: string;
  /** The row the task shows as: a review-view task resolves to its review. */
  rowTaskId: string;
  group: TaskGroupSummary<Task> | null;
}

export async function fetchProjectStars(): Promise<number[]> {
  const response = await fetch("/api/project-stars", { credentials: "same-origin" });
  if (!response.ok) throw new ApiError(response.status, await errorMessage(response, "无法读取星标项目"));
  return ((await response.json()) as { projectIds: number[] }).projectIds;
}

export async function saveProjectStar(projectId: number, starred: boolean): Promise<void> {
  const response = await fetch(`/api/project-stars/${projectId}`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ starred }),
  });
  if (!response.ok) throw new ApiError(response.status, await errorMessage(response, "无法保存项目星标"));
}

function filterQuery(filter: string | undefined): string[] {
  return filter && filter !== "all" ? [`filter=${encodeURIComponent(filter)}`] : [];
}

function taskGroupQuery(filter: string | undefined, projectId: number | undefined, starred = false): string[] {
  const parts = filterQuery(filter);
  if (projectId !== undefined) parts.push(`project=${projectId}`);
  if (starred) parts.push("scope=starred");
  return parts;
}

export async function fetchTaskGroupPage(
  options: { filter?: string; cursor?: string; limit?: number; projectId?: number; kind?: "mr" | "issue"; starred?: boolean } = {},
): Promise<TaskGroupPage> {
  const parts = taskGroupQuery(options.filter, options.projectId, options.starred);
  if (options.kind) parts.push(`kind=${options.kind}`);
  if (options.cursor) parts.push(`cursor=${encodeURIComponent(options.cursor)}`);
  if (options.limit) parts.push(`limit=${encodeURIComponent(String(options.limit))}`);
  const query = parts.join("&");
  const response = await fetch(`/api/task-groups${query ? `?${query}` : ""}`, { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load tasks"));
  }
  return response.json() as Promise<TaskGroupPage>;
}

export async function fetchTaskGroupTasks(key: string, filter?: string, projectId?: number, starred = false): Promise<TaskGroupTasks> {
  const query = taskGroupQuery(filter, projectId, starred).join("&");
  const response = await fetch(
    `/api/task-groups/${encodeURIComponent(key)}/tasks${query ? `?${query}` : ""}`,
    { credentials: "same-origin" },
  );
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load task group"));
  }
  return response.json() as Promise<TaskGroupTasks>;
}

export async function locateTaskGroup(taskId: string, filter?: string, projectId?: number, starred = false): Promise<TaskGroupLocation> {
  const parts = [`task=${encodeURIComponent(taskId)}`, ...taskGroupQuery(filter, projectId, starred)];
  const response = await fetch(`/api/task-groups/locate?${parts.join("&")}`, { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to locate task"));
  }
  return response.json() as Promise<TaskGroupLocation>;
}

export async function fetchTaskPage(
  options: { filter?: string; cursor?: string; limit?: number } = {},
): Promise<TaskPage> {
  // Query built by hand rather than with the URL search-params API: this
  // module is asserted to contain no URL-parameter machinery at all
  // (tests/auth-boundary.test.ts), so credentials can never be bootstrapped
  // out of the page URL here.
  const parts: string[] = [];
  if (options.filter && options.filter !== "all") parts.push(`filter=${encodeURIComponent(options.filter)}`);
  if (options.cursor) parts.push(`cursor=${encodeURIComponent(options.cursor)}`);
  if (options.limit) parts.push(`limit=${encodeURIComponent(String(options.limit))}`);
  const query = parts.join("&");
  const response = await fetch(`/api/tasks${query ? `?${query}` : ""}`, { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load tasks"));
  }
  return response.json() as Promise<TaskPage>;
}

export type ReviewEvent = { projectId: number; noteId: number; mergeRequestIid: number; taskId: string };

export async function readReviewEvent(
  projectId: number, noteId: number, signal: AbortSignal,
): Promise<ReviewEvent | "missing" | "unmatched" | "blocked"> {
  const response = await fetch(`/api/projects/${projectId}/gitlab-notes/${noteId}`, {
    credentials: "same-origin", cache: "no-store", signal,
  });
  if (!response.ok) return "missing";
  const trace: {
    projectId: number; noteId: number; tasks: { id: string }[];
    events: { result: string; mergeRequestIid?: number; issueIid?: number; taskId?: string }[];
  } = await response.json();
  if (trace.projectId !== projectId || trace.noteId !== noteId) return "missing";
  const { events, tasks } = trace;
  if (events.some(event => event.result === "blocked:credential_scope_denied")) return "blocked";
  // Redeliveries may reference one task repeatedly. Never choose the latest of
  // several possible tasks, or treat a command on an issue as an MR review.
  const iid = events.find(event => event.result === "matched:review")?.mergeRequestIid;
  const taskId = tasks[0]?.id;
  const deliveries = events.filter(event => event.result === "queued" || event.result === "duplicate");
  if (!iid || !taskId || tasks.length !== 1 || !deliveries.length ||
    deliveries.some(event => event.issueIid || event.mergeRequestIid !== iid || event.taskId !== taskId)) {
    return "unmatched";
  }
  return { projectId, noteId, mergeRequestIid: iid, taskId };
}

export async function confirmReviewReceipt(task: Task, signal: AbortSignal, event?: ReviewEvent): Promise<boolean> {
  if (event) {
    if (event.projectId !== task.project.id || task.trigger !== "SLASH_REVIEW" ||
      task.id !== event.taskId || task.mergeRequest?.iid !== event.mergeRequestIid) return false;
    const target = await readReviewEvent(event.projectId, event.noteId, signal);
    if (typeof target === "string" || target.taskId !== event.taskId || target.mergeRequestIid !== event.mergeRequestIid) return false;
  }
  const response = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/review-receipt`, {
    credentials: "same-origin", cache: "no-store", signal,
  });
  if (!response.ok) return false;
  const receipt = await response.json();
  return receipt?.taskId === task.id && receipt.projectId === task.project.id &&
    receipt.mergeRequestIid === task.mergeRequest?.iid && receipt.headSha === task.headSha &&
    receipt.generation === (task.generation ?? 1) && Boolean(task.statusNoteId) && receipt.noteId === task.statusNoteId;
}

export async function fetchTaskDetail(taskId: string): Promise<TaskDetail> {
  const response = await fetch(`/api/tasks/${taskId}`, { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load task detail"));
  }
  return response.json() as Promise<TaskDetail>;
}

function tokenUsageUrl(projectId?: number, dates?: { from: string; to: string }, download = false) {
  const query = [
    dates && `from=${encodeURIComponent(dates.from)}&to=${encodeURIComponent(dates.to)}`,
    projectId !== undefined && `projectId=${projectId}`,
    download && "download=json",
  ].filter(Boolean).join("&");
  return query ? `/api/token-usage?${query}` : "/api/token-usage";
}

export async function fetchTokenUsageDashboard(projectId?: number): Promise<TokenUsageDashboard> {
  const response = await fetch(tokenUsageUrl(projectId), { credentials: "same-origin" });
  if (!response.ok) {
    throw new Error(await errorMessage(response, "Failed to load token usage"));
  }
  return response.json() as Promise<TokenUsageDashboard>;
}

export async function fetchTokenUsageRange(
  from: string, to: string, projectId?: number, signal?: AbortSignal,
): Promise<TokenUsageRange> {
  const response = await fetch(tokenUsageUrl(projectId, { from, to }), { credentials: "same-origin", signal });
  if (!response.ok) throw new Error(await errorMessage(response, "Failed to load token usage"));
  return response.json() as Promise<TokenUsageRange>;
}

export async function fetchTokenUsageExport(
  displayed: TokenUsageRange | TokenUsageDashboard, signal: AbortSignal,
  projectId?: number, dates?: { from: string; to: string },
): Promise<Blob | null> {
  // Re-authorize at download time. If access or the ledger changed, the user
  // must see the new report before exporting it. Overview comparisons roll with the clock.
  const response = await fetch(tokenUsageUrl(projectId, dates, true), { credentials: "same-origin", cache: "no-store", signal });
  if (!response.ok) throw new ApiError(response.status, "无法导出用量");
  const report = await response.json() as TokenUsageRange | TokenUsageDashboard;
  const comparable = (value: typeof displayed) => {
    if (!("periods" in value)) return JSON.stringify(value);
    const previous = new Set(Object.values(value.periods).map(period => period.previous));
    return JSON.stringify({ ...value, generatedAt: undefined }, function (key, field) {
      return key === "endAt" && previous.has(this) ? undefined : field;
    });
  };
  if (comparable(report) !== comparable(displayed)) return null;
  return new Blob([JSON.stringify(report)], { type: "application/json" });
}

export async function fetchTokenUsageTask(taskId: string, taskRef: string, signal: AbortSignal): Promise<TokenUsageTaskEvidence> {
  const response = await fetch(`/api/token-usage/tasks/${encodeURIComponent(taskRef)}?taskId=${encodeURIComponent(taskId)}`, {
    credentials: "same-origin", cache: "no-store", signal,
  });
  if (!response.ok) throw new ApiError(response.status, "无法读取执行记录");
  const result = await response.json() as TokenUsageTaskEvidence;
  if (result.taskRef !== taskRef || result.scope !== "retained_codex_responses_receipts") {
    throw new Error("无法核对执行记录");
  }
  return result;
}

/**
 * `GET /api/system/version-info` (系统设置 · 版本信息, deployment managers only). A hand-written
 * mirror of the server's `SystemVersionInfo`: a field the server could not read is absent.
 */
export interface SystemVersionInfo {
  server: { commit?: string; builtAt?: string; node: string; startedAt: string };
  backend: string;
  database?: { appliedCount: number; latestApplied: string; latestBundled?: string };
  runners: Array<{ agent: AgentName; image: string; imageId?: string; cliVersion?: string }>;
  codegraph?: string;
  gitlab?: { version: string; revision?: string };
}

export async function fetchSystemVersionInfo(): Promise<SystemVersionInfo> {
  const response = await fetch("/api/system/version-info", { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "读取版本信息失败"));
  }
  return response.json() as Promise<SystemVersionInfo>;
}

export async function fetchRunners(): Promise<RunnerStatusResponse> {
  const response = await fetch("/api/runners", { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load runners"));
  }
  return response.json() as Promise<RunnerStatusResponse>;
}

export async function fetchApprovals(): Promise<ApprovalItem[]> {
  const response = await fetch("/api/approvals", { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to load approvals"));
  }
  const data = (await response.json()) as { approvals: ApprovalItem[] };
  return data.approvals;
}

export async function archiveApproval(artifactId: string): Promise<void> {
  const response = await fetch(`/api/approvals/${encodeURIComponent(artifactId)}/archive`, {
    method: "POST",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to archive approval"));
  }
}

export async function rerunReview(
  taskId: string,
  options: { agent?: Task["agent"]; scope?: ReviewScope; integration?: boolean } = {},
): Promise<ReviewRerunResult> {
  const response = await fetch(`/api/tasks/${taskId}/review`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(options),
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to re-trigger review"));
  }
  return response.json() as Promise<ReviewRerunResult>;
}

export async function rerunTask(
  taskId: string,
  options: { agent?: Task["agent"]; scope?: ReviewScope; workspaceMode?: "inherit" | "fresh" } = {},
): Promise<TaskRerunResult> {
  const response = await fetch(`/api/tasks/${taskId}/rerun`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(options),
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to re-trigger task"));
  }
  return response.json() as Promise<TaskRerunResult>;
}

export async function cancelTask(taskId: string): Promise<boolean> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: "POST",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "Failed to cancel task"));
  }
  const receipt = await response.json();
  if (typeof receipt?.cancelled !== "boolean") throw new Error("Missing cancellation receipt");
  return receipt.cancelled;
}

export async function createSessionAttachToken(taskId: string): Promise<SessionAttachDetails> {
  const response = await fetch(`/api/tasks/${taskId}/session/token`, { method: "POST", credentials: "same-origin" });
  if (!response.ok) throw new ApiError(response.status, await errorMessage(response, "Failed to create CLI attach token"));
  return response.json() as Promise<SessionAttachDetails>;
}

export async function openTaskSession(taskId: string): Promise<NonNullable<TaskDetail["session"]>> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/session/open`, {
    method: "POST",
    credentials: "same-origin",
  });
  if (!response.ok) throw await sessionActionError(response, "开启会话失败");
  return ((await response.json()) as { session: NonNullable<TaskDetail["session"]> }).session;
}

export async function closeTaskSession(taskId: string, sessionId: string): Promise<NonNullable<TaskDetail["session"]>> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/session/close`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId }),
  });
  if (!response.ok) throw await sessionActionError(response, "关闭会话失败");
  return ((await response.json()) as { session: NonNullable<TaskDetail["session"]> }).session;
}

async function sessionActionError(response: Response, fallback: string): Promise<ApiError> {
  try {
    const body = await response.json() as { error?: unknown; reason?: unknown };
    return new ApiError(response.status, typeof body.error === "string" ? body.error : fallback,
      typeof body.reason === "string" ? body.reason : undefined);
  } catch {
    return new ApiError(response.status, fallback);
  }
}

// ---- MR review view (docs/design/review-view-design.md §6) ----

/** `GET /api/review-views/:id`; 404 once retention removed the view. */
export async function getReviewView(id: string): Promise<ReviewViewResponse> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}`, { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "审查视图加载失败"));
  }
  return response.json() as Promise<ReviewViewResponse>;
}

export async function rebuildReviewViewTypes(id: string, headSha: string, viewTaskId: string | null): Promise<void> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}/rebuild-types`, {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
    body: JSON.stringify({ headSha, viewTaskId }),
  });
  if (!response.ok) throw new ApiError(response.status, await errorMessage(response, "重建类型信息失败"));
}

/** Cold-starts a new `MR_REVIEW_VIEW` task; 409 `review_view_closed` once the MR ended. */
export async function regenerateReviewView(id: string): Promise<void> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}/regenerate`, {
    method: "POST",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "重新生成失败"));
  }
}

/** §20.8: tells the server the view page was opened. Best-effort: a failure changes nothing on the page. */
export async function reportReviewViewOpened(id: string): Promise<void> {
  try {
    await fetch(`/api/review-views/${encodeURIComponent(id)}/opened`, { method: "POST", credentials: "same-origin" });
  } catch {
    // Open tracking is statistics only.
  }
}

/** §20.5: starts a DEFERRED view on its first open; a view already started answers 200 with its status. */
export async function startReviewView(id: string): Promise<void> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}/start`, {
    method: "POST",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "开始生成失败"));
  }
}

/** The view for this task's revision; null until it exists. */
export async function fetchMergeRequestReviewView(
  projectId: number,
  mergeRequestIid: number,
  revision: { generation: number; headSha: string },
): Promise<MergeRequestReviewViewRef | null> {
  const query = `generation=${revision.generation}&headSha=${encodeURIComponent(revision.headSha)}`;
  const response = await fetch(`/api/merge-requests/${projectId}/${mergeRequestIid}/review-view?${query}`, { credentials: "same-origin" });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "审查视图入口加载失败"));
  }
  return response.json() as Promise<MergeRequestReviewViewRef>;
}

/** P3 (§6.3): approve or batch-adopt as the signed-in GitLab user. Callers gate on `capabilities`. */
export async function postReviewViewAction(id: string, action: ReviewViewAction): Promise<void> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}/actions`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(action),
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "审查动作提交失败"));
  }
}

/**
 * §6.1 / §15.1.7: the signed-in viewer's 已看 / 已决定 / fold state, each field
 * replacing the stored one. `keepalive` lets the last save outlive a closing tab.
 */
export async function putReviewViewViewer(id: string, state: ReviewViewViewerUpdate, keepalive = false): Promise<void> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}/viewer`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(state),
    keepalive,
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, "已看状态保存失败"));
  }
}

// ---- Review view versions and comparison (§15.3) ----

/** These routes answer in Chinese (`message`); the error code alone is only the fallback. */
async function compareErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string; message?: string };
    return body.message ?? body.error ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * §15.3.3 / §18.3.2: every version of every lifecycle generation of the MR, by
 * generation then version; expired ones (tombstones) included.
 */
export async function getReviewViewVersions(projectId: number, mergeRequestIid: number): Promise<ReviewViewVersion[]> {
  const response = await fetch(`/api/merge-requests/${projectId}/${mergeRequestIid}/review-views?generation=all`, { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await compareErrorMessage(response, "版本列表加载失败"));
  }
  return response.json() as Promise<ReviewViewVersion[]>;
}

/** §18.5 ④ the route and permission table of a view's head, from its code index. */
export async function getReviewViewRoutes(id: string): Promise<ReviewViewRouteTable> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}/routes`, { credentials: "same-origin" });
  if (!response.ok) throw new ApiError(response.status, "路由表加载失败");
  return response.json() as Promise<ReviewViewRouteTable>;
}

/** §15.3.4: the structural difference and range-diff of `fromId` → `id`, with the explanation if there is one. */
export async function getReviewViewCompare(id: string, fromId: string): Promise<ReviewViewCompareResponse> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}/compare?from=${encodeURIComponent(fromId)}`, { credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, await compareErrorMessage(response, "版本对比加载失败"));
  }
  return response.json() as Promise<ReviewViewCompareResponse>;
}

/** §15.3.4「生成说明」: 202 when a task was queued, 200 with the explanation already there or being made. */
export async function postReviewViewCompareExplanation(id: string, fromViewId: string): Promise<ReviewViewComparisonMeta> {
  const response = await fetch(`/api/review-views/${encodeURIComponent(id)}/compare/explanations`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fromViewId }),
  });
  if (!response.ok) {
    throw new ApiError(response.status, await compareErrorMessage(response, "生成说明失败"));
  }
  return ((await response.json()) as { comparison: ReviewViewComparisonMeta }).comparison;
}

// ---- Review view comments (§13.5; stored on GitLab, forwarded as the user) ----

async function reviewViewRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`/api/review-views/${path}`, {
    credentials: "same-origin",
    ...init,
    headers: init.body && typeof init.body === "string" ? { "content-type": "application/json", ...(init.headers ?? {}) } : init.headers,
  });
  if (!response.ok) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    throw new ApiError(response.status, commentErrorMessage(response.status, body));
  }
  return response;
}

const viewPath = (id: string, rest = "") => `${encodeURIComponent(id)}${rest}`;

/** §13.4: one file's hunks with their lines, for views whose GET left them out. */
export async function getReviewViewFile(id: string, fileId: string): Promise<ReviewViewFileResponse> {
  return (await reviewViewRequest(viewPath(id, `/files/${encodeURIComponent(fileId)}`))).json() as Promise<ReviewViewFileResponse>;
}

/** §19.3.3: a comparison diff of the view; `{ status: "PENDING" }` (202) while it is being computed. */
export async function getReviewViewComparison(id: string, fromSha: string, toSha: string, retry = false): Promise<ReviewViewDiffResponse> {
  // Built by hand: the web client never parses URL query strings (auth boundary test).
  const query = `from=${encodeURIComponent(fromSha)}&to=${encodeURIComponent(toSha)}${retry ? "&retry=1" : ""}`;
  return (await reviewViewRequest(viewPath(id, `/diffs?${query}`))).json() as Promise<ReviewViewDiffResponse>;
}

/** §19.3.5: one file of a READY comparison diff, with the view's hover slice where it fits. */
export async function getReviewViewComparisonFile(id: string, fromSha: string, toSha: string, fileId: string): Promise<ReviewViewFileResponse> {
  const query = `from=${encodeURIComponent(fromSha)}&to=${encodeURIComponent(toSha)}`;
  return (await reviewViewRequest(viewPath(id, `/diffs/files/${encodeURIComponent(fileId)}?${query}`))).json() as Promise<ReviewViewFileResponse>;
}

/** §18.9.3: lines `start..end` of a text file of the view's diff, clamped to the file. */
export async function getReviewViewFileLines(
  id: string,
  fileId: string,
  side: "old" | "new",
  start: number,
  end: number,
  ends?: { fromSha: string; toSha: string },
): Promise<ReviewViewFileLines> {
  // §19.3.5: a comparison's file is read at the comparison's own ends.
  const query = `side=${side}&start=${Math.trunc(start)}&end=${Math.trunc(end)}${ends ? `&from=${encodeURIComponent(ends.fromSha)}&to=${encodeURIComponent(ends.toSha)}` : ""}`;
  return (await reviewViewRequest(viewPath(id, `/files/${encodeURIComponent(fileId)}/lines?${query}`))).json() as Promise<ReviewViewFileLines>;
}

/** §18.8.14 which definition the peek asks for: a token of a file's slice, or a symbol it reaches. */
export interface ReviewViewDefinitionRequest {
  fileId: string;
  side: "new" | "old";
  token: number | "file";
  symbol?: string;
  /** File and token ids belong to this saved comparison when present. */
  comparison?: { fromSha: string; toSha: string };
  /** Explicit lines (「向上 / 向下加载 50 行」); without them the server picks the window. */
  start?: number;
  end?: number;
}

/** §18.8.14 404 `definition_unavailable`: why there is no source to show. */
export class DefinitionUnavailableError extends ApiError {
  constructor(readonly reason: ReviewViewDefinitionUnavailable) {
    super(404, reason === "no_source" ? "源码未随类型信息保存" : reason === "not_current" ? "历史版本不提供类型信息" : "没有定义位置");
    this.name = "DefinitionUnavailableError";
  }
}

/** §18.8.14 the source of a definition, for the peek panel. */
export async function getReviewViewDefinition(id: string, request: ReviewViewDefinitionRequest): Promise<ReviewViewDefinitionSource> {
  const parts = definitionQuery(request);
  if (request.start !== undefined && request.end !== undefined) parts.push(`start=${Math.trunc(request.start)}`, `end=${Math.trunc(request.end)}`);
  const response = await fetch(`/api/review-views/${viewPath(id, `/definition?${parts.join("&")}`)}`, { credentials: "same-origin" });
  if (!response.ok) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    const reason = (body as { error?: unknown; reason?: unknown } | undefined)?.reason;
    if (response.status === 404 && (body as { error?: unknown } | undefined)?.error === "definition_unavailable" && (reason === "no_def" || reason === "no_source" || reason === "not_current")) {
      throw new DefinitionUnavailableError(reason);
    }
    throw new ApiError(response.status, commentErrorMessage(response.status, body));
  }
  return response.json() as Promise<ReviewViewDefinitionSource>;
}

/** §18.8.18 404 `references_unavailable`: why a token has no references to list. */
export class ReferencesUnavailableError extends ApiError {
  constructor(readonly reason: ReviewViewReferencesUnavailable) {
    super(404, reason === "old_side" || reason === "missing_index" ? "没有匹配该提交的引用索引" : reason === "not_current" ? "历史版本不提供类型信息" : "没有定义位置");
    this.name = "ReferencesUnavailableError";
  }
}

/** The definition route's query (`fileId`, `side`, `token`, `symbol`), built by hand (tests/auth-boundary.test.ts). */
function definitionQuery(request: ReviewViewDefinitionRequest): string[] {
  const parts = [`fileId=${encodeURIComponent(request.fileId)}`, `side=${request.side}`, `token=${request.token === "file" ? "file" : Math.trunc(request.token)}`];
  if (request.symbol !== undefined) parts.push(`symbol=${encodeURIComponent(request.symbol)}`);
  if (request.comparison) parts.push(`from=${encodeURIComponent(request.comparison.fromSha)}`, `to=${encodeURIComponent(request.comparison.toSha)}`);
  return parts;
}

async function referencesFailure(response: Response): Promise<never> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const reason = (body as { reason?: unknown } | undefined)?.reason;
  if (response.status === 404 && (body as { error?: unknown } | undefined)?.error === "references_unavailable" && (reason === "no_def" || reason === "old_side" || reason === "missing_index" || reason === "not_current")) {
    throw new ReferencesUnavailableError(reason);
  }
  throw new ApiError(response.status, commentErrorMessage(response.status, body));
}

/** §18.8.18 who uses the definition of a token (or a symbol it reaches), for the peek's「引用」tab. */
export async function getReviewViewReferences(id: string, request: ReviewViewDefinitionRequest, retry = false): Promise<ReviewViewReferences> {
  // §18.8.18 `retry`: the reader asked again (「稍后重试」) — an on-demand fallback that failed runs once more.
  const query = [...definitionQuery(request), ...(retry ? ["retry=1"] : [])];
  const response = await fetch(`/api/review-views/${viewPath(id, `/references?${query.join("&")}`)}`, { credentials: "same-origin" });
  if (!response.ok) return referencesFailure(response);
  return response.json() as Promise<ReviewViewReferences>;
}

/** §18.8.21 a component's documentation page, as the hover task stored it. */
export async function getReviewViewComponentDoc(id: string, key: string): Promise<ReviewViewComponentDoc> {
  const response = await fetch(`/api/review-views/${viewPath(id, `/component-docs/${encodeURIComponent(key)}`)}`, { credentials: "same-origin" });
  if (!response.ok) throw new ApiError(response.status, response.status === 404 ? "文档不在了（视图已更新或已重新生成）" : `HTTP ${response.status}`);
  return response.json() as Promise<ReviewViewComponentDoc>;
}

/** §18.8.18 the source around one place (by path and line, one of the definition's places) of its references. */
export async function getReviewViewReferenceSource(
  id: string,
  request: ReviewViewDefinitionRequest & { path: string; line: number },
): Promise<ReviewViewDefinitionSource> {
  const parts = [...definitionQuery(request), `path=${encodeURIComponent(request.path)}`, `line=${Math.trunc(request.line)}`];
  if (request.start !== undefined && request.end !== undefined) parts.push(`start=${Math.trunc(request.start)}`, `end=${Math.trunc(request.end)}`);
  const response = await fetch(`/api/review-views/${viewPath(id, `/references/source?${parts.join("&")}`)}`, { credentials: "same-origin" });
  if (!response.ok) return referencesFailure(response);
  return response.json() as Promise<ReviewViewDefinitionSource>;
}

/** §18.14.9 the source a `source` evidence cites (at the view's head), with context or explicit lines. */
export async function getReviewViewEvidenceSource(id: string, evidenceId: string, range?: { start: number; end: number }): Promise<ReviewViewDefinitionSource> {
  const query = range ? `?start=${Math.trunc(range.start)}&end=${Math.trunc(range.end)}` : "";
  const response = await fetch(`/api/review-views/${viewPath(id, `/evidence/${encodeURIComponent(evidenceId)}/source${query}`)}`, { credentials: "same-origin" });
  if (!response.ok) return referencesFailure(response);
  return response.json() as Promise<ReviewViewDefinitionSource>;
}

/**
 * §18.8.19 a lookup in the definition peek's whole file. 202 (`pending`) and
 * 429 (`busy`) come back as answers with their status, not as errors.
 */
export async function postReviewViewLookup(id: string, request: ReviewViewLookupRequest): Promise<{ httpStatus: number; body: ReviewViewLookupResponse }> {
  const response = await fetch(`/api/review-views/${viewPath(id, "/lookup")}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  if (response.ok || response.status === 429) return { httpStatus: response.status, body: (await response.json()) as ReviewViewLookupResponse };
  if (response.status === 404) return { httpStatus: 404, body: { status: "unavailable", reason: "这个视图不是当前版本，或这个文件不能查询" } };
  throw new ApiError(response.status, commentErrorMessage(response.status, undefined));
}

export async function getReviewViewDiscussions(id: string): Promise<ReviewViewDiscussionsResponse> {
  return (await reviewViewRequest(viewPath(id, "/discussions"))).json() as Promise<ReviewViewDiscussionsResponse>;
}

export async function getReviewViewDrafts(id: string): Promise<ReviewViewDraft[]> {
  return (await reviewViewRequest(viewPath(id, "/drafts"))).json() as Promise<ReviewViewDraft[]>;
}

export async function postReviewViewComment(id: string, request: ReviewViewCommentRequest): Promise<ReviewViewCommentResult> {
  return (await reviewViewRequest(viewPath(id, "/comments"), { method: "POST", body: JSON.stringify(request) })).json() as Promise<ReviewViewCommentResult>;
}

export async function postReviewViewReply(id: string, discussionId: string, body: string, draft: boolean): Promise<ReviewViewCommentResult> {
  return (await reviewViewRequest(viewPath(id, `/discussions/${encodeURIComponent(discussionId)}/notes`), {
    method: "POST",
    body: JSON.stringify({ body, draft }),
  })).json() as Promise<ReviewViewCommentResult>;
}

export async function resolveReviewViewDiscussion(id: string, discussionId: string, resolved: boolean): Promise<void> {
  await reviewViewRequest(viewPath(id, `/discussions/${encodeURIComponent(discussionId)}`), { method: "PUT", body: JSON.stringify({ resolved }) });
}

export async function updateReviewViewNote(id: string, noteId: string, body: string): Promise<void> {
  await reviewViewRequest(viewPath(id, `/notes/${encodeURIComponent(noteId)}`), { method: "PUT", body: JSON.stringify({ body }) });
}

export async function deleteReviewViewNote(id: string, noteId: string): Promise<void> {
  await reviewViewRequest(viewPath(id, `/notes/${encodeURIComponent(noteId)}`), { method: "DELETE" });
}

export async function updateReviewViewDraft(id: string, draftId: string, body: string): Promise<void> {
  await reviewViewRequest(viewPath(id, `/drafts/${encodeURIComponent(draftId)}`), { method: "PUT", body: JSON.stringify({ body }) });
}

export async function deleteReviewViewDraft(id: string, draftId: string): Promise<void> {
  await reviewViewRequest(viewPath(id, `/drafts/${encodeURIComponent(draftId)}`), { method: "DELETE" });
}

/** §13.8-4: bulk_publish, then the optional summary as a plain MR note. */
export async function publishReviewViewDrafts(id: string, request: ReviewViewPublishRequest): Promise<void> {
  await reviewViewRequest(viewPath(id, "/drafts/publish"), { method: "POST", body: JSON.stringify(request) });
}

export async function renderReviewViewMarkdown(id: string, text: string): Promise<string> {
  const body = (await (await reviewViewRequest(viewPath(id, "/markdown"), { method: "POST", body: JSON.stringify({ text }) })).json()) as { html?: string };
  return body.html ?? "";
}

export async function addReviewViewAward(id: string, noteId: string, name: string): Promise<void> {
  await reviewViewRequest(viewPath(id, `/notes/${encodeURIComponent(noteId)}/award_emoji`), { method: "POST", body: JSON.stringify({ name }) });
}

export async function removeReviewViewAward(id: string, noteId: string, name: string): Promise<void> {
  await reviewViewRequest(viewPath(id, `/notes/${encodeURIComponent(noteId)}/award_emoji?name=${encodeURIComponent(name)}`), { method: "DELETE" });
}

/**
 * Uploads one attachment as the user (multipart field `file`). XHR rather
 * than fetch for upload progress; GitLab's refusal (size limit, type) comes
 * back as GitLab worded it.
 */
export function uploadReviewViewFile(
  id: string,
  file: File,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
): Promise<ReviewViewUpload> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api/review-views/${viewPath(id, "/uploads")}`);
    request.withCredentials = true;
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    request.onload = () => {
      let body: unknown;
      try {
        body = JSON.parse(request.responseText);
      } catch {
        body = undefined;
      }
      if (request.status >= 200 && request.status < 300) resolve(body as ReviewViewUpload);
      else reject(new ApiError(request.status, commentErrorMessage(request.status, body)));
    };
    request.onerror = () => reject(new ApiError(0, "网络错误，附件没有上传"));
    request.onabort = () => reject(new ApiError(0, "已取消上传"));
    signal?.addEventListener("abort", () => request.abort(), { once: true });
    const form = new FormData();
    form.append("file", file, file.name);
    request.send(form);
  });
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string; message?: string };
    return body.error ?? body.message ?? fallback;
  } catch {
    return fallback;
  }
}

// ---- Agent credential scope (#82): targets and bindings ----

export type CredentialTargetKind = "project" | "group" | "system";

export interface CredentialTargetItem {
  kind: "project" | "group";
  ref: string;
  label: string;
  /** Absent for groups: `GET /groups` does not report the caller's own level. */
  accessLevel?: number;
  bindingCount: number;
}

/** Outbound projection of a binding; carries no secret material by construction. */
export interface CredentialBinding {
  primary?: boolean;
  projectFallback?: boolean;
  fallbackIds?: string[];
  revision?: string;
  id: string;
  credentialId: string;
  label: string;
  ownerUsername: string;
  ownerGitlabUserId: number;
  agent?: AgentName;
  /** Runner slot selected by this binding; absent only on legacy rows. */
  runnerAgent?: AgentName;
  method: CredentialMethod;
  modelMapping?: Record<string, string>;
  modelSlots?: Array<{ key: string; label: string; defaultModel: string; model?: string; required?: boolean }>;
  verifiedOk?: boolean;
  disabledReason?: string;
  quota?: import("@ci-agent/shared").CredentialQuota;
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
  quotaState?: "ok" | "exhausted" | "reserved";
  /** Exact-scope winner after server-side owner and membership checks. */
  effective?: boolean;
  /** Runners that selected this binding; unlike effective, preserves legacy wildcard eligibility per runner. */
  effectiveForAgents?: AgentName[];
  targetKind: CredentialTargetKind;
  targetRef?: string;
  targetLabel?: string;
  boundByUserId: number;
  boundAt: string;
}

export type BindingTarget =
  | { kind: "project"; ref: string }
  | { kind: "group"; ref: string }
  | { kind: "system" };

/**
 * The one place a target becomes a URL. A group ref is a `full_path` containing
 * slashes, so it must be percent-encoded into the single path segment the
 * server matches on — an unencoded one silently addresses a different route.
 */
export function bindingBasePath(target: BindingTarget): string {
  if (target.kind === "project") return `/api/projects/${encodeURIComponent(target.ref)}/credential-bindings`;
  if (target.kind === "group") return `/api/groups/${encodeURIComponent(target.ref)}/credential-bindings`;
  return "/api/system/credential-bindings";
}

export async function fetchCredentialTargets(
  kind: "project" | "group",
  page = 1,
  search = "",
): Promise<{ targets: CredentialTargetItem[]; truncated: boolean; nextPage?: number }> {
  const normalizedSearch = search.trim();
  const query = `kind=${kind}&page=${page}${normalizedSearch ? `&search=${encodeURIComponent(normalizedSearch)}` : ""}`;
  const response = await fetch(`/api/credential-targets?${query}`, { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取可绑定范围");
  return response.json() as Promise<{ targets: CredentialTargetItem[]; truncated: boolean; nextPage?: number }>;
}

/**
 * Scopes that already carry a credential and that the caller may bind on.
 * Read straight from the bindings table server-side, so it does not depend on
 * how far the picker's own paging has walked. `degraded` means GitLab could
 * not answer for at least one scope, i.e. the list may be short.
 */
export async function fetchBoundCredentialTargets(): Promise<{
  targets: CredentialTargetItem[];
  degraded: boolean;
}> {
  const response = await fetch("/api/credential-targets/bound", { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取已绑定范围");
  return response.json() as Promise<{ targets: CredentialTargetItem[]; degraded: boolean }>;
}

export type CredentialDistributionMode = import("@ci-agent/shared").CredentialDistributionMode;
export type CredentialDistributionMap = import("@ci-agent/shared").CredentialDistributionMap;

export interface InheritedFallbackItem {
  id: string;
  label: string;
  ownerUsername?: string;
  method: CredentialMethod;
  quota?: import("@ci-agent/shared").CredentialQuota;
  reserveQuotaPercent?: number;
  reserveQuotaWeeklyPercent?: number;
  quotaState: "ok" | "exhausted" | "reserved";
}

export interface InheritedFallbackLayer {
  source: "group" | "system";
  layerRef?: string;
  distributionMode?: CredentialDistributionMode;
  activeFallback: boolean;
  availableCount: number;
  totalCount: number;
  items: InheritedFallbackItem[];
}

export interface CredentialBindingsResponse {
  bindings: CredentialBinding[];
  canUnbindOthers: boolean;
  canPrioritize?: boolean;
  exhaustedAgents?: AgentName[];
  projectFallbackAgents?: AgentName[];
  distributionModes?: CredentialDistributionMap;
  inheritedFallbacks?: Partial<Record<AgentName, InheritedFallbackLayer[]>>;
}

export async function fetchCredentialBindings(
  target: BindingTarget,
): Promise<CredentialBindingsResponse> {
  const response = await fetch(bindingBasePath(target), { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取凭证绑定");
  return response.json() as Promise<CredentialBindingsResponse>;
}

export async function updateCredentialDistribution(
  target: Exclude<BindingTarget, { kind: "system" }>,
  runnerAgent: AgentName,
  mode: CredentialDistributionMode,
): Promise<{ distributionModes: CredentialDistributionMap }> {
  const path = target.kind === "project"
    ? `/api/projects/${encodeURIComponent(target.ref)}/credential-distribution`
    : `/api/groups/${encodeURIComponent(target.ref)}/credential-distribution`;
  const response = await fetch(path, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runnerAgent, mode }),
  });
  if (!response.ok) throw await codedError(response, "保存负载分布策略失败");
  return response.json() as Promise<{ distributionModes: CredentialDistributionMap }>;
}

export async function orderCredentialFallbacks(target: BindingTarget, primary: CredentialBinding, ids: string[]) {
  const response = await fetch(`${bindingBasePath(target)}/${encodeURIComponent(primary.id)}/fallbacks`, {
    method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids, revision: primary.revision }),
  });
  if (!response.ok) throw await codedError(response, "保存兜底顺序失败");
}

export async function createCredentialBinding(
  target: BindingTarget,
  credentialId: string,
  runnerAgent?: AgentName,
  asFallback = false,
  resumeId?: string,
): Promise<CredentialBinding> {
  const response = await fetch(bindingBasePath(target), {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credentialId, ...(resumeId ? { resumeId } : {}), ...(asFallback ? { asFallback } : {}), ...(runnerAgent ? { runnerAgent } : {}) }),
  });
  if (!response.ok) throw await codedError(response, "绑定失败");
  return response.json() as Promise<CredentialBinding>;
}

export async function prioritizeCredentialBinding(
  target: BindingTarget,
  bindingId: string,
  runnerAgent?: AgentName,
): Promise<CredentialBinding> {
  const response = await fetch(`${bindingBasePath(target)}/${encodeURIComponent(bindingId)}/priority`, {
    ...(runnerAgent ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ runnerAgent }) } : {}),
    method: "PUT",
    credentials: "same-origin",
  });
  if (!response.ok) throw await codedError(response, "切换凭证失败");
  return response.json() as Promise<CredentialBinding>;
}

export async function updateCredentialBindingModelMapping(
  target: BindingTarget,
  bindingId: string,
  models: Record<string, string> | null,
): Promise<CredentialBinding> {
  const response = await fetch(`${bindingBasePath(target)}/${encodeURIComponent(bindingId)}/model-mapping`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models }),
  });
  if (!response.ok) throw await codedError(response, "保存模型映射失败");
  return response.json() as Promise<CredentialBinding>;
}

export async function saveBindingModelMapping(
  target: BindingTarget,
  bindingId: string,
  models: Record<string, string>,
  prioritizeAfterSave: boolean,
): Promise<CredentialBinding> {
  const updated = await updateCredentialBindingModelMapping(target, bindingId, models);
  if (prioritizeAfterSave) await prioritizeCredentialBinding(target, bindingId);
  return updated;
}

export async function fetchCredentialBindingModels(
  target: BindingTarget,
  bindingId: string,
  refresh = false,
): Promise<{ models: CopilotCatalogModel[]; fetchedAt: string }> {
  const suffix = refresh ? "?refresh=1" : "";
  const response = await fetch(
    `${bindingBasePath(target)}/${encodeURIComponent(bindingId)}/models${suffix}`,
    { credentials: "same-origin" },
  );
  if (!response.ok) throw await codedError(response, "获取模型列表失败");
  return response.json() as Promise<{ models: CopilotCatalogModel[]; fetchedAt: string }>;
}

export async function deleteCredentialBinding(target: BindingTarget, bindingId: string, revision?: string): Promise<void> {
  const response = await fetch(`${bindingBasePath(target)}/${encodeURIComponent(bindingId)}`, {
    method: "DELETE",
    ...(revision ? { headers: { "If-Match": `"${revision}"` } } : {}),
    credentials: "same-origin",
  });
  if (!response.ok) throw await codedError(response, "解绑失败");
}

const BINDING_ERROR_TEXT: Record<string, string> = {
  oauth_required: "本部署未启用 GitLab OAuth，凭证绑定不可用",
  forbidden: "你在该作用域没有 Developer 及以上权限",
  access_check_unavailable: "暂时无法向 GitLab 确认凭证访问权限，请稍后重试",
  not_credential_owner: "只能绑定自己的凭证",
  not_binding_owner: "只能解绑自己的绑定",
  credential_disabled: "该凭证已失效，请先在「我的凭证」中处理",
  binding_exists: "该凭证已绑定到此作用域",
  binding_not_found: "该记录已不存在，列表已刷新",
  credential_not_found: "该记录已不存在，列表已刷新",
  unauthorized: "登录已失效，请重新登录",
  invalid_request: "请求参数不合法",
};

export function bindingErrorMessage(error: unknown): string {
  const code = error instanceof CodedApiError ? error.code : undefined;
  if (code && BINDING_ERROR_TEXT[code]) return BINDING_ERROR_TEXT[code]!;
  return error instanceof Error ? error.message : String(error);
}

// ---- Run preferences (#82 P1b-5) ----

export type PreferenceScope =
  | { kind: "project"; ref: string }
  | { kind: "group"; ref: string }
  | { kind: "system" };

export interface PreferenceChoice {
  model: string | null;
  effort: string | null;
}

export interface PreferenceView {
  projectPath?: string;
  readOnly?: true;
  /** Effective project/group credential routes, including inherited Provider bindings. */
  providerRoutedAgents?: AgentName[];
  scopeKind: "project" | "group" | "system";
  scopeRef: string | null;
  defaultAgent: AgentName | null;
  perAgent: Partial<Record<AgentName, PreferenceChoice>> | null;
  updatedByUserId: number | null;
  updatedAt: string | null;
  preferenceMirrorFailed?: true;
  /** Per legacy target, not a bare boolean: one half may have landed. */
  legacyMirrorSkipped?: { models?: true; defaultAgent?: true };
  effectiveSource?: {
    defaultAgent: "row" | "legacyFile" | "unset";
    perAgent: Partial<Record<AgentName, "row" | "legacyFile" | "unset">>;
  };
  legacyRowShadowed?: true;
  /** False: a preference saved on project/group does not reach a launch. */
  layeredPreferenceEffective: boolean;
  /** The false above is an in-process mirror degradation, not the mode. */
  preferenceMirrorDegraded?: true;
}

export type PreferenceSource =
  | { scopeKind: "project" | "group" | "system"; scopeRef: string | null }
  | { scopeKind: "default"; scopeRef: null };

export interface EffectivePreferenceView {
  defaultAgent: { value: AgentName | null; source: PreferenceSource };
  perAgent: Partial<Record<AgentName, {
    model: { value: string | null; source: PreferenceSource };
    effort: { value: string | null; source: PreferenceSource };
  }>>;
  chain: Array<{ scopeKind: string; scopeRef: string | null }>;
  groupPathMissing?: true;
  layeredPreferenceEffective: boolean;
  preferenceMirrorDegraded?: true;
}

export interface PreferenceBody {
  defaultAgent: AgentName | null;
  perAgent: Partial<Record<AgentName, PreferenceChoice | null>>;
}

export type ScopedPreferencePatch =
  | { field: "defaultAgent"; value: AgentName | null }
  | { agent: AgentName; field: "model" | "effort"; value: string | null };

/** One agent's row in the form, before it is turned into the wire shape. */
export interface PreferenceDraftChoice {
  model: string;
  effort: string;
}

export interface PreferenceDraft {
  defaultAgent: AgentName | "";
  perAgent: Record<AgentName, PreferenceDraftChoice>;
}

export const PREFERENCE_AGENTS: readonly AgentName[] = ["codex", "claude", "opencode"];

/**
 * The one place a preference scope becomes a URL. A group ref is a `full_path`
 * with slashes and must land in a single path segment, same rule as
 * `bindingBasePath`.
 */
export function preferencePath(scope: PreferenceScope): string {
  if (scope.kind === "project") return `/api/preferences/project/${encodeURIComponent(scope.ref)}`;
  if (scope.kind === "group") return `/api/preferences/group/${encodeURIComponent(scope.ref)}`;
  return "/api/preferences/system";
}

export async function promptLanguageSettings(scope: PreferenceScope, promptLanguage?: PromptLanguage | null): Promise<PromptLanguageSettings> {
  const response = await fetch(preferencePath(scope) + "/prompt-language", {
    credentials: "same-origin",
    ...(promptLanguage !== undefined ? {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ promptLanguage }),
    } : {}),
  });
  if (!response.ok) throw await codedError(response, "无法读取或保存输出语言");
  return response.json() as Promise<PromptLanguageSettings>;
}

export async function previewPromptLanguage(scope: PreferenceScope, choice: PromptLanguage | null, signal: AbortSignal) {
  const response = await fetch(preferencePath(scope) + "/prompt-language?preview=" + (choice ?? "inherit"), {
    credentials: "same-origin", cache: "no-store", signal,
  });
  if (!response.ok) throw new CodedApiError(response.status, "暂时无法预览输出语言。");
  return response.json() as Promise<PromptLanguagePreview>;
}

export async function fetchPreference(scope: PreferenceScope): Promise<PreferenceView> {
  const response = await fetch(preferencePath(scope), { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取运行偏好");
  return response.json() as Promise<PreferenceView>;
}

export function savePreference(scope: PreferenceScope, body: PreferenceBody): Promise<PreferenceView>;
export function savePreference(scope: Exclude<PreferenceScope, { kind: "system" }>, body: ScopedPreferencePatch): Promise<PreferenceView>;
export async function savePreference(scope: PreferenceScope, body: PreferenceBody | ScopedPreferencePatch): Promise<PreferenceView> {
  const response = await fetch(preferencePath(scope), {
    method: "field" in body ? "PATCH" : "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await codedError(response, "保存运行偏好失败");
  return response.json() as Promise<PreferenceView>;
}

/** GitLab confirms the parent and its access independently on the server. */
export async function fetchEffectivePreference(
  params: { projectId?: string; groupPath?: string },
): Promise<EffectivePreferenceView> {
  const suffix = params.projectId ? `?projectId=${encodeURIComponent(params.projectId)}`
    : params.groupPath ? `?groupPath=${encodeURIComponent(params.groupPath)}` : "";
  const response = await fetch(`/api/preferences/effective${suffix}`, { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取生效偏好");
  return response.json() as Promise<EffectivePreferenceView>;
}

const PREFERENCE_ERROR_TEXT: Record<string, string> = {
  oauth_required: "本部署未启用 GitLab OAuth，该作用域的运行偏好不可用",
  oauth_required_for_scope: "本部署未启用 GitLab OAuth，无法解析项目/群组层偏好",
  forbidden: "你在该范围没有 Developer 及以上权限",
  access_check_unavailable: "暂时无法向 GitLab 校验你的权限，请稍后重试",
  legacy_file_unavailable: "服务端 models.json 不可读，请检查部署",
  default_agent_unavailable: "服务端未配置 PROVIDER_AUTH_DIR，选择无法持久化",
  unauthorized: "登录已失效，请重新登录",
  invalid_request: "请求参数不合法",
};

export function preferenceErrorMessage(error: unknown): string {
  const code = error instanceof CodedApiError ? error.code : undefined;
  if (code && PREFERENCE_ERROR_TEXT[code]) return PREFERENCE_ERROR_TEXT[code]!;
  return error instanceof Error ? error.message : String(error);
}

export function emptyPreferenceDraft(): PreferenceDraft {
  return {
    defaultAgent: "",
    perAgent: {
      codex: { model: "", effort: "" },
      claude: { model: "", effort: "" },
      opencode: { model: "", effort: "" },
    },
  };
}

export function preferenceDraftFromView(view: PreferenceView): PreferenceDraft {
  const draft = emptyPreferenceDraft();
  draft.defaultAgent = view.defaultAgent ?? "";
  for (const agent of Object.keys(view.perAgent ?? {}) as AgentName[]) {
    const choice = view.perAgent?.[agent];
    draft.perAgent[agent] = { model: choice?.model ?? "", effort: choice?.effort ?? "" };
  }
  return draft;
}

/**
 * PUT replaces the whole scope, so every agent key is spelled out: submitting
 * only the dirty ones would clear whatever another field holds. An agent with
 * neither value is `null` — "no choice on this layer", not an empty choice.
 */
export function preferenceBodyFromDraft(
  draft: PreferenceDraft,
  _scopeKind: PreferenceScope["kind"],
): PreferenceBody {
  const perAgent: PreferenceBody["perAgent"] = {};
  for (const agent of Object.keys(draft.perAgent) as AgentName[]) {
    const model = draft.perAgent[agent]?.model.trim() ?? "";
    const effort = draft.perAgent[agent]?.effort.trim() ?? "";
    perAgent[agent] = model || effort ? { model: model || null, effort: effort || null } : null;
  }
  // `defaultAgent` is always present, including for the system scope, whose
  // route rejects a body that omits it.
  return { defaultAgent: draft.defaultAgent || null, perAgent };
}

// ---------------------------------------------------------------------------
// Skill packages (prompt-skill-separation stage 3)
// ---------------------------------------------------------------------------

export interface SkillManifestEntry {
  name: string;
  description?: string;
  path: string;
}

/** Who a package belongs to: global (admins), a GitLab group (its Maintainers), or one user. */
export type SkillPackageScope = "global" | "group" | "personal";

export interface SkillPackage {
  name: string;
  /** "system" for a global package, else the registrant's username. */
  owner: string;
  scope: SkillPackageScope;
  /** The owning group's full path; set for group packages only. */
  ownerGroupPath: string | null;
  /**
   * Set for one plugin of a marketplace registration (D18). Packages sharing
   * `groupId` came from one registration and are managed as a group.
   */
  marketplace: { name: string; plugin: string | null; groupId: string } | null;
  kind: "git" | "dir" | "npm";
  location: string;
  ref: string | null;
  subdir: string | null;
  description: string | null;
  status: "active" | "delisted";
  currentSha: string | null;
  skills: SkillManifestEntry[];
  warnings: string[];
  lastSyncedAt: string | null;
  lastError: string | null;
  /** Set on soft-deleted packages (listed with `deleted: true`); the name is reserved 30 days from here. */
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  canManage: boolean;
  /** Packages list only: how many binding scopes name this package (all scopes, readable or not). */
  referenceCount?: number;
  /** Packages list only: references pinned to a version other than the current one. */
  outdatedPinCount?: number;
}

/** One slot or on-demand skill entry naming a package, with the version it is pinned to. */
export interface SkillReferenceEntry {
  /** A role slot id; absent for an on-demand skill. */
  role?: string;
  skill: string;
  pinnedSha?: string;
}

/** A binding scope that names a package, entry by entry (`GET …/sources/:name/references`). */
export interface SkillPackageReferenceDetail {
  scopeKind: "project" | "group" | "system";
  scopeRef?: string;
  /** Project scopes: `path_with_namespace`, when GitLab answered. */
  projectPath?: string;
  slots: SkillReferenceEntry[];
  extraSkills: SkillReferenceEntry[];
}

export interface SkillPackageReferences {
  name: string;
  currentSha: string | null;
  references: SkillPackageReferenceDetail[];
  /** Scopes the caller may not read; only counted. */
  hiddenCount: number;
}

/** Who holds a package name, as the registration preview reports it. */
export interface SkillNameHolder {
  name: string;
  scope: SkillPackageScope;
  owner: string;
  ownerGroupPath?: string;
}

export type SkillNameStatus =
  | { state: "available" }
  | { state: "restorable" }
  | { state: "invalid"; message: string }
  | { state: "duplicate" }
  | { state: "taken"; holder: SkillNameHolder }
  | { state: "reserved"; holder: SkillNameHolder; reservedUntil: string; canPurge: boolean };

export interface InspectedSkillPackage {
  plugin?: string;
  description?: string;
  subdir?: string;
  packageName?: string;
  hasSkills: boolean;
  skills: SkillManifestEntry[];
  warnings: string[];
  error?: string;
  nameStatus?: SkillNameStatus;
}

/** `POST …/sources/inspect`: what registering would do, without registering. */
export interface SkillSourceInspection {
  kind: "marketplace" | "package";
  fetchedVersion: string;
  /** The package name, or the marketplace prefix; suggested when none was sent. */
  name: string;
  marketplace?: { name: string; warnings: string[]; registeredAs?: string };
  packages: InspectedSkillPackage[];
  registrable: boolean;
}

/** Registering a marketplace repository yields one package per plugin (D18). */
export interface SkillMarketplaceRegistration {
  marketplace: { name: string; prefix: string; warnings: string[] };
  sources: SkillPackage[];
}

export function isMarketplaceRegistration(value: SkillPackage | SkillMarketplaceRegistration): value is SkillMarketplaceRegistration {
  return "sources" in value && Array.isArray(value.sources);
}

/** What a sync of a marketplace package did to each plugin package of its group. */
export interface SkillMarketplaceSync {
  marketplaceName: string;
  synced: string[];
  added: string[];
  removed: string[];
  failed: Array<{ name: string; error: string }>;
  warnings: string[];
}

/** A binding scope that still names a package; blocks a purge unless forced. */
export interface SkillPackageReference {
  scopeKind: "project" | "group" | "system";
  scopeRef?: string;
  slots: string[];
  extraSkills: string[];
}

/** A purge refused because bindings still name the package (409); `references` lists them. */
export class SkillPurgeBlockedError extends ApiError {
  constructor(message: string, readonly references: SkillPackageReference[]) {
    super(409, message);
    this.name = "SkillPurgeBlockedError";
  }
}

/** A git sha or dir digest shortened to 12 characters; an npm version (it has dots) is shown whole. */
export function shortVersion(version: string): string {
  return version.includes(".") ? version : version.slice(0, 12);
}

export interface SkillPackageInput {
  name: string;
  scope: SkillPackageScope;
  /** Required for a group package. */
  groupPath?: string;
  kind: "git" | "dir" | "npm";
  location: string;
  ref?: string;
  /** Package root inside the repository, for one plugin of a multi-plugin repo. */
  subdir?: string;
  description?: string;
}

export interface SkillSearchHit {
  packageName: string;
  owner: string;
  scope: SkillPackageScope;
  ownerGroupPath: string | null;
  skill: SkillManifestEntry;
  qualifiedName: string;
  currentSha: string | null;
  mine: boolean;
}

async function skillRequest<T>(url: string, init: RequestInit, fallback: string): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...init,
    ...(init.body ? { headers: { "content-type": "application/json", ...init.headers } } : {}),
  });
  if (!response.ok) {
    throw new ApiError(response.status, await errorMessage(response, fallback));
  }
  return response.json() as Promise<T>;
}

/** `scope` adds the packages imported into that project (and its groups) or group. */
export async function fetchSkillPackages(scope?: SkillBindingScope): Promise<SkillPackage[]> {
  const query = scope?.kind === "project"
    ? `?projectId=${encodeURIComponent(scope.ref)}`
    : scope?.kind === "group" ? `?groupPath=${encodeURIComponent(scope.ref)}` : "";
  const data = await skillRequest<{ sources?: SkillPackage[] }>(`/api/skills/v1/sources${query}`, {}, "技能包列表加载失败");
  if (!Array.isArray(data.sources)) throw new ApiError(502, "技能包列表响应无效");
  return data.sources;
}

export async function searchSkills(query: string): Promise<SkillSearchHit[]> {
  const params = `q=${encodeURIComponent(query)}`;
  const data = await skillRequest<{ hits?: SkillSearchHit[] }>(`/api/skills/v1/search?${params}`, {}, "技能搜索失败");
  return Array.isArray(data.hits) ? data.hits : [];
}

/** Fetches and publishes the first version at once; a marketplace repository answers with all its plugin packages. */
export async function registerSkillPackage(input: SkillPackageInput): Promise<SkillPackage | SkillMarketplaceRegistration> {
  return skillRequest("/api/skills/v1/sources", { method: "POST", body: JSON.stringify(input) }, "技能包登记失败");
}

/** Syncing one package of a marketplace syncs its whole group and reports per plugin in `marketplaceSync`. */
export async function syncSkillPackage(name: string): Promise<SkillPackage & { marketplaceSync?: SkillMarketplaceSync }> {
  return skillRequest(`/api/skills/v1/sources/${encodeURIComponent(name)}/sync`, { method: "POST" }, "技能包同步失败");
}

export async function setSkillPackageDelisted(name: string, delisted: boolean): Promise<SkillPackage> {
  return skillRequest(
    `/api/skills/v1/sources/${encodeURIComponent(name)}/delist`,
    { method: "POST", body: JSON.stringify({ delisted }) },
    "技能包下架操作失败",
  );
}

/** Changes a package's branch / location; for a marketplace package the whole group follows. */
export async function updateSkillPackage(
  name: string,
  patch: { ref?: string | null; location?: string; subdir?: string | null; description?: string | null },
): Promise<SkillPackage> {
  return skillRequest(
    `/api/skills/v1/sources/${encodeURIComponent(name)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
    "技能包修改失败",
  );
}

/** Soft delete; `group` deletes every package of a marketplace registration (required for those). */
export async function deleteSkillPackage(name: string, options: { group?: boolean } = {}): Promise<void> {
  await skillRequest(
    `/api/skills/v1/sources/${encodeURIComponent(name)}${options.group ? "?group=1" : ""}`,
    { method: "DELETE" },
    "技能包删除失败",
  );
}

/** Soft-deleted packages the caller manages; their names stay reserved until purged or 30 days pass. */
export async function fetchDeletedSkillPackages(): Promise<SkillPackage[]> {
  const data = await skillRequest<{ sources?: SkillPackage[] }>("/api/skills/v1/sources?deleted=1", {}, "已删除技能包加载失败");
  return Array.isArray(data.sources) ? data.sources : [];
}

/**
 * Permanent delete: the server needs the name echoed back (the marketplace
 * name with `group`). Without `force`, a package still bound somewhere is
 * refused with SkillPurgeBlockedError.
 */
export async function purgeSkillPackage(
  name: string,
  confirmName: string,
  options: { force?: boolean; group?: boolean } = {},
): Promise<{ purged: string[] }> {
  const query = `purge=1${options.force ? "&force=1" : ""}${options.group ? "&group=1" : ""}`;
  const response = await fetch(`/api/skills/v1/sources/${encodeURIComponent(name)}?${query}`, {
    credentials: "same-origin",
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmName }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { message?: string; code?: string; references?: SkillPackageReference[] };
    if (response.status === 409 && body.code === "referenced" && Array.isArray(body.references)) {
      throw new SkillPurgeBlockedError(body.message ?? "技能包仍被绑定引用", body.references);
    }
    throw new ApiError(response.status, body.message ?? "技能包永久删除失败");
  }
  return response.json() as Promise<{ purged: string[] }>;
}

export async function fetchSkillPackage(name: string): Promise<SkillPackage> {
  return skillRequest(`/api/skills/v1/sources/${encodeURIComponent(name)}`, {}, "技能包加载失败");
}

export async function fetchSkillPackageFile(name: string, skill: string, version: string, signal: AbortSignal): Promise<{ content: string }> {
  return skillRequest(
    `/api/skills/v1/sources/${encodeURIComponent(name)}/skills/${encodeURIComponent(skill)}?version=${encodeURIComponent(version)}`,
    { signal },
    "技能正文加载失败",
  );
}

/** Where a package is bound; scopes the caller cannot read are only counted. */
export async function fetchSkillPackageReferences(name: string): Promise<SkillPackageReferences> {
  const data = await skillRequest<SkillPackageReferences>(
    `/api/skills/v1/sources/${encodeURIComponent(name)}/references`,
    {},
    "绑定去向加载失败",
  );
  return { ...data, references: Array.isArray(data.references) ? data.references : [], hiddenCount: data.hiddenCount ?? 0 };
}

/** Fetches and checks a source like a registration would, but registers nothing. `name` is optional. */
export async function inspectSkillSource(input: Omit<SkillPackageInput, "name" | "description"> & { name?: string }): Promise<SkillSourceInspection> {
  return skillRequest("/api/skills/v1/sources/inspect", { method: "POST", body: JSON.stringify(input) }, "识别来源失败");
}

/** Imports a package into a project or group, so its binding pickers offer it. */
export async function importSkillPackageInto(scope: { kind: "project" | "group"; ref: string }, name: string): Promise<void> {
  await skillRequest(
    `/api/skills/v1/imports/${scope.kind}/${encodeURIComponent(scope.ref)}/${encodeURIComponent(name)}`,
    { method: "PUT" },
    "引入技能包失败",
  );
}

/** Imports another user's package into the caller's personal list. */
export async function importSkillPackage(name: string, userId: number): Promise<void> {
  await skillRequest(
    `/api/skills/v1/imports/user/${encodeURIComponent(String(userId))}/${encodeURIComponent(name)}`,
    { method: "PUT" },
    "引入技能包失败",
  );
}

export type SkillBindingScope =
  | { kind: "system" }
  | { kind: "project"; ref: string }
  | { kind: "group"; ref: string };

export interface SkillRefView {
  skill: string;
  pinnedSha?: string;
  /** Echoed back on save so a re-registered package name is refused, not re-bound. */
  incarnation?: string;
  /** Role slots only: supplementary text after the skill (D19), same cap as a slot text. */
  text?: string;
}

/** A methodology written for a slot instead of a skill (D17); the server caps it at SLOT_TEXT_MAX_LENGTH characters. */
export interface SlotTextView {
  text: string;
}

export const SLOT_TEXT_MAX_LENGTH = 8192;

/** A slot holds a skill (maybe with supplementary text) or a text alone: tell them apart by the `skill` key. */
export type SlotValueView = SkillRefView | SlotTextView;

export function isSlotText(value: SlotValueView | null | undefined): value is SlotTextView {
  return Boolean(value) && typeof (value as SlotTextView).text === "string" && typeof (value as SkillRefView).skill !== "string";
}

export interface SkillBindingSlotView {
  role: string;
  own?: SlotValueView | null;
  effective?: SlotValueView & { scopeKind: "project" | "group" | "system"; scopeRef?: string };
  upgradeAvailable?: { from: string; to: string };
  /** The own ref's package was deleted or re-registered: it must be chosen again. */
  stale?: true;
}

export interface SkillBindingView {
  own: { roles: Record<string, SlotValueView | null>; extraSkills: Array<SkillRefView | { remove: string }>; updatedAt: string } | null;
  slots: SkillBindingSlotView[];
  extraSkills: SkillRefView[];
  /** This scope's extra skills whose package was deleted or re-registered; save with `{ remove }` to drop them. */
  staleExtraSkills?: string[];
  /** Server-checked: Developer on the scope (admin for system) with a write-scoped login. */
  canWrite?: boolean;
  /** Group scope only: Maintainer on the group (or admin) with a write-scoped login, so it may register group packages. */
  canManagePackages?: boolean;
}

export interface SkillBindingInput {
  roles: Record<string, string | SlotValueView | null>;
  extraSkills: Array<string | SkillRefView | { remove: string }>;
}

/** One block of a slot trigger's prompt, in prompt order (apps/server/src/prompt-preview.ts `slotLayout`). */
export interface SlotLayoutBlockView {
  id: string;
  layer: PromptLayer;
  label: string;
  summary: string;
  condition?: string;
  /** Nested in this block's text (the header, or the slot statement). */
  parent?: string;
  /** The slot's own position: a binding's skill or text goes here. */
  slot?: true;
  /** The generic blocks a binding at this position replaces. */
  replaces?: string[];
}

export interface SlotLayoutView {
  trigger: string;
  triggerLabel: string;
  blocks: SlotLayoutBlockView[];
}

/** A role slot as the server defines it (apps/server/src/skill-roles.ts). */
export interface SkillRoleView {
  id: string;
  label: string;
  description: string;
  triggers: string[];
  /** The trigger the console previews the slot with by default. */
  previewTrigger?: string;
  /** The built-in methodology a bound skill or text replaces, verbatim as the prompt injects it. */
  genericMethodology: string;
  /** What the CI Agent keeps fixed for this slot, whatever is bound. */
  contract: string[];
  /** Each trigger's block list, derived from its real prompt. */
  layouts?: SlotLayoutView[];
}

export async function fetchSkillRoles(): Promise<SkillRoleView[]> {
  const data = await skillRequest<{ roles?: SkillRoleView[] }>("/api/skills/v1/roles", {}, "槽位列表加载失败");
  if (!Array.isArray(data.roles)) throw new ApiError(502, "槽位列表响应无效");
  return data.roles;
}

function skillBindingUrl(scope: SkillBindingScope): string {
  if (scope.kind === "system") return "/api/skills/v1/bindings/system";
  return `/api/skills/v1/bindings/${scope.kind}/${encodeURIComponent(scope.ref)}`;
}

export async function fetchSkillBinding(scope: SkillBindingScope): Promise<SkillBindingView> {
  return skillRequest(skillBindingUrl(scope), {}, "技能绑定加载失败");
}

/** A sentence in a slot's text that the CI Agent's contract overrides (apps/server/src/skills/slot-text-lint.ts). */
export interface SlotTextLintView {
  role: string;
  field: "text" | "supplement";
  rule: string;
  match: string;
  message: string;
}

export async function saveSkillBinding(
  scope: SkillBindingScope,
  input: SkillBindingInput,
): Promise<SkillBindingView & { lint?: SlotTextLintView[] }> {
  return skillRequest(skillBindingUrl(scope), { method: "PUT", body: JSON.stringify(input) }, "技能绑定保存失败");
}

export interface PreviewSegmentView extends PromptSegment {
  label?: string;
  placeholders?: Array<{ offset: number; length: number; label: string }>;
  editable?: true;
  source?: { scopeKind: "project" | "group" | "system"; scopeRef?: string; draft: boolean };
}

export interface SlotPreviewView {
  role: string;
  trigger: string;
  availableTriggers: string[];
  routedSkill?: { role: string; kind?: "skill" | "text"; skill: string; outcome: string; detail?: string; hasText?: boolean };
  effectiveFrom?: { scopeKind: "project" | "group" | "system"; scopeRef?: string; draft: boolean };
  promptHash: string;
  chars: number;
  approxTokens: number;
  segments: PreviewSegmentView[];
  skippedBlocks: Array<{ id: string; ownedBy: string; reason: string }>;
  skillIndex: Array<{ skill: string; kind: "slot" | "extra" | "package-sibling" }>;
  warnings: string[];
}

export interface BindingPreviewRequest {
  /** The unsaved binding; omit to preview what is saved. */
  draft?: SkillBindingInput;
  roles?: string[];
  triggers?: Record<string, string>;
  sample?: { integration?: "default" | "mandatory" | "disabled"; browserEnvironment?: boolean };
}

export interface BindingPreviewView {
  draftApplied: boolean;
  promptLanguage?: PromptLanguageSettings["effective"];
  lint: SlotTextLintView[];
  previews: SlotPreviewView[];
}

/** The prompt each slot's tasks would get under this scope's binding, or under a draft of it. */
export async function previewSkillBinding(scope: SkillBindingScope, request: BindingPreviewRequest): Promise<BindingPreviewView> {
  return skillRequest(`${skillBindingUrl(scope)}/preview`, { method: "POST", body: JSON.stringify(request) }, "提示词预览失败");
}

// ---- Review view settings, system → group → project (review-view-design §14.8) ----

export type {
  GroupReviewViewSettings,
  ProjectReviewViewSettings,
  ReviewViewDecision,
  ReviewViewLock,
  ReviewViewScopeMode,
  ReviewViewSystemMode,
  ReviewViewTiming,
  ReviewViewTimingDecision,
  ReviewViewTimingScopeMode,
  ReviewViewUsageSummary,
  SystemReviewViewSettings,
} from "@ci-agent/shared";

/** The settings URL of one layer; a project carries its path so its groups can be read. */
export type ReviewViewSettingsScope =
  | { kind: "system" }
  | { kind: "group"; groupPath: string }
  | { kind: "project"; projectId: string; projectPath?: string };

export function reviewViewSettingsPath(scope: ReviewViewSettingsScope): string {
  if (scope.kind === "system") return "/api/system/review-view";
  if (scope.kind === "group") return `/api/groups/${encodeURIComponent(scope.groupPath)}/review-view`;
  const base = `/api/projects/${encodeURIComponent(scope.projectId)}/review-view`;
  // Built by hand for the same reason as `fetchEffectivePreference`.
  return scope.projectPath ? `${base}?path=${encodeURIComponent(scope.projectPath)}` : base;
}

type ReviewViewSettingsOf<Scope extends ReviewViewSettingsScope> = Scope extends { kind: "system" }
  ? SystemReviewViewSettings
  : Scope extends { kind: "group" }
    ? GroupReviewViewSettings
    : ProjectReviewViewSettings;

export async function fetchReviewViewSettings<Scope extends ReviewViewSettingsScope>(
  scope: Scope,
): Promise<ReviewViewSettingsOf<Scope>> {
  const response = await fetch(reviewViewSettingsPath(scope), { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取审查视图设置");
  return response.json() as Promise<ReviewViewSettingsOf<Scope>>;
}

export async function saveReviewViewSettings<Scope extends ReviewViewSettingsScope>(
  scope: Scope,
  mode: Scope extends { kind: "system" } ? ReviewViewSystemMode : ReviewViewScopeMode,
): Promise<ReviewViewSettingsOf<Scope>> {
  const response = await fetch(reviewViewSettingsPath(scope), {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) throw await codedError(response, "保存审查视图设置失败");
  return response.json() as Promise<ReviewViewSettingsOf<Scope>>;
}

export type ProjectTestEgress = { origins: string[]; canWrite: boolean };

export async function projectTestEgress(projectId: string, update?: { origins: string[]; expectedOrigins: string[] }): Promise<ProjectTestEgress> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/test-egress-origins`, {
    credentials: "same-origin", redirect: "error", cache: "no-store",
    ...(update && { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(update) }),
  });
  if (!response.ok) throw new ApiError(response.status, "无法确认测试环境出口白名单");
  const { origins, canWrite } = await response.json() as ProjectTestEgress;
  if (!Array.isArray(origins) || !origins.every(value => typeof value === "string") || typeof canWrite !== "boolean") {
    throw new ApiError(502, "白名单不可用");
  }
  return { origins, canWrite };
}

function projectEnvironmentPath(projectId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/environment-variables`;
}

export async function fetchProjectEnvironmentNames(projectId: string): Promise<string[]> {
  const response = await fetch(projectEnvironmentPath(projectId), { credentials: "same-origin", cache: "no-store", redirect: "error" });
  if (!response.ok) throw new ApiError(response.status, "无法读取变量名称");
  const { names } = await response.json() as { names: unknown };
  if (!Array.isArray(names) || !names.every(name => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name))) {
    throw new ApiError(502, "变量列表不可用");
  }
  return names;
}

export type EnvironmentChange = { action: "delete" } | { action: "create" | "replace"; value: string };

export async function changeProjectEnvironment(projectId: string, name: string, change: EnvironmentChange) {
  const response = await fetch(projectEnvironmentPath(projectId) + "/" + encodeURIComponent(name), {
    credentials: "same-origin", redirect: "error",
    ...(change.action === "delete" ? { method: "DELETE" } : {
      method: "PUT",
      headers: { "content-type": "application/json", [change.action === "create" ? "If-None-Match" : "If-Match"]: "*" },
      body: JSON.stringify({ value: change.value }),
    }),
  });
  // Never reflect an error body from a write-only endpoint.
  if (response.status !== 204) throw new ApiError(response.status, "未能确认变更");
}

export interface ProjectPromptSettings {
  prompt: string;
  canEdit: boolean;
}

export async function fetchProjectPrompt(projectId: string): Promise<ProjectPromptSettings> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/prompt`, { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取项目全局提示词");
  return response.json() as Promise<ProjectPromptSettings>;
}

export async function saveProjectPrompt(projectId: string, prompt: string): Promise<ProjectPromptSettings> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/prompt`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  if (!response.ok) throw await codedError(response, "保存项目全局提示词失败");
  return response.json() as Promise<ProjectPromptSettings>;
}

/** §20.2 `PUT …/review-view/timing`; answers with the layer's whole settings, like the switch. */
export function reviewViewTimingPath(scope: ReviewViewSettingsScope): string {
  const settings = reviewViewSettingsPath(scope);
  const [path, query] = settings.split("?");
  return `${path}/timing${query ? `?${query}` : ""}`;
}

export async function saveReviewViewTiming<Scope extends ReviewViewSettingsScope>(
  scope: Scope,
  timing: Scope extends { kind: "system" } ? ReviewViewTiming : ReviewViewTimingScopeMode,
): Promise<ReviewViewSettingsOf<Scope>> {
  const response = await fetch(reviewViewTimingPath(scope), {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ timing }),
  });
  if (!response.ok) throw await codedError(response, "保存生成时机失败");
  return response.json() as Promise<ReviewViewSettingsOf<Scope>>;
}

export async function fetchReviewViewUsage(projectId: string): Promise<ReviewViewUsageSummary> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/review-view/usage`, { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取审查视图用量");
  return response.json() as Promise<ReviewViewUsageSummary>;
}

// ---- Auto-resolve of the bot's review threads, system → group → project ----

export type {
  GroupReviewAutoResolveSettings,
  ProjectReviewAutoResolveSettings,
  ReviewAutoResolveLock,
  SystemReviewAutoResolveSettings,
} from "@ci-agent/shared";

export function reviewAutoResolveSettingsPath(scope: ReviewViewSettingsScope): string {
  if (scope.kind === "system") return "/api/system/review-auto-resolve";
  if (scope.kind === "group") return `/api/groups/${encodeURIComponent(scope.groupPath)}/review-auto-resolve`;
  const base = `/api/projects/${encodeURIComponent(scope.projectId)}/review-auto-resolve`;
  return scope.projectPath ? `${base}?path=${encodeURIComponent(scope.projectPath)}` : base;
}

type ReviewAutoResolveSettingsOf<Scope extends ReviewViewSettingsScope> = Scope extends { kind: "system" }
  ? SystemReviewAutoResolveSettings
  : Scope extends { kind: "group" }
    ? GroupReviewAutoResolveSettings
    : ProjectReviewAutoResolveSettings;

export async function fetchReviewAutoResolveSettings<Scope extends ReviewViewSettingsScope>(
  scope: Scope,
): Promise<ReviewAutoResolveSettingsOf<Scope>> {
  const response = await fetch(reviewAutoResolveSettingsPath(scope), { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取评审讨论自动 resolve 设置");
  return response.json() as Promise<ReviewAutoResolveSettingsOf<Scope>>;
}

export async function saveReviewAutoResolveSettings<Scope extends ReviewViewSettingsScope>(
  scope: Scope,
  mode: Scope extends { kind: "system" } ? ReviewViewSystemMode : ReviewViewScopeMode,
): Promise<ReviewAutoResolveSettingsOf<Scope>> {
  const response = await fetch(reviewAutoResolveSettingsPath(scope), {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) throw await codedError(response, "保存评审讨论自动 resolve 设置失败");
  return response.json() as Promise<ReviewAutoResolveSettingsOf<Scope>>;
}

export interface VisualRules {
  all: boolean;
  promptKeywords: string[];
  mrKeywords: string[];
  mrLabels: string[];
  issueLabels: string[];
}

export interface VisualSettings {
  mode: boolean | null;
  effective: import("@ci-agent/shared").ReviewViewDecision;
  effectiveRules: VisualRules;
  readOnly?: boolean;
  groupPathMissing?: boolean;
}

export async function reviewVisualSettings(scope: ReviewViewSettingsScope, update?: { mode: boolean | null; rules?: VisualRules }): Promise<VisualSettings> {
  const path = reviewAutoResolveSettingsPath(scope).replace(/review-auto-resolve(?=\?|$)/, "review-visual-verification");
  const response = await fetch(path, {
    credentials: "same-origin",
    ...(update && { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(update) }),
  });
  if (!response.ok) throw await codedError(response, "浏览器视觉验证设置请求失败");
  return response.json() as Promise<VisualSettings>;
}

// ---- Review view ignore rules (review-view-design §18.2.5) ----

export type {
  EffectiveReviewViewIgnoreRule,
  ReviewViewFileType,
  ReviewViewIgnoreRule,
  ReviewViewIgnoreRulePreview,
  ReviewViewIgnoreRulePreviewFile,
  ReviewViewIgnoreRulePreviewTarget,
  ReviewViewIgnoreRuleScope,
  ReviewViewIgnoreRuleSettings,
  ReviewViewIgnoreRuleSource,
  ReviewViewIgnoreRuleAction,
} from "@ci-agent/shared";

/** The tier rules URL of one layer: the layer's settings URL plus `/ignore-rules`, path query kept last. */
export function reviewViewIgnoreRulesPath(scope: ReviewViewSettingsScope): string {
  const [base, query] = reviewViewSettingsPath(scope).split("?");
  return `${base}/ignore-rules${query ? `?${query}` : ""}`;
}

export async function fetchReviewViewIgnoreRules(scope: ReviewViewSettingsScope): Promise<ReviewViewIgnoreRuleSettings> {
  const response = await fetch(reviewViewIgnoreRulesPath(scope), { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取忽略规则");
  return response.json() as Promise<ReviewViewIgnoreRuleSettings>;
}

/** Replaces the layer's whole table; `[]` clears it. */
export async function saveReviewViewIgnoreRules(
  scope: ReviewViewSettingsScope,
  rules: ReviewViewIgnoreRule[] | null,
): Promise<ReviewViewIgnoreRuleSettings> {
  const response = await fetch(reviewViewIgnoreRulesPath(scope), {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules }),
  });
  if (!response.ok) throw await codedError(response, "保存忽略规则失败");
  return response.json() as Promise<ReviewViewIgnoreRuleSettings>;
}

/** The API's scope for a settings scope: the layer, and the group path / project id it names. */
export function ignoreRuleScopeOf(scope: ReviewViewSettingsScope): ReviewViewIgnoreRuleScope {
  if (scope.kind === "system") return { layer: "system" };
  if (scope.kind === "group") return { layer: "group", groupPath: scope.groupPath };
  return { layer: "project", projectId: Number(scope.projectId), ...(scope.projectPath ? { path: scope.projectPath } : {}) };
}

export async function fetchIgnoreRulePreviewTargets(scope: ReviewViewSettingsScope): Promise<ReviewViewIgnoreRulePreviewTarget[]> {
  const apiScope = ignoreRuleScopeOf(scope);
  // Built by hand for the same reason as `fetchEffectivePreference`.
  const query = apiScope.layer === "group"
    ? `layer=group&groupPath=${encodeURIComponent(apiScope.groupPath)}`
    : apiScope.layer === "project" ? `layer=project&projectId=${apiScope.projectId}` : "layer=system";
  const response = await fetch(`/api/review-view/ignore-rules/preview-targets?${query}`, { credentials: "same-origin" });
  if (!response.ok) throw await codedError(response, "无法读取可预览的 MR");
  return response.json() as Promise<ReviewViewIgnoreRulePreviewTarget[]>;
}

/** Matches a view's files against `rules` standing in for this layer's own (unsaved), merged with the saved others. */
export async function previewReviewViewIgnoreRules(
  scope: ReviewViewSettingsScope,
  viewId: string,
  rules: ReviewViewIgnoreRule[] | null,
): Promise<ReviewViewIgnoreRulePreview> {
  const response = await fetch("/api/review-view/ignore-rules/preview", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ viewId, scope: ignoreRuleScopeOf(scope), rules }),
  });
  if (!response.ok) throw await codedError(response, "忽略规则预览失败");
  return response.json() as Promise<ReviewViewIgnoreRulePreview>;
}

// ---- Project profile (docs/design/project-profile-design.md) ----

import type {
  ProfileMergeRequestPaths,
  ProfileMergeRequestSummary,
  ProfileRule,
  ProfileRuleAction,
  ProfileRuleContent,
  ProfileSettings,
  ProjectProfileView,
} from "@ci-agent/shared";

const profileBase = (projectId: string | number) => `/api/projects/${encodeURIComponent(String(projectId))}/profile`;

async function profileJson<T>(url: string, fallback: string, init?: { method: string; body: unknown }): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...(init ? { method: init.method, headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : {}),
  });
  if (!response.ok) throw await codedError(response, fallback);
  return response.json() as Promise<T>;
}

export type ProjectSettingSource =
  | { layer: "deployment" | "operator" | "system" | "default" | "project" }
  | { layer: "group"; groupPath: string };

export interface ProjectEffectiveSettings {
  projectPath: string | null;
  projectPathSource?: "task" | "gitlab" | null;
  /** Project route for assigned first reviews and /review, when known. */
  addonReviewBackend?: keyof AddonCapabilities;
  settings: Array<{ key: string; value: unknown; source: ProjectSettingSource }>;
}

export const fetchProjectEffectiveSettings = (projectId: string) =>
  profileJson<ProjectEffectiveSettings>(
    `/api/projects/${encodeURIComponent(projectId)}/settings/effective`, "无法读取生效设置",
  );

export const fetchProfileRepositoryConventions = (projectId: string) =>
  profileJson<import("@ci-agent/shared").ProfileRepositoryConventions>(
    `/api/projects/${encodeURIComponent(projectId)}/profile/repository-conventions`, "无法读取仓库约定",
  );

export const fetchProjectProfile = (projectId: string | number) =>
  profileJson<ProjectProfileView>(profileBase(projectId), "无法读取项目画像");

export const createProfileRule = (projectId: string | number, content: ProfileRuleContent) =>
  profileJson<ProfileRule>(`${profileBase(projectId)}/rules`, "保存规则失败", { method: "POST", body: content });

/** `confirm`: a candidate is confirmed in the same step (编辑后确认). */
export const updateProfileRule = (projectId: string | number, seq: number, content: ProfileRuleContent, version: number, confirm = false) =>
  profileJson<ProfileRule>(`${profileBase(projectId)}/rules/${seq}`, "保存规则失败", {
    method: "PUT",
    body: { ...content, version, ...(confirm ? { confirm: true } : {}) },
  });

export const actOnProfileRule = (projectId: string | number, seq: number, action: ProfileRuleAction) =>
  profileJson<ProfileRule | { from: ProfileRule; into: ProfileRule }>(`${profileBase(projectId)}/rules/${seq}/actions`, "操作失败", {
    method: "POST",
    body: action,
  });

/** `null` clears the embedding credential / model back to their defaults. */
export type ProfileSettingsSave = Partial<Omit<ProfileSettings, "updatedAt" | "embeddingCredentialId" | "embeddingModel">> & {
  embeddingCredentialId?: string | null;
  embeddingModel?: string | null;
};

export const saveProfileSettings = (projectId: string | number, patch: ProfileSettingsSave) =>
  profileJson<ProfileSettings>(`${profileBase(projectId)}/settings`, "保存画像设置失败", { method: "PUT", body: patch });

export const fetchProfileMergeRequests = (projectId: string | number) =>
  profileJson<ProfileMergeRequestSummary[]>(`${profileBase(projectId)}/merge-requests`, "无法读取合并请求列表");

export const fetchProfileMergeRequestPaths = (projectId: string | number, iid: number) =>
  profileJson<ProfileMergeRequestPaths>(`${profileBase(projectId)}/merge-requests/${iid}/paths`, "无法读取改动文件");

/** §4.5: the whole prompt of a sample task carrying the profile block these paths select. */
export const previewProfilePrompt = (
  projectId: string | number,
  request: { paths: string[]; trigger: import("@ci-agent/shared").ProfileRuleTrigger; budget?: number },
) => profileJson<import("@ci-agent/shared").ProfilePromptPreview>(`${profileBase(projectId)}/preview`, "无法生成 prompt 预览", { method: "POST", body: request });

// ---- Project profile harvesting (project-profile-design §2.2; console: views/profile/ProfileHarvest.tsx) ----

import type {
  ProfileHarvestSettingsPatch,
  ProfileHarvestView,
  ProfileOutcomeStatsView,
} from "@ci-agent/shared";

export const fetchProfileHarvest = (projectId: string | number) =>
  profileJson<ProfileHarvestView>(`${profileBase(projectId)}/harvest`, "无法读取收集状态");

export const saveProfileHarvestSettings = (projectId: string | number, patch: ProfileHarvestSettingsPatch) =>
  profileJson<ProfileHarvestView>(`${profileBase(projectId)}/harvest`, "保存收集设置失败", { method: "PUT", body: patch });

export const resumeProfileHarvest = (projectId: string | number) =>
  profileJson<ProfileHarvestView>(`${profileBase(projectId)}/harvest/resume`, "恢复收集失败", { method: "POST", body: {} });

export const fetchProfileOutcomeStats = (projectId: string | number) =>
  profileJson<ProfileOutcomeStatsView>(`${profileBase(projectId)}/outcomes/stats`, "无法读取误报率统计");

/** 「立即收集」. Past the month's cap the server asks for a second confirmation: `over_cap`, then call again with `confirmOverCap`. */
export type ProfileHarvestRunResult =
  | { kind: "queued"; taskId: string; created: boolean }
  | { kind: "over_cap"; message: string; used: number; cap: number }
  /** One manual run per project per hour: `retryAt` is when the next one is allowed. */
  | { kind: "rate_limited"; message: string; retryAt?: string }
  /** A harvest task is already pending or running. */
  | { kind: "running"; message: string; taskId?: string };

export async function runProfileHarvest(projectId: string | number, options: { confirmOverCap?: boolean } = {}): Promise<ProfileHarvestRunResult> {
  const response = await fetch(`${profileBase(projectId)}/harvest/run`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(options.confirmOverCap ? { confirmOverCap: true } : {}),
  });
  if (response.status === 409 || response.status === 429) {
    const body = await response.clone().json().catch(() => ({})) as {
      code?: unknown; error?: unknown; used?: unknown; cap?: unknown; retryAt?: unknown; taskId?: unknown;
    };
    const message = (fallback: string) => (typeof body.error === "string" ? body.error : fallback);
    if (body.code === "monthly_cap" && typeof body.used === "number" && typeof body.cap === "number") {
      return { kind: "over_cap", message: message("本月额度已用完"), used: body.used, cap: body.cap };
    }
    if (body.code === "harvest_rate_limited") {
      return { kind: "rate_limited", message: message("每个项目每小时只能手动收集一次"), ...(typeof body.retryAt === "string" ? { retryAt: body.retryAt } : {}) };
    }
    if (body.code === "harvest_running") {
      return { kind: "running", message: message("已有收集任务在运行"), ...(typeof body.taskId === "string" ? { taskId: body.taskId } : {}) };
    }
  }
  if (!response.ok) throw await codedError(response, "立即收集失败");
  const body = await response.json() as { taskId: string; created: boolean };
  return { kind: "queued", taskId: body.taskId, created: body.created };
}

// ---- Project profile history backfill (project-profile-design §2.2.12; console: views/profile/ProfileBackfill.tsx) ----

import type { ProfileBackfillEstimate, ProfileBackfillView } from "@ci-agent/shared";

export const fetchProfileBackfill = (projectId: string | number) =>
  profileJson<ProfileBackfillView>(`${profileBase(projectId)}/backfill`, "无法读取回填状态");

export const estimateProfileBackfill = (projectId: string | number, options: { rangeFrom?: string; extend?: boolean } = {}) =>
  profileJson<ProfileBackfillEstimate>(`${profileBase(projectId)}/backfill/estimate`, "无法预估回填范围", { method: "POST", body: options });

export const startProfileBackfill = (projectId: string | number, input: number | { tokenBudget: number; rangeFrom?: string }) =>
  profileJson<ProfileBackfillView>(`${profileBase(projectId)}/backfill`, "开始回填失败", {
    method: "POST",
    body: typeof input === "number" ? { tokenBudget: input } : input,
  });

export const extendProfileBackfill = (projectId: string | number, input: { tokenBudget: number; rangeFrom?: string }) =>
  profileJson<ProfileBackfillView>(`${profileBase(projectId)}/backfill/extend`, "扩展回填失败", {
    method: "POST",
    body: input,
  });

export const pauseProfileBackfill = (projectId: string | number) =>
  profileJson<ProfileBackfillView>(`${profileBase(projectId)}/backfill/pause`, "暂停回填失败", { method: "POST", body: {} });

export const resumeProfileBackfill = (projectId: string | number) =>
  profileJson<ProfileBackfillView>(`${profileBase(projectId)}/backfill/resume`, "继续回填失败", { method: "POST", body: {} });

export const addProfileBackfillBudget = (projectId: string | number, add: number) =>
  profileJson<ProfileBackfillView>(`${profileBase(projectId)}/backfill/budget`, "追加预算失败", { method: "POST", body: { add } });

export const skipProfileBackfillMergeRequest = (projectId: string | number, iid: number) =>
  profileJson<ProfileBackfillView>(`${profileBase(projectId)}/backfill/skip`, "跳过失败", { method: "POST", body: { iid } });

// ---- Project profile output filter (project-profile-design §2.2.8, §2.2.10; console: views/profile/ProfileOutputFilter.tsx) ----

import type {
  ProfileEmbeddingOptions,
  ProfileFilteredFinding,
  ProfileOutputFilterView,
} from "@ci-agent/shared";

export const fetchProfileOutputFilter = (projectId: string | number) =>
  profileJson<ProfileOutputFilterView>(`${profileBase(projectId)}/output-filter`, "无法读取输出侧过滤状态");

export const fetchProfileEmbeddingOptions = (projectId: string | number, credentialId?: string) =>
  profileJson<ProfileEmbeddingOptions>(
    `${profileBase(projectId)}/embedding-options${credentialId ? `?credentialId=${encodeURIComponent(credentialId)}` : ""}`,
    "无法读取可选的 embedding 凭证",
  );

/** 「这条不该被过滤」: publishes the finding to the MR and halves its sample's weight. 409 once restored. */
export const restoreProfileFilteredFinding = (projectId: string | number, taskId: string, index: number) =>
  profileJson<{ finding: ProfileFilteredFinding; sampleWeight?: number }>(
    `${profileBase(projectId)}/filtered/${encodeURIComponent(taskId)}/${index}/restore`,
    "恢复失败",
    { method: "POST", body: {} },
  );

// ---- Project profile phase 3: dependencies, change notices (project-profile-design §2.5.11; views/profile/ProfileDependencies.tsx) ----

import type { ChangeNoticeItem, ChangeNoticeRecord, ConnectedProject, IntegratedProjectDetail, IntegratedProjectsView, ProjectDependencyOverview } from "@ci-agent/shared";

export const fetchProfileDependencies = (projectId: string | number) =>
  profileJson<ProjectDependencyOverview>(`${profileBase(projectId)}/dependencies`, "无法读取依赖关系");

export const fetchConnectedProjects = (options?: { waitForPaths?: boolean }) =>
  profileJson<{ projects: ConnectedProject[]; pathsPending?: boolean }>(
    options?.waitForPaths ? "/api/projects/connected?followup=paths" : "/api/projects/connected", "无法读取已接入项目",
  );

/** Project profile §2.7.5: the 依赖画像 page. */
export const fetchIntegratedProjects = () => profileJson<IntegratedProjectsView>("/api/profile/integrated", "无法读取依赖画像");

export const fetchIntegratedProjectDetail = (projectId: string | number) =>
  profileJson<IntegratedProjectDetail>(`/api/profile/integrated/${encodeURIComponent(String(projectId))}`, "无法读取该项目的上下游");

export const scanProfileDependencies = (projectId: string | number) =>
  profileJson<{ taskId: string; created: boolean }>(`${profileBase(projectId)}/dependencies/scan`, "无法触发扫描", { method: "POST", body: {} });

export interface ProfileNoticesView {
  own: ChangeNoticeRecord[];
  /** Rule A: an upstream the viewer cannot read comes without its project, MR, analysis and task ids. */
  inbox: Array<Omit<ChangeNoticeRecord, "providerProjectId" | "mergeRequestIid" | "exportChangeSetId" | "taskId"> & {
    providerProjectId: number | null;
    mergeRequestIid: number | null;
    exportChangeSetId: string | null;
    taskId: string | null;
    providerPath: string | null;
  }>;
  generatable: Array<{ mergeRequestIid: number; computedAt: string; changes: number }>;
  canEdit: boolean;
}

export const fetchProfileNotices = (projectId: string | number) =>
  profileJson<ProfileNoticesView>(`${profileBase(projectId)}/notices`, "无法读取变更须知");

export const generateProfileNotice = (projectId: string | number, mergeRequestIid: number) =>
  profileJson<{ taskId: string; created: boolean }>(`${profileBase(projectId)}/notices`, "无法生成草稿", { method: "POST", body: { mergeRequestIid } });

export type ProfileNoticePatch = {
  summary?: string;
  version?: string | null;
  items?: Array<Pick<ChangeNoticeItem, "changeId" | "exportName" | "wire" | "upgrade" | "examples">>;
  status?: "published" | "withdrawn";
  /** The `updatedAt` of the revision the maintainer reviewed. */
  expectedUpdatedAt?: string;
};

export const updateProfileNotice = (projectId: string | number, noticeId: string, patch: ProfileNoticePatch) =>
  profileJson<ChangeNoticeRecord>(`${profileBase(projectId)}/notices/${encodeURIComponent(noticeId)}`, "保存变更须知失败", { method: "PATCH", body: patch });

export interface UpstreamImpactDetail {
  items: Array<{ changeId: string; exportName: string; change: string; effect: string }>;
  projects: Array<{ projectId: number; path: string; visibility: string; language: "ts" | "go"; references: number; samples: Array<{ exportName: string; path: string; line: number }> }>;
  hidden: { projects: number; references: number };
}

/** §2.5.6: the review view's risk entry, expanded for the viewer. */
export const fetchUpstreamImpact = (projectId: string | number, mergeRequestIid: number, changeSetId: string, changeIds: readonly string[]) =>
  profileJson<UpstreamImpactDetail>(
    `/api/projects/${encodeURIComponent(String(projectId))}/merge-requests/${mergeRequestIid}/upstream-impact?changeSetId=${encodeURIComponent(changeSetId)}&changeIds=${encodeURIComponent(changeIds.join(","))}`,
    "无法读取下游明细",
  );

export interface ProfileDownstreamDetail {
  projectId: number;
  path: string;
  symbolStatus: string | null;
  symbolScannedAt: string | null;
  /** Depends on this project's Go module (its references come from goindex). */
  goDependency?: boolean;
  npmDependency?: boolean;
  /** The last symbol scan covers the npm dependencies on this project as listed now. */
  symbolsCover?: boolean;
  symbols: Array<{ packageName: string; entry: string; exportName: string; precision: string; count: number; samples: Array<{ path: string; line: number }> }>;
}

export const fetchProfileDownstream = (projectId: string | number, consumerId: number) =>
  profileJson<ProfileDownstreamDetail>(`${profileBase(projectId)}/dependencies/downstream/${consumerId}`, "无法读取引用明细");

type WorkerResources = { cpuMillicores: number; memoryBytes: number };
export type WorkerResourceRequest = { cpuMillicores: number | null; memoryBytes: number | null };
export interface WorkerAssignment {
  actorUid: string;
  runId: string;
  createdAt: string;
  request: WorkerResourceRequest | null;
  task: { id: string; trigger: string; status: string; projectPath: string; mergeRequestIid?: number; owner?: string };
  stopKey?: string;
  sessionId?: string | null;
}

export interface WorkerPool {
  observedAt: string;
  stale: boolean;
  pool: { name: string; readyReplicas: number; desiredReplicas: number };
  workers: Array<{
    uid: string; name: string; node: string; state: string;
    capacity: WorkerResources;
    allocated: WorkerResources & { actors: number };
    available: WorkerResources | null;
    assignments: WorkerAssignment[];
    templates: Array<{ name: string; request: WorkerResourceRequest; slots: number | null }>;
  }>;
}

export interface SubstrateCapacity {
  defaults: WorkerResourceRequest;
  override: Partial<WorkerResourceRequest> | null;
  effective: WorkerResourceRequest;
}

const poolUrl = "/api/system/substrate/worker-pool";
const capacityUrl = "/api/system/substrate/capacity";

export async function fetchWorkerPool(signal: AbortSignal): Promise<WorkerPool | null> {
  const response = await fetch(poolUrl, { credentials: "same-origin", signal });
  if (!response.ok) throw new ApiError(response.status, "无法读取 Worker 快照");
  const result = await response.json() as WorkerPool | { configured: false };
  return "configured" in result ? null : result;
}

export async function fetchSubstrateCapacity(signal?: AbortSignal): Promise<SubstrateCapacity | null> {
  const response = await fetch(capacityUrl, { credentials: "same-origin", signal });
  if (!response.ok) throw new ApiError(response.status, "无法读取单 Actor 资源配额");
  const result = await response.json() as ({ configured: true } & SubstrateCapacity) | { configured: false };
  return result.configured ? { defaults: result.defaults, override: result.override, effective: result.effective } : null;
}

export async function saveSubstrateCapacity(
  payload: { reset: true } | Partial<WorkerResourceRequest>,
): Promise<SubstrateCapacity> {
  const response = await fetch(capacityUrl, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new ApiError(response.status, "保存单 Actor 资源配额失败");
  const result = await response.json() as { configured: true } & SubstrateCapacity;
  return { defaults: result.defaults, override: result.override, effective: result.effective };
}

export async function stopWorkerAssignment(stopKey: string): Promise<void> {
  const response = await fetch(poolUrl + "/stop", {
    method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ stopKey }),
  });
  if (!response.ok) throw new ApiError(response.status, response.status === 409
    ? "占用关系或项目权限已变化，请核对最新记录。" : "无法确认终止结果，请刷新后核对。");
}
