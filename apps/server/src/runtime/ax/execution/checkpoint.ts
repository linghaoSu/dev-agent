import { setTimeout as delay } from "node:timers/promises";
import { codexForkFrameForOutput, tokenUsagePhaseLog, type RunnerExecutionCheckpoint, type SecretRedactor } from "@ci-agent/shared";
import { axExecutionDirectory, type AxExecution, isAxGrpcNotFoundError, startAxExecution, followAxExecution, recoverAxExecution, readAxExecutionReceipt, validateAxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { TaskExecutionUnconfirmedError } from "@ci-agent/runner/src/agent-runner.ts";
import { isAxTerminalCleanupStatus, type AxTerminalCleanupStatus, type CheckpointRunnerExecutionInput, type TaskQueueStore } from "../../../store.ts";

export type WithAxProjectPreparerGuest = <T>(actor: AxExecution["task"], useGuest: (guest: AxGuestClient) => Promise<T>) => Promise<T>;

export class AxCleanupMissingExecutionReceiptError extends Error {
  constructor() { super("AX stopped execution has no durable exit receipt; cleanup remains unconfirmed"); }
}

/** A persisted preparation stays on its original Guest after Worker takeover. */
export async function withAxCheckpointGuest<T>(
  execution: AxExecution, defaultGuest: AxGuestClient, withPreparer: WithAxProjectPreparerGuest | undefined,
  useGuest: (guest: AxGuestClient) => Promise<T>,
): Promise<T> {
  validateAxExecution(execution);
  if (execution.guestRole !== "project-reference-preparer") return useGuest(defaultGuest);
  if (!withPreparer) throw new Error("AX project reference preparer routing is unavailable");
  return withPreparer(execution.task, useGuest);
}

/** Called under the existing Task worker claim. An abort detaches observation;
 * explicit task cancellation must stop the saved remote process separately. */
export async function runAxExecution(input: {
  store: Pick<TaskQueueStore, "getTask" | "checkpointRunnerExecution">;
  guest: AxGuestClient;
  taskId: string;
  runOwner: string;
  cleanupStatus?: AxTerminalCleanupStatus;
  /** Only supplied for a new prepared attempt; recovery uses persisted identity. */
  execution?: AxExecution;
  /** Require this exact saved attempt, without replacing another checkpoint. */
  resumeOnly?: true;
  agentUsage?: Omit<NonNullable<RunnerExecutionCheckpoint["agentUsage"]>, "forkRecorded">;
  timeoutMs: number;
  redactor: SecretRedactor;
  onCleanupExit?: () => Promise<SecretRedactor>;
  /**
   * Terminal cleanup of a workspace stage that holds no reservation only (ax-task-agent.ts): when the Guest answers the
   * stop with gRPC NOT_FOUND (it no longer knows the process), the exit receipt is still read; with no receipt either,
   * the stage is recorded exited with AX_STOPPED_WITHOUT_RECEIPT_EXIT_CODE. Nothing is written back for such a stage,
   * so the only loss is its log tail. Any other stop failure is unconfirmed, as for every other execution.
   */
  cleanupMissingProcess?: boolean;
  /**
   * The agent's stdout / stderr as it is persisted to the Task's log: each row (complete lines, newlines kept) once its
   * checkpoint is saved, redacted as persisted. On Docker the Worker reads a round's output through the runner's line callbacks; on AX the output only
   * reaches the log through the checkpoints here, so a caller that parses a round's output takes it from this (!658
   * review). Not called for output an earlier observer already persisted, nor for an execution that already exited.
   */
  onPersistedOutput?: (stream: "stdout" | "stderr", line: string) => void;
  signal?: AbortSignal;
}): Promise<number> {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) throw new Error("AX execution timeoutMs must be positive");
  input.signal?.throwIfAborted();
  if (input.cleanupStatus !== undefined && !isAxTerminalCleanupStatus(input.cleanupStatus)) throw new Error("Invalid AX cleanup status");
  const task = await input.store.getTask(input.taskId);
  if (!task || task.status !== (input.cleanupStatus ?? "RUNNING") || task.runOwner !== input.runOwner ||
      !task.runClaimUntil || !(Date.parse(task.runClaimUntil) > Date.now())) {
    throw new Error("AX execution worker claim is no longer valid");
  }
  // Only the durable Task marker controls output visibility. The question row
  // can expire independently; a leftover task must never become public.
  const privateOutput = "privateReviewQuestion" in task && task.privateReviewQuestion === true;
  let state = task.runnerExecution;
  if (input.resumeOnly && (!state || !input.execution || !sameAxExecution(state.execution, input.execution))) {
    throw new Error("AX recovery requires its exact persisted execution");
  }
  const save = async (patch: Partial<RunnerExecutionCheckpoint>, logs?: CheckpointRunnerExecutionInput["logs"], fresh = false): Promise<void> => {
    const checkpoint = { ...(fresh ? {} : state), ...patch, revision: (state?.revision ?? -1) + 1 } as RunnerExecutionCheckpoint;
    const saved = await input.store.checkpointRunnerExecution({
      taskId: input.taskId, runOwner: input.runOwner, cleanupStatus: input.cleanupStatus, expectedRevision: state?.revision ?? -1, checkpoint, logs: privateOutput ? undefined : logs,
    });
    if (!saved?.runnerExecution) throw new Error("AX execution checkpoint lost its worker claim or revision");
    state = saved.runnerExecution;
  };
  if (input.cleanupStatus && (!state || state.phase === "prepared")) throw new Error("AX cleanup cannot prepare or launch an execution");
  if (!state || (state.phase === "exited" && input.execution && input.execution.executionId !== state.execution.executionId)) {
    if (!input.execution) throw new Error("AX execution has no prepared or persisted identity");
    // A follow-up execution starts a new checkpoint; the previous one's owned
    // fields (for example a stopped controlledRuntime) must not carry over.
    const usage = privateOutput ? undefined : input.agentUsage;
    const phase = usage?.tokenPhase;
    await save({
      backend: "ax", execution: input.execution, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
      ...(usage ? { agentUsage: usage } : {}),
    }, phase ? [{ stream: "system", message: tokenUsagePhaseLog(phase) }] : undefined, true);
  } else if (input.execution) {
    const before = state.execution;
    const after = input.execution;
    if (!sameAxExecution(before, after)) {
      throw new Error("AX execution does not match its persisted identity");
    }
  }
  if (state!.phase === "exited") return state!.exitCode!;
  let stoppedExitCode: number | undefined;
  let exactProcessStopped = false;
  let missingProcess: unknown;
  if (input.cleanupStatus && state!.processId) {
    try {
      const stopped = await stopOwnedAxExecution(input.guest, state!.execution, state!.processId);
      stoppedExitCode = stopped.exitCode;
      exactProcessStopped = stopped.processId === state!.processId && stopped.state === "PROCESS_STATE_EXITED";
    } catch (error) {
      // A Guest can lose its process table while the saved workspace retains
      // the sealed exit receipt. Use the receipt before deciding what is lost.
      if (!isAxGrpcNotFoundError(error)) throw error;
      missingProcess = error;
    }
  }
  if (input.cleanupStatus === "CANCELLED" && canStopUnconfirmedAxExecution(state!)) {
    stoppedExitCode = (await stopUnconfirmedAxExecution(input.guest, state!.execution, input.signal)).exitCode;
  }
  if (state!.phase === "prepared") {
    // Commit before the RPC. A crash on either side of StartProcess must enter
    // reconciliation, never a fresh launch with unknown side effects.
    await save({ phase: "starting" });
    let started;
    try { started = await startAxExecution(input.guest, state!.execution, input.timeoutMs, input.signal); }
    catch (error) {
      await save({ phase: "unconfirmed" });
      throw error;
    }
    await save({ phase: "running", processId: started.processId });
  }
  if (state!.phase === "starting") await save({ phase: "unconfirmed" });

  // Persist only complete lines. A UTF-8 character or secret split between RPC
  // frames is decoded/redacted together; uncommitted tails replay after a crash.
  // ponytail: one line is capped at 8 MiB; use disk spooling if larger agent
  // frames become necessary rather than storing raw secret tails in checkpoints.
  let redactor = input.redactor;
  const pending = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  // One call per persisted row, newlines kept, as the Docker runner hands its output chunks to onStdout / onStderr.
  const persisted = (source: "stdout" | "stderr", message: string): void => { input.onPersistedOutput?.(source, message); };
  const saveOutput = async (source: "stdout" | "stderr", message: string, length: number): Promise<void> => {
    const usage = state!.agentUsage;
    const forked = source === "stdout" && usage?.forkedFrom && !usage.forkRecorded
      ? codexForkFrameForOutput(message, usage.forkedFrom)
      : undefined;
    // The fork baseline must reach the ledger before the child's first cumulative usage frame in this chunk.
    await save({
      offsets: { ...state!.offsets, [source]: state!.offsets[source] + length },
      ...(forked ? { agentUsage: { ...usage, forkRecorded: true } } : {}),
    }, [...(forked ? [{ stream: "stdout" as const, message: forked }] : []), { stream: source, message }]);
    persisted(source, message);
  };
  const finish = (exitCode: number, logs: NonNullable<CheckpointRunnerExecutionInput["logs"]> = []): Promise<void> => {
    if (state!.agentUsage?.tokenPhase) logs.push({ stream: "system", message: tokenUsagePhaseLog(undefined) });
    return save({ phase: "exited", exitCode }, logs.length ? logs : undefined);
  };
  const consume = async (source: "stdout" | "stderr", data: Buffer): Promise<void> => {
    if (privateOutput) {
      // The sealed guest files are the private source of truth. Checkpoint only
      // byte positions, including partial lines, in the ordinary Task store.
      await save({ offsets: { ...state!.offsets, [source]: state!.offsets[source] + data.length } });
      return;
    }
    const buffer = Buffer.concat([pending[source], data]);
    const end = buffer.lastIndexOf(10) + 1;
    if (buffer.length > 8 * 1024 * 1024) throw new Error("AX output line exceeds the 8 MiB persistence limit");
    if (end) {
      const message = redactor.redact(buffer.subarray(0, end).toString("utf8"));
      await saveOutput(source, message, end);
    }
    pending[source] = buffer.subarray(end);
  };
  try {
    const options = { offsets: { ...state!.offsets }, signal: input.signal, onOutput: consume,
      onConfirmedExit: async (exitCode: number) => {
        if (stoppedExitCode !== undefined && exitCode !== stoppedExitCode) throw new Error("AX stop receipt differs from the durable execution exit");
        if (input.cleanupStatus && input.onCleanupExit) redactor = await input.onCleanupExit();
      } };
    let result = await recoverAxExecution(input.guest, state!.execution, options);
    if (!result && missingProcess !== undefined) {
      if (!input.cleanupMissingProcess) throw missingProcess;
      if (!state!.execution.playwright) {
        await finish(AX_STOPPED_WITHOUT_RECEIPT_EXIT_CODE, [{ stream: "system",
          message: "AX terminal cleanup: the workspace stage's process no longer exists and left no exit receipt; recorded as stopped without a receipt" }]);
        return AX_STOPPED_WITHOUT_RECEIPT_EXIT_CODE;
      }
    }
    if (!result) {
      if (input.cleanupStatus && exactProcessStopped) throw new AxCleanupMissingExecutionReceiptError();
      if (input.cleanupStatus) throw new Error("AX stopped execution has no durable exit receipt; cleanup remains unconfirmed");
      if (!state!.processId) throw new TaskExecutionUnconfirmedError("AX start is unconfirmed; inspect durable state before a new attempt");
      // A saved process ID lets us observe, but does not prove the process still runs.
      result = await followAxExecution(input.guest, state!.execution, state!.processId!, { ...options, timeoutMs: input.timeoutMs });
    }
    // Flush EOF tails only after a validated result. Bytes still buffered on
    // transport failure are deliberately absent from both log rows and offsets.
    for (const source of ["stdout", "stderr"] as const) {
      const tail = pending[source];
      if (!tail.length) continue;
      const message = redactor.redact(tail.toString("utf8"));
      await saveOutput(source, message, tail.length);
    }
    await finish(result.exitCode);
    return result.exitCode;
  } catch (error) {
    // An unchanged checkpoint is not progress for the Worker's recovery limit.
    // Any actual state change still uses the claim and revision CAS.
    // A missing process with no receipt still has the original stop failure.
    if ((missingProcess === undefined || error !== missingProcess) && state!.phase !== "unconfirmed") await save({ phase: "unconfirmed" });
    throw error;
  }
}

/** The exit code a terminal cleanup records for a workspace stage whose process is gone without a receipt (128 + SIGKILL). */
export const AX_STOPPED_WITHOUT_RECEIPT_EXIT_CODE = 137;

export function sameAxExecution(before: AxExecution, after: AxExecution): boolean {
  return (["executionId", "requestHash", "requestPath", "directory", "playwright", "guestRole"] as const).every((key) => before[key] === after[key]) &&
    before.task.name === after.task.name && before.task.atespace === after.task.atespace;
}

export function canStopUnconfirmedAxExecution(state: RunnerExecutionCheckpoint): boolean {
  const { execution } = state;
  if (state.processId || "controlledRuntime" in state) return false;
  if (execution.guestRole === "project-reference-preparer") {
    return execution.directory === axExecutionDirectory("/workspace/.ci-agent-runtime/state", execution.executionId);
  }
  return /^agent-[a-f0-9]{64}$/.test(execution.executionId) &&
    execution.directory === axExecutionDirectory("/workspace/.ci-agent-runtime", execution.executionId);
}

/** With no Guest process ID, the original execution wrapper handles its own stop. */
export async function stopUnconfirmedAxExecution(guest: AxGuestClient, execution: AxExecution, signal?: AbortSignal) {
  validateAxExecution(execution);
  const existing = await readAxExecutionReceipt(guest, execution, signal);
  if (existing) return existing;
  const stop = await guest.startProcess(execution.task, {
    command: ["node", "/opt/ci-agent/ax-execute.mjs", "--request-stop", execution.directory, execution.requestHash],
    cwd: "/workspace", timeoutMs: 5_000,
  }, signal);
  const requested = await guest.followProcess(execution.task, stop.processId, { timeoutMs: 5_000, signal });
  if (requested.process.exitCode !== 0) throw new Error("AX execution stop request was not recorded");
  const deadline = AbortSignal.timeout(execution.playwright ? 55_000 : 8_000);
  const waiting = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (;;) {
    waiting.throwIfAborted();
    const receipt = await readAxExecutionReceipt(guest, execution, waiting);
    if (receipt) return receipt;
    await delay(250, undefined, { signal: waiting });
  }
}

/** The saved Guest process has a longer grace only when its sealed command owns a browser. */
export async function stopOwnedAxExecution(guest: AxGuestClient, execution: AxExecution, processId: string) {
  if (!execution.playwright) return guest.stopProcess(execution.task, processId);
  const stopped = await guest.stopProcess(execution.task, processId, 50_000);
  const receipt = await readAxExecutionReceipt(guest, execution);
  if (!receipt || receipt.exitCode !== stopped.exitCode) throw new Error("AX browser owner stop remains unconfirmed");
  return stopped;
}
