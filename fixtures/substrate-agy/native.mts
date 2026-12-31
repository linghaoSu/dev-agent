// Real Kind control, gVisor, PostgreSQL, supervisor, adapter and packaged CLI.
// Google endpoints, Actor JWT issuer and HTTPS egress relay are isolated test doubles.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Agent, request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { PrismaTaskStore } from "../../apps/server/src/prisma-store.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateActorService } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import { registerSubstrateAgyOAuth } from "../../apps/server/src/runtime/substrate/agy-oauth-intake.ts";
import { registerSubstrateReviewIntake } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { SubstrateReviewReceipts, substrateFailureMessage, type SubstrateReviewDiscovery } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
import { dockerExitFailure, executionFailure } from "../../apps/server/src/task-execution-evidence.ts";
import { signManagerBody } from "../../docker/substrate-review/manager-result.mjs";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { signedReviewActor } from "../../tests/helpers/signed-substrate-actor.ts";

const { RUNNER_TEMP, DATABASE_URL, GITHUB_ACTIONS, KUBECONFIG, KUBECTL_CONTEXT } = process.env;
const [credentialsRoot, sha, image] = process.argv.slice(2);
assert.equal(GITHUB_ACTIONS, "true");
assert.ok(RUNNER_TEMP && credentialsRoot?.startsWith(RUNNER_TEMP + "/agy-native."));
assert.equal(KUBECONFIG, RUNNER_TEMP + "/project-tools.kubeconfig");
assert.equal(KUBECTL_CONTEXT, "kind-substrate-project-tools");
assert.match(DATABASE_URL!, /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:[0-9]+\/plan_editor$/);
assert.match(image!, /^localhost:5001\/fixture\/agy@sha256:[a-f0-9]{64}$/);
assert.match(sha!, /^[a-f0-9]{40}$/);
const expected = JSON.parse(await readFile(credentialsRoot + "/docker.json", "utf8"));
const identity = RUNNER_TEMP + "/tool-identity";
const router = new Agent({
  ca: await readFile(identity + "/ca.pem"), cert: await readFile(identity + "/client.pem"),
  key: await readFile(identity + "/client.key"), servername: "atenet-router.ate-system.svc", keepAlive: true,
});
const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
  tokenFile: identity + "/token", caFile: identity + "/ca.pem" });
const db = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });
const store = new PrismaTaskStore(db);
const runs = new PrismaActorRunStore(db);
const service = new SubstrateActorService(runs, control);
const receipts = new SubstrateReviewReceipts(db);
const project = { id: 1, pathWithNamespace: "fixture/agy" };
const agent = "addon-agy";
const atespace = "ate-demo-counter";
const template = { atespace, name: "agy-review" };

async function exercise(credentialId: string, addonBindingId: string, denied: boolean) {
  const signal = AbortSignal.timeout(180_000);
  const server = Fastify();
  const issueIid = denied ? 2 : 1;
  const task = await store.createTask({ agent, trigger: "ISSUE_ASSIGNED_PLAN", project, headSha: sha,
    issue: { iid: issueIid, title: "Fix sum.js" }, command: { kind: "issue-plan", agent },
    payload: { runnerSubstrateReview: true, substrateIssueBranch: "main", providerRequest: { agent },
      providerResolved: { actual: "custom", gateway: "agy-native-oauth", model: "agy-default",
        credentialId, addonBindingId } } });
  const taskId = task.id;
  await store.updateTask(taskId, { status: "RUNNING", runOwner: "fixture", runClaimUntil: new Date(Date.now() + 240_000).toISOString() });
  assert.ok(await receipts.stageInput(taskId, "fixture", taskId, {
    targetSha: sha, baseSha: sha, targetBranch: "main", outputKind: "issue-plan", issueIid,
    prompt: "Plan how to fix sum.js without making changes.",
    repositoryUrl: "https://git.example.test/fixture/agy.git" }));
  if (!denied) await control.createActorTemplate({
    metadata: template, workerSelector: { matchLabels: { workload: "counter" } },
    resources: { limits: { cpuMillicores: "1000", memoryBytes: "805306368" } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [{ name: "identity", systemInfo: { dataSources: [
      { actorMetadata: { items: [{ field: 3, path: "actor-uid" }] } },
    ] } }],
    containers: [{ name: "agy", image,
      volumeMounts: [{ name: "identity", mountPath: "/run/ci-agent-identity" }],
      securityContext: { capabilities: { drop: ["ALL"],
        add: ["NET_BIND_SERVICE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID"] } },
    }],
  }, signal);
  const plan = { taskId, runId: taskId, atespace, targetSha: sha, actorTemplate: template, templateVersion: image, rules: [] };
  try {
    let run = await service.start(plan, signal);
    while (run.progress.state === "starting") {
      await delay(500, undefined, { signal });
      run = await service.start(plan, signal);
    }
    assert.equal(run.progress.state, "running");
    const live = await control.getActor(run.actor, signal);
    assert.ok(live?.status.workerAssignment?.workerPodUid && live.metadata.uid === run.progress.actorUid);
    assert.deepEqual((await control.getActorEgressPolicy(run.actor, signal))?.rules, []);
    const actor = live.metadata;
    const { headers, verify } = await signedReviewActor(actor);
    registerSubstrateReviewIntake(server, receipts, verify);
    registerSubstrateAgyOAuth(server, { project, store, verify, receipts,
      config: { credentialsRoot, codingAgentAddons: [{ id: agent, image, displayName: "AGY", login: ["interactive"] }] } });
    const url = "/internal/substrate/claude/agy/auth";
    assert.equal((await server.inject({ url })).statusCode, 401);
    const claim = () => server.inject({ url, headers });
    assert.equal((await claim()).statusCode, 403, "a reservation without the manager must not release the login");
    const discover = () => server.inject({ url: "/internal/substrate/run/input", headers });
    const discovery = await discover();
    assert.equal(discovery.statusCode, 200);
    const input = discovery.json<SubstrateReviewDiscovery>();
    assert.equal(input.runId, taskId);
    assert.equal(input.actorUid, actor.uid);
    assert.equal(input.targetSha, sha);
    assert.equal(input.issueIid, task.issue!.iid);
    assert.equal(input.outputKind, "issue-plan");
    assert.equal(input.supportsAgyPlanFailure, true);
    const runPath = "/internal/substrate/runs/" + input.runId;

    type State = { uid: string; sha: string; state: string; stage?: string; answer?: string;
      managerKey?: string; failure?: { payload: string; signature: string };
      usage?: { input_tokens: number; cached_input_tokens: number; output_tokens: number } };
    function call(path: string, body?: string): Promise<State | undefined> {
      return new Promise((resolve, reject) => {
        const req = request("https://127.0.0.1:18443" + path, {
          agent: router, signal, method: body === undefined ? "GET" : "POST",
          headers: { "ate-target-actor": actor.atespace + "/" + actor.name, "content-type": "application/json" },
        }, response => {
          const chunks: Buffer[] = [];
          response.on("error", reject).on("data", chunk => chunks.push(chunk)).on("end", () => {
            if (path === "/status" && [502, 503, 504].includes(response.statusCode!)) return resolve(undefined);
            try {
              assert.equal(response.statusCode, 200);
              const result: State = JSON.parse(Buffer.concat(chunks).toString());
              assert.equal(result.uid, actor.uid);
              assert.equal(result.sha, sha);
              resolve(result);
            } catch (error) { reject(error); }
          });
        });
        req.on("error", reject).end(body);
      });
    }
    async function waitFor(state: string) {
      for (;;) {
        const result = await call("/status");
        if (result?.state === state) return result;
        assert.notEqual(result?.state, "failed", "gVisor Issue planning failed at " + result?.stage);
        await delay(200, undefined, { signal });
      }
    }
    await waitFor("ready");
    await call("/start", denied ? discovery.body : "{}");
    const manager = generateKeyPairSync("ed25519");
    const publicKey = denied ? (await waitFor("claim")).managerKey : manager.publicKey.export({ format: "jwk" }).x;
    const bound = await server.inject({ method: "PUT", url: runPath + "/manager-key", headers, payload: { publicKey } });
    assert.equal(bound.statusCode, 204);
    if (!denied) await waitFor("claim");
    const response = await claim();
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    await call("/claim", response.body);
    const completed = await waitFor("completed");
    if (denied) {
      assert.ok(completed.failure);
      const { payload, signature } = completed.failure;
      const deliver = async (body: string) => (await server.inject({ method: "PUT", url: runPath + "/result", payload: body,
        headers: { ...headers, "x-dev-agent-manager-signature": signature } })).statusCode;
      const tampered = await deliver(JSON.stringify({ ...JSON.parse(payload), exitCode: 2 }));
      assert.equal(tampered, 403);
      const accepted = await deliver(payload);
      assert.equal(accepted, 204);
      const replay = await deliver(payload);
      assert.equal(replay, 204);
      const stored = await receipts.result(taskId, input.runId);
      assert.ok(stored?.status === "failed" && stored.stage && !stored.activity);
      const docker = dockerExitFailure(expected.exitCode, [JSON.stringify(expected.failed)], undefined, true);
      const substrate = executionFailure(stored.stage, stored.exitCode);
      // AGY 1.6.4 exits without a structured OAuth reason for this simulated rejection.
      assert.deepEqual(docker, { stage: "process", category: "agy-cli-exit", exitCode: 1 });
      assert.deepEqual(substrate, docker);
      const closedClaimStatus = (await claim()).statusCode;
      assert.equal(closedClaimStatus, 403);
      return { docker, substrate, message: substrateFailureMessage(stored), actorUid: actor.uid,
        workerUid: live.status.workerAssignment.workerPodUid, manager: "packaged Manager in gVisor",
        synthetic: "Google denial after credential delivery", signedReceipt: stored.status,
        intake: { grant: response.statusCode, tampered, accepted, replay, closedClaimStatus } };
    }
    assert.ok(completed.answer);
    assert.equal(completed.answer, expected.result);
    assert.ok(completed.usage);
    assert.deepEqual(completed.usage, expected.usage);
    // The CLI results above must match byte for byte. The Manager signs trimmed Markdown.
    const result = { targetSha: input.targetSha, status: "planned", markdown: completed.answer.trim(),
      activity: { steps: [], usage: completed.usage } };
    const deliver = async (markdown: string) => {
      const payload = JSON.stringify({ ...result, markdown });
      const signature = signManagerBody(manager.privateKey, input, "result", payload);
      return (await server.inject({ method: "PUT", url: runPath + "/result", payload,
        headers: { ...headers, "x-dev-agent-manager-signature": signature } })).statusCode;
    };
    const accepted = await deliver(result.markdown);
    assert.equal(accepted, 204);
    const replay = await deliver(result.markdown);
    assert.equal(replay, 204);
    const conflict = await deliver("# Different plan");
    assert.equal(conflict, 409);
    assert.deepEqual(await receipts.result(taskId, input.runId), result);
    assert.equal((await discover()).statusCode, 404);
    const closedClaimStatus = (await claim()).statusCode;
    assert.equal(closedClaimStatus, 403, "a signed receipt closes the login claim");
    return { source: process.env.GITHUB_SHA, image, sha, actorUid: actor.uid, workerUid: live.status.workerAssignment.workerPodUid,
      docker: "packaged AGY login, check, read_file and read-only Issue plan",
      substrate: "gVisor, mTLS router, authenticated claim, packaged AGY read_file and read-only Issue plan as uid 1000",
      synthetic: ["Google OAuth and model endpoints", "Actor JWT issuer", "HTTPS egress relay", "manager process and key"],
      identicalResult: true, usage: completed.usage, signedReceipt: result.status, closedClaimStatus,
      intake: { input: discovery.statusCode, managerKey: bound.statusCode, accepted, replay, conflict } };
  } finally {
    await server.close();
    const deadline = AbortSignal.timeout(45_000);
    const run = await service.cleanup(taskId, deadline);
    if (run) {
      while (await control.getActor(run.actor, deadline)) await delay(500, undefined, { signal: deadline });
      if (run.progress.state === "cleanup") await service.cleanup(taskId, deadline);
      assert.equal((await runs.get(taskId))?.progress.state, "released");
    }
  }
}

try {
  const credential = await store.createCredential({ agent, label: "Synthetic AGY", method: "oauth",
    addonLoginMethod: "interactive", storageDir: "login", ownerGitlabUserId: 1, ownerUsername: "fixture" });
  const grant = await store.createCredentialBinding({ runnerAgent: agent, credentialId: credential.id,
    targetKind: "project", targetRef: String(project.id), boundByUserId: 1 });
  const success = await exercise(credential.id, grant.id, false);
  const failure = await exercise(credential.id, grant.id, true);
  const result = { ...success, failure, actorRemoved: true, lease: "released" };
  await writeFile(RUNNER_TEMP + "/agy-native.json", JSON.stringify(result, null, 2));
  console.log("Verified isolated AGY scenario", result);
} finally {
  router.destroy();
  control.close();
  await db.$disconnect();
}
