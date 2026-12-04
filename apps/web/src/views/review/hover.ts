/**
 * §18.8 hover types and new diagnostics: the pure side of the page.
 *
 *   - which state the summary is in and what the toolbar / notice say;
 *   - one line's text split into the runs the row draws on top of its syntax
 *     colours (inline-diff marks, hover tokens, diagnostic squiggles);
 *   - where「跳到定义」goes, in the appendix's four forms;
 *   - the overview's「本次新增 N 个编译问题」list.
 *
 * Token and diagnostic columns are 1-based UTF-16 offsets of the new-side
 * line (`ReviewViewHoverToken`), the same unit as `String#slice`.
 */

import type {
  DiffFile,
  DiffHunk,
  NormalizedUnit,
  ReviewViewHoverDef,
  ReviewViewHoverDiagnostic,
  ReviewViewHoverDiagnosticRef,
  ReviewViewHoverFile,
  ReviewViewHoverRef,
  ReviewViewHoverSummary,
  ReviewViewHoverSymbol,
  ReviewViewHoverToken,
  ReviewViewStatus,
} from "@ci-agent/shared";

import { blobUrl } from "./model.ts";
import type { SyntaxKind, SyntaxSpan } from "./syntax.ts";

export const EMPTY_HOVER_FILE: ReviewViewHoverFile = { tokens: [], diagnostics: [] };

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Underlines, cards and diagnostic bars are drawn only for a final index with something in it. */
export function hoverActive(summary: ReviewViewHoverSummary | null | undefined): boolean {
  return summary?.status === "ready" || summary?.status === "partial";
}

/**
 * The summary the page draws from (`applied`), given the latest fetch. A
 * pending index that turns final is held back until the reader asks for it
 * (「类型信息已就绪 · 刷新」), so diagnostic bars never push the code they are
 * reading; anything else is taken as it comes.
 */
export function reconcileHover(applied: ReviewViewHoverSummary | undefined, latest: ReviewViewHoverSummary | undefined): ReviewViewHoverSummary | undefined {
  if (!latest) return applied;
  if (applied?.status === "pending" && latest.status !== "pending") return applied;
  if (applied && applied.status !== "pending") return applied;
  return latest;
}

/** The applied summary goes from pending (or none) to a final index: cached file responses predate their slices. */
export function hoverTurnedFinal(previous: ReviewViewHoverSummary | undefined, next: ReviewViewHoverSummary | undefined): boolean {
  return Boolean(next && next.status !== "pending" && (!previous || previous.status === "pending"));
}

/** §18.8.5: a pending index may be a backfill of minutes; the page does not poll for it. */
export const HOVER_PENDING_TEXT = "类型信息生成中，稍后刷新页面即可查看";

export type HoverToolbarState = { kind: "pending" } | { kind: "refresh"; unavailable?: true } | null;

/**
 * §18.8.3: hover types and new diagnostics serve only the current view of an
 * open MR. SUPERSEDED / CLOSED views keep none, and neither does one whose
 * newer view is READY (`hasNewer`). A newer view still generating, failed or
 * skipped leaves this one current.
 */
export function isHistoricalView(view: { status: ReviewViewStatus; hasNewer: boolean }): boolean {
  return view.status === "SUPERSEDED" || view.status === "CLOSED" || view.hasNewer;
}

/** The index a view may show: none at all for a historical one, whatever the response or the page still holds. */
export function currentHover(
  view: { status: ReviewViewStatus; hasNewer: boolean },
  summary: ReviewViewHoverSummary | undefined,
): ReviewViewHoverSummary | undefined {
  return isHistoricalView(view) ? undefined : summary;
}

/** The quiet line a historical view shows where the type notice would be. */
export const HISTORICAL_HOVER_TEXT = "历史版本不提供类型信息";

/** Whether a historical view says 「历史版本不提供类型信息」: only when its diff has a file types would cover. */
export function showsHistoricalHoverLine(
  view: { status: ReviewViewStatus; hasNewer: boolean },
  files: Array<Pick<DiffFile, "newPath">>,
): boolean {
  return isHistoricalView(view) && files.some((file) => file.newPath !== null && hoverLanguage(file.newPath) !== null);
}

export function hoverToolbarState(applied: ReviewViewHoverSummary | undefined, latest: ReviewViewHoverSummary | undefined): HoverToolbarState {
  if (applied?.status !== "pending") return null;
  if (!latest || latest.status === "pending") return { kind: "pending" };
  return { kind: "refresh", ...(latest.status === "unavailable" ? { unavailable: true } : {}) };
}

/**
 * §18.8.17 the unchanged lines' own line beside the type notice: only when
 * the diff lines have types (ready / partial) and the unchanged lines are not complete.
 */
export function fullFileNotice(summary: ReviewViewHoverSummary | undefined): { kind: "partial" | "unavailable"; text: string } | null {
  if (!hoverActive(summary) || !summary?.fullFile || summary.fullFile.status === "ready") return null;
  const { status, reason } = summary.fullFile;
  const label = status === "partial" ? "未改动行的类型信息部分可用" : "未改动行没有类型信息";
  return { kind: status, text: reason ? `${label}：${reason}` : label };
}

/**
 * §18.8.15 the deleted lines' own line beside the type notice: only when the
 * new side has types (ready / partial) and the old side is not complete.
 */
export function oldSideNotice(summary: ReviewViewHoverSummary | undefined): { kind: "partial" | "unavailable"; text: string } | null {
  if (!hoverActive(summary) || !summary?.oldSide || summary.oldSide.status === "ready") return null;
  const { status, reason } = summary.oldSide;
  const label = status === "partial" ? "删除行的类型信息部分可用" : "删除行没有类型信息";
  return { kind: status, text: reason ? `${label}：${reason}` : label };
}

export interface HoverNotice {
  kind: "unavailable" | "partial";
  /** 「类型信息不可用：依赖安装失败」 */
  text: string;
  /** The reason in full when the summary line had to cut it; otherwise absent. */
  detail?: string;
  /** partial: the files without types, with why. */
  files: Array<{ path: string; reason: string }>;
}

const NOTICE_REASON_MAX = 60;
/** Reasons read「类别：细节」(依赖安装失败：pnpm install …); a long one is summarized by its category. */
const CATEGORY = /^([^：:\n]{2,20})[：:]/;

/** The low-key line under the diff toolbar; null when the index is ready, pending or absent. */
export function hoverNotice(summary: ReviewViewHoverSummary | undefined): HoverNotice | null {
  if (!summary || (summary.status !== "unavailable" && summary.status !== "partial")) return null;
  const reason = (summary.reason ?? "").trim();
  const firstLine = reason.split("\n")[0] ?? "";
  const category = CATEGORY.exec(firstLine)?.[1];
  const short =
    firstLine.length <= NOTICE_REASON_MAX ? firstLine : category ? category : `${firstLine.slice(0, NOTICE_REASON_MAX - 1)}…`;
  const cut = short !== reason;
  const label = summary.status === "unavailable" ? "类型信息不可用" : "类型信息部分可用";
  const fallback = summary.status === "unavailable" ? "原因未知" : `${summary.unindexedFiles.length} 个文件没有类型信息`;
  return {
    kind: summary.status,
    text: `${label}：${short || fallback}`,
    ...(cut ? { detail: reason } : {}),
    files: summary.status === "partial" ? summary.unindexedFiles.map((file) => ({ path: file.path, reason: file.reason })) : [],
  };
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

/** The `source` key of a path: `ts` for TS / JS, `vue`, `go`; null for anything else. */
export function hoverLanguage(path: string): "ts" | "vue" | "go" | null {
  const lower = path.toLowerCase();
  if (/\.vue$/.test(lower)) return "vue";
  if (/\.go$/.test(lower)) return "go";
  if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(lower)) return "ts";
  return null;
}

/**
 * 「typescript @ 16a8857」, with「typescript 5.9.3」for its tooltip; null without a source for the path.
 * §18.8.15: a deleted line's card names the base commit (`sha`) it was computed on.
 */
export function sourceLabel(summary: Pick<ReviewViewHoverSummary, "source" | "headSha">, path: string, sha = summary.headSha): { label: string; full: string } | null {
  const language = hoverLanguage(path);
  const source = (language ? summary.source[language] : undefined) ?? (language === "vue" ? summary.source.ts : undefined) ?? Object.values(summary.source)[0];
  if (!source) return null;
  return { label: `${source.tool} @ ${sha.slice(0, 7)}`, full: `${source.tool} ${source.version}` };
}

/** Grammar id for a card's signature: quickinfo is TS for `.ts` and `.vue` alike. */
export function signatureLanguage(path: string): string {
  return hoverLanguage(path) === "go" ? "go" : "typescript";
}

/** A doc sentence with its `code` spans, as the card draws them. */
export function docParts(doc: string): Array<{ text: string; code: boolean }> {
  return doc
    .split(/(`[^`]+`)/)
    .filter((part) => part.length > 0)
    .map((part) => (part.startsWith("`") && part.endsWith("`") && part.length > 1 ? { text: part.slice(1, -1), code: true } : { text: part, code: false }));
}

// ---------------------------------------------------------------------------
// Per line
// ---------------------------------------------------------------------------

export interface IndexedToken {
  token: ReviewViewHoverToken;
  index: number;
}

/** Tokens by new-side line (§18.8.15 `old`: the deleted lines' tokens by old-side line), each line's sorted by column. */
export function tokensByLine(file: ReviewViewHoverFile | null | undefined, side: "new" | "old" = "new"): Map<number, IndexedToken[]> {
  const map = new Map<number, IndexedToken[]>();
  ((side === "old" ? file?.oldTokens : file?.tokens) ?? []).forEach((token, index) => {
    const list = map.get(token.line) ?? [];
    list.push({ token, index });
    map.set(token.line, list);
  });
  for (const list of map.values()) list.sort((left, right) => left.token.col - right.token.col);
  return map;
}

/** Diagnostics by new-side line, errors before warnings. */
export function diagnosticsByLine(file: ReviewViewHoverFile | null | undefined): Map<number, ReviewViewHoverDiagnostic[]> {
  const map = new Map<number, ReviewViewHoverDiagnostic[]>();
  for (const diagnostic of file?.diagnostics ?? []) {
    const list = map.get(diagnostic.line) ?? [];
    list.push(diagnostic);
    map.set(diagnostic.line, list);
  }
  for (const list of map.values()) list.sort((left, right) => (left.severity === right.severity ? 0 : left.severity === "error" ? -1 : 1));
  return map;
}

/** `[start, end)` of the line; the row draws its syntax colours inside it (`HighlightedLine`). */
export interface Piece {
  start: number;
  end: number;
  text: string;
  changed: boolean;
  /** Squiggle on a run outside any token; inside a token the token carries it. */
  diagnostic?: "error" | "warning";
}

export interface Run {
  /** Index into the file's `tokens`, when the run is an identifier with hover information. */
  token?: number;
  /**
   * §18.8.4 loading card: an identifier-looking word while the file's types are
   * not here yet (`[start, end)` of the line); it opens a loading card.
   */
  probe?: { start: number; end: number };
  diagnostic?: "error" | "warning";
  pieces: Piece[];
}

export interface LineLayers {
  /** Inline-diff changed ranges, `[start, end)`. */
  changed?: ReadonlyArray<readonly [number, number]>;
  tokens?: readonly IndexedToken[];
  diagnostics?: readonly ReviewViewHoverDiagnostic[];
  /** §18.8.4 identifier-looking words, `[start, end)`, while types are loading (`probeRanges`). Real tokens win over them. */
  probes?: ReadonlyArray<readonly [number, number]>;
}

/** Inline-diff segments as `[start, end)` ranges of the changed ones. */
export function changedRanges(segments: ReadonlyArray<{ text: string; changed: boolean }>): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let position = 0;
  for (const segment of segments) {
    const start = position;
    position += segment.text.length;
    if (segment.changed && segment.text.length > 0) ranges.push([start, position]);
  }
  return ranges;
}

interface Span<T> {
  start: number;
  end: number;
  value: T;
}

function clip<T>(spans: ReadonlyArray<Span<T>>, from: number, to: number): Array<Span<T>> {
  return spans
    .map((span) => ({ ...span, start: Math.max(span.start, from), end: Math.min(span.end, to) }))
    .filter((span) => span.end > span.start);
}

/** Drops spans that overlap an earlier one (sorted by start). */
function disjoint<T>(spans: Array<Span<T>>): Array<Span<T>> {
  const sorted = [...spans].sort((left, right) => left.start - right.start || right.end - left.end);
  const kept: Array<Span<T>> = [];
  for (const span of sorted) {
    if (kept.length > 0 && span.start < kept[kept.length - 1]!.end) continue;
    kept.push(span);
  }
  return kept;
}

function at<T>(spans: ReadonlyArray<Span<T>>, position: number): T | undefined {
  for (const span of spans) {
    if (span.start <= position && position < span.end) return span.value;
  }
  return undefined;
}

/**
 * `text.slice(from)` as runs: every boundary of every layer cuts a piece; a
 * hover token's pieces are kept together in one run so the row can wrap them
 * in one underlined, focusable element. Overlapping tokens keep the first.
 * A diagnostic without `col` or `len` draws no squiggle (its bar still shows).
 */
export function lineRuns(text: string, layers: LineLayers, from = 0): Run[] {
  const end = text.length;
  if (from >= end) return [];
  const changed = clip<true>((layers.changed ?? []).map(([start, stop]) => ({ start, end: stop, value: true as const })), from, end);
  const tokens = disjoint(clip<number>((layers.tokens ?? []).map(({ token, index }) => ({ start: token.col - 1, end: token.col - 1 + token.len, value: index })), from, end));
  const squiggles = clip<"error" | "warning">(
    (layers.diagnostics ?? [])
      .filter((diagnostic) => diagnostic.col !== undefined && diagnostic.len !== undefined && diagnostic.len > 0)
      .map((diagnostic) => ({ start: diagnostic.col! - 1, end: diagnostic.col! - 1 + diagnostic.len!, value: diagnostic.severity }))
      .sort((left, right) => (left.value === right.value ? 0 : left.value === "error" ? -1 : 1)),
    from,
    end,
  );
  const probes = disjoint(clip<number>((layers.probes ?? []).map(([start, stop]) => ({ start, end: stop, value: start })), from, end)).filter(
    (probe) => !tokens.some((span) => span.start < probe.end && probe.start < span.end),
  );
  const cuts = new Set<number>([from, end]);
  for (const span of [...changed, ...tokens, ...squiggles, ...probes]) {
    cuts.add(span.start);
    cuts.add(span.end);
  }
  const points = [...cuts].sort((left, right) => left - right);
  const runs: Run[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i]!;
    const stop = points[i + 1]!;
    const token = at(tokens, start);
    const squiggle = at(squiggles, start);
    const piece: Piece = { start, end: stop, text: text.slice(start, stop), changed: at(changed, start) === true };
    const last = runs[runs.length - 1];
    if (token !== undefined) {
      if (last && last.token === token) {
        last.pieces.push(piece);
        if (squiggle && last.diagnostic !== "error") last.diagnostic = squiggle;
      } else {
        runs.push({ token, ...(squiggle ? { diagnostic: squiggle } : {}), pieces: [piece] });
      }
      continue;
    }
    if (squiggle) piece.diagnostic = squiggle;
    const probe = probes.find((span) => span.start <= start && start < span.end);
    if (probe) {
      if (last?.probe && last.probe.start === probe.start) last.pieces.push(piece);
      else runs.push({ probe: { start: probe.start, end: probe.end }, pieces: [piece] });
      continue;
    }
    if (last && last.token === undefined && !last.probe) last.pieces.push(piece);
    else runs.push({ pieces: [piece] });
  }
  return runs;
}

// ---------------------------------------------------------------------------
// §18.8.4 loading cards
// ---------------------------------------------------------------------------

/**
 * Which sides of a file hang identifier-looking words on a loading card:
 * (a) the index is pending — any TS / Vue / Go file, deleted lines too;
 * (b) the index is final and has something for the file, but its slice is
 * not here yet — the new side, and the deleted lines unless `oldSide` is
 * absent or unavailable. Nothing once the slice is here, for an unavailable
 * index, or without one (a historical view's summary is already undefined).
 */
export function probeSides(
  summary: ReviewViewHoverSummary | undefined,
  file: Pick<DiffFile, "fileId" | "newPath" | "oldPath">,
  slice: ReviewViewHoverFile | undefined,
): { new: boolean; old: boolean } {
  const none = { new: false, old: false };
  if (!summary || slice) return none;
  const language = hoverLanguage(file.newPath ?? file.oldPath ?? "");
  if (!language) return none;
  if (summary.status === "pending") return { new: true, old: true };
  if (!hoverActive(summary) || !summary.indexedFileIds.includes(file.fileId)) return none;
  return { new: true, old: summary.oldSide !== undefined && summary.oldSide.status !== "unavailable" };
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
/** Kinds that are never an identifier with a type; `type`, `function`, `constant` and plain text may be. */
const NOT_IDENTIFIER = new Set<SyntaxKind>(["keyword", "string", "comment", "punctuation", "tag", "attribute", "plain-keyword", "plain-comment"]);
/** Also the fallback until the syntax colours are here (or for a file too big to colour). */
const KEYWORDS = new Set(
  (
    "abstract any as async await boolean break case catch chan class const continue debugger declare default defer delete do else enum export extends " +
    "fallthrough false finally for from func function get go goto if implements import in infer instanceof interface is keyof let map module namespace never " +
    "new null number object of package private protected public range readonly require return satisfies select set static string struct super switch symbol " +
    "this throw true try type typeof undefined unique unknown var void while with yield nil iota"
  ).split(" "),
);

/**
 * §18.8.4 the words of a line that open a loading card, `[start, end)`:
 * identifier-shaped, not a keyword (by a list, and by the colours), not
 * coloured as a string, comment, punctuation, tag or attribute, and not a
 * number's tail. Only a guess at what will have a type: the real
 * tokens replace them once the slice is here.
 */
export function probeRanges(text: string, spans: readonly SyntaxSpan[] | null | undefined): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const match of text.matchAll(IDENTIFIER)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    // `0x1f`, `1e5`: the tail of a number literal.
    if (start > 0 && /[0-9]/.test(text[start - 1]!)) continue;
    if (KEYWORDS.has(match[0])) continue;
    const kind = spans?.find((span) => span.start <= start && start < span.end)?.kind;
    if (kind && NOT_IDENTIFIER.has(kind)) continue;
    ranges.push([start, end]);
  }
  return ranges;
}

/** Where a loading card was opened: file, side, line (that side's numbering) and the word's 1-based column. */
export interface ProbeAddress {
  fileId: string;
  side: "new" | "old";
  line: number;
  col: number;
  /** §18.8.17 on an expanded unchanged line (new side), outside every hunk. */
  gap?: true;
}

/**
 * `data-probe` of a loading word: `fileId#n12:5` (new side line 12, column 5), `fileId#o…` on a deleted line,
 * §18.8.17 `fileId#g…` on an expanded unchanged line (new side).
 */
export function probeAddress(fileId: string, side: "new" | "old", line: number, col: number, gap = false): string {
  return `${fileId}#${side === "old" ? "o" : gap ? "g" : "n"}${line}:${col}`;
}

export function parseProbe(address: string | undefined): ProbeAddress | null {
  if (!address) return null;
  const at = address.lastIndexOf("#");
  const match = /^([nog])(\d+):(\d+)$/.exec(address.slice(at + 1));
  if (at <= 0 || !match) return null;
  const probe: ProbeAddress = { fileId: address.slice(0, at), side: match[1] === "o" ? "old" : "new", line: Number(match[2]), col: Number(match[3]) };
  return match[1] === "g" ? { ...probe, gap: true } : probe;
}

/**
 * §18.8.4 whether a loading card's file is still growing where its word is:
 * any pending file, except that §18.8.17 a file whose diff lines are final
 * (`hoverPendingUnchanged`) grows only on its expanded unchanged lines.
 */
export function probeFilePending(
  hover: { partial: ReadonlySet<string>; unchangedPending: ReadonlySet<string> },
  probe: Pick<ProbeAddress, "fileId" | "gap">,
): boolean {
  return hover.partial.has(probe.fileId) && (probe.gap === true || !hover.unchangedPending.has(probe.fileId));
}

/** The token (index into that side's list) covering the probed word's column, once the slice is here. */
export function probeToken(slice: ReviewViewHoverFile, probe: Pick<ProbeAddress, "side" | "line" | "col">): number | undefined {
  const list = (probe.side === "old" ? slice.oldTokens : slice.tokens) ?? [];
  const index = list.findIndex((token) => token.line === probe.line && token.col <= probe.col && probe.col < token.col + token.len);
  return index >= 0 ? index : undefined;
}

export type ProbeCardState =
  /** (a) the index is still being computed */
  | { kind: "generating" }
  /** (b) the file's slice is on its way */
  | { kind: "loading" }
  | { kind: "error"; message: string }
  /** the slice is here: the card moves to the real token, or closes when the word has none */
  | { kind: "settled" }
  /** nothing will come (no index, unavailable): close */
  | { kind: "none" };

/**
 * What a loading card shows for its file. While the index is pending, a
 * server writing per file may already have this file's slice: final
 * (`filePending` false) it settles the card like a final index would; partly
 * written, the card keeps「生成中」unless the word's token is already in it.
 */
export function probeCardState(
  summary: ReviewViewHoverSummary | undefined,
  fileId: string,
  slice: ReviewViewHoverFile | undefined,
  error: string | undefined,
  filePending = false,
): ProbeCardState {
  if (!summary) return { kind: "none" };
  if (summary.status === "pending") return slice && !filePending ? { kind: "settled" } : { kind: "generating" };
  if (!hoverActive(summary) || !summary.indexedFileIds.includes(fileId)) return { kind: "none" };
  if (slice) return { kind: "settled" };
  return error !== undefined ? { kind: "error", message: error } : { kind: "loading" };
}

/**
 * While a「生成中」card is open the page reads the hovered file and the view
 * again after each of these delays, the last one repeating (§18.8.5's one
 * exception to not polling).
 */
export const PROBE_POLL_MS = [5_000, 7_500, 10_000] as const;

/** The delay before the `attempt`-th re-read (0-based). */
export function probePollDelay(attempt: number): number {
  return PROBE_POLL_MS[Math.min(attempt, PROBE_POLL_MS.length - 1)]!;
}

/**
 * A loading card is open: the reader is waiting for types, so a final index
 * the page is holding back (「类型信息已就绪 · 刷新」) is applied as if they had
 * pressed 刷新. Returns the summary to apply, or null to keep what is applied.
 */
export function probeApplies(applied: ReviewViewHoverSummary | undefined, latest: ReviewViewHoverSummary | undefined): ReviewViewHoverSummary | null {
  return applied?.status === "pending" && latest && latest.status !== "pending" ? latest : null;
}

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

export type DefinitionTarget =
  | { kind: "here" }
  | { kind: "external"; name: string }
  /** In a hunk of this diff; `unitId` when another (real) unit owns that hunk. */
  | { kind: "diff"; fileId: string; hunkId: string; line: number; path: string; unitId?: string; side?: "old" }
  | { kind: "gitlab"; url: string; path: string; line: number }
  /** §18.8.14 in a file of this diff, on a line no hunk shows: 「展开到此处」 (§18.9), GitLab as the fallback. */
  | { kind: "gap"; fileId: string; path: string; line: number; url: string };

/** The hunk of `file` whose new side shows `line`. */
export function hunkCoveringLine(file: Pick<DiffFile, "hunks">, line: number): DiffHunk | undefined {
  return file.hunks.find((hunk) => line >= hunk.newStart && line < hunk.newStart + Math.max(hunk.newLines, 1) && hunk.newLines > 0);
}

/** §18.8.15 the hunk of `file` whose old side shows `line`. */
export function hunkCoveringOldLine(file: Pick<DiffFile, "hunks">, line: number): DiffHunk | undefined {
  return file.hunks.find((hunk) => line >= hunk.oldStart && line < hunk.oldStart + Math.max(hunk.oldLines, 1) && hunk.oldLines > 0);
}

export interface DefinitionContext {
  /** Where the hovered identifier is. */
  fileId: string;
  line: number;
  /** §18.8.15 `old`: the identifier is on a deleted line, `line` an old-side line. */
  side?: "new" | "old";
  /** GitLab links of a `side: "base"` def go to this commit. */
  baseSha?: string;
  /** The unit owning the hovered identifier's hunk, if any. */
  ownerUnitId?: string;
  files: ReadonlyArray<Pick<DiffFile, "fileId" | "hunks">>;
  unitByHunkId: ReadonlyMap<string, Pick<NormalizedUnit, "unitId" | "placeholder">>;
  projectUrl: string;
  headSha: string;
}

/**
 * The appendix's four forms: here / in the diff (a unit, or file:line) / GitLab
 * at `headSha` / a dependency. §18.8.14: a def in a diff file whose line no
 * hunk shows is `gap` (expand the unchanged lines to it), no longer GitLab.
 */
export function definitionTarget(def: ReviewViewHoverDef | undefined, context: DefinitionContext): DefinitionTarget | null {
  if (!def) return null;
  if (def.external) return { kind: "external", name: def.external };
  // §18.8.15: a base def is on `baseSha` — the old side of a hunk, or GitLab at the base commit.
  const base = def.side === "base";
  const sameSide = base === (context.side === "old");
  if (sameSide && def.fileId === context.fileId && def.line === context.line) return { kind: "here" };
  if (def.fileId) {
    const file = context.files.find((candidate) => candidate.fileId === def.fileId);
    const hunk = file ? (base ? hunkCoveringOldLine(file, def.line) : hunkCoveringLine(file, def.line)) : undefined;
    if (hunk) {
      const owner = context.unitByHunkId.get(hunk.hunkId);
      const otherUnit = owner && !owner.placeholder && owner.unitId !== context.ownerUnitId ? owner.unitId : undefined;
      return {
        kind: "diff",
        fileId: def.fileId,
        hunkId: hunk.hunkId,
        line: def.line,
        path: def.path,
        ...(otherUnit ? { unitId: otherUnit } : {}),
        ...(base ? { side: "old" as const } : {}),
      };
    }
    // 「展开到此处」 opens new-side gaps only: a base def outside every hunk goes to GitLab at baseSha.
    if (!base && file && context.projectUrl && def.path) {
      return { kind: "gap", fileId: def.fileId, path: def.path, line: def.line, url: blobUrl(context.projectUrl, context.headSha, def.path, def.line) };
    }
  }
  const sha = base ? context.baseSha : context.headSha;
  if (!context.projectUrl || !def.path || !sha) return null;
  return { kind: "gitlab", url: blobUrl(context.projectUrl, sha, def.path, def.line), path: def.path, line: def.line };
}

export function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

export interface OverviewDiagnosticFile {
  fileId: string;
  path: string;
  items: Array<{ diagnostic: ReviewViewHoverDiagnosticRef; hunkId: string | null; unitId: string | null; firstLine: string }>;
}

/** 「本次新增 N 个编译问题」expanded: in-diff diagnostics by file, each with the hunk it jumps to. */
export function overviewDiagnostics(
  summary: Pick<ReviewViewHoverSummary, "diagnostics">,
  files: ReadonlyArray<Pick<DiffFile, "fileId" | "hunks">>,
  unitByHunkId: ReadonlyMap<string, Pick<NormalizedUnit, "unitId" | "placeholder">>,
): OverviewDiagnosticFile[] {
  const groups: OverviewDiagnosticFile[] = [];
  for (const diagnostic of summary.diagnostics) {
    let group = groups.find((candidate) => candidate.fileId === diagnostic.fileId);
    if (!group) {
      group = { fileId: diagnostic.fileId, path: diagnostic.path, items: [] };
      groups.push(group);
    }
    const file = files.find((candidate) => candidate.fileId === diagnostic.fileId);
    const hunk = file ? hunkCoveringLine(file, diagnostic.line) : undefined;
    const owner = hunk ? unitByHunkId.get(hunk.hunkId) : undefined;
    group.items.push({
      diagnostic,
      hunkId: hunk?.hunkId ?? null,
      unitId: owner && !owner.placeholder ? owner.unitId : null,
      firstLine: diagnostic.message.split("\n")[0] ?? "",
    });
  }
  return groups;
}

export function diagnosticLabel(diagnostic: Pick<ReviewViewHoverDiagnostic, "source" | "code">): string {
  return diagnostic.code ? `${diagnostic.source} ${diagnostic.code}` : diagnostic.source;
}

export function severityLabel(severity: "error" | "warning"): string {
  return severity === "error" ? "错误" : "警告";
}

// ---------------------------------------------------------------------------
// §18.8.12 drill-down inside the card
// ---------------------------------------------------------------------------

/** A text's refs kept to its length, sorted, without overlaps (the first wins). */
export function cleanRefs(text: string, refs: readonly ReviewViewHoverRef[] | undefined): ReviewViewHoverRef[] {
  const sorted = (refs ?? [])
    .filter((ref) => ref.len > 0 && ref.at >= 0 && ref.at + ref.len <= text.length)
    .sort((left, right) => left.at - right.at);
  const kept: ReviewViewHoverRef[] = [];
  for (const ref of sorted) {
    const last = kept[kept.length - 1];
    if (last && ref.at < last.at + last.len) continue;
    kept.push(ref);
  }
  return kept;
}

export interface RefSegment {
  start: number;
  end: number;
  ref?: ReviewViewHoverRef;
}

/** `[from, to)` of a text cut at its (clean) refs: what one line of a card's code draws. A ref crossing a line end is cut with it. */
export function refSegments(refs: readonly ReviewViewHoverRef[], from: number, to: number): RefSegment[] {
  const out: RefSegment[] = [];
  let position = from;
  for (const ref of refs) {
    const start = Math.max(ref.at, from);
    const end = Math.min(ref.at + ref.len, to);
    if (end <= start) continue;
    if (start > position) out.push({ start: position, end: start });
    out.push({ start, end, ref });
    position = end;
  }
  if (position < to) out.push({ start: position, end: to });
  return out;
}

/** What a ref does in the card: open a symbol, or say it could not be resolved. A ref to a symbol the slice lacks draws as plain text. */
export function refTarget(ref: ReviewViewHoverRef, symbols: Readonly<Record<string, ReviewViewHoverSymbol>>): { kind: "symbol"; id: string; symbol: ReviewViewHoverSymbol } | { kind: "unresolved" } | null {
  if (ref.id === undefined) return { kind: "unresolved" };
  const symbol = symbols[ref.id];
  return symbol ? { kind: "symbol", id: ref.id, symbol } : null;
}

/** Drilling into `id` from `trail` (the ids under the token, outermost first); the current symbol again is no step. */
export function drillInto(trail: readonly string[], id: string): string[] {
  return trail[trail.length - 1] === id ? [...trail] : [...trail, id];
}

export type Crumb = { level: number; label: string; current: boolean } | { ellipsis: true };

/**
 * The breadcrumb over a drilled card: the token, then each symbol. Level 0
 * is the token; the last crumb is where the card is. Past four crumbs the
 * middle ones fold into「…」(root, …, the last two).
 */
export function crumbs(root: string, trail: readonly string[], symbols: Readonly<Record<string, ReviewViewHoverSymbol>>): Crumb[] {
  const all = [root, ...trail.map((id) => symbols[id]?.name ?? "?")].map((label, level, list) => ({ level, label, current: level === list.length - 1 }));
  if (all.length <= 4) return all;
  return [all[0]!, { ellipsis: true }, ...all.slice(-2)];
}

export interface CardContent {
  /** The symbol id the card is on; absent at the token itself. */
  id?: string;
  text: string;
  refs?: readonly ReviewViewHoverRef[];
  doc?: string;
  def?: ReviewViewHoverDef;
  /** Grammar for the code: the token's file, TypeScript for a declaration. */
  lang: string;
  truncated: boolean;
}

/**
 * What the card shows at the end of `trail`: the token's signature at the
 * top, else the symbol's declaration. A trail through a symbol the slice
 * lacks (an older slice) falls back to the deepest one it has.
 */
export function cardContent(token: ReviewViewHoverToken, path: string, trail: readonly string[], symbols: Readonly<Record<string, ReviewViewHoverSymbol>>): CardContent {
  for (let level = trail.length - 1; level >= 0; level -= 1) {
    const id = trail[level]!;
    const symbol = symbols[id];
    if (!symbol) continue;
    return {
      id,
      text: symbol.text,
      ...(symbol.refs ? { refs: symbol.refs } : {}),
      ...(symbol.doc ? { doc: symbol.doc } : {}),
      ...(symbol.def ? { def: symbol.def } : {}),
      lang: "typescript",
      truncated: Boolean(symbol.truncated),
    };
  }
  return {
    text: token.hover,
    ...(token.refs ? { refs: token.refs } : {}),
    ...(token.doc ? { doc: token.doc } : {}),
    ...(token.def ? { def: token.def } : {}),
    lang: signatureLanguage(path),
    truncated: false,
  };
}

/** The mini-card's「定义位置 · file:line」or「定义在依赖 X 中」. */
export function definitionLabel(def: ReviewViewHoverSymbol["def"]): string | null {
  if (!def) return null;
  if (def.external) return `定义在依赖 ${def.external} 中`;
  return `定义位置 · ${basename(def.path)}:${def.line}`;
}

// ---------------------------------------------------------------------------
// Placement of the hover card
// ---------------------------------------------------------------------------

export interface CardPlacement {
  left: number;
  top: number;
  width: number;
  flipped: boolean;
}

/** Below the anchor when it fits, above otherwise, clamped into the viewport band `[top, bottom]`. */
export function cardPosition(
  anchor: { left: number; top: number; bottom: number },
  width: number,
  height: number,
  viewport: { width: number; top: number; bottom: number },
  options: { keepWidth?: boolean } = {},
): CardPlacement {
  const edge = 12;
  const topEdge = viewport.top + 8;
  const bottomEdge = viewport.bottom - 8;
  // `keepWidth` (§18.8.21 the「文档」tab): moves left to keep its width, shrinking only past the viewport.
  const kept = options.keepWidth ? Math.min(width, viewport.width - 2 * edge) : Math.min(280, width);
  const left = Math.max(edge, Math.min(anchor.left, viewport.width - kept - edge));
  const fitted = Math.min(width, viewport.width - left - edge);
  const below = anchor.bottom + 5;
  const above = anchor.top - height - 5;
  const top = below + height <= bottomEdge ? below : above >= topEdge ? above : Math.max(topEdge, bottomEdge - height);
  return { left, top, width: fitted, flipped: top < anchor.top };
}

/** Below a locked card's top, at least this much room (or all its content, if less): otherwise it moves up. */
const LOCKED_MIN_ROOM = 320;

/**
 * §18.8.21 a locked card's top: where it was locked, unless that leaves too
 * little room below for its content (a token near the bottom); then it moves
 * up just enough (the tab moves, but the card is pinned, so it stays open).
 */
export function lockedCardTop(top: number, contentHeight: number, viewport: { top: number; bottom: number }): number {
  const bottomEdge = viewport.bottom - 8;
  const need = Math.min(contentHeight, LOCKED_MIN_ROOM, bottomEdge - viewport.top - 8);
  return bottomEdge - top >= need ? top : Math.max(viewport.top + 8, bottomEdge - need);
}

/** Narrowest the card gets to keep a tab in place near the viewport's left edge. */
const MIN_SETTLED_WIDTH = 320;

/**
 * §18.8.21 where the card stays after a tab switch: the switch locked its
 * top-left and width (`lock`, taken with the anchor at `lock.anchor`); the card
 * follows the anchor's moves from there and stays inside the viewport
 * horizontally. Its height is left alone, so a taller tab grows downward
 * instead of moving the tabs.
 */
export function lockedCardPosition(
  lock: { left: number; top: number; anchor: { left: number; top: number } },
  anchor: { left: number; top: number },
  width: number,
  viewport: { width: number; top: number; bottom: number },
): { left: number; top: number; width: number } {
  const edge = 12;
  const fitted = Math.min(width, viewport.width - 2 * edge);
  const left = Math.max(edge, Math.min(lock.left + anchor.left - lock.anchor.left, viewport.width - fitted - edge));
  const top = Math.max(viewport.top + 8, lock.top + anchor.top - lock.anchor.top);
  return { left, top, width: fitted };
}

/**
 * §18.8.21 after a tab switch: starting from where the card would go, move it
 * until the pressed tab is back where it was on screen (`before`). `measure`
 * lays the card out at a position and returns where the tab is then; a few
 * rounds, as layout can move the tab again. The tabs sit at the card's right
 * end, so when the card cannot move far enough left it narrows instead, its
 * right end where the tab needs it.
 */
export function settleTabSwitch(
  start: { left: number; top: number; width: number },
  before: { left: number; top: number },
  viewport: { width: number; top: number },
  measure: (at: { left: number; top: number; width: number }) => { left: number; top: number } | null,
): { left: number; top: number; width: number } {
  let position = start;
  for (let round = 0; round < 4; round += 1) {
    const now = measure(position);
    if (!now) break;
    const moved = keepTabInPlace(position, before, now, viewport);
    if (moved.left === position.left && moved.top === position.top && moved.width === position.width) break;
    position = moved;
  }
  return position;
}

/**
 * §18.8.21 the card moved so that the pressed tab is back where it was
 * (`before`): shifted by how far the tab went (`after`), kept inside the
 * viewport; past its left edge the card gives up width instead.
 */
export function keepTabInPlace(
  card: { left: number; top: number; width: number },
  before: { left: number; top: number },
  after: { left: number; top: number },
  viewport: { width: number; top: number },
): { left: number; top: number; width: number } {
  const edge = 12;
  const wanted = card.left + before.left - after.left;
  const top = Math.max(viewport.top + 8, card.top + before.top - after.top);
  if (wanted < edge) {
    const width = Math.max(Math.min(MIN_SETTLED_WIDTH, card.width), card.width - (edge - wanted));
    return { left: edge, top, width };
  }
  return { left: Math.min(wanted, viewport.width - card.width - edge), top, width: card.width };
}
