/**
 * Phase 2 2.3-7: the Chinese explanation the review view page shows when a view on AX did not resume its review's Codex
 * session (docs/design/review-view-ax-continuation.md §4, Q1 = C: say why, the AX-only reasons apart). It reads the
 * view task's `runnerContextReuse.nativeResume`, which worker.ts writes (prepareAxSnapshotResume, runResumable). Only a
 * task that ran on AX gets one: a Docker deployment's view page is unchanged (whether Docker shows it too is open).
 */
import type { Task } from "@ci-agent/shared";
import { runnerContextReuseFromPayload } from "../../context-reuse.ts";
import { savedRunnerRoute } from "../../runner-route.ts";

const SOURCE_REASONS: Record<string, string> = {
  source_task_missing: "评审任务已被清理",
  source_agent_differs: "评审用的不是 Codex",
  source_generation_differs: "评审之后 MR 已进入新的一轮",
  source_head_differs_or_unknown: "评审时的提交与本次不同",
  source_credential_differs: "评审与本次使用的凭证不同",
  source_not_run_on_ax: "评审不是在 AX 运行环境上完成的",
  source_execution_not_confirmed: "评审的执行没有确认结束",
  source_sandbox_reclaimed: "评审沙箱已按保留期回收",
};

/** The explanation for one recorded reason; an unrecognized one is shown as it is, with a prefix, never dropped. */
export function reviewViewResumeReasonText(failedReason: string): string {
  const coded = /^(AX history unavailable|Previous context not resumed on AX): (\S+)$/.exec(failedReason);
  if (coded?.[1] === "AX history unavailable") return `评审沙箱里没有可用的会话历史（AX 运行环境特有，${coded[2]}）`;
  if (coded && SOURCE_REASONS[coded[2]!]) return SOURCE_REASONS[coded[2]!]!;
  if (/^codex exec resume \S+ (failed|exited with code)/.test(failedReason)) return `续接评审会话失败，已改为从头生成（${failedReason}）`;
  return `未识别的原因：${failedReason}`;
}

/** The view task's not-resumed explanation, only on AX and only when its resume fell back to a cold start. */
export function reviewViewNotResumed(viewTask: Pick<Task, "agent" | "payload" | "runnerExecution"> | undefined): { reason: string } | undefined {
  // On AX: a saved route or sandbox (savedRunnerRoute), or a completed AX result, which retention keeps after it
  // removes the sandbox and the execution record.
  if (!viewTask || (savedRunnerRoute(viewTask) !== "ax" && (viewTask.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult === undefined)) return undefined;
  const reuse = runnerContextReuseFromPayload(viewTask.payload);
  // A view meant to resume (it inherits its review's context) whose agent is not Codex: worker.ts never tries (as Docker's
  // tryPrepareNativeResume), so nothing is recorded; said here (design §4: agent_has_no_history_adapter, cold start with a reason).
  if (reuse?.inheritContext && viewTask.agent !== "codex") return { reason: `视图使用的是 ${viewTask.agent}，只有 Codex 能续接评审会话` };
  const nativeResume = reuse?.nativeResume;
  if (!nativeResume?.attempted || !nativeResume.fallbackUsed || !nativeResume.failedReason) return undefined;
  return { reason: reviewViewResumeReasonText(nativeResume.failedReason) };
}
