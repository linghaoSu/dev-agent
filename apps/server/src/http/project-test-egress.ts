import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from "fastify";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AppConfig } from "../config.ts";
import { parseTestEgressOrigins, readProjectTestEgress, type ProjectTestEgressDb } from "../project-test-egress.ts";
import { testEgressDecision, type TestEgressRequests } from "../runtime/substrate/test-egress-requests.ts";
import { REPORTER_ACCESS } from "./route-access.ts";
import { MAINTAINER_ACCESS } from "./gitlab-project-connect.ts";
import { oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";

interface Dependencies {
  db?: ProjectTestEgressDb;
  requests?: TestEgressRequests;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel">;
  config: Pick<AppConfig, "gitlabUrl" | "publicBaseUrl">;
  isSystemManager(request: FastifyRequest): boolean;
  reservedHosts?: readonly string[];
  cidrs?: readonly string[];
  ipProjectId?: number;
}
const path = "/api/projects/:projectId/test-egress-origins";
const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: "Project test egress unavailable" });
const invalid = (reply: FastifyReply) => reply.code(400).send({ error: "Invalid project test egress request" });
const options: RouteShorthandOptions = {
  logLevel: "silent",
  bodyLimit: 8192,
  errorHandler(error, _request, reply) {
    reply.header("cache-control", "no-store");
    return error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? invalid(reply) : unavailable(reply);
  },
};

// A platform restriction may have invalidated more than one stored address.
// Bypass admission only for an exact, ordered deletion. The database still
// compares the entire expected list under the project key before committing.
function reducedList(next: unknown, expected: readonly string[]): string[] | undefined {
  if (!Array.isArray(next) || next.length >= expected.length) return;
  let cursor = 0;
  for (const item of expected) if (item === next[cursor]) cursor++;
  return cursor === next.length ? next : undefined;
}

export function registerProjectTestEgressRoutes(fastify: FastifyInstance, deps: Dependencies): void {
  const { db, config, userAuth } = deps;
  const reserved = [config.gitlabUrl, config.publicBaseUrl].flatMap((url) => URL.parse(url)?.hostname ?? []);
  reserved.push(...deps.reservedHosts ?? []);

  async function handle(request: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    const user = userAuth.enabled ? oauthUserFromRequest(request) : undefined;
    if (!user) return reply.code(401).send({ error: "GitLab authentication required" });
    const { projectId: raw, taskId, requestId } = request.params as { projectId: string; taskId?: string; requestId?: string };
    const projectId = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || projectId > 2_147_483_647) return invalid(reply);
    const level = await userAuth.projectAccessLevel(user, projectId).catch(() => "unavailable" as const);
    if (level === "unavailable" || !db) return unavailable(reply);
    const canWrite = level >= MAINTAINER_ACCESS && deps.isSystemManager(request);
    if (taskId && deps.requests) {
      if (level < REPORTER_ACCESS) return reply.code(403).send({ error: "Insufficient project access" });
      const actor = { projectId, taskId, userId: user.id, canWriteProject: canWrite };
      if (request.method !== "POST") return reply.send({ requests: await deps.requests.list(actor) });
      const body = testEgressDecision.safeParse(request.body);
      if (!requestId || !body.success) return invalid(reply);
      const result = await deps.requests.decide(actor, requestId, body.data.decision);
      return typeof result === "number" ? reply.code(result).send() : reply.send(result);
    }
    if (level < MAINTAINER_ACCESS || (request.method === "PUT" && !canWrite)) {
      return reply.code(403).send({ error: "Insufficient project test egress access" });
    }
    if (request.method !== "PUT") return reply.send({ origins: await readProjectTestEgress(db, projectId), canWrite });

    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Object.keys(body).length !== 2) return invalid(reply);
    // Compare against the stored list verbatim so newly reserved destinations can still be removed.
    const expected = body.expectedOrigins;
    if (!Array.isArray(expected) || expected.length > 8 ||
        expected.some((item) => typeof item !== "string" || item.length > 268)) return invalid(reply);
    const origins = reducedList(body.origins, expected) ??
      parseTestEgressOrigins(body.origins, reserved, projectId === deps.ipProjectId ? deps.cidrs : []);
    if (!origins) return invalid(reply);
    const saved = await db.$transaction(async (tx) => {
      const where = { projectId, origins: { equals: expected } };
      if (expected.length) {
        const result = origins.length
          ? await tx.projectTestEgress.updateMany({ where, data: { origins } })
          : await tx.projectTestEgress.deleteMany({ where });
        if (!result.count) return false;
      } else if (origins.length) {
        const result = await tx.projectTestEgress.createMany({ data: [{ projectId, origins }], skipDuplicates: true });
        if (!result.count) return false;
      } else {
        return !(await tx.projectTestEgress.findUnique({ where: { projectId } }));
      }
      await tx.auditEvent.create({ data: {
        projectId, actorJson: { ...actorIdentityFromOAuth(user, config.gitlabUrl) },
        action: "project_setting_update", source: "console", result: "updated",
        detail: origins.length ? "project_test_egress_set" : "project_test_egress_clear",
      } });
      return true;
    });
    if (!saved) return reply.code(409).send({ error: "Project test egress changed. Reload before editing." });
    return reply.send({ origins, canWrite });
  }
  fastify.get(path, options, handle);
  fastify.put(path, options, handle);
  if (deps.requests) {
    const requests = "/api/projects/:projectId/tasks/:taskId/test-egress-requests";
    fastify.get(requests, options, handle);
    fastify.post(requests + "/:requestId/decision", options, handle);
  }
}
