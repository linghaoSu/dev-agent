import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { createTaskRedactor, finalAssistantMessage, parseAgentTranscript } from "@ci-agent/shared";
import { buildCodexEvidenceCommand } from "./commands.ts";

const workspace = "/tmp/evidence";
const home = "/tmp/codex-home";
const maxOutput = 1024 * 1024;
const controlTimeout = 15_000;

interface EvidenceDockerRuntime {
  /** Trusted image ID and dedicated internal bridge from the server composition. */
  image: string;
  network: string;
  responsesBaseUrl: string;
  /** Scoped separately from the normal runner's credential mounts and provider configuration. */
  apiKey: string;
}

export interface DockerPrivateEvidenceIdentity {
  backend: "docker";
  taskId: string;
  attemptId: string;
  inputSha256: string;
  imageId: string;
  containerId: string;
}

export interface DockerPrivateEvidenceResult {
  answer: string;
  receipt: DockerPrivateEvidenceIdentity & { exitCode: 0; removed: true };
}

export type DockerPrivateEvidenceFailureReceipt =
  DockerPrivateEvidenceIdentity & { outcome: "failed"; removed: true };

export class DockerPrivateEvidenceFailedError extends Error {
  constructor(readonly receipt: DockerPrivateEvidenceFailureReceipt) {
    super("Private Docker evidence did not complete");
  }
}

function docker(args: string[], options: {
  stage: string;
  signal?: AbortSignal;
  timeout?: number;
  stdin?: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("docker", args, {
      signal: options.signal,
      timeout: options.timeout ?? controlTimeout,
      maxBuffer: maxOutput,
    }, (error, stdout) => {
      if (error) reject(new Error(`Private Docker evidence failed at ${options.stage}`));
      else resolve(stdout.trim());
    });
    // Early process exit may close the pipe before the private inputs finish.
    // Report only the Docker stage, never process stdout, stderr or request data.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.stdin);
  });
}

/** Execute one already authorized and rendered question. Callers receive no
 * raw transcript and must separately authorize the result before publishing. */
export async function runDockerPrivateEvidence(runtime: EvidenceDockerRuntime, input: {
  taskId: string;
  attemptId: string;
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  // The caller must atomically bind this inert container to the running Task.
  // Rejection or a lost reply never authorizes starting it.
  claimContainer(identity: Readonly<DockerPrivateEvidenceIdentity>): Promise<boolean>;
}): Promise<DockerPrivateEvidenceResult> {
  const imageId = runtime.image;
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(runtime.network) ||
      !/^[!-~]{1,4096}$/.test(runtime.apiKey) ||
      ![input.taskId, input.attemptId].every(id => /^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
      !input.prompt.trim() || Buffer.byteLength(input.prompt) > 128 * 1024 ||
      !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 120_000) {
    throw new Error("Invalid private Docker evidence configuration");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(runtime.responsesBaseUrl);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
        endpoint.pathname !== "/v1" || endpoint.search || endpoint.hash ||
        !/^[a-z0-9][a-z0-9.-]*$/.test(endpoint.hostname)) throw new Error();
  } catch {
    throw new Error("Invalid private Docker evidence endpoint");
  }

  const signal = input.signal;
  signal?.throwIfAborted();
  const network = await docker(["network", "inspect", "--format", "{{.Id}} {{.Driver}} {{.Internal}}", runtime.network],
    { stage: "network inspection", signal });
  const networkId = /^([a-f0-9]{64}) bridge true$/.exec(network)?.[1];
  if (!networkId) throw new Error("Private Docker evidence requires an internal bridge");

  const name = `dev-agent-private-evidence-${randomUUID()}`;
  const [cli, ...args] = buildCodexEvidenceCommand({ executable: "/usr/local/bin/codex", workspace });
  let containerId: string | undefined;
  let claimedIdentity: DockerPrivateEvidenceIdentity | undefined;
  let answer: string | undefined;
  try {
    const id = await docker([
      "create", "--name", name, "--interactive", "--pull", "never", "--network", networkId,
      "--user", "65534:65534", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--log-driver", "none",
      "--pids-limit", "128", "--memory", "768m", "--cpus", "1",
      "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777",
      "--entrypoint", "/usr/bin/env", imageId,
      "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", `HOME=${home}`, `CODEX_HOME=${home}/.codex`,
      "/bin/sh", "-c",
      `umask 077; mkdir -p "$CODEX_HOME" "${workspace}" && cd "${workspace}" && IFS= read -r OPENAI_API_KEY || exit 1; export OPENAI_API_KEY; node -e 'require("node:fs").writeFileSync(process.env.CODEX_HOME + "/auth.json", JSON.stringify({OPENAI_API_KEY: process.env.OPENAI_API_KEY}), {mode: 0o600})' && unset OPENAI_API_KEY && exec "$@"`,
      "private-evidence", cli!, "-c", "cli_auth_credentials_store=file", "-c", `openai_base_url=${endpoint.href}`, ...args,
    ], { stage: "container creation", signal });
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid private Docker container receipt");
    containerId = id;
    const identity: DockerPrivateEvidenceIdentity = {
      backend: "docker", taskId: input.taskId, attemptId: input.attemptId,
      inputSha256: createHash("sha256").update(input.prompt).digest("hex"),
      imageId, containerId: id,
    };
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(controlTimeout);
    const claimSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let rejectClaim!: (reason: unknown) => void;
    const interrupted = new Promise<never>((_resolve, reject) => { rejectClaim = reject; });
    const onAbort = addAbortListener(claimSignal, () => rejectClaim(claimSignal.reason));
    try {
      const claimed = await Promise.race([
        Promise.resolve().then(() => {
          claimSignal.throwIfAborted();
          return input.claimContainer(Object.freeze(identity));
        }),
        interrupted,
      ]);
      if (claimed !== true) throw new Error("Claim refused");
    } catch {
      // A pending callback may commit later. It no longer owns this launch,
      // and only a confirmed claim can yield a terminal execution receipt.
      throw new Error("Private Docker evidence claim is unconfirmed");
    } finally {
      onAbort[Symbol.dispose]();
    }
    claimedIdentity = identity;
    signal?.throwIfAborted();
    const stdout = await docker(["start", "--attach", "--interactive", id], {
      stage: "Codex execution", signal, timeout: input.timeoutMs, stdin: `${runtime.apiKey}\n${input.prompt}`,
    });
    const status = await docker(["container", "inspect", "--format", "{{.Id}} {{.State.Status}} {{.State.ExitCode}}", id],
      { stage: "exit inspection", signal });
    if (status !== `${id} exited 0`) throw new Error("Private Docker evidence lacks a successful exit");
    const output = finalAssistantMessage(parseAgentTranscript(stdout.split("\n").map(message => ({ stream: "stdout" as const, timestamp: "", message }))));
    const safe = output && createTaskRedactor({ secrets: [runtime.apiKey] }).redact(output).trim();
    if (!safe || safe.length > 24_000) throw new Error("Private Docker evidence has no bounded answer");
    answer = safe;
  } catch (error) {
    if (!claimedIdentity) throw error;
    // An acknowledged claim can become terminal only after its exact container
    // is removed below. Never include native stdout/stderr in the failure.
  } finally {
    // The random name is reserved for this invocation. It lets cleanup reconcile
    // an interrupted create even when Docker did not return the new ID.
    if (containerId) {
      if (await docker(["rm", "-f", containerId], { stage: "container removal" }) !== containerId) {
        throw new Error("Private Docker evidence container removal is unconfirmed");
      }
    } else {
      await docker(["rm", "-f", name], { stage: "unconfirmed container removal" }).catch(() => undefined);
    }
  }
  if (!claimedIdentity) throw new Error("Private Docker evidence claim is unconfirmed");
  if (!answer || signal?.aborted) throw new DockerPrivateEvidenceFailedError({ ...claimedIdentity, outcome: "failed", removed: true });
  return { answer, receipt: { ...claimedIdentity, exitCode: 0, removed: true } };
}
