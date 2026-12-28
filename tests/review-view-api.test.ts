import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { NormalizedReviewView, Task } from "../packages/shared/src/index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { REVIEW_VIEW_ACTIONS_AVAILABLE, closeReviewViewsOfLifecycle, registerReviewViewRoutes } from "../apps/server/src/modules/review-view/http/views.ts";
import { fileReviewViewHoverDiffStore, type ReviewViewHoverDiffStore } from "../apps/server/src/modules/review-view/hover-diff-store.ts";
import { reviewViewTaskPayloadOf } from "../apps/server/src/modules/review-view/task.ts";
import { CODE_INDEX_VERSION, CodeIndex } from "../apps/server/src/services/code-index/code-index.ts";
import { InMemoryStore, type ReviewViewRecord } from "../apps/server/src/store.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";

/**
 * review-view-design §6.1 (read API, capabilities, regenerate) and §5.2
 * (closed views are read-only). Access levels are injected per request:
 * header `x-level` is the caller's project access (0 = none), `x-user`
 * signs them in with the given OAuth scopes.
 */

const HEAD = "a".repeat(40);
const content: NormalizedReviewView = {
  schemaVersion: 1,
  batch: { title: "重试索引写入", summary: "摘要" },
  groups: [],
  units: [],
  evidence: [],
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** `runnerRefusal`: the task port's runner environment check refuses with this reason (phase 2 2.0 E2b-2). */
async function setup(env: Record<string, string> = {}, options: { hoverDiffs?: Pick<ReviewViewHoverDiffStore, "remove">; runnerRefusal?: string; loadCodeIndex?: (projectId: number, headSha: string) => Promise<CodeIndex | undefined> } = {}) {
  const store = new InMemoryStore();
  const enqueued: string[] = [];
  const config = loadConfig({ STORE_RETENTION_CLOSED_LIFECYCLE_DAYS: "30", ...env });
  app = Fastify();
  app.addHook("preHandler", async (request) => {
    const scopes = request.headers["x-user"];
    if (typeof scopes === "string") {
      setOauthUser(request, {
        id: 42, username: "dev", scopes: scopes.split(","), accessToken: "t", accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      } satisfies AuthenticatedGitLabUser);
    }
  });
  const levelOf = (request: FastifyRequest): number => Number(request.headers["x-level"] ?? 40);
  registerReviewViewRoutes(app, {
    store,
    tasks: taskEnqueuePort({
      store,
      ...(options.runnerRefusal ? { runnerSupport: async () => ({ status: "rejected" as const, reason: options.runnerRefusal! }) } : {}),
    }),
    config,
    ...(options.hoverDiffs ? { hoverDiffs: options.hoverDiffs } : {}),
    ...(options.loadCodeIndex ? { codeIndexStore: { load: options.loadCodeIndex } } : {}),
    hasProjectAccess: async (request, _projectId, minimum) => levelOf(request) >= minimum,
    enqueueTask: async (taskId) => {
      enqueued.push(taskId);
    },
    getMergeRequest: async () => ({ state: "merged" }),
  });
  await store.upsertMergeRequestLifecycle({
    projectId: 7, mergeRequestIid: 3, generation: 1, containerId: "c", workspacePath: "/w", headSha: HEAD, lastReviewedSha: HEAD, status: "OPEN",
  });
  const review = await store.createTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 7, pathWithNamespace: "group/app" },
    mergeRequest: { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main", webUrl: "https://gitlab.example/mr/3" },
    agent: "claude",
    payload: {},
    headSha: HEAD,
    generation: 1,
  });
  await store.updateTask(review.id, { status: "COMPLETED" });
  const { view } = await store.createReviewView({
    projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: review.id, status: "GENERATING",
  });
  return { store, enqueued, review: review as Task, view, config };
}

async function ready(store: InMemoryStore, view: ReviewViewRecord, patch: Partial<NormalizedReviewView> = {}) {
  return (await store.updateReviewView(view.id, {
    status: "READY",
    viewTaskId: "view-task-1",
    diff: { baseSha: "b", startSha: "s", headSha: HEAD, files: [], truncated: false },
    view: { ...content, ...patch },
    validation: { fatal: [], repairs: [], warnings: [] },
    findingDiscussions: [{ findingIndex: 0, discussionId: "d1", noteUrl: "https://gitlab.example/mr/3#note_1" }],
    stats: { units: 0, humanUnits: 0, hunks: 0, changedLines: 0, evidence: 0, unverified: 0, tokens: 5 },
    readyAt: "2026-11-05T01:00:00.000Z",
  }))!;
}

describe("GET /api/review-views/:id/routes", () => {
  it("loads the index for the readable view's project and head", async () => {
    const loadCodeIndex = vi.fn(async () => new CodeIndex({ version: CODE_INDEX_VERSION, files: {} }, HEAD));
    const { store, view } = await setup({}, { loadCodeIndex });
    await ready(store, view);
    const response = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/routes` });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ready", headSha: HEAD });
    expect(loadCodeIndex).toHaveBeenCalledTimes(1);
    expect(loadCodeIndex).toHaveBeenCalledWith(view.projectId, HEAD);
  });
});

describe("GET /api/review-views/:id", () => {
  it("returns the view with meta, content, capabilities and finding discussions", async () => {
    const { store, view, review } = await setup();
    await ready(store, view);
    const response = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api,write_repository" } });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.view).toEqual({
      id: view.id,
      projectId: 7,
      mergeRequestIid: 3,
      generation: 1,
      headSha: HEAD,
      status: "READY",
      statusReason: null,
      agent: "claude",
      reviewTaskId: review.id,
      viewTaskId: "view-task-1",
      createdAt: view.createdAt,
      readyAt: "2026-11-05T01:00:00.000Z",
      closedAt: null,
      stats: { units: 0, humanUnits: 0, hunks: 0, changedLines: 0, evidence: 0, unverified: 0, tokens: 5 },
      progress: null,
    });
    // approve / adopt stay off until the P3 actions route exists.
    expect(body.capabilities).toEqual({ regenerate: true, approve: false, adopt: false, editViewer: true, comment: true, reply: true });
    expect(body.content.batch.title).toBe("重试索引写入");
    expect(body.diff.headSha).toBe(HEAD);
    expect(body.validation).toEqual({ fatal: [], repairs: [], warnings: [] });
    expect(body.findingDiscussions).toEqual([{ findingIndex: 0, discussionId: "d1", noteUrl: "https://gitlab.example/mr/3#note_1" }]);
    expect(body.mergeRequest).toEqual({
      title: "Retry", webUrl: "https://gitlab.example/mr/3", sourceBranch: "fix", targetBranch: "main", state: "opened",
    });
    expect(body.readOnly).toBe(false);
    // §13.8-1: who is looking, from the OAuth session.
    expect(body.currentUser).toEqual({ username: "dev", name: "dev" });
    expect(body).not.toHaveProperty("expiresAt");
    expect(body).not.toHaveProperty("newer");
  });

  it("reports currentUser as null without a GitLab login", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.currentUser).toBeNull();
    expect(body.capabilities).toMatchObject({ comment: false, reply: false });
  });

  it("computes capabilities from the caller's access", async () => {
    const { store, view } = await setup();
    await ready(store, view, {
      units: [{
        unitId: "u1", title: "t", tier: "suggested", tierReason: "r", hunkIds: [], hunkCount: 0, groupId: "g1",
        narrative: { facts: [], briefed: [], explained: [], guided: [] },
        keyLines: [], blastRadius: [], conflicts: [],
        suggestion: { verdict: "request_changes", items: [{ itemId: "u1.s1", text: "x", evidenceIds: [], findingIndexes: [] }], findingIndexes: [] },
      }],
    });
    const reporter = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-level": "20", "x-user": "read_api" } });
    expect(reporter.json().capabilities).toEqual({ regenerate: false, approve: false, adopt: false, editViewer: true, comment: false, reply: false });
    const writer = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api,write_repository" } });
    // Write OAuth plus suggestion items would allow both, but the actions API does not exist yet.
    expect(REVIEW_VIEW_ACTIONS_AVAILABLE).toBe(false);
    expect(writer.json().capabilities).toEqual({ regenerate: true, approve: false, adopt: false, editViewer: true, comment: true, reply: true });
  });

  it("is a 404 for an unknown id and for a caller without Reporter access", async () => {
    const { view } = await setup();
    expect((await app!.inject({ method: "GET", url: "/api/review-views/missing" })).statusCode).toBe(404);
    const denied = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-level": "10" } });
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).toEqual({ error: "review_view_not_found" });
  });

  it("is a 404 once retention deleted the view", async () => {
    const { store, view } = await setup();
    await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-01-01T00:00:00.000Z" });
    await store.applyRetention({
      terminalTaskCompletedBefore: "2000-01-01T00:00:00.000Z",
      closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
      closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
      promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
      maxLogsPerTask: 1000,
      closedReviewViewClosedBefore: "2026-06-01T00:00:00.000Z",
    });
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).statusCode).toBe(404);
  });

  it("serves a CLOSED view read-only with its expiry, and asks GitLab whether it was merged", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    const lifecycle = (await store.closeMergeRequestLifecycle(7, 3))!;
    expect(lifecycle.status).toBe("CLOSED");
    await closeReviewViewsOfLifecycle(store, lifecycle, { warn: () => {} });

    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api,write_repository" } })).json();

    expect(body.view.status).toBe("CLOSED");
    expect(body.view.closedAt).toBe(lifecycle.closedAt);
    expect(body.readOnly).toBe(true);
    // The review-view TTL (default 15 days), not the 30-day lifecycle TTL.
    expect(body.expiresAt).toBe(new Date(new Date(lifecycle.closedAt!).getTime() + 15 * 86_400_000).toISOString());
    expect(body.content.batch.title).toBe("重试索引写入");
    expect(body.mergeRequest.state).toBe("merged");
    expect(body.capabilities).toEqual({ regenerate: false, approve: false, adopt: false, editViewer: false, comment: false, reply: false });
  });

  it("shows the expiry the retention sweep deletes by, capped at the lifecycle TTL", async () => {
    const expiryOf = async (env: Record<string, string>) => {
      const { store, view } = await setup(env);
      await ready(store, view);
      const lifecycle = (await store.closeMergeRequestLifecycle(7, 3))!;
      await closeReviewViewsOfLifecycle(store, lifecycle, { warn: () => {} });
      const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
      await app!.close();
      app = undefined;
      return (new Date(body.expiresAt).getTime() - new Date(lifecycle.closedAt!).getTime()) / 86_400_000;
    };
    expect(await expiryOf({ STORE_RETENTION_REVIEW_VIEW_DAYS: "7" })).toBe(7);
    // Above the lifecycle TTL (30 in setup) the view would outlive its lifecycle.
    expect(await expiryOf({ STORE_RETENTION_REVIEW_VIEW_DAYS: "45" })).toBe(30);
  });

  it("points at a newer view of the same lifecycle", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = (await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "b".repeat(40), baseSha: "b", startSha: "s", reviewTaskId: "r2", status: "GENERATING",
    })).view;
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.newer).toEqual({ id: newer.id, status: "GENERATING" });

    // §19.2: once the newer view's diff is out, its file view opens before its units.
    await store.updateReviewView(newer.id, { diff: { baseSha: "b", startSha: "s", headSha: "b".repeat(40), files: [], truncated: false } });
    const withFiles = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(withFiles.newer).toEqual({ id: newer.id, status: "GENERATING", files: true });
    const itself = (await app!.inject({ method: "GET", url: `/api/review-views/${newer.id}` })).json();
    expect(itself.view.status).toBe("GENERATING");
    expect(itself.diff.headSha).toBe("b".repeat(40));
    expect(itself).not.toHaveProperty("content");
  });

  it("reports a GENERATING view whose task died as FAILED", async () => {
    const { store, view } = await setup();
    const task = await store.createTask({
      trigger: "MR_REVIEW_VIEW", project: { id: 7, pathWithNamespace: "group/app" },
      mergeRequest: { iid: 3, sourceBranch: "fix", targetBranch: "main" }, agent: "codex", payload: {}, headSha: HEAD, generation: 1,
    });
    await store.updateReviewView(view.id, { viewTaskId: task.id });
    await store.updateTask(task.id, { status: "CANCELLED" });
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.view.status).toBe("FAILED");
    expect(body.capabilities.regenerate).toBe(true);
  });
});

describe("§13.2 groups and progress in GET /api/review-views/:id", () => {
  it("fills in the single g1 group for a view stored before groups existed", async () => {
    const { store, view } = await setup();
    const legacy = { schemaVersion: 1 as const, batch: content.batch, units: [], evidence: [] } as unknown as NormalizedReviewView;
    await store.updateReviewView(view.id, { status: "READY", view: legacy });
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.content.groups).toEqual([{ groupId: "g1", title: "重试索引写入", summary: "摘要", unitIds: [], hunkCount: 0, status: "ok" }]);
  });

  it("fills in the §15 reading order, roles and coverage for a view stored before them", async () => {
    const { store, view } = await setup();
    const unit = (unitId: string) => ({
      unitId, title: unitId, tier: "agentic", tierReason: "", hunkIds: [], hunkCount: 0, groupId: "g1",
      narrative: { facts: [], briefed: [], explained: [], guided: [] }, keyLines: [], blastRadius: [], conflicts: [],
      suggestion: { verdict: "approve", items: [], findingIndexes: [] },
    });
    const legacy = { ...content, units: [unit("u1"), unit("u2")] } as unknown as NormalizedReviewView;
    const diff = {
      baseSha: "b", startSha: "s", headSha: HEAD, truncated: false,
      files: [{
        fileId: "f1", oldPath: null, newPath: "a.png", change: "added", binary: true, generated: false,
        additions: 0, deletions: 0, hunks: [], truncated: false, oldLineCount: null, newLineCount: null,
      }],
    } as const;
    await store.updateReviewView(view.id, { status: "READY", view: legacy, diff: structuredClone(diff) as never });
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.content.readingOrder).toEqual(["u1", "u2"]);
    expect(body.content.units.map((item: { role: string }) => item.role)).toEqual(["core", "core"]);
    expect(body.content.coverage).toEqual({ unassignedFiles: [{ fileId: "f1", path: "a.png", reason: "binary" }], truncatedFiles: [] });
    expect(body.content.layout).toBeUndefined();
  });

  it("reports the batch progress of a generating view", async () => {
    const { store, view } = await setup();
    const groups = [
      { groupId: "g1", title: "服务端", status: "done" as const },
      { groupId: "g2", title: "前端", status: "failed" as const },
      { groupId: "g3", title: "迁移", status: "running" as const },
      { groupId: "g4", title: "文档", status: "pending" as const },
    ];
    await store.updateReviewView(view.id, { progress: { phase: "units", groupsDone: 2, groupsTotal: 4, groups } });
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.view.status).toBe("GENERATING");
    expect(body.view.progress).toEqual({ phase: "units", groupsDone: 2, groupsTotal: 4, groups });
  });
});

describe("§17.1 partial content of a GENERATING view", () => {
  it("serves the published groups and the progress, with approve, adopt and regenerate still off", async () => {
    const { store, view } = await setup();
    const diff = { baseSha: "b", startSha: "s", headSha: HEAD, files: [], truncated: false };
    const partial: NormalizedReviewView = {
      ...content,
      groups: [
        { groupId: "g1", title: "服务端", summary: "", unitIds: ["g1.u1"], hunkCount: 1, status: "ok" },
        { groupId: "g2", title: "前端", summary: "", unitIds: ["g2.p1"], hunkCount: 1, status: "pending" },
      ],
      units: [
        {
          unitId: "g1.u1", groupId: "g1", title: "重试写入", tier: "suggested", tierReason: "r", hunkIds: ["f1.h1"], hunkCount: 1,
          narrative: { facts: [], briefed: [], explained: [], guided: [] }, keyLines: [], blastRadius: [], conflicts: [],
          suggestion: { verdict: "request_changes", items: [{ itemId: "g1.u1.s1", text: "加重试上限", evidenceIds: [], findingIndexes: [] }], findingIndexes: [] },
        },
        {
          unitId: "g2.p1", groupId: "g2", title: "整理中：前端", tier: "human", tierReason: "这一组还在整理中。", hunkIds: ["f2.h1"], hunkCount: 1,
          narrative: { facts: [], briefed: [], explained: [], guided: [] }, keyLines: [], blastRadius: [], conflicts: [],
          suggestion: { verdict: "needs_decision", items: [], findingIndexes: [] }, synthetic: true, placeholder: true,
        },
      ],
    };
    const progress = {
      phase: "units" as const, groupsDone: 1, groupsTotal: 2,
      groups: [{ groupId: "g1", title: "服务端", status: "done" as const }, { groupId: "g2", title: "前端", status: "running" as const }],
    };
    const viewTask = await store.createTask({
      trigger: "MR_REVIEW_VIEW",
      project: { id: 7, pathWithNamespace: "group/app" },
      mergeRequest: { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main", webUrl: "https://gitlab.example/mr/3" },
      agent: "codex",
      payload: {},
      generation: 1,
    });
    await store.updateTask(viewTask.id, { status: "RUNNING" });
    await store.updateReviewView(view.id, { viewTaskId: viewTask.id, diff, view: partial, progress });

    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api,write_repository" } })).json();
    expect(body.view.status).toBe("GENERATING");
    expect(body.view.progress).toEqual(progress);
    expect(body.view.readyAt).toBeNull();
    expect(body.content.groups.map((group: { status: string }) => group.status)).toEqual(["ok", "pending"]);
    expect(body.content.units[1]).toMatchObject({ unitId: "g2.p1", placeholder: true });
    expect(body.diff).toEqual(diff);
    // Only a complete view can be approved, adopted or regenerated; viewer state and comments work on the groups shown.
    expect(body.capabilities).toMatchObject({ approve: false, adopt: false, regenerate: false, editViewer: true, comment: true });

    const regenerate = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate` });
    expect(regenerate.statusCode).toBe(409);
  });
});

describe("§13.4 lazy loading of diff lines", () => {
  const file = (fileId: string, lineCount: number) => ({
    fileId,
    oldPath: `${fileId}.ts`,
    newPath: `${fileId}.ts`,
    change: "modified" as const,
    binary: false,
    generated: false,
    additions: lineCount,
    deletions: 0,
    hunks: [{
      hunkId: `${fileId}.h1`,
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: lineCount,
      header: "",
      lines: Array.from({ length: lineCount }, (_, index) => ({ kind: "add" as const, newLine: index + 1, text: `line ${index + 1}` })),
      trivia: "format" as const,
    }],
    truncated: false,
    oldLineCount: 0,
    newLineCount: lineCount,
  });

  async function withDiff(env: Record<string, string>, lineCounts: number[]) {
    const fixture = await setup(env);
    const diff = { baseSha: "b", startSha: "s", headSha: HEAD, files: lineCounts.map((count, index) => file(`f${index + 1}`, count)), truncated: false };
    await fixture.store.updateReviewView(fixture.view.id, { status: "READY", diff, view: content });
    return { ...fixture, diff };
  }

  it("sends the whole diff up to REVIEW_VIEW_INLINE_DIFF_LINES lines", async () => {
    const { view, diff } = await withDiff({ REVIEW_VIEW_INLINE_DIFF_LINES: "10" }, [4, 6]);
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.diff).toEqual(diff);
    expect(body).not.toHaveProperty("diffLinesOmitted");
  });

  it("leaves hunk lines out above the limit and keeps the structure and trivia", async () => {
    const { view } = await withDiff({ REVIEW_VIEW_INLINE_DIFF_LINES: "10" }, [4, 7]);
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.diffLinesOmitted).toBe(true);
    for (const item of body.diff.files) {
      expect(item.hunks[0]).not.toHaveProperty("lines");
      expect(item.hunks[0]).toMatchObject({ hunkId: `${item.fileId}.h1`, trivia: "format" });
    }
    expect(body.diff.files.map((item: { additions: number }) => item.additions)).toEqual([4, 7]);
  });

  it("sends the §13.9 trivia summary computed from the full lines, also when they are left out", async () => {
    const { view } = await withDiff({ REVIEW_VIEW_INLINE_DIFF_LINES: "10", REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES: "5" }, [4, 7]);
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.diffLinesOmitted).toBe(true);
    expect(body.triviaSummary).toEqual({
      mostlyTrivia: true, whitespace: 0, format: 2, moved: 0, wrap: 0, explainedLines: 11, changedLines: 0, unknownFiles: 0, maxChangedLines: 5,
    });
  });

  it("defaults the limit to 5000 lines", async () => {
    const { view } = await withDiff({}, [5000, 1]);
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.diffLinesOmitted).toBe(true);
  });

  it("serves one file with all its lines from /files/:fileId", async () => {
    const { view, diff } = await withDiff({ REVIEW_VIEW_INLINE_DIFF_LINES: "10" }, [4, 7]);
    const response = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f2` });
    expect(response.statusCode).toBe(200);
    // §13.8-7: `{ fileId, hunks }`, every hunk with its lines.
    expect(response.json()).toEqual({ fileId: "f2", hunks: diff.files[1]!.hunks });
    expect(response.json().hunks.every((hunk: { lines?: unknown[] }) => Array.isArray(hunk.lines))).toBe(true);
  });

  it("guards /files/:fileId like the view: 404 without Reporter access, for an unknown file, and before a diff exists", async () => {
    const { store, view } = await withDiff({}, [3]);
    const denied = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1`, headers: { "x-level": "10" } });
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).toEqual({ error: "review_view_not_found" });
    const unknown = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f9` });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: "review_view_file_not_found" });
    expect((await app!.inject({ method: "GET", url: "/api/review-views/missing/files/f1" })).statusCode).toBe(404);
    await store.updateReviewView(view.id, { diff: null });
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json())
      .toEqual({ error: "review_view_file_not_found" });
  });
});

describe("§18.8.3 hover index in the view and file responses", () => {
  const hoverFile = {
    tokens: [{ line: 1, col: 1, len: 4, hover: "const line: number", def: { path: "f1.ts", line: 1, fileId: "f1" } }],
    diagnostics: [{ line: 1, col: 1, len: 4, severity: "error" as const, code: "TS2322", message: "Type 'number' is not assignable to type 'string'.", source: "tsc" }],
    // §18.8.15 deleted-line tokens travel in the same slice, so the current-view gate covers them too.
    oldTokens: [{ line: 1, col: 1, len: 4, hover: "const gone: number", def: { path: "f1.ts", line: 1, fileId: "f1", side: "base" as const } }],
  };
  const summary = {
    status: "ready" as const,
    source: { ts: { tool: "typescript", version: "5.9.3" } },
    headSha: HEAD,
    newDiagnostics: 1,
    newDiagnosticsOutsideDiff: 0,
    diagnostics: [{ ...hoverFile.diagnostics[0]!, fileId: "f1", path: "f1.ts" }],
    outsideDiffDiagnostics: [],
    unindexedFiles: [],
    indexedFileIds: ["f1"],
    oldSide: { status: "partial" as const, reason: "预算内只补全了部分删除行（1 个文件）" },
  };

  async function readyWithDiff() {
    const fixture = await setup({ REVIEW_VIEW_INLINE_DIFF_LINES: "10" });
    const diff = {
      baseSha: "b",
      startSha: "s",
      headSha: HEAD,
      files: [{
        fileId: "f1", oldPath: "f1.ts", newPath: "f1.ts", change: "modified" as const, binary: false, generated: false,
        additions: 1, deletions: 0, truncated: false, oldLineCount: 0, newLineCount: 1,
        hunks: [{ hunkId: "f1.h1", oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, header: "", lines: [{ kind: "add" as const, newLine: 1, text: "line" }] }],
      }],
      truncated: false,
    };
    await fixture.store.updateReviewView(fixture.view.id, { status: "READY", diff, view: content });
    return fixture;
  }

  it("only a developer can rebuild the current type index, keeping the published review intact", async () => {
    const { store, view, enqueued, review } = await readyWithDiff();
    const url = `/api/review-views/${view.id}`;
    const read = (level: number) => app!.inject({ method: "GET", url, headers: { "x-level": level } });
    const rebuild = (level: number, headSha = HEAD, viewTaskId?: string) => app!.inject({
      method: "POST", url: url + "/rebuild-types", headers: { "x-level": level }, payload: { headSha, viewTaskId },
    });
    expect((await read(20)).json().capabilities.rebuildTypes).toBeUndefined();
    expect((await read(30)).json().capabilities.rebuildTypes).toBe(true);
    const limited = await app!.inject({ method: "GET", url, headers: { "x-level": 30, "x-user": "read_api" } });
    expect(limited.json().capabilities.rebuildTypes).toBeUndefined();
    expect((await rebuild(20)).statusCode).toBe(403);
    expect((await rebuild(30, "stale")).statusCode).toBe(409);
    expect((await rebuild(30, HEAD, "stale-task")).statusCode).toBe(409);
    expect(enqueued).toHaveLength(0);
    const before = await store.getReviewView(view.id);
    expect((await rebuild(30)).statusCode).toBe(202);
    expect((await rebuild(30)).statusCode).toBe(202);
    expect(enqueued).toHaveLength(1);
    expect(await store.getTask(enqueued[0]!)).toMatchObject({
      trigger: "MR_REVIEW_VIEW_HOVER", headSha: HEAD, payload: { reviewViewHover: { viewId: view.id, reviewTaskId: review.id, handoff: "published" } },
    });
    expect((await read(30)).json().hover.status).toBe("pending");
    expect(await store.getReviewView(view.id)).toEqual(before);
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    expect((await rebuild(30)).statusCode).toBe(409);
  });

  it("carries only the summary on the view, and the file's slice on /files/:fileId", async () => {
    const { store, view } = await readyWithDiff();
    await store.saveReviewViewHover(view.id, { status: "ready", summary, files: { f1: hoverFile } });
    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(body.hover).toEqual({ ...summary, updatedAt: expect.any(String) });
    expect(JSON.stringify(body.hover)).not.toContain("tokens");
    const file = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json();
    expect(file.hover).toEqual(hoverFile);
    expect(file.hover.oldTokens[0].def.side).toBe("base");
  });

  it("omits hover while there is no index, and the file slice of a file the index has nothing for", async () => {
    const { store, view } = await readyWithDiff();
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json()).not.toHaveProperty("hover");
    await store.saveReviewViewHover(view.id, { status: "pending", summary: { ...summary, status: "pending", indexedFileIds: [] }, files: {} });
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json().hover.status).toBe("pending");
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json()).not.toHaveProperty("hover");
  });

  it("§18.8.5 a pending row with an active hover task behind it is never read as lost, however long the task queues", async () => {
    const { store, view, review } = await readyWithDiff();
    const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    vi.spyOn(store, "getReviewViewHoverSummary").mockResolvedValue({ ...summary, status: "pending", updatedAt: old });
    const lost = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(lost.hover.status).toBe("unavailable");

    await store.createTask({
      trigger: "MR_REVIEW_VIEW_HOVER",
      project: review.project,
      mergeRequest: review.mergeRequest!,
      agent: review.agent,
      payload: { reviewViewHover: { viewId: view.id, reviewTaskId: review.id } },
      headSha: HEAD,
    });
    const queued = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(queued.hover.status).toBe("pending");
  });

  it("§18.8.5 incremental: a slice written while pending carries hoverPending until its file is final", async () => {
    const { store, view } = await readyWithDiff();
    const pending = { ...summary, status: "pending" as const };
    // Nothing for the file yet: no slice, but still pending.
    await store.saveReviewViewHover(view.id, { status: "pending", summary: { ...pending, finalFileIds: [] }, files: {} });
    const notYet = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json();
    expect(notYet).not.toHaveProperty("hover");
    expect(notYet.hoverPending).toBe(true);
    await store.saveReviewViewHover(view.id, { status: "pending", summary: { ...pending, finalFileIds: [] }, files: { f1: hoverFile } });
    const growing = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json();
    expect(growing.hover).toEqual(hoverFile);
    expect(growing.hoverPending).toBe(true);

    // Done, with nothing: an empty slice, no hoverPending — while the index as a whole is still pending.
    await store.saveReviewViewHover(view.id, { status: "pending", summary: { ...pending, finalFileIds: ["f1"] }, files: { f1: { tokens: [], diagnostics: [] } } });
    const done = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json();
    expect(done.hover).toEqual({ tokens: [], diagnostics: [] });
    expect(done).not.toHaveProperty("hoverPending");

    await store.saveReviewViewHover(view.id, { status: "ready", summary, files: { f1: hoverFile } });
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json()).not.toHaveProperty("hoverPending");
  });

  it("§18.8.17 a file whose diff lines are final says only its unchanged lines may still grow", async () => {
    const { store, view } = await readyWithDiff();
    const pending = { ...summary, status: "pending" as const };
    await store.saveReviewViewHover(view.id, { status: "pending", summary: { ...pending, finalFileIds: [], diffFinalFileIds: ["f1"] }, files: { f1: hoverFile } });
    const diffDone = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json();
    expect(diffDone).toMatchObject({ hover: hoverFile, hoverPending: true, hoverPendingUnchanged: true });
    // Not in diffFinalFileIds: pending as a whole.
    await store.saveReviewViewHover(view.id, { status: "pending", summary: { ...pending, finalFileIds: [] }, files: { f1: hoverFile } });
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json()).not.toHaveProperty("hoverPendingUnchanged");
    await store.saveReviewViewHover(view.id, { status: "pending", summary: { ...pending, finalFileIds: ["f1"], diffFinalFileIds: [] }, files: { f1: hoverFile } });
    const final = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json();
    expect(final).not.toHaveProperty("hoverPending");
    expect(final).not.toHaveProperty("hoverPendingUnchanged");
  });

  it.each(["SUPERSEDED", "CLOSED"] as const)("a %s view serves no hover, even from a row not yet cleaned up", async (status) => {
    const { store, view } = await readyWithDiff();
    await store.saveReviewViewHover(view.id, { status: "ready", summary, files: { f1: hoverFile } });
    await store.updateReviewView(view.id, { status });
    // A leftover the startup cleanup has not reached yet: the API does not even read it.
    const summaryRead = vi.spyOn(store, "getReviewViewHoverSummary").mockResolvedValue({ ...summary, updatedAt: new Date().toISOString() });
    const fileRead = vi.spyOn(store, "getReviewViewHoverFile").mockResolvedValue(hoverFile);
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json()).not.toHaveProperty("hover");
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json()).not.toHaveProperty("hover");
    expect(summaryRead).not.toHaveBeenCalled();
    expect(fileRead).not.toHaveBeenCalled();
  });

  it("a READY view keeps its hover while a newer view generates, failed or was skipped, and loses it once that one is READY", async () => {
    const { store, view } = await readyWithDiff();
    await store.saveReviewViewHover(view.id, { status: "ready", summary, files: { f1: hoverFile } });
    // Views order by createdAt (ms): make the newer one strictly later.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const { view: newer } = await store.createReviewView({
      projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, generation: view.generation,
      headSha: "newer-head", baseSha: "b", startSha: "s", reviewTaskId: view.reviewTaskId, status: "GENERATING",
    });
    for (const status of ["GENERATING", "FAILED", "SKIPPED"] as const) {
      await store.updateReviewView(newer.id, { status });
      const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
      expect(body.newer, status).toEqual({ id: newer.id, status });
      expect(body.hover?.status, status).toBe("ready");
      expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json().hover, status).toEqual(hoverFile);
    }
    // B READY before A's SUPERSEDED is written: A already serves nothing.
    await store.updateReviewView(newer.id, { status: "READY" });
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json()).not.toHaveProperty("hover");
    expect((await app!.inject({ method: "GET", url: `/api/review-views/${view.id}/files/f1` })).json()).not.toHaveProperty("hover");
  });
});

describe("PUT /api/review-views/:id/viewer (§6.1, §15.1.7)", () => {
  const put = (id: string, payload: unknown, headers: Record<string, string> = { "x-user": "api" }) =>
    app!.inject({ method: "PUT", url: `/api/review-views/${id}/viewer`, headers, payload: payload as object });

  it("stores each field sent whole, keeps the others, and returns the state in the next GET", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    const first = await put(view.id, { viewedHunkIds: ["f1.h1", "f1.h2", "f1.h1"], fold: { "f1.h2": "open", "file:f2": "closed" } });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ viewedHunkIds: ["f1.h1", "f1.h2"], decidedUnitIds: [], fold: { "f1.h2": "open", "file:f2": "closed" }, seenLines: {} });

    const second = await put(view.id, { decidedUnitIds: ["u1"], fold: {} });
    expect(second.json()).toEqual({ viewedHunkIds: ["f1.h1", "f1.h2"], decidedUnitIds: ["u1"], fold: {}, seenLines: {} });

    const body = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api" } })).json();
    expect(body.viewer).toEqual({ viewedHunkIds: ["f1.h1", "f1.h2"], decidedUnitIds: ["u1"], fold: {}, seenLines: {} });
    // Another user's state is their own.
    const other = (await app!.inject({ method: "GET", url: `/api/review-views/${view.id}` })).json();
    expect(other.viewer).toBeUndefined();
  });

  it("needs a GitLab login and Reporter access", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    expect((await put(view.id, { viewedHunkIds: [] }, {})).statusCode).toBe(401);
    expect((await put(view.id, { viewedHunkIds: [] }, { "x-user": "api", "x-level": "10" })).statusCode).toBe(404);
    expect((await put("missing", { viewedHunkIds: [] })).statusCode).toBe(404);
  });

  it("answers 409 review_view_closed once the view is CLOSED", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    const lifecycle = (await store.closeMergeRequestLifecycle(7, 3))!;
    await closeReviewViewsOfLifecycle(store, lifecycle, { warn: () => {} });
    const response = await put(view.id, { fold: { "f1.h1": "closed" } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "review_view_closed" });
  });

  it("rejects malformed bodies", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    for (const payload of [
      [],
      { viewedHunkIds: "f1.h1" },
      { viewedHunkIds: [1] },
      { decidedUnitIds: [""] },
      { fold: [] },
      { fold: { "f1.h1": "folded" } },
      { fold: { ["x".repeat(201)]: "open" } },
      { viewedHunkIds: Array.from({ length: 20_001 }, (_, index) => `h${index}`) },
    ]) {
      const response = await put(view.id, payload);
      expect(response.statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
    }
  });
});

describe("GET /api/merge-requests/:projectId/:iid/review-view", () => {
  it("returns the newest view of the current generation", async () => {
    const { store, view } = await setup();
    await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 0, headSha: "old", baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING",
    });
    const response = await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-view" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: view.id, status: "GENERATING" });
  });

  it("only links the requested revision while a task's view is still missing", async () => {
    const { store, view } = await setup();
    const newerHead = "e".repeat(40);
    const baseUrl = "/api/merge-requests/7/3/review-view";
    const { view: earlierGeneration } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 0, headSha: newerHead,
      baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING",
    });
    await store.updateReviewView(earlierGeneration.id, { status: "READY" });

    const missing = await app!.inject({ method: "GET", url: `${baseUrl}?generation=1&headSha=${newerHead}` });
    expect(missing.statusCode).toBe(404);

    const existing = await app!.inject({ method: "GET", url: `${baseUrl}?generation=1&headSha=${HEAD}` });
    expect(existing.statusCode).toBe(200);
    expect(existing.json()).toEqual({ id: view.id, status: "GENERATING" });
  });

  it("is a 404 without a view or without access, and a 400 on a malformed id", async () => {
    await setup();
    expect((await app!.inject({ method: "GET", url: "/api/merge-requests/7/99/review-view" })).statusCode).toBe(404);
    expect((await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-view", headers: { "x-level": "0" } })).statusCode)
      .toBe(404);
    expect((await app!.inject({ method: "GET", url: "/api/merge-requests/x/3/review-view" })).statusCode).toBe(400);
  });

  it("is a 404 when the newest view is an expired tombstone: there is nothing to open (§18.3.1)", async () => {
    const { store, view } = await setup();
    await store.updateReviewView(view.id, { status: "EXPIRED" });
    expect((await app!.inject({ method: "GET", url: "/api/merge-requests/7/3/review-view" })).statusCode).toBe(404);
  });
});

describe("POST /api/review-views/:id/regenerate", () => {
  it("rebinds the same row to a new cold-start task and enqueues it", async () => {
    const { store, view, enqueued, review } = await setup();
    await ready(store, view);
    const response = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate`, headers: { "x-user": "api" } });

    expect(response.statusCode).toBe(202);
    const body = response.json();
    expect(body).toMatchObject({ id: view.id, status: "GENERATING" });
    expect(enqueued).toEqual([body.viewTaskId]);
    const stored = await store.getReviewView(view.id);
    expect(stored).toMatchObject({ status: "GENERATING", viewTaskId: body.viewTaskId });
    expect(stored?.view).toBeUndefined();
    const task = await store.getTask(body.viewTaskId);
    expect(task).toMatchObject({ trigger: "MR_REVIEW_VIEW", agent: "claude", triggerActor: { username: "dev" } });
    expect(reviewViewTaskPayloadOf(task?.payload)).toEqual({ viewId: view.id, reviewTaskId: review.id, coldStart: true, generationTrigger: "regenerate" });
    const audit = await store.listAuditEvents({ taskId: body.viewTaskId });
    expect(audit.map((event) => event.action)).toEqual(["rerun"]);
  });

  it("removes the intermediate Docker handoff across consecutive regenerations", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "review-view-regenerate-handoff-"));
    const hoverDiffs = fileReviewViewHoverDiffStore(root);
    try {
      const { store, view, review } = await setup({}, { hoverDiffs });
      const displayed = await ready(store, view);
      const regenerate = () => app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate` });
      const first = await regenerate();
      expect(first.statusCode).toBe(202);
      const initialProducer: string = first.json().viewTaskId;
      await store.updateReviewView(view.id, { status: "READY" });
      await store.createTask({ trigger: "MR_REVIEW_VIEW_HOVER", project: review.project, mergeRequest: review.mergeRequest!,
        headSha: HEAD, agent: "claude", generation: 1, payload: {
          reviewViewHover: { viewId: view.id, reviewTaskId: review.id, viewTaskId: initialProducer, handoff: "file" },
        } });
      const scope = { viewId: view.id, projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD };
      const firstRef = { ...scope, viewTaskId: initialProducer };
      await hoverDiffs.write(firstRef, displayed.diff!, false);
      const second = await regenerate();
      expect(second.statusCode).toBe(202);
      const secondRef = { ...scope, viewTaskId: second.json().viewTaskId as string };
      await hoverDiffs.write(secondRef, displayed.diff!, false);
      await store.updateReviewView(view.id, { status: "READY" });

      expect((await regenerate()).statusCode).toBe(202);

      await expect(hoverDiffs.read(firstRef, "file")).resolves.toEqual(displayed.diff);
      await expect(hoverDiffs.read(secondRef, "file")).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clears an already published hover index before enqueueing the replacement", async () => {
    const { store, view } = await setup();
    const readyView = await ready(store, view);
    const previous = readyView.viewTaskId!;
    const index = { status: "ready" as const, summary: {
      status: "ready" as const, source: {}, headSha: HEAD, newDiagnostics: 0, newDiagnosticsOutsideDiff: 0,
      diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: ["f1"],
    }, files: { f1: { tokens: [], diagnostics: [] } } };
    expect(await store.saveReviewViewHover(view.id, index, previous)).toBe(true);

    const response = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate` });

    expect(response.statusCode).toBe(202);
    expect(await store.getReviewViewHoverSummary(view.id)).toBeUndefined();
    expect(await store.getReviewViewHoverFile(view.id, "f1")).toBeUndefined();
    expect(await store.saveReviewViewHover(view.id, index, previous)).toBe(false);
  });

  it("needs Developer access", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    const response = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate`, headers: { "x-level": "20" } });
    expect(response.statusCode).toBe(403);
  });

  it("answers 409 review_view_closed for a CLOSED view and for a closed lifecycle", async () => {
    const { store, view } = await setup();
    await ready(store, view);
    await store.closeMergeRequestLifecycle(7, 3);
    const lifecycleClosed = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate` });
    expect(lifecycleClosed.statusCode).toBe(409);
    expect(lifecycleClosed.json()).toEqual({ error: "review_view_closed" });

    await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: new Date().toISOString() });
    const closed = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate` });
    expect(closed.statusCode).toBe(409);
    expect(closed.json()).toEqual({ error: "review_view_closed" });
  });

  it("refuses a view that is still generating or was skipped", async () => {
    const { store, view } = await setup();
    const running = await store.createTask({
      trigger: "MR_REVIEW_VIEW", project: { id: 7, pathWithNamespace: "group/app" },
      mergeRequest: { iid: 3, sourceBranch: "fix", targetBranch: "main" }, agent: "codex", payload: {}, headSha: HEAD, generation: 1,
    });
    await store.updateReviewView(view.id, { viewTaskId: running.id });
    const generating = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate` });
    expect(generating.statusCode).toBe(409);
    expect(generating.json()).toEqual({ error: "review_view_not_regenerable", status: "GENERATING" });

    const skipped = (await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "s".repeat(40), baseSha: "b", startSha: "s", reviewTaskId: "r", status: "SKIPPED",
    })).view;
    const refused = await app!.inject({ method: "POST", url: `/api/review-views/${skipped.id}/regenerate` });
    expect(refused.json()).toEqual({ error: "review_view_not_regenerable", status: "SKIPPED" });
  });

  it("checks the runner environment before the reset: a refusal is a 409 that leaves a READY view and its content as they were (phase 2 2.0 E2b-2)", async () => {
    const reason = "AX 运行环境暂不支持这种任务。";
    const { store, view, enqueued } = await setup({}, { runnerRefusal: reason });
    const before = await ready(store, view);
    const response = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate`, headers: { "x-user": "api" } });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "runner_environment_unsupported", message: reason });
    const stored = await store.getReviewView(view.id);
    expect(stored).toMatchObject({ status: "READY", viewTaskId: "view-task-1" });
    expect(stored?.view).toEqual(before.view);
    expect(stored?.diff).toEqual(before.diff);
    expect(enqueued).toEqual([]);
    expect((await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW")).toEqual([]);
    expect(await store.listAuditEvents({})).toEqual([]);
  });
});

describe("§20.8 POST /api/review-views/:id/opened", () => {
  it("stamps the first open with the reader and leaves later opens alone", async () => {
    const { store, view } = await setup();
    const first = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/opened`, headers: { "x-user": "api", "x-level": "20" } });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ recorded: true });
    const stamped = await store.getReviewView(view.id);
    expect(stamped?.firstOpenedByUserId).toBe(42);
    expect(stamped?.firstOpenedAt).toEqual(expect.any(String));

    const again = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/opened`, headers: { "x-user": "api" } });
    expect(again.json()).toEqual({ recorded: false });
    expect((await store.getReviewView(view.id))?.firstOpenedAt).toBe(stamped?.firstOpenedAt);
  });

  it("records an open without a user when the deployment has no OAuth", async () => {
    const { store, view } = await setup();
    const response = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/opened` });
    expect(response.json()).toEqual({ recorded: true });
    const stamped = await store.getReviewView(view.id);
    expect(stamped?.firstOpenedAt).toEqual(expect.any(String));
    expect(stamped?.firstOpenedByUserId).toBeUndefined();
  });

  it("is a 404 without Reporter access and never counts the bot's own reads", async () => {
    const { store, view } = await setup({ GITLAB_FE_PR_TOKEN_NAME: "dev" });
    expect((await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/opened`, headers: { "x-level": "10" } })).statusCode).toBe(404);
    const bot = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/opened`, headers: { "x-user": "api" } });
    expect(bot.json()).toEqual({ recorded: false });
    expect((await store.getReviewView(view.id))?.firstOpenedAt).toBeUndefined();
  });

  it("marks regenerate runs on the task payload and the row (§20.3)", async () => {
    const { store, view, enqueued } = await setup();
    await ready(store, view);
    const response = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/regenerate`, headers: { "x-user": "api,write_repository" } });
    expect(response.statusCode).toBe(202);
    const task = await store.getTask(enqueued[0]!);
    expect(reviewViewTaskPayloadOf(task?.payload)?.generationTrigger).toBe("regenerate");
    expect((await store.getReviewView(view.id))?.generationTrigger).toBe("regenerate");
  });
});

describe("why a review view did not resume its original review session", () => {
  async function viewWithTask(payload: Record<string, unknown>, failedReason = "AX history unavailable: source_history_not_exported") {
    const env = await setup();
    const task = await env.store.createTask({ trigger: "MR_REVIEW_VIEW", project: { id: 7, pathWithNamespace: "group/app" },
      mergeRequest: { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main", webUrl: "https://gitlab.example/mr/3" },
      agent: "codex", headSha: HEAD, generation: 1, dedupeSuffix: "view-resume",
      payload: { runnerContextReuse: { inheritContext: true, target: "mr_review",
        nativeResume: { attempted: true, succeeded: false, failedReason, fallbackUsed: true } }, ...payload } });
    await ready(env.store, env.view);
    await env.store.updateReviewView(env.view.id, { viewTaskId: task.id, generationTrigger: "immediate" });
    const read = await app!.inject({ method: "GET", url: `/api/review-views/${env.view.id}`, headers: { "x-user": "api" } });
    return read.json().generationInfo as { notResumed?: { reason: string } } | undefined;
  }

  it("tells the page why, in Chinese, for a view task that ran on AX", async () => {
    const info = await viewWithTask({ runnerSandbox: { version: 1, backend: "ax", name: "sandbox", atespace: "ci-agent", image: "runner:1" } });
    expect(info?.notResumed).toEqual({ reason: "评审沙箱里没有可用的会话历史（AX 运行环境特有，source_history_not_exported）" });
  });

  it("tells the page when a Docker view ran without matching history", async () => {
    const info = await viewWithTask({ runnerRoute: "docker" }, "No matching Codex exec session found for previous context in /work");
    expect(info?.notResumed).toEqual({ reason: "找不到可续接的评审会话历史" });
  });
});

describe("§20.5 POST /api/review-views/:id/start and the deferred page", () => {
  async function deferred() {
    const env = await setup();
    await env.store.updateProjectSettings(7, { reviewViewMode: "on", reviewViewTiming: "on_open" });
    await env.store.updateReviewView(env.view.id, { status: "DEFERRED" });
    return env;
  }

  it("tells the page it may start, then starts once and binds the task", async () => {
    const { store, view, enqueued } = await deferred();
    const read = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api", "x-level": "20" } });
    expect(read.json().generationInfo).toEqual({ deferred: { canStart: true } });

    const started = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/start`, headers: { "x-user": "api", "x-level": "20" } });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toEqual({ status: "GENERATING", started: true });
    expect(enqueued).toHaveLength(1);
    const row = (await store.getReviewView(view.id))!;
    expect(row).toMatchObject({ status: "GENERATING", generationTrigger: "open", viewTaskId: enqueued[0], firstOpenedByUserId: 42 });
    expect((await store.getTask(enqueued[0]!))?.triggerActor?.username).toBe("dev");

    const again = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/start`, headers: { "x-user": "api" } });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: "GENERATING", started: false });
    expect(enqueued).toHaveLength(1);

    const generating = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api" } });
    expect(generating.json().generationInfo).toMatchObject({
      trigger: "open",
      triggeredBy: { username: "dev" },
      queued: true,
      estimate: { basis: "default", samples: 0 },
    });
    const [audit] = await store.listAuditEvents({ actions: ["rerun"] });
    expect(audit).toMatchObject({ result: `review_view_start view=${view.id}`, taskId: enqueued[0] });
  });

  it("refuses with the reason once the view was turned off, and the page says so", async () => {
    const { store, view, enqueued } = await deferred();
    await store.updateProjectSettings(7, { reviewViewMode: "off" });
    const read = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api" } });
    expect(read.json().generationInfo.deferred).toMatchObject({ canStart: false, blocked: "disabled", reason: expect.stringContaining("审查视图已关闭") });
    const refused = await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/start`, headers: { "x-user": "api" } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "review_view_disabled" });
    expect(enqueued).toHaveLength(0);
    expect((await store.getReviewView(view.id))?.status).toBe("DEFERRED");
  });

  it("refuses the bot (403) and a reader without access (404)", async () => {
    const { view, enqueued } = await deferred();
    await app!.close();
    app = undefined;
    const env = await setup({ GITLAB_FE_PR_TOKEN_NAME: "dev" });
    await env.store.updateProjectSettings(7, { reviewViewMode: "on" });
    await env.store.updateReviewView(env.view.id, { status: "DEFERRED" });
    expect((await app!.inject({ method: "POST", url: `/api/review-views/${env.view.id}/start`, headers: { "x-user": "api" } })).json())
      .toMatchObject({ error: "bot_cannot_start" });
    expect((await app!.inject({ method: "POST", url: `/api/review-views/${env.view.id}/start`, headers: { "x-level": "10" } })).statusCode).toBe(404);
    expect(env.enqueued).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
    expect(view.id).toEqual(expect.any(String));
  });

  it("closes a DEFERRED view with the never-opened reason", async () => {
    const { store, view } = await deferred();
    await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-11-18T00:00:00.000Z" });
    const read = await app!.inject({ method: "GET", url: `/api/review-views/${view.id}`, headers: { "x-user": "api" } });
    expect(read.json().view).toMatchObject({ status: "CLOSED", statusReason: "MR 已结束，视图从未被打开，未生成。", viewTaskId: null });
    expect((await app!.inject({ method: "POST", url: `/api/review-views/${view.id}/start`, headers: { "x-user": "api" } })).json())
      .toEqual({ status: "CLOSED", started: false });
  });
});
