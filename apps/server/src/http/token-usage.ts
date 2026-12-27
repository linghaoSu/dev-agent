// Console token usage dashboard, scoped to the projects the requesting user can
// read. Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import { getTokenUsageDashboard, getTokenUsageRange, parseShanghaiUsageRange } from "../token-usage-dashboard.ts";
import type { FastifyInstance } from "fastify";
import type { TaskStore } from "../store.ts";
import type { GitLabUserAuth } from "./gitlab-user-auth.ts";
import { REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";

export interface TokenUsageRouteDeps {
  store: TaskStore;
  userAuth: Pick<GitLabUserAuth, "enabled">;
  filterByProjectAccess: RouteAccess["filterByProjectAccess"];
}

export function registerTokenUsageRoute(fastify: FastifyInstance, { store, userAuth, filterByProjectAccess }: TokenUsageRouteDeps): void {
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
