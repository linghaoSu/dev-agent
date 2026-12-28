import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { DiffHunk, DiffSnapshot, Evidence, ReviewViewResponse } from "../packages/shared/src/index.ts";

import type { EvidenceCheck, ReviewViewVerifier } from "../apps/server/src/modules/review-view/normalize.ts";
import { hostAgentInputWriter } from "../apps/server/src/agent-input-writer.ts";
import { parseLineMapping, planIncrementalReviewView, type IncrementalDecision } from "../apps/server/src/modules/review-view/incremental.ts";
import {
  finalizeReviewViewRun,
  runBatchedReviewView,
  type PreparedReviewViewRun,
  type ReviewViewRound,
  type ReviewViewRoundOutcome,
} from "../apps/server/src/modules/review-view/run.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

/**
 * review-view-design §16.3 through `runBatchedReviewView`: a group carried
 * whole runs no round, a partly changed group's round sees only its rerun
 * hunks, carried units are re-verified on the new head, a failed round costs
 * only the rerun part, and V9 still stops the run between groups.
 *
 * The baseline is the multi-group sample (g1 server, g2 web, g3 generated);
 * the new head inserts two import lines at the top of SharePage.tsx, so g1
 * carries whole and g2 reruns just the inserted hunk.
 */

const sample = JSON.parse(readFileSync(
  new URL("../apps/web/src/views/review/fixtures/sample-review-view-multi-group.json", import.meta.url),
  "utf8",
)) as ReviewViewResponse;
const NEW_HEAD = "f".repeat(40);

let workspace: string | undefined;
afterEach(() => {
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  workspace = undefined;
});

function shiftedDiff(): DiffSnapshot {
  const diff = structuredClone(sample.diff!);
  diff.headSha = NEW_HEAD;
  const target = diff.files.find((file) => file.newPath === "src/ui/catalog/CatalogPage.tsx")!;
  for (const hunk of target.hunks) {
    hunk.newStart += 2;
    for (const line of hunk.lines ?? []) if (line.newLine !== undefined) line.newLine += 2;
  }
  const inserted: DiffHunk = {
    hunkId: "x",
    oldStart: 0,
    oldLines: 0,
    newStart: 1,
    newLines: 2,
    header: "",
    lines: [
      { kind: "add", newLine: 1, text: "import { a } from \"./a\";" },
      { kind: "add", newLine: 2, text: "import { b } from \"./b\";" },
    ],
  };
  target.hunks.unshift(inserted);
  target.hunks.forEach((hunk, index) => {
    hunk.hunkId = `${target.fileId}.h${index + 1}`;
  });
  return diff;
}

const lineMapper = parseLineMapping([
  "--- a/src/ui/catalog/CatalogPage.tsx",
  "+++ b/src/ui/catalog/CatalogPage.tsx",
  "@@ -0,0 +1,2 @@",
  "+import { a } from \"./a\";",
  "+import { b } from \"./b\";",
].join("\n"));

function decide(diff: DiffSnapshot): IncrementalDecision {
  return planIncrementalReviewView({
    diff,
    baseline: { viewId: "view-1", headSha: sample.diff!.headSha, schemaVersion: 1, diff: structuredClone(sample.diff!), view: structuredClone(sample.content!), findings: [] },
    findings: [],
    lineMapper,
    budget: { maxChangedLines: 1500, maxFiles: 40 },
    maxChangedRatio: 0.5,
    schemaVersion: 1,
  });
}

/** A round answer covering exactly the hunks of the manifest just written. */
/** §17.2: a group round's own input directory; the planning round's inputs stay at the top. */
function groupDir(round: ReviewViewRound): string {
  return path.join(workspace!, round.kind === "group" ? round.inputDir : ".ci-agent/review-view");
}

function roundAnswer(inputDir: string): string {
  const manifest = JSON.parse(readFileSync(path.join(inputDir, "diff-manifest.json"), "utf8")) as { files: Array<{ hunks: Array<{ hunkId: string }> }> };
  const hunkIds = manifest.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId));
  return JSON.stringify({
    schemaVersion: 1,
    batch: { title: "新增导入", summary: "分享页新增两个导入。" },
    units: [{
      unitId: "u1",
      title: "分享页新增导入",
      tier: "agentic",
      tierReason: "只是导入",
      hunkIds,
      narrative: { facts: [{ text: "新增两个导入。" }], briefed: [{ text: "导入。" }], explained: [{ text: "导入。" }], guided: [{ text: "无需处理。" }] },
      keyLines: [],
      blastRadius: [],
      conflicts: [],
      suggestion: { verdict: "approve", items: [] },
    }],
    evidence: [],
  });
}

async function setup(options: { verify?: (evidence: Evidence) => EvidenceCheck } = {}) {
  workspace = mkdtempSync(path.join(tmpdir(), "review-view-incremental-"));
  const diff = shiftedDiff();
  const store = new InMemoryStore();
  await store.upsertMergeRequestLifecycle({
    projectId: 42, mergeRequestIid: 318, generation: 2, containerId: "c", workspacePath: workspace,
    headSha: diff.headSha, status: "OPEN",
  });
  const { view } = await store.createReviewView({
    projectId: 42, mergeRequestIid: 318, generation: 2, headSha: diff.headSha,
    baseSha: diff.baseSha, startSha: diff.startSha, reviewTaskId: "review", status: "GENERATING",
  });
  const bound = (await store.updateReviewView(view.id, { viewTaskId: "view-task" }))!;
  const verified: Evidence[] = [];
  const check = async (evidence: Evidence): Promise<EvidenceCheck> => {
    verified.push(evidence);
    return options.verify?.(evidence) ?? { verified: true };
  };
  const verifier: ReviewViewVerifier = { source: check, doc: check, history: check, ticket: check, graph: check, finding: check };
  const prepared: PreparedReviewViewRun = {
    view: bound,
    workspacePath: workspace,
    inputs: hostAgentInputWriter(workspace),
    diff,
    findings: [],
    ticket: { closesIssueIids: [], mergeRequest: { title: "", description: null, sourceBranch: "" }, issues: [] },
    context: {
      mergeRequest: { iid: 318, title: "撤销分享链接", description: null, sourceBranch: "feature", targetBranch: "main" },
      repository: {},
      layout: "units",
      baseSha: diff.baseSha,
      headSha: diff.headSha,
      issues: [],
      review: { findings: [] },
    },
    generatedOnly: false,
    batched: true,
    layout: "units",
    budget: { maxChangedLines: 1500, maxFiles: 40 },
    incremental: decide(diff),
  };
  const inputDir = path.join(workspace, ".ci-agent/review-view");
  const rounds: ReviewViewRound[] = [];
  const manifests: string[][] = [];
  const contexts: unknown[] = [];
  const logs: string[] = [];
  const run = (answer: (round: ReviewViewRound) => ReviewViewRoundOutcome | Promise<ReviewViewRoundOutcome> = (round) => ({ ok: true, finalMessage: roundAnswer(groupDir(round)) })) =>
    runBatchedReviewView({
      store,
      task: { id: "view-task" },
      prepared,
      verifier,
      log: (message) => logs.push(message),
      runRound: async (round) => {
        rounds.push(round);
        if (round.kind === "group") {
          const manifest = JSON.parse(readFileSync(path.join(groupDir(round), "diff-manifest.json"), "utf8")) as { files: Array<{ hunks: Array<{ hunkId: string }> }> };
          manifests.push(manifest.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)));
          contexts.push(JSON.parse(readFileSync(path.join(groupDir(round), "context.json"), "utf8")));
        }
        return answer(round);
      },
    });
  return { store, prepared, view: bound, rounds, manifests, contexts, logs, verified, run, inputDir };
}

describe("incremental review view run (§16.3)", () => {
  it("runs no planning round and no round for a group carried whole; the partly changed group reruns only its new hunk", async () => {
    const { rounds, manifests, contexts, prepared, run } = await setup();
    prepared.context.review.changeSummary = "新增两个导入，原问题已解决。";
    const result = await run();

    expect(rounds.map((round) => round.kind === "group" ? `${round.kind} ${round.index}/${round.total}` : round.kind)).toEqual(["group 2/2"]);
    expect(manifests).toEqual([["f5.h1"]]);
    expect(contexts[0]).toMatchObject({ group: { index: 2, total: 2, title: "目录界面", carriedUnits: [{ title: expect.any(String) }, { title: expect.any(String) }] } });

    expect(result.status).toBe("READY");
    const content = result.content!;
    expect(content.groups.map((group) => [group.groupId, group.title, group.unitIds, group.status])).toEqual([
      ["g1", "目录服务端", ["g1.k.u1", "g1.k.u2"], "ok"],
      ["g2", "目录界面", ["g2.k.u1", "g2.k.u2", "g2.u1"], "ok"],
      ["g3", "生成文件", ["g3.u1"], "ok"],
    ]);
    expect(content.batch).toEqual({ title: "撤销分享链接", summary: "新增两个导入，原问题已解决。" });
    expect(contexts[0]).toMatchObject({ plan: { batch: content.batch } });
    expect(content.units.find((unit) => unit.unitId === "g2.k.u1")).toMatchObject({
      carriedFrom: { viewId: "view-1", headSha: sample.diff!.headSha, unitId: "g2.u1" },
      hunkIds: ["f5.h2", "f6.h1", "f7.h1"],
    });
    expect(content.units.find((unit) => unit.unitId === "g2.u1")?.carriedFrom).toBeUndefined();
    expect(content.incremental).toEqual({
      baselineViewId: "view-1",
      baselineHeadSha: sample.diff!.headSha,
      totalHunks: 9,
      carriedHunks: 8,
      rerunHunks: 1,
      carriedUnits: 4,
      carriedGroups: 1,
      rerunGroups: 1,
      newGroups: 0,
    });
    expect(result.validation.warnings.map((issue) => issue.rule)).toContain("V12.incremental");
    // Every non-generated hunk is covered exactly once.
    const covered = content.units.flatMap((unit) => unit.hunkIds).sort();
    expect(covered).toEqual(shiftedDiff().files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)).sort());
  });

  it("re-verifies carried evidence on the new head, with the moved line numbers", async () => {
    const { run, verified } = await setup({
      // SharePage moved down two lines: the baseline's 15–16 is now 17–18.
      verify: (evidence) => evidence.kind === "source" && evidence.path === "src/ui/catalog/CatalogPage.tsx" && evidence.startLine !== 17
        ? { verified: false, note: "行号不对" }
        : { verified: true },
    });
    const result = await run();
    expect(verified.find((item) => item.kind === "source" && item.path === "src/ui/catalog/CatalogPage.tsx")).toMatchObject({ startLine: 17, endLine: 18 });
    const evidence = result.content!.evidence.find((item) => item.id === "g2.k.e1")!;
    expect(evidence).toMatchObject({ verification: "verified", anchor: { hunkId: "f5.h2", newLine: 17 } });
    // V7: the key line was re-checked against the new hunk.
    expect(result.content!.units.find((unit) => unit.unitId === "g2.k.u1")?.keyLines[0]).toMatchObject({ line: 18 });
  });

  it("keeps the carried units when the group's round fails, and covers only the rerun hunks", async () => {
    const { run } = await setup();
    const result = await run(() => ({ ok: false, reason: "Runner exited with code 1" }));
    expect(result.status).toBe("READY");
    const g2 = result.content!.groups.find((group) => group.groupId === "g2")!;
    expect(g2).toMatchObject({ status: "ok", unitIds: ["g2.k.u1", "g2.k.u2", "g2.x1"] });
    expect(result.content!.units.find((unit) => unit.unitId === "g2.x1")).toMatchObject({ synthetic: true, hunkIds: ["f5.h1"], tier: "human" });
    expect(result.validation.repairs.find((issue) => issue.rule === "V11.group_failed")?.message).toContain("Runner exited with code 1");
  });

  it("stops between groups once the MR has a new head", async () => {
    const { store, rounds, logs, run } = await setup();
    await store.upsertMergeRequestLifecycle({
      projectId: 42, mergeRequestIid: 318, generation: 2, containerId: "c", workspacePath: workspace!,
      headSha: "a".repeat(40), status: "OPEN",
    });
    const result = await run();
    expect(result.status).toBe("SUPERSEDED");
    expect(rounds).toEqual([]);
    expect(result.validation.fatal[0]?.rule).toBe("V9.stale");
    expect(logs).toEqual([]);
  });

  it("stops before the next group when a new head arrives during a round", async () => {
    const { store, prepared, rounds, logs, run } = await setup();
    // Two groups to rerun: the new head lands while the first one's round runs.
    const diff = shiftedDiff();
    const revoke = diff.files.find((file) => file.newPath === "src/service/catalog/catalog-edit.ts")!;
    const changed = revoke.hunks[0]!.lines!.find((line) => line.kind === "add")!;
    changed.text = `${changed.text} // v2`;
    prepared.diff = diff;
    prepared.incremental = decide(diff);
    const result = await run(async (round) => {
      await store.upsertMergeRequestLifecycle({
        projectId: 42, mergeRequestIid: 318, generation: 2, containerId: "c", workspacePath: workspace!,
        headSha: "a".repeat(40), status: "OPEN",
      });
      return { ok: true, finalMessage: `${round.kind}` };
    });
    expect(result.status).toBe("SUPERSEDED");
    expect(rounds.map((round) => round.kind === "group" ? round.index : 0)).toEqual([1]);
    expect(logs.some((message) => message.startsWith("Review view stopped after group 1/2"))).toBe(true);
  });

  it("plans new groups for hunks no baseline group can take, in a small planning round", async () => {
    const { prepared, rounds, run, inputDir } = await setup();
    const diff = shiftedDiff();
    diff.files.push({
      ...structuredClone(diff.files.find((file) => file.newPath === "src/ui/catalog/catalog-api.ts")!),
      fileId: "f8",
      newPath: "docs/revoke.md",
      hunks: [{ hunkId: "f8.h1", oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, header: "", lines: [{ kind: "add", newLine: 1, text: "# 撤销" }] }],
    });
    prepared.diff = diff;
    prepared.incremental = decide(diff);
    let planManifest: { files: Array<{ fileId: string }>; existingGroups?: unknown } | undefined;
    const result = await run((round) => {
      if (round.kind === "plan") {
        planManifest = JSON.parse(readFileSync(path.join(inputDir, "plan-manifest.json"), "utf8")) as typeof planManifest;
        return { ok: true, finalMessage: JSON.stringify({ groups: [{ title: "文档", summary: "撤销说明", fileIds: ["f8"] }] }) };
      }
      return { ok: true, finalMessage: roundAnswer(groupDir(round)) };
    });

    expect(rounds.map((round) => round.kind === "group" ? `group ${round.index}/${round.total}` : round.kind)).toEqual(["plan", "group 2/3", "group 3/3"]);
    expect(planManifest?.files.map((file) => file.fileId)).toEqual(["f8"]);
    expect(planManifest?.existingGroups).toEqual([
      // §18.13.2: with ids a new group can name in its dependsOn (!220 review).
      { groupId: "existing.g1", title: "目录服务端", summary: expect.any(String) },
      { groupId: "existing.g2", title: "目录界面", summary: expect.any(String) },
    ]);
    expect(result.content!.groups.map((group) => group.title)).toEqual(["目录服务端", "目录界面", "文档", "生成文件"]);
    expect(result.content!.incremental).toMatchObject({ newGroups: 1, rerunGroups: 2, carriedGroups: 1 });
  });

  it("records the fallback reason, the baseline column and the carried counts at finalize", async () => {
    const { store, prepared, view, run } = await setup();
    const result = await run();
    const finalized = await finalizeReviewViewRun({ store, task: { id: "view-task", project: { id: 42, pathWithNamespace: "g/p" } }, prepared, logs: [], batchedResult: result });
    expect(finalized.status).toBe("READY");
    const row = (await store.getReviewView(view.id))!;
    expect(row.baselineViewId).toBe("view-1");
    expect(row.stats).toMatchObject({ carriedUnits: 4, rerunHunks: 1 });

    // A full run that had a baseline says why it did not carry anything.
    const second = await setup();
    second.prepared.incremental = { kind: "full", reason: "需要重新整理的 hunk 占 80%" };
    const full = await second.run((round) => round.kind === "plan"
      ? { ok: false, reason: "no plan" }
      : { ok: true, finalMessage: roundAnswer(groupDir(round)) });
    await finalizeReviewViewRun({ store: second.store, task: { id: "view-task", project: { id: 42, pathWithNamespace: "g/p" } }, prepared: second.prepared, logs: [], batchedResult: full });
    const fullRow = (await second.store.getReviewView(second.view.id))!;
    expect(fullRow.validation?.warnings.find((issue) => issue.rule === "V12.full")?.message).toContain("80%");
    expect(fullRow.baselineViewId).toBeUndefined();
    expect(fullRow.view?.incremental).toBeUndefined();
  });
});
