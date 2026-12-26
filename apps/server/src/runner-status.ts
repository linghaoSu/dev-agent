import { configuredAgents, codingAgentAddon } from "./coding-agent-addons.ts";
import { runnerImageForAgent } from "./runner-options.ts";
import type { AddonLoginMethod } from "@ci-agent/shared";
import type { AgentName, Task } from "@ci-agent/shared";

import type { AppConfig } from "./config.ts";
import type { DefaultAgentState } from "./default-agent.ts";

export const RUNNER_AGENTS: readonly AgentName[] = ["codex", "claude", "opencode"];

const DISPLAY_NAMES: Record<AgentName, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "opencode",
};

/**
 * `active` — this runner is the default agent or currently has in-flight work.
 * `idle`   — schedulable, but nothing is using it right now.
 *
 * The design's "运行中 / 待启用" maps onto these two. There is no third
 * "not installed" state: the runner image (docker/runner.Dockerfile) installs
 * the codex, claude and opencode CLIs together, so every agent listed here is
 * schedulable on the default image. An operator who swaps in a custom
 * `RUNNER_IMAGE` owns keeping all four present.
 */
export type RunnerState = "active" | "idle";

export interface RunnerStatus {
  id: AgentName;
  displayName: string;
  login?: AddonLoginMethod[];
  state: RunnerState;
  isDefault: boolean;
  /** In-flight (PENDING or RUNNING) tasks currently assigned to this runner. */
  activeTaskCount: number;
  /**
   * CLI version reported by the deployment, e.g. "0.42.1". Null when the
   * deployment injected no version — never guessed from the image tag, which
   * is frequently a floating tag like "latest".
   */
  version: string | null;
  image: string;
}

export interface RunnerStatusResponse {
  runners: RunnerStatus[];
  defaultAgent: AgentName;
  /**
   * Where `defaultAgent` comes from and whether the console may change it.
   * Absent when the app was built without a `DefaultAgentSelection` (tests).
   */
  defaultAgentSelection?: DefaultAgentState;
  /** Whether the caller may `PUT /api/runners/default`. */
  readOnly: boolean;
}

type RunnerTask = Pick<Task, "agent" | "status">;

const IN_FLIGHT_STATUSES = new Set(["PENDING", "RUNNING"]);

/**
 * Builds the read-only runner overview.
 *
 * Versions come exclusively from configuration (see `runnerVersions` in
 * config.ts) rather than from probing containers: an HTTP handler must not
 * shell out to `docker exec` on the request path — it would add seconds of
 * latency, require the docker socket in the API process, and fail entirely
 * when no runner container happens to be alive. The deployment that builds
 * the image already knows the pinned CLI versions and injects them.
 */
export function getRunnerStatuses(
  config: AppConfig,
  tasks: RunnerTask[] = [],
  options: { defaultAgentSelection?: DefaultAgentState; readOnly?: boolean } = {},
): RunnerStatusResponse {
  const activeCounts = new Map<string, number>();
  for (const task of tasks) {
    if (IN_FLIGHT_STATUSES.has(task.status)) {
      activeCounts.set(task.agent, (activeCounts.get(task.agent) ?? 0) + 1);
    }
  }

  return {
    defaultAgent: config.defaultAgent,
    ...(options.defaultAgentSelection ? { defaultAgentSelection: options.defaultAgentSelection } : {}),
    readOnly: options.readOnly ?? true,
    runners: configuredAgents(config).map((id) => {
      const addon = codingAgentAddon(config, id);
      const activeTaskCount = activeCounts.get(id) ?? 0;
      const isDefault = config.defaultAgent === id;
      return {
        id,
        displayName: addon?.displayName ?? DISPLAY_NAMES[id],
        ...(addon ? { login: addon.login } : {}),
        state: isDefault || activeTaskCount > 0 ? "active" : "idle",
        isDefault,
        activeTaskCount,
        version: config.runnerVersions?.[id] ?? null,
        image: runnerImageForAgent(config, id),
      };
    }),
  };
}
