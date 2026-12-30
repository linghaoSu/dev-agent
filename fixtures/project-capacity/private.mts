// Two Redis consumers, separate database clients, real private producers, claims
// and settlements. Only the external credentials, execution and receipts are synthetic.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { postgresReviewViewQuestions } from "../../apps/server/src/modules/review-view/ask-store-postgres.ts";
import { dispatchDockerPrivateQuestion } from "../../apps/server/src/modules/review-view/docker-question-dispatch.ts";
import { postgresDockerPrivateQuestionReceipts, postgresPrivateQuestionTasks, privateQuestionCancellation }
  from "../../apps/server/src/modules/review-view/question-task-postgres.ts";
import { createSubstrateQuestionDispatch } from "../../apps/server/src/modules/review-view/substrate-question-dispatch.ts";
import { postgresSubstrateQuestions } from "../../apps/server/src/modules/review-view/substrate-question-postgres.ts";
import type { DispatchPrivateQuestion } from "../../apps/server/src/ports/review-view-question.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { reconcileProcessTasks } from "../../apps/server/src/reconciliation.ts";
import { projectCapacityWaitAttempts } from "../../apps/server/src/runner-route.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { CODEX_EVIDENCE_MODEL } from "../../packages/runner/src/agents/codex.ts";
import { ENFORCE_FIXTURE_OWNER as owner, enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import type { harness } from "./queue.mts";

const project = (id: number) => ({ id, pathWithNamespace: "fixture/project-" + id, defaultBranch: "main" });
const mr = (iid: number) => ({ iid, sourceBranch: "change-" + iid, targetBranch: "main" });
const answer = "Private fixture answer";
const question = "Private fixture question";
const digest = "f".repeat(64);

function privateAdapter(db: PrismaClient, projectId: number, execute: (id: string) => Promise<void>) {
  const docker = postgresPrivateQuestionTasks(db);
  const receipts = postgresDockerPrivateQuestionReceipts(db);
  const dispatchDocker: DispatchPrivateQuestion = async task => {
    if (task.expiredRunOwner) return;
    const limit = task.projectCapacity;
    if (limit && await docker.deferDockerIfFull(task.taskId, limit)) return "deferred";
    return dispatchDockerPrivateQuestion({
      ...task, admissions: {
        readPendingDockerAdmission: docker.readPendingDockerAdmission,
        claimPendingDockerAdmission: (admission, runOwner, until) =>
          docker.claimPendingDockerAdmission(admission, runOwner, until, digest, limit),
      },
      onUnclaimed: admission => docker.failUnusableDockerAdmission(task.taskId, admission),
      authorize: async () => async scope => {
        const identity = { backend: "docker" as const, taskId: task.taskId, attemptId: randomUUID(),
          inputSha256: digest, imageId: "sha256:" + digest, containerId: createHash("sha256").update(task.taskId).digest("hex") };
        assert(await receipts.claim(scope, identity));
        await execute(task.taskId);
        const receipt = { ...identity, exitCode: 0, removed: true } as const;
        assert(await receipts.stage(scope, receipt, answer));
        assert(await receipts.settle(scope, receipt));
        return "completed" as const;
      },
    });
  };
  const native = postgresSubstrateQuestions(db, project(projectId));
  const runs = new PrismaActorRunStore(db);
  const dispatchSubstrate = createSubstrateQuestionDispatch(native, async ({ taskId, runId, targetSha, settle }) => {
    const actor = { atespace: "ci", name: "fixture-" + runId, uid: randomUUID() };
    await runs.reserve({ actor, runId, taskId, targetSha, planHash: digest, templateVersion: "fixture",
      actorTemplate: { atespace: "ci", name: "questions" } });
    const running = await runs.compareAndSet(runId, 0, { state: "running", actorUid: actor.uid });
    assert(running);
    const key = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
    const read = async () => (await native.read(actor, runId))!;
    assert(await native.bind(await read(), key, digest));
    assert(await native.consume(await read()));
    await execute(taskId);
    assert(await native.stage(await read(), { status: "completed", answer }));
    assert(await settle());
    assert(await runs.compareAndSet(runId, running.revision, { state: "released", actorUid: actor.uid }));
  });
  return { docker, native, dispatchDocker, dispatchSubstrate };
}

export async function privateTraffic(db: PrismaClient, createHarness: typeof harness,
  backend: "docker" | "substrate", headSha: string) {
  const redisUrl = process.env.REDIS_URL;
  assert(redisUrl && /^redis:\/\/127\.0\.0\.1:\d+$/.test(redisUrl));
  const peer = new PrismaClient();
  const name = "capacity-" + randomUUID();
  const projectId = backend === "docker" ? 311 : 411;
  const otherId = projectId + 1;
  const native = backend === "substrate";
  const clients = [db, peer];
  const stores = clients.map(client => new PrismaTaskStore(client as unknown as PrismaTaskStoreClient));
  const store = stores[0]!;
  const deadline = AbortSignal.timeout(35_000);
  const hold = Promise.withResolvers<void>(), holdReview = Promise.withResolvers<void>();
  const failBeforeClaim = new Set<string>();
  const executions = new Map<string, number>(), terminalDeliveries = new Set<string>();
  let firstPrivate: string | undefined, ownReview: string | undefined, reviewStarted = false;
  const execute = async (id: string) => {
    executions.set(id, (executions.get(id) ?? 0) + 1);
    if (!firstPrivate) {
      firstPrivate = id;
      await hold.promise;
    }
  };
  const adapters = clients.map(client => privateAdapter(client, projectId, execute));
  const consumers: Awaited<ReturnType<typeof harness>>[] = [];
  const wait = async (stage: string, ready: () => Promise<unknown> | boolean) => {
    while (!await ready()) {
      assert(!deadline.aborted, `${backend} timed out waiting for ${stage}`);
      await sleep(20);
    }
  };
  const deferred = (taskId: string) => wait("a persisted capacity wait", async () => {
    const row = await store.getTask(taskId);
    return row && projectCapacityWaitAttempts(row) && !row.startedAt && !row.runOwner;
  });
  const done = (id: string) => wait("completion", async () => {
    const task = await store.getTask(id);
    assert(task && ["PENDING", "RUNNING", "COMPLETED"].includes(task.status), `${backend} unexpected state ${task?.status}`);
    return task.status === "COMPLETED" && (task.privateReviewQuestion || task.reportStatus === "REPORTED");
  });
  try {
    for (const id of [projectId, otherId]) {
      await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(id) }, { perAgent: { codex: { model: "gpt-5.5" } } });
    }
    for (const [index, replica] of stores.entries()) {
      const adapter = adapters[index]!;
      const consumer = await createHarness(backend, true, async (id, route) => {
        assert.equal(route, backend);
        executions.set(id, (executions.get(id) ?? 0) + 1);
        if (id === ownReview) { reviewStarted = true; await holdReview.promise; }
      }, undefined, { redisUrl, name, store: replica,
        privateQuestions: native ? { dispatchSubstrate: adapter.dispatchSubstrate } : { dispatchDocker: adapter.dispatchDocker } });
      consumers.push(consumer);
      consumer.queue.start(async id => {
        if (failBeforeClaim.delete(id)) throw new Error("Fixture first read unavailable");
        const status = (await replica.getTask(id))?.status;
        await consumer.worker.processTask(id);
        if (status === "CANCELLED" || status === "COMPLETED") terminalDeliveries.add(id);
      });
    }
    const iid = projectId * 100;
    const scope = { projectId, mergeRequestIid: iid, generation: 1, headSha };
    const route = { project: project(projectId), mergeRequest: mr(iid) };
    await store.upsertMergeRequestLifecycle({ ...scope, status: "OPEN", containerId: "", workspacePath: "" });
    const producer = await store.createTask({ ...route, generation: 1, headSha, trigger: "MR_REVIEW_VIEW", agent: "codex",
      payload: native ? { runnerSubstrateReview: true } : { runnerRoute: "docker" } });
    await store.updateTask(producer.id, { status: "COMPLETED" });
    const position = { headSha, baseSha: "b".repeat(40), startSha: "c".repeat(40) };
    const { view } = await store.createReviewView({ ...scope, ...position, reviewTaskId: producer.id, status: "GENERATING" });
    await store.updateReviewView(view.id, { status: "READY", viewTaskId: producer.id });
    const viewer = { viewId: view.id, projectId, gitlabUserId: owner.id };
    const selection = { viewId: view.id, projectId, viewTaskId: producer.id, iid, generation: 1, scope: "review" as const,
      review: { title: "Math", summary: "Change the calculation." }, position };
    const submit = async () => {
      const key = randomUUID();
      const [first, duplicate] = await Promise.all(adapters.map(adapter =>
        (native ? adapter.native.create : adapter.docker.createDocker)(viewer, key, selection, question,
          new Date(Date.now() + 120_000), route, { credentialId: enforceCredentialId("codex"), model: CODEX_EVIDENCE_MODEL, oauth: true })));
      assert(first);
      assert.deepEqual(duplicate, first);
      return first;
    };
    const review = async (id: number, number = iid + id) => {
      const { task } = await store.reserveMergeRequestReviewTask({ project: project(id), mergeRequest: mr(number),
        agent: "codex", trigger: "SLASH_REVIEW", generation: 1, headSha, command: { kind: "review", scope: "diff" },
        triggerActor: { gitlabUserId: id, username: "fixture-" + id }, payload: { object_kind: "note" } });
      assert(task);
      return task.id;
    };
    const queue = consumers[0]!.queue;
    const left = await submit(), right = await submit(), cancelled = await submit();
    const started = Date.now();
    await Promise.all([queue.enqueue(left.taskId), consumers[1]!.queue.enqueue(right.taskId)]);
    await wait("a private claim", () => !!firstPrivate);
    const waiting = left.taskId === firstPrivate ? right : left;
    await deferred(waiting.taskId);
    ownReview = await review(projectId);
    const otherReview = await review(otherId);
    await queue.enqueue(cancelled.taskId);
    await queue.enqueue(ownReview);
    await queue.enqueue(otherReview);
    await Promise.all([deferred(ownReview), deferred(cancelled.taskId), done(otherReview)]);
    assert.equal((await store.getTask(firstPrivate!))?.status, "RUNNING");
    assert.equal(executions.size, 2);
    // The other project's review can finish before both deferrals are visible.
    const otherCompletedMs = Date.parse((await store.getTask(otherReview))?.completedAt ?? "") - started;
    assert(otherCompletedMs >= 0 && otherCompletedMs <= Date.now() - started);
    assert(await privateQuestionCancellation(peer)(viewer, cancelled.questionId));
    await queue.enqueue(cancelled.taskId, { delayMs: 30 });
    hold.resolve();
    await wait("the same project's public review", () => reviewStarted);
    const after = await submit();
    await queue.enqueue(after.taskId);
    await deferred(after.taskId);
    assert(!executions.has(after.taskId));
    const history = postgresReviewViewQuestions(db);
    const [queued] = await history.listForOwner(viewer, { id: after.questionId });
    assert(queued && queued.status === "PENDING");
    assert.equal(queued.waitingReason, "project_capacity");
    holdReview.resolve();
    const completed = [left.taskId, right.taskId, ownReview, otherReview, after.taskId];
    await Promise.all(completed.map(done));
    await Promise.all(consumers.map(({ queue }, i) => queue.enqueue(firstPrivate!, { delayMs: 30 + i * 15 })));
    await wait("late deliveries after both cancel and completion",
      () => terminalDeliveries.has(cancelled.taskId) && terminalDeliveries.has(firstPrivate!));
    assert.equal((await store.getTask(cancelled.taskId))?.status, "CANCELLED");
    assert(!executions.has(cancelled.taskId));
    const timings = [];
    for (const id of completed) {
      const task = await store.getTask(id);
      assert(task?.startedAt && task.completedAt, `${backend} missing execution timestamps`);
      assert(!task.processAfter && !task.runOwner && !task.runClaimUntil, `${backend} ${task.trigger} retained a wait or claim`);
      assert.equal(executions.get(id), 1);
      assert(!JSON.stringify(task).includes(question) && !JSON.stringify(task).includes(answer));
      timings.push({ kind: task.privateReviewQuestion ? "private" : "public", project: task.project.id,
        queueMs: Date.parse(task.startedAt) - Date.parse(task.createdAt),
        runMs: Date.parse(task.completedAt) - Date.parse(task.startedAt), executions: executions.get(id) });
    }
    const settled = await history.listForOwner(viewer);
    assert.equal(settled.filter(row => row.answer === answer).length, 3);
    assert(settled.every(row => !row.waitingReason));
    assert.equal((await history.listForOwner({ ...viewer, gitlabUserId: 99 })).length, 0);
    const totalMs = Date.now() - started;

    // A failed delivery before the task is claimed retains its original ID.
    const require = createRequire(new URL("../../apps/server/package.json", import.meta.url));
    const { Queue } = require("bullmq");
    const inspector = new Queue(name, { connection: { host: "127.0.0.1", port: Number(new URL(redisUrl).port) } });
    try {
      const ids = [(await submit()).taskId, await review(otherId, iid + otherId + 1)];
      for (const id of ids) {
        failBeforeClaim.add(id);
        await queue.enqueue(id);
        await wait("retained failure", async () => await inspector.getJobState(id) === "failed");
        assert.equal((await store.getTask(id))?.status, "PENDING");
      }
      await Promise.all(consumers.map(({ queue }, i) => reconcileProcessTasks({ store: stores[i]!, queue })));
      await Promise.all(ids.map(done));
      for (const id of ids) assert.equal(executions.get(id), 1);
      assert.equal((await history.listForOwner(viewer)).filter(row => row.answer === answer).length, 4);
    } finally {
      await inspector.close();
    }
    return { backend, otherCompletedMs, totalMs, otherCompletedBeforeRelease: true, recoveredBeforeClaim: 2,
      cancelledExecutions: 0, duplicateExecutions: 0, waitingReason: queued.waitingReason, timings };
  } finally {
    hold.resolve();
    holdReview.resolve();
    await Promise.all(consumers.map(({ queue }) => queue.close()));
    await peer.$disconnect();
  }
}
