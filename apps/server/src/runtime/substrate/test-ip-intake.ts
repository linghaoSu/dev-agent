import { isDeepStrictEqual } from "node:util";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { readProjectTestEgress } from "../../project-test-egress.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import { verifyManagerProof } from "./review-manager-proof.ts";
import { SubstrateReviewReceipts, substrateRunId, type SubstrateActorIdentity } from "./review-receipt.ts";
import { resolveTestIpRequest, sendTestIpRequest } from "./test-ip-transport.ts";

export type TestIpConfig = {
  project: { id: number; pathWithNamespace: string };
  reserved: readonly string[];
  cidrs?: readonly string[];
};

async function infrastructure(reserved: readonly string[]) {
  // The target never goes through DNS. Resolve the configured platform names
  // only to exclude their current addresses, and fail closed on lookup errors.
  const addresses = await Promise.all([...new Set(reserved)].map(async host => {
    if (isIPv4(host)) return [host];
    return (await lookup(host, { all: true })).map(item => item.address);
  }));
  return [...reserved, ...addresses.flat()];
}

export function registerTestIpIntake(app: FastifyInstance, db: PrismaClient,
  verify: ReturnType<typeof substrateActorVerifier>, config: TestIpConfig, secrets: (string | undefined)[] = []) {
  if (config.cidrs?.length === 0) return;
  const receipts = new SubstrateReviewReceipts(db);
  const { project, cidrs } = config;
  void app.register(async route => {
    route.removeContentTypeParser("application/json");
    route.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    route.setErrorHandler((_error, _request, reply) => reply.code(503).send());
    const admitted = new WeakMap<FastifyRequest, { actor: SubstrateActorIdentity; token: string; signature: string; runId: string }>();
    let active = 0;
    route.post<{ Params: { runId: string } }>("/internal/substrate/runs/:runId/test-request", {
      logLevel: "silent", bodyLimit: 768 * 1024,
      async onRequest(request, reply) {
        reply.header("cache-control", "no-store");
        if (request.headers["content-type"] !== "application/json") return reply.code(415).send();
        const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
        const actor = token && await verify(token, reply.raw);
        if (!actor || !token) return reply.code(401).send();
        const id = substrateRunId.safeParse(request.params.runId);
        const signature = request.headers["x-dev-agent-manager-signature"];
        if (!id.success || actor.epoch || typeof signature !== "string" || signature.length !== 86) return reply.code(403).send();
        if (active >= 8) return reply.code(429).send();
        if (reply.raw.destroyed) return;
        active++;
        reply.raw.once("close", () => { active--; });
        admitted.set(request, { actor, token, signature, runId: id.data });
      },
    }, async (request, reply) => {
      const auth = admitted.get(request);
      if (!auth || !Buffer.isBuffer(request.body)) return reply.code(400).send();
      const { runId, actor, token, signature } = auth;
      const disconnect = new AbortController();
      reply.raw.once("close", () => disconnect.abort());
      const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(20_000)]);
      const binding = () => receipts.browserPreviewBinding(runId, actor, [project], true);
      const lease = await binding();
      if (!lease || !verifyManagerProof(lease.managerKey, runId, actor.uid, { signature, rawBody: request.body }, "test-request")) {
        return reply.code(403).send();
      }
      let payload: unknown;
      try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(request.body)); }
      catch { return reply.code(400).send(); }
      const origins = await readProjectTestEgress(db, project.id);
      const call = resolveTestIpRequest(payload, { origins, cidrs, reserved: config.reserved });
      if (!call) return reply.code(403).send();
      const header = call.headers.authorization;
      if (header && [token, ...secrets].some(secret => secret && header.includes(secret))) return reply.code(403).send();
      if ((await infrastructure(config.reserved)).includes(call.url.hostname)) return reply.code(403).send();
      const current = async () => !signal.aborted && !reply.raw.destroyed &&
        isDeepStrictEqual(await verify(token, reply.raw), actor) && isDeepStrictEqual(await binding(), lease) &&
        isDeepStrictEqual(await readProjectTestEgress(db, project.id), origins);
      if (!await current()) return reply.code(403).send();
      // Persist the nonce before dialing. An interrupted POST may already have
      // committed at the peer and therefore must never be automatically retried.
      const claimed = await db.$executeRaw`UPDATE "SubstrateReviewReceipt"
        SET "testRequestNonces" = array_append("testRequestNonces", ${call.nonce}::uuid)
        WHERE "runId" = ${runId} AND "managerKey" = ${lease.managerKey} AND result IS NULL
          AND cardinality("testRequestNonces") < 256 AND NOT (${call.nonce}::uuid = ANY("testRequestNonces"))`;
      if (!claimed) return reply.code(409).send();
      if (!await current()) return reply.code(403).send();
      const response = await sendTestIpRequest(call, signal).catch(() => undefined);
      if (!response) return reply.code(502).send();
      if (!await current()) return reply.code(403).send();
      return reply.send(response);
    });
  });
}
