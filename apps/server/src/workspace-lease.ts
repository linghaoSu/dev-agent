/**
 * Who holds a lease. Recorded so a task that finds the lease busy can say
 * what it is waiting on (status note, task log) and so a stale review view
 * holding it can be preempted (review-view-design §16.7).
 */
export interface LeaseHolder {
  taskId: string;
  trigger: string;
}

const held = new Map<string, LeaseHolder | undefined>();
const releaseWaiters = new Map<string, Set<() => void>>();

export function tryAcquireWorkspaceLease(workspacePath: string, holder?: LeaseHolder): (() => void) | undefined {
  if (held.has(workspacePath)) return undefined;
  held.set(workspacePath, holder);
  return releaseFor(workspacePath);
}

/** The task holding `key`, when the lease is held and its holder was recorded. */
export function leaseHolder(key: string): LeaseHolder | undefined {
  return held.get(key);
}

/**
 * Resolves true once `key` is free (at once when it already is), false when
 * `timeoutMs` passes first. Freeing is not acquiring: the caller still has to
 * win `tryAcquire*`, and another waiter may get there first.
 */
export function waitForLeaseRelease(key: string, timeoutMs: number): Promise<boolean> {
  if (!held.has(key)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const waiters = releaseWaiters.get(key) ?? new Set<() => void>();
    releaseWaiters.set(key, waiters);
    const onRelease = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiters.delete(onRelease);
      if (waiters.size === 0 && releaseWaiters.get(key) === waiters) releaseWaiters.delete(key);
      resolve(false);
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    waiters.add(onRelease);
  });
}

/**
 * Lease key serializing everything that may inspect or recreate an MR's
 * shared persistent container: worker task preparation/execution and
 * interactive sessions. Same registry as workspace leases, distinct prefix.
 */
export function mergeRequestLeaseKey(projectId: number | string, mergeRequestIid: number): string {
  return `mr-lease:${projectId}:${mergeRequestIid}`;
}

/**
 * A lease release handle. `quarantine()` marks the holder as no longer
 * running: its process is confirmed gone but its cleanup failed, so the lease
 * is deliberately never released (see SessionManager.cleanupRuntime). Only a
 * quarantined holder may be superseded by a newer generation.
 */
export type MergeRequestLeaseRelease = (() => void) & { quarantine: () => void };

interface MergeRequestLeaseRecord {
  generation: number | undefined;
  /**
   * False once the holder's runtime is confirmed gone (quarantine). An ACTIVE
   * holder still has processes running against the MR's source branch.
   */
  quarantined: boolean;
  release: () => void;
}

const mergeRequestLeases = new Map<string, MergeRequestLeaseRecord>();

/**
 * MR-identity lease with generation supersession (a previous review review).
 *
 * The lease protects the MR's shared persistent container and workspace, both
 * of which are generation-scoped (`...-g2` container name, `mr-45-g2`
 * workspace dir). Cross-generation exclusion therefore buys nothing — but a
 * generation-less lease could be held forever by a dead generation: an OAuth
 * session whose container removal failed is quarantined, and quarantine
 * deliberately keeps its leases until process restart. After the MR reopens
 * as generation 2, every new task retried the same key once a second forever.
 *
 * So a STRICTLY newer generation supersedes the current holder — but ONLY if
 * that holder is QUARANTINED (a previous review review). Supersession exists to
 * unblock leases stranded by quarantine, whose runtime is already confirmed
 * gone. An ACTIVE holder is a different story: `close()` only sends
 * asynchronous termination signals, so a fast close→reopen would otherwise
 * hand generation 2 the lease while generation 1's agent is still running and
 * pushing to the SAME MR source branch. An active holder must be waited out
 * and release normally.
 *
 * An unknown generation on either side neither supersedes nor is superseded:
 * legacy tasks resolve their generation only inside preparation, so treating
 * "unknown" as comparable could hand two tasks of the SAME generation the
 * lease at once. A superseded holder's release is idempotent and
 * identity-checked, so its late call can never drop the new holder's lease.
 */
export function tryAcquireMergeRequestLease(
  projectId: number | string,
  mergeRequestIid: number,
  generation?: number,
  holder?: LeaseHolder,
): MergeRequestLeaseRelease | undefined {
  const key = mergeRequestLeaseKey(projectId, mergeRequestIid);
  const current = mergeRequestLeases.get(key);
  if (current) {
    if (
      !current.quarantined ||
      generation === undefined ||
      current.generation === undefined ||
      generation <= current.generation
    ) {
      return undefined;
    }
    current.release();
  }
  const releaseHeld = tryAcquireWorkspaceLease(key, holder);
  if (!releaseHeld) return undefined;
  let released = false;
  const record: MergeRequestLeaseRecord = {
    generation,
    quarantined: false,
    release: () => {
      if (released) return;
      released = true;
      releaseHeld();
      if (mergeRequestLeases.get(key) === record) mergeRequestLeases.delete(key);
    },
  };
  mergeRequestLeases.set(key, record);
  const release = (() => record.release()) as MergeRequestLeaseRelease;
  release.quarantine = () => {
    if (mergeRequestLeases.get(key) === record) record.quarantined = true;
  };
  return release;
}

function releaseFor(workspacePath: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.delete(workspacePath);
    const waiters = releaseWaiters.get(workspacePath);
    releaseWaiters.delete(workspacePath);
    for (const wake of waiters ?? []) wake();
  };
}

/** Test-only: clear every held lease so module-level state cannot leak between tests. */
export function resetWorkspaceLeasesForTests(): void {
  held.clear();
  releaseWaiters.clear();
  mergeRequestLeases.clear();
}
