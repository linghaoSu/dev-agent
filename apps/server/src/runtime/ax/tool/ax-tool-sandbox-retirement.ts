import type { AxClient, AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";

import type { AxToolSandboxGeneration, AxToolSandboxStore } from "./ax-tool-sandbox-store.ts";

type Store = Pick<AxToolSandboxStore, "retirementCandidates" | "claimRetirement" | "confirmRetirement">;
type Client = Pick<AxClient, "getTask" | "deleteTask">;
type Result = "retired" | "pending" | "skipped";

/**
 * Each arm is bounded separately. One pool of retries must not starve fresh
 * retirements, even if slow AX replies consume the retry arm's entire budget.
 */
export async function sweepAxToolSandboxRetirement(
  store: Store,
  client: Client,
  input: {
    atespace: string;
    before: Date;
    limits: { fresh: number; retry: number };
    retryDelayMs: number;
    onError?(ref: AxTaskRef, error: unknown): void;
    signal?: AbortSignal;
  },
): Promise<{ retired: number; pending: number; skipped: number }> {
  input.signal?.throwIfAborted();
  const { fresh, retry } = await store.retirementCandidates(input.atespace, input.before, input.limits);
  const results = { retired: 0, pending: 0, skipped: 0 };
  const getTask = (ref: AxTaskRef) => {
    input.signal?.throwIfAborted();
    return input.signal ? client.getTask(ref, input.signal) : client.getTask(ref);
  };

  async function runBatch(batch: AxToolSandboxGeneration[]) {
    for (const candidate of batch) {
      input.signal?.throwIfAborted();
      const result = await retire(candidate);
      results[result]++;
    }
  }

  async function retire(candidate: AxToolSandboxGeneration): Promise<Result> {
    const ref = { atespace: candidate.atespace, name: candidate.name };
    try {
      if (!await store.claimRetirement(candidate, input.before, input.retryDelayMs)) return "skipped";
      const task = await getTask(ref);
      if (task) {
        if (task.metadata.name !== ref.name || task.metadata.atespace !== ref.atespace) {
          throw new Error("AX tool retirement lookup returned a different sandbox");
        }
        input.signal?.throwIfAborted();
        // The store will never grant another use of this ref. A late delete
        // therefore targets the retired generation even across replica races.
        if (input.signal) await client.deleteTask(ref, input.signal);
        else await client.deleteTask(ref);
      }
      return await store.confirmRetirement(candidate, { getTask }) ? "retired" : "pending";
    } catch (error) {
      input.signal?.throwIfAborted();
      input.onError?.(ref, error);
      return "pending";
    }
  }

  // Join both arms on cancellation or failure as well, so no probe keeps
  // running in the background after this sweep has returned its outcome.
  const outcomes = await Promise.allSettled([runBatch(fresh), runBatch(retry)]);
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  return results;
}
