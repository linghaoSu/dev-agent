import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient, type SubstrateMetadata, type SubstrateRef } from "../../packages/runner/src/substrate/control.ts";

const host = "receipt.sub-smoke.svc";
const origin = "https://" + host;
const ca = readFileSync(process.env.SMOKE_CA!);
const atespace = "ci-agent-smoke";
const templateRef = { atespace, name: "go-private-cache" };
const api = new SubstrateControlClient({
  address: "127.0.0.1:18443", authority: "api.ate-system.svc",
  caFile: process.env.SMOKE_CA, tokenFile: process.env.SMOKE_TOKEN, rpcTimeoutMs: 180_000,
});
const actors = new Map<string, SubstrateMetadata>();
type Evidence = { mode: string; requests: number; result?: string };

async function fixture(uid: string, method = "GET", body?: string): Promise<{ status?: number; evidence?: Evidence }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: 17070, servername: host, ca, path: "/actors/" + uid, method,
      timeout: 5000 }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, evidence: raw ? JSON.parse(raw) : undefined });
        } catch (error) { reject(error); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("Fixture response timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

async function launch(mode: "prepare" | "offline", sourceTag?: SubstrateRef) {
  const { metadata } = await api.createActor({ metadata: { atespace, name: "cache-" + mode }, actorTemplate: templateRef,
    ...(sourceTag && { sourceTag }) });
  actors.set(mode, metadata);
  assert.equal((await fixture(metadata.uid, "PUT", mode)).status, 204);
  const { actor } = await api.startActor(metadata, [{
    https: { hostnames: [host, host + ".cluster.local"], ports: { numbers: [443] } },
  }]);
  assert.equal(actor.metadata.uid, metadata.uid);
  assert.equal(actor.status.state, 2);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await fixture(metadata.uid);
    assert.equal(response.status, 200);
    if (response.evidence?.result) return { metadata, evidence: response.evidence };
    await delay(500);
  }
  assert.fail("No verified dependency receipt for " + mode);
}

let savedTag: SubstrateMetadata | undefined;
try {
  const template = await api.createActorTemplate({
    metadata: templateRef, workerSelector: { matchLabels: { "proof.ci-agent.dev/role": "hover-cache" } },
    resources: { limits: { cpuMillicores: "1000", memoryBytes: "1073741824" } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [{ name: "dependencies", durableDir: {} }, { name: "trust", systemInfo: { dataSources: [
      { actorMetadata: { items: [{ field: 3, path: "actor-uid" }] } },
      { trustBundle: { names: ["egress-mitm.ate.dev", "system-roots.ate.dev"], path: "roots.pem" } },
    ] } }],
    containers: [{
      name: "build", image: process.env.SMOKE_GO_IMAGE!, command: ["/usr/local/bin/cache-proof"],
      env: [{ name: "PROOF_ORIGIN", value: origin }, { name: "SSL_CERT_FILE", value: "/trust/roots.pem" }],
      volumeMounts: [{ name: "dependencies", mountPath: "/deps" }, { name: "trust", mountPath: "/trust" }],
    }],
  });
  const producer = await launch("prepare");
  assert.equal(producer.evidence.result, "prepared-dependency");
  assert.equal(producer.evidence.requests, 3, "Producer fetched .mod, .info and .zip from the synthetic proxy");
  const checkpoint = await api.checkpointActor(producer.metadata);
  assert.equal(checkpoint.metadata.uid, producer.metadata.uid);
  console.log(JSON.stringify({ event: "go-cache-producer-checkpoint-confirmed", actor: producer.metadata.uid,
    proxyRequests: producer.evidence.requests, template: template.metadata.uid }));
  const tagRef = { atespace, name: "verified-dependencies" };
  const tag = await api.createPrivateVolumeTag(tagRef, producer.metadata, template.metadata.uid);
  savedTag = tag.metadata;
  const persisted = await api.getTag(tagRef);
  assert.equal(persisted?.metadata.uid, tag.metadata.uid);
  assert.equal(persisted?.status?.snapshot?.durableSnapshot?.state, 2);
  await api.deleteActor(checkpoint.metadata);
  assert.equal(await api.getActor(producer.metadata), undefined);
  actors.delete("prepare");

  const borrower = await launch("offline", tagRef);
  assert.notEqual(borrower.metadata.uid, producer.metadata.uid);
  assert.equal((await api.getActor(borrower.metadata))?.sourceTag?.name, tagRef.name);
  assert.deepEqual(borrower.evidence, { mode: "offline", requests: 0, result: "restored-dependency" });
  console.log(JSON.stringify({ event: "substrate-two-actor-offline-go-cache-confirmed", producer: producer.metadata.uid,
    borrower: borrower.metadata.uid, tag: tag.metadata.uid, proxyRequests: [producer.evidence.requests, borrower.evidence.requests] }));
} finally {
  try {
    for (const actor of actors.values()) {
      const current = await api.getActor(actor);
      if (current?.metadata.uid === actor.uid) await api.deleteActor(current.metadata);
    }
    if (savedTag) await api.deleteTag(savedTag);
    const template = await api.getActorTemplate(templateRef);
    if (template) await api.deleteActorTemplate(template.metadata);
  } finally { api.close(); }
}
