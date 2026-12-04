/**
 * The agent a project-level task (profile harvest and its history backfill,
 * change notice) runs with.
 *
 * Order: the harvest settings' own `modelOverride.agent` (explicit) → the
 * project's run preference → its group chain, nearest first → the system row
 * → the deployment default (`config.defaultAgent`). Resolved by the same
 * `resolveRunPreference` the review / fix launch preflight and the auto-fix
 * decider use, so the chain is assembled in one place.
 *
 * A preference row CHANGES the agent, as it does for those callers
 * (`obeysPreferredAgent` in task-launch-request.ts). The credential is not
 * chosen here: the worker's credential-scope gate resolves it for the task's agent along the
 * project → group → system bindings, exactly as for a review, and blocks the
 * task (BLOCKED_CREDENTIAL_SCOPE) when that agent has none.
 *
 * Model and effort are not decided here either: at launch
 * `launchPreferenceFromTask` walks the same chain keyed by this agent, with
 * the harvest's `modelOverride.model` as the explicit layer.
 */
import type { AgentName } from "@ci-agent/shared";

import type { AppConfig } from "./config.ts";
import { isAgentName } from "./default-agent.ts";
import {
  groupPathFromProjectPath,
  resolveRunPreference,
  type PreferenceFieldSource,
  type PreferenceResolverStore,
} from "./preference-resolver.ts";

export interface ProjectTaskAgentDeps {
  store: PreferenceResolverStore;
  config: Pick<AppConfig, "defaultAgent">;
  logger?: { warn(obj: object, msg: string): void };
}

export interface ResolvedProjectTaskAgent {
  agent: AgentName;
  /** Where the agent came from; `deployment` = `config.defaultAgent`. */
  source: PreferenceFieldSource;
}

export async function resolveProjectTaskAgent(
  deps: ProjectTaskAgentDeps,
  input: {
    project: { id: number; pathWithNamespace: string };
    /** The harvest settings' `modelOverride.agent`; anything not an agent name is ignored. */
    override?: unknown;
  },
): Promise<ResolvedProjectTaskAgent> {
  if (isAgentName(input.override)) {
    return { agent: input.override, source: { source: "explicit" } };
  }
  const fallback: ResolvedProjectTaskAgent = { agent: deps.config.defaultAgent, source: { source: "deployment" } };
  const groupPath = groupPathFromProjectPath(input.project.pathWithNamespace);
  try {
    const preference = await resolveRunPreference({
      store: deps.store,
      scope: { projectId: String(input.project.id), ...(groupPath !== undefined ? { groupPath } : {}) },
      fallbackAgent: deps.config.defaultAgent,
    });
    return { agent: preference.agent, source: preference.agentSource };
  } catch (error) {
    // Fail-open like the launch preflight: a preference outage costs the
    // layering, never the task.
    deps.logger?.warn({ err: error instanceof Error ? error.message : String(error), projectId: input.project.id }, "project task agent preference resolution failed; using the deployment default agent");
    return fallback;
  }
}
