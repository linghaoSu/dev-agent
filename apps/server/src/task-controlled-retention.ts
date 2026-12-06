import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import { reduceTaskControl, createTaskControl, taskControlHash, assertTaskControlTaskSnapshot, type TaskControlState, type TaskControlLaunch } from "./task-control.ts";
import { assertControlledRuntimeTransition, assertControlledBootstrapFailure, type ControlledRuntimeRecord } from "./task-control-runtime.ts";
import { providerResolvedFromTask } from "./provider-config.ts";
import { assertRunnerExecutionCheckpoint } from "./store.ts";
import { AX_CONTROLLED_BACKEND_STOP_FIELD, assertAxControlledBackendStop, type AxControlledBackendStop } from "./runtime/ax/task/ax-controlled-backend-stop.ts";

/** Metadata only: neither the encrypted input nor model/tool output is copied. */
export interface TaskControlledStopAttestation {
  version: 1; taskId: string; bindingHash: string; controlStateHash: string; controlRevision: number;
  completionHash: string; record: ControlledRuntimeRecord; hash: string;
}
export interface TaskControlledFailureStopAttestation extends Omit<TaskControlledStopAttestation, "completionHash"> {
  reason: "writer_head_fenced_handoff"; failureHash: string;
}
export interface TaskControlledBootstrapFailureStopAttestation extends Omit<TaskControlledStopAttestation, "completionHash"> {
  reason: "bootstrap_guard_failed"; bootstrapFailureHash: string;
}
export interface TaskControlledRetirementAttestation {
  version: 1; taskId: string; stopHash: string; bindingHash: string; controlStateHash: string; controlRevision: number;
  retirementOwner: string; checkpointRevision: number; checkpointHash: string; checkpointExecutionHash: string;
  remoteDeletion: "CONFIRMED"; hash: string;
}
export interface TaskControlledRetentionRow {
  taskId: string; revision: number; epoch: number; mode: string; bindingHash: string; stateJson: unknown;
}
// Literal keys avoid evaluating the stop coordinator through Prisma's existing
// retention import cycle during module initialization.
const fields = ["runnerControlledBackend", "runnerControlledStop", "runnerControlledRetirement", "runnerControlledFailureStop", "runnerControlledBootstrapFailureStop", "runnerControlledBackendStop"];
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function fail(): never { throw new Error("Controlled task retirement requires the exact confirmed normal stop"); }

/** Malformed/null markers also retain the original resource and aggregate. */
export function hasTaskControlledRetentionState(payload: unknown): boolean {
  return object(payload) && fields.some(field => Object.prototype.hasOwnProperty.call(payload, field));
}

/** Independent durable evidence survives a missing payload routing marker.
 * Even a null/malformed owned runtime field must never select legacy cleanup. */
export function requiresTaskControlledRetirement(task: Task, row: TaskControlledRetentionRow | undefined): boolean {
  return row !== undefined || hasTaskControlledRetentionState(task.payload)
    || (!!task.runnerExecution && Object.prototype.hasOwnProperty.call(task.runnerExecution, "controlledRuntime"));
}

/** Call under the terminal Task lock: every normal aggregate insertion takes that lock before owner Start. */
export function isTaskControlledPrelaunch(task: Task, row: TaskControlledRetentionRow | undefined): boolean {
  const checkpoint = task.runnerExecution;
  const record = (checkpoint as typeof checkpoint & { controlledRuntime?: ControlledRuntimeRecord })?.controlledRuntime;
  if (row || task.agent !== "codex" || !["CANCELLED", "SUPERSEDED", "FAILED", "FAILED_POLICY", "BLOCKED_AUTH", "IGNORED", "BLOCKED_CREDENTIAL_SCOPE"].includes(task.status)
    || !object(task.payload) || fields.slice(1).some(field => Object.prototype.hasOwnProperty.call(task.payload, field))
    || checkpoint?.backend !== "ax" || checkpoint.phase !== "prepared" || !object(record)
    || !isDeepStrictEqual(Object.keys(record).sort(), ["initialize", "phase", "plan", "threadStart", "version"])
    || !isDeepStrictEqual(record.initialize, { state: "PLANNED" }) || !isDeepStrictEqual(record.threadStart, { state: "PLANNED" })) return false;
  try {
    assertRunnerExecutionCheckpoint(checkpoint, { ...checkpoint, revision: checkpoint.revision + 1 });
    assertControlledRuntimeTransition(undefined, record);
  } catch { return false; }
  const launch = record.plan.launch, backend = task.payload.runnerControlledBackend;
  const actor = task.approvalActor ?? task.triggerActor, provider = providerResolvedFromTask(task);
  return isDeepStrictEqual(checkpoint.execution, record.plan.execution) && isDeepStrictEqual(checkpoint.execution.task, launch.route)
    && launch.backend === "ax" && launch.taskId === task.id
    && task.workspacePath === launch.cwd && actor?.gitlabUserId === launch.userId
    && provider?.actual === launch.provider && provider.credentialId === launch.credentialId
    && (provider.model === undefined || provider.model === launch.model)
    && object(backend) && backend.version === 1 && backend.taskId === task.id && backend.backend === "ax"
    && backend.kind === "dedicated-task-guest" && backend.state === "ready" && isDeepStrictEqual(backend.ref, launch.route)
    && object(backend.receipt) && backend.receipt.hash === record.plan.isolationPolicy.receiptHash;
}

/** Retirement-only exception for a failure before the controlled launch CAS.
 * An exited ordinary workspace/auth execution has no controlled runtime intent. */
export function isTaskNeverControlledForRetirement(task: Task, row: TaskControlledRetentionRow | undefined): boolean {
  const checkpoint = task.runnerExecution;
  if (row || task.agent !== "codex" || !["FAILED", "FAILED_POLICY", "BLOCKED_AUTH", "IGNORED", "BLOCKED_CREDENTIAL_SCOPE"].includes(task.status)
    || !object(task.payload) || fields.slice(1).some(field => Object.prototype.hasOwnProperty.call(task.payload, field))
    || checkpoint?.backend !== "ax" || checkpoint.phase !== "exited" || !checkpoint.processId
    || Object.prototype.hasOwnProperty.call(checkpoint, "controlledRuntime")) return false;
  const backend = task.payload.runnerControlledBackend;
  return object(backend) && backend.version === 1 && backend.taskId === task.id && backend.backend === "ax"
    && backend.kind === "dedicated-task-guest" && backend.state === "ready"
    && isDeepStrictEqual(backend.ref, checkpoint.execution.task) && object(backend.receipt) && digest(backend.receipt.hash);
}

export function createTaskControlledStopAttestation(taskId: string, state: TaskControlState, record: ControlledRuntimeRecord): TaskControlledStopAttestation {
  if (state.taskId !== taskId || state.launch.backend !== "ax" || state.mode !== "AUTO" || state.pendingOpId || state.controller
    || !state.completion || !state.native || state.initial?.phase !== "ACKNOWLEDGED"
    || state.failure || state.operations.some(operation => !["ACKNOWLEDGED", "REJECTED"].includes(operation.phase))) fail();
  // Reuses the full domain validator without making a new completion or changing state.
  reduceTaskControl(state, { kind: "claim_completion", ...state.completion });
  assertControlledRuntimeTransition(record, record);
  const turn = state.activeTurn!, stop = record.shutdown;
  if (state.launch.writeScope && !record.plan.pins.gitProof || record.phase !== "exited" || stop?.state !== "CONFIRMED" || !stop.receipt
    || !isDeepStrictEqual(record.plan.launch, state.launch) || !isDeepStrictEqual(record.frozen?.native, state.native)
    || record.frozen?.threadStartReceiptHash !== state.initial.freshThreadReceiptHash
    || stop.completionHash !== taskControlHash(state.completion)
    || !isDeepStrictEqual(stop.quietFence, { journalCursor: turn.quiescence!.journalCursor, turnEndReceiptHash: turn.endReceiptHash!,
      turnId: turn.id, epoch: turn.epoch, threadId: state.native.threadId, nativeBirthHash: state.native.birthTime })) fail();
  const body = { version: 1 as const, taskId, bindingHash: state.bindingHash, controlStateHash: taskControlHash(state),
    controlRevision: state.revision, completionHash: taskControlHash(state.completion), record: structuredClone(record) };
  const result = { ...body, hash: taskControlHash(body) };
  if (Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) fail();
  return result;
}

/** Distinct failed business outcome; the native EOF acknowledgement remains a
 * real successful shutdown and never becomes a fabricated AUTO completion. */
export function createTaskControlledFailureStopAttestation(taskId: string, state: TaskControlState, record: ControlledRuntimeRecord): TaskControlledFailureStopAttestation {
  const failure = state.failure, operation = state.operations.find(value => value.opId === failure?.opId), turn = state.activeTurn;
  if (state.taskId !== taskId || state.launch.backend !== "ax" || !state.launch.writeScope || state.mode !== "AUTO"
    || state.pendingOpId || state.controller || state.completion || !failure || !operation?.rejection || !state.native
    || state.initial?.phase !== "ACKNOWLEDGED" || state.operations.some(value => !["ACKNOWLEDGED", "REJECTED"].includes(value.phase))) fail();
  reduceTaskControl(state, { kind: "reject_fenced_takeover", opId: failure.opId, proof: operation.rejection.proof });
  assertControlledRuntimeTransition(record, record);
  const stop = record.shutdown;
  if (!record.plan.pins.gitProof || record.phase !== "exited" || stop?.state !== "CONFIRMED" || !stop.receipt || stop.completionHash !== undefined
    || stop.failure?.reason !== failure.reason || stop.failure.hash !== taskControlHash(failure)
    || !isDeepStrictEqual(record.plan.launch, state.launch) || !isDeepStrictEqual(record.frozen?.native, state.native)
    || record.frozen?.threadStartReceiptHash !== state.initial.freshThreadReceiptHash
    || !isDeepStrictEqual(stop.quietFence, { journalCursor: turn!.quiescence!.journalCursor, turnEndReceiptHash: turn!.endReceiptHash!,
      turnId: turn!.id, epoch: turn!.epoch, threadId: state.native.threadId, nativeBirthHash: state.native.birthTime })) fail();
  const body = { version: 1 as const, taskId, bindingHash: state.bindingHash, controlStateHash: taskControlHash(state), controlRevision: state.revision,
    reason: failure.reason, failureHash: taskControlHash(failure), record: structuredClone(record) };
  const result = { ...body, hash: taskControlHash(body) };
  if (Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) fail();
  return result;
}

export function assertTaskControlledBootstrapFailureState(taskId: string, state: TaskControlState, launch: TaskControlLaunch): void {
  if (state.taskId !== taskId || !isDeepStrictEqual(launch, state.launch)
    || !isDeepStrictEqual(state, createTaskControl(launch, state.taskBindingHash))) fail();
}

/** The pristine AUTO aggregate remains pristine. Neither a native process nor
 * an initial/model turn or successful shutdown is fabricated by this marker. */
export function createTaskControlledBootstrapFailureStopAttestation(taskId: string, state: TaskControlState, record: ControlledRuntimeRecord): TaskControlledBootstrapFailureStopAttestation {
  assertControlledRuntimeTransition(record, record);
  assertControlledBootstrapFailure(record);
  assertTaskControlledBootstrapFailureState(taskId, state, record.plan.launch);
  const body = { version: 1 as const, taskId, bindingHash: state.bindingHash, controlStateHash: taskControlHash(state), controlRevision: state.revision,
    reason: "bootstrap_guard_failed" as const, bootstrapFailureHash: taskControlHash(record.bootstrapFailure), record: structuredClone(record) };
  const result = { ...body, hash: taskControlHash(body) };
  if (Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) fail();
  return result;
}

/** Shared by the live finalizer, terminal cleanup and reservation transactions.
 * The caller holds Task then Control; WATCH connections do not grant control. */
export function assertTaskControlledBootstrapFailureStop(task: Task, row: TaskControlledRetentionRow | undefined, requireCheckpoint = true): TaskControlledBootstrapFailureStopAttestation {
  const payload = task.payload;
  if (!row || row.taskId !== task.id || !object(row.stateJson) || !object(payload)
    || !["RUNNING", "FAILED", "CANCELLED", "SUPERSEDED"].includes(task.status)
    || ["runnerControlledStop", "runnerControlledFailureStop"].some(key => Object.prototype.hasOwnProperty.call(payload, key))) fail();
  const state = row.stateJson as unknown as TaskControlState, saved = payload.runnerControlledBootstrapFailureStop as TaskControlledBootstrapFailureStopAttestation;
  if (!saved || !object(saved) || !saved.record || row.revision !== state.revision || row.epoch !== state.epoch || row.mode !== state.mode || row.bindingHash !== state.bindingHash) fail();
  const expected = createTaskControlledBootstrapFailureStopAttestation(task.id, state, saved.record);
  if (!isDeepStrictEqual(saved, expected)) fail();
  assertTaskControlTaskSnapshot(task, state, saved.record.plan.execution);
  const backend = payload.runnerControlledBackend;
  if (!object(backend) || backend.version !== 1 || backend.taskId !== task.id || backend.backend !== "ax"
    || backend.kind !== "dedicated-task-guest" || backend.state !== "ready" || !isDeepStrictEqual(backend.ref, state.launch.route)
    || !object(backend.receipt) || backend.receipt.hash !== saved.record.plan.isolationPolicy.receiptHash) fail();
  if (requireCheckpoint) {
    const checkpoint = task.runnerExecution, receipt = saved.record.bootstrapFailure!.owner;
    if (!checkpoint || checkpoint.backend !== "ax" || checkpoint.phase !== "exited" || checkpoint.exitCode !== 1
      || checkpoint.processId !== receipt.processId || !isDeepStrictEqual(checkpoint.execution, saved.record.plan.execution)
      || !isDeepStrictEqual(checkpoint.offsets, receipt.offsets)
      || !isDeepStrictEqual((checkpoint as typeof checkpoint & { controlledRuntime?: ControlledRuntimeRecord }).controlledRuntime, saved.record)) fail();
  }
  return expected;
}

/** Must be called while the original Task and TaskControl rows are locked. */
export function assertTaskControlledStop(task: Task, row: TaskControlledRetentionRow | undefined): TaskControlledStopAttestation | TaskControlledFailureStopAttestation | TaskControlledBootstrapFailureStopAttestation | AxControlledBackendStop {
  if (!row || row.taskId !== task.id || !object(row.stateJson) || !object(task.payload)
    || !["COMPLETED", "FAILED", "FAILED_POLICY", "COMPLETED_WITH_POLICY_VIOLATION", "BLOCKED_AUTH", "IGNORED", "BLOCKED_CREDENTIAL_SCOPE", "CANCELLED", "SUPERSEDED"].includes(task.status)) fail();
  if (Object.prototype.hasOwnProperty.call(task.payload, AX_CONTROLLED_BACKEND_STOP_FIELD)) return assertAxControlledBackendStop(task, row);
  if (Object.prototype.hasOwnProperty.call(task.payload, "runnerControlledBootstrapFailureStop")) {
    return assertTaskControlledBootstrapFailureStop(task, row, !!task.runnerExecution);
  }
  const state = row.stateJson as unknown as TaskControlState;
  if (row.revision !== state.revision || row.epoch !== state.epoch || row.mode !== state.mode || row.bindingHash !== state.bindingHash) fail();
  const actor = task.approvalActor ?? task.triggerActor, provider = providerResolvedFromTask(task);
  if (task.agent !== "codex" || task.workspacePath !== state.launch.cwd || actor?.gitlabUserId !== state.launch.userId
    || provider?.actual !== state.launch.provider || provider.credentialId !== state.launch.credentialId
    || (provider.model !== undefined && provider.model !== state.launch.model)) fail();
  if (["CANCELLED", "SUPERSEDED"].includes(task.status)) fail();
  const saved = (state.failure ? task.payload.runnerControlledFailureStop : task.payload.runnerControlledStop) as TaskControlledStopAttestation | TaskControlledFailureStopAttestation | undefined;
  if (!saved || !object(saved) || !saved.record) fail();
  if (state.failure && (task.status !== "FAILED" || Object.prototype.hasOwnProperty.call(task.payload, "runnerControlledStop"))) fail();
  const expected = state.failure ? createTaskControlledFailureStopAttestation(task.id, state, saved.record) : createTaskControlledStopAttestation(task.id, state, saved.record);
  if (!isDeepStrictEqual(saved, expected)) fail();
  if (state.launch.writeScope) assertTaskControlTaskSnapshot(task, state, saved.record.plan.execution);
  const backend = task.payload.runnerControlledBackend as Record<string, unknown> | undefined;
  const receipt = backend?.receipt as { hash?: unknown } | undefined;
  if (!object(backend) || backend.version !== 1 || backend.taskId !== task.id || backend.backend !== "ax"
    || backend.kind !== "dedicated-task-guest" || backend.state !== "ready"
    || !isDeepStrictEqual(backend.ref, state.launch.route) || receipt?.hash !== saved.record.plan.isolationPolicy.receiptHash) fail();
  return expected;
}

export function createTaskControlledRetirementAttestation(task: Task, row: TaskControlledRetentionRow): TaskControlledRetirementAttestation {
  const stop = assertTaskControlledStop(task, row), checkpoint = task.runnerExecution;
  if (!task.runOwner?.startsWith("ax-retirement-") || checkpoint?.backend !== "ax"
    || (checkpoint.phase !== "exited" && !("reason" in stop && stop.reason === "backend_stopped_before_initial_dispatch" && checkpoint.phase === "running"))
    || !isDeepStrictEqual(checkpoint.execution.task, stop.record.plan.launch.route)) fail();
  if (stop.record.bootstrapFailure && (!isDeepStrictEqual(checkpoint.execution, stop.record.plan.execution)
    || !isDeepStrictEqual((checkpoint as typeof checkpoint & { controlledRuntime?: ControlledRuntimeRecord }).controlledRuntime, stop.record)
    || checkpoint.exitCode !== 1 || checkpoint.processId !== stop.record.processId
    || !isDeepStrictEqual(checkpoint.offsets, stop.record.bootstrapFailure.owner.offsets))) fail();
  const body = { version: 1 as const, taskId: task.id, stopHash: stop.hash, bindingHash: stop.bindingHash,
    controlStateHash: stop.controlStateHash, controlRevision: stop.controlRevision, retirementOwner: task.runOwner,
    checkpointRevision: checkpoint.revision, checkpointHash: taskControlHash(checkpoint), checkpointExecutionHash: taskControlHash(checkpoint.execution),
    remoteDeletion: "CONFIRMED" as const };
  return { ...body, hash: taskControlHash(body) };
}

export function assertTaskControlledRetired(task: Task, row: TaskControlledRetentionRow | undefined): void {
  const stop = assertTaskControlledStop(task, row);
  const saved = (task.payload as Record<string, unknown>).runnerControlledRetirement;
  if (!object(saved)) fail();
  const { hash, ...body } = saved;
  if (!isDeepStrictEqual(Object.keys(saved).sort(), ["version", "taskId", "stopHash", "bindingHash", "controlStateHash", "controlRevision", "retirementOwner",
    "checkpointRevision", "checkpointHash", "checkpointExecutionHash", "remoteDeletion", "hash"].sort())
    || saved.version !== 1 || saved.taskId !== task.id || saved.stopHash !== stop.hash || saved.bindingHash !== stop.bindingHash
    || saved.controlStateHash !== stop.controlStateHash || saved.controlRevision !== stop.controlRevision
    || saved.retirementOwner !== task.runOwner || !task.runOwner?.startsWith("ax-retirement-")
    || !Number.isSafeInteger(saved.checkpointRevision) || Number(saved.checkpointRevision) < 0
    || !digest(saved.checkpointHash) || !digest(saved.checkpointExecutionHash) || saved.remoteDeletion !== "CONFIRMED"
    || hash !== taskControlHash(body) || task.runnerExecution || task.runClaimUntil
    || Object.prototype.hasOwnProperty.call(task.payload, "runnerSandbox")) fail();
}
