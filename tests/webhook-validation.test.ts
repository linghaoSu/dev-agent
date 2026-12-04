import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { DEFAULT_FIX_INSTRUCTION, type GitLabWebhookPayload } from "../packages/shared/src/index.ts";

describe("GitLab webhook runtime validation", () => {
  it("accepts credential-like text in merge request metadata", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "merge_request",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: {
          iid: 45,
          title: "Reproduce with GITLAB_TOKEN=example-token",
          description: "The PR description mentions PRIVATE-TOKEN: example-token.",
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          last_commit: { id: "sha-1" },
        },
        changes: {
          assignees: { current: [{ username: "labmate" }] },
        },
      } satisfies GitLabWebhookPayload,
    });

    const body = response.json<{ status: string; taskId: string }>();
    const task = await store.getTask(body.taskId);
    expect(response.statusCode).toBe(200);
    expect(body.status).toBe("queued");
    expect(task?.mergeRequest?.title).toBe("Reproduce with GITLAB_TOKEN=example-token");
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);

    await app.close();
  });

  it("accepts credential-like text in issue title and description metadata", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 999 })),
    };
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "issue",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: {
          iid: 7,
          title: "Plan around glpat-example-token",
          description: "The issue description mentions GITLAB_TOKEN=example-token.",
          state: "opened",
          action: "update",
        },
        changes: {
          assignees: { current: [{ username: "labmate" }] },
        },
      } satisfies GitLabWebhookPayload,
    });

    const body = response.json<{ status: string; deduped: boolean }>();
    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      status: "handoff_posted",
      deduped: false,
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(await store.listTasks()).toEqual([]);
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith({
      projectId: 123,
      issueIid: 7,
      body: expect.not.stringContaining("glpat-example-token"),
    });
    expect(gitlabClient.createIssueNote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.not.stringContaining("GITLAB_TOKEN=example-token"),
      }),
    );

    await app.close();
  });

  it("rejects assigned merge request payloads missing project before enqueueing", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "merge_request",
        user: { username: "alice" },
        object_attributes: {
          iid: 45,
          title: "Add feature",
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          last_commit: { id: "sha-1" },
        },
        changes: {
          assignees: { current: [{ username: "labmate" }] },
        },
      } satisfies GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "missing project",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("rejects merge request payloads whose target project does not match the webhook project", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "merge_request",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: {
          iid: 45,
          title: "Add feature",
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          target_project_id: 999,
          target: {
            id: 999,
            path_with_namespace: "other/project",
          },
          source: {
            id: 123,
            path_with_namespace: "group/project",
          },
          last_commit: { id: "sha-1" },
        },
        changes: {
          assignees: { current: [{ username: "labmate" }] },
        },
      } satisfies GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "target project mismatch",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it.each([
    [
      "same id with different path",
      { id: 123, path_with_namespace: "renamed/project" },
      123,
    ],
    [
      "different id with same path",
      { id: 456, path_with_namespace: "group/project" },
      456,
    ],
  ] satisfies Array<[string, { id: number; path_with_namespace: string }, number]>)(
    "rejects merge request target project partial identity conflicts: %s",
    async (_caseName, target, targetProjectId) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = createRunner();
      const app = await createEnforceServerApp({
        config: createConfig(),
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: {
          object_kind: "merge_request",
          user: { username: "alice" },
          project: {
            id: 123,
            path_with_namespace: "group/project",
          },
          object_attributes: {
            iid: 45,
            title: "Add feature",
            state: "opened",
            action: "update",
            source_branch: "feature",
            target_branch: "main",
            source_project_id: 123,
            target_project_id: targetProjectId,
            source: {
              id: 123,
              path_with_namespace: "group/project",
            },
            target,
            last_commit: { id: "sha-1" },
          },
          changes: {
            assignees: { current: [{ username: "labmate" }] },
          },
        } satisfies GitLabWebhookPayload,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string; reason: string }>()).toMatchObject({
        error: "Invalid GitLab webhook payload",
        reason: "target project mismatch",
      });
      expect(await store.listTasks()).toEqual([]);
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
      expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

      await app.close();
    },
  );

  it("rejects merge request payloads whose source project object disagrees with source_project_id", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "merge_request",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: {
          iid: 45,
          title: "Add feature",
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          source_project_id: 999,
          target_project_id: 123,
          source: {
            id: 456,
            path_with_namespace: "fork/project",
          },
          target: {
            id: 123,
            path_with_namespace: "group/project",
          },
          last_commit: { id: "sha-1" },
        },
        changes: {
          assignees: { current: [{ username: "labmate" }] },
        },
      } satisfies GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "source project mismatch",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it.each([
    [
      "same id with different path",
      { id: 123, path_with_namespace: "renamed/project" },
      123,
    ],
    [
      "different id with same path",
      { id: 456, path_with_namespace: "group/project" },
      456,
    ],
  ] satisfies Array<[string, { id: number; path_with_namespace: string }, number]>)(
    "rejects merge request source project partial identity conflicts: %s",
    async (_caseName, source, sourceProjectId) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = createRunner();
      const app = await createEnforceServerApp({
        config: createConfig(),
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: {
          object_kind: "merge_request",
          user: { username: "alice" },
          project: {
            id: 123,
            path_with_namespace: "group/project",
          },
          object_attributes: {
            iid: 45,
            title: "Add feature",
            state: "opened",
            action: "update",
            source_branch: "feature",
            target_branch: "main",
            source_project_id: sourceProjectId,
            target_project_id: 123,
            source,
            target: {
              id: 123,
              path_with_namespace: "group/project",
            },
            last_commit: { id: "sha-1" },
          },
          changes: {
            assignees: { current: [{ username: "labmate" }] },
          },
        } satisfies GitLabWebhookPayload,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string; reason: string }>()).toMatchObject({
        error: "Invalid GitLab webhook payload",
        reason: "source project mismatch",
      });
      expect(await store.listTasks()).toEqual([]);
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
      expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

      await app.close();
    },
  );

  it("rejects slash commands missing merge request targets before creating tasks", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "note",
        event_type: "note",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: { note: "/review" },
      } satisfies GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "missing merge request",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("ignores the removed /status command on issue notes instead of rejecting them", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "note",
        event_type: "note",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        issue: { iid: 7 },
        object_attributes: { note: "/status", noteable_type: "Issue" },
      } satisfies GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ignored" });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();

    await app.close();
  });

  it.each(["/help", "/fix --help", "/plan approve --help", "/help session close"])(
    "rejects help command %s missing issue or merge request targets before handling",
    async (note) => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "note",
        event_type: "note",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: { note },
      } satisfies GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "missing help target",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

      await app.close();
    },
  );

  it("queues fork merge request slash commands when note hook project refs omit embedded ids", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: forkMergeRequestSlashPayload(),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body).toMatchObject({ status: "queued" });
    const tasks = await store.listTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.id).toBe(body.taskId);
    expect(tasks[0]?.mergeRequest?.sourceProject).toEqual({
      id: 456,
      pathWithNamespace: "fork/project",
      webUrl: "https://gitlab.example/fork/project",
      defaultBranch: "main",
    });
    expect(tasks[0]?.mergeRequest?.targetProject).toEqual({
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it.each([
    [
      "invalid embedded source id",
      {
        source: {
          id: "bad",
          path_with_namespace: "fork/project",
          web_url: "https://gitlab.example/fork/project",
          default_branch: "main",
        },
      },
      "invalid source project",
    ],
    [
      "invalid embedded target id",
      {
        target: {
          id: "bad",
          path_with_namespace: "group/project",
          web_url: "https://gitlab.example/group/project",
          default_branch: "main",
        },
      },
      "invalid target project",
    ],
    [
      "fork source path missing source_project_id",
      { source_project_id: undefined },
      "missing source project",
    ],
    [
      "conflicting target path missing target_project_id",
      {
        target_project_id: undefined,
        target: {
          path_with_namespace: "other/project",
          web_url: "https://gitlab.example/other/project",
          default_branch: "main",
        },
      },
      "target project mismatch",
    ],
    [
      "valid source plus invalid legacy source_project id",
      {
        source_project: {
          id: "bad",
          path_with_namespace: "fork/project",
        },
      },
      "invalid source project",
    ],
    [
      "valid source plus conflicting legacy source_project path",
      {
        source_project: {
          path_with_namespace: "other/fork",
        },
      },
      "source project mismatch",
    ],
    [
      "valid target plus invalid legacy target_project id",
      {
        target_project: {
          id: "bad",
          path_with_namespace: "group/project",
        },
      },
      "invalid target project",
    ],
    [
      "valid target plus conflicting legacy target_project path",
      {
        target_project: {
          path_with_namespace: "other/project",
        },
      },
      "target project mismatch",
    ],
    [
      "embedded source id missing path",
      {
        source: {
          id: 456,
        },
      },
      "invalid source project",
    ],
    [
      "embedded target id missing path",
      {
        target: {
          id: 123,
        },
      },
      "invalid target project",
    ],
    [
      "null modern source ref",
      { source: null },
      "invalid source project",
    ],
    [
      "null legacy source_project ref",
      { source_project: null },
      "invalid source project",
    ],
    [
      "null modern target ref",
      { target: null },
      "invalid target project",
    ],
    [
      "null legacy target_project ref",
      { target_project: null },
      "invalid target project",
    ],
  ])("rejects malformed fork merge request slash command project refs: %s", async (_caseName, mergeRequestPatch, reason) => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: forkMergeRequestSlashPayload(mergeRequestPatch as Record<string, unknown>),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason,
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("rejects malformed assignee shapes without throwing", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "merge_request",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: {
          iid: 45,
          title: "Add feature",
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          last_commit: { id: "sha-1" },
        },
        assignees: { username: "labmate" },
      } as unknown as GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "invalid assignees",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("rejects malformed assignee array entries without throwing", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "merge_request",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: {
          iid: 45,
          title: "Add feature",
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          last_commit: { id: "sha-1" },
        },
        assignees: [null],
      } as unknown as GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "invalid assignees",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("rejects malformed assignee change entries without throwing", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "merge_request",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: {
          iid: 45,
          title: "Add feature",
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          last_commit: { id: "sha-1" },
        },
        changes: {
          assignees: {
            current: [null],
            previous: [{ username: "labmate" }],
          },
        },
      } as unknown as GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "invalid assignees",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("rejects malformed tuple assignee change entries without throwing", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "merge_request",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: {
          iid: 45,
          title: "Add feature",
          state: "opened",
          action: "update",
          source_branch: "feature",
          target_branch: "main",
          last_commit: { id: "sha-1" },
        },
        changes: {
          assignees: [
            [{ username: "labmate" }],
            [null],
          ],
        },
      } as unknown as GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string; reason: string }>()).toMatchObject({
      error: "Invalid GitLab webhook payload",
      reason: "invalid assignees",
    });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it.each([
    ["top-level reviewer object", { reviewers: { username: "labmate" } }],
    ["top-level reviewer array entry", { reviewers: [null] }],
    ["reviewer change entry", {
      changes: {
        reviewers: {
          current: [null],
          previous: [{ username: "labmate" }],
        },
      },
    }],
    ["tuple reviewer change entry", {
      changes: {
        reviewers: [
          [{ username: "labmate" }],
          [null],
        ],
      },
    }],
  ] satisfies Array<[string, Record<string, unknown>]>)(
    "rejects malformed reviewer payloads without throwing: %s",
    async (_caseName, payloadPatch) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = createRunner();
      const app = await createEnforceServerApp({
        config: { ...createConfig(), mergeRequestReviewTrigger: "reviewer" },
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: validMergeRequestWebhookPayload(payloadPatch),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string; reason: string }>()).toMatchObject({
        error: "Invalid GitLab webhook payload",
        reason: "invalid reviewers",
      });
      expect(await store.listTasks()).toEqual([]);
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
      expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

      await app.close();
    },
  );

  it("ignores unknown slash commands without requiring a merge request target", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: {
        object_kind: "note",
        event_type: "note",
        user: { username: "alice" },
        project: {
          id: 123,
          path_with_namespace: "group/project",
        },
        object_attributes: { note: "/unknown" },
      } satisfies GitLabWebhookPayload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>()).toMatchObject({ status: "ignored" });
    expect(await store.listTasks()).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it("accepts bare fix slash commands before creating tasks", async () => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient: {
        getMergeRequest: vi.fn(async () => ({
          sha: "sha-1",
          source_branch: "feature",
          target_branch: "main",
        })),
        getProjectMemberAccessLevel: vi.fn(async () => 30),
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: validMergeRequestNotePayload("/fix"),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    expect(await store.getTask(body.taskId)).toMatchObject({
      trigger: "MR_FIX_PLAN",
      command: {
        kind: "fix",
        instruction: DEFAULT_FIX_INSTRUCTION,
      },
    });
    expect(queue.enqueue).toHaveBeenCalledWith(body.taskId);
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

    await app.close();
  });

  it.each([
    ["/fix", "MR_FIX_PLAN"],
    ["/batch\n- fix the first issue", "MR_FIX_PLAN"],
    ["/plan revise adjust the plan", "MR_FIX_PLAN_REVISED"],
  ] as const)("uses only the queued status note for %s", async (note, trigger) => {
    const store = new InMemoryStore();
    const queue = createQueue();
    const runner = createRunner();
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({
        sha: "sha-1",
        source_branch: "feature",
        target_branch: "main",
      })),
      getProjectMemberAccessLevel: vi.fn(async () => 30),
      createMergeRequestNote: vi.fn(async () => ({ id: 999 })),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "998"),
    };
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: runner as unknown as DockerAgentRunner,
      gitlabClient,
      statusReporter,
    });

    const response = await app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: validMergeRequestNotePayload(note),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; taskId: string }>();
    expect(body.status).toBe("queued");
    await vi.waitFor(() =>
      expect(statusReporter.reportQueued).toHaveBeenCalledWith(expect.objectContaining({ id: body.taskId, trigger }))
    );
    expect(gitlabClient.createMergeRequestNote).not.toHaveBeenCalled();

    await app.close();
  });

  it.each(["/review --agent bad"])(
    "rejects malformed supported slash command %s before creating tasks",
    async (note) => {
      const store = new InMemoryStore();
      const queue = createQueue();
      const runner = createRunner();
      const app = await createEnforceServerApp({
        config: createConfig(),
        store,
        queue,
        runner: runner as unknown as DockerAgentRunner,
      });

      const response = await app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: validMergeRequestNotePayload(note),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string; reason: string }>()).toMatchObject({
        error: "Invalid GitLab webhook payload",
        reason: "invalid slash command",
      });
      expect(await store.listTasks()).toEqual([]);
      expect(queue.enqueue).not.toHaveBeenCalled();
      expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
      expect(runner.stopPersistentContainer).not.toHaveBeenCalled();

      await app.close();
    },
  );
});

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): Pick<DockerAgentRunner, "ensurePersistentContainer" | "stopPersistentContainer"> {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    stopPersistentContainer: vi.fn(async () => undefined),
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

function validMergeRequestWebhookPayload(patch: Record<string, unknown> = {}): GitLabWebhookPayload {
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
      state: "opened",
      action: "update",
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: "sha-1" },
    },
    ...patch,
  } as unknown as GitLabWebhookPayload;
}

function forkMergeRequestSlashPayload(mergeRequestPatch: Record<string, unknown> = {}): GitLabWebhookPayload {
  return {
    object_kind: "note",
    event_type: "note",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
    },
    object_attributes: { note: "/review" },
    merge_request: {
      iid: 45,
      title: "Fork contribution",
      state: "opened",
      action: "update",
      source_branch: "fork-feature",
      target_branch: "main",
      source_project_id: 456,
      target_project_id: 123,
      source: {
        path_with_namespace: "fork/project",
        web_url: "https://gitlab.example/fork/project",
        default_branch: "main",
      },
      target: {
        path_with_namespace: "group/project",
        web_url: "https://gitlab.example/group/project",
        default_branch: "main",
      },
      ...mergeRequestPatch,
    },
  } as unknown as GitLabWebhookPayload;
}

function validMergeRequestNotePayload(note: string): GitLabWebhookPayload {
  return {
    object_kind: "note",
    event_type: "note",
    user: { id: 1, username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
    },
    object_attributes: { note },
    merge_request: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      action: "update",
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: "sha-1" },
    },
  };
}
