import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Fastify from "fastify";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { codexChatGptOAuthGatewayOverrides } from "../apps/server/src/agents/codex/gateway-options.ts";
import { assertLaunchWithholdsSecrets } from "../apps/server/src/runtime/launch-secrets.ts";
import { runTaskAxProviderAgent, taskAxAgentExecutionId } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { registerCodexApiKeyGateway } from "../apps/server/src/http/gateway-proxy.ts";
import { providerCommandConfig, withClaudeApiKeyGateway, withCodexApiKeyGateway } from "../apps/server/src/provider-config.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";

/**
 * phase2 2.8 N2: the provider (non-native) AX agent path. Copilot and custom gateway credential rows reach their
 * upstream through this server's proxy, so the sandbox gets the launch env only: no native credential reservation,
 * no native credential file, and never an upstream key or the deployment's static proxy token.
 */
const h = vi.hoisted(() => ({
  acquireReservation: vi.fn(), bind: vi.fn(), unstarted: vi.fn(), restore: vi.fn(), record: vi.fn(), restoreProvider: vi.fn(),
  acquireWriter: vi.fn(), releaseWriter: vi.fn(), findWriter: vi.fn(), readResult: vi.fn(),
  credentialFiles: vi.fn(), prepare: vi.fn(), recover: vi.fn(), run: vi.fn(),
}));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async (original) => ({ ...await original<object>(),
  acquireAxCredentialReservation: h.acquireReservation, bindAxCredentialExecution: h.bind,
  releaseAxUnstartedCredentialReservation: h.unstarted, restoreAxNativeAgentResult: h.restore, recordAxProviderAgentResult: h.record,
  // Their real transactions run against PostgreSQL in ax-credential-reservation.integration.test.ts.
  restoreAxProviderAgentResult: h.restoreProvider }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-workspace-writer.ts", async (original) => ({ ...await original<object>(),
  acquireAxWorkspaceWriter: h.acquireWriter, releaseAxWorkspaceWriter: h.releaseWriter, findAxWorkspaceWriterRow: h.findWriter,
  // The saved result's own shape is checked against PostgreSQL in ax-credential-reservation.integration.test.ts.
  readAxMrAgentResult: h.readResult }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-files.ts", async (original) => ({ ...await original<object>(), prepareAxCredentialFiles: h.credentialFiles }));
// ax-task-agent.ts imports "@ci-agent/runner/src/ax/execution.ts"; the mock names the same file by its path (as tests/ax-backend-adapter.test.ts does).
vi.mock("../packages/runner/src/ax/execution.ts", async (original) => ({ ...await original<object>(), prepareAxAgentExecution: h.prepare, recoverAxExecution: h.recover }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async (original) => ({ ...await original<object>(), runAxExecution: h.run }));

// Synthetic placeholders, not real secrets.
const UPSTREAM_KEY = "synthetic-upstream-gateway-key";
const STATIC_PROXY_TOKEN = "synthetic-static-proxy-token";
const TASK_PROXY_TOKEN = "synthetic-per-task-proxy-token";
const WORKSPACE = `${AX_WORKSPACE_ROOT}/repositories/fe-app`;
const EXECUTION = { executionId: "synthetic", task: { name: "sandbox", atespace: "space" } };

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1", status: "RUNNING", runOwner: "owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
    agent: "codex", project: { id: 7, pathWithNamespace: "fe/app" }, workspacePath: WORKSPACE,
    mergeRequest: { iid: 3 },
    payload: { providerResolved: { actual: "copilot", credentialId: "cred-copilot" } },
    ...overrides,
  };
}

type ProviderAgentInput = Parameters<typeof runTaskAxProviderAgent>[0];

function options(current: ReturnType<typeof task>, overrides: Record<string, unknown> = {}): ProviderAgentInput["options"] {
  return {
    taskId: current.id, agent: current.agent, workspaceContainerPath: WORKSPACE, projectPath: "fe/app",
    prompt: "review", env: { OPENAI_API_KEY: TASK_PROXY_TOKEN },
    commandConfig: { agent: "codex", overrides: ["model_providers.ci-agent-copilot.base_url=https://bot.example/proxy/copilot"] },
    ...overrides,
  } as unknown as ProviderAgentInput["options"];
}

function input(current: ReturnType<typeof task>, overrides: Partial<ProviderAgentInput> = {}): ProviderAgentInput {
  return {
    store: { getTask: vi.fn(async () => current) } as never,
    db: { $queryRaw: vi.fn(async () => [{ now: new Date() }]) } as never,
    config: { providerProxyToken: STATIC_PROXY_TOKEN } as AppConfig,
    guest: {} as never,
    taskRef: { name: "sandbox", atespace: "space" },
    taskId: current.id, runOwner: "owner", stage: "initial",
    options: options(current),
    privateFiles: [{ path: "skills/a.md", content: "skill" }],
    timeoutMs: 1000,
    redactor: createTaskRedactor({ secrets: [TASK_PROXY_TOKEN] }),
    withheldSecrets: [UPSTREAM_KEY],
    ...overrides,
  };
}

async function codexGatewayLaunch(
  fault?: "wrong task" | "wrong credential" | "wrong row" | "wrong endpoint" | "raw key" | "revoked" | "native file",
  gateway: "codex-apikey" | "codex-native-oauth" = "codex-apikey",
) {
  const store = new InMemoryStore();
  const credentialId = "cred-openai";
  const method = gateway === "codex-apikey" ? "apikey" : "oauth";
  await store.createCredential({
    id: credentialId, agent: "codex",
    method: fault === "wrong row" ? (method === "oauth" ? "apikey" : "oauth") : method,
    label: "OpenAI fixture", ownerGitlabUserId: 1, ownerUsername: "owner",
  });
  const launch = withCodexApiKeyGateway({
    resolved: { provider: "default" }, preferenceResolved: false, preferenceEffective: false,
    injection: { env: {}, codexConfigOverrides: ["model=fixture-model", "model_reasoning_effort=high"], extraArgs: [] },
  }, "https://bot.example", fault === "wrong endpoint" ? "wrong-path" : credentialId);
  const current = task({ payload: { providerResolved: { actual: "custom", gateway, credentialId } } });
  vi.spyOn(store, "getTask").mockResolvedValue(current as unknown as Awaited<ReturnType<InMemoryStore["getTask"]>>);
  const tokens = createProxyTaskTokenService(store);
  const { token } = await tokens.issue({
    taskId: fault === "wrong task" ? "other-task" : current.id,
    credentialId: fault === "wrong credential" ? "other-credential" : credentialId,
  });
  if (fault === "revoked") await tokens.revoke({ taskId: current.id });
  return input(current, {
    store,
    config: { publicBaseUrl: "https://bot.example", providerProxyToken: STATIC_PROXY_TOKEN } as AppConfig,
    options: options(current, {
      commandConfig: gateway === "codex-apikey" ? providerCommandConfig(launch.injection)
        : { agent: "codex", overrides: codexChatGptOAuthGatewayOverrides("https://bot.example",
          fault === "wrong endpoint" ? "wrong-path" : credentialId) },
      extraArgs: launch.injection.extraArgs,
      env: { CODEX_API_KEY: fault === "raw key" ? UPSTREAM_KEY : token },
    }),
    withheldSecrets: [],
    ...(fault === "native file" ? { privateFiles: [{ path: "home/auth.json", content: "{}" }] } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.acquireWriter.mockResolvedValue({ token: "writer-token", executionJson: null });
  h.prepare.mockResolvedValue(EXECUTION);
  h.run.mockResolvedValue(0);
  h.readResult.mockImplementation((json: { agentResult?: unknown } | null) => json?.agentResult);
});

/** A saved stage result as the writer row or `payload.axNativeResult` keeps it. */
function saved(executionId: string, exitCode = 0) {
  return { agentResult: { execution: { ...EXECUTION, executionId }, exitCode, providerResolved: {} } };
}

describe("runTaskAxProviderAgent", () => {
  it("seals Claude model and effort alongside only the scoped Messages token", async () => {
    const store = new InMemoryStore();
    const credentialId = "cred-anthropic";
    await store.createCredential({ id: credentialId, agent: "claude", method: "apikey", label: "Messages fixture",
      ownerGitlabUserId: 1, ownerUsername: "owner" });
    const current = task({ agent: "claude", payload: { providerResolved: { actual: "custom", gateway: "claude-apikey", credentialId } } });
    vi.spyOn(store, "getTask").mockResolvedValue(current as unknown as Awaited<ReturnType<InMemoryStore["getTask"]>>);
    const tokens = createProxyTaskTokenService(store);
    const { token } = await tokens.issue({ taskId: current.id, credentialId });
    const gateway = withClaudeApiKeyGateway({ resolved: { provider: "default" }, preferenceResolved: true, preferenceEffective: true,
      model: "fixture-model", injection: { env: {}, codexConfigOverrides: [], extraArgs: ["--model", "fixture-model", "--effort", "high"] },
    }, "https://bot.example", credentialId);
    const launch = input(current, { store, config: { publicBaseUrl: "https://bot.example" } as AppConfig,
      options: options(current, { commandConfig: undefined, extraArgs: gateway.injection.extraArgs,
        env: { ...gateway.injection.env, ANTHROPIC_API_KEY: token } }), withheldSecrets: [] });

    expect(await runTaskAxProviderAgent(launch)).toBe(0);
    expect(h.prepare.mock.calls[0]?.[2]).toMatchObject({ env: { ANTHROPIC_API_KEY: token,
      ANTHROPIC_BASE_URL: "https://bot.example/proxy/gateway/cred-anthropic/claude" }, extraArgs: ["--model", "fixture-model", "--effort", "high"] });
    expect(h.acquireReservation).not.toHaveBeenCalled();
    expect(h.credentialFiles).not.toHaveBeenCalled();

    await expect(runTaskAxProviderAgent({ ...launch, privateFiles: [{ path: "home/settings.json", content: "{}" }] }))
      .rejects.toThrow("does not match its credential and scoped token");
    expect(h.prepare).toHaveBeenCalledOnce();
  });

  it.each(["codex-native-oauth"] as const)(
    "seals %s with the exact scoped bearer without opening a native credential reservation", async gateway => {
    const launch = await codexGatewayLaunch(undefined, gateway);
    const real = await vi.importActual<typeof import("../packages/runner/src/ax/execution.ts")>("../packages/runner/src/ax/execution.ts");
    const writeFile = vi.fn<ProviderAgentInput["guest"]["writeFile"]>().mockResolvedValue(undefined);
    launch.guest = { writeFile } as unknown as ProviderAgentInput["guest"];
    h.prepare.mockImplementationOnce(real.prepareAxAgentExecution);
    expect(await runTaskAxProviderAgent(launch)).toBe(0);
    const request = writeFile.mock.calls.find(([, file]) => file.endsWith("/request.json"))![2];
    const sealed = JSON.parse(request.toString()) as { env: Record<string, string>; command: string[] };
    expect(sealed.env.CODEX_API_KEY).toBe(launch.options.env!.CODEX_API_KEY);
    expect(sealed.command.join(" ")).toContain("model_providers.ci_agent_chatgpt_oauth.base_url=https://bot.example/proxy/openai/cred-openai/v1");
    expect(h.acquireReservation).not.toHaveBeenCalled();
    expect(h.credentialFiles).not.toHaveBeenCalled();

    const wrongMethod = await codexGatewayLaunch("wrong row", gateway);
    await expect(runTaskAxProviderAgent(wrongMethod)).rejects.toThrow("does not match its credential and scoped token");
    expect(h.prepare).toHaveBeenCalledOnce();
  });

  it("seals the Codex gateway request and forwards its bearer-authenticated Responses body with a server-side key", async () => {
    const launch = await codexGatewayLaunch();
    const real = await vi.importActual<typeof import("../packages/runner/src/ax/execution.ts")>("../packages/runner/src/ax/execution.ts");
    const writeFile = vi.fn<ProviderAgentInput["guest"]["writeFile"]>().mockResolvedValue(undefined);
    launch.guest = { writeFile } as unknown as ProviderAgentInput["guest"];
    h.prepare.mockImplementationOnce(real.prepareAxAgentExecution);
    expect(await runTaskAxProviderAgent(launch)).toBe(0);
    expect(h.acquireReservation).not.toHaveBeenCalled();
    expect(h.credentialFiles).not.toHaveBeenCalled();
    const prepared = h.prepare.mock.calls[0]![2];
    expect(prepared.env).toEqual({ CODEX_API_KEY: launch.options.env!.CODEX_API_KEY });
    expect(prepared.codexConfigOverrides).toContain("model_provider=openai");
    expect(prepared.codexConfigOverrides).toContain("openai_base_url=https://bot.example/proxy/openai/cred-openai/v1");
    const request = writeFile.mock.calls.find(([, file]) => file.endsWith("/request.json"))![2];
    const sealed: { env: Record<string, string>; command: string[] } = JSON.parse(request.toString());
    expect(sealed.env.CODEX_API_KEY).toBe(launch.options.env!.CODEX_API_KEY);
    // AX embeds the CLI argv in its shell preflight; the overrides are not top-level argv entries.
    const shellCommand = sealed.command.join(" ");
    const baseOverride = "openai_base_url=https://bot.example/proxy/openai/cred-openai/v1";
    const providerOverride = "model_provider=openai";
    for (const override of [baseOverride, providerOverride, "model=fixture-model", "model_reasoning_effort=high"]) {
      expect(shellCommand).toContain(override);
    }
    expect(request.toString()).not.toContain(UPSTREAM_KEY);
    expect(JSON.stringify(prepared)).not.toContain(UPSTREAM_KEY);

    const app = Fastify();
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "ax-codex-gateway-"));
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: "resp_fixture" }));
    const tokens = createProxyTaskTokenService(launch.store);
    try {
      await registerCodexApiKeyGateway(app, {
        store: launch.store, config: { credentialsRoot }, taskTokens: tokens, modelUpstream: { fetch: upstream },
      });
      const base = baseOverride.split("=")[1]!;
      const envKey = "CODEX_API_KEY";
      const payload = JSON.stringify({
        model: "fixture-model", reasoning: { effort: "high" },
        input: [{ role: "developer", content: "Review this patch." }, { role: "user", content: "Check the test." }],
      });
      // Emulate the HTTP client from the sealed provider settings; the Codex binary is outside this test.
      const post = () => app.inject({
        method: "POST", url: new URL(`${base}/responses`).pathname,
        headers: { authorization: `Bearer ${sealed.env[envKey]}`, "content-type": "application/json" },
        payload,
      });
      const gatewayPath = new URL(`${base}/responses`).pathname;
      expect((await app.inject({ method: "GET", url: gatewayPath })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: gatewayPath, headers: {
        upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      } })).statusCode).toBe(426);
      expect((await post()).statusCode).toBe(401);
      expect(upstream).not.toHaveBeenCalled();
      await writeCredentialMaterial(path.join(credentialsRoot, "cred-openai"), "codex", "apiKey", UPSTREAM_KEY);
      expect((await post()).json()).toEqual({ id: "resp_fixture" });
      expect(upstream).toHaveBeenCalledOnce();
      const [url, init] = upstream.mock.calls[0]!;
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${UPSTREAM_KEY}`);
      expect(Buffer.from(init!.body as Uint8Array).toString()).toBe(payload);

      await tokens.revoke({ taskId: "task-1" });
      expect((await post()).statusCode).toBe(401);
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      await app.close();
      await rm(credentialsRoot, { recursive: true, force: true });
    }
  });

  it.each(["wrong task", "wrong credential", "wrong row", "wrong endpoint", "raw key", "revoked", "native file"] as const)(
    "refuses a Codex gateway launch with %s before sealing it",
    async (fault) => {
      const launch = await codexGatewayLaunch(fault);
      await expect(runTaskAxProviderAgent(launch)).rejects.toThrow("does not match its credential and scoped token");
      expect(h.unstarted).toHaveBeenCalledOnce();
      expect(h.prepare).not.toHaveBeenCalled();
      expect(h.run).not.toHaveBeenCalled();
    },
  );

  it("rejects a Codex gateway stamp on a Copilot route", async () => {
    const current = task({ payload: { providerResolved: { actual: "copilot", gateway: "codex-apikey", credentialId: "cred-copilot" } } });
    await expect(runTaskAxProviderAgent(input(current))).rejects.toThrow("requires a Codex provider route");
    expect(h.acquireWriter).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled();
  });

  it("launches with the launch env only: no native reservation, no native credential file", async () => {
    const current = task();
    expect(await runTaskAxProviderAgent(input(current))).toBe(0);

    expect(h.acquireReservation).not.toHaveBeenCalled();
    expect(h.credentialFiles).not.toHaveBeenCalled();
    const launch = h.prepare.mock.calls[0]![2];
    expect(launch.env).toEqual({ OPENAI_API_KEY: TASK_PROXY_TOKEN });
    expect(launch.privateFiles).toEqual([{ path: "skills/a.md", content: "skill" }]);
    // Only the MR workspace writer is held, then bound to the execution and recorded as the stage's result.
    expect(h.acquireWriter).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ mrWriter: true, taskId: "task-1" }));
    expect(h.bind).toHaveBeenCalledOnce();
    expect(h.record).toHaveBeenCalledOnce();
    expect(h.releaseWriter).not.toHaveBeenCalled();
  });

  it("hands a round's fork session to prepareAxAgentExecution, and none when the round forks nothing (2.3-6b-2)", async () => {
    const current = task();
    expect(await runTaskAxProviderAgent(input(current, { stage: "round-g1", options: options(current, { continuation: { kind: "fork", id: "parent-session" } }) }))).toBe(0);
    expect(h.prepare.mock.calls[0]![2]).toMatchObject({ continuation: { kind: "fork", id: "parent-session" } });
    expect(h.prepare.mock.calls[0]![2].codexResumeSessionId).toBeUndefined();
    expect(h.run).toHaveBeenLastCalledWith(expect.objectContaining({ agentUsage: { forkedFrom: "parent-session" } }));
    h.prepare.mockClear();
    expect(await runTaskAxProviderAgent(input(current))).toBe(0);
    expect(h.prepare.mock.calls[0]![2].continuation).toBeUndefined();
  });

  it("keeps the token phase but omits fork ancestry when Codex resumes", async () => {
    const current = task();
    const continuation = { kind: "fork", id: "ignored-parent" };
    expect(await runTaskAxProviderAgent(input(current, { tokenPhase: "comparison",
      options: options(current, { codexResumeSessionId: "selected-session", continuation }) }))).toBe(0);
    expect(h.prepare.mock.calls[0]![2]).toMatchObject({ continuation: { kind: "resume", id: "selected-session" } });
    expect(h.run).toHaveBeenLastCalledWith(expect.objectContaining({ agentUsage: { tokenPhase: "comparison" } }));
  });

  it("hands its output callback to runAxExecution as onPersistedOutput, where a round's parser reads the output (!658 review)", async () => {
    const current = task();
    const onOutput = vi.fn();
    expect(await runTaskAxProviderAgent(input(current, { onOutput }))).toBe(0);
    expect(h.run.mock.calls[0]![0].onPersistedOutput).toBe(onOutput);
  });

  it("serves a custom gateway credential row once its launch withholds the upstream key", async () => {
    const current = task({ payload: { providerResolved: { actual: "custom", credentialId: "cred-gateway" } } });
    expect(await runTaskAxProviderAgent(input(current, {
      options: options(current, { env: { ANTHROPIC_AUTH_TOKEN: TASK_PROXY_TOKEN } }),
    }))).toBe(0);
  });

  it.each([
    ["the upstream key in the env (today's custom gateway launch)", { env: { OPENAI_API_KEY: UPSTREAM_KEY } }],
    ["the deployment's static proxy token in the env", { env: { OPENAI_API_KEY: STATIC_PROXY_TOKEN } }],
    ["the upstream key in a codex config override", { commandConfig: { agent: "codex", overrides: [`model_providers.x.api_key=${UPSTREAM_KEY}`] } }],
    ["the upstream key in an extra argument", { extraArgs: ["--api-key", UPSTREAM_KEY] }],
  ])("refuses a launch carrying %s, before holding the writer or preparing", async (_label, launch) => {
    const current = task({ payload: { providerResolved: { actual: "custom", credentialId: "cred-gateway" } } });
    const message = await runTaskAxProviderAgent(input(current, { options: options(current, launch) })).then(
      () => { throw new Error("expected the launch to be refused"); },
      (caught: unknown) => (caught as Error).message,
    );

    expect(message).toBe("AX provider agent launch would hand an upstream secret to the sandbox");
    expect(message).not.toContain(UPSTREAM_KEY);
    expect(message).not.toContain(STATIC_PROXY_TOKEN);
    expect(h.acquireWriter).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled();
  });

  it("refuses the upstream key in a private file", async () => {
    const current = task({ payload: { providerResolved: { actual: "custom", credentialId: "cred-gateway" } } });
    await expect(runTaskAxProviderAgent(input(current, { privateFiles: [{ path: "auth.json", content: Buffer.from(`{"key":"${UPSTREAM_KEY}"}`) }] })))
      .rejects.toThrow("would hand an upstream secret");
    expect(h.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ["a native route", { actual: "default", credentialId: "cred-native", nativeMethod: "oauth" }],
    ["the deployment-level Copilot link (no credential row)", { actual: "copilot" }],
    ["no recorded route", undefined],
  ])("refuses %s", async (_label, providerResolved) => {
    const current = task({ payload: providerResolved ? { providerResolved } : {} });
    await expect(runTaskAxProviderAgent(input(current))).rejects.toThrow("AX provider agent requires a credential-bound Copilot or custom gateway route");
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.acquireWriter).not.toHaveBeenCalled();
  });

  it("redacts the withheld secrets from what the execution persists", async () => {
    const current = task();
    await runTaskAxProviderAgent(input(current));
    const { redactor } = h.run.mock.calls[0]![0];
    const redacted = redactor.redact(`token ${TASK_PROXY_TOKEN} key ${UPSTREAM_KEY} static ${STATIC_PROXY_TOKEN}`);
    for (const secret of [TASK_PROXY_TOKEN, UPSTREAM_KEY, STATIC_PROXY_TOKEN]) expect(redacted).not.toContain(secret);
  });

  it("redacts a per-task proxy token by its shape, which a recovered execution's run never had in plaintext (2.8 N4)", async () => {
    const current = task();
    await runTaskAxProviderAgent(input(current));
    const { redactor } = h.run.mock.calls[0]![0];
    // The shape issue() mints: the prefix and 43 base64url characters (synthetic, never issued).
    const earlierRunsToken = `ci-agent-task-${"Ab_-".repeat(10)}xyz`;
    expect(earlierRunsToken).toHaveLength("ci-agent-task-".length + 43);
    expect(redactor.redact(`Authorization: Bearer ${earlierRunsToken}`)).toBe("Authorization: Bearer [REDACTED]");
    // Not a longer run of the same characters, nor the bare prefix.
    expect(redactor.redact(`${earlierRunsToken}Z`)).toBe(`${earlierRunsToken}Z`);
    expect(redactor.redact("ci-agent-task-")).toBe("ci-agent-task-");
  });

  it("holds no writer for a task without a merge request, and still records the stage's result on the Task", async () => {
    const current = task({ mergeRequest: undefined, issue: { iid: 9 } });
    expect(await runTaskAxProviderAgent(input(current))).toBe(0);
    expect(h.acquireWriter).not.toHaveBeenCalled();
    // The Issue postflight (ax-task-workspace.ts) reads payload.axNativeResult.
    expect(h.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ taskId: "task-1", runOwner: "owner" }), undefined);
  });

  it.each([[[]], [["   "]]])("refuses a custom gateway whose launch names no upstream key to withhold (%j)", async (withheldSecrets) => {
    const current = task({ payload: { providerResolved: { actual: "custom", credentialId: "cred-gateway" } } });
    await expect(runTaskAxProviderAgent(input(current, { withheldSecrets, options: options(current, { env: { ANTHROPIC_AUTH_TOKEN: TASK_PROXY_TOKEN } }) })))
      .rejects.toThrow("AX provider agent for a custom gateway requires the upstream key it withholds");
    expect(h.unstarted).toHaveBeenCalledOnce();
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
  });

  it("restores this stage's own result on the Task without a writer, and ignores another stage's", async () => {
    const executionId = taskAxAgentExecutionId("task-1", "initial");
    const own = task({ mergeRequest: undefined, issue: { iid: 9 },
      payload: { providerResolved: { actual: "copilot", credentialId: "cred-copilot" }, axNativeResult: saved(executionId, 3) } });
    const onFinalizing = vi.fn();
    h.restoreProvider.mockResolvedValueOnce({ exitCode: 3 });
    expect(await runTaskAxProviderAgent(input(own, { onFinalizing }))).toBe(3);
    expect(onFinalizing).toHaveBeenCalledOnce();
    // Restored under the Task's claim and row lock (not read off the snapshot), for this stage's execution id.
    expect(h.restoreProvider).toHaveBeenCalledWith(expect.anything(), { taskId: "task-1", runOwner: "owner", attemptId: executionId });
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();

    const other = task({ mergeRequest: undefined, issue: { iid: 9 },
      payload: { providerResolved: { actual: "copilot", credentialId: "cred-copilot" }, axNativeResult: saved("agent-another-stage") } });
    expect(await runTaskAxProviderAgent(input(other))).toBe(0);
    expect(h.restoreProvider).toHaveBeenCalledOnce();
    expect(h.run).toHaveBeenCalledOnce();
  });

  it("restores a custom gateway result from the task without a new token or the upstream key", async () => {
    const executionId = taskAxAgentExecutionId("task-1", "initial");
    const current = task({ mergeRequest: undefined, issue: { iid: 9 },
      payload: { providerResolved: { actual: "custom", credentialId: "cred-gateway" }, axNativeResult: saved(executionId, 3) } });
    h.restoreProvider.mockResolvedValueOnce({ exitCode: 3 });
    expect(await runTaskAxProviderAgent(input(current, { withheldSecrets: [], options: options(current, { env: {} }) }))).toBe(3);
    expect(h.restoreProvider).toHaveBeenCalledWith(expect.anything(), { taskId: "task-1", runOwner: "owner", attemptId: executionId });
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
  });

  it("restores a result saved on the MR writer without running, releasing the writer after a failure", async () => {
    h.acquireWriter.mockResolvedValueOnce({ token: "writer-token", executionJson: saved("whatever", 1) });
    h.restore.mockResolvedValueOnce({ exitCode: 1 });
    h.findWriter.mockResolvedValueOnce({ attemptId: "writer-attempt" });
    expect(await runTaskAxProviderAgent(input(task()))).toBe(1);
    expect(h.restore).toHaveBeenCalledOnce();
    expect(h.releaseWriter).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ attemptId: "writer-attempt", mrWriter: true }));
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  describe("a crash after the MR writer was bound but before the first checkpoint (2.8 N4)", () => {
    const executionId = taskAxAgentExecutionId("task-1", "initial");
    /** A checkpoint-valid execution identity in the task's sandbox. */
    const sealed = (id: string) => ({ task: { name: "sandbox", atespace: "space" }, executionId: id, requestHash: "b".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" });
    /** The recovering run: the Task's checkpoint is still the exited workspace preparation, as it was before the crash. */
    const recovering = () => task({ runnerExecution: { backend: "ax", revision: 3, phase: "exited", exitCode: 0, processId: "prepare-pid",
      execution: sealed("workspace-prepare"), offsets: { stdout: 0, stderr: 0 } } });

    it("reuses this custom gateway stage's sealed writer execution without a fresh token or upstream key", async () => {
      h.acquireWriter.mockResolvedValueOnce({ token: "writer-token", taskId: "task-1", executionJson: sealed(executionId) });
      const current = task({ ...recovering(), payload: { providerResolved: { actual: "custom", credentialId: "cred-gateway" } } });
      expect(await runTaskAxProviderAgent(input(current, { withheldSecrets: [], options: options(current, { env: {} }) }))).toBe(0);
      expect(h.prepare).not.toHaveBeenCalled();
      // Bound again to the same execution (the real bind returns early for it), then run as it was sealed.
      expect(h.bind).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ mrWriter: true }), sealed(executionId));
      expect(h.run.mock.calls[0]![0].execution).toEqual(sealed(executionId));
    });

    it("observes the sealed Codex gateway request without a fresh token or credential lookup", async () => {
      const execution = sealed(executionId);
      const current = task({
        ...recovering(),
        payload: { providerResolved: { actual: "custom", gateway: "codex-apikey", credentialId: "cred-openai" } },
        runnerExecution: { execution, phase: "running" },
      });
      const launch = input(current, { withheldSecrets: [], options: options(current, { env: {}, commandConfig: undefined }) });
      expect(await runTaskAxProviderAgent(launch)).toBe(0);
      expect(h.prepare).not.toHaveBeenCalled();
      expect(h.run.mock.calls[0]![0].execution).toEqual(execution);
    });

    it("observes the original custom gateway execution from an in-progress task checkpoint", async () => {
      const execution = sealed(executionId);
      const current = task({
        mergeRequest: undefined, issue: { iid: 9 },
        payload: { providerResolved: { actual: "custom", credentialId: "cred-gateway" } },
        runnerExecution: { backend: "ax", revision: 4, phase: "running", processId: "existing-process",
          offsets: { stdout: 46, stderr: 0 }, execution },
      });
      const { runAxExecution: execute } = await vi.importActual<typeof import("../apps/server/src/runtime/ax/execution/checkpoint.ts")>("../apps/server/src/runtime/ax/execution/checkpoint.ts");
      h.run.mockImplementationOnce(execute);
      h.recover.mockResolvedValueOnce({ exitCode: 0, offsets: { stdout: 46, stderr: 0 } });
      const checkpointRunnerExecution = vi.fn(async ({ checkpoint }: { checkpoint: unknown }) => ({
        ...current, runnerExecution: checkpoint,
      }));
      const store = { getTask: vi.fn(async () => current), checkpointRunnerExecution } as never;

      expect(await runTaskAxProviderAgent(input(current, { store, withheldSecrets: [], options: options(current, { env: {} }) }))).toBe(0);
      expect(h.prepare).not.toHaveBeenCalled();
      expect(h.recover).toHaveBeenCalledWith(expect.anything(), execution, expect.objectContaining({ offsets: { stdout: 46, stderr: 0 } }));
      expect(checkpointRunnerExecution).toHaveBeenCalledWith(expect.objectContaining({
        expectedRevision: 4,
        checkpoint: expect.objectContaining({ phase: "exited", processId: "existing-process", execution }),
      }));
    });

    it("rejects a writer execution sealed for another sandbox", async () => {
      const current = recovering();
      h.acquireWriter.mockResolvedValueOnce({
        token: "writer-token", taskId: current.id,
        executionJson: { ...sealed(executionId), task: { name: "another-sandbox", atespace: "space" } },
      });
      await expect(runTaskAxProviderAgent(input(current))).rejects.toThrow("AX agent cannot move to another sandbox");
      expect(h.prepare).not.toHaveBeenCalled();
      expect(h.run).not.toHaveBeenCalled();
    });

    it.each([
      ["another stage's execution on the row", { taskId: "task-1", executionJson: sealed("workspace-operate") }],
      ["this stage's execution id on another Task's row", { taskId: "task-other", executionJson: sealed(executionId) }],
    ])("prepares as before with %s", async (_label, row) => {
      h.acquireWriter.mockResolvedValueOnce({ token: "writer-token", ...row });
      expect(await runTaskAxProviderAgent(input(recovering()))).toBe(0);
      expect(h.prepare).toHaveBeenCalledOnce();
      expect(h.run.mock.calls[0]![0].execution).toBe(EXECUTION);
    });
  });

  it("releases the writer after a failed run", async () => {
    h.run.mockResolvedValueOnce(2);
    expect(await runTaskAxProviderAgent(input(task()))).toBe(2);
    expect(h.record).toHaveBeenCalledOnce();
    expect(h.releaseWriter).toHaveBeenCalledOnce();
  });

  it("releases an unstarted writer when preparing the execution fails", async () => {
    h.prepare.mockRejectedValueOnce(new Error("synthetic upload failure"));
    await expect(runTaskAxProviderAgent(input(task()))).rejects.toThrow("synthetic upload failure");
    expect(h.unstarted).toHaveBeenCalledOnce();
    expect(h.run).not.toHaveBeenCalled();
  });
});

describe("assertLaunchWithholdsSecrets", () => {
  it("ignores blank withheld values", () => {
    expect(() => assertLaunchWithholdsSecrets({ env: { A: "value" } }, ["", "  "])).not.toThrow();
  });

  it("finds a long secret anywhere in the launch", () => {
    const key = "long-upstream-key-0123456789";
    expect(() => assertLaunchWithholdsSecrets({ env: { A: `Bearer ${key}` } }, [key])).toThrow("would hand an upstream secret");
    expect(() => assertLaunchWithholdsSecrets({ codexConfigOverrides: [`x.base_url=https://h/?k=${key}`] }, [key])).toThrow();
    expect(() => assertLaunchWithholdsSecrets({ privateFiles: [{ content: `k=${key}` }] }, [key])).toThrow();
  });

  it("compares a short secret (e.g. a gateway key `test`) as a whole field, so a model name sharing it does not refuse the launch", () => {
    const launch = { env: { ANTHROPIC_MODEL: "test-model", ANTHROPIC_API_KEY: "ci-agent-task-token" },
      codexConfigOverrides: ["model=test-model"], extraArgs: ["--model", "ci-agent-custom/test-model"] };
    expect(() => assertLaunchWithholdsSecrets(launch, ["test"])).not.toThrow();
    expect(() => assertLaunchWithholdsSecrets({ env: { ANTHROPIC_API_KEY: "test" } }, ["test"])).toThrow("would hand an upstream secret");
    expect(() => assertLaunchWithholdsSecrets({ codexConfigOverrides: ["model_providers.x.api_key=test"] }, ["test"])).toThrow();
    expect(() => assertLaunchWithholdsSecrets({ extraArgs: ["test"] }, ["test"])).toThrow();
  });
});

/**
 * Since phase2 2.8 N4 the Worker's AX dispatch is the provider path's one production caller (worker.ts, for a recorded
 * Copilot or custom gateway credential route); nothing else in the server calls it. Syntax tree, not text.
 */
describe("the provider path's only production caller is the ordinary AX task start", () => {
  const SRC_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../apps/server/src");

  async function sourceFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const nested = await Promise.all(entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      return entry.name.endsWith(".ts") ? [full] : [];
    }));
    return nested.flat();
  }

  it("is referenced only where it is defined and in the AX start adapter", async () => {
    const referencing: string[] = [];
    for (const file of await sourceFiles(SRC_ROOT)) {
      const text = await readFile(file, "utf8");
      if (!text.includes("runTaskAxProviderAgent")) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      let used = false;
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === "runTaskAxProviderAgent" && !ts.isFunctionDeclaration(node.parent)) used = true;
        ts.forEachChild(node, visit);
      };
      visit(source);
      if (used) referencing.push(path.relative(SRC_ROOT, file));
    }
    expect(referencing).toEqual(["runtime/ax/execution/worker-task-start.ts"]);
  });
});
