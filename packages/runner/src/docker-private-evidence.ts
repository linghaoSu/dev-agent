import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { lstat } from "node:fs/promises";
import { createTaskRedactor } from "@ci-agent/shared";
import type { DockerCodexAccessSnapshot } from "./agent-runner.ts";
import { codexEvidenceAnswer } from "./agents/codex.ts";
import { buildCodexEvidenceCommand } from "./commands.ts";

const workspace = "/tmp/evidence";
const home = "/tmp/codex-home";
const maxOutput = 1024 * 1024;
const controlTimeout = 15_000;
const privateAttemptLabel = "io.dev-agent.private-question.attempt";
const localDocker = { host: "unix:///var/run/docker.sock" } as const;

export async function localPrivateDockerEngineId(): Promise<string> {
  async function probe() {
    const id = await docker(["info", "--format", "{{.ID}}"], { ...localDocker, timeout: 3000, stage: "private Engine identity" });
    if (!/^[a-zA-Z0-9:_-]{16,128}$/.test(id)) throw new Error("Private Docker Engine identity unavailable");
    return id;
  }
  // This read precedes the Task claim and has no side effects.
  return probe().catch(() => probe());
}

export async function removePrivateDockerQuestionAttempt(attemptId: string, containerId?: string): Promise<boolean> {
  if (!/^[a-f0-9]{32}$/.test(attemptId) || (containerId && !/^[a-f0-9]{64}$/.test(containerId))) return false;
  async function matchingContainers() {
    const result = await docker(["ps", "-aq", "--no-trunc", "--filter", `label=${privateAttemptLabel}=${attemptId}`],
      { ...localDocker, stage: "private attempt lookup" });
    return result ? result.split("\n") : [];
  }
  const ids = await matchingContainers();
  if (ids.length > 1 || ids.some(id => !/^[a-f0-9]{64}$/.test(id) || (containerId && id !== containerId))) return false;
  if (ids[0]) await docker(["rm", "-f", ids[0]], { ...localDocker, stage: "private attempt cleanup" });
  if (containerId && await docker(["ps", "-aq", "--no-trunc", "--filter", `id=${containerId}`],
    { ...localDocker, stage: "private container absence" })) return false;
  return (await matchingContainers()).length === 0;
}

type EvidenceDockerRuntime = {
  /** Trusted image ID from the server composition. */
  image: string;
  dockerHost?: "unix:///var/run/docker.sock";
} & (
  | { nativeOAuth: {
      socketPath: string;
      readSocketPath?: string;
      authorize(identity: Readonly<DockerPrivateEvidenceIdentity>, signal: AbortSignal):
        Promise<(DockerCodexAccessSnapshot & { revoke(): Promise<void> }) | null>;
    }; stateless?: never; authorizeResponses?: never }
  | ({ nativeOAuth?: never; authorizeResponses(identity: Readonly<DockerPrivateEvidenceIdentity>, signal: AbortSignal):
        Promise<DockerPrivateResponsesGrant | null> } & (
      { network: string; responsesBaseUrl: string; stateless?: never } | { stateless: { socketPath: string; model: string; stream?: true } }))
);

type ExecutionGrant = { prefix?: string; secrets: readonly string[]; revoke(): Promise<void> };

interface DockerPrivateResponsesGrant {
  /** Short-lived relay bearer, never an upstream or normal task credential. */
  bearer: string;
  revoke(): Promise<void>;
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
  constructor(readonly receipt: DockerPrivateEvidenceFailureReceipt, readonly timedOut = false) {
    super("Private Docker evidence did not complete");
  }
}

function docker(args: string[], options: {
  stage: string;
  signal?: AbortSignal;
  timeout?: number;
  stdin?: string;
  host?: EvidenceDockerRuntime["dockerHost"];
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const dockerArgs = options.host ? ["--host", options.host, ...args] : args;
    const child = execFile("docker", dockerArgs, {
      ...(options.host ? { env: { ...process.env, DOCKER_HOST: options.host, DOCKER_CONTEXT: undefined } } : {}),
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

/** The ambient Docker CLI must use the same local endpoint as the pinned driver. */
export function permitsDefaultLocalDockerEndpoint(): boolean {
  const { DOCKER_HOST, DOCKER_CONTEXT } = process.env;
  return (!DOCKER_HOST || DOCKER_HOST === localDocker.host) && (!DOCKER_CONTEXT || DOCKER_CONTEXT === "default");
}

export async function inspectPrivateDockerQuestionImage(image: string, nativeOAuth = false): Promise<string | undefined> {
  const { host } = localDocker;
  if (!permitsDefaultLocalDockerEndpoint()) return;
  try {
    if (!(await lstat("/var/run/docker.sock")).isSocket() ||
        await docker(["context", "show"], { stage: "local context", timeout: 3000 }) !== "default") return;
    const format = '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "io.dev-agent.private-question.responses"}}' +
      (nativeOAuth ? ' {{index .Config.Labels "io.dev-agent.native-codex-peer"}} {{index .Config.Labels "io.dev-agent.codex-cli.version"}} {{index .Config.Labels "io.dev-agent.private-question.reads"}}' : "");
    const value = await docker(["image", "inspect", "--format", format, "--", image], { host, stage: "local image", timeout: 3000 });
    const supported = nativeOAuth
      ? /^(sha256:[0-9a-f]{64}) linux\/(?:arm64|amd64) 1 2 \d+\.\d+\.\d+ 1$/
      : /^(sha256:[0-9a-f]{64}) linux\/(?:arm64|amd64) 1$/;
    return supported.exec(value)?.[1];
  } catch {
    return undefined;
  }
}

async function withControlDeadline<T>(
  signal: AbortSignal | undefined,
  action: (bounded: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = AbortSignal.timeout(controlTimeout);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let rejectControl!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_resolve, reject) => { rejectControl = reject; });
  const onAbort = addAbortListener(bounded, () => rejectControl(bounded.reason));
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        bounded.throwIfAborted();
        return action(bounded);
      }),
      interrupted,
    ]);
  } finally {
    onAbort[Symbol.dispose]();
  }
}

/** Execute one already authorized and rendered question. Callers receive no
 * raw transcript and must separately authorize the result before publishing. */
export async function runDockerPrivateEvidence(runtime: EvidenceDockerRuntime, input: {
  taskId: string;
  attemptId: string;
  prompt: string;
  images?: readonly { mimeType: "image/png" | "image/jpeg" | "image/webp"; data: string }[];
  timeoutMs: number;
  signal?: AbortSignal;
  // The caller must atomically bind this inert container to the running Task.
  // Rejection or a lost reply never authorizes starting it.
  claimContainer(identity: Readonly<DockerPrivateEvidenceIdentity>): Promise<boolean>;
}): Promise<DockerPrivateEvidenceResult> {
  const imageId = runtime.image;
  const runDocker = (args: string[], options: Parameters<typeof docker>[1]) =>
    docker(args, { ...options, host: runtime.dockerHost });
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId) ||
      ![input.taskId, input.attemptId].every(id => /^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
      !input.prompt.trim() || Buffer.byteLength(input.prompt) > 128 * 1024 ||
      !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 120_000) {
    throw new Error("Invalid private Docker evidence configuration");
  }
  const signal = input.signal;
  signal?.throwIfAborted();
  let transportArgs: string[];
  let executionArgs: string[];
  const images = input.images ?? [];
  if (images.length && !runtime.nativeOAuth) throw new Error("Only native OAuth accepts local image files");
  if (runtime.nativeOAuth) {
    const { socketPath, readSocketPath } = runtime.nativeOAuth;
    if (!runtime.dockerHost || !/^\/[A-Za-z0-9_./-]+$/.test(socketPath) || !await lstat(socketPath).then(info => info.isSocket(), () => false)) {
      throw new Error("Invalid native Docker evidence socket");
    }
    transportArgs = ["--network", "none", "--mount", `type=bind,source=${socketPath},target=/run/ci-agent-codex-oauth.sock,readonly`];
    if (readSocketPath) {
      if (!/^\/[A-Za-z0-9_./-]+$/.test(readSocketPath) || !await lstat(readSocketPath).then(info => info.isSocket(), () => false)) {
        throw new Error("Invalid native question read socket");
      }
      transportArgs.push("--mount", `type=bind,source=${readSocketPath},target=/run/private-reads.sock,readonly`);
    }
    const [cli, ...args] = buildCodexEvidenceCommand({ executable: "/usr/local/bin/codex", workspace });
    // The host has checked the image hashes. Only fixed paths reach argv, with bytes on stdin into tmpfs.
    const paths = images.map((image, index) => "/tmp/evidence/image-" + index +
      (image.mimeType === "image/png" ? ".png" : image.mimeType === "image/jpeg" ? ".jpg" : ".webp"));
    if (paths.length) args.splice(-1, 0, ...paths.flatMap(file => ["--image", file]));
    executionArgs = ["/bin/sh", "-c", ["set -eu", 'umask 077; mkdir -p "$CODEX_HOME" /tmp/evidence',
      'IFS= read -r auth', 'printf "%s\\n" "$auth" > "$CODEX_HOME/auth.json"', "unset auth",
      ...paths.map(file => `IFS= read -r image; printf '%s' "$image" | base64 -d > "${file}"; unset image`),
      'exec "$@"'].join("\n"),
      "native-evidence", "/usr/local/bin/node", "/opt/ci-agent/codex-responses-loopback.mjs", "--oauth-connect",
      ...(readSocketPath ? ["/usr/local/bin/node", "/opt/ci-agent/private-question-native.mjs"] : []), cli!,
      "-c", "cli_auth_credentials_store=file", "-c", "tools.update_plan.enabled=false", "-c", "features.code_mode=false",
      "-c", "include_environment_context=false", ...args];
  } else if (runtime.stateless) {
    const { socketPath, model } = runtime.stateless;
    if (!/^\/[A-Za-z0-9_./-]+$/.test(socketPath) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(model) ||
        !await lstat(socketPath).then(info => info.isSocket(), () => false)) {
      throw new Error("Invalid private Docker evidence socket or model");
    }
    transportArgs = ["--network", "none", "--mount",
      `type=bind,source=${socketPath},target=/run/private-evidence.sock,readonly`];
    executionArgs = ["/usr/local/bin/node", "/opt/ci-agent/private-evidence-responses.mjs", model, ...(runtime.stateless.stream ? ["--stream"] : [])];
  } else {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(runtime.network)) throw new Error("Invalid private Docker evidence network");
    let endpoint: URL;
    try {
      endpoint = new URL(runtime.responsesBaseUrl);
      if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
          endpoint.pathname !== "/v1" || endpoint.search || endpoint.hash ||
          !/^[a-z0-9][a-z0-9.-]*$/.test(endpoint.hostname)) throw new Error();
    } catch {
      throw new Error("Invalid private Docker evidence endpoint");
    }
    const network = await runDocker(["network", "inspect", "--format", "{{.Id}} {{.Driver}} {{.Internal}}", runtime.network],
      { stage: "network inspection", signal });
    const networkId = /^([a-f0-9]{64}) bridge true$/.exec(network)?.[1];
    if (!networkId) throw new Error("Private Docker evidence requires an internal bridge");
    const [cli, ...args] = buildCodexEvidenceCommand({ executable: "/usr/local/bin/codex", workspace });
    transportArgs = ["--network", networkId];
    executionArgs = [
      "/bin/sh", "-c",
      `umask 077; mkdir -p "$CODEX_HOME" "${workspace}" && cd "${workspace}" && IFS= read -r OPENAI_API_KEY || exit 1; export OPENAI_API_KEY; node -e 'require("node:fs").writeFileSync(process.env.CODEX_HOME + "/auth.json", JSON.stringify({OPENAI_API_KEY: process.env.OPENAI_API_KEY}), {mode: 0o600})' && unset OPENAI_API_KEY && exec "$@"`,
      "private-evidence", cli!, "-c", "cli_auth_credentials_store=file", "-c", `openai_base_url=${endpoint.href}`, ...args,
    ];
  }

  const name = `dev-agent-private-evidence-${randomUUID()}`;
  let containerId: string | undefined;
  let claimedIdentity: DockerPrivateEvidenceIdentity | undefined;
  let answer: string | undefined;
  let executionTimeout: AbortSignal | undefined;
  let timedOut = false;
  const authorization: { grant?: ExecutionGrant } = {};
  let grantUnconfirmed = false;
  try {
    const id = await runDocker([
      "create", "--name", name, "--interactive", "--pull", "never", ...transportArgs,
      ...((runtime.nativeOAuth || runtime.stateless) && runtime.dockerHost ? ["--label", `${privateAttemptLabel}=${input.attemptId}`] : []),
      "--user", "0:0",
      "--log-driver", "none",
      "--pids-limit", "128", "--memory", "768m", "--cpus", "1",
      "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777",
      "--entrypoint", "/usr/bin/env", imageId,
      "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", `HOME=${home}`, `CODEX_HOME=${home}/.codex`,
      ...executionArgs,
    ], { stage: "container creation", signal });
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid private Docker container receipt");
    containerId = id;
    const identity: DockerPrivateEvidenceIdentity = {
      backend: "docker", taskId: input.taskId, attemptId: input.attemptId,
      inputSha256: createHash("sha256").update(input.prompt).digest("hex"),
      imageId, containerId: id,
    };
    signal?.throwIfAborted();
    try {
      const claimed = await withControlDeadline(signal, () => input.claimContainer(Object.freeze(identity)));
      if (claimed !== true) throw new Error("Claim refused");
    } catch {
      // A late database claim never authorizes starting this invocation.
      throw new Error("Private Docker evidence claim is unconfirmed");
    }
    claimedIdentity = identity;
    grantUnconfirmed = true;
    await withControlDeadline(signal, async bounded => {
      let issued: ExecutionGrant | undefined;
      if (runtime.nativeOAuth) {
        const snapshot = await runtime.nativeOAuth.authorize(identity, bounded);
        if (snapshot) issued = { prefix: snapshot.authJson && !/[\r\n]/.test(snapshot.authJson) && Buffer.byteLength(snapshot.authJson) <= 64 * 1024
          ? snapshot.authJson : undefined, secrets: snapshot.secrets, revoke: () => snapshot.revoke() };
      } else {
        const relay = await runtime.authorizeResponses(identity, bounded);
        if (relay) issued = { prefix: /^[!-~]{1,4096}$/.test(relay.bearer) ? relay.bearer : undefined,
          secrets: [relay.bearer], revoke: () => relay.revoke() };
      }
      if (bounded.aborted) {
        // The relay may finish issuing after cancellation. Never pass its bearer
        // to Docker, even if revocation itself cannot be confirmed.
        await issued?.revoke();
        return;
      }
      // Transfer ownership before resolving the race. An abort can win even
      // after this callback has received the bearer. The finally owns revocation.
      if (issued) authorization.grant = issued;
    });
    grantUnconfirmed = false;
    signal?.throwIfAborted();
    const grant = authorization.grant;
    if (!grant?.prefix) {
      throw new Error("Private Docker evidence authorization was refused");
    }
    // A single execution timer distinguishes a timeout from cancellation or an early CLI exit.
    executionTimeout = AbortSignal.timeout(input.timeoutMs);
    const stdout = await runDocker(["start", "--attach", "--interactive", id], {
      stage: "evidence execution", timeout: 0, signal: signal ? AbortSignal.any([signal, executionTimeout]) : executionTimeout,
      stdin: [grant.prefix, ...images.map(image => image.data), input.prompt].join("\n"),
    });
    executionTimeout = undefined;
    const status = await runDocker(["container", "inspect", "--format", "{{.Id}} {{.State.Status}} {{.State.ExitCode}}", id],
      { stage: "exit inspection", signal });
    if (status !== `${id} exited 0`) throw new Error("Private Docker evidence lacks a successful exit");
    const output = runtime.stateless ? stdout : codexEvidenceAnswer(stdout);
    const safe = output && createTaskRedactor({ secrets: grant.secrets }).redact(output).trim();
    if (!safe || safe.length > 24_000) throw new Error("Private Docker evidence has no bounded answer");
    answer = safe;
  } catch (error) {
    if (!claimedIdentity) throw error;
    timedOut = executionTimeout?.aborted === true && !signal?.aborted;
    // An acknowledged claim can become terminal only after its exact container
    // is removed below. Never include native stdout/stderr in the failure.
  } finally {
    try {
      // The random name reconciles an interrupted create with no returned ID.
      if (containerId) {
        if (await runDocker(["rm", "-f", containerId], { stage: "container removal" }) !== containerId) {
          throw new Error("Private Docker evidence container removal is unconfirmed");
        }
      } else {
        await runDocker(["rm", "-f", name], { stage: "unconfirmed container removal" }).catch(() => undefined);
      }
    } finally {
      const issued = authorization.grant;
      if (issued) {
        try {
          await withControlDeadline(undefined, () => issued.revoke());
        } catch {
          throw new Error("Private Docker evidence grant revocation is unconfirmed");
        }
      }
    }
  }
  if (grantUnconfirmed) throw new Error("Private Docker evidence grant is unconfirmed");
  if (!claimedIdentity) throw new Error("Private Docker evidence claim is unconfirmed");
  if (!answer || signal?.aborted) throw new DockerPrivateEvidenceFailedError({ ...claimedIdentity, outcome: "failed", removed: true }, timedOut);
  return { answer, receipt: { ...claimedIdentity, exitCode: 0, removed: true } };
}
