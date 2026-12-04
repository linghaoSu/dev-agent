import { describe, expect, it } from "vitest";

import type { DiffHunk } from "../packages/shared/src/index.ts";
import { DEFAULT_TRIVIA_EXTENSIONS, DEFAULT_TRIVIA_MAX_CHANGED_LINES, summarizeDiffTrivia, triviaEligible } from "../packages/shared/src/index.ts";

import { parseUnifiedDiff } from "../apps/server/src/modules/review-view/diff.ts";

/**
 * §13.3「判定原则」: marks only where they are known to be safe. File types
 * outside `REVIEW_VIEW_TRIVIA_EXTENSIONS` get none, and inside it JSX text,
 * lines in a multi-line template, lines with a code `/` (a regular
 * expression cannot be told from a division) and commas next to array holes
 * are left plain. The MR-wide hint is withheld whenever anything is unseen.
 * Each review finding of !169 round 6 has its regression here.
 */

const refs = { baseSha: "b", startSha: "s", headSha: "h" };

function fileDiff(path: string, body: string[], header = "index 1111111..2222222 100644"): string {
  const oldLines = body.filter((line) => !line.startsWith("+")).length;
  const newLines = body.filter((line) => !line.startsWith("-")).length;
  return [`diff --git a/${path} b/${path}`, header, `--- a/${path}`, `+++ b/${path}`, `@@ -1,${oldLines} +1,${newLines} @@`, ...body, ""].join("\n");
}

const pair = (before: string[], after: string[]) => [...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)];
const files = (...diffs: string[]) => parseUnifiedDiff(diffs.join(""), refs).files;
const only = (path: string, body: string[]): DiffHunk => files(fileDiff(path, body))[0]!.hunks[0]!;
const marked = (hunk: DiffHunk) => hunk.trivia !== undefined || hunk.lines!.some((line) => line.reindent || line.moved);
const indentOnly = (path = "src/a.ts") => fileDiff(path, pair(["  a();", "  b();"], ["    a();", "    b();"]));

describe("allow-list of file types", () => {
  it("defaults to the JavaScript / TypeScript family, JSON, Vue, Go and YAML", () => {
    expect(DEFAULT_TRIVIA_EXTENSIONS).toEqual([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".vue", ".go", ".yaml", ".yml"]);
    expect(triviaEligible("src/a.TS", DEFAULT_TRIVIA_EXTENSIONS)).toBe(true);
    expect(triviaEligible("app/x.py", DEFAULT_TRIVIA_EXTENSIONS)).toBe(false);
  });

  it("marks nothing outside the list: Python, CSS, Markdown, shell", () => {
    for (const path of ["app/x.py", "src/a.css", "docs/a.md", "scripts/a.sh"]) {
      expect(marked(only(path, pair(["  a();", "  b();"], ["    a();", "    b();"])))).toBe(false);
    }
  });

  it("follows a configured list", () => {
    const snapshot = parseUnifiedDiff(indentOnly("app/x.py"), refs, { triviaExtensions: [".py"] });
    expect(snapshot.files[0]!.hunks[0]!.trivia).toBe("whitespace");
  });

  it("covers round 5: Python // is outside the list", () => {
    expect(marked(only("app/calc.py", pair(['result = 12 // len("a  b")'], ['  result = 12 // len("a b")'])))).toBe(false);
  });
});

describe("structures that are never marked", () => {
  it("JSX text: <pre>// \"a  b\"</pre> → <pre>// \"a b\"</pre> (round 6)", () => {
    const hunk = only("src/A.tsx", pair(['const el = <pre>// "a  b"</pre>;'], ['  const el = <pre>// "a b"</pre>;']));
    expect(marked(hunk)).toBe(false);
  });

  it("JSX text: a double space between words on a text line", () => {
    const hunk = only("src/A.tsx", ["   <p>", ...pair(["    Hello  world"], ["      Hello world"]), "   </p>"]);
    expect(marked(hunk)).toBe(false);
  });

  it("JSX files still get indentation-only marks when the lines are otherwise identical", () => {
    const hunk = only("src/A.tsx", ["   return (", ...pair(["    <h1>{title}</h1>", "    <p>{text}</p>"], ["      <h1>{title}</h1>", "      <p>{text}</p>"]), "   );"]);
    expect(hunk.trivia).toBe("whitespace");
  });

  it("JSX files get no format mark", () => {
    expect(only("src/A.tsx", pair(["call(", "  a, b);"], ["call(a, b);"])).trivia).toBeUndefined();
    expect(only("src/a.ts", pair(["call(", "  a, b);"], ["call(a, b);"])).trivia).toBe("format");
  });

  it("a line inside a multi-line template leaves the whole hunk plain", () => {
    const hunk = only("src/a.ts", ["   const s = `hello", ...pair(["  x();"], ["    x();"]), "+", "   world`;"]);
    expect(marked(hunk)).toBe(false);
  });

  it("a line with a regular expression (any code `/`) is not marked: /^a{1,}$/ (round 2)", () => {
    expect(marked(only("src/a.ts", pair(["  const re = /^a  b$/;"], ["    const re = /^a b$/;"])))).toBe(false);
  });

  it("commas next to an array hole are not folded: [1, /* keep */ ,] → [1, /* keep */ ] (round 6)", () => {
    expect(only("src/a.ts", pair(["const a = [1, /* keep */ ,];"], ["const a = [1, /* keep */ ];"])).trivia).toBeUndefined();
    expect(only("src/a.ts", pair(["const a = [", "  1,", "  ,", "];"], ["const a = [1, ];"])).trivia).toBeUndefined();
  });

  it("comment text is compared as written: /// <reference path=\"./a  b.d.ts\" /> (round 6)", () => {
    const hunk = only("src/a.ts", pair(['/// <reference path="./a  b.d.ts" />'], ['  /// <reference path="./a b.d.ts" />']));
    expect(marked(hunk)).toBe(false);
  });

  it("comments that only moved in still get the indentation mark", () => {
    expect(only("src/a.ts", pair(["  // don't retry", "  /// <reference path=\"./a.d.ts\" />"], ["    // don't retry", "    /// <reference path=\"./a.d.ts\" />"])).trivia).toBe("whitespace");
  });
});

describe("the MR-wide hint is withheld when something is unseen", () => {
  const summary = (...diffs: string[]) => summarizeDiffTrivia(files(...diffs), DEFAULT_TRIVIA_MAX_CHANGED_LINES, DEFAULT_TRIVIA_EXTENSIONS);

  it("still gives it for indentation alone", () => {
    expect(summary(indentOnly())).toMatchObject({ mostlyTrivia: true, unknownFiles: 0 });
  });

  it("a mode change 100755 → 100644 (round 6)", () => {
    const mode = ["diff --git a/run.sh b/run.sh", "old mode 100755", "new mode 100644", ""].join("\n");
    const result = summary(indentOnly(), mode);
    expect(result).toMatchObject({ mostlyTrivia: false, unknownFiles: 1 });
  });

  it("a blank line added inside a template literal counts as a real change (round 6)", () => {
    const template = fileDiff("src/t.ts", ["   const s = `hello", "+", "   world`;"]);
    const result = summary(indentOnly(), template);
    expect(result).toMatchObject({ changedLines: 1 });
    // The banner then says what is left instead of「没有其他改动」.
    expect(result.changedLines).toBeGreaterThan(0);
  });

  it("a file outside the allow-list", () => {
    expect(summary(indentOnly(), indentOnly("app/x.py"))).toMatchObject({ mostlyTrivia: false, unknownFiles: 1 });
  });

  it("a rename that also changes content", () => {
    const renamed = [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 90%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "index 1111111..2222222 100644",
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -1,2 +1,2 @@",
      "-  a();",
      "-  b();",
      "+    a();",
      "+    b();",
      "",
    ].join("\n");
    expect(summary(indentOnly(), renamed)).toMatchObject({ mostlyTrivia: false, unknownFiles: 1 });
  });
});
