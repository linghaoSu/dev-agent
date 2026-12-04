import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { cancelTaskIfActive, cancelMergeRequestReviewTask } from "../apps/server/src/http/task-enqueue.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { ProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import type { CredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { SessionManager } from "../apps/server/src/session.ts";

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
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

function plainTaskInput(): CreateTaskInput {
  return {
    trigger: "SESSION_ASK",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    agent: "codex",
    command: { kind: "ask", message: "status?" },
    payload: { object_kind: "note" },
  };
}

function reviewTaskInput(): CreateTaskInput {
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
    headSha: "sha-1",
  };
}

function tokenServiceStub(order?: string[]): { service: ProxyTaskTokenService; revoke: ReturnType<typeof vi.fn> } {
  const revoke = vi.fn(async () => {
    order?.push("revoke");
    return 1;
  });
  return { service: { issue: vi.fn(), resolve: vi.fn(), revoke } as unknown as ProxyTaskTokenService, revoke };
}

async function createApp(store: InMemoryStore, proxyTaskTokens: ProxyTaskTokenService, runner: DockerAgentRunner) {
  return createEnforceServerApp({
    config: createConfig(),
    store,
    queue: createQueue(),
    runner,
    proxyTaskTokens,
    sessions: { close: vi.fn(async () => undefined), setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
  });
}

// 这三条走真实的 POST /api/tasks/:taskId/cancel，而不是只测 helpers：
// 「helpers 内部接好了、真实入口忘了传 options」正是最容易假绿的漏法。
describe("POST /api/tasks/:taskId/cancel revokes the task's proxy tokens", () => {
  it("revokes for a plain task", async () => {
    const store = new InMemoryStore();
    const { service, revoke } = tokenServiceStub();
    const task = await store.createTask(plainTaskInput());
    const app = await createApp(store, service, {
      cancelTask: vi.fn(async () => undefined),
      stopPersistentContainer: vi.fn(async () => undefined),
    } as unknown as DockerAgentRunner);

    const response = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/cancel` });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ cancelled: boolean }>().cancelled).toBe(true);
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
    await app.close();
  });

  it("revokes for a fix-only merge request task", async () => {
    const store = new InMemoryStore();
    const { service, revoke } = tokenServiceStub();
    const task = await store.createTask({
      ...reviewTaskInput(),
      trigger: "MR_AUTO_FIX",
      payload: {
        autoFix: {
          source: { kind: "discussion", discussionId: "discussion-1", noteBody: "请处理这个边界情况。" },
        },
      },
    });
    const app = await createApp(store, service, {
      cancelTask: vi.fn(async () => undefined),
      stopPersistentContainer: vi.fn(async () => undefined),
    } as unknown as DockerAgentRunner);

    const response = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/cancel` });

    expect(response.statusCode).toBe(200);
    expect(revoke).toHaveBeenCalledWith({ taskId: task.id });
    await app.close();
  });

  it("revokes for a merge request review task, before the container is stopped", async () => {
    const store = new InMemoryStore();
    const order: string[] = [];
    const { service, revoke } = tokenServiceStub(order);
    const reserved = await store.reserveMergeRequestReviewTask(reviewTaskInput());
    const taskId = reserved.task?.id ?? "";
    await store.updateTask(taskId, { status: "RUNNING", startedAt: new Date(0).toISOString() });
    const app = await createApp(store, service, {
      cancelTask: vi.fn(async () => {
        order.push("cancelTask");
      }),
      stopPersistentContainer: vi.fn(async () => undefined),
    } as unknown as DockerAgentRunner);

    const response = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/cancel` });

    expect(response.statusCode).toBe(200);
    expect(revoke).toHaveBeenCalledWith({ taskId });
    expect(order).toEqual(["revoke", "cancelTask"]);
    await app.close();
  });
});

describe("cancel helpers revoke on every success branch", () => {
  it("revokes when a PENDING task is cancelled", async () => {
    const store = new InMemoryStore();
    const revokeProxyTaskTokens = vi.fn(async () => undefined);
    const task = await store.createTask(plainTaskInput());

    const cancelled = await cancelTaskIfActive(
      task.id,
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { revokeProxyTaskTokens },
    );

    expect(cancelled).toBe(true);
    expect(revokeProxyTaskTokens).toHaveBeenCalledWith(task.id);
  });

  it("revokes a RUNNING task before the runner is told to cancel", async () => {
    const store = new InMemoryStore();
    const order: string[] = [];
    const revokeProxyTaskTokens = vi.fn(async () => {
      order.push("revoke");
    });
    const task = await store.createTask(plainTaskInput());
    await store.updateTask(task.id, { status: "RUNNING" });
    const runner = {
      cancelTask: vi.fn(async () => {
        order.push("cancelTask");
      }),
    } as unknown as DockerAgentRunner;

    const cancelled = await cancelTaskIfActive(
      task.id,
      store,
      undefined,
      undefined,
      undefined,
      runner,
      undefined,
      { revokeProxyTaskTokens },
    );

    expect(cancelled).toBe(true);
    expect(order).toEqual(["revoke", "cancelTask"]);
  });

  it("does not revoke when nothing was cancelled", async () => {
    const store = new InMemoryStore();
    const revokeProxyTaskTokens = vi.fn(async () => undefined);
    const task = await store.createTask(plainTaskInput());
    await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date(0).toISOString() });

    const cancelled = await cancelTaskIfActive(
      task.id,
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { revokeProxyTaskTokens },
    );

    expect(cancelled).toBe(false);
    expect(revokeProxyTaskTokens).not.toHaveBeenCalled();
  });

  it("revokes in cancelMergeRequestReviewTask ahead of the runner", async () => {
    const store = new InMemoryStore();
    const order: string[] = [];
    const revokeProxyTaskTokens = vi.fn(async () => {
      order.push("revoke");
    });
    const reserved = await store.reserveMergeRequestReviewTask(reviewTaskInput());
    const task = await store.getTask(reserved.task?.id ?? "");
    const runner = {
      cancelTask: vi.fn(async () => {
        order.push("cancelTask");
      }),
    } as unknown as DockerAgentRunner;

    const cancelled = await cancelMergeRequestReviewTask(
      task!,
      store,
      createQueue(),
      undefined,
      runner,
      createConfig(),
      { revokeProxyTaskTokens },
    );

    expect(cancelled).toBe(true);
    expect(order).toEqual(["revoke", "cancelTask"]);
  });
});

// consolidation-plan-2026-11「1.6 的 MR 拆分」C4: the app's revocations go through the credential delivery it is
// handed (index.ts hands in the one the AX backend and the sessions got). With both injected, the cancel route must use
// the delivery, not the raw token service.
describe("the cancel route revokes through the injected credential delivery (1.6 C4)", () => {
  it("revokes by task through the delivery, never the raw token service", async () => {
    const store = new InMemoryStore();
    const { service, revoke: rawRevoke } = tokenServiceStub();
    const deliveryRevoke = vi.fn(async () => 1);
    const credentialDelivery = { method: "copilot", revoke: deliveryRevoke, resolve: vi.fn(), issue: vi.fn() } as unknown as CredentialDelivery;
    const task = await store.createTask(plainTaskInput());
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: { cancelTask: vi.fn(async () => undefined), stopPersistentContainer: vi.fn(async () => undefined) } as unknown as DockerAgentRunner,
      proxyTaskTokens: service,
      credentialDelivery,
      sessions: { close: vi.fn(async () => undefined), setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
    });

    const response = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/cancel` });

    expect(response.json<{ cancelled: boolean }>().cancelled).toBe(true);
    expect(deliveryRevoke).toHaveBeenCalledWith({ taskId: task.id });
    expect(rawRevoke).not.toHaveBeenCalled();
    await app.close();
  });
});
