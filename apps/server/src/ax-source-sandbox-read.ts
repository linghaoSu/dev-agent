/**
 * Phase 2 2.3-6b-1: reading a finished source Task's Codex history in its own sandbox, for a business Task that resumes
 * it (a review view resuming its review), around prepareAxTaskSessionHistory (ax-task-session-history.ts).
 *
 * A finished Task's sandbox is suspended about a minute after it completes (ax-backend.ts idle suspend), and whether a
 * Guest can read a suspended sandbox is not known here, so this reads as the other readers do: resume first. Around it:
 * 0. Decide without the sandbox first (!641 review): prepareAxTaskSessionHistory runs once with a Guest that refuses
 *    every read. Whatever it settles before reading (another agent, generation, head or credential, a source that is
 *    reclaimed or not finished, another merge request's source) is returned or thrown as it is, and the source's sandbox
 *    is never leased, resumed or suspended for it. Only a source that needs its files read goes on.
 * 1. Lease the source row (claimAxSourceSandboxRead). Idle suspend, retirement and terminal cleanup claim the row only
 *    once its run claim has expired, so none of them runs on it while the lease is live (renewed every 20 seconds).
 *    A live claim of theirs makes the source "busy". A source that is not finished with a sandbox and an exited
 *    execution is not leased and its sandbox is never touched: prepareAxTaskSessionHistory reports why (reclaimed, not
 *    confirmed, ...) before any read.
 * 2. Resume a Suspended sandbox and wait until it is ready; read a Running one as it is. A sandbox on its way (being
 *    suspended, which uploads its snapshot and can take minutes, or pending) is "busy" and waited for; one that will
 *    not come back by itself (Failed, Terminating, gone) is "unavailable" at once.
 * 3. Read (prepareAxTaskSessionHistory, unchanged).
 * 4. Put a sandbox this read resumed back into suspension, whether the read succeeded or not: an idle sandbox resumed
 *    and left Running would hold a worker until retirement, since idle suspend reads each sandbox once per process and
 *    only within a day of completion. Only while the lease is still this read's and nothing else uses the sandbox
 *    (axSourceSandboxSuspendable: no reservation, open Session or Session runtime), and, as idle suspend, only once it
 *    is Running. "This read resumed it" holds across tries. A failed suspend is only logged.
 * 5. Restore the source's run claim exactly (releaseAxSourceSandboxRead).
 *
 * Errors. Busy is retried every few seconds until a deadline matched to what it waits for (an idle suspend: its
 * claim of a minute plus its suspend of up to five), then throws AxSourceSandboxBusyError; a failed resume or a lease
 * lost during the read is retried as busy too. AxSourceSandboxUnavailableError is thrown at once. Read errors are
 * prepareAxTaskSessionHistory's (a reclaim meanwhile is reported as `source_sandbox_reclaimed`).
 * Its caller runs after the resuming Task's workspace preparation has exited and before its first round, when it holds
 * no reservation, so the Worker's failure path fails it rather than retaining it for recovery (docs/design/ax-reclaim-d72.md).
 *
 * The business reader is called by worker.ts prepareAxSnapshotResume (2.3-6b-3), reached only for a snapshot handler that
 * declares AX supported (the review view, since 2.3-8); tests/ax-source-sandbox-read.test.ts keeps it so.
 */
import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import { axSessionHistorySourceBinding } from "./runtime/ax/session/history.ts";
import { setAxSessionSourceCleanup } from "./runtime/ax/session/runtime.ts";
import type { PrismaClient } from "@prisma/client";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { AX_SOURCE_READ_HEARTBEAT_MS, AX_SOURCE_READ_LEASE_MS, axSourceSandboxSuspendable, claimAxSourceSandboxRead, releaseAxSourceSandboxRead,
  renewAxSourceSandboxRead, type AxSourceSandboxReadLease } from "./ax-credential-reservation.ts";
import { prepareAxTaskSessionHistory, type AxTaskSessionHistory } from "./ax-task-session-history.ts";
import { taskAxSandboxRef } from "./runtime/ax/task/sandbox.ts";

/** AX uploads the whole workspace snapshot inside SuspendTask (ax-backend.ts IDLE_SUSPEND_TIMEOUT_MS). */
const SUSPEND_TIMEOUT_MS = 5 * 60_000;

export class AxSourceSandboxBusyError extends Error {
  readonly code = "ax_source_sandbox_busy";
  constructor(detail: string) { super(`AX source sandbox is busy: ${detail}`); }
}

/** The source's sandbox is in a phase it does not leave by itself; waiting would not help. */
export class AxSourceSandboxUnavailableError extends Error {
  readonly code = "ax_source_sandbox_unavailable";
  constructor(detail: string) { super(`AX source sandbox is unavailable: ${detail}`); }
}

class SandboxReadNeeded extends Error {
  constructor() { super("AX source sandbox is not leased for reading"); }
}
/** The Guest of every read without a lease: the first read throws SandboxReadNeeded (never caught as "not found"). */
const unleasedGuest = { readFile: () => { throw new SandboxReadNeeded(); } } as unknown as AxGuestClient;
const UNAVAILABLE_PHASES = new Set(["Failed", "Terminating"]);

export async function readAxSourceSessionHistory(input: Parameters<typeof prepareAxTaskSessionHistory>[0] & {
  db: PrismaClient; client: Pick<AxClient, "getTask" | "resumeTask" | "waitForReady" | "suspendTask">;
  /** The resume and readiness budget (the AX runtime's timeout). */
  timeoutMs: number;
  log: (message: string) => Promise<unknown> | unknown;
  /** How long a busy source is waited for; defaults to an idle suspend's claim plus its suspend. */
  busyWaitMs?: number; retryDelayMs?: number;
}): Promise<AxTaskSessionHistory> {
  const decided = await withoutSandbox(input);
  if (decided) return decided;
  return readSourceWithRetry(input, async () =>
    (await withoutSandbox(input)) ?? { status: "fresh", reason: "source_execution_not_confirmed", files: [] },
  signal => prepareAxTaskSessionHistory({ ...input, signal }));
}

/** prepareAxTaskSessionHistory's result when it needs no read of the source's sandbox; undefined when it does. */
async function withoutSandbox(input: Parameters<typeof prepareAxTaskSessionHistory>[0]): Promise<AxTaskSessionHistory | undefined> {
  try {
    return await prepareAxTaskSessionHistory({ ...input, guest: unleasedGuest });
  } catch (error) {
    if (error instanceof SandboxReadNeeded) return undefined;
    throw error;
  }
}

type SourceReadOptions = Pick<Parameters<typeof readAxSourceSessionHistory>[0], "db" | "client" | "timeoutMs" | "log" | "signal">;
type SourceSession = { sessionId: string; gitlabUserId: number; runOwner: string };

export async function recoverAxSessionSourceWorker(input: SourceReadOptions & { taskId: string; preparingSession: SourceSession; sourceHash: string }) {
  const claimed = await claimAxSourceSandboxRead(input.db, input.taskId);
  if (claimed.kind !== "leased") throw new AxSourceSandboxBusyError("the source cleanup lease is unavailable");
  await readLeased(input, claimed.lease, { value: true }, async () => {});
}

export async function readAxSourceForSession<T>(input: SourceReadOptions & { source: Task; preparingSession: SourceSession },
  read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return readSourceWithRetry({ ...input, sourceTaskId: input.source.id }, async () => {
    throw new AxSourceSandboxUnavailableError("the finished source changed");
  }, read);
}

type LeasedSourceOptions = SourceReadOptions & { preparingSession?: SourceSession; source?: Task; sourceHash?: string };

async function readSourceWithRetry<T>(input: LeasedSourceOptions & { sourceTaskId: string; busyWaitMs?: number; retryDelayMs?: number },
  ineligible: () => Promise<T>, read: (signal: AbortSignal) => Promise<T>) {
  const deadline = Date.now() + (input.busyWaitMs ?? AX_SOURCE_READ_LEASE_MS + Math.min(input.timeoutMs, SUSPEND_TIMEOUT_MS));
  const resumed = { value: false }; // A late resume can leave the sandbox Running on a later try.
  for (let busy: AxSourceSandboxBusyError | undefined; ;) {
    input.signal?.throwIfAborted();
    if (busy) {
      if (Date.now() >= deadline) throw busy;
      await delay(input.retryDelayMs ?? 5_000, input.signal);
    }
    const claimed = await claimAxSourceSandboxRead(input.db, input.sourceTaskId);
    if (claimed.kind === "ineligible") return ineligible();
    if (claimed.kind === "busy") { busy = new AxSourceSandboxBusyError("another claim holds the source task"); continue; }
    const outcome = await readLeased(input, claimed.lease, resumed, read);
    if (outcome.kind === "read") return outcome.history;
    busy = outcome.error;
  }
}

async function readLeased<T>(input: LeasedSourceOptions,
  lease: AxSourceSandboxReadLease, resumed: { value: boolean }, read: (signal: AbortSignal) => Promise<T>):
  Promise<{ kind: "read"; history: T } | { kind: "busy"; error: AxSourceSandboxBusyError }> {
  const lost = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, lost.signal]) : lost.signal;
  let renewal: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (renewal) return;
    renewal = renewAxSourceSandboxRead(input.db, lease)
      .then(renewed => { if (!renewed) lost.abort(new Error("AX source sandbox read lost its lease")); }, error => { lost.abort(error); })
      .finally(() => { renewal = undefined; });
  }, AX_SOURCE_READ_HEARTBEAT_MS);
  heartbeat.unref?.();
  const ref = taskAxSandboxRef(lease.task);
  const sourceHash = lease.task.runnerExecution!.execution.requestHash;
  const preparing = input.preparingSession;
  const claim = preparing && { ...preparing, taskId: lease.task.id };
  let journaled = false;
  try {
    if (claim) {
      if (input.source && !isDeepStrictEqual(axSessionHistorySourceBinding(lease.task), axSessionHistorySourceBinding(input.source))) {
        throw new AxSourceSandboxUnavailableError("the finished source changed");
      }
      if (input.sourceHash !== undefined && sourceHash !== input.sourceHash) throw new AxSourceSandboxUnavailableError("the source cleanup identity changed");
      if (!(await axSourceSandboxSuspendable(input.db, lease, { id: claim.sessionId, runOwner: claim.runOwner }))) {
        throw new AxSourceSandboxBusyError("the source is in use");
      }
      journaled = input.sourceHash !== undefined;
      if (journaled) return { kind: "read", history: await read(signal) };
    }
    const phase = (await input.client.getTask(ref))?.status?.phase;
    if (!phase || UNAVAILABLE_PHASES.has(phase)) throw new AxSourceSandboxUnavailableError(phase ? `sandbox is ${phase}` : "sandbox is not found");
    if (claim && (phase === "Suspended" || phase === "Running")) {
      signal.throwIfAborted();
      await setAxSessionSourceCleanup(input.db, claim, sourceHash, true);
      journaled = true;
      resumed.value = true;
    }
    if (phase === "Suspended") {
      try {
        resumed.value = true;
        await input.client.resumeTask(ref, { timeoutMs: input.timeoutMs, signal });
        await input.client.waitForReady(ref, { timeoutMs: input.timeoutMs, signal });
      } catch (error) {
        input.signal?.throwIfAborted();
        return { kind: "busy", error: new AxSourceSandboxBusyError(`resume failed: ${error instanceof Error ? error.message : String(error)}`) };
      }
    } else if (phase !== "Running") {
      return { kind: "busy", error: new AxSourceSandboxBusyError(`sandbox is ${phase}`) };
    }
    try {
      signal.throwIfAborted();
      const history = await read(signal);
      signal.throwIfAborted();
      return { kind: "read", history };
    } catch (error) {
      // Lost to another claim (retirement, cleanup) mid-read: tried again, as a busy source, like a failed resume.
      if (lost.signal.aborted && !input.signal?.aborted) return { kind: "busy", error: new AxSourceSandboxBusyError("the read lost its lease") };
      throw error;
    }
  } finally {
    try {
      if (resumed.value && (!claim || journaled) && !await suspendAgain(input, lease, ref) && claim) {
        throw new AxSourceSandboxBusyError("the source worker was not released");
      }
      if (claim && journaled) await setAxSessionSourceCleanup(input.db, claim, sourceHash, false);
    } finally {
      clearInterval(heartbeat);
      await renewal;
      const released = await releaseAxSourceSandboxRead(input.db, lease).catch(() => false);
      if (!released) {
        await logSourceRead(input, `AX source sandbox read of task ${lease.task.id}: its lease had already lapsed when released`);
        if (claim) throw new AxSourceSandboxBusyError("the read lost its lease");
      }
    }
  }
}

async function suspendAgain(input: SourceReadOptions & { preparingSession?: SourceSession },
  lease: AxSourceSandboxReadLease, ref: ReturnType<typeof taskAxSandboxRef>): Promise<boolean> {
  try {
    const preparing = input.preparingSession;
    if (!(await axSourceSandboxSuspendable(input.db, lease, preparing && { id: preparing.sessionId, runOwner: preparing.runOwner }))) {
      await logSourceRead(input, `AX source sandbox of task ${lease.task.id} left running: it is in use or the read's lease lapsed`);
      return false;
    }
    const phase = (await input.client.getTask(ref))?.status?.phase;
    // A Session needs the worker back before provisioning. A lost resume reply
    // can leave the actor running while GetTask still reports Suspended. Issue
    // SuspendTask under the read lease in that case too.
    if (phase !== "Running" && !(preparing && (phase === "Suspended" || phase === "Failed"))) {
      await logSourceRead(input, `AX source sandbox of task ${lease.task.id} not suspended again now: it is ${phase ?? "not found"}`);
      return phase === "Suspended";
    }
    const after = await input.client.suspendTask(ref, { timeoutMs: Math.min(input.timeoutMs, SUSPEND_TIMEOUT_MS) });
    if (after.status?.phase !== "Suspended") throw new Error(`it is ${after.status?.phase ?? "unknown"}`);
    if (preparing && (after.metadata?.name !== ref.name || after.metadata?.atespace !== ref.atespace)) {
      throw new Error("AX did not confirm suspension for the source route");
    }
    return true;
  } catch (error) {
    await logSourceRead(input, `AX source sandbox of task ${lease.task.id} was not suspended again: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function logSourceRead(input: SourceReadOptions, message: string) {
  try { await input.log(message); } catch { /* Diagnostics cannot block native or lease cleanup. */ }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener("abort", stop, { once: true });
  });
}
