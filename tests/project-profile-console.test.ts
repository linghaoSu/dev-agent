import { createRequire } from "node:module";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProfileHarvestRunSummary, ProfileHarvestView, ProfileRule, ProjectProfileView } from "../packages/shared/src/index.ts";
import { DEFAULT_PROFILE_SETTINGS, defaultProfileHarvestState } from "../packages/shared/src/index.ts";
import { runProfileHarvest } from "../apps/web/src/api.ts";
import {
  calibrationRuleFor,
  cleanContent,
  contentOf,
  duplicateTargets,
  falsePositiveRows,
  filterRules,
  harvestMonthUsage,
  harvestRunRow,
  harvestStatus,
  manualRunBlockedUntil,
  mentionsContract,
  parseFixRewrite,
  profileEvents,
  queueCounts,
  queueRules,
  REJECT_OTHER,
  REJECT_REASONS,
  rejectNote,
  relativeDay,
  ruleIsStale,
  statusCounts,
  type RuleFilter,
} from "../apps/web/src/views/profile/model.ts";
import { HarvestSettingsPage } from "../apps/web/src/views/profile/ProfileHarvest.tsx";
import type { ProfileContext } from "../apps/web/src/views/profile/ProjectProfileView.tsx";

// React lives in the web workspace only; a root-level import would rely on
// accidental hoisting and break on a clean install.
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** docs/design/project-profile-design.md §2.1.4: the console page's list and editor helpers. */

const NOW = new Date("2026-11-16T12:00:00.000Z");

function rule(seq: number, overrides: Partial<ProfileRule> = {}): ProfileRule {
  return {
    id: `r${seq}`,
    scopeKind: "project",
    scopeRef: "2048",
    seq,
    status: "active",
    title: `规则 ${seq}`,
    body: "正文",
    category: "correctness",
    strength: "should",
    pathGlobs: [],
    languages: [],
    triggers: ["review"],
    examples: {},
    pinned: false,
    origin: "manual",
    version: 1,
    injectCount: 0,
    citeCount: 0,
    acceptCount: 0,
    rejectCount: 0,
    evidence: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const ALL: RuleFilter = { status: "all", category: "", strength: "", path: "", neverCited: false };

describe("project profile console model", () => {
  const rules = [
    rule(1, { pathGlobs: ["src/api/**"], citeCount: 3, lastCitedAt: "2026-11-10T00:00:00.000Z", injectCount: 9 }),
    rule(2, { pathGlobs: ["**/*.vue"], languages: ["vue"], strength: "avoid", injectCount: 40 }),
    rule(3, { status: "candidate", category: "security" }),
    rule(4, { status: "disabled", citeCount: 1, lastCitedAt: "2026-11-15T00:00:00.000Z" }),
  ];

  it("filters by status, category, strength, a path the rule applies to, and never-cited", () => {
    expect(filterRules(rules, { ...ALL, status: "active" }, "seq").map((item) => item.seq)).toEqual([1, 2]);
    expect(filterRules(rules, { ...ALL, category: "security" }, "seq").map((item) => item.seq)).toEqual([3]);
    expect(filterRules(rules, { ...ALL, strength: "avoid" }, "seq").map((item) => item.seq)).toEqual([2]);
    expect(filterRules(rules, { ...ALL, path: "src/views/List.vue" }, "seq").map((item) => item.seq)).toEqual([2, 3, 4]);
    expect(filterRules(rules, { ...ALL, neverCited: true }, "seq").map((item) => item.seq)).toEqual([2, 3]);
  });

  it("sorts by last cited, injections or seq", () => {
    expect(filterRules(rules, ALL, "cited").map((item) => item.seq)).toEqual([4, 1, 2, 3]);
    expect(filterRules(rules, ALL, "inject").map((item) => item.seq)).toEqual([2, 1, 3, 4]);
  });

  it("counts by status", () => {
    expect(statusCounts(rules)).toEqual({ active: 2, candidate: 1, disabled: 1, rejected: 0, expired: 0, all: 4 });
  });

  it("reads 「可能过期」 from the harvest's staleSince, on active rules only, and filters by it", () => {
    const stale = rule(7, { staleSince: "2026-11-10T00:00:00.000Z" });
    expect(ruleIsStale(stale)).toBe(true);
    expect(ruleIsStale(rules[1]!)).toBe(false);
    expect(ruleIsStale({ ...stale, status: "disabled" })).toBe(false);
    expect(filterRules([...rules, stale], { ...ALL, stale: true }, "seq").map((item) => item.seq)).toEqual([7]);
  });

  it("cleans a draft for saving and round-trips a rule's content", () => {
    expect(cleanContent({ ...contentOf(rules[0]!), title: " 标题 ", why: "  ", pathGlobs: ["src/**", " "], examples: { bad: " x ", good: "" } })).toEqual({
      ...contentOf(rules[0]!),
      title: "标题",
      pathGlobs: ["src/**"],
      examples: { bad: "x" },
    });
    expect(contentOf(rule(5, { why: "原因" })).why).toBe("原因");
  });

  it("warns when a rule talks about output format or pushing", () => {
    expect(mentionsContract({ title: "结论用 Markdown 表格输出", body: "" })).toBe(true);
    expect(mentionsContract({ title: "金额用 Decimal", body: "接口层金额用 string" })).toBe(false);
  });

  it("reads relative days", () => {
    expect(relativeDay(undefined, NOW)).toBe("从未");
    expect(relativeDay("2026-11-16T01:00:00.000Z", NOW)).toBe("今天");
    expect(relativeDay("2026-11-15T10:00:00.000Z", NOW)).toBe("昨天");
    expect(relativeDay("2026-11-06T12:00:00.000Z", NOW)).toBe("10 天前");
  });
});

/** docs/design/project-profile-design.md §2.2: the phase-2 console (harvest card, queue, false-positive page). */

function harvestView(patch: Partial<ProfileHarvestView> = {}, state: Partial<ProfileHarvestView["state"]> = {}): ProfileHarvestView {
  return {
    projectId: 2048,
    state: { ...defaultProfileHarvestState(2048), enabled: true, monthKey: "2026-11", ...state },
    role: "maintainer",
    schedulerEnabled: true,
    runs: [],
    outcomeCounts: { accepted: 0, rejected: 0, ignored: 0, since: "2026-08-18T12:00:00.000Z" },
    ...patch,
  };
}

function run(patch: Partial<ProfileHarvestRunSummary> = {}): ProfileHarvestRunSummary {
  return { taskId: "7f2c0000", status: "COMPLETED", createdAt: "2026-11-16T19:42:00.000Z", manual: false, ...patch };
}

describe("harvest card", () => {
  it("reads the card's state: off, paused after failures, out of budget, normal", () => {
    expect(harvestStatus({ enabled: false })).toBe("disabled");
    expect(harvestStatus({ enabled: true, pausedReason: "consecutive_failures" })).toBe("paused_failures");
    expect(harvestStatus({ enabled: true, pausedReason: "monthly_cap" })).toBe("monthly_cap");
    expect(harvestStatus({ enabled: true })).toBe("ok");
    // A paused project that was switched off reads as off: the scheduler skips it either way.
    expect(harvestStatus({ enabled: false, pausedReason: "monthly_cap" })).toBe("disabled");
  });

  it("measures this month's tokens; a state written last month counts zero", () => {
    expect(harvestMonthUsage({ monthTokens: 612_000, monthKey: "2026-11", monthlyTokenCap: 1_500_000 }, NOW)).toEqual({ used: 612_000, cap: 1_500_000, percent: 41, over: false });
    expect(harvestMonthUsage({ monthTokens: 1_523_000, monthKey: "2026-11", monthlyTokenCap: 1_500_000 }, NOW)).toMatchObject({ percent: 100, over: true });
    expect(harvestMonthUsage({ monthTokens: 900_000, monthKey: "2026-10", monthlyTokenCap: 1_500_000 }, NOW)).toMatchObject({ used: 0, over: false });
    expect(harvestMonthUsage({ monthTokens: 0, monthKey: "2026-11", monthlyTokenCap: 1_500_000, pausedReason: "monthly_cap" }, NOW).over).toBe(true);
  });

  it("knows when 「立即收集」 is allowed again", () => {
    expect(manualRunBlockedUntil(harvestView({ manualAvailableAt: "2026-11-16T12:30:00.000Z" }), NOW)).toBe("2026-11-16T12:30:00.000Z");
    expect(manualRunBlockedUntil(harvestView({ manualAvailableAt: "2026-11-16T11:30:00.000Z" }), NOW)).toBeUndefined();
    expect(manualRunBlockedUntil(harvestView(), NOW)).toBeUndefined();
  });

  it("lists recent runs: done with counts, nothing worth extracting, failed with the cursor kept", () => {
    const result = { mergeRequests: 3, outcomes: 11, candidatesCreated: 2, evidenceAdded: 1, revived: 0, activated: 0, disabled: 0, agentRan: true, tokens: 24_100 };
    expect(harvestRunRow(run({ result }))).toEqual({ label: "完成", tone: "ok", mergeRequests: "3", outcomes: "11", candidates: "2 新 · 1 补证据", tokens: "24.1k" });
    expect(harvestRunRow(run({ result: { ...result, candidatesCreated: 0, evidenceAdded: 0, agentRan: false, tokens: 0 } })).candidates).toBe("无需提炼");
    expect(harvestRunRow(run({ status: "FAILED", errorMessage: "GitLab API 403" }))).toMatchObject({ label: "失败 · 游标未前进", tone: "danger", candidates: "—" });
  });
});

describe("立即收集", () => {
  afterEach(() => vi.unstubAllGlobals());

  const respond = (status: number, body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));

  it("turns 429 into the time a manual run is allowed again", async () => {
    respond(429, { error: "每个项目每小时只能手动收集一次", code: "harvest_rate_limited", retryAt: "2026-11-16T13:00:00.000Z" });
    expect(await runProfileHarvest(2048)).toEqual({ kind: "rate_limited", message: "每个项目每小时只能手动收集一次", retryAt: "2026-11-16T13:00:00.000Z" });
  });

  it("asks for a second confirmation past the monthly cap, then sends confirmOverCap", async () => {
    respond(409, { error: "本月额度已用完", code: "monthly_cap", used: 1_523_000, cap: 1_500_000 });
    expect(await runProfileHarvest(2048)).toEqual({ kind: "over_cap", message: "本月额度已用完", used: 1_523_000, cap: 1_500_000 });

    const fetchMock = vi.fn(async () => Response.json({ taskId: "t-1", created: true }, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await runProfileHarvest(2048, { confirmOverCap: true })).toEqual({ kind: "queued", taskId: "t-1", created: true });
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ confirmOverCap: true });
  });

  it("reports a harvest already running with its task", async () => {
    respond(409, { error: "已有收集任务在运行", code: "harvest_running", taskId: "t-9" });
    expect(await runProfileHarvest(2048)).toEqual({ kind: "running", message: "已有收集任务在运行", taskId: "t-9" });
  });
});

describe("candidate queue", () => {
  const queue = [
    rule(1, { title: "金额字段一律用 Decimal 字符串传输", pathGlobs: ["src/api/**"] }),
    rule(9, { title: "超过 200 行的列表使用虚拟滚动", category: "arch", pathGlobs: ["src/views/**/List*.vue"] }),
    rule(15, { origin: "harvest_comment", statusNote: "自动通过 · 依据 4 条信号", confirmedAt: "2026-11-15T06:00:00.000Z" }),
    rule(18, { status: "candidate", origin: "harvest_fix", confidence: 0.78 }),
    rule(19, { status: "candidate", origin: "harvest_comment", confidence: 0.66 }),
    rule(21, { status: "candidate", origin: "harvest_comment", category: "arch", pathGlobs: ["src/views/**/List*.vue"], statusNote: "可能与 P-9 重复", confidence: 0.52 }),
    rule(22, { status: "candidate", origin: "harvest_comment", promotionDueAt: "2026-11-19T00:00:00.000Z" }),
    rule(16, { status: "rejected", statusNote: "只适用于那个 MR", updatedAt: "2026-11-02T00:00:00.000Z" }),
    rule(17, { status: "expired" }),
    rule(10, { status: "disabled", statusNote: "近 90 天被否决 6 次（否决率 86%），系统自动停用", updatedAt: "2026-11-16T06:00:00.000Z" }),
  ];

  it("splits rules into the five tabs and counts them", () => {
    expect(queueCounts(queue)).toEqual({ pending: 3, due: 1, auto: 1, expired: 1, rejected: 1 });
    expect(queueRules(queue, "pending").map((item) => item.seq)).toEqual([18, 19, 21]);
    expect(queueRules(queue, "due").map((item) => item.seq)).toEqual([22]);
    expect(queueRules(queue, "auto").map((item) => item.seq)).toEqual([15]);
    expect(queueRules(queue, "expired").map((item) => item.seq)).toEqual([17]);
    expect(queueRules(queue, "rejected").map((item) => item.seq)).toEqual([16]);
  });

  it("defaults the merge target to the rule the harvest flagged as a duplicate", () => {
    expect(duplicateTargets(queue[5]!, queue)[0]?.seq).toBe(9);
    expect(duplicateTargets(queue[3]!, queue)).toEqual([]);
  });

  it("offers the predefined reject reasons, with free text for 「其他…」", () => {
    expect(REJECT_REASONS).toEqual(["不是通用约定", "只适用于那个 MR", "与现有规则冲突", "证据不足", "提炼有误", "其他…"]);
    expect(rejectNote("证据不足", "ignored")).toBe("证据不足");
    expect(rejectNote(REJECT_OTHER, "  只在旧版本成立 ")).toBe("只在旧版本成立");
    expect(rejectNote(REJECT_OTHER, "  ")).toBe("");
  });

  it("splits a fix-rewrite quote into the bot's lines and the merged ones", () => {
    expect(parseFixRewrite("setTimeout(scrollToBottom, 0)\n→\nawait nextTick()\nscrollToBottom()")).toEqual({ before: "setTimeout(scrollToBottom, 0)", after: "await nextTick()\nscrollToBottom()" });
    expect(parseFixRewrite("x as any\n→（已删除）")).toEqual({ before: "x as any", after: null });
    expect(parseFixRewrite("plain comment")).toBeUndefined();
  });

  it("lists auto promotions and negative-signal disables, newest first", () => {
    expect(profileEvents(queue).map((event) => [event.seq, event.kind, event.text])).toEqual([
      [10, "auto_disabled", "11/16 系统自动停用：近 90 天被否决 6 次（否决率 86%）"],
      [15, "auto_promoted", "11/15 自动通过 · 依据 4 条信号"],
    ]);
  });
});

describe("false-positive page", () => {
  const groups = [
    { category: "style", severity: "low", accepted: 7, rejected: 18, ignored: 4, rate: 18 / 25, mergeRequestIids: [] },
    { category: "performance", severity: "medium", accepted: 3, rejected: 3, ignored: 0, rate: null, mergeRequestIids: [] },
    { category: "correctness", severity: "high", accepted: 27, rejected: 4, ignored: 1, rate: 4 / 31, mergeRequestIids: [] },
  ];

  it("sorts by rate, shows 「样本不足」 below 10 samples and marks ≥ 60% red", () => {
    const rows = falsePositiveRows(groups);
    expect(rows.map((row) => [row.category, row.tone, row.insufficient, row.decided])).toEqual([
      ["style", "danger", false, 25],
      ["correctness", "ok", false, 31],
      ["performance", "none", true, 6],
    ]);
  });

  it("links a red group to its calibration candidate", () => {
    const calibration = rule(20, { status: "candidate", origin: "calibration", strength: "avoid", title: "少提 style/low 类意见" });
    expect(calibrationRuleFor(groups[0]!, [rule(1), calibration])?.seq).toBe(20);
    expect(calibrationRuleFor(groups[2]!, [rule(1), calibration])).toBeUndefined();
  });
});

describe("收集设置 for a Reporter", () => {
  it("is read-only with the lock note and no save button", () => {
    const profile: ProjectProfileView = {
      scopeKind: "project",
      scopeRef: "2048",
      projectId: 2048,
      projectPath: "acme/web/billing-console",
      settings: { ...DEFAULT_PROFILE_SETTINGS },
      rules: [],
      role: "reporter",
    };
    const context: ProfileContext = {
      projectId: "2048",
      profile,
      putRule: () => undefined,
      putSettings: () => undefined,
      reload: async () => undefined,
      harvest: harvestView({ role: "reporter" }),
      harvestError: null,
      putHarvest: () => undefined,
      reloadHarvest: async () => undefined,
      outputFilter: null,
      outputFilterError: null,
      reloadOutputFilter: async () => undefined,
      now: NOW,
    };
    const html = renderToStaticMarkup(createElement(HarvestSettingsPage, { context }));
    expect(html).toContain("画像设置涉及成本与规则生效，只有 Maintainer 能修改。");
    expect(html).toContain("候选生效策略");
    expect(html).toContain("负信号自动停用");
    expect(html).not.toContain(">保存<");
    expect(html.match(/<input[^>]*>/g)!.every((input) => input.includes("disabled"))).toBe(true);
  });
});

describe("harvest polling while a run is in flight", () => {
  it("follows a pending or running harvest and stops once every run ended", async () => {
    const { profileHarvestInFlight } = await import("../apps/web/src/views/profile/model.ts");
    const run = (status: string) => ({ taskId: status, status, createdAt: "2026-11-17T00:00:00.000Z", manual: true });
    expect(profileHarvestInFlight({ runs: [run("PENDING")] })).toBe(true);
    expect(profileHarvestInFlight({ runs: [run("RUNNING"), run("COMPLETED")] })).toBe(true);
    expect(profileHarvestInFlight({ runs: [run("COMPLETED"), run("FAILED")] })).toBe(false);
    expect(profileHarvestInFlight({ runs: [] })).toBe(false);
  });
});
