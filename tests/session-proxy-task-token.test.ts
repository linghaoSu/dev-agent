import { createSecretRedactor } from "../packages/shared/src/secret-redaction.ts";
import type { InteractiveSessionRuntime, InteractiveSessionLaunch } from "../apps/server/src/ports/interactive-session-runtime.ts";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import { loadConfig, type AppConfig } from "../apps/server/src/config.ts";
import {
  createCopilotRouteProbe,
  createCredentialScopeGateRunner,
  type CredentialGateDependencies,
} from "../apps/server/src/credential-gate.ts";
import {
  createCredentialResolverCache,
  type CredentialResolverGitLab,
} from "../apps/server/src/credential-resolver.ts";
import {
  createProxyTaskTokenService,
  PROXY_TASK_TOKEN_PREFIX,
  type ProxyTaskTokenService,
} from "../apps/server/src/proxy-task-token.ts";
import { createCodexNativeOAuthCredentialDelivery, createCopilotCredentialDelivery, createCredentialDeliveryRegistry, createCustomCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { registerCodexApiKeyGateway } from "../apps/server/src/http/gateway-proxy.ts";
import { authorizeChatGptSessionModel } from "../apps/server/src/http/route-access.ts";
import { createProviderAssembly } from "../apps/server/src/http/provider-assembly.ts";
import { COPILOT_API_BASE, CopilotAuthManager } from "../apps/server/src/provider-auth.ts";
import { copilotModelsForAgent } from "../apps/server/src/provider-config.ts";
import {
  PROXY_TOKEN_CONTAINER_PATH, PROXY_TOKEN_ENV_NAME_ENV, PROXY_TOKEN_FILE_ENV, RUNNER_PROXY_TOKEN_FILE_LABEL,
} from "../apps/server/src/proxy-token-file.ts";
import { confirmedAxBusinessTask } from "./helpers/ax-console-session.ts";
import { SessionManager } from "../apps/server/src/session.ts";
import { workerCredentialHooks } from "../apps/server/src/startup-steps.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskQueue } from "../apps/server/src/task-queue.ts";
import { encrypt, parseEncryptionKey } from "../apps/server/src/token-cipher.ts";
import { createWorkerForQueue } from "../apps/server/src/worker.ts";
import { DOCKER_NATIVE_TERMINAL_IMAGE_LABEL, DOCKER_OWNED_CODEX_PEER_IMAGE_LABEL,
  type DockerAgentRunner, type ExecutePromptOptions } from "../packages/runner/src/index.ts";

/**
 * #82 !121 评审 R2：enforce + copilot 凭证的交互会话必须用本次签发的任务级令牌
 * 调代理，而不是部署级静态令牌——否则代理按部署账号 getBearer()，而归属却记在
 * 个人凭证上；关掉 PROVIDER_PROXY_LEGACY_TOKEN 后这类会话更是直接起不来。
 *
 * 断言的是可观测出口：注入容器的 env 值、令牌表的行状态。docker 一律 mock。
 */

const PROJECT_ID = 123;
const PROJECT_PATH = "group/sub/project";
const CREDENTIAL_ID = "cred_copilot";
const STATIC_TOKEN = "ci-agent-proxy-deployment-wide";

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    autoFixDecisionAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    credentialsRoot: "/opt/fe-agent/credentials",
    credentialsRootHost: "/host/credentials",
    codexHome: "/run/secrets/codex-home",
    codexHomeHost: "/host/codex-home",
    claudeConfigDir: "/run/secrets/claude",
    claudeConfigHost: "/host/claude-home",
    opencodeConfigDir: "/run/secrets/opencode",
    opencodeConfigHost: "/host/opencode-home",
    providerProxyToken: STATIC_TOKEN,
    ...overrides,
  } as AppConfig;
}

function gitlabStub() {
  return {
    getUser: vi.fn(async (userId: number) => ({ id: userId, username: "alice", state: "active" })),
    getProjectMemberAll: vi.fn(async () => ({ access_level: 40 })),
    getGroupMemberAll: vi.fn(async () => ({ access_level: 40 })),
  };
}

/** copilot 凭证 + project 层绑定：enforce 下会话解析到它并按 copilot 路由。 */
async function seedCopilotWorld(): Promise<InMemoryStore> {
  const store = new InMemoryStore();
  await store.createCredential({
    id: CREDENTIAL_ID,
    method: "copilot",
    label: "alice-copilot",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    storageDir: CREDENTIAL_ID,
  });
  await store.createCredentialBinding({
    credentialId: CREDENTIAL_ID,
    targetKind: "project",
    targetRef: String(PROJECT_ID),
    boundByUserId: 1,
  });
  return store;
}

function gateDeps(store: InMemoryStore): CredentialGateDependencies {
  return {
    store,
    gitlab: gitlabStub() as unknown as CredentialResolverGitLab,
    cache: createCredentialResolverCache(),
    config: { publicBaseUrl: "https://ci-agent.example" },
  };
}

/** MR 身份租约是进程级的，每个用例用自己的 iid，免得互相判成 busy。 */
let nextMergeRequestIid = 100;

function sessionTaskInput() {
  return {
    trigger: "MR_ASSIGNED_REVIEW" as const,
    project: { id: PROJECT_ID, pathWithNamespace: PROJECT_PATH },
    mergeRequest: {
      iid: nextMergeRequestIid++,
      title: "MR",
      sourceBranch: "feature",
      targetBranch: "main",
    },
    agent: "claude" as const,
    payload: { object_kind: "merge_request", providerRequest: { provider: "copilot" } },
    headSha: "sha-1",
    workspacePath: `/tmp/ci-agent/group/project/mr-${nextMergeRequestIid}`,
    triggerActor: { gitlabUserId: 7, username: "alice" },
  };
}

class FakeInteractiveProcess extends EventEmitter {
  readonly write = vi.fn();
  readonly terminate = vi.fn(async () => {
    this.emit("close");
  });
}

class FakeSocket extends EventEmitter {
  readonly sent: string[] = [];
  readonly send = vi.fn((data: string) => {
    this.sent.push(data);
  });
  readonly close = vi.fn();
}

/** 开了 OAuth 三件套的部署：open() 不起容器，容器在 attach 时由 startOAuthProcess 起。 */
function oauthConfigOverrides(): Partial<AppConfig> {
  return {
    gitlabOAuthClientId: "client-id",
    gitlabOAuthClientSecret: "client-secret",
    gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64"),
  };
}

function oauthUser(id: number, username: string) {
  return {
    id,
    username,
    name: username,
    email: `${username}@example.com`,
    scopes: ["api", "write_repository"],
    accessToken: `${username}-token`,
    accessTokenExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  };
}

/** 不带 proxy-token-file label ⇒ 交付方式恒 env，令牌值在 env 里直接可断言。 */
function interactiveRunner() {
  return {
    startInteractive: vi.fn(() => new FakeInteractiveProcess()),
    containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true, agent: "claude" })),
    imageId: vi.fn(async () => "sha256:runner"),
    imageLabels: vi.fn(async () => ({})),
  } as unknown as DockerAgentRunner;
}

function interactiveCall(runner: DockerAgentRunner) {
  return (runner.startInteractive as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
    env: Record<string, string>;
    volumeMounts: Array<{ source: string; destination: string }>;
    command?: string[];
    fenceDockerWorkspace?: true;
    reserveDisposableCredential?: unknown;
    ownedNativeCodexPeer?: true;
  } | undefined;
}

/** copilot 凭证的 bearer 交换：路由预检与代理都打这个端点。 */
function stubCopilotBearer() {
  vi.stubGlobal("fetch", vi.fn(async () =>
    Response.json({ token: "copilot-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 })));
}

function sessionsFor(
  store: InMemoryStore,
  runner: DockerAgentRunner,
  proxyTaskTokens?: ProxyTaskTokenService,
  configOverrides: Partial<AppConfig> = {},
) {
  const config = baseConfig(configOverrides);
  return new SessionManager(
    store,
    config,
    runner,
    undefined,
    undefined,
    createCredentialScopeGateRunner(gateDeps(store)),
    // Production wraps the token service in the Copilot credential delivery (1.6 C3).
    proxyTaskTokens && createCopilotCredentialDelivery({ tokens: proxyTaskTokens, config }),
  );
}

describe("Codex OAuth WebTTY gateway", () => {
  it.each([true, false])("authorizes a native model request only for a pinned review (%s)", async pinned => {
    const store = new InMemoryStore();
    const seed = sessionTaskInput();
    const owner = oauthUser(7, "alice");
    const task = await store.createTask({ ...seed, agent: "codex", payload: { runnerSubstrateReview: pinned } });
    await store.upsertMergeRequestLifecycle({ projectId: seed.project.id, mergeRequestIid: seed.mergeRequest.iid,
      generation: 1, status: "OPEN", headSha: seed.headSha, containerId: "", workspacePath: seed.workspacePath });
    const opening = await store.createSession(task.id, "codex", undefined, owner.accessTokenExpiresAt);
    await store.bindSessionUser(task.id, owner.id, owner.username);
    const authorize = authorizeChatGptSessionModel(store,
      { authenticateUserId: async () => owner, hasProjectAccess: async () => true }, "substrate");
    expect(await authorize({ taskId: task.id, sessionId: opening.id, gitlabUserId: owner.id })).toBe(pinned);
  });

  it.each([["docker", false], ["docker", true], ["ax", false]] as const)
    ("binds ordinary %s OAuth WebTTY to the current Session (owns credential: %s)", async (backend, ownsCredential) => {
    const store = new InMemoryStore();
    const owner = oauthUser(7, "alice");
    const credentialOwner = ownsCredential ? owner : oauthUser(8, "bob");
    const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "Synthetic Codex credential",
      ownerGitlabUserId: credentialOwner.id, ownerUsername: credentialOwner.username });
    await store.createCredentialBinding({ credentialId: credential.id, targetKind: "project", targetRef: String(PROJECT_ID), boundByUserId: owner.id });
    const task = backend === "ax" ? await confirmedAxBusinessTask(store) : await store.createTask({
      ...sessionTaskInput(), agent: "codex", trigger: "SESSION_OPEN", payload: {},
    });
    await store.upsertMergeRequestLifecycle({ projectId: task.project.id, mergeRequestIid: task.mergeRequest!.iid,
      generation: 1, status: "OPEN", headSha: task.headSha!, containerId: "", workspacePath: task.workspacePath! });
    const config = baseConfig({ runnerBackend: backend, ...oauthConfigOverrides() });
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    const custom = createCustomCredentialDelivery({ tokens, config });
    const runner = interactiveRunner();
    vi.spyOn(runner, "imageLabels").mockResolvedValue({ [DOCKER_NATIVE_TERMINAL_IMAGE_LABEL]: "1",
      [DOCKER_OWNED_CODEX_PEER_IMAGE_LABEL]: "2", "io.dev-agent.codex-cli.version": "0.174.0" });
    let axLaunch: InteractiveSessionLaunch | undefined;
    const startAx = vi.fn<InteractiveSessionRuntime["start"]>(async input => {
      axLaunch = await input.resolveLaunch();
      return { process: new FakeInteractiveProcess(), redactor: createSecretRedactor(Object.values(axLaunch.env)) };
    });
    const sessions = new SessionManager(store, config, runner, undefined, undefined,
      createCredentialScopeGateRunner(gateDeps(store)), custom, backend === "ax" ? { start: startAx } : undefined,
      createCredentialDeliveryRegistry([custom, createCodexNativeOAuthCredentialDelivery({ tokens, config })]), undefined,
      async () => { throw new Error("runner fixture must not start Docker"); });
    const app = Fastify();
    const hasProjectAccess = vi.fn(async () => true);
    const providerAccess = vi.fn(async () => "synthetic-server-only-access");
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ id: "resp_fixture" }));
    const authorizeSession = authorizeChatGptSessionModel(store, { authenticateUserId: async () => owner, hasProjectAccess });
    await registerCodexApiKeyGateway(app, { store, config, taskTokens: custom, modelUpstream: { fetch: upstream },
      async getNativeCodexOAuth(row, scope) {
        if (row.id !== credential.id || !scope.sessionId || !await authorizeSession({
          taskId: scope.taskId, sessionId: scope.sessionId, gitlabUserId: owner.id,
        })) return;
        return { bearer: await providerAccess() };
      },
    });
    try {
      await sessions.open(task, backend === "ax" ? owner : undefined);
      await sessions.attach(task.id, owner, new FakeSocket());
      const env = backend === "ax" ? axLaunch?.env : interactiveCall(runner)?.env;
      const token = env?.CODEX_API_KEY;
      expect(token).toMatch(new RegExp(`^${PROXY_TASK_TOKEN_PREFIX}`));
      expect(Object.values(env ?? {})).not.toContain("synthetic-server-only-access");
      if (backend === "ax") {
        expect(axLaunch?.nativeMethod).toBe("unknown");
        expect(axLaunch?.injection).not.toHaveProperty("hostDir");
        expect(axLaunch?.injection).not.toHaveProperty("serverDir");
      } else {
        expect(interactiveCall(runner)?.volumeMounts).toEqual([]);
        expect(interactiveCall(runner)).toMatchObject({ fenceDockerWorkspace: true, reserveDisposableCredential: expect.any(Function) });
        if (ownsCredential) expect(interactiveCall(runner)).toHaveProperty("ownedNativeCodexPeer", true);
        else expect(interactiveCall(runner)).not.toHaveProperty("ownedNativeCodexPeer");
        expect(interactiveCall(runner)).not.toHaveProperty("captureDockerCodexAccess");
      }
      const launch = backend === "ax" ? axLaunch?.command.commandConfig : interactiveCall(runner)?.command;
      expect(JSON.stringify(launch)).toContain("model_provider=ci_agent_chatgpt_oauth");
      expect(await tokens.resolve(token!)).toEqual({ taskId: task.id, sessionId: (await store.getSession(task.id))?.id, credentialId: credential.id });
      const request = () => app.inject({ method: "POST", url: `/proxy/openai/${credential.id}/v1/responses`,
        headers: { authorization: `Bearer ${token}` }, payload: {
          model: "fixture", input: [{ role: "user", content: "synthetic" }], stream: true, store: false,
        },
      });
      expect((await request()).statusCode).toBe(200);
      expect(upstream.mock.calls[0]?.[0]).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer synthetic-server-only-access");
      await sessions.attach(task.id, owner, new FakeSocket());
      const starts = backend === "ax" ? startAx : runner.startInteractive;
      expect(starts).toHaveBeenCalledTimes(1);
      hasProjectAccess.mockResolvedValue(false);
      expect((await request()).statusCode).toBe(401);
      hasProjectAccess.mockResolvedValue(true);
      await sessions.close(task.id);
      expect((await request()).statusCode).toBe(401);
      const { tokenHash } = await issue.mock.results[0]!.value;
      expect(await store.getProxyTaskToken(tokenHash)).toMatchObject({ revokedAt: expect.any(String) });
      expect(providerAccess).toHaveBeenCalledTimes(1);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      await sessions.close(task.id);
      await app.close();
    }
  });
});

describe("Claude API-key WebTTY gateway", () => {
  it.each(["docker", "ax"] as const)("delivers and revokes a signed-in %s Session token", async backend => {
    const store = new InMemoryStore();
    const owner = oauthUser(7, "alice");
    const credential = await store.createCredential({ method: "apikey", agent: "claude", label: "Synthetic Claude key",
      ownerGitlabUserId: owner.id, ownerUsername: owner.username });
    await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "claude",
      targetKind: "project", targetRef: String(PROJECT_ID), boundByUserId: owner.id });
    const task = backend === "ax" ? await confirmedAxBusinessTask(store, "claude") : await store.createTask({
      ...sessionTaskInput(), agent: "claude", trigger: "SESSION_OPEN", payload: {},
    });
    await store.upsertMergeRequestLifecycle({ projectId: task.project.id, mergeRequestIid: task.mergeRequest!.iid,
      generation: 1, status: "OPEN", headSha: task.headSha!, containerId: "", workspacePath: task.workspacePath! });
    const config = baseConfig({ runnerBackend: backend, ...oauthConfigOverrides() });
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    const custom = createCustomCredentialDelivery({ tokens, config });
    const runner = interactiveRunner();
    let axLaunch: InteractiveSessionLaunch | undefined;
    const startAx: InteractiveSessionRuntime["start"] = async input => {
      axLaunch = await input.resolveLaunch();
      return { process: new FakeInteractiveProcess(), redactor: createSecretRedactor(Object.values(axLaunch.env)) };
    };
    const sessions = new SessionManager(store, config, runner, undefined, undefined,
      createCredentialScopeGateRunner(gateDeps(store)), custom, backend === "ax" ? { start: startAx } : undefined,
      createCredentialDeliveryRegistry([custom]));
    try {
      await sessions.open(task, backend === "ax" ? owner : undefined);
      await sessions.attach(task.id, owner, new FakeSocket());
      const docker = interactiveCall(runner);
      const env = backend === "ax" ? axLaunch?.env : docker?.env;
      const { token, tokenHash } = await issue.mock.results[0]!.value;
      expect(env?.ANTHROPIC_API_KEY).toBe(token);
      expect(env?.ANTHROPIC_BASE_URL).toMatch(new RegExp(`/proxy/gateway/${credential.id}/claude$`));
      expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
      expect(env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      if (backend === "ax") {
        expect(axLaunch).toMatchObject({ actualProvider: "custom", nativeMethod: "unknown", proxyTokenHash: tokenHash });
        expect(axLaunch?.injection).not.toHaveProperty("serverDir");
      } else expect(docker?.volumeMounts?.some(mount => mount.destination === config.claudeConfigDir)).toBe(false);
      expect(await tokens.resolve(token)).toEqual({
        credentialId: credential.id, taskId: task.id, sessionId: (await store.getSession(task.id))?.id,
      });
      await sessions.close(task.id);
      expect(await store.getProxyTaskToken(tokenHash)).toMatchObject({ revokedAt: expect.any(String) });
    } finally {
      await sessions.close(task.id);
    }
  });
});

describe("#82 !121 R2：交互会话的每任务代理令牌", () => {
  it.each([false, true])("AX OAuth Copilot uses Session scoped injection and preserves business tokens (ambiguous=%s)", async ambiguous => {
    stubCopilotBearer();
    const store = await seedCopilotWorld();
    const task = await store.createTask({ ...sessionTaskInput(), workspacePath: undefined });
    const tokens = createProxyTaskTokenService(store);
    const business = await tokens.issue({ taskId: task.id, credentialId: CREDENTIAL_ID });
    let launch: InteractiveSessionLaunch | undefined;
    const process = new FakeInteractiveProcess();
    const adapter: InteractiveSessionRuntime = { start: async input => {
      launch = await input.resolveLaunch();
      if (ambiguous) throw Object.assign(new Error("synthetic lost AX acknowledgement"), { axSessionRuntimeRetained: true });
      return { process, redactor: createSecretRedactor(Object.values(launch.env)) };
    } };
    const runner = interactiveRunner();
    const config = baseConfig({ runnerBackend: "ax", providerProxyLegacyToken: false, ...oauthConfigOverrides() });
    const sessions = new SessionManager(store, config, runner, undefined, undefined,
      createCredentialScopeGateRunner(gateDeps(store)), createCopilotCredentialDelivery({ tokens, config }), adapter);
    await sessions.open(task);
    const socket = new FakeSocket();
    if (ambiguous) await expect(sessions.attach(task.id, oauthUser(7, "alice"), socket)).rejects.toThrow("lost AX acknowledgement");
    else await sessions.attach(task.id, oauthUser(7, "alice"), socket);
    expect(launch?.actualProvider).toBe("copilot");
    expect(launch?.proxyTokenHash).toMatch(/^[a-f0-9]{64}$/);
    const injected = launch!.env.ANTHROPIC_AUTH_TOKEN!;
    expect(await tokens.resolve(injected)).toEqual({ taskId: task.id, credentialId: CREDENTIAL_ID, sessionId: (await store.getSession(task.id))!.id });
    expect(await tokens.resolve(business.token)).toBeDefined();
    expect((await store.getProxyTaskToken(launch!.proxyTokenHash!))?.sessionId).toBe((await store.getSession(task.id))?.id);
    expect(runner.startInteractive).not.toHaveBeenCalled();
    await sessions.close(task.id);
    expect(await tokens.resolve(injected)).toBeUndefined();
    expect(await tokens.resolve(business.token)).toBeDefined();
    vi.unstubAllGlobals();
  });

  it.each([["claude", "ANTHROPIC_AUTH_TOKEN"], ["codex", "OPENAI_API_KEY"]] as const)(
    "passes the AX %s Session token in the launch environment even if Docker can mount token files", async (agent, tokenKey) => {
      stubCopilotBearer();
      const store = await seedCopilotWorld();
      const task = await confirmedAxBusinessTask(store, agent);
      const tokens = createProxyTaskTokenService(store);
      const config = baseConfig({ runnerBackend: "docker", axProjects: [String(PROJECT_ID)],
        providerProxyLegacyToken: false, ...oauthConfigOverrides() });
      let launch: InteractiveSessionLaunch | undefined;
      const adapter: InteractiveSessionRuntime = { start: async input => {
        launch = await input.resolveLaunch();
        return { process: new FakeInteractiveProcess(), redactor: createSecretRedactor(Object.values(launch.env)) };
      } };
      const runner = interactiveRunner();
      const labels = vi.spyOn(runner, "imageLabels").mockResolvedValue({ [RUNNER_PROXY_TOKEN_FILE_LABEL]: "1" });
      const sessions = new SessionManager(store, config, runner, undefined, undefined,
        createCredentialScopeGateRunner(gateDeps(store)), createCopilotCredentialDelivery({ tokens, config }), adapter);
      const user = oauthUser(7, "alice");
      try {
        await sessions.open(task, user);
        await sessions.attach(task.id, user, new FakeSocket());
        expect(labels).not.toHaveBeenCalled();
        expect(launch?.actualProvider).toBe("copilot");
        if (agent === "codex") {
          expect(launch?.command.commandConfig).toEqual({ agent: "codex", overrides: expect.arrayContaining(["model_provider=ci_agent_copilot"]) });
        }
        expect(launch?.env).not.toHaveProperty(PROXY_TOKEN_FILE_ENV);
        expect(launch?.env).not.toHaveProperty(PROXY_TOKEN_ENV_NAME_ENV);
        const token = launch?.env[tokenKey];
        expect(token).toMatch(new RegExp(`^${PROXY_TASK_TOKEN_PREFIX}`));
        expect(await tokens.resolve(token!)).toEqual({ taskId: task.id, credentialId: CREDENTIAL_ID,
          sessionId: (await store.getSession(task.id))?.id });
      } finally {
        await sessions.close(task.id);
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps Copilot file delivery for an ephemeral Docker Session with the labelled image", async () => {
    stubCopilotBearer();
    const root = await mkdtemp(path.join(tmpdir(), "docker-session-token-"));
    const store = await seedCopilotWorld();
    const task = await store.createTask(sessionTaskInput());
    const tokens = createProxyTaskTokenService(store);
    const runner = interactiveRunner();
    const labels = vi.spyOn(runner, "imageLabels").mockResolvedValue({ [RUNNER_PROXY_TOKEN_FILE_LABEL]: "1" });
    const sessions = sessionsFor(store, runner, tokens, { credentialsRoot: root, credentialsRootHost: root, ...oauthConfigOverrides() });
    try {
      await sessions.open(task);
      await sessions.attach(task.id, oauthUser(7, "alice"), new FakeSocket());
      const launched = interactiveCall(runner);
      expect(labels).toHaveBeenCalledTimes(1);
      expect(launched?.env).toMatchObject({ [PROXY_TOKEN_FILE_ENV]: PROXY_TOKEN_CONTAINER_PATH,
        [PROXY_TOKEN_ENV_NAME_ENV]: "ANTHROPIC_AUTH_TOKEN" });
      expect(launched?.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
      expect(launched?.volumeMounts).toEqual(expect.arrayContaining([
        expect.objectContaining({ destination: PROXY_TOKEN_CONTAINER_PATH, readOnly: true }),
      ]));
    } finally {
      await sessions.close(task.id);
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("under the rollout an AX Session calls back on PUBLIC_BASE_URL behind the AX egress proxy, a Docker one on the deployment's address (2.9 R5)", async () => {
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "http://server:8787");
    stubCopilotBearer();
    try {
      const store = await seedCopilotWorld();
      const tokens = createProxyTaskTokenService(store);
      const config = baseConfig({ runnerBackend: "docker", axProjects: [String(PROJECT_ID)], providerProxyLegacyToken: false,
        ...oauthConfigOverrides(), ax: { httpProxy: "http://proxy:3128" } as AppConfig["ax"] });
      let launch: InteractiveSessionLaunch | undefined;
      const adapter: InteractiveSessionRuntime = { start: async input => {
        launch = await input.resolveLaunch();
        return { process: new FakeInteractiveProcess(), redactor: createSecretRedactor(Object.values(launch.env)) };
      } };
      const runner = interactiveRunner();
      const sessions = new SessionManager(store, config, runner, undefined, undefined,
        createCredentialScopeGateRunner(gateDeps(store)), createCopilotCredentialDelivery({ tokens, config }), adapter);
      // A task routed to AX at its claim (2.9 R2b): its Session runs on AX and calls back where the task's run did.
      const axInput = sessionTaskInput();
      const axTask = await store.createTask({ ...axInput, workspacePath: undefined, payload: { ...axInput.payload, runnerRoute: "ax" } });
      await sessions.open(axTask);
      await sessions.attach(axTask.id, oauthUser(7, "alice"), new FakeSocket());
      expect(runner.startInteractive).not.toHaveBeenCalled();
      expect(launch?.actualProvider).toBe("copilot");
      expect(launch!.env.ANTHROPIC_BASE_URL).toBe("https://ci-agent.example/proxy/copilot");
      // The AX egress proxy, as for the rollout's AX tasks (runner-options.ts axProxyEnv); the console host bypasses it.
      expect(launch!.env).toMatchObject({ HTTP_PROXY: "http://proxy:3128", NO_PROXY: expect.stringContaining("ci-agent.example") });
      await sessions.close(axTask.id);
      // A Docker task's Session on the same process keeps the deployment's (Compose-internal) address.
      const dockerTask = await store.createTask(sessionTaskInput());
      await sessions.open(dockerTask);
      await sessions.attach(dockerTask.id, oauthUser(7, "alice"), new FakeSocket());
      expect(interactiveCall(runner)?.env.ANTHROPIC_BASE_URL).toBe("http://server:8787/proxy/copilot");
      expect(interactiveCall(runner)?.env).not.toHaveProperty("HTTP_PROXY");
      await sessions.close(dockerTask.id);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it.each(["before", "after"] as const)("AX attempt that loses the runtime claim revokes only its own Session token (winner issued %s)", async order => {
    stubCopilotBearer();
    const store = await seedCopilotWorld();
    const task = await store.createTask({ ...sessionTaskInput(), workspacePath: undefined });
    const tokens = createProxyTaskTokenService(store);
    const user = oauthUser(7, "alice");
    // The other replica's live startup, issued exactly as SessionManager issues it.
    let winner: Awaited<ReturnType<ProxyTaskTokenService["issue"]>> | undefined;
    const issueWinner = async () => {
      const session = (await store.getSession(task.id))!;
      winner = await tokens.issue({ taskId: task.id, credentialId: CREDENTIAL_ID, rotate: false,
        session: { id: session.id, gitlabUserId: user.id, accessTokenExpiresAt: user.accessTokenExpiresAt } });
    };
    let launch: InteractiveSessionLaunch | undefined;
    const adapter: InteractiveSessionRuntime = { start: async input => {
      if (order === "before") await issueWinner();
      launch = await input.resolveLaunch();
      if (order === "after") await issueWinner();
      throw new Error("AX Session preparation is owned by another worker");
    } };
    const config = baseConfig({ runnerBackend: "ax", providerProxyLegacyToken: false, ...oauthConfigOverrides() });
    const sessions = new SessionManager(store, config, interactiveRunner(), undefined, undefined,
      createCredentialScopeGateRunner(gateDeps(store)), createCopilotCredentialDelivery({ tokens, config }), adapter);
    await sessions.open(task);
    await expect(sessions.attach(task.id, user, new FakeSocket())).rejects.toThrow("owned by another worker");
    expect(launch?.proxyTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(launch!.proxyTokenHash).not.toBe(winner!.tokenHash);
    expect((await store.getProxyTaskToken(launch!.proxyTokenHash!))?.revokedAt).toBeDefined();
    expect(await tokens.resolve(winner!.token)).toEqual({ taskId: task.id, credentialId: CREDENTIAL_ID, sessionId: (await store.getSession(task.id))!.id });
    expect((await store.getSession(task.id))?.status).toBe("OPEN");
    vi.unstubAllGlobals();
  });

  it("enforce + copilot：注入的是本次签发的任务级令牌，不是部署级静态令牌", async () => {
    stubCopilotBearer();
    const store = await seedCopilotWorld();
    const task = await store.createTask(sessionTaskInput());
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    const runner = interactiveRunner();

    await sessionsFor(store, runner, tokens).open(task);

    expect(issue).toHaveBeenCalledWith(expect.objectContaining({
      taskId: task.id,
      credentialId: CREDENTIAL_ID,
    }));
    const injected = interactiveCall(runner)!.env.ANTHROPIC_AUTH_TOKEN;
    expect(injected).toMatch(new RegExp(`^${PROXY_TASK_TOKEN_PREFIX}`));
    expect(injected).not.toBe(STATIC_TOKEN);
    // 注入的那一条确实解析回本次会话的凭证——评审说的「归属与实际调用方一致」。
    expect(await tokens.resolve(injected)).toEqual({ taskId: task.id, credentialId: CREDENTIAL_ID });

    vi.unstubAllGlobals();
  });

  it("会话关闭后令牌不再可解析", async () => {
    stubCopilotBearer();
    const store = await seedCopilotWorld();
    const task = await store.createTask(sessionTaskInput());
    const tokens = createProxyTaskTokenService(store);
    const runner = interactiveRunner();
    const sessions = sessionsFor(store, runner, tokens);

    await sessions.open(task);
    const injected = interactiveCall(runner)!.env.ANTHROPIC_AUTH_TOKEN!;
    expect(await tokens.resolve(injected)).toBeDefined();

    await sessions.close(task.id);

    expect(await tokens.resolve(injected)).toBeUndefined();

    vi.unstubAllGlobals();
  });

  it("runs a bound Worker task and signed-in session through the scoped proxy with legacy auth off", async () => {
    const providerAuthDir = await mkdtemp(path.join(tmpdir(), "scoped-copilot-"));
    const app = Fastify();
    const queue = createTaskQueue(undefined);
    const store = await seedCopilotWorld();
    const config = baseConfig({
      ...oauthConfigOverrides(),
      runnerBackend: "docker",
      providerAuthDir,
      providerProxyToken: undefined,
      providerProxyLegacyToken: loadConfig({ PROVIDER_PROXY_LEGACY_TOKEN: "off" }).providerProxyLegacyToken,
    });
    const encryptionKey = parseEncryptionKey(config.gitlabUserTokenEncryptionKey)!;
    const modelUpstream = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      if (url === "https://api.github.com/copilot_internal/v2/token") {
        expect(authorization).toBe("token synthetic-scoped-login");
        return Response.json({ token: "synthetic-scoped-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
      }
      expect(authorization).toBe("Bearer synthetic-scoped-bearer");
      if (url === `${COPILOT_API_BASE}/models`) {
        const codex = copilotModelsForAgent("codex").map(id => ({ id, supported_endpoints: ["/v1/responses"] }));
        const claude = copilotModelsForAgent("claude").map(id => ({ id }));
        return Response.json({ data: [...codex, ...claude] });
      }
      expect([`${COPILOT_API_BASE}/v1/responses`, `${COPILOT_API_BASE}/v1/messages`]).toContain(url);
      return Response.json({ reply: "synthetic-scoped-response" });
    });
    const copilotAuth = new CopilotAuthManager({ dir: providerAuthDir, store, encryptionKey, fetcher: modelUpstream });
    const probe = vi.spyOn(copilotAuth, "getBearerForCredential");
    const gates = workerCredentialHooks({ ...gateDeps(store), copilotRoute: createCopilotRouteProbe(copilotAuth) });
    const tokens = createProxyTaskTokenService(store);
    const credentialDelivery = createCopilotCredentialDelivery({ tokens, config });
    const requestCopilot = (endpoint: "responses" | "messages", token: string) => app.inject({
      method: "POST", url: `/proxy/copilot/v1/${endpoint}`, headers: { authorization: `Bearer ${token}` }, payload: {},
    });
    const sessionRunner = interactiveRunner();
    const sessions = new SessionManager(store, config, sessionRunner, undefined,
      gates.resolveCredentialAttribution, gates.credentialScopeGate, credentialDelivery);
    const executePrompt = vi.fn(async ({ env }: ExecutePromptOptions) => {
      const response = await requestCopilot("responses", env!.OPENAI_API_KEY!);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ reply: "synthetic-scoped-response" });
      return 0;
    });
    const worker = createWorkerForQueue({
      config, store, queue, credentialDelivery, ...gates,
      runner: Object.assign(sessionRunner, { executePrompt, checkAuth: vi.fn(async () => 0) }),
    });
    const sessionInput = sessionTaskInput();
    const taskInput = {
      trigger: "SESSION_ASK" as const,
      agent: "codex" as const,
      project: sessionInput.project,
      triggerActor: sessionInput.triggerActor,
      payload: sessionInput.payload,
      command: { kind: "ask" as const, message: "status?" },
    };
    const task = await store.createTask(taskInput);
    const session = await store.createTask(sessionInput);
    const unboundProject = { id: 456, pathWithNamespace: "unbound/project" };
    const unboundTask = await store.createTask({ ...taskInput, project: unboundProject });
    const unboundSession = await store.createTask({ ...sessionTaskInput(), project: unboundProject });

    vi.stubGlobal("fetch", modelUpstream);
    try {
      await writeFile(path.join(providerAuthDir, "proxy-token"), STATIC_TOKEN);
      await store.updateCredential(CREDENTIAL_ID, { encryptedMaterial: Buffer.from(encrypt("synthetic-scoped-login", encryptionKey)) });
      await createProviderAssembly({
        fastify: app, config, store, credentialDelivery, injectedCopilotAuth: copilotAuth,
        modelUpstream: { fetch: modelUpstream, redactionSecrets: [] },
      });
      expect(config.providerProxyToken).toBeUndefined();
      expect((await requestCopilot("responses", STATIC_TOKEN)).statusCode).toBe(401);
      expect(modelUpstream).not.toHaveBeenCalled();

      await worker.processTask(task.id);
      expect(executePrompt).toHaveBeenCalledOnce();
      expect((await store.getTask(task.id))?.status).toBe("COMPLETED");

      await sessions.open(session);
      const socket = new FakeSocket();
      await sessions.attach(session.id, oauthUser(7, "alice"), socket as never);
      expect(socket.close).not.toHaveBeenCalled();
      const injected = interactiveCall(sessionRunner)!.env.ANTHROPIC_AUTH_TOKEN!;
      expect(await tokens.resolve(injected)).toEqual({ taskId: session.id, credentialId: CREDENTIAL_ID });
      const response = await requestCopilot("messages", injected);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ reply: "synthetic-scoped-response" });
      expect(probe.mock.calls.filter(([, options]) => options?.untracked)).toEqual([
        [CREDENTIAL_ID, { untracked: true }], [CREDENTIAL_ID, { untracked: true }],
      ]);

      const callsBeforeDenial = modelUpstream.mock.calls.length;
      await worker.processTask(unboundTask.id);
      expect((await store.getTask(unboundTask.id))?.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
      expect(executePrompt).toHaveBeenCalledOnce();
      await sessions.open(unboundSession);
      const deniedSocket = new FakeSocket();
      await sessions.attach(unboundSession.id, oauthUser(7, "alice"), deniedSocket as never);
      expect(deniedSocket.close).toHaveBeenCalledWith(4409, expect.any(String));
      expect(sessionRunner.startInteractive).toHaveBeenCalledOnce();
      expect(modelUpstream).toHaveBeenCalledTimes(callsBeforeDenial);
    } finally {
      vi.unstubAllGlobals();
      await sessions.close(session.id);
      await sessions.close(unboundSession.id);
      await queue.close();
      await app.close();
      await rm(providerAuthDir, { recursive: true, force: true });
    }
  });

  it("refuses to start a bound Copilot session without a token issuer", async () => {
    stubCopilotBearer();
    const store = await seedCopilotWorld();
    const task = await store.createTask(sessionTaskInput());
    const runner = interactiveRunner();

    await expect(sessionsFor(store, runner, undefined).open(task)).rejects.toThrow("Copilot 代理令牌签发失败");

    expect(runner.startInteractive).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  // OAuth 部署里 open() 只发链接，真正起容器的是 attach → startOAuthProcess，
  // 那是生产主流量的那条路径。
  it("OAuth WebTTY：attach 起的容器拿到的是任务级令牌，close 后失效", async () => {
    stubCopilotBearer();
    const store = await seedCopilotWorld();
    const task = await store.createTask(sessionTaskInput());
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    const runner = interactiveRunner();
    const sessions = sessionsFor(store, runner, tokens, oauthConfigOverrides());

    await sessions.open(task);
    expect(runner.startInteractive).not.toHaveBeenCalled();
    await sessions.attach(task.id, oauthUser(7, "alice"), new FakeSocket() as never);

    expect(issue).toHaveBeenCalledWith(expect.objectContaining({
      taskId: task.id,
      credentialId: CREDENTIAL_ID,
    }));
    const injected = interactiveCall(runner)!.env.ANTHROPIC_AUTH_TOKEN!;
    expect(injected).toMatch(new RegExp(`^${PROXY_TASK_TOKEN_PREFIX}`));
    expect(injected).not.toBe(STATIC_TOKEN);
    // Docker opens a dedicated SESSION_OPEN task. Its token is scoped to that task.
    expect(await tokens.resolve(injected)).toEqual({ taskId: task.id, credentialId: CREDENTIAL_ID });

    await sessions.close(task.id);
    expect(await tokens.resolve(injected)).toBeUndefined();

    vi.unstubAllGlobals();
  });

  it("实时终端输出与 scrollback 同口径脱敏：socket 收不到令牌明文", async () => {
    stubCopilotBearer();
    const store = await seedCopilotWorld();
    const task = await store.createTask(sessionTaskInput());
    const tokens = createProxyTaskTokenService(store);
    const runner = interactiveRunner();
    const sessions = sessionsFor(store, runner, tokens, oauthConfigOverrides());

    await sessions.open(task);
    const socket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(7, "alice"), socket as never);
    const injected = interactiveCall(runner)!.env.ANTHROPIC_AUTH_TOKEN!;
    const process = (runner.startInteractive as ReturnType<typeof vi.fn>).mock.results[0]!
      .value as FakeInteractiveProcess;

    process.emit("data", `ANTHROPIC_AUTH_TOKEN=${injected}\n`);

    expect(socket.sent.join("")).not.toContain(injected);
    await sessions.close(task.id);

    vi.unstubAllGlobals();
  });

  it.each(["docker", "ax"] as const)("closes a bound %s Copilot WebTTY when token issuance fails", async runnerBackend => {
    stubCopilotBearer();
    const store = await seedCopilotWorld();
    const task = await store.createTask(sessionTaskInput());
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue").mockRejectedValue(new Error("db jitter"));
    const runner = interactiveRunner();
    const config = baseConfig({ runnerBackend, ...oauthConfigOverrides() });
    const adapter: InteractiveSessionRuntime | undefined = runnerBackend === "ax" ? {
      start: async input => {
        await input.resolveLaunch();
        throw new Error("Expected AX Copilot token issuance to fail before launch");
      },
    } : undefined;
    const sessions = new SessionManager(store, config, runner, undefined, undefined,
      createCredentialScopeGateRunner(gateDeps(store)), createCopilotCredentialDelivery({ tokens, config }), adapter);
    try {
      await sessions.open(task);
      const socket = new FakeSocket();
      await sessions.attach(task.id, oauthUser(7, "alice"), socket);

      expect(issue).toHaveBeenCalledOnce();
      expect(socket.close).toHaveBeenCalledWith(4409, "copilot_token_issue_failed");
      expect(runner.startInteractive).not.toHaveBeenCalled();
      expect((await store.getSession(task.id))?.status).toBe("CLOSED");
      expect((await store.getLogs(task.id)).map(log => log.message).join("\n"))
        .toContain("会话的每任务 Copilot 代理令牌签发失败，本次会话不启动：db jitter");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
