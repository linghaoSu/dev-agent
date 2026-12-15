import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from "fastify";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { isProjectEnvironmentName } from "../project-environment-policy.ts";
import type { ProjectEnvironment } from "../project-environment.ts";
import type { TaskStore } from "../store.ts";
import { MAINTAINER_ACCESS } from "./gitlab-project-connect.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";

interface Dependencies {
  environment?: ProjectEnvironment;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel">;
  store: Pick<TaskStore, "createAuditEvent">;
  gitlabUrl: string;
}

const PATH = "/api/projects/:projectId/environment-variables";
const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: "Project environment is unavailable" });
const invalid = (reply: FastifyReply) => reply.code(400).send({ error: "Invalid project environment variable" });

const privateRoute: RouteShorthandOptions = {
  logLevel: "silent",
  errorHandler(error, _request, reply) {
    reply.header("cache-control", "no-store");
    const status = error.statusCode;
    return status !== undefined && status >= 400 && status < 500
      ? reply.code(status).send({ error: "Invalid project environment request" })
      : unavailable(reply);
  },
};

export function registerProjectEnvironmentRoutes(fastify: FastifyInstance, deps: Dependencies): void {
  const { userAuth, environment, store, gitlabUrl } = deps;

  async function authorize(request: FastifyRequest, reply: FastifyReply) {
    const user = userAuth.enabled ? oauthUserFromRequest(request) : undefined;
    if (!user) { reply.code(401).send({ error: "GitLab authentication required" }); return; }
    const { projectId: raw } = request.params as { projectId: string };
    const projectId = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || projectId > 2_147_483_647) { invalid(reply); return; }
    const level = await userAuth.projectAccessLevel(user, projectId).catch(() => "unavailable" as const);
    if (level === "unavailable") { unavailable(reply); return; }
    const write = request.method === "PUT" || request.method === "DELETE";
    if (level < MAINTAINER_ACCESS || (write && !hasWriteScope(user))) {
      reply.code(403).send({ error: "Project Maintainer access required" });
      return;
    }
    if (!environment?.available) { unavailable(reply); return; }
    return { projectId, user, environment };
  }

  fastify.get(PATH, privateRoute, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const access = await authorize(request, reply);
    if (!access) return reply;
    try { return reply.send({ names: await access.environment.names(access.projectId) }); }
    catch { return unavailable(reply); }
  });

  async function write(request: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    const access = await authorize(request, reply);
    if (!access) return reply;
    const { name } = request.params as { name: string };
    const { projectId, environment: configured, user } = access;
    if (!isProjectEnvironmentName(name)) return invalid(reply);
    const updating = request.method === "PUT";
    const exists = request.headers["if-match"];
    const absent = request.headers["if-none-match"];
    let value: string | undefined;
    if (updating) {
      const body = request.body as { value?: unknown } | null | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          typeof body.value !== "string" || Object.keys(body).length !== 1 ||
          (exists !== undefined && exists !== "*") || (absent !== undefined && absent !== "*") ||
          (exists !== undefined && absent !== undefined)) return invalid(reply);
      value = body.value;
    }
    try {
      const result = value === undefined
        ? await configured.remove(projectId, name)
        : await configured.set(projectId, name, value, exists ? "replace" : absent ? "create" : undefined);
      if (result === "invalid") return invalid(reply);
      if (result === "changed") return reply.code(412).send({ error: "Project environment variable changed" });
      if (result === "conflict") return reply.code(409).send({ error: "Project environment changed. Retry the update." });
      await store.createAuditEvent({
        action: "project_setting_update", source: "console", projectId,
        actor: actorIdentityFromOAuth(user, gitlabUrl), result: "updated",
        detail: updating ? "project_environment_set" : "project_environment_remove",
      }).catch(() => undefined);
      return reply.code(204).send();
    } catch { return unavailable(reply); }
  }

  fastify.put(PATH + "/:name", { ...privateRoute, bodyLimit: 32 * 1024 }, write);
  fastify.delete(PATH + "/:name", privateRoute, write);
}
