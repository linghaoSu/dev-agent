import { randomUUID } from "node:crypto";

import type { DispatchPrivateQuestion, ExecuteSubstratePrivateQuestion } from "../../ports/review-view-question.ts";
import { privateQuestionDeadline } from "./question-deadline.ts";
import type { postgresSubstrateQuestions } from "./substrate-question-postgres.ts";

type Claims = Pick<ReturnType<typeof postgresSubstrateQuestions>, "claim" | "live" | "expire" | "settle" | "rejectStale" | "fail">;

export function createSubstrateQuestionDispatch(store: Claims, execute: ExecuteSubstratePrivateQuestion): DispatchPrivateQuestion {
  return async ({ taskId, runOwner, expiredRunOwner, claimUntil, signal, targetSha, watchClaim, projectCapacity }) => {
    // Even on recovery, never request a second inference for a possibly consumed question.
    if (expiredRunOwner) {
      const status = await store.expire(taskId, expiredRunOwner);
      return status === "COMPLETED" ? "completed" : status === "FAILED" ? "failed" : undefined;
    }
    if (signal?.aborted || !targetSha) return;
    const { until, bounded } = privateQuestionDeadline(claimUntil, signal);
    const runId = randomUUID();
    const claim = await store.claim(taskId, runOwner, until, runId, projectCapacity);
    if (claim === "deferred") return claim;
    if (!claim) {
      return await store.rejectStale(taskId) ? "failed" : undefined;
    }
    let stop: ReturnType<NonNullable<typeof watchClaim>> | undefined;
    let status: "COMPLETED" | "FAILED" | undefined;
    const assertLive = async () => {
      bounded.throwIfAborted();
      if (!await store.live(taskId, runOwner, runId, targetSha)) throw new Error("Private question claim no longer active");
      bounded.throwIfAborted();
    };
    const settle = async () => {
      status ??= await store.settle(taskId, runOwner);
      return Boolean(status);
    };
    try {
      stop = watchClaim?.();
      await assertLive();
      await execute({ taskId, runId, targetSha, signal: bounded, assertLive, settle });
    } catch {
      // A lost transport acknowledgement cannot invalidate a signed result.
    } finally {
      await stop?.();
    }
    if (await settle()) return status === "COMPLETED" ? "completed" : "failed";
    return await store.fail(taskId, runOwner) ? "failed" : "retained";
  };
}
