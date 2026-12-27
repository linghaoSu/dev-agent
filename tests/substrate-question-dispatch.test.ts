import { describe, expect, it, vi } from "vitest";

import { createSubstrateQuestionDispatch } from "../apps/server/src/modules/review-view/substrate-question-dispatch.ts";
import type { ExecuteSubstratePrivateQuestion } from "../apps/server/src/ports/review-view-question.ts";

function fixture() {
  const claims = {
    live: vi.fn(async () => true),
    claim: vi.fn(async (): Promise<boolean | "deferred"> => true), rejectStale: vi.fn(async () => false), fail: vi.fn(async () => true),
    settle: vi.fn(async (): Promise<"COMPLETED" | "FAILED" | undefined> => undefined),
    expire: vi.fn(async (): Promise<"COMPLETED" | "FAILED" | undefined> => undefined),
  };
  const execute = vi.fn<ExecuteSubstratePrivateQuestion>();
  const stop = vi.fn(async () => {});
  const task = { taskId: "private", runOwner: "owner", targetSha: "a".repeat(40),
    claimUntil: new Date(Date.now() + 1800_000), watchClaim: () => stop };
  const dispatch = createSubstrateQuestionDispatch(claims, execute);
  return { claims, execute, stop, task, dispatch };
}

describe("native private question dispatch", () => {
  it("returns before opening an Actor or retiring a valid question when the project is full", async () => {
    const { claims, execute, dispatch, task } = fixture();
    const projectCapacity = { limit: 1, attempts: 1, retryAt: new Date().toISOString(), excludedTriggers: [] };
    claims.claim.mockResolvedValueOnce("deferred");
    expect(await dispatch({ ...task, projectCapacity })).toBe("deferred");
    expect(claims.claim).toHaveBeenCalledWith(task.taskId, task.runOwner, expect.any(Date), expect.any(String), projectCapacity);
    expect(claims.rejectStale).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("starts only after winning the claim and commits a signed result despite a lost acknowledgement", async () => {
    const { claims, execute, stop, task, dispatch } = fixture();
    claims.settle.mockResolvedValueOnce(undefined).mockResolvedValueOnce("COMPLETED");
    execute.mockImplementation(async input => {
      expect(await input.settle()).toBe(false);
      throw new Error("synthetic disconnect");
    });
    expect(await dispatch(task)).toBe("completed");
    expect(execute).toHaveBeenCalledOnce();
    const { runId, targetSha, taskId } = execute.mock.calls[0]![0];
    expect(targetSha).toBe(task.targetSha);
    expect(claims.claim).toHaveBeenCalledWith(taskId, task.runOwner, expect.any(Date), runId, undefined);
    expect(stop).toHaveBeenCalledOnce();
    expect(claims.fail).not.toHaveBeenCalled();
  });

  it("does not fail a concurrent winner, spawn with a cancelled signal or replay a consumed request", async () => {
    const { claims, execute, dispatch, task } = fixture();
    expect(await dispatch({ ...task, signal: AbortSignal.abort() })).toBeUndefined();
    expect(claims.claim).not.toHaveBeenCalled();
    claims.claim.mockResolvedValueOnce(false);
    expect(await dispatch(task)).toBeUndefined();
    claims.expire.mockResolvedValueOnce("COMPLETED");
    expect(await dispatch({ ...task, expiredRunOwner: "prior" })).toBe("completed");
    expect(claims.expire).toHaveBeenCalledWith(task.taskId, "prior");
    expect(claims.claim).toHaveBeenCalledOnce();
    expect(claims.fail).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("reserves cold startup and cleanup without extending a shorter worker lease", async () => {
    vi.useFakeTimers();
    try {
      for (const limit of [60_000, 300_000]) {
        const { claims, dispatch, task } = fixture();
        const now = Date.now();
        await dispatch({ ...task, claimUntil: new Date(now + limit) });
        expect(claims.claim).toHaveBeenCalledWith(task.taskId, task.runOwner, new Date(now + Math.min(limit, 220_000)), expect.any(String), undefined);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not trust an unsigned launcher exit", async () => {
    const { claims, dispatch, task } = fixture();
    expect(await dispatch(task)).toBe("failed");
    expect(claims.fail).toHaveBeenCalledWith(task.taskId, task.runOwner);
  });
});
