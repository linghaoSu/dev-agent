import type { EventEmitter } from "node:events";
import type { AgentName } from "@ci-agent/shared";
import type { CodexCompletedTurn } from "./agents/codex-completed-turn.ts";
import type { AgentCommandConfig } from "./commands.ts";

export interface RunnerVolumeMount {
  source: string;
  destination: string;
  readOnly?: boolean;
}

export interface InteractiveSessionOptions {
  nativeTerminal?: boolean;
  ownedNativeCodexPeer?: true;
  fenceDockerWorkspace?: true;
  captureDockerCodexAccess?: () => Promise<DockerCodexAccessSnapshot | undefined>;
  /** Prepare the stock terminal checkout only after durable ownership has bound its container. */
  prepareOwnedDockerWorkspace?: () => Promise<void>;
  reserveDisposableCredential?: AuthCheckOptions["reserveDisposableCredential"];
  retainedCredentialContainerId?: string;
  abortSignal?: AbortSignal;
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
  /** Complete interactive argv, executable included. */
  command?: string[];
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
  reserveDisposableCredential?: AuthCheckOptions["reserveDisposableCredential"];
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
  reserveDisposableCredential?: (attemptId: string, engineId: string) => Promise<DisposableCredentialReservation>;
}

export interface RunnerEvents {
  onStdout: (line: string) => void;
  onStderr: (line: string) => void;
}

/** Local runner selection. Substrate dispatches Actors independently. */
export type RunnerBackend = "docker" | "sandbox";

/** A task may have started, but the runtime cannot verify its outcome yet. */
export class TaskExecutionUnconfirmedError extends Error {}

export class InteractiveExecutableUnavailableError extends Error {
  constructor() {
    super("The runner cannot find the selected agent executable. Configure a runner image or a working executable for this agent.");
  }
}

export type TerminalResizePreparation = boolean | "verified-no-tty";

export interface DockerNativeCodexTurn {
  threadId: string;
  turnId: string;
  items: Array<{ id: string; type: "userMessage" | "agentMessage" }>;
}

/** Interactive IO contract shared by local and remote process transports. */
export interface DockerCodexAccessSnapshot {
  authJson: string;
  secrets: readonly string[];
}

export interface OwnedDockerTurnConfirmation extends DockerNativeCodexTurn {
  approvalId: string;
  digest: string;
}

export interface InteractiveProcessHandle extends EventEmitter {
  /** Pull-based transports resume output for this same process from the last observed offset.
   * Install data, redaction and close handlers first. An active observer is reused.
   * A lost observer reports transportError; only confirmed termination emits close.
   * Push-based transports deliver output without this capability. */
  resumeOutput?(): void;
  /** The current authenticated terminal idle warning, independent of retained PTY output. */
  getIdleWarning?(): { generation: string; sequence: number; closeAt: number | null };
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
  /** An owned remote session can acknowledge user input through its durable close gate. */
  writeUserInput?(input: string | Buffer): Promise<void>;
  terminate(): Promise<void>;
  confirmCredentialStopped?(): Promise<void>;
  readOwnedDockerCodexTurn?(turnId?: string): Promise<(DockerNativeCodexTurn & {
    preview: CodexCompletedTurn;
    isCurrent(): boolean;
    confirm?(approvalId: string, digest: string): Promise<boolean>;
    binding: DisposableDockerIdentity & { attemptId: string; engineId: string };
    borrowOAuth?(): Promise<DockerCodexAccessSnapshot | undefined>;
  }) | undefined>;
}

export type BatchExecutionContinuation = { kind: "resume" | "fork"; id: string };

export interface RunnerPlaywrightPolicy {
  origins: string[];
  proxyUrl: string;
  chromiumSandbox: boolean;
  recordVideo?: boolean;
  preview?: true;
  /** Reach the deployment proxy through an isolated, task-owned Docker relay. */
  dockerRelay?: true;
}

export interface BatchExecutionOptions {
  taskId: string;
  agent: AgentName;
  prompt: string;
  projectPath: string;
  sourceBranch?: string;
  runnerImage: string;
  env?: Record<string, string>;
  executables?: Partial<Record<AgentName, string>>;
  volumeMounts?: RunnerVolumeMount[];
  dockerNetwork?: string;
  containerName?: string;
  workspaceHostPath?: string;
  workspaceContainerPath?: string;
  /** Mount an ephemeral task's checkout read-only. */
  workspaceReadOnly?: boolean;
  abortSignal?: AbortSignal;
  playwrightBrowser?: RunnerPlaywrightPolicy;
  continuation?: BatchExecutionContinuation;
  commandConfig?: AgentCommandConfig;
  /** Extra CLI flags for claude/opencode (see RunnerCommandOptions.extraArgs). */
  extraArgs?: string[];
  /**
   * Names this one execution when a task runs several agent processes at
   * once (review view group rounds): the ephemeral container's name and the
   * in-container pid file are keyed by it instead of `taskId`, so the
   * processes do not collide. `cancelTask(taskId)` still stops all of them.
   */
  executionId?: string;
  reserveDisposableCredential?: (attemptId: string, engineId: string) => Promise<DisposableCredentialReservation>;
}

export interface DisposableDockerIdentity {
  containerId: string;
  imageId: string;
}

export interface DisposableCredentialReservation {
  bind(container: DisposableDockerIdentity, leaseOwner?: boolean): Promise<boolean>;
  /** Present for a signed-in terminal, which must still own the exact bound container. */
  ownsBoundSession?(container: DisposableDockerIdentity): Promise<boolean>;
  renewBoundSession?(container: DisposableDockerIdentity): Promise<boolean>;
  confirmBoundSessionTurn?(container: DisposableDockerIdentity, approval: OwnedDockerTurnConfirmation): Promise<boolean>;
  releaseUnbound(): Promise<boolean>;
  retire(container: DisposableDockerIdentity, removeAndConfirm: (engineId: string, containerId: string) => Promise<boolean>): Promise<boolean>;
}

export interface PersistentContainerOptions {
  containerName: string;
  /** Startup leaves a credential-owned container for its next authorized caller. */
  deferCredentialOwnedContainer?: boolean;
  agent?: AgentName;
  runnerImage: string;
  workspaceHostPath: string;
  workspaceContainerPath?: string;
  env?: Record<string, string>;
  volumeMounts?: RunnerVolumeMount[];
  /**
   * Destinations this deployment manages dynamically (e.g. the legacy-skill-pack dir,
   * mounted only when its probe succeeded). A retained container carrying a
   * mount at one of these destinations that `volumeMounts` no longer expects
   * is a mismatch — reusing it would keep a stale (possibly wedged) bind
   * alive for the rest of the MR lifecycle, defeating the probe's
   * fail-closed decision. Other extra mounts stay tolerated, as before.
   */
  managedMountDestinations?: string[];
  /**
   * Destinations this caller cannot form an expectation about, so they take no
   * part in the reuse decision — neither as expected mounts nor in the managed
   * exact-set (including the set the container recorded at creation).
   *
   * Startup reconciliation is the case this exists for: it knows only
   * `DEFAULT_AGENT`, not which agent or credential the container was actually
   * created for. Comparing that axis would recreate every in-flight retained
   * container on each restart, and the replacement would be built from the
   * caller's own weaker expectation — the exact outcome the axis is supposed
   * to prevent. Leaving it uncompared hands the decision to the next task,
   * which does know.
   */
  ignoredMountDestinations?: string[];
  /**
   * What to do with an existing container that runs a different runner image
   * than `runnerImage` (tag differs, or the tag now resolves to another image
   * ID). `recreate` (default) removes and recreates it now; `defer` leaves it
   * exactly as it is — not started, not removed — and reports the reason via
   * `onStaleImageDeferred`.
   *
   * Startup reconciliation is the caller of `defer`: the image tag is the
   * commit SHA, so every deploy makes every retained container stale, and
   * recreating them all serially before `listen` kept HTTP down for 20+ min on
   * a slow disk. The next task of that MR calls with the default policy and
   * recreates the container then, over the same workspace bind mount.
   */
  staleImagePolicy?: "recreate" | "defer";
  onStaleImageDeferred?: (reason: string) => void;
  dockerNetwork?: string;
  labels?: Record<string, string>;
  /** Labels for a new container when comparison includes labels from an existing one. */
  creationLabels?: Record<string, string>;
}

export interface RetainedContainerExecution {
  containerName: string;
  bindEngineExec?: boolean;
  serverPublishedMr?: boolean;
  /** Request exact Engine exit inspection before releasing a shared workspace. */
  onWorkspaceExitProof?: (proof: "confirmed" | "unconfirmed") => void;
  /** Original owner's redactor for the complete private receipt. */
  receiptRedactor?: { redact(text: string): string };
  receiptRedaction?: { secrets: string[]; patterns: boolean };
  detachCaptureOnAbort?: () => boolean;
  beforeRetainedDispatch?: (identity: {
    containerId: string;
    imageId: string;
    engine?: { execId: string; commandHash: string; engineId?: string };
  }) => Promise<boolean>;
}

/**
 * The surface the server depends on to run agents in a sandbox. Extracted from
 * `DockerAgentRunner` verbatim so the server can be wired against a backend
 * other than the local Docker daemon; the names still read "container"
 * because that is what every caller means today. Method contracts are those of
 * `DockerAgentRunner` — see it for the per-method semantics.
 */
export interface AgentRunner {
  inspectMrExecution?(identity: { taskId: string; containerId: string; containerName: string; imageId: string;
    execId: string; commandHash: string; engineId: string }, retire?: boolean): Promise<"running" | "stopped" | "unknown">;
  /** Launch facts of a retained sandbox; undefined when it does not exist. */
  containerLaunch(containerName: string): Promise<{
    image: string;
    imageId?: string;
    containerId?: string;
    agent?: string;
    running: boolean;
    legacyBrowserEnv?: boolean;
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
  startRetainedCredentialContainer?(
    options: PersistentContainerOptions,
    reserve: NonNullable<AuthCheckOptions["reserveDisposableCredential"]>,
  ): Promise<() => Promise<void>>;
  executePromptInContainer(
    options: BatchExecutionOptions & RetainedContainerExecution,
    events: RunnerEvents,
  ): Promise<number>;
  cancelTask(taskId: string, reason?: string): Promise<void>;
  stopPersistentContainer(containerName: string): Promise<void>;
}
