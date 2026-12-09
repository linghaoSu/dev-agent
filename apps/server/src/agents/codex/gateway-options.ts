export function codexApiKeyGatewayOverrides(proxyBaseUrl: string, credentialId: string): string[] {
  return [
    "model_provider=openai",
    `openai_base_url=${proxyBaseUrl.replace(/\/$/, "")}/proxy/openai/${encodeURIComponent(credentialId)}/v1`,
  ];
}

/** The runner receives its task token through CODEX_API_KEY. OpenAI's browser login is not used by the runner. */
export function codexChatGptOAuthGatewayOverrides(proxyBaseUrl: string, credentialId: string): string[] {
  const provider = "ci_agent_chatgpt_oauth";
  return [
    `model_provider=${provider}`,
    `model_providers.${provider}.name=ChatGPT`,
    `model_providers.${provider}.base_url=${proxyBaseUrl.replace(/\/$/, "")}/proxy/openai/${encodeURIComponent(credentialId)}/v1`,
    `model_providers.${provider}.wire_api=responses`,
    `model_providers.${provider}.env_key=CODEX_API_KEY`,
    `model_providers.${provider}.requires_openai_auth=false`,
    `model_providers.${provider}.supports_websockets=false`,
  ];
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
