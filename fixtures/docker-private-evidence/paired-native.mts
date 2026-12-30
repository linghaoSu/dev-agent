import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Agent, request } from "node:https";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import type { ExecuteSubstratePrivateQuestion } from "../../apps/server/src/ports/review-view-question.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateActorService } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import { PRIVATE_QUESTION_AUDIENCE } from "../../apps/server/src/runtime/substrate/private-question-template.ts";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { signedReviewActor } from "../../tests/helpers/signed-substrate-actor.ts";

export async function nativeRecovery(app: FastifyInstance, db: PrismaClient, image: string) {
  assert.equal(process.env.KUBECTL_CONTEXT, "kind-substrate-project-tools");
  assert.match(image, /^localhost:5001\/fixture\/private-recovery@sha256:[a-f0-9]{64}$/);
  const dir = process.env.RUNNER_TEMP + "/tool-identity";
  const read = (name: string) => readFileSync(dir + "/" + name);
  const router = new Agent({ ca: read("ca.pem"), cert: read("client.pem"), key: read("client.key"),
    servername: "atenet-router.ate-system.svc", keepAlive: true });
  const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
    tokenFile: dir + "/token", caFile: dir + "/ca.pem" });
  const runs = new PrismaActorRunStore(db);
  const service = new SubstrateActorService(runs, control);
  const template = { atespace: "ate-demo-counter", name: "private-recovery" };
  await control.createActorTemplate({
    metadata: template, workerSelector: { matchLabels: { workload: "counter" } },
    resources: { limits: { cpuMillicores: "1000", memoryBytes: "805306368" } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [{ name: "workspace", durableDir: {} }, { name: "identity", systemInfo: {
      dataSources: [{ actorMetadata: { items: [{ field: 3, path: "uid" }] } }] } }],
    containers: [{ name: "question", image, securityContext: { capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] } },
      volumeMounts: [{ name: "workspace", mountPath: "/workspace" }, { name: "identity", mountPath: "/run/identity" }] }],
  });
  const actorKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const receipts: Array<{ taskId: string; runId: string; actorUid: string; workerUid: string; signed: string;
    accepted: number; responses: number; sandbox: string; workerImageId: string; released?: boolean }> = [];
  let failure: unknown;
  const execute: ExecuteSubstratePrivateQuestion = async ({ taskId, runId, targetSha, signal, assertLive, settle }) => {
    const plan = { taskId, runId, targetSha, rules: [], actorTemplate: template, atespace: template.atespace, templateVersion: image };
    try {
      let run = await service.start(plan, signal, assertLive);
      while (run.progress.state === "starting") {
        await delay(300, undefined, { signal });
        run = await service.start(plan, signal, assertLive);
      }
      const live = await control.getActor(run.actor, signal);
      assert(live?.status.workerAssignment?.workerPodUid && live.metadata.uid === run.progress.actorUid);
      assert.deepEqual((await control.getActorEgressPolicy(run.actor, signal))?.rules, []);
      const actor = live.metadata;
      const workerUid = live.status.workerAssignment.workerPodUid;
      const kube = (...args: string[]) => JSON.parse(execFileSync("kubectl", ["get", ...args, "-o", "json"], { encoding: "utf8" }));
      const pod = kube("pods", "-A", "-l", "ate.dev/worker-pool").items.find(p => p.metadata.uid === workerUid);
      const worker = pod?.spec.containers.find(c => /\/ateworker-gvisor[:@]/.test(c.image));
      const ready = pod?.status.containerStatuses.find(c => c.name === worker?.name && c.ready);
      assert(ready?.imageID, "The assigned Pod must run the disposable cluster's gVisor worker");
      const workerImageId = ready.imageID;
      const { headers } = await signedReviewActor(actor, PRIVATE_QUESTION_AUDIENCE, actorKey);
      const exchange = (body?: object) => new Promise<any>((resolve, reject) => {
        const req = request("https://127.0.0.1:18443/turn", { signal, agent: router, method: body ? "POST" : "GET",
          headers: { "ate-target-actor": actor.atespace + "/" + actor.name, "content-type": "application/json" } }, res => {
          if (!body && [502, 503, 504].includes(res.statusCode!)) { res.resume(); return resolve(undefined); }
          if (res.statusCode !== 200) { res.resume(); return reject(new Error("Router status " + res.statusCode)); }
          json(res).then(resolve, reject);
        });
        req.on("error", reject).end(JSON.stringify(body));
      });
      let result, responses = 0;
      let turn = await exchange();
      for (;;) {
        if (turn) assert.equal(turn.uid, actor.uid);
        if (turn?.exit !== undefined) { assert.equal(turn.exit, 0); break; }
        if (!turn?.request) { await delay(120, undefined, { signal }); turn = await exchange(); continue; }
        const { method, url, payload, control, signature } = turn.request;
        const prefix = "/internal/substrate/private-question/";
        const kind = url.split("/").at(-1);
        assert(["input", "responses", "direction", "result"].includes(kind));
        assert.equal(url, prefix + (kind === "input" ? kind : runId + "/" + kind));
        assert.equal(method, kind === "result" ? "PUT" : "POST");
        if (kind !== "input") assert.match(signature, /^[A-Za-z0-9_-]{86}$/);
        const response = await app.inject({ method, url, payload, headers: { ...headers,
          ...(control && { "x-ci-agent-private-control": control }), ...(signature && { "x-ci-agent-signature": signature }) } });
        if (kind !== "direction") console.log("gVisor private question", { kind, status: response.statusCode });
        if (kind === "input") {
          assert.equal(response.statusCode, 200);
          assert.equal(response.json().actorUid, actor.uid);
          assert.equal(response.json().control, "steer-v1");
        }
        if (kind === "responses") assert.equal(++responses, 1);
        if (kind === "result") {
          assert.equal(result, undefined);
          assert.equal(response.statusCode, 204);
          result = JSON.parse(payload).status;
        }
        turn = await exchange({ status: response.statusCode, media: response.headers["content-type"], body: response.body });
      }
      assert(result && responses === 1 && await settle());
      receipts.push({ taskId, runId, actorUid: actor.uid, workerUid, workerImageId, sandbox: "gvisor", signed: result, accepted: 204, responses });
      // Leave one watcher tick between the signed failure and Actor teardown.
      if (result === "failed") await delay(1100);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const deadline = AbortSignal.timeout(45_000);
      const run = await service.cleanup(runId, deadline);
      if (run) {
        while (await control.getActor(run.actor, deadline)) await delay(250, undefined, { signal: deadline });
        assert.equal((await service.cleanup(runId, deadline))?.progress.state, "released");
        const receipt = receipts.at(-1);
        if (receipt?.runId === runId) receipt.released = true;
      }
    }
  };
  return { issuer: "https://identity.example.test", keySource: async () => actorKey.publicKey, execute, receipts,
    check() { if (failure) throw failure; },
    async close() {
      try {
        const current = await control.getActorTemplate(template);
        if (current) await control.deleteActorTemplate(current.metadata);
      } finally { router.destroy(); control.close(); }
    } };
}
