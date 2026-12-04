import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { closeReviewViewsOfLifecycle, registerReviewViewRoutes } from "../apps/server/src/modules/review-view/http/views.ts";
import { reviewViewCompareTaskPayloadOf } from "../apps/server/src/modules/review-view/compare-task.ts";
import { InMemoryStore, type ReviewViewRecord } from "../apps/server/src/store.ts";
import type {
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
  ReviewViewCompareResponse,
  ReviewViewVersion,
} from "../packages/shared/src/index.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";

/**
 * review-view-design §15.3.3 / §15.3.4: the version list, the comparison
 * page's data and 「生成说明」 — Developer+ only, one explanation per pair of
 * versions, the trigger recorded, the project switch respected, read-only
 * once the MR closed. Header `x-level` is the caller's project access,
 * `x-user` signs in as GitLab user 42 (`dev`).
 */

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function diffOf(headSha: string, files: Array<{ path: string; add: string[] }>): DiffSnapshot {
  return {
    baseSha: "base",
    startSha: "base",
    headSha,
    truncated: false,
    files: files.map((file, index) => ({
      fileId: `f${index + 1}`,
      oldPath: file.path,
      newPath: file.path,
      change: "modified",
      binary: false,
      generated: false,
      additions: file.add.length,
      deletions: 0,
      truncated: false,
      oldLineCount: 50,
      newLineCount: 50,
      hunks: [{
        hunkId: `f${index + 1}.h1`,
        oldStart: 1,
        oldLines: 0,
        newStart: 1,
        newLines: file.add.length,
        header: "",
        lines: file.add.map((text, line) => ({ kind: "add" as const, newLine: line + 1, text })),
      }],
    })),
  };
}

function unit(unitId: string, hunkIds: string[], patch: Partial<NormalizedUnit> = {}): NormalizedUnit {
  return {
    unitId,
    groupId: "g1",
    title: `单元 ${unitId}`,
    tier: "agentic",
    tierReason: "",
    hunkIds,
    hunkCount: hunkIds.length,
    narrative: { facts: [], briefed: [{ text: "说明" }], explained: [], guided: [] },
    keyLines: [],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: "approve", items: [], findingIndexes: [] },
    ...patch,
  };
}

function content(units: NormalizedUnit[]): NormalizedReviewView {
  return { schemaVersion: 1, batch: { title: "标题", summary: "摘要" }, groups: [], units, evidence: [] };
}

const lines = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}(${index});`);

async function setup() {
  const store = new InMemoryStore();
  const enqueued: string[] = [];
  const config = loadConfig({});
  await store.updateProjectSettings(7, { reviewViewMode: "on", reviewViewTiming: "immediate" });
  app = Fastify();
  app.addHook("preHandler", async (request) => {
    if (typeof request.headers["x-user"] === "string") {
      setOauthUser(request, {
        id: 42, username: "dev", name: "Dev", scopes: ["api"], accessToken: "t", accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      } satisfies AuthenticatedGitLabUser);
    }
  });
  const levelOf = (request: FastifyRequest): number => Number(request.headers["x-level"] ?? 40);
  registerReviewViewRoutes(app, {
    store,
    tasks: taskEnqueuePort({ store }),
    config,
    hasProjectAccess: async (request, _projectId, minimum) => levelOf(request) >= minimum,
    enqueueTask: async (taskId) => {
      enqueued.push(taskId);
    },
  });
  await store.upsertMergeRequestLifecycle({
    projectId: 7, mergeRequestIid: 3, generation: 1, containerId: "c", workspacePath: "/w", headSha: "h3", lastReviewedSha: "h3", status: "OPEN",
  });
  const review = await store.createTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 7, pathWithNamespace: "group/app" },
    mergeRequest: { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main" },
    agent: "codex",
    payload: {},
    headSha: "h1",
    generation: 1,
  });
  const versions: ReviewViewRecord[] = [];
  const add = async (headSha: string, status: ReviewViewRecord["status"], diff: DiffSnapshot, view: NormalizedReviewView) => {
    const { view: row } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha, baseSha: "base", startSha: "base", reviewTaskId: review.id, status: "GENERATING",
    });
    versions.push((await store.updateReviewView(row.id, {
      status, diff, view, stats: { units: view.units.length, humanUnits: 0, hunks: 1, changedLines: 1, evidence: 0, unverified: 0 },
      readyAt: "2026-11-09T00:00:00.000Z",
    }))!);
    // Distinct createdAt for a stable version order.
    await new Promise((resolve) => setTimeout(resolve, 3));
  };
  // Version 1: a and b; version 2 swaps the unit ids; version 3 adds c, paired against version 2.
  const files12 = [{ path: "a.ts", add: lines("a", 6) }, { path: "b.ts", add: lines("b", 6) }];
  await add("h1", "SUPERSEDED", diffOf("h1", files12), content([unit("g1.u1", ["f1.h1"]), unit("g1.u2", ["f2.h1"])]));
  await add("h2", "SUPERSEDED", diffOf("h2", files12), content([unit("g1.u1", ["f2.h1"]), unit("g1.u2", ["f1.h1"])]));
  const v2 = versions[1]!.id;
  await add("h3", "READY", diffOf("h3", [...files12, { path: "c.ts", add: lines("c", 4) }]), content([
    unit("g1.u1", ["f1.h1"], { carriedFrom: { viewId: v2, headSha: "h2", unitId: "g1.u2" } }),
    unit("g1.u2", ["f2.h1"], { matchedPrevious: { viewId: v2, headSha: "h2", unitId: "g1.u1", similarity: 1 } }),
    unit("g1.u3", ["f3.h1"], { tier: "human" }),
  ]));
  return { store, enqueued, review, versions };
}

describe("GET /api/merge-requests/:projectId/:iid/review-views (§15.3.3)", () => {
  it("lists the current generation's versions oldest first, numbered, the newest current", async () => {
    const { versions } = await setup();
    const response = await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-views" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as ReviewViewVersion[];
    expect(body.map((entry) => [entry.id, entry.version, entry.headSha, entry.status, entry.units, entry.current])).toEqual([
      [versions[0]!.id, 1, "h1", "SUPERSEDED", 2, false],
      [versions[1]!.id, 2, "h2", "SUPERSEDED", 2, false],
      [versions[2]!.id, 3, "h3", "READY", 3, true],
    ]);
    expect((await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-views?generation=2" })).json()).toEqual([]);
    expect((await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-views?generation=x" })).statusCode).toBe(400);
  });

  it("is Reporter+, like the view itself", async () => {
    await setup();
    expect((await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-views", headers: { "x-level": "10" } })).statusCode).toBe(404);
    expect((await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-views", headers: { "x-level": "20" } })).statusCode).toBe(200);
  });
});

describe("GET /api/review-views/:id/compare (§15.3.4)", () => {
  it("reuses the newer view's own pairing for the version it points at, and recomputes for an older one", async () => {
    const { versions } = await setup();
    const [v1, v2, v3] = versions as [ReviewViewRecord, ReviewViewRecord, ReviewViewRecord];
    const twoToThree = (await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=${v2.id}` })).json() as ReviewViewCompareResponse;
    expect(twoToThree.from).toMatchObject({ id: v2.id, version: 2 });
    expect(twoToThree.to).toMatchObject({ id: v3.id, version: 3, current: true });
    expect(twoToThree.structural.matchSource).toBe("stored");
    expect(twoToThree.structural.units.map((row) => [row.kind, row.to?.unitId, row.from?.unitId, row.via])).toEqual([
      ["changed", "g1.u1", "g1.u2", "carried"],
      ["changed", "g1.u2", "g1.u1", "matched"],
      ["added", "g1.u3", undefined, undefined],
    ]);
    expect(twoToThree.rangeDiff.files.map((file) => [file.path, file.status, file.addedLines])).toEqual([["c.ts", "added_to_mr", 4]]);
    expect(twoToThree.rangeDiff.unchangedFiles).toBe(2);
    expect(twoToThree.estimate).toEqual({ tokens: null, samples: 0 });
    expect(twoToThree.capabilities).toEqual({ explain: true });
    expect(twoToThree).not.toHaveProperty("comparison");

    const oneToThree = (await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=${v1.id}` })).json() as ReviewViewCompareResponse;
    expect(oneToThree.structural.matchSource).toBe("computed");
    expect(oneToThree.structural.units.map((row) => [row.kind, row.to?.unitId, row.from?.unitId])).toEqual([
      ["unchanged", "g1.u1", "g1.u1"],
      ["unchanged", "g1.u2", "g1.u2"],
      ["added", "g1.u3", undefined],
    ]);
  });

  it("refuses a missing, foreign, unorganized or self comparison, and tells a Reporter it may not explain", async () => {
    const { store, versions } = await setup();
    const v3 = versions[2]!;
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare` })).statusCode).toBe(400);
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=${v3.id}` })).statusCode).toBe(404);
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=nope` })).statusCode).toBe(404);
    const otherGeneration = (await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 2, headSha: "g2", baseSha: "b", startSha: "b", reviewTaskId: "r", status: "GENERATING",
    })).view;
    // §18.3.2: another generation is no longer refused as such; an unorganized one still is.
    const cross = await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=${otherGeneration.id}` });
    expect(cross.statusCode).toBe(409);
    expect(cross.json().error).toBe("review_view_not_comparable");
    const generating = (await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "h4", baseSha: "b", startSha: "b", reviewTaskId: "r", status: "GENERATING",
    })).view;
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${generating.id}/compare?from=${v3.id}` })).statusCode).toBe(409);
    const reporter = (await app!.inject({
      method: "GET", url: `/api/review-views/${v3.id}/compare?from=${versions[0]!.id}`, headers: { "x-level": "20" },
    })).json() as ReviewViewCompareResponse;
    expect(reporter.capabilities).toEqual({ explain: false, reason: "需要 Developer 及以上项目权限" });
  });
});

describe("POST /api/review-views/:id/compare/explanations (§15.3.4)", () => {
  it("is Developer+, queues one MR_REVIEW_VIEW_COMPARE task, records who asked, and reuses it afterwards", async () => {
    const { store, enqueued, versions } = await setup();
    const [v1, , v3] = versions as [ReviewViewRecord, ReviewViewRecord, ReviewViewRecord];
    const url = `/api/review-views/${v3.id}/compare/explanations`;
    const reporter = await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-level": "20", "x-user": "1" } });
    expect(reporter.statusCode).toBe(403);
    expect(await store.findReviewViewComparison(v1.id, v3.id, "manual")).toBeUndefined();
    expect((await app!.inject({ method: "POST", url, payload: {}, headers: { "x-user": "1" } })).statusCode).toBe(400);

    const queued = await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-user": "1" } });
    expect(queued.statusCode).toBe(202);
    const comparison = (await store.findReviewViewComparison(v1.id, v3.id, "manual"))!;
    expect(comparison).toMatchObject({ status: "GENERATING", triggeredByUserId: 42, kind: "manual" });
    expect(queued.json().comparison).toMatchObject({ id: comparison.id, status: "GENERATING", triggeredBy: { userId: 42, username: "dev", name: "Dev" } });
    expect(enqueued).toEqual([comparison.taskId]);
    const task = (await store.getTask(comparison.taskId!))!;
    expect(task).toMatchObject({ trigger: "MR_REVIEW_VIEW_COMPARE", headSha: "h3", generation: 1, triggerActor: { username: "dev" } });
    expect(task.mergeRequest?.iid).toBe(3);
    expect(reviewViewCompareTaskPayloadOf(task.payload)).toEqual({ comparisonId: comparison.id, fromViewId: v1.id, toViewId: v3.id });
    const [audit] = await store.listAuditEvents({ actions: ["review_view_compare"] });
    expect(audit).toMatchObject({ result: "queued", taskId: task.id, actor: { username: "dev" } });

    // Asked again while it runs, and once it is READY: the same comparison, no new task.
    expect((await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-user": "1" } })).statusCode).toBe(200);
    await store.updateTask(task.id, { status: "RUNNING" });
    await store.updateReviewViewComparison(comparison.id, {
      status: "READY",
      tokens: 4_000,
      content: { summary: "新增了 c.ts。", items: [], evidence: [] },
      readyAt: "2026-11-10T00:00:00.000Z",
    });
    const again = await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-user": "1" } });
    expect(again.statusCode).toBe(200);
    expect(again.json().comparison).toMatchObject({ id: comparison.id, status: "READY", tokens: 4_000 });
    expect(enqueued).toHaveLength(1);

    const page = (await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=${v1.id}` })).json() as ReviewViewCompareResponse;
    expect(page.explanation).toEqual({ summary: "新增了 c.ts。", items: [], evidence: [] });
    expect(page.comparison).toMatchObject({ status: "READY", tokens: 4_000, triggeredBy: { userId: 42, username: "dev" } });
    expect(page.capabilities).toEqual({ explain: false, reason: "已有这两个版本的说明" });
    // §15.9-7: the project's own history is the estimate.
    expect(page.estimate).toEqual({ tokens: 4_000, samples: 1 });
  });

  it("asks again after a FAILED explanation, and a GENERATING one whose task died reads as FAILED", async () => {
    const { store, enqueued, versions } = await setup();
    const [v1, , v3] = versions as [ReviewViewRecord, ReviewViewRecord, ReviewViewRecord];
    const url = `/api/review-views/${v3.id}/compare/explanations`;
    await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-user": "1" } });
    const comparison = (await store.findReviewViewComparison(v1.id, v3.id, "manual"))!;
    await store.updateTask(comparison.taskId!, { status: "CANCELLED", errorMessage: "Cancelled from console" });

    const page = (await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=${v1.id}` })).json() as ReviewViewCompareResponse;
    expect(page.comparison).toMatchObject({ status: "FAILED", statusReason: expect.stringContaining("CANCELLED") });
    expect(page.capabilities).toEqual({ explain: true });

    const retried = await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-user": "1" } });
    expect(retried.statusCode).toBe(202);
    const reset = (await store.getReviewViewComparison(comparison.id))!;
    expect(reset).toMatchObject({ status: "GENERATING" });
    expect(reset.taskId).not.toBe(comparison.taskId);
    expect(enqueued).toHaveLength(2);
  });

  it("is refused while the project does not get review views, and once the MR closed", async () => {
    const { store, versions } = await setup();
    const [v1, , v3] = versions as [ReviewViewRecord, ReviewViewRecord, ReviewViewRecord];
    const url = `/api/review-views/${v3.id}/compare/explanations`;
    await store.updateProjectSettings(7, { reviewViewMode: "off" });
    const off = await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-user": "1" } });
    expect(off.statusCode).toBe(409);
    expect(off.json()).toEqual({ error: "review_view_disabled", message: "本项目未开启审查视图" });
    const page = (await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=${v1.id}` })).json() as ReviewViewCompareResponse;
    expect(page.capabilities).toEqual({ explain: false, reason: "本项目未开启审查视图" });
    expect(await store.findReviewViewComparison(v1.id, v3.id, "manual")).toBeUndefined();

    await store.updateProjectSettings(7, { reviewViewMode: "on", reviewViewTiming: "immediate" });
    await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-user": "1" } });
    const closedAt = "2026-11-10T01:00:00.000Z";
    await store.upsertMergeRequestLifecycle({ projectId: 7, mergeRequestIid: 3, containerId: "c", workspacePath: "/w", status: "CLOSED", closedAt });
    await closeReviewViewsOfLifecycle(store, { projectId: 7, mergeRequestIid: 3, generation: 1, closedAt }, { warn: () => undefined });
    expect((await store.findReviewViewComparison(v1.id, v3.id, "manual"))?.status).toBe("CLOSED");
    const closed = await app!.inject({ method: "POST", url, payload: { fromViewId: v1.id }, headers: { "x-user": "1" } });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().error).toBe("review_view_closed");
    // Still readable.
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}/compare?from=${v1.id}` })).statusCode).toBe(200);
  });
});

describe("GET /api/review-views/:id previousComparison (§15.3.2)", () => {
  it("answers with the automatic comparison into this view and its counts", async () => {
    const { store, versions } = await setup();
    const [, v2, v3] = versions as [ReviewViewRecord, ReviewViewRecord, ReviewViewRecord];
    const auto = (await store.createReviewViewComparison({
      projectId: 7, mergeRequestIid: 3, fromViewId: v2.id, toViewId: v3.id, kind: "auto", status: "GENERATING", taskId: "view-task",
    })).comparison;
    await store.updateReviewViewComparison(auto.id, {
      status: "READY",
      tokens: 1_200,
      content: {
        items: [
          { itemId: "g1.u1.s1", unitId: "g1.u1", text: "改成配置", status: "addressed", note: "已改", evidenceIds: ["e1"] },
          { itemId: "g1.u1.s2", unitId: "g1.u1", text: "补测试", status: "unknown", note: "", evidenceIds: [] },
        ],
        evidence: [],
      },
    });
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${v3.id}` })).json();
    expect(body.previousComparison).toMatchObject({
      comparisonId: auto.id,
      fromViewId: v2.id,
      fromHeadSha: "h2",
      status: "READY",
      tokens: 1_200,
      counts: { addressed: 1, open: 0, unknown: 1 },
    });
    expect(body.previousComparison.items).toHaveLength(2);
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${v2.id}` })).json()).not.toHaveProperty("previousComparison");
  });
});

describe("across generations (§18.3)", () => {
  /**
   * Round 1 (v1..v3) was closed long ago and the MR reopened: round 2 has one
   * READY version. Retention turned round 1's v1 into a tombstone; v2 and v3
   * were closed later (kept here by a recent closedAt) so they stay readable.
   */
  async function reopened() {
    const base = await setup();
    const { store, review, versions } = base;
    await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-01-01T00:00:00.000Z" });
    for (const view of versions.slice(1)) await store.updateReviewView(view.id, { closedAt: "2026-11-08T00:00:00.000Z" });
    await store.upsertMergeRequestLifecycle({
      projectId: 7, mergeRequestIid: 3, generation: 2, containerId: "c", workspacePath: "/w", headSha: "h4", lastReviewedSha: "h4", status: "OPEN",
    });
    const { view: row } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 2, headSha: "h4", baseSha: "base2", startSha: "base2", reviewTaskId: review.id, status: "GENERATING",
    });
    const g2 = (await store.updateReviewView(row.id, {
      status: "READY",
      diff: diffOf("h4", [{ path: "a.ts", add: lines("a", 6) }, { path: "d.ts", add: lines("d", 3) }]),
      view: content([unit("g1.u1", ["f1.h1"]), unit("g1.u2", ["f2.h1"])]),
      stats: { units: 2, humanUnits: 0, hunks: 2, changedLines: 9, evidence: 0, unverified: 0 },
      readyAt: "2026-11-10T00:00:00.000Z",
    }))!;
    const swept = await store.applyRetention({
      terminalTaskCompletedBefore: "2000-01-01T00:00:00.000Z",
      closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
      closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
      promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
      maxLogsPerTask: 1000,
      closedReviewViewClosedBefore: "2026-06-01T00:00:00.000Z",
    });
    expect(swept.reviewViewsExpired).toBe(1);
    return { ...base, g2 };
  }

  it("lists every generation with ?generation=all, numbered per generation, the tombstone marked expired", async () => {
    const { versions, g2 } = await reopened();
    const body = (await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-views?generation=all" })).json() as ReviewViewVersion[];
    expect(body.map((entry) => [entry.id, entry.generation, entry.version, entry.status, entry.expired, entry.current, entry.closedAt])).toEqual([
      [versions[0]!.id, 1, 1, "EXPIRED", true, false, "2026-01-01T00:00:00.000Z"],
      [versions[1]!.id, 1, 2, "CLOSED", false, false, "2026-11-08T00:00:00.000Z"],
      [versions[2]!.id, 1, 3, "CLOSED", false, true, "2026-11-08T00:00:00.000Z"],
      [g2.id, 2, 1, "READY", false, true, null],
    ]);
    // The tombstone keeps what the list shows, nothing else.
    expect(body[0]!.units).toBe(2);
    // Without `all` the current generation only, as before.
    const current = (await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-views" })).json() as ReviewViewVersion[];
    expect(current.map((entry) => entry.id)).toEqual([g2.id]);
  });

  it("reads a tombstone as deleted", async () => {
    const { versions } = await reopened();
    const response = await app!.inject({ method: "GET", url: `/api/review-views/${versions[0]!.id}` });
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toBe("review_view_not_found");
  });

  it("compares across the generation boundary, the pairing recomputed and each side numbered in its own generation", async () => {
    const { versions, g2 } = await reopened();
    const response = await app!.inject({ method: "GET", url: `/api/review-views/${g2.id}/compare?from=${versions[2]!.id}` });
    expect(response.statusCode).toBe(200);
    const body = response.json() as ReviewViewCompareResponse;
    expect(body.from).toMatchObject({ id: versions[2]!.id, generation: 1, version: 3 });
    expect(body.to).toMatchObject({ id: g2.id, generation: 2, version: 1, current: true });
    expect(body.structural.matchSource).toBe("computed");
    expect(body.rangeDiff.files.map((file) => [file.path, file.status])).toEqual([
      ["b.ts", "removed_from_mr"],
      ["c.ts", "removed_from_mr"],
      ["d.ts", "added_to_mr"],
    ]);
    expect(body.capabilities).toEqual({ explain: true });
  });

  it("never takes a tombstone as the baseline (410), for the comparison or its explanation", async () => {
    const { versions, g2 } = await reopened();
    const compare = await app!.inject({ method: "GET", url: `/api/review-views/${g2.id}/compare?from=${versions[0]!.id}` });
    expect(compare.statusCode).toBe(410);
    expect(compare.json()).toEqual({ error: "review_view_expired", message: "该版本已过期删除，不能用作对比基线" });
    const explain = await app!.inject({
      method: "POST", url: `/api/review-views/${g2.id}/compare/explanations`, payload: { fromViewId: versions[0]!.id }, headers: { "x-user": "1" },
    });
    expect(explain.statusCode).toBe(410);
  });

  it("explains a pair across generations while the newer one's generation is open", async () => {
    const { store, versions, g2, enqueued } = await reopened();
    const queued = await app!.inject({
      method: "POST", url: `/api/review-views/${g2.id}/compare/explanations`, payload: { fromViewId: versions[1]!.id }, headers: { "x-user": "1" },
    });
    expect(queued.statusCode).toBe(202);
    const comparison = (await store.findReviewViewComparison(versions[1]!.id, g2.id, "manual"))!;
    expect(enqueued).toEqual([comparison.taskId]);
    // The older side's own generation is closed: it cannot be the newer side.
    const backwards = await app!.inject({
      method: "POST", url: `/api/review-views/${versions[2]!.id}/compare/explanations`, payload: { fromViewId: versions[1]!.id }, headers: { "x-user": "1" },
    });
    expect(backwards.statusCode).toBe(409);
    expect(backwards.json().error).toBe("review_view_closed");
  });
});
