import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { REVIEW_INDEX_AUDIENCE, REVIEW_INDEX_MAX_RESULT_BYTES } from "@ci-agent/shared";
import type { SubstrateReviewIndexReceipts } from "./review-index-receipt.ts";
import { substrateActorVerifier } from "./review-intake.ts";

export function registerSubstrateReviewIndexIntake(
  app: FastifyInstance,
  receipts: Pick<SubstrateReviewIndexReceipts, "input" | "recordResult">,
  issuer: string,
  verify = substrateActorVerifier(issuer, undefined, REVIEW_INDEX_AUDIENCE),
): void {
  function authenticate(request: FastifyRequest, reply: FastifyReply) {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
    return token ? verify(token, reply.raw) : undefined;
  }
  void app.register(async route => {
    route.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 503;
      return reply.code(status).send({ error: "Substrate review index request failed" });
    });
    route.get("/internal/substrate/review-index/input", async (request, reply) => {
      const actor = await authenticate(request, reply);
      if (!actor) return reply.code(401).send();
      const input = await receipts.input(actor);
      return input ? reply.header("cache-control", "no-store").send(input) : reply.code(404).send();
    });
    route.put<{ Params: { runId: string } }>("/internal/substrate/review-index/:runId/result",
      { bodyLimit: REVIEW_INDEX_MAX_RESULT_BYTES }, async (request, reply) => {
        const actor = await authenticate(request, reply);
        if (!actor) return reply.code(401).send();
        const { runId } = request.params;
        if (!/^review-index-[a-f0-9]{40}$/.test(runId)) return reply.code(404).send();
        const result = await receipts.recordResult(actor, runId, request.body);
        return reply.code(({ accepted: 204, conflict: 409, missing: 404, invalid: 400 })[result]).send();
      });
  });
}
