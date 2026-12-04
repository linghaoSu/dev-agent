import type { ReviewViewEstimate } from "@ci-agent/shared";

import type { ReviewViewStore, TaskQueueStore } from "../../store.ts";

/**
 * review-view-design §20.6.1: how long a view of this size takes to generate,
 * from this deployment's recent views. History only — no tokens are spent.
 */

const WINDOW_MS = 30 * 86_400_000;
const SAMPLE_LIMIT = 200;
const MIN_SAMPLES = 20;
const CACHE_MS = 10 * 60_000;
/** A tiny view still pays the agent's start-up; rates are taken per this many lines at least. */
const MIN_LINES = 50;

/** §20.6.1's fixed table when history is thin. */
export function defaultReviewViewEstimate(changedLines: number): ReviewViewEstimate {
  const [lowSeconds, highSeconds] = changedLines <= 300 ? [60, 180] : changedLines <= 1_500 ? [180, 480] : [480, 1_200];
  return { lowSeconds, highSeconds, basis: "default", samples: 0 };
}

/** Seconds per changed line at the 25th and 75th percentile; exported for tests. */
export function rateQuartiles(samples: ReadonlyArray<{ seconds: number; changedLines: number }>): { low: number; high: number } {
  const rates = samples
    .filter((sample) => sample.seconds > 0)
    .map((sample) => sample.seconds / Math.max(sample.changedLines, MIN_LINES))
    .sort((left, right) => left - right);
  const at = (quantile: number) => rates[Math.min(rates.length - 1, Math.floor(quantile * (rates.length - 1)))] ?? 0;
  return { low: at(0.25), high: at(0.75) };
}

export function estimateFromSamples(
  samples: ReadonlyArray<{ seconds: number; changedLines: number }>,
  changedLines: number,
): ReviewViewEstimate {
  if (samples.length < MIN_SAMPLES) return defaultReviewViewEstimate(changedLines);
  const { low, high } = rateQuartiles(samples);
  const lines = Math.max(changedLines, MIN_LINES);
  const lowSeconds = Math.max(60, Math.round(low * lines));
  return { lowSeconds, highSeconds: Math.max(lowSeconds + 60, Math.round(high * lines)), basis: "history", samples: samples.length };
}

type EstimateStore = Pick<TaskQueueStore, "listTasksByIds"> & Pick<ReviewViewStore, "listReviewViewReadyTimings">;

const cache = new WeakMap<object, { at: number; samples: Array<{ seconds: number; changedLines: number }> }>();

/** The run time (task start → view READY) of recent views, cached per store for a few minutes: pages poll. */
export async function reviewViewDurationSamples(store: EstimateStore, now = new Date()): Promise<Array<{ seconds: number; changedLines: number }>> {
  const cached = cache.get(store);
  if (cached && now.getTime() - cached.at < CACHE_MS) return cached.samples;
  const timings = await store.listReviewViewReadyTimings({ since: new Date(now.getTime() - WINDOW_MS).toISOString(), limit: SAMPLE_LIMIT });
  const tasks = new Map((await store.listTasksByIds(timings.map((timing) => timing.viewTaskId))).map((task) => [task.id, task]));
  const samples: Array<{ seconds: number; changedLines: number }> = [];
  for (const timing of timings) {
    const startedAt = tasks.get(timing.viewTaskId)?.startedAt;
    if (!startedAt) continue;
    const seconds = (new Date(timing.readyAt).getTime() - new Date(startedAt).getTime()) / 1_000;
    if (seconds > 0) samples.push({ seconds, changedLines: timing.changedLines });
  }
  cache.set(store, { at: now.getTime(), samples });
  return samples;
}

export async function estimateReviewViewDuration(store: EstimateStore, changedLines: number, now = new Date()): Promise<ReviewViewEstimate> {
  return estimateFromSamples(await reviewViewDurationSamples(store, now), changedLines);
}
