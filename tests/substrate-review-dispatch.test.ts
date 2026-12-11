import { parseAgentTranscript, type Task } from "../packages/shared/src/index.ts";
import { describe, expect, it, vi } from "vitest";

import { extractPlanOutput } from "../apps/server/src/plan-artifacts.ts";
import { reviewTranscriptOutcome } from "../apps/server/src/reporter.ts";
import { SubstrateReviewDispatcher, substrateAssistantLog, substrateReviewLog } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import type { SubstrateReviewInput } from "../apps/server/src/runtime/substrate/review-receipt.ts";

const head = "a".repeat(40);
const base = "b".repeat(40);
const project = { id: 42, pathWithNamespace: "sample/review-project" };
const task = { id: "task-1", project, trigger: "MR_ASSIGNED_REVIEW", agent: "codex", headSha: head, payload: {},
  mergeRequest: { iid: 7, targetBranch: "main" } } as Task;
const approval = { targetSha: head, status: "completed" as const, review: { changeSummary: "Pinned review", comments: [
  { category: "issue", severity: "high", title: "Review finding", body: "Do not lose the final block", path: "src/index.ts", line: 12 },
] } };
const liveMr = { state: "opened", iid: 7, project_id: 42, source_project_id: 42, sha: head,
  target_branch: "main", diff_refs: { head_sha: head, base_sha: base } };

function fixture(options: { allowMrFixPlan?: boolean; modelProvider?: "codex-native-oauth" | "openai-api-key-fixture" } = {}) {
  let staged: SubstrateReviewInput | undefined;
  const stageInput = vi.fn(async (_taskId: string, _owner: string, _runId: string, input: SubstrateReviewInput) => {
    staged = input;
    return true;
  });
  const receipts = { stageInput, stagedInput: vi.fn(async () => staged), result: vi.fn(async () => approval) };
  const gitlab = { getMergeRequest: vi.fn(async () => liveMr),
    getProject: vi.fn(async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace })) };
  const start = vi.fn();
  const dispatcher = new SubstrateReviewDispatcher({ project, gitlabOrigin: "https://git.example.test", gitlab, ...options,
    receipts, actors: { start }, runs: { get: vi.fn(async () => undefined) },
    plan: vi.fn(async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "review-template" },
      templateVersion: "v1", rules: [] })),
  });
  const prompt = vi.fn(async () => "Stable review prompt");
  return { dispatcher, receipts, gitlab, start, prompt,
    review: () => dispatcher.dispatch(task, "owner", prompt, async () => undefined, new AbortController().signal) };
}

describe("opt-in native Substrate review dispatcher", () => {
  it("binds the exact GitLab input and uses the saved receipt without restaging on reclaim", async () => {
    const { dispatcher, receipts, prompt, start, review } = fixture();
    expect(dispatcher.supports(task)).toBe(true);
    expect(dispatcher.supports({ ...task, project: { ...project, id: 43 } })).toBe(false);
    expect(dispatcher.supports({ ...task, agent: "claude" })).toBe(false);
    expect(dispatcher.supports({ ...task, trigger: "MR_UPDATED_REVIEW" })).toBe(false);
    await expect(review()).resolves.toEqual(approval);
    expect(receipts.stageInput).toHaveBeenCalledWith(task.id, "owner", task.id, {
      baseSha: base, targetBranch: "main", targetSha: head,
      prompt: "Stable review prompt", repositoryUrl: "https://git.example.test/sample/review-project.git",
    });
    await expect(review()).resolves.toEqual(approval);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses a newer GitLab head immediately before returning a receipt for writeback", async () => {
    const { gitlab, start, review } = fixture();
    gitlab.getMergeRequest.mockResolvedValueOnce(liveMr).mockResolvedValueOnce(liveMr)
      .mockResolvedValueOnce({ ...liveMr, diff_refs: { ...liveMr.diff_refs, head_sha: "c".repeat(40) } });
    await expect(review()).rejects.toThrow("no longer matches the pinned Substrate review");
    expect(start).not.toHaveBeenCalled();
  });

  it("passes the Actor review through the existing GitLab reporter's transcript grammar", () => {
    const transcript = parseAgentTranscript([{ stream: "stdout", message: substrateReviewLog(approval.review, task.id),
      timestamp: "2026-12-11T00:00:00.000Z" }]);
    const outcome = reviewTranscriptOutcome(transcript, true);
    expect(outcome.extraction.comments).toHaveLength(1);
    expect(outcome.extraction.comments[0]).toMatchObject({ location: { path: "src/index.ts", line: 12 }, body: "Do not lose the final block" });
  });
});


describe("native initial MR repair plan", () => {
  const initial = { ...task, trigger: "MR_FIX_PLAN" } as const;

  it("requires explicit project and OAuth mode and keeps revisions and implementation separate", () => {
    expect(fixture().dispatcher.supports(initial)).toBe(false);
    expect(fixture({ allowMrFixPlan: true, modelProvider: "openai-api-key-fixture" }).dispatcher.supports(initial)).toBe(false);
    const native = fixture({ allowMrFixPlan: true, modelProvider: "codex-native-oauth" }).dispatcher;
    expect(native.supports(initial)).toBe(true);
    expect(native.supports({ ...initial, trigger: "MR_FIX_PLAN_REVISED" })).toBe(false);
    expect(native.supports({ ...initial, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" })).toBe(false);
    expect(native.supports({ ...initial, trigger: "CI_REBASE" })).toBe(false);
  });

  it("feeds signed text into the existing plan parser without wrapping it as review JSON", () => {
    const markdown = "# MR Fix Plan: Empty list\n\n## Atomic tasks\n\n- Handle the empty list.";
    expect(extractPlanOutput([{ stream: "stdout", message: substrateAssistantLog(markdown, initial.id),
      timestamp: "2026-12-11T00:00:00.000Z" }])).toContain("Handle the empty list.");
  });
});
