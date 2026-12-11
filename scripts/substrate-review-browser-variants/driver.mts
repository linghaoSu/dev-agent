import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import type { Task } from "@ci-agent/shared";
import { reviewActorPlan } from "../../apps/server/src/runtime/substrate/review-runtime.ts";
import type { SubstrateReviewOptions } from "../../apps/server/src/runtime/substrate/review-config.ts";

const host = "receipt.sub-smoke.svc";
const origin = "https://" + host;
const atespace = "ci-agent-smoke";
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

interface Evidence {
  actorUid?: string;
  keyBound?: boolean;
  modelCalls?: number;
  browserToolAccepted?: boolean;
  accepted?: unknown;
  targetSha: string;
}

const task = { payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth",
  model: "gpt-5.4", modelEffort: "medium", credentialId: "synthetic" } },
} as Pick<Task, "payload"> as Task;
const images = { codex: process.env.SMOKE_RUNNER!, manager: process.env.SMOKE_MANAGER!, checkout: process.env.SMOKE_CHECKOUT! };
const settings: SubstrateReviewOptions = {
  project: { id: 1, pathWithNamespace: "synthetic/project" },
  reviewOrigin: origin, workerSelector: { "proof.ci-agent.dev/role": "review-manager" },
  resources: { cpuMillicores: 2000, memoryBytes: 2147483648 }, images,
  model: { provider: "codex-native-oauth" }, gitlabCredentialUri: "ate-secret://k8s.io/proof/read/token",
};

async function prove(useBrowser: boolean) {
  const variant = useBrowser ? "browser" : "plain";
  const name = "review-proof-" + variant;
  const ref = { atespace, name };
  let uid: string | undefined;
  const signal = AbortSignal.timeout(300_000);
  try {
    const response = await fixture("GET");
    const { targetSha } = response.evidence as Evidence;
    assert.match(targetSha, /^[a-f0-9]{40}$/);
    const config = useBrowser ? { ...settings, playwright: { image: process.env.SMOKE_BROWSER!,
      codexImage: process.env.SMOKE_BROWSER_CODEX!, previewOrigin: "http://127.0.0.1:8080" } } : settings;
    const { plan } = reviewActorPlan(api, atespace, config, "https://git.sub-smoke.svc");
    const { actorTemplate, rules } = await plan(task, undefined, signal);
    const template = await api.getActorTemplate(actorTemplate, signal);
    assert.ok(template);
    const coding = template.containers.find(container => container.name === "coding-agent");
    assert.ok(coding);
    assert.equal(coding.image, useBrowser ? process.env.SMOKE_BROWSER_CODEX : images.codex);
    const browser = template.containers.find(container => container.name === "playwright");
    assert.equal(browser?.image, useBrowser ? process.env.SMOKE_BROWSER : undefined);
    assert.equal(Boolean(coding?.env?.some(item => item.name === "CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE")), useBrowser);
    const actor = await api.createActor({ metadata: ref, actorTemplate }, signal);
    uid = actor.metadata.uid;
    assert.equal((await fixture("PUT", {
      actorName: name, actorUid: uid, atespace, variant, runId: name, targetSha, baseSha: targetSha,
      targetBranch: "main", repositoryUrl: origin + "/proof.git", prompt: "Synthetic OAuth review round",
    })).status, 204);
    const intake = rules.find(rule => rule.https?.hostnames.includes(host))?.https;
    assert.ok(intake);
    // The hosted Git stand-in shares this authenticated origin.
    const started = await api.startActor(actor.metadata, [{ https: { ...intake,
      hostnames: [...intake.hostnames, host + ".cluster.local"],
    } }], signal);
    assert.equal(started.actor.metadata.uid, uid);
    assert.equal(started.actor.status.state, 2);
    let evidence: Evidence | undefined;
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline && !evidence?.accepted) {
      const result = await fixture("GET");
      assert.equal(result.status, 200);
      evidence = result.evidence as Evidence;
      if (!evidence?.accepted) await delay(1000, undefined, { signal });
    }
    assert.deepEqual(evidence, { targetSha, actorUid: uid, keyBound: true,
      modelCalls: useBrowser ? 2 : 1, browserToolAccepted: useBrowser,
      accepted: { targetSha, status: "completed", review: {
        changeSummary: "Stock Codex completed via the Actor OAuth gateway", comments: [],
      } },
    });
    return { ...evidence, variant, runnerImage: coding.image, managerImage: images.manager, browserImage: browser?.image };
  } catch (error) {
    if (uid && process.env.SMOKE_ATE) {
      for (const container of ["management", "gitlab-checkout", "coding-agent", ...(useBrowser ? ["playwright"] : [])]) {
        try {
          execFileSync(process.env.SMOKE_ATE, [
            "--token-file", process.env.SMOKE_TOKEN!, "logs", "actor", name, "--atespace", atespace, "--container", container,
          ], { timeout: 10_000, stdio: "inherit" });
        } catch { console.error("Synthetic Actor logs unavailable", container); }
      }
    }
    throw error;
  } finally {
    const current = uid && await api.getActor(ref, AbortSignal.timeout(8000));
    if (current) {
      assert.equal(current.metadata.uid, uid);
      await api.deleteActor(current.metadata, AbortSignal.timeout(15000));
      for (let attempt = 0; attempt < 30; attempt++) {
        const remaining = await api.getActor(ref, AbortSignal.timeout(8000));
        if (!remaining) break;
        assert.equal(remaining.metadata.uid, uid);
        await delay(1000);
      }
      assert.equal(await api.getActor(ref, AbortSignal.timeout(8000)), undefined);
    }
  }
}

try {
  const outcomes = [await prove(false), await prove(true)];
  assert.notEqual(outcomes[0].runnerImage, outcomes[1].runnerImage);
  writeFileSync(process.env.RUNNER_TEMP + "/substrate-review-browser-variants.json", JSON.stringify(outcomes, null, 2));
} finally { api.close(); }
