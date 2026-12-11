import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { buildReviewActorTemplate } from "../../apps/server/src/runtime/substrate/review-template.ts";

const host = "receipt.sub-smoke.svc";
const origin = "https://" + host;
const atespace = "ci-agent-smoke";
const name = "profile-reference-proof";
const runId = name;
const caFile = process.env.SMOKE_CA!;
const path = "/fixture/" + process.env.SMOKE_NONCE;
const api = new SubstrateControlClient({
  address: "127.0.0.1:18443", authority: "api.ate-system.svc", caFile,
  tokenFile: process.env.SMOKE_TOKEN, rpcTimeoutMs: 180_000,
});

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
  resources: { cpuMillicores: 1000, memoryBytes: 1073741824 }, reviewOrigin: origin, projectReferenceOrigin: origin,
  images: { codex: process.env.SMOKE_RUNNER!, checkout: process.env.SMOKE_CHECKOUT!, manager: process.env.SMOKE_MANAGER! },
});
const probe = readFileSync(new URL("./manager-diagnostics.mjs", import.meta.url)).toString("base64");
template.containers = template.containers.map(container => container.name === "management" ? {
  ...container, env: [...(container.env ?? []), {
    name: "NODE_OPTIONS", value: "--import=data:text/javascript;base64," + probe,
  }],
} : container);
const ref = { atespace, name };
let uid: string | undefined;
try {
  const fixtureSource = await fixture("GET");
  const { targetSha } = fixtureSource.evidence as { targetSha: string };
  assert.equal(fixtureSource.status, 200);
  assert.match(targetSha, /^[a-f0-9]{40}$/);
  await api.createActorTemplate(template);
  const actor = await api.createActor({ metadata: ref, actorTemplate: template.metadata });
  uid = actor.metadata.uid;
  assert.ok(uid);
  const bind = await fixture("PUT", {
    actorName: name, actorUid: uid, atespace, runId, targetSha, baseSha: targetSha, targetBranch: "main",
    workspaceKind: "project-reference", repositoryUrl: `${origin}/reference.git`, prompt: "Synthetic project notice proof",
    changeNotice: { projectId: 1, projectPath: "fixture/reference", mergeRequestIid: 8, inputJson: JSON.stringify({
      mergeRequest: { iid: 8 }, changes: [{ changeId: "fixture:api" }],
    }) },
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
  type Outcome = { keyBound?: boolean; accepted?: { targetSha: string; status: string; draft?: string } };
  let outcome: Outcome | undefined;
  const finish = Date.now() + 120_000;
  while (Date.now() < finish && !outcome?.accepted) {
    const response = await fixture("GET");
    outcome = response.evidence as Outcome;
    assert.equal(response.status, 200);
    if (!outcome.accepted) await delay(1000);
  }
  assert.equal(outcome?.keyBound, true);
  assert.equal(outcome?.accepted?.targetSha, targetSha);
  if (outcome?.accepted?.status === "failed") {
    const failure = outcome.accepted as { exitCode?: number };
    console.error("Synthetic result exit", Number.isSafeInteger(failure.exitCode) ? failure.exitCode : "unavailable");
  }
  assert.equal(outcome?.accepted?.status, "profile-draft");
  assert.deepEqual(JSON.parse(outcome?.accepted?.draft ?? ""), {
    summary: "UID 1000 read the pinned head and could not change reference or input",
    items: [{ changeId: "fixture:api", wire: "Verified immutable evidence" }],
  });
  console.log(JSON.stringify({ event: "gvisor-native-profile-exact-reference-denied-writes", actorUid: uid,
    targetSha, codexImage: process.env.SMOKE_RUNNER, managerImage: process.env.SMOKE_MANAGER, checkoutImage: process.env.SMOKE_CHECKOUT }));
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
    }
  } finally {
    api.close();
  }
}
