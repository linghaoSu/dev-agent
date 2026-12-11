import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient, type SubstrateActor } from "../../packages/runner/src/substrate/control.ts";
import { buildReviewActorTemplate } from "../../apps/server/src/runtime/substrate/review-template.ts";

const host = "receipt.sub-smoke.svc";
const origin = "https://" + host;
const atespace = "ci-agent-smoke";
const name = "manager-proof";
const runId = "manager-proof";
const targetSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const caFile = process.env.SMOKE_CA!;
const path = "/fixture/" + process.env.SMOKE_NONCE;
const api = new SubstrateControlClient({
  address: "127.0.0.1:18443", authority: "api.ate-system.svc", caFile,
  tokenFile: process.env.SMOKE_TOKEN, rpcTimeoutMs: 180_000,
});

function kubectl(args: string[], timeout = 12_000) {
  return execFileSync("kubectl", ["--context", "kind-ci-agent-smoke", "-n", "ate-system", ...args], {
    timeout, encoding: "utf8",
  }).trim();
}

function placement(actor: SubstrateActor, expectedPool: string, expectedNode: string) {
  const assignment = actor.status.workerAssignment;
  assert.ok(assignment?.workerPodUid);
  assert.equal(assignment.workerPool, expectedPool);
  assert.equal(assignment.workerNamespace, "ate-system");
  const pod = JSON.parse(kubectl(["get", "pod", assignment.workerPod, "-o", "json"]));
  assert.equal(pod.metadata.uid, assignment.workerPodUid);
  assert.equal(pod.spec.nodeName, expectedNode);
  return { pod: assignment.workerPod, workerUid: assignment.workerPodUid, node: pod.spec.nodeName };
}

async function fixture(method: string, body?: object): Promise<{ status?: number; evidence?: unknown }> {
  return new Promise((resolve, reject) => {
    const requestBody = body ? JSON.stringify(body) : undefined;
    const req = request({
      hostname: "127.0.0.1", servername: host, port: 17070, ca: readFileSync(caFile), path, method,
      timeout: 5000, headers: requestBody ? { "content-type": "application/json" } : undefined,
    }, res => {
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
    req.on("timeout", () => req.destroy(new Error("Fixture request timed out")));
    req.on("error", reject);
    req.end(requestBody);
  });
}

const { template } = buildReviewActorTemplate({
  atespace, workerSelector: { "proof.ci-agent.dev/role": "review-manager" },
  resources: { cpuMillicores: 1000, memoryBytes: 1073741824 }, reviewOrigin: origin,
  images: { codex: process.env.SMOKE_RUNNER!, checkout: process.env.SMOKE_NODE!, manager: process.env.SMOKE_MANAGER! },
});
const checkoutReceipt = JSON.stringify({ runId, targetSha, baseSha, state: "ready" });
const checkout = `import { writeFileSync, renameSync } from 'node:fs';
const file = '/run/ci-agent-checkout/checkout.json';
writeFileSync(file + '.tmp', ${JSON.stringify(checkoutReceipt)}, { mode: 0o444 });
renameSync(file + '.tmp', file);
setInterval(() => {}, 30_000);`;
template.containers = template.containers.map(container => {
  if (container.name === "management") {
    const probe = `const fetchOrig = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const host = new URL(url).host;
  try {
    const response = await fetchOrig(url, options);
    console.error("fixture-fetch", host, options?.method ?? "GET", response.status);
    return response;
  } catch (error) {
    console.error("fixture-fetch", host, options?.method ?? "GET", error.cause?.code ?? error.name);
    throw error;
  }
};`;
    const diagnostics = Buffer.from(probe).toString("base64");
    return { ...container, env: [...(container.env ?? []), {
      name: "NODE_OPTIONS", value: "--import=data:text/javascript;base64," + diagnostics,
    }] };
  }
  const runner = container.name === "coding-agent";
  return {
    ...container, command: ["/usr/local/bin/node", "--input-type=module", "-e"],
    args: runner ? [
      readFileSync(new URL("./runner.mjs", import.meta.url), "utf8"), origin,
      readFileSync(new URL("./peer.mjs", import.meta.url), "utf8"), origin + path,
    ] : [checkout],
  };
});
const ref = { atespace, name };
let uid: string | undefined;
try {
  await api.createActorTemplate(template);
  const actor = await api.createActor({ metadata: ref, actorTemplate: template.metadata });
  uid = actor.metadata.uid;
  assert.ok(uid);
  const bind = await fixture("PUT", {
    actorName: name, actorUid: uid, atespace, runId, targetSha, baseSha, targetBranch: "main",
    repositoryUrl: `${origin}/synthetic.git`, prompt: "Synthetic review signature proof",
  });
  assert.equal(bind.status, 204);
  const started = await api.startActor(actor.metadata, [{
    // Pod DNS resolves the short TLS SNI through its fully qualified alias.
    https: { hostnames: [host, `${host}.cluster.local`], ports: { numbers: [443] }, effects: { replaceHeaders: [{
      header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: ["dev-agent-substrate-run-v1"], expirationSeconds: "300" },
    }] } },
  }]);
  assert.equal(started.actor.metadata.uid, uid);
  assert.equal(started.actor.status.state, 2);
  const original = placement(started.actor, "ci-agent-proof-a", "ci-agent-smoke-worker");
  let parked: { readyToSuspend?: boolean; accepted?: unknown } | undefined;
  const parkingDeadline = Date.now() + 120_000;
  while (Date.now() < parkingDeadline && !parked?.readyToSuspend) {
    const response = await fixture("GET");
    assert.equal(response.status, 200);
    parked = response.evidence as typeof parked;
    if (!parked?.readyToSuspend) await delay(1000);
  }
  assert.equal(parked?.readyToSuspend, true, "Manager registered before first Runner health check");
  assert.equal(parked?.accepted, undefined, "First boot did not complete a review");
  execFileSync(process.env.SMOKE_ATE!, [
    "suspend", "actor", name, "--atespace", atespace, "--token-file", process.env.SMOKE_TOKEN!, "--mode=sync",
  ], { timeout: 180_000, stdio: "inherit" });
  const suspended = await api.getActor(ref);
  assert.equal(suspended?.metadata.uid, uid);
  assert.equal(suspended?.status.state, 4, "Actor suspended after durable checkpoint");
  assert.ok(!suspended?.status.workerAssignment?.workerPodUid);
  kubectl(["patch", "workerpool", "ci-agent-proof-b", "--type=merge", "-p", '{"spec":{"replicas":1}}']);
  execFileSync("bash", [process.env.SMOKE_WAIT_WORKER!, "ci-agent-proof-b"], {
    timeout: 195_000, stdio: "inherit",
  });
  kubectl(["patch", "workerpool", "ci-agent-proof-a", "--type=merge", "-p", '{"spec":{"replicas":0}}']);
  kubectl(["wait", "--for=delete", "pod/" + original.pod, "--timeout=150s"], 160_000);
  assert.equal((await fixture("POST")).status, 204);
  const resumed = await api.resumeActor(ref);
  assert.equal(resumed.actor.metadata.uid, uid);
  assert.equal(resumed.actor.status.state, 2);
  const recovered = placement(resumed.actor, "ci-agent-proof-b", "ci-agent-smoke-worker2");
  assert.notEqual(recovered.workerUid, original.workerUid);
  let evidence: { accepted?: unknown } | undefined;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !evidence?.accepted) {
    const response = await fixture("GET");
    assert.equal(response.status, 200);
    evidence = response.evidence as typeof evidence;
    if (!evidence?.accepted) await delay(1000);
  }
  assert.deepEqual(evidence, {
    actorUid: uid, keyBound: true, readyToSuspend: true, rebound: true, accepted: {
      targetSha, status: "completed", review: {
        changeSummary: "uid1000-discovery200-key409-unsigned403-invalid403-private-paths-denied", comments: [],
      },
    },
  });
  console.log(JSON.stringify({
    event: "gvisor-manager-reused-key-across-kubernetes-worker-nodes",
    managerImage: process.env.SMOKE_MANAGER, original, recovered, ...evidence,
  }));
} catch (error) {
  if (uid && process.env.SMOKE_ATE) {
    for (const container of ["management", "gitlab-checkout", "coding-agent"]) {
      try {
        execFileSync(process.env.SMOKE_ATE, [
          "--token-file", process.env.SMOKE_TOKEN!, "logs", "actor", name, "--atespace", atespace, "--container", container,
        ], { timeout: 10_000, stdio: "inherit" });
      } catch { console.error("Synthetic Actor logs unavailable", container); }
    }
  }
  throw error;
} finally {
  try {
    const current = uid && await api.getActor(ref);
    if (current) {
      assert.equal(current.metadata.uid, uid);
      await api.deleteActor(current.metadata);
      assert.equal(await api.getActor(ref), undefined);
    }
  } finally {
    api.close();
  }
}
