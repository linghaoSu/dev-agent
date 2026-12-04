/**
 * Moved code (§13.3): the preview a "⇄" marker or a 移动到 / 移动自 badge
 * opens on hover,
 * and which hunks its 已看 box marks.
 *
 * Pure, so it is tested without a DOM; `MovePreview.tsx` draws it.
 */

import { hunkLines, type DiffFile, type DiffHunk, type DiffLine } from "@ci-agent/shared";

/**
 * A whole moved hunk carries its refs on the hunk, not per line: when they
 * name another hunk besides `fromHunkId` (code gathered from several places),
 * no line of it is known to be this move's.
 */
export function movedFromElsewhere(hunk: DiffHunk, fromHunkId: string): boolean {
  return hunk.trivia === "moved" && [...(hunk.movedFrom ?? []), ...(hunk.movedTo ?? [])].some((ref) => ref.hunkId !== fromHunkId);
}

/** A changed line of `hunk` that came from (or went to) `fromHunkId`. */
function movedFrom(hunk: DiffHunk, line: DiffLine, fromHunkId: string): boolean {
  if (line.kind === "context") return false;
  if (hunk.trivia === "moved") return !movedFromElsewhere(hunk, fromHunkId);
  return line.moved?.hunkId === fromHunkId;
}

/**
 * §13.11: two marked lines of one hunk that point into the same other hunk,
 * in the same order on both sides, stay in one group while at most this
 * many lines lie between them on each side. Moving a block and editing a few
 * lines of it splits the server's marks (runs of three or more identical
 * lines) into pieces; a reader sees one move with a few edits.
 */
export const MOVE_GROUP_GAP = 8;

/** One move as the reader sees it: a span of this hunk and the span of the other hunk it came from (or went to). */
export interface MoveGroup {
  direction: "from" | "to";
  /** The other hunk, and the side its lines are numbered on ("old" when they came from there). */
  otherHunkId: string;
  side: "old" | "new";
  /** First and last line of the span on this hunk's own side (new side for "from", old for "to"). */
  ownFirst: number;
  ownLast: number;
  /** First and last line of the span in the other hunk, on `side`. */
  otherFirst: number;
  otherLast: number;
  /** Lines carrying the server's mark. */
  moved: number;
  /** Non-blank lines of this hunk's span, of the moved kind, without a mark: the edits made while moving. */
  edited: number;
}

const ownLine = (line: DiffLine): number | undefined => (line.kind === "add" ? line.newLine : line.oldLine);

/**
 * §13.11 the partial moves of `hunk`, grouped: marked lines join the group
 * before them when they point at the same other hunk in the same direction,
 * come after it on both sides, lie at most `MOVE_GROUP_GAP` lines past
 * it on each side, and no line of the same direction marked for another
 * hunk came in between (A → C → A is three moves). A whole moved hunk has no per-line marks: no groups.
 */
export function moveGroups(hunk: DiffHunk): MoveGroup[] {
  if (hunk.trivia === "moved") return [];
  const lines = hunkLines(hunk);
  const open = new Map<string, MoveGroup>();
  const lastKey = new Map<MoveGroup["direction"], string>();
  const groups: MoveGroup[] = [];
  for (const line of lines) {
    const ref = line.moved;
    const own = ownLine(line);
    if (!ref || line.kind === "context" || line.reindent || own === undefined) continue;
    const direction = line.kind === "add" ? "from" : "to";
    const key = `${direction}:${ref.hunkId}`;
    // A→C→A: a move from elsewhere in between ends the open group, so groups of one direction never overlap.
    const previous = lastKey.get(direction);
    if (previous !== undefined && previous !== key) open.delete(key);
    lastKey.set(direction, key);
    const last = open.get(key);
    if (last && ref.line > last.otherLast && own - last.ownLast - 1 <= MOVE_GROUP_GAP && ref.line - last.otherLast - 1 <= MOVE_GROUP_GAP) {
      last.ownLast = own;
      last.otherLast = ref.line;
      last.moved += 1;
      continue;
    }
    const group: MoveGroup = { direction, otherHunkId: ref.hunkId, side: ref.side, ownFirst: own, ownLast: own, otherFirst: ref.line, otherLast: ref.line, moved: 1, edited: 0 };
    open.set(key, group);
    groups.push(group);
  }
  for (const group of groups) {
    const kind = group.direction === "from" ? "add" : "del";
    group.edited = lines.filter((line) => {
      const own = ownLine(line);
      return line.kind === kind && !line.moved && !line.reindent && own !== undefined && own >= group.ownFirst && own <= group.ownLast && line.text.trim() !== "";
    }).length;
  }
  return groups;
}

/** The group a changed line of the hunk belongs to (its own-side number inside the span, same kind). */
export function groupOfLine(groups: readonly MoveGroup[], line: DiffLine): MoveGroup | undefined {
  const own = ownLine(line);
  if (own === undefined || line.kind === "context") return undefined;
  const direction = line.kind === "add" ? "from" : "to";
  // A marked line belongs to the group of the hunk it names; an unmarked (edited) one to the span it sits in.
  return groups.find((group) => group.direction === direction && (!line.moved || group.otherHunkId === line.moved.hunkId) && own >= group.ownFirst && own <= group.ownLast);
}

/** How a row of the other hunk shows in the card. */
export type CardRowRole = "moved" | "edited" | "outside";

export interface MoveCardRow {
  line: DiffLine;
  role: CardRowRole;
}

/** A line of `target` on `side` (context lines answer to either side). */
function lineNumberOn(line: DiffLine, side: "old" | "new"): number | undefined {
  if (line.kind === "context") return side === "old" ? line.oldLine : line.newLine;
  if (side === "old") return line.kind === "del" ? line.oldLine : undefined;
  return line.kind === "add" ? line.newLine : undefined;
}

/**
 * §13.11 the card shows the whole other hunk: inside the group's span, the
 * lines marked as coming from (going to) this hunk are「moved」, the other
 * lines are「edited」(context lines inside the span too: the move wrapped
 * around them); everything else is plain diff. `focus` is the row to scroll
 * to (the span's first line). A whole moved hunk is all「moved」.
 */
export function moveCardRows(
  target: DiffHunk,
  selfHunkId: string,
  group: Pick<MoveGroup, "side" | "otherFirst" | "otherLast"> | null,
): { rows: MoveCardRow[]; focus: number } {
  const lines = hunkLines(target);
  if (target.trivia === "moved" || !group) {
    // A whole moved hunk is all moved; a whole moved hunk of ours pointing at a partial one marks that one's lines that point back.
    const rows = lines.map((line) => ({ line, role: (line.kind !== "context" && (target.trivia === "moved" || movedFrom(target, line, selfHunkId)) ? "moved" : "outside") as CardRowRole }));
    return { rows, focus: Math.max(0, rows.findIndex((row) => row.role === "moved")) };
  }
  let focus = -1;
  const rows = lines.map((line, index) => {
    const number = lineNumberOn(line, group.side);
    const inside = number !== undefined && number >= group.otherFirst && number <= group.otherLast;
    if (inside && focus < 0) focus = index;
    const role: CardRowRole = !inside ? "outside" : line.kind !== "context" && line.moved?.hunkId === selfHunkId ? "moved" : "edited";
    return { line, role };
  });
  return { rows, focus: Math.max(0, focus) };
}

/**
 * Changed lines of `target` that did not come from (or go to) `self`: what
 * reading the move alone would miss. §13.11: lines inside a span of one of
 * `self`'s groups into `target` belong to the move (its edits are shown in
 * the card), so they do not count.
 */
export function otherChanges(target: DiffHunk, self: DiffHunk | string): number {
  const selfHunkId = typeof self === "string" ? self : self.hunkId;
  const spans = typeof self === "string" ? [] : moveGroups(self).filter((group) => group.otherHunkId === target.hunkId);
  const inSpan = (line: DiffLine) =>
    spans.some((group) => {
      const number = lineNumberOn(line, group.side);
      return number !== undefined && number >= group.otherFirst && number <= group.otherLast;
    });
  return hunkLines(target).filter((line) => line.kind !== "context" && !movedFrom(target, line, selfHunkId) && !inSpan(line)).length;
}

/**
 * Which hunks the preview's 已看 box marks (user, 2026-11-10): both sides
 * only when the other hunk is nothing but this move; otherwise this side
 * only, so the other hunk's own changes are not marked read unseen.
 */
export function moveSeenHunks(self: DiffHunk | string, target: DiffHunk): string[] {
  const selfHunkId = typeof self === "string" ? self : self.hunkId;
  return otherChanges(target, self) === 0 ? [selfHunkId, target.hunkId] : [selfHunkId];
}

/** §13.11 the unchanged runs the card can expand around the other hunk, on the file's numbering side (new; old for a deleted file). */
export interface CardGaps {
  /** Lines between the previous hunk (or the file's start) and this one; null when they touch. */
  above: { start: number; end: number } | null;
  /** Lines between this hunk and the next (or the file's end: `end` null while its length is unknown); null when they touch. */
  below: { start: number; end: number | null } | null;
  /** Whether another hunk sits right above / below what the gap reaches. */
  hunkAbove: boolean;
  hunkBelow: boolean;
}

export function cardGaps(file: Pick<DiffFile, "change" | "hunks" | "oldLineCount" | "newLineCount">, hunkId: string): CardGaps | null {
  const side = file.change === "deleted" ? "old" : "new";
  const at = file.hunks.findIndex((hunk) => hunk.hunkId === hunkId);
  if (at < 0) return null;
  const start = (hunk: DiffHunk) => (side === "old" ? hunk.oldStart : hunk.newStart);
  const end = (hunk: DiffHunk) => (side === "old" ? hunk.oldStart + hunk.oldLines - 1 : hunk.newStart + hunk.newLines - 1);
  const hunk = file.hunks[at]!;
  const previous = file.hunks[at - 1];
  const next = file.hunks[at + 1];
  const aboveStart = previous ? end(previous) + 1 : 1;
  const aboveEnd = start(hunk) - 1;
  const belowStart = end(hunk) + 1;
  const total = side === "old" ? file.oldLineCount : file.newLineCount;
  const belowEnd = next ? start(next) - 1 : total === null || total === undefined ? null : total;
  const nothingBelow = file.change === "added" || file.change === "deleted" ? !next : false;
  return {
    above: aboveEnd >= aboveStart ? { start: aboveStart, end: aboveEnd } : null,
    below: nothingBelow || (belowEnd !== null && belowEnd < belowStart) ? null : { start: belowStart, end: belowEnd },
    hunkAbove: Boolean(previous),
    hunkBelow: Boolean(next),
  };
}
