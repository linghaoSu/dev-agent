import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { nativePreviewBodyLimit, type NativePlaywrightPreview } from "./browser-preview.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import { substrateRunId, type SubstrateActorIdentity } from "./review-receipt.ts";

export const nativePreviewNonceHeader = "x-dev-agent-browser-preview-nonce";

export function registerNativePlaywrightPreviewIntake(app: FastifyInstance, preview: NativePlaywrightPreview,
  verify: ReturnType<typeof substrateActorVerifier>): void {
  void app.register(async route => {
    route.removeContentTypeParser("application/json");
    route.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    route.setErrorHandler((error, _request, reply) => reply.code(error.statusCode && error.statusCode < 500 ? error.statusCode : 503).send());

    const admitted = new WeakMap<FastifyRequest, { actor: SubstrateActorIdentity; token: string; runId: string; signature: string }>();
    let inflight = 0;
    route.put<{ Params: { runId: string } }>("/internal/substrate/runs/:runId/browser-preview", {
      bodyLimit: nativePreviewBodyLimit,
      logLevel: "silent",
      async onRequest(request, reply) {
        reply.header("cache-control", "no-store");
        if (request.headers["content-type"] !== "application/json") return reply.code(415).send();
        const authorization = request.headers.authorization;
        const token = authorization && /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(authorization)?.[1];
        const actor = token ? await verify(token, reply.raw) : undefined;
        if (!actor || !token) return reply.code(401).send();
        const runId = substrateRunId.safeParse(request.params.runId);
        if (!runId.success) return reply.code(404).send();
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return reply.code(403).send();
        if (inflight >= 4) return reply.code(503).send();
        if (reply.raw.destroyed) return;
        inflight++;
        reply.raw.once("close", () => { inflight--; });
        admitted.set(request, { actor, token, runId: runId.data, signature });
      },
    }, async (request, reply) => {
      const auth = admitted.get(request);
      if (!auth || !Buffer.isBuffer(request.body)) return reply.code(400).send();
      const { actor, token, runId, signature } = auth;
      const status = await preview.receive(runId, actor, { rawBody: request.body, signature }, async () =>
        isDeepStrictEqual(await verify(token, reply.raw), actor) && !reply.raw.destroyed);
      return reply.code(status).send();
    });
  });
}
