import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { DiffHunk, DiffSnapshot } from "../packages/shared/src/index.ts";
import { DEFAULT_TRIVIA_MAX_CHANGED_LINES, summarizeDiffTrivia } from "../packages/shared/src/index.ts";

import { diffManifestOf, parseUnifiedDiff } from "../apps/server/src/modules/review-view/diff.ts";

/**
 * §13.9 of docs/design/review-view-design.md: lines that only changed
 * indentation inside a hunk that also has real changes (code wrapped in a
 * `<div>`, an `if`, a `try`), the `wrap` hunk mark built on them, and the
 * MR-wide "mostly formatting or moves" summary. The experiment MRs !164–!166
 * are kept as real diffs under tests/fixtures/review-view-trivia/.
 */

const refs = { baseSha: "base000", startSha: "start000", headSha: "head000" };

function fileDiff(path: string, hunks: Array<{ oldStart: number; newStart: number; body: string[] }>): string {
  const out = [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`];
  for (const hunk of hunks) {
    const oldLines = hunk.body.filter((line) => !line.startsWith("+")).length;
    const newLines = hunk.body.filter((line) => !line.startsWith("-")).length;
    out.push(`@@ -${hunk.oldStart},${oldLines} +${hunk.newStart},${newLines} @@`, ...hunk.body);
  }
  return `${out.join("\n")}\n`;
}

function only(path: string, body: string[]): DiffHunk {
  return parseUnifiedDiff(fileDiff(path, [{ oldStart: 10, newStart: 10, body }]), refs).files[0]!.hunks[0]!;
}

const fixture = (name: string): DiffSnapshot =>
  parseUnifiedDiff(readFileSync(new URL(`./fixtures/review-view-trivia/${name}.diff`, import.meta.url), "utf8"), refs);

const reindented = (hunk: DiffHunk, kind: "add" | "del") => hunk.lines!.filter((line) => line.kind === kind && line.reindent);

/** The interior shifted by `pad` spaces, as `-` and `+` body lines. */
const shifted = (interior: string[], from: string, to: string) => ({
  del: interior.map((line) => `-${from}${line}`),
  add: interior.map((line) => `+${to}${line}`),
});

describe("reindent: wrapping code in an outer layer", () => {
  const jsx = [
    '<h1 className="title">{title}</h1>',
    "<p>{description}</p>",
    "<Badge tone={tone} />",
    "{children}",
    "<footer>{actions}</footer>",
  ];

  it("TSX: a <div> around unchanged children is wrap, the children are reindented", () => {
    const { del, add } = shifted(jsx, "      ", "        ");
    const hunk = only("src/Card.tsx", [
      "   return (",
      "     <section>",
      ...del,
      '+      <div className="body">',
      ...add,
      "+      </div>",
      "     </section>",
    ]);
    expect(hunk.trivia).toBe("wrap");
    expect(hunk.wrap).toEqual({ reindentedLines: jsx.length, changedLines: 2 });
    expect(reindented(hunk, "add")).toHaveLength(jsx.length);
    expect(reindented(hunk, "del")).toHaveLength(jsx.length);
    // Each side names its partner's line number.
    const firstDel = hunk.lines!.find((line) => line.kind === "del")!;
    const firstAdd = reindented(hunk, "add")[0]!;
    expect(firstDel.reindentPair).toBe(firstAdd.newLine);
    expect(firstAdd.reindentPair).toBe(firstDel.oldLine);
    // The wrapper lines stay real changes.
    expect(hunk.lines!.filter((line) => line.kind === "add" && !line.reindent).map((line) => line.text.trim())).toEqual(['<div className="body">', "</div>"]);
  });

  it("TSX: a fragment <> / </> around unchanged children is wrap", () => {
    const { del, add } = shifted(jsx.slice(0, 3), "    ", "      ");
    const hunk = only("src/Card.tsx", ["   return (", ...del, "+    <>", ...add, "+    </>", "   );"]);
    expect(hunk.trivia).toBe("wrap");
    expect(hunk.wrap).toEqual({ reindentedLines: 3, changedLines: 2 });
  });

  it("an if (x) { … } around a few statements is wrap", () => {
    const body = ["const user = await load(id);", "audit.record(user);", "return render(user);"];
    const { del, add } = shifted(body, "  ", "    ");
    const hunk = only("src/a.ts", [" export async function show(id) {", ...del, "+  if (enabled) {", ...add, "+  }", " }"]);
    expect(hunk.trivia).toBe("wrap");
    expect(hunk.wrap).toEqual({ reindentedLines: 3, changedLines: 2 });
  });

  it("a try { … } catch {} around a few statements is wrap", () => {
    const body = ["const data = JSON.parse(raw);", "validate(data);", "store.save(data);"];
    const { del, add } = shifted(body, "  ", "    ");
    const hunk = only("src/a.ts", [" function load(raw) {", ...del, "+  try {", ...add, "+  } catch {}", " }"]);
    expect(hunk.trivia).toBe("wrap");
    expect(hunk.wrap).toEqual({ reindentedLines: 3, changedLines: 2 });
  });

  it("a line that also changed inside the wrapper is not paired and counts as a real change", () => {
    const body = ["const a = one();", "const b = two();", "const c = three();", "const d = four();", "const e = five();", "use(a, b, c, d, e);"];
    const { del, add } = shifted(body, "  ", "    ");
    add[2] = "+    const c = three(true);";
    const hunk = only("src/a.ts", [" function f() {", ...del, "+  if (ready) {", ...add, "+  }", " }"]);
    expect(hunk.trivia).toBe("wrap");
    expect(hunk.wrap).toEqual({ reindentedLines: 5, changedLines: 4 });
    const changed = hunk.lines!.filter((line) => line.kind !== "context" && !line.reindent).map((line) => line.text.trim());
    expect(changed).toEqual(["const c = three();", "if (ready) {", "const c = three(true);", "}"]);
  });

  it("a line whose string literal changed whitespace is not paired", () => {
    const hunk = only("src/a.ts", [
      " function f() {",
      '-  log("a b");',
      "-  run();",
      "+  if (x) {",
      '+    log("a  b");',
      "+    run();",
      "+  }",
      " }",
    ]);
    const log = hunk.lines!.filter((line) => line.text.includes("log("));
    expect(log.every((line) => !line.reindent)).toBe(true);
    expect(hunk.lines!.filter((line) => line.text.includes("run()")).every((line) => line.reindent)).toBe(true);
  });

  it("does not pair blank lines or bracket-only lines on their own", () => {
    // `}` and blanks equal on both sides, but no real line beside them.
    const hunk = only("src/a.ts", [" f();", "-  }", "-", "+    }", "+", "+  g();", " h();"]);
    expect(hunk.lines!.some((line) => line.reindent)).toBe(false);
    expect(hunk.trivia).toBeUndefined();
  });

  it("pairs a bracket-only line that sits next to a real reindented line", () => {
    const hunk = only("src/a.ts", [
      " start();",
      "-items.forEach((item) => {",
      "-  push(item);",
      "-});",
      "+if (items) {",
      "+  items.forEach((item) => {",
      "+    push(item);",
      "+  });",
      "+}",
      " end();",
    ]);
    expect(hunk.trivia).toBe("wrap");
    expect(hunk.wrap).toEqual({ reindentedLines: 3, changedLines: 2 });
  });

  it("does not pair across a context line: that is a move past it, not a reindent", () => {
    const hunk = only("src/a.ts", ["-  first();", "   keep();", "+    first();", "+    extra();"]);
    expect(hunk.lines!.some((line) => line.reindent)).toBe(false);
  });

  it("does not pair a line moved past a closing brace into the block", () => {
    // `y()` went inside the if; git keeps `}` as context. Only a slide of `}` that keeps one copy matched is allowed.
    const hunk = only("src/a.ts", ["   if (a) {", "     x();", "+    y();", "   }", "-  y();", "   done();"]);
    expect(hunk.lines!.some((line) => line.reindent)).toBe(false);
    expect(hunk.trivia).toBeUndefined();
  });

  it("lets a closing tag git kept as context slide, as in !164", () => {
    // git anchored the old `</div>` (the glyph's) on the new outer one; the inner `</div>` shows as added.
    const hunk = only("src/Card.tsx", [
      "     <section>",
      '-      <div className="glyph">',
      "-        <Icon name={glyph} />",
      '+      <div className="body">',
      '+        <div className="glyph">',
      "+          <Icon name={glyph} />",
      "+        </div>",
      "+        <p>{text}</p>",
      "       </div>",
      "-      <p>{text}</p>",
      "     </section>",
    ]);
    expect(hunk.trivia).toBe("wrap");
    expect(hunk.wrap).toEqual({ reindentedLines: 3, changedLines: 2 });
  });

  it("leaves lines paired but gives no wrap when the real changes outnumber them", () => {
    const hunk = only("src/a.ts", [
      " f();",
      "-  a();",
      "+  if (x) {",
      "+    a();",
      "+    b();",
      "+    c();",
      "+  }",
      " g();",
    ]);
    expect(hunk.trivia).toBeUndefined();
    expect(reindented(hunk, "add")).toHaveLength(1);
  });

  it("a whole hunk that only changed indentation stays whitespace, with every line paired in order", () => {
    const hunk = only("src/a.ts", [" function a() {", "-  if (x) {", "-    run();", "-  }", "+    if (x) {", "+        run();", "+    }", " }"]);
    expect(hunk.trivia).toBe("whitespace");
    expect(hunk.wrap).toBeUndefined();
    expect(reindented(hunk, "add").map((line) => line.reindentPair)).toEqual([11, 12, 13]);
  });

  it("keeps reindented lines out of move pairing", () => {
    const block = ["const one = 1;", "const two = 2;", "const three = 3;"];
    const snapshot = parseUnifiedDiff(
      fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" f() {", ...block.map((line) => `-  ${line}`), "+  if (x) {", ...block.map((line) => `+    ${line}`), "+  }", " }"] }]) +
        fileDiff("src/b.ts", [{ oldStart: 1, newStart: 1, body: [" g();", ...block.map((line) => `+${line}`), " h();"] }]),
      refs,
    );
    const [wrap, copy] = snapshot.files.map((file) => file.hunks[0]!);
    expect(wrap!.trivia).toBe("wrap");
    expect(wrap!.lines!.some((line) => line.moved)).toBe(false);
    expect(copy!.trivia).toBeUndefined();
  });

  it("carries wrap and its counts into the agent's manifest", () => {
    const snapshot = parseUnifiedDiff(fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: [" f() {", "-  a();", "-  b();", "+  try {", "+    a();", "+    b();", "+  } finally {}", " }"] }]), refs);
    expect(diffManifestOf(snapshot).files[0]!.hunks[0]).toMatchObject({ trivia: "wrap", wrap: { reindentedLines: 2, changedLines: 2 } });
  });
});

describe("comments: an apostrophe in a whole-line comment does not open a string", () => {
  it("marks a re-indented JSDoc block with apostrophes as whitespace", () => {
    const hunk = only("src/a.ts", [
      " /**",
      "- * the agent's entry, write it back.",
      "- * so it's dropped",
      "- */",
      "+  * the agent's entry, write it back.",
      "+  * so it's dropped",
      "+  */",
      " const queues = new Map();",
    ]);
    expect(hunk.trivia).toBe("whitespace");
  });

  it("marks a re-indented // comment with an apostrophe as whitespace", () => {
    expect(only("src/a.ts", ["-  // don't retry here", "+    // don't retry here"]).trivia).toBe("whitespace");
  });

  it("does not mark a comment whose words changed", () => {
    expect(only("src/a.ts", ["-  // don't retry", "+    // do retry"]).trivia).toBeUndefined();
  });

  it("goes back to code after */ on the same line", () => {
    expect(only("src/a.ts", [" /*", '-   x */ log("a b");', '+   x */ log("a  b");']).trivia).toBeUndefined();
  });
});

describe("experiment MRs (!164 TSX wrap, !165 format only, !166 move)", () => {
  it("!164: both hunks of the TSX wrap are wrap", () => {
    const [first, second] = fixture("exp-tsx-wrap").files[0]!.hunks;
    expect(first!.trivia).toBe("wrap");
    expect(first!.wrap).toEqual({ reindentedLines: 6, changedLines: 2 });
    expect(second!.trivia).toBe("wrap");
    expect(second!.wrap).toEqual({ reindentedLines: 4, changedLines: 2 });
  });

  it("!165: every hunk of the reformatting is whitespace", () => {
    const hunks = fixture("exp-format-only").files.flatMap((file) => file.hunks);
    expect(hunks.map((hunk) => hunk.trivia)).toEqual(hunks.map(() => "whitespace"));
  });

  it("!164–!166 all read as mostly formatting or moves", () => {
    const tsx = summarizeDiffTrivia(fixture("exp-tsx-wrap").files, DEFAULT_TRIVIA_MAX_CHANGED_LINES);
    expect(tsx).toMatchObject({ mostlyTrivia: true, wrap: 2, changedLines: 4 });
    const format = summarizeDiffTrivia(fixture("exp-format-only").files, DEFAULT_TRIVIA_MAX_CHANGED_LINES);
    expect(format).toMatchObject({ mostlyTrivia: true, whitespace: 2, changedLines: 0 });
    const move = summarizeDiffTrivia(fixture("exp-move").files, DEFAULT_TRIVIA_MAX_CHANGED_LINES);
    expect(move.mostlyTrivia).toBe(true);
    expect(move.moved).toBeGreaterThanOrEqual(3);
    expect(move.changedLines).toBeLessThanOrEqual(DEFAULT_TRIVIA_MAX_CHANGED_LINES);
  });
});

describe("summarizeDiffTrivia: the MR-wide hint", () => {
  const files = (...diffs: string[]) => parseUnifiedDiff(diffs.join(""), refs).files;
  const indent = (path: string) => fileDiff(path, [{ oldStart: 1, newStart: 1, body: ["-  a();", "-  b();", "+    a();", "+    b();"] }]);
  const real = (path: string, count: number) =>
    fileDiff(path, [{ oldStart: 1, newStart: 1, body: [" start();", ...Array.from({ length: count }, (_, index) => `+call${index}();`), " end();"] }]);
  const block = ["const one = 1;", "const two = 2;", "const three = 3;", "const four = 4;"];
  const moveOut = fileDiff("src/from.ts", [{ oldStart: 1, newStart: 1, body: [" a();", ...block.map((line) => `-${line}`), " b();"] }]);
  const moveIn = fileDiff("src/to.ts", [{ oldStart: 1, newStart: 1, body: [" c();", ...block.map((line) => `+${line}`), " d();"] }]);

  it("all formatting: mostly trivia, no real changes", () => {
    expect(summarizeDiffTrivia(files(indent("src/a.ts"), indent("src/b.ts")), 20)).toEqual({
      mostlyTrivia: true, whitespace: 2, format: 0, moved: 0, wrap: 0, explainedLines: 8, changedLines: 0, unknownFiles: 0, maxChangedLines: 20,
    });
  });

  it("all moves: mostly trivia", () => {
    expect(summarizeDiffTrivia(files(moveOut, moveIn), 20)).toMatchObject({ mostlyTrivia: true, moved: 2, explainedLines: 8, changedLines: 0 });
  });

  it("mixed: formatting and moves with a few real lines is still mostly trivia", () => {
    expect(summarizeDiffTrivia(files(moveOut, indent("src/a.ts"), moveIn, real("src/z.ts", 3)), 20)).toMatchObject({
      mostlyTrivia: true, whitespace: 1, moved: 2, changedLines: 3,
    });
  });

  it("threshold boundary: exactly the limit passes, one more does not", () => {
    const many = [indent("src/a.ts"), indent("src/b.ts"), indent("src/c.ts"), indent("src/d.ts"), indent("src/e.ts"), indent("src/f.ts")];
    expect(summarizeDiffTrivia(files(...many, real("src/z.ts", 20)), 20)).toMatchObject({ mostlyTrivia: true, changedLines: 20 });
    expect(summarizeDiffTrivia(files(...many, real("src/z.ts", 21)), 20)).toMatchObject({ mostlyTrivia: false, changedLines: 21 });
  });

  it("is not mostly trivia when real changes outnumber the explained lines", () => {
    expect(summarizeDiffTrivia(files(indent("src/a.ts"), real("src/z.ts", 5)), 20)).toMatchObject({ mostlyTrivia: false, explainedLines: 4, changedLines: 5 });
  });

  it("is not mostly trivia with nothing explained", () => {
    expect(summarizeDiffTrivia(files(real("src/z.ts", 2)), 20).mostlyTrivia).toBe(false);
  });

  it("leaves generated files out", () => {
    const snapshot = parseUnifiedDiff(indent("src/a.ts") + real("pnpm-lock.yaml", 50), refs);
    expect(snapshot.files.find((file) => file.newPath === "pnpm-lock.yaml")!.generated).toBe(true);
    expect(summarizeDiffTrivia(snapshot.files, 20)).toMatchObject({ mostlyTrivia: true, changedLines: 0 });
  });
});

describe("summarizeDiffTrivia: what it cannot see (review of !169)", () => {
  const indentOnly = fileDiff("src/a.ts", [{ oldStart: 1, newStart: 1, body: ["-  a();", "-  b();", "+    a();", "+    b();"] }]);

  it("gives no MR-wide hint when a file was cut by REVIEW_VIEW_MAX_FILE_LINES", () => {
    const cut = fileDiff("src/big.ts", [
      { oldStart: 1, newStart: 1, body: ["-  x();", "+    x();"] },
      { oldStart: 50, newStart: 50, body: Array.from({ length: 50 }, (_, index) => `+real${index}();`) },
    ]);
    const files = parseUnifiedDiff(indentOnly + cut, refs, { maxFileLines: 10 }).files;
    expect(files.find((file) => file.newPath === "src/big.ts")!.truncated).toBe(true);
    expect(summarizeDiffTrivia(files, 20)).toMatchObject({ mostlyTrivia: false, unknownFiles: 1 });
  });

  it("gives no MR-wide hint when a binary file changed", () => {
    const png = ["diff --git a/assets/logo.png b/assets/logo.png", "index 1111111..2222222 100644", "Binary files a/assets/logo.png and b/assets/logo.png differ", ""].join("\n");
    const files = parseUnifiedDiff(indentOnly + png, refs).files;
    expect(files.find((file) => file.newPath === "assets/logo.png")!).toMatchObject({ binary: true, generated: false });
    expect(summarizeDiffTrivia(files, 20)).toMatchObject({ mostlyTrivia: false, unknownFiles: 1 });
  });

  it("still gives it with nothing unseen", () => {
    expect(summarizeDiffTrivia(parseUnifiedDiff(indentOnly, refs).files, 20)).toMatchObject({ mostlyTrivia: true, unknownFiles: 0 });
  });
});
