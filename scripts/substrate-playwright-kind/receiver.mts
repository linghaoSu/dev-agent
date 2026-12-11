import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import type { SubstrateActorIdentity } from "../../apps/server/src/runtime/substrate/review-receipt.ts";

const cert = readFileSync("/issuer/credential-bundle.pem");
const app = Fastify({ https: { key: cert, cert }, bodyLimit: 2 * 1024 * 1024 });
const fixture = "/fixture/" + process.env.SMOKE_NONCE;
const verifyActor = substrateActorVerifier("https://idp.ate-system.svc");
let expected: SubstrateActorIdentity | undefined;
let commands: { title: string; outsideOriginDenied: boolean } | undefined;
let artifact: { sha256: string; png: string } | undefined;

app.get("/health", () => ({ ready: true }));
app.put<{ Body: SubstrateActorIdentity }>(fixture, async (request, reply) => {
  if (expected) return reply.code(409).send();
  expected = request.body;
  return reply.code(204).send();
});
app.get(fixture, () => ({ commands, artifact }));
await app.register(async scope => {
  scope.addHook("onRequest", async (request, reply) => {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
    const actor = token && await verifyActor(token);
    if (!actor || !expected || actor.uid !== expected.uid || actor.atespace !== expected.atespace || actor.name !== expected.name) {
      return reply.code(401).send();
    }
  });
  scope.post<{ Body: NonNullable<typeof commands> }>("/browser-proof/commands", async (request, reply) => {
    if (commands || request.body.title !== "Substrate Playwright fixture" || request.body.outsideOriginDenied !== true) {
      return reply.code(400).send();
    }
    commands = request.body;
    return reply.code(204).send();
  });
  scope.post<{ Body: NonNullable<typeof artifact> }>("/browser-proof/artifact", async (request, reply) => {
    const { png, sha256 } = request.body;
    const decoded = Buffer.from(png, "base64");
    if (artifact || decoded.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      decoded.subarray(-8, -4).toString("ascii") !== "IEND" || createHash("sha256").update(decoded).digest("hex") !== sha256) {
      return reply.code(400).send();
    }
    artifact = { png, sha256 };
    return reply.code(204).send();
  });
});
await app.listen({ port: 7070, host: "0.0.0.0" });
