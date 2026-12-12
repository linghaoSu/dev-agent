import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { substrateActorVerifier } from "./review-intake.ts";
import { substrateRunId } from "./review-receipt.ts";
import { VIEW_DIFF_AUDIENCE, VIEW_DIFF_BODY_MAX_BYTES } from "./view-diff-contract.ts";
import type { SubstrateViewDiffReceipts } from "./view-diff-receipt.ts";

export function registerSubstrateViewDiffIntake(
  app: FastifyInstance, receipts: Pick<SubstrateViewDiffReceipts, "input" | "record">, issuer: string,
  verify = substrateActorVerifier(issuer, undefined, VIEW_DIFF_AUDIENCE),
): void {
  function authenticate(request: FastifyRequest, reply: FastifyReply) {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
    return token ? verify(token, reply.raw) : undefined;
  }
  void app.register(async route => {
    route.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 503;
      return reply.code(status).send({ error: "Substrate view diff request failed" });
    });
    route.get("/internal/substrate/view-diff/input", async (request, reply) => {
      const actor = await authenticate(request, reply);
      if (!actor) return reply.code(401).send();
      const input = await receipts.input(actor);
      return input ? reply.header("cache-control", "no-store").send(input) : reply.code(404).send();
    });
    route.put<{ Params: { runId: string } }>("/internal/substrate/view-diff/:runId/result",
      { bodyLimit: VIEW_DIFF_BODY_MAX_BYTES }, async (request, reply) => {
        const actor = await authenticate(request, reply);
        if (!actor) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const result = await receipts.record(actor, runId.data, request.body);
        return reply.code(result === "accepted" ? 204 : result === "conflict" ? 409 : result === "invalid" ? 400 : 404).send();
      });
  });
}
