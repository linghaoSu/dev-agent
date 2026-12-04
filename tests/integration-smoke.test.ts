import { describe, expect, it, vi } from "vitest";

import { createServerApp } from "../apps/server/src/app.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskQueue } from "../apps/server/src/task-queue.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import type { GitLabWebhookPayload, Task, TaskStatus } from "../packages/shared/src/index.ts";

describe("fake-boundary rollout smoke", () => {
  it("runs MR assignment, head update, and close through webhook, queue, worker, and reporter", async () => {
    const harness = await createSmokeHarness();
    try {
      const first = await harness.app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: assignedMergeRequestPayload("sha-1"),
      });

      expect(first.statusCode).toBe(200);
      const firstBody = first.json<{ status: string; taskId: string }>();
      expect(firstBody.status).toBe("queued");
      const firstTask = await waitForTaskStatus(harness.store, firstBody.taskId, "COMPLETED");
      await waitForCallCount(harness.reporter.reportSuccess, 1);
      expect(firstTask.trigger).toBe("MR_ASSIGNED_REVIEW");
      expect(firstTask.headSha).toBe("sha-1");
      expect(firstTask.workspacePath).toBe("/tmp/ci-agent/123-mr-45");
      expect(firstTask.containerId).toBe("ci-agent-mr-123-45");

      const update = await harness.app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: assignedMergeRequestPayload("sha-2"),
      });

      expect(update.statusCode).toBe(200);
      const updateBody = update.json<{ status: string; taskId: string }>();
      expect(updateBody.status).toBe("queued");
      const updateTask = await waitForTaskStatus(harness.store, updateBody.taskId, "COMPLETED");
      await waitForCallCount(harness.reporter.reportSuccess, 2);
      expect(updateTask.trigger).toBe("MR_UPDATED_REVIEW");
      expect(updateTask.headSha).toBe("sha-2");
      expect(harness.workspaceProvider.prepareMergeRequest).toHaveBeenCalledTimes(2);
      expect(harness.runner.ensurePersistentContainer).toHaveBeenCalledTimes(2);
      expect(harness.runner.executePromptInContainer).toHaveBeenCalledTimes(2);
      expect((await harness.store.getMergeRequestLifecycle(123, 45))?.status).toBe("OPEN");

      const close = await harness.app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: closedMergeRequestPayload(),
      });

      expect(close.statusCode).toBe(200);
      expect(close.json<{ status: string; mergeRequestIid: number }>()).toMatchObject({
        status: "lifecycle_closed",
        mergeRequestIid: 45,
      });
      expect(harness.runner.stopPersistentContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
      expect((await harness.store.getMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
    } finally {
      await harness.close();
    }
  });

  it("posts issue assignment handoff, then runs explicit issue plan through queue, worker policy, and reporter", async () => {
    const harness = await createSmokeHarness();
    try {
      const handoff = await harness.app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: assignedIssuePayload(),
      });

      expect(handoff.statusCode).toBe(200);
      expect(handoff.json<{ status: string; deduped: boolean }>()).toMatchObject({
        status: "handoff_posted",
        deduped: false,
      });
      expect(harness.gitlabClient.createIssueNote).toHaveBeenCalledWith({
        projectId: 123,
        issueIid: 7,
        body: expect.stringContaining("/plan revise"),
      });
      expect(await harness.store.listTasks()).toEqual([]);

      const response = await harness.app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: issuePlanNotePayload("/plan revise create a rollout plan"),
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; taskId: string }>();
      expect(body.status).toBe("queued");
      const task = await waitForTaskStatus(harness.store, body.taskId, "COMPLETED");
      await waitForCallCount(harness.reporter.reportSuccess, 1);

      expect(task.trigger).toBe("ISSUE_PLAN_REVISED");
      expect(task.workspacePath).toBe("/tmp/ci-agent/123-issue-7");
      expect(task.headSha).toBe("issue-sha");
      expect(harness.workspaceProvider.prepareIssue).toHaveBeenCalledWith(task.project, task.issue, task.id);
      expect(harness.workspaceProvider.isWorkspaceDirty).not.toHaveBeenCalled();
      expect(harness.workspaceProvider.discardIssueWorkspace).toHaveBeenCalledWith("/tmp/ci-agent/123-issue-7");
      expect(harness.runner.ensurePersistentContainer).not.toHaveBeenCalled();
      expect(harness.runner.executePrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          env: expect.objectContaining({
            GITLAB_FE_PR_TOKEN: "token",
            GITLAB_FE_PR_TOKEN_NAME: "labmate",
            GITLAB_TOKEN: "token",
            GITLAB_URL: "https://gitlab.example",
            GITLAB_HOST: "gitlab.example",
            GL_HOST: "gitlab.example",
            GLAB_NO_PROMPT: "true",
            // Enforce exposes only the resolved codex credential's directory.
            CODEX_HOME: "/run/secrets/codex-home",
          }),
          workspaceHostPath: "/tmp/ci-agent/123-issue-7",
        }),
        expect.any(Object),
      );
      const issueRunEnv = (vi.mocked(harness.runner.executePrompt).mock.calls[0]?.[0] as { env: Record<string, string> }).env;
      expect(issueRunEnv).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      expect(issueRunEnv).not.toHaveProperty("OPENCODE_CONFIG_DIR");
    } finally {
      await harness.close();
    }
  });
});

async function createSmokeHarness(): Promise<{
  app: Awaited<ReturnType<typeof createServerApp>>;
  close: () => Promise<void>;
  store: InMemoryStore;
  workspaceProvider: ReturnType<typeof createWorkspaceProvider>;
  runner: ReturnType<typeof createRunner>;
  reporter: ReturnType<typeof createReporter>;
  gitlabClient: ReturnType<typeof createGitLabClient>;
}> {
  const config = createConfig();
  const store = new InMemoryStore();
  const queue = createTaskQueue(undefined);
  const workspaceProvider = createWorkspaceProvider();
  const runner = createRunner();
  const reporter = createReporter();
  const gitlabClient = createGitLabClient();
  const worker = await createEnforceWorker(store, config, runner as unknown as DockerAgentRunner, reporter as unknown as GitLabReporter, {
    workspaceProvider,
    enqueueTask: (taskId: string) => queue.enqueue(taskId),
    enqueueReportRetry: (taskId: string, delayMs: number) => queue.enqueueReportRetry(taskId, delayMs),
  });
  queue.start({
    processTask: worker.processTask.bind(worker),
    processReportRetry: worker.processReportRetry.bind(worker),
  });
  // The worker above switched the shared config to enforce, so the app gets the gate too.
  const app = await createEnforceServerApp({
    config,
    store,
    queue,
    runner: runner as unknown as DockerAgentRunner,
    gitlabClient,
  });
  return {
    app,
    store,
    workspaceProvider,
    runner,
    reporter,
    gitlabClient,
    close: async () => {
      await app.close();
      await queue.close();
    },
  };
}

function createWorkspaceProvider() {
  const mergeRequestHeads = ["sha-1", "sha-2"];
  return {
    prepareMergeRequest: vi.fn(async () => ({
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: mergeRequestHeads.shift() ?? "sha-latest",
    })),
    prepareIssue: vi.fn(async () => ({
      workspacePath: "/tmp/ci-agent/123-issue-7",
      headSha: "issue-sha",
    })),
    isWorkspaceDirty: vi.fn(async () => false),
    discardIssueWorkspace: vi.fn(async () => undefined),
  };
}

function createRunner() {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    executePromptInContainer: vi.fn(async (_options: unknown, events: RunnerEvents) => {
      events.onStdout("MR review complete");
      return 0;
    }),
    executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
      events.onStdout("Issue plan complete");
      return 0;
    }),
    stopPersistentContainer: vi.fn(async () => undefined),
  };
}

function createReporter() {
  return {
    reportSuccess: vi.fn<GitLabReporter["reportSuccess"]>(async () => undefined),
    reportFailure: vi.fn<GitLabReporter["reportFailure"]>(async () => undefined),
  };
}

function createGitLabClient() {
  return {
    getMergeRequest: vi.fn(),
    createIssueNote: vi.fn(async () => ({ id: 999 })),
  };
}

async function waitForTaskStatus(store: InMemoryStore, taskId: string, status: TaskStatus): Promise<Task> {
  const deadline = Date.now() + 1_000;
  let lastTask: Task | undefined;
  while (Date.now() < deadline) {
    lastTask = await store.getTask(taskId);
    if (lastTask?.status === status) {
      return lastTask;
    }
    await delay(5);
  }
  throw new Error(`Timed out waiting for task ${taskId} to reach ${status}; last status: ${lastTask?.status}`);
}

async function waitForCallCount(mock: { mock: { calls: unknown[] } }, count: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (mock.mock.calls.length >= count) {
      return;
    }
    await delay(5);
  }
  throw new Error(`Timed out waiting for mock to be called ${count} time(s); got ${mock.mock.calls.length}`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assignedMergeRequestPayload(headSha: string): GitLabWebhookPayload {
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
      last_commit: { id: headSha },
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

function assignedIssuePayload(): GitLabWebhookPayload {
  return {
    object_kind: "issue",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      action: "update",
      url: "https://gitlab.example/group/project/-/issues/7",
    },
    changes: {
      assignees: { current: [{ username: "labmate" }] },
    },
  };
}

function issuePlanNotePayload(note: string): GitLabWebhookPayload {
  return {
    object_kind: "note",
    event_type: "note",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      id: 456,
      note,
    },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
      web_url: "https://gitlab.example/group/project/-/issues/7",
    },
  };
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
