import { describe, expect, it, vi } from "vitest";

import { headMovedDispatcher, lifecycleClosedDispatcher, readerPostClassifier } from "../apps/server/src/module-request-hooks.ts";
import { moduleRequestHooks } from "../apps/server/src/modules/index.ts";
import { isReviewViewReaderPost } from "../apps/server/src/modules/review-view/http/views.ts";
import type { ModuleLifecycleHooks } from "../apps/server/src/ports/module-hooks.ts";

// consolidation-plan-2026-11「1.3 的 MR 拆分」H6b-1：请求分类与生命周期关闭改经模块钩子（debt-list D-16）。
// 「读者 POST」决定只读身份能发哪些 POST，属于权限边界：放行的路径清单必须与改动前的单个函数逐一相同。

const CASES: ReadonlyArray<[method: string, path: string, readerPost: boolean]> = [
  // 改动前放行的两类，以及它们仅有的形态。
  ["POST", "/api/review-views/v1/opened", true],
  ["POST", "/api/review-views/v1/start", true],
  ["POST", "/api/review-views/abc-123/opened", true],
  // 同前缀、近似路径、其他方法与其他写接口都不放行。
  ["GET", "/api/review-views/v1/opened", false],
  ["PUT", "/api/review-views/v1/start", false],
  ["POST", "/api/review-views/v1/regenerate", false],
  ["POST", "/api/review-views/v1/opened/extra", false],
  ["POST", "/api/review-views//opened", false],
  ["POST", "/api/review-views/v1/a/opened", false],
  ["POST", "/api/review-views/v1/started", false],
  ["POST", "/api/review-views/opened", false],
  ["POST", "/api/tasks/t1/cancel", false],
  ["POST", "/api/tasks/t1/rerun", false],
  ["POST", "/api/projects/7/settings", false],
];

describe("readerPostClassifier", () => {
  it("allows exactly the POSTs the review view's single function allowed before, no more and no fewer", () => {
    const classify = readerPostClassifier(moduleRequestHooks());
    for (const [method, path, expected] of CASES) {
      expect(classify(method, path), `${method} ${path}`).toBe(expected);
      expect(classify(method, path), `${method} ${path} vs isReviewViewReaderPost`).toBe(isReviewViewReaderPost(method, path));
    }
  });

  it("is true when any module says so, and treats a throwing hook as not a reader POST", () => {
    const classify = readerPostClassifier([
      { isReaderPost: () => { throw new Error("broken"); } },
      {},
      { isReaderPost: (method, path) => method === "POST" && path === "/api/x" },
    ]);
    expect(classify("POST", "/api/x")).toBe(true);
    expect(classify("POST", "/api/y")).toBe(false);
    const warn = vi.fn();
    expect(readerPostClassifier([{ isReaderPost: () => { throw new Error("broken"); } }], { warn })("POST", "/api/review-views/v1/opened")).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("lifecycleClosedDispatcher", () => {
  it("calls every hook in order and only logs a failing one", async () => {
    const calls: string[] = [];
    const warn = vi.fn();
    const hooks: ModuleLifecycleHooks[] = [
      { onLifecycleClosed: async () => { calls.push("first"); throw new Error("boom"); } },
      { onLifecycleClosed: async () => { calls.push("second"); } },
    ];
    await expect(lifecycleClosedDispatcher(hooks)({ projectId: 7, mergeRequestIid: 3, generation: 1 }, { warn })).resolves.toBeUndefined();
    expect(calls).toEqual(["first", "second"]);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("headMovedDispatcher (H8)", () => {
  it("passes the MR and the runner stop to every hook in order and ignores a failing one", async () => {
    const calls: string[] = [];
    const stopRunner = vi.fn(async () => undefined);
    const hooks: ModuleLifecycleHooks[] = [
      { onHeadMoved: () => { calls.push("first"); throw new Error("sync boom"); } },
      { onHeadMoved: async (mergeRequest, stop) => { calls.push(`second:${mergeRequest.projectId}/${mergeRequest.mergeRequestIid}`); await stop("t1", "old head"); } },
    ];
    await expect(headMovedDispatcher(hooks)({ projectId: 7, mergeRequestIid: 3 }, stopRunner)).resolves.toBeUndefined();
    expect(calls).toEqual(["first", "second:7/3"]);
    expect(stopRunner).toHaveBeenCalledWith("t1", "old head");
  });
});
