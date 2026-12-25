import { createHash } from "node:crypto";

import type {
  GitLabDiscussionLineRangePoint,
  GitLabDiscussionNotePosition,
  GitLabDiscussionPosition,
} from "@ci-agent/gitlab";
import type { DiffFile, DiffHunk, DiffLine, DiffSnapshot, ReviewViewCommentAnchor } from "@ci-agent/shared";
import { hunkLines, oldOffsetAt } from "@ci-agent/shared";

/**
 * §13.5 anchor mapping between a review view's DiffSnapshot and GitLab diff
 * positions, both ways. Pure functions; the routes in
 * `modules/review-view/http/comments.ts` call them.
 *
 * Forward (new comment): `{ hunkId, side, line, endLine? }` names lines of one
 * hunk. The GitLab position takes the snapshot's three shas and both paths; an
 * added line carries only `new_line`, a deleted line only `old_line`, a
 * context line both. A range becomes `line_range` with GitLab line codes, and
 * the position's own line is the range's last line, as GitLab's own UI sends
 * it.
 *
 * Reverse (reading discussions): a position anchors on this view only when its
 * `base_sha` and `head_sha` are the snapshot's and its lines are lines of a
 * hunk of the same file. Anything else is `outdated`, still pointing at the
 * file when the path is in the view.
 */

interface LocatedLine {
  file: DiffFile;
  hunk: DiffHunk;
  index: number;
  line: DiffLine;
  /** GitLab's diff-parser counters at this line: both are set for every line. */
  oldPos: number;
  newPos: number;
}

export type AnchorError =
  | "hunk_not_found"
  | "file_not_found"
  | "line_not_found"
  | "range_reversed"
  | "range_crosses_hunk";

export type PositionResult =
  | { ok: true; position: GitLabDiscussionPosition }
  | { ok: false; error: AnchorError; message: string };

export function anchorToPosition(diff: DiffSnapshot, anchor: ReviewViewCommentAnchor): PositionResult {
  if (!anchor.hunkId) {
    return fileAnchorToPosition(diff, anchor);
  }
  const found = findHunk(diff, anchor.hunkId);
  if (!found) return { ok: false, error: "hunk_not_found", message: `本视图没有 hunk ${anchor.hunkId}` };
  const { file, hunk } = found;
  const start = lineInHunk(file, hunk, anchor.side, anchor.line);
  if (!start) {
    return { ok: false, error: "line_not_found", message: `${anchor.hunkId} 中没有 ${anchor.side} 侧第 ${anchor.line} 行` };
  }
  let end = start;
  if (anchor.endLine !== undefined) {
    const endSide = anchor.endSide ?? anchor.side;
    const located = lineInHunk(file, hunk, endSide, anchor.endLine);
    if (!located) {
      // The line exists elsewhere in the file: the range would leave its hunk.
      const elsewhere = file.hunks.some((other) => other !== hunk && lineInHunk(file, other, endSide, anchor.endLine!));
      return elsewhere
        ? { ok: false, error: "range_crosses_hunk", message: "多行评论的范围不能跨 hunk" }
        : { ok: false, error: "line_not_found", message: `${anchor.hunkId} 中没有 ${endSide} 侧第 ${anchor.endLine} 行` };
    }
    if (located.index < start.index) {
      return { ok: false, error: "range_reversed", message: "多行评论的结束行在起始行之前" };
    }
    end = located;
  }
  const position: GitLabDiscussionPosition = {
    baseSha: diff.baseSha,
    startSha: diff.startSha,
    headSha: diff.headSha,
    // GitLab wants both paths even for added / deleted files.
    oldPath: file.oldPath ?? file.newPath ?? "",
    newPath: file.newPath ?? file.oldPath ?? "",
    ...positionLines(end.line),
  };
  if (end !== start) {
    position.lineRange = { start: rangePoint(start), end: rangePoint(end) };
  }
  return { ok: true, position };
}

interface UnchangedPoint {
  oldLine?: number;
  newLine?: number;
  oldPos: number;
  newPos: number;
  order: number;
}

function fileAnchorToPosition(diff: DiffSnapshot, anchor: ReviewViewCommentAnchor): PositionResult {
  if (!anchor.fileId) {
    return { ok: false, error: "file_not_found", message: "anchor 缺少 hunkId 或 fileId" };
  }
  const file = diff.files.find((candidate) => candidate.fileId === anchor.fileId);
  if (!file) return { ok: false, error: "file_not_found", message: `本视图没有文件 ${anchor.fileId}` };
  if (file.binary || file.change === "added") {
    return { ok: false, error: "line_not_found", message: `文件 ${anchor.fileId} 不支持在未改动行添加评论` };
  }
  const start = locateUnchangedSide(file, anchor.side, anchor.line);
  if (!start) {
    return { ok: false, error: "line_not_found", message: `${anchor.fileId} 中没有可评论的未改动 ${anchor.side} 侧第 ${anchor.line} 行` };
  }
  let end = start;
  if (anchor.endLine !== undefined) {
    const endSide = anchor.endSide ?? anchor.side;
    const located = locateUnchangedSide(file, endSide, anchor.endLine);
    if (!located) {
      return { ok: false, error: "line_not_found", message: `${anchor.fileId} 中没有可评论的未改动 ${endSide} 侧第 ${anchor.endLine} 行` };
    }
    if (located.order < start.order) {
      return { ok: false, error: "range_reversed", message: "多行评论的结束行在起始行之前" };
    }
    if (hunkBetween(file, start.order, located.order)) {
      return { ok: false, error: "range_crosses_hunk", message: "多行评论的范围不能跨 hunk" };
    }
    end = located;
  }
  const path = file.newPath ?? file.oldPath ?? "";
  const position: GitLabDiscussionPosition = {
    baseSha: diff.baseSha,
    startSha: diff.startSha,
    headSha: diff.headSha,
    oldPath: file.oldPath ?? file.newPath ?? "",
    newPath: file.newPath ?? file.oldPath ?? "",
    ...(end.oldLine !== undefined ? { oldLine: end.oldLine } : {}),
    ...(end.newLine !== undefined ? { newLine: end.newLine } : {}),
  };
  if (end !== start) {
    position.lineRange = {
      start: unchangedRangePoint(path, start),
      end: unchangedRangePoint(path, end),
    };
  }
  return { ok: true, position };
}

export interface ReverseAnchor {
  outdated: boolean;
  anchor?: ReviewViewCommentAnchor;
  file?: { fileId: string };
}

export function positionToAnchor(diff: DiffSnapshot | undefined, position: GitLabDiscussionNotePosition): ReverseAnchor {
  if (!diff) return { outdated: true };
  const file = diff.files.find((candidate) =>
    (position.new_path != null && candidate.newPath === position.new_path) ||
    (position.old_path != null && candidate.oldPath === position.old_path));
  if (!file) return { outdated: true };
  const fileRef = { fileId: file.fileId };
  if (position.head_sha !== diff.headSha || position.base_sha !== diff.baseSha) {
    return { outdated: true, file: fileRef };
  }
  const end = locate(file, position.old_line, position.new_line);
  if (end) {
    const startPoint = position.line_range?.start;
    const start = startPoint ? locate(file, startPoint.old_line, startPoint.new_line) : undefined;
    const anchor: ReviewViewCommentAnchor = { hunkId: end.hunk.hunkId, ...sideAndLine(end) };
    if (start && start.hunk === end.hunk && start.index < end.index) {
      const first = sideAndLine(start);
      anchor.side = first.side;
      anchor.line = first.line;
      const last = sideAndLine(end);
      anchor.endLine = last.line;
      if (last.side !== first.side) anchor.endSide = last.side;
    }
    return { outdated: false, anchor, file: fileRef };
  }
  const unchangedEnd = locateUnchangedPosition(file, position.old_line, position.new_line);
  if (!unchangedEnd) return { outdated: true, file: fileRef };
  const startPoint = position.line_range?.start;
  const unchangedStart = startPoint ? locateUnchangedPosition(file, startPoint.old_line, startPoint.new_line) : undefined;
  const anchor: ReviewViewCommentAnchor = {
    fileId: file.fileId,
    side: unchangedEnd.side,
    line: unchangedEnd.line,
  };
  if (unchangedStart && unchangedStart.side === unchangedEnd.side && unchangedStart.line < unchangedEnd.line && !hunkBetween(file, unchangedStart.line, unchangedEnd.line)) {
    anchor.line = unchangedStart.line;
    anchor.endLine = unchangedEnd.line;
  }
  return { outdated: false, anchor, file: fileRef };
}

/** GitLab's `line_code`: `sha1(path)_<old position>_<new position>`. */
export function gitlabLineCode(path: string, oldPos: number, newPos: number): string {
  return `${createHash("sha1").update(path).digest("hex")}_${oldPos}_${newPos}`;
}

function findHunk(diff: DiffSnapshot, hunkId: string): { file: DiffFile; hunk: DiffHunk } | undefined {
  for (const file of diff.files) {
    const hunk = file.hunks.find((candidate) => candidate.hunkId === hunkId);
    if (hunk) return { file, hunk };
  }
  return undefined;
}

/**
 * Walks the hunk the way GitLab's diff parser does: both counters start at the
 * header's starts; `+` advances new, `-` advances old, context both. Each line
 * keeps the counters it was reached with, which is what line codes use.
 */
function walk(file: DiffFile, hunk: DiffHunk): LocatedLine[] {
  let oldPos = hunk.oldStart;
  let newPos = hunk.newStart;
  return hunkLines(hunk).map((line, index) => {
    const located = { file, hunk, index, line, oldPos, newPos };
    if (line.kind === "add") newPos += 1;
    else if (line.kind === "del") oldPos += 1;
    else {
      oldPos += 1;
      newPos += 1;
    }
    return located;
  });
}

function lineInHunk(file: DiffFile, hunk: DiffHunk, side: "old" | "new", lineNumber: number): LocatedLine | undefined {
  return walk(file, hunk).find(({ line }) => (side === "new" ? line.newLine : line.oldLine) === lineNumber);
}

/**
 * The line a GitLab position names: both numbers → that context line; only
 * `new_line` → the added (or context) line; only `old_line` → the deleted (or
 * context) line.
 */
function locate(file: DiffFile, oldLine: number | null | undefined, newLine: number | null | undefined): LocatedLine | undefined {
  if (oldLine == null && newLine == null) return undefined;
  for (const hunk of file.hunks) {
    const found = walk(file, hunk).find(({ line }) =>
      (newLine == null || line.newLine === newLine) &&
      (oldLine == null || line.oldLine === oldLine));
    if (found) return found;
  }
  return undefined;
}

function sideAndLine(located: LocatedLine): { side: "old" | "new"; line: number } {
  return located.line.newLine !== undefined
    ? { side: "new", line: located.line.newLine }
    : { side: "old", line: located.line.oldLine! };
}

function positionLines(line: DiffLine): { oldLine?: number; newLine?: number } {
  return {
    ...(line.oldLine !== undefined ? { oldLine: line.oldLine } : {}),
    ...(line.newLine !== undefined ? { newLine: line.newLine } : {}),
  };
}

function rangePoint(located: LocatedLine): GitLabDiscussionLineRangePoint {
  const path = located.file.newPath ?? located.file.oldPath ?? "";
  return {
    lineCode: gitlabLineCode(path, located.oldPos, located.newPos),
    type: located.line.kind === "add" ? "new" : "old",
    ...positionLines(located.line),
  };
}

function insideHunk(file: DiffFile, side: "old" | "new", line: number): boolean {
  return file.hunks.some((hunk) => {
    const start = side === "old" ? hunk.oldStart : hunk.newStart;
    const count = side === "old" ? hunk.oldLines : hunk.newLines;
    return count > 0 && line >= start && line < start + count;
  });
}

function oldLineToNewLine(file: DiffFile, oldLine: number): number {
  let offset = 0;
  for (const hunk of file.hunks) {
    if (hunk.oldStart + hunk.oldLines > oldLine) break;
    offset = hunk.oldStart + hunk.oldLines - (hunk.newStart + hunk.newLines);
  }
  return oldLine - offset;
}

function locateUnchangedSide(file: DiffFile, side: "old" | "new", line: number): UnchangedPoint | undefined {
  if (!Number.isSafeInteger(line) || line < 1) return undefined;
  if (file.change === "deleted") {
    if (side !== "old") return undefined;
    if (file.oldLineCount != null && line > file.oldLineCount) return undefined;
    if (insideHunk(file, "old", line)) return undefined;
    return { oldLine: line, oldPos: line, newPos: 0, order: line };
  }
  const newLine = side === "new" ? line : oldLineToNewLine(file, line);
  if (newLine < 1 || (file.newLineCount != null && newLine > file.newLineCount)) return undefined;
  if (insideHunk(file, "new", newLine)) return undefined;
  const oldLine = newLine + oldOffsetAt(file, newLine);
  if (oldLine < 1 || (file.oldLineCount != null && oldLine > file.oldLineCount)) return undefined;
  if (insideHunk(file, "old", oldLine)) return undefined;
  if (side === "old" && oldLine !== line) return undefined;
  return { oldLine, newLine, oldPos: oldLine, newPos: newLine, order: newLine };
}

function locateUnchangedPosition(
  file: DiffFile,
  oldLine: number | null | undefined,
  newLine: number | null | undefined,
): { side: "old" | "new"; line: number } | undefined {
  if (file.binary || file.change === "added") return undefined;
  if (file.change === "deleted") {
    if (oldLine == null || newLine != null) return undefined;
    const found = locateUnchangedSide(file, "old", oldLine);
    return found ? { side: "old", line: oldLine } : undefined;
  }
  if (newLine == null) return undefined;
  const found = locateUnchangedSide(file, "new", newLine);
  if (!found) return undefined;
  if (oldLine != null && found.oldLine !== oldLine) return undefined;
  return { side: "new", line: newLine };
}

function hunkBetween(file: DiffFile, startOrder: number, endOrder: number): boolean {
  const deleted = file.change === "deleted";
  return file.hunks.some((hunk) => {
    const start = deleted ? hunk.oldStart : hunk.newStart;
    const count = deleted ? hunk.oldLines : hunk.newLines;
    return count > 0 && start > startOrder && start < endOrder;
  });
}

function unchangedRangePoint(path: string, point: UnchangedPoint): GitLabDiscussionLineRangePoint {
  return {
    lineCode: gitlabLineCode(path, point.oldPos, point.newPos),
    type: "old",
    ...(point.oldLine !== undefined ? { oldLine: point.oldLine } : {}),
    ...(point.newLine !== undefined ? { newLine: point.newLine } : {}),
  };
}
