import { createHash } from "node:crypto";
import path from "node:path";
import http from "node:http";
import type { Readable } from "node:stream";
import type { RunnerExecutionCheckpoint } from "@ci-agent/shared";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient, AxProcess } from "@ci-agent/runner/src/ax/guest.ts";
import { axExecutionDirectory, withAxNodeGypCache, planAxExecution, uploadAxExecution, startAxExecution, isAxReadFileNotFoundError, type AxExecutionUpload, type AxPrivateFile } from "@ci-agent/runner/src/ax/execution.ts";
import { CodexControlledBridgeClient, CONTROLLED_SINGLE_THREAD_BRIDGE_HASH, codexBridgeBindingHash, codexControlledNativeCommand, type CodexBridgeBinding, type CodexBridgeLaunch,
  type CodexBridgeJournalRecord, type CodexBridgeOperation, type CodexBridgeProcessBirth, type CodexBridgeStatus, type CodexBridgeTransport, type CodexBridgeQuietFence, type CodexBridgeStopFence, type CodexBridgeExecutionExit } from "@ci-agent/runner/src/codex-controlled-bridge.ts";
import { assertRunnerExecutionCheckpoint, type TaskQueueStore } from "./store.ts";
import { isBootstrapNotification, taskControlHash, type PrismaTaskControlStore, type TaskControlClaim, type TaskControlLaunch, type TaskControlNative } from "./task-control.ts";
import { createCodexControlledEnvironment, codexControlledEnvironmentFile } from "../../../docker/codex-controlled-environment.mjs";
import { controlledRequestEnvironment } from "./runtime/controlled-request-environment.ts";
import type { ControlledDockerTarget, ControlledRuntimePins, ControlledRuntimeIsolationPolicy, ControlledRuntimePlan, ControlledRuntimeRecord, ControlledRuntimeBootstrapFailure, ControlledRuntimeShutdown, ControlledProcessReference, ControlledIsolationRoles, ControlledRuntimeSnapshot, ControlledHelperReceipt } from "./task-control-types.ts";
// Defined in task-control-types.ts so task-control.ts can use them without this
// module; re-exported here under the same names.
export type { ControlledDockerTarget, ControlledRuntimePins, ControlledRuntimeIsolationPolicy, ControlledRuntimePlan, ControlledRuntimeRecord, ControlledRuntimeBootstrapFailure, ControlledRuntimeShutdown, ControlledProcessReference, ControlledIsolationRoles, ControlledRuntimeSnapshot, ControlledHelperReceipt } from "./task-control-types.ts";

const BRIDGE = "/opt/ci-agent/codex-controlled-bridge.mjs";
const CENSUS = "/opt/ci-agent/codex-controlled-quiescence.mjs";
const EXECUTE = "/opt/ci-agent/ax-execute.mjs";
const OUTPUT_LIMIT = 3 * 1024 * 1024;
// Read-only waits. Under gVisor the bridge hashes the native executable
// (hundreds of MiB) before spawning it, and each status helper is a Guest
// process round trip, so a few seconds is not enough to observe readiness.
export const CONTROLLED_BRIDGE_READY_MS = 120_000;
export const CONTROLLED_BOOTSTRAP_RECEIPT_MS = 60_000;
// This exception depends on these audited modules' guard-before-launch and
// exclusive started/private-directory creation order. Unknown images retain.
export const CONTROLLED_BOOTSTRAP_FAILURE_PINS = {
  bridgeModuleHash: "1339390315bed94734bfda0b02b87a8a6f1d7871b5a981680c5ae24edefb10d2",
  executeModuleHash: "661db36f54d384ecf0b76278e4d6c2274e1e94213668b560f0a4b08cc6e1d331",
  environmentModuleHash: "d49bd185343d7fba0f9ac13afc710398edc50af93b190066e3b5de3b799a717e",
} as const;
// A retained execution continues to verify against the exact audited runner
// it started with. Browser ownership is a separate ordinary execution mode.
function hasAuditedBootstrapPins(pins: ControlledRuntimePins): boolean {
  const auditedExecutors = [
    CONTROLLED_BOOTSTRAP_FAILURE_PINS.executeModuleHash,
    "dd38e4212c76d9da1d99383145940791e92aef1704f5f83228c100306e1978db",
    "12c75e4441991ce60fa1553ecb8806126abb4924c4ebffefd05d5aef13f9c5b9",
    "dbd50a1e1e6e95a6a7907c5078b690c3380ceaf6d1ef5efdd20a6f3f8f7a19ef",
  ];
  const auditedBridges = [CONTROLLED_BOOTSTRAP_FAILURE_PINS.bridgeModuleHash, CONTROLLED_SINGLE_THREAD_BRIDGE_HASH,
    "489edc06ed4d6bb9e48049db6d05663b6343c6a687dcb2a6e19bdad1d5d928f7",
    "6e9ea395c10cf3cd3c5c198a5c5dedbe3f89cc5a6e85510e3fc72e4847e4becd",
    "99f531563ad7c05b08f17cccd7e1846ffa60ab80063a3cfa2fe692d9a504667e"];
  if (!auditedBridges.includes(pins.bridgeModuleHash)) return false;
  if (pins.environmentModuleHash === CONTROLLED_BOOTSTRAP_FAILURE_PINS.environmentModuleHash ||
      pins.environmentModuleHash === "dc59cd51d06d96de94960b1ab3474c59b16e952041d383e25babd8d9d638adb2") {
    return pins.executeModuleHash === CONTROLLED_BOOTSTRAP_FAILURE_PINS.executeModuleHash;
  }
  return pins.environmentModuleHash === "fca526237d929fbe3ba0502cefe0e94331327b227d06496c009c2d1e778872e4" && auditedExecutors.includes(pins.executeModuleHash);
}

const BOOTSTRAP_ABSENCE = ["launch-intent.json", "events.ndjson", "control.sock"] as const;
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const hashBytes = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const same = (a: unknown, b: unknown) => taskControlHash(a) === taskControlHash(b);
function fail(code: string, detail?: string): never { throw new ControlledRuntimeError(code, detail); }
const absolute = (value: string) => typeof value === "string" && value.startsWith("/") && value !== "/" && path.posix.normalize(value) === value && !/[\x00-\x1f\x7f]/.test(value);
const opId = (value: string) => /^[A-Za-z0-9_-]{1,64}$/.test(value);

export class ControlledRuntimeError extends Error {
  /** Optional bounded process metadata (pid/ppid/state/executable basename);
   * never command lines, environment or file content. */
  constructor(readonly code: string, readonly detail?: string) { super(code); this.name = "ControlledRuntimeError"; }
}

/** Names the live census processes no role accounts for, with their parent's
 * executable, so a retained launch says what a turn left running. */
export function describeUnexpectedProcesses(rows: readonly Record<string, unknown>[], all: readonly Record<string, unknown>[]): string {
  const name = (row: Record<string, unknown> | undefined) => typeof row?.executableBasename === "string" && /^[A-Za-z0-9._+-]{1,64}$/.test(row.executableBasename)
    ? row.executableBasename : "?";
  const parts = rows.slice(0, 8).map(row => {
    const parent = all.find(value => value.pid === row.ppid);
    return `pid=${Number(row.pid)} ppid=${Number(row.ppid)}(${name(parent)}) state=${/^[A-Za-z]$/.test(String(row.state)) ? row.state : "?"} exe=${name(row)}`;
  });
  return parts.join("; ") + (rows.length > 8 ? `; +${rows.length - 8} more` : "");
}

/** Supplied by the existing Worker reservation wrapper. It owns source, MR
 * writer and native credential reservations through actual stop/refresh/sync.
 * This factory neither acquires a weaker substitute nor releases any of them. */
export interface ControlledRuntimeReservations {
  assertHeld(launch: TaskControlLaunch): Promise<void>;
  bindExecution(launch: TaskControlLaunch): Promise<void>;
  /** Production AX adapter verifies pristine original AUTO intent/facts before
   * collecting a prebootstrap stop proof and again before its durable CAS. */
  assertBootstrapFailureScope?(launch: TaskControlLaunch): Promise<void>;
}
export interface PreparedControlledRuntime { plan: ControlledRuntimePlan; upload: AxExecutionUpload }

/** Mandatory durable CAS (live Task claim, immutable launch, monotone revision).
 * In particular Docker callers must wire a durable TaskControl aggregate; no
 * in-memory or Task.payload adapter is supplied. A rejected/unknown CAS stops I/O. */
export interface ControlledRuntimePersistence {
  read(): Promise<ControlledRuntimeSnapshot | undefined>;
  compareAndSet(expectedRevision: number | undefined, record: ControlledRuntimeRecord): Promise<ControlledRuntimeSnapshot>;
  registerLaunch(launch: TaskControlLaunch): Promise<void>;
}

export function prepareControlledRuntime(input: {
  backend: "ax" | "docker"; route: AxTaskRef | ControlledDockerTarget;
  binding: Omit<CodexBridgeBinding, "home">; executionRoot: string; executionId: string;
  executable: string; executableHash: string; sandbox: CodexBridgeLaunch["sandbox"];
  reasoningEffort?: CodexBridgeLaunch["reasoningEffort"];
  pins: ControlledRuntimePins; isolationPolicy: ControlledRuntimeIsolationPolicy; privateFiles?: AxPrivateFile[]; sourceWorkspacePath?: string;
  writeScope?: TaskControlLaunch["writeScope"];
  /** Internal Worker input, sealed in a fixed private file; never a CLI/env API. */
  environment?: Record<string, string>;
  /** Upstream SOCKS proxy URL (may carry credentials). Required exactly when the
   * sealed environment expects a proxy (CI_AGENT_AX_SOCKS_PROXY_FILE). */
  socksProxyUrl?: string;
}): PreparedControlledRuntime {
  const { binding, pins } = input;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.executionId) || !absolute(input.executionRoot) || !absolute(binding.cwd) || !absolute(input.executable)
    || !digest(input.executableHash) || ![pins.bridgeModuleHash, pins.censusModuleHash, pins.executeModuleHash, pins.environmentModuleHash].every(digest) || Object.keys(pins).length !== (pins.gitProof?5:4)
    || pins.gitProof && (Object.keys(pins.gitProof).sort().join() !== "gitExecutableHash,workspaceModuleHash" || !Object.values(pins.gitProof).every(digest))
    || !["read-only", "workspace-write", "danger-full-access"].includes(input.sandbox)
    || input.reasoningEffort !== undefined && !["low", "medium", "high", "xhigh"].includes(input.reasoningEffort)
    || !["default", "copilot", "custom"].includes(binding.provider)
    || !Number.isSafeInteger(binding.userId) || binding.userId < 1
    || [binding.taskId, binding.credentialId, binding.model, binding.modelProvider].some(v => !v || Buffer.byteLength(v) > 256 || /[\x00-\x1f\x7f]/.test(v))) fail("invalid_prepared_runtime");
  const directory = axExecutionDirectory(input.executionRoot, input.executionId);
  if (directory === binding.cwd || directory.startsWith(`${binding.cwd}/`) || binding.cwd.startsWith(`${directory}/`)) fail("private_state_inside_workspace");
  const root = path.posix.join(directory, "private", "bridge"), home = path.posix.join(directory, "private", "home");
  const bridgeBinding = { ...binding, home };
  const bindingHash = codexBridgeBindingHash(bridgeBinding);
  const envScope = { bindingHash, home };
  const capsule = input.environment === undefined ? undefined : createCodexControlledEnvironment(input.environment, envScope);
  const environmentFile = capsule ? codexControlledEnvironmentFile(capsule) : undefined;
  const bridgeLaunch: CodexBridgeLaunch = { version: 1, binding: bridgeBinding, executable: input.executable,
    executableSha256: input.executableHash, sandbox: input.sandbox, ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(environmentFile ? { environment: { sha256: environmentFile.sha256 } } : {}) };
  let privateBytes = 0, homeBytes = 0;
  const files = input.privateFiles ?? [];
  if (files.length > 10_000 || files.some(file => {
    privateBytes += Buffer.byteLength(file.content);
    if (file.path.startsWith("home/")) homeBytes += Buffer.byteLength(file.content);
    return !/^(home|skills|artifacts|network)\/[A-Za-z0-9_.\/-]+$/.test(file.path) || file.path.split("/").some(v => !v || v === "." || v === "..")
      || ["home/.ci-agent-controlled", "home/.codex/.ci-agent-controlled"].includes(file.path)
      || (file.executable === true && !file.path.startsWith("skills/"));
  }) || privateBytes > 128 * 1024 * 1024 || homeBytes > 4 * 1024 * 1024) fail("invalid_private_credentials");
  // The upstream SOCKS URL travels as its own execution input (request.json
  // carries only socksProxyFile/socksProxySha256) and ax-execute deletes it
  // before any execution effect: never as a private file or env pointer, which
  // stay readable in the request. The sealed capsule only records that a proxy
  // is expected, so the bridge insists on the wrapper's loopback broker.
  const proxyExpected = capsule?.env.CI_AGENT_AX_SOCKS_PROXY_FILE !== undefined;
  if (files.some(file => file.path === "network/socks-proxy-url")) fail("private_proxy_in_request");
  if (proxyExpected !== (input.socksProxyUrl !== undefined)) fail(proxyExpected ? "missing_private_proxy" : "unexpected_private_proxy");
  // The Docker driver uploads only the sealed request.json; a proxy input
  // file would never reach a dedicated container. Proxies are AX-only.
  if (input.socksProxyUrl !== undefined && input.backend !== "ax") fail("private_proxy_requires_ax");
  const docker = input.backend === "docker" ? input.route as ControlledDockerTarget : undefined;
  if (docker && (!digest(docker.containerId) || !/^sha256:[a-f0-9]{64}$/.test(docker.imageId) || !digest(docker.isolationReceiptHash)
    || !Object.keys(docker.labels).length || Object.entries(docker.labels).some(([key, value]) => !key || !value))) fail("dedicated_docker_identity_required");
  assertIsolationPolicy(input.isolationPolicy, input.backend, docker);
  // The same sealed on-disk ax-execute protocol works in a dedicated Docker
  // container. Its synthetic TaskRef is never sent to an AX service.
  const task = input.backend === "ax" ? input.route as AxTaskRef : { name: "controlled-docker", atespace: "docker" };
  const daemon = ["node", BRIDGE, "daemon", "--root", root];
  const transport = capsule && controlledRequestEnvironment(capsule, envScope);
  const upload = planAxExecution(task, { executionId: input.executionId, workspace: input.executionRoot, cwd: binding.cwd,
    command: input.backend === "ax" ? withAxNodeGypCache(daemon, home, path.posix.join(home, ".cache")) : daemon,
    ...(transport ? { env: transport } : {}),
    ...(input.socksProxyUrl !== undefined ? { socksProxyUrl: input.socksProxyUrl } : {}), privateFiles: [
      { path: "bridge/launch.json", content: JSON.stringify(bridgeLaunch) },
      ...(environmentFile ? [{ path: environmentFile.path, content: environmentFile.content }] : []),
      // An explicit CODEX_HOME must already exist before the native CLI starts,
      // including an empty credential-free bootstrap probe.
      { path: "home/.codex/.ci-agent-controlled", content: "private controlled runtime\n" }, ...files,
    ] });
  const launch: TaskControlLaunch = { ...bridgeBinding, provider: binding.provider as TaskControlLaunch["provider"], backend: input.backend,
    executableHash: input.executableHash, route: docker ? { name: docker.containerId } : { ...task },
    initialExecutionId: input.executionId, initialRequestHash: upload.execution.requestHash,
    ...(input.writeScope ? { writeScope: structuredClone(input.writeScope) } : {}),
    ...(input.sourceWorkspacePath ? { sourceWorkspacePath: input.sourceWorkspacePath } : {}) };
  const initializeId = `init-${hashBytes(input.executionId).slice(0, 40)}`, threadId = `thread-${hashBytes(input.executionId).slice(0, 40)}`;
  return { upload, plan: { version: 1, launch, bridgeLaunch, root, execution: upload.execution, pins: { ...pins }, isolationPolicy: structuredClone(input.isolationPolicy),
    ...(docker ? { docker: structuredClone(docker) } : {}), bootstrap: {
      initialize: { opId: initializeId, bodyHash: taskControlHash({ version: 1, bindingHash, kind: "initialize", opId: initializeId }) },
      threadStart: { opId: threadId, bodyHash: taskControlHash({ version: 1, bindingHash, kind: "thread-start", opId: threadId }) },
    } } };
}

/** JSON extension remains private and passes the original AX checkpoint/claim
 * CAS. It is never used for a Docker task, whose checkpoint type is AX-only. */
export function createAxControlledPersistence(input: {
  store: Pick<TaskQueueStore, "getTask" | "checkpointRunnerExecution">; claim: TaskControlClaim;
  registerLaunch: ControlledRuntimePersistence["registerLaunch"];
}): ControlledRuntimePersistence {
  type Checkpoint = RunnerExecutionCheckpoint & { controlledRuntime?: ControlledRuntimeRecord };
  async function readCheckpoint(): Promise<Checkpoint | undefined> {
    const task = await input.store.getTask(input.claim.taskId);
    if (!task || task.status !== "RUNNING" || task.runOwner !== input.claim.runOwner || !(Date.parse(task.runClaimUntil ?? "") > Date.now())) fail("live_task_claim_required");
    const checkpoint = task.runnerExecution as Checkpoint | undefined;
    if (checkpoint && !checkpoint.controlledRuntime && checkpoint.phase !== "exited") fail("existing_execution_not_controlled");
    if (checkpoint && !checkpoint.controlledRuntime) {
      try { assertRunnerExecutionCheckpoint(checkpoint, { ...checkpoint, revision: checkpoint.revision + 1 }); }
      catch { fail("existing_execution_unconfirmed"); }
      if (!checkpoint.controlledRuntime && checkpoint.exitCode !== 0) fail("existing_execution_unconfirmed");
    }
    return checkpoint;
  }
  return {
    registerLaunch: input.registerLaunch,
    async read() { const value = await readCheckpoint(); return value?.controlledRuntime ? { revision: value.revision, record: structuredClone(value.controlledRuntime) } : undefined; },
    async compareAndSet(expectedRevision, record) {
      const previous = await readCheckpoint();
      const replacesExited = previous && !previous.controlledRuntime && previous.phase === "exited" && expectedRevision === undefined;
      if (record.plan.launch.backend !== "ax" || record.plan.launch.taskId !== input.claim.taskId
        || (!replacesExited && previous?.revision !== expectedRevision)
        || (replacesExited && (record.phase !== "prepared" || record.processId || record.shutdown
          || previous.execution.task.name !== record.plan.execution.task.name || previous.execution.task.atespace !== record.plan.execution.task.atespace
          || previous.execution.executionId === record.plan.execution.executionId))) fail("runtime_cas_rejected");
      assertControlledRuntimeTransition(previous?.controlledRuntime, record);
      const baselineRevision = replacesExited ? previous.revision : expectedRevision;
      const checkpoint: Checkpoint = { backend: "ax", revision: (baselineRevision ?? -1) + 1, execution: record.plan.execution,
        phase: record.phase, ...(record.processId ? { processId: record.processId } : {}),
        offsets: record.bootstrapFailure?.owner.offsets ?? record.shutdown?.receipt?.owner.offsets ?? (replacesExited ? { stdout: 0, stderr: 0 } : previous?.offsets) ?? { stdout: 0, stderr: 0 },
        ...(record.phase==="exited"?{exitCode:(record.bootstrapFailure?.owner ?? record.shutdown!.receipt!.owner).exitCode}:{}),controlledRuntime: structuredClone(record) };
      const task = await input.store.checkpointRunnerExecution({ ...input.claim, expectedRevision: baselineRevision ?? -1, checkpoint });
      if (!task) fail("runtime_cas_rejected");
      return { revision: checkpoint.revision, record: structuredClone(record) };
    },
  };
}

/** Docker uses the TaskControl aggregate's own runtime revision. The original
 * Task checkpoint remains AX-only, and every write validates the live claim
 * and native transition together inside the aggregate's transaction. */
export function createDockerControlledPersistence(input: {
  store: Pick<PrismaTaskControlStore, "getRuntime" | "compareAndSetRuntime" | "registerLaunch">;
  claim: TaskControlClaim;
}): ControlledRuntimePersistence {
  return {
    read: () => input.store.getRuntime(input.claim.taskId),
    async registerLaunch(launch) {
      if (launch.backend !== "docker" || launch.taskId !== input.claim.taskId) fail("runtime_backend_changed");
      await input.store.registerLaunch({ ...input.claim, launch });
    },
    async compareAndSet(expectedRevision, record) {
      if (record.plan.launch.backend !== "docker" || record.plan.launch.taskId !== input.claim.taskId) fail("runtime_backend_changed");
      return input.store.compareAndSetRuntime({ ...input.claim, expectedRevision, record,
        assertTransition: assertControlledRuntimeTransition });
    },
  };
}

/** No arbitrary shell, native RPC, environment or argv surface. */
export interface ControlledRuntimeTransport {
  backend: "ax" | "docker";
  assertTarget(plan: ControlledRuntimePlan): Promise<void>;
  upload(prepared: PreparedControlledRuntime): Promise<void>;
  /** Docker createExec does not execute. Save this identity before Start. */
  createOwner?(plan: ControlledRuntimePlan): Promise<string>;
  startOwner(plan: ControlledRuntimePlan, processId?: string): Promise<{ processId: string; pid?: number }>;
  inspectOwner(plan: ControlledRuntimePlan, processId: string): Promise<{ running: boolean; pid?: number }>;
  readOwnerExit?(plan:ControlledRuntimePlan,processId:string):Promise<(CodexBridgeExecutionExit & {processId:string})|undefined>;
  readBootstrapFailure?(plan: ControlledRuntimePlan, processId: string): Promise<Omit<ControlledRuntimeBootstrapFailure, "census"> | undefined>;
  bridge(plan: ControlledRuntimePlan): CodexBridgeTransport;
  censusPair(plan: ControlledRuntimePlan): Promise<ControlledHelperReceipt>;
  writerHeadProbe?(plan: ControlledRuntimePlan, input: import("./runtime/ax/workspace/ax-workspace-types.ts").AxWorkspaceOperationInput): Promise<ControlledHelperReceipt>;
  assertWriterHeadPins?(plan: ControlledRuntimePlan): Promise<void>;
}

const ownerCommand = (plan: ControlledRuntimePlan) => ["node", EXECUTE, plan.execution.requestPath, plan.execution.directory, plan.execution.requestHash];
function assertProcess(actual: AxProcess, processId: string, command: readonly string[]) {
  if (actual.processId !== processId || !actual.command || !same(actual.command, command) || !Number.isSafeInteger(actual.pid) || actual.pid! < 1) fail("process_identity_unconfirmed");
}
/** Our helpers report failures as one {"kind":"error","code":...} line; keep
 * only that fixed identifier so a retained launch names the failed check. */
function helperFailureCode(stderr: string): string {
  try {
    const value = JSON.parse(stderr.trim().split("\n")[0] ?? "");
    // A Node system error carries its errno name (ENOENT); keep it, lowercased.
    const code = typeof value?.code === "string" && /^E[A-Z0-9]{1,23}$/.test(value.code) ? value.code.toLowerCase() : value?.code;
    if (value?.kind === "error" && typeof code === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(code)) return `helper_failed_${code}`;
  } catch { /* not a structured helper error */ }
  return "helper_exit_unconfirmed";
}

export function createAxControlledTransport(guest: AxGuestClient, input: {
  /** Prepared source/route/image/helper pins verified by the existing backend wrapper. */
  assertPrepared(plan: ControlledRuntimePlan): Promise<void>; ownerTimeoutMs: number;
}): ControlledRuntimeTransport {
  const checkWriterPins = async (plan: ControlledRuntimePlan) => {
    const pins = plan.pins.gitProof; if (!pins) fail("writer_git_pins_required");
    for (const [filename, expected] of [["/opt/ci-agent/ax-workspace.mjs", pins.workspaceModuleHash], ["/usr/bin/git", pins.gitExecutableHash],
      ["/usr/local/bin/node", plan.isolationPolicy.nodeExecutableHash], [BRIDGE, plan.pins.bridgeModuleHash], [CENSUS, plan.pins.censusModuleHash]]) {
      const digest = createHash("sha256"); let size = 0;
      for await (const chunk of guest.readFile(plan.execution.task, filename)) { size += chunk.length; if (size > 512 * 1024 * 1024) fail("writer_git_pin_changed"); digest.update(chunk); }
      if (digest.digest("hex") !== expected) fail("writer_git_pin_changed");
    }
  };
  const helper = async (plan: ControlledRuntimePlan, command: readonly string[], stdin?: string): Promise<ControlledHelperReceipt> => {
    await input.assertPrepared(plan);
    const actual = await guest.startProcess(plan.execution.task, { command: [...command], cwd: plan.launch.cwd, timeoutMs: 15_000, stdin: stdin !== undefined });
    assertProcess(actual, actual.processId, command);
    if (stdin !== undefined) await guest.writeProcessInput(plan.execution.task, actual.processId, stdin, { close: true });
    let stdout = "", stderrBytes = 0, stderrHead = "";
    await guest.followProcess(plan.execution.task, actual.processId, { timeoutMs: 15_000, onOutput(stream, chunk) {
      if (stream === "stdout") stdout += Buffer.from(chunk).toString("utf8");
      else { stderrBytes += Buffer.byteLength(chunk); if (stderrHead.length < 512) stderrHead += Buffer.from(chunk).toString("utf8").slice(0, 512); }
      if (Buffer.byteLength(stdout) + stderrBytes > OUTPUT_LIMIT) fail("helper_output_limit");
    } });
    const exit = await guest.getProcess(plan.execution.task, actual.processId);
    assertProcess(exit, actual.processId, command);
    if (exit.pid !== actual.pid || exit.state !== "PROCESS_STATE_EXITED" || exit.exitCode !== 0 || stderrBytes) fail(helperFailureCode(stderrHead));
    return { processId: exit.processId, pid: exit.pid, command, exitCode: exit.exitCode, stdout };
  };
  return {
    backend: "ax", assertTarget: input.assertPrepared,
    assertWriterHeadPins: checkWriterPins,
    writerHeadProbe: async (plan, input) => {
      await checkWriterPins(plan); const receipt = await helper(plan, ["/usr/local/bin/node", "/opt/ci-agent/ax-workspace.mjs", "controlled-probe", "/workspace"], JSON.stringify(input));
      await checkWriterPins(plan); return receipt;
    },
    upload: prepared => uploadAxExecution(guest, prepared.upload),
    async startOwner(plan) {
      const actual = await startAxExecution(guest, plan.execution, input.ownerTimeoutMs);
      assertProcess(actual, actual.processId, ownerCommand(plan));
      if (actual.state !== "PROCESS_STATE_RUNNING") fail("owner_not_running");
      return { processId: actual.processId, pid: actual.pid };
    },
    async inspectOwner(plan, processId) {
      const actual = await guest.getProcess(plan.execution.task, processId); assertProcess(actual, processId, ownerCommand(plan));
      return { running: actual.state === "PROCESS_STATE_RUNNING", pid: actual.pid };
    },
    async readOwnerExit(plan,processId){
      await input.assertPrepared(plan);
      const actual=await guest.getProcess(plan.execution.task,processId);assertProcess(actual,processId,ownerCommand(plan));
      if(actual.state!=="PROCESS_STATE_EXITED") return undefined;
      const client=new CodexControlledBridgeClient(plan.root,plan.bridgeLaunch.binding,async invocation=>(await helper(plan,invocation.argv,invocation.stdin)).stdout);
      const result=await client.readExecutionExit(plan.execution.executionId,plan.execution.requestHash);
      if(!result) return undefined;
      if(result.exitCode!==actual.exitCode) fail("owner_exit_receipt_changed");
      return {...result,processId};
    },
    async readBootstrapFailure(plan, processId) {
      await input.assertPrepared(plan);
      if (!hasAuditedBootstrapPins(plan.pins)) return undefined;
      const actual = await guest.getProcess(plan.execution.task, processId);
      assertProcess(actual, processId, ownerCommand(plan));
      if (actual.state !== "PROCESS_STATE_EXITED" || actual.exitCode !== 1) return undefined;
      const read = async (filename: string, limit = 16_384) => {
        const parts: Buffer[] = []; let length = 0;
        for await (const chunk of guest.readFile(plan.execution.task, filename)) {
          length += chunk.length; if (length > limit) fail("bootstrap_failure_read_limit"); parts.push(Buffer.from(chunk));
        }
        return Buffer.concat(parts);
      };
      const absent = async (filename: string) => {
        try { await read(filename, 1); }
        catch (error) { if (isAxReadFileNotFoundError(error)) return; throw error; }
        fail("bootstrap_launch_evidence_present");
      };
      // ReadFile has no stat API. These fixed NOT_FOUND observations alone do
      // not authorize stop: the caller also proves exclusive namespace absence.
      for (const filename of BOOTSTRAP_ABSENCE) await absent(path.posix.join(plan.root, filename));
      for (const [filename, expected] of [[BRIDGE, plan.pins.bridgeModuleHash], [EXECUTE, plan.pins.executeModuleHash],
        ["/opt/ci-agent/codex-controlled-environment.mjs", plan.pins.environmentModuleHash], [CENSUS, plan.pins.censusModuleHash],
        ["/usr/local/bin/node", plan.isolationPolicy.nodeExecutableHash]] as const) {
        if (hashBytes(await read(filename, 128 * 1024 * 1024)) !== expected) fail("bootstrap_failure_pin_changed");
      }
      const requestBytes = await read(plan.execution.requestPath, 128 * 1024 * 1024);
      if (hashBytes(requestBytes) !== plan.execution.requestHash) fail("bootstrap_failure_request_changed");
      let request: any; try { request = JSON.parse(requestBytes.toString("utf8")); } catch { fail("bootstrap_failure_request_changed"); }
      const daemon = ["node", BRIDGE, "daemon", "--root", plan.root];
      if (request.version !== 1 || request.executionId !== plan.execution.executionId || request.cwd !== plan.launch.cwd
        || request.stdinMode !== undefined || request.stdinFile !== undefined || request.stdinSha256 !== undefined
        || request.playwright !== undefined
        || !same(request.command, withAxNodeGypCache(daemon, plan.launch.home, path.posix.join(plan.launch.home, ".cache")))
        || !Array.isArray(request.files)) fail("bootstrap_failure_request_changed");
      const launchFile = request.files.filter((file: any) => file.path === "bridge/launch.json");
      const launchBytes = await read(path.posix.join(plan.root, "launch.json"));
      if (launchFile.length !== 1 || !same(JSON.parse(launchBytes.toString("utf8")), plan.bridgeLaunch)
        || Buffer.from(launchFile[0].content, "base64").compare(launchBytes) !== 0) fail("bootstrap_failure_launch_changed");
      const started = await read(path.posix.join(plan.execution.directory, "started.json"));
      const result = await read(path.posix.join(plan.execution.directory, "result.json"));
      const stdout = await read(path.posix.join(plan.execution.directory, "stdout.log"));
      const stderr = await read(path.posix.join(plan.execution.directory, "stderr.log"));
      let reason: ControlledRuntimeBootstrapFailure["reason"];
      try { reason = JSON.parse(stderr.toString("utf8")).code; } catch { fail("bootstrap_failure_guard_unconfirmed"); }
      const evidence: Omit<ControlledRuntimeBootstrapFailure, "census"> = {
        version: 1, reason, ownerPid: actual.pid!, owner: { processId, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash,
          exitCode: 1, resultHash: hashBytes(result), offsets: { stdout: stdout.length, stderr: stderr.length } },
        startedHash: hashBytes(started), stdoutHash: hashBytes(stdout), stderrHash: hashBytes(stderr), readFileAbsence: [...BOOTSTRAP_ABSENCE],
      };
      assertBootstrapFailureArtifacts(plan, processId, evidence);
      const after = await guest.getProcess(plan.execution.task, processId);
      assertProcess(after, processId, ownerCommand(plan));
      if (!same(actual, after)) fail("bootstrap_failure_owner_changed");
      await input.assertPrepared(plan);
      return evidence;
    },
    bridge: plan => async invocation => {
      if (!same(invocation.argv, ["node", BRIDGE, "client", "--root", plan.root])) fail("fixed_helper_required");
      return (await helper(plan, invocation.argv, invocation.stdin)).stdout;
    },
    censusPair: plan => helper(plan, ["node", CENSUS, "census-pair"]),
  };
}

const exactKeys = (value: object, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
// Codex 0.160 startup metadata is not a turn or a process/write receipt. It may
// precede the first thread ACK; it does not replace the independent census or
// the before/after status and journal checks used to freeze isolation roles.
const validCommand = (command: unknown): command is readonly string[] => Array.isArray(command) && command.length > 0 && command.length <= 32
  && command.every(value => typeof value === "string" && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value)) && Buffer.byteLength(JSON.stringify(command)) <= 4096;
const anchorCommand = (command: readonly string[]) => same(command, ["sleep", "infinity"]) || same(command, ["/usr/bin/sleep", "infinity"]);
const nodeAnchorCommand = (command: readonly string[]) => same(command, ["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"]);
function assertIsolationPolicy(policy: ControlledRuntimeIsolationPolicy, backend: "ax" | "docker", docker?: ControlledDockerTarget): void {
  if (!policy || !exactKeys(policy, ["kind", "receiptHash", "pid1", "anchor", "nodeExecutableHash", "codeModeHostExecutableHash"])
    || policy.kind !== "exclusive-linux-pid-namespace" || !digest(policy.receiptHash) || !digest(policy.nodeExecutableHash)
    || (policy.codeModeHostExecutableHash !== undefined && (backend !== "ax" || !digest(policy.codeModeHostExecutableHash)))
    || !policy.pid1 || !exactKeys(policy.pid1, ["role", "command", "executableHash"]) || !validCommand(policy.pid1.command) || !digest(policy.pid1.executableHash)
    || policy.pid1.role !== (backend === "docker" ? "anchor" : "guest")
    || (backend === "docker" && (policy.receiptHash !== docker?.isolationReceiptHash || !anchorCommand(policy.pid1.command) || policy.anchor))
    || (policy.anchor && (!exactKeys(policy.anchor, ["command", "executableHash"]) || !validCommand(policy.anchor.command)
      || !(anchorCommand(policy.anchor.command) || backend === "ax"
        && nodeAnchorCommand(policy.anchor.command)
        && policy.anchor.executableHash === policy.nodeExecutableHash)
      || !digest(policy.anchor.executableHash)))) fail("isolation_policy_required");
}
function validReference(value: ControlledProcessReference | undefined): value is ControlledProcessReference {
  return !!value && exactKeys(value, ["pid", "birth", "commandHash", "cmdlineHash", "executableHash", "launchReceiptHash", "execution"])
    && validBirth(value.birth) === true && value.pid === value.birth.pid && digest(value.commandHash) && digest(value.cmdlineHash) && digest(value.executableHash);
}
function assertIsolationRoles(record: ControlledRuntimeRecord): void {
  const roles = record.isolationRoles;
  if (!roles) { if (record.executionWrapper) fail("early_isolation_roles_required"); return; }
  const policy = record.plan.isolationPolicy, frozen = record.frozen;
  if (!frozen || !["running","exited"].includes(record.phase) || !exactKeys(roles, ["isolation", "pid1", "anchor", "native", "daemon", "executionWrapper", "censusReceiptHash", "bootstrapJournalOffset"])
    || !roles.isolation || !exactKeys(roles.isolation, ["kind", "pidNamespace", "bootId", "receiptHash"])
    || roles.isolation.kind !== policy.kind || roles.isolation.receiptHash !== policy.receiptHash
    || !/^pid:\[[0-9]+\]$/.test(roles.isolation.pidNamespace) || !/^[a-f0-9-]{36}$/.test(roles.isolation.bootId)
    || !digest(roles.censusReceiptHash) || typeof roles.bootstrapJournalOffset !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(roles.bootstrapJournalOffset)
    || BigInt(roles.bootstrapJournalOffset) <= 0n || BigInt(roles.bootstrapJournalOffset) > 9_223_372_036_854_775_807n
    || !roles.pid1 || !exactKeys(roles.pid1, ["role", "reference"]) || roles.pid1.role !== policy.pid1.role || roles.pid1.reference?.pid !== 1
    || !!roles.anchor !== !!policy.anchor) fail("invalid_isolation_roles");
  const expected: Array<[ControlledProcessReference, readonly string[], string]> = [
    [roles.pid1.reference, policy.pid1.command, policy.pid1.executableHash],
    [roles.native, codexControlledNativeCommand(record.plan.bridgeLaunch.executable, record.plan.pins.bridgeModuleHash), record.plan.launch.executableHash],
    [roles.daemon, ["node", BRIDGE, "daemon", "--root", record.plan.root], policy.nodeExecutableHash],
    [roles.executionWrapper, ownerCommand(record.plan), policy.nodeExecutableHash],
    ...(policy.anchor ? [[roles.anchor!, policy.anchor.command, policy.anchor.executableHash] as [ControlledProcessReference, readonly string[], string]] : []),
  ];
  if (new Set(expected.map(([ref]) => ref?.pid)).size !== expected.length) fail("invalid_isolation_roles");
  for (const [ref, command, executable] of expected) {
    if (!validReference(ref) || ref.birth.bootId !== roles.isolation.bootId || ref.commandHash !== taskControlHash(command) || ref.executableHash !== executable) fail("invalid_isolation_roles");
  }
  if (!same(roles.native.birth, frozen.nativeBirth) || roles.native.pid !== frozen.native.pid || frozen.native.birthTime !== taskControlHash(roles.native.birth)
    || !same(roles.daemon.birth, frozen.daemonBirth) || !same(record.executionWrapper, roles.executionWrapper)
    || roles.executionWrapper.launchReceiptHash !== wrapperReceiptHash(record)
    || !same(roles.executionWrapper.execution, { requestPath: record.plan.execution.requestPath, directory: record.plan.execution.directory, requestHash: record.plan.execution.requestHash })
    || (record.plan.launch.backend === "ax" && roles.executionWrapper.pid !== record.ownerPid)) fail("invalid_isolation_roles");
}
const wrapperReceiptHash = (record: ControlledRuntimeRecord) => taskControlHash({ backend: record.plan.launch.backend, processId: record.processId,
  ownerPid: record.ownerPid, execution: record.plan.execution, pins: record.plan.pins });
function validateRecord(record: ControlledRuntimeRecord, plan: ControlledRuntimePlan) {
  if (record.version !== 1 || !same(record.plan, plan) || !["prepared", "starting", "running", "unconfirmed","exited"].includes(record.phase)
    || (["running","exited"].includes(record.phase) && !record.processId)) fail("runtime_binding_changed");
  assertIsolationPolicy(plan.isolationPolicy, plan.launch.backend, plan.docker);
  for (const stage of ["initialize", "threadStart"] as const) {
    const value = record[stage], kind = stage === "initialize" ? "initialize" : "thread-start";
    if (!value || !["PLANNED", "DISPATCHING", "ACKNOWLEDGED", "REJECTED", "UNKNOWN"].includes(value.state)
      || (value.receipt && (value.receipt.opId !== plan.bootstrap[stage].opId || value.receipt.bodyHash !== plan.bootstrap[stage].bodyHash
        || value.receipt.kind !== kind || value.receipt.state !== value.state))
      || (record.isolationRoles && (value.state !== "ACKNOWLEDGED" || !value.receipt))) fail("invalid_bootstrap_receipt");
  }
  assertIsolationRoles(record);
  assertShutdown(record);
  if (record.bootstrapFailure) assertControlledBootstrapFailure(record);
}
function shutdownIdentity(record:ControlledRuntimeRecord,input:Pick<ControlledRuntimeShutdown,"completionHash"|"failure"|"quietFence">){
  const opId=taskControlHash({kind:"shutdown",taskId:record.plan.launch.taskId,executionId:record.plan.execution.executionId,requestHash:record.plan.execution.requestHash,
    ...(input.failure ? {failure:input.failure} : {completionHash:input.completionHash}),quietFence:input.quietFence});
  return {opId,bodyHash:taskControlHash({version:1,bindingHash:codexBridgeBindingHash(record.plan.bridgeLaunch.binding),kind:"shutdown",opId,quietFence:input.quietFence,...(input.failure?{failure:input.failure}:{})})};
}
function assertShutdown(record:ControlledRuntimeRecord){
  const stop=record.shutdown;
  if(!stop){if(record.phase==="exited" && !record.bootstrapFailure) fail("shutdown_receipt_required");return;}
  if(!record.isolationRoles || !record.frozen || !["running","exited"].includes(record.phase)
    || (stop.failure ? stop.completionHash !== undefined || record.plan.launch.backend !== "ax" || !record.plan.launch.writeScope
      || stop.failure.reason !== "writer_head_fenced_handoff" || !exactKeys(stop.failure,["reason","hash"]) || !digest(stop.failure.hash) || stop.quietFence?.epoch!==0 : !digest(stop.completionHash))
    || !exactKeys(stop,["opId","bodyHash",...(stop.failure?["failure"]:["completionHash"]),"quietFence","state","receipt"]) || !["DISPATCHING","UNKNOWN","CONFIRMED"].includes(stop.state)) fail("invalid_shutdown_intent");
  const fence=stop.quietFence;
  const terminal = fence?.terminalOnly === true && record.plan.launch.backend === "ax" && !stop.failure;
  if(!fence || !exactKeys(fence,["journalCursor","turnEndReceiptHash","turnId","epoch","threadId","nativeBirthHash",...(terminal?["terminalOnly"]:[])])
    || typeof fence.journalCursor!=="string" || !/^(0|[1-9][0-9]{0,8})$/.test(fence.journalCursor) || Number(fence.journalCursor)>64*1024*1024
    || !Number.isSafeInteger(fence.epoch)||fence.epoch<0 || !fence.turnId || /[\x00-\x1f\x7f]/.test(fence.turnId) || fence.turnId.length>256
    || !digest(fence.turnEndReceiptHash) || fence.threadId!==record.frozen.native.threadId || fence.nativeBirthHash!==record.frozen.native.birthTime
    || !same(shutdownIdentity(record,stop),{opId:stop.opId,bodyHash:stop.bodyHash})) fail("invalid_shutdown_intent");
  if(stop.state!=="CONFIRMED"){if(stop.receipt || record.phase==="exited") fail("invalid_shutdown_receipt");return;}
  const receipt=stop.receipt,owner=receipt?.owner;
  if(record.phase!=="exited" || !receipt || !exactKeys(receipt,["nativeExitHash","acknowledgementHash","journalCursor","postCensusHash","owner"])
    || ![receipt.nativeExitHash,receipt.acknowledgementHash,receipt.postCensusHash].every(digest) || !/^(0|[1-9][0-9]{0,8})$/.test(receipt.journalCursor)
    || BigInt(receipt.journalCursor)<=BigInt(fence.journalCursor) || !owner || !exactKeys(owner,["processId","executionId","requestHash","exitCode","resultHash","offsets"])
    || owner.processId!==record.processId || owner.executionId!==record.plan.execution.executionId || owner.requestHash!==record.plan.execution.requestHash || owner.exitCode!==0
    || !digest(owner.resultHash) || !owner.offsets || !exactKeys(owner.offsets,["stdout","stderr"]) || Object.values(owner.offsets).some(value=>!Number.isSafeInteger(value)||value<0)) fail("invalid_shutdown_receipt");
}
/** Durable adapters use this in the same live-claim transaction as their CAS. */
export function assertControlledRuntimeTransition(previous: ControlledRuntimeRecord | undefined, next: ControlledRuntimeRecord): void {
  if (!next || Buffer.byteLength(JSON.stringify(next)) > 64 * 1024) fail("invalid_runtime_record");
  validateRecord(next, next.plan);
  const plan = next.plan, launch = plan.launch;
  if (plan.version !== 1 || plan.execution.executionId !== launch.initialExecutionId || plan.execution.requestHash !== launch.initialRequestHash
    || !digest(plan.execution.requestHash) || !absolute(plan.root) || !same(plan.bridgeLaunch.binding, {
      taskId: launch.taskId, userId: launch.userId, credentialId: launch.credentialId, provider: launch.provider, model: launch.model,
      modelProvider: launch.modelProvider, cwd: launch.cwd, home: launch.home,
    }) || !same(plan.root, `${plan.execution.directory}/private/bridge`)
    || plan.bridgeLaunch.executableSha256 !== launch.executableHash) fail("runtime_binding_changed");
  const bindingHash = codexBridgeBindingHash(plan.bridgeLaunch.binding);
  for (const stage of ["initialize", "threadStart"] as const) {
    const intent = plan.bootstrap[stage], kind = stage === "initialize" ? "initialize" : "thread-start";
    if (!opId(intent.opId) || intent.bodyHash !== taskControlHash({ version: 1, bindingHash, kind, opId: intent.opId })
      || (next[stage].receipt && next[stage].receipt.kind !== kind)) fail("invalid_bootstrap_receipt");
  }
  if (!previous) {
    if (next.phase !== "prepared" || next.processId || next.ownerPid || next.frozen || next.executionWrapper || next.isolationRoles || next.shutdown || next.bootstrapFailure
      || next.initialize.state !== "PLANNED" || next.threadStart.state !== "PLANNED") fail("initial_runtime_intent_required");
    return;
  }
  validateRecord(previous, plan);
  const phases = { prepared: ["prepared", "starting"], starting: ["running", "unconfirmed"], running: ["running","exited"], unconfirmed: ["unconfirmed", "running", "exited"],exited:["exited"] };
  if (!phases[previous.phase].includes(next.phase) || (previous.processId && previous.processId !== next.processId)
    || (previous.ownerPid && previous.ownerPid !== next.ownerPid) || (previous.frozen && !same(previous.frozen, next.frozen))
    || (previous.executionWrapper && !same(previous.executionWrapper, next.executionWrapper))
    || (previous.isolationRoles && !same(previous.isolationRoles, next.isolationRoles))) fail("runtime_transition_rejected");
  if (previous.bootstrapFailure && !same(previous.bootstrapFailure, next.bootstrapFailure)) fail("bootstrap_failure_already_frozen");
  if (next.bootstrapFailure && !previous.bootstrapFailure && !["running", "unconfirmed"].includes(previous.phase)) fail("bootstrap_failure_transition_rejected");
  if(previous.shutdown){
    const a=previous.shutdown,b=next.shutdown;
    if(!b || !same({opId:a.opId,bodyHash:a.bodyHash,...(a.failure?{failure:a.failure}:{completionHash:a.completionHash}),quietFence:a.quietFence},{opId:b.opId,bodyHash:b.bodyHash,...(b.failure?{failure:b.failure}:{completionHash:b.completionHash}),quietFence:b.quietFence})
      || (a.state==="CONFIRMED"&&!same(a,b)) || (a.state==="UNKNOWN"&&b.state==="DISPATCHING")) fail("shutdown_intent_already_frozen");
  }else if(next.shutdown?.state!==undefined&&next.shutdown.state!=="DISPATCHING") fail("shutdown_dispatch_intent_required");
  const stages = { PLANNED: ["PLANNED", "DISPATCHING"], DISPATCHING: ["DISPATCHING", "ACKNOWLEDGED", "REJECTED", "UNKNOWN"],
    ACKNOWLEDGED: ["ACKNOWLEDGED"], REJECTED: ["REJECTED"], UNKNOWN: ["UNKNOWN", "ACKNOWLEDGED", "REJECTED"] };
  for (const stage of ["initialize", "threadStart"] as const) {
    if (!stages[previous[stage].state].includes(next[stage].state) || (previous[stage].receipt && !same(previous[stage].receipt, next[stage].receipt))) fail("bootstrap_transition_rejected");
  }
  if (next.threadStart.state !== "PLANNED" && next.initialize.state !== "ACKNOWLEDGED") fail("bootstrap_transition_rejected");
  if (next.frozen && (!["running","exited"].includes(next.phase) || next.initialize.state !== "ACKNOWLEDGED" || next.threadStart.state !== "ACKNOWLEDGED"
    || !next.frozen.freshThread || !digest(next.frozen.threadStartReceiptHash))) fail("invalid_frozen_native");
}
const validBirth = (birth: CodexBridgeProcessBirth | undefined) => birth?.platform === "linux" && Number.isSafeInteger(birth.pid) && birth.pid > 0
  && /^[1-9][0-9]*$/.test(birth.startTicks ?? "") && /^[a-f0-9-]{36}$/.test(birth.bootId ?? "");

function parseCensus(plan: ControlledRuntimePlan, receipt: ControlledHelperReceipt) {
    if (receipt.exitCode !== 0 || !same(receipt.command, ["node", CENSUS, "census-pair"]) || Buffer.byteLength(receipt.stdout) > OUTPUT_LIMIT) fail("census_exit_unconfirmed");
    let pair: Record<string, unknown>;
    try { pair = JSON.parse(receipt.stdout); } catch { fail("invalid_census_pair"); }
    if (pair!.version !== 1 || pair!.kind !== "census-pair" || pair!.moduleHash !== plan.pins.censusModuleHash || !Array.isArray(pair!.samples) || pair!.samples.length !== 2) fail("invalid_census_pair");
    const [first, second] = pair!.samples as Array<Record<string, unknown>>;
    const time = (value: unknown): value is string => typeof value === "string" && /^[0-9]{1,22}$/.test(value);
    if (![first, second].every(sample => sample && sample.platform === "linux" && /^[a-f0-9-]{36}$/.test(String(sample.bootId))
      && /^pid:\[[0-9]+\]$/.test(String(sample.pidNamespace)) && time(sample.startedAtNs) && time(sample.finishedAtNs)
      && BigInt(sample.finishedAtNs as string) >= BigInt(sample.startedAtNs as string))
      || BigInt(second.startedAtNs as string) - BigInt(first.finishedAtNs as string) < 50_000_000n
      || BigInt(second.finishedAtNs as string) - BigInt(first.startedAtNs as string) > 5_000_000_000n
      || first.bootId !== second.bootId || first.pidNamespace !== second.pidNamespace) fail("invalid_census_pair");
    if (first.collectorPid !== second.collectorPid || first.collectorModuleHash !== plan.pins.censusModuleHash
      || second.collectorModuleHash !== plan.pins.censusModuleHash || (receipt.pid !== undefined && first.collectorPid !== receipt.pid)) fail("collector_identity_changed");
    const rows = (sample: Record<string, unknown>) => {
      if (!Array.isArray(sample.processes) || !sample.processes.length || sample.processes.length > 128
        || new Set(sample.processes.map(row => row.pid)).size !== sample.processes.length) fail("invalid_census_pair");
      return sample.processes as Array<Record<string, unknown>>;
    };
    const a = rows(first), b = rows(second);
    const reference = (row: Record<string, unknown> | undefined): ControlledProcessReference => {
      if (!row || !validBirth(row.birth as CodexBridgeProcessBirth) || row.pid !== (row.birth as CodexBridgeProcessBirth).pid
        || (row.birth as CodexBridgeProcessBirth).bootId !== first.bootId || !digest(row.commandHash) || !digest(row.cmdlineHash)
        || !digest(row.executableHash) || !["R", "S", "I"].includes(String(row.state))) fail("invalid_census_identity");
      return { pid: row.pid as number, birth: row.birth as CodexBridgeProcessBirth, commandHash: row.commandHash, cmdlineHash: row.cmdlineHash, executableHash: row.executableHash };
    };
    const fixed = (pid: number, command: readonly string[], executableHash: string): ControlledProcessReference => {
      const x = reference(a.find(row => row.pid === pid)), y = reference(b.find(row => row.pid === pid));
      if (!same(x, y) || x.commandHash !== taskControlHash(command) || x.executableHash !== executableHash) fail("census_role_identity_changed");
      return x;
    };
    const policy = plan.isolationPolicy;
    const collectorRef = fixed(first.collectorPid as number, ["node", CENSUS, "census-pair"], policy.nodeExecutableHash);
    const pid1 = { role: policy.pid1.role, reference: fixed(1, policy.pid1.command, policy.pid1.executableHash) };
    if (pid1.role === "guest" && [a, b].some(rows => rows.find(row => row.pid === 1)?.executableBasename !== "ax-task-runner")) fail("guest_identity_unconfirmed");
    let anchor: ControlledProcessReference | undefined;
    if (policy.anchor) {
      const anchorBasename = nodeAnchorCommand(policy.anchor.command) ? "node" : "sleep";
      const matches = a.filter(row => row.commandHash === taskControlHash(policy.anchor!.command));
      if (matches.length !== 1 || matches[0].pid === 1 || matches[0].ppid !== 1 || matches[0].executableBasename !== anchorBasename) fail("anchor_identity_unconfirmed");
      anchor = fixed(matches[0].pid as number, policy.anchor.command, policy.anchor.executableHash);
      const next = b.find(row => row.pid === anchor!.pid);
      if (next?.ppid !== 1 || next.executableBasename !== anchorBasename) fail("anchor_identity_unconfirmed");
    }
    if (pid1.role === "anchor" && [a, b].some(rows => rows.find(row => row.pid === 1)?.executableBasename !== "sleep")) fail("anchor_identity_unconfirmed");
    const collector = { ...collectorRef, moduleHash: plan.pins.censusModuleHash,
      receiptHash: taskControlHash({ processId: receipt.processId, command: receipt.command, exitCode: receipt.exitCode, outputHash: hashBytes(receipt.stdout) }) };
    return { pair: pair!, first, second, a, b, fixed, policy, pid1, anchor, collectorRef, collector };
}

function assertBootstrapFailureArtifacts(plan: ControlledRuntimePlan, processId: string, proof: Omit<ControlledRuntimeBootstrapFailure, "census">) {
  const owner = proof.owner, identity = { version: 1, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash };
  if (plan.launch.backend !== "ax" || !hasAuditedBootstrapPins(plan.pins)
    || !proof || proof.version !== 1 || !Number.isSafeInteger(proof.ownerPid) || proof.ownerPid < 2 || !["unsafe_directory", "unsafe_private_home"].includes(proof.reason)
    || !owner || !exactKeys(owner, ["processId", "executionId", "requestHash", "exitCode", "resultHash", "offsets"])
    || owner.processId !== processId || owner.executionId !== plan.execution.executionId || owner.requestHash !== plan.execution.requestHash || owner.exitCode !== 1
    || owner.resultHash !== hashBytes(JSON.stringify({ ...identity, exitCode: 1, signal: null }))
    || proof.startedHash !== hashBytes(JSON.stringify(identity)) || proof.stdoutHash !== hashBytes(Buffer.alloc(0))
    || proof.stderrHash !== hashBytes(JSON.stringify({ version: 1, kind: "error", code: proof.reason }) + "\n")
    || !same(proof.readFileAbsence, BOOTSTRAP_ABSENCE) || !owner.offsets || !exactKeys(owner.offsets, ["stdout", "stderr"])
    || owner.offsets.stdout !== 0 || owner.offsets.stderr !== Buffer.byteLength(JSON.stringify({ version: 1, kind: "error", code: proof.reason }) + "\n")) fail("bootstrap_failure_guard_unconfirmed");
}

/** Validates the disjoint stopped receipt; no native role or TaskControl
 * completion is inferred. All unrecognized/partial bootstrap failures retain. */
export function assertControlledBootstrapFailure(record: ControlledRuntimeRecord): void {
  const proof = record.bootstrapFailure;
  if (!proof || record.phase !== "exited" || !record.processId || !Number.isSafeInteger(record.ownerPid) || record.ownerPid! < 2
    || ["frozen", "isolationRoles", "executionWrapper", "shutdown"].some(key => Object.prototype.hasOwnProperty.call(record, key))
    || !same(record.initialize, { state: "PLANNED" }) || !same(record.threadStart, { state: "PLANNED" })
    || proof.ownerPid !== record.ownerPid || !exactKeys(proof, ["version", "reason", "owner", "ownerPid", "startedHash", "stdoutHash", "stderrHash", "readFileAbsence", "census"])) fail("bootstrap_failure_receipt_required");
  assertIsolationPolicy(record.plan.isolationPolicy, record.plan.launch.backend, record.plan.docker);
  if (!proof.census || !exactKeys(proof.census, ["processId", "pid", "command", "exitCode", "stdout"])
    || typeof proof.census.processId !== "string" || !proof.census.processId || proof.census.processId.length > 256
    || !Number.isSafeInteger(proof.census.pid) || proof.census.pid! < 2) fail("census_exit_unconfirmed");
  assertBootstrapFailureArtifacts(record.plan, record.processId, proof);
  const { a, b, pid1, anchor, collectorRef } = parseCensus(record.plan, proof.census);
  const refs = [pid1.reference, ...(anchor ? [anchor] : []), collectorRef], pids = new Set(refs.map(ref => ref.pid));
  if (pids.size !== refs.length || pids.has(record.ownerPid!) || [a, b].some(rows => rows.length !== refs.length || rows.some(row => !pids.has(row.pid as number)))
    || [a, b].some(rows => rows.find(row => row.pid === collectorRef.pid)?.executableBasename !== "node")) fail("unexpected_census_process");
}

/** One factory per Task operation. Durable dispatch is authoritative across
 * instances; short helpers are serialized locally to avoid census pollution. */
export class ControlledTaskRuntimeFactory {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly plan: ControlledRuntimePlan, private readonly persistence: ControlledRuntimePersistence,
    private readonly transport: ControlledRuntimeTransport, private readonly reservations: ControlledRuntimeReservations) {
    if (plan.launch.backend !== transport.backend) fail("runtime_backend_changed");
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work); this.tail = result.catch(() => undefined); return result;
  }
  private async checked(): Promise<ControlledRuntimeSnapshot> {
    await this.reservations.assertHeld(this.plan.launch); await this.transport.assertTarget(this.plan);
    const snapshot = await this.persistence.read(); if (!snapshot) fail("runtime_intent_missing");
    validateRecord(snapshot.record, this.plan); return snapshot;
  }
  private async save(snapshot: ControlledRuntimeSnapshot, record: ControlledRuntimeRecord) {
    validateRecord(record, this.plan);
    await this.reservations.assertHeld(this.plan.launch);
    return this.persistence.compareAndSet(snapshot.revision, record);
  }
  private client() { return new CodexControlledBridgeClient(this.plan.root, this.plan.bridgeLaunch.binding, this.transport.bridge(this.plan)); }

  /** Fresh-only launch. Any existing intent requires recover; even a PLANNED
   * stage is not redispatched by recovery after another worker may have died. */
  launch(prepared: PreparedControlledRuntime): Promise<ControlledRuntimeSnapshot> { return this.serial(async () => {
    if (!same(prepared.plan, this.plan) || hashBytes(prepared.upload.request) !== this.plan.execution.requestHash) fail("sealed_request_changed");
    await this.reservations.assertHeld(this.plan.launch); await this.transport.assertTarget(this.plan);
    if (await this.persistence.read()) fail("existing_runtime_observe_only");
    let snapshot = await this.persistence.compareAndSet(undefined, { version: 1, plan: this.plan, phase: "prepared",
      initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } });
    await this.persistence.registerLaunch(this.plan.launch);
    await this.reservations.bindExecution(this.plan.launch);
    await this.transport.upload(prepared);
    let processId: string | undefined;
    if (this.transport.createOwner) processId = await this.transport.createOwner(this.plan);
    snapshot = await this.save(snapshot, { ...snapshot.record, phase: "starting", ...(processId ? { processId } : {}) });
    try {
      const owner = await this.transport.startOwner(this.plan, processId);
      if (processId && owner.processId !== processId) fail("owner_identity_changed");
      snapshot = await this.save(snapshot, { ...snapshot.record, phase: "running", processId: owner.processId, ...(owner.pid ? { ownerPid: owner.pid } : {}) });
    } catch {
      // A lost CAS reply is also unknown. Read the durable row; never Start again.
      const actual = await this.checked();
      if (actual.record.phase === "starting") await this.save(actual, { ...actual.record, phase: "unconfirmed" });
      fail("owner_start_unknown");
    }
    const client = this.client();
    // Only status is repeated while the independently started daemon opens its
    // private socket. No mutating bootstrap command has been dispatched yet.
    const readyDeadline = Date.now() + CONTROLLED_BRIDGE_READY_MS;
    let originalNativeBirth: CodexBridgeProcessBirth | undefined;
    for (;;) {
      try {
        const status = await client.status(), native = status.native;
        if (status.runtime === "LIVE" && native && !native.exit && validBirth(native.birth) && native.pid === native.birth.pid) {
          originalNativeBirth = native.birth; break;
        }
      } catch { /* bounded read-only observation */ }
      if (Date.now() >= readyDeadline) fail("owner_ready_unconfirmed");
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    for (const stage of ["initialize", "threadStart"] as const) {
      snapshot = await this.save(snapshot, { ...snapshot.record, [stage]: { state: "DISPATCHING" } });
      try {
        await this.checked();
        const candidate = stage === "initialize" ? await client.initialize(this.plan.bootstrap[stage].opId) : await client.startThread(this.plan.bootstrap[stage].opId);
        const intent = this.plan.bootstrap[stage], kind = stage === "initialize" ? "initialize" : "thread-start";
        if (candidate.opId !== intent.opId || candidate.kind !== kind || candidate.bodyHash !== intent.bodyHash
          || !["DISPATCHING", "ACKNOWLEDGED"].includes(candidate.state)) fail("bootstrap_not_acknowledged");
        // The short helper only acknowledges dispatch. The native reply can
        // arrive after it exits; reconcile the original fsynced receipt only.
        const receipt = await this.waitBootstrapReceipt(client, stage, originalNativeBirth!);
        snapshot = await this.save(snapshot, { ...snapshot.record, [stage]: { state: "ACKNOWLEDGED", receipt } });
      } catch {
        const actual = await this.checked();
        if (actual.record[stage].state === "DISPATCHING") await this.save(actual, { ...actual.record, [stage]: { state: "UNKNOWN" } });
        fail("bootstrap_unknown");
      }
    }
    return this.freezeIsolationObserved(await this.freezeObserved(snapshot));
  }); }

  private async bootstrapJournal(client: CodexControlledBridgeClient, deadline?: number, expectedOffset?: string): Promise<CodexBridgeJournalRecord[]> {
    const records: CodexBridgeJournalRecord[] = []; let cursor = "0", bytes = 0;
    for (let page = 0; page < 8; page++) {
      if (deadline !== undefined && Date.now() >= deadline) fail("bootstrap_receipt_unconfirmed");
      const observed = await client.observe(cursor, 100);
      if (deadline !== undefined && Date.now() >= deadline) fail("bootstrap_receipt_unconfirmed");
      bytes += Buffer.byteLength(JSON.stringify(observed));
      if (bytes > 8 * 1024 * 1024 || observed.records.some((row, index) => row.sequence !== records.length + index + 1)
        || (observed.hasMore && BigInt(observed.nextOffset) <= BigInt(cursor))) fail("bootstrap_journal_limit");
      records.push(...observed.records);
      if (!observed.hasMore) {
        if (expectedOffset !== undefined && observed.nextOffset !== expectedOffset) fail("bootstrap_journal_cursor_changed");
        return records;
      }
      cursor = observed.nextOffset;
    }
    fail("bootstrap_journal_limit");
  }

  private bootstrapReceipt(stage: "initialize" | "threadStart", status: CodexBridgeStatus, records: CodexBridgeJournalRecord[],
    expectedBirth: CodexBridgeProcessBirth): CodexBridgeOperation | undefined {
    if (status.runtime !== "LIVE" || status.native?.exit || !validBirth(status.native?.birth) || status.native?.pid !== expectedBirth.pid
      || !same(status.native.birth, expectedBirth)) fail("bootstrap_native_changed");
    const started = records.filter(row => row.kind === "native-started");
    if (started.length !== 1 || started[0].pid !== status.native.pid || !same(started[0].birth, expectedBirth)
      || started[0].argvHash !== taskControlHash(codexControlledNativeCommand(this.plan.bridgeLaunch.executable, this.plan.pins.bridgeModuleHash))) fail("journal_launch_identity_unconfirmed");
    const intent = this.plan.bootstrap[stage], kind = stage === "initialize" ? "initialize" : "thread-start";
    const observed = status.operations?.find(row => row.opId === intent.opId);
    if (observed && (observed.kind !== kind || observed.bodyHash !== intent.bodyHash || ["REJECTED", "UNKNOWN"].includes(observed.state))) fail("bootstrap_not_acknowledged");
    const matches = records.filter(row => row.kind === "operation-receipt" && row.opId === intent.opId);
    if (!matches.length) return undefined;
    if (matches.length !== 1 || matches[0].bodyHash !== intent.bodyHash || matches[0].state !== "ACKNOWLEDGED") fail("bootstrap_not_acknowledged");
    // A response can become durable between status and observe. Re-read when
    // that status predates initialization/thread creation; never dispatch again.
    if (stage === "initialize" ? status.initialized !== true : !status.threadId) return undefined;
    if (stage === "threadStart" && matches[0].threadId !== status.threadId) fail("bootstrap_not_acknowledged");
    return { opId: intent.opId, kind, bodyHash: intent.bodyHash, state: "ACKNOWLEDGED" };
  }

  private async waitBootstrapReceipt(client: CodexControlledBridgeClient, stage: "initialize" | "threadStart", birth: CodexBridgeProcessBirth) {
    const deadline = Date.now() + CONTROLLED_BOOTSTRAP_RECEIPT_MS;
    while (Date.now() < deadline) {
      await this.checked();
      const status = await client.status(), records = await this.bootstrapJournal(client, deadline);
      const receipt = this.bootstrapReceipt(stage, status, records, birth);
      if (receipt) return receipt;
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    fail("bootstrap_receipt_unconfirmed");
  }

  /** Observe only; no upload, Start, initialize or thread/start is called. */
  recover(): Promise<ControlledRuntimeSnapshot> { return this.serial(async () => {
    const snapshot = await this.checked();
    if (snapshot.record.phase === "exited" || snapshot.record.shutdown) return snapshot;
    if (!snapshot.record.processId) fail("owner_identity_unknown");
    const owner = await this.transport.inspectOwner(this.plan, snapshot.record.processId);
    if (snapshot.record.ownerPid && owner.pid !== snapshot.record.ownerPid) fail("owner_not_running");
    if (!owner.running) {
      if (!this.transport.readBootstrapFailure || !["running", "unconfirmed"].includes(snapshot.record.phase)
        || snapshot.record.frozen || snapshot.record.isolationRoles || snapshot.record.executionWrapper || snapshot.record.shutdown
        || !same(snapshot.record.initialize, { state: "PLANNED" }) || !same(snapshot.record.threadStart, { state: "PLANNED" })) fail("owner_not_running");
      if (!this.reservations.assertBootstrapFailureScope) fail("bootstrap_failure_scope_required");
      await this.reservations.assertBootstrapFailureScope(this.plan.launch);
      const before = await this.transport.readBootstrapFailure(this.plan, snapshot.record.processId);
      if (!before) fail("owner_not_running");
      const census = await this.transport.censusPair(this.plan);
      const record = { ...snapshot.record, phase: "exited" as const, bootstrapFailure: { ...before, census } };
      assertControlledBootstrapFailure(record);
      const after = await this.transport.readBootstrapFailure(this.plan, snapshot.record.processId);
      if (!after || !same(before, after)) fail("bootstrap_failure_evidence_changed");
      const current = await this.checked();
      if (!same(current.record, snapshot.record)) fail("runtime_changed_during_census");
      await this.reservations.assertBootstrapFailureScope(this.plan.launch);
      return this.save(current, record);
    }
    return this.freezeIsolationObserved(await this.freezeObserved(snapshot));
  }); }

  private async freezeObserved(snapshot: ControlledRuntimeSnapshot): Promise<ControlledRuntimeSnapshot> {
    const client = this.client(), status = await client.status();
    const savedNative = snapshot.record.frozen;
    if (savedNative && status.runtime === "UNKNOWN" && status.code === "bridge_unavailable") fail("bridge_unavailable");
    if (savedNative && status.runtime === "UNKNOWN" && status.threadId === savedNative.native.threadId &&
      status.native?.pid === savedNative.native.pid && validBirth(status.native.birth) && same(status.native.birth, savedNative.nativeBirth)) {
      // A fault on the original, already frozen runtime is distinct from an
      // unconfirmed bootstrap. Preserve the reason without authorizing replay.
      if (status.code === "native_turn_binding_mismatch" || status.code === "unsupported_native_server_request"
        || status.code?.startsWith("native_child_")) fail(status.code);
      if (status.native.exit) fail("controlled_native_exited");
      fail("controlled_runtime_unknown");
    }
    if (status.runtime !== "LIVE" || status.native?.exit || !validBirth(status.native?.birth) || status.native?.pid !== status.native?.birth.pid
      || !status.threadId || (!savedNative && status.activeTurnId)) fail("bootstrap_identity_unconfirmed");
    const observedNative = status.native!;
    if (snapshot.record.frozen && (!same(observedNative.birth, snapshot.record.frozen.nativeBirth)
      || status.threadId !== snapshot.record.frozen.native.threadId)) fail("native_identity_changed");
    // The immutable bootstrap/role receipts already live in the CAS record.
    // Re-reading history from byte zero would eventually hit the bootstrap
    // budget during a long model turn; recovery observes this same process.
    if (snapshot.record.isolationRoles) return snapshot;
    // Recovery accepts the durable native receipts, never a status-only ACK or
    // permission to send the original operation again.
    let record = structuredClone(snapshot.record);
    const records = await this.bootstrapJournal(client);
    for (const stage of ["initialize", "threadStart"] as const) {
      const receipt = this.bootstrapReceipt(stage, status, records, observedNative.birth);
      if (!receipt) fail("bootstrap_observe_only");
      record[stage] = { state: receipt.state, receipt };
    }
    const started = records.find(value => value.kind === "native-started"), ready = records.find(value => value.kind === "bridge-ready");
    const threadReceipt = records.find(value => value.kind === "operation-receipt" && value.opId === this.plan.bootstrap.threadStart.opId
      && value.bodyHash === this.plan.bootstrap.threadStart.bodyHash && value.state === "ACKNOWLEDGED" && value.threadId === status.threadId);
    const daemonBirth = ready?.daemon as CodexBridgeProcessBirth | undefined;
    if (!validBirth(daemonBirth) || !threadReceipt || !started || started.pid !== observedNative.pid || !same(started.birth, observedNative.birth)
      || started.argvHash !== taskControlHash(codexControlledNativeCommand(this.plan.bridgeLaunch.executable, this.plan.pins.bridgeModuleHash))) fail("journal_launch_identity_unconfirmed");
    const native: TaskControlNative = { processId: record.processId!, pid: observedNative.pid, birthTime: taskControlHash(observedNative.birth),
      threadId: status.threadId, model: this.plan.launch.model, modelProvider: this.plan.launch.modelProvider, cwd: this.plan.launch.cwd,
      executableHash: this.plan.launch.executableHash };
    const frozen = { daemonBirth: daemonBirth!, nativeBirth: observedNative.birth, native, freshThread: true as const, threadStartReceiptHash: taskControlHash(threadReceipt) };
    if (record.frozen && !same(record.frozen, frozen)) fail("native_identity_changed");
    if (record.phase === "prepared") fail("owner_start_not_recorded");
    record = { ...record, phase: "running", frozen };
    return same(record, snapshot.record) ? snapshot : this.save(snapshot, record);
  }

  /** Read-only bootstrap evidence followed by one immutable CAS. It cannot
   * establish a process baseline after any initial/model turn intent exists. */
  freezeIsolationRoles(): Promise<ControlledRuntimeSnapshot> { return this.serial(async () => this.freezeIsolationObserved(await this.checked())); }

  private async freezeIsolationObserved(snapshot: ControlledRuntimeSnapshot): Promise<ControlledRuntimeSnapshot> {
    const frozen = snapshot.record.frozen;
    if (!frozen) fail("native_not_frozen");
    if (snapshot.record.isolationRoles) return snapshot;
    const client = this.client(), before = await client.status();
    if (before.runtime !== "LIVE" || before.native?.exit || before.activeTurnId || before.turnObservation || !before.journalOffset
      || before.threadId !== frozen.native.threadId || !same(before.native?.birth, frozen.nativeBirth)
      || before.operations?.some(operation => !["initialize", "thread-start"].includes(operation.kind))) fail("early_isolation_freeze_required");
    const records = await this.bootstrapJournal(client, undefined, before.journalOffset);
    const bootstrapIds = [this.plan.bootstrap.initialize.opId, this.plan.bootstrap.threadStart.opId];
    if (records.some(row => !["launch-intent", "native-started", "bridge-ready", "initialized-dispatch", "operation-intent", "operation-dispatch", "operation-receipt", "native-response", "native-notification", "controlled-notification"].includes(row.kind)
      || String(row.method ?? "").startsWith("turn/") || ["turn-start", "turn-interrupt"].includes(String((row.command as { kind?: unknown } | undefined)?.kind))
      || ((row.kind.startsWith("operation-") || row.kind === "native-response") && !bootstrapIds.includes(String(row.opId)))
      || (["native-notification", "controlled-notification"].includes(row.kind)
        && !isBootstrapNotification(row.message, frozen.native.threadId)))) fail("early_isolation_freeze_required");
    const evidence = await this.censusEvidence(snapshot);
    const after = await client.status();
    if (!same(before, after) || !same(records, await this.bootstrapJournal(client, undefined, before.journalOffset))) fail("journal_changed_during_census");
    const current = await this.checked();
    if (!same(current.record, snapshot.record)) fail("runtime_changed_during_census");
    const isolationRoles: ControlledIsolationRoles = { ...evidence.roles, censusReceiptHash: evidence.collector.receiptHash, bootstrapJournalOffset: before.journalOffset };
    return this.save(current, { ...current.record, executionWrapper: isolationRoles.executionWrapper, isolationRoles });
  }

  /** Narrow facade for the coordinator; its durable TaskControl dispatch gate
   * must precede turn methods. Bootstrap methods are deliberately absent. */
  coordinatorRuntime(snapshot: ControlledRuntimeSnapshot) {
    validateRecord(snapshot.record, this.plan);
    if (!snapshot.record.frozen || !snapshot.record.processId || snapshot.record.phase !== "running" || !snapshot.record.isolationRoles) fail("early_isolation_roles_required");
    if (snapshot.record.shutdown) fail("runtime_shutdown_started");
    const client = this.client();
    return { executionId: this.plan.execution.executionId, requestHash: this.plan.execution.requestHash, processId: snapshot.record.processId!, client: {
      status: () => this.serial(async () => { await this.checked(); return client.status(); }),
      observe: (afterOffset?: string, limit?: number) => this.serial(async () => { await this.checked(); return client.observe(afterOffset, limit); }),
      startTurn: (id: string, text: string, quietFence?: CodexBridgeQuietFence) => this.serial(async () => {
        const current = await this.checked(); if (!current.record.isolationRoles) fail("early_isolation_roles_required");
        if (current.record.phase !== "running" || current.record.shutdown) fail("runtime_shutdown_started");
        return client.startTurn(id, text, quietFence);
      }),
      interruptTurn: (id: string, turnId: string) => this.serial(async () => {
        const current = await this.checked(); if (!current.record.isolationRoles) fail("early_isolation_roles_required");
        if (current.record.phase !== "running" || current.record.shutdown) fail("runtime_shutdown_started");
        return client.interruptTurn(id, turnId);
      }),
    } };
  }

  /** Actual fresh thread/start ACK only; root supplies this receipt when binding
   * native/zero usage. It never infers a baseline from an existing exec/resume. */
  freshThreadReceipt(snapshot: ControlledRuntimeSnapshot) {
    validateRecord(snapshot.record, this.plan);
    const frozen = snapshot.record.frozen;
    if (!frozen?.freshThread || !digest(frozen.threadStartReceiptHash) || snapshot.record.threadStart.state !== "ACKNOWLEDGED"
      || !snapshot.record.isolationRoles || snapshot.record.phase !== "running" || snapshot.record.shutdown) fail("fresh_thread_receipt_missing");
    return { freshThread: true as const, native: structuredClone(frozen.native), usageBaseline: { kind: "fresh_thread_zero" as const, receiptHash: frozen.threadStartReceiptHash } };
  }

  private async censusEvidence(snapshot: ControlledRuntimeSnapshot,stopped=false): Promise<{
    receipt: ControlledHelperReceipt; pair: Record<string, unknown>;
    collector: ControlledProcessReference & { moduleHash: string; receiptHash: string };
    roles: Omit<ControlledIsolationRoles, "censusReceiptHash" | "bootstrapJournalOffset">;
    codeModeHost?: ControlledProcessReference;
  }> {
    const receipt = await this.transport.censusPair(this.plan);
    const { pair, first, a, b, fixed, policy, pid1, anchor, collectorRef, collector } = parseCensus(this.plan, receipt);
    const frozen = snapshot.record.frozen!;
    const native = stopped?snapshot.record.isolationRoles!.native:fixed(frozen.native.pid, codexControlledNativeCommand(this.plan.bridgeLaunch.executable, this.plan.pins.bridgeModuleHash), this.plan.launch.executableHash);
    const daemon = stopped?snapshot.record.isolationRoles!.daemon:fixed(frozen.daemonBirth.pid, ["node", BRIDGE, "daemon", "--root", this.plan.root], policy.nodeExecutableHash);
    if (!same(native.birth, frozen.nativeBirth) || !same(daemon.birth, frozen.daemonBirth)) fail("native_identity_changed");
    const wrappers = a.filter(row => row.commandHash === taskControlHash(ownerCommand(this.plan)));
    if (!stopped&&(wrappers.length !== 1 || (this.transport.backend === "ax" && wrappers[0].pid !== snapshot.record.ownerPid))) fail("execution_wrapper_identity_unconfirmed");
    const wrapper = stopped?snapshot.record.isolationRoles!.executionWrapper:fixed(wrappers[0].pid as number, ownerCommand(this.plan), policy.nodeExecutableHash);
    if ([a, b].some(rows => (stopped?[collectorRef.pid]:[wrapper.pid,daemon.pid,collectorRef.pid]).some(pid => rows.find(row => row.pid === pid)?.executableBasename !== "node"))) fail("census_role_identity_changed");
    const executionWrapper = { ...wrapper, launchReceiptHash: wrapperReceiptHash(snapshot.record),
      execution: { requestPath: this.plan.execution.requestPath, directory: this.plan.execution.directory, requestHash: this.plan.execution.requestHash } };
    // Codex starts one resident tool host as the live native's own child on its
    // first tool call. After roles are frozen it may stay: only that pinned
    // executable, with the same identity in both samples. Its children are not
    // covered and still block the census like any other process.
    const hosts = !stopped && snapshot.record.isolationRoles && policy.codeModeHostExecutableHash
      ? a.filter(row => row.ppid === native.pid && row.executableBasename === "codex-code-mode-host"
        && row.executableHash === policy.codeModeHostExecutableHash && ["R", "S"].includes(String(row.state))) : [];
    let codeModeHost: ControlledProcessReference | undefined;
    if (hosts.length === 1) {
      const next = b.find(row => row.pid === hosts[0].pid);
      if (next?.ppid === native.pid && next.executableBasename === "codex-code-mode-host") {
        const x = { pid: hosts[0].pid as number, birth: hosts[0].birth as CodexBridgeProcessBirth, commandHash: hosts[0].commandHash as string,
          cmdlineHash: hosts[0].cmdlineHash as string, executableHash: hosts[0].executableHash as string };
        const y = { pid: next.pid as number, birth: next.birth as CodexBridgeProcessBirth, commandHash: next.commandHash as string,
          cmdlineHash: next.cmdlineHash as string, executableHash: next.executableHash as string };
        if (same(x, y) && validBirth(x.birth) && x.birth.pid === x.pid && x.birth.bootId === first.bootId && digest(x.commandHash) && digest(x.cmdlineHash)) codeModeHost = x;
      }
    }
    const refs = [pid1.reference, ...(anchor ? [anchor] : []), ...(!stopped?[native,daemon,wrapper]:[]), collectorRef], pids = new Set(refs.map(ref => ref.pid));
    const covered = new Set([...pids, ...(codeModeHost ? [codeModeHost.pid] : [])]);
    const extraA = a.filter(row => !covered.has(row.pid as number)), extraB = b.filter(row => !covered.has(row.pid as number));
    // Kernel-dead remnants cannot write. They remain raw evidence for the
    // reducer, never become authorized roles, and are forbidden at bootstrap.
    // A stopped process has no executable: Linux reports ENOENT, gVisor EACCES.
    const kernelStopped = (row: Record<string, unknown>) => ["Z", "X"].includes(String(row.state)) && validBirth(row.birth as CodexBridgeProcessBirth)
      && row.pid === (row.birth as CodexBridgeProcessBirth).pid && (row.birth as CodexBridgeProcessBirth).bootId === first.bootId
      && row.numThreads === 1 && row.stoppedThreadsVerified === true && row.fdCount === 0 && digest(row.tidsHash)
      && row.executableHash === null && ["ENOENT", "EACCES"].includes(String(row.executableError)) && row.commandHash === null && row.cmdlineHash === hashBytes(Buffer.alloc(0));
    if (pids.size !== refs.length || extraA.length !== extraB.length || (extraA.length && !snapshot.record.isolationRoles)
      || extraA.some(row => { const matching = extraB.find(next => next.pid === row.pid); return !kernelStopped(row) || !matching || !same(row, matching); })
      || extraB.some(row => !kernelStopped(row))) {
      const live = [...extraA, ...extraB.filter(row => !extraA.some(value => value.pid === row.pid))].filter(row => !kernelStopped(row));
      fail("unexpected_census_process", live.length ? describeUnexpectedProcesses(live, a) : undefined);
    }
    if(stopped){
      const saved=snapshot.record.isolationRoles!;
      if(first.pidNamespace!==saved.isolation.pidNamespace || first.bootId!==saved.isolation.bootId || !same(pid1,saved.pid1)
        || !!anchor!==!!saved.anchor || (anchor&&!same(anchor,saved.anchor))) fail("frozen_isolation_roles_changed");
      for(const ref of [native,daemon,wrapper]){
        if(pids.has(ref.pid)) fail("stopped_role_pid_reused");
        for(const rows of [a,b]){const row=rows.find(value=>value.pid===ref.pid);if(row&&(!kernelStopped(row)||!same(row.birth,ref.birth))) fail("stopped_role_identity_changed");}
      }
    }
    const roles = { isolation: { kind: policy.kind, pidNamespace: first.pidNamespace as string, bootId: first.bootId as string, receiptHash: policy.receiptHash },
      pid1, ...(anchor ? { anchor } : {}), native, daemon, executionWrapper };
    return { receipt, pair: pair!, collector, roles, ...(codeModeHost ? { codeModeHost } : {}) };
  }

  /** The final AUTO marker remains owned by TaskControl/Worker. This method
   * stops its already-bound runtime only; it never reports or releases locks. */
  finalizeCompleted(input:{completionHash:string;quietFence:CodexBridgeStopFence}):Promise<ControlledRuntimeSnapshot>{
    return this.finalizeTerminal(input);
  }

  /** Fixed readonly image helper, bracketed by frozen native status/censuses.
   * No business checkpoint, reservation binding or native turn is replaced. */
  probeWriterHead(config: import("./runtime/ax/workspace/ax-workspace-types.ts").AxWorkspaceOperationInput["config"]): Promise<import("./runtime/ax/workspace/ax-workspace-types.ts").ControlledMrLocalProof> {
    return this.serial(async () => {
      const snapshot = await this.checked(), scope = this.plan.launch.writeScope;
      if (!scope || !this.plan.pins.gitProof || !snapshot.record.frozen || !snapshot.record.isolationRoles || !this.transport.writerHeadProbe || !this.transport.assertWriterHeadPins) fail("fenced_writer_required");
      await this.transport.assertWriterHeadPins(this.plan);
      const client = this.client(), before = await client.status();
      if (before.runtime !== "LIVE" || before.activeTurnId || !before.turnObservation?.turnEnded || before.turnObservation.activeToolItems.length
        || before.turnObservation.unknownNativeRequests || before.turnObservation.unsupportedChildThreads || before.turnObservation.activeChildThreads) fail("turn_not_ready_for_census");
      const first = await this.censusEvidence(snapshot);
      const receipt = await this.transport.writerHeadProbe(this.plan, { config, operation: { kind: "controlledMrPostflight", workspacePath: this.plan.launch.cwd, scope } });
      const second = await this.censusEvidence(snapshot), after = await client.status();
      await this.transport.assertWriterHeadPins(this.plan);
      if (!same(before, after) || !same(first.roles, second.roles)) fail("journal_changed_during_writer_probe");
      let result: any; try { result = JSON.parse(receipt.stdout); } catch { fail("writer_head_proof_required"); }
      const local = result?.value;
      if (receipt.exitCode !== 0 || result?.version !== 1 || result.kind !== "controlledMrPostflight" || !local
        || local.baseSha !== scope.headSha || local.sourceProjectId !== scope.sourceProjectId || local.sourceBranch !== scope.sourceBranch
        || typeof local.finalHeadSha !== "string" || !/^[a-f0-9]{40}$/.test(local.finalHeadSha) || !digest(local.attributionHash)) fail("writer_head_proof_required");
      return local;
    });
  }
  finalizeFailedHandoff(input:{failureHash:string;quietFence:CodexBridgeQuietFence}):Promise<ControlledRuntimeSnapshot>{
    if(this.plan.launch.backend!=="ax" || !this.plan.launch.writeScope) fail("fenced_writer_required");
    return this.finalizeTerminal({failure:{reason:"writer_head_fenced_handoff",hash:input.failureHash},quietFence:input.quietFence});
  }
  private finalizeTerminal(input:Pick<ControlledRuntimeShutdown,"completionHash"|"failure"|"quietFence">):Promise<ControlledRuntimeSnapshot>{
    return this.serial(async()=>{
      let snapshot=await this.checked();
      if(this.plan.launch.writeScope){
        if(!this.plan.pins.gitProof || !this.transport.assertWriterHeadPins) fail("writer_git_pins_required");
        await this.transport.assertWriterHeadPins(this.plan);
      }
      if(!snapshot.record.frozen || !snapshot.record.isolationRoles || !digest(input.failure?.hash??input.completionHash)) fail("final_completion_required");
      const identity=shutdownIdentity(snapshot.record,input),existing=snapshot.record.shutdown;
      if(existing && (!same(identity,{opId:existing.opId,bodyHash:existing.bodyHash}) || existing.completionHash!==input.completionHash
        || !!existing.failure!==!!input.failure || (existing.failure&&!same(existing.failure,input.failure)) || !same(existing.quietFence,input.quietFence))) fail("shutdown_intent_already_frozen");
      if(snapshot.record.phase==="exited") return snapshot;
      if(snapshot.record.phase!=="running") fail("owner_not_running");
      const client=this.client();
      if(!existing){
        snapshot=await this.save(snapshot,{...snapshot.record,shutdown:{...identity,...input,state:"DISPATCHING"}});
        try{
          const response=await client.shutdown(identity.opId,input.quietFence,input.failure);
          if(response.opId!==identity.opId || response.bodyHash!==identity.bodyHash || !["DISPATCHING","ACKNOWLEDGED"].includes(response.state)) fail("shutdown_dispatch_unknown");
        }catch{
          snapshot=await this.save(snapshot,{...snapshot.record,shutdown:{...snapshot.record.shutdown!,state:"UNKNOWN"}});
        }
      }
      const pending=async()=>snapshot.record.shutdown!.state==="UNKNOWN"?snapshot:this.save(snapshot,{...snapshot.record,shutdown:{...snapshot.record.shutdown!,state:"UNKNOWN"}});
      let proof:NonNullable<ControlledRuntimeShutdown["receipt"]>;
      try{
        const observed=await client.observe(input.quietFence.journalCursor,100);
        if(observed.hasMore || !observed.records.length) return pending();
        const passiveChildNotice = (record: CodexBridgeJournalRecord) => record.kind === "native-child-evidence" && (
          record.method === "thread/closed" || (record.method === "turn/completed" && record.replay === true) ||
          (record.method === "thread/status/changed" && ["idle", "notLoaded"].includes(String(record.status)))
        );
        const intent = input.quietFence.terminalOnly ? observed.records.find(record => !passiveChildNotice(record)) : observed.records[0];
        if (!intent) return pending();
        if(intent.kind!=="operation-intent" || intent.opId!==identity.opId || intent.bodyHash!==identity.bodyHash || intent.method!=="stdin/eof"
          || intent.nativeDispatch!==undefined || !same(intent.command,{version:1,bindingHash:client.bindingHash,kind:"shutdown",opId:identity.opId,quietFence:input.quietFence,...(input.failure?{failure:input.failure}:{})})) return pending();
        const nativeExits=observed.records.filter(record=>record.kind==="native-exit"),acknowledgements=observed.records.filter(record=>record.kind==="operation-receipt"&&record.opId===identity.opId);
        const summaries=observed.records.filter(record=>record.kind==="native-stderr-summary");
        if(nativeExits.length!==1 || acknowledgements.length!==1 || summaries.length>1
          || summaries.some(record=>!Number.isSafeInteger(record.bytes)||Number(record.bytes)<0||!digest(record.sha256))
          || observed.records.some(record => {
            const harmlessChildTail = passiveChildNotice(record) || (!input.quietFence.terminalOnly &&
              record.kind === "native-child-evidence" && record.method === "turn/completed");
            return (!harmlessChildTail && !["operation-intent","bridge-stopping","native-exit","operation-receipt","native-stderr-summary"].includes(record.kind))
            || (record.kind==="operation-intent"&&record!==intent) || (record.kind==="operation-receipt"&&record.opId!==identity.opId);
          })) return pending();
        const nativeExit=nativeExits[0],ack=acknowledgements[0];
        if(nativeExit.pid!==snapshot.record.frozen!.native.pid || !same(nativeExit.birth,snapshot.record.frozen!.nativeBirth) || nativeExit.code!==0 || nativeExit.signal!==null
          || ack.kind!=="operation-receipt" || ack.state!=="ACKNOWLEDGED" || ack.bodyHash!==identity.bodyHash || ack.threadId!==input.quietFence.threadId || ack.turnId!==input.quietFence.turnId
          || ack.nativeExitHash!==taskControlHash(nativeExit) || ack.sequence<=nativeExit.sequence) return pending();
        if(!this.transport.readOwnerExit) return pending();
        const owner=await this.transport.readOwnerExit(this.plan,snapshot.record.processId!);
        if(!owner || owner.processId!==snapshot.record.processId || owner.executionId!==this.plan.execution.executionId || owner.requestHash!==this.plan.execution.requestHash || owner.exitCode!==0) return pending();
        const census=await this.censusEvidence(snapshot,true);
        const ownerAfter=await this.transport.readOwnerExit(this.plan,snapshot.record.processId!),tail=await client.observe(observed.nextOffset,100);
        if(!ownerAfter || !same(owner,ownerAfter) || tail.records.length || tail.hasMore || tail.nextOffset!==observed.nextOffset) return pending();
        proof={nativeExitHash:taskControlHash(nativeExit),acknowledgementHash:taskControlHash(ack),journalCursor:observed.nextOffset,
          postCensusHash:taskControlHash({receipt:census.collector.receiptHash,pair:census.pair,roles:snapshot.record.isolationRoles}),owner};
      }catch{return pending();}
      if(this.plan.launch.writeScope && this.plan.pins.gitProof) await this.transport.assertWriterHeadPins!(this.plan);
      return this.save(snapshot,{...snapshot.record,phase:"exited",shutdown:{...snapshot.record.shutdown!,state:"CONFIRMED",receipt:proof}});
    });
  }

  /** A later census only compares the model-before baseline. It never installs
   * a wrapper/guest/anchor from the process inventory after tools have run. */
  collectCensusPair(): Promise<{ before: CodexBridgeStatus; after: CodexBridgeStatus; receipt: ControlledHelperReceipt; pair: Record<string, unknown>;
    collector: ControlledProcessReference & { moduleHash: string; receiptHash: string }; executionWrapper: NonNullable<ControlledRuntimeRecord["executionWrapper"]>;
    isolationRoles: ControlledIsolationRoles; codeModeHost?: ControlledProcessReference }> {
    return this.serial(async () => {
      const snapshot = await this.checked(); if (!snapshot.record.frozen || !snapshot.record.isolationRoles) fail("early_isolation_roles_required");
      const client = this.client(), before = await client.status();
      if (before.runtime !== "LIVE" || before.native?.exit || before.activeTurnId || before.native?.pid !== snapshot.record.frozen.native.pid || before.threadId !== snapshot.record.frozen.native.threadId
        || !same(before.native?.birth, snapshot.record.frozen.nativeBirth) || !before.journalOffset
        || !before.turnObservation?.turnEnded || before.turnObservation.activeToolItems.length || before.turnObservation.unknownNativeRequests
        || before.turnObservation.unsupportedChildThreads || before.turnObservation.activeChildThreads) fail("turn_not_ready_for_census");
      const evidence = await this.censusEvidence(snapshot);
      const { censusReceiptHash: _receipt, bootstrapJournalOffset: _offset, ...frozenRoles } = snapshot.record.isolationRoles;
      if (!same(evidence.roles, frozenRoles)) fail("frozen_isolation_roles_changed");
      const after = await client.status();
      if (!same(before, after)) fail("journal_changed_during_census");
      const current = await this.checked(); if (!same(current.record, snapshot.record)) fail("runtime_changed_during_census");
      return { before, after, receipt: evidence.receipt, pair: evidence.pair, collector: evidence.collector,
        executionWrapper: frozenRoles.executionWrapper, isolationRoles: structuredClone(snapshot.record.isolationRoles),
        ...(evidence.codeModeHost ? { codeModeHost: evidence.codeModeHost } : {}) };
    });
  }

}

/** Small fixed Docker Engine surface. No generic endpoint, exec argv, shell or
 * inherited Docker/bot environment is exposed to an HTTP or CLI caller. */
export interface ControlledDockerDriver {
  inspectContainer(id: string): Promise<{ Id: string; Image: string; Config: { Labels: Record<string, string> }; State: { Running: boolean };
    HostConfig: { PidMode: string; Privileged: boolean; Tmpfs?: Record<string, string> | null; ReadonlyRootfs?: boolean };
    Mounts: Array<{ Type: string; Destination: string; RW: boolean }> }>;
  upload(id: string, requestPath: string, request: string): Promise<void>;
  createExec(id: string, command: readonly string[], cwd: string, attachStdin: boolean, attachOutput: boolean): Promise<string>;
  startDetached(id: string): Promise<void>;
  inspectExec(id: string): Promise<{ ID: string; ContainerID: string; Running: boolean; ExitCode: number; Pid: number; ProcessConfig: { entrypoint: string; arguments: string[] } }>;
  runAttached(id: string, stdin?: string): Promise<{ stdout: string; stderrBytes: number; stderrCode?: string }>;
}
export function createDockerControlledTransport(driver: ControlledDockerDriver): ControlledRuntimeTransport {
  async function assertTarget(plan: ControlledRuntimePlan) {
    const target = plan.docker; if (!target || plan.launch.backend !== "docker") fail("dedicated_docker_identity_required");
    const actual = await driver.inspectContainer(target.containerId);
    if (actual.Id !== target.containerId || actual.Image !== target.imageId || !same(actual.Config.Labels, target.labels)
      || !actual.State.Running || actual.HostConfig.PidMode !== "" || actual.HostConfig.Privileged) fail("docker_isolation_changed");
    // Docker's archive API uses a separate filesystem view with its own tmpfs
    // mounts. A successful upload there would be invisible to this native
    // process. Reject the layout before creating any durable launch intent.
    const covers = (destination: string) => destination === "/" || plan.execution.directory === destination
      || plan.execution.directory.startsWith(`${destination}/`);
    const tmpfs = actual.HostConfig.Tmpfs ?? {};
    if (!tmpfs || typeof tmpfs !== "object" || Array.isArray(tmpfs) || !Array.isArray(actual.Mounts)
      || Object.keys(tmpfs).some(destination => !absolute(destination) || covers(destination))
      || actual.Mounts.some(mount => !absolute(mount.Destination)
        || (covers(mount.Destination) && (mount.Type === "tmpfs" || !mount.RW || !["bind", "volume"].includes(mount.Type))))
      || actual.HostConfig.ReadonlyRootfs) fail("private_upload_mount_unsupported");
  }
  async function inspect(plan: ControlledRuntimePlan, id: string, command: readonly string[]) {
    const actual = await driver.inspectExec(id);
    if (actual.ID !== id || actual.ContainerID !== plan.docker!.containerId || !same([actual.ProcessConfig.entrypoint, ...actual.ProcessConfig.arguments], command)) fail("process_identity_unconfirmed");
    return actual;
  }
  async function helper(plan: ControlledRuntimePlan, command: readonly string[], stdin?: string): Promise<ControlledHelperReceipt> {
    await assertTarget(plan);
    const id = await driver.createExec(plan.docker!.containerId, command, plan.launch.cwd, stdin !== undefined, true);
    const output = await driver.runAttached(id, stdin); // Unknown ACK: no retry or replacement exec.
    const actual = await inspect(plan, id, command);
    if (actual.Running || actual.ExitCode !== 0 || output.stderrBytes || Buffer.byteLength(output.stdout) > OUTPUT_LIMIT) fail("helper_exit_unconfirmed");
    // Docker's Pid is in the daemon host namespace, not the sandbox namespace.
    return { processId: id, command, exitCode: actual.ExitCode, stdout: output.stdout };
  }
  return {
    backend: "docker", assertTarget,
    async upload(prepared) { await assertTarget(prepared.plan); await driver.upload(prepared.plan.docker!.containerId, prepared.plan.execution.requestPath, prepared.upload.request); },
    async createOwner(plan) { await assertTarget(plan); return driver.createExec(plan.docker!.containerId, ownerCommand(plan), plan.launch.cwd, false, false); },
    async startOwner(plan, id) {
      if (!id) fail("durable_exec_identity_required"); await assertTarget(plan); await inspect(plan, id!, ownerCommand(plan));
      await driver.startDetached(id!);
      const actual = await inspect(plan, id!, ownerCommand(plan));
      if (!actual.Running || actual.Pid < 1) fail("owner_not_running");
      return { processId: id!, pid: actual.Pid };
    },
    async inspectOwner(plan, id) { await assertTarget(plan); const value = await inspect(plan, id, ownerCommand(plan)); return { running: value.Running, pid: value.Pid }; },
    async readOwnerExit(plan,id){
      await assertTarget(plan);const actual=await inspect(plan,id,ownerCommand(plan));if(actual.Running) return undefined;
      const client=new CodexControlledBridgeClient(plan.root,plan.bridgeLaunch.binding,async invocation=>(await helper(plan,invocation.argv,invocation.stdin)).stdout);
      const result=await client.readExecutionExit(plan.execution.executionId,plan.execution.requestHash);if(!result) return undefined;
      if(result.exitCode!==actual.ExitCode) fail("owner_exit_receipt_changed");return {...result,processId:id};
    },
    bridge: plan => async invocation => {
      if (!same(invocation.argv, ["node", BRIDGE, "client", "--root", plan.root])) fail("fixed_helper_required");
      return (await helper(plan, invocation.argv, invocation.stdin)).stdout;
    },
    censusPair: plan => helper(plan, ["node", CENSUS, "census-pair"]),
  };
}

type EngineOutput = (stream: "stdout" | "stderr", data: Buffer) => void | Promise<void>;

/** Decode Docker multiplexed output with only one partial header retained.
 * A downstream observer controls its storage budget independently. */
function attachedFrameReader(output: EngineOutput) {
  const header = Buffer.alloc(8);
  let headerBytes = 0, remaining = 0;
  let stream: "stdout" | "stderr" = "stdout";
  return {
    async consume(chunk: Buffer) {
      for (let offset = 0; offset < chunk.length;) {
        if (!remaining) {
          const size = Math.min(header.length - headerBytes, chunk.length - offset);
          chunk.copy(header, headerBytes, offset, offset + size);
          offset += size;
          headerBytes += size;
          if (headerBytes !== header.length) continue;
          if (![1, 2].includes(header[0]!) || header.subarray(1, 4).some(value => value !== 0)) fail("invalid_docker_output");
          stream = header[0] === 1 ? "stdout" : "stderr";
          remaining = header.readUInt32BE(4);
          headerBytes = 0;
        }
        if (remaining && offset < chunk.length) {
          const size = Math.min(remaining, chunk.length - offset);
          await output(stream, chunk.subarray(offset, offset + size));
          remaining -= size;
          offset += size;
        }
      }
    },
    complete() { if (headerBytes || remaining) fail("invalid_docker_output"); },
  };
}

/** Explicit local socket only; does not consume DOCKER_HOST, credentials or process.env. */
export function createLocalDockerControlledDriver(socketPath: string): ControlledDockerDriver & {
  createAttachedExec(id: string, command: readonly string[], env: readonly string[]): Promise<string>;
  runAttachedStreams(id: string, stdin?: string): Promise<{ stdout: Buffer; stderr: Buffer }>;
  runAttachedOutput(id: string, options: { stdin?: string; signal: AbortSignal }, output: EngineOutput): Promise<void>;
} {
  if (!absolute(socketPath)) fail("invalid_docker_socket");
  async function request(method: string, target: string, body?: Buffer | object, attached = false, stdin?: string,
    streaming?: { signal: AbortSignal; consume: (chunk: Buffer) => Promise<void> }): Promise<Buffer> {
    streaming?.signal.throwIfAborted();
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath, method, path: target, headers: {
        ...(bytes ? { "Content-Length": bytes.length, "Content-Type": Buffer.isBuffer(body) ? "application/x-tar" : "application/json" } : {}),
        ...(attached ? { Connection: "Upgrade", Upgrade: "tcp" } : {}),
      } });
      let count = 0, settled = false, outputStream: Readable | undefined;
      const chunks: Buffer[] = [];
      const end = (error?: Error) => {
        if (settled) return;
        settled = true;
        streaming?.signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(Buffer.concat(chunks));
      };
      const abort = () => {
        const error = new ControlledRuntimeError("docker_transport_unknown");
        end(error);
        outputStream?.destroy();
        req.destroy();
      };
      const consume = (stream: Readable, first?: Buffer) => {
        if (streaming) {
          outputStream = stream;
          void (async () => {
            if (first?.length) await streaming.consume(first);
            for await (const chunk of stream) {
              streaming.signal.throwIfAborted();
              await streaming.consume(chunk);
            }
          })().then(() => end(), error => { stream.destroy(); end(error); });
          return;
        }
        const data = (chunk: Buffer) => { count += chunk.length; if (count > OUTPUT_LIMIT + 64 * 1024) { req.destroy(); end(new ControlledRuntimeError("docker_response_limit")); } else chunks.push(chunk); };
        if (first?.length) data(first); stream.on("data", data); stream.on("end", () => end()); stream.on("error", end);
      };
      req.setTimeout(15_000, () => req.destroy(new ControlledRuntimeError("docker_transport_unknown")));
      req.on("error", end);
      req.on("response", response => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) { response.resume(); end(new ControlledRuntimeError("docker_request_failed")); return; }
        if (stdin !== undefined) { response.destroy(); end(new ControlledRuntimeError("docker_stdin_not_hijacked")); return; }
        if (streaming) req.setTimeout(0);
        consume(response);
      });
      req.on("upgrade", (response, socket, head) => {
        if (response.statusCode !== 101) { socket.destroy(); end(new ControlledRuntimeError("docker_upgrade_failed")); return; }
        if (streaming) socket.setTimeout(0);
        else socket.setTimeout(15_000, () => socket.destroy(new ControlledRuntimeError("docker_transport_unknown")));
        consume(socket, head);
        if (stdin !== undefined) { socket.setKeepAlive(false); socket.end(stdin); }
      });
      streaming?.signal.addEventListener("abort", abort, { once: true });
      if (streaming?.signal.aborted) abort();
      else req.end(bytes);
    });
  }
  const json = async (method: string, target: string, body?: object) => JSON.parse((await request(method, target, body)).toString("utf8"));
  const idPath = (id: string) => { if (!digest(id)) fail("full_docker_identity_required"); return id; };
  async function runAttachedStreams(id: string, stdin?: string) {
    const raw = await request("POST", `/exec/${idPath(id)}/start`, { Detach: false, Tty: false }, true, stdin);
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const frames = attachedFrameReader((stream, data) => { (stream === "stdout" ? stdout : stderr).push(data); });
    await frames.consume(raw);
    frames.complete();
    return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
  }
  return {
    inspectContainer: id => json("GET", `/containers/${idPath(id)}/json`),
    async upload(id, filename, content) {
      const marker = filename.indexOf("/.ci-agent/executions/");
      if (marker < 1) fail("invalid_sealed_request_path");
      const root = filename.slice(0, marker);
      await request("PUT", `/containers/${idPath(id)}/archive?path=${encodeURIComponent(root)}&noOverwriteDirNonDir=true`, sealedRequestTar(filename.slice(marker + 1), content));
    },
    async createExec(id, command, cwd, attachStdin, attachOutput) {
      const response = await json("POST", `/containers/${idPath(id)}/exec`, { Cmd: command, WorkingDir: cwd, Tty: false,
        AttachStdin: attachStdin, AttachStdout: attachOutput, AttachStderr: attachOutput });
      if (!digest(response.Id)) fail("exec_identity_unknown"); return response.Id;
    },
    async createAttachedExec(id, command, env) {
      const response = await json("POST", `/containers/${idPath(id)}/exec`, {
        Cmd: command, Env: env, Tty: false, AttachStdin: true, AttachStdout: true, AttachStderr: true,
      });
      if (!digest(response.Id)) fail("exec_identity_unknown");
      return response.Id;
    },
    async startDetached(id) { await request("POST", `/exec/${idPath(id)}/start`, { Detach: true, Tty: false }); },
    inspectExec: id => json("GET", `/exec/${idPath(id)}/json`),
    runAttachedStreams,
    async runAttachedOutput(id, { signal, stdin }, output) {
      const frames = attachedFrameReader(output);
      await request("POST", `/exec/${idPath(id)}/start`, { Detach: false, Tty: false }, true, stdin,
        { signal, consume: frames.consume });
      frames.complete();
    },
    async runAttached(id, stdin) {
      const { stdout, stderr } = await runAttachedStreams(id, stdin);
      const stderrBytes = stderr.length;
      let stderrCode: string | undefined;
      // Only the fixed helper's small error code is observable; never return
      // its raw stderr or unexpected strings from a child process.
      if (stderrBytes && stderrBytes <= 256) try {
        const value = JSON.parse(stderr.toString("utf8"));
        if (value.version === 1 && value.kind === "error" && /^[A-Za-z_]{1,64}$/.test(value.code)
          && Object.keys(value).every(key => ["version", "kind", "code"].includes(key))) stderrCode = value.code;
      } catch { /* preserve failed exit without exposing text */ }
      return { stdout: stdout.toString("utf8"), stderrBytes, ...(stderrCode ? { stderrCode } : {}) };
    },
  };
}

/** A single sealed upload, private parent modes, no symlinks or host mounts. */
function sealedRequestTar(filename: string, content: string): Buffer {
  if (!/^\.ci-agent\/executions\/[A-Za-z0-9_-]+\/inputs\/[a-f0-9-]{36}\/request\.json$/.test(filename)
    || Buffer.byteLength(content) > 8 * 1024 * 1024) fail("invalid_sealed_request_path");
  const parts = filename.split("/"), chunks: Buffer[] = [];
  function entry(name: string, directory: boolean, data = Buffer.alloc(0)) {
    const header = Buffer.alloc(512); let leaf = name, prefix = "";
    if (Buffer.byteLength(name) > 100) { const slash = name.lastIndexOf("/"); prefix = name.slice(0, slash); leaf = name.slice(slash + 1); }
    if (Buffer.byteLength(leaf) > 100 || Buffer.byteLength(prefix) > 155) fail("sealed_path_limit");
    header.write(leaf, 0, 100); header.write(prefix, 345, 155);
    const octal = (value: number, offset: number, size: number) => header.write(value.toString(8).padStart(size - 1, "0") + "\0", offset, size);
    octal(directory ? 0o700 : 0o600, 100, 8); octal(0, 108, 8); octal(0, 116, 8); octal(data.length, 124, 12); octal(0, 136, 12);
    header.fill(32, 148, 156); header[156] = directory ? 53 : 48; header.write("ustar\0", 257, 6); header.write("00", 263, 2);
    const checksum = header.reduce((sum, value) => sum + value, 0); header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    chunks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  for (let index = 1; index < parts.length; index++) entry(parts.slice(0, index).join("/"), true);
  entry(parts.join("/"), false, Buffer.from(content)); chunks.push(Buffer.alloc(1024)); return Buffer.concat(chunks);
}
