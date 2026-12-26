/**
 * §15.1.7 folding (docs/design/review-view-design.md): which files and hunks
 * show as one summary line, the user's overrides, what ticking「已看」does to
 * them, and the toolbar's bulk actions. Pure; the page keeps the overrides in
 * the viewer state (`fold`), shared by the unit page and the file view.
 *
 * Keys are hunk ids and `file:<fileId>`. An item's state is its override when
 * the user set one, otherwise its default:
 *   viewed → closed; a `mechanical` unit's → closed; on the unit page, a
 *   `wiring` unit's hunk without key lines → closed; anything else → open.
 */

import { hunkLines, type DiffFile, type DiffHunk, type NormalizedUnit, type ReviewViewDiscussion, type ReviewViewFoldOverrides, type ReviewViewFoldState } from "@ci-agent/shared";

import type { ReviewIndex } from "./model.ts";
import { roleOf } from "./readability.ts";

export type FoldPage = "unit" | "files" | "guide";

export function fileFoldKey(fileId: string): string {
  return `file:${fileId}`;
}

export interface FoldContext {
  page: FoldPage;
  viewed: ReadonlySet<string>;
  overrides: ReviewViewFoldOverrides;
  index: ReviewIndex;
  /** Unit page of a `wiring` unit: its hunks holding key lines (the others fold). */
  keyLineHunks?: ReadonlySet<string>;
}

/** A `wiring` unit's hunks that hold one of its key lines (§15.1.6). */
export function keyLineHunksOf(unit: NormalizedUnit, index: ReviewIndex): Set<string> {
  return new Set(
    unit.keyLines.flatMap((keyLine) =>
      unit.hunkIds.filter((hunkId) => {
        const ref = index.hunkById.get(hunkId);
        return ref?.file.newPath === keyLine.path && hunkLines(ref.hunk).some((line) => line.newLine === keyLine.line);
      }),
    ),
  );
}

function isMechanicalHunk(hunkId: string, index: ReviewIndex): boolean {
  const owner = index.unitByHunkId.get(hunkId);
  return owner !== undefined && !owner.placeholder && roleOf(owner) === "mechanical";
}

export function hunkFoldDefault(hunkId: string, context: FoldContext): ReviewViewFoldState {
  if (context.viewed.has(hunkId)) return "closed";
  if (isMechanicalHunk(hunkId, context.index)) return "closed";
  const owner = context.index.unitByHunkId.get(hunkId);
  if (
    context.page === "unit" &&
    owner &&
    roleOf(owner) === "wiring" &&
    context.keyLineHunks &&
    context.keyLineHunks.size > 0 &&
    !context.keyLineHunks.has(hunkId)
  ) {
    return "closed";
  }
  return "open";
}

export function isHunkClosed(hunkId: string, context: FoldContext): boolean {
  return (context.overrides[hunkId] ?? hunkFoldDefault(hunkId, context)) === "closed";
}

/**
 * A file's default over the hunks this page shows of it (`viewable`: the ones
 * that count towards 已看): closed once all of them are viewed. On the unit
 * page also when every shown hunk belongs to a `mechanical` unit — the unit
 * then lists its files with their size (§15.1.6). Elsewhere such hunks fold
 * one by one, so the diff-first page keeps the unit's side note in view.
 */
export function fileFoldDefault(viewable: readonly string[], shown: readonly string[], context: FoldContext): ReviewViewFoldState {
  if (viewable.length > 0 && viewable.every((hunkId) => context.viewed.has(hunkId))) return "closed";
  if (context.page === "unit" && shown.length > 0 && shown.every((hunkId) => isMechanicalHunk(hunkId, context.index))) return "closed";
  return "open";
}

export function isFileClosed(fileId: string, viewable: readonly string[], shown: readonly string[], context: FoldContext): boolean {
  return (context.overrides[fileFoldKey(fileId)] ?? fileFoldDefault(viewable, shown, context)) === "closed";
}

/** The fold button: the opposite of what the item shows now, kept as an override. */
export function toggleFold(overrides: ReviewViewFoldOverrides, key: string, closedNow: boolean): ReviewViewFoldOverrides {
  return { ...overrides, [key]: closedNow ? "open" : "closed" };
}

/** Opens items (a deep link's target, a discussion tag's click) without touching the rest. */
export function openItems(overrides: ReviewViewFoldOverrides, keys: readonly string[]): ReviewViewFoldOverrides {
  if (keys.every((key) => overrides[key] === "open")) return overrides;
  const next = { ...overrides };
  for (const key of keys) next[key] = "open";
  return next;
}

/**
 * Ticking「已看」clears the items' overrides so「viewed → closed」folds them;
 * unticking writes「open」, since only clearing would drop a mechanical or
 * wiring hunk back to its folded default (!176 review). A file's tick covers
 * the file and its hunks alike.
 */
export function foldAfterViewed(overrides: ReviewViewFoldOverrides, hunkIds: readonly string[], fileIds: readonly string[], seen: boolean): ReviewViewFoldOverrides {
  const keys = [...hunkIds, ...fileIds.map(fileFoldKey)];
  const next = { ...overrides };
  for (const key of keys) {
    if (seen) delete next[key];
    else next[key] = "open";
  }
  return next;
}

/** One file of the current page, with the hunks it shows. */
export interface FoldScopeFile {
  fileId: string;
  shown: string[];
  viewable: string[];
}

/** 「展开全部」: every file and hunk of the current page open. */
export function expandAll(overrides: ReviewViewFoldOverrides, scope: readonly FoldScopeFile[]): ReviewViewFoldOverrides {
  return openItems(overrides, scope.flatMap((file) => [fileFoldKey(file.fileId), ...file.shown]));
}

/**
 * §18.10.6「折叠全部」: every file of the current page closed to its header
 * line. Hunk overrides stay as they are, so opening a file again shows it as
 * the reader left it.
 */
export function collapseAll(overrides: ReviewViewFoldOverrides, scope: readonly FoldScopeFile[]): ReviewViewFoldOverrides {
  const keys = scope.map((file) => fileFoldKey(file.fileId));
  if (keys.every((key) => overrides[key] === "closed")) return overrides;
  const next = { ...overrides };
  for (const key of keys) next[key] = "closed";
  return next;
}

/** 「折叠已看」: every viewed hunk of the current page, and every file whose hunks are all viewed, closed. */
export function collapseViewed(overrides: ReviewViewFoldOverrides, scope: readonly FoldScopeFile[], viewed: ReadonlySet<string>): ReviewViewFoldOverrides {
  const next = { ...overrides };
  for (const file of scope) {
    const seen = file.viewable.filter((hunkId) => viewed.has(hunkId));
    for (const hunkId of seen) next[hunkId] = "closed";
    if (file.viewable.length > 0 && seen.length === file.viewable.length) next[fileFoldKey(file.fileId)] = "closed";
  }
  return next;
}

// ---------------------------------------------------------------------------
// Discussions on folded items
// ---------------------------------------------------------------------------

export interface DiscussionCounts {
  unresolved: number;
  resolved: number;
  /** The first unresolved discussion's first note: where the tag scrolls to. */
  firstUnresolvedNoteId: string | null;
  /** Reveal the gap before scrolling when the first note has no row yet. */
  firstUnresolvedGapLine?: number;
}

/** Discussions anchored in these hunks (or on unchanged lines of `fileId` when provided). */
export function discussionCounts(
  hunkIds: readonly string[],
  discussions: readonly ReviewViewDiscussion[],
  fileId?: string,
): DiscussionCounts {
  const ids = new Set(hunkIds);
  let unresolved = 0;
  let resolved = 0;
  let firstUnresolvedNoteId: string | null = null;
  let firstUnresolvedGapLine: number | undefined;
  for (const discussion of discussions) {
    if (discussion.outdated || !discussion.anchor) continue;
    const inHunk = discussion.anchor.hunkId !== undefined && ids.has(discussion.anchor.hunkId);
    const inFileGap = fileId !== undefined && !discussion.anchor.hunkId && discussion.anchor.fileId === fileId;
    if (!inHunk && !inFileGap) continue;
    if (discussion.resolvable && !discussion.resolved) {
      unresolved += 1;
      if (!firstUnresolvedNoteId && discussion.notes[0]) {
        firstUnresolvedNoteId = discussion.notes[0].noteId;
        if (inFileGap) firstUnresolvedGapLine = discussion.anchor.endLine ?? discussion.anchor.line;
      }
    } else {
      resolved += 1;
    }
  }
  return { unresolved, resolved, firstUnresolvedNoteId, firstUnresolvedGapLine };
}

// ---------------------------------------------------------------------------
// Progress with truncated files (§15.1.7, §15.2.4)
// ---------------------------------------------------------------------------

/**「已看 41/41 · 1 个文件被截断」: a scope with truncated files is never「全部已看」. */
export function truncatedNote(files: readonly Pick<DiffFile, "truncated">[]): string {
  const count = files.filter((file) => file.truncated).length;
  return count > 0 ? ` · ${count} 个文件被截断` : "";
}

/** The `@@` line of a hunk, as its heading and its folded row show it. */
export function hunkRange(hunk: DiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.header}`;
}

// ---------------------------------------------------------------------------
// §18.8.16 (4) a click on a header's blank part folds or opens it
// ---------------------------------------------------------------------------

/** What in a file or hunk header is not blank: controls, and the text a reader selects (the path, the `@@` range). */
/** `.rv-aside-strip`: §18.14.4 the collapsed sidebar's strip in the stuck header, a toolbar whose gaps are not the header's. */
export const HEADER_NOT_BLANK = "a,button,input,select,textarea,label,summary,[tabindex],[role=button],code,.rv-mono,.rv-aside-strip";

/** The parts of a click this check reads (a React or DOM mouse event fits). */
export interface HeaderClick {
  target: EventTarget | null;
  currentTarget: EventTarget | null;
  button: number;
  detail: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/**
 * Whether a click on a header should fold or open it, as its fold button
 * would: a plain left click, not the second of a double click, with no text
 * selected (a drag over the path ends in a click too), on the header itself
 * or a non-control, non-text part of it (the stats, an icon, the gaps).
 */
export function isBlankHeaderClick(event: HeaderClick, selection: Pick<Selection, "isCollapsed"> | null = globalThis.getSelection?.() ?? null): boolean {
  if (event.button !== 0 || event.detail > 1 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (selection && !selection.isCollapsed) return false;
  const target = event.target as Partial<Pick<Element, "closest">> | null;
  const header = event.currentTarget as Partial<Pick<Element, "contains">> | null;
  if (typeof target?.closest !== "function" || typeof header?.contains !== "function" || !header.contains(target as Node)) return false;
  const hit = target.closest(HEADER_NOT_BLANK);
  return !hit || hit === header || !header.contains(hit);
}
