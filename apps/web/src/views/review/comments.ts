/**
 * §13.5 comments as the console shows and writes them: where a thread or a
 * draft sits in a hunk, how a line selection becomes an anchor, the
 * suggestion block, the publish summary, the capability-driven controls,
 * and where GitLab's links and images point. Pure; the components and the
 * tests call the same functions.
 *
 * Positions follow the server's `modules/review-view/anchor.ts`: a context line is
 * always named from the new side, an added line from the new side, a deleted
 * line from the old side.
 */

import type {
  DiffHunk,
  DiffLine,
  ReviewViewCommentAnchor,
  ReviewViewDiscussion,
  ReviewViewDiffResponse,
  ReviewViewDraft,
  ReviewViewOriginalPosition,
  ReviewViewResponse,
} from "@ci-agent/shared";
import { hunkLines } from "@ci-agent/shared";

import { filePath, type ControlState, type HunkRef } from "./model.ts";

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** One key per row of a hunk: new-side number when the line has one, else old-side. */
export function rowKey(line: DiffLine): string {
  return line.newLine !== undefined ? `n${line.newLine}` : `o${line.oldLine ?? 0}`;
}

export function rowDomId(hunkId: string, line: DiffLine): string {
  return `rv-row-${hunkId}-${rowKey(line)}`;
}

function sideOf(line: DiffLine): { side: "old" | "new"; line: number } {
  return line.newLine !== undefined ? { side: "new", line: line.newLine } : { side: "old", line: line.oldLine ?? 0 };
}

function rowIndex(lines: DiffLine[], side: "old" | "new", number: number): number {
  return lines.findIndex((line) => (side === "new" ? line.newLine : line.oldLine) === number);
}

// ---------------------------------------------------------------------------
// Selection → anchor
// ---------------------------------------------------------------------------

/** A drag (or click) over the rows of one hunk, by row index; either end may come first. */
export interface LineSelection {
  hunkId: string;
  start: number;
  end: number;
  /**
   * Split view: the column the drag started in. The end then only moves to
   * lines that column shows; unset in the stacked view, where a row is a line.
   */
  side?: "old" | "new";
  questionSide?: "old" | "new";
}

export function extendLineSelection(
  previous: LineSelection | undefined, hunkId: string, row: number, extend: boolean,
  side?: LineSelection["side"], questionSide?: LineSelection["questionSide"],
): LineSelection {
  if (extend && previous?.hunkId === hunkId && previous.side === side) {
    return { ...previous, end: row };
  }
  return { hunkId, start: row, end: row, side, questionSide };
}

/** The line shows in that column of the split view: deleted or context on the left, added or context on the right. */
function showsOn(line: DiffLine, side: "old" | "new"): boolean {
  return line.kind === "context" || line.kind === (side === "old" ? "del" : "add");
}

/**
 * The drag after the pointer enters `row` of `hunkId` — on the `side`
 * column in the split view, anywhere on the row in the stacked one. A
 * split-view drag ignores the other column and rows its column leaves
 * empty, so dragging down the deleted lines never ends on an added one.
 * Returns `current` itself when nothing changes.
 */
export function dragTo(hunk: DiffHunk, current: LineSelection, hunkId: string, row: number, side?: "old" | "new"): LineSelection {
  if (current.hunkId !== hunkId || hunk.hunkId !== hunkId || current.end === row) return current;
  if (current.side !== undefined) {
    const line = hunkLines(hunk)[row];
    if (side !== current.side || !line || !showsOn(line, side)) return current;
  }
  return { ...current, end: row };
}

export function orderedSelection(selection: LineSelection): LineSelection {
  return selection.start <= selection.end ? selection : { ...selection, start: selection.end, end: selection.start };
}

/** The anchor `POST …/comments` takes for a selection; null when a row is missing. */
export function selectionAnchor(hunk: DiffHunk, selection: LineSelection, preferSide = false): ReviewViewCommentAnchor | null {
  const lines = hunkLines(hunk);
  const { start, end } = orderedSelection(selection);
  const first = lines[start];
  const last = lines[end];
  if (!first || !last) return null;
  const side = preferSide ? selection.questionSide ?? selection.side : undefined;
  const address = (line: DiffLine) => side && showsOn(line, side) ? { side, line: side === "old" ? line.oldLine : line.newLine } : sideOf(line);
  const from = address(first);
  if (from.line === undefined) return null;
  const anchor: ReviewViewCommentAnchor = { hunkId: hunk.hunkId, side: from.side, line: from.line };
  if (end > start) {
    const to = address(last);
    if (to.line === undefined) return null;
    anchor.endLine = to.line;
    if (to.side !== from.side) anchor.endSide = to.side;
  }
  return anchor;
}

/** The rows an anchor covers, inclusive; null when the hunk has no such line (or no lines yet). */
export function anchorRows(hunk: DiffHunk, anchor: ReviewViewCommentAnchor): [number, number] | null {
  const lines = hunkLines(hunk);
  const start = rowIndex(lines, anchor.side, anchor.line);
  const end = anchor.endLine === undefined ? start : rowIndex(lines, anchor.endSide ?? anchor.side, anchor.endLine);
  if (start < 0 || end < 0 || end < start) return null;
  return [start, end];
}

export function selectionOfAnchor(hunk: DiffHunk, anchor: ReviewViewCommentAnchor): LineSelection | null {
  const rows = anchorRows(hunk, anchor);
  return rows ? { hunkId: hunk.hunkId, start: rows[0], end: rows[1] } : null;
}

/** "src/a.ts:21–23"; old-side numbers are marked, as GitLab does with a minus. */
export function anchorLabel(path: string, anchor: ReviewViewCommentAnchor): string {
  const mark = (side: "old" | "new", line: number) => (side === "old" ? `−${line}` : String(line));
  const start = mark(anchor.side, anchor.line);
  if (anchor.endLine === undefined) return `${path}:${start}`;
  return `${path}:${start}–${mark(anchor.endSide ?? anchor.side, anchor.endLine)}`;
}

export function anchorLineCount(hunk: DiffHunk, anchor: ReviewViewCommentAnchor): number {
  const rows = anchorRows(hunk, anchor);
  return rows ? rows[1] - rows[0] + 1 : 1;
}

// ---------------------------------------------------------------------------
// Composer: suggestion and Markdown helpers
// ---------------------------------------------------------------------------

/**
 * GitLab's suggestion block for the selected lines, prefilled with their
 * text: `suggestion:-N+0` replaces the commented (last) line and the N lines
 * above it. Only new-side lines can be suggested; null when the selection
 * ends on a deleted line or the hunk's lines are not loaded.
 */
export function suggestionBlock(hunk: DiffHunk, anchor: ReviewViewCommentAnchor): string | null {
  const rows = anchorRows(hunk, anchor);
  if (!rows) return null;
  const lines = hunkLines(hunk).slice(rows[0], rows[1] + 1);
  if (lines[lines.length - 1]?.newLine === undefined) return null;
  const newSide = lines.filter((line) => line.newLine !== undefined);
  return `\`\`\`suggestion:-${newSide.length - 1}+0\n${newSide.map((line) => line.text).join("\n")}\n\`\`\``;
}

export interface TextEdit {
  text: string;
  /** Caret position after the edit. */
  cursor: number;
  /** When set, the edit selected this range instead (placeholder text). */
  selectEnd?: number;
}

/** Inserts a block (suggestion, attachment link) on its own lines at the caret. */
export function insertBlock(text: string, block: string, selectionStart: number, selectionEnd = selectionStart): TextEdit {
  const before = text.slice(0, selectionStart);
  const after = text.slice(selectionEnd);
  const lead = before === "" || before.endsWith("\n") ? "" : "\n";
  const trail = after === "" || after.startsWith("\n") ? "\n" : "\n\n";
  const inserted = `${lead}${block}${trail}`;
  return { text: `${before}${inserted}${after}`, cursor: before.length + inserted.length };
}

/** Wraps the selection (or a placeholder, left selected) in `prefix` / `suffix`: bold, inline code, link. */
export function wrapSelection(text: string, start: number, end: number, prefix: string, suffix: string, placeholder: string): TextEdit {
  const selected = text.slice(start, end) || placeholder;
  const next = `${text.slice(0, start)}${prefix}${selected}${suffix}${text.slice(end)}`;
  if (start === end) {
    return { text: next, cursor: start + prefix.length, selectEnd: start + prefix.length + selected.length };
  }
  return { text: next, cursor: start + prefix.length + selected.length + suffix.length };
}

// ---------------------------------------------------------------------------
// Placement of threads and drafts
// ---------------------------------------------------------------------------

/** Discussions on this hunk, keyed by the row they follow (the anchor's last line). */
export function threadsByRow(hunk: DiffHunk, discussions: readonly ReviewViewDiscussion[]): Map<string, ReviewViewDiscussion[]> {
  const lines = hunkLines(hunk);
  const rows = new Map<string, ReviewViewDiscussion[]>();
  for (const discussion of discussions) {
    if (discussion.outdated || discussion.anchor?.hunkId !== hunk.hunkId) continue;
    const range = anchorRows(hunk, discussion.anchor);
    if (!range) continue;
    const key = rowKey(lines[range[1]]!);
    rows.set(key, [...(rows.get(key) ?? []), discussion]);
  }
  return rows;
}

/** Draft new comments on this hunk, keyed like `threadsByRow`. Draft replies sit in their thread instead. */
export function draftsByRow(hunk: DiffHunk, drafts: readonly ReviewViewDraft[]): Map<string, ReviewViewDraft[]> {
  const lines = hunkLines(hunk);
  const rows = new Map<string, ReviewViewDraft[]>();
  for (const draft of drafts) {
    if (draft.discussionId || draft.outdated || draft.anchor?.hunkId !== hunk.hunkId) continue;
    const range = anchorRows(hunk, draft.anchor);
    if (!range) continue;
    const key = rowKey(lines[range[1]]!);
    rows.set(key, [...(rows.get(key) ?? []), draft]);
  }
  return rows;
}

export function draftRepliesByDiscussion(drafts: readonly ReviewViewDraft[]): Map<string, ReviewViewDraft[]> {
  const replies = new Map<string, ReviewViewDraft[]>();
  for (const draft of drafts) {
    if (!draft.discussionId) continue;
    replies.set(draft.discussionId, [...(replies.get(draft.discussionId) ?? []), draft]);
  }
  return replies;
}

/** A drag (or click) over expanded unchanged lines inside one `ContextGap`, by 1-based line number on `side`. */
export interface GapLineSelection {
  fileId: string;
  gapKey: string;
  side: "old" | "new";
  start: number;
  end: number;
}

export function extendGapSelection(
  previous: GapLineSelection | undefined,
  fileId: string,
  gapKey: string,
  side: "old" | "new",
  line: number,
  extend: boolean,
): GapLineSelection {
  if (extend && previous?.fileId === fileId && previous.gapKey === gapKey && previous.side === side) {
    return { ...previous, end: line };
  }
  return { fileId, gapKey, side, start: line, end: line };
}

export function orderedGapSelection(selection: GapLineSelection): GapLineSelection {
  return selection.start <= selection.end ? selection : { ...selection, start: selection.end, end: selection.start };
}

export function gapSelectionAnchor(selection: GapLineSelection): ReviewViewCommentAnchor {
  const { fileId, side, start, end } = orderedGapSelection(selection);
  return {
    fileId,
    side,
    line: start,
    ...(end > start ? { endLine: end } : {}),
  };
}

export function gapLinesInSelection(selection: GapLineSelection | null, fileId: string, gapKey: string): Set<number> {
  if (!selection || selection.fileId !== fileId || selection.gapKey !== gapKey) return new Set();
  const { start, end } = orderedGapSelection(selection);
  return new Set(Array.from({ length: end - start + 1 }, (_, offset) => start + offset));
}

export function gapSuggestionBlock(
  lines: ReadonlyArray<{ newLine?: number; text: string }>,
  anchor: ReviewViewCommentAnchor,
): string | null {
  if (anchor.side !== "new") return null;
  const start = anchor.line;
  const end = anchor.endLine ?? anchor.line;
  const matched = lines.filter((line) => line.newLine !== undefined && line.newLine >= start && line.newLine <= end);
  if (matched.length === 0) return null;
  return `\`\`\`suggestion:-${matched.length - 1}+0\n${matched.map((line) => line.text).join("\n")}\n\`\`\``;
}

/** Unchanged-line discussions on `fileId`, keyed by the anchor's last line number on `side`. */
export function gapThreadsByLine(
  fileId: string,
  side: "old" | "new",
  discussions: readonly ReviewViewDiscussion[],
): Map<number, ReviewViewDiscussion[]> {
  const byLine = new Map<number, ReviewViewDiscussion[]>();
  for (const discussion of discussions) {
    if (discussion.outdated || !discussion.anchor || discussion.anchor.hunkId || discussion.anchor.fileId !== fileId) continue;
    if ((discussion.anchor.endSide ?? discussion.anchor.side) !== side) continue;
    const line = discussion.anchor.endLine ?? discussion.anchor.line;
    byLine.set(line, [...(byLine.get(line) ?? []), discussion]);
  }
  return byLine;
}

/** Unchanged-line draft new comments on `fileId`, keyed by the anchor's last line number on `side`. */
export function gapDraftsByLine(
  fileId: string,
  side: "old" | "new",
  drafts: readonly ReviewViewDraft[],
): Map<number, ReviewViewDraft[]> {
  const byLine = new Map<number, ReviewViewDraft[]>();
  for (const draft of drafts) {
    if (draft.discussionId || draft.outdated || !draft.anchor || draft.anchor.hunkId || draft.anchor.fileId !== fileId) continue;
    if ((draft.anchor.endSide ?? draft.anchor.side) !== side) continue;
    const line = draft.anchor.endLine ?? draft.anchor.line;
    byLine.set(line, [...(byLine.get(line) ?? []), draft]);
  }
  return byLine;
}

export interface GapHiddenDiscussionSummary {
  unresolved: number;
  resolved: number;
  drafts: number;
  /** Earliest target line in the unexpanded range to reveal on click. */
  firstLine: number | null;
}

/** Discussions and drafts anchored on unchanged lines that are still folded inside `[first, last]`. */
export function gapHiddenDiscussions(
  fileId: string,
  side: "old" | "new",
  first: number,
  last: number | null,
  discussions: readonly ReviewViewDiscussion[],
  drafts: readonly ReviewViewDraft[],
): GapHiddenDiscussionSummary {
  let unresolved = 0;
  let resolved = 0;
  let draftCount = 0;
  let firstLine: number | null = null;
  const inRange = (line: number) => line >= first && (last === null || line <= last);

  for (const discussion of discussions) {
    if (discussion.outdated || !discussion.anchor || discussion.anchor.hunkId || discussion.anchor.fileId !== fileId) continue;
    if ((discussion.anchor.endSide ?? discussion.anchor.side) !== side) continue;
    const line = discussion.anchor.endLine ?? discussion.anchor.line;
    if (!inRange(line)) continue;
    if (discussion.resolvable && !discussion.resolved) unresolved += 1;
    else resolved += 1;
    if (firstLine === null || line < firstLine) firstLine = line;
  }
  for (const draft of drafts) {
    if (draft.discussionId || draft.outdated || !draft.anchor || draft.anchor.hunkId || draft.anchor.fileId !== fileId) continue;
    if ((draft.anchor.endSide ?? draft.anchor.side) !== side) continue;
    const line = draft.anchor.endLine ?? draft.anchor.line;
    if (!inRange(line)) continue;
    draftCount += 1;
    if (firstLine === null || line < firstLine) firstLine = line;
  }
  return { unresolved, resolved, drafts: draftCount, firstLine };
}

/** Rows a selection or an existing thread highlights, as a set of row indexes. */
export function rowsInSelection(selection: LineSelection | null, hunkId: string): Set<number> {
  if (!selection || selection.hunkId !== hunkId) return new Set();
  const { start, end } = orderedSelection(selection);
  return new Set(Array.from({ length: end - start + 1 }, (_, offset) => start + offset));
}

export interface OutdatedPlacement {
  /** Outdated discussions of a file still in the view, shown in its「过期讨论」. */
  byFile: Map<string, ReviewViewDiscussion[]>;
  /** Outdated discussions on files this view no longer has. */
  elsewhere: ReviewViewDiscussion[];
}

export function outdatedPlacement(discussions: readonly ReviewViewDiscussion[]): OutdatedPlacement {
  const byFile = new Map<string, ReviewViewDiscussion[]>();
  const elsewhere: ReviewViewDiscussion[] = [];
  for (const discussion of discussions) {
    if (!discussion.outdated) continue;
    if (discussion.file) byFile.set(discussion.file.fileId, [...(byFile.get(discussion.file.fileId) ?? []), discussion]);
    else elsewhere.push(discussion);
  }
  return { byFile, elsewhere };
}

/**「原位于 3f9c2e1 第 21 行」(§13.8-6); an old-side line is marked as such. */
export function originalPositionText(position: ReviewViewOriginalPosition | undefined): string {
  if (!position) return "位置已过期";
  const original = position.newLine === undefined && position.oldLine !== undefined ? position.baseSha ?? position.headSha : position.headSha;
  if (!original) return "位置已过期";
  const sha = original.slice(0, 7);
  if (position.newLine !== undefined) return `原位于 ${sha} 第 ${position.newLine} 行`;
  if (position.oldLine !== undefined) return `原位于 ${sha} 旧代码第 ${position.oldLine} 行`;
  return `原位于 ${sha}`;
}

/** Collapsed until opened: resolved discussions (§13.5). */
export function startsCollapsed(discussion: Pick<ReviewViewDiscussion, "resolved">): boolean {
  return discussion.resolved;
}

/**「已解决 · @alice 等 2 条」. */
export function resolvedSummary(discussion: ReviewViewDiscussion): string {
  const first = discussion.notes[0];
  const who = first ? `@${first.author.username}` : "讨论";
  return discussion.notes.length > 1 ? `已解决 · ${who} 等 ${discussion.notes.length} 条` : `已解决 · ${who}`;
}

// ---------------------------------------------------------------------------
// Drafts and the batch review
// ---------------------------------------------------------------------------

export interface DraftCounts {
  total: number;
  comments: number;
  replies: number;
  outdated: number;
}

export function draftCounts(drafts: readonly ReviewViewDraft[]): DraftCounts {
  return {
    total: drafts.length,
    comments: drafts.filter((draft) => !draft.discussionId).length,
    replies: drafts.filter((draft) => Boolean(draft.discussionId)).length,
    outdated: drafts.filter((draft) => draft.outdated).length,
  };
}

/** A review is under way once the user started one or GitLab already holds their drafts. */
export function isReviewing(started: boolean, drafts: readonly ReviewViewDraft[]): boolean {
  return started || drafts.length > 0;
}

export interface DraftSummaryItem {
  draftId: string;
  /** "src/a.ts:21–23", "回复 @alice", "src/a.ts · 已过期". */
  location: string;
  excerpt: string;
}

/** First meaningful line of a Markdown body, fences and markers dropped, cut to `max` characters. */
export function excerptOf(body: string, max = 80): string {
  const line = body
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part !== "" && !part.startsWith("```"));
  const text = (line ?? "").replace(/^[#>*\-\s]+/, "").replace(/[*_`]/g, "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function draftSummary(
  drafts: readonly ReviewViewDraft[],
  hunkById: ReadonlyMap<string, HunkRef>,
  discussions: readonly ReviewViewDiscussion[],
): DraftSummaryItem[] {
  return drafts.map((draft) => {
    let location = "MR 评论";
    if (draft.discussionId) {
      const author = discussions.find((discussion) => discussion.discussionId === draft.discussionId)?.notes[0]?.author.username;
      location = author ? `回复 @${author}` : "回复讨论";
    } else if (draft.anchor && !draft.outdated) {
      const located = draft.anchor.hunkId ? hunkById.get(draft.anchor.hunkId) : undefined;
      if (located) {
        location = anchorLabel(filePath(located.file), draft.anchor);
      } else if (draft.anchor.fileId) {
        const name = draft.path?.newPath ?? draft.path?.oldPath ?? draft.anchor.fileId;
        location = anchorLabel(name, draft.anchor);
      } else {
        location = draft.anchor.hunkId ?? "文件";
      }
    } else if (draft.path) {
      location = `${draft.path.newPath ?? draft.path.oldPath ?? "文件"} · 已过期`;
    }
    return { draftId: draft.draftId, location, excerpt: excerptOf(draft.body) };
  });
}

// ---------------------------------------------------------------------------
// Capability-driven controls (§13.5, §13.8-5)
// ---------------------------------------------------------------------------

export interface CommentControls {
  /** Line「＋」, drag-select, the composer's submit buttons. */
  comment: ControlState;
  /** Reply, resolve, reactions, edit / delete own notes, draft edits. */
  reply: ControlState;
  /**「开始评审」: drafts of new comments, so it follows `comment`. */
  startReview: ControlState;
  /**「提交评审」: publishing is a reply-scope write and needs drafts. */
  publish: ControlState;
}

const READ_ONLY_REASON = "MR 已结束，此视图只读";
const STALE_COMMENT_REASON = "视图对应的提交已过期，新建评论请到新视图；已有讨论仍可回复";
const LOGIN_REASON = "使用 GitLab 登录后才能评论";
const WRITE_SCOPE_REASON = "需要 GitLab 写权限（api scope）";

/** Enabled only where `capabilities` says so; the rest of the response only words the reason. */
export function commentControls(response: Pick<ReviewViewResponse, "capabilities" | "readOnly" | "view" | "currentUser">, draftTotal: number): CommentControls {
  const { capabilities, readOnly, view, currentUser } = response;
  const blocked = (fallback: string): string => (readOnly ? READ_ONLY_REASON : currentUser === null ? LOGIN_REASON : fallback);
  const replyReason = blocked(WRITE_SCOPE_REASON);
  const commentReason = blocked(
    view.status === "SUPERSEDED" ? STALE_COMMENT_REASON : capabilities.reply ? "视图还没有可评论的 diff" : WRITE_SCOPE_REASON,
  );
  const comment: ControlState = capabilities.comment ? { enabled: true } : { enabled: false, reason: commentReason };
  const reply: ControlState = capabilities.reply ? { enabled: true } : { enabled: false, reason: replyReason };
  const publish: ControlState = !capabilities.reply
    ? { enabled: false, reason: replyReason }
    : draftTotal === 0
      ? { enabled: false, reason: "没有待提交的草稿" }
      : { enabled: true };
  return { comment, reply, startReview: comment, publish };
}

// ---------------------------------------------------------------------------
// Errors from the comment routes
// ---------------------------------------------------------------------------

/** GitLab's own refusal is shown as GitLab worded it (§13.5: upload limits and the like). */
export function commentErrorMessage(status: number, body: unknown): string {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const message = typeof record["message"] === "string" ? record["message"] : undefined;
  switch (record["error"]) {
    case "review_view_stale":
      return "视图对应的提交已过期，请到最新的视图上评论";
    case "review_view_closed":
      return READ_ONLY_REASON;
    case "gitlab_login_required":
      return message ?? "需要先用 GitLab 登录";
    case "gitlab_request_failed":
      return `GitLab：${message ?? `HTTP ${String(record["gitlabStatus"] ?? status)}`}`;
    default:
      if (message) return message;
      if (typeof record["error"] === "string") return record["error"];
      return status === 413 ? "文件超过了服务器允许的上传大小" : `请求失败（HTTP ${status}）`;
  }
}

// ---------------------------------------------------------------------------
// GitLab links and images (§13.5 rendering safety)
// ---------------------------------------------------------------------------

export interface GitLabUrlContext {
  viewId: string;
  /** "https://gitlab.example.com", from the MR web URL; null when unknown. */
  gitlabOrigin: string | null;
}

const UPLOAD_PATH = /\/uploads\/([0-9a-f]{10,64})\/([^/?#]+)$/i;

export function gitlabOriginOf(mergeRequestWebUrl: string): string | null {
  try {
    return new URL(mergeRequestWebUrl).origin;
  } catch {
    return null;
  }
}

/**
 * Where a link or image in GitLab's HTML may point once it is on our page:
 * project uploads go through `GET /api/review-views/:id/attachments/…` with
 * the reader's own token; other GitLab-relative links become absolute GitLab
 * URLs; http(s) (and mailto for links) pass; anything else (javascript:,
 * data:, …) is dropped (null).
 */
export function rewriteGitLabUrl(raw: string, kind: "href" | "src", ctx: GitLabUrlContext): string | null {
  // Browsers drop tabs and newlines anywhere and C0 controls / spaces at the ends ("java\nscript:").
  const value = raw.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (value === "" || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (kind === "href" && value.startsWith("#")) return value;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https" && !(kind === "href" && scheme === "mailto")) return null;
  if (scheme === "mailto") return value;
  const base = ctx.gitlabOrigin ?? "https://gitlab.invalid";
  let url: URL;
  try {
    url = new URL(value, `${base}/`);
  } catch {
    return null;
  }
  const onGitLab = !scheme || (ctx.gitlabOrigin !== null && url.origin === ctx.gitlabOrigin);
  if (onGitLab) {
    const upload = UPLOAD_PATH.exec(url.pathname);
    if (upload) {
      let filename = upload[2]!;
      try {
        filename = encodeURIComponent(decodeURIComponent(filename));
      } catch {
        return null;
      }
      return `/api/review-views/${encodeURIComponent(ctx.viewId)}/attachments/${upload[1]}/${filename}`;
    }
    if (!scheme && ctx.gitlabOrigin === null) return null;
  }
  return url.toString();
}


/** Both ends must belong to one run, so a range cannot include unrelated intervening changes. */
export function comparisonAnchors(
  runs: Extract<ReviewViewDiffResponse, { status: "READY" }>["commentRuns"],
  sameHeadFiles?: ReadonlyMap<string, string>,
) {
  type Run = [hunk: string, source: number[], target: number[]];
  const forward = new Map<string, Run[]>();
  const reverse = new Map<string, Run[]>();
  const reverseFiles = new Map<string, string>();
  if (sameHeadFiles) {
    for (const [compFileId, fullFileId] of sameHeadFiles) reverseFiles.set(fullFileId, compFileId);
  }
  for (const [id, groups] of Object.entries(runs ?? {})) {
    forward.set(id, groups);
    for (const [fullId, source, target] of groups) {
      const back = reverse.get(fullId) ?? [];
      back.push([id, target, source]);
      reverse.set(fullId, back);
    }
  }
  function translate(
    index: Map<string, Run[]>,
    fileMap: ReadonlyMap<string, string> | undefined,
    anchor: ReviewViewCommentAnchor,
  ): ReviewViewCommentAnchor | null {
    if (!anchor.hunkId) {
      if (!anchor.fileId || !fileMap || anchor.side !== "new") return null;
      const targetFileId = fileMap.get(anchor.fileId);
      if (!targetFileId) return null;
      return { ...anchor, fileId: targetFileId };
    }
    const start = anchor.side === "old" ? -anchor.line : anchor.line;
    const end = (anchor.endSide ?? anchor.side) === "old" ? -(anchor.endLine ?? anchor.line) : anchor.endLine ?? anchor.line;
    for (const [hunkId, source, target] of index.get(anchor.hunkId) ?? []) {
      const first = source.indexOf(start);
      if (first < 0) continue;
      const last = source.indexOf(end, first);
      if (last < 0) continue;
      const from = target[first]!;
      const to = target[last]!;
      const result: ReviewViewCommentAnchor = { hunkId, side: from < 0 ? "old" : "new", line: Math.abs(from) };
      if (last > first) {
        result.endLine = Math.abs(to);
        if ((to < 0) !== (from < 0)) result.endSide = to < 0 ? "old" : "new";
      }
      return result;
    }
    return null;
  }
  return {
    toFull: (anchor: ReviewViewCommentAnchor) => translate(forward, sameHeadFiles, anchor),
    visible<T extends ReviewViewDraft | ReviewViewDiscussion>(items: T[]): T[] {
      return items.flatMap((item): T[] => {
        if (item.outdated) return [];
        if (!item.anchor) return "draftId" in item && item.discussionId ? [item] : [];
        const anchor = translate(reverse, reverseFiles, item.anchor);
        return anchor ? [{ ...item, anchor }] : [];
      });
    },
  };
}

/** A selection change remounts the field. Keep the buffer alive only for this comment. */
export function createCommentBuffer() {
  let state = { text: "", uploads: 0 };
  const listeners = new Set<() => void>();
  const update = (next: typeof state) => {
    state = next;
    for (const notify of listeners) notify();
  };
  return {
    snapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    setText: (text: string) => update({ ...state, text }),
    uploading: (active: boolean) => update({ ...state, uploads: state.uploads + (active ? 1 : -1) }),
  };
}

export type CommentBuffer = ReturnType<typeof createCommentBuffer>;
