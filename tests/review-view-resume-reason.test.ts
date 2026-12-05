// Phase 2 2.3-7: the review view page's「本次没有续接评审会话：<原因>」(modules/review-view/resume-reason.ts). Pure functions,
// nothing mocked. The recorded reasons are the ones worker.ts writes (axNativeResumeFallbackReason, runResumable).
import { describe, expect, it } from "vitest";
import { reviewViewNotResumed, reviewViewResumeReasonText } from "../apps/server/src/modules/review-view/resume-reason.ts";

const axTask = (nativeResume: Record<string, unknown> | undefined, records: Record<string, unknown> = { runnerSandbox: { backend: "ax" } }, agent = "codex") => ({
  agent: agent as "codex",
  payload: { ...records, runnerContextReuse: { inheritContext: true, target: "mr_review", ...(nativeResume ? { nativeResume } : {}) } },
});
const fellBack = (failedReason: string) => ({ attempted: true, succeeded: false, failedReason, fallbackUsed: true });

describe("reviewViewResumeReasonText", () => {
  it.each([
    ["Previous context not resumed on AX: source_credential_differs", "评审与本次使用的凭证不同"],
    ["Previous context not resumed on AX: source_sandbox_reclaimed", "评审沙箱已按保留期回收"],
    ["Previous context not resumed on AX: source_task_missing", "评审任务已被清理"],
    ["AX history unavailable: source_has_no_main_conversation", "评审沙箱里没有可用的会话历史（AX 运行环境特有，source_has_no_main_conversation）"],
    ["codex exec resume review-session exited with code 1", "续接评审会话失败，已改为从头生成（codex exec resume review-session exited with code 1）"],
    ["codex exec resume review-session failed: boom", "续接评审会话失败，已改为从头生成（codex exec resume review-session failed: boom）"],
    // Never dropped: an unknown code, or a text from elsewhere, is shown as it is.
    ["Previous context not resumed on AX: source_something_new", "未识别的原因：Previous context not resumed on AX: source_something_new"],
    ["something else", "未识别的原因：something else"],
  ])("explains %s", (failedReason, text) => {
    expect(reviewViewResumeReasonText(failedReason)).toBe(text);
  });
});

describe("reviewViewNotResumed", () => {
  it("explains a view task on AX whose resume fell back to a cold start", () => {
    expect(reviewViewNotResumed(axTask(fellBack("Previous context not resumed on AX: source_credential_differs"))))
      .toEqual({ reason: "评审与本次使用的凭证不同" });
    // Any AX record counts: a saved route, or a completed AX result after the sandbox was reclaimed.
    expect(reviewViewNotResumed(axTask(fellBack("x"), { runnerRoute: "ax" }))).toEqual({ reason: "未识别的原因：x" });
    expect(reviewViewNotResumed(axTask(fellBack("x"), { axNativeResult: {} }))).toEqual({ reason: "未识别的原因：x" });
  });

  it("explains a resumable view on AX whose agent is not Codex, which never tries (as on Docker)", () => {
    expect(reviewViewNotResumed(axTask(undefined, { runnerSandbox: { backend: "ax" } }, "claude")))
      .toEqual({ reason: "视图使用的是 claude，只有 Codex 能续接评审会话" });
    expect(reviewViewNotResumed(axTask(undefined, {}, "claude")))
      .toEqual({ reason: "视图使用的是 claude，只有 Codex 能续接评审会话" });
    // A regeneration carries no runnerContextReuse and was never meant to resume.
    expect(reviewViewNotResumed({ agent: "claude", payload: { runnerSandbox: { backend: "ax" } } })).toBeUndefined();
  });

  it("explains a Docker history miss without exposing the history path", () => {
    expect(reviewViewNotResumed(axTask(fellBack("No matching Codex exec session found for previous context in /work"), {})))
      .toEqual({ reason: "找不到可续接的评审会话历史" });
  });

  it("says nothing for a resumed task, one never attempted, or no view task", () => {
    expect(reviewViewNotResumed(axTask({ attempted: true, succeeded: true, sessionId: "s", fallbackUsed: false }))).toBeUndefined();
    expect(reviewViewNotResumed(axTask({ attempted: false, succeeded: false, failedReason: "x", fallbackUsed: true }))).toBeUndefined();
    expect(reviewViewNotResumed(axTask(undefined))).toBeUndefined();
    expect(reviewViewNotResumed(undefined)).toBeUndefined();
  });
});
