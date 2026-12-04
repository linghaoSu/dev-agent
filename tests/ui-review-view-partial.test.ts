import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { NormalizedUnit, ReviewGroup, ReviewViewProgress, ReviewViewResponse } from "../packages/shared/src/index.ts";

import { decisionProgress, indexReview, reviewableUnits, initialDrafts, resolveUnit, unitEyebrow, type AdoptDraft } from "../apps/web/src/views/review/model.ts";
import { groupEntries, hunkOwnerLabel } from "../apps/web/src/views/review/navigation.ts";
import {
  groupIdOfUnitId,
  isPartial,
  mergeAdoptDrafts,
  partialBanner,
  pendingGroupLabel,
  placeholderDiffSearch,
  realUnits,
  resolveUnitRoute,
} from "../apps/web/src/views/review/partial.ts";

/** §13 multi-group sample: g1 (g1.u1 human, g1.u2 agentic), g2 (g2.u1 suggested, g2.u2 agentic), g3「生成文件」. */
function sample(): ReviewViewResponse {
  return JSON.parse(
    readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view-multi-group.json", import.meta.url), "utf8"),
  ) as ReviewViewResponse;
}

function placeholderOf(group: ReviewGroup, hunkIds: string[]): NormalizedUnit {
  const said = [{ text: "整理中" }];
  return {
    unitId: `${group.groupId}.p1`,
    title: `整理中：${group.title}`,
    tier: "human",
    tierReason: "这一组还在整理中。",
    hunkIds,
    hunkCount: hunkIds.length,
    groupId: group.groupId,
    synthetic: true,
    placeholder: true,
    narrative: { facts: said, briefed: said, explained: said, guided: said },
    keyLines: [],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: "needs_decision", items: [], findingIndexes: [] },
  };
}

const PROGRESS: ReviewViewProgress = {
  phase: "units",
  groupsDone: 1,
  groupsTotal: 2,
  groups: [
    { groupId: "g1", title: "目录服务端", status: "done" },
    { groupId: "g2", title: "目录界面", status: "running" },
  ],
};

/** g1 done, g2 still being organized: its units become one placeholder `g2.p1`. */
function partial(): ReviewViewResponse {
  const response = sample();
  const content = response.content!;
  const g2 = content.groups.find((group) => group.groupId === "g2")!;
  const hunkIds = content.units.filter((unit) => unit.groupId === "g2").flatMap((unit) => unit.hunkIds);
  const placeholder = placeholderOf(g2, hunkIds);
  content.units = [...content.units.filter((unit) => unit.groupId !== "g2"), placeholder];
  content.groups = content.groups.map((group) => (group.groupId === "g2" ? { ...group, unitIds: [placeholder.unitId], status: "pending" as const } : group));
  response.view = { ...response.view, status: "GENERATING", readyAt: null, stats: null, progress: PROGRESS };
  return response;
}

describe("§17.1 partial content: detection and banner", () => {
  it("is partial only while GENERATING with content, a diff and one organized unit", () => {
    expect(isPartial(partial())).toBe(true);
    expect(isPartial(sample())).toBe(false);
    const { content: _content, ...withoutContent } = partial();
    expect(isPartial(withoutContent as ReviewViewResponse)).toBe(false);
    const { diff: _diff, ...withoutDiff } = partial();
    expect(isPartial(withoutDiff as ReviewViewResponse)).toBe(false);
    const onlyPlaceholders = partial();
    onlyPlaceholders.content!.units = onlyPlaceholders.content!.units.filter((unit) => unit.placeholder);
    expect(isPartial(onlyPlaceholders)).toBe(false);
    const closed = partial();
    closed.view.status = "CLOSED";
    expect(isPartial(closed)).toBe(false);
  });

  it("says「整理中 · 已完成 n/m 组」from the progress, in any finish order", () => {
    expect(partialBanner(partial())).toEqual({ title: "整理中 · 已完成 1/2 组", done: 1, total: 2, percent: 50 });
    const response = partial();
    response.view.progress = { phase: "units", groupsDone: 3, groupsTotal: 8 };
    expect(partialBanner(response)).toMatchObject({ title: "整理中 · 已完成 3/8 组", percent: 38 });
    expect(partialBanner(sample())).toBeNull();
  });

  it("falls back to the content's planned groups without a progress row", () => {
    const response = partial();
    response.view.progress = null;
    // g3「生成文件」is synthetic and not planned.
    expect(partialBanner(response)).toMatchObject({ title: "整理中 · 已完成 1/2 组", done: 1, total: 2 });
  });
});

describe("§17.1 pending group labels", () => {
  it("reads running as「整理中」, pending as「等待中」, unknown as「整理中」", () => {
    expect(pendingGroupLabel("g2", PROGRESS, true)).toBe("整理中");
    expect(pendingGroupLabel("g2", { ...PROGRESS, groups: [{ groupId: "g2", title: "目录界面", status: "pending" }] }, true)).toBe("等待中");
    expect(pendingGroupLabel("g9", PROGRESS, true)).toBe("整理中");
    expect(pendingGroupLabel("g2", null, true)).toBe("整理中");
  });

  it("says「未完成」once the view stopped generating", () => {
    expect(pendingGroupLabel("g2", PROGRESS, false)).toBe("未完成");
  });
});

describe("§17.1 placeholders never count as units to decide", () => {
  const response = partial();
  const content = response.content!;
  const index = indexReview(response.diff!, content);

  it("leaves placeholders out of decision progress, tiers, eyebrows and the unit count", () => {
    // §18.12.5: every non-generated unit counts (g1.u2 is clean), placeholders and generated files never.
    expect(decisionProgress(content.units, ["g2.p1"])).toEqual({ decided: 0, total: 2 });
    expect(decisionProgress(content.units, ["g1.u1"])).toEqual({ decided: 1, total: 2 });
    expect(reviewableUnits(content.units).map((unit) => unit.unitId)).toEqual(["g1.u1", "g1.u2"]);
    expect(unitEyebrow(content.units.find((unit) => unit.unitId === "g1.u1")!, content.units)).toBe("审阅 · 1 / 2");
    expect(realUnits(content.units).map((unit) => unit.unitId)).toEqual(["g1.u1", "g1.u2", "g3.u1"]);
  });

  it("marks the pending group with its placeholder and does not ask for a decision on it", () => {
    const entries = groupEntries(content, index, new Set(), new Set());
    const g2 = entries.find((entry) => entry.group.groupId === "g2")!;
    expect(g2.placeholder?.unitId).toBe("g2.p1");
    expect(g2.pending).toBe(0);
    expect(entries.find((entry) => entry.group.groupId === "g1")).toMatchObject({ pending: 2 });
    expect(entries.find((entry) => entry.group.groupId === "g1")!.placeholder).toBeUndefined();
  });

  it("labels placeholder-owned hunks in the file view after the group", () => {
    const owner = index.unitByHunkId.get("f5.h1")!;
    expect(owner.unitId).toBe("g2.p1");
    expect(hunkOwnerLabel(owner, content, true)).toBe("整理中 · 目录界面");
    expect(hunkOwnerLabel(owner, content, false)).toBe("未完成 · 目录界面");
    expect(hunkOwnerLabel(owner)).toBe("未完成 · 目录界面");
    expect(hunkOwnerLabel(index.unitByHunkId.get("f3.h1")!, content, true)).toMatch(/^单元 g1\.u1 · /);
  });
});

describe("§17.1 unit routes over partial content", () => {
  const response = partial();
  const content = response.content!;
  const index = indexReview(response.diff!, content);

  it("lands on a real unit, or on a placeholder's group page", () => {
    expect(resolveUnitRoute(content, "g1.u2")).toMatchObject({ kind: "unit", redirect: false, unit: { unitId: "g1.u2" } });
    const route = resolveUnitRoute(content, "g2.p1");
    expect(route).toMatchObject({ kind: "placeholder", redirect: false, unit: { unitId: "g2.p1" }, group: { groupId: "g2", title: "目录界面" } });
  });

  it("never defaults to a placeholder while a real unit exists", () => {
    expect(resolveUnit(content.units, null)?.unitId).toBe("g1.u1");
    expect(resolveUnitRoute(content, null)).toMatchObject({ kind: "unit", redirect: false, unit: { unitId: "g1.u1" } });
    expect(resolveUnitRoute(content, "nope")).toMatchObject({ kind: "unit", redirect: false, unit: { unitId: "g1.u1" } });
  });

  it("moves a stale placeholder id to the group's first unit once the group is done", () => {
    const ready = sample().content!;
    expect(resolveUnitRoute(ready, "g2.p1")).toMatchObject({ kind: "unit", redirect: true, unit: { unitId: "g2.u1" } });
    // A unit id from an older refresh that the group no longer has.
    expect(resolveUnitRoute(ready, "g2.u9")).toMatchObject({ kind: "unit", redirect: true, unit: { unitId: "g2.u1" } });
    expect(groupIdOfUnitId("g12.p1")).toBe("g12");
  });

  it("shows a placeholder when nothing else is left (a view closed before any group finished)", () => {
    const empty = { ...content, units: content.units.filter((unit) => unit.placeholder) };
    expect(resolveUnitRoute(empty, null)).toMatchObject({ kind: "placeholder", unit: { unitId: "g2.p1" } });
  });

  it("links the placeholder page to its first hunk in the file view", () => {
    expect(placeholderDiffSearch(content.units.find((unit) => unit.unitId === "g2.p1")!, index)).toBe("?view=files&file=f5&hunk=f5.h1");
  });
});

describe("§17.1 refreshes keep what the reader did", () => {
  it("adds the adopt items of newly organized units and keeps edited ones", () => {
    const ready = sample().content!.units;
    const before = initialDrafts(partial().content!.units);
    const edited: AdoptDraft[] = before.map((draft) => ({ ...draft, text: "改过", selected: false }));
    const fresh = initialDrafts(ready);
    const merged = mergeAdoptDrafts(edited, fresh);
    expect(merged.map((draft) => draft.itemId)).toEqual(fresh.map((draft) => draft.itemId));
    for (const draft of edited) expect(merged).toContain(draft);
    expect(merged.length).toBeGreaterThan(edited.length);
  });

  it("returns the same array when a refresh changed nothing", () => {
    const drafts = initialDrafts(sample().content!.units);
    expect(mergeAdoptDrafts(drafts, initialDrafts(sample().content!.units))).toBe(drafts);
  });
});
