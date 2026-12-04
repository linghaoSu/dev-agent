/**
 * 车道任务的调用框架（consolidation-plan-2026-11「1.3 的 MR 拆分」H1）：不跑 agent 的模块任务（ports/task-handler.ts 的
 * LaneTaskHandler）由这里认领、续约、监视取消、写回终态，模块只给出预检、run 与清理。
 * 流程与写法逐条取自 worker.ts 原有的两条车道（依赖扫描 processDependencyScanTask，H2 起改为 modules/project-profile/dependency-scan-lane.ts；
 * 审查视图悬停 processReviewViewHoverTask，1.2 M8b 起改为 modules/review-view/hover-lane.ts），
 * 日志原文不变；平台不另加「车道是否启用」之类的判断，那是模块预检的事。
 * 用到 worker 私有能力的地方（认领续约、取消监视、控制台取消登记、快照）经 deps 注入，本文件不依赖 worker.ts。
 */
import type { Task, TaskStatus } from "@ci-agent/shared";

import type { ModulePorts } from "./ports/capability-module.ts";
import type { LaneTaskHandler, TaskExecutionContext, TaskHandler, TaskPrecheck, TaskSettlement } from "./ports/task-handler.ts";
import type { TaskStore } from "./store.ts";
import { messageFromError, processDelayMs } from "./worker-support/misc.ts";

type LaneSnapshot = { path: string; release(): Promise<void> };

export interface LaneTaskRunnerDeps {
  store: Pick<TaskStore, "getTask" | "addLog" | "claimProcessTask" | "updateTaskIfStatus" | "updateTaskIfStatusAndRunOwner">;
  ports: ModulePorts;
  /** 未到 processAfter 时按剩余时长重新入队。 */
  enqueue(taskId: string, options: { delayMs: number }): Promise<void>;
  runOwner(): string;
  claimUntil(now: Date): string;
  /** 认领续约，返回停止函数（worker 的 startProcessClaimHeartbeat）。 */
  startClaimHeartbeat(taskId: string, runOwner: string): () => unknown;
  /** 轮询任务状态，任务不再归本次运行时触发 abort，返回停止函数（worker 的 startRunnerCancellationWatcher）。 */
  startCancellationWatch(taskId: string, runOwner: string, abort: AbortController): () => unknown;
  /** 登记控制台取消（worker 的 runnerAborts），返回注销函数。 */
  registerAbort(taskId: string, abort: () => void): () => void;
  /** MR 工作区快照（worker 的 prepareSnapshotTask）。 */
  snapshotWorkspace(task: Task, runOwner: string, input: { shas: readonly string[]; readOnly: boolean }): Promise<LaneSnapshot>;
}

const TERMINAL = (status: TaskStatus) => status !== "PENDING" && status !== "RUNNING";

/**
 * A handler's precheck and its stand-down (ports/task-handler.ts TaskPrecheck): false when the task is not to be claimed now —
 * it waits, or it was stood down (and, when this write ended it, logged and cleaned up). Shared by the lane framework and,
 * since consolidation-plan-2026-11「1.3 的 MR 拆分」H4, the worker's admission of agent tasks.
 */
export async function applyTaskPrecheck(
  handler: Pick<TaskHandler, "precheck" | "afterStandDown">,
  task: Task,
  deps: Pick<LaneTaskRunnerDeps, "store" | "ports">,
): Promise<boolean> {
  const { store, ports } = deps;
  const precheck: TaskPrecheck = (await handler.precheck?.(task, ports)) ?? {};
  if ("wait" in precheck) return false;
  // 1.2 M8d-3: the module stood the task down itself; nothing to write here.
  if ("stoodDown" in precheck) return false;
  if (precheck.standDown) {
    const { status, reason, log } = precheck.standDown;
    const ended = await store.updateTaskIfStatus(task.id, task.status, { status, completedAt: new Date().toISOString(), errorMessage: reason });
    if (!ended) return false;
    if (log) await store.addLog(task.id, "system", log).catch(() => undefined);
    await Promise.resolve().then(() => handler.afterStandDown?.(task, status, ports))
      .catch((error: unknown) => ports.log(`Task ${task.id}: stand-down cleanup failed: ${messageFromError(error)}`));
    return false;
  }
  return true;
}

export async function runLaneTask(handler: LaneTaskHandler, task: Task, deps: LaneTaskRunnerDeps): Promise<void> {
  const { store, ports } = deps;
  if (task.status === "PENDING") {
    const processDelay = processDelayMs(task.processAfter, new Date());
    if (processDelay > 0) {
      await deps.enqueue(task.id, { delayMs: processDelay });
      return;
    }
  }
  if (!(await applyTaskPrecheck(handler, task, deps))) return;

  const now = new Date();
  const runningTask = await store.claimProcessTask({
    taskId: task.id,
    runOwner: deps.runOwner(),
    claimUntil: deps.claimUntil(now),
    workerPhase: handler.claimPhase ?? "PREPARING",
    now: now.toISOString(),
  });
  const runOwner = runningTask?.runOwner;
  if (!runningTask || !runOwner) return;
  const rerun = task.status === "RUNNING";
  await store.addLog(task.id, "system", handler.startLog
    ? handler.startLog(task, { rerun })
    : `Starting ${task.trigger}${rerun ? " (again, after a restart)" : ""}`);
  const stopClaimHeartbeat = deps.startClaimHeartbeat(task.id, runOwner);
  const abort = new AbortController();
  const watch = typeof handler.watchCancellation === "function" ? handler.watchCancellation(runningTask) : Boolean(handler.watchCancellation);
  const stopWatch = watch ? deps.startCancellationWatch(task.id, runOwner, abort) : undefined;
  const unregisterAbort = watch ? deps.registerAbort(task.id, () => abort.abort()) : undefined;
  const snapshots: LaneSnapshot[] = [];
  const ctx: TaskExecutionContext = {
    task: runningTask,
    runOwner,
    signal: abort.signal,
    markExecuting: async () => {
      await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { workerPhase: "EXECUTING" });
    },
    snapshotWorkspace: async (input) => {
      const snapshot = await deps.snapshotWorkspace(runningTask, runOwner, input);
      snapshots.push(snapshot);
      return snapshot;
    },
  };
  /** Whether this run's own write ended the task (onSettled's settledByThisRun). */
  let settledByThisRun = false;
  const settle = async (settlement: TaskSettlement): Promise<void> => {
    if ("endedElsewhere" in settlement) return;
    const completedAt = new Date().toISOString();
    const patch = settlement.status === "FAILED"
      ? { status: "FAILED" as const, completedAt, errorMessage: settlement.reason ?? "" }
      : { status: "COMPLETED" as const, completedAt };
    if (settlement.log !== undefined) {
      await store.addLog(task.id, "system", settlement.log).catch(() => undefined);
      settledByThisRun ||= Boolean(await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, patch));
      return;
    }
    if (settlement.status === "FAILED") {
      await store.addLog(task.id, "system", `Task failed: ${settlement.reason ?? ""}`).catch(() => undefined);
      settledByThisRun ||= Boolean(await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, patch));
      return;
    }
    const completed = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, patch);
    settledByThisRun ||= Boolean(completed);
    await store.addLog(task.id, "system", completed
      ? `Task completed${settlement.summary !== undefined ? `: ${settlement.summary}` : ""}`
      : "Task ended elsewhere before completion was recorded");
  };
  try {
    await settle(await handler.run(ctx, ports));
  } catch (error) {
    if (abort.signal.aborted) return;
    await settle({ status: "FAILED", reason: messageFromError(error) });
  } finally {
    unregisterAbort?.();
    stopWatch?.();
    stopClaimHeartbeat();
    for (const snapshot of snapshots) {
      await Promise.resolve().then(() => snapshot.release())
        .catch((error: unknown) => ports.log(`Task ${task.id}: snapshot release failed: ${messageFromError(error)}`));
    }
    if (handler.onSettled) {
      const latest = await store.getTask(task.id).catch(() => undefined);
      if (latest && TERMINAL(latest.status)) {
        await Promise.resolve().then(() => handler.onSettled?.(task, latest.status, ports, { settledByThisRun }))
          .catch((error: unknown) => ports.log(`Task ${task.id}: settle cleanup failed: ${messageFromError(error)}`));
      }
    }
  }
}
