import { vi } from "vitest";

import { GitLabRequestError, type GitLabProject, type GitLabProjectHook, type GitLabProjectMember } from "../../packages/gitlab/src/index.ts";
import type { ProjectConnectGitLab } from "../../apps/server/src/http/gitlab-project-connect.ts";
import { createEnforceServerAppWithoutCredentials } from "./enforce-app.ts";
import type { AppConfig } from "../../apps/server/src/config.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../../packages/runner/src/index.ts";

export function project(id: number, path: string, extra: Partial<GitLabProject> = {}): GitLabProject {
  return {
    id,
    path_with_namespace: path,
    web_url: `https://gitlab.example/${path}`,
    archived: false,
    permissions: { project_access: { access_level: 40 } },
    ...extra,
  };
}

/**
 * Records every call so tests can assert that the preview path issues no
 * writes at all — the plan's core safety property.
 */
export class FakeGitLab implements ProjectConnectGitLab {
  readonly calls: string[] = [];
  projects = new Map<number, GitLabProject>();
  members = new Map<string, GitLabProjectMember>(); // `${projectId}:${userId}` effective
  directMembers = new Map<string, GitLabProjectMember>();
  hooks = new Map<number, GitLabProjectHook[]>();
  botUserId = 77;
  failures = new Map<string, Error>();
  nextHookId = 1000;

  /** When set, listMemberProjects pretends the walk stopped at maxPages. */
  truncateListing = false;

  private fail(key: string) {
    const error = this.failures.get(key);
    if (error) throw error;
  }

  async listMemberProjects(options: { minAccessLevel?: number; archived?: boolean; maxPages?: number; page?: number; perPage?: number; search?: string }) {
    this.calls.push(`listMemberProjects:${options.minAccessLevel}:${options.archived}${options.maxPages !== undefined ? `:${options.maxPages}` : ""}`);
    const floor = options.minAccessLevel ?? 0;
    const items = [...this.projects.values()].filter((item) => {
      const level = Math.max(
        item.permissions?.project_access?.access_level ?? 0,
        item.permissions?.group_access?.access_level ?? 0,
      );
      return level >= floor && (options.archived ?? false) === Boolean(item.archived);
    });
    return { items, truncated: this.truncateListing && options.maxPages !== undefined };
  }

  async getProject(projectId: number | string) {
    this.calls.push(`getProject:${projectId}`);
    this.fail(`getProject:${projectId}`);
    const found = typeof projectId === "number" || /^\d+$/.test(String(projectId))
      ? this.projects.get(Number(projectId))
      : [...this.projects.values()].find((item) => item.path_with_namespace === projectId);
    if (!found) throw new GitLabRequestError(404, "{\"message\":\"404 Project Not Found\"}");
    return found;
  }

  async getProjectMemberAll(projectId: number | string, userId: number) {
    this.calls.push(`getProjectMemberAll:${projectId}:${userId}`);
    return this.members.get(`${projectId}:${userId}`);
  }

  async getProjectDirectMember(projectId: number | string, userId: number) {
    this.calls.push(`getProjectDirectMember:${projectId}:${userId}`);
    return this.directMembers.get(`${projectId}:${userId}`);
  }

  async addProjectMember(projectId: number | string, userId: number, accessLevel: number) {
    this.calls.push(`addProjectMember:${projectId}:${userId}:${accessLevel}`);
    this.fail(`addProjectMember:${projectId}`);
    if (this.directMembers.has(`${projectId}:${userId}`)) {
      throw new GitLabRequestError(409, "{\"message\":\"Member already exists\"}");
    }
    const member = { id: userId, access_level: accessLevel };
    this.directMembers.set(`${projectId}:${userId}`, member);
    this.members.set(`${projectId}:${userId}`, member);
    return member;
  }

  async updateProjectMember(projectId: number | string, userId: number, accessLevel: number) {
    this.calls.push(`updateProjectMember:${projectId}:${userId}:${accessLevel}`);
    this.fail(`updateProjectMember:${projectId}`);
    const member = { id: userId, access_level: accessLevel };
    this.directMembers.set(`${projectId}:${userId}`, member);
    this.members.set(`${projectId}:${userId}`, member);
    return member;
  }

  async listProjectHooks(projectId: number | string) {
    this.calls.push(`listProjectHooks:${projectId}`);
    return [...(this.hooks.get(Number(projectId)) ?? [])];
  }

  async createProjectHook(projectId: number | string, hook: Parameters<ProjectConnectGitLab["createProjectHook"]>[1]) {
    this.calls.push(`createProjectHook:${projectId}:${JSON.stringify(hook)}`);
    this.fail(`createProjectHook:${projectId}`);
    const { token: _token, ...rest } = hook;
    const created: GitLabProjectHook = { id: this.nextHookId++, ...rest };
    this.hooks.set(Number(projectId), [...(this.hooks.get(Number(projectId)) ?? []), created]);
    return created;
  }

  async updateProjectHook(projectId: number | string, hookId: number, hook: Parameters<ProjectConnectGitLab["updateProjectHook"]>[2]) {
    this.calls.push(`updateProjectHook:${projectId}:${hookId}:${JSON.stringify(hook)}`);
    this.fail(`updateProjectHook:${projectId}`);
    const { token: _token, ...rest } = hook;
    const list = this.hooks.get(Number(projectId)) ?? [];
    const index = list.findIndex((item) => item.id === hookId);
    const updated: GitLabProjectHook = { ...list[index]!, ...rest };
    list[index] = updated;
    this.hooks.set(Number(projectId), list);
    return updated;
  }

  async getUserByUsername(username: string) {
    this.calls.push(`getUserByUsername:${username}`);
    return username === "dev-agent-bot" ? { id: this.botUserId, username } : undefined;
  }

  async deleteProjectHook(projectId: number | string, hookId: number) {
    this.calls.push(`deleteProjectHook:${projectId}:${hookId}`);
    this.fail(`deleteProjectHook:${projectId}`);
    const list = this.hooks.get(Number(projectId)) ?? [];
    const remaining = list.filter((item) => item.id !== hookId);
    this.hooks.set(Number(projectId), remaining);
    return remaining.length !== list.length;
  }

  async removeProjectMember(projectId: number | string, userId: number) {
    this.calls.push(`removeProjectMember:${projectId}:${userId}`);
    this.fail(`removeProjectMember:${projectId}`);
    const key = `${projectId}:${userId}`;
    if (!this.directMembers.has(key)) return false;
    this.directMembers.delete(key);
    this.members.delete(key);
    return true;
  }

  writeCalls(): string[] {
    return this.calls.filter((call) => /^(addProjectMember|updateProjectMember|removeProjectMember|createProjectHook|updateProjectHook|deleteProjectHook)/.test(call));
  }
}

export function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "bot-token",
    gitlabOAuthClientId: "client-id",
    gitlabOAuthClientSecret: "client-secret",
    gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    webhookSecret: "hook-secret",
    botUsername: "dev-agent-bot",
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    ...overrides,
  };
}

export function queue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

/**
 * Boots the app with OAuth enabled and completes a login so routes see a real
 * session. Only the OAuth endpoints are served by the stubbed fetch; the
 * project routes go through the injected client factory instead.
 */
export async function signedInApp(
  factory: (accessToken: string) => ProjectConnectGitLab,
  overrides: Partial<AppConfig> = {},
  gitlabClient?: { getCurrentUser?: () => Promise<{ id?: number; username?: string }> },
) {
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/oauth/token")) {
      return Response.json({
        access_token: "plain-access-token",
        refresh_token: "plain-refresh-token",
        expires_in: 7200,
        scope: "api write_repository",
      });
    }
    if (url.endsWith("/api/v4/user")) return Response.json({ id: 42, username: "alice", name: "Alice" });
    throw new Error(`unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const store = new InMemoryStore();
  const app = await createEnforceServerAppWithoutCredentials({
    config: config(overrides),
    store,
    queue: queue(),
    runner: {} as DockerAgentRunner,
    // The app-level factory also feeds the credential-target picker, which
    // these onboarding tests never reach; callers' fakes only model onboarding,
    // so the extra method is supplied here rather than in every one of them.
    // Object.assign rather than a spread: the fakes are class instances whose
    // methods live on the prototype and would be dropped by spreading.
    gitlabUserClientFactory: (accessToken: string) =>
      Object.assign(factory(accessToken), {
        listMemberGroups: async () => ({ items: [], truncated: false }),
        getGroupMemberAll: async () => undefined,
      }),
    ...(gitlabClient ? { gitlabClient: gitlabClient as never } : {}),
  });
  const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
  const state = new URL(start.headers.location!).searchParams.get("state")!;
  const callback = await app.inject({
    method: "GET",
    url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
    headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
  });
  const sessionCookie = cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");
  return { app, store, sessionCookie, fetcher };
}

function cookieHeader(value: string | string[] | undefined, name?: string): string {
  const cookies = Array.isArray(value) ? value : [String(value ?? "")];
  const cookie = name ? cookies.find((item) => item.startsWith(`${name}=`)) : cookies[0];
  return String(cookie).split(";")[0]!;
}
