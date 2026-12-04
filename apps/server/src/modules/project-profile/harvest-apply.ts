/**
 * Project profile harvest, phase 3 (docs/design/project-profile-design.md
 * §2.2.5–§2.2.9): read the agent's JSON, keep only what cites real evidence,
 * fold it into the rule library (support, same fingerprint, the 90-day
 * rejection suppression, revival), refresh the outcome statistics, and move
 * the cursor and the month's tokens in one state write.
 *
 * Nothing here runs unless the task succeeded so far: a JSON that does not
 * parse fails the task and leaves the cursor where it was.
 */
import {
  matchesPathGlob,
  PROFILE_HARVEST_RESULT_KEY,
  profileAutoPromotedNote,
  profileRulesLookSimilar,
  type FindingOutcomeRecord,
  type ProfileHarvestResult,
  type ProfileHarvestStateRecord,
  type ProfileRule,
  type ProfileRuleContent,
  type ProfileRuleOrigin,
  type ProfileSettings,
  type Task,
} from "@ci-agent/shared";

import { extractFencedJsonBlocks } from "../../json-extraction.ts";
import {
  calibrationCandidates,
  falsePositiveStats,
  findingGroupKey,
  independentSignalCount,
  negativeDisableDecisions,
  profileRevivedNote,
  promotionDecision,
  ruleOutcomeTally,
  PROFILE_OUTCOME_WINDOW_DAYS,
  type FindingReplyStance,
} from "./outcome.ts";
import { isAfterCursor, type HarvestEvidenceRef, type ProfileHarvestCollection, type ProfileHarvestGitLab } from "./harvest-collect.ts";
import { PROFILE_HARVEST_MAX_CANDIDATES } from "./harvest-prompt.ts";
import { profileHarvestMonthKey } from "./harvest-time.ts";
import {
  parseProfileRuleContent,
  profileRuleFingerprint,
  projectProfileScope,
  ProfileValidationError,
  type FindingOutcomeInput,
  type ProfileHarvestStatePatch,
  type ProfileRuleEvidenceInput,
} from "../../project-profile.ts";
import type { AuditAction, AuditStore, ProjectProfileStore, TaskLogStore, TaskQueueStore } from "../../store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** §2.1.2 / §2.2.9: a rejected fingerprint suppresses new candidates this long. */
export const PROFILE_REJECTION_SUPPRESS_DAYS = 90;
/** §2.2.6: an active rule uncited this long may be stale. */
export const PROFILE_STALE_UNCITED_DAYS = 180;
/** §2.2.6: injected at least this often and never cited. */
export const PROFILE_STALE_INJECT_COUNT = 30;
/** §2.2.9: past this many files only the "injected, never cited" test applies. */
export const PROFILE_STALE_TREE_MAX_FILES = 50_000;
const CALIBRATION_EVIDENCE_LIMIT = 30;
const STATUS_NOTE_MAX = 200;

// ---------------------------------------------------------------------------
// Parsing the agent's output (§2.2.9 输出契约)
// ---------------------------------------------------------------------------

export class ProfileHarvestOutputError extends Error {}

export type HarvestCandidate =
  | { action: "new"; content: ProfileRuleContent; evidence: string[]; confidence: number }
  | { action: "support"; seq: number; evidence: string[]; confidence: number };

export interface ParsedHarvestOutput {
  candidates: HarvestCandidate[];
  /** Reply key → the agent's stance; only keys that were in the input. */
  replies: Map<string, FindingReplyStance>;
  /** Entries thrown away: unknown evidence, an unknown or inactive `seq`, an invalid rule, past the 15 kept. */
  dropped: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The last fenced JSON block holding `candidates` or `replies`; else the whole message as JSON. */
function outputObject(message: string): Record<string, unknown> {
  const blocks = extractFencedJsonBlocks(message).reverse();
  for (const block of blocks) {
    try {
      const value: unknown = JSON.parse(block);
      if (isRecord(value) && ("candidates" in value || "replies" in value)) return value;
    } catch {
      // try the next block
    }
  }
  const trimmed = message.trim();
  for (const text of [trimmed, trimmed.slice(trimmed.indexOf("{"), trimmed.lastIndexOf("}") + 1)]) {
    if (!text) continue;
    try {
      const value: unknown = JSON.parse(text);
      if (isRecord(value) && ("candidates" in value || "replies" in value)) return value;
    } catch {
      // fall through
    }
  }
  throw new ProfileHarvestOutputError("agent 的最终回答里没有合法的候选 JSON");
}

export function parseProfileHarvestOutput(
  message: string | undefined,
  context: { evidenceKeys: ReadonlySet<string>; replyKeys: ReadonlySet<string>; rules: readonly { seq: number; status: string }[] },
): ParsedHarvestOutput {
  if (!message?.trim()) throw new ProfileHarvestOutputError("agent 没有给出最终回答");
  const root = outputObject(message);
  const rawCandidates = root.candidates ?? [];
  const rawReplies = root.replies ?? [];
  if (!Array.isArray(rawCandidates)) throw new ProfileHarvestOutputError("candidates 必须是数组");
  if (!Array.isArray(rawReplies)) throw new ProfileHarvestOutputError("replies 必须是数组");
  let dropped = 0;
  const candidates: HarvestCandidate[] = [];
  for (const raw of rawCandidates) {
    const candidate = harvestCandidate(raw, context);
    if (candidate) candidates.push(candidate);
    else dropped += 1;
  }
  // Stable: equal confidence keeps the agent's order.
  const kept = candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => b.candidate.confidence - a.candidate.confidence || a.index - b.index)
    .slice(0, PROFILE_HARVEST_MAX_CANDIDATES)
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.candidate);
  dropped += candidates.length - kept.length;
  const replies = new Map<string, FindingReplyStance>();
  for (const raw of rawReplies) {
    if (!isRecord(raw) || typeof raw.key !== "string" || !context.replyKeys.has(raw.key)) continue;
    if (raw.stance === "agree" || raw.stance === "disagree" || raw.stance === "unclear") replies.set(raw.key, raw.stance);
  }
  return { candidates: kept, replies, dropped };
}

function harvestCandidate(
  raw: unknown,
  context: { evidenceKeys: ReadonlySet<string>; rules: readonly { seq: number; status: string }[] },
): HarvestCandidate | undefined {
  if (!isRecord(raw)) return undefined;
  const evidence = Array.isArray(raw.evidence) ? [...new Set(raw.evidence.filter((key): key is string => typeof key === "string"))] : [];
  // §2.2.9: every cited key must be one the input gave; one made-up key discards the entry.
  if (evidence.length === 0 || evidence.some((key) => !context.evidenceKeys.has(key))) return undefined;
  if (Array.isArray(raw.evidence) && raw.evidence.length !== raw.evidence.filter((key) => typeof key === "string").length) return undefined;
  const confidence = typeof raw.confidence === "number" && Number.isFinite(raw.confidence) ? Math.min(1, Math.max(0, raw.confidence)) : 0.5;
  if (raw.action === "support") {
    const seq = raw.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq)) return undefined;
    const rule = context.rules.find((candidate) => candidate.seq === seq);
    if (!rule || (rule.status !== "active" && rule.status !== "candidate")) return undefined;
    return { action: "support", seq, evidence, confidence };
  }
  if (raw.action !== "new") return undefined;
  try {
    const content = parseProfileRuleContent({
      title: raw.title,
      body: raw.body,
      ...(raw.why !== undefined ? { why: raw.why } : {}),
      category: raw.category,
      strength: raw.strength ?? "should",
      pathGlobs: raw.globs ?? [],
      languages: raw.languages ?? [],
      ...(raw.triggers !== undefined ? { triggers: raw.triggers } : {}),
    });
    return { action: "new", content, evidence, confidence };
  } catch (error) {
    if (error instanceof ProfileValidationError) return undefined;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Applying it
// ---------------------------------------------------------------------------

export interface ApplyProfileHarvestDeps {
  store: Pick<
    TaskQueueStore,
    | "getTask"
    | "updateTask"
  > & Pick<
    ProjectProfileStore,
    | "listProfileRules"
    | "createProfileRule"
    | "updateProfileRule"
    | "addProfileRuleEvidence"
    | "updateProfileRuleStats"
    | "getProfileSettings"
    | "recordFindingOutcomes"
    | "listFindingOutcomes"
    | "getProfileHarvestState"
    | "updateProfileHarvestState"
    | "incrementProfileHarvestTokens"
  > & Pick<
    TaskLogStore,
    | "listTokenUsageEvents"
  > & Pick<
    AuditStore,
    | "createAuditEvent"
    | "listAuditEvents"
  >;
  /** For the stale check's file list; absent = only the "injected, never cited" test. */
  gitlab?: Pick<ProfileHarvestGitLab, "getProject" | "listRepositoryTree">;
  log?: (message: string) => Promise<void> | void;
  /** §2.2.10: keeps the output filter's samples in step; absent = no samples maintained. */
  outputFilter?: { syncSamples(projectId: number, taskId: string, now?: Date): Promise<{ added: number; removed: number; error?: string }> };
}

export interface ApplyProfileHarvestInput {
  task: Pick<Task, "id" | "project" | "createdAt" | "startedAt">;
  collection: ProfileHarvestCollection;
  /** Undefined when no agent ran (nothing worth extracting). */
  output?: ParsedHarvestOutput;
  now: Date;
  /**
   * §2.2.12 history backfill batch: the evidence the agent cites is marked
   * `backfill` (it never counts toward auto-promotion), no candidate is
   * promoted, and `finish` records the batch on the backfill instead of
   * moving the daily harvest's cursor and month.
   */
  backfill?: { finish(tokens: number, result: ProfileHarvestResult): Promise<void> };
}

/** Rule writes this run made, and the candidates whose promotion is to be recomputed. */
interface ApplyTally {
  created: number;
  evidenceAdded: number;
  revived: number;
  activated: number;
  disabled: number;
  touched: Set<number>;
}

export async function applyProfileHarvest(deps: ApplyProfileHarvestDeps, input: ApplyProfileHarvestInput): Promise<ProfileHarvestResult> {
  const { store } = deps;
  const { task, collection, output, now } = input;
  const projectId = task.project.id;
  const scope = projectProfileScope(projectId);
  const nowIso = now.toISOString();
  const tally: ApplyTally = { created: 0, evidenceAdded: 0, revived: 0, activated: 0, disabled: 0, touched: new Set() };
  const notes = [...collection.notes];

  // 1. The outcomes that waited for a reply's stance: only `disagree` turns them into a rejection (§2.2.9).
  const pending = collection.pending.map((entry): FindingOutcomeInput => {
    const disagrees = entry.replyKeys.some((key) => output?.replies.get(key) === "disagree");
    return disagrees ? { ...entry.record, outcome: "rejected", signal: "replied_disagree" } : entry.record;
  });
  await store.recordFindingOutcomes(pending);

  const settings = await store.getProfileSettings(scope);
  const rejections = await rejectionTimes(store, projectId, now);
  const writer = new RuleWriter(deps, scope, projectId, task.id, rejections, settings, tally, now);
  await writer.refresh();

  // 2. The agent's candidates.
  for (const candidate of output?.candidates ?? []) {
    const evidence = candidate.evidence.map((key) => evidenceInput(collection.evidence[key]!, task.id, input.backfill !== undefined));
    if (candidate.action === "support") {
      await writer.addEvidence(candidate.seq, evidence);
    } else {
      await writer.upsertCandidate(candidate.content, originOf(candidate.evidence.map((key) => collection.evidence[key]!)), evidence);
    }
  }

  // 3. Statistics over the 90-day window: calibration candidates, rule counters, negative auto-disable.
  const outcomes = await store.listFindingOutcomes(projectId, { since: new Date(now.getTime() - PROFILE_OUTCOME_WINDOW_DAYS * DAY_MS).toISOString() });
  for (const calibration of calibrationCandidates(falsePositiveStats(outcomes, nowIso))) {
    const samples = outcomes
      .filter((outcome) => outcome.outcome === "rejected" && sameGroup(outcome, calibration))
      .slice(-CALIBRATION_EVIDENCE_LIMIT);
    await writer.upsertCandidate(
      {
        title: calibration.title,
        body: calibration.body,
        category: calibration.category,
        strength: "avoid",
        pathGlobs: [],
        languages: [],
        triggers: ["review"],
        examples: {},
        pinned: false,
      },
      "calibration",
      samples.map((sample) => outcomeEvidence(sample, task)),
    );
  }
  // §2.2.12 (B1): a backfill batch never promotes; its candidates wait for a Maintainer or for recent signals.
  if (!input.backfill) await writer.promoteTouched();
  const ruleTally = ruleOutcomeTally(outcomes, nowIso);
  const rules = await writer.refresh();
  const paths = await defaultBranchPaths(deps, projectId, rules, now);
  await store.updateProfileRuleStats(scope, rules.map((rule) => {
    const entry = ruleTally.get(rule.seq);
    return {
      seq: rule.seq,
      acceptCount: entry?.accepted ?? 0,
      rejectCount: entry?.rejected ?? 0,
      staleSince: isStale(rule, now, paths) ? (rule.staleSince ?? nowIso) : null,
    };
  }));
  for (const decision of negativeDisableDecisions(rules, ruleTally, settings)) {
    const result = await store.updateProfileRule(scope, decision.seq, { status: "disabled", statusNote: decision.statusNote, promotionDueAt: null }, { statuses: ["active"] });
    if (!result.ok) continue;
    tally.disabled += 1;
    await audit(store, "profile_rule_disable", projectId, task.id, `P-${decision.seq}`, decision.statusNote);
  }

  // 3b. §2.2.10 output-filter samples: new rejected findings and live avoid rules; a failure only logs.
  if (deps.outputFilter) {
    const synced = await deps.outputFilter.syncSamples(projectId, task.id, now);
    if (synced.error) await deps.log?.(`画像收集：输出侧过滤样本未更新：${synced.error}`);
    else if (synced.added + synced.removed > 0) await deps.log?.(`画像收集：输出侧过滤样本新增 / 更新 ${synced.added} 条，删除 ${synced.removed} 条`);
  }

  // 4. Cursor, run time, tokens: one state write, only now that everything above held.
  const tokens = await taskTokens(store, task, now);
  if (!input.backfill) await finishHarvestState(store, projectId, task.id, collection.cursor, tokens, now);
  if (collection.truncated) notes.push("本轮输入有截断，剩余部分留给下一轮");
  const result: ProfileHarvestResult = {
    mergeRequests: input.backfill ? collection.consumed : collection.input.window.mergeRequests.length,
    outcomes: collection.outcomes.length + pending.length,
    candidatesCreated: tally.created,
    evidenceAdded: tally.evidenceAdded,
    revived: tally.revived,
    activated: tally.activated,
    disabled: tally.disabled,
    agentRan: output !== undefined,
    tokens,
    ...(output && output.dropped > 0 ? { droppedEntries: output.dropped } : {}),
    ...(collection.truncated ? { truncated: true } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
  await input.backfill?.finish(tokens, result);
  return result;
}

/** The payload with the run's result recorded under `PROFILE_HARVEST_RESULT_KEY`. */
export function withHarvestResult(payload: unknown, result: ProfileHarvestResult): Record<string, unknown> {
  const base = isRecord(payload) ? payload : {};
  return { ...base, [PROFILE_HARVEST_RESULT_KEY]: result };
}

export function harvestResultOf(payload: unknown): ProfileHarvestResult | undefined {
  if (!isRecord(payload)) return undefined;
  const value = payload[PROFILE_HARVEST_RESULT_KEY];
  return isRecord(value) ? (value as unknown as ProfileHarvestResult) : undefined;
}

// ---- rule writes ----

function evidenceInput(ref: HarvestEvidenceRef, harvestTaskId: string, backfill = false): ProfileRuleEvidenceInput {
  return {
    kind: ref.kind,
    sourceKey: ref.sourceKey,
    mergeRequestIid: ref.mergeRequestIid,
    ...(ref.url ? { url: ref.url } : {}),
    ...(ref.quote ? { quote: ref.quote } : {}),
    ...(ref.authorUsername ? { authorUsername: ref.authorUsername } : {}),
    observedAt: ref.observedAt,
    harvestTaskId,
    ...(backfill ? { backfill: true } : {}),
  };
}

function outcomeEvidence(sample: FindingOutcomeRecord, task: Pick<Task, "id" | "project">): ProfileRuleEvidenceInput {
  const mrUrl = task.project.webUrl ? `${task.project.webUrl}/-/merge_requests/${sample.mergeRequestIid}` : undefined;
  return {
    kind: "finding_outcome",
    sourceKey: `outcome:${sample.reviewTaskId}:${sample.findingIndex}`,
    mergeRequestIid: sample.mergeRequestIid,
    ...(mrUrl ? { url: mrUrl } : {}),
    ...(sample.excerpt ? { quote: sample.excerpt } : {}),
    observedAt: sample.decidedAt,
    harvestTaskId: task.id,
  };
}

/** The origin of a new candidate: the source most of its evidence came from (§2.2.9). */
export function originOf(refs: readonly Pick<HarvestEvidenceRef, "kind">[]): ProfileRuleOrigin {
  const counts = { harvest_comment: 0, harvest_finding: 0, harvest_fix: 0 };
  for (const ref of refs) {
    if (ref.kind === "finding_outcome") counts.harvest_finding += 1;
    else if (ref.kind === "fix_rewrite") counts.harvest_fix += 1;
    else counts.harvest_comment += 1;
  }
  return (Object.entries(counts) as Array<[ProfileRuleOrigin, number]>)
    .reduce((best, entry) => (entry[1] > best[1] ? entry : best))[0];
}

function sameGroup(outcome: FindingOutcomeRecord, group: { findingCategory: string; severity: string }): boolean {
  const key = findingGroupKey(outcome);
  return key.category === group.findingCategory && key.severity === group.severity;
}

/** Seq → when it was last rejected by hand, from the audit trail of the last 90 days. */
async function rejectionTimes(store: ApplyProfileHarvestDeps["store"], projectId: number, now: Date): Promise<Map<number, string>> {
  const events = await store.listAuditEvents({
    projectId,
    actions: ["profile_rule_reject"],
    from: new Date(now.getTime() - PROFILE_REJECTION_SUPPRESS_DAYS * DAY_MS).toISOString(),
    order: "desc",
    limit: 1000,
  }).catch(() => []);
  const times = new Map<number, string>();
  for (const event of events) {
    const match = /^P-(\d+)\b/.exec(event.result);
    if (match && !times.has(Number(match[1]))) times.set(Number(match[1]), event.createdAt);
  }
  return times;
}

async function audit(
  store: ApplyProfileHarvestDeps["store"],
  action: AuditAction,
  projectId: number,
  taskId: string,
  result: string,
  detail?: string,
): Promise<void> {
  await store.createAuditEvent({
    action,
    source: "system",
    result,
    projectId,
    taskId,
    ...(detail ? { detail: detail.slice(0, 500) } : {}),
  }).catch(() => undefined);
}

class RuleWriter {
  private rules: ProfileRule[] = [];

  constructor(
    private readonly deps: ApplyProfileHarvestDeps,
    private readonly scope: ReturnType<typeof projectProfileScope>,
    private readonly projectId: number,
    private readonly taskId: string,
    private readonly rejections: ReadonlyMap<number, string>,
    private readonly settings: ProfileSettings,
    private readonly tally: ApplyTally,
    private readonly now: Date,
  ) {}

  async refresh(): Promise<ProfileRule[]> {
    this.rules = await this.deps.store.listProfileRules(this.scope);
    return this.rules;
  }

  private rule(seq: number): ProfileRule | undefined {
    return this.rules.find((rule) => rule.seq === seq);
  }

  async addEvidence(seq: number, evidence: readonly ProfileRuleEvidenceInput[]): Promise<number> {
    const added = await this.deps.store.addProfileRuleEvidence(this.scope, seq, evidence);
    this.tally.evidenceAdded += added;
    if (this.rule(seq)?.status === "candidate") this.tally.touched.add(seq);
    if (added > 0) await this.refresh();
    return added;
  }

  /**
   * §2.2.5 / §2.2.9: a candidate of the same fingerprint takes the evidence,
   * so does a live rule; a rejected one within 90 days absorbs it and comes
   * back once its evidence doubled; otherwise a new candidate.
   */
  async upsertCandidate(content: ProfileRuleContent, origin: ProfileRuleOrigin, evidence: readonly ProfileRuleEvidenceInput[]): Promise<void> {
    if (evidence.length === 0) return;
    const fingerprint = profileRuleFingerprint(content);
    const same = this.rules.filter((rule) => rule.status !== "expired" && profileRuleFingerprint(rule) === fingerprint);
    const live = same.find((rule) => rule.status === "candidate") ?? same.find((rule) => rule.status === "active" || rule.status === "disabled");
    if (live) {
      await this.addEvidence(live.seq, evidence);
      return;
    }
    const rejected = same.filter((rule) => rule.status === "rejected").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (rejected) {
      // A rule rejected as a duplicate of another: the evidence belongs to that one.
      const into = rejected.mergedIntoSeq !== undefined ? this.rule(rejected.mergedIntoSeq) : undefined;
      if (into && into.status !== "expired" && into.status !== "rejected") {
        await this.addEvidence(into.seq, evidence);
        return;
      }
      const rejectedAt = this.rejections.get(rejected.seq) ?? rejected.updatedAt;
      if (this.now.getTime() - new Date(rejectedAt).getTime() <= PROFILE_REJECTION_SUPPRESS_DAYS * DAY_MS) {
        await this.absorbIntoRejected(rejected, rejectedAt, evidence);
        return;
      }
    }
    const similar = this.rules
      .filter((rule) => (rule.status === "active" || rule.status === "candidate") && profileRulesLookSimilar(rule, content))
      .map((rule) => `P-${rule.seq}`);
    const created = await this.deps.store.createProfileRule(this.scope, {
      ...content,
      status: "candidate",
      origin,
      evidence: [...evidence],
    });
    this.tally.created += 1;
    this.tally.touched.add(created.seq);
    if (similar.length > 0) {
      // No column of its own: the console reads 「可能与 P-n 重复」 from the candidate's note.
      await this.deps.store.updateProfileRule(this.scope, created.seq, {
        statusNote: `可能与 ${similar.join("、")} 重复`.slice(0, STATUS_NOTE_MAX),
      }, { statuses: ["candidate"] });
    }
    await this.refresh();
  }

  private async absorbIntoRejected(rule: ProfileRule, rejectedAt: string, evidence: readonly ProfileRuleEvidenceInput[]): Promise<void> {
    const atRejection = rule.evidence.filter((item) => item.observedAt <= rejectedAt).length;
    const added = await this.addEvidence(rule.seq, evidence);
    if (added === 0) return;
    const total = (this.rule(rule.seq)?.evidence.length) ?? rule.evidence.length + added;
    if (total < Math.max(2, atRejection * 2)) return;
    const note = profileRevivedNote(rejectedAt, total - atRejection);
    const result = await this.deps.store.updateProfileRule(
      this.scope,
      rule.seq,
      { status: "candidate", statusNote: note, mergedIntoSeq: null, promotionDueAt: null },
      { statuses: ["rejected"] },
    );
    if (!result.ok) return;
    this.tally.revived += 1;
    await audit(this.deps.store, "profile_rule_restore", this.projectId, this.taskId, `P-${rule.seq}`, `${note}（证据达到驳回时的 2 倍，回到候选队列）`);
    await this.refresh();
  }

  /** §2.2.7 / §2.2.9: the promotion policy over every candidate this run created or fed. */
  async promoteTouched(): Promise<void> {
    await this.refresh();
    for (const seq of [...this.tally.touched].sort((a, b) => a - b)) {
      const rule = this.rule(seq);
      if (!rule || rule.status !== "candidate") continue;
      await promoteCandidate(this.deps.store, this.scope, this.projectId, rule, this.settings, this.now, this.taskId, () => {
        this.tally.activated += 1;
      });
    }
    await this.refresh();
  }
}

/** Shared with the scheduler's due-date pass: activate, schedule, or (policy changed) drop a stale due date. */
export async function promoteCandidate(
  store: Pick<ProjectProfileStore, "updateProfileRule"> & Pick<AuditStore, "createAuditEvent">,
  scope: ReturnType<typeof projectProfileScope>,
  projectId: number,
  rule: ProfileRule,
  settings: Pick<ProfileSettings, "promotionPolicy" | "promotionThreshold" | "promotionDelayDays">,
  now: Date,
  taskId: string | undefined,
  onActivated?: () => void,
): Promise<"activated" | "scheduled" | "none"> {
  const decision = promotionDecision(rule, settings, now.toISOString());
  if (decision.action === "activate") {
    const signals = independentSignalCount(rule.evidence);
    const note = profileAutoPromotedNote(signals);
    const result = await store.updateProfileRule(
      scope,
      rule.seq,
      // An empty actor: confirmedAt records when it took effect, no username marks the system.
      { status: "active", statusNote: note, promotionDueAt: null, confirmedBy: {} },
      { statuses: ["candidate"], version: rule.version },
    );
    if (!result.ok) return "none";
    onActivated?.();
    await store.createAuditEvent({
      action: "profile_rule_confirm",
      source: "system",
      result: `P-${rule.seq} v${result.rule.version}`,
      projectId,
      ...(taskId ? { taskId } : {}),
      detail: `${note}（策略 ${settings.promotionPolicy}${settings.promotionPolicy === "threshold" ? `，阈值 ${settings.promotionThreshold}` : ""}）`,
    }).catch(() => undefined);
    return "activated";
  }
  if (decision.action === "schedule") {
    await store.updateProfileRule(scope, rule.seq, { promotionDueAt: decision.setDueAt }, { statuses: ["candidate"], version: rule.version });
    return "scheduled";
  }
  if (rule.promotionDueAt && new Date(rule.promotionDueAt).getTime() <= now.getTime()) {
    // Due, but the policy no longer promotes it: drop the date so the scheduler stops looking.
    await store.updateProfileRule(scope, rule.seq, { promotionDueAt: null }, { statuses: ["candidate"], version: rule.version });
  }
  return "none";
}

// ---- "可能过期" (§2.2.6, §2.2.9) ----

/** Per project, the default branch's files, read at most once a (UTC) day. `null` = too many or unreadable. */
const treeCache = new Map<number, { day: string; paths: string[] | null }>();

async function defaultBranchPaths(
  deps: ApplyProfileHarvestDeps,
  projectId: number,
  rules: readonly ProfileRule[],
  now: Date,
): Promise<string[] | undefined> {
  if (!deps.gitlab || !rules.some((rule) => rule.status === "active" && rule.pathGlobs.length > 0)) return undefined;
  const day = now.toISOString().slice(0, 10);
  const cached = treeCache.get(projectId);
  if (cached?.day === day) return cached.paths ?? undefined;
  let paths: string[] | null = null;
  try {
    const project = await deps.gitlab.getProject(projectId);
    if (project.default_branch) {
      const tree = await deps.gitlab.listRepositoryTree(projectId, { ref: project.default_branch, maxPages: PROFILE_STALE_TREE_MAX_FILES / 100 });
      paths = tree.truncated ? null : tree.items.filter((item) => item.type === "blob").map((item) => item.path);
      if (tree.truncated) await deps.log?.(`默认分支文件超过 ${PROFILE_STALE_TREE_MAX_FILES} 个，「可能过期」只按「注入多次从未被引用」判断`);
    }
  } catch (error) {
    await deps.log?.(`读取默认分支文件清单失败，「可能过期」只按「注入多次从未被引用」判断：${error instanceof Error ? error.message : String(error)}`);
  }
  treeCache.set(projectId, { day, paths });
  return paths ?? undefined;
}

/** Test seam: forget the cached file lists. */
export function resetProfileHarvestTreeCache(): void {
  treeCache.clear();
}

/**
 * §2.2.6: active, uncited for 180 days, and either its globs match nothing
 * on the default branch or it was injected 30+ times without a citation.
 */
export function isStale(rule: ProfileRule, now: Date, paths: readonly string[] | undefined): boolean {
  if (rule.status !== "active") return false;
  const lastCited = rule.lastCitedAt ?? rule.confirmedAt ?? rule.createdAt;
  const window = PROFILE_STALE_UNCITED_DAYS * DAY_MS;
  if (now.getTime() - new Date(lastCited).getTime() < window) return false;
  const globsDead = paths !== undefined && rule.pathGlobs.length > 0
    && !rule.pathGlobs.some((glob) => paths.some((path) => matchesPathGlob(glob, path)));
  const injectedUncited = rule.injectCount >= PROFILE_STALE_INJECT_COUNT
    && rule.lastInjectedAt !== undefined
    && now.getTime() - new Date(rule.lastInjectedAt).getTime() < window;
  return globsDead || injectedUncited;
}

// ---- state ----

/** Tokens this task's runner reported (`TokenUsageEvent`). */
export async function taskTokens(
  store: Pick<TaskLogStore, "listTokenUsageEvents">,
  task: Pick<Task, "id" | "project" | "createdAt" | "startedAt">,
  now: Date,
): Promise<number> {
  const events = await store.listTokenUsageEvents(task.startedAt ?? task.createdAt, new Date(now.getTime() + 60_000).toISOString(), { projectId: task.project.id });
  return events.filter((event) => event.taskId === task.id).reduce((sum, event) => sum + event.totalTokens, 0);
}

type HarvestStateStore = Pick<TaskQueueStore, "getTask" | "updateTask"> & Pick<ProjectProfileStore, "getProfileHarvestState" | "updateProfileHarvestState" | "incrementProfileHarvestTokens">;

/** Payload key holding the tokens already added to the month for this task: settling twice adds nothing. */
export const PROFILE_HARVEST_TOKENS_SETTLED_KEY = "profileHarvestTokensSettled";

/**
 * §2.2.9 月度额度: adds this task's tokens to the month once, whether it
 * completed or failed. The task's payload remembers that it was settled; the
 * count itself is an atomic increment, so a parallel writer cannot lose it.
 */
export async function settleHarvestTokens(
  store: HarvestStateStore,
  projectId: number,
  taskId: string,
  tokens: number,
  now: Date,
): Promise<ProfileHarvestStateRecord> {
  const task = await store.getTask(taskId);
  const payload = isRecord(task?.payload) ? task!.payload as Record<string, unknown> : undefined;
  if (typeof payload?.[PROFILE_HARVEST_TOKENS_SETTLED_KEY] === "number") return store.getProfileHarvestState(projectId);
  // Count first, mark second. A failed count leaves no mark, so the failure
  // path settles again; a failed mark after a good count can only count the
  // task twice. Over-counting pauses a project a little early, under-counting
  // would let it run past its cap, so the order errs on the safe side.
  const state = await store.incrementProfileHarvestTokens(projectId, profileHarvestMonthKey(now), tokens);
  if (task) await store.updateTask(taskId, { payload: { ...(payload ?? {}), [PROFILE_HARVEST_TOKENS_SETTLED_KEY]: tokens } });
  return state;
}

/**
 * A failed run's tokens count against the month too (§2.2.9); past the cap the
 * project pauses with `monthly_cap`. The cursor is not touched.
 */
export async function settleFailedHarvestTokens(
  store: HarvestStateStore & Pick<TaskLogStore, "listTokenUsageEvents">,
  task: Pick<Task, "id" | "project" | "createdAt" | "startedAt">,
  now: Date,
): Promise<number> {
  const tokens = await taskTokens(store, task, now);
  const state = await settleHarvestTokens(store, task.project.id, task.id, tokens, now);
  if (state.monthTokens >= state.monthlyTokenCap && !state.pausedReason) {
    await store.updateProfileHarvestState(task.project.id, { pausedReason: "monthly_cap" });
  }
  return tokens;
}

/**
 * §2.2.3 / §2.2.9: cursor, last run and the pause after a successful run. The
 * cursor only moves forward (a run that read an older window never pulls it
 * back); the tokens go through `settleHarvestTokens`. A success clears the
 * failure count and a `consecutive_failures` pause; reaching the month's cap
 * pauses with `monthly_cap`.
 */
export async function finishHarvestState(
  store: HarvestStateStore,
  projectId: number,
  taskId: string,
  cursor: { at: string; iid: number } | undefined,
  tokens: number,
  now: Date,
): Promise<void> {
  const before = await store.getProfileHarvestState(projectId);
  const monthKey = profileHarvestMonthKey(now);
  const after = await settleHarvestTokens(store, projectId, taskId, tokens, now);
  const capped = after.monthKey === monthKey && after.monthTokens >= after.monthlyTokenCap;
  const advance = cursor !== undefined && isAfterCursor({ endedAt: cursor.at, iid: cursor.iid }, { at: before.cursorAt, iid: before.cursorIid });
  const patch: ProfileHarvestStatePatch = {
    ...(advance ? { cursorAt: cursor.at, cursorIid: cursor.iid } : {}),
    lastRunAt: now.toISOString(),
    lastTaskId: taskId,
    consecutiveFailures: 0,
    lastError: null,
  };
  if (capped) patch.pausedReason = "monthly_cap";
  else if (before.pausedReason === "consecutive_failures" || (before.pausedReason === "monthly_cap" && before.monthKey !== monthKey)) patch.pausedReason = null;
  await store.updateProfileHarvestState(projectId, patch);
}

/** §2.2.9 连续失败: the cursor stays; the third failure in a row pauses the project. */
export const PROFILE_HARVEST_MAX_FAILURES = 3;

export async function recordProfileHarvestFailure(
  store: Pick<ProjectProfileStore, "getProfileHarvestState" | "updateProfileHarvestState">,
  projectId: number,
  taskId: string,
  message: string,
): Promise<number> {
  const state = await store.getProfileHarvestState(projectId);
  const failures = state.consecutiveFailures + 1;
  await store.updateProfileHarvestState(projectId, {
    consecutiveFailures: failures,
    lastError: message.slice(0, 500),
    lastTaskId: taskId,
    ...(failures >= PROFILE_HARVEST_MAX_FAILURES && !state.pausedReason ? { pausedReason: "consecutive_failures" as const } : {}),
  });
  return failures;
}
