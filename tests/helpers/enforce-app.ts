/**
 * `createServerApp` as an enforce deployment boots it (consolidation phase 1,
 * batch 2): kept apart from enforce-fixture.ts so worker and session fixtures
 * do not load the whole app module.
 */
import { createServerApp, type ServerAppDependencies } from "../../apps/server/src/app.ts";
import { ENFORCE_ALL_AGENTS, enforceConfig, enforceLaunchGate, hasOwnCredentialSetup, seedSystemCredentials } from "./enforce-fixture.ts";

/**
 * A drop-in replacement for `createServerApp(deps)` in app fixtures: unset
 * credential roots filled, a system credential seeded for every
 * runner-native agent, and the real launch gate unless the test passes its own.
 */
export async function createEnforceServerApp(
  deps: ServerAppDependencies,
  options: {
    /**
     * Seed the system credentials (default). Off for credential API fixtures,
     * whose assertions list or count the credential rows themselves: there the
     * app only needs the enforce gate to boot.
     */
    seedCredentials?: boolean;
  } = {},
): ReturnType<typeof createServerApp> {
  if (options.seedCredentials !== false) await seedSystemCredentials(deps.store, { agents: ENFORCE_ALL_AGENTS });
  // A fixture marked with `ownCredentialSetup` keeps its config as given.
  // Without seeded credentials nothing is mounted, and credential API fixtures
  // test an unset CREDENTIALS_ROOT_HOST on purpose, so their roots stay as given.
  const config = hasOwnCredentialSetup(deps.config)
    ? deps.config
    : enforceConfig(deps.config, { fillCredentialRoots: options.seedCredentials !== false });
  return createServerApp({
    ...deps,
    config,
    // createServerApp always requires a gate.
    launchGate: deps.launchGate ?? enforceLaunchGate(deps.store, config),
  });
}

/** `createEnforceServerApp` without seeding credentials, for credential API fixtures. */
export function createEnforceServerAppWithoutCredentials(deps: ServerAppDependencies): ReturnType<typeof createServerApp> {
  return createEnforceServerApp(deps, { seedCredentials: false });
}
