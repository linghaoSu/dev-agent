import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { NormalizedReviewView, NormalizedUnit, ReviewGroup } from "../packages/shared/src/index.ts";
import { drillGroups, entryGroupIds } from "../apps/web/src/views/review/groups.ts";
import { indexReview } from "../apps/web/src/views/review/model.ts";
import { entryUnitIds, readingStep, readsOutsideIn, unitNumbers } from "../apps/web/src/views/review/readability.ts";
import { ChainBar, IslandsNotice } from "../apps/web/src/views/review/ReadabilityViews.tsx";
import { GroupGraphView, GroupPage } from "../apps/web/src/views/review/GroupViews.tsx";

/**
 * docs/design/review-view-design.md §18.15: an outside-in view says where the
 * reader comes from and goes next, marks entries, gives the unit's step on
 * its group's path and warns about a unit whose files fall apart; an older
 * view keeps the「上游 / 下游」wording.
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

function unit(unitId: string, groupId: string, extra: Partial<NormalizedUnit> = {}): NormalizedUnit {
  return {
    unitId, groupId, title: `标题 ${unitId}`, tier: "human", tierReason: "", hunkIds: [`${unitId}.h`], hunkCount: 1,
    narrative: { facts: [], briefed: [], explained: [], guided: [] }, keyLines: [], blastRadius: [], conflicts: [],
    suggestion: { verdict: "approve", items: [] },
    ...extra,
  } as NormalizedUnit;
}

function group(groupId: string, unitIds: string[]): ReviewGroup {
  return { groupId, title: `组 ${groupId}`, summary: "", unitIds, hunkCount: 0, status: "ok" };
}

/** g1: page → list → store; g2 is entered from the list (a cross-group call) and has its own entry. */
function view(outsideIn: boolean): NormalizedReviewView {
  const units = [
    unit("g1.u1", "g1"),
    unit("g1.u2", "g1", { dependsOn: ["g1.u1"] }),
    unit("g1.u3", "g1", { dependsOn: ["g1.u2"], islands: [["src/a/List.vue"], ["src/b/Filter.vue", "src/b/state.ts"]] }),
    unit("g2.u1", "g2", { dependsOn: ["g1.u2"] }),
    unit("g2.u2", "g2", { dependsOn: ["g2.u1"] }),
  ];
  return {
    schemaVersion: 1,
    batch: { title: "t", summary: "s" },
    groups: [group("g1", ["g1.u1", "g1.u2", "g1.u3"]), group("g2", ["g2.u1", "g2.u2"])],
    units,
    evidence: [],
    readingOrder: units.map((item) => item.unitId),
    ...(outsideIn ? { readingPath: { direction: "outside-in", source: "code-index", entries: ["g1.u1", "g2.u1"], reordered: 2 } } : {}),
  } as NormalizedReviewView;
}

describe("reading path helpers (§18.15)", () => {
  it("knows an outside-in view, its entries and each unit's step in its group", () => {
    const content = view(true);
    expect(readsOutsideIn(content)).toBe(true);
    expect([...entryUnitIds(content)]).toEqual(["g1.u1", "g2.u1"]);
    expect(readingStep(content.units[2]!, content)).toEqual({ step: 3, total: 3 });
    expect(readingStep(content.units[3]!, content)).toEqual({ step: 1, total: 2 });
    expect([...entryGroupIds(content)]).toEqual(["g1"]);
  });

  it("gives an older view no entries", () => {
    const content = view(false);
    expect(readsOutsideIn(content)).toBe(false);
    expect(entryUnitIds(content).size).toBe(0);
    expect(entryGroupIds(content).size).toBe(0);
  });
});

describe("the chain bar (§18.15)", () => {
  const numbers = unitNumbers(view(true));
  const bar = (content: NormalizedReviewView, unitId: string) =>
    render(createElement(ChainBar, { unit: content.units.find((item) => item.unitId === unitId), content, numbers, depth: "explained" }));

  it("says where the reader comes from and where to go next, with the step on the group's path", () => {
    const html = bar(view(true), "g1.u2");
    expect(html).toContain('aria-label="阅读路径"');
    expect(html).toMatch(/从.*标题 g1\.u1.*进入.*本单元.*接着看.*标题 g1\.u3.*标题 g2\.u1/);
    expect(html).toContain("阅读路径 2 / 3");
    expect(html).not.toContain("上游");
  });

  it("marks an entry unit", () => {
    const html = bar(view(true), "g1.u1");
    expect(html).toContain("rv-entry-tag");
    expect(html).toContain("阅读路径 1 / 3");
    expect(html).not.toContain("进入");
  });

  it("keeps the old wording for a view made before", () => {
    const html = bar(view(false), "g1.u2");
    expect(html).toContain("上游");
    expect(html).toContain("下游");
    expect(html).not.toContain("阅读路径");
    expect(html).not.toContain("rv-entry-tag");
  });
});

describe("the islands notice (§18.15 V22)", () => {
  it("lists each island's files by name, the full path on hover", () => {
    const html = render(createElement(IslandsNotice, { islands: view(true).units[2]!.islands, onOpenFile: () => undefined }));
    expect(html).toContain("这个单元里有 2 处文件在代码里没找到相互调用或引用");
    expect(html).toMatch(/List\.vue.*｜.*Filter\.vue.*·.*state\.ts/);
    expect(html).toContain('title="src/b/Filter.vue"');
    expect(html).toContain('aria-label="关闭提示"');
  });

  it("shows nothing for a single island", () => {
    expect(render(createElement(IslandsNotice, { islands: [["a.ts"]], onOpenFile: () => undefined }))).toBe("");
  });
});

describe("the group page and the group graph (§18.15)", () => {
  const diff = {
    baseSha: "b", startSha: "b", headSha: "h", truncated: false,
    files: [{
      fileId: "f1", oldPath: "src/a.ts", newPath: "src/a.ts", change: "modified", binary: false, generated: false, additions: 5, deletions: 0,
      hunks: ["g1.u1", "g1.u2", "g1.u3", "g2.u1", "g2.u2"].map((id, at) => ({
        hunkId: `${id}.h`, header: "", oldStart: at * 10 + 1, oldLines: 0, newStart: at * 10 + 1, newLines: 1,
        lines: [{ kind: "add", text: "x", newLine: at * 10 + 1 }],
      })),
    }],
  } as never;

  it("starts an untouched group from its entry, and labels where the group is entered from", () => {
    const content = view(true);
    const index = indexReview(diff, content);
    const entry = drillGroups(content).find((item) => item.group.groupId === "g2")!;
    const html = render(createElement(GroupPage, { content, entry, state: { index, viewed: new Set(), decided: new Set() }, depth: "explained", homeHref: "?", unitMap: null, unitGraph: null }));
    expect(html).toContain("从入口开始：4 标题 g2.u1");
    expect(html).toContain("从这些组进入");
    expect(html).toContain("箭头从入口指向它调用的单元");
  });

  it("keeps「开始阅读」and the old labels for an older view", () => {
    const content = view(false);
    const index = indexReview(diff, content);
    const entry = drillGroups(content).find((item) => item.group.groupId === "g2")!;
    const html = render(createElement(GroupPage, { content, entry, state: { index, viewed: new Set(), decided: new Set() }, depth: "explained", homeHref: "?", unitMap: null, unitGraph: null }));
    expect(html).toContain("开始阅读");
    expect(html).toContain("本组依赖");
  });

  it("tags the entry group and explains the arrows from caller to callee", () => {
    const content = view(true);
    const index = indexReview(diff, content);
    const html = render(createElement(GroupGraphView, {
      content, expanded: new Set(), onToggle: () => undefined, depth: "explained",
      state: { index, viewed: new Set(), decided: new Set() }, numbers: unitNumbers(content),
    }));
    expect(html).toContain("入口组：从这一组开始读");
    expect(html).toContain("箭头从调用方指向被调用方");
  });
});
