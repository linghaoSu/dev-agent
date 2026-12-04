import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { DiffFile, DiffHunk, DiffLine, ReviewViewHoverSymbol, ReviewViewHoverToken } from "../packages/shared/src/index.ts";

import { ChangeBadge } from "../apps/web/src/views/review/ChangeBadge.tsx";
import { defChange, defLines } from "../apps/web/src/views/review/def-change.ts";
import { cardContent } from "../apps/web/src/views/review/hover.ts";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** §18.8.22 the hover card's「本次新增 / 本次修改 / 本次删除」badge, judged from the definition against the MR's diff. */

const ctx = (oldLine: number, newLine: number, text = "  ctx"): DiffLine => ({ kind: "context", oldLine, newLine, text });
const add = (newLine: number, text = "  added"): DiffLine => ({ kind: "add", newLine, text });
const del = (oldLine: number, text = "  removed"): DiffLine => ({ kind: "del", oldLine, text });

function hunk(hunkId: string, lines: DiffLine[], header: { oldStart: number; oldLines: number; newStart: number; newLines: number }, withLines = true): DiffHunk {
  return { hunkId, ...header, header: "", ...(withLines ? { lines } : {}) };
}

function file(fileId: string, change: DiffFile["change"], hunks: DiffHunk[], paths: { oldPath?: string | null; newPath?: string | null } = {}): DiffFile {
  return {
    fileId,
    oldPath: paths.oldPath === undefined ? `src/${fileId}.ts` : paths.oldPath,
    newPath: paths.newPath === undefined ? `src/${fileId}.ts` : paths.newPath,
    change,
    binary: false,
    generated: false,
    additions: 0,
    deletions: 0,
    hunks,
    truncated: false,
    oldLineCount: 100,
    newLineCount: 100,
  };
}

// f1: a whole new file.
const added = file("f1", "added", [hunk("f1.h1", [add(1), add(2), add(3)], { oldStart: 0, oldLines: 0, newStart: 1, newLines: 3 })], { oldPath: null });
// f2: lines 10–14 head are a new function (all added); line 30 head changed inside a function spanning 28–34;
// a deletion between head 52 and 53 inside a function spanning 50–56; base 70–72 deleted outright.
const modified = file("f2", "modified", [
  hunk("f2.h1", [ctx(9, 9), add(10, "export function fresh() {"), add(11), add(12), add(13), add(14, "}"), ctx(10, 15)], { oldStart: 9, oldLines: 2, newStart: 9, newLines: 7 }),
  hunk("f2.h2", [ctx(24, 29), del(25), add(30), ctx(26, 31)], { oldStart: 24, oldLines: 3, newStart: 29, newLines: 3 }),
  hunk("f2.h3", [ctx(46, 52), del(47), ctx(48, 53)], { oldStart: 46, oldLines: 3, newStart: 52, newLines: 2 }),
  hunk("f2.h4", [ctx(69, 74), del(70, "function legacy() {"), del(71), del(72, "}"), ctx(73, 75)], { oldStart: 69, oldLines: 5, newStart: 74, newLines: 2 }),
]);
// f3: a deleted file.
const deleted = file("f3", "deleted", [hunk("f3.h1", [del(1), del(2)], { oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 })], { newPath: null });
// f4: its hunk lines were omitted (§13.4) and not loaded.
const omitted = file("f4", "modified", [hunk("f4.h1", [], { oldStart: 5, oldLines: 3, newStart: 5, newLines: 4 }, false), hunk("f4.h2", [], { oldStart: 40, oldLines: 0, newStart: 41, newLines: 5 }, false)]);
const files = [added, modified, deleted, omitted];

describe("defChange", () => {
  it("新增: a def in a file the MR added, or whose range is all added lines", () => {
    expect(defChange({ path: "src/f1.ts", line: 2, fileId: "f1" }, files)).toBe("added");
    expect(defChange({ path: "src/f2.ts", line: 10, fileId: "f2", startLine: 10, endLine: 14 }, files)).toBe("added");
    // Found by path when the def carries no fileId.
    expect(defChange({ path: "src/f2.ts", line: 10, startLine: 10, endLine: 14 }, files)).toBe("added");
    // A pure insertion hunk tells it without its lines.
    expect(defChange({ path: "src/f4.ts", line: 42, fileId: "f4", startLine: 41, endLine: 45 }, files)).toBe("added");
  });

  it("修改: an added line inside the range, or a deletion between two of its lines", () => {
    expect(defChange({ path: "src/f2.ts", line: 28, fileId: "f2", startLine: 28, endLine: 34 }, files)).toBe("modified");
    expect(defChange({ path: "src/f2.ts", line: 50, fileId: "f2", startLine: 50, endLine: 56 }, files)).toBe("modified");
    // The declaration line itself added, its body not: modified, not new.
    expect(defChange({ path: "src/f2.ts", line: 14, fileId: "f2", startLine: 14, endLine: 20 }, files)).toBe("modified");
  });

  it("删除: a base def whose lines are all deleted, or in a deleted file", () => {
    expect(defChange({ path: "src/f2.ts", line: 70, fileId: "f2", side: "base", startLine: 70, endLine: 72 }, files)).toBe("deleted");
    expect(defChange({ path: "src/f3.ts", line: 1, fileId: "f3", side: "base" }, files)).toBe("deleted");
    // Rewritten in place: an added line names it again, so it lives on.
    const rewritten = file("f5", "modified", [hunk("f5.h1", [del(3, "function legacy(a) {"), del(4, "}"), add(3, "function legacy(a, b) {"), add(4, "}")], { oldStart: 3, oldLines: 2, newStart: 3, newLines: 2 })]);
    expect(defChange({ path: "src/f5.ts", line: 3, fileId: "f5", side: "base", startLine: 3, endLine: 4 }, [rewritten], "legacy")).toBe("modified");
    expect(defChange({ path: "src/f5.ts", line: 3, fileId: "f5", side: "base", startLine: 3, endLine: 4 }, [rewritten], "other")).toBe("deleted");
  });

  it("无提示: unchanged, a dependency, outside the diff, or lines not here to tell", () => {
    // The deletion right before the range is not inside it.
    expect(defChange({ path: "src/f2.ts", line: 53, fileId: "f2", startLine: 53, endLine: 60 }, files)).toBeNull();
    expect(defChange({ path: "src/f2.ts", line: 90, fileId: "f2", startLine: 88, endLine: 95 }, files)).toBeNull();
    expect(defChange({ path: "react/src/demo/part-9.ts", line: 3, external: "react" }, files)).toBeNull();
    expect(defChange({ path: "src/elsewhere.ts", line: 3 }, files)).toBeNull();
    expect(defChange({ path: "src/f4.ts", line: 6, fileId: "f4", startLine: 5, endLine: 8 }, files)).toBeNull();
    expect(defChange(undefined, files)).toBeNull();
  });

  it("without a range, judges the declaration line alone", () => {
    expect(defLines({ line: 30 })).toEqual({ start: 30, end: 30 });
    // A range that does not hold the line is not trusted.
    expect(defLines({ line: 30, startLine: 40, endLine: 44 })).toEqual({ start: 30, end: 30 });
    expect(defChange({ path: "src/f2.ts", line: 30, fileId: "f2" }, files)).toBe("added");
    expect(defChange({ path: "src/f2.ts", line: 29, fileId: "f2" }, files)).toBeNull();
  });

  it("a drilled level is judged by its own definition, not the token's", () => {
    const token: ReviewViewHoverToken = { line: 3, col: 1, len: 5, hover: "const value: Fresh", def: { path: "src/f2.ts", line: 90, fileId: "f2" }, refs: [{ at: 13, len: 5, id: "0" }] };
    const symbols: Record<string, ReviewViewHoverSymbol> = {
      "0": { name: "Fresh", kind: "interface", text: "interface Fresh {}", def: { path: "src/f1.ts", line: 1, fileId: "f1", startLine: 1, endLine: 3 } },
    };
    expect(defChange(cardContent(token, "src/f2.ts", [], symbols).def, files)).toBeNull();
    expect(defChange(cardContent(token, "src/f2.ts", ["0"], symbols).def, files, symbols["0"]!.name)).toBe("added");
  });
});

describe("ChangeBadge", () => {
  it("draws the three badges in the diff's colours and nothing otherwise", () => {
    expect(renderToStaticMarkup(createElement(ChangeBadge, { change: "added" }))).toBe('<span class="rv-change-badge rv-change-badge-added">本次新增</span>');
    expect(renderToStaticMarkup(createElement(ChangeBadge, { change: "modified" }))).toBe('<span class="rv-change-badge rv-change-badge-modified">本次修改</span>');
    expect(renderToStaticMarkup(createElement(ChangeBadge, { change: "deleted" }))).toBe('<span class="rv-change-badge rv-change-badge-deleted">本次删除</span>');
    expect(renderToStaticMarkup(createElement(ChangeBadge, { change: null }))).toBe("");
  });
});
