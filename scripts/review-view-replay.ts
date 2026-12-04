/**
 * Offline replay of the review view's §16 debounce and incremental recompute
 * (docs/design/review-view-design.md §16.5) over a merge request's real
 * history: which view runs the debounce would have skipped or cut short,
 * what each remaining run would have carried from the last READY view, and
 * the tokens that saves against what was actually spent.
 *
 * Usage:
 *
 *   npx tsx scripts/review-view-replay.ts <export.json> [--repo <path>] [--debounce 180] [--ratio 0.5]
 *
 * `--repo` points at a clone that has the heads: line references are then
 * mapped with `git diff -U0` between heads, exactly as the server does;
 * without it, lines are mapped one to one (references only outside changed
 * code are then taken as unchanged).
 *
 * `export.json` is `{ mergeRequest, closedAt?, heads: ExportedHead[] }`, one
 * entry per head in push order, built from read-only queries on `ReviewView`
 * (`headSha`, `diffJson`, `viewJson`) and `Task` / `TokenUsageEvent` (the
 * review's createdAt / completedAt; the view task's startedAt / completedAt
 * and summed totalTokens). It holds production code and must not be
 * committed.
 *
 * The token model is stated in the report: a full run costs what the head's
 * view actually cost when it reached READY, otherwise the READY runs' average
 * per hunk; time spent scales with tokens; a run cut short by a newer head
 * spends the elapsed share; an incremental run costs either its share of
 * rounds (conservative: every round as expensive as the average) or its share
 * of hunks. Review findings are not in the export, so the finding condition of
 * §16.3 is not replayed.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { DiffSnapshot, NormalizedReviewView } from "../packages/shared/src/index.ts";

import {
  codeHunkInfos,
  gitLineMapper,
  matchHunks,
  planIncrementalReviewView,
  type IncrementalDecision,
  type LineMapper,
} from "../apps/server/src/modules/review-view/incremental.ts";

export interface ExportedHead {
  headSha: string;
  review: { createdAt: string; completedAt: string };
  /** The view task as it actually ran. */
  viewRun: { startedAt: string; completedAt: string; tokens: number };
  diff: DiffSnapshot;
  /** Null when the view never reached READY. */
  view: NormalizedReviewView | null;
}

export interface ReplayExport {
  mergeRequest: string;
  /** When the MR closed: the last head's "next push". */
  closedAt?: string;
  heads: ExportedHead[];
}

export interface ReplayOptions {
  debounceSeconds: number;
  maxChangedRatio: number;
  budget: { maxChangedLines: number; maxFiles: number };
  lineMapper(fromSha: string, toSha: string): Promise<LineMapper>;
}

/** Per head, what an incremental recompute against the last READY view would rerun. */
export interface HeadPlan {
  headSha: string;
  hunks: number;
  /** Hunks without a fingerprint twin on the previous head. */
  changedSincePrevious: number | null;
  baseline: string | null;
  decision: "incremental" | "full";
  reason?: string;
  fullGroups: number;
  fullUnits: number;
  carriedGroups: number;
  rerunGroups: number;
  newHunksToPlan: number;
  carriedUnits: number;
  rerunUnits: number;
  rerunHunks: number;
  /** Agent rounds: full = planning + one per group; incremental = small plan (if any) + rerun groups. */
  fullRounds: number;
  incrementalRounds: number;
}

export interface ScenarioHead {
  outcome: "skipped" | "stopped" | "ready";
  tokens: number;
}

export interface ReplayReport {
  mergeRequest: string;
  plans: HeadPlan[];
  actual: { tokens: number; ready: number };
  /** Model check: the current behaviour (no debounce, full runs) through the same model. */
  scenarios: Record<"current" | "debounce" | "incremental" | "both", { tokens: number; tokensByHunks: number; ready: number; heads: ScenarioHead[] }>;
  model: { tokensPerHunk: number; secondsPerHunk: number };
}

const time = (value: string) => new Date(value).getTime();

export async function replay(input: ReplayExport, options: ReplayOptions): Promise<ReplayReport> {
  const heads = input.heads;
  const readyRuns = heads.filter((head) => head.view);
  const hunksOf = (head: ExportedHead) => codeHunkInfos(head.diff).length;
  const tokensPerHunk = average(readyRuns.map((head) => head.viewRun.tokens / Math.max(1, hunksOf(head))));
  const secondsPerHunk = average(readyRuns.map((head) => (time(head.viewRun.completedAt) - time(head.viewRun.startedAt)) / 1000 / Math.max(1, hunksOf(head))));
  const fullCost = (head: ExportedHead) => (head.view ? head.viewRun.tokens : tokensPerHunk * hunksOf(head));
  const fullSeconds = (head: ExportedHead) =>
    head.view ? (time(head.viewRun.completedAt) - time(head.viewRun.startedAt)) / 1000 : secondsPerHunk * hunksOf(head);
  const nextPush = (index: number) => {
    const next = heads[index + 1]?.review.createdAt ?? input.closedAt;
    return next === undefined ? Number.POSITIVE_INFINITY : time(next);
  };

  // Plans against the real history's last READY view, for the per-head table.
  const plans: HeadPlan[] = [];
  let lastReady: ExportedHead | undefined;
  for (const [index, head] of heads.entries()) {
    plans.push(await planFor(head, lastReady, heads[index - 1], options));
    if (head.view) lastReady = head;
  }

  const simulate = async (debounce: boolean, incremental: boolean) => {
    const result: ScenarioHead[] = [];
    let tokens = 0;
    let tokensByHunks = 0;
    let ready = 0;
    // Only views whose structure is known can serve as a baseline here.
    let baseline: ExportedHead | undefined;
    for (const [index, head] of heads.entries()) {
      const start = debounce ? time(head.review.completedAt) + options.debounceSeconds * 1000 : time(head.viewRun.startedAt);
      const push = nextPush(index);
      if (push <= start) {
        result.push({ outcome: "skipped", tokens: 0 });
        continue;
      }
      let share = 1;
      let shareByHunks = 1;
      if (incremental && baseline) {
        const plan = await planFor(head, baseline, undefined, options);
        if (plan.decision === "incremental") {
          share = plan.incrementalRounds / plan.fullRounds;
          shareByHunks = (plan.newHunksToPlan > 0 ? 1 / plan.fullRounds : 0) +
            (1 - 1 / plan.fullRounds) * (plan.rerunHunks / Math.max(1, plan.hunks));
        }
      }
      const cost = fullCost(head) * share;
      const seconds = Math.max(1, fullSeconds(head) * share);
      const elapsed = (push - start) / 1000;
      const fraction = Math.min(1, elapsed / seconds);
      tokens += cost * fraction;
      tokensByHunks += fullCost(head) * shareByHunks * Math.min(1, elapsed / Math.max(1, fullSeconds(head) * shareByHunks));
      if (fraction >= 1) {
        ready += 1;
        if (head.view) baseline = head;
        result.push({ outcome: "ready", tokens: Math.round(cost) });
      } else {
        result.push({ outcome: "stopped", tokens: Math.round(cost * fraction) });
      }
    }
    return { tokens: Math.round(tokens), tokensByHunks: Math.round(tokensByHunks), ready, heads: result };
  };

  return {
    mergeRequest: input.mergeRequest,
    plans,
    actual: { tokens: heads.reduce((sum, head) => sum + head.viewRun.tokens, 0), ready: readyRuns.length },
    scenarios: {
      current: await simulate(false, false),
      debounce: await simulate(true, false),
      incremental: await simulate(false, true),
      both: await simulate(true, true),
    },
    model: { tokensPerHunk: Math.round(tokensPerHunk), secondsPerHunk: Math.round(secondsPerHunk * 10) / 10 },
  };
}

async function planFor(
  head: ExportedHead,
  baseline: ExportedHead | undefined,
  previous: ExportedHead | undefined,
  options: ReplayOptions,
): Promise<HeadPlan> {
  const current = codeHunkInfos(head.diff);
  const changedSincePrevious = previous
    ? current.length - matchHunks(codeHunkInfos(previous.diff), current).size
    : null;
  const ownGroups = head.view?.groups.filter((group) => !group.synthetic).length;
  const baselineGroups = baseline?.view?.groups.filter((group) => !group.synthetic).length;
  const fullGroups = ownGroups ?? baselineGroups ?? 1;
  const fullUnits = head.view?.units.filter((unit) => !unit.synthetic).length ?? baseline?.view?.units.filter((unit) => !unit.synthetic).length ?? 0;
  const base: HeadPlan = {
    headSha: head.headSha,
    hunks: current.length,
    changedSincePrevious,
    baseline: baseline?.headSha ?? null,
    decision: "full",
    fullGroups,
    fullUnits,
    carriedGroups: 0,
    rerunGroups: fullGroups,
    newHunksToPlan: 0,
    carriedUnits: 0,
    rerunUnits: fullUnits,
    rerunHunks: current.length,
    fullRounds: 1 + fullGroups,
    incrementalRounds: 1 + fullGroups,
  };
  if (!baseline?.view) {
    return { ...base, reason: "没有基线" };
  }
  let decision: IncrementalDecision;
  try {
    decision = planIncrementalReviewView({
      diff: head.diff,
      baseline: { viewId: baseline.headSha, headSha: baseline.headSha, schemaVersion: 1, diff: baseline.diff, view: baseline.view, findings: [] },
      findings: [],
      lineMapper: await options.lineMapper(baseline.headSha, head.headSha),
      budget: options.budget,
      maxChangedRatio: options.maxChangedRatio,
      schemaVersion: 1,
    });
  } catch (error) {
    return { ...base, reason: error instanceof Error ? error.message : String(error) };
  }
  if (decision.kind === "full") {
    return { ...base, reason: decision.reason };
  }
  const plan = decision.plan;
  const baselineUnits = baseline.view.units.filter((unit) => !unit.synthetic).length;
  const carriedGroups = plan.groups.filter((group) => group.rerunHunkIds.length === 0).length;
  const rerunGroups = plan.groups.length - carriedGroups;
  const newHunks = plan.unassignedHunkIds.length;
  // A small plan files the new hunks into at least one new group.
  const newGroups = newHunks > 0 ? 1 : 0;
  return {
    ...base,
    decision: "incremental",
    carriedGroups,
    rerunGroups: rerunGroups + newGroups,
    newHunksToPlan: newHunks,
    carriedUnits: plan.carriedUnits,
    rerunUnits: baselineUnits - plan.carriedUnits,
    rerunHunks: plan.totalHunks - plan.carriedHunks,
    incrementalRounds: (newHunks > 0 ? 1 : 0) + rerunGroups + newGroups,
  };
}

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

const millions = (tokens: number) => `${(tokens / 1_000_000).toFixed(2)}M`;
const percent = (part: number, whole: number) => (whole === 0 ? "—" : `${Math.round((part / whole) * 100)}%`);

export function formatReport(report: ReplayReport, options: Pick<ReplayOptions, "debounceSeconds" | "maxChangedRatio">): string {
  const { scenarios, actual } = report;
  const lines = [
    `# ${report.mergeRequest} 审查视图回放（防抖 ${options.debounceSeconds}s，增量阈值 ${options.maxChangedRatio}）`,
    "",
    "## 每次推送：全量与增量（基线 = 实际历史里上一份 READY 视图）",
    "",
    "| # | head | hunk | 较上次变化 | 基线 | 决定 | 全量 组/单元/轮 | 增量 沿用组 | 增量 重跑组 | 沿用单元 | 重跑单元 | 重跑 hunk | 增量轮数 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...report.plans.map((plan, index) => `| ${index + 1} | ${plan.headSha.slice(0, 8)} | ${plan.hunks} | ` +
      `${plan.changedSincePrevious ?? "—"} | ${plan.baseline?.slice(0, 8) ?? "—"} | ` +
      `${plan.decision === "incremental" ? "增量" : `全量（${plan.reason ?? ""}）`} | ` +
      `${plan.fullGroups}/${plan.fullUnits}/${plan.fullRounds} | ${plan.carriedGroups} | ${plan.rerunGroups} | ` +
      `${plan.carriedUnits} | ${plan.rerunUnits} | ${plan.rerunHunks} | ${plan.incrementalRounds} |`),
    "",
    "## 合计（同一模型下的四种策略）",
    "",
    "| 策略 | token（按轮，保守） | 较现状 | token（按 hunk） | 较现状 | READY 次数 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...(["current", "debounce", "incremental", "both"] as const).map((key) => {
      const scenario = scenarios[key];
      const label = { current: "现状（模型）", debounce: "只防抖", incremental: "只增量", both: "防抖 + 增量" }[key];
      return `| ${label} | ${millions(scenario.tokens)} | ${percent(scenario.tokens - scenarios.current.tokens, scenarios.current.tokens)} | ` +
        `${millions(scenario.tokensByHunks)} | ${percent(scenario.tokensByHunks - scenarios.current.tokensByHunks, scenarios.current.tokensByHunks)} | ${scenario.ready} |`;
    }),
    "",
    `实际花费 ${millions(actual.tokens)}（READY ${actual.ready} 次）。模型：完整全量一次按实际 READY 花费，否则按 READY 均值 ${report.model.tokensPerHunk} token/hunk、` +
      `${report.model.secondsPerHunk} 秒/hunk 估算；被新推送打断的视图按已用时间的比例计。`,
    "",
    "## 防抖 + 增量：逐次结果",
    "",
    "| # | head | 结果 | token |",
    "| --- | --- | --- | --- |",
    ...scenarios.both.heads.map((head, index) => `| ${index + 1} | ${report.plans[index]!.headSha.slice(0, 8)} | ` +
      `${{ skipped: "防抖跳过", stopped: "中途停止", ready: "READY" }[head.outcome]} | ${millions(head.tokens)} |`),
  ];
  return `${lines.join("\n")}\n`;
}

function argument(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = args.find((arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"));
  if (!file) {
    console.error("usage: npx tsx scripts/review-view-replay.ts <export.json> [--repo <path>] [--debounce 180] [--ratio 0.5]");
    process.exit(2);
  }
  const repo = argument(args, "--repo");
  const options: ReplayOptions = {
    debounceSeconds: Number(argument(args, "--debounce") ?? 180),
    maxChangedRatio: Number(argument(args, "--ratio") ?? 0.5),
    budget: { maxChangedLines: 1500, maxFiles: 40 },
    lineMapper: repo
      ? (from, to) => gitLineMapper(path.resolve(repo), from, to)
      : async () => ({ mapLine: (file, line) => ({ path: file, line }), mapPath: (file) => file }),
  };
  const input = JSON.parse(readFileSync(file, "utf8")) as ReplayExport;
  process.stdout.write(formatReport(await replay(input, options), options));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
