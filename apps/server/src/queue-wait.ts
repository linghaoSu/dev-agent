import { PROFILE_SYSTEM_TRIGGERS, type QueueWaitAdvice, type Task } from "@ci-agent/shared";
import type { TaskQueueStore } from "./store.ts";

const MINUTE = 60_000;
const HISTORY_MS = 30 * 86_400_000;
const MIN_TRAINING = 20;
const VALIDATION = 10;

/** Only estimate the first claim. A worker reservation or a resumed run has a different clock. */
export async function estimateQueueWait(
  store: Pick<TaskQueueStore, "listProjectQueueHistory">,
  task: Task,
  now = Date.now(),
): Promise<QueueWaitAdvice["estimate"]> {
  if (task.status !== "PENDING" || task.waitingReason !== "project_capacity" || task.startedAt ||
    task.privateReviewQuestion || PROFILE_SYSTEM_TRIGGERS.some(trigger => trigger === task.trigger)) return;
  const created = Date.parse(task.createdAt);
  const nextCheck = Date.parse(task.processAfter ?? "");
  const elapsed = now - created;
  if (!(elapsed >= 0) || !Number.isFinite(nextCheck)) return;
  const rows = await store.listProjectQueueHistory({
    projectId: task.project.id, trigger: task.trigger, agent: task.agent,
    since: new Date(created - HISTORY_MS).toISOString(), before: task.createdAt, limit: 120,
  });
  // Compare only waits that were still pending at this age and could have
  // lasted until the next scheduler check. A check itself is not a start time.
  const remaining = rows.map(row => {
    const queued = Date.parse(row.createdAt), started = Date.parse(row.startedAt);
    return { queued, started, ms: started - queued - elapsed };
  }).filter(row => row.ms > 0 && row.ms >= nextCheck - now);

  // Rows are newest first. The estimate must have been knowable before the
  // first held-out task arrived, even when a long queue straddled that split.
  const heldOut = remaining.slice(0, VALIDATION);
  if (heldOut.length < VALIDATION) return;
  const cutoff = heldOut[VALIDATION - 1]!.queued;
  const fit = remaining.slice(VALIDATION).filter(row => row.started < cutoff).map(row => row.ms).sort((a, b) => a - b);
  if (fit.length < MIN_TRAINING) return;
  const percentile = (p: number) => fit[Math.ceil(p * fit.length) - 1]! / MINUTE;
  const lowMinutes = Math.floor(percentile(0.1));
  const highMinutes = Math.max(lowMinutes + 1, Math.ceil(percentile(0.9)));
  const validation = { earlier: 0, within: 0, later: 0 };
  for (const sample of heldOut) {
    if (sample.ms < lowMinutes * MINUTE) validation.earlier++;
    else if (sample.ms > highMinutes * MINUTE) validation.later++;
    else validation.within++;
  }
  // Suppress a stale range when it misses at least half the newer observations.
  if (validation.within <= VALIDATION / 2) return;
  return { lowMinutes, highMinutes, samples: fit.length, validation };
}
