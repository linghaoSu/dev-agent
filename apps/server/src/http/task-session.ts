// Console task session routes: open / close an AX OAuth session, the CLI attach
// token, the session terminal websocket, and the terminal page with its xterm
// assets. Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyReply } from "fastify";
// The `{ websocket: true }` route option and its socket handler come from this plugin's type augmentation.
import type {} from "@fastify/websocket";
import { openAxTaskSession } from "./ax-session-open.ts";
import { mergeRequestSessionRoute, openDockerSessionFromTask } from "./docker-session-open.ts";
import { savedRunnerRoute } from "../runner-route.ts";
import type { ServerAppDependencies } from "../app.ts";
import { type TaskStore, SessionActionError } from "../store.ts";
import { XTERM_CSS_PATH, XTERM_JS_PATH, renderTerminalLinkErrorPage, renderTerminalPage, validateTerminalSessionLink } from "./operator-auth.ts";
import { oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { DEVELOPER_ACCESS, type RouteAccess } from "./route-access.ts";
import { sessionAttachToken } from "./request-guards.ts";

export interface TaskSessionRouteDeps {
  config: ServerAppDependencies["config"];
  launchGate: ServerAppDependencies["launchGate"];
  skillResolver: ServerAppDependencies["skillResolver"];
  store: ServerAppDependencies["store"];
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticateUserId" | "hasProjectAccess">;
  sessions: NonNullable<ServerAppDependencies["sessions"]>;
  gitlabUserClientFactory: NonNullable<ServerAppDependencies["gitlabUserClientFactory"]>;
  taskForUser: RouteAccess["taskForUser"];
  dockerLiveQuestionWorker?: boolean;
}

export function registerTaskSessionRoutes(fastify: FastifyInstance, {
  config, store, userAuth, sessions, gitlabUserClientFactory, launchGate, skillResolver, taskForUser, dockerLiveQuestionWorker,
}: TaskSessionRouteDeps): void {
  const sessionSummary = (session: NonNullable<Awaited<ReturnType<TaskStore["getSession"]>>>) => ({
    id: session.id, status: session.status, expiresAt: session.expiresAt, gitlabUsername: session.gitlabUsername,
  });
  const sessionActionFailure = (reply: FastifyReply, error: unknown) => error instanceof SessionActionError
    ? reply.code(error.statusCode).send({ error: error.message, reason: error.reason })
    : reply.code(503).send({ error: "Session operation is unavailable", reason: "session_unavailable" });

  fastify.post("/api/tasks/:taskId/session/open", async (request, reply) => {
    if (!userAuth.enabled) return reply.code(503).send({ error: "GitLab OAuth Sessions are required", reason: "oauth_ax_required" });
    const user = oauthUserFromRequest(request);
    if (!user) return reply.code(401).send({ error: "GitLab authentication required" });
    if (request.body !== undefined && (!request.body || typeof request.body !== "object" || Array.isArray(request.body) || Object.keys(request.body).length)) {
      return reply.code(400).send({ error: "Session open accepts an empty body", reason: "invalid_request" });
    }
    const taskId = (request.params as { taskId: string }).taskId;
    const task = await taskForUser(request, reply, taskId, DEVELOPER_ACCESS);
    if (!task) return reply;
    try {
      if (task.mergeRequest && savedRunnerRoute(task) !== "ax") {
        const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
        if (mergeRequestSessionRoute(config, task.project, lifecycle) === "docker") {
          const opened = await openDockerSessionFromTask({ config, store, sessions, gitlabUserClientFactory, launchGate, skillResolver },
            task, task.mergeRequest, user, lifecycle);
          return { taskId: opened.taskId, session: sessionSummary(opened.current) };
        }
      }
      if (!sessions.axSessionsAvailable()) throw new SessionActionError("oauth_ax_required", 503, "AX OAuth Sessions are required");
      const { current } = await openAxTaskSession({ store, sessions, gitlabUserClientFactory }, task, user);
      return { session: sessionSummary(current) };
    } catch (error) {
      return sessionActionFailure(reply, error);
    }
  });

  fastify.post("/api/tasks/:taskId/session/close", async (request, reply) => {
    if (!userAuth.enabled || !sessions.axSessionsAvailable()) return reply.code(503).send({ error: "AX OAuth Sessions are required", reason: "oauth_ax_required" });
    const user = oauthUserFromRequest(request);
    if (!user) return reply.code(401).send({ error: "GitLab authentication required" });
    const body = request.body as { sessionId?: unknown } | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
        typeof body.sessionId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(body.sessionId)) {
      return reply.code(400).send({ error: "An observed sessionId is required", reason: "invalid_request" });
    }
    const taskId = (request.params as { taskId: string }).taskId;
    if (!(await taskForUser(request, reply, taskId, DEVELOPER_ACCESS))) return reply;
    try {
      await sessions.closeForUser(taskId, body.sessionId, user);
      const current = await store.getSession(taskId);
      if (!current || current.id !== body.sessionId) throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
      return { session: sessionSummary(current) };
    } catch (error) {
      if (!(error instanceof SessionActionError)) {
        const current = await store.getSession(taskId).catch(() => undefined);
        if (current?.id === body.sessionId && current.gitlabUserId === user.id && current.status === "CLOSED" &&
            await store.hasAxSessionRuntime(taskId, current.id).catch(() => false)) {
          return reply.code(409).send({
            error: "Session is closed; AX cleanup is pending confirmation", reason: "cleanup_pending",
          });
        }
      }
      return sessionActionFailure(reply, error);
    }
  });

  fastify.post("/api/tasks/:taskId/session/token", async (request, reply) => {
    const taskId = (request.params as { taskId: string }).taskId;
    if (!(await taskForUser(request, reply, taskId, DEVELOPER_ACCESS))) return reply;
    const user = oauthUserFromRequest(request);
    if (!user) return reply.code(401).send({ error: "GitLab authentication required" });
    const details = await sessions.createCliToken(taskId, user);
    return details ? reply.send(details) : reply.code(403).send({ error: "Session belongs to another GitLab user" });
  });

  fastify.get("/api/tasks/:taskId/session", { websocket: true }, (socket, request) => {
    const taskId = (request.params as { taskId: string }).taskId;
    // CLI clients send the one-time attach token as `Authorization: Bearer`;
    // browser links and older clients still use `?token=`. Both at once must
    // agree, so a request cannot pair one credential for preValidation with
    // another for attach.
    const attachToken = sessionAttachToken(request);
    if (attachToken.conflict) {
      socket.close(4400, "Conflicting session tokens");
      return;
    }
    const query = { token: attachToken.token };
    // handleProtocols confirms only a supported subprotocol; none keeps the
    // legacy raw stream.
    const protocol = socket.protocol;
    const options = protocol === "ci-agent-terminal.v1" || protocol === "ci-agent-terminal.v2"
      ? { terminalProtocol: protocol, ...((request.query as { terminalResize?: unknown }).terminalResize === "1" ? { terminalResize: true } : {}) } : undefined;
    void (async () => {
      const task = await store.getTask(taskId);
      if (task?.privateReviewQuestion) return socket.close(4404, "No active session");
      if (!userAuth.enabled) return options ? sessions.attach(taskId, query.token ?? "", socket, options)
        : sessions.attach(taskId, query.token ?? "", socket);
      let user = oauthUserFromRequest(request);
      const allowFixedFallback = Boolean(user && !query.token);
      if (!user && query.token) {
        const userId = await sessions.consumeCliToken(taskId, query.token);
        if (userId) user = await userAuth.authenticateUserId(userId);
      }
      if (!user) return socket.close(4401, "GitLab authentication required");
      if (!task || !(await userAuth.hasProjectAccess(user, task.project.id, DEVELOPER_ACCESS))) {
        return socket.close(4404, "No active session");
      }
      return options ? sessions.attach(taskId, user, socket, { ...options,
        ...(allowFixedFallback ? { allowFixedFallback } : {}),
        ...(allowFixedFallback && dockerLiveQuestionWorker ? { advertiseDockerTurnConfirmation: true } : {}) })
        : sessions.attach(taskId, user, socket);
    })().catch(() => socket.close(1011, "Session attach failed"));
  });

  fastify.get("/api/assets/xterm.js", async (_request, reply) =>
    reply
      .type("application/javascript; charset=utf-8")
      .send(await readFile(XTERM_JS_PATH, "utf8"))
  );

  fastify.get("/api/assets/xterm.css", async (_request, reply) =>
    reply
      .type("text/css; charset=utf-8")
      .send(await readFile(XTERM_CSS_PATH, "utf8"))
  );

  fastify.get("/web/tasks/:taskId/terminal", async (request, reply) => {
    const taskId = (request.params as { taskId: string }).taskId;
    const task = userAuth.enabled ? await taskForUser(request, reply, taskId, DEVELOPER_ACCESS) : undefined;
    if (userAuth.enabled && !task) return reply;
    const token = (request.query as { token?: string }).token ?? "";
    const linkError = userAuth.enabled ? undefined : await validateTerminalSessionLink(store, taskId, token);
    if (linkError) {
      return reply
        .code(linkError.statusCode)
        .type("text/html")
        .send(renderTerminalLinkErrorPage(linkError.title, linkError.message));
    }
    const geometry = task ? await sessions.webTerminalGeometry(task, oauthUserFromRequest(request)?.id) : undefined;
    return reply
      .header("Cache-Control", "no-store")
      .type("text/html")
      .send(renderTerminalPage(taskId, token, geometry));
  });
}
