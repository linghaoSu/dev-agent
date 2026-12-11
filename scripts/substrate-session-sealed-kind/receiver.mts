import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { registerSubstrateSessionBoot, SUBSTRATE_SESSION_AUDIENCE } from "../../apps/server/src/runtime/substrate/session-boot-intake.ts";
import { SubstrateSessionBootStore } from "../../apps/server/src/runtime/substrate/session-boot-store.ts";
import { registerSubstrateSessionCheckout, SubstrateSessionCheckoutStore } from "../../apps/server/src/runtime/substrate/session-checkout.ts";
import { registerSubstrateSessionModelGateway } from "../../apps/server/src/runtime/substrate/session-model-gateway.ts";
import { SubstrateSessionModelStore } from "../../apps/server/src/runtime/substrate/session-model-store.ts";
import { SubstrateSessionIdleStore } from "../../apps/server/src/runtime/substrate/session-idle-store.ts";
import { substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import type { AgentCredentialRecord } from "../../apps/server/src/store.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { serveGitFixture } from "./git-fixture.mjs";
import { childPrompt, spawnProofChild } from "./child-turn.mjs";

const cert = readFileSync("/issuer/credential-bundle.pem");
const app = Fastify({ https: { key: cert, cert } });
const fixture = "/fixture/" + process.env.SMOKE_NONCE;
const origin = "https://receipt.sub-smoke.svc";
const issuer = "https://idp.ate-system.svc";
const model = "gpt-5.4";
const db = new PrismaClient();
const boot = new SubstrateSessionBootStore(db);
const sessions = new SubstrateSessionModelStore(db);
const idle = new SubstrateSessionIdleStore(db);
const verify = substrateActorVerifier(issuer, undefined, SUBSTRATE_SESSION_AUDIENCE);
const capabilitySecret = Buffer.from(process.env.SMOKE_SESSION_KEY!, "hex");
const gitlabUserId = 7;
const syntheticCredential = { id: "synthetic-session-credential", agent: "codex", method: "oauth" } as AgentCredentialRecord;
let binding: { actorUid: string; actorName: string; atespace: string; template: string; taskId: string; sessionId: string; openedAt: string } | undefined;
let modelCalls = 0;
let titleCalls = 0;
let mainStarted = false;
let modelRouteRequests = 0;
let modelRouteStatus: number | undefined;
const modelRoute = "/internal/substrate/session/model/v1/responses";
let checkoutStatus: number | undefined;
let gitAdvertisementStatus: number | undefined;
let gitPackStatus: number | undefined;
let childSeen = false;
let childReleased = false;
const childGate = Promise.withResolvers<void>();
app.addHook("onRequest", async request => {
  if (request.method === "POST" && request.url === modelRoute) modelRouteRequests++;
});
app.addHook("onResponse", async (request, reply) => {
  const path = request.url.split("?", 1)[0];
  if (path === modelRoute) modelRouteStatus = reply.statusCode;
  if (path === "/internal/substrate/session/checkout") checkoutStatus = reply.statusCode;
  if (path === "/proof.git/info/refs") gitAdvertisementStatus = reply.statusCode;
  if (path === "/proof.git/git-upload-pack") gitPackStatus = reply.statusCode;
});
const targetSha = serveGitFixture(app, async (authorization: string | undefined) => {
  const actor = authorization?.startsWith("Bearer ") ? await verify(authorization.slice(7)) : undefined;
  return !!actor && !!binding && actor.uid === binding.actorUid && actor.name === binding.actorName && actor.atespace === binding.atespace;
});

registerSubstrateSessionBoot(app, { issuer, capabilitySecret, store: boot, async launch(current) {
  const opening = binding;
  if (!opening || current.sessionId !== opening.sessionId) return;
  const inputRevision = await idle.inputRevision({ taskId: opening.taskId, openedAt: opening.openedAt,
    gitlabUserId, sessionId: opening.sessionId });
  if (inputRevision !== undefined) return { origin, model, inputRevision };
} });
registerSubstrateSessionCheckout(app, new SubstrateSessionCheckoutStore(db), issuer);
await registerSubstrateSessionModelGateway(app, {
  issuer, sessions, credentials: { getCredential: async id => id === syntheticCredential.id ? syntheticCredential : undefined },
  authorizeOwner: async owner => owner.sessionId === binding?.sessionId && owner.gitlabUserId === gitlabUserId,
  getAuthorization: async () => ({ bearer: "synthetic-session-model-credential" }),
  modelUpstream: { fetch: async (url, init) => {
    if (String(url) !== "https://chatgpt.com/backend-api/codex/responses" ||
        new Headers(init?.headers).get("authorization") !== "Bearer synthetic-session-model-credential") throw new Error("Unexpected Session model gateway");
    const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString("utf8"));
    if (!Array.isArray(body.input)) return new Response(null, { status: 400 });
    modelCalls++;
    const stream = (content: string) => new Response(content, { headers: { "content-type": "text/event-stream" } });
    const textFormat = body.text?.format;
    if (textFormat?.type === "json_schema" && textFormat.name === "codex_output_schema"
      && textFormat.schema?.properties?.title?.type === "string" && textFormat.schema.required?.includes("title")) {
      titleCalls++;
      return stream(responseStream(JSON.stringify({ title: "Verify native session" }), model, "title"));
    }
    const isChild = body.input.some((item: { role?: string; content?: unknown }) =>
      item.role === "user" && JSON.stringify(item.content).includes(childPrompt));
    if (isChild) {
      childSeen = true;
      const signal = init?.signal;
      if (signal?.aborted) return new Response(null, { status: 400 });
      const interrupted = () => childGate.reject(signal?.reason);
      signal?.addEventListener("abort", interrupted, { once: true });
      try { await childGate.promise; }
      finally { signal?.removeEventListener("abort", interrupted); }
      return stream(responseStream("Synthetic child completed", model, "child"));
    }
    if (body.input.some((item: { type?: string; call_id?: string }) =>
      item.type === "function_call_output" && item.call_id === "call_fixture_child")) {
      return stream(responseStream("Session proof reply from synthetic upstream", model, "main"));
    }
    if (mainStarted || !body.input.some((item: { role?: string; content?: unknown }) =>
      item.role === "user" && JSON.stringify(item.content).includes("Session proof message"))) return new Response(null, { status: 400 });
    mainStarted = true;
    return stream(spawnProofChild(model));
  } },
});

app.get("/health", () => ({ ready: true }));
app.put<{ Body: Pick<NonNullable<typeof binding>, "actorUid" | "actorName" | "atespace" | "template"> }>(fixture, async (request, reply) => {
  if (binding) return reply.code(409).send();
  const { actorUid, actorName, atespace, template } = request.body;
  const taskId = randomUUID(), sessionId = randomUUID(), reviewRunId = randomUUID();
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  const openedAt = await db.$transaction(async tx => {
    await tx.task.create({ data: { id: taskId, trigger: "SLASH_REVIEW", status: "COMPLETED", agent: "codex",
      projectId: 7, projectPath: "fixture/session", mergeRequestIid: 11, headSha: targetSha, targetBranch: "main",
      dedupeKey: taskId, payloadJson: { runnerSubstrateReview: true }, substrateReviewRunId: reviewRunId } });
    await tx.substrateReviewReceipt.create({ data: { taskId, runId: reviewRunId, targetSha,
      input: { targetSha, baseSha: targetSha, targetBranch: "main", repositoryUrl: origin + "/proof.git", prompt: "Synthetic fixture" },
      managerKey: "fixture-completed-manager-key", result: { status: "completed", targetSha, review: { comments: [] } } } });
    const session = await tx.agentSession.create({ data: { id: sessionId, taskId, status: "OPEN", agent: "codex", gitlabUserId,
      gitlabUsername: "fixture", expiresAt } });
    await tx.substrateActorRun.create({ data: { runId: sessionId, sessionId, taskId, actorUid, actorName, atespace,
      templateSpace: atespace, templateName: template, templateVersion: "fixture", targetSha, planHash: "fixture", state: "running" } });
    return session.createdAt.toISOString();
  });
  if (!await sessions.stage({ taskId, sessionId, gitlabUserId, targetSha, credentialId: syntheticCredential.id, model, authorizedUntil: expiresAt })) {
    return reply.code(500).send();
  }
  binding = { actorUid, actorName, atespace, template, taskId, sessionId, openedAt };
  return reply.code(204).send();
});
app.post(fixture + "/release-child", (_request, reply) => {
  if (!childSeen || childReleased) return reply.code(409).send();
  childReleased = true;
  childGate.resolve();
  return reply.code(204).send();
});
app.get(fixture, async () => {
  const current = binding && await boot.current(binding.taskId, binding.sessionId, binding.actorUid);
  return { targetSha, modelCalls, titleCalls, childSeen, childReleased, checkoutStatus, gitAdvertisementStatus, gitPackStatus,
    modelRouteRequests, modelRouteStatus, actorUid: binding?.actorUid, sessionId: binding?.sessionId,
    ...(current ? { generation: current.bootId, gitlabUserId: current.gitlabUserId } : {}) };
});
await app.listen({ host: "0.0.0.0", port: 7070 });
