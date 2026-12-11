import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { isNonZeroAxUuid } from "@ci-agent/runner/src/ax/client.ts";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import type { AppConfig } from "../config.ts";
import { readControlledStopOperation, stopControlledWorkerAssignment, type OperatorStopPool } from "../runtime/ax/operator-controlled-stop.ts";
import type { AxControlledBackendStop } from "../runtime/ax/task/ax-controlled-backend-stop.ts";
import type { TaskStore } from "../store.ts";
import type { AxWorkerPoolOperator } from "./ax-worker-pools.ts";
import { oauthUserFromRequest } from "./gitlab-user-auth.ts";
import { DEVELOPER_ACCESS, type RouteAccess } from "./route-access.ts";

const base = "/api/system/ax/worker-pools/:namespace/:name/controlled-stop";
const id = z.string().refine(isNonZeroAxUuid);
const requestBody = z.object({ taskId: id, workerId: id, workerPodUid: id, actorId: id, executionId: z.string().min(1).max(128), operationId: id }).strict();
const receipt = (marker: AxControlledBackendStop) => ({
  operationId: marker.identity.operationId, state: marker.state === "ACKNOWLEDGED" ? "confirmed" : "pending",
});

export function registerControlledWorkerStopRoutes(fastify: FastifyInstance, access: Pick<RouteAccess, "isSystemManager" | "taskForUser">,
  store: TaskStore, config: AppConfig, operator?: AxWorkerPoolOperator, enqueueFollowUp?: (taskId: string) => Promise<void>): void {
  function authorized(request: FastifyRequest, reply: FastifyReply, pool: OperatorStopPool): boolean {
    reply.header("cache-control", "no-store");
    if (!access.isSystemManager(request)) reply.code(403).send({ code: "forbidden" });
    else if (!operator?.controlledStop || !operator.controlledStopPools?.has(`${pool.namespace}/${pool.name}`)) reply.code(404).send({ code: "AX_CONTROLLED_STOP_UNAVAILABLE" });
    return !reply.sent;
  }

  fastify.post<{ Params: OperatorStopPool }>(base, async (request, reply) => {
    const pool = request.params;
    if (!authorized(request, reply, pool) || !operator?.controlledStop) return reply;
    const parsed = requestBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "AX_CONTROLLED_STOP_INVALID" });
    const task = await access.taskForUser(request, reply, parsed.data.taskId, DEVELOPER_ACCESS);
    if (!task) return reply;
    const actor = oauthUserFromRequest(request);
    if (!actor) return reply.code(403).send({ code: "forbidden" });
    const audit = { actor: actorIdentityFromOAuth(actor, config.gitlabUrl), action: "ax_worker_controlled_stop", source: "console",
      taskId: task.id, projectId: task.project.id, mergeRequestIid: task.mergeRequest?.iid } as const;
    try {
      await store.createAuditEvent({ ...audit, result: "requested", detail: JSON.stringify({ ...pool, ...parsed.data }) });
      const outcome = await stopControlledWorkerAssignment({ ...operator, ...operator.controlledStop, store, config }, operator.substrate, pool, task, parsed.data, operator.runningControlledStopPools?.has(`${pool.namespace}/${pool.name}`));
      if (!outcome) return reply.code(409).send({ code: "AX_CONTROLLED_STOP_TARGET_CHANGED" });
      if (outcome.followUpTaskId) await enqueueFollowUp?.(outcome.followUpTaskId).catch(() => {
        // The follow-up remains PENDING for the ordinary process reconciliation.
        request.log.warn({ followUpTaskId: outcome.followUpTaskId }, "AX controlled stop follow-up could not be enqueued");
      });
      const result = receipt(outcome.marker);
      await store.createAuditEvent({ ...audit, result: result.state, detail: JSON.stringify({ ...pool, ...result }) }).catch(() => {
        request.log.warn({ operationId: result.operationId }, "AX controlled stop audit result could not be saved");
      });
      return reply.code(result.state === "confirmed" ? 200 : 202).send(result);
    } catch {
      return reply.code(503).send({ code: "AX_CONTROLLED_STOP_UNAVAILABLE" });
    }
  });

  fastify.get<{ Params: OperatorStopPool & { operationId: string }; Querystring: { taskId?: string } }>(`${base}/:operationId`, async (request, reply) => {
    const { namespace, name, operationId } = request.params;
    const pool = { namespace, name };
    if (!authorized(request, reply, pool) || !operator?.controlledStop) return reply;
    if (!isNonZeroAxUuid(request.query.taskId) || !isNonZeroAxUuid(operationId)) return reply.code(400).send({ code: "AX_CONTROLLED_STOP_INVALID" });
    const task = await access.taskForUser(request, reply, request.query.taskId, DEVELOPER_ACCESS);
    if (!task) return reply;
    try {
      const marker = await readControlledStopOperation(operator.controlledStop.db, task, pool);
      return marker?.identity.operationId === operationId ? receipt(marker) : reply.code(404).send({ code: "AX_CONTROLLED_STOP_NOT_FOUND" });
    } catch {
      return reply.code(503).send({ code: "AX_CONTROLLED_STOP_UNAVAILABLE" });
    }
  });
}
