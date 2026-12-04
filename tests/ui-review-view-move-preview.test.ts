import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { DiffHunk } from "../packages/shared/src/index.ts";

import { moveCardRows, moveGroups, moveSeenHunks, movedFromElsewhere, otherChanges } from "../apps/web/src/views/review/move-preview.ts";

/**
 * The paired synthetic hunks model moved blocks and independent edits.
 */
const sample = JSON.parse(readFileSync(new URL("./fixtures/review-view-move-sample.json", import.meta.url), "utf8")) as Record<string, DiffHunk>;
const oldOptions = sample["f95.h1"]!;
const newOptions = sample["f16.h1"]!;

describe("moveCardRows (§13.11: the whole other hunk, the move marked)", () => {
  const moved = (rows: ReturnType<typeof moveCardRows>["rows"]) => rows.filter((row) => row.role === "moved");
  // The imports (4–6) and the three type blocks after them (9–14, 16–20) moved in order with a line or two
  // between them: one move. The functions further down (old 24–45 → new 37–59) are 16 lines away on the new side: another.
  const together = [4, 5, 6, 9, 10, 11, 12, 13, 14, 16, 17, 18, 19, 20];

  it("groups the moves the way a reader sees them", () => {
    expect(moveGroups(oldOptions).map((group) => [group.ownFirst, group.ownLast, group.otherFirst, group.otherLast, group.moved, group.edited])).toEqual([
      [4, 20, 4, 20, 14, 0],
      [24, 45, 37, 59, 21, 0],
    ]);
    // The new side wrote one line anew inside each (a7, a46): edited.
    expect(moveGroups(newOptions).map((group) => [group.ownFirst, group.ownLast, group.moved, group.edited])).toEqual([
      [4, 20, 14, 1],
      [37, 59, 21, 1],
    ]);
  });

  it("marks the other side's moved lines of the group, the whole hunk around them", () => {
    const { rows, focus } = moveCardRows(newOptions, oldOptions.hunkId, moveGroups(oldOptions)[0]!);
    expect(rows).toHaveLength(newOptions.lines!.length);
    expect(moved(rows).map((row) => row.line.newLine)).toEqual(together);
    expect(rows[focus]!.line.newLine).toBe(4);
    expect(moved(rows).every((row) => row.line.kind === "add")).toBe(true);
    // The line written anew among them (new 7) and the blank lines between the blocks are part of the move, unmarked.
    expect(rows.filter((row) => row.role === "edited" && row.line.kind === "add").map((row) => row.line.newLine)).toEqual([7, 8, 15]);
  });

  it("goes the other way, onto the deleted lines", () => {
    const { rows, focus } = moveCardRows(oldOptions, newOptions.hunkId, moveGroups(newOptions)[0]!);
    expect(moved(rows).map((row) => row.line.oldLine)).toEqual(together);
    expect(rows[focus]!.line.oldLine).toBe(4);
  });
});

describe("which hunks 已看 marks", () => {
  it("counts the other hunk's changes that did not come from here", () => {
    expect(otherChanges(newOptions, oldOptions.hunkId)).toBe(24);
    expect(otherChanges(oldOptions, newOptions.hunkId)).toBe(16);
  });

  it("marks this side only when the other hunk has changes of its own", () => {
    expect(moveSeenHunks(oldOptions.hunkId, newOptions)).toEqual([oldOptions.hunkId]);
  });

  it("marks both sides when the other hunk is nothing but this move", () => {
    const whole: DiffHunk = { ...newOptions, trivia: "moved", lines: newOptions.lines!.filter((line) => line.kind === "context" || line.moved?.hunkId === oldOptions.hunkId) };
    expect(otherChanges(whole, oldOptions.hunkId)).toBe(0);
    expect(moveSeenHunks(oldOptions.hunkId, whole)).toEqual([oldOptions.hunkId, newOptions.hunkId]);
  });

  it("never links a whole moved hunk gathered from several places", () => {
    // A and B each lose three lines that land together in C, a whole moved hunk: C's lines carry no per-line refs.
    const add = (n: number): DiffHunk["lines"] => Array.from({ length: n }, (_, index) => ({ kind: "add" as const, newLine: index + 1, text: `l${index + 1}` }));
    const gathered: DiffHunk = {
      hunkId: "c.h1", oldStart: 0, oldLines: 0, newStart: 1, newLines: 6, header: "", trivia: "moved", lines: add(6),
      movedFrom: [{ hunkId: "a.h1", side: "old", line: 1 }, { hunkId: "b.h1", side: "old", line: 1 }],
    };
    expect(movedFromElsewhere(gathered, "a.h1")).toBe(true);
    expect(otherChanges(gathered, "a.h1")).toBe(6);
    expect(moveSeenHunks("a.h1", gathered)).toEqual(["a.h1"]);
    // The preview still marks the whole block.
    const { rows, focus } = moveCardRows(gathered, "a.h1", null);
    expect(rows.map((row) => row.role)).toEqual(Array(6).fill("moved"));
    expect(focus).toBe(0);
    const single: DiffHunk = { ...gathered, movedFrom: [{ hunkId: "a.h1", side: "old", line: 1 }] };
    expect(movedFromElsewhere(single, "a.h1")).toBe(false);
    expect(moveSeenHunks("a.h1", single)).toEqual(["a.h1", "c.h1"]);
  });
});
