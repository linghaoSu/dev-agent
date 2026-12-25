/**
 * §18.9: expanding the unchanged lines the diff folds into "N 行未改动" bars.
 *
 * Pure state and arithmetic, so it can be unit-tested without a DOM: where a
 * file's gaps are and how their old-side line numbers are offset (§18.9.4),
 * which buttons a gap offers (§18.9.2), which range a click reads, and how a
 * read lands in the gap's state. `ContextGap.tsx` draws it; nothing here
 * talks to the server.
 *
 * Expanded lines are not diff lines: they never count as read, never take
 * part in folds or the lazy-load budget, and take no comments (§18.9.5).
 * Expansion lives in page memory only (§18.9.2).
 */

import { oldOffsetAt, type DiffFile, type DiffHunk, type ReviewViewFileLines } from "@ci-agent/shared";

export { oldOffsetAt };

/** One click reads this many lines. */
export const EXPAND_STEP = 20;
/** At or below this many lines left, the bar offers only "展开全部" (3 × 20). */
export const EXPAND_ALL_MAX = 3 * EXPAND_STEP;

export type GapPosition = "start" | "between" | "end";

/** A run of unchanged lines between two shown hunks, or at either end of the file. */
export interface ContextGapSpec {
  fileId: string;
  position: GapPosition;
  /** The side the gap is numbered and read on: "old" only for deleted files. */
  side: "new" | "old";
  /** First line of the gap on `side`. */
  start: number;
  /** Last line of the gap on `side`; null at the end of a file whose length is not known yet. */
  end: number | null;
  /**
   * Old line = new line + `oldOffset`, from the last hunk before the gap in
   * the file's real order (shown or not): `(a + b) − (c + d)` for
   * `@@ -a,b +c,d @@`; 0 before the first hunk. 0 when `side = "old"`.
   */
  oldOffset: number;
  /**
   * False after the last hunk of a truncated file: the hunks cut from the
   * snapshot sit somewhere past it, so those lines are not known to be
   * unchanged (and their old numbers not known either). The bar stays, without buttons.
   */
  expandable: boolean;
}

/** A line of the file read for a gap; both numbers set except on a deleted file (old only). */
export interface ExpandedLine {
  oldLine?: number;
  newLine?: number;
  text: string;
}

export type ExpandUnavailable = "login" | "unreadable" | "too_large";

export interface GapState {
  /** Lines shown from the top of the gap down (after the hunk above). */
  top: ExpandedLine[];
  /** Lines shown from the bottom of the gap up (before the hunk below). */
  bottom: ExpandedLine[];
  /** Learned from the first read when the spec's `end` was null. */
  end: number | null;
  loading: ExpandDirection | null;
  unavailable: ExpandUnavailable | null;
}

export type ExpandDirection = "up" | "down" | "all";

export function initialGapState(spec: ContextGapSpec): GapState {
  return { top: [], bottom: [], end: spec.end, loading: null, unavailable: null };
}

/** The hunk's last line on the new side, or on the old side for a deleted file. */
function hunkEnd(hunk: DiffHunk, side: "old" | "new"): number {
  return side === "old" ? hunk.oldStart + hunk.oldLines - 1 : hunk.newStart + hunk.newLines - 1;
}

/**
 * The gap a "N 行未改动" bar stands for, given the bar's range from
 * `fileSegments` (`end` null: the file's last hunk is shown but its length is
 * unknown). Position is by the file's real hunks, not by what the unit shows.
 */
export function gapSpec(file: DiffFile, start: number, end: number | null): ContextGapSpec {
  const side = file.change === "deleted" ? "old" : "new";
  const first = file.hunks[0];
  const last = file.hunks[file.hunks.length - 1];
  const position: GapPosition =
    first && start < (side === "old" ? first.oldStart : first.newStart) ? "start" : last && start > hunkEnd(last, side) ? "end" : "between";
  return {
    fileId: file.fileId,
    position,
    side,
    start,
    end,
    oldOffset: side === "old" ? 0 : oldOffsetAt(file, start),
    expandable: !(file.truncated && position === "end"),
  };
}

/** First and last line still folded, or null when nothing is (end unknown: `last` null). */
export function remainingRange(spec: ContextGapSpec, state: GapState): { first: number; last: number | null } | null {
  const first = spec.start + state.top.length;
  if (state.end === null) return { first, last: null };
  const last = state.end - state.bottom.length;
  return first <= last ? { first, last } : null;
}

export function remainingCount(spec: ContextGapSpec, state: GapState): number | null {
  const range = remainingRange(spec, state);
  if (!range) return 0;
  return range.last === null ? null : range.last - range.first + 1;
}

/**
 * §18.9.2: "↑" grows the gap's bottom (from the hunk below upward), "↓" its
 * top; the file's start has only "↑", its end only "↓"; at most 60 lines left
 * means only "展开全部". An end of unknown length offers a bare "↓".
 * §18.9.8: in the order the bar stacks them, so each sits at the end it
 * grows: "↓" on top (by the hunk above), "↑" below (by the hunk below).
 */
export function gapActions(spec: ContextGapSpec, state: GapState): ExpandDirection[] {
  const count = remainingCount(spec, state);
  if (count === 0 || !spec.expandable) return [];
  if (count !== null && count <= EXPAND_ALL_MAX) return ["all"];
  if (spec.position === "start") return ["up"];
  if (spec.position === "end") return ["down"];
  return ["down", "up"];
}

/** The 1-based inclusive range a click reads; the server clamps an end past the file. */
export function expandRange(spec: ContextGapSpec, state: GapState, direction: ExpandDirection): { start: number; end: number } | null {
  const range = remainingRange(spec, state);
  if (!range) return null;
  if (direction === "down" || range.last === null) {
    const end = range.first + EXPAND_STEP - 1;
    return { start: range.first, end: range.last === null || direction === "all" ? end : Math.min(end, range.last) };
  }
  if (direction === "up") return { start: Math.max(range.first, range.last - EXPAND_STEP + 1), end: range.last };
  return { start: range.first, end: range.last };
}

/** The lines route's cap on one read (§18.9.3). */
export const MAX_READ_LINES = 200;

/** §18.8.14「展开到此处」 reads at most this far from an edge (five reads); farther, the bar says so and links GitLab. */
export const MAX_REVEAL_LINES = 5 * MAX_READ_LINES;

/**
 * §18.8.14「展开到此处」: the lines to read so that `first..last` of the gap
 * show, from whichever edge is nearer, so the gap keeps its shape (a top run
 * and a bottom run). Null when they are already shown or lie outside the
 * gap; "far" when that is more than `MAX_REVEAL_LINES` from both edges.
 * `revealChunks` splits the range into reads the route accepts.
 */
export function revealRead(
  spec: ContextGapSpec,
  state: GapState,
  first: number,
  last: number,
): { direction: "up" | "down"; start: number; end: number } | "far" | null {
  const range = remainingRange(spec, state);
  if (!range || !spec.expandable) return null;
  const from = Math.max(first, range.first);
  const to = range.last === null ? last : Math.min(last, range.last);
  if (from > to || last < spec.start) return null;
  const down = { direction: "down" as const, start: range.first, end: to };
  const up = range.last === null ? null : { direction: "up" as const, start: from, end: range.last };
  const length = (read: { start: number; end: number }) => read.end - read.start + 1;
  const best = up && length(up) < length(down) ? up : down;
  return length(best) <= MAX_REVEAL_LINES ? best : "far";
}

/**
 * The reads of a reveal, each within `MAX_READ_LINES` and next to the lines
 * already shown: downward from the top run, upward from the bottom run.
 */
export function revealChunks(read: { direction: "up" | "down"; start: number; end: number }): Array<{ start: number; end: number }> {
  const chunks: Array<{ start: number; end: number }> = [];
  if (read.direction === "down") {
    for (let start = read.start; start <= read.end; start += MAX_READ_LINES) chunks.push({ start, end: Math.min(read.end, start + MAX_READ_LINES - 1) });
  } else {
    for (let end = read.end; end >= read.start; end -= MAX_READ_LINES) chunks.push({ start: Math.max(read.start, end - MAX_READ_LINES + 1), end });
  }
  return chunks;
}

/** Lines `start..` of a read, numbered on both sides (one side for a deleted file). */
export function numberLines(spec: ContextGapSpec, start: number, texts: readonly string[]): ExpandedLine[] {
  return texts.map((text, index) => {
    const line = start + index;
    return spec.side === "old" ? { oldLine: line, text } : { oldLine: line + spec.oldOffset, newLine: line, text };
  });
}

/**
 * Lands a read in the gap. A read for the top extends `top`, one for the
 * bottom extends `bottom`; "展开全部" fills the top. The first read at the end
 * of a file learns where the file ends from `totalLines`.
 */
export function applyRead(spec: ContextGapSpec, state: GapState, direction: ExpandDirection, read: ReviewViewFileLines): GapState {
  const end = state.end ?? read.totalLines;
  const next: GapState = { ...state, end, loading: null, unavailable: null };
  const range = remainingRange(spec, next);
  if (!range) return next;
  const last = range.last ?? end;
  const from = Math.max(read.start, range.first);
  const to = Math.min(read.end, last);
  if (from > to) return next;
  const lines = numberLines(spec, from, read.lines.slice(from - read.start, to - read.start + 1));
  return direction === "up" && to === last
    ? { ...next, bottom: [...lines, ...state.bottom] }
    : { ...next, top: [...state.top, ...lines] };
}

export type CollapseTarget = "top" | "bottom" | "all";

/**
 * Collapses previously expanded unchanged lines back into the gap in the
 * chosen direction (`top` folds downward-expanded lines back up, `bottom`
 * folds upward-expanded lines back down, `all` collapses both).
 */
export function collapseGap(state: GapState, target: CollapseTarget): GapState {
  if (target === "top") return state.top.length === 0 ? state : { ...state, top: [] };
  if (target === "bottom") return state.bottom.length === 0 ? state : { ...state, bottom: [] };
  return state.top.length === 0 && state.bottom.length === 0 ? state : { ...state, top: [], bottom: [] };
}

export interface VisibleGapLines {
  top: ExpandedLine[];
  bottom: ExpandedLine[];
  hiddenTop: number;
  hiddenBottom: number;
}

/**
 * Determines which expanded unchanged lines are visible when adjacent hunks
 * may be folded:
 * - `start` gap: expanded lines belong to the hunk below (`belowClosed`).
 * - `end` gap: expanded lines belong to the hunk above (`aboveClosed`).
 * - `between` gap: `top` lines (expanded downward) follow `aboveClosed`,
 *   `bottom` lines (expanded upward) follow `belowClosed`.
 */
export function visibleGapLines(
  spec: Pick<ContextGapSpec, "position">,
  state: Pick<GapState, "top" | "bottom">,
  adjacent: { aboveClosed: boolean; belowClosed: boolean },
): VisibleGapLines {
  const hideTop = spec.position === "start" ? adjacent.belowClosed : adjacent.aboveClosed;
  const hideBottom = spec.position === "end" ? adjacent.aboveClosed : adjacent.belowClosed;
  return {
    top: hideTop ? [] : state.top,
    bottom: hideBottom ? [] : state.bottom,
    hiddenTop: hideTop ? state.top.length : 0,
    hiddenBottom: hideBottom ? state.bottom.length : 0,
  };
}

/** §18.9.2 unavailable states, from the lines route's answer. */
export function unavailableOf(status: number): ExpandUnavailable {
  if (status === 401) return "login";
  if (status === 413) return "too_large";
  return "unreadable";
}

export const UNAVAILABLE_TEXT: Record<ExpandUnavailable, string> = {
  login: "需要用 GitLab 登录后才能展开",
  unreadable: "读不到这个文件在此版本的内容",
  too_large: "文件超过大小上限，不能展开",
};
