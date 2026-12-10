import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { finalAssistantMessage, parseAgentTranscript, type Task } from "../../packages/shared/src/index.ts";
import Fastify from "fastify";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { axPublicMrQuestionFromTask } from "../../apps/server/src/review-question/public-task.ts";
import { taskAxSandboxRef } from "../../apps/server/src/runtime/ax/task/sandbox.ts";
import { axSessionExecutionId, axSessionSandboxName, claimAxSessionRuntime, checkpointAxSessionRuntime } from "../../apps/server/src/runtime/ax/session/runtime.ts";
import type { InteractiveSessionRuntime } from "../../apps/server/src/ports/interactive-session-runtime.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { classifyGitLabReportError, GitLabReporter } from "../../apps/server/src/reporter.ts";
import { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { drainAxStatusNoteWork, enableAxStatusNoteDrain, stopAxStatusNoteRetries } from "../../apps/server/src/status-note.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerPreparationDependencies } from "../../apps/server/src/worker.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const image = process.env.AX_RUNNER_IMAGE;
const { AX_SUBSTRATE_ADDRESS: address, AX_SUBSTRATE_CA_FILE: caFile,
  AX_SUBSTRATE_TOKEN_FILE: tokenFile, AX_SUBSTRATE_AUTHORITY: authority } = process.env;
assert(image && /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/.test(image));
assert(address && /^127[.]0[.]0[.]1:[0-9]+$/.test(address) && caFile && tokenFile && authority);

const noFindings = process.argv.includes("--no-findings");
const liveBridge = process.argv.includes("--live-turn-bridge");
const reportRecovery = !noFindings && !liveBridge;
const turnId = randomUUID();
const bridgeQuestion = "what did the selected turn confirm?";
const project = { id: liveBridge ? 323 : noFindings ? 322 : 321, pathWithNamespace: "synthetic/project" };
const mergeRequest = { iid: 23, sourceBranch: "change", targetBranch: "main" };
const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
const mr = { id: 223, iid: mergeRequest.iid, project_id: project.id, state: "opened", sha: headSha, source_branch: "change",
  target_branch: "main", diff_refs: { head_sha: headSha, base_sha: baseSha, start_sha: startSha } };
const owner = { id: 42, username: "fixture-owner", accessToken: "synthetic-oauth", scopes: ["read_api"],
  accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() };
const otherReviewer = { id: 43, username: "fixture-other-reviewer", email: "reviewer@example.com" };
const path = `/api/v4/projects/${project.id}/merge_requests/${mr.iid}`;
const asked = { id: 291, body: liveBridge ? `/ask approved-terminal-turn=${turnId}\n${bridgeQuestion}`
  : noFindings ? "/ask what does the diff-only-marker change?" : "/ask what did the review find?", author: { id: owner.id, username: owner.username },
  created_at: new Date().toISOString(), system: false, internal: false, confidential: false };
const followup = { ...asked, id: 292, body: "/ask followup-reference-question" };
const expectedFollowup = "Previous reference: first-public-answer-731.";
const version = { id: 37, merge_request_id: mr.id, created_at: new Date(Date.now() - 60_000).toISOString(),
  head_commit_sha: headSha, base_commit_sha: baseSha, start_commit_sha: startSha, state: "collected" };
const published = { id: 29, body: "published-finding-marker", author: { id: 99 }, system: false, internal: false, confidential: false,
  project_id: project.id, noteable_id: mr.id, noteable_iid: mr.iid, noteable_type: "MergeRequest" };
const notes: Array<{ id: number; body: string }> = [];
const expectedAnswer = noFindings ? "Answer from current-diff-marker alone."
  : "Answer from published-finding-marker and current-diff-marker. Reference: first-public-answer-731.";
const answerWrites: number[] = [];
const noteWrites: Array<{ method: "POST" | "PUT"; status: number }> = [];
let otherDiscussionReads = 0;
const loseQueuedNoteResponse = process.env.AX_FIXTURE_LOSE_QUEUED_NOTE_RESPONSE === "true";
let queuedNoteCreates = 0;
let queuedNoteReadbacks = 0;
let deniedAnswerUpdates = 0;
const gitlab = Fastify();
gitlab.addHook("onResponse", async (request, reply) => {
  if (noteWrites.length >= 16) return;
  const route = request.routeOptions.url;
  if (request.method === "POST" && route === path + "/notes") noteWrites.push({ method: "POST", status: reply.statusCode });
  if (request.method === "PUT" && route === path + "/notes/:id") noteWrites.push({ method: "PUT", status: reply.statusCode });
});
gitlab.get("/api/v4/user", async () => ({ id: 99, username: "fixture-bot" }));
gitlab.get(`/api/v4/projects/${project.id}`, async request => ({
  id: project.id, path_with_namespace: project.pathWithNamespace,
  ...(request.headers.authorization === `Bearer ${owner.accessToken}` ? { permissions: { project_access: { access_level: 20 } } } : {}),
}));
gitlab.get(path, async () => mr);
gitlab.get(path + "/versions", async () => [version]);
gitlab.get(path + "/versions/37", async () => ({ ...version, diffs: [
  { old_path: "file.ts", new_path: "file.ts", diff: "@@ -1 +1 @@\n-old\n+current-diff-marker" },
] }));
gitlab.get(path + "/discussions/published", async () => ({ id: "published", notes: [published] }));
gitlab.get(path + "/discussions/other-reviewer", async () => {
  otherDiscussionReads += 1;
  return { id: "other-reviewer", notes: [{ ...published, id: 30, body: "other-reviewer-marker" }] };
});
gitlab.get(path + "/notes/:id", async (request, reply) => {
  const { id } = request.params as { id: string };
  const result = [asked, followup, ...notes].find(note => String(note.id) === id);
  return result ? { ...published, ...result } : reply.code(404).send();
});
gitlab.get(path + "/notes", async request => {
  const query = request.query as { per_page?: string; sort?: string };
  if (query.per_page === "20" && query.sort === "desc") queuedNoteReadbacks += 1;
  return notes.map(note => ({ ...note, author: { id: 99 }, project_id: project.id,
    noteable_iid: mr.iid, noteable_id: mr.id, noteable_type: "MergeRequest",
    system: false, confidential: false, internal: false }));
});
gitlab.post(path + "/notes", async (request, reply) => {
  queuedNoteCreates += 1;
  const note = { id: 1000 + notes.length, body: (request.body as { body: string }).body.trimEnd() };
  notes.push(note);
  if (loseQueuedNoteResponse && queuedNoteCreates === 1) {
    reply.hijack();
    reply.raw.destroy();
    return;
  }
  return reply.code(201).send(note);
});
gitlab.put(path + "/notes/:id", async (request, reply) => {
  const update = request.params as { id: string };
  const note = notes.find(note => String(note.id) === update.id);
  if (!note) return reply.code(404).send();
  const body = (request.body as { body: string }).body;
  if (reportRecovery && deniedAnswerUpdates === 0 && body.includes(expectedAnswer)) {
    deniedAnswerUpdates += 1;
    return reply.code(503).send();
  }
  note.body = body;
  if (note.body.includes(expectedAnswer) || note.body.includes(expectedFollowup)) answerWrites.push(note.id);
  return note;
});
const origin = await gitlab.listen({ host: "127.0.0.1", port: 0 });
const root = await mkdtemp(join(tmpdir(), "ax-public-ask-"));
const credential = `fixture-ask-oauth-owner-${project.id}`;
const otherCredential = `fixture-ask-oauth-other-${project.id}`;
await mkdir(join(root, "credentials", credential), { recursive: true, mode: 0o700 });
await writeFile(join(root, "credentials", credential, "auth.json"), "{}", { mode: 0o600 });
const config = loadConfig({ ...process.env, RUNNER_BACKEND: "ax", RUNNER_AX_PROJECTS: "", TASK_CONTROL_ENABLED: "true",
  GITLAB_URL: origin, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
  GITLAB_OAUTH_CLIENT_ID: "fixture-client", GITLAB_OAUTH_CLIENT_SECRET: "synthetic-oauth-client-secret",
  GITLAB_WEBHOOK_SECRET: "", PUBLIC_BASE_URL: "https://dev-agent.example", DEFAULT_AGENT: "codex",
  WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: join(root, "credentials"), CREDENTIALS_ROOT_HOST: join(root, "credentials"),
  CODEX_EXECUTABLE: "/opt/fixture/public-ask-codex", CODEGRAPH_INIT_ENABLED: "0", BROWSER_ARTIFACT_ROOT: "",
});
const databaseUrl = config.databaseUrl;
assert(databaseUrl);
const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
enableAxStatusNoteDrain(store);
const userAuth = new GitLabUserAuth(config, store);
userAuth.authenticateUserId = async id => id === owner.id ? owner : undefined;
const client = new GitLabClient({ baseUrl: origin, token: config.gitlabToken });
const reporter = new GitLabReporter(client, config.publicBaseUrl);
const queue = createTaskQueue(undefined);
const substrate = new AxSubstrateReadClient({ address, caFile, tokenFile, authority });
const backend = await loadAxBackend(config, store, {
  credentialDelivery: createCopilotCredentialDelivery({ config, tokens: createProxyTaskTokenService(store) }),
});
assert(backend?.runner && backend.worker.controlled, "Task control must be available while public questions use ordinary AX");
const runner = backend.runner;
const sandboxClient = backend.worker.client;
await store.createCredential({ id: credential, agent: "codex", method: "oauth", label: "synthetic", ownerGitlabUserId: owner.id,
  ownerUsername: owner.username, storageDir: credential });
await store.createCredential({ id: otherCredential, agent: "codex", method: "oauth", label: "synthetic other reviewer",
  ownerGitlabUserId: otherReviewer.id, ownerUsername: otherReviewer.username });
await store.createCredentialBinding({ credentialId: credential, runnerAgent: "codex", targetKind: "project",
  targetRef: String(project.id), boundByUserId: owner.id });
const scope = { projectId: project.id, mergeRequestIid: mr.iid, headSha, generation: 1 };
await store.upsertMergeRequestLifecycle({ ...scope, status: "OPEN", containerId: "", workspacePath: "" });
const source = await store.createTask({ project, mergeRequest, headSha, generation: 1, trigger: "SLASH_REVIEW", agent: "codex",
  triggerActor: { gitlabUserId: owner.id, username: owner.username, email: "fixture@example.com" },
  payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: credential }, privateText: "private-only-marker" },
});
const publication = { status: "COMPLETED", reportStatus: "REPORTED", reportableGeneration: 1, reportableHeadSha: headSha } as const;
if (noFindings) {
  const reviewStatusNoteId = await reporter.reportQueued(source);
  assert(reviewStatusNoteId);
  const output = JSON.stringify({
    type: "item.completed", item: {
      type: "agent_message", text: JSON.stringify({ changeSummary: "zero-review-summary-marker", comments: [] }),
    },
  });
  const outcome = await reporter.reportSuccess({ ...source, status: "COMPLETED", statusNoteId: reviewStatusNoteId }, [output]);
  assert(outcome);
  assert.deepEqual(outcome.findingDiscussions, []);
  await store.updateTask(source.id, { ...publication, statusNoteId: reviewStatusNoteId,
    publishedReviewDiscussions: outcome.findingDiscussions });
  noteWrites.length = 0;
  queuedNoteCreates = 0;
  queuedNoteReadbacks = 0;
} else {
  await store.updateTask(source.id, { ...publication, publishedReviewDiscussions: [{ findingIndex: 0, discussionId: "published",
    noteUrl: `${origin}/synthetic/project/-/merge_requests/${mr.iid}#note_29` }] });
}
const priorNotes = notes.map(note => ({ ...note }));
await store.addLog(source.id, "stdout", "private-only-marker");
const other = await store.createTask({ project, mergeRequest, headSha, generation: 1, trigger: "SLASH_REVIEW", agent: "codex",
  triggerActor: { gitlabUserId: otherReviewer.id, username: otherReviewer.username, email: otherReviewer.email },
  dedupeSuffix: "other-reviewer", payload: { providerResolved: { actual: "default", nativeMethod: "oauth",
    credentialId: otherCredential } },
});
const otherDiscussions = [{ findingIndex: 0, discussionId: "other-reviewer",
  noteUrl: `${origin}/synthetic/project/-/merge_requests/${mr.iid}#note_30` }];
await store.updateTask(other.id, { ...publication, publishedReviewDiscussions: otherDiscussions });
assert.notEqual(other.id, source.id);
const { view } = await store.createReviewView({ ...scope, baseSha, startSha, reviewTaskId: other.id, status: "GENERATING" });
await store.updateReviewView(view.id, { status: "READY", findingDiscussions: otherDiscussions });
let bridgeEnabled = false;
let bridgeCalls = 0;
let sessions: SessionManager | undefined;
if (liveBridge) {
  await store.updateTask(source.id, { payload: { ...(source.payload as Record<string, unknown>), runnerRoute: "ax" } });
  const session = await store.createSession(source.id, "codex", undefined, new Date(Date.now() + 240_000).toISOString());
  await store.bindSessionUser(source.id, owner.id, owner.username);
  const identity = { taskId: source.id, sessionId: session.id, gitlabUserId: owner.id };
  const prepared = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
    execution: { task: { name: axSessionSandboxName(session.id, owner.id), atespace: config.ax!.atespace },
      executionId: axSessionExecutionId(session.id, owner.id, "agent"), requestHash: "a".repeat(64),
      requestPath: "/workspace/private/input/request.json", directory: "/workspace/private/execution" } } as const;
  const runtime = await claimAxSessionRuntime(db, { ...identity, prepared });
  assert(runtime);
  const claim = { ...identity, runOwner: runtime.runOwner };
  await checkpointAxSessionRuntime(db, { ...claim, checkpoint: { ...prepared, phase: "starting", revision: 1 } });
  await checkpointAxSessionRuntime(db, { ...claim, checkpoint: { ...prepared, phase: "running", revision: 2, processId: "synthetic-live-bridge" } });
  const controlled: InteractiveSessionRuntime = {
    async start() { throw new Error("The bridge must not start a Session"); },
    async liveQuestionChannel(selected) {
      if (!bridgeEnabled || selected.taskId !== source.id || selected.sessionId !== session.id || selected.gitlabUserId !== owner.id ||
          selected.credentialId !== credential || selected.turnId !== turnId || selected.headSha !== headSha) return;
      return { runOwner: runtime.runOwner, async answer(question, options) {
        assert.equal(question, bridgeQuestion);
        assert(await options.stillAuthorized());
        bridgeCalls += 1;
        return expectedAnswer;
      } };
    },
  };
  sessions = new SessionManager(store, config, runner, undefined, undefined, undefined, undefined, controlled);
}
const { enqueueTask, enqueueReportRetry } = createWorkerPreparationDependencies({ queue });
const worker = await createEnforceWorker(store, config, runner, reporter, { ax: backend.worker, gitlabClient: client,
  enqueueTask, enqueueReportRetry, liveQuestionChannel: sessions?.liveQuestionChannel.bind(sessions),
  userAuth: { authenticateUserId: userAuth.authenticateUserId, hasWriteScope: () => false },
});
const app = await createEnforceServerApp({ config, store, queue, runner, gitlabClient: client, statusReporter: reporter, userAuth, sessions });
let deliveredTaskId: string | undefined;
let deliveredTaskCount = 0;
let firstDelivery: Promise<void> | undefined;
let recoveryDatabase: PrismaClient | undefined;
let replacementWorker: typeof worker | undefined;
let pendingWriteback: Pick<Task, "runnerExecution" | "statusNoteId"> | undefined;
queue.start({ processTask: id => {
  deliveredTaskId = id;
  deliveredTaskCount += 1;
  const delivery = (replacementWorker ?? worker).processTask(id);
  firstDelivery ??= delivery;
  return delivery;
}, async processReportRetry(id, now) {
  if (id === deliveredTaskId && deniedAnswerUpdates && !replacementWorker) {
    await firstDelivery;
    await worker.shutdown(5_000);
    recoveryDatabase = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const recoveryStore = new PrismaTaskStore(recoveryDatabase as unknown as PrismaTaskStoreClient);
    const recovered = await recoveryStore.getTask(id);
    assert(recovered?.status === "COMPLETED" && recovered.reportStatus === "RETRY_SCHEDULED" &&
      recovered.statusNoteId && recovered.runnerExecution?.phase === "exited");
    const logs = await recoveryStore.getLogs(id);
    assert.equal(finalAssistantMessage(parseAgentTranscript(logs))?.trim(), expectedAnswer);
    assert(!logs.some(log => log.message.includes("private-only-marker")));
    assert.equal(answerWrites.length, 0);
    pendingWriteback = { runnerExecution: recovered.runnerExecution, statusNoteId: recovered.statusNoteId };
    const recoveryClient = new GitLabClient({ baseUrl: origin, token: config.gitlabToken });
    replacementWorker = await createEnforceWorker(recoveryStore, config, runner, new GitLabReporter(recoveryClient, config.publicBaseUrl), {
      ax: backend.worker, gitlabClient: recoveryClient, enqueueTask, enqueueReportRetry,
      userAuth: { authenticateUserId: userAuth.authenticateUserId, hasWriteScope: () => false },
    });
  }
  await (replacementWorker ?? worker).processReportRetry(id, now);
} });
let step = "webhook";
let failure = "assertion";
let lastProgress = "";
let failed = false;
let lastObservedTask: Task | undefined;

function sandboxBinding(task: Task) {
  if (!task.payload || typeof task.payload !== "object" || !Object.hasOwn(task.payload, "runnerSandbox")) {
    return { state: "absent" } as const;
  }
  try {
    return { state: "saved", ref: taskAxSandboxRef(task) } as const;
  } catch {
    return { state: "invalid" } as const;
  }
}

async function reportPreparationEvidence(task: Task) {
  const binding = sandboxBinding(task);
  const unread = "unavailable" as const;
  if (binding.state === "saved") {
    // Substrate state 2 is RUNNING, as checked by the production backend.
    const phase = await substrate.getActor(binding.ref, AbortSignal.timeout(2_000)).then(actor => {
      if (!actor) return "not_found";
      return actor.status.state === 2 ? "running" : "other";
    }).catch(() => unread);
    writeSync(1, `ax-public-mr-ask actor_phase=${phase}\n`);
  } else if (binding.state === "absent") {
    const preparationAudit = await Promise.race([
      db.auditEvent.count({ where: { taskId: task.id, source: "system", action: "phase_entered", result: "PREPARING" } })
        .then(count => count > 0).catch(() => unread),
      delay(2_000, unread, { ref: false }),
    ]);
    writeSync(1, `ax-public-mr-ask preparation_audit=${preparationAudit}\n`);
  }
}

async function retireSandbox(task: Task) {
  const ref = taskAxSandboxRef(task);
  const signal = AbortSignal.timeout(30_000);
  await sandboxClient.deleteTask(ref, signal);
  while (await sandboxClient.getTask(ref, signal)) await delay(250, undefined, { signal });
}

try {
  const submit = (note = asked) => app.inject({ method: "POST", url: "/gitlab/webhook", payload: {
    object_kind: "note", event_type: "note", user: { id: owner.id, username: owner.username },
    project: { id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "main" },
    merge_request: { ...mr, last_commit: { id: headSha } },
    object_attributes: { id: note.id, note: note.body, action: "create", noteable_type: "MergeRequest" },
  } });
  if (liveBridge) {
    assert.deepEqual((await submit()).json(), { status: "ask_skipped", reason: "ax_session_active" });
    assert.equal(bridgeCalls, 0);
    assert.equal(deliveredTaskCount, 0);
    bridgeEnabled = true;
    const changed = { ...asked, body: `/ask approved-terminal-turn=${randomUUID()}\n${bridgeQuestion}` };
    assert.deepEqual((await submit(changed)).json(), { status: "ask_skipped", reason: "public_note_unverified" });
    assert.equal(deliveredTaskCount, 0);
  }
  const response = await submit();
  assert.equal(response.statusCode, 200);
  const result = response.json<{ status: string; taskId: string }>();
  const queued = result.status === "queued" && typeof result.taskId === "string" && result.taskId.length > 0;
  console.log("ax-public-mr-ask webhook_status=200 admission=" + (queued ? "queued" : "not_queued"));
  assert(queued);
  step = "first-answer";
  const budget = AbortSignal.timeout(180_000);
  const deadline = new Promise<never>((_, reject) => {
    budget.addEventListener("abort", () => reject(budget.reason), { once: true });
  });
  for (;;) {
    budget.throwIfAborted();
    const task = await Promise.race([store.getTask(result.taskId), deadline]);
    assert(task);
    lastObservedTask = task;
    const progress = JSON.stringify({
      status: task.status, workerPhase: task.workerPhase ?? null, claimPresent: Boolean(task.runOwner),
      reportStatus: task.reportStatus ?? null, deliveryEntered: deliveredTaskId === result.taskId,
      sandboxBinding: sandboxBinding(task).state, workspacePrepared: Boolean(task.workspacePath),
      executionCheckpoint: task.runnerExecution?.backend === "ax" ? task.runnerExecution.phase : "absent",
    });
    if (progress !== lastProgress) {
      console.log("ax-public-mr-ask progress " + progress);
      lastProgress = progress;
    }
    if (task.status === "FAILED" || task.reportStatus === "FAILED_FINAL") {
      failure = task.status === "FAILED" ? "task_failed" : "report_failed";
      throw new Error("AX first question did not complete");
    }
    if (task.status === "COMPLETED" && task.reportStatus === "REPORTED") {
      if (liveBridge) {
        assert.equal(axPublicMrQuestionFromTask(task)?.liveSelection?.turnId, turnId);
        assert.equal(task.runnerExecution, undefined);
        assert.equal((await submit()).json<{ taskId: string }>().taskId, result.taskId);
        assert.equal(await db.task.count({ where: { dedupeKey: task.dedupeKey } }), 1);
        assert.equal(await db.axCredentialReservation.count({ where: { taskId: task.id } }), 0);
        assert.equal(bridgeCalls, 1);
        assert.equal(deniedAnswerUpdates, 0);
        assert.deepEqual(answerWrites, [Number(task.statusNoteId)]);
        assert(!(await store.getLogs(task.id)).some(log => log.message.includes("private-only-marker")));
        console.log("ax-public-mr-ask approved_live_worker=verified owner_gate=verified answer_writes=1");
        break;
      }
      step = "verify-result";
      assert.equal(axPublicMrQuestionFromTask(task)?.reviewTaskId, source.id);
      assert.equal(await store.getLatestReviewView(project.id, mr.iid, 1).then(record => record?.reviewTaskId), other.id);
      assert.equal(otherDiscussionReads, 0);
      const checkpoint = task.runnerExecution;
      assert(checkpoint?.backend === "ax" && checkpoint.phase === "exited" && checkpoint.exitCode === 0);
      const actor = await substrate.getActor(checkpoint.execution.task);
      assert(actor?.metadata.uid && actor.status.workerAssignment?.workerPodUid);
      const template = await substrate.getActorTemplate(actor.actorTemplate);
      assert(template && template.metadata.uid === actor.status.currentActorTemplateUid && template.sandboxConfig.sandboxClass === 1);
      assert(template.containers.some(container => container.image === image));
      assert.equal(await backend.worker.db.axCredentialReservation.count({ where: { taskId: task.id } }), 0);
      await drainAxStatusNoteWork(store, result.taskId);
      const statusNoteId = Number(task.statusNoteId);
      assert.deepEqual(answerWrites, [statusNoteId]);
      assert.equal(queuedNoteCreates, 1);
      assert.equal(queuedNoteReadbacks, loseQueuedNoteResponse ? 1 : 0);
      if (reportRecovery) {
        assert(replacementWorker && pendingWriteback);
        assert.deepEqual(pendingWriteback, { runnerExecution: checkpoint, statusNoteId: task.statusNoteId });
        assert.equal(deniedAnswerUpdates, 1);
        assert.equal(noteWrites.filter(entry => entry.method === "PUT" && entry.status === 503).length, 1);
        console.log("ax-public-mr-ask replacement_worker=verified existing_answer=verified answer_writes=1");
      }
      if (!loseQueuedNoteResponse) {
        assert.deepEqual(noteWrites.filter(entry => entry.method === "POST"), [{ method: "POST", status: 201 }]);
      }
      assert.deepEqual(notes, [...priorNotes, { id: statusNoteId, body: expectedAnswer }]);
      const firstWrites = noteWrites.slice();

      step = "replay";
      const replay = await submit();
      const body = replay.json<{ status?: unknown; taskId?: unknown }>();
      let outcome = "unclassified";
      if (body?.status === "queued") {
        if (body.taskId === result.taskId) outcome = "original_task";
        else outcome = typeof body.taskId === "string" && body.taskId ? "different_task" : "missing_task";
      } else if (body?.status === "ask_skipped" || body?.status === "ignored") {
        outcome = body.status;
      }
      console.log("ax-public-mr-ask replay " + JSON.stringify({ httpStatus: replay.statusCode, outcome }));
      assert.equal(replay.statusCode, 200);
      assert.equal(outcome, "original_task");

      await drainAxStatusNoteWork(store, result.taskId);
      assert.equal(await db.task.count({ where: { dedupeKey: task.dedupeKey } }), 1);
      assert.equal(deliveredTaskCount, 1);
      assert.deepEqual(noteWrites, firstWrites);
      assert.equal(queuedNoteCreates, 1);
      assert.equal(queuedNoteReadbacks, loseQueuedNoteResponse ? 1 : 0);
      if (loseQueuedNoteResponse) console.log("ax-public-mr-ask queued_note_readback=verified answer_writes=1");
      assert.deepEqual(answerWrites, [statusNoteId]);
      assert.deepEqual(notes, [...priorNotes, { id: statusNoteId, body: expectedAnswer }]);
      console.log(`ax-public-mr-ask route=ax actor=${actor.metadata.uid} mode=${noFindings ? "zero-findings" : "findings"} exact_published_review=verified separate_view_owner=verified note_replay=once credential_released=verified`);
      if (!noFindings) {
        step = "public-follow-up";
        followup.created_at = new Date().toISOString();
        const response = await submit(followup);
        assert.equal(response.statusCode, 200);
        const next = response.json<{ status: string; taskId: string }>();
        assert.equal(next.status, "queued");
        assert(next.taskId && next.taskId !== result.taskId);
        const followupBudget = AbortSignal.timeout(180_000);
        let nextTask: Task | undefined;
        while (nextTask?.status !== "COMPLETED" || nextTask.reportStatus !== "REPORTED") {
          followupBudget.throwIfAborted();
          nextTask = await store.getTask(next.taskId);
          assert(nextTask && ["PENDING", "RUNNING", "COMPLETED"].includes(nextTask.status) && nextTask.reportStatus !== "FAILED_FINAL");
          if (nextTask.status !== "COMPLETED" || nextTask.reportStatus !== "REPORTED") {
            await delay(250, undefined, { signal: followupBudget });
          }
        }
        assert.equal(axPublicMrQuestionFromTask(nextTask)?.previousAnswerTaskId, task.id);
        assert.equal((await submit(followup)).json<{ taskId: string }>().taskId, nextTask.id);
        await drainAxStatusNoteWork(store, nextTask.id);
        assert.equal(deliveredTaskCount, 2);
        assert.deepEqual(answerWrites, [statusNoteId, Number(nextTask.statusNoteId)]);
        assert.equal(notes.find(note => note.id === Number(nextTask.statusNoteId))?.body, expectedFollowup);
        assert.equal(await db.axCredentialReservation.count({ where: { taskId: nextTask.id } }), 0);
        console.log("ax-public-mr-ask prior_public_answer=verified follow_up_replay=once credential_released=verified");
        await retireSandbox(nextTask);
      }
      // The later fixtures share this worker pool, but never reuse this sandbox.
      step = "retire-sandbox";
      await retireSandbox(task);
      break;
    }
    await delay(250, undefined, { signal: budget });
  }
} catch (error) {
  failed = true;
  const category = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name) ? "deadline" : failure;
  // Report before shutdown so a stuck close cannot hide the first business failure.
  writeSync(1, `ax-public-mr-ask failure step=${step} category=${category}\n`);
  process.exitCode = 1;
  if (lastObservedTask?.status === "COMPLETED") {
    const reason = lastObservedTask.lastReportError;
    const { statusCode } = reason ? classifyGitLabReportError(reason) : {};
    const httpStatus = statusCode !== undefined && statusCode >= 400 && statusCode <= 599 ? statusCode : null;
    const reportFailure = reason === "report retry enqueue unavailable" ? "retry_unavailable" :
      reason === "AX question completed without a final answer" ? "no_final_answer" :
      reason === "AX question status note was not confirmed" ? "note_unconfirmed" :
      reason === "AX 公开问答的 MR、评论或登录授权已变更" ? "authorization_changed" :
      httpStatus !== null ? "http_error" : reason ? "unknown" : "none";
    writeSync(1, `ax-public-mr-ask writeback ${JSON.stringify({
      reportFailure, httpStatus, statusNotePresent: Boolean(lastObservedTask.statusNoteId), noteWrites,
    })}\n`);
  }
  if (step === "first-answer" && category === "deadline" && lastObservedTask) await reportPreparationEvidence(lastObservedTask);
} finally {
  stopAxStatusNoteRetries(store);
  // The enclosing with-control-plane.sh owns disposable cluster teardown. Do
  // not let an uninterruptible client callback delay it or replace the verdict.
  const cleanupDeadline = setTimeout(() => {
    writeSync(1, "ax-public-mr-ask shutdown=deadline\n");
    process.exit(1);
  }, 15_000);
  try {
    const alwaysClose = [
      () => worker.shutdown(5_000), async () => { await replacementWorker?.shutdown(5_000); },
      () => queue.close(), () => app.close(), () => drainAxStatusNoteWork(store),
      async () => { substrate.close(); }, () => backend.close(), () => db.$disconnect(),
      async () => { await recoveryDatabase?.$disconnect(); },
      () => gitlab.close(), () => rm(root, { recursive: true, force: true }),
    ];
    for (const close of alwaysClose) {
      try {
        await close();
      } catch {
        if (!failed) writeSync(1, "ax-public-mr-ask shutdown=failed\n");
        process.exitCode = 1;
      }
    }
  } finally {
    clearTimeout(cleanupDeadline);
  }
}
