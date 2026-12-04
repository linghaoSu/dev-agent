import type { AgentName } from "@ci-agent/shared";

/**
 * Extensible registry of upstream inference gateways (Copilot, a custom
 * OpenAI/Anthropic endpoint, ...). `provider-config.ts`'s `launchFor` used to
 * hardcode Copilot's routing inline; this module gives every gateway family
 * (including future ones) the same registration shape so adding one is
 * "register a profile", not "add another branch to launchFor".
 *
 * A profile is looked up by `id` at launch time and asked to build the
 * `ProviderLaunchResult`'s injection for one agent. It has no knowledge of
 * *how* it was resolved (copilot selection file vs. a bound credential row) —
 * that stays the caller's concern.
 *
 * Distinct from `gateway-registry.ts`: that module names DISPLAY profiles
 * (which wire methods a "网关" shows as, for the catalog/verify response).
 * This one is the LAUNCH dispatcher — which env/args a gateway injects for
 * a given agent. Neither depends on the other.
 */

export interface GatewayLaunchContext {
  agent: AgentName;
  model: string;
  effort?: string;
}

export interface GatewayProfile<TInput = unknown, TResult = unknown> {
  id: string;
  supportsAgent(agent: AgentName): boolean;
  /** Optional model-catalog validation before launch (e.g. Copilot's catalog check). */
  assertModelAllowed?(model: string, input: TInput): void;
  launch(ctx: GatewayLaunchContext, input: TInput): TResult;
}

const registry = new Map<string, GatewayProfile<never, never>>();

export function registerGateway<TInput, TResult>(profile: GatewayProfile<TInput, TResult>): void {
  registry.set(profile.id, profile as unknown as GatewayProfile<never, never>);
}

export function getGateway<TInput = unknown, TResult = unknown>(id: string): GatewayProfile<TInput, TResult> | undefined {
  return registry.get(id) as GatewayProfile<TInput, TResult> | undefined;
}

/** Test/reset helper — the registry is populated once at module load in normal operation. */
export function clearGatewaysForTest(): void {
  registry.clear();
}
