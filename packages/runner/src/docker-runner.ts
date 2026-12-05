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

import { createSecretRedactor, inertSecretRedactor, type SecretRedactor } from "@ci-agent/shared";
import type { AgentName } from "@ci-agent/shared";
import { agentProbeCommand } from "./auth.ts";
import { buildRunnerCommand } from "./commands.ts";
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

import { InteractiveExecutableUnavailableError } from "./agent-runner.ts";

export { InteractiveExecutableUnavailableError } from "./agent-runner.ts";
export type { AuthCheckOptions, InteractiveLoginOptions, InteractiveSessionOptions, PersistentContainerOptions, RunnerEvents } from "./agent-runner.ts";

const RUNNER_AGENT_ENV = "CI_AGENT_RUNNER_AGENT";
const INTERACTIVE_CLEANUP_ATTEMPTS = 3;
const INTERACTIVE_STARTUP_TIMEOUT_MS = 120_000;
export const DOCKER_NATIVE_TERMINAL_IMAGE_LABEL = "io.dev-agent.terminal-pty";

export type DockerVolumeMount = RunnerVolumeMount;

export type PlaywrightTaskBrowserPolicy = RunnerPlaywrightPolicy;

export function playwrightTaskOwnerArgs(input: PlaywrightTaskBrowserPolicy & {
  taskId: string;
  artifactRoot: string;
  createArtifactRoot?: true;
  relay?: true;
}): string[] {
  const serialized = input.relay ? { ...input, proxyUrl: undefined } : input;
  return ["/usr/local/bin/node", "/opt/ci-agent/playwright-task-owner.mjs", JSON.stringify(serialized), "--"];
}

export interface ExecutePromptOptions extends BatchExecutionOptions {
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

export type ObserveBoundRetainedExec = ((identity: Readonly<{
  taskId: string;
  containerId: string;
  imageId: string;
  execId: string;
  commandHash: string;
}>, redactor?: RetainedContainerExecution["receiptRedactor"]) => {
  observe(source: "stdout" | "stderr", data: Buffer): void;
  complete(exitCode: number): Promise<void>;
} | undefined) & { requiresOriginalRedactor?: boolean };

export class RetainedDockerExecUnconfirmedError extends Error {
  constructor() {
    super("A previous retained Docker execution is unconfirmed. Its workspace was preserved without restarting it.");
  }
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
  ) {}

  /**
   * What a retained container was launched as — its image, the agent its
   * entrypoint initialised for (`CI_AGENT_RUNNER_AGENT`) — and whether it is
   * currently running (`docker exec` needs that). Undefined when the container
   * does not exist.
   */
  async containerLaunch(
    containerName: string,
  ): Promise<{
    image: string;
    imageId?: string;
    containerId?: string;
    agent?: string;
    running: boolean;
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
      const agent = envMapFromDockerInspection(inspection.Config?.Env ?? [])[RUNNER_AGENT_ENV];
      const labels = inspection.Config?.Labels;
      return {
        image: inspection.Config?.Image ?? "",
        ...(inspection.Id ? { containerId: inspection.Id } : {}),
        ...(inspection.Image ? { imageId: inspection.Image } : {}),
        running: inspection.State?.Status === "running",
        ...(agent ? { agent } : {}),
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
            ...agentMounts.map(mount => mount.destination === artifactRoot ? { ...mount, readOnly: true } : mount),
            { source: commands, destination: PLAYWRIGHT_COMMAND_MOUNT, readOnly: true },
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
    name: string, signal?: AbortSignal) {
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
      if (!await reservation.bind(identity)) throw new Error("Disposable Docker credential ownership changed before start");
      return { containerId, async retire() {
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
    const terminalCommand = options.nativeTerminal ? buildDockerInteractiveRunnerCommand : buildInteractiveRunnerCommand;
    const command = terminalCommand(
      buildRunnerCommand({
        agent: options.agent,
        mode: "interactive",
        workspace,
        supportsYolo: true,
        executable: options.executables?.[options.agent],
        codexConfigOverrides: options.codexConfigOverrides,
        extraArgs: options.extraArgs,
      }),
      workspace, startupMarker,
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
        options.reserveDisposableCredential, name, startupMarker, options.abortSignal,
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
    name: string, startupMarker?: string, signal?: AbortSignal,
  ): Promise<InteractiveProcess> {
    const prepared = await this.prepareDisposableCredential(invocation, reserve, name, signal);
    let retirement: Promise<void> | undefined;
    const retire = () => retirement ??= prepared.retire();
    try {
      signal?.throwIfAborted();
      const child = spawnDocker({ args: ["start", "--attach", "--interactive", prepared.containerId] }, "pipe");
      return Object.assign(new InteractiveProcess(child, retire, startupMarker), { confirmCredentialStopped: retire });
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
      if (options.bindEngineExec && this.retainedEngine &&
          (!this.observeBoundRetainedExec?.requiresOriginalRedactor || options.receiptRedactor)) {
        return this.executeBoundRetainedExec(this.retainedEngine, options, events, identity, command);
      }
      if (!await options.beforeRetainedDispatch(identity)) throw new Error("Retained Docker launch identity could not be recorded");
      container = inspected.containerId;
    }
    const child = spawnDocker(buildDockerExecArgs({ containerName: container, env: options.env, command }), "pipe");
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
    for (const handle of [...(this.activeExecutions.get(taskId) ?? [])]) {
      handle.cancel(reason);
    }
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
    const command = buildRunnerCommand(mode === "nonInteractive" ? {
      ...options, mode, workspace, supportsYolo: true, executable: options.executables?.[options.agent],
    } : {
      agent: options.agent, mode, workspace, supportsYolo: true, executable: options.executables?.[options.agent],
      codexConfigOverrides: options.codexConfigOverrides, extraArgs: options.extraArgs,
    });
    const browser = mode === "nonInteractive" && "playwrightBrowser" in options ? options.playwrightBrowser : undefined;
    const browserDir = options.env?.BROWSER_TASK_ARTIFACT_DIR;
    if (browser && (options.containerName || options.dockerNetwork !== "none" || !browserDir
        || !options.volumeMounts?.some(mount => mount.destination === browserDir && mount.source === browserDir && mount.readOnly === isolatedBrowser))) {
      throw new Error("Playwright requires a disposable Docker task, scoped egress and a task artifact mount");
    }
    if (browser?.preview && !isolatedBrowser) throw new Error("Playwright preview requires an independent publisher");
    const terminalCommand = "nativeTerminal" in options && options.nativeTerminal
      ? buildDockerInteractiveRunnerCommand : buildInteractiveRunnerCommand;
    const wrappedCommand = mode === "interactive"
      ? terminalCommand(command, workspace, startupMarker)
      : buildGitLabAuthPreflightRunnerCommand(command, {
        consumePromptStdin: true,
        workspace,
        waitForCodeGraph: options.agent === "codex",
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
    if (egressSocket) {
      args.push("--mount", `type=bind,source=${egressSocket},target=${dockerPlaywrightEgressMount},readonly`);
    }
    // nonInteractive keeps previous behavior (stdin stream attached, no host TTY required)
    // interactive uses script -qec inside container to provide a pseudo-terminal.

    if (options.workspaceHostPath) {
      args.push("-v", `${options.workspaceHostPath}:${resolveWorkspaceContainerPath(options)}`);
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
  ): Promise<number> {
    const { containerId, imageId } = identity;
    const container = await engine.inspectContainer(containerId);
    if (!container.State.Running || container.Id !== containerId || container.Image !== imageId) {
      throw new Error("Retained Docker Engine target changed");
    }
    options.abortSignal?.throwIfAborted();
    const env = dockerEnvEntries(options.env, undefined).map(([name, value]) => `${name}=${value}`);
    let unregister: (() => void) | undefined;
    let uncertainExecution = true;
    try {
      // A lost create response does not prove absence. From this point through
      // receipt publication, leave the original retained execution unconfirmed.
      const execId = await engine.createAttachedExec(containerId, command, env);
      const commandHash = (argv: string[]) => createHash("sha256").update(JSON.stringify(argv)).digest("hex");
      const hash = commandHash(command);
      const inspect = async () => {
        const actual = await engine.inspectExec(execId);
        if (actual.ID !== execId || actual.ContainerID !== containerId ||
            commandHash([actual.ProcessConfig.entrypoint, ...actual.ProcessConfig.arguments]) !== hash) {
          throw new RetainedDockerExecUnconfirmedError();
        }
        return actual;
      };
      if ((await inspect()).Running) throw new RetainedDockerExecUnconfirmedError();
      // An exact non-running Exec has no output to recover before Start.
      uncertainExecution = false;
      if (!await options.beforeRetainedDispatch?.({ ...identity, engine: { execId, commandHash: hash } })) {
        throw new Error("Retained Docker execution dispatch was not authorized");
      }
      const stream = new AbortController();
      unregister = this.registerExecution(options.taskId, { cancel: () => {
        if (stream.signal.aborted) return;
        stream.abort();
        if (uncertainExecution) terminateContainerTask(containerId, executionNameOf(options));
      } }, options.abortSignal);
      stream.signal.throwIfAborted();
      const observer = this.observeBoundRetainedExec?.(
        { ...identity, taskId: options.taskId, execId, commandHash: hash }, options.receiptRedactor,
      );
      uncertainExecution = true;
      await engine.runAttachedOutput(execId, { stdin: options.prompt, signal: stream.signal }, (source, data) => {
        observer?.observe(source, data);
        if (source === "stdout") events.onStdout(String(data));
        else events.onStderr(String(data));
      });
      const result = await inspect();
      if (result.Running || !Number.isInteger(result.ExitCode) || result.ExitCode < 0 || result.ExitCode > 255) {
        throw new RetainedDockerExecUnconfirmedError();
      }
      if (observer) {
        stream.signal.throwIfAborted();
        await observer.complete(result.ExitCode);
      }
      return result.ExitCode;
    } catch (error) {
      if (!uncertainExecution) throw error;
      throw new RetainedDockerExecUnconfirmedError();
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
  args.push(options.runnerImage, ...buildInteractiveRunnerCommand(options.command));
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

export function buildGitLabAuthPreflightRunnerCommand(
  command: string[],
  options: {
    consumePromptStdin: boolean;
    workspace?: string;
    taskId?: string;
    /**
     * Run the CodeGraph preflight (default true). Auth and model probes pass
     * false: they never use the index, and a cold `codegraph init` there used
     * to burn its whole timeout before the real run started it again.
     */
    codegraph?: boolean;
    axNativeCodeGraph?: "codex" | "opencode";
    waitForCodeGraph?: boolean;
    foregroundOwner?: readonly string[];
    startupMarker?: string;
  },
): string[] {
  const taskPidFile = options.taskId ? runnerTaskPidFile(options.taskId) : undefined;
  const cleanupTargets = [
    options.consumePromptStdin ? '"$prompt_file"' : undefined,
    taskPidFile ? '"$task_pid_file"' : undefined,
  ].filter((target): target is string => Boolean(target));
  const promptRedirect = options.consumePromptStdin && !options.foregroundOwner ? ' < "$prompt_file"' : "";
  const ownerArgs = options.foregroundOwner ?? [];
  const commandInvocation = shellQuoteArgs([...ownerArgs, ...command]) + promptRedirect;
  const useCodeGraphStartup = (options.axNativeCodeGraph === "codex" || options.waitForCodeGraph) && !command.some(argument =>
    /^\s*(?:mcp_servers(?:\.|\s*=)|mcp_optional_startup_grace_ms\s*=)/.test(argument));
  const codegraphInvocation = useCodeGraphStartup ? shellQuoteArgs([
    ...ownerArgs, command[0]!, "-c", "mcp_optional_startup_grace_ms=0", "-c", "mcp_servers.codegraph.startup_timeout_sec=5",
    ...command.slice(1),
  ]) + promptRedirect : undefined;
  const launchCommand = [
    ...(codegraphInvocation ? [
      "if [ -r /opt/ci-agent/ax-native-codegraph-config.mjs ] &&",
      `  [ "$(timeout -k 1 5 node /opt/ci-agent/ax-native-codegraph-config.mjs ${shellQuote(command[0]!)})" = codegraph-only ]; then`,
      `  exec ${codegraphInvocation}`,
      "fi",
    ] : []),
    `exec ${commandInvocation}`,
  ];
  const preflightScript = [
    gitLabAuthPreflightScript(),
    ...(options.codegraph === false ? [] : codeGraphPreflightScript(options.workspace)),
    ...(options.axNativeCodeGraph ? [
      "if [ -r /opt/ci-agent/ax-native-codegraph-install ]; then",
      "  timeout -k 2 15 sh /opt/ci-agent/ax-native-codegraph-install </dev/null >/dev/null ||",
      "    printf '%s\\n' 'ci-agent runner: AX CodeGraph setup unavailable' >&2",
      "fi",
    ] : []),
  ];
  const script = [
    "set -e",
    // The image WORKDIR is an empty /work. Codex (-C) and opencode (--dir) take
    // the workspace as a flag, Claude Code does not — it works in cwd — so the
    // wrapper enters the workspace for every agent rather than trusting each
    // CLI's own option. `docker exec` sets no cwd either, so this is the only
    // place both launch paths share.
    ...(options.workspace ? [`cd ${shellQuote(options.workspace)}`] : []),
    ...(options.startupMarker ? [
      `if ! executable="$(command -v ${shellQuote(command[0]!)})" || [ ! -f "$executable" ] || [ ! -x "$executable" ]; then`,
      `  echo ${shellQuote(options.startupMarker + "_missing")}; exit 127`,
      'fi',
      `echo ${shellQuote(options.startupMarker + "_found")}`,
    ] : []),
    ...(taskPidFile
      ? [
          `task_pid_file=${shellQuote(taskPidFile)}`,
          'rm -f "$task_pid_file"',
        ]
      : []),
    ...(options.consumePromptStdin
      ? [
          'prompt_file="$(mktemp)"',
        ]
      : []),
    ...(cleanupTargets.length > 0 ? [`trap 'rm -f ${cleanupTargets.join(" ")}' EXIT`] : []),
    ...(options.consumePromptStdin ? ['cat > "$prompt_file"'] : []),
    ...(taskPidFile
      ? taskScopedRunnerScript(launchCommand, cleanupTargets, preflightScript)
      : [
          ...preflightScript,
          ...(options.foregroundOwner ? ['exec < "$prompt_file"', 'rm -f "$prompt_file"'] : []),
          ...launchCommand,
        ]),
  ].join("\n");

  return ["sh", "-lc", script];
}

function taskScopedRunnerScript(
  launchCommand: string[],
  cleanupTargets: string[],
  preflightScript: string[],
): string[] {
  const cleanupCommand = cleanupTargets.length > 0 ? `rm -f ${cleanupTargets.join(" ")}` : "true";
  return [
    'runner_pid=""',
    "cleanup_task() {",
    '  status="$?"',
    '  if [ -n "${runner_pid:-}" ]; then',
    '    kill -TERM "$runner_pid" 2>/dev/null || true',
    "  fi",
    `  ${cleanupCommand}`,
    '  exit "$status"',
    "}",
    "forward_task_signal() {",
    '  signal="$1"',
    '  if [ -n "${runner_pid:-}" ]; then',
    '    kill "-$signal" "$runner_pid" 2>/dev/null || true',
    "  fi",
    "}",
    "trap cleanup_task EXIT",
    "trap 'forward_task_signal TERM' TERM",
    "trap 'forward_task_signal INT' INT",
    "run_task() {",
    ...preflightScript,
    ...launchCommand,
    "}",
    "run_task &",
    'runner_pid="$!"',
    'printf "%s\\n" "$runner_pid" > "$task_pid_file"',
    "set +e",
    'wait "$runner_pid"',
    'exit_code="$?"',
    "set -e",
    'runner_pid=""',
    cleanupCommand,
    'exit "$exit_code"',
  ];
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

function runnerTaskPidFile(taskId: string): string {
  return `/tmp/ci-agent-task-${sanitizeIdentifier(taskId)}.pid`;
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

export function buildInteractiveRunnerCommand(command: string[], workspace?: string, startupMarker?: string): string[] {
  const script = buildInteractiveTerminalScript(command, workspace, startupMarker);
  return ["sh", "-lc", `script -q /dev/null -c ${shellQuoteArgs([script])}`];
}

function buildInteractiveTerminalScript(command: string[], workspace?: string, startupMarker?: string): string {
  const [, , preflightScript] = buildGitLabAuthPreflightRunnerCommand(command, {
    consumePromptStdin: false,
    ...(workspace ? { workspace } : {}),
    ...(startupMarker ? { startupMarker } : {}),
  });
  if (!preflightScript) {
    throw new Error("Failed to build interactive session runner command");
  }
  return interactiveTerminalScript(preflightScript);
}

function buildDockerInteractiveRunnerCommand(command: string[], workspace?: string, marker?: string): string[] {
  if (!marker) throw new Error("Docker terminal startup marker is required");
  const script = buildInteractiveTerminalScript(command, workspace, marker);
  return ["sh", "-lc", [
    "# ci-agent native terminal",
    `echo ${shellQuote(marker + "_pty")}`,
    `exec /usr/bin/python3 /opt/ci-agent/docker-session-pty.py ${shellQuoteArgs(["sh", "-lc", script])}`,
  ].join("\n")];
}

function interactiveTerminalScript(commandScript: string): string {
  return [
    'term="${TERM:-xterm-256color}"',
    'columns="${COLUMNS:-120}"',
    'lines="${LINES:-40}"',
    'case "$columns" in ""|*[!0-9]*) columns=120 ;; esac',
    'case "$lines" in ""|*[!0-9]*) lines=40 ;; esac',
    'if [ "$columns" -lt 20 ] 2>/dev/null; then columns=120; fi',
    'if [ "$lines" -lt 5 ] 2>/dev/null; then lines=40; fi',
    'export TERM="$term" COLUMNS="$columns" LINES="$lines"',
    'stty cols "$columns" rows "$lines" 2>/dev/null || true',
    commandScript,
  ].join("\n");
}

function sanitizeIdentifier(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

/**
 * GIT_ASKPASS for GitLab over HTTPS. A write task's launch-time GITLAB_TOKEN is
 * the actor's OAuth token, which can expire or be retired by a refresh before
 * the agent pushes. When the server handed the run a credential grant, ask it
 * for the actor's current token on every prompt; any failure (old server, no
 * curl/wget, task no longer running) falls back to the launch-time token, so
 * the worst case is today's behaviour.
 */
function gitAskPassScript(): string[] {
  return [
    "#!/bin/sh",
    // Git calls GIT_ASKPASS for every HTTPS host (private deps included). Only
    // the configured GitLab origin may get a GitLab token; others get nothing.
    "q=\"'\"",
    'target="${1#*$q}"; target="${target%%$q*}"',
    // Compare scheme + host + effective port, case-insensitively, so a
    // same-origin redirect that drops an explicit default port still matches.
    'origin_of() { o_scheme="$(printf "%s" "${1%%://*}" | tr "A-Z" "a-z")"; o_host="${1#*://}"; o_host="${o_host%%/*}"; o_host="$(printf "%s" "${o_host##*@}" | tr "A-Z" "a-z")"; case "$o_scheme:$o_host" in https:*:443) o_host="${o_host%:443}" ;; http:*:80) o_host="${o_host%:80}" ;; esac; printf "%s://%s" "$o_scheme" "$o_host"; }',
    'allowed="${GITLAB_URL:-}"',
    'case "$target" in *://*) ;; *) exit 0 ;; esac',
    'if [ -z "$allowed" ] || [ "$(origin_of "$target")" != "$(origin_of "$allowed")" ]; then exit 0; fi',
    'case "$1" in *sername*) printf "%s" oauth2; exit 0 ;; esac',
    'if [ -n "${CI_AGENT_GIT_CREDENTIAL_URL:-}" ] && [ -n "${CI_AGENT_GIT_CREDENTIAL_GRANT:-}" ]; then',
    '  fresh=""',
    "  if command -v curl >/dev/null 2>&1; then",
    // A transfer cut off mid-body exits non-zero but may leave a token-shaped
    // prefix; discard it so git falls back to the launch-time token.
    // -q first ignores ~/.curlrc (which could enable --location); only a
    // direct 200 counts, so a 3xx with a short text body is never a password.
    '    fresh="$(curl -q -fsS --max-time 15 --max-redirs 0 -w " %{http_code}" -H "Authorization: Bearer $CI_AGENT_GIT_CREDENTIAL_GRANT" "$CI_AGENT_GIT_CREDENTIAL_URL" 2>/dev/null)" || fresh=""',
    '    case "$fresh" in *" 200") fresh="${fresh% 200}" ;; *) fresh="" ;; esac',
    // Never follow redirects: the grant rides in the Authorization header and
    // must reach only the exchange URL itself (curl does not follow without -L).
    "  elif command -v wget >/dev/null 2>&1; then",
    // Same rule as curl: only a direct 200 counts. -o pins the -S header log to
    // this call's file even if a wgetrc sets its own logfile; options precede the
    // URL (POSIXLY_CORRECT stops parsing there) and one try bounds the wait.
    '    wget_headers="$(mktemp)"',
    '    fresh="$(wget -S -qO- -T 15 --tries=1 --max-redirect=0 -o "$wget_headers" --header="Authorization: Bearer $CI_AGENT_GIT_CREDENTIAL_GRANT" "$CI_AGENT_GIT_CREDENTIAL_URL" 2>/dev/null)" || fresh=""',
    '    grep -q "^ *HTTP/[0-9.]* 200" "$wget_headers" 2>/dev/null || fresh=""',
    '    rm -f "$wget_headers"',
    "  fi",
    // Only a token-shaped answer counts: a misrouted URL can return 200 HTML.
    '  case "$fresh" in ""|*[!A-Za-z0-9_.-]*) ;; *) printf "%s" "$fresh"; exit 0 ;; esac',
    "fi",
    'printf "%s" "${GITLAB_TOKEN:-}"',
  ];
}

function gitLabAuthPreflightScript(): string {
  return [
    'if [ -n "${GITLAB_TOKEN:-}" ]; then',
    '  git_askpass="$(mktemp)"',
    // Quoted heredoc: nothing below expands now; the askpass reads its env when git calls it.
    "  cat > \"$git_askpass\" <<'CI_AGENT_GIT_ASKPASS'",
    ...gitAskPassScript(),
    "CI_AGENT_GIT_ASKPASS",
    '  chmod 700 "$git_askpass"',
    '  export GIT_ASKPASS="$git_askpass" GIT_TERMINAL_PROMPT=0',
    'fi',
    'if command -v glab >/dev/null 2>&1 && [ -n "${GITLAB_TOKEN:-}" ]; then',
    '  host="${GITLAB_HOST:-${GL_HOST:-}}"',
    '  if [ -z "$host" ] && [ -n "${GITLAB_URL:-}" ]; then',
    '    host="${GITLAB_URL#http://}"',
    '    host="${host#https://}"',
    '    host="${host%%/*}"',
    '    host="${host%%:*}"',
    "  fi",
    '  protocol="https"',
    '  case "${GITLAB_URL:-}" in http://*) protocol="http" ;; esac',
    '  if [ -n "$host" ] && ! glab auth status --hostname "$host" >/dev/null 2>&1; then',
    '    printf \'%s\' "$GITLAB_TOKEN" | glab auth login --hostname "$host" --api-protocol "$protocol" --git-protocol ssh --stdin >/dev/null 2>&1 || true',
    "  fi",
    "fi",
  ].join("\n");
}

export function codeGraphPreflightScript(workspace: string | undefined): string[] {
  if (!workspace) {
    return [];
  }
  return [
    'case "${CODEGRAPH_INIT_ENABLED:-1}" in',
    "  0|false|FALSE|False|no|NO|No|off|OFF|Off) codegraph_enabled=0 ;;",
    "  *) codegraph_enabled=1 ;;",
    "esac",
    'if [ "$codegraph_enabled" = "1" ]; then',
    // Best-effort: a stalled index/sync must not hold the task until its own
    // timeout. A timed-out step takes the existing "continuing without" path.
    "  codegraph_bounded() {",
    '    if command -v timeout >/dev/null 2>&1; then timeout -k 10 "${CODEGRAPH_TIMEOUT_SECONDS:-120}" codegraph "$@"; else codegraph "$@"; fi',
    "  }",
    // A failed step reports why, not its raw output: CodeGraph draws a colour
    // progress bar redrawn in place, and dumping that log tail filled the review
    // comment's 重要事件 with escape codes. Keep a few readable lines: strip
    // escape sequences, split redraws, drop control bytes, progress frames and
    // blank lines. GNU `timeout` exits 124 (137 once -k had to kill); busybox
    // `timeout` instead reports the signal it sent, SIGTERM: 143.
    "  codegraph_timed_out() {",
    '    case "$1" in 124|137|143) return 0 ;; *) return 1 ;; esac',
    "  }",
    "  codegraph_report_failure() {",
    '    if codegraph_timed_out "$1"; then',
    '      printf \'%s\\n\' "ci-agent runner: codegraph timed out after ${CODEGRAPH_TIMEOUT_SECONDS:-120}s" >&2',
    "    else",
    '      printf \'%s\\n\' "ci-agent runner: codegraph exited with status $1" >&2',
    "    fi",
    "    codegraph_esc=\"$(printf '\\033')\"",
    '    tr \'\\r\' \'\\n\' <"$codegraph_log" | LC_ALL=C sed -e "s|${codegraph_esc}\\[[0-9;?]*[ -/]*[@-~]||g" | LC_ALL=C tr -d \'\\000-\\010\\013-\\037\\177\' | grep -v -e \'█\' -e \'░\' -e \'^[[:space:]]*$\' | uniq | tail -n 5 >&2 || true',
    "  }",
    `  codegraph_workspace=${shellQuote(workspace)}`,
    '  if [ -d "$codegraph_workspace" ]; then',
    "    if ! command -v codegraph >/dev/null 2>&1; then",
    '      printf \'%s\\n\' "ci-agent runner: codegraph is not installed" >&2',
    "    else",
    '      codegraph_log="$(mktemp)"',
    // The ready marker says "the last CodeGraph step here finished": the server
    // seeds new workspaces only from indexes that carry it. It is dropped
    // before every step, so an index a timeout or crash interrupted never has
    // it, and written only after a step exits 0. Name shared with
    // CODEGRAPH_READY_MARKER in apps/server/src/codegraph-seed.ts.
    '      codegraph_ready="$codegraph_workspace/.codegraph/ci-agent-ready"',
    '      rm -f "$codegraph_ready"',
    '      if [ -f "$codegraph_workspace/.codegraph/codegraph.db" ]; then',
    "        codegraph_status=0",
    '        codegraph_bounded sync --quiet "$codegraph_workspace" >"$codegraph_log" 2>&1 || codegraph_status=$?',
    // A sync that failed outright may still be fixed by a full index; one
    // that ran out of time will not be, and a second bounded step only
    // doubles the wait.
    '        if [ "$codegraph_status" != "0" ] && ! codegraph_timed_out "$codegraph_status"; then',
    "          codegraph_status=0",
    '          codegraph_bounded index --quiet "$codegraph_workspace" >>"$codegraph_log" 2>&1 || codegraph_status=$?',
    "        fi",
    '        if [ "$codegraph_status" = "0" ]; then',
    '          printf \'%s\\n\' "ci-agent runner: codegraph refresh completed for $codegraph_workspace" >&2',
    '          date +%s >"$codegraph_ready" 2>/dev/null || true',
    "        else",
    '          printf \'%s\\n\' "ci-agent runner: codegraph refresh failed in $codegraph_workspace; continuing without refreshed index" >&2',
    '          codegraph_report_failure "$codegraph_status"',
    "        fi",
    "      else",
    "        codegraph_status=0",
    '        codegraph_bounded init "$codegraph_workspace" >"$codegraph_log" 2>&1 || codegraph_status=$?',
    '        if [ "$codegraph_status" = "0" ]; then',
    '          printf \'%s\\n\' "ci-agent runner: codegraph init completed for $codegraph_workspace" >&2',
    '          date +%s >"$codegraph_ready" 2>/dev/null || true',
    "        else",
    '          printf \'%s\\n\' "ci-agent runner: codegraph init failed in $codegraph_workspace; continuing without codegraph" >&2',
    '          codegraph_report_failure "$codegraph_status"',
    "        fi",
    "      fi",
    '      rm -f "$codegraph_log"',
    "    fi",
    "  fi",
    "fi",
  ];
}

function shellQuoteArgs(args: string[]): string {
  return args.map(shellQuote).join(" ");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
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
  try {
    await dockerClient.createContainer(expected);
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
    await dockerClient.createContainer(expected);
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

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    cleanup?: () => Promise<void>,
    startupMarker?: string,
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
          this.terminal = new DockerInteractivePty(child.stdin);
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
