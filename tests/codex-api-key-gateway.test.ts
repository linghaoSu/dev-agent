import { createNativeCodexModelAuthorization } from "../apps/server/src/agents/codex/native-oauth-gateway.ts";
import Fastify from "fastify";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexApiKeyCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { registerCodexApiKeyGateway } from "../apps/server/src/http/gateway-proxy.ts";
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

  it.each([["UND_ERR_CONNECT_TIMEOUT", 2], ["UND_ERR_SOCKET", 1], ["UND_ERR_HEADERS_TIMEOUT", 1]] as const)(
    "bounds retries for %s without exposing transport details", async (code, attempts) => {
      const { post, token, fetcher } = await fixture();
      const cause = Object.assign(new Error("private address"), { code });
      fetcher.mockRejectedValue(new TypeError("fetch failed", { cause }));
      const response = await post(token);
      expect(response.statusCode).toBe(502);
      expect(fetcher).toHaveBeenCalledTimes(attempts);
      expect(response.payload).not.toContain("private address");
      if (attempts === 2) expect(response.payload).toContain("连接超时");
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

  it("rejects raw keys, cross-credential tokens, OAuth credentials and revoked tokens", async () => {
    const { post, delivery, credential, token, fetcher, store } = await fixture();
    const oauth = await store.createCredential({
      method: "oauth", agent: "codex", label: "unusable here", ownerGitlabUserId: 1, ownerUsername: "alice", storageDir: credential.storageDir,
    });
    const { token: oauthToken } = await delivery.issue({ taskId: "task-2", credentialId: oauth.id });

    expect((await post(upstreamKey)).statusCode).toBe(401);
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
