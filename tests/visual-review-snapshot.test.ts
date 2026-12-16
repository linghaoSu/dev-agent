import { it, expect } from "vitest";
import { visualReviewSnapshot } from "../apps/server/src/http/task-detail.ts";
import { visualReviewStatus } from "../apps/web/src/components/TaskDetail.tsx";
import type { TaskDetail } from "../apps/web/src/api.ts";

it("projects only the visual decision and trigger category for reviews", () => {
  const payload = { substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "issueLabels", prompt: "private sample" };
  expect(visualReviewSnapshot({ trigger: "SLASH_REVIEW", payload })).toEqual({
    substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "issueLabels",
  });
  expect(visualReviewSnapshot({ trigger: "SLASH_FIX", payload })).toEqual({});
  expect(visualReviewSnapshot({ trigger: "ISSUE_PLANNED_IMPLEMENTATION", payload })).toEqual({
    substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "issueLabels",
  });
  expect(visualReviewSnapshot({ trigger: "ISSUE_PLANNED_IMPLEMENTATION", payload: {
    ...payload, substrateVisualVerificationTrigger: "all",
  } })).toEqual({ substrateVisualVerification: "enabled" });
  expect(visualReviewSnapshot({ trigger: "MR_ASSIGNED_REVIEW", payload: {} })).toEqual({});
  expect(visualReviewSnapshot({ trigger: "MR_UPDATED_REVIEW", payload: {
    ...payload, substrateVisualVerificationTrigger: "private sample",
  } })).toEqual({ substrateVisualVerification: "enabled" });
});

it("keeps a visual match distinct from successful execution", () => {
  const detail = { task: { status: "COMPLETED" }, substrateVisualVerificationTrigger: "mrKeywords" } as TaskDetail;
  expect(visualReviewStatus(detail)).toBe("");
  expect(visualReviewStatus({ ...detail, substrateVisualVerification: "off" })).toBe("未开启");
  expect(visualReviewStatus({ ...detail, substrateVisualVerification: "unmatched" })).toContain("未命中");
  expect(visualReviewStatus({ ...detail, substrateVisualVerification: "settings-error" })).toContain("不可用");
  expect(visualReviewStatus({ ...detail, substrateVisualVerification: "unavailable" })).toContain("运行器缺失");
  expect(visualReviewStatus({ ...detail, substrateVisualVerification: "enabled" })).toContain("未执行");
});

it("reports browser action outcomes independently of task completion and video availability", () => {
  const detail = { task: { status: "COMPLETED" }, substrateVisualVerification: "enabled" } as TaskDetail;
  const summary = (statuses: (string | undefined)[], available = true) => visualReviewStatus({
    ...detail, browserArtifacts: {
      available, operations: statuses.map((status, index) => ({
        operationId: String(index), sessionId: "test", action: "open", status,
      })),
    },
  });
  expect(summary(["failed", "failed"])).toBe("浏览器操作 · 失败 2 次，详见录制");
  expect(summary(["failed", "ok"])).toBe("浏览器操作 · 失败 1 次、成功 1 次，详见录制");
  expect(summary(["ok"])).toBe("浏览器操作 · 成功 1 次，详见录制");
  expect(summary(["degraded", undefined], false)).toBe("浏览器操作 · 结果未知 2 次");
});
