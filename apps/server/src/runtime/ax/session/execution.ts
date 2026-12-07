import type { PrismaClient } from "@prisma/client";
import { isDeepStrictEqual } from "node:util";
import type { RunnerExecutionCheckpoint } from "@ci-agent/shared";
import { AxInteractiveProcess, type AxInteractiveGuest } from "@ci-agent/runner/src/ax/interactive.ts";
import { recoverAxExecution, startAxInteractiveExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxSessionOutput } from "./output.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { claimAxSessionRuntime, checkpointAxSessionRuntime, completeAxSessionCleanup, confirmedAxSessionTerminalSize, ownedAxSessionRuntime, readAxSessionCheckpoint, renewAxSessionRuntime, type AxSessionCheckpoint } from "./runtime.ts";
import { readAxSessionTerminalModes } from "./replay.ts";
import { createAxSessionTerminal, type PreparationDiagnostic } from "./terminal.ts";

/** Consumes an already prepared, user-isolated Session. Never prepares a replacement on recovery. */
export async function startOrRecoverAxSession(input: {
  db: PrismaClient; guest: AxGuestClient; taskId: string; sessionId: string; gitlabUserId: number;
  prepared?: RunnerExecutionCheckpoint; timeoutMs: number; followTimeoutMs: number;
  inputDeadline?: number;
  /** Live workspace owner handoff; recovery omits this and reclaims saved state. */
  runOwner?: string;
  cleanup: () => Promise<AxSessionCheckpoint | void>;
  output?: AxSessionOutput;
  persistOutput?: boolean;
  terminalResize?: {
    cwd: string;
    handoff?: string;
    assertSandbox: () => Promise<void>;
    onPreparationFailure?: (diagnostic: PreparationDiagnostic) => void;
  };
}) {
  if (![input.timeoutMs, input.followTimeoutMs].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error("Invalid AX Session execution timeout");
  if (input.persistOutput && !input.output) throw new Error("AX Session persisted output requires its redaction filter");
  let row = input.runOwner
    ? await ownedAxSessionRuntime(input.db, { ...input, runOwner: input.runOwner })
    : await claimAxSessionRuntime(input.db, input);
  if (!row) throw new Error("AX Session is observed by another worker");
  if (input.runOwner && input.prepared && !isDeepStrictEqual(readAxSessionCheckpoint(row.checkpointJson), input.prepared)) {
    row = await checkpointAxSessionRuntime(input.db, { ...input, runOwner: input.runOwner, checkpoint: input.prepared });
  }
  const identity = { taskId: input.taskId, sessionId: input.sessionId, gitlabUserId: input.gitlabUserId, runOwner: row.runOwner };
  let state = readAxSessionCheckpoint(row.checkpointJson);
  const observation = new AbortController();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let processHandle: AxInteractiveProcess | undefined;
  let detached = false;
  let closing = false;
  const renewals = new Set<Promise<void>>();
  let saving: Promise<unknown> = Promise.resolve();
  const save = (patch: Partial<AxSessionCheckpoint>, logs: Array<{ stream: "stdout" | "stderr"; message: string }> = []): Promise<void> => {
    const result = saving.then(async () => {
      const saved = await checkpointAxSessionRuntime(input.db, { ...identity, checkpoint: { ...state, ...patch, revision: state.revision + 1 }, logs });
      state = readAxSessionCheckpoint(saved.checkpointJson);
    });
    // A failed save must not silently let a later frame skip the failed bytes.
    saving = result;
    return result;
  };
  const assertOwner = () => renewAxSessionRuntime(input.db, identity);
  const assertOpenOwner = async () => {
    if (!await assertOwner() || detached || closing || observation.signal.aborted ||
        (input.inputDeadline !== undefined && Date.now() >= input.inputDeadline)) throw new Error("AX Session input requires its open current owner");
  };
  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
  };
  const startHeartbeat = () => {
    if (heartbeat) return;
    heartbeat = setInterval(() => {
      if (detached) return;
      const renewal = assertOwner().then(open => {
        if (!open && !detached && !closing) {
          closing = true;
          // No terminal is attachable until recovery completes. If a close
          // arrives before then, abandon the read-only recovery instead.
          if (!processHandle) {
            stopHeartbeat();
            observation.abort(new Error("AX Session closed during recovery"));
            return;
          }
          // Avoid awaiting termination here: finish drains these renewals.
          void processHandle.terminate().catch(() => {});
        }
      }).catch(() => {
        stopHeartbeat();
        observation.abort(new Error("AX Session runtime claim lost"));
      });
      renewals.add(renewal);
      void renewal.then(() => renewals.delete(renewal), () => renewals.delete(renewal));
    }, 20_000);
    heartbeat.unref?.();
  };
  try {
    if (state.phase === "exited") throw new Error("AX Session execution already exited; confirmed cleanup is required");
    let initialTerminalModes = "";
    if (state.phase === "prepared") {
      await save({ phase: "starting" });
      let started;
      try { started = await startAxInteractiveExecution(input.guest, state.execution, input.timeoutMs); }
      catch (error) {
        await save({ phase: "unconfirmed" });
        throw error;
      }
      // A failed acknowledgement leaves starting/running for reconciliation; never retry StartProcess.
      await save({ phase: "running", processId: started.processId });
    } else {
      // Output written while no observer was attached is redacted and saved in
      // the same checkpoint that advances its offsets past it.
      const unread: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
      const result = await recoverAxExecution(input.guest, state.execution, { offsets: state.offsets,
        onOutput: (source, data) => { unread[source].push(data); } });
      if (result) {
        const flushed = input.output ? await Promise.all((["stdout", "stderr"] as const).map(async source =>
          ({ source, output: await input.output!.preview(source, Buffer.concat(unread[source]), true) }))) : [];
        await save({ phase: "exited", exitCode: result.exitCode, offsets: result.offsets },
          input.persistOutput ? flushed.flatMap(({ source, output }) => output.data.length
            ? [{ stream: source, message: output.data.toString("utf8") }] : []) : []);
        for (const { output } of flushed) output.commit();
        throw new Error("AX Session execution already exited; confirmed cleanup is required");
      }
      if (!state.processId) throw new Error("AX Session launch is unconfirmed; refusing command replay");
      await assertOwner();
      initialTerminalModes = await readAxSessionTerminalModes({ guest: input.guest, execution: state.execution,
        offset: state.offsets.stdout, signal: observation.signal });
      await assertOwner();
      if (state.phase !== "running") await save({ phase: "running" });
    }
    const ref = state.execution.task;
    const processId = state.processId!;
    const tails: Record<"stdout" | "stderr", Buffer> = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    // Bytes the redaction filter holds; they also lie after the saved offset.
    const held: Record<"stdout" | "stderr", number> = { stdout: 0, stderr: 0 };
    // Once the exit is confirmed the durable logs are the only output source,
    // so the live stream stops consuming and in-flight frames are drained.
    let exiting = false;
    const consuming = new Set<Promise<void>>();
    const guarded: AxInteractiveGuest = {
      followProcess: async (task, id, options) => {
        await assertOwner();
        if (detached) throw new Error("AX Session observer detached");
        return input.guest.followProcess(task, id, { ...options, onOutput: (source, data, offsets) => {
          if (exiting) return;
          const consume = (async () => {
            const filtered = await input.output?.preview(source, data);
            const bytes = Buffer.concat([tails[source], data]);
            const tail = incompleteUtf8Tail(bytes);
            // Held secret prefixes and UTF-8 tails remain unread in the durable
            // checkpoint, so a replacement observer can safely redact them again.
            await save({ offsets: { ...state.offsets, [source]: offsets[source] - (filtered?.heldBytes ?? tail.length) } },
              input.persistOutput && filtered?.data.length ? [{ stream: source, message: filtered.data.toString("utf8") }] : []);
            filtered?.commit();
            if (filtered) held[source] = filtered.heldBytes;
            tails[source] = tail;
            await options.onOutput?.(source, filtered?.data ?? data, offsets);
          })();
          consuming.add(consume);
          void consume.then(() => consuming.delete(consume), () => consuming.delete(consume));
          return consume;
        } });
      },
      writeProcessInput: async (task, id, data, options) => {
        await assertOpenOwner();
        if (state.terminalPty?.resize?.phase === "pending") throw new Error("AX Session terminal resize is unconfirmed; input remains fenced");
        await input.guest.writeProcessInput(task, id, data, options);
        await assertOpenOwner();
      },
      stopProcess: async (task, id, graceMs) => {
        closing = true;
        await assertOwner();
        return input.guest.stopProcess(task, id, Math.max(graceMs ?? 0, 30_000));
      },
    };
    const terminal = input.terminalResize ? createAxSessionTerminal({ guest: input.guest, cwd: input.terminalResize.cwd,
      handoff: input.terminalResize.handoff, checkpoint: () => state, save: terminalPty => save({ terminalPty }), assertOpen: assertOpenOwner,
      assertSandbox: input.terminalResize.assertSandbox, onPreparationFailure: input.terminalResize.onPreparationFailure }) : undefined;
    // Resolve only a saved helper receipt before deciding the new handle's input
    // fence. Never reset a handle that failed live IO or replay a resize helper.
    if (state.terminalPty?.resize?.phase === "pending" && terminal) {
      startHeartbeat();
      if (!await terminal.recoverPending(observation.signal)) {
        throw new Error("AX Session terminal resize is unconfirmed; input remains fenced");
      }
      await assertOpenOwner();
    }
    const process = new AxInteractiveProcess(guarded, ref, processId, {
      followTimeoutMs: input.followTimeoutMs, offsets: state.offsets, signal: observation.signal, initialTerminalModes,
      inputBlocked: state.terminalPty?.resize?.phase === "pending",
      readTerminalSize: () => confirmedAxSessionTerminalSize(state),
      prepareTerminalResize: terminal?.prepare,
      resize: terminal ? (cols, rows, authorize) => terminal.resize(cols, rows, (state.terminalPty?.resize?.sequence ?? 0) + 1, authorize) : undefined,
      onDetachStart: () => {
        detached = true;
        stopHeartbeat();
      },
      onDetachDrain: async () => {
        await Promise.all([...renewals]);
        await saving;
      },
      onConfirmedExit: async (receipt) => {
        closing = true;
        await assertOwner();
        if (state.terminalPty?.resize?.phase === "pending") throw new Error("AX Session terminal resize is unconfirmed; cleanup remains fenced");
        exiting = true;
        await Promise.all([...consuming]);
        await saving;
        // Output not yet delivered by the live stream is read from the durable
        // logs, skipping bytes the filter already holds, and saved with the exit.
        const unread: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
        const result = await recoverAxExecution(input.guest, state.execution, { offsets: state.offsets,
          onOutput: (source, data) => { unread[source].push(data); } });
        if (!result || result.exitCode !== receipt.exitCode) throw new Error("AX Session exit has no matching durable private result");
        const flushed = input.output ? await Promise.all((["stdout", "stderr"] as const).map(source =>
          input.output!.preview(source, Buffer.concat(unread[source]).subarray(held[source]), true))) : [];
        await save({ phase: "exited", exitCode: result.exitCode, offsets: result.offsets },
          input.persistOutput ? flushed.flatMap((output, index) => output.data.length
            ? [{ stream: index === 0 ? "stdout" as const : "stderr" as const, message: output.data.toString("utf8") }] : []) : []);
        for (const output of flushed) {
          output.commit();
          if (output.data.length) process.emit("data", output.data.toString("utf8"));
        }
      },
      cleanup: async () => {
        await assertOwner();
        const retired = await input.cleanup();
        await completeAxSessionCleanup(input.db, { ...identity, checkpoint: retired ?? state });
      },
    });
    processHandle = process;
    startHeartbeat();
    process.once("close", stopHeartbeat);
    process.once("transportError", stopHeartbeat);
    return process;
  } catch (error) {
    stopHeartbeat();
    observation.abort();
    await Promise.all([...renewals]);
    throw error;
  }
}

/** Reconcile a confirmed exit after a crash or cleanup failure; never starts a process. */
export async function reconcileExitedAxSession(input: {
  db: PrismaClient; taskId: string; sessionId: string; gitlabUserId: number;
  cleanup: (checkpoint: RunnerExecutionCheckpoint) => Promise<void>;
}): Promise<boolean> {
  const row = await claimAxSessionRuntime(input.db, { ...input, allowClosed: true });
  if (!row) return false;
  const identity = { taskId: input.taskId, sessionId: input.sessionId, gitlabUserId: input.gitlabUserId, runOwner: row.runOwner };
  const checkpoint = readAxSessionCheckpoint(row.checkpointJson);
  if (checkpoint.phase !== "exited") throw new Error("AX Session cleanup requires a confirmed exit");
  if (checkpoint.terminalPty?.resize?.phase === "pending") throw new Error("AX Session terminal resize is unconfirmed; cleanup remains fenced");
  // Cleanup may transfer files or wait for native deletion for more than a lease.
  let ownershipError: unknown;
  const renewals = new Set<Promise<boolean>>();
  const heartbeat = setInterval(() => {
    const renewal = renewAxSessionRuntime(input.db, identity).catch(error => { ownershipError = error; return false; });
    renewals.add(renewal);
    void renewal.then(() => renewals.delete(renewal), () => renewals.delete(renewal));
  }, 20_000);
  heartbeat.unref?.();
  try {
    await input.cleanup(checkpoint);
    if (ownershipError) throw ownershipError;
    await completeAxSessionCleanup(input.db, { ...identity, checkpoint });
    return true;
  } finally { clearInterval(heartbeat); await Promise.all([...renewals]); }
}

function incompleteUtf8Tail(bytes: Buffer): Buffer {
  if (!bytes.length) return Buffer.alloc(0);
  let start = bytes.length - 1;
  while (start >= 0 && bytes[start]! >= 0x80 && bytes[start]! <= 0xbf && bytes.length - start <= 4) start--;
  if (start < 0) return Buffer.alloc(0);
  const lead = bytes[start]!;
  const width = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1;
  return bytes.length - start < width ? bytes.subarray(start) : Buffer.alloc(0);
}
