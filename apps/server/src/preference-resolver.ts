/**
 * Layered run-preference resolution (#82 P1b-2).
 *
 * Layer order is explicit > project > group (nearest namespace first) >
 * system, and every field walks the whole chain on its own: the agent may come
 * from the project row while its model comes from the system row. `model` and
 * `effort` are always keyed by the agent that was already resolved, never by
 * whichever agent happens to have a value at that layer.
 *
 * `explicitFromSourceTask` treats `sourceTask.agent` as an explicit choice on
 * purpose: a rerun re-runs the same failure with the same CLI, which is the
 * existing semantics of `task-rerun.ts`. Re-resolving the agent from project
 * preferences there would be a behaviour change, not a refactor.
 */

import type { AgentName, TaskPreferenceSource } from "@ci-agent/shared";

import { isAgentName } from "./default-agent.ts";
import { normalizeRunPreferenceScopeRef, type RunPreferenceRecord, type RunPreferenceScope, type PreferenceSettingsStore } from "./store.ts";

/** Runtime hit layer. `user` stays in the shared type only for historical task snapshots. */
export type PreferenceSource = Exclude<TaskPreferenceSource, "user">;

/** What the trigger asked for; blank and whitespace-only count as unset. */
export interface ExplicitRunPreference {
  agent?: AgentName;
  model?: string;
  effort?: string;
}

export interface PreferenceScope {
  /** Project id; blank after trimming means no project layer. */
  projectId?: string;
  /** Nearest group path (`a/b/c/proj` → `a/b/c`), supplied by the caller. */
  groupPath?: string;
}

/** `ref` is the scopeRef of the winning layer: project id or group path. */
export interface PreferenceFieldSource {
  source: PreferenceSource;
  ref?: string;
}

export interface ResolvedRunPreference {
  agent: AgentName;
  model?: string;
  effort?: string;
  /** `source === "deployment"` means the agent came from `fallbackAgent`, not from any row. */
  agentSource: PreferenceFieldSource;
  modelSource?: PreferenceFieldSource;
  effortSource?: PreferenceFieldSource;
  /** The scopes actually queried, in layer order. */
  chain: readonly RunPreferenceScope[];
}

export class PreferenceResolutionError extends Error {
  readonly code: "no_default_agent";

  constructor(code: "no_default_agent", message?: string) {
    super(message ?? code);
    this.name = "PreferenceResolutionError";
    this.code = code;
  }
}

export type PreferenceResolverStore = Pick<PreferenceSettingsStore, "listRunPreferences">;

export interface ResolveRunPreferenceInput {
  store: PreferenceResolverStore;
  explicit?: ExplicitRunPreference;
  scope?: PreferenceScope;
  /** Last-resort agent when no layer sets one; production passes `config.defaultAgent`. */
  fallbackAgent?: AgentName;
}

function segmentsOf(path: string): string[] {
  return path.split("/").filter((segment) => segment.trim() !== "");
}

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * `a/b/c/proj` → `a/b/c`; `me/proj` → `me`; single segment / blank → undefined.
 * Splits and drops blank segments exactly like `groupPathsOf`, so a trailing
 * slash cannot make the project name look like a group.
 */
export function groupPathFromProjectPath(pathWithNamespace: string): string | undefined {
  const segments = segmentsOf(pathWithNamespace);
  if (segments.length < 2) return undefined;
  return segments.slice(0, -1).join("/");
}

/** `a/b/c` → `["a/b/c", "a/b", "a"]`; blank → `[]`. Includes the path itself: it is already a group. */
export function groupPathCandidates(groupPath: string | undefined): string[] {
  if (groupPath === undefined) return [];
  const segments = segmentsOf(groupPath);
  const paths: string[] = [];
  for (let end = segments.length; end > 0; end -= 1) {
    paths.push(segments.slice(0, end).join("/"));
  }
  return paths;
}

/**
 * The scopes the resolver will query, in layer order. Every entry is guaranteed
 * to pass `normalizeRunPreferenceScopeRef`: a blank projectId drops that layer
 * instead of turning into a store-level input error.
 */
export function preferenceScopeChain(scope: PreferenceScope | undefined): RunPreferenceScope[] {
  const chain: RunPreferenceScope[] = [];
  const projectId = nonBlank(scope?.projectId);
  if (projectId !== undefined) chain.push({ scopeKind: "project", scopeRef: projectId });
  for (const groupPath of groupPathCandidates(scope?.groupPath)) {
    chain.push({ scopeKind: "group", scopeRef: groupPath });
  }
  chain.push({ scopeKind: "system" });
  return chain;
}

function keyOf(scope: RunPreferenceScope): string {
  return `${scope.scopeKind}:${normalizeRunPreferenceScopeRef(scope.scopeKind, scope.scopeRef) ?? ""}`;
}

/**
 * Rows come from the database, where nothing stops a hand-written `INSERT` from
 * leaving `scopeRef` empty on a non-system row. Such a row can never match a
 * chain entry, so skipping it is exact; letting `keyOf` throw would turn one
 * dirty row into a failure of every task creation for that project.
 */
function rowKeyOf(row: RunPreferenceRecord): string | undefined {
  try {
    return keyOf({ scopeKind: row.scopeKind, scopeRef: row.scopeRef });
  } catch {
    return undefined;
  }
}

function sourceOf(scope: RunPreferenceScope): PreferenceFieldSource {
  if (scope.scopeKind === "user") {
    throw new Error("user run preference scope is not part of the resolution chain");
  }
  return scope.scopeKind === "system"
    ? { source: "system" }
    : { source: scope.scopeKind, ref: normalizeRunPreferenceScopeRef(scope.scopeKind, scope.scopeRef) };
}

export async function resolveRunPreference(input: ResolveRunPreferenceInput): Promise<ResolvedRunPreference> {
  const chain = preferenceScopeChain(input.scope);
  const rows = await input.store.listRunPreferences(chain);
  const byKey = new Map<string, RunPreferenceRecord>();
  for (const row of rows) {
    const key = rowKeyOf(row);
    if (key !== undefined) byKey.set(key, row);
  }
  const layers = chain.map((scope) => ({ scope, row: byKey.get(keyOf(scope)) }));

  let agent: AgentName | undefined;
  let agentSource: PreferenceFieldSource | undefined;
  const explicitAgent = nonBlank(input.explicit?.agent);
  if (explicitAgent !== undefined && isAgentName(explicitAgent)) {
    agent = explicitAgent;
    agentSource = { source: "explicit" };
  } else {
    for (const { scope, row } of layers) {
      const candidate = nonBlank(row?.defaultAgent);
      if (candidate !== undefined && isAgentName(candidate)) {
        agent = candidate;
        agentSource = sourceOf(scope);
        break;
      }
    }
  }
  if (agent === undefined) {
    if (input.fallbackAgent === undefined) {
      throw new PreferenceResolutionError("no_default_agent", "no run preference layer supplies a default agent");
    }
    agent = input.fallbackAgent;
    agentSource = { source: "deployment" };
  }

  const resolveField = (
    field: "model" | "effort",
  ): { value?: string; source?: PreferenceFieldSource } => {
    const explicitValue = nonBlank(input.explicit?.[field]);
    if (explicitValue !== undefined) return { value: explicitValue, source: { source: "explicit" } };
    for (const { scope, row } of layers) {
      const value = nonBlank(row?.perAgent?.[agent]?.[field]);
      if (value !== undefined) return { value, source: sourceOf(scope) };
    }
    return {};
  };

  const model = resolveField("model");
  const effort = resolveField("effort");

  return {
    agent,
    model: model.value,
    effort: effort.value,
    agentSource: agentSource as PreferenceFieldSource,
    modelSource: model.source,
    effortSource: effort.source,
    chain,
  };
}

function readStringField(source: unknown, key: string): string | undefined {
  if (typeof source !== "object" || source === null || Array.isArray(source)) return undefined;
  return nonBlank((source as Record<string, unknown>)[key]);
}

/**
 * rerun / approve adaptation: the source task's agent is the explicit choice,
 * `model` / `effort` are inherited from `payload.providerRequest`. That object
 * carries neither field until P2-2 extends `ProviderLaunchRequest`, so both
 * reads tolerate absence throughout.
 *
 * Inheritance stops when the caller switches agent (`POST /rerun` with a
 * different `agent`): a model id is only meaningful to the CLI it was chosen
 * for, and an explicit layer wins over every preference row, so carrying it
 * over would both break the run and hide the user's own preference for the new
 * agent. Values passed in `overrides` are the caller's own choice and stay.
 */
export function explicitFromSourceTask(
  sourceTask: { agent?: unknown; payload?: unknown },
  overrides?: ExplicitRunPreference,
): ExplicitRunPreference {
  const explicit: ExplicitRunPreference = {};

  const sourceAgent = sourceTask.agent;
  const agent = overrides?.agent ?? sourceAgent;
  if (isAgentName(agent)) explicit.agent = agent;

  const sameAgent = isAgentName(sourceAgent) ? agent === sourceAgent : true;

  const payload = sourceTask.payload;
  const providerRequest =
    sameAgent && typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).providerRequest
      : undefined;

  const model = nonBlank(overrides?.model) ?? readStringField(providerRequest, "model");
  if (model !== undefined) explicit.model = model;

  const effort = nonBlank(overrides?.effort) ?? readStringField(providerRequest, "effort");
  if (effort !== undefined) explicit.effort = effort;

  return explicit;
}
