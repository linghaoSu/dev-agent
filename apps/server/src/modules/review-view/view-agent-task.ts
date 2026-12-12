/**
 * 审查视图生成任务（MR_REVIEW_VIEW）的 agent 处理器（ports/task-handler.ts 的 AgentTaskHandler；
 * consolidation-plan-2026-11「1.2 的 MR 拆分」M8d-3；共享笔记 phase1-1.2-m8d-rounds-interface 第 9 节）。
 * precheck / complete / fail 由 worker.ts 原样搬来：standDownStaleReviewViewTask、completeReviewViewTask、
 * finalizeFailedReviewViewTask。snapshotShas / prepare / runAgent 接到 M8d-1、M8d-2 已搬好的模块函数上。
 * 快照、认领、轮次原语、失败后的通用收尾（取消 / 取代 / 生命周期关闭、状态通知）仍由平台做；提示词由 1.3 H7b 视图段
 * 从 prompts.ts 搬来（prompt）。
 */
import type { AgentLog, Task } from "@ci-agent/shared";

import { cleanupTerminalBrowserResources } from "../../browser-cleanup.ts";
import type { AppConfig } from "../../config.ts";
import { runnerContextReuseFromPayload } from "../../context-reuse.ts";
import type { InterfaceChangeImpactProvider } from "../../ports/review-context.ts";
import {
  REVIEW_VIEW_COMPARE_ROUND_CONTRACT,
  REVIEW_VIEW_DIFF_LAYOUT_LINES,
  REVIEW_VIEW_NO_REREVIEW_LINES,
  REVIEW_VIEW_PLAN_CONTRACT,
  REVIEW_VIEW_RESULT_CONTRACT,
  reviewViewGroupRoundLines,
} from "../../prompt-contract.ts";
import type { AgentTaskHandler, TaskPrecheck } from "../../ports/task-handler.ts";
import type { NativeViewHoverPort } from "../../ports/review-view-hover.ts";
import { ensureReviewViewHoverTask } from "./hover-task.ts";
import type { TaskStore } from "../../store.ts";
import type { ReviewViewNormalizeResult } from "./normalize.ts";
import {
  prepareReviewViewTask,
  reviewViewCodeIndex,
  reviewViewSnapshotShas,
  type ReviewViewPrepareDeps,
} from "./prepare-task.ts";
import { runReviewViewRounds } from "./rounds.ts";
import {
  failReviewViewRun,
  finalizeReviewViewRun,
  type PreparedReviewViewRun,
  type ReviewViewGitLabClient,
} from "./run.ts";
import { reviewViewLayoutOf, reviewViewRoundOf, reviewViewTaskPayloadOf, staleReviewViewReason, standDownReviewViewTask } from "./task.ts";

/** 处理器的状态：prepare 产出，runAgent 交回新的一份，complete 读。 */
export interface ReviewViewTaskState {
  prepared: PreparedReviewViewRun;
  deferHoverUntilPublished?: boolean;
  /** review-view-design §13.2 批量视图的归一化结果（原 worker 的 batchedReviewViewResult）。 */
  batchedResult?: ReviewViewNormalizeResult;
  /** review-view-design §15.3.2：接对比轮的单轮，在对比轮之前归一化的结果（原 singleRoundReviewViewResult）。 */
  singleRoundResult?: ReviewViewNormalizeResult;
  /** runAgent 结束时的执行任务（原 completeReviewViewTask 的 executionTask），算 token 基线用；skipAgent 时没有，取 ctx.task。 */
  executionTask?: Task;
}

/**
 * 视图处理器从组合根拿的依赖。后四项在调用时才取（原来 worker 读 `this.preparation.*` 也是调用时）：
 * 生产上 reviewContext 在注册表之后才建，测试替身也是运行时才给。
 */
export interface ReviewViewTaskDeps {
  store: TaskStore;
  config: AppConfig;
  /** 原 worker 的 preparation.gitlabClient。 */
  gitlabClient: () => ReviewViewGitLabClient | undefined;
  hoverDiffs: ReviewViewPrepareDeps["hoverDiffs"];
  nativeViewHover?: NativeViewHoverPort;
  /** 原 preparation.enqueueTask。 */
  enqueueTask: () => ((taskId: string) => Promise<void>) | undefined;
  /** 原 preparation.reviewViewHover（只有测试注入）。 */
  computeHover?: () => ReviewViewPrepareDeps["computeHover"];
  /** 原 preparation.reviewContext?.interfaceChangeImpact。 */
  interfaceChangeImpact?: () => InterfaceChangeImpactProvider | undefined;
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function reviewViewTaskHandler(deps: ReviewViewTaskDeps): AgentTaskHandler<ReviewViewTaskState> {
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

  /** Was worker.ts tokenUsageBaselineLogs: the logs of the run this one continued, if any. */
  const tokenUsageBaselineLogs = async (task: Task): Promise<AgentLog[]> => {
    const previousTaskId = runnerContextReuseFromPayload(task.payload)?.previous?.taskId;
    return previousTaskId ? store.getLogs(previousTaskId) : [];
  };

  return {
    kind: "agent",
    triggers: ["MR_REVIEW_VIEW"],
    // Phase 2 2.3-8: supported on AX too. The agent runs in the task's own sandbox on a commits workspace (2.3-5c) and resumes the
    // review's session read from the review's sandbox (2.3-6b); a cold start says why on the view page (2.3-7).
    backendSupport: () => ({ status: "supported" }),
    // review-view-design §17.2: a view runs in a snapshot of its own, holding no MR lease.
    workspace: "snapshot",
    // Its failure takes the platform's whole failure path (cancel / supersede / closed lifecycle, status note), as before;
    // fail's shouldReport: false keeps it off GitLab.
    reportsToGitLab: true,

    /**
     * The view generation prompt (consolidation-plan-2026-11「1.3 的 MR 拆分」H7b view part): was prompts.ts's MR_REVIEW_VIEW
     * branch, verbatim, over the platform's kit. Block ids and their order stay what they were (tests/module-prompt-blocks.test.ts).
     * The contracts and the two untracked line sets stay in the kernel's prompt-contract.ts, as the comparison's does.
     */
    prompt(task, kit) {
      // No runner-context block: its "previous plan/fix context" framing does
      // not fit, and the resumed review session already is that context.
      // A batched run (review-view-design §13.2) builds one prompt per round; each is complete on
      // its own, since a round whose resume fails starts cold.
      const round = reviewViewRoundOf(task.payload);
      if (round?.kind === "compare") {
        // review-view-design §15.3.2: continues the view's conversation when it can; complete on its own when it cannot.
        return [
          kit.header,
          kit.skillBlock,
          kit.languageBlock,
          kit.statement(
            "Task: The review view you built is accepted. Now check what became of the suggestions the previous version of this merge request's review view made. Do not modify files or push.",
            "If this conversation continues the review view you just built, reuse what you already read and its evidence ids; otherwise read the code yourself.",
          ),
          kit.workspaceReadyNoWorktree(),
          kit.resultContract(REVIEW_VIEW_COMPARE_ROUND_CONTRACT),
          kit.contractPrecedence,
        ].join("\n\n");
      }
      return [
        kit.header,
        kit.skillBlock,
        kit.languageBlock,
        round?.kind === "plan"
          ? kit.statement(
            "Task: Plan the review view of this large merge request: split its diff hunks into business-level groups that are organized one round each afterwards. Do not modify files or push.",
            "If this conversation continues the review you just finished on this merge request, reuse what you already read; otherwise group from the manifest and the review's findings in `context.json`, reading code only where a hunk's purpose is unclear.",
          )
          : kit.statement(
            round?.kind === "group"
              ? `Task: Build the review view of group ${round.index} of ${round.total} of this merge request for a human reviewer: group every diff hunk of this group into semantic units, back each claim with evidence the CI Agent can verify, and say for each unit whether a person must decide. Do not modify files or push.`
              : "Task: Build the review view of this merge request for a human reviewer: group every diff hunk into semantic units, back each claim with evidence the CI Agent can verify, and say for each unit whether a person must decide. Do not modify files or push.",
            "If this conversation continues the review you just finished on this merge request, reuse what you already read and the findings you reported; otherwise work from `context.json` `review` (its change summary and findings) and read only the hunks' code. Either way, check line numbers and quotes against the current checkout before citing them.",
          ),
        REVIEW_VIEW_NO_REREVIEW_LINES,
        kit.workspaceReadyNoWorktree(),
        ...kit.routedSkillBlock(),
        // Grouping hunks has no use for review preferences; building units does.
        ...(round?.kind === "plan" ? [] : kit.projectProfile()),
        round?.kind === "plan"
          ? kit.resultContract(REVIEW_VIEW_PLAN_CONTRACT)
          : round?.kind === "group"
            ? kit.resultContract(REVIEW_VIEW_RESULT_CONTRACT, reviewViewGroupRoundLines(round.index, round.total, round.inputDir, round.session))
            : reviewViewLayoutOf(task.payload) === "diff"
              ? kit.resultContract(REVIEW_VIEW_RESULT_CONTRACT, REVIEW_VIEW_DIFF_LAYOUT_LINES)
              : kit.resultContract(REVIEW_VIEW_RESULT_CONTRACT),
        kit.contractPrecedence,
      ].join("\n\n");
    },

    /**
     * Was worker.ts standDownStaleReviewViewTask, review-view-design §16.2: a view task due to run whose head is no longer
     * current stands down before it is claimed, without a container or an agent run. The module writes the task and the
     * view row itself (standDownReviewViewTask), so the platform writes nothing.
     */
    async precheck(task): Promise<TaskPrecheck> {
      const viewId = reviewViewTaskPayloadOf(task.payload)?.viewId;
      const view = viewId ? await store.getReviewView(viewId) : undefined;
      if (!view || view.status !== "GENERATING" || view.viewTaskId !== task.id) {
        return {};
      }
      const reason = await staleReviewViewReason(store, view);
      return reason !== undefined && await standDownReviewViewTask(store, task, view, reason) ? { stoodDown: true } : {};
    },

    /** The commits a view reads besides its head (modules/review-view/prepare-task.ts, 1.2 M8d-2). */
    snapshotShas: (task) => reviewViewSnapshotShas(store, task),

    /** Was worker.ts prepareRun's review view branch (1.2 M8d-2); review-view-design §13.1: generatedOnly needs no agent. */
    async prepare(ctx, ports) {
      const deferHoverUntilPublished = Boolean(deps.hoverDiffs &&
        deps.nativeViewHover?.supports({ ...ctx.task, trigger: "MR_REVIEW_VIEW_HOVER" }));
      const prepared = await prepareReviewViewTask({
        deferHoverUntilPublished,
        store,
        config,
        gitlabClient: deps.gitlabClient(),
        tasks: ports.tasks,
        runHoverContainer: ports.containers.runOnce,
        hoverDiffs: deps.hoverDiffs,
        enqueueTask: async (taskId) => {
          await deps.enqueueTask()?.(taskId);
        },
        computeHover: deps.computeHover?.(),
        // Phase 2 2.3-4: the agent's inputs go where the platform says (on Docker, this task's workspace on disk).
        inputs: ctx.agentInputs,
        // Phase 2 2.3-5a: the server reads git in the workspace the platform prepared for it, not task.workspacePath.
        workspacePath: ctx.workspacePath,
      }, ctx.task);
      return { state: { prepared, deferHoverUntilPublished }, ...(prepared.generatedOnly ? { skipAgent: true } : {}) };
    },

    /** Was worker.ts executeRun's review view branch (1.2 M8d-1): the rounds run on the platform's round primitives. */
    async runAgent(_ctx, state, rounds) {
      const result = await runReviewViewRounds({ store, config, prepared: state.prepared, rounds });
      return {
        exitCode: result.exitCode,
        // A batched view never promotes at the end of the run: each cold round promoted its own session as it went.
        ...(result.batched ? { finalPromotion: "skip" as const } : {}),
        state: {
          ...state,
          ...(result.batchedResult ? { batchedResult: result.batchedResult } : {}),
          ...(result.singleRoundResult ? { singleRoundResult: result.singleRoundResult } : {}),
          executionTask: rounds.task(),
        },
      };
    },

    /**
     * Was worker.ts completeReviewViewTask. The view's own verdict (READY, FAILED on a fatal rule, SUPERSEDED when stale)
     * never fails the task (review-view-design §4.2), and the task reports nothing to GitLab: the link was written with the
     * review's note.
     */
    async complete(ctx, state, _outcome, ports) {
      const { task, runOwner } = ctx;
      const { prepared, batchedResult, singleRoundResult } = state;
      const executionTask = state.executionTask ?? task;
      const logs = await store.getLogs(task.id);
      // Read again: a pre-warm still building when the run started may have finished since.
      const codeIndex = prepared.generatedOnly ? undefined : (prepared.codeIndex ?? (await reviewViewCodeIndex({ store, config }, task, prepared, "单元依赖")));
      const interfaceChangeImpact = deps.interfaceChangeImpact?.();
      const result = await finalizeReviewViewRun({
        store,
        task,
        prepared,
        ...(codeIndex ? { codeIndex } : {}),
        logs,
        baselineLogs: await tokenUsageBaselineLogs(executionTask),
        ...(batchedResult ? { batchedResult } : {}),
        ...(singleRoundResult ? { singleRoundResult } : {}),
        ...(interfaceChangeImpact ? { interfaceChangeImpact } : {}),
      });
      await store.addLog(
        task.id,
        "system",
        `Review view ${prepared.view.id} ${result.applied ? "is now" : "was not updated (no longer owned by this task), result"} ` +
          `${result.status}${result.statusReason ? `: ${result.statusReason}` : ""}`,
      );
      if (state.deferHoverUntilPublished && result.applied && result.status === "READY") {
        try {
          const view = await store.getReviewView(prepared.view.id);
          if (view?.status === "READY" && view.viewTaskId === task.id && view.diff) {
            const queued = await ensureReviewViewHoverTask({ store, tasks: ports.tasks, view, diff: view.diff,
              sourceTask: task, nonce: task.id, handoff: "published" });
            if (queued?.created) await ports.tasks.enqueue(queued.task.id);
          }
        } catch {
          // A published view remains usable. The ordinary reclaim sweep picks up any undelivered task.
          await store.addLog(task.id, "system", "已发布审查视图，原生类型信息任务未能完成调度").catch(() => undefined);
        }
      }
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

    /**
     * Was worker.ts finalizeFailedReviewViewTask: terminal states other than the normal completion. Never reported to
     * GitLab (no queued or status note exists); a failure lands on the view row instead, which the page shows with a
     * regenerate button.
     */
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
        const viewId = reviewViewTaskPayloadOf(task.payload)?.viewId;
        if (viewId && patch.status !== "CANCELLED") {
          const reason = `审查视图任务失败：${input.errorMessage ?? patch.status}`;
          if (await failReviewViewRun(store, task, viewId, reason)) {
            await store.addLog(task.id, "system", `Review view ${viewId} marked FAILED`);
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
