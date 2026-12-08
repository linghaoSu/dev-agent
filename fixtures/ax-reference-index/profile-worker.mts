import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCodexApiKeyCredentialDelivery, createCopilotCredentialDelivery, createCredentialDeliveryRegistry } from "../../apps/server/src/credential-delivery.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { createLaunchRunnerSupport, launchRouteConfig } from "../../apps/server/src/launch-runner-support.ts";
import { createModulePorts } from "../../apps/server/src/module-ports.ts";
import { moduleTaskHandlers } from "../../apps/server/src/modules/index.ts";
import { enqueueChangeNotice } from "../../apps/server/src/modules/project-profile/change-notice.ts";
import { harvestResultOf } from "../../apps/server/src/modules/project-profile/harvest-apply.ts";
import { enqueueProfileHarvest } from "../../apps/server/src/modules/project-profile/harvest-scheduler.ts";
import { databaseClock, PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { projectProfileScope } from "../../apps/server/src/project-profile.ts";
import type { AxTask } from "../../packages/runner/src/ax/client.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { createAxBackend } from "../../apps/server/src/runtime/ax/ax-backend.ts";
import { retireTaskAxSandbox } from "../../apps/server/src/runtime/ax/task/retention.ts";
import { loadAxProjectReferenceRuntime } from "../../apps/server/src/runtime/ax/workspace/ax-project-reference-runtime.ts";
import { createTaskHandlerRegistry } from "../../apps/server/src/task-handlers.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import { enforceConfig, enforceWorkerDeps } from "../../tests/helpers/enforce-fixture.ts";
import { gitHttp } from "../docker-issue-plan/gitlab.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.KUBECTL_CONTEXT, "kind-ax-reference-oci");
assert.equal(process.env.FIXTURE_AX_PROJECT_REFERENCE, "1");
const { AX_REFERENCE_FIXTURE_ROOT: fixtureRoot, AX_ISSUE_PLAN_HOST: bridge, AX_PREPARER_TLS_DIR: tlsDir,
  AX_PREPARER_TLS_ADDRESS: preparerAddress, AX_PROFILE_TEMPLATE_NAME: name, AX_PROFILE_TEMPLATE_UID: uid,
  DATABASE_URL: databaseUrl, RUNNER_TEMP: runnerTemp } = process.env;
assert(fixtureRoot && bridge && tlsDir && preparerAddress && name && uid && databaseUrl && runnerTemp);
assert.equal(new URL(databaseUrl).hostname, "127.0.0.1");
assert.match(preparerAddress, /^127\.0\.0\.1:[0-9]+$/);
assert.match(process.env.AX_RUNNER_IMAGE ?? "", /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/);

const root = await mkdtemp(join(runnerTemp, "ax-profile-worker-"));
const identity = JSON.parse(await readFile(join(fixtureRoot, "image", "trees", "identity.json"), "utf8")) as {
  project: string; commits: { previous: string; current: string }; lock: string;
};
const gitRoot = join(fixtureRoot, "image", "git");
const project = { id: 1, pathWithNamespace: identity.project, defaultBranch: "main" };
const gitDir = join(gitRoot, `${project.pathWithNamespace}.git`);
const git = (...args: string[]) => execFileSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8", timeout: 5_000 }).trim();
assert.equal(git("rev-parse", "refs/heads/main"), identity.commits.current);
git("config", "uploadpack.allowReachableSHA1InWant", "true");
git("update-ref", "refs/heads/main", identity.commits.previous, identity.commits.current);
const mergeRequestIid = 12;
const now = new Date();
let gitReads = 0;
let branchReads = 0;
let origin = "";
const projectApi = `/api/v4/projects/${project.id}`;
const mergeApi = `${projectApi}/merge_requests`;
const mergePath = `${mergeApi}/${mergeRequestIid}`;
const gitPath = `/${project.pathWithNamespace}.git`;
const server = createServer((request, reply) => {
  const url = new URL(request.url!, origin);
  if (request.method === "GET" && url.pathname === `${gitPath}/info/refs` && url.searchParams.get("service") === "git-upload-pack" ||
      request.method === "POST" && url.pathname === `${gitPath}/git-upload-pack`) {
    gitReads++;
    gitHttp(request, reply, gitRoot, url);
    return;
  }
  const web = `${origin}/${project.pathWithNamespace}`;
  const merge = { id: mergeRequestIid, iid: mergeRequestIid, state: "merged", title: "Adjust the synthetic label",
    merged_at: now.toISOString(), updated_at: now.toISOString(), web_url: `${web}/-/merge_requests/${mergeRequestIid}`,
    sha: identity.commits.current, diff_refs: { base_sha: identity.commits.previous, head_sha: identity.commits.current } };
  const api: Record<string, unknown> = {
    [projectApi]: { id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "main", web_url: web },
    [mergeApi]: url.searchParams.get("state") === "merged" ? [merge] : [],
    [mergePath]: merge,
    [`${mergePath}/discussions`]: [{ id: "fixture", notes: [{ id: 9912, body: "Keep currency values as strings to preserve precision across API callers.",
      author: { username: "fixture-maintainer" }, created_at: now.toISOString() }] }],
    [`${mergePath}/commits`]: [],
    [`${mergePath}/notes`]: [],
  };
  if (request.method === "GET" && url.pathname === `${projectApi}/repository/branches/main`) {
    branchReads++;
    reply.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ name: "main", commit: { id: git("rev-parse", "refs/heads/main") } }));
    return;
  }
  if (request.method === "GET" && Object.hasOwn(api, url.pathname)) {
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(api[url.pathname]));
    return;
  }
  reply.writeHead(404).end();
});
server.listen(0, bridge);
await once(server, "listening");
const address = server.address();
assert(address && typeof address === "object");
origin = `http://${bridge}:${address.port}`;

const config = enforceConfig(loadConfig({ ...process.env, RUNNER_BACKEND: "ax", RUNNER_AX_PROJECTS: "", TASK_CONTROL_ENABLED: "false",
  AX_HTTP_PROXY: "", AX_SOCKS_PROXY_FILE: "", GITLAB_URL: origin, GITLAB_FE_PR_TOKEN: "synthetic-profile-gitlab",
  PUBLIC_BASE_URL: origin, DEFAULT_AGENT: "codex", CODEX_EXECUTABLE: "/opt/fixture/profile-codex", WORKSPACE_ROOT: join(root, "workspace"),
  CREDENTIALS_ROOT: join(root, "credentials"), CREDENTIALS_ROOT_HOST: join(root, "credentials"),
  CODEGRAPH_INSTALL_ENABLED: "0", CODEGRAPH_INIT_ENABLED: "0" }));
assert(config.ax?.substrateAddress && config.credentialsRoot);
const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const queue = createTaskQueue(undefined);
const gitlab = new GitLabClient({ baseUrl: origin, token: config.gitlabToken });
const tokens = createProxyTaskTokenService(store);
const credentialDelivery = createCopilotCredentialDelivery({ config, tokens });
const credentialDeliveries = createCredentialDeliveryRegistry([credentialDelivery, createCodexApiKeyCredentialDelivery({ config, tokens })]);
const bindingFile = join(root, "ax-project-reference.json");
await writeFile(bindingFile, JSON.stringify({ template: { name, uid }, lockPath: "pnpm-lock.yaml", router: {
  address: preparerAddress, authority: "reference-preparer.example.invalid", caFile: join(tlsDir, "ca.pem"),
  certFile: join(tlsDir, "accepted.pem"), keyFile: join(tlsDir, "accepted.key"),
} }), { mode: 0o600 });
const reference = await loadAxProjectReferenceRuntime(config.ax, bindingFile);
assert(reference);
const backend = await createAxBackend(config, store, { credentialDelivery, ...reference });
assert(backend.worker.prepareProjectInputs);
const substrate = new AxSubstrateReadClient({ address: config.ax.substrateAddress, caFile: config.ax.substrateCaFile,
  tokenFile: config.ax.substrateTokenFile, authority: config.ax.substrateAuthority });

try {
  const registry = createTaskHandlerRegistry(moduleTaskHandlers({ store, config, axProjectReferences: Boolean(backend.worker.prepareProjectInputs),
    prepareDefaultBranchCheckout: async () => { throw new Error("Unexpected host checkout for a project platform task"); },
    log: () => undefined, gitlabClient: () => gitlab, harvestGitLab: () => gitlab, enqueueTask: () => id => queue.enqueue(id),
  }));
  const runnerSupport = createLaunchRunnerSupport({ store, routeConfig: () => launchRouteConfig(config), handlers: () => registry });
  const ports = createModulePorts({ store, config, gitlabBot: gitlab, runnerSupport, enqueue: id => queue.enqueue(id), log: () => undefined,
    userAuth: { projectAccessLevel: async () => { throw new Error("The scheduled project producers use the fixture bot"); } } });
  const worker = createWorkerForQueue({ config, store, runner: backend.runner, ax: backend.worker, queue, gitlabClient: gitlab,
    taskHandlers: { registry, ports }, credentialDelivery, credentialDeliveries, ...enforceWorkerDeps(store, config) });
  const credential = await store.createCredential({ method: "apikey", agent: "codex", label: "Synthetic project fixture key",
    ownerGitlabUserId: 1, ownerUsername: "fixture", storageDir: "project-key", verifiedOk: true });
  await writeCredentialMaterial(join(config.credentialsRoot, "project-key"), "codex", "apiKey", "synthetic-project-fixture-key");
  await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex", targetKind: "system", boundByUserId: 1 });
  await store.updateProfileHarvestState(project.id, { enabled: true });
  await store.saveExportChangeSet({ projectId: project.id, mergeRequestIid, baseSha: identity.commits.previous, headSha: identity.commits.current,
    status: "ready", items: [{ changeId: "fixture:removed-label", surface: "proto", packageName: "fixture-label", exportName: "Label.text",
      change: "removed", effect: "deploy", before: "string text = 1", declPath: "packages/api/label.proto", declLine: 8 }],
    impact: { "fixture:removed-label": { projects: 1, references: 1, byLanguage: { ts: { projects: 1, references: 1 }, go: { projects: 0, references: 0 } },
      consumers: [2], goConsumers: [] } } });

  const harvest = await enqueueProfileHarvest({ store, gitlab, tasks: ports.tasks, config }, { state: { projectId: project.id }, now });
  assert("task" in harvest && harvest.created);
  const notice = await enqueueChangeNotice({ store, tasks: ports.tasks, defaultAgent: "codex" }, { project, mergeRequestIid, now });
  assert(notice.status === "queued");
  assert.equal(harvest.task.headSha, identity.commits.previous);
  assert.equal(notice.task.headSha, identity.commits.previous);
  assert.equal(branchReads, 2);
  assert.equal(gitReads, 0);
  git("update-ref", "refs/heads/main", identity.commits.current, identity.commits.previous);
  const settlements = new Map<string, Promise<void>>();
  queue.start(id => {
    const result = worker.processTask(id);
    settlements.set(id, result);
    return result;
  });
  const completedTasks: Array<typeof harvest.task> = [];
  for (const queued of [harvest.task, notice.task]) {
    let run: Promise<void> | undefined;
    const deadline = performance.now() + 120_000;
    while (!(run = settlements.get(queued.id)) && performance.now() < deadline) await delay(100);
    assert(run, "The real project Worker did not claim the queued task");
    await run;
    const task = await store.getTask(queued.id);
    assert(task && task.status === "COMPLETED", `${queued.trigger} ended as ${task?.status}: ${task?.errorMessage ?? "no diagnostic"}`);
    assert.equal(task.headSha, identity.commits.previous);
    assert(task.runnerExecution?.phase === "exited");
    const referenceSeed = (task.payload as { axProjectReferenceSeed?: { lockSha256?: string } }).axProjectReferenceSeed;
    assert.equal(referenceSeed?.lockSha256, identity.lock);
    const taskTokens = await db.proxyTaskToken.findMany({ where: { taskId: task.id },
      select: { credentialId: true, sessionId: true, revokedAt: true } });
    assert.equal(taskTokens.length, 1);
    assert.equal(taskTokens[0]?.credentialId, credential.id);
    assert.equal(taskTokens[0]?.sessionId, null);
    assert(taskTokens[0]?.revokedAt, "The real Worker must revoke the scoped launch token at completion");
    completedTasks.push(task);
  }
  assert.equal(branchReads, 2);
  assert(gitReads > 0);
  assert.equal(harvestResultOf((await store.getTask(harvest.task.id))?.payload)?.candidatesCreated, 1);
  assert((await store.listProfileRules(projectProfileScope(project.id))).some(rule => rule.status === "candidate" && rule.title === "Use strings for currency"));
  const drafts = await store.listChangeNotices({ providerProjectIds: [project.id] });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]?.status, "draft");
  assert.equal(drafts[0]?.summary, "Migrate callers to the new label");
  assert.equal(drafts[0]?.items[0]?.changeId, "fixture:removed-label");
  console.log("Both pinned AX project results were saved");

  const actors = new Map<string, AxTask>();
  for (const task of completedTasks) {
    const ref = task.runnerExecution!.execution.task;
    const before = await backend.worker.client.getTask(ref);
    assert(before?.status?.pinnedActorUid);
    assert.equal(before.spec.pinnedActorTemplateUid, uid);
    const actor = await substrate.getActor(ref);
    assert.equal(actor?.metadata.uid, before.status.pinnedActorUid);
    const control = backend.worker.client;
    const uidExpected = before.status.pinnedActorUid;
    assert(await control.verifyRunningPinnedActor(before), `${task.trigger} did not acknowledge its current pinned Actor through GetTask`);
    assert.equal(await control.verifyRunningPinnedActor({ ...before, status: { ...before.status, pinnedActorUid: randomUUID() } }), false);
    assert.equal(await control.verifyRunningPinnedActor({
      ...before, metadata: { ...before.metadata, creationTimestamp: { seconds: "1", nanos: 0 } },
    }), false);
    const unchanged = await control.getTask(ref);
    assert.equal(unchanged?.status?.pinnedActorUid, uidExpected);
    assert.equal(unchanged?.status?.conditions?.some(condition => condition.type === "BackendActorObservation") ?? false, false);
    assert(!actors.has(ref.name));
    actors.set(ref.name, before);
    assert.equal(task.runOwner, undefined, `${task.trigger} kept its completed Worker owner`);
    assert.equal(task.runClaimUntil, undefined, `${task.trigger} kept its completed Worker lease`);
  }
  console.log("Both completed AX project claims were released by the Worker");
  console.log("AX Control verified exact running pinned Actors and their assignments without changing either Task");
  // Exercise the production idle grace on the real clock and use the same
  // sweep entry point as the background timer.
  let idleSuspensions = 0;
  const suspendDeadline = performance.now() + 150_000;
  while (idleSuspensions < completedTasks.length && performance.now() < suspendDeadline) {
    idleSuspensions += await backend.suspendIdleSandboxes(error => { throw error; });
    if (idleSuspensions < completedTasks.length) await delay(1_000);
  }
  assert.equal(idleSuspensions, completedTasks.length);
  for (const task of completedTasks) {
    const ref = task.runnerExecution!.execution.task;
    const original = actors.get(ref.name);
    const actorUid = original?.status?.pinnedActorUid;
    assert(original && actorUid);
    const suspended = await backend.worker.client.getTask(ref);
    assert(suspended?.status?.phase === "Suspended" && suspended.status.pinnedActorUid === actorUid);
    assert.equal(await backend.worker.client.verifyRunningPinnedActor(original), false);
    const observed = await backend.worker.client.observeTaskBackend(suspended);
    assert(observed?.actorIdentity === "pinned" && observed.actorUid === actorUid &&
      observed.actorState === "ACTOR_STATE_SUSPENDED" && observed.assignment === "none-observed",
      `${task.trigger} pinned Actor still has an unconfirmed Worker assignment`);
  }
  console.log("Both pinned AX project Actors were suspended without Worker assignments");

  const cutoff = await databaseClock(db);
  for (const task of completedTasks) {
    const ref = task.runnerExecution!.execution.task;
    const actorUid = actors.get(ref.name)?.status?.pinnedActorUid;
    assert(await retireTaskAxSandbox(db, backend.worker.client, task.id, cutoff), `${task.trigger} sandbox was not eligible for retirement`);
    assert.equal(await backend.worker.client.getTask(ref), undefined);
    const cleanupDeadline = performance.now() + 30_000;
    let remaining = await substrate.getActor(ref);
    while (remaining && performance.now() < cleanupDeadline) {
      assert.equal(remaining.metadata.uid, actorUid);
      await delay(250);
      remaining = await substrate.getActor(ref);
    }
    assert.equal(remaining, undefined);
    assert.equal(await db.axCredentialReservation.count({ where: { taskId: task.id } }), 0);
  }
  console.log("AX project tasks used the pinned commit, saved both results and released both Actors");
} finally {
  await queue.close();
  substrate.close();
  await backend.close();
  await db.$disconnect();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await rm(root, { recursive: true, force: true });
}
