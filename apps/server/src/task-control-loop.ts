import { reduceControlledQuiescence } from "../../../docker/codex-controlled-quiescence.mjs";
import type { CodexBridgeStatus } from "../../../packages/runner/src/codex-controlled-bridge.ts";
import { controlledQuiescenceProjection, dispatchControlledOperation, dispatchInitialControlledTurn, observeControlledTask,
  advanceControlledHandoff, claimControlledCompletion, type ControlledTaskRuntime } from "./task-control-coordinator.ts";
import { TaskControlError, taskControlHash, type PrismaTaskControlStore, type TaskControlClaim,
  type TaskControlState, type TaskControlWriterHeadProof } from "./task-control.ts";
import type { ControlledProcessReference, ControlledRuntimeRecord } from "./task-control-runtime.ts";

type LoopStore = Pick<PrismaTaskControlStore, "get" | "apply" | "claimDispatch" | "claimInitialTurn" | "markInitialTurnUnknown" | "ingestBridgeBatch">;
type FrozenRoles = {
  isolation: { kind: "exclusive-linux-pid-namespace"; pidNamespace: string; bootId: string; receiptHash: string };
  pid1: { role: "guest" | "anchor"; reference: ControlledProcessReference };
  anchor?: ControlledProcessReference;
  native: ControlledProcessReference;
  daemon: ControlledProcessReference;
  executionWrapper: NonNullable<ControlledRuntimeRecord["executionWrapper"]>;
};
const pendingCursor = (state: TaskControlState) => ({ state, quiet: false, blockedCode: "controlled_journal_pending" });
function sameEndedTurn(left: TaskControlState, right: TaskControlState): boolean {
  return left.bindingHash === right.bindingHash && taskControlHash(left.native) === taskControlHash(right.native)
    && left.activeTurn?.id === right.activeTurn?.id && left.activeTurn?.epoch === right.activeTurn?.epoch
    && left.activeTurn?.status === right.activeTurn?.status && left.activeTurn?.endReceiptHash === right.activeTurn?.endReceiptHash;
}
export interface ControlledQuietEvidence {
  before: CodexBridgeStatus;
  after: CodexBridgeStatus;
  pair: Record<string, unknown>;
  collector: ControlledProcessReference & { moduleHash: string; receiptHash: string };
  executionWrapper: NonNullable<ControlledRuntimeRecord["executionWrapper"]>;
  /** Actual identities frozen before the first model input. A later process
   * inventory cannot add roles or become an authorization baseline. */
  isolationRoles: FrozenRoles;
  /** Codex's pinned resident tool host, as found by this census only. */
  codeModeHost?: ControlledProcessReference;
}

/** Private Worker adapter: caller supplies the already-bound factory, never
 * HTTP/CLI census data. A turn/end only makes a census eligible; it cannot
 * produce a quiet receipt or permit a second writer by itself. */
export async function observeControlledQuiet(store: Pick<PrismaTaskControlStore, "get" | "apply">,
  claim: TaskControlClaim, runtime: ControlledTaskRuntime, collect: () => Promise<ControlledQuietEvidence>) {
  const before = await store.get(claim.taskId);
  if (!before || !before.native || !before.journal || !before.activeTurn || before.activeTurn.status === "running"
    || before.activeTurn.quiescence || before.completion) return { state: before, quiet: false };
  let observed: ControlledQuietEvidence;
  try { observed = await collect(); }
  catch (error) {
    // The store already recorded the turn end but the bridge has not caught up
    // (an interrupted HUMAN turn during /return). That is "not yet", not a
    // fault: retrying keeps the Worker's claim, which watchers read through.
    if ((error as { code?: unknown } | undefined)?.code === "turn_not_ready_for_census") return { state: before, quiet: false, blockedCode: "turn_not_ready_for_census" };
    throw error;
  }
  const roles = observed.isolationRoles;
  if (typeof observed.before.journalOffset !== "string" || typeof observed.after.journalOffset !== "string") {
    throw new TaskControlError("controlled_quiescence_projection_required");
  }
  // Validate every identity/end field even when native output is ahead of the
  // database. Cursor movement alone means catch up on the next bounded step.
  const first = controlledQuiescenceProjection({ ...before, journal: { ...before.journal, offset: observed.before.journalOffset } }, runtime, observed.before);
  if (before.journal.offset !== observed.before.journalOffset) return pendingCursor(before);
  const current = await store.get(claim.taskId);
  if (!current || !current.native || !current.journal || current.bindingHash !== before.bindingHash) throw new TaskControlError("controlled_quiescence_binding_changed");
  const second = controlledQuiescenceProjection({ ...current, journal: { ...current.journal, offset: observed.after.journalOffset } }, runtime, observed.after);
  if (!sameEndedTurn(before, current) || taskControlHash(observed.executionWrapper) !== taskControlHash(roles.executionWrapper)
    || !Array.isArray(observed.pair.samples) || observed.pair.samples.length !== 2) throw new TaskControlError("controlled_quiescence_binding_changed");
  if (current.journal.offset !== observed.after.journalOffset || first.journalCursor !== second.journalCursor) return pendingCursor(current);
  const request = { version: 1, isolation: roles.isolation,
    binding: { nativeHash: first.nativeHash, executionId: runtime.executionId, requestHash: runtime.requestHash,
      threadId: first.threadId, turnId: first.turnId, epoch: first.epoch, turnEndReceiptHash: first.turnEndReceiptHash, journalCursor: first.journalCursor },
    runtime: { native: { ...roles.native, control: current.native }, daemon: roles.daemon, collector: observed.collector,
      executionWrapper: roles.executionWrapper, ...(observed.codeModeHost ? { codeModeHost: observed.codeModeHost } : {}),
      ...(roles.pid1.role === "guest" ? { guest: roles.pid1.reference, ...(roles.anchor ? { anchor: roles.anchor } : {}) }
        : { anchor: roles.pid1.reference }) } };
  const reduced = reduceControlledQuiescence(request, { census: observed.pair.samples[0], state: first }, { census: observed.pair.samples[1], state: second });
  if (!reduced.toolsQuiescent || !reduced.receipt) return { state: current, quiet: false, blockedCode: reduced.code };
  // The durable reducer rechecks the turn and exact journal cursor inside its
  // live-claim transaction. Events ingested during collection invalidate it.
  try {
    const state = await store.apply({ ...claim, action: { kind: "quiescence", receipt: reduced.receipt } });
    return { state, quiet: true };
  } catch (error) {
    if (!(error instanceof TaskControlError) || error.code !== "quiescence_cursor_changed") throw error;
    const latest = await store.get(claim.taskId);
    if (!latest || !latest.native || !sameEndedTurn(current, latest)) throw error;
    return pendingCursor(latest);
  }
}

export interface ControlledTaskStepResult {
  state?: TaskControlState;
  completionReady: boolean;
  failureReady?: boolean;
  blockedCode?: string;
}

/** One bounded iteration of the original Task. The Worker schedules it while
 * holding its normal claim/reservations and streams projected logs as usual.
 * No CLI attachment/input is needed for AUTO. UNKNOWN commands are observed
 * using their original IDs; the dispatch helpers never resend them. */
export async function advanceControlledTask(store: LoopStore, claim: TaskControlClaim, runtime: ControlledTaskRuntime,
  options: { redact: (text: string) => string; collect: () => Promise<ControlledQuietEvidence>;
    proveWriterHeadChange?: (state: TaskControlState) => Promise<TaskControlWriterHeadProof> }): Promise<ControlledTaskStepResult> {
  let state = await store.get(claim.taskId);
  if (!state) return { completionReady: false };
  if (state.completion) return { state, completionReady: true };
  if (state.failure) return { state, completionReady: false, failureReady: true };
  await dispatchInitialControlledTurn(store, claim, runtime);
  state = await store.get(claim.taskId);
  if (!state) return { completionReady: false };
  if (state.native || (state.initial && ["DISPATCHING", "UNKNOWN"].includes(state.initial.phase))) {
    state = await observeControlledTask(store, claim, runtime, options.redact);
  }
  if (!state?.native || state.completion) return { state, completionReady: !!state?.completion };
  let blockedCode: string | undefined, operatorBlocked = false;
  const operatorStep = async (operation: () => Promise<unknown>) => {
    if (operatorBlocked) return;
    try { await operation(); }
    catch (error) {
      if (!(error instanceof TaskControlError) || error.code !== "merge_request_freshness_required") throw error;
      // The strict DB gate refused a new send/handoff. Preserve its original
      // intent/epoch, but do not discard receipts from an already sent command.
      // Store observation still checks OPEN/generation/owner/frozen writer.
      operatorBlocked = true; blockedCode = error.code;
    }
  };
  await operatorStep(() => dispatchControlledOperation(store, claim, runtime));
  state = await observeControlledTask(store, claim, runtime, options.redact);
  if (!state) return { completionReady: false };
  if (state.activeTurn?.status !== "running" && !state.activeTurn?.quiescence) {
    const result = await observeControlledQuiet(store, claim, runtime, options.collect);
    state = result.state; blockedCode ??= result.blockedCode;
  }
  await operatorStep(() => advanceControlledHandoff(store, claim));
  await operatorStep(() => dispatchControlledOperation(store, claim, runtime));
  await observeControlledTask(store, claim, runtime, options.redact);
  state = await store.get(claim.taskId);
  const pendingId = state?.pendingOpId, pending = state?.operations.find(operation => operation.opId === pendingId);
  if (operatorBlocked && options.proveWriterHeadChange && state?.launch.writeScope && state.mode === "REQUESTING"
    && state.activeTurn?.kind === "AUTO" && state.activeTurn.id === state.initial?.turnId && state.activeTurn.status !== "running"
    && state.activeTurn.quiescence && pending?.kind === "takeover"
    && (pending.dispatch === "interrupt" ? ["QUEUED", "ACKNOWLEDGED"].includes(pending.phase) : pending.phase === "QUEUED" && !pending.expectedTurnId)) {
    const proof = await options.proveWriterHeadChange(structuredClone(state));
    state = await store.apply({ ...claim, action: { kind: "reject_fenced_takeover", opId: pending.opId, proof } });
    if (state.failure) return { state, completionReady: false, failureReady: true };
  }
  state = await claimControlledCompletion(store, claim, runtime);
  return { state, completionReady: !!state?.completion, ...(blockedCode ? { blockedCode } : {}) };
}
