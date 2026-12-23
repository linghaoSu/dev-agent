import type { FastifyInstance } from "fastify";
import { workerPoolView, type NativeWorkers, type WorkerStopAction } from "../runtime/substrate/worker-pool.ts";
import { z } from "zod";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { oauthUserFromRequest } from "./gitlab-user-auth.ts";
import type { TaskStore } from "../store.ts";
import { DEVELOPER_ACCESS, REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";
import {
  substrateActorCapacityOverrideSchema,
  type SubstrateActorCapacityOverride,
} from "../runtime/substrate/actor-capacity.ts";

export interface SubstrateCapacityState {
  defaults: { cpuMillicores: number | null; memoryBytes: number | null };
  override: SubstrateActorCapacityOverride | null;
  effective: { cpuMillicores: number | null; memoryBytes: number | null };
}

export interface SubstrateCapacityControl {
  read(): Promise<SubstrateCapacityState>;
  write(override: SubstrateActorCapacityOverride | null, updatedByUserId?: number): Promise<SubstrateCapacityState>;
}

const capacityUpdateSchema = z.union([
  z.object({ reset: z.literal(true) }).strict(),
  substrateActorCapacityOverrideSchema.refine(
    value => value.cpuMillicores !== undefined || value.memoryBytes !== undefined,
    { message: "At least one resource field must be provided" },
  ),
]);

export function registerSubstrateWorkers(app: FastifyInstance, access: Pick<RouteAccess, "isSystemManager" | "hasProjectAccess">,
  workers: NativeWorkers | undefined, actions: {
    store: Pick<TaskStore, "closeSession" | "createAuditEvent">;
    cancel(taskId: string, claim: string): Promise<boolean>;
    gitlabUrl: string;
    capacity?: SubstrateCapacityControl;
  }) {
  app.get("/api/system/substrate/capacity", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!access.isSystemManager(request)) return reply.code(403).send({ code: "forbidden" });
    if (!actions.capacity) return { configured: false };
    try {
      return { configured: true, ...(await actions.capacity.read()) };
    } catch {
      return reply.code(503).send({ code: "SUBSTRATE_CAPACITY_UNAVAILABLE" });
    }
  });

  app.put("/api/system/substrate/capacity", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!access.isSystemManager(request)) return reply.code(403).send({ code: "forbidden" });
    const user = oauthUserFromRequest(request);
    if (!user) return reply.code(403).send({ code: "forbidden" });
    if (!actions.capacity) return reply.code(503).send({ code: "SUBSTRATE_CAPACITY_UNAVAILABLE" });
    const parsed = capacityUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "invalid_request" });
    const nextOverride = "reset" in parsed.data ? null : parsed.data;
    try {
      const state = await actions.capacity.write(nextOverride, user.id);
      await actions.store.createAuditEvent({
        actor: actorIdentityFromOAuth(user, actions.gitlabUrl),
        action: "system_setting_update",
        source: "console",
        projectId: 0,
        result: nextOverride ? "substrate_capacity_updated" : "substrate_capacity_reset",
      });
      return { configured: true, ...state };
    } catch {
      return reply.code(503).send({ code: "SUBSTRATE_CAPACITY_UNAVAILABLE" });
    }
  });
  app.post("/api/system/substrate/worker-pool/stop", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!access.isSystemManager(request)) return reply.code(403).send({ code: "forbidden" });
    const body = z.object({ stopKey: z.string().regex(/^[a-f0-9]{64}$/) }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ code: "invalid_request" });
    const user = oauthUserFromRequest(request);
    if (!user) return reply.code(403).send({ code: "forbidden" });
    if (!workers) return reply.code(503).send({ code: "SUBSTRATE_WORKERS_UNAVAILABLE" });
    let selected: WorkerStopAction | undefined;
    try {
      await workerPoolView(workers, id => access.hasProjectAccess(request, id, DEVELOPER_ACCESS),
        (key, action) => { if (key === body.data.stopKey) selected = action; });
    } catch { return reply.code(503).send({ code: "SUBSTRATE_WORKERS_UNAVAILABLE" }); }
    if (!selected) return reply.code(409).send({ code: "assignment_changed" });
    const { taskId, projectId, claim, session } = selected;
    const cancelled = session
      ? !!await actions.store.closeSession(taskId, session.id, session.userId, session.createdAt)
      : await actions.cancel(taskId, claim);
    await actions.store.createAuditEvent({ actor: actorIdentityFromOAuth(user, actions.gitlabUrl),
      action: "cancel", source: "console", taskId, projectId,
      result: cancelled ? (session ? "substrate_session_closed" : "substrate_task_cancelled") : "assignment_changed" });
    if (!cancelled) return reply.code(409).send({ code: "assignment_changed" });
    return reply.code(202).send({ taskId, cleanup: "pending" });
  });

  app.get("/api/system/substrate/worker-pool", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!access.isSystemManager(request)) return reply.code(403).send({ code: "forbidden" });
    if (!workers) return { configured: false };
    try {
      const snapshot = await workerPoolView(workers, id => access.hasProjectAccess(request, id, REPORTER_ACCESS));
      const writable = new Map<number, boolean>();
      for (const worker of snapshot.workers) {
        for (const row of worker.assignments) {
          if (!row.stopKey) continue;
          const id = row.task.projectId;
          if (!writable.has(id)) writable.set(id, await access.hasProjectAccess(request, id, DEVELOPER_ACCESS));
          if (!writable.get(id)) row.stopKey = undefined;
        }
      }
      return snapshot;
    } catch { /* Control errors may contain deployment details. */ }
    return reply.code(503).send({ code: "SUBSTRATE_WORKERS_UNAVAILABLE" });
  });
}
