// Phase 2 2.3-5a: the review view reads git in the platform's prepare workspace (never task.workspacePath), and a
// platform limit lowers, never raises, the configured group concurrency. No module is mocked.
import { describe, expect, it, vi } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import { hostAgentInputWriter } from "../apps/server/src/agent-input-writer.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { prepareCompareExplanationRun } from "../apps/server/src/modules/review-view/compare-task.ts";
import { reviewViewGroupConcurrency } from "../apps/server/src/modules/review-view/rounds.ts";

describe("prepareCompareExplanationRun without a prepare workspace", () => {
  it("refuses even when the task names a path, and reads nothing", async () => {
    const getReviewViewComparison = vi.fn();
    const task = {
      id: "compare-task", project: { id: 1, pathWithNamespace: "g/p" }, workspacePath: "/some/task/path",
      mergeRequest: { iid: 3, sourceBranch: "s", targetBranch: "main" },
      payload: { reviewViewCompare: { comparisonId: "c1", fromViewId: "v1", toViewId: "v2" } },
    } as unknown as Task;
    await expect(prepareCompareExplanationRun({ store: { getReviewViewComparison } as never, task,
      inputs: hostAgentInputWriter("/nonexistent"), workspacePath: undefined }))
      .rejects.toThrow("Review view comparison task has no prepared merge request workspace");
    expect(getReviewViewComparison).not.toHaveBeenCalled();
  });
});

describe("reviewViewGroupConcurrency", () => {
  it("keeps the configured concurrency when the platform gives no limit (Docker)", () => {
    expect(reviewViewGroupConcurrency(loadConfig({}), undefined)).toBe(3);
    expect(reviewViewGroupConcurrency(loadConfig({ REVIEW_VIEW_GROUP_CONCURRENCY: "5" }), undefined)).toBe(5);
  });

  it("lowers it to the platform's limit (1 on AX) and never raises it", () => {
    expect(reviewViewGroupConcurrency(loadConfig({}), 1)).toBe(1);
    expect(reviewViewGroupConcurrency(loadConfig({ REVIEW_VIEW_GROUP_CONCURRENCY: "2" }), 8)).toBe(2);
    expect(reviewViewGroupConcurrency(loadConfig({ REVIEW_VIEW_GROUP_CONCURRENCY: "2" }), 2)).toBe(2);
  });
});
