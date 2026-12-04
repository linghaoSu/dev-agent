// CLI pairing routes (watch and control pairings), the task control routes
// and the `ci-agent watch` log route, wired to the pairing services assembled in
// createServerApp. Moved out of createServerApp (app.ts)
// (consolidation-plan-2026-11 §5 1.1).
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { SecretRedactor, Task } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import { oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { registerCliWatchRoutes } from "./cli-watch.ts";
import { CliPairingError, CliPairingService, renderCliPairingApprovalPage } from "./cli-pairing.ts";
import { registerCliControlRoutes, type CliControlDependencies } from "./cli-control.ts";
import { REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";
import { isCliControlBearerRequest, isCliWatchBearerRequest } from "./request-guards.ts";

export interface CliRouteDeps {
  store: ServerAppDependencies["store"];
  userAuth: Pick<GitLabUserAuth, "enabled">;
  /** Present only when a controlled runtime is assembled; without it the control routes are not registered. */
  cliControl: ServerAppDependencies["cliControl"];
  operatorLogRedactor: SecretRedactor;
  taskForUser: RouteAccess["taskForUser"];
  /** Runs a pairing action, answering a CliPairingError with its status and anything else with 503. */
  cliAction(reply: FastifyReply, action: () => Promise<unknown>, unavailable?: string): Promise<unknown>;
  /** The watch / control pairing services; each throws a 503 CliPairingError when it is not configured. */
  requireCliPairing(): CliPairingService;
  requireCliControlPairing(): CliPairingService<"task:control">;
}

export function registerCliRoutes(fastify: FastifyInstance, {
  store, userAuth, cliControl, operatorLogRedactor, taskForUser, cliAction, requireCliPairing, requireCliControlPairing,
}: CliRouteDeps): void {
  const registerCliPairingRoutes = (base: string, service: () => CliPairingService<"task:watch" | "task:control">, unavailable?: string) => {
    fastify.post(base, { bodyLimit: 1024 }, async (request, reply) => {
      const body = request.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "taskId") || typeof body.taskId !== "string") {
        return reply.code(400).send({ error: "taskId is required" });
      }
      return cliAction(reply, () => service().create(body.taskId as string), unavailable);
    });
    fastify.post(`${base}/:pairingId/poll`, { bodyLimit: 1024 }, async (request, reply) => {
      const { pairingId } = request.params as { pairingId: string };
      return cliAction(reply, () => service().poll(pairingId, request.headers.authorization), unavailable);
    });
    fastify.get(`${base}/:pairingId`, async (request, reply) => cliAction(reply, async () => {
      const user = oauthUserFromRequest(request);
      if (!user) throw new CliPairingError(401, "GitLab authentication required");
      const { pairingId } = request.params as { pairingId: string };
      const approval = await service().beginApproval(pairingId, user);
      const nonce = randomBytes(16).toString("base64url");
      reply.header("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
      return reply.type("text/html; charset=utf-8").send(renderCliPairingApprovalPage(approval, nonce));
    }, unavailable));
    fastify.post(`${base}/:pairingId/approve`, { bodyLimit: 1024 }, async (request, reply) => {
      const body = request.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "csrfToken") || typeof body.csrfToken !== "string") {
        return reply.code(400).send({ error: "csrfToken is required" });
      }
      return cliAction(reply, async () => {
        const user = oauthUserFromRequest(request);
        if (!user) throw new CliPairingError(401, "GitLab authentication required");
        const { pairingId } = request.params as { pairingId: string };
        return service().approve(pairingId, body.csrfToken as string, user, request.headers.origin);
      }, unavailable);
    });
  };
  const CLI_CONTROL_UNAVAILABLE = "CLI control authorization unavailable";
  registerCliPairingRoutes("/api/cli/pairings", requireCliPairing);
  // Control pairing and the control routes exist only when a controlled
  // runtime is assembled (`cliControl`); ordinary deployments never register them.
  if (cliControl) {
    registerCliPairingRoutes("/api/cli/control-pairings", requireCliControlPairing, CLI_CONTROL_UNAVAILABLE);
    registerCliControlRoutes(fastify, {
      ...cliControl, getTask: taskId => store.getTask(taskId),
      authorizeControl: async (request, reply, taskId) => {
        // Cookie authorization and a watch grant cannot become task control.
        if (!isCliControlBearerRequest(request)) {
          reply.code(401).send({ error: "Task control authorization required" });
          return undefined;
        }
        // Only the exact-operation read route names an operation; its persisted
        // rejection stays readable after the original runtime has ended.
        const operationId = request.method === "GET" ? (request.params as { opId?: string }).opId : undefined;
        const result = await cliAction(reply, () => requireCliControlPairing().authenticateControl(taskId, request.headers.authorization, operationId), CLI_CONTROL_UNAVAILABLE);
        return reply.sent ? undefined : result as Awaited<ReturnType<CliControlDependencies["authorizeControl"]>>;
      },
    });
  }
  // Read-only incremental log page for `ci-agent watch`. Same redaction as
  // the task logs route (http/task-detail.ts). A browser session needs Reporter
  // on the task's project (open when OAuth is not configured); the CLI presents
  // a task:watch pairing grant.
  registerCliWatchRoutes(fastify, {
    store,
    redactor: operatorLogRedactor,
    authorizeWatch: async (request, reply, taskId) => {
      if (!userAuth.enabled || !isCliWatchBearerRequest(request)) {
        return taskForUser(request, reply, taskId, REPORTER_ACCESS);
      }
      const result = await cliAction(reply, () => requireCliPairing().authenticateWatch(taskId, request.headers.authorization));
      return reply.sent ? undefined : result as Task;
    },
  });
}
