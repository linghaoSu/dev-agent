import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import type { DiffFile, DiffSnapshot, ReviewViewHoverFile } from "../packages/shared/src/index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { comparisonHoverSlice, parseViewerUpdate, registerReviewViewRoutes } from "../apps/server/src/modules/review-view/http/views.ts";
import { reviewViewDiffKey } from "../apps/server/src/modules/review-view/commits.ts";
import { reviewViewDiffTaskPayloadOf } from "../apps/server/src/modules/review-view/diff-task.ts";
import { staleReviewViewHoverReason } from "../apps/server/src/modules/review-view/hover-task.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";

/**
 * docs/design/review-view-design.md §19.3.3: the comparison diff routes —
 * READY from the row, PENDING with a light task queued once, FAILED with its
 * reason and a retry, the range check — the file route's hover slice, and
 * the viewer's partly seen hunks (§19.3.4).
 */

const BASE = "b".repeat(40);
const C1 = "1".repeat(40);
const HEAD = "a".repeat(40);

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function file(fileId: string, path: string, extra: Partial<DiffFile> = {}): DiffFile {
  return {
    fileId, oldPath: path, newPath: path, change: "modified", binary: false, generated: false, additions: 1, deletions: 0,
    hunks: [{ hunkId: `${fileId}.h1`, oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, header: "", lines: [
      { kind: "context", oldLine: 1, newLine: 1, text: "a" },
      { kind: "add", newLine: 2, text: "b" },
    ] }],
    truncated: false, oldLineCount: 1, newLineCount: 2, ...extra,
  };
}

const FULL: DiffSnapshot = {
  baseSha: BASE, startSha: BASE, headSha: HEAD, truncated: false,
  files: [file("f1", "a.ts"), file("f2", "b.ts")],
  commits: [
    { sha: C1, parentSha: BASE, title: "one", authorName: "x", authoredAt: "2026-11-12T00:00:00Z", additions: 1, deletions: 0, files: 1, merge: false },
    { sha: HEAD, parentSha: C1, title: "two", authorName: "x", authoredAt: "2026-11-12T01:00:00Z", additions: 1, deletions: 0, files: 1, merge: false },
  ],
};

const SLICE: ReviewViewHoverFile = {
  tokens: [{ line: 2, col: 1, len: 1, hover: "const b: string" }],
  diagnostics: [{ line: 2, severity: "error", message: "boom", source: "tsc" }],
  oldTokens: [{ line: 1, col: 1, len: 1, hover: "const a: number" }],
};

async function setup() {
  const store = new InMemoryStore();
  const enqueued: string[] = [];
  app = Fastify();
  app.addHook("preHandler", async (request) => {
    if (request.headers["x-user"]) {
      setOauthUser(request, { id: 42, username: "dev", scopes: ["api"], accessToken: "t", accessTokenExpiresAt: "2099-01-01T00:00:00.000Z" } satisfies AuthenticatedGitLabUser);
    }
  });
  const levelOf = (request: FastifyRequest): number => Number(request.headers["x-level"] ?? 40);
  registerReviewViewRoutes(app, {
    store,
    tasks: taskEnqueuePort({ store }),
    config: loadConfig({}),
    hasProjectAccess: async (request, _projectId, minimum) => levelOf(request) >= minimum,
    enqueueTask: async (taskId) => {
      enqueued.push(taskId);
    },
  });
  await store.upsertMergeRequestLifecycle({
    projectId: 7, mergeRequestIid: 3, generation: 1, containerId: "c", workspacePath: "/w", headSha: HEAD, lastReviewedSha: HEAD, status: "OPEN",
  });
  const review = await store.createTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 7, pathWithNamespace: "group/app" },
    mergeRequest: { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main" },
    agent: "codex", payload: {}, headSha: HEAD, generation: 1,
  });
  const { view } = await store.createReviewView({
    projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: BASE, startSha: BASE, reviewTaskId: review.id, status: "GENERATING",
  });
  await store.updateReviewView(view.id, { diff: FULL });
  const get = (url: string) => app!.inject({ method: "GET", url: `/api/review-views/${view.id}${url}` });
  return { store, enqueued, view, get };
}

describe("§19.3.3 GET /api/review-views/:id/diffs", () => {
  it("queues one light task for a comparison not computed yet, and answers PENDING until it is", async () => {
    const { store, enqueued, view, get } = await setup();
    const first = await get(`/diffs?from=${BASE}&to=${C1}`);
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({ status: "PENDING" });
    expect(enqueued).toHaveLength(1);
    const task = (await store.getTask(enqueued[0]!))!;
    expect(task.trigger).toBe("MR_REVIEW_VIEW_HOVER");
    expect(task.headSha).toBe(HEAD);
    expect(reviewViewDiffTaskPayloadOf(task.payload)).toEqual({ viewId: view.id, reviewTaskId: view.reviewTaskId, key: reviewViewDiffKey(BASE, C1), fromSha: BASE, toSha: C1 });
    // A diff task is never stale: a head change does not supersede it.
    expect(await staleReviewViewHoverReason(store, task)).toBeUndefined();
    // Asking again does not queue a second task.
    expect((await get(`/diffs?from=${BASE}&to=${C1}`)).statusCode).toBe(202);
    expect(enqueued).toHaveLength(1);
  });

  it("serves a READY comparison with its line map", async () => {
    const { store, view, get } = await setup();
    const diff: DiffSnapshot = { baseSha: C1, startSha: C1, headSha: HEAD, truncated: false, files: [file("f1", "a.ts", { newSameAsHead: true, oldSameAsBase: false })] };
    await store.saveReviewViewDiff({ viewId: view.id, key: reviewViewDiffKey(C1, HEAD), fromSha: C1, toSha: HEAD, status: "READY", diff, map: { "f1.h1": [{ hunkId: "f1.h1", index: 0 }] } });
    const response = await get(`/diffs?from=${C1}&to=${HEAD}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "READY", fromSha: C1, toSha: HEAD, diff, commentRuns: { "f1.h1": [["f1.h1", [1, 2], [1, 2]]] }, map: { "f1.h1": [{ hunkId: "f1.h1", index: 0 }] }, changedLines: { "f1.h1": 1 } });
  });

  it("reports a FAILED comparison and starts it over on retry", async () => {
    const { store, enqueued, view, get } = await setup();
    await store.saveReviewViewDiff({ viewId: view.id, key: reviewViewDiffKey(BASE, HEAD), fromSha: BASE, toSha: HEAD, status: "FAILED", error: "计算对比失败：boom" });
    expect((await get(`/diffs?from=${BASE}&to=${HEAD}`)).json()).toEqual({ status: "FAILED", error: "计算对比失败：boom" });
    expect(enqueued).toHaveLength(0);
    const retried = await get(`/diffs?from=${BASE}&to=${HEAD}&retry=1`);
    expect(retried.statusCode).toBe(202);
    expect(enqueued).toHaveLength(1);
    expect((await store.getReviewViewDiff(view.id, reviewViewDiffKey(BASE, HEAD)))?.status).toBe("PENDING");
  });

  it("starts a PENDING comparison over once its task is long gone", async () => {
    const { store, enqueued, view, get } = await setup();
    await store.saveReviewViewDiff({ viewId: view.id, key: reviewViewDiffKey(BASE, C1), fromSha: BASE, toSha: C1, status: "PENDING" });
    expect((await get(`/diffs?from=${BASE}&to=${C1}`)).statusCode).toBe(202);
    expect(enqueued).toHaveLength(0);
    const stored = (await store.getReviewViewDiff(view.id, reviewViewDiffKey(BASE, C1)))!;
    // Ten minutes later, still PENDING: the next read queues a new task.
    await store.saveReviewViewDiff({ ...stored, status: "PENDING" });
    const realNow = Date.now;
    Date.now = () => realNow() + 10 * 60_000;
    try {
      expect((await get(`/diffs?from=${BASE}&to=${C1}`)).statusCode).toBe(202);
    } finally {
      Date.now = realNow;
    }
    expect(enqueued).toHaveLength(1);
  });

  it("refuses ends that are not shas of this view", async () => {
    const { get } = await setup();
    for (const query of [`from=${BASE}`, `from=${BASE}&to=${BASE}`, `from=${BASE}&to=${"c".repeat(40)}`, `from=main&to=${HEAD}`]) {
      const response = await get(`/diffs?${query}`);
      expect([query, response.statusCode, response.json().error]).toEqual([query, 400, "review_view_diff_range"]);
    }
  });

  it("answers 404 without Reporter access, and 409 for a view without a diff", async () => {
    const { store, view, get } = await setup();
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/diffs?from=${BASE}&to=${C1}`, headers: { "x-level": "0" } })).statusCode).toBe(404);
    await store.updateReviewView(view.id, { diff: null });
    expect((await get(`/diffs?from=${BASE}&to=${C1}`)).statusCode).toBe(409);
  });
});

describe("§19.3.5 a comparison's file and its hover slice", () => {
  it("cuts the view's slice to the sides that are the view's own", () => {
    expect(comparisonHoverSlice(SLICE, { newSameAsHead: true, oldSameAsBase: true })).toEqual(SLICE);
    expect(comparisonHoverSlice(SLICE, { newSameAsHead: true, oldSameAsBase: false })).toEqual({ tokens: SLICE.tokens, diagnostics: SLICE.diagnostics });
    expect(comparisonHoverSlice(SLICE, { newSameAsHead: false, oldSameAsBase: true })).toEqual({ tokens: [], diagnostics: [], oldTokens: SLICE.oldTokens });
    expect(comparisonHoverSlice(SLICE, { newSameAsHead: false, oldSameAsBase: false })).toBeUndefined();
  });

  it("serves the file with the slice of the same path in the view, current views only", async () => {
    const { store, view, get } = await setup();
    const diff: DiffSnapshot = { baseSha: C1, startSha: C1, headSha: HEAD, truncated: false, files: [file("f1", "b.ts", { newSameAsHead: true, oldSameAsBase: false })] };
    await store.saveReviewViewDiff({ viewId: view.id, key: reviewViewDiffKey(C1, HEAD), fromSha: C1, toSha: HEAD, status: "READY", diff, map: {} });
    await store.saveReviewViewHover(view.id, { status: "ready", summary: { status: "ready", source: {}, newDiagnostics: 1, newDiagnosticsOutsideDiff: 0 } as never, files: { f2: SLICE } });
    const body = (await get(`/diffs/files/f1?from=${C1}&to=${HEAD}`)).json();
    expect(body).toEqual({ fileId: "f1", hunks: diff.files[0]!.hunks, hover: { tokens: SLICE.tokens, diagnostics: SLICE.diagnostics } });
    expect((await get(`/diffs/files/f9?from=${C1}&to=${HEAD}`)).statusCode).toBe(404);
    expect((await get(`/diffs/files/f1?from=${BASE}&to=${HEAD}`)).statusCode).toBe(404);
  });

  it("maps each side of a rename independently and drops a definition that changed in the requested commit", async () => {
    const { store, view, get } = await setup();
    const diff: DiffSnapshot = { baseSha: BASE, startSha: BASE, headSha: C1, truncated: false, files: [
      file("local", "b.ts", { change: "renamed", oldPath: "a.ts", oldSameAsBase: true, newSameAsHead: true }),
    ] };
    await store.saveReviewViewDiff({ viewId: view.id, key: reviewViewDiffKey(BASE, C1), fromSha: BASE, toSha: C1, status: "READY", diff, map: {} });
    const old = SLICE.oldTokens![0]!;
    const token = SLICE.tokens[0]!;
    await store.saveReviewViewHover(view.id, {
      status: "ready", summary: { status: "ready", source: {}, newDiagnostics: 1, newDiagnosticsOutsideDiff: 0 } as never,
      files: {
        f1: { ...SLICE, oldTokens: [{ ...old, def: { path: "a.ts", fileId: "f1", line: 1, side: "base" } }] },
        f2: { ...SLICE, tokens: [
          { ...token, def: { path: "b.ts", fileId: "f2", line: 2 } },
          { ...token, def: { path: "a.ts", fileId: "f1", line: 2 } },
        ] },
      },
    });
    const { hover } = (await get(`/diffs/files/local?from=${BASE}&to=${C1}`)).json();
    expect(hover.oldTokens).toEqual([{ ...old, def: { path: "a.ts", fileId: "local", line: 1, side: "base" } }]);
    expect(hover.tokens).toEqual([{ ...token, def: { path: "b.ts", fileId: "local", line: 2 } }, token]);
  });
});

describe("§19.3.4 the viewer's partly seen hunks", () => {
  it("parses, sorts and dedupes seenLines, and rejects malformed ones", () => {
    expect(parseViewerUpdate({ seenLines: { "f1.h1": [3, 1, 3], "f2.h1": [] } })).toEqual({ seenLines: { "f1.h1": [1, 3] } });
    for (const seenLines of [[], { "f1.h1": [-1] }, { "f1.h1": [1.5] }, { "f1.h1": "1" }, { "": [1] }]) {
      expect([seenLines, parseViewerUpdate({ seenLines })]).toEqual([seenLines, null]);
    }
  });

  it("stores them with the viewer state", async () => {
    const { view } = await setup();
    const put = await app!.inject({ method: "PUT", url: `/api/review-views/${view.id}/viewer`, headers: { "x-user": "1" }, payload: { seenLines: { "f1.h1": [0] } } });
    expect(put.statusCode).toBe(200);
    expect(put.json().seenLines).toEqual({ "f1.h1": [0] });
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "1" } })).json();
    expect(body.viewer.seenLines).toEqual({ "f1.h1": [0] });
  });
});
