import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createServerApp } from "../apps/server/src/app.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore, type CreateTaskInput, type MergeRequestLifecycle } from "../apps/server/src/store.ts";
import { moduleTaskHandlers } from "../apps/server/src/modules/index.ts";
import { createTaskHandlerRegistry, MODULE_TRIGGERS } from "../apps/server/src/task-handlers.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import * as workerModule from "../apps/server/src/worker.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import type { GitLabWebhookPayload } from "../packages/shared/src/index.ts";

type IsAny<T> = 0 extends (1 & T) ? true : false;
type IsEqual<Actual, Expected> =
  (<T>() => T extends Actual ? 1 : 2) extends (<T>() => T extends Expected ? 1 : 2)
    ? (<T>() => T extends Expected ? 1 : 2) extends (<T>() => T extends Actual ? 1 : 2) ? true : false
    : false;
type WorkerEnqueueTaskDependency = WorkerPreparationDependencies["enqueueTask"];
type WorkerEnqueueTask = Exclude<WorkerEnqueueTaskDependency, undefined>;
const workerEnqueueTaskDependency: WorkerEnqueueTask = async () => undefined;
void workerEnqueueTaskDependency;
type WorkerEnqueueTaskIsNotAny = IsAny<WorkerEnqueueTask> extends true ? false : true;
const workerEnqueueTaskIsNotAny: WorkerEnqueueTaskIsNotAny = true;
void workerEnqueueTaskIsNotAny;
type WorkerEnqueueTaskParameters = Parameters<WorkerEnqueueTask>;
type WorkerEnqueueTaskParameterIsNotAny = WorkerEnqueueTaskParameters extends [infer TaskId, ...unknown[]]
  ? IsAny<TaskId> extends true ? false : true
  : false;
const workerEnqueueTaskParameterIsNotAny: WorkerEnqueueTaskParameterIsNotAny = true;
void workerEnqueueTaskParameterIsNotAny;
type WorkerEnqueueTaskHasExpectedParameters = IsEqual<WorkerEnqueueTaskParameters, [
  taskId: string,
  options?: { delayMs?: number; projectSlotHandoff?: true },
]>;
const workerEnqueueTaskHasExpectedParameters: WorkerEnqueueTaskHasExpectedParameters = true;
void workerEnqueueTaskHasExpectedParameters;
type WorkerEnqueueTaskReturn = ReturnType<WorkerEnqueueTask>;
type WorkerEnqueueTaskAwaitedReturn = Awaited<WorkerEnqueueTaskReturn>;
type WorkerEnqueueTaskReturnIsNotAny = IsAny<WorkerEnqueueTaskReturn> extends true ? false : true;
const workerEnqueueTaskReturnIsNotAny: WorkerEnqueueTaskReturnIsNotAny = true;
void workerEnqueueTaskReturnIsNotAny;
type WorkerEnqueueTaskAwaitedReturnIsNotAny = IsAny<WorkerEnqueueTaskAwaitedReturn> extends true ? false : true;
const workerEnqueueTaskAwaitedReturnIsNotAny: WorkerEnqueueTaskAwaitedReturnIsNotAny = true;
void workerEnqueueTaskAwaitedReturnIsNotAny;
type WorkerEnqueueTaskReturnsPromiseVoid = WorkerEnqueueTaskReturn extends Promise<void>
  ? IsEqual<WorkerEnqueueTaskAwaitedReturn, void>
  : false;
const workerEnqueueTaskReturnsPromiseVoid: WorkerEnqueueTaskReturnsPromiseVoid = true;
void workerEnqueueTaskReturnsPromiseVoid;
type ExpectedWorkerEnqueueTask = (taskId: string, options?: { delayMs?: number; projectSlotHandoff?: true }) => Promise<void>;
type WorkerEnqueueTaskHasExactSignature = WorkerEnqueueTask extends ExpectedWorkerEnqueueTask
  ? ExpectedWorkerEnqueueTask extends WorkerEnqueueTask ? true : false
  : false;
const workerEnqueueTaskHasExactSignature: WorkerEnqueueTaskHasExactSignature = true;
void workerEnqueueTaskHasExactSignature;
type WorkerDependenciesAllowOptionalEnqueueTask = undefined extends WorkerEnqueueTaskDependency ? true : false;
const workerDependenciesAllowOptionalEnqueueTask: WorkerDependenciesAllowOptionalEnqueueTask = true;
void workerDependenciesAllowOptionalEnqueueTask;
type CreateWorkerForQueueInput = Parameters<typeof workerModule.createWorkerForQueue>[0];
type CreateWorkerForQueueInputIsNotAny = IsAny<CreateWorkerForQueueInput> extends true ? false : true;
const createWorkerForQueueInputIsNotAny: CreateWorkerForQueueInputIsNotAny = true;
void createWorkerForQueueInputIsNotAny;
type CreateWorkerForQueueRequiresQueue = CreateWorkerForQueueInput extends { queue: TaskQueueAdapter } ? true : false;
const createWorkerForQueueRequiresQueue: CreateWorkerForQueueRequiresQueue = true;
void createWorkerForQueueRequiresQueue;
type CreateWorkerForQueueQueue = CreateWorkerForQueueInput extends { queue: infer Queue } ? Queue : never;
type CreateWorkerForQueueQueueIsNotAny = IsAny<CreateWorkerForQueueQueue> extends true ? false : true;
const createWorkerForQueueQueueIsNotAny: CreateWorkerForQueueQueueIsNotAny = true;
void createWorkerForQueueQueueIsNotAny;
type CreateWorkerForQueueQueueIsTaskQueueAdapter = CreateWorkerForQueueQueue extends TaskQueueAdapter ? true : false;
const createWorkerForQueueQueueIsTaskQueueAdapter: CreateWorkerForQueueQueueIsTaskQueueAdapter = true;
void createWorkerForQueueQueueIsTaskQueueAdapter;

describe("latest-head MR concurrency", () => {
  it("reserves the first webhook head as the active slot, and a newer head replaces it while it is still queued", async () => {
    const store = new InMemoryStore();
    const queue = createQueue(async (taskId) => {
      const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
      expect(lifecycle.activeTaskId).toBe(taskId);
      expect(lifecycle.pendingTaskId).toBeUndefined();
      expect(lifecycle.pendingHeadSha).toBeUndefined();
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const firstHead = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(firstHead.statusCode).toBe(200);
    expect(firstHead.json<{ status: string }>()).toMatchObject({
      status: "queued",
    });
    const [activeTask] = await store.listTasks();
    expect(activeTask?.headSha).toBe("sha-a");
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).toHaveBeenCalledWith(activeTask?.id);
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(activeTask?.id);
    expect(lifecycle.activeHeadSha).toBe("sha-a");
    expect(lifecycle.pendingTaskId).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBeUndefined();
    vi.mocked(queue.enqueue).mockClear();

    const secondHead = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-b"),
    });

    expect(secondHead.statusCode).toBe(200);
    expect(secondHead.json<{ status: string }>()).toMatchObject({ status: "queued" });
    // The queued sha-a review never runs: the head change superseded it.
    expect((await store.getTask(activeTask?.id ?? ""))?.status).toBe("SUPERSEDED");
    const newTask = (await store.listTasks()).find((task) => task.headSha === "sha-b");
    expect(queue.enqueue).toHaveBeenCalledWith(newTask?.id);
    const updatedLifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(updatedLifecycle.activeTaskId).toBe(newTask?.id);
    expect(updatedLifecycle.activeHeadSha).toBe("sha-b");
    expect(updatedLifecycle.pendingHeadSha).toBeUndefined();

    await app.close();
  });

  it("interrupts an automatic review still running on the old head when a new head arrives", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(activeTask.id, {
      status: "RUNNING",
      startedAt: new Date(0).toISOString(),
      runOwner: "worker-1",
      workerPhase: "EXECUTING",
      statusNoteId: "9001",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 1,
      generationStartedAt: new Date(0).toISOString(),
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const tokens = createProxyTaskTokenService(store);
    const issued = await tokens.issue({ taskId: activeTask.id, credentialId: "shared-provider" });
    const queue = createQueue();
    const runner = createRunner();
    const cancelTask = vi.fn(async (_taskId: string, _reason: string) => { throw new Error("no stop receipt"); });
    Object.assign(runner, { cancelTask });
    const statusReporter = {
      reportQueued: vi.fn(async () => "4321"),
      reportSuppressedStatus: vi.fn(async () => undefined),
    };
    const app = await createEnforceServerApp({ config: createConfig(), store, queue, runner, statusReporter });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-b"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toMatchObject({ status: "queued" });
    const preempted = await store.getTask(activeTask.id);
    expect(preempted).toMatchObject({ status: "SUPERSEDED", errorMessage: "Superseded by newer merge request head" });
    expect(preempted?.runOwner).toBeUndefined();
    await expect(tokens.resolve(issued.token)).resolves.toBeUndefined();
    expect(cancelTask).toHaveBeenCalledWith(activeTask.id, "Superseded by newer merge request head");
    expect(statusReporter.reportSuppressedStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: activeTask.id }),
      expect.objectContaining({ status: "SUPERSEDED" }),
    );
    const newTask = (await store.listTasks()).find((task) => task.headSha === "sha-b");
    expect(newTask).toMatchObject({ status: "PENDING", trigger: "MR_UPDATED_REVIEW" });
    expect(queue.enqueue).toHaveBeenCalledWith(newTask?.id);
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(newTask?.id);
    expect(lifecycle.activeHeadSha).toBe("sha-b");
    expect(lifecycle.pendingTaskId).toBeUndefined();

    await app.close();
  });

  it("runs only the newest of back-to-back pushes: each push supersedes the review of the head before it", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(activeTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const queue = createQueue();
    const runner = createRunner();
    const cancelTask = vi.fn(async (_taskId: string, _reason: string) => undefined);
    Object.assign(runner, { cancelTask });
    const app = await createEnforceServerApp({ config: createConfig(), store, queue, runner });

    // sha-b interrupts the review running on sha-a and is queued.
    await app.inject({ method: "POST", url: "/gitlab/webhook", payload: assignedMergeRequestPayload("sha-b") });
    // sha-c arrives while sha-b is still queued: sha-b is superseded unrun.
    const third = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: assignedMergeRequestPayload("sha-c") });
    await app.close();

    expect(third.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(cancelTask).toHaveBeenCalledWith(activeTask.id, expect.any(String));
    const tasks = await store.listTasks();
    const shaB = tasks.find((task) => task.headSha === "sha-b");
    const shaC = tasks.find((task) => task.headSha === "sha-c");
    expect(shaB?.status).toBe("SUPERSEDED");
    expect(shaC?.status).toBe("PENDING");
    expect(tasks.filter((task) => task.status === "PENDING" || task.status === "RUNNING").map((task) => task.headSha)).toEqual(["sha-c"]);
    expect(vi.mocked(queue.enqueue).mock.calls.map(([taskId]) => taskId)).toEqual([shaB?.id, shaC?.id]);
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(shaC?.id);
    expect(lifecycle.activeHeadSha).toBe("sha-c");
    expect(lifecycle.pendingTaskId).toBeUndefined();
  });

  it("stops an interrupted review through the worker's cancellation watcher and never reports it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    try {
      const store = new InMemoryStore();
      const active = await store.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
      let runnerSignal: AbortSignal | undefined;
      const runnerStarted = createDeferred<void>();
      const runner = createRunner({
        onExecutePromptInContainer: async () => {
          runnerStarted.resolve();
          return new Promise<number>((resolve) => {
            runnerSignal?.addEventListener("abort", () => resolve(143), { once: true });
          });
        },
      });
      const execute = vi.mocked(runner.executePromptInContainer);
      const original = execute.getMockImplementation();
      execute.mockImplementation(async (options, events) => {
        runnerSignal = (options as { abortSignal?: AbortSignal }).abortSignal;
        return original!(options, events);
      });
      const reporter = createReporter();
      const enqueueTask = vi.fn(async (_taskId: string) => undefined);
      const worker = await createEnforceWorker(store, createConfig(), runner, reporter, createWorkerPreparation("sha-a", enqueueTask));

      const processing = worker.processTask(active.enqueueTaskId ?? "");
      await runnerStarted.promise;
      // A newer head arrives; nobody calls runner.cancelTask (the direct stop
      // missed, e.g. another server instance took the webhook).
      const newer = await store.reserveMergeRequestReviewTask(createReviewInput({
        trigger: "MR_UPDATED_REVIEW",
        headSha: "sha-b",
        rerunReason: "head_sha_changed",
      }));
      expect(newer.preemptedTaskId).toBe(active.enqueueTaskId);

      await vi.advanceTimersByTimeAsync(1_000);
      await processing;

      expect(runnerSignal?.aborted).toBe(true);
      expect(reporter.reportSuccess).not.toHaveBeenCalled();
      expect(reporter.reportFailure).not.toHaveBeenCalled();
      expect((await store.getTask(active.enqueueTaskId ?? ""))?.status).toBe("SUPERSEDED");
      const logs = (await store.getLogs(active.enqueueTaskId ?? "")).map((log) => log.message);
      expect(logs).toContain("Runner cancellation requested: task is SUPERSEDED");
      // The interrupted run neither re-enqueues anything nor moves the lifecycle back.
      expect(enqueueTask).not.toHaveBeenCalled();
      const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
      expect(lifecycle.activeTaskId).toBe(newer.task?.id);
      expect(lifecycle.activeHeadSha).toBe("sha-b");
      expect(lifecycle.lastReviewedSha).toBeUndefined();
      expect((await store.getTask(newer.task?.id ?? ""))?.status).toBe("PENDING");
    } finally {
      vi.useRealTimers();
    }
  });

  it("interrupts /review and fix tasks still on the old head and leaves /ask, CI rebase and a headless queued /fix alone", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      lastReviewedSha: "sha-a",
      status: "OPEN",
    });
    const slashReview = await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a", generation: 1 }));
    await store.updateTask(slashReview.id, { status: "RUNNING", runOwner: "worker-1", statusNoteId: "7001" });
    const queuedPlan = await store.createTask(createReviewInput({ trigger: "MR_FIX_PLAN", headSha: "sha-a", generation: 1 }));
    await store.updateTask(queuedPlan.id, { statusNoteId: "7002" });
    const ask = await store.createTask(createReviewInput({ trigger: "SESSION_ASK", headSha: "sha-a", generation: 1 }));
    await store.updateTask(ask.id, { status: "RUNNING" });
    const rebase = await store.createTask(createReviewInput({ trigger: "CI_REBASE", headSha: "sha-a", generation: 1 }));
    await store.updateTask(rebase.id, { status: "RUNNING" });
    const headlessFix = await store.createTask(createReviewInput({ trigger: "SLASH_FIX", headSha: undefined, generation: 1 }));
    const queue = createQueue();
    const runner = createRunner();
    const cancelTask = vi.fn(async (_taskId: string, _reason: string) => undefined);
    Object.assign(runner, { cancelTask });
    const statusReporter = {
      reportQueued: vi.fn(async () => "4321"),
      reportSuppressedStatus: vi.fn(async () => undefined),
    };
    const app = await createEnforceServerApp({ config: createConfig(), store, queue, runner, statusReporter });

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: assignedMergeRequestPayload("sha-b") });
    await app.close();

    expect(response.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(await store.getTask(slashReview.id)).toMatchObject({ status: "SUPERSEDED", errorMessage: "Superseded by newer merge request head" });
    expect((await store.getTask(slashReview.id))?.runOwner).toBeUndefined();
    expect(await store.getTask(queuedPlan.id)).toMatchObject({ status: "SUPERSEDED" });
    expect(cancelTask).toHaveBeenCalledWith(slashReview.id, "Superseded by newer merge request head");
    expect(cancelTask).not.toHaveBeenCalledWith(queuedPlan.id, expect.anything());
    for (const id of [slashReview.id, queuedPlan.id]) {
      expect(statusReporter.reportSuppressedStatus).toHaveBeenCalledWith(
        expect.objectContaining({ id }),
        expect.objectContaining({ status: "SUPERSEDED", title: "CI Agent 任务已被取代" }),
      );
    }
    expect((await store.getTask(ask.id))?.status).toBe("RUNNING");
    expect((await store.getTask(rebase.id))?.status).toBe("RUNNING");
    expect((await store.getTask(headlessFix.id))?.status).toBe("PENDING");
    const newReview = (await store.listTasks()).find((task) => task.headSha === "sha-b");
    expect(newReview).toMatchObject({ status: "PENDING", trigger: "MR_UPDATED_REVIEW" });
    expect(queue.enqueue).toHaveBeenCalledWith(newReview?.id);
  });

  it("ignores a late delivery of an older head instead of interrupting the newest head's running review", async () => {
    const store = new InMemoryStore();
    const running = await store.createTask(createReviewInput({ trigger: "MR_UPDATED_REVIEW", headSha: "sha-b" }));
    await store.updateTask(running.id, { status: "RUNNING" });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-b",
      activeTaskId: running.id,
      activeHeadSha: "sha-b",
      status: "OPEN",
    });
    const gitlabClient = { getMergeRequest: vi.fn(async () => ({ sha: "sha-b" })) };
    const runner = createRunner();
    const cancelTask = vi.fn(async (_taskId: string, _reason: string) => undefined);
    Object.assign(runner, { cancelTask });
    const queue = createQueue();
    const app = await createEnforceServerApp({ config: createConfig(), store, queue, runner, gitlabClient: gitlabClient as never });

    // sha-a's delivery arrives after sha-b's (a retry, or a slow hop).
    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: assignedMergeRequestPayload("sha-a") });
    await app.close();

    expect(response.json<{ status: string; reason: string }>()).toMatchObject({ status: "ignored", reason: "stale_merge_request_head" });
    expect((await store.getTask(running.id))?.status).toBe("RUNNING");
    expect(cancelTask).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.headSha).toBe("sha-b");
    expect(lifecycle.activeTaskId).toBe(running.id);
    expect(await store.listTasks()).toHaveLength(1);
  });

  it.each([
    { name: "interrupts old-head /review and fix tasks on an MR the bot does not review automatically", gitlabHead: "sha-b", interrupted: true },
    { name: "interrupts nothing there when GitLab says the pushed head is no longer current", gitlabHead: "sha-c", interrupted: false },
  ])("$name", async ({ gitlabHead, interrupted }) => {
    const store = new InMemoryStore();
    const slashReview = await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
    await store.updateTask(slashReview.id, { status: "RUNNING", statusNoteId: "8001" });
    const queuedFix = await store.createTask(createReviewInput({ trigger: "SLASH_FIX", headSha: "sha-a" }));
    const gitlabClient = { getMergeRequest: vi.fn(async () => ({ sha: gitlabHead })) };
    const runner = createRunner();
    const cancelTask = vi.fn(async (_taskId: string, _reason: string) => undefined);
    Object.assign(runner, { cancelTask });
    const queue = createQueue();
    const app = await createEnforceServerApp({ config: createConfig(), store, queue, runner, gitlabClient: gitlabClient as never });
    // A push to an MR without the bot as assignee or reviewer.
    const payload = assignedMergeRequestPayload("sha-b");
    delete (payload.changes as Record<string, unknown>)["assignees"];

    await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
    await app.close();

    // No automatic review is started either way: that still follows the assignment rules.
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect((await store.listTasks()).filter((task) => task.headSha === "sha-b")).toHaveLength(0);
    if (interrupted) {
      expect((await store.getTask(slashReview.id))?.status).toBe("SUPERSEDED");
      expect((await store.getTask(queuedFix.id))?.status).toBe("SUPERSEDED");
      expect(cancelTask).toHaveBeenCalledWith(slashReview.id, expect.any(String));
    } else {
      expect((await store.getTask(slashReview.id))?.status).toBe("RUNNING");
      expect((await store.getTask(queuedFix.id))?.status).toBe("PENDING");
      expect(cancelTask).not.toHaveBeenCalled();
    }
  });

  it("does not interrupt anything when a late webhook redelivers the head the lifecycle already has", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-b",
      lastReviewedSha: "sha-b",
      status: "OPEN",
    });
    const slashReview = await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a", generation: 1 }));
    await store.updateTask(slashReview.id, { status: "RUNNING" });
    const app = await createEnforceServerApp({ config: createConfig(), store, queue: createQueue(), runner: createRunner() });

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: assignedMergeRequestPayload("sha-b") });
    await app.close();

    expect(response.json<{ status: string }>()).toMatchObject({ status: "ignored", reason: "head_sha_already_reviewed" });
    expect((await store.getTask(slashReview.id))?.status).toBe("RUNNING");
  });

  it.each([
    { name: "keeps a write task running when the new head is its own push", own: true },
    { name: "interrupts a write task when someone else pushed the new head", own: false },
  ])("$name", async ({ own }) => {
    const repoDir = mkdtempSync(path.join(tmpdir(), "head-change-own-push-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      writeFileSync(path.join(repoDir, "a.txt"), "1\n");
      git("add", ".");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(path.join(repoDir, "a.txt"), "2\n");
      git("commit", "-qam", "fix");
      const fixHead = git("rev-parse", "HEAD");
      // Someone else's push: a commit this workspace has never seen.
      const foreignHead = "f".repeat(40);
      const store = new InMemoryStore();
      await store.upsertMergeRequestLifecycle({
        projectId: 123,
        mergeRequestIid: 45,
        containerId: "ci-agent-mr-123-45",
        workspacePath: repoDir,
        headSha: base,
        lastReviewedSha: base,
        status: "OPEN",
      });
      const fix = await store.createTask(createReviewInput({ trigger: "SLASH_FIX", headSha: base, generation: 1 }));
      await store.updateTask(fix.id, { status: "RUNNING", workspacePath: repoDir });
      const runner = createRunner();
      const cancelTask = vi.fn(async (_taskId: string, _reason: string) => undefined);
      Object.assign(runner, { cancelTask });
      const app = await createEnforceServerApp({ config: createConfig(), store, queue: createQueue(), runner });

      await app.inject({ method: "POST", url: "/gitlab/webhook", payload: assignedMergeRequestPayload(own ? fixHead : foreignHead) });
      await app.close();

      if (own) {
        expect((await store.getTask(fix.id))?.status).toBe("RUNNING");
        expect(cancelTask).not.toHaveBeenCalled();
        expect((await store.getLogs(fix.id)).map((log) => log.message)).toContainEqual(expect.stringContaining("own push"));
      } else {
        expect((await store.getTask(fix.id))?.status).toBe("SUPERSEDED");
        expect(cancelTask).toHaveBeenCalledWith(fix.id, expect.any(String));
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("normalizes pending trigger metadata when route pre-reservation reads are stale", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
    await store.updateTask(activeTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const getLifecycle = store.getMergeRequestLifecycle.bind(store);
    let lifecycleReads = 0;
    vi.spyOn(store, "getMergeRequestLifecycle").mockImplementation(async (projectId, mergeRequestIid) => {
      lifecycleReads += 1;
      if (lifecycleReads === 1) {
        return undefined;
      }
      return getLifecycle(projectId, mergeRequestIid);
    });
    const listActive = store.listActiveMergeRequestTasks.bind(store);
    let activeListReads = 0;
    vi.spyOn(store, "listActiveMergeRequestTasks").mockImplementation(async (projectId, mergeRequestIid) => {
      activeListReads += 1;
      if (activeListReads === 1) {
        return [];
      }
      return listActive(projectId, mergeRequestIid);
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-b"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; headSha: string }>();
    expect(body).toMatchObject({
      status: "pending_latest_head",
      headSha: "sha-b",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    const pendingTask = await store.getTask(body.taskId);
    expect(pendingTask?.trigger).toBe("MR_UPDATED_REVIEW");
    expect(pendingTask?.rerunReason).toBe("head_sha_changed");

    await app.close();
  });

  it("cancels a review view still generating on the old head when the webhook moves the head (§16.7)", async () => {
    const store = new InMemoryStore();
    // sha-a was reviewed; its view is still generating.
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      lastReviewedSha: "sha-a",
      status: "OPEN",
    });
    const generation = (await requireMergeRequestLifecycle(store, 123, 45)).generation;
    const { view } = await store.createReviewView({
      projectId: 123, mergeRequestIid: 45, generation, headSha: "sha-a", baseSha: "b", startSha: "b", reviewTaskId: "review-a", status: "GENERATING",
    });
    const viewTask = await store.createTask(createReviewInput({
      trigger: "MR_REVIEW_VIEW", headSha: "sha-a", payload: { reviewView: { viewId: view.id } },
    }));
    await store.updateTask(viewTask.id, { status: "RUNNING", runOwner: "worker-1" });
    await store.updateReviewView(view.id, { viewTaskId: viewTask.id });
    const runner = createRunner();
    const cancelTask = vi.fn(async () => undefined);
    Object.assign(runner, { cancelTask });
    const app = await createEnforceServerApp({ config: createConfig(), store, queue: createQueue(), runner });

    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload: assignedMergeRequestPayload("sha-b") });

    expect(response.json()).toMatchObject({ status: "queued" });
    expect(await store.getTask(viewTask.id)).toMatchObject({ status: "SUPERSEDED", runOwner: undefined });
    expect((await store.getReviewView(view.id))?.statusReason).toBe("有新提交，已取消：视图基于 sha-a，MR 已更新到 sha-b。");
    expect(cancelTask).toHaveBeenCalledWith(viewTask.id, "有新提交，已取消：视图基于 sha-a，MR 已更新到 sha-b。");

    await app.close();
  });

  it("serializes concurrent first reservations for the same MR: the later head supersedes the earlier one", async () => {
    const store = new InMemoryStore();

    const [first, second] = await Promise.all([
      store.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" })),
      store.reserveMergeRequestReviewTask(createReviewInput({
        trigger: "MR_UPDATED_REVIEW",
        headSha: "sha-b",
        rerunReason: "head_sha_changed",
      })),
    ]);

    expect(first.status).toBe("enqueue");
    expect(second.status).toBe("enqueue");
    expect(second.preemptedTaskId).toBe(first.task?.id);
    expect(await store.listTasks()).toHaveLength(2);
    expect((await store.getTask(first.task?.id ?? ""))?.status).toBe("SUPERSEDED");
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(second.task?.id);
    expect(lifecycle.activeHeadSha).toBe("sha-b");
    expect(lifecycle.pendingTaskId).toBeUndefined();
  });

  it("records only the latest pending head without enqueueing concurrent MR work", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
    await store.updateTask(activeTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const firstUpdate = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-b"),
    });
    const secondUpdate = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-c"),
    });

    expect(firstUpdate.statusCode).toBe(200);
    expect(firstUpdate.json<{ status: string; headSha: string }>()).toMatchObject({
      status: "pending_latest_head",
      headSha: "sha-b",
    });
    expect(secondUpdate.statusCode).toBe(200);
    expect(secondUpdate.json<{ status: string; headSha: string }>()).toMatchObject({
      status: "pending_latest_head",
      headSha: "sha-c",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    const tasks = await store.listTasks();
    expect(tasks.filter((task) => task.status === "RUNNING").map((task) => task.headSha)).toEqual(["sha-a"]);
    expect(tasks.filter((task) => task.status === "PENDING").map((task) => task.headSha)).toEqual(["sha-c"]);
    expect(tasks.filter((task) => task.status === "SUPERSEDED").map((task) => task.headSha)).toEqual(["sha-b"]);
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    const pendingTask = tasks.find((task) => task.headSha === "sha-c");
    expect(lifecycle.activeTaskId).toBe(activeTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-a");
    expect(lifecycle.pendingTaskId).toBe(pendingTask?.id);
    expect(lifecycle.pendingHeadSha).toBe("sha-c");

    await app.close();
  });

  it("does not create a queued status note for replaceable pending latest-head tasks", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
    await store.updateTask(activeTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      generation: 1,
      generationStartedAt: new Date(0).toISOString(),
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const statusReporter = {
      reportQueued: vi.fn(async () => "4321"),
    };
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: createRunner(),
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-b"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; headSha: string }>();
    expect(body).toMatchObject({
      status: "pending_latest_head",
      headSha: "sha-b",
    });
    expect(statusReporter.reportQueued).not.toHaveBeenCalled();
    const pendingTask = await store.getTask(body.taskId);
    expect(pendingTask).toMatchObject({
      status: "PENDING",
      headSha: "sha-b",
    });
    expect(pendingTask?.statusNoteId).toBeUndefined();
    expect(pendingTask?.statusNoteState).toBeUndefined();

    await app.close();
  });

  it("supersedes a queued MR review of the old head before worker preparation starts", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-b"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect((await store.getTask(activeTask.id))?.status).toBe("SUPERSEDED");
    const newTask = (await store.listTasks()).find((task) => task.headSha === "sha-b");
    expect(queue.enqueue).toHaveBeenCalledWith(newTask?.id);
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(newTask?.id);
    expect(lifecycle.pendingHeadSha).toBeUndefined();

    await app.close();
  });

  it("adopts a legacy running MR review without active lifecycle pointers instead of enqueueing concurrent work", async () => {
    const store = new InMemoryStore();
    const legacyTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(legacyTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-b"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; headSha: string }>()).toMatchObject({
      status: "pending_latest_head",
      headSha: "sha-b",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(legacyTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-a");
    expect(lifecycle.pendingHeadSha).toBe("sha-b");
    const pendingTask = (await store.getTask(lifecycle.pendingTaskId ?? ""));
    expect(pendingTask?.trigger).toBe("MR_UPDATED_REVIEW");
    expect(pendingTask?.rerunReason).toBe("head_sha_changed");

    await app.close();
  });

  it("reenqueues a same-head legacy pending MR review after adopting lifecycle pointers", async () => {
    const store = new InMemoryStore();
    const legacyTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; taskId: string }>()).toMatchObject({
      status: "queued",
      taskId: legacyTask.id,
    });
    expect(queue.enqueue).toHaveBeenCalledWith(legacyTask.id);
    expect((await store.getTask(legacyTask.id))?.status).toBe("PENDING");
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(legacyTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-a");

    await app.close();
  });

  it("adopts a same-head legacy running MR review without enqueueing duplicate work", async () => {
    const store = new InMemoryStore();
    const legacyTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(legacyTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string; headSha: string }>()).toMatchObject({
      status: "ignored",
      reason: "head_sha_already_active",
      headSha: "sha-a",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(legacyTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-a");

    await app.close();
  });

  it("supersedes a pending legacy MR review task without headSha before enqueueing a known head", async () => {
    const store = new InMemoryStore();
    const legacyTask = await store.createTask(createReviewInput({ headSha: undefined }));
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(body.taskId).not.toBe(legacyTask.id);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect((await store.getTask(legacyTask.id))?.status).toBe("SUPERSEDED");
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(body.taskId);
    expect(lifecycle.activeHeadSha).toBe("sha-a");

    await app.close();
  });

  it("replaces a lifecycle active no-head pending MR review with a known-head active task", async () => {
    const store = new InMemoryStore();
    const legacyTask = await store.createTask(createReviewInput({ headSha: undefined }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      activeTaskId: legacyTask.id,
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(body.taskId).not.toBe(legacyTask.id);
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect((await store.getTask(legacyTask.id))?.status).toBe("SUPERSEDED");
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(body.taskId);
    expect(lifecycle.activeHeadSha).toBe("sha-a");
    expect(lifecycle.pendingTaskId).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBeUndefined();

    await app.close();
  });

  it("blocks a known head behind a running legacy MR review task without headSha", async () => {
    const store = new InMemoryStore();
    const legacyTask = await store.createTask(createReviewInput({ headSha: undefined }));
    await store.updateTask(legacyTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; headSha: string }>()).toMatchObject({
      status: "pending_latest_head",
      headSha: "sha-a",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect((await store.getTask(legacyTask.id))?.status).toBe("RUNNING");
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(legacyTask.id);
    expect(lifecycle.activeHeadSha).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBe("sha-a");

    await app.close();
  });

  it("acknowledges assigned MR webhooks without headSha without throwing", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayloadWithoutHead(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string }>()).toMatchObject({
      status: "ignored",
      reason: "missing_head_sha",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toEqual([]);

    await app.close();
  });

  it("prefers a legacy running MR review over an older pending legacy duplicate", async () => {
    const store = new InMemoryStore();
    const olderPending = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    const running = await store.createTask(createReviewInput({ headSha: "sha-b" }));
    await store.updateTask(running.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string; headSha: string }>();
    expect(body).toMatchObject({
      status: "pending_latest_head",
      headSha: "sha-a",
    });
    expect(body.taskId).not.toBe(olderPending.id);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect((await store.getTask(olderPending.id))?.status).toBe("SUPERSEDED");
    const pendingTask = await store.getTask(body.taskId);
    expect(pendingTask?.trigger).toBe("MR_UPDATED_REVIEW");
    expect(pendingTask?.rerunReason).toBe("head_sha_changed");
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(running.id);
    expect(lifecycle.activeHeadSha).toBe("sha-b");

    await app.close();
  });

  it("reserves a different MR independently while another MR has active work", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(activeTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const otherResponse = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-other", { mergeRequestIid: 46 }),
    });

    expect(otherResponse.statusCode).toBe(200);
    expect(otherResponse.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    const tasks = await store.listTasks();
    const otherTask = tasks.find((task) => task.mergeRequest?.iid === 46 && task.headSha === "sha-other");
    expect(otherTask).toBeDefined();
    expect(queue.enqueue).toHaveBeenCalledWith(otherTask?.id);
    const originalLifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(originalLifecycle.activeTaskId).toBe(activeTask.id);
    expect(originalLifecycle.pendingTaskId).toBeUndefined();
    const otherLifecycle = await requireMergeRequestLifecycle(store, 123, 46);
    expect(otherLifecycle.activeTaskId).toBe(otherTask?.id);
    expect(otherLifecycle.activeHeadSha).toBe("sha-other");
    expect(otherLifecycle.pendingTaskId).toBeUndefined();
    expect(otherLifecycle.pendingHeadSha).toBeUndefined();

    await app.close();
  });

  it("ignores duplicate webhooks for the current RUNNING active head without enqueueing", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(activeTask.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string; headSha: string }>()).toMatchObject({
      status: "ignored",
      reason: "head_sha_already_active",
      headSha: "sha-a",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(1);
    expect((await store.getTask(activeTask.id))?.status).toBe("RUNNING");

    await app.close();
  });

  it("re-enqueues duplicate webhooks for the current PENDING active head without creating concurrent work", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-a",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).toHaveBeenCalledWith(activeTask.id);
    expect(await store.listTasks()).toHaveLength(1);
    expect((await store.getTask(activeTask.id))?.status).toBe("PENDING");

    await app.close();
  });

  it("re-enqueues a duplicate PENDING active head while preserving an existing pending latest head", async () => {
    const store = new InMemoryStore();
    const activeTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    const pendingTask = await store.createTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: "sha-b",
      rerunReason: "head_sha_changed",
    }));
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-b",
      activeTaskId: activeTask.id,
      activeHeadSha: "sha-a",
      pendingTaskId: pendingTask.id,
      pendingHeadSha: "sha-b",
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).toHaveBeenCalledWith(activeTask.id);
    expect(await store.listTasks()).toHaveLength(2);
    expect((await store.getTask(activeTask.id))?.status).toBe("PENDING");
    expect((await store.getTask(pendingTask.id))?.status).toBe("PENDING");
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(activeTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-a");
    expect(lifecycle.pendingTaskId).toBe(pendingTask.id);
    expect(lifecycle.pendingHeadSha).toBe("sha-b");

    await app.close();
  });

  it("recovers from a failed first enqueue by re-enqueueing the same pending active head", async () => {
    const store = new InMemoryStore();
    const enqueuedTaskIds: string[] = [];
    let failFirstEnqueue = true;
    const queue = createQueue(async (taskId) => {
      enqueuedTaskIds.push(taskId);
      const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
      expect(lifecycle.activeTaskId).toBe(taskId);
      expect(lifecycle.activeHeadSha).toBe("sha-a");
      if (failFirstEnqueue) {
        failFirstEnqueue = false;
        throw new Error("queue unavailable");
      }
    });
    const statusReporter = {
      reportQueued: vi.fn(async () => "queue-note-1"),
    };
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
      statusReporter,
    });

    const failedAttempt = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });
    expect(failedAttempt.statusCode).toBe(500);
    const [reservedTask] = await store.listTasks();
    expect(reservedTask?.headSha).toBe("sha-a");
    expect(reservedTask?.statusNoteState).toBeUndefined();
    expect(reservedTask?.statusNoteId).toBeUndefined();
    expect(statusReporter.reportQueued).not.toHaveBeenCalled();

    const retry = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(retry.statusCode).toBe(200);
    expect(retry.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(enqueuedTaskIds).toEqual([reservedTask?.id, reservedTask?.id]);
    expect(await store.listTasks()).toHaveLength(1);
    await vi.waitFor(() =>
      expect(statusReporter.reportQueued).toHaveBeenCalledWith(expect.objectContaining({ id: reservedTask?.id }))
    );
    await vi.waitFor(async () => {
      expect(await store.getTask(reservedTask?.id ?? "")).toMatchObject({
        statusNoteId: "queue-note-1",
        statusNoteState: "CREATED",
      });
    });

    await app.close();
  });

  it("ignores duplicate webhooks for any already reviewed SHA, not only the latest", async () => {
    const store = new InMemoryStore();
    const reviewed = await store.createTask(createReviewInput({ headSha: "sha-a" }));
    await store.updateTask(reviewed.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      lastReviewedSha: "sha-a",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-c",
      lastReviewedSha: "sha-c",
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-a"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string; reason: string; headSha: string }>()).toMatchObject({
      status: "ignored",
      reason: "head_sha_already_reviewed",
      headSha: "sha-a",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toHaveLength(1);

    const newHead = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-d"),
    });

    expect(newHead.statusCode).toBe(200);
    expect(newHead.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    const tasks = await store.listTasks();
    const latestTask = tasks.find((task) => task.headSha === "sha-d");
    expect(latestTask).toBeDefined();
    expect(queue.enqueue).toHaveBeenCalledWith(latestTask?.id);
    expect(tasks).toHaveLength(2);

    await app.close();
  });

  it("does not treat the same reviewed SHA in another MR as already reviewed", async () => {
    const store = new InMemoryStore();
    const reviewed = await store.createTask(createReviewInput({ headSha: "sha-shared" }));
    await store.updateTask(reviewed.id, {
      status: "COMPLETED",
      completedAt: new Date(0).toISOString(),
      lastReviewedSha: "sha-shared",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-shared",
      lastReviewedSha: "sha-shared",
      status: "OPEN",
    });
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-shared", { mergeRequestIid: 46 }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    const tasks = await store.listTasks();
    const otherTask = tasks.find((task) => task.mergeRequest?.iid === 46 && task.headSha === "sha-shared");
    expect(otherTask).toBeDefined();
    expect(queue.enqueue).toHaveBeenCalledWith(otherTask?.id);
    const otherLifecycle = await requireMergeRequestLifecycle(store, 123, 46);
    expect(otherLifecycle.activeTaskId).toBe(otherTask?.id);
    expect(otherLifecycle.activeHeadSha).toBe("sha-shared");

    await app.close();
  });

  it.each(["FAILED", "BLOCKED_AUTH", "SUPERSEDED"] as const)(
    "does not treat historical %s heads as already reviewed",
    async (terminalStatus) => {
      const store = new InMemoryStore();
      const historical = await store.createTask(createReviewInput({ headSha: "sha-retry" }));
      await store.updateTask(historical.id, {
        status: terminalStatus,
        completedAt: new Date(0).toISOString(),
        errorMessage: "previous attempt did not complete review",
      });
      await store.upsertMergeRequestLifecycle({
        projectId: 123,
        mergeRequestIid: 45,
        containerId: "ci-agent-mr-123-45",
        workspacePath: "/tmp/ci-agent/123-mr-45",
        headSha: "sha-current",
        status: "OPEN",
      });
      const queue = createQueue();
      const app = await createEnforceServerApp({
        config: createConfig(),
        store,
        queue,
        runner: createRunner(),
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: assignedMergeRequestPayload("sha-retry"),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>()).toMatchObject({ status: "queued" });
      const tasks = await store.listTasks();
      const retriedTask = tasks.find((task) => task.id !== historical.id && task.headSha === "sha-retry");
      expect(retriedTask).toBeDefined();
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      expect(queue.enqueue).toHaveBeenCalledWith(retriedTask?.id);
      expect(tasks).toHaveLength(2);

      await app.close();
    },
  );

  it("suppresses stale success reports and enqueues exactly one follow-up for the latest pending head", async () => {
    const { store, activeTask, pendingTask } = await createStaleReviewStore();
    const events: string[] = [];
    const runnerStarted = createDeferred<void>();
    const runnerResult = createDeferred<number>();
    const enqueueTask = vi.fn(async (taskId: string) => {
      events.push("enqueue follow-up");
      const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
      expect(taskId).toBe(pendingTask.id);
      expect(lifecycle.activeTaskId).toBe(pendingTask.id);
      expect(lifecycle.activeHeadSha).toBe("sha-c");
      expect(lifecycle.pendingTaskId).toBeUndefined();
      expect(lifecycle.pendingHeadSha).toBeUndefined();
    });
    const reporter = createReporter();
    const runner = createRunner({
      onExecutePromptInContainer: async () => {
        runnerStarted.resolve();
        try {
          const result = await runnerResult.promise;
          events.push("runner completed");
          return result;
        } catch (error) {
          events.push("runner completed");
          throw error;
        }
      },
    });
    const preparation = createWorkerPreparation("sha-a", enqueueTask);
    const worker = await createEnforceWorker(
      store,
      createConfig(),
      runner,
      reporter,
      preparation,
    );

    const processing = worker.processTask(activeTask.id);
    await runnerStarted.promise;
    expect(enqueueTask).not.toHaveBeenCalled();
    runnerResult.resolve(0);
    await processing;

    expect((await store.getTask(activeTask.id))?.status).toBe("SUPERSEDED");
    expect((await store.getTask(pendingTask.id))?.status).toBe("PENDING");
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(preparation.workspaceProvider?.prepareMergeRequest).toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).toHaveBeenCalled();
    expect(runner.executePromptInContainer).toHaveBeenCalled();
    expect(events).toEqual(["runner completed", "enqueue follow-up"]);
    expect(enqueueTask).toHaveBeenCalledTimes(1);
    expect(enqueueTask).toHaveBeenCalledWith(pendingTask.id);
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(pendingTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-c");
    expect(lifecycle.pendingTaskId).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBeUndefined();
    expect(lifecycle.lastReviewedSha).not.toBe("sha-a");
  });

  it.each([
    { name: "success", createRunnerForCase: () => createRunner() },
    { name: "failure", createRunnerForCase: () => createRunner({ exitCode: 1 }) },
    { name: "auth failure", createRunnerForCase: () => createRunner({ executeError: new Error("auth token expired") }) },
  ])("suppresses stale $name when lifecycle active pointers moved without pending state", async ({ createRunnerForCase }) => {
    const { store, staleTask, currentTask } = await createMismatchedActiveReviewStore();
    const enqueueTask = vi.fn(async () => undefined);
    const reporter = createReporter();
    const runner = createRunnerForCase();
    const preparation = createWorkerPreparation("sha-a", enqueueTask);
    const worker = await createEnforceWorker(
      store,
      createConfig(),
      runner,
      reporter,
      preparation,
    );

    await worker.processTask(staleTask.id);

    expect((await store.getTask(staleTask.id))?.status).toBe("SUPERSEDED");
    expect((await store.getTask(currentTask.id))?.status).toBe("RUNNING");
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(preparation.workspaceProvider?.prepareMergeRequest).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.executePromptInContainer).not.toHaveBeenCalled();
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(enqueueTask).not.toHaveBeenCalled();
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(currentTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-c");
    expect(lifecycle.pendingTaskId).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBeUndefined();
    expect(lifecycle.lastReviewedSha).not.toBe("sha-a");
  });

  it("suppresses stale failure reports and enqueues exactly one follow-up for the latest pending head", async () => {
    const { store, activeTask, pendingTask } = await createStaleReviewStore();
    const events: string[] = [];
    const runnerStarted = createDeferred<void>();
    const runnerResult = createDeferred<number>();
    const enqueueTask = vi.fn(async (taskId: string) => {
      events.push("enqueue follow-up");
      const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
      expect(taskId).toBe(pendingTask.id);
      expect(lifecycle.activeTaskId).toBe(pendingTask.id);
      expect(lifecycle.activeHeadSha).toBe("sha-c");
      expect(lifecycle.pendingTaskId).toBeUndefined();
      expect(lifecycle.pendingHeadSha).toBeUndefined();
    });
    const reporter = createReporter();
    const runner = createRunner({
      onExecutePromptInContainer: async () => {
        runnerStarted.resolve();
        try {
          const result = await runnerResult.promise;
          events.push("runner completed");
          return result;
        } catch (error) {
          events.push("runner completed");
          throw error;
        }
      },
    });
    const preparation = createWorkerPreparation("sha-a", enqueueTask);
    const worker = await createEnforceWorker(
      store,
      createConfig(),
      runner,
      reporter,
      preparation,
    );

    const processing = worker.processTask(activeTask.id);
    await runnerStarted.promise;
    expect(enqueueTask).not.toHaveBeenCalled();
    runnerResult.resolve(1);
    await processing;

    expect((await store.getTask(activeTask.id))?.status).toBe("SUPERSEDED");
    expect((await store.getTask(pendingTask.id))?.status).toBe("PENDING");
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(preparation.workspaceProvider?.prepareMergeRequest).toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).toHaveBeenCalled();
    expect(runner.executePromptInContainer).toHaveBeenCalled();
    expect(events).toEqual(["runner completed", "enqueue follow-up"]);
    expect(enqueueTask).toHaveBeenCalledTimes(1);
    expect(enqueueTask).toHaveBeenCalledWith(pendingTask.id);
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(pendingTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-c");
    expect(lifecycle.pendingTaskId).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBeUndefined();
    expect(lifecycle.lastReviewedSha).not.toBe("sha-a");
  });

  it("suppresses stale auth failures and enqueues the latest pending head", async () => {
    const { store, activeTask, pendingTask } = await createStaleReviewStore();
    const events: string[] = [];
    const runnerStarted = createDeferred<void>();
    const runnerResult = createDeferred<number>();
    const enqueueTask = vi.fn(async (taskId: string) => {
      events.push("enqueue follow-up");
      const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
      expect(taskId).toBe(pendingTask.id);
      expect(lifecycle.activeTaskId).toBe(pendingTask.id);
      expect(lifecycle.activeHeadSha).toBe("sha-c");
      expect(lifecycle.pendingTaskId).toBeUndefined();
      expect(lifecycle.pendingHeadSha).toBeUndefined();
    });
    const reporter = createReporter();
    const runner = createRunner({
      onExecutePromptInContainer: async () => {
        runnerStarted.resolve();
        try {
          const result = await runnerResult.promise;
          events.push("runner completed");
          return result;
        } catch (error) {
          events.push("runner completed");
          throw error;
        }
      },
    });
    const preparation = createWorkerPreparation("sha-a", enqueueTask);
    const worker = await createEnforceWorker(
      store,
      createConfig(),
      runner,
      reporter,
      preparation,
    );

    const processing = worker.processTask(activeTask.id);
    await runnerStarted.promise;
    expect(enqueueTask).not.toHaveBeenCalled();
    runnerResult.reject(new Error("auth token expired"));
    await processing;

    expect((await store.getTask(activeTask.id))?.status).toBe("SUPERSEDED");
    expect((await store.getTask(pendingTask.id))?.status).toBe("PENDING");
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(preparation.workspaceProvider?.prepareMergeRequest).toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).toHaveBeenCalled();
    expect(runner.executePromptInContainer).toHaveBeenCalled();
    expect(events).toEqual(["runner completed", "enqueue follow-up"]);
    expect(enqueueTask).toHaveBeenCalledTimes(1);
    expect(enqueueTask).toHaveBeenCalledWith(pendingTask.id);
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.activeTaskId).toBe(pendingTask.id);
    expect(lifecycle.activeHeadSha).toBe("sha-c");
    expect(lifecycle.pendingTaskId).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBeUndefined();
    expect(lifecycle.lastReviewedSha).not.toBe("sha-a");
  });

  it("recovers from a failed follow-up enqueue by re-enqueueing the promoted pending head", async () => {
    const { store, activeTask, pendingTask } = await createStaleReviewStore();
    const enqueueTask = vi.fn(async () => {
      throw new Error("queue unavailable");
    });
    const reporter = createReporter();
    const worker = await createEnforceWorker(
      store,
      createConfig(),
      createRunner(),
      reporter,
      createWorkerPreparation("sha-a", enqueueTask),
    );
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    await worker.processTask(activeTask.id);
    expect(enqueueTask).toHaveBeenCalledTimes(1);
    expect(enqueueTask).toHaveBeenCalledWith(pendingTask.id);
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();

    const retry = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload("sha-c"),
    });

    expect(retry.statusCode).toBe(200);
    expect(retry.json<{ status: string }>()).toMatchObject({ status: "queued" });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).toHaveBeenCalledWith(pendingTask.id);
    expect(await store.listTasks()).toHaveLength(2);

    await app.close();
  });

  it("cancels active and pending latest-head tasks when the MR lifecycle stops", async () => {
    const { store, activeTask, pendingTask } = await createStaleReviewStore();
    const queue = createQueue();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: createRunner(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: closedMergeRequestPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect((await store.getTask(activeTask.id))?.status).toBe("CANCELLED");
    expect((await store.getTask(pendingTask.id))?.status).toBe("CANCELLED");
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.status).toBe("CLOSED");
    expect(lifecycle.activeTaskId).toBeUndefined();
    expect(lifecycle.activeHeadSha).toBeUndefined();
    expect(lifecycle.pendingTaskId).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBeUndefined();

    await app.close();
  });

  it("does not promote or report a pending head when the lifecycle closes during active completion", async () => {
    const { store, activeTask, pendingTask } = await createStaleReviewStore();
    const enqueueTask = vi.fn(async () => undefined);
    const reporter = createReporter();
    const queue = createQueue();
    let app: Awaited<ReturnType<typeof createServerApp>>;
    const runner = createRunner({
      onExecutePromptInContainer: async () => {
        await app.inject({
          method: "POST",
          url: "/gitlab/webhook",
          payload: closedMergeRequestPayload(),
        });
        return 0;
      },
    });
    app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner,
    });
    const worker = await createEnforceWorker(
      store,
      createConfig(),
      runner,
      reporter,
      createWorkerPreparation("sha-a", enqueueTask),
    );

    await worker.processTask(activeTask.id);

    expect((await store.getTask(activeTask.id))?.status).toBe("CANCELLED");
    expect((await store.getTask(pendingTask.id))?.status).toBe("CANCELLED");
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
    expect(reporter.reportFailure).not.toHaveBeenCalled();
    expect(enqueueTask).not.toHaveBeenCalled();
    const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
    expect(lifecycle.status).toBe("CLOSED");
    expect(lifecycle.activeTaskId).toBeUndefined();
    expect(lifecycle.activeHeadSha).toBeUndefined();
    expect(lifecycle.pendingTaskId).toBeUndefined();
    expect(lifecycle.pendingHeadSha).toBeUndefined();

    await app.close();
  });

  it("builds the worker follow-up enqueue dependency with queue adapter binding intact", async () => {
    const queue = new BindingSensitiveQueue();
    const dependencies = workerModule.createWorkerPreparationDependencies({
      workspaceProvider: createWorkspaceProvider("sha-a"),
      queue,
    });

    expect(dependencies.enqueueTask).toBeDefined();
    await dependencies.enqueueTask?.("task-follow-up");

    expect(queue.enqueuedTaskIds).toEqual(["task-follow-up"]);
  });

  it("propagates queue failures from the worker follow-up enqueue dependency", async () => {
    const queue = new RejectingQueue(new Error("queue unavailable"));
    const dependencies = workerModule.createWorkerPreparationDependencies({
      workspaceProvider: createWorkspaceProvider("sha-a"),
      queue,
    });

    await expect(dependencies.enqueueTask?.("task-follow-up")).rejects.toThrow("queue unavailable");
  });

  it("creates the production worker through queue-aware composition for follow-up enqueue", async () => {
    const { store, activeTask, pendingTask } = await createStaleReviewStore();
    const queue = new BindingSensitiveQueue();
    const reporter = createReporter();
    const worker = workerModule.createWorkerForQueue({
      store,
      config: createConfig(),
      runner: createRunner(),
      reporter,
      workspaceProvider: createWorkspaceProvider("sha-a"),
      queue,
    });

    await worker.processTask(activeTask.id);

    expect((await store.getTask(activeTask.id))?.status).toBe("SUPERSEDED");
    expect(queue.enqueuedTaskIds).toEqual([pendingTask.id]);
    expect(reporter.reportSuccess).not.toHaveBeenCalled();
  });

  it("hands the modules' lifecycle hooks through the production factory to the worker (M8c-1, !565 review)", () => {
    const hooks = [{ onHeadMoved: async () => undefined }];
    const worker = workerModule.createWorkerForQueue({
      store: new InMemoryStore(),
      config: createConfig(),
      runner: createRunner(),
      reporter: createReporter(),
      workspaceProvider: createWorkspaceProvider("sha-a"),
      queue: new BindingSensitiveQueue(),
      moduleLifecycleHooks: hooks,
    });

    expect((worker as unknown as { preparation: { moduleLifecycleHooks?: unknown } }).preparation.moduleLifecycleHooks).toBe(hooks);
  });

  it("registers the review view comparison's agent handler through the composition root and the production factory (M8c-2)", () => {
    const store = new InMemoryStore();
    const config = createConfig();
    const registry = createTaskHandlerRegistry(moduleTaskHandlers({
      store,
      config,
      prepareDefaultBranchCheckout: async () => { throw new Error("unused"); },
      log: () => undefined,
      gitlabClient: () => undefined,
      enqueueTask: () => undefined,
      tasks: () => undefined,
      harvestGitLab: () => undefined,
    }));
    const worker = workerModule.createWorkerForQueue({
      store,
      config,
      runner: createRunner(),
      reporter: createReporter(),
      workspaceProvider: createWorkspaceProvider("sha-a"),
      queue: new BindingSensitiveQueue(),
      taskHandlers: { registry, ports: {} as ModulePorts },
    });

    const handler = (worker as unknown as { preparation: { taskHandlers?: { registry: typeof registry } } })
      .preparation.taskHandlers?.registry.forTrigger("MR_REVIEW_VIEW_COMPARE");
    expect(handler).toMatchObject({ kind: "agent", workspace: "snapshot", reportsToGitLab: true });
    // Out of the transition table, an agent handler rides the foreground lane, as the comparison did.
    expect(registry.laneOf("MR_REVIEW_VIEW_COMPARE")).toBe("foreground");
  });

  it("registers the review view generation's agent handler through the composition root and the production factory (M8d-3)", () => {
    const store = new InMemoryStore();
    const config = createConfig();
    // The production registry: every module trigger claimed by a handler, no transition table.
    const registry = createTaskHandlerRegistry(moduleTaskHandlers({
      store,
      config,
      prepareDefaultBranchCheckout: async () => { throw new Error("unused"); },
      log: () => undefined,
      gitlabClient: () => undefined,
      enqueueTask: () => undefined,
      tasks: () => undefined,
      harvestGitLab: () => undefined,
    }));
    const worker = workerModule.createWorkerForQueue({
      store,
      config,
      runner: createRunner(),
      reporter: createReporter(),
      workspaceProvider: createWorkspaceProvider("sha-a"),
      queue: new BindingSensitiveQueue(),
      taskHandlers: { registry, ports: {} as ModulePorts },
    });

    const handler = (worker as unknown as { preparation: { taskHandlers?: { registry: typeof registry } } })
      .preparation.taskHandlers?.registry.forTrigger("MR_REVIEW_VIEW");
    expect(handler).toMatchObject({ kind: "agent", workspace: "snapshot", reportsToGitLab: true });
    // It stands down stale views itself, names its snapshot commits, and drives its own rounds.
    const agent = handler as { precheck?: unknown; snapshotShas?: unknown; runAgent?: unknown; prompt?: unknown };
    expect(typeof agent.precheck).toBe("function");
    expect(typeof agent.snapshotShas).toBe("function");
    expect(typeof agent.runAgent).toBe("function");
    // Its prompt moved from prompts.ts into the handler (1.3 H7b view part).
    expect(typeof agent.prompt).toBe("function");
    expect(registry.laneOf("MR_REVIEW_VIEW")).toBe("foreground");
  });

  it("builds every module handler from one set of platform dependencies, read only when a task runs (phase-1 exit X2)", () => {
    const store = new InMemoryStore();
    const config = createConfig();
    const getters = {
      gitlabClient: vi.fn(() => undefined),
      enqueueTask: vi.fn(() => undefined),
      tasks: vi.fn(() => undefined),
      interfaceChangeImpact: vi.fn(() => undefined),
      harvestGitLab: vi.fn(() => undefined),
      profileOutputFilter: vi.fn(() => undefined),
    };
    const registry = createTaskHandlerRegistry(moduleTaskHandlers({
      store,
      config,
      prepareDefaultBranchCheckout: async () => { throw new Error("unused"); },
      log: () => undefined,
      ...getters,
    }));
    const worker = workerModule.createWorkerForQueue({
      store,
      config,
      runner: createRunner(),
      reporter: createReporter(),
      workspaceProvider: createWorkspaceProvider("sha-a"),
      queue: new BindingSensitiveQueue(),
      taskHandlers: { registry, ports: {} as ModulePorts },
    });

    const workerRegistry = (worker as unknown as { preparation: { taskHandlers?: { registry: typeof registry } } })
      .preparation.taskHandlers?.registry;
    // Every module trigger is claimed, with the kind and lane each had when index.ts wired them one by one.
    expect(Object.fromEntries(MODULE_TRIGGERS.map((trigger) => [trigger, [workerRegistry?.forTrigger(trigger)?.kind, registry.laneOf(trigger)]]))).toEqual({
      MR_REVIEW_VIEW: ["agent", "foreground"],
      MR_REVIEW_VIEW_COMPARE: ["agent", "foreground"],
      MR_REVIEW_VIEW_HOVER: ["lane", "background"],
      PROFILE_HARVEST: ["agent", "foreground"],
      PROFILE_DEPENDENCY_SCAN: ["lane", "background"],
      PROFILE_CHANGE_NOTICE: ["agent", "foreground"],
    });
    // The getters stay unread at assembly: in production what they return is built after the registry.
    for (const getter of Object.values(getters)) expect(getter).not.toHaveBeenCalled();
  });

  // Reads index.ts text on purpose: importing it starts the queue and the server, so
  // this stays a text guard until its assembly is injectable (docs/development/testing.md "只能读文本的守护", group 3).
  it("boots the server worker through the queue-aware production factory", async () => {
    const source = stripTypeScriptComments(
      await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8"),
    );

    expect(source).toContain("createWorkerForQueue");
    expect(extractCallArguments(source, "createWorkerForQueue")).toMatch(/\bqueue\b/);
    const queueStartArgs = extractCallArguments(source, "queue.start");
    expect(queueStartArgs).toMatch(/\bprocessTask\b/);
    expect(queueStartArgs).toMatch(/\bprocessReportRetry\b/);
    expect(queueStartArgs).toMatch(/worker\.processTask/);
    expect(queueStartArgs).toMatch(/worker\.processReportRetry/);
  });
});

async function createStaleReviewStore(): Promise<{
  store: InMemoryStore;
  activeTask: Awaited<ReturnType<InMemoryStore["createTask"]>>;
  pendingTask: Awaited<ReturnType<InMemoryStore["createTask"]>>;
}> {
  const store = new InMemoryStore();
  // A /review holds the slot: a newer head waits behind it (an automatic review
  // would be interrupted or handed over instead) and is promoted when it ends.
  const activeTask = await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
  const pendingTask = await store.createTask(createReviewInput({
    trigger: "MR_UPDATED_REVIEW",
    headSha: "sha-c",
    rerunReason: "head_sha_changed",
  }));
  await store.upsertMergeRequestLifecycle({
    projectId: 123,
    mergeRequestIid: 45,
    containerId: "ci-agent-mr-123-45",
    workspacePath: "/tmp/ci-agent/123-mr-45",
    headSha: "sha-a",
    activeTaskId: activeTask.id,
    activeHeadSha: "sha-a",
    pendingTaskId: pendingTask.id,
    pendingHeadSha: "sha-c",
    status: "OPEN",
  });
  return { store, activeTask, pendingTask };
}

async function createMismatchedActiveReviewStore(): Promise<{
  store: InMemoryStore;
  staleTask: Awaited<ReturnType<InMemoryStore["createTask"]>>;
  currentTask: Awaited<ReturnType<InMemoryStore["createTask"]>>;
}> {
  const store = new InMemoryStore();
  const staleTask = await store.createTask(createReviewInput({ headSha: "sha-a" }));
  const currentTask = await store.createTask(createReviewInput({
    trigger: "MR_UPDATED_REVIEW",
    headSha: "sha-c",
    rerunReason: "head_sha_changed",
  }));
  await store.updateTask(currentTask.id, {
    status: "RUNNING",
    startedAt: new Date(0).toISOString(),
  });
  await store.upsertMergeRequestLifecycle({
    projectId: 123,
    mergeRequestIid: 45,
    containerId: "ci-agent-mr-123-45",
    workspacePath: "/tmp/ci-agent/123-mr-45",
    headSha: "sha-c",
    activeTaskId: currentTask.id,
    activeHeadSha: "sha-c",
    status: "OPEN",
  });
  return { store, staleTask, currentTask };
}

function createReviewInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
      webUrl: "https://gitlab.example/group/project/-/merge_requests/45",
    },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    containerId: "ci-agent-mr-123-45",
    ...patch,
  };
}

function assignedMergeRequestPayload(
  headSha: string,
  options: { projectId?: number; mergeRequestIid?: number } = {},
): GitLabWebhookPayload {
  const projectId = options.projectId ?? 123;
  const mergeRequestIid = options.mergeRequestIid ?? 45;
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: projectId,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      iid: mergeRequestIid,
      title: "Add feature",
      state: "opened",
      action: "update",
      source_branch: "feature",
      target_branch: "main",
      url: `https://gitlab.example/group/project/-/merge_requests/${mergeRequestIid}`,
      last_commit: { id: headSha },
    },
    changes: {
      assignees: { current: [{ username: "labmate" }] },
      last_commit: { current: { id: headSha } },
    },
  };
}

function assignedMergeRequestPayloadWithoutHead(): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      action: "update",
      source_branch: "feature",
      target_branch: "main",
      url: "https://gitlab.example/group/project/-/merge_requests/45",
    },
    changes: {
      assignees: { current: [{ username: "labmate" }] },
    },
  };
}

function closedMergeRequestPayload(): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
    },
    object_attributes: {
      iid: 45,
      title: "Add feature",
      state: "closed",
      action: "close",
      source_branch: "feature",
      target_branch: "main",
    },
  };
}

function createQueue(onEnqueue?: (taskId: string) => Promise<void> | void): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async (taskId: string) => {
      await onEnqueue?.(taskId);
    }),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

class BindingSensitiveQueue implements TaskQueueAdapter {
  readonly enqueuedTaskIds: string[] = [];

  async enqueue(taskId: string): Promise<void> {
    this.enqueuedTaskIds.push(taskId);
  }

  async enqueueReportRetry(): Promise<void> {
    return undefined;
  }

  start(): void {
    return undefined;
  }

  async close(): Promise<void> {
    return undefined;
  }
}

class RejectingQueue implements TaskQueueAdapter {
  constructor(private readonly error: Error) {}

  async enqueue(): Promise<void> {
    throw this.error;
  }

  async enqueueReportRetry(): Promise<void> {
    throw this.error;
  }

  start(): void {
    return undefined;
  }

  async close(): Promise<void> {
    return undefined;
  }
}

function createRunner({
  exitCode = 0,
  onExecutePromptInContainer,
  executeError,
}: {
  exitCode?: number;
  onExecutePromptInContainer?: () => Promise<number>;
  executeError?: Error;
} = {}): DockerAgentRunner {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    stopPersistentContainer: vi.fn(async () => undefined),
    executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
      if (onExecutePromptInContainer) {
        return onExecutePromptInContainer();
      }
      if (executeError) {
        throw executeError;
      }
      return exitCode;
    }),
    executePrompt: vi.fn(async (_options: unknown, _events: RunnerEvents) => {
      if (executeError) {
        throw executeError;
      }
      return exitCode;
    }),
  } as unknown as DockerAgentRunner;
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createWorkspaceProvider(headSha: string) {
  return {
    prepareMergeRequest: vi.fn(async () => ({
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha,
    })),
    prepareIssue: vi.fn(),
    isWorkspaceDirty: vi.fn(async (_workspacePath: string, _preparedHeadSha: string) => false),
    discardIssueWorkspace: vi.fn(async (_workspacePath: string) => undefined),
  };
}

function createWorkerPreparation(
  headSha: string,
  enqueueTask: (taskId: string) => Promise<void>,
): WorkerPreparationDependencies {
  return {
    workspaceProvider: createWorkspaceProvider(headSha),
    enqueueTask,
  };
}

function createReporter(): GitLabReporter {
  return {
    reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(),
    reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
  } as unknown as GitLabReporter;
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mergeRequestReviewTrigger: "assignee",
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

function stripTypeScriptComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function extractCallArguments(source: string, functionName: string): string {
  const callStart = source.search(new RegExp(`\\b${functionName}\\s*\\(`));
  if (callStart < 0) {
    throw new Error(`Expected call to ${functionName}`);
  }
  const openParen = source.indexOf("(", callStart);
  let depth = 0;
  for (let index = openParen; index < source.length; index += 1) {
    const char = source[index];
    if (char === "(") {
      depth += 1;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openParen + 1, index);
      }
    }
  }
  throw new Error(`Expected ${functionName} call to close`);
}

async function requireMergeRequestLifecycle(
  store: Pick<InMemoryStore, "getMergeRequestLifecycle">,
  projectId: number,
  mergeRequestIid: number,
): Promise<MergeRequestLifecycle> {
  const lifecycle = await store.getMergeRequestLifecycle(projectId, mergeRequestIid);
  if (!lifecycle) {
    throw new Error(`Expected merge request lifecycle ${projectId}!${mergeRequestIid}`);
  }
  return lifecycle;
}
