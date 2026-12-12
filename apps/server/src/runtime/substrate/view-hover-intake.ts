import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { substrateActorVerifier } from "./review-intake.ts";
import { substrateRunId } from "./review-receipt.ts";
import { VIEW_HOVER_AUDIENCE, VIEW_HOVER_RESULT_MAX_BYTES } from "../../ports/review-view-hover.ts";
import type { SubstrateViewHoverReceipts } from "./view-hover-receipt.ts";

import type { SubstrateViewPrewarmReceipts } from "./view-prewarm-receipt.ts";

export function registerSubstrateViewHoverIntake(
  app: FastifyInstance, receipts: Pick<SubstrateViewHoverReceipts, "input" | "record">, issuer: string,
  verify = substrateActorVerifier(issuer, undefined, VIEW_HOVER_AUDIENCE),
  prewarm?: Pick<SubstrateViewPrewarmReceipts, "input" | "record">,
): void {
  function authenticate(request: FastifyRequest, reply: FastifyReply) {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
    return token ? verify(token, reply.raw) : undefined;
  }
  void app.register(async route => {
    route.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 503;
      return reply.code(status).send({ error: "Substrate view hover request failed" });
    });
    route.get("/internal/substrate/view-hover/input", async (request, reply) => {
      const actor = await authenticate(request, reply);
      if (!actor) return reply.code(401).send();
      const input = await receipts.input(actor) ?? await prewarm?.input(actor);
      return input ? reply.header("cache-control", "no-store").send(input) : reply.code(404).send();
    });
    route.put<{ Params: { runId: string } }>("/internal/substrate/view-hover/:runId/result",
      { bodyLimit: VIEW_HOVER_RESULT_MAX_BYTES }, async (request, reply) => {
        const actor = await authenticate(request, reply);
        if (!actor) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const warming = runId.data.startsWith("view-prewarm-");
        if (warming && Buffer.byteLength(JSON.stringify(request.body ?? null)) > 4096) return reply.code(413).send();
        const result = warming
          ? await prewarm?.record(actor, runId.data, request.body) ?? "missing"
          : await receipts.record(actor, runId.data, request.body);
        return reply.code(result === "accepted" ? 204 : result === "conflict" ? 409 : result === "invalid" ? 400 : 404).send();
      });
  });
}
