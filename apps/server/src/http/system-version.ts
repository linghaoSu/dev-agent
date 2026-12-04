import type { FastifyInstance, FastifyRequest } from "fastify";

import type { SystemVersionInfo } from "../system-version.ts";

/**
 * `GET /api/system/version-info` — 系统设置 · 版本信息 (consolidation-plan-2026-11 exception,
 * 内核 · 设置). Read-only, and for the same allowlist as every other deployment-level block
 * (`AGENT_AUTH_MANAGER_USERS` + write scope): image references and host image IDs are more
 * than an ordinary console user needs to see.
 */
export function registerSystemVersionRoutes(
  fastify: FastifyInstance,
  deps: { isManager: (request: FastifyRequest) => boolean; read: () => Promise<SystemVersionInfo> },
): void {
  fastify.get("/api/system/version-info", async (request, reply) => {
    if (!deps.isManager(request)) {
      return reply.code(403).send({ error: "需要凭证管理员权限", code: "forbidden" });
    }
    return reply.header("cache-control", "no-store").send(await deps.read());
  });
}
