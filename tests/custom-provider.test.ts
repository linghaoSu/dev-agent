import { describe, expect, it, vi } from "vitest";

import {
  customProviderSupportsRunner,
  decryptCustomProviderSecret,
  discoverCustomProviderModels,
  encryptCustomProviderSecret,
  loadCustomProvider,
  normalizeProviderBaseUrl,
  probeCustomProviderModel,
} from "../apps/server/src/custom-provider.ts";
import { providerLaunchForResolved, type ProviderConfigInput } from "../apps/server/src/provider-config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const KEY = Buffer.alloc(32, 9);
const SECRET = { baseUrl: "https://provider.example/v1/", apiKey: "secret-key" };

describe("custom provider", () => {
  it("encrypts the endpoint and API key and rejects local endpoints", () => {
    const encryptedMaterial = encryptCustomProviderSecret(SECRET, KEY);
    expect(Buffer.from(encryptedMaterial).toString("utf8")).not.toContain("secret-key");
    expect(decryptCustomProviderSecret({ method: "openai_chat", encryptedMaterial }, KEY)).toEqual({
      baseUrl: "https://provider.example/v1",
      apiKey: "secret-key",
    });
    expect(() => normalizeProviderBaseUrl("http://127.0.0.1:8080/v1")).toThrow("本机或链路本地");
    expect(() => normalizeProviderBaseUrl("http://[::1]/v1")).toThrow("本机或链路本地");
  });

  it("uses the protocol-specific catalog headers and normalizes models", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
      data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }, { id: "claude-sonnet-5" }],
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const catalog = await discoverCustomProviderModels("anthropic_messages", SECRET, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith("https://provider.example/v1/models", expect.objectContaining({
      headers: { "x-api-key": "secret-key", "anthropic-version": "2023-06-01" },
    }));
    expect(catalog.models).toEqual([{ id: "claude-sonnet-5", name: "Claude Sonnet 5" }]);
  });

  it.each(["owner_blocked", "owner_deleted"])("stops using a stored provider secret after %s", async (disabledReason) => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      method: "openai_chat",
      label: "Alice provider",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      encryptedMaterial: encryptCustomProviderSecret(SECRET, KEY),
    });
    expect(await loadCustomProvider(store, credential.id, KEY)).toEqual({
      method: "openai_chat",
      secret: { ...SECRET, baseUrl: SECRET.baseUrl.replace(/\/$/, "") },
    });

    await store.updateCredential(credential.id, { disabledReason });
    const fetchImpl = vi.fn(async () => Response.json({ data: [{ id: "model-1" }] }));
    const useSecret = vi.fn(async (provider: Awaited<ReturnType<typeof loadCustomProvider>>) =>
      discoverCustomProviderModels(provider.method, provider.secret, fetchImpl));
    await expect(loadCustomProvider(store, credential.id, KEY).then(useSecret)).rejects.toMatchObject({
      statusCode: 409,
      message: "该凭证已被停用",
    });
    expect(useSecret).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("stops reading an oversized streamed model catalog", async () => {
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array(2 * 1024 * 1024 + 1), { status: 200 })) as typeof fetch;
    await expect(discoverCustomProviderModels("openai_chat", SECRET, fetchImpl)).rejects.toThrow("响应过大");
  });

  it("exposes only runner/protocol combinations the installed CLIs support", () => {
    expect(customProviderSupportsRunner("openai_responses", "codex")).toBe(true);
    expect(customProviderSupportsRunner("openai_responses", "opencode")).toBe(false);
    expect(customProviderSupportsRunner("openai_chat", "opencode")).toBe(true);
    expect(customProviderSupportsRunner("anthropic_messages", "claude")).toBe(true);
  });

  it.each([
    ["https://provider.example/v1", "https://provider.example"],
    ["https://provider.example/anthropic/v1/", "https://provider.example/anthropic"],
    ["https://provider.example/gateway", "https://provider.example/gateway"],
  ])("adapts the versioned endpoint %s only for Claude's SDK", async (baseUrl, claudeRoot) => {
    const input: ProviderConfigInput = {
      proxyBaseUrl: "http://server.invalid",
      loadCustomProvider: async () => ({ method: "anthropic_messages", secret: { ...SECRET, baseUrl } }),
    };
    const route = { credentialId: "provider-1", method: "anthropic_messages", modelMapping: { model: "model-1" } } as const;
    const claude = await providerLaunchForResolved(input, { ...route, agent: "claude" });
    expect(claude.injection.env.ANTHROPIC_BASE_URL).toBe(claudeRoot);
    // Claude's SDK adds the versioned resource path; opencode's AI SDK adds /messages.
    expect(`${claude.injection.env.ANTHROPIC_BASE_URL}/v1/messages`).not.toContain("/v1/v1/");
    const opencode = await providerLaunchForResolved(input, { ...route, agent: "opencode" });
    expect(JSON.parse(opencode.injection.env.OPENCODE_CONFIG_CONTENT!).provider["ci-agent-custom"].options.baseURL).toBe(baseUrl);
  });

  it.each([
    ["openai_responses", "codex", "wire_api=responses"],
    ["openai_chat", "opencode", "@ai-sdk/openai-compatible"],
    ["anthropic_messages", "claude", "ANTHROPIC_API_KEY"],
  ] as const)("injects %s into %s", async (method, agent, marker) => {
    const input: ProviderConfigInput = {
      proxyBaseUrl: "http://server.invalid",
      loadCustomProvider: async () => ({ method, secret: { ...SECRET, baseUrl: SECRET.baseUrl.replace(/\/$/, "") } }),
    };
    const launch = await providerLaunchForResolved(input, {
      credentialId: "provider-1",
      method,
      agent,
      modelMapping: { model: "model-1" },
    });
    expect(launch.resolved.provider).toBe("custom");
    expect(JSON.stringify(launch.injection)).toContain(marker);
    expect(launch.model).toBe("model-1");
    expect(launch.redactSecrets).toEqual([SECRET.apiKey]);
  });

  it.each([
    ["anthropic_messages", "/messages", { "x-api-key": "secret-key", "anthropic-version": "2023-06-01" }],
    ["openai_chat", "/chat/completions", { authorization: "Bearer secret-key" }],
    ["openai_responses", "/responses", { authorization: "Bearer secret-key" }],
    // The bridged method's real upstream is OpenAI-shaped — the Anthropic
    // shape only exists after gateway-proxy.ts's own translation — so it must
    // probe /chat/completions with Bearer auth, exactly like openai_chat,
    // never /messages with x-api-key.
    ["openai_chat_as_anthropic", "/chat/completions", { authorization: "Bearer secret-key" }],
  ] as const)("probes %s against the actual inference endpoint, not just the catalog", async (method, path, expectedHeaders) => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(url).toBe(`https://provider.example/v1${path}`);
      expect(init?.headers).toMatchObject(expectedHeaders);
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "model-1" });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await expect(probeCustomProviderModel(method, { ...SECRET, baseUrl: SECRET.baseUrl.replace(/\/$/, "") }, "model-1", fetchImpl))
      .resolves.toBeUndefined();
  });

  it("reports a probe failure (e.g. a catalog id the inference endpoint rejects) with the upstream status", async () => {
    const fetchImpl = vi.fn(async () => new Response("model not found", { status: 404 })) as typeof fetch;
    await expect(probeCustomProviderModel("openai_chat", SECRET, "ghost-model", fetchImpl))
      .rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining("HTTP 404") });
  });
});
