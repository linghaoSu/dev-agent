// The Kind cluster and client identity are owned by the project tools fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Agent, request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { parseSubstrateViewHoverInput, parseSubstrateViewHoverResult, supportsNativeVueWorkspace } from "../../apps/server/src/modules/review-view/hover-workload-contract.ts";
import { referencesRequestOf } from "../../apps/server/src/modules/review-view/hover-index.ts";

const atespace = "ate-demo-counter";
const ref = (name: string) => ({ atespace, name });
const identity = process.env.RUNNER_TEMP + "/tool-identity";
const read = (path: string) => readFileSync(identity + "/" + path);

export async function nativeRunner(image: string) {
  assert.equal(process.env.KUBECTL_CONTEXT, "kind-substrate-project-tools");
  assert.match(image, /^localhost:5001\/fixture\/vue-definition@sha256:[a-f0-9]{64}$/);
  const router = new Agent({ ca: read("ca.pem"), cert: read("client.pem"), key: read("client.key"),
    servername: "atenet-router.ate-system.svc", keepAlive: true });
  const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
    tokenFile: identity + "/token", caFile: identity + "/ca.pem" });
  const template = await control.createActorTemplate({
    metadata: ref("vue-definition"), workerSelector: { matchLabels: { workload: "counter" } },
    // The pinned counter worker has 1 GiB total, including runtime overhead.
    resources: { limits: { cpuMillicores: "1000", memoryBytes: String(768 * 1024 ** 2) } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [{ name: "cache", durableDir: {} }, { name: "identity", systemInfo: { dataSources: [
      { actorMetadata: { items: [{ field: 3, path: "uid" }] } },
    ] } }],
    containers: [{ name: "vue", image, securityContext: { capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] } },
      volumeMounts: [{ name: "cache", mountPath: "/cache" },
      { name: "identity", mountPath: "/run/identity" }] }],
  });

  async function remove(kind: "Actor" | "Tag" | "ActorTemplate", name: string) {
    const signal = AbortSignal.timeout(45_000);
    const read = () => control[`get${kind}`](ref(name), signal);
    const live = await read();
    if (live) await control[`delete${kind}`](live.metadata, signal);
    while (await read()) await delay(250, undefined, { signal });
  }

  async function call(actor, signal, input?) {
    return new Promise((resolve, reject) => {
      const req = request("https://127.0.0.1:18443/", { method: input ? "POST" : "GET", agent: router, signal,
        headers: { "ate-target-actor": atespace + "/" + actor.name, "content-type": "application/json" },
      }, response => {
        const chunks = [];
        response.on("error", reject).on("data", chunk => chunks.push(chunk)).on("end", () => {
          if (!input && [502, 503, 504].includes(response.statusCode!)) return resolve(undefined);
          try {
            assert.equal(response.statusCode, 200);
            const status = JSON.parse(Buffer.concat(chunks).toString());
            assert.equal(status.uid, actor.uid);
            assert.notEqual(status.state, "failed", status.failure);
            resolve(status);
          } catch (error) { reject(error); }
        });
      });
      req.on("error", reject).end(input && JSON.stringify(input));
    });
  }

  return {
    async extract(record, config, targets, remaining, source, signal) {
      const name = record.id;
      const actor = await control.createActor({ metadata: ref(name), actorTemplate: template.metadata,
        ...(source && { sourceTag: ref(source.name) }) }, signal);
      record.actorUid = actor.metadata.uid;
      const run = await control.startActor(actor.metadata, [], signal);
      assert.equal(run.actor.metadata.uid, actor.metadata.uid);
      assert.ok(run.actor.status.workerAssignment?.workerPodUid, "no worker assigned to the Actor");
      record.workerUid = run.actor.status.workerAssignment.workerPodUid;
      assert.deepEqual((await control.getActorEgressPolicy(actor.metadata, signal))?.rules, []);
      if (source) {
        assert.equal(run.actor.sourceTag?.name, source.name);
        assert.equal((await control.getTag(source, signal))?.metadata.uid, source.uid);
        record.restoredTag = source.uid;
      }
      const input = parseSubstrateViewHoverInput({ runId: name, repositoryUrl: "https://git.example.test/fixture/vue.git",
        targets, baseSha: record.baseSha, headSha: record.headSha, ...referencesRequestOf(config),
        budgetMs: Math.min(285_000, remaining), maxTokensPerFile: config.maxTokensPerFile, fullFileMaxLines: config.fullFileMaxLines,
        ...(source && { preparedCache: { language: "vue", startSha: record.baseSha, dependencyDigest: source.digest } }),
      }, "https://git.example.test", supportsNativeVueWorkspace);
      assert.ok(input);
      while (!(await call(actor.metadata, signal))) await delay(250, undefined, { signal });
      let status = await call(actor.metadata, signal, input);
      while (status?.state !== "done") {
        await delay(300, undefined, { signal });
        status = await call(actor.metadata, signal);
      }
      const { digest, archives, events, output } = status.receipt;
      Object.assign(record, { dependencyDigest: digest, archives, events, workspaceRemoved: true });
      const parsed = parseSubstrateViewHoverResult(output, input);
      assert.ok(parsed?.status === "ready", "invalid native extractor result");
      return parsed.result;
    },
    async publish(record, name) {
      const signal = AbortSignal.timeout(90_000);
      const source = { ...ref(record.id), uid: record.actorUid };
      await control.checkpointActor(source, signal);
      const tag = await control.createPrivateVolumeTag(ref(name), source, template.metadata.uid, signal);
      assert.equal(tag.status?.snapshot?.fidelity, 1);
      record.savedTag = tag.metadata.uid;
      return { ...tag.metadata, digest: record.dependencyDigest };
    },
    remove,
    async close() {
      try { await remove("ActorTemplate", template.metadata.name); }
      finally { router.destroy(); control.close(); }
    },
  };
}
