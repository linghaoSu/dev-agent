import { DockerAgentRunner, type AgentRunner, type RunnerBackend } from "@ci-agent/runner";

/**
 * Builds the agent runner for the configured backend. `docker` — the compose
 * deployment — stays the default. AX is assembled separately with durable
 * store/guest dependencies; `sandbox` remains unimplemented.
 */
export function createAgentRunner(backend: RunnerBackend = "docker"): AgentRunner {
  if (backend === "docker") return new DockerAgentRunner();
  if (backend === "ax") throw new Error("RUNNER_BACKEND=ax requires createAxBackend with its durable store and guest route");
  throw new Error(`RUNNER_BACKEND=${backend} is not implemented yet; unset it to use the docker backend`);
}
