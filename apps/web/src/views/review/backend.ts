import type {
  ReviewViewCommentRequest,
  ReviewViewCommentResult,
  ReviewViewComparisonMeta,
  ReviewViewCompareResponse,
  ReviewViewDiscussionsResponse,
  ReviewViewComponentDoc,
  ReviewViewDefinitionSource,
  ReviewViewDraft,
  ReviewViewFileResponse,
  ReviewViewDiffResponse,
  ReviewViewFileLines,
  ReviewViewLookupRequest,
  ReviewViewLookupResponse,
  ReviewViewReferences,
  ReviewViewRouteTable,
  ReviewViewUpload,
  ReviewViewVersion,
  ReviewViewViewerUpdate,
} from "@ci-agent/shared";

import {
  addReviewViewAward,
  deleteReviewViewDraft,
  deleteReviewViewNote,
  getReviewViewDiscussions,
  getReviewViewCompare,
  getReviewViewDrafts,
  getReviewViewFile,
  getReviewViewDefinition,
  getReviewViewReferenceSource,
  getReviewViewComponentDoc,
  getReviewViewEvidenceSource,
  postReviewViewLookup,
  getReviewViewReferences,
  getReviewViewFileLines,
  getReviewViewRoutes,
  getReviewViewComparison,
  getReviewViewComparisonFile,
  getReviewViewVersions,
  postReviewViewComment,
  postReviewViewCompareExplanation,
  postReviewViewReply,
  putReviewViewViewer,
  publishReviewViewDrafts,
  removeReviewViewAward,
  renderReviewViewMarkdown,
  resolveReviewViewDiscussion,
  updateReviewViewDraft,
  updateReviewViewNote,
  uploadReviewViewFile,
  type ReviewViewDefinitionRequest,
} from "../../api.ts";
import { blobUrl } from "./readability.ts";

/**
 * Everything the view page reads from or writes to GitLab through the §13.5
 * routes, plus the §13.4 per-file lines. The page only talks to this
 * interface: the real one forwards to `/api/review-views/:id/…`; the dev
 * sample (`/reviews/sample*`) plugs in an in-memory one.
 */
/** §19.3.5 a comparison's two ends: its files' lines and images are read at them. */
export interface ComparisonEnds {
  fromSha: string;
  toSha: string;
}

/** The query that points the blob / lines routes at a comparison's ends. */
export function comparisonEndsQuery(ends: ComparisonEnds): string {
  return `&from=${encodeURIComponent(ends.fromSha)}&to=${encodeURIComponent(ends.toSha)}`;
}

export interface ReviewViewBackend {
  /** §13.4 one file's lines, with (§18.8.3) its slice of the hover index. */
  file(fileId: string): Promise<ReviewViewFileResponse>;
  discussions(): Promise<ReviewViewDiscussionsResponse>;
  drafts(): Promise<ReviewViewDraft[]>;
  comment(request: ReviewViewCommentRequest): Promise<ReviewViewCommentResult>;
  reply(discussionId: string, body: string, draft: boolean): Promise<ReviewViewCommentResult>;
  resolve(discussionId: string, resolved: boolean): Promise<void>;
  editNote(noteId: string, body: string): Promise<void>;
  deleteNote(noteId: string): Promise<void>;
  editDraft(draftId: string, body: string): Promise<void>;
  deleteDraft(draftId: string): Promise<void>;
  publish(summary: string): Promise<void>;
  markdown(text: string): Promise<string>;
  award(noteId: string, name: string, add: boolean): Promise<void>;
  upload(file: File, onProgress: (percent: number) => void, signal?: AbortSignal): Promise<ReviewViewUpload>;
  /** §15.1.4: where a binary image of the diff is read from (the blob route, read with the reader's token). */
  imageUrl(fileId: string, side: "old" | "new"): string;
  /** §18.9.3: lines of a text file for expanding the unchanged lines between hunks; rejects with the route's status. */
  readLines(fileId: string, side: "old" | "new", start: number, end: number, ends?: ComparisonEnds): Promise<ReviewViewFileLines>;
  /** §18.8.14 the source of a definition for the peek; `DefinitionUnavailableError` when there is none. */
  definition(request: ReviewViewDefinitionRequest): Promise<ReviewViewDefinitionSource>;
  /** §18.8.18 who uses that definition; `ReferencesUnavailableError` when the token has none to list. */
  references(request: ReviewViewDefinitionRequest, retry?: boolean): Promise<ReviewViewReferences>;
  /** §18.8.18 the source around one place of those references (its path and line), for the preview. */
  referenceSource(request: ReviewViewDefinitionRequest & { path: string; line: number }): Promise<ReviewViewDefinitionSource>;
  /** §18.14.9 the lines a `source` evidence cites, with context (or `range`), at the head; `at` when lookups are on. */
  evidenceSource(evidenceId: string, range?: { start: number; end: number }): Promise<ReviewViewDefinitionSource>;
  /** §18.8.21 a component's documentation page (the peek's「文档」tab). */
  componentDoc(key: string): Promise<ReviewViewComponentDoc>;
  /** §18.8.19 a lookup in the peek's whole file (card, references, source); 202 / 429 come back as answers. */
  lookup(request: ReviewViewLookupRequest): Promise<{ httpStatus: number; body: ReviewViewLookupResponse }>;
  /** §15.1.7: saves the signed-in viewer's state; the dev sample keeps it in the browser only. */
  saveViewer(state: ReviewViewViewerUpdate, keepalive?: boolean): Promise<void>;
  /** §15.3.3 / §18.3.2: the versions of every lifecycle generation, by generation then version. */
  versions(projectId: number, mergeRequestIid: number): Promise<ReviewViewVersion[]>;
  /** §15.3.4: this view compared with an older version of it. */
  compare(fromViewId: string): Promise<ReviewViewCompareResponse>;
  /** §15.3.4「生成说明」. */
  explain(fromViewId: string): Promise<ReviewViewComparisonMeta>;
  /** §18.5 ④ the route and permission table of the view's head. */
  routes(): Promise<ReviewViewRouteTable>;
  /** §19.3.3 a comparison diff (a commit, or two versions); PENDING while it is computed. `retry` starts a FAILED one over. */
  comparison(fromSha: string, toSha: string, retry?: boolean): Promise<ReviewViewDiffResponse>;
  /** §19.3.5 one file of a READY comparison, with the view's hover slice where it fits. */
  comparisonFile(fromSha: string, toSha: string, fileId: string): Promise<ReviewViewFileResponse>;
}

export function httpBackend(viewId: string): ReviewViewBackend {
  return {
    file: (fileId) => getReviewViewFile(viewId, fileId),
    discussions: () => getReviewViewDiscussions(viewId),
    drafts: () => getReviewViewDrafts(viewId),
    comment: (request) => postReviewViewComment(viewId, request),
    reply: (discussionId, body, draft) => postReviewViewReply(viewId, discussionId, body, draft),
    resolve: (discussionId, resolved) => resolveReviewViewDiscussion(viewId, discussionId, resolved),
    editNote: (noteId, body) => updateReviewViewNote(viewId, noteId, body),
    deleteNote: (noteId) => deleteReviewViewNote(viewId, noteId),
    editDraft: (draftId, body) => updateReviewViewDraft(viewId, draftId, body),
    deleteDraft: (draftId) => deleteReviewViewDraft(viewId, draftId),
    publish: (summary) => publishReviewViewDrafts(viewId, summary.trim() ? { summary } : {}),
    markdown: (text) => renderReviewViewMarkdown(viewId, text),
    award: (noteId, name, add) => (add ? addReviewViewAward(viewId, noteId, name) : removeReviewViewAward(viewId, noteId, name)),
    upload: (file, onProgress, signal) => uploadReviewViewFile(viewId, file, onProgress, signal),
    imageUrl: (fileId, side) => blobUrl(viewId, fileId, side),
    readLines: (fileId, side, start, end, ends) => getReviewViewFileLines(viewId, fileId, side, start, end, ends),
    definition: (request) => getReviewViewDefinition(viewId, request),
    references: (request, retry) => getReviewViewReferences(viewId, request, retry),
    referenceSource: (request) => getReviewViewReferenceSource(viewId, request),
    evidenceSource: (evidenceId, range) => getReviewViewEvidenceSource(viewId, evidenceId, range),
    componentDoc: (key) => getReviewViewComponentDoc(viewId, key),
    lookup: (request) => postReviewViewLookup(viewId, request),
    saveViewer: (state, keepalive) => putReviewViewViewer(viewId, state, keepalive),
    versions: (projectId, mergeRequestIid) => getReviewViewVersions(projectId, mergeRequestIid),
    compare: (fromViewId) => getReviewViewCompare(viewId, fromViewId),
    explain: (fromViewId) => postReviewViewCompareExplanation(viewId, fromViewId),
    routes: () => getReviewViewRoutes(viewId),
    comparison: (fromSha, toSha, retry) => getReviewViewComparison(viewId, fromSha, toSha, retry),
    comparisonFile: (fromSha, toSha, fileId) => getReviewViewComparisonFile(viewId, fromSha, toSha, fileId),
  };
}
