/**
 * `new SessionManager(...)` as an enforce deployment builds it (consolidation
 * phase 1, batch 2, M4 session / AX fixtures). Kept apart from
 * enforce-fixture.ts so worker and app fixtures do not load the session module.
 */
import type { AxOAuthSessionAdapter } from "../../apps/server/src/ax-oauth-session.ts";
import type { AppConfig } from "../../apps/server/src/config.ts";
import type { CredentialAttributionResolver } from "../../apps/server/src/credential-attribution.ts";
import type { CredentialScopeGateRunner } from "../../apps/server/src/credential-gate.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import type { ProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { SessionManager, type SessionWorkspaceProvider } from "../../apps/server/src/session.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import type { AgentRunner } from "../../packages/runner/src/index.ts";
import {
  ENFORCE_ALL_AGENTS,
  ENFORCE_CREDENTIALS_ROOT,
  ENFORCE_CREDENTIALS_ROOT_HOST,
  enforceSessionGate,
  hasOwnCredentialSetup,
  ownCredentialSetup,
  seedSystemCredentials,
} from "./enforce-fixture.ts";

/** Configs this helper set up; another manager built from one gets the same setup. */
const switchedToEnforce = new WeakSet<AppConfig>();
/** One seeding per store, shared by every manager (and replica) built over it. */
const seededStores = new WeakMap<TaskStore, Promise<unknown>>();

/** Started on first use, not at construction, so it never races an app fixture seeding the same store. */
function seedOnce(store: TaskStore): Promise<unknown> {
  let seeded = seededStores.get(store);
  if (!seeded) {
    seeded = seedSystemCredentials(store, { agents: ENFORCE_ALL_AGENTS });
    seededStores.set(store, seeded);
  }
  return seeded;
}

/**
 * A drop-in, synchronous replacement for `new SessionManager(...)` with the
 * same positional arguments: unset credential roots are filled (in place, like
 * createEnforceWorker), and the real attribution resolver and
 * scope gate fill whichever of the 5th / 6th arguments the test left
 * `undefined`. A system credential for every runner-native agent is seeded
 * over `store`; the constructor is synchronous, so the injected gate and
 * resolver seed (once per store) before their first resolution.
 *
 * A fixture marked with `ownCredentialSetup` (its own choice of credential
 * dependencies, including none) gets exactly the `SessionManager` it asked for.
 */
export function createEnforceSessionManager(
  store: TaskStore,
  config: AppConfig,
  runner: AgentRunner,
  workspaceProvider?: SessionWorkspaceProvider,
  resolveCredentialAttribution?: CredentialAttributionResolver,
  credentialScopeGate?: CredentialScopeGateRunner,
  proxyTaskTokens?: ProxyTaskTokenService,
  axOAuthSessions?: AxOAuthSessionAdapter,
): SessionManager {
  // Production wraps the token service in the Copilot credential delivery over the same config (1.6 C3).
  const credentialDelivery = proxyTaskTokens && createCopilotCredentialDelivery({ tokens: proxyTaskTokens, config });
  if (hasOwnCredentialSetup(config) && !switchedToEnforce.has(config)) {
    return new SessionManager(store, config, runner, workspaceProvider, resolveCredentialAttribution,
      credentialScopeGate, credentialDelivery, axOAuthSessions);
  }
  // Marked like a fixture's own setup (as the explicit mode field used to be).
  ownCredentialSetup(config);
  config.credentialsRoot ??= ENFORCE_CREDENTIALS_ROOT;
  config.credentialsRootHost ??= ENFORCE_CREDENTIALS_ROOT_HOST;
  switchedToEnforce.add(config);
  const real = enforceSessionGate(store, config);
  const resolver: CredentialAttributionResolver = resolveCredentialAttribution
    ?? (async task => { await seedOnce(store); return real.resolveCredentialAttribution(task); });
  const gate: CredentialScopeGateRunner = credentialScopeGate
    ?? (async input => { await seedOnce(store); return real.credentialScopeGate(input); });
  return new SessionManager(store, config, runner, workspaceProvider, resolver, gate, credentialDelivery, axOAuthSessions);
}
