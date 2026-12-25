import { describe, expect, it } from "vitest";

import {
  computeCodeFoldRanges,
  resolveFoldVisibility,
  type CodeFoldRow,
} from "../apps/web/src/views/review/code-fold.ts";

function rowsOf(lines: string[], startLine = 1, kind: CodeFoldRow["kind"] = "context"): CodeFoldRow[] {
  return lines.map((text, idx) => ({
    key: `r${startLine + idx}`,
    text,
    lineNumber: startLine + idx,
    kind,
  }));
}

describe("computeCodeFoldRanges", () => {
  it("detects brace blocks and keeps the closing brace line visible", () => {
    const rows = rowsOf([
      "export function demo() {", // r1
      "  const a = 1;",            // r2
      "  if (a > 0) {",            // r3
      "    return a;",             // r4
      "  }",                       // r5
      "  return 0;",               // r6
      "}",                         // r7
    ]);
    const ranges = computeCodeFoldRanges(rows, "src/demo.ts");
    expect(ranges).toEqual([
      { startKey: "r1", endKey: "r6", startIdx: 0, endIdx: 5, hiddenCount: 5 },
      { startKey: "r3", endKey: "r4", startIdx: 2, endIdx: 3, hiddenCount: 1 },
    ]);
  });

  it("ignores braces inside strings and comments", () => {
    const rows = rowsOf([
      "function test() {",
      "  const s = '} not a close';",
      "  // } also not a close",
      "  return s;",
      "}",
    ]);
    const ranges = computeCodeFoldRanges(rows, "src/test.ts");
    expect(ranges).toEqual([
      { startKey: "r1", endKey: "r4", startIdx: 0, endIdx: 3, hiddenCount: 3 },
    ]);
  });

  it("folds Vue SFC blocks, Vue component nodes, multi-line props, and self-closing tags", () => {
    const rows = rowsOf([
      "<template>",                     // r1
      "  <MyPanel",                     // r2
      "    :title=\"title\"",           // r3
      "    @close=\"onClose\"",         // r4
      "  >",                            // r5
      "    <el-form-item",              // r6
      "      label=\"Name\"",           // r7
      "    />",                         // r8
      "    <div>",                      // r9
      "      <span>hello</span>",       // r10
      "    </div>",                     // r11
      "  </MyPanel>",                   // r12
      "</template>",                    // r13
      "<script setup lang=\"ts\">",     // r14
      "const count = ref<number>(0);",  // r15
      "function inc() {",               // r16
      "  count.value += 1;",            // r17
      "}",                              // r18
      "</script>",                      // r19
    ]);
    const ranges = computeCodeFoldRanges(rows, "src/App.vue");
    expect(ranges).toEqual([
      { startKey: "r1", endKey: "r12", startIdx: 0, endIdx: 11, hiddenCount: 11 },
      { startKey: "r2", endKey: "r11", startIdx: 1, endIdx: 10, hiddenCount: 10 },
      { startKey: "r6", endKey: "r7", startIdx: 5, endIdx: 6, hiddenCount: 1 },
      { startKey: "r9", endKey: "r10", startIdx: 8, endIdx: 9, hiddenCount: 1 },
      { startKey: "r14", endKey: "r18", startIdx: 13, endIdx: 17, hiddenCount: 4 },
      { startKey: "r16", endKey: "r17", startIdx: 15, endIdx: 16, hiddenCount: 1 },
    ]);
  });

  it("folds consecutive import and comment runs as well as block comments", () => {
    const rows = rowsOf([
      "import a from './a';",
      "import b from './b';",
      "import c from './c';",
      "",
      "/**",
      " * doc line 1",
      " * doc line 2",
      " */",
      "// c1",
      "// c2",
      "// c3",
    ]);
    const ranges = computeCodeFoldRanges(rows, "src/index.ts");
    expect(ranges).toEqual([
      { startKey: "r1", endKey: "r3", startIdx: 0, endIdx: 2, hiddenCount: 2 },
      { startKey: "r5", endKey: "r8", startIdx: 4, endIdx: 7, hiddenCount: 3 },
      { startKey: "r9", endKey: "r11", startIdx: 8, endIdx: 10, hiddenCount: 2 },
    ]);
  });

  it("uses indentation folding for Python and YAML", () => {
    const rows = rowsOf([
      "def greet(name):",
      "  if name:",
      "    print(name)",
      "  return True",
    ]);
    const ranges = computeCodeFoldRanges(rows, "scripts/greet.py");
    expect(ranges).toEqual([
      { startKey: "r1", endKey: "r4", startIdx: 0, endIdx: 3, hiddenCount: 3 },
      { startKey: "r2", endKey: "r3", startIdx: 1, endIdx: 2, hiddenCount: 1 },
    ]);
  });

  it("folds across adjacent hunk and expanded unchanged lines, and breaks at unexpanded gaps", () => {
    const rows: CodeFoldRow[] = [
      { key: "gap:1", text: "function cross() {", lineNumber: 10, kind: "expanded" },
      { key: "h1:0", text: "  const old = 1;", lineNumber: 11, kind: "del" },
      { key: "h1:1", text: "  const next = 2;", lineNumber: 11, kind: "add" },
      { key: "gap:2", text: "  return next;", lineNumber: 12, kind: "expanded" },
      { key: "gap:3", text: "}", lineNumber: 13, kind: "expanded" },
      // Unexpanded gap breaks contiguity: lines jump from 13 to 50
      { key: "h2:0", text: "function other() {", lineNumber: 50, kind: "context", breakBefore: true },
      { key: "h2:1", text: "  return 1;", lineNumber: 51, kind: "context" },
    ];
    const ranges = computeCodeFoldRanges(rows, "src/cross.ts");
    // Folds from gap:1 through gap:2, hiding h1:0 (del), h1:1 (add), and gap:2
    expect(ranges).toEqual([
      { startKey: "gap:1", endKey: "gap:2", startIdx: 0, endIdx: 3, hiddenCount: 3 },
    ]);
  });
});

describe("resolveFoldVisibility", () => {
  it("hides nested rows and reports enclosing folds for auto-unfolding", () => {
    const rows = rowsOf([
      "function outer() {", // r1
      "  if (ok) {",        // r2
      "    run();",         // r3
      "  }",                // r4
      "}",                  // r5
    ]);
    const ranges = computeCodeFoldRanges(rows, "src/a.ts");
    const vis = resolveFoldVisibility(rows, ranges, new Set(["r1", "r2"]));
    expect([...vis.hiddenKeys]).toEqual(["r2", "r3", "r4"]);
    expect(vis.enclosingFolds("r3")).toEqual(["r1", "r2"]);

    // Unfolding outer keeps inner fold state intact
    const visAfterOuterOpen = resolveFoldVisibility(rows, ranges, new Set(["r2"]));
    expect([...visAfterOuterOpen.hiddenKeys]).toEqual(["r3"]);
    expect(visAfterOuterOpen.enclosingFolds("r3")).toEqual(["r2"]);
  });
});
