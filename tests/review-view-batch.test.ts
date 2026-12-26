import { describe, expect, it } from "vitest";

import type { DiffFile, DiffSnapshot, NormalizedReviewView, NormalizedUnit } from "../packages/shared/src/index.ts";

import {
  groupDiffOf,
  existingGroupId,
  mergeReviewViewGroups,
  namespaceNewGroup,
  needsBatching,
  planManifestOf,
  planReviewViewGroups,
  reviewViewPlanTextOf,
  type ReviewViewPlan,
} from "../apps/server/src/modules/review-view/batch.ts";

/** review-view-design §13.1 (budget), §13.2 (planning, V11, merge). */

interface FileSpec {
  path: string;
  /** Changed lines of each hunk. */
  hunks: number[];
  generated?: boolean;
}

/** A snapshot whose hunks hold only added lines, `n` per hunk, on consecutive new lines. */
function diffOf(specs: FileSpec[]): DiffSnapshot {
  const files: DiffFile[] = specs.map((spec, fileIndex) => {
    let next = 1;
    const hunks = spec.hunks.map((count, hunkIndex) => {
      const start = next;
      next += count + 10;
      return {
        hunkId: `f${fileIndex + 1}.h${hunkIndex + 1}`,
        oldStart: start,
        oldLines: 0,
        newStart: start,
        newLines: count,
        header: "",
        lines: Array.from({ length: count }, (_, line) => ({ kind: "add" as const, newLine: start + line, text: `line ${start + line}` })),
      };
    });
    const additions = spec.hunks.reduce((sum, count) => sum + count, 0);
    return {
      fileId: `f${fileIndex + 1}`,
      oldPath: spec.path,
      newPath: spec.path,
      change: "modified",
      binary: false,
      generated: spec.generated ?? false,
      additions,
      deletions: 0,
      hunks,
      truncated: false,
      oldLineCount: 100,
      newLineCount: 100 + additions,
    };
  });
  return { baseSha: "base", startSha: "base", headSha: "head", files, truncated: false };
}

const budget = { maxChangedLines: 100, maxFiles: 3 };

const diff = diffOf([
  { path: "apps/server/a.ts", hunks: [10, 10] }, // f1
  { path: "apps/server/b.ts", hunks: [20] }, // f2
  { path: "apps/web/c.tsx", hunks: [30] }, // f3
  { path: "apps/web/d.tsx", hunks: [5] }, // f4
  { path: "pnpm-lock.yaml", hunks: [500], generated: true }, // f5
  { path: "README.md", hunks: [2] }, // f6
]);

describe("needsBatching (§13.1)", () => {
  it("counts only the non-generated part against the budget", () => {
    expect(needsBatching(diff, { maxChangedLines: 77, maxFiles: 5 })).toBe(false);
    expect(needsBatching(diff, { maxChangedLines: 76, maxFiles: 5 })).toBe(true);
    expect(needsBatching(diff, { maxChangedLines: 1000, maxFiles: 4 })).toBe(true);
  });

  it("plan-manifest.json carries structure but no line text and no generated file", () => {
    const manifest = planManifestOf(diff, {
      findings: [{ index: 0, title: "重试没有上限", category: "issue", severity: "high", body: "secret body", location: { path: "apps/server/a.ts", line: 3 } } as never],
      issues: [{ iid: 12, title: "重试" }],
    }, budget);
    expect(manifest.files.map((file) => file.fileId)).toEqual(["f1", "f2", "f3", "f4", "f6"]);
    expect(manifest.files[0]!.hunks[0]).toEqual({ hunkId: "f1.h1", oldStart: 1, oldLines: 0, newStart: 1, newLines: 10, header: "", changedLines: 10 });
    expect(JSON.stringify(manifest)).not.toContain("line 1");
    expect(manifest.findings).toEqual([{ index: 0, title: "重试没有上限", category: "issue", severity: "high", path: "apps/server/a.ts", line: 3 }]);
    expect(manifest.budget).toEqual({ changedLines: 100, files: 3 });
    expect(manifest.totals).toEqual({ changedLines: 77, files: 5, hunks: 6 });
  });
});

describe("planReviewViewGroups (V11)", () => {
  const answer = (value: unknown) => `计划如下：\n${JSON.stringify(value)}`;

  it("takes whole files by fileIds and single hunks by hunkIds, in diff order", () => {
    const plan = planReviewViewGroups(answer({
      batch: { title: "服务端与前端", summary: "两部分" },
      groups: [
        { groupId: "a", title: "服务端", summary: "s", fileIds: ["f2"], hunkIds: ["f1.h2", "f1.h1"] },
        { groupId: "b", title: "前端", summary: "w", fileIds: ["f3", "f4", "f6"] },
      ],
    }), diff, budget);
    expect(plan.fallbackReason).toBeUndefined();
    expect(plan.batch).toEqual({ title: "服务端与前端", summary: "两部分" });
    expect(plan.groups).toEqual([
      { title: "服务端", summary: "s", hunkIds: ["f1.h1", "f1.h2", "f2.h1"], planId: "a" },
      { title: "前端", summary: "w", hunkIds: ["f3.h1", "f4.h1", "f6.h1"], planId: "b" },
    ]);
    expect(plan.repairs).toEqual([]);
  });

  it("drops unknown, generated and repeated hunks, removes empty groups, and files the rest by directory", () => {
    const plan = planReviewViewGroups(answer({
      groups: [
        { title: "服务端", fileIds: ["f1", "f9"], hunkIds: ["f2.h1", "f5.h1", "f1.h1"] },
        { title: "重复", hunkIds: ["f1.h1"] },
        { title: "锁文件", fileIds: ["f5"] },
      ],
    }), diff, budget);
    expect(plan.groups.map((group) => [group.title, group.hunkIds, group.synthetic ?? false])).toEqual([
      ["服务端", ["f1.h1", "f1.h2", "f2.h1"], false],
      ["其他改动：apps/", ["f3.h1", "f4.h1"], true],
      ["其他改动：根目录", ["f6.h1"], true],
    ]);
    expect(plan.repairs.map((issue) => issue.rule)).toEqual([
      "V11.unknown_file",
      "V11.generated_hunk",
      "V11.duplicate_hunk",
      "V11.empty_group",
      "V11.generated_file",
      "V11.empty_group",
      "V11.unassigned",
    ]);
    expect(plan.repairs.find((issue) => issue.rule === "V11.duplicate_hunk")).toMatchObject({ path: "groups[1]" });
  });

  it("names a single leftover group plainly 「其他改动」", () => {
    const plan = planReviewViewGroups(answer({ groups: [{ title: "大部分", fileIds: ["f1", "f2", "f6"] }] }), diff, budget);
    expect(plan.groups.at(-1)).toMatchObject({ title: "其他改动", hunkIds: ["f3.h1", "f4.h1"], synthetic: true });
  });

  it("cuts a group over the budget in file order and marks the later parts 「（续）」", () => {
    const plan = planReviewViewGroups(answer({
      groups: [{ title: "全部改动", summary: "所有", fileIds: ["f1", "f2", "f3", "f4", "f6"] }],
    }), diffOf([
      { path: "a/1.ts", hunks: [60] },
      { path: "a/2.ts", hunks: [50] },
      { path: "a/3.ts", hunks: [40, 40] },
      { path: "a/4.ts", hunks: [150] },
      { path: "a/5.ts", hunks: [1] },
      { path: "a/6.ts", hunks: [1] },
    ]), budget);
    expect(plan.groups.map((group) => [group.title, group.hunkIds])).toEqual([
      ["全部改动", ["f1.h1"]],
      ["全部改动（续）", ["f2.h1", "f3.h1"]],
      ["全部改动（续 2）", ["f3.h2"]],
      // One hunk alone over the budget still forms a group.
      ["全部改动（续 3）", ["f4.h1"]],
      ["全部改动（续 4）", ["f6.h1"]],
      ["其他改动", ["f5.h1"]],
    ]);
    expect(plan.repairs.map((issue) => issue.rule)).toContain("V11.split");
  });

  it("splits on the file budget too", () => {
    const plan = planReviewViewGroups(answer({ groups: [{ title: "全部", fileIds: ["f1", "f2", "f3", "f4", "f6"] }] }), diff, budget);
    expect(plan.groups.map((group) => group.hunkIds)).toEqual([["f1.h1", "f1.h2", "f2.h1", "f3.h1"], ["f4.h1", "f6.h1"]]);
  });

  it("falls back to top-level directories when the answer cannot be read or the round failed", () => {
    for (const plan of [
      planReviewViewGroups("我没法分组", diff, budget),
      planReviewViewGroups(answer({ groups: "all" }), diff, budget),
      planReviewViewGroups(answer({ groups: [{ title: "空", hunkIds: ["f99.h1"] }] }), diff, budget),
      planReviewViewGroups(undefined, diff, budget, "Runner exited with code 1"),
    ]) {
      expect(plan.fallbackReason).toBeDefined();
      expect(plan.groups.map((group) => [group.title, group.hunkIds, group.synthetic])).toEqual([
        ["apps/", ["f1.h1", "f1.h2", "f2.h1", "f3.h1"], true],
        ["apps/（续）", ["f4.h1"], true],
        ["根目录", ["f6.h1"], true],
      ]);
      expect(plan.repairs[0]).toMatchObject({ rule: "V11.plan_failed", path: "" });
    }
    expect(planReviewViewGroups(undefined, diff, budget, "Runner exited with code 1").repairs[0]!.message).toContain("Runner exited with code 1");
  });

  it("finds the plan object after a prose preface, not a nested object", () => {
    expect(reviewViewPlanTextOf('说明 {"x":1}\n{"groups":[{"title":"a","fileIds":["f1"]}]}')).toBe('{"groups":[{"title":"a","fileIds":["f1"]}]}');
    expect(reviewViewPlanTextOf("no json")).toBeUndefined();
  });
});

describe("groupDiffOf", () => {
  it("keeps only the group's hunks and drops files left empty", () => {
    const scoped = groupDiffOf(diff, ["f1.h2", "f3.h1"]);
    expect(scoped.files.map((file) => [file.fileId, file.hunks.map((hunk) => hunk.hunkId)])).toEqual([["f1", ["f1.h2"]], ["f3", ["f3.h1"]]]);
    expect(scoped.headSha).toBe("head");
  });
});

describe("mergeReviewViewGroups (§13.2 merge)", () => {
  function unit(unitId: string, hunkIds: string[], extra: Partial<NormalizedUnit> = {}): NormalizedUnit {
    return {
      unitId,
      title: `单元 ${unitId}`,
      tier: "human",
      tierReason: "",
      selfAssessment: { level: "concern", reason: "需要看一下", evidenceIds: ["e1"] },
      hunkIds,
      hunkCount: hunkIds.length,
      groupId: "g1",
      narrative: {
        facts: [{ text: "事实", evidenceId: "e1" }],
        briefed: [{ text: "简述" }],
        explained: [{ text: "解释", evidenceId: "e2" }],
        guided: [{ text: "引导" }],
      },
      keyLines: [],
      criteria: { source: { kind: "issue", iid: 1, title: "t" }, items: [{ text: "验收", status: "done", detail: "d", evidenceIds: ["e1"] }] },
      blastRadius: [{ title: "影响", detail: "d", level: "warn", evidenceIds: ["e2"] }],
      conflicts: [{
        conflictId: "c1",
        title: "冲突",
        anchor: { path: "apps/server/a.ts", line: 1 },
        sides: [{ label: "a", statement: "s", evidenceId: "e1" }, { label: "b", statement: "s", evidenceId: "e2" }],
        current: 0,
        note: "",
      }],
      suggestion: { verdict: "request_changes", items: [{ itemId: `${unitId}.s1`, text: "改", evidenceIds: ["e1"], findingIndexes: [0] }], findingIndexes: [0] },
      ...extra,
    };
  }
  const groupView = (units: NormalizedUnit[]): NormalizedReviewView => ({
    schemaVersion: 1,
    batch: { title: "组标题", summary: "组摘要" },
    groups: [],
    units,
    evidence: [
      { id: "e1", kind: "source", label: "源码", path: "apps/server/a.ts", startLine: 1, verification: "verified", anchor: { hunkId: "f1.h1", newLine: 1 } },
      { id: "e2", kind: "gap", label: "缺口", description: "没有测试", verification: "not_applicable" },
    ],
  });
  const plan: ReviewViewPlan = {
    groups: [
      { title: "服务端", summary: "服务端改动", hunkIds: ["f1.h1", "f1.h2", "f2.h1"] },
      { title: "前端", summary: "", hunkIds: ["f3.h1", "f4.h1"] },
      { title: "其他改动", summary: "兜底", hunkIds: ["f6.h1"], synthetic: true },
    ],
    repairs: [{ rule: "V11.unassigned", path: "groups", message: "m" }],
    warnings: [],
  };
  const ok = (units: NormalizedUnit[], repairs = 0) => ({
    status: "READY" as const,
    content: groupView(units),
    validation: { fatal: [], repairs: Array.from({ length: repairs }, () => ({ rule: "V7.anchor", path: "units[0].keyLines[0]", message: "m" })), warnings: [] },
  });

  it("§18.13.2 keeps each group's dependsOn by plan id; a split group's pieces share it, and the merge resolves final ids", () => {
    const answer = (value: unknown) => JSON.stringify(value);
    const plan = planReviewViewGroups(answer({
      groups: [
        { groupId: "cfg", title: "配置", fileIds: ["f2"] },
        { title: "服务端", fileIds: ["f1"], dependsOn: ["cfg", "gone", "g2"] },
        { groupId: "web", title: "前端", fileIds: ["f3", "f4", "f6"], dependsOn: ["cfg", "g2"] },
      ],
    }), diff, budget);
    expect(plan.groups.map((group) => [group.title, group.planId, group.dependsOn])).toEqual([
      ["配置", "cfg", undefined],
      ["服务端", "g2", ["cfg", "gone", "g2"]],
      ["前端", "web", ["cfg", "g2"]],
    ]);
    const empty = (groupIndex: number) => ({ status: "READY" as const, content: groupView([unit(`u${groupIndex}`, plan.groups[groupIndex]!.hunkIds)]), validation: { fatal: [], repairs: [], warnings: [] } });
    // The front end was split in two by the budget: both pieces depend on the config group, and on 服务端.
    const outcomes = [
      { group: plan.groups[0]!, result: empty(0) },
      { group: plan.groups[1]!, result: empty(1) },
      { group: { ...plan.groups[2]!, hunkIds: ["f3.h1"] }, result: { ...empty(2), content: groupView([unit("u1", ["f3.h1"])]) } },
      { group: { ...plan.groups[2]!, title: "前端（续）", hunkIds: ["f4.h1", "f6.h1"] }, result: { ...empty(2), content: groupView([unit("u1", ["f4.h1", "f6.h1"])]) } },
    ];
    const merged = mergeReviewViewGroups({ diff, plan, batch: { title: "t", summary: "s" }, outcomes });
    expect(merged.content!.groups.map((group) => [group.groupId, group.dependsOn])).toEqual([
      ["g1", undefined],
      // Unknown ids and itself are dropped.
      ["g2", ["g1"]],
      ["g3", ["g1", "g2"]],
      ["g4", ["g1", "g2"]],
      ["g5", undefined],
    ]);
  });

  it("§18.13.2 an incremental view: new groups may depend on carried ones (existing.<id>), their own ids are kept apart (!220 review)", () => {
    // The carried groups' plan ids are their baseline ids (g1, g2); the small plan numbers its own groups from g1 again.
    const carried = [
      { title: "配置", summary: "", hunkIds: ["f2.h1"], planId: "g1" },
      { title: "服务端", summary: "", hunkIds: ["f1.h1", "f1.h2"], planId: "g2", dependsOn: ["g1"] },
    ];
    const fresh = namespaceNewGroup({ title: "前端", summary: "", hunkIds: ["f3.h1", "f4.h1", "f6.h1"], planId: "g1", dependsOn: ["existing.g1", "g1", "g2"] });
    expect(fresh).toMatchObject({ planId: "new.g1", dependsOn: ["g1", "new.g1", "new.g2"] });
    expect(existingGroupId("g2")).toBe("existing.g2");
    const view = (units: NormalizedUnit[]) => ({ status: "READY" as const, content: groupView(units), validation: { fatal: [], repairs: [], warnings: [] } });
    const merged = mergeReviewViewGroups({
      diff,
      plan: { groups: [], repairs: [], warnings: [] },
      batch: { title: "t", summary: "s" },
      outcomes: [
        { group: carried[0]!, result: view([unit("u1", ["f2.h1"])]) },
        { group: carried[1]!, result: view([unit("u1", ["f1.h1", "f1.h2"])]) },
        { group: fresh, result: view([unit("u1", ["f3.h1", "f4.h1", "f6.h1"])]) },
      ],
    });
    // The new front-end group depends on the carried config group; its self-reference and the unknown new.g2 are dropped.
    expect(merged.content!.groups.slice(0, 3).map((group) => [group.title, group.dependsOn])).toEqual([
      ["配置", undefined],
      ["服务端", ["g1"]],
      ["前端", ["g1"]],
    ]);
  });

  it("prefixes every id and every reference with the group, and the report paths with groups[n]", () => {
    const result = mergeReviewViewGroups({
      diff,
      plan,
      batch: { title: "整体", summary: "整体摘要" },
      outcomes: [
        { group: plan.groups[0]!, result: ok([unit("u1", ["f1.h1", "f1.h2"]), unit("u2", ["f2.h1"])], 1) },
        { group: plan.groups[1]!, result: ok([unit("u1", ["f3.h1", "f4.h1"])]) },
        { group: plan.groups[2]!, result: ok([unit("u1", ["f6.h1"])]) },
      ],
    });
    expect(result.status).toBe("READY");
    const content = result.content!;
    expect(content.batch).toEqual({ title: "整体", summary: "整体摘要" });
    expect(content.groups).toEqual([
      { groupId: "g1", title: "服务端", summary: "服务端改动", unitIds: ["g1.u1", "g1.u2"], hunkCount: 3, status: "ok" },
      // An empty planned summary falls back to the group round's batch summary.
      { groupId: "g2", title: "前端", summary: "组摘要", unitIds: ["g2.u1"], hunkCount: 2, status: "ok" },
      { groupId: "g3", title: "其他改动", summary: "兜底", unitIds: ["g3.u1"], hunkCount: 1, status: "ok", synthetic: true },
      { groupId: "g4", title: "生成文件", summary: "服务端判定为生成文件的改动，不交给 agent 整理。", unitIds: ["g4.u1"], hunkCount: 1, status: "ok", synthetic: true },
    ]);
    const g2 = content.units.find((candidate) => candidate.unitId === "g2.u1")!;
    expect(g2.groupId).toBe("g2");
    expect(g2.narrative.facts[0]!.evidenceId).toBe("g2.e1");
    expect(g2.narrative.explained[0]!.evidenceId).toBe("g2.e2");
    expect(g2.criteria!.items[0]!.evidenceIds).toEqual(["g2.e1"]);
    expect(g2.blastRadius[0]!.evidenceIds).toEqual(["g2.e2"]);
    expect(g2.conflicts[0]!.conflictId).toBe("g2.c1");
    expect(g2.conflicts[0]!.sides.map((side) => side.evidenceId)).toEqual(["g2.e1", "g2.e2"]);
    expect(g2.suggestion.items[0]).toMatchObject({ itemId: "g2.u1.s1", evidenceIds: ["g2.e1"], findingIndexes: [0] });
    expect(g2.selfAssessment!.evidenceIds).toEqual(["g2.e1"]);
    // Every reference resolves; anchors keep their (global) hunk ids.
    const evidenceIds = new Set(content.evidence.map((item) => item.id));
    expect(evidenceIds).toEqual(new Set(["g1.e1", "g1.e2", "g2.e1", "g2.e2", "g3.e1", "g3.e2"]));
    for (const candidate of content.units.filter((item) => !item.synthetic)) {
      for (const id of [
        ...candidate.narrative.facts.map((segment) => segment.evidenceId),
        ...candidate.suggestion.items.flatMap((item) => item.evidenceIds),
        ...candidate.conflicts.flatMap((conflict) => conflict.sides.map((side) => side.evidenceId)),
      ]) {
        if (id) expect(evidenceIds.has(id)).toBe(true);
      }
    }
    expect(content.evidence.find((item) => item.id === "g1.e1")!.anchor).toEqual({ hunkId: "f1.h1", newLine: 1 });
    const generated = content.units.at(-1)!;
    expect(generated).toMatchObject({ unitId: "g4.u1", groupId: "g4", title: "生成文件", tier: "static", synthetic: true, hunkIds: ["f5.h1"] });
    expect(result.validation.repairs.map((issue) => issue.path)).toEqual(["plan.groups", "groups[0].units[0].keyLines[0]"]);
  });

  it("covers a failed group with a synthetic 「未整理」 unit and keeps the view READY", () => {
    const result = mergeReviewViewGroups({
      diff,
      plan,
      batch: { title: "整体", summary: "s" },
      outcomes: [
        { group: plan.groups[0]!, result: ok([unit("u1", ["f1.h1", "f1.h2", "f2.h1"])]) },
        {
          group: plan.groups[1]!,
          result: { status: "FAILED", validation: { fatal: [{ rule: "V2.fatal", path: "units", message: "agent 没有归类 35 / 35 行变更" }], repairs: [], warnings: [] } },
        },
        { group: plan.groups[2]!, failure: "Runner exited with code 1" },
      ],
    });
    expect(result.status).toBe("READY");
    expect(result.validation.fatal).toEqual([]);
    expect(result.content!.groups.map((group) => [group.groupId, group.status, group.unitIds])).toEqual([
      ["g1", "ok", ["g1.u1"]],
      ["g2", "failed", ["g2.u1"]],
      ["g3", "failed", ["g3.u1"]],
      ["g4", "ok", ["g4.u1"]],
    ]);
    const failed = result.content!.units.find((candidate) => candidate.unitId === "g2.u1")!;
    expect(failed).toMatchObject({ title: "未整理：前端", tier: "human", synthetic: true, hunkIds: ["f3.h1", "f4.h1"], groupId: "g2" });
    expect(failed.suggestion.verdict).toBe("needs_decision");
    expect(failed.narrative.facts[0]!.text).toContain("agent 没有归类 35 / 35 行变更");
    expect(result.validation.repairs.filter((issue) => issue.rule === "V11.group_failed").map((issue) => issue.path)).toEqual(["groups[1]", "groups[2]"]);
    expect(result.validation.warnings).toEqual([{ rule: "V2.fatal", path: "groups[1].units", message: "agent 没有归类 35 / 35 行变更" }]);
  });

  it("explains an incremental group whose carried units failed and that ran no round (§16.3)", () => {
    const result = mergeReviewViewGroups({
      diff,
      plan,
      batch: { title: "整体", summary: "s" },
      outcomes: [
        { group: plan.groups[0]!, result: ok([unit("u1", ["f1.h1", "f1.h2", "f2.h1"])]) },
        {
          group: plan.groups[1]!,
          carried: { status: "FAILED", validation: { fatal: [{ rule: "V1.schema", path: "units", message: "字段类型不符合" }], repairs: [], warnings: [] } },
          roundHunkIds: [],
        },
        { group: plan.groups[2]!, result: ok([unit("u1", ["f6.h1"])]) },
      ],
    });
    expect(result.status).toBe("READY");
    const failed = result.content!.units.find((candidate) => candidate.unitId === "g2.u1")!;
    expect(failed).toMatchObject({ synthetic: true, hunkIds: ["f3.h1", "f4.h1"] });
    expect(failed.narrative.facts[0]!.text).toContain("沿用的单元未通过校验：字段类型不符合");
    expect(result.content!.groups[1]).toMatchObject({ status: "failed" });
    // The carried part's fatal issue is recorded once.
    expect(result.validation.warnings).toEqual([{ rule: "V1.schema", path: "groups[1].carried.units", message: "字段类型不符合" }]);
  });

  it("fails the view only when every group failed", () => {
    const result = mergeReviewViewGroups({
      diff,
      plan,
      batch: { title: "整体", summary: "s" },
      outcomes: plan.groups.map((group) => ({ group, failure: "Runner exited with code 1" })),
    });
    expect(result.status).toBe("FAILED");
    expect(result.content).toBeUndefined();
    expect(result.validation.fatal).toEqual([{ rule: "V11.all_groups_failed", path: "groups", message: "全部 3 组都整理失败，视图失败。" }]);
  });

  it("keeps actionable model advice in a failed view without copying other group messages", () => {
    const hint = "项目配置的模型不可用。请在项目设置中选择可用的模型，再重新生成审查视图。";
    const result = mergeReviewViewGroups({
      diff, plan, batch: { title: "整体", summary: "s" },
      outcomes: plan.groups.map((group, index) => ({ group, failure: index ? hint : "private-diagnostic" })),
    });
    expect(result.validation.fatal[0]?.message).toBe(`全部 3 组都整理失败，视图失败。${hint}`);
  });
});
