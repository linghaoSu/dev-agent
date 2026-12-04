import { describe, expect, it } from "vitest";

import { transactionRetryDelayMs } from "../apps/server/src/transaction-retry.ts";

// Moved from tests/prisma-store.test.ts when the fake Prisma client was removed (consolidation plan 1.4, F5).
describe("transactionRetryDelayMs", () => {
  // The retry loop had no backoff, so all three attempts landed inside the same
  // contention window: every P2034 escape in the live log completed in
  // 0.09-0.24s, i.e. three immediate round-trips. Jitter is load-bearing —
  // two writers that collided are in lockstep, so a fixed delay re-collides.
  it("spreads serializable retries with jittered backoff", () => {
    expect(transactionRetryDelayMs(1, undefined, () => 0)).toBe(0);
    expect(transactionRetryDelayMs(1, undefined, () => 0.999)).toBeGreaterThan(0);
    // Ceiling grows exponentially with the attempt number.
    expect(transactionRetryDelayMs(2, undefined, () => 0.999))
      .toBeGreaterThan(transactionRetryDelayMs(1, undefined, () => 0.999));
    // Same attempt, different random draws must not agree, or lockstep writers
    // simply retry into each other again.
    const draws = new Set([0.1, 0.4, 0.9].map((value) => transactionRetryDelayMs(3, undefined, () => value)));
    expect(draws.size).toBe(3);
  });
});
