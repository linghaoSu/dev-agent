import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient, type SubstrateRef } from "../../packages/runner/src/substrate/control.ts";
import type { Task } from "@ci-agent/shared";
import { reviewActorPlan } from "../../apps/server/src/runtime/substrate/review-runtime.ts";
import { SubstrateActorService } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import type { ActorRun, ActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateReviewDispatcher } from "../../apps/server/src/runtime/substrate/review-dispatch.ts";
import type { SubstrateReviewInput, SubstrateReviewResult } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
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
  accepted?: SubstrateReviewResult;
  targetSha: string;
}

const taskPayload = { providerResolved: { actual: "custom", gateway: "codex-native-oauth",
  model: "gpt-5.4", modelEffort: "medium", credentialId: "synthetic" }
};
const images = { codex: process.env.SMOKE_RUNNER!, manager: process.env.SMOKE_MANAGER!, checkout: process.env.SMOKE_CHECKOUT! };
const settings: SubstrateReviewOptions = {
  project: { id: 1, pathWithNamespace: "synthetic/project" },
  reviewOrigin: origin, workerSelector: { "proof.ci-agent.dev/role": "review-manager" },
  resources: { cpuMillicores: 2000, memoryBytes: 2147483648 }, images,
  model: { provider: "codex-native-oauth" }, gitlabCredentialUri: "ate-secret://k8s.io/proof/read/token",
};

async function prove(useBrowser: boolean) {
  const variant = useBrowser ? "browser" : "plain";
  const runId = "review-proof-" + variant;
  let ref: SubstrateRef | undefined;
  let uid: string | undefined;
  const signal = AbortSignal.timeout(300_000);
  try {
    const response = await fixture("GET");
    const { targetSha } = response.evidence as Evidence;
    assert.match(targetSha, /^[a-f0-9]{40}$/);
    const config = useBrowser ? { ...settings, playwright: { image: process.env.SMOKE_BROWSER!,
      codexImage: process.env.SMOKE_BROWSER_CODEX!, previewOrigin: "http://127.0.0.1:8080" } } : settings;
    const { plan } = reviewActorPlan(api, atespace, config, "https://git.sub-smoke.svc");
    const task = { id: runId, agent: "codex", trigger: "MR_ASSIGNED_REVIEW", project: settings.project,
      mergeRequest: { iid: useBrowser ? 2 : 1, targetBranch: "main" }, headSha: targetSha, payload: taskPayload } as Task;
    let staged: SubstrateReviewInput | undefined;
    let currentRun: ActorRun | undefined;
    const runs: ActorRunStore = {
      async reserve(intent) {
        assert.equal(intent.runId, runId);
        ref = intent.actor;
        return currentRun ??= { ...intent, revision: 0, progress: { state: "planned" } };
      },
      async get(id) { return id === runId ? currentRun : undefined; },
      async compareAndSet(id, revision, progress) {
        if (!currentRun || id !== runId || currentRun.revision !== revision) return;
        if (!uid && progress.actorUid) {
          assert.ok(staged);
          uid = progress.actorUid;
          assert.equal((await fixture("PUT", { ...staged, actorName: currentRun.actor.name, actorUid: uid,
            atespace, variant, runId })).status, 204);
        }
        currentRun = { ...currentRun, revision: revision + 1, progress: { ...currentRun.progress, ...progress } };
        return currentRun;
      },
    };
    const dispatcher = new SubstrateReviewDispatcher({
      project: config.project, gitlabOrigin: origin, modelProvider: "codex-native-oauth",
      gitlab: {
        getProject: async () => ({ id: settings.project.id, path_with_namespace: settings.project.pathWithNamespace }),
        getMergeRequest: async () => ({
          iid: task.mergeRequest!.iid, state: "opened", project_id: settings.project.id,
          source_project_id: settings.project.id, target_branch: "main", sha: targetSha,
          diff_refs: { base_sha: targetSha, head_sha: targetSha },
        }),
      },
      actors: new SubstrateActorService(runs, api), runs,
      receipts: {
        async stageInput(_taskId, _owner, _runId, input) { staged = input; return true; },
        async stagedInput() { return staged; },
        async result() {
          const evidence = (await fixture("GET")).evidence as Evidence;
          return uid && evidence.actorUid === uid ? evidence.accepted : undefined;
        },
      },
      async plan(currentTask, prior, now) {
        const resolved = await plan(currentTask, prior, now);
        const intake = resolved.rules.find(rule => rule.https?.hostnames.includes(host))?.https;
        assert.ok(intake);
        // Synthetic Git is served by the same authenticated in-cluster host as intake.
        return { ...resolved, rules: [{ https: { ...intake, hostnames: [...intake.hostnames, host + ".cluster.local"] } }] };
      },
    });
    const accepted = await dispatcher.dispatch(task, "synthetic-review-worker",
      async () => "Synthetic OAuth review round", async () => signal.throwIfAborted(), signal);
    const evidence = (await fixture("GET")).evidence as Evidence;
    assert.deepEqual(accepted, evidence.accepted);
    const run = await runs.get(runId);
    assert.ok(run && uid);
    const actor = await api.getActor(run.actor, signal);
    assert.equal(actor?.metadata.uid, uid);
    assert.equal(actor?.status.state, 2);
    const template = await api.getActorTemplate(run.actorTemplate, signal);
    assert.ok(template);
    const coding = template.containers.find(container => container.name === "coding-agent");
    assert.ok(coding);
    assert.equal(coding.image, useBrowser ? process.env.SMOKE_BROWSER_CODEX : images.codex);
    const browser = template.containers.find(container => container.name === "playwright");
    assert.equal(browser?.image, useBrowser ? process.env.SMOKE_BROWSER : undefined);
    assert.equal(Boolean(coding.env?.some(item => item.name === "CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE")), useBrowser);
    assert.deepEqual(evidence, { targetSha, actorUid: uid, keyBound: true,
      modelCalls: useBrowser ? 2 : 1, browserToolAccepted: useBrowser,
      accepted: { targetSha, status: "completed", review: {
        changeSummary: "Stock Codex completed via the Actor OAuth gateway", comments: [],
      } },
    });
    return { ...evidence, variant, runnerImage: coding.image, managerImage: images.manager, browserImage: browser?.image };
  } catch (error) {
    if (uid && ref && process.env.SMOKE_ATE) {
      for (const container of ["management", "gitlab-checkout", "coding-agent", ...(useBrowser ? ["playwright"] : [])]) {
        try {
          execFileSync(process.env.SMOKE_ATE, [
            "--token-file", process.env.SMOKE_TOKEN!, "logs", "actor", ref.name, "--atespace", atespace, "--container", container,
          ], { timeout: 10_000, stdio: "inherit" });
        } catch { console.error("Synthetic Actor logs unavailable", container); }
      }
    }
    throw error;
  } finally {
    const current = uid && ref && await api.getActor(ref, AbortSignal.timeout(8000));
    if (current && ref) {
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
