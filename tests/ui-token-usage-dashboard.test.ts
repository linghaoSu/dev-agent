import { createRequire } from "node:module";

import { afterEach, describe, expect, it, vi } from "vitest";

import { TokenUsageDashboardView } from "../apps/web/src/App.tsx";
import { fetchTokenUsageExport, fetchTokenUsageTask } from "../apps/web/src/api.ts";
import type { TokenUsageBreakdownRow, TokenUsageDashboard, TokenUsageOperations } from "../apps/web/src/api.ts";
import { formatTokenCount } from "../apps/web/src/components/shared.ts";
import { reviewViewGenerationLines } from "../apps/web/src/views/TokenUsageDashboardView.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

describe("token usage dashboard UI", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("links only retained tasks, keeps project identity and never renders receipt references", () => {
    const data = dashboard({ totalTokens: 19, rows: [] });
    const taskRef = "a".repeat(64);
    data.periods.day.topTasks = [
      { ...row("recent", 18), taskId: "task-1", projectPath: "sample/app", projectId: 7, taskRef },
      { ...row("legacy", 1), taskId: "legacy", projectPath: "sample/app" },
    ];
    const html = renderToStaticMarkup(createElement(TokenUsageDashboardView, { dashboard: data }));
    expect(html).toContain('href="/tasks?task=task-1&amp;project=7"');
    expect(html).toContain("查看任务 task-1 的执行记录");
    expect(html).toContain("仅汇总");
    expect(html).not.toContain("/tasks?task=legacy");
    expect(html).not.toContain(taskRef);
    expect(html).toContain("导出 JSON");
  });

  it("only exports a freshly authorized report matching the displayed project, dates and values", async () => {
    const shown = dashboard({ totalTokens: 19, rows: [] });
    for (const period of Object.values(shown.periods)) {
      period.previous = { startAt: "2026-07-21T16:00:00Z", endAt: "2026-07-21T16:30:00Z", total: period.total };
    }
    const fresh = structuredClone(shown);
    fresh.generatedAt = "2026-07-22T16:30:01.000Z";
    for (const period of Object.values(fresh.periods)) period.previous!.endAt = "2026-07-21T16:30:01Z";
    const changed = structuredClone(fresh);
    changed.periods.day.previous!.total = { ...shown.periods.day.total, totalTokens: 20 };
    const { signal } = new AbortController();
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(fresh))
      .mockResolvedValueOnce(Response.json(changed))
      .mockResolvedValueOnce(Response.json(dashboard({ totalTokens: 0, rows: [] })))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const file = await fetchTokenUsageExport(shown, signal, 7);
    expect(fetch).toHaveBeenNthCalledWith(1, "/api/token-usage?projectId=7&download=json",
      expect.objectContaining({ credentials: "same-origin", cache: "no-store", signal }));
    expect(JSON.parse(await file!.text())).toEqual(fresh);
    expect(await fetchTokenUsageExport(shown, signal, 7)).toBeNull();
    const dates = { from: "2026-07-20", to: "2026-07-23" };
    expect(await fetchTokenUsageExport(shown, signal, 7, dates)).toBeNull();
    expect(fetch).toHaveBeenNthCalledWith(3, "/api/token-usage?from=2026-07-20&to=2026-07-23&projectId=7&download=json",
      expect.objectContaining({ signal }));
    await expect(fetchTokenUsageExport(shown, signal)).rejects.toMatchObject({ status: 403 });
  });

  it("rejects a mismatched task receipt and suppresses server error details", async () => {
    const { signal } = new AbortController();
    const taskRef = "f".repeat(64);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ taskRef: "a".repeat(64), scope: "retained_codex_responses_receipts" }))
      .mockResolvedValueOnce(new Response("private-error", { status: 404 }));
    await expect(fetchTokenUsageTask("task-1", taskRef, signal)).rejects.toThrow("无法核对执行记录");
    await expect(fetchTokenUsageTask("task-1", taskRef, signal)).rejects.toThrow("无法读取执行记录");
  });

  it("renders KPI snapshot, Shanghai periods, compact totals, breakdown rows, and cost estimates", () => {
    const html = renderToStaticMarkup(createElement(TokenUsageDashboardView, {
      dashboard: dashboard({
        totalTokens: 1_250_000,
        estimatedCostUsd: 4.2,
        rows: [
          row("group/alpha", 875_000, 2.9),
          row("group/beta", 375_000, 1.3),
        ],
      }),
    }));

    expect(html).toContain("今日");
    expect(html).toContain("本周");
    expect(html).toContain("本月");
    expect(html).toContain("上海时间");
    expect(html).toContain("1.25M");
    expect(html).toContain("group/alpha");
    expect(html).toContain("group/beta");
    expect(html).toContain("70.0%");
    expect(html).toContain("30.0%");
    expect(html).toContain("$4.20");
    expect(html).toContain("排队中");
    expect(html).toContain("运行中");
    expect(html).toContain("本周成功率");
    expect(html).toContain("80.0%");
    expect(html).toContain("Token 与成本趋势");
    expect(html).toContain("任务吞吐");
    expect(html).toContain("Token 维度统计");
    expect(html).toContain("任务构成");
    expect(html).toContain("按模型");
    expect(html).toContain("按触发者");
    expect(html).toContain("按任务状态");
  });

  it("renders loading and zero states without invalid values", () => {
    const loading = renderToStaticMarkup(createElement(TokenUsageDashboardView, { dashboard: null }));
    const empty = renderToStaticMarkup(createElement(TokenUsageDashboardView, {
      dashboard: dashboard({ totalTokens: 0, rows: [] }),
    }));

    expect(loading).toContain("正在加载");
    expect(empty).toContain("该周期暂无 Token 消耗");
    expect(empty).toContain("暂无 Token 消耗");
    expect(empty).not.toContain("NaN");
    expect(empty).not.toContain("Infinity");
  });

  it("formats token counts with compact units", () => {
    expect(formatTokenCount(950)).toBe("950");
    expect(formatTokenCount(1_500)).toBe("1.5k");
    expect(formatTokenCount(12_340)).toBe("12.3k");
    expect(formatTokenCount(2_500_000)).toBe("2.5M");
    expect(formatTokenCount(3_100_000_000)).toBe("3.1B");
    // Boundary values promote to the next unit instead of rendering 1000k/1000M.
    expect(formatTokenCount(999_999)).toBe("1M");
    expect(formatTokenCount(999_999_999)).toBe("1B");
    expect(formatTokenCount(-999_999)).toBe("-1M");
  });
});

function row(key: string, totalTokens: number, estimatedCostUsd?: number): TokenUsageBreakdownRow {
  return {
    key,
    inputTokens: totalTokens,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens,
    unpricedTokens: 0,
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
  };
}

function operations(taskCount: number): TokenUsageOperations {
  const stats = {
    taskCount,
    completed: taskCount > 0 ? 4 : 0,
    failed: taskCount > 0 ? 1 : 0,
    cancelled: 0,
    superseded: 0,
    active: 0,
    durationSamples: taskCount > 0 ? 5 : 0,
    ...(taskCount > 0 ? { successRate: 0.8, avgDurationMs: 92_000 } : {}),
  };
  return {
    snapshot: { pending: taskCount > 0 ? 2 : 0, running: taskCount > 0 ? 1 : 0 },
    periods: { day: stats, week: stats, month: stats },
    triggers: taskCount > 0 ? [{ key: "MR_ASSIGNED_REVIEW", count: taskCount }] : [],
    agents: taskCount > 0 ? [{ key: "codex", count: taskCount }] : [],
    statuses: taskCount > 0 ? [{ key: "COMPLETED", count: taskCount }] : [],
    daily: [
      { date: "2026-07-22", completed: taskCount > 0 ? 4 : 0, failed: taskCount > 0 ? 1 : 0, other: 0, total: taskCount > 0 ? 5 : 0 },
    ],
  };
}

function dashboard({
  rows,
  totalTokens,
  estimatedCostUsd,
}: { rows: TokenUsageBreakdownRow[]; totalTokens: number; estimatedCostUsd?: number }): TokenUsageDashboard {
  const period = {
    startAt: "2026-07-22T16:00:00.000Z",
    total: { inputTokens: totalTokens, outputTokens: 0, cachedInputTokens: 0, totalTokens },
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    unpricedTokens: 0,
    projects: rows.map(({ key, estimatedCostUsd: _cost, unpricedTokens: _unpriced, ...totals }) => ({ projectPath: key, ...totals })),
    breakdowns: { project: rows, model: rows, agent: rows, actor: rows },
  };
  return {
    generatedAt: "2026-07-22T16:30:00.000Z",
    timeZone: "Asia/Shanghai",
    periods: { day: period, week: period, month: period },
    daily: [
      {
        date: "2026-07-22",
        total: { inputTokens: totalTokens, outputTokens: 0, cachedInputTokens: 0, totalTokens },
        ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
        unpricedTokens: 0,
        taskCount: totalTokens > 0 ? 2 : 0,
      },
      {
        date: "2026-07-23",
        total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
        unpricedTokens: 0,
        taskCount: 0,
      },
    ],
    operations: operations(totalTokens > 0 ? 5 : 0),
  };
}

describe("review view generation split (review-view-design §20.8)", () => {
  const part = (totalTokens: number, taskCount: number) => ({
    total: { inputTokens: totalTokens, outputTokens: 0, cachedInputTokens: 0, totalTokens },
    taskCount,
  });

  it("is hidden for older servers and for a period without view runs", () => {
    expect(reviewViewGenerationLines(undefined)).toBeNull();
    expect(reviewViewGenerationLines({ immediate: part(0, 0), open: part(0, 0), regenerate: part(0, 0), neverOpened: part(0, 0) })).toBeNull();
  });

  it("lists the three ways a run starts, then the never-opened share", () => {
    expect(reviewViewGenerationLines({ immediate: part(5_000, 3), open: part(1_000, 1), regenerate: part(0, 0), neverOpened: part(2_000, 2) }))
      .toEqual([
        { id: "immediate", label: "立即生成", tokens: 5_000, taskCount: 3 },
        { id: "open", label: "打开时生成", tokens: 1_000, taskCount: 1 },
        { id: "regenerate", label: "重新生成", tokens: 0, taskCount: 0 },
        { id: "neverOpened", label: "其中生成后从未打开", tokens: 2_000, taskCount: 2 },
      ]);
  });
});
