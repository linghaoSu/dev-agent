import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { DiffSnapshot, Evidence, NormalizedReviewView, ReviewViewProgress, ReviewViewResponse } from "../packages/shared/src/index.ts";

import type { EvidenceCheck, ReviewViewVerifier } from "../apps/server/src/modules/review-view/normalize.ts";
import { hostAgentInputWriter } from "../apps/server/src/agent-input-writer.ts";
import {
  finalizeReviewViewRun,
  runBatchedReviewView,
  type PreparedReviewViewRun,
  type ReviewViewRound,
  type ReviewViewRoundControl,
  type ReviewViewRoundOutcome,
} from "../apps/server/src/modules/review-view/run.ts";
import { settlePendingGroups } from "../apps/server/src/modules/review-view/batch.ts";
import { preemptRunningReviewViewTask } from "../apps/server/src/modules/review-view/task.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

/**
 * review-view-design §13.2 through `runBatchedReviewView`: the planning
 * round, one round per group with its own scoped inputs, V9 before every
 * round, progress on the row, and the merged result — driven by a fake
 * round runner standing in for the agent.
 */

const sample = JSON.parse(readFileSync(
  new URL("../apps/web/src/views/review/fixtures/sample-review-view-multi-group.json", import.meta.url),
  "utf8",
)) as ReviewViewResponse;

let workspace: string | undefined;
afterEach(() => {
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  workspace = undefined;
});

/** Verifies everything except evidence the sample itself shows as unverified (ids without the group prefix). */
const verifier: ReviewViewVerifier = (() => {
  const check = async (_evidence: Evidence): Promise<EvidenceCheck> => ({ verified: true });
  return { source: check, doc: check, history: check, ticket: check, graph: check, finding: check };
})();

/** What an agent would have answered for one group: the sample's units of that group, without prefixes. */
function groupAnswer(content: NormalizedReviewView, groupId: string): string {
  const strip = (value: string) => value.slice(groupId.length + 1);
  const units = content.units.filter((unit) => unit.groupId === groupId).map(({ groupId: _g, hunkCount: _h, synthetic: _s, ...unit }) => ({
    ...unit,
    unitId: strip(unit.unitId),
    narrative: Object.fromEntries(Object.entries(unit.narrative).map(([depth, segments]) => [
      depth,
      segments.map((segment) => (segment.evidenceId ? { ...segment, evidenceId: strip(segment.evidenceId) } : segment)),
    ])),
    criteria: unit.criteria
      ? { ...unit.criteria, items: unit.criteria.items.map((item) => ({ ...item, evidenceIds: item.evidenceIds.map(strip) })) }
      : undefined,
    blastRadius: unit.blastRadius.map((item) => ({ ...item, evidenceIds: item.evidenceIds.map(strip) })),
    conflicts: unit.conflicts.map((conflict) => ({
      ...conflict,
      conflictId: strip(conflict.conflictId),
      sides: conflict.sides.map((side) => ({ ...side, evidenceId: strip(side.evidenceId) })),
    })),
    suggestion: { ...unit.suggestion, items: unit.suggestion.items.map((item) => ({ ...item, itemId: "x", evidenceIds: item.evidenceIds.map(strip) })) },
  }));
  const evidence = content.evidence
    .filter((item) => item.id.startsWith(`${groupId}.`))
    .map(({ verification: _v, verificationNote: _n, anchor: _a, ...item }) => ({ ...item, id: strip(item.id) }));
  const group = content.groups.find((candidate) => candidate.groupId === groupId)!;
  return JSON.stringify({ schemaVersion: 1, batch: { title: group.title, summary: group.summary }, readingOrder: units.map((unit) => unit.unitId), units, evidence });
}

function planAnswer(content: NormalizedReviewView): string {
  return JSON.stringify({
    batch: content.batch,
    groups: content.groups.filter((group) => group.title !== "生成文件").map((group) => ({
      groupId: group.groupId,
      title: group.title,
      summary: group.summary,
      hunkIds: content.units.filter((unit) => unit.groupId === group.groupId).flatMap((unit) => unit.hunkIds),
    })),
  });
}

async function setup(options: {
  diff?: DiffSnapshot;
  budget?: PreparedReviewViewRun["budget"];
  concurrency?: number;
  staleCheckIntervalMs?: number;
} = {}) {
  workspace = mkdtempSync(path.join(tmpdir(), "review-view-batch-"));
  const diff = structuredClone(options.diff ?? sample.diff!);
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
  const prepared: PreparedReviewViewRun = {
    view: bound,
    workspacePath: workspace,
    inputs: hostAgentInputWriter(workspace),
    diff,
    findings: Array.from({ length: 10 }, () => ({ category: "suggestion", severity: "low", body: "" })),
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
    // The sample's six code files exceed five files, its groups do not.
    budget: options.budget ?? { maxChangedLines: 1500, maxFiles: 5 },
  };
  const rounds: ReviewViewRound[] = [];
  const progress: Array<ReviewViewProgress | null> = [];
  const manifests: string[][] = [];
  const logs: string[] = [];
  const inputDir = path.join(workspace, ".ci-agent/review-view");
  const recordRound = async (round: ReviewViewRound) => {
    rounds.push(round);
    progress.push((await store.getReviewView(view.id))!.progress ?? null);
    if (round.kind === "group") {
      // §17.2: parallel group rounds each have their own input directory; one at a time they share the top one.
      expect(round.inputDir).toBe((options.concurrency ?? 1) > 1 ? `.ci-agent/review-view/groups/g${round.index}` : ".ci-agent/review-view");
      const manifest = JSON.parse(readFileSync(path.join(workspace!, round.inputDir, "diff-manifest.json"), "utf8")) as { files: Array<{ hunks: Array<{ hunkId: string }> }> };
      manifests.push(manifest.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)));
    }
  };
  const run = (
    answer: (round: ReviewViewRound, control: ReviewViewRoundControl) => ReviewViewRoundOutcome | Promise<ReviewViewRoundOutcome>,
  ) => runBatchedReviewView({
    store,
    task: { id: "view-task" },
    prepared,
    verifier,
    log: (message) => logs.push(message),
    ...(options.concurrency ? { concurrency: options.concurrency } : {}),
    staleCheckIntervalMs: options.staleCheckIntervalMs ?? 0,
    runRound: async (round, control) => {
      await recordRound(round);
      return answer(round, control);
    },
  });
  return { store, prepared, view: bound, rounds, progress, manifests, logs, run, inputDir };
}

describe("runBatchedReviewView (§13.2)", () => {
  it("reproduces the multi-group design sample from a plan and one answer per group", async () => {
    const content = sample.content!;
    const { store, prepared, view, rounds, progress, manifests, run, inputDir } = await setup();

    const result = await run((round) => ({
      ok: true,
      finalMessage: round.kind === "plan" ? `规划：\n${planAnswer(content)}` : groupAnswer(content, `g${round.index}`),
    }));

    expect(rounds.map((round) => round.label)).toEqual(["规划", "第 1/2 组「目录服务端」", "第 2/2 组「目录界面」"]);
    // §13.8-2: the group list appears once the plan round is over.
    expect(progress).toEqual([
      { phase: "plan", groupsDone: 0, groupsTotal: 0 },
      {
        phase: "units", groupsDone: 0, groupsTotal: 2, groups: [
          { groupId: "g1", title: "目录服务端", status: "running" },
          { groupId: "g2", title: "目录界面", status: "pending" },
        ],
      },
      {
        phase: "units", groupsDone: 1, groupsTotal: 2, groups: [
          { groupId: "g1", title: "目录服务端", status: "done" },
          { groupId: "g2", title: "目录界面", status: "running" },
        ],
      },
    ]);
    // Each group round sees only its own hunks; generated files never reach the agent.
    expect(manifests).toEqual([["f2.h1", "f3.h1", "f3.h2", "f4.h1"], ["f5.h1", "f5.h2", "f6.h1", "f7.h1"]]);
    const context = JSON.parse(readFileSync(path.join(inputDir, "context.json"), "utf8"));
    expect(context.group).toEqual({ index: 2, total: 2, title: "目录界面", summary: content.groups[1]!.summary });
    // §17.2: a fresh session per group learns the whole plan from context.json.
    expect(context.plan).toEqual({
      batch: content.batch,
      groups: [
        { groupId: "g1", title: "目录服务端", summary: content.groups[0]!.summary, hunkCount: 4 },
        { groupId: "g2", title: "目录界面", summary: content.groups[1]!.summary, hunkCount: 4 },
      ],
    });
    const planManifest = JSON.parse(readFileSync(path.join(inputDir, "plan-manifest.json"), "utf8"));
    expect(planManifest.files.map((file: { fileId: string }) => file.fileId)).toEqual(["f2", "f3", "f4", "f5", "f6", "f7"]);

    expect(result.status).toBe("READY");
    expect(result.validation).toEqual({ fatal: [], repairs: [], warnings: [] });
    expect(result.content).toEqual(content);

    const finalized = await finalizeReviewViewRun({ store, task: { id: "view-task", project: { id: 42 } as never }, prepared, logs: [], batchedResult: result });
    expect(finalized).toEqual({ status: "READY", applied: true });
    const stored = (await store.getReviewView(view.id))!;
    // §15: finalize adds the layout (a batched run is always "units") and the coverage; §18.15 the reading path (no index: the agent's).
    expect(stored.view).toEqual({
      ...content,
      layout: "units",
      coverage: { unassignedFiles: [], truncatedFiles: [] },
      readingPath: { direction: "outside-in", source: "agent", entries: expect.any(Array), reordered: 0 },
    });
    expect(stored.progress ?? null).toBeNull();
    expect(stored.stats).toMatchObject({ units: 5, hunks: 9, evidence: 4, tokens: 0 });
  });

  it("falls back to directory groups when the planning round fails, and covers a failed group", async () => {
    const { store, view, rounds, logs, run } = await setup();

    const result = await run((round) => {
      if (round.kind === "plan") {
        return { ok: false, reason: "Runner exited with code 1" };
      }
      if (round.index === 2) {
        return { ok: true, finalMessage: "没有 JSON" };
      }
      return {
        ok: true,
        finalMessage: JSON.stringify({
          schemaVersion: 1,
          batch: { title: "组", summary: "s" },
          units: [{
            unitId: "u1", title: "改动", tier: "agentic", tierReason: "r", hunkIds: round.index === 1 ? ["f2.h1", "f3.h1", "f3.h2", "f4.h1", "f5.h1", "f5.h2"] : ["f7.h1"],
            narrative: { facts: [{ text: "事实" }], briefed: [], explained: [], guided: [] },
            suggestion: { verdict: "approve", items: [] },
          }],
        }),
      };
    });

    // Every code file sits under src/, so the fallback is one directory group cut by the five-file budget.
    expect(rounds.map((round) => round.label)).toEqual(["规划", "第 1/2 组「src/」", "第 2/2 组「src/（续）」"]);
    expect(logs[0]).toContain("Review view plan failed (Runner exited with code 1)");
    expect(result.status).toBe("READY");
    expect(result.validation.repairs[0]).toMatchObject({ rule: "V11.plan_failed", path: "plan" });
    const failed = result.content!.groups.filter((group) => group.status === "failed");
    expect(failed).toHaveLength(1);
    expect(result.content!.units.find((unit) => unit.unitId === failed[0]!.unitIds[0])).toMatchObject({ tier: "human", synthetic: true });
    expect(result.validation.repairs.some((issue) => issue.rule === "V11.group_failed")).toBe(true);
    expect(result.content!.groups.every((group) => group.synthetic)).toBe(true);
    expect(result.content!.groups.at(-1)!.title).toBe("生成文件");
    // The last progress write before finalize marks the failed group as such.
    expect((await store.getReviewView(view.id))!.progress).toEqual({
      phase: "units", groupsDone: 2, groupsTotal: 2, groups: [
        { groupId: "g1", title: "src/", status: "done" },
        { groupId: "g2", title: "src/（续）", status: "failed" },
      ],
    });
  });

  it("is FAILED when every group fails", async () => {
    const { run } = await setup();
    const result = await run((round) => round.kind === "plan"
      ? { ok: true, finalMessage: planAnswer(sample.content!) }
      : { ok: false, reason: "Runner exited with code 2" });
    expect(result.status).toBe("FAILED");
    expect(result.validation.fatal.map((issue) => issue.rule)).toEqual(["V11.all_groups_failed"]);
  });

  it("stops before the next group once the MR has a new head, as SUPERSEDED", async () => {
    const { store, rounds, run, logs } = await setup();
    const result = await run(async (round) => {
      if (round.kind === "group" && round.index === 1) {
        await store.upsertMergeRequestLifecycle({
          projectId: 42, mergeRequestIid: 318, generation: 2, containerId: "c", workspacePath: "/w", headSha: "newer", status: "OPEN",
        });
      }
      return { ok: true, finalMessage: round.kind === "plan" ? planAnswer(sample.content!) : groupAnswer(sample.content!, `g${round.index}`) };
    });
    expect(result.status).toBe("SUPERSEDED");
    expect(result.validation.fatal[0]).toMatchObject({ rule: "V9.stale" });
    // The check runs before every round: group 1 had started, group 2 never does.
    expect(rounds.map((round) => round.label)).toEqual(["规划", "第 1/2 组「目录服务端」"]);
    expect(logs.at(-1)).toContain("Review view stopped after group 1/2: MR 已有新提交");
    // Nothing was finished, so nothing is kept.
    expect(result.content).toBeUndefined();
  });

  it("does not start at all when the view is already stale", async () => {
    const { store, rounds, run } = await setup();
    await store.upsertMergeRequestLifecycle({
      projectId: 42, mergeRequestIid: 318, generation: 2, containerId: "c", workspacePath: "/w", headSha: "newer", status: "OPEN",
    });
    const result = await run(() => ({ ok: true, finalMessage: "" }));
    expect(result.status).toBe("SUPERSEDED");
    expect(rounds).toEqual([]);
  });

  it("stops when the row no longer waits for this task", async () => {
    const { store, view, run } = await setup();
    await store.updateReviewView(view.id, { status: "FAILED" });
    await expect(run(() => ({ ok: true, finalMessage: "" }))).rejects.toThrow("no longer waiting for this task");
  });
});

/** A one-unit answer over whatever the round's own manifest lists. */
function manifestAnswer(workspaceDir: string, round: Extract<ReviewViewRound, { kind: "group" }>): ReviewViewRoundOutcome {
  const manifest = JSON.parse(readFileSync(path.join(workspaceDir, round.inputDir, "diff-manifest.json"), "utf8")) as {
    files: Array<{ hunks: Array<{ hunkId: string }> }>;
  };
  return {
    ok: true,
    finalMessage: JSON.stringify({
      schemaVersion: 1,
      batch: { title: `组 ${round.index}`, summary: "s" },
      units: [{
        unitId: "u1", title: `改动 ${round.index}`, tier: "agentic", tierReason: "r",
        hunkIds: manifest.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)),
        narrative: { facts: [{ text: "事实" }], briefed: [], explained: [], guided: [] },
        suggestion: { verdict: "approve", items: [] },
      }],
    }),
  };
}

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Lets pending work (row writes, input files, the git exclude) run. */
async function settle(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves once the round is told to stop, as a killed agent process would end it. */
function abortedOf(signal: AbortSignal): Promise<void> {
  return signal.aborted ? Promise.resolve() : new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await settle(5);
  }
}

describe("partial publish and parallel group rounds (§17)", () => {
  // One file per group: the plan fails and the directory fallback is cut into six groups.
  const sixGroups = { budget: { maxChangedLines: 1500, maxFiles: 1 } };

  it("publishes every finished group while the view is still GENERATING, the rest as placeholders", async () => {
    const content = sample.content!;
    const { store, view, run } = await setup();
    const seen: Array<{ status: string; groups: string[]; units: string[]; hasDiff: boolean; progress: unknown }> = [];

    const result = await run(async (round) => {
      const row = (await store.getReviewView(view.id))!;
      if (round.kind === "group") {
        seen.push({
          status: row.status,
          groups: row.view!.groups.map((group) => `${group.groupId}:${group.status}`),
          units: row.view!.units.map((unit) => `${unit.unitId}${unit.placeholder ? "*" : ""}`),
          hasDiff: Boolean(row.diff),
          progress: row.progress?.groupsDone,
        });
      }
      return { ok: true, finalMessage: round.kind === "plan" ? planAnswer(content) : groupAnswer(content, `g${round.index}`) };
    });

    // Right after the plan: every group a placeholder, the diff already there, generated files filed.
    expect(seen[0]).toEqual({
      status: "GENERATING",
      groups: ["g1:pending", "g2:pending", "g3:ok"],
      units: ["g1.p1*", "g2.p1*", "g3.u1"],
      hasDiff: true,
      progress: 0,
    });
    // Group 1 is readable while group 2 runs.
    expect(seen[1]).toEqual({
      status: "GENERATING",
      groups: ["g1:ok", "g2:pending", "g3:ok"],
      units: ["g1.u1", "g1.u2", "g2.p1*", "g3.u1"],
      hasDiff: true,
      progress: 1,
    });
    const placeholder = (await store.getReviewView(view.id))!.view!.units.find((unit) => unit.unitId === "g1.u1");
    expect(placeholder?.placeholder).toBeUndefined();
    // The finished result is the full view, identical to the sequential one.
    expect(result.status).toBe("READY");
    expect(result.content).toEqual(content);
  });

  it("covers a placeholder's hunks exactly and names it after the group", async () => {
    const { store, view, run } = await setup();
    await run(async (round) => {
      if (round.kind === "group" && round.index === 1) {
        const row = (await store.getReviewView(view.id))!;
        const unit = row.view!.units.find((candidate) => candidate.unitId === "g2.p1")!;
        expect(unit).toMatchObject({ title: "整理中：目录界面", synthetic: true, placeholder: true, groupId: "g2" });
        expect(unit.hunkIds).toEqual(["f5.h1", "f5.h2", "f6.h1", "f7.h1"]);
        // §15.1.3: the placeholder keeps its group's place in the reading order.
        expect(row.view!.readingOrder).toEqual(["g1.p1", "g2.p1", "g3.u1"]);
      }
      return { ok: true, finalMessage: round.kind === "plan" ? planAnswer(sample.content!) : groupAnswer(sample.content!, `g${round.index}`) };
    });
  });

  it("runs at most `concurrency` group rounds at once and keeps the planned order whatever finishes first", async () => {
    const { rounds, run } = await setup({ ...sixGroups, concurrency: 3 });
    let running = 0;
    let peak = 0;
    const gates = new Map<number, ReturnType<typeof deferred<void>>>();
    const pending = run(async (round) => {
      if (round.kind === "plan") {
        return { ok: false, reason: "plan skipped" };
      }
      running += 1;
      peak = Math.max(peak, running);
      const gate = deferred<void>();
      gates.set(round.index, gate);
      await gate.promise;
      running -= 1;
      return manifestAnswer(workspace!, round);
    });
    // Let three rounds start, then release them last-first so they finish out of order.
    for (let released = 0; released < 6;) {
      // Every free lane has started its next round before one is released.
      await waitFor(() => gates.size === Math.min(3, 6 - released));
      const open = [...gates.entries()].sort(([left], [right]) => right - left);
      expect(open.length).toBeLessThanOrEqual(3);
      const [index, gate] = open[0]!;
      gates.delete(index);
      gate.resolve();
      released += 1;
    }
    const result = await pending;
    expect(peak).toBe(3);
    expect(rounds.filter((round) => round.kind === "group")).toHaveLength(6);
    expect(result.status).toBe("READY");
    expect(result.content!.groups.map((group) => group.groupId)).toEqual(["g1", "g2", "g3", "g4", "g5", "g6", "g7"]);
    expect(result.content!.units.map((unit) => unit.unitId)).toEqual(["g1.u1", "g2.u1", "g3.u1", "g4.u1", "g5.u1", "g6.u1", "g7.u1"]);
    expect(result.content!.units.slice(0, 6).map((unit) => unit.title)).toEqual(["改动 1", "改动 2", "改动 3", "改动 4", "改动 5", "改动 6"]);
  });

  it("gives the same view one round at a time as with three at once (phase 2 2.3-5a: AX runs groups serially)", async () => {
    const content = sample.content!;
    const answer = (round: ReviewViewRound) => ({
      ok: true as const,
      finalMessage: round.kind === "plan" ? `规划：\n${planAnswer(content)}` : groupAnswer(content, `g${round.index}`),
    });
    const parallel = await (await setup({ concurrency: 3 })).run(answer);
    const serial = await (await setup({ concurrency: 1 })).run(answer);
    expect(serial.status).toBe(parallel.status);
    expect(serial.content).toEqual(parallel.content);
  });

  it("runs one round at a time with concurrency 1", async () => {
    const { run } = await setup(sixGroups);
    let running = 0;
    let peak = 0;
    await run(async (round) => {
      if (round.kind === "plan") {
        return { ok: false, reason: "plan skipped" };
      }
      running += 1;
      peak = Math.max(peak, running);
      await settle();
      running -= 1;
      return manifestAnswer(workspace!, round);
    });
    expect(peak).toBe(1);
  });

  it("keeps the other groups when one parallel round fails", async () => {
    const { store, view, run } = await setup({ ...sixGroups, concurrency: 3 });
    const result = await run(async (round) => {
      if (round.kind === "plan") {
        return { ok: false, reason: "plan skipped" };
      }
      await settle();
      return round.index === 2 ? { ok: false, reason: "Runner exited with code 1" } : manifestAnswer(workspace!, round);
    });
    expect(result.status).toBe("READY");
    expect(result.content!.groups.map((group) => group.status)).toEqual(["ok", "failed", "ok", "ok", "ok", "ok", "ok"]);
    expect(result.content!.units[1]).toMatchObject({ unitId: "g2.u1", synthetic: true, tier: "human" });
    expect((await store.getReviewView(view.id))!.progress?.groups?.map((group) => group.status)).toEqual([
      "done", "failed", "done", "done", "done", "done",
    ]);
  });

  it("aborts every running round when a new head arrives, and keeps the groups already finished", async () => {
    const { store, prepared, view, run, logs, rounds } = await setup({ ...sixGroups, concurrency: 3, staleCheckIntervalMs: 5 });
    const aborted: number[] = [];
    const result = await run(async (round, control) => {
      if (round.kind === "plan") {
        return { ok: false, reason: "plan skipped" };
      }
      if (round.index === 1) {
        return manifestAnswer(workspace!, round);
      }
      if (round.index === 2) {
        // Once group 1 is published and 2 and 3 both run, the new head lands.
        await waitFor(() => rounds.filter((started) => started.kind === "group" && started.index === 3).length === 1);
        let published = false;
        await waitFor(() => {
          void store.getReviewView(view.id).then((row) => {
            published = row?.view?.groups[0]?.status === "ok";
          });
          return published;
        });
        await store.upsertMergeRequestLifecycle({
          projectId: 42, mergeRequestIid: 318, generation: 2, containerId: "c", workspacePath: "/w", headSha: "newer", status: "OPEN",
        });
      }
      // A real round ends when its agent process is killed.
      await abortedOf(control.signal);
      aborted.push(round.index);
      return { ok: false, reason: "Runner exited with code 143" };
    });
    // Every round still running was told to stop (group 4 may or may not have started meanwhile); 5 and 6 never start.
    const started = rounds.filter((round) => round.kind === "group").map((round) => (round as { index: number }).index);
    expect(aborted.sort()).toEqual(started.filter((index) => index !== 1).sort());
    expect(aborted).toEqual(expect.arrayContaining([2, 3]));
    expect(started).not.toContain(5);
    expect(result.status).toBe("SUPERSEDED");
    expect(result.validation.fatal[0]).toMatchObject({ rule: "V9.stale" });
    expect(logs.some((line) => line.startsWith("Review view stopped while groups were running: MR 已有新提交"))).toBe(true);
    // Group 1 stays readable; the rest are 「未整理」, not placeholders.
    expect(result.content!.groups.map((group) => group.status)).toEqual(["ok", "failed", "failed", "failed", "failed", "failed", "ok"]);
    expect(result.content!.units.some((unit) => unit.placeholder)).toBe(false);
    expect(result.content!.units[1]!.narrative.facts[0]!.text).toContain("生成在完成前停止");

    const finalized = await finalizeReviewViewRun({ store, task: { id: "view-task", project: { id: 42 } as never }, prepared, logs: [], batchedResult: result });
    expect(finalized.status).toBe("SUPERSEDED");
    const stored = (await store.getReviewView(view.id))!;
    expect(stored.status).toBe("SUPERSEDED");
    expect(stored.view?.units[0]?.unitId).toBe("g1.u1");
    expect(stored.readyAt ?? null).toBeNull();
  });

  it("stops the other rounds and fails the run when one round hits a task-level error", async () => {
    const { run, rounds } = await setup({ ...sixGroups, concurrency: 3 });
    const aborted: number[] = [];
    await expect(run(async (round, control) => {
      if (round.kind === "plan") {
        return { ok: false, reason: "plan skipped" };
      }
      if (round.index === 2) {
        // Fail only once all three lanes are busy.
        await waitFor(() => rounds.filter((started) => started.kind === "group").length === 3);
        throw new Error("Task runner stopped because task is no longer runnable");
      }
      await abortedOf(control.signal);
      aborted.push(round.index);
      return { ok: false, reason: "aborted" };
    })).rejects.toThrow("no longer runnable");
    expect(aborted.sort()).toEqual([1, 3]);
  });

  it("keeps the published groups when a new head preempts the running task (§16.7)", async () => {
    const { store, view, run } = await setup();
    const preempting = store.createTask({
      trigger: "MR_REVIEW_VIEW",
      project: { id: 42, pathWithNamespace: "g/p" },
      mergeRequest: { iid: 318, title: "", sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: {},
    });
    await expect(run(async (round) => {
      if (round.kind === "group" && round.index === 2) {
        // The webhook path takes the row from under the running task.
        const task = await preempting;
        await store.updateTask(task.id, { status: "RUNNING" });
        await store.updateReviewView(view.id, { viewTaskId: task.id });
        expect(await preemptRunningReviewViewTask(store, task, (await store.getReviewView(view.id))!, "有新提交，已取消。")).toBe(true);
      }
      return { ok: true, finalMessage: round.kind === "plan" ? planAnswer(sample.content!) : groupAnswer(sample.content!, `g${round.index}`) };
    })).rejects.toThrow("no longer waiting for this task");
    const row = (await store.getReviewView(view.id))!;
    expect(row.status).toBe("SUPERSEDED");
    expect(row.view!.groups.map((group) => [group.groupId, group.status])).toEqual([["g1", "ok"], ["g2", "failed"], ["g3", "ok"]]);
    expect(row.view!.units.map((unit) => unit.unitId)).toEqual(["g1.u1", "g1.u2", "g2.u1", "g3.u1"]);
    expect(row.view!.units[2]).toMatchObject({ title: "未整理：目录界面", synthetic: true, hunkIds: ["f5.h1", "f5.h2", "f6.h1", "f7.h1"] });
    expect(row.view!.units[2]!.placeholder).toBeUndefined();
    expect(row.view!.readingOrder).toEqual(["g1.u1", "g1.u2", "g2.u1", "g3.u1"]);
    expect(row.view!.units[2]!.narrative.facts[0]!.text).toContain("生成在完成前停止：有新提交，已取消。");
  });

  it("drops partial content with no organized group when it settles pending groups", () => {
    const content = structuredClone(sample.content!);
    const pending = {
      ...content,
      groups: content.groups.map((group) => (group.title === "生成文件" ? group : { ...group, status: "pending" as const })),
    };
    expect(settlePendingGroups(pending, sample.diff!, "停止")).toBeUndefined();
    // Nothing pending: unchanged, the same object.
    expect(settlePendingGroups(content, sample.diff!, "停止")).toBe(content);
  });

  it("keeps a finished view's content when the head moves before finalize", async () => {
    const { store, prepared, view, run } = await setup();
    const result = await run((round) => ({
      ok: true,
      finalMessage: round.kind === "plan" ? planAnswer(sample.content!) : groupAnswer(sample.content!, `g${round.index}`),
    }));
    await store.upsertMergeRequestLifecycle({
      projectId: 42, mergeRequestIid: 318, generation: 2, containerId: "c", workspacePath: "/w", headSha: "newer", status: "OPEN",
    });
    const finalized = await finalizeReviewViewRun({ store, task: { id: "view-task", project: { id: 42 } as never }, prepared, logs: [], batchedResult: result });
    expect(finalized.status).toBe("SUPERSEDED");
    expect((await store.getReviewView(view.id))!.view).toEqual(sample.content);
  });
});
