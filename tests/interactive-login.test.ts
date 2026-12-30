import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import type { AgentCredentialRecord } from "../apps/server/src/store.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC } from "../apps/server/src/credential-system-fallback.ts";
import type { AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { loginCommandFor } from "../apps/server/src/interactive-login-command.ts";
import {
  DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS,
  InteractiveLoginError,
  InteractiveLoginManager,
  LOGIN_BACKLOG_MAX_BYTES,
  MAX_CONCURRENT_INTERACTIVE_LOGINS,
  createLoginOutputRedactor,
  interactiveLoginHandshakeRefusal,
  interactiveLoginWebsocketPath,
  requireLoginableAgent,
  type VerifyCredentialRun,
} from "../apps/server/src/interactive-login.ts";
import {
  credentialDirEnvKey,
  interactiveLoginEnv,
  interactiveLoginMounts,
} from "../apps/server/src/runner-options.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "login-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function baseConfig(patch: Partial<AppConfig> = {}): AppConfig {
  return {
    gitlabUrl: "https://gitlab.example",
    runnerImage: "runner:latest",
    credentialsRoot: path.join(workDir, "credentials"),
    credentialsRootHost: "/host/credentials",
    codexExecutable: "/usr/local/bin/codex",
    codexExecutableHost: "/opt/codex",
    claudeExecutable: "/usr/local/bin/claude",
    claudeExecutableHost: "/opt/claude",
    opencodeExecutable: "/usr/local/bin/opencode",
    opencodeExecutableHost: "/opt/opencode",
    // Everything a login container must NOT inherit.
    pnpmStoreHost: "/host/pnpm-store",
    pnpmStoreDir: "/pnpm-store",
    codexHomeHost: "/host/codex-home",
    claudeConfigHost: "/host/claude",
    opencodeConfigHost: "/host/opencode",
    feSkillsHost: "/host/legacy-skill-pack",
    feSkillsDir: "/run/legacy-skill-pack",
    ...patch,
  } as AppConfig;
}

/* ---- mounts & env ------------------------------------------------------- */

describe("interactiveLoginMounts", () => {
  it("mounts the one credential directory RW plus the CLI binaries, and nothing else", () => {
    expect(interactiveLoginMounts("codex", "/host/credentials/cred1", baseConfig())).toEqual([
      { source: "/host/credentials/cred1", destination: "/run/secrets/codex-home", readOnly: false },
      { source: "/opt/codex", destination: "/usr/local/bin/codex" },
      { source: "/opt/claude", destination: "/usr/local/bin/claude" },
      { source: "/opt/opencode", destination: "/usr/local/bin/opencode" },
    ]);
  });

  it("carries no workspace, artifact, pnpm-store or legacy-skill-pack mount for any agent", () => {
    for (const agent of ["codex", "claude", "opencode"] as const) {
      const sources = interactiveLoginMounts(agent, "/host/credentials/cred1", baseConfig())
        .map((mount) => mount.source);
      for (const forbidden of ["/host/pnpm-store", "/host/artifacts", "/host/legacy-skill-pack", "/tmp/workspace"]) {
        expect(sources).not.toContain(forbidden);
      }
      // The other agents' global credential directories must not leak in either.
      expect(sources.filter((source) => source.startsWith("/host/credentials"))).toEqual([
        "/host/credentials/cred1",
      ]);
    }
  });

  it("produces no credential mount when CREDENTIALS_ROOT_HOST is unset", () => {
    const mounts = interactiveLoginMounts("codex", undefined, baseConfig({ credentialsRootHost: undefined }));
    expect(mounts.map((mount) => mount.destination)).toEqual([
      "/usr/local/bin/codex",
      "/usr/local/bin/claude",
      "/usr/local/bin/opencode",
    ]);
  });
});

describe("interactiveLoginEnv", () => {
  const FORBIDDEN = [
    "GITLAB_TOKEN",
    "GITLAB_FE_PR_TOKEN",
    "GITLAB_URL",
    "GITLAB_HOST",
    "GL_HOST",
    "GITLAB_PROJECT",
    "PNPM_STORE_DIR",
    "NPM_CONFIG_STORE_DIR",
    "API_TEST_TOKEN",
    "SELENIUM_REMOTE_URL",
  ];

  it.each([
    ["codex", "CODEX_HOME", "/run/secrets/codex-home", {}],
    ["claude", "CLAUDE_CONFIG_DIR", "/run/secrets/claude", {}],
    ["opencode", "OPENCODE_CONFIG_DIR", "/run/secrets/opencode", {}],
  ] as const)("gives %s its config dir variable and the image's init hooks off", (agent, key, value, extra) => {
    const env = interactiveLoginEnv(agent, baseConfig());
    // The three zeros keep the entrypoint from running
    // `rtk init -g` — which writes into the very directory this credential is
    // mounted at — and a networked global codegraph install, both before the
    // device code the user is waiting on ever appears.
    expect(env).toEqual({
      [key]: value,
      ...extra,
      RTK_INIT_ENABLED: "0",
      CODEGRAPH_INSTALL_ENABLED: "0",
      CODEGRAPH_INIT_ENABLED: "0",
    });
    for (const forbidden of FORBIDDEN) expect(env).not.toHaveProperty(forbidden);
  });
});

describe("credentialDirEnvKey", () => {
  it("answers all agents", () => {
    expect(credentialDirEnvKey("codex")).toBe("CODEX_HOME");
    expect(credentialDirEnvKey("claude")).toBe("CLAUDE_CONFIG_DIR");
    expect(credentialDirEnvKey("opencode")).toBe("OPENCODE_CONFIG_DIR");
  });
});

/* ---- login command table ------------------------------------------------ */

describe("loginCommandFor", () => {
  it("uses the default table with the deployment's executable path", () => {
    const config = baseConfig();
    expect(loginCommandFor("codex", config)).toEqual(["/usr/local/bin/codex", "login", "--device-auth"]);
    // `setup-token`, not the REPL slash command `/login`: passed as argv the
    // latter is read as a prompt and the flow never completes.
    expect(loginCommandFor("claude", config)).toEqual(["/usr/local/bin/claude", "setup-token"]);
    expect(loginCommandFor("opencode", config)).toEqual(["/usr/local/bin/opencode", "auth", "login"]);
  });

  it("falls back to the bare agent name when no executable is configured", () => {
    const config = baseConfig({ codexExecutable: undefined });
    expect(loginCommandFor("codex", config)).toEqual(["codex", "login", "--device-auth"]);
  });

  it("lets a deployment override the argv per agent", () => {
    const config = baseConfig({ interactiveLoginCommands: { claude: ["login", "--headless"] } });
    expect(loginCommandFor("claude", config)).toEqual(["/usr/local/bin/claude", "login", "--headless"]);
    // Unoverridden agents keep the table value.
    expect(loginCommandFor("codex", config)).toEqual(["/usr/local/bin/codex", "login", "--device-auth"]);
  });
});

/* ---- session gate ------------------------------------------------------- */

describe("requireLoginableAgent", () => {
  it("refuses api-key, copilot and disabled rows with their own codes", () => {
    expect(() => requireLoginableAgent({ method: "apikey", agent: "codex" } as AgentCredentialRecord))
      .toThrow(expect.objectContaining({ statusCode: 400, code: "method_not_supported" }));
    expect(() => requireLoginableAgent({ method: "copilot" } as AgentCredentialRecord))
      .toThrow(expect.objectContaining({ statusCode: 400, code: "method_not_supported" }));
    expect(() =>
      requireLoginableAgent({ method: "oauth", agent: "codex", disabledReason: "owner_blocked" } as AgentCredentialRecord))
      .toThrow(expect.objectContaining({ statusCode: 409, code: "credential_disabled" }));
    expect(requireLoginableAgent({ method: "oauth", agent: "claude" } as AgentCredentialRecord)).toBe("claude");
  });
});

/* ---- manager lifecycle -------------------------------------------------- */

class FakeProcess extends EventEmitter {
  written: Array<string | Buffer> = [];
  terminated = 0;
  write(input: string | Buffer): void {
    this.written.push(input);
  }
  async terminate(): Promise<void> {
    this.terminated += 1;
  }
  off(event: string, listener: (...args: never[]) => void): this {
    return super.off(event, listener as never);
  }
}

class FakeSocket {
  sent: string[] = [];
  closes: Array<{ code?: number; reason?: string }> = [];
  private listeners = new Map<string, Array<(value: never, isBinary?: boolean) => void>>();
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closes.push({ ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) });
  }
  on(event: string, listener: (value: never, isBinary?: boolean) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  emit(event: string, value?: unknown, isBinary?: boolean): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never, isBinary);
  }
}

const USER: AuthenticatedGitLabUser = {
  id: 7,
  username: "alice",
  accessToken: "at",
  scopes: ["api"],
} as unknown as AuthenticatedGitLabUser;

async function harness(
  options: { config?: Partial<AppConfig>; agent?: AgentCredentialRecord["agent"]; snapshots?: string[]; snapshotFiles?: () => Promise<string>;
  } = {},
) {
  const config = baseConfig(options.config ?? {});
  const snapshots = options.snapshots ? [...options.snapshots] : undefined;
  const store = new InMemoryStore();
  const credential = await store.createCredential({
    agent: options.agent ?? "codex",
    method: "oauth",
    label: "alice-codex",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    storageDir: "cred1",
  } as never);
  await store.updateCredential(credential.id, { storageDir: "cred1" });
  const dir = path.join(config.credentialsRoot!, "cred1");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-secretsecretsecret" }));

  const processes: FakeProcess[] = [];
  const startInteractiveLogin = vi.fn(() => {
    const created = new FakeProcess();
    processes.push(created);
    return created as never;
  });
  const verify = vi.fn(async (): Promise<VerifyCredentialRun> => ({
    outcome: {
      verified: { ok: true, at: "2026-01-01T00:00:00.000Z", code: "ok", message: "验证通过" },
      persisted: true,
    },
  }));
  const manager = new InteractiveLoginManager({
    store,
    config,
    runner: { startInteractiveLogin },
    verify,
    // Stubbed so the fake-timer tests do not depend on real fs IO resolving
    // inside an advanced tick; the EACCES branch has its own test below.
    readDirectory: async () => undefined,
    // Real stat() is fine, but tests that want "the CLI wrote something" script
    // the before/after fingerprints instead of racing mtimes.
    ...(options.snapshotFiles
      ? { snapshotFiles: options.snapshotFiles }
      : snapshots
        ? { snapshotFiles: async () => snapshots.shift() ?? "same" }
        : {}),
  });
  return {
    config,
    credential: (await store.getCredential(credential.id))!,
    manager,
    processes,
    startInteractiveLogin,
    store,
    verify,
  };
}

describe("InteractiveLoginManager", () => {
  it("does not mistake an old credential for a fresh addon login or allow disabled re-login", async () => {
    const agent = "addon-ink";
    const h = await harness({ agent, snapshots: ["old", "old"] });
    await expect(h.manager.start(h.credential, USER)).rejects.toMatchObject({ code: "method_not_supported" });
    expect(h.startInteractiveLogin).not.toHaveBeenCalled();
    h.config.codingAgentAddons = [{ id: agent, displayName: "Ink", login: ["interactive"], image: "ink:fixture" }];
    await h.manager.start(h.credential, USER);
    await h.manager.stop(h.credential.id, USER);
    expect(h.manager.get(h.credential.id, USER.id)?.verified?.code).toBe("login_unchanged");
    expect(h.verify).not.toHaveBeenCalled();
  });

  it("allows the owner to log in and verify after confirmed backend stop without auth sync", async () => {
    const h = await harness();
    const credential = (await h.store.updateCredential(h.credential.id, { disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC }))!;
    expect(requireLoginableAgent(credential)).toBe("codex");
    await h.manager.start(credential, USER);
    const socket = new FakeSocket();
    await h.manager.attach(credential.id, USER, socket);
    expect(socket.closes).toEqual([]);
    await h.manager.stop(credential.id, USER);
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({ disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC }),
      USER, expect.objectContaining({ auditDetail: "interactive_login" }));
  });

  it("aborts backend-stop recovery if the owner disables the credential before attach", async () => {
    const h = await harness();
    const credential = (await h.store.updateCredential(h.credential.id, { disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC }))!;
    await h.manager.start(credential, USER);
    await h.store.updateCredential(credential.id, { disabledReason: "owner_blocked" });
    const socket = new FakeSocket();
    await h.manager.attach(credential.id, USER, socket);
    await h.manager.stop(credential.id, USER);
    expect(socket.closes).toContainEqual({ code: 4409, reason: "Credential disabled" });
    expect(h.verify).not.toHaveBeenCalled();
    expect((await h.store.getCredential(credential.id))?.disabledReason).toBe("owner_blocked");
  });

  it("starts one container with the login argv and labels, and never pins a uid", async () => {
    const h = await harness();
    const view = await h.manager.start(h.credential, USER);

    expect(view).toMatchObject({
      credentialId: h.credential.id,
      agent: "codex",
      status: "running",
      websocketPath: interactiveLoginWebsocketPath(h.credential.id, view.sessionId),
    });
    const options = (h.startInteractiveLogin.mock.calls as unknown as unknown[][])[0]![0] as Record<string, unknown>;
    expect(options.command).toEqual(["/usr/local/bin/codex", "login", "--device-auth"]);
    expect(options.labels).toEqual({
      "ci-agent.purpose": "interactive-login",
      "ci-agent.login-credential-id": h.credential.id,
    });
    expect(options.env).toEqual({
      CODEX_HOME: "/run/secrets/codex-home",
      RTK_INIT_ENABLED: "0",
      CODEGRAPH_INSTALL_ENABLED: "0",
      CODEGRAPH_INIT_ENABLED: "0",
    });
    expect(String(options.containerName)).toMatch(/^ci-agent-login-/);
    // No `--user`: the image's entrypoint creates config links under its own
    // HOME under `set -e`, so a foreign uid kills the container before the
    // login starts — in precisely the non-root-server case it was meant for.
    expect(options).not.toHaveProperty("user");
    await h.manager.closeAll();
  });

  it("awaits remote startup and installs redaction before attaching its output", async () => {
    const h = await harness();
    const process = Object.assign(new FakeProcess(), { resumeOutput: vi.fn(() => {
      process.emit("data", "Go to https://example.test/device\n");
    }) });
    h.startInteractiveLogin.mockImplementationOnce(() => Promise.resolve(process) as never);
    await h.manager.start(h.credential, USER);
    const socket = new FakeSocket(); await h.manager.attach(h.credential.id, USER, socket as never);
    expect(process.resumeOutput).toHaveBeenCalledTimes(2);
    expect(socket.sent.join("")).toContain("https://example.test/device");
    socket.emit("close");
    const reconnect = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, reconnect as never);
    expect(h.startInteractiveLogin).toHaveBeenCalledTimes(1);
    expect(process.resumeOutput).toHaveBeenCalledTimes(3);
    expect(reconnect.sent.join("")).toContain("https://example.test/device");
    expect(process.terminated).toBe(0);
    await h.manager.closeAll();
  });

  it("waits for an in-flight remote startup before stopping and does not attach a cancelled process", async () => {
    const h = await harness();
    let resolve!: (process: FakeProcess) => void; let entered!: () => void;
    const pending = new Promise<FakeProcess>(r => { resolve = r; });
    const launched = new Promise<void>(r => { entered = r; });
    h.startInteractiveLogin.mockImplementationOnce(() => { entered(); return pending as never; });
    const starting = h.manager.start(h.credential, USER);
    const rejected = expect(starting).rejects.toMatchObject({ code: "credential_unavailable" });
    await launched;
    const stopping = h.manager.stop(h.credential.id, USER, { abandon: true });
    const process = Object.assign(new FakeProcess(), { resumeOutput: vi.fn() }); resolve(process);
    await rejected; await stopping;
    expect(process.terminated).toBe(1); expect(process.resumeOutput).not.toHaveBeenCalled();
  });

  /**
   * The real race: two clicks land before either await resolves. Awaiting them
   * together is what makes the placeholder — rather than a check-then-set —
   * the thing under test.
   */
  it("admits exactly one concurrent start per credential", async () => {
    const h = await harness();
    const results = await Promise.allSettled([
      h.manager.start(h.credential, USER),
      h.manager.start(h.credential, USER),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(InteractiveLoginError);
    expect(rejected.reason).toMatchObject({ statusCode: 409, code: "login_in_progress" });
    expect(h.startInteractiveLogin).toHaveBeenCalledTimes(1);
    await h.manager.closeAll();
  });

  it("caps concurrent logins across credentials, not just per credential", async () => {
    const h = await harness();
    const extras = await Promise.all(
      [1, 2, 3, 4].map((n) => h.store.createCredential({
        agent: "codex",
        method: "oauth",
        label: `alice-extra-${n}`,
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
        storageDir: `extra${n}`,
      } as never)),
    );
    await h.manager.start(h.credential, USER);
    for (const extra of extras.slice(0, MAX_CONCURRENT_INTERACTIVE_LOGINS - 1)) {
      await h.manager.start((await h.store.getCredential(extra.id))!, USER);
    }
    // Each one holds a CLI container open on a plaintext directory for the
    // whole timeout, so the cap is on the process, not on the row.
    await expect(h.manager.start((await h.store.getCredential(extras.at(-1)!.id))!, USER))
      .rejects.toMatchObject({ statusCode: 409, code: "login_capacity_reached" });
    expect(h.startInteractiveLogin).toHaveBeenCalledTimes(MAX_CONCURRENT_INTERACTIVE_LOGINS);
    await h.manager.closeAll();
  });

  /**
   * Deleting the row does not unmount anything: without this the container
   * keeps writing auth files into the inode of a directory that was already
   * `rm -rf`'d, for the rest of the timeout.
   */
  it("aborts the container when the credential goes away, and skips the probe", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);
    await h.store.deleteCredential(h.credential.id);

    expect(await h.manager.abort(h.credential.id)).toBe(true);
    expect(h.processes[0]!.terminated).toBe(1);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.manager.get(h.credential.id, 7)).toMatchObject({
      status: "closed",
      verified: { ok: false, code: "credential_unavailable" },
    });
    // Idempotent, and not a lock anyone is left holding.
    expect(await h.manager.abort(h.credential.id)).toBe(false);
  });

  /**
   * The pre-start snapshot is an await; a delete that lands inside it aborts a
   * session that has no process yet. Without the re-check the container would
   * still start, owned by a session already marked finished, and nothing —
   * not abort, not the expiry — could ever stop it (!123 review).
   */
  it("does not start the container when the credential was aborted during the pre-start snapshot", async () => {
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const h = await harness({ snapshotFiles: () => gate });
    const starting = h.manager.start(h.credential, USER);
    await Promise.resolve();

    expect(await h.manager.abort(h.credential.id)).toBe(true);
    await h.store.deleteCredential(h.credential.id);
    release("snap");

    await expect(starting).rejects.toMatchObject({ statusCode: 409, code: "credential_unavailable" });
    expect(h.startInteractiveLogin).not.toHaveBeenCalled();
    expect(h.processes).toHaveLength(0);
    // A later start for a re-created row is not blocked by a stale placeholder.
    expect(h.manager.get(h.credential.id, USER.id)?.status).toBe("closed");
  });

  it("gives a disabled credential the same abort verdict rather than 验证失败", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);
    await h.store.updateCredential(h.credential.id, { disabledReason: "owner_blocked" });

    expect(await h.manager.abort(h.credential.id)).toBe(true);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.manager.get(h.credential.id, 7)?.verified).toMatchObject({ code: "credential_unavailable" });
  });

  it("stop with abandon skips the probe and records login_abandoned, not 验证失败", async () => {
    const h = await harness({ snapshots: ["a", "a"] });
    await h.store.updateCredential(h.credential.id, { verifiedOk: true, verifiedAt: "2026-01-01T00:00:00.000Z" });
    await h.manager.start(h.credential, USER);

    expect(await h.manager.stop(h.credential.id, USER, { abandon: true })).toBe(true);
    expect(h.processes[0]!.terminated).toBe(1);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.manager.get(h.credential.id, USER.id)).toMatchObject({
      status: "closed",
      verified: { ok: false, code: "login_abandoned" },
    });
    // Nothing on disk changed, so the earlier 验证通过 still describes it.
    expect((await h.store.getCredential(h.credential.id))?.verifiedOk).toBe(true);
  });

  /**
   * The CLI writes straight into the mounted directory; abandon cannot undo
   * that. A stale 验证通过 would otherwise let a task pick a directory holding
   * a half-written or different account's files (!123 review).
   */
  it("abandon after the CLI rewrote the files clears the old verdict and says so", async () => {
    const h = await harness({ snapshots: ["before", "after"] });
    await h.store.updateCredential(h.credential.id, { verifiedOk: true, verifiedAt: "2026-01-01T00:00:00.000Z" });
    await h.manager.start(h.credential, USER);

    expect(await h.manager.stop(h.credential.id, USER, { abandon: true })).toBe(true);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.manager.get(h.credential.id, USER.id)?.verified).toMatchObject({ code: "login_abandoned_changed" });
    const row = (await h.store.getCredential(h.credential.id))!;
    expect(row.verifiedOk).toBeUndefined();
    expect(row.verifiedAt).toBeUndefined();
    const audits = await h.store.listAuditEvents({ credentialId: h.credential.id } as never);
    expect(JSON.stringify(audits)).toContain("login_abandoned_changed");
  });

  it.each([
    ["agent", { agent: "claude" }],
    ["method", { method: "apikey" }],
    ["storage directory", { storageDir: "replacement" }],
    ["owner", { ownerGitlabUserId: 8, ownerUsername: "bob" }],
    ["disabled reason", { disabledReason: "owner_blocked" }],
  ] as const)("does not clear a replacement credential's verification when its %s changes before abandon", async (_field, change) => {
    const snapshots = vi.fn().mockResolvedValueOnce("before").mockResolvedValueOnce("after");
    const h = await harness({ snapshotFiles: snapshots });
    const verified = { verifiedOk: true, verifiedAt: "2026-01-01T00:00:00.000Z", verificationCode: "ok", fingerprint: "replacement-fingerprint" };
    await h.store.updateCredential(h.credential.id, verified);
    await h.manager.start(h.credential, USER);
    const original = (await h.store.getCredential(h.credential.id))!;
    await h.store.deleteCredential(original.id);
    await h.store.createCredential({ ...original, ...change });
    const updates = vi.spyOn(h.store, "updateCredential");

    expect(await h.manager.stop(h.credential.id, USER, { abandon: true })).toBe(true);
    expect(h.manager.get(h.credential.id, USER.id)?.verified).toMatchObject({ code: "credential_unavailable" });
    expect(h.verify).not.toHaveBeenCalled();
    expect(snapshots).toHaveBeenCalledOnce();
    expect(updates).not.toHaveBeenCalled();
    expect(await h.store.getCredential(original.id)).toMatchObject({ ...verified, ...change });
    const audits = await h.store.listAuditEvents({ credentialId: original.id } as never);
    expect(JSON.stringify(audits)).not.toContain("login_abandoned_changed");
  });

  it("does not claim verification was cleared when the owner disables the credential during abandon's conditional update", async () => {
    const h = await harness({ snapshots: ["before", "after"] });
    const verified = { verifiedOk: true, verifiedAt: "2026-01-01T00:00:00.000Z", verificationCode: "ok", fingerprint: "unchanged-fingerprint" };
    await h.store.updateCredential(h.credential.id, verified);
    await h.manager.start(h.credential, USER);
    const update = h.store.updateCredential.bind(h.store);
    const updates = vi.spyOn(h.store, "updateCredential").mockImplementationOnce(async (id, patch, expected) => {
      await update(id, { disabledReason: "owner_blocked" });
      return update(id, patch, expected);
    });

    expect(await h.manager.stop(h.credential.id, USER, { abandon: true })).toBe(true);
    expect(updates).toHaveBeenCalledWith(h.credential.id,
      { verifiedOk: null, verifiedAt: null, verificationCode: null }, expect.objectContaining(verified));
    expect(h.manager.get(h.credential.id, USER.id)?.verified).toMatchObject({ code: "credential_unavailable" });
    expect(h.verify).not.toHaveBeenCalled();
    expect(await h.store.getCredential(h.credential.id)).toMatchObject({ ...verified, disabledReason: "owner_blocked" });
    const audits = await h.store.listAuditEvents({ credentialId: h.credential.id } as never);
    expect(JSON.stringify(audits)).not.toContain("login_abandoned_changed");
  });

  it("releases the slot when the start itself fails, so a retry can succeed", async () => {
    const h = await harness({ config: { credentialsRootHost: undefined } });
    await expect(h.manager.start(h.credential, USER)).rejects.toMatchObject({
      statusCode: 503,
      code: "credentials_root_host_unset",
    });
    expect(h.manager.get(h.credential.id, 7)).toBeUndefined();
    // Not wedged at 409: the placeholder was removed on the failure path.
    expect(h.startInteractiveLogin).not.toHaveBeenCalled();
  });

  it("expires the session after the configured timeout and verifies once", async () => {
    vi.useFakeTimers();
    try {
      const h = await harness({ config: { interactiveLoginTimeoutMs: 1_000 } });
      await h.manager.start(h.credential, USER);
      await vi.advanceTimersByTimeAsync(1_100);

      expect(h.processes[0]!.terminated).toBe(1);
      expect(h.verify).toHaveBeenCalledTimes(1);
      expect((h.verify.mock.calls as unknown as unknown[][])[0]![2]).toEqual({ auditDetail: "interactive_login" });
      expect(h.manager.get(h.credential.id, 7)).toMatchObject({ status: "closed", verified: { ok: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults the timeout to ten minutes when the config field is absent", async () => {
    vi.useFakeTimers();
    try {
      const h = await harness();
      expect(h.config).not.toHaveProperty("interactiveLoginTimeoutMs");
      const view = await h.manager.start(h.credential, USER);
      expect(Date.parse(view.expiresAt) - Date.now()).toBe(DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS);

      await vi.advanceTimersByTimeAsync(DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS - 1_000);
      expect(h.verify).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.verify).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an exited login visible only to its owner while verification is pending", async () => {
    vi.useFakeTimers();
    try {
      const h = await harness();
      h.verify.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 3000));
        return { outcome: { verified: { ok: true, at: new Date().toISOString(), code: "ok", message: "ok" }, persisted: true } };
      });
      const view = await h.manager.start(h.credential, USER);
      h.processes[0]!.emit("close", 0);
      await vi.advanceTimersByTimeAsync(1200);
      expect(await h.manager.stop(h.credential.id, USER)).toBe(false);
      expect(h.manager.get(h.credential.id, USER.id)).toMatchObject({ status: "verifying", sessionId: view.sessionId });
      expect(h.manager.get(h.credential.id, USER.id + 1)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.manager.get(h.credential.id, USER.id)).toMatchObject({ status: "closed", verified: { ok: true } });
    } finally { vi.useRealTimers(); }
  });

  it("finishes once when the timeout and the container exit race", async () => {
    vi.useFakeTimers();
    try {
      const h = await harness({ config: { interactiveLoginTimeoutMs: 1_000 } });
      await h.manager.start(h.credential, USER);
      h.processes[0]!.emit("close", 0);
      await vi.advanceTimersByTimeAsync(1_100);

      expect(h.processes[0]!.terminated).toBe(1);
      expect(h.verify).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * R2-5: the finished session must release the credential immediately, not
   * after the retention window. A login that failed — which is the likely
   * first-day outcome for claude until P0-4 settles its command — otherwise
   * answers 409 「已有正在进行的登录会话」 to every retry for a full minute,
   * naming a session the user can neither see nor cancel.
   */
  it("lets a new login start immediately after the last one ended, while still serving its verdict", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);
    await h.manager.stop(h.credential.id, USER);
    expect(h.manager.get(h.credential.id, 7)).toMatchObject({ status: "closed", verified: { ok: true } });

    await expect(h.manager.start(h.credential, USER)).resolves.toMatchObject({ status: "running" });
    expect(h.startInteractiveLogin).toHaveBeenCalledTimes(2);
    // The fresh attempt supersedes the old verdict rather than reading as its own.
    expect(h.manager.get(h.credential.id, 7)).not.toHaveProperty("verified");
    await h.manager.closeAll();
  });

  /**
   * A7: the login stream carries the secret being minted, so unlike a task
   * session it must never be recorded anywhere. A store whose log methods throw
   * turns any such write into a test failure rather than a silent leak.
   */
  it("writes no agent log for anything that crosses the login stream", async () => {
    const h = await harness();
    const exploded = (name: string) => () => {
      throw new Error(`${name} must never be called for an interactive login`);
    };
    Object.assign(h.store, {
      appendAgentLog: exploded("appendAgentLog"),
      createAgentLog: exploded("createAgentLog"),
      recordAgentLog: exploded("recordAgentLog"),
    });

    await h.manager.start(h.credential, USER);
    const socket = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, socket as never);
    h.processes[0]!.emit("data", "sk-ant-abcdefghijklmnop\nUse code WXYZ-ABCD\n");
    await h.manager.stop(h.credential.id, USER);

    expect(h.manager.get(h.credential.id, 7)).toMatchObject({ status: "closed" });
  });

  it("reports a permission problem instead of a failed verdict when the directory is unreadable", async () => {
    const store = new InMemoryStore();
    const config = baseConfig();
    const credential = await store.createCredential({
      agent: "codex",
      method: "oauth",
      label: "alice-codex",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
      storageDir: "cred1",
    } as never);
    const audits: Array<Record<string, unknown>> = [];
    const createAuditEvent = vi.fn(async (event: Record<string, unknown>) => {
      audits.push(event);
      return undefined as never;
    });
    const verify = vi.fn(async (): Promise<VerifyCredentialRun> => ({
      outcome: {
        verified: { ok: true, at: "x", code: "ok", message: "验证通过" },
        persisted: true,
      },
    }));
    const manager = new InteractiveLoginManager({
      store: { getCredential: (id: string) => store.getCredential(id), createAuditEvent } as never,
      config,
      runner: { startInteractiveLogin: () => new FakeProcess() as never },
      verify,
      readDirectory: async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    });
    await manager.start((await store.getCredential(credential.id))!, USER);
    await manager.stop(credential.id, USER);

    // The probe is not run at all: a permission fault is not the credential's verdict.
    expect(verify).not.toHaveBeenCalled();
    const view = manager.get(credential.id, 7)!;
    expect(view.verified).toMatchObject({ ok: false, code: "credential_dir_unreadable" });
    expect(view.verified!.message).toContain("无法读取");
    expect(view.verified!.message).toContain("权限");
    expect(audits[0]).toMatchObject({
      action: "credential_verify",
      result: "oauth:credential_dir_unreadable:interactive_login",
      credentialId: credential.id,
    });
  });
});

describe("InteractiveLoginManager.attach", () => {
  it("rejects a non-owner, a second socket and an unknown session with their own codes", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);

    const stranger = new FakeSocket();
    await h.manager.attach(h.credential.id, { ...USER, id: 99 } as never, stranger as never);
    expect(stranger.closes[0]).toMatchObject({ code: 4403 });

    const first = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, first as never);
    expect(first.closes).toHaveLength(0);

    const second = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, second as never);
    expect(second.closes[0]).toMatchObject({ code: 4409 });

    const missing = new FakeSocket();
    await h.manager.attach("nope", USER, missing as never);
    expect(missing.closes[0]).toMatchObject({ code: 4404 });
    await h.manager.closeAll();
  });

  it("refuses and tears down when the credential was disabled after the session was created", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);
    await h.store.updateCredential(h.credential.id, { disabledReason: "owner_blocked" });

    const socket = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, socket as never);
    expect(socket.closes[0]).toMatchObject({ code: 4409 });
    // Not just a refused socket: the container itself must stop, or a flow the
    // deployment just judged unusable keeps writing to the directory.
    expect(h.processes[0]!.terminated).toBe(1);
  });

  it("refuses when the credential's owner changed after the session was created", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);
    await h.store.updateCredential(h.credential.id, { ownerGitlabUserId: 99, ownerUsername: "mallory" } as never);

    const socket = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, socket as never);
    expect(socket.closes[0]).toMatchObject({ code: 4403 });
    await h.manager.closeAll();
  });

  it("pipes terminal input to the container and its output back", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);
    const socket = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, socket as never);

    socket.emit("message", "y\r");
    const binary = Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x80, 0x21]);
    socket.emit("message", binary, true);
    socket.emit("message", Buffer.from("文本\r"), false);
    expect(h.processes[0]!.written).toEqual(["y\r", binary, "文本\r"]);

    h.processes[0]!.emit("data", "Go to https://github.com/login/device\n");
    expect(socket.sent.join("")).toContain("https://github.com/login/device");
    await h.manager.closeAll();
  });
  it("replays output produced before the socket arrived, so a late terminal still sees the device code", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);

    // The CLI is started by the POST and prints the device flow immediately;
    // the browser's websocket handshake lands afterwards.
    h.processes[0]!.emit("data", "Go to https://github.com/login/device\n");
    h.processes[0]!.emit("data", "Enter code WXYZ-ABCD\n");

    const socket = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, socket as never);

    expect(socket.sent.join("")).toContain("https://github.com/login/device");
    expect(socket.sent.join("")).toContain("WXYZ-ABCD");

    // Live forwarding still works after the replay, and does not double up.
    h.processes[0]!.emit("data", "Logged in\n");
    expect(socket.sent.join("").match(/WXYZ-ABCD/g)).toHaveLength(1);
    expect(socket.sent.join("")).toContain("Logged in");
    await h.manager.closeAll();
  });

  it("keeps only the tail of the backlog once the cap is exceeded", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);

    const line = `${"x".repeat(1023)}\n`;
    const lines = Math.ceil(LOGIN_BACKLOG_MAX_BYTES / line.length) + 8;
    for (let index = 0; index < lines; index += 1) {
      h.processes[0]!.emit("data", `${index}:${line}`);
    }
    h.processes[0]!.emit("data", "Enter code WXYZ-ABCD\n");

    const socket = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, socket as never);
    const replayed = socket.sent.join("");

    expect(replayed).toContain("WXYZ-ABCD");
    expect(Buffer.byteLength(replayed)).toBeLessThanOrEqual(LOGIN_BACKLOG_MAX_BYTES);
    // The oldest text is what is dropped.
    expect(replayed).not.toMatch(/(^|\n)0:x/);
    expect(replayed).toContain(`${lines - 1}:`);
    await h.manager.closeAll();
  });

  it("trims a single chunk that exceeds the cap on its own", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);

    // One chunk, no newline until the very end: the per-chunk drop loop cannot
    // bound this one, only a tail cut can.
    h.processes[0]!.emit("data", `${"y".repeat(LOGIN_BACKLOG_MAX_BYTES * 3)}\nEnter code WXYZ-ABCD\n`);

    const socket = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, socket as never);
    const replayed = socket.sent.join("");

    expect(replayed).toContain("WXYZ-ABCD");
    expect(Buffer.byteLength(replayed)).toBeLessThanOrEqual(
      LOGIN_BACKLOG_MAX_BYTES + 8,
    );
    await h.manager.closeAll();
  });

  it("resets the terminal before replaying a backlog that lost its head", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);

    const line = `${"x".repeat(1023)}\n`;
    const lines = Math.ceil(LOGIN_BACKLOG_MAX_BYTES / line.length) + 4;
    for (let index = 0; index < lines; index += 1) {
      h.processes[0]!.emit("data", `${index}:${line}`);
    }

    const socket = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, socket as never);
    expect(socket.sent[0]).toBe("\u001b[0m");
    await h.manager.closeAll();
  });

  it.each([29_999, 30_000])("counts %d ms from a disconnect during the owner lookup", async elapsed => {
    vi.useFakeTimers();
    try {
      const h = await harness();
      const login = await h.manager.start(h.credential, USER);
      h.processes[0]!.emit("data", "Device prompt\n");
      vi.spyOn(h.store, "getCredential").mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        return h.credential;
      });
      const lost = new FakeSocket();
      const pending = h.manager.attach(h.credential.id, USER, lost, login.sessionId);
      lost.emit("close");
      await vi.advanceTimersByTimeAsync(elapsed);
      await pending;
      expect(lost.sent).toEqual([]);
      const retry = new FakeSocket();
      await h.manager.attach(h.credential.id, USER, retry, login.sessionId);
      if (elapsed < 30_000) {
        expect(retry.sent.join("")).toContain("Device prompt");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.processes[0]!.terminated).toBe(0);
      } else {
        expect(retry.closes[0]?.code).toBe(4404);
        expect(h.processes[0]!.terminated).toBe(1);
      }
      await h.manager.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps pending prompts across repeated disconnects without replaying input or restarting login", async () => {
    vi.useFakeTimers();
    try {
      const h = await harness({ config: { interactiveLoginTimeoutMs: 100_000 } });
      const login = await h.manager.start(h.credential, USER);
      const attach = async () => {
        const socket = new FakeSocket();
        await h.manager.attach(h.credential.id, USER, socket, login.sessionId);
        return socket;
      };
      const first = await attach();
      expect(h.manager.resumableSessionId(h.credential.id, USER.id)).toBeUndefined();
      first.emit("message", "continue\r");
      first.emit("close");
      h.processes[0]!.emit("data", "Enter code SYNTHETIC-CODE\n");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.manager.resumableSessionId(h.credential.id, USER.id)).toBe(login.sessionId);
      const second = await attach();
      first.emit("message", "late\r");
      second.emit("close");
      await vi.advanceTimersByTimeAsync(20_000);
      const third = await attach();
      expect(third.sent.join("")).toContain("SYNTHETIC-CODE");
      expect(h.processes[0]!.written).toEqual(["continue\r"]);
      expect(h.startInteractiveLogin).toHaveBeenCalledTimes(1);
      // Move the wall clock before the timeout callback has a chance to run.
      vi.setSystemTime(new Date(login.expiresAt));
      third.emit("message", "expired\r");
      expect(h.processes[0]!.written).toEqual(["continue\r"]);
      expect((await attach()).closes[0]?.code).toBe(4404);
      expect(h.processes[0]!.terminated).toBe(1);
      await h.manager.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a pending handshake and stale browser actions after cancellation and restart", async () => {
    const h = await harness({ snapshots: ["same", "same"] });
    const old = await h.manager.start(h.credential, USER);
    h.processes[0]!.emit("data", "Old device prompt\n");
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(h.store, "getCredential").mockImplementationOnce(async () => {
      await pending;
      return h.credential;
    });
    const stale = new FakeSocket();
    const attaching = h.manager.attach(h.credential.id, USER, stale, old.sessionId);
    await h.manager.stop(h.credential.id, USER, { abandon: true, sessionId: old.sessionId });
    const next = await h.manager.start(h.credential, USER);
    release();
    await attaching;
    expect(stale.sent).toEqual([]);
    expect(stale.closes[0]?.code).toBe(4404);
    expect(await h.manager.stop(h.credential.id, USER, { sessionId: old.sessionId })).toBe(false);
    const retry = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, retry, old.sessionId);
    expect(retry.closes[0]?.code).toBe(4404);
    expect(h.manager.get(h.credential.id, USER.id)?.sessionId).toBe(next.sessionId);
    expect(h.verify).not.toHaveBeenCalled();
    await h.manager.closeAll();
  });

  it("buffers output while the terminal is gone and replays it on reattach", async () => {
    const h = await harness();
    await h.manager.start(h.credential, USER);
    const first = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, first as never);
    first.emit("close");

    h.processes[0]!.emit("data", "Enter code LATE-CODE\n");

    const second = new FakeSocket();
    await h.manager.attach(h.credential.id, USER, second as never);
    expect(second.closes).toHaveLength(0);
    expect(second.sent.join("")).toContain("LATE-CODE");
    await h.manager.closeAll();
  });
});

/* ---- output redaction --------------------------------------------------- */

describe("interactiveLoginHandshakeRefusal", () => {
  /**
   * R2-10. A deployment without OAuth answers `503 oauth_required` over HTTP;
   * the handshake gets its own `4503` for the same cause rather than folding
   * into the generic 4403, so one deployment does not answer one question two
   * different ways depending on which transport the console reached for.
   */
  it("gives a deployment without OAuth its own close code, distinct from unauthenticated", () => {
    expect(interactiveLoginHandshakeRefusal({ oauthEnabled: false, authenticated: false }))
      .toEqual({ code: 4503, reason: "oauth_required" });
    // Fail-closed regardless of the session: no OAuth means no login path.
    expect(interactiveLoginHandshakeRefusal({ oauthEnabled: false, authenticated: true }))
      .toMatchObject({ code: 4503 });
    expect(interactiveLoginHandshakeRefusal({ oauthEnabled: true, authenticated: false }))
      .toMatchObject({ code: 4403 });
    expect(interactiveLoginHandshakeRefusal({ oauthEnabled: true, authenticated: true })).toBeUndefined();
  });
});

describe("createLoginOutputRedactor", () => {
  function drain(redactor: ReturnType<typeof createLoginOutputRedactor>, chunks: string[]): string {
    return chunks.map((chunk) => redactor.push(chunk)).join("") + redactor.flush();
  }

  it("redacts token shapes and the literals sampled from the credential directory", () => {
    const redactor = createLoginOutputRedactor(["sk-super-secret-literal-value"]);
    const output = drain(redactor, [
      "key=sk-ant-api03-abcdefghijklmno\n",
      "jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\n",
      "stored=sk-super-secret-literal-value\n",
    ]);
    expect(output).not.toContain("sk-ant-api03-abcdefghijklmno");
    expect(output).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(output).not.toContain("sk-super-secret-literal-value");
    expect(output).toContain("[REDACTED]");
  });

  /**
   * Redacting the device code or the verification URL would leave a terminal
   * full of `[REDACTED]` and a feature that cannot be completed at all — the
   * user has to read exactly these two strings off the screen.
   */
  it("leaves the device-flow code and URL verbatim", () => {
    const sample = [
      "First copy your one-time code: WXYZ-ABCD\n",
      "Press Enter to open https://github.com/login/device in your browser…\n",
    ];
    expect(drain(createLoginOutputRedactor(), sample)).toBe(sample.join(""));
  });

  it("redacts a token split across two chunks", () => {
    const token = "sk-ant-api03-0123456789abcdefghij";
    const redactor = createLoginOutputRedactor();
    const output = drain(redactor, [`token=${token.slice(0, 14)}`, `${token.slice(14)}\ndone\n`]);
    expect(output).not.toContain(token);
    expect(output).not.toContain(token.slice(0, 14));
    expect(output).not.toContain(token.slice(14));
    expect(output).toContain("[REDACTED]");
  });

  /**
   * R2-1. The short-token case above passes even with a broken cut rule,
   * because a 34-character token always fits inside the tail window. The real
   * hazard is a token LONGER than that window with a newline in front of it:
   * a rule that lets the newline push the cut past the safe point forwards
   * both halves verbatim, and neither half matches any pattern.
   */
  it("redacts a token longer than the tail buffer even with a newline before it", () => {
    const token = `eyJ${"aB9_-".repeat(120)}`;
    expect(token.length).toBeGreaterThan(256);
    const redactor = createLoginOutputRedactor();
    const head = token.slice(0, 200);
    const rest = token.slice(200);
    const output = drain(redactor, [`ready\naccess_token=${head}`, `${rest}\ndone\n`]);

    expect(output).not.toContain(token);
    expect(output).not.toContain(head);
    expect(output).not.toContain(rest);
    expect(output).toContain("[REDACTED]");
    // The ordinary lines around it still get through.
    expect(output).toContain("ready\n");
    expect(output).toContain("done\n");
  });

  it("flushes complete lines immediately rather than holding ordinary output back", () => {
    const redactor = createLoginOutputRedactor();
    expect(redactor.push("Checking credentials…\nStarting device flow\n")).toBe(
      "Checking credentials…\nStarting device flow\n",
    );
  });

  it("flushes whatever is still held when the stream ends", () => {
    const redactor = createLoginOutputRedactor();
    redactor.push("prompt without newline: eyJhbGciOiJIUzI1NiJ9");
    const tail = redactor.flush();
    expect(tail).toContain("prompt without newline");
    expect(tail).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redactor.flush()).toBe("");
  });

  it("applies a re-sampled literal to output that arrives after the sample", () => {
    const redactor = createLoginOutputRedactor();
    expect(redactor.push("late-token-value-1234\n")).toContain("late-token-value-1234");
    redactor.setLiterals(["late-token-value-1234"]);
    expect(redactor.push("late-token-value-1234\n")).not.toContain("late-token-value-1234");
  });
});
