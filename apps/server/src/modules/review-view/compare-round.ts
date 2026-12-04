import { z } from "zod";

import type {
  DiffSnapshot,
  Evidence,
  NormalizedReviewView,
  PreviousItemStatus,
  PreviousItemStatusKind,
  ReviewViewAutoComparisonContent,
  ReviewViewCompareExplanation,
  ReviewViewRangeDiff,
  ReviewViewStructuralDiff,
  ValidationIssue,
  ValidationReport,
  VerifiedEvidence,
} from "@ci-agent/shared";

import type { ReviewComment } from "../../reporter.ts";
import { REVIEW_VIEW_LIMITS, fitChars, verifyEvidenceList, type ReviewViewVerifier } from "./normalize.ts";
import { evidenceSchema } from "./schema.ts";
import type { ReviewViewRecord } from "../../store.ts";

/**
 * The agent halves of the review view comparison
 * (docs/design/review-view-design.md §15.3.2, §15.3.4): what each round is
 * given, and the server-side validation of what it answers.
 *
 *   - the automatic round, run inside the view task right after the view
 *     answer passed: what became of every suggestion item of the baseline
 *     view (V16);
 *   - 「生成说明」, the MR_REVIEW_VIEW_COMPARE task: an explanation of the
 *     structural difference and the range-diff of two versions.
 *
 * As everywhere in the review view, the agent's text is never trusted:
 * evidence is verified (§4.1) on the newer head, ids are checked against what
 * exists, and anything without verified evidence says so.
 */

/** §15.3.2: limits of the automatic round's answer. */
export const PREVIOUS_ITEM_NOTE_LIMIT = 120;
/** §15.3.4: limits of the explanation. */
export const COMPARE_EXPLANATION_LIMITS = { summary: 400, items: 8, itemTitle: 40, itemDetail: 300, evidence: 60 } as const;

/** Evidence ids a comparison round gives are prefixed, so they never collide with the view's own. */
const ROUND_EVIDENCE_PREFIX = "c.";

// ---------------------------------------------------------------------------
// §15.3.2 Automatic comparison round
// ---------------------------------------------------------------------------

/** `previous.json`: the baseline view as the automatic round sees it. */
export interface AutoComparePrevious {
  viewId: string;
  headSha: string;
  /** §18.12.4: `selfAssessment` replaces the tier; absent for server-made units and old views. */
  units: Array<{ unitId: string; title: string; selfAssessment?: string }>;
  items: Array<{
    itemId: string;
    unitId: string;
    text: string;
    /** The baseline review's findings the item answered, when its logs are still there. */
    findings: Array<{ title?: string; path?: string; line?: number }>;
  }>;
}

/**
 * The baseline's suggestion items with their units, or undefined when it has
 * none — the round is then skipped and costs nothing (§15.9-5).
 */
export function autoComparePreviousOf(
  baseline: Pick<ReviewViewRecord, "id" | "headSha" | "view">,
  baselineFindings: readonly ReviewComment[] = [],
): AutoComparePrevious | undefined {
  const units = baseline.view?.units ?? [];
  const items = units.flatMap((unit) => unit.suggestion.items.map((item) => ({
    itemId: item.itemId,
    unitId: unit.unitId,
    text: item.text,
    findings: item.findingIndexes
      .map((index) => baselineFindings[index])
      .filter((finding): finding is ReviewComment => finding !== undefined)
      .map((finding) => ({
        ...(finding.title ? { title: finding.title } : {}),
        ...(finding.location?.path ? { path: finding.location.path } : {}),
        ...(finding.location?.line ? { line: finding.location.line } : {}),
      })),
  })));
  if (items.length === 0) {
    return undefined;
  }
  return {
    viewId: baseline.id,
    headSha: baseline.headSha,
    units: units.map((unit) => ({
      unitId: unit.unitId,
      title: unit.title,
      ...(unit.selfAssessment ? { selfAssessment: unit.selfAssessment.level } : {}),
    })),
    items,
  };
}

const previousItemsAnswerSchema = z.object({
  previousItems: z.array(z.object({
    itemId: z.string(),
    status: z.enum(["addressed", "open", "unknown"]),
    note: z.string().nullish().transform((value) => value ?? ""),
    evidenceIds: z.array(z.string()).nullish().transform((value) => value ?? []),
  })),
  evidence: z.array(evidenceSchema).nullish().transform((value) => value ?? []),
});

export type AutoComparisonResult =
  | { ok: true; content: ReviewViewAutoComparisonContent; validation: ValidationReport }
  | { ok: false; reason: string };

/**
 * V16: the round's answer checked against the baseline and this view.
 *
 *   - an `itemId` the baseline does not have is removed (repair), a repeated
 *     one keeps its first answer;
 *   - evidence ids that name nothing are dropped; the round's own evidence is
 *     verified on this view's head;
 *   - `addressed` / `open` without one verified, non-gap piece of evidence
 *     becomes `unknown`, its note prefixed「（证据未核实）」(repair);
 *   - items the round did not answer are `unknown`, without a record.
 */
export async function normalizeAutoComparison(input: {
  finalMessage: string;
  previous: AutoComparePrevious;
  view: Pick<NormalizedReviewView, "evidence">;
  diff: DiffSnapshot;
  verifier: ReviewViewVerifier;
  verificationBudgetMs?: number;
}): Promise<AutoComparisonResult> {
  const raw = jsonObjectWithKey(input.finalMessage, "previousItems");
  if (raw === undefined) {
    return { ok: false, reason: "对比轮没有给出 previousItems JSON" };
  }
  const parsed = previousItemsAnswerSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: `对比轮的答案不符合格式：${parsed.error.issues[0]?.message ?? "未知错误"}` };
  }
  const repairs: ValidationIssue[] = [];
  const answer = parsed.data;

  const { evidence: roundEvidence, warnings } = await verifyRoundEvidence(answer.evidence, input.diff, input.verifier, input.verificationBudgetMs);
  const pool = new Map<string, VerifiedEvidence>([
    ...input.view.evidence.map((item): [string, VerifiedEvidence] => [item.id, item]),
    ...roundEvidence.byId,
  ]);

  const baselineItems = new Map(input.previous.items.map((item) => [item.itemId, item]));
  const answered = new Map<string, PreviousItemStatus>();
  answer.previousItems.forEach((item, index) => {
    const path = `previousItems[${index}]`;
    if (!baselineItems.has(item.itemId)) {
      repairs.push({ rule: "V16.item", path, message: `上一版没有建议条目 ${item.itemId}，已移除。` });
      return;
    }
    if (answered.has(item.itemId)) {
      repairs.push({ rule: "V16.item", path, message: `建议条目 ${item.itemId} 回答了多次，只保留第一次。` });
      return;
    }
    const evidenceIds = [...new Set(item.evidenceIds.map((id) => roundEvidence.renamed.get(id) ?? id))];
    const known = evidenceIds.filter((id) => pool.has(id));
    if (known.length < evidenceIds.length) {
      repairs.push({
        rule: "V16.evidence",
        path: `${path}.evidenceIds`,
        message: `${item.itemId} 引用了不存在的证据 ${evidenceIds.filter((id) => !pool.has(id)).join("、")}，已移除。`,
      });
    }
    let status: PreviousItemStatusKind = item.status;
    let note = item.note.trim();
    const backed = known.some((id) => {
      const evidence = pool.get(id)!;
      return evidence.kind !== "gap" && evidence.verification === "verified";
    });
    if (status !== "unknown" && !backed) {
      repairs.push({
        rule: "V16.unverified",
        path: `${path}.status`,
        message: `${item.itemId} 判为 ${status}，但没有核实通过的非 gap 证据，已降为 unknown。`,
      });
      status = "unknown";
      note = `（证据未核实）${note}`;
    }
    answered.set(item.itemId, {
      itemId: item.itemId,
      status,
      note: fitChars(note, PREVIOUS_ITEM_NOTE_LIMIT),
      evidenceIds: known,
    });
  });

  const items = input.previous.items.map((item) => ({
    ...(answered.get(item.itemId) ?? { itemId: item.itemId, status: "unknown" as const, note: "", evidenceIds: [] }),
    unitId: item.unitId,
    text: item.text,
  }));
  // Only the round's own evidence that some item still cites is kept.
  const cited = new Set(items.flatMap((item) => item.evidenceIds));
  return {
    ok: true,
    content: { items, evidence: roundEvidence.list.filter((evidence) => cited.has(evidence.id)) },
    validation: { fatal: [], repairs, warnings },
  };
}

/** Counts per status, for `ReviewViewPreviousComparison.counts`. */
export function previousItemCounts(items: readonly Pick<PreviousItemStatus, "status">[]): Record<PreviousItemStatusKind, number> {
  const counts: Record<PreviousItemStatusKind, number> = { addressed: 0, open: 0, unknown: 0 };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

// ---------------------------------------------------------------------------
// §15.3.4 「生成说明」
// ---------------------------------------------------------------------------

/**
 * `compare.json`: what the MR_REVIEW_VIEW_COMPARE agent is given. `version` counts
 * within `generation`; the two sides may be of different generations (§18.3.2).
 */
export interface CompareExplanationInput {
  from: { viewId: string; generation: number; version: number; headSha: string; batch: { title: string; summary: string }; units: CompareUnitBrief[] };
  to: { viewId: string; generation: number; version: number; headSha: string; batch: { title: string; summary: string }; units: CompareUnitBrief[] };
  structural: ReviewViewStructuralDiff;
  rangeDiff: ReviewViewRangeDiff;
}

export interface CompareUnitBrief {
  unitId: string;
  title: string;
  /** §18.12.4; absent for server-made units and old views. */
  selfAssessment?: string;
  verdict: string;
  /** The `briefed` narrative, joined. */
  summary: string;
}

export function compareUnitBriefs(view: NormalizedReviewView): CompareUnitBrief[] {
  return view.units
    .filter((unit) => !unit.placeholder)
    .map((unit) => ({
      unitId: unit.unitId,
      title: unit.title,
      ...(unit.selfAssessment ? { selfAssessment: unit.selfAssessment.level } : {}),
      verdict: unit.suggestion.verdict,
      summary: fitChars(unit.narrative.briefed.map((segment) => segment.text).join(""), REVIEW_VIEW_LIMITS.briefed),
    }));
}

const explanationAnswerSchema = z.object({
  explanation: z.object({
    summary: z.string(),
    items: z.array(z.object({
      title: z.string(),
      detail: z.string(),
      unitIds: z.array(z.string()).nullish().transform((value) => value ?? []),
      evidenceIds: z.array(z.string()).nullish().transform((value) => value ?? []),
    })).nullish().transform((value) => value ?? []),
  }),
  evidence: z.array(evidenceSchema).nullish().transform((value) => value ?? []),
});

export type CompareExplanationResult =
  | { ok: true; explanation: ReviewViewCompareExplanation; validation: ValidationReport }
  | { ok: false; reason: string };

/**
 * The explanation, checked: lengths and counts cut, unit ids kept only when
 * either version has the unit, evidence ids kept only when the answer gives
 * that evidence, and every piece of evidence verified on the newer head.
 * Unverified evidence stays, marked as such, like in the view itself.
 */
export async function normalizeCompareExplanation(input: {
  finalMessage: string;
  unitIds: ReadonlySet<string>;
  diff: DiffSnapshot;
  verifier: ReviewViewVerifier;
  verificationBudgetMs?: number;
}): Promise<CompareExplanationResult> {
  const raw = jsonObjectWithKey(input.finalMessage, "explanation");
  if (raw === undefined) {
    return { ok: false, reason: "agent 没有给出 explanation JSON" };
  }
  const parsed = explanationAnswerSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: `说明不符合格式：${parsed.error.issues[0]?.message ?? "未知错误"}` };
  }
  const { explanation } = parsed.data;
  const summary = explanation.summary.trim();
  if (!summary) {
    return { ok: false, reason: "说明的 summary 为空" };
  }
  const repairs: ValidationIssue[] = [];
  const { evidence: roundEvidence, warnings } = await verifyRoundEvidence(
    parsed.data.evidence.slice(0, COMPARE_EXPLANATION_LIMITS.evidence),
    input.diff,
    input.verifier,
    input.verificationBudgetMs,
  );
  if (explanation.items.length > COMPARE_EXPLANATION_LIMITS.items) {
    repairs.push({ rule: "C1.items", path: "explanation.items", message: `说明有 ${explanation.items.length} 条，只保留前 ${COMPARE_EXPLANATION_LIMITS.items} 条。` });
  }
  const items = explanation.items.slice(0, COMPARE_EXPLANATION_LIMITS.items).map((item, index) => {
    const unitIds = [...new Set(item.unitIds)].filter((id) => input.unitIds.has(id));
    const evidenceIds = [...new Set(item.evidenceIds.map((id) => roundEvidence.renamed.get(id) ?? id))]
      .filter((id) => roundEvidence.byId.has(id));
    if (unitIds.length < new Set(item.unitIds).size || evidenceIds.length < new Set(item.evidenceIds).size) {
      repairs.push({ rule: "C1.refs", path: `explanation.items[${index}]`, message: "引用了不存在的单元或证据，已移除。" });
    }
    return {
      title: fitChars(item.title.trim(), COMPARE_EXPLANATION_LIMITS.itemTitle),
      detail: fitChars(item.detail.trim(), COMPARE_EXPLANATION_LIMITS.itemDetail),
      unitIds,
      evidenceIds,
    };
  }).filter((item) => item.title || item.detail);
  const cited = new Set(items.flatMap((item) => item.evidenceIds));
  return {
    ok: true,
    explanation: {
      summary: fitChars(summary, COMPARE_EXPLANATION_LIMITS.summary),
      items,
      evidence: roundEvidence.list.filter((evidence) => cited.has(evidence.id)),
    },
    validation: { fatal: [], repairs, warnings },
  };
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

/** Prefixes, dedupes, labels and verifies the evidence a round gave. */
async function verifyRoundEvidence(
  raw: Array<z.output<typeof evidenceSchema>>,
  diff: DiffSnapshot,
  verifier: ReviewViewVerifier,
  verificationBudgetMs: number | undefined,
): Promise<{
  evidence: { list: VerifiedEvidence[]; byId: Map<string, VerifiedEvidence>; renamed: Map<string, string> };
  warnings: ValidationIssue[];
}> {
  const renamed = new Map<string, string>();
  const unique: Evidence[] = [];
  for (const item of raw) {
    if (renamed.has(item.id)) continue;
    const id = `${ROUND_EVIDENCE_PREFIX}${item.id}`;
    renamed.set(item.id, id);
    unique.push({ ...item, id, label: fitChars(item.label, REVIEW_VIEW_LIMITS.evidenceLabel) } as Evidence);
  }
  const { evidence, warnings } = unique.length > 0
    ? await verifyEvidenceList(unique, diff, verifier, verificationBudgetMs !== undefined ? { verificationBudgetMs } : {})
    : { evidence: [] as VerifiedEvidence[], warnings: [] as ValidationIssue[] };
  return {
    evidence: { list: evidence, byId: new Map(evidence.map((item) => [item.id, item])), renamed },
    warnings,
  };
}

/**
 * The JSON object carrying `key` in an agent's final message: the whole
 * message, or the last object in it after a prose preface (the same
 * tolerance as the view answer, `reviewViewTextMatchOf`).
 */
export function jsonObjectWithKey(text: string, key: string): unknown {
  const trimmed = text.trim();
  const candidates = [trimmed];
  let start = trimmed.lastIndexOf("{");
  while (start >= 0) {
    candidates.push(trimmed.slice(start));
    start = start > 0 ? trimmed.lastIndexOf("{", start - 1) : -1;
  }
  const fence = /```(?:json)?\s*([\s\S]*?)```/g;
  for (const match of trimmed.matchAll(fence)) {
    candidates.unshift(match[1]!.trim());
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith("{") || !candidate.endsWith("}") || !candidate.includes(key)) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && key in parsed) {
        return parsed;
      }
    } catch {
      // Not this slice.
    }
  }
  return undefined;
}
