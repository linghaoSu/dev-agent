import { randomUUID } from "node:crypto";

import type { DispatchPrivateQuestion, ExecuteSubstratePrivateQuestion } from "../../ports/review-view-question.ts";
import type { postgresSubstrateQuestions } from "./substrate-question-postgres.ts";

type Claims = Pick<ReturnType<typeof postgresSubstrateQuestions>, "claim" | "live" | "expire" | "settle" | "rejectStale" | "fail">;

export function createSubstrateQuestionDispatch(store: Claims, execute: ExecuteSubstratePrivateQuestion): DispatchPrivateQuestion {
  return async ({ taskId, runOwner, expiredRunOwner, claimUntil, signal, targetSha, watchClaim }) => {
    // Even on recovery, never request a second inference for a possibly consumed question.
    if (expiredRunOwner) {
      const status = await store.expire(taskId, expiredRunOwner);
      return status === "COMPLETED" ? "completed" : status === "FAILED" ? "failed" : undefined;
    }
    if (signal?.aborted || !targetSha) return;
    // A cold pull can take nearly a minute. Reserve 80s for startup,
    // 120s for the launcher and 20s for cleanup (12s RPC) and settlement.
    const until = Math.min(Date.now() + 220_000, claimUntil.getTime());
    const runId = randomUUID();
    if (!await store.claim(taskId, runOwner, new Date(until), runId)) {
      return await store.rejectStale(taskId) ? "failed" : undefined;
    }
    const timeout = AbortSignal.timeout(Math.max(1, until - Date.now() - 20_000));
    const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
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
