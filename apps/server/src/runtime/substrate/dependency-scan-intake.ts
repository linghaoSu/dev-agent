import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DEPENDENCY_SCAN_AUDIENCE, GO_SCAN_RESULT_MAX_BYTES, SYMBOL_SCAN_INDEX_MAX_BYTES } from "@ci-agent/shared";
import { parseDependencyScanResult, type SubstrateDependencyScanReceipts } from "./dependency-scan-receipt.ts";
import { substrateActorVerifier } from "./review-intake.ts";
import { substrateRunId } from "./review-receipt.ts";

export function registerSubstrateDependencyScanIntake(
  app: FastifyInstance,
  receipts: Pick<SubstrateDependencyScanReceipts, "input" | "recordResult" | "recordIndex">,
  issuer: string,
  verify = substrateActorVerifier(issuer, undefined, DEPENDENCY_SCAN_AUDIENCE),
): void {
  function authenticate(request: FastifyRequest, reply: FastifyReply) {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
    return token ? verify(token, reply.raw) : undefined;
  }
  void app.register(async route => {
    route.addContentTypeParser("application/gzip", { parseAs: "buffer", bodyLimit: SYMBOL_SCAN_INDEX_MAX_BYTES },
      (_request, body, done) => done(null, body));
    route.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 503;
      return reply.code(status).send({ error: "Substrate dependency scan request failed" });
    });
    route.get("/internal/substrate/scans/input", async (request, reply) => {
      const actor = await authenticate(request, reply);
      if (!actor) return reply.code(401).send();
      const input = await receipts.input(actor);
      return input ? reply.header("cache-control", "no-store").send(input) : reply.code(404).send();
    });
    route.put<{ Params: { runId: string } }>(
      "/internal/substrate/scans/:runId/index", { bodyLimit: SYMBOL_SCAN_INDEX_MAX_BYTES }, async (request, reply) => {
        const actor = await authenticate(request, reply);
        if (!actor) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const targetSha = request.headers["x-dev-agent-target-sha"];
        if (typeof targetSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(targetSha)
          || !Buffer.isBuffer(request.body) || request.body[0] !== 0x1f || request.body[1] !== 0x8b) return reply.code(400).send();
        const result = await receipts.recordIndex(actor, runId.data, targetSha, request.body);
        return reply.code(result === "accepted" ? 204 : result === "conflict" ? 409 : 404).send();
      },
    );
    route.put<{ Params: { runId: string } }>("/internal/substrate/scans/:runId/result",
      { bodyLimit: GO_SCAN_RESULT_MAX_BYTES }, async (request, reply) => {
        const actor = await authenticate(request, reply);
        if (!actor) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const result = parseDependencyScanResult(request.body);
        if (!result) return reply.code(400).send();
        const disposition = await receipts.recordResult(actor, runId.data, result);
        return reply.code(disposition === "accepted" ? 204 : disposition === "conflict" ? 409 : 404).send();
      });
  });
}
