import { createNativeCodexModelAuthorization } from "../apps/server/src/agents/codex/native-oauth-gateway.ts";
import Fastify from "fastify";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexApiKeyCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { registerCodexApiKeyGateway, registerSubstrateCodexGateway, SUBSTRATE_CODEX_GATEWAY_BASE_PATH } from "../apps/server/src/http/gateway-proxy.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const upstreamKey = "synthetic-codex-api-key";
let close: (() => Promise<void>) | undefined;
let root: string | undefined;

afterEach(async () => {
  await close?.();
  close = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function fixture(reply = () => Response.json({ id: "resp_mock" }), legacy = false) {
  const credentialsRoot = await mkdtemp(path.join(tmpdir(), "codex-api-key-gateway-"));
  root = credentialsRoot;
  const store = new InMemoryStore();
  const delivery = createCodexApiKeyCredentialDelivery({ tokens: createProxyTaskTokenService(store), config: { credentialsRoot } });
  const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => reply());
  const app = Fastify();
  close = () => app.close();
  await registerCodexApiKeyGateway(app, { store, config: { credentialsRoot }, taskTokens: delivery, modelUpstream: { fetch: fetcher } });

  const credential = await store.createCredential({
    agent: "codex", method: "apikey", label: "synthetic key", ownerGitlabUserId: 1, ownerUsername: "alice",
    ...(legacy ? {} : { storageDir: "codex-key" }),
  });
  await writeCredentialMaterial(path.join(credentialsRoot, credential.storageDir ?? credential.id), "codex", "apiKey", upstreamKey);
  const { token } = await delivery.issue({ taskId: "task-1", credentialId: credential.id });
  const payload = '{ "model":"mock-model", "input":"probe" }';
  const post = (presented: string, credentialId = credential.id) => app.inject({
    method: "POST", url: `/proxy/openai/${credentialId}/v1/responses?discard=1`, payload,
    headers: { authorization: `Bearer ${presented}`, "content-type": "application/json", cookie: "do-not-forward" },
  });
  return { store, delivery, credential, token, fetcher, post, payload, credentialsRoot };
}

describe("native Codex API-key gateway draft (N9a)", () => {
  it("reuses an unchanged native OAuth binding for two scoped requests at the original Codex endpoint", async () => {
    root = await mkdtemp(path.join(tmpdir(), "native-codex-oauth-gateway-"));
    const config = { credentialsRoot: root };
    const store = new InMemoryStore();
    const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "legacy fixture",
      ownerGitlabUserId: 1, ownerUsername: "alice" });
    const tokens = createProxyTaskTokenService(store);
    const first = await tokens.issue({ taskId: "synthetic-docker-task", credentialId: credential.id });
    const second = await tokens.issue({ taskId: "synthetic-ax-task", credentialId: credential.id });
    const bearer = `fixture.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 })).toString("base64url")}.signature`;
    await writeCredentialMaterial(path.join(root, credential.id), "codex", "json", JSON.stringify({ auth_mode: "chatgpt",
      tokens: { access_token: bearer, refresh_token: "synthetic-unused-refresh", account_id: "fixture-workspace" } }));
    const upstream = vi.fn<typeof fetch>(async () => new Response("data: complete\n\n", {
      headers: { "content-type": "text/event-stream" },
    }));
    const app = Fastify();
    close = () => app.close();
    await registerCodexApiKeyGateway(app, { store, config, taskTokens: tokens, modelUpstream: { fetch: upstream },
      getNativeCodexOAuth: createNativeCodexModelAuthorization({ store, config, fetcher: upstream }) });
    const payload = { model: "fixture-model", stream: true, store: false, input: [], prompt_cache_key: "fixture-prefix" };
    const post = (token: string) => app.inject({ method: "POST", url: `/proxy/openai/${credential.id}/v1/responses`, payload,
      headers: { authorization: `Bearer ${token}`, "chatgpt-account-id": "do-not-use" } });
    const responses = await Promise.all([post(first.token), post(second.token)]);
    expect(responses.map(response => response.payload)).toEqual(["data: complete\n\n", "data: complete\n\n"]);
    expect(upstream).toHaveBeenCalledTimes(2);
    for (const [url, init] of upstream.mock.calls) {
      expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${bearer}`);
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("fixture-workspace");
      expect(JSON.parse(Buffer.from(init?.body as Uint8Array).toString())).toEqual(payload);
    }
    expect((await post(bearer)).statusCode).toBe(401);
  });

  it.each([
    ["oauth_writer_busy", 503], ["oauth_refresh_timeout", 503], ["oauth_refresh_rejected", 401],
  ] as const)("keeps %s private and returns %i for a bound request", async (reason, status) => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "fixture",
      ownerGitlabUserId: 1, ownerUsername: "alice" });
    const tokens = createProxyTaskTokenService(store);
    const { token } = await tokens.issue({ taskId: "fixture-task", credentialId: credential.id });
    const app = Fastify();
    close = () => app.close();
    const upstream = vi.fn<typeof fetch>();
    await registerCodexApiKeyGateway(app, { store, config: { credentialsRoot: "/unused" }, taskTokens: tokens,
      modelUpstream: { fetch: upstream }, async getNativeCodexOAuth(_row, _scope, denied) { denied(reason); return undefined; } });
    const post = (value: string) => app.inject({ method: "POST", url: `/proxy/openai/${credential.id}/v1/responses`,
      headers: { authorization: `Bearer ${value}` }, payload: {} });
    expect((await post("invalid")).statusCode).toBe(401);
    const result = await post(token);
    expect(result.statusCode).toBe(status);
    expect(result.payload).not.toContain(reason);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("retries one connection timeout with the same request and deadline", async () => {
    const { post, token, fetcher } = await fixture();
    const cause = Object.assign(new Error("private address"), { code: "UND_ERR_CONNECT_TIMEOUT" });
    fetcher.mockRejectedValueOnce(new TypeError("fetch failed", { cause }));
    expect((await post(token)).statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1]?.[1]?.signal).toBe(fetcher.mock.calls[0]?.[1]?.signal);
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(fetcher.mock.calls[0]?.[1]?.body);
  });

  it.each([
    ["UND_ERR_CONNECT_TIMEOUT", 2, "连接超时"],
    ["UND_ERR_SOCKET", 1, "UND_ERR_SOCKET"],
    ["UND_ERR_HEADERS_TIMEOUT", 1, "UND_ERR_HEADERS_TIMEOUT"],
    ["ECONNREFUSED", 1, "ECONNREFUSED"],
  ] as const)(
    "bounds retries for %s without exposing transport details", async (code, attempts, expectedDetail) => {
      const { post, token, fetcher } = await fixture();
      const cause = Object.assign(new Error("private address"), { code });
      fetcher.mockRejectedValue(new TypeError("fetch failed", { cause }));
      const response = await post(token);
      expect(response.statusCode).toBe(502);
      expect(fetcher).toHaveBeenCalledTimes(attempts);
      expect(response.payload).not.toContain("private address");
      expect(response.payload).toContain(expectedDetail);
    });

  it("shares one renewal across simultaneous Docker and Substrate 401s before local JWT expiry", async () => {
    root = await mkdtemp(path.join(tmpdir(), "native-codex-oauth-401-refresh-"));
    const config = { credentialsRoot: root };
    const store = new InMemoryStore();
    const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "refresh fixture",
      ownerGitlabUserId: 1, ownerUsername: "alice" });
    const tokens = createProxyTaskTokenService(store);
    const { token } = await tokens.issue({ taskId: "synthetic-401-task", credentialId: credential.id });
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const staleBearer = `stale.${Buffer.from(JSON.stringify({ exp: futureExp })).toString("base64url")}.sig`;
    const freshBearer = `fresh.${Buffer.from(JSON.stringify({ exp: futureExp + 3600 })).toString("base64url")}.sig`;
    await writeCredentialMaterial(path.join(root, credential.id), "codex", "json", JSON.stringify({ auth_mode: "chatgpt",
      tokens: { access_token: staleBearer, refresh_token: "synthetic-refresh-1", account_id: "fixture-workspace" } }));

    const reservations = new Set<string>();
    const fakeDb = {
      $transaction: async <T>(fn: (tx: { axCredentialReservation: {
        findUnique(args: { where: { key: string } }): Promise<{ key: string } | null>;
        create(args: { data: { key: string } }): Promise<void>;
        delete(args: { where: { key: string } }): Promise<void>;
      } }) => Promise<T>) => fn({
        axCredentialReservation: {
          findUnique: async ({ where }) => reservations.has(where.key) ? { key: where.key } : null,
          create: async ({ data }) => { reservations.add(data.key); },
          delete: async ({ where }) => { reservations.delete(where.key); },
        },
      }),
    };

    let release!: () => void;
    const bothStale = new Promise<void>(resolve => { release = resolve; });
    let staleCalls = 0;
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (url === "https://auth.openai.com/oauth/token") {
        return Response.json({ access_token: freshBearer, refresh_token: "synthetic-refresh-2" });
      }
      const authHeader = new Headers(init?.headers).get("authorization");
      if (authHeader === `Bearer ${staleBearer}`) {
        if (++staleCalls === 2) release();
        await bothStale;
        return Response.json({ error: { message: "Your authentication token has expired. Please try refreshing it." } }, { status: 401 });
      }
      expect(authHeader).toBe(`Bearer ${freshBearer}`);
      return new Response("data: refreshed-ok\n\n", { headers: { "content-type": "text/event-stream" } });
    });

    const app = Fastify();
    close = () => app.close();
    const getAuthorization = createNativeCodexModelAuthorization({
      store, config, db: fakeDb as unknown as Parameters<typeof createNativeCodexModelAuthorization>[0]["db"], fetcher,
    });
    await registerCodexApiKeyGateway(app, {
      store, config, taskTokens: tokens, modelUpstream: { fetch: fetcher }, getNativeCodexOAuth: getAuthorization,
    });
    await registerSubstrateCodexGateway(app, {
      modelUpstream: { fetch: fetcher },
      async authorize(actor) {
        if (actor !== "fixture.actor") return;
        const authorization = await getAuthorization(credential);
        if (authorization) return { model: "fixture-model", authorization, isActive: async () => true };
      },
    });
    const post = (url: string, presented: string) => app.inject({
      method: "POST", url, headers: { authorization: `Bearer ${presented}` },
      payload: { model: "fixture-model", stream: true, input: [] },
    });
    const responses = await Promise.all([
      post(`/proxy/openai/${credential.id}/v1/responses`, token),
      post(`${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`, "fixture.actor"),
    ]);
    for (const response of responses) {
      expect(response.statusCode).toBe(200);
      expect(response.payload).toBe("data: refreshed-ok\n\n");
    }
    expect(reservations.size).toBe(0);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "https://chatgpt.com/backend-api/codex/responses",
      "https://chatgpt.com/backend-api/codex/responses",
      "https://auth.openai.com/oauth/token",
      "https://chatgpt.com/backend-api/codex/responses",
      "https://chatgpt.com/backend-api/codex/responses",
    ]);
  });

  it.each(["docker", "substrate"] as const)("rechecks expiry and cancellation at the %s retry boundary", async backend => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "retry fixture",
      ownerGitlabUserId: 1, ownerUsername: "alice" });
    const tokens = createProxyTaskTokenService(store);
    const taskId = "synthetic-cancel";
    const { token } = await tokens.issue({ taskId, credentialId: credential.id });
    const app = Fastify();
    close = () => app.close();
    let active = true;
    let expiresAt = Date.now() + 60_000;
    const refresh = vi.fn(async () => ({ bearer: "fresh", expiresAt: Date.now() + 60_000 }));
    const current = () => ({ bearer: "stale", get expiresAt() { return expiresAt; }, refreshAfterUnauthorized: refresh });
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ id: "fixture-response" }));
    const modelUpstream = { fetch: upstream };
    if (backend === "docker") {
      await registerCodexApiKeyGateway(app, { store, config: { credentialsRoot: "/unused" }, taskTokens: tokens,
        modelUpstream, getNativeCodexOAuth: async () => current() });
    } else {
      await registerSubstrateCodexGateway(app, { modelUpstream, authorize: async () => ({
        model: "fixture-model", authorization: current(), isActive: async () => active,
      }) });
    }
    const post = () => app.inject({
      method: "POST", url: backend === "docker" ? `/proxy/openai/${credential.id}/v1/responses` : `${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`,
      headers: { authorization: `Bearer ${token}` }, payload: { model: "fixture-model", input: [] },
    });
    upstream.mockImplementationOnce(async () => {
      expiresAt = Date.now() - 1;
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    });
    expect((await post()).statusCode).toBe(200);
    expect(upstream.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual(["Bearer stale", "Bearer fresh"]);
    expect(refresh).toHaveBeenCalledTimes(1);

    expiresAt = Date.now() + 60_000;
    upstream.mockResolvedValueOnce(new Response(null, { status: 401 }));
    refresh.mockImplementationOnce(async () => {
      active = false;
      await tokens.revoke({ taskId });
      return { bearer: "must-not-send", expiresAt };
    });
    expect((await post()).statusCode).toBe(403);
    expect((await post()).statusCode).toBe(backend === "docker" ? 401 : 403);
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it.each(["docker", "substrate", "docker session", "substrate session"])("stops a revoked %s OAuth stream while its HTTP client stays connected", async backend => {
    const app = Fastify();
    const origin = Fastify();
    close = async () => {
      app.server.closeAllConnections();
      origin.server.closeAllConnections();
      await Promise.all([app.close(), origin.close()]);
    };
    const ended: boolean[] = [];
    let requests = 0;
    let sendMore!: () => void;
    origin.post("/responses", (_request, reply) => {
      reply.hijack();
      reply.raw.once("close", () => ended.push(reply.raw.writableFinished));
      reply.raw.writeHead(200, { "content-type": "text/event-stream" });
      if (++requests === 1) reply.raw.end("data: complete\n\n");
      else {
        reply.raw.write("data: first\n\n");
        sendMore = () => reply.raw.write("data: second\n\n");
      }
    });
    const upstream = await origin.listen({ port: 0, host: "127.0.0.1" });
    const modelUpstream = { fetch: (_url: string | URL | Request, init?: RequestInit) => fetch(upstream + "/responses", init) };
    const store = new InMemoryStore();
    const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "stream fixture",
      ownerGitlabUserId: 1, ownerUsername: "alice" });
    const tokens = createProxyTaskTokenService(store);
    const taskId = "synthetic-stream";
    const docker = backend.startsWith("docker");
    const terminal = backend.endsWith("session");
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const session = docker && terminal ? await store.createSession(taskId, "codex", undefined, expiresAt) : undefined;
    if (session) {
      await store.bindSessionUser(taskId, 1, "alice");
      await tokens.issue({ taskId, credentialId: credential.id });
    }
    const { token } = await tokens.issue({ taskId, credentialId: credential.id, ...(session && {
      session: { id: session.id, gitlabUserId: 1, accessTokenExpiresAt: expiresAt },
    }) });
    const resolve = vi.spyOn(tokens, "resolve");
    const isActive = vi.fn(async () => true);
    const authorization = { bearer: "synthetic-upstream" };
    const authorize = vi.fn(async () => authorization);
    if (docker) {
      await registerCodexApiKeyGateway(app, { store, config: { credentialsRoot: "/unused" }, taskTokens: tokens,
        modelUpstream, getNativeCodexOAuth: authorize });
    } else {
      await registerSubstrateCodexGateway(app, { modelUpstream, lane: terminal ? "session" : undefined, authorize: async () => ({
        model: "fixture-model", authorization, isActive,
      }) });
    }
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const url = docker ? `/proxy/openai/${credential.id}/v1/responses`
      : terminal ? "/internal/substrate/session/model/v1/responses" : `${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`;
    const post = () => fetch(base + url, {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture-model", input: [], stream: true }),
    });
    expect(await (await post()).text()).toBe("data: complete\n\n");
    const response = await post();
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: first\n\n");
    const checks = docker ? resolve : isActive;
    checks.mockClear();
    if (session) {
      // The worker's own grant can end without closing the terminal sharing its Task ID.
      expect(await tokens.revoke({ taskId })).toBe(1);
      await vi.waitFor(() => expect(checks).toHaveBeenCalled(), { timeout: 5_000 });
      sendMore();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: second\n\n");
      expect(authorize).toHaveBeenCalledTimes(2);
      checks.mockClear();
    }
    const disconnected = reader.read().then(chunk => chunk.done, () => true);
    if (docker) await tokens.revoke(session ? { credentialId: credential.id } : { taskId });
    else isActive.mockResolvedValue(false);
    // No client abort. Only the still-open request should have a live lease timer.
    await vi.waitFor(() => expect(ended).toEqual([true, false]), { timeout: 5_000 });
    expect(await disconnected).toBe(true);
    expect(checks).toHaveBeenCalledOnce();
    const refused = await post();
    expect(refused.status).toBe(docker ? 401 : 403);
    await refused.text();
    expect(requests).toBe(2);
  }, 10_000);

  it("relays the original upstream 401 when forced OAuth refresh is rejected", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({ method: "oauth", agent: "codex", label: "rejected refresh",
      ownerGitlabUserId: 1, ownerUsername: "alice" });
    const tokens = createProxyTaskTokenService(store);
    const { token } = await tokens.issue({ taskId: "synthetic-401-reject", credentialId: credential.id });
    const refreshAfterUnauthorized = vi.fn(async (denied?: (reason: "oauth_refresh_rejected") => void) => {
      denied?.("oauth_refresh_rejected");
      return undefined;
    });
    const upstream = vi.fn<typeof fetch>(async () => Response.json(
      { error: { message: "Your authentication token has expired. Please try refreshing it." } },
      { status: 401 },
    ));
    const app = Fastify();
    close = () => app.close();
    await registerCodexApiKeyGateway(app, {
      store, config: { credentialsRoot: "/unused" }, taskTokens: tokens, modelUpstream: { fetch: upstream },
      getNativeCodexOAuth: async () => ({ bearer: "stale-token", refreshAfterUnauthorized }),
    });

    const response = await app.inject({
      method: "POST", url: `/proxy/openai/${credential.id}/v1/responses`,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { model: "fixture-model", input: [] },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.message).toContain("Your authentication token has expired");
    expect(refreshAfterUnauthorized).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("uses the fixed OpenAI Responses destination and server-side key behind a matching task token", async () => {
    const { post, token, fetcher, payload, delivery } = await fixture();
    const response = await post(token);

    expect(response.json()).toEqual({ id: "resp_mock" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toEqual({ authorization: `Bearer ${upstreamKey}`, "content-type": "application/json" });
    expect(Buffer.from(init!.body as Uint8Array).toString("utf8")).toBe(payload);
    expect(delivery.deliveryFor({ capability: "file", tokenAvailable: true })).toBe("env");
  });

  it("reads a legacy native credential from its ID directory when storageDir is absent", async () => {
    const { credential, post, token, fetcher } = await fixture(undefined, true);

    expect(credential.storageDir).toBeUndefined();
    expect((await post(token)).statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects raw keys, another owner's task token, OAuth credentials and revoked tokens", async () => {
    const { post, delivery, credential, token, fetcher, store } = await fixture();
    const oauth = await store.createCredential({
      method: "oauth", agent: "codex", label: "unusable here", ownerGitlabUserId: 1, ownerUsername: "alice", storageDir: credential.storageDir,
    });
    const { token: oauthToken } = await delivery.issue({ taskId: "task-2", credentialId: oauth.id });
    const other = await store.createCredential({
      method: "apikey", agent: "codex", label: "separate key", ownerGitlabUserId: 2, ownerUsername: "bob",
    });
    const foreign = await delivery.issue({ taskId: "task-3", credentialId: other.id });

    expect((await post(upstreamKey)).statusCode).toBe(401);
    expect((await post(foreign.token, credential.id)).statusCode).toBe(401);
    expect((await post(oauthToken, credential.id)).statusCode).toBe(401);
    expect((await post(oauthToken, oauth.id)).statusCode).toBe(401);
    await delivery.revoke({ taskId: "task-1" });
    expect((await post(token)).statusCode).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects disabled keys and API-key credentials for another runner", async () => {
    const { post, delivery, credential, token, fetcher, store } = await fixture();
    const anotherAgent = await store.createCredential({
      method: "apikey", agent: "claude", label: "different runner", ownerGitlabUserId: 1, ownerUsername: "alice",
      storageDir: credential.storageDir,
    });
    const { token: wrongAgentToken } = await delivery.issue({ taskId: "task-2", credentialId: anotherAgent.id });

    expect((await post(wrongAgentToken, anotherAgent.id)).statusCode).toBe(401);
    await store.updateCredential(credential.id, { disabledReason: "disabled for test" });
    expect((await post(token)).statusCode).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["file symlink", "directory symlink", "oversized file"])("refuses auth material using a %s", async (kind) => {
    const { post, credential, token, fetcher, credentialsRoot } = await fixture();
    const dir = path.join(credentialsRoot, credential.storageDir!);
    const file = path.join(dir, "auth.json");
    const foreign = path.join(credentialsRoot, "other-credential");
    await writeCredentialMaterial(foreign, "codex", "apiKey", "synthetic-foreign-key");
    if (kind === "file symlink") {
      await rm(file);
      await symlink(path.join(foreign, "auth.json"), file);
    } else if (kind === "directory symlink") {
      await rm(dir, { recursive: true });
      await symlink(foreign, dir);
    } else {
      await writeFile(file, JSON.stringify({ OPENAI_API_KEY: upstreamKey, padding: "x".repeat(1024 * 1024) }));
    }

    const response = await post(token);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "Invalid gateway credential" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("redacts both the server key and the task token from relayed upstream errors", async () => {
    let tokenOnRequest = "";
    const { post, token } = await fixture(() => Response.json({
      error: { message: `echo: ${upstreamKey} / ${tokenOnRequest}` },
    }, { status: 429 }));
    tokenOnRequest = token;
    const response = await post(token);

    expect(response.statusCode).toBe(429);
    expect(response.body).toContain("[REDACTED]");
    expect(response.body).not.toContain(upstreamKey);
    expect(response.body).not.toContain(token);
  });
});
