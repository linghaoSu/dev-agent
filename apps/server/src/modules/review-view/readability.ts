import type {
  DiffFile,
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
  ReviewLayout,
  ReviewViewCoverage,
  RichText,
  UnitRole,
  ValidationIssue,
} from "@ci-agent/shared";
import { hunkLines } from "@ci-agent/shared";

/**
 * Readability rules of the review view (docs/design/review-view-design.md
 * §15): the size-based layout (§15.1.1), evidence ids the agent wrote into
 * its prose (V13, §15.1.4), process sentences in the summary (V14), the
 * unit extras (V15, §15.1.6), reading order, role and dependencies (V17,
 * §15.1.3) and what no unit covers (§15.2.4).
 *
 * The functions work on the agent's answer as `normalizeReviewView` holds it
 * mid-way, or on the normalized content; they repair in place and report
 * through an `IssueSink`, like the §4 rules.
 */

export interface IssueSink {
  repair(rule: string, path: string, message: string): void;
  warn(rule: string, path: string, message: string): void;
}

// ---------------------------------------------------------------------------
// §15.1.1 Layout
// ---------------------------------------------------------------------------

export interface ReviewLayoutLimits {
  smallMaxChangedLines: number;
  smallMaxHunks: number;
  /**
   * Count the §13.3 / §13.9 trivia lines as well: the rule before §18.2.
   * Only `scripts/review-view-layout-recheck.ts` sets it, to compare the two.
   */
  countTrivia?: boolean;
}

export interface ReviewViewCodeSize {
  /** Added + deleted lines of non-generated files, less `triviaLines` (§18.2). */
  changedLines: number;
  /**
   * Changed lines a §13.3 / §13.9 mark explains: every line of a
   * whitespace / format / moved hunk (blank ones too — they rode along), and
   * the reindented and moved lines of any other hunk.
   */
  triviaLines: number;
  hunks: number;
}

/** The non-generated size the layout is decided on: real changed lines, trivia lines, and hunks. */
export function reviewViewCodeSize(diff: DiffSnapshot): ReviewViewCodeSize {
  const files = diff.files.filter((file) => !file.generated);
  let triviaLines = 0;
  for (const file of files) {
    for (const hunk of file.hunks) {
      const whole = hunk.trivia === "whitespace" || hunk.trivia === "format" || hunk.trivia === "moved";
      for (const line of hunkLines(hunk)) {
        if (line.kind !== "context" && (whole || line.reindent || line.moved)) triviaLines += 1;
      }
    }
  }
  const allLines = files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  return {
    // Line counts come from the whole file, marks from the hunks kept; never below zero.
    changedLines: Math.max(0, allLines - triviaLines),
    triviaLines,
    hunks: files.reduce((sum, file) => sum + file.hunks.length, 0),
  };
}

/**
 * "diff" when the non-generated part is within both limits, "units"
 * otherwise. Lines are counted without trivia (§18.2), hunks all of them. A
 * batched MR is always "units"; a 0 limit turns the diff layout off.
 */
export function reviewViewLayout(diff: DiffSnapshot, limits: ReviewLayoutLimits, batched: boolean): ReviewLayout {
  if (batched || limits.smallMaxChangedLines <= 0 || limits.smallMaxHunks <= 0) {
    return "units";
  }
  const size = reviewViewCodeSize(diff);
  const lines = limits.countTrivia ? size.changedLines + size.triviaLines : size.changedLines;
  return lines <= limits.smallMaxChangedLines && size.hunks <= limits.smallMaxHunks ? "diff" : "units";
}

// ---------------------------------------------------------------------------
// V13 Evidence ids written into the text
// ---------------------------------------------------------------------------

const EVIDENCE_ID = String.raw`(?<![A-Za-z0-9.])(?:g\d+\.)?e\d+(?![A-Za-z0-9])`;
/**
 * Two shapes only: a parenthesis holding nothing but ids (`（e3、e4）`), and
 * 「见 / 参见 / 详见」 followed by ids, together with the comma before it
 * (`…采用 URL，见 e14`). Anything else — `e2e`, a bare `e3` in a sentence —
 * is left alone: a wrong rewrite is worse than a leftover id.
 */
const INLINE_REF = new RegExp(
  String.raw`[（(]\s*(${EVIDENCE_ID}(?:\s*[、,，]\s*${EVIDENCE_ID})*)\s*[)）]` +
    String.raw`|[，,、]?\s*(?<![意可常预看遇偏罕少])(?:参见|详见|见)\s*(${EVIDENCE_ID}(?:\s*(?:[、,，]|和|及)\s*${EVIDENCE_ID})*)`,
  "g",
);
const ID_SEPARATOR = /\s*(?:[、,，]|和|及)\s*/;
const SENTENCE_END = /[。；！？;!?]/;
const LEADING_PUNCTUATION = /^[，,、\s]+/;

interface InlineRef {
  start: number;
  end: number;
  /** Ids that name evidence of this answer, resolved. */
  found: string[];
  /** Ids that name nothing. */
  missing: string[];
}

function inlineRefs(text: string, resolve: (id: string) => string | undefined): InlineRef[] {
  const refs: InlineRef[] = [];
  for (const match of text.matchAll(INLINE_REF)) {
    const ids = (match[1] ?? match[2] ?? "").split(ID_SEPARATOR).filter(Boolean);
    const found: string[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const resolved = resolve(id);
      if (resolved === undefined) missing.push(id);
      else if (!found.includes(resolved)) found.push(resolved);
    }
    refs.push({ start: match.index, end: match.index + match[0].length, found, missing });
  }
  return refs;
}

/**
 * An id as the agent wrote it, against this answer's evidence: as is, or —
 * in a group round, whose ids get the group prefix only later — without a
 * `gN.` the agent added itself.
 */
function evidenceResolver(ids: ReadonlySet<string>): (id: string) => string | undefined {
  return (id) => (ids.has(id) ? id : ids.has(id.replace(/^g\d+\./, "")) ? id.replace(/^g\d+\./, "") : undefined);
}

function reportRefs(refs: InlineRef[], path: string, sink: IssueSink, linked: boolean): void {
  for (const ref of refs) {
    if (ref.found.length > 0) {
      sink.repair(
        "V13.inline_ref",
        path,
        linked
          ? `正文里的证据编号 ${ref.found.join("、")} 已转成可点的引用。`
          : `正文里的证据编号 ${ref.found.join("、")} 已删除（这里不能挂引用）。`,
      );
    }
    if (ref.missing.length > 0) {
      sink.repair("V13.inline_ref_dangling", path, `正文里的证据编号 ${ref.missing.join("、")} 不存在，已删除。`);
    }
  }
}

function stripRefs(text: string, refs: InlineRef[]): string {
  let out = "";
  let last = 0;
  for (const ref of refs) {
    out += text.slice(last, ref.start);
    last = ref.end;
  }
  return out + text.slice(last);
}

type Segment = RichText[number];

/**
 * A narrative depth: each written-in id becomes a citation. A segment with
 * no claim of its own turns the sentence before the ids into the claim
 * (first id as `evidenceId`, the rest as `cites`); a segment that already is
 * a claim gets the ids as `cites`.
 */
export function convertRichTextRefs(segments: Segment[], ids: ReadonlySet<string>, path: string, sink: IssueSink): Segment[] {
  const resolve = evidenceResolver(ids);
  const out: Segment[] = [];
  const push = (segment: Segment) => {
    const previous = out[out.length - 1];
    if (segment.text === "" && segment.evidenceId === undefined) return;
    if (previous && previous.evidenceId === undefined && segment.evidenceId === undefined) {
      previous.text += segment.text;
      return;
    }
    out.push(segment);
  };
  segments.forEach((segment, index) => {
    const refs = inlineRefs(segment.text, resolve);
    if (refs.length === 0) {
      push({ ...segment });
      return;
    }
    reportRefs(refs, `${path}[${index}]`, sink, true);
    if (segment.evidenceId !== undefined) {
      const cites = [...new Set([...(segment.cites ?? []), ...refs.flatMap((ref) => ref.found)])].filter((id) => id !== segment.evidenceId);
      push({ ...segment, text: stripRefs(segment.text, refs), ...(cites.length ? { cites } : {}) });
      return;
    }
    let last = 0;
    for (const ref of refs) {
      const before = segment.text.slice(last, ref.start);
      last = ref.end;
      const boundary = lastSentenceEnd(before);
      let head = before.slice(0, boundary + 1);
      let claim = before.slice(boundary + 1);
      const lead = claim.match(LEADING_PUNCTUATION)?.[0] ?? "";
      head += lead;
      claim = claim.slice(lead.length);
      push({ text: head });
      if (ref.found.length === 0) {
        push({ text: claim });
      } else if (claim.trim() === "") {
        // Nothing to underline: the ids cite the claim right before, if there is one.
        push({ text: claim });
        const previous = [...out].reverse().find((candidate) => candidate.evidenceId !== undefined);
        if (previous) {
          previous.cites = [...new Set([...(previous.cites ?? []), ...ref.found])].filter((id) => id !== previous.evidenceId);
        }
      } else {
        const [first, ...rest] = ref.found;
        push({ text: claim, evidenceId: first!, ...(rest.length ? { cites: rest } : {}) });
      }
    }
    push({ text: segment.text.slice(last) });
  });
  return out;
}

function lastSentenceEnd(text: string): number {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (SENTENCE_END.test(text[index]!)) return index;
  }
  return -1;
}

/** A plain text field: the ids are removed; with `evidenceIds`, those that exist join them. */
export function convertTextRefs(
  text: string,
  ids: ReadonlySet<string>,
  path: string,
  sink: IssueSink,
  evidenceIds?: string[],
): string {
  const refs = inlineRefs(text, evidenceResolver(ids));
  if (refs.length === 0) return text;
  reportRefs(refs, path, sink, evidenceIds !== undefined);
  if (evidenceIds) {
    for (const id of refs.flatMap((ref) => ref.found)) {
      if (!evidenceIds.includes(id)) evidenceIds.push(id);
    }
  }
  return stripRefs(text, refs);
}

/** The parts of an answer V13 touches; the raw schema's shape, minus what it does not read. */
export interface InlineRefView {
  batch: { title: string; summary: string };
  intent?: string | undefined;
  splitRationale?: string | undefined;
  evidence: Array<{ id: string }>;
  units: Array<{
    title: string;
    tierReason: string;
    narrative: Record<"facts" | "briefed" | "explained" | "guided", Segment[]>;
    keyLines: Array<{ note: string }>;
    criteria?: { items: Array<{ text: string; detail: string; evidenceIds: string[] }> } | undefined;
    blastRadius: Array<{ title: string; detail: string; evidenceIds: string[] }>;
    conflicts: Array<{ note: string; sides: Array<{ statement: string }> }>;
    suggestion: { items: Array<{ text: string; evidenceIds: string[] }> };
    risks?: Array<{ note: string; evidenceIds: string[] }> | undefined;
    selfAssessment?: { reason: string; evidenceIds: string[] } | undefined;
  }>;
}

/** V13 over a whole answer. Runs before V6 and V6.orphan, so a gap cited only in the text survives. */
export function convertInlineEvidenceRefs(view: InlineRefView, sink: IssueSink): void {
  const ids = new Set(view.evidence.map((item) => item.id));
  const text = (value: string, path: string, evidenceIds?: string[]) => convertTextRefs(value, ids, path, sink, evidenceIds);
  view.batch.title = text(view.batch.title, "batch.title");
  view.batch.summary = text(view.batch.summary, "batch.summary");
  if (view.intent !== undefined) view.intent = text(view.intent, "intent");
  if (view.splitRationale !== undefined) view.splitRationale = text(view.splitRationale, "splitRationale");
  view.units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}]`;
    unit.title = text(unit.title, `${at}.title`);
    unit.tierReason = text(unit.tierReason, `${at}.tierReason`);
    if (unit.selfAssessment) {
      unit.selfAssessment.reason = text(unit.selfAssessment.reason, `${at}.selfAssessment.reason`, unit.selfAssessment.evidenceIds);
    }
    for (const depth of ["facts", "briefed", "explained", "guided"] as const) {
      unit.narrative[depth] = convertRichTextRefs(unit.narrative[depth], ids, `${at}.narrative.${depth}`, sink);
    }
    unit.keyLines.forEach((keyLine, index) => {
      keyLine.note = text(keyLine.note, `${at}.keyLines[${index}].note`);
    });
    unit.criteria?.items.forEach((item, index) => {
      item.text = text(item.text, `${at}.criteria.items[${index}].text`);
      item.detail = text(item.detail, `${at}.criteria.items[${index}].detail`, item.evidenceIds);
    });
    unit.blastRadius.forEach((item, index) => {
      item.title = text(item.title, `${at}.blastRadius[${index}].title`);
      item.detail = text(item.detail, `${at}.blastRadius[${index}].detail`, item.evidenceIds);
    });
    unit.conflicts.forEach((conflict, index) => {
      conflict.note = text(conflict.note, `${at}.conflicts[${index}].note`);
      conflict.sides.forEach((side, sideIndex) => {
        side.statement = text(side.statement, `${at}.conflicts[${index}].sides[${sideIndex}].statement`);
      });
    });
    unit.suggestion.items.forEach((item, index) => {
      item.text = text(item.text, `${at}.suggestion.items[${index}].text`, item.evidenceIds);
    });
    unit.risks?.forEach((risk, index) => {
      risk.note = text(risk.note, `${at}.risks[${index}].note`, risk.evidenceIds);
    });
  });
}

// ---------------------------------------------------------------------------
// V14 Process sentences in the title, summary and intent
// ---------------------------------------------------------------------------

/** Closed list: words that only describe how the view was made, never the change itself. */
const PROCESS_MARKERS = ["差异块", "变更块", "语义单元", "审查视图", "复用前次", "前次审查", "本轮", "批次预算", "未修改文件", "推送", "HEAD"];
const PROCESS_PATTERNS = [/分[为成]\s*[一二三四五六七八九十\d]+\s*(?:轮|组|个单元)/];
/** Below this many characters, what is left of a summary no longer says what changed. */
const MIN_SUMMARY_CHARS = 30;
const TITLE_SUFFIX = /\s*(?:的)?审查视图\s*$/;

function isProcessSentence(sentence: string): boolean {
  return PROCESS_MARKERS.some((marker) => sentence.includes(marker)) || PROCESS_PATTERNS.some((pattern) => pattern.test(sentence));
}

/** `text` without its process sentences, and whether any was removed. */
export function withoutProcessSentences(text: string): { text: string; removed: boolean } {
  const sentences = text.split(/(?<=[。！？；!?;\n])/);
  const kept = sentences.filter((sentence) => !isProcessSentence(sentence));
  return { text: kept.join("").trim(), removed: kept.length !== sentences.length };
}

/**
 * V14 on the finished content: the title loses a trailing 「审查视图」, the
 * summary and the intent lose sentences about how the view was made. A
 * summary left shorter than 30 characters after that is replaced by the
 * review's `changeSummary` (cut to `maxSummary`), when there is one; an intent
 * left empty is dropped.
 */
export function cleanProcessText(
  content: NormalizedReviewView,
  changeSummary: string | undefined,
  maxSummary: number,
): { content: NormalizedReviewView; repairs: ValidationIssue[] } {
  const repairs: ValidationIssue[] = [];
  const batch = { ...content.batch };
  const title = batch.title.replace(TITLE_SUFFIX, "").trim();
  if (title !== batch.title && title !== "") {
    repairs.push({ rule: "V14.title_process", path: "batch.title", message: `标题结尾的「审查视图」已去掉：「${batch.title}」→「${title}」。` });
    batch.title = title;
  }
  const summary = withoutProcessSentences(batch.summary);
  if (summary.removed) {
    const fallback = changeSummary?.trim();
    if ([...summary.text].length < MIN_SUMMARY_CHARS && fallback) {
      batch.summary = [...fallback].length <= maxSummary ? fallback : `${[...fallback].slice(0, maxSummary - 1).join("")}…`;
      repairs.push({ rule: "V14.summary_process", path: "batch.summary", message: "摘要描述的是生成视图的过程，已换成 review 的变更摘要。" });
    } else {
      batch.summary = summary.text;
      repairs.push({ rule: "V14.summary_process", path: "batch.summary", message: "摘要里描述生成过程的句子已删除。" });
    }
  }
  const next: NormalizedReviewView = { ...content, batch };
  if (content.intent !== undefined) {
    const intent = withoutProcessSentences(content.intent);
    if (intent.removed) {
      repairs.push({ rule: "V14.intent_process", path: "intent", message: intent.text ? "意图里描述生成过程的句子已删除。" : "意图只描述了生成过程，已去掉。" });
      if (intent.text) next.intent = intent.text;
      else delete next.intent;
    }
  }
  return { content: next, repairs };
}

// ---------------------------------------------------------------------------
// V15 Unit extras: trace, risks
// ---------------------------------------------------------------------------

export const MAX_UNIT_RISKS = 2;

interface ExtrasEvidence {
  kind: string;
  verification: string;
  anchor?: { hunkId: string } | undefined;
}

export interface ExtrasUnit {
  unitId: string;
  hunkIds: string[];
  trace?: { steps: Array<{ diverges?: boolean | undefined }>; evidenceId: string } | undefined;
  risks?: Array<{ evidenceIds: string[] }> | undefined;
}

/**
 * V15: a trace stays only when its one diverging step is pinned by verified
 * source evidence inside the unit's hunks; a risk only with verified, non-gap
 * evidence, and at most two of them, the agent's first.
 */
export function enforceUnitExtras(units: ExtrasUnit[], evidence: ReadonlyMap<string, ExtrasEvidence>, sink: IssueSink): void {
  units.forEach((unit, unitIndex) => {
    const at = `units[${unitIndex}]`;
    if (unit.trace) {
      const pin = evidence.get(unit.trace.evidenceId);
      const diverging = unit.trace.steps.filter((step) => step.diverges === true).length;
      const reason = unit.trace.steps.length === 0
        ? "没有步骤"
        : diverging !== 1
          ? `应恰好有一步分叉，实际 ${diverging} 步`
          : !pin || pin.kind !== "source" || pin.verification !== "verified"
            ? `锚定证据 ${unit.trace.evidenceId} 不是已核实的 source 证据`
            : !pin.anchor || !unit.hunkIds.includes(pin.anchor.hunkId)
              ? `锚定证据 ${unit.trace.evidenceId} 不在本单元的 hunk 内`
              : undefined;
      if (reason) {
        sink.repair("V15.trace", `${at}.trace`, `单元 ${unit.unitId} 的执行轨迹${reason}，已移除。`);
        delete unit.trace;
      }
    }
    if (unit.risks) {
      const backed = unit.risks.filter((risk, index) => {
        const ok = risk.evidenceIds.some((id) => {
          const item = evidence.get(id);
          return item !== undefined && item.kind !== "gap" && item.verification === "verified";
        });
        if (!ok) sink.repair("V15.risk", `${at}.risks[${index}]`, `单元 ${unit.unitId} 的风险标签没有已核实的证据，已移除。`);
        return ok;
      });
      if (backed.length > MAX_UNIT_RISKS) {
        sink.repair("V15.risk_limit", `${at}.risks`, `单元 ${unit.unitId} 有 ${backed.length} 个风险标签，超过 ${MAX_UNIT_RISKS} 个，只保留前 ${MAX_UNIT_RISKS} 个。`);
      }
      unit.risks = backed.slice(0, MAX_UNIT_RISKS);
      if (unit.risks.length === 0) delete unit.risks;
    }
  });
}

/** V15.rationale: more than three of the agent's units want a split rationale. */
export function checkSplitRationale(content: Pick<NormalizedReviewView, "units" | "splitRationale">): ValidationIssue[] {
  const agentUnits = content.units.filter((unit) => !unit.synthetic).length;
  return agentUnits > 3 && !content.splitRationale?.trim()
    ? [{ rule: "V15.rationale", path: "splitRationale", message: `有 ${agentUnits} 个单元，但没有说明为什么这样拆。` }]
    : [];
}

// ---------------------------------------------------------------------------
// V17 Reading order, role and dependencies
// ---------------------------------------------------------------------------

const ROLE_RANK: Record<UnitRole, number> = { core: 0, wiring: 1, mechanical: 2 };
const TRIVIA_ONLY = new Set(["whitespace", "format", "moved"]);

export interface OrderUnit {
  unitId: string;
  tier: string;
  hunkIds: string[];
  synthetic?: true | undefined;
  role?: UnitRole | undefined;
  dependsOn?: string[] | undefined;
  risks?: unknown[] | undefined;
  suggestion: { verdict: string; findingIndexes: number[] };
  /** §18.12; absent on server-made units. */
  selfAssessment?: { level: string } | undefined;
}

export interface OrderInput {
  units: OrderUnit[];
  readingOrder?: string[] | undefined;
  /** Unit ids of the agent's answer before any rule removed a unit. */
  answeredUnitIds: ReadonlySet<string>;
  /** Trivia of each hunk the units may hold. */
  hunkTrivia: ReadonlyMap<string, string | undefined>;
  /** Whether a finding index is a critical / high issue (V8.finding's test). */
  isSeriousFinding: (index: number) => boolean;
}

function allTrivia(unit: OrderUnit, trivia: ReadonlyMap<string, string | undefined>): boolean {
  return unit.hunkIds.length > 0 && unit.hunkIds.every((hunkId) => TRIVIA_ONLY.has(trivia.get(hunkId) ?? ""));
}

/** The role a server-made unit gets: the generated-files unit is mechanical, the rest core. */
function syntheticRole(unit: OrderUnit): UnitRole {
  return unit.tier === "static" ? "mechanical" : "core";
}

/**
 * V17 after V8 and V15: every unit ends with a role and only valid,
 * backward-pointing dependencies, and the answer with a complete reading
 * order — the agent's units in its order (or, when that is no permutation of
 * them, by role), then the synthetic units, generated files last.
 */
export function enforceReadingOrder(input: OrderInput, sink: IssueSink): string[] {
  const { units } = input;
  const ids = new Set(units.map((unit) => unit.unitId));

  units.forEach((unit, index) => {
    const at = `units[${index}]`;
    if (unit.synthetic) {
      unit.role = syntheticRole(unit);
      return;
    }
    const trivia = allTrivia(unit, input.hunkTrivia);
    if (unit.role === undefined) {
      unit.role = trivia ? "mechanical" : "core";
      sink.repair("V17.role", `${at}.role`, `单元 ${unit.unitId} 没有给出 role，已按改动内容设为 ${unit.role}。`);
    } else if (trivia && unit.role !== "mechanical") {
      sink.repair("V17.mechanical", `${at}.role`, `单元 ${unit.unitId} 的改动全是仅缩进 / 仅格式 / 移动，role ${unit.role} 已改为 mechanical。`);
      unit.role = "mechanical";
    }
    if (unit.role === "mechanical") {
      // §18.12.4: the self-assessment replaces the tier here; every new agent unit is `human`.
      const unsure = unit.selfAssessment ? unit.selfAssessment.level !== "clean" : unit.tier === "human" || unit.tier === "suggested";
      const reason = unsure
        ? unit.selfAssessment ? `自评是 ${unit.selfAssessment.level}` : `档位是 ${unit.tier}`
        : unit.suggestion.verdict !== "approve"
          ? `结论是 ${unit.suggestion.verdict}`
          : unit.suggestion.findingIndexes.some(input.isSeriousFinding)
            ? "关联了 critical / high 级别的问题"
            : (unit.risks?.length ?? 0) > 0
              ? "有风险标签"
              : undefined;
      if (reason) {
        sink.repair("V17.not_mechanical", `${at}.role`, `单元 ${unit.unitId} ${reason}，需要人看，不能默认收起，role mechanical 已改为 wiring。`);
        unit.role = "wiring";
      }
    }
    if (unit.dependsOn) {
      unit.dependsOn = [...new Set(unit.dependsOn)].filter((id) => {
        if (id !== unit.unitId && ids.has(id)) return true;
        sink.repair("V17.deps", `${at}.dependsOn`, id === unit.unitId ? `单元 ${unit.unitId} 依赖了自己，已移除。` : `单元 ${unit.unitId} 依赖的单元 ${id} 不存在，已移除。`);
        return false;
      });
    }
  });

  const agentUnits = units.filter((unit) => !unit.synthetic);
  const agentIds = agentUnits.map((unit) => unit.unitId);
  // Units V2 removed are not the agent's fault: they just leave the order. Synthetic units are placed below.
  const syntheticIds = new Set(units.filter((unit) => unit.synthetic).map((unit) => unit.unitId));
  const given = input.readingOrder?.filter((id) => !syntheticIds.has(id) && (ids.has(id) || !input.answeredUnitIds.has(id)));
  let order: string[];
  if (given && given.length === agentIds.length && new Set(given).size === given.length && given.every((id) => agentIds.includes(id))) {
    order = given;
  } else {
    order = [...agentUnits]
      .map((unit, position) => ({ unit, position }))
      .sort((left, right) => ROLE_RANK[left.unit.role!] - ROLE_RANK[right.unit.role!] || left.position - right.position)
      .map(({ unit }) => unit.unitId);
    sink.repair(
      "V17.order",
      "readingOrder",
      input.readingOrder === undefined
        ? "没有给出阅读顺序，已按 role（core → wiring → mechanical）排列。"
        : "阅读顺序不是全部单元的一个排列（有重复、缺失或不存在的单元），已按 role（core → wiring → mechanical）排列。",
    );
  }

  const position = new Map(order.map((id, index) => [id, index]));
  agentUnits.forEach((unit) => {
    if (!unit.dependsOn) return;
    const at = `units[${units.indexOf(unit)}].dependsOn`;
    unit.dependsOn = unit.dependsOn.filter((id) => {
      // A dependency on a synthetic unit has no position: it always reads after.
      const ok = (position.get(id) ?? Number.POSITIVE_INFINITY) < position.get(unit.unitId)!;
      if (!ok) sink.repair("V17.cycle", at, `单元 ${unit.unitId} 依赖的 ${id} 在阅读顺序上排在它后面，这条依赖已移除，避免成环。`);
      return ok;
    });
    if (unit.dependsOn.length === 0) delete unit.dependsOn;
  });

  const synthetic = units.filter((unit) => unit.synthetic);
  return [
    ...order,
    ...synthetic.filter((unit) => unit.tier !== "static").map((unit) => unit.unitId),
    ...synthetic.filter((unit) => unit.tier === "static").map((unit) => unit.unitId),
  ];
}

/** Hunk id → trivia of every hunk in the snapshot. */
export function hunkTriviaOf(diff: DiffSnapshot): Map<string, string | undefined> {
  return new Map(diff.files.flatMap((file) => file.hunks.map((hunk) => [hunk.hunkId, hunk.trivia] as const)));
}

// ---------------------------------------------------------------------------
// §15.2.4 Coverage
// ---------------------------------------------------------------------------

function unassignedReason(file: DiffFile): ReviewViewCoverage["unassignedFiles"][number]["reason"] {
  if (file.binary) return "binary";
  if (file.change === "renamed") return "renamed";
  if (file.change === "modified") return "mode";
  return "no_hunks";
}

/** What no unit covers: hunkless files outside every `fileIds`, and the cut tails of truncated files. */
export function reviewViewCoverage(units: NormalizedUnit[], diff: DiffSnapshot): ReviewViewCoverage {
  const assignedFiles = new Set(units.flatMap((unit) => unit.fileIds ?? []));
  const ownerByHunk = new Map(units.flatMap((unit) => unit.hunkIds.map((hunkId) => [hunkId, unit.unitId] as const)));
  const code = diff.files.filter((file) => !file.generated);
  return {
    unassignedFiles: code
      .filter((file) => file.hunks.length === 0 && !assignedFiles.has(file.fileId))
      .map((file) => ({ fileId: file.fileId, path: file.newPath ?? file.oldPath ?? file.fileId, reason: unassignedReason(file) })),
    truncatedFiles: code.filter((file) => file.truncated).map((file) => {
      const shown = file.hunks.reduce((sum, hunk) => sum + hunkLines(hunk).filter((line) => line.kind !== "context").length, 0);
      return {
        fileId: file.fileId,
        path: file.newPath ?? file.oldPath ?? file.fileId,
        omittedLines: Math.max(0, file.additions + file.deletions - shown),
        unitIds: [...new Set(file.hunks.map((hunk) => ownerByHunk.get(hunk.hunkId)).filter((id): id is string => id !== undefined))],
      };
    }),
  };
}

/** V2.truncated: one warning per truncated file whose cut tail no unit can hold. */
export function truncationWarnings(coverage: ReviewViewCoverage): ValidationIssue[] {
  return coverage.truncatedFiles.map((file) => ({
    rule: "V2.truncated",
    path: `files.${file.fileId}`,
    message: `${file.path} 被截断，另有 ${file.omittedLines} 行改动不在视图里，不计入 V2 的比例。`,
  }));
}

/**
 * Fills in what a stored or merged view may lack: roles (V17's inference and
 * its mechanical → wiring check, without repairs) and a complete reading
 * order. A view whose order already names every unit once keeps that order.
 * Findings are not at hand on this path, so a serious finding alone does not
 * lift a role here (V17 did at normalization).
 */
export function withReadingOrder(content: NormalizedReviewView, diff: DiffSnapshot | undefined): NormalizedReviewView {
  const ids = content.units.map((unit) => unit.unitId);
  const complete = content.readingOrder !== undefined &&
    content.readingOrder.length === ids.length &&
    new Set(content.readingOrder).size === ids.length &&
    content.readingOrder.every((id) => ids.includes(id));
  const units = content.units.map((unit) => ({ ...unit }));
  const silent: IssueSink = { repair: () => undefined, warn: () => undefined };
  const order = enforceReadingOrder({
    units,
    readingOrder: content.readingOrder,
    answeredUnitIds: new Set(ids),
    hunkTrivia: diff ? hunkTriviaOf(diff) : new Map<string, string | undefined>(),
    isSeriousFinding: () => false,
  }, silent);
  return { ...content, units, readingOrder: complete ? content.readingOrder! : order };
}

/** The read path's fill-in for views stored before §15: reading order and roles, and the coverage computed from the snapshot. */
export function withReadabilityDefaults(content: NormalizedReviewView, diff: DiffSnapshot | undefined): NormalizedReviewView {
  const ordered = withReadingOrder(content, diff);
  return ordered.coverage || !diff ? ordered : { ...ordered, coverage: reviewViewCoverage(ordered.units, diff) };
}
