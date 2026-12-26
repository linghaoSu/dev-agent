import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { registerSubstrateClaudeGateway } from "../apps/server/src/http/gateway-proxy.ts";
import { registerProviderProxy } from "../apps/server/src/http/provider-proxy.ts";
import type { CopilotAuthManager } from "../apps/server/src/provider-auth.ts";
import { authorizeSubstrateClaudeReview } from "../apps/server/src/runtime/substrate/review-claude-binding.ts";

describe.each([
  ["Docker Copilot", "/proxy/copilot/v1/messages"],
  ["Substrate Claude", "/internal/substrate/claude/v1/messages"],
])("%s Messages header deadline", (_backend, url) => {
  const model = "fixture-claude";
  const headers = { authorization: "Bearer synthetic-token", "content-type": "application/json" };
  const payload = { model, messages: [{ role: "user", content: "synthetic prompt" }], stream: true };
  async function stalledProxy() {
    const app = Fastify();
    let resolveStarted!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>(resolve => { resolveStarted = resolve; });
    const upstream: typeof fetch = async (_url, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      resolveStarted(signal);
    });
    await registerProviderProxy(app, {
      copilot: { getBearerForCredential: async () => "synthetic-bearer", modelsForInference: async () => undefined } as unknown as CopilotAuthManager,
      taskTokens: { resolve: async () => ({ taskId: "task", credentialId: "credential" }) }, fetcher: upstream,
    });
    await registerSubstrateClaudeGateway(app, {
      modelUpstream: { fetch: upstream },
      authorize: async () => ({ apiKey: "synthetic-key", model, isActive: async () => true }),
    });
    return { app, started };
  }

  it("ends an unanswered Messages request after one header window", async () => {
    const { app, started } = await stalledProxy();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const pending = app.inject({ method: "POST", url: url + "?beta=true", headers, payload }).then(result => result);
      const signal = await started;
      await vi.advanceTimersByTimeAsync(119_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const response = await pending;
      expect(response.statusCode).toBe(504);
      expect(response.headers["x-should-retry"]).toBe("false");
      expect(response.json()).toEqual({ type: "error", error: { type: "api_error", message: "模型服务在 120 秒内未返回响应头，请稍后重试。" } });
    } finally { vi.useRealTimers(); await app.close(); }
  });

  it("cancels the upstream immediately when the client disconnects before headers", async () => {
    const { app, started } = await stalledProxy();
    const controller = new AbortController();
    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const pending = fetch(origin + url, { method: "POST", headers, body: JSON.stringify(payload), signal: controller.signal });
      const upstream = await started;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(upstream.aborted).toBe(true));
    } finally { await app.close(); }
  });
});

describe("the dedicated Substrate Claude model routes", () => {
  it("uses the Actor lease, frozen model, and fixed Anthropic paths", async () => {
    const app = Fastify();
    let active = true;
    const model = "claude-sonnet-4-6";
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{"ok":true}', {
      headers: { "content-type": "application/json" },
    }));
    await registerSubstrateClaudeGateway(app, {
      modelUpstream: { fetch },
      authorize: async token => token === "synthetic-actor.jwt" ? { apiKey: "provider-key", model, isActive: async () => active } : undefined,
    });
    const api = "/internal/substrate/claude/v1/messages";
    const send = (url: string, payload: object, token?: string) => app.inject({ method: "POST", url, payload,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-api-key": "untrusted-placeholder" } });
    try {
      expect((await send(api, { model }, "other")).statusCode).toBe(401);
      expect((await send(api, { model: "unbound-model" }, "synthetic-actor.jwt")).statusCode).toBe(403);
      expect((await send("/internal/substrate/claude/v1/models", {}, "synthetic-actor.jwt")).statusCode).toBe(404);
      expect(fetch).not.toHaveBeenCalled();

      expect((await send(api + "?beta=true&url=https://untrusted.test", { model }, "synthetic-actor.jwt")).statusCode).toBe(200);
      expect(fetch.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages?beta=true");
      const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
      expect(headers.get("x-api-key")).toBe("provider-key");
      expect(headers.has("authorization")).toBe(false);
      expect((await send(api + "/count_tokens", { model }, "synthetic-actor.jwt")).statusCode).toBe(200);
      expect(fetch.mock.calls[1]?.[0]).toBe("https://api.anthropic.com/v1/messages/count_tokens");

      active = false;
      expect((await send(api, { model }, "synthetic-actor.jwt")).statusCode).toBe(403);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });
});

it("binds Gemini generation to the agy actor, saved model, and server key", async () => {
  const app = Fastify();
  const credentialsRoot = await mkdtemp(path.join(tmpdir(), "agy-gateway-"));
  const image = "example.org/agy@sha256:" + "a".repeat(64);
  const agent = "addon-agy";
  const apiKey = "synthetic-google-secret";
  const actor = "synthetic-actor.jwt";
  const model = "gemini-3.8-flash";
  const base = "/internal/substrate/claude";
  const resource = "/v1beta/models/" + model;
  const generate = resource + ":generateContent";
  const stream = resource + ":streamGenerateContent?alt=sse";
  const contents = [{ parts: [{ text: "Synthetic review" }] }];
  const send = (route: string, payload: object = { contents }) => app.inject({ method: "POST", url: base + route, payload,
    headers: { authorization: "Bearer " + actor, "x-goog-api-key": "placeholder", "anthropic-beta": "untrusted" } });
  const upstream = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{"candidates":[]}'));
  let active = true;
  try {
    await writeCredentialMaterial(path.join(credentialsRoot, "credential"), agent, "apiKey", apiKey);
    await registerSubstrateClaudeGateway(app, {
      modelUpstream: { fetch: upstream },
      authorize: authorizeSubstrateClaudeReview({
        config: { credentialsRoot, codingAgentAddons: [{ id: agent, displayName: "agy", login: ["apikey"], image, substrateGeminiImage: image }] },
        project: { id: 17, pathWithNamespace: "sample/project" },
        verify: async token => token === actor ? { atespace: "ci", name: "actor", uid: "fixture" } : undefined,
        receipts: { modelBinding: async (_actor, _project, gateway) => active && gateway === "gemini-apikey"
          ? { runId: "run", taskId: "task", agentAddon: agent, credentialId: "credential", model } : undefined },
        store: { getCredential: async id => ({ id, agent, method: "apikey", label: "agy", ownerGitlabUserId: 1,
          ownerUsername: "fixture", createdAt: "", updatedAt: "" }) },
      }),
    });
    expect((await app.inject({ method: "POST", url: base + stream, headers: { "x-goog-api-key": "placeholder" } })).statusCode).toBe(401);
    expect((await send("/v1/messages", { model })).statusCode).toBe(401);
    for (const route of [generate.replace(model, "other"), resource + ":embedContent", stream + "&key=untrusted"]) {
      expect((await send(route)).statusCode).toBe(403);
    }
    expect((await send(generate, { model: "models/other", contents })).statusCode).toBe(403);
    expect(upstream).not.toHaveBeenCalled();

    expect((await send(generate, { model: "models/" + model, contents })).statusCode).toBe(200);
    expect(upstream.mock.calls[0]?.[0]).toBe("https://generativelanguage.googleapis.com" + generate);
    const init = upstream.mock.calls[0]?.[1];
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init?.headers).toEqual({ "content-type": "application/json", "x-goog-api-key": apiKey });
    expect(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))).toEqual({ model: "models/" + model, contents });

    upstream.mockResolvedValueOnce(new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }));
    expect((await send(stream)).body).toBe("data: {}\n\n");
    expect(upstream.mock.calls[1]?.[0]).toBe("https://generativelanguage.googleapis.com" + stream);
    upstream.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { status: "RESOURCE_EXHAUSTED", message: apiKey + " " + actor, details: [{ contents }] },
    }), { status: 429 }));
    const failure = await send(generate);
    expect(failure.json()).toEqual({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "[REDACTED] [REDACTED]" } });
    active = false;
    expect((await send(stream)).statusCode).toBe(401);
    expect(upstream).toHaveBeenCalledTimes(3);
  } finally {
    await app.close();
    await rm(credentialsRoot, { recursive: true, force: true });
  }
});
