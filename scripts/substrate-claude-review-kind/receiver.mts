import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { registerSubstrateClaudeGateway } from "../../apps/server/src/http/gateway-proxy.ts";
import { registerSubstrateReviewIntake, substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { verifyManagerProof } from "../../apps/server/src/runtime/substrate/review-manager-proof.ts";
import { serveGitFixture } from "./git-fixture.mjs";
import type {
  SubstrateActorIdentity, SubstrateReviewDiscovery, SubstrateReviewResult,
} from "../../apps/server/src/runtime/substrate/review-receipt.ts";

const cert = readFileSync("/issuer/credential-bundle.pem");
const app = Fastify({ https: { key: cert, cert } });
const fixture = "/fixture/" + process.env.SMOKE_NONCE;
let binding: (SubstrateReviewDiscovery & { actorName: string; atespace: string }) | undefined;
let managerKey: string | undefined;
let accepted: SubstrateReviewResult | undefined;
const model = "claude-sonnet-4-6";
const apiKey = "synthetic-claude-api-key";
let modelCalls = 0;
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
await registerSubstrateClaudeGateway(app, {
  authorize: async token => {
    const actor = await verify(token);
    if (!actor || !managerKey || !matches(actor) || accepted) return;
    return { model, apiKey, isActive: async () => !accepted && matches(actor) };
  },
  modelUpstream: { fetch: async (url, init) => {
    const endpoint = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (endpoint.origin !== "https://api.anthropic.com" || headers.get("x-api-key") !== apiKey || headers.has("authorization")) {
      throw new Error("Unexpected Messages upstream");
    }
    const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString("utf8"));
    if (body.model !== model || !JSON.stringify(body.messages).includes("Synthetic Claude review round")) {
      return new Response(null, { status: 400 });
    }
    if (endpoint.pathname === "/v1/messages/count_tokens") return Response.json({ input_tokens: 30 });
    if (endpoint.pathname !== "/v1/messages" || body.stream !== true) return new Response(null, { status: 400 });
    modelCalls++;
    const answer = JSON.stringify({ changeSummary: "Stock Claude completed via the Actor Messages gateway", comments: [] });
    const events = [
      { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  } },
});
app.addHook("onResponse", async (request, reply) => {
  const route = request.routeOptions.url;
  if (route?.startsWith("/internal/substrate/")) {
    console.info("fixture-receipt", request.method, route, reply.statusCode);
  }
});
app.get("/health", () => ({ ready: true }));
app.put<{ Body: NonNullable<typeof binding> }>(fixture, async (request, reply) => {
  if (binding || request.body?.targetSha !== targetSha) return reply.code(409).send();
  binding = request.body;
  managerKey = undefined;
  accepted = undefined;
  modelCalls = 0;
  return reply.code(204).send();
});
app.get(fixture, () => ({ targetSha, actorUid: binding?.actorUid, keyBound: Boolean(managerKey), modelCalls, accepted }));
await app.listen({ host: "0.0.0.0", port: 7070 });
