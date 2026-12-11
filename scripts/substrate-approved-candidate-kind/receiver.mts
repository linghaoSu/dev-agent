import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { registerSubstrateCodexGateway } from "../../apps/server/src/http/gateway-proxy.ts";
import { registerSubstrateReviewIntake, substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { verifyManagerProof } from "../../apps/server/src/runtime/substrate/review-manager-proof.ts";
import { approvedModelFixture } from "./model.mjs";
import type {
  SubstrateActorIdentity, SubstrateGitCandidateReceipt, SubstrateReviewDiscovery, SubstrateReviewResult,
} from "../../apps/server/src/runtime/substrate/review-receipt.ts";

const cert = readFileSync("/issuer/credential-bundle.pem");
const app = Fastify({ https: { key: cert, cert } });
const fixture = "/fixture/" + process.env.SMOKE_NONCE;
let binding: (SubstrateReviewDiscovery & { actorName: string; atespace: string; reportsSuccess: boolean }) | undefined;
let managerKey: string | undefined;
let accepted: SubstrateGitCandidateReceipt | undefined;
let failed: SubstrateReviewResult | undefined;
const model = "gpt-5.4";
const bearer = "synthetic-codex-oauth-upstream";
let modelCalls = 0;
const matches = (actor: SubstrateActorIdentity, runId?: string) => binding?.actorUid === actor.uid
  && binding.actorName === actor.name && binding.atespace === actor.atespace && (!runId || binding.runId === runId);

const verify = substrateActorVerifier("https://idp.ate-system.svc");
registerSubstrateReviewIntake(app, {
  async input(actor, runId) {
    if (!binding || !matches(actor, runId)) return undefined;
    const { actorName: _name, atespace: _space, reportsSuccess: _expected, ...input } = binding;
    return input;
  },
  async bindManagerKey(runId, actor, key) {
    if (!matches(actor, runId)) return "missing";
    if (managerKey && managerKey !== key) return "conflict";
    managerKey = key;
    return "accepted";
  },
  async recordResult(runId, actor, result, proof) {
    if (!binding || !matches(actor, runId) || binding.targetSha !== result.targetSha) return "missing";
    if (!managerKey || !verifyManagerProof(managerKey, runId, actor.uid, proof)) return "unverified";
    if (accepted || result.status !== "failed") return "conflict";
    failed = result;
    return "accepted";
  },
  async recordGitCandidate(runId, actor, result, proof) {
    if (!binding || !matches(actor, runId) || binding.targetSha !== result.targetSha || binding.baseSha !== result.baseSha) return "missing";
    if (!managerKey || !verifyManagerProof(managerKey, runId, actor.uid, proof, "git-candidate")) return "unverified";
    if (failed || accepted) return "conflict";
    const bytes = Buffer.from(result.bundle, "base64url");
    if (!bytes.length || createHash("sha256").update(bytes).digest("hex") !== result.bundleSha256) return "invalid";
    accepted = result;
    return "accepted";
  },
}, verify);
await registerSubstrateCodexGateway(app, {
  authorize: async token => {
    const actor = await verify(token);
    if (!actor || !managerKey || !matches(actor) || accepted || failed) return;
    return { model, authorization: { bearer, accountId: "synthetic-account" }, isActive: async () => !accepted && !failed && matches(actor) };
  },
  modelUpstream: { fetch: (url, init) => {
    if (String(url) !== "https://chatgpt.com/backend-api/codex/responses") throw new Error("Unexpected Responses upstream");
    return fetch("https://receipt.sub-smoke.svc/backend-api/codex/responses", init);
  } },
});
app.post<{ Body: { model: string; store: boolean; input: unknown } }>("/backend-api/codex/responses", (request, reply) => {
  if (request.headers.authorization !== `Bearer ${bearer}` || request.headers["chatgpt-account-id"] !== "synthetic-account") {
    return reply.code(401).send();
  }
  if (request.body.model !== model || request.body.store !== false) return reply.code(400).send();
  const stream = approvedModelFixture(request.body, model, binding?.reportsSuccess);
  if (!stream || modelCalls >= 2) return reply.code(409).send();
  modelCalls++;
  return reply.type("text/event-stream").send(stream);
});
app.addHook("onResponse", async (request, reply) => {
  const route = request.routeOptions.url;
  if (route?.startsWith("/internal/substrate/")) {
    console.info("fixture-receipt", request.method, route, reply.statusCode);
  }
});
app.get("/health", () => ({ ready: true }));
app.put<{ Body: NonNullable<typeof binding> }>(fixture, async (request, reply) => {
  if (binding && !accepted && !failed) return reply.code(409).send();
  binding = request.body;
  managerKey = undefined;
  accepted = undefined;
  failed = undefined;
  modelCalls = 0;
  return reply.code(204).send();
});
app.get(fixture, () => ({ actorUid: binding?.actorUid, keyBound: Boolean(managerKey), modelCalls, accepted, failed }));
await app.listen({ host: "0.0.0.0", port: 7070 });
