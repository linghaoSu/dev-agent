import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEnforceServerAppWithoutCredentials } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { GitLabUserAuth } from "../apps/server/src/http/gitlab-user-auth.ts";
import { modelRequestReceipt, usageTaskRef } from "../apps/server/src/model-request.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { GitLabUserCredential } from "../apps/server/src/store.ts";
import { encrypt } from "../apps/server/src/token-cipher.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("GitLab OAuth user boundary", () => {
  it("requests the single write scope and lets old read-only credentials reauthorize through the same entry", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({
          access_token: "plain-access-token",
          refresh_token: "plain-refresh-token",
          expires_in: 7200,
          scope: "read_api",
        });
      }
      if (url.endsWith("/api/v4/user")) {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer plain-access-token");
        expect(new Headers(init?.headers).has("private-token")).toBe(false);
        return Response.json({ id: 42, username: "alice", name: "Alice", avatar_url: "https://gitlab.example/avatar.png", web_url: "https://gitlab.example/alice" });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const store = new InMemoryStore();
    const startApp = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store,
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    const app = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store,
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const start = await startApp.inject({ method: "GET", url: "/api/auth/gitlab/start?returnTo=%2Ftasks" });
      expect(start.statusCode).toBe(302);
      const authorize = new URL(start.headers.location!);
      expect(authorize.searchParams.get("scope")).toBe("api write_repository");
      const state = authorize.searchParams.get("state")!;
      const stateCookie = cookieHeader(start.headers["set-cookie"]);
      expect(String(start.headers["set-cookie"])).toContain("HttpOnly");
      expect(String(start.headers["set-cookie"])).toContain("Secure");

      const callback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
        headers: { cookie: stateCookie },
      });
      expect(callback.statusCode).toBe(302);
      expect(callback.headers.location).toBe("/tasks");
      const callbackCookies = Array.isArray(callback.headers["set-cookie"])
        ? callback.headers["set-cookie"]
        : [callback.headers["set-cookie"]];
      expect(callbackCookies.every((value) => String(value).includes("Secure"))).toBe(true);
      // A session cookie without Max-Age dies with the browser window; the
      // default keeps a weekly user logged in across restarts for 30 days.
      const rawSessionCookie = callbackCookies.map(String).find((value) => value.startsWith("ci_agent_gitlab_session="));
      expect(rawSessionCookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
      const sessionCookie = cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");
      const selector = decodeURIComponent(sessionCookie.split("=")[1]!);
      const credential = await store.getGitLabUserCredentialBySelectorHash(createHash("sha256").update(selector).digest("hex"));
      expect(credential).toMatchObject({ gitlabUserId: 42, username: "alice", scopes: ["read_api"] });
      expect(credential?.encryptedAccessToken).not.toContain("plain-access-token");
      expect(credential?.encryptedRefreshToken).not.toContain("plain-refresh-token");

      const me = await app.inject({ method: "GET", url: "/api/auth/gitlab/me", headers: { cookie: sessionCookie } });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({
        user: { id: 42, username: "alice" },
        docsUrl: "https://docs.example.test/guide",
        canWrite: false,
      });
      expect(me.body).not.toContain("plain-access-token");

      const rejectedOrigin = await app.inject({
        method: "POST",
        url: "/api/tasks/unknown/cancel",
        headers: { cookie: sessionCookie, origin: "https://evil.example" },
      });
      expect(rejectedOrigin.statusCode).toBe(403);
      expect(rejectedOrigin.json()).toEqual({ error: "GitLab origin rejected" });

      const write = await app.inject({
        method: "POST",
        url: "/api/tasks/unknown/cancel",
        headers: { cookie: sessionCookie, origin: config().publicBaseUrl },
      });
      expect(write.statusCode).toBe(403);
      expect(write.json()).toEqual({
        error: "GitLab write authorization required",
        upgradeUrl: "/api/auth/gitlab/start?returnTo=%2Fapi%2Ftasks%2Funknown%2Fcancel",
      });

      // review-view-design §20.8: recording a view's first open is a reader's
      // action — a read-only session gets through the scope hook to the
      // route's own Reporter gate (an unknown view: 404), not a write refusal.
      const readerPost = await app.inject({
        method: "POST",
        url: "/api/review-views/unknown/opened",
        headers: { cookie: sessionCookie, origin: config().publicBaseUrl },
      });
      expect(readerPost.statusCode).toBe(404);
      expect(readerPost.json()).toEqual({ error: "review_view_not_found" });
      const readerPostForeign = await app.inject({
        method: "POST",
        url: "/api/review-views/unknown/opened",
        headers: { cookie: sessionCookie, origin: "https://evil.example" },
      });
      expect(readerPostForeign.statusCode).toBe(403);
      // §20.5: starting a view on its first open is the same kind of reader's POST.
      const readerStart = await app.inject({
        method: "POST",
        url: "/api/review-views/unknown/start",
        headers: { cookie: sessionCookie, origin: config().publicBaseUrl },
      });
      expect(readerStart.statusCode).toBe(404);
      expect(readerStart.json()).toEqual({ error: "review_view_not_found" });

      const rejectedLogout = await app.inject({
        method: "POST",
        url: "/api/auth/gitlab/logout",
        headers: { cookie: sessionCookie, origin: "https://evil.example" },
      });
      expect(rejectedLogout.statusCode).toBe(403);
      await expect(store.getGitLabUserCredential(42)).resolves.toBeDefined();

      const replay = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-2&state=${encodeURIComponent(state)}`,
      });
      expect(replay.statusCode).toBe(400);
    } finally {
      await Promise.all([startApp.close(), app.close()]);
    }
  });

  it("rejects non-canonical and incorrectly sized OAuth encryption keys", () => {
    const invalidKeys = [
      "secret",
      Buffer.alloc(31, 7).toString("base64"),
      Buffer.alloc(33, 7).toString("base64"),
      Buffer.alloc(32, 7).toString("base64url"),
    ];
    for (const key of invalidKeys) {
      expect(() => new GitLabUserAuth(
        config({ gitlabUserTokenEncryptionKey: key }),
        new InMemoryStore(),
      )).toThrow("GITLAB_USER_TOKEN_ENCRYPTION_KEY must be a Base64-encoded 32-byte value");
    }
    expect(() => new GitLabUserAuth(config(), new InMemoryStore())).not.toThrow();
    expect(() => new GitLabUserAuth(
      config({
        gitlabOAuthClientId: undefined,
        gitlabOAuthClientSecret: undefined,
        gitlabUserTokenEncryptionKey: undefined,
      }),
      new InMemoryStore(),
    )).not.toThrow();
  });

  it("stays constructible and disabled when no OAuth variable is configured", () => {
    const auth = new GitLabUserAuth(unconfigured(), new InMemoryStore());
    expect(auth.enabled).toBe(false);
    expect(() => auth.start({ query: {} } as never, {} as never)).toThrow("GitLab OAuth is not configured");
  });

  // Mirrors the e2e stack (deploy/docker-compose.e2e.yml deliberately leaves the
  // three OAuth variables unset): the server must boot, answer /healthz and serve
  // the unauthenticated operator API without ever reaching the encryption key.
  it("boots and serves the operator API on a real listener with no OAuth configured", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(taskInput(123, "no-oauth"));
    const app = await createEnforceServerAppWithoutCredentials({
      config: unconfigured(),
      store,
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const { port } = app.server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;

      const health = await fetch(`${base}/healthz`);
      expect(health.status).toBe(200);
      await expect(health.json()).resolves.toEqual({ ok: true });

      const list = await fetch(`${base}/api/tasks`);
      expect(list.status).toBe(200);
      const body = await list.json() as { tasks: Array<{ id: string }> };
      expect(body.tasks.map((item) => item.id)).toEqual([task.id]);

      // Unchanged pre-existing behaviour: the route stays registered and
      // assertEnabled rejects before any key lookup, so the failure still names
      // OAuth rather than the encryption key.
      const start = await fetch(`${base}/api/auth/gitlab/start`, { redirect: "manual" });
      expect(start.status).toBe(500);
      expect(await start.text()).not.toContain("GITLAB_USER_TOKEN_ENCRYPTION_KEY");
    } finally {
      await app.close();
    }
  });

  it("reuses verification only for preview polls with a present and unchanged OAuth credential", async () => {
    const store = new InMemoryStore();
    const credential = credentialFixture();
    await store.upsertGitLabUserCredential(credential);
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://gitlab.example/api/v4/user");
      expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer (plain|replacement)-access-token$/);
      return Response.json({ id: 42, username: "alice" });
    });
    vi.stubGlobal("fetch", fetcher);
    const auth = new GitLabUserAuth(config(), store);
    const request = { headers: { cookie: "ci_agent_gitlab_session=session-selector" } } as Parameters<GitLabUserAuth["authenticate"]>[0];
    await expect(auth.authenticate(request, { previewFrame: true })).resolves.toMatchObject({ id: 42 });
    await expect(auth.authenticate(request, { previewFrame: true })).resolves.toMatchObject({ id: 42 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(auth.authenticate(request)).resolves.toMatchObject({ id: 42 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await store.upsertGitLabUserCredential({
      ...credential,
      encryptedAccessToken: encrypt("replacement-access-token", Buffer.alloc(32, 7)),
    });
    await expect(auth.authenticate(request, { previewFrame: true })).resolves.toMatchObject({ accessToken: "replacement-access-token" });
    expect(fetcher).toHaveBeenCalledTimes(3);
    await store.deleteGitLabUserCredential(42, credential.selectorHash);
    await expect(auth.authenticate(request, { previewFrame: true })).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("deduplicates concurrent user verifications and retries once on a transient upstream 503", async () => {
    const store = new InMemoryStore();
    await store.upsertGitLabUserCredential(credentialFixture());
    let calls = 0;
    const fetcher = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response("service unavailable", { status: 503 });
      return Response.json({ id: 42, username: "alice" });
    });
    vi.stubGlobal("fetch", fetcher);
    const auth = new GitLabUserAuth(config(), store);
    const request = { headers: { cookie: "ci_agent_gitlab_session=session-selector" } } as Parameters<GitLabUserAuth["authenticate"]>[0];

    const results = await Promise.all([
      auth.authenticate(request),
      auth.authenticate(request),
      auth.authenticate(request),
    ]);
    expect(results.map((item) => item?.id)).toEqual([42, 42, 42]);
    // All 3 concurrent requests share one in-flight verification: 1 failed (503) + 1 retry (200) = 2 total fetches
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("fails closed instead of deleting credentials when the encryption key is missing", async () => {
    const store = new InMemoryStore();
    await store.upsertGitLabUserCredential(credentialFixture());
    const deleteCredential = vi.spyOn(store, "deleteGitLabUserCredential");
    const auth = new GitLabUserAuth(unconfigured(), store);

    const error = await auth.authenticateUserId(42).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(`${(error as Error).message} ${(error as Error & { cause?: Error }).cause?.message ?? ""}`)
      .toContain("GITLAB_USER_TOKEN_ENCRYPTION_KEY");
    expect((error as Error).constructor.name).toBe("GitLabUserAuthUnavailableError");
    expect((error as Error).name).not.toBe("InvalidCredentialError");
    expect(deleteCredential).not.toHaveBeenCalled();
    await expect(store.getGitLabUserCredential(42)).resolves.toBeDefined();
  });

  it("still completes the local logout when the encryption key is missing", async () => {
    const store = new InMemoryStore();
    await store.upsertGitLabUserCredential(credentialFixture());
    const auth = new GitLabUserAuth(unconfigured(), store);
    const reply = { header: vi.fn(() => reply), code: vi.fn(() => reply), send: vi.fn(() => reply) };

    await auth.logout(
      { headers: { cookie: `ci_agent_gitlab_session=${encodeURIComponent("session-selector")}` } } as never,
      reply as never,
    );

    expect(reply.code).toHaveBeenCalledWith(204);
    await expect(store.getGitLabUserCredential(42)).resolves.toBeUndefined();
  });

  it("never decrypts stored credentials without a configured key (no fallback key)", async () => {
    // What routing every use through requireKey() protects: with no key there
    // is no fallback (a zero key, an empty buffer) that could still open a
    // stored credential. Seeded with the module's own cipher under an all-zero
    // key — exactly what an `alloc(32)` fallback would decrypt.
    const store = new InMemoryStore();
    const zeroKey = Buffer.alloc(32);
    await store.upsertGitLabUserCredential({
      ...credentialFixture(),
      encryptedAccessToken: encrypt("zero-key-access-token", zeroKey),
      encryptedRefreshToken: encrypt("zero-key-refresh-token", zeroKey),
    });
    const fetcher = vi.fn(async () => Response.json({}));
    const auth = new GitLabUserAuth(unconfigured(), store, fetcher as unknown as typeof fetch);

    await expect(auth.storedAccessToken(42)).resolves.toBeUndefined();
    const outcome = await auth.authenticateUserId(42).catch((error: unknown) => error);
    expect(JSON.stringify(outcome ?? null)).not.toContain("zero-key-access-token");
    // Nothing reached GitLab with a token decrypted by some fallback key.
    for (const call of fetcher.mock.calls as unknown[][]) {
      expect(JSON.stringify(call)).not.toContain("zero-key-");
    }
  });

  it("allows the OAuth state and session cookies over a configured HTTP public URL", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 7200,
          scope: "read_api",
        });
      }
      if (url.endsWith("/api/v4/user")) return Response.json({ id: 42, username: "alice" });
      throw new Error(`unexpected request: ${url}`);
    }));
    const app = await createEnforceServerAppWithoutCredentials({
      config: config({ publicBaseUrl: "http://ci-agent.example" }),
      store: new InMemoryStore(),
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      expect(String(start.headers["set-cookie"])).not.toContain("Secure");
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const callback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
      });
      expect(callback.statusCode).toBe(302);
      expect(String(callback.headers["set-cookie"])).not.toContain("Secure");
    } finally {
      await app.close();
    }
  });

  it("keeps credentials for temporary GitLab failures and deletes invalid grants", async () => {
    let userStatus = 200;
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        const grantType = new URLSearchParams(String(init?.body)).get("grant_type");
        if (grantType === "refresh_token") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 7200,
          scope: "read_api",
        });
      }
      if (url.endsWith("/api/v4/user")) {
        return userStatus === 200
          ? Response.json({ id: 42, username: "alice" })
          : new Response("unavailable", { status: userStatus });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const store = new InMemoryStore();
    const app = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store,
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const callback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
      });
      const sessionCookie = cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");

      userStatus = 500;
      const unavailable = await app.inject({
        method: "GET",
        url: "/api/auth/gitlab/me",
        headers: { cookie: sessionCookie },
      });
      expect(unavailable.statusCode).toBe(503);
      await expect(store.getGitLabUserCredential(42)).resolves.toBeDefined();

      userStatus = 401;
      const invalid = await app.inject({
        method: "GET",
        url: "/api/auth/gitlab/me",
        headers: { cookie: sessionCookie },
      });
      expect(invalid.statusCode).toBe(401);
      await expect(store.getGitLabUserCredential(42)).resolves.toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("runs local logout cleanup before revoke and deletes conditionally when GitLab is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 7200,
          scope: "read_api",
        });
      }
      if (url.endsWith("/api/v4/user")) return Response.json({ id: 42, username: "alice" });
      throw new Error(`unexpected request: ${url}`);
    }));
    const store = new InMemoryStore();
    const app = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store,
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
    const state = new URL(start.headers.location!).searchParams.get("state")!;
    const callback = await app.inject({
      method: "GET",
      url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
      headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
    });
    await app.close();

    const sessionCookie = cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");
    const order: string[] = [];
    const auth = new GitLabUserAuth(config(), store, vi.fn(async () => {
      order.push("revoke");
      throw new Error("GitLab unavailable");
    }));
    const replyMethods = {
      header: vi.fn(),
      code: vi.fn(),
      send: vi.fn(),
    };
    const reply = replyMethods as unknown as Parameters<GitLabUserAuth["logout"]>[1];
    replyMethods.header.mockReturnValue(reply);
    replyMethods.code.mockReturnValue(reply);
    replyMethods.send.mockReturnValue(reply);

    await auth.logout(
      { headers: { cookie: sessionCookie } } as Parameters<GitLabUserAuth["logout"]>[0],
      reply,
      async (gitlabUserId) => {
        expect(gitlabUserId).toBe(42);
        order.push("close");
      },
    );

    expect(order).toEqual(["close", "revoke", "revoke"]);
    await expect(store.getGitLabUserCredential(42)).resolves.toBeUndefined();
    expect(reply.code).toHaveBeenCalledWith(204);
  });

  it("sends a PKCE challenge and revokes both tokens with type hints on logout", async () => {
    const revocations: URLSearchParams[] = [];
    let codeChallenge: string | undefined;
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        const body = new URLSearchParams(String(init?.body));
        const verifier = body.get("code_verifier") ?? "";
        expect(createHash("sha256").update(verifier).digest("base64url")).toBe(codeChallenge);
        return Response.json({
          access_token: "plain-access-token",
          refresh_token: "plain-refresh-token",
          expires_in: 7200,
          scope: "read_api",
        });
      }
      if (url.endsWith("/oauth/revoke")) {
        revocations.push(new URLSearchParams(String(init?.body)));
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/api/v4/user")) return Response.json({ id: 42, username: "alice" });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const store = new InMemoryStore();
    const app = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store,
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const authorize = new URL(start.headers.location!);
      expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
      codeChallenge = authorize.searchParams.get("code_challenge") ?? undefined;
      expect(codeChallenge).toBeTruthy();
      const state = authorize.searchParams.get("state")!;
      const callback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
      });
      expect(callback.statusCode).toBe(302);

      const sessionCookie = cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");
      const logout = await app.inject({
        method: "POST",
        url: "/api/auth/gitlab/logout",
        headers: { cookie: sessionCookie, origin: config().publicBaseUrl },
      });
      expect(logout.statusCode).toBe(204);
      expect(revocations.map((body) => [body.get("token"), body.get("token_type_hint")])).toEqual([
        ["plain-access-token", "access_token"],
        ["plain-refresh-token", "refresh_token"],
      ]);
      await expect(store.getGitLabUserCredential(42)).resolves.toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("returns 502 when the authorization code exchange fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    const app = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store: new InMemoryStore(),
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const callback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=bad-code&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
      });
      expect(callback.statusCode).toBe(502);
      expect(callback.json()).toEqual({ error: "GitLab OAuth token exchange failed" });
    } finally {
      await app.close();
    }
  });

  it("rejects tampered, mismatched, and expired state and bounds return paths", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({
          access_token: "plain-access-token",
          refresh_token: "plain-refresh-token",
          expires_in: 7200,
          scope: "read_api",
        });
      }
      if (url.endsWith("/api/v4/user")) return Response.json({ id: 42, username: "alice" });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const app = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store: new InMemoryStore(),
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start?returnTo=%2Ftasks" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const tampered = `${state[0] === "a" ? "b" : "a"}${state.slice(1)}`;
      const tamperedCallback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(tampered)}`,
        headers: { cookie: `ci_agent_oauth_state=${encodeURIComponent(tampered)}` },
      });
      expect(tamperedCallback.statusCode).toBe(400);

      const mismatchedCallback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
        headers: { cookie: "ci_agent_oauth_state=different" },
      });
      expect(mismatchedCallback.statusCode).toBe(400);

      const now = Date.now();
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
      const expiringStart = await app.inject({ method: "GET", url: "/api/auth/gitlab/start?returnTo=%2Ftasks" });
      const expiringState = new URL(expiringStart.headers.location!).searchParams.get("state")!;
      nowSpy.mockReturnValue(now + 600_001);
      const expiredCallback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(expiringState)}`,
        headers: { cookie: cookieHeader(expiringStart.headers["set-cookie"]) },
      });
      expect(expiredCallback.statusCode).toBe(400);
      expect(fetcher).not.toHaveBeenCalled();
      nowSpy.mockRestore();

      const longReturnTo = `/${"a".repeat(2_049)}`;
      const boundedStart = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/start?returnTo=${encodeURIComponent(longReturnTo)}`,
      });
      const boundedState = new URL(boundedStart.headers.location!).searchParams.get("state")!;
      expect(boundedState.length).toBeLessThan(512);
      const boundedCallback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-2&state=${encodeURIComponent(boundedState)}`,
        headers: { cookie: cookieHeader(boundedStart.headers["set-cookie"]) },
      });
      expect(boundedCallback.statusCode).toBe(302);
      expect(boundedCallback.headers.location).toBe("/");

      const mrUrl = "https://gitlab.example/group/project/-/merge_requests/60";
      const mrStart = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/start?returnTo=${encodeURIComponent(mrUrl)}`,
      });
      const mrState = new URL(mrStart.headers.location!).searchParams.get("state")!;
      const mrCallback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-3&state=${encodeURIComponent(mrState)}`,
        headers: { cookie: cookieHeader(mrStart.headers["set-cookie"]) },
      });
      expect(mrCallback.statusCode).toBe(302);
      expect(mrCallback.headers.location).toBe(mrUrl);

      const externalStart = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/start?returnTo=${encodeURIComponent("https://evil.example/phish")}`,
      });
      const externalState = new URL(externalStart.headers.location!).searchParams.get("state")!;
      const externalCallback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-4&state=${encodeURIComponent(externalState)}`,
        headers: { cookie: cookieHeader(externalStart.headers["set-cookie"]) },
      });
      expect(externalCallback.statusCode).toBe(302);
      expect(externalCallback.headers.location).toBe("/");
    } finally {
      await app.close();
    }
  });

  it("sends anonymous browser navigations to /web pages through OAuth and back, but keeps 401 for fetches", async () => {
    const app = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store: new InMemoryStore(),
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const navigation = await app.inject({
        method: "GET",
        url: "/web/plannotator/artifact-1/?foo=bar",
        headers: { accept: "text/html,application/xhtml+xml", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      });
      expect(navigation.statusCode).toBe(302);
      expect(navigation.headers.location).toBe(
        `/api/auth/gitlab/start?returnTo=${encodeURIComponent("/web/plannotator/artifact-1/?foo=bar")}`,
      );

      // The page's own API calls and the console's fetches must still see a
      // JSON 401 so their clients can react instead of following a redirect.
      const fetchFromPage = await app.inject({
        method: "GET",
        url: "/web/plannotator/artifact-1/api/plan",
        headers: { accept: "*/*", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
      });
      expect(fetchFromPage.statusCode).toBe(401);
      const api = await app.inject({
        method: "GET",
        url: "/api/tasks",
        headers: { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      });
      expect(api.statusCode).toBe(401);
      const post = await app.inject({
        method: "POST",
        url: "/web/plannotator/artifact-1/actions",
        headers: { accept: "text/html", origin: config().publicBaseUrl },
      });
      expect(post.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("filters projects by Reporter access and requires Developer access for sessions", async () => {
    const accessLevels = new Map([[123, 20], [456, 0]]);
    const failedProjects = new Set<number>();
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
      if (url.endsWith("/api/v4/user")) return Response.json({ id: 42, username: "alice" });
      const projectId = Number(url.match(/\/api\/v4\/projects\/(\d+)$/)?.[1]) ||
        Number(url.match(/\/api\/v4\/projects\/group%2Fproject-(\d+)$/)?.[1]);
      if (projectId) {
        if (failedProjects.has(projectId)) return new Response("unavailable", { status: 500 });
        const accessLevel = accessLevels.get(projectId) ?? 0;
        return Response.json({
          permissions: accessLevel ? { project_access: { access_level: accessLevel } } : null,
        });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const store = new InMemoryStore();
    const project123a = await store.createTask(taskInput(123, "one"));
    await store.createTask(taskInput(123, "two"));
    const project456 = await store.createTask(taskInput(456, "three"));
    const app = await createEnforceServerAppWithoutCredentials({
      config: config(),
      store,
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const start = await app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const callback = await app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code-1&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(start.headers["set-cookie"]) },
      });
      const sessionCookie = cookieHeader(callback.headers["set-cookie"], "ci_agent_gitlab_session");

      const list = await app.inject({ method: "GET", url: "/api/tasks", headers: { cookie: sessionCookie } });
      expect(list.json<{ tasks: Array<{ project: { id: number } }> }>().tasks.map((task) => task.project.id))
        .toEqual([123, 123]);
      expect(fetcher.mock.calls.filter(([input]) => String(input).endsWith("/api/v4/projects/123"))).toHaveLength(1);
      expect(fetcher.mock.calls.filter(([input]) => String(input).endsWith("/api/v4/projects/456"))).toHaveLength(1);

      const hidden = await app.inject({
        method: "GET",
        url: `/api/tasks/${project456.id}`,
        headers: { cookie: sessionCookie },
      });
      expect(hidden.statusCode).toBe(404);

      // The grouped queue is scoped the same way: groups, children, deep-link
      // lookups and the tiles all leave project 456 out.
      const groups = await app.inject({ method: "GET", url: "/api/task-groups", headers: { cookie: sessionCookie } });
      const groupBody = groups.json<{ groups: Array<{ key: string; project: { id: number } }>; statusCounts: { all: number } }>();
      expect(groupBody.groups.map((group) => group.key)).toEqual(["mr:123:1"]);
      expect(groupBody.statusCounts.all).toBe(2);
      const hiddenGroup = await app.inject({
        method: "GET",
        url: "/api/task-groups/mr%3A456%3A1/tasks",
        headers: { cookie: sessionCookie },
      });
      expect(hiddenGroup.statusCode).toBe(404);
      const hiddenLocate = await app.inject({
        method: "GET",
        url: `/api/task-groups/locate?task=${project456.id}`,
        headers: { cookie: sessionCookie },
      });
      expect(hiddenLocate.statusCode).toBe(404);

      // Star filtering runs before counts and pagination, and only for the signed-in account.
      accessLevels.set(789, 20);
      const openUnstarred = await store.createTask(taskInput(789, "unstarred"));
      await store.setProjectStar(73, 789, true);
      const starHeaders = { cookie: sessionCookie, origin: config().publicBaseUrl };
      expect((await app.inject({ method: "GET", url: "/api/project-stars", headers: starHeaders })).json())
        .toEqual({ projectIds: [] });
      const putStar = (projectId: number, starred: boolean) => app.inject({
        method: "PUT", url: `/api/project-stars/${projectId}`, headers: starHeaders, payload: { starred },
      });
      expect((await putStar(456, true)).statusCode).toBe(404);
      expect((await putStar(123, true)).statusCode).toBe(204);
      expect((await putStar(123, true)).statusCode).toBe(204);
      const starred = (await app.inject({ method: "GET", url: "/api/task-groups?scope=starred&limit=1", headers: starHeaders })).json();
      expect(starred.groups.map((group: { key: string }) => group.key)).toEqual(["mr:123:1"]);
      expect(starred.statusCounts.all).toBe(2);
      expect(starred.nextCursor).toBeUndefined();
      expect((await app.inject({ method: "GET", url: `/api/tasks/${openUnstarred.id}`, headers: starHeaders })).statusCode).toBe(200);
      const located = (await app.inject({ method: "GET", url: `/api/task-groups/locate?scope=starred&task=${openUnstarred.id}`, headers: starHeaders })).json();
      expect(located).toMatchObject({ group: null, rowTaskId: openUnstarred.id });
      expect((await putStar(123, false)).statusCode).toBe(204);
      expect((await app.inject({ method: "GET", url: "/api/task-groups?scope=starred", headers: starHeaders })).json().groups)
        .toEqual([]);

      // A dependency-scan batch spans projects (project-profile §2.7.7): it shows with only the
      // rows of readable projects, and its project count and progress count those alone.
      const scanTask = (projectId: number, payload: Record<string, unknown>) => store.createTask({
        trigger: "PROFILE_DEPENDENCY_SCAN",
        project: { id: projectId, pathWithNamespace: `group/project-${projectId}` },
        agent: "codex",
        payload: { profileDependencyScan: payload },
        // As the scan tasks do: one dedupe key per kind, or the store folds them into one task.
        dedupeSuffix: String(payload["kind"]),
      });
      const sweepTask = await scanTask(123, { kind: "manifest-sweep" });
      const ownSymbols = await scanTask(123, { kind: "symbols", batchTaskId: sweepTask.id });
      await store.updateTask(ownSymbols.id, { status: "COMPLETED" });
      await scanTask(456, { kind: "symbols", batchTaskId: sweepTask.id });
      const batchKey = `scan:${sweepTask.id}`;
      const withBatch = (await app.inject({ method: "GET", url: "/api/task-groups", headers: { cookie: sessionCookie } }))
        .json<{ groups: Array<{ key: string; taskCount: number; scanBatch?: { projects: number; completed: number; active: number } }> }>();
      expect(withBatch.groups.find((group) => group.key === batchKey)).toMatchObject({ taskCount: 2, scanBatch: { projects: 1, completed: 1, active: 0 } });
      const batchRows = await app.inject({ method: "GET", url: `/api/task-groups/${encodeURIComponent(batchKey)}/tasks`, headers: { cookie: sessionCookie } });
      expect(batchRows.json<{ tasks: Array<{ task: { project: { id: number } } }> }>().tasks.map((row) => row.task.project.id)).toEqual([123, 123]);

      // Token dashboard is scoped the same way: usage and trigger identities
      // from inaccessible project 456 must not appear.
      await store.addLog(project123a.id, "stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "t-123",
        usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
      })}\n`);
      await store.addLog(project456.id, "stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "t-456",
        usage: { input_tokens: 999, output_tokens: 0, total_tokens: 999 },
      })}\n`);
      const usage = await app.inject({ method: "GET", url: "/api/token-usage", headers: { cookie: sessionCookie } });
      const usageBody = usage.body;
      expect(usage.statusCode).toBe(200);
      expect(usageBody).toContain("group/project-123");
      expect(usageBody).not.toContain("group/project-456");
      // The other project's token count must not leak. Compare numbers, not text: the body's
      // timestamps and ids can contain "999" by chance.
      const numbers: number[] = [];
      JSON.parse(usageBody, (_key, value) => (typeof value === "number" && numbers.push(value), value));
      expect(numbers).not.toContain(999);

      const denied = await app.inject({ method: "GET", url: "/api/token-usage?projectId=456", headers: { cookie: sessionCookie } });
      expect(denied.json().periods.day.total.totalTokens).toBe(0);
      const actor = { ...credentialFixture(), gitlabUserId: 77, username: "usage-actor" };
      await store.upsertGitLabUserCredential(actor);
      const project789 = await store.createTask({
        ...taskInput(789, "four"),
        payload: { providerResolved: { actual: "default", source: "project", credentialId: "credential-private", label: "label-private" } },
        triggerActor: { gitlabUserId: actor.gitlabUserId, username: actor.username },
      });
      accessLevels.set(789, 20);
      await store.addLog(project789.id, "stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "t-789",
        usage: { input_tokens: 30, output_tokens: 0, total_tokens: 30 },
      })}\n`);
      const scoped123 = await app.inject({ method: "GET", url: "/api/token-usage?projectId=123", headers: { cookie: sessionCookie } });
      expect(scoped123.json().periods.day.total.totalTokens).toBe(10);
      const scoped789 = await app.inject({ method: "GET", url: "/api/token-usage?projectId=789", headers: { cookie: sessionCookie } });
      expect(scoped789.json().periods.day.total.totalTokens).toBe(30);
      const range = "from=2020-01-01&to=2099-12-31";
      const ranged = await app.inject({ method: "GET", url: `/api/token-usage?${range}`, headers: { cookie: sessionCookie } });
      expect(ranged.statusCode).toBe(200);
      expect(ranged.json().period.total.totalTokens).toBe(40);
      expect(ranged.json().period.breakdowns.project).toMatchObject([
        { key: "group/project-789", projectId: 789, totalTokens: 30 },
        { key: "group/project-123", projectId: 123, totalTokens: 10 },
      ]);
      const rangedProject = await app.inject({ method: "GET", url: `/api/token-usage?projectId=789&${range}`, headers: { cookie: sessionCookie } });
      expect(rangedProject.statusCode).toBe(200);
      expect(rangedProject.json().period.total.totalTokens).toBe(ranged.json().period.breakdowns.project.find((row: { projectId?: number }) => row.projectId === 789).totalTokens);
      expect(rangedProject.json().period).toMatchObject({ unpricedTokens: 30 });
      expect(rangedProject.json().period).not.toHaveProperty("estimatedCostUsd");
      expect(ranged.body).not.toContain("group/project-456");
      const rangedDenied = await app.inject({ method: "GET", url: `/api/token-usage?projectId=456&${range}`, headers: { cookie: sessionCookie } });
      expect(rangedDenied.json().period.total.totalTokens).toBe(0);
      expect(rangedDenied.json().period.breakdowns.project).toEqual([]);
      const detail = (ref: string, taskId = project789.id) => app.inject({
        method: "GET", url: `/api/token-usage/tasks/${ref}?taskId=${taskId}`, headers: { cookie: sessionCookie },
      });
      const ref = rangedProject.json().topTasks[0].taskRef;
      expect(ref).toBe(usageTaskRef(project789));
      expect((await detail(ref)).json()).toMatchObject({ requestCount: null, sessionStatus: null, sessionRef: null });
      for (const task of [project789, project456]) {
        const dispatchRef = randomUUID();
        await store.recordModelRequest(modelRequestReceipt(task.id, "task_token", 40, {
          result: "processed", responseId: "resp_private", totalTokens: 30,
        }, dispatchRef));
        await store.recordModelRequest({
          id: dispatchRef, taskId: task.id, action: "model_dispatch", source: "system", result: "observed",
          detail: JSON.stringify({ gateway: "task_token", retryCount: 1, expiredAuthorizationCount: 0 }),
        });
        await store.createAuditEvent({
          taskId: task.id, projectId: task.project.id, source: "system",
          action: "execution_failure", result: "model", detail: "model-unavailable",
        });
      }
      const terminal = await store.createSession(project789.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
      await store.bindSessionUser(project789.id, 42, "alice");
      const observed = await detail(ref);
      expect(observed.json()).toMatchObject({
        authorizationSource: "project", sessionStatus: null, sessionRef: null,
        retryCount: 1, expiredAuthorizationCount: 0,
        taskRef: ref, requestCount: 1, failureStage: "model", resources: { queueSlotHeld: false, runnerReceipt: "unconfirmed" },
        requests: [{ outcome: "processed", totalTokens: 30, durationMs: 40 }],
      });
      for (const hidden of [project789.id, actor.username, "resp_private", "group/project-789", "credential-private", "label-private", terminal.id]) {
        expect(observed.body).not.toContain(hidden);
      }
      accessLevels.set(789, 30);
      const own = await detail(ref);
      const { sessionRef } = own.json();
      expect(sessionRef).toMatch(/^[a-f0-9]{16}$/);
      expect(own.json().sessionStatus).toBe("OPEN");
      expect(own.json().requests[0]).not.toHaveProperty("sessionRef");
      expect(own.body).not.toContain(terminal.id);
      const taskSession = await app.inject({ url: `/api/tasks/${project789.id}`, headers: { cookie: sessionCookie } });
      expect(taskSession.json().session).toMatchObject({ id: terminal.id, sessionRef });
      expect(taskSession.body).toContain("model_request");
      expect(taskSession.body).not.toMatch(/model_dispatch|dispatchRef/);
      await store.closeSession(project789.id);
      expect((await detail(ref)).json()).toMatchObject({ sessionStatus: "CLOSED", sessionRef });
      const reopened = await store.createSession(project789.id, "codex", undefined, terminal.expiresAt);
      expect(reopened.id).toBe(terminal.id);
      await store.bindSessionUser(project789.id, 42, "alice");
      const nextOpening = (await detail(ref)).json().sessionRef;
      expect(nextOpening).toMatch(/^[a-f0-9]{16}$/);
      expect(nextOpening).not.toBe(sessionRef);
      await store.closeSession(project789.id);
      await store.createSession(project789.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
      await store.bindSessionUser(project789.id, 77, actor.username);
      expect((await detail(ref)).json()).toMatchObject({ sessionStatus: null, sessionRef: null });
      accessLevels.set(789, 20);
      expect((await detail(usageTaskRef(project456))).statusCode).toBe(404);
      const foreign = await detail(usageTaskRef(project456), project456.id);
      expect(foreign.statusCode).toBe(404);
      expect(foreign.body).toBe((await detail("a".repeat(64))).body);
      const download = () => app.inject({
        method: "GET", url: `/api/token-usage?download=json&${range}`, headers: { cookie: sessionCookie },
      });
      const exported = await download();
      expect(exported.headers["content-disposition"]).toBe('attachment; filename="token-usage.json"');
      expect(exported.headers["cache-control"]).toContain("no-store");
      expect(exported.json().period).toEqual(ranged.json().period);
      expect(exported.body).toContain(actor.username);
      expect(exported.body).not.toContain("group/project-456");
      await store.deleteGitLabUserCredential(actor.gitlabUserId, actor.selectorHash);
      await store.upsertGitLabUserCredential({ ...actor, gitlabUserId: 78 });
      for (const report of [await download(), await app.inject({
        method: "GET", url: "/api/token-usage", headers: { cookie: sessionCookie },
      })]) {
        expect(report.statusCode).toBe(200);
        expect(report.body).not.toContain(actor.username);
        expect(report.json().period?.total.totalTokens ?? report.json().periods.day.total.totalTokens).toBe(40);
      }
      const invalidRange = await app.inject({ method: "GET", url: "/api/token-usage?from=2026-07-23", headers: { cookie: sessionCookie } });
      expect(invalidRange.statusCode).toBe(400);

      const reporterSession = await app.inject({
        method: "POST",
        url: `/api/tasks/${project123a.id}/session/token`,
        headers: { cookie: sessionCookie, origin: config().publicBaseUrl },
      });
      expect(reporterSession.statusCode).toBe(404);

      accessLevels.set(123, 30);
      const developerSession = await app.inject({
        method: "POST",
        url: `/api/tasks/${project123a.id}/session/token`,
        headers: { cookie: sessionCookie, origin: config().publicBaseUrl },
      });
      expect(developerSession.statusCode).toBe(403);

      accessLevels.set(123, 0);
      const revoked = await app.inject({
        method: "GET",
        url: `/api/tasks/${project123a.id}`,
        headers: { cookie: sessionCookie },
      });
      expect(revoked.statusCode).toBe(404);

      failedProjects.add(123);
      const unavailable = await app.inject({
        method: "GET",
        url: `/api/tasks/${project123a.id}`,
        headers: { cookie: sessionCookie },
      });
      expect(unavailable.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe("membership probes issued with the caller's token", () => {
  const user = {
    id: 42,
    username: "alice",
    scopes: ["api", "write_repository"],
    accessToken: "plain-access-token",
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };

  function auth(responder: (url: string, init?: RequestInit) => Promise<Response>) {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
      responder(String(input), init));
    vi.stubGlobal("fetch", fetcher);
    return { auth: new GitLabUserAuth(config(), new InMemoryStore()), fetcher };
  }

  function gitlabError(statusCode: number) {
    return async () => new Response("nope", { status: statusCode });
  }

  it("reads the effective project access level with the caller's bearer token", async () => {
    const { auth: userAuth, fetcher } = auth(async (url, init) => {
      expect(url).toContain("/api/v4/projects/7");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer plain-access-token");
      return Response.json({ permissions: { project_access: { access_level: 30 }, group_access: { access_level: 40 } } });
    });
    expect(await userAuth.projectAccessLevel(user, 7)).toBe(40);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("checks project identity and reuses the same project response for inherited membership", async () => {
    const { auth: userAuth, fetcher } = auth(async url => url.endsWith("/members/all/42")
      ? Response.json({ access_level: 30 })
      : Response.json({ id: 7, path_with_namespace: "fe/team/project", permissions: null }));
    expect(await userAuth.projectAccessWithPath(user, "7")).toEqual({ level: 30, path: "fe/team/project" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]![0]).toBe("https://gitlab.example/api/v4/projects/7");
  });

  it.each([[8, "other/project"], [7, "missing"], [7, "/invalid"]] as const)(
    "does not bind project 7 to a mismatched identity or incomplete path (%s, %s)", async (id, path) => {
      const { auth: userAuth } = auth(async () => Response.json({
        id, path_with_namespace: path, permissions: { project_access: { access_level: 40 } },
      }));
      expect(await userAuth.projectAccessWithPath(user, "7")).toEqual({ level: "unavailable" });
    },
  );

  it("reads the effective group access level and treats a non-member as level zero", async () => {
    const { auth: userAuth } = auth(async (url, init) => {
      expect(url).toContain("/api/v4/groups/fe%2Fplatform/members/all/42");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer plain-access-token");
      return Response.json({ id: 42, access_level: 50 });
    });
    expect(await userAuth.groupAccessLevel(user, "fe/platform")).toBe(50);

    const { auth: noMember } = auth(gitlabError(404));
    expect(await noMember.groupAccessLevel(user, "fe/platform")).toBe(0);
  });

  it("maps 401/403/404 to no access and everything else to unavailable, on both probes", async () => {
    for (const status of [401, 403, 404]) {
      const { auth: userAuth } = auth(gitlabError(status));
      expect(await userAuth.projectAccessLevel(user, 7)).toBe(0);
      expect(await userAuth.groupAccessLevel(user, "fe/platform")).toBe(0);
    }
    for (const status of [500, 502]) {
      const { auth: userAuth } = auth(gitlabError(status));
      expect(await userAuth.projectAccessLevel(user, 7)).toBe("unavailable");
      expect(await userAuth.groupAccessLevel(user, "fe/platform")).toBe("unavailable");
    }
    const { auth: offline } = auth(async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await offline.projectAccessLevel(user, 7)).toBe("unavailable");
    expect(await offline.groupAccessLevel(user, "fe/platform")).toBe("unavailable");
  });

  it("returns an unparsable member payload as level zero rather than granting access", async () => {
    const { auth: userAuth } = auth(async () => Response.json({ id: 42 }));
    expect(await userAuth.groupAccessLevel(user, "fe/platform")).toBe(0);
  });
});

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    docsUrl: "https://docs.example.test/guide",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "bot-token",
    gitlabOAuthClientId: "client-id",
    gitlabOAuthClientSecret: "client-secret",
    gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    botUsername: "labmate",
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

function unconfigured(): AppConfig {
  return config({
    gitlabOAuthClientId: undefined,
    gitlabOAuthClientSecret: undefined,
    gitlabUserTokenEncryptionKey: undefined,
  });
}

function credentialFixture(): GitLabUserCredential {
  const key = Buffer.alloc(32, 7);
  return {
    gitlabUserId: 42,
    username: "alice",
    encryptedAccessToken: encrypt("plain-access-token", key),
    encryptedRefreshToken: encrypt("plain-refresh-token", key),
    accessTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    scopes: ["api"],
    selectorHash: createHash("sha256").update("session-selector").digest("hex"),
  };
}

function queue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function taskInput(projectId: number, suffix: string) {
  return {
    trigger: "MR_ASSIGNED_REVIEW" as const,
    project: { id: projectId, pathWithNamespace: `group/project-${projectId}` },
    mergeRequest: {
      iid: 1,
      title: suffix,
      sourceBranch: `feature-${suffix}`,
      targetBranch: "main",
    },
    agent: "codex" as const,
    payload: {},
    headSha: suffix,
  };
}

function cookieHeader(value: string | string[] | undefined, name?: string): string {
  const cookies = Array.isArray(value) ? value : [String(value ?? "")];
  const cookie = name ? cookies.find((item) => item.startsWith(`${name}=`)) : cookies[0];
  return String(cookie).split(";")[0]!;
}
