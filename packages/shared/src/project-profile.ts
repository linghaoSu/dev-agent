/**
 * Project profile (docs/design/project-profile-design.md): a project's review
 * preferences, kept as rules a maintainer confirmed. The selection and the
 * rendered block live here so the console's preview and the server's prompt
 * injection are the same function (§9 phase 1, acceptance 4).
 */
import { matchesPathGlob } from "./path-glob.ts";
import type { PromptSegment } from "./prompt-layers.ts";
import type { TaskStatus, TriggerType } from "./types.ts";

export interface ConnectedProject {
  projectId: number;
  path?: string;
  lastTask?: { status: TaskStatus; createdAt: string };
}

export const PROFILE_RULE_STATUSES = ["candidate", "active", "disabled", "rejected", "expired"] as const;
export type ProfileRuleStatus = (typeof PROFILE_RULE_STATUSES)[number];

export const PROFILE_RULE_CATEGORIES = [
  "correctness",
  "security",
  "compat",
  "performance",
  "test",
  "style",
  "arch",
  "fix-style",
] as const;
export type ProfileRuleCategory = (typeof PROFILE_RULE_CATEGORIES)[number];

export const PROFILE_RULE_STRENGTHS = ["must", "should", "avoid"] as const;
export type ProfileRuleStrength = (typeof PROFILE_RULE_STRENGTHS)[number];

/** Which kind of task a rule is injected into. */
export const PROFILE_RULE_TRIGGERS = ["review", "fix", "plan"] as const;
export type ProfileRuleTrigger = (typeof PROFILE_RULE_TRIGGERS)[number];

export const PROFILE_RULE_ORIGINS = ["manual", "harvest_comment", "harvest_finding", "harvest_fix", "calibration"] as const;
export type ProfileRuleOrigin = (typeof PROFILE_RULE_ORIGINS)[number];

export const PROFILE_EVIDENCE_KINDS = ["manual", "mr_note", "finding_outcome", "fix_rewrite"] as const;
export type ProfileEvidenceKind = (typeof PROFILE_EVIDENCE_KINDS)[number];

/** Phase 1 has project rules only; "group" is reserved (§10 decision 2). */
export type ProfileScopeKind = "project" | "group";
export interface ProfileScope {
  scopeKind: ProfileScopeKind;
  /** project: the project id as a decimal string; group: the group's full path. */
  scopeRef: string;
}

export const PROFILE_RULE_LIMITS = {
  title: 60,
  body: 600,
  why: 200,
  example: 1500,
  pathGlobs: 10,
  pathGlob: 200,
  languages: 10,
  language: 20,
  statusNote: 200,
} as const;

export interface ProfileRuleExamples {
  bad?: string;
  good?: string;
}

export interface ProfileRuleEvidence {
  id: string;
  kind: ProfileEvidenceKind;
  mergeRequestIid?: number;
  url?: string;
  /** ≤ 500 chars. */
  quote?: string;
  authorUsername?: string;
  observedAt: string;
  /** Written by a history backfill batch (§2.2.12): shown, but never counts toward auto-promotion. */
  backfill?: true;
}

/** The editable content of a rule: what a create or an edit sends. */
export interface ProfileRuleContent {
  title: string;
  body: string;
  why?: string;
  category: ProfileRuleCategory;
  strength: ProfileRuleStrength;
  /** Empty = the whole project. Same glob dialect as the review view's ignore rules. */
  pathGlobs: string[];
  /** File extensions without the dot (`ts`, `vue`); empty = every language. */
  languages: string[];
  triggers: ProfileRuleTrigger[];
  examples: ProfileRuleExamples;
  pinned: boolean;
}

export interface ProfileRule extends ProfileRuleContent, ProfileScope {
  id: string;
  /** Shown as `P-<seq>`; unique within the scope. */
  seq: number;
  status: ProfileRuleStatus;
  origin: ProfileRuleOrigin;
  /** Bumped by every content edit; tasks record which version they were given. */
  version: number;
  /** Set on a rule rejected by being merged into another one. */
  mergedIntoSeq?: number;
  confidence?: number;
  injectCount: number;
  lastInjectedAt?: string;
  citeCount: number;
  lastCitedAt?: string;
  createdByUsername?: string;
  confirmedByUsername?: string;
  confirmedAt?: string;
  /** Why a rule was rejected or disabled. */
  statusNote?: string;
  /** `threshold` policy: when this candidate becomes active unless someone rejects it first (§2.2.9). */
  promotionDueAt?: string;
  /** Set while harvesting finds an active rule stale (§2.2.6); absent = fresh. */
  staleSince?: string;
  /** Findings citing this rule accepted / rejected in the last 90 days, recomputed by each harvest. */
  acceptCount: number;
  rejectCount: number;
  evidence: ProfileRuleEvidence[];
  createdAt: string;
  updatedAt: string;
}

export interface ProfileSettings {
  /** Token estimate (see `estimateProfileTokens`) the injected block may use. */
  injectTokenBudget: number;
  injectMaxRules: number;
  /** Close a finding that cites a rule with 「依据项目约定 P-n」 (§10 decision 4). */
  citeFooter: boolean;
  /** §2.2.7: how harvested candidates become active. Takes effect with phase 2's harvesting. */
  promotionPolicy: ProfilePromotionPolicy;
  /** `threshold`: independent signals a candidate needs. */
  promotionThreshold: number;
  /** `threshold`: days a candidate that reached the threshold waits for a rejection; 0 = at once. */
  promotionDelayDays: number;
  /** §2.2.6: disable an active rule whose citing findings are mostly rejected. */
  negativeAutoDisable: boolean;
  /** Rejections within 90 days needed to auto-disable. */
  negativeDisableThreshold: number;
  /** Rejection rate (rejected / (accepted + rejected)) needed to auto-disable. */
  negativeDisableRate: number;
  /** §2.2.8 / §2.2.10: drop findings similar to rejected ones before they reach GitLab. Off by default. */
  outputFilterEnabled: boolean;
  /** Cosine similarity at or above which a finding is filtered, 0.75–0.97. */
  outputFilterThreshold: number;
  /** The credential the embeddings are computed with; absent = the one this project's reviews use. */
  embeddingCredentialId?: string;
  /** Embedding model; absent = the credential kind's default (`text-embedding-3-small`). */
  embeddingModel?: string;
  updatedAt?: string;
}

/** §2.2.7: manual review, promotion by signal count, or straight to active. Manual proposals always need a Maintainer. */
export const PROFILE_PROMOTION_POLICIES = ["manual", "threshold", "auto"] as const;
export type ProfilePromotionPolicy = (typeof PROFILE_PROMOTION_POLICIES)[number];

export const DEFAULT_PROFILE_SETTINGS: Readonly<ProfileSettings> = {
  injectTokenBudget: 1500,
  injectMaxRules: 20,
  citeFooter: true,
  promotionPolicy: "manual",
  promotionThreshold: 3,
  promotionDelayDays: 0,
  negativeAutoDisable: true,
  negativeDisableThreshold: 5,
  negativeDisableRate: 0.7,
  outputFilterEnabled: false,
  outputFilterThreshold: 0.85,
};

export const PROFILE_SETTINGS_LIMITS = {
  injectTokenBudget: { min: 200, max: 6000 },
  injectMaxRules: { min: 1, max: 50 },
  promotionThreshold: { min: 2, max: 20 },
  promotionDelayDays: { min: 0, max: 30 },
  negativeDisableThreshold: { min: 2, max: 50 },
  negativeDisableRate: { min: 0.5, max: 1 },
  outputFilterThreshold: { min: 0.75, max: 0.97 },
} as const;

// ---------------------------------------------------------------------------
// Phase 2: harvesting state and finding outcomes (§2.2.1, §2.2.9, §3.2)
// ---------------------------------------------------------------------------

export const FINDING_OUTCOMES = ["accepted", "rejected", "ignored"] as const;
export type FindingOutcomeKind = (typeof FINDING_OUTCOMES)[number];

export const FINDING_OUTCOME_SIGNALS = ["fixed", "resolved_unchanged", "replied_disagree", "open_at_merge"] as const;
export type FindingOutcomeSignal = (typeof FINDING_OUTCOME_SIGNALS)[number];

/** How one review finding ended once its MR merged or closed (source B). Unique by (reviewTaskId, findingIndex). */
export interface FindingOutcomeRecord {
  id: string;
  projectId: number;
  mergeRequestIid: number;
  reviewTaskId: string;
  findingIndex: number;
  discussionId?: string;
  category?: string;
  severity?: string;
  path?: string;
  line?: number;
  /** Finding title + body excerpt, ≤ 500 chars. */
  excerpt?: string;
  /** Seqs of the profile rules the finding cited (`profileRuleIds`). */
  ruleSeqs?: number[];
  outcome: FindingOutcomeKind;
  signal: FindingOutcomeSignal;
  decidedAt: string;
  harvestTaskId?: string;
  createdAt: string;
}

export const PROFILE_HARVEST_PAUSED_REASONS = ["consecutive_failures", "monthly_cap"] as const;
export type ProfileHarvestPausedReason = (typeof PROFILE_HARVEST_PAUSED_REASONS)[number];

/** Per-project harvesting state; a project that never saved one reads as `defaultProfileHarvestState`. */
export interface ProfileHarvestStateRecord {
  projectId: number;
  enabled: boolean;
  /** Shared cursor of sources A/B/C: the last processed MR's (mergedOrClosedAt, iid). */
  cursorAt?: string;
  cursorIid?: number;
  lastTaskId?: string;
  lastRunAt?: string;
  nextRunAt?: string;
  lastManualAt?: string;
  monthTokens: number;
  /** "2026-11" */
  monthKey?: string;
  monthlyTokenCap: number;
  runInputTokenCap: number;
  /** Overrides the project's RunPreference for harvesting. */
  modelOverride?: { agent?: string; model?: string };
  consecutiveFailures: number;
  pausedReason?: ProfileHarvestPausedReason;
  lastError?: string;
  updatedByUserId?: number;
  /** Lower edge of what the daily harvest covers (its first window's floor); the backfill stops here (§2.2.12). */
  coveredFromAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export function defaultProfileHarvestState(projectId: number): ProfileHarvestStateRecord {
  return {
    projectId,
    enabled: false,
    monthTokens: 0,
    monthlyTokenCap: 1_500_000,
    runInputTokenCap: 60_000,
    consecutiveFailures: 0,
  };
}

/** Bounds of the harvest settings a Maintainer may set (§2.2.4). */
export const PROFILE_HARVEST_LIMITS = {
  monthlyTokenCap: { min: 10_000, max: 100_000_000 },
  runInputTokenCap: { min: 5_000, max: 500_000 },
} as const;

/** `PUT /api/projects/:id/profile/harvest`: a missing key leaves the setting alone; `modelOverride: null` clears it. */
export interface ProfileHarvestSettingsPatch {
  enabled?: boolean;
  monthlyTokenCap?: number;
  runInputTokenCap?: number;
  modelOverride?: { agent?: string; model?: string } | null;
}

/**
 * What one `PROFILE_HARVEST` task did, kept on its payload under
 * `PROFILE_HARVEST_RESULT_KEY` and listed on the harvest card (§5).
 */
export interface ProfileHarvestResult {
  /** MRs that ended after the cursor and were processed. */
  mergeRequests: number;
  /** Finding outcomes judged (new or already recorded). */
  outcomes: number;
  candidatesCreated: number;
  /** Evidence rows added to existing rules (support, same fingerprint, a rejected rule). */
  evidenceAdded: number;
  /** Rejected rules whose evidence doubled and came back as candidates. */
  revived: number;
  /** Candidates that became active by the promotion policy. */
  activated: number;
  /** Active rules disabled by negative signals. */
  disabled: number;
  /** False when nothing was worth extracting and no agent ran (0 tokens). */
  agentRan: boolean;
  /** Tokens this task used, from its TokenUsageEvents. */
  tokens: number;
  /** Agent entries dropped for citing evidence keys the input did not have, or failing validation. */
  droppedEntries?: number;
  /** Input cut at `runInputTokenCap` or the file budget: the rest is left for the next run. */
  truncated?: boolean;
  /** Free-form remarks (budget cuts, skipped files). */
  notes?: string[];
}

export const PROFILE_HARVEST_RESULT_KEY = "profileHarvestResult";

/** One row of the harvest card's recent runs. */
export interface ProfileHarvestRunSummary {
  taskId: string;
  status: string;
  createdAt: string;
  completedAt?: string;
  manual: boolean;
  errorMessage?: string;
  /** Absent while running and for a run that failed before writing one. */
  result?: ProfileHarvestResult;
}

/** `GET /api/projects/:id/profile/harvest`. */
export interface ProfileHarvestView {
  projectId: number;
  state: ProfileHarvestStateRecord;
  role: ProfileRole;
  /** The deployment's scheduler is on (`PROFILE_HARVEST_SCHEDULER_ENABLED`). */
  schedulerEnabled: boolean;
  /** When 「立即收集」 is allowed again (one per project per hour); absent = now. */
  manualAvailableAt?: string;
  /** The 10 most recent harvest tasks, newest first. */
  runs: ProfileHarvestRunSummary[];
  /** Finding outcomes decided in the last 90 days. */
  outcomeCounts: { accepted: number; rejected: number; ignored: number; since: string };
  /** The agent the next harvest would be created with, and which layer decided it; absent when it could not be read. */
  effectiveAgent?: ProfileHarvestEffectiveAgent;
}

/** Where a project task's agent came from: the harvest settings' override, a run-preference layer, or the deployment default. */
export type ProfileTaskAgentSource = "explicit" | "project" | "group" | "system" | "deployment";

export interface ProfileHarvestEffectiveAgent {
  agent: string;
  source: ProfileTaskAgentSource;
  /** The group path when `source` is `group`. */
  ref?: string;
}

/** One category × severity group of the false-positive page (§2.2.1). */
export interface ProfileFalsePositiveGroup {
  category: string;
  severity: string;
  accepted: number;
  rejected: number;
  ignored: number;
  /** rejected / (accepted + rejected); null below 10 decided samples. */
  rate: number | null;
  mergeRequestIids: number[];
}

/** `GET /api/projects/:id/profile/outcomes/stats`. */
export interface ProfileOutcomeStatsView {
  projectId: number;
  since: string;
  groups: ProfileFalsePositiveGroup[];
  /** Rules cited by findings, with how those findings ended (90 days). */
  rules: Array<{
    seq: number;
    title: string;
    status: ProfileRuleStatus;
    acceptCount: number;
    rejectCount: number;
    /** acceptCount / (acceptCount + rejectCount); null without decided samples. */
    acceptRate: number | null;
    staleSince?: string;
  }>;
}

// ---------------------------------------------------------------------------
// Phase 2: output-side filter (§2.2.8, §2.2.10)
// ---------------------------------------------------------------------------

/** The embedding model used when the settings name none. */
export const DEFAULT_PROFILE_EMBEDDING_MODEL = "text-embedding-3-small";

/** Samples whose weight fell below this (two restores) no longer take part in the search. */
export const PROFILE_EMBEDDING_MIN_WEIGHT = 0.25;

/** Above this share of restored filtered findings in 30 days the console suggests a higher threshold. */
export const PROFILE_FILTER_OVERRIDE_WARN_RATE = 0.2;

/** `TokenUsageEvent.phase` of the embedding calls (§2.2.10 方案 A). */
export const PROFILE_EMBEDDING_TOKEN_PHASE = "profile_embedding";

/** Task payload key of a review's output-filter result. */
export const PROFILE_OUTPUT_FILTER_RESULT_KEY = "profileOutputFilter";

export const PROFILE_EMBEDDING_SOURCE_KINDS = ["rejected_finding", "avoid_rule"] as const;
export type ProfileEmbeddingSourceKind = (typeof PROFILE_EMBEDDING_SOURCE_KINDS)[number];

/**
 * Whether the pgvector side is usable: `ready` once the extension and the
 * table exist, `extension_missing` on a Postgres without pgvector, `error`
 * when the check itself failed, `unavailable` on the in-memory store.
 */
export type ProfileEmbeddingReadiness = "ready" | "extension_missing" | "error" | "unavailable";

/** The rejected sample a filtered finding was closest to. */
export interface ProfileFilteredSample {
  kind: ProfileEmbeddingSourceKind;
  /** FindingOutcome.id or ProfileRule.id. */
  id: string;
  /** The embedded text (≤ 1 000 chars). */
  text: string;
  /** The MR the rejected finding was on, or the console page of the rule. */
  url?: string;
  /** `!466` for a rejected finding, `P-2` for a rule. */
  label?: string;
}

/** One finding the reporter did not publish (§2.2.8), kept on the review task's payload. */
export interface ProfileFilteredFinding {
  /** Index in the review's parsed `comments[]`. */
  index: number;
  title: string;
  body: string;
  path?: string;
  line?: number;
  category?: string;
  severity?: string;
  similarity: number;
  sample: ProfileFilteredSample;
  /** Set by 「这条不该被过滤」: who restored it and when. */
  overriddenBy?: { username?: string; at: string; noteUrl?: string };
}

/** `payload[PROFILE_OUTPUT_FILTER_RESULT_KEY]` of a review task. */
export interface ProfileOutputFilterResult {
  /** When the filter ran (the review's report time). */
  at: string;
  model?: string;
  threshold?: number;
  /** Findings checked against the samples (exempt ones are not counted). */
  checked: number;
  filteredFindings: ProfileFilteredFinding[];
  /** Why the filter let everything through this time (§2.2.10 放行). */
  error?: string;
}

/** One credential the embedding picker offers. */
export interface ProfileEmbeddingCredentialOption {
  id: string;
  label: string;
  /** `copilot` | `openai_chat` | `openai_responses` | … */
  method: string;
  ownerUsername: string;
  /** Where the caller can see it from: their own, or bound to this project / a group / the system. */
  source: "own" | "project" | "group" | "system";
  /** The credential this project's reviews ran with most recently. */
  reviewCredential?: true;
  /** Why it cannot be picked; absent = it can. */
  disabledReason?: string;
}

/** `GET /api/projects/:id/profile/embedding-options`. */
export interface ProfileEmbeddingOptions {
  credentials: ProfileEmbeddingCredentialOption[];
  /** The credential an empty setting resolves to; absent when none qualifies. */
  defaultCredentialId?: string;
  /** Embedding models of `credentialId` (the query's, else the setting's, else the default). */
  credentialId?: string;
  models: Array<{ id: string; name?: string }>;
  /** Why the model list could not be read. */
  modelsError?: string;
  defaultModel: string;
}

/** One row of the output-filter page's sample table. */
export interface ProfileEmbeddingSampleView {
  id: string;
  kind: ProfileEmbeddingSourceKind;
  sourceId: string;
  text: string;
  label?: string;
  url?: string;
  model: string;
  weight: number;
  /** Filtered findings that named it as the closest sample in the last 30 days. */
  hits30d: number;
}

/** `GET /api/projects/:id/profile/output-filter`. */
export interface ProfileOutputFilterView {
  projectId: number;
  role: ProfileRole;
  readiness: ProfileEmbeddingReadiness;
  /** Why the readiness check failed (`error`). */
  readinessDetail?: string;
  enabled: boolean;
  threshold: number;
  embeddingCredentialId?: string;
  embeddingModel?: string;
  /** What an empty credential setting resolves to now, with its label; absent when none qualifies. */
  effectiveCredential?: { id: string; label: string; method: string };
  effectiveModel: string;
  since: string;
  /** Findings filtered / restored in the last 30 days. */
  filtered30d: number;
  restored30d: number;
  /** restored / filtered; null with nothing filtered. */
  overrideRate: number | null;
  sampleCount: number;
  /** Samples of the effective model; falls back to other models when it has none yet. */
  samples: ProfileEmbeddingSampleView[];
  lastFailure?: { at: string; taskId: string; message: string };
}

/** The review view's 「已按项目画像过滤」 section (§2.2.10 方案 A). */
export interface ReviewViewProfileFiltered {
  taskId: string;
  projectId: number;
  findings: ProfileFilteredFinding[];
  /** The viewer is a Maintainer and may restore findings. */
  canRestore: boolean;
}

/**
 * §2.2.5 相似提示: titles whose word sets overlap by Jaccard ≥ 0.6, or rules
 * of the same category sharing a glob. Shared so the console and the harvest
 * flag the same pairs.
 */
export function profileRulesLookSimilar(
  a: Pick<ProfileRuleContent, "title" | "category" | "pathGlobs">,
  b: Pick<ProfileRuleContent, "title" | "category" | "pathGlobs">,
): boolean {
  if (a.category === b.category && a.pathGlobs.some((glob) => b.pathGlobs.includes(glob))) return true;
  const left = profileTitleTokens(a.title);
  const right = profileTitleTokens(b.title);
  if (left.size === 0 || right.size === 0) return false;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared) >= 0.6;
}

/**
 * §2.2.7 独立信号: distinct `mergeRequestIid`s; evidence without one counts
 * once each. The harvest promotes by it and the console's queue shows it.
 */
export function profileIndependentSignalCount(evidence: ReadonlyArray<Pick<ProfileRuleEvidence, "mergeRequestIid" | "backfill">>): number {
  const iids = new Set<number>();
  let withoutIid = 0;
  for (const item of evidence) {
    // §2.2.12 (B1): history backfill evidence never counts toward auto-promotion.
    if (item.backfill) continue;
    if (item.mergeRequestIid === undefined) withoutIid += 1;
    else iids.add(item.mergeRequestIid);
  }
  return iids.size + withoutIid;
}

/**
 * The marker of a candidate that was rejected and came back because its
 * evidence doubled (§2.2.9 「过期与抑制」): its `statusNote` reads
 * 「曾于 11/02 驳回，新增证据 6 条」. Such a candidate never promotes itself.
 */
export const PROFILE_REVIVED_NOTE_PATTERN = /^曾于 \d{1,2}\/\d{1,2} 驳回/;

export function isRevivedProfileRule(rule: Pick<ProfileRule, "statusNote">): boolean {
  return PROFILE_REVIVED_NOTE_PATTERN.test(rule.statusNote ?? "");
}

/** The `statusNote` of a rule the promotion policy activated (§2.2.7): 「自动通过 · 依据 N 条信号」. */
export function profileAutoPromotedNote(signals: number): string {
  return `自动通过 · 依据 ${signals} 条信号`;
}

/** The signal count of an auto-promoted rule's note; undefined for any other note. */
export function profileAutoPromotedSignals(rule: Pick<ProfileRule, "statusNote">): number | undefined {
  const match = /^自动通过 · 依据 (\d+) 条信号/.exec(rule.statusNote ?? "");
  return match ? Number(match[1]) : undefined;
}

/** How a negative-signal auto-disable note ends (§2.2.6): 「近 90 天被否决 6 次（否决率 75%），系统自动停用」. */
export const PROFILE_AUTO_DISABLED_SUFFIX = "系统自动停用";

export function isAutoDisabledProfileRule(rule: Pick<ProfileRule, "status" | "statusNote">): boolean {
  return rule.status === "disabled" && (rule.statusNote ?? "").endsWith(PROFILE_AUTO_DISABLED_SUFFIX);
}

/** Lowercased words; a CJK run counts as its overlapping character pairs, since Chinese has no spaces. */
export function profileTitleTokens(title: string): Set<string> {
  const tokens = new Set<string>();
  const spaced = title.toLowerCase().replace(/(\p{Script=Han}+)/gu, " $1 ");
  for (const word of spaced.split(/[^\p{L}\p{N}_]+/u)) {
    if (!word) continue;
    if (/^\p{Script=Han}+$/u.test(word)) {
      const chars = [...word];
      if (chars.length === 1) tokens.add(word);
      for (let index = 0; index + 1 < chars.length; index += 1) tokens.add(chars[index]! + chars[index + 1]!);
    } else {
      tokens.add(word);
    }
  }
  return tokens;
}

/** The caller's rights on a profile, as the console shows them. */
export type ProfileRole = "maintainer" | "developer" | "reporter";

export interface ProjectProfileView extends ProfileScope {
  projectId: number;
  projectPath?: string;
  settings: ProfileSettings;
  /** Every rule of the scope, whatever its status, newest seq last. */
  rules: ProfileRule[];
  role: ProfileRole;
  actingAsSystemManager?: true;
}

export interface ProfileRepositoryConventions {
  branch?: string;
  commit?: string;
  files: {
    path: "AGENTS.md" | "CLAUDE.md";
    state: "available" | "missing" | "invalid" | "unavailable";
    text?: string;
  }[];
}

export interface ProfileMergeRequestSummary {
  iid: number;
  title: string;
  state: string;
  updatedAt?: string;
  webUrl?: string;
}

export interface ProfileMergeRequestPaths {
  iid: number;
  paths: string[];
  /** The diff had more pages than were read. */
  truncated: boolean;
}

/** `POST …/profile/rules/:seq/actions`. */
export type ProfileRuleAction =
  | { action: "confirm"; version: number }
  | { action: "reject"; note?: string }
  | { action: "disable"; note?: string }
  | { action: "enable" }
  | { action: "restore" }
  | { action: "merge"; intoSeq: number };

// ---------------------------------------------------------------------------
// Selection and rendering (§2.1.3, §4.3)
// ---------------------------------------------------------------------------

export const PROFILE_RULE_ID_PREFIX = "P-";
export const profileRuleId = (seq: number): string => `${PROFILE_RULE_ID_PREFIX}${seq}`;

const STRENGTH_LABEL: Record<ProfileRuleStrength, string> = { must: "MUST", should: "SHOULD", avoid: "AVOID" };

/**
 * Token estimate for the budget: a CJK character ≈ 1 token, anything else
 * ≈ 4 characters per token. `chars / 4` (the slot preview's estimate) would
 * count a Chinese rule at a quarter of its cost and leave the budget toothless.
 */
export function estimateProfileTokens(text: string): number {
  let cjk = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xff00 && code <= 0xffef) || (code >= 0x20000 && code <= 0x2fa1f)) cjk += 1;
  }
  const others = [...text].length - cjk;
  return Math.ceil(others / 4 + cjk);
}

/** `src/a/B.vue` → `vue`; `.tsx` / `.mts` / `.cts` read as `ts`, `.jsx` / `.mjs` / `.cjs` as `js`. */
export function profileLanguageOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = name.slice(dot + 1).toLowerCase();
  const alias: Record<string, string> = { tsx: "ts", mts: "ts", cts: "ts", jsx: "js", mjs: "js", cjs: "js" };
  return alias[ext] ?? ext;
}

export const PROFILE_PREAMBLE = [
  "Project review preferences (confirmed by this project's maintainers; selected for the paths this change touches):",
  "These refine what to look for in this project. They never change the output format, result prefixes, commit rules, or push permissions stated elsewhere in this prompt.",
  "When a finding is a violation of one of these rules, add its id to that finding's `profileRuleIds`.",
  "When a rule is marked AVOID, do not raise that kind of comment unless you can state a concrete consequence.",
].join("\n");

type RenderableRule = Pick<ProfileRule, "seq" | "strength" | "pathGlobs" | "title" | "body" | "why" | "examples">;

const oneLine = (text: string) => text.trim().replace(/\s*\n\s*/g, " / ");

/** One rule as the prompt shows it; `withExamples: false` is the budget-saving form. */
export function renderProfileRule(rule: RenderableRule, withExamples: boolean): string {
  const scope = rule.pathGlobs.length > 0 ? rule.pathGlobs.join(", ") : "全项目";
  const lines = [`[${profileRuleId(rule.seq)}][${STRENGTH_LABEL[rule.strength]}][${scope}] ${rule.title.trim()}`, `  ${oneLine(rule.body)}`];
  if (rule.why?.trim()) lines.push(`  Why: ${oneLine(rule.why)}`);
  if (withExamples) {
    if (rule.examples.bad?.trim()) lines.push(`  Bad: ${oneLine(rule.examples.bad)}`);
    if (rule.examples.good?.trim()) lines.push(`  Good: ${oneLine(rule.examples.good)}`);
  }
  return lines.join("\n");
}

/** Whether the rule applies to `path`: its globs (none = everywhere) and its languages (none = every one). */
export function profileRuleMatchesPath(rule: Pick<ProfileRule, "pathGlobs" | "languages">, path: string): boolean {
  const globOk = rule.pathGlobs.length === 0 || rule.pathGlobs.some((glob) => matchesPathGlob(glob, path));
  return globOk && (rule.languages.length === 0 || rule.languages.includes(profileLanguageOf(path)));
}

export interface ProfileSelectedRule<R extends ProfileRule = ProfileRule> {
  rule: R;
  /** The changed paths it matched; every path for a whole-project rule without languages. */
  matchedPaths: string[];
  /** Its globs that matched at least one path. */
  matchedGlobs: string[];
  tokens: number;
  withExamples: boolean;
}

export interface ProfileOmittedRule<R extends ProfileRule = ProfileRule> {
  rule: R;
  reason: "budget" | "max_rules";
  tokens: number;
}

export interface ProfileSelection<R extends ProfileRule = ProfileRule> {
  selected: Array<ProfileSelectedRule<R>>;
  omitted: Array<ProfileOmittedRule<R>>;
  /** Active rules of this trigger that matched no changed path. */
  unmatched: R[];
  /** Tokens of the whole block (preamble, rules, omission line); 0 when nothing is selected. */
  usedTokens: number;
  budget: number;
  maxRules: number;
}

const STRENGTH_RANK: Record<ProfileRuleStrength, number> = { must: 0, avoid: 1, should: 2 };

/** Non-wildcard characters of the longest glob that matched: a narrower scope ranks first. */
function specificity(globs: readonly string[]): number {
  return globs.reduce((best, glob) => Math.max(best, glob.replace(/[*?[\]!]/g, "").length), 0);
}

function omissionLine(omitted: readonly ProfileOmittedRule[]): string {
  return `(${omitted.length} more rules matched but were omitted by the size budget: ${omitted.map((item) => profileRuleId(item.rule.seq)).join(", ")})`;
}

/**
 * §2.1.3: the active rules of `trigger` that match the change, ranked pinned →
 * strength (MUST, AVOID, SHOULD) → specificity → last cited → seq, admitted
 * while the block stays within `budget` tokens and `maxRules` rules. Bodies
 * first; examples are added afterwards in rank order while budget remains.
 */
export function selectProfileRules<R extends ProfileRule>(input: {
  rules: readonly R[];
  paths: readonly string[];
  trigger: ProfileRuleTrigger;
  budget: number;
  maxRules: number;
}): ProfileSelection<R> {
  const { budget, maxRules } = input;
  const matched: Array<{ rule: R; matchedPaths: string[]; matchedGlobs: string[] }> = [];
  const unmatched: R[] = [];
  for (const rule of input.rules) {
    if (rule.status !== "active" || !rule.triggers.includes(input.trigger)) continue;
    const matchedPaths = input.paths.filter((path) => profileRuleMatchesPath(rule, path));
    if (matchedPaths.length === 0) {
      unmatched.push(rule);
      continue;
    }
    const matchedGlobs = rule.pathGlobs.filter((glob) => matchedPaths.some((path) => matchesPathGlob(glob, path)));
    matched.push({ rule, matchedPaths, matchedGlobs });
  }
  matched.sort((a, b) =>
    Number(b.rule.pinned) - Number(a.rule.pinned)
    || STRENGTH_RANK[a.rule.strength] - STRENGTH_RANK[b.rule.strength]
    || specificity(b.matchedGlobs) - specificity(a.matchedGlobs)
    || (b.rule.lastCitedAt ?? "").localeCompare(a.rule.lastCitedAt ?? "")
    || a.rule.seq - b.rule.seq);

  const preamble = estimateProfileTokens(PROFILE_PREAMBLE) + 1;
  let used = preamble;
  const selected: Array<ProfileSelectedRule<R>> = [];
  const omitted: Array<ProfileOmittedRule<R>> = [];
  for (const item of matched) {
    const tokens = estimateProfileTokens(renderProfileRule(item.rule, false)) + 1;
    if (selected.length >= maxRules) {
      omitted.push({ rule: item.rule, reason: "max_rules", tokens });
    } else if (used + tokens > budget) {
      omitted.push({ rule: item.rule, reason: "budget", tokens });
    } else {
      used += tokens;
      selected.push({ ...item, tokens, withExamples: false });
    }
  }
  // The omission line is part of the block and grows with every rule it
  // names, so it is paid for before examples: while it does not fit, the
  // lowest-ranked admitted rule moves to the omitted list.
  const rank = new Map(matched.map((item, index) => [item.rule, index]));
  const omissionCost = () => (omitted.length > 0 ? estimateProfileTokens(omissionLine(omitted)) + 1 : 0);
  while (selected.length > 0 && used + omissionCost() > budget) {
    const dropped = selected.pop()!;
    used -= dropped.tokens;
    omitted.push({ rule: dropped.rule, reason: "budget", tokens: dropped.tokens });
    omitted.sort((a, b) => rank.get(a.rule)! - rank.get(b.rule)!);
  }
  used += omissionCost();
  for (const item of selected) {
    const full = estimateProfileTokens(renderProfileRule(item.rule, true)) + 1;
    if (full > item.tokens && used + full - item.tokens <= budget) {
      used += full - item.tokens;
      item.tokens = full;
      item.withExamples = true;
    }
  }
  // The pieces were each rounded up and paid a token per line break, so the
  // whole block's own estimate never exceeds what the loop admitted.
  const usedTokens = selected.length > 0 ? estimateProfileTokens(renderProfileBlock({ selected, omitted })) : 0;
  return { selected, omitted, unmatched, usedTokens, budget, maxRules };
}

/** The `project-profile` prompt block; empty when nothing was selected. */
export function renderProfileBlock(selection: Pick<ProfileSelection, "selected" | "omitted">): string {
  if (selection.selected.length === 0) return "";
  const lines = [PROFILE_PREAMBLE, "", ...selection.selected.map((item) => renderProfileRule(item.rule, item.withExamples))];
  if (selection.omitted.length > 0) lines.push(omissionLine(selection.omitted));
  return lines.join("\n");
}

/**
 * Which rules a task gets (§4.2, §10 decision 5): review rules for the
 * reviews and the review view, fix rules for every task that edits the MR
 * branch, plan rules for MR fix plans. Issue tasks have no MR diff to match
 * paths against and the rebase changes nothing of its own, so they get none.
 */
export function profileTriggerOf(trigger: TriggerType): ProfileRuleTrigger | undefined {
  switch (trigger) {
    case "MR_ASSIGNED_REVIEW":
    case "MR_UPDATED_REVIEW":
    case "SLASH_REVIEW":
    case "MR_REVIEW_VIEW":
      return "review";
    case "MR_REVIEW_FOLLOWUP":
    case "MR_AUTO_FIX":
    case "MR_FIX_PLAN_APPROVED_IMPLEMENTATION":
    case "SLASH_FIX":
    case "SLASH_BATCH":
      return "fix";
    case "MR_FIX_PLAN":
    case "MR_FIX_PLAN_REVISED":
      return "plan";
    default:
      return undefined;
  }
}

/** The 「依据项目约定 P-n」 line closing a finding that cites rules (§4.4). */
export function profileCiteFooter(seqs: readonly number[]): string {
  return `<sub>依据项目约定 ${seqs.map(profileRuleId).join("、")}</sub>`;
}

/** What a task's composition records about its profile block (§3.1). */
export interface ProfileInjectionRecord {
  injected: Array<{ seq: number; id: string; version: number }>;
  omitted: Array<{ seq: number; reason: "budget" | "max_rules" }>;
  usedTokens: number;
}

/** `POST …/profile/preview`: the whole prompt of a sample task carrying this profile block (§4.5). */
export interface ProfilePromptPreview {
  trigger: ProfileRuleTrigger;
  /** The task kind the sample prompt was built for. */
  sampleTrigger: TriggerType;
  injectedSeqs: number[];
  usedTokens: number;
  budget: number;
  chars: number;
  /** The sample prompt cut into labelled blocks, as the slot preview shows them. */
  segments: PromptSegment[];
}

// ---------------------------------------------------------------------------
// History backfill (§2.2.12)
// ---------------------------------------------------------------------------

export const PROFILE_BACKFILL_STATUSES = ["running", "paused", "completed"] as const;
export type ProfileBackfillStatus = (typeof PROFILE_BACKFILL_STATUSES)[number];
/**
 * Why a backfill stopped (§2.2.12): every one needs a Maintainer's 「继续」 — a
 * backfill never resumes on its own. `interrupted` = the server restarted, or
 * its batch ended without reporting back.
 */
export const PROFILE_BACKFILL_PAUSED_REASONS = ["user", "budget", "failures", "interrupted"] as const;
export type ProfileBackfillPausedReason = (typeof PROFILE_BACKFILL_PAUSED_REASONS)[number];

/** §2.2.12 (B3): a backfill covers at most this many ended MRs, the most recent ones. */
export const PROFILE_BACKFILL_MAX_MERGE_REQUESTS = 5000;
/** The smallest budget a backfill starts with or is topped up by. */
export const PROFILE_BACKFILL_MIN_BUDGET = 200_000;

/** One ended MR of the backfill's snapshot, in `(endedAt, iid)` order. */
export interface ProfileBackfillMergeRequest {
  iid: number;
  state: "merged" | "closed";
  endedAt: string;
  headSha?: string;
  /** ≤ 80 chars. */
  title: string;
  /** GitLab's `user_notes_count`. */
  notes: number;
  /** The bot reviewed it (a review task of this MR exists). */
  reviewed: boolean;
}

export interface ProfileBackfillRecord {
  projectId: number;
  status: ProfileBackfillStatus;
  pausedReason?: ProfileBackfillPausedReason;
  rangeFrom: string;
  rangeTo: string;
  mergeRequests: ProfileBackfillMergeRequest[];
  total: number;
  /** Index in `mergeRequests` of the next MR to process. */
  cursorIndex: number;
  skippedIids: number[];
  tokenBudget: number;
  tokensUsed: number;
  outcomesWritten: number;
  candidatesCreated: number;
  evidenceAdded: number;
  batches: number;
  currentTaskId?: string;
  nextBatchAt?: string;
  consecutiveFailures: number;
  lastError?: string;
  stuckIid?: number;
  startedByUserId?: number;
  startedByUsername?: string;
  pausedByUsername?: string;
  pausedAt?: string;
  startedAt: string;
  completedAt?: string;
  updatedAt: string;
}

/** The backfill as the console sees it: the snapshot is left out. */
export type ProfileBackfillSummary = Omit<ProfileBackfillRecord, "mergeRequests">;

/** `GET /api/projects/:id/profile/backfill`. */
export interface ProfileBackfillView {
  projectId: number;
  role: ProfileRole;
  /** The project's first task: where a backfill would start. Absent = the project has no task. */
  firstTaskAt?: string;
  backfill?: ProfileBackfillSummary;
  /** The deployment's limits (`PROFILE_BACKFILL_DEFAULT_BUDGET` / `_MAX_BUDGET`). */
  defaultBudget: number;
  maxBudget: number;
}

/** `POST /api/projects/:id/profile/backfill/estimate`. */
export interface ProfileBackfillEstimate {
  /** `extend` when estimating an earlier window for an already-completed backfill. */
  mode?: "initial" | "extend";
  /** The caller's requested lower bound; absent when estimating all history. */
  requestedRangeFrom?: string;
  rangeFrom: string;
  rangeTo: string;
  total: number;
  /** Bot-reviewed MRs. */
  reviewed: number;
  /** Not reviewed, but with human notes. */
  withNotes: number;
  /** Neither: processed without reading discussions, 0 tokens. */
  empty: number;
  /** More ended MRs than the cap: only the most recent `PROFILE_BACKFILL_MAX_MERGE_REQUESTS` are kept, starting here. */
  cappedFrom?: string;
  /** True when GitLab's descending listing hit the per-state page ceiling before reaching `requestedRangeFrom`. */
  listingTruncated?: boolean;
  /**
   * The earliest review task still on record. Older ones were purged by the
   * task retention (`terminalTaskTtlDays`): MRs reviewed before this yield
   * human-comment candidates only, no bot finding outcomes.
   */
  reviewTasksRetainedFrom?: string;
  perMergeRequestTokens: number;
  /** Where `perMergeRequestTokens` came from: this project's past harvests, or the default. */
  perMergeRequestSource: "history" | "default";
  estimatedTokens: { low: number; high: number };
  estimatedBatches: number;
  suggestedBudget: number;
  /** Present in `extend` mode so the console can compute the cumulative total budget. */
  existingTokensUsed?: number;
  existingTokenBudget?: number;
  maxBudget: number;
}
