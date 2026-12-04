import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { DiffFile, NormalizedReviewView, NormalizedUnit, ReviewViewResponse } from "../packages/shared/src/index.ts";
import type { Cubic } from "../apps/web/src/views/review/readability.ts";

import { indexReview } from "../apps/web/src/views/review/model.ts";
import { homeSearch, resolveRoute } from "../apps/web/src/views/review/navigation.ts";
import {
  chainOf,
  circledNumber,
  decisionsOf,
  dependencyGraph,
  edgePath,
  firstHunkOf,
  hunkAtLine,
  hunkLineCounts,
  isPreviewableImage,
  layoutDependencyGraph,
  layoutOf,
  orderedFiles,
  orderedUnits,
  overviewStats,
  previewSides,
  readingOrderOf,
  roleOf,
  sideNoteHunks,
  unitMapRow,
  unitNumbers,
} from "../apps/web/src/views/review/readability.ts";

/**
 * docs/design/review-view-design.md §15 (R2, console): the pure half of the
 * reading order, layout and landing page, chain bar, overview, diff-first
 * page and image previews. The dev samples are the real the compact sample / the ordered sample views
 * the server code normalized (apps/web/src/views/review/fixtures).
 */

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../apps/web/src/views/review/fixtures/${name}`, import.meta.url), "utf8")) as ReviewViewResponse;
const small = load("readability-small.json");
const order = load("readability-order.json");

function unit(unitId: string, extra: Partial<NormalizedUnit> = {}): NormalizedUnit {
  return {
    unitId, title: unitId, tier: "agentic", tierReason: "", hunkIds: [], hunkCount: 0, groupId: "g1",
    narrative: { facts: [], briefed: [], explained: [], guided: [] }, keyLines: [], blastRadius: [], conflicts: [],
    suggestion: { verdict: "approve", items: [], findingIndexes: [] },
    ...extra,
  };
}

const view = (units: NormalizedUnit[], readingOrder?: string[]): NormalizedReviewView => ({
  schemaVersion: 1, batch: { title: "t", summary: "s" }, groups: [], units, evidence: [], ...(readingOrder ? { readingOrder } : {}),
});

describe("reading order (§15.1.3)", () => {
  it("follows a complete order, and falls back to the stored units otherwise", () => {
    const units = [unit("u1"), unit("u2"), unit("u3")];
    expect(readingOrderOf(view(units, ["u3", "u1", "u2"]))).toEqual(["u3", "u1", "u2"]);
    for (const broken of [undefined, ["u1"], ["u1", "u1", "u2"], ["u1", "u2", "u9"]]) {
      expect(readingOrderOf(view(units, broken))).toEqual(["u1", "u2", "u3"]);
    }
    expect([...unitNumbers(view(units, ["u3", "u1", "u2"]))]).toEqual([["u3", 1], ["u1", 2], ["u2", 3]]);
    expect(orderedUnits(view(units, ["u2", "u3", "u1"])).map((item) => item.unitId)).toEqual(["u2", "u3", "u1"]);
  });

  it("numbers the ordered sample across its groups, g1 first", () => {
    const numbers = unitNumbers(order.content!);
    expect(numbers.get("g1.u1")).toBe(1);
    expect(numbers.get("g1.u4")).toBe(5);
    expect(numbers.size).toBe(22);
  });

  it("circles the first twenty numbers", () => {
    expect([1, 5, 20, 21].map(circledNumber)).toEqual(["①", "⑤", "⑳", "21."]);
  });

  it("reads a missing role as core, or mechanical for the generated-files unit", () => {
    expect(roleOf(unit("u1"))).toBe("core");
    expect(roleOf(unit("u1", { tier: "static" }))).toBe("mechanical");
    expect(roleOf(unit("u1", { role: "wiring" }))).toBe("wiring");
  });
});

describe("layout and landing page (§15.1.1, §15.1.3)", () => {
  it("lands on home without a unit or the file view, and keeps both other routes", () => {
    expect(resolveRoute(new URLSearchParams(""))).toEqual({ view: "home" });
    expect(resolveRoute(new URLSearchParams("layout=units"))).toEqual({ view: "home" });
    expect(resolveRoute(new URLSearchParams("unit=u2&depth=guided"))).toEqual({ view: "units", unitId: "u2" });
    expect(resolveRoute(new URLSearchParams("view=files&file=f3"))).toEqual({ view: "files", fileId: "f3", hunkId: null });
  });

  it("takes the view's layout unless the URL overrides it; older views are units", () => {
    expect(layoutOf(small.content!, new URLSearchParams(""))).toBe("diff");
    expect(layoutOf(small.content!, new URLSearchParams("layout=units"))).toBe("units");
    expect(layoutOf(order.content!, new URLSearchParams("layout=diff"))).toBe("diff");
    expect(layoutOf({}, new URLSearchParams("layout=other"))).toBe("units");
    expect(homeSearch("diff", "diff")).toBe("?");
    expect(homeSearch("units", "diff")).toBe("?layout=units");
  });
});

describe("chain bar (§15.1.3)", () => {
  it("shows one hop each way, in reading order", () => {
    const content = order.content!;
    const u4 = content.units.find((item) => item.unitId === "g1.u4")!;
    const chain = chainOf(u4, content);
    expect(chain.upstream.map((item) => item.unitId)).toEqual(["g1.u1", "g1.u2"]);
    expect(chain.downstream.map((item) => item.unitId)).toEqual(["g1.u5"]);
    const u1 = content.units.find((item) => item.unitId === "g1.u1")!;
    expect(chainOf(u1, content).upstream).toEqual([]);
    expect(chainOf(u1, content).downstream.map((item) => item.unitId)).toEqual(["g1.u7", "g1.u2", "g1.u3", "g1.u4", "g1.u6"]);
  });
});

describe("overview (§15.2)", () => {
  it("draws only the units in a dependency, a column per depth", () => {
    const graph = dependencyGraph(order.content!);
    expect(graph.nodes).toHaveLength(7);
    expect(graph.isolated).toBe(15);
    expect(graph.edges).toHaveLength(8);
    const column = new Map(graph.nodes.map((node) => [node.unit.unitId, node.column]));
    expect(column.get("g1.u1")).toBe(0);
    expect(column.get("g1.u2")).toBe(1);
    // g1.u3 and g1.u4 depend on g1.u1 and g1.u2: the longer path decides.
    expect(column.get("g1.u4")).toBe(2);
    expect(column.get("g1.u5")).toBe(3);
    expect(dependencyGraph(view([unit("u1"), unit("u2")]))).toMatchObject({ nodes: [], isolated: 2, columns: 0 });
  });

  it("lays the graph out so edges run left to right and the drawn curves never cross a node they do not touch", () => {
    const size = { nodeWidth: 212, nodeHeight: 56, rankGap: 56, nodeGap: 20 };
    const viewOf = (deps: Record<string, string[]>, count: number) =>
      view(Array.from({ length: count }, (_, i) => `u${i + 1}`).map((id) => unit(id, deps[id] ? { dependsOn: deps[id] } : {})));
    const cases = [
      // The real view whose old column/row layout was unreadable: two roots, a fan-out from u2, layer-skipping edges.
      viewOf({ u3: ["u1", "u2"], u4: ["u2", "u3"], u5: ["u2"], u6: ["u3", "u4"], u7: ["u3", "u4", "u5"] }, 7),
      // !189 review: fan-in and fan-out together; dagre's own clipped u3→u4 ran across u6.
      viewOf({ u4: ["u1", "u2", "u3"], u5: ["u3"], u6: ["u3"] }, 6),
      // Long skips over a busy middle layer.
      viewOf({ u2: ["u1"], u3: ["u1"], u4: ["u1"], u5: ["u2", "u3"], u6: ["u5", "u1"], u7: ["u4", "u1", "u2"], u8: ["u6", "u7", "u3"] }, 8),
      order.content!,
    ];
    const at = (piece: Cubic, t: number) => {
      const u = 1 - t;
      const mix = (k: "x" | "y") => u * u * u * piece.from[k] + 3 * u * u * t * piece.c1[k] + 3 * u * t * t * piece.c2[k] + t * t * t * piece.to[k];
      return { x: mix("x"), y: mix("y") };
    };
    for (const content of cases) {
      const graph = dependencyGraph(content);
      const layout = layoutDependencyGraph(graph, size);
      const boxes = [...layout.nodes].map(([id, corner]) => ({ id, ...corner }));
      for (const a of boxes) {
        expect(a.x).toBeGreaterThanOrEqual(0);
        expect(a.y).toBeGreaterThanOrEqual(0);
        expect(a.x + size.nodeWidth).toBeLessThanOrEqual(layout.width + 1);
        expect(a.y + size.nodeHeight).toBeLessThanOrEqual(layout.height + 1);
        for (const b of boxes) {
          if (a.id >= b.id) continue;
          const apart = a.x + size.nodeWidth <= b.x || b.x + size.nodeWidth <= a.x || a.y + size.nodeHeight <= b.y || b.y + size.nodeHeight <= a.y;
          expect(apart).toBe(true);
        }
      }
      expect(layout.edges).toHaveLength(graph.edges.length);
      for (const edge of layout.edges) {
        const source = layout.nodes.get(edge.from)!;
        const target = layout.nodes.get(edge.to)!;
        expect(source.x).toBeLessThan(target.x);
        // Leaves from the source's right side, arrives on the target's left side.
        expect(edge.route[0].from.x).toBe(source.x + size.nodeWidth);
        expect(edge.route.at(-1)!.to.x).toBe(target.x);
        expect(edgePath(edge.route)).toMatch(/^M[\d.]+ [\d.]+( C[\d.]+ [\d.]+ [\d.]+ [\d.]+ [\d.]+ [\d.]+)+$/);
        // Sample the curve that is actually drawn: it never enters a node other than its own two ends.
        for (const piece of edge.route) {
          for (let t = 0; t <= 1; t += 0.02) {
            const { x, y } = at(piece, t);
            for (const box of boxes) {
              if (box.id === edge.from || box.id === edge.to) continue;
              const inside = x > box.x + 1 && x < box.x + size.nodeWidth - 1 && y > box.y + 1 && y < box.y + size.nodeHeight - 1;
              expect(inside, `${edge.from}→${edge.to} crosses ${box.id} at (${x.toFixed(1)}, ${y.toFixed(1)})`).toBe(false);
            }
          }
        }
      }
    }
  });

  it("counts self-assessments and risks, and a unit's lines and files", () => {
    // An old view (§18.12.4): 22 agentic units without a self-assessment are 未自评, never「已处理」.
    expect(overviewStats(order.content!.units)).toEqual({ defect: 0, concern: 0, clean: 0, unassessed: 22, risks: 2 });
    const index = indexReview(order.diff!, order.content!);
    const row = unitMapRow(order.content!.units.find((item) => item.unitId === "g1.u1")!, 1, index, order.diff!);
    expect(row).toMatchObject({ number: 1, additions: 201, deletions: 0 });
    expect(row.paths).toHaveLength(4);
  });

  it("reports unknown, not zero, lines when the diff left them out (§13.4)", () => {
    expect(hunkLineCounts([{ lines: [{ kind: "add" }, { kind: "del" }, { kind: "context" }] }])).toEqual({ additions: 1, deletions: 1 });
    expect(hunkLineCounts([{ lines: [{ kind: "add" }] }, {}])).toEqual({ additions: null, deletions: null });
    const diff = structuredClone(order.diff!);
    for (const file of diff.files) for (const hunk of file.hunks) delete hunk.lines;
    const index = indexReview(diff, order.content!);
    const row = unitMapRow(order.content!.units.find((item) => item.unitId === "g1.u1")!, 1, index, diff);
    expect(row).toMatchObject({ additions: null, deletions: null });
    expect(row.paths).toHaveLength(4);
  });
});

describe("diff-first page (§15.1.5)", () => {
  it("lists the human unit with its first suggestion", () => {
    expect(decisionsOf(small.content!).map(({ unit: item, item: text }) => [item.unitId, Boolean(text)])).toEqual([["u4", true]]);
  });

  it("puts files in reading order and the unassigned PNG last", () => {
    const index = indexReview(small.diff!, small.content!);
    const files = orderedFiles(small.diff!, small.content!, index);
    const owners = files.placed.map((entry) => entry.unitId);
    // Reading order u1, u2, u3, u5, u4: owners never go backwards.
    const rank = new Map(small.content!.readingOrder!.map((id, position) => [id, position]));
    expect(owners.map((id) => rank.get(id)!)).toEqual([...owners.map((id) => rank.get(id)!)].sort((left, right) => left - right));
    expect(files.unassigned.map((file) => file.newPath)).toEqual(["src/demo/part-114.png"]);
    const notes = sideNoteHunks(files.placed, index);
    expect([...notes.values()]).toEqual(["u1", "u2", "u3", "u5", "u4"]);
    expect(firstHunkOf("u4", notes)).toBe("f7.h1");
  });

  it("places a hunkless file with the unit that names it", () => {
    const content = structuredClone(small.content!);
    content.units.find((item) => item.unitId === "u2")!.fileIds = ["f1"];
    const index = indexReview(small.diff!, content);
    const files = orderedFiles(small.diff!, content, index);
    expect(files.unassigned).toEqual([]);
    const at = files.placed.findIndex((entry) => entry.file.fileId === "f1");
    expect(files.placed[at]!.unitId).toBe("u2");
    expect(files.placed[at + 1]!.unitId).not.toBe("u2");
  });
});

describe("jumping to a line that is not on screen", () => {
  it("finds the hunk holding the line, the unit's own and the new side first", () => {
    const diff = order.diff!;
    const file = diff.files.find((candidate) => candidate.newPath && candidate.hunks.length > 1)!;
    const hunk = file.hunks[1]!;
    expect(hunkAtLine(diff, file.newPath!, hunk.newStart)).toEqual({ hunkId: hunk.hunkId, side: "new" });
    expect(hunkAtLine(diff, file.newPath!, hunk.newStart, [hunk.hunkId])).toEqual({ hunkId: hunk.hunkId, side: "new" });
    expect(hunkAtLine(diff, "no/such/file.ts", 1)).toBeNull();
    expect(hunkAtLine(diff, file.newPath!, hunk.newStart + hunk.newLines + 100_000)).toBeNull();
  });
});

describe("image previews (§15.1.4)", () => {
  const file = (path: string, extra: Partial<DiffFile> = {}): DiffFile => ({
    fileId: "f1", oldPath: path, newPath: path, change: "modified", binary: true, generated: false,
    additions: 0, deletions: 0, hunks: [], truncated: false, oldLineCount: null, newLineCount: null, ...extra,
  });

  it("previews binary images by extension only", () => {
    expect(isPreviewableImage(file("a/Logo.PNG"))).toBe(true);
    expect(isPreviewableImage(file("a/b.webp"))).toBe(true);
    expect(isPreviewableImage(file("a/b.svg"))).toBe(false);
    expect(isPreviewableImage(file("a/b.zip"))).toBe(false);
    expect(isPreviewableImage(file("a/b.png", { binary: false }))).toBe(false);
  });

  it("shows the side that exists, both when modified", () => {
    expect(previewSides(file("a.png", { change: "added", oldPath: null }))).toEqual(["new"]);
    expect(previewSides(file("a.png", { change: "deleted", newPath: null }))).toEqual(["old"]);
    expect(previewSides(file("a.png"))).toEqual(["old", "new"]);
  });
});
