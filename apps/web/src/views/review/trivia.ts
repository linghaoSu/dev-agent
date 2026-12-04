/**
 * §13.3 / §13.9 format, move and wrap hints, as the console shows them. The
 * server decides which hunks are whitespace-only, format-only, moved or an
 * outer layer around reindented lines; this module only picks the wording,
 * which hunks start folded, where a move badge jumps, and how the smart view
 * (§13.9 point 7) merges reindented pairs, shows format hunks once and
 * highlights the words that changed.
 */

import type { DiffFile, DiffHunk, DiffLine, DiffTriviaSummary, HunkRef } from "@ci-agent/shared";
import { hunkLines } from "@ci-agent/shared";

import { filePath, type HunkRef as LocatedHunk } from "./model.ts";
import { groupOfLine, moveGroups, type MoveGroup } from "./move-preview.ts";
import { readReviewPref, writeReviewPref } from "./prefs.ts";

/** whitespace / format hunks start folded to one line; moved ones are shown as usual. */
export function foldsByDefault(hunk: Pick<DiffHunk, "trivia">): boolean {
  return hunk.trivia === "whitespace" || hunk.trivia === "format";
}

/** Folded unless the reader expanded it. */
export function isFolded(hunk: Pick<DiffHunk, "hunkId" | "trivia">, expanded: ReadonlySet<string>): boolean {
  return foldsByDefault(hunk) && !expanded.has(hunk.hunkId);
}

/**
 * The fold bar:「仅缩进 · 12 行」/「仅格式调整 · 换行重排」. The line count is
 * the hunk's added lines; without lines (lazy, not loaded) it is the header's.
 */
export function triviaFoldLabel(hunk: DiffHunk): string | null {
  if (hunk.trivia === "whitespace") {
    const lines = hunk.lines ? hunk.lines.filter((line) => line.kind === "add").length : hunk.newLines;
    return `仅缩进 · ${lines} 行`;
  }
  if (hunk.trivia === "format") return "仅格式调整 · 换行重排";
  return null;
}

/** The short tag on a hunk head or in a list. */
export function triviaTag(hunk: Pick<DiffHunk, "trivia">): string | null {
  switch (hunk.trivia) {
    case "whitespace":
      return "仅缩进";
    case "format":
      return "仅格式调整";
    case "moved":
      return "移动";
    case "wrap":
      return "外层包裹";
    default:
      return null;
  }
}

/** §13.9 the wrap badge on the hunk head:「外层包裹 · 内部 6 行仅缩进」. */
export function wrapBadge(hunk: Pick<DiffHunk, "trivia" | "wrap">): string | null {
  if (hunk.trivia !== "wrap" || !hunk.wrap) return null;
  return `外层包裹 · 内部 ${hunk.wrap.reindentedLines} 行仅缩进`;
}

/**
 * §13.9 the banner over the view, when the marks explain most of the MR:
 * the kinds that occur, then what is left.
 */
export function mostlyTriviaDetail(summary: DiffTriviaSummary): string {
  return [
    summary.whitespace ? `仅缩进 ${summary.whitespace} 处` : "",
    summary.format ? `仅格式调整 ${summary.format} 处` : "",
    summary.moved ? `移动 ${summary.moved} 处` : "",
    summary.wrap ? `外层包裹 ${summary.wrap} 处` : "",
    summary.changedLines ? `其余真实改动 ${summary.changedLines} 行` : "没有其他改动",
  ]
    .filter(Boolean)
    .join(" · ");
}

export interface MoveTarget {
  fileId: string;
  hunkId: string;
  side: "old" | "new";
  line: number;
  /** "src/a.ts:120". */
  label: string;
}

export function moveTarget(ref: HunkRef, hunkById: ReadonlyMap<string, LocatedHunk>): MoveTarget | null {
  const located = hunkById.get(ref.hunkId);
  if (!located) return null;
  return { fileId: located.file.fileId, hunkId: ref.hunkId, side: ref.side, line: ref.line, label: `${filePath(located.file)}:${ref.line}` };
}

export interface MoveBadge {
  direction: "from" | "to";
  target: MoveTarget;
  /**「移动自 src/a.ts:120」/「3 行移动到 …」/「12 行移动自 …，改了 2 行」. */
  text: string;
  /** A partial move: how many of this hunk's lines the move spans (moved and edited). Absent for a whole-hunk move. */
  lines?: number;
  /** §13.11 a partial move's edited lines (non-blank, unmarked, inside the span). */
  edited?: number;
  /** §13.11 the partial move the badge stands for: the span the card marks on the other side. */
  group?: MoveGroup;
}

/**
 * Lines of a hunk that is not `moved` as a whole but has some lines moved:
 * the marks themselves, or the count the server sent in their place when
 * the lines were left out (`movedLines`, §13.4).
 */
export function partialMoveLines(hunk: Pick<DiffHunk, "trivia" | "lines" | "movedLines">): number {
  if (hunk.trivia === "moved") return 0;
  const marked = hunkLines(hunk).filter((line) => line.moved !== undefined).length;
  return marked > 0 ? marked : (hunk.movedLines ?? 0);
}

/**
 * Badges on the hunk head. A whole-hunk move gets 移动自 / 移动到 per other
 * hunk (several refs into the same hunk collapse to the first one). A hunk
 * with only some lines moved gets one badge per move (§13.11 `moveGroups`:
 * the server's marks into one other hunk, in the same order, with only a few
 * lines between them), e.g.「12 行移动自 src/a.ts:243，改了 2 行」, pointing at
 * the first line of the span on the other side: real moves almost always come
 * with an edited line or an added import beside them, so without this the
 * per-line ⇄ marker would be the only sign of them.
 */
export function moveBadges(hunk: DiffHunk, hunkById: ReadonlyMap<string, LocatedHunk>): MoveBadge[] {
  const badges: MoveBadge[] = [];
  if (hunk.trivia === "moved") {
    const seen = new Set<string>();
    const add = (direction: MoveBadge["direction"], ref: HunkRef) => {
      if (seen.has(`${direction}:${ref.hunkId}`)) return;
      seen.add(`${direction}:${ref.hunkId}`);
      const target = moveTarget(ref, hunkById);
      if (target) badges.push({ direction, target, text: "" });
    };
    for (const ref of hunk.movedFrom ?? []) add("from", ref);
    for (const ref of hunk.movedTo ?? []) add("to", ref);
  } else {
    for (const group of moveGroups(hunk)) {
      const target = moveTarget({ hunkId: group.otherHunkId, side: group.side, line: group.otherFirst }, hunkById);
      if (!target) continue;
      badges.push({ direction: group.direction, target, text: "", lines: group.moved + group.edited, ...(group.edited > 0 ? { edited: group.edited } : {}), group });
    }
  }
  for (const badge of badges) badge.text = `${moveBadgePrefix(badge)}${badge.target.label}${moveBadgeSuffix(badge)}`;
  return badges;
}

/**「移动自 」/「3 行移动到 」: the badge text before the target. */
export function moveBadgePrefix(badge: Pick<MoveBadge, "direction" | "lines">): string {
  const verb = badge.direction === "from" ? "移动自 " : "移动到 ";
  return badge.lines === undefined ? verb : `${badge.lines} 行${verb}`;
}

/** §13.11「，改了 2 行」after the target, when the move edited lines on the way. */
export function moveBadgeSuffix(badge: Pick<MoveBadge, "edited">): string {
  return badge.edited ? `，改了 ${badge.edited} 行` : "";
}

/**
 * §13.11 the move a line's ⇄ stands for: the target is the span's first line
 * on the other side (the same as the hunk badge), with the group the card marks.
 */
export function lineMove(hunk: DiffHunk, line: DiffLine, hunkById: ReadonlyMap<string, LocatedHunk>): { target: MoveTarget; group: MoveGroup } | null {
  if (hunk.trivia === "moved" || !line.moved) return null;
  const group = groupOfLine(moveGroups(hunk), line);
  if (!group) return null;
  const target = moveTarget({ hunkId: group.otherHunkId, side: group.side, line: group.otherFirst }, hunkById);
  return target ? { target, group } : null;
}

/** Moved rows (class `rv-move-line`, colours unchanged): every row of a moved hunk, else the per-line partial moves; reindented lines stay where they were. */
export function isMovedLine(hunk: Pick<DiffHunk, "trivia">, line: DiffLine): boolean {
  return line.kind !== "context" && !line.reindent && (hunk.trivia === "moved" || line.moved !== undefined);
}

// ---------------------------------------------------------------------------
// §13.9 point 7: the smart view (JetBrains-style) and the raw diff
// ---------------------------------------------------------------------------

/**
 * One row of the diff as drawn. `line` is the hunk's own line object (comment
 * rows and selections key on it); `kind` and the numbers are what is shown.
 *
 *   - `reindent`: a deleted / added pair that only changed indentation, merged
 *     into one neutral row. `line` is the added line (comments land on the
 *     new side), `partner` the deleted one (its threads follow the row).
 *   - `format`: in a format hunk's smart view, a new-side line drawn once.
 */
export interface DiffRow {
  line: DiffLine;
  kind: DiffLine["kind"] | "reindent" | "format";
  oldLine?: number;
  newLine?: number;
  partner?: DiffLine;
}

const asRow = (line: DiffLine): DiffRow => ({
  line,
  kind: line.kind,
  ...(line.oldLine !== undefined ? { oldLine: line.oldLine } : {}),
  ...(line.newLine !== undefined ? { newLine: line.newLine } : {}),
});

/** The stacked rows: every line as it is (`raw`), or the reindented pairs merged. */
export function stackedRows(lines: DiffLine[], raw: boolean): DiffRow[] {
  if (raw) return lines.map(asRow);
  const deletedByLine = new Map(lines.filter((line) => line.kind === "del" && line.reindent).map((line) => [line.oldLine!, line]));
  const merged = new Set<DiffLine>();
  for (const line of lines) {
    const partner = line.kind === "add" && line.reindent ? deletedByLine.get(line.reindentPair!) : undefined;
    if (partner) merged.add(partner);
  }
  const rows: DiffRow[] = [];
  for (const line of lines) {
    const partner = line.kind === "add" && line.reindent ? deletedByLine.get(line.reindentPair!) : undefined;
    if (partner) rows.push({ line, kind: "reindent", oldLine: partner.oldLine, newLine: line.newLine, partner });
    else if (!merged.has(line)) rows.push(asRow(line));
  }
  return rows;
}

/** A format hunk's smart view: the new code once — context and added lines, no deletions. */
export function formatRows(lines: DiffLine[]): DiffRow[] {
  return lines.filter((line) => line.kind !== "del").map((line) => (line.kind === "add" ? { ...asRow(line), kind: "format" } : asRow(line)));
}

/** The left half of a merged row: the deleted line, old number only. */
function oldHalf(row: DiffRow): DiffRow {
  return { line: row.partner!, kind: "reindent", oldLine: row.oldLine, partner: row.line };
}

/**
 * The split rows. Context and merged rows sit on both sides; in a block of
 * changes a reindented deleted line shares its row with its partner (raw)
 * and every other line gets a row of its own beside whatever unpaired line
 * is next on the other side.
 */
export function splitRows(lines: DiffLine[], raw: boolean): Array<[DiffRow | undefined, DiffRow | undefined]> {
  const rows = stackedRows(lines, raw);
  const pairs: Array<[DiffRow | undefined, DiffRow | undefined]> = [];
  for (let i = 0; i < rows.length; ) {
    const row = rows[i]!;
    if (row.kind === "context" || row.kind === "reindent") {
      pairs.push([row.kind === "reindent" ? oldHalf(row) : row, row]);
      i += 1;
      continue;
    }
    const removed: DiffRow[] = [];
    const added: DiffRow[] = [];
    while (i < rows.length && rows[i]!.kind !== "context" && rows[i]!.kind !== "reindent") {
      (rows[i]!.kind === "del" ? removed : added).push(rows[i]!);
      i += 1;
    }
    let r = 0;
    let a = 0;
    while (r < removed.length || a < added.length) {
      const left = removed[r];
      const right = added[a];
      const leftPaired = left?.line.reindent === true;
      const rightPaired = right?.line.reindent === true;
      const partners = leftPaired && rightPaired && left!.line.reindentPair === right!.line.newLine;
      if (left && right && (partners || (!leftPaired && !rightPaired))) {
        pairs.push([left, right]);
        r += 1;
        a += 1;
      } else if (left && (!right || !leftPaired)) {
        pairs.push([left, undefined]);
        r += 1;
      } else {
        pairs.push([undefined, right]);
        a += 1;
      }
    }
  }
  return pairs;
}

/** Leading spaces and tabs. */
export function leadingWhitespace(text: string): string {
  return /^[\t ]*/.exec(text)![0];
}

/** Columns of an indentation, a Tab counting 4. */
export function indentColumns(prefix: string): number {
  return [...prefix].reduce((sum, char) => sum + (char === "\t" ? 4 : 1), 0);
}

function indentLabel(prefix: string): string {
  if (!prefix.includes("\t")) return `${indentColumns(prefix)} 空格`;
  return /^\t+$/.test(prefix) ? (prefix.length === 1 ? "Tab" : `${prefix.length} Tab`) : `${indentColumns(prefix)} 列`;
}

/**
 * The hint at the end of a merged row:「缩进 2→4」, or「缩进 Tab→4 空格」when
 * tabs and spaces were swapped;「仅空白调整」when the indentation is the same
 * and only spacing inside the line changed.
 */
export function indentHint(oldText: string, newText: string): string {
  const before = leadingWhitespace(oldText);
  const after = leadingWhitespace(newText);
  if (before === after) return "仅空白调整";
  if (before.includes("\t") !== after.includes("\t")) return `缩进 ${indentLabel(before)}→${indentLabel(after)}`;
  return `缩进 ${indentColumns(before)}→${indentColumns(after)}`;
}

/**
 * Where the indentation changed, in columns of `text`'s own prefix: the
 * added columns on the new side, and on the old side the columns that went.
 * Null when there is nothing to mark on this side.
 */
export function indentChange(text: string, other: string, side: "old" | "new"): { start: number; width: number; removed: boolean } | null {
  const mine = indentColumns(leadingWhitespace(text));
  const theirs = indentColumns(leadingWhitespace(other));
  if (mine === theirs) return null;
  const grew = side === "new" ? mine > theirs : theirs > mine;
  if (side === "new" && !grew) {
    // Indentation went down: mark under where the code now starts.
    return { start: mine, width: theirs - mine, removed: true };
  }
  if (side === "old" && grew) return null;
  return { start: Math.min(mine, theirs), width: Math.abs(mine - theirs), removed: side === "old" };
}

/** One piece of a line with inline highlighting. */
export interface InlineSegment {
  text: string;
  changed: boolean;
}

/** §13.9: below this similarity a real change is shown as whole lines. */
export const INLINE_MIN_SIMILARITY = 0.5;
/** §13.9: longer lines are not compared word by word. */
export const INLINE_MAX_LENGTH = 500;

/** Words: identifier / number runs, whitespace runs, and every other character on its own. */
export function inlineTokens(text: string): string[] {
  return text.match(/[\p{L}\p{N}_$]+|\s+|[^\s]/gu) ?? [];
}

/**
 * §13.9 inline highlighting for a deleted / added pair: the words outside the
 * longest common subsequence are the change. Null when either line is longer
 * than `INLINE_MAX_LENGTH` or the lines are less than `INLINE_MIN_SIMILARITY`
 * alike (2 × common non-blank characters ÷ both lines' non-blank characters).
 */
export function inlineDiff(oldText: string, newText: string): { old: InlineSegment[]; new: InlineSegment[]; similarity: number } | null {
  if (oldText.length > INLINE_MAX_LENGTH || newText.length > INLINE_MAX_LENGTH) return null;
  const a = inlineTokens(oldText);
  const b = inlineTokens(newText);
  const key = (token: string) => (/^\s+$/.test(token) ? " " : token);
  const width = b.length + 1;
  const suffix = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      suffix[i * width + j] = key(a[i]!) === key(b[j]!) ? suffix[(i + 1) * width + j + 1]! + 1 : Math.max(suffix[(i + 1) * width + j]!, suffix[i * width + j + 1]!);
    }
  }
  const keptA = new Set<number>();
  const keptB = new Set<number>();
  let common = 0;
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (key(a[i]!) === key(b[j]!)) {
      keptA.add(i);
      keptB.add(j);
      common += a[i]!.replace(/\s/g, "").length;
      i += 1;
      j += 1;
    } else if (suffix[(i + 1) * width + j]! >= suffix[i * width + j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  const total = oldText.replace(/\s/g, "").length + newText.replace(/\s/g, "").length;
  const similarity = total === 0 ? 0 : (2 * common) / total;
  if (similarity < INLINE_MIN_SIMILARITY) return null;
  const segments = (tokens: string[], kept: Set<number>): InlineSegment[] => {
    const blank = (index: number) => /^\s+$/.test(tokens[index]!);
    const word = (index: number) => !blank(index) && !kept.has(index);
    const out: InlineSegment[] = [];
    tokens.forEach((token, index) => {
      // Whitespace between two changed words is part of the change; at the edges it is not.
      const changed = blank(index) ? index > 0 && index < tokens.length - 1 && word(index - 1) && word(index + 1) : !kept.has(index);
      const last = out[out.length - 1];
      if (last && last.changed === changed) last.text += token;
      else out.push({ text: token, changed });
    });
    return out;
  };
  return { old: segments(a, keptA), new: segments(b, keptB), similarity };
}

/**
 * Inline highlighting for a hunk in the smart view: in each block of changes,
 * the deleted and added lines that are neither reindented nor moved pair up in
 * order. Whitespace / format / moved hunks and the raw diff get none.
 */
export function inlineHighlights(hunk: Pick<DiffHunk, "trivia" | "lines">, raw: boolean): Map<DiffLine, InlineSegment[]> {
  const result = new Map<DiffLine, InlineSegment[]>();
  if (raw || hunk.trivia === "whitespace" || hunk.trivia === "format" || hunk.trivia === "moved") return result;
  const lines = hunkLines(hunk);
  for (let i = 0; i < lines.length; ) {
    if (lines[i]!.kind === "context") {
      i += 1;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind !== "context") {
      const line = lines[i]!;
      if (!line.reindent && !line.moved) (line.kind === "del" ? removed : added).push(line);
      i += 1;
    }
    removed.forEach((line, index) => {
      const partner = added[index];
      if (!partner) return;
      const diff = inlineDiff(line.text, partner.text);
      if (!diff) return;
      result.set(line, diff.old);
      result.set(partner, diff.new);
    });
  }
  return result;
}

/**
 * A format hunk's smart view leaves its deleted lines out. Rows keyed as
 * `rowKey` names them (`o12`): while a thread or draft sits on a deleted
 * line, the hunk shows its original lines instead, so nothing is hidden.
 */
export function formatKeepsOriginal(hunk: Pick<DiffHunk, "lines">, commentedRows: ReadonlySet<string>): boolean {
  return hunkLines(hunk).some((line) => line.kind === "del" && commentedRows.has(`o${line.oldLine ?? 0}`));
}

/**
 * §13.9「显示原始 diff」: off (the smart view) unless the reader turned it on;
 * one choice for every view, kept with the other display preferences
 * (§18.10.9). The old `hide-reindent` key meant the opposite default and is not read.
 */
export function readRawDiff(storage: Pick<Storage, "getItem">): boolean {
  return readReviewPref(storage, "rawDiff");
}

export function writeRawDiff(storage: Pick<Storage, "getItem" | "setItem">, raw: boolean): void {
  writeReviewPref(storage, "rawDiff", raw);
}

/** Whole-hunk moves already explain themselves in the badge; only partial moves get a per-line marker. */
export function lineMoveMarker(hunk: Pick<DiffHunk, "trivia">, line: DiffLine): HunkRef | null {
  return hunk.trivia === "moved" ? null : (line.moved ?? null);
}

/** Which row of a hunk a `HunkRef` names; context lines answer to either side. -1 when absent. */
export function refRowIndex(hunk: DiffHunk, side: "old" | "new", line: number): number {
  return hunkLines(hunk).findIndex((candidate) => (side === "new" ? candidate.newLine : candidate.oldLine) === line);
}

export function fileOfHunk(hunkId: string, hunkById: ReadonlyMap<string, LocatedHunk>): DiffFile | undefined {
  return hunkById.get(hunkId)?.file;
}
