import { vi } from "vitest";

import { type ServerAppDependencies } from "../../apps/server/src/app.ts";
import { createEnforceServerAppWithoutCredentials } from "./enforce-app.ts";
import type { AppConfig } from "../../apps/server/src/config.ts";
import type { CredentialBindingGitLab } from "../../apps/server/src/http/credential-bindings.ts";
import type { ProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import type { DockerAgentRunner } from "../../packages/runner/src/index.ts";
import { config, queue } from "./gitlab-project-connect.ts";

export const SIGNED_IN_USER_ID = 42;
export const SIGNED_IN_USERNAME = "alice";

export type AccessLevelStub = (userId: number, ref: string | number) => number | "unavailable";

export interface BindingAppOptions {
  overrides?: Partial<AppConfig>;
  /** Effective access level per project ref; defaults to 0 (not a member). */
  projectAccess?: AccessLevelStub;
  groupAccess?: AccessLevelStub;
  gitlab?: CredentialBindingGitLab;
  /** Per-task proxy token seam; unbind revokes through it. */
  proxyTaskTokens?: ProxyTaskTokenService;
  copilotAuth?: ServerAppDependencies["copilotAuth"];
}

/**
 * Boots the app with OAuth on, completes a login as `alice` (id 42) and swaps
 * the two membership probes for stubs so tests can drive exact access levels.
 */
export async function bindingApp(options: BindingAppOptions = {}) {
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
    if (url.endsWith("/api/v4/user")) {
      return Response.json({ id: SIGNED_IN_USER_ID, username: SIGNED_IN_USERNAME, name: "Alice" });
    }
    throw new Error(`unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const store = new InMemoryStore();
  const projectAccessLevel = vi.fn(async (user: { id: number }, projectId: number | string) =>
    options.projectAccess?.(user.id, projectId) ?? 0);
  const groupAccessLevel = vi.fn(async (user: { id: number }, groupPath: string) =>
    options.groupAccess?.(user.id, groupPath) ?? 0);
  const gitlab: CredentialBindingGitLab = options.gitlab ?? {
    getProject: async (projectId) => ({
      id: Number(projectId),
      path_with_namespace: `fe/project-${projectId}`,
    }),
  };
  const gitlabUserClientFactory = vi.fn(() => gitlab);
  const appConfig = config(options.overrides);
  const userAuth = new GitLabUserAuth(appConfig, store);
  const projectAccessWithPath = async (user: { id: number }, projectId: string) => ({
    level: await projectAccessLevel(user, projectId),
    path: (await gitlab.getProject(projectId)).path_with_namespace,
  });
  Object.assign(userAuth, { projectAccessLevel, projectAccessWithPath, groupAccessLevel });
  const app = await createEnforceServerAppWithoutCredentials({
    config: appConfig,
    store,
    queue: queue(),
    runner: {} as DockerAgentRunner,
    userAuth,
    gitlabUserClientFactory: gitlabUserClientFactory as never,
    ...(options.proxyTaskTokens ? { proxyTaskTokens: options.proxyTaskTokens } : {}),
    ...(options.copilotAuth ? { copilotAuth: options.copilotAuth } : {}),
  });

  const origin = new URL(appConfig.publicBaseUrl).origin;
  // A deployment without OAuth has no login flow to run; the binding routes
  // must refuse it before any session exists.
  if (!userAuth.enabled) {
    return { app, store, cookie: "", headers: { origin }, projectAccessLevel, groupAccessLevel, gitlabUserClientFactory };
  }
  const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
  const state = new URL(start.headers.location!).searchParams.get("state")!;
  const callback = await app.inject({
    method: "GET",
    url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
    headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
  });
  const cookie = cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");
  // Mutating requests go through the same-origin cookie check, so every
  // injection needs the origin the app is configured with.
  const headers = { cookie, origin };
  return { app, store, cookie, headers, projectAccessLevel, groupAccessLevel, gitlabUserClientFactory };
}

function cookieHeader(value: string | string[] | undefined, name?: string): string {
  const cookies = Array.isArray(value) ? value : [String(value ?? "")];
  const cookie = name ? cookies.find((item) => item.startsWith(`${name}=`)) : cookies[0];
  return String(cookie).split(";")[0]!;
}
