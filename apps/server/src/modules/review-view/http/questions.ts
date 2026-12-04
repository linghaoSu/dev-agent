import type { FastifyInstance, FastifyReply } from "fastify";

import { launchRouteConfig } from "../../../launch-runner-support.ts";
import { decideRunnerRoute, type RunnerRouteHandlers } from "../../../runner-route.ts";
import type { AppConfig } from "../../../config.ts";
import type { GitLabAccessPort } from "../../../ports/gitlab-access.ts";
import type { TaskEnqueuePort } from "../../../ports/task-enqueue.ts";
import type { ReviewViewQuestionStore } from "../ask-store.ts";
import type { CurrentViewStore } from "../hover.ts";
import type { PrivateQuestionRoute } from "../../../ports/review-view-question.ts";
import type { postgresPrivateQuestionTasks } from "../question-task-postgres.ts";
import { reviewViewQuestionService } from "../question-service.ts";

export interface ReviewViewQuestionRoutesDeps {
  views: CurrentViewStore;
  questions: Pick<ReviewViewQuestionStore, "listForOwner">;
  privateTasks: Pick<ReturnType<typeof postgresPrivateQuestionTasks>, "create">;
  config: Pick<AppConfig, "runnerBackend" | "axProjects">;
  handlers: RunnerRouteHandlers;
  gitlab: Pick<GitLabAccessPort, "projectAccess"> & {
    asUser: (user: Parameters<GitLabAccessPort["asUser"]>[0]) =>
      Pick<ReturnType<GitLabAccessPort["asUser"]>, "getMergeRequest" | "getProject">;
  };
  tasks: Pick<TaskEnqueuePort, "enqueue">;
  expiresAt(): Date;
}

const requestSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId", "question", "fileId", "baseSha", "headSha", "startSha", "viewTaskId", "anchor"],
  properties: {
    requestId: { type: "string", minLength: 36, maxLength: 36 },
    question: { type: "string", minLength: 1, maxLength: 4000 },
    fileId: { type: "string", minLength: 1, maxLength: 128 },
    baseSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
    headSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
    startSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
    viewTaskId: { type: "string", minLength: 1, maxLength: 128 },
    anchor: {
      type: "object",
      additionalProperties: false,
      required: ["hunkId", "side", "line"],
      properties: {
        hunkId: { type: "string", minLength: 1, maxLength: 128 },
        side: { enum: ["old", "new"] },
        line: { type: "integer", minimum: 1 },
        endSide: { enum: ["old", "new"] },
        endLine: { type: "integer", minimum: 1 },
      },
    },
  },
} as const;

function statusFor(error: string) {
  switch (error) {
    case "gitlab_login_required": return 401;
    case "gitlab_unavailable": return 503;
    case "review_view_not_found": return 404;
    case "review_view_stale":
    case "review_view_question_changed": return 409;
    case "review_view_question_rejected": return 422;
    default: return 400;
  }
}

export function isReviewViewQuestionReaderPost(method: string, path: string): boolean {
  return method === "POST" && /^\/api\/review-views\/[^/]+\/questions$/.test(path);
}

/** Register only with the same private executor and database used by the queue consumer. */
export function registerReviewViewQuestionRoutes(app: FastifyInstance, deps: ReviewViewQuestionRoutesDeps) {
  function acceptsRoute(route: PrivateQuestionRoute) {
    const decision = decideRunnerRoute(
      { trigger: "SESSION_ASK", project: route.project, payload: {} },
      launchRouteConfig(deps.config), deps.handlers,
    );
    return decision.reason === "allowlisted" || decision.reason === "primary_ax";
  }
  const service = reviewViewQuestionService({
    views: deps.views, questions: deps.questions,
    gitlabForUser: user => deps.gitlab.asUser(user),
    projectAccess: (user, projectId) => deps.gitlab.projectAccess(user, projectId),
    expiresAt: deps.expiresAt,
    acceptsRoute,
    async enqueue(scope, requestId, selection, question, expiresAt, readRoute) {
      const route = await readRoute();
      if (!route || !acceptsRoute(route)) return;
      const saved = await deps.privateTasks.create(scope, requestId, selection, question, expiresAt, route);
      if (!saved) return;
      await deps.tasks.enqueue(saved.taskId);
      return { id: saved.questionId };
    },
  });

  type Params = { viewId: string };
  type Body = Parameters<typeof service.submit>[2];
  const respond = (reply: FastifyReply, success: number, result: { ok: true } | { ok: false; error: string }) =>
    reply.header("cache-control", "private, no-store").code(result.ok ? success : statusFor(result.error)).send(result);

  app.get<{ Params: Params }>("/api/review-views/:viewId/questions", async (request, reply) =>
    respond(reply, 200, await service.list(request, request.params.viewId)));
  app.post<{ Params: Params; Body: Body }>("/api/review-views/:viewId/questions", {
    bodyLimit: 24_000, schema: { body: requestSchema },
  }, async (request, reply) => respond(reply, 202, await service.submit(request, request.params.viewId, request.body)));
  return service.available;
}
