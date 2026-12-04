import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { GitLabUserAuth, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
});

const user: AuthenticatedGitLabUser = {
  id: 42, username: "alice", scopes: ["read_api"], accessToken: "test-user-token",
  accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
};
const origin = "https://ci-agent.example";
const cookie = "test-cookie=alice";

function config(oauth = true): AppConfig {
  return {
    port: 8787, publicBaseUrl: origin, gitlabUrl: "https://gitlab.example",
    gitlabToken: "test-bot-token-12345678", providerProxyToken: "test-proxy-token-12345678",
    ...(oauth ? {
      gitlabOAuthClientId: "test-client", gitlabOAuthClientSecret: "test-client-secret",
      gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } : {}),
    botUsername: "bot", agentGitUserName: "bot", agentGitUserEmail: "bot@example.com",
    ignoredUsers: [], mrAutoFixEnabled: false, defaultAgent: "codex", runnerImage: "runner:test",
    workspaceRoot: "/tmp/ci-agent", defaultBranch: "main",
  };
}

async function setup(oauth = true) {
  const store = new InMemoryStore();
  const task = await store.createTask({
    trigger: "MR_ASSIGNED_REVIEW", project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, agent: "codex", payload: {},
  });
  await store.updateTask(task.id, { status: "RUNNING" });
  const cfg = config(oauth);
  const auth = new GitLabUserAuth(cfg, store);
  const authenticate = vi.spyOn(auth, "authenticate").mockImplementation(async (request) =>
    request.headers.cookie === cookie ? user : undefined);
  const freshUser = vi.spyOn(auth, "authenticateUserId").mockResolvedValue(user);
  const projectAccess = vi.spyOn(auth, "projectAccessLevel").mockResolvedValue(20);
  const runner = {
    executePrompt: vi.fn(), ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn(),
  };
  const queue: TaskQueueAdapter = {
    enqueue: vi.fn(async () => undefined), enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(), close: vi.fn(async () => undefined),
  };
  const app = await createEnforceServerApp({ config: cfg, store, userAuth: auth, queue, runner: runner as unknown as DockerAgentRunner });
  apps.push(app);
  return { app, store, task, authenticate, freshUser, projectAccess, runner, queue };
}

async function pair(f: Awaited<ReturnType<typeof setup>>) {
  const created = await f.app.inject({ method: "POST", url: "/api/cli/pairings", payload: { taskId: f.task.id } });
  expect(created.statusCode).toBe(200);
  expect(created.headers["cache-control"]).toBe("no-store");
  const pairing = created.json<{ pairingId: string; pollSecret: string; verificationUri: string }>();
  const path = new URL(pairing.verificationUri).pathname;
  const approval = await f.app.inject({ method: "GET", url: path, headers: { cookie, accept: "text/html" } });
  expect(approval.statusCode).toBe(200);
  expect(approval.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(approval.headers["referrer-policy"]).toBe("no-referrer");
  expect(approval.body).not.toContain(user.accessToken);
  const embedded = approval.body.match(/const pairing=(\{.*?\});/)?.[1];
  expect(embedded).toBeDefined();
  const { csrfToken } = JSON.parse(embedded!) as { csrfToken: string };
  return { ...pairing, path, csrfToken };
}

describe("CLI routes through the complete server authorization boundary", () => {
  it("pairs a read-only OAuth user once, scopes the grant to watch, and revokes it after permission loss", async () => {
    const f = await setup();
    const watch = `/api/tasks/${f.task.id}/watch`;
    expect((await f.app.inject({ method: "GET", url: watch })).statusCode).toBe(401);
    const p = await pair(f);
    const poll = `${p.path}/poll`;
    const authHeader = { authorization: `Bearer ${p.pollSecret}` };
    expect((await f.app.inject({ method: "POST", url: poll })).statusCode).toBe(401);
    expect((await f.app.inject({ method: "POST", url: poll, headers: authHeader })).json()).toMatchObject({ status: "pending" });
    const approve = `${p.path}/approve`;
    expect((await f.app.inject({ method: "POST", url: approve, headers: { cookie, origin: "https://evil.example" }, payload: { csrfToken: p.csrfToken } })).statusCode).toBe(403);
    expect((await f.app.inject({ method: "POST", url: approve, headers: { cookie, origin }, payload: { csrfToken: "wrong" } })).statusCode).toBe(403);
    expect((await f.app.inject({ method: "POST", url: approve, headers: { cookie, origin }, payload: { csrfToken: p.csrfToken } })).json()).toEqual({ approved: true, scope: "task:watch" });
    const issued = await f.app.inject({ method: "POST", url: poll, headers: authHeader });
    expect(issued.statusCode).toBe(200);
    const grant = issued.json<{ watchGrant: string }>().watchGrant;
    expect((await f.app.inject({ method: "POST", url: poll, headers: authHeader })).statusCode).toBe(410);
    const headers = { authorization: `Bearer ${grant}` };
    await f.store.addLog(f.task.id, "stdout", '{"type":"item.completed","item":{"type":"agent_message","text":"test-bot-token-');
    await f.store.addLog(f.task.id, "stdout", '12345678"}}\n');
    const first = await f.app.inject({ method: "GET", url: `${watch}?limit=1`, headers });
    expect(first.statusCode).toBe(200);
    expect(first.body).not.toContain(config().gitlabToken);
    expect(first.body).toContain("[REDACTED]");
    expect(first.json()).toMatchObject({ status: "RUNNING", control: { mode: "AUTO", capabilities: { watch: true, takeover: false } } });
    expect(f.freshUser).toHaveBeenLastCalledWith(user.id);
    expect(f.projectAccess).toHaveBeenLastCalledWith(user, 123);
    expect((await f.app.inject({ method: "GET", url: `/api/tasks/${f.task.id}/logs`, headers })).statusCode).toBe(401);
    expect((await f.app.inject({ method: "POST", url: `/api/tasks/${f.task.id}/cancel`, headers: { ...headers, origin } })).statusCode).toBe(401);
    expect((await f.app.inject({ method: "POST", url: `/api/tasks/${f.task.id}/session/open`, headers: { ...headers, origin } })).statusCode).toBe(401);
    expect((await f.app.inject({ method: "GET", url: "/api/tasks/another-task/watch", headers })).statusCode).toBe(401);
    f.projectAccess.mockResolvedValueOnce("unavailable");
    const temporarilyUnavailable = await f.app.inject({ method: "GET", url: watch, headers });
    expect(temporarilyUnavailable.statusCode).toBe(503);
    expect(temporarilyUnavailable.json()).toEqual({ error: "CLI watch authorization unavailable" });
    expect((await f.app.inject({ method: "GET", url: watch, headers })).statusCode).toBe(200);
    f.projectAccess.mockResolvedValue(10);
    expect((await f.app.inject({ method: "GET", url: watch, headers })).statusCode).toBe(404);
    f.projectAccess.mockResolvedValue(20);
    expect((await f.app.inject({ method: "GET", url: watch, headers })).statusCode).toBe(401);
    expect(await f.store.getSession(f.task.id)).toBeUndefined();
    expect(f.runner.executePrompt).not.toHaveBeenCalled();
    expect(f.runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(f.runner.stopPersistentContainer).not.toHaveBeenCalled();
    expect(f.queue.enqueue).not.toHaveBeenCalled();
  });

  it("rejects private envelopes before pairing and when resolving an existing watch grant", async () => {
    const f = await setup();
    const p = await pair(f);
    const approval = await f.app.inject({ method: "POST", url: `${p.path}/approve`, headers: { cookie, origin },
      payload: { csrfToken: p.csrfToken } });
    expect(approval.statusCode).toBe(200);
    const issued = await f.app.inject({ method: "POST", url: `/api/cli/pairings/${p.pairingId}/poll`,
      headers: { authorization: `Bearer ${p.pollSecret}` } });
    expect(issued.statusCode).toBe(200);
    const grant = issued.json<{ watchGrant: string }>().watchGrant;
    const getTask = f.store.getTask.bind(f.store);
    vi.spyOn(f.store, "getTask").mockImplementation(async id => {
      const task = await getTask(id);
      return task && id === f.task.id ? { ...task, privateReviewQuestion: true } : task;
    });
    expect((await f.app.inject({ method: "POST", url: "/api/cli/pairings", payload: { taskId: f.task.id } })).statusCode).toBe(404);
    expect((await f.app.inject({ method: "GET", url: `/api/tasks/${f.task.id}/watch`,
      headers: { authorization: `Bearer ${grant}` } })).statusCode).toBe(404);
  });

  it("redirects only browser approval navigation to OAuth and protects adjacent CLI endpoints", async () => {
    const f = await setup();
    const created = await f.app.inject({ method: "POST", url: "/api/cli/pairings", payload: { taskId: f.task.id } });
    const path = new URL(created.json<{ verificationUri: string }>().verificationUri).pathname;
    const navigation = await f.app.inject({ method: "GET", url: path, headers: { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    expect(navigation.statusCode).toBe(302);
    expect(navigation.headers.location).toBe(`/api/auth/gitlab/start?returnTo=${encodeURIComponent(path)}`);
    expect((await f.app.inject({ method: "GET", url: path, headers: { accept: "application/json" } })).statusCode).toBe(401);
    expect((await f.app.inject({ method: "POST", url: "/api/cli/pairings/unknown/approve", headers: { origin }, payload: { csrfToken: "x" } })).statusCode).toBe(401);
    expect((await f.app.inject({ method: "GET", url: "/api/cli/unknown" })).statusCode).toBe(401);
    expect((await f.app.inject({ method: "POST", url: "/api/cli/pairings", payload: { taskId: f.task.id, secret: "unused" } })).statusCode).toBe(400);
  });

  it("preserves open Compose reads and resumes incremental viewing without changing the running task", async () => {
    const f = await setup(false);
    await f.store.addLog(f.task.id, "stdout", "first line\n");
    const watch = `/api/tasks/${f.task.id}/watch`;
    const first = await f.app.inject({ method: "GET", url: watch });
    expect(first.statusCode).toBe(200);
    const cursor = first.json<{ cursor: string }>().cursor;
    await f.store.addLog(f.task.id, "stderr", "later line\n");
    const next = await f.app.inject({ method: "GET", url: `${watch}?after=${cursor}` });
    expect(next.statusCode).toBe(200);
    expect(next.body).toContain("later line");
    expect(next.body).not.toContain("first line");
    expect((await f.app.inject({ method: "GET", url: `${watch}?after=${next.json<{ cursor: string }>().cursor}` })).json()).toMatchObject({ logs: [], hasMore: false, status: "RUNNING" });
    expect((await f.app.inject({ method: "POST", url: "/api/cli/pairings", payload: { taskId: f.task.id } })).statusCode).toBe(503);
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.freshUser).not.toHaveBeenCalled();
    expect(await f.store.getSession(f.task.id)).toBeUndefined();
    expect((await f.store.getTask(f.task.id))?.status).toBe("RUNNING");
    expect(f.runner.executePrompt).not.toHaveBeenCalled();
    expect(f.runner.stopPersistentContainer).not.toHaveBeenCalled();
    expect(f.queue.enqueue).not.toHaveBeenCalled();
  });
});
