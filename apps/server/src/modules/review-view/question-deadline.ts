/** Private questions reserve 80s for startup, 120s for execution, and 20s for cleanup and settlement. */
export function privateQuestionDeadline(claimUntil: Date, signal?: AbortSignal) {
  const until = Math.min(Date.now() + 220_000, claimUntil.getTime());
  const timeout = AbortSignal.timeout(Math.max(1, until - Date.now() - 20_000));
  return { until: new Date(until), bounded: signal ? AbortSignal.any([signal, timeout]) : timeout };
}
