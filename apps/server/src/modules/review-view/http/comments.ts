import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  GitLabRequestError,
  type GitLabClient,
  type GitLabDiscussionNotePosition,
  type GitLabDraftNote,
  type GitLabMergeRequestDiscussion,
  type GitLabMergeRequestNote,
  type GitLabNoteRendering,
} from "@ci-agent/gitlab";
import { reviewFileDefinition } from "@ci-agent/shared";
import type {
  ReviewViewCommentAnchor,
  ReviewViewCommentResult,
  ReviewViewDefinitionSource,
  ReviewViewDefinitionUnavailable,
  ReviewViewDependencyFallback,
  ReviewViewDiscussion,
  ReviewViewDiscussionsResponse,
  ReviewViewDraft,
  ReviewViewFileLines,
  ReviewViewHoverDef,
  ReviewViewHoverReferenceSet,
  ReviewViewHoverSymbol,
  ReviewViewHoverToken,
  ReviewViewNote,
  ReviewViewLookupRequest,
  ReviewViewLookupResponse,
  ReviewViewReferences,
  ReviewViewReferencesUnavailable,
  ReviewViewOriginalPosition,
  ReviewViewUpload,
  ReviewViewUser,
  DiffFile,
  DiffSnapshot,
} from "@ci-agent/shared";

import { anchorToPosition, carryPositionToAnchor, type PositionCarrySource } from "../anchor.ts";
import { REVIEW_VIEW_LINEAGE_MAX_HOPS } from "../lineage.ts";
import { isSha, reviewViewDiffKey } from "../commits.ts";
import { comparisonHoverFile } from "../comparison-hover.ts";
import { dependencySourceWindow, readDependencySource } from "../dependency-source.ts";
import type { CodeIndexStore } from "../../../services/code-index/code-index.ts";
import type { LookupService, LookupTarget } from "../lookup.ts";
import { currentViewCheck, type CurrentViewStore } from "../hover.ts";
import { linkLookupComponentDocs } from "../component-docs.ts";
import { isGoPath, referenceKeyOf } from "../hover-index.ts";
import {
  diffPlaces,
  emptyReferences,
  indexReferenceList,
  indexReferences,
  indexSymbolFor,
  preciseReferences,
  referenceScope,
  referenceSourceWindow,
  referenceTool,
  type RawReference,
} from "../references.ts";
import type { MergeRequestLifecycleStore, ReviewViewRecord, ReviewViewStore } from "../../../store.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser } from "../../../http/gitlab-user-auth.ts";

/** What these routes read through the store: their own calls, plus what `currentViewCheck` needs (consolidation plan 1.4, B1b). */
type CommentRoutesStore = Pick<ReviewViewStore, "getReviewView" | "getReviewViewDiff" | "getReviewViewHoverComponentDoc" | "getReviewViewHoverFile" | "getReviewViewHoverReferences" | "getReviewViewHoverSnippet" | "getReviewViewHoverSummary" | "listReviewViewHoverComponentDocKeys">
  & Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">
  & CurrentViewStore;

/**
 * §13.5 comments on a review view. Everything lives on GitLab: each request
 * is forwarded with the signed-in user's own OAuth token (never the bot's) and
 * nothing is stored here. Read access is the view's own (Reporter+, else
 * 404); every write also needs the write scope. A CLOSED view (or one whose
 * lifecycle ended) is read-only; a SUPERSEDED one still takes replies,
 * resolves, reactions and edits, but no new diff comments.
 *
 * Bodies and attachments are never logged: failures log the GitLab status only.
 */

const REPORTER_ACCESS = 20;
/** GitLab's own note length limit. */
const MAX_BODY_LENGTH = 1_000_000;
const NUMERIC_ID = /^\d{1,19}$/;
const DISCUSSION_ID = /^[0-9a-f]{1,64}$/i;
const EMOJI_NAME = /^[a-z0-9_+-]{1,100}$/i;
/** GitLab's upload secrets are 32 hex characters (older ones 10+). */
const UPLOAD_SECRET = /^[0-9a-f]{10,64}$/i;
const UPLOAD_FILENAME = /^[^/\\\u0000-\u001f]{1,255}$/;
/**
 * §15.1.4: binary images the blob route previews, by extension. The type
 * sent is taken from here, never from GitLab's answer. SVG is text and shows
 * as a diff, so it is not here.
 */
const BLOB_IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};
const DEFAULT_BLOB_MAX_BYTES = 5 * 1024 * 1024;
/** §18.9.3: one expand click reads 20 lines; "展开全部" at most 60. */
const MAX_LINES_PER_READ = 200;

/**
 * §18.8.18 why a list falls back to an on-demand references request:
 * the extractors skipped the def (budget, size cap, timeout, error), the
 * index never reached it, or the view has no table. `too_many` is tried once
 * too — on demand the def has its own 3 s instead of a share of the pass's
 * budget; a second timeout comes back skipped and is kept as the reason.
 */
const ONDEMAND_REASONS = new Set<NonNullable<ReviewViewReferences["reason"]>>(["budget", "size_cap", "too_many", "error", "not_indexed", "unavailable"]);
/** How long the references route waits for an on-demand answer before saying「按需计算中」(a cached one is instant). */
const ONDEMAND_WAIT_MS = 300;

/** §18.14.9 the lines first read for a source evidence: its range with 8 lines either side, within one read. */
export function evidenceSourceWindow(startLine: number, endLine: number): { start: number; end: number } {
  const start = Math.max(1, startLine - 8);
  return { start, end: Math.min(endLine + 8, start + MAX_LINES_PER_READ - 1) };
}
const LINE_NUMBER = /^-?\d{1,9}$/;
const TOKEN_INDEX = /^\d{1,9}$/;
function tokenOf(query: { token?: unknown; symbol?: unknown; side?: unknown }): number | "file" | undefined {
  if (query.token === "file" && query.symbol === undefined && (query.side ?? "new") === "new") return "file";
  return typeof query.token === "string" && TOKEN_INDEX.test(query.token) ? Number(query.token) : undefined;
}
/** §18.8.14 lines around the declaration in the default peek window. */
const DEFINITION_CONTEXT_LINES = 10;
/** §18.8.14 lines below the name always shown, so a one-line def without a known end still reads as code. */
const DEFINITION_MIN_LINES_BELOW_NAME = 20;

/** The preview type of a binary file's path, or undefined when it is not a previewable image. */
export function reviewViewBlobType(path: string | null): string | undefined {
  const match = path?.toLowerCase().match(/\.[a-z0-9]+$/);
  return match ? BLOB_IMAGE_TYPES[match[0]] : undefined;
}

/** Shown inline; everything else downloads. */
const INLINE_IMAGE = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)(;|$)/i;

/** The GitLab calls these routes make, all with the user's token. */
export type ReviewViewCommentsGitLab = Pick<
  GitLabClient,
  | "getMergeRequest"
  | "getProject"
  | "getMergeRequestNote"
  | "createMergeRequestNote"
  | "listAllMergeRequestDiscussions"
  | "listMergeRequestNoteRenderings"
  | "createMergeRequestDiscussion"
  | "createMergeRequestDiscussionNote"
  | "updateMergeRequestNote"
  | "deleteMergeRequestNote"
  | "resolveMergeRequestDiscussion"
  | "listMergeRequestDraftNotes"
  | "getMergeRequestDraftNote"
  | "createMergeRequestDraftNote"
  | "updateMergeRequestDraftNote"
  | "deleteMergeRequestDraftNote"
  | "bulkPublishMergeRequestDraftNotes"
  | "listMergeRequestNoteAwardEmoji"
  | "createMergeRequestNoteAwardEmoji"
  | "deleteMergeRequestNoteAwardEmoji"
  | "uploadProjectFile"
  | "downloadProjectUpload"
  | "downloadProjectFileRaw"
  | "renderMarkdown"
>;

export interface ReviewViewCommentRoutesDeps {
  store: CommentRoutesStore;
  hasProjectAccess: (request: FastifyRequest, projectId: number, minimumAccessLevel: number) => Promise<boolean>;
  gitlabForUser: (user: AuthenticatedGitLabUser) => ReviewViewCommentsGitLab;
  /** `config.botUsername`: notes by this account get `author.bot` (§13.8-1). */
  botUsername: string;
  /** `REVIEW_VIEW_BLOB_MAX_BYTES` (§15.1.4); defaults to 5 MB. */
  blobMaxBytes?: number;
  /**
   * §18.8.14 `<REVIEW_VIEW_HOVER_ROOT>/cache`, where a dependency def's whole
   * file is read (`def.cachePath`); absent when hovering is off: snippets only.
   */
  nativeSymbolProjects?: ReadonlySet<number> | undefined;
  hoverCacheRoot?: string;
  /** §18.5 the code index store, for §18.8.18 references without a precise answer; absent when the index is off. */
  codeIndexStore?: CodeIndexStore;
  /** §18.8.19 the lookup sessions; absent when hover types or lookups are off. */
  lookup?: LookupService;
}

/** §18.8.19 anchors issued to the page: id → the view and the file it names. Least recently used out past 20 000. */
const lookupAnchors = new Map<string, { viewId: string; target: LookupTarget }>();

function issueAnchor(viewId: string, target: LookupTarget): string {
  const id = randomUUID();
  lookupAnchors.set(id, { viewId, target });
  while (lookupAnchors.size > 20_000) lookupAnchors.delete(lookupAnchors.keys().next().value!);
  return id;
}

interface Context {
  view: ReviewViewRecord;
  user: AuthenticatedGitLabUser;
  gitlab: ReviewViewCommentsGitLab;
  botUsername: string;
}

type Gate = "read" | "write";

export function registerReviewViewCommentRoutes(fastify: FastifyInstance, deps: ReviewViewCommentRoutesDeps): void {
  // Encapsulated so the pass-through multipart parser only exists for these routes.
  void fastify.register(async (scope) => {
    // Uploads are streamed to GitLab untouched: no buffering, no temp files.
    scope.addContentTypeParser("multipart/form-data", (_request, payload, done) => done(null, payload));
    registerRoutes(scope, deps);
  });
}

function registerRoutes(fastify: FastifyInstance, deps: ReviewViewCommentRoutesDeps): void {
  const { store } = deps;
  const nativeSymbols = (view: ReviewViewRecord) => deps.nativeSymbolProjects?.has(view.projectId) === true;
  const staleSymbols = async (view: ReviewViewRecord) => {
    const native = nativeSymbols(view);
    if (await currentViewCheck(store, view, native)) return true;
    return native && (await store.getReviewViewHoverSummary(view.id))?.headSha !== view.headSha;
  };

  // The same f1 can denote different files in different comparisons. Reuse
  // the file route's binding to a stored range and the exact rendered slice.
  const symbolsFor = async (view: ReviewViewRecord, fileId: string, query: { from?: unknown; to?: unknown }) => {
    const read = (id: string) => store.getReviewViewHoverFile(view.id, id);
    if (query.from === undefined && query.to === undefined) return { slice: await read(fileId), comparison: undefined };
    const selected = await diffFileOf(store, view, fileId, query);
    if (!selected || selected === "invalid" || !selected.comparison || !view.diff) return undefined;
    return { slice: await comparisonHoverFile(view.diff, selected.comparison, selected.file, read), comparison: selected.comparison };
  };

  const definitionFor = async (
    view: ReviewViewRecord, fileId: string, side: "old" | "new", token: number | "file",
    query: { symbol?: unknown; from?: unknown; to?: unknown },
  ) => {
    if (token === "file") {
      const selected = await diffFileOf(store, view, fileId, query);
      if (!selected || selected === "invalid" || selected.newRef !== view.headSha) return undefined;
      return { def: reviewFileDefinition(selected.file), comparison: selected.comparison };
    }
    const selected = await symbolsFor(view, fileId, query);
    if (!selected) return undefined;
    const { slice, comparison } = selected;
    const tokens = side === "old" ? slice?.oldTokens : slice?.tokens;
    const shown = Array.isArray(tokens) ? tokens[token] : undefined;
    if (comparison && !shown) return { comparison, def: undefined };
    const symbol = typeof query.symbol === "string" && Object.hasOwn(slice?.symbols ?? {}, query.symbol) ? slice!.symbols![query.symbol] : undefined;
    return { def: typeof query.symbol === "string" ? symbol?.def : shown?.def, symbol, shown, comparison };
  };

  /**
   * Resolves the view and the caller, or answers for them: 404 when the view
   * is not readable, 401 without a GitLab login, 403 without the write scope
   * for a write, 409 `review_view_closed` for a write on a read-only view.
   */
  const contextFor = async (request: FastifyRequest, reply: FastifyReply, gate: Gate): Promise<Context | undefined> => {
    const id = (request.params as { id: string }).id;
    const view = await store.getReviewView(id);
    if (!view || !(await deps.hasProjectAccess(request, view.projectId, REPORTER_ACCESS))) {
      reply.code(404).send({ error: "review_view_not_found" });
      return undefined;
    }
    const user = oauthUserFromRequest(request);
    if (!user) {
      reply.code(401).send({ error: "gitlab_login_required", message: "需要先用 GitLab 登录" });
      return undefined;
    }
    if (gate === "write") {
      if (!hasWriteScope(user)) {
        reply.code(403).send({ error: "gitlab_write_scope_required", message: "需要 GitLab 写权限（api scope）" });
        return undefined;
      }
      if (!(await writable(store, view))) {
        reply.code(409).send({ error: "review_view_closed" });
        return undefined;
      }
    }
    return { view, user, gitlab: deps.gitlabForUser(user), botUsername: deps.botUsername };
  };

  /**
   * A text file at `ref` as lines, read with the reader's token: `too_large`
   * past `REVIEW_VIEW_BLOB_MAX_BYTES`, `binary` when it has a NUL byte (git's
   * own test). GitLab's refusals are thrown for `gitlabFailure`.
   */
  const readTextLines = async (
    ctx: Context,
    path: string,
    ref: string,
  ): Promise<{ kind: "lines"; lines: string[] } | { kind: "too_large"; maxBytes: number } | { kind: "binary" }> => {
    const maxBytes = deps.blobMaxBytes ?? DEFAULT_BLOB_MAX_BYTES;
    const blob = await ctx.gitlab.downloadProjectFileRaw(ctx.view.projectId, path, ref);
    const declared = blob.contentLength ? Number(blob.contentLength) : Number.NaN;
    if (Number.isFinite(declared) && declared > maxBytes) {
      await blob.body?.cancel();
      return { kind: "too_large", maxBytes };
    }
    const content = await readUpTo(blob.body, maxBytes);
    if (!content) return { kind: "too_large", maxBytes };
    // The diff (or the index) called it text, but the bytes at this sha may not be.
    if (content.includes(0)) return { kind: "binary" };
    return { kind: "lines", lines: splitLines(content.toString("utf8")) };
  };

  fastify.get("/api/review-views/:id/discussions", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    try {
      const body: ReviewViewDiscussionsResponse = { currentUser: reviewViewUserOf(ctx.user), discussions: await loadDiscussions(store, ctx) };
      return reply.send(body);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.get("/api/review-views/:id/drafts", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    try {
      const drafts = await ctx.gitlab.listMergeRequestDraftNotes(ctx.view.projectId, ctx.view.mergeRequestIid);
      const sources = await loadPositionSources(store, ctx.view, drafts.map((draft) => draft.position));
      return reply.send(drafts.map((draft) => draftOf(ctx.view, draft, sources)));
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.post("/api/review-views/:id/comments", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const input = request.body as { headSha?: unknown; anchor?: unknown; body?: unknown; draft?: unknown } | undefined;
    const body = bodyOf(input?.body);
    if (!body.ok) return reply.code(400).send(body.error);
    const anchor = anchorOf(input?.anchor);
    if (!anchor) return reply.code(400).send({ error: "invalid_anchor", message: "anchor 需要 hunkId 或 fileId、side、line" });
    if (typeof input?.headSha !== "string" || typeof input.draft !== "boolean") {
      return reply.code(400).send({ error: "invalid_request", message: "需要 headSha 与 draft" });
    }
    const { view, gitlab } = ctx;
    if (view.status === "SUPERSEDED" || input.headSha !== view.headSha) {
      return reply.code(409).send({ error: "review_view_stale", headSha: view.headSha });
    }
    if (!view.diff) return reply.code(409).send({ error: "review_view_not_ready", message: "视图还没有 diff，不能评论" });
    const mapped = anchorToPosition(view.diff, anchor);
    if (!mapped.ok) return reply.code(400).send({ error: mapped.error, message: mapped.message });
    try {
      // The view's head must still be the MR's: a comment on an older diff
      // would land as outdated the moment it is posted.
      const mergeRequest = await gitlab.getMergeRequest(view.projectId, view.mergeRequestIid);
      const currentHead = mergeRequest.diff_refs?.head_sha ?? mergeRequest.sha;
      if (currentHead !== view.headSha) {
        return reply.code(409).send({ error: "review_view_stale", headSha: view.headSha, currentHeadSha: currentHead ?? null });
      }
      if (input.draft) {
        const draft = await gitlab.createMergeRequestDraftNote({
          projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, body: body.value, position: mapped.position,
        });
        return reply.code(201).send({ draft: true, draftId: String(draft?.id ?? "") } satisfies ReviewViewCommentResult);
      }
      const created = await gitlab.createMergeRequestDiscussion({
        projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, body: body.value, position: mapped.position,
      });
      return reply.code(201).send({
        draft: false, discussionId: String(created?.id ?? ""), noteId: String(created?.notes?.[0]?.id ?? ""),
      } satisfies ReviewViewCommentResult);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.post("/api/review-views/:id/discussions/:did/notes", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const discussionId = (request.params as { did: string }).did;
    if (!DISCUSSION_ID.test(discussionId)) return reply.code(400).send({ error: "invalid_discussion_id" });
    const input = request.body as { body?: unknown; draft?: unknown } | undefined;
    const body = bodyOf(input?.body);
    if (!body.ok) return reply.code(400).send(body.error);
    if (input?.draft !== undefined && typeof input.draft !== "boolean") {
      return reply.code(400).send({ error: "invalid_request", message: "draft 必须是布尔值" });
    }
    const { view, gitlab } = ctx;
    try {
      if (input?.draft) {
        const draft = await gitlab.createMergeRequestDraftNote({
          projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, body: body.value, inReplyToDiscussionId: discussionId,
        });
        return reply.code(201).send({ draft: true, draftId: String(draft?.id ?? "") } satisfies ReviewViewCommentResult);
      }
      const note = await gitlab.createMergeRequestDiscussionNote({
        projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, discussionId, body: body.value,
      });
      return reply.code(201).send({ draft: false, discussionId, noteId: String(note?.id ?? "") } satisfies ReviewViewCommentResult);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.put("/api/review-views/:id/discussions/:did", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const discussionId = (request.params as { did: string }).did;
    if (!DISCUSSION_ID.test(discussionId)) return reply.code(400).send({ error: "invalid_discussion_id" });
    const resolved = (request.body as { resolved?: unknown } | undefined)?.resolved;
    if (typeof resolved !== "boolean") return reply.code(400).send({ error: "invalid_request", message: "resolved 必须是布尔值" });
    try {
      await ctx.gitlab.resolveMergeRequestDiscussion(ctx.view.projectId, ctx.view.mergeRequestIid, discussionId, resolved);
      return reply.send({ discussionId, resolved });
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.put("/api/review-views/:id/notes/:noteId", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const noteId = (request.params as { noteId: string }).noteId;
    if (!NUMERIC_ID.test(noteId)) return reply.code(400).send({ error: "invalid_note_id" });
    const body = bodyOf((request.body as { body?: unknown } | undefined)?.body);
    if (!body.ok) return reply.code(400).send(body.error);
    try {
      if (!(await ownNote(ctx, noteId, reply))) return reply;
      await ctx.gitlab.updateMergeRequestNote({
        projectId: ctx.view.projectId, mergeRequestIid: ctx.view.mergeRequestIid, noteId, body: body.value,
      });
      return reply.send({ noteId });
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.delete("/api/review-views/:id/notes/:noteId", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const noteId = (request.params as { noteId: string }).noteId;
    if (!NUMERIC_ID.test(noteId)) return reply.code(400).send({ error: "invalid_note_id" });
    try {
      if (!(await ownNote(ctx, noteId, reply))) return reply;
      await ctx.gitlab.deleteMergeRequestNote({ projectId: ctx.view.projectId, mergeRequestIid: ctx.view.mergeRequestIid, noteId });
      return reply.code(204).send();
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /**
   * §13.8-4: GitLab's bulk_publish, then the optional summary as a plain MR
   * note. When the drafts went out but the summary did not, the answer says
   * so (`published: true`) so the console does not offer to publish again.
   */
  fastify.post("/api/review-views/:id/drafts/publish", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const raw = (request.body as { summary?: unknown } | undefined)?.summary;
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      return reply.code(400).send({ error: "invalid_summary", message: "summary 必须是字符串" });
    }
    const summary = typeof raw === "string" ? raw.trim() : "";
    if (summary.length > MAX_BODY_LENGTH) {
      return reply.code(400).send({ error: "body_too_long", message: `评审总述不能超过 ${MAX_BODY_LENGTH} 字符` });
    }
    const { view, gitlab } = ctx;
    try {
      await gitlab.bulkPublishMergeRequestDraftNotes(view.projectId, view.mergeRequestIid);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
    if (!summary) return reply.code(204).send();
    try {
      await gitlab.createMergeRequestNote({ projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, body: summary });
      return reply.code(204).send();
    } catch (error) {
      request.log.warn({ gitlabStatus: error instanceof GitLabRequestError ? error.statusCode : undefined }, "review view publish summary failed");
      return reply.code(502).send({
        error: "publish_summary_failed",
        published: true,
        message: "草稿已全部发布，但评审总述没有发出，请到 MR 上补发",
      });
    }
  });

  // GitLab only ever lets a user see and change their own drafts, so no author check is needed here.
  // GitLab's draft edit overwrites `position` with whatever the request carries
  // (nothing → a plain MR comment), so the draft's own position, read back from
  // GitLab with its original shas and line range, goes along with the new text.
  // The view's head plays no part: the draft stays where it was written.
  fastify.put("/api/review-views/:id/drafts/:draftId", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const draftId = (request.params as { draftId: string }).draftId;
    if (!NUMERIC_ID.test(draftId)) return reply.code(400).send({ error: "invalid_draft_id" });
    const body = bodyOf((request.body as { body?: unknown } | undefined)?.body);
    if (!body.ok) return reply.code(400).send(body.error);
    try {
      const { projectId, mergeRequestIid } = ctx.view;
      const existing = await ctx.gitlab.getMergeRequestDraftNote(projectId, mergeRequestIid, draftId);
      await ctx.gitlab.updateMergeRequestDraftNote(projectId, mergeRequestIid, draftId, body.value, existing.position);
      return reply.send({ draftId });
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.delete("/api/review-views/:id/drafts/:draftId", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const draftId = (request.params as { draftId: string }).draftId;
    if (!NUMERIC_ID.test(draftId)) return reply.code(400).send({ error: "invalid_draft_id" });
    try {
      await ctx.gitlab.deleteMergeRequestDraftNote(ctx.view.projectId, ctx.view.mergeRequestIid, draftId);
      return reply.code(204).send();
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.post("/api/review-views/:id/uploads", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const contentType = request.headers["content-type"] ?? "";
    if (!/^multipart\/form-data;\s*boundary=/i.test(contentType)) {
      return reply.code(415).send({ error: "multipart_required", message: "上传需要 multipart/form-data，文件字段名为 file" });
    }
    const contentLength = request.headers["content-length"];
    try {
      const upload = await ctx.gitlab.uploadProjectFile(
        ctx.view.projectId,
        request.body as AsyncIterable<Uint8Array>,
        contentType,
        typeof contentLength === "string" ? contentLength : undefined,
      );
      const result: ReviewViewUpload = {
        markdown: upload.markdown ?? "",
        url: upload.url ?? "",
        ...(upload.alt ? { alt: upload.alt } : {}),
        ...(upload.full_path ? { fullPath: upload.full_path } : {}),
      };
      return reply.code(201).send(result);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /**
   * An attachment of the MR's project, for the images and links in rendered
   * notes (the console rewrites `/uploads/<secret>/<file>` here). Fetched with
   * the reader's own token and streamed; nothing is cached. Served sandboxed
   * so an uploaded HTML or SVG file cannot run script on this origin.
   */
  fastify.get("/api/review-views/:id/attachments/:secret/:filename", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const { secret, filename } = request.params as { secret: string; filename: string };
    if (!UPLOAD_SECRET.test(secret) || !UPLOAD_FILENAME.test(filename)) {
      return reply.code(400).send({ error: "invalid_attachment" });
    }
    try {
      const upload = await ctx.gitlab.downloadProjectUpload(ctx.view.projectId, secret, filename);
      const image = INLINE_IMAGE.test(upload.contentType);
      reply
        .header("content-type", upload.contentType)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
        .header("cache-control", "private, no-store")
        .header("content-disposition", `${image ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`);
      if (upload.contentLength) reply.header("content-length", upload.contentLength);
      return reply.send(upload.body ? Readable.fromWeb(upload.body as NodeReadableStream<Uint8Array>) : "");
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /**
   * §15.1.4: a binary image of the view's diff, at the view's head (`side=new`,
   * the default) or base (`side=old`). Read with the reader's own token,
   * streamed, never cached; only binary files with an image extension, typed
   * by extension, sandboxed like attachments.
   */
  fastify.get("/api/review-views/:id/files/:fileId/blob", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const { fileId } = request.params as { fileId: string };
    const side = (request.query as { side?: unknown }).side ?? "new";
    if (side !== "new" && side !== "old") {
      return reply.code(400).send({ error: "invalid_side", message: "side 只能是 new 或 old" });
    }
    const target = await diffFileOf(store, ctx.view, fileId, request.query);
    if (target === "invalid") return reply.code(400).send({ error: "review_view_diff_range" });
    const file = target?.file;
    const path = side === "new" ? file?.newPath : file?.oldPath;
    const type = reviewViewBlobType(path ?? null);
    if (!file || !file.binary || !path || !type) {
      return reply.code(404).send({ error: "review_view_blob_not_found" });
    }
    const ref = side === "new" ? target!.newRef : target!.oldRef;
    const maxBytes = deps.blobMaxBytes ?? DEFAULT_BLOB_MAX_BYTES;
    try {
      const blob = await ctx.gitlab.downloadProjectFileRaw(ctx.view.projectId, path, ref);
      const declared = blob.contentLength ? Number(blob.contentLength) : Number.NaN;
      let body: Readable | Buffer;
      if (Number.isFinite(declared)) {
        if (declared > maxBytes) {
          await blob.body?.cancel();
          return reply.code(413).send({ error: "review_view_blob_too_large", maxBytes });
        }
        body = blob.body ? Readable.fromWeb(blob.body as NodeReadableStream<Uint8Array>) : Buffer.alloc(0);
      } else {
        // No length from GitLab: read up to the limit, so an oversized image is a clean 413 and its download is cancelled.
        const read = await readUpTo(blob.body, maxBytes);
        if (!read) {
          return reply.code(413).send({ error: "review_view_blob_too_large", maxBytes });
        }
        body = read;
      }
      reply
        .header("content-type", type)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:")
        .header("cache-control", "private, no-store")
        .header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(path.split("/").pop() ?? "image")}`)
        .header("content-length", String(Buffer.isBuffer(body) ? body.length : declared));
      return reply.send(body);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /**
   * §18.9.3: lines `start..end` (1-based, inclusive) of a text file of the
   * view's diff, at the head (`side=new`, the default) or base (`side=old`),
   * for expanding the unchanged lines between hunks. Read with the reader's
   * own token, never cached. At most `MAX_LINES_PER_READ` lines a request;
   * the range is clamped to the file, and `totalLines` tells the console
   * where the file ends.
   */
  fastify.get("/api/review-views/:id/files/:fileId/lines", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const { fileId } = request.params as { fileId: string };
    const query = request.query as { side?: unknown; start?: unknown; end?: unknown };
    const side = query.side ?? "new";
    if (side !== "new" && side !== "old") {
      return reply.code(400).send({ error: "invalid_side", message: "side 只能是 new 或 old" });
    }
    const start = lineNumberOf(query.start);
    const end = lineNumberOf(query.end);
    if (start === undefined || end === undefined || end < start) {
      return reply.code(400).send({ error: "invalid_range", message: "start 与 end 需要是整数，且 end 不小于 start" });
    }
    if (end - start + 1 > MAX_LINES_PER_READ) {
      return reply.code(400).send({ error: "range_too_large", message: `一次最多读取 ${MAX_LINES_PER_READ} 行`, maxLines: MAX_LINES_PER_READ });
    }
    const target = await diffFileOf(store, ctx.view, fileId, request.query);
    if (target === "invalid") return reply.code(400).send({ error: "review_view_diff_range" });
    const file = target?.file;
    const path = side === "new" ? file?.newPath : file?.oldPath;
    if (!file || file.binary || !path) {
      return reply.code(404).send({ error: "review_view_file_not_found" });
    }
    const ref = side === "new" ? target!.newRef : target!.oldRef;
    try {
      const read = await readTextLines(ctx, path, ref);
      if (read.kind !== "lines") return sendUnreadable(reply, read);
      const all = read.lines;
      const from = Math.max(1, start);
      const to = Math.min(all.length, end);
      const result: ReviewViewFileLines = {
        start: from,
        end: to,
        totalLines: all.length,
        lines: from <= to ? all.slice(from - 1, to) : [],
      };
      return reply.header("cache-control", "private, no-store").send(result);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /**
   * §18.8.14 the source of a token's (or a reached symbol's) definition, for
   * the peek panel. The def comes from the stored slice of `fileId`; the path
   * read is the def's own, never one from the request, so only files the
   * view's index points at can be read. Current view only. A dependency's
   * def answers with its stored snippet; anything else is read from GitLab
   * like the lines route (reader's token, no cache, size cap, NUL = binary).
   */
  fastify.get("/api/review-views/:id/definition", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const query = request.query as { fileId?: unknown; side?: unknown; token?: unknown; symbol?: unknown; start?: unknown; end?: unknown; from?: unknown; to?: unknown };
    const side = query.side ?? "new";
    if (side !== "new" && side !== "old") {
      return reply.code(400).send({ error: "invalid_side", message: "side 只能是 new 或 old" });
    }
    if (typeof query.fileId !== "string" || query.fileId === "") {
      return reply.code(400).send({ error: "invalid_file", message: "需要 fileId" });
    }
    const token = tokenOf(query);
    if (token === undefined) {
      return reply.code(400).send({ error: "invalid_token", message: "token 需要是非负整数下标" });
    }
    if (query.symbol !== undefined && (typeof query.symbol !== "string" || query.symbol === "")) {
      return reply.code(400).send({ error: "invalid_symbol", message: "symbol 需要是符号 id" });
    }
    let range: { start: number; end: number } | undefined;
    if (query.start !== undefined || query.end !== undefined) {
      const start = lineNumberOf(query.start);
      const end = lineNumberOf(query.end);
      if (start === undefined || end === undefined || end < start) {
        return reply.code(400).send({ error: "invalid_range", message: "start 与 end 需要是整数，且 end 不小于 start" });
      }
      if (end - start + 1 > MAX_LINES_PER_READ) {
        return reply.code(400).send({ error: "range_too_large", message: `一次最多读取 ${MAX_LINES_PER_READ} 行`, maxLines: MAX_LINES_PER_READ });
      }
      range = { start, end };
    }
    const unavailable = (reason: ReviewViewDefinitionUnavailable) => reply.code(404).send({ error: "definition_unavailable", reason });

    // §18.8.3: only the current view keeps an index; a historical one is refused even if a row lingers.
    if (await staleSymbols(ctx.view)) return unavailable("not_current");
    const selected = await definitionFor(ctx.view, query.fileId, side, token, query);
    if (!selected) return unavailable("no_source");
    const { def, comparison } = selected;
    if (!def || typeof def.path !== "string" || def.path === "" || !positiveInteger(def.line)) return unavailable("no_def");
    const readSide: "new" | "old" = def.side === "base" ? "old" : "new";
    if (comparison && readSide !== side) return unavailable("no_def");
    const nameLine = def.line;
    const declStart = positiveInteger(def.startLine) ? Math.min(def.startLine, nameLine) : nameLine;
    const declEnd = positiveInteger(def.endLine) ? Math.max(def.endLine, nameLine) : nameLine;

    if (def.external !== undefined) {
      // §18.8.14 the whole file from the hover cache, while it lasts; else the stored snippet, saying why.
      let fallback: ReviewViewDependencyFallback | undefined;
      if (deps.hoverCacheRoot && !nativeSymbols(ctx.view)) {
        const cachePath = (def as { cachePath?: unknown }).cachePath;
        const read = typeof cachePath === "string" && cachePath !== ""
          ? await readDependencySource(deps.hoverCacheRoot, cachePath)
          : { kind: "fallback" as const, reason: "not_recorded" as const };
        if (read.kind === "lines" && read.lines.length > 0) {
          const all = read.lines;
          const window = range ?? dependencySourceWindow(all.length, declStart, nameLine);
          const from = Math.max(1, window.start);
          const to = Math.min(all.length, window.end);
          const result: ReviewViewDefinitionSource = {
            origin: "dependency",
            path: def.path,
            external: def.external,
            side: readSide,
            declStart,
            declEnd,
            nameLine,
            start: from,
            end: to,
            totalLines: all.length,
            lines: from <= to ? all.slice(from - 1, to) : [],
          };
          return reply.header("cache-control", "private, no-store").send(result);
        }
        fallback = read.kind === "fallback" ? read.reason : "unreadable";
        if (fallback === "rejected") request.log.warn({ viewId: ctx.view.id, cachePath }, "review view: dependency cachePath outside the hover cache");
      }
      const snippet = def.snippet !== undefined ? await store.getReviewViewHoverSnippet(ctx.view.id, def.snippet) : undefined;
      if (!snippet || !Array.isArray(snippet.lines) || snippet.lines.length === 0) return unavailable("no_source");
      const end = snippet.start + snippet.lines.length - 1;
      const result: ReviewViewDefinitionSource = {
        origin: "dependency",
        path: def.path,
        external: def.external,
        side: readSide,
        declStart: positiveInteger(def.startLine) ? declStart : snippet.start,
        declEnd: positiveInteger(def.endLine) ? declEnd : end,
        nameLine,
        start: snippet.start,
        end,
        lines: snippet.lines,
        ...(snippet.truncated ? { truncated: true } : {}),
        ...(typeof snippet.elidedAt === "number" ? { elidedAt: snippet.elidedAt } : {}),
        ...(positiveInteger(snippet.commentOmitted) ? { commentOmitted: snippet.commentOmitted } : {}),
        ...(fallback ? { fallback } : {}),
      };
      return reply.header("cache-control", "private, no-store").send(result);
    }

    const revision = comparison ?? ctx.view;
    const ref = readSide === "new" ? revision.headSha : revision.baseSha;
    try {
      const read = await readTextLines(ctx, def.path, ref);
      if (read.kind !== "lines") return sendUnreadable(reply, read);
      const all = read.lines;
      const window = range ?? defaultDefinitionWindow(declStart, declEnd, nameLine);
      const from = Math.max(1, window.start);
      const to = Math.min(all.length, window.end);
      const result: ReviewViewDefinitionSource = {
        origin: def.fileId ? "diff" : "repo",
        path: def.path,
        side: readSide,
        sha: ref,
        ...(def.fileId ? { fileId: def.fileId } : {}),
        declStart,
        declEnd,
        nameLine,
        start: from,
        end: to,
        totalLines: all.length,
        lines: from <= to ? all.slice(from - 1, to) : [],
        ...(declEnd > to ? { truncated: true } : {}),
      };
      return reply.header("cache-control", "private, no-store").send(result);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /**
   * §18.8.18 the def a references request names (the definition route's
   * query: `fileId`, `side`, `token`, `symbol`), or an answer already sent.
   * A deleted token can only use an index of this project's exact base.
   * The request never supplies a repository path or a commit to read.
   */
  const referencesTarget = async (
    request: FastifyRequest,
    reply: FastifyReply,
    ctx: Context,
  ): Promise<{ side: "old" | "new"; sha: string; def: ReviewViewHoverDef; name?: string; comparison?: DiffSnapshot; indexOnly?: RawReference[] } | undefined> => {
    const query = request.query as { fileId?: unknown; side?: unknown; token?: unknown; symbol?: unknown; from?: unknown; to?: unknown };
    const side = query.side ?? "new";
    if (side !== "new" && side !== "old") {
      reply.code(400).send({ error: "invalid_side", message: "side 只能是 new 或 old" });
      return undefined;
    }
    if (typeof query.fileId !== "string" || query.fileId === "") {
      reply.code(400).send({ error: "invalid_file", message: "需要 fileId" });
      return undefined;
    }
    const token = tokenOf(query);
    if (token === undefined) {
      reply.code(400).send({ error: "invalid_token", message: "token 需要是非负整数下标" });
      return undefined;
    }
    if (query.symbol !== undefined && (typeof query.symbol !== "string" || query.symbol === "")) {
      reply.code(400).send({ error: "invalid_symbol", message: "symbol 需要是符号 id" });
      return undefined;
    }
    const unavailable = (reason: ReviewViewReferencesUnavailable) => {
      reply.code(404).send({ error: "references_unavailable", reason });
      return undefined;
    };
    if (await staleSymbols(ctx.view)) return unavailable("not_current");
    const selected = await definitionFor(ctx.view, query.fileId, side, token, query);
    if (!selected) return unavailable("missing_index");
    const { def, comparison, symbol } = selected;
    if (!def || typeof def.path !== "string" || def.path === "" || !positiveInteger(def.line)) return unavailable(comparison ? "missing_index" : "no_def");
    if ((def.side === "base") !== (side === "old")) return unavailable("old_side");
    const revision = comparison ?? ctx.view;
    const sha = side === "old" ? revision.baseSha : revision.headSha;
    const diff = comparison ?? ctx.view.diff;
    // The token's own text, from the diff: the code index tells two names declared on one line apart by it.
    const shown = typeof query.symbol === "string" || def.module ? undefined : selected.shown;
    const text = shown
      ? diff?.files.find((file) => file.fileId === query.fileId)?.hunks
        .flatMap((hunk) => hunk.lines ?? [])
        .find((line) => (side === "old" ? line.oldLine : line.newLine) === shown.line)?.text
      : undefined;
    const name = symbol?.name ?? (shown && text !== undefined ? text.slice(shown.col - 1, shown.col - 1 + shown.len) : undefined);
    const target = { def, sha, ...(comparison && { comparison }) };
    if (side === "old" || sha !== ctx.view.headSha) {
      const reason = comparison ? "missing_index" : "old_side";
      if (!selected.shown || !diff || (side === "old" ? diff.baseSha : diff.headSha) !== sha || def.module || def.external || isGoPath(def.path)) return unavailable(reason);
      const index = await deps.codeIndexStore?.load(ctx.view.projectId, sha);
      const id = index && indexSymbolFor(index, def, name);
      if (!index || !id) return unavailable(reason);
      return { ...target, side, indexOnly: indexReferenceList(index, id) };
    }
    return { ...target, side, ...(name ? { name } : {}) };
  };

  /**
   * §18.8.18 the on-demand fallback (§18.8.19 references) for a repo def at
   * the head the stored set does not cover: answered from the lookup
   * service (whose cache keeps a ready answer, so a symbol is computed once),
   * or `computing` while a request for it runs. One request per symbol and
   * view at a time; a new one counts against the reader's lookup rate.
   */
  const ondemandInFlight = new Map<string, Promise<unknown>>();
  /**
   * A request that failed after the route had already said「按需计算中」(a timeout, the session gone):
   * kept until the reader retries, so the page's polls show why instead of computing it again and again
   *. The lookup service caches only ready answers. Least recently failed out past 2 000.
   */
  const ondemandFailed = new Map<string, { status: "busy" | "unavailable"; reason: string }>();
  const ondemandReferences = async (
    ctx: Context,
    def: ReviewViewHoverDef,
    name: string | undefined,
    reader: string,
    retry: boolean,
  ): Promise<{ kind: "ready"; set: ReviewViewHoverReferenceSet } | { kind: "computing" } | { kind: "skipped" } | { kind: "failed"; status: "busy" | "unavailable"; reason: string }> => {
    const lookup = deps.lookup!;
    const key = `${ctx.view.id}|${referenceKeyOf(def)}`;
    if (ondemandInFlight.has(key)) return { kind: "computing" };
    const failed = ondemandFailed.get(key);
    if (failed && !retry) return { kind: "failed", ...failed };
    ondemandFailed.delete(key);
    let col = def.module ? 1 : def.col;
    if (!col && name) {
      // A def without its column: the name on its line at the head.
      const read = await readTextLines(ctx, def.path, ctx.view.headSha).catch(() => undefined);
      const at = read?.kind === "lines" ? (read.lines[def.line - 1] ?? "").indexOf(name) : -1;
      if (at >= 0) col = at + 1;
    }
    if (!col) return { kind: "skipped" };
    if (!lookup.allow(reader)) return { kind: "failed", status: "busy", reason: "按需查询繁忙，稍后再试" };
    const target: LookupTarget = { projectId: ctx.view.projectId, mergeRequestIid: ctx.view.mergeRequestIid, sha: ctx.view.headSha, language: isGoPath(def.path) ? "go" : "ts", file: { kind: "repo", path: def.path } };
    const asked = lookup.lookup({ ...target, sourceTaskId: ctx.view.viewTaskId ?? ctx.view.reviewTaskId },
      def.module ? "fileReferences" : "references", def.line, col, { maxPerSymbol: 100 });
    const remember = (failure: { status: "busy" | "unavailable"; reason: string }) => {
      ondemandFailed.set(key, failure);
      while (ondemandFailed.size > 2_000) ondemandFailed.delete(ondemandFailed.keys().next().value!);
    };
    const running = asked
      .then(
        (result) => {
          if (result.status === "busy" || result.status === "unavailable") remember({ status: result.status, reason: result.reason });
        },
        () => remember({ status: "unavailable", reason: "按需查询失败" }),
      )
      .finally(() => ondemandInFlight.delete(key));
    ondemandInFlight.set(key, running);
    void running.catch(() => undefined);
    // A cached answer comes back at once; a computed one is picked up by the page's next poll.
    const quick = await Promise.race([asked.then((result) => ({ result }), () => ({ result: undefined })), new Promise<null>((resolve) => setTimeout(() => resolve(null), ONDEMAND_WAIT_MS))]);
    if (quick === null) return { kind: "computing" };
    const result = quick.result;
    if (!result) return { kind: "failed", status: "unavailable", reason: "按需查询失败" };
    if (result.status === "pending") return { kind: "computing" };
    if (result.status === "busy" || result.status === "unavailable") return { kind: "failed", status: result.status, reason: result.reason };
    if (result.status !== "ready") return { kind: "skipped" };
    const set = (result.answer as { set?: ReviewViewHoverReferenceSet }).set;
    return set ? { kind: "ready", set } : { kind: "skipped" };
  };

  /**
   * §18.8.18 the places of a def, in order: the stored precise set, the
   * head's code index (line-level), the on-demand fallback (`reader` set,
   * lookups on, a repo def), else why there is none.
   */
  const referencePlaces = async (
    ctx: Context,
    target: NonNullable<Awaited<ReturnType<typeof referencesTarget>>>,
    reader?: string,
    retry = false,
  ): Promise<{ answer: ReviewViewReferences; list?: RawReference[] }> => {
    const view = ctx.view;
    const { def, name, indexOnly, comparison, side } = target;
    const places = diffPlaces(comparison ?? view.diff ?? { files: [] }, comparison ? undefined : view.view ?? undefined, side);
    if (indexOnly) {
      if (!indexOnly.length && nativeSymbols(view)) return { answer: emptyReferences("none", "not_indexed") };
      return { answer: indexReferences(indexOnly, places, "ready"), list: indexOnly };
    }
    const summary = await store.getReviewViewHoverSummary(view.id);
    const pending = summary?.status === "pending";
    const lookup = await store.getReviewViewHoverReferences(view.id, referenceKeyOf(def));
    if (lookup?.kind === "set") {
      const tool = referenceTool(def, summary?.source);
      const scope = referenceScope(def, lookup.scope);
      return { answer: preciseReferences(lookup.set, places, { ...(tool ? { tool } : {}), ...(scope ? { scope } : {}) }), list: lookup.set.refs };
    }
    const reason: ReviewViewReferences["reason"] | undefined = pending
      ? undefined
      : lookup?.kind === "skipped" ? lookup.reason : lookup?.kind === "missing" ? "not_indexed" : "unavailable";
    // A TS lib global is never listed; Go has no code index; a dependency's symbol is not in it.
    let layer: { answer: ReviewViewReferences; list?: RawReference[] };
    if (def.module || reason === "lib_global" || def.external || isGoPath(def.path) || !deps.codeIndexStore) {
      layer = { answer: emptyReferences(pending ? "pending" : "none", reason) };
    } else {
      const index = await deps.codeIndexStore.load(view.projectId, view.headSha);
      const symbolId = index ? indexSymbolFor(index, def, name) : undefined;
      if (!index || !symbolId) layer = { answer: emptyReferences(pending ? "pending" : "none", reason) };
      else {
        const list = indexReferenceList(index, symbolId);
        layer = { answer: indexReferences(list, places, pending ? "pending" : "ready", reason), list };
      }
    }
    if (nativeSymbols(view)) {
      // An empty code graph is not a successful language-service query.
      return !pending && !layer.list?.length ? { answer: emptyReferences("none", reason) } : layer;
    }
    // The on-demand fallback: a final miss (not while the index may still bring the set) of a repo def at the head.
    if (reader === undefined || pending || !deps.lookup?.config.enabled || def.external || reason === undefined || !ONDEMAND_REASONS.has(reason)) return layer;
    const ondemand = await ondemandReferences(ctx, def, name, reader, retry);
    if (ondemand.kind === "ready") {
      return { answer: { ...preciseReferences(ondemand.set, places, {}), source: "ondemand", tool: "按需计算" }, list: ondemand.set.refs };
    }
    if (ondemand.kind === "computing") return { ...layer, answer: { ...layer.answer, status: "pending", computing: "ondemand" } };
    if (ondemand.kind === "failed") return { ...layer, answer: { ...layer.answer, ondemand: { status: ondemand.status, reason: ondemand.reason } } };
    return layer;
  };

  /**
   * §18.8.18 who uses the definition of a token (or a reached symbol): the
   * extractors' stored set, else the head's code index (line-level), placed
   * against the diff. Old-side references use the base index only.
   */
  fastify.get("/api/review-views/:id/references", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const target = await referencesTarget(request, reply, ctx);
    if (!target) return reply;
    const retry = (request.query as { retry?: unknown }).retry === "1";
    const { answer } = await referencePlaces(ctx, target, `${ctx.user.id}`, retry);
    const { side, sha } = target;
    return reply.header("cache-control", "private, no-store").send({ ...answer, side, sha });
  });

  /**
   * §18.8.21 a component's documentation page, as the hover task stored it
   * (`docsJson`). Current view only, like the definition and references.
   */
  fastify.get("/api/review-views/:id/component-docs/:key", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const { key } = request.params as { key: string };
    if (typeof key !== "string" || key === "" || key.length > 300) {
      return reply.code(400).send({ error: "invalid_key", message: "需要组件文档的键" });
    }
    if (await staleSymbols(ctx.view)) return reply.code(404).send({ error: "component_doc_unavailable", reason: "not_current" });
    const doc = await store.getReviewViewHoverComponentDoc(ctx.view.id, key);
    if (!doc) return reply.code(404).send({ error: "component_doc_unavailable", reason: "missing" });
    return reply.header("cache-control", "private, no-store").send(doc);
  });

  /**
   * §18.8.18 the source around one place of a definition's references, for
   * the 「引用」 tab's preview: read from GitLab at the view's head like the
   * definition route. The place is named by `path` + `line` and must be one
   * of the definition's current places (precise or code index) — a list's
   * ids change when a pending answer turns precise, so they
   * cannot name it; the path is only ever one the list already has.
   */
  fastify.get("/api/review-views/:id/references/source", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const query = request.query as { path?: unknown; line?: unknown; start?: unknown; end?: unknown };
    const placeLine = lineNumberOf(query.line);
    if (typeof query.path !== "string" || query.path === "" || placeLine === undefined) {
      return reply.code(400).send({ error: "invalid_place", message: "需要 path 与 line" });
    }
    let range: { start: number; end: number } | undefined;
    if (query.start !== undefined || query.end !== undefined) {
      const start = lineNumberOf(query.start);
      const end = lineNumberOf(query.end);
      if (start === undefined || end === undefined || end < start) {
        return reply.code(400).send({ error: "invalid_range", message: "start 与 end 需要是整数，且 end 不小于 start" });
      }
      if (end - start + 1 > MAX_LINES_PER_READ) {
        return reply.code(400).send({ error: "range_too_large", message: `一次最多读取 ${MAX_LINES_PER_READ} 行`, maxLines: MAX_LINES_PER_READ });
      }
      range = { start, end };
    }
    const target = await referencesTarget(request, reply, ctx);
    if (!target) return reply;
    const { list } = await referencePlaces(ctx, target, `${ctx.user.id}`);
    const place = list?.find((entry) => entry.path === query.path && entry.line === placeLine);
    if (!place || typeof place.path !== "string" || place.path === "" || !positiveInteger(place.line)) {
      return reply.code(404).send({ error: "reference_not_found" });
    }
    const { side, sha } = target;
    const fileId = (target.comparison ?? ctx.view.diff)?.files.find(file =>
      file.change !== (side === "old" ? "added" : "deleted") && (side === "old" ? file.oldPath : file.newPath) === place.path)?.fileId;
    try {
      const read = await readTextLines(ctx, place.path, sha);
      if (read.kind !== "lines") return sendUnreadable(reply, read);
      const all = read.lines;
      const window = range ?? referenceSourceWindow(place.line);
      const from = Math.max(1, window.start);
      const to = Math.min(all.length, window.end);
      const result: ReviewViewDefinitionSource = {
        origin: fileId ? "diff" : "repo",
        path: place.path,
        side,
        sha,
        ...(fileId ? { fileId } : {}),
        declStart: place.line,
        declEnd: place.line,
        nameLine: place.line,
        start: from,
        end: to,
        totalLines: all.length,
        lines: from <= to ? all.slice(from - 1, to) : [],
        // §18.8.19 the preview's words hover like the definition tab's: an anchor for this file at the head.
        ...(deps.lookup && side === "new" && !target.comparison
          ? { at: issueAnchor(ctx.view.id, { projectId: ctx.view.projectId, mergeRequestIid: ctx.view.mergeRequestIid, sha: ctx.view.headSha, language: isGoPath(place.path) ? "go" : "ts", file: { kind: "repo", path: place.path } }) }
          : {}),
      };
      return reply.header("cache-control", "private, no-store").send(result);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /**
   * §18.14.9 the source a `source` evidence cites, for its hover preview and
   * code dialog: read from GitLab at the view's head (the new side), the
   * cited lines with context, or explicit `start`/`end` (「向上 / 向下展开」).
   * The path is the stored evidence's, never the request's. With lookups on
   * and the view current, `at` lets the dialog's words hover (§18.8.19).
   */
  fastify.get("/api/review-views/:id/evidence/:evidenceId/source", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const { evidenceId } = request.params as { evidenceId: string };
    const evidence = ctx.view.view?.evidence.find((entry) => entry.id === evidenceId);
    if (!evidence || evidence.kind !== "source" || typeof evidence.path !== "string" || evidence.path === "" || !positiveInteger(evidence.startLine)) {
      return reply.code(404).send({ error: "evidence_not_found" });
    }
    const query = request.query as { start?: unknown; end?: unknown };
    let range: { start: number; end: number } | undefined;
    if (query.start !== undefined || query.end !== undefined) {
      const start = lineNumberOf(query.start);
      const end = lineNumberOf(query.end);
      if (start === undefined || end === undefined || end < start) {
        return reply.code(400).send({ error: "invalid_range", message: "start 与 end 需要是整数，且 end 不小于 start" });
      }
      if (end - start + 1 > MAX_LINES_PER_READ) {
        return reply.code(400).send({ error: "range_too_large", message: `一次最多读取 ${MAX_LINES_PER_READ} 行`, maxLines: MAX_LINES_PER_READ });
      }
      range = { start, end };
    }
    const path = evidence.path;
    const startLine = evidence.startLine;
    const endLine = positiveInteger(evidence.endLine) && evidence.endLine >= startLine ? evidence.endLine : startLine;
    const fileId = ctx.view.diff?.files.find((file) => file.newPath === path)?.fileId;
    try {
      const read = await readTextLines(ctx, path, ctx.view.headSha);
      if (read.kind !== "lines") return sendUnreadable(reply, read);
      const all = read.lines;
      const window = range ?? evidenceSourceWindow(startLine, endLine);
      const from = Math.max(1, window.start);
      const to = Math.min(all.length, window.end);
      const current = deps.lookup ? !(await staleSymbols(ctx.view)) : false;
      const result: ReviewViewDefinitionSource = {
        origin: fileId ? "diff" : "repo",
        path,
        side: "new",
        sha: ctx.view.headSha,
        ...(fileId ? { fileId } : {}),
        declStart: startLine,
        declEnd: endLine,
        nameLine: startLine,
        start: from,
        end: to,
        totalLines: all.length,
        lines: from <= to ? all.slice(from - 1, to) : [],
        ...(deps.lookup && current
          ? { at: issueAnchor(ctx.view.id, { projectId: ctx.view.projectId, mergeRequestIid: ctx.view.mergeRequestIid, sha: ctx.view.headSha, language: isGoPath(path) ? "go" : "ts", file: { kind: "repo", path } }) }
          : {}),
      };
      return reply.header("cache-control", "private, no-store").send(result);
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /**
   * §18.8.19 a lookup in a whole file the definition peek shows: the card
   * (quick info and its drill-down table), the references of the definition
   * at a position, or the file's source (`open`). The file is named by an
   * anchor — a stored token's definition, or an id an earlier answer issued —
   * never by a path. Current view, new side only. A session still starting
   * answers 202 `pending`; a reader over the rate limit 429 `busy`.
   */
  fastify.post("/api/review-views/:id/lookup", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const body = (request.body ?? {}) as Partial<ReviewViewLookupRequest>;
    const kind = body.kind;
    const line = lineNumberOf(typeof body.line === "number" ? String(body.line) : body.line);
    const col = body.col === undefined ? undefined : lineNumberOf(typeof body.col === "number" ? String(body.col) : body.col);
    if ((kind !== "quickinfo" && kind !== "references" && kind !== "fileReferences" && kind !== "open") || line === undefined || (kind !== "open" && col === undefined)) {
      return reply.code(400).send({ error: "invalid_lookup", message: "需要 kind、line 与 col" });
    }
    const send = (answer: ReviewViewLookupResponse, code = 200) => reply.code(code).header("cache-control", "private, no-store").send(answer);
    if (!deps.lookup) return send({ status: "unavailable", reason: "部署关闭了按需查询" });
    if (await staleSymbols(ctx.view)) return reply.code(404).send({ error: "lookup_unavailable", reason: "not_current" });

    // The file, by anchor.
    let target: LookupTarget | undefined;
    const at = body.at as { token?: { fileId?: unknown; side?: unknown; token?: unknown; symbol?: unknown }; lookup?: unknown } | undefined;
    if (typeof at?.lookup === "string") {
      const anchor = lookupAnchors.get(at.lookup);
      if (anchor && anchor.viewId === ctx.view.id) target = anchor.target;
    } else if (at?.token && typeof at.token.fileId === "string" && at.token.side === "new" &&
      (typeof at.token.token === "number" || (at.token.token === "file" && at.token.symbol === undefined))) {
      const def = (await definitionFor(ctx.view, at.token.fileId, "new", at.token.token, { symbol: at.token.symbol }))?.def;
      const from = ctx.view.diff?.files.find((file) => file.fileId === at.token!.fileId)?.newPath ?? undefined;
      if (def && def.side !== "base" && typeof def.path === "string") {
        const language = (from ?? def.path).endsWith(".go") ? "go" : "ts";
        const file = def.external
          ? (typeof def.cachePath === "string" && def.cachePath !== "" ? { kind: "cache" as const, cachePath: def.cachePath } : undefined)
          : { kind: "repo" as const, path: def.path };
        if (file) target = { projectId: ctx.view.projectId, mergeRequestIid: ctx.view.mergeRequestIid, sha: ctx.view.headSha, language, file, ...(from ? { from } : {}) };
        else return send({ status: "unavailable", reason: "这个依赖文件没有随类型信息记录缓存位置，点「重新生成」后可查询" });
      }
    }
    if (!target) return reply.code(404).send({ error: "lookup_unavailable", reason: "no_file" });
    if (kind === "fileReferences" && (target.language !== "ts" || target.file.kind !== "repo")) return send({ status: "none" });
    target = { ...target, sourceTaskId: ctx.view.viewTaskId ?? ctx.view.reviewTaskId };

    const native = nativeSymbols(ctx.view);
    if (native) {
      if (target.sha !== ctx.view.headSha || target.projectId !== ctx.view.projectId || target.mergeRequestIid !== ctx.view.mergeRequestIid) {
        return reply.code(404).send({ error: "lookup_unavailable", reason: "not_current" });
      }
      if (target.file.kind === "cache") return send({ status: "unavailable", reason: "此依赖的完整源码未随审查视图保存" });
    }
    if (kind === "open") {
      // The session warms up while the reader reads.
      if (!native) deps.lookup.warm(target);
      if (target.file.kind === "cache") {
        if (!deps.hoverCacheRoot) return send({ status: "unavailable", reason: "部署关闭了类型信息" });
        const read = await readDependencySource(deps.hoverCacheRoot, target.file.cachePath);
        if (read.kind !== "lines") return send({ status: "unavailable", reason: "依赖缓存已清理，点「重新生成」后可查看" });
        const window = body.start && body.end ? { start: body.start, end: body.end } : dependencySourceWindow(read.lines.length, line, line);
        const from = Math.max(1, window.start);
        const to = Math.min(read.lines.length, window.end);
        const pathInPackage = target.file.cachePath.split("/node_modules/").pop() ?? target.file.cachePath;
        return send({ status: "ready", source: { origin: "dependency", path: pathInPackage, side: "new", declStart: line, declEnd: line, nameLine: line, start: from, end: to, totalLines: read.lines.length, lines: read.lines.slice(from - 1, to) } });
      }
      try {
        const read = await readTextLines(ctx, target.file.path, ctx.view.headSha);
        if (read.kind !== "lines") return sendUnreadable(reply, read);
        const window = body.start && body.end ? { start: body.start, end: Math.min(body.end, body.start + MAX_LINES_PER_READ - 1) } : { start: line - 10, end: line + 40 };
        const from = Math.max(1, window.start);
        const to = Math.min(read.lines.length, window.end);
        const fileId = ctx.view.diff?.files.find((file) => file.newPath === (target!.file as { path: string }).path)?.fileId;
        return send({
          status: "ready",
          source: { origin: fileId ? "diff" : "repo", path: target.file.path, side: "new", sha: ctx.view.headSha, ...(fileId ? { fileId } : {}), declStart: line, declEnd: line, nameLine: line, start: from, end: to, totalLines: read.lines.length, lines: read.lines.slice(from - 1, to) },
        });
      } catch (error) {
        return gitlabFailure(reply, request.log, error);
      }
    }

    if (!deps.lookup.allow(`${ctx.user.id}`)) return send({ status: "busy", reason: "按需查询繁忙，稍后再试" }, 429);
    const published = async (file: LookupTarget["file"]) => {
      const unavailable = { status: "unavailable" as const, reason: "当前提交的索引未覆盖此位置，可尝试重新生成审查视图" };
      if (file.kind !== "repo") return unavailable;
      if (kind === "references" || kind === "fileReferences") {
        const lookup = await store.getReviewViewHoverReferences(ctx.view.id, referenceKeyOf({ path: file.path, line, col: col!, ...(kind === "fileReferences" && { module: true }) }));
        return lookup?.kind === "set" ? { status: "ready" as const, answer: { set: lookup.set } } : unavailable;
      }
      const fileId = ctx.view.diff?.files.find(candidate => candidate.newPath === file.path)?.fileId;
      const slice = fileId ? await store.getReviewViewHoverFile(ctx.view.id, fileId) : undefined;
      const token = slice?.tokens.find(t => t.line === line && t.col <= col! && col! < t.col + t.len);
      return token ? { status: "ready" as const, answer: { token, symbols: slice?.symbols } } : unavailable;
    };
    const result = native
      ? await published(target.file)
      : await deps.lookup.lookup(target, kind, line, col!, kind === "quickinfo" ? {} : { maxPerSymbol: 100 });
    if (result.status === "pending") return send(result, 202);
    if (result.status !== "ready") return send(result);
    const answer = result.answer as {
      token?: ReviewViewHoverToken;
      symbols?: Record<string, ReviewViewHoverSymbol>;
      set?: ReviewViewHoverReferenceSet;
      def?: ReviewViewHoverDef;
      reason?: string;
      status?: string;
      scope?: string[];
    };
    // A definition the page may open next: a repo file, or a dependency file under the cache.
    const anchorOf = (def: ReviewViewHoverDef | undefined): string | undefined => {
      if (!def || typeof def.path !== "string") return undefined;
      const file = def.external
        ? (typeof def.cachePath === "string" && def.cachePath !== "" ? { kind: "cache" as const, cachePath: def.cachePath } : undefined)
        : { kind: "repo" as const, path: def.path };
      return file ? issueAnchor(ctx.view.id, { ...target!, file }) : undefined;
    };
    if (kind === "quickinfo") {
      if (!answer.token) return send({ status: "none" });
      const symbolAt: Record<string, string> = {};
      for (const [id, symbol] of Object.entries(answer.symbols ?? {})) {
        const anchor = anchorOf(symbol.def);
        if (anchor) symbolAt[id] = anchor;
      }
      const defAt = anchorOf(answer.token.def);
      // §18.8.21 a component tag or attribute: its documentation from the view's stored docs, as the diff's card has it.
      const token = structuredClone(answer.token);
      const viewId = ctx.view.id;
      const componentDocs = await linkLookupComponentDocs(token, {
        keys: () => store.listReviewViewHoverComponentDocKeys(viewId),
        get: (key) => store.getReviewViewHoverComponentDoc(viewId, key),
      }).catch(() => undefined);
      return send({
        status: "ready",
        token,
        ...(answer.symbols ? { symbols: answer.symbols } : {}),
        ...(defAt ? { defAt } : {}),
        ...(Object.keys(symbolAt).length ? { symbolAt } : {}),
        ...(componentDocs ? { componentDocs } : {}),
      });
    }
    const places = diffPlaces(ctx.view.diff ?? { files: [] }, ctx.view.view ?? undefined);
    if (!answer.set) {
      return send({ status: "ready", references: { ...emptyReferences("none", (answer.reason as ReviewViewReferences["reason"]) ?? "error"), source: "ondemand" } });
    }
    const references = preciseReferences(answer.set, places, {});
    const fileAt: Record<string, string> = {};
    for (const file of references.files) fileAt[file.path] = issueAnchor(ctx.view.id, { ...target, file: { kind: "repo", path: file.path } });
    return send({ status: "ready", references: native ? references : { ...references, source: "ondemand", tool: "按需计算" }, fileAt });
  });

  fastify.post("/api/review-views/:id/markdown", async (request, reply) => {
    const ctx = await contextFor(request, reply, "read");
    if (!ctx) return reply;
    const text = (request.body as { text?: unknown } | undefined)?.text;
    if (typeof text !== "string" || text.length > MAX_BODY_LENGTH) {
      return reply.code(400).send({ error: "invalid_text", message: `text 需要是不超过 ${MAX_BODY_LENGTH} 字符的字符串` });
    }
    try {
      const project = await ctx.gitlab.getProject(ctx.view.projectId);
      return reply.send({ html: await ctx.gitlab.renderMarkdown(text, project.path_with_namespace) });
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  fastify.post("/api/review-views/:id/notes/:noteId/award_emoji", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const noteId = (request.params as { noteId: string }).noteId;
    if (!NUMERIC_ID.test(noteId)) return reply.code(400).send({ error: "invalid_note_id" });
    const name = (request.body as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string" || !EMOJI_NAME.test(name)) return reply.code(400).send({ error: "invalid_emoji_name" });
    try {
      await ctx.gitlab.createMergeRequestNoteAwardEmoji(ctx.view.projectId, ctx.view.mergeRequestIid, noteId, name);
      return reply.code(201).send({ noteId, name });
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });

  /** Removes the caller's own reaction `name` (`?name=` or a JSON body). */
  fastify.delete("/api/review-views/:id/notes/:noteId/award_emoji", async (request, reply) => {
    const ctx = await contextFor(request, reply, "write");
    if (!ctx) return reply;
    const noteId = (request.params as { noteId: string }).noteId;
    if (!NUMERIC_ID.test(noteId)) return reply.code(400).send({ error: "invalid_note_id" });
    const name = (request.query as { name?: unknown }).name ?? (request.body as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string" || !EMOJI_NAME.test(name)) return reply.code(400).send({ error: "invalid_emoji_name" });
    const { view, user, gitlab } = ctx;
    try {
      const awards = await gitlab.listMergeRequestNoteAwardEmoji(view.projectId, view.mergeRequestIid, noteId);
      const mine = awards.find((award) => award.name === name && isUser(user, award.user));
      if (!mine) return reply.code(404).send({ error: "award_not_found" });
      await gitlab.deleteMergeRequestNoteAwardEmoji(view.projectId, view.mergeRequestIid, noteId, mine.id);
      return reply.code(204).send();
    } catch (error) {
      return gitlabFailure(reply, request.log, error);
    }
  });
}

/**
 * Writes are refused on a CLOSED view and on one whose lifecycle is no longer
 * the open generation it belongs to (it is about to become CLOSED).
 */
async function writable(store: CommentRoutesStore, view: ReviewViewRecord): Promise<boolean> {
  if (view.status === "CLOSED") return false;
  const lifecycle = await store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
  return lifecycle?.status === "OPEN" && lifecycle.generation === view.generation;
}

/** GitLab checks authorship too; this keeps a maintainer from editing others' notes through the view. */
async function ownNote(ctx: Context, noteId: string, reply: FastifyReply): Promise<boolean> {
  const note = await ctx.gitlab.getMergeRequestNote(ctx.view.projectId, ctx.view.mergeRequestIid, noteId);
  if (!isUser(ctx.user, note.author)) {
    reply.code(403).send({ error: "not_note_author", message: "只能编辑或删除自己的评论" });
    return false;
  }
  return true;
}

function isUser(user: AuthenticatedGitLabUser, other: { id?: number; username?: string } | undefined): boolean {
  if (!other) return false;
  return typeof other.id === "number" ? other.id === user.id : other.username === user.username;
}

async function loadDiscussions(store: CommentRoutesStore, ctx: Context): Promise<ReviewViewDiscussion[]> {
  const { view, gitlab } = ctx;
  const discussions = (await gitlab.listAllMergeRequestDiscussions(view.projectId, view.mergeRequestIid))
    .filter((discussion) => discussion.notes?.[0]?.position);
  if (discussions.length === 0) return [];
  const [project, sources] = await Promise.all([
    gitlab.getProject(view.projectId),
    loadPositionSources(store, view, discussions.map((discussion) => discussion.notes?.[0]?.position)),
  ]);
  const renderings = new Map<string, GitLabNoteRendering>();
  for (const rendering of await gitlab.listMergeRequestNoteRenderings(project.path_with_namespace, view.mergeRequestIid)) {
    renderings.set(rendering.noteId, rendering);
  }
  return discussions.map((discussion) => discussionOf(ctx, discussion, renderings, sources));
}

function positionSourceKey(headSha: string, baseSha?: string): string {
  return `${headSha}:${baseSha ?? ""}`;
}

function sourceForPosition(
  sources: ReadonlyMap<string, PositionCarrySource>,
  position: GitLabDiscussionNotePosition,
): PositionCarrySource | undefined {
  if (!position.head_sha) return undefined;
  return sources.get(positionSourceKey(position.head_sha, position.base_sha))
    ?? sources.get(positionSourceKey(position.head_sha));
}

async function loadPositionSources(
  store: CommentRoutesStore,
  view: ReviewViewRecord,
  positions: readonly (GitLabDiscussionNotePosition | null | undefined)[],
): Promise<Map<string, PositionCarrySource>> {
  const sources = new Map<string, PositionCarrySource>();
  if (!view.diff) return sources;
  const needed = new Set<string>();
  for (const position of positions) {
    if (!position || (!position.new_path && !position.old_path) || !position.head_sha) continue;
    if (position.head_sha === view.diff.headSha && position.base_sha === view.diff.baseSha) continue;
    needed.add(positionSourceKey(position.head_sha, position.base_sha));
  }
  if (needed.size === 0) return sources;

  const record = (candidate: ReviewViewRecord, sameHunkIds?: ReadonlyMap<string, string>) => {
    if (!candidate.diff) return;
    const entry: PositionCarrySource = sameHunkIds ? { diff: candidate.diff, sameHunkIds } : { diff: candidate.diff };
    const exact = positionSourceKey(candidate.diff.headSha, candidate.diff.baseSha);
    const byHead = positionSourceKey(candidate.diff.headSha);
    if (!sources.has(exact)) sources.set(exact, entry);
    if (!sources.has(byHead)) sources.set(byHead, entry);
    needed.delete(exact);
  };

  let cursor: ReviewViewRecord = view;
  let sameToCurrent: Map<string, string> | undefined;
  const visited = new Set<string>([view.id]);
  for (let hop = 0; hop < REVIEW_VIEW_LINEAGE_MAX_HOPS && needed.size > 0; hop += 1) {
    const lineage = cursor.diff?.lineage;
    if (!lineage || visited.has(lineage.fromViewId)) break;
    visited.add(lineage.fromViewId);
    const previous = await store.getReviewView(lineage.fromViewId);
    if (!previous?.diff) break;
    const nextSame = new Map<string, string>();
    for (const [currentHunkId, previousHunkId] of Object.entries(lineage.same)) {
      const targetHunkId = sameToCurrent ? sameToCurrent.get(currentHunkId) : currentHunkId;
      if (targetHunkId) nextSame.set(previousHunkId, targetHunkId);
    }
    sameToCurrent = nextSame;
    record(previous, sameToCurrent);
    cursor = previous;
  }

  if (needed.size > 0) {
    const views = await store.listReviewViews({
      projectId: view.projectId,
      mergeRequestIid: view.mergeRequestIid,
      generation: "all",
    });
    for (const candidate of views) {
      if (candidate.id === view.id || !candidate.diff) continue;
      record(candidate);
      if (needed.size === 0) break;
    }
  }

  return sources;
}

function reviewViewUserOf(user: AuthenticatedGitLabUser): ReviewViewUser {
  return { username: user.username, name: user.name ?? user.username, ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}) };
}

/** §13.8-6: GitLab's own record of where an outdated note was posted. */
function originalPositionOf(position: GitLabDiscussionNotePosition): ReviewViewOriginalPosition {
  return {
    ...(position.old_path ? { oldPath: position.old_path } : {}),
    ...(position.new_path ? { newPath: position.new_path } : {}),
    ...(position.old_line != null ? { oldLine: position.old_line } : {}),
    ...(position.old_line != null && position.new_line == null && position.base_sha ? { baseSha: position.base_sha } : {}),
    ...(position.new_line != null ? { newLine: position.new_line } : {}),
    headSha: position.head_sha ?? "",
  };
}

function discussionOf(
  { view, user, botUsername }: Context,
  discussion: GitLabMergeRequestDiscussion,
  renderings: Map<string, GitLabNoteRendering>,
  sources: ReadonlyMap<string, PositionCarrySource>,
): ReviewViewDiscussion {
  const notes = (discussion.notes ?? []).filter((note) => !note.system);
  const position = discussion.notes?.[0]?.position ?? {};
  const resolvableNotes = notes.filter((note) => note.resolvable);
  const mapped = carryPositionToAnchor(view.diff, position, sourceForPosition(sources, position));
  return {
    discussionId: String(discussion.id),
    resolvable: resolvableNotes.length > 0,
    resolved: resolvableNotes.length > 0 && resolvableNotes.every((note) => note.resolved),
    outdated: mapped.outdated,
    ...(mapped.anchor ? { anchor: mapped.anchor } : {}),
    ...(mapped.file ? { file: mapped.file } : {}),
    path: { oldPath: position.old_path ?? null, newPath: position.new_path ?? null },
    ...(mapped.outdated ? { originalPosition: originalPositionOf(position) } : {}),
    notes: notes.map((note) => noteOf(user, botUsername, note, renderings.get(String(note.id)))),
  };
}

function noteOf(
  user: AuthenticatedGitLabUser,
  botUsername: string,
  note: GitLabMergeRequestNote,
  rendering: GitLabNoteRendering | undefined,
): ReviewViewNote {
  const awards = new Map<string, { name: string; count: number; mine: boolean }>();
  for (const award of rendering?.awards ?? []) {
    const entry = awards.get(award.name) ?? { name: award.name, count: 0, mine: false };
    entry.count += 1;
    entry.mine ||= award.username === user.username;
    awards.set(award.name, entry);
  }
  return {
    noteId: String(note.id),
    author: {
      ...(typeof note.author?.id === "number" ? { id: note.author.id } : {}),
      username: note.author?.username ?? "",
      name: note.author?.name ?? note.author?.username ?? "",
      ...(note.author?.avatar_url ? { avatarUrl: note.author.avatar_url } : {}),
      bot: isBotAccount(botUsername, note.author?.username),
    },
    bodyHtml: rendering?.bodyHtml ?? "",
    body: note.body ?? note.note ?? "",
    createdAt: note.created_at ?? "",
    updatedAt: note.updated_at ?? note.created_at ?? "",
    webUrl: rendering?.url ?? "",
    canEdit: isUser(user, note.author),
    resolvable: Boolean(note.resolvable),
    resolved: Boolean(note.resolved),
    awards: [...awards.values()],
  };
}

function draftOf(
  view: ReviewViewRecord,
  draft: GitLabDraftNote,
  sources: ReadonlyMap<string, PositionCarrySource>,
): ReviewViewDraft {
  const position = draft.position && (draft.position.new_path || draft.position.old_path) ? draft.position : undefined;
  const mapped = position ? carryPositionToAnchor(view.diff, position, sourceForPosition(sources, position)) : { outdated: false };
  return {
    draftId: String(draft.id),
    body: draft.note ?? "",
    ...(draft.discussion_id ? { discussionId: draft.discussion_id } : {}),
    ...(mapped.anchor ? { anchor: mapped.anchor } : {}),
    ...(mapped.file ? { file: mapped.file } : {}),
    ...(position ? { path: { oldPath: position.old_path ?? null, newPath: position.new_path ?? null } } : {}),
    outdated: mapped.outdated,
    ...(position && mapped.outdated ? { originalPosition: originalPositionOf(position) } : {}),
    resolveDiscussion: Boolean(draft.resolve_discussion),
  };
}

function isBotAccount(botUsername: string, username: string | undefined): boolean {
  return Boolean(username && botUsername && username.toLowerCase() === botUsername.toLowerCase());
}

function bodyOf(value: unknown): { ok: true; value: string } | { ok: false; error: { error: string; message: string } } {
  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, error: { error: "invalid_body", message: "评论内容不能为空" } };
  }
  if (value.length > MAX_BODY_LENGTH) {
    return { ok: false, error: { error: "body_too_long", message: `评论内容不能超过 ${MAX_BODY_LENGTH} 字符` } };
  }
  return { ok: true, value };
}

function anchorOf(value: unknown): ReviewViewCommentAnchor | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const hunkId = typeof raw["hunkId"] === "string" && raw["hunkId"] !== "" ? raw["hunkId"] : undefined;
  const fileId = typeof raw["fileId"] === "string" && raw["fileId"] !== "" ? raw["fileId"] : undefined;
  const side = raw["side"];
  const endSide = raw["endSide"];
  const line = raw["line"];
  const endLine = raw["endLine"];
  if ((!hunkId && !fileId) || (side !== "old" && side !== "new") || !positiveInteger(line)) return undefined;
  if (endLine !== undefined && !positiveInteger(endLine)) return undefined;
  if (endSide !== undefined && endSide !== "old" && endSide !== "new") return undefined;
  return {
    ...(hunkId ? { hunkId } : {}),
    ...(fileId ? { fileId } : {}),
    side,
    line,
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endSide !== undefined ? { endSide } : {}),
  };
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * GitLab's refusal goes back as-is (status and message) so the user sees what
 * GitLab said, e.g. an upload over its size limit. A 401 means the user's
 * token stopped working mid-request; anything else unexpected is a 502.
 */
function gitlabFailure(reply: FastifyReply, log: FastifyBaseLogger, error: unknown): FastifyReply {
  if (error instanceof GitLabRequestError) {
    // Status only: the response text can quote what the user sent.
    log.warn({ gitlabStatus: error.statusCode }, "review view comment request refused by GitLab");
    if (error.statusCode === 401) return reply.code(401).send({ error: "gitlab_login_required", message: "GitLab 登录已失效，请重新登录" });
    const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 502;
    return reply.code(status).send({ error: "gitlab_request_failed", gitlabStatus: error.statusCode, message: gitlabMessage(error.responseText) });
  }
  log.warn({ errorName: error instanceof Error ? error.name : typeof error }, "review view comment request failed");
  return reply.code(502).send({ error: "gitlab_unavailable", message: "GitLab 暂时不可用" });
}

function gitlabMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    const message = parsed.message ?? parsed.error;
    if (message !== undefined) return (typeof message === "string" ? message : JSON.stringify(message)).slice(0, 2_000);
  } catch {
    // Not JSON: GitLab (or a proxy in front of it) answered with plain text or HTML.
  }
  return text.slice(0, 2_000);
}

/** The answer to an unreadable file, shared by the lines and definition routes. */
function sendUnreadable(reply: FastifyReply, read: { kind: "too_large"; maxBytes: number } | { kind: "binary" }): FastifyReply {
  if (read.kind === "too_large") return reply.code(413).send({ error: "review_view_file_too_large", maxBytes: read.maxBytes });
  return reply.code(404).send({ error: "review_view_file_not_found" });
}

/**
 * §18.8.14 the default peek window, `[declStart − 10, max(declEnd, nameLine + 20) + 10]`,
 * at most `MAX_LINES_PER_READ` lines from its top; the caller clips it to the
 * file. A doc comment so long that the name would fall past the cut moves the
 * window down to the name.
 */
export function defaultDefinitionWindow(declStart: number, declEnd: number, nameLine: number): { start: number; end: number } {
  let start = Math.max(1, declStart - DEFINITION_CONTEXT_LINES);
  let end = Math.max(declEnd, nameLine + DEFINITION_MIN_LINES_BELOW_NAME) + DEFINITION_CONTEXT_LINES;
  if (nameLine > start + MAX_LINES_PER_READ - 1) start = Math.max(1, nameLine - DEFINITION_CONTEXT_LINES);
  if (end - start + 1 > MAX_LINES_PER_READ) end = start + MAX_LINES_PER_READ - 1;
  return { start, end };
}

/** A query value as an integer line number; out-of-file numbers are clamped by the caller. */
function lineNumberOf(value: unknown): number | undefined {
  return typeof value === "string" && LINE_NUMBER.test(value) ? Number(value) : undefined;
}

/** A file's lines as the diff counts them (`countLines`): a final newline does not start another line. */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

/** The whole body when it fits in `maxBytes`; otherwise undefined, with the download cancelled. */
async function readUpTo(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Buffer | undefined> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

/**
 * A file of the view's diff at its head / base, or (§19.3.5, `from` and `to`
 * in the query) of a READY comparison of the view at its two ends — so a
 * comparison's images and unchanged lines are read at the comparison's own
 * commits. `"invalid"` for ends that are not shas.
 */
async function diffFileOf(
  store: CommentRoutesStore,
  view: ReviewViewRecord,
  fileId: string,
  query: unknown,
): Promise<{ file: DiffFile; newRef: string; oldRef: string; comparison?: DiffSnapshot } | undefined | "invalid"> {
  const { from, to } = (query ?? {}) as { from?: unknown; to?: unknown };
  if (from === undefined && to === undefined) {
    const file = view.diff?.files.find((candidate) => candidate.fileId === fileId);
    return file ? { file, newRef: view.headSha, oldRef: view.baseSha } : undefined;
  }
  if (!isSha(from) || !isSha(to)) return "invalid";
  const stored = await store.getReviewViewDiff(view.id, reviewViewDiffKey(from, to));
  if (stored?.status !== "READY" || stored.diff?.baseSha !== from || stored.diff.headSha !== to) return undefined;
  const file = stored.diff.files.find((candidate) => candidate.fileId === fileId);
  return file ? { file, newRef: to, oldRef: from, comparison: stored.diff } : undefined;
}
