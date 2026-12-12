/**
 * 审查视图对比解释任务（MR_REVIEW_VIEW_COMPARE，review-view-design §15.3.4「生成说明」）的 agent 处理器
 * （ports/task-handler.ts 的 AgentTaskHandler；consolidation-plan-2026-11「1.2 的 MR 拆分」M8c-2）。
 * 由 worker.ts 原样搬来：prepareRun 里的 prepareCompareExplanationRun 调用、completeReviewViewCompareTask、
 * finalizeFailedReviewViewCompareTask，以及 reviewViewSnapshotShas 里对比任务那一支。
 * 快照、认领、agent 运行、失败后的通用收尾（取消 / 取代 / 生命周期关闭、状态通知）仍由平台做；
 * 提示词自 1.3 H7b 起由本处理器的 prompt 提供。
 */
import type { Task } from "@ci-agent/shared";

import { cleanupTerminalBrowserResources } from "../../browser-cleanup.ts";
import type { AppConfig } from "../../config.ts";
import type { ModuleGitLabClient } from "../../ports/gitlab-access.ts";
import type { AgentTaskHandler } from "../../ports/task-handler.ts";
import type { ReviewViewRecord, TaskStore } from "../../store.ts";
import {
  failCompareExplanationRun,
  finalizeCompareExplanationRun,
  prepareCompareExplanationRun,
  reviewViewCompareTaskPayloadOf,
  type PreparedCompareExplanationRun,
} from "./compare-task.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import { REVIEW_VIEW_COMPARE_EXPLAIN_CONTRACT, REVIEW_VIEW_COMPARE_INPUT_DIR, REVIEW_VIEW_COMPARE_INPUT_FILE } from "../../prompt-contract.ts";

export interface ReviewViewCompareTaskDeps {
  store: TaskStore;
  config: Pick<AppConfig, "browserArtifactRoot" | "seleniumRemoteUrl" | "seleniumVideoDir">;
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function reviewViewCompareTaskHandler(deps: ReviewViewCompareTaskDeps): AgentTaskHandler<PreparedCompareExplanationRun> {
  const { store, config } = deps;

  /** Was worker.ts cleanupTerminalBrowserResources (the worker's wrapper): a failure is logged, never thrown. */
  const cleanupBrowser = async (taskId: string): Promise<void> => {
    try {
      const task = await store.getTask(taskId);
      if (!task) {
        return;
      }
      await cleanupTerminalBrowserResources(task, config);
    } catch (error) {
      await store.addLog(taskId, "system", `Browser resource cleanup failed: ${messageFromError(error)}`).catch(() => undefined);
    }
  };

  return {
    kind: "agent",
    triggers: ["MR_REVIEW_VIEW_COMPARE"],
    // Phase 2 2.3-8: supported on AX too, in the task's own sandbox on a commits workspace (2.3-5c); a cold start on both backends.
    backendSupport: () => ({ status: "supported" }),
    // review-view-design §17.2: a comparison runs in a snapshot of its own, holding no MR lease.
    workspace: "snapshot",
    // Its failure takes the platform's whole failure path (cancel / supersede / closed lifecycle, status note), as before;
    // fail's shouldReport: false keeps it off GitLab.
    reportsToGitLab: true,

    /**
     * Was prompts.ts's MR_REVIEW_VIEW_COMPARE branch (consolidation-plan-2026-11「1.3 的 MR 拆分」H7b): review-view-design §15.3.4,
     * a cold start in the MR's container; everything it needs is in compare.json.
     */
    prompt: (task, kit) => [
      kit.header,
      kit.skillBlock,
      kit.languageBlock,
      kit.statement(
        "Task: Explain to a human reviewer how two versions of this merge request's review view differ. Do not modify files or push.",
        "Read the input, then the code of the newer version as far as the explanation needs it; check line numbers and quotes against that version before citing them.",
      ),
      kit.workspaceReadyNoWorktree(),
      ...kit.routedSkillBlock(),
      kit.resultContract(isPinnedSubstrateReview(task)
        ? REVIEW_VIEW_COMPARE_EXPLAIN_CONTRACT.replace(`${REVIEW_VIEW_COMPARE_INPUT_DIR}/${REVIEW_VIEW_COMPARE_INPUT_FILE}`,
          "/run/ci-agent-output/compare.json")
        : REVIEW_VIEW_COMPARE_EXPLAIN_CONTRACT),
      kit.contractPrecedence,
    ].join("\n\n"),

    /** Was the comparison branch of worker.ts reviewViewSnapshotShas: the commits of both versions. */
    async snapshotShas(task) {
      const shas: string[] = [];
      const addView = (view: ReviewViewRecord | undefined) => {
        if (!view) return;
        shas.push(view.headSha, view.baseSha, view.startSha);
      };
      const comparisonId = reviewViewCompareTaskPayloadOf(task.payload)?.comparisonId;
      if (comparisonId) {
        const comparison = await store.getReviewViewComparison(comparisonId);
        if (comparison) {
          addView(await store.getReviewView(comparison.fromViewId));
          addView(await store.getReviewView(comparison.toViewId));
        }
      }
      return [...new Set(shas.filter((sha): sha is string => Boolean(sha)))];
    },

    /** Was worker.ts prepareRun's comparison branch: review-view-design §15.3.4, 「生成说明」 writes its input before the agent runs. */
    async prepare(ctx, ports) {
      let client: ModuleGitLabClient | undefined;
      try {
        client = ports.gitlab.asBot();
      } catch {
        client = undefined;
      }
      const prepared = await prepareCompareExplanationRun({
        store,
        task: ctx.task,
        ...(client ? { client } : {}),
        log: (message) => store.addLog(ctx.task.id, "system", message),
        // Phase 2 2.3-4: `compare.json` goes where the platform says (on Docker, this task's workspace on disk).
        inputs: ctx.agentInputs,
        // Phase 2 2.3-5a: the server reads git in the workspace the platform prepared for it, not task.workspacePath.
        workspacePath: ctx.workspacePath,
        trustedBare: ctx.trustedBare,
      });
      return { state: prepared };
    },

    /** Was worker.ts completeReviewViewCompareTask: the explanation (or why there is none) lands on its comparison row, never on GitLab. */
    async complete(ctx, prepared) {
      const { task, runOwner } = ctx;
      const result = await finalizeCompareExplanationRun({
        store,
        task,
        prepared,
        runOwner,
        logs: await store.getLogs(task.id),
      });
      await store.addLog(
        task.id,
        "system",
        result
          ? `Review view comparison ${prepared.comparison.id} is now ${result.status}${result.reason ? `: ${result.reason}` : ""}`
          : `Review view comparison ${prepared.comparison.id} was not updated (no longer owned by this task)`,
      );
      await ctx.ensureRunnableForCompletion();
      const completed = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, {
        status: "COMPLETED",
        completedAt: new Date().toISOString(),
      });
      if (!completed) {
        throw new Error("Task cancelled before completion was recorded");
      }
      await cleanupBrowser(task.id);
      await store.addLog(task.id, "system", "Task completed");
    },

    /** Was worker.ts finalizeFailedReviewViewCompareTask: a failed explanation fails its comparison row too; nothing goes to GitLab. */
    async fail(task, input, runOwner) {
      const lifecycle = task.mergeRequest
        ? await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid)
        : undefined;
      const patch = lifecycle?.status === "CLOSED"
        ? { status: "CANCELLED" as const, completedAt: input.completedAt, errorMessage: "Merge request lifecycle is closed" }
        : { status: input.status, completedAt: input.completedAt, errorMessage: input.errorMessage };
      const finalized = runOwner
        ? await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", runOwner, patch)
        : await store.updateTaskIfStatus(task.id, "RUNNING", patch);
      if (finalized) {
        await cleanupBrowser(finalized.id);
        if (reviewViewCompareTaskPayloadOf(task.payload)) {
          const reason = `对比任务失败：${input.errorMessage ?? patch.status}`;
          if (await failCompareExplanationRun(store, task, reason)) {
            await store.addLog(task.id, "system", "Review view comparison marked FAILED");
          }
        }
        if (patch.status !== "CANCELLED") {
          await store.addLog(task.id, "system", `Task failed: ${input.errorMessage ?? patch.status}`);
        }
      }
      return { ...(finalized ? { task: { id: finalized.id, status: finalized.status } as Pick<Task, "id" | "status"> } : {}), shouldReport: false };
    },
  };
}
