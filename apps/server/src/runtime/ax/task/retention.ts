import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { assertSameAxTaskLaunch, type AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { Task } from "@ci-agent/shared";
import { axClosedSourceCleanupFilter, claimAxSandboxIdleSuspend, claimAxSandboxRetirement, releaseAxSandboxIdleSuspend } from "../credentials/ax-credential-reservation.ts";
import { taskAxSandboxRef } from "./sandbox.ts";
import { failedTaskAxControlledCreation } from "./task-controlled-backend.ts";
import { databaseClock, taskFromRow, TERMINAL_TASK_STATUSES } from "../../../prisma-store.ts";
import { hasRecoverableReportState, hasTerminalStatusNoteRecoveryState } from "../../../store.ts";
import { createTaskControlledRetirementAttestation, isTaskControlledPrelaunch, isTaskNeverControlledForRetirement, requiresTaskControlledRetirement,
  type TaskControlledRetentionRow } from "../../../task-controlled-retention.ts";
import { AX_CONTROLLED_BACKEND_STOP_FIELD, assertAxControlledBackendStop } from "./ax-controlled-backend-stop.ts";
import { hasAxOrdinaryWriterStopIntent, ordinaryControlStopReceipt, ordinaryWriterStopForRetirement } from "./ax-ordinary-stop-evidence.ts";
export { createTaskControlledStopAttestation, type TaskControlledStopAttestation } from "../../../task-controlled-retention.ts";

type RetirementClient = Pick<AxClient, "deleteTask" | "getTask"> & Partial<Pick<AxClient, "retireStoppedTask">>;
type IdleSandboxClient = RetirementClient & Pick<AxClient, "suspendTask">;

/**
 * A finished Task keeps its sandbox until the terminal TTL so its workspace
 * can still be inspected or retired, but a Running sandbox holds a whole
 * worker the entire time: two finished Tasks exhaust a two-worker pool.
 * Suspend a finished one once nothing can still use it; controlled
 * stop and retirement resume or delete it as before. `settled` remembers
 * sandboxes already confirmed suspended or absent so each is read once.
 * A completed private review question has a durable answer and no reusable
 * workspace. Retire its sandbox during this sweep.
 *
 * There is no lower bound on the completion time: a Task that finished long
 * ago but whose execution exited only now (a workspace stage stopped by the
 * terminal cleanup, the !650 / !652 sandbox leak, docs/development/ax-runtime.md) is still found. Only
 * Tasks whose execution is prepared or exited are candidates (the others are
 * refused by the claim on every sweep), newest first, and `max` counts the
 * sandboxes actually claimed, so refused rows never use up a sweep.
 *
 * A Task with only its sandbox route (ended after the sandbox was bound and
 * before any execution) is a candidate too. The run that bound it may have
 * sent a ResumeTask that AX still completes after this sweep looked (an abort
 * only cancels the client's wait), so such a sandbox is not settled until
 * `routeOnlySettledBefore` (AX_TIMEOUT_MS after the end): until then it is
 * read on every sweep and suspended again if it is Running, and a read that
 * finds it not Running does not count against `max`.
 */
export async function suspendIdleAxTaskSandboxes(db: PrismaClient, client: IdleSandboxClient, input: {
  completedBefore: Date; routeOnlySettledBefore: Date; max: number; settled: Set<string>; suspendTimeoutMs: number; onError?: (error: unknown) => void;
}): Promise<number> {
  const rows = await db.task.findMany({ where: {
    status: { in: [...TERMINAL_TASK_STATUSES] }, completedAt: { lt: input.completedBefore },
    AND: [{ payloadJson: { path: ["runnerSandbox", "backend"], equals: "ax" } },
      { OR: [{ runnerExecutionJson: { path: ["phase"], equals: "prepared" } }, { runnerExecutionJson: { path: ["phase"], equals: "exited" } },
        { runnerExecutionJson: { equals: Prisma.AnyNull } }] }],
  }, orderBy: [{ completedAt: "desc" }, { id: "asc" }], take: IDLE_SUSPEND_CANDIDATES + input.settled.size,
  select: { id: true, status: true, privateReviewQuestion: true } });
  let suspended = 0, claims = 0;
  for (const { id, status, privateReviewQuestion } of rows.filter(row => !input.settled.has(row.id))) {
    if (claims >= input.max) break;
    try {
      if (privateReviewQuestion && status === "COMPLETED") {
        const claimed = await claimAxSandboxRetirement(db, id, input.completedBefore);
        if (claimed) {
          claims++;
          await deleteClaimedSandbox(db, client, claimed);
        }
        continue;
      }
      const claimed = await claimAxSandboxIdleSuspend(db, id, input.completedBefore);
      if (!claimed) continue;
      const recheck = !claimed.task.runnerExecution && Date.parse(claimed.task.completedAt ?? "") >= input.routeOnlySettledBefore.getTime();
      let counted = !recheck;
      let failedLaunchRef: ReturnType<typeof taskAxSandboxRef> | undefined;
      if (counted) claims++;
      try {
        const ref = taskAxSandboxRef(claimed.task);
        // Only a Running sandbox is suspended. One AX already moves (or holds
        // in Suspending after a failed snapshot) is left to AX and retirement.
        const sandbox = await client.getTask(ref);
        const phase = sandbox?.status?.phase;
        const controlledCreation = failedTaskAxControlledCreation(claimed.task);
        // A missing first read during the existing late-create window does
        // not prove a controlled Actor failed to start.
        const lateCreatePossible = controlledCreation && !sandbox && recheck
          && !claimed.previous.runOwner?.startsWith("ax-retirement-");
        if (failedBeforeExecution(claimed.task) && !sandbox?.spec?.workspaces?.length && !sandbox?.status?.strictStop &&
            !lateCreatePossible && (!sandbox || phase === "Failed" || phase === "Terminating")) {
          // A failed launch can still hold a worker for its prewarm. Let the
          // normal AX deletion workflow finish or retry before settling it.
          failedLaunchRef = ref;
          if (!counted) claims++;
        } else if (phase === "Running") {
          if (controlledCreation && sandbox) {
            assertSameAxTaskLaunch(sandbox, controlledCreation);
            if (sandbox.status?.strictStop) throw new Error("AX controlled startup unexpectedly has strict stop state");
          }
          if (!counted) { counted = true; claims++; }
          const after = await client.suspendTask(ref, { timeoutMs: input.suspendTimeoutMs });
          if (after.status?.phase !== "Suspended") throw new Error("AX idle sandbox suspend is unconfirmed");
          suspended++;
        }
        if (!failedLaunchRef && !recheck) input.settled.add(id);
      } finally { await releaseAxSandboxIdleSuspend(db, claimed); }
      if (failedLaunchRef) {
        const retirement = await claimAxSandboxRetirement(db, id, input.completedBefore,
          task => failedBeforeExecution(task) && isDeepStrictEqual(taskAxSandboxRef(task), failedLaunchRef));
        if (retirement) await deleteClaimedSandbox(db, client, retirement);
      }
    } catch (error) { input.onError?.(error); }
  }
  return suspended;
}

function failedBeforeExecution(task: Task): boolean {
  return task.status === "FAILED" && !task.runnerExecution && !task.workspacePath && !task.containerId;
}

/** Unsettled candidate rows one sweep reads; the claim refuses those still in use without an AX call. */
const IDLE_SUSPEND_CANDIDATES = 50;

export async function retireTaskAxSandbox(db: PrismaClient, client: RetirementClient, taskId: string, completedBefore: Date): Promise<boolean> {
  const task = await claimAxSandboxRetirement(db, taskId, completedBefore);
  if (!task) return false;
  await deleteClaimedSandbox(db, client, task);
  return true;
}

/** Reuses the existing sweep/TTL/delete budget; no timer or credentials are added. */
export async function sweepAxSandboxRetirement(db: PrismaClient, client: RetirementClient, input: {
  completedBefore: Date; maxDeletes: number; pauseMs: number; onError?: (error: unknown) => void;
}): Promise<void> {
  let attempted = 0;
  let cursor: { createdAt: Date; id: string } | undefined;
  // ponytail: keyset scan skips protected rows; use SQL eligibility if protected volume becomes costly.
  while (attempted < input.maxDeletes) {
    const rows = await db.task.findMany({ where: {
      status: { in: [...TERMINAL_TASK_STATUSES] }, completedAt: { lt: input.completedBefore },
      payloadJson: { path: ["runnerSandbox", "backend"], equals: "ax" },
      ...(cursor ? { OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] } : {}),
    }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: input.maxDeletes });
    if (!rows.length) break;
    for (const row of rows) {
      cursor = { createdAt: row.createdAt, id: row.id };
      try {
        const task = await claimAxSandboxRetirement(db, row.id, input.completedBefore);
        if (!task) continue;
        if (attempted++ > 0 && input.pauseMs > 0) await new Promise(resolve => setTimeout(resolve, input.pauseMs));
        await deleteClaimedSandbox(db, client, task);
      } catch (error) { input.onError?.(error); }
      if (attempted >= input.maxDeletes) break;
    }
    if (rows.length < input.maxDeletes) break;
  }
}

async function deleteClaimedSandbox(db: PrismaClient, client: RetirementClient, claimed: Task): Promise<void> {
  const ref = taskAxSandboxRef(claimed);
  const beforeDelete = await db.task.findUnique({ where: { id: claimed.id } });
  assertRetirementOwner(beforeDelete ? taskFromRow(beforeDelete) : undefined, claimed, await databaseClock(db));
  // The Task lock fences aggregate insertion; registered or uncertain starts still require their normal stop.
  const { stopped, ordinaryStopped, creation } = await db.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${claimed.id} FOR UPDATE`);
    const row = await tx.task.findUnique({ where: { id: claimed.id } });
    const current = row ? taskFromRow(row) : undefined;
    assertRetirementOwner(current, claimed, await databaseClock(tx));
    const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${claimed.id} FOR UPDATE`);
    const creation = controls.length ? undefined : failedTaskAxControlledCreation(current);
    if (!creation && requiresTaskControlledRetirement(current, controls[0]) && !isTaskNeverControlledForRetirement(current, controls[0]) && !isTaskControlledPrelaunch(current, controls[0])) {
      createTaskControlledRetirementAttestation(current, controls[0]!);
    }
    const stopped = current.payload && Object.prototype.hasOwnProperty.call(current.payload, AX_CONTROLLED_BACKEND_STOP_FIELD)
      ? assertAxControlledBackendStop(current, controls[0]) : undefined;
    const ordinaryStopped = ordinaryWriterStopForRetirement(current);
    if (hasAxOrdinaryWriterStopIntent(current) && (!ordinaryStopped || stopped || creation || controls.length)) {
      throw new Error("AX ordinary sandbox retirement requires its original physical stop receipt");
    }
    return { stopped, ordinaryStopped, creation };
  });
  const stopIdentity = stopped?.identity ?? ordinaryStopped?.receipt.identity;
  if (stopIdentity) {
    if (!client.retireStoppedTask) throw new Error("AX stopped-task retirement protocol is unavailable");
    if (ordinaryStopped) {
      const sandbox = await client.getTask(ref);
      if (sandbox && !isDeepStrictEqual(ordinaryControlStopReceipt(sandbox, ordinaryStopped), ordinaryStopped.receipt)) {
        throw new Error("AX ordinary sandbox retirement found a different Task or physical stop");
      }
    }
    try {
      await client.retireStoppedTask(ref, stopIdentity);
    } catch (error) {
      // The strict stop is already acknowledged; a lost retirement reply is
      // settled only by confirmed absence of this exact Task, never by a delete.
      if (await client.getTask(ref)) throw error;
    }
  } else if (creation) {
    const sandbox = await client.getTask(ref);
    if (sandbox) {
      const phase = sandbox.status?.phase;
      assertSameAxTaskLaunch(sandbox, creation);
      if (sandbox.status?.strictStop || (phase !== "Failed" && phase !== "Terminating" && phase !== "Suspended")) {
        throw new Error("AX controlled startup has no matching failed sandbox to retire");
      }
      await client.deleteTask(ref);
    }
  } else await client.deleteTask(ref);
  if (await client.getTask(ref)) throw new Error("AX sandbox deletion remains unconfirmed");
  await db.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${claimed.id} FOR UPDATE`);
    const row = await tx.task.findUnique({ where: { id: claimed.id } });
    const current = row ? taskFromRow(row) : undefined;
    assertRetirementOwner(current, claimed, await databaseClock(tx));
    const runtimeCount = await tx.axSessionRuntime.count({ where: { session: { taskId: claimed.id } } });
    const sourceCleanup = axClosedSourceCleanupFilter(current);
    const closedSource = runtimeCount && sourceCleanup && await tx.axSessionRuntime.findFirst({ where: sourceCleanup, select: { sessionId: true } });
    if (await tx.axCredentialReservation.count({ where: { taskId: claimed.id } }) ||
        await tx.agentSession.count({ where: { taskId: claimed.id, status: "OPEN" } }) || runtimeCount > (closedSource ? 1 : 0)) {
      throw new Error("AX sandbox retirement regained a reservation or session");
    }
    if (closedSource) {
      await tx.proxyTaskToken.updateMany({ where: { taskId: claimed.id, sessionId: closedSource.sessionId, revokedAt: null },
        data: { revokedAt: await databaseClock(tx) } });
      await tx.axSessionRuntime.delete({ where: { sessionId: closedSource.sessionId } });
    }
    let retirement, removeNeverControlled = false;
    const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${claimed.id} FOR UPDATE`);
    if (requiresTaskControlledRetirement(current, controls[0])) {
      removeNeverControlled = (!!creation && !controls.length && isDeepStrictEqual(failedTaskAxControlledCreation(current), creation))
        || isTaskNeverControlledForRetirement(current, controls[0]) || isTaskControlledPrelaunch(current, controls[0]);
      if (!removeNeverControlled) retirement = createTaskControlledRetirementAttestation(current, controls[0]!);
    }
    const { runnerSandbox: _sandbox, ...payload } = current.payload as Record<string, unknown>;
    // Only after DeleteTask + absence, under the original retirement owner.
    // Running/recovery dispatch never strips the early routing fence.
    if (removeNeverControlled) delete payload.runnerControlledBackend;
    await tx.task.update({ where: { id: claimed.id }, data: {
      payloadJson: { ...payload, ...(retirement ? { runnerControlledRetirement: retirement } : {}) } as unknown as Prisma.InputJsonValue,
      runnerExecutionJson: Prisma.DbNull, runClaimUntil: null,
      // Keep retirement owner to fence sessions until the ordinary Task TTL removes this row.
    } });
  });
}

/** The retirement lease is judged by the database clock, like every claim on this row. */
function assertRetirementOwner(current: Task | undefined, claimed: Task, now: Date): asserts current is Task {
  if (!current || current.runOwner !== claimed.runOwner || !(Date.parse(current.runClaimUntil ?? "") > now.getTime()) ||
      current.status !== claimed.status || current.completedAt !== claimed.completedAt ||
      hasRecoverableReportState(current.reportStatus) || hasTerminalStatusNoteRecoveryState(current) ||
      !isDeepStrictEqual(current.payload, claimed.payload) || !isDeepStrictEqual(current.runnerExecution, claimed.runnerExecution)) {
    throw new Error("AX sandbox retirement lost its owner or saved route");
  }
}
