// Console token usage dashboard, scoped to the projects the requesting user can
// read. Moved out of createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import { getTokenUsageDashboard } from "../token-usage-dashboard.ts";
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
  fastify.get("/api/token-usage", async (request) => {
    const rawLimit = (request.query as { topTasks?: string }).topTasks;
    const parsedLimit = rawLimit === undefined ? undefined : Number(rawLimit);
    return getTokenUsageDashboard({
      listTokenUsageEvents: async (startAt, endAt) => {
        const events = await store.listTokenUsageEvents(startAt, endAt);
        const candidates = await store.listTasksByIds([...new Set(events.map(event => event.taskId))]);
        const privateTasks = new Set(candidates.filter(task => task.privateReviewQuestion).map(task => task.id));
        const visible = events.filter(event => !privateTasks.has(event.taskId));
        if (!userAuth.enabled) return visible;
        return filterByProjectAccess(
          request,
          visible.filter((event) => event.projectId !== undefined),
          (event) => event.projectId!,
          REPORTER_ACCESS,
        );
      },
      listTasks: async () => filterByProjectAccess(
        request,
        (await store.listTasks()).filter(task => !task.privateReviewQuestion),
        (task) => task.project.id,
        REPORTER_ACCESS,
      ),
      // Only ids of view tasks the filtered list already let through reach this.
      listReviewViewOpenStates: (ids) => store.listReviewViewOpenStates(ids),
      listDeferredReviewViews: (filter) => store.listDeferredReviewViews(filter),
    }, new Date(), {
      // An unparseable ?topTasks falls back to the default rather than 400 —
      // this is a dashboard read, not a command.
      ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? { topTaskLimit: parsedLimit }
        : {}),
    });
  });
}
