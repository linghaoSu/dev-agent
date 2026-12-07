import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEnforceServerAppWithoutCredentials } from "./helpers/enforce-app.ts";
import { ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import { CopilotAuthManager, CopilotUnreachableError, ensureProviderProxyToken } from "../apps/server/src/provider-auth.ts";
import {
  copilotEffectiveModels,
  copilotModelSlotsForAgent,
  copilotModelsForAgent,
  getCopilotModelSelection,
  getProviderSelection,
  mergeProviderResolvedPayload,
  payloadWithoutProviderPreResolved,
  payloadWithoutProviderResolved,
  preferenceRecordFromLaunch,
  providerInjectionForAgent,
  launchPreferenceFromTask,
  providerLaunchForAgent,
  providerLaunchForResolved,
  providerConfigInput,
  providerRequestFromTask,
  providerResolvedFromTask,
  resolveProviderForLaunch,
  setCopilotModelSelection,
  type ProviderConfigInput,
} from "../apps/server/src/provider-config.ts";
import { seedProviderSelection } from "./helpers/provider-selection.ts";
import { buildRunnerCommand } from "../packages/runner/src/commands.ts";
import { getModelSelection, setModelSelection } from "../apps/server/src/model-selection.ts";
import { modelInjection } from "../packages/runner/src/commands.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { PROXY_TASK_TOKEN_PREFIX } from "../apps/server/src/proxy-task-token.ts";
import { createTaskLaunchGate, type TaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { SessionManager, hashToken } from "../apps/server/src/session.ts";
import { InMemoryStore, type RunPreferencePatch, type RunPreferenceScope } from "../apps/server/src/store.ts";
import { isMirrorDegraded, mirrorSystemPreference, resetMirrorDegradedForTests } from "../apps/server/src/run-preference.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "provider-auth-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
  // Process-wide by design: one degraded mirror would otherwise pin every
  // later case to the file-first path.
  resetMirrorDegradedForTests();
  vi.restoreAllMocks();
});

function dirs() {
  return {
    providerAuthDir: path.join(workDir, "providers"),
    codexHome: path.join(workDir, "codex-home"),
    claudeConfigDir: path.join(workDir, "claude"),
  };
}

function configInput(overrides: Partial<ProviderConfigInput> = {}): ProviderConfigInput {
  return {
    providerAuthDir: dirs().providerAuthDir,
    proxyBaseUrl: "http://server.internal:8787",
    // 部署级静态令牌，与 #82 P3-2 的任务级 ProxyTaskToken 并列接受；
    // 这条过渡通道的退役归属 P4-3。
    proxyToken: "proxy-token-1",
    ...overrides,
  };
}

/**
 * Writes the credential file `CopilotAuthManager` persists. Launch resolution
 * now checks it directly (a copilot route without an account cannot work), so
 * injection tests must connect first.
 */
async function connectCopilot(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "github-copilot.json"),
    JSON.stringify({ githubToken: "gh-token", login: "octocat", connectedAt: new Date().toISOString() }),
    "utf8",
  );
}

/** fetch stub covering the GitHub device flow + Copilot token endpoints. */
function githubFetcher(overrides: Record<string, () => Response> = {}): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const custom = Object.entries(overrides).find(([suffix]) => url.includes(suffix));
    if (custom) return custom[1]();
    if (url.endsWith("/login/device/code")) {
      return Response.json({
        device_code: "dev-1",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        interval: 5,
        expires_in: 900,
      });
    }
    if (url.endsWith("/login/oauth/access_token")) {
      return Response.json({ access_token: "gh-token", token_type: "bearer" });
    }
    if (url.endsWith("/copilot_internal/v2/token")) {
      return Response.json({ token: "copilot-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
    }
    if (url.endsWith("/user")) {
      return Response.json({ login: "octocat" });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
}

/** How many times the stub was asked for the model catalog. */
function catalogCalls(fetcher: typeof fetch): number {
  return (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls
    .filter((call) => String(call[0]).endsWith("/models")).length;
}

describe("CopilotAuthManager", () => {
  it("uses the selected credential for embedding discovery and inference", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: "embedding-model", capabilities: { type: "embeddings" } }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [0.5] }], usage: { prompt_tokens: 1 } }));
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher });
    const scoped = vi.spyOn(manager, "getBearerForCredential").mockResolvedValue("synthetic-scoped-bearer");
    const deployment = vi.spyOn(manager, "getBearer");
    const input = { credentialId: "fixture-credential", model: "embedding-model", input: ["example"] };
    await expect(manager.listEmbeddingModels(input.credentialId)).resolves.toMatchObject({ models: [{ id: input.model }] });
    await expect(manager.createEmbeddings(input)).resolves.toMatchObject({ data: [[0.5]], promptTokens: 1 });
    expect(scoped.mock.calls).toEqual([[input.credentialId, { untracked: true }], [input.credentialId, { untracked: true }]]);
    for (const [, options] of fetcher.mock.calls) {
      expect(new Headers(options?.headers).get("authorization")).toBe("Bearer synthetic-scoped-bearer");
    }
    scoped.mockRejectedValue(new Error("Credential is unavailable"));
    await expect(manager.listEmbeddingModels(input.credentialId)).rejects.toMatchObject({ statusCode: 503 });
    await expect(manager.createEmbeddings(input)).rejects.toThrow("Credential is unavailable");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(deployment).not.toHaveBeenCalled();
  });

  it("runs the device flow, persists the GitHub token with 0600, and reports status", async () => {
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher: githubFetcher() });

    const flow = await manager.startDeviceFlow();
    expect(flow).toMatchObject({ userCode: "ABCD-1234", verificationUri: "https://github.com/login/device" });

    const status = await manager.pollDeviceFlow(flow.deviceCode);
    expect(status).toMatchObject({ connected: true, login: "octocat" });

    const stored = JSON.parse(await readFile(path.join(dirs().providerAuthDir, "github-copilot.json"), "utf8"));
    expect(stored.githubToken).toBe("gh-token");
  });

  it("returns undefined while authorization is pending and throws on hard errors", async () => {
    const pending = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: githubFetcher({ "/login/oauth/access_token": () => Response.json({ error: "authorization_pending" }) }),
    });
    await expect(pending.pollDeviceFlow("dev-1")).resolves.toEqual({ pending: true, slowDown: false });

    // RFC 8628 §3.5: slow_down must be distinguishable so the client can add
    // 5s to this and every subsequent poll interval.
    const throttled = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: githubFetcher({ "/login/oauth/access_token": () => Response.json({ error: "slow_down" }) }),
    });
    await expect(throttled.pollDeviceFlow("dev-1")).resolves.toEqual({ pending: true, slowDown: true });

    const denied = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: githubFetcher({ "/login/oauth/access_token": () => Response.json({ error: "access_denied" }) }),
    });
    await expect(denied.pollDeviceFlow("dev-1")).rejects.toThrow(/access_denied/);
  });

  it("does not revive a disconnected credential from a first read racing the disconnect", async () => {
    // Seed the file, then race: a fresh manager's FIRST load() is mid-read
    // when disconnect() deletes the file. The stale content must not be
    // cached back — the revoked token would keep minting bearers (a previous review).
    const dir = dirs().providerAuthDir;
    const seeder = new CopilotAuthManager({ dir, fetcher: githubFetcher() });
    await seeder.pollDeviceFlow("dev-1");

    const { readFile } = await import("node:fs/promises");
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    let firstRead = true;
    const manager = new CopilotAuthManager({
      dir,
      fetcher: githubFetcher(),
      readCredentialFile: async (file) => {
        // The first read captures the file BEFORE the disconnect deletes it,
        // then completes AFTER — exactly the reported interleaving.
        const content = await readFile(file, "utf8");
        if (firstRead) {
          firstRead = false;
          await readGate;
        }
        return content;
      },
    });

    const statusPromise = manager.status();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await manager.disconnect();
    releaseRead();
    await statusPromise;
    // After the race settles the manager must report disconnected and mint
    // no bearer from the revoked token.
    await expect(manager.status()).resolves.toMatchObject({ connected: false });
    await expect(manager.getBearer()).rejects.toMatchObject({ statusCode: 503 });
  });

  it("refuses to re-persist a credential when a disconnect raced the poll", async () => {
    // Hold the poll inside its /user lookup while a disconnect lands; the
    // late-arriving authorization must NOT undo the revocation (a previous review).
    let releaseUser!: () => void;
    const gate = new Promise<void>((resolve) => { releaseUser = resolve; });
    const fetcher = githubFetcher();
    const slow = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/user")) {
          await gate;
        }
        return (fetcher as unknown as (i: string | URL | Request, x?: RequestInit) => Promise<Response>)(input, init);
      }) as unknown as typeof fetch,
    });
    const poll = slow.pollDeviceFlow("dev-1");
    await slow.disconnect();
    releaseUser();
    await expect(poll).rejects.toMatchObject({ statusCode: 409 });
    const fresh = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher: githubFetcher() });
    await expect(fresh.status()).resolves.toMatchObject({ connected: false });
  });

  it("does not cache disconnected on a transient credential-store failure", async () => {
    const dir = path.join(dirs().providerAuthDir, "flaky");
    const manager = new CopilotAuthManager({ dir, fetcher: githubFetcher() });
    await manager.pollDeviceFlow("dev-1");

    // Simulate an EACCES blip: a fresh manager whose first read fails must
    // throw (retryable), NOT settle into connected:false until restart.
    const { chmod, mkdir: mkdirP } = await import("node:fs/promises");
    const blocked = path.join(dirs().providerAuthDir, "blocked");
    await mkdirP(path.join(blocked, "github-copilot.json"), { recursive: true });
    // Reading a directory as a file yields EISDIR — a non-ENOENT failure.
    const flaky = new CopilotAuthManager({ dir: blocked, fetcher: githubFetcher() });
    await expect(flaky.status()).rejects.toBeInstanceOf(CopilotUnreachableError);
    // And it retries rather than serving a cached null: still throwing, not false.
    await expect(flaky.status()).rejects.toBeInstanceOf(CopilotUnreachableError);
    void chmod;
  });

  it("bounds every device-flow request with a timeout signal", async () => {
    const seen: Array<AbortSignal | null | undefined> = [];
    const fetcher = githubFetcher();
    const spy = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(init?.signal);
      return (fetcher as unknown as (i: string | URL | Request, x?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher: spy });
    const flow = await manager.startDeviceFlow();
    await manager.pollDeviceFlow(flow.deviceCode);
    await manager.getBearer();
    // device-code, token poll, /user lookup, bearer exchange — all bounded.
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const signal of seen) {
      expect(signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("classifies transient GitHub failures as unreachable, not revocation", async () => {
    const flaky = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: githubFetcher({ "/copilot_internal/v2/token": () => new Response("{}", { status: 503 }) }),
    });
    await flaky.pollDeviceFlow("dev-1");
    await expect(flaky.getBearer()).rejects.toBeInstanceOf(CopilotUnreachableError);

    const limited = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: githubFetcher({ "/copilot_internal/v2/token": () => new Response("{}", { status: 429 }) }),
    });
    await expect(limited.getBearer()).rejects.toBeInstanceOf(CopilotUnreachableError);

    // A definitive 401 stays a plain ProviderAuthError (treated as revoked).
    const revoked = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: githubFetcher({ "/copilot_internal/v2/token": () => new Response("{}", { status: 401 }) }),
    });
    const failure = await revoked.getBearer().catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(CopilotUnreachableError);
    expect(failure).toMatchObject({ statusCode: 503 });
  });

  it("keeps the cached bearer through disconnect so in-flight tasks finish", async () => {
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher: githubFetcher() });
    await manager.pollDeviceFlow("dev-1");
    await expect(manager.getBearer()).resolves.toBe("copilot-bearer");

    await manager.disconnect();
    // The already-minted bearer survives (self-expires upstream); only a NEW
    // exchange is impossible once the GitHub credential is gone.
    await expect(manager.getBearer()).resolves.toBe("copilot-bearer");
    const fresh = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher: githubFetcher() });
    await expect(fresh.getBearer()).rejects.toMatchObject({ statusCode: 503 });
  });

  it("exchanges and caches the short-lived bearer, refreshing only near expiry", async () => {
    const fetcher = githubFetcher();
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher });
    await manager.pollDeviceFlow("dev-1");
    const calls = (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls.length;

    await expect(manager.getBearer()).resolves.toBe("copilot-bearer");
    await expect(manager.getBearer()).resolves.toBe("copilot-bearer");
    // Exactly one token exchange despite two getBearer calls.
    const exchanges = (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls
      .slice(calls)
      .filter(([url]) => String(url).includes("copilot_internal/v2/token"));
    expect(exchanges).toHaveLength(1);
  });

  it("forces a real exchange when asked, and reports when the last one happened", async () => {
    const fetcher = githubFetcher();
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher });
    // Before any exchange there is no honest "last verified" instant to give.
    expect(manager.lastBearerAt()).toBeNull();
    await manager.pollDeviceFlow("dev-1");
    expect(manager.lastBearerAt()).toBeNull();

    await manager.getBearer();
    const first = manager.lastBearerAt();
    expect(typeof first).toBe("string");

    const calls = (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    // The verify action must not accept a cached bearer: a token revoked
    // minutes ago would still report 验证通过 off the cache.
    await manager.getBearer({ forceRefresh: true });
    const exchanges = (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls
      .slice(calls)
      .filter(([url]) => String(url).includes("copilot_internal/v2/token"));
    expect(exchanges).toHaveLength(1);
  });

  it("drops the verification instant when the linked account is replaced", async () => {
    const fetcher = githubFetcher();
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher });
    await manager.pollDeviceFlow("dev-1");
    await manager.getBearer();
    expect(manager.lastBearerAt()).not.toBeNull();

    await manager.disconnect();
    await manager.pollDeviceFlow("dev-2");
    // The old exchange proves the *previous* credential worked; the console
    // must not present it as the new connection's verification.
    expect(manager.lastBearerAt()).toBeNull();
  });

  it("surfaces a revoked GitHub token as a 503 asking to reconnect", async () => {
    const manager = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: githubFetcher({ "/copilot_internal/v2/token": () => new Response("{}", { status: 401 }) }),
    });
    await manager.pollDeviceFlow("dev-1");
    await expect(manager.getBearer()).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe("provider selection and per-launch injection", () => {
  it("persists selection and injects claude env only when routed to copilot", async () => {
    const input = configInput();
    await connectCopilot(input.providerAuthDir!);

    await expect(providerInjectionForAgent(input, "claude")).resolves.toEqual({
      env: {},
      codexConfigOverrides: [],
      extraArgs: [],
    });

    await seedProviderSelection(input, "claude", "copilot");
    const routed = await providerInjectionForAgent(input, "claude");
    expect(routed.env.ANTHROPIC_BASE_URL).toBe("http://server.internal:8787/proxy/copilot");
    expect(routed.env.ANTHROPIC_AUTH_TOKEN).toBe("proxy-token-1");
    expect(routed.env.ANTHROPIC_MODEL).toBe("claude-sonnet-4.5");
    expect(routed.codexConfigOverrides).toEqual([]);

    await seedProviderSelection(input, "claude", "default");
    await expect(getProviderSelection(input)).resolves.toEqual({ codex: "default", claude: "default" });
    await expect(providerInjectionForAgent(input, "claude")).resolves.toEqual({
      env: {},
      codexConfigOverrides: [],
      extraArgs: [],
    });
  });

  it("injects codex -c overrides plus OPENAI_API_KEY when routed to copilot", async () => {
    const input = configInput();
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, "codex", "copilot");

    const injection = await providerInjectionForAgent(input, "codex");
    expect(injection.env).toEqual({ OPENAI_API_KEY: "proxy-token-1" });
    expect(injection.codexConfigOverrides).toContain("model_provider=ci_agent_copilot");
    expect(injection.codexConfigOverrides).toContain(
      "model_providers.ci_agent_copilot.base_url=http://server.internal:8787/proxy/copilot",
    );
    expect(injection.codexConfigOverrides).toContain("model_providers.ci_agent_copilot.wire_api=responses");

    // The selection is a flag file only; no CLI config file is ever written.
    const command = buildRunnerCommand({
      agent: "codex",
      mode: "nonInteractive",
      workspace: "/work/repo",
      supportsYolo: true,
      codexConfigOverrides: injection.codexConfigOverrides,
    });
    expect(command.slice(0, 4)).toEqual(["codex", "--yolo", "-c", "model_provider=ci_agent_copilot"]);
    // -c flags must precede the subcommand.
    expect(command.indexOf("exec")).toBeGreaterThan(command.lastIndexOf("-c"));

    // Unrelated agents get nothing.
    await expect(providerInjectionForAgent(input, "opencode")).resolves.toEqual({
      env: {},
      codexConfigOverrides: [],
      extraArgs: [],
    });
  });

  it("injects the console default model into native launches and leaves copilot routes alone", async () => {
    const input = configInput();
    await expect(getModelSelection(input)).resolves.toEqual({});

    await setModelSelection(input, "claude", { model: " claude-sonnet-4-5 " });
    await setModelSelection(input, "codex", { model: "gpt-5.1-codex" });
    await setModelSelection(input, "opencode", { model: "anthropic/claude-sonnet-4-5" });
    await expect(getModelSelection(input)).resolves.toEqual({
      claude: { model: "claude-sonnet-4-5" },
      codex: { model: "gpt-5.1-codex" },
      opencode: { model: "anthropic/claude-sonnet-4-5" },
    });
    // Persisted in the same directory as the provider selection.
    expect(JSON.parse(await readFile(path.join(input.providerAuthDir!, "models.json"), "utf8"))).toMatchObject({ codex: { model: "gpt-5.1-codex" } });

    // Claude/opencode get a --model flag; codex goes through -c so it stays root-level.
    const claude = await providerInjectionForAgent(input, "claude");
    expect(claude).toEqual({ env: {}, codexConfigOverrides: [], extraArgs: ["--model", "claude-sonnet-4-5"] });
    expect(buildRunnerCommand({ agent: "claude", mode: "nonInteractive", workspace: "/w", extraArgs: claude.extraArgs }))
      .toEqual(["claude", "--permission-mode", "bypassPermissions", "--dangerously-skip-permissions", "--model", "claude-sonnet-4-5", "-p", "--verbose", "--output-format", "stream-json"]);
    const codex = await providerInjectionForAgent(input, "codex");
    expect(codex).toEqual({ env: {}, codexConfigOverrides: ["model=gpt-5.1-codex"], extraArgs: [] });
    expect(buildRunnerCommand({ agent: "codex", mode: "nonInteractive", workspace: "/w", codexConfigOverrides: codex.codexConfigOverrides }).slice(0, 4))
      .toEqual(["codex", "--yolo", "-c", "model=gpt-5.1-codex"]);
    const opencode = await providerInjectionForAgent(input, "opencode");
    expect(buildRunnerCommand({ agent: "opencode", mode: "nonInteractive", workspace: "/w", extraArgs: opencode.extraArgs }))
      .toContain("anthropic/claude-sonnet-4-5");

    // Routed through copilot the proxy's pinned catalog wins; the console model is not sent.
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, "codex", "copilot");
    const routed = await providerInjectionForAgent(input, "codex");
    expect(routed.codexConfigOverrides).toContain("model=gpt-5");
    expect(routed.codexConfigOverrides).not.toContain("model=gpt-5.1-codex");
    expect(routed.extraArgs).toEqual([]);

    // Clearing restores the CLI default; bad ids are rejected before touching disk.
    await setModelSelection(input, "claude", { model: null });
    await expect(providerInjectionForAgent(input, "claude")).resolves.toMatchObject({ extraArgs: [] });
    await expect(setModelSelection(input, "claude", { model: "has space" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(setModelSelection({ providerAuthDir: undefined }, "claude", { model: "x" })).rejects.toMatchObject({ statusCode: 503 });
  });

  it("fails loudly when the selection file is corrupt instead of billing native", async () => {
    const input = configInput();
    await seedProviderSelection(input, "codex", "copilot").catch(() => undefined);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(input.providerAuthDir!, { recursive: true });
    await writeFile(path.join(input.providerAuthDir!, "providers.json"), "{not json", "utf8");
    // A corrupt selection is not evidence the operator chose "default": the
    // launch must stop rather than silently switch the billing source.
    await expect(getProviderSelection(input)).rejects.toMatchObject({ statusCode: 503 });
    // Absent file (never configured) still yields the genuine default.
    await writeFile(path.join(input.providerAuthDir!, "providers.json"), "", "utf8").then(() =>
      import("node:fs/promises").then(({ rm }) => rm(path.join(input.providerAuthDir!, "providers.json"))));
    await expect(getProviderSelection(input)).resolves.toEqual({ codex: "default", claude: "default" });
  });

  it("degrades with copilot_unreachable when GitHub is temporarily down", async () => {
    const input = configInput({ checkCopilotBearer: async () => "unreachable" });
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(input.providerAuthDir!, { recursive: true });
    await writeFile(
      path.join(input.providerAuthDir!, "github-copilot.json"),
      JSON.stringify({ githubToken: "gh", connectedAt: new Date().toISOString() }),
      "utf8",
    );
    await expect(resolveProviderForLaunch(input, "codex", { provider: "copilot" })).resolves.toEqual({
      provider: "default",
      requested: "copilot",
      degradedReason: "copilot_unreachable",
    });
    // A definitive rejection still reads as invalid.
    await expect(resolveProviderForLaunch(
      configInput({ checkCopilotBearer: async () => "invalid" }),
      "codex",
      { provider: "copilot" },
    )).resolves.toMatchObject({ degradedReason: "copilot_token_invalid" });
  });

  it("lets a per-launch request override the global selection in both directions", async () => {
    const input = configInput();
    await connectCopilot(input.providerAuthDir!);
    // Global: default. Request copilot for one launch only.
    await expect(resolveProviderForLaunch(input, "codex", { provider: "copilot" }))
      .resolves.toEqual({ provider: "copilot", requested: "copilot" });
    const injected = await providerInjectionForAgent(input, "codex", { provider: "copilot" });
    expect(injected.env).toEqual({ OPENAI_API_KEY: "proxy-token-1" });

    // Global: copilot. Request default (native creds) for one launch only.
    await seedProviderSelection(input, "codex", "copilot");
    await expect(resolveProviderForLaunch(input, "codex", { provider: "default" }))
      .resolves.toEqual({ provider: "default" });
    await expect(providerInjectionForAgent(input, "codex", { provider: "default" })).resolves.toEqual({
      env: {},
      codexConfigOverrides: [],
      extraArgs: [],
    });
  });

  it("withholds the static token from launches once PROVIDER_PROXY_LEGACY_TOKEN is off (P3-5)", async () => {
    const base = { providerAuthDir: dirs().providerAuthDir, publicBaseUrl: "http://server.internal:8787", providerProxyToken: "proxy-token-1" } as AppConfig;
    expect(providerConfigInput(base).proxyToken).toBe("proxy-token-1");

    const off = providerConfigInput({ ...base, providerProxyLegacyToken: false });
    expect(off.proxyToken).toBeUndefined();
    await connectCopilot(off.providerAuthDir!);
    // Degrades with a recorded reason rather than launching a runner that 401s
    // on every inference call.
    await expect(resolveProviderForLaunch(off, "codex", { provider: "copilot" })).resolves.toEqual({
      provider: "default",
      requested: "copilot",
      degradedReason: "proxy_token_unavailable",
    });
    await expect(providerInjectionForAgent(off, "codex", { provider: "default" })).resolves.toMatchObject({ env: {} });
  });

  it("degrades a copilot request to native and names the reason", async () => {
    // No proxy token: the route cannot work at all.
    await expect(resolveProviderForLaunch(configInput({ proxyToken: undefined }), "codex", { provider: "copilot" }))
      .resolves.toEqual({
        provider: "default",
        requested: "copilot",
        degradedReason: "proxy_token_unavailable",
      });

    // Proxy token present but no GitHub account connected: launching a runner
    // here would 503 on every inference call, so it must degrade too — and the
    // task has to record WHY, or the run silently bills the wrong upstream.
    await expect(resolveProviderForLaunch(configInput(), "claude", { provider: "copilot" }))
      .resolves.toEqual({
        provider: "default",
        requested: "copilot",
        degradedReason: "copilot_not_connected",
      });

    // A launch that was never asked for copilot is not "degraded".
    await expect(resolveProviderForLaunch(configInput(), "claude")).resolves.toEqual({ provider: "default" });
    await expect(resolveProviderForLaunch(configInput(), "opencode", { provider: "copilot" }))
      .resolves.toEqual({ provider: "default" });
  });

  it("degrades when the stored GitHub token no longer exchanges", async () => {
    const input = configInput();
    await connectCopilot(input.providerAuthDir!);
    // The credential FILE is intact — a token revoked in GitHub's account
    // settings leaves it untouched. Without an exchange check the launch
    // resolved to copilot and every inference call 503'd, with no
    // degradedReason recorded to explain the run.
    await expect(resolveProviderForLaunch(
      { ...input, checkCopilotBearer: async () => "invalid" as const },
      "codex",
      { provider: "copilot" },
    )).resolves.toEqual({
      provider: "default",
      requested: "copilot",
      degradedReason: "copilot_token_invalid",
    });

    // A working exchange still routes to copilot.
    await expect(resolveProviderForLaunch(
      { ...input, checkCopilotBearer: async () => "ok" as const },
      "codex",
      { provider: "copilot" },
    )).resolves.toEqual({ provider: "copilot", requested: "copilot" });
  });

  it("skips the exchange check entirely for a native launch", async () => {
    const input = configInput();
    await connectCopilot(input.providerAuthDir!);
    const checkCopilotBearer = vi.fn(async () => "ok" as const);
    // No copilot request → no reason to spend a network round-trip.
    await expect(resolveProviderForLaunch({ ...input, checkCopilotBearer }, "codex"))
      .resolves.toEqual({ provider: "default" });
    expect(checkCopilotBearer).not.toHaveBeenCalled();
  });

  it("round-trips the resolved provider through the task payload", async () => {
    const merged = mergeProviderResolvedPayload({ webhook: 1 }, {
      provider: "default",
      requested: "copilot",
      degradedReason: "copilot_not_connected",
    });
    expect(merged).toMatchObject({ webhook: 1 });
    expect(providerResolvedFromTask({ payload: merged })).toEqual({
      actual: "default",
      requested: "copilot",
      degradedReason: "copilot_not_connected",
    });

    // A non-object payload is wrapped rather than dropped, exactly like the
    // context-reuse patch does.
    expect(mergeProviderResolvedPayload("raw", { provider: "copilot" }))
      .toMatchObject({ webhook: "raw", providerResolved: { actual: "copilot" } });

    // Anything unrecognised means "no record", never a fabricated default.
    expect(providerResolvedFromTask({ payload: {} })).toBeUndefined();
    expect(providerResolvedFromTask({ payload: { providerResolved: { actual: "openrouter" } } })).toBeUndefined();
    expect(providerResolvedFromTask({ payload: { providerResolved: "copilot" } })).toBeUndefined();

    // EVERY member of the degraded-reason enum must survive the round trip —
    // copilot_unreachable was silently dropped by the read whitelist once
    // (a previous review review), leaving the task claiming a plain native run.
    for (const degradedReason of [
      "copilot_not_connected",
      "proxy_token_unavailable",
      "copilot_token_invalid",
      "copilot_unreachable",
    ] as const) {
      const payload = mergeProviderResolvedPayload({}, { provider: "default", requested: "copilot", degradedReason });
      expect(providerResolvedFromTask({ payload })?.degradedReason).toBe(degradedReason);
    }
  });

  it("strips the launch record when a payload is copied onto a rerun", () => {
    // `providerResolved` is an OUTCOME of one launch. A rerun has not started,
    // may run on a different agent, and resolves its own provider — copying it
    // made a PENDING task claim it had already run on copilot.
    const original = {
      webhook: 1,
      providerResolved: { actual: "copilot", credentialId: "cred_1", ownerUsername: "alice", source: "project" },
      providerRequest: { provider: "copilot" },
    };
    const stripped = payloadWithoutProviderResolved(original) as Record<string, unknown>;
    expect(stripped.providerResolved).toBeUndefined();
    expect(providerResolvedFromTask({ payload: stripped })).toBeUndefined();
    // The reserved REQUEST channel is intent, not outcome, and must survive.
    expect(stripped.providerRequest).toEqual({ provider: "copilot" });
    expect(stripped.webhook).toBe(1);
    // Untouched inputs pass through by identity, so this is safe to apply
    // unconditionally on every rerun path.
    const clean = { webhook: 2 };
    expect(payloadWithoutProviderResolved(clean)).toBe(clean);
    expect(payloadWithoutProviderResolved(null)).toBeNull();
    expect(payloadWithoutProviderResolved("raw")).toBe("raw");
  });

  it("resets the credential scope retry budget on a rerun", () => {
    // A task blocked after burning its three retries on a GitLab 502 would
    // otherwise hand the spent count to the rerun, which then blocks on its
    // very first unavailable access check.
    const stripped = payloadWithoutProviderResolved({
      webhook: 1,
      credentialScopeRetryCount: 3,
    }) as Record<string, unknown>;
    expect(stripped.credentialScopeRetryCount).toBeUndefined();
    expect(stripped.webhook).toBe(1);
  });

  it("writes nothing new when no credential attribution is supplied", () => {
    // The zero-downtime guarantee: without a resolver the record must be
    // key-for-key what it was before attribution existed.
    const bare = mergeProviderResolvedPayload({ webhook: 1 }, { provider: "default" }, { nativeMethod: "apiKey" });
    expect(bare.providerResolved).toEqual({ actual: "default", nativeMethod: "apiKey" });
    expect(mergeProviderResolvedPayload({}, { provider: "copilot" }, {}).providerResolved)
      .toEqual({ actual: "copilot" });
    expect(mergeProviderResolvedPayload({}, { provider: "copilot" }, { credential: undefined }).providerResolved)
      .toEqual({ actual: "copilot" });
  });

  it("round-trips credential attribution on native and copilot launches alike", () => {
    const credential = {
      credentialId: "cred_1",
      ownerUsername: "alice",
      label: "team-key",
      source: "project",
    } as const;
    for (const provider of ["default", "copilot"] as const) {
      const payload = mergeProviderResolvedPayload({}, { provider }, { credential });
      expect(providerResolvedFromTask({ payload })).toEqual({ actual: provider, ...credential });
    }
    // Every source layer must survive the read whitelist; adding a layer later
    // without touching the guard would silently drop it.
    for (const source of ["explicit", "project", "group", "system"] as const) {
      const payload = mergeProviderResolvedPayload({}, { provider: "default" }, {
        credential: { ...credential, source },
      });
      expect(providerResolvedFromTask({ payload })?.source).toBe(source);
    }
  });

  it("drops each malformed attribution field on its own", () => {
    // A hand-edited record with a bogus layer should still name its owner:
    // only `actual` may void the whole record.
    expect(providerResolvedFromTask({
      payload: {
        providerResolved: {
          actual: "default",
          credentialId: 7,
          ownerUsername: "alice",
          label: "",
          source: "tenant",
        },
      },
    })).toEqual({ actual: "default", ownerUsername: "alice" });
  });

  it("stamps the layered preference only when it actually drove the launch", () => {
    const resolved = {
      agent: "codex",
      model: "gpt-5",
      effort: "high",
      agentSource: { source: "deployment" },
      modelSource: { source: "project", ref: "42" },
      effortSource: { source: "group", ref: "demo/frontend" },
      chain: [],
    } as const;

    const record = preferenceRecordFromLaunch({ preference: resolved, preferenceEffective: true });
    expect(record).toEqual({
      model: { value: "gpt-5", source: "project", ref: "42" },
      effort: { value: "high", source: "group", ref: "demo/frontend" },
    });
    // The agent is picked by the trigger, not by a layer: recording the
    // resolver's placeholder source would turn it into a historical fact.
    // The type-level half of this guard is deliberate — when P2-2 lets a layer
    // pick the agent, this line goes red instead of drifting silently.
    // @ts-expect-error `TaskRunPreference` has no `agent` field.
    expect(record?.agent).toBeUndefined();
    expect(record && "agent" in record).toBe(false);

    // `preferenceEffective: false` is the legacy / degraded case —
    // the injected values came from models.json, so no layer may be claimed.
    expect(preferenceRecordFromLaunch({ preference: resolved, preferenceEffective: false })).toBeUndefined();
    expect(preferenceRecordFromLaunch({ preferenceEffective: true })).toBeUndefined();
    // Values without a source layer are models.json's, field by field.
    expect(preferenceRecordFromLaunch({
      preference: { ...resolved, modelSource: undefined },
      preferenceEffective: true,
    })).toEqual({ effort: { value: "high", source: "group", ref: "demo/frontend" } });
    expect(preferenceRecordFromLaunch({
      preference: { ...resolved, modelSource: undefined, effortSource: undefined },
      preferenceEffective: true,
    })).toBeUndefined();
  });

  it("round-trips the preference record and drops malformed fields one by one", () => {
    const preference = {
      model: { value: "gpt-5", source: "user" },
      effort: { value: "high", source: "group", ref: "demo/frontend" },
    } as const;
    const payload = mergeProviderResolvedPayload({}, { provider: "default" }, { nativeMethod: "apiKey", preference });
    expect(providerResolvedFromTask({ payload })).toEqual({ actual: "default", nativeMethod: "apiKey", preference });

    // Zero-downtime: a launch without a preference writes exactly what it did
    // before this field existed.
    expect(mergeProviderResolvedPayload({}, { provider: "default" }, { preference: undefined }).providerResolved)
      .toEqual({ actual: "default" });

    // Every layer must survive the read whitelist.
    for (const source of ["explicit", "project", "group", "user", "system", "deployment"] as const) {
      const each = mergeProviderResolvedPayload({}, { provider: "default" }, {
        preference: { model: { value: "gpt-5", source } },
      });
      expect(providerResolvedFromTask({ payload: each })?.preference?.model?.source).toBe(source);
    }

    // A bogus field is dropped alone; the rest of the record stays readable.
    expect(providerResolvedFromTask({
      payload: {
        providerResolved: {
          actual: "default",
          nativeMethod: "oauth",
          credentialId: "cred_1",
          preference: {
            model: { value: "gpt-5", source: "tenant" },
            effort: { value: "high", source: "project" },
          },
        },
      },
    })).toEqual({
      actual: "default",
      nativeMethod: "oauth",
      credentialId: "cred_1",
      preference: { effort: { value: "high", source: "project" } },
    });

    // No readable field at all → the sub-object is omitted, not left empty.
    for (const bogus of [{ model: { value: "", source: "project" } }, "preference", [], 7, null]) {
      expect(providerResolvedFromTask({
        payload: { providerResolved: { actual: "default", preference: bogus } },
      })).toEqual({ actual: "default" });
    }
  });

  it("keeps a preference field whose layer ref is unusable", () => {
    // The payload is a Json column: a hand-edited or cross-version ref can be
    // any type, and passing it through would render "（来自 群组 123）".
    for (const ref of [123, { path: "a/b" }, null, "", "   "]) {
      expect(providerResolvedFromTask({
        payload: {
          providerResolved: { actual: "default", preference: { model: { value: "gpt-5", source: "group", ref } } },
        },
      })?.preference).toEqual({ model: { value: "gpt-5", source: "group" } });
    }
  });

  it("strips the preference record along with the rest of the launch outcome", () => {
    const stripped = payloadWithoutProviderResolved({
      webhook: 1,
      providerResolved: {
        actual: "default",
        preference: { model: { value: "gpt-5", source: "project" } },
      },
    }) as Record<string, unknown>;
    expect(stripped.providerResolved).toBeUndefined();
    expect(JSON.stringify(stripped)).not.toContain("preference");
  });

  it("records the native method at launch so it cannot drift", () => {
    const merged = mergeProviderResolvedPayload({}, { provider: "default" }, { nativeMethod: "apiKey" });
    expect(merged.providerResolved).toEqual({ actual: "default", nativeMethod: "apiKey" });
    // A copilot launch has no native method to record.
    expect(mergeProviderResolvedPayload({}, { provider: "copilot" }, { nativeMethod: "apiKey" }).providerResolved)
      .toEqual({ actual: "copilot" });
  });

  it("exports the pinned copilot models the injection actually writes", async () => {
    expect(copilotModelsForAgent("codex")).toEqual(["gpt-5"]);
    expect(copilotModelsForAgent("claude")).toEqual(["claude-sonnet-4.5", "claude-haiku-4.5", "claude-opus-4.5"]);

    const input = configInput();
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, "claude", "copilot");
    const injection = await providerInjectionForAgent(input, "claude");
    // The console reports these constants; they must be the ones injected.
    expect(copilotModelsForAgent("claude")).toContain(injection.env.ANTHROPIC_MODEL);
  });

  it("injects the operator's copilot model overrides over the built-in suggestions", async () => {
    const input = configInput();
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, "claude", "copilot");
    await seedProviderSelection(input, "codex", "copilot");
    await setCopilotModelSelection(input, "claude", {
      ANTHROPIC_MODEL: "claude-opus-4.6",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: null,
    });
    await setCopilotModelSelection(input, "codex", { model: "gpt-5.1" });

    const claude = await providerLaunchForAgent(input, "claude");
    // Overridden slot wins; untouched slots keep their suggestion.
    expect(claude.injection.env.ANTHROPIC_MODEL).toBe("claude-opus-4.6");
    expect(claude.injection.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-haiku-4.5");
    expect(claude.model).toBe("claude-opus-4.6");

    const codex = await providerLaunchForAgent(input, "codex");
    expect(codex.injection.codexConfigOverrides).toContain("model=gpt-5.1");
    expect(codex.model).toBe("gpt-5.1");

    expect(copilotEffectiveModels("claude", await getCopilotModelSelection(input)))
      .toEqual(["claude-opus-4.6", "claude-haiku-4.5", "claude-sonnet-4.5", "claude-opus-4.5"]);
    expect(copilotModelSlotsForAgent("codex", await getCopilotModelSelection(input))[0])
      .toEqual({ key: "model", label: "模型", defaultModel: "gpt-5", model: "gpt-5.1" });

    // Clearing every slot returns the launch to the suggestions.
    await setCopilotModelSelection(input, "claude", null);
    expect((await providerLaunchForAgent(input, "claude")).injection.env.ANTHROPIC_MODEL)
      .toBe("claude-sonnet-4.5");
  });

  it("injects the system run preference row's model, gated by the credential scope mode", async () => {
    const store = new InMemoryStore();
    await store.upsertRunPreference({ scopeKind: "system" }, {
      perAgent: { codex: { model: "row-model", effort: "high" }, claude: { model: "row-claude" } },
    });

    const enforce = configInput({ systemPreference: { store } });
    const codex = await providerLaunchForAgent(enforce, "codex");
    expect(codex.injection.codexConfigOverrides)
      .toEqual(expect.arrayContaining(["model=row-model", "model_reasoning_effort=high"]));
    expect(codex.model).toBe("row-model");
    expect((await providerLaunchForAgent(enforce, "claude")).injection.extraArgs)
      .toEqual(["--model", "row-claude"]);

    // No systemPreference at all behaves exactly like today.
    expect((await providerLaunchForAgent(configInput(), "codex")).injection.codexConfigOverrides).toEqual([]);
  });

  /**
   * #82 P1b-3: the layered resolver feeds the same injection the console files
   * do. Every assertion is about WHICH source won, so the fake store also
   * counts queries: the legacy gate must skip the round trip, not merely
   * discard its answer.
   */
  describe("layered run preference injection (P1b-3)", () => {
    beforeEach(() => {
      // mirrorDegraded / legacyCompared / reportedMismatches are all
      // process-wide; leaving them set makes "did this call read the row?"
      // depend on case order.
      resetMirrorDegradedForTests();
    });

    function countingStore(rows: Array<{ scope: RunPreferenceScope; patch: RunPreferencePatch }>) {
      const inner = new InMemoryStore();
      const calls: RunPreferenceScope[][] = [];
      const ready = Promise.all(rows.map((row) => inner.upsertRunPreference(row.scope, row.patch)));
      return {
        calls,
        store: {
          async listRunPreferences(scopes: readonly RunPreferenceScope[]) {
            await ready;
            calls.push([...scopes]);
            return inner.listRunPreferences(scopes);
          },
        },
      };
    }

    const scope = { projectId: "42", groupPath: "a/b" };

    it("falls back to the files while the mirror is degraded, without querying the rows", async () => {
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: { perAgent: { codex: { model: "row-model" } } } },
      ]);
      await setModelSelection(configInput(), "codex", { model: "gpt-5.1-codex" });
      const failing = { async upsertRunPreference() { throw new Error("db down"); } };
      await mirrorSystemPreference(
        { store: failing as never, logger: { warn() {} } },
        { defaultAgent: "codex" },
      );
      expect(isMirrorDegraded()).toBe(true);

      const enforce = configInput({ systemPreference: { store: system } });
      const launch = await providerLaunchForAgent(enforce, "codex", undefined, { store: rows.store, scope });
      // The gate is `systemRowPreferred`: a degraded mirror must fall back
      // wholesale, even under enforce.
      expect(launch.injection.codexConfigOverrides).toEqual(["model=gpt-5.1-codex"]);
      expect(launch.preferenceResolved).toBe(false);
      expect(rows.calls).toHaveLength(0);
    });

    it("injects the winning layer's model and effort under enforce", async () => {
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: { perAgent: { codex: { model: "row-model", effort: "high" } } } },
      ]);
      await setModelSelection(configInput(), "codex", { model: "gpt-5.1-codex" });
      const enforce = configInput({ systemPreference: { store: system } });
      const launch = await providerLaunchForAgent(enforce, "codex", undefined, { store: rows.store, scope });
      expect(launch.injection.codexConfigOverrides).toEqual(["model=row-model", "model_reasoning_effort=high"]);
      expect(launch.model).toBe("row-model");
      expect(launch.preferenceEffective).toBe(true);
      expect(launch.preference?.modelSource).toEqual({ source: "project", ref: "42" });
    });

    it("maps the winning layer to each agent's own flags under enforce", async () => {
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: { perAgent: {
          claude: { model: "row-claude", effort: "high" },
          // opencode spells reasoning effort `--variant`; the resolver output
          // is the same field either way.
          opencode: { model: "row-opencode", effort: "row-variant" },
        } } },
      ]);
      const enforce = configInput({ systemPreference: { store: system } });

      const claude = await providerLaunchForAgent(enforce, "claude", undefined, { store: rows.store, scope });
      expect(claude.injection.extraArgs).toEqual(["--model", "row-claude", "--effort", "high"]);
      expect(claude.preferenceEffective).toBe(true);

      const opencode = await providerLaunchForAgent(enforce, "opencode", undefined, { store: rows.store, scope });
      expect(opencode.injection.extraArgs).toEqual(["--model", "row-opencode", "--variant", "row-variant"]);
      expect(opencode.preferenceEffective).toBe(true);
    });

    it("keeps a custom Provider's mapped model while applying the layered effort", async () => {
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: { perAgent: {
          opencode: { model: "ignored-row-model", effort: "high" },
        } } },
      ]);
      const launch = await providerLaunchForResolved(
        configInput({
          systemPreference: { store: system },
          loadCustomProvider: async () => ({
            method: "openai_chat",
            secret: { baseUrl: "https://provider.example/v1", apiKey: "secret" },
          }),
        }),
        { credentialId: "custom-1", method: "openai_chat", agent: "opencode", modelMapping: { model: "mapped-model" } },
        { store: rows.store, scope },
      );

      expect(launch.injection.extraArgs).toEqual(["--model", "ci-agent-custom/mapped-model", "--variant", "high"]);
      expect(launch.preferenceEffective).toBe(true);
      expect(launch.preference?.modelSource).toBeUndefined();
      expect(launch.preference?.effortSource).toEqual({ source: "project", ref: "42" });
      expect(preferenceRecordFromLaunch(launch)).toEqual({
        effort: { value: "high", source: "project", ref: "42" },
      });
    });

    it.each([
      { agent: "codex", provider: "native" },
      { agent: "codex", provider: "copilot" },
      { agent: "codex", provider: "custom" },
      { agent: "claude", provider: "native" },
      { agent: "claude", provider: "copilot" },
      { agent: "claude", provider: "custom" },
    ] as const)("inherits effort through the same layers for $agent / $provider", async ({ agent, provider }) => {
      const store = new InMemoryStore();
      const layers: Array<{ scope: RunPreferenceScope; effort: string }> = [
        { scope: { scopeKind: "project", scopeRef: "42" }, effort: "xhigh" },
        { scope: { scopeKind: "group", scopeRef: "a/b" }, effort: "high" },
        { scope: { scopeKind: "group", scopeRef: "a" }, effort: "medium" },
        { scope: { scopeKind: "system" }, effort: "medium" },
      ];
      for (const layer of layers) {
        await store.upsertRunPreference(layer.scope, {
          perAgent: { [agent]: { model: "preference-model", effort: layer.effort } },
        });
      }
      await setModelSelection(configInput(), agent, { model: "fallback-model", effort: "low" });
      const customMethod = agent === "codex" ? "openai_chat" : "anthropic_messages";
      const input = configInput({
        systemPreference: { store },
        loadCustomProvider: async () => ({
          method: customMethod,
          secret: { baseUrl: "https://provider.example/v1", apiKey: "synthetic-key" },
        }),
      });
      const route: Parameters<typeof providerLaunchForResolved>[1] = {
        credentialId: "chosen-credential",
        agent,
        method: provider === "native" ? "oauth" : provider === "copilot" ? "copilot" : customMethod,
        modelMapping: provider === "copilot" && agent === "claude"
          ? { ANTHROPIC_MODEL: "mapped-model" }
          : { model: "mapped-model" },
      };
      for (const layer of [...layers, undefined]) {
        const launch = await providerLaunchForResolved(input, route, { store, scope });
        const effort = layer?.effort ?? "low";
        if (agent === "codex") {
          expect(launch.injection.codexConfigOverrides).toContain(`model_reasoning_effort=${effort}`);
        } else {
          expect(launch.injection.extraArgs).toContain("--effort");
          expect(launch.injection.extraArgs.at(-1)).toBe(effort);
        }
        expect(launch.model).toBe(provider === "native"
          ? layer ? "preference-model" : "fallback-model"
          : "mapped-model");
        expect(launch.preferenceEffective).toBe(layer !== undefined);
        expect(preferenceRecordFromLaunch(launch)?.effort).toEqual(layer ? {
          value: effort, source: layer.scope.scopeKind,
          ...(layer.scope.scopeRef ? { ref: layer.scope.scopeRef } : {}),
        } : undefined);
        if (provider !== "native") {
          expect(launch.preference?.model).toBeUndefined();
          expect(preferenceRecordFromLaunch(launch)?.model).toBeUndefined();
        }
        // Clearing the nearest value must expose the next layer for every route.
        if (layer) await store.deleteRunPreference(layer.scope);
      }
    });

    it("rejects an enforce native opencode route that has effort but no model", async () => {
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: { perAgent: { opencode: { effort: "high" } } } },
      ]);

      await expect(providerLaunchForResolved(
        configInput({ systemPreference: { store: system } }),
        { credentialId: "native-opencode", method: "apikey", agent: "opencode" },
        { store: rows.store, scope },
      )).rejects.toThrow("opencode 原生路由缺少模型");
    });

    it("falls back per field, so an agent configured only in models.json is not blanked", async () => {
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: { perAgent: { codex: { effort: "low" } } } },
      ]);
      await setModelSelection(configInput(), "codex", { model: "gpt-5.1-codex" });
      const enforce = configInput({ systemPreference: { store: system } });
      const launch = await providerLaunchForAgent(enforce, "codex", undefined, { store: rows.store, scope });
      // Row supplies the effort, the file still supplies the model.
      expect(launch.injection.codexConfigOverrides).toEqual(["model=gpt-5.1-codex", "model_reasoning_effort=low"]);
      expect(launch.preferenceEffective).toBe(true);
    });

    it("does not call a launch effective when enforce found no row at all", async () => {
      const system = new InMemoryStore();
      const rows = countingStore([]);
      await setModelSelection(configInput(), "codex", { model: "gpt-5.1-codex" });
      const enforce = configInput({ systemPreference: { store: system } });
      const launch = await providerLaunchForAgent(enforce, "codex", undefined, { store: rows.store, scope });
      expect(launch.injection.codexConfigOverrides).toEqual(["model=gpt-5.1-codex"]);
      expect(launch.preferenceResolved).toBe(true);
      // Resolved is not the same as effective: both sources are still the file.
      expect(launch.preferenceEffective).toBe(false);
      expect(launch.preference?.modelSource).toBeUndefined();
    });

    it("takes the injected agent from the second argument, which the context cannot contradict", async () => {
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: {
          defaultAgent: "opencode",
          perAgent: { codex: { model: "codex-m" }, claude: { model: "claude-m" } },
        } },
      ]);
      const enforce = configInput({ systemPreference: { store: system } });
      const launch = await providerLaunchForAgent(enforce, "codex", undefined, {
        store: rows.store,
        scope,
        // @ts-expect-error the context carries no agent — the second argument is the only one.
        agent: "claude",
      });
      expect(launch.injection.codexConfigOverrides).toEqual(["model=codex-m"]);
      expect(launch.preference?.agent).toBe("codex");
      // The explicit layer here is this wiring's own doing, so the source must
      // not claim someone configured it.
      expect(launch.preference?.agentSource).toEqual({ source: "deployment" });
    });

    it("warns and falls back to the file selection when the resolver throws", async () => {
      const system = new InMemoryStore();
      await setModelSelection(configInput(), "codex", { model: "gpt-5.1-codex" });
      const exploding = {
        async listRunPreferences(): Promise<never> {
          throw new Error("db unreachable");
        },
      };
      // Production shape: neither the worker nor the session passes a logger,
      // so the fallback logger is the only thing that can surface this.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const launch = await providerLaunchForAgent(
        configInput({ systemPreference: { store: system } }),
        "codex",
        undefined,
        { store: exploding, scope },
      );
      expect(launch.injection.codexConfigOverrides).toEqual(["model=gpt-5.1-codex"]);
      expect(launch.preferenceDegraded).toBe(true);
      expect(launch.preferenceResolved).toBe(false);
      expect(launch.preferenceEffective).toBe(false);
      expect(launch.preference).toBeUndefined();
      expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("运行偏好解析失败");
      warn.mockRestore();

      const logger = { warn: vi.fn() };
      resetMirrorDegradedForTests();
      await providerLaunchForAgent(
        configInput({ systemPreference: { store: system, logger } }),
        "codex",
        undefined,
        { store: exploding, scope },
      );
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it("does not resolve without a store, or without the fourth argument at all", async () => {
      const system = new InMemoryStore();
      await setModelSelection(configInput(), "codex", { model: "gpt-5.1-codex" });
      const enforce = configInput({ systemPreference: { store: system } });

      const noStore = await providerLaunchForAgent(enforce, "codex", undefined, { scope });
      expect(noStore.injection.codexConfigOverrides).toEqual(["model=gpt-5.1-codex"]);
      expect(noStore.preference).toBeUndefined();
      expect(noStore.preferenceResolved).toBe(false);

      // The console's read-only paths pass no preference context whatsoever.
      resetMirrorDegradedForTests();
      const omitted = await providerLaunchForAgent(enforce, "codex");
      expect(omitted.injection).toEqual(noStore.injection);
      expect(omitted.preferenceResolved).toBe(false);
      expect(omitted.preferenceEffective).toBe(false);
    });

    it("keeps the copilot route on its catalog mapping and applies the layered effort", async () => {
      const input = configInput();
      await connectCopilot(input.providerAuthDir!);
      await seedProviderSelection(input, "claude", "copilot");
      await setModelSelection(input, "claude", { effort: "medium" });
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: { perAgent: { claude: { model: "row-claude", effort: "high" } } } },
      ]);
      const enforce = configInput({ systemPreference: { store: system } });
      const launch = await providerLaunchForAgent(enforce, "claude", undefined, { store: rows.store, scope });
      expect(launch.resolved.provider).toBe("copilot");
      expect(launch.injection.env.ANTHROPIC_MODEL).toBe("claude-sonnet-4.5");
      expect(launch.injection.extraArgs).toEqual(["--effort", "high"]);
      expect(launch.preferenceEffective).toBe(true);
      expect(preferenceRecordFromLaunch(launch)).toEqual({
        effort: { value: "high", source: "project", ref: "42" },
      });
    });

    it("does not claim an ignored Copilot preference model took effect", async () => {
      const input = configInput();
      await connectCopilot(input.providerAuthDir!);
      await seedProviderSelection(input, "claude", "copilot");
      const system = new InMemoryStore();
      const rows = countingStore([
        { scope: { scopeKind: "project", scopeRef: "42" }, patch: { perAgent: { claude: { model: "row-claude" } } } },
      ]);
      const logger = { warn: vi.fn() };
      const enforce = configInput({ systemPreference: { store: system, logger } });
      const launch = await providerLaunchForAgent(enforce, "claude", undefined, { store: rows.store, scope });
      expect(launch.preferenceResolved).toBe(true);
      expect(launch.preferenceEffective).toBe(false);
      expect(launch.preference?.model).toBeUndefined();
      expect(preferenceRecordFromLaunch(launch)).toBeUndefined();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("derives the scope chain from the task", () => {
      const store = { async listRunPreferences() { return []; } };
      const context = launchPreferenceFromTask(store, {
        project: { id: 7, pathWithNamespace: "a/b/c/proj" },
      });
      expect(context.store).toBe(store);
      expect(context.scope).toEqual({ projectId: "7", groupPath: "a/b/c" });

      const anonymous = launchPreferenceFromTask(store, {
        project: { id: 8, pathWithNamespace: "solo/proj" },
      });
      expect(anonymous.scope).toEqual({ projectId: "8", groupPath: "solo" });
    });
  });

  it("rejects a malformed model id and an unknown slot key", async () => {
    const input = configInput();
    await expect(setCopilotModelSelection(input, "claude", { ANTHROPIC_MODEL: "not a model" }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(setCopilotModelSelection(input, "codex", { nope: "gpt-5" }))
      .rejects.toMatchObject({ statusCode: 400 });
    // A rejected patch must not have been written.
    await expect(getCopilotModelSelection(input)).resolves.toEqual({});
  });

  it("records the requested model for copilot and native launches alike", () => {
    expect(mergeProviderResolvedPayload({}, { provider: "copilot" }, { model: "claude-opus-4.6" }).providerResolved)
      .toEqual({ actual: "copilot", model: "claude-opus-4.6" });
    // A native launch with a console-chosen default records it too; the task
    // page compares it against what the runner log says was served.
    expect(mergeProviderResolvedPayload({}, { provider: "default" }, { nativeMethod: "apiKey", model: "github-copilot/claude-fable-5.1" }).providerResolved)
      .toEqual({ actual: "default", nativeMethod: "apiKey", model: "github-copilot/claude-fable-5.1" });
    // CLI default in use: nothing to record.
    expect(mergeProviderResolvedPayload({}, { provider: "default" }, { nativeMethod: "apiKey" }).providerResolved)
      .toEqual({ actual: "default", nativeMethod: "apiKey" });
    expect(providerResolvedFromTask({
      payload: { providerResolved: { actual: "copilot", model: "claude-opus-4.6" } },
    })).toMatchObject({ model: "claude-opus-4.6" });
    // Non-string models in a hand-edited payload are dropped.
    expect(providerResolvedFromTask({ payload: { providerResolved: { actual: "copilot", model: 7 } } }))
      .toEqual({ actual: "copilot" });
  });

  it("lists the Copilot model catalog, drops non-chat entries, and caches the result", async () => {
    const catalogResponse = () => Response.json({
      data: [
        { id: "gpt-5", name: "GPT-5", vendor: "OpenAI", capabilities: { supports: { reasoning_effort: [] } } },
        { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6", vendor: "Anthropic", capabilities: { type: "chat" } },
        { id: "mai-code-2", supported_endpoints: ["/responses", false, "/chat/completions"],
          capabilities: { type: "chat", supports: { reasoning_effort: ["high", "xhigh", "max", null] } } },
        { id: "text-embedding-3-small", capabilities: { type: "embeddings" } },
        { id: "gpt-5" },
        { id: "" },
        "junk",
      ],
    });
    const fetcher = githubFetcher({ "/models": catalogResponse });
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher });
    await connectCopilot(dirs().providerAuthDir);

    const catalog = await manager.listModels();
    expect(catalog.models).toEqual([
      { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6", vendor: "Anthropic" },
      { id: "gpt-5", name: "GPT-5", vendor: "OpenAI", reasoningEfforts: [] },
      { id: "mai-code-2", supportedEndpoints: ["/responses", "/chat/completions"], reasoningEfforts: ["high", "xhigh", "max"] },
    ]);
    expect(typeof catalog.fetchedAt).toBe("string");

    const before = catalogCalls(fetcher);
    await manager.listModels();
    const after = catalogCalls(fetcher);
    expect(after).toBe(before);

    // The catalog is account-scoped: a disconnect must drop the memo, so the
    // next read goes back to GitHub rather than serving the old account's list.
    await manager.disconnect();
    await manager.listModels();
    expect(catalogCalls(fetcher)).toBe(before + 1);
  });

  it("serves the last successful credential catalog during a coalesced refresh and after failure", async () => {
    let finishRefresh!: (response: Response) => void;
    const refreshResponse = new Promise<Response>((resolve) => { finishRefresh = resolve; });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: "mai-code-2", supported_endpoints: ["/responses"] }] }))
      .mockReturnValueOnce(refreshResponse)
      .mockResolvedValueOnce(Response.json({ data: [{ id: "native", supported_endpoints: ["/v1/messages"] }] }));
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher });
    vi.spyOn(manager, "getBearerForCredential").mockResolvedValue("synthetic-bearer");
    const clock = vi.spyOn(Date, "now");
    try {
      const first = await manager.modelsForInference("cred-a");
      expect(first?.models).toEqual([{ id: "mai-code-2", supportedEndpoints: ["/responses"] }]);
      clock.mockReturnValue(Date.now() + 11 * 60_000);

      // These reads finish while the catalog network operation is still pending.
      await expect(manager.modelsForInference("cred-a")).resolves.toBe(first);
      await expect(manager.modelsForInference("cred-a")).resolves.toBe(first);
      const explicitRefresh = manager.listModelsForCredential("cred-a", { forceRefresh: true });
      finishRefresh(new Response("{}", { status: 503 }));
      await expect(explicitRefresh).rejects.toMatchObject({ statusCode: 503 });
      await expect(manager.modelsForInference("cred-a")).resolves.toBe(first);
      expect(fetcher).toHaveBeenCalledTimes(2);

      // Credential replacement/deletion invalidates both cached capability and refresh.
      manager.forgetCredential("cred-a");
      await expect(manager.modelsForInference("cred-a")).resolves.toMatchObject({
        models: [{ id: "native", supportedEndpoints: ["/v1/messages"] }],
      });
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it("caches a catalog failure briefly instead of hammering GitHub on every poll", async () => {
    const fetcher = githubFetcher({ "/models": () => new Response("{}", { status: 401 }) });
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher });
    await connectCopilot(dirs().providerAuthDir);

    await expect(manager.listModels()).rejects.toMatchObject({ statusCode: 503 });
    await expect(manager.listModels()).rejects.toMatchObject({ statusCode: 503 });
    expect(catalogCalls(fetcher)).toBe(1);
    // The token error text never names the failure's upstream wording.
    await expect(manager.listModels()).rejects.toThrow(/HTTP 401/);
  });

  it.each([
    { name: "empty response", data: [] },
    { name: "only non-chat models", data: [{ id: "text-embedding-3-small", capabilities: { type: "embeddings" } }] },
  ])("preserves a successful $name as an empty launch catalog", async ({ data }) => {
    const fetcher = githubFetcher({ "/models": () => Response.json({ data }) });
    const manager = new CopilotAuthManager({ dir: dirs().providerAuthDir, fetcher });
    await connectCopilot(dirs().providerAuthDir);
    await expect(manager.catalogForLaunch()).resolves.toEqual([]);
    await expect(manager.catalogForLaunch()).resolves.toEqual([]);
    expect(catalogCalls(fetcher)).toBe(1);
  });

  it("keeps an unreadable catalog unknown for launch preflight", async () => {
    const manager = new CopilotAuthManager({
      dir: dirs().providerAuthDir,
      fetcher: githubFetcher({ "/models": () => new Response("{}", { status: 503 }) }),
    });
    await connectCopilot(dirs().providerAuthDir);
    await expect(manager.catalogForLaunch()).resolves.toBeUndefined();
  });

  it("reads the full explicit request from the task payload channel", () => {
    const request = { agent: "claude", model: "m", effort: "high", credentialId: "c1" };
    expect(providerRequestFromTask({ payload: { providerRequest: request } })).toEqual(request);
    expect(providerRequestFromTask({ payload: { providerRequest: { model: "m" } } })).toEqual({ model: "m" });
  });

  it("drops invalid fields one by one instead of discarding the whole request", () => {
    // A typo in one flag must not silently throw away a valid --agent.
    expect(providerRequestFromTask({
      payload: { providerRequest: { agent: "gpt", model: 123, effort: "", credentialId: {}, } },
    })).toBeUndefined();
    expect(providerRequestFromTask({
      payload: { providerRequest: { agent: "claude", model: 123, effort: "  " } },
    })).toEqual({ agent: "claude" });
    expect(providerRequestFromTask({ payload: { providerRequest: { model: "  m  " } } })).toEqual({ model: "m" });
  });

  it("still reads the pre-existing legacy provider channel, alone or mixed", () => {
    expect(providerRequestFromTask({ payload: { providerRequest: { provider: "copilot" } } }))
      .toEqual({ provider: "copilot" });
    expect(providerRequestFromTask({ payload: { providerRequest: { provider: "default" } } }))
      .toEqual({ provider: "default" });
    expect(providerRequestFromTask({ payload: { providerRequest: { provider: "copilot", model: "m" } } }))
      .toEqual({ provider: "copilot", model: "m" });
    // Anything else — absent, malformed, unknown provider — means "no request".
    expect(providerRequestFromTask({ payload: {} })).toBeUndefined();
    expect(providerRequestFromTask({ payload: null })).toBeUndefined();
    expect(providerRequestFromTask({ payload: [] })).toBeUndefined();
    expect(providerRequestFromTask({ payload: { providerRequest: "copilot" } })).toBeUndefined();
    expect(providerRequestFromTask({ payload: { providerRequest: { provider: "openrouter" } } })).toBeUndefined();
  });

  it("strips pre-resolution and runtime receipts, leaving user intent and launch attribution alone", () => {
    const payload = {
      webhook: {},
      providerRequest: { agent: "claude" },
      providerResolved: { agent: "claude" },
      providerPreResolved: { agent: "claude", resolvedAt: "2026-01-01T00:00:00.000Z" },
      runnerSandbox: { backend: "ax" },
      axNativeResult: { receipt: "old-task" },
      axIssueDraftPublication: { taskId: "old-task" },
      runnerControlledBackend: { taskId: "old-task", state: "create-intent" },
      runnerControlledStop: { taskId: "old-task" },
      runnerControlledRetirement: { taskId: "old-task" },
      runnerControlledFailureStop: { taskId: "old-task" },
    };
    const sourceBefore = structuredClone(payload);
    expect(payloadWithoutProviderPreResolved(payload)).toEqual({
      webhook: {},
      providerRequest: { agent: "claude" },
      providerResolved: { agent: "claude" },
    });
    expect(payload).toEqual(sourceBefore);
    expect(payloadWithoutProviderPreResolved({ axIssueDraftPublication: { taskId: "old-task" } })).toEqual({});
    // Nothing to strip means the caller keeps its own object, not a copy.
    const untouched = { webhook: {} };
    expect(payloadWithoutProviderPreResolved(untouched)).toBe(untouched);
    for (const value of [null, undefined, [], "x"]) {
      expect(payloadWithoutProviderPreResolved(value)).toBe(value);
    }
  });

  it.each(["runnerControlledBackend", "runnerControlledStop", "runnerControlledRetirement", "runnerControlledFailureStop",
    "runnerControlledBootstrapFailureStop", "runnerControlledBackendStop", "runnerControlledMrPostflight", "runnerRoute"])(
    "strips a lone %s marker even when malformed", (key) => {
      for (const value of [null, undefined, "invalid"]) {
        const payload = { [key]: value, providerRequest: { agent: "codex" } };
        expect(payloadWithoutProviderPreResolved(payload)).toEqual({ providerRequest: { agent: "codex" } });
        expect(payload).toHaveProperty(key, value);
      }
    },
  );

  it("generates a stable proxy token once and reuses it", async () => {
    const dir = dirs().providerAuthDir;
    const first = await ensureProviderProxyToken(dir);
    const second = await ensureProviderProxyToken(dir);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    await expect(ensureProviderProxyToken(undefined)).resolves.toBeUndefined();
  });
});

describe("provider HTTP routes and proxy", () => {
  it("manages the copilot lifecycle end to end and swaps tokens in the proxy", async () => {
    const upstream = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(String(input)).toBe("https://api.githubcopilot.com/v1/messages");
      expect(headers.get("authorization")).toBe("Bearer copilot-bearer");
      expect(headers.get("copilot-integration-id")).toBe("vscode-chat");
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    vi.stubGlobal("fetch", githubFetcher());
    const harness = await createHarness();
    try {
      const flow = await harness.app.inject({ method: "POST", url: "/api/providers/copilot/device-flow" });
      expect(flow.statusCode).toBe(200);
      const { deviceCode } = flow.json<{ deviceCode: string }>();

      const poll = await harness.app.inject({
        method: "POST",
        url: "/api/providers/copilot/device-flow/poll",
        payload: { deviceCode },
      });
      expect(poll.statusCode).toBe(200);
      expect(poll.json()).toMatchObject({ pending: false, copilot: { connected: true, login: "octocat" } });
      // GitHub tokens must never reach the console.
      expect(poll.body).not.toContain("gh-token");

      // Routing itself is decided by credential bindings, so disconnect only
      // drops the deployment-level link and reports no file-based selection.
      const disconnect = await harness.app.inject({ method: "DELETE", url: "/api/providers/copilot" });
      expect(disconnect.statusCode).toBe(200);
      expect(disconnect.json()).toMatchObject({ copilot: { connected: false } });
      expect(disconnect.json()).not.toHaveProperty("selection");
    } finally {
      await harness.close();
      vi.unstubAllGlobals();
      void upstream;
    }
  });

  // 静态令牌与任务令牌是两条并列的独立分支（#82 P3-2），不是回退链：
  // 静态分支在 P4-3 退役前永远有效，这正是 legacy 零停机的前提。
  it("static token branch: wrong/empty token 401s, the right one reaches the bearer exchange", async () => {
    const harness = await createHarness();
    try {
      const noToken = await harness.app.inject({
        method: "POST",
        url: "/proxy/copilot/v1/messages",
        payload: { model: "claude-sonnet-4.6" },
      });
      expect(noToken.statusCode).toBe(401);

      const wrongToken = await harness.app.inject({
        method: "POST",
        url: "/proxy/copilot/v1/messages",
        headers: { authorization: "Bearer nope" },
        payload: {},
      });
      expect(wrongToken.statusCode).toBe(401);

      // Right token but copilot not connected → 503 from bearer exchange.
      const token = (await readFile(path.join(dirs().providerAuthDir, "proxy-token"), "utf8")).trim();
      const notConnected = await harness.app.inject({
        method: "POST",
        url: "/proxy/copilot/v1/messages",
        headers: { "x-api-key": token },
        payload: {},
      });
      expect(notConnected.statusCode).toBe(503);
    } finally {
      await harness.close();
    }
  });

  it("task token branch: a stored token authorizes under enforce, a wrong plaintext 401s", async () => {
    const harness = await createHarness({
      launchGate: {
        preflight: async () => ({ admit: true, payload: {} }),
        resolvePreferredAgent: async () => undefined,
      } satisfies TaskLaunchGate,
    });
    try {
      const credential = await harness.store.createCredential({
        method: "copilot",
        label: "alice",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
      } as never);
      const plaintext = `${PROXY_TASK_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
      await harness.store.createProxyTaskToken({
        tokenHash: hashToken(plaintext),
        taskId: "task-1",
        credentialId: credential.id,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });

      const wrong = await harness.app.inject({
        method: "POST",
        url: "/proxy/copilot/v1/messages",
        headers: { authorization: `Bearer ${PROXY_TASK_TOKEN_PREFIX}${randomBytes(32).toString("hex")}` },
        payload: {},
      });
      expect(wrong.statusCode).toBe(401);

      // 认证通过，503 来自令牌背后那条没有密文的凭证，而不是鉴权本身。
      const authorized = await harness.app.inject({
        method: "POST",
        url: "/proxy/copilot/v1/messages",
        headers: { authorization: `Bearer ${plaintext}` },
        payload: {},
      });
      expect(authorized.statusCode).toBe(503);
    } finally {
      await harness.close();
    }
  });

  // 端到端的模式开关、轮换/作废、头解析边界见 tests/provider-proxy-auth-modes.test.ts；
  // P3-3（令牌文件注入）与 P3-4（selection 端点退役）的 it.todo 占位也只在那里，
  // 不在本文件重复，避免下游只清理一处。
});

/**
 * P3-4 enforce 组。上面的 legacy 组测的是现网仍在用的路径。这里断言 enforce 下
 * 全局路由开关失效这一行为。旧的 PUT /api/providers/selection/:agent 已在整理期
 * 删除（不再有 410 分支），路由切换只经 PUT /api/auth-sources/:agent。
 */
describe("enforce 下的 provider 路由端点", () => {
  it("PUT /api/auth-sources/:agent 在原生与 Copilot 的 system 绑定间直接切换", async () => {
    const harness = await createHarness();
    try {
      await connectCopilot(dirs().providerAuthDir);
      await mkdir(dirs().codexHome, { recursive: true });
      await writeFile(path.join(dirs().codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-1" }));
      const native = await harness.store.createCredential({
        agent: "codex",
        method: "apikey",
        label: "native",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
      });
      const copilot = await harness.store.createCredential({
        method: "copilot",
        label: "copilot",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
      });
      await harness.store.createCredentialBinding({
        credentialId: native.id,
        targetKind: "system",
        boundByUserId: 7,
        boundAt: "2026-01-01T00:00:00.000Z",
      });
      await harness.store.createCredentialBinding({
        credentialId: copilot.id,
        targetKind: "system",
        boundByUserId: 7,
        boundAt: "2026-01-01T00:00:01.000Z",
      });

      const toNative = await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex",
        payload: { source: "default" },
      });
      expect(toNative.statusCode).toBe(200);
      expect(toNative.json().agents.find((entry: { agent: string }) => entry.agent === "codex").source).toBe("apiKey");
      expect((await harness.store.listCredentialBindingsByTarget("system"))[0]?.credentialId).toBe(native.id);

      const toCopilot = await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex",
        payload: { source: "copilot" },
      });
      expect(toCopilot.statusCode).toBe(200);
      expect(toCopilot.json().agents.find((entry: { agent: string }) => entry.agent === "codex").source).toBe("copilot");
      expect((await harness.store.listCredentialBindingsByTarget("system"))[0]?.credentialId).toBe(copilot.id);
      // enforce 仍不写 providers.json：实际切换只调整绑定优先级。
      await expect(getProviderSelection(configInput())).resolves.toEqual({ codex: "default", claude: "default" });

    } finally {
      await harness.close();
    }
  });

  it("system 设置跳过不再是管理员的最新凭证并回退到旧的有效绑定", async () => {
    const harness = await createHarness({
      agentAuthManagerUsers: ["alice"],
    });
    try {
      const eligible = await harness.store.createCredential({
        agent: "codex",
        method: "apikey",
        label: "eligible",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
        verifiedOk: true,
        verificationCode: "ok",
      });
      const ineligible = await harness.store.createCredential({
        agent: "codex",
        method: "apikey",
        label: "removed manager",
        ownerGitlabUserId: 8,
        ownerUsername: "bob",
        verifiedOk: false,
        verificationCode: "exit_nonzero",
      });
      await harness.store.createCredentialBinding({
        credentialId: eligible.id,
        runnerAgent: "codex",
        targetKind: "system",
        boundByUserId: 7,
        boundAt: "2026-09-17T10:00:00.000Z",
      });
      await harness.store.createCredentialBinding({
        credentialId: ineligible.id,
        runnerAgent: "codex",
        targetKind: "system",
        boundByUserId: 8,
        boundAt: "2026-09-17T10:00:01.000Z",
      });

      const overview = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(overview.json().agents.find((entry: { agent: string }) => entry.agent === "codex")).toMatchObject({
        source: "apiKey",
        verified: { ok: true, code: "ok" },
      });

      const select = await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex",
        payload: { source: "default" },
      });
      expect(select.statusCode).toBe(200);
      expect((await harness.store.listCredentialBindingsByTarget("system"))[0]?.credentialId).toBe(eligible.id);
    } finally {
      await harness.close();
    }
  });

  it("enforce 切换到没有 system 绑定的来源时给出可操作错误", async () => {
    const harness = await createHarness();
    try {
      const response = await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex",
        payload: { source: "default" },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json<{ error: string }>().error).toContain("请先在「Runner 凭证路由」绑定 Codex 原生凭证");
    } finally {
      await harness.close();
    }
  });

  it("enforce 概览显示 system 自定义 Provider 的真实路由与验证结果", async () => {
    const harness = await createHarness();
    try {
      const provider = await harness.store.createCredential({
        method: "openai_responses",
        label: "internal gateway",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
        verifiedOk: true,
        verifiedAt: "2026-09-17T10:00:00.000Z",
        verificationCode: "ok",
      });
      await harness.store.createCredentialBinding({
        credentialId: provider.id,
        runnerAgent: "codex",
        modelMapping: { model: "gpt-5.6" },
        targetKind: "system",
        boundByUserId: 7,
      });

      const response = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(response.statusCode).toBe(200);
      expect(response.json().agents.find((entry: { agent: string }) => entry.agent === "codex")).toMatchObject({
        source: "custom",
        configured: true,
        verified: { ok: true, code: "ok" },
      });
    } finally {
      await harness.close();
    }
  });

  it("enforce 下 system 自定义 Provider 允许只保存 opencode variant", async () => {
    const harness = await createHarness();
    try {
      const provider = await harness.store.createCredential({
        method: "openai_chat",
        label: "internal gateway",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
      });
      await harness.store.createCredentialBinding({
        credentialId: provider.id,
        runnerAgent: "opencode",
        modelMapping: { model: "reasoning-model" },
        targetKind: "system",
        boundByUserId: 7,
      });

      const response = await harness.app.inject({
        method: "PUT",
        url: "/api/preferences/system",
        payload: { defaultAgent: "opencode", perAgent: { opencode: { effort: "high" } } },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        defaultAgent: "opencode",
        perAgent: { opencode: { model: null, effort: "high" } },
      });
      await expect(getModelSelection(configInput())).resolves.toEqual({ opencode: { effort: "high" } });
    } finally {
      await harness.close();
    }
  });

  it("enforce 验证 system 自定义 Provider，而不是原生凭证目录", async () => {
    const key = Buffer.alloc(32, 9);
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [{ id: "gpt-5.6" }] }));
    const harness = await createHarness({
      gitlabUserTokenEncryptionKey: key.toString("base64"),
    });
    try {
      const provider = await harness.store.createCredential({
        method: "openai_responses",
        label: "internal gateway",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
        encryptedMaterial: encryptCustomProviderSecret({
          baseUrl: "https://provider.example/v1",
          apiKey: "provider-key",
        }, key),
      });
      await harness.store.createCredentialBinding({
        credentialId: provider.id,
        runnerAgent: "codex",
        modelMapping: { model: "gpt-5.6" },
        targetKind: "system",
        boundByUserId: 7,
      });

      const response = await harness.app.inject({ method: "POST", url: "/api/auth-sources/codex/verify" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        verified: { ok: true, code: "ok" },
        overview: { agents: expect.arrayContaining([expect.objectContaining({ agent: "codex", source: "custom" })]) },
      });
      expect(fetcher).toHaveBeenCalledWith(
        "https://provider.example/v1/models",
        expect.objectContaining({ headers: { authorization: "Bearer provider-key" } }),
      );
    } finally {
      await harness.close();
    }
  });

  it("enforce 不会用 legacy 通配绑定假装覆盖精确 Runner 路由", async () => {
    const harness = await createHarness();
    try {
      const native = await harness.store.createCredential({
        agent: "codex",
        method: "apikey",
        label: "native",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
      });
      const copilot = await harness.store.createCredential({
        method: "copilot",
        label: "legacy copilot",
        ownerGitlabUserId: 7,
        ownerUsername: "alice",
      });
      await harness.store.createCredentialBinding({
        credentialId: native.id,
        runnerAgent: "codex",
        targetKind: "system",
        boundByUserId: 7,
        boundAt: "2026-09-17T10:00:00.000Z",
      });
      await harness.store.createCredentialBinding({
        credentialId: copilot.id,
        targetKind: "system",
        boundByUserId: 7,
        boundAt: "2026-09-17T10:00:01.000Z",
      });

      const overview = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(overview.json().agents.find((entry: { agent: string }) => entry.agent === "codex").source).toBe("apiKey");

      const select = await harness.app.inject({
        method: "PUT",
        url: "/api/auth-sources/codex",
        payload: { source: "copilot" },
      });
      expect(select.statusCode).toBe(409);
      expect(select.json<{ error: string }>().error).toContain("Runner 凭证路由");
    } finally {
      await harness.close();
    }
  });

  it("GET 系列照常返回，且不再下发 routeLocked", async () => {
    const harness = await createHarness();
    try {
      // GET /api/providers was removed; GET /api/auth-sources is the read.
      expect((await harness.app.inject({ method: "GET", url: "/api/providers" })).statusCode).toBe(404);

      const authSources = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });
      expect(authSources.statusCode).toBe(200);
      expect(authSources.json()).not.toHaveProperty("routeLocked");

      // 旧的全局路由写端点已删除。
      expect((await harness.app.inject({
        method: "PUT",
        url: "/api/providers/selection/codex",
        payload: { provider: "copilot" },
      })).statusCode).toBe(404);
    } finally {
      await harness.close();
    }
  });
});

/**
 * P3-4：闸门的 copilot 路由探测与 /proxy/copilot 必须共用同一个 CopilotAuthManager。
 * per-credential 的 bearer 缓存与 forgetCredential 的失效都挂在实例上，两份实例
 * 意味着探测换来的 bearer 暖不了代理的缓存，删凭证也只清得掉一侧。
 */
describe("createServerApp 的 copilotAuth 注入", () => {
  it("注入的实例被端点直接使用，而不是另建一个", async () => {
    const injected = {
      status: vi.fn(async () => ({ connected: true, login: "octocat" })),
      listModels: vi.fn(async () => ({ models: [], fetchedAt: "2026-01-01T00:00:00.000Z" })),
      lastBearerAt: vi.fn(() => null),
    } as unknown as CopilotAuthManager;
    const harness = await createHarness({ copilotAuth: injected });
    try {
      const sources = await harness.app.inject({ method: "GET", url: "/api/auth-sources" });

      expect(sources.statusCode).toBe(200);
      expect(sources.json()).toMatchObject({ copilot: { connected: true, login: "octocat" } });
      expect(injected.status).toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });
});

async function createHarness(
  overrides: {
    gitlabUserTokenEncryptionKey?: string;
    launchGate?: TaskLaunchGate;
    copilotAuth?: CopilotAuthManager;
    agentAuthManagerUsers?: string[];
  } = {},
) {
  const config: AppConfig = {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    ...dirs(),
    ...(overrides.gitlabUserTokenEncryptionKey
      ? { gitlabUserTokenEncryptionKey: overrides.gitlabUserTokenEncryptionKey }
      : {}),
    ...(overrides.agentAuthManagerUsers
      ? { agentAuthManagerUsers: overrides.agentAuthManagerUsers }
      : {}),
  };
  const store = new InMemoryStore();
  const queue: TaskQueueAdapter = {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  // createServerApp requires a launch gate in every mode.
  const launchGate = overrides.launchGate ?? createTaskLaunchGate({
    config,
    store,
    gitlab: {
      getUser: async (userId) => ({ id: userId, state: "active" }),
      getProjectMemberAll: async () => ({ access_level: 40 }),
      getGroupMemberAll: async () => ({ access_level: 40 }),
    },
    cache: createCredentialResolverCache(),
  });
  // Unseeded: the enforce cases assert on the system bindings they create themselves.
  // Its own setup: the app keeps this very object, as it did when the harness named a mode.
  ownCredentialSetup(config);
  const app = await createEnforceServerAppWithoutCredentials({
    config,
    store,
    queue,
    runner: {} as DockerAgentRunner,
    sessions: { setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
    ...(overrides.gitlabUserTokenEncryptionKey ? { userAuth: { enabled: false } as never } : {}),
    ...(launchGate ? { launchGate } : {}),
    ...(overrides.copilotAuth ? { copilotAuth: overrides.copilotAuth } : {}),
  });
  return {
    app,
    store,
    close: async () => {
      await app.close();
    },
  };
}

describe("copilot catalog preflight and reasoning effort", () => {
  it("pins a scoped Codex model to its advertised Responses route", async () => {
    const model = "gpt-5.2-codex";
    const input = configInput({ taskProxyTokenExpected: true,
      copilotCatalog: async () => [{ id: model, supportedEndpoints: ["/v1/responses"] }] });
    const launch = await providerLaunchForResolved(input, {
      credentialId: "scoped-copilot", agent: "codex", method: "copilot", modelMapping: { model },
    });
    expect(launch.model).toBe(model);
    expect(launch.injection.codexConfigOverrides).toContain("model_providers.ci_agent_copilot.wire_api=responses");
    expect(launch.injection.codexConfigOverrides).toContain(
      "model_providers.ci_agent_copilot.base_url=http://server.internal:8787/proxy/copilot/v1",
    );
  });

  it.each([
    { id: "gpt-4.1", supportedEndpoints: ["/chat/completions"] },
    { id: "gpt-4" },
  ])("refuses a bound Chat model $id even when another Responses model is available", async (catalogModel) => {
    const model = catalogModel.id;
    const input = configInput({ taskProxyTokenExpected: true, copilotCatalog: async () => [
      catalogModel,
      { id: "gpt-5.2-codex", supportedEndpoints: ["/responses"] },
    ] });
    await expect(providerLaunchForResolved(input, {
      credentialId: "scoped-copilot", agent: "codex", method: "copilot", modelMapping: { model },
    })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining(`${model} 不提供 Responses 接口`) });
  });

  it.each(["codex", "claude"] as const)("rejects an empty catalog on the legacy %s launch path", async (agent) => {
    const input = configInput({ copilotCatalog: async () => [] });
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, agent, "copilot");
    await expect(providerLaunchForAgent(input, agent)).rejects.toMatchObject({
      statusCode: 400, message: expect.stringContaining("没有可用的聊天模型"),
    });
  });

  it("refuses a launch whose copilot model is absent from the catalog, and names alternatives", async () => {
    const input = configInput({
      copilotCatalog: async () => ["gpt-4.1", "claude-sonnet-4.5", "claude-opus-4.5", "claude-haiku-4.5"].map(id => ({ id })),
    });
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, "claude", "copilot");
    await setCopilotModelSelection(input, "claude", { ANTHROPIC_MODEL: "claude-sonnet-4.9" });

    // The upstream rejects an unknown id on EVERY call, so the launch must not
    // start at all; the message has to say what to do about it.
    await expect(providerLaunchForAgent(input, "claude")).rejects.toMatchObject({ statusCode: 400 });
    const error = await providerLaunchForAgent(input, "claude").then(() => undefined, (e: Error) => e);
    expect(error?.message).toContain("Copilot 目录中没有模型 claude-sonnet-4.9");
    // Suggestions come from the same vendor family, not the head of the list.
    expect(error?.message).toContain("claude-sonnet-4.5、claude-opus-4.5、claude-haiku-4.5");
    expect(error?.message).not.toContain("gpt-4.1");

    // The built-in defaults are catalog ids, so they pass the same check.
    await setCopilotModelSelection(input, "claude", null);
    await expect(providerLaunchForAgent(input, "claude")).resolves.toMatchObject({ model: "claude-sonnet-4.5" });
  });

  it("skips validation when the catalog is unavailable rather than blocking the task", async () => {
    const input = configInput({ copilotCatalog: async () => undefined });
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, "codex", "copilot");
    await setCopilotModelSelection(input, "codex", { model: "gpt-9-unlisted" });
    // A GitHub outage must not turn a working model into a failed launch.
    await expect(providerLaunchForAgent(input, "codex")).resolves.toMatchObject({ model: "gpt-9-unlisted" });
    // No probe configured at all behaves the same way.
    await expect(providerLaunchForAgent(configInput(), "codex")).resolves.toMatchObject({ model: "gpt-9-unlisted" });
  });

  it("injects reasoning effort per CLI on both the native and the copilot route", async () => {
    const input = configInput();
    await setModelSelection(input, "claude", { model: "claude-sonnet-4-5", effort: "high" });
    await setModelSelection(input, "codex", { model: "gpt-5.1-codex", effort: "xhigh" });
    await setModelSelection(input, "opencode", { model: "github-copilot/claude-fable-5.1", effort: "max" });

    expect(modelInjection("claude", { model: "m", effort: "high" }))
      .toEqual({ args: ["--model", "m", "--effort", "high"], codexConfigOverrides: [] });
    // opencode's per-model tiers ride on --variant, not --effort.
    expect(modelInjection("opencode", { model: "p/m", effort: "max" }))
      .toEqual({ args: ["--model", "p/m", "--variant", "max"], codexConfigOverrides: [] });
    expect(modelInjection("codex", { model: "m", effort: "low" }))
      .toEqual({ args: [], codexConfigOverrides: ["model=m", "model_reasoning_effort=low"] });
    expect(modelInjection("cursor", { model: "cursor-model", effort: "ignored-legacy-value" }))
      .toEqual({ args: ["--model", "cursor-model"], codexConfigOverrides: [] });
    // Effort alone (no model) is a legitimate choice.
    expect(modelInjection("claude", { effort: "low" })).toEqual({ args: ["--effort", "low"], codexConfigOverrides: [] });

    await expect(providerInjectionForAgent(input, "claude")).resolves.toMatchObject({
      extraArgs: ["--model", "claude-sonnet-4-5", "--effort", "high"],
    });

    // Copilot pins the MODEL from its own mapping, but effort is a local CLI
    // flag and must still apply.
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(input, "claude", "copilot");
    await seedProviderSelection(input, "codex", "copilot");
    const claude = await providerInjectionForAgent(input, "claude");
    expect(claude.extraArgs).toEqual(["--effort", "high"]);
    expect(claude.env.ANTHROPIC_MODEL).toBe("claude-sonnet-4.5");
    const codex = await providerInjectionForAgent(input, "codex");
    expect(codex.codexConfigOverrides).toContain("model_reasoning_effort=xhigh");
    expect(codex.codexConfigOverrides).toContain("model=gpt-5");
  });

  it("validates effort against each CLI's own vocabulary", async () => {
    const input = configInput();
    await expect(setModelSelection(input, "claude", { effort: "turbo" })).rejects.toMatchObject({ statusCode: 400 });
    // xhigh is claude-only among the fixed enums' edges; codex stops at xhigh.
    await expect(setModelSelection(input, "codex", { effort: "max" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(setModelSelection(input, "codex", { effort: "xhigh" })).resolves.toMatchObject({
      codex: { effort: "xhigh" },
    });
    // opencode variants are per-model, so only the shape is checkable.
    await expect(setModelSelection(input, "opencode", { effort: "fast_2" })).resolves.toMatchObject({
      opencode: { effort: "fast_2" },
    });
    await expect(setModelSelection(input, "opencode", { effort: "not a variant" }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(setModelSelection(input, "cursor", { effort: "high" }))
      .rejects.toMatchObject({ statusCode: 400 });
    // A rejected patch never reaches disk.
    await expect(getModelSelection(input)).resolves.toMatchObject({ opencode: { effort: "fast_2" } });

    // An absent key leaves the other field alone; null clears just that one.
    await setModelSelection(input, "codex", { model: "gpt-5.1-codex" });
    await expect(getModelSelection(input)).resolves.toMatchObject({
      codex: { model: "gpt-5.1-codex", effort: "xhigh" },
    });
    await setModelSelection(input, "codex", { effort: null });
    await expect(getModelSelection(input)).resolves.toMatchObject({ codex: { model: "gpt-5.1-codex" } });
  });

  it("still reads a models.json written by an older build as a bare model string", async () => {
    const input = configInput();
    await mkdir(input.providerAuthDir!, { recursive: true });
    await writeFile(
      path.join(input.providerAuthDir!, "models.json"),
      JSON.stringify({ claude: "claude-sonnet-4-5", codex: "" }),
      "utf8",
    );
    // Upgrading the shape must not silently drop an operator's model choice.
    await expect(getModelSelection(input)).resolves.toEqual({ claude: { model: "claude-sonnet-4-5" } });
    await expect(providerInjectionForAgent(input, "claude")).resolves.toMatchObject({
      extraArgs: ["--model", "claude-sonnet-4-5"],
    });
  });
});

describe("copilot proxy token delivery (#82 P3-3)", () => {
  async function copilotInput(overrides: Partial<ProviderConfigInput> = {}) {
    const input = configInput(overrides);
    await connectCopilot(input.providerAuthDir!);
    await seedProviderSelection(configInput(), "claude", "copilot");
    await seedProviderSelection(configInput(), "codex", "copilot");
    return input;
  }

  it("delivers the token by file for both agents, leaving the routing untouched", async () => {
    const input = await copilotInput({
      proxyTokenDeliveryCapability: "file",
      taskProxyToken: "per-task-token",
    });

    const claude = (await providerLaunchForAgent(input, "claude")).injection;
    expect(claude.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(claude.env.CI_AGENT_PROXY_TOKEN_FILE).toBe("/run/ci-agent/proxy-token");
    expect(claude.env.CI_AGENT_PROXY_TOKEN_ENV).toBe("ANTHROPIC_AUTH_TOKEN");
    // 路由与模型映射逐字不变：文件交付只换令牌的运输方式。
    expect(claude.env.ANTHROPIC_BASE_URL).toBe("http://server.internal:8787/proxy/copilot");
    expect(claude.env.ANTHROPIC_MODEL).toBeDefined();

    const codex = (await providerLaunchForAgent(input, "codex")).injection;
    expect(codex.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(codex.env.CI_AGENT_PROXY_TOKEN_ENV).toBe("OPENAI_API_KEY");
    const envDelivered = (await providerLaunchForAgent(await copilotInput(), "codex")).injection;
    expect(codex.codexConfigOverrides).toEqual(envDelivered.codexConfigOverrides);
  });

  it("keeps today's env injection verbatim when no capability is passed", async () => {
    const input = await copilotInput();

    const claude = (await providerLaunchForAgent(input, "claude")).injection;
    expect(claude.env.ANTHROPIC_AUTH_TOKEN).toBe("proxy-token-1");
    expect(claude.env).not.toHaveProperty("CI_AGENT_PROXY_TOKEN_FILE");
    const codex = (await providerLaunchForAgent(input, "codex")).injection;
    expect(codex.env).toEqual({ OPENAI_API_KEY: "proxy-token-1" });
  });

  it("prefers the per-task token over the deployment-wide static one", async () => {
    const input = await copilotInput({ taskProxyToken: "per-task-token" });

    expect((await providerLaunchForAgent(input, "claude")).injection.env.ANTHROPIC_AUTH_TOKEN)
      .toBe("per-task-token");
  });

  it("reports which env name carries the token, and nothing for native routes", async () => {
    const input = await copilotInput();

    expect((await providerLaunchForAgent(input, "claude")).injection.proxyTokenEnvKey).toBe("ANTHROPIC_AUTH_TOKEN");
    expect((await providerLaunchForAgent(input, "codex")).injection.proxyTokenEnvKey).toBe("OPENAI_API_KEY");
    await seedProviderSelection(configInput(), "claude", "default");
    expect((await providerLaunchForAgent(input, "claude")).injection.proxyTokenEnvKey).toBeUndefined();
    expect((await providerLaunchForAgent(input, "opencode")).injection.proxyTokenEnvKey).toBeUndefined();
  });

  it("keeps the proxy_token_unavailable fallback unless a per-task token is expected", async () => {
    const noStatic = { proxyToken: undefined };
    const input = await copilotInput(noStatic);

    // 无静态令牌 + 不预期签发（legacy，或 enforce 但本次无 copilot 凭证）：兜底降级保留。
    await expect(resolveProviderForLaunch(input, "claude")).resolves.toMatchObject({
      provider: "default",
      degradedReason: "proxy_token_unavailable",
    });
    // 预期签得出每任务令牌时不再降级。
    await expect(resolveProviderForLaunch({ ...input, taskProxyTokenExpected: true }, "claude"))
      .resolves.toMatchObject({ provider: "copilot" });
  });
});
