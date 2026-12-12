import { DockerAgentRunner, type AgentRunner, type RunnerBackend } from "@ci-agent/runner";

export function createAgentRunner(backend: RunnerBackend = "docker"): AgentRunner {
  if (backend === "docker") return new DockerAgentRunner();
  throw new Error(`RUNNER_BACKEND=${backend} is not implemented yet; unset it to use the docker backend`);
}
