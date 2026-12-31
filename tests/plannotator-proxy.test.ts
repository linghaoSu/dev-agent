import { isPlannotatorAssetPath, rewritePlannotatorAssets } from "../apps/server/src/plannotator-assets.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { GitLabUserAuth } from "../apps/server/src/http/gitlab-user-auth.ts";
import type { LocalPlannotatorProxy } from "../apps/server/src/local-plannotator.ts";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import type { NativePlanActors, NativePlanHandle } from "../apps/server/src/runtime/substrate/plannotator-runtime.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

it("rejects native Plannotator configuration without GitLab user OAuth", async () => {
  const actors = { project: { id: 123, pathWithNamespace: "group/project" },
    ensure: vi.fn(), get: vi.fn(), close: vi.fn() } satisfies NativePlanActors;
  await expect(createEnforceServerApp({
    config: createConfig(), store: new InMemoryStore(), queue: createQueue(),
    runner: {} as DockerAgentRunner, planActors: actors,
  })).rejects.toThrow("Native Plannotator requires GitLab user OAuth");
  expect(actors.ensure).not.toHaveBeenCalled();
});

describe("local Plannotator proxy", () => {
  let localServer: Server | undefined;

  afterEach(async () => {
    if (!localServer) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      localServer?.close((error) => error ? reject(error) : resolve());
    });
    localServer = undefined;
  });

  it.each(["issue", "merge_request"] as const)("archives a pending %s plan without feedback or queued work", async (type) => {
    const store = new InMemoryStore();
    const queue = { ...createQueue(), enqueue: vi.fn(async () => undefined) };
    const task = await store.createTask(type === "issue"
      ? {
          trigger: "ISSUE_ASSIGNED_PLAN",
          project: { id: 123, pathWithNamespace: "group/project" },
          issue: { iid: 7, title: "Plan rollout", state: "opened" },
          agent: "codex",
          payload: { object_kind: "issue" },
        }
      : {
          trigger: "MR_FIX_PLAN",
          project: { id: 123, pathWithNamespace: "group/project" },
          mergeRequest: {
            iid: 45,
            title: "Plan rollout",
            sourceBranch: "feature",
            targetBranch: "main",
          },
          headSha: "head-sha",
          generation: 1,
          agent: "codex",
          payload: { object_kind: "merge_request" },
        });
    const artifact = type === "issue"
      ? await store.createIssuePlanArtifact({
          id: "issue-plan-to-archive",
          taskId: task.id,
          projectId: 123,
          issueIid: 7,
          planHash: "plan-sha",
          sourcePath: "/tmp/plan.md",
          sourceTokenHash: "source-token",
          publicSourceUrl: "https://ci-agent.example/web/plans/issue-plan-to-archive/source.md?token=token",
          plannotatorUrl: "https://ci-agent.example/web/plannotator/issue-plan-to-archive/",
        })
      : await store.createMergeRequestPlanArtifact({
          id: "mr-plan-to-archive",
          taskId: task.id,
          projectId: 123,
          mergeRequestIid: 45,
          headSha: "head-sha",
          generation: 1,
          sourceBranch: "feature",
          targetBranch: "main",
          planHash: "plan-sha",
          sourcePath: "/tmp/plan.md",
          sourceTokenHash: "source-token",
          publicSourceUrl: "https://ci-agent.example/web/plans/mr-plan-to-archive/source.md?token=token",
          plannotatorUrl: "https://ci-agent.example/web/plannotator/mr-plan-to-archive/",
        });
    const stop = vi.fn();
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {} as DockerAgentRunner,
      plannotatorProxy: { stop } as unknown as LocalPlannotatorProxy,
    });

    try {
      const response = await app.inject({ method: "POST", url: `/api/approvals/${artifact.id}/archive` });

      expect(response.statusCode).toBe(204);
      expect(stop).toHaveBeenCalledWith(artifact.id);
      expect(queue.enqueue).not.toHaveBeenCalled();
      await expect(type === "issue"
        ? store.getIssuePlanArtifact(artifact.id)
        : store.getMergeRequestPlanArtifact(artifact.id)).resolves.toMatchObject({ approvalStatus: "SUPERSEDED" });
      await expect(type === "issue"
        ? store.listIssuePlanActions(123, 7)
        : store.listMergeRequestPlanActions(123, 45)).resolves.toEqual([]);
      await expect(store.listAuditEvents({ projectId: 123 })).resolves.toContainEqual(expect.objectContaining({
        action: "plan_archive",
        result: "archived",
        artifactId: artifact.id,
      }));

      const duplicate = await app.inject({ method: "POST", url: `/api/approvals/${artifact.id}/archive` });
      expect(duplicate.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });

  it("requires Developer access to archive a pending plan", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const artifact = await store.createIssuePlanArtifact({
      id: "permission-plan",
      taskId: task.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/plan.md",
      sourceTokenHash: "source-token",
      publicSourceUrl: "https://ci-agent.example/web/plans/permission-plan/source.md?token=token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/permission-plan/",
    });
    const user = {
      id: 42,
      username: "reporter",
      scopes: ["api", "write_repository"],
      accessToken: "token",
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const userAuth = {
      enabled: true,
      authenticate: vi.fn(async () => user),
      authenticateUserId: vi.fn(async () => user),
      hasProjectAccess: vi.fn(async () => false),
    } as unknown as GitLabUserAuth;
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue: createQueue(),
      runner: {} as DockerAgentRunner,
      userAuth,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/api/approvals/${artifact.id}/archive`,
        headers: { origin: "https://ci-agent.example" },
      });

      expect(response.statusCode).toBe(404);
      expect(userAuth.hasProjectAccess).toHaveBeenCalledWith(user, 123, 30);
      await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({ approvalStatus: "PENDING" });
    } finally {
      await app.close();
    }
  });

  it("proxies a local Plannotator page and rewrites absolute API calls", async () => {
    localServer = createServer((request, response) => {
      if (request.url === "/" || request.url === "/index.html") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end([
          "<!doctype html>",
          "<html><head></head><body>",
          "<script>fetch('/api/plan')</script>",
          "</body></html>",
        ].join(""));
        return;
      }
      if (request.url === "/api/plan") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(404).end();
    });
    const port = await listen(localServer);
    const artifactId = "artifact-1";
    const app = await createEnforceServerApp({
      config: createConfig(),
      store: new InMemoryStore(),
      queue: createQueue(),
      runner: {} as DockerAgentRunner,
      plannotatorProxy: {
        getSession: () => ({
          artifactId,
          localBaseUrl: `http://127.0.0.1:${port}`,
          proxyUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
          port,
        }),
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const page = await app.inject({ method: "GET", url: `/web/plannotator/${artifactId}` });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain(`const prefix = "/web/plannotator/${artifactId}"`);
      expect(page.body).toContain("window.fetch");

      const api = await app.inject({ method: "GET", url: `/web/plannotator/${artifactId}/api/plan` });
      expect(api.statusCode).toBe(200);
      expect(api.json()).toEqual({ ok: true });
    } finally {
      await app.close();
    }
  });

  it.each([
    ["/api/deny", { feedback: "revise from native Plannotator" }],
    ["/api/feedback", {
      feedback: "revise from native Plannotator annotations",
      annotations: [{ id: "annotation-1" }],
      codeAnnotations: [],
    }],
  ])("syncs native Plannotator %s submissions back to the issue plan flow", async (endpoint, payload) => {
    let forwardedBody = "";
    localServer = createServer((request, response) => {
      if (request.url === endpoint && request.method === "POST") {
        if (request.headers.origin !== `http://${request.headers.host}`) {
          response.writeHead(403).end();
          return;
        }
        request.on("data", (chunk) => {
          forwardedBody += String(chunk);
        });
        request.on("end", () => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      response.writeHead(404).end();
    });
    const port = await listen(localServer);
    const artifactId = `artifact-native-${endpoint.split("/").at(-1)}`;
    const store = new InMemoryStore();
    const queue = {
      ...createQueue(),
      enqueue: vi.fn(async () => undefined),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "revision-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 779 })),
    };
    const task = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
      statusNoteId: "source-note",
    });
    await store.createIssuePlanArtifact({
      id: artifactId,
      taskId: task.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/missing-plan.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-native-feedback/source.md?token=raw-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/artifact-native-feedback/",
      plannotatorJson: { mode: "local-proxy" },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {} as DockerAgentRunner,
      gitlabClient,
      statusReporter,
      plannotatorProxy: {
        getSession: () => ({
          artifactId,
          localBaseUrl: `http://127.0.0.1:${port}`,
          proxyUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
          port,
        }),
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plannotator/${artifactId}${endpoint}`,
        headers: { origin: "https://ci-agent.example" },
        payload,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      expect(JSON.parse(forwardedBody)).toEqual(payload);
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      const actions = await store.listIssuePlanActions(123, 7);
      expect(actions).toEqual([
        expect.objectContaining({
          artifactId,
          action: "revise",
          source: "archive",
          feedback: expect.stringContaining(payload.feedback),
          gitlabNoteId: `archive:${artifactId}:revise`,
          resultStatus: "queued",
        }),
      ]);
      expect(queue.enqueue).toHaveBeenCalledWith(actions[0]?.resultTaskId);
      await expect(store.getTask(actions[0]?.resultTaskId ?? "")).resolves.toMatchObject({
        trigger: "ISSUE_PLAN_REVISED",
        command: { kind: "plan", action: "revise", feedback: expect.stringContaining(payload.feedback) },
        statusNoteId: "source-note",
      });
      await expect(store.getTask(task.id)).resolves.toMatchObject({ statusNoteId: "source-note" });
      expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("syncs native Plannotator deny submissions back to the merge request plan flow", async () => {
    let forwardedBody = "";
    localServer = createServer((request, response) => {
      if (request.url === "/api/deny" && request.method === "POST") {
        request.on("data", (chunk) => {
          forwardedBody += String(chunk);
        });
        request.on("end", () => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      response.writeHead(404).end();
    });
    const port = await listen(localServer);
    const artifactId = "mr-artifact-native-deny";
    const payload = {
      feedback: "revise from MR Plannotator",
      annotations: [{ id: "annotation-1" }],
      codeAnnotations: [{ id: "code-annotation-1" }],
    };
    const store = new InMemoryStore();
    const queue = {
      ...createQueue(),
      enqueue: vi.fn(async () => undefined),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "mr-revision-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(async () => ({ sha: "sha-plan" })),
      createMergeRequestNote: vi.fn(async () => ({ id: 882 })),
    };
    const task = await store.createTask({
      trigger: "MR_FIX_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: {
        iid: 45,
        title: "Fix MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      agent: "codex",
      payload: { object_kind: "note" },
      headSha: "sha-plan",
      generation: 1,
      statusNoteId: "mr-source-note",
    });
    await store.createMergeRequestPlanArtifact({
      id: artifactId,
      taskId: task.id,
      projectId: 123,
      mergeRequestIid: 45,
      headSha: "sha-plan",
      generation: 1,
      sourceBranch: "feature",
      targetBranch: "main",
      planHash: "mr-plan-sha",
      sourcePath: "/tmp/missing-mr-plan.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/mr-artifact-native-deny/source.md?token=raw-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/mr-artifact-native-deny/",
      plannotatorJson: { mode: "local-proxy" },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {} as DockerAgentRunner,
      gitlabClient,
      statusReporter,
      plannotatorProxy: {
        getSession: () => ({
          artifactId,
          localBaseUrl: `http://127.0.0.1:${port}`,
          proxyUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
          port,
        }),
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plannotator/${artifactId}/api/deny`,
        payload,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      expect(JSON.parse(forwardedBody)).toEqual(payload);
      expect(gitlabClient.createMergeRequestNote).not.toHaveBeenCalled();
      const actions = await store.listMergeRequestPlanActions(123, 45);
      expect(actions).toEqual([
        expect.objectContaining({
          artifactId,
          action: "revise",
          source: "archive",
          feedback: expect.stringContaining("revise from MR Plannotator"),
          gitlabNoteId: `archive:${artifactId}:revise`,
          resultStatus: "queued",
        }),
      ]);
      expect(queue.enqueue).toHaveBeenCalledWith(actions[0]?.resultTaskId);
      await expect(store.getTask(actions[0]?.resultTaskId ?? "")).resolves.toMatchObject({
        trigger: "MR_FIX_PLAN_REVISED",
        command: {
          kind: "plan",
          action: "revise",
          feedback: expect.stringContaining("Plannotator annotations: 1 annotation, 1 code annotation."),
        },
        statusNoteId: "mr-source-note",
      });
      await expect(store.getTask(task.id)).resolves.toMatchObject({ statusNoteId: "mr-source-note" });
      expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
      expect(statusReporter.reportQueued).toHaveBeenCalledWith(expect.objectContaining({ statusNoteId: "mr-source-note" }));
    } finally {
      await app.close();
    }
  });

  it.each(["/api/deny", "/api/feedback"])(
    "passes through native Plannotator %s submissions without feedback",
    async (endpoint) => {
      let forwardedCount = 0;
      let forwardedBody = "";
      const payload = { annotations: [{ id: "annotation-without-feedback" }] };
      localServer = createServer((request, response) => {
        if (request.url === endpoint && request.method === "POST") {
          forwardedCount += 1;
          request.on("data", (chunk) => {
            forwardedBody += String(chunk);
          });
          request.on("end", () => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true }));
          });
          return;
        }
        response.writeHead(404).end();
      });
      const port = await listen(localServer);
      const artifactId = `mr-artifact-empty-${endpoint.split("/").at(-1)}`;
      const store = new InMemoryStore();
      const queue = {
        ...createQueue(),
        enqueue: vi.fn(async () => undefined),
      };
      const gitlabClient = {
        getMergeRequest: vi.fn(async () => ({ sha: "sha-plan" })),
        createMergeRequestNote: vi.fn(async () => ({ id: 883 })),
      };
      const task = await store.createTask({
        trigger: "MR_FIX_PLAN",
        project: { id: 123, pathWithNamespace: "group/project" },
        mergeRequest: {
          iid: 45,
          title: "Fix MR",
          sourceBranch: "feature",
          targetBranch: "main",
        },
        agent: "codex",
        payload: { object_kind: "note" },
        headSha: "sha-plan",
        generation: 1,
      });
      await store.createMergeRequestPlanArtifact({
        id: artifactId,
        taskId: task.id,
        projectId: 123,
        mergeRequestIid: 45,
        headSha: "sha-plan",
        generation: 1,
        sourceBranch: "feature",
        targetBranch: "main",
        planHash: "mr-plan-sha",
        sourcePath: "/tmp/missing-mr-plan.md",
        sourceTokenHash: "source-token-hash",
        publicSourceUrl: `https://ci-agent.example/web/plans/${artifactId}/source.md?token=raw-token`,
        plannotatorUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
        plannotatorJson: { mode: "local-proxy" },
      });
      const app = await createEnforceServerApp({
        config: createConfig(),
        store,
        queue,
        runner: {} as DockerAgentRunner,
        gitlabClient,
        plannotatorProxy: {
          getSession: () => ({
            artifactId,
            localBaseUrl: `http://127.0.0.1:${port}`,
            proxyUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
            port,
          }),
        } as unknown as LocalPlannotatorProxy,
      });

      try {
        const response = await app.inject({
          method: "POST",
          url: `/web/plannotator/${artifactId}${endpoint}`,
          payload,
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true });
        expect(forwardedCount).toBe(1);
        expect(JSON.parse(forwardedBody)).toEqual(payload);
        expect(gitlabClient.createMergeRequestNote).not.toHaveBeenCalled();
        expect(queue.enqueue).not.toHaveBeenCalled();
        await expect(store.listMergeRequestPlanActions(123, 45)).resolves.toEqual([]);
      } finally {
        await app.close();
      }
    },
  );

  it("syncs native Plannotator approvals back to the issue plan flow", async () => {
    localServer = createServer((request, response) => {
      if (request.url === "/api/approve" && request.method === "POST") {
        if (request.headers.origin !== `http://${request.headers.host}`) {
          response.writeHead(403).end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(404).end();
    });
    const port = await listen(localServer);
    const artifactId = "artifact-native-approval";
    const store = new InMemoryStore();
    const queue = {
      ...createQueue(),
      enqueue: vi.fn(async () => undefined),
    };
    const statusReporter = {
      reportQueued: vi.fn(async () => "implementation-note"),
    };
    const gitlabClient = {
      getMergeRequest: vi.fn(),
      createIssueNote: vi.fn(async () => ({ id: 780 })),
    };
    const task = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
      statusNoteId: "source-note",
    });
    await store.createIssuePlanArtifact({
      id: artifactId,
      taskId: task.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/missing-plan.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-native-approval/source.md?token=raw-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/artifact-native-approval/",
      plannotatorJson: { mode: "local-proxy" },
    });
    const app = await createEnforceServerApp({
      config: createConfig(),
      store,
      queue,
      runner: {} as DockerAgentRunner,
      gitlabClient,
      statusReporter,
      plannotatorProxy: {
        getSession: () => ({
          artifactId,
          localBaseUrl: `http://127.0.0.1:${port}`,
          proxyUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
          port,
        }),
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `/web/plannotator/${artifactId}/api/approve`,
        headers: { origin: "https://ci-agent.example" },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      expect(gitlabClient.createIssueNote).not.toHaveBeenCalled();
      const actions = await store.listIssuePlanActions(123, 7);
      expect(actions).toEqual([
        expect.objectContaining({
          artifactId,
          action: "approve",
          source: "archive",
          gitlabNoteId: `archive:${artifactId}:approve`,
          resultStatus: "queued",
        }),
      ]);
      await expect(store.getIssuePlanArtifact(artifactId)).resolves.toMatchObject({
        approvalStatus: "APPROVED",
        approvedByUsername: "archive",
      });
      const implementation = await store.getTask(actions[0]?.resultTaskId ?? "");
      expect(implementation).toMatchObject({
        trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        command: { kind: "plan", action: "approve" },
        approvalActor: { username: "archive" },
        payload: { approvedPlan: { artifactId, approvalNoteId: `archive:${artifactId}:approve` } },
        statusNoteId: "source-note",
      });
      expect(implementation?.approvalActor?.gitlabUserId).toBeUndefined();
      await expect(store.getTask(task.id)).resolves.toMatchObject({ statusNoteId: "source-note" });
      expect(statusReporter.reportQueued).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("keeps proxied requests on the local Plannotator origin and strips CI Agent credentials", async () => {
    const decoyRequests: string[] = [];
    const decoy = createServer((request, response) => {
      decoyRequests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "text/plain" }).end("decoy");
    });
    const decoyPort = await listen(decoy);
    const localRequests: Array<{ url: string; headers: Record<string, unknown> }> = [];
    localServer = createServer((request, response) => {
      localRequests.push({ url: request.url ?? "", headers: request.headers });
      if (request.url === "/api/plan") {
        response.writeHead(200, { "content-type": "application/json", "set-cookie": "plannotator=1" });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(404).end();
    });
    const port = await listen(localServer);
    const artifactId = "artifact-ssrf";
    const app = await createEnforceServerApp({
      config: createConfig(),
      store: new InMemoryStore(),
      queue: createQueue(),
      runner: {} as DockerAgentRunner,
      plannotatorProxy: {
        getSession: () => ({
          artifactId,
          localBaseUrl: `http://127.0.0.1:${port}`,
          proxyUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
          port,
        }),
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      for (const suffix of [`//127.0.0.1:${decoyPort}/steal`, `///127.0.0.1:${decoyPort}/steal`, `/%5C127.0.0.1:${decoyPort}/steal`]) {
        const response = await app.inject({
          method: "GET",
          url: `/web/plannotator/${artifactId}${suffix}`,
          headers: { cookie: "ci_agent_session=secret" },
        });
        expect(response.body).not.toBe("decoy");
      }
      expect(decoyRequests).toEqual([]);

      const api = await app.inject({
        method: "GET",
        url: `/web/plannotator/${artifactId}/api/plan`,
        headers: { cookie: "ci_agent_session=secret", authorization: "Bearer secret", origin: "https://ci-agent.example" },
      });
      expect(api.statusCode).toBe(200);
      expect(api.headers["set-cookie"]).toBeUndefined();
      const proxied = localRequests.find((entry) => entry.url === "/api/plan");
      expect(proxied?.headers.cookie).toBeUndefined();
      expect(proxied?.headers.authorization).toBeUndefined();
      expect(proxied?.headers.origin).toBe("https://ci-agent.example");
    } finally {
      await app.close();
      await new Promise<void>((resolve) => decoy.close(() => resolve()));
    }
  });

  it("starts one fallback Plannotator process for concurrent first opens", async () => {
    localServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><html><head></head><body>Restored plan</body></html>");
    });
    const port = await listen(localServer);
    const artifactId = "artifact-concurrent";
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const sourceUrl = "https://ci-agent.example/web/plans/artifact-concurrent/source.md?token=raw-token";
    await store.createIssuePlanArtifact({
      id: artifactId,
      taskId: task.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath: "/tmp/persisted-plan.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: sourceUrl,
      plannotatorUrl: sourceUrl,
      plannotatorJson: { fallback: true },
    });
    let restored = false;
    const startAnnotation = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      restored = true;
      return { url: `https://ci-agent.example/web/plannotator/${artifactId}/`, json: { mode: "local-proxy" } };
    });
    const app = await createEnforceServerApp({
      config: { ...createConfig(), plannotatorExecutable: "plannotator" },
      store,
      queue: createQueue(),
      runner: {} as DockerAgentRunner,
      plannotatorProxy: {
        getSession: () => restored
          ? { artifactId, localBaseUrl: `http://127.0.0.1:${port}`, proxyUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`, port }
          : undefined,
        startAnnotation,
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const responses = await Promise.all([1, 2, 3].map(() => app.inject({ method: "GET", url: `/web/plannotator/${artifactId}` })));
      expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200]);
      expect(startAnnotation).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it.each(["issue", "merge_request"] as const)("restores the Plannotator review UI for a persisted fallback %s plan without approving or queuing work", async (type) => {
    localServer = createServer((request, response) => {
      if (request.url === "/" || request.url === "/index.html") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<!doctype html><html><body>Restored plan</body></html>");
        return;
      }
      response.writeHead(404).end();
    });
    const port = await listen(localServer);
    const artifactId = "artifact-restored";
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: type === "issue" ? "ISSUE_ASSIGNED_PLAN" : "MR_FIX_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      ...(type === "issue"
        ? { issue: { iid: 7, title: "Plan rollout", state: "opened" } }
        : { mergeRequest: { iid: 45, title: "Plan rollout", sourceBranch: "feature", targetBranch: "main" }, headSha: "head-sha", generation: 1 }),
      agent: "codex",
      payload: { object_kind: type },
    });
    await store.updateTask(task.id, { status: "COMPLETED" });
    const sourceUrl = "https://ci-agent.example/web/plans/artifact-restored/source.md?token=raw-token";
    const artifactInput = {
      id: artifactId,
      taskId: task.id,
      projectId: 123,
      planHash: "plan-sha",
      sourcePath: "/tmp/persisted-plan.md",
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: sourceUrl,
      plannotatorUrl: sourceUrl,
      plannotatorJson: { fallback: true, reason: "plannotator_annotation_failed" },
    };
    const artifact = type === "issue"
      ? await store.createIssuePlanArtifact({ ...artifactInput, issueIid: 7 })
      : await store.createMergeRequestPlanArtifact({ ...artifactInput, mergeRequestIid: 45, headSha: "head-sha", generation: 1, sourceBranch: "feature", targetBranch: "main" });
    let restored = false;
    const startAnnotation = vi.fn(async () => {
      restored = true;
      return {
        url: `https://ci-agent.example/web/plannotator/${artifactId}/`,
        json: { mode: "local-proxy", restored: true },
      };
    });
    const queue = { ...createQueue(), enqueue: vi.fn(async () => undefined) };
    const app = await createEnforceServerApp({
      config: { ...createConfig(), plannotatorExecutable: "plannotator" },
      store,
      queue,
      runner: {} as DockerAgentRunner,
      plannotatorProxy: {
        getSession: () => restored
          ? {
            artifactId,
            localBaseUrl: `http://127.0.0.1:${port}`,
            proxyUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
            port,
          }
          : undefined,
        startAnnotation,
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const response = await app.inject({ method: "GET", url: `/web/plannotator/${artifact.id}` });

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("Restored plan");
      expect(startAnnotation).toHaveBeenCalledWith({
        artifactId,
        executable: "plannotator",
        sourcePath: "/tmp/persisted-plan.md",
        publicBaseUrl: "https://ci-agent.example",
      });
      await expect(type === "issue" ? store.getIssuePlanArtifact(artifactId) : store.getMergeRequestPlanArtifact(artifactId)).resolves.toMatchObject({
        approvalStatus: "PENDING",
        planHash: "plan-sha",
        publicSourceUrl: sourceUrl,
        sourceTokenHash: "source-token-hash",
        plannotatorUrl: `https://ci-agent.example/web/plannotator/${artifactId}/`,
        plannotatorJson: { mode: "local-proxy", restored: true },
      });
      await expect(store.getTask(task.id)).resolves.toMatchObject({ status: "COMPLETED" });
      await expect(type === "issue" ? store.listIssuePlanActions(123, 7) : store.listMergeRequestPlanActions(123, 45)).resolves.toEqual([]);
      expect(queue.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("does not start fallback review processes for users without project access", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" }, agent: "codex", payload: { object_kind: "issue" } });
    const artifact = await store.createIssuePlanArtifact({ id: "private-fallback", taskId: task.id, projectId: 123, issueIid: 7,
      planHash: "plan-sha", sourcePath: "/tmp/private-plan.md", sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/private-fallback/source.md?token=raw-token",
      plannotatorUrl: "https://ci-agent.example/web/plans/private-fallback/source.md?token=raw-token", plannotatorJson: { fallback: true } });
    const user = { id: 42, username: "outsider", scopes: ["api", "write_repository"], accessToken: "token",
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const userAuth = { enabled: true, authenticate: vi.fn(async () => user), authenticateUserId: vi.fn(async () => user),
      hasProjectAccess: vi.fn(async () => false) } as unknown as GitLabUserAuth;
    const getSession = vi.fn(), startAnnotation = vi.fn();
    const app = await createEnforceServerApp({ config: { ...createConfig(), plannotatorExecutable: "plannotator" }, store,
      queue: createQueue(), runner: {} as DockerAgentRunner, userAuth,
      plannotatorProxy: { getSession, startAnnotation } as unknown as LocalPlannotatorProxy });
    try {
      const response = await app.inject({ method: "GET", url: `/web/plannotator/${artifact.id}/` });
      expect(response.statusCode).toBe(404);
      expect(userAuth.hasProjectAccess).toHaveBeenCalledWith(user, 123, 20);
      expect(getSession).not.toHaveBeenCalled();
      expect(startAnnotation).not.toHaveBeenCalled();
      await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toMatchObject({ approvalStatus: "PENDING", plannotatorJson: { fallback: true } });
    } finally {
      await app.close();
    }
  });

  it.each(["docker", "substrate"])("keeps MR plan questions private and read-only on %s", async backend => {
    const store = new InMemoryStore();
    const project = { id: 123, pathWithNamespace: "sample/project" };
    const mr = { iid: 45, title: "Rollout", sourceBranch: "feature", targetBranch: "main" };
    const task = await store.createTask({ trigger: "MR_FIX_PLAN", project, mergeRequest: mr, agent: "codex",
      headSha: "head-sha", generation: 1, retryPromptLanguage: "none", payload: { object_kind: "merge_request" } });
    await store.updateProjectSettings(project.id, { promptLanguage: "en" });
    const dir = await mkdtemp(join(tmpdir(), "plan-ask-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const markdown = "# Migration\n\nSave the cursor after every 500 rows.";
    const sourcePath = join(dir, "plan.md");
    await writeFile(sourcePath, markdown);
    const id = randomUUID();
    const artifact = { id, taskId: task.id, projectId: project.id, mergeRequestIid: mr.iid, headSha: "head-sha",
      generation: 1, sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch, sourcePath, planHash: planHash(markdown),
      sourceTokenHash: "fixture", publicSourceUrl: "https://ci-agent.example/plan", plannotatorUrl: "https://ci-agent.example/editor" };
    await store.createMergeRequestPlanArtifact(artifact);
    let viewer = 42;
    let permitted = true;
    const userAuth = {
      enabled: true, authenticate: async () => ({ id: viewer, scopes: ["read_api"] }),
      hasProjectAccess: async () => permitted,
    } as unknown as GitLabUserAuth;
    const query = vi.fn(async () => "Only after success.");
    const request = vi.fn(async () => ({ statusCode: 200, contentType: "application/json", body: Buffer.alloc(0) }));
    const actor = (uid: number) => ({ actorUid: "actor-" + uid, request, stop: vi.fn() });
    const queue = { ...createQueue(), enqueue: vi.fn(async () => undefined) };
    const app = await createEnforceServerApp({
      config: createConfig(), store, queue, runner: {} as DockerAgentRunner, userAuth, planQuestion: query,
      ...(backend === "substrate" ? { planActors: { project, ensure: vi.fn(), get: async scope => actor(scope.gitlabUserId),
        close: async () => undefined } } : { plannotatorProxy: { getSession: () => ({ artifactId: id }) } as unknown as LocalPlannotatorProxy }),
    });
    onTestFinished(async () => { await app.close(); });
    const call = (path: string, payload?: object, owner = viewer, origin = "https://ci-agent.example") => app.inject({
      method: payload ? "POST" : "GET", url: `/web/plannotator/${id}/api/${path}`, payload,
      headers: { origin, "x-ci-agent-plan-viewer": String(owner), "x-ci-agent-plan-actor": actor(owner).actorUid },
    });

    expect((await call("ai/session", {}, viewer, "https://unrelated.example")).statusCode).toBe(403);
    expect((await call("approve", {})).statusCode).toBe(403);
    const { sessionId } = (await call("ai/session", { context: { plan: "forged" } })).json();
    const ask = { sessionId, prompt: "When do we save?", selection: "500 rows", contextUpdate: "private annotation" };
    const answer = await call("ai/query", ask);
    expect(answer.statusCode).toBe(200);
    expect(answer.body).toContain("Only after success.");
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ taskId: task.id, markdown, history: [],
      promptLanguage: "none", prompt: expect.stringContaining("500 rows") }));
    expect((await call("draft", { annotations: [{ text: "Do not send" }], draftGeneration: 2 })).statusCode).toBe(204);
    expect((await call("draft", { annotations: [], draftGeneration: 1 })).statusCode).toBe(409);
    expect((await call("ai/session", {})).statusCode).toBe(409);
    expect(request).toHaveBeenCalledTimes(backend === "substrate" ? 2 : 0);
    for (const args of request.mock.calls) {
      expect(args).toEqual([expect.objectContaining({ method: "HEAD", path: "/api/plan" })]);
    }

    viewer = 43;
    const capabilities = "ai/capabilities?planChat=1";
    expect((await call(capabilities, undefined, 42)).statusCode).toBe(409);
    expect((await call(capabilities)).json().chat).toBeUndefined();
    expect((await call("draft")).statusCode).toBe(204);
    expect((await call("ai/query", ask)).statusCode).toBe(409);
    viewer = 42;
    expect((await call("ai/capabilities")).json()).toEqual({ available: false, providers: [] });
    const restored = await call(capabilities);
    expect(restored.headers["cache-control"]).toBe("no-store");
    expect(restored.json().chat.turns).toMatchObject([{ prompt: ask.prompt, selection: ask.selection, answer: "Only after success." }]);
    expect((await call("draft")).body).toContain("Do not send");
    expect(query).toHaveBeenCalledTimes(1);

    query.mockImplementationOnce(async () => { permitted = false; return "Must not be released"; });
    const denied = await call("ai/query", ask);
    expect(denied.statusCode).toBe(409);
    expect(denied.body).not.toContain("Must not be released");
    expect((await call(capabilities)).statusCode).toBe(404);
    permitted = true;
    expect((await call(capabilities)).json().chat.turns).toHaveLength(1);
    expect((await call("ai/clear", { sessionId })).statusCode).toBe(200);
    expect((await call(capabilities)).json().chat).toBeUndefined();
    expect((await call("draft")).body).toContain("Do not send");
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect((await store.getMergeRequestPlanArtifact(id))?.approvalStatus).toBe("PENDING");
    await store.supersedeMergeRequestPlanArtifact(id);
    expect((await call("ai/query", ask)).statusCode).toBe(409);
    expect((await call("draft")).statusCode).toBe(409);
    expect(query).toHaveBeenCalledTimes(2);
  });

  async function nativePageFixture() {
    const store = new InMemoryStore();
    const queue = { ...createQueue(), enqueue: vi.fn(async () => undefined) };
    const project = { id: 123, pathWithNamespace: "sample/project" };
    const issue = { iid: 7, title: "Plan fixture", state: "opened" };
    const task = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", project, issue, agent: "codex", payload: {} });
    await store.updateTask(task.id, { status: "COMPLETED" });
    const dir = await mkdtemp(join(tmpdir(), "native-plannotator-route-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const markdown = "# Rollout\n\nSwitch the first service.\n\nKeep the previous release.\n";
    const sourcePath = join(dir, "source.md");
    await writeFile(sourcePath, markdown);
    const artifactId = randomUUID();
    const source = `https://ci-agent.example/web/plans/${artifactId}/source.md?token=private-test-token`;
    const planInput = { taskId: task.id, projectId: project.id, issueIid: issue.iid,
      planHash: planHash(markdown), publicSourceUrl: source, sourceTokenHash: "fixture", sourcePath,
      plannotatorUrl: source, plannotatorJson: { fallback: true } };
    await store.createIssuePlanArtifact({ ...planInput, id: artifactId });

    const reporter = { id: 42, username: "reporter", scopes: ["api", "write_repository"], accessToken: "token",
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const developer = { ...reporter, id: 43, username: "developer" };
    const access = { viewer: reporter, permitted: false };
    const userAuth = {
      enabled: true, authenticate: async () => access.viewer, authenticateUserId: async () => access.viewer,
      hasProjectAccess: async (user: typeof reporter, id: number, level: number) =>
        access.permitted && id === project.id && level <= (user === reporter ? 20 : 30),
    } as unknown as GitLabUserAuth;
    const openings = new Map<number, NativePlanHandle>();
    const create = vi.fn<NativePlanActors["ensure"]>(async scope => {
      expect(scope).toEqual({ artifactId, projectId: project.id, gitlabUserId: access.viewer.id, planHash: planInput.planHash, markdown });
      const actorUid = randomUUID();
      const handle: NativePlanHandle = { actorUid,
        request: vi.fn<NativePlanHandle["request"]>(async ({ path }) => path === "/"
          ? { statusCode: 200, contentType: "text/html", body: Buffer.from('<html><head><script src="/assets/index-Ab.js"></script></head><body></body></html>') }
          : path.startsWith("/assets/")
            ? { statusCode: 200, contentType: "text/javascript", body: Buffer.from('import("/assets/chunk-Cd.js")') }
            : { statusCode: 200, contentType: "application/json", body: Buffer.from(JSON.stringify({ plan: markdown })) }),
        stop: vi.fn(async () => { openings.delete(scope.gitlabUserId); }),
      };
      openings.set(scope.gitlabUserId, handle);
      return handle;
    });
    const app = await createEnforceServerApp({
      config: createConfig(), store, queue, runner: {} as DockerAgentRunner, userAuth,
      planActors: { project, ensure: create, get: async scope => openings.get(scope.gitlabUserId), close: async () => undefined },
    });
    return { app, access, create, openings, queue, store, artifactId, planInput, reporter, developer, project, issue };
  }

  it.each(["ready", "stalled"])("bounds root redirects to the same cold opening (%s)", async outcome => {
    const { app, access, create, queue, artifactId, openings, reporter } = await nativePageFixture();
    access.permitted = true;
    const root = `/web/plannotator/${artifactId}/`;
    const id = randomUUID();
    let release!: (handle: NativePlanHandle) => void;
    const pending = new Promise<NativePlanHandle>(resolve => { release = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let url = root;
      for (let step = 0; step < (outcome === "ready" ? 4 : 6); step++) {
        let started!: () => void;
        const waiting = new Promise<void>(resolve => { started = resolve; });
        create.mockImplementationOnce((_scope, wait) => {
          wait?.onPending(id);
          started();
          return pending;
        });
        const request = app.inject({ method: "GET", url }).then(reply => reply);
        await waiting;
        expect(create.mock.calls[step]![1]?.resumeId).toBe(step ? id : undefined);
        await vi.advanceTimersByTimeAsync(45_000);
        const response = await request;
        expect(response.headers["cache-control"]).toBe("no-store");
        if (step === 5) {
          expect(response.statusCode).toBe(503);
          expect(response.headers.location).toBeUndefined();
          expect(response.body).toContain("Interactive annotation is unavailable.");
          expect(response.body).toContain("history.replaceState");
          break;
        }
        url = `${root}?ci_plan_wait=${id}.${step + 1}`;
        expect(response.statusCode).toBe(302);
        expect(response.headers.location).toBe(url);
      }
      if (outcome === "ready") {
        const page = await app.inject({ method: "GET", url });
        const handle = openings.get(reporter.id)!;
        release(handle);
        expect(create.mock.calls[4]![1]?.resumeId).toBe(id);
        expect(page.statusCode).toBe(200);
        expect(page.body).toContain("history.replaceState");
        expect(page.body).toContain(handle.actorUid);
        expect(handle.request).toHaveBeenCalledTimes(1);
      }
      expect(queue.enqueue).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it.each(["revoked", "switched", "archived", "replaced", "exited"])("rechecks a cold open after a change (%s)", async change => {
    const { app, access, create, store, queue, planInput, artifactId, reporter, developer, openings } = await nativePageFixture();
    access.permitted = true;
    const open = create.getMockImplementation()!;
    create.mockImplementationOnce(async (scope, wait) => {
      wait?.onPending(randomUUID());
      const handle = await open(scope);
      if (change === "revoked") access.permitted = false;
      if (change === "switched") access.viewer = developer;
      if (change === "archived") await store.supersedeIssuePlanArtifact(artifactId);
      if (change === "replaced") await store.createIssuePlanArtifact({ ...planInput, id: randomUUID(), sourceTokenHash: randomUUID() });
      if (change === "exited") openings.set(reporter.id, { ...handle, actorUid: randomUUID() });
      return handle;
    });
    try {
      const page = await app.inject({ method: "GET", url: `/web/plannotator/${artifactId}/` });
      if (change === "revoked" || change === "switched") expect(page.statusCode).toBe(404);
      else expect(page.body).toContain("Interactive annotation is unavailable.");
      expect(page.headers.location).toBeUndefined();
      expect(page.body).not.toContain("Approval was not accepted");
      expect(queue.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("isolates native approval pages by viewer and opening while preserving selected plan text in feedback", async () => {
    const { app, access, create, openings, queue, store, artifactId, planInput, reporter, developer, project, issue } = await nativePageFixture();
    try {
      const root = `/web/plannotator/${artifactId}`;
      const open = () => app.inject({ method: "GET", url: root + "/" });
      const post = (name: string, actorUid: string, body?: object) => app.inject({ method: "POST", url: root + "/api/" + name,
        headers: { origin: "https://ci-agent.example", "x-ci-agent-plan-actor": actorUid }, payload: body });
      expect((await open()).statusCode).toBe(404);
      expect(create).not.toHaveBeenCalled();
      access.permitted = true;
      expect((await app.inject({ method: "GET", url: root + "/api/plan" })).statusCode).toBe(409);
      expect((await app.inject({ method: "GET", url: root + "/?ci_plan_wait=invalid" })).statusCode).toBe(409);
      expect(create).not.toHaveBeenCalled();
      const page = await open();
      const reportHandle = openings.get(reporter.id)!;
      expect(page.statusCode).toBe(200);
      expect(page.headers["cache-control"]).toBe("no-store");
      expect(page.headers["content-security-policy"]).toContain("script-src 'nonce-");
      expect(page.body).toContain("Approval was not accepted");
      expect(page.body).toContain(reportHandle.actorUid);
      expect(page.body).not.toContain("private-test-token");
      expect(page.body).toContain(root + "/assets/index-Ab.js");
      const asset = await app.inject({ method: "GET", url: root + "/assets/index-Ab.js" });
      expect(asset.statusCode).toBe(200);
      expect(asset.body).toBe(`import("${root}/assets/chunk-Cd.js")`);
      expect((await post("approve", reportHandle.actorUid)).statusCode).toBe(404);

      access.viewer = developer;
      expect((await app.inject({ method: "GET", url: root + "/assets/index-Ab.js" })).statusCode).toBe(409);
      expect((await post("approve", reportHandle.actorUid)).statusCode).toBe(409);
      expect((await open()).statusCode).toBe(200);
      const ownHandle = openings.get(developer.id)!;
      expect((await app.inject({ method: "POST", url: root + "/assets/index-Ab.js",
        headers: { origin: "https://ci-agent.example" } })).statusCode).toBe(404);
      expect((await post("approve", reportHandle.actorUid)).statusCode).toBe(409);
      expect((await post("feedback", ownHandle.actorUid, {})).statusCode).toBe(400);
      expect(ownHandle.stop).not.toHaveBeenCalled();
      const feedback = "> Switch the first service.\n\nStage behind a flag.\n\n> Keep the previous release.\n\nDocument the rollback owner.";
      const payload = { feedback, annotations: [{ id: "first" }, { id: "second" }] };
      expect((await post("feedback", ownHandle.actorUid, payload)).json()).toEqual({ ok: true });
      expect(ownHandle.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: "POST" }));
      expect(ownHandle.stop).toHaveBeenCalledTimes(1);
      expect(reportHandle.stop).not.toHaveBeenCalled();
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      expect(await store.listIssuePlanActions(project.id, issue.iid)).toEqual([expect.objectContaining({
        artifactId, action: "revise", actorGitLabUserId: developer.id, feedback: feedback + "\n\nPlannotator annotations: 2 annotations.",
      })]);
      expect((await post("feedback", ownHandle.actorUid, payload)).statusCode).toBe(409);
      expect((await open()).statusCode).toBe(200);
      const closedVersion = openings.get(developer.id)!;
      await store.createIssuePlanArtifact({ ...planInput, id: randomUUID(), sourceTokenHash: randomUUID() });
      expect((await post("approve", closedVersion.actorUid)).statusCode).toBe(409);
      expect((await open()).body).toContain("Interactive annotation is unavailable.");
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("stops a restarted local Plannotator session when the artifact becomes stale before annotation is saved", async () => {
    const store = new InMemoryStore();
    const oldTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const oldArtifact = await store.createIssuePlanArtifact({
      id: "artifact-raced",
      taskId: oldTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "old-plan-sha",
      sourcePath: "/tmp/raced-plan.md",
      sourceTokenHash: "old-source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-raced/source.md?token=old-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/artifact-raced/",
      plannotatorJson: { mode: "local-proxy" },
    });
    const startAnnotation = vi.fn(async () => {
      const latestTask = await store.createTask({
        trigger: "ISSUE_ASSIGNED_PLAN",
        project: { id: 123, pathWithNamespace: "group/project" },
        issue: { iid: 7, title: "Plan rollout", state: "opened" },
        agent: "codex",
        payload: { object_kind: "issue" },
      });
      await store.createIssuePlanArtifact({
        id: "artifact-race-winner",
        taskId: latestTask.id,
        projectId: 123,
        issueIid: 7,
        planHash: "latest-plan-sha",
        sourcePath: "/tmp/latest-plan.md",
        sourceTokenHash: "latest-source-token-hash",
        publicSourceUrl: "https://ci-agent.example/web/plans/artifact-race-winner/source.md?token=latest-token",
        plannotatorUrl: "https://ci-agent.example/web/plannotator/artifact-race-winner/",
        plannotatorJson: { mode: "local-proxy" },
      });
      return {
        url: `https://ci-agent.example/web/plannotator/${oldArtifact.id}/`,
        json: { mode: "local-proxy", restored: true },
      };
    });
    const stop = vi.fn();
    const app = await createEnforceServerApp({
      config: { ...createConfig(), plannotatorExecutable: "plannotator" },
      store,
      queue: createQueue(),
      runner: {} as DockerAgentRunner,
      plannotatorProxy: {
        getSession: () => undefined,
        startAnnotation,
        stop,
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const response = await app.inject({ method: "GET", url: `/web/plannotator/${oldArtifact.id}` });

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("CI Agent Plan Archive");
      expect(response.body).toContain("Interactive annotation is unavailable.");
      expect(startAnnotation).toHaveBeenCalledWith({
        artifactId: oldArtifact.id,
        executable: "plannotator",
        sourcePath: "/tmp/raced-plan.md",
        publicBaseUrl: "https://ci-agent.example",
      });
      expect(stop).toHaveBeenCalledWith(oldArtifact.id);
      await expect(store.getIssuePlanArtifact(oldArtifact.id)).resolves.toMatchObject({
        plannotatorJson: { mode: "local-proxy" },
      });
    } finally {
      await app.close();
    }
  });

  it("does not restart or keep a local Plannotator session for a stale artifact", async () => {
    const store = new InMemoryStore();
    const oldTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const oldArtifact = await store.createIssuePlanArtifact({
      id: "artifact-stale",
      taskId: oldTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "old-plan-sha",
      sourcePath: "/tmp/stale-plan.md",
      sourceTokenHash: "old-source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-stale/source.md?token=old-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/artifact-stale/",
      plannotatorJson: { mode: "local-proxy" },
    });
    const latestTask = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    await store.createIssuePlanArtifact({
      id: "artifact-latest",
      taskId: latestTask.id,
      projectId: 123,
      issueIid: 7,
      planHash: "latest-plan-sha",
      sourcePath: "/tmp/latest-plan.md",
      sourceTokenHash: "latest-source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-latest/source.md?token=latest-token",
      plannotatorUrl: "https://ci-agent.example/web/plannotator/artifact-latest/",
      plannotatorJson: { mode: "local-proxy" },
    });
    const getSession = vi.fn(() => ({
      artifactId: oldArtifact.id,
      localBaseUrl: "http://127.0.0.1:65535",
      proxyUrl: `https://ci-agent.example/web/plannotator/${oldArtifact.id}/`,
      port: 65535,
    }));
    const startAnnotation = vi.fn();
    const stop = vi.fn();
    const app = await createEnforceServerApp({
      config: { ...createConfig(), plannotatorExecutable: "plannotator" },
      store,
      queue: createQueue(),
      runner: {} as DockerAgentRunner,
      plannotatorProxy: {
        getSession,
        startAnnotation,
        stop,
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const response = await app.inject({ method: "GET", url: `/web/plannotator/${oldArtifact.id}` });

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("CI Agent Plan Archive");
      expect(response.body).toContain("Interactive annotation is unavailable.");
      expect(getSession).toHaveBeenCalledWith(oldArtifact.id);
      expect(stop).toHaveBeenCalledWith(oldArtifact.id);
      expect(startAnnotation).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([false, true])("shows the archive without looping back when local annotation is unavailable (missing executable %s)", async (missingExecutable) => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7, title: "Plan rollout", state: "opened" },
      agent: "codex",
      payload: { object_kind: "issue" },
    });
    const dir = await mkdtemp(join(tmpdir(), "plan-archive-fallback-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const sourcePath = join(dir, "source.md");
    await writeFile(sourcePath, "# Saved implementation plan");
    const artifact = await store.createIssuePlanArtifact({
      id: "artifact-archive",
      taskId: task.id,
      projectId: 123,
      issueIid: 7,
      planHash: "plan-sha",
      sourcePath,
      sourceTokenHash: "source-token-hash",
      publicSourceUrl: "https://ci-agent.example/web/plans/artifact-archive/source.md?token=raw-token",
      plannotatorUrl: missingExecutable
        ? "https://ci-agent.example/web/plans/artifact-archive/source.md?token=raw-token"
        : "https://ci-agent.example/web/plannotator/artifact-archive",
      plannotatorJson: missingExecutable ? { fallback: true } : { mode: "local-proxy" },
    });
    const startAnnotation = vi.fn().mockRejectedValue(new Error("spawn plannotator ENOENT"));
    const app = await createEnforceServerApp({
      config: missingExecutable ? { ...createConfig(), plannotatorExecutable: "plannotator" } : createConfig(),
      store,
      queue: createQueue(),
      runner: {} as DockerAgentRunner,
      plannotatorProxy: {
        getSession: () => undefined,
        startAnnotation,
      } as unknown as LocalPlannotatorProxy,
    });

    try {
      const expired = await app.inject({ method: "GET", url: `/web/plannotator/${artifact.id}/?ci_plan_wait=${randomUUID()}.1` });
      expect(expired.statusCode).toBe(409);
      expect(startAnnotation).not.toHaveBeenCalled();
      const page = await app.inject({ method: "GET", url: `/web/plannotator/${artifact.id}` });
      const api = await app.inject({ method: "GET", url: `/web/plannotator/${artifact.id}/api/plan` });
      const archive = await app.inject({ method: "GET", url: `/web/plans/${artifact.id}` });

      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("CI Agent Plan Archive");
      expect(page.body).toContain("Interactive annotation is unavailable.");
      expect(page.body).toContain("<dt>Review</dt><dd>Unavailable</dd>");
      expect(page.body).not.toContain(`/web/plannotator/${artifact.id}`);
      expect(page.body).not.toContain("ENOENT");
      expect(page.body).not.toContain("raw-token");
      expect(page.body).toContain("<h1>Saved implementation plan</h1>");
      expect(page.body).toContain(`/web/plans/${artifact.id}/actions`);
      expect(archive.body).toContain(`/web/plannotator/${artifact.id}`);
      expect(archive.body).not.toContain("Interactive annotation is unavailable.");
      if (missingExecutable) {
        expect(startAnnotation).toHaveBeenCalledWith(expect.objectContaining({ artifactId: artifact.id, executable: "plannotator" }));
      } else {
        expect(startAnnotation).not.toHaveBeenCalled();
      }
      expect(api.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        resolve(address.port);
        return;
      }
      reject(new Error("test server did not bind a TCP port"));
    });
  });
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: async () => undefined,
    enqueueReportRetry: async () => undefined,
    start: () => undefined,
    close: async () => undefined,
  };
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
  };
}

it("keeps packed page, module and stylesheet assets inside the artifact proxy", () => {
  const prefix = "/web/plannotator/example/assets/";
  expect(rewritePlannotatorAssets('<script src="/assets/index-Ab.js"></script> import("/assets/chunk-Cd.js");url(/assets/font-Ef.woff2)', "example"))
    .toBe(`<script src="${prefix}index-Ab.js"></script> import("${prefix}chunk-Cd.js");url(${prefix}font-Ef.woff2)`);
  expect(isPlannotatorAssetPath("/assets/index-Ab.js")).toBe(true);
  for (const path of ["/assets/../source.md", "/assets/nested/file.js", "/assets/file.js?file=x", "/assets/file.html"]) {
    expect(isPlannotatorAssetPath(path)).toBe(false);
  }
});
