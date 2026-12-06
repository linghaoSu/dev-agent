/**
 * 变更须知任务（PROFILE_CHANGE_NOTICE，project-profile-design §2.5.8）的 agent 处理器（ports/task-handler.ts 的 AgentTaskHandler；
 * consolidation-plan-2026-11「1.3 的 MR 拆分」H5a）。
 * prepare / complete / fail 由 worker.ts 原样搬来：prepareChangeNoticeTask、completeChangeNoticeTask、failRun 里的变更须知分支。
 * 认领、工作区（只 setSkills([])，不准备检出）、agent 运行、失败后的平台收尾仍由 worker 做；临时目录经 prepare 返回的 release 由平台无条件删除。
 */
import type { Task } from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import type { ModuleGitLabClient } from "../../ports/gitlab-access.ts";
import type { AgentTaskHandler } from "../../ports/task-handler.ts";
import type { TaskLogStore, TaskQueueStore } from "../../store.ts";
import {
  CHANGE_NOTICE_STATEMENT,
  changeNoticeInstructions,
  completeChangeNoticeRun,
  prepareChangeNoticeRun,
  removeChangeNoticeDir,
  type ChangeNoticeRunDeps,
  type PreparedChangeNotice,
} from "./change-notice.ts";

export interface ChangeNoticeTaskDeps {
  store: Pick<TaskQueueStore, "getTask" | "updateTaskIfStatusAndRunOwner"> & Pick<TaskLogStore, "addLog"> & ChangeNoticeRunDeps["store"];
  config: Pick<AppConfig, "workspaceRoot">;
}

export function changeNoticeTaskHandler(deps: ChangeNoticeTaskDeps): AgentTaskHandler<PreparedChangeNotice> {
  const { store, config } = deps;

  /** Was worker.ts ensureTaskStillRunning, the branch ensureTaskRunnableForCompletion takes for a task without a merge request. */
  const ensureStillRunning = async (taskId: string, runOwner: string): Promise<Task> => {
    const latestTask = await store.getTask(taskId);
    if (!latestTask || latestTask.status !== "RUNNING" || latestTask.runOwner !== runOwner) {
      throw new Error("Task cancelled before completion was recorded");
    }
    return latestTask;
  };

  return {
    kind: "agent",
    triggers: ["PROFILE_CHANGE_NOTICE"],
    // Keep AX closed until project reference isolation is verified in the target runtime.
    backendSupport: (backend) => backend === "ax"
      ? { status: "rejected", reason: "AX 运行环境暂不支持为下游起草接口变更须知（尚未确认目标运行环境的项目只读工作区能力）。如有下游受影响，请在合并说明里手动告知。" }
      : { status: "supported" },
    workspace: "platform",
    reportsToGitLab: false,
    promptScope: "project",
    promptBlockIds: ["change-notice"],

    /** Was prompts.ts's PROFILE_CHANGE_NOTICE branch (1.3 H7a): project-profile §2.5.8, a scratch directory with change-notice-input.json, no checkout. */
    prompt: (_task, kit) => [
      kit.header,
      kit.skillBlock,
      kit.languageBlock,
      kit.statement(CHANGE_NOTICE_STATEMENT),
      kit.track("change-notice", changeNoticeInstructions(kit.projectInputPath)),
      kit.contractPrecedence,
    ].join("\n\n"),

    /** Was worker.ts prepareChangeNoticeTask: the draft's input file; nothing used downstream any more means no agent. */
    async prepare(ctx, ports) {
      const { task, runOwner, projectInputs } = ctx;
      let client: ModuleGitLabClient | undefined;
      try {
        client = ports.gitlab.asBot();
      } catch {
        client = undefined;
      }
      if (!client?.getMergeRequest) throw new Error("变更须知需要 GitLab 客户端读取 MR");
      const bot = client;
      const prepared = await prepareChangeNoticeRun(
        { store, gitlab: { getMergeRequest: (projectId, iid) => bot.getMergeRequest(projectId, iid) }, workspaceRoot: config.workspaceRoot },
        task,
        projectInputs,
      );
      const updated = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, { workspacePath: prepared.dir });
      if (!updated) {
        if (!projectInputs) await removeChangeNoticeDir(prepared.dir);
        throw new Error("Task claimed by another worker before the change notice input was recorded");
      }
      return {
        state: prepared,
        ...(prepared.inputPath ? { projectInputPath: prepared.inputPath } : {}),
        task: updated,
        ...(!projectInputs ? { release: () => removeChangeNoticeDir(prepared.dir) } : {}),
        ...(prepared.needsAgent ? {} : { skipAgent: true }),
      };
    },

    /** Was worker.ts completeChangeNoticeTask. */
    async complete(ctx, prepared, { finalMessage }) {
      const { task, runOwner } = ctx;
      // A task cancelled after its agent finished writes no draft.
      const current = await store.getTask(task.id);
      if (!current || current.status !== "RUNNING" || current.runOwner !== runOwner) throw new Error("Task cancelled before the change notice draft was saved");
      const notice = await completeChangeNoticeRun({ store }, current, prepared, finalMessage);
      await store.addLog(task.id, "system", notice ? `变更须知草稿已生成：${notice.items.length} 项，待 Maintainer 确认` : "没有被下游使用的接口变化，未生成草稿");
      await ensureStillRunning(task.id, runOwner);
      const completed = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        status: "COMPLETED",
        completedAt: new Date().toISOString(),
      });
      if (!completed) throw new Error("Task cancelled before completion was recorded");
      await store.addLog(task.id, "system", "Task completed");
    },

    /**
     * Was failRun's change-notice branch: project-profile-design §2.5.8 nothing goes to GitLab; the maintainer regenerates from the notices page.
     * The status is this task's own auth / doctor reading of the message, as before (not the platform's input.status).
     * A write that did not land returns no task: the platform then logs 「Task failure ignored because task is no longer running」,
     * the line this branch wrote itself.
     */
    async fail(task, input, runOwner) {
      const message = input.errorMessage ?? "";
      const failed = runOwner
        ? await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
          status: message.includes("auth") || message.includes("doctor") ? "BLOCKED_AUTH" : "FAILED",
          completedAt: new Date().toISOString(),
          errorMessage: message,
        })
        : undefined;
      if (!failed) return { shouldReport: false };
      await store.addLog(task.id, "system", `Task failed: ${message}`);
      return { task: failed, shouldReport: false };
    },
  };
}
