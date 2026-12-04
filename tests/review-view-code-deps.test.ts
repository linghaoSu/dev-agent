import { describe, expect, it } from "vitest";
import type { DiffSnapshot, NormalizedReviewView } from "../packages/shared/src/index.ts";
import { CODE_INDEX_VERSION, CodeIndex, type CodeIndexData } from "../apps/server/src/services/code-index/code-index.ts";
import { planCodeLinks, hunkLinks, withCodeIndexDependencies, MAX_UNIT_DEPENDENCIES } from "../apps/server/src/modules/review-view/code-deps.ts";
import { planManifestOf } from "../apps/server/src/modules/review-view/batch.ts";
import type { ReviewViewNormalizeResult } from "../apps/server/src/modules/review-view/normalize.ts";

const HEAD = "f".repeat(40);

/** One hunk adding `added` lines (new side), at `start`. */
function file(fileId: string, path: string, hunks: Array<{ start: number; added: number[] }>, generated = false) {
  return {
    fileId,
    oldPath: path,
    newPath: path,
    change: "modified",
    binary: false,
    generated,
    additions: hunks.reduce((sum, hunk) => sum + hunk.added.length, 0),
    deletions: 0,
    hunks: hunks.map((hunk, position) => ({
      hunkId: `${fileId}.h${position + 1}`,
      header: "",
      oldStart: hunk.start,
      oldLines: 0,
      newStart: hunk.start,
      newLines: hunk.added.length,
      lines: hunk.added.map((newLine) => ({ kind: "add", text: "x", newLine })),
    })),
  };
}

const diff = {
  baseSha: "b".repeat(40),
  startSha: "b".repeat(40),
  headSha: HEAD,
  truncated: false,
  files: [
    file("f1", "src/store.ts", [{ start: 2, added: [2, 3] }]),
    file("f2", "src/page.ts", [{ start: 5, added: [5] }, { start: 20, added: [20] }]),
    file("f3", "src/routes.ts", [{ start: 10, added: [10] }]),
    file("f4", "src/guard.ts", [{ start: 3, added: [3] }]),
    file("f5", "README.md", [{ start: 1, added: [1] }]),
    file("f6", "src/lock.ts", [{ start: 1, added: [1] }], true),
  ],
} as unknown as DiffSnapshot;

const data: CodeIndexData = {
  version: CODE_INDEX_VERSION,
  files: {
    "src/store.ts": {
      hash: "1",
      symbols: [
        { id: "src/store.ts#<module>", kind: "module", line: 1, end: 10 },
        { id: "src/store.ts#useStore", kind: "function", line: 2, end: 6, nameLine: 2 },
      ],
      edges: [],
    },
    "src/page.ts": {
      hash: "2",
      symbols: [
        { id: "src/page.ts#<module>", kind: "module", line: 1, end: 30 },
        { id: "src/page.ts#render", kind: "function", line: 4, end: 8, nameLine: 4 },
      ],
      edges: [
        { from: "src/page.ts#render", to: "src/store.ts#useStore", kind: "call", line: 5 },
        // Line 20 uses the guard (same direction as the routes, so the page reads after it).
        { from: "src/page.ts#<module>", to: "src/guard.ts#canAccess", kind: "call", line: 20 },
      ],
    },
    "src/routes.ts": {
      hash: "3",
      symbols: [{ id: "src/routes.ts#routes", kind: "value", line: 1, end: 20, nameLine: 1 }],
      edges: [],
      routes: [
        { type: "record", path: "/ws", line: 2, end: 18 },
        { type: "record", path: "list", line: 8, end: 12, permissions: { workspacePermissions: "[READ]" } },
      ],
    },
    "src/guard.ts": {
      hash: "4",
      symbols: [{ id: "src/guard.ts#canAccess", kind: "function", line: 2, end: 5, nameLine: 2 }],
      edges: [],
      metaReads: [{ key: "workspacePermissions", line: 3, via: "argument", from: "src/guard.ts#canAccess" }],
    },
  },
};
const index = new CodeIndex(data, HEAD);

describe("hunk links from the code index (§18.5 ②)", () => {
  it("links a use to the hunk defining it, and a route's permission key to the guard reading it", () => {
    expect(hunkLinks(diff, index)).toEqual([
      { from: "f2.h1", to: "f1.h1", via: ["调用 useStore"] },
      { from: "f2.h2", to: "f4.h1", via: ["调用 canAccess"] },
      { from: "f3.h1", to: "f4.h1", via: ["路由权限 meta.workspacePermissions"] },
    ]);
  });

  it("gives the planning round cross-file links only, and only when there are some", () => {
    expect(planCodeLinks(diff, index)).toEqual([
      { from: "f2.h1", to: "f1.h1", via: "调用 useStore" },
      { from: "f2.h2", to: "f4.h1", via: "调用 canAccess" },
      { from: "f3.h1", to: "f4.h1", via: "路由权限 meta.workspacePermissions" },
    ]);
    const budget = { maxChangedLines: 1500, maxFiles: 40 } as Parameters<typeof planManifestOf>[2];
    const withLinks = planManifestOf(diff, { findings: [], issues: [], codeLinks: planCodeLinks(diff, index) }, budget);
    expect(withLinks.codeLinks).toHaveLength(3);
    expect(planManifestOf(diff, { findings: [], issues: [] }, budget)).not.toHaveProperty("codeLinks");
  });
});

function unit(unitId: string, hunkIds: string[], dependsOn?: string[]) {
  return { unitId, groupId: unitId.split(".")[0]!, hunkIds, hunkCount: hunkIds.length, ...(dependsOn ? { dependsOn } : {}) };
}

function ready(units: ReturnType<typeof unit>[], readingOrder: string[]): ReviewViewNormalizeResult {
  return {
    status: "READY",
    content: { schemaVersion: 1, units, readingOrder, groups: [], evidence: [] } as unknown as NormalizedReviewView,
    validation: { fatal: [], repairs: [], warnings: [] },
  };
}

describe("units' dependencies from the code index (§18.5 ②, outside in since §18.15)", () => {
  it("points each indexed unit at the units that use what it changes, across groups, and keeps the agent's word towards what the index cannot see", () => {
    const result = withCodeIndexDependencies(
      ready(
        [
          // The agent said g2.u2 (wrong: the routes do not use the store) and g3.u1 (docs: the index cannot judge it).
          unit("g1.u1", ["f1.h1"], ["g2.u2", "g3.u1"]),
          unit("g1.u2", ["f4.h1"]),
          unit("g2.u1", ["f2.h1", "f2.h2"]),
          unit("g2.u2", ["f3.h1"]),
          // Not indexed (a README): the agent's word stands.
          unit("g3.u1", ["f5.h1"], ["g2.u1"]),
        ],
        ["g3.u1", "g2.u1", "g2.u2", "g1.u1", "g1.u2"],
      ),
      diff,
      index,
    );
    const deps = Object.fromEntries(result.content!.units.map((item) => [item.unitId, item.dependsOn]));
    expect(deps).toEqual({
      // The page calls the store.
      "g1.u1": ["g2.u1", "g3.u1"],
      // The page calls the guard, the routes declare the key it reads; equal weight, reading order breaks the tie.
      "g1.u2": ["g2.u1", "g2.u2"],
      "g2.u1": undefined,
      "g2.u2": undefined,
      "g3.u1": ["g2.u1"],
    });
    expect(result.content!.dependencySource).toEqual({ kind: "code-index", headSha: HEAD, units: 4, dependencies: 4 });
    expect(result.validation.warnings.at(-1)).toMatchObject({ rule: "V17.code_index", message: "单元依赖由代码索引得出（head ffffffff）：4 个单元、4 条依赖。" });
  });

  it("leaves out dependencies on units read later, and says how many", () => {
    // The store is read before the page that calls it: inside out, so its link to the page is dropped.
    const result = withCodeIndexDependencies(
      ready([unit("g1.u1", ["f1.h1"]), unit("g1.u2", ["f2.h1"])], ["g1.u1", "g1.u2"]),
      diff,
      index,
    );
    expect(result.content!.units.map((item) => item.dependsOn)).toEqual([undefined, undefined]);
    expect(result.validation.warnings.at(-1)?.message).toMatch(/另有 1 条依赖指向阅读顺序在后的单元，为避免成环未列出/);
  });

  it("reads a tests-only unit after the code it uses, and ignores links from test files of other units", () => {
    const testDiff = {
      ...diff,
      files: [...diff.files, file("f7", "tests/store.test.ts", [{ start: 3, added: [3] }]), file("f8", "tests/guard.test.ts", [{ start: 3, added: [3] }])],
    } as unknown as DiffSnapshot;
    const testIndex = new CodeIndex({
      ...data,
      files: {
        ...data.files,
        "tests/store.test.ts": { hash: "7", symbols: [{ id: "tests/store.test.ts#<module>", kind: "module", line: 1, end: 10 }], edges: [{ from: "tests/store.test.ts#<module>", to: "src/store.ts#useStore", kind: "call", line: 3 }] },
        "tests/guard.test.ts": { hash: "8", symbols: [{ id: "tests/guard.test.ts#<module>", kind: "module", line: 1, end: 10 }], edges: [{ from: "tests/guard.test.ts#<module>", to: "src/guard.ts#canAccess", kind: "call", line: 3 }] },
      },
    }, HEAD);
    const result = withCodeIndexDependencies(
      ready(
        [unit("g1.u1", ["f2.h1"]), unit("g1.u2", ["f1.h1", "f8.h1"]), unit("g1.u3", ["f4.h1"]), unit("g1.u4", ["f7.h1"])],
        ["g1.u1", "g1.u2", "g1.u3", "g1.u4"],
      ),
      testDiff,
      testIndex,
    );
    const deps = Object.fromEntries(result.content!.units.map((item) => [item.unitId, item.dependsOn]));
    // g1.u2's guard test does not make it a caller of the guard; the store test unit follows the store.
    expect(deps).toEqual({ "g1.u1": undefined, "g1.u2": ["g1.u1"], "g1.u3": undefined, "g1.u4": ["g1.u2"] });
  });

  it(`keeps at most ${MAX_UNIT_DEPENDENCIES} per unit, strongest first`, () => {
    const many = {
      ...diff,
      files: [
        file("f1", "src/page.ts", Array.from({ length: 8 }, (_, position) => ({ start: 100 + position, added: [100 + position] }))),
        file("f2", "src/store.ts", [{ start: 2, added: [2, 3] }]),
      ],
    } as unknown as DiffSnapshot;
    const edges = Array.from({ length: 8 }, (_, position) => ({ from: "src/page.ts#render", to: "src/store.ts#useStore", kind: "call" as const, line: 100 + position }));
    // The last page hunk uses a second symbol the store hunk defines: two reasons, the strongest link.
    edges.push({ from: "src/page.ts#render", to: "src/store.ts#useStoreB", kind: "call" as const, line: 107 });
    const wide = new CodeIndex({
      version: CODE_INDEX_VERSION,
      files: {
        "src/store.ts": { hash: "x", symbols: [...data.files["src/store.ts"]!.symbols, { id: "src/store.ts#useStoreB", kind: "function", line: 3, end: 3, nameLine: 3 }], edges: [] },
        "src/page.ts": { hash: "y", symbols: [{ id: "src/page.ts#render", kind: "function", line: 90, end: 120, nameLine: 90 }], edges },
      },
    }, HEAD);
    const units = [...Array.from({ length: 8 }, (_, position) => unit(`g1.u${position + 1}`, [`f1.h${position + 1}`])), unit("g2.u1", ["f2.h1"])];
    const result = withCodeIndexDependencies(ready(units, units.map((item) => item.unitId)), many, wide);
    const dependsOn = result.content!.units.at(-1)!.dependsOn!;
    expect(dependsOn).toHaveLength(MAX_UNIT_DEPENDENCIES);
    expect(dependsOn[0]).toBe("g1.u8");
  });

  it("keeps the agent's word for units in files the extractor could not analyze (!234 review)", () => {
    const noted = new CodeIndex({ ...data, files: { ...data.files, "src/routes.ts": { hash: "3", symbols: [], edges: [], note: "no tsconfig" } } }, HEAD);
    const result = withCodeIndexDependencies(
      ready([unit("g1.u1", ["f4.h1"]), unit("g1.u2", ["f3.h1"], ["g1.u1"])], ["g1.u1", "g1.u2"]),
      diff,
      noted,
    );
    expect(result.content!.units.map((item) => item.dependsOn)).toEqual([undefined, ["g1.u1"]]);
    expect(result.content!.dependencySource).toMatchObject({ units: 1 });
  });

  it("links a parent rendering a component to a change inside that component's function (!234 review)", () => {
    const vueDiff = {
      ...diff,
      files: [
        file("f1", "src/Child.vue", [{ start: 12, added: [12] }]),
        file("f2", "src/Parent.vue", [{ start: 30, added: [30] }]),
      ],
    } as unknown as DiffSnapshot;
    const vueIndex = new CodeIndex({
      version: CODE_INDEX_VERSION,
      files: {
        "src/Child.vue": { hash: "1", symbols: [{ id: "src/Child.vue#default", kind: "component", line: 1, end: 40 }, { id: "src/Child.vue#submit", kind: "function", line: 10, end: 14, nameLine: 10 }], edges: [] },
        "src/Parent.vue": { hash: "2", symbols: [{ id: "src/Parent.vue#default", kind: "component", line: 1, end: 50 }], edges: [{ from: "src/Parent.vue#default", to: "src/Child.vue#default", kind: "render", line: 30 }] },
      },
    }, HEAD);
    expect(hunkLinks(vueDiff, vueIndex)).toEqual([{ from: "f2.h1", to: "f1.h1", via: ["使用组件 Child"] }]);
  });

  it("changes nothing for another head, a view that is not READY, or a diff the index does not cover", () => {
    const view = ready([unit("g1.u1", ["f1.h1"]), unit("g1.u2", ["f2.h1"], ["g1.u1"])], ["g1.u1", "g1.u2"]);
    expect(withCodeIndexDependencies(view, diff, new CodeIndex(data, "a".repeat(40)))).toBe(view);
    const failed: ReviewViewNormalizeResult = { status: "FAILED", validation: { fatal: [], repairs: [], warnings: [] } };
    expect(withCodeIndexDependencies(failed, diff, index)).toBe(failed);
    const docsOnly = ready([unit("g1.u1", ["f5.h1"])], ["g1.u1"]);
    expect(withCodeIndexDependencies(docsOnly, diff, index)).toBe(docsOnly);
  });
});
