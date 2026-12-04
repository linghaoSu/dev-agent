import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createServerApp } from "../apps/server/src/app.ts";
import { PROXY_TASK_TOKEN_PREFIX } from "../apps/server/src/proxy-task-token.ts";
import { hashToken } from "../apps/server/src/session.ts";
import { encrypt } from "../apps/server/src/token-cipher.ts";
import { InMemoryStore, type AgentCredentialRecord } from "../apps/server/src/store.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { SessionManager } from "../apps/server/src/session.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { TaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

/**
 * 分工（#82 P3-6）：`tests/provider-proxy-task-token.test.ts` 测 `registerProviderProxy`
 * 路由内部的分支；本文件测**经 `createServerApp` 真实装配**后，
 * 代理鉴权分支与令牌生命周期在 HTTP 层的可见后果。
 *
 * 因此 harness 刻意**不注入** `proxyTaskTokens`，走 `app.ts` 按 `store` 构建的默认
 * 令牌服务；注入的话用例只会自证。令牌行一律由测试
 * 直接写库（`store.createProxyTaskToken`），轮换/作废用 `store.revokeProxyTaskTokens`。
 */

const KEY = Buffer.alloc(32, 7);

let workDir: string;
let closeApp: (() => Promise<void>) | undefined;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "proxy-auth-modes-"));
});

afterEach(async () => {
  await closeApp?.();
  closeApp = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(workDir, { recursive: true, force: true });
});

function providerDir(): string {
  return path.join(workDir, "providers");
}

/** 明文一律现造：文件内不得出现可猜测的任务令牌常量。 */
function mintPlaintext(): string {
  return `${PROXY_TASK_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
}

interface FetchCall {
  url: string;
  authorization: string | null;
}

interface Harness {
  app: Awaited<ReturnType<typeof createServerApp>>;
  store: InMemoryStore;
  staticToken: string;
  /** GitHub token→bearer 交换，按 URL 分流；断言「无上游请求」只能看 upstream。 */
  exchangeCalls: FetchCall[];
  upstreamCalls: FetchCall[];
}

/**
 * `createServerApp` 不透传 `fetcher`，唯一的拦截点是全局 fetch。它同时拦下
 * bearer 交换、模型目录与上游转发，必须按 URL 分流计数，否则会把一次交换误判成
 * 一次转发，写出假绿。
 */
async function createHarness(
  options: { oauth?: boolean } = {},
): Promise<Harness> {
  const oauth = options.oauth ?? true;
  const exchangeCalls: FetchCall[] = [];
  const upstreamCalls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const authorization = new Headers(init.headers as HeadersInit | undefined).get("authorization");
    if (url.endsWith("/copilot_internal/v2/token")) {
      exchangeCalls.push({ url, authorization });
      return Response.json({
        token: `cop-${(authorization ?? "").replace("token ", "")}`,
        expires_at: Math.floor(Date.now() / 1000) + 1800,
      });
    }
    if (url.endsWith("/models")) return Response.json({ data: [] });
    upstreamCalls.push({ url, authorization });
    return new Response(null, { status: 200 });
  }));

  const staticToken = `ci-agent-proxy-${randomBytes(24).toString("base64url")}`;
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
    providerAuthDir: providerDir(),
    codexHome: path.join(workDir, "codex-home"),
    claudeConfigDir: path.join(workDir, "claude"),
    // 静态令牌显式给定（而不是让 app.ts 去 providerAuthDir 生成），用例才能
    // 确定地断言它。legacy 过渡通道，退役归属 P4-3。
    providerProxyToken: staticToken,
    // 没有这把 key，app.ts 的 parseEncryptionKey 产出 undefined，
    // getBearerForCredential 走不到解密；GitLabUserAuth 又要求这三项要么全空
    // 要么全给，所以 OAuth 那两项必须一起配上。
    gitlabOAuthClientId: "client-id",
    gitlabOAuthClientSecret: "client-secret",
    gitlabUserTokenEncryptionKey: KEY.toString("base64"),
    // OAuth 关掉时整个控制台按「无 OAuth 部署」开放，requireAgentAuthManager 放行；
    // 断言 410 的用例需要走到路由体内，而不是停在 403。三项要么全给要么全空，
    // 给一半 GitLabUserAuth 直接抛「configuration is incomplete」。
    ...(oauth
      ? {}
      : { gitlabOAuthClientId: undefined, gitlabOAuthClientSecret: undefined, gitlabUserTokenEncryptionKey: undefined }),
  };
  const queue: TaskQueueAdapter = {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const store = new InMemoryStore();
  const app = await createServerApp({
    config,
    store,
    queue,
    runner: {} as DockerAgentRunner,
    sessions: { setAuthorizationValidator: vi.fn() } as unknown as SessionManager,
    // createServerApp 在任何模式下都要求 launchGate；本文件不测准入，恒放行。
    launchGate: {
      preflight: async () => ({ admit: true, payload: {} }),
      resolvePreferredAgent: async () => undefined,
    } satisfies TaskLaunchGate,
  });
  closeApp = async () => {
    await app.close();
  };
  return { app, store, staticToken, exchangeCalls, upstreamCalls };
}

/** 静态分支走无参 `getBearer()`，它只认部署级凭证文件。 */
async function connectDeploymentCopilot(): Promise<void> {
  await mkdir(providerDir(), { recursive: true });
  await writeFile(
    path.join(providerDir(), "github-copilot.json"),
    JSON.stringify({ githubToken: "gh-deployment", login: "octocat", connectedAt: new Date().toISOString() }),
    "utf8",
  );
}

async function seedCredential(store: InMemoryStore, githubToken: string, label: string): Promise<AgentCredentialRecord> {
  return store.createCredential({
    method: "copilot",
    label,
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    encryptedMaterial: Buffer.from(encrypt(githubToken, KEY), "utf8"),
  } as never);
}

/** 直接写一行可用令牌，返回明文。绕开 issue()，被测对象才是 app.ts 的默认装配。 */
async function storeToken(
  store: InMemoryStore,
  input: { taskId: string; credentialId: string },
): Promise<string> {
  const plaintext = mintPlaintext();
  await store.createProxyTaskToken({
    tokenHash: hashToken(plaintext),
    taskId: input.taskId,
    credentialId: input.credentialId,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  return plaintext;
}

function post(harness: Harness, headers: Record<string, string>) {
  return harness.app.inject({
    method: "POST",
    url: "/proxy/copilot/v1/messages",
    headers,
    payload: { model: "claude-sonnet-4.5" },
  });
}

describe("proxy auth branches", () => {
  it(
    "accepts a stored task token over Bearer, forwarding that credential's bearer",
    async () => {
      const harness = await createHarness();
      const credential = await seedCredential(harness.store, "gh-enforce", "alice");
      const token = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

      const response = await post(harness, { authorization: `Bearer ${token}` });

      expect(response.statusCode).toBe(200);
      expect(harness.upstreamCalls).toHaveLength(1);
      expect(harness.upstreamCalls[0]?.url).toBe("https://api.githubcopilot.com/v1/messages");
      expect(harness.upstreamCalls[0]?.authorization).toBe("Bearer cop-gh-enforce");
      expect(harness.exchangeCalls.map((call) => call.authorization)).toEqual(["token gh-enforce"]);
    },
  );

  it("accepts the same token over x-api-key under enforce", async () => {
    const harness = await createHarness();
    const credential = await seedCredential(harness.store, "gh-enforce", "alice");
    const token = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

    const response = await post(harness, { "x-api-key": token });

    expect(response.statusCode).toBe(200);
    expect(harness.upstreamCalls[0]?.authorization).toBe("Bearer cop-gh-enforce");
  });

  it(
    "accepts the static proxy token via the no-arg getBearer",
    async () => {
      await connectDeploymentCopilot();
      const harness = await createHarness();
      // 同时存在一条任务令牌绑定的凭证：静态分支绝不能取到它。
      const credential = await seedCredential(harness.store, "gh-per-credential", "alice");
      await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

      const response = await post(harness, { authorization: `Bearer ${harness.staticToken}` });

      expect(response.statusCode).toBe(200);
      expect(harness.upstreamCalls[0]?.authorization).toBe("Bearer cop-gh-deployment");
      expect(harness.exchangeCalls.map((call) => call.authorization)).toEqual(["token gh-deployment"]);
    },
  );
});

describe("rotation and revocation take effect through the proxy", () => {
  it("401s the old plaintext and 200s the new one after a rotation", async () => {
    const harness = await createHarness();
    const credential = await seedCredential(harness.store, "gh-rotate", "alice");
    const oldToken = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

    await harness.store.revokeProxyTaskTokens({ taskId: "task-1" });
    const newToken = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

    const stale = await post(harness, { authorization: `Bearer ${oldToken}` });
    expect(stale.statusCode).toBe(401);
    expect(harness.upstreamCalls).toEqual([]);

    const fresh = await post(harness, { authorization: `Bearer ${newToken}` });
    expect(fresh.statusCode).toBe(200);
    expect(harness.upstreamCalls).toHaveLength(1);
  });

  it("401s with no upstream request after revoking by taskId", async () => {
    const harness = await createHarness();
    const credential = await seedCredential(harness.store, "gh-end", "alice");
    const token = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

    expect((await post(harness, { authorization: `Bearer ${token}` })).statusCode).toBe(200);
    await harness.store.revokeProxyTaskTokens({ taskId: "task-1" });

    expect((await post(harness, { authorization: `Bearer ${token}` })).statusCode).toBe(401);
    // 作废后的那一次没有再打上游：计数停在作废前的那一次。
    expect(harness.upstreamCalls).toHaveLength(1);
  });

  it("revoking by credentialId kills that credential's tokens and leaves another credential's untouched", async () => {
    const harness = await createHarness();
    const revoked = await seedCredential(harness.store, "gh-revoked", "alice");
    const kept = await seedCredential(harness.store, "gh-kept", "bob");
    const revokedToken = await storeToken(harness.store, { taskId: "task-1", credentialId: revoked.id });
    const keptToken = await storeToken(harness.store, { taskId: "task-2", credentialId: kept.id });

    await harness.store.revokeProxyTaskTokens({ credentialId: revoked.id });

    expect((await post(harness, { authorization: `Bearer ${revokedToken}` })).statusCode).toBe(401);
    expect((await post(harness, { authorization: `Bearer ${keptToken}` })).statusCode).toBe(200);
    expect(harness.upstreamCalls).toHaveLength(1);
    expect(harness.upstreamCalls[0]?.authorization).toBe("Bearer cop-gh-kept");
  });
});

describe("header parsing and constant-time comparison boundaries", () => {
  it("401s on a lowercase bearer prefix, an empty Bearer and a whitespace-only Bearer, without throwing", async () => {
    const harness = await createHarness();
    const credential = await seedCredential(harness.store, "gh-edge", "alice");
    const token = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

    for (const authorization of [`bearer ${token}`, "Bearer ", "Bearer    ", "Bearer", token]) {
      const response = await post(harness, { authorization });
      expect(response.statusCode, `authorization=${JSON.stringify(authorization)}`).toBe(401);
      expect(response.json()).toEqual({ error: "Invalid provider proxy token" });
    }
    expect(harness.upstreamCalls).toEqual([]);
  });

  it("401s rather than throwing when the candidate length differs from the static token", async () => {
    const harness = await createHarness();

    // tokensEqual 先比长度再 timingSafeEqual；长度不等时 timingSafeEqual 会抛
    // RangeError，短路没生效的话这里就是 500 而不是 401。
    for (const candidate of ["x", `${harness.staticToken}x`, harness.staticToken.slice(0, -1)]) {
      const response = await post(harness, { authorization: `Bearer ${candidate}` });
      expect(response.statusCode, `candidate length=${candidate.length}`).toBe(401);
    }
  });

  it("still authorizes when authorization is malformed but x-api-key is valid", async () => {
    await connectDeploymentCopilot();
    const harness = await createHarness();

    const response = await post(harness, { authorization: "Bearer", "x-api-key": harness.staticToken });

    expect(response.statusCode).toBe(200);
    expect(harness.upstreamCalls).toHaveLength(1);
  });

  it("matches a token with extra spaces after Bearer", async () => {
    const harness = await createHarness();
    const credential = await seedCredential(harness.store, "gh-spaces", "alice");
    const token = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

    // bearerToken() 对 "Bearer " 之后的内容做 trim，所以多余空格被吞掉而不是 401。
    const response = await post(harness, { authorization: `Bearer   ${token}  ` });

    expect(response.statusCode).toBe(200);
  });
});

// 令牌形状与熵（前缀、两次签发不碰撞）由 tests/proxy-task-token.test.ts 对
// 真实 `issue()` 的断言守；此处令牌是测试自造的，重复断言只会复述 helper 自身。
describe("credential failures on the authorized path", () => {
  it("503s with a credential_denied audit when the bound credential has no material", async () => {
    const harness = await createHarness();
    // 没有密文的凭证行 → CopilotCredentialUnusableError → 503 + credential_denied 审计。
    const credential = await harness.store.createCredential({
      method: "copilot",
      label: "no-material",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
    } as never);
    const token = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

    const response = await post(harness, { authorization: `Bearer ${token}` });

    expect(response.statusCode).toBe(503);
    const audits = await harness.store.listAuditEvents({ taskId: "task-1" });
    expect(audits.map((event) => event.action)).toContain("credential_denied");
    expect(harness.upstreamCalls).toEqual([]);
  });
});

/**
 * #82 P3-4 在本文件的落点：代理链路坏掉时不再回落原生凭证，经 `createServerApp`
 * 的真实装配断言。（全局路由开关 PUT /api/providers/selection/:agent 已在整理期
 * 删除，其 410 / 409 用例随之移除；路由切换的契约见 tests/provider-auth.test.ts。）
 */
describe("P3-4: enforce 下路由开关退役，代理不可用不降级", () => {
  it("不可用的 copilot 凭证得到 credential_denied，而不是改用部署级账号", async () => {
    // 部署级凭证文件存在且可用：降级一旦发生就会以 gh-deployment 打到上游，
    // 断言「零上游请求」正是「不降级」的可观察形式。
    await connectDeploymentCopilot();
    const harness = await createHarness();
    const credential = await harness.store.createCredential({
      method: "copilot",
      label: "no-material",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
    } as never);
    const token = await storeToken(harness.store, { taskId: "task-1", credentialId: credential.id });

    const response = await post(harness, { authorization: `Bearer ${token}` });

    expect(response.statusCode).toBe(503);
    const audits = await harness.store.listAuditEvents({ taskId: "task-1" });
    expect(audits.map((event) => event.action)).toContain("credential_denied");
    expect(harness.upstreamCalls).toEqual([]);
    expect(harness.exchangeCalls).toEqual([]);
  });
});

it.todo("P3-3: a token injected through the tmpfs file still authorizes");
it.todo("P4-3: configInput carries no proxyToken once the static comparison is deleted");
