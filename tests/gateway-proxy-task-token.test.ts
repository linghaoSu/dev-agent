import Fastify from "fastify";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createServerApp } from "../apps/server/src/app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import {
  createCopilotCredentialDelivery,
  createCredentialDeliveryRegistry,
  createCustomCredentialDelivery,
} from "../apps/server/src/credential-delivery.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { registerGatewayProxy } from "../apps/server/src/http/gateway-proxy.ts";
import {
  CopilotAuthManager,
  CopilotCredentialMethodMismatchError,
  CopilotCredentialUnusableError,
} from "../apps/server/src/provider-auth.ts";
import { createProxyTaskTokenService, PROXY_TASK_TOKEN_PREFIX, PROXY_TASK_TOKEN_TTL_MS } from "../apps/server/src/proxy-task-token.ts";
import { hashToken, type SessionManager } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

/**
 * phase 2 2.8 N8: the custom gateway route (`/proxy/gateway/:credentialId/v1/messages`) requires a bound per-task token;
 * the Copilot route refuses a custom gateway credential's token.
 *
 * Synthetic placeholders only: no value in this file is a real secret.
 */
const KEY = Buffer.alloc(32, 5);
const REAL_KEY = "synthetic-upstream-gateway-key";
const REFUSED = { error: "Invalid gateway credential" };

let closeApp: (() => Promise<void>) | undefined;
let workDir: string | undefined;

afterEach(async () => {
  await closeApp?.();
  closeApp = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (workDir) await rm(workDir, { recursive: true, force: true });
  workDir = undefined;
});

function customCredential(store: InMemoryStore, method: "openai_chat_as_anthropic" | "anthropic_messages" | "openai_chat", label: string) {
  return store.createCredential({
    method,
    label,
    ownerGitlabUserId: 1,
    ownerUsername: "alice",
    encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://upstream.example/v1", apiKey: REAL_KEY }, KEY),
  });
}

function copilotCredential(store: InMemoryStore) {
  return store.createCredential({
    method: "copilot",
    label: "Copilot",
    ownerGitlabUserId: 1,
    ownerUsername: "alice",
    encryptedMaterial: Buffer.from("synthetic-copilot-material", "utf8"),
  } as never);
}

/** The route under test with the real token service over an in-memory store: resolve runs for real. */
async function gatewayRoute(options: { taskTokens?: "real" | "failing" | "absent" } = {}) {
  const store = new InMemoryStore();
  const bridged = await customCredential(store, "openai_chat_as_anthropic", "Bridged");
  const otherBridged = await customCredential(store, "openai_chat_as_anthropic", "Other bridged");
  const copilot = await copilotCredential(store);
  const tokens = createProxyTaskTokenService(store);
  const upstream = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
    id: "chatcmpl-1",
    model: "gpt-4o",
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  }), { status: 200 }));
  const logLines: string[] = [];
  const app = Fastify({ logger: { level: "warn", stream: { write: (line: string) => { logLines.push(line); } } } });
  const mode = options.taskTokens ?? "real";
  await registerGatewayProxy(app, {
    store,
    encryptionKey: KEY,
    fetcher: upstream as unknown as typeof fetch,
    ...(mode === "real" ? { taskTokens: tokens } : {}),
    ...(mode === "failing" ? { taskTokens: { resolve: async () => { throw new Error("synthetic lookup failure"); } } } : {}),
  });
  await app.ready();
  closeApp = async () => { await app.close(); };
  const post = (presented?: string) => app.inject({
    method: "POST",
    url: `/proxy/gateway/${bridged.id}/v1/messages`,
    ...(presented !== undefined ? { headers: { "x-api-key": presented } } : {}),
    payload: { model: "gpt-4o", max_tokens: 10, messages: [{ role: "user", content: "hello" }] },
  });
  return { store, tokens, upstream, logLines, post, bridged, otherBridged, copilot };
}

describe("gateway route rejects upstream keys (N8)", () => {
  it("refuses the exact credential key without calling upstream", async () => {
    const { store, post, upstream } = await gatewayRoute();
    const getCredential = vi.spyOn(store, "getCredential");
    const response = await post(REAL_KEY);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(getCredential).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("gateway route: per-task tokens", () => {
  it("accepts a live token bound to the route's credential and forwards with the real key, never the token", async () => {
    const { post, upstream, tokens, bridged } = await gatewayRoute();
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: bridged.id });

    const response = await post(token);

    expect(response.statusCode).toBe(200);
    expect(upstream).toHaveBeenCalledOnce();
    const sent = upstream.mock.calls[0]![1]!;
    expect((sent.headers as Record<string, string>).authorization).toBe(`Bearer ${REAL_KEY}`);
    expect(JSON.stringify(sent)).not.toContain(token);
  });

  it("accepts a live session token and refuses it after the session closes", async () => {
    const { store, post, upstream, tokens, bridged } = await gatewayRoute();
    const taskId = "session-task";
    const session = await store.createSession(taskId, "codex", undefined, new Date(Date.now() + 120_000).toISOString());
    await store.bindSessionUser(taskId, 7, "alice");
    const { token } = await tokens.issue({
      taskId,
      credentialId: bridged.id,
      session: { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() },
    });

    expect((await post(token)).statusCode).toBe(200);
    await store.closeSession(taskId);
    const response = await post(token);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("refuses a live token bound to another custom gateway credential", async () => {
    const { post, upstream, tokens, otherBridged } = await gatewayRoute();
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: otherBridged.id });
    const response = await post(token);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses a Copilot credential's token", async () => {
    const { post, upstream, tokens, copilot } = await gatewayRoute();
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: copilot.id });
    const response = await post(token);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses an expired token", async () => {
    const { post, upstream, tokens, bridged } = await gatewayRoute();
    // Issued a TTL and a minute ago, so its expiresAt is a minute in the past.
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: bridged.id, now: new Date(Date.now() - PROXY_TASK_TOKEN_TTL_MS - 60_000) });
    const response = await post(token);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses a token revoked by its hash", async () => {
    const { post, upstream, tokens, bridged } = await gatewayRoute();
    const issued = await tokens.issue({ taskId: "task-1", credentialId: bridged.id });
    await tokens.revoke({ tokenHash: issued.tokenHash });
    const response = await post(issued.token);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses the token of a finished task: finishing or cancelling a task revokes its tokens by task id", async () => {
    // resolve() itself reads no task status (the same rule as /proxy/copilot): a task stops being usable through
    // revocation, which the worker's finalize (revoke by taskId) and the cancel paths (http/task-enqueue.ts) perform.
    const { post, upstream, tokens, bridged } = await gatewayRoute();
    const { token } = await tokens.issue({ taskId: "task-finished", credentialId: bridged.id });
    await tokens.revoke({ taskId: "task-finished" });
    const response = await post(token);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("answers a failed token lookup with the same 401, logging neither the presented value nor the key", async () => {
    const { post, upstream, logLines } = await gatewayRoute({ taskTokens: "failing" });
    const presented = `${PROXY_TASK_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const response = await post(presented);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
    const logged = logLines.join("\n");
    expect(logged).toContain("gateway task token lookup failed");
    expect(logged).not.toContain(presented);
    expect(logged).not.toContain(REAL_KEY);
  });

  it("without the token check wired, a live token is refused exactly as before", async () => {
    const { post, upstream, tokens, bridged } = await gatewayRoute({ taskTokens: "absent" });
    const { token } = await tokens.issue({ taskId: "task-1", credentialId: bridged.id });
    const response = await post(token);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(REFUSED);
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("getBearerForCredential on a non-Copilot credential", () => {
  it("throws the mismatch subclass with the unusable error's own message, status and name, so other callers see no change", async () => {
    const store = new InMemoryStore();
    const custom = await customCredential(store, "anthropic_messages", "Direct");
    const manager = new CopilotAuthManager({ dir: path.join(tmpdir(), "unused-provider-dir"), store: store as never, encryptionKey: KEY });

    const error = await manager.getBearerForCredential(custom.id).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(CopilotCredentialMethodMismatchError);
    expect(error).toBeInstanceOf(CopilotCredentialUnusableError);
    expect((error as CopilotCredentialUnusableError).message).toBe("凭证不存在或不是 Copilot 凭证");
    expect((error as CopilotCredentialUnusableError).statusCode).toBe(503);
    expect((error as Error).name).toBe("CopilotCredentialUnusableError");

    // A missing credential keeps the plain unusable error (still audited by /proxy/copilot, as before).
    const missing = await manager.getBearerForCredential("no-such-credential").then(() => undefined, (caught: unknown) => caught);
    expect(missing).toBeInstanceOf(CopilotCredentialUnusableError);
    expect(missing).not.toBeInstanceOf(CopilotCredentialMethodMismatchError);
  });
});

describe("the custom gateway delivery", () => {
  it("issues and resolves through the shared token service, delivers by env only, and registers beside Copilot", async () => {
    const store = new InMemoryStore();
    const tokens = createProxyTaskTokenService(store);
    const config = { credentialsRoot: "/unused", credentialsRootHost: "/unused" } as Pick<AppConfig, "credentialsRoot" | "credentialsRootHost">;
    const custom = createCustomCredentialDelivery({ tokens, config });
    expect(custom.method).toBe("custom");
    const { token } = await custom.issue({ taskId: "task-1", credentialId: "cred-gateway" });
    expect(await custom.resolve(token)).toEqual({ credentialId: "cred-gateway", taskId: "task-1" });
    // File delivery is Copilot-only (proxyTokenDeliveryFor), so a custom token always goes by env.
    expect(custom.deliveryFor({ capability: "file", tokenAvailable: true })).toBe("env");

    const registry = createCredentialDeliveryRegistry([createCopilotCredentialDelivery({ tokens, config }), custom]);
    expect(registry.forMethod("custom")).toBe(custom);
  });
});

/**
 * Production wiring: createServerApp builds the token service from `store` and hands the same credential delivery to
 * both routes (http/provider-assembly.ts). Token rows are written straight into the store, so the real resolve decides.
 */
describe("through createServerApp", () => {
  async function serverApp() {
    workDir = await mkdtemp(path.join(tmpdir(), "gateway-task-token-"));
    const fetchStub = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchStub);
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
      providerAuthDir: path.join(workDir, "providers"),
      codexHome: path.join(workDir, "codex-home"),
      claudeConfigDir: path.join(workDir, "claude"),
      providerProxyToken: `ci-agent-proxy-${randomBytes(24).toString("base64url")}`,
      gitlabOAuthClientId: "client-id",
      gitlabOAuthClientSecret: "client-secret",
      gitlabUserTokenEncryptionKey: KEY.toString("base64"),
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
      launchGate: {
        preflight: async () => ({ admit: true, payload: {} }),
        resolvePreferredAgent: async () => undefined,
      } satisfies TaskLaunchGate,
    });
    closeApp = async () => { await app.close(); };
    return { app, store, fetchStub };
  }

  async function storeToken(store: InMemoryStore, credentialId: string): Promise<string> {
    const plaintext = `${PROXY_TASK_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
    await store.createProxyTaskToken({
      tokenHash: hashToken(plaintext),
      taskId: "task-1",
      credentialId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    return plaintext;
  }

  it("the gateway route lets a stored token for its credential past authentication, and refuses another", async () => {
    const { app, store, fetchStub } = await serverApp();
    // A custom credential /v1/messages does not serve (an OpenAI chat one; anthropic_messages is passed through since
    // D-70): once authenticated the route answers its own 400 before any upstream call, which shows the token got past
    // the 401 without touching the network.
    const direct = await customCredential(store, "openai_chat", "Direct");
    const other = await customCredential(store, "openai_chat", "Other");
    const own = await storeToken(store, direct.id);
    const foreign = await storeToken(store, other.id);
    const post = (presented: string) => app.inject({
      method: "POST",
      url: `/proxy/gateway/${direct.id}/v1/messages`,
      headers: { "x-api-key": presented },
      payload: { model: "m", max_tokens: 1, messages: [] },
    });

    const accepted = await post(own);
    expect(accepted.statusCode).toBe(400);
    expect(accepted.json()).toEqual({ error: "此凭证不是 Claude 兼容网关" });

    const refused = await post(foreign);
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual(REFUSED);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("the Copilot route refuses a custom gateway credential's token with its own 401, no audit row and no upstream call", async () => {
    const { app, store, fetchStub } = await serverApp();
    const direct = await customCredential(store, "anthropic_messages", "Direct");
    const token = await storeToken(store, direct.id);
    const audit = vi.spyOn(store, "createAuditEvent");

    const response = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: `Bearer ${token}` },
      payload: { model: "claude-sonnet-4.5" },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "Invalid provider proxy token" });
    expect(audit).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

/**
 * Until N7 moves issuance onto the registry, nothing in the server builds the custom gateway delivery: no issuer can
 * hand out a custom gateway token, so the gateway's token branch matches nothing in production. Syntax tree, not text.
 */
/**
 * phase2 2.8 N7a / N7b: the custom gateway delivery is built once, in index.ts's delivery registry, which the sessions
 * (N7a) and the Worker's business tasks (N7b) both issue through; nothing else constructs one.
 */
describe("the custom gateway delivery's production caller is index.ts's registry (N7a, N7b)", () => {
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

  it("is referenced only where it is defined and in index.ts", async () => {
    const referencing: string[] = [];
    for (const file of await sourceFiles(SRC_ROOT)) {
      const text = await readFile(file, "utf8");
      if (!text.includes("createCustomCredentialDelivery")) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      let used = false;
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === "createCustomCredentialDelivery" && !ts.isFunctionDeclaration(node.parent)) used = true;
        ts.forEachChild(node, visit);
      };
      visit(source);
      if (used) referencing.push(path.relative(SRC_ROOT, file));
    }
    expect(referencing).toEqual(["index.ts"]);
  });

  it("reaches the Worker through the registry index.ts hands it, never by constructing its own", async () => {
    const worker = await readFile(path.join(SRC_ROOT, "worker.ts"), "utf8");
    expect(worker).toMatch(/credentialDeliveries/);
    expect(worker).not.toMatch(/createCustomCredentialDelivery|createCredentialDeliveryRegistry/);
  });
});
