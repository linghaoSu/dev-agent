import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { registerSubstrateCodexGateway } from "../../apps/server/src/http/gateway-proxy.ts";
import { registerSubstrateReviewIntake, substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { verifyManagerProof } from "../../apps/server/src/runtime/substrate/review-manager-proof.ts";
import { browserProofTitle, browserToolStream } from "./browser-tool.mjs";
import { serveGitFixture } from "./git-fixture.mjs";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import type {
  SubstrateActorIdentity, SubstrateReviewDiscovery, SubstrateReviewResult,
} from "../../apps/server/src/runtime/substrate/review-receipt.ts";

const cert = readFileSync("/issuer/credential-bundle.pem");
const app = Fastify({ https: { key: cert, cert } });
const fixture = "/fixture/" + process.env.SMOKE_NONCE;
let binding: (SubstrateReviewDiscovery & { actorName: string; atespace: string; variant: "plain" | "browser" }) | undefined;
let managerKey: string | undefined;
let accepted: SubstrateReviewResult | undefined;
const model = "gpt-5.4";
const bearer = "synthetic-codex-oauth-upstream";
let modelCalls = 0;
let browserToolAccepted = false;
const matches = (actor: SubstrateActorIdentity, runId?: string) => binding?.actorUid === actor.uid
  && binding.actorName === actor.name && binding.atespace === actor.atespace && (!runId || binding.runId === runId);

const verify = substrateActorVerifier("https://idp.ate-system.svc");
const targetSha = serveGitFixture(app, async (authorization: string | undefined) => {
  const actor = authorization?.startsWith("Bearer ") ? await verify(authorization.slice(7)) : undefined;
  return !!actor && matches(actor);
});
registerSubstrateReviewIntake(app, {
  async input(actor, runId) {
    if (!binding || !matches(actor, runId)) return undefined;
    const { runId: id, actorUid, targetSha, baseSha, targetBranch, repositoryUrl, prompt } = binding;
    return { runId: id, actorUid, targetSha, baseSha, targetBranch, repositoryUrl, prompt };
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
    if (accepted) return "conflict";
    accepted = result;
    return "accepted";
  },
}, verify);
await registerSubstrateCodexGateway(app, {
  authorize: async token => {
    const actor = await verify(token);
    if (!actor || !managerKey || !matches(actor) || accepted) return;
    return { model, authorization: { bearer, accountId: "synthetic-account" }, isActive: async () => !accepted && matches(actor) };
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
  if (request.body.model !== model || request.body.store !== false
    || (modelCalls === 0 && !JSON.stringify(request.body.input).includes("Synthetic OAuth review round"))) {
    return reply.code(400).send();
  }
  modelCalls++;
  if (binding?.variant === "browser") {
    if (modelCalls === 1) return reply.type("text/event-stream").send(browserToolStream(model));
    const output = ((Array.isArray(request.body.input) ? request.body.input : []) as { type: string; call_id: string; output: unknown }[])
      .find(item => item.type === "function_call_output" && item.call_id === "call_browser");
    const result = JSON.stringify(output?.output ?? "");
    if (modelCalls !== 2 || !result.includes(browserProofTitle) || !result.includes("BROWSER_PROOF_COMPLETED")) {
      return reply.code(400).send();
    }
    browserToolAccepted = true;
  }
  return reply.type("text/event-stream").send(responseStream(JSON.stringify({
    changeSummary: "Stock Codex completed via the Actor OAuth gateway", comments: [],
  }), model));
});
app.addHook("onResponse", async (request, reply) => {
  const route = request.routeOptions.url;
  if (route?.startsWith("/internal/substrate/")) {
    console.info("fixture-receipt", request.method, route, reply.statusCode);
  }
});
app.get("/health", () => ({ ready: true }));
app.put<{ Body: NonNullable<typeof binding> }>(fixture, async (request, reply) => {
  if (!request.body || request.body.targetSha !== targetSha ||
      (binding && (!accepted || binding.variant !== "plain" || request.body.variant !== "browser"))) return reply.code(409).send();
  binding = request.body;
  managerKey = undefined;
  accepted = undefined;
  modelCalls = 0;
  browserToolAccepted = false;
  return reply.code(204).send();
});
app.get(fixture, () => ({ targetSha, actorUid: binding?.actorUid, keyBound: Boolean(managerKey), modelCalls, browserToolAccepted, accepted }));
await app.listen({ host: "0.0.0.0", port: 7070 });
