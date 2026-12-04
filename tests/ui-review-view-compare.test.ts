import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ReviewViewCompareResponse,
  ReviewViewPreviousComparison,
  ReviewViewStructuralDiff,
  ReviewViewRangeDiff,
  ReviewViewVersion,
} from "../packages/shared/src/index.ts";

import {
  approxTokens,
  compareHref,
  compareNeedsPolling,
  compareTitle,
  crossGenerationNotice,
  estimateText,
  exactTokens,
  expiredMeta,
  explainControl,
  fromOptionGroups,
  generationSegments,
  isComparable,
  isLatest,
  isDowngraded,
  mergeSourcesOf,
  previousItemsByUnit,
  previousStateText,
  previousVersionOf,
  rangeDiffHeadline,
  rangeStatusText,
  spansGenerations,
  structuralSections,
  toOptions,
  triggeredByText,
  versionLabel,
  versionMeta,
  versionName,
  versionTime,
} from "../apps/web/src/views/review/compare.ts";
import { PreviousSuggestions, VersionPicker, ViewTokens } from "../apps/web/src/views/review/CompareViews.tsx";
import { TokenUsageDashboardView } from "../apps/web/src/views/TokenUsageDashboardView.tsx";
import { getReviewViewVersions, type TokenUsageDashboard } from "../apps/web/src/api.ts";

/**
 * docs/design/review-view-design.md §15.3 / §15.4 (C2, console): the pure half
 * of the version picker, 「上一版建议」 and the comparison page, plus the
 * server-rendered markup of the pieces that need no effects. The comparison
 * data is the real the ordered sample pair (fixtures/compare-sample.json, computed by C1's
 * `structuralDiff` / `rangeDiff`).
 */

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};
const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };

const compare688 = JSON.parse(readFileSync(new URL("../apps/web/src/views/review/fixtures/compare-sample.json", import.meta.url), "utf8")) as {
  structural: ReviewViewStructuralDiff;
  rangeDiff: ReviewViewRangeDiff;
};

function version(id: string, number: number, extra: Partial<ReviewViewVersion> = {}): ReviewViewVersion {
  return {
    id,
    version: number,
    generation: 1,
    headSha: `${id}aaaaaaaaaaaa`,
    status: "SUPERSEDED",
    createdAt: "2026-11-06T04:00:09.325Z",
    readyAt: "2026-11-06T06:06:46.918Z",
    units: 10,
    current: false,
    expired: false,
    closedAt: null,
    ...extra,
  };
}

function response(extra: Partial<ReviewViewCompareResponse> = {}): ReviewViewCompareResponse {
  return {
    from: version("a", 1),
    to: version("b", 2, { status: "READY", current: true }),
    structural: compare688.structural,
    rangeDiff: compare688.rangeDiff,
    estimate: { tokens: null, samples: 0 },
    capabilities: { explain: true },
    ...extra,
  };
}

function previous(extra: Partial<ReviewViewPreviousComparison> = {}): ReviewViewPreviousComparison {
  return {
    comparisonId: "c1",
    fromViewId: "a",
    fromHeadSha: "123abcd000000000000000000000000000000007",
    status: "READY",
    tokens: 42_180,
    counts: { addressed: 1, open: 1, unknown: 1 },
    items: [
      { itemId: "g5.u3.s1", unitId: "g5.u3", text: "补拒绝路径的测试", status: "open", note: "仍没有断言", evidenceIds: ["c.e1"] },
      { itemId: "g5.u3.s2", unitId: "g5.u3", text: "补启停测试", status: "addressed", note: "已补", evidenceIds: [] },
      { itemId: "g6.u1.s1", unitId: "g6.u1", text: "确认 CSP 端", status: "unknown", note: "（证据未核实）没找到", evidenceIds: [] },
    ],
    evidence: [{ id: "c.e1", label: "既有测试", kind: "source", path: "a.spec.ts", startLine: 1, endLine: 2, verification: "verified" }],
    ...extra,
  };
}

describe("versions (§15.3.3)", () => {
  const versions = [
    version("a", 1),
    version("b", 2, { status: "FAILED", units: null }),
    version("c", 3, { status: "GENERATING", units: null }),
    version("d", 4, { status: "READY", current: true }),
  ];

  it("labels a version in Shanghai time", () => {
    expect(versionLabel(versions[3]!, versions)).toBe("版本 4（当前）");
    expect(versionLabel(versions[0]!, versions)).toBe("版本 1");
    expect(versionTime(versions[0]!)).toBe("11-06 14:06");
    expect(versionTime({ readyAt: null, createdAt: "2026-11-06T08:11:58.305Z" })).toBe("11-06 16:11");
    expect(versionMeta(versions[0]!)).toBe("aaaaaaa · 11-06 14:06 · SUPERSEDED");
  });

  it("compares only organized versions, and starts from the newest comparable older one", () => {
    expect(versions.map(isComparable)).toEqual([true, false, false, true]);
    expect(previousVersionOf(versions, "d")?.id).toBe("a");
    expect(previousVersionOf(versions, "a")).toBeUndefined();
    expect(previousVersionOf(versions, "unknown")).toBeUndefined();
    expect(compareHref("d", "a")).toBe("/reviews/d/compare?from=a");
  });

  it("renders the picker closed with the current version, and nothing for a view not in the list", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(VersionPicker, { versions, viewId: "d" })));
    expect(html).toContain("版本 4（当前）");
    expect(html).toContain("daaaaaa · 11-06 14:06 · READY");
    expect(html).toContain('aria-expanded="false"');
    expect(renderToStaticMarkup(createElement(MemoryRouter, null, createElement(VersionPicker, { versions, viewId: "zz" })))).toBe("");
  });
});

describe("the version list request", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks for every generation (§18.3.2), so a view from before the MR was reopened finds its versions and the newer ones", async () => {
    const fetchMock = vi.fn(async () => new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await getReviewViewVersions(42, 688);
    expect(fetchMock).toHaveBeenCalledWith("/api/merge-requests/42/688/review-views?generation=all", { credentials: "same-origin" });
  });
});

describe("versions across generations (§18.3.3)", () => {
  const closedAt = "2026-11-03T10:12:00.000Z";
  const reopened = [
    version("e1", 1, { status: "EXPIRED", units: null, readyAt: null, expired: true, closedAt }),
    version("e2", 2, { status: "EXPIRED", units: null, readyAt: null, expired: true, closedAt }),
    version("r1", 3, { status: "CLOSED", units: 30, current: true, closedAt }),
    version("s1", 1, { generation: 2, status: "SUPERSEDED", units: 22 }),
    version("s2", 2, { generation: 2, status: "READY", units: 22, current: true }),
  ];

  it("names versions「第 N 轮 · 版本 M」only once the list spans generations, and calls only the newest one「当前」", () => {
    expect(spansGenerations(reopened)).toBe(true);
    expect(versionLabel(reopened[4]!, reopened)).toBe("第 2 轮 · 版本 2（当前）");
    // Round 1's last version is the newest of its generation, but not「当前」.
    expect(versionLabel(reopened[2]!, reopened)).toBe("第 1 轮 · 版本 3");
    expect(versionName(reopened[0]!, reopened)).toBe("第 1 轮 · 版本 1");
    expect(isLatest(reopened[2]!, reopened)).toBe(false);
    expect(spansGenerations(reopened.slice(3))).toBe(false);
    expect(versionLabel(reopened[4]!, reopened.slice(3))).toBe("版本 2（当前）");
  });

  it("cuts the list into generations, the newest on top and newest first inside", () => {
    const segments = generationSegments(reopened);
    expect(segments.map((segment) => [segment.heading, segment.versions.map((entry) => entry.id)])).toEqual([
      ["第 2 轮 · 进行中", ["s2", "s1"]],
      ["第 1 轮 · 11-03 关闭", ["r1", "e2", "e1"]],
    ]);
    expect(expiredMeta(reopened[0]!)).toBe("11-03 关闭，已超过保留期");
  });

  it("never takes an expired version as the baseline, and starts across the boundary when the round has nothing older", () => {
    expect(isComparable(reopened[0]!)).toBe(false);
    expect(previousVersionOf(reopened, "s1")?.id).toBe("r1");
    expect(previousVersionOf(reopened, "s2")?.id).toBe("s1");
    expect(previousVersionOf(reopened, "r1")).toBeUndefined();
    // The whole first round expired: nothing to compare with.
    const allExpired = [reopened[0]!, reopened[1]!, { ...reopened[2]!, status: "EXPIRED" as const, units: null, expired: true }, reopened[3]!];
    expect(previousVersionOf(allExpired, "s1")).toBeUndefined();
  });

  it("lists expired versions in「从」as disabled options, grouped by generation", () => {
    const groups = fromOptionGroups(reopened, reopened[4]!);
    expect(groups.map((group) => [group.label, group.options.map((option) => [option.version.id, option.disabled])])).toEqual([
      ["第 2 轮（进行中）", [["s1", false]]],
      ["第 1 轮（11-03 关闭）", [["r1", false], ["e2", true], ["e1", true]]],
    ]);
    expect(toOptions(reopened, reopened[2], "r1").map((entry) => entry.id)).toEqual(["s1", "s2"]);
  });

  it("titles a comparison across generations and explains the boundary; within one generation, no notice", () => {
    expect(compareTitle(reopened[2]!, reopened[4]!, reopened)).toBe("第 1 轮 · 版本 3 → 第 2 轮 · 版本 2");
    expect(crossGenerationNotice(reopened[2]!, reopened[4]!)).toBe(
      "跨轮对比：两个版本之间 MR 曾关闭并重新打开（第 1 轮于 11-03 关闭）。单元对应按内容重新计算；range-diff 比较的是两版 MR 补丁本身，目标分支在此期间的变化不会混进来。",
    );
    expect(crossGenerationNotice(reopened[3]!, reopened[4]!)).toBeNull();
    expect(compareTitle(reopened[3]!, reopened[4]!, reopened.slice(3))).toBe("版本 1 → 版本 2");
  });

  it("renders the picker closed with the round in its label", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(VersionPicker, { versions: reopened, viewId: "s2" })));
    expect(html).toContain("第 2 轮 · 版本 2（当前）");
  });
});

describe("the comparison page keeps polling", () => {
  it("re-arms the poll after every request, failed ones too", () => {
    const source = readFileSync(new URL("../apps/web/src/views/review/CompareViews.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/\.finally\(\(\) => \{\s*if \(!cancelled\) setSettled\(\(count\) => count \+ 1\);/);
    expect(source).toContain("}, [polling, settled]);");
  });
});

describe("tokens (§15.4)", () => {
  it("writes exact counts under the intent and 万 elsewhere", () => {
    expect(exactTokens(1_234_567)).toBe("1,234,567 token");
    expect(approxTokens(42_180)).toBe("约 4.2 万 token");
    expect(approxTokens(186_240)).toBe("约 18.6 万 token");
    expect(approxTokens(30_000)).toBe("约 3 万 token");
    expect(approxTokens(12_345_678)).toBe("约 1235 万 token");
    expect(approxTokens(800)).toBe("800 token");
  });

  it("estimates from the project's history only (§15.9-7)", () => {
    expect(estimateText({ tokens: null, samples: 0 })).toBe("暂无历史数据，无法预估");
    expect(estimateText({ tokens: 186_240, samples: 3 })).toBe("预计约 18.6 万 token（本项目最近 3 次的中位数）");
    expect(estimateText({ tokens: 900, samples: 1 })).toBe("预计 900 token（本项目最近 1 次的中位数）");
  });

  it("shows the view and its automatic comparison side by side, and nothing for views without counts", () => {
    const html = renderToStaticMarkup(createElement(ViewTokens, { stats: { units: 1, humanUnits: 0, hunks: 1, changedLines: 1, evidence: 0, unverified: 0, tokens: 1_234_567, compareTokens: 0 } }));
    expect(html).toContain("视图生成 1,234,567 token");
    expect(html).toContain("自动对比 0 token");
    const older = renderToStaticMarkup(createElement(ViewTokens, { stats: { units: 1, humanUnits: 0, hunks: 1, changedLines: 1, evidence: 0, unverified: 0, tokens: 5 } }));
    expect(older).not.toContain("自动对比");
    expect(renderToStaticMarkup(createElement(ViewTokens, { stats: null }))).toBe("");
  });

  it("splits the review view's tokens into three parts on the dashboard", () => {
    const part = (totalTokens: number, taskCount: number) => ({ total: { inputTokens: totalTokens, outputTokens: 0, cachedInputTokens: 0, totalTokens }, taskCount });
    const html = renderToStaticMarkup(createElement(TokenUsageDashboardView, { dashboard: dashboard({ generate: part(1_500_000, 3), autoCompare: part(500_000, 2), manualCompare: part(0, 0) }) }));
    expect(html).toContain("审查视图 · 今日");
    expect(html).toContain("视图生成");
    expect(html).toContain("自动对比");
    expect(html).toContain("手动对比");
    expect(html).toContain("75.0%");
    expect(html).toContain("25.0%");
    expect(html).toContain("3 个任务");
    // Servers before C1 send no split: no panel.
    expect(renderToStaticMarkup(createElement(TokenUsageDashboardView, { dashboard: dashboard(undefined) }))).not.toContain("审查视图 ·");
  });
});

describe("「上一版建议」(§15.3.2)", () => {
  it("groups the items by baseline unit, in order", () => {
    expect(previousItemsByUnit(previous()).map(({ unitId, items }) => [unitId, items.map((item) => item.itemId)])).toEqual([
      ["g5.u3", ["g5.u3.s1", "g5.u3.s2"]],
      ["g6.u1", ["g6.u1.s1"]],
    ]);
    expect(isDowngraded(previous().items[2]!)).toBe(true);
    expect(isDowngraded(previous().items[0]!)).toBe(false);
  });

  it("says when the round runs or failed instead of counting", () => {
    expect(previousStateText(previous())).toBeNull();
    expect(previousStateText(previous({ status: "GENERATING", tokens: null }))).toContain("正在对比");
    expect(previousStateText(previous({ status: "FAILED" }))).toBe("上一版建议的处理状态未能生成");
  });

  it("renders the counts, the baseline version and its own evidence", () => {
    const evidence = previous().evidence[0]!;
    const props = { comparison: previous(), versions: [version("a", 1)], evidenceById: (id: string) => (id === evidence.id ? evidence : undefined), onOpenEvidence: () => undefined };
    const card = renderToStaticMarkup(createElement(PreviousSuggestions, props));
    expect(card).toContain("上一版建议");
    expect(card).toContain("版本 1 · 123abcd");
    expect(card).toContain("约 4.2 万 token");
    expect(card).toMatch(/已处理 <strong>1<\/strong>/);
    expect(card).toContain("既有测试");
    expect(card).toContain("/reviews/a?unit=g5.u3");
    const row = renderToStaticMarkup(createElement(PreviousSuggestions, { ...props, compact: true }));
    expect(row).toContain("rv-guide-row");
    const failed = renderToStaticMarkup(createElement(PreviousSuggestions, { ...props, comparison: previous({ status: "FAILED", statusReason: "超时" }) }));
    expect(failed).toContain("上一版建议的处理状态未能生成：超时");
    expect(failed).not.toContain("已处理");
  });
});

describe("the comparison page (§15.3.4)", () => {
  it("sorts the the ordered sample rows: 2 added, 20 paired, the merge into g1.u1, g3.u3 without a successor", () => {
    const sections = structuralSections(compare688.structural);
    expect(sections.added.map((row) => row.to?.unitId)).toEqual(["g1.u5", "g1.u6"]);
    expect(sections.paired).toHaveLength(20);
    expect(sections.removed.map((row) => row.from?.unitId)).toEqual(["g3.u3"]);
    expect(mergeSourcesOf(compare688.structural, "g1.u1")).toEqual(["g1.u1", "g1.u4", "g2.u1"]);
    expect(mergeSourcesOf(compare688.structural, "g1.u5")).toBeUndefined();
  });

  it("labels range-diff files that entered the MR, and those the snapshots cannot judge", () => {
    expect(rangeDiffHeadline(compare688.rangeDiff)).toBe("7 个文件的补丁发生变化 · 59 个文件补丁未变");
    const addedFile = compare688.rangeDiff.files.find((file) => file.path === "src/demo/part-7.vue");
    expect(addedFile?.status).toBe("added_to_mr");
    expect(rangeStatusText(addedFile!)).toBe("本版新加入 MR");
    const base = { path: "x", added: [], reverted: [], addedLines: 0, revertedLines: 0 };
    expect(rangeStatusText({ ...base, status: "undetermined", binary: true })).toBe("二进制，无法判断");
    expect(rangeStatusText({ ...base, status: "undetermined", truncated: true })).toBe("被截断，无法判断");
    expect(rangeStatusText({ ...base, status: "removed_from_mr" })).toBe("本版移出 MR");
    expect(rangeStatusText({ ...base, status: "changed" })).toBeNull();
  });

  it("offers「生成说明」by the server's capabilities, waits while it runs, and allows a retry after a failure", () => {
    const meta = (status: "GENERATING" | "READY" | "FAILED") => ({ id: "m", kind: "manual" as const, status, taskId: "t", triggeredBy: { userId: 7, username: "sample-maintainer" }, tokens: status === "READY" ? 186_240 : null, createdAt: "2026-11-09T02:42:00.000Z", readyAt: null });
    expect(explainControl(response())).toEqual({ label: "生成说明", enabled: true });
    expect(explainControl(response({ capabilities: { explain: false, reason: "需要 Developer 及以上项目权限" } }))).toEqual({ label: "生成说明", enabled: false, reason: "需要 Developer 及以上项目权限" });
    expect(explainControl(response({ comparison: meta("GENERATING"), capabilities: { explain: false, reason: "说明正在生成" } }))).toEqual({ label: "说明生成中…", enabled: false });
    expect(explainControl(response({ comparison: meta("FAILED") }))).toEqual({ label: "重新生成说明", enabled: true });
    expect(explainControl(response({ comparison: meta("READY"), explanation: { summary: "s", items: [], evidence: [] } })).label).toBeNull();
    expect(compareNeedsPolling(response({ comparison: meta("GENERATING") }))).toBe(true);
    expect(compareNeedsPolling(response({ comparison: meta("READY") }))).toBe(false);
    expect(triggeredByText(meta("READY"))).toBe("sample-maintainer");
    expect(triggeredByText({ ...meta("READY"), triggeredBy: { userId: 9 } })).toBe("用户 9");
    expect(triggeredByText(undefined)).toBeNull();
  });

  it("is routed for /reviews/:id/compare", () => {
    const app = readFileSync(new URL("../apps/web/src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain('matchPath("/reviews/:id/compare", location.pathname)');
  });
});

describe("C2 dev data stays out of production", () => {
  it("is imported by the dev fixture only", () => {
    const sources = (dir: URL): Array<[string, string]> =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? sources(new URL(`${entry.name}/`, dir)) : /\.tsx?$/.test(entry.name) ? [[entry.name, readFileSync(new URL(entry.name, dir), "utf8")] as [string, string]] : [],
      );
    const importers = sources(new URL("../apps/web/src/", import.meta.url))
      .filter(([, source]) => /^import[^;]*dev-compare-fixture/m.test(source))
      .map(([name]) => name);
    expect(importers).toEqual(["dev-fixture.ts"]);
  });
});

function dashboard(reviewView: Parameters<typeof periodWith>[0]): TokenUsageDashboard {
  const period = periodWith(reviewView);
  return {
    generatedAt: "2026-11-10T00:00:00.000Z",
    timeZone: "Asia/Shanghai",
    periods: { day: period, week: period, month: period },
    daily: [],
    operations: {
      snapshot: { pending: 0, running: 0 },
      periods: { day: ops(), week: ops(), month: ops() },
      triggers: [],
      agents: [],
      statuses: [],
      daily: [],
    },
  };
}

function periodWith(reviewView: TokenUsageDashboard["periods"]["day"]["reviewView"]): TokenUsageDashboard["periods"]["day"] {
  const total = { inputTokens: 2_000_000, outputTokens: 0, cachedInputTokens: 0, totalTokens: 2_000_000 };
  return {
    startAt: "2026-11-10T00:00:00.000Z",
    total,
    unpricedTokens: 0,
    projects: [],
    breakdowns: { project: [], model: [], agent: [], actor: [] },
    ...(reviewView ? { reviewView } : {}),
  };
}

function ops() {
  return { taskCount: 0, completed: 0, failed: 0, cancelled: 0, superseded: 0, active: 0, durationSamples: 0 };
}
