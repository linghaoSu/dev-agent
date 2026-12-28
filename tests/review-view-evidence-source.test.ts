import { describe, expect, it } from "vitest";

import type { DiffHunk } from "../packages/shared/src/index.ts";

import { citedAdditions, citedPath, citedRange, evidenceGroup, evidenceRows, expandRange, previewRows, serverAnchor, sliceAnswer, tokenAnchor } from "../apps/web/src/views/review/evidence-source.ts";

/** §18.14.9 a source evidence's code: the rows, the preview's slice, expanding, the group ← / → steps through. */
const lines = (start: number, end: number) => ({ start, lines: Array.from({ length: end - start + 1 }, (_, i) => `n${start + i}`) });

// new 10 = old 10; old 11 deleted, new 11–12 added; new 13 = old 12. Then a pure deletion ending a hunk: old 31 gone before new 31.
const hunks: DiffHunk[] = [
  {
    hunkId: "f1.h1", oldStart: 10, oldLines: 3, newStart: 10, newLines: 4, header: "",
    lines: [
      { kind: "context", oldLine: 10, newLine: 10, text: "n10" },
      { kind: "del", oldLine: 11, text: "old11" },
      { kind: "add", newLine: 11, text: "n11" },
      { kind: "add", newLine: 12, text: "n12" },
      { kind: "context", oldLine: 12, newLine: 13, text: "n13" },
    ],
  },
  {
    hunkId: "f1.h2", oldStart: 29, oldLines: 2, newStart: 30, newLines: 1, header: "",
    lines: [
      { kind: "context", oldLine: 29, newLine: 30, text: "n30" },
      { kind: "del", oldLine: 30, text: "old30" },
    ],
  },
];

describe("evidenceRows", () => {
  it("lays the diff over the head's lines: added marked, deleted put back in place, old numbers derived outside hunks", () => {
    const rows = evidenceRows(lines(9, 14), { start: 11, end: 12 }, hunks);
    expect(rows.map((row) => [row.kind, row.oldLine ?? null, row.newLine ?? null, row.cited])).toEqual([
      ["context", 9, 9, false],
      ["context", 10, 10, false],
      ["del", 11, null, false],
      ["add", null, 11, true],
      ["add", null, 12, true],
      ["context", 12, 13, false],
      // Outside every hunk: the first hunk added one line net.
      ["context", 13, 14, false],
    ]);
    expect(rows.find((row) => row.kind === "del")?.text).toBe("old11");
    expect(citedAdditions(rows)).toBe(2);
  });

  it("a deletion ending a hunk sits before the line after it; a deletion inside the cited range is cited", () => {
    const rows = evidenceRows(lines(30, 32), { start: 30, end: 31 }, hunks);
    expect(rows.map((row) => [row.kind, row.oldLine ?? null, row.newLine ?? null, row.cited])).toEqual([
      ["context", 29, 30, true],
      ["del", 30, null, true],
      ["context", 31, 31, true],
      ["context", 32, 32, false],
    ]);
  });

  it("lines deleted at the file's end follow its last line once the window reaches the end", () => {
    // a/b/c/d/e → a/b/c: d and e deleted after new line 3.
    const tail: DiffHunk[] = [{
      hunkId: "f1.h1", oldStart: 1, oldLines: 5, newStart: 1, newLines: 3, header: "",
      lines: [
        { kind: "context", oldLine: 1, newLine: 1, text: "a" },
        { kind: "context", oldLine: 2, newLine: 2, text: "b" },
        { kind: "context", oldLine: 3, newLine: 3, text: "c" },
        { kind: "del", oldLine: 4, text: "d" },
        { kind: "del", oldLine: 5, text: "e" },
      ],
    }];
    const end = evidenceRows({ start: 1, lines: ["a", "b", "c"], totalLines: 3 }, { start: 3, end: 3 }, tail);
    expect(end.map((row) => [row.kind, row.oldLine ?? null, row.newLine ?? null, row.text])).toEqual([
      ["context", 1, 1, "a"], ["context", 2, 2, "b"], ["context", 3, 3, "c"], ["del", 4, null, "d"], ["del", 5, null, "e"],
    ]);
    expect(previewRows(end, { start: 3, end: 3 }).rows.map((row) => row.text)).toEqual(["a", "b", "c", "d", "e"]);
    // A window that stops before the end leaves them for「向下展开」.
    expect(evidenceRows({ start: 1, lines: ["a", "b"], totalLines: 3 }, { start: 2, end: 2 }, tail).map((row) => row.text)).toEqual(["a", "b"]);
  });

  it("a file outside the diff: plain context rows, no old numbers", () => {
    const rows = evidenceRows(lines(1, 3), { start: 2, end: 2 }, null);
    expect(rows).toEqual([
      { kind: "context", newLine: 1, text: "n1", index: 0, cited: false },
      { kind: "context", newLine: 2, text: "n2", index: 1, cited: true },
      { kind: "context", newLine: 3, text: "n3", index: 2, cited: false },
    ]);
  });
});

describe("previewRows", () => {
  it("the cited range with 3 lines either side (a deleted row goes with the line after it)", () => {
    const rows = evidenceRows(lines(1, 40), { start: 11, end: 12 }, hunks);
    const { rows: shown, hidden } = previewRows(rows, { start: 11, end: 12 });
    expect(hidden).toBe(0);
    expect(shown.map((row) => row.newLine ?? `del ${row.oldLine}`)).toEqual([8, 9, 10, "del 11", 11, 12, 13, 14, 15]);
  });

  it("keeps the cited implementation visible after a long replacement in a single-revision preview", () => {
    const replacement: DiffHunk = {
      hunkId: "f1.h1", oldStart: 20, oldLines: 140, newStart: 20, newLines: 20, header: "",
      lines: [
        ...Array.from({ length: 140 }, (_, i) => ({ kind: "del" as const, oldLine: 20 + i, text: "removed" })),
        ...Array.from({ length: 20 }, (_, i) => ({ kind: "add" as const, newLine: 20 + i, text: "n" + (20 + i) })),
      ],
    };
    const cited = { start: 20, end: 39 };
    const { rows, hidden } = previewRows(evidenceRows(lines(17, 42), cited, [replacement], false), cited);
    expect(rows).toHaveLength(13);
    expect(rows[3]).toMatchObject({ newLine: 20, text: "n20", kind: "add", cited: true });
    expect(hidden).toBe(10);
  });

  it("past 10 cited lines: the first 10, the rest counted, no trailing context", () => {
    const rows = evidenceRows(lines(1, 60), { start: 20, end: 34 }, null);
    const { rows: shown, hidden } = previewRows(rows, { start: 20, end: 34 });
    expect(hidden).toBe(5);
    expect(shown[0]!.newLine).toBe(17);
    expect(shown[shown.length - 1]!.newLine).toBe(29);
  });
});

describe("the rest", () => {
  it("citedRange / citedPath: endLine defaults to startLine and never precedes it", () => {
    expect(citedRange({ startLine: 5 })).toEqual({ start: 5, end: 5 });
    expect(citedRange({ startLine: 5, endLine: 3 })).toEqual({ start: 5, end: 5 });
    expect(citedPath({ path: "a/b.ts", startLine: 5, endLine: 9 })).toBe("a/b.ts:5-9");
    expect(citedPath({ path: "a/b.ts", startLine: 5 })).toBe("a/b.ts:5");
  });

  it("expandRange: 20 lines either way, stopping at the file's edges", () => {
    expect(expandRange({ start: 30, end: 50, totalLines: 60 }, "up")).toEqual({ start: 10, end: 29 });
    expect(expandRange({ start: 5, end: 50, totalLines: 60 }, "up")).toEqual({ start: 1, end: 4 });
    expect(expandRange({ start: 1, end: 50, totalLines: 60 }, "up")).toBeNull();
    expect(expandRange({ start: 1, end: 50, totalLines: 60 }, "down")).toEqual({ start: 51, end: 60 });
    expect(expandRange({ start: 1, end: 60, totalLines: 60 }, "down")).toBeNull();
  });

  it("evidenceGroup: the group's source evidence in order, each once; the opened one alone when it is not among them", () => {
    const kinds: Record<string, string> = { a: "source", b: "doc", c: "source", d: "source" };
    const kindOf = (id: string) => kinds[id];
    expect(evidenceGroup(["a", "b", "c", "a", "d"], "c", kindOf)).toEqual(["a", "c", "d"]);
    expect(evidenceGroup(["a", "c"], "d", kindOf)).toEqual(["d"]);
    expect(evidenceGroup([], "a", kindOf)).toEqual(["a"]);
  });
});

describe("the dialog's words: the stored slice first", () => {
  const slice = {
    tokens: [
      { line: 12, col: 3, len: 5, hover: "const total: number", def: { path: "src/a.ts", line: 2 }, refs: [{ at: 13, len: 6, symbol: "s1" }] },
      { line: 14, col: 1, len: 8, hover: "组件 DemoSwitch（@sample-ui/core）", def: { path: "switch.vue.d.ts", line: 1, external: "@sample-ui/core@1.0.0" }, component: { name: "DemoSwitch", package: "@sample-ui/core", doc: "k" } },
    ],
    symbols: {
      s1: { name: "number", text: "number", def: { path: "lib.d.ts", line: 1 } },
      b1: { name: "Old", text: "Old", def: { path: "src/old.ts", line: 1, side: "base" as const } },
    },
    componentDocs: { k: { component: "DemoSwitch", package: "@sample-ui/core", title: "Switch", props: [], events: [], slots: [], source: { kind: "llms" as const, url: "u" } } },
  };

  it("sliceAnswer: the token covering the word, with anchors to its definition and the head side's symbols, and its docs", () => {
    const answer = sliceAnswer(slice as never, "f1", 12, 7)!;
    expect(answer).toMatchObject({ status: "ready", stored: true, token: { hover: "const total: number" }, defAt: tokenAnchor("f1", 0), symbolAt: { s1: tokenAnchor("f1", 0, "s1") } });
    expect(answer.symbolAt?.b1).toBeUndefined();
    expect(answer.componentDocs).toBeUndefined();
    expect(sliceAnswer(slice as never, "f1", 14, 1)?.componentDocs).toEqual({ k: slice.componentDocs.k });
    // Past the token's end, or another line: nothing stored there.
    expect(sliceAnswer(slice as never, "f1", 12, 8)).toBeNull();
    expect(sliceAnswer(slice as never, "f1", 13, 3)).toBeNull();
  });

  it("serverAnchor: a stored token's anchor goes to the server as { token }, an issued one as { lookup }", () => {
    expect(serverAnchor(tokenAnchor("f3", 7))).toEqual({ token: { fileId: "f3", side: "new", token: 7 } });
    expect(serverAnchor(tokenAnchor("f3", 7, "q1.2"))).toEqual({ token: { fileId: "f3", side: "new", token: 7, symbol: "q1.2" } });
    expect(serverAnchor("4f0c-uuid")).toEqual({ lookup: "4f0c-uuid" });
  });
});
