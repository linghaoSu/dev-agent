// The Kind cluster and client identity are owned by the project tools fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Agent, request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { parseSubstrateViewHoverInput, parseSubstrateViewHoverResult, supportsNativeVueWorkspace } from "../../apps/server/src/modules/review-view/hover-workload-contract.ts";
import { referencesRequestOf } from "../../apps/server/src/modules/review-view/hover-index.ts";
import { reviewStores } from "./review-store.mts";

const atespace = "ate-demo-counter";
const ref = (name: string) => ({ atespace, name });
const identity = process.env.RUNNER_TEMP + "/tool-identity";
const read = (path: string) => readFileSync(identity + "/" + path);

export async function nativeRunner(images: string[]) {
  assert.equal(process.env.KUBECTL_CONTEXT, "kind-substrate-project-tools");
  for (const image of images) assert.match(image, /^localhost:5001\/fixture\/dev-agent-substrate-vue-hover-durable@sha256:[a-f0-9]{64}$/);
  const router = new Agent({ ca: read("ca.pem"), cert: read("client.pem"), key: read("client.key"),
    servername: "atenet-router.ate-system.svc", keepAlive: true });
  const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
    tokenFile: identity + "/token", caFile: identity + "/ca.pem" });
  const templates = new Map();
  for (const [i, image] of images.entries()) {
    const template = await control.createActorTemplate({
      metadata: ref("vue-definition-" + i), workerSelector: { matchLabels: { workload: "counter" } },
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
    templates.set(image, template.metadata);
  }
  const stores = reviewStores(control, atespace, templates, remove);

  async function remove(kind: "Tag" | "ActorTemplate", name: string, expectedUid?: string) {
    const signal = AbortSignal.timeout(45_000);
    const read = () => control[`get${kind}`](ref(name), signal);
    const live = await read();
    if (expectedUid) assert.equal(live?.metadata.uid, expectedUid);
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
    async extract(record, config, targets, remaining, signal) {
      const name = record.id;
      const { actor, sourceCache: source, digest, finish } = await stores.start(record, signal);
      record.actorUid = actor.metadata.uid;
      assert.ok(actor.status.workerAssignment?.workerPodUid, "no worker assigned to the Actor");
      record.workerUid = actor.status.workerAssignment.workerPodUid;
      assert.deepEqual((await control.getActorEgressPolicy(actor.metadata, signal))?.rules, []);
      if (source) {
        assert.equal(actor.sourceTag?.name, source.name);
        assert.equal((await control.getTag(source, signal))?.metadata.uid, source.uid);
        record.restoredTag = source.uid;
      }
      const input = parseSubstrateViewHoverInput({ runId: name, repositoryUrl: "https://git.example.test/" + record.project.pathWithNamespace + ".git",
        targets, baseSha: record.baseSha, headSha: record.headSha, ...referencesRequestOf(config),
        budgetMs: Math.min(285_000, remaining), maxTokensPerFile: config.maxTokensPerFile, fullFileMaxLines: config.fullFileMaxLines,
        ...(source && { preparedCache: { language: "vue", startSha: record.baseSha, dependencyDigest: digest } }),
      }, "https://git.example.test", supportsNativeVueWorkspace);
      assert.ok(input);
      while (!(await call(actor.metadata, signal))) await delay(250, undefined, { signal });
      let status = await call(actor.metadata, signal, input);
      while (status?.state !== "done") {
        await delay(300, undefined, { signal });
        status = await call(actor.metadata, signal);
      }
      const { digest: dependencyDigest, prewarm, archives, events, output } = status.receipt;
      Object.assign(record, { dependencyDigest, archives, events, workspaceRemoved: true });
      const parsed = parseSubstrateViewHoverResult(output, input);
      assert.ok(parsed?.status === "ready", "invalid native extractor result");
      await finish(prewarm);
      return parsed.result;
    },
    release: stores.release,
    async close() {
      try { return await stores.retire(); }
      finally {
        try { for (const template of templates.values()) await remove("ActorTemplate", template.name, template.uid); }
        finally { router.destroy(); control.close(); }
      }
    },
  };
}
