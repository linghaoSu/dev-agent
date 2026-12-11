import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { isNonZeroAxUuid } from "@ci-agent/runner/src/ax/client.ts";
import { increaseWorkerPoolReplicas, WorkerPoolScaleError, type KubernetesScaleTransport } from "../runtime/ax/worker-pool-scale.ts";
import type { WorkerPoolRef } from "../runtime/ax/worker-pool-snapshot.ts";
import type { RouteAccess } from "./route-access.ts";

export interface WorkerPoolScaleAuthorizer {
  maxReplicas: ReadonlyMap<string, number>;
  transport: KubernetesScaleTransport;
}

type ScaleAuditScope = WorkerPoolRef & { operationId: string; poolUid: string; currentReplicas: number; targetReplicas: number };
export type RecordWorkerPoolScale = (request: FastifyRequest, scope: ScaleAuditScope,
  result: "requested" | "accepted" | "conflict" | "unconfirmed") => Promise<void>;

const changeRequest = z.object({ poolUid: z.string().refine(isNonZeroAxUuid),
  scaleResourceVersion: z.string().min(1).max(256).regex(/^[\x21-\x7e]+$/), targetReplicas: z.number().int().nonnegative() }).strict();

export function registerAxWorkerPoolScaleRoute(fastify: FastifyInstance, access: Pick<RouteAccess, "isSystemManager">,
  audit: RecordWorkerPoolScale, operator?: WorkerPoolScaleAuthorizer): void {
  fastify.put<{ Params: WorkerPoolRef }>("/api/system/ax/worker-pools/:namespace/:name/scale", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!access.isSystemManager(request)) return reply.code(403).send({ code: "forbidden" });
    const pool = request.params;
    const maxReplicas = operator?.maxReplicas.get(`${pool.namespace}/${pool.name}`);
    if (!operator || maxReplicas === undefined) return reply.code(404).send({ code: "AX_WORKER_POOL_SCALE_UNAVAILABLE" });
    const change = changeRequest.safeParse(request.body);
    if (!change.success) return reply.code(400).send({ code: "AX_WORKER_POOL_SCALE_INVALID" });
    const operationId = randomUUID();
    let recorded: ScaleAuditScope | undefined;
    const finish = async (result: "accepted" | "conflict" | "unconfirmed") => {
      if (recorded) await audit(request, recorded, result).catch(() => request.log.warn({ operationId }, "AX WorkerPool scale audit result was not recorded"));
    };
    try {
      const result = await increaseWorkerPoolReplicas({ pool, maxReplicas, change: change.data, transport: operator.transport,
        signal: AbortSignal.timeout(10_000), recordIntent: async currentReplicas => {
          const scope = { ...pool, operationId, poolUid: change.data.poolUid, targetReplicas: change.data.targetReplicas, currentReplicas };
          await audit(request, scope, "requested");
          recorded = scope;
        } });
      if (result.state === "accepted") {
        await finish("accepted");
        return reply.code(202).send({ ...result, operationId });
      }
      return reply.code(200).send(result);
    } catch (error) {
      await finish(error instanceof WorkerPoolScaleError && error.code === "AX_WORKER_POOL_CHANGED" ? "conflict" : "unconfirmed");
      if (error instanceof WorkerPoolScaleError) {
        if (error.code === "AX_WORKER_POOL_CHANGED" || error.code === "AX_WORKER_POOL_SHRINK_UNAVAILABLE") {
          return reply.code(409).send({ code: error.code, ...(recorded ? { operationId } : {}) });
        }
        if (error.code === "AX_WORKER_POOL_SCALE_LIMIT") return reply.code(400).send({ code: error.code });
      }
      return reply.code(503).send({ code: "AX_WORKER_POOL_SCALE_UNCONFIRMED", ...(recorded ? { operationId } : {}) });
    }
  });
}
