import { describe, expect, it } from "vitest";

import type { DiffFile, DiffHunk } from "../packages/shared/src/index.ts";

import {
  applyRead,
  collapseGap,
  expandRange,
  gapActions,
  gapSpec,
  initialGapState,
  oldOffsetAt,
  remainingCount,
  unavailableOf,
  visibleGapLines,
  type ContextGapSpec,
  type GapState,
} from "../apps/web/src/views/review/context-expand.ts";
import { fileSegments } from "../apps/web/src/views/review/model.ts";

/**
 * docs/design/review-view-design.md §18.9: expanding the unchanged lines
 * between hunks. Hunk headers are the real sample-site !90 ones
 * (head 9f2834e); every offset below was checked line by line against the
 * file at base 3da467b.
 */

function file(fileId: string, hunks: Array<[number, number, number, number]>, newLineCount: number | null, change: DiffFile["change"] = "modified"): DiffFile {
  return {
    fileId, oldPath: "x.ts", newPath: change === "deleted" ? null : "x.ts", change, binary: false, generated: false,
    additions: 0, deletions: 0, truncated: false, oldLineCount: null, newLineCount,
    hunks: hunks.map(([oldStart, oldLines, newStart, newLines], index): DiffHunk => ({
      hunkId: `${fileId}.h${index + 1}`, oldStart, oldLines, newStart, newLines, header: "", lines: [],
    })),
  };
}

/** `src/cms-content/fields/TinyMCE/sanitize.ts`: an 84-line gap between two hunks. */
const sanitize = file("f1", [[4, 7, 4, 7], [95, 6, 95, 15]], 117);
/** `seed-plugin/origin/files.ts`: the second hunk deletes more than it adds. */
const files = file("f2", [[19, 6, 19, 7], [27, 10, 28, 7]], 323);
/** `tests/int/media-runtime-production.int.spec.ts`: 98 lines before the first hunk. */
const media = file("f3", [[99, 7, 99, 7]], 218);
/** `src/cms-content/fields/TinyMCE/Editor.tsx`: eight gaps, offsets −1 … −54. */
const editor = file("f4", [[3, 6, 3, 7], [30, 6, 31, 14], [58, 6, 67, 38], [69, 6, 110, 7], [87, 18, 129, 19], [119, 7, 162, 8], [131, 6, 175, 16]], 200);

const all = (f: DiffFile) => new Set(f.hunks.map((hunk) => hunk.hunkId));
const gapsOf = (f: DiffFile, shown = all(f)) =>
  fileSegments(f, shown).flatMap((segment) => (segment.kind === "unchanged" ? [gapSpec(f, segment.start, segment.end)] : []));
const read = (start: number, end: number, totalLines: number) => ({
  start, end, totalLines, lines: Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => `L${start + index}`),
});

describe("§18.9.4 old-side line numbers", () => {
  it("offsets each gap by the hunk before it, 0 before the first", () => {
    expect(gapsOf(sanitize).map((gap) => [gap.position, gap.start, gap.end, gap.oldOffset])).toEqual([
      ["start", 1, 3, 0], ["between", 11, 94, 0], ["end", 110, 117, -9],
    ]);
    expect(gapsOf(files).map((gap) => [gap.position, gap.start, gap.end, gap.oldOffset])).toEqual([
      ["start", 1, 18, 0], ["between", 26, 27, -1], ["end", 35, 323, 2],
    ]);
    expect(gapsOf(editor).map((gap) => gap.oldOffset)).toEqual([0, -1, -9, -41, -42, -43, -44, -54]);
  });

  it("follows the file's real hunk order when the unit shows only some hunks", () => {
    // Only Editor.tsx's last hunk is shown: the gaps beside it still take the offsets of every hunk before.
    const shown = new Set(["f4.h7"]);
    const gaps = gapsOf(editor, shown);
    expect(gaps.map((gap) => [gap.position, gap.start, gap.end, gap.oldOffset])).toEqual([["between", 170, 174, -44], ["end", 191, 200, -54]]);
    expect(oldOffsetAt(editor, 161)).toBe(-43);
  });

  it("numbers a deleted file's gap on the old side only", () => {
    const deleted = file("f5", [[1, 3, 0, 0], [40, 3, 0, 0]], null, "deleted");
    const gap = gapSpec(deleted, 4, 39);
    expect(gap).toMatchObject({ side: "old", oldOffset: 0, position: "between" });
    const state = applyRead(gap, initialGapState(gap), "all", read(4, 39, 42));
    expect(state.top[0]).toEqual({ oldLine: 4, text: "L4" });
  });
});

describe("§18.9.2 buttons", () => {
  const actions = (spec: ContextGapSpec, state: GapState = initialGapState(spec)) => gapActions(spec, state);

  it("offers ↑ at the file's start, ↓ at its end, both between (↓ on top, by the hunk above), and only 展开全部 at 60 lines or fewer", () => {
    const [mediaStart, mediaEnd] = gapsOf(media);
    expect(actions(mediaStart!)).toEqual(["up"]);
    expect(actions(mediaEnd!)).toEqual(["down"]);
    expect(actions(gapsOf(sanitize)[1]!)).toEqual(["down", "up"]);
    expect(actions(gapsOf(files)[0]!)).toEqual(["all"]);
    expect(actions({ ...mediaStart!, end: 60 })).toEqual(["all"]);
    expect(actions({ ...mediaStart!, end: 61 })).toEqual(["up"]);
  });

  it("offers a bare ↓ at an end of unknown length, and learns it from the first read", () => {
    const spec = gapSpec(file("f6", files.hunks.map((h) => [h.oldStart, h.oldLines, h.newStart, h.newLines]), null), 35, null);
    expect(spec.position).toBe("end");
    let state = initialGapState(spec);
    expect(remainingCount(spec, state)).toBeNull();
    expect(actions(spec, state)).toEqual(["down"]);
    expect(expandRange(spec, state, "down")).toEqual({ start: 35, end: 54 });
    state = applyRead(spec, state, "down", read(35, 54, 323));
    expect(state.end).toBe(323);
    expect(remainingCount(spec, state)).toBe(269);
    expect(state.top.map((line) => [line.oldLine, line.newLine])).toContainEqual([37, 35]);
  });
});

describe("truncated files", () => {
  it("offers nothing after the last kept hunk: the cut hunks may lie there", () => {
    const cut = { ...files, truncated: true };
    const gaps = gapsOf(cut);
    expect(gaps.map((gap) => [gap.position, gap.expandable])).toEqual([["start", true], ["between", true], ["end", false]]);
    expect(gapActions(gaps[2]!, initialGapState(gaps[2]!))).toEqual([]);
    expect(gapActions(gaps[0]!, initialGapState(gaps[0]!))).toEqual(["all"]);
  });
});

describe("expanding a gap", () => {
  it("grows down from the hunk above and up from the hunk below until 展开全部 closes it", () => {
    const spec = gapsOf(sanitize)[1]!;
    let state = initialGapState(spec);
    expect(expandRange(spec, state, "down")).toEqual({ start: 11, end: 30 });
    state = applyRead(spec, state, "down", read(11, 30, 117));
    expect(expandRange(spec, state, "up")).toEqual({ start: 75, end: 94 });
    state = applyRead(spec, state, "up", read(75, 94, 117));
    expect(state.top.map((line) => line.newLine)).toEqual(Array.from({ length: 20 }, (_, i) => 11 + i));
    expect(state.bottom.map((line) => line.newLine)).toEqual(Array.from({ length: 20 }, (_, i) => 75 + i));
    expect(remainingCount(spec, state)).toBe(44);
    expect(gapActions(spec, state)).toEqual(["all"]);
    expect(expandRange(spec, state, "all")).toEqual({ start: 31, end: 74 });
    state = applyRead(spec, state, "all", read(31, 74, 117));
    expect(remainingCount(spec, state)).toBe(0);
    expect(gapActions(spec, state)).toEqual([]);
    expect([...state.top, ...state.bottom].map((line) => line.newLine)).toEqual(Array.from({ length: 84 }, (_, i) => 11 + i));
  });

  it("numbers the old side with the gap's offset after a deletion-heavy hunk", () => {
    const spec = gapsOf(files)[2]!;
    const state = applyRead(spec, initialGapState(spec), "down", read(35, 54, 323));
    expect(state.top[0]).toEqual({ oldLine: 37, newLine: 35, text: "L35" });
  });

  it("never reaches into the hunks beside the gap, even if the server returns more", () => {
    const spec = gapsOf(sanitize)[0]!;
    const state = applyRead(spec, initialGapState(spec), "all", read(1, 20, 117));
    expect(state.top.map((line) => line.newLine)).toEqual([1, 2, 3]);
  });

  it("stops at a file that turned out shorter than the read", () => {
    const spec = gapSpec(file("f7", [[1, 3, 1, 3]], null), 4, null);
    const state = applyRead(spec, initialGapState(spec), "down", read(4, 6, 6));
    expect(state.top).toHaveLength(3);
    expect(gapActions(spec, state)).toEqual([]);
  });
});

describe("unavailable", () => {
  it("maps the lines route's refusals to the three §18.9.2 reasons", () => {
    expect([401, 404, 413, 502].map(unavailableOf)).toEqual(["login", "unreadable", "too_large", "unreadable"]);
  });
});

describe("icon buttons", () => {
  it("names each button for screen readers and its tooltip", async () => {
    const { actionLabel } = await import("../apps/web/src/views/review/ContextGap.tsx");
    expect([actionLabel("up", 84), actionLabel("down", 84), actionLabel("all", 44), actionLabel("down", null)]).toEqual([
      "向上展开 20 行", "向下展开 20 行", "展开全部 44 行", "向下展开",
    ]);
  });
});

describe("bidirectional collapse and hunk-coupled folding", () => {
  it("collapses top, bottom, or all expanded unchanged lines independently", () => {
    const spec = gapsOf(sanitize)[1]!;
    let state = initialGapState(spec);
    state = applyRead(spec, state, "down", read(11, 30, 117));
    state = applyRead(spec, state, "up", read(75, 94, 117));
    expect(state.top).toHaveLength(20);
    expect(state.bottom).toHaveLength(20);

    const collapsedTop = collapseGap(state, "top");
    expect(collapsedTop.top).toHaveLength(0);
    expect(collapsedTop.bottom).toHaveLength(20);
    expect(remainingCount(spec, collapsedTop)).toBe(64);

    const collapsedBottom = collapseGap(state, "bottom");
    expect(collapsedBottom.top).toHaveLength(20);
    expect(collapsedBottom.bottom).toHaveLength(0);

    const collapsedAll = collapseGap(state, "all");
    expect(collapsedAll.top).toHaveLength(0);
    expect(collapsedAll.bottom).toHaveLength(0);
    expect(remainingCount(spec, collapsedAll)).toBe(84);
  });

  it("hides expanded lines in the direction of a folded adjacent hunk", () => {
    const [startGap, betweenGap, endGap] = gapsOf(sanitize);
    const betweenState = applyRead(
      betweenGap!,
      applyRead(betweenGap!, initialGapState(betweenGap!), "down", read(11, 30, 117)),
      "up",
      read(75, 94, 117),
    );
    expect(visibleGapLines(betweenGap!, betweenState, { aboveClosed: true, belowClosed: false })).toMatchObject({
      top: [],
      hiddenTop: 20,
      hiddenBottom: 0,
    });
    expect(visibleGapLines(betweenGap!, betweenState, { aboveClosed: false, belowClosed: true })).toMatchObject({
      bottom: [],
      hiddenTop: 0,
      hiddenBottom: 20,
    });

    const startState = applyRead(startGap!, initialGapState(startGap!), "all", read(1, 3, 117));
    expect(visibleGapLines(startGap!, startState, { aboveClosed: false, belowClosed: true })).toMatchObject({
      top: [],
      bottom: [],
      hiddenTop: 3,
    });

    const endState = applyRead(endGap!, initialGapState(endGap!), "all", read(110, 117, 117));
    expect(visibleGapLines(endGap!, endState, { aboveClosed: true, belowClosed: false })).toMatchObject({
      top: [],
      bottom: [],
      hiddenTop: 8,
    });
  });
});
