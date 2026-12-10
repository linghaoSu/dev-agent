import type { SystemLocale } from "@ci-agent/shared";
import type {
  AdoptedItem,
  DiffFile,
  DiffHunk,
  DiffSnapshot,
  DocEvidence,
  Evidence,
  EvidenceVerification,
  FindingEvidence,
  GraphEvidence,
  HistoryEvidence,
  NormalizedReviewView,
  NormalizedUnit,
  ReviewGroup,
  ReviewViewStats,
  RichText,
  RunEvidence,
  RunEvidenceDetail,
  RunTestStatus,
  SelfAssessmentLevel,
  UnitSelfAssessment,
  SourceEvidence,
  TicketEvidence,
  ValidationIssue,
  ValidationReport,
  VerifiedEvidence,
} from "@ci-agent/shared";
import { hunkLines, SELF_ASSESSMENT_LABELS } from "@ci-agent/shared";

import { canonicalCategory, canonicalSeverity } from "../../review-taxonomy.ts";
import { coarsenUnits, REVIEW_VIEW_COARSEN_MIN_ROUND_UNITS, REVIEW_VIEW_COARSEN_MIN_UNITS } from "./coarsen.ts";
import {
  convertInlineEvidenceRefs,
  enforceReadingOrder,
  enforceUnitExtras,
  hunkTriviaOf,
} from "./readability.ts";
import { leavesJsonObjectOpen, repairUnclosedBatch, REVIEW_VIEW_MAX_JSON_BYTES, reviewViewSchema, reviewViewTextMatchOf, type RawReviewView } from "./schema.ts";

/**
 * Server-side validation of the review view an agent produced
 * (docs/design/review-view-design.md §4).
 *
 * The rule of the whole module is "能修就修，修不了的才失败": every rule that
 * can be repaired is repaired and recorded in `ValidationReport.repairs`;
 * only an unparseable payload (V1), an agent that obviously did not group the
 * diff (V2.fatal) and a stale lifecycle (V9) stop the view.
 *
 * Rules run in dependency order, not table order: dangling references are
 * dropped (V6) before evidence is verified (V4), verification feeds the
 * consistency checks (V5), anchors (V7) remove conflicts before the verdict
 * checks (V8) look at them, and orphaned gaps (V6.orphan) are swept last,
 * after everything that could drop a reference has run.
 *
 * Issue paths use the array positions at the moment a rule fires, so a path
 * recorded after an earlier removal points into the already-repaired array.
 */

/** §4.1: total verification budget for one view. */
export const REVIEW_VIEW_VERIFY_BUDGET_MS = 20_000;

/** §3.2 limits, in characters (code points) or entries. */
export const REVIEW_VIEW_LIMITS = {
  batchTitle: 60,
  batchSummary: 400,
  groupTitle: 40,
  groupSummary: 200,
  units: 30,
  evidence: 300,
  unitTitle: 40,
  tierReason: 120,
  selfAssessmentReason: 120,
  facts: 150,
  briefed: 250,
  explained: 500,
  guided: 500,
  flowSteps: 6,
  flowStepLabel: 24,
  keyLines: 8,
  keyLineNote: 120,
  criteriaItems: 10,
  criterionText: 80,
  criterionDetail: 300,
  blastRadius: 6,
  blastTitle: 40,
  blastDetail: 300,
  conflicts: 3,
  conflictNote: 200,
  conflictStatement: 120,
  suggestionItems: 5,
  suggestionText: 200,
  evidenceLabel: 40,
  graphCallers: 20,
  adoptedText: 500,
  intent: 120,
  splitRationale: 300,
  pseudocode: 600,
  pseudocodeLines: 15,
  traceInput: 80,
  traceSteps: 8,
  traceStep: 60,
  riskNote: 80,
} as const;

/** One review comment as the review task parsed it; only the taxonomy matters here. */
export interface ReviewViewFinding {
  category?: string;
  severity?: string;
}

export interface ReviewViewContext {
  /** The lifecycle generation the view was generated for. */
  generation: number;
  /** The lifecycle as it stands now, re-read when generation finished (V9). */
  lifecycle: { status: string; generation: number; headSha: string | null };
  /** The review task's parsed `comments[]`, in order; `findingIndexes` point into it. */
  findings: ReviewViewFinding[];
}

export interface EvidenceCheck {
  verified: boolean;
  /** Required in spirit when `verified` is false: why it failed, in Chinese. */
  note?: string;
}

/**
 * §4.1 per-kind verification. Injected so the normalizer stays pure; the git
 * implementation lives in `modules/review-view/verifier.ts`. Implementations should
 * stop work when `signal` aborts — the normalizer records anything still
 * pending at that point as "核实超时".
 */
export interface ReviewViewVerifier {
  source(evidence: SourceEvidence, signal: AbortSignal): Promise<EvidenceCheck>;
  doc(evidence: DocEvidence, signal: AbortSignal): Promise<EvidenceCheck>;
  history(evidence: HistoryEvidence, signal: AbortSignal): Promise<EvidenceCheck>;
  ticket(evidence: TicketEvidence, signal: AbortSignal): Promise<EvidenceCheck>;
  graph(evidence: GraphEvidence, signal: AbortSignal): Promise<EvidenceCheck>;
  finding(evidence: FindingEvidence, signal: AbortSignal): Promise<EvidenceCheck>;
  /**
   * §18.4.6: `run` evidence, part by part. Optional: a verifier without it
   * (comparison rounds, tests of other kinds) leaves `run` unverified.
   */
  run?(evidence: RunEvidence, signal: AbortSignal): Promise<RunEvidenceCheck>;
}

/**
 * §18.4.6: one part of a `run` evidence. `missing` proves the reference
 * false (V20.missing), `status` finds the test but not in the state the
 * agent claimed (V20.status), `unreachable` could not tell (V4.unverified).
 */
export type RunPartCheck<D> =
  | { outcome: "ok"; detail: D }
  | { outcome: "missing"; note: string }
  | { outcome: "status"; actual: RunTestStatus; note: string }
  | { outcome: "unreachable"; note: string };

export interface RunEvidenceCheck {
  test?: RunPartCheck<NonNullable<RunEvidenceDetail["test"]>>;
  browser?: RunPartCheck<NonNullable<RunEvidenceDetail["browser"]>>;
}

/** V20.status: the gap description that replaces a run whose test is in another state. */
const RUN_GAP_DESCRIPTION_MAX = 300;

export interface NormalizeReviewViewOptions {
  outputLocale?: SystemLocale | undefined;
  /** Defaults to `REVIEW_VIEW_VERIFY_BUDGET_MS`. */
  verificationBudgetMs?: number;
  /** Evidence verified at once; defaults to 4. */
  verificationConcurrency?: number;
  /**
   * §13.2 group round: the hunks this answer must cover. Coverage (V2) and
   * the units' own lines (V7) only see these; evidence anchors still land
   * anywhere in the snapshot. Generated hunks are never in a group's scope,
   * so a scoped view has no 「生成文件」 unit.
   */
  hunkScope?: ReadonlySet<string>;
  /**
   * §16.3: the answer is units carried from the baseline view, not an agent's
   * answer of this round. V19 then keeps a carried unit's self-assessment as
   * it was — including the server's earlier `adjusted`, and including its
   * absence on units of views made before §18.12 (they stay「未自评」; no
   * agent looked at them again, so none of it may read as a new concern).
   */
  carried?: boolean;
}

export interface ReviewViewNormalizeResult {
  status: "READY" | "FAILED" | "SUPERSEDED";
  content?: NormalizedReviewView;
  validation: ValidationReport;
}

type Unit = RawReviewView["units"][number];
type RawEvidence = RawReviewView["evidence"][number];
type WorkingEvidence = RawEvidence & EvidenceVerification;
type WorkingUnit = Omit<Unit, "selfAssessment"> & { synthetic?: true; selfAssessment?: UnitSelfAssessment | undefined };

class Report implements ValidationReport {
  fatal: ValidationIssue[] = [];
  repairs: ValidationIssue[] = [];
  warnings: ValidationIssue[] = [];

  fail(rule: string, path: string, message: string): void {
    this.fatal.push({ rule, path, message });
  }
  repair(rule: string, path: string, message: string): void {
    this.repairs.push({ rule, path, message });
  }
  warn(rule: string, path: string, message: string): void {
    this.warnings.push({ rule, path, message });
  }
  toJSON(): ValidationReport {
    return { fatal: this.fatal, repairs: this.repairs, warnings: this.warnings };
  }
}

/**
 * Applies every §4 rule to an agent's review view.
 *
 * `raw` is the agent's final message (prose preface allowed, as with
 * `reviewPayloadTextOf`) or an already-parsed value.
 */
export async function normalizeReviewView(
  raw: unknown,
  diff: DiffSnapshot,
  context: ReviewViewContext,
  verifier: ReviewViewVerifier,
  options: NormalizeReviewViewOptions = {},
): Promise<ReviewViewNormalizeResult> {
  const report = new Report();
  const done = (status: ReviewViewNormalizeResult["status"], content?: NormalizedReviewView): ReviewViewNormalizeResult => ({
    status,
    ...(content ? { content } : {}),
    validation: report.toJSON(),
  });

  // V9 first: a stale view is never shown, so there is no point verifying it.
  const stale = staleReason(diff, context);
  if (stale) {
    report.fail("V9.stale", "", stale);
    return done("SUPERSEDED");
  }

  const view = parseRawView(raw, report);
  if (!view) {
    return done("FAILED");
  }

  // §18.13.9: `absorbed` is the server's record of V21; an agent's own is dropped without a repair.
  if (options.carried !== true) for (const unit of view.units) delete unit.absorbed;
  dedupeIds(view, report);
  // V13 before anything counts citations: an id written into the text is a citation too.
  convertInlineEvidenceRefs(view, report);
  clampLengths(view, report);
  const answeredUnitIds = new Set(view.units.map((unit) => unit.unitId));

  const hunks = indexHunks(diff, options.hunkScope);
  const units = assignHunks(view.units, hunks, report);
  if (report.fatal.length > 0) {
    return done("FAILED");
  }
  view.units = units;
  assignFiles(units, diff, report);

  dropDanglingReferences(view, context, report);

  const evidence = await verifyEvidence(view.evidence, diff, verifier, options, report);
  const dropped = view.evidence.length !== evidence.length;
  view.evidence = evidence;
  if (dropped) {
    // V20 removed forged run evidence: its citations dangle now (V6 again).
    dropDanglingReferences(view, context, report);
  }
  const evidenceById = new Map(evidence.map((item) => [item.id, item]));

  enforceEvidenceConsistency(units, evidenceById, report);
  enforceAnchors(units, hunks, report);
  enforceSuggestions(units, report);
  enforceUnitExtras(units, evidenceById, report);
  // After V8 (verdict) and V15 (risk tags), whose results it reads; before V17, which reads it.
  enforceSelfAssessment(units, evidenceById, context, report, options.carried === true);
  // V21 after V19, whose self-assessments decide what may merge; before the orphan sweep,
  // so a gap only the merged unit cited goes with it. Carried units stay as they were (§16).
  const coarsenFrom = options.hunkScope !== undefined ? REVIEW_VIEW_COARSEN_MIN_ROUND_UNITS : REVIEW_VIEW_COARSEN_MIN_UNITS;
  if (options.carried !== true && units.filter((unit) => !unit.synthetic).length >= coarsenFrom) {
    view.readingOrder = coarsenUnits(units, view.readingOrder, (hunkId) => {
      const ref = hunks.get(hunkId);
      return ref ? (ref.file.newPath ?? ref.file.oldPath ?? undefined) : undefined;
    }, report);
  }
  dropOrphanGaps(view, report);
  // After the orphan sweep, so an uncited gap is removed rather than also
  // reported for an `at` nobody could see.
  enforceEvidenceAt(view, units, hunks, report);
  const readingOrder = enforceReadingOrder({
    units,
    readingOrder: view.readingOrder,
    answeredUnitIds,
    hunkTrivia: hunkTriviaOf(diff),
    isSeriousFinding: (index) => isSeriousIssue(context.findings[index]),
  }, report);
  checkLanguage(view, report, options.outputLocale);

  // V8 has rewritten every itemId, which the raw schema leaves optional.
  const content = singleGroupView(
    view.batch,
    units as unknown as Array<Omit<NormalizedUnit, "hunkCount" | "groupId">>,
    view.evidence as VerifiedEvidence[],
    {
      readingOrder,
      ...(view.intent?.trim() ? { intent: view.intent.trim() } : {}),
      ...(view.splitRationale?.trim() ? { splitRationale: view.splitRationale.trim() } : {}),
    },
  );
  // Round-trip drops the `undefined` keys optional fields leave behind, so
  // what is stored and what the tests compare is plain JSON.
  return done("READY", JSON.parse(JSON.stringify(content)) as NormalizedReviewView);
}

/**
 * §13.1: an MR that only touches generated files gets a view without an
 * agent run — one static 「生成文件」 unit. V9 still applies; an MR whose
 * diff has no hunk at all (only binary or mode changes) cannot be shown and
 * fails the way V2.fatal would after an agent run.
 */
export function generatedOnlyReviewView(diff: DiffSnapshot, context: Pick<ReviewViewContext, "generation" | "lifecycle">): ReviewViewNormalizeResult {
  const report = new Report();
  const stale = staleReason(diff, context);
  if (stale) {
    report.fail("V9.stale", "", stale);
    return { status: "SUPERSEDED", validation: report.toJSON() };
  }
  const generated = [...indexHunks(diff).entries()].filter(([, ref]) => ref.file.generated);
  if (generated.length === 0) {
    report.fail("V2.fatal", "units", "diff 中没有任何可归类的 hunk，视图没有内容。");
    return { status: "FAILED", validation: report.toJSON() };
  }
  const files = new Set(generated.map(([, ref]) => ref.file.fileId)).size;
  const content = singleGroupView(
    {
      title: "只改动了生成文件",
      summary: `本次改动只涉及 ${files} 个服务端判定为生成文件的文件（锁文件、生成代码等），没有交给 agent 整理。`,
    },
    [{ ...syntheticUnit("u1", generated, "static"), role: "mechanical" } as unknown as Omit<NormalizedUnit, "hunkCount" | "groupId">],
    [],
    { readingOrder: ["u1"] },
  );
  return { status: "READY", content: JSON.parse(JSON.stringify(content)) as NormalizedReviewView, validation: report.toJSON() };
}

/** Whether a snapshot has nothing for the agent: every hunk sits in a generated file (§13.1). */
export function hasOnlyGeneratedHunks(diff: DiffSnapshot): boolean {
  return diff.files.every((file) => file.generated || file.hunks.length === 0);
}

/**
 * §13.2 for a view organized in one round: a single group "g1" named after
 * the batch, holding every unit. The group title and summary are capped at
 * their own (shorter) limits.
 */
function singleGroupView(
  batch: NormalizedReviewView["batch"],
  units: Array<Omit<NormalizedUnit, "hunkCount" | "groupId">>,
  evidence: VerifiedEvidence[],
  extras: Pick<NormalizedReviewView, "readingOrder" | "intent" | "splitRationale"> = {},
): NormalizedReviewView {
  const groupId = "g1";
  const normalizedUnits = units.map((unit) => ({ ...unit, hunkCount: unit.hunkIds.length, groupId }) as NormalizedUnit);
  return {
    schemaVersion: 1,
    batch,
    ...extras,
    groups: [singleGroup(batch, normalizedUnits)],
    units: normalizedUnits,
    evidence,
  };
}

function singleGroup(batch: NormalizedReviewView["batch"], units: NormalizedUnit[]): ReviewGroup {
  return {
    groupId: "g1",
    title: fitChars(batch.title, REVIEW_VIEW_LIMITS.groupTitle),
    summary: fitChars(batch.summary, REVIEW_VIEW_LIMITS.groupSummary),
    unitIds: units.map((unit) => unit.unitId),
    hunkCount: units.reduce((sum, unit) => sum + unit.hunkIds.length, 0),
    status: "ok",
  };
}

/**
 * Views stored before §13.2 have no `groups` and no `groupId`; readers get
 * the single "g1" group a one-round view would have had. Views that already
 * carry groups are returned as they are.
 */
export function withReviewGroups(content: NormalizedReviewView): NormalizedReviewView {
  if (Array.isArray(content.groups) && content.groups.length > 0) {
    return content;
  }
  const units = content.units.map((unit) => ({ ...unit, groupId: unit.groupId ?? "g1" }));
  return { ...content, groups: [singleGroup(content.batch, units)], units };
}

// ---------------------------------------------------------------------------
// V9 时效
// ---------------------------------------------------------------------------

/** V9 on its own, for checks between rounds (§13.2): SUPERSEDED with `V9.stale` and no content, or undefined when current. */
export function staleReviewViewResult(
  diff: Pick<DiffSnapshot, "headSha">,
  context: Pick<ReviewViewContext, "generation" | "lifecycle">,
): ReviewViewNormalizeResult | undefined {
  const stale = staleReason(diff, context);
  return stale ? { status: "SUPERSEDED", validation: { fatal: [{ rule: "V9.stale", path: "", message: stale }], repairs: [], warnings: [] } } : undefined;
}

function staleReason(diff: Pick<DiffSnapshot, "headSha">, context: Pick<ReviewViewContext, "generation" | "lifecycle">): string | undefined {
  const { lifecycle } = context;
  if (lifecycle.status !== "OPEN") {
    return `MR lifecycle 已不是 OPEN（当前 ${lifecycle.status}），视图作废。`;
  }
  if (lifecycle.generation !== context.generation) {
    return `MR lifecycle 已进入第 ${lifecycle.generation} 代（视图属于第 ${context.generation} 代），视图作废。`;
  }
  if (lifecycle.headSha !== diff.headSha) {
    return `MR 已有新提交（当前 head ${lifecycle.headSha ?? "未知"}，视图基于 ${diff.headSha}），视图作废。`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// V1 结构
// ---------------------------------------------------------------------------

function parseRawView(raw: unknown, report: Report): RawReviewView | undefined {
  let value: unknown = raw;
  let jsonText: string;
  if (typeof raw === "string") {
    const match = reviewViewTextMatchOf(raw);
    if (match === undefined) {
      // A message that opens a JSON object and never closes it (most often a truncated answer) is incomplete, not missing.
      report.fail("V1.parse", "", leavesJsonObjectOpen(raw.trim())
        ? "最终消息的 JSON 没有闭合，结构不完整：找不到一个完整的审查视图 JSON 对象。"
        : "最终消息里找不到审查视图 JSON 对象。");
      return undefined;
    }
    jsonText = match.text;
    value = JSON.parse(match.text);
    // The object found sits inside an outer object that never closed: it is not the whole view. Repair the one known
    // shape (an unclosed `batch`), otherwise report the message as incomplete rather than checking the inner object.
    // An object carrying its own top-level `schemaVersion` is a whole view whatever precedes it (say, an unclosed
    // fragment quoted in a prose preface), so only one without it is checked.
    const standalone = typeof value === "object" && value !== null && "schemaVersion" in value;
    if (!standalone && leavesJsonObjectOpen(match.prefix)) {
      const repaired = repairUnclosedBatch(match.prefix, value);
      if (!repaired) {
        report.fail("V1.parse", "", "最终消息的 JSON 没有闭合，结构不完整：找到的对象嵌在一个没有闭合的外层对象里，不能当作整个审查视图。");
        return undefined;
      }
      report.repair("V1.parse", "batch",
        "最终消息的 JSON 在 batch 的 summary 之后没有闭合 batch，后面的字段都被套进了 batch，整体少一个 }；已还原为 batch 只含 title、summary。");
      value = repaired;
      jsonText = JSON.stringify(repaired);
    }
  } else {
    jsonText = JSON.stringify(raw) ?? "";
  }

  const bytes = Buffer.byteLength(jsonText, "utf8");
  if (bytes > REVIEW_VIEW_MAX_JSON_BYTES) {
    report.fail("V1.size", "", `审查视图 JSON 有 ${bytes} 字节，超过 ${REVIEW_VIEW_MAX_JSON_BYTES} 字节上限。`);
    return undefined;
  }
  if (typeof value === "object" && value !== null && "schemaVersion" in value && value.schemaVersion !== 1) {
    report.fail("V1.version", "schemaVersion", `不支持的 schemaVersion：${JSON.stringify(value.schemaVersion)}，只接受 1。`);
    return undefined;
  }
  const parsed = reviewViewSchema.safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 20)) {
      report.fail("V1.schema", jsonPath(issue.path), `字段类型不符合 §3.2：${issue.message}`);
    }
    return undefined;
  }
  return parsed.data;
}

function jsonPath(segments: Array<string | number>): string {
  return segments.reduce<string>(
    (path, segment) => typeof segment === "number" ? `${path}[${segment}]` : path === "" ? segment : `${path}.${segment}`,
    "",
  );
}

/** V1.id: unitId / evidence.id / conflictId unique in their collections; the first one wins. */
function dedupeIds(view: RawReviewView, report: Report): void {
  view.units = keepFirst(view.units, (unit) => unit.unitId, (unit, index) =>
    report.repair("V1.id", `units[${index}]`, `单元 id ${unit.unitId} 重复，已丢弃后出现的单元。`));
  view.evidence = keepFirst(view.evidence, (item) => item.id, (item, index) =>
    report.repair("V1.id", `evidence[${index}]`, `证据 id ${item.id} 重复，已丢弃后出现的证据。`));
  const conflictIds = new Set<string>();
  view.units.forEach((unit, unitIndex) => {
    unit.conflicts = unit.conflicts.filter((conflict, index) => {
      if (conflictIds.has(conflict.conflictId)) {
        report.repair("V1.id", `units[${unitIndex}].conflicts[${index}]`, `冲突 id ${conflict.conflictId} 重复，已丢弃。`);
        return false;
      }
      conflictIds.add(conflict.conflictId);
      return true;
    });
  });
}

function keepFirst<T>(items: T[], key: (item: T) => string, onDuplicate: (item: T, index: number) => void): T[] {
  const seen = new Set<string>();
  return items.filter((item, index) => {
    const id = key(item);
    if (seen.has(id)) {
      onDuplicate(item, index);
      return false;
    }
    seen.add(id);
    return true;
  });
}

/** V1.len: over-long text is cut and ends in "…"; over-long arrays lose their tail. */
function clampLengths(view: RawReviewView, report: Report): void {
  const L = REVIEW_VIEW_LIMITS;
  const text = (value: string, max: number, path: string): string => clampText(value, max, path, report);
  const list = <T>(items: T[], max: number, path: string): T[] => clampList(items, max, path, report);

  view.batch.title = text(view.batch.title, L.batchTitle, "batch.title");
  view.batch.summary = text(view.batch.summary, L.batchSummary, "batch.summary");
  if (view.intent !== undefined) view.intent = text(view.intent, L.intent, "intent");
  if (view.splitRationale !== undefined) view.splitRationale = text(view.splitRationale, L.splitRationale, "splitRationale");
  view.units = list(view.units, L.units, "units");
  view.evidence = list(view.evidence, L.evidence, "evidence");
  view.evidence.forEach((item, index) => {
    item.label = text(item.label, L.evidenceLabel, `evidence[${index}].label`);
  });

  view.units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}]`;
    unit.title = text(unit.title, L.unitTitle, `${at}.title`);
    unit.tierReason = text(unit.tierReason, L.tierReason, `${at}.tierReason`);
    if (unit.selfAssessment) {
      unit.selfAssessment.reason = text(unit.selfAssessment.reason, L.selfAssessmentReason, `${at}.selfAssessment.reason`);
    }
    unit.narrative.facts = clampRichText(unit.narrative.facts, L.facts, `${at}.narrative.facts`, report);
    unit.narrative.briefed = clampRichText(unit.narrative.briefed, L.briefed, `${at}.narrative.briefed`, report);
    unit.narrative.explained = clampRichText(unit.narrative.explained, L.explained, `${at}.narrative.explained`, report);
    unit.narrative.guided = clampRichText(unit.narrative.guided, L.guided, `${at}.narrative.guided`, report);
    if (unit.flow) {
      const flow = unit.flow;
      for (const side of ["before", "after"] as const) {
        flow[side] = list(flow[side], L.flowSteps, `${at}.flow.${side}`);
        flow[side].forEach((step, index) => {
          step.label = text(step.label, L.flowStepLabel, `${at}.flow.${side}[${index}].label`);
        });
      }
    }
    unit.keyLines = list(unit.keyLines, L.keyLines, `${at}.keyLines`);
    unit.keyLines.forEach((keyLine, index) => {
      keyLine.note = text(keyLine.note, L.keyLineNote, `${at}.keyLines[${index}].note`);
    });
    if (unit.criteria) {
      unit.criteria.items = list(unit.criteria.items, L.criteriaItems, `${at}.criteria.items`);
      unit.criteria.items.forEach((item, index) => {
        item.text = text(item.text, L.criterionText, `${at}.criteria.items[${index}].text`);
        item.detail = text(item.detail, L.criterionDetail, `${at}.criteria.items[${index}].detail`);
      });
    }
    unit.blastRadius = list(unit.blastRadius, L.blastRadius, `${at}.blastRadius`);
    unit.blastRadius.forEach((item, index) => {
      item.title = text(item.title, L.blastTitle, `${at}.blastRadius[${index}].title`);
      item.detail = text(item.detail, L.blastDetail, `${at}.blastRadius[${index}].detail`);
    });
    unit.conflicts = list(unit.conflicts, L.conflicts, `${at}.conflicts`);
    unit.conflicts.forEach((conflict, index) => {
      conflict.note = text(conflict.note, L.conflictNote, `${at}.conflicts[${index}].note`);
      conflict.sides.forEach((side, sideIndex) => {
        side.statement = text(side.statement, L.conflictStatement, `${at}.conflicts[${index}].sides[${sideIndex}].statement`);
      });
    });
    unit.suggestion.items = list(unit.suggestion.items, L.suggestionItems, `${at}.suggestion.items`);
    unit.suggestion.items.forEach((item, index) => {
      item.text = text(item.text, L.suggestionText, `${at}.suggestion.items[${index}].text`);
    });
    if (unit.trace) {
      const trace = unit.trace;
      trace.input = text(trace.input, L.traceInput, `${at}.trace.input`);
      trace.steps = list(trace.steps, L.traceSteps, `${at}.trace.steps`);
      trace.steps.forEach((step, index) => {
        for (const side of ["before", "after"] as const) {
          if (step[side] !== undefined) step[side] = text(step[side], L.traceStep, `${at}.trace.steps[${index}].${side}`);
        }
        if (step.diverges !== true) delete step.diverges;
      });
    }
    if (unit.pseudocode !== undefined) {
      const lines = unit.pseudocode.split("\n");
      if (lines.length > L.pseudocodeLines) {
        report.repair("V15.pseudocode", `${at}.pseudocode`, `伪代码有 ${lines.length} 行，超过 ${L.pseudocodeLines} 行上限，已截断。`);
        unit.pseudocode = `${lines.slice(0, L.pseudocodeLines).join("\n")}\n…`;
      }
      unit.pseudocode = text(unit.pseudocode, L.pseudocode, `${at}.pseudocode`);
    }
    unit.risks?.forEach((risk, index) => {
      risk.note = text(risk.note, L.riskNote, `${at}.risks[${index}].note`);
    });
  });
}

function charLength(value: string): number {
  return [...value].length;
}

function truncateChars(value: string, max: number): string {
  return `${[...value].slice(0, Math.max(0, max - 1)).join("")}…`;
}

function clampText(value: string, max: number, path: string, report: Report): string {
  const length = charLength(value);
  if (length <= max) {
    return value;
  }
  report.repair("V1.len", path, `文本有 ${length} 字，超过 ${max} 字上限，已截断。`);
  return truncateChars(value, max);
}

function clampList<T>(items: T[], max: number, path: string, report: Report): T[] {
  if (items.length <= max) {
    return items;
  }
  report.repair("V1.len", path, `有 ${items.length} 条，超过 ${max} 条上限，已截掉尾部。`);
  return items.slice(0, max);
}

/** The limit applies to the joined text; segments past the budget are dropped. */
function clampRichText<T extends { text: string }>(segments: T[], max: number, path: string, report: Report): T[] {
  const total = segments.reduce((sum, segment) => sum + charLength(segment.text), 0);
  if (total <= max) {
    return segments;
  }
  report.repair("V1.len", path, `文本有 ${total} 字，超过 ${max} 字上限，已截断。`);
  const kept: T[] = [];
  let budget = max;
  for (const segment of segments) {
    const length = charLength(segment.text);
    if (length < budget) {
      kept.push(segment);
      budget -= length;
      continue;
    }
    kept.push({ ...segment, text: truncateChars(segment.text, budget) });
    break;
  }
  return kept;
}

// ---------------------------------------------------------------------------
// V2 覆盖 / V3 static 档
// ---------------------------------------------------------------------------

interface HunkRef {
  file: DiffFile;
  hunk: DiffHunk;
  changedLines: number;
}

function indexHunks(diff: DiffSnapshot, scope?: ReadonlySet<string>): Map<string, HunkRef> {
  const index = new Map<string, HunkRef>();
  for (const file of diff.files) {
    for (const hunk of file.hunks) {
      if (scope && !scope.has(hunk.hunkId)) {
        continue;
      }
      const changedLines = hunkLines(hunk).filter((line) => line.kind !== "context").length;
      index.set(hunk.hunkId, { file, hunk, changedLines });
    }
  }
  return index;
}

/**
 * V2: every hunk ends up in exactly one unit. Unknown and repeated hunk ids are
 * dropped, units left empty are removed, and whatever the agent never placed
 * is collected into synthetic units: ordinary code into a `human`「未归类变更」
 * unit.
 *
 * Generated files never reach the agent (§13.1): its manifest leaves them out,
 * so all their hunks go to the `static`「生成文件」 unit, a hunk id the agent
 * guessed for one is dropped like an unknown id, and they stay out of the
 * V2.fatal ratio.
 */
function assignHunks(units: Unit[], hunks: Map<string, HunkRef>, report: Report): WorkingUnit[] {
  const assigned = new Set<string>();
  const kept: WorkingUnit[] = [];
  units.forEach((unit, unitIndex) => {
    unit.hunkIds = unit.hunkIds.filter((hunkId) => {
      const ref = hunks.get(hunkId);
      if (!ref) {
        report.repair("V2.unknown_hunk", `units[${unitIndex}].hunkIds`, `单元 ${unit.unitId} 引用了不存在的 hunk ${hunkId}，已移除。`);
        return false;
      }
      if (ref.file.generated) {
        report.repair(
          "V2.generated_hunk",
          `units[${unitIndex}].hunkIds`,
          `hunk ${hunkId} 属于生成文件，由服务端归入「生成文件」单元，已从单元 ${unit.unitId} 中移除。`,
        );
        return false;
      }
      if (assigned.has(hunkId)) {
        report.repair("V2.duplicate_hunk", `units[${unitIndex}].hunkIds`, `hunk ${hunkId} 已属于前面的单元，已从单元 ${unit.unitId} 中移除。`);
        return false;
      }
      assigned.add(hunkId);
      return true;
    });
    if (unit.hunkIds.length === 0) {
      report.repair("V2.empty_unit", `units[${unitIndex}]`, `单元 ${unit.unitId} 没有有效的 hunk，已删除。`);
      return;
    }
    kept.push(unit);
  });

  const unassigned = [...hunks.entries()].filter(([hunkId]) => !assigned.has(hunkId));
  const unassignedCode = unassigned.filter(([, ref]) => !ref.file.generated);
  const unassignedGenerated = unassigned.filter(([, ref]) => ref.file.generated);

  const codeTotal = [...hunks.values()].filter((ref) => !ref.file.generated).reduce((sum, ref) => sum + ref.changedLines, 0);
  const codeUnassigned = unassignedCode.reduce((sum, [, ref]) => sum + ref.changedLines, 0);
  if (codeTotal > 0 && codeUnassigned * 2 > codeTotal) {
    report.fail(
      "V2.fatal",
      "units",
      `agent 没有归类 ${codeUnassigned} / ${codeTotal} 行变更（超过一半），视图失败。`,
    );
    return kept;
  }

  const takenIds = new Set(kept.map((unit) => unit.unitId));
  if (unassignedCode.length > 0) {
    const unit = syntheticUnit(nextUnitId(takenIds), unassignedCode, "human");
    report.repair(
      "V2.unassigned",
      `units[${kept.length}]`,
      `${unassignedCode.length} 个 hunk 没有被任何单元引用，已合并进合成单元「未归类变更」（${unit.unitId}）。`,
    );
    kept.push(unit);
  }
  if (unassignedGenerated.length > 0) {
    // By design, not a repair: the agent never saw these hunks (§13.1).
    kept.push(syntheticUnit(nextUnitId(takenIds), unassignedGenerated, "static"));
  }
  if (kept.length === 0) {
    report.fail("V2.fatal", "units", "diff 中没有任何可归类的 hunk，视图没有内容。");
  }
  return kept;
}

function nextUnitId(taken: Set<string>): string {
  let index = taken.size + 1;
  while (taken.has(`u${index}`)) {
    index += 1;
  }
  taken.add(`u${index}`);
  return `u${index}`;
}

/**
 * A server-made unit over the given hunks of the snapshot, for the §13.2
 * merge: 「生成文件」 (static) for the generated group, 「未整理：<组标题>」
 * (human) for a group whose round failed, and (§17.1) the 「整理中：<组标题>」
 * placeholder of a group whose round has not finished yet.
 */
export function serverReviewUnit(
  diff: DiffSnapshot,
  unitId: string,
  hunkIds: string[],
  kind:
    | { kind: "generated" }
    | { kind: "unorganized"; groupTitle: string; reason: string }
    | { kind: "pending"; groupTitle: string },
): Omit<NormalizedUnit, "groupId"> {
  const index = indexHunks(diff, new Set(hunkIds));
  const refs = hunkIds.map((hunkId): [string, HunkRef] => [hunkId, index.get(hunkId)!]);
  const unit: WorkingUnit & { placeholder?: true } = syntheticUnit(unitId, refs, kind.kind === "generated" ? "static" : "human");
  const lines = refs.reduce((sum, [, ref]) => sum + ref.changedLines, 0);
  if (kind.kind === "unorganized") {
    const narrative = [{ text: `这一组的整理失败（${kind.reason}），其中 ${refs.length} 处改动（${lines} 行）没有整理，需要逐一查看。` }];
    unit.title = fitChars(`未整理：${kind.groupTitle}`, REVIEW_VIEW_LIMITS.unitTitle);
    unit.tierReason = "这一组没有整理成功，需要人工查看。";
    unit.narrative = { facts: narrative, briefed: narrative, explained: narrative, guided: narrative };
  } else if (kind.kind === "pending") {
    const narrative = [{ text: `这一组的 ${refs.length} 处改动（${lines} 行）还在整理中，整理完成后这里会换成整理好的单元。` }];
    unit.title = fitChars(`整理中：${kind.groupTitle}`, REVIEW_VIEW_LIMITS.unitTitle);
    unit.tierReason = "这一组还在整理中。";
    unit.narrative = { facts: narrative, briefed: narrative, explained: narrative, guided: narrative };
    unit.placeholder = true;
  }
  // §15.1.3: the generated-files unit is mechanical (shown collapsed); an unorganized group needs reading.
  const role = kind.kind === "generated" ? "mechanical" : "core";
  return JSON.parse(JSON.stringify({ ...unit, role, hunkCount: unit.hunkIds.length })) as Omit<NormalizedUnit, "groupId">;
}

/** `value` cut to `max` characters, ending in "…" when it was cut. */
export function fitChars(value: string, max: number): string {
  return charLength(value) <= max ? value : truncateChars(value, max);
}

function syntheticUnit(unitId: string, refs: Array<[string, HunkRef]>, tier: "human" | "static"): WorkingUnit {
  const lines = refs.reduce((sum, [, ref]) => sum + ref.changedLines, 0);
  const isStatic = tier === "static";
  const summary = isStatic
    ? `服务端判定为生成文件的 ${refs.length} 处改动（${lines} 行），不交给 agent 整理。`
    : `agent 没有归类的 ${refs.length} 处改动（${lines} 行），需要逐一查看。`;
  const narrative = [{ text: summary }];
  return {
    unitId,
    title: isStatic ? "生成文件" : "未归类变更",
    tier,
    tierReason: isStatic ? "由服务端判定为生成文件，不计入审阅进度。" : "agent 没有把这些改动归入任何单元，需要人工查看。",
    hunkIds: refs.map(([hunkId]) => hunkId),
    narrative: { facts: narrative, briefed: narrative, explained: narrative, guided: narrative },
    keyLines: [],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: isStatic ? "approve" : "needs_decision", items: [], findingIndexes: [] },
    synthetic: true,
  };
}

/**
 * V2.files (§15.2.4): `fileIds` may only name non-generated files without
 * hunks, each in one unit; files with hunks are covered through `hunkIds`.
 */
function assignFiles(units: WorkingUnit[], diff: DiffSnapshot, report: Report): void {
  const hunkless = new Set(diff.files.filter((file) => !file.generated && file.hunks.length === 0).map((file) => file.fileId));
  const taken = new Set<string>();
  units.forEach((unit, index) => {
    if (!unit.fileIds) return;
    unit.fileIds = [...new Set(unit.fileIds)].filter((fileId) => {
      if (!hunkless.has(fileId)) {
        report.repair("V2.files", `units[${index}].fileIds`, `单元 ${unit.unitId} 的 fileIds 里，${fileId} 不是没有 hunk 的非生成文件，已移除。`);
        return false;
      }
      if (taken.has(fileId)) {
        report.repair("V2.files", `units[${index}].fileIds`, `文件 ${fileId} 已属于前面的单元，已从单元 ${unit.unitId} 中移除。`);
        return false;
      }
      taken.add(fileId);
      return true;
    });
    if (unit.fileIds.length === 0) delete unit.fileIds;
  });
}

/*
 * V3.static (`static` only on units of generated hunks) no longer has
 * anything to check (§18.12.4): the agent's tier is dropped at parse time and
 * every agent unit is `human`; only the server's 「生成文件」 unit is `static`,
 * and V2 keeps generated hunks out of agent units.
 */

// ---------------------------------------------------------------------------
// V6 引用完整
// ---------------------------------------------------------------------------

/**
 * V6: references to evidence or findings that do not exist. A dangling
 * claim keeps its text and loses its underline; a dangling id leaves its
 * array. Conflict sides are left to V5.conflict, which drops the conflict.
 *
 * Finding links live on suggestion items. The unit-level `findingIndexes`
 * is not the agent's to set: it is rebuilt here as the union of the items'
 * valid indexes, in order and without duplicates.
 */
function dropDanglingReferences(view: RawReviewView, context: ReviewViewContext, report: Report): void {
  const ids = new Set(view.evidence.map((item) => item.id));
  const filterIds = (evidenceIds: string[], path: string): string[] =>
    evidenceIds.filter((id) => {
      if (ids.has(id)) {
        return true;
      }
      report.repair("V6.dangling", path, `引用了不存在的证据 ${id}，已移除。`);
      return false;
    });

  view.units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}]`;
    for (const depth of ["facts", "briefed", "explained", "guided"] as const) {
      unit.narrative[depth].forEach((segment, index) => {
        if (segment.evidenceId !== undefined && !ids.has(segment.evidenceId)) {
          report.repair("V6.dangling", `${at}.narrative.${depth}[${index}]`, `片段引用了不存在的证据 ${segment.evidenceId}，已改为纯文本。`);
          delete segment.evidenceId;
        }
        if (segment.cites) {
          segment.cites = filterIds(segment.cites, `${at}.narrative.${depth}[${index}].cites`)
            .filter((id) => id !== segment.evidenceId);
          if (segment.cites.length === 0) delete segment.cites;
        }
      });
    }
    unit.criteria?.items.forEach((item, index) => {
      item.evidenceIds = filterIds(item.evidenceIds, `${at}.criteria.items[${index}].evidenceIds`);
    });
    unit.blastRadius.forEach((item, index) => {
      item.evidenceIds = filterIds(item.evidenceIds, `${at}.blastRadius[${index}].evidenceIds`);
    });
    unit.suggestion.items.forEach((item, index) => {
      item.evidenceIds = filterIds(item.evidenceIds, `${at}.suggestion.items[${index}].evidenceIds`);
      item.findingIndexes = item.findingIndexes.filter((findingIndex) => {
        if (findingIndex >= 0 && findingIndex < context.findings.length) {
          return true;
        }
        report.repair(
          "V6.dangling",
          `${at}.suggestion.items[${index}].findingIndexes`,
          `引用了不存在的 review 发现 #${findingIndex}，已移除。`,
        );
        return false;
      });
    });
    unit.suggestion.findingIndexes = [...new Set(unit.suggestion.items.flatMap((item) => item.findingIndexes))];
    unit.risks?.forEach((risk, index) => {
      risk.evidenceIds = filterIds(risk.evidenceIds, `${at}.risks[${index}].evidenceIds`);
    });
    if (unit.selfAssessment) {
      // V19.refs (§18.12.3): the same sweep as V6, under the self-assessment's own rule.
      unit.selfAssessment.evidenceIds = unit.selfAssessment.evidenceIds.filter((id) => {
        if (ids.has(id)) return true;
        report.repair("V19.refs", `${at}.selfAssessment.evidenceIds`, `自评引用了不存在的证据 ${id}，已移除。`);
        return false;
      });
    }
  });
}

/** Evidence ids a unit cites anywhere: narrative, criteria, blast radius, suggestions, conflict sides. */
function citedEvidenceIds(unit: Unit): Set<string> {
  const cited = new Set<string>();
  for (const depth of ["facts", "briefed", "explained", "guided"] as const) {
    unit.narrative[depth].forEach((segment) => segment.evidenceId !== undefined && cited.add(segment.evidenceId));
  }
  unit.criteria?.items.forEach((item) => item.evidenceIds.forEach((id) => cited.add(id)));
  unit.blastRadius.forEach((item) => item.evidenceIds.forEach((id) => cited.add(id)));
  unit.suggestion.items.forEach((item) => item.evidenceIds.forEach((id) => cited.add(id)));
  unit.conflicts.forEach((conflict) => conflict.sides.forEach((side) => cited.add(side.evidenceId)));
  for (const depth of ["facts", "briefed", "explained", "guided"] as const) {
    unit.narrative[depth].forEach((segment) => segment.cites?.forEach((id) => cited.add(id)));
  }
  unit.risks?.forEach((risk) => risk.evidenceIds.forEach((id) => cited.add(id)));
  if (unit.trace) cited.add(unit.trace.evidenceId);
  unit.selfAssessment?.evidenceIds.forEach((id) => cited.add(id));
  return cited;
}

/** V6.orphan: a gap is a conclusion only when something cites it. */
function dropOrphanGaps(view: RawReviewView, report: Report): void {
  const cited = new Set(view.units.flatMap((unit) => [...citedEvidenceIds(unit)]));
  view.evidence = view.evidence.filter((item, index) => {
    if (item.kind !== "gap" || cited.has(item.id)) {
      return true;
    }
    report.repair("V6.orphan", `evidence[${index}]`, `gap 证据 ${item.id} 没有被任何论断引用，已移除。`);
    return false;
  });
}

// ---------------------------------------------------------------------------
// V4 证据核实
// ---------------------------------------------------------------------------

async function verifyEvidence(
  items: RawEvidence[],
  diff: DiffSnapshot,
  verifier: ReviewViewVerifier,
  options: NormalizeReviewViewOptions,
  report: Report,
): Promise<WorkingEvidence[]> {
  items = items.filter((item, index) => {
    if (item.kind === "run" && !item.test && !item.browser) {
      report.repair("V20.empty", `evidence[${index}]`, `run 证据 ${item.id} 既没有测试用例也没有截图，已删除。`);
      return false;
    }
    return true;
  });
  items.forEach((item, index) => {
    if (item.kind === "graph" && item.callers.length > REVIEW_VIEW_LIMITS.graphCallers) {
      report.repair(
        "V4.callers",
        `evidence[${index}].callers`,
        `graph 证据 ${item.id} 有 ${item.callers.length} 个调用方，超过 ${REVIEW_VIEW_LIMITS.graphCallers} 个，已截掉尾部。`,
      );
      item.callers = item.callers.slice(0, REVIEW_VIEW_LIMITS.graphCallers);
    }
  });

  const controller = new AbortController();
  const budget = options.verificationBudgetMs ?? REVIEW_VIEW_VERIFY_BUDGET_MS;
  const timedOut = new Promise<EvidenceCheck>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve({ verified: false, note: "核实超时" }), { once: true });
  });
  const timer = setTimeout(() => controller.abort(), budget);

  const checkOne = async (item: RawEvidence): Promise<EvidenceCheck | RunEvidenceCheck> => {
    if (controller.signal.aborted) {
      return { verified: false, note: "核实超时" };
    }
    const evidence = item as Evidence;
    const pending = ((): Promise<EvidenceCheck | RunEvidenceCheck> => {
      switch (evidence.kind) {
        case "source": return verifier.source(evidence, controller.signal);
        case "doc": return verifier.doc(evidence, controller.signal);
        case "history": return verifier.history(evidence, controller.signal);
        case "ticket": return verifier.ticket(evidence, controller.signal);
        case "graph": return verifier.graph(evidence, controller.signal);
        case "finding": return verifier.finding(evidence, controller.signal);
        case "gap": return Promise.resolve({ verified: true });
        case "run":
          return verifier.run
            ? verifier.run(evidence, controller.signal)
            : Promise.resolve({ verified: false, note: "本次核实不支持运行证据" });
      }
    })();
    try {
      return await Promise.race([pending, timedOut]);
    } catch (error) {
      return controller.signal.aborted
        ? { verified: false, note: "核实超时" }
        : { verified: false, note: `核实出错：${error instanceof Error ? error.message : String(error)}` };
    }
  };

  let checks: Array<EvidenceCheck | RunEvidenceCheck>;
  try {
    checks = await mapWithConcurrency(items, options.verificationConcurrency ?? 4, checkOne);
  } finally {
    clearTimeout(timer);
  }

  return items.flatMap((item, index): WorkingEvidence[] => {
    const anchor = evidenceAnchor(item, diff);
    if (item.kind === "gap") {
      return [{ ...item, verification: "not_applicable" }];
    }
    const result = checks[index]!;
    if (item.kind === "run" && !("verified" in result)) {
      const settled = settleRunEvidence(item as RunEvidence, result, `evidence[${index}]`, report);
      return settled ? [settled as WorkingEvidence] : [];
    }
    const check = result as EvidenceCheck;
    if (!check.verified) {
      const note = check.note ?? "核实未通过";
      report.warn("V4.unverified", `evidence[${index}]`, `${item.id} 未通过核实：${note}`);
      return [{ ...item, verification: "unverified", verificationNote: note, ...(anchor ? { anchor } : {}) }];
    }
    return [{ ...item, verification: "verified", ...(anchor ? { anchor } : {}) }];
  });
}

const RUN_STATUS_NAMES: Record<RunTestStatus, string> = { passed: "通过", failed: "失败", skipped: "跳过", error: "出错" };

/**
 * V20 (§18.4.6) on one `run` evidence: a test in another state turns the
 * whole entry into a gap; a part proven false is removed, and so is the
 * entry once no part is left; a part that could not be checked leaves it
 * unverified. Undefined means "removed".
 */
function settleRunEvidence(
  item: RunEvidence,
  check: RunEvidenceCheck,
  path: string,
  report: Report,
): VerifiedEvidence | undefined {
  const testCheck = item.test ? check.test ?? { outcome: "unreachable" as const, note: "核实没有返回测试结果" } : undefined;
  const browserCheck = item.browser ? check.browser ?? { outcome: "unreachable" as const, note: "核实没有返回截图结果" } : undefined;

  if (item.test && testCheck?.outcome === "status") {
    const name = item.test.classname ? `${item.test.classname} › ${item.test.name}` : item.test.name;
    const description = truncateChars(
      `agent 称用例「${name}」为『${RUN_STATUS_NAMES[item.test.status]}』，实际为『${RUN_STATUS_NAMES[testCheck.actual]}』：${testCheck.note}`,
      RUN_GAP_DESCRIPTION_MAX,
    );
    report.repair("V20.status", path, `run 证据 ${item.id} 的用例状态与 JUnit 报告不符，已改为 gap：${testCheck.note}`);
    return { id: item.id, kind: "gap", label: item.label, description, verification: "not_applicable" };
  }

  const kept: RunEvidence = { id: item.id, kind: "run", label: item.label };
  const detail: RunEvidenceDetail = {};
  const unreachable: string[] = [];
  if (item.test && testCheck) {
    if (testCheck.outcome === "missing") {
      report.repair("V20.missing", `${path}.test`, `run 证据 ${item.id} 的测试用例不存在，已去掉：${testCheck.note}`);
    } else {
      kept.test = item.test;
      if (testCheck.outcome === "ok") detail.test = testCheck.detail;
      else unreachable.push(testCheck.note);
    }
  }
  if (item.browser && browserCheck) {
    if (browserCheck.outcome === "missing" || browserCheck.outcome === "status") {
      report.repair("V20.missing", `${path}.browser`, `run 证据 ${item.id} 的截图不存在，已去掉：${browserCheck.note}`);
    } else {
      kept.browser = item.browser;
      if (browserCheck.outcome === "ok") detail.browser = browserCheck.detail;
      else unreachable.push(browserCheck.note);
    }
  }
  if (!kept.test && !kept.browser) {
    report.repair("V20.missing", path, `run 证据 ${item.id} 引用的运行结果都不存在，已删除。`);
    return undefined;
  }
  const run = detail.test || detail.browser ? { run: detail } : {};
  if (unreachable.length > 0) {
    const note = unreachable.join("；");
    report.warn("V4.unverified", path, `${item.id} 未通过核实：${note}`);
    return { ...kept, verification: "unverified", verificationNote: note, ...run };
  }
  return { ...kept, verification: "verified", ...run };
}

/**
 * §4.1 on a list of evidence outside a view answer — the evidence a comparison
 * round gives (§15.3.2, §15.3.4) — with the same per-kind checks, budget and
 * warnings as the view's own.
 */
export async function verifyEvidenceList(
  items: Evidence[],
  diff: DiffSnapshot,
  verifier: ReviewViewVerifier,
  options: Pick<NormalizeReviewViewOptions, "verificationBudgetMs" | "verificationConcurrency"> = {},
): Promise<{ evidence: VerifiedEvidence[]; warnings: ValidationIssue[] }> {
  const report = new Report();
  const verified = await verifyEvidence(structuredClone(items) as RawEvidence[], diff, verifier, options, report);
  return { evidence: verified as VerifiedEvidence[], warnings: report.warnings };
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Where a source or graph claim lands in the diff, for the right-hand
 * annotations. Source: the first added line of its range, else the first
 * context line. Graph: the first caller that falls on a diff line.
 */
function evidenceAnchor(item: RawEvidence, diff: DiffSnapshot): EvidenceVerification["anchor"] {
  if (item.kind === "source") {
    return diffAnchor(diff, item.path, item.startLine, item.endLine ?? item.startLine);
  }
  if (item.kind === "graph") {
    for (const caller of item.callers) {
      const anchor = diffAnchor(diff, caller.path, caller.line, caller.line);
      if (anchor) {
        return anchor;
      }
    }
  }
  return undefined;
}

function diffAnchor(diff: DiffSnapshot, path: string, start: number, end: number): EvidenceVerification["anchor"] {
  const file = diff.files.find((candidate) => candidate.newPath === path);
  if (!file) {
    return undefined;
  }
  let context: EvidenceVerification["anchor"];
  for (const hunk of file.hunks) {
    for (const line of hunkLines(hunk)) {
      if (line.newLine === undefined || line.newLine < start || line.newLine > end) {
        continue;
      }
      if (line.kind === "add") {
        return { hunkId: hunk.hunkId, newLine: line.newLine };
      }
      context ??= { hunkId: hunk.hunkId, newLine: line.newLine };
    }
  }
  return context;
}

// ---------------------------------------------------------------------------
// V5 结论与证据一致
// ---------------------------------------------------------------------------

const UNVERIFIED_PREFIX = "（证据未核实）";
const FAILED_RUN_PREFIX = "（引用的测试未通过）";

/** V20.criterion: a verified run whose test failed or errored. */
function failedRun(item: WorkingEvidence | undefined): boolean {
  const status = item?.kind === "run" && item.verification === "verified" ? item.run?.test?.status : undefined;
  return status === "failed" || status === "error";
}
const CONFLICT_EVIDENCE_KINDS = new Set(["ticket", "history", "doc"]);

function enforceEvidenceConsistency(units: WorkingUnit[], evidence: Map<string, WorkingEvidence>, report: Report): void {
  const verified = (id: string, kinds?: Set<string>): boolean => {
    const item = evidence.get(id);
    return item !== undefined && item.verification === "verified" && (kinds ? kinds.has(item.kind) : item.kind !== "gap");
  };

  units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}]`;
    unit.criteria?.items.forEach((item, index) => {
      if (item.status === "done" && item.evidenceIds.some((id) => failedRun(evidence.get(id)))) {
        report.repair(
          "V20.criterion",
          `${at}.criteria.items[${index}]`,
          `验收项「${item.text}」标为 done，但引用的测试在 JUnit 报告里未通过，已降级为 no_evidence。`,
        );
        item.status = "no_evidence";
        item.detail = truncateChars(FAILED_RUN_PREFIX + item.detail, REVIEW_VIEW_LIMITS.criterionDetail);
        return;
      }
      if (item.status === "no_evidence" || item.evidenceIds.some((id) => verified(id))) {
        return;
      }
      report.repair(
        "V5.downgrade",
        `${at}.criteria.items[${index}]`,
        `验收项「${item.text}」标为 ${item.status}，但没有已核实的非 gap 证据，已降级为 no_evidence。`,
      );
      item.status = "no_evidence";
      item.detail = UNVERIFIED_PREFIX + item.detail;
      if (charLength(item.detail) > REVIEW_VIEW_LIMITS.criterionDetail) {
        item.detail = truncateChars(item.detail, REVIEW_VIEW_LIMITS.criterionDetail);
      }
    });

    unit.conflicts = unit.conflicts.filter((conflict, index) => {
      const bad = conflict.sides.findIndex((side) => !verified(side.evidenceId, CONFLICT_EVIDENCE_KINDS));
      if (bad < 0) {
        return true;
      }
      report.repair(
        "V5.conflict",
        `${at}.conflicts[${index}]`,
        `冲突 ${conflict.conflictId} 第 ${bad + 1} 方的证据 ${conflict.sides[bad]!.evidenceId} 不是已核实的 ticket / history / doc 证据，整条冲突已移除。`,
      );
      return false;
    });

    unit.blastRadius.forEach((item, index) => {
      if (item.level !== "risk" || item.evidenceIds.some((id) => verified(id, GRAPH_OR_SOURCE))) {
        return;
      }
      report.repair(
        "V5.blast",
        `${at}.blastRadius[${index}].level`,
        `影响项「${item.title}」标为 risk，但没有已核实的 graph / source 证据，已降为 warn。`,
      );
      item.level = "warn";
    });
  });
}

const GRAPH_OR_SOURCE = new Set(["graph", "source"]);

// ---------------------------------------------------------------------------
// V7 锚点
// ---------------------------------------------------------------------------

interface UnitLine {
  text: string;
  hunkId: string;
}

/** New-side lines (added or context) of a unit's hunks, by path. */
function unitLines(unit: WorkingUnit, hunks: Map<string, HunkRef>): Map<string, Map<number, UnitLine>> {
  const byPath = new Map<string, Map<number, UnitLine>>();
  for (const hunkId of unit.hunkIds) {
    const ref = hunks.get(hunkId)!;
    if (ref.file.newPath === null) {
      continue;
    }
    const lines = byPath.get(ref.file.newPath) ?? new Map<number, UnitLine>();
    for (const line of hunkLines(ref.hunk)) {
      if (line.newLine !== undefined) {
        lines.set(line.newLine, { text: line.text, hunkId });
      }
    }
    byPath.set(ref.file.newPath, lines);
  }
  return byPath;
}

function enforceAnchors(units: WorkingUnit[], hunks: Map<string, HunkRef>, report: Report): void {
  units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}]`;
    const lines = unitLines(unit, hunks);
    const lineText = (path: string, line: number): string | undefined => lines.get(path)?.get(line)?.text;

    unit.keyLines = unit.keyLines.filter((keyLine, index) => {
      const real = lineText(keyLine.path, keyLine.line);
      if (real === undefined) {
        report.repair("V7.anchor", `${at}.keyLines[${index}]`, `关键行 ${keyLine.path}:${keyLine.line} 不在本单元的 hunk 内，已移除。`);
        return false;
      }
      if (keyLine.code.trim() !== "" && stripWhitespace(keyLine.code) !== stripWhitespace(real)) {
        report.warn("V7.code", `${at}.keyLines[${index}].code`, `关键行 ${keyLine.path}:${keyLine.line} 的代码与 headSha 上的实际内容不一致，agent 可能看错了行；已用实际内容覆盖。`);
      }
      keyLine.code = real;
      return true;
    });

    unit.conflicts = unit.conflicts.filter((conflict, index) => {
      if (lineText(conflict.anchor.path, conflict.anchor.line) !== undefined) {
        return true;
      }
      report.repair("V7.anchor", `${at}.conflicts[${index}].anchor`, `冲突 ${conflict.conflictId} 的位置 ${conflict.anchor.path}:${conflict.anchor.line} 不在本单元的 hunk 内，已移除。`);
      return false;
    });

    const anchor = unit.flow?.anchor;
    if (anchor && !rangeInside(anchor.startLine, anchor.endLine, (line) => lineText(anchor.path, line) !== undefined)) {
      report.repair("V7.anchor", `${at}.flow.anchor`, `流程图锚点 ${anchor.path}:${anchor.startLine}-${anchor.endLine} 不完全在本单元的 hunk 内，已去掉锚点。`);
      delete unit.flow!.anchor;
    }
  });
}

function rangeInside(start: number, end: number, contains: (line: number) => boolean): boolean {
  if (start > end) {
    return false;
  }
  for (let line = start; line <= end; line += 1) {
    if (!contains(line)) {
      return false;
    }
  }
  return true;
}

function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, "");
}

/**
 * V7.at: a doc or gap evidence pinned to a line keeps the pin only when the
 * line is an added or context line of a unit that cites the evidence (any
 * one of them, when several do). The accepted line becomes its `anchor`;
 * otherwise `at` is dropped and the evidence shows at unit level.
 */
function enforceEvidenceAt(view: RawReviewView, units: WorkingUnit[], hunks: Map<string, HunkRef>, report: Report): void {
  const citing = units.map((unit) => ({ cited: citedEvidenceIds(unit), lines: unitLines(unit, hunks) }));
  (view.evidence as WorkingEvidence[]).forEach((item, index) => {
    if ((item.kind !== "doc" && item.kind !== "gap") || item.at === undefined) {
      return;
    }
    const { path, line } = item.at;
    const hit = citing
      .filter((unit) => unit.cited.has(item.id))
      .map((unit) => unit.lines.get(path)?.get(line))
      .find((unitLine) => unitLine !== undefined);
    if (hit) {
      item.anchor = { hunkId: hit.hunkId, newLine: line };
      return;
    }
    report.repair("V7.at", `evidence[${index}].at`, `证据 ${item.id} 的位置 ${path}:${line} 不在引用它的单元的 hunk 内，已去掉位置，改在单元级显示。`);
    delete item.at;
  });
}

// ---------------------------------------------------------------------------
// V8 建议一致
// ---------------------------------------------------------------------------

/**
 * Verdict consistency, plus the itemId rewrite. Runs after V5 and
 * V7, so a downgraded criterion or a dropped conflict no longer forces a
 * verdict.
 *
 * One case the table leaves open: `request_changes` without items normally
 * becomes `approve`, but when the unit still has a `not_done` criterion or an
 * undecided conflict that would recreate the very state V8 forbids. Such a
 * unit becomes `needs_decision` instead.
 */
function enforceSuggestions(units: WorkingUnit[], report: Report): void {
  units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}]`;
    const suggestion = unit.suggestion;
    const notDone = unit.criteria?.items.some((item) => item.status === "not_done") ?? false;
    const undecided = unit.conflicts.some((conflict) => conflict.current === null);

    if (suggestion.verdict === "approve" && (notDone || undecided)) {
      const verdict = notDone ? "request_changes" : "needs_decision";
      report.repair(
        "V8.verdict",
        `${at}.suggestion.verdict`,
        notDone
          ? `单元 ${unit.unitId} 有未完成的验收项，建议不能是 approve，已改为 request_changes。`
          : `单元 ${unit.unitId} 有未定的意图冲突，建议不能是 approve，已改为 needs_decision。`,
      );
      suggestion.verdict = verdict;
    }

    if (suggestion.verdict === "approve" && suggestion.items.length > 0) {
      report.repair("V8.items", `${at}.suggestion.verdict`, `单元 ${unit.unitId} 建议 approve 却带有 ${suggestion.items.length} 条修改项，已改为 request_changes。`);
      suggestion.verdict = "request_changes";
    } else if (suggestion.verdict === "request_changes" && suggestion.items.length === 0) {
      const verdict = notDone || undecided ? "needs_decision" : "approve";
      const message = `单元 ${unit.unitId} 建议 request_changes 却没有任何修改项，已改为 ${verdict}。`;
      report.repair("V8.items", `${at}.suggestion.verdict`, message);
      report.warn("V8.items", `${at}.suggestion.items`, message);
      suggestion.verdict = verdict;
    }

    // V8.tier / V8.finding have nothing left to check (§18.12.4): every
    // agent unit is `human`. V19.contradiction carries V8.finding's intent.

    suggestion.items.forEach((item, index) => {
      item.itemId = `${unit.unitId}.s${index + 1}`;
    });
  });
}

// ---------------------------------------------------------------------------
// V19 agent 自评（§18.12.3）
// ---------------------------------------------------------------------------

const VERDICT_LABELS: Record<string, string> = { request_changes: "要修改", needs_decision: "需要人决定" };

/**
 * The agent's self-assessment of its own review of each unit it organized.
 * Server-made units have none. The server only ever moves a level towards
 * "less sure": a missing or unfounded `clean` and a `clean` that contradicts
 * the unit's structured facts become `concern`; a `defect` without anything
 * checkable becomes `concern` (still for a person to read). It never turns a
 * `concern` / `defect` into `clean`, and never decides `defect` itself.
 */
function enforceSelfAssessment(
  units: WorkingUnit[],
  evidence: ReadonlyMap<string, WorkingEvidence>,
  context: ReviewViewContext,
  report: Report,
  carried: boolean,
): void {
  units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}].selfAssessment`;
    if (unit.synthetic) {
      delete unit.selfAssessment;
      return;
    }
    const assessment = unit.selfAssessment;
    // `adjusted` is the server's own record: an agent cannot set it, a carried unit keeps it (§16.3).
    const earlier = carried ? assessment?.adjusted : undefined;
    if (assessment) delete assessment.adjusted;
    if (!assessment && carried) {
      // A unit of a view made before §18.12, carried unchanged: still「未自评」.
      delete unit.selfAssessment;
      return;
    }
    if (!assessment) {
      report.repair("V19.missing", at, `单元 ${unit.unitId} 没有给出自评，按「${SELF_ASSESSMENT_LABELS.concern}」处理。`);
      unit.selfAssessment = {
        level: "concern",
        reason: `agent 没有给出自评，按『${SELF_ASSESSMENT_LABELS.concern}』处理。`,
        evidenceIds: [],
        adjusted: { from: null, reasons: ["agent 没有给出自评"] },
      };
      return;
    }

    const from: SelfAssessmentLevel = assessment.level;
    const reasons: string[] = [];
    const verified = assessment.evidenceIds.filter((id) => evidence.get(id)?.verification === "verified");
    const notDone = unit.criteria?.items.filter((item) => item.status === "not_done").length ?? 0;
    const hasReason = assessment.reason.trim().length > 0;

    if (assessment.level === "defect") {
      const checkable = verified.some((id) => evidence.get(id)?.kind !== "gap") || unit.suggestion.findingIndexes.length > 0 || notDone > 0;
      if (!checkable) {
        assessment.level = "concern";
        reasons.push("「确定有问题」没有可核实的依据（已核实的证据、关联的 review 发现或未完成的验收项）");
        report.repair("V19.defect", `${at}.level`, `单元 ${unit.unitId} 自评「${SELF_ASSESSMENT_LABELS.defect}」却没有可核实的依据，已改为「${SELF_ASSESSMENT_LABELS.concern}」。`);
      }
    }

    if (!hasReason && verified.length === 0) {
      if (assessment.level === "clean") {
        assessment.level = "concern";
        reasons.push("「没发现问题」既没有理由也没有已核实的证据");
        report.repair("V19.basis", `${at}.level`, `单元 ${unit.unitId} 自评「${SELF_ASSESSMENT_LABELS.clean}」没有理由也没有已核实的证据，已改为「${SELF_ASSESSMENT_LABELS.concern}」。`);
      } else {
        report.warn("V19.basis", `${at}.reason`, `单元 ${unit.unitId} 的自评没有理由也没有已核实的证据。`);
      }
      if (!hasReason) assessment.reason = "agent 没有说明理由。";
    }

    if (assessment.level === "clean") {
      const facts: string[] = [];
      if (notDone > 0) facts.push(`有 ${notDone} 条未完成的验收项`);
      const undecided = unit.conflicts.filter((conflict) => conflict.current === null).length;
      if (undecided > 0) facts.push(`有 ${undecided} 处未定的意图冲突`);
      if (unit.risks?.length) facts.push(`有风险标签 ${unit.risks.map((risk) => risk.kind).join("、")}`);
      const blast = unit.blastRadius.filter((item) => item.level === "risk").length;
      if (blast > 0) facts.push(`有 ${blast} 条 risk 级别的影响`);
      if (unit.suggestion.verdict !== "approve") facts.push(`建议是「${VERDICT_LABELS[unit.suggestion.verdict] ?? unit.suggestion.verdict}」`);
      const serious = unit.suggestion.findingIndexes.find((index) => isSeriousIssue(context.findings[index]));
      if (serious !== undefined) facts.push(`关联了 critical / high 级别的问题（review 发现 #${serious}）`);
      if (facts.length > 0) {
        assessment.level = "concern";
        reasons.push(...facts);
        report.repair(
          "V19.contradiction",
          `${at}.level`,
          `单元 ${unit.unitId} 自评「${SELF_ASSESSMENT_LABELS.clean}」，但${facts.join("；")}，已改为「${SELF_ASSESSMENT_LABELS.concern}」。`,
        );
      }
    }

    if (assessment.level === "defect" && unit.suggestion.verdict === "approve") {
      unit.suggestion.verdict = "needs_decision";
      report.repair("V19.verdict", `units[${unitIndex}].suggestion.verdict`, `单元 ${unit.unitId} 自评「${SELF_ASSESSMENT_LABELS.defect}」却建议 approve，已改为 needs_decision。`);
    }

    if (earlier) {
      // Carried: the agent's original level and every reason so far, this round's included.
      assessment.adjusted = { from: earlier.from, reasons: [...earlier.reasons, ...reasons] };
    } else if (assessment.level !== from) {
      assessment.adjusted = { from, reasons };
    }
  });
}

function isSeriousIssue(finding: ReviewViewFinding | undefined): boolean {
  if (!finding || canonicalCategory(finding.category, finding.severity) !== "issue") {
    return false;
  }
  const severity = canonicalSeverity(finding.severity);
  return severity === "critical" || severity === "high";
}

// ---------------------------------------------------------------------------
// V10 语言
// ---------------------------------------------------------------------------

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g;

/**
 * A warning concerns the prose itself. Leave short labels, identifiers and mixed quotations alone.
 */
function checkLanguage(view: RawReviewView, report: Report, locale?: SystemLocale): void {
  const check = (text: string, path: string): void => {
    const latin = text.match(/[A-Za-z]/g)?.length ?? 0;
    const cjk = text.match(CJK)?.length ?? 0;
    if (locale === "en") {
      if (cjk >= 8 && cjk > latin) report.warn("V10.language", path, "Human-facing text should use English.");
    } else if (latin >= 20 && cjk === 0) {
      report.warn("V10.language", path, "面向人的文本应以中文为主，这一段没有中文。");
    }
  };
  const joined = (segments: RichText): string => segments.map((segment) => segment.text).join("");

  check(view.batch.title, "batch.title");
  check(view.batch.summary, "batch.summary");
  view.units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}]`;
    check(unit.title, `${at}.title`);
    check(unit.tierReason, `${at}.tierReason`);
    if (unit.selfAssessment) check(unit.selfAssessment.reason, `${at}.selfAssessment.reason`);
    for (const depth of ["facts", "briefed", "explained", "guided"] as const) {
      check(joined(unit.narrative[depth]), `${at}.narrative.${depth}`);
    }
    unit.keyLines.forEach((keyLine, index) => check(keyLine.note, `${at}.keyLines[${index}].note`));
    unit.criteria?.items.forEach((item, index) => {
      check(item.text, `${at}.criteria.items[${index}].text`);
      check(item.detail, `${at}.criteria.items[${index}].detail`);
    });
    unit.blastRadius.forEach((item, index) => {
      check(item.title, `${at}.blastRadius[${index}].title`);
      check(item.detail, `${at}.blastRadius[${index}].detail`);
    });
    unit.conflicts.forEach((conflict, index) => {
      check(conflict.note, `${at}.conflicts[${index}].note`);
      conflict.sides.forEach((side, sideIndex) => check(side.statement, `${at}.conflicts[${index}].sides[${sideIndex}].statement`));
    });
    unit.suggestion.items.forEach((item, index) => check(item.text, `${at}.suggestion.items[${index}].text`));
  });
}

// ---------------------------------------------------------------------------
// Stats (§5.1 `stats`)
// ---------------------------------------------------------------------------

export function reviewViewStats(content: NormalizedReviewView, diff: DiffSnapshot): ReviewViewStats {
  const hunks = diff.files.flatMap((file) => file.hunks);
  return {
    units: content.units.length,
    humanUnits: content.units.filter((unit) => unit.tier === "human").length,
    hunks: hunks.length,
    // From the per-file counts, which are taken before truncation.
    changedLines: diff.files.reduce((sum, file) => sum + file.additions + file.deletions, 0),
    evidence: content.evidence.length,
    unverified: content.evidence.filter((item) => item.verification === "unverified").length,
  };
}

// ---------------------------------------------------------------------------
// §6.3 Batch adoption
// ---------------------------------------------------------------------------

export type AdoptedItemsValidation =
  | { ok: true; items: AdoptedItem[]; unitIds: string[] }
  | { ok: false; issues: ValidationIssue[] };

/**
 * Server-side check of an `adopt_suggestions` request: at least one item,
 * every `itemId` exists in this view and appears once, and every text is
 * non-blank and at most 500 characters after trimming. Returns the trimmed
 * items plus the units they belong to, which the caller marks as decided.
 */
export function validateAdoptedItems(view: NormalizedReviewView, items: AdoptedItem[]): AdoptedItemsValidation {
  const issues: ValidationIssue[] = [];
  const unitByItem = new Map<string, string>();
  for (const unit of view.units) {
    for (const item of unit.suggestion.items) {
      unitByItem.set(item.itemId, unit.unitId);
    }
  }
  if (items.length === 0) {
    issues.push({ rule: "adopt.empty", path: "items", message: "至少需要采纳一条建议。" });
  }
  const seen = new Set<string>();
  const trimmed: AdoptedItem[] = [];
  items.forEach((item, index) => {
    const path = `items[${index}]`;
    if (!unitByItem.has(item.itemId)) {
      issues.push({ rule: "adopt.unknown_item", path: `${path}.itemId`, message: `建议 ${item.itemId} 不属于本视图。` });
    }
    if (seen.has(item.itemId)) {
      issues.push({ rule: "adopt.duplicate_item", path: `${path}.itemId`, message: `建议 ${item.itemId} 重复提交。` });
    }
    seen.add(item.itemId);
    const text = item.text.trim();
    if (text === "") {
      issues.push({ rule: "adopt.blank_text", path: `${path}.text`, message: `建议 ${item.itemId} 的内容为空。` });
    } else if (charLength(text) > REVIEW_VIEW_LIMITS.adoptedText) {
      issues.push({
        rule: "adopt.too_long",
        path: `${path}.text`,
        message: `建议 ${item.itemId} 有 ${charLength(text)} 字，超过 ${REVIEW_VIEW_LIMITS.adoptedText} 字上限。`,
      });
    }
    trimmed.push({ itemId: item.itemId, text });
  });
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  const unitIds = [...new Set(trimmed.map((item) => unitByItem.get(item.itemId)!))];
  return { ok: true, items: trimmed, unitIds };
}
