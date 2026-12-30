// Console token usage dashboard, scoped to the projects the requesting user can
// read. Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import { getTokenUsageDashboard, getTokenUsageRange, parseShanghaiUsageRange, taskDurationMs } from "../token-usage-dashboard.ts";
import { modelRequestSummary, usageTaskRef } from "../model-request.ts";
import { taskExecutionEvidence } from "../task-execution-evidence.ts";
import { taskAuthSource } from "../auth-sources.ts";
import type { FastifyInstance } from "fastify";
import type { TaskStore } from "../store.ts";
import { hasWriteScope, oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { DEVELOPER_ACCESS, REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";
import { sessionOpeningRef } from "./task-session.ts";

export interface TokenUsageRouteDeps {
  store: TaskStore;
  userAuth: Pick<GitLabUserAuth, "enabled">;
  filterByProjectAccess: RouteAccess["filterByProjectAccess"];
}

export function registerTokenUsageRoute(fastify: FastifyInstance, { store, userAuth, filterByProjectAccess }: TokenUsageRouteDeps): void {
  fastify.get("/api/token-usage/tasks/:taskRef", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const { taskRef } = request.params as { taskRef: string };
    const { taskId } = request.query as { taskId?: unknown };
    const candidate = typeof taskId === "string" && /^[a-f0-9]{64}$/.test(taskRef) && await store.getTask(taskId);
    const matches = candidate && !candidate.privateReviewQuestion && usageTaskRef(candidate) === taskRef ? [candidate] : [];
    const [task] = await filterByProjectAccess(request, matches, item => item.project.id, REPORTER_ACCESS);
    if (!task) return reply.code(404).send({ error: "Task not found" });
    const events = await store.listAuditEvents({
      taskId: task.id, projectId: task.project.id, actions: ["model_request", "model_dispatch", "execution_receipt", "execution_failure"],
    });
    const execution = taskExecutionEvidence(task, events);
    const { requests, retryCount, expiredAuthorizationCount } = modelRequestSummary(task, events);
    // Task billing does not identify a terminal owner. Only show the caller's
    // own retained opening under the task detail terminal access gate.
    const user = oauthUserFromRequest(request);
    const session = user && hasWriteScope(user) ? await store.getSession(task.id) : undefined;
    const ownSession = session && user && session.gitlabUserId === user.id &&
      (await filterByProjectAccess(request, [task], item => item.project.id, DEVELOPER_ACCESS)).length > 0 ? session : undefined;
    return {
      taskRef, status: task.status, durationMs: taskDurationMs(task) ?? null,
      authorizationSource: taskAuthSource(task)?.source ?? null,
      sessionStatus: ownSession?.status ?? null,
      sessionRef: ownSession ? sessionOpeningRef(ownSession) : null,
      backend: execution.backend, failureStage: execution.failure?.stage ?? null,
      // A cancelled queue slot is independent of the runner's observed exit.
      resources: { queueSlotHeld: task.status === "RUNNING", runnerReceipt: execution.runId ? "observed" : "unconfirmed" },
      scope: "retained_codex_responses_receipts",
      requestCount: requests.length || null, retryCount, expiredAuthorizationCount, requests,
    };
  });

  // Dashboard data is scoped to projects the requesting user can read.
  // Access checks use the event's immutable GitLab project ID (paths can be
  // reused after rename/transfer/delete); legacy events without a projectId
  // are hidden whenever OAuth filtering is active.
  fastify.get("/api/token-usage", async (request, reply) => {
    const query = request.query as { topTasks?: string; projectId?: string; from?: string; to?: string; download?: string };
    const projectId = query.projectId === undefined ? undefined : Number(query.projectId);
    if (projectId !== undefined && (!Number.isInteger(projectId) || projectId < 1 || projectId > 2_147_483_647)) {
      return reply.code(400).send({ error: "invalid project" });
    }
    const range = parseShanghaiUsageRange(query.from, query.to);
    if ((query.from !== undefined || query.to !== undefined) && !range) {
      return reply.code(400).send({ error: "invalid date range" });
    }
    const rawLimit = query.topTasks;
    const parsedLimit = rawLimit === undefined ? undefined : Number(rawLimit);
    const visibleTasks = await filterByProjectAccess(
      request,
      (await store.listTasks()).filter(task => !task.privateReviewQuestion && (projectId === undefined || task.project.id === projectId)),
      (task) => task.project.id,
      REPORTER_ACCESS,
    );
    const usageStore: Parameters<typeof getTokenUsageDashboard>[0] = {
      listTokenUsageEvents: async (startAt, endAt) => {
        const events = await store.listTokenUsageEvents(startAt, endAt, { projectId });
        if (!userAuth.enabled) return events;
        const visible = await filterByProjectAccess(
          request,
          events.filter((event) => event.projectId !== undefined),
          (event) => event.projectId!,
          REPORTER_ACCESS,
        );
        // The durable ledger outlives both tasks and accounts. Never recover an
        // identity by matching a historical (possibly reused) username.
        const tasks = new Map(visibleTasks.map(task => [task.id, task]));
        const actorIds = new Map<string, number>();
        for (const event of visible) {
          const task = tasks.get(event.taskId);
          const id = task?.triggerActor?.gitlabUserId;
          if (task && task.project.id === event.projectId && id !== undefined) actorIds.set(task.id, id);
        }
        const names = actorIds.size ? await store.listUsageActorNames([...new Set(actorIds.values())]) : new Map<number, string>();
        return visible.map(event => {
          const id = actorIds.get(event.taskId);
          return { ...event, triggerActorUsername: id === undefined ? undefined : names.get(id) };
        });
      },
      listTasks: async () => visibleTasks,
      // Only ids of view tasks the filtered list already let through reach this.
      listReviewViewOpenStates: (ids) => store.listReviewViewOpenStates(ids),
      listDeferredReviewViews: (filter) => store.listDeferredReviewViews({ ...filter, projectId }),
    };
    const options = {
      // An unparseable ?topTasks falls back to the default rather than 400 —
      // this is a dashboard read, not a command.
      ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? { topTaskLimit: parsedLimit }
        : {}),
    };
    reply.header("Cache-Control", "private, no-store");
    if (query.download === "json") reply.header("Content-Disposition", 'attachment; filename="token-usage.json"');
    return range ? getTokenUsageRange(usageStore, range, options) : getTokenUsageDashboard(usageStore, new Date(), options);
  });
}
