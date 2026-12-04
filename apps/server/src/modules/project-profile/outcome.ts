/**
 * Project profile phase 2 (docs/design/project-profile-design.md §2.2.1,
 * §2.2.6, §2.2.7, §2.2.9): how a review finding ended, the per-category
 * false-positive rates and calibration candidates built on them, the rule
 * outcome tally and negative-signal auto-disable, and candidate promotion.
 *
 * Pure: no store, no GitLab, no clock other than the `now` passed in.
 */
import {
  isRevivedProfileRule,
  PROFILE_AUTO_DISABLED_SUFFIX,
  PROFILE_REVIVED_NOTE_PATTERN,
  PROFILE_RULE_CATEGORIES,
  profileIndependentSignalCount,
  type FindingOutcomeKind,
  type FindingOutcomeRecord,
  type FindingOutcomeSignal,
  type ProfileRule,
  type ProfileRuleCategory,
  type ProfileSettings,
} from "@ci-agent/shared";

import { canonicalSeverity, normalizeReviewTaxonomy } from "../../review-taxonomy.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Every statistic here looks back this far (§2.2.1, §2.2.6). */
export const PROFILE_OUTCOME_WINDOW_DAYS = 90;
/** Below this many accepted + rejected findings a group has no rate (§2.2.1). */
export const FALSE_POSITIVE_MIN_SAMPLES = 10;
/** A group at or above this rejection rate yields a calibration candidate (§2.2.1). */
export const CALIBRATION_RATE_THRESHOLD = 0.6;

// ---------------------------------------------------------------------------
// Judging one finding (§2.2.1 source B, §2.2.9)
// ---------------------------------------------------------------------------

/**
 * Replies that say a finding will not be acted on. The same phrases the review
 * prompt already lists for "a maintainer reply says it will not be fixed"
 * (`prompt-methodology.ts`, review history instruction). 「不改」 is left out on
 * purpose: as a substring it also matches 「不改变」「改不改」. There is
 * no shared constant to import: the prompt carries them as prose.
 */
export const FINDING_DISAGREE_PHRASES = [
  "不修复",
  "不处理",
  "暂不处理",
  "won't fix",
  "wont fix",
  "wontfix",
  "as designed",
  "by design",
  "accepted risk",
] as const;

/** Case-insensitive; curly apostrophes and runs of spaces read as their plain forms. */
export function replyDisagrees(text: string): boolean {
  const normalized = text.toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/\s+/g, " ");
  return FINDING_DISAGREE_PHRASES.some((phrase) => normalized.includes(phrase));
}

/** The agent's reading of a reply the phrases did not match (§2.2.9 phase 2 `replies`). */
export type FindingReplyStance = "agree" | "disagree" | "unclear";

export interface FindingOutcomeJudgeInput {
  /** The finding's discussion is resolved. */
  resolved: boolean;
  /**
   * The anchored lines disappeared or changed between the review's head and
   * the MR's final head (`modules/review-view/finding-track.ts`'s line mapping).
   * undefined = could not be mapped.
   */
  anchorChanged?: boolean;
  /** Texts of the non-bot replies in the discussion. */
  replies?: readonly string[];
  /** Set only when phase 2 classified a reply the phrases did not match. */
  agentStance?: FindingReplyStance;
}

export interface FindingJudgement {
  outcome: FindingOutcomeKind;
  signal: FindingOutcomeSignal;
}

/**
 * §2.2.1's table, top row first:
 * changed and resolved → accepted (fixed); resolved and unchanged → rejected
 * (resolved_unchanged); a disagreeing reply or stance → rejected
 * (replied_disagree); anything else → ignored (open_at_merge).
 *
 * A resolved discussion whose anchor could not be mapped (`anchorChanged`
 * undefined) is neither: without the mapping "resolved" alone proves nothing,
 * so it falls through to the reply check and otherwise reads as ignored.
 */
export function judgeFindingOutcome(input: FindingOutcomeJudgeInput): FindingJudgement {
  if (input.resolved && input.anchorChanged === true) return { outcome: "accepted", signal: "fixed" };
  if (input.resolved && input.anchorChanged === false) return { outcome: "rejected", signal: "resolved_unchanged" };
  if (input.agentStance === "disagree" || (input.replies ?? []).some(replyDisagrees)) {
    return { outcome: "rejected", signal: "replied_disagree" };
  }
  return { outcome: "ignored", signal: "open_at_merge" };
}

// ---------------------------------------------------------------------------
// False-positive rate and calibration (§2.2.1)
// ---------------------------------------------------------------------------

type OutcomeSample = Pick<FindingOutcomeRecord, "outcome" | "decidedAt" | "category" | "severity" | "mergeRequestIid" | "ruleSeqs">;

function inWindow(decidedAt: string, nowIso: string): boolean {
  const now = new Date(nowIso).getTime();
  const at = new Date(decidedAt).getTime();
  return at <= now && at >= now - PROFILE_OUTCOME_WINDOW_DAYS * DAY_MS;
}

/** The group a finding counts in: review-taxonomy's canonical forms, `unknown` when absent. */
export function findingGroupKey(sample: Pick<FindingOutcomeRecord, "category" | "severity">): { category: string; severity: string } {
  const taxonomy = normalizeReviewTaxonomy(sample.category, sample.severity);
  const category = taxonomy.category?.trim().toLowerCase() || "unknown";
  const severity = canonicalSeverity(taxonomy.severity) ?? (taxonomy.severity?.trim().toLowerCase() || "unknown");
  return { category, severity };
}

export interface FalsePositiveGroup {
  category: string;
  severity: string;
  accepted: number;
  rejected: number;
  ignored: number;
  /** rejected / (accepted + rejected); null below `FALSE_POSITIVE_MIN_SAMPLES`. */
  rate: number | null;
  /** Distinct MRs of the accepted and rejected samples: a calibration candidate's independent signals (§2.2.9). */
  mergeRequestIids: number[];
}

/** Outcomes decided in the last 90 days, by category × severity, sorted by category then severity. */
export function falsePositiveStats(outcomes: readonly OutcomeSample[], nowIso: string): FalsePositiveGroup[] {
  const groups = new Map<string, FalsePositiveGroup & { iids: Set<number> }>();
  for (const sample of outcomes) {
    if (!inWindow(sample.decidedAt, nowIso)) continue;
    const { category, severity } = findingGroupKey(sample);
    const key = `${category}\u0000${severity}`;
    let group = groups.get(key);
    if (!group) {
      group = { category, severity, accepted: 0, rejected: 0, ignored: 0, rate: null, mergeRequestIids: [], iids: new Set() };
      groups.set(key, group);
    }
    group[sample.outcome] += 1;
    if (sample.outcome !== "ignored") group.iids.add(sample.mergeRequestIid);
  }
  return Array.from(groups.values())
    .map(({ iids, ...group }) => {
      const decided = group.accepted + group.rejected;
      return {
        ...group,
        rate: decided >= FALSE_POSITIVE_MIN_SAMPLES ? group.rejected / decided : null,
        mergeRequestIids: [...iids].sort((a, b) => a - b),
      };
    })
    .sort((a, b) => a.category.localeCompare(b.category) || a.severity.localeCompare(b.severity));
}

export interface CalibrationCandidate {
  /** Stable across harvests for the same group: `calibration:<category>/<severity>`. */
  dedupeKey: string;
  findingCategory: string;
  severity: string;
  title: string;
  body: string;
  /** The rule's category: the finding category when it is one of the rule categories, else `style`. */
  category: ProfileRuleCategory;
  strength: "avoid";
  origin: "calibration";
  pathGlobs: string[];
  rate: number;
  rejected: number;
  /** accepted + rejected */
  decided: number;
  /** Distinct MRs among the samples. */
  signalCount: number;
}

const percent = (rate: number) => Math.round(rate * 100);

/** One `avoid` candidate per group whose rate is at least 60% (§2.2.1). */
export function calibrationCandidates(stats: readonly FalsePositiveGroup[]): CalibrationCandidate[] {
  const candidates: CalibrationCandidate[] = [];
  for (const group of stats) {
    if (group.rate === null) continue;
    const decided = group.accepted + group.rejected;
    // Integer comparison: rejected / decided >= 0.6 without float rounding.
    if (group.rejected * 5 < decided * 3) continue;
    const label = `${group.category}/${group.severity}`;
    candidates.push({
      dedupeKey: `calibration:${label}`,
      findingCategory: group.category,
      severity: group.severity,
      title: `少提 ${label} 类意见`,
      body: `本项目 ${label} 类意见近 ${PROFILE_OUTCOME_WINDOW_DAYS} 天否决率 ${percent(group.rate)}%（${group.rejected}/${decided}）。除非能说明具体后果，否则不要提。`,
      category: (PROFILE_RULE_CATEGORIES as readonly string[]).includes(group.category) ? group.category as ProfileRuleCategory : "style",
      strength: "avoid",
      origin: "calibration",
      pathGlobs: [],
      rate: group.rate,
      rejected: group.rejected,
      decided,
      signalCount: group.mergeRequestIids.length,
    });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Rule outcomes and negative-signal auto-disable (§2.2.6, §2.2.9)
// ---------------------------------------------------------------------------

export interface RuleOutcomeTally {
  accepted: number;
  rejected: number;
}

/** Per cited rule seq, the accepted and rejected findings of the last 90 days; ignored ones do not count. */
export function ruleOutcomeTally(outcomes: readonly OutcomeSample[], nowIso: string): Map<number, RuleOutcomeTally> {
  const tally = new Map<number, RuleOutcomeTally>();
  for (const sample of outcomes) {
    if (sample.outcome === "ignored" || !sample.ruleSeqs?.length || !inWindow(sample.decidedAt, nowIso)) continue;
    for (const seq of new Set(sample.ruleSeqs)) {
      const entry = tally.get(seq) ?? { accepted: 0, rejected: 0 };
      entry[sample.outcome] += 1;
      tally.set(seq, entry);
    }
  }
  return tally;
}

export interface NegativeDisableDecision {
  seq: number;
  statusNote: string;
}

/**
 * Active rules rejected at least `negativeDisableThreshold` times at a rate of
 * at least `negativeDisableRate` in the window. Nothing when the setting is off.
 */
export function negativeDisableDecisions(
  rules: ReadonlyArray<Pick<ProfileRule, "seq" | "status">>,
  tally: ReadonlyMap<number, RuleOutcomeTally>,
  settings: Pick<ProfileSettings, "negativeAutoDisable" | "negativeDisableThreshold" | "negativeDisableRate">,
): NegativeDisableDecision[] {
  if (!settings.negativeAutoDisable) return [];
  const decisions: NegativeDisableDecision[] = [];
  for (const rule of rules) {
    if (rule.status !== "active") continue;
    const entry = tally.get(rule.seq);
    if (!entry || entry.rejected < settings.negativeDisableThreshold) continue;
    const rate = entry.rejected / (entry.accepted + entry.rejected);
    if (rate + 1e-9 < settings.negativeDisableRate) continue;
    decisions.push({
      seq: rule.seq,
      statusNote: `近 ${PROFILE_OUTCOME_WINDOW_DAYS} 天被否决 ${entry.rejected} 次（否决率 ${percent(rate)}%），${PROFILE_AUTO_DISABLED_SUFFIX}`,
    });
  }
  return decisions;
}

// ---------------------------------------------------------------------------
// Promotion (§2.2.7, §2.2.9)
// ---------------------------------------------------------------------------

/** Distinct `mergeRequestIid`s; evidence without one counts once each (§2.2.9). Shared with the console. */
export const independentSignalCount = profileIndependentSignalCount;

export { PROFILE_REVIVED_NOTE_PATTERN };

/** The `statusNote` a revived candidate carries; the date is in UTC+8, as the console shows it. */
export function profileRevivedNote(rejectedAtIso: string, addedEvidence: number): string {
  const local = new Date(new Date(rejectedAtIso).getTime() + 8 * 60 * 60 * 1000);
  const mm = String(local.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(local.getUTCDate()).padStart(2, "0");
  return `曾于 ${mm}/${dd} 驳回，新增证据 ${addedEvidence} 条`;
}

export { isRevivedProfileRule };

export type PromotionDecision =
  | { action: "none" }
  | { action: "activate" }
  /** `threshold` with a review window: write `promotionDueAt` and wait. */
  | { action: "schedule"; setDueAt: string };

type PromotableRule = Pick<ProfileRule, "origin" | "status" | "strength" | "statusNote" | "promotionDueAt" | "evidence">;

/**
 * Whether a candidate becomes active by itself. Only harvested candidates
 * (`harvest_*`, `calibration`) qualify, never `avoid` ones and never a revived
 * one (§2.2.7, §2.2.9). `manual` policy: none; `auto`: activate; `threshold`:
 * once the independent signals reach `promotionThreshold`, activate at once
 * (delay 0) or after `promotionDelayDays` from the first time it qualified.
 */
export function promotionDecision(
  rule: PromotableRule,
  settings: Pick<ProfileSettings, "promotionPolicy" | "promotionThreshold" | "promotionDelayDays">,
  nowIso: string,
): PromotionDecision {
  if (rule.status !== "candidate" || rule.strength === "avoid" || rule.origin === "manual" || isRevivedProfileRule(rule)) {
    return { action: "none" };
  }
  // §2.2.12 (B1): a candidate whose evidence all came from the history backfill waits for a recent signal.
  if (rule.evidence.length > 0 && independentSignalCount(rule.evidence) === 0) return { action: "none" };
  switch (settings.promotionPolicy) {
    case "auto":
      return { action: "activate" };
    case "threshold": {
      if (independentSignalCount(rule.evidence) < settings.promotionThreshold) return { action: "none" };
      if (settings.promotionDelayDays <= 0) return { action: "activate" };
      if (!rule.promotionDueAt) {
        return { action: "schedule", setDueAt: new Date(new Date(nowIso).getTime() + settings.promotionDelayDays * DAY_MS).toISOString() };
      }
      return new Date(rule.promotionDueAt).getTime() <= new Date(nowIso).getTime() ? { action: "activate" } : { action: "none" };
    }
    default:
      return { action: "none" };
  }
}
