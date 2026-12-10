import {
  type AgentTokenUsageTotals,
  type ReviewViewGenerationTrigger,
  type ReviewViewUsagePart,
  type Task,
  type TaskStatus,
} from "@ci-agent/shared";

import {
  reviewViewIdsOfTasks,
  reviewViewTaskOpenInfo,
  reviewViewUsagePart,
  summarizeDeferredReviewViews,
  type ReviewViewTaskOpenInfo,
} from "./modules/review-view/usage.ts";
import { taskAuthSource } from "./auth-sources.ts";
import type { TaskStore, TokenUsageEvent } from "./store.ts";

export const TOKEN_USAGE_TIME_ZONE = "Asia/Shanghai";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const DAILY_SERIES_DAYS = 30;
const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  day: "2-digit",
  month: "2-digit",
  timeZone: TOKEN_USAGE_TIME_ZONE,
  year: "numeric",
});

// USD per million tokens. A model matches an entry when it equals the prefix
// or continues it with a "-" suffix (snapshot dates, "-codex" handled by more
// specific entries first); "gpt-5.3-codex"-style new versions do NOT match
// "gpt-5" and stay unpriced rather than silently using stale prices.
// cachedSubsetOfInput: OpenAI reports cached_input_tokens as a subset of
// input_tokens, so the cached share must be deducted from full-price input.
// Anthropic's cache_read_input_tokens is tracked independently of inputTokens.
const MODEL_PRICING: Array<{
  prefix: string;
  inputPerM: number;
  cachedInputPerM: number;
  outputPerM: number;
  cachedSubsetOfInput?: boolean;
}> = [
  { prefix: "claude-opus", inputPerM: 15, cachedInputPerM: 1.5, outputPerM: 75 },
  { prefix: "claude-sonnet", inputPerM: 3, cachedInputPerM: 0.3, outputPerM: 15 },
  { prefix: "claude-haiku", inputPerM: 1, cachedInputPerM: 0.1, outputPerM: 5 },
  { prefix: "claude-3-5-haiku", inputPerM: 0.8, cachedInputPerM: 0.08, outputPerM: 4 },
  { prefix: "gpt-5-codex", inputPerM: 1.25, cachedInputPerM: 0.125, outputPerM: 10, cachedSubsetOfInput: true },
  { prefix: "gpt-5-mini", inputPerM: 0.25, cachedInputPerM: 0.025, outputPerM: 2, cachedSubsetOfInput: true },
  { prefix: "gpt-5-nano", inputPerM: 0.05, cachedInputPerM: 0.005, outputPerM: 0.4, cachedSubsetOfInput: true },
  { prefix: "gpt-5", inputPerM: 1.25, cachedInputPerM: 0.125, outputPerM: 10, cachedSubsetOfInput: true },
  { prefix: "gpt-4.1-mini", inputPerM: 0.4, cachedInputPerM: 0.1, outputPerM: 1.6, cachedSubsetOfInput: true },
  { prefix: "gpt-4.1", inputPerM: 2, cachedInputPerM: 0.5, outputPerM: 8, cachedSubsetOfInput: true },
  { prefix: "gpt-4o-mini", inputPerM: 0.15, cachedInputPerM: 0.075, outputPerM: 0.6, cachedSubsetOfInput: true },
  { prefix: "gpt-4o", inputPerM: 2.5, cachedInputPerM: 1.25, outputPerM: 10, cachedSubsetOfInput: true },
  { prefix: "o4-mini", inputPerM: 1.1, cachedInputPerM: 0.275, outputPerM: 4.4, cachedSubsetOfInput: true },
  { prefix: "o3", inputPerM: 2, cachedInputPerM: 0.5, outputPerM: 8, cachedSubsetOfInput: true },
];

export type TokenUsageDimension = "project" | "model" | "agent" | "actor";

/**
 * Below this many per-task samples a P95 is dominated by a single outlier, so
 * the percentile fields are omitted entirely rather than reported as if they
 * were meaningful. `sampleCount` is always present so the UI can explain why.
 */
export const MIN_PERCENTILE_SAMPLES = 20;

/** Default row count for the per-task "top consumers" table. */
export const DEFAULT_TOP_TASK_LIMIT = 10;
export const MAX_TOP_TASK_LIMIT = 100;

export interface TokenUsageBreakdownRow extends AgentTokenUsageTotals {
  key: string;
  projectId?: number;
  taskCount?: number;
  estimatedCostUsd?: number;
  // Tokens whose model had no pricing entry — nonzero means estimatedCostUsd
  // only covers part of the usage.
  unpricedTokens: number;
}

export interface TokenUsageProject extends AgentTokenUsageTotals {
  projectPath: string;
}

/**
 * Period-over-period comparison against the immediately preceding interval
 * ("yesterday", "last week", "last month"), TRUNCATED to the same elapsed
 * offset as the current period. At 00:30 today's bucket holds 30 minutes, so
 * yesterday's is cut at 00:30 too — comparing against a full 24 hours would
 * report a ~100% collapse every morning from the window mismatch alone.
 * `startAt`/`endAt` describe the truncated window actually summed.
 *
 * `changeRatio` is (current - previous) / previous and is OMITTED when the
 * previous interval had no usage — a 0-baseline ratio is either 0 or Infinity,
 * neither of which is a meaningful "环比". Callers render "—" in that case.
 */
export interface TokenUsageComparison {
  startAt: string;
  endAt: string;
  total: AgentTokenUsageTotals;
  estimatedCostUsd?: number;
  changeRatio?: number;
  costChangeRatio?: number;
}

/** Per-task row for the "Top 消耗任务" table. */
export interface TokenUsageTaskRow extends AgentTokenUsageTotals {
  taskId: string;
  projectPath: string;
  projectId?: number;
  /** "!123" for a merge request, "#123" for an issue. Absent when neither. */
  reference?: string;
  referenceUrl?: string;
  title?: string;
  agent?: string;
  model?: string;
  status?: TaskStatus;
  estimatedCostUsd?: number;
  unpricedTokens: number;
  durationMs?: number;
}

/**
 * P95 across per-task aggregates inside the period. Token/cost percentiles use
 * one sample per task that reported usage; duration uses one sample per task
 * that finished with both startedAt and completedAt, so the two sample counts
 * are tracked separately.
 */
export interface TokenUsagePercentiles {
  taskSamples: number;
  p95TotalTokens?: number;
  p95EstimatedCostUsd?: number;
  durationSamples: number;
  p95DurationMs?: number;
}

/** review-view-design §15.4: one of the review view's three costs within a period. */
export interface TokenUsageReviewViewPart {
  total: AgentTokenUsageTotals;
  /** Distinct tasks with events of this part. */
  taskCount: number;
}

export interface TokenUsagePeriod {
  startAt: string;
  total: AgentTokenUsageTotals;
  estimatedCostUsd?: number;
  unpricedTokens: number;
  projects: TokenUsageProject[];
  breakdowns: Record<TokenUsageDimension, TokenUsageBreakdownRow[]>;
  /**
   * §15.4: the review view's tokens split into building views
   * (`MR_REVIEW_VIEW` without a phase), their automatic comparison round
   * (phase `review_view_compare`) and explanations asked for by hand
   * (`MR_REVIEW_VIEW_COMPARE`). Included in `total` like any other events.
   */
  reviewView: Record<ReviewViewUsagePart, TokenUsageReviewViewPart>;
  /**
   * §20.8: all `MR_REVIEW_VIEW` tokens (both phases) by what started the run,
   * and the part spent on views that ended without anyone opening them (only
   * views generated since open tracking). Absent from servers before §20.
   */
  reviewViewGeneration?: Record<ReviewViewGenerationTrigger, TokenUsageReviewViewPart> & {
    neverOpened: TokenUsageReviewViewPart;
  };
  /** §20.4: views created in the period to wait for an open that ended never generated (they cost nothing). */
  reviewViewNotGenerated?: number;
  previous?: TokenUsageComparison;
  percentiles?: TokenUsagePercentiles;
  topTasks?: TokenUsageTaskRow[];
}

export interface TokenUsageDailyPoint {
  date: string;
  total: AgentTokenUsageTotals;
  estimatedCostUsd?: number;
  unpricedTokens: number;
  taskCount: number;
}

export interface TokenUsageDashboard {
  generatedAt: string;
  timeZone: typeof TOKEN_USAGE_TIME_ZONE;
  periods: Record<"day" | "week" | "month", TokenUsagePeriod>;
  daily: TokenUsageDailyPoint[];
  operations: TokenUsageOperations;
}

export interface OperationsPeriodStats {
  // Tasks CREATED in the period.
  taskCount: number;
  // Outcomes ATTRIBUTED to the period by completedAt (may exceed taskCount
  // when work created earlier finishes here).
  completed: number;
  failed: number;
  cancelled: number;
  superseded: number;
  active: number;
  successRate?: number;
  avgDurationMs?: number;
  // Sample size behind avgDurationMs (outcomes with both startedAt/completedAt).
  durationSamples: number;
}

export interface OperationsDailyPoint {
  date: string;
  completed: number;
  failed: number;
  other: number;
  total: number;
}

export interface OperationsCountRow {
  key: string;
  count: number;
}

export interface TokenUsageOperations {
  snapshot: { pending: number; running: number };
  periods: Record<"day" | "week" | "month", OperationsPeriodStats>;
  // Counted over the trailing 30-day window, same as `daily`.
  triggers: OperationsCountRow[];
  agents: OperationsCountRow[];
  statuses: OperationsCountRow[];
  daily: OperationsDailyPoint[];
}

export function shanghaiPeriodStarts(now: Date): Record<"day" | "week" | "month", Date> {
  const parts = Object.fromEntries(
    dateFormatter.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  const year = Number(parts["year"]);
  const month = Number(parts["month"]);
  const day = Number(parts["day"]);
  const localMidnight = Date.UTC(year, month - 1, day) - SHANGHAI_OFFSET_MS;
  const daysSinceMonday = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;

  return {
    day: new Date(localMidnight),
    week: new Date(localMidnight - daysSinceMonday * 24 * 60 * 60 * 1_000),
    month: new Date(Date.UTC(year, month - 1, 1) - SHANGHAI_OFFSET_MS),
  };
}

/**
 * Start of the interval immediately preceding `start` for the given period.
 *
 * Day and week are fixed-length, so subtracting is exact. Month must step back
 * a CALENDAR month (Date.UTC normalises month -1 across the year boundary) —
 * subtracting 30 days would misalign every previous-month window and land
 * mid-February/mid-March. The Shanghai offset is reapplied identically to
 * `shanghaiPeriodStarts`, so both boundaries share one timezone convention.
 */
export function shanghaiPreviousPeriodStart(period: "day" | "week" | "month", start: Date): Date {
  if (period === "day") {
    return new Date(start.getTime() - DAY_MS);
  }
  if (period === "week") {
    return new Date(start.getTime() - 7 * DAY_MS);
  }
  const local = new Date(start.getTime() + SHANGHAI_OFFSET_MS);
  return new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - 1, 1) - SHANGHAI_OFFSET_MS,
  );
}

export function estimateCostUsd(model: string | undefined, usage: AgentTokenUsageTotals): number | undefined {
  if (!model) {
    return undefined;
  }
  const normalized = model.toLowerCase();
  const pricing = MODEL_PRICING.find(({ prefix }) =>
    normalized === prefix || (normalized.startsWith(prefix) && normalized[prefix.length] === "-"));
  if (!pricing) {
    return undefined;
  }
  const fullPriceInput = pricing.cachedSubsetOfInput
    ? Math.max(0, usage.inputTokens - usage.cachedInputTokens)
    : usage.inputTokens;
  return (
    fullPriceInput * pricing.inputPerM +
    usage.cachedInputTokens * pricing.cachedInputPerM +
    usage.outputTokens * pricing.outputPerM
  ) / 1_000_000;
}

interface DimensionAccumulator {
  totals: AgentTokenUsageTotals;
  costUsd?: number;
  unpricedTokens: number;
  project?: { id: number; path: string; timestamp: string };
  taskCount?: number;
}

/** Per-task rollup inside one bucket, backing both percentiles and top-N. */
interface TaskAccumulator {
  totals: AgentTokenUsageTotals;
  costUsd?: number;
  unpricedTokens: number;
  projectPath: string;
  projectId?: number;
  agent?: string;
  /** Model that contributed the most tokens for this task. */
  model?: string;
  modelTokens: Map<string, number>;
}

class UsageBucket {
  constructor(private readonly groupProjectsById = false) {}

  total: AgentTokenUsageTotals = emptyUsage();
  costUsd: number | undefined;
  unpricedTokens = 0;
  readonly taskIds = new Set<string>();
  readonly tasks = new Map<string, TaskAccumulator>();
  readonly dimensions: Record<TokenUsageDimension, Map<string, DimensionAccumulator>> = {
    project: new Map(),
    model: new Map(),
    agent: new Map(),
    actor: new Map(),
  };
  readonly reviewView: Record<ReviewViewUsagePart, { total: AgentTokenUsageTotals; taskIds: Set<string> }> = {
    generate: { total: emptyUsage(), taskIds: new Set() },
    autoCompare: { total: emptyUsage(), taskIds: new Set() },
    manualCompare: { total: emptyUsage(), taskIds: new Set() },
  };
  readonly reviewViewGeneration: Record<ReviewViewGenerationTrigger | "neverOpened", { total: AgentTokenUsageTotals; taskIds: Set<string> }> = {
    immediate: { total: emptyUsage(), taskIds: new Set() },
    open: { total: emptyUsage(), taskIds: new Set() },
    regenerate: { total: emptyUsage(), taskIds: new Set() },
    neverOpened: { total: emptyUsage(), taskIds: new Set() },
  };

  add(event: TokenUsageEvent, reviewViewPart?: ReviewViewUsagePart, openInfo?: ReviewViewTaskOpenInfo): void {
    if (reviewViewPart) {
      const part = this.reviewView[reviewViewPart];
      part.total = addUsage(part.total, event);
      part.taskIds.add(event.taskId);
    }
    if (openInfo) {
      const keys: Array<ReviewViewGenerationTrigger | "neverOpened"> = openInfo.neverOpened
        ? [openInfo.trigger, "neverOpened"]
        : [openInfo.trigger];
      for (const key of keys) {
        const part = this.reviewViewGeneration[key];
        part.total = addUsage(part.total, event);
        part.taskIds.add(event.taskId);
      }
    }
    const cost = estimateCostUsd(event.model, event);
    this.total = addUsage(this.total, event);
    if (cost !== undefined) {
      this.costUsd = (this.costUsd ?? 0) + cost;
    } else {
      this.unpricedTokens += event.totalTokens;
    }
    this.taskIds.add(event.taskId);
    this.addTask(event, cost);
    const projectId = this.groupProjectsById ? event.projectId : undefined;
    const projectKey = projectId === undefined ? event.projectPath : `id:${projectId}`;
    const project = projectId === undefined ? undefined : { id: projectId, path: event.projectPath, timestamp: event.timestamp };
    addDimension(this.dimensions.project, projectKey, event, cost, project);
    addDimension(this.dimensions.model, event.model ?? "未知模型", event, cost);
    addDimension(this.dimensions.agent, event.agent ?? "未知 Agent", event, cost);
    addDimension(this.dimensions.actor, event.triggerActorUsername ?? "未知触发者", event, cost);
  }

  private addTask(event: TokenUsageEvent, cost: number | undefined): void {
    const existing = this.tasks.get(event.taskId);
    const row: TaskAccumulator = existing ?? {
      totals: emptyUsage(),
      unpricedTokens: 0,
      projectPath: event.projectPath,
      ...(event.projectId !== undefined ? { projectId: event.projectId } : {}),
      modelTokens: new Map(),
    };
    row.totals = addUsage(row.totals, event);
    if (cost !== undefined) {
      row.costUsd = (row.costUsd ?? 0) + cost;
    } else {
      row.unpricedTokens += event.totalTokens;
    }
    if (event.agent) row.agent = event.agent;
    if (event.model) {
      const tokens = (row.modelTokens.get(event.model) ?? 0) + event.totalTokens;
      row.modelTokens.set(event.model, tokens);
      if (row.model === undefined || tokens >= (row.modelTokens.get(row.model) ?? 0)) {
        row.model = event.model;
      }
    }
    this.tasks.set(event.taskId, row);
  }
}

export interface TokenUsageDashboardOptions {
  /** Row count for each period's `topTasks`. Clamped to [1, MAX_TOP_TASK_LIMIT]. */
  topTaskLimit?: number;
}

type UsageStore = Pick<TaskStore, "listTokenUsageEvents" | "listTasks" | "listReviewViewOpenStates" | "listDeferredReviewViews">;

export function parseShanghaiUsageRange(from: unknown, to: unknown): { start: Date; end: Date } | undefined {
  const start = parseShanghaiDay(from);
  const last = parseShanghaiDay(to);
  if (!start || !last || start > last) return undefined;
  return { start, end: new Date(last.getTime() + DAY_MS - 1) };
}

function parseShanghaiDay(value: unknown): Date | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const utc = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== value) return undefined;
  return new Date(utc.getTime() - SHANGHAI_OFFSET_MS);
}

export async function getTokenUsageRange(
  store: UsageStore,
  { start, end }: { start: Date; end: Date },
  options: TokenUsageDashboardOptions = {},
) {
  const startAt = start.toISOString();
  const endAt = end.toISOString();
  const [events, tasks] = await Promise.all([store.listTokenUsageEvents(startAt, endAt), store.listTasks()]);
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const eventTaskIds = new Set(events.map((event) => event.taskId));
  const openStates = new Map((await store.listReviewViewOpenStates(
    reviewViewIdsOfTasks(tasks.filter((task) => eventTaskIds.has(task.id))),
  )).map((state) => [state.id, state]));
  const bucket = new UsageBucket(true);
  const daily = new Map<string, UsageBucket>();
  const byTrigger = new Map<string, DimensionAccumulator>();

  for (const event of events) {
    const task = tasksById.get(event.taskId);
    bucket.add(event, reviewViewUsagePart(task?.trigger, event.phase), reviewViewTaskOpenInfo(task, openStates));
    addDimension(byTrigger, task?.trigger ?? "未知任务类型", event, estimateCostUsd(event.model, event));
    const date = dayKey(new Date(event.timestamp));
    const day = daily.get(date) ?? new UsageBucket();
    day.add(event);
    daily.set(date, day);
  }

  for (const task of tasks) {
    const createdAt = Date.parse(task.createdAt);
    if (createdAt < start.getTime() || createdAt > end.getTime()) continue;
    countCreatedTask(bucket.dimensions.project, `id:${task.project.id}`, {
      id: task.project.id, path: task.project.pathWithNamespace, timestamp: task.createdAt,
    });
    countCreatedTask(bucket.dimensions.model, bucket.tasks.get(task.id)?.model ?? taskAuthSource(task)?.model ?? "未知模型");
    countCreatedTask(bucket.dimensions.agent, task.agent);
    countCreatedTask(bucket.dimensions.actor, task.triggerActor?.username ?? "未知触发者");
    countCreatedTask(byTrigger, task.trigger);
  }

  const { periods, ...operations } = computeOperations(tasks, { range: start }, start, end, false);
  return {
    startAt,
    endAt,
    timeZone: TOKEN_USAGE_TIME_ZONE,
    period: periodResult(start, bucket, undefined, true),
    topTasks: topTaskRows(bucket, tasksById, topTaskLimitFor(options)),
    byTrigger: breakdownRows(byTrigger, true),
    daily: [...daily].sort(([left], [right]) => left.localeCompare(right)).map(usageDailyPoint),
    operations: { ...operations, range: periods.range },
  };
}

function topTaskLimitFor(options: TokenUsageDashboardOptions): number {
  return Math.min(MAX_TOP_TASK_LIMIT, Math.max(1, Math.trunc(options.topTaskLimit ?? DEFAULT_TOP_TASK_LIMIT)));
}

function usageDailyPoint([date, bucket]: [string, UsageBucket]): TokenUsageDailyPoint {
  return {
    date,
    total: bucket.total,
    ...(bucket.costUsd !== undefined ? { estimatedCostUsd: bucket.costUsd } : {}),
    unpricedTokens: bucket.unpricedTokens,
    taskCount: bucket.taskIds.size,
  };
}

export async function getTokenUsageDashboard(
  store: UsageStore,
  now = new Date(),
  options: TokenUsageDashboardOptions = {},
): Promise<TokenUsageDashboard> {
  const starts = shanghaiPeriodStarts(now);
  const previousStarts = {
    day: shanghaiPreviousPeriodStart("day", starts.day),
    week: shanghaiPreviousPeriodStart("week", starts.week),
    month: shanghaiPreviousPeriodStart("month", starts.month),
  };
  const topTaskLimit = topTaskLimitFor(options);
  const seriesStart = new Date(starts.day.getTime() - (DAILY_SERIES_DAYS - 1) * DAY_MS);
  // The previous month starts before every other boundary, so it sets the read
  // range floor; the daily series may still start earlier in short months.
  const rangeStart = new Date(Math.min(previousStarts.month.getTime(), seriesStart.getTime()));

  const buckets = {
    day: new UsageBucket(),
    week: new UsageBucket(),
    month: new UsageBucket(),
  };
  const previousBuckets = {
    day: new UsageBucket(),
    week: new UsageBucket(),
    month: new UsageBucket(),
  };
  const dailyBuckets = new Map<string, UsageBucket>();
  for (let index = 0; index < DAILY_SERIES_DAYS; index += 1) {
    dailyBuckets.set(dayKey(new Date(seriesStart.getTime() + index * DAY_MS)), new UsageBucket());
  }

  const events = await store.listTokenUsageEvents(rangeStart.toISOString(), now.toISOString());
  const tasks = await store.listTasks();
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  // §20.8: one query for the open state of every view whose task spent tokens in range.
  const eventTaskIds = new Set(events.map((event) => event.taskId));
  const openStates = new Map(
    (await store.listReviewViewOpenStates(
      reviewViewIdsOfTasks(tasks.filter((task) => eventTaskIds.has(task.id))),
    )).map((state) => [state.id, state]),
  );
  // The current period is still in progress, so the previous one is truncated
  // to the SAME elapsed offset. Comparing a half-finished day against a full
  // one would report a collapse every morning purely from the window mismatch.
  //
  // Months differ in length, so the offset can overshoot: on 31 March, ~30
  // days have elapsed but February held at most 28. Clamping to the previous
  // period's own end keeps `endAt` truthful, and `comparable` records whether
  // the two windows are actually the same length — when they are not, the
  // ratio is withheld rather than reporting growth that is pure calendar
  // arithmetic.
  const elapsed = {
    day: now.getTime() - starts.day.getTime(),
    week: now.getTime() - starts.week.getTime(),
    month: now.getTime() - starts.month.getTime(),
  };
  const previousCutoffs = {
    day: Math.min(previousStarts.day.getTime() + elapsed.day, starts.day.getTime()),
    week: Math.min(previousStarts.week.getTime() + elapsed.week, starts.week.getTime()),
    month: Math.min(previousStarts.month.getTime() + elapsed.month, starts.month.getTime()),
  };
  const comparable = {
    day: previousStarts.day.getTime() + elapsed.day <= starts.day.getTime(),
    week: previousStarts.week.getTime() + elapsed.week <= starts.week.getTime(),
    month: previousStarts.month.getTime() + elapsed.month <= starts.month.getTime(),
  };
  // §20.4: only rows whose review the caller may see (the task list is already access-filtered).
  const notGenerated = (await store.listDeferredReviewViews({ since: rangeStart.toISOString() }))
    .filter((row) => tasksById.has(row.reviewTaskId) && summarizeDeferredReviewViews([row]).notGeneratedViews === 1)
    .map((row) => Date.parse(row.deferredAt));
  const notGeneratedSince = (start: Date) => notGenerated.filter((at) => at >= start.getTime()).length;
  for (const event of events) {
    const timestamp = Date.parse(event.timestamp);
    const task = tasksById.get(event.taskId);
    const part = reviewViewUsagePart(task?.trigger, event.phase);
    const openInfo = reviewViewTaskOpenInfo(task, openStates);
    for (const period of ["day", "week", "month"] as const) {
      if (timestamp >= starts[period].getTime()) {
        buckets[period].add(event, part, openInfo);
      } else if (timestamp >= previousStarts[period].getTime() && timestamp < previousCutoffs[period]) {
        previousBuckets[period].add(event, part, openInfo);
      }
    }
    dailyBuckets.get(dayKey(new Date(timestamp)))?.add(event, part, openInfo);
  }

  return {
    generatedAt: now.toISOString(),
    timeZone: TOKEN_USAGE_TIME_ZONE,
    periods: {
      day: periodResult(starts.day, buckets.day, {
        notGenerated: notGeneratedSince(starts.day),
        previous: comparison(previousStarts.day, new Date(previousCutoffs.day), previousBuckets.day, buckets.day, comparable.day),
        tasksById,
        periodStart: starts.day,
        topTaskLimit,
      }),
      week: periodResult(starts.week, buckets.week, {
        notGenerated: notGeneratedSince(starts.week),
        previous: comparison(previousStarts.week, new Date(previousCutoffs.week), previousBuckets.week, buckets.week, comparable.week),
        tasksById,
        periodStart: starts.week,
        topTaskLimit,
      }),
      month: periodResult(starts.month, buckets.month, {
        notGenerated: notGeneratedSince(starts.month),
        previous: comparison(previousStarts.month, new Date(previousCutoffs.month), previousBuckets.month, buckets.month, comparable.month),
        tasksById,
        periodStart: starts.month,
        topTaskLimit,
      }),
    },
    daily: [...dailyBuckets].map(usageDailyPoint),
    operations: computeOperations(tasks, starts, seriesStart, now),
  };
}

const FAILED_STATUSES = new Set(["FAILED", "FAILED_POLICY", "BLOCKED_AUTH", "BLOCKED_CREDENTIAL_SCOPE"]);
const COMPLETED_STATUSES = new Set(["COMPLETED", "COMPLETED_WITH_POLICY_VIOLATION"]);

function computeOperations<Period extends string>(
  tasks: Task[],
  starts: Record<Period, Date>,
  seriesStart: Date,
  now: Date,
  includeEmptyDays = true,
): Omit<TokenUsageOperations, "periods"> & { periods: Record<Period, OperationsPeriodStats> } {
  const snapshot = { pending: 0, running: 0 };
  const periods = Object.keys(starts) as Period[];
  const periodStats = Object.fromEntries(periods.map((period) => [period, emptyPeriodStats()])) as Record<Period, OperationsPeriodStats>;
  const durations = Object.fromEntries<number[]>(periods.map((period) => [period, []])) as Record<Period, number[]>;
  const triggers = new Map<string, number>();
  const agents = new Map<string, number>();
  const statuses = new Map<string, number>();
  const dailyMap = new Map<string, OperationsDailyPoint>();
  const seriesStartMs = seriesStart.getTime();
  const rangeEndMs = includeEmptyDays ? Infinity : now.getTime();
  for (let time = seriesStartMs; includeEmptyDays && time <= now.getTime(); time += DAY_MS) {
    const date = dayKey(new Date(time));
    dailyMap.set(date, { date, completed: 0, failed: 0, other: 0, total: 0 });
  }

  for (const task of tasks) {
    if (task.status === "PENDING") {
      snapshot.pending += 1;
    } else if (task.status === "RUNNING") {
      snapshot.running += 1;
    }

    const createdAtMs = Date.parse(task.createdAt);
    // Outcomes (completed/failed, success rate, duration, daily throughput)
    // are attributed to the period the task FINISHED in, not when it was
    // created — a Sunday-created task failing on Monday must show up in
    // Monday's stats. Creation counts and the 30-day mix stay on createdAt.
    const outcomeAtMs = task.completedAt ? Date.parse(task.completedAt) : createdAtMs;
    const isCompleted = COMPLETED_STATUSES.has(task.status);
    const isFailed = FAILED_STATUSES.has(task.status);
    // Cancelled and superseded are terminal too, so they belong to the period
    // they FINISHED in like the other two. Counting them by creation day meant
    // a task queued on Sunday and superseded by a new head on Monday was
    // invisible in Monday's throughput and left `daily.total` at zero.
    const isCancelled = task.status === "CANCELLED";
    const isSuperseded = task.status === "SUPERSEDED";
    const isTerminal = isCompleted || isFailed || isCancelled || isSuperseded;
    if (createdAtMs >= seriesStartMs && createdAtMs <= rangeEndMs) {
      triggers.set(task.trigger, (triggers.get(task.trigger) ?? 0) + 1);
      agents.set(task.agent, (agents.get(task.agent) ?? 0) + 1);
      statuses.set(task.status, (statuses.get(task.status) ?? 0) + 1);
    }
    const dailyAt = isTerminal ? outcomeAtMs : createdAtMs;
    const date = dayKey(new Date(dailyAt));
    if (!includeEmptyDays && dailyAt >= seriesStartMs && dailyAt <= rangeEndMs && !dailyMap.has(date)) {
      dailyMap.set(date, { date, completed: 0, failed: 0, other: 0, total: 0 });
    }
    const daily = dailyMap.get(date);
    if (daily) {
      daily.total += 1;
      if (isCompleted) {
        daily.completed += 1;
      } else if (isFailed) {
        daily.failed += 1;
      } else {
        daily.other += 1;
      }
    }

    for (const period of periods) {
      const stats = periodStats[period];
      const startMs = starts[period].getTime();
      if (createdAtMs >= startMs && createdAtMs <= rangeEndMs) {
        // taskCount stays on createdAt: it answers "how many arrived", which
        // is a creation question.
        stats.taskCount += 1;
        if (task.status === "PENDING" || task.status === "RUNNING") {
          stats.active += 1;
        }
      }
      // Terminal outcomes are attributed by when they finished, so all four
      // kinds use the same clock and the tiles add up.
      if ((isCancelled || isSuperseded) && outcomeAtMs >= startMs && outcomeAtMs <= rangeEndMs) {
        if (isCancelled) {
          stats.cancelled += 1;
        } else {
          stats.superseded += 1;
        }
      }
      if ((isCompleted || isFailed) && outcomeAtMs >= startMs && outcomeAtMs <= rangeEndMs) {
        if (isCompleted) {
          stats.completed += 1;
        } else {
          stats.failed += 1;
        }
        if (task.startedAt && task.completedAt) {
          const duration = Date.parse(task.completedAt) - Date.parse(task.startedAt);
          if (Number.isFinite(duration) && duration >= 0) {
            durations[period].push(duration);
          }
        }
      }
    }
  }

  for (const period of periods) {
    const stats = periodStats[period];
    const decided = stats.completed + stats.failed;
    if (decided > 0) {
      stats.successRate = stats.completed / decided;
    }
    if (durations[period].length > 0) {
      stats.avgDurationMs = durations[period].reduce((sum, value) => sum + value, 0) / durations[period].length;
    }
    stats.durationSamples = durations[period].length;
  }

  return {
    snapshot,
    periods: periodStats,
    triggers: countRows(triggers),
    agents: countRows(agents),
    statuses: countRows(statuses),
    daily: [...dailyMap.values()].sort((left, right) => left.date.localeCompare(right.date)),
  };
}

function emptyPeriodStats(): OperationsPeriodStats {
  return { taskCount: 0, completed: 0, failed: 0, cancelled: 0, superseded: 0, active: 0, durationSamples: 0 };
}

function countRows(rows: Map<string, number>): OperationsCountRow[] {
  return [...rows]
    .map(([key, count]) => ({ key, count }))
    .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key));
}

function dayKey(timestamp: Date): string {
  return dateFormatter.format(timestamp);
}

function addDimension(
  rows: Map<string, DimensionAccumulator>,
  key: string,
  usage: AgentTokenUsageTotals,
  costUsd: number | undefined,
  project?: DimensionAccumulator["project"],
): void {
  const existing = rows.get(key);
  const latestProject = !existing?.project || (project && project.timestamp > existing.project.timestamp) ? project : existing.project;
  rows.set(key, {
    ...(latestProject ? { project: latestProject } : {}),
    totals: addUsage(existing?.totals, usage),
    unpricedTokens: (existing?.unpricedTokens ?? 0) + (costUsd === undefined ? usage.totalTokens : 0),
    ...(costUsd !== undefined || existing?.costUsd !== undefined
      ? { costUsd: (existing?.costUsd ?? 0) + (costUsd ?? 0) }
      : {}),
  });
}

interface PeriodExtras {
  previous: TokenUsageComparison;
  notGenerated: number;
  tasksById: Map<string, Task>;
  /** Period start, so duration samples use the same window the average does. */
  periodStart: Date;
  topTaskLimit: number;
}

function periodResult(start: Date, bucket: UsageBucket, extras?: PeriodExtras, includeTaskCount = false): TokenUsagePeriod {
  const projectRows = breakdownRows(bucket.dimensions.project, includeTaskCount);
  return {
    startAt: start.toISOString(),
    total: bucket.total,
    ...(bucket.costUsd !== undefined ? { estimatedCostUsd: bucket.costUsd } : {}),
    unpricedTokens: bucket.unpricedTokens,
    projects: projectRows.map(({ key, inputTokens, outputTokens, cachedInputTokens, totalTokens }) => ({
      projectPath: key,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      totalTokens,
    })),
    breakdowns: {
      project: projectRows,
      model: breakdownRows(bucket.dimensions.model, includeTaskCount),
      agent: breakdownRows(bucket.dimensions.agent, includeTaskCount),
      actor: breakdownRows(bucket.dimensions.actor, includeTaskCount),
    },
    reviewView: {
      generate: reviewViewPartRow(bucket, "generate"),
      autoCompare: reviewViewPartRow(bucket, "autoCompare"),
      manualCompare: reviewViewPartRow(bucket, "manualCompare"),
    },
    reviewViewGeneration: {
      immediate: reviewViewGenerationRow(bucket, "immediate"),
      open: reviewViewGenerationRow(bucket, "open"),
      regenerate: reviewViewGenerationRow(bucket, "regenerate"),
      neverOpened: reviewViewGenerationRow(bucket, "neverOpened"),
    },
    ...(extras
      ? {
        reviewViewNotGenerated: extras.notGenerated,
        previous: extras.previous,
        percentiles: percentiles(bucket, extras.tasksById, extras.periodStart),
        topTasks: topTaskRows(bucket, extras.tasksById, extras.topTaskLimit),
      }
      : {}),
  };
}

function comparison(
  start: Date,
  end: Date,
  previous: UsageBucket,
  current: UsageBucket,
  comparable: boolean,
): TokenUsageComparison {
  return {
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    total: previous.total,
    ...(previous.costUsd !== undefined ? { estimatedCostUsd: previous.costUsd } : {}),
    // Ratios are meaningless across windows of different lengths, so they are
    // omitted rather than reporting calendar arithmetic as a usage change.
    ...(comparable ? ratioField("changeRatio", current.total.totalTokens, previous.total.totalTokens) : {}),
    ...(comparable ? ratioField("costChangeRatio", current.costUsd, previous.costUsd) : {}),
  };
}

/**
 * Omits the field when the baseline is missing or zero: dividing by zero yields
 * Infinity (or NaN for 0/0), and reporting "+0%" would falsely claim "flat"
 * for what is really a first-ever data point.
 */
function ratioField<K extends string>(
  key: K,
  current: number | undefined,
  previous: number | undefined,
): Partial<Record<K, number>> {
  if (previous === undefined || previous === 0 || !Number.isFinite(previous)) {
    return {};
  }
  // An undefined numerator means "unknown", not "zero". Treating it as zero
  // would report a 100% drop when a period simply used models missing from
  // the pricing table.
  if (current === undefined) {
    return {};
  }
  const value = (current - previous) / previous;
  return Number.isFinite(value) ? ({ [key]: value } as Record<K, number>) : {};
}

/**
 * Nearest-rank P95 over per-task aggregates. Percentile values are withheld
 * below MIN_PERCENTILE_SAMPLES, but the sample counts are always reported so
 * the UI can distinguish "no data" from "not enough data".
 */
function percentiles(
  bucket: UsageBucket,
  tasksById: Map<string, Task>,
  periodStart: Date,
): TokenUsagePercentiles {
  const tokenSamples: number[] = [];
  const costSamples: number[] = [];
  for (const [, row] of bucket.tasks) {
    tokenSamples.push(row.totals.totalTokens);
    if (row.costUsd !== undefined) {
      costSamples.push(row.costUsd);
    }
  }
  // Duration P95 is drawn from tasks that FINISHED in this period, which is
  // exactly the set the average duration is computed over. Iterating the usage
  // bucket instead put the two side-by-side numbers on different samples: a
  // task that started at 23:50 and finished at 00:10 counted toward today's
  // average while its usage sat in yesterday's bucket, so the panel could
  // report an average with no P95 to go with it.
  const startMs = periodStart.getTime();
  const durationSamples: number[] = [];
  for (const task of tasksById.values()) {
    if (!task.completedAt || Date.parse(task.completedAt) < startMs) {
      continue;
    }
    const duration = taskDurationMs(task);
    if (duration !== undefined) {
      durationSamples.push(duration);
    }
  }
  return {
    taskSamples: tokenSamples.length,
    ...maybePercentile("p95TotalTokens", tokenSamples),
    ...maybePercentile("p95EstimatedCostUsd", costSamples),
    durationSamples: durationSamples.length,
    ...maybePercentile("p95DurationMs", durationSamples),
  };
}

function maybePercentile<K extends string>(key: K, samples: number[]): Partial<Record<K, number>> {
  if (samples.length < MIN_PERCENTILE_SAMPLES) {
    return {};
  }
  const sorted = [...samples].sort((left, right) => left - right);
  // Nearest-rank: ceil(0.95 * n), 1-indexed, clamped into range.
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(0.95 * sorted.length)));
  return { [key]: sorted[rank - 1]! } as Record<K, number>;
}

function taskDurationMs(task: Task | undefined): number | undefined {
  if (!task?.startedAt || !task.completedAt) {
    return undefined;
  }
  const duration = Date.parse(task.completedAt) - Date.parse(task.startedAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

function topTaskRows(
  bucket: UsageBucket,
  tasksById: Map<string, Task>,
  limit: number,
): TokenUsageTaskRow[] {
  return [...bucket.tasks]
    .map(([taskId, row]) => {
      const task = tasksById.get(taskId);
      // MR wins over issue: an MR-scoped task may carry both refs, and the MR
      // is what the run actually operated on.
      const reference = task?.mergeRequest
        ? { reference: `!${task.mergeRequest.iid}`, url: task.mergeRequest.webUrl, title: task.mergeRequest.title }
        : task?.issue
          ? { reference: `#${task.issue.iid}`, url: task.issue.webUrl, title: task.issue.title }
          : undefined;
      const duration = taskDurationMs(task);
      const agent = row.agent ?? task?.agent;
      const projectId = row.projectId ?? task?.project.id;
      return {
        taskId,
        projectPath: task?.project.pathWithNamespace ?? row.projectPath,
        ...(projectId !== undefined ? { projectId } : {}),
        ...(reference?.reference ? { reference: reference.reference } : {}),
        ...(reference?.url ? { referenceUrl: reference.url } : {}),
        ...(reference?.title ? { title: reference.title } : {}),
        ...(agent ? { agent } : {}),
        ...(row.model ? { model: row.model } : {}),
        ...(task?.status ? { status: task.status } : {}),
        ...row.totals,
        ...(row.costUsd !== undefined ? { estimatedCostUsd: row.costUsd } : {}),
        unpricedTokens: row.unpricedTokens,
        ...(duration !== undefined ? { durationMs: duration } : {}),
      };
    })
    .sort((left, right) => right.totalTokens - left.totalTokens || left.taskId.localeCompare(right.taskId))
    .slice(0, limit);
}

function reviewViewPartRow(bucket: UsageBucket, part: ReviewViewUsagePart): TokenUsageReviewViewPart {
  return { total: bucket.reviewView[part].total, taskCount: bucket.reviewView[part].taskIds.size };
}

function reviewViewGenerationRow(bucket: UsageBucket, key: ReviewViewGenerationTrigger | "neverOpened"): TokenUsageReviewViewPart {
  return { total: bucket.reviewViewGeneration[key].total, taskCount: bucket.reviewViewGeneration[key].taskIds.size };
}

function countCreatedTask(rows: Map<string, DimensionAccumulator>, key: string, project?: DimensionAccumulator["project"]) {
  const row = rows.get(key) ?? { totals: emptyUsage(), unpricedTokens: 0 };
  if (project && (!row.project || project.timestamp > row.project.timestamp)) row.project = project;
  row.taskCount = (row.taskCount ?? 0) + 1;
  rows.set(key, row);
}

function breakdownRows(rows: Map<string, DimensionAccumulator>, includeTaskCount = false): TokenUsageBreakdownRow[] {
  return [...rows]
    .map(([key, { totals, costUsd, unpricedTokens, taskCount, project }]) => ({
      key: project?.path ?? key,
      ...(project ? { projectId: project.id } : {}),
      ...totals,
      ...(includeTaskCount ? { taskCount: taskCount ?? 0 } : {}),
      unpricedTokens,
      ...(costUsd !== undefined ? { estimatedCostUsd: costUsd } : {}),
    }))
    .sort((left, right) => right.totalTokens - left.totalTokens || left.key.localeCompare(right.key));
}

function addUsage(
  left: AgentTokenUsageTotals | undefined,
  right: AgentTokenUsageTotals,
): AgentTokenUsageTotals {
  const base = left ?? emptyUsage();
  return {
    inputTokens: base.inputTokens + right.inputTokens,
    outputTokens: base.outputTokens + right.outputTokens,
    cachedInputTokens: base.cachedInputTokens + right.cachedInputTokens,
    totalTokens: base.totalTokens + right.totalTokens,
  };
}

function emptyUsage(): AgentTokenUsageTotals {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
}
