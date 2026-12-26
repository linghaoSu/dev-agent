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
 * Reverse (reading discussions): a position names a hunk or an unchanged
 * gap. Gaps have no stored text, so carrying one across revisions requires
 * a shared file revision. An outdated position still names its file if known.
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

export interface PositionCarrySource {
  diff: DiffSnapshot;
  /** `sourceHunkId -> currentHunkId` along the view's `lineage.same` chain. */
  sameHunkIds?: ReadonlyMap<string, string>;
}

export function positionToAnchor(diff: DiffSnapshot | undefined, position: GitLabDiscussionNotePosition): ReverseAnchor {
  if (!diff) return { outdated: true };
  const file = findDiffFile(diff, position);
  if (!file) return { outdated: true };
  const fileRef = { fileId: file.fileId };
  if (position.head_sha !== diff.headSha || position.base_sha !== diff.baseSha) {
    return { outdated: true, file: fileRef };
  }
  const end = locate(file, position.old_line, position.new_line);
  if (end) {
    const startPoint = position.line_range?.start;
    const start = startPoint ? locate(file, startPoint.old_line, startPoint.new_line) : undefined;
    return { outdated: false, anchor: buildAnchor(end, start), file: fileRef };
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

/**
 * Maps a GitLab diff position onto `diff`, preserving positions written on an
 * earlier commit whenever the commented line(s) can still be located safely in
 * `diff` (through the earlier view's `lineage.same` chain, line/context match,
 * or a matching unchanged side).
 */
export function carryPositionToAnchor(
  diff: DiffSnapshot | undefined,
  position: GitLabDiscussionNotePosition,
  source?: PositionCarrySource,
): ReverseAnchor {
  if (!diff) return { outdated: true };
  if (position.head_sha === diff.headSha && position.base_sha === diff.baseSha) {
    return positionToAnchor(diff, position);
  }
  const sourceFile = source ? findDiffFile(source.diff, position) : undefined;
  const targetFile = findDiffFile(diff, position) ?? (sourceFile ? findDiffFileByPaths(diff, sourceFile.oldPath, sourceFile.newPath) : undefined);
  if (!targetFile) return { outdated: true };
  const fileRef = { fileId: targetFile.fileId };

  const carried = source && sourceFile
    ? carryFromSourceFile(sourceFile, targetFile, position, source.sameHunkIds)
    : carryWithoutSource(diff, targetFile, position);
  const anchor = carried ?? carryGap(diff, targetFile, position, source, sourceFile);
  return anchor ? { outdated: false, anchor, file: fileRef } : { outdated: true, file: fileRef };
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
  // The omitted tail can contain further changes, so its line offset is unknown.
  const last = file.hunks.at(-1);
  if (!last || file.binary || file.change === "added") return undefined;
  if (file.truncated && line >= (side === "old" ? last.oldStart + last.oldLines : last.newStart + last.newLines)) return undefined;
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

function findDiffFile(diff: DiffSnapshot, position: GitLabDiscussionNotePosition): DiffFile | undefined {
  return findDiffFileByPaths(diff, position.old_path, position.new_path);
}

function findDiffFileByPaths(
  diff: DiffSnapshot,
  oldPath: string | null | undefined,
  newPath: string | null | undefined,
): DiffFile | undefined {
  return diff.files.find((candidate) =>
    (newPath != null && candidate.newPath === newPath) ||
    (oldPath != null && candidate.oldPath === oldPath));
}

function buildAnchor(end: LocatedLine, start?: LocatedLine): ReviewViewCommentAnchor {
  const anchor: ReviewViewCommentAnchor = { hunkId: end.hunk.hunkId, ...sideAndLine(end) };
  if (start && start.hunk === end.hunk && start.index < end.index) {
    const first = sideAndLine(start);
    anchor.side = first.side;
    anchor.line = first.line;
    const last = sideAndLine(end);
    anchor.endLine = last.line;
    if (last.side !== first.side) anchor.endSide = last.side;
  }
  return anchor;
}

function normalizedText(text: string): string {
  return text.replace(/\s+$/u, "");
}

function carryGap(
  diff: DiffSnapshot,
  file: DiffFile,
  position: GitLabDiscussionNotePosition,
  source?: PositionCarrySource,
  sourceFile?: DiffFile,
): ReviewViewCommentAnchor | undefined {
  const sameBase = position.base_sha === diff.baseSha && position.old_path === file.oldPath;
  const sameHead = position.head_sha === diff.headSha && position.new_path === file.newPath;
  if (!sameBase && !sameHead) return undefined;
  const start = position.line_range?.start;
  if (source && sourceFile) {
    // A view found by head alone may describe a different base and offset.
    if (source.diff.baseSha !== position.base_sha || source.diff.headSha !== position.head_sha) return undefined;
    if (sameBase ? sourceFile.oldPath !== file.oldPath : sourceFile.newPath !== file.newPath) return undefined;
    const end = locateUnchangedPosition(sourceFile, position.old_line, position.new_line);
    if (!end) return undefined;
    if (start) {
      const first = locateUnchangedPosition(sourceFile, start.old_line, start.new_line);
      if (!first || first.line >= end.line || hunkBetween(sourceFile, first.line, end.line)) return undefined;
    }
  }
  // With only a shared base, an old-only position names a deletion, not a gap.
  if (position.new_line == null || (start && start.new_line == null)) return undefined;
  const side = sameBase ? "old" : "new";
  const endLine = sameBase ? position.old_line : position.new_line;
  const firstLine = start ? (sameBase ? start.old_line : start.new_line) : endLine;
  if (firstLine == null || endLine == null || (start && firstLine >= endLine)) return undefined;
  const end = locateUnchangedSide(file, side, endLine);
  if (end && file.change !== "deleted") {
    const first = start ? locateUnchangedSide(file, side, firstLine) : end;
    if (!first || hunkBetween(file, first.order, end.order)) return undefined;
    return { fileId: file.fileId, side: "new", line: first.order, ...(start ? { endLine: end.order } : {}) };
  }
  // A nearby edit may have brought the entire gap selection into hunk context.
  const last = locate(file, sameBase ? endLine : undefined, sameHead ? endLine : undefined);
  if (last?.line.kind !== "context") return undefined;
  if (!start) return buildAnchor(last);
  const first = lineInHunk(file, last.hunk, side, firstLine);
  if (!first || !hunkLines(last.hunk).slice(first.index, last.index + 1).every((line) => line.kind === "context")) return undefined;
  return buildAnchor(last, first);
}

function carryFromSourceFile(
  sourceFile: DiffFile,
  targetFile: DiffFile,
  position: GitLabDiscussionNotePosition,
  sameHunkIds?: ReadonlyMap<string, string>,
): ReviewViewCommentAnchor | undefined {
  const sourceEnd = locate(sourceFile, position.old_line, position.new_line);
  if (!sourceEnd) return undefined;
  const startPoint = position.line_range?.start;
  const rawStart = startPoint ? locate(sourceFile, startPoint.old_line, startPoint.new_line) : undefined;
  const sourceStart = rawStart && rawStart.hunk === sourceEnd.hunk && rawStart.index < sourceEnd.index ? rawStart : undefined;
  const sourceRows = walk(sourceFile, sourceEnd.hunk);

  const mappedHunkId = sameHunkIds?.get(sourceEnd.hunk.hunkId);
  const sameHunk = mappedHunkId ? targetFile.hunks.find((candidate) => candidate.hunkId === mappedHunkId) : undefined;
  if (sameHunk) {
    const targetRows = walk(targetFile, sameHunk);
    const targetEnd = mapLineInSameHunk(sourceRows, targetRows, sourceEnd);
    const targetStart = sourceStart ? mapLineInSameHunk(sourceRows, targetRows, sourceStart) : undefined;
    if (targetEnd && (!sourceStart || (targetStart && targetStart.index < targetEnd.index))) {
      return buildAnchor(targetEnd, targetStart);
    }
  }

  const targetHunksRows = targetFile.hunks.map((hunk) => walk(targetFile, hunk));
  const targetEnd = findMatchingLineInFile(sourceRows, sourceEnd, targetHunksRows);
  if (!targetEnd) return undefined;
  if (!sourceStart) return buildAnchor(targetEnd);
  const targetStart = findMatchingLineInFile(sourceRows, sourceStart, targetHunksRows);
  if (!targetStart || targetStart.hunk !== targetEnd.hunk || targetStart.index >= targetEnd.index) return undefined;
  return buildAnchor(targetEnd, targetStart);
}

function mapLineInSameHunk(
  sourceRows: readonly LocatedLine[],
  targetRows: readonly LocatedLine[],
  sourceLine: LocatedLine,
): LocatedLine | undefined {
  const text = normalizedText(sourceLine.line.text);
  if (sourceLine.line.kind !== "context") {
    let ordinal = 0;
    for (let index = 0; index < sourceLine.index; index += 1) {
      if (sourceRows[index]!.line.kind !== "context") ordinal += 1;
    }
    const targetNonContext = targetRows.filter((row) => row.line.kind !== "context");
    const candidate = targetNonContext[ordinal];
    if (candidate && candidate.line.kind === sourceLine.line.kind && normalizedText(candidate.line.text) === text) {
      return candidate;
    }
    return undefined;
  }

  let nearestIdx: number | undefined;
  let nearestOrdinal = -1;
  let ordinal = 0;
  for (let index = 0; index < sourceRows.length; index += 1) {
    if (sourceRows[index]!.line.kind === "context") continue;
    if (nearestIdx === undefined || Math.abs(index - sourceLine.index) < Math.abs(nearestIdx - sourceLine.index)) {
      nearestIdx = index;
      nearestOrdinal = ordinal;
    }
    ordinal += 1;
  }
  if (nearestIdx !== undefined) {
    const targetNonContext = targetRows.filter((row) => row.line.kind !== "context");
    const targetAnchor = targetNonContext[nearestOrdinal];
    if (targetAnchor) {
      const expectedIdx = targetAnchor.index + (sourceLine.index - nearestIdx);
      const direct = targetRows[expectedIdx];
      if (direct && direct.line.kind === "context" && normalizedText(direct.line.text) === text) {
        return direct;
      }
      const candidates = targetRows.filter((row) => row.line.kind === "context" && normalizedText(row.line.text) === text);
      if (candidates.length === 1) return candidates[0];
      if (candidates.length > 1) {
        let best: LocatedLine | undefined;
        let bestDist = Number.POSITIVE_INFINITY;
        let tied = false;
        for (const candidate of candidates) {
          const dist = Math.abs(candidate.index - expectedIdx);
          if (dist < bestDist) {
            best = candidate;
            bestDist = dist;
            tied = false;
          } else if (dist === bestDist) {
            tied = true;
          }
        }
        return tied ? undefined : best;
      }
    }
  }
  return undefined;
}

interface LineCandidate {
  row: LocatedLine;
  prev1Match: boolean;
  next1Match: boolean;
  outerMatches: number;
  distance: number;
}

function lineDistance(source: DiffLine, target: DiffLine): number {
  if (source.newLine !== undefined && target.newLine !== undefined) return Math.abs(target.newLine - source.newLine);
  if (source.oldLine !== undefined && target.oldLine !== undefined) return Math.abs(target.oldLine - source.oldLine);
  return Number.MAX_SAFE_INTEGER;
}

function pickUniqueBest(candidates: readonly LineCandidate[]): LocatedLine | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0]!.row;
  const maxOuter = Math.max(...candidates.map((candidate) => candidate.outerMatches));
  const bestOuter = candidates.filter((candidate) => candidate.outerMatches === maxOuter);
  if (bestOuter.length === 1) return bestOuter[0]!.row;
  const minDistance = Math.min(...bestOuter.map((candidate) => candidate.distance));
  const closest = bestOuter.filter((candidate) => candidate.distance === minDistance);
  return closest.length === 1 ? closest[0]!.row : undefined;
}

function findMatchingLineInFile(
  sourceRows: readonly LocatedLine[],
  sourceLine: LocatedLine,
  targetHunksRows: readonly (readonly LocatedLine[])[],
): LocatedLine | undefined {
  const text = normalizedText(sourceLine.line.text);
  const prev1 = sourceRows[sourceLine.index - 1];
  const next1 = sourceRows[sourceLine.index + 1];
  const prev2 = sourceRows[sourceLine.index - 2];
  const next2 = sourceRows[sourceLine.index + 2];
  const prev1Text = prev1 ? normalizedText(prev1.line.text) : undefined;
  const next1Text = next1 ? normalizedText(next1.line.text) : undefined;
  const prev2Text = prev2 ? normalizedText(prev2.line.text) : undefined;
  const next2Text = next2 ? normalizedText(next2.line.text) : undefined;

  const candidates: LineCandidate[] = [];
  for (const targetRows of targetHunksRows) {
    for (let index = 0; index < targetRows.length; index += 1) {
      const row = targetRows[index]!;
      if (row.line.kind !== sourceLine.line.kind || normalizedText(row.line.text) !== text) continue;
      const tPrev1 = targetRows[index - 1];
      const tNext1 = targetRows[index + 1];
      const tPrev2 = targetRows[index - 2];
      const tNext2 = targetRows[index + 2];
      const prev1Match = prev1Text !== undefined && tPrev1 !== undefined && normalizedText(tPrev1.line.text) === prev1Text;
      const next1Match = next1Text !== undefined && tNext1 !== undefined && normalizedText(tNext1.line.text) === next1Text;
      const prev2Match = prev1Match && prev2Text !== undefined && tPrev2 !== undefined && normalizedText(tPrev2.line.text) === prev2Text;
      const next2Match = next1Match && next2Text !== undefined && tNext2 !== undefined && normalizedText(tNext2.line.text) === next2Text;
      candidates.push({
        row,
        prev1Match,
        next1Match,
        outerMatches: (prev2Match ? 1 : 0) + (next2Match ? 1 : 0),
        distance: lineDistance(sourceLine.line, row.line),
      });
    }
  }
  if (candidates.length === 0) return undefined;

  if (prev1 && next1) {
    const both = candidates.filter((candidate) => candidate.prev1Match && candidate.next1Match);
    if (both.length > 0) return pickUniqueBest(both);
    const either = candidates.filter((candidate) => candidate.prev1Match || candidate.next1Match);
    if (either.length === 1) return either[0]!.row;
    const eitherExact = either.filter((candidate) => candidate.distance === 0);
    if (eitherExact.length === 1) return eitherExact[0]!.row;
    if (candidates.length === 1 && candidates[0]!.distance === 0) return candidates[0]!.row;
    return undefined;
  }

  if (prev1 || next1) {
    const sideMatched = candidates.filter((candidate) => (prev1 ? candidate.prev1Match : candidate.next1Match));
    if (sideMatched.length > 0) return pickUniqueBest(sideMatched);
    if (candidates.length === 1 && candidates[0]!.distance === 0) return candidates[0]!.row;
    return undefined;
  }

  if (candidates.length === 1) return candidates[0]!.row;
  const exact = candidates.filter((candidate) => candidate.distance === 0);
  return exact.length === 1 ? exact[0]!.row : undefined;
}

function carryWithoutSource(
  diff: DiffSnapshot,
  targetFile: DiffFile,
  position: GitLabDiscussionNotePosition,
): ReviewViewCommentAnchor | undefined {
  const startPoint = position.line_range?.start;
  if (position.head_sha === diff.headSha && position.new_line != null) {
    const end = locate(targetFile, undefined, position.new_line);
    if (!end) return undefined;
    if (!startPoint) return buildAnchor(end);
    if (startPoint.new_line == null) return undefined;
    const start = locate(targetFile, undefined, startPoint.new_line);
    if (!start || start.hunk !== end.hunk || start.index >= end.index) return undefined;
    return buildAnchor(end, start);
  }
  if (position.base_sha === diff.baseSha && position.old_line != null && position.new_line == null) {
    const end = locate(targetFile, position.old_line, undefined);
    if (!end || end.line.kind !== "del") return undefined;
    if (!startPoint) return buildAnchor(end);
    if (startPoint.old_line == null || startPoint.new_line != null) return undefined;
    const start = locate(targetFile, startPoint.old_line, undefined);
    if (!start || start.line.kind !== "del" || start.hunk !== end.hunk || start.index >= end.index) return undefined;
    return buildAnchor(end, start);
  }
  return undefined;
}
