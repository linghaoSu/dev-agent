/** Explain why review-view generation fell back from the original review session. */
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

/** A Docker history error can contain a path or a session identifier. */
function dockerResumeReasonText(reason: string): string {
  if (reason === "Previous context was produced with a different credential") return SOURCE_REASONS.source_credential_differs;
  if (reason === "Native resume requires a merge request head SHA match") return SOURCE_REASONS.source_head_differs_or_unknown;
  if (reason === "No previous context is available" || reason === "No credential history directory for this run" ||
      reason.startsWith("No matching Codex exec session found")) return "找不到可续接的评审会话历史";
  return "无法续接评审会话，已改为从头生成，详情见任务日志";
}

export function reviewViewNotResumed(viewTask: Pick<Task, "agent" | "payload" | "runnerExecution"> | undefined): { reason: string } | undefined {
  if (!viewTask) return undefined;
  const reuse = runnerContextReuseFromPayload(viewTask.payload);
  if (!reuse?.inheritContext) return undefined;
  if (viewTask.agent !== "codex") return { reason: `视图使用的是 ${viewTask.agent}，只有 Codex 能续接评审会话` };
  const nativeResume = reuse.nativeResume;
  if (!nativeResume?.attempted || nativeResume.succeeded || !nativeResume.fallbackUsed || !nativeResume.failedReason) return undefined;
  const ax = savedRunnerRoute(viewTask) === "ax" ||
    (viewTask.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult !== undefined;
  return { reason: (ax ? reviewViewResumeReasonText : dockerResumeReasonText)(nativeResume.failedReason) };
}
