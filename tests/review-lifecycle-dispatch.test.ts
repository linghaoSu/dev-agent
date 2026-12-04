// The review result input hook dispatch the worker runs around a review's writeback (apps/server/src/review-lifecycle-dispatch.ts,
// consolidation-plan-2026-11 「1.2 的 MR 拆分」 M8a): registration order, one hook's failure kept to itself, the first entry link
// handed on, each hook's own state brought back to it. The profile registers after the review view since P3-1 (tests/profile-writeback-hooks.test.ts).
import { describe, expect, it, vi } from "vitest";

import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { ReviewLifecycleHooks } from "../apps/server/src/ports/review-lifecycle.ts";
import {
  reviewHooksAfterWriteback,
  reviewHooksBeforeWriteback,
  startReviewHooks,
} from "../apps/server/src/review-lifecycle-dispatch.ts";
import type { Task } from "../packages/shared/src/index.ts";

const task = {
  id: "review-1",
  trigger: "MR_ASSIGNED_REVIEW",
  project: { id: 7, pathWithNamespace: "g/p" },
  mergeRequest: { iid: 3, title: "t", sourceBranch: "s", targetBranch: "main" },
  headSha: "h".repeat(40),
} as unknown as Task;
const ports = {} as ModulePorts;
const extraction = { parsedBlocks: 2, parseFailed: false, comments: [] };

describe("review lifecycle hook dispatch", () => {
  it("keeps one hook's failure to itself, hands on the first link and brings each hook its own state", async () => {
    const logs: string[] = [];
    const log = async (message: string) => logs.push(message);
    const seen: Array<{ hook: string; state: unknown; link?: string }> = [];
    const failing: ReviewLifecycleHooks = {
      // Throws synchronously, before returning a promise: caught all the same.
      beforeWriteback: () => {
        throw new Error("first hook broke");
      },
      afterWriteback: async (event) => {
        seen.push({ hook: "failing", state: event.state });
      },
    };
    const linking: ReviewLifecycleHooks = {
      beforeWriteback: async () => ({ entryLink: { url: "https://view/1", deferred: true }, state: { viewId: "view-1" } }),
      afterWriteback: async (event) => {
        seen.push({ hook: "linking", state: event.state });
      },
    };
    const reading: ReviewLifecycleHooks = {
      beforeWriteback: async (event) => {
        seen.push({ hook: "reading", state: undefined, ...(event.entryLink ? { link: event.entryLink.url } : {}) });
        return { entryLink: { url: "https://later" }, state: "own" };
      },
      afterWriteback: async (event) => {
        seen.push({ hook: "reading", state: event.state });
      },
    };
    const lifecycle = { hooks: [failing, linking, reading], ports };

    const before = await reviewHooksBeforeWriteback(lifecycle, task, extraction, log);
    expect(logs).toEqual(["Review writeback hook failed: first hook broke"]);
    expect(before?.entryLink).toEqual({ url: "https://view/1", deferred: true });
    expect(seen).toEqual([{ hook: "reading", state: undefined, link: "https://view/1" }]);

    seen.length = 0;
    await reviewHooksAfterWriteback(lifecycle, task, before, { findingDiscussions: [] }, log);
    expect(seen).toEqual([
      { hook: "failing", state: undefined },
      { hook: "linking", state: { viewId: "view-1" } },
      { hook: "reading", state: "own" },
    ]);
  });

  it("logs a failing afterWriteback (even one that throws synchronously) and still runs the next one", async () => {
    const logs: string[] = [];
    const next = vi.fn(async () => undefined);
    await reviewHooksAfterWriteback(
      { hooks: [{ afterWriteback: () => { throw new Error("boom"); } }, { afterWriteback: next }], ports },
      task,
      { states: [] },
      {},
      async (message) => logs.push(message),
    );
    expect(logs).toEqual(["Review follow-up hook failed: boom"]);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("runs nothing without hooks or without a merge request", async () => {
    const hook = { beforeWriteback: vi.fn(async () => undefined), onReviewStarted: vi.fn() };
    expect(await reviewHooksBeforeWriteback(undefined, task, extraction, async () => undefined)).toBeUndefined();
    const withoutMr = { ...task, mergeRequest: undefined } as Task;
    expect(await reviewHooksBeforeWriteback({ hooks: [hook], ports }, withoutMr, extraction, async () => undefined)).toBeUndefined();
    startReviewHooks({ hooks: [hook], ports }, withoutMr, async () => undefined);
    expect(hook.beforeWriteback).not.toHaveBeenCalled();
    expect(hook.onReviewStarted).not.toHaveBeenCalled();
  });

  it("starts each onReviewStarted without waiting, and logs one that fails", async () => {
    const logs: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const second = vi.fn();
    startReviewHooks(
      { hooks: [{ onReviewStarted: () => slow }, { onReviewStarted: () => { throw new Error("nope"); } }, { onReviewStarted: second }], ports },
      task,
      async (message) => logs.push(message),
    );
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(logs).toEqual(["Review start hook failed: nope"]));
    release();
  });
});
