// Native Substrate v1.1.0, in the job's disposable Kind cluster only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createSubstrateProjectTools } from "../../apps/server/src/runtime/substrate/project-tools.ts";
import { SubstrateControlClient, type SubstrateMetadata } from "../../packages/runner/src/substrate/control.ts";
import { verifyToolScenario } from "../project-tools/scenario.mts";
import { verifyToolWait } from "../project-tools/wait.mts";

const { RUNNER_TEMP, KUBECTL_CONTEXT, KUBECONFIG, GITHUB_ACTIONS, SUBSTRATE_REVISION } = process.env;
assert.equal(GITHUB_ACTIONS, "true");
assert.equal(KUBECTL_CONTEXT, "kind-substrate-project-tools");
assert.equal(KUBECONFIG, RUNNER_TEMP + "/project-tools.kubeconfig");
const identity = RUNNER_TEMP + "/tool-identity";
const host = "tool-feed.ate-project-tools.svc.cluster.local";
const registry = "localhost:5001";
const native = { actors: [] as SubstrateMetadata[], tags: [] as SubstrateMetadata[] };
const snapshots: object[] = [];
let offline = 0;
let staging = true;
let registryReads = 0;
const emit = (event: object) => console.log(JSON.stringify(event));

// Use real Control responses throughout, including the deliberately lost Tag.
class RecordingControl extends SubstrateControlClient {
  dropNextTag = false;
  override async createActor(...args: Parameters<SubstrateControlClient["createActor"]>) {
    const actor = await super.createActor(...args);
    native.actors.push(actor.metadata);
    return actor;
  }
  override async startActor(...args: Parameters<SubstrateControlClient["startActor"]>) {
    const result = await super.startActor(...args);
    if (!result.actor.sourceTag) emit({ event: "clean-actor", actorUid: result.actor.metadata.uid });
    if (!args[1].length) {
      assert.ok(result.actor.sourceTag);
      const policy = await this.getActorEgressPolicy(args[0], args[2]);
      assert.deepEqual(policy?.rules, []);
      offline++;
    }
    if (!staging) assert.ok(result.actor.sourceTag, "reuse must not perform a clean installation");
    return result;
  }
  override async checkpointActor(...args: Parameters<SubstrateControlClient["checkpointActor"]>) {
    const actor = await super.checkpointActor(...args);
    const snapshot = actor.status.snapshots?.find(s => s.generation === actor.status.lastAssignedGeneration);
    emit({ event: "checkpoint", fidelity: snapshot?.fidelity, generation: snapshot?.generation,
      durableState: snapshot?.durableSnapshot?.state, actorUid: actor.metadata.uid });
    assert.equal(snapshot?.fidelity, 2);
    return actor;
  }
  override async createPrivateRootfsTag(...args: Parameters<SubstrateControlClient["createPrivateRootfsTag"]>) {
    const tag = await super.createPrivateRootfsTag(...args);
    native.tags.push(tag.metadata);
    snapshots.push({ tagUid: tag.metadata.uid, actorUid: args[1].uid, templateUid: args[2],
      fidelity: tag.status?.snapshot?.fidelity, snapshot: tag.status?.snapshot?.uuid });
    if (this.dropNextTag) {
      this.dropNextTag = false;
      const limit = AbortSignal.timeout(30_000);
      await this.deleteTag(tag.metadata, limit);
      while (await this.getTag(tag.metadata, limit)) await delay(500, undefined, { signal: limit });
      emit({ event: "removed-before-restore", tagUid: tag.metadata.uid, actorUid: args[1].uid });
    }
    return tag;
  }
  async confirmRemoval() {
    const limit = AbortSignal.timeout(45_000);
    for (;;) {
      const actors = await Promise.all(native.actors.map(ref => this.getActor(ref, limit)));
      const tags = await Promise.all(native.tags.map(ref => this.getTag(ref, limit)));
      if (!actors.some(Boolean) && !tags.some(Boolean)) return;
      await delay(1000, undefined, { signal: limit });
    }
  }
}

// Kind maps localhost:5001 to a private HTTP registry on its bridge. Expose
// just its read endpoints over TLS for the production manifest resolver.
const gate = createServer({ cert: await readFile(identity + "/registry.pem"), key: await readFile(identity + "/registry.key") },
  (req, res) => {
    if (!staging || !["HEAD", "GET"].includes(req.method!) || !req.url?.startsWith("/v2/")) {
      return res.writeHead(403).end();
    }
    registryReads++;
    const upstream = request({ hostname: "127.0.0.1", port: 5001, path: req.url, method: req.method,
      headers: { accept: req.headers.accept ?? "*/*" } }, reply => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.writeHead(502).end());
    upstream.end();
  });
await once(gate.listen(0, "127.0.0.1"), "listening");
const address = gate.address();
assert.ok(address && typeof address !== "string");
const httpsRegistry = "127.0.0.1:" + address.port;
process.env.SSL_CERT_FILE = identity + "/registry.pem";
const tls = { ca: await readFile(identity + "/ca.pem"), cert: await readFile(identity + "/client.pem"),
  key: await readFile(identity + "/client.key"), servername: "atenet-router.ate-system.svc" };
const control = new RecordingControl({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
  tokenFile: identity + "/token", caFile: identity + "/ca.pem" });
try {
  const backend = createSubstrateProjectTools({
    control, atespace: "ate-demo-counter", platform: "linux/amd64", workerSelector: { workload: "counter" },
    resources: { cpuMillicores: 1000, memoryBytes: 536870912 },
    helperImage: process.argv[2],
    rules: [{ http: { hostnames: [host], ports: { numbers: [8080] } } }],
    async readEndpoint() { return { origin: "https://127.0.0.1:18443", tls }; },
  });
  const resolve = backend.resolve;
  backend.resolve = async input => {
    assert.ok(input.image.startsWith(registry + "/fixture/"));
    const result = await resolve({ ...input, image: input.image.replace(registry, httpsRegistry) });
    // Address the very same digest by its worker-visible registry name.
    return { digest: result.digest, baseId: result.baseId.replace(httpsRegistry, registry) };
  };
  process.env.FIXTURE_SECRET = "synthetic";
  const deadline = process.env.VERIFY_TOOL_DEADLINE === "true";
  const evidence = deadline ? await verifyToolWait(backend, {
    kind: "substrate", cli: process.argv[3], image: registry + "/fixture/go:current",
    async inspect(name, uid) {
      const actor = await control.getActor({ atespace: "ate-demo-counter", name }, AbortSignal.timeout(10_000));
      assert(actor?.metadata.uid === uid && actor.status.state === 2 && actor.status.workerAssignment);
      const { workerPod, workerPodUid, workerNamespace } = actor.status.workerAssignment;
      const { stdout } = await promisify(execFile)("kubectl", ["--context", KUBECTL_CONTEXT!, "-n", workerNamespace,
        "get", "pod", workerPod, "-o", "json"], { timeout: 10_000 });
      const pod = JSON.parse(stdout);
      assert.equal(pod.metadata.uid, workerPodUid);
      const image = pod.spec.containers.find((c: { image: string }) => /\/ateworker-gvisor[:@]/.test(c.image));
      const worker = pod.status.containerStatuses.find((c: { name: string; ready: boolean }) => c.ready && c.name === image?.name);
      assert(worker?.imageID);
      return { workerPodUid, workerImageId: worker.imageID, status: "running" };
    },
  }) : await verifyToolScenario(backend, {
    kind: "substrate", cli: process.argv[3], image: registry + "/fixture/go:current", helmImage: registry + "/fixture/helm:current",
    dropNextRootfsTag() { control.dropNextTag = true; },
    installLint: [
      "curl --fail --silent --max-time 30 http://" + host + ":8080/lint.deb -o /tmp/lint.deb",
      "dpkg -i /tmp/lint.deb",
      "rm /tmp/lint.deb",
    ].join("\n"),
    async disconnect() {
      assert.ok(registryReads > 0);
      staging = false;
      await promisify(execFile)("kubectl", ["--context", KUBECTL_CONTEXT!, "-n", "ate-project-tools", "delete",
        "service/tool-feed", "pod/tool-feed", "--timeout=40s", "--grace-period=1"]);
      emit({ event: "source-removed", snapshots: snapshots.length });
    },
  });
  assert.equal(snapshots.length, deadline ? 1 : 5);
  assert.ok(offline >= (deadline ? 1 : 6), "expected offline verification");
  await control.confirmRemoval();
  const receipt = { backend: "Substrate", revision: SUBSTRATE_REVISION, sandbox: "gVisor", transport: "router mTLS",
    snapshots, offlineVerifications: offline, actorCount: native.actors.length, allActorsAndTagsRemoved: true, evidence };
  await writeFile(RUNNER_TEMP + "/tool-receipt/substrate-project-tools.json", JSON.stringify(receipt, null, 2));
  emit({ event: "verified", snapshots: snapshots.length, offline, actors: native.actors.length });
} finally {
  gate.close();
  gate.closeAllConnections();
  control.close();
}
