import type { DiffFile, DiffSnapshot, NormalizedReviewView, ReviewViewHoverReferenceSet } from "../packages/shared/src/index.ts";
import { describe, expect, it } from "vitest";

import { CODE_INDEX_VERSION, CodeIndex } from "../apps/server/src/services/code-index/code-index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import {
  buildHoverIndex,
  hoverSummaryOf,
  keptReferences,
  mergeExtractorResults,
  mergeFollowUpResult,
  planHoverTargets,
  referenceKeyOf,
  referencesRequestOf,
  type ExtractorResult,
} from "../apps/server/src/modules/review-view/hover-index.ts";
import {
  diffPlaces,
  groupReferences,
  indexReferenceList,
  indexReferences,
  indexSymbolFor,
  MAX_INDEX_REFERENCES,
  placeOf,
  preciseReferences,
  referenceScope,
  referenceTool,
} from "../apps/server/src/modules/review-view/references.ts";
import { referenceLookup } from "../apps/server/src/store.ts";

/** §18.8.18 references: the stored table (caps, merging, summary) and placing places against the diff. */

function file(fileId: string, newPath: string, hunks: DiffFile["hunks"]): DiffFile {
  return {
    fileId, oldPath: newPath, newPath, change: "modified", binary: false, generated: false,
    additions: 1, deletions: 0, hunks, truncated: false, oldLineCount: 40, newLineCount: 40,
  };
}
const diff: DiffSnapshot = {
  baseSha: "b".repeat(40),
  startSha: "b".repeat(40),
  headSha: "a".repeat(40),
  truncated: false,
  files: [
    file("f1", "src/a.ts", [{
      hunkId: "f1.h1", oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, header: "",
      lines: [
        { kind: "context", oldLine: 1, newLine: 1, text: "a" },
        { kind: "add", newLine: 2, text: "b" },
        { kind: "del", oldLine: 2, text: "c" },
        { kind: "context", oldLine: 3, newLine: 3, text: "d" },
      ],
    }]),
    file("f2", "src/b.ts", [{ hunkId: "f2.h1", oldStart: 10, oldLines: 0, newStart: 10, newLines: 1, header: "", lines: [{ kind: "add", newLine: 10, text: "x" }] }]),
  ],
};
const content = { units: [{ unitId: "u1", hunkIds: ["f1.h1"] }] } as unknown as NormalizedReviewView;

const set = (count: number, path = "src/z.ts"): ReviewViewHoverReferenceSet => ({
  total: count,
  refs: Array.from({ length: count }, (_, index) => ({ path, line: index + 1, col: 1, len: 3, text: "use()".padEnd(40, " ") })),
});

describe("§18.8.18 the definition key", () => {
  it("is path:line:col, prefixed by the dependency; without a column (older indexes) path:line", () => {
    expect(referenceKeyOf({ path: "src/a.ts", line: 3, col: 17 })).toBe("src/a.ts:3:17");
    expect(referenceKeyOf({ path: "src/a.ts", line: 3 })).toBe("src/a.ts:3");
    expect(referenceKeyOf({ path: "context.go", line: 163, col: 2, external: "std@go1.23" })).toBe("std@go1.23|context.go:163:2");
  });
});

describe("§18.8.18 the stored references table", () => {
  it("keeps sets in the extractor's order up to the byte cap; the rest become size_cap", () => {
    const head: ExtractorResult["head"] = {
      files: {}, diagnostics: [], unindexed: [],
      references: { a: set(2), b: set(30), c: set(1) },
      referencesSkipped: { d: "budget" },
      referencesScope: ["apps/server", "apps/server"],
    };
    const fitsA = Buffer.byteLength("a") + Buffer.byteLength(JSON.stringify(set(2)));
    const table = keptReferences(head, fitsA + Buffer.byteLength("c") + Buffer.byteLength(JSON.stringify(set(1))))!;
    expect(Object.keys(table.sets)).toEqual(["a", "c"]);
    expect(table.skipped).toEqual({ d: "budget", b: "size_cap" });
    expect(table.scope).toEqual(["apps/server"]);
    expect(keptReferences({ files: {}, diagnostics: [], unindexed: [] }, 1e6)).toBeUndefined();
  });

  it("buildHoverIndex stores the table; over maxIndexBytes every set goes first (size_cap), before snippets and files", () => {
    const plan = planHoverTargets(diff);
    const result: ExtractorResult = {
      typescript: { version: "5.9.3", from: "repo" },
      head: {
        files: { "src/a.ts": { tokens: [{ line: 2, col: 1, len: 1, hover: "x", def: { path: "src/a.ts", line: 2, col: 1 } }] } },
        diagnostics: [], unindexed: [],
        references: { "src/a.ts:2:1": set(40) },
        referencesSkipped: { "typescript@5.9.3|lib.d.ts:1:1": "lib_global" },
      },
    };
    const roomy = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 100, maxIndexBytes: 5e6 });
    expect(Object.keys(roomy.references!.sets)).toEqual(["src/a.ts:2:1"]);
    const plain = buildHoverIndex({ diff, plan, result: { ...result, head: { ...result.head, references: {} } }, maxTokensPerFile: 100, maxIndexBytes: 5e6 });
    const tight = buildHoverIndex({ diff, plan, result, maxTokensPerFile: 100, maxIndexBytes: Buffer.byteLength(JSON.stringify(plain)) + 40 });
    expect(tight.references!.sets).toEqual({});
    expect(tight.references!.skipped["src/a.ts:2:1"]).toBe("size_cap");
    expect(tight.files.f1!.tokens).toHaveLength(1);
    expect(tight.status).toBe("ready");
  });

  it("summarises the pass: ready, or partial with why (lib globals are not counted)", () => {
    const base = buildHoverIndex({
      diff, plan: planHoverTargets(diff), maxTokensPerFile: 100, maxIndexBytes: 5e6,
      result: { typescript: { version: "5.9.3", from: "repo" }, head: { files: { "src/a.ts": { tokens: [{ line: 2, col: 1, len: 1, hover: "x" }] } }, diagnostics: [], unindexed: [] } },
    });
    expect(hoverSummaryOf(base, diff).references).toBeUndefined();
    const ready = hoverSummaryOf({ ...base, references: { sets: { a: set(1) }, skipped: { g: "lib_global" } } }, diff).references;
    expect(ready).toEqual({ status: "ready", computed: 1, skipped: 0 });
    const partial = hoverSummaryOf({ ...base, references: { sets: { a: set(1) }, skipped: { b: "budget", c: "budget", d: "too_many", g: "lib_global" } } }, diff).references;
    expect(partial).toEqual({ status: "partial", reason: "3 个定义没有预先计算引用（2 个超出预算，1 个用得太多未算完）", computed: 1, skipped: 3 });
  });

  it("merges the TS and Go answers, and a follow-up run's: a set found by either wins over a skip", () => {
    const ts: ExtractorResult = { head: { files: {}, diagnostics: [], unindexed: [], references: { a: set(1) }, referencesSkipped: { b: "budget" }, referencesScope: ["."] } };
    const go: ExtractorResult = { head: { files: {}, diagnostics: [], unindexed: [], references: { "x.go:1:1": set(2, "x.go") }, referencesScope: ["3 个 Go 包"] } };
    const merged = mergeExtractorResults([ts, go]);
    expect(Object.keys(merged.head.references!)).toEqual(["a", "x.go:1:1"]);
    expect(merged.head.referencesScope).toEqual([".", "3 个 Go 包"]);
    const followUp: ExtractorResult = { head: { files: {}, diagnostics: [], unindexed: [], references: { b: set(3) }, referencesSkipped: { c: "too_many" } } };
    const joined = mergeFollowUpResult(ts, followUp, { head: [], base: [] }, 100);
    expect(Object.keys(joined.head.references!)).toEqual(["a", "b"]);
    expect(joined.head.referencesSkipped).toEqual({ c: "too_many" });
    expect(mergeExtractorResults([{ head: { files: {}, diagnostics: [], unindexed: [] } }]).head.references).toBeUndefined();
  });

  it("asks the extractors from the config (0 turns the pass off), skipping what a first run answered", () => {
    const hover = loadConfig({}).reviewViewHover!;
    expect(referencesRequestOf(hover)).toEqual({ references: { budgetMs: 30_000, maxSymbols: 400, maxPerSymbol: 100, maxPackages: 200 } });
    expect(referencesRequestOf(hover, ["a"]).references?.skip).toEqual(["a"]);
    expect(referencesRequestOf({ ...hover, referencesBudgetMs: 0 })).toEqual({});
    const env = loadConfig({ REVIEW_VIEW_HOVER_REFERENCES_BUDGET_MS: "0", REVIEW_VIEW_HOVER_MAX_REFERENCE_BYTES: "1024" }).reviewViewHover!;
    expect([env.referencesBudgetMs, env.maxReferenceBytes]).toEqual([0, 1024]);
  });

  it("looks one definition up: its set, why it was skipped, or missing", () => {
    const table = { sets: { a: set(1) }, skipped: { b: "budget" as const }, scope: ["apps/web"] };
    expect(referenceLookup(table, "a")).toEqual({ kind: "set", set: set(1), scope: ["apps/web"] });
    expect(referenceLookup(table, "b")).toEqual({ kind: "skipped", reason: "budget", scope: ["apps/web"] });
    expect(referenceLookup(table, "constructor")).toEqual({ kind: "missing", scope: ["apps/web"] });
  });
});

describe("§18.8.18 placing references against the diff", () => {
  const places = diffPlaces(diff, content);

  it("an added line is changed, a context line is in the diff, a folded line of a diff file a gap, the rest outside", () => {
    expect(placeOf(places, "src/a.ts", 2)).toEqual({ where: "changed", hunkId: "f1.h1", unitId: "u1" });
    expect(placeOf(places, "src/a.ts", 3)).toEqual({ where: "diff", hunkId: "f1.h1", unitId: "u1" });
    expect(placeOf(places, "src/a.ts", 30)).toEqual({ where: "gap" });
    expect(placeOf(places, "src/b.ts", 10)).toEqual({ where: "changed", hunkId: "f2.h1" });
    expect(placeOf(places, "src/c.ts", 1)).toEqual({ where: "outside" });
  });

  it("groups files with a change first, then the diff's, then the rest, ids pointing into the stored list", () => {
    const { files, changed } = groupReferences(
      [
        { path: "lib/z.ts", line: 1 },
        { path: "src/a.ts", line: 30 },
        { path: "src/b.ts", line: 10 },
        { path: "src/a.ts", line: 3 },
      ],
      places,
    );
    expect(changed).toBe(1);
    expect(files.map((group) => [group.path, group.fileId, group.refs.map((place) => [place.id, place.line, place.where])])).toEqual([
      ["src/b.ts", "f2", [[2, 10, "changed"]]],
      ["src/a.ts", "f1", [[3, 3, "diff"], [1, 30, "gap"]]],
      ["lib/z.ts", undefined, [[0, 1, "outside"]]],
    ]);
  });

  it("a precise answer carries the set's total and partial note, the tool and the scope", () => {
    const answer = preciseReferences({ ...set(2, "src/a.ts"), total: 9, partial: "只搜索了 2 / 4 个包" }, places, { tool: "go/types go1.23", scope: "已搜索 2 个 Go 包" });
    expect(answer).toMatchObject({ status: "ready", source: "precise", total: 9, listed: 2, changed: 1, partial: "只搜索了 2 / 4 个包", tool: "go/types go1.23", scope: "已搜索 2 个 Go 包" });
  });

  it("names the tool and the searched scope by the definition's language", () => {
    const source = { ts: { tool: "typescript", version: "5.9.3" }, go: { tool: "go/types", version: "go1.23" } };
    expect(referenceTool({ path: "src/a.ts" }, source)).toBe("TypeScript 5.9.3");
    expect(referenceTool({ path: "x.go" }, source)).toBe("go/types go1.23");
    expect(referenceTool({ path: "context.go", external: "std@go1.23" }, source)).toBe("go/types go1.23");
    const scope = [".", "apps/web", "12 个 Go 包"];
    expect(referenceScope({ path: "src/a.ts" }, scope)).toBe("已搜索 TypeScript 工程 （仓库根目录）、apps/web");
    expect(referenceScope({ path: "x.go" }, scope)).toBe("已搜索 12 个 Go 包");
    expect(referenceScope({ path: "x.go" }, undefined)).toBeUndefined();
  });
});

describe("§18.8.18 the code index's answer", () => {
  const index = new CodeIndex({
    version: CODE_INDEX_VERSION,
    files: {
      "src/util.ts": {
        hash: "u",
        symbols: [
          { id: "src/util.ts#Store", kind: "type", line: 3, end: 9, nameLine: 3 },
          { id: "src/util.ts#a", kind: "value", line: 12, end: 12, nameLine: 12 },
          { id: "src/util.ts#b", kind: "value", line: 12, end: 12, nameLine: 12 },
        ],
        edges: [],
      },
      "src/View.vue": { hash: "v", symbols: [{ id: "src/View.vue#default", kind: "component", line: 1, end: 30 }], edges: [] },
      "src/a.ts": {
        hash: "a",
        symbols: [{ id: "src/a.ts#run", kind: "function", line: 1, end: 40, nameLine: 1 }, { id: "src/a.ts#<module>", kind: "module", line: 1, end: 40 }],
        edges: [
          { from: "src/a.ts#run", to: "src/util.ts#Store", kind: "type", line: 3 },
          { from: "src/a.ts#run", to: "src/util.ts#Store", kind: "call", line: 3 },
          { from: "src/a.ts#run", to: "src/util.ts#Store", kind: "impl", line: 8 },
          { from: "src/a.ts#<module>", to: "src/util.ts#Store", kind: "type", line: 2 },
          { from: "src/a.ts#run", to: "src/View.vue#default", kind: "render", line: 5 },
        ],
      },
      "src/skip.ts": { hash: "s", symbols: [], edges: [], note: "没有 tsconfig.json" },
    },
  }, "a".repeat(40));

  it("finds the definition's symbol by its name line (several on a line: only by name), or a .vue component", () => {
    expect(indexSymbolFor(index, { path: "src/util.ts", line: 3 })).toBe("src/util.ts#Store");
    expect(indexSymbolFor(index, { path: "src/util.ts", line: 12 }, "b")).toBe("src/util.ts#b");
    // copilot !249: two names on one line and none to tell them apart → nothing, never the first one's uses.
    expect(indexSymbolFor(index, { path: "src/util.ts", line: 12 })).toBeUndefined();
    expect(indexSymbolFor(index, { path: "src/util.ts", line: 12 }, "c")).toBeUndefined();
    expect(indexSymbolFor(index, { path: "src/View.vue", line: 4 })).toBe("src/View.vue#default");
    expect(indexSymbolFor(index, { path: "src/util.ts", line: 5 })).toBeUndefined();
    expect(indexSymbolFor(index, { path: "dist/x.d.ts", line: 3, external: "kit@1" })).toBeUndefined();
    expect(indexSymbolFor(index, { path: "src/skip.ts", line: 1 })).toBeUndefined();
  });

  it("lists uses one per line, impl edges left out, named by the function they are in", () => {
    expect(indexReferenceList(index, "src/util.ts#Store")).toEqual([
      { path: "src/a.ts", line: 2 },
      { path: "src/a.ts", line: 3, in: "run" },
    ]);
  });

  it("lists at most 100, places on changed lines first, keeping the full list's ids", () => {
    const list = Array.from({ length: MAX_INDEX_REFERENCES + 5 }, (_, i) => ({ path: "src/z.ts", line: i + 1 }));
    list.push({ path: "src/a.ts", line: 2 });
    const answer = indexReferences(list, diffPlaces(diff, content), "ready", "budget");
    expect(answer).toMatchObject({ status: "ready", source: "index", reason: "budget", total: 106, listed: 100, changed: 1 });
    expect(answer.files[0]).toEqual({ path: "src/a.ts", fileId: "f1", refs: [{ id: 105, line: 2, where: "changed", hunkId: "f1.h1", unitId: "u1" }] });
    expect(answer.files[1]!.refs.at(-1)!.id).toBe(98);
  });
});
