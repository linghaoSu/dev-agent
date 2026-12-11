import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { RunnerExecutionCheckpoint, Task } from "@ci-agent/shared";
import { isAxTaskIncarnation, isNonZeroAxUuid, type AxTaskIncarnation, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AppConfig } from "../../../config.ts";
import { AX_WORKER_STOP_OWNER_PREFIX, isAxWorkerStopOwner } from "../../../task-execution-ownership.ts";
import { credentialServerDir } from "../../../credential-dirs.ts";
import { credentialFingerprintForFiles } from "../../../credential-storage.ts";
import { readAxPrivateSourceFile } from "../credentials/ax-credential-files.ts";
import { controlledAxExecutionKey } from "../../native-credential-key.ts";
import { axMergeRequestWriterKey } from "../workspace/writer-keys.ts";
import { AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC } from "../../../credential-system-fallback.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import { databaseClock, taskFromRow } from "../../../prisma-store.ts";
import { assertRunnerExecutionCheckpoint } from "../../../store.ts";
import { assertTaskControlTaskSnapshot, createTaskControl, taskControlHash, type TaskControlState } from "../../../task-control.ts";
import { assertControlledRuntimeTransition, type ControlledRuntimeRecord } from "../../../task-control-runtime.ts";
import type { TaskControlledRetentionRow } from "../../../task-controlled-retention.ts";

export const AX_CONTROLLED_BACKEND_STOP_FIELD = "runnerControlledBackendStop";
export interface AxBackendStopIdentity {
  operationId: string; actorUid: string; actorTemplateUid: string; workerUid: string; workerPodUid: string;
}
export interface AxBackendStopReceipt { identity: AxBackendStopIdentity; completed: true }
/** The production implementation must use authenticated strict AX RPCs. A
 * legacy empty DeleteTask reply, Task absence or a caller JSON is not a receipt.
 * After any intent, readReceipt queries the durable Task.Terminating receipt;
 * it must never call DeleteTask/Terminate/Ensure/Resume as a fallback. */
export interface AxControlledBackendStopAdapter {
  inspect(ref: AxTaskRef, expected: { actorUid: string; actorTemplateUid: string }): Promise<Omit<AxBackendStopIdentity, "operationId">>;
  terminate(ref: AxTaskRef, identity: AxBackendStopIdentity): Promise<AxBackendStopReceipt>;
  readReceipt(ref: AxTaskRef, identity: AxBackendStopIdentity): Promise<AxBackendStopReceipt | undefined>;
}
interface NativeCredentialIdentity {
  id: string; ownerGitlabUserId: number; agent: "codex"; method: "oauth" | "apikey";
  storageDir: string | null; fingerprint: string | null; sourceFingerprint: string;
}
type CredentialIdentity = NativeCredentialIdentity | { id: string; gateway: "codex-native-oauth" };
interface ReservationIdentity { key: string; token: string; taskId: string; attemptId: string; executionHash: string }
type AxBackendStopReason = "backend_stopped_before_initial_dispatch" | "backend_stopped_after_failed_auto_review" | "backend_stopped_during_auto_review";
export type ControlledStopPool = { namespace: string; name: string; incarnation: AxTaskIncarnation };
export interface ControlledOperatorStop {
  pool: ControlledStopPool;
  executionId: string;
  assignment: Omit<AxBackendStopIdentity, "operationId" | "actorTemplateUid">;
  operationId: string;
  resumeOnly?: true;
  running?: true;
  verifyIncarnation(ref: AxTaskRef): Promise<void>;
}
export interface AxControlledBackendStop {
  version: 1; taskId: string; reason: AxBackendStopReason;
  state: "DISPATCHING" | "UNKNOWN" | "ACKNOWLEDGED";
  ref: AxTaskRef; identity: AxBackendStopIdentity;
  checkpoint: RunnerExecutionCheckpoint; checkpointHash: string;
  record: ControlledRuntimeRecord; bindingHash: string; controlStateHash: string; controlRevision: number;
  backendReceiptHash: string; credential: CredentialIdentity; reservations: ReservationIdentity[];
  receipt?: AxBackendStopReceipt; authRefresh?: "discarded_without_writeback" | "server_owned"; hash: string;
  operatorPool?: ControlledStopPool;
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const equal = isDeepStrictEqual;
function fail(): never { throw new Error("AX controlled cleanup requires its exact confirmed backend stop"); }
function stopReason(task: Task, running = false): AxBackendStopReason {
  if (running && (task.status === "RUNNING" || task.status === "CANCELLED")) return "backend_stopped_during_auto_review";
  if (task.status === "FAILED") return "backend_stopped_after_failed_auto_review";
  if (task.status === "CANCELLED") return "backend_stopped_before_initial_dispatch";
  fail();
}
function seal(body: Omit<AxControlledBackendStop, "hash">): AxControlledBackendStop {
  const result = { ...body, hash: taskControlHash(body) };
  if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024) fail();
  return result;
}
function assertIdentity(identity: AxBackendStopIdentity): void {
  if (!object(identity) || !equal(Object.keys(identity).sort(), ["operationId", "actorUid", "actorTemplateUid", "workerUid", "workerPodUid"].sort())
    || !Object.values(identity).every(isNonZeroAxUuid)) fail();
}
function assertReceipt(receipt: AxBackendStopReceipt, identity: AxBackendStopIdentity): void {
  if (!object(receipt) || !equal(Object.keys(receipt).sort(), ["completed", "identity"]) || receipt.completed !== true || !equal(receipt.identity, identity)) fail();
  assertIdentity(receipt.identity);
}
function creation(task: Task, record: ControlledRuntimeRecord): { actorUid: string; actorTemplateUid: string; receiptHash: string } {
  const backend = (task.payload as Record<string, unknown>).runnerControlledBackend;
  if (!object(backend) || backend.version !== 1 || backend.taskId !== task.id || backend.backend !== "ax"
    || backend.kind !== "dedicated-task-guest" || backend.state !== "ready" || !equal(backend.ref, record.plan.launch.route)
    || !uuid(backend.creationNonce) || !object(backend.receipt) || !object(backend.receipt.creation)
    || backend.receipt.hash !== record.plan.isolationPolicy.receiptHash || !digest(backend.receipt.hash)) fail();
  const { hash, ...body } = backend.receipt;
  if (hash !== taskControlHash({ version: 1, taskId: task.id, ref: backend.ref, image: backend.image,
    anchorCommand: backend.anchorCommand, creationNonce: backend.creationNonce, ...body,
    ...(backend.workerOptIn ? { workerOptIn: backend.workerOptIn } : {}) })) fail();
  const saved = backend.receipt.creation;
  if (!uuid(saved.actorUid) || !uuid(saved.templateUid) || saved.currentTemplateUid !== saved.templateUid) fail();
  return { actorUid: saved.actorUid, actorTemplateUid: saved.templateUid, receiptHash: hash };
}

/** Only the acknowledged owner bootstrap with no initial business dispatch is
 * eligible. Its native state remains unknown; this does not claim it never ran. */
export function assertAxCancelledPristineBootstrap(task: Task, row: TaskControlledRetentionRow | undefined): {
  record: ControlledRuntimeRecord; state: TaskControlState; creation: ReturnType<typeof creation>;
} {
  const checkpoint = task.runnerExecution;
  const record = (checkpoint as typeof checkpoint & { controlledRuntime?: ControlledRuntimeRecord })?.controlledRuntime;
  if (task.status !== "CANCELLED" || task.agent !== "codex" || !task.mergeRequest || task.issue || !object(task.payload)
    || !checkpoint || checkpoint.backend !== "ax" || checkpoint.phase !== "running" || !checkpoint.processId || checkpoint.exitCode !== undefined
    || !object(record) || record.phase !== "running" || record.processId !== checkpoint.processId || !Number.isSafeInteger(record.ownerPid) || record.ownerPid! < 2
    || !equal(Object.keys(record).sort(), ["version", "plan", "phase", "initialize", "threadStart", "processId", "ownerPid"].sort())
    || !equal(record.initialize, { state: "PLANNED" }) || !equal(record.threadStart, { state: "PLANNED" })
    || !equal(checkpoint.execution, record.plan.execution) || !row || row.taskId !== task.id || !object(row.stateJson)
    || ["axNativeResult", "runnerControlledStop", "runnerControlledFailureStop", "runnerControlledBootstrapFailureStop", "runnerControlledRetirement"]
      .some(key => Object.prototype.hasOwnProperty.call(task.payload, key))) fail();
  assertRunnerExecutionCheckpoint(checkpoint, { ...checkpoint, revision: checkpoint.revision + 1 });
  assertControlledRuntimeTransition(record, record);
  const state = row.stateJson as unknown as TaskControlState;
  if (row.revision !== state.revision || row.epoch !== state.epoch || row.mode !== state.mode || row.bindingHash !== state.bindingHash
    || !equal(record.plan.launch, state.launch) || !equal(state, createTaskControl(state.launch, state.taskBindingHash))) fail();
  assertTaskControlTaskSnapshot(task, state, record.plan.execution);
  const provider = providerResolvedFromTask(task);
  if (!provider || provider.credentialId !== state.launch.credentialId ||
    (provider.gateway === "codex-native-oauth" ? provider.actual !== "custom"
      : provider.actual !== "default" || !["oauth", "apiKey"].includes(provider.nativeMethod ?? ""))) fail();
  return { record, state, creation: creation(task, record) };
}

/** Limit automatic hard stop after dispatch to server-owned review runs. Native
 * credentials and MR writes have independent writeback and reporting contracts. */
export function canStopAxFailedAutoReview(task: Task, record: ControlledRuntimeRecord | undefined): boolean {
  return task.status === "FAILED" && task.agent === "codex" && !!task.mergeRequest && !task.issue
    && (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "MR_UPDATED_REVIEW" || task.trigger === "SLASH_REVIEW")
    && providerResolvedFromTask(task)?.gateway === "codex-native-oauth"
    && record?.phase === "running" && !record.bootstrapFailure && !record.shutdown
    && record.initialize?.state === "ACKNOWLEDGED" && record.threadStart?.state === "ACKNOWLEDGED"
    && !!record.frozen && !!record.isolationRoles;
}

export function canStopAxRunningAutoReview(task: Task, record: ControlledRuntimeRecord | undefined): boolean {
  return task.status === "RUNNING" && canStopAxFailedAutoReview({ ...task, status: "FAILED" }, record);
}

function failedAutoReview(task: Task, row: TaskControlledRetentionRow | undefined, running = false): ReturnType<typeof assertAxCancelledPristineBootstrap> {
  const checkpoint = task.runnerExecution;
  const record = (checkpoint as typeof checkpoint & { controlledRuntime?: ControlledRuntimeRecord })?.controlledRuntime;
  if (!record || !(running ? canStopAxRunningAutoReview(task, record) : canStopAxFailedAutoReview(task, record)) || !checkpoint || checkpoint.backend !== "ax" || checkpoint.phase !== "running"
    || checkpoint.processId !== record.processId || checkpoint.exitCode !== undefined || !Number.isSafeInteger(record.ownerPid) || record.ownerPid! < 2
    || !equal(checkpoint.execution, record.plan.execution) || !row || row.taskId !== task.id || !object(row.stateJson) || !object(task.payload)
    || ["axNativeResult", "runnerControlledStop", "runnerControlledFailureStop", "runnerControlledBootstrapFailureStop", "runnerControlledRetirement"]
      .some(key => Object.prototype.hasOwnProperty.call(task.payload, key))) fail();
  assertRunnerExecutionCheckpoint(checkpoint, { ...checkpoint, revision: checkpoint.revision + 1 });
  assertControlledRuntimeTransition(record, record);
  const state = row.stateJson as unknown as TaskControlState;
  const initial = state.initial, turn = state.activeTurn;
  const native = record.frozen!.native;
  if (state.version !== 1 || state.taskId !== task.id || state.mode !== "AUTO" || state.epoch !== 0 || state.controller || state.pendingOpId
    || !Array.isArray(state.operations) || state.operations.length !== 0 || state.completion || state.failure || state.runtime
    || row.revision !== state.revision || row.epoch !== state.epoch || row.mode !== state.mode || row.bindingHash !== state.bindingHash
    || state.bindingHash !== taskControlHash(state.launch) || state.launch.backend !== "ax" || state.launch.writeScope
    || !equal(record.plan.launch, state.launch) || native.processId !== record.processId
    || initial?.phase !== "ACKNOWLEDGED" || !equal(initial.native, native) || !equal(state.native, native)
    || initial.freshThreadReceiptHash !== record.frozen!.threadStartReceiptHash
    || turn?.kind !== "AUTO" || turn.status !== "running" || turn.epoch !== state.epoch || turn.endReceiptHash || turn.quiescence
    || turn.id !== initial.turnId || !digest(initial.receiptHash) || turn.startReceiptHash !== initial.receiptHash
    || state.nativeLaunchReceipt?.initialTurnId !== turn.id || state.nativeLaunchReceipt.receiptHash !== initial.receiptHash) fail();
  assertTaskControlTaskSnapshot(task, state, record.plan.execution);
  const provider = providerResolvedFromTask(task);
  if (provider?.actual !== "custom" || provider.credentialId !== state.launch.credentialId) fail();
  return { record, state, creation: creation(task, record) };
}

function stopFacts(task: Task, row: TaskControlledRetentionRow | undefined, running = false) {
  return stopReason(task, running) === "backend_stopped_before_initial_dispatch"
    ? assertAxCancelledPristineBootstrap(task, row) : failedAutoReview(task, row, running);
}

/** Marker validation also applies after retirement clears the routing checkpoint. */
export function assertAxControlledBackendStop(task: Task, row: TaskControlledRetentionRow | undefined,
  acknowledged = true): AxControlledBackendStop {
  if (!object(task.payload)) fail();
  const marker = task.payload[AX_CONTROLLED_BACKEND_STOP_FIELD] as AxControlledBackendStop;
  if (!object(marker) || marker.version !== 1 || marker.taskId !== task.id
    || !["DISPATCHING", "UNKNOWN", "ACKNOWLEDGED"].includes(marker.state) || !marker.checkpoint || !marker.record
    || !equal(Object.keys(marker).sort(), ["version", "taskId", "reason", "state", "ref", "identity", "checkpoint", "checkpointHash", "record", "bindingHash",
      "controlStateHash", "controlRevision", "backendReceiptHash", "credential", "reservations", "hash", ...(marker.operatorPool ? ["operatorPool"] : []),
      ...(marker.state === "ACKNOWLEDGED" ? ["receipt", "authRefresh"] : [])].sort())) fail();
  const running = marker.reason === "backend_stopped_during_auto_review";
  if (marker.reason !== stopReason(task, running) || (running && (!marker.operatorPool ||
    (marker.state === "ACKNOWLEDGED" ? task.status !== "CANCELLED" : task.status !== "RUNNING" ||
      task.runOwner !== `${AX_WORKER_STOP_OWNER_PREFIX}${marker.identity?.operationId}`)))) fail();
  if (marker.operatorPool && ((!running && task.status !== "FAILED") || !marker.operatorPool.name || !marker.operatorPool.namespace ||
    !isAxTaskIncarnation(marker.operatorPool.incarnation))) fail();
  const { hash, ...body } = marker;
  if (!digest(hash) || !equal(marker, seal(body)) || marker.checkpointHash !== taskControlHash(marker.checkpoint)) fail();
  const originalPayload = { ...task.payload };
  // The retirement attestation is independently checked by its caller. It
  // does not change the frozen cancellation/bootstrap facts in this marker.
  delete originalPayload.runnerControlledRetirement;
  const original = { ...task, ...(running ? { status: "RUNNING" as const } : {}), payload: originalPayload, runnerExecution: marker.checkpoint };
  const facts = stopFacts(original, row, running);
  if (task.runnerExecution && !equal(task.runnerExecution, marker.checkpoint) || !equal(marker.record, facts.record)
    || !equal(marker.ref, facts.state.launch.route) || marker.bindingHash !== facts.state.bindingHash
    || marker.controlStateHash !== taskControlHash(facts.state) || marker.controlRevision !== facts.state.revision
    || marker.backendReceiptHash !== facts.creation.receiptHash || marker.identity.actorUid !== facts.creation.actorUid
    || marker.identity.actorTemplateUid !== facts.creation.actorTemplateUid) fail();
  assertIdentity(marker.identity);
  const credential = marker.credential;
  const provider = providerResolvedFromTask(task)!;
  if (!credential || typeof credential !== "object" || credential.id !== facts.state.launch.credentialId) fail();
  if (provider.gateway === "codex-native-oauth") {
    if (!equal(credential, { id: credential.id, gateway: provider.gateway })) fail();
  } else {
    if ("gateway" in credential || !equal(Object.keys(credential).sort(), ["id", "ownerGitlabUserId", "agent", "method", "storageDir", "fingerprint", "sourceFingerprint"].sort())
      || credential.agent !== "codex" || credential.method !== (provider.nativeMethod === "apiKey" ? "apikey" : provider.nativeMethod)
      || !Number.isSafeInteger(credential.ownerGitlabUserId) || credential.ownerGitlabUserId <= 0 || !digest(credential.sourceFingerprint)
      || !(credential.fingerprint === null || digest(credential.fingerprint)) || !(credential.storageDir === null || typeof credential.storageDir === "string")) fail();
  }
  const keys = [controlledAxExecutionKey(task.id, credential.id, provider.gateway), axMergeRequestWriterKey(task.project.id, task.mergeRequest!.iid)].sort();
  if (!Array.isArray(marker.reservations) || marker.reservations.length !== 2 || !equal(marker.reservations.map(value => value.key).sort(), keys)
    || marker.reservations.some(value => !object(value) || !equal(Object.keys(value).sort(), ["key", "token", "taskId", "attemptId", "executionHash"].sort())
      || !uuid(value.token) || value.taskId !== task.id || value.attemptId !== marker.checkpoint.execution.executionId
      || value.executionHash !== taskControlHash(marker.checkpoint.execution))) fail();
  if (marker.state === "ACKNOWLEDGED") {
    if (marker.authRefresh !== ("gateway" in credential ? "server_owned" : "discarded_without_writeback") || !marker.receipt) fail();
    assertReceipt(marker.receipt, marker.identity);
  } else if (acknowledged || marker.receipt !== undefined || marker.authRefresh !== undefined) fail();
  return marker;
}

type StopInput = { db: PrismaClient; config: AppConfig; taskId: string; runOwner: string; adapter: AxControlledBackendStopAdapter; operator?: ControlledOperatorStop };

export function matchesControlledOperatorStop(marker: AxControlledBackendStop, operator: ControlledOperatorStop): boolean {
  return equal(marker.operatorPool, operator.pool) && marker.checkpoint.execution.executionId === operator.executionId &&
    marker.identity.operationId === operator.operationId &&
    (marker.reason === "backend_stopped_during_auto_review") === Boolean(operator.running) &&
    Object.entries(operator.assignment).every(([field, value]) => marker.identity[field as keyof AxBackendStopIdentity] === value);
}
/** A committed intent is a one-shot dispatch permit. Existing/unknown intents
 * only read the remote durable receipt. Unknown ACKs never release or re-send. */
export async function stopAxTerminalControlledBackend(input: StopInput): Promise<string | undefined> {
  const candidateRow = await input.db.task.findUnique({ where: { id: input.taskId } });
  if (!candidateRow) fail();
  const candidate = taskFromRow(candidateRow);
  if (input.operator && (candidate.status !== (input.operator.running ? "RUNNING" : "FAILED") || candidate.runnerExecution?.execution.executionId !== input.operator.executionId)) fail();
  const saved = object(candidate.payload) && Object.prototype.hasOwnProperty.call(candidate.payload, AX_CONTROLLED_BACKEND_STOP_FIELD);
  let hosting: Omit<AxBackendStopIdentity, "operationId"> | undefined;
  if (!saved) {
    if (input.operator?.resumeOnly) fail();
    const controls = await input.db.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${input.taskId}`);
    const facts = stopFacts(candidate, controls[0], input.operator?.running);
    hosting = await input.adapter.inspect(facts.record.plan.execution.task, { actorUid: facts.creation.actorUid, actorTemplateUid: facts.creation.actorTemplateUid });
    assertIdentity({ ...hosting, operationId: randomUUID() });
    if (hosting.actorUid !== facts.creation.actorUid || hosting.actorTemplateUid !== facts.creation.actorTemplateUid) fail();
  }
  const dispatch = await input.db.$transaction(async tx => {
    const snapshot = await locked(tx, input, Boolean(input.operator?.running && !saved));
    if (Object.prototype.hasOwnProperty.call(snapshot.task.payload as object, AX_CONTROLLED_BACKEND_STOP_FIELD)) {
      const marker = assertAxControlledBackendStop(snapshot.task, snapshot.control, false);
      if (input.operator && !matchesControlledOperatorStop(marker, input.operator)) fail();
      return { fresh: false, marker };
    }
    if (!hosting || input.operator?.resumeOnly) fail();
    const facts = stopFacts(snapshot.task, snapshot.control, input.operator?.running);
    if (hosting.actorUid !== facts.creation.actorUid || hosting.actorTemplateUid !== facts.creation.actorTemplateUid) fail();
    const credential = await credentialSnapshot(tx, snapshot.task, input.config);
    const reservations = await reservationSnapshot(tx, snapshot.task, credential.id);
    const marker = seal({ version: 1, taskId: input.taskId, reason: stopReason(snapshot.task, input.operator?.running), state: "DISPATCHING",
      ref: { ...facts.record.plan.execution.task }, identity: { ...hosting, operationId: input.operator?.operationId ?? randomUUID() },
      checkpoint: structuredClone(snapshot.task.runnerExecution!), checkpointHash: taskControlHash(snapshot.task.runnerExecution), record: structuredClone(facts.record),
      bindingHash: facts.state.bindingHash, controlStateHash: taskControlHash(facts.state), controlRevision: facts.state.revision,
      backendReceiptHash: facts.creation.receiptHash, credential, reservations, ...(input.operator ? { operatorPool: input.operator.pool } : {}) });
    if (input.operator && !matchesControlledOperatorStop(marker, input.operator)) fail();
    const hold = input.operator?.running ? { runOwner: input.runOwner, runClaimUntil: null } : {};
    assertAxControlledBackendStop({ ...snapshot.task, ...(input.operator?.running ? { runOwner: input.runOwner } : {}), payload: { ...snapshot.task.payload as object, [AX_CONTROLLED_BACKEND_STOP_FIELD]: marker } }, snapshot.control, false);
    await tx.task.update({ where: { id: input.taskId }, data: { ...hold, payloadJson: { ...snapshot.task.payload as object, [AX_CONTROLLED_BACKEND_STOP_FIELD]: marker } as unknown as Prisma.InputJsonValue } });
    return { fresh: true, marker };
  }, input.operator?.running ? { isolationLevel: "Serializable" } : undefined);
  let receipt: AxBackendStopReceipt | undefined;
  let sent = false;
  try {
    // Validate again before a fresh RPC. A lease/control/source mutation must
    // not turn a saved intent into a new destructive dispatch authorization.
    if (dispatch.fresh) await input.operator?.verifyIncarnation(dispatch.marker.ref);
    await input.db.$transaction(async tx => { await unchanged(tx, input, dispatch.marker); });
    sent = true;
    receipt = dispatch.fresh ? await input.adapter.terminate(dispatch.marker.ref, dispatch.marker.identity)
      : await input.adapter.readReceipt(dispatch.marker.ref, dispatch.marker.identity);
    if (!receipt) fail();
    assertReceipt(receipt, dispatch.marker.identity);
  } catch (error) {
    if (dispatch.fresh && !sent) {
      // The re-check failed before terminate was called, so nothing reached
      // the backend. Withdraw exactly this unsent intent; otherwise every later
      // owner would only read a receipt that can never exist and the writer and
      // credential reservations would stay held. A crash between the intent
      // commit and this point still leaves DISPATCHING (at most once).
      await input.db.$transaction(async tx => { await withdrawUnsentIntent(tx, input.taskId, dispatch.marker); }).catch(() => undefined);
      throw error;
    }
    // Only a call that actually invoked terminate may mark the outcome UNKNOWN.
    // A later owner that merely read no receipt for a saved intent leaves it as
    // it was, so the owner that committed an unsent intent can still withdraw it.
    if (!dispatch.fresh) throw error;
    // Persist uncertainty only if this exact owner/intent is still current.
    // If that acknowledgement is lost, a later owner still never retries.
    await input.db.$transaction(async tx => {
      const snapshot = await locked(tx, input), marker = assertAxControlledBackendStop(snapshot.task, snapshot.control, false);
      if (marker.hash !== dispatch.marker.hash || marker.state === "ACKNOWLEDGED") return;
      const { hash: _hash, ...body } = marker;
      const unknown = seal({ ...body, state: "UNKNOWN" });
      await tx.task.update({ where: { id: input.taskId }, data: { payloadJson: { ...snapshot.task.payload as object, [AX_CONTROLLED_BACKEND_STOP_FIELD]: unknown } as unknown as Prisma.InputJsonValue } });
    }).catch(() => undefined);
    throw error;
  }
  return input.db.$transaction(async tx => {
    const snapshot = await unchanged(tx, input, dispatch.marker);
    const { hash: _hash, ...body } = dispatch.marker;
    const authRefresh = "gateway" in body.credential ? "server_owned" : "discarded_without_writeback";
    const acknowledged = seal({ ...body, state: "ACKNOWLEDGED", receipt, authRefresh });
    const status = input.operator?.running ? "CANCELLED" : snapshot.task.status;
    assertAxControlledBackendStop({ ...snapshot.task, status, payload: { ...snapshot.task.payload as object, [AX_CONTROLLED_BACKEND_STOP_FIELD]: acknowledged } }, snapshot.control);
    if (!("gateway" in body.credential)) {
      const changed = await tx.agentCredential.updateMany({ where: { id: body.credential.id, ownerGitlabUserId: body.credential.ownerGitlabUserId,
        agent: body.credential.agent, method: body.credential.method, storageDir: body.credential.storageDir, fingerprint: body.credential.fingerprint, disabledReason: null },
        data: { disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC, verifiedOk: null, verifiedAt: null, verificationCode: null } });
      if (changed.count !== 1) fail();
    }
    for (const row of body.reservations) {
      const deleted = await tx.axCredentialReservation.deleteMany({ where: { key: row.key, backend: "ax", token: row.token, taskId: input.taskId,
        attemptId: row.attemptId, syncOperationToken: null, syncComplete: false } });
      if (deleted.count !== 1) fail();
    }
    const cancelled = input.operator?.running ? await finishRunningOperatorStop(tx, snapshot.task) : undefined;
    await tx.task.update({ where: { id: input.taskId }, data: { ...cancelled?.patch, payloadJson: { ...snapshot.task.payload as object, [AX_CONTROLLED_BACKEND_STOP_FIELD]: acknowledged } as unknown as Prisma.InputJsonValue } });
    return cancelled?.followUpTaskId;
  }, input.operator?.running ? { isolationLevel: "Serializable" } : undefined);
}

async function finishRunningOperatorStop(tx: Prisma.TransactionClient, task: Task) {
  const now = await databaseClock(tx);
  await tx.proxyTaskToken.updateMany({ where: { taskId: task.id, sessionId: null, revokedAt: null }, data: { revokedAt: now } });
  const where = { projectId_mergeRequestIid: { projectId: task.project.id, mergeRequestIid: task.mergeRequest!.iid } };
  const lifecycle = await tx.mergeRequestLifecycle.findUnique({ where });
  let followUpTaskId: string | undefined;
  if (lifecycle?.status === "OPEN" && lifecycle.activeTaskId === task.id && lifecycle.generation === (task.generation ?? 1)) {
    const pending = lifecycle.pendingTaskId ? await tx.task.findUnique({ where: { id: lifecycle.pendingTaskId } }) : null;
    const followUp = pending?.status === "PENDING" && (pending.generation ?? 1) === lifecycle.generation ? pending : null;
    const head = followUp && (lifecycle.pendingHeadSha ?? followUp.headSha);
    const updated = await tx.mergeRequestLifecycle.updateMany({ where: { key: lifecycle.key, status: "OPEN", generation: lifecycle.generation,
      activeTaskId: task.id, pendingTaskId: lifecycle.pendingTaskId }, data: { activeTaskId: followUp?.id ?? null, activeHeadSha: head || null,
      ...(head ? { headSha: head } : {}), pendingTaskId: null, pendingHeadSha: null } });
    if (updated.count !== 1) fail();
    followUpTaskId = followUp?.id;
  }
  return { followUpTaskId, patch: { status: "CANCELLED" as const, runOwner: null, runClaimUntil: null, workerPhase: null, completedAt: now,
    errorMessage: "Cancelled by a confirmed AX Worker stop", reportStatus: "SUPPRESSED" as const } };
}

/** Only the exact DISPATCHING intent this call committed and never sent. No
 * lease is required: an intent that was never sent authorizes nothing, and a
 * concurrent owner holding the saved intent only ever reads a receipt. */
async function withdrawUnsentIntent(tx: Prisma.TransactionClient, taskId: string, unsent: AxControlledBackendStop): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`);
  const row = await tx.task.findUnique({ where: { id: taskId } });
  const payload = row?.payloadJson;
  if (!object(payload)) return;
  const saved = payload[AX_CONTROLLED_BACKEND_STOP_FIELD];
  if (!object(saved) || saved.state !== "DISPATCHING" || saved.hash !== unsent.hash) return;
  const { [AX_CONTROLLED_BACKEND_STOP_FIELD]: _withdrawn, ...rest } = payload;
  const hold = unsent.reason === "backend_stopped_during_auto_review" && row?.runOwner === `${AX_WORKER_STOP_OWNER_PREFIX}${unsent.identity.operationId}`
    ? { runOwner: null, runClaimUntil: null } : {};
  await tx.task.update({ where: { id: taskId }, data: { ...hold, payloadJson: rest as unknown as Prisma.InputJsonValue } });
}

async function locked(tx: Prisma.TransactionClient, input: StopInput, claimRunning = false) {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${input.taskId} FOR UPDATE`);
  const row = await tx.task.findUnique({ where: { id: input.taskId } });
  const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${input.taskId} FOR UPDATE`);
  if (!row) fail();
  if (input.operator?.running) {
    if (row.status !== "RUNNING" || !isAxWorkerStopOwner(input.runOwner) ||
      (claimRunning ? isAxWorkerStopOwner(row.runOwner) : row.runOwner !== input.runOwner)) fail();
  } else if ((row.status !== "CANCELLED" && row.status !== "FAILED") || row.runOwner !== input.runOwner || !input.runOwner.startsWith("ax-cleanup-")
    || !(row.runClaimUntil && row.runClaimUntil > await databaseClock(tx))) fail();
  const task = taskFromRow(row);
  if (await tx.agentSession.count({ where: { taskId: input.taskId } })
    || await tx.axSessionRuntime.count({ where: { session: { taskId: input.taskId } } })
    || (task.status === "CANCELLED" && await tx.tokenUsageEvent.count({ where: { taskId: input.taskId } }))) fail();
  return { task, control: controls[0] };
}
async function credentialSnapshot(tx: Prisma.TransactionClient, task: Task, config: AppConfig): Promise<CredentialIdentity> {
  const provider = providerResolvedFromTask(task)!;
  const id = provider.credentialId;
  if (!id) fail();
  if (provider.gateway === "codex-native-oauth") return { id, gateway: provider.gateway };
  // Same locking order as manual native writes: Task/reservations first, then
  // the credential row. The source is read under its original reservation.
  await tx.$queryRaw(Prisma.sql`SELECT "key" FROM "AxCredentialReservation" WHERE "taskId" = ${task.id} AND backend = 'ax' ORDER BY "key" FOR UPDATE`);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "AgentCredential" WHERE id = ${id} FOR UPDATE`);
  const row = await tx.agentCredential.findUnique({ where: { id } });
  const method = provider.nativeMethod === "apiKey" ? "apikey" : provider.nativeMethod;
  if (!row || row.agent !== "codex" || row.method !== method || !["oauth", "apikey"].includes(row.method) || row.disabledReason !== null) fail();
  const bytes = await readAxPrivateSourceFile(credentialServerDir(config, row.storageDir ?? row.id), "auth.json");
  if (!bytes?.length) fail();
  const sourceFingerprint = credentialFingerprintForFiles("codex", new Map([["auth.json", bytes]]));
  return { id: row.id, ownerGitlabUserId: row.ownerGitlabUserId, agent: "codex", method: row.method as "oauth" | "apikey",
    storageDir: row.storageDir, fingerprint: row.fingerprint, sourceFingerprint };
}
async function reservationSnapshot(tx: Prisma.TransactionClient, task: Task, credentialId: string): Promise<ReservationIdentity[]> {
  const rows = await tx.axCredentialReservation.findMany({ where: { taskId: task.id, backend: "ax" }, orderBy: { key: "asc" } });
  const execution = task.runnerExecution!.execution;
  const keys = [controlledAxExecutionKey(task.id, credentialId, providerResolvedFromTask(task)?.gateway), axMergeRequestWriterKey(task.project.id, task.mergeRequest!.iid)].sort();
  if (rows.length !== 2 || !equal(rows.map(row => row.key), keys) || rows.some(row => row.attemptId !== execution.executionId
    || !row.executionJson || !equal(row.executionJson, execution) || row.syncOperationToken !== null || row.syncComplete)) fail();
  return rows.map(row => ({ key: row.key, token: row.token, taskId: task.id, attemptId: row.attemptId, executionHash: taskControlHash(row.executionJson) }));
}
async function unchanged(tx: Prisma.TransactionClient, input: StopInput, expected: AxControlledBackendStop) {
  const snapshot = await locked(tx, input);
  const actual = assertAxControlledBackendStop(snapshot.task, snapshot.control, false);
  if (actual.hash !== expected.hash || !equal(await credentialSnapshot(tx, snapshot.task, input.config), expected.credential)
    || !equal(await reservationSnapshot(tx, snapshot.task, expected.credential.id), expected.reservations)) fail();
  return snapshot;
}
