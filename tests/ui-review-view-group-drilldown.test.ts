import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { NormalizedReviewView, NormalizedUnit, ReviewGroup, ReviewViewResponse } from "../packages/shared/src/index.ts";
import { largeSample } from "../apps/web/src/views/review/dev-large-fixture.ts";
import { devReviewView } from "../apps/web/src/views/review/dev-fixture.ts";
import {
  adjacentGroup,
  adjacentUnit,
  drillGroups,
  edgeStroke,
  firstUnreadUnit,
  generatedHunkCount,
  groupGraph,
  groupNeighbours,
  groupRollup,
  groupTone,
  isUnitDone,
  readingSequence,
  unitProgress,
} from "../apps/web/src/views/review/groups.ts";
import { indexReview } from "../apps/web/src/views/review/model.ts";
import { groupSearch, resolveRoute } from "../apps/web/src/views/review/navigation.ts";
import { layoutGraph, unitNumbers } from "../apps/web/src/views/review/readability.ts";
import { layoutShortcut } from "../apps/web/src/views/review/layout.ts";
import { GroupGraphView, GroupMap, GroupPage } from "../apps/web/src/views/review/GroupViews.tsx";
import { ReviewSidebar } from "../apps/web/src/views/review/ReviewSidebar.tsx";

/**
 * docs/design/review-view-design.md §18.13 A: the group drill-down — the
 * group graph's aggregation and expand-in-place, unit-based progress,
 * navigation across groups, and the sidebar's collapsed groups. Run on the
 * dev sample shaped like the grouped sample (14 groups, 75 units, 527 hunks).
 */

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};
const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };
const render = (element: unknown) => renderToStaticMarkup(createElement(MemoryRouter, null, element));

function large(id = "sample-large") {
  const response = devReviewView(id) as ReviewViewResponse;
  const content = response.content!;
  const diff = response.diff!;
  return { response, content, diff, index: indexReview(diff, content) };
}

function unit(unitId: string, groupId: string, extra: Partial<NormalizedUnit> = {}): NormalizedUnit {
  return {
    unitId, groupId, title: unitId, tier: "human", tierReason: "", hunkIds: [], hunkCount: 0,
    narrative: { facts: [], briefed: [], explained: [], guided: [] }, keyLines: [], blastRadius: [], conflicts: [],
    suggestion: { verdict: "approve", items: [] },
    ...extra,
  } as NormalizedUnit;
}

function group(groupId: string, unitIds: string[], extra: Partial<ReviewGroup> = {}): ReviewGroup {
  return { groupId, title: `组 ${groupId}`, summary: "", unitIds, hunkCount: 0, status: "ok", ...extra };
}

function view(units: NormalizedUnit[], groups: ReviewGroup[]): NormalizedReviewView {
  return { schemaVersion: 1, batch: { title: "t", summary: "s" }, groups, units, evidence: [], readingOrder: units.map((item) => item.unitId) } as NormalizedReviewView;
}

describe("the large dev sample has the grouped sample's shape", () => {
  it("14 groups, 75 units, 527 hunks of which 20 generated, 24 units of ≤ 3 hunks, 10 of one", () => {
    const { files, content } = largeSample();
    expect(content.groups).toHaveLength(14);
    expect(content.units).toHaveLength(75);
    expect(files.reduce((sum, file) => sum + file.hunks.length, 0)).toBe(527);
    expect(files.filter((file) => file.generated).reduce((sum, file) => sum + file.hunks.length, 0)).toBe(20);
    expect(content.units.filter((item) => item.hunkCount <= 3)).toHaveLength(24);
    expect(content.units.filter((item) => item.hunkCount === 1)).toHaveLength(10);
  });
});

describe("group graph (§18.13.2)", () => {
  it("merges the units' cross-group dependsOn per pair of groups, weight = unit pairs", () => {
    const content = view(
      [
        unit("a1", "A"),
        unit("a2", "A", { dependsOn: ["a1"] }),
        unit("b1", "B", { dependsOn: ["a1", "a2"] }),
        unit("b2", "B", { dependsOn: ["a1", "b1"] }),
        unit("c1", "C", { dependsOn: ["b2"] }),
        unit("d1", "D"),
        unit("g1", "G", { tier: "static", dependsOn: ["a1"] }),
      ],
      [group("A", ["a1", "a2"]), group("B", ["b1", "b2"]), group("C", ["c1"]), group("D", ["d1"]), group("G", ["g1"], { synthetic: true })],
    );
    const graph = groupGraph(content, new Set());
    expect(graph.edges).toEqual([
      { from: "group:A", to: "group:B", weight: 3 },
      { from: "group:B", to: "group:C", weight: 1 },
    ]);
    // In-group dependencies (a2 → a1, b2 → b1) are not drawn at the MR level; the generated group is not a node.
    expect(graph.nodes.map((node) => node.id)).toEqual(["group:A", "group:B", "group:C"]);
    expect(graph.isolated.map((entry) => entry.group.groupId)).toEqual(["D"]);
    expect(graph.clusters).toEqual([]);
  });

  it("expanding a group draws its units in a cluster and splits the aggregated edges back onto them", () => {
    const content = view(
      [
        unit("a1", "A"),
        unit("b1", "B", { dependsOn: ["a1"] }),
        unit("b2", "B", { dependsOn: ["a1", "b1"] }),
        unit("b3", "B"),
        unit("c1", "C", { dependsOn: ["b2", "b1"] }),
      ],
      [group("A", ["a1"]), group("B", ["b1", "b2", "b3"]), group("C", ["c1"])],
    );
    const graph = groupGraph(content, new Set(["B"]));
    expect(graph.clusters.map((item) => item.groupId)).toEqual(["B"]);
    // Every unit of an expanded group is drawn, b3 included though it has no edge.
    expect(graph.nodes.map((node) => node.id)).toEqual(["group:A", "b1", "b2", "b3", "group:C"]);
    expect(graph.edges).toEqual([
      { from: "group:A", to: "b1", weight: 1 },
      { from: "group:A", to: "b2", weight: 1 },
      { from: "b1", to: "b2", weight: 1 },
      { from: "b2", to: "group:C", weight: 1 },
      { from: "b1", to: "group:C", weight: 1 },
    ]);
  });

  it("a pending group is a plain node that does not expand", () => {
    const content = view([unit("a1", "A"), unit("g2.p1", "B", { placeholder: true, synthetic: true, dependsOn: ["a1"] })], [group("A", ["a1"]), group("B", ["g2.p1"], { status: "pending" })]);
    const graph = groupGraph(content, new Set(["B"]));
    expect(graph.clusters).toEqual([]);
    expect(graph.nodes.map((node) => node.id)).toEqual(["group:A", "group:B"]);
  });

  it("on the large sample: 13 groups drawn or isolated, none from the generated group, all within one dagre layout", () => {
    const { content } = large();
    const graph = groupGraph(content, new Set());
    const shown = graph.nodes.length + graph.isolated.length;
    expect(shown).toBe(13);
    expect(graph.isolated.map((entry) => entry.group.title)).toEqual(["文档"]);
    expect(graph.edges.every((edge) => edge.from !== edge.to)).toBe(true);
    // As production stores it: units depend only within their group, the plan links groups (weight 0, dashed).
    expect(graph.edges.find((edge) => edge.from === "group:g1" && edge.to === "group:g4")).toEqual({ from: "group:g1", to: "group:g4", weight: 0 });
    expect(graph.edges.every((edge) => edge.weight === 0)).toBe(true);
    expect(graph.unlinked).toBe(false);
    const layout = layoutGraph({ nodes: graph.nodes.map((node) => ({ id: node.id })), edges: graph.edges }, { nodeWidth: 172, nodeHeight: 48, rankGap: 40, nodeGap: 14 });
    // §18.13.7: at 70 % it fits the 1440 × 900 main column (≈ 1060 px wide, 836 px high).
    expect(layout.width * 0.7).toBeLessThanOrEqual(1060);
    expect(layout.height * 0.7).toBeLessThanOrEqual(836);
  });

  it("lays an expanded group out as a cluster around its units", () => {
    const { content } = large();
    const graph = groupGraph(content, new Set(["g4"]));
    const layout = layoutGraph(
      { nodes: graph.nodes.map((node) => (node.kind === "unit" ? { id: node.id, parent: node.group.groupId } : { id: node.id })), edges: graph.edges },
      { nodeWidth: 172, nodeHeight: 48, rankGap: 40, nodeGap: 14 },
    );
    const box = layout.clusters.get("g4")!;
    for (const node of graph.nodes.filter((item) => item.kind === "unit")) {
      const at = layout.nodes.get(node.id)!;
      expect(at.x).toBeGreaterThanOrEqual(box.x);
      expect(at.y).toBeGreaterThanOrEqual(box.y);
      expect(at.x + 172).toBeLessThanOrEqual(box.x + box.width);
      expect(at.y + 48).toBeLessThanOrEqual(box.y + box.height);
    }
  });

  it("adds the plan's group dependsOn as weight-0 edges, unless unit pairs already link the two groups", () => {
    const content = view(
      [unit("a1", "A"), unit("b1", "B", { dependsOn: ["a1"] }), unit("c1", "C"), unit("d1", "D")],
      [group("A", ["a1"]), group("B", ["b1"], { dependsOn: ["A"] }), group("C", ["c1"], { dependsOn: ["A", "C", "gone"] }), group("D", ["d1"])],
    );
    expect(groupGraph(content, new Set()).edges).toEqual([
      { from: "group:A", to: "group:B", weight: 1 },
      { from: "group:A", to: "group:C", weight: 0 },
    ]);
    // Expanded, a declared edge attaches to the group's first unit.
    expect(groupGraph(content, new Set(["C"])).edges).toContainEqual({ from: "group:A", to: "c1", weight: 0 });
  });

  it("with no link between groups at all (views planned before group dependsOn), lays groups out in reading order", () => {
    const { content, index } = large("sample-large-unlinked");
    const graph = groupGraph(content, new Set());
    expect(graph.unlinked).toBe(true);
    expect(graph.nodes).toEqual([]);
    expect(graph.isolated).toHaveLength(13);
    const html = render(createElement(GroupGraphView, { content, expanded: new Set(), depth: "explained", state: { index, viewed: new Set(), decided: new Set() }, numbers: unitNumbers(content), onToggle: () => {} }));
    expect(html).toContain("这个视图没有记录组之间的依赖，按推荐阅读顺序排列");
    expect(html).not.toContain("独立的组");
    expect(html).toContain('<span class="rv-faint">1 </span>配置项与特性开关');
    expect(html).toContain('<span class="rv-faint">13 </span>迁移脚本');
  });

  it("stroke widths: 1 px, 2 px for 2–3, 3 px from 4", () => {
    expect([1, 2, 3, 4, 9].map(edgeStroke)).toEqual([1, 2, 2, 3, 3]);
  });

  it("renders ⊕ on collapsed nodes, ⊖ and the cluster frame once expanded, and the「独立的组」row", () => {
    const { content, index } = large();
    const state = { index, viewed: new Set<string>(), decided: new Set<string>() };
    const props = { content, depth: "explained", state, numbers: unitNumbers(content), onToggle: () => {} };
    const collapsed = render(createElement(GroupGraphView, { ...props, expanded: new Set() }));
    expect(collapsed.match(/class="rv-group-node-toggle"/g)).toHaveLength(13);
    expect(collapsed).toContain("独立的组");
    expect(collapsed).not.toContain("rv-group-cluster");
    const open = render(createElement(GroupGraphView, { ...props, expanded: new Set(["g4"]) }));
    expect(open).toContain("rv-group-cluster");
    expect(open).toContain("⊖");
    expect(open).toContain("改写只作用于白名单命令");
  });
});

describe("progress in units (§18.13.4)", () => {
  it("a unit is done when decided, or when every hunk outside generated files is viewed", () => {
    const { content, index } = large();
    const target = content.units.find((item) => item.unitId === "g4.u2")!;
    expect(isUnitDone(target, index, new Set(), new Set())).toBe(false);
    expect(isUnitDone(target, index, new Set(target.hunkIds.slice(1)), new Set())).toBe(false);
    expect(isUnitDone(target, index, new Set(target.hunkIds), new Set())).toBe(true);
    expect(isUnitDone(target, index, new Set(), new Set(["g4.u2"]))).toBe(true);
  });

  it("a unit with nothing to tick (only fileIds) counts as done", () => {
    const { index } = large();
    expect(isUnitDone(unit("x", "g1", { fileIds: ["f9"] }), index, new Set(), new Set())).toBe(true);
  });

  it("counts reviewable units only: the generated unit and placeholders stay out", () => {
    const { content, diff, index } = large();
    const all = new Set(diff.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)));
    expect(unitProgress(content.units, index, new Set(), new Set())).toEqual({ seen: 0, total: 74 });
    expect(unitProgress(content.units, index, all, new Set())).toEqual({ seen: 74, total: 74 });
    expect(generatedHunkCount(diff)).toBe(20);
  });

  it("rolls a group up: self-assessment, conflicts, risks, verdicts and progress", () => {
    const { content, index } = large();
    const shell = drillGroups(content).find((entry) => entry.group.groupId === "g3")!;
    const rollup = groupRollup(shell.units, index, new Set(), new Set(["g3.u2"]));
    expect(rollup.units).toBe(7);
    expect(rollup.levels).toMatchObject({ defect: 1, concern: 2, clean: 4, unassessed: 0 });
    expect(rollup.conflicts).toEqual({ open: 1, total: 1 });
    expect(rollup.verdicts).toEqual({ requestChanges: 1, needsDecision: 2 });
    expect(rollup.progress).toEqual({ seen: 1, total: 7 });
    expect(groupTone(rollup.levels)).toBe("defect");
    const rewrite = drillGroups(content).find((entry) => entry.group.groupId === "g4")!;
    expect(groupRollup(rewrite.units, index, new Set(), new Set()).risks).toEqual([{ kind: "breaking", count: 1 }]);
  });
});

describe("navigation (§18.13.5)", () => {
  it("「下一个」crosses into the next group and names it; the last unit has none; generated units are skipped", () => {
    const { content } = large();
    expect(adjacentUnit(content, "g4.u1", 1)).toEqual({ unit: expect.objectContaining({ unitId: "g4.u2" }) });
    const crossing = adjacentUnit(content, "g4.u8", 1)!;
    expect(crossing.unit.unitId).toBe("g5.u1");
    expect(crossing.entersGroup?.title).toBe("执行沙箱");
    expect(adjacentUnit(content, "g5.u1", -1)?.unit.unitId).toBe("g4.u8");
    const sequence = readingSequence(content);
    expect(sequence).toHaveLength(74);
    expect(adjacentUnit(content, sequence.at(-1)!.unitId, 1)).toBeNull();
    expect(adjacentUnit(content, "g1.u1", -1)).toBeNull();
  });

  it("keeps the reading order while a group is still a placeholder (!219 review)", () => {
    const content = view(
      [unit("g1.u1", "g1"), unit("g1.u2", "g1"), unit("g2.p1", "g2", { placeholder: true, synthetic: true })],
      [group("g1", ["g1.u1", "g1.u2"]), group("g2", ["g2.p1"], { status: "pending" })],
    );
    content.readingOrder = ["g1.u2", "g1.u1", "g2.p1"];
    expect(readingSequence(content).map((item) => item.unitId)).toEqual(["g1.u2", "g1.u1"]);
    expect(adjacentUnit(content, "g1.u2", 1)?.unit.unitId).toBe("g1.u1");
    expect(adjacentUnit(content, "g1.u1", 1)).toBeNull();
  });

  it("「开始阅读」opens the first unread unit; once all are done,「重新浏览」opens the first", () => {
    const { content, index } = large();
    const rewrite = drillGroups(content).find((entry) => entry.group.groupId === "g4")!;
    expect(firstUnreadUnit(rewrite.units, index, new Set(), new Set(["g4.u1"]))).toEqual({ unit: expect.objectContaining({ unitId: "g4.u2" }), allDone: false });
    const every = new Set(rewrite.units.map((item) => item.unitId));
    expect(firstUnreadUnit(rewrite.units, index, new Set(), every)).toEqual({ unit: expect.objectContaining({ unitId: "g4.u1" }), allDone: true });
  });

  it("the group page's neighbours and pager", () => {
    const { content } = large();
    const neighbours = groupNeighbours(content, "g4");
    expect(neighbours.upstream.map((item) => item.group.title).sort()).toEqual(["Shell 引用与转义", "命令解析器重写", "配置项与特性开关"].sort());
    expect(neighbours.downstream.map((item) => item.group.groupId)).toContain("g5");
    expect(adjacentGroup(content, "g4", 1)?.title).toBe("执行沙箱");
    expect(adjacentGroup(content, "g13", 1)).toBeNull(); // the generated group is not a page to page to
    expect(adjacentGroup(content, "g1", -1)).toBeNull();
  });

  it("`?group=` opens the group page; `?unit=` wins over it", () => {
    expect(resolveRoute(new URLSearchParams("group=g3"))).toEqual({ view: "group", groupId: "g3" });
    expect(resolveRoute(new URLSearchParams("group=g3&unit=g3.u1"))).toEqual({ view: "units", unitId: "g3.u1" });
    expect(groupSearch("g3", "guided")).toBe("?group=g3&depth=guided");
  });

  it("j / k step through units, except while typing", () => {
    expect(layoutShortcut({ key: "j" } as KeyboardEvent, false)).toBe("next-unit");
    expect(layoutShortcut({ key: "k" } as KeyboardEvent, false)).toBe("previous-unit");
    expect(layoutShortcut({ key: "j" } as KeyboardEvent, true)).toBeNull();
  });
});

describe("sidebar and pages (§18.13.3, §18.13.6)", () => {
  const sidebar = (expanded: string[], extra: Record<string, unknown> = {}) => {
    const { response, content, diff, index } = large();
    return render(createElement(ReviewSidebar, {
      view: response.view, content, diff, index, tab: "units", current: null, home: true, homeHref: "?", layout: "units",
      numbers: unitNumbers(content), selectedFileId: null, decided: new Set<string>(), viewed: new Set<string>(), depth: "explained",
      expanded: new Set(expanded), onToggleGroup: () => {}, ...extra,
    }));
  };

  it("lists the 14 groups collapsed: group rows, no unit rows", () => {
    const html = sidebar([]);
    expect(html.match(/class="rv-review-group[ "]/g)).toHaveLength(14);
    expect(html).not.toContain("rv-unit-link");
    expect(html).toContain("0 个单元已看完，共 74 个");
    // One progress segment per group with something to read.
    expect(html.match(/class="rv-progress-segment"/g)).toHaveLength(13);
    expect(html).toContain('href="/?group=g4&amp;depth=explained"');
  });

  it("an expanded group lists its units", () => {
    const html = sidebar(["g4"]);
    expect(html.match(/rv-unit-link/g)).toHaveLength(8);
    expect(html).toContain('aria-expanded="true"');
  });

  it("the group map lists every group, the generated one last and outside the progress", () => {
    const { content, index } = large();
    const html = render(createElement(GroupMap, { groups: drillGroups(content), state: { index, viewed: new Set(), decided: new Set() }, depth: "explained" }));
    expect(html.match(/role="row"/g)).toHaveLength(15);
    expect(html).toContain("生成 · 不计进度");
    expect(html.indexOf("生成文件")).toBeGreaterThan(html.indexOf("迁移脚本"));
  });

  it("a group still being organized links to its placeholder, and its page offers the raw diff (!219 review)", () => {
    const { response, index } = large();
    const content = structuredClone(response.content!);
    const pendingGroup = content.groups.find((item) => item.groupId === "g2")!;
    content.units = content.units.filter((item) => item.groupId !== "g2");
    content.units.push(unit("g2.p1", "g2", { placeholder: true, synthetic: true, hunkIds: [] }));
    pendingGroup.unitIds = ["g2.p1"];
    pendingGroup.status = "pending";
    content.readingOrder = content.units.map((item) => item.unitId);
    const state = { index, viewed: new Set<string>(), decided: new Set<string>() };
    const map = render(createElement(GroupMap, { groups: drillGroups(content), state, depth: "explained" }));
    expect(map).toContain('href="/?unit=g2.p1&amp;depth=explained"');
    expect(map).not.toContain('href="/?group=g2');
    const graph = render(createElement(GroupGraphView, { content, expanded: new Set(), depth: "explained", state, numbers: unitNumbers(content), onToggle: () => {} }));
    expect(graph).toContain('href="/?unit=g2.p1&amp;depth=explained"');
    const entry = drillGroups(content).find((item) => item.group.groupId === "g2")!;
    const page = render(createElement(GroupPage, { content, entry, state, depth: "explained", homeHref: "?", unitMap: null, unitGraph: null }));
    expect(page).toContain("这一组还在整理 · 查看原始 diff");
    expect(page).toContain('href="/?unit=g2.p1&amp;depth=explained"');
  });

  it("the group page: breadcrumb, rollup and「开始阅读」", () => {
    const { content, index } = large();
    const entry = drillGroups(content).find((item) => item.group.groupId === "g4")!;
    const html = render(createElement(GroupPage, { content, entry, state: { index, viewed: new Set(), decided: new Set() }, depth: "explained", homeHref: "?", unitMap: null, unitGraph: null }));
    expect(html).toContain("总览");
    expect(html).toContain("限定改写规则");
    expect(html).toContain("开始阅读");
    expect(html).toContain("已看完 0/8");
    expect(html).toContain("破坏性 ×1");
    expect(html).toContain("下一组");
  });
});
