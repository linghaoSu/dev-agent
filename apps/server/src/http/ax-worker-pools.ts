import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { readAxWorkerPoolSnapshot, type WorkerPoolSnapshotSource } from "../runtime/ax/worker-pool-snapshot.ts";
import { findAxWorkerTaskLinks } from "../runtime/ax/worker-pool-task-links.ts";
import { REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";
import type { AxControlledBackendStopAdapter } from "../runtime/ax/task/ax-controlled-backend-stop.ts";

type LinkInputs = Parameters<typeof findAxWorkerTaskLinks>[0];
export type AxWorkerPoolOperator = Omit<WorkerPoolSnapshotSource, "findTasks"> & Pick<LinkInputs, "db" | "client"> & {
  controlledStopPools?: ReadonlySet<string>;
  runningControlledStopPools?: ReadonlySet<string>;
  controlledStop?: { db: PrismaClient; adapter: AxControlledBackendStopAdapter };
};

export function registerAxWorkerPoolRoutes(fastify: FastifyInstance, access: Pick<RouteAccess, "isSystemManager" | "hasProjectAccess">,
  operator?: AxWorkerPoolOperator): void {
  fastify.get("/api/system/ax/worker-pools", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!access.isSystemManager(request)) return reply.code(403).send({ code: "forbidden" });
    if (operator) {
      try {
        return await readAxWorkerPoolSnapshot({ ...operator, findTasks: (assignments, signal) => findAxWorkerTaskLinks({
          db: operator.db, client: operator.client, assignments, signal,
          canReadProject: projectId => access.hasProjectAccess(request, projectId, REPORTER_ACCESS),
        }) });
      } catch {
        // Operator transport errors can include infrastructure details. Return only the stable status.
      }
    }
    return reply.code(503).send({ code: "AX_WORKER_POOLS_UNAVAILABLE", error: "AX WorkerPool snapshot unavailable" });
  });
}
