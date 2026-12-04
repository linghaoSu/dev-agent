import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { DiffHunk, DiffLine } from "../packages/shared/src/index.ts";

import { FileLayersContext, PreviewLineCode } from "../apps/web/src/views/review/DiffSection.tsx";
import { plainSyntax } from "../apps/web/src/views/review/syntax.ts";
import { MOVE_GROUP_GAP, cardGaps, groupOfLine, moveCardRows, moveGroups, moveSeenHunks, otherChanges } from "../apps/web/src/views/review/move-preview.ts";

/**
 * §13.11 moves grouped as a reader sees them. The fixture is a real sample-console
 * view: the new form/servingForm.ts took its probe helpers from
 * ServingCreate.vue (hunks f4.h5 and f4.h12) and edited a few lines on the
 * way, so the server's marks (runs of three or more identical lines) come in
 * pieces: toProbeConfig alone is five runs into f4.h12, 709–730.
 */
const sample = JSON.parse(readFileSync(new URL("./fixtures/review-view-move-groups.json", import.meta.url), "utf8")) as Record<string, DiffHunk>;
const servingForm = sample["f15.h1"]!;

const add = (newLine: number, text: string, moved?: DiffLine["moved"]): DiffLine => ({ kind: "add", newLine, text, ...(moved ? { moved } : {}) });
const del = (oldLine: number, text: string, moved?: DiffLine["moved"]): DiffLine => ({ kind: "del", oldLine, text, ...(moved ? { moved } : {}) });
const hunk = (hunkId: string, lines: DiffLine[], start = { old: 1, new: 1 }): DiffHunk => ({
  hunkId,
  oldStart: start.old,
  oldLines: lines.filter((line) => line.kind !== "add").length,
  newStart: start.new,
  newLines: lines.filter((line) => line.kind !== "del").length,
  header: "",
  lines,
});
const from = (line: number) => ({ hunkId: "a.h1", side: "old" as const, line });

describe("moveGroups", () => {
  it("joins the pieces of one move edited on the way, and splits moves far apart", () => {
    const groups = moveGroups(servingForm).map(({ otherHunkId, ownFirst, ownLast, otherFirst, otherLast, moved, edited }) => [otherHunkId, ownFirst, ownLast, otherFirst, otherLast, moved, edited]);
    expect(groups.slice(0, 4)).toEqual([
      // HealthProbeFormValue: one run, nothing edited.
      ["f4.h5", 13, 27, 102, 116, 15, 0],
      // FORM_SCHEME_TO_API's entries; resolveProbePort sits 52 lines further down here: a move of its own.
      ["f4.h12", 35, 37, 688, 690, 3, 0],
      // resolveProbePort: the blank line between two pieces is neither moved nor edited.
      ["f4.h12", 90, 93, 693, 696, 3, 0],
      // toProbeConfig: 12 lines past resolveProbePort on the other side (> MOVE_GROUP_GAP), so a new move;
      // its five pieces join, and the six lines written anew in between (scheme, httpHeaders, ...timing) count as edited.
      ["f4.h12", 100, 125, 709, 730, 18, 6],
    ]);
    expect(MOVE_GROUP_GAP).toBe(8);
  });

  it("finds a line's group, so every ⇄ of one move opens the same card", () => {
    const groups = moveGroups(servingForm);
    const lines = servingForm.lines!;
    const at = (newLine: number) => groupOfLine(groups, lines.find((line) => line.newLine === newLine)!);
    expect(at(100)).toBe(at(123));
    expect(at(107)).toBe(at(100)); // an edited line inside the span
    expect(at(92)).not.toBe(at(100));
    expect(at(60)).toBeUndefined();
  });

  it("starts a new group when the order differs on the other side", () => {
    // Two blocks swapped while moving: 10–12 land after 20–22.
    const self = hunk("b.h1", [add(1, "a", from(20)), add(2, "b", from(21)), add(3, "c", from(22)), add(4, "x", from(10)), add(5, "y", from(11)), add(6, "z", from(12))]);
    expect(moveGroups(self).map((group) => [group.otherFirst, group.otherLast])).toEqual([
      [20, 22],
      [10, 12],
    ]);
  });

  it("does not let one move swallow another from elsewhere in between (A → C → A, !263 review)", () => {
    const fromC = (line: number) => ({ hunkId: "c.h1", side: "old" as const, line });
    const self = hunk("b.h1", [
      add(1, "a1", from(1)), add(2, "a2", from(2)), add(3, "a3", from(3)),
      add(4, "c1", fromC(1)), add(5, "c2", fromC(2)), add(6, "c3", fromC(3)),
      add(7, "a4", from(4)), add(8, "a5", from(5)), add(9, "a6", from(6)),
    ]);
    const groups = moveGroups(self);
    expect(groups.map((group) => [group.otherHunkId, group.ownFirst, group.ownLast])).toEqual([
      ["a.h1", 1, 3],
      ["c.h1", 4, 6],
      ["a.h1", 7, 9],
    ]);
    // Each ⇄ opens its own source's card.
    expect(groupOfLine(groups, self.lines![4]!)!.otherHunkId).toBe("c.h1");
    expect(groupOfLine(groups, self.lines![7]!)!.ownFirst).toBe(7);
  });

  it("keeps directions and other hunks apart, and leaves a whole moved hunk alone", () => {
    const self = hunk("b.h1", [
      del(1, "gone 1", { hunkId: "c.h1", side: "new", line: 5 }),
      del(2, "gone 2", { hunkId: "c.h1", side: "new", line: 6 }),
      add(1, "came 1", from(1)),
      add(2, "came 2", { hunkId: "d.h1", side: "old", line: 2 }),
    ]);
    expect(moveGroups(self).map((group) => [group.direction, group.otherHunkId])).toEqual([
      ["to", "c.h1"],
      ["from", "a.h1"],
      ["from", "d.h1"],
    ]);
    expect(moveGroups({ ...self, trivia: "moved" })).toEqual([]);
  });

  it("splits at a gap one past the limit on this side", () => {
    const filler = (start: number, count: number) => Array.from({ length: count }, (_, index) => add(start + index, `new ${index}`));
    const at = (gap: number) => hunk("b.h1", [add(1, "a", from(1)), ...filler(2, gap), add(2 + gap, "b", from(2))]);
    expect(moveGroups(at(MOVE_GROUP_GAP))).toHaveLength(1);
    expect(moveGroups(at(MOVE_GROUP_GAP)).at(0)!.edited).toBe(MOVE_GROUP_GAP);
    expect(moveGroups(at(MOVE_GROUP_GAP + 1))).toHaveLength(2);
  });
});

describe("the move card's rows", () => {
  // The source side: a.h1 lost lines 10–16; 10–11 and 14–16 moved to b.h1 (12–13 rewritten there), 20 is a change of its own.
  const source = hunk(
    "a.h1",
    [
      { kind: "context", oldLine: 9, newLine: 9, text: "before" },
      del(10, "one", { hunkId: "b.h1", side: "new", line: 1 }),
      del(11, "two", { hunkId: "b.h1", side: "new", line: 2 }),
      del(12, "old three"),
      del(13, "old four"),
      del(14, "five", { hunkId: "b.h1", side: "new", line: 5 }),
      del(15, "six", { hunkId: "b.h1", side: "new", line: 6 }),
      del(16, "seven", { hunkId: "b.h1", side: "new", line: 7 }),
      { kind: "context", oldLine: 17, newLine: 10, text: "between" },
      del(18, "own change"),
    ],
    { old: 9, new: 9 },
  );
  const dest = hunk("b.h1", [add(1, "one", from(10)), add(2, "two", from(11)), add(3, "new three"), add(4, "new four"), add(5, "five", from(14)), add(6, "six", from(15)), add(7, "seven", from(16))]);
  const [group] = moveGroups(dest);

  it("mark the whole span on the other side: moved lines and the lines edited on the way", () => {
    expect(group).toMatchObject({ otherFirst: 10, otherLast: 16, moved: 5, edited: 2 });
    const { rows, focus } = moveCardRows(source, "b.h1", group!);
    expect(rows.map((row) => `${row.line.oldLine}:${row.role}`)).toEqual(["9:outside", "10:moved", "11:moved", "12:edited", "13:edited", "14:moved", "15:moved", "16:moved", "17:outside", "18:outside"]);
    expect(rows[focus]!.line.oldLine).toBe(10);
  });

  it("count the span's edited lines as part of the move for 已看, not as the other hunk's own changes", () => {
    // Before §13.11 lines 12–13 counted as changes of a.h1's own (3, not 1).
    expect(otherChanges(source, dest)).toBe(1);
    expect(otherChanges(source, "b.h1")).toBe(3);
    expect(moveSeenHunks(dest, source)).toEqual(["b.h1"]);
    const sourceOnlyMove = { ...source, lines: source.lines!.slice(0, 8) };
    expect(otherChanges(sourceOnlyMove, dest)).toBe(0);
    expect(moveSeenHunks(dest, sourceOnlyMove)).toEqual(["b.h1", "a.h1"]);
  });

  it("without a group (a whole moved hunk of ours), mark the lines that point back", () => {
    const { rows, focus } = moveCardRows(dest, "a.h1", null);
    expect(rows.map((row) => row.role)).toEqual(["moved", "moved", "outside", "outside", "moved", "moved", "moved"]);
    expect(focus).toBe(0);
  });
});

describe("cardGaps", () => {
  const file = (hunks: DiffHunk[], change: "modified" | "added" = "modified", newLineCount: number | null = 100) => ({ change, hunks, oldLineCount: 100, newLineCount });
  const at = (hunkId: string, newStart: number, newLines: number) => ({ ...hunk(hunkId, []), newStart, newLines, oldStart: newStart, oldLines: newLines });

  it("are the unchanged runs between the other hunk and its neighbours, or the file's ends", () => {
    const hunks = [at("f.h1", 10, 5), at("f.h2", 40, 5), at("f.h3", 45, 5)];
    expect(cardGaps(file(hunks), "f.h2")).toEqual({ above: { start: 15, end: 39 }, below: null, hunkAbove: true, hunkBelow: true });
    expect(cardGaps(file(hunks), "f.h1")).toEqual({ above: { start: 1, end: 9 }, below: { start: 15, end: 39 }, hunkAbove: false, hunkBelow: true });
    expect(cardGaps(file(hunks), "f.h3")).toEqual({ above: null, below: { start: 50, end: 100 }, hunkAbove: true, hunkBelow: false });
    expect(cardGaps(file(hunks, "modified", null), "f.h3")!.below).toEqual({ start: 50, end: null });
    expect(cardGaps(file([at("n.h1", 1, 30)], "added", 30), "n.h1")).toEqual({ above: null, below: null, hunkAbove: false, hunkBelow: false });
    expect(cardGaps(file(hunks), "f.h9")).toBeNull();
  });
});

describe("the move card's code hovers like the diff (§13.11)", () => {
  const require = createRequire(import.meta.url);
  const { createElement } = require("../apps/web/node_modules/react/index.js") as { createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown };
  const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as { renderToStaticMarkup: (element: unknown) => string };
  const token = (line: number, col: number, len: number, hover: string) => ({ line, col, len, hover });
  const layers = {
    fileId: "f4",
    syntax: null,
    tokens: new Map([[30, [{ token: token(30, 9, 5, "const probe: HealthProbeFormValue"), index: 3 }]]]),
    oldTokens: new Map([[40, [{ token: token(40, 3, 9, "(property) checkType: HealthProbeCheckType"), index: 7 }]]]),
    diagnostics: new Map(),
    probe: { new: false, old: false, gap: false },
  };
  const render = (line: DiffLine) =>
    renderToStaticMarkup(createElement(FileLayersContext.Provider, { value: layers }, createElement(PreviewLineCode, { line, spans: plainSyntax(line.text) })));

  it("puts the new side's tokens on added and context lines, the base's on deleted ones", () => {
    expect(render({ kind: "add", newLine: 30, text: "  if (probe) {" })).toContain('data-tok="f4#3"');
    expect(render({ kind: "context", oldLine: 33, newLine: 30, text: "  if (probe) {" })).toContain('data-tok="f4#3"');
    expect(render({ kind: "del", oldLine: 40, text: "  checkType: x," })).toContain('data-tok="f4#o7"');
    // A deleted line is not read with the new side's tokens of the same number.
    expect(render({ kind: "del", oldLine: 30, text: "  if (probe) {" })).not.toContain("data-tok");
  });
});
