import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import {
  GitLabRequestError,
  type GitLabMergeRequestDiscussion,
  type GitLabNoteRendering,
} from "../packages/gitlab/src/index.ts";
import type { DiffSnapshot, ReviewViewHoverDef, ReviewViewHoverFile, ReviewViewHoverToken } from "../packages/shared/src/index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerReviewViewCommentRoutes, type ReviewViewCommentsGitLab } from "../apps/server/src/modules/review-view/http/comments.ts";
import { registerReviewViewRoutes } from "../apps/server/src/modules/review-view/http/views.ts";
import { InMemoryStore, type ReviewViewRecord } from "../apps/server/src/store.ts";
import { CODE_INDEX_VERSION, CodeIndex, type CodeIndexStore } from "../apps/server/src/services/code-index/code-index.ts";
import { DEFAULT_LOOKUP_CONFIG, LookupService, type LookupTarget } from "../apps/server/src/modules/review-view/lookup.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";

/**
 * review-view-design §13.5: comment routes forward to GitLab as the signed-in
 * user. `x-level` is the caller's project access (default Maintainer), `x-user`
 * signs them in with the given scopes (id 42, "dev").
 */

const BASE = "b".repeat(40);
const START = "s".repeat(40);
const HEAD = "a".repeat(40);
const ME = 42;

const diff: DiffSnapshot = {
  baseSha: BASE,
  startSha: START,
  headSha: HEAD,
  truncated: false,
  files: [{
    fileId: "f1", oldPath: "src/a.ts", newPath: "src/a.ts", change: "modified", binary: false, generated: false,
    additions: 1, deletions: 1, truncated: false, oldLineCount: 50, newLineCount: 50,
    hunks: [
      {
        hunkId: "f1.h1", oldStart: 10, oldLines: 3, newStart: 10, newLines: 3, header: "",
        lines: [
          { kind: "context", oldLine: 10, newLine: 10, text: "a" },
          { kind: "del", oldLine: 11, text: "b" },
          { kind: "add", newLine: 11, text: "B" },
          { kind: "context", oldLine: 12, newLine: 12, text: "c" },
        ],
      },
      {
        hunkId: "f1.h2", oldStart: 30, oldLines: 1, newStart: 30, newLines: 2, header: "",
        lines: [
          { kind: "context", oldLine: 30, newLine: 30, text: "x" },
          { kind: "add", newLine: 31, text: "y" },
        ],
      },
    ],
  }, {
    fileId: "f2", oldPath: "img/logo.png", newPath: "img/logo.png", change: "modified", binary: true, generated: false,
    additions: 0, deletions: 0, truncated: false, oldLineCount: null, newLineCount: null, hunks: [],
  }, {
    fileId: "f3", oldPath: null, newPath: "dist/bundle.zip", change: "added", binary: true, generated: false,
    additions: 0, deletions: 0, truncated: false, oldLineCount: null, newLineCount: null, hunks: [],
  }],
};

type Call = [string, ...unknown[]];

class FakeGitLab implements ReviewViewCommentsGitLab {
  calls: Call[] = [];
  head = HEAD;
  discussions: GitLabMergeRequestDiscussion[] = [];
  renderings: GitLabNoteRendering[] = [];
  drafts: Awaited<ReturnType<ReviewViewCommentsGitLab["listMergeRequestDraftNotes"]>> = [];
  noteAuthor: { id?: number; username?: string } = { id: ME, username: "dev" };
  awards: Awaited<ReturnType<ReviewViewCommentsGitLab["listMergeRequestNoteAwardEmoji"]>> = [];
  /** Thrown by the next call whose name matches. */
  failures = new Map<string, unknown>();
  uploaded?: { body: string; contentType: string; contentLength?: string };

  private record(name: string, ...args: unknown[]): void {
    this.calls.push([name, ...args]);
    const failure = this.failures.get(name);
    if (failure) throw failure;
  }

  names(): string[] {
    return this.calls.map(([name]) => name);
  }

  getMergeRequest = async (projectId: number | string, iid: number) => {
    this.record("getMergeRequest", projectId, iid);
    return { sha: this.head, diff_refs: { base_sha: BASE, start_sha: START, head_sha: this.head } };
  };
  getProject = async (projectId: number | string) => {
    this.record("getProject", projectId);
    return { id: 7, path_with_namespace: "group/app" };
  };
  createMergeRequestNote: ReviewViewCommentsGitLab["createMergeRequestNote"] = async (request) => {
    this.record("createMergeRequestNote", request);
    return { id: 600 };
  };
  getMergeRequestNote = async (projectId: number | string, iid: number, noteId: number | string) => {
    this.record("getMergeRequestNote", projectId, iid, noteId);
    return { id: Number(noteId), author: this.noteAuthor };
  };
  listAllMergeRequestDiscussions = async (projectId: number | string, iid: number) => {
    this.record("listAllMergeRequestDiscussions", projectId, iid);
    return this.discussions;
  };
  listMergeRequestNoteRenderings = async (projectPath: string, iid: number) => {
    this.record("listMergeRequestNoteRenderings", projectPath, iid);
    return this.renderings;
  };
  createMergeRequestDiscussion: ReviewViewCommentsGitLab["createMergeRequestDiscussion"] = async (request) => {
    this.record("createMergeRequestDiscussion", request);
    return { id: "d-new", notes: [{ id: 501 }] };
  };
  createMergeRequestDiscussionNote: ReviewViewCommentsGitLab["createMergeRequestDiscussionNote"] = async (request) => {
    this.record("createMergeRequestDiscussionNote", request);
    return { id: 502 };
  };
  updateMergeRequestNote: ReviewViewCommentsGitLab["updateMergeRequestNote"] = async (request) => {
    this.record("updateMergeRequestNote", request);
  };
  deleteMergeRequestNote: ReviewViewCommentsGitLab["deleteMergeRequestNote"] = async (request) => {
    this.record("deleteMergeRequestNote", request);
  };
  resolveMergeRequestDiscussion = async (projectId: number | string, iid: number, discussionId: string, resolved: boolean) => {
    this.record("resolveMergeRequestDiscussion", projectId, iid, discussionId, resolved);
  };
  listMergeRequestDraftNotes = async (projectId: number | string, iid: number) => {
    this.record("listMergeRequestDraftNotes", projectId, iid);
    return this.drafts;
  };
  createMergeRequestDraftNote: ReviewViewCommentsGitLab["createMergeRequestDraftNote"] = async (request) => {
    this.record("createMergeRequestDraftNote", request);
    return { id: 77 };
  };
  getMergeRequestDraftNote = async (projectId: number | string, iid: number, draftId: number | string) => {
    this.record("getMergeRequestDraftNote", projectId, iid, draftId);
    return this.drafts.find((draft) => String(draft.id) === String(draftId)) ?? { id: Number(draftId) };
  };
  updateMergeRequestDraftNote: ReviewViewCommentsGitLab["updateMergeRequestDraftNote"] = async (projectId, iid, draftId, body, position) => {
    this.record("updateMergeRequestDraftNote", projectId, iid, draftId, body, position);
    return { id: Number(draftId) };
  };
  deleteMergeRequestDraftNote = async (projectId: number | string, iid: number, draftId: number | string) => {
    this.record("deleteMergeRequestDraftNote", projectId, iid, draftId);
  };
  bulkPublishMergeRequestDraftNotes = async (projectId: number | string, iid: number) => {
    this.record("bulkPublishMergeRequestDraftNotes", projectId, iid);
  };
  listMergeRequestNoteAwardEmoji = async (projectId: number | string, iid: number, noteId: number | string) => {
    this.record("listMergeRequestNoteAwardEmoji", projectId, iid, noteId);
    return this.awards;
  };
  createMergeRequestNoteAwardEmoji = async (projectId: number | string, iid: number, noteId: number | string, name: string) => {
    this.record("createMergeRequestNoteAwardEmoji", projectId, iid, noteId, name);
    return { id: 1, name };
  };
  deleteMergeRequestNoteAwardEmoji = async (projectId: number | string, iid: number, noteId: number | string, awardId: number | string) => {
    this.record("deleteMergeRequestNoteAwardEmoji", projectId, iid, noteId, awardId);
  };
  uploadProjectFile = async (projectId: number | string, body: AsyncIterable<Uint8Array>, contentType: string, contentLength?: string) => {
    let text = "";
    for await (const chunk of body) text += Buffer.from(chunk).toString("utf8");
    this.uploaded = { body: text, contentType, ...(contentLength ? { contentLength } : {}) };
    this.record("uploadProjectFile", projectId);
    return { alt: "shot", url: "/uploads/abc/shot.png", full_path: "/-/project/7/uploads/abc/shot.png", markdown: "![shot](/uploads/abc/shot.png)" };
  };
  downloads = new Map<string, { contentType: string; body: string }>();
  downloadProjectUpload = async (projectId: number | string, secret: string, filename: string) => {
    this.record("downloadProjectUpload", projectId, secret, filename);
    const found = this.downloads.get(`${secret}/${filename}`);
    if (!found) throw new GitLabRequestError(404, JSON.stringify({ message: "404 Not found" }));
    return { body: new Blob([found.body]).stream(), contentType: found.contentType, contentLength: String(Buffer.byteLength(found.body)) };
  };
  blobs = new Map<string, { contentType: string; body: string; omitLength?: boolean }>();
  cancelled = 0;
  downloadProjectFileRaw = async (projectId: number | string, filePath: string, ref: string) => {
    this.record("downloadProjectFileRaw", projectId, filePath, ref);
    const found = this.blobs.get(`${ref}:${filePath}`);
    if (!found) throw new GitLabRequestError(404, JSON.stringify({ message: "404 File Not Found" }));
    const bytes = new TextEncoder().encode(found.body);
    let offset = 0;
    // Two bytes at a time, and records a cancelled download: an oversized blob must not be left half-read.
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        if (offset >= bytes.length) controller.close();
        else controller.enqueue(bytes.slice(offset, offset + 2));
        offset += 2;
      },
      cancel: () => {
        this.cancelled += 1;
      },
    });
    return {
      body,
      contentType: found.contentType,
      ...(found.omitLength ? {} : { contentLength: String(Buffer.byteLength(found.body)) }),
    };
  };
  renderMarkdown = async (text: string, project: string) => {
    this.record("renderMarkdown", text, project);
    return `<p>${text}</p>`;
  };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup(options: { status?: ReviewViewRecord["status"]; withDiff?: boolean; blobMaxBytes?: number; hoverCacheRoot?: string; codeIndex?: CodeIndex; loadIndex?: CodeIndexStore["load"]; native?: boolean; lookup?: LookupService } = {}) {
  const store = new InMemoryStore();
  const gitlab = new FakeGitLab();
  const tokens: string[] = [];
  app = Fastify();
  app.addHook("preHandler", async (request) => {
    const scopes = request.headers["x-user"];
    if (typeof scopes === "string") {
      setOauthUser(request, {
        id: ME, username: "dev", scopes: scopes.split(","), accessToken: "user-token", accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      } satisfies AuthenticatedGitLabUser);
    }
  });
  const hasProjectAccess = async (request: FastifyRequest, _projectId: number, minimum: number) =>
    Number(request.headers["x-level"] ?? 40) >= minimum;
  registerReviewViewRoutes(app, { store, tasks: taskEnqueuePort({ store }), config: loadConfig({}), hasProjectAccess, enqueueTask: async () => {} });
  registerReviewViewCommentRoutes(app, {
    store,
    hasProjectAccess,
    gitlabForUser: (user) => {
      tokens.push(user.accessToken);
      return gitlab;
    },
    botUsername: "Bot",
    ...(options.blobMaxBytes ? { blobMaxBytes: options.blobMaxBytes } : {}),
    ...(options.hoverCacheRoot ? { hoverCacheRoot: options.hoverCacheRoot } : {}),
    ...(options.codeIndex || options.loadIndex
      ? { codeIndexStore: { load: options.loadIndex ?? (async (_projectId: number, headSha: string) => (headSha === options.codeIndex!.headSha ? options.codeIndex : undefined)) } as unknown as CodeIndexStore }
      : {}),
    ...(options.native ? { nativeSymbolProjects: new Set([7]) } : {}),
    ...(options.lookup ? { lookup: options.lookup } : {}),
  });
  await store.upsertMergeRequestLifecycle({
    projectId: 7, mergeRequestIid: 3, generation: 1, containerId: "c", workspacePath: "/w", headSha: HEAD, lastReviewedSha: HEAD, status: "OPEN",
  });
  const { view: created } = await store.createReviewView({
    projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: BASE, startSha: START, reviewTaskId: "review-1", status: "GENERATING",
  });
  const view = (await store.updateReviewView(created.id, {
    status: options.status ?? "READY",
    ...(options.withDiff === false ? {} : { diff }),
  }))!;
  return { store, gitlab, tokens, view };
}

const WRITER = { "x-user": "api,write_repository" };
const READER = { "x-user": "read_api" };

function inject(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = WRITER) {
  return app!.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
}

const comment = (overrides: Record<string, unknown> = {}) => ({
  headSha: HEAD, anchor: { hunkId: "f1.h1", side: "new", line: 11 }, body: "这里要处理空值", draft: false, ...overrides,
});

describe("GET /api/review-views/:id/discussions", () => {
  it("returns the MR's positioned discussions with anchors, GitLab HTML, awards and canEdit", async () => {
    const { view, gitlab, tokens } = await setup();
    gitlab.discussions = [
      {
        id: "d1",
        notes: [
          {
            id: 11, type: "DiffNote", body: "**问题**", resolvable: true, resolved: false,
            created_at: "2026-11-05T01:00:00Z", updated_at: "2026-11-05T02:00:00Z",
            author: { id: 1126, username: "bot", name: "Bot", avatar_url: "https://gitlab.example/a.png" },
            position: { base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: "src/a.ts", new_path: "src/a.ts", new_line: 11 },
          },
          { id: 12, type: "DiffNote", body: "已修", resolvable: true, resolved: false, author: { id: ME, username: "dev", name: "Dev" } },
          { id: 13, system: true, body: "changed this line", author: { id: 1, username: "x" } },
        ],
      },
      {
        id: "d2",
        notes: [{
          id: 21, type: "DiffNote", body: "旧提交上的评论", resolvable: true, resolved: true,
          author: { id: 5, username: "alice", name: "Alice" },
          position: { base_sha: BASE, start_sha: START, head_sha: "c".repeat(40), old_path: "src/a.ts", new_path: "src/a.ts", new_line: 3 },
        }],
      },
      // MR-level notes have no position and are not shown on the diff.
      { id: "d3", individual_note: true, notes: [{ id: 31, body: "LGTM", author: { id: 5, username: "alice" } }] },
    ];
    gitlab.renderings = [
      { noteId: "11", bodyHtml: "<p><strong>问题</strong></p>", url: "https://gitlab.example/mr/3#note_11", awards: [{ name: "thumbsup", username: "dev" }, { name: "thumbsup", username: "alice" }] },
      { noteId: "12", bodyHtml: "<p>已修</p>", url: "https://gitlab.example/mr/3#note_12", awards: [] },
      { noteId: "21", bodyHtml: "<p>旧提交上的评论</p>", awards: [{ name: "eyes", username: "alice" }] },
    ];

    const response = await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, READER);

    expect(response.statusCode).toBe(200);
    expect(tokens).toEqual(["user-token"]);
    expect(gitlab.calls).toContainEqual(["listMergeRequestNoteRenderings", "group/app", 3]);
    expect(response.json().currentUser).toEqual({ username: "dev", name: "dev" });
    expect(response.json().discussions).toEqual([
      {
        discussionId: "d1",
        resolvable: true,
        resolved: false,
        outdated: false,
        anchor: { hunkId: "f1.h1", side: "new", line: 11 },
        file: { fileId: "f1" },
        path: { oldPath: "src/a.ts", newPath: "src/a.ts" },
        notes: [
          {
            noteId: "11",
            author: { id: 1126, username: "bot", name: "Bot", avatarUrl: "https://gitlab.example/a.png", bot: true },
            bodyHtml: "<p><strong>问题</strong></p>",
            body: "**问题**",
            createdAt: "2026-11-05T01:00:00Z",
            updatedAt: "2026-11-05T02:00:00Z",
            webUrl: "https://gitlab.example/mr/3#note_11",
            canEdit: false,
            resolvable: true,
            resolved: false,
            awards: [{ name: "thumbsup", count: 2, mine: true }],
          },
          expect.objectContaining({ noteId: "12", canEdit: true, bodyHtml: "<p>已修</p>", awards: [], author: { id: ME, username: "dev", name: "Dev", bot: false } }),
        ],
      },
      expect.objectContaining({
        discussionId: "d2", resolved: true, outdated: true, file: { fileId: "f1" },
        originalPosition: { oldPath: "src/a.ts", newPath: "src/a.ts", newLine: 3, headSha: "c".repeat(40) },
        notes: [expect.objectContaining({ noteId: "21", awards: [{ name: "eyes", count: 1, mine: false }] })],
      }),
    ]);
    expect(response.json().discussions[1]).not.toHaveProperty("anchor");
    expect(response.json().discussions[0]).not.toHaveProperty("originalPosition");
  });

  it("skips the GraphQL rendering call when nothing is positioned", async () => {
    const { view, gitlab } = await setup();
    gitlab.discussions = [{ id: "d3", notes: [{ id: 31, body: "LGTM" }] }];
    const response = await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, READER);
    expect(response.json()).toEqual({ currentUser: { username: "dev", name: "dev" }, discussions: [] });
    expect(gitlab.names()).toEqual(["listAllMergeRequestDiscussions"]);
  });

  it("keeps a deleted note's original base commit instead of attaching it to a same-numbered replacement", async () => {
    const { view, gitlab } = await setup();
    const baseSha = "d".repeat(40);
    gitlab.discussions = [{ id: "old", notes: [{ id: 32, type: "DiffNote", body: "Original line",
      position: { old_path: "src/a.ts", new_path: "src/a.ts", old_line: 11, base_sha: baseSha,
        start_sha: START, head_sha: "e".repeat(40) } }] }];
    const response = await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, READER);
    expect(response.json().discussions[0]).toMatchObject({ outdated: true, originalPosition: { oldLine: 11, baseSha } });
    expect(response.json().discussions[0]).not.toHaveProperty("anchor");
  });

  it("is readable on a CLOSED view", async () => {
    const { view } = await setup({ status: "CLOSED" });
    expect((await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, READER)).statusCode).toBe(200);
  });

  it("needs a GitLab login, and answers 404 to callers who cannot read the view", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, {})).statusCode).toBe(401);
    const hidden = await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, { ...READER, "x-level": "10" });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json()).toEqual({ error: "review_view_not_found" });
    expect((await inject("GET", "/api/review-views/nope/discussions", undefined, READER)).statusCode).toBe(404);
    expect(gitlab.calls).toEqual([]);
  });

  it("passes GitLab's 4xx through and turns 5xx into 502", async () => {
    const { view, gitlab } = await setup();
    gitlab.failures.set("listAllMergeRequestDiscussions", new GitLabRequestError(403, JSON.stringify({ message: "403 Forbidden" })));
    const forbidden = await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, READER);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ error: "gitlab_request_failed", gitlabStatus: 403, message: "403 Forbidden" });

    gitlab.failures.set("listAllMergeRequestDiscussions", new GitLabRequestError(500, "<html>boom</html>"));
    expect((await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, READER)).statusCode).toBe(502);

    gitlab.failures.set("listAllMergeRequestDiscussions", new Error("socket hang up"));
    const down = await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, READER);
    expect(down.statusCode).toBe(502);
    expect(down.json().error).toBe("gitlab_unavailable");

    gitlab.failures.set("listAllMergeRequestDiscussions", new GitLabRequestError(401, "{}"));
    expect((await inject("GET", `/api/review-views/${view.id}/discussions`, undefined, READER)).json().error).toBe("gitlab_login_required");
  });
});

describe("GET /api/review-views/:id/drafts", () => {
  it("maps the user's drafts: new comments onto the diff, replies by discussion", async () => {
    const { view, gitlab } = await setup();
    gitlab.drafts = [
      {
        id: 1, note: "草稿：行评论", resolve_discussion: false,
        position: { base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: "src/a.ts", new_path: "src/a.ts", old_line: 11 },
      },
      { id: 2, note: "草稿：回复", discussion_id: "d1", resolve_discussion: true },
      {
        id: 3, note: "草稿：旧提交",
        position: { base_sha: BASE, start_sha: START, head_sha: "c".repeat(40), old_path: "src/a.ts", new_path: "src/a.ts", new_line: 2 },
      },
    ];
    const response = await inject("GET", `/api/review-views/${view.id}/drafts`, undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      {
        draftId: "1", body: "草稿：行评论", anchor: { hunkId: "f1.h1", side: "old", line: 11 }, file: { fileId: "f1" },
        path: { oldPath: "src/a.ts", newPath: "src/a.ts" }, outdated: false, resolveDiscussion: false,
      },
      { draftId: "2", body: "草稿：回复", discussionId: "d1", outdated: false, resolveDiscussion: true },
      {
        draftId: "3", body: "草稿：旧提交", file: { fileId: "f1" }, path: { oldPath: "src/a.ts", newPath: "src/a.ts" }, outdated: true,
        originalPosition: { oldPath: "src/a.ts", newPath: "src/a.ts", newLine: 2, headSha: "c".repeat(40) }, resolveDiscussion: false,
      },
    ]);
  });

  it("carries drafts written on an earlier view onto the updated view when their lines remain", async () => {
    const { store, gitlab } = await setup();
    const OLD_HEAD = "a".repeat(40);
    const NEW_HEAD = "e".repeat(40);
    const oldDiff: DiffSnapshot = {
      baseSha: BASE, startSha: START, headSha: OLD_HEAD, truncated: false,
      files: [{
        fileId: "f1", oldPath: "src/a.ts", newPath: "src/a.ts", change: "modified", binary: false, generated: false,
        additions: 2, deletions: 1, truncated: false, oldLineCount: 30, newLineCount: 31,
        hunks: [{
          hunkId: "f1.h1", oldStart: 10, oldLines: 3, newStart: 10, newLines: 4, header: "",
          lines: [
            { kind: "context", oldLine: 10, newLine: 10, text: "a" },
            { kind: "del", oldLine: 11, text: "b" },
            { kind: "add", newLine: 11, text: "B" },
            { kind: "add", newLine: 12, text: "C" },
            { kind: "context", oldLine: 12, newLine: 13, text: "d" },
          ],
        }],
      }],
    };
    const { view: oldView } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: OLD_HEAD, baseSha: BASE, startSha: START, reviewTaskId: "review-old", status: "GENERATING",
    });
    await store.updateReviewView(oldView.id, { status: "SUPERSEDED", diff: oldDiff });

    const newDiff: DiffSnapshot = {
      baseSha: BASE, startSha: START, headSha: NEW_HEAD, truncated: false,
      lineage: { fromViewId: oldView.id, fromHeadSha: OLD_HEAD, same: {}, changedFrom: { "f1.h1": ["f1.h1"] }, heads: [OLD_HEAD] },
      files: [{
        fileId: "f1", oldPath: "src/a.ts", newPath: "src/a.ts", change: "modified", binary: false, generated: false,
        additions: 2, deletions: 1, truncated: false, oldLineCount: 30, newLineCount: 34,
        hunks: [{
          hunkId: "f1.h1", oldStart: 10, oldLines: 3, newStart: 13, newLines: 4, header: "",
          lines: [
            { kind: "context", oldLine: 10, newLine: 13, text: "a" },
            { kind: "del", oldLine: 11, text: "b" },
            { kind: "add", newLine: 14, text: "B" },
            { kind: "add", newLine: 15, text: "C_UPDATED" },
            { kind: "context", oldLine: 12, newLine: 16, text: "d" },
          ],
        }],
      }],
    };
    const { view: newView } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: NEW_HEAD, baseSha: BASE, startSha: START, reviewTaskId: "review-new", status: "GENERATING",
    });
    await store.updateReviewView(newView.id, { status: "READY", diff: newDiff });

    const gap = { base_sha: BASE, start_sha: START, head_sha: OLD_HEAD, old_path: "src/a.ts", new_path: "src/a.ts", old_line: 19, new_line: 20 };
    gitlab.drafts = [
      {
        id: 10, note: "未改动的行应保留",
        position: { base_sha: BASE, start_sha: START, head_sha: OLD_HEAD, old_path: "src/a.ts", new_path: "src/a.ts", new_line: 11 },
      },
      {
        id: 11, note: "已改写的行应过期",
        position: { base_sha: BASE, start_sha: START, head_sha: OLD_HEAD, old_path: "src/a.ts", new_path: "src/a.ts", new_line: 12 },
      },
      { id: 12, note: "展开区的草稿", position: gap },
    ];
    const response = await inject("GET", `/api/review-views/${newView.id}/drafts`, undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      {
        draftId: "10", body: "未改动的行应保留", anchor: { hunkId: "f1.h1", side: "new", line: 14 }, file: { fileId: "f1" },
        path: { oldPath: "src/a.ts", newPath: "src/a.ts" }, outdated: false, resolveDiscussion: false,
      },
      {
        draftId: "11", body: "已改写的行应过期", file: { fileId: "f1" },
        path: { oldPath: "src/a.ts", newPath: "src/a.ts" }, outdated: true,
        originalPosition: { oldPath: "src/a.ts", newPath: "src/a.ts", newLine: 12, headSha: OLD_HEAD }, resolveDiscussion: false,
      },
      expect.objectContaining({ draftId: "12", outdated: false, anchor: { fileId: "f1", side: "new", line: 23 } }),
    ]);

    gitlab.discussions = [
      {
        id: "d-carried",
        notes: [{
          id: 91, body: "发布后也应保留", resolvable: true, resolved: false,
          author: { id: ME, username: "dev", name: "Dev" },
          position: { base_sha: BASE, start_sha: START, head_sha: OLD_HEAD, old_path: "src/a.ts", new_path: "src/a.ts", new_line: 11 },
        }],
      },
      {
        id: "d-gap",
        notes: [{
          id: 92, body: "展开区的多行讨论",
          position: { ...gap, line_range: { start: { old_line: 17, new_line: 18 }, end: { old_line: 19, new_line: 20 } } },
        }],
      },
    ];
    const discussionsRes = await inject("GET", `/api/review-views/${newView.id}/discussions`, undefined, READER);
    expect(discussionsRes.statusCode).toBe(200);
    expect(discussionsRes.json().discussions).toEqual([
      expect.objectContaining({
        discussionId: "d-carried",
        outdated: false,
        anchor: { hunkId: "f1.h1", side: "new", line: 14 },
        file: { fileId: "f1" },
      }),
      expect.objectContaining({
        discussionId: "d-gap", outdated: false, anchor: { fileId: "f1", side: "new", line: 21, endLine: 23 },
      }),
    ]);
  });
});

describe("POST /api/review-views/:id/comments", () => {
  it("creates a positioned discussion as the user after checking the MR head", async () => {
    const { view, gitlab, tokens } = await setup();
    const response = await inject("POST", `/api/review-views/${view.id}/comments`, comment());
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ draft: false, discussionId: "d-new", noteId: "501" });
    expect(tokens).toEqual(["user-token"]);
    expect(gitlab.calls).toEqual([
      ["getMergeRequest", 7, 3],
      ["createMergeRequestDiscussion", {
        projectId: 7, mergeRequestIid: 3, body: "这里要处理空值",
        position: { baseSha: BASE, startSha: START, headSha: HEAD, oldPath: "src/a.ts", newPath: "src/a.ts", newLine: 11 },
      }],
    ]);
  });

  it("stores a GitLab draft note when draft is true", async () => {
    const { view, gitlab } = await setup();
    const response = await inject("POST", `/api/review-views/${view.id}/comments`, comment({ draft: true, anchor: { hunkId: "f1.h1", side: "old", line: 10 } }));
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ draft: true, draftId: "77" });
    expect(gitlab.calls[1]).toEqual(["createMergeRequestDraftNote", {
      projectId: 7, mergeRequestIid: 3, body: "这里要处理空值",
      position: { baseSha: BASE, startSha: START, headSha: HEAD, oldPath: "src/a.ts", newPath: "src/a.ts", oldLine: 10, newLine: 10 },
    }]);
  });

  it("sends a multi-line comment as line_range", async () => {
    const { view, gitlab } = await setup();
    const response = await inject("POST", `/api/review-views/${view.id}/comments`, comment({
      anchor: { hunkId: "f1.h1", side: "new", line: 10, endLine: 12 },
      body: "```suggestion:-2+0\nfixed\n```",
    }));
    expect(response.statusCode).toBe(201);
    const request = gitlab.calls[1]![1] as { position: { newLine: number; oldLine: number; lineRange: { start: { type: string }; end: { type: string } } } };
    expect(request.position).toMatchObject({ oldLine: 12, newLine: 12, lineRange: { start: { type: "old", oldLine: 10, newLine: 10 }, end: { type: "old", oldLine: 12, newLine: 12 } } });
  });

  it.each([
    ["a range across hunks", { anchor: { hunkId: "f1.h1", side: "new", line: 10, endLine: 31 } }, "range_crosses_hunk"],
    ["a line outside the hunk", { anchor: { hunkId: "f1.h1", side: "new", line: 20 } }, "line_not_found"],
    ["an unknown hunk", { anchor: { hunkId: "f9.h1", side: "new", line: 1 } }, "hunk_not_found"],
    ["a malformed anchor", { anchor: { hunkId: "f1.h1", side: "left", line: 1 } }, "invalid_anchor"],
    ["an empty body", { body: "  \n" }, "invalid_body"],
    ["a body over GitLab's limit", { body: "x".repeat(1_000_001) }, "body_too_long"],
    ["a missing draft flag", { draft: undefined }, "invalid_request"],
  ])("rejects %s with 400 and writes nothing", async (_name, overrides, error) => {
    const { view, gitlab } = await setup();
    const response = await inject("POST", `/api/review-views/${view.id}/comments`, comment(overrides));
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe(error);
    expect(gitlab.calls).toEqual([]);
  });

  it("answers 409 review_view_stale when the request, the view or the MR head moved on", async () => {
    const { store, view, gitlab } = await setup();
    const stale = await inject("POST", `/api/review-views/${view.id}/comments`, comment({ headSha: "c".repeat(40) }));
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: "review_view_stale", headSha: HEAD });

    gitlab.head = "d".repeat(40);
    const moved = await inject("POST", `/api/review-views/${view.id}/comments`, comment());
    expect(moved.statusCode).toBe(409);
    expect(moved.json()).toEqual({ error: "review_view_stale", headSha: HEAD, currentHeadSha: "d".repeat(40) });
    expect(gitlab.names()).toEqual(["getMergeRequest"]);

    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    expect((await inject("POST", `/api/review-views/${view.id}/comments`, comment())).json().error).toBe("review_view_stale");
  });

  it("answers 409 review_view_not_ready without a diff to anchor on", async () => {
    const { view } = await setup({ status: "FAILED", withDiff: false });
    expect((await inject("POST", `/api/review-views/${view.id}/comments`, comment())).json().error).toBe("review_view_not_ready");
  });

  it("answers 409 review_view_closed on a CLOSED view or an ended lifecycle", async () => {
    const closed = await setup({ status: "CLOSED" });
    const response = await inject("POST", `/api/review-views/${closed.view.id}/comments`, comment());
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "review_view_closed" });

    await app!.close();
    const ended = await setup();
    await ended.store.closeMergeRequestLifecycle(7, 3);
    expect((await inject("POST", `/api/review-views/${ended.view.id}/comments`, comment())).json()).toEqual({ error: "review_view_closed" });
    expect(ended.gitlab.calls).toEqual([]);
  });

  it("needs a login with the write scope", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("POST", `/api/review-views/${view.id}/comments`, comment(), {})).statusCode).toBe(401);
    const readOnly = await inject("POST", `/api/review-views/${view.id}/comments`, comment(), READER);
    expect(readOnly.statusCode).toBe(403);
    expect(readOnly.json().error).toBe("gitlab_write_scope_required");
    expect((await inject("POST", `/api/review-views/${view.id}/comments`, comment(), { ...WRITER, "x-level": "0" })).statusCode).toBe(404);
    expect(gitlab.calls).toEqual([]);
  });
});

describe("replies and resolving", () => {
  it("replies immediately or as a draft, also on a superseded view", async () => {
    const { store, view, gitlab } = await setup();
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    const now = await inject("POST", `/api/review-views/${view.id}/discussions/abc123/notes`, { body: "收到" });
    expect(now.statusCode).toBe(201);
    expect(now.json()).toEqual({ draft: false, discussionId: "abc123", noteId: "502" });
    const later = await inject("POST", `/api/review-views/${view.id}/discussions/abc123/notes`, { body: "稍后", draft: true });
    expect(later.json()).toEqual({ draft: true, draftId: "77" });
    expect(gitlab.calls).toEqual([
      ["createMergeRequestDiscussionNote", { projectId: 7, mergeRequestIid: 3, discussionId: "abc123", body: "收到" }],
      ["createMergeRequestDraftNote", { projectId: 7, mergeRequestIid: 3, body: "稍后", inReplyToDiscussionId: "abc123" }],
    ]);
  });

  it("refuses replies on a CLOSED view", async () => {
    const { view } = await setup({ status: "CLOSED" });
    expect((await inject("POST", `/api/review-views/${view.id}/discussions/abc123/notes`, { body: "x" })).statusCode).toBe(409);
  });

  it("rejects malformed discussion ids before calling GitLab", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("POST", `/api/review-views/${view.id}/discussions/not-hex!/notes`, { body: "x" })).json().error).toBe("invalid_discussion_id");
    expect(gitlab.calls).toEqual([]);
  });

  it("resolves and reopens discussions, also on a superseded view", async () => {
    const { store, view, gitlab } = await setup();
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    expect((await inject("PUT", `/api/review-views/${view.id}/discussions/abc123`, { resolved: true })).json()).toEqual({ discussionId: "abc123", resolved: true });
    await inject("PUT", `/api/review-views/${view.id}/discussions/abc123`, { resolved: false });
    expect(gitlab.calls).toEqual([
      ["resolveMergeRequestDiscussion", 7, 3, "abc123", true],
      ["resolveMergeRequestDiscussion", 7, 3, "abc123", false],
    ]);
    expect((await inject("PUT", `/api/review-views/${view.id}/discussions/abc123`, { resolved: "yes" })).statusCode).toBe(400);
  });

  it("passes GitLab's 404 for an unknown discussion through", async () => {
    const { view, gitlab } = await setup();
    gitlab.failures.set("resolveMergeRequestDiscussion", new GitLabRequestError(404, JSON.stringify({ message: "404 Not found" })));
    const response = await inject("PUT", `/api/review-views/${view.id}/discussions/abc123`, { resolved: true });
    expect(response.statusCode).toBe(404);
    expect(response.json().message).toBe("404 Not found");
  });
});

describe("editing and deleting notes", () => {
  it("edits and deletes the user's own note", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("PUT", `/api/review-views/${view.id}/notes/12`, { body: "改过了" })).json()).toEqual({ noteId: "12" });
    expect((await inject("DELETE", `/api/review-views/${view.id}/notes/12`)).statusCode).toBe(204);
    expect(gitlab.calls).toEqual([
      ["getMergeRequestNote", 7, 3, "12"],
      ["updateMergeRequestNote", { projectId: 7, mergeRequestIid: 3, noteId: "12", body: "改过了" }],
      ["getMergeRequestNote", 7, 3, "12"],
      ["deleteMergeRequestNote", { projectId: 7, mergeRequestIid: 3, noteId: "12" }],
    ]);
  });

  it("edits a published line comment in place: only the note's body, never a new discussion", async () => {
    const { view, gitlab } = await setup();
    await inject("PUT", `/api/review-views/${view.id}/notes/12`, { body: "改过了" });
    expect(gitlab.names()).toEqual(["getMergeRequestNote", "updateMergeRequestNote"]);
    expect(Object.keys(gitlab.calls[1]![1] as object).sort()).toEqual(["body", "mergeRequestIid", "noteId", "projectId"]);
  });

  it("refuses someone else's note with 403, even where GitLab would let a maintainer", async () => {
    const { view, gitlab } = await setup();
    gitlab.noteAuthor = { id: 5, username: "alice" };
    const edit = await inject("PUT", `/api/review-views/${view.id}/notes/12`, { body: "x" });
    expect(edit.statusCode).toBe(403);
    expect(edit.json().error).toBe("not_note_author");
    expect((await inject("DELETE", `/api/review-views/${view.id}/notes/12`)).statusCode).toBe(403);
    expect(gitlab.names()).toEqual(["getMergeRequestNote", "getMergeRequestNote"]);
  });

  it("answers 404 for a note GitLab does not know and 400 for a malformed id", async () => {
    const { view, gitlab } = await setup();
    gitlab.failures.set("getMergeRequestNote", new GitLabRequestError(404, JSON.stringify({ message: "404 Note Not Found" })));
    expect((await inject("PUT", `/api/review-views/${view.id}/notes/12`, { body: "x" })).statusCode).toBe(404);
    expect((await inject("DELETE", `/api/review-views/${view.id}/notes/abc`)).statusCode).toBe(400);
  });

  it("is read-only on a CLOSED view", async () => {
    const { view, gitlab } = await setup({ status: "CLOSED" });
    expect((await inject("PUT", `/api/review-views/${view.id}/notes/12`, { body: "x" })).statusCode).toBe(409);
    expect((await inject("DELETE", `/api/review-views/${view.id}/notes/12`)).statusCode).toBe(409);
    expect(gitlab.calls).toEqual([]);
  });
});

describe("drafts", () => {
  it("runs a review: draft comments, edit one, drop one, publish all", async () => {
    const { view, gitlab } = await setup();
    await inject("POST", `/api/review-views/${view.id}/comments`, comment({ draft: true }));
    await inject("POST", `/api/review-views/${view.id}/discussions/abc123/notes`, { body: "回复草稿", draft: true });
    expect((await inject("PUT", `/api/review-views/${view.id}/drafts/77`, { body: "改写" })).json()).toEqual({ draftId: "77" });
    expect((await inject("DELETE", `/api/review-views/${view.id}/drafts/78`)).statusCode).toBe(204);
    expect((await inject("POST", `/api/review-views/${view.id}/drafts/publish`)).statusCode).toBe(204);
    expect(gitlab.names()).toEqual([
      "getMergeRequest",
      "createMergeRequestDraftNote",
      "createMergeRequestDraftNote",
      "getMergeRequestDraftNote",
      "updateMergeRequestDraftNote",
      "deleteMergeRequestDraftNote",
      "bulkPublishMergeRequestDraftNotes",
    ]);
    expect(gitlab.calls.at(-1)).toEqual(["bulkPublishMergeRequestDraftNotes", 7, 3]);
  });

  // GitLab's draft edit overwrites `position` with the request's (none → plain MR comment).
  describe("editing a draft keeps it where it was written", () => {
    it("sends a single-line draft's own position back with the new text", async () => {
      const position = { base_sha: BASE, start_sha: START, head_sha: HEAD, position_type: "text", old_path: "src/a.ts", new_path: "src/a.ts", new_line: 11 };
      const { view, gitlab } = await setup();
      gitlab.drafts = [{ id: 77, note: "原文", position }];
      expect((await inject("PUT", `/api/review-views/${view.id}/drafts/77`, { body: "改写" })).statusCode).toBe(200);
      expect(gitlab.calls).toEqual([
        ["getMergeRequestDraftNote", 7, 3, "77"],
        ["updateMergeRequestDraftNote", 7, 3, "77", "改写", position],
      ]);
    });

    it("keeps a multi-line draft's line_range", async () => {
      const position = {
        base_sha: BASE, start_sha: START, head_sha: HEAD, position_type: "text", old_path: "src/a.ts", new_path: "src/a.ts", new_line: 12,
        line_range: {
          start: { line_code: "abc_10_10", type: "old", old_line: 10, new_line: 10 },
          end: { line_code: "abc_13_12", type: "new", new_line: 12 },
        },
      };
      const { view, gitlab } = await setup();
      gitlab.drafts = [{ id: 78, note: "多行", position }];
      await inject("PUT", `/api/review-views/${view.id}/drafts/78`, { body: "改写" });
      expect(gitlab.calls.at(-1)).toEqual(["updateMergeRequestDraftNote", 7, 3, "78", "改写", position]);
    });

    it("keeps the draft's original shas after the MR moved on, on a SUPERSEDED view too", async () => {
      const older = "c".repeat(40);
      const position = { base_sha: BASE, start_sha: START, head_sha: older, position_type: "text", old_path: "src/a.ts", new_path: "src/a.ts", old_line: 11 };
      const { view, gitlab } = await setup({ status: "SUPERSEDED" });
      gitlab.head = "d".repeat(40);
      gitlab.drafts = [{ id: 79, note: "旧提交上的草稿", position }];
      expect((await inject("PUT", `/api/review-views/${view.id}/drafts/79`, { body: "改写" })).statusCode).toBe(200);
      expect(gitlab.calls).toEqual([
        ["getMergeRequestDraftNote", 7, 3, "79"],
        ["updateMergeRequestDraftNote", 7, 3, "79", "改写", position],
      ]);
    });

    it("sends no position for a reply draft", async () => {
      const { view, gitlab } = await setup();
      gitlab.drafts = [{ id: 80, note: "回复", discussion_id: "d1", position: null }];
      expect((await inject("PUT", `/api/review-views/${view.id}/drafts/80`, { body: "改写" })).json()).toEqual({ draftId: "80" });
      expect(gitlab.calls.at(-1)).toEqual(["updateMergeRequestDraftNote", 7, 3, "80", "改写", null]);
    });

    it("does not touch the draft when GitLab cannot find it", async () => {
      const { view, gitlab } = await setup();
      gitlab.failures.set("getMergeRequestDraftNote", new GitLabRequestError(404, JSON.stringify({ message: "404 Not found" })));
      expect((await inject("PUT", `/api/review-views/${view.id}/drafts/81`, { body: "改写" })).statusCode).toBe(404);
      expect(gitlab.names()).toEqual(["getMergeRequestDraftNote"]);
    });
  });

  it("publishes on a superseded view but not on a CLOSED one", async () => {
    const superseded = await setup({ status: "SUPERSEDED" });
    expect((await inject("POST", `/api/review-views/${superseded.view.id}/drafts/publish`)).statusCode).toBe(204);
    await app!.close();
    const closed = await setup({ status: "CLOSED" });
    expect((await inject("POST", `/api/review-views/${closed.view.id}/drafts/publish`)).statusCode).toBe(409);
  });

  it("rejects malformed draft ids and empty bodies", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("PUT", `/api/review-views/${view.id}/drafts/x1`, { body: "a" })).statusCode).toBe(400);
    expect((await inject("PUT", `/api/review-views/${view.id}/drafts/1`, { body: "" })).statusCode).toBe(400);
    expect(gitlab.calls).toEqual([]);
  });
});

describe("POST /api/review-views/:id/uploads", () => {
  const boundary = "----ciagentboundary";
  const multipart = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="shot.png"',
    "Content-Type: image/png",
    "",
    "PNGDATA",
    `--${boundary}--`,
    "",
  ].join("\r\n");

  it("streams the multipart body to GitLab untouched and returns GitLab's markdown", async () => {
    const { view, gitlab } = await setup();
    const response = await app!.inject({
      method: "POST",
      url: `/api/review-views/${view.id}/uploads`,
      headers: { ...WRITER, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipart,
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      markdown: "![shot](/uploads/abc/shot.png)", url: "/uploads/abc/shot.png", alt: "shot", fullPath: "/-/project/7/uploads/abc/shot.png",
    });
    expect(gitlab.uploaded).toEqual({
      body: multipart, contentType: `multipart/form-data; boundary=${boundary}`, contentLength: String(Buffer.byteLength(multipart)),
    });
  });

  it("returns GitLab's own refusal, e.g. a file over its size limit", async () => {
    const { view, gitlab } = await setup();
    gitlab.failures.set("uploadProjectFile", new GitLabRequestError(413, JSON.stringify({ message: "File is too large (12 MiB). Please upload files smaller than 10 MiB." })));
    const response = await app!.inject({
      method: "POST",
      url: `/api/review-views/${view.id}/uploads`,
      headers: { ...WRITER, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipart,
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({
      error: "gitlab_request_failed", gitlabStatus: 413, message: "File is too large (12 MiB). Please upload files smaller than 10 MiB.",
    });
  });

  it("wants multipart and the write scope", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("POST", `/api/review-views/${view.id}/uploads`, { file: "x" })).statusCode).toBe(415);
    const readOnly = await app!.inject({
      method: "POST",
      url: `/api/review-views/${view.id}/uploads`,
      headers: { ...READER, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipart,
    });
    expect(readOnly.statusCode).toBe(403);
    expect(gitlab.calls).toEqual([]);
  });
});

describe("GET /api/review-views/:id/attachments/:secret/:filename", () => {
  const SECRET = "0123456789abcdef0123456789abcdef";

  it("streams an image of the MR's project with the reader's token, sandboxed and uncached", async () => {
    const { view, gitlab, tokens } = await setup();
    gitlab.downloads.set(`${SECRET}/截图 1.png`, { contentType: "image/png", body: "PNGDATA" });
    const response = await inject("GET", `/api/review-views/${view.id}/attachments/${SECRET}/${encodeURIComponent("截图 1.png")}`, undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("PNGDATA");
    expect(tokens).toEqual(["user-token"]);
    expect(gitlab.calls).toEqual([["downloadProjectUpload", 7, SECRET, "截图 1.png"]]);
    expect(response.headers).toMatchObject({
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent("截图 1.png")}`,
    });
    expect(String(response.headers["content-security-policy"])).toMatch(/^sandbox;/);
  });

  it("makes anything but an image a download", async () => {
    const { view, gitlab } = await setup();
    gitlab.downloads.set(`${SECRET}/page.html`, { contentType: "text/html", body: "<script>alert(1)</script>" });
    const response = await inject("GET", `/api/review-views/${view.id}/attachments/${SECRET}/page.html`, undefined, READER);
    expect(response.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(String(response.headers["content-security-policy"])).toMatch(/^sandbox;/);
  });

  it("passes GitLab's 404 through and rejects malformed secrets before calling it", async () => {
    const { view, gitlab } = await setup();
    const missing = await inject("GET", `/api/review-views/${view.id}/attachments/${SECRET}/gone.png`, undefined, READER);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: "gitlab_request_failed", gitlabStatus: 404 });
    gitlab.calls = [];
    expect((await inject("GET", `/api/review-views/${view.id}/attachments/not-hex/x.png`, undefined, READER)).statusCode).toBe(400);
    expect(gitlab.calls).toEqual([]);
  });

  it("needs a login and read access to the view, but works on a CLOSED one", async () => {
    const { view } = await setup({ status: "CLOSED" });
    expect((await inject("GET", `/api/review-views/${view.id}/attachments/${SECRET}/a.png`, undefined, {})).statusCode).toBe(401);
    expect((await inject("GET", `/api/review-views/${view.id}/attachments/${SECRET}/a.png`, undefined, { ...READER, "x-level": "10" })).statusCode).toBe(404);
    expect((await inject("GET", `/api/review-views/${view.id}/attachments/${SECRET}/a.png`, undefined, READER)).statusCode).toBe(404);
  });
});

describe("GET /api/review-views/:id/files/:fileId/blob", () => {
  it("streams a binary image at the view's head with the reader's token, typed by extension and sandboxed", async () => {
    const { view, gitlab, tokens } = await setup();
    gitlab.blobs.set(`${HEAD}:img/logo.png`, { contentType: "text/html", body: "PNGDATA" });
    const response = await inject("GET", `/api/review-views/${view.id}/files/f2/blob`, undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("PNGDATA");
    expect(tokens).toEqual(["user-token"]);
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "img/logo.png", HEAD]]);
    // GitLab's own type is ignored: the extension decides.
    expect(response.headers).toMatchObject({
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      "content-disposition": "inline; filename*=UTF-8''logo.png",
    });
    expect(String(response.headers["content-security-policy"])).toMatch(/^sandbox;/);
  });

  it("reads the old side at the base sha", async () => {
    const { view, gitlab } = await setup();
    gitlab.blobs.set(`${BASE}:img/logo.png`, { contentType: "image/png", body: "OLD" });
    const response = await inject("GET", `/api/review-views/${view.id}/files/f2/blob?side=old`, undefined, READER);
    expect(response.body).toBe("OLD");
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "img/logo.png", BASE]]);
  });

  it("only serves binary files with an image extension, on the side that exists", async () => {
    const { view, gitlab } = await setup();
    for (const url of ["files/f3/blob", "files/f1/blob", "files/f9/blob", "files/f2/blob?side=both"]) {
      const response = await inject("GET", `/api/review-views/${view.id}/${url}`, undefined, READER);
      expect(response.statusCode, url).toBe(url.endsWith("both") ? 400 : 404);
    }
    expect(gitlab.calls).toEqual([]);
  });

  it("refuses a blob over the size limit, by content-length or while streaming", async () => {
    const { view, gitlab } = await setup({ blobMaxBytes: 4 });
    gitlab.blobs.set(`${HEAD}:img/logo.png`, { contentType: "image/png", body: "PNGDATA" });
    const declared = await inject("GET", `/api/review-views/${view.id}/files/f2/blob`, undefined, READER);
    expect(declared.statusCode).toBe(413);
    expect(declared.json()).toMatchObject({ error: "review_view_blob_too_large", maxBytes: 4 });
    expect(gitlab.cancelled).toBe(1);
    gitlab.blobs.set(`${HEAD}:img/logo.png`, { contentType: "image/png", body: "PNGDATA", omitLength: true });
    const undeclared = await inject("GET", `/api/review-views/${view.id}/files/f2/blob`, undefined, READER);
    expect(undeclared.statusCode).toBe(413);
    expect(gitlab.cancelled).toBe(2);
    gitlab.blobs.set(`${HEAD}:img/logo.png`, { contentType: "image/png", body: "PNG", omitLength: true });
    const small = await inject("GET", `/api/review-views/${view.id}/files/f2/blob`, undefined, READER);
    expect(small.statusCode).toBe(200);
    expect(small.body).toBe("PNG");
    expect(small.headers["content-length"]).toBe("3");
  });

  it("passes GitLab's refusal through and needs a login", async () => {
    const { view } = await setup();
    const missing = await inject("GET", `/api/review-views/${view.id}/files/f2/blob`, undefined, READER);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: "gitlab_request_failed", gitlabStatus: 404 });
    expect((await inject("GET", `/api/review-views/${view.id}/files/f2/blob`, undefined, {})).statusCode).toBe(401);
  });
});

describe("GET /api/review-views/:id/files/:fileId/lines", () => {
  const text = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `line ${from + index}`);

  it("reads a range at the view's head with the reader's token, uncached", async () => {
    const { view, gitlab, tokens } = await setup();
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text });
    const response = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=11&end=20`, undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ start: 11, end: 20, totalLines: 30, lines: lines(11, 20) });
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(tokens).toEqual(["user-token"]);
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/a.ts", HEAD]]);
  });

  it("reads the old side at the base sha", async () => {
    const { view, gitlab } = await setup();
    gitlab.blobs.set(`${BASE}:src/a.ts`, { contentType: "text/plain", body: "old 1\r\nold 2" });
    const response = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?side=old&start=1&end=2`, undefined, READER);
    // No final newline still ends the last line; CR stays, as in the diff's own lines.
    expect(response.json()).toEqual({ start: 1, end: 2, totalLines: 2, lines: ["old 1\r", "old 2"] });
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/a.ts", BASE]]);
  });

  it("clamps a range that runs past either end of the file", async () => {
    const { view, gitlab } = await setup();
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text });
    const tail = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=25&end=44`, undefined, READER);
    expect(tail.json()).toEqual({ start: 25, end: 30, totalLines: 30, lines: lines(25, 30) });
    const head = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=-5&end=3`, undefined, READER);
    expect(head.json()).toEqual({ start: 1, end: 3, totalLines: 30, lines: lines(1, 3) });
    const past = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=31&end=50`, undefined, READER);
    expect(past.json()).toEqual({ start: 31, end: 30, totalLines: 30, lines: [] });
  });

  it("takes at most 200 lines a request and refuses malformed ranges before reading", async () => {
    const { view, gitlab } = await setup();
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text });
    const full = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=200`, undefined, READER);
    expect(full.statusCode).toBe(200);
    gitlab.calls.length = 0;
    const tooMany = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=201`, undefined, READER);
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json()).toMatchObject({ error: "range_too_large", maxLines: 200 });
    for (const query of ["start=5&end=4", "start=1", "start=a&end=3", "start=1.5&end=3", "start=1&end=3&side=both"]) {
      const response = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?${query}`, undefined, READER);
      expect(response.statusCode, query).toBe(400);
    }
    expect(gitlab.calls).toEqual([]);
  });

  it("§19.3.5 reads a comparison's file at the comparison's own ends", async () => {
    const { view, gitlab, store } = await setup();
    const FROM = "1".repeat(40);
    const TO = "2".repeat(40);
    const file = { fileId: "f1", oldPath: "src/z.ts", newPath: "src/z.ts", change: "modified" as const, binary: false, generated: false, additions: 1, deletions: 0, hunks: [], truncated: false, oldLineCount: 30, newLineCount: 30 };
    await store.saveReviewViewDiff({ viewId: view.id, key: `range:${FROM}..${TO}`, fromSha: FROM, toSha: TO, status: "READY", diff: { baseSha: FROM, startSha: FROM, headSha: TO, files: [file], truncated: false }, map: {} });
    gitlab.blobs.set(`${TO}:src/z.ts`, { contentType: "text/plain", body: text });
    gitlab.blobs.set(`${FROM}:src/z.ts`, { contentType: "text/plain", body: "old 1\n" });
    const fresh = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=2&from=${FROM}&to=${TO}`, undefined, READER);
    expect(fresh.json()).toEqual({ start: 1, end: 2, totalLines: 30, lines: lines(1, 2) });
    const old = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?side=old&start=1&end=1&from=${FROM}&to=${TO}`, undefined, READER);
    expect(old.json()).toEqual({ start: 1, end: 1, totalLines: 1, lines: ["old 1"] });
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/z.ts", TO], ["downloadProjectFileRaw", 7, "src/z.ts", FROM]]);
    // A comparison not computed, or ends that are not shas.
    expect((await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=2&from=${TO}&to=${FROM}`, undefined, READER)).statusCode).toBe(404);
    expect((await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=2&from=main&to=${TO}`, undefined, READER)).statusCode).toBe(400);
  });

  it("404s binary files, missing sides and files outside the diff", async () => {
    const { view, gitlab } = await setup();
    for (const url of ["files/f2/lines", "files/f3/lines?side=old", "files/f9/lines"]) {
      const response = await inject("GET", `/api/review-views/${view.id}/${url}${url.includes("?") ? "&" : "?"}start=1&end=2`, undefined, READER);
      expect(response.statusCode, url).toBe(404);
      expect(response.json(), url).toEqual({ error: "review_view_file_not_found" });
    }
    expect(gitlab.calls).toEqual([]);
    // Text in the diff, binary at the sha: still not served as lines.
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "application/octet-stream", body: "a\u0000b\n" });
    expect((await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=2`, undefined, READER)).statusCode).toBe(404);
  });

  it("refuses a file over the size limit, by content-length or while streaming", async () => {
    const { view, gitlab } = await setup({ blobMaxBytes: 8 });
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text });
    const declared = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=2`, undefined, READER);
    expect(declared.statusCode).toBe(413);
    expect(declared.json()).toEqual({ error: "review_view_file_too_large", maxBytes: 8 });
    expect(gitlab.cancelled).toBe(1);
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text, omitLength: true });
    const undeclared = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=2`, undefined, READER);
    expect(undeclared.statusCode).toBe(413);
    expect(gitlab.cancelled).toBe(2);
  });

  it("needs a login and Reporter access, and passes GitLab's refusal through", async () => {
    const { view } = await setup();
    const url = `/api/review-views/${view.id}/files/f1/lines?start=1&end=2`;
    const missing = await inject("GET", url, undefined, READER);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: "gitlab_request_failed", gitlabStatus: 404 });
    expect((await inject("GET", url, undefined, {})).statusCode).toBe(401);
    const guest = await inject("GET", url, undefined, { ...READER, "x-level": "10" });
    expect(guest.statusCode).toBe(404);
    expect(guest.json()).toEqual({ error: "review_view_not_found" });
  });

  it("stays readable on a closed view", async () => {
    const { view, gitlab } = await setup({ status: "CLOSED" });
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text });
    const response = await inject("GET", `/api/review-views/${view.id}/files/f1/lines?start=1&end=1`, undefined, READER);
    expect(response.json()).toEqual({ start: 1, end: 1, totalLines: 30, lines: ["line 1"] });
  });
});

describe("GET /api/review-views/:id/definition (§18.8.14)", () => {
  const text = (count: number, label = "line") => Array.from({ length: count }, (_, index) => `${label} ${index + 1}`).join("\n") + "\n";
  const lines = (from: number, to: number, label = "line") => Array.from({ length: to - from + 1 }, (_, index) => `${label} ${from + index}`);
  const tok = (def?: ReviewViewHoverDef) => ({ line: 11, col: 1, len: 1, hover: "x", ...(def ? { def } : {}) });
  const slice: ReviewViewHoverFile & { oldTokens: ReviewViewHoverToken[] } = {
    tokens: [
      tok({ path: "src/a.ts", line: 50, startLine: 48, endLine: 60, fileId: "f1" }),
      tok({ path: "src/util.ts", line: 5 }),
      tok({ path: "debounce.d.ts", line: 18, startLine: 16, endLine: 19, external: "lodash-es@4.17.21", snippet: "lodash-es@4.17.21/debounce.d.ts:18" }),
      tok({ path: "x.d.ts", line: 3, external: "vue@3.5.0" }),
      tok(),
      tok({ path: "y.d.ts", line: 3, external: "vue@3.5.0", snippet: "not-stored" }),
      tok({ path: "src/long.ts", line: 400, startLine: 395, endLine: 900 }),
    ],
    diagnostics: [],
    symbols: { s1: { name: "Options", kind: "interface", text: "interface Options {}", def: { path: "src/types.ts", line: 3, startLine: 1, endLine: 8 } } },
    oldTokens: [tok({ path: "src/a.ts", line: 7, side: "base" } as ReviewViewHoverDef)],
  };
  const snippet = { start: 16, lines: ["/** Debounces. */", "export declare function debounce<T>(", "  fn: T,", "): T;"], elidedAt: 3, commentOmitted: 2 };
  const summary = {
    status: "ready" as const, source: {}, headSha: HEAD, newDiagnostics: 0, newDiagnosticsOutsideDiff: 0,
    diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: ["f1"],
  };
  const setupPeek = async (options: Parameters<typeof setup>[0] = {}) => {
    const context = await setup(options);
    await context.store.saveReviewViewHover(context.view.id, {
      status: "ready", summary, files: { f1: slice }, snippets: { "lodash-es@4.17.21/debounce.d.ts:18": snippet },
    });
    return context;
  };
  const url = (viewId: string, query: string) => `/api/review-views/${viewId}/definition?${query}`;

  it("§18.8.21 serves a stored component documentation page by its key; 404 for an unknown key", async () => {
    const context = await setup();
    const key = "@demo/ui@1.0.0#DemoModal";
    const doc = {
      component: "DemoModal", package: "@demo/ui", title: "Modal", props: [], events: [], slots: [],
      source: { kind: "configured" as const, url: "http://docs.internal/components/modal.md" },
      blocks: [{ kind: "paragraph" as const, text: "模态框" }],
    };
    await context.store.saveReviewViewHover(context.view.id, { status: "ready", summary, files: { f1: slice }, docs: { [key]: doc } });
    const response = await inject("GET", `/api/review-views/${context.view.id}/component-docs/${encodeURIComponent(key)}`, undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toEqual(doc);
    const missing = await inject("GET", `/api/review-views/${context.view.id}/component-docs/${encodeURIComponent("@demo/ui@1.0.0#Other")}`, undefined, READER);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "component_doc_unavailable", reason: "missing" });
  });

  it("a def in the diff: the def's own file at the head, around the declaration, with the reader's token, uncached", async () => {
    const { view, gitlab, tokens } = await setupPeek();
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text(100) });
    const response = await inject("GET", url(view.id, "fileId=f1&side=new&token=0"), undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toEqual({
      origin: "diff", path: "src/a.ts", side: "new", sha: HEAD, fileId: "f1",
      declStart: 48, declEnd: 60, nameLine: 50,
      // [48 − 10, max(60, 50 + 20) + 10]
      start: 38, end: 80, totalLines: 100, lines: lines(38, 80),
    });
    expect(tokens).toEqual(["user-token"]);
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/a.ts", HEAD]]);
  });

  it("a def elsewhere in the repo: origin repo, the name line as the declaration, clipped to the file", async () => {
    const { view, gitlab } = await setupPeek();
    gitlab.blobs.set(`${HEAD}:src/util.ts`, { contentType: "text/plain", body: text(12) });
    const response = await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER);
    expect(response.json()).toEqual({
      origin: "repo", path: "src/util.ts", side: "new", sha: HEAD,
      declStart: 5, declEnd: 5, nameLine: 5, start: 1, end: 12, totalLines: 12, lines: lines(1, 12),
    });
  });

  it("a dependency def answers with its stored snippet, without GitLab; start/end are ignored", async () => {
    const { view, gitlab } = await setupPeek();
    for (const query of ["fileId=f1&token=2", "fileId=f1&token=2&start=1&end=5"]) {
      const response = await inject("GET", url(view.id, query), undefined, READER);
      expect(response.statusCode, query).toBe(200);
      expect(response.json(), query).toEqual({
        origin: "dependency", path: "debounce.d.ts", external: "lodash-es@4.17.21", side: "new",
        declStart: 16, declEnd: 19, nameLine: 18, start: 16, end: 19, lines: snippet.lines, elidedAt: 3, commentOmitted: 2,
      });
    }
    expect(gitlab.calls).toEqual([]);
  });

  it("404 definition_unavailable: no_source for a dependency without a stored snippet, no_def for a token without a def or out of range", async () => {
    const { view, gitlab } = await setupPeek();
    for (const [query, reason] of [
      ["fileId=f1&token=3", "no_source"],
      ["fileId=f1&token=5", "no_source"],
      ["fileId=f1&token=4", "no_def"],
      ["fileId=f1&token=99", "no_def"],
      ["fileId=f9&token=0", "no_def"],
      ["fileId=f1&token=0&symbol=missing", "no_def"],
      ["fileId=f1&token=0&symbol=constructor", "no_def"],
      ["fileId=f1&side=old&token=5", "no_def"],
    ] as const) {
      const response = await inject("GET", url(view.id, query), undefined, READER);
      expect(response.statusCode, query).toBe(404);
      expect(response.json(), query).toEqual({ error: "definition_unavailable", reason });
    }
    expect(gitlab.calls).toEqual([]);
  });

  it("a symbol of the slice: its def, not the token's", async () => {
    const { view, gitlab } = await setupPeek();
    gitlab.blobs.set(`${HEAD}:src/types.ts`, { contentType: "text/plain", body: text(40) });
    const response = await inject("GET", url(view.id, "fileId=f1&token=0&symbol=s1"), undefined, READER);
    expect(response.json()).toMatchObject({ origin: "repo", path: "src/types.ts", declStart: 1, declEnd: 8, nameLine: 3, start: 1, end: 33 });
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/types.ts", HEAD]]);
  });

  it("side=old reads the oldTokens, and a base-side def at the base sha", async () => {
    const { view, gitlab } = await setupPeek();
    gitlab.blobs.set(`${BASE}:src/a.ts`, { contentType: "text/plain", body: text(20, "old") });
    const response = await inject("GET", url(view.id, "fileId=f1&side=old&token=0"), undefined, READER);
    expect(response.json()).toEqual({
      origin: "repo", path: "src/a.ts", side: "old", sha: BASE,
      declStart: 7, declEnd: 7, nameLine: 7, start: 1, end: 20, totalLines: 20, lines: lines(1, 20, "old"),
    });
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/a.ts", BASE]]);
  });

  it("caps the default window at 200 lines and marks the declaration truncated; start/end read on, clamped", async () => {
    const { view, gitlab } = await setupPeek();
    gitlab.blobs.set(`${HEAD}:src/long.ts`, { contentType: "text/plain", body: text(1000) });
    const first = await inject("GET", url(view.id, "fileId=f1&token=6"), undefined, READER);
    expect(first.json()).toMatchObject({ declStart: 395, declEnd: 900, nameLine: 400, start: 385, end: 584, totalLines: 1000, truncated: true });
    expect(first.json().lines).toHaveLength(200);
    const more = await inject("GET", url(view.id, "fileId=f1&token=6&start=585&end=634"), undefined, READER);
    expect(more.json()).toMatchObject({ start: 585, end: 634, truncated: true, lines: lines(585, 634) });
    const tail = await inject("GET", url(view.id, "fileId=f1&token=6&start=950&end=1100"), undefined, READER);
    expect(tail.json()).toMatchObject({ start: 950, end: 1000, lines: lines(950, 1000) });
    expect(tail.json().truncated).toBeUndefined();
    gitlab.calls.length = 0;
    for (const query of ["start=1&end=201", "start=5&end=4", "start=1", "start=a&end=3"]) {
      const response = await inject("GET", url(view.id, `fileId=f1&token=6&${query}`), undefined, READER);
      expect(response.statusCode, query).toBe(400);
    }
    for (const query of ["fileId=f1&token=-1", "fileId=f1&token=a", "fileId=f1", "token=0", "fileId=f1&token=0&side=both"]) {
      expect((await inject("GET", url(view.id, query), undefined, READER)).statusCode, query).toBe(400);
    }
    expect(gitlab.calls).toEqual([]);
  });

  it("never reads a path from the request", async () => {
    const { view, gitlab } = await setupPeek();
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text(100) });
    const response = await inject("GET", url(view.id, "fileId=f1&token=0&path=..%2F..%2Fetc%2Fpasswd&ref=main"), undefined, READER);
    expect(response.json()).toMatchObject({ path: "src/a.ts", sha: HEAD });
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/a.ts", HEAD]]);
  });

  it("413 past the size limit, 404 for bytes with a NUL, GitLab's refusal passed through", async () => {
    const { view, gitlab } = await setupPeek({ blobMaxBytes: 8 });
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: text(100) });
    const big = await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, READER);
    expect(big.statusCode).toBe(413);
    expect(big.json()).toEqual({ error: "review_view_file_too_large", maxBytes: 8 });
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: "a\u0000b\n" });
    const binary = await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, READER);
    expect(binary.statusCode).toBe(404);
    expect(binary.json()).toEqual({ error: "review_view_file_not_found" });
    const missing = await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: "gitlab_request_failed", gitlabStatus: 404 });
  });

  it("only the current view: not_current once the MR closed or the view is historical, before any read", async () => {
    const { view, gitlab, store } = await setupPeek();
    await store.upsertMergeRequestLifecycle({
      projectId: 7, mergeRequestIid: 3, generation: 1, containerId: "c", workspacePath: "/w", headSha: HEAD, lastReviewedSha: HEAD, status: "CLOSED",
    });
    for (const token of [0, 2]) {
      const response = await inject("GET", url(view.id, `fileId=f1&token=${token}`), undefined, READER);
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "definition_unavailable", reason: "not_current" });
    }
    expect(gitlab.calls).toEqual([]);

    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    const response = await inject("GET", url(view.id, "fileId=f1&token=2"), undefined, READER);
    expect(response.json()).toEqual({ error: "definition_unavailable", reason: "not_current" });
  });

  it("not_current for a SUPERSEDED view of an open MR", async () => {
    const { view, store } = await setupPeek();
    expect((await inject("GET", url(view.id, "fileId=f1&token=2"), undefined, READER)).statusCode).toBe(200);
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    const response = await inject("GET", url(view.id, "fileId=f1&token=2"), undefined, READER);
    expect(response.json()).toEqual({ error: "definition_unavailable", reason: "not_current" });
  });

  it("needs a login and Reporter access", async () => {
    const { view } = await setupPeek();
    expect((await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, {})).statusCode).toBe(401);
    const guest = await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, { ...READER, "x-level": "10" });
    expect(guest.json()).toEqual({ error: "review_view_not_found" });
  });
});

describe("GET /api/review-views/:id/definition: a dependency's whole file from the hover cache (§18.8.14)", () => {
  const tok = (def: ReviewViewHoverDef) => ({ line: 11, col: 1, len: 1, hover: "x", def });
  const fileText = (count: number) => Array.from({ length: count }, (_, index) => `// ${index + 1}`).join("\n") + "\n";
  const entry = "node/7-pnpm-abcd1234-0123456789abcdef0123";
  const snippetKey = "kit@1.0.0/index.d.ts:16";
  const snippet = { start: 16, lines: ["/** Kit. */", "export declare function kit(): void;"] };
  const defs: ReviewViewHoverDef[] = [
    // 0: a node entry's file
    { path: "index.d.ts", line: 17, startLine: 16, endLine: 17, external: "kit@1.0.0", snippet: snippetKey, cachePath: `${entry}/node_modules/.pnpm/kit@1.0.0/node_modules/kit/index.d.ts` },
    // 1: the standard library's copy
    { path: "context/context.go", line: 163, startLine: 124, endLine: 163, external: "std@go1.27.4", cachePath: "go/goroot/go1.27.4/src/context/context.go" },
    // 2: evicted since
    { path: "index.d.ts", line: 17, startLine: 16, endLine: 17, external: "kit@1.0.0", snippet: snippetKey, cachePath: "node/gone-entry/node_modules/kit/index.d.ts" },
    // 3: an index from before cachePath
    { path: "index.d.ts", line: 17, startLine: 16, endLine: 17, external: "kit@1.0.0", snippet: snippetKey },
    // 4: a path that climbs out of the cache
    { path: "index.d.ts", line: 17, startLine: 16, endLine: 17, external: "kit@1.0.0", snippet: snippetKey, cachePath: `${entry}/../../../secret.txt` },
    // 5: a symlink inside an entry pointing out of it
    { path: "leak.d.ts", line: 1, external: "kit@1.0.0", snippet: snippetKey, cachePath: `${entry}/node_modules/kit/leak.d.ts` },
    // 6: over 2 MB
    { path: "big.d.ts", line: 1, external: "kit@1.0.0", snippet: snippetKey, cachePath: `${entry}/node_modules/kit/big.d.ts` },
    // 7: longer than one read: a window around the declaration
    { path: "long.d.ts", line: 15_000, startLine: 14_990, endLine: 15_000, external: "kit@1.0.0", cachePath: `${entry}/node_modules/kit/long.d.ts` },
  ];
  const summary = {
    status: "ready" as const, source: {}, headSha: HEAD, newDiagnostics: 0, newDiagnosticsOutsideDiff: 0,
    diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: ["f1"],
  };
  const url = (viewId: string, query: string) => `/api/review-views/${viewId}/definition?${query}`;
  let dir: string;

  const setupCache = async (withCache = true) => {
    dir = await mkdtemp(path.join(os.tmpdir(), "peek-cache-"));
    const root = path.join(dir, "cache");
    const kit = path.join(root, entry, "node_modules/.pnpm/kit@1.0.0/node_modules/kit");
    await mkdir(kit, { recursive: true });
    await writeFile(path.join(kit, "index.d.ts"), fileText(30).replace("// 17\n", "export declare function kit(): void;\r\n"));
    // Another package dir of the entry, holding a symlink that leads out of the cache.
    await mkdir(path.join(root, entry, "node_modules/kit"), { recursive: true });
    await writeFile(path.join(dir, "secret.txt"), "top secret\n");
    await symlink(path.join(dir, "secret.txt"), path.join(root, entry, "node_modules/kit/leak.d.ts"));
    await writeFile(path.join(root, entry, "node_modules/kit/big.d.ts"), "x".repeat(2 * 1024 * 1024 + 1));
    await writeFile(path.join(root, entry, "node_modules/kit/long.d.ts"), fileText(20_000));
    const std = path.join(root, "go/goroot/go1.27.4/src/context");
    await mkdir(std, { recursive: true });
    await writeFile(path.join(std, "context.go"), fileText(200));
    const context = await setup(withCache ? { hoverCacheRoot: root } : {});
    await context.store.saveReviewViewHover(context.view.id, {
      status: "ready", summary, files: { f1: { tokens: defs.map(tok), diagnostics: [] } }, snippets: { [snippetKey]: snippet },
    });
    return context;
  };
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("reads a node entry's file whole, with the declaration to scroll to, CRLF stripped", async () => {
    const { view } = await setupCache();
    const response = await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, READER);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ origin: "dependency", path: "index.d.ts", external: "kit@1.0.0", declStart: 16, declEnd: 17, nameLine: 17, start: 1, end: 30, totalLines: 30 });
    expect(body.lines[16]).toBe("export declare function kit(): void;");
    expect(body.fallback).toBeUndefined();
  });

  it("reads the standard library from its copy in the cache", async () => {
    const { view } = await setupCache();
    const response = await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER);
    expect(response.json()).toMatchObject({ origin: "dependency", external: "std@go1.27.4", start: 1, end: 200, totalLines: 200, nameLine: 163 });
  });

  it("falls back to the stored snippet, saying why: evicted, not recorded, too large", async () => {
    const { view } = await setupCache();
    for (const [token, reason] of [[2, "evicted"], [3, "not_recorded"], [6, "too_large"]] as const) {
      const response = await inject("GET", url(view.id, `fileId=f1&token=${token}`), undefined, READER);
      expect(response.statusCode, reason).toBe(200);
      expect(response.json(), reason).toMatchObject({ origin: "dependency", start: 16, lines: snippet.lines, fallback: reason });
      expect(response.json().totalLines, reason).toBeUndefined();
    }
  });

  it("never reads outside the cache: a climbing path or a symlink out of the entry falls back, the file unread", async () => {
    const { view } = await setupCache();
    for (const token of [4, 5]) {
      const response = await inject("GET", url(view.id, `fileId=f1&token=${token}`), undefined, READER);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ lines: snippet.lines, fallback: "rejected" });
      expect(JSON.stringify(response.json())).not.toContain("top secret");
    }
  });

  it("a file longer than one read opens around the declaration and loads more by range", async () => {
    const { view } = await setupCache();
    const first = (await inject("GET", url(view.id, "fileId=f1&token=7"), undefined, READER)).json();
    expect(first).toMatchObject({ totalLines: 20_000 });
    expect(first.end - first.start + 1).toBe(10_000);
    expect(first.start).toBeLessThanOrEqual(14_990);
    expect(first.end).toBeGreaterThanOrEqual(15_000);
    const more = (await inject("GET", url(view.id, "fileId=f1&token=7&start=1&end=50"), undefined, READER)).json();
    expect(more).toMatchObject({ start: 1, end: 50, totalLines: 20_000 });
    expect(more.lines[0]).toBe("// 1");
  });

  it("only the current view, before any read", async () => {
    const { view, store } = await setupCache();
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    const response = await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, READER);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "definition_unavailable", reason: "not_current" });
  });

  it("needs a login and Reporter access", async () => {
    const { view } = await setupCache();
    expect((await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, {})).statusCode).toBe(401);
    expect((await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, { ...READER, "x-level": "10" })).json()).toEqual({ error: "review_view_not_found" });
  });

  it("without a hover cache (hovering off) answers with the snippet as before, no fallback", async () => {
    const { view } = await setupCache(false);
    const response = (await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, READER)).json();
    expect(response).toMatchObject({ start: 16, lines: snippet.lines });
    expect(response.fallback).toBeUndefined();
  });
});

describe("POST /api/review-views/:id/markdown", () => {
  it("renders through GitLab in the MR's project", async () => {
    const { view, gitlab } = await setup();
    const response = await inject("POST", `/api/review-views/${view.id}/markdown`, { text: "see #12" }, READER);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ html: "<p>see #12</p>" });
    expect(gitlab.calls).toEqual([["getProject", 7], ["renderMarkdown", "see #12", "group/app"]]);
  });

  it("rejects a non-string text", async () => {
    const { view } = await setup();
    expect((await inject("POST", `/api/review-views/${view.id}/markdown`, { text: 1 }, READER)).statusCode).toBe(400);
  });
});

describe("publishing with a summary (§13.8-4)", () => {
  it("publishes the drafts first, then posts the trimmed summary as a plain MR note", async () => {
    const { view, gitlab } = await setup();
    const response = await inject("POST", `/api/review-views/${view.id}/drafts/publish`, { summary: "  整体没问题，见行内评论。 \n" });
    expect(response.statusCode).toBe(204);
    expect(gitlab.calls).toEqual([
      ["bulkPublishMergeRequestDraftNotes", 7, 3],
      ["createMergeRequestNote", { projectId: 7, mergeRequestIid: 3, body: "整体没问题，见行内评论。" }],
    ]);
  });

  it("posts no note for a blank or missing summary", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("POST", `/api/review-views/${view.id}/drafts/publish`, { summary: "  " })).statusCode).toBe(204);
    expect((await inject("POST", `/api/review-views/${view.id}/drafts/publish`, {})).statusCode).toBe(204);
    expect(gitlab.names()).toEqual(["bulkPublishMergeRequestDraftNotes", "bulkPublishMergeRequestDraftNotes"]);
  });

  it("skips the summary when bulk_publish fails, passing GitLab's error through", async () => {
    const { view, gitlab } = await setup();
    gitlab.failures.set("bulkPublishMergeRequestDraftNotes", new GitLabRequestError(422, JSON.stringify({ message: "nothing to publish" })));
    const response = await inject("POST", `/api/review-views/${view.id}/drafts/publish`, { summary: "总述" });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: "gitlab_request_failed", gitlabStatus: 422, message: "nothing to publish" });
    expect(gitlab.names()).toEqual(["bulkPublishMergeRequestDraftNotes"]);
  });

  it("says the drafts are out when only the summary note failed", async () => {
    const { view, gitlab } = await setup();
    gitlab.failures.set("createMergeRequestNote", new GitLabRequestError(500, "boom"));
    const response = await inject("POST", `/api/review-views/${view.id}/drafts/publish`, { summary: "总述" });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: "publish_summary_failed", published: true });
  });

  it("rejects a non-string summary before calling GitLab", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("POST", `/api/review-views/${view.id}/drafts/publish`, { summary: 3 })).statusCode).toBe(400);
    expect(gitlab.calls).toEqual([]);
  });
});

describe("capabilities.reply covers every write but new comments (§13.8-5)", () => {
  const writes = (id: string) => [
    ["POST", `/api/review-views/${id}/discussions/d1/notes`, { body: "回复" }],
    ["POST", `/api/review-views/${id}/discussions/d1/notes`, { body: "回复草稿", draft: true }],
    ["PUT", `/api/review-views/${id}/discussions/d1`, { resolved: true }],
    ["POST", `/api/review-views/${id}/notes/11/award_emoji`, { name: "thumbsup" }],
    ["PUT", `/api/review-views/${id}/notes/11`, { body: "改" }],
    ["DELETE", `/api/review-views/${id}/notes/11`, undefined],
    ["PUT", `/api/review-views/${id}/drafts/5`, { body: "改草稿" }],
    ["DELETE", `/api/review-views/${id}/drafts/5`, undefined],
    ["POST", `/api/review-views/${id}/drafts/publish`, {}],
  ] as const;

  it("accepts all of them on a SUPERSEDED view, where new comments are refused", async () => {
    const { view } = await setup({ status: "SUPERSEDED" });
    const capabilities = (await inject("GET", `/api/review-views/${view.id}`)).json().capabilities;
    expect(capabilities).toMatchObject({ comment: false, reply: true });
    for (const [method, url, payload] of writes(view.id)) {
      expect((await inject(method, url, payload)).statusCode, `${method} ${url}`).toBeLessThan(300);
    }
    expect((await inject("POST", `/api/review-views/${view.id}/comments`, comment())).json().error).toBe("review_view_stale");
    expect((await inject("POST", `/api/review-views/${view.id}/comments`, comment({ draft: true }))).json().error).toBe("review_view_stale");
  });

  it("refuses all of them on a CLOSED view, where the capabilities say so too", async () => {
    const { view, gitlab } = await setup({ status: "CLOSED" });
    const capabilities = (await inject("GET", `/api/review-views/${view.id}`)).json().capabilities;
    expect(capabilities).toMatchObject({ comment: false, reply: false });
    for (const [method, url, payload] of writes(view.id)) {
      const response = await inject(method, url, payload);
      expect(response.statusCode, `${method} ${url}`).toBe(409);
      expect(response.json()).toEqual({ error: "review_view_closed" });
    }
    expect(gitlab.calls).toEqual([]);
  });
});

describe("award emoji", () => {
  it("adds a reaction and removes only the user's own", async () => {
    const { view, gitlab } = await setup();
    expect((await inject("POST", `/api/review-views/${view.id}/notes/11/award_emoji`, { name: "thumbsup" })).statusCode).toBe(201);
    gitlab.awards = [
      { id: 900, name: "thumbsup", user: { id: 5, username: "alice" } },
      { id: 901, name: "thumbsup", user: { id: ME, username: "dev" } },
    ];
    expect((await inject("DELETE", `/api/review-views/${view.id}/notes/11/award_emoji?name=thumbsup`)).statusCode).toBe(204);
    expect(gitlab.calls).toEqual([
      ["createMergeRequestNoteAwardEmoji", 7, 3, "11", "thumbsup"],
      ["listMergeRequestNoteAwardEmoji", 7, 3, "11"],
      ["deleteMergeRequestNoteAwardEmoji", 7, 3, "11", 901],
    ]);
  });

  it("answers 404 when the user has no such reaction, 400 for a bad name", async () => {
    const { view, gitlab } = await setup();
    gitlab.awards = [{ id: 900, name: "thumbsup", user: { id: 5, username: "alice" } }];
    expect((await inject("DELETE", `/api/review-views/${view.id}/notes/11/award_emoji?name=thumbsup`)).json()).toEqual({ error: "award_not_found" });
    expect((await inject("POST", `/api/review-views/${view.id}/notes/11/award_emoji`, { name: "<b>" })).statusCode).toBe(400);
  });
});

describe("GET /api/review-views/:id/references (§18.8.18)", () => {
  const tok = (def?: ReviewViewHoverDef) => ({ line: 11, col: 1, len: 1, hover: "x", ...(def ? { def } : {}) });
  const slice: ReviewViewHoverFile & { oldTokens: ReviewViewHoverToken[] } = {
    tokens: [
      tok({ path: "src/a.ts", line: 5, col: 17, fileId: "f1" }),
      tok({ path: "src/util.ts", line: 3, col: 17 }),
      tok({ path: "lib.es5.d.ts", line: 1613, col: 6, external: "typescript@5.9.3" }),
      tok({ path: "pkg/run.go", line: 9, col: 6 }),
      tok(),
      tok({ path: "debounce.d.ts", line: 18, col: 25, external: "lodash-es@4.17.21" }),
    ],
    diagnostics: [],
    symbols: { s1: { name: "Store", kind: "interface", text: "interface Store {}", def: { path: "src/util.ts", line: 3, col: 17 } } },
    oldTokens: [tok({ path: "src/a.ts", line: 7, side: "base" } as ReviewViewHoverDef)],
  };
  const set = {
    total: 5,
    refs: [
      { path: "src/a.ts", line: 11, col: 3, len: 7, text: "helper();", textCol: 0 },
      { path: "src/z.ts", line: 4, col: 9, len: 7, text: "x = helper;", textCol: 4, write: true as const, in: "boot" },
      { path: "src/a.ts", line: 10, col: 1, len: 7, text: "helper", textCol: 0 },
      { path: "src/a.ts", line: 20, col: 5, len: 7, text: "return helper();", textCol: 7, in: "run" },
    ],
  };
  const summary = (status: "ready" | "pending") => ({
    status, source: { ts: { tool: "typescript", version: "5.9.3" } }, headSha: HEAD, newDiagnostics: 0, newDiagnosticsOutsideDiff: 0,
    diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: ["f1"],
  });
  const index = new CodeIndex({
    version: CODE_INDEX_VERSION,
    files: {
      "src/util.ts": { hash: "u", symbols: [{ id: "src/util.ts#Store", kind: "type", line: 3, end: 9, nameLine: 3 }], edges: [] },
      "src/a.ts": {
        hash: "a",
        symbols: [{ id: "src/a.ts#run", kind: "function", line: 9, end: 40, nameLine: 9 }],
        edges: [
          { from: "src/a.ts#run", to: "src/util.ts#Store", kind: "type", line: 11 },
          { from: "src/a.ts#run", to: "src/util.ts#Store", kind: "value", line: 11 },
          { from: "src/a.ts#run", to: "src/util.ts#Store", kind: "impl", line: 33 },
        ],
      },
      "src/b.ts": { hash: "b", symbols: [{ id: "src/b.ts#<module>", kind: "module", line: 1, end: 20 }], edges: [{ from: "src/b.ts#<module>", to: "src/util.ts#Store", kind: "type", line: 2 }] },
    },
  }, HEAD);
  const setupRefs = async (options: { status?: "ready" | "pending"; table?: boolean; lookup?: LookupService; loadIndex?: CodeIndexStore["load"]; native?: boolean } = {}) => {
    const context = await setup({ codeIndex: index, ...(options.lookup ? { lookup: options.lookup } : {}),
      ...(options.loadIndex && { loadIndex: options.loadIndex }), ...(options.native && { native: true }) });
    await context.store.saveReviewViewHover(context.view.id, {
      status: options.status ?? "ready",
      summary: summary(options.status ?? "ready"),
      files: { f1: slice },
      ...(options.table === false
        ? {}
        : { references: { sets: { "src/a.ts:5:17": set }, skipped: { "src/util.ts:3:17": "budget", "typescript@5.9.3|lib.es5.d.ts:1613:6": "lib_global" }, scope: ["apps/server"] } }),
    });
    return context;
  };
  const url = (viewId: string, query: string) => `/api/review-views/${viewId}/references?${query}`;

  it.each([false, true])("keeps an import and its file header pending while replacing the index (native=%s)", async native => {
    const { view, store } = await setupRefs({ native });
    await store.saveReviewViewHover(view.id, { status: "pending", summary: summary("pending"), files: {} });
    for (const token of ["file", "0"]) {
      const response = await inject("GET", url(view.id, "fileId=f1&token=" + token), undefined, READER);
      expect(response.json()).toMatchObject({ status: "pending", sha: HEAD, files: [] });
    }
    await store.saveReviewViewHover(view.id, {
      status: "unavailable", summary: { ...summary("ready"), status: "unavailable", reason: "依赖缓存不可用" }, files: {},
    });
    for (const token of ["file", "0"]) {
      const failed = await inject("GET", url(view.id, "fileId=f1&token=" + token), undefined, READER);
      expect(failed.json()).toMatchObject({ status: "none", indexError: "依赖缓存不可用" });
    }
  });

  it.each([false, true])("binds both file-reference entrances and their source to the published head (native=%s)", async native => {
    const { view, gitlab, store } = await setupRefs({ native });
    const def = { path: "src/a.ts", fileId: "f1", line: 1, module: true } as const;
    const place = { path: "src/z.ts", line: 1, col: 9, len: 3, text: 'import "./a";' };
    await store.saveReviewViewHover(view.id, {
      status: "ready", summary: summary("ready"),
      files: { f1: { diagnostics: [], tokens: [tok(def)] } },
      references: { sets: { "src/a.ts:file": { total: 1, refs: [place] }, "src/a.ts:1": set }, skipped: {} },
    });
    gitlab.blobs.set(HEAD + ":src/a.ts", { contentType: "text/plain", body: "export const a = 1;" });
    gitlab.blobs.set(HEAD + ":src/z.ts", { contentType: "text/plain", body: place.text });
    const read = (route: string, query: string) => inject("GET", `/api/review-views/${view.id}/${route}?${query}`, undefined, READER);
    for (const token of ["file", "0"]) {
      const query = "fileId=f1&token=" + token;
      expect((await read("definition", query)).json()).toMatchObject({ path: "src/a.ts", nameLine: 1, sha: HEAD });
      expect((await read("references", query)).json()).toMatchObject({
        source: "precise", total: 1, files: [{ path: "src/z.ts", refs: [{ line: 1, text: place.text }] }],
      });
      expect((await read("references/source", query + "&path=src/z.ts&line=1")).json()).toMatchObject({ sha: HEAD, lines: [place.text] });
      expect((await read("references/source", query + "&path=src/z.ts&line=4")).statusCode).toBe(404);
    }
    expect((await read("references", "fileId=f1&token=file&symbol=s1")).statusCode).toBe(400);
    expect((await read("references", "fileId=f1&token=file&side=old")).statusCode).toBe(400);
    expect((await read("references", "fileId=f2&token=file")).statusCode).toBe(404);
    expect((await read("references", "fileId=f1&token=file&from=" + BASE + "&to=" + HEAD)).statusCode).toBe(404);
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    expect((await read("references", "fileId=f1&token=file")).json()).toMatchObject({ reason: "not_current" });
  });

  it("a stored set: grouped by file (changed first), placed against the diff, with the tool and scope; no GitLab", async () => {
    const { view, gitlab } = await setupRefs();
    const response = await inject("GET", url(view.id, "fileId=f1&side=new&token=0"), undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toEqual({
      side: "new", sha: HEAD, status: "ready", source: "precise", tool: "TypeScript 5.9.3", scope: "已搜索 TypeScript 工程 apps/server",
      total: 5, listed: 4, changed: 1,
      files: [
        {
          path: "src/a.ts", fileId: "f1",
          refs: [
            { id: 2, line: 10, col: 1, len: 7, text: "helper", textCol: 0, where: "diff", hunkId: "f1.h1" },
            { id: 0, line: 11, col: 3, len: 7, text: "helper();", textCol: 0, where: "changed", hunkId: "f1.h1" },
            { id: 3, line: 20, col: 5, len: 7, text: "return helper();", textCol: 7, in: "run", where: "gap" },
          ],
        },
        { path: "src/z.ts", refs: [{ id: 1, line: 4, col: 9, len: 7, text: "x = helper;", textCol: 4, write: true, in: "boot", where: "outside" }] },
      ],
    });
    expect(gitlab.calls).toEqual([]);
  });

  it("no precise set: the head's code index answers line by line (impl edges are not uses), saying why", async () => {
    const { view } = await setupRefs();
    for (const query of ["fileId=f1&token=1", "fileId=f1&token=0&symbol=s1"]) {
      const response = await inject("GET", url(view.id, query), undefined, READER);
      expect(response.json(), query).toEqual({
        side: "new", sha: HEAD, status: "ready", source: "index", reason: "budget", total: 2, listed: 2, changed: 1,
        files: [
          { path: "src/a.ts", fileId: "f1", refs: [{ id: 0, line: 11, in: "run", where: "changed", hunkId: "f1.h1" }] },
          { path: "src/b.ts", refs: [{ id: 1, line: 2, where: "outside" }] },
        ],
      });
    }
  });

  it("while the index is pending: the code index's answer, marked pending", async () => {
    const { view } = await setupRefs({ status: "pending", table: false });
    const response = await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER);
    expect(response.json()).toMatchObject({ status: "pending", source: "index", total: 2 });
    expect(response.json().reason).toBeUndefined();
    const nothing = await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, READER);
    expect(nothing.json()).toEqual({ side: "new", sha: HEAD, status: "pending", total: 0, listed: 0, changed: 0, files: [] });
  });

  it("none: a TS lib global, a Go def, a dependency, or no table and nothing in the index", async () => {
    const { view } = await setupRefs();
    for (const [query, reason] of [
      ["fileId=f1&token=2", "lib_global"],
      ["fileId=f1&token=3", "not_indexed"],
      ["fileId=f1&token=5", "not_indexed"],
    ] as const) {
      const response = await inject("GET", url(view.id, query), undefined, READER);
      expect(response.json(), query).toEqual({ side: "new", sha: HEAD, status: "none", reason, total: 0, listed: 0, changed: 0, files: [] });
    }
    const { view: older } = await setupRefs({ table: false });
    const response = await inject("GET", url(older.id, "fileId=f1&token=0"), undefined, READER);
    expect(response.json()).toEqual({ side: "new", sha: HEAD, status: "none", reason: "unavailable", total: 0, listed: 0, changed: 0, files: [] });
  });

  it("404 references_unavailable: old_side, no_def, not_current; 400 on a bad query", async () => {
    const { view, store } = await setupRefs();
    for (const [query, reason] of [
      ["fileId=f1&side=old&token=0", "old_side"],
      ["fileId=f1&token=4", "no_def"],
      ["fileId=f1&token=99", "no_def"],
      ["fileId=f9&token=0", "no_def"],
      ["fileId=f1&token=0&symbol=constructor", "no_def"],
    ] as const) {
      const response = await inject("GET", url(view.id, query), undefined, READER);
      expect(response.statusCode, query).toBe(404);
      expect(response.json(), query).toEqual({ error: "references_unavailable", reason });
    }
    expect((await inject("GET", url(view.id, "fileId=f1&token=x"), undefined, READER)).statusCode).toBe(400);
    expect((await inject("GET", url(view.id, "token=0"), undefined, READER)).statusCode).toBe(400);
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    const stale = await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, READER);
    expect(stale.json()).toEqual({ error: "references_unavailable", reason: "not_current" });
  });

  it.each([false, true])("pins same-path reference lists and source windows to project and side (native=%s)", async native => {
    const base = new CodeIndex({ version: CODE_INDEX_VERSION, files: {
      "src/a.ts": { hash: "prior", symbols: [
        { id: "src/a.ts#helper", kind: "function", line: 7, end: 8, nameLine: 7 },
        { id: "src/a.ts#caller", kind: "function", line: 10, end: 15, nameLine: 10 },
      ], edges: [{ from: "src/a.ts#caller", to: "src/a.ts#helper", kind: "call", line: 11 }] },
    } }, BASE);
    const reads: [number, string][] = [];
    const { view, store, gitlab } = await setupRefs({ native, async loadIndex(projectId, sha) {
      reads.push([projectId, sha]);
      return projectId === 7 && sha === BASE ? base : undefined;
    } });
    const query = "fileId=f1&side=old&token=0";
    const list = url(view.id, query);
    const source = (side: string) => `/api/review-views/${view.id}/references/source?fileId=f1&side=${side}&token=0&path=src/a.ts&line=11`;
    for (const path of [list, source("old")]) {
      expect((await inject("GET", path, undefined, { ...READER, "x-level": "10" })).statusCode).toBe(404);
    }
    expect(reads).toEqual([]);
    expect((await inject("GET", list, undefined, READER)).json()).toMatchObject({
      status: "ready", side: "old", sha: BASE, total: 1, source: "index",
      files: [{ path: "src/a.ts", refs: [{ line: 11, where: "changed", hunkId: "f1.h1" }] }],
    });
    for (const [side, sha] of [["new", HEAD], ["old", BASE]] as const) {
      gitlab.blobs.set(`${sha}:src/a.ts`, { contentType: "text/plain", body: (side + " source\n").repeat(12) });
      const result = await inject("GET", source(side), undefined, READER);
      expect(result.json()).toMatchObject({ path: "src/a.ts", side, sha, nameLine: 11 });
      expect(result.json().lines[10]).toBe(side + " source");
    }
    expect(reads).toEqual([[7, BASE], [7, BASE]]);
    const other = { projectId: 8, mergeRequestIid: view.mergeRequestIid, generation: view.generation, headSha: HEAD };
    await store.upsertMergeRequestLifecycle({ ...other, status: "OPEN", containerId: "", workspacePath: "" });
    const { view: peer } = await store.createReviewView({ ...other, baseSha: BASE, startSha: START, status: "GENERATING", reviewTaskId: "peer" });
    await store.updateReviewView(peer.id, { status: "READY", diff });
    await store.saveReviewViewHover(peer.id, { status: "ready", summary: summary("ready"), files: { f1: slice } });
    expect((await inject("GET", url(peer.id, query), undefined, READER)).json()).toEqual({
      error: "references_unavailable", reason: "old_side",
    });
    expect(reads.at(-1)).toEqual([8, BASE]);
  });

  it.each([false, true])("uses the saved comparison's local ids and exact commit for same-name callers (native=%s)", async native => {
    const first = "1".repeat(40);
    const second = "2".repeat(40);
    const unindexed = "3".repeat(40);
    const { view, store, gitlab } = await setupRefs({ native, async loadIndex(projectId, sha) {
      if (projectId !== 7 || (sha !== first && sha !== second)) return undefined;
      return new CodeIndex({ version: CODE_INDEX_VERSION, files: {
        "src/a.ts": { hash: "unchanged", symbols: [{ id: "src/a.ts#helper", kind: "function", line: 5, end: 6 }], edges: [] },
        "src/z.ts": { hash: sha, symbols: [{ id: "src/z.ts#caller", kind: "function", line: 1, end: 9 }],
          edges: [{ from: "src/z.ts#caller", to: "src/a.ts#helper", kind: "call", line: sha === first ? 2 : 3 }] },
      } }, sha);
    } });
    const request = (route: string, sha: string, suffix = "", headers: Record<string, string> = READER) => inject("GET",
      `/api/review-views/${view.id}/${route}?from=${BASE}&to=${sha}&fileId=f2&side=new&token=0${suffix}`, undefined, headers);
    for (const sha of [first, second, unindexed, HEAD]) {
      const compared: DiffSnapshot = { ...diff, headSha: sha, startSha: BASE,
        files: [{ ...diff.files[0]!, fileId: "f2", newSameAsHead: true, oldSameAsBase: true }] };
      await store.saveReviewViewDiff({ viewId: view.id, key: `range:${BASE}..${sha}`, fromSha: BASE, toSha: sha, status: "READY", diff: compared, map: {} });
    }
    expect((await request("diffs/files/f2", first)).json().hover.tokens[0].def).toMatchObject({ fileId: "f2", path: "src/a.ts" });
    expect((await request("references", HEAD)).json()).toMatchObject({ sha: HEAD, source: "precise", files: [
      { path: "src/a.ts", fileId: "f2" }, { path: "src/z.ts" },
    ] });
    for (const [sha, line] of [[first, 2], [second, 3]] as const) {
      gitlab.blobs.set(`${sha}:src/a.ts`, { contentType: "text/plain", body: "declaration\n".repeat(8) });
      gitlab.blobs.set(`${sha}:src/z.ts`, { contentType: "text/plain", body: ("caller " + line + "\n").repeat(9) });
      expect((await request("definition", sha)).json()).toMatchObject({ sha, fileId: "f2", path: "src/a.ts", nameLine: 5 });
      expect((await request("references", sha)).json()).toMatchObject({
        sha, source: "index", total: 1, files: [{ path: "src/z.ts", refs: [{ line }] }],
      });
      const preview = await request("references/source", sha, "&path=src/z.ts&line=" + line);
      expect(preview.json()).toMatchObject({ sha, nameLine: line });
      expect(preview.json().lines[0]).toBe("caller " + line);
      expect((await request("references/source", sha, "&path=src/z.ts&line=4")).statusCode).toBe(404);
    }
    for (const sha of [unindexed, "4".repeat(40)]) {
      expect((await request("references", sha)).json()).toEqual({ error: "references_unavailable", reason: "missing_index" });
      expect((await request("references/source", sha, "&path=src/z.ts&line=4")).statusCode).toBe(404);
    }
    for (const route of ["references", "definition", "references/source"]) {
      const denied = await request(route, first, "&path=src/z.ts&line=2", { ...READER, "x-level": "10" });
      expect(denied.statusCode).toBe(404);
    }
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    expect((await request("references", first)).json()).toEqual({ error: "references_unavailable", reason: "not_current" });
  });

  it("references/source: the named place's file at the head, around its line; only a place of the definition's list", async () => {
    const { view, gitlab, tokens } = await setupRefs();
    gitlab.blobs.set(`${HEAD}:src/z.ts`, { contentType: "text/plain", body: Array.from({ length: 40 }, (_, i) => `z ${i + 1}`).join("\n") + "\n" });
    const response = await inject("GET", `/api/review-views/${view.id}/references/source?fileId=f1&token=0&path=src/z.ts&line=4`, undefined, READER);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      origin: "repo", path: "src/z.ts", side: "new", sha: HEAD, declStart: 4, declEnd: 4, nameLine: 4,
      start: 1, end: 24, totalLines: 40, lines: Array.from({ length: 24 }, (_, i) => `z ${i + 1}`),
    });
    expect(tokens).toEqual(["user-token"]);
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/z.ts", HEAD]]);
    const ranged = await inject("GET", `/api/review-views/${view.id}/references/source?fileId=f1&token=0&path=src/z.ts&line=4&start=30&end=35`, undefined, READER);
    expect(ranged.json()).toMatchObject({ start: 30, end: 35 });
    // An index answer's places resolve the same way, in a diff file too.
    gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: "a\n".repeat(50) });
    const indexed = await inject("GET", `/api/review-views/${view.id}/references/source?fileId=f1&token=1&path=src/a.ts&line=11`, undefined, READER);
    expect(indexed.json()).toMatchObject({ origin: "diff", fileId: "f1", path: "src/a.ts", nameLine: 11, start: 1, end: 31 });
    // A place not in the definition's list — any other path — is refused.
    expect((await inject("GET", `/api/review-views/${view.id}/references/source?fileId=f1&token=0&path=etc/passwd&line=4`, undefined, READER)).statusCode).toBe(404);
    expect((await inject("GET", `/api/review-views/${view.id}/references/source?fileId=f1&token=0&path=src/z.ts&line=5`, undefined, READER)).statusCode).toBe(404);
    expect((await inject("GET", `/api/review-views/${view.id}/references/source?fileId=f1&token=0`, undefined, READER)).statusCode).toBe(400);
  });

  describe("§18.8.18 the on-demand fallback", () => {
    /** A LookupService whose `references` answer is scripted (and may be held back), counting the requests. */
    const ondemand = (answer: () => Awaited<ReturnType<LookupService["lookup"]>>, options: { hold?: Promise<void>; rate?: number } = {}) => {
      const asked: Array<{ target: LookupTarget; kind: string; line: number; col: number }> = [];
      const service = new LookupService({ ...DEFAULT_LOOKUP_CONFIG, ...(options.rate ? { rate: options.rate } : {}) }, { scratchRoot: "/tmp/x", prepare: async () => { throw new Error("unused"); }, start: () => { throw new Error("unused"); } });
      service.lookup = async (target, kind, line, col) => {
        asked.push({ target, kind, line, col });
        await options.hold;
        return answer();
      };
      return { service, asked };
    };
    const ready = () => ({ status: "ready" as const, answer: { set: { total: 1, refs: [{ path: "src/b.ts", line: 7, col: 3, len: 5, text: "Store", textCol: 2 }] } } });

    it.each([false, true])("uses a separate file lookup only on the session backend (native=%s)", async native => {
      const { service, asked } = ondemand(ready);
      const { view } = await setupRefs({ lookup: service, native });
      const response = await inject("GET", url(view.id, "fileId=f1&token=file"), undefined, READER);
      expect(response.json()).toMatchObject(native ? { status: "none" } : { source: "ondemand", total: 1 });
      if (!native) expect(asked[0]?.target.from).toBe("src/a.ts");
      expect(asked.map(a => [a.kind, a.target.file])).toEqual(native ? [] : [["fileReferences", { kind: "repo", path: "src/a.ts" }]]);
    });

    it("a def past the budget: computed on demand, marked「按需计算」, its places previewable", async () => {
      const { service, asked } = ondemand(ready);
      const { view, gitlab } = await setupRefs({ lookup: service });
      const response = await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER);
      expect(response.json()).toEqual({
        side: "new", sha: HEAD, status: "ready", source: "ondemand", tool: "按需计算", total: 1, listed: 1, changed: 0,
        files: [{ path: "src/b.ts", refs: [{ id: 0, line: 7, col: 3, len: 5, text: "Store", textCol: 2, where: "outside" }] }],
      });
      expect(asked).toEqual([{ target: expect.objectContaining({ sha: HEAD, language: "ts", file: { kind: "repo", path: "src/util.ts" } }), kind: "references", line: 3, col: 17 }]);
      // The on-demand list's places resolve in the preview route like the stored set's.
      gitlab.blobs.set(`${HEAD}:src/b.ts`, { contentType: "text/plain", body: "b\n".repeat(20) });
      const source = await inject("GET", `/api/review-views/${view.id}/references/source?fileId=f1&token=1&path=src/b.ts&line=7`, undefined, READER);
      expect(source.statusCode).toBe(200);
    });

    it("while it runs: the code index's places, pending「按需计算」; one request per symbol at a time", async () => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const { service, asked } = ondemand(ready, { hold });
      const { view } = await setupRefs({ lookup: service });
      const first = (await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER)).json();
      expect(first).toMatchObject({ status: "pending", computing: "ondemand", source: "index", reason: "budget", total: 2 });
      const second = (await inject("GET", url(view.id, "fileId=f1&token=0&symbol=s1"), undefined, READER)).json();
      expect(second).toMatchObject({ status: "pending", computing: "ondemand" });
      expect(asked).toHaveLength(1);
      release();
      await hold;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect((await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER)).json()).toMatchObject({ status: "ready", source: "ondemand" });
    });

    it("busy or rate limited: the earlier answer stands, with the note and nothing cached", async () => {
      const { service } = ondemand(() => ({ status: "busy", reason: "按需查询繁忙，稍后再试" }));
      const { view } = await setupRefs({ lookup: service });
      const busy = (await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER)).json();
      expect(busy).toMatchObject({ status: "ready", source: "index", reason: "budget", ondemand: { status: "busy", reason: "按需查询繁忙，稍后再试" } });
      const limited = ondemand(ready, { rate: 1 });
      const { view: other } = await setupRefs({ lookup: limited.service });
      await inject("GET", url(other.id, "fileId=f1&token=1"), undefined, READER);
      const second = (await inject("GET", url(other.id, "fileId=f1&token=0&symbol=s1"), undefined, READER)).json();
      expect(second.ondemand).toEqual({ status: "busy", reason: "按需查询繁忙，稍后再试" });
    });

    it("a slow failure is kept for the polls (no recomputing) until the reader retries", async () => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const { service, asked } = ondemand(() => ({ status: "unavailable", reason: "按需查询超时，稍后再试" }), { hold });
      const { view } = await setupRefs({ lookup: service });
      expect((await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER)).json()).toMatchObject({ status: "pending", computing: "ondemand" });
      release();
      await hold;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const polled = (await inject("GET", url(view.id, "fileId=f1&token=1"), undefined, READER)).json();
      expect(polled).toMatchObject({ status: "ready", source: "index", reason: "budget", ondemand: { status: "unavailable", reason: "按需查询超时，稍后再试" } });
      expect(polled.computing).toBeUndefined();
      expect(asked).toHaveLength(1);
      await inject("GET", url(view.id, "fileId=f1&token=1&retry=1"), undefined, READER);
      expect(asked).toHaveLength(2);
    });

    it("never for a stored set, a lib global or a dependency's symbol, nor with lookups off", async () => {
      const { service, asked } = ondemand(ready);
      const { view } = await setupRefs({ lookup: service });
      expect((await inject("GET", url(view.id, "fileId=f1&token=0"), undefined, READER)).json().source).toBe("precise");
      expect((await inject("GET", url(view.id, "fileId=f1&token=2"), undefined, READER)).json()).toMatchObject({ status: "none", reason: "lib_global" });
      expect((await inject("GET", url(view.id, "fileId=f1&token=5"), undefined, READER)).json()).toMatchObject({ status: "none", reason: "not_indexed" });
      expect(asked).toEqual([]);
      const { view: off } = await setupRefs();
      const plain = (await inject("GET", url(off.id, "fileId=f1&token=1"), undefined, READER)).json();
      expect(plain).toMatchObject({ source: "index", reason: "budget" });
      expect(plain.ondemand).toBeUndefined();
      expect(plain.computing).toBeUndefined();
    });

    it("a Go def (no code index): on demand too", async () => {
      const { service, asked } = ondemand(ready);
      const { view } = await setupRefs({ lookup: service });
      expect((await inject("GET", url(view.id, "fileId=f1&token=3"), undefined, READER)).json()).toMatchObject({ status: "ready", source: "ondemand" });
      expect(asked[0]?.target).toMatchObject({ language: "go", file: { kind: "repo", path: "pkg/run.go" } });
    });
  });

  it("references/source with lookups on: an anchor for the place's file, so the preview's words hover there", async () => {
    const asked: Array<{ target: LookupTarget; kind: string }> = [];
    const service = new LookupService(DEFAULT_LOOKUP_CONFIG, { scratchRoot: "/tmp/x", prepare: async () => { throw new Error("unused"); }, start: () => { throw new Error("unused"); } });
    service.lookup = async (target, kind) => {
      asked.push({ target, kind });
      return { status: "ready", answer: { token: { line: 4, col: 1, len: 1, hover: "const z: number" } } };
    };
    const { view, gitlab } = await setupRefs({ lookup: service });
    gitlab.blobs.set(`${HEAD}:src/z.ts`, { contentType: "text/plain", body: "z\n".repeat(40) });
    const source = (await inject("GET", `/api/review-views/${view.id}/references/source?fileId=f1&token=0&path=src/z.ts&line=4`, undefined, READER)).json();
    expect(source.at).toEqual(expect.any(String));
    const card = await inject("POST", `/api/review-views/${view.id}/lookup`, { at: { lookup: source.at }, kind: "quickinfo", line: 4, col: 1 }, READER);
    expect(card.json()).toMatchObject({ status: "ready", token: { hover: "const z: number" } });
    expect(asked[0]).toEqual({ target: { sourceTaskId: "review-1", projectId: 7, mergeRequestIid: 3, sha: HEAD, language: "ts", file: { kind: "repo", path: "src/z.ts" } }, kind: "quickinfo" });
  });
});

describe("POST /api/review-views/:id/lookup (§18.8.19)", () => {
  const tok = (def?: ReviewViewHoverDef) => ({ line: 11, col: 1, len: 1, hover: "x", ...(def ? { def } : {}) });
  const slice: ReviewViewHoverFile = {
    tokens: [
      tok({ path: "src/util.ts", line: 3, col: 17 }),
      tok({ path: "index.d.ts", line: 2, col: 25, external: "kit@1.0.0", cachePath: "node/e/node_modules/kit/index.d.ts" }),
      tok({ path: "index.d.ts", line: 2, col: 25, external: "kit@1.0.0" }),
    ],
    diagnostics: [],
  };
  /** A LookupService whose `lookup` is scripted, recording the targets it was asked about. */
  const scripted = (answer: (target: LookupTarget, kind: string) => Awaited<ReturnType<LookupService["lookup"]>>, rate = 30) => {
    const asked: Array<{ target: LookupTarget; kind: string; line: number; col: number }> = [];
    const warmed: LookupTarget[] = [];
    const service = new LookupService({ ...DEFAULT_LOOKUP_CONFIG, rate }, { scratchRoot: "/tmp/x", prepare: async () => { throw new Error("unused"); }, start: () => { throw new Error("unused"); } });
    service.lookup = async (target, kind, line, col) => {
      asked.push({ target, kind, line, col });
      return answer(target, kind);
    };
    service.warm = (target) => {
      warmed.push(target as LookupTarget);
    };
    return { service, asked, warmed };
  };
  const setupLookup = async (lookup: LookupService) => {
    const context = await setup({ lookup });
    await context.store.saveReviewViewHover(context.view.id, {
      status: "ready",
      summary: { status: "ready", source: {}, headSha: HEAD, newDiagnostics: 0, newDiagnosticsOutsideDiff: 0, diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: ["f1"] },
      files: { f1: slice },
    });
    return context;
  };
  const post = (viewId: string, body: unknown) => inject("POST", `/api/review-views/${viewId}/lookup`, body, READER);

  it("native lookups use published positions, preserve real zero sets and never start a Docker session", async () => {
    const { service, asked, warmed } = scripted(() => { throw new Error("Docker lookup"); });
    const { store, view } = await setup({ lookup: service, native: true });
    const def = { path: "src/a.ts", line: 11, col: 1 };
    await store.saveReviewViewHover(view.id, {
      status: "ready",
      summary: { status: "ready", source: {}, headSha: HEAD, newDiagnostics: 0, newDiagnosticsOutsideDiff: 0, diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: ["f1"] },
      files: { f1: { tokens: [{ ...tok(def), len: 3 }, tok({ ...def, line: 9 })], diagnostics: [] } },
      references: { sets: { "src/a.ts:11:1": { total: 0, refs: [] } }, skipped: {}, scope: [] },
    });
    const at = { token: { fileId: "f1", side: "new", token: 0 } };
    const card = (await post(view.id, { at, kind: "quickinfo", line: 11, col: 3 })).json();
    expect(card).toMatchObject({ status: "ready", token: { hover: "x" }, defAt: expect.any(String) });
    expect((await post(view.id, { at, kind: "quickinfo", line: 11, col: 4 })).json().status).toBe("unavailable");
    const refs = { at: { lookup: card.defAt }, kind: "references", line: 11, col: 1 };
    expect((await post(view.id, refs)).json()).toMatchObject({ status: "ready", references: { source: "precise", total: 0 } });
    expect((await post(view.id, { ...refs, line: 9 })).json().status).toBe("unavailable");
    await post(view.id, { at, kind: "open", line: 11 });
    const path = `/api/review-views/${view.id}/references?fileId=f1&side=new&token=1`;
    expect((await inject("GET", path, undefined, READER)).json().status).toBe("none");
    expect((await inject("GET", path, undefined, { ...READER, "x-level": "10" })).statusCode).toBe(404);
    await store.upsertMergeRequestLifecycle({ projectId: 7, mergeRequestIid: 3, generation: 1, containerId: "", workspacePath: "", status: "OPEN", headSha: BASE });
    expect((await post(view.id, refs)).json().reason).toBe("not_current");
    expect((await inject("GET", path, undefined, READER)).json().reason).toBe("not_current");
    expect(asked).toEqual([]);
    expect(warmed).toEqual([]);
  });

  it("§18.8.21 quickinfo on a component tag or attribute: linked to the view's stored docs (the nearest version of the package)", async () => {
    const doc = { component: "DemoSwitch", source: { kind: "llms" as const, url: "http://docs/switch.md" }, props: [], events: [], slots: [], blocks: [] };
    const { service } = scripted((_target, kind) =>
      kind === "quickinfo"
        ? { status: "ready", answer: { token: { line: 4, col: 2, len: 9, hover: "组件 DemoSwitch（@example-ui/core）", def: { path: "switch.vue.d.ts", line: 1, external: "@example-ui/core@1.38.2" } } } }
        : { status: "none" },
    );
    const context = await setup({ lookup: service });
    await context.store.saveReviewViewHover(context.view.id, {
      status: "ready",
      summary: { status: "ready", source: {}, headSha: HEAD, newDiagnostics: 0, newDiagnosticsOutsideDiff: 0, diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: ["f1"] },
      files: { f1: slice },
      docs: { "@example-ui/core@1.37.0#DemoSwitch": doc as never, "@example-ui/core@2.0.0#DemoSwitch": { ...doc, summary: "v2" } as never },
    });
    const response = await post(context.view.id, { at: { token: { fileId: "f1", side: "new", token: 0 } }, kind: "quickinfo", line: 4, col: 2 });
    const body = response.json();
    expect(body.token.component).toEqual({ name: "DemoSwitch", package: "@example-ui/core", doc: "@example-ui/core@1.37.0#DemoSwitch" });
    expect(Object.keys(body.componentDocs)).toEqual(["@example-ui/core@1.37.0#DemoSwitch"]);
    expect(body.componentDocs["@example-ui/core@1.37.0#DemoSwitch"].blocks).toBeUndefined();
  });

  it("quickinfo in a token's definition file: the target is the def's (repo or cache) file, never a path from the request; anchors come back", async () => {
    const { service, asked } = scripted(() => ({
      status: "ready",
      answer: {
        token: { line: 3, col: 17, len: 4, hover: "interface Box", def: { path: "src/box.ts", line: 9, col: 18 } },
        symbols: { "q1.0": { name: "Size", kind: "type", text: "type Size = number", def: { path: "size.d.ts", line: 1, external: "kit@1.0.0", cachePath: "node/e/node_modules/kit/size.d.ts" } } },
      },
    }));
    const { view } = await setupLookup(service);
    const response = await post(view.id, { at: { token: { fileId: "f1", side: "new", token: 0 } }, kind: "quickinfo", line: 3, col: 17, path: "/etc/passwd" });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ status: "ready", token: { hover: "interface Box" }, defAt: expect.any(String), symbolAt: { "q1.0": expect.any(String) } });
    expect(asked[0]).toEqual({ target: { sourceTaskId: "review-1", projectId: 7, mergeRequestIid: 3, sha: HEAD, language: "ts", file: { kind: "repo", path: "src/util.ts" }, from: "src/a.ts" }, kind: "quickinfo", line: 3, col: 17 });
    // The next step goes through the issued anchors only.
    await post(view.id, { at: { lookup: body.defAt }, kind: "quickinfo", line: 9, col: 18 });
    expect(asked[1]!.target.file).toEqual({ kind: "repo", path: "src/box.ts" });
    await post(view.id, { at: { lookup: body.symbolAt["q1.0"] }, kind: "quickinfo", line: 1, col: 6 });
    expect(asked[2]!.target.file).toEqual({ kind: "cache", cachePath: "node/e/node_modules/kit/size.d.ts" });
    await post(view.id, { at: { token: { fileId: "f1", side: "new", token: 1 } }, kind: "quickinfo", line: 2, col: 25 });
    expect(asked[3]!.target.file).toEqual({ kind: "cache", cachePath: "node/e/node_modules/kit/index.d.ts" });
    // An unknown anchor, or one from another view, names nothing.
    expect((await post(view.id, { at: { lookup: "made-up" }, kind: "quickinfo", line: 1, col: 1 })).json()).toEqual({ error: "lookup_unavailable", reason: "no_file" });
  });

  it("passes pending (202), busy and unavailable through; a dependency without a cache path is unavailable; the rate limit answers 429", async () => {
    const answers: Array<Awaited<ReturnType<LookupService["lookup"]>>> = [
      { status: "pending", retryAfterMs: 2_000 },
      { status: "busy", reason: "按需查询繁忙，稍后再试" },
    ];
    const { service } = scripted(() => answers.shift() ?? { status: "none" }, 3);
    const { view } = await setupLookup(service);
    const ask = (token = 0) => post(view.id, { at: { token: { fileId: "f1", side: "new", token } }, kind: "quickinfo", line: 1, col: 1 });
    const pending = await ask();
    expect([pending.statusCode, pending.json()]).toEqual([202, { status: "pending", retryAfterMs: 2_000 }]);
    expect((await ask()).json()).toEqual({ status: "busy", reason: "按需查询繁忙，稍后再试" });
    expect((await ask(2)).json()).toMatchObject({ status: "unavailable" });
    expect((await ask()).json()).toEqual({ status: "none" });
    const limited = await ask();
    expect([limited.statusCode, limited.json().status]).toEqual([429, "busy"]);
  });

  it("references: the session's set placed against the diff, source ondemand, with an anchor per listed file", async () => {
    const { service } = scripted(() => ({ status: "ready", answer: { set: { total: 2, refs: [{ path: "src/a.ts", line: 11, col: 1, len: 3 }, { path: "src/z.ts", line: 4, col: 2, len: 3 }] }, def: { path: "src/util.ts", line: 3 } } }));
    const { view } = await setupLookup(service);
    const body = (await post(view.id, { at: { token: { fileId: "f1", side: "new", token: 0 } }, kind: "references", line: 3, col: 17 })).json();
    expect(body.references).toMatchObject({ status: "ready", source: "ondemand", tool: "按需计算", total: 2, changed: 1 });
    expect(Object.keys(body.fileAt).sort()).toEqual(["src/a.ts", "src/z.ts"]);
  });

  it("open: the anchor's file around a line (repo from GitLab at the head), warming its session; 400 on a bad body; 404 not_current", async () => {
    const { service, warmed } = scripted(() => ({ status: "none" }));
    const { view, gitlab, store } = await setupLookup(service);
    gitlab.blobs.set(`${HEAD}:src/util.ts`, { contentType: "text/plain", body: Array.from({ length: 80 }, (_, i) => `u ${i + 1}`).join("\n") + "\n" });
    const body = (await post(view.id, { at: { token: { fileId: "f1", side: "new", token: 0 } }, kind: "open", line: 20 })).json();
    expect(body).toMatchObject({ status: "ready", source: { origin: "repo", path: "src/util.ts", sha: HEAD, start: 10, end: 60, totalLines: 80, nameLine: 20 } });
    expect(warmed).toHaveLength(1);
    expect((await post(view.id, { at: { token: { fileId: "f1", side: "new", token: 0 } }, kind: "nope", line: 1 })).statusCode).toBe(400);
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    expect((await post(view.id, { at: { token: { fileId: "f1", side: "new", token: 0 } }, kind: "quickinfo", line: 1, col: 1 })).json()).toEqual({ error: "lookup_unavailable", reason: "not_current" });
  });
});

describe("GET /api/review-views/:id/evidence/:evidenceId/source (§18.14.9)", () => {
  const evidence = [
    { id: "e1", kind: "source", label: "a 的改动", path: "src/a.ts", startLine: 11, endLine: 12, verification: "verified" },
    { id: "e2", kind: "source", label: "仓库里的 z", path: "src/z.ts", startLine: 4, verification: "verified" },
    { id: "e3", kind: "doc", label: "文档", path: "README.md", quote: "q", verification: "verified" },
  ];
  const setupEvidence = async (options: { lookup?: LookupService } = {}) => {
    const context = await setup(options.lookup ? { lookup: options.lookup } : {});
    await context.store.updateReviewView(context.view.id, { view: { evidence } as unknown as NonNullable<ReviewViewRecord["view"]> });
    context.gitlab.blobs.set(`${HEAD}:src/a.ts`, { contentType: "text/plain", body: Array.from({ length: 50 }, (_, i) => `a ${i + 1}`).join("\n") + "\n" });
    context.gitlab.blobs.set(`${HEAD}:src/z.ts`, { contentType: "text/plain", body: Array.from({ length: 300 }, (_, i) => `z ${i + 1}`).join("\n") + "\n" });
    return context;
  };
  const url = (viewId: string, id: string, query = "") => `/api/review-views/${viewId}/evidence/${id}/source${query}`;

  it("the cited lines with 8 either side at the head, read with the reader's token; a diff file carries its fileId", async () => {
    const { view, gitlab, tokens } = await setupEvidence();
    const inDiff = await inject("GET", url(view.id, "e1"), undefined, READER);
    expect(inDiff.statusCode).toBe(200);
    expect(inDiff.json()).toEqual({
      origin: "diff", path: "src/a.ts", side: "new", sha: HEAD, fileId: "f1", declStart: 11, declEnd: 12, nameLine: 11,
      start: 3, end: 20, totalLines: 50, lines: Array.from({ length: 18 }, (_, i) => `a ${i + 3}`),
    });
    const outside = await inject("GET", url(view.id, "e2"), undefined, READER);
    expect(outside.json()).toMatchObject({ origin: "repo", path: "src/z.ts", declStart: 4, declEnd: 4, start: 1, end: 12, totalLines: 300 });
    expect(outside.json().fileId).toBeUndefined();
    expect(outside.json().at).toBeUndefined();
    expect(tokens.every((token) => token === "user-token")).toBe(true);
    expect(gitlab.calls).toEqual([["downloadProjectFileRaw", 7, "src/a.ts", HEAD], ["downloadProjectFileRaw", 7, "src/z.ts", HEAD]]);
    const ranged = await inject("GET", url(view.id, "e2", "?start=100&end=119"), undefined, READER);
    expect(ranged.json()).toMatchObject({ start: 100, end: 119, lines: Array.from({ length: 20 }, (_, i) => `z ${i + 100}`) });
  });

  it("only a source evidence of this view; the path is never the request's; bad ranges are 400", async () => {
    const { view } = await setupEvidence();
    for (const id of ["e3", "nope", "..%2F..%2Fetc%2Fpasswd"]) {
      const response = await inject("GET", url(view.id, id), undefined, READER);
      expect(response.statusCode, id).toBe(404);
      expect(response.json(), id).toEqual({ error: "evidence_not_found" });
    }
    expect((await inject("GET", url(view.id, "e2", "?path=etc/passwd"), undefined, READER)).json()).toMatchObject({ path: "src/z.ts" });
    expect((await inject("GET", url(view.id, "e2", "?start=9&end=3"), undefined, READER)).statusCode).toBe(400);
    expect((await inject("GET", url(view.id, "e2", "?start=1&end=500"), undefined, READER)).statusCode).toBe(400);
  });

  it("with lookups on: an anchor for the file at the head, on the current view only", async () => {
    const asked: LookupTarget[] = [];
    const service = new LookupService(DEFAULT_LOOKUP_CONFIG, { scratchRoot: "/tmp/x", prepare: async () => { throw new Error("unused"); }, start: () => { throw new Error("unused"); } });
    service.lookup = async (target) => {
      asked.push(target);
      return { status: "ready", answer: { token: { line: 4, col: 1, len: 1, hover: "const z: number" } } };
    };
    const { view, store } = await setupEvidence({ lookup: service });
    const source = (await inject("GET", url(view.id, "e2"), undefined, READER)).json();
    expect(source.at).toEqual(expect.any(String));
    const card = await inject("POST", `/api/review-views/${view.id}/lookup`, { at: { lookup: source.at }, kind: "quickinfo", line: 4, col: 1 }, READER);
    expect(card.json()).toMatchObject({ status: "ready", token: { hover: "const z: number" } });
    expect(asked[0]).toMatchObject({ sha: HEAD, language: "ts", file: { kind: "repo", path: "src/z.ts" } });
    await store.updateReviewView(view.id, { status: "SUPERSEDED" });
    const stale = (await inject("GET", url(view.id, "e2"), undefined, READER)).json();
    expect(stale.at).toBeUndefined();
    expect(stale.lines).toHaveLength(12);
  });
});
