import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import type { AppConfig } from "../../apps/server/src/config.ts";
import type { AgentRunner } from "../../packages/runner/src/index.ts";
import type { ActorRun } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import type { SubstrateReviewInput, SubstrateReviewResult } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
import { SubstrateReviewDispatcher } from "../../apps/server/src/runtime/substrate/review-dispatch.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { buildReviewActorTemplate } from "../../apps/server/src/runtime/substrate/review-template.ts";

const host = "receipt.sub-smoke.svc";
const origin = "https://" + host;
const model = "gpt-5.4";
const atespace = "ci-agent-smoke";
const name = "profile-reference-proof";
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

const { template, templateVersion } = buildReviewActorTemplate({
  atespace, workerSelector: { "proof.ci-agent.dev/role": "review-manager" },
  resources: { cpuMillicores: 1000, memoryBytes: 1073741824 }, reviewOrigin: origin, projectReferenceOrigin: origin,
  modelGateway: { model, effort: "medium" },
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
  const store = new InMemoryStore();
  const project = { id: 1, pathWithNamespace: "fixture/reference", webUrl: origin + "/fixture/reference", defaultBranch: "main" };
  const changeId = "fixture:api";
  const mergeRequestIid = 8;
  await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { codex: { model } } });
  await store.replaceProjectManifest(project.id, {
    scan: { projectId: project.id, pathWithNamespace: project.pathWithNamespace, scopeGroup: "fixture", visibility: "internal",
      repositoryAccess: "enabled", forkedFromId: null, defaultBranch: "main", manifestStatus: "ok", manifestSha: targetSha,
      manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null, symbolStatus: null, symbolSha: null, symbolScannedAt: null, lastError: null },
    apiRoots: [{ projectId: project.id, rootPath: "api", kind: "proto", goModule: "fixture.io/api", npmPackages: ["@fixture/api"],
      mirrorProjectIds: [], scannedSha: targetSha, scannedAt: new Date().toISOString() }],
    packages: [], dependencies: [],
  });
  await store.saveExportChangeSet({ projectId: project.id, mergeRequestIid, baseSha: targetSha, headSha: targetSha, status: "ready",
    items: [{ changeId, surface: "proto", packageName: "@fixture/api", exportName: "User.email", schemaRef: "field:fixture.User.email",
      change: "removed", effect: "deploy", before: "string email = 6", declPath: "api/user.proto", declLine: 20 }],
    impact: { [changeId]: { projects: 1, references: 1, byLanguage: { ts: { projects: 1, references: 1 }, go: { projects: 0, references: 0 } },
      consumers: [101], goConsumers: [] } },
  });
  const task = await store.createTask({ project, trigger: "PROFILE_CHANGE_NOTICE", agent: "codex", headSha: targetSha,
    payload: { changeNotice: { mergeRequestIid, manual: false } },
  });
  const context = {
    getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "main" }),
    getMergeRequest: async () => ({ state: "merged", title: "Remove a synthetic field", description: "Use replacement field",
      diff_refs: { head_sha: targetSha, base_sha: targetSha } }),
  };
  let staged: SubstrateReviewInput | undefined;
  let run: ActorRun | undefined;
  let deadline: number | undefined;
  const checkClaim = async (taskId: string, owner: string, runId: string) => {
    assert.equal(taskId, task.id);
    assert.equal(runId, task.id);
    const current = await store.getTask(taskId);
    assert.equal(current?.status, "RUNNING");
    assert.equal(current?.runOwner, owner);
  };
  const dispatcher = new SubstrateReviewDispatcher({
    project, gitlabOrigin: origin, modelProvider: "codex-native-oauth", allowProjectChangeNotice: true, gitlab: context,
    plan: async () => ({ atespace, actorTemplate: template.metadata, templateVersion, rules: [{
      https: { hostnames: [host, `${host}.cluster.local`], ports: { numbers: [443] }, effects: { replaceHeaders: [{
        header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: ["dev-agent-substrate-run-v1"], expirationSeconds: "300" },
      }] } },
    }] }),
    runs: { get: async runId => run?.runId === runId ? run : undefined },
    receipts: {
      async stageInput(taskId, owner, runId, input) {
        await checkClaim(taskId, owner, runId);
        assert.equal(staged, undefined);
        staged = input;
        return true;
      },
      async stagedInput(taskId, owner, runId) {
        await checkClaim(taskId, owner, runId);
        return staged;
      },
      async result(taskId, runId) {
        assert.equal(taskId, task.id);
        assert.equal(runId, task.id);
        if (!run) return undefined;
        assert.ok(deadline && Date.now() < deadline, "The native Profile Actor did not return a signed result");
        const response = await fixture("GET");
        assert.equal(response.status, 200);
        const { accepted, keyBound } = response.evidence as { keyBound?: boolean; accepted?: SubstrateReviewResult };
        if (accepted) assert.equal(keyBound, true);
        return accepted;
      },
    },
    actors: {
      async start(plan, signal) {
        assert.equal(run, undefined);
        assert.ok(staged);
        assert.match(staged.prompt, /\/run\/ci-agent-project-input\/change-notice\.json/);
        assert.equal(staged.targetSha, targetSha);
        assert.equal(staged.baseSha, targetSha);
        assert.equal(staged.repositoryUrl, `${origin}/fixture/reference.git`);
        assert.equal(staged.changeNotice?.mergeRequestIid, mergeRequestIid);
        assert.ok(staged.changeNotice);
        const change = JSON.parse(staged.changeNotice.inputJson);
        assert.equal(change.mergeRequest.iid, mergeRequestIid);
        assert.equal(change.changes[0]?.changeId, changeId);
        const actor = await api.createActor({ metadata: ref, actorTemplate: plan.actorTemplate }, signal);
        uid = actor.metadata.uid;
        assert.ok(uid);
        assert.equal((await fixture("PUT", { ...staged, actorName: name, actorUid: uid, atespace, runId: plan.runId })).status, 204);
        const started = await api.startActor(actor.metadata, plan.rules, signal);
        assert.equal(started.actor.metadata.uid, uid);
        assert.equal(started.actor.status.state, 2);
        deadline = Date.now() + 120_000;
        run = { ...plan, actor: ref, planHash: "fixture", revision: 1, progress: { state: "running", actorUid: uid } };
        return run;
      },
    },
  });
  const config: AppConfig = {
    port: 8787, publicBaseUrl: "http://localhost:8787", gitlabUrl: origin, gitlabToken: "fixture-only",
    botUsername: "labmate", agentGitUserName: "fixture", agentGitUserEmail: "fixture@example.test",
    ignoredUsers: [], mrAutoFixEnabled: true, defaultAgent: "codex", runnerImage: "fixture", workspaceRoot: "/tmp/ci-agent", defaultBranch: "main",
  };
  let legacyRuns = 0;
  const legacyRunner = { executePrompt: async () => { legacyRuns += 1; throw new Error("Unexpected local or Docker coding run"); } } as unknown as AgentRunner;
  const worker = await createEnforceWorker(store, config, legacyRunner, undefined, { gitlabClient: context as never, substrateReview: dispatcher });
  await worker.processTask(task.id);
  const settled = await store.getTask(task.id);
  const [draft] = await store.listChangeNotices({ providerProjectIds: [project.id] });
  assert.equal(settled?.status, "COMPLETED");
  assert.equal(settled?.headSha, targetSha);
  assert.equal((settled?.payload as Record<string, unknown> | undefined)?.runnerSubstrateReview, true);
  assert.equal(legacyRuns, 0);
  const finalEvidence = (await fixture("GET")).evidence as { modelCalls: number; keyBound: boolean };
  assert.equal(finalEvidence.modelCalls, 1);
  assert.equal(finalEvidence.keyBound, true);
  assert.equal(draft?.status, "draft");
  assert.equal(draft?.mergeRequestIid, mergeRequestIid);
  assert.ok(draft?.items.some(item => item.changeId === changeId && item.wire === "Verified immutable evidence"));
  assert.ok((await store.getLogs(task.id)).some(entry => entry.message === "变更须知草稿已生成：1 项，待 Maintainer 确认"));
  console.log(JSON.stringify({ event: "normal-profile-worker-saved-signed-draft", actorUid: uid,
    targetSha, draftItems: draft.items.length, legacyRuns, modelCalls: finalEvidence.modelCalls, testStore: "in-memory", verifiedActorTransport: true,
    codexImage: process.env.SMOKE_RUNNER, managerImage: process.env.SMOKE_MANAGER, checkoutImage: process.env.SMOKE_CHECKOUT }));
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
