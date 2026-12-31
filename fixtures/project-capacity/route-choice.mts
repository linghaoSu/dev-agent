// Two projects share one Worker configuration, store, MR number and Issue number.
// The launch adapters observe a decision. They do not select a backend.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { openOwnedTaskSession } from "../../apps/server/src/http/task-session-open.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import type { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "../../apps/server/src/runner-route.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import type { ActorRunPlan } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import { checkReviewEgress } from "../../apps/server/src/runtime/substrate/check-egress.ts";
import { parseSubstrateDeploymentConfig } from "../../apps/server/src/runtime/substrate/review-config.ts";
import { SubstrateReviewDispatcher } from "../../apps/server/src/runtime/substrate/review-dispatch.ts";
import { SubstrateReviewReceipts } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
import { NativeSubstrateSessionRuntime } from "../../apps/server/src/runtime/substrate/session-runtime.ts";
import { sameSessionOpening } from "../../apps/server/src/store.ts";
import { observedRun, taskExecutionEvidence, verifiedExecutionBackend } from "../../apps/server/src/task-execution-evidence.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import type { AgentRunner, RunnerEvents } from "../../packages/runner/src/agent-runner.ts";
import { createSecretRedactor, type Task } from "../../packages/shared/src/index.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { createEnforceSessionManager } from "../../tests/helpers/enforce-session.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { approvalActor, ids, issue, origin, projects } from "./route-projects.mts";
import { sandboxes, type WorkKind } from "./sandboxes.mts";
import { mr, project, triggerActor } from "./workload.ts";

type Backend = "docker" | "substrate";
const { RUNNER_TEMP: root, CAPACITY_IMAGE: image } = process.env;
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert(root && image);
assert.equal(process.env.KUBECONFIG, root + "/project-tools.kubeconfig");
assert.equal(process.env.KUBECTL_CONTEXT, "kind-substrate-project-tools");
assert.match(process.env.DATABASE_URL ?? "", /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:\d+\/capacity_fixture$/);
const config = { ...loadConfig({
  GITLAB_URL: origin, RUNNER_DOCKER_NETWORK: "none", CODEGRAPH_INIT_ENABLED: "0",
  REVIEW_VIEW_ENABLED: "0", REVIEW_VIEW_HOVER_ENABLED: "0", AGENT_AUTH_MANAGER_USERS: triggerActor.username,
  WORKSPACE_ROOT: root + "/checkouts", CREDENTIALS_ROOT: root + "/fixture-auth", CREDENTIALS_ROOT_HOST: root + "/fixture-auth",
}), publicBaseUrl: "https://ci-agent.example", plannotatorArtifactDir: root + "/plans",
  plannotatorMode: "local" as const, plannotatorExecutable: "plannotator" };
const db = new PrismaClient();
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
// A replay counts as a takeover only when the store grants a different owner.
const owners = new Map<string, Set<string>>();
const claimTask = store.claimProcessTask.bind(store);
store.claimProcessTask = async input => {
  const claimed = await claimTask(input);
  if (claimed) {
    assert(claimed.runOwner);
    const seen = owners.get(claimed.id) ?? new Set<string>();
    seen.add(claimed.runOwner);
    owners.set(claimed.id, seen);
  }
  return claimed;
};
const runs = new PrismaActorRunStore(db);
const receipts = new SubstrateReviewReceipts(db);
const { adapters, gitlabClient, head, candidate, drafts } = await projects(config.workspaceRoot);
const pools = { docker: await sandboxes("docker", db, image), substrate: await sandboxes("substrate", db, image) };
const actorTemplate = pools.substrate.template!;
const template = { actorTemplate, atespace: actorTemplate.atespace, templateVersion: image.split("@sha256:")[1]!, rules: [] };
const rows: unknown[] = [];
const routes = new Map<Backend, string>();
const guests = new Map<string, { uid: string; backend: Backend; rounds: number; start: number; end: number;
  workerPodUid?: string; receipt?: ReturnType<typeof observedRun>; remove(): Promise<void> }>();
let hold = Promise.withResolvers<void>();
let paired = Promise.withResolvers<void>();
let count = 0;

async function execute(key: string, kind: WorkKind, backend: Backend, plan?: ActorRunPlan, checkOwner?: () => Promise<void>,
  executionId = "") {
  assert(!guests.has(key), "duplicate dispatch " + key);
  const guest = await pools[backend].open(key, kind, head, plan, checkOwner);
  const entry = { uid: guest.uid, backend, start: Date.now(), end: 0, rounds: 0, remove: guest.remove };
  guests.set(key, entry);
  if ("assignment" in guest) {
    const { workerPod, workerPool, workerNamespace, workerPodUid } = guest.assignment;
    const read = async (ref: string) => JSON.parse((await promisify(execFile)("kubectl", [
      "--context=kind-substrate-project-tools", "--namespace", workerNamespace, "get", ref, "-o", "json",
    ], { timeout: 15_000 })).stdout);
    const pool = await read("workerpools.ate.dev/" + workerPool);
    const pod = await read("pod/" + workerPod);
    assert.equal(pod.metadata.uid, workerPodUid, "Actor assignment refers to a different Worker Pod");
    assert.equal(pod.metadata.labels["ate.dev/worker-pool"], workerPool, "Actor assignment and Worker Pool disagree");
    assert.equal(pool.spec.sandboxClass ?? "gvisor", "gvisor", "expected a gVisor Worker Pool");
    assert(pod.status.conditions.some((c: { type: string; status: string }) => c.type === "Ready" && c.status === "True"),
      "assigned Worker Pod is not ready");
    guests.get(key)!.workerPodUid = workerPodUid;
  }
  assert.equal(Boolean(guests.get(key)!.workerPodUid), backend === "substrate");
  if (++count === 2) paired.resolve();
  assert(count <= 2);
  await hold.promise;
  const result = await guest.read(false);
  entry.end = Date.now();
  entry.rounds = result.rounds;
  assert(result.rounds > 0);
  if (kind !== "terminal") {
    const task = await store.getTask(key);
    assert(task?.runOwner);
    guests.get(key)!.receipt = backend === "substrate" ? observedRun(backend, key, plan!.runId, entry.uid)
      : observedRun(backend, key, task.runOwner, executionId);
    if (kind === "implement") {
      assert("markdown" in result.output && result.output.markdown.includes(key));
      const bundle = await candidate(task.project.id, result.output.markdown);
      return { output: result.output, bundle };
    }
  }
  return { output: result.output };
}

const role = (task: Task) => task.mergeRequest ? "review" : task.trigger === "ISSUE_ASSIGNED_PLAN" ? "plan" : "implement";
async function docker({ taskId, executionId }: { taskId: string; executionId?: string }, events: RunnerEvents) {
  const { output } = await execute(taskId, role((await store.getTask(taskId))!), "docker", undefined, undefined, executionId);
  const text = "markdown" in output ? output.markdown : JSON.stringify(output.review);
  events.onStdout(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n");
  return 0;
}
const runner = { ensurePersistentContainer: async ({ containerName }: { containerName: string }) => containerName,
  executePromptInContainer: docker, executePrompt: docker } as unknown as AgentRunner;

// The synthetic Manager signs only this guest's result. The real receipt
// store validates the Actor binding, task owner, target, signature and bundle.
async function native(plan: ActorRunPlan, _signal?: AbortSignal, checkOwner?: () => Promise<void>) {
  const { taskId, runId, targetSha } = plan;
  assert.equal(runId, taskId);
  assert.equal(targetSha, head);
  const task = (await store.getTask(taskId))!;
  const { output, bundle } = await execute(taskId, role(task), "substrate", plan, checkOwner).catch(error => {
    // Worker logs retain the public failure only. Keep fixture frames without request bodies.
    if (error instanceof Error) console.error(error.stack?.split("\n").filter(line => /^\s+at /.test(line)).slice(0, 12));
    throw error;
  });
  const run = (await runs.get(runId))!;
  const actor = { ...run.actor, uid: guests.get(taskId)!.uid };
  assert.equal(run.progress.actorUid, actor.uid);
  const input = await receipts.input(actor);
  assert.equal(input?.repositoryUrl, origin + "/" + task.project.pathWithNamespace + ".git");
  const key = generateKeyPairSync("ed25519");
  assert.equal(await receipts.bindManagerKey(runId, actor, key.publicKey.export({ format: "jwk" }).x!), "accepted");
  const result = "review" in output ? { status: "completed" as const, targetSha, ...output }
    : { status: "planned" as const, targetSha, ...output };
  const rawBody = Buffer.from(JSON.stringify(bundle ?? result));
  const context = Buffer.from("ci-agent.substrate.review." + (bundle ? "git-candidate" : "result") + ".v1\n" + runId + "\n" + actor.uid + "\n");
  const signature = sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]), key.privateKey).toString("base64url");
  const proof = { rawBody, signature };
  assert.equal(bundle ? await receipts.recordGitCandidate(runId, actor, bundle, proof)
    : await receipts.recordResult(runId, actor, result, proof), "accepted");
  return run;
}

function settings(initialReviewBackend: Backend) {
  const pin = (key: string) => "registry.example.test/fixture@sha256:" + key.repeat(64);
  const images = { codex: pin("a"), manager: pin("b"), checkout: pin("c") };
  return parseSubstrateDeploymentConfig({
    address: "control.example.test:443", atespace: actorTemplate.atespace, tokenFile: "/fixture/token",
    review: { project: { id: 11, pathWithNamespace: project(11).pathWithNamespace }, reviewOrigin: "https://callback.example.test",
      gitlabCredentialUri: "ate-secret://k8s.io/demo/gitlab/read", images, model: { provider: "codex-native-oauth" },
      workerSelector: { workload: "counter" }, resources: {}, initialReviewBackend,
      allowIssuePlan: true, approvedIssueImplementation: { images } },
    session: { routerOrigin: "https://router.example.test", routerCaFile: "/fixture/ca", routerCertFile: "/fixture/cert",
      routerKeyFile: "/fixture/key", capabilityKeyFile: "/fixture/cap", images: { session: pin("d"), checkout: images.checkout } },
  });
}
async function worker(initial: Backend) {
  const deployment = settings(initial);
  const configured = await checkReviewEgress({}, "routes", { config, settings: deployment });
  assert(configured.includes("project=11 initial-review=" + initial));
  assert(configured.includes("issue-plan=substrate issue-implementation=substrate"));
  assert(configured.includes("native-terminal=enabled") && configured.includes("Unlisted projects use Docker"));
  assert(!configured.includes("project=22"));
  routes.set(initial, configured);
  const review = deployment.review!;
  const substrateReview = new SubstrateReviewDispatcher({
    project: review.project, initialReviewBackend: review.initialReviewBackend, allowIssuePlan: review.allowIssuePlan,
    allowApprovedIssueImplementation: Boolean(review.approvedIssueImplementation), modelProvider: review.model.provider,
    gitlabOrigin: origin, gitlab: gitlabClient, actors: { start: native }, runs, receipts, plan: async () => template,
  });
  const reporter = { reportSuccess: async () => {}, reportFailure: async () => {} } as unknown as GitLabReporter;
  return createEnforceWorker(store, { ...config }, runner, reporter, { ...adapters, substrateReview });
}
const app = await createEnforceServerApp({ store, queue: createTaskQueue(undefined), runner, config: { ...config },
  gitlabClient: { getMergeRequest: async () => ({}), getProjectMemberAccessLevel: async () => 30 } });

async function verify(id: string, expected: Backend) {
  const task = (await store.getTask(id))!;
  assert.equal(task.status, "COMPLETED");
  const guest = guests.get(id)!;
  const events = await store.listAuditEvents({ taskId: id });
  const evidence = taskExecutionEvidence(task, events);
  assert.equal(events.filter(e => e.action === "execution_receipt").length, 1);
  assert.equal(verifiedExecutionBackend(task, evidence), expected);
  assert.equal(guest.backend, expected);
  assert.equal(evidence.runId, guest.receipt?.runId);
  const route = isPinnedSubstrateReview(task) ? "substrate" : savedRunnerRoute(task) ?? "implicit";
  if (route !== "implicit") assert.equal(route, expected);
  const detail = (backend: Backend) => app.inject({ method: "GET", url: "/api/tasks/" + id + "?expectedBackend=" + backend });
  const ok = await detail(expected);
  const wrong = await detail(expected === "docker" ? "substrate" : "docker");
  assert.equal(ok.statusCode, 200);
  assert.equal(wrong.statusCode, 409);
  const { execution } = ok.json().task;
  assert.equal(execution.runId, guest.receipt!.runId);
  if (task.trigger === "ISSUE_ASSIGNED_PLAN") assert.deepEqual(execution.effect, { stage: "generated", source: "plan" });
  if (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION") {
    assert.equal(execution.effect.stage, "pushed");
    assert.equal(execution.effect.headSha, drafts.get(task.project.id)?.sha);
  }
  return { task, route, execution, expectedStatus: ok.statusCode, oppositeStatus: wrong.statusCode };
}

class Terminal extends EventEmitter {
  write() {}
  async terminate() { this.emit("close"); }
}
class Socket extends EventEmitter {
  output = "";
  closed?: number;
  send(value: string) { this.output += value; }
  close(code: number) { this.closed = code; }
}
const user = (id: number) => ({ id, username: "reader-" + id, accessToken: "synthetic", scopes: ["api", "write_repository"],
  accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
const terminalHandles = new Map<string, { handle: Terminal; response: ReturnType<typeof execute> }>();
function terminal(id: string, backend: Backend) {
  assert(!terminalHandles.has(id));
  const handle = new Terminal();
  const response = store.getSession(id).then(opening => {
    assert(opening?.status === "OPEN");
    if (backend === "docker") return execute(opening.id, "terminal", backend);
    const checkOwner = async () => {
      const current = await store.getSession(id);
      assert(current?.status === "OPEN" && sameSessionOpening(current, opening) &&
        current.gitlabUserId === opening.gitlabUserId && Date.parse(current.expiresAt) > Date.now(), "Session owner changed");
    };
    return execute(opening.id, "terminal", backend,
      { ...template, taskId: id, targetSha: head, sessionId: opening.id, runId: opening.id }, checkOwner);
  });
  terminalHandles.set(id, { handle, response });
  return handle;
}
function sessionManager(enabled: boolean) {
  const sessions = createEnforceSessionManager(store, { ...config, gitlabOAuthClientId: "synthetic-client",
    gitlabOAuthClientSecret: "synthetic-secret", gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64") },
  { startInteractive: ({ taskId }) => terminal(taskId, "docker") }, undefined, undefined, undefined, createProxyTaskTokenService(store));
  const selected = settings("docker");
  if (enabled && selected.session) {
    const scope = new NativeSubstrateSessionRuntime({ project: selected.review!.project, secondary: new Map() } as never);
    sessions.installSubstrateSessions({
      acceptsProject: scope.acceptsProject.bind(scope), acceptsTask: scope.acceptsTask.bind(scope),
      start: async task => ({ process: terminal(task.id, "substrate"), redactor: createSecretRedactor([]) }),
      close: async () => {},
    });
  }
  return sessions;
}
const sessions = sessionManager(true);
const open = (task: Task, manager = sessions) =>
  openOwnedTaskSession({ store, sessions: manager, gitlabUserClientFactory: () => gitlabClient }, task, user(task.project.id));

async function session(task: Task) {
  const { current } = await open(task);
  const socket = new Socket(), other = new Socket();
  try {
    await sessions.attach(task.id, user(99), other);
    assert.equal(other.closed, 4403);
    assert(!terminalHandles.has(task.id));
    await sessions.attach(task.id, user(task.project.id), socket);
    const launch = terminalHandles.get(task.id);
    assert(launch);
    const { output } = await launch.response;
    assert("markdown" in output && output.markdown === "terminal " + current.id);
    launch.handle.emit("data", output.markdown);
    assert(socket.output.includes(output.markdown));
    assert.equal(other.output, "");
    if (guests.get(current.id)!.backend === "substrate") {
      const run = await runs.get(current.id);
      assert.equal(run?.taskId, task.id);
      assert.equal(run?.sessionId, current.id);
      assert.equal(run?.progress.actorUid, guests.get(current.id)!.uid);
    }
  } finally { await sessions.close(task.id, current); }
  assert.equal((await store.getSession(task.id))?.status, "CLOSED");
  return current.id;
}

// Hold both guests after /start. A queued task and a launch intent cannot
// satisfy this barrier, and a second consumer must leave both owners alone.
async function pair(label: string, tasks: Task[], expectedA: Backend, selected?: Awaited<ReturnType<typeof worker>>,
  switched?: Awaited<ReturnType<typeof worker>>, expectedTakeovers = 0) {
  count = 0;
  paired = Promise.withResolvers<void>();
  hold = Promise.withResolvers<void>();
  const keys = new Set(guests.keys());
  const work = tasks.map(async task => {
    if (!selected) return session(task);
    await selected.processTask(task.id);
    const current = await store.getTask(task.id);
    if (current?.status !== "COMPLETED") {
      const log = (await store.getLogs(task.id)).filter(line => line.stream === "system").slice(-4).map(line => line.message);
      throw Error([label, task.project.id, current?.status, ...log].join(" "));
    }
    return task.id;
  });
  const both = Promise.all(work);
  try {
    await Promise.race([paired.promise, both, new Promise<void>((_, reject) =>
      setTimeout(() => reject(Error("Guest pair timed out " + label)), 150_000).unref())]);
    assert.equal(count, 2);
    if (switched) for (const t of tasks) {
      const running = (await store.getTask(t.id))!;
      assert.equal(running.status, "RUNNING");
      await switched.processTask(t.id);
      assert.equal((await store.getTask(t.id))?.runOwner, running.runOwner);
    }
    hold.resolve();
    const ids = await both;
    const live = ids.map(id => guests.get(id)!);
    assert.notEqual(live[0]!.uid, live[1]!.uid);
    assert(Math.max(...live.map(g => g.start)) <= Math.min(...live.map(g => g.end)));
    for (const [i, task] of tasks.entries()) {
      const guest = live[i]!;
      const expected = i === 0 ? expectedA : "docker";
      console.log("dispatch", label, task.project.id, task.id, "expected", expected, "observed", guest.backend);
      assert.equal(guest.backend, expected);
      if (switched) await switched.processTask(task.id);
      const receipt = await verify(task.id, expected);
      const takeovers = (owners.get(task.id)?.size ?? 0) - 1;
      if (switched) assert.equal(takeovers, expectedTakeovers, label + " project " + task.project.id);
      const { uid, backend, rounds, start, end, workerPodUid } = guest;
      const row = { label, project: task.project.id, task: task.id, trigger: task.trigger, expected,
        ...(workerPodUid ? { sandbox: "gvisor", workerPodUid } : { sandbox: "docker" }),
        saved: receipt.route, backend, uid, rounds, start, end, execution: receipt.execution,
        expectedStatus: receipt.expectedStatus, oppositeStatus: receipt.oppositeStatus,
        ...(switched && { takeovers, liveReplay: "same-owner", completedReplay: "single-receipt" }),
        ...(!selected && { opening: ids[i], terminal: "owner received marker", otherUser: 4403, status: "CLOSED" }) };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
    assert.equal(count, 2);
  } finally {
    hold.resolve();
    await Promise.allSettled(work);
    for (const [key, guest] of guests) if (!keys.has(key)) await guest.remove();
  }
  return Promise.all(tasks.map(async task => (await store.getTask(task.id))!));
}

const review = (iid: number) => Promise.all(ids.map(id => store.createTask({
  project: project(id), mergeRequest: mr(iid), trigger: "SLASH_REVIEW", headSha: head,
  agent: "codex", generation: 1, triggerActor, payload: {},
})));

// Shutdown just as a successful claim returns. The Worker itself releases the
// claim before launch, preserving the route for a replacement with new settings.
async function handoff(iid: number, initial: Backend) {
  const tasks = await review(iid);
  const claim = store.claimProcessTask.bind(store);
  for (const task of tasks) {
    const owner = await worker(initial);
    let drained: Promise<void> | undefined;
    store.claimProcessTask = async input => {
      const result = await claim(input);
      assert.equal(result?.id, task.id);
      assert.equal(input.substrateReview, initial === "substrate" && task.project.id === 11);
      drained = owner.shutdown();
      return result;
    };
    try { await owner.processTask(task.id); await drained; }
    finally { store.claimProcessTask = claim; }
    const pending = (await store.getTask(task.id))!;
    assert(pending.status === "PENDING" && pending.startedAt && !pending.runOwner && !guests.has(task.id));
    console.log("released before launch", pending.project.id, pending.id, "claimed", pending.project.id === 11 ? initial : "docker",
      "saved", isPinnedSubstrateReview(pending) ? "substrate" : savedRunnerRoute(pending));
  }
  return tasks;
}
try {
  for (const id of ids) await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(id) },
    { perAgent: { codex: { model: "gpt-5.5" } } });
  const initial = await worker("substrate"), switched = await worker("docker");
  const queued = await review(102);
  const original = await pair("original", await review(101), "substrate", initial, switched);
  for (const task of queued) assert(!isPinnedSubstrateReview(task) && !savedRunnerRoute(task));
  const fresh = await pair("first claim after switch", queued, "docker", switched, initial);
  await pair("handoff after switching to Docker", await handoff(103, "substrate"), "substrate", switched, initial, 1);
  await pair("handoff after switching back", await handoff(104, "docker"), "docker", initial, switched, 1);
  await assert.rejects(open(original[0]!, sessionManager(false)), /unavailable/);
  await pair("original terminals after switch", original, "substrate");
  await pair("new terminals after switch", fresh, "docker");
  const plans = await pair("Issue planning after review switch", await Promise.all(ids.map(id => store.createTask({
    project: project(id), issue, trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", triggerActor, payload: {},
  }))), "substrate", switched, initial);
  const implementations = await Promise.all(plans.map(async plan => {
    const archive = (await store.getIssuePlanArtifactForTask(plan.id))!;
    assert.equal(archive.projectId, plan.project.id);
    assert((await readFile(archive.sourcePath, "utf8")).includes(plan.id));
    const approvedPlan = { artifactId: archive.id, planHash: archive.planHash, approvalNoteId: "42" };
    const task = await store.createTask({ project: plan.project, issue, agent: "codex", trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      approvalActor, payload: { approvedPlan } });
    await store.approveIssuePlanArtifact({ artifactId: archive.id, approvalActor, implementationTaskId: task.id, approvalNoteId: "42" });
    return task;
  }));
  await pair("approved implementation", implementations, "substrate", switched, initial);
  for (const task of implementations) {
    const draft = drafts.get(task.project.id)!;
    assert(draft.description.includes(task.id));
    assert(draft.description.includes((task.payload as { approvedPlan: { planHash: string } }).approvedPlan.planHash));
  }
  assert.notEqual(drafts.get(11)!.sha, drafts.get(22)!.sha);
  await writeFile(root + "/capacity/route-choice.json", JSON.stringify({
    source: process.env.GITHUB_SHA, image, projects: ids, routes: Object.fromEntries(routes), initialReview: ["substrate", "docker"],
    switchedReview: ["docker", "docker"], issuePlanAndApproval: ["substrate", "docker"],
    session: "follows source task, unavailable without native runtime", draftPlanAndTaskMatched: true,
    transport: "synthetic GitLab, model, Manager signing and interactive terminal adapters", rows,
  }, null, 2));
} finally {
  await app.close();
  await pools.substrate.close();
  await db.$disconnect();
}
