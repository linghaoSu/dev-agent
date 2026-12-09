export function codexApiKeyGatewayOverrides(proxyBaseUrl: string, credentialId: string): string[] {
  return [
    "model_provider=openai",
    `openai_base_url=${proxyBaseUrl.replace(/\/$/, "")}/proxy/openai/${encodeURIComponent(credentialId)}/v1`,
  ];
}

/** The runner receives its task token through CODEX_API_KEY. OpenAI's browser login is not used by the runner. */
export function codexChatGptOAuthGatewayOverrides(proxyBaseUrl: string, credentialId: string): string[] {
  const provider = codexChatGptOAuthModelProvider;
  return [
    `model_provider=${provider}`,
    ...Object.entries(chatGptOAuthSettings(proxyBaseUrl, credentialId))
      .map(([key, value]) => `model_providers.${provider}.${key}=${value}`),
  ];
}

export const codexChatGptOAuthModelProvider = "ci_agent_chatgpt_oauth";

/** app-server reads the same provider contract from its private Codex home. */
export function codexChatGptOAuthGatewayToml(proxyBaseUrl: string, credentialId: string): string {
  const provider = codexChatGptOAuthModelProvider;
  return [
    `model_provider = "${provider}"`,
    `[model_providers.${provider}]`,
    ...Object.entries(chatGptOAuthSettings(proxyBaseUrl, credentialId))
      .map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
    "",
  ].join("\n");
}

function chatGptOAuthSettings(proxyBaseUrl: string, credentialId: string) {
  return {
    name: "ChatGPT",
    base_url: `${proxyBaseUrl.replace(/\/$/, "")}/proxy/openai/${encodeURIComponent(credentialId)}/v1`,
    wire_api: "responses",
    env_key: "CODEX_API_KEY",
    requires_openai_auth: false,
    supports_websockets: false,
  };
}

export function matchesCodexApiKeyGatewayOverrides(
  overrides: readonly string[],
  proxyBaseUrl: string,
  credentialId: string,
): boolean {
  return matchesGatewayOverrides(overrides, codexApiKeyGatewayOverrides(proxyBaseUrl, credentialId));
}

export function matchesCodexChatGptOAuthGatewayOverrides(
  overrides: readonly string[],
  proxyBaseUrl: string,
  credentialId: string,
): boolean {
  return matchesGatewayOverrides(overrides, codexChatGptOAuthGatewayOverrides(proxyBaseUrl, credentialId));
}

function matchesGatewayOverrides(overrides: readonly string[], expected: readonly string[]): boolean {
  const routing = overrides.filter(
    override => !override.startsWith("model=") && !override.startsWith("model_reasoning_effort="),
  );
  return routing.length === expected.length && expected.every(override => routing.includes(override));
}
