import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import {
  estimateCostUsd,
  getTokenUsageDashboard,
  getTokenUsageRange,
  parseShanghaiUsageRange,
  shanghaiPeriodStarts,
  shanghaiPreviousPeriodStart,
} from "../apps/server/src/token-usage-dashboard.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { REVIEW_VIEW_COMPARE_TOKEN_PHASE, tokenUsagePhaseLog } from "../packages/shared/src/index.ts";

describe("token usage dashboard", () => {
  it("includes both Shanghai date boundaries and keeps usage and task outcome clocks distinct", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime("2026-07-22T15:50:00.000Z");
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      await addUsage(store, task.id, "2026-07-22T15:59:59.999Z", "before", 1);
      await addUsage(store, task.id, "2026-07-22T16:00:00.000Z", "first", 10);
      await addUsage(store, task.id, "2026-07-23T15:59:59.999Z", "last", 20);
      await addUsage(store, task.id, "2026-07-23T16:00:00.000Z", "after", 2);
      await store.updateTask(task.id, { status: "COMPLETED", completedAt: "2026-07-23T15:59:59.999Z" });

      const report = await getTokenUsageRange(store, parseShanghaiUsageRange("2026-07-23", "2026-07-23")!);

      expect(report.period.total.totalTokens).toBe(30);
      expect(report.daily).toMatchObject([{ date: "2026-07-23", total: { totalTokens: 30 } }]);
      expect(report.topTasks).toMatchObject([{ taskId: task.id, totalTokens: 30 }]);
      expect(report.byTrigger).toMatchObject([{ key: task.trigger, totalTokens: 30, taskCount: 0 }]);
      expect(report.period.breakdowns.project).toMatchObject([{ key: "group/alpha", totalTokens: 30, taskCount: 0 }]);
      expect(report.operations.range).toMatchObject({ taskCount: 0, completed: 1, failed: 0, successRate: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps reused project paths separate and combines renamed paths by GitLab project ID", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const [oldPath, newPath, reusedPath] = await Promise.all(([
        [17, "group/shared", 11],
        [17, "group/renamed", 12],
        [28, "group/shared", 13],
      ] as const).map(([id, path, iid]) => store.createTask({
        trigger: "ISSUE_PLAN_REVISED",
        project: { id, pathWithNamespace: path },
        issue: { iid },
        agent: "codex",
        payload: {},
      })));
      await addUsage(store, oldPath!.id, "2026-07-23T01:00:00Z", "old", 10);
      await addUsage(store, newPath!.id, "2026-07-23T02:00:00Z", "new", 20);
      await addUsage(store, reusedPath!.id, "2026-07-23T03:00:00Z", "reused", 7);

      const report = await getTokenUsageRange(store, parseShanghaiUsageRange("2026-07-23", "2026-07-23")!);
      expect(report.period.breakdowns.project).toMatchObject([
        { projectId: 17, key: "group/renamed", totalTokens: 30 },
        { projectId: 28, key: "group/shared", totalTokens: 7 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts new tasks in breakdowns before any usage is recorded", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime("2026-07-23T01:00:00.000Z");
      const store = new InMemoryStore();
      const task = await createTask(store, "group/queued");
      const report = await getTokenUsageRange(store, parseShanghaiUsageRange("2026-07-23", "2026-07-23")!);
      expect(report.byTrigger).toMatchObject([{ key: task.trigger, totalTokens: 0, taskCount: 1 }]);
      expect(report.period.breakdowns.project).toMatchObject([{ key: "group/queued", totalTokens: 0, taskCount: 1 }]);
      expect(report.operations.range.taskCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["2026-02-29", "2026-03-02"],
    ["2026-07-24", "2026-07-23"],
    ["2026-07-23T00:00:00Z", "2026-07-24"],
    ["2026-07-23", undefined],
  ])("rejects an invalid Shanghai range from %s to %s", (from, to) => {
    expect(parseShanghaiUsageRange(from, to)).toBeUndefined();
  });

  it("switches day, week, and month at Shanghai midnight", () => {
    expect(shanghaiPeriodStarts(new Date("2026-07-22T15:59:59.000Z")).day.toISOString())
      .toBe("2026-07-21T16:00:00.000Z");
    expect(shanghaiPeriodStarts(new Date("2026-07-22T16:00:00.000Z")).day.toISOString())
      .toBe("2026-07-22T16:00:00.000Z");
    expect(shanghaiPeriodStarts(new Date("2026-07-26T16:00:00.000Z")).week.toISOString())
      .toBe("2026-07-26T16:00:00.000Z");
    expect(shanghaiPeriodStarts(new Date("2026-07-31T16:00:00.000Z")).month.toISOString())
      .toBe("2026-07-31T16:00:00.000Z");
  });

  it("aggregates projects and counts only context-reuse increments", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const previous = await createTask(store, "group/alpha");
      const current = await createTask(store, "group/alpha", previous.id);
      const additional = await createTask(store, "group/alpha");
      const beta = await createTask(store, "group/beta");

      await addUsage(store, previous.id, "2026-07-22T15:50:00.000Z", "session-1", 100);
      await addUsage(store, current.id, "2026-07-22T16:10:00.000Z", "session-1", 150);
      await addUsage(store, additional.id, "2026-07-22T16:15:00.000Z", "session-2", 20);
      await addUsage(store, beta.id, "2026-07-22T16:20:00.000Z", "session-3", 30);

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"));

      expect(dashboard.timeZone).toBe("Asia/Shanghai");
      expect(dashboard.periods.day.total.totalTokens).toBe(100);
      expect(dashboard.periods.day.projects.map(({ projectPath, totalTokens }) => [projectPath, totalTokens]))
        .toEqual([["group/alpha", 70], ["group/beta", 30]]);
      expect(dashboard.periods.week.total.totalTokens).toBe(200);
      expect(dashboard.periods.month.total.totalTokens).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never records usage for a private task during ingestion or startup backfill", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const privateTask = await createTask(store, "group/hidden");
      privateTask.privateReviewQuestion = true;
      const other = await createTask(store, "group/ordinary");
      const date = "2026-07-22T02:00:00.000Z";
      await addUsage(store, privateTask.id, date, "private-frame", 90);
      await addUsage(store, other.id, date, "ordinary-frame", 20);

      expect(await store.backfillTokenUsage()).toBe(0);
      expect(await store.listTokenUsageEvents("2026-07-22T00:00:00.000Z", "2026-07-23T00:00:00.000Z"))
        .toMatchObject([{ taskId: other.id, totalTokens: 20 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns stable zero values for empty and invalid logs", async () => {
    const store = new InMemoryStore();
    const task = await createTask(store, "group/empty");
    await store.addLog(task.id, "stdout", "not a usage event");

    const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"));

    expect(dashboard.periods.day).toEqual({
      startAt: "2026-07-22T16:00:00.000Z",
      total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      projects: [],
      breakdowns: { project: [], model: [], agent: [], actor: [] },
      unpricedTokens: 0,
      previous: {
        startAt: "2026-07-21T16:00:00.000Z",
        // Truncated to the 30 minutes elapsed in the current day.
        endAt: "2026-07-21T16:30:00.000Z",
        total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      },
      percentiles: { taskSamples: 0, durationSamples: 0 },
      topTasks: [],
      reviewView: {
        generate: { total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }, taskCount: 0 },
        autoCompare: { total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }, taskCount: 0 },
        manualCompare: { total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }, taskCount: 0 },
      },
      reviewViewNotGenerated: 0,
      reviewViewGeneration: {
        immediate: { total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }, taskCount: 0 },
        open: { total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }, taskCount: 0 },
        regenerate: { total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }, taskCount: 0 },
        neverOpened: { total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }, taskCount: 0 },
      },
    });
  });

  it("splits view task tokens by what started them and counts the never-opened views (review-view-design §20.8)", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const mergeRequest = { iid: 9, sourceBranch: "feature", targetBranch: "main" };
      const project = { id: 77, pathWithNamespace: "group/views" };
      const base = { projectId: 77, mergeRequestIid: 9, generation: 1, baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING" as const };
      const opened = (await store.createReviewView({ ...base, headSha: "h1" })).view;
      const ignored = (await store.createReviewView({ ...base, headSha: "h2" })).view;
      const legacy = (await store.createReviewView({ ...base, headSha: "h3" })).view;
      await store.updateReviewView(opened.id, { status: "SUPERSEDED", generationTrigger: "immediate" });
      await store.markReviewViewOpened(opened.id, { at: "2026-07-22T16:01:00.000Z", userId: 1 });
      await store.updateReviewView(ignored.id, { status: "CLOSED", generationTrigger: "regenerate" });
      // Before tracking: no generation trigger, so never counted as never-opened.
      await store.updateReviewView(legacy.id, { status: "CLOSED" });
      const viewTask = (viewId: string, generationTrigger?: string) => store.createTask({
        trigger: "MR_REVIEW_VIEW", project, mergeRequest, agent: "codex", headSha: viewId,
        payload: { reviewView: { viewId, reviewTaskId: "r", coldStart: false, ...(generationTrigger ? { generationTrigger } : {}) } },
      });
      const a = await viewTask(opened.id, "immediate");
      const b = await viewTask(ignored.id, "regenerate");
      const c = await viewTask(legacy.id);
      await addUsage(store, a.id, "2026-07-22T16:05:00.000Z", "a", 1_000);
      await addUsage(store, b.id, "2026-07-22T16:06:00.000Z", "b", 300);
      await addUsage(store, c.id, "2026-07-22T16:07:00.000Z", "c", 50);

      const { day } = (await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"))).periods;
      expect(Object.fromEntries(Object.entries(day.reviewViewGeneration ?? {}).map(([key, row]) => [key, [row.total.totalTokens, row.taskCount]]))).toEqual({
        immediate: [1_050, 2],
        open: [0, 0],
        regenerate: [300, 1],
        neverOpened: [300, 1],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("splits review view tokens into building, automatic comparison and explanations (review-view-design §15.4)", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const mergeRequest = { iid: 9, sourceBranch: "feature", targetBranch: "main" };
      const project = { id: 77, pathWithNamespace: "group/views" };
      const view = await store.createTask({ trigger: "MR_REVIEW_VIEW", project, mergeRequest, agent: "codex", payload: {} });
      const compare = await store.createTask({ trigger: "MR_REVIEW_VIEW_COMPARE", project, mergeRequest, agent: "codex", payload: {} });
      const review = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project, mergeRequest, agent: "codex", payload: {} });
      await addUsage(store, view.id, "2026-07-22T16:05:00.000Z", "view-thread", 4_000);
      await store.addLog(view.id, "system", tokenUsagePhaseLog(REVIEW_VIEW_COMPARE_TOKEN_PHASE));
      await addUsage(store, view.id, "2026-07-22T16:06:00.000Z", "view-thread", 4_600);
      await store.addLog(view.id, "system", tokenUsagePhaseLog(undefined));
      await addUsage(store, compare.id, "2026-07-22T16:07:00.000Z", "compare-thread", 900);
      await addUsage(store, review.id, "2026-07-22T16:08:00.000Z", "review-thread", 5_000);

      const { day } = (await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"))).periods;
      expect(day.total.totalTokens).toBe(10_500);
      expect(Object.fromEntries(Object.entries(day.reviewView).map(([part, row]) => [part, [row.total.totalTokens, row.taskCount]]))).toEqual({
        generate: [4_000, 1],
        autoCompare: [600, 1],
        manualCompare: [900, 1],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps monthly totals after terminal task retention deletes the source logs", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/retained");
      await addUsage(store, task.id, "2026-07-01T00:00:00.000Z", "session-retained", 100);
      await store.updateTask(task.id, {
        status: "COMPLETED",
        completedAt: "2026-07-01T01:00:00.000Z",
      });

      await store.applyRetention({
        terminalTaskCompletedBefore: "2026-07-02T00:00:00.000Z",
        closedLifecycleClosedBefore: "2026-07-02T00:00:00.000Z",
        closedSessionExpiredBefore: "2026-07-02T00:00:00.000Z",
        promptTextCreatedBefore: new Date(0).toISOString(),
        maxLogsPerTask: 1000,
      });

      expect(await store.getTask(task.id)).toBeUndefined();
      expect((await getTokenUsageDashboard(store, new Date("2026-07-31T15:59:59.000Z")))
        .periods.month.total.totalTokens).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses persisted deltas after the pre-period baseline log is compacted", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/compacted");
      await addUsage(store, task.id, "2026-07-22T15:50:00.000Z", "session-long", 50_000);
      await addUsage(store, task.id, "2026-07-22T16:10:00.000Z", "session-long", 55_000);
      await store.applyRetention({
        terminalTaskCompletedBefore: "1970-01-01T00:00:00.000Z",
        closedLifecycleClosedBefore: "1970-01-01T00:00:00.000Z",
        closedSessionExpiredBefore: "1970-01-01T00:00:00.000Z",
        promptTextCreatedBefore: new Date(0).toISOString(),
        maxLogsPerTask: 1,
      });

      expect(await store.getLogs(task.id)).toHaveLength(1);
      expect((await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z")))
        .periods.day.total.totalTokens).toBe(5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("breaks usage down by model with cost estimates and a 30-day daily series", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      vi.setSystemTime("2026-07-22T16:10:00.000Z");
      await store.addLog(task.id, "stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-model",
        model: "gpt-5-codex",
        usage: { input_tokens: 1_000_000, output_tokens: 100_000, total_tokens: 1_100_000 },
      })}\n`);
      vi.setSystemTime("2026-07-20T10:00:00.000Z");
      await store.addLog(task.id, "stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "session-older",
        usage: { input_tokens: 50, output_tokens: 0, total_tokens: 50 },
      })}\n`);

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"));

      const models = dashboard.periods.day.breakdowns.model;
      expect(models.map(({ key, totalTokens }) => [key, totalTokens]))
        .toEqual([["gpt-5-codex", 1_100_000]]);
      // gpt-5-codex: 1M input × $1.25/M + 0.1M output × $10/M
      expect(models[0].estimatedCostUsd).toBeCloseTo(2.25, 5);
      expect(dashboard.periods.day.estimatedCostUsd).toBeCloseTo(2.25, 5);
      expect(dashboard.periods.week.breakdowns.actor).toHaveLength(1);
      expect(dashboard.periods.week.breakdowns.agent[0].key).toBe("codex");

      expect(dashboard.daily).toHaveLength(30);
      expect(dashboard.daily[dashboard.daily.length - 1]).toMatchObject({
        date: "2026-07-23",
        taskCount: 1,
      });
      expect(dashboard.daily[dashboard.daily.length - 1].total.totalTokens).toBe(1_100_000);
      expect(dashboard.daily.find(({ date }) => date === "2026-07-20")?.total.totalTokens).toBe(50);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aggregates task operations: snapshot, success rate, duration, and daily throughput", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      vi.setSystemTime("2026-07-22T16:05:00.000Z");
      const completed = await createTask(store, "group/ops");
      await store.updateTask(completed.id, {
        status: "COMPLETED",
        startedAt: "2026-07-22T16:05:00.000Z",
        completedAt: "2026-07-22T16:07:00.000Z",
      });
      const failed = await createTask(store, "group/ops2");
      await store.updateTask(failed.id, {
        status: "FAILED",
        startedAt: "2026-07-22T16:05:00.000Z",
        completedAt: "2026-07-22T16:06:00.000Z",
      });
      await createTask(store, "group/ops3"); // stays PENDING

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"));
      const operations = dashboard.operations;

      expect(operations.snapshot).toEqual({ pending: 1, running: 0 });
      expect(operations.periods.day.taskCount).toBe(3);
      expect(operations.periods.day.successRate).toBeCloseTo(0.5, 5);
      expect(operations.periods.day.avgDurationMs).toBe(90_000);
      expect(operations.triggers).toEqual([{ key: "ISSUE_PLAN_REVISED", count: 3 }]);
      expect(operations.agents).toEqual([{ key: "codex", count: 3 }]);
      expect(operations.daily).toHaveLength(30);
      expect(operations.daily[operations.daily.length - 1]).toMatchObject({
        date: "2026-07-23",
        completed: 1,
        failed: 1,
        other: 1,
        total: 3,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("prices OpenAI cached input as a subset and rejects unknown model versions", () => {
    // OpenAI: cached_input_tokens ⊂ input_tokens → (1M-0.8M)×$1.25 + 0.8M×$0.125 = $0.35
    expect(estimateCostUsd("gpt-5-codex", {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedInputTokens: 800_000,
      totalTokens: 1_000_000,
    })).toBeCloseTo(0.35, 6);
    // Anthropic: cache reads tracked independently → 1M×$3 + 0.8M×$0.3 = $3.24
    expect(estimateCostUsd("claude-sonnet-4-5", {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedInputTokens: 800_000,
      totalTokens: 1_800_000,
    })).toBeCloseTo(3.24, 6);
    // Unknown newer versions must not inherit stale gpt-5 pricing.
    const usage = { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0, totalTokens: 1_000_000 };
    expect(estimateCostUsd("gpt-5.3-codex", usage)).toBeUndefined();
    expect(estimateCostUsd("gpt-55", usage)).toBeUndefined();
    expect(estimateCostUsd("gpt-5-codex-2026-01-01", usage)).toBeCloseTo(1.25, 6);
    expect(estimateCostUsd(undefined, usage)).toBeUndefined();
  });

  it("attributes cross-period outcomes to the completion period", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      // Created before this week's Monday (2026-07-19 Sunday Shanghai), failed on Wednesday.
      vi.setSystemTime("2026-07-18T10:00:00.000Z");
      const crossWeek = await createTask(store, "group/cross");
      await store.updateTask(crossWeek.id, {
        status: "FAILED",
        startedAt: "2026-07-22T10:00:00.000Z",
        completedAt: "2026-07-22T10:05:00.000Z",
      });

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"));
      const operations = dashboard.operations;

      // Not created this week, so no creation count...
      expect(operations.periods.week.taskCount).toBe(0);
      // ...but its outcome lands in this week's success rate and duration.
      expect(operations.periods.week.failed).toBe(1);
      expect(operations.periods.week.successRate).toBe(0);
      expect(operations.periods.week.avgDurationMs).toBe(300_000);
      expect(operations.daily.find(({ date }) => date === "2026-07-22")?.failed).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flags buckets containing unpriced usage so partial costs are visible", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/mixed");
      vi.setSystemTime("2026-07-22T16:10:00.000Z");
      await store.addLog(task.id, "stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "priced",
        model: "gpt-5-codex",
        usage: { input_tokens: 1_000_000, output_tokens: 0, total_tokens: 1_000_000 },
      })}\n${JSON.stringify({
        type: "turn.completed",
        thread_id: "unpriced",
        model: "gpt-5.3-codex",
        usage: { input_tokens: 10_000_000, output_tokens: 0, total_tokens: 10_000_000 },
      })}\n`);

      const day = (await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"))).periods.day;

      expect(day.total.totalTokens).toBe(11_000_000);
      expect(day.estimatedCostUsd).toBeCloseTo(1.25, 5);
      expect(day.unpricedTokens).toBe(10_000_000);
      const unpricedRow = day.breakdowns.model.find(({ key }) => key === "gpt-5.3-codex");
      expect(unpricedRow?.unpricedTokens).toBe(10_000_000);
      expect(unpricedRow?.estimatedCostUsd).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads month totals plus the 30-day series with one store call", async () => {
    const listTokenUsageEvents = vi.fn(async () => []);
    const listTasks = vi.fn(async () => []);
    const listReviewViewOpenStates = vi.fn(async () => []);
    const listDeferredReviewViews = vi.fn(async () => []);

    await getTokenUsageDashboard({ listTokenUsageEvents, listTasks, listReviewViewOpenStates, listDeferredReviewViews }, new Date("2026-07-22T16:30:00.000Z"));

    expect(listTokenUsageEvents).toHaveBeenCalledOnce();
    // The floor is the PREVIOUS month's start (June 1 Shanghai), which the
    // period-over-period comparison needs; it precedes the 30-day series start.
    expect(listTokenUsageEvents).toHaveBeenCalledWith(
      "2026-05-31T16:00:00.000Z",
      "2026-07-22T16:30:00.000Z",
    );
    expect(listTasks).toHaveBeenCalledOnce();
  });

  it("serves the token usage API openly when OAuth is not configured", async () => {
    const app = await createEnforceServerApp({
      config: createConfig(),
      store: new InMemoryStore(),
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const response = await app.inject({ method: "GET", url: "/api/token-usage" });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ timeZone: string }>().timeZone).toBe("Asia/Shanghai");
    } finally {
      await app.close();
    }
  });
});

describe("period-over-period comparison", () => {
  it("compares each period against the preceding interval of the same length", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");

      await addUsage(store, task.id, "2026-07-21T17:00:00.000Z", "prev-day", 100);
      await addUsage(store, task.id, "2026-07-22T02:00:00.000Z", "cur-day", 150);

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"));
      const { previous } = dashboard.periods.day;

      // "Now" is 30 minutes into the Shanghai day, so the previous day is cut
      // at the same 30-minute offset rather than running a full 24 hours.
      expect(previous?.startAt).toBe("2026-07-21T16:00:00.000Z");
      expect(previous?.endAt).toBe("2026-07-21T16:30:00.000Z");
      // Neither stamp falls inside that half-hour window, so the baseline is
      // empty — and the ratio is omitted rather than reported as a collapse.
      expect(previous?.total.totalTokens).toBe(0);
      expect(previous?.changeRatio).toBeUndefined();
      expect(dashboard.periods.day.total.totalTokens).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("truncates the previous period to the elapsed offset of the current one", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      // Yesterday: 100 tokens early (inside the comparable window) and 900
      // later in the day (outside it).
      await addUsage(store, task.id, "2026-07-21T16:10:00.000Z", "prev-early", 100);
      await addUsage(store, task.id, "2026-07-21T20:00:00.000Z", "prev-late", 900);
      // Today, at the same early offset: 80 tokens.
      await addUsage(store, task.id, "2026-07-22T16:10:00.000Z", "cur", 80);

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T16:30:00.000Z"));
      const { previous } = dashboard.periods.day;

      // Compared against yesterday's first 30 minutes (100), not its full
      // 1000 — otherwise every morning would show a fabricated ~92% drop.
      expect(previous?.total.totalTokens).toBe(100);
      expect(dashboard.periods.day.total.totalTokens).toBe(80);
      expect(previous?.changeRatio).toBeCloseTo(-0.2, 5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits the month ratio when the previous month is shorter than the elapsed window", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      // Constant daily usage across February and March.
      await addUsage(store, task.id, "2026-02-10T02:00:00.000Z", "feb", 100);
      await addUsage(store, task.id, "2026-03-10T02:00:00.000Z", "mar", 100);

      // 31 March, Shanghai: ~30 days elapsed, but February held only 28.
      const dashboard = await getTokenUsageDashboard(store, new Date("2026-03-31T04:00:00.000Z"));
      const { previous } = dashboard.periods.month;

      // The window is clamped to February's real end, so endAt stays truthful...
      expect(Date.parse(previous!.endAt)).toBeLessThanOrEqual(
        Date.parse(dashboard.periods.month.startAt),
      );
      // ...and the ratio is withheld: the two windows are not the same length,
      // so any figure here would be calendar arithmetic, not a usage change.
      expect(previous?.changeRatio).toBeUndefined();
      expect(previous?.costChangeRatio).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits the change ratio when the previous interval had no usage", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      await addUsage(store, task.id, "2026-07-22T17:00:00.000Z", "cur", 100);

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z"));

      expect(dashboard.periods.day.total.totalTokens).toBe(100);
      expect(dashboard.periods.day.previous?.total.totalTokens).toBe(0);
      // Not 0, not Infinity — absent, so the UI renders "—".
      expect(dashboard.periods.day.previous?.changeRatio).toBeUndefined();
      expect(dashboard.periods.day.previous?.costChangeRatio).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits the cost ratio when the current period's models are all unpriced", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      // Previous day: a priced model, so the baseline cost is known.
      vi.setSystemTime("2026-07-21T17:00:00.000Z");
      await store.addLog(task.id, "stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "prev",
        model: "gpt-5-codex",
        usage: { input_tokens: 1_000_000, output_tokens: 0, total_tokens: 1_000_000 },
      })}\n`);
      // Current day: a model absent from the pricing table, so cost is unknown.
      vi.setSystemTime("2026-07-22T17:00:00.000Z");
      await store.addLog(task.id, "stdout", `${JSON.stringify({
        type: "turn.completed",
        thread_id: "cur",
        model: "some-unlisted-model",
        usage: { input_tokens: 900_000, output_tokens: 0, total_tokens: 900_000 },
      })}\n`);

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z"));
      const previous = dashboard.periods.day.previous;

      // Tokens are always known, so the token ratio is still reported.
      expect(previous?.changeRatio).toBeCloseTo(-0.1, 5);
      // Cost is UNKNOWN this period, not zero. Reporting -100% here would
      // read as "spend dropped to nothing" when it merely went unpriced.
      expect(dashboard.periods.day.estimatedCostUsd).toBeUndefined();
      expect(previous?.costChangeRatio).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("computes a signed ratio when both intervals have usage", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      await addUsage(store, task.id, "2026-07-21T17:00:00.000Z", "prev", 200);
      await addUsage(store, task.id, "2026-07-22T17:00:00.000Z", "cur", 150);

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z"));

      expect(dashboard.periods.day.previous?.total.totalTokens).toBe(200);
      expect(dashboard.periods.day.previous?.changeRatio).toBeCloseTo(-0.25, 10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("steps the previous month back a calendar month across varying lengths", () => {
    // Start of March Shanghai -> start of February (28 days), not "minus 30d".
    expect(shanghaiPreviousPeriodStart("month", new Date("2026-02-28T16:00:00.000Z")).toISOString())
      .toBe("2026-01-31T16:00:00.000Z");
    // January -> December of the prior year.
    expect(shanghaiPreviousPeriodStart("month", new Date("2025-12-31T16:00:00.000Z")).toISOString())
      .toBe("2025-11-30T16:00:00.000Z");
    expect(shanghaiPreviousPeriodStart("day", new Date("2026-07-22T16:00:00.000Z")).toISOString())
      .toBe("2026-07-21T16:00:00.000Z");
    expect(shanghaiPreviousPeriodStart("week", new Date("2026-07-26T16:00:00.000Z")).toISOString())
      .toBe("2026-07-19T16:00:00.000Z");
  });

  it("counts previous-month usage that predates the 30-day daily series", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      // 2026-02-01 Shanghai is inside February's previous-month window but far
      // outside the trailing 30-day series ending 2026-03-31.
      await addUsage(store, task.id, "2026-02-01T02:00:00.000Z", "feb", 500);
      await addUsage(store, task.id, "2026-03-15T02:00:00.000Z", "mar", 300);

      const dashboard = await getTokenUsageDashboard(store, new Date("2026-03-31T10:00:00.000Z"));

      expect(dashboard.periods.month.total.totalTokens).toBe(300);
      expect(dashboard.periods.month.previous?.startAt).toBe("2026-01-31T16:00:00.000Z");
      // The point of this case: February usage is still summed even though it
      // predates the trailing 30-day series.
      expect(dashboard.periods.month.previous?.total.totalTokens).toBe(500);
      // The ratio itself is withheld here — on 31 March the elapsed window is
      // longer than February, so the two are not comparable. See the
      // shorter-previous-month case above.
      expect(dashboard.periods.month.previous?.changeRatio).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("P95 percentiles", () => {
  it("reports the sample count but withholds percentiles below the threshold", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      for (let index = 0; index < 3; index += 1) {
        const task = await createTask(store, "group/alpha", undefined, 100 + index);
        await addUsage(store, task.id, "2026-07-22T17:00:00.000Z", `s-${index}`, 100);
      }

      const { percentiles } = (await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z")))
        .periods.day;

      expect(percentiles?.taskSamples).toBe(3);
      expect(percentiles?.p95TotalTokens).toBeUndefined();
      expect(percentiles?.p95EstimatedCostUsd).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns zero samples and no percentiles for an empty period", async () => {
    const { percentiles } = (await getTokenUsageDashboard(
      new InMemoryStore(),
      new Date("2026-07-22T18:00:00.000Z"),
    )).periods.day;

    expect(percentiles).toEqual({ taskSamples: 0, durationSamples: 0 });
  });

  it("withholds percentiles for a single sample", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      await addUsage(store, task.id, "2026-07-22T17:00:00.000Z", "only", 100);

      const { percentiles } = (await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z")))
        .periods.day;

      expect(percentiles?.taskSamples).toBe(1);
      expect(percentiles?.p95TotalTokens).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("computes nearest-rank P95 once enough tasks reported usage", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      // Totals 100..2500; nearest-rank P95 = ceil(0.95*25) = 24th = 2400.
      for (let index = 1; index <= 25; index += 1) {
        const task = await createTask(store, "group/alpha", undefined, 100 + index);
        await addUsage(store, task.id, "2026-07-22T17:00:00.000Z", `s-${index}`, index * 100);
      }

      const { percentiles } = (await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z")))
        .periods.day;

      expect(percentiles?.taskSamples).toBe(25);
      expect(percentiles?.p95TotalTokens).toBe(2400);
      // No task started/completed, so duration stays sample-less even though
      // the token percentile is available.
      expect(percentiles?.durationSamples).toBe(0);
      expect(percentiles?.p95DurationMs).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks duration samples independently of token samples", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      for (let index = 1; index <= 22; index += 1) {
        const task = await createTask(store, "group/alpha", undefined, 100 + index);
        await addUsage(store, task.id, "2026-07-22T17:00:00.000Z", `s-${index}`, 100);
        await store.updateTask(task.id, {
          status: "COMPLETED",
          startedAt: "2026-07-22T17:00:00.000Z",
          completedAt: new Date(Date.parse("2026-07-22T17:00:00.000Z") + index * 1_000).toISOString(),
        });
      }

      const { percentiles } = (await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z")))
        .periods.day;

      expect(percentiles?.durationSamples).toBe(22);
      // ceil(0.95*22) = 21st smallest = 21_000ms.
      expect(percentiles?.p95DurationMs).toBe(21_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("top consuming tasks", () => {
  it("ranks tasks by tokens and carries locating metadata", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const small = await createTask(store, "group/alpha");
      const big = await store.createTask({
        trigger: "MR_UPDATED_REVIEW",
        project: { id: 77, pathWithNamespace: "group/beta" },
        mergeRequest: {
          iid: 476,
          title: "迁移 webpack → rspack",
          sourceBranch: "feat",
          targetBranch: "main",
          webUrl: "https://gitlab.example/group/beta/-/merge_requests/476",
        },
        agent: "claude",
        payload: {},
      });

      await addUsage(store, small.id, "2026-07-22T17:00:00.000Z", "small", 100);
      await addUsage(store, big.id, "2026-07-22T17:05:00.000Z", "big", 900);
      await store.updateTask(big.id, {
        status: "FAILED",
        startedAt: "2026-07-22T17:00:00.000Z",
        completedAt: "2026-07-22T17:04:56.000Z",
      });

      const { topTasks } = (await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z")))
        .periods.day;

      expect(topTasks?.map((row) => row.taskId)).toEqual([big.id, small.id]);
      expect(topTasks?.[0]).toMatchObject({
        taskId: big.id,
        projectPath: "group/beta",
        projectId: 77,
        reference: "!476",
        referenceUrl: "https://gitlab.example/group/beta/-/merge_requests/476",
        title: "迁移 webpack → rspack",
        status: "FAILED",
        totalTokens: 900,
        durationMs: 296_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses an issue reference when the task has no merge request", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      const task = await createTask(store, "group/alpha");
      await addUsage(store, task.id, "2026-07-22T17:00:00.000Z", "issue", 100);

      const { topTasks } = (await getTokenUsageDashboard(store, new Date("2026-07-22T18:00:00.000Z")))
        .periods.day;

      expect(topTasks?.[0]?.reference).toBe("#46");
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults to 10 rows and honours an explicit limit", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryStore();
      for (let index = 1; index <= 15; index += 1) {
        const task = await createTask(store, "group/alpha", undefined, 100 + index);
        await addUsage(store, task.id, "2026-07-22T17:00:00.000Z", `s-${index}`, index * 10);
      }
      const at = new Date("2026-07-22T18:00:00.000Z");

      expect((await getTokenUsageDashboard(store, at)).periods.day.topTasks).toHaveLength(10);
      expect((await getTokenUsageDashboard(store, at, { topTaskLimit: 3 })).periods.day.topTasks)
        .toHaveLength(3);
      // Clamped to MAX_TOP_TASK_LIMIT rather than rejected.
      expect((await getTokenUsageDashboard(store, at, { topTaskLimit: 10_000 })).periods.day.topTasks)
        .toHaveLength(15);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns an empty list when the period has no usage", async () => {
    const dashboard = await getTokenUsageDashboard(
      new InMemoryStore(),
      new Date("2026-07-22T18:00:00.000Z"),
    );
    expect(dashboard.periods.day.topTasks).toEqual([]);
  });
});

/**
 * Everything terminal is attributed to the period it FINISHED in, so the
 * tiles agree with each other and with the daily series. Anything that stayed
 * on the creation day was invisible on the day it actually resolved.
 */
describe("cross-midnight outcome attribution", () => {
  // 2026-07-22T15:50Z is 23:50 Shanghai; 16:10Z is 00:10 the next day. Every
  // fixture here straddles that boundary on purpose.
  const now = new Date("2026-07-23T02:00:00.000Z");

  it("counts a task cancelled today even though it was created yesterday", async () => {
    const store = new InMemoryStore();
    const cancelled = await createTask(store, "group/alpha", undefined, 101);
    await store.updateTask(cancelled.id, {
      status: "CANCELLED",
      completedAt: "2026-07-22T17:10:00.000Z",
    });
    const superseded = await createTask(store, "group/alpha", undefined, 102);
    await store.updateTask(superseded.id, {
      status: "SUPERSEDED",
      completedAt: "2026-07-22T17:20:00.000Z",
    });

    const dashboard = await getTokenUsageDashboard(store, now);

    expect(dashboard.operations.periods.day.cancelled).toBe(1);
    expect(dashboard.operations.periods.day.superseded).toBe(1);
  });

  it("puts a cross-midnight cancellation in the day it resolved, not the day it was queued", async () => {
    const store = new InMemoryStore();
    const task = await createTask(store, "group/alpha", undefined, 103);
    await store.updateTask(task.id, {
      status: "CANCELLED",
      completedAt: "2026-07-22T17:10:00.000Z",
    });

    const dashboard = await getTokenUsageDashboard(store, now);
    const resolvedDay = dashboard.operations.daily.find((entry) => entry.date === "2026-07-23");

    // Previously this landed on the creation day as `other`, leaving the
    // resolution day's total at zero.
    expect(resolvedDay?.total).toBe(1);
  });

  it("draws the duration P95 from the same tasks the average measures", async () => {
    const store = new InMemoryStore();
    // Finished inside today's window, but its usage — if any — belongs to
    // yesterday's bucket. The average counts it, so the P95 must too.
    // MIN_PERCENTILE_SAMPLES is 20; below it the value is withheld by design.
    for (let index = 0; index < 20; index += 1) {
      const task = await createTask(store, "group/alpha", undefined, 200 + index);
      await store.updateTask(task.id, {
        status: "COMPLETED",
        startedAt: "2026-07-22T15:50:00.000Z",
        completedAt: "2026-07-22T16:10:00.000Z",
      });
    }

    const dashboard = await getTokenUsageDashboard(store, now);

    // The panel showed an average with "no samples" beside it, because the P95
    // walked the usage bucket while the average walked completions.
    expect(dashboard.periods.day.percentiles?.durationSamples).toBe(20);
    expect(dashboard.periods.day.percentiles?.p95DurationMs).toBe(20 * 60 * 1000);
    expect(dashboard.operations.periods.day.avgDurationMs).toBe(20 * 60 * 1000);
  });
});

// `issueIid` distinguishes otherwise-identical tasks: the store dedupes on a
// key derived from project/issue/trigger, so loops that need N distinct tasks
// must vary it or they all collapse into one.
async function createTask(
  store: InMemoryStore,
  projectPath: string,
  previousTaskId?: string,
  issueIid = 46,
) {
  return store.createTask({
    trigger: "ISSUE_PLAN_REVISED",
    project: { id: projectPath.length, pathWithNamespace: projectPath },
    issue: { iid: issueIid },
    agent: "codex",
    payload: previousTaskId
      ? {
          runnerContextReuse: {
            inheritContext: true,
            target: "issue_plan",
            previous: { source: "task", taskId: previousTaskId },
          },
        }
      : {},
  });
}

async function addUsage(
  store: InMemoryStore,
  taskId: string,
  timestamp: string,
  source: string,
  totalTokens: number,
) {
  vi.setSystemTime(timestamp);
  await store.addLog(taskId, "stdout", `${JSON.stringify({
    type: "turn.completed",
    thread_id: source,
    usage: { input_tokens: totalTokens, output_tokens: 0, total_tokens: totalTokens },
  })}\n`);
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    retention: {
      workspaceTtlDays: 30,
      terminalTaskTtlDays: 30,
      closedLifecycleTtlDays: 30,
      closedSessionTtlDays: 7,
      maxLogsPerTask: 1000,
      promptTextTtlDays: 7,
      sweepIntervalMs: 21_600_000,
      browserArtifactTtlDays: 30,
      browserVideoTtlDays: 7,
      workspaceDeletesPerSweep: 5,
      workspaceDeletePauseMs: 5_000,
    },
  };
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): Pick<DockerAgentRunner, "ensurePersistentContainer" | "stopPersistentContainer"> {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-token-dashboard"),
    stopPersistentContainer: vi.fn(async () => undefined),
  };
}
