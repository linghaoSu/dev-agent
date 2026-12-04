import { advanceControlledTask } from "./task-control-loop.ts";
import type { ControlledTaskRuntime } from "./task-control-coordinator.ts";
import { ControlledRuntimeError, type ControlledTaskRuntimeFactory, type ControlledRuntimeSnapshot, type PreparedControlledRuntime } from "./task-control-runtime.ts";
import { taskControlHash, type PrismaTaskControlStore, type TaskControlClaim, type TaskControlLaunch,
  type TaskControlNative, type TaskControlState, type TaskControlWriterHeadProof } from "./task-control.ts";

type WorkerStore = Pick<PrismaTaskControlStore, "get" | "apply" | "claimDispatch" | "claimInitialTurn"
  | "markInitialTurnUnknown" | "ingestBridgeBatch" | "registerInitialTurn">;
type WorkerFactory = Pick<ControlledTaskRuntimeFactory, "plan" | "launch" | "recover" | "freshThreadReceipt"
  | "coordinatorRuntime" | "collectCensusPair">;
export type CompletedControlledTask = TaskControlState & {
  native: TaskControlNative;
  completion: NonNullable<TaskControlState["completion"]>;
};

/** Backend proof contract, not a synthetic native exit. The trusted callback
 * holds the original reservations until actual stop, credential synchronization
 * and release are confirmed. An unknown acknowledgement returns pending. The
 * callback reconciles the same completion idempotently after Worker recovery. */
export interface ControlledWorkerFinalization {
  state: "confirmed";
  taskId: string;
  executionId: string;
  requestHash: string;
  nativeHash: string;
  completionHash: string;
  stopReceiptHash: string;
  syncReceiptHash: string;
  releaseReceiptHash: string;
}
export interface ControlledWorkerFinalizeInput {
  claim: TaskControlClaim;
  launch: TaskControlLaunch;
  state: CompletedControlledTask;
  snapshot?: ControlledRuntimeSnapshot;
  signal: AbortSignal;
}
export interface ControlledTaskWorkerInput {
  factory: WorkerFactory;
  controlStore: WorkerStore;
  claim: TaskControlClaim;
  /** Present only for an explicitly fresh launch. Recovery never uploads or
   * launches, even if the saved initial operation has an unknown outcome. */
  prepared?: PreparedControlledRuntime;
  prompt: string;
  assertRunnable: () => Promise<void>;
  signal: AbortSignal;
  redact: (text: string) => string;
  finalize: (input: ControlledWorkerFinalizeInput) => Promise<ControlledWorkerFinalization | { state: "pending" }>;
  proveWriterHeadChange?: (state: TaskControlState) => Promise<TaskControlWriterHeadProof>;
  finalizeFailure?: (state: TaskControlState, signal: AbortSignal) => Promise<{ state: "confirmed"; failureHash: string } | { state: "pending" }>;
}

export class ControlledWorkerHandoffFailedError extends Error {
  constructor() { super("Original AUTO turn ended during a HEAD-fenced takeover"); }
}

export class ControlledWorkerPendingError extends Error {
  constructor(readonly code: string, options?: ErrorOptions, causeCode?: string, causeDetail?: string) {
    super(`Controlled task execution pending: ${code}${causeCode ? ` (${causeCode}${causeDetail ? `: ${causeDetail}` : ""})` : ""}`, options);
    this.name = "ControlledWorkerPendingError";
  }
}
function pending(code: string): never { throw new ControlledWorkerPendingError(code); }
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

async function assertRunnable(input: ControlledTaskWorkerInput): Promise<void> {
  if (input.signal.aborted) pending("controlled_worker_aborted");
  await input.assertRunnable();
  if (input.signal.aborted) pending("controlled_worker_aborted");
}
function assertBoundState(input: ControlledTaskWorkerInput, state: TaskControlState): void {
  if (state.taskId !== input.claim.taskId || input.factory.plan.launch.taskId !== input.claim.taskId
    || taskControlHash(state.launch) !== taskControlHash(input.factory.plan.launch)) pending("controlled_worker_binding_changed");
}
function checkedRuntime(input: ControlledTaskWorkerInput, runtime: ControlledTaskRuntime): ControlledTaskRuntime {
  const checked = async <T>(operation: () => Promise<T>): Promise<T> => { await assertRunnable(input); return operation(); };
  return { ...runtime, client: {
    status: () => checked(() => runtime.client.status()),
    observe: (afterOffset, limit) => checked(() => runtime.client.observe(afterOffset, limit)),
    startTurn: (id, text, quietFence) => checked(() => runtime.client.startTurn(id, text, quietFence)),
    interruptTurn: (id, turnId) => checked(() => runtime.client.interruptTurn(id, turnId)),
  } };
}
function waitForNextStep(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new ControlledWorkerPendingError("controlled_worker_aborted"));
  return new Promise((resolve, reject) => {
    const finish = () => { signal.removeEventListener("abort", abort); resolve(); };
    const timer = setTimeout(finish, 250);
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort);
      reject(new ControlledWorkerPendingError("controlled_worker_aborted")); };
    signal.addEventListener("abort", abort, { once: true });
  });
}
async function finalize(input: ControlledTaskWorkerInput, state: TaskControlState, snapshot?: ControlledRuntimeSnapshot) {
  assertBoundState(input, state);
  if (!state.native || !state.completion) return pending("controlled_worker_completion_missing");
  await assertRunnable(input);
  const completed = state as CompletedControlledTask;
  const result = await input.finalize({ claim: { ...input.claim }, launch: structuredClone(state.launch),
    state: structuredClone(completed), ...(snapshot ? { snapshot } : {}), signal: input.signal });
  if (input.signal.aborted) pending("controlled_worker_aborted");
  if (result.state !== "confirmed" || result.taskId !== state.taskId
    || result.executionId !== state.launch.initialExecutionId || result.requestHash !== state.launch.initialRequestHash
    || result.nativeHash !== taskControlHash(state.native) || result.completionHash !== taskControlHash(state.completion)
    || ![result.stopReceiptHash, result.syncReceiptHash, result.releaseReceiptHash].every(digest)) pending("controlled_worker_finalization_pending");
  return { state: completed, finalization: result };
}

/** Drives the original Task independently of CLI activity. Each iteration reads
 * bounded journal pages through the existing coordinator, then yields for an
 * abortable 250ms. Task timeout/claim loss comes from the existing Worker signal
 * and assertRunnable callback. No Session, queue item or report is created here.
 * In-flight backend I/O is not replayed on abort or failure; its reservations
 * remain owned by the backend cleanup/reconciliation path. */
export async function runControlledTaskWorker(input: ControlledTaskWorkerInput): Promise<{
  state: CompletedControlledTask; finalization: ControlledWorkerFinalization;
}> {
  try {
    await assertRunnable(input);
    if (input.factory.plan.launch.taskId !== input.claim.taskId) pending("controlled_worker_binding_changed");
    let state = await input.controlStore.get(input.claim.taskId);
    if (state) assertBoundState(input, state);
    // Finalization may have lost its ACK or stopped native before the Worker
    // restarted. A durable completion must not require a LIVE native again.
    if (state?.completion) return await finalize(input, state);
    if (state?.failure) await finalizeFailure(state);
    let snapshot: ControlledRuntimeSnapshot;
    if (input.prepared) {
      if (state?.initial || state?.native) pending("controlled_worker_existing_intent");
      await assertRunnable(input);
      snapshot = await input.factory.launch(input.prepared);
      await assertRunnable(input);
      const receipt = input.factory.freshThreadReceipt(snapshot);
      state = await input.controlStore.registerInitialTurn({ ...input.claim, native: receipt.native,
        freshThreadReceiptHash: receipt.usageBaseline.receiptHash, prompt: input.prompt });
    } else {
      await assertRunnable(input);
      snapshot = await input.factory.recover();
      state = await input.controlStore.get(input.claim.taskId);
    }
    if (!state) pending("controlled_worker_state_missing");
    assertBoundState(input, state);
    if (!state.initial && !state.native) pending("controlled_worker_initial_missing");
    const runtime = checkedRuntime(input, input.factory.coordinatorRuntime(snapshot));
    for (;;) {
      await assertRunnable(input);
      const step = await advanceControlledTask(input.controlStore, input.claim, runtime, { redact: input.redact,
        collect: async () => { await assertRunnable(input); return input.factory.collectCensusPair(); },
        ...(input.proveWriterHeadChange ? { proveWriterHeadChange: input.proveWriterHeadChange } : {}) });
      if (!step.state) pending("controlled_worker_state_missing");
      assertBoundState(input, step.state);
      if (step.completionReady) return await finalize(input, step.state, snapshot);
      if (step.failureReady) await finalizeFailure(step.state);
      await waitForNextStep(input.signal);
    }
  } catch (error) {
    if (error instanceof ControlledWorkerHandoffFailedError) throw error;
    if (error instanceof ControlledWorkerPendingError) throw error;
    // Runtime/bridge error codes are fixed identifiers; surface them so a
    // retained execution says which step stopped it (never raw messages).
    const cause = (error as { code?: unknown } | undefined)?.code;
    const code = typeof cause === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(cause) ? cause : undefined;
    // Only the runtime's own bounded process metadata, never a raw message.
    const detail = code && error instanceof ControlledRuntimeError && typeof error.detail === "string"
      && /^[A-Za-z0-9 ._+=;()?-]{1,600}$/.test(error.detail) ? error.detail : undefined;
    throw new ControlledWorkerPendingError("controlled_worker_backend_pending", { cause: error }, code, detail);
  }
  async function finalizeFailure(state: TaskControlState): Promise<never> {
    assertBoundState(input, state); await assertRunnable(input);
    if (!state.failure || !input.finalizeFailure) pending("controlled_worker_failure_stop_pending");
    const result = await input.finalizeFailure(structuredClone(state), input.signal);
    if (input.signal.aborted || result.state !== "confirmed" || result.failureHash !== taskControlHash(state.failure)) pending("controlled_worker_failure_stop_pending");
    throw new ControlledWorkerHandoffFailedError();
  }
}
