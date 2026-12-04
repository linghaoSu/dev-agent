/**
 * Per-merge-request serialization for lifecycle-row writers.
 *
 * `InMemoryStore` has always held a per-MR mutex around every writer that
 * touches a `MergeRequestLifecycle` row (see `withMergeRequestLock` in
 * store.ts). `PrismaTaskStore` held none, relying solely on Postgres SSI plus a
 * bounded retry.
 *
 * That gap is observable in production. GitLab emits both `action:"close"` and
 * `action:"update"` for a single MR close (both match
 * `shouldCloseMergeRequestLifecycle`, which accepts a bare `state === "closed"`),
 * ~100-500ms apart. Both deliveries open a `Serializable` transaction on the
 * same `(projectId, mergeRequestIid)` key. When the MR never had a task queued
 * there is no lifecycle row yet, so both take the `upsert` *create* branch and
 * collide on `@@unique([projectId, mergeRequestIid])` — and because the retry
 * loop had no backoff, all attempts landed inside the same contention window and
 * both siblings failed with P2034.
 *
 * Two writers in one process contending for one row is not a database problem.
 * Serializing them here removes the conflict class outright rather than reacting
 * after the transaction has already aborted. `withSerializableRetry` is retained
 * for genuine cross-row and cross-process conflicts.
 *
 * The lock is deliberately NOT reentrant: the only self-calls are each public
 * wrapper into its own `*Unlocked` body, so it can never be taken twice on one
 * stack.
 */
export class MergeRequestLockSet {
  private readonly locks = new KeyedLockSet();

  async run<T>(projectId: number, mergeRequestIid: number, operation: () => Promise<T>): Promise<T> {
    return this.locks.run(`${projectId}:${mergeRequestIid}`, operation);
  }
}

/**
 * FIFO mutex per string key, in this process only. Same non-reentrancy rule as
 * above: a holder must never take the same key again on its own stack.
 */
export class KeyedLockSet {
  private readonly locks = new Map<string, Promise<void>>();

  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.catch(() => undefined).then(() => current);
    this.locks.set(key, chained);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(key) === chained) {
        this.locks.delete(key);
      }
    }
  }
}
