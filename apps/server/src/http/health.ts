import type { FastifyInstance } from "fastify";

/** `GET /healthz`：进程存活探针，不鉴权、不读存储。原是 app.ts 里唯一的内联路由（consolidation-plan-2026-11「阶段一零散退出项」S1）。 */
export function registerHealthRoute(fastify: FastifyInstance): void {
  fastify.get("/healthz", async () => ({ ok: true }));
}
