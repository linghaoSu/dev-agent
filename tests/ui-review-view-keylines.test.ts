import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { hunkLines, type DiffLine, type KeyLine, type ReviewViewResponse } from "../packages/shared/src/index.ts";

import { keyLineMarks, markLabel, markedRows, marksAtRow, noteHead } from "../apps/web/src/views/review/keylines.ts";
import { filePath, indexReview } from "../apps/web/src/views/review/model.ts";
import { circledNumber } from "../apps/web/src/views/review/readability.ts";
import { splitRows, stackedRows } from "../apps/web/src/views/review/trivia.ts";

/**
 * docs/design/review-view-design.md §18.11: the shown unit's key lines marked
 * in the diff — which rendered row carries which pill, in stacked and split
 * view, and the ① numbering matching the「本单元要看的行」card.
 */

const keyLine = (path: string, line: number, note: string): KeyLine => ({ path, line, code: "", note });

// A hunk with context, a delete/add pair and a reindented pair (the smart view merges 22/23 with old 21/22).
const lines: DiffLine[] = [
  { kind: "context", oldLine: 10, newLine: 10, text: "const a = 1;" },
  { kind: "del", oldLine: 11, text: "const b = 2;" },
  { kind: "add", newLine: 11, text: "const b = 3;" },
  { kind: "del", oldLine: 12, text: "  run();", reindent: true, reindentPair: 13 },
  { kind: "add", newLine: 12, text: "if (ok) {" },
  { kind: "add", newLine: 13, text: "    run();", reindent: true, reindentPair: 12 },
  { kind: "add", newLine: 14, text: "}" },
  { kind: "context", oldLine: 13, newLine: 15, text: "done();" },
];
const PATH = "src/a.ts";

describe("key line marks (§18.11)", () => {
  it("numbers marks in card order, keeps duplicates on one line apart, and skips invalid lines", () => {
    const marks = keyLineMarks([
      keyLine(PATH, 11, "first\nmore"),
      keyLine("src/b.ts", 3, "other file"),
      keyLine(PATH, 11, "same line again"),
      keyLine(PATH, 0, "no such line"),
      keyLine(PATH, 14, "  \n  closing brace  "),
    ]);
    const at11 = marks.get(PATH)!.get(11)!;
    expect(at11.map((mark) => mark.number)).toEqual([1, 3]);
    expect(at11.map((mark) => mark.head)).toEqual(["first", "same line again"]);
    expect(marks.get("src/b.ts")!.get(3)![0]!.number).toBe(2);
    expect(marks.get(PATH)!.has(0)).toBe(false);
    expect(marks.get(PATH)!.get(14)![0]).toMatchObject({ number: 5, head: "closing brace" });
  });

  it("uses the card's circled numbers in the pill's label", () => {
    const marks = keyLineMarks([keyLine(PATH, 10, "a"), keyLine(PATH, 11, "b")]);
    const mark = marks.get(PATH)!.get(11)![0]!;
    expect(markLabel(mark)).toBe(`本单元要看的行 ${circledNumber(2)}：b`);
    expect(circledNumber(2)).toBe("②");
    expect(noteHead("")).toBe("");
  });

  it("maps key lines to stacked rows, merged reindented rows included, never to a deleted line", () => {
    const marks = keyLineMarks([keyLine(PATH, 11, "changed"), keyLine(PATH, 13, "moved in"), keyLine(PATH, 15, "after")]);
    for (const raw of [false, true]) {
      const rows = stackedRows(lines, raw);
      const marked = markedRows(marks, PATH, lines, raw, false);
      expect(marked.map((entry) => entry.newLine)).toEqual([11, 13, 15]);
      for (const entry of marked) {
        expect(rows[entry.row]!.line.kind).not.toBe("del");
        expect(rows[entry.row]!.newLine).toBe(entry.newLine);
      }
    }
    // A deleted line with the same old number as a key line's new number is not marked.
    const delOnly = stackedRows(lines, true).find((row) => row.line.kind === "del" && row.oldLine === 11)!;
    expect(marksAtRow(marks, PATH, delOnly)).toHaveLength(0);
  });

  it("maps key lines to the new (right) half of split rows", () => {
    const marks = keyLineMarks([keyLine(PATH, 11, "changed"), keyLine(PATH, 14, "brace")]);
    const pairs = splitRows(lines, false);
    const marked = markedRows(marks, PATH, lines, false, true);
    expect(marked.map((entry) => entry.newLine)).toEqual([11, 14]);
    // The row with the old `const b = 2;` on the left carries the mark for its right half.
    const [left, right] = pairs[marked[0]!.row]!;
    expect(left?.line.text).toBe("const b = 2;");
    expect(right?.newLine).toBe(11);
    // A row with only a left half (none here past the pairs) never carries one.
    expect(marksAtRow(marks, PATH, undefined)).toHaveLength(0);
  });

  it("marks nothing for a path the diff does not hold, or with no unit", () => {
    const marks = keyLineMarks([keyLine("src/missing.ts", 11, "x")]);
    expect(markedRows(marks, PATH, lines, false, false)).toEqual([]);
    expect(markedRows(undefined, PATH, lines, false, true)).toEqual([]);
  });

  it("finds every key line of the dev fixture's units on a rendered row, numbered as in the card", () => {
    const sample = JSON.parse(
      readFileSync(new URL("../apps/web/src/views/review/fixtures/readability-small.json", import.meta.url), "utf8"),
    ) as ReviewViewResponse;
    const content = sample.content!;
    const index = indexReview(sample.diff!, content);
    const units = content.units.filter((unit) => unit.keyLines.length > 0);
    expect(units.length).toBeGreaterThan(0);
    for (const unit of units) {
      const marks = keyLineMarks(unit.keyLines);
      const found = unit.hunkIds.flatMap((hunkId) => {
        const ref = index.hunkById.get(hunkId)!;
        return markedRows(marks, filePath(ref.file), hunkLines(ref.hunk), true, false).flatMap((entry) => entry.numbers);
      });
      // Every key line inside the unit's hunks shows once, with its card position.
      const inHunks = unit.keyLines.flatMap((line, position) =>
        unit.hunkIds.some((hunkId) => {
          const ref = index.hunkById.get(hunkId)!;
          return filePath(ref.file) === line.path && hunkLines(ref.hunk).some((row) => row.newLine === line.line && row.kind !== "del");
        })
          ? [position + 1]
          : [],
      );
      expect(found.sort((a, b) => a - b)).toEqual(inHunks);
      expect(inHunks.length).toBeGreaterThan(0);
    }
  });
});
