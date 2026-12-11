// GitLab repository onboarding routes for the console: the deployment facts the
// connect page shows, the candidate list, the status check, and connect /
// disconnect. Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerAppDependencies } from "../app.ts";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { ProjectConnectError, connectProjects, disconnectProjects, inspectProjectStatus, listProjectConnectCandidates, parseConnectProjectIds, parseStatusProjectIds, requiredHookEvents, searchProjectConnectCandidates, webhookSslVerification, webhookTargetUrl, type ProjectConnectGitLab } from "./gitlab-project-connect.ts";

export interface GitLabProjectConnectRouteDeps {
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  userAuth: Pick<GitLabUserAuth, "enabled">;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  gitlabUserClientFactory: NonNullable<ServerAppDependencies["gitlabUserClientFactory"]>;
}

export function registerGitLabProjectConnectRoutes(fastify: FastifyInstance, {
  config, store, userAuth, gitlabClient, gitlabUserClientFactory,
}: GitLabProjectConnectRouteDeps): void {
  // Non-secret deployment facts the console renders verbatim (webhook target,
  // bot identity). Anything here is already visible to a project Maintainer in
  // GitLab once a repo is connected, so it is safe for any signed-in reader.
  fastify.get("/api/gitlab/connect-config", async () => ({
    gitlabUrl: config.gitlabUrl,
    publicBaseUrl: config.publicBaseUrl,
    webhookUrl: webhookTargetUrl(config),
    sslVerification: webhookSslVerification(config),
    botUsername: config.botUsername,
    reviewTrigger: config.mergeRequestReviewTrigger ?? "reviewer",
    requiredEvents: requiredHookEvents().map((event) => event.field),
    oauthEnabled: userAuth.enabled,
  }));

  // GitLab repository onboarding (issue #83). Both routes act with the
  // signed-in operator's OAuth token, never the bot token: GitLab itself then
  // enforces that only Maintainers/Owners can read or manage project hooks.
  const projectConnectClient = (request: FastifyRequest, reply: FastifyReply): ProjectConnectGitLab | undefined => {
    if (!userAuth.enabled) {
      reply.code(503).send({ error: "GitLab OAuth is required for repository onboarding", code: "oauth_required" });
      return undefined;
    }
    const user = oauthUserFromRequest(request);
    if (!user) {
      reply.code(401).send({ error: "GitLab authentication required", code: "unauthorized" });
      return undefined;
    }
    return gitlabUserClientFactory(user.accessToken);
  };
  // Probed on every request, not cached: the bot token's identity is what
  // receives Developer access, and a PAT that expires or is revoked after
  // startup must stop onboarding rather than keep succeeding on a stale probe.
  const projectConnectSettings = {
    ...config,
    botIdentity: gitlabClient?.getCurrentUser ? () => gitlabClient.getCurrentUser!() : undefined,
    botTokenScopes: gitlabClient?.getCurrentTokenScopes ? () => gitlabClient.getCurrentTokenScopes!() : undefined,
  };
  const sendProjectConnectError = (reply: FastifyReply, error: unknown) => {
    if (error instanceof ProjectConnectError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code, ...error.extra });
    }
    throw error;
  };

  fastify.get("/api/gitlab/projects/connect-candidates", async (request, reply) => {
    const client = projectConnectClient(request, reply);
    if (!client) return reply;
    const { pattern = "*", page } = request.query as { pattern?: unknown; page?: unknown };
    try {
      return page === undefined
        ? await listProjectConnectCandidates(client, projectConnectSettings, pattern)
        : await searchProjectConnectCandidates(client, projectConnectSettings, pattern, page);
    } catch (error) {
      return sendProjectConnectError(reply, error);
    }
  });

  fastify.post("/api/gitlab/projects/connect-status", async (request, reply) => {
    const client = projectConnectClient(request, reply);
    if (!client) return reply;
    try {
      const projectIds = parseStatusProjectIds(request.body);
      return { projects: await inspectProjectStatus(client, projectConnectSettings, projectIds) };
    } catch (error) {
      return sendProjectConnectError(reply, error);
    }
  });

  fastify.post("/api/gitlab/projects/disconnect", async (request, reply) => {
    const client = projectConnectClient(request, reply);
    if (!client) return reply;
    const user = oauthUserFromRequest(request)!;
    let projectIds: number[];
    try {
      projectIds = parseConnectProjectIds(request.body);
    } catch (error) {
      return sendProjectConnectError(reply, error);
    }
    try {
      const results = await disconnectProjects(client, projectConnectSettings, projectIds, {
        redact: [user.accessToken, config.gitlabToken],
        onResult: async (result) => {
          await store.createAuditEvent({
            actor: actorIdentityFromOAuth(user, config.gitlabUrl),
            action: "repo_disconnect",
            source: "console",
            result: [
              result.status,
              `member=${result.member.action}`,
              `hook=${result.hook.action}`,
              ...(result.error ? [`error=${result.error}`] : []),
              ...(result.member.error ? [`member_error=${result.member.error}`] : []),
              ...(result.hook.error ? [`hook_error=${result.hook.error}`] : []),
            ].join(" "),
            projectId: result.id,
          });
          request.log.info(
            { projectId: result.id, status: result.status, member: result.member.action, hook: result.hook.action, actor: user.username },
            "GitLab project disconnect step finished",
          );
        },
      });
      return { results };
    } catch (error) {
      return sendProjectConnectError(reply, error);
    }
  });

  fastify.post("/api/gitlab/projects/connect", async (request, reply) => {
    const client = projectConnectClient(request, reply);
    if (!client) return reply;
    const user = oauthUserFromRequest(request)!;
    let projectIds: number[];
    try {
      projectIds = parseConnectProjectIds(request.body);
    } catch (error) {
      return sendProjectConnectError(reply, error);
    }
    try {
      const results = await connectProjects(client, projectConnectSettings, projectIds, {
        redact: [user.accessToken, config.gitlabToken],
        onResult: async (result) => {
          await store.createAuditEvent({
            actor: actorIdentityFromOAuth(user, config.gitlabUrl),
            action: "repo_connect",
            source: "console",
            result: [
              result.status,
              `member=${result.member.action}`,
              `hook=${result.hook.action}`,
              ...(result.error ? [`error=${result.error}`] : []),
              ...(result.member.error ? [`member_error=${result.member.error}`] : []),
              ...(result.hook.error ? [`hook_error=${result.hook.error}`] : []),
            ].join(" "),
            projectId: result.id,
            ...(result.status === "ok" && result.pathWithNamespace ? { detail: result.pathWithNamespace } : {}),
          });
          request.log.info(
            { projectId: result.id, status: result.status, member: result.member.action, hook: result.hook.action, actor: user.username },
            "GitLab project connect step finished",
          );
        },
      });
      return { results };
    } catch (error) {
      return sendProjectConnectError(reply, error);
    }
  });
}
