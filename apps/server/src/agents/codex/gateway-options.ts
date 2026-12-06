export function codexApiKeyGatewayOverrides(proxyBaseUrl: string, credentialId: string): string[] {
  return [
    "model_provider=openai",
    `openai_base_url=${proxyBaseUrl.replace(/\/$/, "")}/proxy/openai/${encodeURIComponent(credentialId)}/v1`,
  ];
}

export function matchesCodexApiKeyGatewayOverrides(
  overrides: readonly string[],
  proxyBaseUrl: string,
  credentialId: string,
): boolean {
  const expected = codexApiKeyGatewayOverrides(proxyBaseUrl, credentialId);
  const routing = overrides.filter(
    override => !override.startsWith("model=") && !override.startsWith("model_reasoning_effort="),
  );
  return routing.length === expected.length && expected.every(override => routing.includes(override));
}
