import type { EventEmitter } from "node:events";
import type { AgentName } from "@ci-agent/shared";
import type { ExecutePromptOptions, PersistentContainerOptions } from "./docker-runner.ts";

export interface RunnerVolumeMount {
  source: string;
  destination: string;
  readOnly?: boolean;
}

export interface InteractiveSessionOptions {
  nativeTerminal?: boolean;
  taskId: string;
  agent: AgentName;
  projectPath: string;
  sourceBranch?: string;
  runnerImage: string;
  env?: Record<string, string>;
  secretEnv?: Record<string, string>;
  executables?: Partial<Record<AgentName, string>>;
  volumeMounts?: RunnerVolumeMount[];
  dockerNetwork?: string;
  containerName?: string;
  workspaceHostPath?: string;
  workspaceContainerPath?: string;
  /** Per-launch `-c` overrides for codex; see RunnerCommandOptions. */
  codexConfigOverrides?: string[];
  /** Extra CLI flags for claude/opencode (see RunnerCommandOptions.extraArgs). */
  extraArgs?: string[];
}

/**
 * A credential interactive-login container (#82 P2-9). Deliberately NOT an
 * `InteractiveSessionOptions`: there is no task, no project, no workspace and
 * no GitLab token — the container exists only to run one CLI's own login flow
 * against one mounted credential directory. The command is passed in whole
 * because which subcommand logs an agent in is a server-side decision the
 * runner must not guess.
 */
export interface InteractiveLoginOptions {
  /** Container name; also the `--name` and the handle the caller stops it by. */
  containerName: string;
  agent: AgentName;
  runnerImage: string;
  /** Complete login argv, executable included. */
  command: string[];
  env?: Record<string, string>;
  volumeMounts?: RunnerVolumeMount[];
  dockerNetwork?: string;
  labels: Record<string, string>;
}

export interface AuthCheckOptions {
  taskId: string;
  agent: AgentName;
  runnerImage: string;
  env?: Record<string, string>;
  executables?: Partial<Record<AgentName, string>>;
  volumeMounts?: RunnerVolumeMount[];
  dockerNetwork?: string;
  containerName?: string;
  workspaceHostPath?: string;
  workspaceContainerPath?: string;
  abortSignal?: AbortSignal;
  /**
   * Ask the provider whether it accepts the login instead of only reading the
   * local credential file (see `buildLiveAuthCheckCommand`). For the console's
   * credential verify; ignored for agents without a provider-side check.
   */
  live?: boolean;
}

export interface RunnerEvents {
  onStdout: (line: string) => void;
  onStderr: (line: string) => void;
}

/**
 * Which sandbox backend executes agent work. `docker` (the compose deployment:
 * a local daemon via docker.sock) is the only implementation today and the
 * default; `ax` uses AX/Substrate, `sandbox` is reserved.
 */
export type RunnerBackend = "docker" | "ax" | "sandbox";

/**
 * The surface the server depends on to run agents in a sandbox. Extracted from
 * `DockerAgentRunner` verbatim so the server can be wired against a backend
 * other than the local Docker daemon; the names still read "container"
 * because that is what every caller means today. Method contracts are those of
 * `DockerAgentRunner` — see it for the per-method semantics.
 */
export type TerminalResizePreparation = boolean | "verified-no-tty";

/** Interactive IO contract shared by local and remote process transports. */
export interface InteractiveProcessHandle extends EventEmitter {
  /** Pull-based transports resume output for this same process from the last observed offset.
   * Install data, redaction and close handlers first. An active observer is reused.
   * A lost observer reports transportError; only confirmed termination emits close.
   * Push-based transports deliver output without this capability. */
  resumeOutput?(): void;
  /** Docker checks the selected executable inside the actual container before advertising a session. */
  waitForExecutable?(signal?: AbortSignal): Promise<void>;
  /** Confirmed output modes at a recovered stream offset; contains no historical text. */
  getInitialTerminalModes?(): string;
  /** Read the last confirmed size; reject if a prior terminal operation is unconfirmed. */
  readFixedTerminalSize?(): { cols: number; rows: number } | undefined;
  /** Explicitly bind an image-pinned native PTY; false preserves the legacy protocol; verified-no-tty permits a guarded fixed attachment. */
  prepareTerminalResize?(signal?: AbortSignal): Promise<TerminalResizePreparation>;
  /** A barrier in the input queue; acknowledgement requires exact PTY readback. */
  resize?(cols: number, rows: number, authorize?: () => Promise<void>): Promise<{ cols: number; rows: number }>;
  /** Binary terminal input remains bytes; wheel marks a single fallback up/down arrow. */
  write(input: string | Buffer, options?: { kind: "wheel" }): void;
  terminate(): Promise<void>;
}

export type BatchExecutionContinuation = { kind: "resume" | "fork"; id: string };

/** Batch requests use a continuation intent. Concrete adapters may also accept their legacy option. */
export type BatchExecutionOptions = Omit<ExecutePromptOptions, "codexResumeSessionId" | "codexForkSessionId">;

export interface RetainedContainerExecution {
  containerName: string;
  bindEngineExec?: boolean;
  /** Original owner's redactor for the complete private receipt. */
  receiptRedactor?: { redact(text: string): string };
  beforeRetainedDispatch?: (identity: {
    containerId: string;
    imageId: string;
    engine?: { execId: string; commandHash: string };
  }) => Promise<boolean>;
}

export interface AgentRunner {
  /** Launch facts of a retained sandbox; undefined when it does not exist. */
  containerLaunch(containerName: string): Promise<{
    image: string;
    imageId?: string;
    agent?: string;
    running: boolean;
    labels?: Record<string, string>;
    mountSources?: string[];
  } | undefined>;
  /** Image ID a reference currently resolves to; undefined when not available. */
  imageId(reference: string): Promise<string | undefined>;
  /** An image's labels; undefined when the image cannot be probed. */
  imageLabels(reference: string): Promise<Record<string, string> | undefined>;
  /** Host paths currently mounted into running sandboxes (retention guard). */
  listRunningContainerMountSources(): Promise<string[]>;
  checkAuth(options: AuthCheckOptions, events: RunnerEvents): Promise<number>;
  listModels(options: AuthCheckOptions, events: RunnerEvents): Promise<number>;
  executePrompt(options: BatchExecutionOptions, events: RunnerEvents): Promise<number>;
  startInteractive(options: InteractiveSessionOptions): InteractiveProcessHandle | Promise<InteractiveProcessHandle>;
  startInteractiveLogin(options: InteractiveLoginOptions): InteractiveProcessHandle | Promise<InteractiveProcessHandle>;
  removeContainersByLabel(key: string, value: string): Promise<number>;
  ensurePersistentContainer(options: PersistentContainerOptions): Promise<string>;
  executePromptInContainer(
    options: BatchExecutionOptions & RetainedContainerExecution,
    events: RunnerEvents,
  ): Promise<number>;
  cancelTask(taskId: string, reason?: string): Promise<void>;
  stopPersistentContainer(containerName: string): Promise<void>;
}
