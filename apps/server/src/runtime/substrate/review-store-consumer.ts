import { setTimeout as delay } from "node:timers/promises";
import type { Task } from "@ci-agent/shared";
import { hoverPreparedCacheKey, type SubstrateHoverPreparedCache } from "./hover-prepared-cache.ts";
import { reviewStoreWaitMs } from "./review-store-budget.ts";
import type { ReviewStoreRecipe } from "./review-store-runtime.ts";
import type { SubstrateActorResources } from "./review-template.ts";
import type { SubstrateViewPrewarmReceipts } from "./view-prewarm-receipt.ts";

export interface ReviewStoreClaim {
  runOwner: string;
  baseSha: string;
  startSha: string;
}

export type RetryReviewStore = (task: Task, refs: ReviewStoreClaim, predecessor: string, signal: AbortSignal) => Promise<void>;

export interface ReviewStoreConsumer {
  retry?: RetryReviewStore;
  receipts: Pick<SubstrateViewPrewarmReceipts, "reviewStoreDigest" | "reviewStorePending">
    & Partial<Pick<SubstrateViewPrewarmReceipts, "reviewStoreRetryAfter">>;
  cache: Pick<SubstrateHoverPreparedCache, "get">;
  recipe(task: Task, testOrigins?: string[], resources?: SubstrateActorResources): ReviewStoreRecipe | undefined;
}

export async function waitForReviewStore({ receipts, cache, retry }: ReviewStoreConsumer, recipe: ReviewStoreRecipe,
  task: Task, { runOwner, baseSha, startSha }: ReviewStoreClaim, templateUid: string, signal: AbortSignal,
  wait = (ms: number) => delay(ms, undefined, { signal })) {
  if (!task.headSha || ![baseSha, startSha, task.headSha].every(value => /^[a-f0-9]{40}$/.test(value))) return;
  const refs = { headSha: task.headSha, baseSha, startSha };
  const claim = { taskId: task.id, runOwner };
  const started = performance.now();
  const deadline = AbortSignal.timeout(reviewStoreWaitMs);
  const stop = AbortSignal.any([signal, deadline]);
  signal.throwIfAborted();
  const expired = () => performance.now() - started >= reviewStoreWaitMs || deadline.aborted;
  // A slow ledger read must not extend the review's wait past the deadline.
  let end!: () => void;
  const stopped = new Promise<undefined>(resolve => { end = () => resolve(undefined); });
  stop.addEventListener("abort", end, { once: true });
  try {
    // Read the predecessor before checking the Tag. If the producer finishes
    // during these reads we can consume its Tag but never schedule over it.
    const candidate = async () => retry && await Promise.race([receipts.reviewStoreRetryAfter?.(claim, task), stopped]);
    let predecessor = await candidate();
    let retryAt: number | undefined;
    let finalRead = false;
    for (;;) {
      signal.throwIfAborted();
      if (expired()) return;
      const dependencyDigest = await Promise.race([receipts.reviewStoreDigest(claim, refs, templateUid), stopped]);
      signal.throwIfAborted();
      if (expired()) return;
      if (dependencyDigest) {
        const { imageDigest, preparerDigest, networkDigest } = recipe;
        const key = hoverPreparedCacheKey({ projectId: task.project.id, projectPath: task.project.pathWithNamespace,
          language: "vue", ...refs, dependencyDigest, imageDigest, preparerDigest, networkDigest });
        const source = await Promise.race([cache.get(key, templateUid), stopped]);
        signal.throwIfAborted();
        if (expired()) return;
        if (source) return source;
      }
      if (retry && predecessor) {
        retryAt = performance.now();
        await Promise.race([retry(task, { runOwner, baseSha, startSha }, predecessor, stop), stopped]);
        predecessor = undefined;
        signal.throwIfAborted();
        if (expired()) return;
      }
      if (finalRead) return;
      // Never wait for an unclaimed sibling on a saturated queue.
      const elapsed = performance.now() - (retryAt ?? started);
      if (elapsed >= 3000) {
        const pending = await Promise.race([receipts.reviewStorePending(claim, refs), stopped]);
        if (!pending || (pending === "starting" && elapsed >= 20_000)) {
          // The original hook may have finished while the visual decision
          // was still pending. Recheck once before the final Tag lookup.
          if (!pending && retryAt === undefined && elapsed < 20_000) predecessor = await candidate();
          finalRead = !predecessor;
          continue;
        }
      }
      const remaining = reviewStoreWaitMs - (performance.now() - started);
      if (remaining <= 0) return;
      await Promise.race([wait(Math.min(remaining, elapsed < 3000 ? 500 : 2000)), stopped]);
    }
  } finally {
    stop.removeEventListener("abort", end);
  }
}
