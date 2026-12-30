import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { cancelTaskIfActive } from "../apps/server/src/http/task-enqueue.ts";
import { LIMITED_RUN_PREFIX } from "../apps/server/src/project-capacity.ts";
import { operationalStatusLabel } from "../apps/web/src/task-status.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { TaskStatusCounts } from "../apps/server/src/store.ts";
import type { Task, TaskGroupRow, TaskGroupSummary } from "../packages/shared/src/index.ts";

interface GroupPageResponse {
  groups: TaskGroupSummary[];
  nextCursor?: string;
  statusCounts: TaskStatusCounts;
}

interface GroupTasksResponse {
  group: TaskGroupSummary | null;
  tasks: TaskGroupRow[];
}

/**
 * The grouped queue endpoints (docs/design/task-list-grouping.md): a page of
 * whole groups, a group's rows with review-view tasks folded into their
 * reviews, and the deep-link lookup.
 */
describe("task group API", () => {
  it("keeps list and detail labels in sync while a cancelled run holds a project slot", async () => {
    const { store, seed: { fix } } = await seededStore();
    const owner = LIMITED_RUN_PREFIX + "fixture";
    await store.updateTask(fix.id, { startedAt: fix.createdAt, runOwner: owner, workerPhase: "EXECUTING",
      runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
    const app = await createApp(store);
    const read = async (url: string) => (await app.inject({ method: "GET", url })).json();
    const check = async (state: "held" | "released") => {
      const detail = await read("/api/tasks/" + fix.id);
      expect(detail.projectSlot.state).toBe(state);
      const page = await read("/api/task-groups");
      const rows = await read("/api/task-groups/mr%3A123%3A45/tasks");
      const located = await read("/api/task-groups/locate?task=" + fix.id);
      const flat = await read("/api/tasks");
      const label = operationalStatusLabel(detail.task, "zh-CN", detail.projectSlot);
      for (const item of [page.groups.find((g: TaskGroupSummary) => g.latestTask.id === fix.id).latestTask,
        rows.group.latestTask, rows.tasks[0].task, located.group.latestTask, flat.tasks.find((t: Task) => t.id === fix.id)]) {
        expect(item.id).toBe(fix.id);
        expect(item.payload).not.toHaveProperty("projectCapacityWait");
        expect(operationalStatusLabel(item)).toBe(label);
      }
    };
    try {
      expect(await cancelTaskIfActive(fix.id, store)).toBe(true);
      await check("held");
      await store.releaseProjectSlot(fix.id, owner, new Date());
      await check("released");
    } finally { await app.close(); }
  });

  it("checks live native cleanups once per group and marks only the outstanding run", async () => {
    const { store, seed: { fix, failedReview, review } } = await seededStore();
    const now = Date.now();
    for (const task of [fix, failedReview, review]) {
      await store.updateTask(task.id, { status: "CANCELLED", startedAt: task.createdAt, payload: {
        runnerSubstrateReview: true, projectCapacityWait: { taskId: task.id, workerSettledAt: now,
          stoppingUntil: task === review ? now : now + 60_000 },
      } });
    }
    const actors = vi.spyOn(store, "projectSlotActors").mockResolvedValue(new Map<string, Date | null>([
      [fix.id, null], [failedReview.id, new Date(now)],
    ]));
    const app = await createApp(store);
    try {
      const rows = (await app.inject({ method: "GET", url: "/api/task-groups/mr%3A123%3A45/tasks" })).json<GroupTasksResponse>();
      expect(actors).toHaveBeenCalledTimes(1);
      expect(actors).toHaveBeenCalledWith([fix.id, failedReview.id]);
      expect(rows.tasks.filter(row => row.task.projectSlotHeld).map(row => row.task.id)).toEqual([fix.id]);
    } finally { await app.close(); }
  });

  it("projects only the current run’s recording after it is available", async () => {
    const { store, seed } = await seededStore();
    const root = await mkdtemp(join(tmpdir(), "task-recording-"));
    const payload = { runnerSubstrateReview: true, substrateVisualVerification: "enabled",
      substrateVisualVerificationTrigger: "mrLabels", hasPlayableRecording: true };
    const first = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project: seed.review.project,
      mergeRequest: seed.review.mergeRequest, agent: "codex", headSha: "visual", payload });
    const app = await createApp(store, root);
    const tree = join(root, first.id);
    const session = join(tree, "sessions", "one");
    const video = join(session, "videos", "session.webm");
    const list = async (url: string) => (await app.inject({ method: "GET", url })).json();
    const group = async () => (await list("/api/task-groups?kind=mr")).groups[0].latestTask;
    const getLogs = vi.spyOn(store, "getLogs");
    try {
      const pending = await group();
      expect(pending.id).toBe(first.id);
      expect(pending).not.toHaveProperty("substrateVisualVerification");
      expect(pending).not.toHaveProperty("hasPlayableRecording");
      await store.updateTask(first.id, { status: "RUNNING" });
      expect(await group()).not.toHaveProperty("substrateVisualVerification");
      await mkdir(join(session, "videos"), { recursive: true });
      await writeFile(join(tree, "manifest.json"), JSON.stringify({ sessions: ["a", "b", "c", "d", "one"] }));
      await writeFile(join(session, "timeline.jsonl"), " ".repeat(40_000) + JSON.stringify({ operationId: "1", videoPath: "videos/session.webm" }));
      await writeFile(video, Buffer.concat([Buffer.from("1a45dfa3", "hex"), Buffer.alloc(60)]));
      expect(await group()).not.toHaveProperty("hasPlayableRecording");
      await store.updateTask(first.id, { status: "CANCELLED" });
      expect(await group()).toMatchObject({ id: first.id, hasPlayableRecording: true });
      const rows = (await list("/api/task-groups/mr%3A123%3A45/tasks")).tasks;
      expect(rows[0].task).toMatchObject({ id: first.id, hasPlayableRecording: true });
      expect(rows.find((row: TaskGroupRow) => row.task.id === seed.review.id).task).not.toHaveProperty("hasPlayableRecording");
      expect((await list("/api/tasks")).tasks[0].hasPlayableRecording).toBe(true);
      expect((await list("/api/task-groups/locate?task=" + first.id)).group.latestTask.hasPlayableRecording).toBe(true);
      expect(getLogs).not.toHaveBeenCalled();
      const clock = vi.spyOn(Date, "now");
      const now = Date.now();
      try {
        await rm(video);
        clock.mockReturnValue(now + 4_000);
        expect(await group()).not.toHaveProperty("hasPlayableRecording");
        await symlink(join(tree, "manifest.json"), video);
        clock.mockReturnValue(now + 8_000);
        expect(await group()).not.toHaveProperty("hasPlayableRecording");
        await rm(video);
        await writeFile(video, "");
        clock.mockReturnValue(now + 12_000);
        expect(await group()).not.toHaveProperty("hasPlayableRecording");
      } finally {
        clock.mockRestore();
      }
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("hides private question tasks from ordinary detail, logs and prompt previews", async () => {
    const { store, seed } = await seededStore();
    const app = await createApp(store);
    const id = seed.standalone.id;
    const publicGet = store.getTask.bind(store);
    const task = await publicGet(id);
    vi.spyOn(store, "getTask").mockImplementation(taskId => taskId === id
      ? Promise.resolve({ ...task!, privateReviewQuestion: true })
      : publicGet(taskId));
    try {
      for (const suffix of ["", "/logs", "/prompt-segments", "/prompt-blocks/0"]) {
        expect((await app.inject({ method: "GET", url: `/api/tasks/${id}${suffix}` })).statusCode).toBe(404);
      }
      expect((await app.inject({ method: "GET", url: `/api/task-groups/locate?task=${id}` })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("scopes grouped tasks, counts and deep links to the requested project", async () => {
    const { store, seed } = await seededStore();
    const other = await store.createTask({
      trigger: "MR_UPDATED_REVIEW", project: { id: 789, pathWithNamespace: "other/project" },
      mergeRequest: { iid: 45, title: "Unrelated", sourceBranch: "feature", targetBranch: "main" },
      agent: "codex", payload: {}, headSha: "unrelated-head",
    });
    await store.updateTask(other.id, { status: "RUNNING" });
    const app = await createApp(store);
    try {
      const page = (await app.inject({ method: "GET", url: "/api/task-groups?project=123&limit=1" }))
        .json<GroupPageResponse>();
      expect(page.groups.map((group) => group.key)).toEqual(["project:123:SKILL_COMMAND"]);
      expect(page.statusCounts).toMatchObject({ all: 5, running: 1, failed: 1 });
      expect(page.nextCursor).toBeDefined();
      const second = (await app.inject({ method: "GET",
        url: `/api/task-groups?project=123&limit=1&cursor=${encodeURIComponent(page.nextCursor!)}` }))
        .json<GroupPageResponse>();
      expect(second.groups.map((group) => group.key)).toEqual(["mr:123:45"]);
      const issues = (await app.inject({ method: "GET", url: "/api/task-groups?project=123&kind=issue&limit=1" }))
        .json<GroupPageResponse>();
      expect(issues.groups).toMatchObject([{ latestTask: { id: seed.plan.id }, taskCount: 1, expandable: false }]);
      expect(issues.statusCounts).toMatchObject({ all: 1, running: 0, failed: 0 });

      const empty = (await app.inject({ method: "GET", url: "/api/task-groups?project=456" }))
        .json<GroupPageResponse>();
      expect(empty).toMatchObject({ groups: [], statusCounts: { all: 0, running: 0, failed: 0 } });
      for (const [endpoint, querySeparator] of [
        ["/api/task-groups/mr%3A123%3A45/tasks", "?"],
        [`/api/task-groups/locate?task=${seed.review.id}`, "&"],
      ]) {
        expect((await app.inject({ method: "GET", url: `${endpoint}${querySeparator}project=123` })).statusCode).toBe(200);
        expect((await app.inject({ method: "GET", url: `${endpoint}${querySeparator}project=456` })).statusCode).toBe(404);
      }
    } finally {
      await app.close();
    }
  });

  it("pages whole groups and walks the queue exactly once", async () => {
    const { store, seed } = await seededStore();
    const app = await createApp(store);
    try {
      const seen: string[] = [];
      let cursor: string | undefined;
      let counted = 0;
      for (let page = 0; page < 10; page += 1) {
        const query = new URLSearchParams({ limit: "1", ...(cursor ? { cursor } : {}) });
        const body = (await app.inject({ method: "GET", url: `/api/task-groups?${query}` })).json<GroupPageResponse>();
        expect(body.groups.length).toBeLessThanOrEqual(1);
        seen.push(...body.groups.map((group) => group.key));
        counted += body.groups.reduce((sum, group) => sum + group.taskCount, 0);
        cursor = body.nextCursor;
        if (!cursor) break;
      }
      expect(seen.sort()).toEqual(["issue:123:7", "mr:123:45", "project:123:SKILL_COMMAND"].sort());
      // The view task is neither a row nor counted.
      expect(counted).toBe(5);
      const head = (await app.inject({ method: "GET", url: "/api/task-groups" })).json<GroupPageResponse>();
      expect(head.statusCounts.all).toBe(5);
      expect(head.groups.find((group) => group.key === "mr:123:45")).toMatchObject({
        kind: "mr",
        iid: 45,
        title: "Add feature",
        taskCount: 3,
        latestTask: { id: seed.fix.id },
      });
    } finally {
      await app.close();
    }
  });

  it("folds the review-view task into its review row with the view's status", async () => {
    const { store, seed } = await seededStore();
    const app = await createApp(store);
    try {
      const body = (await app.inject({ method: "GET", url: "/api/task-groups/mr%3A123%3A45/tasks" })).json<GroupTasksResponse>();
      expect(body.tasks.map((row) => row.task.id)).toEqual([seed.fix.id, seed.failedReview.id, seed.review.id]);
      expect(body.tasks.find((row) => row.task.id === seed.review.id)?.reviewView).toEqual({
        viewId: seed.viewId,
        status: "READY",
        viewTaskId: seed.viewTask.id,
        viewTaskStatus: "COMPLETED",
      });
      expect(body.tasks.find((row) => row.task.id === seed.failedReview.id)?.reviewView).toBeUndefined();
      expect(body.group).toMatchObject({ key: "mr:123:45", taskCount: 3 });
    } finally {
      await app.close();
    }
  });

  it("returns only the matching rows of a group under a filter", async () => {
    const { store, seed } = await seededStore();
    const app = await createApp(store);
    try {
      const body = (await app.inject({ method: "GET", url: "/api/task-groups/mr%3A123%3A45/tasks?filter=failed" })).json<GroupTasksResponse>();
      expect(body.tasks.map((row) => row.task.id)).toEqual([seed.failedReview.id]);
      expect(body.group).toMatchObject({ taskCount: 1, latestTask: { id: seed.failedReview.id } });

      const page = (await app.inject({ method: "GET", url: "/api/task-groups?filter=failed" })).json<GroupPageResponse>();
      expect(page.groups.map((group) => group.key)).toEqual(["mr:123:45"]);
      expect(page.statusCounts.failed).toBe(1);

      const empty = (await app.inject({ method: "GET", url: "/api/task-groups/issue%3A123%3A7/tasks?filter=failed" })).json<GroupTasksResponse>();
      expect(empty).toEqual({ group: null, tasks: [] });
    } finally {
      await app.close();
    }
  });

  it("locates a deep-linked task, resolving a view task to its review row", async () => {
    const { store, seed } = await seededStore();
    const app = await createApp(store);
    try {
      const view = (await app.inject({ method: "GET", url: `/api/task-groups/locate?task=${seed.viewTask.id}` })).json();
      expect(view).toMatchObject({ groupKey: "mr:123:45", rowTaskId: seed.review.id, group: { key: "mr:123:45" } });

      // Under a filter that hides the group the row is still named; the group is not.
      const filtered = (await app.inject({ method: "GET", url: `/api/task-groups/locate?task=${seed.plan.id}&filter=failed` })).json();
      expect(filtered).toEqual({ groupKey: "issue:123:7", rowTaskId: seed.plan.id, group: null });

      const standalone = (await app.inject({ method: "GET", url: `/api/task-groups/locate?task=${seed.standalone.id}` })).json();
      expect(standalone).toMatchObject({ groupKey: "project:123:SKILL_COMMAND", rowTaskId: seed.standalone.id });

      expect((await app.inject({ method: "GET", url: "/api/task-groups/locate?task=missing" })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/api/task-groups/locate" })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("rejects malformed group keys and hides unknown groups", async () => {
    const { store } = await seededStore();
    const app = await createApp(store);
    try {
      expect((await app.inject({ method: "GET", url: "/api/task-groups/nonsense/tasks" })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/api/task-groups/mr%3A999%3A1/tasks" })).statusCode).toBe(404);
      // A malformed cursor reads from the head instead of failing the poll.
      const body = (await app.inject({ method: "GET", url: "/api/task-groups?cursor=junk" })).json<GroupPageResponse>();
      expect(body.groups).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
});

describe("a review view still running after its review finished", () => {
  it("keeps its group under 运行中 and lists it there so it can be cancelled on its own", async () => {
    const store = new InMemoryStore();
    const base = {
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 46, title: "View only", sourceBranch: "feature", targetBranch: "main" },
      agent: "codex" as const,
      headSha: "sha-v",
    };
    const review = await store.createTask({ ...base, trigger: "MR_UPDATED_REVIEW", payload: {} });
    await store.updateTask(review.id, { status: "COMPLETED" });
    const { view } = await store.createReviewView({
      projectId: 123, mergeRequestIid: 46, generation: 1, headSha: "sha-v", baseSha: "b", startSha: "b", reviewTaskId: review.id, status: "GENERATING",
    });
    const viewTask = await store.createTask({
      ...base, trigger: "MR_REVIEW_VIEW", payload: { reviewView: { viewId: view.id, reviewTaskId: review.id, coldStart: false } },
    });
    await store.updateTask(viewTask.id, { status: "RUNNING" });
    await store.updateReviewView(view.id, { viewTaskId: viewTask.id });
    const app = await createApp(store);
    try {
      const running = (await app.inject({ method: "GET", url: "/api/task-groups?filter=running" })).json<GroupPageResponse>();
      expect(running.groups.map((group) => group.key)).toEqual(["mr:123:46"]);
      expect(running.statusCounts.running).toBe(1);
      const rows = (await app.inject({ method: "GET", url: "/api/task-groups/mr%3A123%3A46/tasks?filter=running" })).json<GroupTasksResponse>();
      expect(running.groups[0]).toMatchObject({ taskCount: 1, expandable: false });
      expect(rows.group).toMatchObject({ taskCount: 1, expandable: false });
      expect(rows.tasks.map((row) => row.task.id)).toEqual([viewTask.id]);
      // Under "all" the view stays folded into its review and is not counted.
      const all = (await app.inject({ method: "GET", url: "/api/task-groups" })).json<GroupPageResponse>();
      expect(all.groups.find((group) => group.key === "mr:123:46")).toMatchObject({ taskCount: 1, expandable: true });
      const located = (await app.inject({ method: "GET", url: `/api/task-groups/locate?task=${viewTask.id}` })).json();
      expect(located).toMatchObject({ group: { taskCount: 1, expandable: true }, rowTaskId: review.id });
      expect(all.statusCounts.all).toBe(1);
    } finally {
      await app.close();
    }
  });
});

async function seededStore() {
  const store = new InMemoryStore();
  let counter = 0;
  const create = async (patch: Partial<CreateTaskInput>, status: Task["status"]): Promise<Task> => {
    counter += 1;
    const task = await store.createTask({
      trigger: "MR_UPDATED_REVIEW",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 45, title: "Add feature", sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: {},
      headSha: `sha-${counter}`,
      rerunReason: `group-api-${counter}`,
      ...patch,
    });
    // Spaced creation times so "newest first" is unambiguous.
    await new Promise((resolve) => setTimeout(resolve, 2));
    return store.updateTask(task.id, { status });
  };
  const plan = await create({
    trigger: "ISSUE_ASSIGNED_PLAN",
    mergeRequest: undefined,
    issue: { iid: 7, title: "Plan rollout" },
  }, "COMPLETED");
  const review = await create({}, "COMPLETED");
  const { view } = await store.createReviewView({
    projectId: 123,
    mergeRequestIid: 45,
    generation: 1,
    headSha: review.headSha!,
    baseSha: "base",
    startSha: "start",
    reviewTaskId: review.id,
    status: "GENERATING",
  });
  await store.updateReviewView(view.id, { status: "READY" });
  const viewTask = await create({
    trigger: "MR_REVIEW_VIEW",
    headSha: review.headSha,
    payload: { reviewView: { viewId: view.id, reviewTaskId: review.id, coldStart: false } },
  }, "COMPLETED");
  const failedReview = await create({}, "FAILED");
  const fix = await create({ trigger: "SLASH_FIX" }, "RUNNING");
  const standalone = await create({ trigger: "SKILL_COMMAND", mergeRequest: undefined }, "COMPLETED");
  return { store, seed: { plan, review, viewId: view.id, viewTask, failedReview, fix, standalone } };
}

async function createApp(store: InMemoryStore, browserArtifactRoot?: string) {
  return createEnforceServerApp({
    config: { ...createConfig(), browserArtifactRoot },
    store,
    queue: {
      enqueue: vi.fn(async () => undefined),
      enqueueReportRetry: vi.fn(async () => undefined),
      start: vi.fn(),
      close: vi.fn(async () => undefined),
    } satisfies TaskQueueAdapter,
    runner: {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      stopPersistentContainer: vi.fn(async () => undefined),
    } as unknown as DockerAgentRunner,
  });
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
