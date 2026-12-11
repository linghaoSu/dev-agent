import type { PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";
import { readAxTaskIncarnation, type AxClient, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AppConfig } from "../../config.ts";
import { providerResolvedFromTask } from "../../provider-config.ts";
import { createProxyTaskTokenService } from "../../proxy-task-token.ts";
import { AX_WORKER_STOP_OWNER_PREFIX } from "../../task-execution-ownership.ts";
import type { TaskStore } from "../../store.ts";
import type { TaskControlledRetentionRow } from "../../task-controlled-retention.ts";
import { claimAxTerminalCleanup } from "./credentials/ax-credential-reservation.ts";
import { assertAxControlledBackendStop, canStopAxFailedAutoReview, canStopAxRunningAutoReview, matchesControlledOperatorStop, stopAxTerminalControlledBackend,
  type AxControlledBackendStopAdapter, type ControlledOperatorStop } from "./task/ax-controlled-backend-stop.ts";
import { taskAxControlledActor } from "./task/task-controlled-backend.ts";
import type { WorkerPoolSnapshotSource } from "./worker-pool-snapshot.ts";

export type OperatorStopTarget = { workerId: string; workerPodUid: string; actorId: string; executionId: string; operationId: string };
export type OperatorStopPool = { namespace: string; name: string };
type OperatorStopRuntime = {
  db: PrismaClient; atespace: string; config: AppConfig; store: TaskStore; client: Pick<AxClient, "getTask">; adapter: AxControlledBackendStopAdapter;
};

export async function readControlledStopOperation(db: PrismaClient, task: Task, pool: OperatorStopPool) {
  const rows = await db.$queryRaw<TaskControlledRetentionRow[]>`SELECT * FROM "TaskControl" WHERE "taskId" = ${task.id}`;
  try {
    const marker = assertAxControlledBackendStop(task, rows[0], false);
    return marker.operatorPool?.name === pool.name && marker.operatorPool.namespace === pool.namespace ? marker : undefined;
  } catch { return undefined; }
}

export async function stopControlledWorkerAssignment(runtime: OperatorStopRuntime, substrate: WorkerPoolSnapshotSource["substrate"],
  pool: OperatorStopPool, task: Task, target: OperatorStopTarget, allowRunning = false) {
  const { db, config, store, client, adapter } = runtime;
  const observed = await readControlledStopOperation(db, task, pool);
  const running = task.status === "RUNNING" || observed?.reason === "backend_stopped_during_auto_review";
  if (running && !allowRunning) return undefined;
  const signal = AbortSignal.timeout(10_000);
  const actor = taskAxControlledActor(task);
  if (!actor || actor.ref.atespace !== runtime.atespace || actor.actorUid !== target.actorId ||
    (observed && observed.identity.operationId !== target.operationId)) return undefined;
  const readOriginalIncarnation = async (ref: AxTaskRef) => {
    const current = await client.getTask(ref, signal);
    if (current?.metadata.name === ref.name && current.metadata.atespace === ref.atespace && current.status?.phase === "Running") {
      return readAxTaskIncarnation(current);
    }
  };
  let selection: ControlledOperatorStop;
  if (observed?.operatorPool) {
    selection = { pool: observed.operatorPool, executionId: target.executionId, operationId: target.operationId, resumeOnly: true, ...(running ? { running: true } : {}), assignment: {
      workerUid: target.workerId, actorUid: target.actorId, workerPodUid: target.workerPodUid,
    }, verifyIncarnation: async () => {} };
    if (!matchesControlledOperatorStop(observed, selection)) return undefined;
    if (observed.state === "ACKNOWLEDGED") return { marker: observed };
  } else {
    const saved = task.runnerExecution as (typeof task.runnerExecution & { controlledRuntime?: Parameters<typeof canStopAxFailedAutoReview>[1] });
    if (task.privateReviewQuestion || providerResolvedFromTask(task)?.gateway !== "codex-native-oauth" ||
      !(running ? canStopAxRunningAutoReview(task, saved?.controlledRuntime) : canStopAxFailedAutoReview(task, saved?.controlledRuntime)) || saved?.execution.executionId !== target.executionId) return undefined;
    const matches = (await substrate.listWorkers(signal)).filter(worker => worker.metadata?.uid === target.workerId &&
      worker.workerPodUid === target.workerPodUid && worker.workerNamespace === pool.namespace && worker.workerPool === pool.name);
    const worker = matches[0];
    if (matches.length !== 1 || !worker) return undefined;
    const assignments = await substrate.listAssignments(worker, signal);
    if (assignments.filter(item => !item.occupancyOnly && item.actorUid === actor.actorUid && item.actor.name === actor.ref.name &&
      item.actor.atespace === actor.ref.atespace).length !== 1) return undefined;
    const incarnation = await readOriginalIncarnation(actor.ref);
    if (!incarnation) return undefined;
    selection = {
      pool: { ...pool, incarnation }, executionId: target.executionId, operationId: target.operationId, ...(running ? { running: true } : {}),
      assignment: { actorUid: actor.actorUid, workerUid: worker.metadata.uid, workerPodUid: worker.workerPodUid },
      verifyIncarnation: async ref => {
        const actual = await readOriginalIncarnation(ref);
        if (!actual || actual.id !== incarnation.id || actual.created.seconds !== incarnation.created.seconds ||
          actual.created.nanos !== incarnation.created.nanos) throw new Error("AX Task incarnation changed");
      },
    };
  }
  const claimed = running ? undefined : await claimAxTerminalCleanup(db, task.id);
  const owner = running ? `${AX_WORKER_STOP_OWNER_PREFIX}${target.operationId}` : claimed?.runOwner;
  if (!owner) return observed ? { marker: observed } : undefined;
  let followUpTaskId: string | undefined;
  try {
    if (!running) await createProxyTaskTokenService(store).revoke({ taskId: task.id }).catch(() => undefined);
    followUpTaskId = await stopAxTerminalControlledBackend({ db, config, taskId: task.id, runOwner: owner, adapter, operator: selection });
  } catch {
    // A saved operation is still the only authority to read its original receipt.
  } finally {
    if (claimed) await db.task.updateMany({ where: { id: task.id, status: claimed.status, runOwner: owner }, data: { runOwner: null, runClaimUntil: null } });
  }
  const current = await store.getTask(task.id);
  const marker = current && await readControlledStopOperation(db, current, pool);
  if (!marker || !matchesControlledOperatorStop(marker, selection)) return undefined;
  return { marker, followUpTaskId };
}
