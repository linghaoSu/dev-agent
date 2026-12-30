// Plan archive routes: the archived plan page and its Markdown source, the
// approve / revise actions from that page and from Plannotator, the local
// Plannotator proxy, and the console approval list with its archive action.
// Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SlashCommand } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import type { PendingPlanVersion } from "../store.ts";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { isAgyIssuePlan } from "../coding-agent-addons.ts";
import { hashArtifactAccessToken } from "../plan-artifacts.ts";
import { type IssuePlanActionResult, type PlanArchiveActionBody, getPlanArtifactForSourceToken, isMergeRequestPlanArtifact, loadPlanArchiveContext, parsePlanArchiveActionBody, renderPlanArchiveReply, syntheticPlanActionPayload } from "./plan-archive.ts";
import { handleIssuePlanCommand } from "./issue-plan.ts";
import { handleMergeRequestPlanCommand } from "./merge-request-plan.ts";
import { approvalForOperatorApi, type TaskApiOptions } from "./operator-api.ts";
import { hasReadScope, hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { isCurrentPlanArtifact, proxyLocalPlannotator } from "./plannotator-proxy.ts";
import { proxyNativePlannotator } from "./native-plannotator-proxy.ts";
import { registerPrivatePlanEditor } from "./plannotator-questions.ts";
import { DEVELOPER_ACCESS, REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";

export interface PlanArchiveRouteDeps {
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  queue: ServerAppDependencies["queue"];
  gitlabClient: ServerAppDependencies["gitlabClient"];
  statusReporter: ServerAppDependencies["statusReporter"];
  launchGate: NonNullable<ServerAppDependencies["launchGate"]>;
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticate" | "hasProjectAccess">;
  planQuestion?: ServerAppDependencies["planQuestion"];
  plannotatorProxy: ServerAppDependencies["plannotatorProxy"];
  planActors?: ServerAppDependencies["planActors"];
  hasProjectAccess: RouteAccess["hasProjectAccess"];
}

export function registerPlanArchiveRoutes(fastify: FastifyInstance, {
  config, store, queue, gitlabClient, statusReporter, launchGate, userAuth, plannotatorProxy, planActors, planQuestion, hasProjectAccess,
}: PlanArchiveRouteDeps): void {
  registerPrivatePlanEditor(fastify, { store, userAuth, plannotatorProxy, planActors, planQuestion });
  const executePlanArchiveAction = async (
    artifactId: string,
    body: PlanArchiveActionBody,
    operator = undefined as ReturnType<typeof oauthUserFromRequest>,
    expectedPendingPlan?: PendingPlanVersion & { actorUid: string },
  ): Promise<
    | { ok: true; result: IssuePlanActionResult }
    | { ok: false; statusCode: number; error: string }
  > => {
    const context = await loadPlanArchiveContext(store, artifactId);
    if (!context) {
      return { ok: false, statusCode: 404, error: "Plan artifact not found" };
    }
    if (userAuth.enabled && (!operator ||
      !(await userAuth.hasProjectAccess(operator, context.task.project.id, DEVELOPER_ACCESS)))) {
      return { ok: false, statusCode: 404, error: "Plan artifact not found" };
    }
    if (isAgyIssuePlan(context.task)) {
      return { ok: false, statusCode: 409, error: "AGY 只读计划不支持修订或批准实施。" };
    }
    const isMergeRequestPlan = isMergeRequestPlanArtifact(context.artifact);
    if (!(await isCurrentPlanArtifact(store, context.artifact))) {
      return { ok: false, statusCode: 409, error: "Selected plan artifact is no longer the current plan" };
    }
    if (body.action === "revise" && context.artifact.approvalStatus !== "PENDING") {
      return { ok: false, statusCode: 409, error: "Selected plan artifact is no longer pending review" };
    }

    const noteId = `archive:${context.artifact.id}:${body.action}`;
    const command: Extract<SlashCommand, { kind: "plan" }> = body.action === "approve"
      ? { kind: "plan", action: "approve" }
      : { kind: "plan", action: "revise", feedback: body.feedback };
    const payload = syntheticPlanActionPayload(context.task, command, noteId, operator ? {
      id: operator.id,
      username: operator.username,
      name: operator.name,
      email: operator.email,
      avatar_url: operator.avatarUrl,
      web_url: operator.profileUrl,
    } : undefined);
    const result = isMergeRequestPlan
      ? await handleMergeRequestPlanCommand({
        command,
        payload,
        config,
        store,
        queue,
        gitlabClient,
        statusReporter,
        launchGate,
        source: "archive",
        expectedArtifactId: context.artifact.id,
        expectedPendingPlan,
      })
      : await handleIssuePlanCommand({
        command,
        payload,
        config,
        store,
        queue,
        gitlabClient,
        statusReporter,
        launchGate,
        source: "archive",
        expectedArtifactId: context.artifact.id,
        expectedPendingPlan,
      });
    return { ok: true, result: { ...result, gitlabNoteId: noteId } };
  };

  const handlePlanArchiveActionRequest = async (request: FastifyRequest, reply: FastifyReply) => {
    const artifactId = (request.params as { artifactId: string }).artifactId;
    const body = parsePlanArchiveActionBody(request.body);
    if (!body.valid) {
      return reply.code(400).send({ error: body.error });
    }
    const result = await executePlanArchiveAction(artifactId, body, oauthUserFromRequest(request));
    if (!result.ok) {
      return reply.code(result.statusCode).send({ error: result.error });
    }
    return reply.send(result.result);
  };

  fastify.get("/web/plans/:artifactId/source.md", async (request, reply) => {
    const artifactId = (request.params as { artifactId: string }).artifactId;
    const token = (request.query as { token?: string }).token;
    if (!token) {
      return reply.code(401).send({ error: "Plan artifact token required" });
    }
    const artifact = await getPlanArtifactForSourceToken(store, artifactId, hashArtifactAccessToken(token));
    if (!artifact) {
      return reply.code(404).send({ error: "Plan artifact not found" });
    }
    try {
      const markdown = await readFile(artifact.sourcePath, "utf8");
      return reply.type("text/markdown; charset=utf-8").send(markdown);
    } catch {
      return reply.code(404).send({ error: "Plan artifact source not found" });
    }
  });

  fastify.get("/web/plans/:artifactId", async (request, reply) => {
    const artifactId = (request.params as { artifactId: string }).artifactId;
    if (userAuth.enabled) {
      const context = await loadPlanArchiveContext(store, artifactId);
      if (!context || !(await hasProjectAccess(request, context.task.project.id, REPORTER_ACCESS))) {
        return reply.code(404).send({ error: "Plan artifact not found" });
      }
    }
    return renderPlanArchiveReply(reply, store, config, artifactId);
  });

  fastify.post("/web/plans/:artifactId/actions", handlePlanArchiveActionRequest);
  fastify.post("/web/plannotator/:artifactId/actions", handlePlanArchiveActionRequest);

  const proxyPlannotator = async (request: FastifyRequest, reply: FastifyReply) => {
    const artifactId = (request.params as { artifactId: string }).artifactId;
    const wait = request.method === "GET" ? (request.query as { ci_plan_wait?: unknown }).ci_plan_wait : undefined;
    if (userAuth.enabled) {
      const context = await loadPlanArchiveContext(store, artifactId);
      const minimumAccessLevel = request.method === "GET" || request.method === "HEAD"
        ? REPORTER_ACCESS
        : DEVELOPER_ACCESS;
      if (!context || !(await hasProjectAccess(request, context.task.project.id, minimumAccessLevel))) {
        return reply.code(404).send({ error: "Plan artifact not found" });
      }
      if (isAgyIssuePlan(context.task)) return renderPlanArchiveReply(reply, store, config, artifactId);
      if (planActors?.project.id === context.task.project.id) {
        const operator = oauthUserFromRequest(request);
        if (!operator || planActors.project.pathWithNamespace !== context.task.project.pathWithNamespace ||
            (minimumAccessLevel === DEVELOPER_ACCESS && !hasWriteScope(operator))) {
          return reply.code(404).send({ error: "Plan artifact not found" });
        }
        return proxyNativePlannotator(request, reply, {
          actors: planActors, config, store, context, gitlabUserId: operator.id, wait,
          async canStillRead() {
            const current = await userAuth.authenticate(request);
            return current?.id === operator.id && hasReadScope(current) &&
              userAuth.hasProjectAccess(current, context.task.project.id, REPORTER_ACCESS);
          },
          async execute(action, actorUid) {
            const recorded = await executePlanArchiveAction(artifactId, action, operator, {
              artifactId, planHash: context.artifact.planHash, actorUid,
            });
            return recorded.ok && recorded.result.status === "queued" && Boolean(recorded.result.taskId);
          },
        });
      }
    }
    // A continuation cannot fall through to starting a different backend.
    if (wait !== undefined) return reply.code(409).send();
    return proxyLocalPlannotator(request, reply, plannotatorProxy, store, config, async (id, body) =>
      executePlanArchiveAction(id, body, oauthUserFromRequest(request)));
  };
  fastify.all("/web/plannotator/:artifactId", proxyPlannotator);
  fastify.all("/web/plannotator/:artifactId/*", proxyPlannotator);
}

export interface ApprovalRouteDeps {
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  plannotatorProxy: ServerAppDependencies["plannotatorProxy"];
  hasProjectAccess: RouteAccess["hasProjectAccess"];
  filterByProjectAccess: RouteAccess["filterByProjectAccess"];
  taskApiOptions: () => TaskApiOptions;
}

/** The console approval list (pending plans) and archiving a pending plan from it. */
export function registerApprovalRoutes(fastify: FastifyInstance, {
  config, store, plannotatorProxy, hasProjectAccess, filterByProjectAccess, taskApiOptions,
}: ApprovalRouteDeps): void {
  fastify.get("/api/approvals", async (request) => {
    const user = oauthUserFromRequest(request);
    const visible = await filterByProjectAccess(
      request,
      (await store.listPendingPlanArtifacts()).filter(item => !isAgyIssuePlan(item.task)),
      (item) => item.task.project.id,
      REPORTER_ACCESS,
    );
    const reviewers = new Map<number, Promise<boolean>>();
    const approvals = await Promise.all(visible.map(async (item) => {
      const entry = approvalForOperatorApi(item, config, taskApiOptions());
      const actor = item.task.approvalActor ?? item.task.triggerActor;
      if (!user || !hasWriteScope(user) || !actor) return entry;
      const mine = actor.gitlabUserId === undefined
        ? actor.username.toLowerCase() === user.username.toLowerCase()
        : actor.gitlabUserId === user.id;
      if (!mine) return entry;
      const projectId = item.task.project.id;
      const access = reviewers.get(projectId) ?? hasProjectAccess(request, projectId, DEVELOPER_ACCESS);
      reviewers.set(projectId, access);
      return await access ? { ...entry, needsYourReview: true } : entry;
    }));
    return { approvals };
  });

  fastify.post("/api/approvals/:artifactId/archive", async (request, reply) => {
    const artifactId = (request.params as { artifactId: string }).artifactId;
    const context = await loadPlanArchiveContext(store, artifactId);
    if (!context || !(await hasProjectAccess(request, context.task.project.id, DEVELOPER_ACCESS))) {
      return reply.code(404).send({ error: "Plan artifact not found" });
    }
    if (context.artifact.approvalStatus !== "PENDING") {
      return reply.code(409).send({ error: "Selected plan artifact is no longer pending review" });
    }
    const archived = isMergeRequestPlanArtifact(context.artifact)
      ? await store.supersedeMergeRequestPlanArtifact(artifactId)
      : await store.supersedeIssuePlanArtifact(artifactId);
    if (!archived) {
      return reply.code(409).send({ error: "Selected plan artifact is no longer pending review" });
    }
    plannotatorProxy?.stop(artifactId);
    const user = oauthUserFromRequest(request);
    await store.createAuditEvent({
      actor: user ? actorIdentityFromOAuth(user, config.gitlabUrl) : undefined,
      action: "plan_archive",
      source: "console",
      result: "archived",
      taskId: context.task.id,
      projectId: context.task.project.id,
      mergeRequestIid: context.task.mergeRequest?.iid,
      issueIid: context.task.issue?.iid,
      artifactId,
    }).catch(() => undefined);
    return reply.code(204).send();
  });
}
