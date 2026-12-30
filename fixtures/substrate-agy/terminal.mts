// A disposable completed review feeds the real Session manager, runtime, PTY and reaper.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import type { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import type { AppConfig } from "../../apps/server/src/config.ts";
import type { SessionManager } from "../../apps/server/src/session.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import type { Task } from "../../packages/shared/src/types.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateActorService } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import { createSubstrateActorSweep } from "../../apps/server/src/runtime/substrate/actor-reaper.ts";
import { registerSubstrateAgyOAuth } from "../../apps/server/src/runtime/substrate/agy-oauth-intake.ts";
import { substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { SubstrateReviewReceipts } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
import { registerSubstrateSessionBoot, SUBSTRATE_SESSION_AUDIENCE } from "../../apps/server/src/runtime/substrate/session-boot-intake.ts";
import { SubstrateSessionBootStore } from "../../apps/server/src/runtime/substrate/session-boot-store.ts";
import { SubstrateSessionIdleStore } from "../../apps/server/src/runtime/substrate/session-idle-store.ts";
import { SubstrateSessionModelStore } from "../../apps/server/src/runtime/substrate/session-model-store.ts";
import { sessionPackLease } from "../../apps/server/src/runtime/substrate/session-pack-lease.ts";
import { NativeSubstrateSessionRuntime, sessionSnapshot } from "../../apps/server/src/runtime/substrate/session-runtime.ts";
import { sessionActorTemplate } from "../../apps/server/src/runtime/substrate/session-template.ts";
import { holdSubstrateSessionTeardown } from "../../apps/server/src/runtime/substrate/session-teardown.ts";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";

export async function installNativeTerminal(db: PrismaClient, store: TaskStore, config: AppConfig,
  sessions: SessionManager, task: Task, credentialId: string) {
  const { RUNNER_TEMP, AGY_SESSION_IMAGE, AGY_HOST, AGY_DOCKER_CANDIDATE } = process.env;
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.KUBECTL_CONTEXT, "kind-substrate-project-tools");
  assert.equal(process.env.KUBECONFIG, RUNNER_TEMP + "/project-tools.kubeconfig");
  assert.match(process.env.DATABASE_URL!, /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:[0-9]+\/plan_editor$/);
  assert.match(AGY_SESSION_IMAGE!, /^localhost:5001\/fixture\/agy-session@sha256:[a-f0-9]{64}$/);
  assert(AGY_HOST && AGY_SESSION_IMAGE && AGY_DOCKER_CANDIDATE && task.headSha);
  const { id: taskId, project, headSha: targetSha } = task;
  const gitlabOrigin = "https://fixture.example";
  await db.substrateReviewReceipt.create({ data: { runId: taskId, taskId, targetSha, managerKey: "fixture",
    input: { targetSha, baseSha: "b".repeat(40), targetBranch: "main", repositoryUrl: gitlabOrigin + "/" + project.pathWithNamespace + ".git" },
    result: { status: "completed", targetSha } } });
  await db.task.update({ where: { id: taskId }, data: { status: "COMPLETED", startedAt: new Date(), substrateReviewRunId: taskId } });

  const dir = RUNNER_TEMP + "/tool-identity/";
  const { issuer } = JSON.parse(await readFile(dir + "openid-configuration.json", "utf8"));
  const jwks = JSON.parse(await readFile(dir + "jwks.json", "utf8"));
  const original = globalThis.fetch;
  globalThis.fetch = (url, init) => String(url) === issuer + "/openid/v1/jwks"
    ? Promise.resolve(Response.json(jwks)) : original(url, init);
  const tls = { servername: "atenet-router.ate-system.svc", ca: await readFile(dir + "ca.pem"),
    cert: await readFile(dir + "client.pem"), key: await readFile(dir + "client.key") };
  const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
    tokenFile: dir + "token", caFile: dir + "ca.pem" });
  const atespace = "ate-demo-counter";
  const origin = "https://127.0.0.1:8443";
  const { template, version } = sessionActorTemplate({ atespace, sessionOrigin: origin, packProject: project,
    images: { session: AGY_SESSION_IMAGE, checkout: AGY_DOCKER_CANDIDATE }, workerSelector: { workload: "counter" },
    resources: { cpuMillicores: 1000, memoryBytes: 805306368 } });
  // The image already contains the synthetic Git tree. Supply only the real UID and durable Session volumes.
  const [agent] = template.containers;
  template.containers = [agent!];
  agent!.volumeMounts = agent!.volumeMounts!.filter(mount => mount.name !== "workspace" && mount.name !== "trust");
  agent!.volumeMounts.push({ name: "trust", mountPath: "/run/ci-agent-identity" });
  agent!.env = [{ name: "CI_AGENT_SESSION_ORIGIN", value: origin }];
  template.volumes = template.volumes!.filter(volume => volume.name !== "workspace");
  const trust = template.volumes.find(volume => volume.name === "trust")!.systemInfo!;
  trust.dataSources = trust.dataSources.filter(source => source.actorMetadata);
  const route = { agentAddon: "addon-agy" as const, project, templateVersion: version, gitlabOrigin };
  const runs = new PrismaActorRunStore(db);
  const actors = new SubstrateActorService(runs, control);
  const models = new SubstrateSessionModelStore(db);
  const idle = new SubstrateSessionIdleStore(db);
  const boot = new SubstrateSessionBootStore(db);
  const capabilitySecret = randomBytes(32);
  const verify = substrateActorVerifier(issuer, undefined, SUBSTRATE_SESSION_AUDIENCE);
  const intake = Fastify();
  const claim = "/internal/substrate/claude/agy/auth";
  let authorization: string | undefined, claims = 0, starts = 0;
  intake.addHook("onResponse", async (request, reply) => {
    console.log("Session fixture", request.url, reply.statusCode);
    if (request.url === claim && reply.statusCode === 200) { claims++; authorization = request.headers.authorization; }
  });
  registerSubstrateSessionBoot(intake, { issuer, capabilitySecret, store: boot, async launch(binding) {
    const run = await runs.get(binding.sessionId);
    if (!run || run.progress.actorUid !== binding.actorUid) return;
    const actor = { ...run.actor, uid: binding.actorUid };
    const selected = await models.active(actor);
    if (selected?.bootId !== binding.bootId || !await sessionPackLease(db, actor, route)) return;
    return { origin, agentAddon: "addon-agy", agyOAuth: true, model: selected.model, inputRevision: 0 };
  } });
  registerSubstrateAgyOAuth(intake, { config, project, store, receipts: new SubstrateReviewReceipts(db),
    verify: substrateActorVerifier(issuer), session: { verify, authorizeOwner: async binding => binding.gitlabUserId === 1,
      active: async actor => await sessionPackLease(db, actor, route) ? models.active(actor) : undefined } });
  type Sample = { uid: string; action: string; pid?: string; started?: string; homes: number; pidGone?: boolean };
  const samples: Sample[] = [];
  intake.post("/fixture/sample", async (req, reply) => {
    const actor = await verify(req.headers.authorization?.slice(7) ?? "");
    const sample = req.body as Sample;
    if (!actor || actor.uid !== sample.uid) return reply.code(403).send();
    samples.push(sample);
    return reply.code(204).send();
  });
  const runtime = new NativeSubstrateSessionRuntime({
    project, agyTerminal: true, secondary: new Map(), sessions: store, actors, runs, idle, capabilitySecret,
    control: {
      getActor: control.getActor.bind(control),
      async checkpointActor(actor, signal) {
        // Keep the Actor alive until the stop observer has delivered its process and directory counts.
        const limit = AbortSignal.timeout(10_000);
        while (!samples.some(sample => sample.action === "stop")) await delay(100, undefined, { signal: limit });
        return control.checkpointActor(actor, signal);
      },
    },
    readEndpoint: async () => ({ origin: "https://127.0.0.1:18443", tls }),
    currentBoot: (id, session, actor) => boot.current(id, session, actor),
    reserveTeardown: owner => holdSubstrateSessionTeardown(db, owner),
    stageModel: binding => models.stage(binding),
    async plan(source, opening) {
      starts++;
      return { runId: opening.id, sessionId: opening.id, taskId: source.id, targetSha, actorTemplate: template.metadata,
        atespace, templateVersion: version, rules: [{ http: {
          hostnames: ["session.ate-project-tools.svc.cluster.local"], ports: { numbers: [8067] },
          effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
            actorJwt: { audiences: [SUBSTRATE_SESSION_AUDIENCE], expirationSeconds: "300" } }] },
        } }] };
    },
  });
  sessions.installSubstrateSessions(runtime);
  await control.createActorTemplate(template);
  await intake.listen({ host: AGY_HOST, port: 8067 });
  const sweep = createSubstrateActorSweep(db, actors, atespace, () => console.log("Actor collection deferred"));
  let firstBoot: string | undefined;
  return {
    async observe(sessionId: string, index: number) {
      const limit = AbortSignal.timeout(10_000);
      while (samples.length < index) await delay(100, undefined, { signal: limit });
      const run = await runs.get(sessionId);
      assert(run?.progress.state === "running" && run.progress.actorUid);
      const live = await control.getActor(run.actor);
      assert(live?.status.workerAssignment?.workerPodUid && live.metadata.uid === run.progress.actorUid);
      const model = await models.active(live.metadata);
      assert(model?.sessionId === sessionId && model.credentialId === credentialId && model.gitlabUserId === 1);
      assert.equal((await sessionPackLease(db, live.metadata, route))?.sessionId, sessionId);
      firstBoot ??= model.bootId;
      assert.equal(model.bootId, firstBoot);
      const sample = samples[index - 1]!;
      assert.equal(sample.uid, live.metadata.uid);
      assert.equal(sample.action, "resize");
      assert(sample.pid && sample.started && sample.homes === 1);
      assert.deepEqual(sample, samples[0]);
      assert.equal(starts, 1);
      assert.equal(claims, 1);
      console.log("Live AGY terminal", { sessionId, boot: model.bootId, ...sample, starts, claims });
    },
    async collect(sessionId: string, receipt: object) {
      const run = await runs.get(sessionId);
      assert(run?.progress.actorUid && authorization);
      const actor = { ...run.actor, uid: run.progress.actorUid };
      assert.deepEqual(samples[2], { uid: actor.uid, action: "stop", pidGone: true, homes: 0 });
      assert.equal((await intake.inject({ url: claim, headers: { authorization } })).statusCode, 403);
      assert.equal(await models.active(actor), undefined);
      assert.equal(await sessionPackLease(db, actor, route), undefined);
      assert(sessionSnapshot((await control.getActor(actor))!, actor.uid));
      const since = Date.now();
      console.log("Model and checkout leases closed, waiting for native collection", samples[2]);
      const limit = AbortSignal.timeout(240_000);
      do {
        await sweep(limit);
        if ((await runs.get(sessionId))?.progress.state === "released" && !await control.getActor(actor, limit)) break;
        await delay(3000, undefined, { signal: limit });
      } while (true);
      assert.equal(await db.substrateSessionModel.count({ where: { sessionId } }), 0);
      assert.equal(await db.substrateSessionIdle.count({ where: { sessionId, runClaimUntil: { gt: new Date() } } }), 0);
      assert.equal((await store.getCredential(credentialId))?.agent, "addon-agy");
      await control.deleteActorTemplate((await control.getActorTemplate(template.metadata))!.metadata);
      while (await control.getActorTemplate(template.metadata, limit)) await delay(500, undefined, { signal: limit });
      const result = { ...receipt, backend: "substrate", image: AGY_SESSION_IMAGE, bootId: firstBoot, starts, claims, samples,
        sameCliAndHome: true, claimAfterClose: 403, checkoutLease: false, modelRows: 0, liveObserverLeases: 0,
        snapshot: true, actorRemoved: true, lease: "released", templateRemoved: true, collectionMs: Date.now() - since };
      console.log(JSON.stringify(result));
      await writeFile(RUNNER_TEMP + "/agy-native.json", JSON.stringify(result, null, 2));
    },
    async dispose() {
      await runtime.detachAll();
      control.close();
      await intake.close();
      globalThis.fetch = original;
    },
  };
}
