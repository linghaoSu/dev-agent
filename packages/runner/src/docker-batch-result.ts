import { execFile } from "node:child_process";
import { promisify } from "node:util";

const docker = promisify(execFile);
const OUTPUT_BYTES = 8 * 1024 * 1024;
const FULL_ID = /^[a-f0-9]{64}$/u;
const ATTEMPT_LABEL = "io.dev-agent.batch-attempt";

export interface DockerBatchObservation {
  containerId: string;
  imageId: string;
  attempt: string;
  /** Docker's StartedAt saved after observing the exact launch. */
  startedAt: string;
}

interface ContainerState {
  Id?: string;
  Image?: string;
  Config?: { Tty?: boolean; Labels?: Record<string, string> };
  HostConfig?: {
    AutoRemove?: boolean;
    RestartPolicy?: { Name?: string };
    LogConfig?: { Type?: string; Config?: Record<string, string> };
  };
  RestartCount?: number;
  State?: { Status?: string; StartedAt?: string; FinishedAt?: string; ExitCode?: number };
}

export interface DockerBatchResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
  finishedAt: string;
}

function observedTimestamp(value: string | undefined): value is string {
  return typeof value === "string" && Date.parse(value) > 0;
}

async function inspect(binding: DockerBatchObservation): Promise<NonNullable<ContainerState["State"]>> {
  const answer = await docker("docker", ["container", "inspect", binding.containerId], {
    encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024,
  }).catch(() => { throw new Error("Docker batch identity is unavailable"); });
  const containers: ContainerState[] = JSON.parse(answer.stdout);
  const container = containers[0];
  const host = container?.HostConfig;
  const logs = host?.LogConfig;
  if (containers.length !== 1 || container?.Id !== binding.containerId || container.Image !== binding.imageId ||
      container.Config?.Labels?.[ATTEMPT_LABEL] !== binding.attempt || container.Config?.Tty !== false ||
      container.RestartCount !== 0 || host?.AutoRemove !== false ||
      !["", "no"].includes(host.RestartPolicy?.Name ?? "unknown") ||
      logs?.Type !== "json-file" || logs.Config?.["max-size"] !== undefined || logs.Config?.mode !== "blocking" ||
      !container.State || container.State.StartedAt !== binding.startedAt) {
    throw new Error("Docker batch identity or complete log retention is unconfirmed");
  }
  return container.State;
}

/** Reads a known, finished one-shot container. Running work remains pending.
 * The caller supplies the durable owner check and must fence its later writes.
 * This bounds reads. The launcher must independently control daemon log storage.
 */
export async function readDockerBatchResult(binding: DockerBatchObservation, assertHeld: () => Promise<void>): Promise<DockerBatchResult | undefined> {
  if (!FULL_ID.test(binding.containerId) || !/^sha256:[a-f0-9]{64}$/u.test(binding.imageId) ||
      !/^[a-zA-Z0-9_-]{1,128}$/u.test(binding.attempt) || !observedTimestamp(binding.startedAt)) {
    throw new Error("Docker batch requires its full launch identity");
  }
  await assertHeld();
  const state = await inspect(binding);
  if (state.Status === "running") return undefined;
  if (state.Status !== "exited" || !observedTimestamp(state.FinishedAt) ||
      typeof state.ExitCode !== "number" || !Number.isInteger(state.ExitCode) || state.ExitCode < 0 || state.ExitCode > 255) {
    throw new Error("Docker batch exit is unconfirmed");
  }
  const output = await docker("docker", ["container", "logs", binding.containerId], {
    encoding: "buffer", timeout: 10_000, maxBuffer: OUTPUT_BYTES,
  }).catch(() => { throw new Error("Docker batch output is unavailable or exceeds its read budget"); });
  if (output.stdout.length + output.stderr.length > OUTPUT_BYTES) throw new Error("Docker batch output exceeds its read budget");
  const after = await inspect(binding);
  if (after.Status !== "exited" || after.ExitCode !== state.ExitCode || after.FinishedAt !== state.FinishedAt) {
    throw new Error("Docker batch exit changed while reading output");
  }
  await assertHeld();
  return { ...output, exitCode: state.ExitCode, finishedAt: state.FinishedAt };
}
