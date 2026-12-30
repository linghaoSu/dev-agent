import { addAbortListener, EventEmitter, once } from "node:events";
import {
  spawn,
  type ChildProcess,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { realpath, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { createSecretRedactor, inertSecretRedactor, type SecretRedactor } from "@ci-agent/shared";
import { isCodingAgentAddon, type AgentName } from "@ci-agent/shared";
import { agentProbeCommand } from "./auth.ts";
import { buildRunnerCommand } from "./commands.ts";
import {
  buildGitLabAuthPreflightRunnerCommand,
  buildInteractiveRunnerCommand,
  buildInteractiveTerminalScript,
  playwrightTaskOwnerArgs,
  runnerTaskPidFile,
  sanitizeIdentifier,
  shellQuote,
  shellQuoteArgs,
} from "./launch-command.ts";
import { dockerPlaywrightEgressMount, startDockerPlaywrightEgress } from "./docker-playwright-egress.ts";
import { DockerInteractivePty } from "./docker-interactive-pty.ts";
import type {
  AgentRunner,
  AuthCheckOptions,
  BatchExecutionOptions,
  DisposableCredentialReservation,
  InteractiveLoginOptions,
  InteractiveSessionOptions,
  PersistentContainerOptions,
  RetainedContainerExecution,
  RunnerEvents,
  RunnerPlaywrightPolicy,
  RunnerVolumeMount,
} from "./agent-runner.ts";

import { InteractiveExecutableUnavailableError, TaskExecutionUnconfirmedError } from "./agent-runner.ts";
import type { DockerNativeCodexTurn } from "./agent-runner.ts";

export { buildGitLabAuthPreflightRunnerCommand, buildInteractiveRunnerCommand, codeGraphPreflightScript, playwrightTaskOwnerArgs } from "./launch-command.ts";
export { InteractiveExecutableUnavailableError } from "./agent-runner.ts";
export type { AuthCheckOptions, InteractiveLoginOptions, InteractiveSessionOptions, PersistentContainerOptions, RunnerEvents } from "./agent-runner.ts";

const RUNNER_AGENT_ENV = "CI_AGENT_RUNNER_AGENT";
const INTERACTIVE_CLEANUP_ATTEMPTS = 3;
const INTERACTIVE_STARTUP_TIMEOUT_MS = 120_000;
const DOCKER_SESSION_OWNER_HEARTBEAT_MS = 10_000;
export const DOCKER_NATIVE_TERMINAL_IMAGE_LABEL = "io.dev-agent.terminal-pty";
export const DOCKER_OWNED_CODEX_PEER_IMAGE_LABEL = "io.dev-agent.native-codex-peer";

export type DockerVolumeMount = RunnerVolumeMount;

export type PlaywrightTaskBrowserPolicy = RunnerPlaywrightPolicy;

/** A host-owned provider socket for a disposable, network-disabled browser task. */
export type DockerProviderTransport = {
  kind: "codex-responses" | "codex-oauth-connect";
  socketPath: string;
};

export interface ExecutePromptOptions extends BatchExecutionOptions {
  providerTransport?: DockerProviderTransport;
  /** @deprecated Use the batch commandConfig input for Codex overrides. */
  codexConfigOverrides?: string[];
  /** @deprecated Use providerTransport with kind "codex-responses". */
  codexResponsesSocket?: string;
  /** @deprecated Use providerTransport with kind "codex-oauth-connect". */
  codexOAuthProxySocket?: string;
  /** @deprecated Use the batch continuation intent. Docker still accepts this field at its launch edge. */
  codexResumeSessionId?: string;
  /** @deprecated Use the batch continuation intent. Docker still accepts this field at its launch edge. */
  codexForkSessionId?: string;
}

/** The name an execution's container / pid file is keyed by. */
function executionNameOf(options: { taskId: string; executionId?: string }): string {
  return options.executionId || options.taskId;
}

interface RunnerExecutionHandle {
  cancel(reason?: string): void;
}

const RUNNER_CANCEL_GRACE_MS = 2_000;
const PLAYWRIGHT_DOCKER_STOP_SECONDS = 50;
const PLAYWRIGHT_PREVIEW_MOUNT = "/run/ci-agent-playwright-preview";
const PLAYWRIGHT_COMMAND_MOUNT = "/run/ci-agent-playwright-command";
const CODEX_RESPONSES_MOUNT = "/run/ci-agent-codex-responses.sock";
const CODEX_OAUTH_PROXY_MOUNT = "/run/ci-agent-codex-oauth.sock";

export interface DockerExecOptions {
  containerName: string;
  command: string[];
  env?: Record<string, string>;
}

export interface DockerContainerInspection {
  id?: string;
  /** Image reference the container was created from, as written (tag form). */
  image: string;
  /** Immutable image ID (sha256) the container is actually running. */
  imageId?: string;
  state: string;
  mounts: Array<{ source: string; destination: string; readOnly?: boolean }>;
  labels: Record<string, string>;
  env?: Record<string, string>;
  networks?: string[];
}

export interface DockerContainerClient {
  inspectContainer(containerName: string): Promise<DockerContainerInspection | undefined>;
  /** Image ID a reference currently points at locally; undefined when not pulled. */
  resolveImageId?(reference: string): Promise<string | undefined>;
  startContainer(containerName: string): Promise<void>;
  createContainer(options: PersistentContainerOptions): Promise<void>;
  removeContainer(containerName: string): Promise<void>;
}

export type PersistentContainerReusePlan =
  | { action: "create" }
  | { action: "reuse" }
  | { action: "start" }
  | { action: "recreate"; reason: string }
  | { action: "defer"; reason: string }
  | { action: "fail"; reason: string };

export interface RetainedDockerEngine {
  inspectContainer(id: string): Promise<{ Id: string; Image: string; State: { Running: boolean } }>;
  createAttachedExec(id: string, command: readonly string[], env: readonly string[]): Promise<string>;
  inspectExec(id: string): Promise<{ ID: string; ContainerID: string; Running: boolean; ExitCode: number;
    ProcessConfig: { entrypoint: string; arguments: string[] } }>;
  runAttachedOutput(id: string, options: { stdin: string; signal: AbortSignal },
    output: (stream: "stdout" | "stderr", data: Buffer) => void): Promise<void>;
}

type RetainedExecIdentity = Readonly<{
  taskId: string;
  containerId: string;
  imageId: string;
  execId: string;
  commandHash: string;
}>;

export interface BoundRetainedExecCapture {
  available(): Promise<boolean>;
  run(input: {
    identity: RetainedExecIdentity;
    prompt: string;
    redaction: NonNullable<RetainedContainerExecution["receiptRedaction"]>;
    signal: AbortSignal;
    events: RunnerEvents;
  }): Promise<number>;
}

export type ObserveBoundRetainedExec = ((identity: RetainedExecIdentity, redactor?: RetainedContainerExecution["receiptRedactor"]) => {
  observe(source: "stdout" | "stderr", data: Buffer): void;
  complete(exitCode: number): Promise<void>;
} | undefined) & { requiresOriginalRedactor?: boolean };

export class RetainedDockerExecUnconfirmedError extends TaskExecutionUnconfirmedError {
  constructor(detail = "") {
    super(`A previous retained Docker execution is unconfirmed. ${detail}Its workspace was preserved without restarting it.`);
  }
}

const commandHash = (argv: string[]) => createHash("sha256").update(JSON.stringify(argv)).digest("hex");

function assertRetainedExecIdentity(actual: Awaited<ReturnType<RetainedDockerEngine["inspectExec"]>>, bound: RetainedExecIdentity) {
  if (actual.ID !== bound.execId || actual.ContainerID !== bound.containerId ||
      commandHash([actual.ProcessConfig.entrypoint, ...actual.ProcessConfig.arguments]) !== bound.commandHash) {
    throw new RetainedDockerExecUnconfirmedError("The Engine execution identity changed. ");
  }
}

/** Attached EOF can precede the Engine's exit update. Only repeat Inspect, never Start. */
export async function waitForRetainedExecExit(
  engine: Pick<RetainedDockerEngine, "inspectExec">, bound: RetainedExecIdentity, signal: AbortSignal,
): Promise<number> {
  const deadline = Date.now() + 2_000;
  let reason = "";
  for (const pause of [0, 50, 150, 300, 500, 1_000]) {
    if (pause && Date.now() >= deadline) break;
    if (pause) await delay(pause, undefined, { signal });
    signal.throwIfAborted();
    const actual = await engine.inspectExec(bound.execId).catch(() => undefined);
    signal.throwIfAborted();
    if (!actual) {
      reason = "The Engine exit could not be read. ";
      continue;
    }
    assertRetainedExecIdentity(actual, bound);
    if (actual.Running === true) {
      reason = "The Engine still reported the execution running after output ended. ";
      continue;
    }
    if (actual.Running !== false || !Number.isInteger(actual.ExitCode) || actual.ExitCode < 0 || actual.ExitCode > 255) {
      throw new RetainedDockerExecUnconfirmedError("The Engine returned an invalid exit status. ");
    }
    return actual.ExitCode;
  }
  throw new RetainedDockerExecUnconfirmedError(reason);
}

export class DockerAgentRunner implements AgentRunner {
  /** Every running execution per task: several when the task runs agent processes in parallel. */
  private readonly activeExecutions = new Map<string, Set<RunnerExecutionHandle>>();
  /** In-flight `stopPersistentContainer` per container name; see that method. */
  private readonly containerStopQueue = new Map<string, Promise<void>>();

  constructor(
    private readonly runDockerCommand: (args: string[]) => Promise<string> = dockerCommand,
    private readonly retainedEngine?: RetainedDockerEngine,
    private readonly observeBoundRetainedExec?: ObserveBoundRetainedExec,
    private readonly captureBoundRetainedExec?: BoundRetainedExecCapture,
    private readonly cancelSavedRetainedExec?: (taskId: string) => Promise<void>,
  ) {}

  /**
   * What a retained container was launched as — its image, the agent its
   * entrypoint initialised for (`CI_AGENT_RUNNER_AGENT`) — and whether it is
   * currently running (`docker exec` needs that). Undefined when the container
   * does not exist.
   */
  private async engineId() {
    const id = (await this.runDockerCommand(["info", "--format", "{{.ID}}"])).trim();
    if (!/^[a-zA-Z0-9:_-]{16,128}$/.test(id)) throw new Error("Docker Engine identity unavailable");
    return id;
  }

  async inspectMrExecution(bound: RetainedExecIdentity & { containerName: string; engineId: string }, retire = false): Promise<"running" | "stopped" | "unknown"> {
    if (!this.retainedEngine || !bound.engineId || await this.engineId() !== bound.engineId) return "unknown";
    const named = await this.containerLaunch(bound.containerName);
    if (named && named.containerId !== bound.containerId) return "unknown";
    const original = await this.containerLaunch(bound.containerId);
    if (!original) return named ? "unknown" : "stopped";
    if (original.containerId !== bound.containerId || original.imageId !== bound.imageId) return "unknown";
    if (original.running) {
      const exec = await this.retainedEngine.inspectExec(bound.execId);
      assertRetainedExecIdentity(exec, bound);
      if (exec.Running) return "running";
      if (exec.Running !== false || !Number.isInteger(exec.ExitCode) || exec.ExitCode < 0 || exec.ExitCode > 255) return "unknown";
    }
    // Only the caller holding the MR and terminal fences may retire the container.
    if (!retire) return "stopped";
    await this.stopPersistentContainer(bound.containerId);
    return await this.containerLaunch(bound.containerId) ? "unknown" : "stopped";
  }

  async containerLaunch(
    containerName: string,
  ): Promise<{
    image: string;
    imageId?: string;
    containerId?: string;
    agent?: string;
    running: boolean;
    legacyBrowserEnv?: boolean;
    /** `Config.Labels` as inspected. Optional so existing test doubles and callers need no change. */
    labels?: Record<string, string>;
    mountSources?: string[];
  } | undefined> {
    try {
      const result = JSON.parse(await this.runDockerCommand(["container", "inspect", containerName])) as unknown;
      const inspection = Array.isArray(result)
        ? result[0] as {
          Id?: string;
          Image?: string;
          Config?: { Image?: string; Env?: string[]; Labels?: Record<string, string> | null };
          State?: { Status?: string };
          Mounts?: Array<{ Source?: string }>;
        } | undefined
        : undefined;
      if (!inspection) return undefined;
      const env = envMapFromDockerInspection(inspection.Config?.Env ?? []);
      const agent = env[RUNNER_AGENT_ENV];
      const labels = inspection.Config?.Labels;
      return {
        image: inspection.Config?.Image ?? "",
        ...(inspection.Id ? { containerId: inspection.Id } : {}),
        ...(inspection.Image ? { imageId: inspection.Image } : {}),
        running: inspection.State?.Status === "running",
        ...(agent ? { agent } : {}),
        ...(hasLegacyBrowserEnv(env) ? { legacyBrowserEnv: true } : {}),
        // `null` (docker's shape for "no labels") is omitted rather than turned
        // into `{}`: consumers then need one emptiness check, not two.
        ...(labels ? { labels } : {}),
        ...(inspection.Mounts ? { mountSources: inspection.Mounts.flatMap(({ Source }) => Source ? [Source] : []) } : {}),
      };
    } catch (error) {
      if (isContainerNotFoundError(error)) return undefined;
      throw error;
    }
  }

  /** Image ID a reference currently resolves to on this host; undefined when not pulled. */
  async imageId(reference: string): Promise<string | undefined> {
    return resolveLocalImageId(this.runDockerCommand, reference);
  }

  /**
   * An image's `Config.Labels`, for capability probes. `null` (docker's shape
   * for "no labels") becomes `{}`; a missing image becomes `undefined` so the
   * caller can tell "probed, unsupported" from "could not probe".
   */
  async imageLabels(reference: string): Promise<Record<string, string> | undefined> {
    let raw: string;
    try {
      raw = await this.runDockerCommand(["image", "inspect", "--format", "{{json .Config.Labels}}", reference]);
    } catch (error) {
      if (/No such image/i.test(error instanceof Error ? error.message : String(error))) return undefined;
      throw error;
    }
    const parsed = JSON.parse(raw.trim() || "null") as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, string> : {};
  }

  async listRunningContainerMountSources(): Promise<string[]> {
    const containerIds = (await this.runDockerCommand(["ps", "--quiet"]))
      .split(/\s+/)
      .filter(Boolean);
    if (containerIds.length === 0) return [];

    const inspections = (await Promise.all(containerIds.map(async (containerId) => {
      try {
        const result = JSON.parse(await this.runDockerCommand(["inspect", containerId])) as unknown;
        if (!Array.isArray(result)) throw new Error("docker inspect returned a non-array response");
        return result;
      } catch (error) {
        if (isContainerNotFoundError(error)) return [];
        throw error;
      }
    }))).flat();
    return inspections.flatMap((inspection) => {
      if (!inspection || typeof inspection !== "object" || !("Mounts" in inspection)) return [];
      const mounts = inspection.Mounts;
      if (!Array.isArray(mounts)) return [];
      return mounts.flatMap((mount) =>
        mount && typeof mount === "object" && "Source" in mount && typeof mount.Source === "string" && mount.Source
          ? [mount.Source]
          : []
      );
    });
  }

  async checkAuth(options: AuthCheckOptions, events: RunnerEvents): Promise<number> {
    return this.runProbeCommand(options, events, agentProbeCommand({
      kind: "auth", agent: options.agent, executable: options.executables?.[options.agent], live: options.live,
    }));
  }

  /**
   * Prints the agent's model catalog in a throwaway container with the same
   * mounts and env a task would get — the ids depend on which credentials are
   * mounted, so probing anywhere else would list a different catalog.
   */
  async listModels(options: AuthCheckOptions, events: RunnerEvents): Promise<number> {
    return this.runProbeCommand(options, events, agentProbeCommand({
      kind: "models", agent: options.agent, executable: options.executables?.[options.agent],
    }));
  }

  private async runProbeCommand(
    options: AuthCheckOptions,
    events: RunnerEvents,
    command: string[],
  ): Promise<number> {
    if (options.reserveDisposableCredential) {
      if (options.containerName) throw new Error("A disposable credential probe requires its own container");
      const invocation = buildAuthCheckArgs(options, command, true);
      return this.withDisposableCredential(invocation, options.reserveDisposableCredential, `${options.taskId}-auth`, options.abortSignal,
        containerId => this.followProbe(spawnDocker({ args: ["start", "--attach", containerId] }, "ignore"), options, events, true));
    }
    const invocation = options.containerName
      ? buildDockerExecArgs({
          containerName: options.containerName,
          env: options.env,
          command: buildGitLabAuthPreflightRunnerCommand(command, {
            consumePromptStdin: false,
            checkAgentExecutable: true,
            workspace: options.workspaceHostPath ? resolveWorkspaceContainerPath(options) : undefined,
            taskId: options.taskId,
            codegraph: false,
          }),
        })
      : buildAuthCheckArgs(options, command);
    return this.followProbe(spawnDocker(invocation, "ignore"), options, events);
  }

  private followProbe(child: ChildProcessByStdio<null, Readable, Readable>, options: AuthCheckOptions,
    events: RunnerEvents, bound = false): Promise<number> {
    let closed = false;
    let cancelled = false;
    const unregister = this.registerExecution(
      options.taskId,
      {
        cancel: () => {
          if (closed || cancelled) {
            return;
          }
          cancelled = true;
          terminateChildProcess(child, () => closed);
          if (bound) return;
          if (options.containerName) {
            terminateContainerTask(options.containerName, options.taskId);
          } else {
            removeAuthCheckContainer(options.taskId);
          }
        },
      },
      options.abortSignal,
    );
    child.stdout.on("data", (chunk) => events.onStdout(String(chunk)));
    child.stderr.on("data", (chunk) => events.onStderr(String(chunk)));

    return new Promise((resolve, reject) => {
      child.on("error", (error) => {
        closed = true;
        unregister();
        reject(error);
      });
      child.on("close", (code) => {
        closed = true;
        unregister();
        resolve(code ?? 1);
      });
    });
  }

  async executePrompt(options: ExecutePromptOptions, events: RunnerEvents): Promise<number> {
    const browser = options.playwrightBrowser;
    if (!browser?.dockerRelay) {
      if (browser?.preview) throw new Error("Shared preview requires the isolated Docker browser publisher");
      return this.executeDisposablePrompt(options, events);
    }
    options.abortSignal?.throwIfAborted();
    const root = options.env?.BROWSER_TASK_ARTIFACT_DIR;
    if (!root || options.containerName || options.dockerNetwork !== "none") {
      throw new Error("The browser egress relay requires a disposable network-disabled Docker task");
    }
    const relay = await startDockerPlaywrightEgress(root, browser);
    try {
      if (!browser.preview) return await this.executeDisposablePrompt(options, events, relay.socketPath);
      return await this.executeWithBrowserPublisher(options, events, browser, root, relay.socketPath);
    } finally {
      await relay.close();
    }
  }

  private async executeWithBrowserPublisher(
    options: ExecutePromptOptions,
    events: RunnerEvents,
    browser: PlaywrightTaskBrowserPolicy,
    artifactRoot: string,
    egressSocket: string,
  ): Promise<number> {
    const mounts = options.volumeMounts ?? [];
    const preview = mounts.find(mount => mount.destination === PLAYWRIGHT_PREVIEW_MOUNT && mount.readOnly === false);
    if (!preview || !mounts.some(mount => mount.source === artifactRoot && mount.destination === artifactRoot && mount.readOnly === false)) {
      throw new Error("The browser publisher requires separate task frame and artifact mounts");
    }
    const previewRoot = await realpath(preview.source);
    const agentMounts = mounts.filter(mount => mount.destination !== PLAYWRIGHT_PREVIEW_MOUNT);
    const agentSources = [
      ...agentMounts.map(mount => mount.source),
      ...(options.workspaceHostPath ? [options.workspaceHostPath] : []),
    ];
    for (const source of agentSources) {
      const resolved = await realpath(source).catch(() => path.resolve(source));
      const relative = path.relative(resolved, previewRoot);
      if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
        throw new Error("An agent mount overlaps the browser frame source");
      }
    }

    // Only the browser container receives the frame mount and proxy socket.
    // The agent can connect through the read-only command directory and can read artifacts.
    const commands = await mkdtemp(path.join(previewRoot, "commands-"));
    const name = "playwright-browser-" + randomBytes(16).toString("hex");
    try {
      const args = ["run", "--rm", "-i", "--name", name, "--network", "none",
        "--label", "io.dev-agent.playwright.publisher=" + options.taskId,
        "-v", formatVolumeMount({ source: previewRoot, destination: PLAYWRIGHT_PREVIEW_MOUNT, readOnly: false }),
        "-v", formatVolumeMount({ source: commands, destination: PLAYWRIGHT_COMMAND_MOUNT, readOnly: false }),
        "-v", formatVolumeMount({ source: artifactRoot, destination: artifactRoot, readOnly: false }),
        "--mount", `type=bind,source=${egressSocket},target=${dockerPlaywrightEgressMount},readonly`,
        "--entrypoint", "/usr/local/bin/node", options.runnerImage, "/opt/ci-agent/playwright-task-owner.mjs",
        JSON.stringify({ origins: browser.origins, chromiumSandbox: browser.chromiumSandbox,
          recordVideo: browser.recordVideo, taskId: options.taskId, artifactRoot, preview: true, relay: true }),
        "--browser-service"];
      const owner = spawnDocker({ args }, "pipe");
      owner.stdin.on("error", () => {});
      owner.stderr.on("data", chunk => events.onStderr(String(chunk)));
      let exited = false;
      const stopped = new Promise<number>((resolve) => {
        owner.once("error", () => resolve(1));
        owner.once("close", code => { exited = true; resolve(code ?? 1); });
      });
      try {
        const stdout = createInterface({ input: owner.stdout });
        let line: string;
        try {
          const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(options.abortSignal ? [options.abortSignal] : [])]);
          line = await Promise.race([
            once(stdout, "line", { signal }).then(([value]) => String(value)),
            stopped.then(() => { throw new Error("Browser publisher stopped before opening its command socket"); }),
          ]);
        } finally {
          stdout.close();
          owner.stdout.resume();
        }
        const { CI_AGENT_PLAYWRIGHT_SOCKET: socket, CI_AGENT_PLAYWRIGHT_TOKEN: token } = JSON.parse(line);
        if (typeof socket !== "string" || !/^\/run\/ci-agent-playwright-command\/ci-playwright-[A-Za-z0-9]+\/browser\.sock$/.test(socket) ||
            typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
          throw new Error("Browser publisher supplied an invalid command socket");
        }
        const publisherStopped = new AbortController();
        void stopped.then(() => publisherStopped.abort(new Error("Browser publisher exited during the task")));
        const abortSignal = options.abortSignal
          ? AbortSignal.any([options.abortSignal, publisherStopped.signal]) : publisherStopped.signal;
        const exitCode = await this.executeDisposablePrompt({
          ...options, abortSignal,
          env: { ...options.env, CI_AGENT_PLAYWRIGHT_TASK: options.taskId, CI_AGENT_PLAYWRIGHT_SOCKET: socket,
            CI_AGENT_PLAYWRIGHT_TOKEN: token, CI_AGENT_PLAYWRIGHT_ISOLATED: "1" },
          volumeMounts: [
            ...agentMounts.map(mount => mount.destination === artifactRoot ? { ...mount, readOnly: false } : mount),
            { source: commands, destination: PLAYWRIGHT_COMMAND_MOUNT, readOnly: false },
          ],
        }, events, undefined, true);
        publisherStopped.signal.throwIfAborted();
        return exitCode;
      } finally {
        if (!exited) {
          owner.stdin.end();
          await stopPlaywrightContainer(name, () => exited);
          if (!exited) await once(owner, "close", { signal: AbortSignal.timeout(2_000) }).catch(() => undefined);
          if (!exited) {
            owner.kill();
            await this.stopPersistentContainer(name);
            throw new Error("Browser publisher did not confirm shutdown");
          }
        }
        if (exited && await stopped !== 0) throw new Error("Browser publisher did not finalize its recordings");
      }
    } finally {
      await rm(commands, { recursive: true, force: true });
    }
  }

  private async executeDisposablePrompt(
    options: ExecutePromptOptions, events: RunnerEvents, egressSocket?: string, isolatedBrowser = false,
  ): Promise<number> {
    const ownedBrowser = options.playwrightBrowser !== undefined;
    const reserve = options.reserveDisposableCredential;
    if (ownedBrowser || reserve) options.abortSignal?.throwIfAborted();
    // An exact, single-use container name keeps delayed cancellation away from retries.
    const launchOptions = ownedBrowser || reserve ? { ...options,
      executionId: (ownedBrowser ? "playwright-" : "credential-") + randomBytes(16).toString("hex") } : options;
    const name = executionNameOf(launchOptions);
    const invocation = this.buildDockerArgs(launchOptions, "nonInteractive", undefined, egressSocket, isolatedBrowser, Boolean(reserve));
    if (!reserve) return this.followDisposablePrompt(spawnDocker(invocation, "pipe"), options, events, name);

    return this.withDisposableCredential(invocation, reserve, name, options.abortSignal,
      containerId => this.followDisposablePrompt(
        spawnDocker({ args: ["start", "--attach", "--interactive", containerId] }, "pipe"), options, events, containerId,
      ));
  }

  private async withDisposableCredential(invocation: DockerInvocation, reserve: NonNullable<AuthCheckOptions["reserveDisposableCredential"]>,
    name: string, signal: AbortSignal | undefined, follow: (containerId: string) => Promise<number>): Promise<number> {
    const prepared = await this.prepareDisposableCredential(invocation, reserve, name, signal);
    try {
      signal?.throwIfAborted();
      return await follow(prepared.containerId);
    } finally {
      await prepared.retire();
    }
  }

  private async prepareDisposableCredential(invocation: DockerInvocation, reserve: NonNullable<AuthCheckOptions["reserveDisposableCredential"]>,
    name: string, signal?: AbortSignal, leaseOwner?: boolean) {
    signal?.throwIfAborted();
    const engineId = await disposableDockerEngineId();
    const reservation = await reserve(name, engineId);
    let containerId: string | undefined;
    try {
      const created = (await dockerCommand(invocation)).trim();
      if (!/^[a-f0-9]{64}$/.test(created)) throw new Error("Docker did not return the disposable container ID");
      containerId = created;
      const imageId = (await dockerCommand(["container", "inspect", "--format", "{{.Image}}", containerId])).trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error("Docker did not return the disposable image ID");
      signal?.throwIfAborted();
      const identity = { imageId, containerId };
      const bound = leaseOwner ? await reservation.bind(identity, true) : await reservation.bind(identity);
      if (!bound) throw new Error("Disposable Docker credential ownership changed before start");
      const ownsBoundSession = reservation.ownsBoundSession?.bind(reservation, identity);
      const renewBoundSession = reservation.renewBoundSession?.bind(reservation, identity);
      const confirmBoundSessionTurn = reservation.confirmBoundSessionTurn?.bind(reservation, identity);
      return { ...identity, engineId, ownsBoundSession, renewBoundSession, confirmBoundSessionTurn, async retire() {
        if (!await reservation.retire(identity, removeDisposableDockerCredentialContainer)) {
          throw new Error("Disposable Docker credential retirement is unconfirmed");
        }
      } };
    } catch (error) {
      if (containerId) await removeDisposableDockerCredentialContainer(engineId, containerId);
      await reservation.releaseUnbound();
      throw error;
    }
  }

  private followDisposablePrompt(child: ChildProcessWithoutNullStreams, options: ExecutePromptOptions,
    events: RunnerEvents, name: string): Promise<number> {
    const ownedBrowser = options.playwrightBrowser !== undefined;
    let closed = false;
    let cancelled = false;
    const unregister = this.registerExecution(
      options.taskId,
      {
        cancel: () => {
          if (closed || cancelled) {
            return;
          }
          cancelled = true;
          if (ownedBrowser) {
            const stop = () => {
              if (!closed) terminateChildProcess(child, () => closed);
              removeEphemeralContainer(name);
            };
            const watchdog = setTimeout(stop, (PLAYWRIGHT_DOCKER_STOP_SECONDS + 2) * 1000);
            watchdog.unref();
            child.once("close", () => clearTimeout(watchdog));
            void stopPlaywrightContainer(name, () => closed).then(stopped => {
              if (!stopped) {
                clearTimeout(watchdog);
                stop();
              }
            });
          } else {
            terminateChildProcess(child, () => closed);
            removeEphemeralContainer(name);
          }
        },
      },
      options.abortSignal,
    );
    child.stdout.on("data", (chunk) => events.onStdout(String(chunk)));
    child.stderr.on("data", (chunk) => events.onStderr(String(chunk)));
    child.stdin.end(options.prompt);

    return new Promise((resolve, reject) => {
      child.on("error", (error) => {
        closed = true;
        unregister();
        reject(error);
      });
      child.on("close", (code) => {
        closed = true;
        unregister();
        resolve(code ?? 1);
      });
    });
  }

  startInteractive(options: InteractiveSessionOptions & { reserveDisposableCredential?: undefined }): InteractiveProcess;
  startInteractive(options: InteractiveSessionOptions): InteractiveProcess | Promise<InteractiveProcess>;
  startInteractive(options: InteractiveSessionOptions): InteractiveProcess | Promise<InteractiveProcess> {
    const workspace = resolveWorkspaceContainerPath(options);
    const startupMarker = "CI_AGENT_EXEC_" + randomBytes(16).toString("hex");
    const ownedPeer = options.ownedNativeCodexPeer !== undefined;
    if (ownedPeer && (!options.nativeTerminal || options.containerName || !options.reserveDisposableCredential || options.agent !== "codex")) {
      throw new Error("Docker Codex peer requires an owned disposable native terminal");
    }
    if (options.fenceDockerWorkspace && (options.containerName || !options.reserveDisposableCredential)) {
      throw new Error("Docker workspace fencing requires an owned disposable terminal");
    }
    const terminalCommand = options.nativeTerminal ? buildDockerInteractiveRunnerCommand : buildInteractiveRunnerCommand;
    const command = terminalCommand(
      resolveInteractiveAgentCommand(options, workspace),
      workspace, startupMarker,
      { instructionsFor: options.env?.CI_AGENT_SESSION_INSTRUCTIONS ? options.agent : undefined },
    );
    // `secretEnv` reaches only new containers: the exec form
    // runs inside a container whose environment was fixed at creation.
    if (options.containerName && options.reserveDisposableCredential) {
      if (!options.retainedCredentialContainerId) throw new Error("Retained session requires its original Docker container ID");
      return this.startReservedRetainedInteractive(options.retainedCredentialContainerId, options.reserveDisposableCredential,
        command, options.env, startupMarker);
    }
    if (!options.containerName && options.reserveDisposableCredential) {
      const name = "credential-webtty-" + randomBytes(16).toString("hex");
      return this.startReservedInteractive(
        this.buildDockerArgs(options, "interactive", startupMarker, undefined, false, true, name),
        options.reserveDisposableCredential, name, startupMarker, options.abortSignal, ownedPeer, options.captureDockerCodexAccess,
        options.prepareOwnedDockerWorkspace, options.fenceDockerWorkspace,
      );
    }
    const invocation = options.containerName
      ? buildDockerExecArgs({ containerName: options.containerName, env: options.env, command })
      : this.buildDockerArgs(options, "interactive", startupMarker);
    const child = spawnDocker(invocation, "pipe");
    return new InteractiveProcess(
      child,
      options.containerName ? undefined : () => removeInteractiveContainer(options.taskId),
      startupMarker,
    );
  }

  /**
   * A credential login container: `--rm -i`, one credential directory mounted
   * RW, no workspace. Separate from `startInteractive` because every step that
   * one shares with task execution — the workspace mount, the `cd` into it,
   * the GitLab secret env — is precisely what this must not carry.
   */
  startInteractiveLogin(options: InteractiveLoginOptions): InteractiveProcess | Promise<InteractiveProcess> {
    if (options.reserveDisposableCredential) {
      return this.startReservedInteractive(
        buildInteractiveLoginArgs(options, true), options.reserveDisposableCredential, options.containerName,
      );
    }
    const child = spawnDocker(buildInteractiveLoginArgs(options), "pipe");
    return new InteractiveProcess(child, async () => {
      spawnCleanup(["rm", "-f", options.containerName]);
    });
  }

  private async startReservedInteractive(
    invocation: DockerInvocation, reserve: NonNullable<AuthCheckOptions["reserveDisposableCredential"]>,
    name: string, startupMarker?: string, signal?: AbortSignal, ownedPeer = false,
    captureAccess?: InteractiveSessionOptions["captureDockerCodexAccess"],
    prepareOwnedWorkspace?: InteractiveSessionOptions["prepareOwnedDockerWorkspace"], fenceWorkspace = false,
  ): Promise<InteractiveProcess> {
    const leaseOwner = ownedPeer || fenceWorkspace;
    const prepared = await this.prepareDisposableCredential(invocation, reserve, name, signal, leaseOwner);
    let retirement: Promise<void> | undefined;
    const retire = () => retirement ??= prepared.retire();
    try {
      if (leaseOwner) {
        signal?.throwIfAborted();
        if (!await prepared.ownsBoundSession?.() || await disposableDockerEngineId() !== prepared.engineId) {
          throw new Error("Disposable Docker terminal ownership changed before start");
        }
        await prepareOwnedWorkspace?.();
        if (prepareOwnedWorkspace && !await prepared.ownsBoundSession?.()) throw new Error("Disposable Docker terminal ownership changed before start");
      }
      let snapshot = ownedPeer ? await captureAccess?.().catch(() => undefined) : undefined;
      if (snapshot && !await prepared.ownsBoundSession?.()) throw new Error("Disposable Docker terminal ownership changed before start");
      signal?.throwIfAborted();
      const child = spawnDocker({ args: ["start", "--attach", "--interactive", prepared.containerId] }, "pipe");
      const process = Object.assign(new InteractiveProcess(child, retire, startupMarker, ownedPeer), { confirmCredentialStopped: retire });
      const renew = leaseOwner ? prepared.renewBoundSession : undefined;
      if (renew) {
        let renewing = false;
        const heartbeat = setInterval(() => {
          if (renewing || retirement || child.exitCode !== null || child.signalCode !== null) return;
          renewing = true;
          void renew().catch(() => undefined).finally(() => { renewing = false; });
        }, DOCKER_SESSION_OWNER_HEARTBEAT_MS);
        heartbeat.unref();
        process.once("close", () => clearInterval(heartbeat));
      }
      if (!ownedPeer) return process;
      process.once("close", () => { snapshot = undefined; });
      const currentOwner = async () => {
        if (retirement || await disposableDockerEngineId() !== prepared.engineId) return false;
        const live = await new DockerCliContainerClient().inspectContainer(prepared.containerId);
        return live?.id === prepared.containerId && live.imageId === prepared.imageId && live.state === "running" &&
          await prepared.ownsBoundSession?.() === true && !retirement;
      };
      return Object.assign(process, { async readOwnedDockerCodexTurn(turnId?: string) {
        const turn = await currentOwner() ? await process.readNativeCodexTurn(currentOwner, turnId) : undefined;
        if (!turn) return;
        const { threadId, turnId: selectedId, items } = turn;
        const saveConfirmation = prepared.confirmBoundSessionTurn;
        const { imageId, containerId, engineId } = prepared;
        return { ...turn, binding: { imageId, containerId, engineId, attemptId: name },
          ...(snapshot ? { async borrowOAuth() {
            return turn.isCurrent() && await currentOwner() && turn.isCurrent() ? snapshot : undefined;
          } } : {}), ...(saveConfirmation ? { async confirm(approvalId: string, digest: string) {
          if (!turn.isCurrent() || !await currentOwner() || !turn.isCurrent()) return false;
          return await saveConfirmation({ threadId, turnId: selectedId, items, approvalId, digest }) && turn.isCurrent();
        } } : {}) };
      } });
    } catch (error) {
      await retire();
      throw error;
    }
  }

  /**
   * `docker rm -f` every container carrying `key=value`, resolving to how many
   * were removed. Used at startup to reap login containers a previous process
   * left behind: their stop timers died with that process, and `--rm` never
   * fires because the login CLI sits waiting on stdin forever.
   */
  async removeContainersByLabel(key: string, value: string): Promise<number> {
    const ids = (await this.runDockerCommand(["ps", "-aq", "--filter", `label=${key}=${value}`]))
      .split(/\s+/)
      .filter(Boolean);
    if (ids.length === 0) return 0;
    await this.runDockerCommand(["rm", "-f", ...ids]);
    return ids.length;
  }

  async ensurePersistentContainer(options: PersistentContainerOptions): Promise<string> {
    await ensurePersistentContainerWithClient(new DockerCliContainerClient(), options, {
      containerMismatchPolicy: "recreate",
    });
    return options.containerName;
  }

  async startRetainedCredentialContainer(
    options: PersistentContainerOptions,
    reserve: (attemptId: string, engineId: string) => Promise<DisposableCredentialReservation>,
  ): Promise<() => Promise<void>> {
    const client = new DockerCliContainerClient(true);
    const held = await this.ownRetainedCredentialContainer(options.containerName, reserve, client, async () => {
      await ensurePersistentContainerWithClient(client, {
        ...options, labels: { ...options.labels, [RETAINED_CREDENTIAL_OWNER_LABEL]: "true" },
      }, {
        containerMismatchPolicy: "recreate", prepareOnly: true,
      });
    });
    return held.close;
  }

  private async startReservedRetainedInteractive(
    name: string, reserve: NonNullable<AuthCheckOptions["reserveDisposableCredential"]>,
    command: string[], env: Record<string, string> | undefined, startupMarker: string,
  ): Promise<InteractiveProcess> {
    const held = await this.ownRetainedCredentialContainer(name, reserve, new DockerCliContainerClient());
    try {
      return new InteractiveProcess(spawnDocker(buildDockerExecArgs({ containerName: held.containerId, env, command }), "pipe"),
        held.close, startupMarker);
    } catch (error) {
      await held.close();
      throw error;
    }
  }

  private async ownRetainedCredentialContainer(
    name: string, reserve: NonNullable<AuthCheckOptions["reserveDisposableCredential"]>,
    client: DockerCliContainerClient, prepare?: () => Promise<void>,
  ): Promise<{ containerId: string; close(): Promise<void> }> {
    const engineId = await disposableDockerEngineId();
    const reservation = await reserve(randomBytes(16).toString("hex"), engineId);
    let bound: { containerId: string; imageId: string } | undefined;
    try {
      await prepare?.();
      const container = await client.inspectContainer(name);
      if (!container?.id || !container.imageId || container.labels[RETAINED_CREDENTIAL_OWNER_LABEL] !== "true") {
        throw new Error("Retained Docker credential container identity is unavailable");
      }
      const identity = { containerId: container.id, imageId: container.imageId };
      // Remove writers left by a previous launch before granting this run access.
      // Stopping keeps the retained filesystem and workspace for the next launch.
      if (!await stopRetainedCredentialContainer(engineId, identity.containerId)) {
        throw new Error("Retained Docker credential container did not stop");
      }
      if (!await reservation.bind(identity)) throw new Error("Retained Docker credential ownership changed before start");
      bound = identity;
      await client.startContainer(identity.containerId);
      return { containerId: identity.containerId, async close() {
        if (!await reservation.retire(identity, stopRetainedCredentialContainer)) {
          throw new Error("Retained Docker credential shutdown is unconfirmed");
        }
      } };
    } catch (error) {
      // A failed Start can still have reached Docker. Remove the exact container
      // before releasing a binding whose launch outcome is unknown.
      if (bound) await reservation.retire(bound, removeDisposableDockerCredentialContainer);
      else await reservation.releaseUnbound();
      throw error;
    }
  }

  async executePromptInContainer(
    options: ExecutePromptOptions & RetainedContainerExecution,
    events: RunnerEvents,
  ): Promise<number> {
    if (options.playwrightBrowser) throw new Error("The Playwright browser requires a disposable Docker task");
    const workspace = resolveWorkspaceContainerPath(options);
    const command = buildGitLabAuthPreflightRunnerCommand(buildRunnerCommand({
      ...options, mode: "nonInteractive", workspace, supportsYolo: true,
      executable: options.executables?.[options.agent],
    }), {
      consumePromptStdin: true,
      checkAgentExecutable: true,
      workspace,
      taskId: executionNameOf(options),
      waitForCodeGraph: options.agent === "codex",
    });
    let container = options.containerName;
    if (options.beforeRetainedDispatch) {
      const inspected = await this.containerLaunch(container);
      if (!inspected?.running || !inspected.containerId || !/^[0-9a-f]{64}$/.test(inspected.containerId) ||
          !inspected.imageId || !/^sha256:[0-9a-f]{64}$/.test(inspected.imageId)) {
        throw new Error("Retained Docker launch identity could not be recorded");
      }
      const identity = { containerId: inspected.containerId, imageId: inspected.imageId };
      const captureReceipt = Boolean(options.bindEngineExec &&
        (!this.observeBoundRetainedExec?.requiresOriginalRedactor || options.receiptRedactor));
      if (this.retainedEngine && (captureReceipt || options.onWorkspaceExitProof || options.serverPublishedMr)) {
        return this.executeBoundRetainedExec(this.retainedEngine, options, events, identity, command, captureReceipt);
      }
      if (!await options.beforeRetainedDispatch(identity)) throw new Error("Retained Docker launch identity could not be recorded");
      container = inspected.containerId;
    }
    const child = spawnDocker(buildDockerExecArgs({ containerName: container, env: options.env, command }), "pipe");
    // A local CLI exit cannot certify the original Engine Exec stopped.
    options.onWorkspaceExitProof?.("unconfirmed");
    let closed = false;
    let cancelled = false;
    const unregister = this.registerExecution(
      options.taskId,
      {
        cancel: () => {
          if (closed || cancelled) {
            return;
          }
          cancelled = true;
          terminateChildProcess(child, () => closed);
          terminateContainerTask(container, executionNameOf(options));
        },
      },
      options.abortSignal,
    );
    child.stdout.on("data", (chunk) => events.onStdout(String(chunk)));
    child.stderr.on("data", (chunk) => events.onStderr(String(chunk)));
    child.stdin.end(options.prompt);

    return new Promise((resolve, reject) => {
      child.on("error", (error) => {
        closed = true;
        unregister();
        reject(error);
      });
      child.on("close", (code) => {
        closed = true;
        unregister();
        resolve(code ?? 1);
      });
    });
  }

  async cancelTask(taskId: string, reason = "Task cancelled"): Promise<void> {
    const active = [...(this.activeExecutions.get(taskId) ?? [])];
    for (const handle of active) handle.cancel(reason);
    if (!active.length) await this.cancelSavedRetainedExec?.(taskId);
  }

  async stopPersistentContainer(containerName: string): Promise<void> {
    // Serialize per container name. GitLab emits both `action:"close"` and
    // `action:"update"` for one MR close and the pair lands tens of
    // milliseconds apart — inside a single `docker rm -f`. Unserialized, the
    // twin runs its own inspect against the not-yet-removed container and
    // spawns a second `rm -f`, and the loser is the "Failed to stop agent
    // container" population 53bf201 had to make tolerant. Queueing makes the
    // twin's own inspect decisive instead.
    //
    // A QUEUE, NOT A SHARED PROMISE. Coalescing onto the first caller's result
    // would have the twin adopt an outcome it never verified: the container
    // name is deterministic and reused within a generation, so a container
    // recreated inside the window would be reported stopped and leak. Each
    // caller re-inspects. That also matters because a first pass can die
    // mid-teardown — a CLOSED lifecycle row is invisible to
    // `reconcileOpenMergeRequestLifecycles` (it filters `status: "OPEN"`), so
    // the redelivery is the only thing that ever finishes the job.
    const previous = this.containerStopQueue.get(containerName) ?? Promise.resolve();
    const attempt = previous
      .catch(() => undefined)
      .then(() => this.stopPersistentContainerUnqueued(containerName));
    this.containerStopQueue.set(containerName, attempt);
    try {
      return await attempt;
    } finally {
      if (this.containerStopQueue.get(containerName) === attempt) {
        this.containerStopQueue.delete(containerName);
      }
    }
  }

  private async stopPersistentContainerUnqueued(containerName: string): Promise<void> {
    if (!(await dockerCommandSucceeds(["container", "inspect", containerName]))) {
      return;
    }
    const child = spawn("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (value) => resolve(value ?? 1));
    });
    if (code === 0) {
      return;
    }
    // The inspect guard above is TOCTOU against a concurrent caller. GitLab emits
    // both `action:"close"` and `action:"update"` for a single MR close, so two
    // deliveries reach `docker rm -f` on the same container and the loser exits
    // non-zero *because the winner succeeded*. Re-inspect and treat a container
    // that is genuinely gone as this call's goal having been met.
    //
    // This is not swallowing the error: success is narrowed to the verified
    // post-condition rather than the exit code. A container that is still present
    // still throws, which is asserted by a companion test.
    if (await dockerContainerExists(containerName)) {
      throw new Error(`Failed to stop agent container ${containerName}`);
    }
  }

  private buildDockerArgs(
    options: ExecutePromptOptions | InteractiveSessionOptions,
    mode: "nonInteractive" | "interactive",
    startupMarker?: string,
    egressSocket?: string,
    isolatedBrowser = false,
    createOnly = false,
    name = mode === "nonInteractive" ? executionNameOf(options) : options.taskId,
  ): DockerInvocation {
    const workspace = resolveWorkspaceContainerPath(options);
    const command = mode === "nonInteractive"
      ? buildRunnerCommand({ ...options, mode, workspace, supportsYolo: true, executable: options.executables?.[options.agent] })
      : resolveInteractiveAgentCommand(options, workspace);
    const browser = mode === "nonInteractive" && "playwrightBrowser" in options ? options.playwrightBrowser : undefined;
    const browserDir = options.env?.BROWSER_TASK_ARTIFACT_DIR;
    const transportOptions = mode === "nonInteractive" && "prompt" in options ? options : undefined;
    const { providerTransport, codexResponsesSocket, codexOAuthProxySocket } = transportOptions ?? {};
    const modelSocket = providerTransport?.socketPath ?? codexResponsesSocket ?? codexOAuthProxySocket;
    const oauthConnect = providerTransport ? providerTransport.kind === "codex-oauth-connect" : Boolean(codexOAuthProxySocket);
    const conflictingSockets = (providerTransport && (codexResponsesSocket !== undefined || codexOAuthProxySocket !== undefined)) ||
      (codexResponsesSocket && codexOAuthProxySocket);
    if ((providerTransport || modelSocket) && (conflictingSockets || options.containerName || options.agent !== "codex" ||
        options.dockerNetwork !== "none" || !browser || !modelSocket || !path.isAbsolute(modelSocket) || modelSocket.includes(","))) {
      throw new Error("The Codex model socket requires a disposable network-disabled browser task");
    }
    if (browser && (options.containerName || options.dockerNetwork !== "none" || !browserDir
        || !options.volumeMounts?.some(mount => mount.destination === browserDir && mount.source === browserDir && mount.readOnly === false))) {
      throw new Error("Playwright requires a disposable Docker task, scoped egress and a task artifact mount");
    }
    if (browser?.preview && !isolatedBrowser) throw new Error("Playwright preview requires an independent publisher");
    const terminalCommand = "nativeTerminal" in options && options.nativeTerminal
      ? buildDockerInteractiveRunnerCommand : buildInteractiveRunnerCommand;
    const ownedPeer = mode === "interactive" && "ownedNativeCodexPeer" in options && options.ownedNativeCodexPeer;
    const wrappedCommand = mode === "interactive"
      ? terminalCommand(command, workspace, startupMarker, {
          ownedPeer, instructionsFor: options.env?.CI_AGENT_SESSION_INSTRUCTIONS ? options.agent : undefined,
        })
      : buildGitLabAuthPreflightRunnerCommand(command, {
        consumePromptStdin: true,
        checkAgentExecutable: true,
        workspace,
        waitForCodeGraph: options.agent === "codex",
        ...(modelSocket ? { commandPrefix: ["/usr/local/bin/node", "/opt/ci-agent/codex-responses-loopback.mjs",
          ...(oauthConnect ? ["--oauth-connect"] : [])] } : {}),
        ...(browser && browserDir && !isolatedBrowser ? { foregroundOwner: playwrightTaskOwnerArgs({
          ...browser, ...(egressSocket ? { relay: true as const } : {}),
          taskId: options.taskId, artifactRoot: browserDir,
        }) } : { taskId: executionNameOf(options) }),
      });
    const args = [
      ...(createOnly ? ["create"] : ["run", "--rm"]),
      "-i",
      "--name",
      name,
    ];
    if (browser) args.push("--label", "io.dev-agent.playwright.task=" + options.taskId);
    if (modelSocket) args.push("--mount", `type=bind,source=${modelSocket},target=${oauthConnect ? CODEX_OAUTH_PROXY_MOUNT : CODEX_RESPONSES_MOUNT},readonly`);
    if (egressSocket) {
      args.push("--mount", `type=bind,source=${egressSocket},target=${dockerPlaywrightEgressMount},readonly`);
    }
    // nonInteractive keeps previous behavior (stdin stream attached, no host TTY required)
    // interactive uses script -qec inside container to provide a pseudo-terminal.

    if (options.workspaceHostPath) {
      args.push("-v", formatVolumeMount({ source: options.workspaceHostPath,
        destination: resolveWorkspaceContainerPath(options), readOnly: options.workspaceReadOnly === true }));
    }
    for (const mount of options.volumeMounts ?? []) {
      args.push("-v", formatVolumeMount(mount));
    }
    if (options.dockerNetwork) {
      args.push("--network", options.dockerNetwork);
    }

    // Same precedence the old flags had: `-e` overrode `--env-file`, and a later
    // `-e` overrode an earlier one, so secrets come first and the agent last.
    const { flags, ...environment } = dockerEnvironment([
      ...Object.entries(mode === "interactive" && "secretEnv" in options ? options.secretEnv ?? {} : {}),
      ["GITLAB_PROJECT", options.projectPath],
      ...(options.sourceBranch ? [["GITLAB_PROJECT_BRANCH", options.sourceBranch] as [string, string]] : []),
      ...dockerEnvEntries(options.env, options.agent),
    ]);
    args.push(...flags);

    args.push(options.runnerImage, ...wrappedCommand);
    return { args, ...environment };
  }

  private async executeBoundRetainedExec(
    engine: RetainedDockerEngine,
    options: ExecutePromptOptions & RetainedContainerExecution,
    events: RunnerEvents,
    identity: { containerId: string; imageId: string },
    command: string[],
    captureReceipt: boolean,
  ): Promise<number> {
    const { containerId, imageId } = identity;
    const container = await engine.inspectContainer(containerId);
    if (!container.State.Running || container.Id !== containerId || container.Image !== imageId) {
      throw new Error("Retained Docker Engine target changed");
    }
    options.abortSignal?.throwIfAborted();
    const env = dockerEnvEntries(options.env, undefined).map(([name, value]) => `${name}=${value}`);
    let unregister: (() => void) | undefined;
    let uncertainExecution = captureReceipt;
    try {
      // A lost create response does not prove absence. From this point through
      // receipt publication, leave the original retained execution unconfirmed.
      const execId = await engine.createAttachedExec(containerId, command, env);
      const hash = commandHash(command);
      const bound = { ...identity, taskId: options.taskId, execId, commandHash: hash };
      const initial = await engine.inspectExec(execId);
      assertRetainedExecIdentity(initial, bound);
      if (initial.Running !== false) throw new RetainedDockerExecUnconfirmedError();
      // An exact non-running Exec has no output to recover before Start.
      uncertainExecution = false;
      const engineId = options.serverPublishedMr ? await this.engineId() : undefined;
      if (!await options.beforeRetainedDispatch?.({ ...identity, ...(captureReceipt || engineId
        ? { engine: { execId, commandHash: hash, ...(engineId ? { engineId } : {}) } } : {}) })) {
        throw new Error("Retained Docker execution dispatch was not authorized");
      }
      const redaction = captureReceipt ? options.receiptRedaction : undefined;
      const capture = redaction && await this.captureBoundRetainedExec?.available() ? this.captureBoundRetainedExec : undefined;
      const stream = new AbortController();
      unregister = this.registerExecution(options.taskId, { cancel: () => {
        if (stream.signal.aborted) return;
        stream.abort();
        if (uncertainExecution && !(capture && options.detachCaptureOnAbort?.())) {
          terminateContainerTask(containerId, executionNameOf(options));
        }
      } }, options.abortSignal);
      stream.signal.throwIfAborted();
      if (capture && redaction) {
        uncertainExecution = true;
        const exitCode = await capture.run({ identity: bound, prompt: options.prompt, redaction, signal: stream.signal, events });
        if (await waitForRetainedExecExit(engine, bound, stream.signal) !== exitCode) throw new RetainedDockerExecUnconfirmedError();
        options.onWorkspaceExitProof?.("confirmed");
        return exitCode;
      }
      const observer = captureReceipt ? this.observeBoundRetainedExec?.(bound, options.receiptRedactor) : undefined;
      uncertainExecution = true;
      await engine.runAttachedOutput(execId, { stdin: options.prompt, signal: stream.signal }, (source, data) => {
        observer?.observe(source, data);
        if (source === "stdout") events.onStdout(String(data));
        else events.onStderr(String(data));
      }).catch(() => { throw new RetainedDockerExecUnconfirmedError("The attached output was interrupted. "); });
      const exitCode = await waitForRetainedExecExit(engine, bound, stream.signal);
      if (observer) {
        stream.signal.throwIfAborted();
        await observer.complete(exitCode);
      }
      options.onWorkspaceExitProof?.("confirmed");
      return exitCode;
    } catch (error) {
      if (!uncertainExecution) throw error;
      options.onWorkspaceExitProof?.("unconfirmed");
      throw error instanceof RetainedDockerExecUnconfirmedError ? error : new RetainedDockerExecUnconfirmedError();
    } finally { unregister?.(); }
  }

  private registerExecution(taskId: string, handle: RunnerExecutionHandle, abortSignal?: AbortSignal): () => void {
    const handles = this.activeExecutions.get(taskId) ?? new Set<RunnerExecutionHandle>();
    handles.add(handle);
    this.activeExecutions.set(taskId, handles);
    const abort = () => handle.cancel("Task aborted");
    abortSignal?.addEventListener("abort", abort, { once: true });
    if (abortSignal?.aborted) {
      abort();
    }
    return () => {
      const current = this.activeExecutions.get(taskId);
      current?.delete(handle);
      if (current?.size === 0) {
        this.activeExecutions.delete(taskId);
      }
      abortSignal?.removeEventListener("abort", abort);
    };
  }
}

export function buildContainerName(kind: "mr" | "issue", projectId: number | string, iid: number): string {
  return `ci-agent-${kind}-${sanitizeIdentifier(String(projectId))}-${sanitizeIdentifier(String(iid))}`;
}

export function buildPersistentContainerArgs(options: PersistentContainerOptions, prepareOnly = false): DockerInvocation {
  const args = [
    ...(prepareOnly ? ["create"] : ["run", "-d"]),
    "--name",
    options.containerName,
    "-v",
    `${options.workspaceHostPath}:${resolveWorkspaceContainerPath(options)}`,
  ];
  for (const mount of options.volumeMounts ?? []) {
    args.push("-v", formatVolumeMount(mount));
  }
  if (options.dockerNetwork) {
    args.push("--network", options.dockerNetwork);
  }
  // Read by `docker run` into the container's config exactly as `-e` was, so
  // `docker inspect` reports the same Env and the reuse check still matches.
  const { flags, ...environment } = dockerEnvironment(dockerEnvEntries(options.env, options.agent));
  args.push(...flags);
  for (const [key, value] of Object.entries(options.labels ?? {})) {
    args.push("--label", `${key}=${value}`);
  }
  // Record the managed destinations the container was created under, so a
  // later config rename (e.g. the legacy skill directory moving) still lets the reuse
  // check recognize the old mount as managed rather than tolerated-extra.
  if ((options.managedMountDestinations ?? []).length > 0) {
    args.push("--label", `${MANAGED_MOUNTS_LABEL}=${formatManagedMountsLabel(options.managedMountDestinations!)}`);
  }
  args.push(options.runnerImage, "sleep", "infinity");
  return { args, ...environment };
}

/**
 * Label recording the managed mount destinations a persistent container was
 * created with. Comma-separated; commas cannot appear in the destinations we
 * manage (absolute container paths).
 */
export const MANAGED_MOUNTS_LABEL = "ci-agent.managed-mounts";
export const RETAINED_CREDENTIAL_OWNER_LABEL = "io.dev-agent.retained.credential-owner";

/** Label key/value marking a credential interactive-login container (#82 P2-9). */
export const INTERACTIVE_LOGIN_PURPOSE_LABEL = "ci-agent.purpose";
export const INTERACTIVE_LOGIN_PURPOSE = "interactive-login";
/**
 * Label carrying the credential the login container was started for.
 *
 * Deliberately NOT `ci-agent.credential-id` (that key is on retained MR
 * containers, see `retained-container.ts`): anything that stops "containers
 * referencing this credential" filters on that key and assumes an MR container
 * behind each hit. A login container is a different kind with a different
 * lifecycle, so it carries its own key and is stopped through its own manager.
 */
export const INTERACTIVE_LOGIN_CREDENTIAL_LABEL = "ci-agent.login-credential-id";

export function buildInteractiveLoginArgs(options: InteractiveLoginOptions, createOnly = false): DockerInvocation {
  const args = [...(createOnly ? ["create"] : ["run", "--rm"]), "-i", "--name", options.containerName];
  // No `--user`: the image's entrypoint runs under `set -e` and creates config
  // links under the image's own HOME, so pinning a foreign uid makes the
  // container exit before the login flow starts — and it would only ever be
  // pinned when the server runs non-root, which is exactly that case.
  for (const [key, value] of Object.entries(options.labels)) {
    args.push("--label", `${key}=${value}`);
  }
  for (const mount of options.volumeMounts ?? []) {
    args.push("-v", formatVolumeMount(mount));
  }
  if (options.dockerNetwork) {
    args.push("--network", options.dockerNetwork);
  }
  const { flags, ...environment } = dockerEnvironment(dockerEnvEntries(options.env, options.agent));
  args.push(...flags);
  // No workspace: the wrapper must not `cd` into the image's empty /work, or
  // the CLI would treat it as the project root.
  args.push(options.runnerImage, ...buildInteractiveRunnerCommand(options.command, undefined, undefined,
    isCodingAgentAddon(options.agent) ? { reportChildExit: true, codegraph: false } : undefined));
  return { args, ...environment };
}

function formatManagedMountsLabel(destinations: string[]): string {
  return [...new Set(destinations)].sort().join(",");
}

function managedMountsFromLabel(value: string | undefined): string[] {
  return value ? value.split(",").filter((entry) => entry.length > 0) : [];
}

export function buildAuthCheckArgs(options: AuthCheckOptions, probeCommand?: string[], createOnly = false): DockerInvocation {
  const args = [
    ...(createOnly ? ["create"] : ["run", "--rm"]),
    "--name",
    `${options.taskId}-auth`,
  ];
  if (options.workspaceHostPath) {
    args.push("-v", `${options.workspaceHostPath}:${resolveWorkspaceContainerPath(options)}`);
  }
  for (const mount of options.volumeMounts ?? []) {
    args.push("-v", formatVolumeMount(mount));
  }
  if (options.dockerNetwork) {
    args.push("--network", options.dockerNetwork);
  }
  const hasWorkspace = Boolean(options.workspaceHostPath);
  const { flags, ...environment } = dockerEnvironment(dockerEnvEntries(hasWorkspace ? options.env : authCheckEnv(options.env), options.agent));
  args.push(...flags);
  const command = probeCommand ?? agentProbeCommand({ kind: "auth", agent: options.agent, executable: options.executables?.[options.agent] });
  args.push(
    options.runnerImage,
    ...buildGitLabAuthPreflightRunnerCommand(command, {
      consumePromptStdin: false,
      checkAgentExecutable: true,
      workspace: hasWorkspace ? resolveWorkspaceContainerPath(options) : undefined,
      codegraph: false,
    }),
  );
  return { args, ...environment };
}

export function planPersistentContainerReuse(
  inspected: DockerContainerInspection | undefined,
  expected: PersistentContainerOptions,
  options: { containerMismatchPolicy: "recreate" | "fail"; expectedImageId?: string },
): PersistentContainerReusePlan {
  if (!inspected) {
    return { action: "create" };
  }
  if (expected.staleImagePolicy === "defer") {
    // Checked before every other axis: a stale container is recreated by the
    // next task anyway, so any other mismatch it carries is settled then too.
    const staleReason = staleImageReason(inspected, expected, options.expectedImageId);
    if (staleReason) {
      return { action: "defer", reason: staleReason };
    }
  }
  const mismatchReason = persistentContainerMismatchReason(inspected, expected, options.expectedImageId);
  if (mismatchReason) {
    return options.containerMismatchPolicy === "fail"
      ? { action: "fail", reason: mismatchReason }
      : { action: "recreate", reason: mismatchReason };
  }
  return inspected.state.toLowerCase() === "running"
    ? { action: "reuse" }
    : { action: "start" };
}

export async function ensurePersistentContainerWithClient(
  dockerClient: DockerContainerClient,
  expected: PersistentContainerOptions,
  options: { containerMismatchPolicy: "recreate" | "fail"; prepareOnly?: boolean },
): Promise<string> {
  const inspected = await dockerClient.inspectContainer(expected.containerName);
  if (expected.deferCredentialOwnedContainer && inspected?.labels[RETAINED_CREDENTIAL_OWNER_LABEL] === "true") {
    return expected.containerName;
  }
  const plan = planPersistentContainerReuse(inspected, expected, {
    ...options,
    expectedImageId: await currentImageId(dockerClient, expected.runnerImage, inspected),
  });
  if (plan.action === "reuse") {
    return expected.containerName;
  }
  if (plan.action === "defer") {
    expected.onStaleImageDeferred?.(plan.reason);
    return expected.containerName;
  }
  if (plan.action === "start") {
    if (!options.prepareOnly) await dockerClient.startContainer(expected.containerName);
    return expected.containerName;
  }
  if (plan.action === "create") {
    await createContainerOrRecoverConflict(dockerClient, expected, options);
    return expected.containerName;
  }
  if (plan.action === "fail") {
    throw new Error(plan.reason);
  }
  await dockerClient.removeContainer(expected.containerName);
  await createContainerOrRecoverConflict(dockerClient, expected, options);
  return expected.containerName;
}

export function buildDockerExecArgs(options: DockerExecOptions): DockerInvocation {
  const args = ["exec", "-i"];
  // `docker exec --env-file` needs Docker CLI 23+.
  const { flags, ...environment } = dockerEnvironment(dockerEnvEntries(options.env, undefined));
  args.push(...flags);
  args.push(options.containerName, ...options.command);
  return { args, ...environment };
}

async function stopPlaywrightContainer(name: string, closed: () => boolean): Promise<boolean> {
  const args = ["stop", "--time", String(PLAYWRIGHT_DOCKER_STOP_SECONDS), name];
  const deadline = Date.now() + 5_000;
  // The run CLI can already exist while its Docker container is still being
  // created. Retry an unsuccessful stop without interrupting a graceful stop.
  do {
    if (await dockerCommandSucceeds(args).catch(() => false)) return true;
    if (closed()) return false;
    await new Promise<void>(resolve => setTimeout(resolve, 250).unref());
  } while (Date.now() < deadline && !closed());
  return false;
}

function removeEphemeralContainer(taskId: string): void {
  spawnCleanup(["rm", "-f", taskId]);
}

/**
 * Best-effort `docker rm -f` of the throwaway auth-check container, resolving
 * to whether the container is actually gone.
 *
 * The result matters: after a 60s abort the console tells the operator the
 * container was terminated. If the removal itself failed, a stopped container
 * is left holding the credential mount under a predictable name, and saying
 * 「容器已终止」 would be false.
 */
export function removeAuthCheckContainerResult(taskId: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child: ChildProcess = spawn("docker", ["rm", "-f", `${taskId}-auth`], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

function removeAuthCheckContainer(taskId: string): void {
  void removeAuthCheckContainerResult(taskId);
}

function terminateContainerTask(containerName: string, taskId: string): void {
  spawnCleanup(
    // No env, so no env file to deliver: the argv alone is the whole call.
    buildDockerExecArgs({
      containerName,
      command: buildContainerTaskKillCommand(taskId),
    }).args,
  );
}

function buildContainerTaskKillCommand(taskId: string): string[] {
  const pidFile = runnerTaskPidFile(taskId);
  const script = [
    `pid_file=${shellQuote(pidFile)}`,
    'if [ -f "$pid_file" ]; then',
    '  pid="$(cat "$pid_file" 2>/dev/null || true)"',
    '  case "$pid" in ""|*[!0-9]*) rm -f "$pid_file"; exit 0 ;; esac',
    '  kill -TERM "$pid" 2>/dev/null || true',
    "  sleep 2",
    '  kill -KILL "$pid" 2>/dev/null || true',
    '  rm -f "$pid_file"',
    "fi",
  ].join("\n");
  return ["sh", "-lc", script];
}

function terminateChildProcess(child: ChildProcess, isClosed: () => boolean): void {
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (!isClosed()) {
      child.kill("SIGKILL");
    }
  }, RUNNER_CANCEL_GRACE_MS);
  timer.unref?.();
}

function spawnCleanup(args: string[]): void {
  try {
    const child: ChildProcess = spawn("docker", args, { stdio: "ignore" });
    child.on("error", () => undefined);
  } catch {
    // best-effort cleanup only
  }
}

function removeInteractiveContainer(taskId: string): Promise<void> {
  return retryInteractiveContainerRemoval(taskId);
}

async function retryInteractiveContainerRemoval(taskId: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < INTERACTIVE_CLEANUP_ATTEMPTS; attempt += 1) {
    try {
      await removeInteractiveContainerOnce(taskId);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function removeInteractiveContainerOnce(taskId: string): Promise<void> {
  const child = spawn("docker", ["rm", "-f", taskId], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolve();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`Timed out removing interactive container ${taskId}`));
    }, RUNNER_CANCEL_GRACE_MS);
    timer.unref?.();
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code === 0 || stderr.includes("No such container")) {
        finish();
        return;
      }
      finish(new Error(`Failed to remove interactive container ${taskId}`));
    });
  });
}

function buildDockerInteractiveRunnerCommand(command: string[], workspace?: string, marker?: string,
  { ownedPeer, instructionsFor }: { ownedPeer?: boolean; instructionsFor?: AgentName } = {}): string[] {
  if (!marker) throw new Error("Docker terminal startup marker is required");
  const launch = ownedPeer ? ["/usr/local/bin/node", "/opt/ci-agent/docker-native-codex-supervisor.mjs",
    "/usr/local/bin/codex", ...command.slice(1)] : command;
  const script = buildInteractiveTerminalScript(launch, workspace, marker, true, instructionsFor);
  const pty = ["/usr/bin/python3", "/opt/ci-agent/docker-session-pty.py",
    ...(ownedPeer ? ["--owned-codex-peer"] : []), "sh", "-lc", script];
  return ["sh", "-lc", [
    "# ci-agent native terminal",
    `echo ${shellQuote(marker + "_pty")}`,
    ...(ownedPeer ? [`test -x /usr/local/bin/codex || { echo ${shellQuote(marker + "_missing")}; exit 127; }`] : []),
    `exec ${shellQuoteArgs(pty)}`,
  ].join("\n")];
}

async function dockerCommandSucceeds(args: string[]): Promise<boolean> {
  const child = spawn("docker", args, { stdio: "ignore" });
  return new Promise((resolve) => {
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

/**
 * Whether the container is still present, for use as a post-condition check.
 *
 * Distinct from `dockerCommandSucceeds(["container","inspect",...])`, which
 * collapses "container is gone" and "the docker daemon is unreachable" into the
 * same `false`. Treating a daemon outage as "container removed" would silently
 * orphan every container under that outage, so an inspect that fails to *run*
 * is reported as still-existing, which keeps the caller on its error path.
 */
async function dockerContainerExists(containerName: string): Promise<boolean> {
  const child = spawn("docker", ["container", "inspect", containerName], { stdio: "ignore" });
  return new Promise((resolve) => {
    // Could not reach docker at all: refuse to claim the container is gone.
    child.on("error", () => resolve(true));
    child.on("close", (code) => resolve(code === 0));
  });
}

async function startDockerContainer(containerName: string): Promise<void> {
  const child = spawn("docker", ["start", containerName], { stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`Failed to start agent container ${containerName}`));
    });
  });
}

class DockerCliContainerClient implements DockerContainerClient {
  constructor(private readonly prepareOnly = false) {}

  async inspectContainer(containerName: string): Promise<DockerContainerInspection | undefined> {
    try {
      const stdout = await dockerCommand(["container", "inspect", containerName]);
      const [inspection] = JSON.parse(stdout) as Array<{
        Id?: string;
        Image?: string;
        Config?: { Image?: string; Env?: string[]; Labels?: Record<string, string> | null };
        NetworkSettings?: { Networks?: Record<string, unknown> };
        State?: { Status?: string };
        Mounts?: Array<{ Source?: string; Destination?: string; RW?: boolean }>;
      }>;
      if (!inspection) {
        return undefined;
      }
      return {
        image: inspection.Config?.Image ?? "",
        ...(inspection.Id ? { id: inspection.Id } : {}),
        ...(inspection.Image ? { imageId: inspection.Image } : {}),
        state: inspection.State?.Status ?? "",
        mounts: (inspection.Mounts ?? []).map((mount) => ({
          source: mount.Source ?? "",
          destination: mount.Destination ?? "",
          readOnly: mount.RW === false,
        })),
        labels: inspection.Config?.Labels ?? {},
        env: envMapFromDockerInspection(inspection.Config?.Env ?? []),
        networks: Object.keys(inspection.NetworkSettings?.Networks ?? {}),
      };
    } catch (error) {
      if (isContainerNotFoundError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async resolveImageId(reference: string): Promise<string | undefined> {
    return resolveLocalImageId(dockerCommand, reference);
  }

  async startContainer(containerName: string): Promise<void> {
    await startDockerContainer(containerName);
  }

  async createContainer(options: PersistentContainerOptions): Promise<void> {
    await dockerCommand(buildPersistentContainerArgs(options, this.prepareOnly));
  }

  async removeContainer(containerName: string): Promise<void> {
    await dockerCommand(["rm", "-f", containerName]);
  }
}

function isContainerNotFoundError(error: unknown): boolean {
  return /No such (container|object)|No such container/i.test(messageFromError(error));
}

function persistentContainerMismatchReason(
  inspected: DockerContainerInspection,
  expected: PersistentContainerOptions,
  expectedImageId?: string,
): string | undefined {
  const staleReason = staleImageReason(inspected, expected, expectedImageId);
  if (staleReason) {
    return staleReason;
  }
  const workspaceContainerPath = resolveWorkspaceContainerPath(expected);
  const workMount = inspected.mounts.find((mount) => mount.destination === workspaceContainerPath);
  if (!workMount || workMount.source !== expected.workspaceHostPath) {
    return `retained container workspace mount mismatch: expected ${expected.workspaceHostPath}:${workspaceContainerPath}`;
  }
  const ignoredDestinations = new Set(expected.ignoredMountDestinations ?? []);
  for (const mount of expected.volumeMounts ?? []) {
    if (ignoredDestinations.has(mount.destination)) {
      continue;
    }
    const inspectedMount = inspected.mounts.find((candidate) => candidate.destination === mount.destination);
    if (!inspectedMount || inspectedMount.source !== mount.source) {
      return `retained container volume mount mismatch: expected ${mount.source}:${mount.destination}`;
    }
    const expectRo = mount.readOnly !== false;
    const actualRo = inspectedMount.readOnly !== false;
    if (expectRo !== actualRo) {
      return `retained container volume mount mode mismatch: expected ${mount.source}:${mount.destination}:${expectRo ? "ro" : "rw"}`;
    }
  }
  // Managed destinations are exact-set: a mount the container still carries
  // but the expected list dropped (probe flipped available → unavailable)
  // must force a recreate, or the stale bind — possibly a wedged NFS/FUSE
  // path — survives for every later task of this MR. The union with the
  // label the container recorded AT CREATION covers config renames: after
  // the legacy skill directory moves from /app/legacy-skill-pack to /srv/legacy-skill-pack, the old
  // destination is absent from the new expected set but still present in the
  // container's own label, so the stale mount is still recognized as managed.
  const managed = new Set([
    ...(expected.managedMountDestinations ?? []),
    ...managedMountsFromLabel(inspected.labels[MANAGED_MOUNTS_LABEL]),
  ]);
  for (const destination of managed) {
    if (ignoredDestinations.has(destination)) {
      continue;
    }
    const stillMounted = inspected.mounts.some((candidate) => candidate.destination === destination);
    const stillExpected = (expected.volumeMounts ?? []).some((candidate) => candidate.destination === destination);
    if (stillMounted && !stillExpected) {
      return `retained container carries a managed mount no longer expected: ${destination}`;
    }
  }
  if (expected.dockerNetwork && !inspected.networks?.includes(expected.dockerNetwork)) {
    return `retained container network mismatch: expected ${expected.dockerNetwork}`;
  }
  for (const [key, value] of Object.entries(expected.labels ?? {})) {
    if (inspected.labels[key] !== value) {
      return `retained container lifecycle label mismatch: ${key}`;
    }
  }
  if (hasLegacyBrowserEnv(inspected.env)) return "retained container has a retired browser environment";
  for (const [key, value] of dockerEnvEntries(expected.env, expected.agent)) {
    if (inspected.env?.[key] !== value) {
      return `retained container env mismatch: ${key}`;
    }
  }
  return undefined;
}

function staleImageReason(
  inspected: DockerContainerInspection,
  expected: PersistentContainerOptions,
  expectedImageId?: string,
): string | undefined {
  if (inspected.image !== expected.runnerImage) {
    return `retained container runner image mismatch: expected ${expected.runnerImage}, got ${inspected.image}`;
  }
  if (expectedImageId && inspected.imageId && inspected.imageId !== expectedImageId) {
    return `retained container runs a stale ${expected.runnerImage} (${inspected.imageId.slice(0, 19)}); the tag now points at ${expectedImageId.slice(0, 19)}`;
  }
  return undefined;
}

function resolveInteractiveAgentCommand(options: InteractiveSessionOptions, workspace: string): string[] {
  return options.command ?? buildRunnerCommand({
    agent: options.agent,
    mode: "interactive",
    workspace,
    supportsYolo: true,
    executable: options.executables?.[options.agent],
  });
}

function resolveWorkspaceContainerPath(options: { workspaceContainerPath?: string }): string {
  return options.workspaceContainerPath ?? "/work";
}

function formatVolumeMount(mount: DockerVolumeMount): string {
  return `${mount.source}:${mount.destination}${mount.readOnly === false ? "" : ":ro"}`;
}

function dockerEnvEntries(env: Record<string, string> | undefined, agent: AgentName | undefined): Array<[string, string]> {
  const effectiveEnv = {
    ...(env ?? {}),
    ...(agent ? { [RUNNER_AGENT_ENV]: agent } : {}),
  };
  return Object.entries(effectiveEnv);
}

/**
 * A docker CLI call. No container environment VALUE ever goes into `args`,
 * where any user on the host could read it from the process list:
 * - values an env file can carry are written as one to fd 3, which `args`
 *   names with `--env-file /dev/fd/3`;
 * - the rest (a line break, or a line past the env-file limit) are named in
 *   `args` as a bare `-e KEY`, which docker resolves from its own process
 *   environment, set from `env`. A process's environment, unlike its argv, is
 *   readable only by its own user and root.
 */
export interface DockerInvocation {
  args: string[];
  /** Present exactly when `args` carries `--env-file /dev/fd/3`. */
  envFile?: string;
  /** Values for the bare `-e KEY` flags in `args`, added to docker's own environment. */
  env?: Record<string, string>;
}

const DOCKER_ENV_FILE_ARGS = ["--env-file", "/dev/fd/3"];

/**
 * Docker reads an env file a line at a time with a 64 KiB buffer and takes
 * everything after the first `=` verbatim — no quotes, escapes or inline
 * comments — so any value without a line break round-trips unless the line is
 * longer than that.
 */
const DOCKER_ENV_FILE_MAX_LINE_BYTES = 64 * 1024 - 1;

/**
 * Names that change how the docker client itself behaves. A value can only be
 * routed through docker's own environment if its name is none of these: it
 * would otherwise redirect or reconfigure the client, not just the container.
 */
function affectsDockerClient(key: string): boolean {
  return /^(DOCKER_|LD_|DYLD_)/i.test(key)
    || /^(HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)
    || key in process.env;
}

/**
 * Splits the container environment between the env file and docker's own
 * environment, and returns the flags that reference them. Later entries win,
 * as a later `-e` did. Refuses, naming only the key, what neither route can
 * carry intact.
 */
export function dockerEnvironment(entries: Array<[string, string]>): { flags: string[]; envFile?: string; env?: Record<string, string> } {
  const merged = new Map<string, string>();
  for (const [key, value] of entries) {
    merged.delete(key);
    merged.set(key, value);
  }
  const lines: string[] = [];
  const env: Record<string, string> = {};
  for (const [key, value] of merged) {
    // Neither route can express these; `-e` could not either (an `=` split the
    // name, and NUL cannot cross exec at all).
    if (key.length === 0 || /[=\0]/.test(key)) {
      throw new Error(`Container environment variable name ${JSON.stringify(key)} cannot be passed to Docker`);
    }
    if (value.includes("\0")) {
      throw new Error(`Container environment variable ${key} cannot be passed to Docker: its value contains NUL`);
    }
    const line = `${key}=${value}`;
    // The env file also trims a line's leading whitespace, rejects a name with
    // whitespace, and skips a line starting with `#`.
    const fitsEnvFile = !/[\s]/.test(key) && !key.startsWith("#") && !/[\r\n]/.test(value)
      && Buffer.byteLength(line) <= DOCKER_ENV_FILE_MAX_LINE_BYTES;
    if (fitsEnvFile) {
      lines.push(line);
      continue;
    }
    if (affectsDockerClient(key)) {
      throw new Error(`Container environment variable ${key} cannot be passed to Docker: its value needs the docker client's environment, which this name would change`);
    }
    env[key] = value;
  }
  const passthrough = Object.keys(env);
  return {
    flags: [
      ...(lines.length > 0 ? DOCKER_ENV_FILE_ARGS : []),
      ...passthrough.flatMap((key) => ["-e", key]),
    ],
    ...(lines.length > 0 ? { envFile: `${lines.join("\n")}\n` } : {}),
    ...(passthrough.length > 0 ? { env } : {}),
  };
}

/**
 * Spawns docker with the invocation's env file on fd 3 and its env added to
 * docker's own. Exported for the server's own docker calls (review-view tool
 * containers), so they keep env values out of argv the same way.
 *
 * fd 3 must be a regular file, not a pipe: docker reads `--env-file` with a
 * plain `open("/dev/fd/3")`, and Node's `stdio: "pipe"` is a UNIX socketpair,
 * which Linux refuses to reopen through /proc/self/fd (ENXIO, "no such device
 * or address" — every task failed to create its container that way). So the
 * file is written owner-only under the temp dir, opened read-only and unlinked
 * before docker even starts; the child inherits the open descriptor, and
 * reopening a deleted file through /proc/self/fd works on Linux.
 */
export function spawnDocker(invocation: DockerInvocation, stdin: "pipe"): ChildProcessWithoutNullStreams;
export function spawnDocker(invocation: DockerInvocation, stdin: "ignore"): ChildProcessByStdio<null, Readable, Readable>;
export function spawnDocker(invocation: DockerInvocation, stdin: "pipe" | "ignore"): ChildProcess {
  const envFd = invocation.envFile === undefined ? undefined : openDockerEnvFile(invocation.envFile);
  const stdio: Array<"pipe" | "ignore" | number> = envFd === undefined
    ? [stdin, "pipe", "pipe"]
    : [stdin, "pipe", "pipe", envFd];
  try {
    return spawn("docker", invocation.args, {
      stdio,
      ...(invocation.env ? { env: { ...process.env, ...invocation.env } } : {}),
    });
  } finally {
    // spawn() has already handed the child its own copy of the descriptor.
    if (envFd !== undefined) closeSync(envFd);
  }
}

/**
 * Writes `content` to a fresh owner-only file, returns a read-only descriptor
 * at offset 0, and removes the file name before returning — so the values sit
 * on disk under a name for only the length of this call, and never outlive it.
 */
export function openDockerEnvFile(content: string): number {
  const file = path.join(tmpdir(), `ci-agent-docker-env-${randomBytes(16).toString("hex")}`);
  try {
    writeFileSync(file, content, { mode: 0o600, flag: "wx" });
    return openSync(file, "r");
  } finally {
    rmSync(file, { force: true });
  }
}

function authCheckEnv(env: Record<string, string> | undefined): Record<string, string> {
  return {
    ...(env ?? {}),
    CODEGRAPH_INSTALL_ENABLED: "0",
    CODEGRAPH_INIT_ENABLED: "0",
  };
}

/**
 * A mutable tag (":latest") can move under a retained container: the deploy
 * pulls the new image but the container keeps running the old ID. Resolve the
 * tag's current ID so the reuse check can compare immutable IDs.
 */
async function currentImageId(
  dockerClient: DockerContainerClient,
  reference: string,
  inspected: DockerContainerInspection | undefined,
): Promise<string | undefined> {
  if (!inspected?.imageId || !dockerClient.resolveImageId) return undefined;
  return dockerClient.resolveImageId(reference);
}

async function createContainerOrRecoverConflict(
  dockerClient: DockerContainerClient,
  expected: PersistentContainerOptions,
  options: { containerMismatchPolicy: "recreate" | "fail"; prepareOnly?: boolean },
): Promise<void> {
  const creation = expected.creationLabels ? { ...expected, labels: expected.creationLabels } : expected;
  try {
    await dockerClient.createContainer(creation);
    return;
  } catch (error) {
    if (!isContainerNameConflict(error)) {
      throw error;
    }
  }

  const inspected = await dockerClient.inspectContainer(expected.containerName);
  const plan = planPersistentContainerReuse(inspected, expected, {
    ...options,
    expectedImageId: await currentImageId(dockerClient, expected.runnerImage, inspected),
  });
  if (plan.action === "reuse") {
    return;
  }
  if (plan.action === "defer") {
    // Someone else created it between our inspect and create; with `defer`
    // the caller asked us not to replace a stale one, so leave it be.
    expected.onStaleImageDeferred?.(plan.reason);
    return;
  }
  if (plan.action === "start") {
    if (!options.prepareOnly) await dockerClient.startContainer(expected.containerName);
    return;
  }
  if (plan.action === "fail") {
    throw new Error(plan.reason);
  }
  if (plan.action === "recreate") {
    await dockerClient.removeContainer(expected.containerName);
    await dockerClient.createContainer(creation);
    return;
  }
  throw new Error(`retained container create conflict could not be recovered: ${expected.containerName}`);
}

function isContainerNameConflict(error: unknown): boolean {
  return /Conflict|already in use|container name.*in use/i.test(messageFromError(error));
}

async function resolveLocalImageId(
  run: (args: string[]) => Promise<string>,
  reference: string,
): Promise<string | undefined> {
  try {
    return (await run(["image", "inspect", "--format", "{{.Id}}", reference])).trim() || undefined;
  } catch (error) {
    if (/No such image/i.test(error instanceof Error ? error.message : String(error))) return undefined;
    throw error;
  }
}

// docker exec inherits every launch key, including settings omitted from the new environment.
function hasLegacyBrowserEnv(env?: Record<string, string>): boolean {
  return Object.keys(env ?? {}).some(key => key.startsWith("SELENIUM_") || key === "BROWSER_ARTIFACT_ROOT");
}

function envMapFromDockerInspection(values: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf("=");
    if (separator < 0) {
      env[value] = "";
      continue;
    }
    env[value.slice(0, separator)] = value.slice(separator + 1);
  }
  return env;
}

async function disposableDockerEngineId(): Promise<string> {
  const id = (await dockerCommand(["info", "--format", "{{.ID}}"])).trim();
  if (!id) throw new Error("Docker Engine identity is unavailable");
  return id;
}

export async function removeDisposableDockerCredentialContainer(engineId: string, containerId: string): Promise<boolean> {
  if (await disposableDockerEngineId() !== engineId) return false;
  const query = ["ps", "-a", "-q", "--no-trunc", "--filter", `id=${containerId}`];
  if ((await dockerCommand(query)).trim().split("\n").includes(containerId)) {
    // Another cleanup may have won after the successful Engine query.
    await dockerCommand(["container", "rm", "--force", containerId]).catch(() => undefined);
  }
  return !(await dockerCommand(query)).trim().split("\n").includes(containerId);
}

async function stopRetainedCredentialContainer(engineId: string, containerId: string): Promise<boolean> {
  if (await disposableDockerEngineId() !== engineId) return false;
  const client = new DockerCliContainerClient();
  const stopped = (container: DockerContainerInspection | undefined) =>
    !container || (container.id === containerId && ["created", "exited", "dead"].includes(container.state));
  if (stopped(await client.inspectContainer(containerId))) return true;
  await dockerCommand(["container", "stop", "--time", "3", containerId]).catch(() => undefined);
  return stopped(await client.inspectContainer(containerId));
}

function dockerCommand(command: string[] | DockerInvocation): Promise<string> {
  const invocation = Array.isArray(command) ? { args: command } : command;
  const args = invocation.args;
  const child = spawnDocker(invocation, "ignore");
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error(`${formatDockerCommandForError(args)} failed: ${stderr.trim()}`));
    });
  });
}

export function formatDockerCommandForError(args: string[]): string {
  const keyRedacted = redactDockerArgs(args).join(" ");
  // Two passes, because they catch different things. The key-name pass above
  // handles `-e NAME=value` where the name says it is a secret. This pass
  // catches the same secret VALUE wherever else it appears in the command —
  // welded into a clone URL, an askpass argument, a shell fragment — which no
  // name-based rule can see.
  return `docker ${valueRedactor(args).redact(keyRedacted)}`;
}

/**
 * Builds a value redactor from the command's own `-e` assignments.
 *
 * The secrets are right there in the argv being formatted, so the values can
 * be recovered without threading config through every call site. Only
 * sensitive-looking names contribute, so an ordinary `-e NODE_ENV=production`
 * cannot cause "production" to be redacted out of the rest of the string.
 */
function valueRedactor(args: string[]): SecretRedactor {
  const secrets = args
    .filter((arg) => isSensitiveEnvAssignment(arg))
    .map((arg) => arg.slice(arg.indexOf("=") + 1));
  return secrets.length ? createSecretRedactor(secrets) : inertSecretRedactor;
}

function redactDockerArgs(args: string[]): string[] {
  return args.map((arg, index) => {
    const previous = args[index - 1];
    if ((previous === "-e" || previous === "--env") && isSensitiveEnvAssignment(arg)) {
      return redactEnvAssignment(arg);
    }
    if (isSensitiveEnvAssignment(arg)) {
      return redactEnvAssignment(arg);
    }
    return arg;
  });
}

function isSensitiveEnvAssignment(value: string): boolean {
  const separator = value.indexOf("=");
  if (separator <= 0) {
    return false;
  }
  return /(?:TOKEN|SECRET|PASSWORD|PRIVATE|CREDENTIAL|KEY)$/i.test(value.slice(0, separator));
}

function redactEnvAssignment(value: string): string {
  return `${value.slice(0, value.indexOf("="))}=<redacted>`;
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class InteractiveProcess extends EventEmitter {
  private readonly closed: Promise<void>;
  private terminateRequested = false;
  private childClosed = false;
  private finish: (code?: number | null) => void = () => undefined;
  private readonly startup: Promise<"found" | "missing" | "unconfirmed">;
  private settleStartup: (state: "found" | "missing" | "unconfirmed") => void = () => undefined;
  private terminal?: DockerInteractivePty;
  private readonly nativeCodexTurns = new Map<string, DockerNativeCodexTurn>();

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    cleanup?: () => Promise<void>,
    startupMarker?: string,
    ownedPeer = false,
  ) {
    super();
    this.startup = startupMarker ? new Promise((resolve) => { this.settleStartup = resolve; }) : Promise.resolve("found");
    let pending = "";
    child.stdout.on("data", (chunk) => {
      if (!startupMarker) {
        this.emit("data", String(chunk));
        return;
      }
      pending += String(chunk);
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline + 1);
        pending = pending.slice(newline + 1);
        const marker = line.trimEnd();
        if (marker === startupMarker + "_pty") {
          this.terminal = new DockerInteractivePty(child.stdin, ownedPeer ? turn => {
            if (!turn) { this.nativeCodexTurns.clear(); return; }
            this.nativeCodexTurns.set(turn.turnId, turn);
            if (this.nativeCodexTurns.size > 8) this.nativeCodexTurns.delete(this.nativeCodexTurns.keys().next().value!);
          } : undefined);
          continue;
        }
        if (marker === startupMarker + "_found" || marker === startupMarker + "_missing") {
          this.settleStartup(marker.endsWith("_found") ? "found" : "missing");
          startupMarker = undefined;
          if (pending) this.emit("data", pending);
          pending = "";
          return;
        }
        this.emit("data", line);
      }
      if (pending.length > 4096) {
        this.emit("data", pending);
        pending = "";
      }
    });
    child.stderr.on("data", (chunk) => {
      if (this.terminal) this.terminal.readControl(chunk, text => this.emit("data", text));
      else this.emit("data", String(chunk));
    });
    this.closed = new Promise((resolve) => {
      let finished = false;
      const finish = (code?: number | null) => {
        if (finished) return;
        finished = true;
        this.settleStartup("unconfirmed");
        this.terminal?.close();
        this.nativeCodexTurns.clear();
        void (async () => {
          try {
            await cleanup?.();
          } catch (cleanupError) {
            this.emit("cleanupError", cleanupError);
          } finally {
            this.emit("close", code);
            resolve();
          }
        })();
      };
      this.finish = finish;
      child.on("error", () => {
        this.childClosed = true;
        finish();
      });
      child.on("close", (code) => {
        this.childClosed = true;
        finish(code);
      });
    });
  }

  async readNativeCodexTurn(isCurrent: () => Promise<boolean>, turnId?: string) {
    if (this.childClosed || this.terminateRequested) return;
    const turn = turnId ? this.nativeCodexTurns.get(turnId) : [...this.nativeCodexTurns.values()].at(-1);
    if (!turn) return;
    const sameTurn = () => this.nativeCodexTurns.get(turn.turnId) === turn && !this.childClosed && !this.terminateRequested;
    const preview = await this.terminal?.readOwnedTurn(turn);
    if (preview && await isCurrent() && sameTurn()) return { ...turn, preview, isCurrent: sameTurn };
  }

  async waitForExecutable(signal?: AbortSignal): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: ReturnType<typeof addAbortListener> | undefined;
    try {
      signal?.throwIfAborted();
      const timeout = new Promise<"unconfirmed">((resolve) => {
        if (signal) abort = addAbortListener(signal, () => resolve("unconfirmed"));
        timer = setTimeout(() => resolve("unconfirmed"), INTERACTIVE_STARTUP_TIMEOUT_MS);
        timer.unref();
      });
      const state = await Promise.race([this.startup, timeout]);
      signal?.throwIfAborted();
      if (state === "found") return;
      if (state === "missing") throw new InteractiveExecutableUnavailableError();
      throw new Error("Docker could not confirm that the interactive agent executable is available");
    } finally {
      clearTimeout(timer);
      abort?.[Symbol.dispose]();
    }
  }

  async prepareTerminalResize(signal?: AbortSignal): Promise<boolean> {
    await this.waitForExecutable(signal);
    return this.terminal !== undefined;
  }

  resize(cols: number, rows: number, authorize?: () => Promise<void>): Promise<{ cols: number; rows: number }> {
    if (!this.terminal) throw new Error("Docker terminal resize is unavailable");
    return this.terminal.resize(cols, rows, authorize);
  }

  write(input: string | Buffer): void {
    if (this.terminal) this.terminal.write(input);
    else this.child.stdin.write(input);
  }

  terminate(): Promise<void> {
    if (!this.terminateRequested) {
      this.terminateRequested = true;
      if (this.terminal) this.child.stdin.end();
      else this.child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (this.childClosed) return;
        this.child.kill("SIGKILL");
        const finishTimer = setTimeout(() => this.finish(), RUNNER_CANCEL_GRACE_MS);
        finishTimer.unref?.();
      }, RUNNER_CANCEL_GRACE_MS);
      killTimer.unref?.();
    }
    return this.closed;
  }
}
