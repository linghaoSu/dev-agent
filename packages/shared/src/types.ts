import type { ProfileInjectionRecord } from "./project-profile.ts";
import type { ReviewViewFindingDiscussion } from "./review-view.ts";

export type BuiltinAgentName = "codex" | "claude" | "opencode";
export type CodingAgentAddonId = `addon-${string}`;
export type AgentName = BuiltinAgentName | CodingAgentAddonId;
export type AddonLoginMethod = "apikey" | "json" | "interactive";
export const ADDON_OPERATIONS = ["review", "implementation", "session"] as const;
export type AddonOperation = typeof ADDON_OPERATIONS[number];
export type AddonCapabilities = Record<"docker" | "substrate", readonly AddonOperation[]>;

export function isCodingAgentAddon(value: unknown): value is CodingAgentAddonId {
  return typeof value === "string" && /^addon-[a-z][a-z0-9-]{0,30}$/.test(value);
}

export type ReviewScope = "diff" | "full";

export const MANUAL_REVIEW_RERUN_REASON = "manual_review_rerun";
export const GITLAB_REVIEW_NOTE_RERUN_REASON = "gitlab_review_note";
export const MANUAL_TASK_RERUN_REASON = "manual_task_rerun";
/**
 * An automatic review reserved because a person re-requested the bot's review
 * in GitLab's Reviewer panel. Like `/review`, it reruns even on an already
 * reviewed head.
 */
export const REVIEW_RE_REQUESTED_RERUN_REASON = "review_re_requested";

export type TriggerType =
  | "MR_ASSIGNED_REVIEW"
  | "MR_UPDATED_REVIEW"
  | "ISSUE_ASSIGNED_PLAN"
  | "ISSUE_PLAN_REVISED"
  | "MR_FIX_PLAN"
  | "MR_FIX_PLAN_REVISED"
  | "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"
  | "MR_REVIEW_FOLLOWUP"
  | "MR_AUTO_FIX"
  | "ISSUE_PLAN_APPROVED_IMPLEMENTATION"
  | "ISSUE_PLANNED_IMPLEMENTATION"
  | "CI_REBASE"
  | "CI_COMMITS"
  | "SLASH_REVIEW"
  | "SLASH_FIX"
  | "SLASH_BATCH"
  | "SESSION_OPEN"
  | "SESSION_CLOSE"
  | "SESSION_ASK"
  /** Builds the MR review view after a review was written back (docs/design/review-view-design.md §2). */
  | "MR_REVIEW_VIEW"
  /** Explains, on request, how two versions of an MR's review view differ (review-view-design §15.3.4). */
  | "MR_REVIEW_VIEW_COMPARE"
  /** §18.8.5: a review view's hover types, a queued task of its own (no agent). */
  | "MR_REVIEW_VIEW_HOVER"
  /** Project profile phase 2 (project-profile-design §2.2): the daily harvest of review preferences; no MR, no issue. */
  | "PROFILE_HARVEST"
  | "PROFILE_DEPENDENCY_SCAN"
  | "PROFILE_CHANGE_NOTICE"
  /** Historical only: the removed `/skill` command. Kept so old task rows still parse. */
  | "SKILL_COMMAND";

export type TaskStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "BLOCKED_AUTH"
  | "SUPERSEDED"
  | "IGNORED"
  | "FAILED_POLICY"
  | "COMPLETED_WITH_POLICY_VIOLATION"
  | "BLOCKED_CREDENTIAL_SCOPE";

/** Current status for the signed-in requester, derived from the retained task and its request records. */
export interface PersonalTaskStatus {
  taskId: string;
  project: string;
  phase: "queued" | "running" | "action_required" | "succeeded" | "failed" | "cancelled";
  status: TaskStatus;
  actionSince?: string;
  url: string;
}

export type ReportStatus =
  | "PENDING"
  | "SENDING"
  | "RETRY_SCHEDULED"
  | "REPORTED"
  | "FAILED_FINAL"
  | "SUPPRESSED";

export type StatusNoteState = "CREATING" | "CREATED" | "FAILED" | "RETRYABLE";

export type WorkerPhase = "PREPARING" | "EXECUTING" | "REPORTING";

export type LogStream = "stdout" | "stderr" | "system" | "gitlab";

export interface ProjectRef {
  id: number;
  pathWithNamespace: string;
  webUrl?: string;
  defaultBranch?: string;
}

export interface MergeRequestRef {
  iid: number;
  title?: string;
  sourceBranch: string;
  targetBranch: string;
  sourceProject?: ProjectRef;
  targetProject?: ProjectRef;
  webUrl?: string;
}

export interface IssueRef {
  iid: number;
  title?: string;
  description?: string;
  state?: string;
  webUrl?: string;
  labels?: string[];
}

export interface ActorIdentity {
  gitlabUserId?: number;
  username: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  profileUrl?: string;
}

export interface AxExecutionIdentity {
  task: { atespace: string; name: string };
  executionId: string;
  requestHash: string;
  requestPath: string;
  directory: string;
  /** The execution uses the Actor's dedicated reference preparer Guest. */
  guestRole?: "project-reference-preparer";
  /** The sealed command owns a Playwright browser and needs its shutdown budget. */
  playwright?: true;
}

export interface RunnerExecutionCheckpoint {
  backend: "ax";
  revision: number;
  execution: AxExecutionIdentity;
  phase: "prepared" | "starting" | "running" | "unconfirmed" | "exited";
  processId?: string;
  offsets: { stdout: number; stderr: number };
  /** Metering context of this AX agent execution, retained when another worker takes over observation. */
  agentUsage?: { tokenPhase?: string; forkedFrom?: string; forkRecorded?: boolean };
  exitCode?: number;
}

/** Cancellation detail only. For a held slot, at is the lease deadline.
 * A slot release or expiry does not certify that the runner exited. */
export type ProjectSlot = { state: "held" | "released" | "expired"; at: string };

/** Task detail only. No other task IDs, timestamps or queue positions. */
export interface QueueWaitAdvice {
  canCancel: boolean;
  estimate?: {
    lowMinutes: number;
    highMinutes: number;
    samples: number;
    validation: { earlier: number; within: number; later: number };
  };
}

/** Public diagnostics contain only fixed categories and an opaque run reference. */
export const executionFailureStages = [
  "checkout", "runner-start", "runner-receipt", "process", "model", "final-answer",
  "review-json", "review-schema", "candidate", "browser-start", "browser-artifacts",
] as const;
export const executionFailureCategories = [
  ...executionFailureStages, "model-access", "model-unavailable", "auth",
  "missing", "unreadable", "declined", "unexpected-format",
  "ENOENT", "EACCES", "EPERM", "ENOSPC", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND",
] as const;
export interface TaskExecutionFailure {
  stage: (typeof executionFailureStages)[number];
  category: (typeof executionFailureCategories)[number];
  exitCode?: number;
}
/** Highest observed effect. A plan's optional head is the input MR revision. */
export type TaskEffectEvidence =
  | { stage: "generated"; source: "plan"; headSha?: string }
  | { stage: "committed"; source: "git"; headSha: string }
  | { stage: "pushed"; source: "source-branch"; headSha: string }
  | { stage: "verified"; source: "pipeline" | "playwright"; headSha: string };

export interface TaskExecutionEvidence {
  backend: "docker" | "substrate" | "unknown" | "mixed";
  runId?: string;
  /** Source head confirmed at publication, distinct from the original checkout. */
  publishedHeadSha?: string;
  /** Absent when there is no object or matching server receipt to read back. */
  effect?: TaskEffectEvidence;
  failure?: TaskExecutionFailure;
}

export interface Task {
  id: string;
  /** Public, version-pinned MR plan reference. No source or annotation tokens. */
  approvedMrPlan?: { artifactId: string; planHash: string; archivePath: string };
  mrRecovery?: { mode: "inherit" | "fresh"; automatic: boolean; missing: boolean };
  /** Internal execution envelope; never visible through ordinary Task APIs. */
  privateReviewQuestion?: true;
  trigger: TriggerType;
  status: TaskStatus;
  project: ProjectRef;
  mergeRequest?: MergeRequestRef;
  issue?: IssueRef;
  agent: AgentName;
  command?: SlashCommand;
  dedupeKey: string;
  payload: unknown;
  triggerActor?: ActorIdentity;
  approvalActor?: ActorIdentity;
  headSha?: string;
  lastReviewedSha?: string;
  processAfter?: string;
  rerunReason?: string;
  awaitingActorOauthSince?: string;
  awaitingActorOauthUserId?: number;
  generation?: number;
  containerId?: string;
  workspacePath?: string;
  /** Internal recovery state, never sourced from webhook payload. */
  runnerExecution?: RunnerExecutionCheckpoint;
  /** Detail API projection of observed runs, never a routing input. */
  execution?: TaskExecutionEvidence;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  errorMessage?: string;
  reportStatus?: ReportStatus;
  reportAttempts?: number;
  nextReportAt?: string;
  lastReportError?: string;
  runOwner?: string;
  runClaimUntil?: string;
  workerPhase?: WorkerPhase;
  /** Queue admission waits expose the next check in processAfter, never another task's identity. */
  waitingReason?: "substrate_worker_ready" | "project_capacity";
  reportableGeneration?: number;
  reportableHeadSha?: string;
  reportDecisionAt?: string;
  statusNoteId?: string;
  statusNoteState?: StatusNoteState;
  promptComposition?: PromptComposition;
  /** Historical (pre stage 4): the removed legacy-skill-pack probe. Read-only for old tasks; no longer written. */
  feSkillsProbe?: FeSkillsProbe;
  reviewExtractionFunnel?: ReviewExtractionFunnel;
  reviewParseFailure?: ReviewParseFailure;
  /** GitLab discussion references confirmed by this task's successful review writeback. */
  publishedReviewDiscussions?: ReviewViewFindingDiscussion[];
  /**
   * D4 read-only auth-source fact, derived per response by the operator API
   * (never a persisted task column). Lives on the shared `Task` so every
   * serialiser that returns a task — task list, task detail, approvals —
   * carries the same shape without a parallel decorated type.
   */
  authSource?: TaskAuthSource;
}

/** Why a requested copilot route could not be honored on a given launch. */
export type ProviderDegradedReason =
  | "copilot_not_connected"
  | "proxy_token_unavailable"
  | "copilot_token_invalid"
  // GitHub was unreachable / rate-limited / 5xx at launch: the token may be
  // perfectly valid, so this must never be presented as a revocation.
  | "copilot_unreachable";

/**
 * Which layer of the credential hierarchy a launch resolved its credential
 * from. `explicit` = the trigger named it directly.
 */
export type TaskAuthCredentialSource = "explicit" | "project" | "group" | "system";

export interface CredentialUsageReport {
  from: string;
  to: string;
  totalTokens: number;
  unallocatedTaskCount: number;
  tasks: {
    taskId: string;
    projectPath: string;
    reference?: string;
    title?: string;
    actorUsername: string | null;
    actorGitlabUserId?: number;
    retained: boolean;
    lastUsedAt: string;
    totalTokens: number;
    /** Tokens for plan questions, already included in this row's total. */
    planQuestionTokens?: number;
  }[];
}

export const PROMPT_LANGUAGES = ["zh-CN", "en", "none"] as const;
export type PromptLanguage = typeof PROMPT_LANGUAGES[number];

export interface PromptLanguageSettings {
  /** Null inherits. An explicit "none" stops the search without adding a language instruction. */
  promptLanguage: PromptLanguage | null;
  effective: {
    value: PromptLanguage;
    source: { layer: "project" | "system" | "default" } | { layer: "group"; groupPath: string };
  };
}

/** Read-only preview, from the platform down to the edited scope. No prompt bodies. */
export interface PromptLanguagePreview {
  layers: Array<PromptLanguageSettings & {
    scope: { layer: "system" | "project" } | { layer: "group"; groupPath: string };
  }>;
  /** Only platform administrators may see cross-project totals. */
  impact?: { changed: number; unknown: number };
}

/**
 * Which layer of the run-preference hierarchy one FIELD resolved from.
 *
 * Deliberately NOT merged with `TaskAuthCredentialSource`: credentials have no
 * `user` layer and no `deployment` fallback, so one shared union would give
 * each side values it can never produce.
 */
export type TaskPreferenceSource = "explicit" | "project" | "group" | "user" | "system" | "deployment";

/**
 * Chinese label per layer, in the shared package because both the worker's
 * `Using model for …` log line and the console's task detail name the same
 * layer: two tables drifted into 「用户」 vs 「个人」 for one hit, which reads
 * like two different layers when an operator compares the log with the page.
 * Total, not partial — a new layer added to the union must be named once here
 * rather than silently falling back to a raw identifier.
 */
const PREFERENCE_SOURCE_LABELS: Record<TaskPreferenceSource, string> = {
  explicit: "显式指定",
  project: "项目",
  group: "群组",
  user: "个人",
  system: "系统",
  deployment: "部署默认",
};

export function preferenceSourceLabel(source: TaskPreferenceSource): string {
  return PREFERENCE_SOURCE_LABELS[source];
}

export interface TaskPreferenceField {
  value: string;
  source: TaskPreferenceSource;
  /**
   * scopeRef of the winning layer. Recorded for `group` only: a project's ref
   * is a numeric id the detail view already shows as a path, and a user's is a
   * GitLab uid that means nothing to whoever is reading the task.
   */
  ref?: string;
}

/**
 * The layered preference that actually drove a launch. No `agent` field: the
 * agent is currently picked by the trigger, not by any preference layer, so
 * recording a layer for it would turn a placeholder into a historical fact.
 */
export interface TaskRunPreference {
  model?: TaskPreferenceField;
  effort?: TaskPreferenceField;
}

/**
 * "（来自 <层>）" for a preference field. `explicit` and `deployment` produce
 * nothing: the first is already visible as the trigger's own argument, and the
 * second is not a layer anybody configured. Only `group` carries its ref — the
 * group path is what distinguishes a near group from a far one.
 *
 * In the shared package so the console task detail and the GitLab status note
 * render the same suffix; if the two drifted, an operator comparing a note
 * with the page would read one preference as two different layers.
 */
export function preferenceOriginSuffix(field: TaskPreferenceField | undefined): string {
  if (!field || field.source === "explicit" || field.source === "deployment") {
    return "";
  }
  const layer = preferenceSourceLabel(field.source);
  return field.source === "group" && field.ref ? `（来自 ${layer} ${field.ref}）` : `（来自 ${layer}）`;
}

/**
 * The upstream a task ACTUALLY ran on, plus the request it degraded from.
 * `requested && actual === "default"` is exactly the degraded case.
 */
export interface TaskAuthSource {
  actual: "copilot" | "default" | "custom";
  gateway?: "codex-apikey" | "codex-native-oauth" | "claude-apikey" | "gemini-apikey" | "agy-native-oauth";
  requested?: "copilot" | "default";
  degradedReason?: ProviderDegradedReason;
  /**
   * Model the launch asked for: the copilot mapping's primary id, or the
   * console-chosen native default. Absent when the CLI's own default ran.
   */
  model?: string;
  /** Native credential shape — native only, absent when unconfigured. */
  nativeMethod?: "apiKey" | "oauth" | "unknown";
  /** AgentCredential.id of the credential this run used. */
  credentialId?: string;
  /**
   * Owner username snapshotted AT LAUNCH. Renderers must not re-read it from
   * the credential store: a rename would rewrite the history of finished runs.
   */
  ownerUsername?: string;
  /**
   * Credential label snapshot. Rendered wherever attribution is shown (task
   * detail, worker logs, GitLab notes) in place of the owner.
   */
  label?: string;
  source?: TaskAuthCredentialSource;
  /**
   * Present only when the layered run preference actually drove this launch;
   * absent means the injected model/effort came from `models.json` and no
   * layer may be claimed for it.
   */
  preference?: TaskRunPreference;
  /**
   * True when this deployment is not applying layered preferences at all, so
   * whatever a project or group configured was saved and displayed but never
   * injected. Computed server-side (the console must not read deployment env
   * vars) and only meaningful together with a missing `preference`.
   */
  preferenceDisabled?: boolean;
}

export type FeSkillsStatus = "available" | "degraded" | "unavailable";

/**
 * Capability tokens a probed SKILL.md advertises, beyond merely existing.
 *
 * Presence of a skill NAME says nothing about which output contract that
 * skill's body implements (#63 review): the legacy skill mount is a mutable mount, so
 * an fe-agent deployment that expects legacy-skill-pack !16 can find a pre-!16
 * `gl-review-mr` whose SKILL.md has no ci-agent output profile at all. The
 * prompt layer must be able to tell those apart, so the probe records the
 * capability it can actually verify from the file it read.
 *
 * Deliberately a small closed vocabulary rather than free text: each token is
 * derived from distinctive markers in the SKILL.md body (see
 * `skillCapabilities()` in packages/runner/src/legacy-skill-pack-probe.ts) and is
 * consumed by exactly one prompt branch.
 *
 * - `emit-ci-agent` — `/gl-review-mr` declares the `--emit ci-agent` flag AND
 *   carries a "ci-agent Output Profile" heading (#63).
 * - `fix-methodology` — `/gl-fix-mr-comments` carries BOTH methodology steps
 *   the shell migrated to it (#61 T3.1): the commitlint commit step and the
 *   visual/design browser re-verification step. Without this token the shell
 *   keeps injecting its own methodology, because a stale checkout that merely
 *   has the skill NAME would otherwise have that methodology suppressed in
 *   favour of a skill body that never covers it — the exact A2 regression the
 *   fallback rule exists to prevent.
 */
export type FeSkillsCapability = "emit-ci-agent" | "fix-methodology";

/** Skill name plus the content hash of the SKILL.md observed at probe time. */
export interface FeSkillsSkillRef {
  name: string;
  contentHash: string;
  /**
   * Capabilities detected in this skill's SKILL.md. Absent (rather than empty)
   * on records written by probes older than #63's capability detection, so a
   * legacy persisted probe is indistinguishable from "none detected" only when
   * the consumer treats both as not-capable — which is the fail-closed
   * behaviour every consumer wants.
   */
  capabilities?: FeSkillsCapability[];
}

/**
 * Deterministic legacy-skill-pack availability fact recorded at task preparation time.
 * See `probeFeSkills()` for the exact status boundary, including the
 * fail-closed `unavailable` semantics when the probe itself throws.
 */
export interface FeSkillsProbe {
  status: FeSkillsStatus;
  /** Probed plugin root; absent when `the legacy skill directory` is not configured. */
  dir?: string;
  /** Missing plugin dir, unreadable SKILL.md files, and unresolved references. */
  missing: string[];
  /** Matched skill names + SKILL.md content hashes at probe time. */
  skills: FeSkillsSkillRef[];
  /** Set when the probe threw; the status is forced to `unavailable`. */
  probeError?: string;
  probedAt: string;
}

export interface PromptComposition {
  blocks: Array<{ id: string; hash: string }>;
  promptHash: string;
  /** Historical (pre stage 4): whether legacy-skill-pack snapshots reached the prompt. No longer written. */
  feSkillsSnapshotHit?: boolean;
  /** Probe status that decided the legacy-skill-pack statement injected into the prompt. */
  feSkillsStatus?: FeSkillsStatus;
  /** Skill names + content hashes the probe observed for this prompt. */
  feSkillsSkills?: FeSkillsSkillRef[];
  /**
   * Blocks the shell deliberately did NOT inject, with the reason (#61 T3.1).
   *
   * `blocks` keeps its invariant — every entry corresponds to text actually in
   * the prompt, so it stays cross-checkable against `promptHash` — which means
   * a skipped block cannot be represented there without a fake hash. But plain
   * absence is indistinguishable from a block silently dropped by a bug, and
   * the #54 composition contract is how a task is audited after the fact. This
   * sibling array is the affirmative record: it names the block, the deciding
   * per-skill verdict, and the owner that replaced it.
   *
   * Omitted entirely (not present-and-empty) when nothing was skipped, which is
   * what keeps every fallback composition byte-identical to pre-#61.
   */
  skippedBlocks?: PromptSkippedBlock[];
  /**
   * The skill bound to this task's role slot (prompt-skill-separation stage 4),
   * with the reason it was or was not used.
   */
  routedSkill?: RoutedSkillRecord;
  /**
   * docs/design/project-profile-design.md §3.1: the project profile rules this
   * prompt carried (with the version each was at) and the ones the budget cut.
   * Absent when the task got no profile block.
   */
  profile?: ProfileInjectionRecord;
}

export interface RoutedSkillRecord {
  role: string;
  /**
   * What fills the slot: a bound skill, or a text methodology a Maintainer
   * wrote for it (D17). Records written before texts existed omit it; read
   * absent as `skill`.
   */
  kind?: "skill" | "text";
  /** `<package>:<skill>`; for a text, `text:<scopeKind>[:<scopeRef>]` naming the layer that set it. */
  skill: string;
  /** Skills only. */
  packageSha?: string;
  /** Skills only: the binding added supplementary text after the skill (D19). */
  hasText?: boolean;
  /** `used` replaced the slot's generic methodology; otherwise the generic one stayed. */
  outcome: "used" | "missing-capability" | "unavailable";
  detail?: string;
}

/** One deliberately-skipped prompt block and why (#61 T3.1). */
export interface PromptSkippedBlock {
  /** The `track()` id this block would have been recorded under. */
  id: string;
  /**
   * Per-skill verdict that decided the skip. NOT the same as the directory
   * `feSkillsStatus`: a sibling skill's missing reference makes the directory
   * `degraded` while the target skill itself is fully `available`, so the
   * directory status alone cannot explain the skip.
   */
  verdict: FeSkillsStatus;
  /** Human-readable reason naming the owning skill. */
  reason: string;
  /** The legacy-skill-pack skill that now owns this methodology. */
  ownedBy: string;
}

export interface ReviewExtractionFunnel {
  candidateBlocks: number;
  parsedBlocks: number;
  extractedComments: number;
}

/**
 * Observability record for review JSON that could not be parsed, or that
 * parsed but did not match the review payload schema (see
 * `apps/server/src/review-schema.ts`).
 *
 * Strictly non-blocking: comment extraction always proceeds best-effort and is
 * never gated on this record. A task can therefore carry both a
 * `reviewParseFailure` and a non-empty set of extracted comments -- e.g. one
 * fenced block was malformed while another parsed, or a comment was missing
 * `category` yet still yielded a usable body.
 */
export interface ReviewParseFailure {
  /**
   * "parse" -- at least one JSON candidate failed `JSON.parse`.
   * "schema" -- every candidate parsed, but at least one failed schema validation.
   * "both"  -- both kinds occurred in the same message.
   */
  kind: "parse" | "schema" | "both";
  /** Number of candidate blocks that failed `JSON.parse`. */
  parseErrors: number;
  /** Number of parsed candidates that failed schema validation. */
  schemaErrors: number;
  /**
   * Comment entries the payload offered that yielded no published comment,
   * counted in the same unit as `ReviewExtractionFunnel.extractedComments`.
   * Block counts cannot express this: one block carrying a good comment plus a
   * rejected one still reports 1 candidate / 1 parsed / 1 extracted.
   *
   * Always written (INCLUDING 0) by the current reporter, so the field's
   * presence identifies a rejection-aware record. It stays optional only for
   * records persisted before that counting existed; readers must treat
   * `undefined` as "unknown", not as zero, and fall back accordingly.
   */
  rejectedComments?: number;
  /** Bounded, human-readable details for the first few failures. */
  details: ReviewParseFailureDetail[];
  detectedAt: string;
}

export interface ReviewParseFailureDetail {
  kind: "parse" | "schema";
  /** Parse-error message, or the schema issue message. */
  message: string;
  /** Dotted field path for schema issues (e.g. `comments.0.category`). */
  path?: string;
  /** Truncated raw text of the offending candidate, for parse failures. */
  rawPreview?: string;
}

export interface AgentLog {
  id: string;
  taskId: string;
  stream: LogStream;
  message: string;
  timestamp: string;
}

export interface AgentSession {
  id: string;
  taskId: string;
  agent: AgentName;
  status: "OPEN" | "CLOSED";
  containerId?: string;
  workspacePath?: string;
  attachTokenHash?: string;
  attachTokenUserId?: number;
  attachTokenExpiresAt?: string;
  gitlabUserId?: number;
  gitlabUsername?: string;
  expiresAt: string;
  createdAt: string;
}

export interface SkillSnapshot {
  id: string;
  taskId: string;
  name: string;
  /**
   * `package` — resolved from a registered skill package (prompt-skill-
   * separation stage 4). The other values only appear on rows written before
   * the legacy skill directories were removed.
   */
  source: "package" | "global" | "project" | "temporary-inline" | "temporary-path" | "temporary-url";
  contentHash: string;
  content: string;
  /** `package` snapshots: the package the skill came from and its pinned version. */
  packageName?: string;
  packageSha?: string;
  /** `package` snapshots: the role slot this skill is bound to, when it is the slot's skill. */
  role?: string;
  /**
   * Absolute path this SKILL.md was read from, as the RUNNER sees it.
   *
   * Recorded so the prompt's skill index (#65) can name the exact file the
   * scanner chose rather than a search the agent has to disambiguate: on
   * marketplace layouts `staleRevisionDirNames()` deliberately picks ONE
   * active revision, and a recursive find under the root also returns the
   * stale ones it skipped (a previous review review).
   *
   * Absent for snapshots that never came from a file (`temporary-inline`,
   * `temporary-url`) and for rows written before #65.
   */
  filePath?: string;
  createdAt: string;
}

export interface GitLabContextSnapshotBase {
  contextSnapshotId: string;
  taskId: string;
  trigger: TriggerType;
  selector: string;
  contextFetchedAt: string;
  integrationParametersDetected?: boolean;
  unavailableReason?: "api_error" | "permission_denied" | "not_found" | "budget_exhausted";
  maxItems: number;
  maxBytes: number;
  includedBytes: number;
  truncated: boolean;
  omittedItemCount: number;
  latestIncludedNoteId?: number | string;
  latestIncludedDiscussionId?: number | string;
  latestQueriedNoteId?: number | string;
  latestQueriedDiscussionId?: number | string;
  redaction: {
    applied: boolean;
    rules: string[];
  };
}

export interface GitLabNoteContext {
  id: number | string;
  orderKey: string;
  /** Public /fix instruction from a current project Developer, for this MR review only. */
  verifiedFix?: true;
  authorUsername?: string;
  authorIsBot: boolean;
  system: boolean;
  createdAt?: string;
  updatedAt?: string;
  body: string;
  redactedBodyHash: string;
  redacted: boolean;
}

export interface IssueContextSnapshot extends GitLabContextSnapshotBase {
  selector: "issue-plan";
  projectId?: number | string;
  issue: {
    iid: number;
    title: string;
    description: string;
    state: string;
    webUrl?: string;
    updatedAt?: string;
    labels?: string[];
  };
  notes: GitLabNoteContext[];
}

export interface GitLabDiscussionContext {
  rootOmitted?: boolean;
  id: number | string;
  notes: GitLabNoteContext[];
  resolved?: boolean;
  resolutionSource?: "human" | "bot" | "automatic" | "unknown";
  filePath?: string;
  line?: number;
}

export interface MergeRequestContextSnapshot extends GitLabContextSnapshotBase {
  pagesTruncated?: boolean;
  selector: "mr-review" | "mr-status-note" | "mr-auto-fix";
  mergeRequest: {
    iid: number;
    title: string;
    /** Redacted current MR description captured from the fresh GitLab context read. */
    description?: string;
    state: string;
    webUrl?: string;
    sourceBranch?: string;
    targetBranch?: string;
    headSha?: string;
  };
  discussions: GitLabDiscussionContext[];
  approvals?: {
    approvedBy: string[];
    approvalsRequired?: number;
  };
}

export type GitLabContextSnapshot = IssueContextSnapshot | MergeRequestContextSnapshot;

export type SlashHelpTopic =
  | { command: "review" | "fix" | "batch" | "ci-rebase" | "ci-commits" | "ask" | "clear-context" | "cancel" | "help" }
  | { command: "plan"; action?: "status" | "revise" | "approve" }
  | { command: "session"; action?: "open" | "url" | "close" }
  | { command: "unknown"; query: string };

export type SlashCommand =
  | {
      kind: "review";
      agent?: AgentName;
      scope: ReviewScope;
      integration?: boolean;
      /** Free text after the options: what the reviewer wants this review to focus on. Absent for a bare `/review`. */
      instruction?: string;
    }
  | {
      kind: "fix";
      instruction: string;
      inheritContext?: boolean;
      noPlan?: true;
      agent?: AgentName;
    }
  | {
      kind: "batch";
      items: string[];
      raw: string;
      inheritContext?: boolean;
      noPlan?: true;
      agent?: AgentName;
    }
  | {
      kind: "ci-rebase";
      inheritContext?: boolean;
      agent?: AgentName;
    }
  | {
      kind: "ci-commits";
      instruction?: string;
      rebase?: true;
      inheritContext?: boolean;
      agent?: AgentName;
    }
  | {
      kind: "session";
      action: "open" | "close" | "url";
      agent?: AgentName;
    }
  | {
      kind: "ask";
      message: string;
      agent?: AgentName;
    }
  | {
      kind: "issue-plan";
      agent: "addon-agy";
      instruction?: string;
    }
  | {
      kind: "plan";
      action: "approve" | "status" | "revise";
      agent?: "codex";
      feedback?: string;
      inheritContext?: boolean;
    }
  | {
      kind: "help";
      topic?: SlashHelpTopic;
    }
  | {
      kind: "cancel";
    }
  | {
      kind: "clear_context";
      scope: "all" | "fix";
    };

export interface GitLabUser {
  id?: number;
  username?: string;
  name?: string;
  email?: string;
  avatar_url?: string;
  web_url?: string;
}

export interface GitLabProjectPayload {
  id?: number;
  path_with_namespace: string;
  web_url?: string;
  default_branch?: string;
}

export interface GitLabMergeRequestPayload {
  iid: number;
  title?: string;
  state?: string;
  action?: string;
  source_branch: string;
  target_branch: string;
  source?: GitLabProjectPayload;
  target?: GitLabProjectPayload;
  source_project?: GitLabProjectPayload;
  source_project_id?: number;
  target_project?: GitLabProjectPayload;
  target_project_id?: number;
  url?: string;
  web_url?: string;
  author_id?: number;
  author?: GitLabUser;
  last_commit?: {
    id?: string;
    sha?: string;
  };
}

export interface GitLabIssuePayload {
  iid: number;
  title?: string;
  description?: string;
  state?: string;
  action?: string;
  url?: string;
  web_url?: string;
  labels?: GitLabLabelPayload[];
}

export interface GitLabLabelPayload {
  id?: number;
  title?: string;
  name?: string;
}

export interface GitLabWebhookPayload {
  object_kind?: string;
  event_type?: string;
  user?: GitLabUser;
  project?: GitLabProjectPayload;
  assignees?: GitLabUser[];
  reviewers?: GitLabUser[];
  labels?: GitLabLabelPayload[];
  merge_request?: GitLabMergeRequestPayload;
  issue?: GitLabIssuePayload;
  builds?: GitLabPipelineBuildPayload[];
  object_attributes?: Record<string, unknown>;
  changes?: Record<string, unknown>;
}

export interface GitLabPipelineBuildPayload {
  id?: number;
  name?: string;
  stage?: string;
  status?: string;
  web_url?: string;
}
