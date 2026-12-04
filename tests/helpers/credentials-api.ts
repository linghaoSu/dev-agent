import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";

import type { createServerApp } from "../../apps/server/src/app.ts";
import { createEnforceServerAppWithoutCredentials } from "./enforce-app.ts";
import { ownCredentialSetup } from "./enforce-fixture.ts";
import type { AppConfig } from "../../apps/server/src/config.ts";
import type { ProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { InMemoryStore, type TaskStore } from "../../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../../packages/runner/src/index.ts";

export interface CredentialsAppOptions {
  store?: TaskStore;
  axCredentialDb?: Parameters<typeof createServerApp>[0]["axCredentialDb"];
  axConfirmLoginStopped?: Parameters<typeof createServerApp>[0]["axConfirmLoginStopped"];
  axConfirmProbeStopped?: Parameters<typeof createServerApp>[0]["axConfirmProbeStopped"];
  /** Signed-in GitLab user; `oauth: false` boots the app without OAuth at all. */
  user?: { id: number; username: string };
  oauth?: boolean;
  managers?: string[];
  scope?: string;
  /**
   * Effective project access level per (user, project), served through the
   * same `GET /api/v4/projects/:id` the real `GitLabUserAuth` calls, so the
   * route → GitLabUserAuth → GitLabClient chain stays real. Defaults to 0,
   * i.e. not a member.
   */
  projectAccess?: (userId: number, projectId: string) => number;
  /** Owner-scoped resolver cache seam; the re-enable route invalidates through it. */
  credentialCache?: { invalidateOwner(ownerGitlabUserId: number): void };
  /** Omit PROVIDER_AUTH_DIR entirely, as a deployment that never linked Copilot would. */
  providerAuthDir?: string | undefined;
  /**
   * Extra fetch handlers, tried before the GitLab ones. The copilot device-flow
   * routes talk to github.com, which the GitLab stub would reject outright.
   */
  fetchHandler?: (url: string, init: RequestInit) => Response | undefined;
  /** Only the container-invalidation paths touch it; defaults to an empty object. */
  runner?: Partial<DockerAgentRunner>;
  /** createServerApp refuses enforce without a launch gate. */
  launchGate?: Parameters<typeof createServerApp>[0]["launchGate"];
  /** Per-task proxy token seam; DELETE revokes through it before cleaning up. */
  proxyTaskTokens?: ProxyTaskTokenService;
}

/**
 * Boots the app on a throwaway `CREDENTIALS_ROOT` and signs the named user in.
 * `cleanup` removes the directory, so every test that writes material must
 * call it.
 */
export async function credentialsApp(options: CredentialsAppOptions = {}) {
  const user = options.user ?? { id: 7, username: "alice" };
  const workDir = await mkdtemp(path.join(tmpdir(), "cred-api-"));
  // Whoever is currently completing the OAuth callback, plus every account
  // that has ever logged in on this app. `/api/v4/user` answers from the
  // bearer token rather than from the latest login, so a second `signInAs`
  // does not invalidate the first caller's cookie when the session layer
  // re-verifies it.
  let signingIn = user;
  const byToken = new Map<string, { id: number; username: string }>();
  const tokenFor = (account: { id: number }) => `at-${account.id}`;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const extra = options.fetchHandler?.(url, init);
    if (extra) return extra;
    const bearer = String(
      (init.headers as Record<string, string> | undefined)?.authorization ?? "",
    ).replace(/^Bearer /, "");
    if (url.endsWith("/oauth/token")) {
      byToken.set(tokenFor(signingIn), signingIn);
      return Response.json({
        // The access token carries the identity, so a later call made with it
        // is attributed to the right caller.
        access_token: tokenFor(signingIn),
        refresh_token: "rt",
        expires_in: 7200,
        scope: options.scope ?? "api write_repository",
      });
    }
    if (url.endsWith("/api/v4/user")) {
      const caller = byToken.get(bearer) ?? signingIn;
      return Response.json({ ...caller, name: caller.username });
    }
    const project = /\/api\/v4\/projects\/([^/?]+)$/.exec(url);
    if (project && options.projectAccess) {
      const level = options.projectAccess(
        byToken.get(bearer)?.id ?? -1,
        decodeURIComponent(project[1]!),
      );
      return Response.json({ permissions: { project_access: { access_level: level } } });
    }
    throw new Error(`unexpected request: ${url}`);
  }));
  const config = {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: path.join(workDir, "workspace"),
    defaultBranch: "main",
    providerAuthDir: "providerAuthDir" in options ? options.providerAuthDir : path.join(workDir, "providers"),
    credentialsRoot: path.join(workDir, "credentials"),
    credentialsRootHost: "/host/credentials",
    ...(options.oauth !== false
      ? {
        gitlabOAuthClientId: "client-id",
        gitlabOAuthClientSecret: "client-secret",
        gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
        ...(options.managers ? { agentAuthManagerUsers: options.managers } : {}),
      }
      : {}),
  } as AppConfig;
  const store = options.store ?? new InMemoryStore();
  const queue: TaskQueueAdapter = {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(),
  } as unknown as TaskQueueAdapter;
  // Booted without seeded credentials (enforce-app.ts): these fixtures list and
  // count the credential rows themselves. Marked as their own setup so the app
  // runs on this very object (the returned `config`), not a copy: a test that
  // changes `config` after boot is seen by the app.
  ownCredentialSetup(config);
  const app = await createEnforceServerAppWithoutCredentials({
    config,
    store,
    ...(options.axCredentialDb ? { axCredentialDb: options.axCredentialDb } : {}),
    ...(options.axConfirmLoginStopped ? { axConfirmLoginStopped: options.axConfirmLoginStopped } : {}),
    ...(options.axConfirmProbeStopped ? { axConfirmProbeStopped: options.axConfirmProbeStopped } : {}),
    queue,
    runner: (options.runner ?? {}) as DockerAgentRunner,
    sessions: { setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
    ...(options.launchGate ? { launchGate: options.launchGate } : {}),
    ...(options.credentialCache ? { credentialCache: options.credentialCache } : {}),
    ...(options.proxyTaskTokens ? { proxyTaskTokens: options.proxyTaskTokens } : {}),
  });
  const origin = new URL(config.publicBaseUrl).origin;
  const cookie = options.oauth === false ? "" : await signIn(app);
  return {
    app,
    store,
    config,
    workDir,
    headers: { cookie, origin },
    /**
     * Signs a second GitLab user in on this same running app and returns their
     * session cookie. The token scope stays whatever `credentialsApp` was
     * booted with — a caller cannot accidentally upgrade an `api`-only app to
     * `write_repository` by re-logging in. Existing cookies stay valid, which
     * is what the cross-account isolation cases rely on.
     */
    signInAs: async (next: { id: number; username: string }): Promise<string> => {
      signingIn = next;
      return signIn(app);
    },
    cleanup: async () => {
      await app.close();
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

async function signIn(app: Awaited<ReturnType<typeof createServerApp>>): Promise<string> {
  const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
  const state = new URL(start.headers.location!).searchParams.get("state")!;
  const callback = await app.inject({
    method: "GET",
    url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
    headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
  });
  return cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");
}

function cookieHeader(value: string | string[] | undefined, name?: string): string {
  const cookies = Array.isArray(value) ? value : [String(value ?? "")];
  const cookie = name ? cookies.find((item) => item.startsWith(`${name}=`)) : cookies[0];
  return String(cookie).split(";")[0]!;
}

/** Keys that must never reach a client, whatever the route. */
export function expectNoSecrets(payload: string): void {
  for (const key of ["storageDir", "fingerprint", "verificationCode", "encryptedMaterial"]) {
    if (payload.includes(`"${key}"`)) throw new Error(`response leaked ${key}`);
  }
  if (/sk-|eyJ|ghu_/.test(payload)) throw new Error("response leaked credential material");
}
