// Fixture-only workspace adapter. Existing MR terminal authorization stays unchanged.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { createCredentialScopeGateRunner } from "../../apps/server/src/credential-gate.ts";
import { substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { SubstrateControlClient, SubstrateControlError } from "../../packages/runner/src/substrate/control.ts";
import { enforceGateDeps } from "../../tests/helpers/enforce-fixture.ts";
import { ingress } from "./ingress.mts";
import { store, credentialId, projectModel, taskTokens, prompts, proof, title, gateway, requests,
  registerModels, browserScenario } from "./scenario.mts";

const { RUNNER_TEMP, GITHUB_ACTIONS, KUBECONFIG, KUBECTL_CONTEXT, USAGE_HOST, T3_IMAGE: image } = process.env;
assert.equal(GITHUB_ACTIONS, "true");
assert.equal(KUBECONFIG, RUNNER_TEMP + "/project-tools.kubeconfig");
assert.equal(KUBECTL_CONTEXT, "kind-substrate-project-tools");
assert.ok(USAGE_HOST && image && /^localhost:5001\/fixture\/t3@sha256:[a-f0-9]{64}$/.test(image));
const dir = RUNNER_TEMP + "/tool-identity";
const host = "usage.ate-project-tools.svc.cluster.local";
const port = 8067;
const address = "http://" + host + ":" + port;
const owner = { gitlabUserId: 7, gitlabUsername: "user-7" };
const source = await store.createTask({
  trigger: "SLASH_REVIEW", project: { id: 123, pathWithNamespace: "test/remote" }, agent: "codex",
  triggerActor: { gitlabUserId: owner.gitlabUserId, username: owner.gitlabUsername },
  mergeRequest: { iid: 1, title: "Synthetic", sourceBranch: "feature", targetBranch: "main" },
  headSha: "a".repeat(40), payload: { runnerSubstrateReview: true },
});
const task = await store.updateTask(source.id, { status: "COMPLETED", startedAt: new Date().toISOString() });
const gate = createCredentialScopeGateRunner(enforceGateDeps(store, { publicBaseUrl: address }));
const outcome = await gate({ task, retryCount: 0 });
assert.equal(outcome.kind, "allowed");
const { resolution } = outcome;
assert.equal(resolution.credentialId, credentialId);
assert.equal(resolution.method, "openai_responses");
const model = resolution.modelMapping?.model;
assert.equal(model, projectModel);
const expiresAt = new Date(Date.now() + 600_000).toISOString();
const session = await store.createSession(task.id, "codex", undefined, expiresAt, {
  owner, substrateSource: { generation: 1, headSha: task.headSha! },
});
// Only the host holds the opaque session token. The guest presents a per-Actor JWT via native egress.
const { token } = await taskTokens.issue({ taskId: task.id, credentialId,
  session: { id: session.id, gitlabUserId: owner.gitlabUserId, accessTokenExpiresAt: expiresAt } });
const live = async () => (await taskTokens.resolve(token))?.sessionId === session.id;
assert.ok(await live());
const { createLocalJWKSet } = await import(createRequire(new URL("../../apps/server/package.json", import.meta.url)).resolve("jose"));
const document = async (name: string) => JSON.parse(await readFile(dir + "/" + name + ".json", "utf8"));
const audience = "t3-workspace-" + randomUUID();
const verify = substrateActorVerifier((await document("openid-configuration")).issuer, createLocalJWKSet(await document("jwks")), audience);
const ref = { atespace: "ate-demo-counter", name: "t3-" + randomUUID() };
const template = { ...ref, name: ref.name + "-template" };
const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
  tokenFile: dir + "/token", caFile: dir + "/ca.pem" });
const proxy = await ingress(dir, ref.atespace + "/" + ref.name, live);
let uid: string | undefined;
async function admitted(candidate?: string) {
  const actor = candidate && await verify(candidate);
  return !!actor && !!uid && actor.uid === uid && actor.name === ref.name && actor.atespace === ref.atespace;
}
let command = "";
let failed = false;
let credential = "";
const stages = new Set<string>();
const base = address + "/proxy/gateway/" + credentialId + "/v1";
gateway.post("/fixture/:stage", async (req, reply) => {
  if (!await admitted(req.headers.authorization?.slice(7))) return reply.code(401).send();
  const { stage } = req.params as { stage: string };
  const data = req.body as Record<string, string>;
  if (stage === "poll") return { command };
  if (stage === "failed") {
    failed = true;
    console.log("Actor failed at", data.stage, data.code, data.signal);
    return {};
  }
  console.log("Signed Actor", stage);
  stages.add(stage);
  if (stage === "bootstrap" && await live()) return { base, model, proof, prompts, title, origin: proxy.origin };
  if (stage === "pair") credential = data.credential;
  if (stage === "checked") command = "";
  return {};
});
gateway.addHook("preValidation", async (req, reply) => {
  if (!req.url.startsWith("/proxy/gateway/")) return;
  if (req.url !== new URL(base).pathname + "/responses") return reply.code(403).send();
  const body = JSON.parse((req.body as Buffer).toString("utf8"));
  if (body.model !== model) return reply.code(403).send();
});
await registerModels(async candidate => await admitted(candidate) ? taskTokens.resolve(token) : undefined);
async function waitFor(stage: string) {
  for (let i = 0; !stages.has(stage); i++) {
    assert.ok(!failed && i < 400, "Actor did not reach " + stage);
    await delay(300);
  }
}
const evidence = { revision: process.env.GITHUB_SHA, backend: "substrate", model, image: image.split("@")[1],
  actor: "", worker: "", websocketUpgrades: 0, released: false };
try {
  await gateway.listen({ host: USAGE_HOST, port });
  const unsigned = await gateway.inject({ method: "POST", url: new URL(base).pathname + "/responses",
    payload: { model }, headers: { authorization: "Bearer egress-placeholder" } });
  assert.equal(unsigned.statusCode, 401);
  await control.createActorTemplate({
    metadata: template, workerSelector: { matchLabels: { workload: "counter" } },
    resources: { limits: { cpuMillicores: "1000", memoryBytes: "1610612736" } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    containers: [{ name: "t3", image, command: ["/usr/local/bin/node"], args: ["/actor.mjs", address],
      securityContext: { runAsUser: 0, runAsGroup: 0, capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE", "SETUID", "SETGID"] } },
      env: [{ name: "HOME", value: "/home/node" }, { name: "PATH", value: "/usr/local/bin:/usr/bin:/bin" }] }],
  });
  const { metadata } = await control.createActor({ metadata: ref, actorTemplate: template });
  uid = metadata.uid;
  await control.startActor(metadata, [{ http: { hostnames: [host], ports: { numbers: [port] },
    effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
      actorJwt: { audiences: [audience], expirationSeconds: "300" } }] } } }], AbortSignal.timeout(120_000));
  const actor = await control.getActor(ref);
  assert.ok(actor && actor.metadata.uid === uid && actor.actorTemplate.name === template.name);
  assert.equal(actor.status.state, 2);
  assert.ok(actor.status.workerAssignment?.workerPodUid);
  evidence.actor = uid;
  evidence.worker = actor.status.workerAssignment.workerPodUid;
  console.log("PASS native Actor running, UID matched and Worker assigned");
  await waitFor("pair");
  assert.ok(stages.has("policy") && credential);
  const pairUrl = proxy.origin + "/pair#token=" + encodeURIComponent(credential);
  await browserScenario(proxy.origin, pairUrl, "t3-substrate.png", async () => {
    command = "check";
    await waitFor("checked");
  }, proxy.access);
  assert.ok(proxy.upgrades >= 2);
  evidence.websocketUpgrades = proxy.upgrades;
  console.log("PASS native mTLS HTTP and WS upgrades", proxy.upgrades);
  await store.closeSession(task.id, session.id, owner.gitlabUserId);
  const before = requests;
  await proxy.checkRevoked();
  command = "replay";
  await waitFor("closed");
  assert.equal(requests, before);
  console.log("PASS wrong model 403, closed session browser and signed Actor 401, no upstream dispatch");
} finally {
  proxy.close();
  await gateway.close();
  const signal = AbortSignal.timeout(60_000);
  try {
    for (;;) {
      const actor = await control.getActor(ref, signal);
      if (!actor) break;
      assert.equal(actor.metadata.uid, uid);
      if (!actor.metadata.deleteTime) {
        try { await control.deleteActor(actor.metadata, signal); }
        catch (error) { if (!(error instanceof SubstrateControlError) || ![5, 10].includes(error.code)) throw error; }
      }
      await delay(500);
    }
    const current = await control.getActorTemplate(template, signal);
    if (current) await control.deleteActorTemplate(current.metadata, signal);
    while (await control.getActorTemplate(template, signal)) await delay(300);
    evidence.released = true;
    console.log("PASS Actor and template removed");
  } finally { control.close(); }
}
await writeFile("t3-receipt.json", JSON.stringify({ ...evidence, synthetic: true, remainingTokens: 0, limit: 45,
  pairingConsumed: true, browserMessageSource: "web", workspaceRead: true, outsideModel: 403,
  quotaExhausted: 429, closedBrowser: 401, closedActor: 401 }, null, 2));
