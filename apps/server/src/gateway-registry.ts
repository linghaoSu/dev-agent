import { CustomProviderError, type CustomProviderMethod } from "./custom-provider.ts";

/**
 * Named gateway profiles. This table documents which wire methods a profile
 * accepts; it does not inject launch env. `launchFor` stays the injector.
 *
 * `native` / `copilot` rows are documentation only in this change — nothing
 * dispatches them.
 */
export const GATEWAY_PROFILES = {
  native: { id: "native", methods: [] },
  copilot: { id: "copilot", methods: ["copilot"] },
  openai_compatible: { id: "openai_compatible", methods: ["openai_responses", "openai_chat"] },
  claude_compatible: { id: "claude_compatible", methods: ["anthropic_messages"] },
} as const;

export type GatewayProfileId = keyof typeof GATEWAY_PROFILES;
export type CustomGatewayProfileId = "openai_compatible" | "claude_compatible";

/** HTTP connection stamp on catalog / verify. Not `providerResolved` (that is launch-only). */
export interface CustomProviderConnection {
  provider: "custom";
  method: CustomProviderMethod;
  profile: CustomGatewayProfileId;
}

export function gatewayProfileFor(method: CustomProviderMethod): CustomGatewayProfileId;
export function gatewayProfileFor(method: string): GatewayProfileId;
export function gatewayProfileFor(method: string): GatewayProfileId {
  if (method === "anthropic_messages") return "claude_compatible";
  if (method === "openai_responses" || method === "openai_chat") return "openai_compatible";
  if (method === "copilot") return "copilot";
  return "native";
}

/**
 * Guard for a future caller that receives profile and method separately.
 * Catalog, verify, and launchFor must not call this: after
 * `isCustomProviderMethod` the lookup cannot fail, and a table bug must not
 * become a launch regression.
 */
export function assertGatewayMethod(profile: GatewayProfileId, method: string): void {
  const allowed: readonly string[] = GATEWAY_PROFILES[profile].methods;
  if (allowed.includes(method)) return;
  throw new CustomProviderError(400, "该协议不属于所选网关");
}

export function customProviderConnection(method: CustomProviderMethod): CustomProviderConnection {
  return { provider: "custom", method, profile: gatewayProfileFor(method) };
}
