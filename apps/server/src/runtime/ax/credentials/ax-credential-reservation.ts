import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { AxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { Task } from "@ci-agent/shared";
import { sameAxExecution } from "../execution/checkpoint.ts";
import { AX_TERMINAL_CLEANUP_STATUSES, assertRunnerExecutionCheckpoint, hasRecoverableReportState, hasTerminalStatusNoteRecoveryState,
  isAxTerminalCleanupStatus, type AxTerminalCleanupStatus, type TaskStore } from "../../../store.ts";
import type { TaskExecutionCleanup } from "../../../ports/task-execution-cleanup.ts";
import { databaseClock, taskFromRow, TERMINAL_TASK_STATUSES } from "../../../prisma-store.ts";
import { taskAxSandboxRef } from "../task/sandbox.ts";
import { failedTaskAxControlledCreation } from "../task/task-controlled-backend.ts";
import { AX_SESSION_EXECUTION_PREFIX, axSessionExecutionId, axSessionStoppedForCleanup, lockOwnedAxSessionRuntime, readAxSessionCheckpoint } from "../session/runtime.ts";
import { assertControlledMrWriterRelease, type ControlledMrWriterReleaseGuard } from "../../../task-controlled-writer.ts";
import { taskControlHash, type TaskControlState } from "../../../task-control.ts";
import { hasTaskControlledRetentionState, isTaskControlledPrelaunch, assertTaskControlledBootstrapFailureStop, type TaskControlledRetentionRow } from "../../../task-controlled-retention.ts";
import { AX_CONTROLLED_BACKEND_STOP_FIELD, assertAxControlledBackendStop } from "../task/ax-controlled-backend-stop.ts";
import { hasAxOrdinaryWriterStopIntent, ordinaryWriterStopForRetirement } from "../task/ax-ordinary-stop-evidence.ts";
import { controlledAxExecutionKey, nativeCredentialKey as axNativeCredentialKey } from "../../native-credential-key.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import { axIssueWorkspaceWriterKey, axMergeRequestWriterKey } from "../workspace/writer-keys.ts";
import { AX_WORKSPACE_EXECUTION_PREFIX } from "../workspace/ax-workspace.ts";

// Key builders live in a leaf module so the controlled backend stop can use them
// without importing this module (which imports the stop path back).
export { axIssueWorkspaceWriterKey, axMergeRequestWriterKey, axNativeCredentialKey };

interface ReservationClaim { key: string; taskId: string; runOwner: string; attemptId: string; cleanupStatus?: AxTerminalCleanupStatus; mrWriter?: true; issueWriter?: true;
  session?: { sessionId: string; gitlabUserId: number } }
interface OwnedReservation extends ReservationClaim { token: string }

export type AxTerminalMrWriterClaim = OwnedReservation & { cleanupStatus: AxTerminalCleanupStatus; mrWriter: true };

export class AxCredentialBusyError extends Error {
  readonly statusCode = 409;
  readonly code = "credential_in_use";
  constructor() { super("凭证正在使用或写入结果未确认，请稍后重试"); }
}

/**
 * D-72 MR-6: why a native credential cannot take the sandbox's refreshed token back. `changed`: its files changed since
 * launch (another writer: a re-login, or a Docker task sharing the credential refreshed it); `deleted`: its row is gone;
 * `disabled`: it is disabled; `moved`: its storage directory is no longer the one the task launched with.
 */
export type AxCredentialWritebackRefusal = "changed" | "deleted" | "disabled" | "moved";

/** Thrown only before any byte of the credential was written, so the write it refused can be retried or discarded. */
export class AxCredentialWritebackRefusedError extends Error {
  constructor(readonly reason: AxCredentialWritebackRefusal, message: string) {
    super(message);
    this.name = "AxCredentialWritebackRefusedError";
  }
}

export const AX_TERMINAL_CLEANUP_LEASE_MS = 60_000;
export const AX_TERMINAL_CLEANUP_HEARTBEAT_MS = 20_000;

// Every lease below is judged and extended by PostgreSQL's clock_timestamp(),
// read inside the transaction after the Task row lock, never by this process's
// clock: replicas with skewed clocks must not take over or keep a lease early
// or late (!145 review). Same source as the checkpoint, TaskControl and AX
// Session leases.

/**
 * The tasks whose reservation rows AX terminal cleanup should look at (startup reconciliation and the AX background
 * sweep, D-72 MR-1 / MR-2): every task with a business row. Manual credential probes ("manual") are not a task's, and a
 * Session's rows (attempt AX_SESSION_EXECUTION_PREFIX…) are held under its task's id until the Session closes and are
 * settled by the Session's own reconciliation, so a task with only those is not a leftover. Also every cancelled,
 * superseded or failed task whose workspace stage execution never exited (the !650 / !652 sandbox leak, docs/development/ax-runtime.md, newest first).
 */
export async function listAxTerminalCleanupTaskIds(db: Pick<PrismaClient, "$queryRaw" | "axCredentialReservation" | "task">): Promise<string[]> {
  const rows = await db.axCredentialReservation.findMany({
    where: { backend: "ax", attemptId: { not: "manual" }, NOT: { attemptId: { startsWith: AX_SESSION_EXECUTION_PREFIX } } },
    select: { taskId: true }, distinct: ["taskId"],
  });
  // A task ended while one of its workspace stages ran holds no row (a workspace preparation takes none), and nothing
  // else stops that execution: until it is stopped and exited, its sandbox is never suspended and keeps an AX worker.
  const unfinished = await db.task.findMany({
    where: { status: { in: [...AX_TERMINAL_CLEANUP_STATUSES] }, AND: [
      { runnerExecutionJson: { path: ["backend"], equals: "ax" } },
      { runnerExecutionJson: { path: ["execution", "executionId"], string_starts_with: AX_WORKSPACE_EXECUTION_PREFIX } },
      { NOT: { runnerExecutionJson: { path: ["phase"], equals: "prepared" } } },
      { NOT: { runnerExecutionJson: { path: ["phase"], equals: "exited" } } },
    ] },
    orderBy: [{ completedAt: "desc" }, { id: "asc" }], take: AX_TERMINAL_UNFINISHED_WORKSPACE_LIMIT, select: { id: true },
  });
  // A successful stop can remove the last reservation after a transient
  // revocation failure. The unrevoked business token is its own retry signal.
  const unrevoked = await db.$queryRaw<Array<{ taskId: string }>>(Prisma.sql`
    SELECT p."taskId"
    FROM "ProxyTaskToken" p JOIN "Task" t ON t.id = p."taskId"
    WHERE p."sessionId" IS NULL AND p."revokedAt" IS NULL AND p."expiresAt" > CURRENT_TIMESTAMP
      AND t.status::text IN (${Prisma.join([...AX_TERMINAL_CLEANUP_STATUSES])})
      AND (t."runnerExecutionJson"->>'backend' = 'ax' OR t."payloadJson"->>'runnerRoute' = 'ax')
      AND t."payloadJson"#>>'{providerResolved,actual}' IN ('copilot', 'custom')
      AND jsonb_typeof(t."payloadJson"#>'{providerResolved,credentialId}') = 'string'
      AND t."payloadJson"#>>'{providerResolved,credentialId}' <> ''
    GROUP BY p."taskId"
    ORDER BY MIN(p."expiresAt") ASC, p."taskId" ASC
    LIMIT ${AX_TERMINAL_UNREVOKED_TOKEN_LIMIT}
  `).catch(() => {
    console.warn("AX terminal token retry lookup failed; continuing with existing cleanup candidates");
    return [];
  });
  return [...new Set([...rows.map((row) => row.taskId), ...unfinished.map((row) => row.id), ...unrevoked.map((row) => row.taskId)])];
}

/** How many unfinished workspace stages one listing returns; older ones come on later sweeps, once these exit. */
const AX_TERMINAL_UNFINISHED_WORKSPACE_LIMIT = 50;
const AX_TERMINAL_UNREVOKED_TOKEN_LIMIT = 50;

export async function expireAxOwnedTerminalClaim(
  db: Parameters<typeof databaseClock>[0],
  store: Pick<TaskStore, "updateTaskIfStatusAndRunOwner">,
  { taskId, status, runOwner }: Parameters<TaskExecutionCleanup["expireOwnedTerminalClaim"]>[0],
): Promise<void> {
  const now = await databaseClock(db);
  await store.updateTaskIfStatusAndRunOwner(taskId, status, runOwner, { runClaimUntil: now.toISOString() });
}

/** Separate terminal lease: never changes task status or grants StartProcess.
 * A live execution owner or another cleanup owner must finish/expire first. */
export async function claimAxTerminalCleanup(db: PrismaClient, taskId: string) {
  const runOwner = `ax-cleanup-${randomUUID()}`;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`);
    const now = await databaseClock(tx);
    const saved = await tx.task.updateMany({ where: { id: taskId, status: { in: [...AX_TERMINAL_CLEANUP_STATUSES] },
      runnerExecutionJson: { path: ["backend"], equals: "ax" },
      OR: [{ runClaimUntil: null }, { runClaimUntil: { lte: now } }] },
      data: { runOwner, runClaimUntil: new Date(now.getTime() + AX_TERMINAL_CLEANUP_LEASE_MS) } });
    if (!saved.count) return undefined;
    return taskFromRow((await tx.task.findUnique({ where: { id: taskId } }))!);
  });
}

/** Extends only the exact live cleanup lease; false means it expired or moved. */
export async function renewAxTerminalCleanup(db: PrismaClient, input: { taskId: string; cleanupStatus: AxTerminalCleanupStatus; runOwner: string }): Promise<boolean> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${input.taskId} FOR UPDATE`);
    const now = await databaseClock(tx);
    const saved = await tx.task.updateMany({ where: { id: input.taskId, status: input.cleanupStatus, runOwner: input.runOwner, runClaimUntil: { gt: now } },
      data: { runClaimUntil: new Date(now.getTime() + AX_TERMINAL_CLEANUP_LEASE_MS) } });
    return saved.count === 1;
  });
}

/** Database eligibility only; callers must fence session creation and confirm remote
 * deletion before clearing the saved route. No StartProcess permission is granted. */
export async function claimAxSandboxRetirement(
  db: PrismaClient,
  taskId: string,
  completedBefore: Date,
  matches?: (task: Task) => boolean,
) {
  if (!taskId || !Number.isFinite(completedBefore.getTime())) throw new Error("Invalid AX retirement cutoff");
  return db.$transaction(async (tx) => {
    if (completedBefore > await databaseClock(tx)) throw new Error("Invalid AX retirement cutoff");
    const row = await lockIdleAxSandboxTask(tx, taskId, completedBefore, true);
    if (!row || (matches && !matches(taskFromRow(row)))) return undefined;
    const now = await databaseClock(tx);
    return taskFromRow(await tx.task.update({ where: { id: taskId }, data: {
      runOwner: `ax-retirement-${randomUUID()}`, runClaimUntil: new Date(now.getTime() + 60_000),
    } }));
  });
}

/** Same eligibility as retirement, without its strict backend stop paths:
 * the claim fences terminal cleanup only for the suspend call and is then
 * restored exactly, so later retirement still sees the original owner. */
export async function claimAxSandboxIdleSuspend(db: PrismaClient, taskId: string, completedBefore: Date) {
  if (!taskId || !Number.isFinite(completedBefore.getTime())) throw new Error("Invalid AX idle suspend cutoff");
  return db.$transaction(async (tx) => {
    if (completedBefore > await databaseClock(tx)) throw new Error("Invalid AX idle suspend cutoff");
    const row = await lockIdleAxSandboxTask(tx, taskId, completedBefore, false);
    if (!row) return undefined;
    const previous = { runOwner: row.runOwner, runClaimUntil: row.runClaimUntil };
    const now = await databaseClock(tx);
    const task = taskFromRow(await tx.task.update({ where: { id: taskId }, data: {
      runOwner: `ax-sandbox-suspend-${randomUUID()}`, runClaimUntil: new Date(now.getTime() + 60_000),
    } }));
    return { task, previous };
  });
}

export async function releaseAxSandboxIdleSuspend(db: PrismaClient, claimed: { task: { id: string; runOwner?: string };
  previous: { runOwner: string | null; runClaimUntil: Date | null } }): Promise<void> {
  const released = await db.task.updateMany({ where: { id: claimed.task.id, runOwner: claimed.task.runOwner },
    data: { runOwner: claimed.previous.runOwner, runClaimUntil: claimed.previous.runClaimUntil } });
  if (released.count !== 1) throw new Error("AX idle suspend lost its Task claim");
}

/**
 * Phase 2 2.3-6b-1: a lease on a finished source Task (a review) while another business Task (its review view) reads the
 * Codex history in the source's sandbox (ax-source-sandbox-read.ts). Idle suspend, retirement and terminal cleanup all
 * claim this row only once its run claim has expired (lockIdleAxSandboxTask, claimAxTerminalCleanup), so they skip it
 * while the lease is live; a live claim of theirs makes this one "busy". Unlike idle suspend it does not require the
 * Task to hold no reservation or Session: reading needs no exclusive sandbox, only that it is not suspended or deleted
 * under the read. Restored exactly afterwards, as the idle suspend claim is.
 */
export const AX_SOURCE_READ_LEASE_MS = 60_000;
export const AX_SOURCE_READ_HEARTBEAT_MS = 20_000;
export interface AxSourceSandboxReadLease { task: Task; previous: { runOwner: string | null; runClaimUntil: Date | null } }

export async function claimAxSourceSandboxRead(db: PrismaClient, taskId: string):
  Promise<{ kind: "leased"; lease: AxSourceSandboxReadLease } | { kind: "busy" } | { kind: "ineligible" }> {
  if (!taskId) throw new Error("Invalid AX source sandbox read");
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`);
    if (!locked.length) return { kind: "ineligible" as const };
    const row = (await tx.task.findUnique({ where: { id: taskId } }))!;
    const task = taskFromRow(row);
    // Only a finished Task with a sandbox and an exited execution has history to read there.
    if (!TERMINAL_TASK_STATUSES.includes(task.status as typeof TERMINAL_TASK_STATUSES[number]) ||
        (task.payload as { runnerSandbox?: { backend?: string } } | undefined)?.runnerSandbox?.backend !== "ax" ||
        task.runnerExecution?.phase !== "exited") return { kind: "ineligible" as const };
    const now = await databaseClock(tx);
    if (row.runClaimUntil && row.runClaimUntil > now) return { kind: "busy" as const };
    const ref = taskAxSandboxRef(task);
    if (task.runnerExecution!.execution.task.name !== ref.name || task.runnerExecution!.execution.task.atespace !== ref.atespace) {
      throw new Error("AX source sandbox differs from execution route");
    }
    const leased = taskFromRow(await tx.task.update({ where: { id: taskId }, data: {
      runOwner: `ax-history-read-${randomUUID()}`, runClaimUntil: new Date(now.getTime() + AX_SOURCE_READ_LEASE_MS),
    } }));
    return { kind: "leased" as const, lease: { task: leased, previous: { runOwner: row.runOwner, runClaimUntil: row.runClaimUntil } } };
  });
}

/** Extends a live lease; false once it is no longer this lease's (expired and taken, or released). */
export async function renewAxSourceSandboxRead(db: PrismaClient, lease: AxSourceSandboxReadLease): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const now = await databaseClock(tx);
    const renewed = await tx.task.updateMany({ where: { id: lease.task.id, runOwner: lease.task.runOwner, runClaimUntil: { gt: now } },
      data: { runClaimUntil: new Date(now.getTime() + AX_SOURCE_READ_LEASE_MS) } });
    return renewed.count === 1;
  });
}

/**
 * Whether the reader may put a sandbox it resumed back into suspension: still its lease, and, as for idle suspend
 * (lockIdleAxSandboxTask), no reservation, open Session or Session runtime uses the sandbox now.
 */
export async function axSourceSandboxSuspendable(db: PrismaClient, lease: AxSourceSandboxReadLease, preparingSession?: { id: string; runOwner: string }): Promise<boolean> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${lease.task.id} FOR UPDATE`);
    const row = await tx.task.findUnique({ where: { id: lease.task.id } });
    const now = await databaseClock(tx);
    if (!row || row.runOwner !== lease.task.runOwner || !row.runClaimUntil || row.runClaimUntil <= now) return false;
    if (await tx.axCredentialReservation.count({ where: { taskId: lease.task.id } })) return false;
    if (!preparingSession) {
      return !(await tx.agentSession.count({ where: { taskId: lease.task.id, status: "OPEN" } }) ||
        await tx.axSessionRuntime.count({ where: { session: { taskId: lease.task.id } } }));
    }
    // The exact new Session has claimed its workspace, but has not yet
    // requested a sandbox. It needs this source's worker for its next step.
    const session = await tx.agentSession.findUnique({ where: { taskId: lease.task.id }, include: { axRuntime: true } });
    const runtime = session?.axRuntime;
    if (session?.id !== preparingSession.id || !runtime ||
        runtime.runOwner !== preparingSession.runOwner || runtime.runClaimUntil <= now) return false;
    const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
    return checkpoint.sourceReadPending === true &&
      checkpoint.execution.executionId === axSessionExecutionId(session.id, runtime.gitlabUserId, "workspace");
  });
}

/** Restores the claim the lease replaced; false when the lease was no longer this one's (nothing is changed then). */
export async function releaseAxSourceSandboxRead(db: PrismaClient, lease: AxSourceSandboxReadLease): Promise<boolean> {
  const released = await db.task.updateMany({ where: { id: lease.task.id, runOwner: lease.task.runOwner },
    data: { runOwner: lease.previous.runOwner, runClaimUntil: lease.previous.runClaimUntil } });
  return released.count === 1;
}

/** A closed source-read Session owns no destination. TTL retirement may finish its source cleanup. */
export function axClosedSourceCleanupFilter(task: Task): Prisma.AxSessionRuntimeWhereInput | undefined {
  if (task.runnerExecution?.phase !== "exited") return undefined;
  return { session: { taskId: task.id, status: "CLOSED" }, AND: [
    { checkpointJson: { path: ["sourceReadPending"], equals: true } },
    { checkpointJson: { path: ["sourceCleanupHash"], equals: task.runnerExecution.execution.requestHash } },
  ] };
}

async function lockIdleAxSandboxTask(tx: Prisma.TransactionClient, taskId: string, completedBefore: Date, allowStrictStop: boolean) {
  // The same Task row lock serializes credential acquisition/cleanup and competing sweepers.
  const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`);
  if (!locked.length) return undefined;
  const row = (await tx.task.findUnique({ where: { id: taskId } }))!;
  const task = taskFromRow(row);
  const now = await databaseClock(tx);
  if (!TERMINAL_TASK_STATUSES.includes(task.status as typeof TERMINAL_TASK_STATUSES[number]) ||
      !row.completedAt || row.completedAt >= completedBefore ||
      (row.runClaimUntil && row.runClaimUntil > now) ||
      hasRecoverableReportState(task.reportStatus) || hasTerminalStatusNoteRecoveryState(task) ||
      (task.payload as { runnerSandbox?: { backend?: string } } | undefined)?.runnerSandbox?.backend !== "ax") return undefined;
  const ref = taskAxSandboxRef(task);
  const checkpoint = task.runnerExecution;
  const ordinaryStop = hasAxOrdinaryWriterStopIntent(task);
  if (ordinaryStop && (!allowStrictStop || !ordinaryWriterStopForRetirement(task))) return undefined;
  // A route alone: the task ended (superseded, cancelled, failed at the retention limit) after its sandbox was bound and
  // before any execution, so nothing ran in it and it holds no reservation. Its sandbox is suspended and retired like any
  // other. A failed controlled creation may be inspected, but its intent and remote phase must match before deletion.
  // A prior ResumeTask can still finish on AX after the binding run ends,
  // so the idle sweep rechecks the route during the existing late-start window.
  if (!checkpoint) {
    if (hasTaskControlledRetentionState(task.payload) && !failedTaskAxControlledCreation(task)) return undefined;
    const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${taskId} FOR UPDATE`);
    if (controls.length) return undefined;
  } else if (!["prepared", "exited"].includes(checkpoint.phase) && !ordinaryStop) {
    if (!allowStrictStop || !(task.payload && Object.prototype.hasOwnProperty.call(task.payload, AX_CONTROLLED_BACKEND_STOP_FIELD))) return undefined;
    const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${taskId} FOR UPDATE`);
    assertAxControlledBackendStop(task, controls[0]);
  }
  if (checkpoint) assertRunnerExecutionCheckpoint(checkpoint, { ...checkpoint, revision: checkpoint.revision + 1 });
  if (checkpoint && (checkpoint.execution.task.name !== ref.name || checkpoint.execution.task.atespace !== ref.atespace)) {
    throw new Error("AX retirement sandbox differs from execution route");
  }
  const sourceCleanup = allowStrictStop ? axClosedSourceCleanupFilter(task) : undefined;
  const runtimes = await tx.axSessionRuntime.count({ where: { session: { taskId } } });
  if (await tx.axCredentialReservation.count({ where: { taskId } }) ||
    await tx.agentSession.count({ where: { taskId, status: "OPEN" } }) ||
    (runtimes && !(runtimes === 1 && sourceCleanup && await tx.axSessionRuntime.findFirst({ where: sourceCleanup })))) return undefined;
  return row;
}

export async function acquireAxCredentialReservation(db: PrismaClient, input: ReservationClaim) {
  validate(input);
  if (input.cleanupStatus !== undefined) throw new Error("AX terminal cleanup cannot acquire a new credential reservation");
  try {
    return await db.$transaction(async (tx) => {
      const task = await lockedTask(tx, input, true, true);
      if (!input.mrWriter && !input.issueWriter) {
        const writerKey = task.mergeRequest ? axMergeRequestWriterKey(task.project.id, task.mergeRequest.iid) : task.issue ? axIssueWorkspaceWriterKey(task.id) : undefined;
        const bindings = await tx.axCredentialReservation.findMany({ where: { taskId: input.taskId } });
        if (bindings.some(row => row.key !== input.key && row.key !== writerKey)) throw new Error("AX task already binds another native credential");
      }
      const existing = await tx.axCredentialReservation.findUnique({ where: { key: input.key } });
      if (existing) {
        // Session and business executions can share a Task id, but never an
        // unbound reservation. Only ordinary business workspace stages advance.
        const mayAdvance = !input.session && !/^session-(?:agent|app-server)-[a-f0-9]{64}$/.test(existing.attemptId) && (input.mrWriter || input.issueWriter);
        return existing.backend === "ax" && existing.taskId === input.taskId && (existing.attemptId === input.attemptId || mayAdvance) ? existing : undefined;
      }
      return tx.axCredentialReservation.create({ data: { key: input.key, taskId: input.taskId, attemptId: input.attemptId } });
    });
  } catch (error) {
    // The unique key arbitrates contenders on different Task rows. No command
    // or file write has happened, so a lost insertion is simply busy.
    if (isUniqueConflict(error)) return undefined;
    throw error;
  }
}

/** Must succeed before any native StartProcess; identity cannot change until release. */
export async function bindAxCredentialExecution(db: PrismaClient, input: OwnedReservation, execution: AxExecution): Promise<void> {
  validateExecution(execution);
  if (execution.executionId !== input.attemptId) throw new Error("AX reservation differs from the execution attempt");
  if (input.cleanupStatus !== undefined) throw new Error("AX terminal cleanup cannot bind a new execution");
  await db.$transaction(async (tx) => {
    const task = await lockedTask(tx, input, true);
    const row = await owned(tx, input, !!input.session || (!input.mrWriter && !input.issueWriter));
    if (input.session && task.runnerExecution?.execution.executionId === execution.executionId &&
        !sameAxExecution(task.runnerExecution.execution, execution)) throw new Error("AX Session credential binding differs from its saved execution");
    if (task.runnerExecution && (task.runnerExecution.execution.task.name !== execution.task.name ||
        task.runnerExecution.execution.task.atespace !== execution.task.atespace)) throw new Error("AX credential reservation cannot move to another sandbox");
    if (row.executionJson) {
      const before = boundExecution(row.executionJson);
      if (before.executionId !== row.attemptId) throw new Error("AX saved reservation differs from its attempt");
      if (sameAxExecution(before, execution)) return;
      if (!input.mrWriter && !input.issueWriter) throw new Error("AX credential reservation already binds another execution");
      confirmed(task, row.executionJson, input.session);
      await confirmedBootstrapFailure(tx, task, input.session);
      if (task.runnerExecution!.exitCode !== 0) throw new Error("AX workspace stage cannot advance after a failed execution");
    }
    const agentResult = input.mrWriter || input.issueWriter ? readAxMrAgentResult(row.executionJson) ??
      (input.issueWriter ? readAxMrAgentResult(((task.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult ?? null) as Prisma.JsonValue) : undefined) : undefined;
    if (input.issueWriter && (!agentResult || agentResult.execution.task.name !== execution.task.name ||
        agentResult.execution.task.atespace !== execution.task.atespace)) throw new Error("AX Issue postflight requires its completed native execution");
    await tx.axCredentialReservation.update({ where: { key: input.key, backend: "ax" }, data: { attemptId: input.attemptId,
      executionJson: { ...execution, ...(agentResult ? { agentResult } : {}) } as unknown as Prisma.InputJsonValue } });
  });
}

/** The durable marker is committed BEFORE filesystem I/O. On failure or crash
 * it stays occupied; never automatically replay an unknown credential write. */
export async function writeAxReservedCredential(db: PrismaClient, input: OwnedReservation, write: () => Promise<void>): Promise<"written" | "already-completed"> {
  const operation = randomUUID();
  const begin = await db.$transaction(async (tx) => {
    const task = await lockedTask(tx, input);
    const row = await owned(tx, input);
    confirmed(task, row.executionJson, input.session);
    await confirmedBootstrapFailure(tx, task, input.session);
    if (row.syncComplete) return false;
    if (row.syncOperationToken) throw new Error("AX credential write is unconfirmed; inspect the original writer before recovery");
    await tx.axCredentialReservation.update({ where: { key: input.key, backend: "ax" }, data: { syncOperationToken: operation } });
    return true;
  });
  if (!begin) return "already-completed";
  try {
    await write();
  } catch (error) {
    // D-72 MR-6: a refusal before any write leaves nothing unconfirmed; clear this operation's mark so the reservation can be
    // written or discarded again instead of waiting forever for an inspection.
    if (error instanceof AxCredentialWritebackRefusedError) {
      await db.axCredentialReservation.updateMany({ where: { key: input.key, backend: "ax", token: input.token, taskId: input.taskId,
        attemptId: input.attemptId, syncOperationToken: operation, syncComplete: false }, data: { syncOperationToken: null } });
    }
    throw error;
  }
  // Even if this Worker lost its claim DURING the write, it may record the
  // completion of this exact operation. It cannot release or start anything.
  const saved = await db.axCredentialReservation.updateMany({ where: { key: input.key, backend: "ax", token: input.token,
    taskId: input.taskId, attemptId: input.attemptId, syncOperationToken: operation, syncComplete: false }, data: { syncComplete: true } });
  if (saved.count !== 1) throw new Error("AX credential write completion lost its reservation");
  return "written";
}

/**
 * `keepStageResult` (phase 2 2.3-1): a non-initial stage of a task with several stages (a handler's own rounds) also
 * keeps its result under its execution id in `axNativeStageResults`, so a reclaimed run restores each stage's own.
 */
export async function releaseAxCredentialReservation(db: PrismaClient, input: OwnedReservation, writer?: OwnedReservation,
  options?: { keepStageResult?: boolean }): Promise<void> {
  await db.$transaction(async (tx) => {
    const task = await lockedTask(tx, input);
    const row = await owned(tx, input);
    confirmed(task, row.executionJson, input.session);
    await confirmedBootstrapFailure(tx, task, input.session);
    if (!row.syncComplete) throw new Error("AX credential refresh has not completed");
    if (input.session) {
      if (writer) throw new Error("AX Session releases its workspace writer separately");
      // Session cleanup must not replace the business Task's native result.
      await tx.axCredentialReservation.delete({ where: { key: input.key, backend: "ax" } });
      return;
    }
    const execution = boundExecution(row.executionJson!);
    const agentResult = { execution, exitCode: task.runnerExecution!.exitCode!,
      providerResolved: (task.payload as { providerResolved?: unknown } | undefined)?.providerResolved ?? {} };
    const completed = { ...execution, agentResult } as unknown as Prisma.InputJsonValue;
    if (writer) {
      if (writer.taskId !== input.taskId || writer.runOwner !== input.runOwner || writer.attemptId !== input.attemptId) throw new Error("AX native result differs from the MR writer");
      await lockedTask(tx, { ...writer, mrWriter: true });
      const mr = await owned(tx, writer);
      confirmed(task, mr.executionJson);
      await confirmedBootstrapFailure(tx, task, input.session);
      await tx.axCredentialReservation.update({ where: { key: writer.key, backend: "ax" }, data: { executionJson: completed } });
    }
    const payload: Record<string, unknown> = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload as Record<string, unknown> : {};
    const stageResults = options?.keepStageResult ? { axNativeStageResults: {
      ...(payload.axNativeStageResults && typeof payload.axNativeStageResults === "object" ? payload.axNativeStageResults as Record<string, unknown> : {}),
      [execution.executionId]: completed } } : {};
    await tx.task.update({ where: { id: input.taskId }, data: { payloadJson: { ...payload, axNativeResult: completed, ...stageResults } as Prisma.InputJsonValue } });
    await tx.axCredentialReservation.delete({ where: { key: input.key, backend: "ax" } });
  });
}

/** A provider stage's claim: no reservation key, since a provider stage holds no native credential reservation. */
interface AxProviderStageClaim { taskId: string; runOwner: string; attemptId: string }
function validateProviderStage(claim: AxProviderStageClaim) {
  if (!claim.taskId || !claim.runOwner || !/^[A-Za-z0-9_-]{1,128}$/.test(claim.attemptId)) throw new Error("Invalid AX provider stage claim");
}

/**
 * Completion of a provider (non-native: Copilot or a custom gateway) agent stage (phase2 2.8 N2). Records the same
 * `agentResult` a native stage leaves on the Task (and on the MR writer row when the stage held it), so later stages,
 * the Issue postflight and recovery read it the same way; there is no credential reservation to delete. Under the
 * Task's row lock the stage's own execution must have exited. With the writer the lock is the writer's (lockedTask:
 * its key names the Task's MR); without one it is the Task's claim alone (lockClaimedTask), as no reservation key exists.
 */
export async function recordAxProviderAgentResult(
  db: PrismaClient,
  claim: AxProviderStageClaim,
  writer?: OwnedReservation,
): Promise<void> {
  validateProviderStage(claim);
  if (writer && (!writer.mrWriter || writer.taskId !== claim.taskId || writer.runOwner !== claim.runOwner || writer.attemptId !== claim.attemptId)) {
    throw new Error("AX provider result differs from the MR writer");
  }
  await db.$transaction(async (tx) => {
    const task = writer ? await lockedTask(tx, writer) : await lockClaimedTask(tx, claim);
    const taskExecution = (task.runnerExecution?.execution ?? null) as unknown as Prisma.JsonValue | null;
    const executionJson = writer ? (await owned(tx, writer)).executionJson : taskExecution;
    confirmed(task, executionJson);
    await confirmedBootstrapFailure(tx, task);
    const execution = boundExecution(executionJson!);
    if (execution.executionId !== claim.attemptId) throw new Error("AX provider result differs from the requested stage");
    const agentResult = { execution, exitCode: task.runnerExecution!.exitCode!,
      providerResolved: (task.payload as { providerResolved?: unknown } | undefined)?.providerResolved ?? {} };
    const completed = { ...execution, agentResult } as unknown as Prisma.InputJsonValue;
    if (writer) await tx.axCredentialReservation.update({ where: { key: writer.key, backend: "ax" }, data: { executionJson: completed } });
    const payload: Record<string, unknown> = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload as Record<string, unknown> : {};
    await tx.task.update({ where: { id: claim.taskId }, data: { payloadJson: { ...payload, axNativeResult: completed } as Prisma.InputJsonValue } });
  });
}

/**
 * Recovery of a provider stage without a writer (phase2 2.8 N2): under the Task's claim and row lock, this stage's
 * own saved result (by execution id, in its sandbox), with its recorded provider attribution restored, as
 * restoreAxNativeAgentResult does for a native stage. A stage holding the MR writer restores through that function.
 */
export async function restoreAxProviderAgentResult(db: PrismaClient, claim: AxProviderStageClaim) {
  validateProviderStage(claim);
  return db.$transaction(async (tx) => {
    const task = await lockClaimedTask(tx, claim);
    const payload: Record<string, unknown> = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload as Record<string, unknown> : {};
    const result = readAxMrAgentResult((payload.axNativeResult ?? null) as Prisma.JsonValue);
    if (!result || result.execution.executionId !== claim.attemptId) throw new Error("AX completed provider result differs from the requested stage");
    const route = task.runnerExecution?.execution.task;
    if (!route || route.name !== result.execution.task.name || route.atespace !== result.execution.task.atespace) throw new Error("AX completed provider result cannot move sandbox");
    await tx.task.update({ where: { id: claim.taskId }, data: { payloadJson: { ...payload, providerResolved: result.providerResolved } as Prisma.InputJsonValue } });
    return result;
  });
}

/** Kept on the Task and optional MR ledger, without storing credential files. */
export function readAxMrAgentResult(json: Prisma.JsonValue | null) {
  const value = (json as { agentResult?: { execution: AxExecution; exitCode: number; providerResolved: Record<string, unknown> } } | null)?.agentResult;
  if (!value) return undefined;
  validateExecution(value.execution);
  if (!Number.isSafeInteger(value.exitCode) || value.exitCode < 0 || value.exitCode > 255 ||
      !value.providerResolved || typeof value.providerResolved !== "object" || Array.isArray(value.providerResolved)) throw new Error("Invalid AX completed native result");
  const current = boundExecution(json!);
  if (value.execution.task.name !== current.task.name || value.execution.task.atespace !== current.task.atespace) throw new Error("AX completed native result changed sandbox");
  return value;
}

export async function restoreAxNativeAgentResult(db: PrismaClient, input: ReservationClaim, writer?: OwnedReservation) {
  if (input.session) throw new Error("AX Session cannot restore business Task provider metadata");
  if (writer && (!input.mrWriter || writer.key !== input.key || writer.taskId !== input.taskId ||
      writer.runOwner !== input.runOwner || writer.attemptId !== input.attemptId)) throw new Error("AX native result differs from the MR writer");
  return db.$transaction(async (tx) => {
    const task = await lockedTask(tx, input);
    const row = writer ? await owned(tx, writer, false) : undefined;
    const payload: Record<string, unknown> = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload as Record<string, unknown> : {};
    const latest = readAxMrAgentResult(row?.executionJson ?? null) ?? readAxMrAgentResult((payload.axNativeResult ?? null) as Prisma.JsonValue);
    // Phase 2 2.3-1: a stage that is not the latest restores its own kept result (releaseAxCredentialReservation's keepStageResult).
    const staged = !writer && latest?.execution.executionId !== input.attemptId && payload.axNativeStageResults && typeof payload.axNativeStageResults === "object"
      ? readAxMrAgentResult(((payload.axNativeStageResults as Record<string, unknown>)[input.attemptId] ?? null) as Prisma.JsonValue) : undefined;
    const result = staged ?? latest;
    if (!result || result.execution.executionId !== input.attemptId) throw new Error("AX completed native result differs from the requested stage");
    const route = task.runnerExecution?.execution.task;
    if (!route || route.name !== result.execution.task.name || route.atespace !== result.execution.task.atespace) throw new Error("AX completed native result cannot move sandbox");
    if (writer && row && !readAxMrAgentResult(row.executionJson)) {
      const execution = row.executionJson ? boundExecution(row.executionJson) : task.runnerExecution?.execution;
      if (!execution || execution.task.name !== result.execution.task.name || execution.task.atespace !== result.execution.task.atespace) throw new Error("AX completed native result cannot move sandbox");
      await tx.axCredentialReservation.update({ where: { key: writer.key, backend: "ax" }, data: { attemptId: execution.executionId,
        executionJson: { ...execution, agentResult: result } as unknown as Prisma.InputJsonValue } });
    }
    await tx.task.update({ where: { id: input.taskId }, data: { payloadJson: { ...payload, providerResolved: result.providerResolved } as Prisma.InputJsonValue } });
    return result;
  });
}

/** The same durable ledger excludes MR writers across credentials/Workers.
 * Its key is checked under the Task lock; credential synchronization is separate.
 * ponytail: share the ledger while both require non-expiring ownership; split
 * only if their storage/recovery policies diverge. */
export async function releaseAxWorkspaceWriter(db: PrismaClient, input: OwnedReservation, controlledMr?: ControlledMrWriterReleaseGuard): Promise<void> {
  await db.$transaction(async (tx) => {
    const task = await lockedTask(tx, input.issueWriter ? input : { ...input, mrWriter: true });
    if (controlledMr) {
      if (!input.mrWriter || input.issueWriter || input.session || input.cleanupStatus || !task.mergeRequest) throw new Error("Controlled MR release requires its original business writer");
      // Same Task -> Control -> lifecycle order as controlled postflight and
      // retention. NOWAIT refuses competing lifecycle writes instead of adding
      // a wait edge to older lifecycle/Task transaction paths.
      const controls = await tx.$queryRaw<Array<{ revision: number; epoch: number; mode: string; bindingHash: string; stateJson: unknown }>>(
        Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${task.id} FOR UPDATE`);
      const control = controls[0], state = control?.stateJson as TaskControlState | undefined;
      if (!state || control.revision !== state.revision || control.epoch !== state.epoch || control.mode !== state.mode
        || control.bindingHash !== state.bindingHash || taskControlHash(state) !== controlledMr.controlStateHash) throw new Error("Controlled MR release changed its frozen state");
      assertControlledMrWriterRelease(task, state, controlledMr);
      const lifecycle = await tx.$queryRaw<Array<{ status: string; generation: number; headSha: string | null }>>(Prisma.sql`SELECT status, generation, "headSha"
        FROM "MergeRequestLifecycle" WHERE "projectId" = ${task.project.id} AND "mergeRequestIid" = ${task.mergeRequest.iid} FOR SHARE NOWAIT`);
      if (lifecycle[0]?.status !== "OPEN" || lifecycle[0]?.generation !== controlledMr.generation) throw new Error("Controlled MR release changed its lifecycle generation");
      if (controlledMr.kind === "handoff-failure" && lifecycle[0].headSha !== controlledMr.finalHeadSha) throw new Error("Controlled MR failed handoff changed its canonical HEAD");
      const key = controlledAxExecutionKey(task.id, state.launch.credentialId, providerResolvedFromTask(task)?.gateway);
      const native = await tx.axCredentialReservation.findFirst({ where: { taskId: task.id, backend: "ax", key }, select: { key: true } });
      if (native) throw new Error("Controlled MR release still holds the native credential");
      const live = await tx.$queryRaw<Array<{ live: boolean }>>(Prisma.sql`SELECT EXISTS(SELECT 1 FROM "Task" WHERE id = ${task.id}
        AND status::text = 'RUNNING' AND "runOwner" = ${input.runOwner} AND "runClaimUntil" > clock_timestamp()) AS live`);
      if (!live[0]?.live) throw new Error("Controlled MR release lost its live Task claim");
    }
    const row = await owned(tx, input);
    confirmed(task, row.executionJson, input.session);
    await confirmedBootstrapFailure(tx, task, input.session);
    await tx.axCredentialReservation.delete({ where: { key: input.key, backend: "ax" } });
  }, controlledMr ? { isolationLevel: "Serializable" } : undefined);
}

/** The terminal provider fallback uses a physical stop receipt and never alters the execution exit record. */
export async function withAxTerminalMrWriterClaim<T>(db: PrismaClient, input: AxTerminalMrWriterClaim,
  operation: (tx: Prisma.TransactionClient, task: Task) => Promise<T>): Promise<T> {
  return db.$transaction(async tx => {
    const task = await lockedTask(tx, input);
    const row = await owned(tx, input);
    const state = task.runnerExecution;
    if (input.session || state?.phase !== "unconfirmed" || !state.processId || state.execution.executionId !== input.attemptId ||
      !row.executionJson || !sameAxExecution(boundExecution(row.executionJson), state.execution) || row.syncOperationToken || row.syncComplete ||
      await tx.axCredentialReservation.count({ where: { taskId: task.id, backend: "ax" } }) !== 1 ||
      await tx.agentSession.count({ where: { taskId: task.id, status: "OPEN" } }) !== 0) {
      throw new Error("AX physical stop requires the original terminal MR writer alone");
    }
    return operation(tx, task);
  });
}

/** Release only preparation proven not to have started: unbound, or a terminal
 * Task fenced before its starting checkpoint. Uncertain writers stay held. */
export async function releaseAxUnstartedCredentialReservation(db: PrismaClient, input: OwnedReservation): Promise<void> {
  await db.$transaction(async (tx) => {
    const task = await lockedTask(tx, input, false, true);
    const row = await owned(tx, input);
    const state = task.runnerExecution;
    const bound = row.executionJson ? boundExecution(row.executionJson) : undefined;
    let sessionPrelaunch = false;
    if (input.session) {
      const session = (await tx.agentSession.findUnique({ where: { id: input.session.sessionId } }))!;
      const now = (await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`))[0]!.now;
      if (session.status === "OPEN" && session.expiresAt > now) throw new Error("AX Session prelaunch cleanup requires a closed or expired session");
      sessionPrelaunch = !!state && (
        (state.phase === "prepared" && state.execution.executionId === input.attemptId && (!bound || sameAxExecution(bound, state.execution))) ||
        (state.phase === "exited" && state.exitCode === 0 && state.execution.executionId === axSessionExecutionId(input.session.sessionId, input.session.gitlabUserId, "workspace") &&
          (!bound || (bound.executionId === input.attemptId && bound.task.name === state.execution.task.name && bound.task.atespace === state.execution.task.atespace))));
    }
    const terminalPrelaunch = input.cleanupStatus !== undefined && bound?.executionId === input.attemptId && state && (
      (state.phase === "prepared" && sameAxExecution(bound, state.execution)) ||
      (state.phase === "exited" && state.execution.executionId !== input.attemptId &&
        bound.task.name === state.execution.task.name && bound.task.atespace === state.execution.task.atespace));
    let controlledPrelaunch = false;
    if (input.cleanupStatus !== undefined && !input.session && row.executionJson === null && state?.execution.executionId === input.attemptId
      && await tx.axCredentialReservation.count({ where: { key: input.key, backend: "ax", token: input.token, taskId: task.id, attemptId: input.attemptId,
        executionJson: { equals: Prisma.DbNull } } }) === 1) {
      const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${task.id} FOR UPDATE`);
      controlledPrelaunch = isTaskControlledPrelaunch(task, controls[0]);
    }
    const unboundControlledIntent = input.cleanupStatus !== undefined && !input.session && !row.executionJson && state
      && Object.prototype.hasOwnProperty.call(state, "controlledRuntime");
    if (row.syncOperationToken || row.syncComplete || (unboundControlledIntent && !controlledPrelaunch)
      || (!(terminalPrelaunch || sessionPrelaunch || controlledPrelaunch) && (row.executionJson || state?.execution.executionId === input.attemptId))) {
      throw new Error("AX credential preparation already has execution or write state");
    }
    await tx.axCredentialReservation.delete({ where: { key: input.key, backend: "ax" } });
  });
}

/** Manual writers must use the same key. `write` is a local, in-process write:
 * once it settles (resolved or thrown) no writer remains, so the reservation is
 * released either way. Holding it after a failure would only lock the
 * credential until someone edits the database, and would not repair a
 * half-written file. A failed write's own error wins over a release failure,
 * which is logged instead. */
export async function withAxManualCredentialWrite<T>(db: PrismaClient, key: string, write: () => Promise<T>): Promise<T> {
  const row = await acquireAxManualCredentialReservation(db, key);
  let result: T;
  try {
    result = await write();
  } catch (error) {
    await releaseAxManualCredentialReservation(db, row).catch((releaseError: unknown) => {
      console.error("AX manual credential reservation release failed after a failed write; reservation retained",
        { key, error: releaseError instanceof Error ? releaseError.message : String(releaseError) });
    });
    throw error;
  }
  await releaseAxManualCredentialReservation(db, row);
  return result;
}

/** A long-lived login records its stable resource name in operationId before launch. */
export async function acquireAxManualCredentialReservation(db: PrismaClient, key: string, operationId = `manual-${randomUUID()}`) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid AX native credential key");
  if (!/^manual[-:][A-Za-z0-9_.:-]{1,240}$/.test(operationId)) throw new Error("Invalid AX manual credential operation");
  try { return await db.axCredentialReservation.create({ data: { key, taskId: operationId, attemptId: "manual" } }); }
  catch (error) {
    if (isUniqueConflict(error)) throw new AxCredentialBusyError();
    throw error;
  }
}

/** Caller must confirm all its writers stopped; timers and attach close are insufficient. */
export async function releaseAxManualCredentialReservation(db: PrismaClient,
  row: Pick<Awaited<ReturnType<typeof acquireAxManualCredentialReservation>>, "key" | "token" | "taskId" | "attemptId">): Promise<void> {
  if (row.attemptId !== "manual" || !/^manual[-:]/.test(row.taskId)) throw new Error("AX manual credential reservation ownership changed");
  const deleted = await db.axCredentialReservation.deleteMany({ where: { key: row.key, backend: "ax", token: row.token, taskId: row.taskId, attemptId: "manual",
    executionJson: { equals: Prisma.DbNull } } });
  if (deleted.count !== 1) throw new Error("AX manual credential write lost its reservation");
}

/** One child writer at a time; persist its resource BEFORE invoking the runner. */
export async function bindAxManualProbe(db: PrismaClient, row: Parameters<typeof releaseAxManualCredentialReservation>[1], resourceName: string): Promise<void> {
  if (row.attemptId !== "manual" || !/^manual[-:]/.test(row.taskId) || !/^[A-Za-z0-9_.-]{1,240}$/.test(resourceName)) throw new Error("Invalid AX manual probe identity");
  const saved = await db.axCredentialReservation.updateMany({ where: { key: row.key, backend: "ax", token: row.token, taskId: row.taskId, attemptId: "manual",
    executionJson: { equals: Prisma.DbNull } }, data: { executionJson: { kind: "native-probe", resourceName } } });
  if (saved.count !== 1) throw new AxCredentialBusyError();
}

/** Only after the exact child's remote stop receipt. Failure keeps its identity. */
export async function completeAxManualProbe(db: PrismaClient, row: Parameters<typeof releaseAxManualCredentialReservation>[1], resourceName: string): Promise<void> {
  const saved = await db.axCredentialReservation.updateMany({ where: { key: row.key, backend: "ax", token: row.token, taskId: row.taskId, attemptId: "manual",
    executionJson: { equals: { kind: "native-probe", resourceName } } }, data: { executionJson: Prisma.DbNull } });
  if (saved.count !== 1) throw new Error("AX manual probe completion lost its reservation");
}

async function lockedTask(tx: Prisma.TransactionClient, input: ReservationClaim, requireOpen = false, allowUnboundAppServer = false) {
  validate(input);
  if (input.session) {
    const { runtime } = await lockOwnedAxSessionRuntime(tx, { ...input, ...input.session }, requireOpen);
    const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
    const agentId = axSessionExecutionId(input.session.sessionId, input.session.gitlabUserId, "agent");
    const workspaceId = axSessionExecutionId(input.session.sessionId, input.session.gitlabUserId, "workspace");
    const appServerId = axSessionExecutionId(input.session.sessionId, input.session.gitlabUserId, "app-server");
    const preparedWorkspace = checkpoint.execution.executionId === workspaceId && checkpoint.phase === "exited" && checkpoint.exitCode === 0;
    let execution: Task["runnerExecution"] = checkpoint;
    if (input.attemptId === appServerId) {
      const guest = checkpoint.credentialGuest;
      const preparing = allowUnboundAppServer && !guest?.appServer && (checkpoint.phase === "prepared" || preparedWorkspace);
      if (guest?.phase !== "ready" || (!preparing && guest.appServer?.execution.executionId !== appServerId) ||
          input.mrWriter || input.issueWriter) throw new Error("AX Session credential reservation requires its app-server stage");
      execution = guest.appServer;
    } else if (input.attemptId !== agentId || !(checkpoint.execution.executionId === agentId || preparedWorkspace)) {
      throw new Error("AX Session credential reservation requires its agent stage");
    }
    const business = taskFromRow((await tx.task.findUnique({ where: { id: input.taskId } }))!);
    const task = { ...business, status: "RUNNING" as const, runOwner: runtime.runOwner,
      runClaimUntil: runtime.runClaimUntil.toISOString(), runnerExecution: execution };
    if (input.mrWriter && (!task.mergeRequest || input.key !== axMergeRequestWriterKey(task.project.id, task.mergeRequest.iid))) {
      throw new Error("AX writer reservation differs from the Session MR");
    }
    if (input.issueWriter) throw new Error("AX Session has an independent Issue workspace");
    return task;
  }
  const task = await lockClaimedTask(tx, input);
  if (input.mrWriter && (!task.mergeRequest || input.key !== axMergeRequestWriterKey(task.project.id, task.mergeRequest.iid))) {
    throw new Error("AX writer reservation differs from the Task MR");
  }
  if (input.issueWriter && (!task.issue || task.mergeRequest || input.key !== axIssueWorkspaceWriterKey(task.id))) {
    throw new Error("AX writer reservation differs from the Task Issue workspace");
  }
  return task;
}
/** The business Task's row lock under its live claim; lockedTask's non-Session part, also used where no reservation row exists. */
async function lockClaimedTask(tx: Prisma.TransactionClient, input: { taskId: string; runOwner: string; cleanupStatus?: AxTerminalCleanupStatus }) {
  // A short row lock fences claim changes while granting/binding/releasing.
  const locked = await tx.task.updateMany({ where: { id: input.taskId, status: input.cleanupStatus ?? "RUNNING", runOwner: input.runOwner,
    runClaimUntil: { gt: await databaseClock(tx) } }, data: { runOwner: input.runOwner } });
  if (!locked.count) throw new Error("AX credential reservation requires a live Task claim");
  const task = taskFromRow((await tx.task.findUnique({ where: { id: input.taskId } }))!);
  // Waiting for the row lock may outlive the lease used by the SQL predicate:
  // read the database clock again now that the row is locked.
  if (!(Date.parse(task.runClaimUntil ?? "") > (await databaseClock(tx)).getTime())) throw new Error("AX credential reservation requires a live Task claim");
  return task;
}
async function owned(tx: Prisma.TransactionClient, input: OwnedReservation, matchAttempt = true) {
  const row = await tx.axCredentialReservation.findUnique({ where: { key: input.key, backend: "ax" } });
  if (!row || row.token !== input.token || row.taskId !== input.taskId || (matchAttempt && row.attemptId !== input.attemptId)) throw new Error("AX credential reservation ownership changed");
  return row;
}
function confirmed(task: ReturnType<typeof taskFromRow>, json: Prisma.JsonValue | null, session?: ReservationClaim["session"]) {
  const stopped = task.runnerExecution && (session ? axSessionStoppedForCleanup(task.runnerExecution) : task.runnerExecution.phase === "exited");
  if (!json || !stopped || !sameAxExecution(boundExecution(json), task.runnerExecution!.execution)) {
    throw new Error("AX credential reservation requires its confirmed execution exit");
  }
}
async function confirmedBootstrapFailure(tx: Prisma.TransactionClient, task: ReturnType<typeof taskFromRow>, session?: ReservationClaim["session"]) {
  // A Session's existing locked runtime owns its separate checkpoint. The
  // business Task's bootstrap marker cannot replace that stop authority.
  if (session) return;
  const record = (task.runnerExecution as typeof task.runnerExecution & { controlledRuntime?: Record<string, unknown> })?.controlledRuntime;
  const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload as Record<string, unknown> : undefined;
  if (!(record && Object.prototype.hasOwnProperty.call(record, "bootstrapFailure"))
    && !(payload && Object.prototype.hasOwnProperty.call(payload, "runnerControlledBootstrapFailureStop"))) return;
  const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${task.id} FOR UPDATE`);
  assertTaskControlledBootstrapFailureStop(task, controls[0]);
}
/** A reservation row's bound execution, validated as a checkpoint identity (throws on a malformed one). */
export function boundExecution(json: Prisma.JsonValue): AxExecution {
  const execution = json as unknown as AxExecution;
  validateExecution(execution);
  return execution;
}
function validateExecution(execution: AxExecution) {
  assertRunnerExecutionCheckpoint(undefined, { backend: "ax", revision: 0, execution, phase: "prepared", offsets: { stdout: 0, stderr: 0 } });
}
function validate(input: ReservationClaim) {
  if (!input.session && /^session-(?:agent|app-server)-[a-f0-9]{64}$/.test(input.attemptId)) throw new Error("AX Session attempt requires its user identity");
  if (input.session && (input.cleanupStatus !== undefined || !input.session.sessionId || !Number.isSafeInteger(input.session.gitlabUserId) || input.session.gitlabUserId <= 0)) {
    throw new Error("Invalid AX Session credential claim");
  }
  if (input.mrWriter && input.issueWriter) throw new Error("AX workspace writer cannot be both MR and Issue");
  if (input.cleanupStatus !== undefined && !isAxTerminalCleanupStatus(input.cleanupStatus)) throw new Error("Invalid AX terminal cleanup status");
  if (!/^[a-f0-9]{64}$/.test(input.key) || !input.taskId || !input.runOwner || !/^[A-Za-z0-9_-]{1,128}$/.test(input.attemptId)) throw new Error("Invalid AX credential reservation claim");
}
function isUniqueConflict(error: unknown): boolean { return !!error && typeof error === "object" && "code" in error && error.code === "P2002"; }
