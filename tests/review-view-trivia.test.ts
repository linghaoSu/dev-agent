import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { DiffSnapshot } from "../packages/shared/src/index.ts";

import { parseUnifiedDiff } from "../apps/server/src/modules/review-view/diff.ts";
import { annotateDiffTrivia, formattingTrivia } from "../apps/server/src/modules/review-view/trivia.ts";

/**
 * §13.3 of docs/design/review-view-design.md: whitespace / format / moved
 * hints, each with a positive and a negative case. Diffs are written the way
 * `git diff --unified=3` prints them and go through `parseUnifiedDiff`, which
 * calls `annotateDiffTrivia` once hunk ids exist.
 */

const refs = { baseSha: "base000", startSha: "start000", headSha: "head000" };

interface HunkSpec {
  oldStart: number;
  newStart: number;
  /** Unified-diff body lines, each starting with " ", "-" or "+". */
  body: string[];
}

function fileDiff(path: string, hunks: HunkSpec[]): string {
  const out = [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`];
  for (const hunk of hunks) {
    const oldLines = hunk.body.filter((line) => !line.startsWith("+")).length;
    const newLines = hunk.body.filter((line) => !line.startsWith("-")).length;
    out.push(`@@ -${hunk.oldStart},${oldLines} +${hunk.newStart},${newLines} @@`, ...hunk.body);
  }
  return `${out.join("\n")}\n`;
}

function parse(...files: string[]): DiffSnapshot {
  return parseUnifiedDiff(files.join(""), refs);
}

const hunk = (snapshot: DiffSnapshot, hunkId: string) =>
  snapshot.files.flatMap((file) => file.hunks).find((item) => item.hunkId === hunkId)!;

describe("trivia: whitespace", () => {
  it("marks a re-indented block as whitespace-only", () => {
    const snapshot = parse(fileDiff("src/a.ts", [{
      oldStart: 10,
      newStart: 10,
      body: [
        " function a() {",
        "-  if (x) {",
        "-    run();",
        "-  }",
        "+    if (x) {",
        "+        run();",
        "+    }",
        " }",
      ],
    }]));
    expect(hunk(snapshot, "f1.h1").trivia).toBe("whitespace");
  });

  it("counts tabs-to-spaces and trailing whitespace as whitespace-only", () => {
    expect(formattingTrivia({ lines: [
      { kind: "del", oldLine: 1, text: "\tconst a = 1;  " },
      { kind: "add", newLine: 1, text: "  const a = 1;" },
    ] })).toBe("whitespace");
  });

  it("does not mark a hunk whose text changed beyond whitespace", () => {
    const snapshot = parse(fileDiff("src/a.ts", [{
      oldStart: 10,
      newStart: 10,
      body: [
        "-  if (x) {",
        "+    if (y) {",
      ],
    }]));
    expect(hunk(snapshot, "f1.h1").trivia).toBeUndefined();
  });

  it("does not mark whitespace when the line pairs differ in order", () => {
    // Same lines, swapped: equal counts, but not pairwise equal, and joined
    // they differ too.
    expect(formattingTrivia({ lines: [
      { kind: "del", oldLine: 1, text: "a();" },
      { kind: "del", oldLine: 2, text: "b();" },
      { kind: "add", newLine: 1, text: "b();" },
      { kind: "add", newLine: 2, text: "a();" },
    ] })).toBeUndefined();
  });
});

describe("trivia: format", () => {
  it("marks a call rewrapped over several lines as format-only", () => {
    const snapshot = parse(fileDiff("src/a.ts", [{
      oldStart: 5,
      newStart: 5,
      body: [
        " const value = 1;",
        "-call(first, second, third);",
        "+call(",
        "+  first,",
        "+  second,",
        "+  third,",
        "+);",
        " return value;",
      ],
    }]));
    // §13.9: a trailing comma added before `)` is layout (what prettier does as it wraps).
    expect(hunk(snapshot, "f1.h1").trivia).toBe("format");

    const rewrapped = parse(fileDiff("src/a.ts", [{
      oldStart: 5,
      newStart: 5,
      body: [
        "-call(first, second, third);",
        "+call(",
        "+  first,",
        "+  second,",
        "+  third",
        "+);",
      ],
    }]));
    expect(hunk(rewrapped, "f1.h1").trivia).toBe("format");
  });

  it("marks a brace moved to its own line as format-only", () => {
    expect(formattingTrivia({ lines: [
      { kind: "del", oldLine: 1, text: "if (ok) {" },
      { kind: "add", newLine: 1, text: "if (ok)" },
      { kind: "add", newLine: 2, text: "{" },
    ] })).toBe("format");
  });

  it("does not mark a reflow that also changes a token", () => {
    expect(formattingTrivia({ lines: [
      { kind: "del", oldLine: 1, text: "call(a, b);" },
      { kind: "add", newLine: 1, text: "call(" },
      { kind: "add", newLine: 2, text: "  a, c);" },
    ] })).toBeUndefined();
  });
});

describe("trivia: moved", () => {
  const block = ["export function helper(value: number) {", "  const doubled = value * 2;", "  return doubled + 1;", "}"];

  it("marks a block moved to another file on both ends", () => {
    const snapshot = parse(
      fileDiff("src/a.ts", [{
        oldStart: 20,
        newStart: 20,
        body: [" const before = 1;", ...block.map((line) => `-${line}`), " const after = 2;"],
      }]),
      fileDiff("src/b.ts", [{
        oldStart: 3,
        newStart: 3,
        body: [" import x from \"x\";", "+", ...block.map((line) => `+  ${line}`), " export {};"],
      }]),
    );
    const from = hunk(snapshot, "f1.h1");
    const to = hunk(snapshot, "f2.h1");
    // Re-indented on the way and with a blank line added: still a move.
    expect(from.trivia).toBe("moved");
    expect(from.movedTo).toEqual([{ hunkId: "f2.h1", line: 5, side: "new" }]);
    expect(to.trivia).toBe("moved");
    expect(to.movedFrom).toEqual([{ hunkId: "f1.h1", line: 21, side: "old" }]);
    // A whole-hunk move carries no per-line marks.
    expect([...from.lines!, ...to.lines!].some((line) => line.moved)).toBe(false);
  });

  it("marks a move between two hunks of the same file", () => {
    const snapshot = parse(fileDiff("src/a.ts", [
      { oldStart: 10, newStart: 10, body: [" a();", ...block.map((line) => `-${line}`), " b();"] },
      { oldStart: 80, newStart: 76, body: [" c();", ...block.map((line) => `+${line}`), " d();"] },
    ]));
    expect(hunk(snapshot, "f1.h1").trivia).toBe("moved");
    expect(hunk(snapshot, "f1.h2").trivia).toBe("moved");
    expect(hunk(snapshot, "f1.h2").movedFrom).toEqual([{ hunkId: "f1.h1", line: 11, side: "old" }]);
  });

  it("does not count a run shorter than 3 lines as moved", () => {
    const snapshot = parse(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" a();", "-  first();", "-  second();", " b();"] }]),
      fileDiff("src/b.ts", [{ oldStart: 1, newStart: 1, body: [" c();", "+  first();", "+  second();", " d();"] }]),
    );
    for (const item of snapshot.files.flatMap((file) => file.hunks)) {
      expect(item.trivia).toBeUndefined();
      expect(item.lines!.some((line) => line.moved)).toBe(false);
    }
  });

  it("does not count brackets and punctuation alone as a move", () => {
    const snapshot = parse(
      fileDiff("src/a.vue", [{ oldStart: 240, newStart: 200, body: ["   if (x) {", "-    }", "-  });", "-});", "-", " // ===== Models ====="] }]),
      fileDiff("tests/a.spec.ts", [{ oldStart: 0, newStart: 1, body: ["+const api = vi.hoisted(() => ({", "+  run: vi.fn(),", "+    }", "+  });", "+});"] }]),
    );
    for (const item of snapshot.files.flatMap((file) => file.hunks)) {
      expect(item.trivia).toBeUndefined();
      expect(item.lines!.some((line) => line.moved)).toBe(false);
    }
  });

  it("does not let blank lines make up the 3 lines", () => {
    const snapshot = parse(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" a();", "-first();", "-", "-second();", " b();"] }]),
      fileDiff("src/b.ts", [{ oldStart: 1, newStart: 1, body: [" c();", "+first();", "+", "+second();", " d();"] }]),
    );
    expect(hunk(snapshot, "f1.h1").trivia).toBeUndefined();
    expect(hunk(snapshot, "f2.h1").trivia).toBeUndefined();
  });

  it("marks lines, not the hunk, when only part of a hunk moved", () => {
    const snapshot = parse(
      fileDiff("src/a.ts", [{
        oldStart: 30,
        newStart: 30,
        body: [" keep();", ...block.map((line) => `-${line}`), "-legacy();", "+modern();", " keep();"],
      }]),
      fileDiff("src/b.ts", [{ oldStart: 1, newStart: 1, body: [" top();", ...block.map((line) => `+${line}`), " end();"] }]),
    );
    const from = hunk(snapshot, "f1.h1");
    expect(from.trivia).toBeUndefined();
    expect(from.movedTo).toBeUndefined();
    const marked = from.lines!.filter((line) => line.moved);
    expect(marked.map((line) => [line.oldLine, line.moved])).toEqual([
      [31, { hunkId: "f2.h1", line: 2, side: "new" }],
      [32, { hunkId: "f2.h1", line: 3, side: "new" }],
      [33, { hunkId: "f2.h1", line: 4, side: "new" }],
      [34, { hunkId: "f2.h1", line: 5, side: "new" }],
    ]);
    expect(from.lines!.find((line) => line.text === "legacy();")!.moved).toBeUndefined();
    // The destination took nothing but the moved block, so it is a whole move.
    const to = hunk(snapshot, "f2.h1");
    expect(to.trivia).toBe("moved");
    expect(to.movedFrom).toEqual([{ hunkId: "f1.h1", line: 31, side: "old" }]);
  });

  it("does not treat code re-indented inside the same hunk as a move", () => {
    const snapshot = parse(fileDiff("src/a.ts", [{
      oldStart: 1,
      newStart: 1,
      body: [
        " start();",
        "-one();",
        "-two();",
        "-three();",
        "+if (enabled) {",
        "+  one();",
        "+  two();",
        "+  three();",
        "+}",
        " end();",
      ],
    }]));
    const only = hunk(snapshot, "f1.h1");
    // §13.9: it is an outer layer around reindented lines instead.
    expect(only.trivia).toBe("wrap");
    expect(only.lines!.some((line) => line.moved)).toBe(false);
  });

  it("pairs each line once when the same block is added twice", () => {
    const snapshot = parse(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" a();", ...block.map((line) => `-${line}`), " b();"] }]),
      fileDiff("src/b.ts", [{ oldStart: 1, newStart: 1, body: [" c();", ...block.map((line) => `+${line}`), " d();"] }]),
      fileDiff("src/c.ts", [{ oldStart: 1, newStart: 1, body: [" e();", ...block.map((line) => `+${line}`), " f();"] }]),
    );
    expect(hunk(snapshot, "f2.h1").trivia).toBe("moved");
    // The second copy is new code, not a move.
    expect(hunk(snapshot, "f3.h1").trivia).toBeUndefined();
    expect(hunk(snapshot, "f3.h1").lines!.some((line) => line.moved)).toBe(false);
  });

  it("ignores generated files when pairing moves", () => {
    const snapshot = parseUnifiedDiff(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" a();", ...block.map((line) => `-${line}`), " b();"] }]) +
        fileDiff("src/gen/api.ts", [{ oldStart: 1, newStart: 1, body: [" c();", ...block.map((line) => `+${line}`), " d();"] }]),
      refs,
      { generated: { globs: ["src/gen/**"] } },
    );
    expect(hunk(snapshot, "f1.h1").trivia).toBeUndefined();
    expect(hunk(snapshot, "f2.h1").trivia).toBeUndefined();
  });

  it("gives no trivia to a hunk cut by the per-file line limit", () => {
    const snapshot = parseUnifiedDiff(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: ["-  x();", "-  y();", "+x();", "+y();"] }]),
      refs,
      { maxFileLines: 3 },
    );
    expect(snapshot.files[0]!.truncated).toBe(true);
    expect(hunk(snapshot, "f1.h1").trivia).toBeUndefined();
  });

  it("is idempotent: annotating twice gives the same marks", () => {
    const snapshot = parse(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" a();", ...block.map((line) => `-${line}`), " b();"] }]),
      fileDiff("src/b.ts", [{ oldStart: 1, newStart: 1, body: [" c();", ...block.map((line) => `+${line}`), " d();"] }]),
    );
    const once = structuredClone(snapshot.files);
    annotateDiffTrivia(snapshot.files);
    expect(snapshot.files).toEqual(once);
  });
});

describe("trivia: string and template literals keep their whitespace", () => {
  const pair = (before: string, after: string) => formattingTrivia({ lines: [
    { kind: "del", oldLine: 1, text: before },
    { kind: "add", newLine: 1, text: after },
  ] });

  it("does not mark a whitespace change inside a double-quoted string", () => {
    expect(pair('const label = "a b";', 'const label = "ab";')).toBeUndefined();
  });

  it("does not mark a whitespace change inside a single-quoted string", () => {
    expect(pair("const label = 'a b';", "const label = 'ab';")).toBeUndefined();
  });

  it("does not mark a reflow that also changes whitespace inside a string as format", () => {
    expect(formattingTrivia({ lines: [
      { kind: "del", oldLine: 1, text: 'call("a b",' },
      { kind: "del", oldLine: 2, text: "  c);" },
      { kind: "add", newLine: 1, text: 'call("ab", c);' },
    ] })).toBeUndefined();
  });

  it("still marks indentation outside the literals, with the literals unchanged", () => {
    expect(pair('  log("a b", \'c  d\');', '    log("a b",  \'c  d\');')).toBe("whitespace");
    expect(formattingTrivia({ lines: [
      { kind: "del", oldLine: 1, text: 'call("a b",' },
      { kind: "del", oldLine: 2, text: "  c);" },
      { kind: "add", newLine: 1, text: 'call("a b", c);' },
    ] })).toBe("format");
  });

  it("does not let an escaped quote end the string", () => {
    expect(pair('const s = "say \\"hi there\\"";', 'const s = "say \\"hithere\\"";')).toBeUndefined();
    expect(pair("const s = 'it\\'s a b';", "const s = 'it\\'s ab';")).toBeUndefined();
    expect(pair('  const s = "say \\"hi there\\"";', '\tconst s = "say \\"hi there\\"";')).toBe("whitespace");
  });

  it("keeps template literal text, including strings nested in an interpolation", () => {
    expect(pair("const s = `a ${b} c`;", "const s = `a ${b}c`;")).toBeUndefined();
    expect(pair("const s = `x ${f(`a b`)}`;", "const s = `x ${f(`ab`)}`;")).toBeUndefined();
    expect(pair("const s = `x ${f(\"a b\")}`;", "const s = `x ${f(\"ab\")}`;")).toBeUndefined();
    // Whitespace inside the interpolation is code, not text.
    expect(pair("const s = `a ${ b } c`;", "  const s = `a ${b} c`;")).toBe("whitespace");
  });

  it("gives up when a quote is not closed on the line", () => {
    // A quote in a regular expression, a string continued with a backslash: no safe split, so no mark.
    // (§13.9: an apostrophe in a comment is prose and does get the mark.)
    expect(pair("  const re = /'/;", "    const re = /'/;")).toBeUndefined();
    expect(pair('  const s = "a \\', '    const s = "a \\')).toBeUndefined();
  });

  it("gives up inside a template literal that spans lines", () => {
    const snapshot = parse(fileDiff("src/a.ts", [{
      oldStart: 10,
      newStart: 10,
      body: [
        " const sql = `",
        "-  select a",
        "+    select a",
        " `;",
      ],
    }]));
    expect(hunk(snapshot, "f1.h1").trivia).toBeUndefined();
  });

  it("does not pair a moved block whose string literals changed whitespace", () => {
    const strings = ['log("start  now");', 'log("a b");', "log('c d');"];
    const snapshot = parse(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" a();", ...strings.map((line) => `-${line}`), " b();"] }]),
      fileDiff("src/b.ts", [{
        oldStart: 1,
        newStart: 1,
        body: [" c();", ...strings.map((line) => `+  ${line.replace(/(["']) ?(\w+) +/, "$1$2 ")}`), " d();"],
      }]),
    );
    // The first string lost a space: the run is broken before 3 lines pair.
    expect(snapshot.files[1]!.hunks[0]!.lines!.map((line) => line.text)).toContain('  log("start now");');
    expect(hunk(snapshot, "f1.h1").trivia).toBeUndefined();
    expect(hunk(snapshot, "f2.h1").trivia).toBeUndefined();

    // Re-indented outside the strings only: still a move.
    const moved = parse(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" a();", ...strings.map((line) => `-${line}`), " b();"] }]),
      fileDiff("src/b.ts", [{ oldStart: 1, newStart: 1, body: [" c();", ...strings.map((line) => `+    ${line}`), " d();"] }]),
    );
    expect(hunk(moved, "f1.h1").trivia).toBe("moved");
    expect(hunk(moved, "f2.h1").trivia).toBe("moved");
  });
});

describe("trivia: whitespace that keeps tokens apart is not layout", () => {
  const pair = (before: string, after: string) => formattingTrivia({ lines: [
    { kind: "del", oldLine: 1, text: before },
    { kind: "add", newLine: 1, text: after },
  ] });

  it("does not mark joining a keyword to an identifier: typeof x / typeofx", () => {
    expect(pair("const t = typeof x;", "const t = typeofx;")).toBeUndefined();
  });

  it("does not mark joining two operators: a + +b / a ++b", () => {
    expect(pair("const n = a + +b;", "const n = a ++b;")).toBeUndefined();
  });

  it("does not mark joining return to its value: return x / returnx", () => {
    expect(pair("  return x;", "  returnx;")).toBeUndefined();
    // Nor when the reflow is what glued them.
    expect(formattingTrivia({ lines: [
      { kind: "del", oldLine: 1, text: "return" },
      { kind: "del", oldLine: 2, text: "  x;" },
      { kind: "add", newLine: 1, text: "returnx;" },
    ] })).toBeUndefined();
  });

  it("still drops whitespace next to brackets, commas and semicolons", () => {
    expect(pair("foo( a, b );", "foo(a,b);")).toBe("whitespace");
    expect(formattingTrivia({ lines: [
      { kind: "del", oldLine: 1, text: "foo( a," },
      { kind: "del", oldLine: 2, text: "  b );" },
      { kind: "add", newLine: 1, text: "foo(a,b);" },
    ] })).toBe("format");
  });

  it("still marks pure indentation, keywords and operators kept apart", () => {
    expect(pair("  const t = typeof x + +b;", "\t\tconst  t = typeof  x + +b;")).toBe("whitespace");
  });

  it("does not pair a moved block whose tokens were glued together", () => {
    const block = ["const t = typeof x;", "const n = a + +b;", "return t;"];
    const snapshot = parse(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" a();", ...block.map((line) => `-${line}`), " b();"] }]),
      fileDiff("src/b.ts", [{
        oldStart: 1,
        newStart: 1,
        body: [" c();", ...block.map((line) => `+  ${line.replace("a + +b", "a ++b")}`), " d();"],
      }]),
    );
    expect(hunk(snapshot, "f1.h1").trivia).toBeUndefined();
    expect(hunk(snapshot, "f2.h1").trivia).toBeUndefined();
  });
});

describe("trivia: a line break that automatic semicolon insertion reads is not layout", () => {
  const reflow = (deleted: string[], added: string[]) => formattingTrivia({ lines: [
    ...deleted.map((text, index) => ({ kind: "del" as const, oldLine: index + 1, text })),
    ...added.map((text, index) => ({ kind: "add" as const, newLine: index + 1, text })),
  ] });

  it("does not mark return / x; against return x; as format", () => {
    expect(reflow(["return", "  x;"], ["return x;"])).toBeUndefined();
    expect(reflow(["return x;"], ["return // done", "  x;"])).toBeUndefined();
  });

  it("does not mark throw / err against throw err as format", () => {
    expect(reflow(["throw", "  err;"], ["throw err;"])).toBeUndefined();
  });

  it("does not mark a / ++b against a++ / b as format", () => {
    expect(reflow(["a", "++b;"], ["a++", "b;"])).toBeUndefined();
  });

  it("still marks a call after return rewrapped over several lines as format", () => {
    expect(reflow(["return foo(", "  a,", "  b", ");"], ["return foo(a, b);"])).toBe("format");
  });
});

/** Lines as `formattingTrivia` takes them: `before` deleted, `after` added, in order. */
function sides(before: string[], after: string[]) {
  return { lines: [
    ...before.map((text, index) => ({ kind: "del" as const, oldLine: index + 1, text })),
    ...after.map((text, index) => ({ kind: "add" as const, newLine: index + 1, text })),
  ] };
}

describe("trivia: comments are prose, not code (experiment !165)", () => {
  /**
   * The whole of `file-write-queue.ts` (main, as !165 found it) with its
   * indentation doubled, shaped the way git prints it: blank lines stay
   * context, each run of non-blank lines is deleted then added.
   */
  function doubled(source: string): string {
    const lines = source.replace(/\n$/, "").split("\n");
    const body: string[] = [];
    for (let start = 0; start < lines.length; ) {
      if (lines[start] === "") {
        body.push(" ");
        start += 1;
        continue;
      }
      let end = start;
      while (end < lines.length && lines[end] !== "") end += 1;
      const block = lines.slice(start, end);
      body.push(...block.map((line) => `-${line}`), ...block.map((line) => `+${line.replace(/^ +/, (lead) => lead + lead)}`));
      start = end;
    }
    return fileDiff("apps/server/src/file-write-queue.ts", [{ oldStart: 1, newStart: 1, body }]);
  }

  it("marks file-write-queue.ts with its indentation doubled as whitespace", () => {
    const source = readFileSync(new URL("./fixtures/review-view-trivia/file-write-queue.ts.txt", import.meta.url), "utf8");
    const snapshot = parse(doubled(source));
    expect(snapshot.files[0]!.hunks.map((item) => item.trivia)).toEqual(snapshot.files[0]!.hunks.map(() => "whitespace"));
  });

  it("ignores an apostrophe in a trailing // comment", () => {
    expect(formattingTrivia(sides(["  queue.delete(key); // the other's turn"], ["    queue.delete(key); // the other's turn"]))).toBe("whitespace");
  });

  it("ignores backticks and apostrophes in a JSDoc block, continuation lines included", () => {
    // The hunk starts inside the block: no `/**` line to carry the state from.
    expect(formattingTrivia(sides(
      [" * Runs `operation` after every queued one for `key`;", " * the agent's entry wins.", " */"],
      ["   * Runs `operation` after every queued one for `key`;", "   * the agent's entry wins.", "   */"],
    ))).toBe("whitespace");
  });

  it("ignores quotes in a /* … */ comment in the middle of a line", () => {
    expect(formattingTrivia(sides(["  run(/* don't */ x);"], ["    run( /* don't */ x );"]))).toBe("whitespace");
  });

  it("does not take // or /* inside a string for a comment", () => {
    expect(formattingTrivia(sides(['  const url = "http://a  b";'], ['    const url = "http://a b";']))).toBeUndefined();
    expect(formattingTrivia(sides(["  const s = '/* a  b';"], ["    const s = '/* a b';"]))).toBeUndefined();
    expect(formattingTrivia(sides(['  const url = "http://a";'], ['    const url = "http://a";']))).toBe("whitespace");
  });

  it("gives up on // after a slash that may open a regular expression", () => {
    expect(formattingTrivia(sides(["  const re = /a\\//; // it's"], ["    const re = /a\\//; // it's"]))).toBeUndefined();
  });

  it("does not let a line comment swallow the next line when rewrapping", () => {
    // `// note` / `run();` is not `// note run();`: the second commented the call out.
    expect(formattingTrivia(sides(["  x(); // note", "  run();"], ["  x(); // note run();"]))).toBeUndefined();
  });
});

describe("trivia: a trailing comma before a closing bracket is layout to format (experiment !163)", () => {
  it("marks a signature rewrapped onto one line without its trailing comma as format", () => {
    expect(formattingTrivia(sides(
      ["function describe(", "  title: string,", "  severity: string | undefined,", "): {"],
      ["function describe(title: string, severity: string | undefined): {"],
    ), "src/report.ts")).toBe("format");
  });

  it("marks [a, b,] → [a, b] as format", () => {
    expect(formattingTrivia(sides(["const list = [", "  a,", "  b,", "];"], ["const list = [a, b];"]), "src/a.ts")).toBe("format");
  });

  it("still counts a comma between two arguments", () => {
    expect(formattingTrivia(sides(["f(", "  a,", "  b", ");"], ["f(a b);"]))).toBeUndefined();
  });

  it("does not drop one of two commas: [a,,] has a hole", () => {
    expect(formattingTrivia(sides(["const list = [", "  a,,", "];"], ["const list = [a,];"]))).toBeUndefined();
  });

  it("keeps a comma inside a string", () => {
    expect(formattingTrivia(sides(['f("a,",', '  b);'], ['f("a", b);']))).toBeUndefined();
    expect(formattingTrivia(sides(['f(",)"', ');'], ['f(")");']))).toBeUndefined();
  });

  it("does not treat a dropped trailing comma as whitespace", () => {
    expect(formattingTrivia(sides(["  f(a,)"], ["    f(a)"]))).not.toBe("whitespace");
  });
});

describe("trivia: a comment boundary that moved is not layout (review of !169)", () => {
  it("does not mark `// don't retry` / `run();` → `// don't retry run();` as format", () => {
    expect(formattingTrivia(sides(["// don't retry", "run();"], ["// don't retry run();"]))).toBeUndefined();
  });

  it("does not mark code moved into a block comment as format", () => {
    expect(formattingTrivia(sides(["/* note */", "run();"], ["/* note", "run(); */"]))).toBeUndefined();
    expect(formattingTrivia(sides(["/* note */ run();"], ["/* note run(); */"]))).toBeUndefined();
  });

  it("does not mark code moved out of a block comment as format", () => {
    expect(formattingTrivia(sides(["/* note", "run(); */"], ["/* note */", "run();"]))).toBeUndefined();
  });

  it("does not mark a line comment that took a following line's place", () => {
    expect(formattingTrivia(sides(["a(); // x", "b();"], ["a();", "// x b();"]))).toBeUndefined();
  });

  it("still marks comments whose inside only changed indentation as whitespace", () => {
    expect(formattingTrivia(sides(["  // don't retry", "  run();"], ["    // don't retry", "    run();"]))).toBe("whitespace");
    // §13.3「判定原则」: comment text is compared as written, so a space inside it is a change.
    expect(formattingTrivia(sides(["  // don't  retry"], ["    // don't retry"]))).toBeUndefined();
    expect(formattingTrivia(sides(["/* a", "   b's */"], ["/* a", "      b's */"]))).toBe("whitespace");
  });
});

describe("trivia: a comma in a regular expression is never a trailing comma (review of !169)", () => {
  it("does not mark /^a{1,}$/ → /^a{1}$/ as format", () => {
    expect(formattingTrivia(sides(["const re = /^a{1,}$/;"], ["const re = /^a{1}$/;"]))).toBeUndefined();
    expect(formattingTrivia(sides(["const re = /^a{1,}$/;", "use(re);"], ["const re = /^a{1}$/; use(re);"]))).toBeUndefined();
  });

  it("does not mark /[a,]/ → /[a]/ as format", () => {
    expect(formattingTrivia(sides(["const re = /[a,]/;"], ["const re = /[a]/;"]))).toBeUndefined();
  });

  it("still drops a trailing comma on a line without a slash", () => {
    expect(formattingTrivia(sides(["call(", "  a,", ");"], ["call(a);"]), "src/a.ts")).toBe("format");
  });
});

describe("trivia: a line break inside a block comment is a line break to ASI (review of !169)", () => {
  it("does not mark return /* don't / retry */ value; → one line as format", () => {
    expect(formattingTrivia(sides(["  return /* don't", "  retry */ value;"], ["  return /* don't retry */ value;"]))).toBeUndefined();
    expect(formattingTrivia(sides(["  return /* note */ value;"], ["  return /* note", "  */ value;"]))).toBeUndefined();
  });

  it("does not mark any reflow across a block comment's line break as format", () => {
    expect(formattingTrivia(sides(["call(a, /* first", "  second */ b);"], ["call(a, /* first second */ b);"]))).toBeUndefined();
  });

  it("still marks a re-indented multi-line block comment as whitespace", () => {
    expect(formattingTrivia(sides(["  return /* don't", "  retry */ value;"], ["    return /* don't", "    retry */ value;"]))).toBe("whitespace");
  });
});

describe("trivia: trailing commas fold only in JavaScript / TypeScript (review of !169)", () => {
  const one = (path: string, before: string[], after: string[]) =>
    parse(fileDiff(path, [{ oldStart: 1, newStart: 1, body: [...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)] }])).files[0]!.hunks[0]!.trivia;

  it("does not mark a Python one-element tuple turned scalar as format", () => {
    expect(one("app/values.py", ["value = (", "    1,", ")"], ["value = (1)"])).toBeUndefined();
  });

  it("does not mark a Rust one-element tuple turned scalar as format", () => {
    expect(one("src/main.rs", ["let value = (", "    1,", ");"], ["let value = (1);"])).toBeUndefined();
  });

  it("still folds a trailing comma in JavaScript / TypeScript files", () => {
    for (const path of ["src/a.ts", "src/a.js", "src/a.mjs", "src/a.cts"]) {
      expect(one(path, ["call(", "  a,", ");"], ["call(a);"])).toBe("format");
    }
  });

  it("still marks a rewrap that keeps every comma as format", () => {
    expect(one("src/values.js", ["value = (", "    1,", "    2)"], ["value = (1, 2)"])).toBe("format");
  });
});

describe("trivia: comment syntax only where the language has it (review of !169, round 5)", () => {
  const one = (path: string, before: string[], after: string[]) =>
    parse(fileDiff(path, [{ oldStart: 1, newStart: 1, body: [...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)] }])).files[0]!.hunks[0]!.trivia;

  it("does not take a multiplication continuation line for a comment line", () => {
    expect(one("src/a.ts", ["  * \"a  b\".length;"], ["    * \"a b\".length;"])).toBeUndefined();
  });

  it("does not take Python's // (floor division) for a comment", () => {
    expect(one("app/calc.py", ['result = 12 // len("a  b")'], ['  result = 12 // len("a b")'])).toBeUndefined();
  });

  it("still reads // and /* */ comments in C-family files", () => {
    expect(one("src/a.ts", ["  x(); // it's", "  /* don't */ y();"], ["    x(); // it's", "    /* don't */ y();"])).toBe("whitespace");
    expect(one("src/main.js", ["  x(); // it's"], ["    x(); // it's"])).toBe("whitespace");
  });

  it("still reads a JSDoc block whose /** opens in the hunk", () => {
    expect(one("src/a.ts", ["/**", " * the agent's turn", " */"], ["  /**", "   * the agent's turn", "   */"])).toBe("whitespace");
  });
});
