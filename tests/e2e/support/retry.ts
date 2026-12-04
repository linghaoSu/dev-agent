// Small retry helper for asserting on GitLab's eventually-consistent state
// (e.g. a note/discussion appearing right after a webhook-triggered write).

export interface AssertEventuallyOptions {
  /**
   * Wall-clock budget. PREFER THIS over `attempts` — use
   * support/budgets.ts's pollBudget(mode, kind) rather than a literal.
   *
   * WHY (a prior CI run): `attempts x delayMs` budgets only the *sleeps*, but
   * every attempt also pays for a live GitLab round-trip whose cost is
   * exactly what degrades under a loaded shared runner. With attempts=6 /
   * delayMs=2000 the real window slid from ~10.6s to ~14.8s purely as a
   * function of round-trip cost, always at 6 observations — the budget
   * silently varied with the load it existed to absorb. A deadline converts
   * that slack into more observations instead, and means what it says.
   */
  timeoutMs?: number;
  /** Legacy attempt count. Ignored when `timeoutMs` is set. */
  attempts?: number;
  /** Delay between observations. `intervalMs` is the preferred spelling. */
  delayMs?: number;
  intervalMs?: number;
  label?: string;
}

export async function assertEventually<T>(
  check: () => Promise<T>,
  options: AssertEventuallyOptions = {},
): Promise<T> {
  const intervalMs = options.intervalMs ?? options.delayMs ?? 2_000;
  const label = options.label ?? "assertEventually";
  if (options.timeoutMs !== undefined && options.attempts !== undefined) {
    throw new Error(
      `${label}: pass either timeoutMs or attempts, not both — attempts would be silently ignored.`,
    );
  }

  const startedAt = Date.now();
  // A deadline of Infinity is impossible; the attempts path uses its own loop.
  const deadline = options.timeoutMs !== undefined ? startedAt + options.timeoutMs : undefined;
  const maxAttempts = deadline === undefined ? (options.attempts ?? 5) : Number.POSITIVE_INFINITY;

  let lastError: unknown;
  let observations = 0;
  for (;;) {
    observations += 1;
    try {
      const result = await check();
      if (observations > 1) {
        // Make budget creep visible in CI logs *before* it turns red.
        console.log(`${label}: held after ${Date.now() - startedAt}ms (${observations} observations)`);
      }
      return result;
    } catch (error) {
      lastError = error;
    }
    // Re-check the clock *after* check() returned: a round-trip that overran
    // must not be able to buy itself another sleep plus another observation.
    if (deadline !== undefined) {
      if (Date.now() + intervalMs >= deadline) break;
    } else if (observations >= maxAttempts) {
      break;
    }
    await sleep(intervalMs);
  }

  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  const budget = deadline === undefined
    ? `${observations} attempts`
    : `${observations} observations / ${Date.now() - startedAt}ms of ${options.timeoutMs}ms`;
  throw new Error(`${label}: condition did not hold after ${budget}: ${reason}`);
}

/**
 * Assert a *negative*: something must still be absent after giving it a real
 * chance to happen wrongly.
 *
 * Do not use assertEventually for this. A condition that is already true at
 * t=0 (e.g. "no new task exists") makes assertEventually return on its first
 * observation, so its nominal window is never actually spent and the
 * assertion is vacuous. This sleeps first, then checks exactly once.
 */
export async function assertAfterSettle<T>(
  dwellMs: number,
  because: string,
  check: () => Promise<T>,
): Promise<T> {
  if (!because.trim()) {
    throw new Error("assertAfterSettle requires a `because` explaining what the dwell is waiting out.");
  }
  await sleep(dwellMs);
  return check();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
