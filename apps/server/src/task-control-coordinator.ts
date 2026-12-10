import type { CodexBridgeObservation, CodexBridgeStatus, CodexControlledBridgeClient } from "../../../packages/runner/src/codex-controlled-bridge.ts";
import { isBootstrapNotification, reduceTaskControl, taskControlHash, taskControlJournalBatchHash, TaskControlError, type PrismaTaskControlStore, type TaskControlAction, type TaskControlClaim,
  type TaskControlDispatch, type TaskControlNative, type TaskControlState } from "./task-control.ts";
import type { TaskControlUsageSample } from "./task-control.ts";

/** Private adapter for an already launched controlled task. It cannot create a
 * Session, sandbox, native process or thread, and is not a public write API. */
export interface ControlledTaskRuntime {
  executionId: string;
  requestHash: string;
  processId: string;
  client: Pick<CodexControlledBridgeClient, "status" | "observe" | "interruptTurn" | "startTurn">;
}

type CoordinatorStore = Pick<PrismaTaskControlStore, "get" | "apply" | "claimDispatch">;
function fail(code: string): never { throw new TaskControlError(code); }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function projectionNative(state: TaskControlState): TaskControlNative {
  if (state.native) return state.native;
  if (state.initial && ["DISPATCHING", "UNKNOWN"].includes(state.initial.phase)) return state.initial.native;
  return fail("controlled_initial_receipt_required");
}

export function controlledBridgeBindingHash(state: TaskControlState): string {
  const { taskId, userId, credentialId, provider, modelProvider, model, cwd, home } = state.launch;
  return taskControlHash({ taskId, userId, credentialId, provider, modelProvider, model, cwd, home });
}

/** Match the actual native birth, not just a PID or a resumed thread name. The
 * executor stores the canonical birth digest when it first binds the native. */
export function assertControlledNative(state: TaskControlState, runtime: ControlledTaskRuntime, status: CodexBridgeStatus): TaskControlNative {
  const expected = state.native;
  if (!expected || runtime.executionId !== state.launch.initialExecutionId || runtime.requestHash !== state.launch.initialRequestHash
    || runtime.processId !== expected.processId || status.runtime !== "LIVE" || !status.native || status.native.exit
    || status.native.pid !== expected.pid || status.threadId !== expected.threadId) fail("controlled_runtime_changed");
  const birth = status.native.birth;
  if (!birth || birth.pid !== expected.pid || !["linux", "darwin"].includes(birth.platform)
    || (birth.platform === "linux" && (!/^[1-9][0-9]*$/.test(birth.startTicks ?? "") || !/^[a-f0-9-]{36}$/.test(birth.bootId ?? "")))
    || (birth.platform === "darwin" && (typeof birth.ps !== "string" || !birth.ps.length))
    || taskControlHash(birth) !== expected.birthTime) fail("controlled_native_birth_changed");
  return expected;
}

/** The census reducer receives this projection, never a caller-supplied
 * turn/completed boolean. It is valid only at the fully ingested byte cursor. */
export function controlledQuiescenceProjection(state: TaskControlState, runtime: ControlledTaskRuntime, status: CodexBridgeStatus) {
  const native = assertControlledNative(state, runtime, status), turn = state.activeTurn, observed = status.turnObservation;
  if (!turn || turn.status === "running" || !turn.endReceiptHash || !observed || observed.turnId !== turn.id || !observed.turnEnded
    || observed.turnEndReceiptHash !== turn.endReceiptHash || status.activeTurnId || !state.journal
    || status.journalOffset !== state.journal.offset) fail("controlled_quiescence_projection_required");
  return { nativeHash: taskControlHash(native), threadId: native.threadId, turnId: turn.id, epoch: turn.epoch,
    turnEndReceiptHash: turn.endReceiptHash, journalCursor: state.journal.offset, turnEnded: true, turnStatus: turn.status,
    bridgeHealthy: true, activeToolItems: [...observed.activeToolItems],
    unknownNativeRequests: observed.unknownNativeRequests + (observed.unsupportedChildThreads ? 1 : 0) + (observed.activeChildThreads ?? 0), subsequentTurnStarted: false };
}

/** A transport result is only an intent acknowledgement. Native ACKs come from
 * the bound, fsynced journal; an unknown send is never retried here. */
export async function dispatchControlledOperation(store: CoordinatorStore, claim: TaskControlClaim, runtime: ControlledTaskRuntime): Promise<TaskControlState | undefined> {
  const before = await store.get(claim.taskId);
  if (!before) return undefined;
  const operation = before.operations.find(value => value.opId === before.pendingOpId);
  if (!operation || operation.phase !== "QUEUED") return before;
  const status = await runtime.client.status();
  assertControlledNative(before, runtime, status);
  if (operation.dispatch === "turn_start") {
    // A native event may arrive after the DB census receipt. Do not claim an
    // operation from stale quiet evidence; the loop must first observe it.
    let projection: ReturnType<typeof controlledQuiescenceProjection>;
    try { projection = controlledQuiescenceProjection(before, runtime, status); }
    catch (error) {
      if (error instanceof TaskControlError && error.code === "controlled_quiescence_projection_required") return before;
      throw error;
    }
    if (projection.activeToolItems.length || projection.unknownNativeRequests) return before;
  }
  const command = await store.claimDispatch({ ...claim, opId: operation.opId });
  if (command.bridgeBodyHash !== controlledDispatchBodyHash(before, command)) fail("controlled_dispatch_binding_changed");
  // Only a confirmed DB dispatch claim reaches the transport. In particular a
  // read, reconnect, empty input, DISPATCHING or UNKNOWN state cannot get here.
  try {
    const response = command.kind === "interrupt"
      ? await runtime.client.interruptTurn(command.bridgeOpId, command.turnId)
      : await runtime.client.startTurn(command.bridgeOpId, command.text, command.quietFence);
    if (response.opId !== command.bridgeOpId || response.bodyHash !== controlledDispatchBodyHash(before, command)
      || !["DISPATCHING", "ACKNOWLEDGED"].includes(response.state)) fail("controlled_dispatch_unknown");
  } catch {
    return store.apply({ ...claim, action: { kind: "unknown", opId: command.opId } });
  }
  return store.get(claim.taskId);
}

/** Start the original AUTO input independently of CLI activity. A durable
 * initial intent can be claimed once; recovery only observes its original ACK. */
export async function dispatchInitialControlledTurn(store: Pick<PrismaTaskControlStore, "get" | "claimInitialTurn" | "markInitialTurnUnknown">,
  claim: TaskControlClaim, runtime: ControlledTaskRuntime): Promise<TaskControlState | undefined> {
  const before = await store.get(claim.taskId), initial = before?.initial;
  if (!before || !initial || initial.phase !== "PLANNED") return before;
  assertControlledNative({ ...before, native: initial.native }, runtime, await runtime.client.status());
  const command = await store.claimInitialTurn(claim);
  const bodyHash = taskControlHash({version:1,bindingHash:controlledBridgeBindingHash(before),kind:"turn-start",opId:command.bridgeOpId,input:command.text});
  if (command.bridgeOpId !== initial.opId || command.bridgeBodyHash !== initial.bodyHash || command.bridgeBodyHash !== bodyHash
    || taskControlHash(command.native) !== taskControlHash(initial.native)) fail("controlled_initial_dispatch_changed");
  try {
    const response = await runtime.client.startTurn(command.bridgeOpId, command.text);
    if (response.opId !== command.bridgeOpId || response.bodyHash !== bodyHash || !["DISPATCHING", "ACKNOWLEDGED"].includes(response.state)) fail("controlled_dispatch_unknown");
  } catch {
    const current = await store.get(claim.taskId);
    if (current?.initial?.phase === "ACKNOWLEDGED") return current;
    return store.markInitialTurnUnknown(claim);
  }
  return store.get(claim.taskId);
}

export function controlledDispatchBodyHash(state: TaskControlState, command: TaskControlDispatch): string {
  const base = { version: 1, bindingHash: controlledBridgeBindingHash(state), opId: command.bridgeOpId };
  return taskControlHash(command.kind === "interrupt"
    ? { ...base, kind: "turn-interrupt", turnId: command.turnId }
    : { ...base, kind: "turn-start", input: command.text, quietFence: command.quietFence });
}

/** Catch up a single bounded journal page. The DB advances the cursor in the
 * same transaction as receipts and transcript rows, so reconnect/recovery can
 * replay a read without duplicating output or sending a native command. */
export async function observeControlledTask(store: Pick<PrismaTaskControlStore, "get" | "ingestBridgeBatch">,
  claim: TaskControlClaim, runtime: ControlledTaskRuntime, redact: (text: string) => string): Promise<TaskControlState | undefined> {
  const before = await store.get(claim.taskId);
  if (!before) return undefined;
  const expected = projectionNative(before);
  assertControlledNative({ ...before, native: expected }, runtime, await runtime.client.status());
  const after = { offset: before.journal?.offset ?? "0", sequence: before.journal?.lastSequence ?? 0 };
  const observation = await runtime.client.observe(after.offset, 100);
  if (observation.records.length === 0 && observation.nextOffset === after.offset) return before;
  // A request may have been queued/claimed while the read was in flight. Use
  // its durable stage hashes when validating the actual native receipt.
  const current = await store.get(claim.taskId);
  if (!current || current.bindingHash !== before.bindingHash || taskControlHash(projectionNative(current)) !== taskControlHash(expected)) fail("controlled_runtime_changed");
  const projection = projectControlledJournal(current, observation, after, redact);
  return store.ingestBridgeBatch({ ...claim, batch: { ...projection, batchHash: taskControlJournalBatchHash(projection) } });
}

export async function advanceControlledHandoff(store: Pick<PrismaTaskControlStore, "get" | "apply">, claim: TaskControlClaim): Promise<TaskControlState | undefined> {
  const state = await store.get(claim.taskId), operation = state?.operations.find(value => value.opId === state.pendingOpId);
  if (!state || !operation || operation.dispatch !== "interrupt" || operation.phase !== "ACKNOWLEDGED" || !state.activeTurn?.quiescence) return state;
  return store.apply({ ...claim, action: { kind: "advance_handoff", opId: operation.opId } });
}

/** This is a marker for the existing Worker postflight/report path, never a
 * direct Task finalization or a report of a HUMAN/interrupted turn. */
export async function claimControlledCompletion(store: Pick<PrismaTaskControlStore, "get" | "apply">, claim: TaskControlClaim,
  runtime?: ControlledTaskRuntime): Promise<TaskControlState | undefined> {
  const state = await store.get(claim.taskId), turn = state?.activeTurn;
  if (!state || state.completion || state.failure || state.mode !== "AUTO" || state.pendingOpId || turn?.kind !== "AUTO" || !["completed", "failed"].includes(turn.status)) return state;
  let evidence: { quiescenceHash: string } | { terminalStopCursor: string };
  if (turn.quiescence) {
    if (turn.quiescence.journalCursor !== state.journal?.offset) fail("controlled_final_logs_required");
    evidence = { quiescenceHash: taskControlHash(turn.quiescence) };
  } else {
    if (!runtime || state.launch.backend !== "ax" || !state.journal) return state;
    const live = await runtime.client.status(), observed = live.turnObservation;
    assertControlledNative(state, runtime, live);
    if (!observed?.terminalStopReady || !observed.turnEnded || live.activeTurnId || live.journalOffset !== state.journal.offset
      || observed.turnId !== turn.id || observed.turnEndReceiptHash !== turn.endReceiptHash || observed.activeToolItems.length
      || observed.unknownNativeRequests || observed.unsupportedChildThreads) return state;
    evidence = { terminalStopCursor: state.journal.offset };
  }
  const provenance = state.journal?.turnLogs.find(value => value.turnId === turn.id && value.epoch === turn.epoch);
  if (!provenance?.count) fail("controlled_final_logs_required");
  return store.apply({ ...claim, action: { kind: "claim_completion", turnId: turn.id, epoch: turn.epoch,
    endReceiptHash: turn.endReceiptHash!, ...evidence, logCursor: provenance.lastCursor } });
}

export interface ControlledJournalProjection {
  afterOffset: string;
  nextOffset: string;
  afterSequence: number;
  nextSequence: number;
  actions: TaskControlAction[];
  logs: Array<{ turnId: string; epoch: number; stream: "stdout"; message: string }>;
  usage?: TaskControlUsageSample[];
}

/** Reduce only known native receipts and complete transcript frames. Raw
 * journals, operation input, auth/config and unrecognised RPCs stay private. */
export function projectControlledJournal(state: TaskControlState, observation: CodexBridgeObservation,
  after: { offset: string; sequence: number }, redact: (text: string) => string): ControlledJournalProjection {
  const bindingHash = controlledBridgeBindingHash(state);
  const expected = projectionNative(state);
  if (!/^(0|[1-9][0-9]*)$/.test(after.offset) || !/^(0|[1-9][0-9]*)$/.test(observation.nextOffset)
    || BigInt(observation.nextOffset) < BigInt(after.offset) || !Number.isSafeInteger(after.sequence) || after.sequence < 0
    || observation.records.length > 100 || Buffer.byteLength(JSON.stringify(observation)) > 1024 * 1024) fail("controlled_journal_invalid");
  let current = state, sequence = after.sequence;
  const actions: TaskControlAction[] = [], logs: ControlledJournalProjection["logs"] = [], usage: TaskControlUsageSample[] = [];
  const apply = (action: TaskControlAction) => { current = reduceTaskControl(current, action); actions.push(action); };
  const appendFrame = (value: Record<string, unknown>) => {
    if (!current.activeTurn) fail("controlled_item_turn_changed");
    const frame = redact(JSON.stringify(value) + "\n");
    // The redactor may replace strings, never split/add protocol frames.
    if (!frame.endsWith("\n") || frame.slice(0, -1).includes("\n")) fail("controlled_log_frame_invalid");
    try { JSON.parse(frame); } catch { fail("controlled_log_frame_invalid"); }
    logs.push({ turnId: current.activeTurn.id, epoch: current.activeTurn.epoch, stream: "stdout", message: frame });
  };
  for (const record of observation.records) {
    if (record.version !== 1 || record.bindingHash !== bindingHash || record.sequence !== ++sequence) fail("controlled_journal_gap");
    if (record.kind === "operation-receipt") {
      const initial = current.initial;
      if (initial && record.opId === initial.opId) {
        if (record.state !== "ACKNOWLEDGED" || record.bodyHash !== initial.bodyHash || record.threadId !== expected.threadId
          || typeof record.turnId !== "string" || !record.turnId.length) fail("controlled_initial_receipt_changed");
        const unbound = !current.native;
        apply({ kind:"initial_turn_ack", native:expected, bridgeOpId:initial.opId, bridgeBodyHash:initial.bodyHash,
          turnId:record.turnId, receiptHash:taskControlHash(record) });
        // Bootstrap identity may precede this ACK in another journal page.
        // Publish it once, with the first AUTO turn's durable provenance.
        if (unbound) appendFrame({type:"thread.started",thread_id:expected.threadId,model:current.launch.model});
        continue;
      }
      const operation = current.operations.find(value => value.bridgeInterruptOpId === record.opId || value.bridgeTurnStartOpId === record.opId);
      // Initialization/thread bootstrap are already frozen by the launch path.
      if (!operation) continue;
      if (record.state === "UNKNOWN" && record.nativeDispatch === "not-sent" && record.code === "quiet_fence_changed"
        && operation.dispatch === "turn_start" && operation.bridgeTurnStartQuietFence && typeof record.bodyHash === "string"
        && record.opId === operation.bridgeTurnStartOpId && record.bodyHash === operation.bridgeTurnStartBodyHash
        && record.threadId === current.native!.threadId) {
        apply({ kind: "unknown", opId: operation.opId });
        continue;
      }
      if (record.state !== "ACKNOWLEDGED" || record.threadId !== current.native!.threadId) fail("controlled_native_receipt_unknown");
      const receiptHash = taskControlHash(record);
      if (record.opId === operation.bridgeInterruptOpId) {
        if (typeof record.bodyHash !== "string") fail("controlled_native_receipt_invalid");
        if (record.nativeDispatch === "not-needed") {
          if (record.turnId !== operation.expectedTurnId || typeof record.turnEndReceiptHash !== "string") fail("controlled_native_receipt_invalid");
          apply({kind:"interrupt_already_ended",opId:operation.opId,bridgeOpId:operation.bridgeInterruptOpId,
            nativeHash:taskControlHash(current.native),turnId:operation.expectedTurnId!,receiptHash,bridgeBodyHash:record.bodyHash,turnEndReceiptHash:record.turnEndReceiptHash});
        } else {
          if (record.nativeDispatch !== undefined) fail("controlled_native_receipt_invalid");
          apply({ kind: "interrupt_ack", opId: operation.opId, bridgeOpId: operation.bridgeInterruptOpId,
            nativeHash: taskControlHash(current.native), turnId: operation.expectedTurnId!, receiptHash,
            bridgeBodyHash: record.bodyHash });
        }
      } else {
        if (typeof record.turnId !== "string" || typeof record.bodyHash !== "string") fail("controlled_native_receipt_invalid");
        apply({ kind: "turn_start_ack", opId: operation.opId, bridgeOpId: operation.bridgeTurnStartOpId,
          native: current.native!, turnId: record.turnId, receiptHash, bridgeBodyHash: record.bodyHash });
      }
    } else if (record.kind === "turn-ended") {
      if (!current.native) fail("controlled_initial_receipt_required");
      if (record.threadId !== current.native!.threadId || record.turnId !== current.activeTurn?.id
        || typeof record.status !== "string" || !["completed", "interrupted", "failed"].includes(record.status)) fail("controlled_turn_receipt_changed");
      apply({ kind: "turn_end", nativeHash: taskControlHash(current.native), turnId: current.activeTurn!.id,
        epoch: current.activeTurn!.epoch, status: record.status as "completed" | "interrupted" | "failed", receiptHash: taskControlHash(record) });
    } else if (record.kind === "native-notification" && object(record.message) && record.message.method === "thread/started") {
      const params = record.message.params, thread = object(params) ? params.thread : undefined;
      if (!object(thread) || thread.id !== expected.threadId || thread.model !== current.launch.model
        || thread.modelProvider !== current.launch.modelProvider || thread.cwd !== current.launch.cwd) fail("controlled_thread_receipt_changed");
      // Only the initial bound native thread announces history identity. The
      // remaining raw native event contents never enter the public log stream.
      if (current.epoch === 0 && current.activeTurn?.kind === "AUTO") appendFrame({ type: "thread.started", thread_id: thread.id, model: current.launch.model });
    } else if (record.kind === "controlled-notification" && object(record.message)) {
      // MCP startup status can arrive after thread start, before the initial
      // turn binds the native; only those inert startup notices are skipped.
      if (!current.native && current.initial && record.message.method !== "thread/started"
        && isBootstrapNotification(record.message, current.initial.native.threadId)) continue;
      if (!current.native) fail("controlled_initial_receipt_required");
      const message = record.message, params = message.params;
      if (typeof message.method !== "string") fail("controlled_notification_invalid");
      if (!object(params) || params.threadId !== current.native!.threadId) continue;
      if (["item/started", "item/completed"].includes(message.method)) {
        if (params.turnId !== current.activeTurn?.id || !object(params.item)) fail("controlled_item_turn_changed");
        const item = projectCompletedItem(params.item);
        if (item) appendFrame({ type: message.method === "item/started" ? "item.started" : "item.completed", item });
      } else if (["item/agentMessage/delta", "item/commandExecution/outputDelta"].includes(message.method)) {
        if (params.turnId !== current.activeTurn?.id || typeof params.itemId !== "string" || !params.itemId.length
          || params.itemId.length > 256 || typeof params.delta !== "string") fail("controlled_item_turn_changed");
        // Deltas are visible while AUTO continues, but deliberately are not
        // completed transcript items. The final full item remains authoritative
        // for reporting, so partial chunks cannot duplicate/truncate a result.
        appendFrame({ type: "controlled.output.delta", kind: message.method === "item/agentMessage/delta" ? "assistant" : "command",
          item_id: params.itemId, text: params.delta });
      } else if (["turn/started", "turn/completed"].includes(message.method)) {
        if (!object(params.turn) || params.turn.id !== current.activeTurn?.id) fail("controlled_turn_receipt_changed");
        appendFrame({ type: message.method === "turn/started" ? "turn.started" : "turn.completed", turn_id: params.turn.id });
        // Surface why a turn failed (e.g. a rejected credential) in the report.
        const error = params.turn.error;
        if (message.method === "turn/completed" && object(error) && typeof error.message === "string" && error.message.length)
          appendFrame({ type: "error", error: { name: "turn_failed", data: { message: error.message.slice(0, 2000) } } });
      } else if (message.method === "thread/tokenUsage/updated") {
        if (params.turnId !== current.activeTurn?.id || !object(params.tokenUsage) || !object(params.tokenUsage.total)
          || !object(params.tokenUsage.last)) fail("controlled_usage_binding_changed");
        const totals = params.tokenUsage.total, fields = ["inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"] as const;
        const count = (field: typeof fields[number]) => {
          const value = totals[field];
          // The pinned protocol defaults this optional field to zero. Required
          // model counters remain mandatory; no total or usage is inferred.
          if (field === "cacheWriteInputTokens" && value === undefined) return 0;
          if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("controlled_usage_invalid");
          return value;
        };
        for (const field of fields) {
          count(field);
          const last = params.tokenUsage.last[field];
          if (field === "cacheWriteInputTokens" && last === undefined) continue;
          if (typeof last !== "number" || !Number.isSafeInteger(last) || last < 0) fail("controlled_usage_invalid");
        }
        // The store subtracts the durable thread baseline in the same txn as
        // the journal cursor. Native `last` is not a cumulative turn total.
        usage.push({ turnId: current.activeTurn!.id, epoch: current.activeTurn!.epoch, model: current.launch.model,
          eventId: taskControlHash(record), journalSequence: record.sequence,
          threadTotal: { inputTokens: count("inputTokens"), cachedInputTokens: count("cachedInputTokens"), cacheWriteInputTokens: count("cacheWriteInputTokens"),
            outputTokens: count("outputTokens"), reasoningOutputTokens: count("reasoningOutputTokens"), totalTokens: count("totalTokens") } });
      }
    } else if (record.kind === "native-server-request") {
      fail("unsupported_native_server_request");
    } else if (record.kind === "native-exit") {
      fail("controlled_native_exited");
    } else if (record.kind === "runtime-unknown") {
      fail(typeof record.code === "string" && (record.code === "native_turn_binding_mismatch" || record.code.startsWith("native_child_"))
        ? record.code : "controlled_runtime_unknown");
    }
  }
  if ((sequence > after.sequence) !== (BigInt(observation.nextOffset) > BigInt(after.offset))) fail("controlled_journal_invalid");
  return { afterOffset: after.offset, nextOffset: observation.nextOffset, afterSequence: after.sequence, nextSequence: sequence, actions, logs,
    ...(usage.length ? { usage } : {}) };
}

function projectCompletedItem(item: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof item.id !== "string" || !item.id.length || item.id.length > 256) fail("controlled_item_invalid");
  if (item.type === "agentMessage" && typeof item.text === "string") return { id: item.id, type: "agent_message", text: item.text };
  if (item.type === "commandExecution" && typeof item.command === "string") {
    if (item.exitCode !== null && item.exitCode !== undefined && !Number.isSafeInteger(item.exitCode)) fail("controlled_item_invalid");
    return { id: item.id, type: "command_execution", command: item.command,
      ...(typeof item.aggregatedOutput === "string" ? { aggregated_output: item.aggregatedOutput } : {}),
      ...(typeof item.exitCode === "number" ? { exit_code: item.exitCode } : {}),
      ...(typeof item.status === "string" ? { status: item.status } : {}) };
  }
  return undefined;
}
