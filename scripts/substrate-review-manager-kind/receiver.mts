import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { registerSubstrateReviewIntake, substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { verifyManagerProof } from "../../apps/server/src/runtime/substrate/review-manager-proof.ts";
import type {
  SubstrateActorIdentity, SubstrateReviewDiscovery, SubstrateReviewResult,
} from "../../apps/server/src/runtime/substrate/review-receipt.ts";

const cert = readFileSync("/issuer/credential-bundle.pem");
const app = Fastify({ https: { key: cert, cert } });
const fixture = "/fixture/" + process.env.SMOKE_NONCE;
let binding: (SubstrateReviewDiscovery & { actorName: string; atespace: string }) | undefined;
let managerKey: string | undefined;
let readyToSuspend = false;
let resumed = false;
let rebound = false;
let accepted: SubstrateReviewResult | undefined;
const matches = (actor: SubstrateActorIdentity, runId?: string) => binding?.actorUid === actor.uid
  && binding.actorName === actor.name && binding.atespace === actor.atespace && (!runId || binding.runId === runId);

registerSubstrateReviewIntake(app, {
  async input(actor, runId) {
    if (!binding || !matches(actor, runId)) return undefined;
    const { runId: id, actorUid, targetSha, baseSha, targetBranch, repositoryUrl, prompt } = binding;
    return { runId: id, actorUid, targetSha, baseSha, targetBranch, repositoryUrl, prompt };
  },
  async bindManagerKey(runId, actor, key) {
    if (!matches(actor, runId)) return "missing";
    if (managerKey && managerKey !== key) return "conflict";
    if (resumed) rebound = managerKey === key;
    managerKey = key;
    return "accepted";
  },
  async recordResult(runId, actor, result, proof) {
    if (!binding || !matches(actor, runId) || binding.targetSha !== result.targetSha) return "missing";
    if (!managerKey || !verifyManagerProof(managerKey, runId, actor.uid, proof)) return "unverified";
    if (accepted) return "conflict";
    accepted = result;
    return "accepted";
  },
}, substrateActorVerifier("https://idp.ate-system.svc"));
app.addHook("onResponse", async (request, reply) => {
  const route = request.routeOptions.url;
  if (route?.startsWith("/internal/substrate/")) {
    console.info("fixture-receipt", request.method, route, reply.statusCode);
  }
});
app.get("/health", () => ({ ready: true }));
app.put<{ Body: NonNullable<typeof binding> }>(fixture, async (request, reply) => {
  if (binding) return reply.code(409).send();
  binding = request.body;
  return reply.code(204).send();
});
app.patch(fixture, (_request, reply) => {
  if (!managerKey || resumed || accepted) return reply.code(409).send();
  readyToSuspend = true;
  return reply.code(204).send();
});
app.post(fixture, (_request, reply) => {
  if (!readyToSuspend || resumed || accepted) return reply.code(409).send();
  resumed = true;
  return reply.code(204).send();
});
app.get(fixture, () => ({ actorUid: binding?.actorUid, keyBound: Boolean(managerKey), readyToSuspend, rebound, accepted }));
await app.listen({ host: "0.0.0.0", port: 7070 });
