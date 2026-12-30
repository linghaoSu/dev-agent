import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../apps/server/src/prisma-store.ts";
import { taskRequesterGitLabUserIds } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabWebhookPayload } from "../packages/shared/src/index.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase } from "./helpers/test-database.ts";

// Reproduces 2026-11-06 14:30:19 against real Postgres SSI: four merge
// requests of one project pushed at once, each webhook reserving its review
// in a Serializable transaction. Before the fix !166's reservation aborted
// with P2034 after three quick retries and the route answered 500 — a review
// GitLab never redelivered.
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describePrisma = testDatabaseUrl ? describe : describe.skip;
const prismaClientModule = "../apps/server/node_modules/@prisma/client/index.js";

type PrismaClientForTest = PrismaTaskStoreClient & { $disconnect(): Promise<void> };
type PrismaClientConstructorForTest = new (options: { datasources: { db: { url: string } } }) => PrismaClientForTest;

describePrisma("concurrent merge request webhooks on Postgres", () => {
  const clients: PrismaClientForTest[] = [];
  let databaseUrl = "";
  let PrismaClient: PrismaClientConstructorForTest;

  beforeAll(async () => {
    databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "webhook_concurrency");
    await resetPrismaDatabase(databaseUrl);
    ({ PrismaClient } = await import(prismaClientModule) as { PrismaClient: PrismaClientConstructorForTest });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.$disconnect()));
  });

  const newClient = () => {
    const client = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    clients.push(client);
    return client;
  };

  it("queues a review for every one of four MRs updated at once, with no 5xx", async () => {
    const store = new PrismaTaskStore(newClient());
    const queue = createQueue();
    const app = await createEnforceServerApp({ config: createConfig(), store, queue, runner: createRunner() });
    try {
      for (const round of [0, 1, 2]) {
        const iids = [163, 164, 165, 166].map((iid) => iid + round * 10);
        const responses = await Promise.all(iids.map((iid) => app.inject({
          method: "POST",
          url: "/gitlab/webhook",
          payload: assignedMergeRequestPayload(iid, `sha-${iid}`),
        })));

        expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 200]);
        expect(responses.map((response) => response.json<{ status: string }>().status))
          .toEqual(["queued", "queued", "queued", "queued"]);
      }
      const tasks = await store.listTasks();
      expect(tasks).toHaveLength(12);
      expect(await store.listWebhookInboxEntries()).toEqual([]);
    } finally {
      await app.close();
    }
  }, 60_000);

  // Two server processes share no in-process lock, so their reservations do
  // collide on Postgres's predicate locks; the retry policy must outlast that.
  it("reserves every MR when two processes reserve neighbouring MRs at once", async () => {
    const stores = [new PrismaTaskStore(newClient()), new PrismaTaskStore(newClient())];
    const iids = [263, 264, 265, 266, 267, 268, 269, 270];

    const results = await Promise.all(iids.map((iid, index) => stores[index % 2]!.reserveMergeRequestReviewTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 1001, pathWithNamespace: "fe/fe-agent", webUrl: "https://gitlab.example/fe/fe-agent", defaultBranch: "main" },
      mergeRequest: {
        iid,
        title: `MR ${iid}`,
        sourceBranch: `feature-${iid}`,
        targetBranch: "main",
        webUrl: `https://gitlab.example/fe/fe-agent/-/merge_requests/${iid}`,
      },
      agent: "codex",
      payload: { object_kind: "merge_request" },
      headSha: `sha-${iid}`,
    })));

    expect(results.map((result) => result.status)).toEqual(iids.map(() => "enqueue"));
    const reserved = (await stores[0]!.listTasks()).filter((task) => iids.includes(task.mergeRequest?.iid ?? -1));
    expect(reserved).toHaveLength(iids.length);
  }, 60_000);

  it.each(["docker", "substrate"])("commits verified %s requesters before the queue can read the review", async backend => {
    const store = new PrismaTaskStore(newClient()), reader = new PrismaTaskStore(newClient()), queue = createQueue();
    const config = { ...createConfig(), webhookSecret: "synthetic-secret" };
    const app = await createEnforceServerApp({ config, store, queue, runner: createRunner(), nativeReviewScope: () => backend === "substrate" });
    const projectId = backend === "docker" ? 4101 : 4102;
    const requesters = async (taskId: string) => taskRequesterGitLabUserIds((await reader.getTask(taskId))!,
      await reader.listAuditEvents({ projectId, taskId }));
    const beforeAudit: number[][] = [];
    const record = store.createAuditEvent.bind(store);
    vi.spyOn(store, "createAuditEvent").mockImplementation(async event => {
      if (event.action === "gitlab_note" && event.taskId && event.actor) {
        beforeAudit.push(await requesters(event.taskId));
        if (event.actor.gitlabUserId === 9) throw new Error("audit unavailable");
      }
      return record(event);
    });
    const atDispatch: (number | undefined)[][] = [];
    vi.mocked(queue.enqueue).mockImplementation(async taskId => {
      const events = await reader.listAuditEvents({ projectId, taskId, actions: ["gitlab_note"] });
      atDispatch.push(events.map(e => e.actor?.gitlabUserId).sort());
    });
    const post = async (id: number, head = "a") => {
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: { "x-gitlab-token": config.webhookSecret },
        payload: { object_kind: "note", event_type: "note", user: { id, username: "requester-" + id },
          project: { id: projectId, path_with_namespace: "fixture/review" },
          object_attributes: { id: (head === "a" ? 700 : 800) + id, note: "/review --agent codex" },
          merge_request: { iid: 45, state: "opened", source_branch: "feature", target_branch: "main", last_commit: { id: head.repeat(40) } } } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{ taskId: string; deduped?: boolean }>();
    };
    try {
      const { taskId } = await post(7);
      expect(await post(8)).toMatchObject({ taskId, deduped: true });
      expect(atDispatch).toEqual([[7], [7, 8]]);
      // PENDING recovery reuses the original queue key. RUNNING retries must not enqueue again.
      expect(vi.mocked(queue.enqueue).mock.calls.map(([id]) => id)).toEqual([taskId, taskId]);
      expect(beforeAudit).toEqual([[7], [7]]);
      await store.updateTask(taskId, { status: "RUNNING" });
      expect(await post(9)).toMatchObject({ taskId, deduped: true });
      expect(await post(9)).toMatchObject({ taskId, deduped: true });
      expect(await requesters(taskId)).toEqual([7, 8]);
      expect(atDispatch).toHaveLength(2);
      const other = await post(9, "b");
      expect(other.taskId).not.toBe(taskId);
      expect(await requesters(other.taskId)).toEqual([9]);
      expect(atDispatch).toHaveLength(3);
    } finally { await app.close(); }
  });
});

function assignedMergeRequestPayload(mergeRequestIid: number, headSha: string): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: 1001,
      path_with_namespace: "fe/fe-agent",
      web_url: "https://gitlab.example/fe/fe-agent",
      default_branch: "main",
    },
    object_attributes: {
      iid: mergeRequestIid,
      title: `MR ${mergeRequestIid}`,
      state: "opened",
      action: "update",
      source_branch: `feature-${mergeRequestIid}`,
      target_branch: "main",
      url: `https://gitlab.example/fe/fe-agent/-/merge_requests/${mergeRequestIid}`,
      last_commit: { id: headSha },
    },
    changes: {
      assignees: { current: [{ username: "labmate" }] },
      last_commit: { current: { id: headSha } },
    },
  };
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): DockerAgentRunner {
  return {
    ensurePersistentContainer: vi.fn(async () => "container"),
    stopPersistentContainer: vi.fn(async () => undefined),
  } as unknown as DockerAgentRunner;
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
