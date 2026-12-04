import { describe, expect, it } from "vitest";

import { providerLaunchForResolved, type ProviderConfigInput } from "../apps/server/src/provider-config.ts";
import { getGateway } from "../apps/server/src/gateway-launch-registry.ts";

const SECRET = { baseUrl: "https://provider.example/v1", apiKey: "secret-key" };

describe("gateway registry", () => {
  it("registers a profile per custom provider method plus copilot", () => {
    for (const id of ["copilot", "custom:openai_responses", "custom:openai_chat", "custom:anthropic_messages", "custom:openai_chat_as_anthropic"]) {
      expect(getGateway(id)).toBeDefined();
    }
  });

  it("dispatches codex/claude/opencode custom-method launches through the registry unchanged", async () => {
    const input: ProviderConfigInput = {
      proxyBaseUrl: "http://server.invalid",
      loadCustomProvider: async () => ({ method: "openai_chat", secret: SECRET }),
    };
    const launch = await providerLaunchForResolved(input, {
      credentialId: "provider-1",
      method: "openai_chat",
      agent: "opencode",
      modelMapping: { model: "model-1" },
    });
    expect(launch.resolved.provider).toBe("custom");
    expect(JSON.parse(launch.injection.env.OPENCODE_CONFIG_CONTENT!).provider["ci-agent-custom"].npm).toBe("@ai-sdk/openai-compatible");
  });

  it("publishes every configured model in the opencode profile while launching with the requested one", async () => {
    const input: ProviderConfigInput = {
      proxyBaseUrl: "http://server.invalid",
      loadCustomProvider: async () => ({
        method: "anthropic_messages",
        secret: { ...SECRET, models: [{ id: "model-1", name: "Model One" }, { id: "model-2" }] },
      }),
    };
    const launch = await providerLaunchForResolved(input, {
      credentialId: "provider-1",
      method: "anthropic_messages",
      agent: "opencode",
      modelMapping: { model: "model-1" },
    });
    const config = JSON.parse(launch.injection.env.OPENCODE_CONFIG_CONTENT!);
    // The CURRENTLY-launched model keeps its own configured display name too
    // — it must not be reduced to its bare id just because it was launched
    // with, while every other configured model still shows its name.
    expect(config.provider["ci-agent-custom"].models).toEqual({
      "model-1": { name: "Model One" },
      "model-2": { name: "model-2" },
    });
    expect(launch.injection.extraArgs).toContain("ci-agent-custom/model-1");
  });

  it("routes only Claude Code through the version-normalizing Anthropic proxy path", async () => {
    const input: ProviderConfigInput = {
      proxyBaseUrl: "http://server.invalid",
      taskProxyToken: "session-token",
      loadCustomProvider: async () => ({ method: "anthropic_messages", secret: SECRET }),
    };
    const resolved = {
      credentialId: "provider-9",
      method: "anthropic_messages",
      modelMapping: { model: "model-1" },
    } as const;
    const claude = await providerLaunchForResolved(input, { ...resolved, agent: "claude" });
    const opencode = await providerLaunchForResolved(input, { ...resolved, agent: "opencode" });

    expect(claude.injection.env.ANTHROPIC_BASE_URL).toBe("http://server.invalid/proxy/gateway/provider-9/claude");
    const config = JSON.parse(opencode.injection.env.OPENCODE_CONFIG_CONTENT!);
    expect(config.provider["ci-agent-custom"].options.baseURL).toBe("http://server.invalid/proxy/gateway/provider-9/v1");
  });

  it("routes a bridged (openai_chat_as_anthropic) claude/opencode launch through this server's own gateway proxy", async () => {
    const input: ProviderConfigInput = {
      proxyBaseUrl: "http://server.invalid",
      loadCustomProvider: async () => ({ method: "openai_chat_as_anthropic", secret: SECRET }),
    };
    const claude = await providerLaunchForResolved(input, {
      credentialId: "provider-9",
      method: "openai_chat_as_anthropic",
      agent: "claude",
      modelMapping: { model: "model-1" },
    });
    expect(claude.injection.env.ANTHROPIC_BASE_URL).toBe("http://server.invalid/proxy/gateway/provider-9");
    const opencode = await providerLaunchForResolved(input, {
      credentialId: "provider-9",
      method: "openai_chat_as_anthropic",
      agent: "opencode",
      modelMapping: { model: "model-1" },
    });
    const config = JSON.parse(opencode.injection.env.OPENCODE_CONFIG_CONTENT!);
    expect(config.provider["ci-agent-custom"].npm).toBe("@ai-sdk/anthropic");
    // opencode's @ai-sdk/anthropic appends only "/messages" (not "/v1/messages"
    // the way Claude's own SDK does — vercel/ai#15542), so its base URL needs
    // the /v1 our gateway-proxy route is actually registered under.
    expect(config.provider["ci-agent-custom"].options.baseURL).toBe("http://server.invalid/proxy/gateway/provider-9/v1");
  });

  it("opencode's computed request URL (baseURL + /messages) matches the registered gateway-proxy route", async () => {
    // The actual regression this guards: @ai-sdk/anthropic appends only
    // "/messages" to the configured baseURL, and the server only registers
    // "/proxy/gateway/:credentialId/v1/messages" — so it's the CONCATENATED
    // URL that must line up, not just the configured string in isolation.
    const input: ProviderConfigInput = {
      proxyBaseUrl: "http://server.invalid",
      loadCustomProvider: async () => ({ method: "openai_chat_as_anthropic", secret: SECRET }),
    };
    const opencode = await providerLaunchForResolved(input, {
      credentialId: "provider-9",
      method: "openai_chat_as_anthropic",
      agent: "opencode",
      modelMapping: { model: "model-1" },
    });
    const config = JSON.parse(opencode.injection.env.OPENCODE_CONFIG_CONTENT!);
    const baseURL: string = config.provider["ci-agent-custom"].options.baseURL;
    expect(`${baseURL}/messages`).toBe("http://server.invalid/proxy/gateway/provider-9/v1/messages");
  });
});
