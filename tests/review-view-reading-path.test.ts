import { describe, expect, it } from "vitest";
import type { DiffSnapshot, NormalizedReviewView } from "../packages/shared/src/index.ts";
import { CODE_INDEX_VERSION, CodeIndex, type CodeIndexData } from "../apps/server/src/services/code-index/code-index.ts";
import {
  entryHints,
  outsideInOrder,
  readingEntries,
  roundCodeHints,
  unitIslands,
  withReadingPath,
} from "../apps/server/src/modules/review-view/reading-path.ts";
import type { ReviewViewNormalizeResult } from "../apps/server/src/modules/review-view/normalize.ts";

const HEAD = "e".repeat(40);

/** One hunk per entry, adding `added` lines (new side) at `start`. */
function file(fileId: string, path: string, hunks: Array<{ start: number; added: number[]; trivia?: string }>, generated = false) {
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
      ...(hunk.trivia ? { trivia: hunk.trivia } : {}),
      lines: hunk.added.map((newLine) => ({ kind: "add", text: "x", newLine })),
    })),
  };
}

/**
 * A page routed from `routes.ts` renders a list, the list calls a store,
 * the store calls an API client. Besides: a filter component nothing
 * references, a util reached from the page through an unchanged helper, a
 * test of the store, a stylesheet and a generated lock file.
 */
const diff = {
  baseSha: "b".repeat(40),
  startSha: "b".repeat(40),
  headSha: HEAD,
  truncated: false,
  files: [
    file("f1", "src/api/client.ts", [{ start: 3, added: [3] }]),
    file("f2", "src/stores/templates.ts", [{ start: 5, added: [5] }]),
    file("f3", "src/components/TemplateList.vue", [{ start: 20, added: [20] }]),
    file("f4", "src/views/TemplatePage.vue", [{ start: 30, added: [30] }]),
    file("f5", "src/router/routes.ts", [{ start: 8, added: [8] }]),
    file("f6", "src/components/SourceFilter.vue", [{ start: 4, added: [4] }]),
    file("f7", "tests/templates.test.ts", [{ start: 2, added: [2] }]),
    file("f8", "src/utils/format.ts", [{ start: 2, added: [2] }]),
    file("f9", "src/styles/page.css", [{ start: 1, added: [1] }]),
    file("f10", "src/components/Spacer.vue", [{ start: 1, added: [1], trivia: "whitespace" }]),
    file("f11", "pnpm-lock.yaml", [{ start: 1, added: [1] }], true),
  ],
} as unknown as DiffSnapshot;

const data: CodeIndexData = {
  version: CODE_INDEX_VERSION,
  files: {
    "src/api/client.ts": {
      hash: "1",
      symbols: [{ id: "src/api/client.ts#listTemplates", kind: "function", line: 2, end: 6, nameLine: 2 }],
      edges: [],
    },
    "src/stores/templates.ts": {
      hash: "2",
      symbols: [{ id: "src/stores/templates.ts#useTemplates", kind: "function", line: 4, end: 9, nameLine: 4 }],
      edges: [{ from: "src/stores/templates.ts#useTemplates", to: "src/api/client.ts#listTemplates", kind: "call", line: 5 }],
    },
    "src/components/TemplateList.vue": {
      hash: "3",
      symbols: [{ id: "src/components/TemplateList.vue#default", kind: "component", line: 1, end: 40 }],
      edges: [{ from: "src/components/TemplateList.vue#default", to: "src/stores/templates.ts#useTemplates", kind: "call", line: 20 }],
    },
    "src/views/TemplatePage.vue": {
      hash: "4",
      symbols: [{ id: "src/views/TemplatePage.vue#default", kind: "component", line: 1, end: 60 }],
      edges: [
        { from: "src/views/TemplatePage.vue#default", to: "src/components/TemplateList.vue#default", kind: "render", line: 30 },
        // Unchanged line: the page reaches the formatter through a helper this MR does not touch.
        { from: "src/views/TemplatePage.vue#default", to: "src/utils/helper.ts#display", kind: "call", line: 45 },
      ],
    },
    "src/utils/helper.ts": {
      hash: "h",
      symbols: [{ id: "src/utils/helper.ts#display", kind: "function", line: 1, end: 5, nameLine: 1 }],
      edges: [{ from: "src/utils/helper.ts#display", to: "src/utils/format.ts#formatSource", kind: "call", line: 3 }],
    },
    "src/utils/format.ts": {
      hash: "8",
      symbols: [{ id: "src/utils/format.ts#formatSource", kind: "function", line: 1, end: 4, nameLine: 1 }],
      edges: [],
    },
    "src/router/routes.ts": {
      hash: "5",
      symbols: [{ id: "src/router/routes.ts#routes", kind: "value", line: 1, end: 20, nameLine: 1 }],
      edges: [{ from: "src/router/routes.ts#routes", to: "src/views/TemplatePage.vue#default", kind: "lazy", line: 8 }],
      routes: [{ type: "record", path: "/templates", line: 6, end: 10 }],
    },
    "src/components/SourceFilter.vue": {
      hash: "6",
      symbols: [{ id: "src/components/SourceFilter.vue#default", kind: "component", line: 1, end: 30 }],
      edges: [],
    },
    "src/components/Spacer.vue": {
      hash: "s",
      symbols: [{ id: "src/components/Spacer.vue#default", kind: "component", line: 1, end: 5 }],
      edges: [],
    },
    "tests/templates.test.ts": {
      hash: "7",
      symbols: [{ id: "tests/templates.test.ts#<module>", kind: "module", line: 1, end: 10 }],
      edges: [{ from: "tests/templates.test.ts#<module>", to: "src/stores/templates.ts#useTemplates", kind: "call", line: 2 }],
    },
  },
};
const index = new CodeIndex(data, HEAD);

function unit(unitId: string, hunkIds: string[], extra: Record<string, unknown> = {}) {
  return { unitId, groupId: unitId.includes(".") ? unitId.split(".")[0]! : "g1", title: unitId, hunkIds, hunkCount: hunkIds.length, ...extra };
}

function ready(units: ReturnType<typeof unit>[], readingOrder: string[], groups?: Array<{ groupId: string; synthetic?: true }>): ReviewViewNormalizeResult {
  const groupIds = groups ?? [...new Set(units.map((item) => item.groupId))].map((groupId) => ({ groupId }));
  return {
    status: "READY",
    content: {
      schemaVersion: 1,
      units,
      readingOrder,
      groups: groupIds.map((group) => ({
        title: group.groupId,
        summary: "",
        status: "ok",
        hunkCount: 0,
        ...group,
        unitIds: units.filter((item) => item.groupId === group.groupId).map((item) => item.unitId),
      })),
      evidence: [],
    } as unknown as NormalizedReviewView,
    validation: { fatal: [], repairs: [], warnings: [] },
  };
}

describe("entry hints and round hints (§18.15)", () => {
  it("names hunks in a route record and in page components, never tests", () => {
    expect(entryHints(diff, index)).toEqual([
      { hunkId: "f4.h1", kind: "page", detail: "src/views/TemplatePage.vue" },
      { hunkId: "f5.h1", kind: "route", detail: "src/router/routes.ts:6" },
    ]);
  });

  it("finds an HTTP route by its line or by its handler's body", () => {
    const server = {
      ...diff,
      files: [file("s1", "src/http/templates.ts", [{ start: 4, added: [4] }, { start: 21, added: [21] }])],
    } as unknown as DiffSnapshot;
    const serverIndex = new CodeIndex({
      version: CODE_INDEX_VERSION,
      files: {
        "src/http/templates.ts": {
          hash: "s",
          symbols: [{ id: "src/http/templates.ts#exportTemplate", kind: "handler", line: 20, end: 30, nameLine: 20 }],
          edges: [],
          http: [
            { type: "route", framework: "fastify", method: "get", path: "/api/templates", line: 4, from: "src/http/templates.ts#<module>" },
            { type: "route", framework: "fastify", method: "post", path: "/api/templates/export", line: 12, handlerId: "src/http/templates.ts#exportTemplate", from: "src/http/templates.ts#<module>" },
          ],
        },
      },
    }, HEAD);
    expect(entryHints(server, serverIndex)).toEqual([
      { hunkId: "s1.h1", kind: "http", detail: "GET /api/templates" },
      { hunkId: "s1.h2", kind: "http", detail: "POST /api/templates/export" },
    ]);
  });

  it("gives a round its cross-file links and entry hints, and nothing for another head or no index", () => {
    const hints = roundCodeHints(diff, index);
    expect(hints.codeLinks).toEqual(expect.arrayContaining([
      { from: "f4.h1", to: "f3.h1", via: "使用组件 TemplateList" },
      { from: "f3.h1", to: "f2.h1", via: "调用 useTemplates" },
      { from: "f5.h1", to: "f4.h1", via: "懒加载 TemplatePage" },
    ]));
    expect(hints.entryHints).toHaveLength(2);
    expect(roundCodeHints(diff, undefined)).toEqual({});
    expect(roundCodeHints(diff, new CodeIndex(data, "a".repeat(40)))).toEqual({});
  });
});

describe("V23: outside-in order (§18.15)", () => {
  const calls = new Map([
    ["page", new Map([["list", 1]])],
    ["list", new Map([["store", 1]])],
    ["store", new Map([["api", 1]])],
  ]);

  it("keeps an order that already reads from the entry inwards, as the same array", () => {
    const ids = ["page", "other", "list", "store", "api"];
    expect(outsideInOrder(ids, calls, new Map())).toBe(ids);
  });

  it("turns an inside-out order around: entry first, then depth first along the calls", () => {
    expect(outsideInOrder(["api", "store", "list", "page"], calls, new Map())).toEqual(["page", "list", "store", "api"]);
  });

  it("keeps unrelated units in the agent's order around the chain, and prefers an entry hint among the roots", () => {
    expect(outsideInOrder(["other", "api", "store", "list", "page"], calls, new Map())).toEqual(["other", "page", "list", "store", "api"]);
    expect(outsideInOrder(["other", "api", "store", "list", "page"], calls, new Map(), new Map([["page", 2]]))).toEqual(["page", "list", "store", "api", "other"]);
  });

  it("reads a tests-only unit after the unit it verifies, and keeps one verifying nothing after the unit the agent had before it", () => {
    const verifies = new Map([["storeTest", new Set(["store"])], ["e2e", new Set<string>()]]);
    expect(outsideInOrder(["storeTest", "api", "store", "e2e", "list", "page"], calls, verifies)).toEqual(["page", "list", "store", "storeTest", "e2e", "api"]);
  });

  it("follows a branch to its end before the next one, and still places units only a cycle reaches", () => {
    const branching = new Map([
      ["page", new Map([["a", 1], ["b", 1]])],
      ["a", new Map([["a2", 1]])],
      ["x", new Map([["y", 1]])],
      ["y", new Map([["x", 1]])],
    ]);
    expect(outsideInOrder(["b", "a2", "a", "y", "x", "page"], branching, new Map())).toEqual(["page", "b", "a", "a2", "y", "x"]);
  });
});

describe("V22: cohesion islands (§18.15)", () => {
  it("joins files by a direct link, by a short path through unchanged code, and splits off a file nothing reaches", () => {
    const islands = unitIslands(
      [unit("u1", ["f4.h1", "f3.h1", "f8.h1", "f6.h1"]) as never],
      diff,
      index,
    );
    expect(islands.get("u1")).toEqual([
      ["src/components/TemplateList.vue", "src/utils/format.ts", "src/views/TemplatePage.vue"],
      ["src/components/SourceFilter.vue"],
    ]);
  });

  it("joins two files that use the same repository function, the way parallel callers of one change do", () => {
    const parallel = {
      ...diff,
      files: [file("p1", "src/views/A.vue", [{ start: 3, added: [3] }]), file("p2", "src/views/B.vue", [{ start: 3, added: [3] }])],
    } as unknown as DiffSnapshot;
    const parallelIndex = new CodeIndex({
      version: CODE_INDEX_VERSION,
      files: {
        "src/views/A.vue": { hash: "a", symbols: [{ id: "src/views/A.vue#default", kind: "component", line: 1, end: 9 }], edges: [{ from: "src/views/A.vue#default", to: "src/api/client.ts#listTemplates", kind: "call", line: 3 }] },
        "src/views/B.vue": { hash: "b", symbols: [{ id: "src/views/B.vue#default", kind: "component", line: 1, end: 9 }], edges: [{ from: "src/views/B.vue#default", to: "src/api/client.ts#listTemplates", kind: "call", line: 3 }] },
        "src/api/client.ts": data.files["src/api/client.ts"]!,
      },
    }, HEAD);
    expect(unitIslands([unit("u1", ["p1.h1", "p2.h1"]) as never], parallel, parallelIndex).size).toBe(0);
  });

  it("does not judge tests, files outside the index, whitespace-only hunks, generated files or synthetic units", () => {
    // Store + its test + a stylesheet + a re-indented component + the lock file: one judged file only.
    expect(unitIslands([unit("u1", ["f2.h1", "f7.h1", "f9.h1", "f10.h1", "f11.h1"]) as never], diff, index).size).toBe(0);
    expect(unitIslands([unit("u1", ["f6.h1", "f1.h1"], { synthetic: true }) as never], diff, index).size).toBe(0);
  });
});

describe("withReadingPath (§18.15)", () => {
  it("reorders a group outside in, takes the dependencies from the index, marks islands and lists the entry", () => {
    const result = withReadingPath(
      ready(
        [
          unit("g1.u1", ["f1.h1"]),
          unit("g1.u2", ["f2.h1"]),
          unit("g1.u3", ["f3.h1", "f6.h1"]),
          unit("g1.u4", ["f4.h1", "f5.h1"]),
          unit("g1.u5", ["f7.h1"]),
          unit("g1.u6", ["f11.h1"], { synthetic: true }),
        ],
        ["g1.u1", "g1.u5", "g1.u2", "g1.u3", "g1.u4", "g1.u6"],
      ),
      diff,
      index,
    );
    const content = result.content!;
    expect(content.readingOrder).toEqual(["g1.u4", "g1.u3", "g1.u2", "g1.u5", "g1.u1", "g1.u6"]);
    expect(Object.fromEntries(content.units.map((item) => [item.unitId, item.dependsOn]))).toEqual({
      "g1.u1": ["g1.u2"],
      "g1.u2": ["g1.u3"],
      "g1.u3": ["g1.u4"],
      "g1.u4": undefined,
      "g1.u5": ["g1.u2"],
      "g1.u6": undefined,
    });
    expect(content.units.find((item) => item.unitId === "g1.u3")?.islands).toEqual([["src/components/SourceFilter.vue"], ["src/components/TemplateList.vue"]]);
    expect(content.readingPath).toEqual({ direction: "outside-in", source: "code-index", entries: ["g1.u4"], reordered: 4 });
    expect(result.validation.repairs.map((issue) => issue.rule)).toEqual(["V23.order"]);
    expect(result.validation.warnings.map((issue) => issue.rule)).toEqual(["V22.islands", "V17.code_index"]);
  });

  it("orders groups from the entry group inwards and keeps a synthetic group in its slot", () => {
    const result = withReadingPath(
      ready(
        [unit("g1.u1", ["f2.h1"]), unit("g2.u1", ["f3.h1"]), unit("g3.u1", ["f4.h1"]), unit("g4.u1", ["f9.h1"])],
        ["g1.u1", "g2.u1", "g4.u1", "g3.u1"],
        [{ groupId: "g1" }, { groupId: "g2" }, { groupId: "g4", synthetic: true }, { groupId: "g3" }],
      ),
      diff,
      index,
    );
    expect(result.content!.groups.map((group) => group.groupId)).toEqual(["g3", "g2", "g4", "g1"]);
    expect(result.content!.readingOrder).toEqual(["g3.u1", "g2.u1", "g4.u1", "g1.u1"]);
    expect(result.content!.readingPath).toMatchObject({ groupsReordered: true, reordered: 0, entries: [] });
    expect(result.validation.repairs.map((issue) => issue.rule)).toEqual(["V23.groups"]);
  });

  it("drops a planned group dependency the outside-in order contradicts, so the group graph keeps one direction and its entry (!245 review)", () => {
    const view = ready(
      [unit("g1.u1", ["f2.h1"]), unit("g2.u1", ["f3.h1"])],
      ["g1.u1", "g2.u1"],
    );
    // The plan put the store group first and declared the list group as reading it after (inside out).
    view.content!.groups[1]!.dependsOn = ["g1"];
    const result = withReadingPath(view, diff, index);
    expect(result.content!.groups.map((group) => [group.groupId, group.dependsOn])).toEqual([["g2", undefined], ["g1", undefined]]);
    expect(result.content!.units.find((item) => item.unitId === "g1.u1")?.dependsOn).toEqual(["g2.u1"]);
    expect(result.validation.repairs.map((issue) => issue.rule)).toEqual(["V23.groups", "V23.group_deps"]);
  });

  it("drops a unit dependency the agent kept once the index reorders it after the unit (!245 review)", () => {
    // b: an entry file outside the index; a: the list; c: the page that renders the list.
    const mixed = { ...diff, files: [...diff.files, file("f12", "public/index.html", [{ start: 3, added: [3] }])] } as unknown as DiffSnapshot;
    const result = withReadingPath(
      ready([unit("g1.b", ["f12.h1"]), unit("g1.a", ["f3.h1"], { dependsOn: ["g1.b"] }), unit("g1.c", ["f4.h1"])], ["g1.b", "g1.a", "g1.c"]),
      mixed,
      index,
    );
    const content = result.content!;
    expect(content.readingOrder).toEqual(["g1.c", "g1.a", "g1.b"]);
    expect(content.units.find((item) => item.unitId === "g1.a")?.dependsOn).toEqual(["g1.c"]);
    expect(result.validation.repairs.map((issue) => issue.rule)).toEqual(["V23.order", "V23.unit_deps"]);
    // Every remaining dependency points backwards along the reading order.
    for (const item of content.units) {
      for (const id of item.dependsOn ?? []) expect(content.readingOrder!.indexOf(id)).toBeLessThan(content.readingOrder!.indexOf(item.unitId));
    }
  });

  it("without an index (or with another head's) keeps the agent's order and dependencies and reads the entries off them", () => {
    const view = ready(
      [unit("g1.u1", ["f4.h1"]), unit("g1.u2", ["f3.h1"], { dependsOn: ["g1.u1"] }), unit("g1.u3", ["f7.h1"], { dependsOn: ["g1.u2"] }), unit("g1.u4", ["f9.h1"])],
      ["g1.u1", "g1.u2", "g1.u3", "g1.u4"],
    );
    for (const missing of [undefined, new CodeIndex(data, "a".repeat(40))]) {
      const result = withReadingPath(view, diff, missing);
      expect(result.content!.readingOrder).toEqual(["g1.u1", "g1.u2", "g1.u3", "g1.u4"]);
      expect(result.content!.units.map((item) => item.dependsOn)).toEqual([undefined, ["g1.u1"], ["g1.u2"], undefined]);
      expect(result.content!.readingPath).toEqual({ direction: "outside-in", source: "agent", entries: ["g1.u1"], reordered: 0 });
      expect(result.validation).toEqual(view.validation);
    }
  });

  it("drops islands a carried unit brought along, and leaves a view that is not READY alone", () => {
    const view = ready([unit("g1.u1", ["f2.h1"], { islands: [["a"], ["b"]] })], ["g1.u1"]);
    expect(withReadingPath(view, diff, undefined).content!.units[0]).not.toHaveProperty("islands");
    const failed: ReviewViewNormalizeResult = { status: "FAILED", validation: { fatal: [], repairs: [], warnings: [] } };
    expect(withReadingPath(failed, diff, index)).toBe(failed);
  });

  it("counts an entry per group: a unit nothing in its group leads to, that leads somewhere", () => {
    expect(readingEntries({
      units: [
        unit("g1.u1", []),
        unit("g1.u2", [], { dependsOn: ["g1.u1"] }),
        unit("g2.u1", [], { dependsOn: ["g1.u2"] }),
        unit("g2.u2", [], { dependsOn: ["g2.u1"] }),
        unit("g3.u1", []),
      ] as never,
      readingOrder: ["g1.u1", "g1.u2", "g2.u1", "g2.u2", "g3.u1"],
    })).toEqual(["g1.u1", "g2.u1"]);
  });
});
