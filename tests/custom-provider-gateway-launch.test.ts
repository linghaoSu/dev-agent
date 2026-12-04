import { describe, expect, it } from "vitest";

import { deliveredMethodOf } from "../apps/server/src/credential-delivery.ts";
import { providerLaunchForResolved, type ProviderConfigInput } from "../apps/server/src/provider-config.ts";

/**
 * phase2 2.8 N7a: a custom gateway launch with a per-task token (or one expected) points the CLI at this server's gateway
 * route `<proxyBaseUrl>/proxy/gateway/<credentialId>` and hands it the token; the real upstream key never appears in the
 * launch. Without a token the launch is unchanged (the real key, the upstream's own URL): the worker's business tasks
 * stay there until N7b.
 */
const REAL_KEY = "real-upstream-key-must-stay-on-the-server";
const TOKEN = "ci-agent-task-" + "T".repeat(43);
const UPSTREAM = "https://provider.example/v1";
const GATEWAY = "http://server.invalid/proxy/gateway/provider-1";

function input(method: Parameters<typeof providerLaunchForResolved>[1]["method"], extra: Partial<ProviderConfigInput> = {}): ProviderConfigInput {
  return {
    proxyBaseUrl: "http://server.invalid/",
    loadCustomProvider: async () => ({ method: method as never, secret: { baseUrl: UPSTREAM, apiKey: REAL_KEY } }),
    ...extra,
  };
}

const launch = (method: Parameters<typeof input>[0], agent: "codex" | "claude" | "opencode", extra: Partial<ProviderConfigInput> = {}) =>
  providerLaunchForResolved(input(method, extra), { credentialId: "provider-1", method, agent, modelMapping: { model: "model-1" } });

const CASES = [
  { method: "openai_chat", agent: "codex", key: "OPENAI_API_KEY", path: "/v1" },
  { method: "openai_responses", agent: "codex", key: "OPENAI_API_KEY", path: "/v1" },
  { method: "anthropic_messages", agent: "claude", key: "ANTHROPIC_API_KEY", path: "/claude" },
  { method: "openai_chat_as_anthropic", agent: "claude", key: "ANTHROPIC_API_KEY", path: "" },
  { method: "openai_chat", agent: "opencode", key: "CI_AGENT_CUSTOM_PROVIDER_API_KEY", path: "/v1" },
  { method: "anthropic_messages", agent: "opencode", key: "CI_AGENT_CUSTOM_PROVIDER_API_KEY", path: "/v1" },
  { method: "openai_chat_as_anthropic", agent: "opencode", key: "CI_AGENT_CUSTOM_PROVIDER_API_KEY", path: "/v1" },
] as const;

/** Where the launch points the CLI: codex's provider base_url, Claude's ANTHROPIC_BASE_URL, opencode's baseURL. */
function pointedAt(agent: string, result: Awaited<ReturnType<typeof launch>>): string {
  if (agent === "codex") {
    return result.injection.codexConfigOverrides.find((line) => line.includes(".base_url="))!.split(".base_url=")[1]!;
  }
  if (agent === "claude") return result.injection.env.ANTHROPIC_BASE_URL!;
  return JSON.parse(result.injection.env.OPENCODE_CONFIG_CONTENT!).provider["ci-agent-custom"].options.baseURL;
}

describe("custom gateway launch through this server's gateway (phase2 2.8 N7a)", () => {
  it.each(CASES)("$method on $agent: the token in $key, the gateway URL, never the real key", async ({ method, agent, key, path }) => {
    const result = await launch(method, agent, { taskProxyToken: TOKEN });

    expect(result.resolved.provider).toBe("custom");
    expect(result.injection.env[key]).toBe(TOKEN);
    expect(result.injection.proxyTokenEnvKey).toBe(key);
    // Claude's SDK appends /v1/messages; codex and the opencode SDKs append their paths to /v1.
    expect(pointedAt(agent, result)).toBe(`${GATEWAY}${path}`);
    expect(JSON.stringify(result.injection)).not.toContain(REAL_KEY);
    expect(JSON.stringify(result.injection)).not.toContain(UPSTREAM);
    // The server still redacts the real key from whatever the run prints.
    expect(result.redactSecrets).toEqual([REAL_KEY]);
  });

  it.each(CASES)("$method on $agent with a token only expected: no key yet, $key named for the caller to fill", async ({ method, agent, key, path }) => {
    const result = await launch(method, agent, { taskProxyTokenExpected: true });

    expect(result.injection.env[key]).toBeUndefined();
    expect(result.injection.proxyTokenEnvKey).toBe(key);
    expect(pointedAt(agent, result)).toBe(`${GATEWAY}${path}`);
    expect(JSON.stringify(result.injection)).not.toContain(REAL_KEY);
  });

  it.each(CASES)("$method on $agent without a token: unchanged (the real key, the upstream's own URL)", async ({ method, agent, key }) => {
    const result = await launch(method, agent);

    expect(result.injection.env[key]).toBe(REAL_KEY);
    expect(result.injection.proxyTokenEnvKey).toBeUndefined();
    // A bridged method was already pointed at the gateway route (with the real key); the others at the upstream.
    const expected = method === "openai_chat_as_anthropic"
      ? agent === "claude" ? GATEWAY : `${GATEWAY}/v1`
      : agent === "claude" ? "https://provider.example" : UPSTREAM;
    expect(pointedAt(agent, result)).toBe(expected);
  });
});

describe("deliveredMethodOf (phase2 2.8 N7a)", () => {
  it.each([
    ["copilot", "copilot"],
    ["openai_chat", "custom"],
    ["openai_responses", "custom"],
    ["anthropic_messages", "custom"],
    ["openai_chat_as_anthropic", "custom"],
    ["oauth", undefined],
    ["apikey", undefined],
    [undefined, undefined],
  ] as const)("%s → %s", (method, delivered) => {
    expect(deliveredMethodOf(method)).toBe(delivered);
  });
});
