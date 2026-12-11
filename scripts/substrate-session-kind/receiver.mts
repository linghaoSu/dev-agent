import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";

const cert = readFileSync("/issuer/credential-bundle.pem");
const app = Fastify({ https: { key: cert, cert } });
const fixture = "/fixture/" + process.env.SMOKE_NONCE;
const token = substrateActorVerifier("https://idp.ate-system.svc");
const model = "gpt-5.4";
let binding: { atespace: string; name: string; actorUid: string; sessionId: string; generation: string;
  capability: string; headSha: string; origin: string; inputRevision: number; model: string } | undefined;
let modelCalls = 0;
let bound = false;

async function matches(authorization: string | undefined) {
  const actor = authorization?.startsWith("Bearer ") ? await token(authorization.slice(7)) : undefined;
  return actor && binding && actor.uid === binding.actorUid && actor.name === binding.name && actor.atespace === binding.atespace;
}

app.get("/health", () => ({ ready: true }));
app.put<{ Body: NonNullable<typeof binding> }>(fixture, async (request, reply) => {
  if (binding) return reply.code(409).send();
  binding = request.body;
  return reply.code(204).send();
});
app.get(fixture, () => ({ actorUid: binding?.actorUid, modelCalls, bindingServed: bound }));
app.get("/internal/substrate/session/fixture-binding", async (request, reply) => {
  if (!await matches(request.headers.authorization) || !binding) return reply.code(401).send();
  if (bound) return reply.code(409).send();
  bound = true;
  const { atespace, name, ...safe } = binding;
  return reply.header("cache-control", "no-store").send(safe);
});
app.post<{ Body: { model: string; input: unknown } }>("/internal/substrate/session/model/v1/responses", async (request, reply) => {
  if (!await matches(request.headers.authorization)) return reply.code(401).send();
  if (request.body.model !== model || !JSON.stringify(request.body.input).includes("Session proof message")) return reply.code(400).send();
  modelCalls++;
  return reply.type("text/event-stream").send(responseStream("Session proof reply from synthetic upstream", model));
});
await app.listen({ host: "0.0.0.0", port: 7070 });
