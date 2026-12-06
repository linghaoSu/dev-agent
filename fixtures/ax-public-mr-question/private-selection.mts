import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { createModulePorts } from "../../apps/server/src/module-ports.ts";
import { composePrivateReviewQuestions } from "../../apps/server/src/modules/review-view/private-question-composition.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { suspendIdleAxTaskSandboxes } from "../../apps/server/src/runtime/ax/task/retention.ts";
import { loadAxBackend, workerCredentialHooks } from "../../apps/server/src/startup-steps.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import { createEnforceServerAppWithoutCredentials } from "../../tests/helpers/enforce-app.ts";
import { ownCredentialSetup } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const image = process.env.AX_RUNNER_IMAGE;
const { AX_SUBSTRATE_ADDRESS: address, AX_SUBSTRATE_CA_FILE: caFile,
  AX_SUBSTRATE_TOKEN_FILE: tokenFile, AX_SUBSTRATE_AUTHORITY: authority } = process.env;
assert(image && /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/.test(image));
assert(address && /^127[.]0[.]0[.]1:[0-9]+$/.test(address) && caFile && tokenFile && authority);

const apiKey = process.argv.includes("--api-key");
const project = { id: apiKey ? 323 : 322, pathWithNamespace: "synthetic/private-selection" };
const mergeRequest = { iid: 24, sourceBranch: "change", targetBranch: "main" };
const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
let currentHead = headSha;
const scope = { projectId: project.id, mergeRequestIid: mergeRequest.iid, headSha, generation: 1 };
const owner = { id: 44, username: "fixture-owner", accessToken: "synthetic-viewer-oauth", scopes: ["read_api"],
  accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() };
const observer = { ...owner, id: 45, username: "fixture-observer", accessToken: "synthetic-observer-oauth" };
const credentialOwner = { id: 46, username: "fixture-credential-maintainer" };
const question = "Explain private-selection-question.";
const answer = "The selected old-side symbol is privateOld.";
const diffFile = { fileId: "renamed", oldPath: "src/previous.ts", newPath: "src/example.ts", change: "renamed" as const,
  binary: false, generated: false, additions: 1, deletions: 1, truncated: false, oldLineCount: 1, newLineCount: 1,
  hunks: [{ hunkId: "selected", oldStart: 12, oldLines: 1, newStart: 12, newLines: 1, header: "",
    lines: [{ kind: "del" as const, oldLine: 12, text: "privateOld" }, { kind: "add" as const, newLine: 12, text: "privateNew" }] }],
};
const gitlab = Fastify();
let writes = 0;
gitlab.addHook("onRequest", async request => { if (request.method !== "GET") writes += 1; });
const projectPath = `/api/v4/projects/${project.id}`;
const mrPath = `${projectPath}/merge_requests/${mergeRequest.iid}`;
const version = { id: 37, merge_request_id: 224, head_commit_sha: headSha, base_commit_sha: baseSha,
  start_commit_sha: startSha, state: "collected" };
gitlab.get(projectPath, async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }));
gitlab.get("/api/v4/users/:id", async request => {
  const { id } = request.params as { id: string };
  return { id: Number(id), state: "active" };
});
gitlab.get(projectPath + "/members/all/:id", async request => {
  const { id } = request.params as { id: string };
  return { id: Number(id), access_level: Number(id) === credentialOwner.id || (apiKey && Number(id) === owner.id) ? 40 : 20 };
});
gitlab.get(mrPath, async () => ({ id: version.merge_request_id, iid: mergeRequest.iid, project_id: project.id,
  source_project_id: project.id, state: "opened", sha: currentHead, source_branch: mergeRequest.sourceBranch,
  target_branch: mergeRequest.targetBranch, diff_refs: { head_sha: currentHead, base_sha: baseSha, start_sha: startSha } }));
gitlab.get(mrPath + "/versions", async () => [version]);
gitlab.get(mrPath + "/versions/37", async () => ({ ...version, diffs: [
  { old_path: diffFile.oldPath, new_path: diffFile.newPath, diff: "@@ -12 +12 @@\n-privateOld\n+privateNew" },
] }));
const origin = await gitlab.listen({ host: "127.0.0.1", port: 0 });
const root = await mkdtemp(join(tmpdir(), "ax-private-selection-"));
const credential = apiKey ? "fixture-private-selection-apikey" : "fixture-private-selection-oauth";
const syntheticKey = "synthetic-private-question-key";
const model = "gpt-6.2-sol";
const credentialRoot = join(root, "credentials");
await mkdir(join(credentialRoot, credential), { recursive: true, mode: 0o700 });
await writeFile(join(credentialRoot, credential, "auth.json"), JSON.stringify(apiKey ? { OPENAI_API_KEY: syntheticKey } : {}), { mode: 0o600 });
const config = loadConfig({ ...process.env, RUNNER_BACKEND: "ax", RUNNER_AX_PROJECTS: "", TASK_CONTROL_ENABLED: "false",
  GITLAB_URL: origin, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
  GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
  PUBLIC_BASE_URL: "https://dev-agent.example", DEFAULT_AGENT: "codex", WORKSPACE_ROOT: join(root, "workspaces"),
  CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot, CODEX_EXECUTABLE: "/opt/fixture/public-ask-codex",
  CODEGRAPH_INIT_ENABLED: "0", BROWSER_ARTIFACT_ROOT: "",
});
assert(config.databaseUrl);
const db = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const userAuth = new GitLabUserAuth(config, store);
userAuth.authenticateUserId = async id => [owner, observer].find(user => user.id === id);
userAuth.authenticate = request => userAuth.authenticateUserId(Number(request.headers["x-fixture-viewer"]));
const gitlabBot = new GitLabClient({ baseUrl: origin, token: config.gitlabToken });
const queue = createTaskQueue(undefined);
const { enqueueTask, enqueueReportRetry } = createWorkerPreparationDependencies({ queue });
const credentialDelivery = createCopilotCredentialDelivery({ config, tokens: createProxyTaskTokenService(store) });
const backend = await loadAxBackend(config, store, { credentialDelivery });
assert(backend?.runner && backend.worker && !backend.worker.controlled);
const substrate = new AxSubstrateReadClient({ address, caFile, tokenFile, authority });
const ports = createModulePorts({ config, store, userAuth, gitlabBot, enqueue: id => queue.enqueue(id), log: () => {} });
let modelCalls = 0;
const composition = await composePrivateReviewQuestions({
  db, axAvailable: true, userAuth, gitlab: ports.gitlab,
  ...(apiKey ? { docker: { store, config, credentialGitLab: gitlabBot, modelUpstream: {
    async fetch(url, options) {
      assert.equal(String(url), "https://api.openai.com/v1/responses");
      assert.equal(new Headers(options?.headers).get("authorization"), `Bearer ${syntheticKey}`);
      const data = JSON.parse(String(options?.body));
      assert.equal(data.model, model);
      assert.equal(data.store, false);
      assert.match(data.input, /privateOld/);
      assert.doesNotMatch(data.input, /privateNew|synthetic-private-question-key/);
      modelCalls++;
      return Response.json({ status: "completed", output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] },
      ] });
    },
  } } } : {}),
});
assert(composition.privateTasks && composition.worker);
const worker = await createEnforceWorker(store, ownCredentialSetup(config), backend.runner, undefined, {
  ax: backend.worker, gitlabClient: gitlabBot, userAuth, privateQuestions: composition.worker, enqueueTask, enqueueReportRetry,
  ...workerCredentialHooks({ config, store, gitlab: gitlabBot, cache: createCredentialResolverCache() }),
});
const app = await createEnforceServerAppWithoutCredentials({
  config, store, runner: backend.runner, userAuth, queue, modulePorts: ports, gitlabClient: gitlabBot,
  privateReviewQuestions: { questions: composition.questions, privateTasks: composition.privateTasks, axAvailable: true,
    handlers: { forTrigger: () => ({ kind: "agent" }) }, axApiKey: composition.axApiKey, expiresAt: () => new Date(Date.now() + 240_000) },
});
const delivered = Promise.withResolvers<string>();
queue.start({ processTask: id => {
  delivered.resolve(id);
  return worker.processTask(id);
}, processReportRetry: (id, now) => worker.processReportRetry(id, now) });

try {
  if (apiKey) {
    const host = process.env.AX_PRIVATE_QUESTION_HOST;
    assert(host && /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)[0-9.]+$/.test(host));
    config.publicBaseUrl = await app.listen({ host, port: 0 });
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) }, { perAgent: { codex: { model } } });
  }
  const credentialUser = apiKey ? owner : credentialOwner;
  await store.createCredential({ id: credential, agent: "codex", method: apiKey ? "apikey" : "oauth", label: "synthetic",
    ownerGitlabUserId: credentialUser.id, ownerUsername: credentialUser.username, storageDir: credential });
  await store.createCredentialBinding({ credentialId: credential, runnerAgent: "codex", targetKind: "project",
    targetRef: String(project.id), boundByUserId: credentialUser.id });
  await store.upsertMergeRequestLifecycle({ ...scope, status: "OPEN", containerId: "", workspacePath: "" });
  const producer = await store.createTask({
    project, mergeRequest, headSha, generation: 1, trigger: "MR_REVIEW_VIEW", agent: "codex", payload: {},
  });
  const { view } = await store.createReviewView({ ...scope, baseSha, startSha, reviewTaskId: producer.id, status: "GENERATING" });
  await store.updateReviewView(view.id, { status: "READY", viewTaskId: producer.id,
    diff: { headSha, baseSha, startSha, truncated: false, files: [diffFile] } });

  const url = `/api/review-views/${view.id}/questions`;
  const submit = (requestId: string) => app.inject({ method: "POST", url,
    headers: { origin: config.publicBaseUrl, "x-fixture-viewer": String(owner.id) },
    payload: { requestId, question, fileId: diffFile.fileId, headSha, baseSha, startSha,
      viewTaskId: producer.id, anchor: { hunkId: "selected", side: "old", line: 12 } },
  });
  const read = async (id: number) => {
    const response = await app.inject({ url, headers: { "x-fixture-viewer": String(id) } });
    assert.equal(response.statusCode, 200);
    return response.json<{ questions: Array<{ id: string; answer: string; status: string;
      anchor: { side: string; line: number }; position: { oldPath: string; headSha: string } }> }>().questions;
  };

  currentHead = "e".repeat(40);
  const stale = await submit(randomUUID());
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error, "review_view_stale");
  currentHead = headSha;
  assert.deepEqual(await read(owner.id), []);

  const requestId = randomUUID();
  const accepted = await submit(requestId);
  assert.equal(accepted.statusCode, 202, accepted.body);
  const { id } = accepted.json<{ id: string }>();
  const deadline = AbortSignal.timeout(180_000);
  const taskId = await Promise.race([delivered.promise, delay(180_000, undefined, { ref: false }).then(() => {
    throw new Error("AX question was not delivered");
  })]);
  let lastProgress: string | undefined;
  let task = await store.getTask(taskId);
  for (;;) {
    assert(task?.privateReviewQuestion);
    const payload = task.payload as { providerResolved?: unknown; runnerSandbox?: unknown } | undefined;
    const progress = JSON.stringify({
      status: task.status, workerPhase: task.workerPhase ?? null, claimPresent: Boolean(task.runOwner),
      credentialBound: Boolean(payload?.providerResolved), sandboxBound: Boolean(payload?.runnerSandbox),
      workspacePrepared: Boolean(task.workspacePath), execution: task.runnerExecution?.phase ?? null,
    });
    if (progress !== lastProgress) console.log("ax-private-review-selection progress", progress);
    lastProgress = progress;
    if (task.status !== "PENDING" && task.status !== "RUNNING") break;
    await delay(250, undefined, { signal: deadline });
    task = await store.getTask(taskId);
  }
  assert.equal(task.status, "COMPLETED", lastProgress);
  assert.deepEqual((task.payload as { providerResolved?: unknown }).providerResolved, apiKey ? {
    actual: "custom", gateway: "codex-apikey", nativeMethod: "apiKey", model, credentialId: credential,
  } : { actual: "default", nativeMethod: "oauth", credentialId: credential });
  const checkpoint = task.runnerExecution;
  assert(checkpoint?.phase === "exited" && checkpoint.exitCode === 0);
  const actor = await substrate.getActor(checkpoint.execution.task);
  const template = actor && await substrate.getActorTemplate(actor.actorTemplate);
  assert(template?.sandboxConfig.sandboxClass === 1 && template.containers.some(container => container.image === image));

  const [visible] = await read(owner.id);
  assert.equal(visible?.id, id);
  assert.equal(visible?.status, "COMPLETED");
  assert.equal(visible?.answer, answer);
  assert.equal(visible.anchor.side, "old");
  assert.equal(visible.anchor.line, 12);
  assert.equal(visible.position.oldPath, diffFile.oldPath);
  assert.equal(visible.position.headSha, headSha);
  assert.deepEqual(await read(observer.id), []);
  const replay = await submit(requestId);
  assert.equal(replay.statusCode, 202);
  assert.equal(replay.json().id, id);
  assert.equal((await read(owner.id)).length, 1);
  assert.equal(await db.task.count({ where: { dedupeKey: task.dedupeKey } }), 1);
  assert.equal(await backend.worker.db.axCredentialReservation.count({ where: { taskId } }), 0);
  const ordinary = JSON.stringify([task, await store.getLogs(taskId), await store.getPromptBlocks(taskId)]);
  assert(!ordinary.includes(question) && !ordinary.includes(answer) && !ordinary.includes("privateOld"));
  assert.equal(writes, 0);
  if (apiKey) {
    assert.equal(modelCalls, 1);
    const request = await backend.worker.guest.readFile(checkpoint.execution.task, checkpoint.execution.requestPath);
    const requestParts: Buffer[] = [];
    for await (const chunk of request) requestParts.push(chunk);
    assert.doesNotMatch(Buffer.concat(requestParts).toString("utf8"), /synthetic-private-question-key|privateOld|auth.json/);
    assert(!ordinary.includes(syntheticKey));
    console.log("ax-private-review-selection api_key=server_only model_calls=1");
  }
  const cutoff = await databaseClock(backend.worker.db);
  await suspendIdleAxTaskSandboxes(backend.worker.db, backend.worker.client, { completedBefore: cutoff,
    routeOnlySettledBefore: cutoff, max: 10, settled: new Set(), suspendTimeoutMs: config.ax!.timeoutMs });
  assert.equal(await backend.worker.client.getTask(checkpoint.execution.task), undefined);
  const retired = await store.getTask(taskId);
  assert(retired && !retired.runnerExecution && !(retired.payload as { runnerSandbox?: unknown }).runnerSandbox);
  assert.equal((await read(owner.id))[0]?.answer, answer);
  console.log("ax-private-review-selection old_side=verified stale_head=rejected owner_only=verified request_replay=once credential_released=verified sandbox_retired=verified");
} finally {
  await worker.shutdown(5_000);
  await queue.close();
  await app.close();
  substrate.close();
  await backend.close();
  await db.$disconnect();
  await gitlab.close();
  await rm(root, { recursive: true, force: true });
}
