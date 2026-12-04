/**
 * 审查视图的保留规则与启动后清理（consolidation-plan-2026-11「1.2 的 MR 拆分」M7d）。
 * 原来分别写在内核的 retention.ts（孤儿快照清扫）与 index.ts（历史悬停索引清理、pending 悬停行恢复），
 * 现在由模块声明，经组合根 modules/index.ts 交给内核执行；执行的位置、条件、参数与日志原文都不变。
 */
import type { FastifyBaseLogger } from "fastify";

import { DEFAULT_RETENTION_CONFIG, type AppConfig } from "../../config.ts";
import type { RetentionRule } from "../../ports/settings-retention.ts";
import type { ReviewViewRecord, TaskQueueStore } from "../../store.ts";
import { purgeHistoricalReviewViewHovers, recoverOrphanedReviewViewHovers, type RecoverOrphanedHoverDeps } from "./hover.ts";
import { sweepOrphanReviewViewSnapshots } from "../../workspace-snapshot.ts";

export interface ReviewViewRetentionDeps {
  store: Pick<TaskQueueStore, "getTask">;
  config: Pick<AppConfig, "workspaceRoot" | "retention">;
  /** 单个快照删除失败时的报告，与保留清扫其余步骤用同一个（index.ts 的 onError）。 */
  onError?: (error: unknown) => void;
  /** 进程里有没有本地 runner（index.ts 交 `!axBackend`）；孤儿快照只有本地 runner 才会留下。 */
  hasLocalRunner: boolean;
}

/**
 * review-view-design §17.2：死掉的进程留下的快照。在保留清扫里执行（listen 之后），
 * 每轮删除数与间隔沿用工作区删除的上限（!113 的约束）。原来在 retention.ts 里，条件是有本地容器
 * （workspaceMountInspector）；现在这条规则自己看 hasLocalRunner，没有本地 runner（AX）时不返回它，
 * 将来只动数据库的规则不受这个条件影响。
 */
export function reviewViewRetentionRules(deps: ReviewViewRetentionDeps): RetentionRule[] {
  if (!deps.hasLocalRunner) return [];
  return [{
    key: "reviewView.orphanSnapshots",
    owner: "reviewView",
    async sweep(now) {
      const retention = deps.config.retention ?? DEFAULT_RETENTION_CONFIG;
      const removed = await sweepOrphanReviewViewSnapshots({
        workspaceRoot: deps.config.workspaceRoot,
        isTaskActive: async (taskId) => {
          const task = await deps.store.getTask(taskId);
          return task?.status === "PENDING" || task?.status === "RUNNING";
        },
        maxDeletes: retention.workspaceDeletesPerSweep,
        pauseMs: retention.workspaceDeletePauseMs,
        now,
        ...(deps.onError ? { onError: deps.onError } : {}),
      });
      return { removed };
    },
  }];
}

export interface ReviewViewStartupCleanupDeps {
  store: Parameters<typeof purgeHistoricalReviewViewHovers>[0] & RecoverOrphanedHoverDeps["store"];
  /** index.ts 交 app.log，日志原文与结构化字段不变。 */
  logger: Pick<FastifyBaseLogger, "info" | "error">;
  /** 悬停行的恢复与查询；1.2 M8b 起由组合根用 hover-lane.ts 的同名函数接上（原来是 worker 的两个回调）。 */
  resume: (view: ReviewViewRecord) => Promise<boolean>;
  hasActiveTask: (view: ReviewViewRecord) => Promise<boolean>;
}

/**
 * 从 index.ts 原样搬来：listen 之后不等待地启动。
 * review-view-design §18.8.3：先删历史视图留下的悬停索引（只动数据库行，分批）；
 * review-view-design §18.8.5：再处理重启丢掉运行的 pending 行（删除、重新计算或标为中断），免得它们挡住部署的空闲判断。
 */
export function startReviewViewStartupCleanup(deps: ReviewViewStartupCleanupDeps): void {
  const { store, logger } = deps;
  void purgeHistoricalReviewViewHovers(store)
    .then((removed) => {
      if (removed > 0) logger.info({ removed }, "Deleted hover indexes of historical review views");
    })
    .catch((error: unknown) => logger.error(error, "Historical review-view hover cleanup failed"))
    .then(() =>
      recoverOrphanedReviewViewHovers({
        store,
        // review-view-design §18.8.5: a row of the in-process era gets a hover task; a task-backed one is left to the reclaim.
        resume: (view) => deps.resume(view),
        hasActiveTask: (view) => deps.hasActiveTask(view),
        log: (message) => logger.info(message),
      }),
    )
    .then((recovered) => {
      if (recovered.deleted + recovered.resumed + recovered.interrupted > 0) logger.info(recovered, "Recovered pending review-view hover rows");
    })
    .catch((error: unknown) => logger.error(error, "Pending review-view hover recovery failed"));
}
