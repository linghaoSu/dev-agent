/**
 * One retry policy for every Serializable transaction the server opens.
 *
 * Postgres SSI aborts a transaction whenever its read set and a concurrent
 * writer's insert land on the same btree leaf page, not only the same row. The
 * reservation of a previous review read the `(projectId, mergeRequestIid, …)`
 * index pages that !163–!165's reservations were inserting into, so four
 * unrelated merge requests of one project collided (2026-11-06, P2034 on
 * `prisma.task.create()`). Such an abort is a "try again", never a verdict:
 * the only wrong answer is to give up while the conflicting writer is still in
 * flight.
 *
 * The old loop gave up after three attempts with a 0–25 ms then 0–50 ms
 * backoff — shorter than one reservation transaction (~100 ms in the live
 * log), so every retry restarted inside the same contention window. The
 * defaults below keep retrying for up to ~1.5 s of sleep, long enough for the
 * conflicting writers to commit and leave.
 */

export interface TransactionRetryPolicy {
  /** Total attempts, the first one included. */
  maxAttempts: number;
  /** Ceiling of the first backoff; it doubles per attempt up to `maxDelayMs`. */
  baseDelayMs: number;
  maxDelayMs: number;
}

/** Worst-case sleep: 50 + 100 + 200 + 400 + 800 = 1.55 s across six attempts. */
export const DEFAULT_TRANSACTION_RETRY_POLICY: TransactionRetryPolicy = {
  maxAttempts: 6,
  baseDelayMs: 50,
  maxDelayMs: 1_000,
};

/**
 * Prisma reports an SSI abort or a deadlock as P2034. A raw query
 * (`$queryRaw`) surfaces the Postgres SQLSTATE instead, wrapped in P2010
 * (`meta.code`), and a driver error can carry it bare: 40001 is
 * `serialization_failure`, 40P01 `deadlock_detected`.
 */
export function isTransactionConflictError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (code === "P2034" || code === "40001" || code === "40P01") {
    return true;
  }
  const meta = (error as { meta?: unknown }).meta;
  const metaCode = typeof meta === "object" && meta !== null ? (meta as { code?: unknown }).code : undefined;
  return metaCode === "40001" || metaCode === "40P01";
}

/**
 * Full jitter: uniform in [0, ceiling). Two writers that collided are by
 * definition in lockstep, so a fixed backoff would simply re-collide.
 */
export function transactionRetryDelayMs(
  attempt: number,
  policy: Pick<TransactionRetryPolicy, "baseDelayMs" | "maxDelayMs"> = DEFAULT_TRANSACTION_RETRY_POLICY,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(random() * ceiling);
}

export interface TransactionRetryOptions {
  policy?: TransactionRetryPolicy;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Called before each backoff, with the attempt that just failed. */
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

export async function withTransactionRetry<T>(
  operation: () => Promise<T>,
  options: TransactionRetryOptions = {},
): Promise<T> {
  const policy = options.policy ?? DEFAULT_TRANSACTION_RETRY_POLICY;
  const maxAttempts = Math.max(1, Math.floor(policy.maxAttempts));
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxAttempts || !isTransactionConflictError(error)) {
        throw error;
      }
      const delayMs = transactionRetryDelayMs(attempt, policy, options.random);
      options.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }
}

async function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return;
  }
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
