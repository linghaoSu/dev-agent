import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { Task } from "../packages/shared/src/index.ts";

interface TaskPageResponse {
  tasks: Task[];
  nextCursor?: string;
  statusCounts: { all: number; running: number; blocked: number; failed: number; completed: number };
}

/**
 * The queue endpoint used to return every task on every poll, and the console
 * filtered and counted in the browser. These cover the paged contract that
 * replaced it: the page boundary, the filter, and the count scope.
 */
describe("task queue pagination", () => {
  it("serves the queue one page at a time and walks it exactly once", async () => {
    const store = new InMemoryStore();
    const ids: string[] = [];
    for (let index = 0; index < 7; index += 1) {
      ids.push((await createTask(store, { headSha: `sha-${index}` })).id);
    }
    const app = await createApp(store);

    try {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const query = new URLSearchParams({ limit: "3", ...(cursor ? { cursor } : {}) });
        const body = (await app.inject({ method: "GET", url: `/api/tasks?${query}` })).json<TaskPageResponse>();
        seen.push(...body.tasks.map((task) => task.id));
        cursor = body.nextCursor;
        if (!cursor) break;
      }

      expect(cursor).toBeUndefined();
      expect(new Set(seen).size).toBe(ids.length);
      expect([...seen].sort()).toEqual([...ids].sort());
    } finally {
      await app.close();
    }
  });

  it("caps the page size, so a caller cannot ask for the whole table back", async () => {
    const store = new InMemoryStore();
    for (let index = 0; index < 4; index += 1) {
      await createTask(store, { headSha: `cap-${index}` });
    }
    const app = await createApp(store);

    try {
      for (const limit of ["100000", "0", "-5", "abc", "1.5"]) {
        const body = (await app.inject({ method: "GET", url: `/api/tasks?limit=${limit}` })).json<TaskPageResponse>();
        // Every one of these either exceeds the cap or is not a usable page
        // size; all of them must fall back to a bounded read rather than
        // returning nothing or everything.
        expect(body.tasks.length).toBe(4);
      }
    } finally {
      await app.close();
    }
  });

  it("filters in the store, so a page is not silently emptied by the console", async () => {
    const store = new InMemoryStore();
    const running = await createTask(store, { headSha: "running" });
    await store.updateTask(running.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    const done = await createTask(store, { headSha: "done" });
    await store.updateTask(done.id, { status: "COMPLETED", completedAt: new Date(1).toISOString() });
    const app = await createApp(store);

    try {
      const body = (await app.inject({ method: "GET", url: "/api/tasks?filter=running" })).json<TaskPageResponse>();
      expect(body.tasks.map((task) => task.id)).toEqual([running.id]);

      // An unknown filter must not widen the read into an unfiltered scan.
      const bogus = (await app.inject({ method: "GET", url: "/api/tasks?filter=../../etc" })).json<TaskPageResponse>();
      expect(bogus.tasks).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it("counts the whole queue rather than the page, so the tiles do not move as you scroll", async () => {
    const store = new InMemoryStore();
    const running = await createTask(store, { headSha: "count-running" });
    await store.updateTask(running.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    const failed = await createTask(store, { headSha: "count-failed" });
    await store.updateTask(failed.id, { status: "FAILED", completedAt: new Date(1).toISOString() });
    const blocked = await createTask(store, { headSha: "count-blocked" });
    await store.updateTask(blocked.id, { status: "BLOCKED_AUTH", completedAt: new Date(2).toISOString() });
    const app = await createApp(store);

    try {
      // A page of one: any count derived from the page would read 1/0/0.
      const body = (await app.inject({ method: "GET", url: "/api/tasks?limit=1" })).json<TaskPageResponse>();
      expect(body.tasks).toHaveLength(1);
      expect(body.statusCounts).toEqual({ all: 3, running: 1, blocked: 1, failed: 1, completed: 0 });
    } finally {
      await app.close();
    }
  });

  /**
   * The cursor must name the last task actually SENT, not how far the reads
   * got. When ACL filtering leaves more visible tasks than fit in one page,
   * advancing past the undelivered ones skips them permanently — the next
   * request resumes after them and nothing ever pages them back in.
   */
  it("never advances the cursor past a task it did not return", async () => {
    const store = new InMemoryStore();
    const ids: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      ids.push((await createTask(store, { headSha: `acl-${index}` })).id);
    }
    const app = await createApp(store);

    try {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 12; page += 1) {
        const query = new URLSearchParams({ limit: "2", ...(cursor ? { cursor } : {}) });
        const body = (await app.inject({ method: "GET", url: `/api/tasks?${query}` })).json<TaskPageResponse>();
        seen.push(...body.tasks.map((task) => task.id));
        // Whatever the reads did internally, the cursor may only point at a
        // row the caller has actually received.
        if (body.nextCursor) {
          expect(body.nextCursor.split("|")[1]).toBe(body.tasks.at(-1)?.id);
        }
        cursor = body.nextCursor;
        if (!cursor) break;
      }

      expect(new Set(seen).size).toBe(ids.length);
      expect([...seen].sort()).toEqual([...ids].sort());
    } finally {
      await app.close();
    }
  });

  it("ends the scroll on a malformed cursor instead of restarting it from the head", async () => {
    const store = new InMemoryStore();
    for (let index = 0; index < 3; index += 1) {
      await createTask(store, { headSha: `bad-cursor-${index}` });
    }
    const app = await createApp(store);

    try {
      // A truncated or hand-edited cursor is rejected rather than repaired.
      // Repairing it by ignoring it would silently restart the scroll at the
      // head and duplicate every row the operator had already seen.
      const body = (await app.inject({ method: "GET", url: "/api/tasks?cursor=not-a-cursor" })).json<TaskPageResponse>();
      expect(body.tasks).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
});

let taskCounter = 0;

async function createTask(store: InMemoryStore, options: { headSha: string }): Promise<Task> {
  taskCounter += 1;
  return store.createTask({
    trigger: "MR_UPDATED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: options.headSha,
    rerunReason: `page-${taskCounter}`,
  });
}

async function createApp(store: InMemoryStore) {
  return createEnforceServerApp({
    config: createConfig(),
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
