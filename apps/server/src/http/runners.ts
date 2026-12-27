// The runner overview route for the settings page. Moved out of
// createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ServerAppDependencies } from "../app.ts";
import { getRunnerStatuses } from "../runner-status.ts";
import { REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";

export interface RunnerRouteDeps {
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  defaultAgentSelection: ServerAppDependencies["defaultAgentSelection"];
  filterByProjectAccess: RouteAccess["filterByProjectAccess"];
  nativeReviewEnabled: boolean;
  /** Whether the caller may change agent auth; a non-manager sees the overview read-only. */
  isAgentAuthManager(request: FastifyRequest): boolean;
}

export function registerRunnerRoutes(fastify: FastifyInstance, {
  config, store, defaultAgentSelection, filterByProjectAccess, isAgentAuthManager, nativeReviewEnabled,
}: RunnerRouteDeps): void {
  // Runner overview for the settings page. Deliberately exposes only
  // image/version/state and the default-agent selection — never any config.ts
  // secret.
  const runnerOverview = async (request: FastifyRequest) => getRunnerStatuses(
    config,
    await filterByProjectAccess(
      request,
      (await store.listTasks()).filter(task => !task.privateReviewQuestion),
      (task) => task.project.id,
      REPORTER_ACCESS,
    ),
    {
      defaultAgentSelection: defaultAgentSelection?.snapshot(),
      nativeReviewEnabled,
      readOnly: !defaultAgentSelection || !isAgentAuthManager(request),
    },
  );
  fastify.get("/api/runners", async (request) => runnerOverview(request));
}
