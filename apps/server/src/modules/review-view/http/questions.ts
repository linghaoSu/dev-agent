import type { Task } from "@ci-agent/shared";
import { isPinnedSubstrateReview, savedRunnerRoute } from "../../../runner-route.ts";
import type { FastifyInstance, FastifyReply } from "fastify";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";

import type { GitLabAccessPort } from "../../../ports/gitlab-access.ts";
import type { TaskEnqueuePort } from "../../../ports/task-enqueue.ts";
import type { CredentialResolution } from "../../../credential-resolver.ts";
import { groupPathFromProjectPath, resolveRunPreference, type PreferenceResolverStore } from "../../../preference-resolver.ts";
import { resolvePromptLanguage, type PromptLanguageStore } from "../../../prompt-language.ts";
import type { AskScope, ReviewViewQuestionStore } from "../ask-store.ts";
import type { postgresSubstrateQuestions } from "../substrate-question-postgres.ts";
import type { CurrentViewStore } from "../hover.ts";
import type { DockerPrivateQuestionLaunch, PrivateQuestionRoute, ReviewViewAskSelection } from "../../../ports/review-view-question.ts";
import { maxQuestionImages, type ReviewQuestionImage } from "../../../review-question-images.ts";
import { maxFragments } from "../../../review-question-fragment.ts";
import { reviewViewQuestionService } from "../question-service.ts";

interface CredentialQuestionAdmission {
  preferences: PreferenceResolverStore & PromptLanguageStore;
  available?(): Promise<boolean>;
  allowNativeOAuth?: boolean;
  resolveProjectCredential(scope: AskScope, route: PrivateQuestionRoute): Promise<CredentialResolution>;
  /** Supplied only once the same queue and Worker can consume this route. */
  create(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date,
    route: PrivateQuestionRoute, launch: DockerPrivateQuestionLaunch, images?: ReviewQuestionImage[]): Promise<{ questionId: string; taskId: string } | undefined>;
}

export interface ReviewViewQuestionRoutesDeps {
  views: CurrentViewStore;
  blobMaxBytes?: number;
  questions: Pick<ReviewViewQuestionStore, "listForOwner" | "setShared">;
  docker?: CredentialQuestionAdmission & { cancel?: ReviewViewQuestionStore["cancel"] };
  native?: {
    readProducer(viewTaskId: string): Promise<Pick<Task, "id" | "trigger" | "status" | "project" | "payload" | "runnerExecution"> | undefined>;
    deployment?: { project: Pick<Task["project"], "id" | "pathWithNamespace">; admission: CredentialQuestionAdmission;
      direct?: ReturnType<typeof postgresSubstrateQuestions>["direct"]; cancel?: ReviewViewQuestionStore["cancel"] };
  };
  gitlab: Pick<GitLabAccessPort, "projectAccess"> & {
    asUser: (user: Parameters<GitLabAccessPort["asUser"]>[0]) =>
      Pick<ReturnType<GitLabAccessPort["asUser"]>, "getMergeRequest" | "getProject"> &
      Partial<Pick<ReturnType<GitLabAccessPort["asUser"]>, "downloadProjectFileRaw">>;
  };
  tasks: Pick<TaskEnqueuePort, "enqueue">;
  expiresAt(): Date;
}

const fileSchema = { type: "string", minLength: 1, maxLength: 128 } as const;
const anchorSchema = {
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
} as const;

const requestSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId", "question", "baseSha", "headSha", "startSha", "viewTaskId"],
  anyOf: [{ required: ["fileId", "anchor"] }, { required: ["selections"] }, { required: ["replyToQuestionId"] }, { required: ["scope"] }],
  properties: {
    images: {
      type: "array", minItems: 1, maxItems: maxQuestionImages,
      items: {
        type: "object", additionalProperties: false, required: ["mimeType", "data"],
        properties: {
          mimeType: { enum: ["image/png", "image/jpeg", "image/webp"] },
          data: { type: "string" },
        },
      },
    },
    scope: { const: "review" },
    visibility: { enum: ["private", "review"] },
    replyToQuestionId: { type: "string", format: "uuid" },
    requestId: { type: "string", minLength: 36, maxLength: 36 },
    question: { type: "string", minLength: 1, maxLength: 4000 },
    fileId: fileSchema,
    fileIds: { type: "array", minItems: 1, maxItems: maxFragments, uniqueItems: true, items: fileSchema },
    hunks: {
      type: "array", minItems: 1, maxItems: maxFragments, uniqueItems: true,
      items: { type: "object", additionalProperties: false, required: ["fileId", "hunkId"],
        properties: { fileId: fileSchema, hunkId: fileSchema } },
    },
    baseSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
    headSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
    startSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
    viewTaskId: { type: "string", minLength: 1, maxLength: 128 },
    anchor: anchorSchema,
    selections: {
      type: "array", minItems: 1, maxItems: maxFragments,
      items: {
        type: "object", additionalProperties: false, required: ["fileId", "anchor"],
        properties: {
          fileId: fileSchema, anchor: anchorSchema,
          startColumn: { type: "integer", minimum: 1 },
          endColumn: { type: "integer", minimum: 1 },
        },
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
  return method === "POST" && /^\/api\/review-views\/[^/]+\/questions(?:\/[0-9a-f-]{36}\/(?:cancel|steer|visibility))?$/.test(path);
}

/** Register only with the same private executor and database used by the queue consumer. */
export function registerReviewViewQuestionRoutes(app: FastifyInstance, deps: ReviewViewQuestionRoutesDeps) {
  async function planCredential(admission: CredentialQuestionAdmission | undefined, route: PrivateQuestionRoute, scope: AskScope) {
    if (!admission) return;
    try {
      if (admission.available && !await admission.available()) return;
      const chosen = await admission.resolveProjectCredential(scope, route);
      if (!chosen.ok) return;
      const credential = {
        credentialId: chosen.credentialId, credentialBindingId: chosen.bindingId,
        credentialOwnerGitlabUserId: chosen.ownerGitlabUserId,
      };
      if (admission.allowNativeOAuth && chosen.method === "oauth") {
        return { admission, model: CODEX_EVIDENCE_MODEL, ...credential, oauth: true as const };
      }
      if (chosen.method !== "apikey") return;
      const { model } = await resolveRunPreference({
        store: admission.preferences,
        explicit: { agent: "codex" },
        scope: { projectId: String(route.project.id), groupPath: groupPathFromProjectPath(route.project.pathWithNamespace) },
      });
      if (!model || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(model)) return;
      return { admission, model, ...credential, oauth: false };
    } catch {
      return undefined;
    }
  }
  async function planRoute(route: PrivateQuestionRoute, scope: AskScope, viewTaskId?: string | null) {
    if (deps.native) {
      if (!viewTaskId) return;
      const producer = await deps.native.readProducer(viewTaskId);
      if (!producer || producer.id !== viewTaskId || producer.project.id !== route.project.id) return;
      if (isPinnedSubstrateReview(producer)) {
        const active = deps.native.deployment;
        if (!active || producer.status !== "COMPLETED" || producer.trigger !== "MR_REVIEW_VIEW"
          || producer.project.pathWithNamespace !== route.project.pathWithNamespace
          || active.project.id !== route.project.id || active.project.pathWithNamespace !== route.project.pathWithNamespace
          || savedRunnerRoute(producer) !== undefined) return;
        return planCredential(active.admission, route, scope);
      }
    }
    return planCredential(deps.docker, route, scope);
  }
  const service = reviewViewQuestionService({
    views: deps.views, questions: deps.questions, cancel: deps.docker?.cancel ?? deps.native?.deployment?.cancel,
    async direct(route, scope, viewTaskId, questionId, requestId, text) {
      const deployment = deps.native?.deployment;
      if (!deployment?.direct) return false;
      const plan = await planRoute(route, scope, viewTaskId);
      if (!plan || plan.admission !== deployment.admission) return false;
      return deployment.direct({ ...scope, questionId, credentialId: plan.credentialId },
        { model: plan.model, method: plan.oauth ? "oauth" : "apikey" }, requestId, text);
    },
    async canAskReview(view) {
      const native = deps.native;
      if (!view.viewTaskId) return false;
      if (!native) return Boolean(deps.docker);
      const source = await native.readProducer(view.viewTaskId);
      if (!source || source.id !== view.viewTaskId || source.project.id !== view.projectId) return false;
      if (!isPinnedSubstrateReview(source)) return Boolean(deps.docker);
      return Boolean(native.deployment && view.projectId === native.deployment.project.id && source.trigger === "MR_REVIEW_VIEW" &&
        source.status === "COMPLETED" &&
        source.project.pathWithNamespace === native.deployment.project.pathWithNamespace &&
        savedRunnerRoute(source) === undefined);
    },
    blobMaxBytes: deps.blobMaxBytes,
    gitlabForUser: user => deps.gitlab.asUser(user),
    projectAccess: (user, projectId) => deps.gitlab.projectAccess(user, projectId),
    expiresAt: deps.expiresAt,
    acceptsRoute: async (route, scope, view) => Boolean(await planRoute(route, scope, view.viewTaskId)),
    async enqueue(scope, requestId, selection, question, expiresAt, readRoute, images) {
      const route = await readRoute();
      const plan = route && await planRoute(route, scope, selection.viewTaskId);
      if (!route || !plan) return;
      // The producer copies a follow-up's instructions from the locked,
      // owner-checked parent. Only an independent question reads today's settings.
      const promptLanguage = selection.replyToQuestionId === undefined
        ? (await resolvePromptLanguage(plan.admission.preferences, route.project)).value : "none";
      const saved = await plan.admission.create(scope, requestId, selection, question, expiresAt, route, {
        model: plan.model, credentialId: plan.credentialId, ...(plan.oauth ? { oauth: true } : {}),
        credentialBindingId: plan.credentialBindingId, credentialOwnerGitlabUserId: plan.credentialOwnerGitlabUserId,
        ...(promptLanguage !== "none" && { promptLanguage }),
      }, ...(images?.length ? [images] as const : [] as const));
      if (!saved) return;
      await deps.tasks.enqueue(saved.taskId);
      return { id: saved.questionId };
    },
  });

  type Params = { viewId: string };
  type Body = Parameters<typeof service.submit>[2];
  const respond = (reply: FastifyReply, success: number, result: { ok: true } | { ok: false; error: string }) =>
    reply.header("cache-control", "private, no-store").code(result.ok ? success : statusFor(result.error)).send(result);

  app.get<{ Params: Params; Querystring: { before?: string; history?: "1" } }>("/api/review-views/:viewId/questions", {
    schema: { querystring: { type: "object", properties: { before: { type: "string", format: "uuid" }, history: { const: "1" } } } },
  }, async (request, reply) => respond(reply, 200,
    await service.list(request, request.params.viewId, request.query.before, request.query.history === "1")));
  const line = { type: "integer", minimum: 1, maximum: 100_000_000 };
  app.get<{ Params: Params & { questionId: string }; Querystring: Parameters<typeof service.source>[3] }>(
    "/api/review-views/:viewId/questions/:questionId/source", {
      schema: {
        params: { type: "object", properties: { questionId: { type: "string", format: "uuid" } } },
        querystring: { type: "object", required: ["index"], properties: {
          index: { type: "integer", minimum: 0, maximum: 39 }, start: line, end: line,
        } },
      },
    }, async (request, reply) => respond(reply, 200,
      await service.source(request, request.params.viewId, request.params.questionId, request.query)));
  app.post<{ Params: Params; Body: Body }>("/api/review-views/:viewId/questions", {
    bodyLimit: 3 * 1024 * 1024, schema: { body: requestSchema },
  }, async (request, reply) => respond(reply, 202, await service.submit(request, request.params.viewId, request.body)));
  app.post<{ Params: Params & { questionId: string } }>("/api/review-views/:viewId/questions/:questionId/cancel", {
    bodyLimit: 128, schema: { params: { type: "object", properties: { questionId: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => respond(reply, 200, await service.cancel(request, request.params.viewId, request.params.questionId)));
  app.post<{ Params: Params & { questionId: string }; Body: { visibility: "private" | "review" } }>(
    "/api/review-views/:viewId/questions/:questionId/visibility", {
      bodyLimit: 128, schema: {
        params: { type: "object", properties: { questionId: { type: "string", format: "uuid" } } },
        body: { type: "object", additionalProperties: false, required: ["visibility"],
          properties: { visibility: requestSchema.properties.visibility } },
      },
    }, async (request, reply) => respond(reply, 200,
      await service.setVisibility(request, request.params.viewId, request.params.questionId, request.body.visibility)));
  const { baseSha, headSha, startSha, viewTaskId, question: text } = requestSchema.properties;
  app.post<{ Params: Params & { questionId: string }; Body: Parameters<typeof service.direct>[3] }>(
    "/api/review-views/:viewId/questions/:questionId/steer", {
      bodyLimit: 32 * 1024, logLevel: "silent", schema: {
        params: { type: "object", properties: { questionId: { type: "string", format: "uuid" } } },
        body: { type: "object", additionalProperties: false,
          required: ["requestId", "baseSha", "headSha", "startSha", "viewTaskId", "text"],
          properties: { requestId: { type: "string", format: "uuid" }, baseSha, headSha, startSha, viewTaskId, text } },
      },
    }, async (request, reply) => respond(reply, 202,
      await service.direct(request, request.params.viewId, request.params.questionId, request.body)));
  return service.available;
}
