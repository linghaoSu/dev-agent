import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../apps/server/src/prisma-store.ts";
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

  it.each([
    ["docker", 2001, 2002],
    ["substrate", 3001, 3002],
  ] as const)("joins concurrent %s /review notes per project and commit while retaining each requester", async (backend, project, other) => {
    const store = new PrismaTaskStore(newClient());
    const queue = createQueue();
    const config = { ...createConfig(), webhookSecret: "test-token" };
    const app = await createEnforceServerApp({
      config, store, queue, runner: createRunner(), nativeReviewScope: () => backend === "substrate",
    });
    const post = async (projectId: number, headSha: string, noteId: number, gitlabUserId: number) => {
      const payload: GitLabWebhookPayload = {
        object_kind: "note", event_type: "note",
        project: { id: projectId, path_with_namespace: `fixture/project-${projectId}` },
        user: { id: gitlabUserId, username: `requester-${gitlabUserId}` },
        object_attributes: { id: noteId, note: "/review --agent codex" },
        merge_request: { iid: 45, state: "opened", source_branch: "feature", target_branch: "main", last_commit: { id: headSha } },
      };
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", headers: { "x-gitlab-token": config.webhookSecret }, payload });
      expect(response.statusCode).toBe(200);
      const { status, taskId, deduped = false } = response.json<{ status: string; taskId: string; deduped?: boolean }>();
      expect(status).toBe("queued");
      return { projectId, headSha, noteId, gitlabUserId, taskId, deduped };
    };
    try {
      const a = "a".repeat(40), b = "b".repeat(40);
      // Reuse the MR and note numbers across projects, then advance only the first project's head.
      const pairs = [
        await Promise.all([post(project, a, 741, 7), post(project, a, 742, 8)]),
        await Promise.all([post(other, a, 741, 9), post(other, a, 742, 10)]),
        await Promise.all([post(project, b, 743, 11), post(project, b, 744, 12)]),
      ];
      const tasks = (await store.listTasks()).filter(task => task.project.id === project || task.project.id === other);
      expect(tasks).toHaveLength(pairs.length);
      // A duplicate may re-offer a pending job under its original ID.
      expect(new Set(vi.mocked(queue.enqueue).mock.calls.map(([id]) => id))).toEqual(new Set(tasks.map(task => task.id)));
      for (const [first, second] of pairs) {
        const { projectId, headSha, taskId } = first;
        expect(second.taskId).toBe(taskId);
        expect(second.deduped).not.toBe(first.deduped);
        expect(tasks.find(task => task.id === taskId)).toMatchObject({
          project: { id: projectId }, headSha, status: "PENDING", generation: backend === "substrate" ? 1 : undefined,
          triggerActor: { gitlabUserId: (first.deduped ? second : first).gitlabUserId },
        });
        for (const { noteId, gitlabUserId, deduped } of [first, second]) {
          const trace = await app.inject({ method: "GET", url: `/api/projects/${projectId}/gitlab-notes/${noteId}` });
          expect(trace.json()).toMatchObject({
            tasks: [{ id: taskId, status: "PENDING" }],
            events: expect.arrayContaining([expect.objectContaining({ taskId, gitlabUserId, result: deduped ? "duplicate" : "queued" })]),
          });
        }
      }
    } finally {
      await app.close();
    }
  }, 60_000);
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
