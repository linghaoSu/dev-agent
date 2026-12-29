import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from "fastify";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { toolCommit } from "../project-tool-images.ts";
import type { ProjectTools } from "../project-tools.ts";
import { MAINTAINER_ACCESS } from "./gitlab-project-connect.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";

const path = "/api/projects/:projectId/tool-environments";
const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: "Project tools unavailable" });
const invalid = (reply: FastifyReply) => reply.code(400).send({ error: "Invalid project tool configuration" });
const options: RouteShorthandOptions = {
  logLevel: "silent",
  bodyLimit: 2 * 1024 * 1024,
  errorHandler(error, _request, reply) {
    reply.header("cache-control", "no-store");
    return error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? invalid(reply) : unavailable(reply);
  },
};

export function registerProjectToolRoutes(fastify: FastifyInstance, { projectTools, userAuth, gitlabUrl }: {
  projectTools?: ProjectTools;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel">;
  gitlabUrl: string;
}) {
  async function handle(request: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    const user = userAuth.enabled ? oauthUserFromRequest(request) : undefined;
    if (!user) return reply.code(401).send({ error: "GitLab authentication required" });
    const raw = (request.params as { projectId: string }).projectId;
    const projectId = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || projectId > 2_147_483_647) return invalid(reply);
    const level = await userAuth.projectAccessLevel(user, projectId);
    if (level === "unavailable" || !projectTools) return unavailable(reply);
    const canWrite = hasWriteScope(user);
    if (level < MAINTAINER_ACCESS || (request.method === "PUT" && !canWrite)) {
      return reply.code(403).send({ error: "Project Maintainer access required" });
    }
    if (request.method === "PUT") {
      const result = await projectTools.save(projectId, request.body, actorIdentityFromOAuth(user, gitlabUrl));
      if (result === "invalid") return invalid(reply);
      if (result === "conflict") return reply.code(409).send({ error: "Project tools changed. Reload before editing." });
      return reply.send({ ...await projectTools.get(projectId), canWrite });
    }
    const { commitSha } = request.query as { commitSha?: string };
    if (commitSha !== undefined && !toolCommit.safeParse(commitSha).success) return invalid(reply);
    return reply.send({ ...await projectTools.get(projectId, commitSha), canWrite });
  }
  fastify.get(path, options, handle);
  fastify.put(path, options, handle);
}
