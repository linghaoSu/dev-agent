import type { WorkspaceBusyConfig } from "./config.ts";
import type { LeaseHolder } from "./workspace-lease.ts";

/**
 * How a task waits for a busy MR / workspace lease (worker-pipeline
 * "Workspace leases"). Before this the task went back to the queue once a
 * second and logged — and rewrote its GitLab status note — on every attempt:
 * 158 retries in 2.5 minutes behind one long review view (2026-11-09).
 *
 * The state lives in the worker process, like the leases themselves: a
 * restart forgets both, so a task waiting across a restart simply starts a
 * new wait.
 */

/** A summary line at most this often while a task keeps waiting. */
export const WORKSPACE_BUSY_LOG_INTERVAL_MS = 60_000;
/** Jitter spread: each delay is scaled by a factor in [1 - x, 1 + x]. */
const JITTER = 0.2;
/** A wait record nobody touched for this long belongs to a task that left the queue another way. */
const STALE_WAIT_MS = 6 * 60 * 60_000;

/** Where the busy lease was met: before preparation (MR / known workspace) or after it (the prepared path). */
export type WorkspaceWaitStage = "before-prepare" | "after-prepare";

export interface WorkspaceWait {
  startedAt: number;
  attempts: number;
  lastSummaryAt: number;
  lastSeenAt: number;
  stage: WorkspaceWaitStage;
  /** The holder the GitLab status note currently names; undefined until one was written. */
  noteHolderKey?: string;
}

export type WorkspaceWaitStep =
  | { kind: "timeout"; message: string }
  | { kind: "retry"; delayMs: number; log?: string };

/**
 * Exponential backoff with jitter: `initial * 2^(attempt-1)`, scaled by
 * [0.8, 1.2] and capped at `retryMaxMs`. `attempt` counts from 1.
 */
export function workspaceBusyRetryDelayMs(
  attempt: number,
  config: Pick<WorkspaceBusyConfig, "retryInitialMs" | "retryMaxMs">,
  random: () => number = Math.random,
): number {
  const exponent = Math.min(Math.max(attempt, 1) - 1, 30);
  const base = Math.min(config.retryMaxMs, config.retryInitialMs * 2 ** exponent);
  const jittered = base * (1 - JITTER + 2 * JITTER * random());
  return Math.max(1, Math.min(config.retryMaxMs, Math.round(jittered)));
}

/** `95_000` → "1m35s"; whole seconds only. */
export function formatWaitDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

export function describeLeaseHolder(holder: LeaseHolder | undefined): string {
  return holder ? `${holder.trigger} task ${holder.taskId}` : "another task";
}

/** A stable key for "which holder the note names", so the note is rewritten only when it changes. */
export function leaseHolderKey(holder: LeaseHolder | undefined): string {
  return holder ? `${holder.trigger}:${holder.taskId}` : "unknown";
}

export class WorkspaceWaits {
  private readonly waits = new Map<string, WorkspaceWait>();

  constructor(
    private readonly config: WorkspaceBusyConfig,
    private readonly now: () => number = () => Date.now(),
    private readonly random: () => number = () => Math.random(),
  ) {}

  has(taskId: string): boolean {
    return this.waits.has(taskId);
  }

  get(taskId: string): WorkspaceWait | undefined {
    return this.waits.get(taskId);
  }

  /**
   * One more busy attempt for `taskId`: what to log, how long to wait, or —
   * past `maxWaitMs` — that waiting is over (the record is dropped then).
   */
  recordBusy(taskId: string, holder: LeaseHolder | undefined, stage: WorkspaceWaitStage): WorkspaceWaitStep {
    const now = this.now();
    this.prune(now);
    const existing = this.waits.get(taskId);
    const wait: WorkspaceWait = existing ?? { startedAt: now, attempts: 0, lastSummaryAt: now, lastSeenAt: now, stage };
    wait.attempts += 1;
    wait.lastSeenAt = now;
    wait.stage = stage;
    const waitedMs = now - wait.startedAt;
    const who = describeLeaseHolder(holder);
    if (this.config.maxWaitMs > 0 && waitedMs >= this.config.maxWaitMs) {
      this.waits.delete(taskId);
      return {
        kind: "timeout",
        message: `等待工作区超时：已等待 ${formatWaitDuration(waitedMs)}（重试 ${wait.attempts - 1} 次），工作区被 ${who} 占用`,
      };
    }
    this.waits.set(taskId, wait);
    const delayMs = workspaceBusyRetryDelayMs(wait.attempts, this.config, this.random);
    const next = `next retry in ${formatWaitDuration(delayMs)}`;
    if (!existing) {
      return { kind: "retry", delayMs, log: `Workspace is busy (held by ${who}); task returned to the queue, ${next}` };
    }
    if (now - wait.lastSummaryAt >= WORKSPACE_BUSY_LOG_INTERVAL_MS) {
      wait.lastSummaryAt = now;
      return {
        kind: "retry",
        delayMs,
        log: `Still waiting for workspace: waited ${formatWaitDuration(waitedMs)} over ${wait.attempts - 1} retries (held by ${who}); ${next}`,
      };
    }
    return { kind: "retry", delayMs };
  }

  /**
   * The lease was acquired at `stage`. A wait that began after preparation is
   * only over once that later lease is held too; returns the finished wait,
   * or undefined when there was none (or it is not over yet).
   */
  finish(taskId: string, stage: WorkspaceWaitStage): WorkspaceWait | undefined {
    const wait = this.waits.get(taskId);
    if (!wait || (wait.stage === "after-prepare" && stage === "before-prepare")) {
      return undefined;
    }
    this.waits.delete(taskId);
    return wait;
  }

  /** Whether the note should be rewritten to name `holder`; true at most once per holder. */
  claimNoteWrite(taskId: string, holder: LeaseHolder | undefined): boolean {
    const wait = this.waits.get(taskId);
    return wait !== undefined && wait.noteHolderKey !== leaseHolderKey(holder);
  }

  markNoteWritten(taskId: string, holder: LeaseHolder | undefined): void {
    const wait = this.waits.get(taskId);
    if (wait) wait.noteHolderKey = leaseHolderKey(holder);
  }

  forget(taskId: string): void {
    this.waits.delete(taskId);
  }

  private prune(now: number): void {
    for (const [taskId, wait] of this.waits) {
      if (now - wait.lastSeenAt > STALE_WAIT_MS) this.waits.delete(taskId);
    }
  }
}

export function workspaceAcquiredLog(wait: WorkspaceWait, now: number): string {
  return `Workspace acquired after waiting ${formatWaitDuration(now - wait.startedAt)} (${wait.attempts} retries)`;
}
