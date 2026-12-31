import { GitLabRequestError, isGitLabNotFoundError, type GitLabClient, type GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import { questionCitationTarget, questionCitations, type ReviewViewDefinitionSource } from "@ci-agent/shared";
import { evidenceSourceWindow, MAX_LINES_PER_READ, readReviewFile } from "./review-file.ts";
import type { FastifyRequest } from "fastify";

import { hasReadScope, oauthUserFromRequest, type AuthenticatedGitLabUser } from "../../http/gitlab-user-auth.ts";
import { DEVELOPER_ACCESS, REPORTER_ACCESS } from "../../http/route-access.ts";
import type { GitLabAccessPort } from "../../ports/gitlab-access.ts";
import type { PrivateQuestionRoute, ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import type { ReviewViewRecord } from "../../store.ts";
import { parseReviewQuestionImages, type ReviewQuestionImage } from "../../review-question-images.ts";
import { reviewOverview, reviewViewAskFiles, reviewViewAskSelection, reviewViewAskSelections } from "./ask-selection.ts";
import { questionPageSize, ReviewViewQuestionConflictError, type ReviewViewQuestionStore } from "./ask-store.ts";
import { notCurrentReason, type CurrentViewStore } from "./hover.ts";

interface ReviewViewQuestionServiceDeps {
  views: CurrentViewStore;
  cancel?: ReviewViewQuestionStore["cancel"];
  direct?(route: PrivateQuestionRoute, scope: Parameters<ReviewViewQuestionStore["create"]>[0], viewTaskId: string,
    questionId: string, requestId: string, text: string): Promise<boolean>;
  canAskReview?(view: ReviewViewRecord): Promise<boolean>;
  questions: Pick<ReviewViewQuestionStore, "listForOwner" | "setShared"> & Partial<Pick<ReviewViewQuestionStore, "create">>;
  blobMaxBytes?: number;
  gitlabForUser: (user: AuthenticatedGitLabUser) => Pick<GitLabClient, "getMergeRequest"> & Partial<Pick<GitLabClient, "getProject" | "getProjectAccessLevel" | "downloadProjectFileRaw">>;
  projectAccess?: GitLabAccessPort["projectAccess"];
  expiresAt: () => Date;
  acceptsRoute?: (route: PrivateQuestionRoute, scope: Parameters<ReviewViewQuestionStore["create"]>[0], view: ReviewViewRecord) =>
    boolean | Promise<boolean>;
  enqueue?: (scope: Parameters<ReviewViewQuestionStore["create"]>[0],
    requestId: string, selection: Parameters<ReviewViewQuestionStore["create"]>[2], question: string,
    expiresAt: Date, readRoute: () => Promise<PrivateQuestionRoute | undefined>, images?: ReviewQuestionImage[]) => Promise<{ id: string } | undefined>;
}

type SelectionRequest = Parameters<typeof reviewViewAskSelection | typeof reviewViewAskSelections>[1];
type FollowUp = { replyToQuestionId: string; headSha: string; baseSha: string };
type QuestionRequest = (SelectionRequest | FollowUp | { scope: "review"; headSha: string; baseSha: string }) & {
  visibility?: "private" | "review"; fileIds?: string[]; hunks?: Parameters<typeof reviewViewAskFiles>[3]; images?: unknown; replyToQuestionId?: string; requestId: string; question: string; startSha?: string; viewTaskId?: string;
};

function belongsToView(selection: ReviewViewAskSelection, view: ReviewViewRecord) {
  return selection.viewId === view.id && selection.viewTaskId === view.viewTaskId &&
    selection.generation === view.generation && selection.projectId === view.projectId &&
    selection.iid === view.mergeRequestIid && selection.position.headSha === view.headSha &&
    selection.position.baseSha === view.baseSha && selection.position.startSha === view.startSha;
}

function sameSnapshot(a: ReviewViewRecord, b: ReviewViewRecord) {
  return a.id === b.id && a.viewTaskId === b.viewTaskId && a.generation === b.generation &&
    a.projectId === b.projectId && a.mergeRequestIid === b.mergeRequestIid &&
    a.headSha === b.headSha && a.baseSha === b.baseSha && a.startSha === b.startSha;
}

class ReviewQuestionGitLabUnavailable extends Error {}

async function readAuthorizedResource<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (isGitLabNotFoundError(error) ||
        (error instanceof GitLabRequestError && [401, 403].includes(error.statusCode))) return undefined;
    throw new ReviewQuestionGitLabUnavailable();
  }
}

/** Internal service. The HTTP route can expose it once a private executor is available. */
export function reviewViewQuestionService(deps: ReviewViewQuestionServiceDeps) {
  async function authorize(request: FastifyRequest, viewId: string, mode: "current" | "history" | "availability" = "current") {
    const user = oauthUserFromRequest(request);
    if (!user || !hasReadScope(user)) return { ok: false, error: "gitlab_login_required" } as const;
    // This optional stale-page check can only deny. OAuth remains authoritative.
    const viewer = request.headers?.["x-review-viewer"];
    if (viewer !== undefined && viewer !== encodeURIComponent(user.username)) {
      return { ok: false, error: "gitlab_login_required" } as const;
    }
    const original = await deps.views.getReviewView(viewId);
    if (!original || original.status === "EXPIRED") return { ok: false, error: "review_view_not_found" } as const;

    const gitlab = deps.gitlabForUser(user);
    const access = await (deps.projectAccess?.(user, original.projectId) ??
      gitlab.getProjectAccessLevel?.(original.projectId, user.id))?.catch(() => "unavailable" as const);
    if (access === "unavailable") return { ok: false, error: "gitlab_unavailable" } as const;
    if ((access ?? 0) < REPORTER_ACCESS) return { ok: false, error: "review_view_not_found" } as const;
    const stale = { ok: false, error: "review_view_stale" } as const;
    const eligible = (view: ReviewViewRecord) => view.status === "READY" || (mode !== "current" && view.status === "SUPERSEDED");
    if (!original.viewTaskId || !eligible(original)) return stale;

    let mr: GitLabMergeRequestDetails | undefined;
    try {
      mr = await readAuthorizedResource(() => gitlab.getMergeRequest(original.projectId, original.mergeRequestIid));
    } catch (error) {
      if (error instanceof ReviewQuestionGitLabUnavailable) return { ok: false, error: "gitlab_unavailable" } as const;
      throw error;
    }
    if (!mr) return { ok: false, error: "review_view_not_found" } as const;
    const refs = mr.diff_refs;
    if ((mr.target_project_id ?? mr.project_id) !== original.projectId || mr.iid !== original.mergeRequestIid ||
        mr.state !== "opened" || !mr.sha || !refs || refs.head_sha !== mr.sha || !refs.base_sha || !refs.start_sha) return stale;
    // A new head can leave the previous view READY while the next one is being generated.
    // A change to only the base or start of the same head is still a stale snapshot.
    const history = mr.sha !== original.headSha;
    if (history && mode === "current") return stale;
    if (!history && (mode === "history" || refs.base_sha !== original.baseSha || refs.start_sha !== original.startSha)) return stale;

    const [view, lifecycle, ready] = await Promise.all([
      deps.views.getReviewView(viewId),
      deps.views.getMergeRequestLifecycle(original.projectId, original.mergeRequestIid),
      history ? [] : deps.views.listReviewViews({ projectId: original.projectId, mergeRequestIid: original.mergeRequestIid,
        generation: original.generation, statuses: ["READY"] }),
    ]);
    if (!view || !sameSnapshot(original, view) || !lifecycle || lifecycle.headSha !== mr.sha) return stale;
    if (history) {
      if (!eligible(view) || lifecycle.status !== "OPEN" || lifecycle.generation !== view.generation ||
          !view.diff || view.diff.headSha !== view.headSha || view.diff.baseSha !== view.baseSha || view.diff.startSha !== view.startSha) return stale;
    } else if (view.status !== "READY" || notCurrentReason(view, lifecycle, ready[0])) return stale;

    async function readRoute(): Promise<PrivateQuestionRoute | undefined> {
      if (!mr?.source_branch || !mr.target_branch || !mr.source_project_id || !gitlab.getProject) return;
      const readProject = async (id: number) => {
        const project = await readAuthorizedResource(() => gitlab.getProject!(id));
        if (project?.id !== id || !project.path_with_namespace) return;
        return { id, pathWithNamespace: project.path_with_namespace, webUrl: project.web_url,
          defaultBranch: project.default_branch ?? undefined };
      };
      const project = await readProject(view!.projectId);
      if (!project) return;
      const forked = mr.source_project_id !== project.id;
      const sourceProject = forked ? await readProject(mr.source_project_id) : undefined;
      if (forked && !sourceProject) return;
      return { project, mergeRequest: { iid: view!.mergeRequestIid, sourceBranch: mr.source_branch,
        targetBranch: mr.target_branch, sourceProject } };
    }

    return { ok: true, view, gitlab, readRoute, canAsk: (access ?? 0) >= DEVELOPER_ACCESS, liveHeadForHistory: history ? mr.sha : undefined,
      scope: { viewId: view.id, projectId: view.projectId, gitlabUserId: user.id } } as const;
  }

  return {
    async available(request: FastifyRequest, viewId: string) {
      if (!deps.acceptsRoute) return false;
      const owner = await authorize(request, viewId, "availability");
      if (!owner.ok || !owner.view.diff) return false;
      if (owner.liveHeadForHistory) return "history" as const;
      if (!owner.canAsk) return "read" as const;
      try {
        const route = await owner.readRoute();
        return route && await deps.acceptsRoute(route, owner.scope, owner.view) ? true : "read" as const;
      } catch (error) {
        if (error instanceof ReviewQuestionGitLabUnavailable) return false;
        throw error;
      }
    },
    async direct(request: FastifyRequest, viewId: string, questionId: string, input: {
      requestId: string; text: string; baseSha: string; headSha: string; startSha: string; viewTaskId: string;
    }) {
      const owner = await authorize(request, viewId);
      if (!owner.ok) return owner;
      if (!owner.canAsk) return { ok: false, error: "review_view_question_rejected" } as const;
      const view = owner.view;
      if (input.viewTaskId !== view.viewTaskId || input.baseSha !== view.baseSha ||
          input.headSha !== view.headSha || input.startSha !== view.startSha) {
        return { ok: false, error: "review_view_stale" } as const;
      }
      if (!input.text.trim() || input.text.length > 4000) return { ok: false, error: "review_view_question_rejected" } as const;
      try {
        const route = await owner.readRoute();
        if (route && await deps.direct?.(route, owner.scope, input.viewTaskId, questionId, input.requestId, input.text)) {
          return { ok: true } as const;
        }
        return { ok: false, error: "review_view_question_changed" } as const;
      } catch (error) {
        if (error instanceof ReviewQuestionGitLabUnavailable) return { ok: false, error: "gitlab_unavailable" } as const;
        throw error;
      }
    },
    async setVisibility(request: FastifyRequest, viewId: string, id: string, visibility: "private" | "review") {
      const owner = await authorize(request, viewId, "availability");
      if (!owner.ok) return owner;
      return await deps.questions.setShared(owner.scope, id, visibility === "review", owner.liveHeadForHistory)
        ? { ok: true } as const : { ok: false, error: "review_view_question_changed" } as const;
    },
    async cancel(request: FastifyRequest, viewId: string, id: string) {
      const owner = await authorize(request, viewId);
      if (!owner.ok) return owner;
      return await deps.cancel?.(owner.scope, id)
        ? { ok: true } as const : { ok: false, error: "review_view_question_changed" } as const;
    },
    async submit(request: FastifyRequest, viewId: string, input: QuestionRequest) {
      const owner = await authorize(request, viewId);
      if (!owner.ok) return owner;
      if (!owner.canAsk) return { ok: false, error: "review_view_question_rejected" } as const;
      if ((input.startSha !== undefined && input.startSha !== owner.view.startSha) ||
          (input.viewTaskId !== undefined && input.viewTaskId !== owner.view.viewTaskId)) {
        return { ok: false, error: "review_view_stale" } as const;
      }
      const parentId = input.replyToQuestionId;
      const rejected = { ok: false, error: "review_view_question_rejected" } as const;
      const images = parseReviewQuestionImages(input.images);
      if (!images || (images.length && !deps.enqueue)) return rejected;
      if (parentId !== undefined) {
        const prior = (await deps.questions.listForOwner(owner.scope, { id: parentId })).find(row => row.id === parentId);
        if (!prior?.canFollowUp || prior.readOnly || (prior.status !== "COMPLETED" && prior.status !== "CANCELLED")) return rejected;
        if (input.visibility && (input.visibility === "review") !== Boolean(prior.shared)) {
          return { ok: false, error: "review_view_question_changed" } as const;
        }
        const view = owner.view;
        if (!belongsToView(prior.selection, view) || input.headSha !== view.headSha || input.baseSha !== view.baseSha) {
          return { ok: false, error: "review_view_stale" } as const;
        }
      }
      if ("scope" in input && ("anchor" in input || "fileId" in input || "selections" in input)) return rejected;
      const selection = "scope" in input ? reviewOverview(owner.view, input)
        : "selections" in input ? reviewViewAskSelections(owner.view, input)
        : "fileId" in input && "anchor" in input ? reviewViewAskSelection(owner.view, input)
        : parentId && !("fileId" in input || "anchor" in input || "fileIds" in input || "hunks" in input) ? reviewOverview(owner.view, input) : rejected;
      if (!selection.ok) return selection;
      try {
        // A reply links history, never the previous turn's references or attachments.
        const target: ReviewViewAskSelection = { ...selection.selection };
        const batch = owner.view.view?.batch;
        if (batch && target.scope !== "review") target.review = { title: batch.title, summary: batch.summary };
        if (input.fileIds || input.hunks) {
          const files = reviewViewAskFiles(owner.view, input.fileIds ?? [], target, input.hunks);
          if (!files.ok) return files;
          target.fileReferences = files.fileReferences;
        }
        if (parentId) target.replyToQuestionId = parentId;
        else if (input.visibility === "review") target.shareOnCreate = true;
        if (images.length) target.imageHashes = images.map(image => image.sha256);
        const args = [owner.scope, input.requestId, target, input.question, deps.expiresAt()] as const;
        const saved = deps.enqueue ? await deps.enqueue(...args, owner.readRoute, images) : await deps.questions.create?.(...args);
        return saved ? { ok: true, id: saved.id } as const : { ok: false, error: "review_view_question_rejected" } as const;
      } catch (error) {
        if (error instanceof ReviewQuestionGitLabUnavailable) return { ok: false, error: "gitlab_unavailable" } as const;
        if (error instanceof ReviewViewQuestionConflictError) return { ok: false, error: "review_view_question_changed" } as const;
        throw error;
      }
    },
    async source(request: FastifyRequest, viewId: string, id: string, { index, start, end }: {
      index: number; start?: number; end?: number;
    }) {
      const owner = await authorize(request, viewId, "availability");
      if (!owner.ok) return owner;
      const { view, gitlab } = owner;
      const missing = { ok: false, error: "review_view_not_found" } as const;
      const row = (await deps.questions.listForOwner(owner.scope, { id, includeShared: true, liveHeadForHistory: owner.liveHeadForHistory }))
        .find(item => item.id === id);
      if (!row?.answer || row.status !== "COMPLETED" || !belongsToView(row.selection, view) || !gitlab.downloadProjectFileRaw) return missing;
      const citation = questionCitations(id, row.answer)[index];
      if (!citation) return missing;
      if (start !== undefined || end !== undefined) {
        if (!start || !end || start > end || end - start >= MAX_LINES_PER_READ) return { ok: false, error: "invalid_range" } as const;
      }
      const { side, path, startLine, endLine } = citation;
      const sha = side === "new" ? view.headSha : view.baseSha;
      const reader = { downloadProjectFileRaw: gitlab.downloadProjectFileRaw.bind(gitlab) };
      const fileId = questionCitationTarget(citation, view.diff?.files ?? [])?.fileId;
      try {
        const file = await readAuthorizedResource(() => readReviewFile(reader, view.projectId, path, sha, deps.blobMaxBytes));
        if (file?.kind !== "lines" || endLine > file.lines.length) return missing;
        const window = evidenceSourceWindow(startLine, endLine);
        const from = start ?? window.start;
        const to = Math.min(end ?? window.end, file.lines.length);
        const source: ReviewViewDefinitionSource = {
          origin: fileId ? "diff" : "repo", path, side, sha, fileId, declStart: startLine, declEnd: endLine,
          nameLine: startLine, start: from, end: to, totalLines: file.lines.length, lines: file.lines.slice(from - 1, to),
        };
        return { ok: true, source } as const;
      } catch (error) {
        if (error instanceof ReviewQuestionGitLabUnavailable) return { ok: false, error: "gitlab_unavailable" } as const;
        throw error;
      }
    },
    async list(request: FastifyRequest, viewId: string, before?: string, history = false) {
      const owner = await authorize(request, viewId, history ? "history" : "current");
      if (!owner.ok) return owner;
      const { view } = owner;
      const page = await deps.questions.listForOwner(owner.scope, { before, peek: true, includeShared: true, liveHeadForHistory: owner.liveHeadForHistory });
      const rows = page.slice(0, questionPageSize).filter(({ selection }) => belongsToView(selection, view));
      const canAskReview = owner.canAsk && !history && await deps.canAskReview?.(view);
      const nextBefore = page.length > questionPageSize && rows.at(-1)?.id;
      return { ok: true, ...(nextBefore && { nextBefore }), ...(canAskReview && { canAskReview }), questions: rows.map(({
        id, conversationId, shared, readOnly, question, answer, selection, status, createdAt, canFollowUp, canSteer,
        waitingReason, admissionFailed, failureReason, loginLabel, rateLimitRetryAt,
      }) => ({
        id, conversationId: conversationId ?? id, visibility: shared ? "review" : "private", ...(readOnly && { readOnly }),
        question, answer: status === "COMPLETED" ? answer : null, status, createdAt, viewTaskId: selection.viewTaskId,
        ...(!readOnly && !history && waitingReason && { waitingReason }),
        ...(!readOnly && status === "FAILED" && admissionFailed && { admissionFailed: true }),
        ...(!readOnly && status === "FAILED" && failureReason && {
          failureReason, ...(!history && loginLabel && { loginLabel }),
          ...(failureReason === "model_limit" && rateLimitRetryAt && { rateLimitRetryAt }),
        }),
        ...(!readOnly && canSteer && canAskReview && deps.direct ? { canSteer: true } : {}),
        ...(!readOnly && owner.canAsk && !history && canFollowUp && deps.cancel && { canFollowUp: true }),
        ...(selection.replyToQuestionId && { replyToQuestionId: selection.replyToQuestionId }),
        ...(selection.imageHashes && { attachmentCount: selection.imageHashes.length }),
        ...(selection.scope === "review" && { scope: selection.scope }),
        ...(selection.fileReferences?.some(file => !file.hunk) && { fileIds: selection.fileReferences.filter(file => !file.hunk).map(file => file.fileId) }),
        ...(selection.fileReferences?.some(file => file.hunk) && { hunks: selection.fileReferences.flatMap(({ fileId, hunk }) =>
          hunk ? [{ fileId, hunkId: hunk.hunkId }] : []) }),
        fileId: selection.fileId, anchor: selection.anchor, position: selection.position,
        ...(selection.selections && { selections: selection.selections.map(({ fileId, anchor, position, startColumn, endColumn }) =>
          ({ fileId, anchor, position, startColumn, endColumn })) }),
      })) } as const;
    },
  };
}
