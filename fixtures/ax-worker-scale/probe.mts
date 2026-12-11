import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { createRequire } from "node:module";
import { registerAxWorkerPoolScaleRoute } from "/app/apps/server/src/http/ax-worker-pool-scale.ts";
import { createAxWorkerPoolOperator } from "/app/apps/server/src/runtime/ax/worker-pool-operator.ts";
import { workerPoolScalePath } from "/app/apps/server/src/runtime/ax/worker-pool-scale.ts";

const dir = "/fixture-config";
const Fastify = createRequire("/app/apps/server/package.json")("fastify");
const caFile = `${dir}/ca.pem`;
const origin = readFileSync(`${dir}/origin`, "utf8").trim();
const kubeToken = `${dir}/read.token`;
const ref = { namespace: "scoped", name: "pool" };
const scalePath = workerPoolScalePath(ref);
const path = `${dir}/operator.json`;
writeFileSync(path, JSON.stringify({ pools: [{ ...ref, maxReplicas: 8 }],
  kubernetes: { origin, caFile, tokenFile: kubeToken }, kubernetesScaleTokenFile: `${dir}/write.token`,
  substrate: { address: "localhost:12443", caFile, tokenFile: `${dir}/unused-relay.token` },
}));

const { operator, close } = createAxWorkerPoolOperator(path, { atespace: "fixture", db: { $queryRaw: async () => [] },
  client: { getTask: async () => undefined } });
const writer = operator.scale!;
const app = Fastify();
const events: Array<{ operationId: string; state: string }> = [];
const scaleObject = (meta: { uid: string; resourceVersion: string }, replicas: number) => ({ apiVersion: "autoscaling/v1", kind: "Scale",
  metadata: { ...ref, ...meta }, spec: { replicas } });
const read = () => operator.getPool(ref, AbortSignal.timeout(5_000));
const kubeScale = (body?: object) => writer.transport({ path: scalePath, signal: AbortSignal.timeout(5_000), body });
const putAsReader = (body: object) => new Promise<number>((resolve, reject) => {
  const json = JSON.stringify(body);
  const call = request(new URL(scalePath, origin), { method: "PUT", ca: readFileSync(caFile), signal: AbortSignal.timeout(5_000), headers: {
    authorization: `Bearer ${readFileSync(kubeToken, "utf8").trim()}`, "content-type": "application/json", "content-length": Buffer.byteLength(json),
  } }, response => { response.resume(); resolve(response.statusCode ?? 0); });
  call.once("error", reject);
  call.end(json);
});

try {
  const original = await read();
  assert(original.resourceVersion);
  assert.equal(original.desiredReplicas, 3);
  const scale = await kubeScale();
  assert.equal(scale.status, 200);
  const { uid, resourceVersion } = (scale.body as { metadata: { uid: string; resourceVersion: string } }).metadata;
  const metadata = { uid, resourceVersion };
  assert.equal(metadata.uid, original.uid);
  assert.equal(metadata.resourceVersion, original.resourceVersion);
  assert.equal(await putAsReader(scaleObject(metadata, 8)), 403);
  const other = await writer.transport({ path: workerPoolScalePath({ ...ref, name: "outside" }), signal: AbortSignal.timeout(5_000) });
  assert.equal(other.status, 403);

  registerAxWorkerPoolScaleRoute(app, { isSystemManager: () => true }, async (_request, scope, state) => {
    events.push({ operationId: scope.operationId, state });
    if (state === "requested" && scope.targetReplicas === 6) {
      const observed = await read();
      assert(observed.resourceVersion);
      const intervening = await kubeScale(scaleObject({ uid: observed.uid, resourceVersion: observed.resourceVersion }, 5));
      assert.equal(intervening.status, 200);
    }
  }, writer);
  const send = (targetReplicas: number, scaleResourceVersion: string) => app.inject({ method: "PUT",
    url: "/api/system/ax/worker-pools/scoped/pool/scale", payload: { poolUid: original.uid, scaleResourceVersion, targetReplicas } });
  const accepted = await send(4, original.resourceVersion);
  assert.equal(accepted.statusCode, 202);
  const result = accepted.json();
  assert.equal(result.state, "accepted");
  assert.equal(result.desiredReplicas, 4);
  assert.notEqual(result.scaleResourceVersion, original.resourceVersion);
  assert.deepEqual(events, [{ operationId: result.operationId, state: "requested" }, { operationId: result.operationId, state: "accepted" }]);
  assert.equal((await kubeScale(scaleObject(metadata, 8))).status, 409);
  const conflicted = await send(6, result.scaleResourceVersion);
  assert.equal(conflicted.statusCode, 409);
  const conflict = conflicted.json();
  assert.equal(conflict.code, "AX_WORKER_POOL_CHANGED");
  assert.deepEqual(events.slice(2), [{ operationId: conflict.operationId, state: "requested" }, { operationId: conflict.operationId, state: "conflict" }]);
  assert.equal((await read()).desiredReplicas, 5);
  console.log("Packaged writer reached Kubernetes v1.36.1 over HTTPS. Named read/write accounts were distinct, the stale scale PUT returned 409, and the requested target and audit intent retained the same operation ID.");
} finally {
  await app.close();
  close();
}
