/**
 * Persisted shape of a controlled Codex runtime, shared by the task-control
 * aggregate (`task-control.ts`) and the runtime that drives it.
 *
 * Moved verbatim out of `task-control-runtime.ts` so the aggregate can be
 * type-checked without the runtime: the runtime imports values from the
 * aggregate, and the aggregate only needs these types back. The runtime
 * re-exports them under the same names.
 */
import type { AxExecutionIdentity } from "@ci-agent/shared";
import type { CodexBridgeExecutionExit, CodexBridgeLaunch, CodexBridgeOperation, CodexBridgeProcessBirth, CodexBridgeQuietFence } from "@ci-agent/runner/src/codex-controlled-bridge.ts";
import type { TaskControlLaunch, TaskControlNative } from "./task-control.ts";

export interface ControlledDockerTarget {
  containerId: string;
  imageId: string;
  /** Exact labels from creation of this dedicated sandbox, never a Compose container. */
  labels: Record<string, string>;
  isolationReceiptHash: string;
}
export interface ControlledRuntimePins {
  bridgeModuleHash: string;
  censusModuleHash: string;
  executeModuleHash: string;
  environmentModuleHash: string;
  gitProof?: { workspaceModuleHash: string; gitExecutableHash: string };
}
/** Creation/image evidence supplied by the trusted backend wrapper. Process
 * census cannot prove exclusive ownership or invent a guest/image baseline. */
export interface ControlledRuntimeIsolationPolicy {
  kind: "exclusive-linux-pid-namespace";
  receiptHash: string;
  pid1: { role: "guest" | "anchor"; command: readonly string[]; executableHash: string };
  anchor?: { command: readonly string[]; executableHash: string };
  nodeExecutableHash: string;
  /** Pinned resident tool host Codex starts as the native's child; absent
   * when the image's Codex has none, and in plans saved before it existed. */
  codeModeHostExecutableHash?: string;
}
export interface ControlledRuntimePlan {
  version: 1;
  launch: TaskControlLaunch;
  bridgeLaunch: CodexBridgeLaunch;
  root: string;
  execution: AxExecutionIdentity;
  pins: ControlledRuntimePins;
  isolationPolicy: ControlledRuntimeIsolationPolicy;
  docker?: ControlledDockerTarget;
  bootstrap: { initialize: { opId: string; bodyHash: string }; threadStart: { opId: string; bodyHash: string } };
}
type BootstrapState = { state: "PLANNED" | "DISPATCHING" | "ACKNOWLEDGED" | "REJECTED" | "UNKNOWN"; receipt?: CodexBridgeOperation };
export interface ControlledRuntimeRecord {
  version: 1;
  plan: ControlledRuntimePlan;
  phase: "prepared" | "starting" | "running" | "unconfirmed" | "exited";
  processId?: string;
  ownerPid?: number;
  initialize: BootstrapState;
  threadStart: BootstrapState;
  frozen?: { daemonBirth: CodexBridgeProcessBirth; nativeBirth: CodexBridgeProcessBirth; native: TaskControlNative;
    freshThread: true; threadStartReceiptHash: string };
  executionWrapper?: ControlledProcessReference & { launchReceiptHash: string; execution: Pick<AxExecutionIdentity, "directory" | "requestPath" | "requestHash"> };
  isolationRoles?: ControlledIsolationRoles;
  shutdown?: ControlledRuntimeShutdown;
  /** Original wrapper failed before any native/initialization intent. It is a
   * disjoint stop proof, never a shutdown or fabricated frozen native. */
  bootstrapFailure?: ControlledRuntimeBootstrapFailure;
}
export interface ControlledRuntimeBootstrapFailure {
  version: 1;
  reason: "unsafe_directory" | "unsafe_private_home";
  owner: CodexBridgeExecutionExit & { processId: string };
  ownerPid: number;
  startedHash: string; stdoutHash: string; stderrHash: string;
  /** Guest ReadFile NOT_FOUND, not lstat. Corroborated by the audited exclusive
   * launch and the complete, fixed two-sample PID namespace census. */
  readFileAbsence: readonly string[];
  census: ControlledHelperReceipt;
}
export interface ControlledRuntimeShutdown {
  opId:string;bodyHash:string;completionHash?:string;failure?:{reason:"writer_head_fenced_handoff";hash:string};quietFence:CodexBridgeQuietFence;
  state:"DISPATCHING"|"UNKNOWN"|"CONFIRMED";
  receipt?:{nativeExitHash:string;acknowledgementHash:string;journalCursor:string;postCensusHash:string;owner:CodexBridgeExecutionExit & {processId:string}};
}
export interface ControlledProcessReference { pid: number; birth: CodexBridgeProcessBirth; commandHash: string; cmdlineHash: string; executableHash: string }
export interface ControlledIsolationRoles {
  isolation: { kind: "exclusive-linux-pid-namespace"; pidNamespace: string; bootId: string; receiptHash: string };
  pid1: { role: "guest" | "anchor"; reference: ControlledProcessReference };
  anchor?: ControlledProcessReference;
  native: ControlledProcessReference;
  daemon: ControlledProcessReference;
  executionWrapper: NonNullable<ControlledRuntimeRecord["executionWrapper"]>;
  censusReceiptHash: string;
  bootstrapJournalOffset: string;
}
export interface ControlledRuntimeSnapshot { revision: number; record: ControlledRuntimeRecord }
export interface ControlledHelperReceipt {
  processId: string; pid?: number; command: readonly string[]; exitCode: number; stdout: string;
}
