import type { GitLabClient } from "@ci-agent/gitlab";
import type { FastifyRequest } from "fastify";

import { hasReadScope, oauthUserFromRequest, type AuthenticatedGitLabUser } from "../../http/gitlab-user-auth.ts";
import { REPORTER_ACCESS } from "../../http/route-access.ts";
import type { ReviewViewRecord } from "../../store.ts";
import { reviewViewAskSelection } from "./ask-selection.ts";
import { ReviewViewQuestionConflictError, type ReviewViewQuestionStore } from "./ask-store.ts";
import { notCurrentReason, type CurrentViewStore } from "./hover.ts";

interface ReviewViewQuestionServiceDeps {
  views: CurrentViewStore;
  questions: Pick<ReviewViewQuestionStore, "create" | "listForOwner">;
  gitlabForUser: (user: AuthenticatedGitLabUser) => Pick<GitLabClient, "getProjectAccessLevel" | "getMergeRequest">;
  expiresAt: () => Date;
}

type SelectionRequest = Parameters<typeof reviewViewAskSelection>[1];
type QuestionRequest = SelectionRequest & { requestId: string; question: string };

function sameSnapshot(a: ReviewViewRecord, b: ReviewViewRecord) {
  return a.id === b.id && a.viewTaskId === b.viewTaskId && a.generation === b.generation &&
    a.projectId === b.projectId && a.mergeRequestIid === b.mergeRequestIid &&
    a.headSha === b.headSha && a.baseSha === b.baseSha && a.startSha === b.startSha;
}

/** Internal service. The HTTP route can expose it once a private executor is available. */
export function reviewViewQuestionService(deps: ReviewViewQuestionServiceDeps) {
  async function authorize(request: FastifyRequest, viewId: string) {
    const user = oauthUserFromRequest(request);
    if (!user || !hasReadScope(user)) return { ok: false, error: "gitlab_login_required" } as const;
    const original = await deps.views.getReviewView(viewId);
    if (!original || original.status === "EXPIRED") return { ok: false, error: "review_view_not_found" } as const;

    const gitlab = deps.gitlabForUser(user);
    const access = await gitlab.getProjectAccessLevel(original.projectId, user.id).catch(() => 0);
    if ((access ?? 0) < REPORTER_ACCESS) return { ok: false, error: "review_view_not_found" } as const;
    if (original.status !== "READY" || !original.viewTaskId) return { ok: false, error: "review_view_stale" } as const;

    const mr = await gitlab.getMergeRequest(original.projectId, original.mergeRequestIid).catch(() => undefined);
    if (!mr) return { ok: false, error: "review_view_not_found" } as const;
    const refs = mr.diff_refs;
    if ((mr.target_project_id ?? mr.project_id) !== original.projectId || mr.iid !== original.mergeRequestIid ||
        mr.state !== "opened" || mr.sha !== original.headSha || refs?.head_sha !== original.headSha ||
        refs?.base_sha !== original.baseSha || refs?.start_sha !== original.startSha) {
      return { ok: false, error: "review_view_stale" } as const;
    }

    const [view, lifecycle, ready] = await Promise.all([
      deps.views.getReviewView(viewId),
      deps.views.getMergeRequestLifecycle(original.projectId, original.mergeRequestIid),
      deps.views.listReviewViews({ projectId: original.projectId, mergeRequestIid: original.mergeRequestIid,
        generation: original.generation, statuses: ["READY"] }),
    ]);
    if (!view || view.status !== "READY" || !sameSnapshot(original, view) || lifecycle?.headSha !== view.headSha ||
        notCurrentReason(view, lifecycle, ready[0])) return { ok: false, error: "review_view_stale" } as const;

    return { ok: true, view, scope: { viewId: view.id, projectId: view.projectId, gitlabUserId: user.id } } as const;
  }

  return {
    async submit(request: FastifyRequest, viewId: string, input: QuestionRequest) {
      const owner = await authorize(request, viewId);
      if (!owner.ok) return owner;
      const selection = reviewViewAskSelection(owner.view, input);
      if (!selection.ok) return selection;
      try {
        const saved = await deps.questions.create(owner.scope, input.requestId, selection.selection, input.question, deps.expiresAt());
        return saved ? { ok: true, id: saved.id } as const : { ok: false, error: "review_view_question_rejected" } as const;
      } catch (error) {
        if (error instanceof ReviewViewQuestionConflictError) return { ok: false, error: "review_view_question_changed" } as const;
        throw error;
      }
    },
    async list(request: FastifyRequest, viewId: string) {
      const owner = await authorize(request, viewId);
      if (!owner.ok) return owner;
      const { view } = owner;
      const rows = (await deps.questions.listForOwner(owner.scope)).filter(({ selection }) =>
        selection.viewId === view.id && selection.viewTaskId === view.viewTaskId &&
        selection.generation === view.generation && selection.projectId === view.projectId &&
        selection.iid === view.mergeRequestIid && selection.position.headSha === view.headSha &&
        selection.position.baseSha === view.baseSha && selection.position.startSha === view.startSha);
      return { ok: true, questions: rows.map(({ id, question, answer, selection, status, createdAt }) => ({
        id, question, answer, status, createdAt,
        fileId: selection.fileId, anchor: selection.anchor, position: selection.position,
      })) } as const;
    },
  };
}
