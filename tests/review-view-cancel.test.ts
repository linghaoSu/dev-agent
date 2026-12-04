import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { Task, TaskGroupRow } from "../packages/shared/src/index.ts";

/**
 * In the console a review-view task belongs to the review that produced it
 * but is its own task: it can be cancelled alone, and cancelling the review
 * does not take the view down with it. The task list nests it (and a
 * comparison task) under that review.
 */
describe("POST /api/tasks/:taskId/cancel on a review-view task", () => {
  it("cancels only the running view task and settles its row", async () => {
    const { store, review, viewTask, viewId } = await seedRunningReviewAndView();
    const lifecycleBefore = await store.getMergeRequestLifecycle(123, 45);
    const { app, runner } = await createApp(store);
    try {
      const response = await app.inject({ method: "POST", url: `/api/tasks/${viewTask.id}/cancel` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, cancelled: true, lifecycleClosed: false });

      expect((await store.getTask(viewTask.id))?.status).toBe("CANCELLED");
      expect(runner.cancelTask).toHaveBeenCalledWith(viewTask.id, expect.any(String));
      expect(runner.cancelTask).toHaveBeenCalledTimes(1);

      const view = await store.getReviewView(viewId);
      expect(view?.status).not.toBe("GENERATING");
      expect(view?.status).toBe("FAILED");
      expect(view?.statusReason).toContain("CANCELLED");

      // The review and the MR lifecycle are untouched.
      expect(await store.getTask(review.id)).toMatchObject({ status: "RUNNING" });
      const lifecycleAfter = await store.getMergeRequestLifecycle(123, 45);
      expect(lifecycleAfter).toMatchObject({
        status: "OPEN",
        generation: lifecycleBefore?.generation,
        activeTaskId: lifecycleBefore?.activeTaskId,
        pendingTaskId: lifecycleBefore?.pendingTaskId,
      });
      expect(lifecycleAfter?.activeTaskId).toBe(review.id);
    } finally {
      await app.close();
    }
  });

  it("cancels a waiting view task without a runner call", async () => {
    const { store, review, viewTask, viewId } = await seedRunningReviewAndView({ viewStatus: "PENDING" });
    const { app, runner } = await createApp(store);
    try {
      const response = await app.inject({ method: "POST", url: `/api/tasks/${viewTask.id}/cancel` });
      expect(response.json()).toMatchObject({ cancelled: true, lifecycleClosed: false });
      expect((await store.getTask(viewTask.id))?.status).toBe("CANCELLED");
      expect(runner.cancelTask).not.toHaveBeenCalled();
      expect((await store.getReviewView(viewId))?.status).toBe("FAILED");
      expect((await store.getTask(review.id))?.status).toBe("RUNNING");
    } finally {
      await app.close();
    }
  });

  it("cancelling the review is not blocked by its running view, and leaves the view running", async () => {
    const { store, review, viewTask, viewId } = await seedRunningReviewAndView();
    const { app, runner } = await createApp(store);
    try {
      const response = await app.inject({ method: "POST", url: `/api/tasks/${review.id}/cancel` });
      expect(response.json()).toMatchObject({ ok: true, cancelled: true });
      expect((await store.getTask(review.id))?.status).toBe("CANCELLED");
      expect(runner.cancelTask).toHaveBeenCalledWith(review.id, expect.any(String));
      expect(runner.cancelTask).not.toHaveBeenCalledWith(viewTask.id, expect.anything());

      expect((await store.getTask(viewTask.id))?.status).toBe("RUNNING");
      expect((await store.getReviewView(viewId))?.status).toBe("GENERATING");
    } finally {
      await app.close();
    }
  });

  it("ignores a cancel of a view task that already ended", async () => {
    const { store, viewTask } = await seedRunningReviewAndView({ viewStatus: "COMPLETED" });
    const { app, runner } = await createApp(store);
    try {
      const response = await app.inject({ method: "POST", url: `/api/tasks/${viewTask.id}/cancel` });
      expect(response.json()).toMatchObject({ cancelled: false, lifecycleClosed: false });
      expect((await store.getTask(viewTask.id))?.status).toBe("COMPLETED");
      expect(runner.cancelTask).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe("task group rows nest view tasks under their review", () => {
  it("lists the view and comparison tasks beneath the review with the rows' status and progress", async () => {
    const { store, review, viewTask, viewId } = await seedRunningReviewAndView();
    await store.updateReviewView(viewId, { progress: { phase: "units", groupsDone: 2, groupsTotal: 5 } });
    const compareTask = await store.createTask({
      ...taskInput(),
      trigger: "MR_REVIEW_VIEW_COMPARE",
      payload: { reviewViewCompare: { comparisonId: "cmp-missing", fromViewId: "older-view", toViewId: viewId } },
      rerunReason: "compare-1",
    });
    const { app } = await createApp(store);
    try {
      const body = (await app.inject({ method: "GET", url: "/api/task-groups/mr%3A123%3A45/tasks" })).json<{ tasks: ConsoleRow[] }>();
      expect(body.tasks.map((row) => row.task.id)).toEqual([review.id]);
      const row = body.tasks[0]!;
      expect(row.viewTasks?.map((child) => [child.task.id, child.kind])).toEqual([
        [compareTask.id, "compare"],
        [viewTask.id, "view"],
      ]);
      expect(row.viewTasks?.find((child) => child.kind === "view")).toMatchObject({
        viewId,
        status: "GENERATING",
        progress: { phase: "units", groupsDone: 2, groupsTotal: 5 },
      });
      expect(row.reviewView).toMatchObject({ viewId, viewTaskId: viewTask.id, status: "GENERATING" });
    } finally {
      await app.close();
    }
  });

  it("shows a matching view task as its own row when the filter hides its review", async () => {
    const { store, review, viewTask } = await seedRunningReviewAndView();
    await store.updateTask(review.id, { status: "COMPLETED" });
    const { app } = await createApp(store);
    try {
      const body = (await app.inject({ method: "GET", url: "/api/task-groups/mr%3A123%3A45/tasks?filter=running" })).json<{ tasks: ConsoleRow[] }>();
      expect(body.tasks.map((row) => row.task.id)).toEqual([viewTask.id]);
    } finally {
      await app.close();
    }
  });
});

interface ConsoleRow extends TaskGroupRow {
  viewTasks?: Array<{ task: Task; kind: string; viewId?: string; status: string; statusReason?: string; progress?: unknown }>;
}

async function seedRunningReviewAndView(options: { viewStatus?: Task["status"] } = {}) {
  const store = new InMemoryStore();
  const reserved = await store.reserveMergeRequestReviewTask({ ...taskInput(), headSha: "sha-a" });
  const reviewId = reserved.task!.id;
  const review = await store.updateTask(reviewId, { status: "RUNNING" });
  const { view } = await store.createReviewView({
    projectId: 123,
    mergeRequestIid: 45,
    generation: review.generation ?? 1,
    headSha: "sha-a",
    baseSha: "base",
    startSha: "start",
    reviewTaskId: review.id,
    status: "GENERATING",
  });
  await new Promise((resolve) => setTimeout(resolve, 2));
  const created = await store.createTask({
    ...taskInput(),
    trigger: "MR_REVIEW_VIEW",
    headSha: "sha-a",
    payload: { reviewView: { viewId: view.id, reviewTaskId: review.id, coldStart: false } },
    rerunReason: "view-1",
  });
  await store.updateReviewView(view.id, { viewTaskId: created.id });
  const viewTask = options.viewStatus === "PENDING" ? created : await store.updateTask(created.id, { status: options.viewStatus ?? "RUNNING" });
  await new Promise((resolve) => setTimeout(resolve, 2));
  return { store, review, viewTask, viewId: view.id };
}

function taskInput(): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project", webUrl: "https://gitlab.example/group/project", defaultBranch: "main" },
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
  };
}

async function createApp(store: InMemoryStore) {
  const runner = {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    stopPersistentContainer: vi.fn(async () => undefined),
    cancelTask: vi.fn(async () => undefined),
  };
  const app = await createEnforceServerApp({
    config: createConfig(),
    store,
    queue: {
      enqueue: vi.fn(async () => undefined),
      enqueueReportRetry: vi.fn(async () => undefined),
      start: vi.fn(),
      close: vi.fn(async () => undefined),
    } satisfies TaskQueueAdapter,
    runner: runner as unknown as DockerAgentRunner,
  });
  return { app, runner };
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    retention: {
      workspaceTtlDays: 30,
      terminalTaskTtlDays: 30,
      closedLifecycleTtlDays: 30,
      closedSessionTtlDays: 7,
      maxLogsPerTask: 1000,
      promptTextTtlDays: 7,
      sweepIntervalMs: 21_600_000,
      browserArtifactTtlDays: 30,
      browserVideoTtlDays: 7,
      workspaceDeletesPerSweep: 5,
      workspaceDeletePauseMs: 5_000,
    },
  } as AppConfig;
}
