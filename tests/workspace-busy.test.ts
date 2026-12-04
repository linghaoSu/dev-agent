import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_WORKSPACE_BUSY_CONFIG, loadConfig } from "../apps/server/src/config.ts";
import { preemptStaleReviewViews } from "../apps/server/src/modules/review-view/task.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import {
  formatWaitDuration,
  workspaceAcquiredLog,
  workspaceBusyRetryDelayMs,
  WorkspaceWaits,
} from "../apps/server/src/workspace-busy.ts";
import {
  leaseHolder,
  mergeRequestLeaseKey,
  resetWorkspaceLeasesForTests,
  tryAcquireMergeRequestLease,
  tryAcquireWorkspaceLease,
  waitForLeaseRelease,
} from "../apps/server/src/workspace-lease.ts";

afterEach(() => {
  resetWorkspaceLeasesForTests();
});

const HOLDER = { taskId: "view-1", trigger: "MR_REVIEW_VIEW" };

describe("workspaceBusyRetryDelayMs", () => {
  it("doubles from the initial delay up to the cap", () => {
    const middle = () => 0.5; // no jitter
    expect([1, 2, 3, 4, 5, 6, 7].map((attempt) => workspaceBusyRetryDelayMs(attempt, DEFAULT_WORKSPACE_BUSY_CONFIG, middle)))
      .toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });

  it("jitters by ±20% and never exceeds the cap", () => {
    expect(workspaceBusyRetryDelayMs(1, DEFAULT_WORKSPACE_BUSY_CONFIG, () => 0)).toBe(1_600);
    expect(workspaceBusyRetryDelayMs(1, DEFAULT_WORKSPACE_BUSY_CONFIG, () => 1)).toBe(2_400);
    expect(workspaceBusyRetryDelayMs(3, DEFAULT_WORKSPACE_BUSY_CONFIG, () => 1)).toBe(9_600);
    expect(workspaceBusyRetryDelayMs(9, DEFAULT_WORKSPACE_BUSY_CONFIG, () => 1)).toBe(30_000);
    expect(workspaceBusyRetryDelayMs(9, DEFAULT_WORKSPACE_BUSY_CONFIG, () => 0)).toBe(24_000);
  });

  it("stays finite for a very long wait", () => {
    expect(workspaceBusyRetryDelayMs(10_000, DEFAULT_WORKSPACE_BUSY_CONFIG, () => 0.5)).toBe(30_000);
  });
});

describe("WorkspaceWaits", () => {
  function waits(config = DEFAULT_WORKSPACE_BUSY_CONFIG) {
    const clock = { now: 1_000_000 };
    return { clock, waits: new WorkspaceWaits(config, () => clock.now, () => 0.5) };
  }

  it("logs when the wait begins, then a summary at most once a minute", () => {
    const { clock, waits: w } = waits();
    expect(w.recordBusy("t", HOLDER, "before-prepare")).toEqual({
      kind: "retry",
      delayMs: 2_000,
      log: "Workspace is busy (held by MR_REVIEW_VIEW task view-1); task returned to the queue, next retry in 2s",
    });
    clock.now += 2_000;
    expect(w.recordBusy("t", HOLDER, "before-prepare")).toEqual({ kind: "retry", delayMs: 4_000 });
    clock.now += 4_000;
    expect(w.recordBusy("t", HOLDER, "before-prepare")).toEqual({ kind: "retry", delayMs: 8_000 });
    clock.now += 60_000;
    expect(w.recordBusy("t", HOLDER, "before-prepare")).toEqual({
      kind: "retry",
      delayMs: 16_000,
      log: "Still waiting for workspace: waited 1m6s over 3 retries (held by MR_REVIEW_VIEW task view-1); next retry in 16s",
    });
    clock.now += 16_000;
    expect(w.recordBusy("t", HOLDER, "before-prepare")).toEqual({ kind: "retry", delayMs: 30_000 });
  });

  it("gives up past the maximum wait, naming the holder, and forgets the wait", () => {
    const { clock, waits: w } = waits({ ...DEFAULT_WORKSPACE_BUSY_CONFIG, maxWaitMs: 60_000 });
    w.recordBusy("t", HOLDER, "before-prepare");
    clock.now += 30_000;
    expect(w.recordBusy("t", HOLDER, "before-prepare").kind).toBe("retry");
    clock.now += 30_000;
    expect(w.recordBusy("t", HOLDER, "before-prepare")).toEqual({
      kind: "timeout",
      message: "等待工作区超时：已等待 1m0s（重试 2 次），工作区被 MR_REVIEW_VIEW task view-1 占用",
    });
    expect(w.has("t")).toBe(false);
  });

  it("never gives up when the maximum wait is 0", () => {
    const { clock, waits: w } = waits({ ...DEFAULT_WORKSPACE_BUSY_CONFIG, maxWaitMs: 0 });
    w.recordBusy("t", undefined, "before-prepare");
    clock.now += 24 * 60 * 60_000;
    expect(w.recordBusy("t", undefined, "before-prepare").kind).toBe("retry");
  });

  it("claims the status note once per holder", () => {
    const { waits: w } = waits();
    w.recordBusy("t", HOLDER, "before-prepare");
    expect(w.claimNoteWrite("t", HOLDER)).toBe(true);
    // A failed write leaves it claimable.
    expect(w.claimNoteWrite("t", HOLDER)).toBe(true);
    w.markNoteWritten("t", HOLDER);
    expect(w.claimNoteWrite("t", HOLDER)).toBe(false);
    expect(w.claimNoteWrite("t", { taskId: "fix-2", trigger: "MR_FIX" })).toBe(true);
    expect(w.claimNoteWrite("unknown-task", HOLDER)).toBe(false);
  });

  it("ends a wait begun after preparation only once that later lease is held", () => {
    const { clock, waits: w } = waits();
    w.recordBusy("t", HOLDER, "after-prepare");
    expect(w.finish("t", "before-prepare")).toBeUndefined();
    expect(w.has("t")).toBe(true);
    clock.now += 5_000;
    const wait = w.finish("t", "after-prepare")!;
    expect(workspaceAcquiredLog(wait, clock.now)).toBe("Workspace acquired after waiting 5s (1 retries)");
    expect(w.has("t")).toBe(false);
    expect(w.finish("t", "before-prepare")).toBeUndefined();
  });

  it("formats durations", () => {
    expect(formatWaitDuration(0)).toBe("0s");
    expect(formatWaitDuration(95_000)).toBe("1m35s");
    expect(formatWaitDuration(3_725_000)).toBe("1h2m");
  });
});

describe("lease holder and release waiting", () => {
  it("records who holds a lease", () => {
    const release = tryAcquireMergeRequestLease(1, 2, 1, HOLDER)!;
    expect(leaseHolder(mergeRequestLeaseKey(1, 2))).toEqual(HOLDER);
    release();
    expect(leaseHolder(mergeRequestLeaseKey(1, 2))).toBeUndefined();
  });

  it("wakes a waiter when the lease is released, and times out otherwise", async () => {
    const release = tryAcquireWorkspaceLease("/w", HOLDER)!;
    const woken = waitForLeaseRelease("/w", 5_000);
    release();
    await expect(woken).resolves.toBe(true);
    await expect(waitForLeaseRelease("/w", 10)).resolves.toBe(true);
    const again = tryAcquireWorkspaceLease("/w")!;
    await expect(waitForLeaseRelease("/w", 10)).resolves.toBe(false);
    again();
  });
});

describe("preemptStaleReviewViews", () => {
  const project = { id: 1, pathWithNamespace: "g/p" };
  const mergeRequest = (iid: number) => ({ iid, title: "", sourceBranch: "s", targetBranch: "main" });

  async function viewWithTask(store: InMemoryStore, iid: number, headSha: string, status: "PENDING" | "RUNNING") {
    const { view } = await store.createReviewView({
      projectId: 1, mergeRequestIid: iid, generation: 1, headSha, baseSha: "b", startSha: "b", reviewTaskId: "r", status: "GENERATING",
    });
    const task = await store.createTask({
      trigger: "MR_REVIEW_VIEW", project, mergeRequest: mergeRequest(iid), agent: "codex", payload: { reviewView: { viewId: view.id } }, headSha,
    });
    await store.updateTask(task.id, { status });
    await store.updateReviewView(view.id, { viewTaskId: task.id });
    return { view, task };
  }

  it("cancels old-head views of this MR only, and only those", async () => {
    const store = new InMemoryStore();
    for (const iid of [2, 3]) {
      await store.reserveMergeRequestReviewTask({
        trigger: "MR_ASSIGNED_REVIEW", project, mergeRequest: mergeRequest(iid), agent: "codex", payload: {}, headSha: "h1",
      });
    }
    const runningOld = await viewWithTask(store, 2, "h1", "RUNNING");
    const pendingOld = await viewWithTask(store, 2, "h0", "PENDING");
    // The push: MR 2 moves to h2; MR 3 stays on h1.
    await store.reserveMergeRequestReviewTask({
      trigger: "MR_UPDATED_REVIEW", project, mergeRequest: mergeRequest(2), agent: "codex", payload: {}, headSha: "h2",
    });
    const runningCurrent = await viewWithTask(store, 2, "h2", "RUNNING");
    const otherMr = await viewWithTask(store, 3, "h1", "RUNNING");
    const cancelRunner = vi.fn(async () => undefined);

    const preempted = await preemptStaleReviewViews(store, { projectId: 1, mergeRequestIid: 2 }, cancelRunner);

    expect(preempted).toEqual([runningOld.task.id]);
    expect(cancelRunner).toHaveBeenCalledTimes(1);
    expect(cancelRunner).toHaveBeenCalledWith(runningOld.task.id, "有新提交，已取消：视图基于 h1，MR 已更新到 h2。");
    expect(await store.getTask(runningOld.task.id)).toMatchObject({ status: "SUPERSEDED", runOwner: undefined });
    expect(await store.getReviewView(runningOld.view.id)).toMatchObject({ status: "SUPERSEDED", statusReason: "有新提交，已取消：视图基于 h1，MR 已更新到 h2。" });
    // A view still waiting stands down the usual way.
    expect((await store.getTask(pendingOld.task.id))?.status).toBe("SUPERSEDED");
    expect((await store.getReviewView(pendingOld.view.id))?.status).toBe("SUPERSEDED");
    // The current head's view and the other MR's view keep running.
    expect((await store.getTask(runningCurrent.task.id))?.status).toBe("RUNNING");
    expect((await store.getReviewView(runningCurrent.view.id))?.status).toBe("GENERATING");
    expect((await store.getTask(otherMr.task.id))?.status).toBe("RUNNING");
    expect((await store.getReviewView(otherMr.view.id))?.status).toBe("GENERATING");
  });
});

describe("workspace busy config", () => {
  it("reads the three variables and keeps the cap at or above the first delay", () => {
    const base = {};
    expect(loadConfig(base).workspaceBusy).toEqual(DEFAULT_WORKSPACE_BUSY_CONFIG);
    expect(loadConfig({
      ...base,
      WORKSPACE_BUSY_RETRY_INITIAL_SECONDS: "5",
      WORKSPACE_BUSY_RETRY_MAX_SECONDS: "3",
      WORKSPACE_BUSY_MAX_WAIT_MINUTES: "0",
    }).workspaceBusy).toEqual({ retryInitialMs: 5_000, retryMaxMs: 5_000, maxWaitMs: 0 });
  });
});
