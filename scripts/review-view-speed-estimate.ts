/**
 * Offline estimate of §17 (docs/design/review-view-design.md §17.4): when a
 * batched review view becomes readable, organizing its groups one after
 * another and publishing only at the end, versus publishing every group as it
 * finishes and organizing up to N groups at a time.
 *
 * Usage:
 *
 *   npx tsx scripts/review-view-speed-estimate.ts [--debounce 180] [--plan 92] [--slower 0.2]
 *
 * The default case is sample-site !74 (view ca539893…, task e762010a…):
 * 102 files, 311 hunks, ten planned groups with the hunk counts below, a
 * 92 s planning round, and group rounds of 54–134 s measured before the
 * lifecycle closed. Each group is assumed to take 2–3 minutes, scaled
 * linearly by its hunk count (the smallest 120 s, the largest 180 s).
 * `--slower` adds a share to every parallel group round (0.2 = 20 % slower):
 * parallel rounds share the model's rate limits and the host, and a round
 * that has to start cold reads its code without the review's context. The
 * real figure comes from production.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

/** !74's planned groups, in plan order, as hunk counts (task e762010a, log「Review view plan: 10 groups」). */
export const MR74_GROUP_HUNKS = [10, 5, 5, 16, 47, 49, 22, 1, 40, 41] as const;

export interface SpeedEstimateInput {
  /** Seconds from the review's writeback until the view task runs (§16.2). */
  debounceSeconds: number;
  /** Seconds of the planning round. */
  planSeconds: number;
  /** Seconds of each group round, in plan order. */
  groupSeconds: readonly number[];
  /** Group rounds at once; 1 is sequential. */
  concurrency: number;
}

export interface SpeedEstimate {
  concurrency: number;
  /** Seconds after the review's writeback until the first organized group can be read. */
  firstGroupVisible: number;
  /** Seconds after the review's writeback until the view is READY. */
  complete: number;
  /** Per group, in plan order: seconds after the writeback when it is published. */
  groupDone: number[];
}

/**
 * The §17.2 lane model: `concurrency` lanes take groups in plan order, each
 * as soon as it is free. Writes, normalization and evidence checks are left
 * out (seconds next to minutes of agent time).
 */
export function estimateBatchedTimeline(input: SpeedEstimateInput): SpeedEstimate {
  const start = input.debounceSeconds + input.planSeconds;
  const lanes = Array.from({ length: Math.max(1, Math.min(input.concurrency, input.groupSeconds.length)) }, () => start);
  const groupDone = input.groupSeconds.map((seconds) => {
    const lane = lanes.indexOf(Math.min(...lanes));
    lanes[lane] = lanes[lane]! + seconds;
    return lanes[lane]!;
  });
  return {
    concurrency: input.concurrency,
    firstGroupVisible: groupDone.length > 0 ? Math.min(...groupDone) : start,
    complete: groupDone.length > 0 ? Math.max(...groupDone) : start,
    groupDone,
  };
}

/** Before §17: nothing is readable until the last group, so the first group is visible when everything is. */
export function sequentialAllAtOnce(input: Omit<SpeedEstimateInput, "concurrency">): SpeedEstimate {
  const timeline = estimateBatchedTimeline({ ...input, concurrency: 1 });
  return { ...timeline, firstGroupVisible: timeline.complete };
}

/** 2–3 minutes per group, linear in the hunk count. */
export function groupSecondsByHunks(hunks: readonly number[], minSeconds = 120, maxSeconds = 180): number[] {
  const low = Math.min(...hunks);
  const high = Math.max(...hunks);
  return hunks.map((count) => (high === low ? (minSeconds + maxSeconds) / 2 : minSeconds + ((count - low) / (high - low)) * (maxSeconds - minSeconds)));
}

function minutes(seconds: number): string {
  return `${(seconds / 60).toFixed(1)} 分钟`;
}

export function formatEstimate(options: { debounceSeconds: number; planSeconds: number; slower: number }): string {
  const base = groupSecondsByHunks(MR74_GROUP_HUNKS);
  const slower = base.map((seconds) => seconds * (1 + options.slower));
  const slowerLabel = `单组慢 ${Math.round(options.slower * 100)}%`;
  const common = { debounceSeconds: options.debounceSeconds, planSeconds: options.planSeconds };
  const rows = [
    ["现状：串行、全部完成后发布", sequentialAllAtOnce({ ...common, groupSeconds: base })],
    ["只逐组发布（串行）", estimateBatchedTimeline({ ...common, groupSeconds: base, concurrency: 1 })],
    ["逐组发布 + 并发 3（单组耗时不变）", estimateBatchedTimeline({ ...common, groupSeconds: base, concurrency: 3 })],
    [`逐组发布 + 并发 3（${slowerLabel}）`, estimateBatchedTimeline({ ...common, groupSeconds: slower, concurrency: 3 })],
    [`逐组发布 + 并发 5（${slowerLabel}）`, estimateBatchedTimeline({ ...common, groupSeconds: slower, concurrency: 5 })],
  ] as const;
  return [
    `!74：${MR74_GROUP_HUNKS.length} 组，hunk ${MR74_GROUP_HUNKS.join("/")}；防抖 ${options.debounceSeconds} 秒，规划轮 ${options.planSeconds} 秒，每组 2–3 分钟（按 hunk 数线性）。时间从 review 写回算起。`,
    "",
    "| 方案 | 首组可看 | 全部完成 |",
    "| --- | --- | --- |",
    ...rows.map(([label, estimate]) => `| ${label} | ${minutes(estimate.firstGroupVisible)} | ${minutes(estimate.complete)} |`),
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name: string, fallback: number): number => {
    const index = process.argv.indexOf(`--${name}`);
    const value = index >= 0 ? Number(process.argv[index + 1]) : Number.NaN;
    return Number.isFinite(value) ? value : fallback;
  };
  console.log(formatEstimate({ debounceSeconds: arg("debounce", 180), planSeconds: arg("plan", 92), slower: arg("slower", 0.2) }));
}
