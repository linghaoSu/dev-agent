import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEnforceServerAppWithoutCredentials } from "./helpers/enforce-app.ts";
import { InMemoryStore, type AgentCredentialRecord } from "../apps/server/src/store.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { SessionManager } from "../apps/server/src/session.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import {
  CODEX_LIVE_AUTH_REFRESHED_MARKER,
  CODEX_LIVE_AUTH_REJECTED_EXIT,
  CODEX_LIVE_AUTH_UNCONFIRMED_EXIT,
  type DockerAgentRunner,
  type RunnerEvents,
} from "../packages/runner/src/index.ts";
import { credentialFingerprintForDir } from "../apps/server/src/credential-storage.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "cred-verify-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** OAuth stub: the callback signs in whichever user the test names. */
function gitlabFetcher(user: { id: number; username: string }): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/oauth/token")) {
      return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 7200, scope: "api write_repository" });
    }
    if (url.endsWith("/api/v4/user")) {
      return Response.json({ ...user, name: user.username });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
}

async function createHarness(
  runner: Partial<DockerAgentRunner> = {},
  options: { oauth?: boolean; managers?: string[]; credentialsRootHost?: string | undefined } = {},
) {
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
    claudeExecutable: "/usr/local/bin/claude",
    claudeExecutableHost: "/opt/claude",
    opencodeExecutable: "/usr/local/bin/opencode",
    opencodeExecutableHost: "/opt/opencode",
    // The mounts a per-credential probe must NOT inherit.
    pnpmStoreHost: "/host/pnpm-store",
    codexHomeHost: "/host/codex-home",
    claudeConfigHost: "/host/claude",
    opencodeConfigHost: "/host/opencode",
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
    runner: runner as DockerAgentRunner,
    sessions: { setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
  });
  return { app, store, config, close: async () => { await app.close(); } };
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

describe("POST /api/credentials/:id/verify", () => {
  it("verifies the owner's credential and answers with a projection carrying no secrets", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const checkAuth = vi.fn(async (_options: unknown, events: RunnerEvents) => {
      events.onStdout("Logged in as alice");
      return 0;
    });
    const harness = await createHarness({ checkAuth } as Partial<DockerAgentRunner>);
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);

      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ verified: { ok: true, code: "ok", message: "验证通过" } });
      const body = response.json() as { credential: Record<string, unknown> };
      expect(body.credential).toMatchObject({ id: credential.id, verifiedOk: true });
      for (const key of ["encryptedMaterial", "verificationCode", "fingerprint", "storageDir"]) {
        expect(body.credential).not.toHaveProperty(key);
      }
      expect((await harness.store.getCredential(credential.id))?.verificationCode).toBe("ok");
    } finally {
      await harness.close();
    }
  });

  /**
   * The probe runs on ONE person's credential, so it gets that directory and
   * the CLI binaries and nothing else — no other agent's credentials, no pnpm
   * store, no workspace, and none of the GitLab tokens a real task carries.
   */
  it("mounts only the credential directory and the CLI executables", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const checkAuth = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
    const harness = await createHarness({ checkAuth } as unknown as Partial<DockerAgentRunner>);
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      const options = checkAuth.mock.calls[0]?.[0] as unknown as {
        taskId: string;
        env: Record<string, string>;
        volumeMounts: { source: string; destination: string }[];
      };
      expect(options.volumeMounts).toEqual([
        { source: "/host/credentials/cred1", destination: "/run/secrets/codex-home", readOnly: false },
        { source: "/opt/codex", destination: "/usr/local/bin/codex" },
        { source: "/opt/claude", destination: "/usr/local/bin/claude" },
        { source: "/opt/opencode", destination: "/usr/local/bin/opencode" },
      ]);
      expect(options.taskId).toMatch(new RegExp(`^auth-verify-cred-${credential.id}-\\d+-[0-9a-f]{8}$`));
      for (const key of Object.keys(options.env)) {
        expect(key).not.toMatch(/GITLAB|PROVIDER|PROXY/);
      }
      expect(options.env).toEqual({
        CODEX_HOME: "/run/secrets/codex-home",
        CLAUDE_CONFIG_DIR: "/run/secrets/claude",
        OPENCODE_CONFIG_DIR: "/run/secrets/opencode",
      });
    } finally {
      await harness.close();
    }
  });

  it("gives two concurrent verifies distinct container names", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const checkAuth = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
    const harness = await createHarness({ checkAuth } as unknown as Partial<DockerAgentRunner>);
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      const call = () => harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });
      await Promise.all([call(), call()]);

      const [first, second] = checkAuth.mock.calls.map((call) => (call[0] as unknown as { taskId: string }).taskId);
      expect(first).not.toBe(second);
    } finally {
      await harness.close();
    }
  });

  it("replaces a token echoed by the probe with a mask", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const checkAuth = vi.fn(async (_options: unknown, events: RunnerEvents) => {
      events.onStderr("rejected: sk-super-secret");
      return 1;
    });
    const harness = await createHarness({ checkAuth } as Partial<DockerAgentRunner>);
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      const body = response.json() as { detail?: string };
      expect(body.detail).toContain("***");
      expect(response.body).not.toContain("sk-super-secret");
    } finally {
      await harness.close();
    }
  });

  /**
   * `codex login status` only reads auth.json and passed on a refresh token
   * the provider had already rotated away (new-codex on the AX cluster,
   * 2026-10-29). A Codex ChatGPT login is asked of the provider instead.
   */
  describe("live Codex check", () => {
    const verify = async (
      checkAuth: (options: { live?: boolean }, events: RunnerEvents) => Promise<number>,
      patch: Partial<AgentCredentialRecord> = {},
    ) => {
      vi.stubGlobal("fetch", gitlabFetcher(OWNER));
      const harness = await createHarness({ checkAuth } as unknown as Partial<DockerAgentRunner>);
      try {
        const credential = await seedCredential(harness, patch);
        const cookie = await signIn(harness.app);
        const response = await harness.app.inject({
          method: "POST",
          url: `/api/credentials/${credential.id}/verify`,
          headers: { cookie, origin: "http://localhost:8787" },
        });
        return { response, row: await harness.store.getCredential(credential.id), harness, credential };
      } finally {
        await harness.close();
      }
    };

    it.each([
      ["codex", "oauth", true],
      ["codex", "apikey", false],
      ["claude", "oauth", false],
    ] as const)("asks for it only for a %s %s credential", async (agent, method, live) => {
      const checkAuth = vi.fn(async (_options: { live?: boolean }) => 0);
      await verify(checkAuth, { agent, method });
      expect(checkAuth.mock.calls[0]?.[0].live === true).toBe(live);
    });

    it("persists the Codex quota without including protocol markers in the detail", async () => {
      const { response, row } = await verify(async (_options, events) => {
        events.onStdout("CODEX_QUOTA [[25,300,1999999999]]\ncodex: OK\n");
        return 0;
      });
      expect(response.json().detail).toBe("codex: OK");
      expect(row?.quota?.windows).toEqual([{ unit: "percent", remaining: 75, minutes: 300, resetsAt: 1999999999000 }]);
    });

    it("records a provider refusal as 凭证被上游拒绝 and shows the provider's answer to the owner", async () => {
      const { response, row } = await verify(async (_options, events) => {
        events.onStdout("codex: 上游拒绝了该登录（account/rateLimits/read）：... 401 Unauthorized\n");
        return CODEX_LIVE_AUTH_REJECTED_EXIT;
      });
      expect(response.json()).toMatchObject({
        verified: { ok: false, code: "exit_nonzero", message: "验证失败：凭证被上游拒绝" },
        detail: `退出码 ${CODEX_LIVE_AUTH_REJECTED_EXIT}：codex: 上游拒绝了该登录（account/rateLimits/read）：... 401 Unauthorized`,
      });
      expect(row).toMatchObject({ verifiedOk: false, verificationCode: "exit_nonzero" });
    });

    it.each([CODEX_LIVE_AUTH_UNCONFIRMED_EXIT, 127])("records exit %s as unconfirmed rather than rejected", async (exitCode) => {
      const { response, row } = await verify(async () => exitCode);
      expect(response.json()).toMatchObject({ verified: { ok: false, code: "upstream_unconfirmed" } });
      expect(row).toMatchObject({ verifiedOk: false, verificationCode: "upstream_unconfirmed" });
    });

    it("does not request a fresh login when the live probe itself fails", async () => {
      const { row } = await verify(async () => { throw new Error("probe unavailable"); });
      expect(row).toMatchObject({ verifiedOk: false, verificationCode: "upstream_unconfirmed" });
    });

    it("keeps the verdict when Codex refreshed the login through the RW mount during the probe", async () => {
      let dir = "";
      const { response, row } = await verify(async (options, events) => {
        dir = path.join(workDir, "credentials", "cred1");
        const from = await credentialFingerprintForDir(dir, "codex");
        await writeFile(path.join(dir, "auth.json"), JSON.stringify({ tokens: { refresh_token: "rt-rotated" } }));
        const to = await credentialFingerprintForDir(dir, "codex");
        expect(options.live).toBe(true);
        events.onStdout(`${CODEX_LIVE_AUTH_REFRESHED_MARKER} ${from} ${to}\ncodex: ChatGPT 登录已被上游接受\n`);
        return 0;
      });
      expect(response.json()).toMatchObject({ verified: { ok: true, code: "ok" }, detail: "codex: ChatGPT 登录已被上游接受" });
      expect(row).toMatchObject({ verifiedOk: true, fingerprint: await credentialFingerprintForDir(dir, "codex") });
    });
  });

  it("answers 503 without starting a container or touching the row when the host root is unset", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const checkAuth = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
    const harness = await createHarness(
      { checkAuth } as unknown as Partial<DockerAgentRunner>,
      { credentialsRootHost: undefined },
    );
    try {
      const credential = await seedCredential(harness);
      // A previously passing verdict: the deployment's missing runner config
      // must not turn it into 未通过.
      await harness.store.updateCredential(credential.id, {
        verifiedOk: true,
        verifiedAt: "2026-01-01T00:00:00.000Z",
        verificationCode: "ok",
        fingerprint: "fp-before",
      });
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "runner_unavailable" });
      expect(checkAuth).not.toHaveBeenCalled();
      const after = await harness.store.getCredential(credential.id);
      expect(after).toMatchObject({
        verifiedOk: true,
        verifiedAt: "2026-01-01T00:00:00.000Z",
        verificationCode: "ok",
        fingerprint: "fp-before",
      });
    } finally {
      await harness.close();
    }
  });

  it("answers 503 without touching the row when the runner has no checkAuth", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness({});
    try {
      const credential = await seedCredential(harness);
      await harness.store.updateCredential(credential.id, {
        verifiedOk: true,
        verifiedAt: "2026-01-01T00:00:00.000Z",
        verificationCode: "ok",
        fingerprint: "fp-before",
      });
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      expect(response.statusCode).toBe(503);
      const after = await harness.store.getCredential(credential.id);
      expect(after).toMatchObject({ verifiedOk: true, verificationCode: "ok" });
    } finally {
      await harness.close();
    }
  });

  it("names the per-credential container in the timeout copy", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const checkAuth = vi.fn(async (options: { abortSignal?: AbortSignal }) => {
      options.abortSignal?.dispatchEvent(new Event("abort"));
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    const harness = await createHarness({ checkAuth } as unknown as Partial<DockerAgentRunner>);
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      expect(response.json()).toMatchObject({ verified: { ok: false, code: "timeout" } });
      // Either cleanup branch is honest, but the container name the operator is
      // sent to check by hand must be the per-credential one this route asked
      // docker for, not the deployment-global `auth-verify-<agent>-` prefix.
      const detail = response.json<{ detail?: string }>().detail ?? "";
      expect(detail).toMatch(
        new RegExp(`容器已终止|容器清理失败，请手动检查 auth-verify-cred-${credential.id}-`),
      );
    } finally {
      await harness.close();
    }
  });

  it("records who probed which credential, with the verdict code and nothing else", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness({
      checkAuth: vi.fn(async (_options: unknown, events: RunnerEvents) => {
        events.onStderr("Not logged in");
        return CODEX_LIVE_AUTH_REJECTED_EXIT;
      }),
    } as Partial<DockerAgentRunner>);
    try {
      const credential = await seedCredential(harness);
      const cookie = await signIn(harness.app);
      await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      const events = (await harness.store.listAuditEvents({}))
        .filter((event) => event.action === "credential_verify");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        credentialId: credential.id,
        projectId: 0,
        source: "console",
        result: "oauth:exit_nonzero",
        actor: { gitlabUserId: 7, username: "alice" },
      });
      expect(events[0]!.result).not.toContain("Not logged in");
      // The manual-verify path stays exactly two segments. Interactive login
      // (#82 P2-9) appends a third, and P4 tells the two apart by that segment
      // alone — so a third one leaking in here would make every hand-triggered
      // verification read as a login in the audit query.
      expect(events[0]!.result.split(":")).toHaveLength(2);
    } finally {
      await harness.close();
    }
  });

  it("refuses a disabled credential with 409 and still records the attempt", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const checkAuth = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
    const harness = await createHarness({ checkAuth } as unknown as Partial<DockerAgentRunner>);
    try {
      const credential = await seedCredential(harness, { disabledReason: "owner_blocked" });
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: "credential_disabled" });
      expect(checkAuth).not.toHaveBeenCalled();
      const events = (await harness.store.listAuditEvents({}))
        .filter((event) => event.action === "credential_verify");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ result: "oauth:disabled", actor: { username: "alice" } });
      expect(events[0]!.result.split(":")).toHaveLength(2);
    } finally {
      await harness.close();
    }
  });

  /**
   * Inverted by P3-1: the row's ciphertext IS what the exchange now uses, so a
   * row carrying its own material is verifiable. Undecryptable material is a
   * verdict about this credential (200, ok=false) and its diagnosis must be the
   * Chinese one — `MissingEncryptionKeyError`'s English text names an env var.
   */
  it("verifies a copilot credential against its own material and reports a broken one in Chinese", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness, {
        agent: undefined,
        method: "copilot",
        storageDir: undefined,
        encryptedMaterial: new Uint8Array([1, 2, 3]),
      });
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().verified).toMatchObject({ ok: false, code: "copilot_exchange_failed" });
      expect(response.json().detail).toBe("该凭证的密文无法解密，请删除后重新连接");
      expect(response.payload).not.toContain("GITLAB_USER_TOKEN_ENCRYPTION_KEY");
    } finally {
      await harness.close();
    }
  });

  it("refuses a copilot credential with no material of its own with 409", async () => {
    vi.stubGlobal("fetch", gitlabFetcher(OWNER));
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness, {
        agent: undefined,
        method: "copilot",
        storageDir: undefined,
      });
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: "credential_not_verifiable" });
    } finally {
      await harness.close();
    }
  });

  /**
   * The 404 body is identical whether the row is missing or belongs to someone
   * else, so the response cannot be used to enumerate other people's
   * credentials. The allowlist that governs the deployment-level auth routes
   * grants nothing here.
   */
  it("answers 404 to a non-owner, an allowlisted manager and an unknown id alike", async () => {
    const checkAuth = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
    for (const managers of [undefined, ["mallory"]]) {
      vi.stubGlobal("fetch", gitlabFetcher({ id: 99, username: "mallory" }));
      const harness = await createHarness(
        { checkAuth } as unknown as Partial<DockerAgentRunner>,
        ...(managers ? [{ managers }] as const : []),
      );
      try {
        const credential = await seedCredential(harness);
        const cookie = await signIn(harness.app);
        const foreign = await harness.app.inject({
          method: "POST",
          url: `/api/credentials/${credential.id}/verify`,
          headers: { cookie, origin: "http://localhost:8787" },
        });
        const missing = await harness.app.inject({
          method: "POST",
          url: "/api/credentials/nope/verify",
          headers: { cookie, origin: "http://localhost:8787" },
        });

        expect(foreign.statusCode).toBe(404);
        expect(missing.statusCode).toBe(404);
        expect(foreign.body).toBe(missing.body);
        expect(checkAuth).not.toHaveBeenCalled();
        expect(await harness.store.listAuditEvents({})).toEqual([]);
      } finally {
        await harness.close();
      }
    }
  });

  /**
   * Without OAuth there is no request user, so ownership cannot be established
   * — and these credentials are per-person, not deployment-wide. Running open
   * would let anyone probe anyone's credential.
   */
  it("refuses with 503 on a deployment without OAuth", async () => {
    const checkAuth = vi.fn(async (_options: unknown, _events: RunnerEvents) => 0);
    const harness = await createHarness(
      { checkAuth } as unknown as Partial<DockerAgentRunner>,
      { oauth: false },
    );
    try {
      const credential = await seedCredential(harness);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
      });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "oauth_required" });
      expect(checkAuth).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("stamps a custom provider connection without a model field", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 7200, scope: "api write_repository" });
      }
      if (url.endsWith("/api/v4/user")) {
        return Response.json({ ...OWNER, name: OWNER.username });
      }
      if (url === "https://gateway.example/anthropic/v1/models") {
        return Response.json({ data: [{ id: "claude-sonnet-4" }] });
      }
      if (url === "https://gateway.example/anthropic/v1/messages") {
        return Response.json({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "pong" }] });
      }
      throw new Error(`unexpected request: ${url}`);
    }) as unknown as typeof fetch);
    const { encryptCustomProviderSecret } = await import("../apps/server/src/custom-provider.ts");
    const harness = await createHarness();
    try {
      const credential = await seedCredential(harness, {
        agent: undefined,
        method: "anthropic_messages",
        label: "claude-gw",
        storageDir: undefined,
        encryptedMaterial: encryptCustomProviderSecret(
          { baseUrl: "https://gateway.example/anthropic/v1", apiKey: "stored-secret" },
          Buffer.alloc(32, 7),
        ),
      });
      const cookie = await signIn(harness.app);
      const response = await harness.app.inject({
        method: "POST",
        url: `/api/credentials/${credential.id}/verify`,
        headers: { cookie, origin: "http://localhost:8787" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        verified: { ok: true },
        connection: {
          provider: "custom",
          method: "anthropic_messages",
          profile: "claude_compatible",
        },
      });
      expect(response.json()).not.toHaveProperty("connection.model");
      expect(response.body).not.toContain("stored-secret");
    } finally {
      await harness.close();
    }
  });
});
