import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error the ws dependency ships no type declarations in this repo.
import WebSocket from "ws";

import { createEnforceServerAppWithoutCredentials } from "./helpers/enforce-app.ts";
import { InMemoryStore, type AgentCredentialRecord } from "../apps/server/src/store.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { SessionManager } from "../apps/server/src/session.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

/**
 * The HTTP surface of interactive credential login (#82 P2-9): who may reach
 * it, what each refusal answers with, and that the ws route inherits the
 * app-wide cookie gate rather than growing a token of its own.
 */

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "cred-login-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Hands out a different GitLab identity per sign-in and keys later lookups on
 * the access token, so one app instance can hold both the owner's session and a
 * stranger's without either one's later requests reading as the other.
 */
function gitlabFetcherSequence(users: Array<{ id: number; username: string }>): typeof fetch {
  let issued = 0;
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/oauth/token")) {
      const token = `at-${issued}`;
      issued += 1;
      return Response.json({ access_token: token, refresh_token: "rt", expires_in: 7200, scope: "api write_repository" });
    }
    if (url.endsWith("/api/v4/user")) {
      const auth = String(new Headers(init?.headers as HeadersInit).get("authorization") ?? "");
      const index = Number(auth.replace(/^Bearer at-/, "")) || 0;
      const user = users[Math.min(index, users.length - 1)]!;
      return Response.json({ ...user, name: user.username });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
}

function gitlabFetcher(user: { id: number; username: string }): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/oauth/token")) {
      return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 7200, scope: "api write_repository" });
    }
    if (url.endsWith("/api/v4/user")) return Response.json({ ...user, name: user.username });
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
}

let terminations = 0;

class FakeLoginProcess {
  write(): void {}
  async terminate(): Promise<void> {
    terminations += 1;
  }
  on(): this {
    return this;
  }
  off(): this {
    return this;
  }
}

async function createHarness(
  options: { oauth?: boolean; managers?: string[]; credentialsRootHost?: string | undefined; checkAuth?: () => Promise<number> } = {},
) {
  terminations = 0;
  const startInteractiveLogin = vi.fn(() => new FakeLoginProcess() as never);
  const config: AppConfig = {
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
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    providerAuthDir: path.join(workDir, "providers"),
    credentialsRoot: path.join(workDir, "credentials"),
    codexExecutable: "/usr/local/bin/codex",
    codexExecutableHost: "/opt/codex",
    ...("credentialsRootHost" in options
      ? { credentialsRootHost: options.credentialsRootHost }
      : { credentialsRootHost: "/host/credentials" }),
    ...(options.oauth !== false
      ? {
        gitlabOAuthClientId: "client-id",
        gitlabOAuthClientSecret: "client-secret",
        gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
        ...(options.managers ? { agentAuthManagerUsers: options.managers } : {}),
      }
      : {}),
  } as AppConfig;
  const store = new InMemoryStore();
  const queue: TaskQueueAdapter = {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const app = await createEnforceServerAppWithoutCredentials({
    config,
    store,
    queue,
    runner: { startInteractiveLogin, checkAuth: options.checkAuth } as unknown as DockerAgentRunner,
    sessions: { setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
  });
  return {
    app,
    store,
    config,
    startInteractiveLogin,
    terminations: () => terminations,
    close: async () => { await app.close(); },
  };
}

async function signIn(app: Awaited<ReturnType<typeof createHarness>>["app"]): Promise<string> {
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

async function seedCredential(
  harness: Awaited<ReturnType<typeof createHarness>>,
  patch: Partial<AgentCredentialRecord> = {},
): Promise<AgentCredentialRecord> {
  const credential = await harness.store.createCredential({
    agent: "codex",
    method: "oauth",
    label: "alice codex",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    storageDir: "cred1",
    ...patch,
  } as never);
  if (credential.storageDir) {
    const dir = path.join(harness.config.credentialsRoot!, credential.storageDir);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-super-secret" }));
  }
  return credential;
}

const OWNER = { id: 7, username: "alice" };
const HEADERS = (cookie: string) => ({ cookie, origin: "http://localhost:8787" });

async function connectAndAwaitClose(url: string, cookie: string): Promise<{ code: number }> {
  const socket = new WebSocket(url, { headers: { cookie, origin: "http://localhost:8787" } });
  return await new Promise((resolve, reject) => {
    socket.on("close", (code: number) => resolve({ code }));
    socket.on("error", reject);
  });
}

describe("POST /api/credentials/:id/interactive-login", () => {
  it("keeps the owner's login discoverable through verification and removes the resume id after completion", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const checkAuth = vi.fn(async () => 0);
    const harness = await createHarness({ checkAuth });
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);

      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({
        credentialId: credential.id,
        agent: "codex",
        status: "running",
        websocketPath: `/api/credentials/${credential.id}/interactive-login/session?sessionId=${response.json().sessionId}`,
      });
      expect(harness.startInteractiveLogin).toHaveBeenCalledTimes(1);

      const listed = async () => (await harness.app.inject({ url: "/api/credentials", headers: HEADERS(cookie) })).json().credentials;
      expect(await listed()).toMatchObject([{ id: credential.id, resumeLoginId: response.json().sessionId }]);

      // A previous dialog may close after the new attempt started.
      const stale = await harness.app.inject({
        method: "DELETE",
        url: `/api/credentials/${credential.id}/interactive-login?sessionId=previous&abandon=1`,
        headers: HEADERS(cookie),
      });
      expect(stale.statusCode).toBe(204);
      // GET reads it back; DELETE ends it.
      const read = await harness.app.inject({
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });
      expect(read.json()).toMatchObject({ session: { credentialId: credential.id, status: "running", sessionId: response.json().sessionId } });
      // Inspect both endpoints from inside the probe so the original login is still verifying.
      let pending: unknown;
      checkAuth.mockImplementationOnce(async () => {
        const current = await harness.app.inject({ url: `/api/credentials/${credential.id}/interactive-login`, headers: HEADERS(cookie) });
        pending = { session: current.json().session, credentials: await listed() };
        return 0;
      });
      const stopped = await harness.app.inject({
        method: "DELETE",
        url: `/api/credentials/${credential.id}/interactive-login?sessionId=${response.json().sessionId}`,
        headers: HEADERS(cookie),
      });
      expect(stopped.statusCode).toBe(204);
      expect(pending).toMatchObject({
        session: { status: "verifying", sessionId: response.json().sessionId },
        credentials: [{ id: credential.id, resumeLoginId: response.json().sessionId }],
      });
      expect(checkAuth).toHaveBeenCalledTimes(1);
      expect((await listed())[0]).not.toHaveProperty("resumeLoginId");
      const completed = await harness.app.inject({ url: `/api/credentials/${credential.id}/interactive-login`, headers: HEADERS(cookie) });
      expect(completed.json().session).toMatchObject({ status: "closed", sessionId: response.json().sessionId, verified: { ok: true } });
    } finally {
      await harness.close();
    }
  });

  /** `?abandon=1` is the 「放弃登录」 button: teardown, but no probe. */
  it("abandons via DELETE ?abandon=1 and reports login_abandoned on the next GET", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      const started = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });
      expect(started.statusCode).toBe(201);
      const stopped = await harness.app.inject({
        method: "DELETE",
        url: `/api/credentials/${credential.id}/interactive-login?abandon=1`,
        headers: HEADERS(cookie),
      });
      expect(stopped.statusCode).toBe(204);
      expect(harness.terminations()).toBe(1);
      const read = await harness.app.inject({
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });
      expect(read.json()).toMatchObject({
        session: { status: "closed", verified: { ok: false, code: "login_abandoned" } },
      });
    } finally {
      await harness.close();
    }
  });

  /**
   * Same 404 for "not yours" as for "does not exist", `AGENT_AUTH_MANAGER_USERS`
   * included: a 403 would let anyone enumerate which credential ids exist.
   */
  it("answers 404 for a non-owner, administrators included", async () => {
    for (const managers of [undefined, ["mallory"]]) {
      vi.stubGlobal("fetch", gitlabFetcher({ id: 99, username: "mallory" }));
      const harness = await createHarness(managers ? { managers } : {});
      try {
        const credential = await seedCredential(harness);
        const cookie = await signIn(harness.app);
        const response = await harness.app.inject({
          method: "POST",
          url: `/api/credentials/${credential.id}/interactive-login`,
          headers: HEADERS(cookie),
        });
        expect(response.statusCode).toBe(404);
        expect(harness.startInteractiveLogin).not.toHaveBeenCalled();
      } finally {
        await harness.close();
      }
      vi.unstubAllGlobals();
    }
  });

  it("answers 503 oauth_required on a deployment without OAuth", async () => {
    const harness = await createHarness({ oauth: false });
    try {
      const credential = await seedCredential(harness);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "oauth_required" });
    } finally {
      await harness.close();
    }
  });

  it.each([
    ["apikey", { method: "apikey" }],
    ["copilot", { method: "copilot", agent: undefined }],
  ] as const)("refuses a %s credential with method_not_supported", async (_name, patch) => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness, patch as Partial<AgentCredentialRecord>);
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: "method_not_supported" });
    } finally {
      await harness.close();
    }
  });

  it("refuses a disabled credential with credential_disabled", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness, { disabledReason: "owner_blocked" });
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: "credential_disabled" });
    } finally {
      await harness.close();
    }
  });

  it("names the missing variable when CREDENTIALS_ROOT_HOST is unset", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness({ credentialsRootHost: undefined });
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "credentials_root_host_unset" });
      expect(response.json().error).toContain("CREDENTIALS_ROOT_HOST");
      expect(harness.startInteractiveLogin).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("answers 409 login_in_progress for a second start on the same credential", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      const url = `/api/credentials/${credential.id}/interactive-login`;
      const first = await harness.app.inject({ method: "POST", url, headers: HEADERS(cookie) });
      const second = await harness.app.inject({ method: "POST", url, headers: HEADERS(cookie) });

      expect(first.statusCode).toBe(201);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: "login_in_progress" });
      expect(harness.startInteractiveLogin).toHaveBeenCalledTimes(1);
    } finally {
      await harness.close();
    }
  });
});

describe("deleting a credential mid-login", () => {
  /**
   * The row and its directory go away; without an explicit abort the container
   * keeps the RW bind mount of a directory that was just `rm -rf`'d and writes
   * auth files into the resulting ghost inode until its own timeout.
   */
  it("stops the running login container", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      const started = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });
      expect(started.statusCode).toBe(201);

      const deleted = await harness.app.inject({
        method: "DELETE",
        url: `/api/credentials/${credential.id}`,
        headers: HEADERS(cookie),
      });
      expect(deleted.statusCode).toBe(204);
      expect(harness.terminations()).toBe(1);
    } finally {
      await harness.close();
    }
  });
});

describe("interactive-login ws handshake gating", () => {
  /**
   * The path carries no `?token=` exemption, so it falls into
   * `isGitLabUserProtectedRoute`'s default `/api/` branch and the app-wide
   * preValidation answers 401 before any ws code runs. This socket can drive a
   * container RW-mounting plaintext credentials; a cookie is the only way in.
   */
  it("rejects an unauthenticated handshake with a plain 401, not a ws close code", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness);
      const response = await harness.app.inject({
        url: `/api/credentials/${credential.id}/interactive-login/session`,
        headers: { upgrade: "websocket", connection: "Upgrade" },
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await harness.close();
    }
  });

  /**
   * The GET handshake does not require write scope — a read-only owner may
   * watch a terminal they already started — while starting and stopping one
   * does, by the generic non-GET rule.
   */
  it("does not demand write scope for the GET handshake", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 7200, scope: "read_api" });
      }
      if (url.endsWith("/api/v4/user")) return Response.json({ ...OWNER, name: OWNER.username });
      throw new Error(`unexpected request: ${url}`);
    }) as unknown as typeof fetch);
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);

      // POST needs write scope and is refused for this read-only session…
      const post = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });
      expect(post.statusCode).toBe(403);

      // …while the handshake gets past scope checking and into the ws handler,
      // which has no live session to attach to.
      const handshake = await harness.app.inject({
        url: `/api/credentials/${credential.id}/interactive-login/session`,
        headers: { ...HEADERS(cookie), upgrade: "websocket", connection: "Upgrade" },
      });
      expect(handshake.statusCode).not.toBe(403);
      expect(handshake.statusCode).not.toBe(401);
    } finally {
      await harness.close();
    }
  });

  /**
   * A real upgrade, not `inject`: the non-owner refusal is a ws close code, and
   * `inject` cannot perform the handshake that produces one. This is the only
   * end-to-end proof that a second signed-in user cannot reach the terminal of
   * somebody else's credential.
   */
  it("closes a signed-in non-owner's handshake with 4403", async () => {
    vi.stubGlobal("fetch", gitlabFetcherSequence([OWNER, { id: 99, username: "mallory" }]));
    const harness = await createHarness();
    let address: string | undefined;
    try {
      const credential = await seedCredential(harness);
      const ownerCookie = await signIn(harness.app);
      const strangerCookie = await signIn(harness.app);
      expect(ownerCookie).not.toBe(strangerCookie);

      const started = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(ownerCookie),
      });
      expect(started.statusCode).toBe(201);

      address = await harness.app.listen({ host: "127.0.0.1", port: 0 });
      const closure = await connectAndAwaitClose(
        `${address.replace("http", "ws")}/api/credentials/${credential.id}/interactive-login/session`,
        strangerCookie,
      );
      expect(closure.code).toBe(4403);
    } finally {
      await harness.close();
    }
  });

  it("lets the owner's own handshake through to the terminal", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/interactive-login`,
        headers: HEADERS(cookie),
      });

      const address = await harness.app.listen({ host: "127.0.0.1", port: 0 });
      const socket = new WebSocket(
        `${address.replace("http", "ws")}/api/credentials/${credential.id}/interactive-login/session`,
        { headers: { cookie, origin: "http://localhost:8787" } },
      );
      const opened = await new Promise<boolean>((resolve) => {
        socket.on("open", () => resolve(true));
        socket.on("close", () => resolve(false));
        socket.on("error", () => resolve(false));
      });
      expect(opened).toBe(true);
      socket.close();
    } finally {
      await harness.close();
    }
  });
});
