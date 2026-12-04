import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig } from "../apps/server/src/config.ts";
import { hostAgentInputWriter } from "../apps/server/src/agent-input-writer.ts";
import {
  autoComparePreviousOf,
  jsonObjectWithKey,
  normalizeAutoComparison,
  normalizeCompareExplanation,
  type AutoComparePrevious,
} from "../apps/server/src/modules/review-view/compare-round.ts";
import type { ReviewViewVerifier } from "../apps/server/src/modules/review-view/normalize.ts";
import { runAutoComparison, type PreparedReviewViewRun } from "../apps/server/src/modules/review-view/run.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type {
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
  VerifiedEvidence,
} from "../packages/shared/src/index.ts";

/**
 * review-view-design §15.3.2 (V16) and §15.3.4: the server-side checks of
 * what the comparison rounds answer, and the automatic round's skip paths.
 */

const diff: DiffSnapshot = { baseSha: "b", startSha: "b", headSha: "h2", files: [], truncated: false };

/** Verifies source evidence on line 10 only; everything else fails. */
const verifier: ReviewViewVerifier = {
  source: async (evidence) => (evidence.startLine === 10 ? { verified: true } : { verified: false, note: "行号不符" }),
  doc: async () => ({ verified: false, note: "no" }),
  history: async () => ({ verified: false, note: "no" }),
  ticket: async () => ({ verified: false, note: "no" }),
  graph: async () => ({ verified: false, note: "no" }),
  finding: async () => ({ verified: true }),
};

function unit(unitId: string, items: string[]): NormalizedUnit {
  return {
    unitId,
    groupId: "g1",
    title: `单元 ${unitId}`,
    tier: "human",
    tierReason: "",
    ...(items.length ? { selfAssessment: { level: "concern" as const, reason: "有修改项。", evidenceIds: [] } } : {}),
    hunkIds: [],
    hunkCount: 0,
    narrative: { facts: [], briefed: [], explained: [], guided: [] },
    keyLines: [],
    blastRadius: [],
    conflicts: [],
    suggestion: {
      verdict: items.length ? "request_changes" : "approve",
      items: items.map((text, index) => ({ itemId: `${unitId}.s${index + 1}`, text, evidenceIds: [], findingIndexes: index === 0 ? [0] : [] })),
      findingIndexes: [],
    },
  };
}

function content(units: NormalizedUnit[], evidence: VerifiedEvidence[] = []): NormalizedReviewView {
  return { schemaVersion: 1, batch: { title: "t", summary: "s" }, groups: [], units, evidence };
}

const viewEvidence: VerifiedEvidence[] = [
  { id: "e1", kind: "source", label: "第 10 行", path: "a.ts", startLine: 10, verification: "verified" },
  { id: "e2", kind: "source", label: "第 99 行", path: "a.ts", startLine: 99, verification: "unverified", verificationNote: "行号不符" },
  { id: "e3", kind: "gap", label: "没有测试", description: "没有测试覆盖", verification: "not_applicable" },
];

describe("autoComparePreviousOf (§15.3.2)", () => {
  it("lists the baseline's items with their units and findings, or nothing when it has none", () => {
    const baseline = { id: "v1", headSha: "h1", view: content([unit("g1.u1", ["改成配置", "补测试"]), unit("g1.u2", [])]) };
    const previous = autoComparePreviousOf(baseline, [{ body: "b", title: "次数写死", location: { path: "a.ts", line: 3 } }]);
    expect(previous).toEqual({
      viewId: "v1",
      headSha: "h1",
      units: [
        { unitId: "g1.u1", title: "单元 g1.u1", selfAssessment: "concern" },
        { unitId: "g1.u2", title: "单元 g1.u2" },
      ],
      items: [
        { itemId: "g1.u1.s1", unitId: "g1.u1", text: "改成配置", findings: [{ title: "次数写死", path: "a.ts", line: 3 }] },
        { itemId: "g1.u1.s2", unitId: "g1.u1", text: "补测试", findings: [] },
      ],
    });
    // §15.9-5: no items, no round.
    expect(autoComparePreviousOf({ id: "v1", headSha: "h1", view: content([unit("g1.u1", [])]) })).toBeUndefined();
  });
});

describe("V16 (§15.3.2)", () => {
  const previous: AutoComparePrevious = autoComparePreviousOf({
    id: "v1",
    headSha: "h1",
    view: content([unit("g1.u1", ["改成配置", "补测试", "改名"]), unit("g2.u1", ["加日志"])]),
  })!;
  const run = (answer: unknown) => normalizeAutoComparison({
    finalMessage: typeof answer === "string" ? answer : JSON.stringify(answer),
    previous,
    view: { evidence: viewEvidence },
    diff,
    verifier,
  });

  it("keeps a backed answer, downgrades unbacked ones to unknown and fills in the items left unanswered", async () => {
    const result = await run({
      previousItems: [
        // Backed by the view's verified source evidence.
        { itemId: "g1.u1.s1", status: "addressed", note: "已改成配置项", evidenceIds: ["e1"] },
        // Only a gap and an unverified source: not enough.
        { itemId: "g1.u1.s2", status: "open", note: "仍没有测试", evidenceIds: ["e3", "e2"] },
        // New evidence the round gave, verified on this head.
        { itemId: "g2.u1", status: "open", note: "id 不存在", evidenceIds: [] },
        { itemId: "g2.u1.s1", status: "open", note: "仍没有日志", evidenceIds: ["n1", "missing"] },
        // Said twice: the first answer counts.
        { itemId: "g1.u1.s1", status: "open", note: "重复", evidenceIds: ["e1"] },
      ],
      evidence: [
        { id: "n1", kind: "source", label: "日志缺失处", path: "b.ts", startLine: 10 },
        { id: "n2", kind: "source", label: "没人引用", path: "b.ts", startLine: 10 },
      ],
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.content.items).toEqual([
      { itemId: "g1.u1.s1", unitId: "g1.u1", text: "改成配置", status: "addressed", note: "已改成配置项", evidenceIds: ["e1"] },
      { itemId: "g1.u1.s2", unitId: "g1.u1", text: "补测试", status: "unknown", note: "（证据未核实）仍没有测试", evidenceIds: ["e3", "e2"] },
      // Not answered: unknown, with nothing recorded.
      { itemId: "g1.u1.s3", unitId: "g1.u1", text: "改名", status: "unknown", note: "", evidenceIds: [] },
      { itemId: "g2.u1.s1", unitId: "g2.u1", text: "加日志", status: "open", note: "仍没有日志", evidenceIds: ["c.n1"] },
    ]);
    // Only the round's evidence some item cites is kept, prefixed apart from the view's ids.
    expect(result.content.evidence).toEqual([
      expect.objectContaining({ id: "c.n1", kind: "source", path: "b.ts", startLine: 10, verification: "verified" }),
    ]);
    expect(result.validation.repairs.map((issue) => issue.rule)).toEqual([
      "V16.unverified",
      "V16.item",
      "V16.evidence",
      "V16.item",
    ]);
  });

  it("does not trust the round's own evidence until it verifies", async () => {
    const result = await run({
      previousItems: [{ itemId: "g1.u1.s1", status: "addressed", note: "改了", evidenceIds: ["n1"] }],
      evidence: [{ id: "n1", kind: "source", label: "错行", path: "a.ts", startLine: 11 }],
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.content.items[0]).toMatchObject({ status: "unknown", note: "（证据未核实）改了", evidenceIds: ["c.n1"] });
    expect(result.content.evidence[0]).toMatchObject({ id: "c.n1", verification: "unverified", verificationNote: "行号不符" });
    expect(result.validation.warnings.map((issue) => issue.rule)).toEqual(["V4.unverified"]);
  });

  it("accepts the answer after a prose preface and fails without one", async () => {
    const answer = { previousItems: [{ itemId: "g1.u1.s1", status: "unknown", note: "看不出", evidenceIds: [] }] };
    const prefaced = await run(`检查完毕。\n${JSON.stringify(answer)}`);
    expect(prefaced.ok).toBe(true);
    expect(await run("没有 JSON")).toEqual({ ok: false, reason: "对比轮没有给出 previousItems JSON" });
    const wrong = await run({ previousItems: [{ itemId: "g1.u1.s1", status: "done" }] });
    expect(wrong.ok).toBe(false);
  });
});

describe("「生成说明」 checks (§15.3.4)", () => {
  it("cuts lengths and counts, keeps known units and the evidence it gives, verified on the newer head", async () => {
    const items = Array.from({ length: 10 }, (_, index) => ({
      title: `第 ${index + 1} 条变化的标题写得很长很长很长很长很长很长很长很长很长很长`,
      detail: "说明",
      unitIds: ["g1.u1", "nope"],
      evidenceIds: index === 0 ? ["e1", "e9"] : [],
    }));
    const result = await normalizeCompareExplanation({
      finalMessage: JSON.stringify({
        explanation: { summary: "这一版把重试次数改成了配置。", items },
        evidence: [{ id: "e1", kind: "source", label: "配置读取", path: "a.ts", startLine: 10 }],
      }),
      unitIds: new Set(["g1.u1", "g1.u2"]),
      diff,
      verifier,
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.explanation.summary).toBe("这一版把重试次数改成了配置。");
    expect(result.explanation.items).toHaveLength(8);
    expect(result.explanation.items[0]).toMatchObject({ unitIds: ["g1.u1"], evidenceIds: ["c.e1"] });
    expect([...result.explanation.items[0]!.title].length).toBeLessThanOrEqual(40);
    expect(result.explanation.evidence).toEqual([expect.objectContaining({ id: "c.e1", verification: "verified" })]);
    expect(result.validation.repairs.map((issue) => issue.rule)).toContain("C1.items");
  });

  it("fails without an explanation or with an empty summary", async () => {
    const base = { unitIds: new Set<string>(), diff, verifier };
    expect((await normalizeCompareExplanation({ ...base, finalMessage: "无" })).ok).toBe(false);
    expect((await normalizeCompareExplanation({ ...base, finalMessage: JSON.stringify({ explanation: { summary: " ", items: [] } }) })).ok).toBe(false);
  });

  it("finds the object with the key in a fenced block too", () => {
    expect(jsonObjectWithKey("说明如下\n```json\n{\"explanation\":{\"summary\":\"x\"}}\n```", "explanation")).toEqual({ explanation: { summary: "x" } });
    expect(jsonObjectWithKey("{\"other\":1}", "explanation")).toBeUndefined();
  });
});

describe("runAutoComparison (§15.3.2)", () => {
  let workspace: string | undefined;
  afterEach(() => {
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    workspace = undefined;
  });

  const continueTask = async () => undefined;
  const config = { reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG } } as AppConfig;
  const project = { id: 5, pathWithNamespace: "g/p" };

  async function setup(baselineItems: string[], mode: "on" | "off" = "on") {
    workspace = mkdtempSync(path.join(tmpdir(), "review-view-auto-compare-"));
    const store = new InMemoryStore();
    await store.updateProjectSettings(project.id, { reviewViewMode: mode });
    const create = (headSha: string) => store.createReviewView({
      projectId: project.id, mergeRequestIid: 3, generation: 1, headSha, baseSha: "b", startSha: "b", reviewTaskId: "r", status: "GENERATING",
    });
    const baselineRow = (await create("h1")).view;
    const baseline = (await store.updateReviewView(baselineRow.id, {
      status: "READY",
      diff: { ...diff, headSha: "h1" },
      view: content([unit("g1.u1", baselineItems)]),
    }))!;
    const view = (await create("h2")).view;
    const previous = autoComparePreviousOf(baseline);
    const prepared = {
      view,
      workspacePath: workspace,
      inputs: hostAgentInputWriter(workspace),
      diff,
      compare: { baseline, ...(previous ? { previous } : {}) },
    } as unknown as PreparedReviewViewRun;
    return { store, baseline, view, prepared };
  }

  const ready = { status: "READY" as const, content: content([unit("g1.u1", [])], viewEvidence), validation: { fatal: [], repairs: [], warnings: [] } };

  it("skips — no round, no row — without a baseline, when the baseline has no items, or when the project is off", async () => {
    for (const [items, mode, reason] of [
      [[], "on", "没有建议条目"],
      [["改成配置"], "off", "本项目未开启审查视图"],
    ] as const) {
      const { store, prepared, baseline, view } = await setup([...items], mode);
      const runRound = vi.fn();
      const outcome = await runAutoComparison({ store, config, task: { id: "t", project }, prepared, viewResult: ready, runRound, stopIfCancelled: continueTask, log: () => undefined });
      expect(outcome).toEqual({ ran: false, reason: expect.stringContaining(reason) });
      expect(runRound).not.toHaveBeenCalled();
      expect(await store.findReviewViewComparison(baseline.id, view.id, "auto")).toBeUndefined();
    }
    const { store, prepared } = await setup(["改成配置"]);
    const runRound = vi.fn();
    const noBaseline = { ...prepared, compare: undefined } as PreparedReviewViewRun;
    expect(await runAutoComparison({ store, config, task: { id: "t", project }, prepared: noBaseline, viewResult: ready, runRound, stopIfCancelled: continueTask, log: () => undefined }))
      .toEqual({ ran: false, reason: "没有可作基线的视图" });
    // A view that did not pass is never compared.
    expect(await runAutoComparison({ store, config, task: { id: "t", project }, prepared, viewResult: { status: "FAILED", validation: ready.validation }, runRound, stopIfCancelled: continueTask, log: () => undefined }))
      .toMatchObject({ ran: false });
    expect(runRound).not.toHaveBeenCalled();
  });

  it("settles an ordinary input failure but propagates an interrupted task", async () => {
    const { store, prepared, baseline, view } = await setup(["改成配置"]);
    const runRound = vi.fn();
    const writeFiles = vi.fn(async () => { throw new Error("fixture write failure"); });
    const input = {
      store, config, prepared: { ...prepared, inputs: { writeFiles } }, viewResult: ready,
      task: { id: "task-1", project }, runRound, log: () => undefined,
    };

    await expect(runAutoComparison({ ...input, stopIfCancelled: continueTask }))
      .resolves.toMatchObject({ ran: true, status: "FAILED", reason: "无法写入对比输入：fixture write failure" });

    const shutdown = new Error("AX worker shutdown");
    await expect(runAutoComparison({
      ...input, task: { id: "task-2", project }, stopIfCancelled: async () => { throw shutdown; },
    })).rejects.toBe(shutdown);
    expect(await store.findReviewViewComparison(baseline.id, view.id, "auto"))
      .toMatchObject({ status: "GENERATING", taskId: "task-2" });
    expect(runRound).not.toHaveBeenCalled();
  });

  it("writes previous.json, stores READY, and runs again on the same row after a regenerate", async () => {
    const { store, prepared, baseline, view } = await setup(["改成配置"]);
    const answer = { previousItems: [{ itemId: "g1.u1.s1", status: "addressed", note: "已改", evidenceIds: ["e1"] }] };
    const runRound = vi.fn(async () => {
      const written = JSON.parse(readFileSync(path.join(workspace!, ".ci-agent/review-view/previous.json"), "utf8")) as AutoComparePrevious;
      expect(written.items.map((item) => item.itemId)).toEqual(["g1.u1.s1"]);
      return { ok: true as const, finalMessage: JSON.stringify(answer) };
    });
    const outcome = await runAutoComparison({ store, config, task: { id: "task-1", project }, prepared, viewResult: ready, runRound, stopIfCancelled: continueTask, log: () => undefined, verifier });
    expect(outcome).toMatchObject({ ran: true, status: "READY" });
    const stored = (await store.findReviewViewComparison(baseline.id, view.id, "auto"))!;
    expect(stored).toMatchObject({ status: "READY", taskId: "task-1", content: { items: [{ status: "addressed" }] } });

    // A regenerate's task takes the row over; a failed round fails the comparison only.
    const failed = await runAutoComparison({
      store, config, task: { id: "task-2", project }, prepared, viewResult: ready, verifier, stopIfCancelled: continueTask, log: () => undefined,
      runRound: async () => ({ ok: false, reason: "Runner exited with code 1" }),
    });
    expect(failed).toMatchObject({ ran: true, status: "FAILED", comparisonId: stored.id });
    expect(await store.getReviewViewComparison(stored.id)).toMatchObject({ status: "FAILED", statusReason: "Runner exited with code 1", taskId: "task-2" });
    expect((await store.getReviewViewComparison(stored.id))?.content).toBeUndefined();
  });
});
