import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { GitLabDiscussionNotePosition, GitLabDiscussionPosition } from "../packages/gitlab/src/index.ts";
import type { DiffSnapshot, ReviewViewCommentAnchor } from "../packages/shared/src/index.ts";
import { anchorToPosition, carryPositionToAnchor, gitlabLineCode, positionToAnchor } from "../apps/server/src/modules/review-view/anchor.ts";

/** review-view-design §13.5: anchors ⇄ GitLab diff positions. */

const BASE = "b".repeat(40);
const START = "s".repeat(40);
const HEAD = "h".repeat(40);

const diff: DiffSnapshot = {
  baseSha: BASE,
  startSha: START,
  headSha: HEAD,
  truncated: false,
  files: [
    {
      fileId: "f1", oldPath: "src/a.ts", newPath: "src/a.ts", change: "modified", binary: false, generated: false,
      additions: 2, deletions: 2, truncated: false, oldLineCount: 60, newLineCount: 60,
      hunks: [
        {
          hunkId: "f1.h1", oldStart: 10, oldLines: 4, newStart: 10, newLines: 3, header: "function a()",
          lines: [
            { kind: "context", oldLine: 10, newLine: 10, text: "a" },
            { kind: "del", oldLine: 11, text: "b" },
            { kind: "del", oldLine: 12, text: "c" },
            { kind: "add", newLine: 11, text: "B" },
            { kind: "context", oldLine: 13, newLine: 12, text: "d" },
          ],
        },
        {
          hunkId: "f1.h2", oldStart: 40, oldLines: 2, newStart: 39, newLines: 3, header: "",
          lines: [
            { kind: "context", oldLine: 40, newLine: 39, text: "x" },
            { kind: "add", newLine: 40, text: "y" },
            { kind: "context", oldLine: 41, newLine: 41, text: "z" },
          ],
        },
      ],
    },
    {
      fileId: "f2", oldPath: null, newPath: "src/new.ts", change: "added", binary: false, generated: false,
      additions: 3, deletions: 0, truncated: false, oldLineCount: null, newLineCount: 3,
      hunks: [{
        hunkId: "f2.h1", oldStart: 0, oldLines: 0, newStart: 1, newLines: 3, header: "",
        lines: [
          { kind: "add", newLine: 1, text: "1" },
          { kind: "add", newLine: 2, text: "2" },
          { kind: "add", newLine: 3, text: "3" },
        ],
      }],
    },
    {
      fileId: "f3", oldPath: "old.ts", newPath: null, change: "deleted", binary: false, generated: false,
      additions: 0, deletions: 2, truncated: false, oldLineCount: 2, newLineCount: null,
      hunks: [{
        hunkId: "f3.h1", oldStart: 1, oldLines: 2, newStart: 0, newLines: 0, header: "",
        lines: [
          { kind: "del", oldLine: 1, text: "1" },
          { kind: "del", oldLine: 2, text: "2" },
        ],
      }],
    },
  ],
};

const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");
const refs = { baseSha: BASE, startSha: START, headSha: HEAD };

function position(anchor: ReviewViewCommentAnchor): GitLabDiscussionPosition {
  const result = anchorToPosition(diff, anchor);
  if (!result.ok) throw new Error(result.message);
  return result.position;
}

/** What GitLab hands back for a position we created. */
function asNotePosition(value: GitLabDiscussionPosition): GitLabDiscussionNotePosition {
  return {
    base_sha: value.baseSha, start_sha: value.startSha, head_sha: value.headSha, position_type: "text",
    old_path: value.oldPath, new_path: value.newPath, old_line: value.oldLine, new_line: value.newLine,
    ...(value.lineRange ? {
      line_range: {
        start: { line_code: value.lineRange.start.lineCode, type: value.lineRange.start.type, old_line: value.lineRange.start.oldLine, new_line: value.lineRange.start.newLine },
        end: { line_code: value.lineRange.end.lineCode, type: value.lineRange.end.type, old_line: value.lineRange.end.oldLine, new_line: value.lineRange.end.newLine },
      },
    } : {}),
  };
}

describe("anchorToPosition", () => {
  it("puts only new_line on an added line, with the snapshot's shas and both paths", () => {
    expect(position({ hunkId: "f1.h1", side: "new", line: 11 })).toEqual({
      ...refs, oldPath: "src/a.ts", newPath: "src/a.ts", newLine: 11,
    });
  });

  it("puts only old_line on a deleted line", () => {
    expect(position({ hunkId: "f1.h1", side: "old", line: 12 })).toEqual({
      ...refs, oldPath: "src/a.ts", newPath: "src/a.ts", oldLine: 12,
    });
  });

  it("puts both lines on a context line, whichever side names it", () => {
    const expected = { ...refs, oldPath: "src/a.ts", newPath: "src/a.ts", oldLine: 13, newLine: 12 };
    expect(position({ hunkId: "f1.h1", side: "new", line: 12 })).toEqual(expected);
    expect(position({ hunkId: "f1.h1", side: "old", line: 13 })).toEqual(expected);
  });

  it("fills both paths for added and deleted files", () => {
    expect(position({ hunkId: "f2.h1", side: "new", line: 2 })).toMatchObject({ oldPath: "src/new.ts", newPath: "src/new.ts", newLine: 2 });
    expect(position({ hunkId: "f3.h1", side: "old", line: 1 })).toMatchObject({ oldPath: "old.ts", newPath: "old.ts", oldLine: 1 });
  });

  it("turns a range into line_range with GitLab line codes; the position line is the last line", () => {
    // From the deleted "b" (old 11) to the added "B" (new 11). GitLab's parser
    // numbers "b" as old 11 / new 11 and "B" as old 13 / new 11.
    expect(position({ hunkId: "f1.h1", side: "old", line: 11, endLine: 11, endSide: "new" })).toEqual({
      ...refs,
      oldPath: "src/a.ts",
      newPath: "src/a.ts",
      newLine: 11,
      lineRange: {
        start: { lineCode: `${sha1("src/a.ts")}_11_11`, type: "old", oldLine: 11 },
        end: { lineCode: `${sha1("src/a.ts")}_13_11`, type: "new", newLine: 11 },
      },
    });
  });

  it("numbers lines of a new file from old position 0", () => {
    expect(position({ hunkId: "f2.h1", side: "new", line: 1, endLine: 3 }).lineRange).toEqual({
      start: { lineCode: `${sha1("src/new.ts")}_0_1`, type: "new", newLine: 1 },
      end: { lineCode: `${sha1("src/new.ts")}_0_3`, type: "new", newLine: 3 },
    });
    expect(gitlabLineCode("src/new.ts", 0, 1)).toBe(`${sha1("src/new.ts")}_0_1`);
  });

  it("a context-to-context range uses type old and both lines", () => {
    expect(position({ hunkId: "f1.h1", side: "new", line: 10, endLine: 12 }).lineRange).toEqual({
      start: { lineCode: `${sha1("src/a.ts")}_10_10`, type: "old", oldLine: 10, newLine: 10 },
      end: { lineCode: `${sha1("src/a.ts")}_13_12`, type: "old", oldLine: 13, newLine: 12 },
    });
  });

  it("maps unchanged lines outside hunks using the file's old offset", () => {
    // After f1.h1 (old 10..13, new 10..12), oldOffset is +1: new line 25 is old line 26.
    expect(position({ fileId: "f1", side: "new", line: 25 })).toEqual({
      ...refs, oldPath: "src/a.ts", newPath: "src/a.ts", oldLine: 26, newLine: 25,
    });
    expect(position({ fileId: "f1", side: "new", line: 25, endLine: 27 })).toEqual({
      ...refs,
      oldPath: "src/a.ts",
      newPath: "src/a.ts",
      oldLine: 28,
      newLine: 27,
      lineRange: {
        start: { lineCode: `${sha1("src/a.ts")}_26_25`, type: "old", oldLine: 26, newLine: 25 },
        end: { lineCode: `${sha1("src/a.ts")}_28_27`, type: "old", oldLine: 28, newLine: 27 },
      },
    });
  });

  it.each<[string, ReviewViewCommentAnchor, string]>([
    ["an unknown hunk", { hunkId: "f9.h1", side: "new", line: 1 }, "hunk_not_found"],
    ["an unknown file", { fileId: "f9", side: "new", line: 1 }, "file_not_found"],
    ["a line that is not in the hunk", { hunkId: "f1.h1", side: "new", line: 30 }, "line_not_found"],
    ["a deleted line named from the new side", { hunkId: "f3.h1", side: "new", line: 1 }, "line_not_found"],
    ["a range that ends in another hunk", { hunkId: "f1.h1", side: "new", line: 10, endLine: 40 }, "range_crosses_hunk"],
    ["an unchanged range that crosses a hunk", { fileId: "f1", side: "new", line: 5, endLine: 25 }, "range_crosses_hunk"],
    ["a range that runs backwards", { hunkId: "f1.h1", side: "new", line: 12, endLine: 10 }, "range_reversed"],
    ["an unchanged range that runs backwards", { fileId: "f1", side: "new", line: 27, endLine: 25 }, "range_reversed"],
  ])("rejects %s", (_name, anchor, error) => {
    expect(anchorToPosition(diff, anchor)).toMatchObject({ ok: false, error });
  });
});

describe("positionToAnchor", () => {
  const at = (fields: GitLabDiscussionNotePosition): GitLabDiscussionNotePosition => ({
    base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: "src/a.ts", new_path: "src/a.ts", ...fields,
  });

  it("maps added, deleted and context lines back onto the hunk", () => {
    expect(positionToAnchor(diff, at({ new_line: 11 }))).toEqual({
      outdated: false, anchor: { hunkId: "f1.h1", side: "new", line: 11 }, file: { fileId: "f1" },
    });
    expect(positionToAnchor(diff, at({ old_line: 12 }))).toEqual({
      outdated: false, anchor: { hunkId: "f1.h1", side: "old", line: 12 }, file: { fileId: "f1" },
    });
    expect(positionToAnchor(diff, at({ old_line: 41, new_line: 41 }))).toEqual({
      outdated: false, anchor: { hunkId: "f1.h2", side: "new", line: 41 }, file: { fileId: "f1" },
    });
  });

  it("treats GitLab's nulls as absent", () => {
    const fromGitLab = at({}) as unknown as Record<string, unknown>;
    Object.assign(fromGitLab, { old_line: null, new_line: 40, line_range: null });
    expect(positionToAnchor(diff, fromGitLab as GitLabDiscussionNotePosition).anchor).toEqual({ hunkId: "f1.h2", side: "new", line: 40 });
  });

  it("maps a multi-line range, keeping the end side when it differs", () => {
    expect(positionToAnchor(diff, at({
      new_line: 11,
      line_range: { start: { type: "old", old_line: 11 }, end: { type: "new", new_line: 11 } },
    })).anchor).toEqual({ hunkId: "f1.h1", side: "old", line: 11, endLine: 11, endSide: "new" });
  });

  it("finds added and deleted files by whichever path they have", () => {
    expect(positionToAnchor(diff, at({ old_path: "src/new.ts", new_path: "src/new.ts", new_line: 3 })).anchor)
      .toEqual({ hunkId: "f2.h1", side: "new", line: 3 });
    expect(positionToAnchor(diff, at({ old_path: "old.ts", new_path: "old.ts", old_line: 2 })).anchor)
      .toEqual({ hunkId: "f3.h1", side: "old", line: 2 });
  });

  it("is outdated on another commit, but still names the file", () => {
    expect(positionToAnchor(diff, at({ head_sha: "c".repeat(40), new_line: 11 }))).toEqual({ outdated: true, file: { fileId: "f1" } });
    expect(positionToAnchor(diff, at({ base_sha: "c".repeat(40), new_line: 11 }))).toEqual({ outdated: true, file: { fileId: "f1" } });
  });

  it("maps an unchanged line outside every hunk to a file-level anchor", () => {
    // After f1.h1, oldOffset is +1, so new_line 25 pairs with old_line 26.
    expect(positionToAnchor(diff, at({ old_line: 26, new_line: 25 }))).toEqual({
      outdated: false,
      anchor: { fileId: "f1", side: "new", line: 25 },
      file: { fileId: "f1" },
    });
    // Mismatched old_line for that offset is still outdated.
    expect(positionToAnchor(diff, at({ old_line: 25, new_line: 25 }))).toEqual({ outdated: true, file: { fileId: "f1" } });
  });

  it("is outdated without a file when the path is not in this view", () => {
    expect(positionToAnchor(diff, at({ old_path: "gone.ts", new_path: "gone.ts", new_line: 1 }))).toEqual({ outdated: true });
    expect(positionToAnchor(undefined, at({ new_line: 11 }))).toEqual({ outdated: true });
  });

  it.each<ReviewViewCommentAnchor>([
    { hunkId: "f1.h1", side: "new", line: 11 },
    { hunkId: "f1.h1", side: "old", line: 11 },
    { hunkId: "f1.h1", side: "new", line: 10, endLine: 12 },
    { hunkId: "f1.h1", side: "old", line: 11, endLine: 11, endSide: "new" },
    { fileId: "f1", side: "new", line: 25 },
    { fileId: "f1", side: "new", line: 25, endLine: 27 },
    { hunkId: "f2.h1", side: "new", line: 1, endLine: 3 },
    { hunkId: "f3.h1", side: "old", line: 1, endLine: 2 },
  ])("round-trips %o", (anchor) => {
    expect(positionToAnchor(diff, asNotePosition(position(anchor))).anchor).toEqual(anchor);
  });
});

describe("carryPositionToAnchor", () => {
  const NEXT_HEAD = "n".repeat(40);
  const NEXT_BASE = "m".repeat(40);

  const shiftedDiff: DiffSnapshot = {
    baseSha: BASE,
    startSha: START,
    headSha: NEXT_HEAD,
    truncated: false,
    files: [
      {
        fileId: "f1", oldPath: "src/a.ts", newPath: "src/a.ts", change: "modified", binary: false, generated: false,
        additions: 3, deletions: 2, truncated: false, oldLineCount: 60, newLineCount: 65,
        hunks: [
          {
            // Same change as diff's f1.h1, shifted down by 5 lines on the new side.
            hunkId: "f1.h1", oldStart: 10, oldLines: 4, newStart: 15, newLines: 3, header: "function a()",
            lines: [
              { kind: "context", oldLine: 10, newLine: 15, text: "a" },
              { kind: "del", oldLine: 11, text: "b" },
              { kind: "del", oldLine: 12, text: "c" },
              { kind: "add", newLine: 16, text: "B" },
              { kind: "context", oldLine: 13, newLine: 17, text: "d" },
            ],
          },
          {
            // Modified hunk (not in sameHunkIds): added line y stayed, extra line w inserted after it.
            hunkId: "f1.h2", oldStart: 40, oldLines: 2, newStart: 44, newLines: 4, header: "",
            lines: [
              { kind: "context", oldLine: 40, newLine: 44, text: "x" },
              { kind: "add", newLine: 45, text: "y" },
              { kind: "add", newLine: 46, text: "w" },
              { kind: "context", oldLine: 41, newLine: 47, text: "z" },
            ],
          },
        ],
      },
    ],
  };

  const atOld = (fields: GitLabDiscussionNotePosition): GitLabDiscussionNotePosition => ({
    base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: "src/a.ts", new_path: "src/a.ts", ...fields,
  });

  it("carries single-line and multi-line positions through sameHunkIds across line shifts", () => {
    const source = { diff, sameHunkIds: new Map([["f1.h1", "f1.h1"]]) };
    expect(carryPositionToAnchor(shiftedDiff, atOld({ new_line: 11 }), source)).toEqual({
      outdated: false, anchor: { hunkId: "f1.h1", side: "new", line: 16 }, file: { fileId: "f1" },
    });
    expect(carryPositionToAnchor(shiftedDiff, atOld({ old_line: 13, new_line: 12 }), source)).toEqual({
      outdated: false, anchor: { hunkId: "f1.h1", side: "new", line: 17 }, file: { fileId: "f1" },
    });
    expect(carryPositionToAnchor(shiftedDiff, atOld({
      new_line: 11,
      line_range: { start: { type: "old", old_line: 11 }, end: { type: "new", new_line: 11 } },
    }), source)).toEqual({
      outdated: false, anchor: { hunkId: "f1.h1", side: "old", line: 11, endLine: 16, endSide: "new" }, file: { fileId: "f1" },
    });
  });

  it("carries an unchanged line inside a modified hunk using text and context", () => {
    expect(carryPositionToAnchor(shiftedDiff, atOld({ new_line: 40 }), { diff })).toEqual({
      outdated: false, anchor: { hunkId: "f1.h2", side: "new", line: 45 }, file: { fileId: "f1" },
    });
  });

  it("carries a gap by its shared revision, including when the earlier view is unavailable", () => {
    const note = asNotePosition(position({ fileId: "f1", side: "new", line: 25, endLine: 27 }));
    for (const source of [{ diff }, undefined]) {
      expect(carryPositionToAnchor(shiftedDiff, note, source)).toEqual({
        outdated: false, anchor: { fileId: "f1", side: "new", line: 30, endLine: 32 }, file: { fileId: "f1" },
      });
      expect(carryPositionToAnchor({ ...diff, baseSha: NEXT_BASE }, note, source).anchor)
        .toEqual({ fileId: "f1", side: "new", line: 25, endLine: 27 });
    }
  });

  it("keeps a gap line newly visible as hunk context, but rejects edits inside the range", () => {
    const before = { ...diff, files: [{ ...diff.files[0]!, hunks: diff.files[0]!.hunks.slice(0, 1) }] };
    const note = atOld({ old_line: 40, new_line: 39 });
    expect(carryPositionToAnchor(shiftedDiff, note, { diff: before }).anchor)
      .toEqual({ hunkId: "f1.h2", side: "new", line: 44 });
    expect(carryPositionToAnchor(shiftedDiff, atOld({
      old_line: 43, new_line: 42,
      line_range: { start: { old_line: 38, new_line: 37 }, end: { old_line: 43, new_line: 42 } },
    }), { diff: before })).toEqual({ outdated: true, file: { fileId: "f1" } });
  });

  it("does not guess at a gap across mismatched paths, offsets, revisions or omitted hunks", () => {
    const note = atOld({ old_line: 26, new_line: 25 });
    const target = shiftedDiff.files[0]!;
    const outdated = { outdated: true, file: { fileId: "f1" } };
    expect(carryPositionToAnchor(shiftedDiff, { ...note, old_line: 25 }, { diff })).toEqual(outdated);
    expect(carryPositionToAnchor({ ...shiftedDiff, baseSha: NEXT_BASE }, note, { diff })).toEqual(outdated);
    expect(carryPositionToAnchor({ ...shiftedDiff, files: [{ ...target, oldPath: "src/other.ts" }] }, note, { diff })).toEqual(outdated);
    const cut = { ...target, truncated: true, hunks: target.hunks.slice(0, 1) };
    expect(carryPositionToAnchor({ ...shiftedDiff, files: [cut] }, note, { diff })).toEqual(outdated);
    expect(carryPositionToAnchor(shiftedDiff, atOld({ old_line: 11, new_line: 11 }), {
      diff: { ...diff, files: [{ ...diff.files[0]!, hunks: diff.files[0]!.hunks.slice(1) }] },
    })).toEqual(outdated);
  });

  it("marks a position outdated when the commented line was rewritten", () => {
    const rewritten: DiffSnapshot = {
      ...shiftedDiff,
      files: [{
        ...shiftedDiff.files[0]!,
        hunks: [{
          hunkId: "f1.h1", oldStart: 10, oldLines: 4, newStart: 10, newLines: 3, header: "",
          lines: [
            { kind: "context", oldLine: 10, newLine: 10, text: "a" },
            { kind: "del", oldLine: 11, text: "b" },
            { kind: "del", oldLine: 12, text: "c" },
            { kind: "add", newLine: 11, text: "B_REWRITTEN" },
            { kind: "context", oldLine: 13, newLine: 12, text: "d" },
          ],
        }],
      }],
    };
    expect(carryPositionToAnchor(rewritten, atOld({ new_line: 11 }), { diff })).toEqual({
      outdated: true, file: { fileId: "f1" },
    });
  });

  it("does not guess when duplicate lines lack distinguishing context", () => {
    const repeatedSource: DiffSnapshot = {
      ...diff,
      files: [{
        fileId: "f1", oldPath: "src/dup.ts", newPath: "src/dup.ts", change: "modified", binary: false, generated: false,
        additions: 1, deletions: 0, truncated: false, oldLineCount: 20, newLineCount: 21,
        hunks: [{
          hunkId: "f1.h1", oldStart: 5, oldLines: 2, newStart: 5, newLines: 3, header: "",
          lines: [
            { kind: "context", oldLine: 5, newLine: 5, text: "before" },
            { kind: "add", newLine: 6, text: "}" },
            { kind: "context", oldLine: 6, newLine: 7, text: "after" },
          ],
        }],
      }],
    };
    const repeatedTarget: DiffSnapshot = {
      ...repeatedSource,
      headSha: NEXT_HEAD,
      files: [{
        ...repeatedSource.files[0]!,
        hunks: [
          {
            hunkId: "f1.h1", oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, header: "",
            lines: [
              { kind: "context", oldLine: 1, newLine: 1, text: "other1" },
              { kind: "add", newLine: 2, text: "}" },
              { kind: "context", oldLine: 2, newLine: 3, text: "other2" },
            ],
          },
          {
            hunkId: "f1.h2", oldStart: 10, oldLines: 2, newStart: 10, newLines: 3, header: "",
            lines: [
              { kind: "context", oldLine: 10, newLine: 10, text: "other3" },
              { kind: "add", newLine: 11, text: "}" },
              { kind: "context", oldLine: 11, newLine: 12, text: "other4" },
            ],
          },
        ],
      }],
    };
    expect(carryPositionToAnchor(
      repeatedTarget,
      { base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: "src/dup.ts", new_path: "src/dup.ts", new_line: 6 },
      { diff: repeatedSource },
    )).toEqual({ outdated: true, file: { fileId: "f1" } });
  });

  it("without a source view, preserves new-side lines on same head_sha and deleted lines on same base_sha", () => {
    expect(carryPositionToAnchor(diff, atOld({ base_sha: NEXT_BASE, new_line: 11 }))).toEqual({
      outdated: false, anchor: { hunkId: "f1.h1", side: "new", line: 11 }, file: { fileId: "f1" },
    });
    expect(carryPositionToAnchor(diff, atOld({ head_sha: NEXT_HEAD, old_line: 12 }))).toEqual({
      outdated: false, anchor: { hunkId: "f1.h1", side: "old", line: 12 }, file: { fileId: "f1" },
    });
    expect(carryPositionToAnchor(diff, atOld({ head_sha: NEXT_HEAD, new_line: 11 }))).toEqual({
      outdated: true, file: { fileId: "f1" },
    });
  });
});
