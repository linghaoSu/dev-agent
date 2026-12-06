/**
 * 画像收集任务（PROFILE_HARVEST，project-profile-design §2.2.9）的 agent 处理器（ports/task-handler.ts 的 AgentTaskHandler；
 * consolidation-plan-2026-11「1.3 的 MR 拆分」H5b）。
 * prepare / complete / fail 由 worker.ts 原样搬来：prepareProfileHarvestTask、completeProfileHarvestTask、failProfileHarvestTask，
 * 以及它们共用的 profileHarvestDeps、continueProfileBackfillAfter。同目录的 harvest-task.ts 是收集本身的函数（P1b 搬来），本文件只把它们接成处理器。
 * 认领、工作区（只 setSkills([])，不准备检出）、agent 运行仍由 worker 做；临时目录经 prepare 返回的 release 由平台无条件删除。
 */
import type { Task } from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import type { TaskEnqueuePort } from "../../ports/task-enqueue.ts";
import type { AgentTaskHandler } from "../../ports/task-handler.ts";
import type { ProjectProfileStore, TaskLogStore, TaskQueueStore } from "../../store.ts";
import { continueProfileBackfill, failProfileBackfillBatch, type ProfileBackfillQueueDeps } from "./backfill.ts";
import { recordProfileHarvestFailure, settleFailedHarvestTokens, taskTokens, withHarvestResult } from "./harvest-apply.ts";
import type { ProfileHarvestGitLab } from "./harvest-collect.ts";
import { profileHarvestTaskPayload } from "./harvest-scheduler.ts";
import {
  completeProfileHarvestRun,
  describeProfileHarvestResult,
  prepareProfileHarvestRun,
  removeProfileHarvestDir,
  type PreparedProfileHarvest,
  type ProfileHarvestTaskDeps as ProfileHarvestRunDeps,
} from "./harvest-task.ts";
import type { ProfileOutputFilterService } from "./output-filter.ts";
import { PROFILE_HARVEST_STATEMENT, profileHarvestInstructions } from "./harvest-prompt.ts";

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What this handler reads itself, plus what the harvest, backfill and token functions it calls each need. */
type ProfileHarvestHandlerStore = Pick<TaskQueueStore, "getTask" | "updateTaskIfStatusAndRunOwner">
  & Pick<ProjectProfileStore, "getProfileBackfill">
  & Pick<TaskLogStore, "addLog">
  & ProfileHarvestRunDeps["store"]
  & ProfileBackfillQueueDeps["store"]
  & Parameters<typeof failProfileBackfillBatch>[0]
  & Parameters<typeof recordProfileHarvestFailure>[0]
  & Parameters<typeof settleFailedHarvestTokens>[0]
  & Parameters<typeof taskTokens>[0];

export interface ProfileHarvestTaskDeps {
  store: ProfileHarvestHandlerStore;
  config: AppConfig;
  /** The GitLab reads of a harvest (was the worker's preparation.harvestGitLab); absent fails such a task. Read at call time. */
  gitlab: () => ProfileHarvestGitLab | undefined;
  /** project-profile-design §2.2.8: the output-side filter (was the worker's preparation.profileOutputFilter). Read at call time. */
  outputFilter?: () => ProfileOutputFilterService | undefined;
  /** Creates and queues the next backfill batch through the module task port (was the worker's preparation.enqueueTask); absent leaves the backfill where it is. Read at call time. */
  tasks?: () => Pick<TaskEnqueuePort, "create" | "enqueue"> | undefined;
}

export function profileHarvestTaskHandler(deps: ProfileHarvestTaskDeps): AgentTaskHandler<PreparedProfileHarvest> {
  const { store, config } = deps;

  /** Was worker.ts profileHarvestDeps. */
  const harvestDeps = () => {
    const gitlab = deps.gitlab();
    if (!gitlab) throw new Error("画像收集需要 GitLab 客户端，部署没有配置");
    const outputFilter = deps.outputFilter?.();
    return { store, gitlab, config, ...(outputFilter ? { outputFilter } : {}) };
  };
  const taskLog = (task: Pick<Task, "id">) => (message: string) => store.addLog(task.id, "system", message).then(() => undefined);

  /** Was worker.ts ensureTaskStillRunning, the branch ensureTaskRunnableForCompletion takes for a task without a merge request. */
  const ensureStillRunning = async (taskId: string, runOwner: string): Promise<Task> => {
    const latestTask = await store.getTask(taskId);
    if (!latestTask || latestTask.status !== "RUNNING" || latestTask.runOwner !== runOwner) {
      throw new Error("Task cancelled before completion was recorded");
    }
    return latestTask;
  };

  /**
   * Was worker.ts continueProfileBackfillAfter. project-profile-design §2.2.12: after any harvest of the project ends, a backfill a Maintainer
   * started or resumed (status running) queues its next batch. A batch's finish sets the next one due a gap later, so
   * back-to-back batches leave room for reviews; the gap is waited out here. A stopped backfill stays stopped: nothing here resumes it.
   */
  const continueBackfillAfter = async (task: Task): Promise<void> => {
    const gitlab = deps.gitlab();
    const tasks = deps.tasks?.();
    if (!gitlab || !tasks) return;
    try {
      const outcome = await continueProfileBackfill(
        { store, gitlab, tasks, config },
        task.project.id,
        new Date(),
      );
      if (outcome === "waiting") {
        const backfill = await store.getProfileBackfill(task.project.id);
        const delayMs = backfill?.nextBatchAt ? Math.max(0, new Date(backfill.nextBatchAt).getTime() - Date.now()) : 0;
        // The gap between two batches of one run is waited out in-process; a restart in between
        // leaves the backfill 「已中断」 for a Maintainer to resume (interruptProfileBackfills).
        if (delayMs > 0) {
          setTimeout(() => {
            void continueProfileBackfill(
              { store, gitlab, tasks, config },
              task.project.id,
              new Date(),
            ).catch(() => undefined);
          }, delayMs + 1000).unref?.();
        }
      }
    } catch (error) {
      await store.addLog(task.id, "system", `画像回填：未能排入下一批：${messageFromError(error)}`).catch(() => undefined);
    }
  };

  return {
    kind: "agent",
    triggers: ["PROFILE_HARVEST"],
    // Keep AX closed until project reference isolation is verified in the target runtime.
    backendSupport: (backend) => backend === "ax"
      ? { status: "rejected", reason: "AX 运行环境暂不支持自动收集项目画像（尚未确认目标运行环境的项目只读工作区能力）。已有的画像规则照常生效，也可以在项目画像页手动维护。" }
      : { status: "supported" },
    workspace: "platform",
    reportsToGitLab: false,
    promptScope: "project",
    promptBlockIds: ["profile-harvest"],

    /** Was prompts.ts's PROFILE_HARVEST branch (1.3 H7a): project-profile-design §2.2.9, a scratch directory with harvest-input.json, no checkout. */
    prompt: (_task, kit) => [
      kit.header,
      kit.skillBlock,
      kit.languageBlock,
      kit.statement(PROFILE_HARVEST_STATEMENT),
      kit.track("profile-harvest", profileHarvestInstructions(kit.projectInputPath)),
      kit.contractPrecedence,
    ].join("\n\n"),

    /** Was worker.ts prepareProfileHarvestTask: project-profile-design §2.2.9 phase 1. Nothing worth extracting: done here, no runner, no tokens. */
    async prepare(ctx) {
      const { task, runOwner, projectInputs } = ctx;
      const prepared = await prepareProfileHarvestRun({ ...harvestDeps(), log: taskLog(task) }, task, new Date(), projectInputs);
      const updated = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { workspacePath: prepared.dir });
      if (!updated) {
        if (!projectInputs) await removeProfileHarvestDir(prepared.dir);
        throw new Error("Task claimed by another worker before the harvest input was recorded");
      }
      return {
        state: prepared,
        projectInputPath: prepared.inputPath,
        task: updated,
        ...(!projectInputs ? { release: () => removeProfileHarvestDir(prepared.dir) } : {}),
        ...(prepared.needsAgent ? {} : { skipAgent: true }),
      };
    },

    /** Was worker.ts completeProfileHarvestTask: project-profile-design §2.2.9 phase 3, the agent's final message is the candidate JSON. */
    async complete(ctx, prepared, { finalMessage }) {
      const { task, runOwner } = ctx;
      const now = new Date();
      const result = await completeProfileHarvestRun(
        { ...harvestDeps(), log: taskLog(task) },
        (await store.getTask(task.id)) ?? task,
        prepared,
        finalMessage,
        now,
      );
      await store.addLog(task.id, "system", describeProfileHarvestResult(result));
      await ensureStillRunning(task.id, runOwner);
      const current = await store.getTask(task.id);
      const completed = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        status: "COMPLETED",
        completedAt: now.toISOString(),
        payload: withHarvestResult(current?.payload ?? task.payload, result),
      });
      if (!completed) {
        throw new Error("Task cancelled before completion was recorded");
      }
      await store.addLog(task.id, "system", "Task completed");
      await continueBackfillAfter(task);
    },

    /**
     * Was worker.ts failProfileHarvestTask. The status is this task's own auth / doctor reading of the message, as before.
     * A write that did not land returns no task: the platform then logs 「Task failure ignored because task is no longer running」,
     * the line this branch wrote itself.
     */
    async fail(task, input, runOwner) {
      const message = input.errorMessage ?? "";
      const status = message.includes("auth") || message.includes("doctor") ? "BLOCKED_AUTH" : "FAILED";
      const failed = runOwner
        ? await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
          status,
          completedAt: new Date().toISOString(),
          errorMessage: message,
        })
        : undefined;
      if (!failed) return { shouldReport: false };
      if (profileHarvestTaskPayload(task.payload)?.backfill) {
        // project-profile-design §2.2.12: a backfill batch touches neither the daily cursor nor the month; its tokens count against its own budget.
        const tokens = await taskTokens(store, failed, new Date()).catch(() => 0);
        const outcome = await failProfileBackfillBatch(store, { projectId: task.project.id, taskId: task.id, message, tokens, now: new Date() })
          .catch(() => undefined);
        await store.addLog(task.id, "system", `Task failed: ${message}`);
        if (outcome) {
          await store.addLog(
            task.id,
            "system",
            outcome.paused
              ? `画像回填本批失败，回填已暂停，游标未推进（本批 ${tokens} token 已计入回填预算）；由 Maintainer 在画像页重试或跳过卡住的 MR`
              : `画像回填本批失败，游标未推进`,
          );
        }
        await continueBackfillAfter(task);
        return { task: failed, shouldReport: false };
      }
      const failures = await recordProfileHarvestFailure(store, task.project.id, task.id, message).catch(() => undefined);
      // A failed run still spent its tokens: they count against the month, once (project-profile-design §2.2.9).
      const tokens = await settleFailedHarvestTokens(store, failed, new Date()).catch(async (error: unknown) => {
        await store.addLog(task.id, "system", `画像收集：结算本任务 token 失败：${messageFromError(error)}`);
        return undefined;
      });
      if (tokens) await store.addLog(task.id, "system", `画像收集：失败任务消耗的 ${tokens} token 已计入本月额度`);
      await store.addLog(task.id, "system", `Task failed: ${message}`);
      if (failures !== undefined) {
        await store.addLog(
          task.id,
          "system",
          failures >= 3 ? `画像收集连续失败 ${failures} 次，已暂停该项目的自动收集` : `画像收集连续失败 ${failures} 次，游标未推进`,
        );
      }
      await continueBackfillAfter(task);
      return { task: failed, shouldReport: false };
    },
  };
}
