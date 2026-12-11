/**
 * 依赖扫描的车道处理器（ports/task-handler.ts 的 LaneTaskHandler；consolidation-plan-2026-11「1.3 的 MR 拆分」H2）。
 * 从 worker.ts 的 processDependencyScanTask 原样搬来：project-profile-design §2.5.2，服务端执行、不用令牌，与审查视图悬停同走
 * background 通道。认领、续约、开始与结束日志、终态写回由平台的 runLaneTask 做，写法与原来逐条相同；这里只剩三件事：
 * 另一次扫描在跑时留在 PENDING（预检 wait）、认领即 EXECUTING、跑扫描并给出结束摘要。
 */
import type { ModulePorts } from "../../ports/capability-module.ts";
import type { LaneTaskHandler, TaskExecutionContext, TaskPrecheck } from "../../ports/task-handler.ts";
import type { Task } from "@ci-agent/shared";

import { dependencyScanShouldWait } from "./dependency-task.ts";

export interface DependencyScanLaneDeps {
  /** 跑一次扫描，返回「Task completed: <摘要>」里的摘要；组合根交 dependency-scan-runner.ts 的装配（P2-4 起经端口，之前由 index.ts 注入）。 */
  runDependencyScan: (task: Task, ports: ModulePorts, context?: TaskExecutionContext) => Promise<string>;
  watchCancellation?: (task: Task) => boolean;
}

export function dependencyScanLaneHandler(deps: DependencyScanLaneDeps): LaneTaskHandler {
  return {
    kind: "lane",
    triggers: ["PROFILE_DEPENDENCY_SCAN"],
    // Phase 2 2.0: a lane task, manifest and downstream symbols scans alike: it runs in the server (the symbols scan through the
    // container port), never in a task's sandbox, so where the task is routed does not matter; the server keeps its Docker runtime.
    backendSupport: () => ({ status: "supported" }),
    lane: "background",
    // Straight to EXECUTING, as before: the scan has no preparation step of its own.
    claimPhase: "EXECUTING",
    ...(deps.watchCancellation ? { watchCancellation: deps.watchCancellation } : {}),
    async precheck(task): Promise<TaskPrecheck> {
      // Another scan runs: stay PENDING (cancellable, no slot held). No retry job of its own: the
      // minutely recovery dispatches PENDING tasks again, so there is only ever that one.
      // Only a PENDING task waits, as before; a scan recovered as RUNNING after a restart runs.
      if (task.status === "PENDING" && dependencyScanShouldWait(task)) return { wait: true };
      return {};
    },
    async run(ctx, ports) {
      const summary = await deps.runDependencyScan(ctx.task, ports, ctx);
      return ctx.signal.aborted ? { endedElsewhere: true } : { status: "COMPLETED", summary };
    },
  };
}
