/**
 * Credential-scope fixtures (consolidation phase 1, batch 2, M3).
 *
 * Credential scoping is always on, so a fixture that builds an app, a worker
 * or a session manager needs, in one call, what a deployment needs to admit a
 * task:
 *
 * - one usable native credential per agent and a system-scope binding for it
 *   (tasks without an actor only see the system scope, so a system binding is
 *   what lets every fixture task resolve);
 * - the real launch gate for `createServerApp` (enforce refuses to start
 *   without one);
 * - the real credential scope gate and attribution resolver for the worker
 *   and the session manager (without them enforce launches with no resolved
 *   credential and the injection assertion fails the task).
 *
 * It reuses the production factories the existing enforce tests already drive
 * (`credential-launch-paths.test.ts`, `credential-gate.test.ts`), with a GitLab
 * membership stub that admits everyone.
 */
import type { AppConfig } from "../../apps/server/src/config.ts";
import {
  createCredentialAttributionResolver,
  createCredentialScopeGateRunner,
  type CredentialGateDependencies,
} from "../../apps/server/src/credential-gate.ts";
import {
  createCredentialResolverCache,
  type CredentialResolverGitLab,
} from "../../apps/server/src/credential-resolver.ts";
import type { AgentCredentialRecord, TaskStore } from "../../apps/server/src/store.ts";
import { createTaskLaunchGate, type TaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import type { AgentName } from "../../packages/shared/src/index.ts";

/** Runner-native agents a system credential can be seeded for. */
export type EnforceFixtureAgent = Extract<AgentName, "codex" | "claude" | "opencode">;

/** The seeded credential's id (and storage directory) for one agent. */
export function enforceCredentialId(agent: EnforceFixtureAgent): string {
  return `enforce-system-${agent}`;
}

/** The user the seeded credentials and bindings are recorded against. */
export const ENFORCE_FIXTURE_OWNER = { id: 1, username: "enforce-fixture-admin" } as const;

/** Where the seeded credentials live, unless a fixture already set its own roots. */
export const ENFORCE_CREDENTIALS_ROOT = "/opt/fe-agent/credentials";
export const ENFORCE_CREDENTIALS_ROOT_HOST = "/host/credentials";

type EnforceConfigFields = Pick<AppConfig, "credentialsRoot" | "credentialsRootHost">;

/**
 * A copy of `config` ready for credential scoping. Scoping mounts the resolved
 * credential's own directory into the runner, which needs both credential
 * roots (`assertInjectionUnderEnforce` fails a task without
 * `CREDENTIALS_ROOT_HOST`), so an unset root gets a fixture default unless
 * `fillCredentialRoots: false` (fixtures that test an unset root on purpose).
 * The copy keeps property descriptors, so a live getter such as
 * `bindDefaultAgent`'s `defaultAgent` keeps following its selection.
 */
export function enforceConfig<T extends EnforceConfigFields>(config: T, options: { fillCredentialRoots?: boolean } = {}): T {
  const enforced = Object.defineProperties({}, Object.getOwnPropertyDescriptors(config)) as T;
  const fields: EnforceConfigFields = enforced;
  if (options.fillCredentialRoots !== false) {
    fields.credentialsRoot ??= ENFORCE_CREDENTIALS_ROOT;
    fields.credentialsRootHost ??= ENFORCE_CREDENTIALS_ROOT_HOST;
  }
  // Marked as set up, as the explicit mode field it used to set did.
  return ownCredentialSetup(enforced);
}

/** GitLab membership probes that admit every user: active, Maintainer on every project and group. */
export function enforceGitLabStub(): CredentialResolverGitLab {
  return {
    getUser: async (userId: number) => ({ id: userId, username: `user-${userId}`, state: "active" }),
    getProjectMemberAll: async () => ({ access_level: 40 }),
    getGroupMemberAll: async () => ({ access_level: 40 }),
  };
}

/**
 * One usable `oauth` credential per agent, each bound at the system scope.
 * Idempotent per store: an agent already seeded keeps its rows.
 */
export async function seedSystemCredentials(
  store: TaskStore,
  options: { agents?: readonly EnforceFixtureAgent[] } = {},
): Promise<Record<EnforceFixtureAgent, AgentCredentialRecord | undefined>> {
  const seeded: Record<EnforceFixtureAgent, AgentCredentialRecord | undefined> = { codex: undefined, claude: undefined, opencode: undefined };
  for (const agent of options.agents ?? ["codex"]) {
    const id = enforceCredentialId(agent);
    const existing = await store.getCredential(id);
    if (existing) {
      seeded[agent] = existing;
      continue;
    }
    seeded[agent] = await store.createCredential({
      id,
      agent,
      method: "oauth",
      label: `enforce fixture ${agent}`,
      ownerGitlabUserId: ENFORCE_FIXTURE_OWNER.id,
      ownerUsername: ENFORCE_FIXTURE_OWNER.username,
      storageDir: id,
    });
    await store.createCredentialBinding({
      credentialId: id,
      runnerAgent: agent,
      targetKind: "system",
      boundByUserId: ENFORCE_FIXTURE_OWNER.id,
    });
  }
  return seeded;
}

/** The dependencies every enforce gate factory takes, over `store`. */
export function enforceGateDeps(
  store: TaskStore,
  config: Pick<AppConfig, "publicBaseUrl" | "agentAuthManagerUsers">,
  gitlab: CredentialResolverGitLab = enforceGitLabStub(),
): CredentialGateDependencies {
  return {
    store,
    gitlab,
    cache: createCredentialResolverCache(),
    config: {
      publicBaseUrl: config.publicBaseUrl,
      ...(config.agentAuthManagerUsers ? { agentAuthManagerUsers: config.agentAuthManagerUsers } : {}),
    },
  };
}

/** The real enforce launch gate for `createServerApp({ launchGate })`, with the preflight memo off. */
export function enforceLaunchGate(
  store: TaskStore,
  config: Pick<AppConfig, "agentAuthManagerUsers"> = {},
  gitlab: CredentialResolverGitLab = enforceGitLabStub(),
): TaskLaunchGate {
  return createTaskLaunchGate({
    config: { ...(config.agentAuthManagerUsers ? { agentAuthManagerUsers: config.agentAuthManagerUsers } : {}) },
    store,
    gitlab,
    cache: createCredentialResolverCache(),
    memoTtlMs: 0,
  });
}

/**
 * A gate that admits every intent and adds nothing to the payload. Only for
 * app tests that compare a whole task payload byte for byte and are not about
 * credentials; everything else should use `enforceLaunchGate`.
 */
export function admitAllLaunchGate(): TaskLaunchGate {
  return {
    preflight: async () => ({ admit: true, payload: {} }),
    resolvePreferredAgent: async () => undefined,
  };
}

/** The worker's enforce dependencies, to spread into `WorkerPreparationDependencies`. */
export function enforceWorkerDeps(
  store: TaskStore,
  config: Pick<AppConfig, "publicBaseUrl" | "agentAuthManagerUsers">,
  gitlab?: CredentialResolverGitLab,
) {
  const deps = enforceGateDeps(store, config, gitlab);
  return {
    credentialScopeGate: createCredentialScopeGateRunner(deps),
    resolveCredentialAttribution: createCredentialAttributionResolver(deps),
  };
}

/** `SessionManager`'s 5th and 6th constructor arguments (attribution resolver, scope gate) under enforce. */
export function enforceSessionGate(
  store: TaskStore,
  config: Pick<AppConfig, "publicBaseUrl" | "agentAuthManagerUsers">,
  gitlab?: CredentialResolverGitLab,
) {
  return enforceWorkerDeps(store, config, gitlab);
}

/**
 * All of the above at once: `config` switched to enforce, a system credential
 * for each agent (default codex), and the gates for an app, a worker and a
 * session manager over the same store.
 */
export async function setupEnforce<T extends EnforceConfigFields & Pick<AppConfig, "publicBaseUrl" | "agentAuthManagerUsers">>(
  store: TaskStore,
  config: T,
  options: { agents?: readonly EnforceFixtureAgent[]; gitlab?: CredentialResolverGitLab } = {},
) {
  const credentials = await seedSystemCredentials(store, options);
  const enforced = enforceConfig(config);
  return {
    config: enforced,
    credentials,
    launchGate: enforceLaunchGate(store, enforced, options.gitlab),
    workerDeps: enforceWorkerDeps(store, enforced, options.gitlab),
    sessionGate: enforceSessionGate(store, enforced, options.gitlab),
  };
}

/** Every runner-native agent, for fixtures whose tasks name more than codex. */
export const ENFORCE_ALL_AGENTS: readonly EnforceFixtureAgent[] = ["codex", "claude", "opencode"];

const OWN_CREDENTIAL_SETUP = Symbol("ownCredentialSetup");

/**
 * Marks a fixture config that brings its own credential setup (its own gates
 * or none, its own credentials, its own roots): createEnforceWorker /
 * createEnforceSessionManager / createEnforceServerApp then build exactly what
 * the test asked for instead of wiring the fixture defaults. Fixtures used to
 * signal this by naming `credentialScopeMode` themselves; that field is gone.
 * The mark is an enumerable symbol property, so like the old field it survives
 * `{ ...config, … }` copies.
 */
export function ownCredentialSetup<T extends object>(config: T): T {
  (config as Record<symbol, unknown>)[OWN_CREDENTIAL_SETUP] = true;
  return config;
}

export function hasOwnCredentialSetup(config: object): boolean {
  return (config as Record<symbol, unknown>)[OWN_CREDENTIAL_SETUP] === true;
}
