import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useInRouterContext, useSearchParams } from "react-router-dom";

import { formatCostUsd, formatDuration, formatTokenCount } from "../components/shared.ts";
import { taskStatusLabel } from "../task-status.ts";
import type { EChartsOption, ECharts } from "../echarts-lite.ts";
import type {
  Task,
  TokenUsageDashboard,
  TokenUsageDailyPoint,
  TokenUsageBreakdownRow,
  TokenUsageDimension,
  TokenUsagePeriod,
  TokenUsageTaskRow,
  OperationsPeriodStats,
  TokenUsageRange,
} from "../api.ts";
import { fetchTokenUsageRange } from "../api.ts";
import { UsageExportButton, UsageTaskDetails } from "./TokenUsageDetails.tsx";
import type { ReviewViewUsagePart } from "@ci-agent/shared";

const periodLabels = {
  day: "今日",
  week: "本周",
  month: "本月",
} as const;
type PeriodKey = keyof typeof periodLabels;

/* `mono` marks the dimensions keyed by identifiers rather than人 names; only
   those get the monospaced label. */const primaryDimensions: Array<{ id: TokenUsageDimension; mono: boolean; title: string }> = [
  { id: "project", mono: true, title: "按项目" },
  { id: "actor", mono: false, title: "按触发者" },
];
const secondaryDimensions: Array<{ id: TokenUsageDimension; mono: boolean; title: string }> = [
  { id: "model", mono: true, title: "按模型" },
  { id: "agent", mono: true, title: "按 Agent" },
];

const rangeOptions = [7, 15, 30] as const;
const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  day: "numeric",
  month: "short",
  timeZone: "Asia/Shanghai",
  year: "numeric",
});

/**
 * Charts are canvas, so they cannot inherit the stylesheet's design tokens.
 * These read the same custom properties off :root and re-read them whenever
 * the theme attribute flips, keeping the charts in step with the rest of the
 * console in both light and dark.
 */
const CHART_TOKENS = ["--ac", "--ac-strong", "--warn", "--ok", "--err", "--mut", "--t2", "--t3", "--line"] as const;

/** Dark-theme literals, used when there is no DOM to read the tokens from. */
const CHART_TOKEN_FALLBACKS: Record<(typeof CHART_TOKENS)[number], string> = {
  "--ac": "#7c88dd",
  "--ac-strong": "#8f9af0",
  "--warn": "#d2a24c",
  "--ok": "#5cb894",
  "--err": "#d97a7a",
  "--mut": "#8b909c",
  "--t2": "#9ba1ad",
  "--t3": "#7d8290",
  "--line": "#23252d",
};

type ChartTheme = {
  palette: string[];
  accent: string;
  warn: string;
  axisLabel: { color: string; fontSize: number };
  splitLine: { lineStyle: { color: string } };
  throughput: string[];
};

function readChartTheme(): ChartTheme {
  // Server-rendered passes (and the SSR-based UI tests) have no DOM to read
  // custom properties from, so fall back to the dark palette's literals.
  const styles = typeof getComputedStyle === "function" && typeof document !== "undefined"
    ? getComputedStyle(document.documentElement)
    : undefined;
  const read = (name: (typeof CHART_TOKENS)[number]) =>
    styles?.getPropertyValue(name).trim() || CHART_TOKEN_FALLBACKS[name];
  const accent = read("--ac");
  const accentStrong = read("--ac-strong");
  const warn = read("--warn");
  return {
    palette: [accent, warn, read("--ok"), accentStrong, read("--err"), read("--mut"), read("--t2"), read("--t3")],
    accent,
    warn,
    axisLabel: { color: read("--t3"), fontSize: 11 },
    splitLine: { lineStyle: { color: read("--line") } },
    throughput: [read("--ok"), read("--err"), read("--mut")],
  };
}

export function useChartTheme(): ChartTheme {
  const [theme, setTheme] = useState(readChartTheme);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readChartTheme()));
    observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

// "≈ $1.25" when every token was priced; "≈ $1.25+(部分)" when the bucket also
// contains usage from models missing in the pricing table, so a partial sum is
// never mistaken for full coverage.
function costLabel(costUsd: number | undefined, unpricedTokens: number): string | undefined {
  if (costUsd === undefined) {
    return undefined;
  }
  return unpricedTokens > 0
    ? `≈ ${formatCostUsd(costUsd)}+（部分估算）`
    : `≈ ${formatCostUsd(costUsd)}`;
}

const triggerLabels: Record<string, string> = {
  MR_ASSIGNED_REVIEW: "MR 指派评审",
  MR_UPDATED_REVIEW: "MR 更新评审",
  ISSUE_ASSIGNED_PLAN: "Issue 规划",
  ISSUE_PLAN_REVISED: "Issue 规划修订",
  MR_FIX_PLAN: "MR 修复规划",
  MR_FIX_PLAN_REVISED: "MR 修复规划修订",
  MR_FIX_PLAN_APPROVED_IMPLEMENTATION: "MR 修复实施",
  MR_REVIEW_FOLLOWUP: "MR 评审跟进",
  MR_AUTO_FIX: "MR 自动修复",
  ISSUE_PLAN_APPROVED_IMPLEMENTATION: "Issue 规划实施",
  ISSUE_PLANNED_IMPLEMENTATION: "Issue 实施",
  CI_REBASE: "CI Rebase",
  CI_COMMITS: "CI Commits",
  SLASH_REVIEW: "/review",
  SLASH_FIX: "/fix",
  SLASH_BATCH: "/batch",
  SESSION_OPEN: "会话开启",
  SESSION_CLOSE: "会话关闭",
  SESSION_ASK: "会话提问",
  SKILL_COMMAND: "技能命令",
  MR_REVIEW_VIEW: "审查视图",
  MR_REVIEW_VIEW_COMPARE: "审查视图对比说明",
  MR_REVIEW_VIEW_HOVER: "审查视图类型信息",
  PROFILE_HARVEST: "画像收集",
  PROFILE_DEPENDENCY_SCAN: "依赖扫描",
  PROFILE_CHANGE_NOTICE: "变更须知",
};

function useEChart(option: EChartsOption | null) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ECharts | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !option) {
      return;
    }
    let cancelled = false;
    let observer: ResizeObserver | undefined;
    // echarts is loaded lazily so non-dashboard console pages never download
    // the chart bundle.
    void import("../echarts-lite.ts").then((lib) => {
      if (cancelled || !containerRef.current) {
        return;
      }
      // The empty-state branch unmounts the chart container; when data comes
      // back React mounts a NEW div, so an instance bound to the old detached
      // DOM must be disposed and re-initialized on the current container.
      if (chartRef.current && chartRef.current.getDom() !== containerRef.current) {
        chartRef.current.dispose();
        chartRef.current = null;
      }
      const chart = chartRef.current ?? lib.init(containerRef.current);
      chartRef.current = chart;
      chart.setOption({ aria: { enabled: true }, ...option }, true);
      observer = new ResizeObserver(() => chart.resize());
      observer.observe(containerRef.current);
    });
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [option]);

  useEffect(() => () => {
    chartRef.current?.dispose();
    chartRef.current = null;
  }, []);

  return containerRef;
}

const gridDefaults = { left: 8, right: 16, top: 32, bottom: 8, containLabel: true };

export function TokenUsageDashboardView({
  dashboard,
}: {
  dashboard: TokenUsageDashboard | null;
}) {
  const [breakdownPeriod, setBreakdownPeriod] = useState<PeriodKey>("day");

  if (!dashboard) {
    return <div className="empty-state">正在加载 Token 消耗数据…</div>;
  }

  return (
    <TokenUsageRangeView overview={dashboard}>
      <section className="token-dashboard" aria-label="Token 消耗与运营 Dashboard">
        <PeriodSummaryGrid dashboard={dashboard} />

        <KpiRow dashboard={dashboard} />
        <TokenTrendPanel daily={dashboard.daily} />
        <BreakdownSection period={breakdownPeriod} periods={dashboard.periods} onPeriodChange={setBreakdownPeriod} />
        <OperationsRow dashboard={dashboard} />
        <TopTasksPanel key={breakdownPeriod} period={dashboard.periods[breakdownPeriod]} periodLabel={periodLabels[breakdownPeriod]} />

        <div className="token-chart-grid">
          <TaskThroughputCard dashboard={dashboard} />
          <ActivityMixCard dashboard={dashboard} />
        </div>
      </section>
    </TokenUsageRangeView>
  );
}

const projectPeriodTokens = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

function PeriodSummaryGrid({ dashboard, project = false }: { dashboard: TokenUsageDashboard; project?: boolean }) {
  return (
    <div className="token-period-grid">
      {(Object.keys(periodLabels) as PeriodKey[]).map((period) => (
        <PeriodSummaryCard
          key={period}
          label={periodLabels[period]}
          period={dashboard.periods[period]}
          operations={dashboard.operations?.periods[period]}
          formatHeadline={project ? projectPeriodTokens.format : undefined}
        />
      ))}
    </div>
  );
}

export function ProjectUsageOverview({ dashboard, projectId }: { dashboard: TokenUsageDashboard; projectId: number }) {
  const generatedAt = dashboard.generatedAt;
  const dates = useMemo(() => recentUsageDates(30, new Date(generatedAt)), [generatedAt]);
  const [review, setReview] = useState<{ projectId: number; from: string; period: TokenUsagePeriod | null }>();
  useEffect(() => {
    const request = new AbortController();
    void fetchTokenUsageRange(dates.from, dates.to, projectId, request.signal).then(
      ({ period }) => { if (!request.signal.aborted) setReview({ projectId, from: dates.from, period }); },
      () => { if (!request.signal.aborted) setReview({ projectId, from: dates.from, period: null }); },
    );
    return () => request.abort();
  }, [dates, projectId]);
  const reviewPeriod = review?.projectId === projectId && review.from === dates.from ? review.period : undefined;
  const week = dashboard.periods.week;
  const actors = week.breakdowns.actor.map((row) => ({
    ...row, key: /^[a-z\d][a-z\d_.-]*$/i.test(row.key) ? `@${row.key}` : row.key,
  }));
  return (
    <section className="token-dashboard project-usage-overview" aria-label="项目用量概览">
      <PeriodSummaryGrid dashboard={dashboard} project />
      <div className="token-chart-grid">
        {reviewPeriod ? (
          <ReviewViewPanel parts={reviewPeriod.reviewView} generation={undefined} notGenerated={0}
            periodLabel="近 30 天" dates={dates} />
        ) : (
          <article className="token-breakdown-card">
            <header>
              <h2>审查视图 · 近 30 天</h2>
              <span className="token-card-subtitle">{dates.from} 至 {dates.to}</span>
            </header>
            <p className="token-period-empty" role={reviewPeriod === null ? "alert" : "status"}>
              {reviewPeriod === null ? "无法读取审查视图用量" : "正在读取审查视图用量…"}
            </p>
          </article>
        )}
        <BreakdownPanel mono={false} rows={actors} title="按触发者 · 本周"
          total={week.total.totalTokens} />
      </div>
      <TaskThroughputCard dashboard={dashboard} project />
      {Boolean(week.topTasks?.length) && <TopTasksPanel period={week} periodLabel="本周" projectId={projectId} />}
    </section>
  );
}

const shanghaiDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

type UsageDates = { from: string; to: string };

function recentUsageDates(days: number, today = new Date()): UsageDates {
  const first = new Date(today.getTime() - (days - 1) * 86_400_000);
  return { from: shanghaiDay.format(first), to: shanghaiDay.format(today) };
}

const rangeDimensions = [
  { id: "trigger", label: "任务类型" }, { id: "model", label: "模型" },
  { id: "agent", label: "Agent" }, { id: "actor", label: "触发者" }, { id: "project", label: "项目" },
] as const;

type UsageProps = { children: ReactNode; projectId?: number; overview?: TokenUsageDashboard | null };

export function TokenUsageRangeView(props: UsageProps) {
  return useInRouterContext() ? <LinkedUsageRange {...props} /> : <UsageRange {...props} />;
}

function LinkedUsageRange(props: UsageProps) {
  const [search, setSearch] = useSearchParams();
  const from = search.get("from") ?? "";
  const to = search.get("to") ?? "";
  const valid = /^\d{4}-\d{2}-\d{2}$/;
  const initialDates = valid.test(from) && valid.test(to) ? { from, to } : undefined;
  function syncDates(dates?: UsageDates) {
    const next = new URLSearchParams(search);
    for (const field of ["from", "to"] as const) {
      if (dates) next.set(field, dates[field]);
      else next.delete(field);
    }
    if (next.toString() !== search.toString()) setSearch(next, { replace: true });
  }
  return <UsageRange {...props} {...(initialDates && { initialDates })} syncDates={syncDates} />;
}

function UsageRange({ children, projectId, overview, initialDates, syncDates }: UsageProps & {
  initialDates?: UsageDates; syncDates?: (dates?: UsageDates) => void;
}) {
  const initialFrom = initialDates?.from;
  const initialTo = initialDates?.to;
  const [dates, setDates] = useState(() => initialDates ?? recentUsageDates(30));
  const [report, setReport] = useState<{ dates: typeof dates; usage: TokenUsageRange }>();
  const [dimension, setDimension] = useState<(typeof rangeDimensions)[number]["id"]>(projectId === undefined ? "project" : "trigger");
  const [requestState, setRequestState] = useState<
    { kind: "idle" | "loading" } | { kind: "error"; message: string }
  >({ kind: initialDates ? "loading" : "idle" });
  const pending = useRef<AbortController>();
  const loading = requestState.kind === "loading";

  const applyRange = useCallback(async (next: UsageDates, applied?: (dates: UsageDates) => void) => {
    pending.current?.abort();
    if (!next.from || !next.to || next.from > next.to) {
      setRequestState({ kind: "error", message: "请输入有效的起止日期，结束日期须等于或晚于开始日期。" });
      return;
    }
    const request = new AbortController();
    pending.current = request;
    setRequestState({ kind: "loading" });
    try {
      const usage = await fetchTokenUsageRange(next.from, next.to, projectId, request.signal);
      if (request.signal.aborted) return;
      setReport({ dates: next, usage });
      applied?.(next);
      setRequestState({ kind: "idle" });
    } catch {
      if (!request.signal.aborted) setRequestState({ kind: "error", message: "无法读取该日期范围的用量，请重试。" });
    }
  }, [projectId]);

  useEffect(() => {
    // URL navigation can change a range without remounting this report.
    // A successful local submission has already fetched these dates.
    if (initialFrom && initialTo) {
      if (report?.dates.from !== initialFrom || report.dates.to !== initialTo) {
        const linked = { from: initialFrom, to: initialTo };
        setDates(linked);
        setReport(undefined);
        void applyRange(linked);
      }
    } else {
      setReport(undefined);
      setRequestState({ kind: "idle" });
    }
    return () => pending.current?.abort();
  }, [applyRange, initialFrom, initialTo]);

  function submitRange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void applyRange(dates, syncDates);
  }

  function applyPreset(days: number) {
    const next = recentUsageDates(days);
    setDates(next);
    void applyRange(next, syncDates);
  }

  function resetRange() {
    pending.current?.abort();
    setReport(undefined);
    setRequestState({ kind: "idle" });
    syncDates?.();
  }

  const label = report && `${report.dates.from} 至 ${report.dates.to}`;
  const invalidOrder = requestState.kind === "error" && dates.from > dates.to;
  const usage = report?.usage;
  const displayed = usage ?? overview;
  const metrics = usage?.operations.range;
  const rows = usage && (dimension === "trigger"
    ? usage.byTrigger.map((row) => ({ ...row, key: triggerLabels[row.key] ?? row.key }))
    : usage.period.breakdowns[dimension]);
  const empty = usage && metrics && usage.period.total.totalTokens === 0 &&
    metrics.taskCount + metrics.completed + metrics.failed + metrics.cancelled + metrics.superseded === 0;

  return (
    <div className="token-dashboard token-range-view">
      <div className="token-range-form">
        <header>
          <div>
            <h2>{projectId === undefined ? "全局用量" : "项目用量"}</h2>
            <p>Asia/Shanghai · 起止日期均计入</p>
          </div>
          <div className="token-trend-ranges" role="group" aria-label="日期快捷范围">
            {rangeOptions.map((days) => {
              const preset = recentUsageDates(days);
              const selected = report?.dates.from === preset.from && report.dates.to === preset.to;
              return <button aria-pressed={selected} className={selected ? "active" : ""} type="button"
                key={days} onClick={() => applyPreset(days)}>{days} 日</button>;
            })}
          </div>
        </header>
        <form className="token-custom-range" onSubmit={submitRange}>
          <label>开始日期<input name="from" type="date" value={dates.from} required onChange={({ currentTarget }) => {
            const from = currentTarget.value;
            setDates((current) => ({ ...current, from }));
          }} /></label>
          <label>结束日期<input name="to" type="date" aria-invalid={invalidOrder}
            aria-describedby={invalidOrder ? "usage-range-error" : undefined} value={dates.to} required onChange={({ currentTarget }) => {
            const to = currentTarget.value;
            setDates((current) => ({ ...current, to }));
          }} /></label>
          <button className="text-button primary-button" type="submit">应用</button>
        </form>
        <div className="token-range-result">
          <p className="token-tz-note" role="status">
            {loading ? "正在读取区间用量…" : label ? <>统计范围 <strong>{label}</strong></> : "当前显示周期概览"}
          </p>
          {(report || loading) && <button className="text-button" type="button" onClick={resetRange}>返回周期概览</button>}
          {!loading && displayed && <UsageExportButton displayed={displayed} projectId={projectId} dates={report?.dates} />}
        </div>
        {requestState.kind === "error" && <p className="token-tz-note" id="usage-range-error" role="alert">{requestState.message}</p>}
      </div>
      {report && usage && rows && metrics && label ? (
        <section className="token-dashboard" aria-label="区间用量">
          {empty ? (
            <section className="token-period-card token-range-empty">
              <h2>所选日期内无用量数据</h2>
              <p>调整日期，或查看最近 30 日。</p>
              <button className="text-button" onClick={() => applyPreset(30)} type="button">查看最近 30 日</button>
            </section>
          ) : <>
            <div className="token-kpi-row" aria-label="区间指标">
              <KpiCard label="Token" value={usage.period.total.totalTokens.toLocaleString("zh-CN")} hint="按用量记录时间" />
              <KpiCard label="估算成本" hint="USD" value={costLabel(usage.period.estimatedCostUsd, usage.period.unpricedTokens)
                ?? (usage.period.total.totalTokens > 0 ? "无法估算" : "—")} />
              <KpiCard label="任务数" value={String(metrics.taskCount)} hint="按任务创建时间" />
              <KpiCard label="成功率" value={metrics.successRate === undefined ? "—" : `${(metrics.successRate * 100).toFixed(1)}%`}
                hint={`按完成时间 · 完成 ${metrics.completed} /（完成 ${metrics.completed} + 失败 ${metrics.failed}）`} />
            </div>
            <TokenTrendPanel daily={usage.daily} range={report.dates} />
            <BreakdownPanel title="用量拆分" mono={dimension === "model"} rows={rows} total={usage.period.total.totalTokens}
              listKey={`${dimension}:${report.dates.from}:${report.dates.to}`}
              projectDates={projectId === undefined && dimension === "project" ? report.dates : undefined}
              control={<label className="token-custom-range-dimension">维度
                <select value={dimension} onChange={(event) => {
                  const selected = rangeDimensions.find(({ id }) => id === event.target.value);
                  if (selected) setDimension(selected.id);
                }}>
                  {rangeDimensions.filter(({ id }) => projectId === undefined || id !== "project")
                    .map(({ id, label: option }) => <option value={id} key={id}>{option}</option>)}
                </select>
              </label>} />
            <TopTasksPanel key={label} period={{ ...usage.period, topTasks: usage.topTasks }} periodLabel="所选区间" projectId={projectId} />
          </>}
        </section>
      ) : initialDates && loading ? null : children}
    </div>
  );
}

/* ---------------------------------------------------------------- KPI row */

/**
 * The design puts a "P95 · 412K" sub-line under the average KPIs. The server
 * models several distinct states and the hint must not collapse them:
 *   - `percentiles` absent          → the period reported no per-task data
 *   - sample count 0                → no samples of THIS metric (duration is
 *                                     counted separately from tokens/cost)
 *   - `p95*` absent, samples > 0    → too few samples for a stable P95
 *   - `p95*` present                → the real figure
 */
function p95Hint(
  value: number | undefined,
  samples: number | undefined,
  format: (value: number) => string,
): string {
  if (samples === undefined) {
    return "暂无 P95 · 无统计数据";
  }
  if (samples === 0) {
    return "暂无 P95 · 无样本";
  }
  if (value === undefined) {
    return `样本不足，暂不计算 P95（${samples} 个）`;
  }
  return `P95 · ${format(value)}（${samples} 个样本）`;
}

/**
 * The design's six-up KPI strip. Every figure is derived from the token-usage
 * payload; nothing here is a placeholder.
 */
function KpiRow({ dashboard }: { dashboard: TokenUsageDashboard }) {
  const day = dashboard.periods.day;
  const ops = dashboard.operations?.periods.day;
  const total = day.total;
  const percentiles = day.percentiles;

  // `cachedInputTokens` carries two different meanings depending on the
  // provider: OpenAI reports cached input as a SUBSET of inputTokens, while
  // Anthropic's cache-read is counted SEPARATELY from input. Dividing the two
  // in a mixed-provider period yields ratios above 100%, so this reports the
  // cached volume itself and leaves the ratio to a future server-side
  // normalisation that knows each row's model.
  const cachedTokens = total.cachedInputTokens > 0 ? formatTokenCount(total.cachedInputTokens) : "—";
  // Averages divide by the number of tasks that REPORTED USAGE in this window,
  // not by the period's task count: the numerator is attributed by usage
  // timestamp while taskCount is attributed by creation, so a task created
  // yesterday and run today would otherwise divide today's tokens by zero.
  const usageSamples = percentiles?.taskSamples ?? 0;
  const avgTokens = usageSamples > 0 ? formatTokenCount(total.totalTokens / usageSamples) : "—";
  // The cost numerator covers only priced models, but the sample count covers
  // every task that reported usage. Dividing one by the other would spread a
  // partial numerator across the full denominator and systematically
  // understate per-task cost, so the average is withheld when any token in
  // the period went unpriced.
  const avgCost = usageSamples > 0 && day.estimatedCostUsd !== undefined && day.unpricedTokens === 0
    ? formatCostUsd(day.estimatedCostUsd / usageSamples)
    : "—";
  const pricedTokens = total.totalTokens - day.unpricedTokens;
  const unitCost = day.estimatedCostUsd !== undefined && pricedTokens > 0
    ? formatCostUsd(day.estimatedCostUsd / (pricedTokens / 1_000_000))
    : "—";
  const successRate = ops?.successRate !== undefined ? `${(ops.successRate * 100).toFixed(1)}%` : "—";
  const avgDuration = ops?.avgDurationMs !== undefined ? formatDuration(ops.avgDurationMs) : "—";

  return (
    <div className="token-kpi-row" aria-label="今日关键指标">
      <KpiCard label="缓存读取 token" value={cachedTokens} hint="各 provider 口径不同，未折算命中率" tone="good" />
      <KpiCard
        label="平均每任务 token"
        value={avgTokens}
        hint={p95Hint(percentiles?.p95TotalTokens, percentiles?.taskSamples, formatTokenCount)}
      />
      <KpiCard
        label="平均每任务成本"
        value={avgCost}
        hint={day.unpricedTokens > 0
          ? "部分模型无定价，均值不可比"
          : p95Hint(percentiles?.p95EstimatedCostUsd, percentiles?.taskSamples, formatCostUsd)}
      />
      <KpiCard label="单位 token 成本" value={unitCost} unit="/M" hint="加权（含缓存折价）" />
      <KpiCard
        label="任务成功率"
        value={successRate}
        hint={ops ? `完成 ${ops.completed} · 失败 ${ops.failed}` : undefined}
        tone="good"
      />
      <KpiCard
        label="平均任务时长"
        value={avgDuration}
        hint={p95Hint(percentiles?.p95DurationMs, percentiles?.durationSamples, formatDuration)}
      />
    </div>
  );
}

/** The design's second, operations-oriented KPI strip. */
function OperationsRow({ dashboard }: { dashboard: TokenUsageDashboard }) {
  const operations = dashboard.operations;
  if (!operations) {
    return null;
  }
  const day = operations.periods.day;
  const week = operations.periods.week;
  const month = operations.periods.month;
  const pct = (value?: number) => (value !== undefined ? `${(value * 100).toFixed(1)}%` : "—");

  return (
    <div className="token-kpi-row token-ops-row" aria-label="运营指标">
      <KpiCard
        label="排队中"
        value={String(operations.snapshot.pending)}
        hint="当前 PENDING 任务"
      />
      <KpiCard
        label="运行中"
        value={String(operations.snapshot.running)}
        hint="当前 RUNNING 任务"
      />
      <KpiCard
        label="今日任务数"
        value={String(day.taskCount)}
        hint={`${day.completed + day.failed + day.cancelled + day.superseded} 已终态`}
      />
      <KpiCard
        label="本周成功率"
        value={pct(week.successRate)}
        hint={`今日 ${pct(day.successRate)} · 本月 ${pct(month.successRate)}`}
        tone="good"
      />
      <KpiCard
        label="失败 / 取消"
        value={`${day.failed} / ${day.cancelled}`}
        hint={`被取代 ${day.superseded} · 进行中 ${day.active}`}
      />
      <KpiCard
        label="平均时长"
        value={day.avgDurationMs !== undefined ? formatDuration(day.avgDurationMs) : "—"}
        hint={week.avgDurationMs !== undefined ? `本周 ${formatDuration(week.avgDurationMs)}` : undefined}
      />
      <KpiCard
        label="本周 Token"
        value={formatTokenCount(dashboard.periods.week.total.totalTokens)}
        hint={costLabel(dashboard.periods.week.estimatedCostUsd, dashboard.periods.week.unpricedTokens)
          ?? "无成本估算"}
      />
    </div>
  );
}

/* ------------------------------------------------------------- top tasks */

/**
 * The design's "Top 消耗任务" table. Rows come straight from the server's
 * per-task aggregation; every optional column falls back to "—" rather than
 * borrowing a value from a neighbouring field.
 */
function TopTasksPanel({ period, periodLabel, projectId }: { period: TokenUsagePeriod; periodLabel: string; projectId?: number }) {
  const rows = period.topTasks;
  return (
    <article className="token-top-tasks">
      <header>
        <h2>Top 消耗任务 · {periodLabel}</h2>
        <span className="token-card-subtitle">按 token 降序</span>
        {projectId && <a className="token-top-ref" href={`/tasks?project=${projectId}`} target="_blank" rel="noreferrer">查看项目全部任务</a>}
      </header>
      {rows && rows.length > 0
        ? (
          <div className="token-top-scroll">
            <table className="token-top-table">
              <thead>
                <tr>
                  <th scope="col">taskId</th>
                  <th scope="col">目标</th>
                  <th scope="col">模型</th>
                  <th className="num" scope="col">token</th>
                  <th className="num" scope="col">成本</th>
                  <th className="num" scope="col">时长</th>
                  <th scope="col">状态</th>
                  <th scope="col">执行记录</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((task) => <TopTaskRow key={task.taskRef ?? task.taskId} task={task} />)}
              </tbody>
            </table>
          </div>
        )
        : <div className="token-period-empty">该周期暂无单任务消耗数据</div>}
    </article>
  );
}

function TopTaskRow({ task }: { task: TokenUsageTaskRow }) {
  const [expanded, setExpanded] = useState(false);
  const taskRef = task.taskRef && /^[a-f0-9]{64}$/.test(task.taskRef) ? task.taskRef : undefined;
  const taskHref = `/tasks?task=${encodeURIComponent(task.taskId)}${task.projectId ? `&project=${task.projectId}` : ""}`;
  const reference = task.reference
    ? (task.referenceUrl
      ? <a className="token-top-ref" href={task.referenceUrl} rel="noreferrer" target="_blank">{task.reference}</a>
      : <span className="token-top-ref">{task.reference}</span>)
    : null;
  return (
    <>
      <tr>
        <td className="token-top-id" title={task.taskId}>
          {taskRef ? <a className="token-top-ref" href={taskHref} target="_blank" rel="noreferrer">{task.taskId}</a> : task.taskId}
        </td>
        <td className="token-top-target">
          {reference}
          <span className="token-top-title" title={task.projectPath}>
            {task.title ?? task.projectPath}
          </span>
        </td>
        <td>{task.model ?? task.agent ?? "—"}</td>
        <td className="num">{formatTokenCount(task.totalTokens)}</td>
        <td className="num" title={task.unpricedTokens > 0 ? "部分模型无定价，成本为部分估算" : undefined}>
          {task.estimatedCostUsd !== undefined
            ? `${formatCostUsd(task.estimatedCostUsd)}${task.unpricedTokens > 0 ? "+" : ""}`
            : "—"}
        </td>
        <td className="num">{task.durationMs !== undefined ? formatDuration(task.durationMs) : "—"}</td>
        <td>
          {task.status
            ? <span className={`status-chip ${task.status.toLowerCase()}`}>{taskStatusLabel(task.status)}</span>
            : "—"}
        </td>
        <td>
          {taskRef ? <button className="text-button" type="button" aria-expanded={expanded}
            aria-label={`${expanded ? "收起" : "查看"}任务 ${task.taskId} 的执行记录`}
            onClick={() => setExpanded(value => !value)}>{expanded ? "收起" : "查看"}</button> : "仅汇总"}
        </td>
      </tr>
      {expanded && taskRef && <tr>
        <td colSpan={8} className="token-task-details">
          <UsageTaskDetails taskId={task.taskId} taskRef={taskRef} taskHref={taskHref} />
        </td>
      </tr>}
    </>
  );
}

function KpiCard({
  label,
  value,
  unit,
  hint,
  tone,
}: {
  label: string;
  value: string;
  unit?: string;
  hint?: string;
  tone?: "good";
}) {
  return (
    <article className={tone === "good" ? "token-kpi-card good" : "token-kpi-card"}>
      <span>{label}</span>
      <strong>
        {value}
        {unit ? <em>{unit}</em> : null}
      </strong>
      {hint && <small>{hint}</small>}
    </article>
  );
}

/* ------------------------------------------------------------ period cards */

/**
 * The design's ▲12% / ▼7% period-over-period marker.
 *
 * Direction colour is deliberately inverted relative to the usual "green is
 * up": this measures SPEND, so growth is the bad outcome (warn) and a drop is
 * the good one (ok).
 *
 * `ratio === undefined` means the server omitted it because the previous
 * period had no usage at all — there is no baseline to compare against, which
 * is NOT the same as 0% change, so it renders as "—".
 */
function PeriodDelta({ label, ratio }: { label: string; ratio?: number }) {
  if (ratio === undefined) {
    return (
      <span
        aria-label={`${label}：上一周期无用量，无环比基线`}
        className="token-delta token-delta-none"
        title={`${label}：上一周期无用量，无法计算环比`}
      >
        —
      </span>
    );
  }
  const percent = Math.abs(ratio * 100);
  // Below 0.05% the rounded figure would print "0.0%" with an arrow implying a
  // direction the data does not support, so it reads as flat instead.
  const flat = percent < 0.05;
  const up = ratio > 0;
  const direction = flat ? "基本持平" : up ? "上升" : "下降";
  const tone = flat ? "token-delta-flat" : up ? "token-delta-up" : "token-delta-down";
  return (
    <span
      aria-label={`${label}较上一周期${direction} ${percent.toFixed(1)}%`}
      className={`token-delta ${tone}`}
      title={`${label}较上一周期${direction}`}
    >
      {flat ? "" : up ? "▲" : "▼"}{percent.toFixed(percent < 10 ? 1 : 0)}%
    </span>
  );
}

function PeriodSummaryCard({
  label,
  period,
  operations,
  formatHeadline = formatTokenCount,
}: {
  label: string;
  period: TokenUsagePeriod;
  operations?: OperationsPeriodStats;
  formatHeadline?: (value: number) => string;
}) {
  const previous = period.previous;
  return (
    <article className="token-period-card">
      <header>
        <div className="token-period-title">
          <h2>{label}</h2>
          <PeriodDelta label="Token 用量" ratio={previous?.changeRatio} />
        </div>
        <span>{dateFormatter.format(new Date(period.startAt))}起 · 上海时间</span>
      </header>
      <div className="token-period-headline">
        <strong>{formatHeadline(period.total.totalTokens)}</strong>
        {period.estimatedCostUsd !== undefined && (
          <em title={period.unpricedTokens > 0
            ? `按模型定价估算，仅供参考；另有 ${formatTokenCount(period.unpricedTokens)} tokens 未识别定价，未计入`
            : "按模型定价估算，仅供参考"}
          >
            {costLabel(period.estimatedCostUsd, period.unpricedTokens)}
            {operations ? ` · ${operations.taskCount} 个任务` : ""}
          </em>
        )}
      </div>
      {previous ? (
        <p className="token-period-compare">
          上一周期 {formatTokenCount(previous.total.totalTokens)}
          {previous.estimatedCostUsd !== undefined ? ` · ${formatCostUsd(previous.estimatedCostUsd)}` : ""}
          {" · 成本环比 "}
          <PeriodDelta label="成本" ratio={previous.costChangeRatio} />
        </p>
      ) : (
        <p className="token-period-compare token-period-compare-none">暂无上一周期数据</p>
      )}
      <dl className="token-period-totals">
        <TokenTotal label="input" value={formatTokenCount(period.total.inputTokens)} />
        <TokenTotal label="output" value={formatTokenCount(period.total.outputTokens)} />
        <TokenTotal label="cached" value={formatTokenCount(period.total.cachedInputTokens)} />
      </dl>
      {operations && (
        <dl className="token-period-totals token-period-ops">
          <TokenTotal label="任务数" value={String(operations.taskCount)} />
          <TokenTotal
            label="成功率"
            value={operations.successRate !== undefined ? `${(operations.successRate * 100).toFixed(0)}%` : "—"}
          />
          <TokenTotal
            label="平均耗时"
            value={operations.avgDurationMs !== undefined ? formatDuration(operations.avgDurationMs) : "—"}
          />
        </dl>
      )}
    </article>
  );
}

/* ------------------------------------------------------------------ trend */

/**
 * Full-width trend panel matching the design's `#tk-trend`: a panel head with
 * the timezone note and a range segmented control, and a token + cost chart.
 * The chart stays on ECharts but takes every colour from `useChartTheme()`.
 */
type TrendPoint = TokenUsageDailyPoint & { endDate?: string };

/** Expand the sparse report on Shanghai calendar dates. Keep long ranges bounded. */
function usageTrendBuckets(daily: TokenUsageDailyPoint[], range: UsageDates): TrendPoint[] {
  const dayMs = 86_400_000;
  const start = Date.parse(range.from);
  const days = (Date.parse(range.to) - start) / dayMs + 1;
  const stride = Math.ceil(days / 40);
  const dayAt = (offset: number) => new Date(start + offset * dayMs).toISOString().slice(0, 10);
  const points: TrendPoint[] = Array.from({ length: Math.ceil(days / stride) }, (_, index) => ({
    date: dayAt(index * stride),
    ...(stride > 1 ? { endDate: dayAt(Math.min(days, (index + 1) * stride) - 1) } : {}),
    total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
    unpricedTokens: 0,
    taskCount: 0,
  }));
  for (const day of daily) {
    const point = points[Math.floor((Date.parse(day.date) - start) / dayMs / stride)];
    if (!point) continue;
    for (const metric of ["inputTokens", "outputTokens", "cachedInputTokens", "totalTokens"] as const) point.total[metric] += day.total[metric];
    point.taskCount += day.taskCount;
    point.unpricedTokens += day.unpricedTokens;
    if (day.estimatedCostUsd !== undefined) point.estimatedCostUsd = (point.estimatedCostUsd ?? 0) + day.estimatedCostUsd;
  }
  return points;
}

function trendPointLabel(point: TrendPoint): string {
  return point.endDate && point.endDate !== point.date ? `${point.date} 至 ${point.endDate}` : point.date;
}

function TokenTrendPanel({ daily, range }: { daily?: TokenUsageDailyPoint[]; range?: UsageDates }) {
  const chartTheme = useChartTheme();
  const [rangeDays, setRangeDays] = useState<(typeof rangeOptions)[number]>(30);
  const rangeLabel = range && `${range.from} 至 ${range.to}`;
  const points = useMemo<TrendPoint[]>(() => range ? usageTrendBuckets(daily ?? [], range) : (daily ?? []).slice(-rangeDays), [daily, rangeDays, range]);
  const rangeTotal = points.reduce((sum, point) => sum + point.total.totalTokens, 0);
  const rangeCost = points.reduce<number | undefined>(
    (sum, point) => point.estimatedCostUsd === undefined ? sum : (sum ?? 0) + point.estimatedCostUsd,
    undefined,
  );
  const rangeUnpriced = points.reduce((sum, point) => sum + (point.unpricedTokens ?? 0), 0);
  const hasCost = points.some((point) => point.estimatedCostUsd !== undefined);

  const option = useMemo<EChartsOption | null>(() => {
    if (points.length === 0) {
      return null;
    }
    return {
      color: [chartTheme.accent, chartTheme.warn],
      tooltip: {
        trigger: "axis",
        ...(range ? { confine: true, className: "token-trend-range-tooltip" } : {}),
        valueFormatter: (value: unknown) => typeof value === "number" ? formatTokenCount(value) : String(value ?? "—"),
      },
      legend: { show: false },
      grid: { ...gridDefaults, top: 16 },
      xAxis: {
        type: "category",
        boundaryGap: Boolean(range),
        data: points.map((point) => range ? trendPointLabel(point) : point.date.slice(5)),
        axisLabel: range ? {
          ...chartTheme.axisLabel, hideOverlap: true, showMinLabel: true, showMaxLabel: true,
          interval: (index: number) => index === 0 || index === points.length - 1,
          formatter: (_label: string, index: number) => {
            const point = points[index]!;
            const date = index > 0 && index === points.length - 1 ? point.endDate ?? point.date : point.date;
            return range.from.slice(0, 4) === range.to.slice(0, 4) ? date.slice(5) : date;
          },
        } : chartTheme.axisLabel,
        axisLine: { lineStyle: { color: chartTheme.splitLine.lineStyle.color } },
        axisTick: { show: false },
      },
      yAxis: [
        {
          type: "value",
          axisLabel: { ...chartTheme.axisLabel, formatter: (value: number) => formatTokenCount(value) },
          splitLine: chartTheme.splitLine,
        },
        ...(hasCost
          ? [{
            type: "value" as const,
            axisLabel: { ...chartTheme.axisLabel, formatter: (value: number) => `$${value}` },
            splitLine: { show: false },
          }]
          : []),
      ],
      series: [
        range ? {
          name: "Token",
          type: "bar",
          barWidth: "64%",
          barMaxWidth: 112,
          data: points.map((point) => point.total.totalTokens),
        } : {
          name: "Token",
          type: "line",
          smooth: true,
          showSymbol: points.length === 1,
          areaStyle: { opacity: 0.14 },
          lineStyle: { width: 2 },
          data: points.map((point) => point.total.totalTokens),
        },
        ...(hasCost
          ? [{
            name: "成本",
            type: "line" as const,
            smooth: !range,
            showSymbol: points.filter((point) => point.estimatedCostUsd !== undefined).length === 1,
            yAxisIndex: 1,
            lineStyle: { width: 2 },
            tooltip: {
              valueFormatter: (value: unknown) =>
                typeof value === "number" ? formatCostUsd(value) : "—",
            },
            data: points.map((point) => point.estimatedCostUsd === undefined ? null : Number(point.estimatedCostUsd.toFixed(4))),
          }]
          : []),
      ],
    };
  }, [points, hasCost, chartTheme, range]);
  const chartRef = useEChart(option);
  const Details = range ? "details" : "div";

  return (
    <article className="token-trend-card token-trend-panel">
      <header>
        <div>
          <h2>Token 与成本趋势</h2>
          <span className="token-tz-note">
            {rangeLabel ?? <>统计时区 Asia/Shanghai · 近 {rangeDays} 天共 {formatTokenCount(rangeTotal)} tokens
              {rangeCost !== undefined && ` · ${costLabel(rangeCost, rangeUnpriced)}`}</>}
          </span>
        </div>
        {!rangeLabel && <RangeTabs value={rangeDays} onChange={setRangeDays} />}
      </header>
      {rangeTotal > 0
        ? (
          <div className="token-card-body">
            <div aria-hidden="true" className="token-chart token-chart-wide" ref={chartRef} />
            <div className="token-legend">
              <span>
                <i aria-hidden="true" style={{ backgroundColor: chartTheme.accent }} />
                {range ? (hasCost ? "Token（左轴）" : "Token") : "token 消耗"}
              </span>
              {hasCost ? (
                <span>
                  <i aria-hidden="true" style={{ backgroundColor: chartTheme.warn }} />
                  {range ? "估算成本 USD（右轴）" : "成本（USD）"}
                </span>
              ) : null}
            </div>
            <Details className={range ? "token-range-data" : "sr-only-table"}>
              {range && <summary>查看趋势数据</summary>}
              <table>
                <caption>{rangeLabel ?? `近 ${rangeDays} 天`} Token 消耗</caption>
                <thead>
                  <tr><th scope="col">日期</th><th scope="col">Token</th>
                    <th scope="col">{points[0]?.endDate ? "日任务数合计" : "任务数"}</th><th scope="col">预估成本</th></tr>
                </thead>
                <tbody>
                  {points.map((point) => (
                    <tr key={point.date}>
                      <th scope="row">{trendPointLabel(point)}</th>
                      <td>{range ? point.total.totalTokens.toLocaleString("zh-CN") : formatTokenCount(point.total.totalTokens)}</td>
                      <td>{point.taskCount}</td>
                      <td>{range ? costLabel(point.estimatedCostUsd, point.unpricedTokens)
                        ?? (point.total.totalTokens > 0 ? "无法估算" : "—")
                        : point.estimatedCostUsd !== undefined ? formatCostUsd(point.estimatedCostUsd) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Details>
          </div>
        )
        : <div className="token-period-empty">{rangeLabel ?? `近 ${rangeDays} 天`}暂无 Token 消耗</div>}
    </article>
  );
}

/* -------------------------------------------------------------- breakdowns */

/**
 * Design IA: project + actor side by side as the primary breakdown, with the
 * model/agent split demoted into a collapsed `<details>` because agent
 * switching is not yet available. The period switch is lifted here so both
 * halves stay on the same window.
 */
function BreakdownSection({
  period,
  periods,
  onPeriodChange,
}: {
  period: PeriodKey;
  periods: TokenUsageDashboard["periods"];
  onPeriodChange: (period: PeriodKey) => void;
}) {
  const current = periods[period];
  const total = current.total.totalTokens;

  return (
    <section className="token-breakdown-section" aria-label="Token 维度统计">
      <div className="token-breakdown-head">
        <p className="sec-title">Token 维度统计</p>
        <div className="token-trend-ranges" role="group" aria-label="统计周期">
          {(Object.keys(periodLabels) as PeriodKey[]).map((option) => (
            <TabButton
              active={period === option}
              key={option}
              label={periodLabels[option]}
              onClick={() => onPeriodChange(option)}
            />
          ))}
        </div>
      </div>
      <div className="token-chart-grid">
        {primaryDimensions.map((dimension) => (
          <BreakdownPanel
            key={dimension.id}
            listKey={period}
            mono={dimension.mono}
            rows={current.breakdowns?.[dimension.id] ?? []}
            title={`${dimension.title} · ${periodLabels[period]}`}
            total={total}
          />
        ))}
      </div>
      <ReviewViewPanel
        generation={current.reviewViewGeneration}
        notGenerated={current.reviewViewNotGenerated ?? 0}
        parts={current.reviewView}
        periodLabel={periodLabels[period]}
      />
      <details className="token-secondary">
        <summary>
          <h3>按模型 / 按 Agent</h3>
          <span className="token-secondary-note">当前默认 codex，切换能力尚未开放 · 数据留作未来对比</span>
        </summary>
        <div className="token-secondary-body">
          {secondaryDimensions.map((dimension) => (
            <div key={dimension.id}>
              <h4>{dimension.title} · {periodLabels[period]}</h4>
              <BreakdownRows key={period} mono={dimension.mono} rows={current.breakdowns?.[dimension.id] ?? []} total={total} />
            </div>
          ))}
        </div>
      </details>
    </section>
  );
}

const reviewViewParts: Array<{ id: ReviewViewUsagePart; label: string }> = [
  { id: "generate", label: "视图生成" },
  { id: "autoCompare", label: "自动对比" },
  { id: "manualCompare", label: "手动对比" },
];

/**
 * review-view-design §15.4: the review view's tokens in three parts — building
 * views, their automatic comparison round, explanations asked for by hand.
 * Shares are of the three together; servers before C1 send no split.
 */
const reviewViewGenerationRows: Array<{ id: "immediate" | "open" | "regenerate" | "neverOpened"; label: string }> = [
  { id: "immediate", label: "立即生成" },
  { id: "open", label: "打开时生成" },
  { id: "regenerate", label: "重新生成" },
  { id: "neverOpened", label: "其中生成后从未打开" },
];

/**
 * review-view-design §20.8: what started each view run, and the tokens spent
 * on views nobody opened before they ended. Exported for the UI test.
 */
export function reviewViewGenerationLines(
  generation: TokenUsagePeriod["reviewViewGeneration"],
): Array<{ id: string; label: string; tokens: number; taskCount: number }> | null {
  if (!generation) return null;
  const total = generation.immediate.total.totalTokens + generation.open.total.totalTokens + generation.regenerate.total.totalTokens;
  if (total <= 0) return null;
  return reviewViewGenerationRows.map(({ id, label }) => ({
    id,
    label,
    tokens: generation[id].total.totalTokens,
    taskCount: generation[id].taskCount,
  }));
}

function ReviewViewPanel({
  parts,
  generation,
  notGenerated,
  periodLabel,
  dates,
}: {
  parts: TokenUsagePeriod["reviewView"];
  generation: TokenUsagePeriod["reviewViewGeneration"];
  notGenerated: number;
  periodLabel: string;
  dates?: UsageDates;
}) {
  if (!parts) return null;
  const generationLines = reviewViewGenerationLines(generation);
  const generationMax = Math.max(...(generationLines ?? []).map((line) => line.tokens), 1);
  const total = reviewViewParts.reduce((sum, part) => sum + parts[part.id].total.totalTokens, 0);
  const max = Math.max(...reviewViewParts.map((part) => parts[part.id].total.totalTokens), 1);
  return (
    <article className="token-breakdown-card token-review-view-card">
      <header>
        <h2>审查视图 · {periodLabel}</h2>
        <span className="token-card-subtitle">
          {dates ? `${dates.from} 至 ${dates.to}` : `合计 ${formatTokenCount(total)}`}
        </span>
      </header>
      <div className="token-card-body">
        <ul className="token-rows">
          {reviewViewParts.map(({ id, label }) => {
            const part = parts[id];
            return (
              <li key={id}>
                <span className="token-row-label">{label}</span>
                <span aria-hidden="true" className="token-row-bar">
                  <i style={{ width: `${part.total.totalTokens > 0 ? Math.max(2, part.total.totalTokens / max * 100) : 0}%` }} />
                </span>
                <span className="token-row-amt">
                  {formatTokenCount(part.total.totalTokens)} · {part.taskCount} 个任务
                </span>
                <span className="token-row-pct">{total > 0 ? percentage(part.total.totalTokens, total) : "—"}</span>
              </li>
            );
          })}
        </ul>
        {generationLines ? (
          <>
            <h3 className="token-subhead">视图任务 · 按生成方式</h3>
            <ul className="token-rows" data-testid="review-view-generation">
              {generationLines.map((line) => (
                <li className={line.id === "neverOpened" ? "token-row-waste" : undefined} key={line.id}>
                  <span className="token-row-label">{line.label}</span>
                  <span aria-hidden="true" className="token-row-bar">
                    <i style={{ width: `${line.tokens > 0 ? Math.max(2, line.tokens / generationMax * 100) : 0}%` }} />
                  </span>
                  <span className="token-row-amt">
                    {formatTokenCount(line.tokens)} · {line.taskCount} 个任务
                  </span>
                  <span className="token-row-pct" />
                </li>
              ))}
            </ul>
            <p className="token-card-note">
              「从未打开」只统计开始记录打开之后生成、且 MR 已关闭或已被新提交取代的视图。
              {notGenerated > 0 ? `另有 ${notGenerated} 个视图因从未打开而未生成，没有花 token。` : ""}
            </p>
          </>
        ) : notGenerated > 0 ? (
          // A window with no generation spend can still have views that ended unopened (§20.4).
          <p className="token-card-note" data-testid="review-view-not-generated">
            {`${notGenerated} 个视图因从未打开而未生成，没有花 token。`}
          </p>
        ) : null}
      </div>
    </article>
  );
}

const inlineBreakdownRows = 8;

function BreakdownPanel({
  control,
  listKey,
  mono,
  rows,
  title,
  projectDates,
  total,
}: {
  mono: boolean;
  rows: TokenUsageBreakdownRow[];
  title: string;
  control?: ReactNode;
  listKey?: string;
  projectDates?: UsageDates;
  total: number;
}) {
  return (
    <article className="token-breakdown-card">
      <header>
        <h2>{title}{control && rows.length > inlineBreakdownRows && <span className="token-card-subtitle"> · {rows.length} 项</span>}</h2>
        {control ?? <span className="token-card-subtitle">{rows.length} 项</span>}
      </header>
      <div className="token-card-body">
        <BreakdownRows key={listKey} mono={mono} rows={rows} total={total} projectDates={projectDates} />
      </div>
    </article>
  );
}

/** The design's `.tk-rows`: label · proportional bar · amount · percentage. */
function BreakdownRows({ mono, rows, total, projectDates }: {
  mono: boolean; rows: TokenUsageBreakdownRow[]; total: number; projectDates?: UsageDates;
}) {
  if (total <= 0 || rows.length === 0) {
    return <div className="token-period-empty">该周期暂无 Token 消耗</div>;
  }
  const scrollable = rows.length > inlineBreakdownRows;
  const query = projectDates && new URLSearchParams(projectDates);
  const paths = new Set<string>();
  const repeatedPaths = new Set<string>();
  let max = 1;
  for (const row of rows) {
    max = Math.max(max, row.totalTokens);
    if (query) {
      if (paths.has(row.key)) repeatedPaths.add(row.key);
      paths.add(row.key);
    }
  }
  return (
    <ul className="token-rows" tabIndex={scrollable ? 0 : undefined}>
      {rows.map((row) => (
        <li key={row.projectId === undefined ? row.key : `project:${row.projectId}`}>
          {query && row.projectId !== undefined ? (
            <Link className="token-project-usage-link" to={`/profile/${row.projectId}/usage?${query}`}
              aria-label={`查看项目用量：${row.key}（#${row.projectId}）`}>
              <BreakdownLabel mono={mono} value={row.key} />
              {repeatedPaths.has(row.key) && <small>#{row.projectId}</small>}
            </Link>
          ) : <BreakdownLabel mono={mono} value={row.key} />}
          <span aria-hidden="true" className="token-row-bar">
            <i style={{ width: `${Math.max(2, row.totalTokens / max * 100)}%` }} />
          </span>
          <span className="token-row-amt">
            {formatTokenCount(row.totalTokens)}
            {row.estimatedCostUsd !== undefined ? ` · ${formatCostUsd(row.estimatedCostUsd)}` : ""}
          </span>
          <span className="token-row-pct">{percentage(row.totalTokens, total)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Project keys are full namespace paths that share a long prefix
 * (`demo/platform/…`), so plain right-truncation cuts away the only
 * part that tells two rows apart. Split off the last segment and let only the
 * namespace shrink, so the repository name always stays legible.
 */
function BreakdownLabel({ mono, value }: { mono: boolean; value: string }) {
  const className = mono ? "token-row-label token-row-label-mono" : "token-row-label";
  const cut = value.lastIndexOf("/");
  if (cut < 0) {
    return <span className={className} title={value}>{value}</span>;
  }
  return (
    <span className={className} title={value}>
      <span className="token-row-label-ns">{value.slice(0, cut + 1)}</span>
      <span className="token-row-label-leaf">{value.slice(cut + 1)}</span>
    </span>
  );
}

/* -------------------------------------------------------------- throughput */

function TaskThroughputCard({ dashboard, project = false }: { dashboard: TokenUsageDashboard; project?: boolean }) {
  const chartTheme = useChartTheme();
  const [rangeDays, setRangeDays] = useState<(typeof rangeOptions)[number]>(7);
  const points = useMemo(
    () => (dashboard.operations?.daily ?? []).slice(-rangeDays),
    [dashboard.operations, rangeDays],
  );
  const rangeTotal = points.reduce((sum, point) => sum + point.total, 0);

  const option = useMemo<EChartsOption | null>(() => {
    if (points.length === 0) {
      return null;
    }
    return {
      color: chartTheme.throughput,
      tooltip: { trigger: "axis", confine: true },
      legend: { top: 0, textStyle: chartTheme.axisLabel },
      grid: gridDefaults,
      xAxis: {
        type: "category",
        data: points.map((point) => point.date.slice(5)),
        axisLabel: chartTheme.axisLabel,
        axisLine: { lineStyle: { color: chartTheme.splitLine.lineStyle.color } },
        axisTick: { show: false },
      },
      yAxis: {
        type: "value",
        minInterval: 1,
        axisLabel: chartTheme.axisLabel,
        splitLine: chartTheme.splitLine,
      },
      series: [
        { name: "完成", type: "bar", stack: "tasks", data: points.map((point) => point.completed) },
        { name: "失败", type: "bar", stack: "tasks", data: points.map((point) => point.failed) },
        { name: "其他", type: "bar", stack: "tasks", data: points.map((point) => point.other) },
      ],
    };
  }, [points, chartTheme]);
  const chartRef = useEChart(option);

  return (
    <article className="token-trend-card">
      <header>
        <div>
          <h2>{project ? "本项目的任务数与成败" : "任务吞吐"}</h2>
          <span>近 {rangeDays} 天共 {rangeTotal} 个任务（已结束的按结束日期，未结束的按创建日期）</span>
        </div>
        <RangeTabs value={rangeDays} onChange={setRangeDays} />
      </header>
      {rangeTotal > 0
        ? (
          <div className="token-card-body">
            <div aria-hidden="true" className="token-chart" ref={chartRef} />
            <div className="sr-only-table">
              <table>
                <caption>近 {rangeDays} 天每日任务吞吐</caption>
                <thead>
                  <tr><th scope="col">日期</th><th scope="col">完成</th><th scope="col">失败</th><th scope="col">其他</th><th scope="col">合计</th></tr>
                </thead>
                <tbody>
                  {points.map((point) => (
                    <tr key={point.date}>
                      <th scope="row">{point.date}</th>
                      <td>{point.completed}</td>
                      <td>{point.failed}</td>
                      <td>{point.other}</td>
                      <td>{point.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
        : <div className="token-period-empty">近 {rangeDays} 天暂无任务</div>}
    </article>
  );
}

function ActivityMixCard({ dashboard }: { dashboard: TokenUsageDashboard }) {
  const chartTheme = useChartTheme();
  const operations = dashboard.operations;
  const [mode, setMode] = useState<"triggers" | "statuses" | "agents">("triggers");
  const rows = useMemo(() => {
    if (!operations) {
      return [];
    }
    const source = operations[mode];
    return source.map(({ key, count }) => ({
      name: mode === "triggers"
        ? triggerLabels[key] ?? key
        : mode === "statuses"
          ? taskStatusLabel(key as Task["status"])
          : key,
      value: count,
    }));
  }, [operations, mode]);
  const total = rows.reduce((sum, row) => sum + row.value, 0);

  const option = useMemo<EChartsOption | null>(() => {
    if (rows.length === 0) {
      return null;
    }
    return {
      color: chartTheme.palette,
      tooltip: {
        trigger: "item",
        formatter: (params: unknown) => {
          const item = params as { name: string; value: number; percent: number };
          return `${item.name}<br/>${item.value} 个任务 · ${item.percent.toFixed(1)}%`;
        },
      },
      legend: {
        orient: "vertical",
        right: 0,
        top: "middle",
        type: "scroll",
        textStyle: { ...chartTheme.axisLabel, width: 120, overflow: "truncate" as const },
      },
      series: [{
        type: "pie",
        radius: ["45%", "72%"],
        center: ["32%", "50%"],
        avoidLabelOverlap: true,
        label: { show: false },
        data: rows,
      }],
    };
  }, [rows, chartTheme]);
  const chartRef = useEChart(option);

  const modeLabels = { triggers: "按触发类型", statuses: "按任务状态", agents: "按 Agent" } as const;

  return (
    <article className="token-breakdown-card">
      <header>
        <div>
          <h2>任务构成</h2>
          <span className="token-card-subtitle">近 30 天 · 共 {total} 个任务</span>
        </div>
        <div className="token-trend-ranges" role="group" aria-label="任务构成维度">
          {(Object.keys(modeLabels) as Array<keyof typeof modeLabels>).map((option) => (
            <TabButton
              active={mode === option}
              key={option}
              label={modeLabels[option]}
              onClick={() => setMode(option)}
            />
          ))}
        </div>
      </header>
      {total > 0
        ? (
          <div className="token-card-body">
            <div aria-hidden="true" className="token-chart" ref={chartRef} />
            <ul className="sr-only-table">
              {rows.map((item) => (
                <li key={item.name}>{item.name}: {item.value} 个任务（{percentage(item.value, total)}）</li>
              ))}
            </ul>
          </div>
        )
        : <div className="token-period-empty">近 30 天暂无任务</div>}
    </article>
  );
}

function RangeTabs({
  value,
  onChange,
}: {
  value: (typeof rangeOptions)[number];
  onChange: (value: (typeof rangeOptions)[number]) => void;
}) {
  return (
    <div className="token-trend-ranges" role="group" aria-label="时间范围">
      {rangeOptions.map((option) => (
        <TabButton
          active={value === option}
          key={option}
          label={`${option} 天`}
          onClick={() => onChange(option)}
        />
      ))}
    </div>
  );
}

function TabButton({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <button
      aria-pressed={active}
      className={active ? "active" : undefined}
      onClick={onClick}
      type="button"
    >
      {label}
    </button>
  );
}

function TokenTotal({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function percentage(value: number, total: number): string {
  return `${(value / total * 100).toFixed(1)}%`;
}
