/**
 * Dev-only data for C2 (docs/design/review-view-design.md §15.3): the version
 * list, the comparison and the「生成说明」of the the ordered sample samples.
 *
 *   /reviews/sample-order                      version 2 of 2 · real: the baseline had no items, no automatic comparison
 *   /reviews/sample-order-v1                   version 1 · SUPERSEDED (demo: shows version 2's content)
 *   /reviews/sample-compare                    version 2 · demo「上一版建议」(addressed / open / unknown)
 *   /reviews/sample-order/compare?from=sample-order-v1     no explanation yet;「生成说明」runs a demo one
 *   /reviews/sample-compare/compare?from=sample-order-v1   explanation READY (demo)
 *   /reviews/sample-reopened                   §18.3 round 2 · version 1 of an MR reopened once; round 1 has two expired versions
 *   /reviews/sample-reopened-g1                round 1 · version 3 · CLOSED
 *   /reviews/sample-reopened/compare?from=sample-reopened-g1     across the generation boundary
 *   /reviews/sample-reopened/compare?from=sample-reopened-g1v2   the baseline expired (410)
 *
 * The structural difference and the range-diff are real: the server code
 * (`structuralDiff`, `rangeDiff`) run on tests/fixtures/review-view-compare/
 * sample-versions.json, stored as fixtures/compare-sample.json.
 */

import type {
  ReviewViewComparisonMeta,
  ReviewViewCompareExplanation,
  ReviewViewCompareResponse,
  ReviewViewPreviousComparison,
  ReviewViewRangeDiff,
  ReviewViewStructuralDiff,
  ReviewViewVersion,
} from "@ci-agent/shared";

import { ApiError } from "../../api.ts";
import compare688 from "./fixtures/compare-sample.json";

const V1_SHA = "0000000000000000000000000000000000000007";
const V2_SHA = "0000000000000000000000000000000000000003";

/** Every 688 sample is the newer of two versions, except `sample-order-v1`; the `sample-reopened*` ones span two generations (§18.3). */
export const COMPARE_SAMPLES = new Set(["sample-order", "sample-order-v1", "sample-compare", "sample-reopened", "sample-reopened-g1"]);

const ROUND1_CLOSED_AT = "2026-11-03T10:12:00.000Z";

export function devVersions(id: string): ReviewViewVersion[] {
  if (id.startsWith("sample-reopened")) {
    const expired = { status: "EXPIRED" as const, readyAt: null, units: null, current: false, expired: true, closedAt: ROUND1_CLOSED_AT };
    return [
      { id: "sample-reopened-g1v1", version: 1, generation: 1, headSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", createdAt: "2026-11-02T02:05:00.000Z", ...expired },
      { id: "sample-reopened-g1v2", version: 2, generation: 1, headSha: "da5677bf0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f", createdAt: "2026-11-02T07:40:00.000Z", ...expired },
      { id: "sample-reopened-g1", version: 3, generation: 1, headSha: V1_SHA, status: "CLOSED", createdAt: "2026-11-03T01:00:00.000Z", readyAt: "2026-11-03T01:20:00.000Z", units: 30, current: true, expired: false, closedAt: ROUND1_CLOSED_AT },
      { id: "sample-reopened", version: 1, generation: 2, headSha: V2_SHA, status: "READY", createdAt: "2026-11-06T08:11:58.305Z", readyAt: "2026-11-06T08:20:41.846Z", units: 22, current: true, expired: false, closedAt: null },
    ];
  }
  const newer = id === "sample-compare" ? "sample-compare" : "sample-order";
  return [
    { id: "sample-order-v1", version: 1, generation: 1, headSha: V1_SHA, status: "SUPERSEDED", createdAt: "2026-11-06T04:00:09.325Z", readyAt: "2026-11-06T06:06:46.918Z", units: 30, current: false, expired: false, closedAt: null },
    { id: newer, version: 2, generation: 1, headSha: V2_SHA, status: "READY", createdAt: "2026-11-06T08:11:58.305Z", readyAt: "2026-11-06T08:20:41.846Z", units: 22, current: true, expired: false, closedAt: null },
  ];
}

/** The token counts of the real versions (`stats.tokens`); the baseline had no items, so no comparison round ran. */
export const DEV_VIEW_TOKENS = { "sample-order": 1_234_567, "sample-order-v1": 2_345_678, "sample-compare": 1_234_567, "sample-reopened": 1_234_567, "sample-reopened-g1": 2_345_678 } as Record<string, number>;

/** sample-compare: the「有建议时」demo of §15.3.2, one item per status. */
export function devPreviousComparison(): ReviewViewPreviousComparison {
  return {
    comparisonId: "dev-auto",
    fromViewId: "sample-order-v1",
    fromHeadSha: V1_SHA,
    status: "READY",
    tokens: 42_180,
    counts: { addressed: 1, open: 1, unknown: 1 },
    items: [
      {
        itemId: "g5.u3.s1",
        unitId: "g5.u3",
        text: "为 API Key 列表补充无权限时禁用创建、启停、编辑、删除的测试",
        status: "open",
        note: "g5.u3 仍只补了必填参数，没有拒绝路径的断言",
        evidenceIds: ["c.e1"],
      },
      {
        itemId: "g3.u2.s1",
        unitId: "g3.u2",
        text: "Synthetic text 8",
        status: "addressed",
        note: "守卫在权限属于其他工作空间时显示加载中",
        evidenceIds: ["g1.e1"],
      },
      {
        itemId: "g6.u1.s1",
        unitId: "g6.u1",
        text: "确认 CSP 端没有因新增必填参数失去操作能力",
        status: "unknown",
        note: "（证据未核实）CSP 页面传入的能力映射未找到对应源码行",
        evidenceIds: [],
      },
    ],
    evidence: [
      {
        id: "c.e1",
        label: "既有列表测试补齐参数",
        kind: "source",
        path: "src/apps/ws/views/api-key/__tests__/ApiKeyList.spec.ts",
        startLine: 12,
        endLine: 30,
        verification: "verified",
      },
    ],
  };
}

const EXPLANATION: ReviewViewCompareExplanation = {
  summary:
    "第二版补上了导航的权限锁定：共享导航组件新增 locked 状态，工作空间菜单按读取权限锁定，底部管理入口只在平台权限非空时出现；守卫与权限加载的主链与第一版一致，只是拆分方式从 8 组合并为 5 组。",
  items: [
    { title: "新增导航权限锁定", detail: "RouterNav.vue 本版新加入 MR，菜单项可以接收 locked；AppIndex.vue 的菜单按读取权限传入 locked。", unitIds: ["g1.u5"], evidenceIds: [] },
    { title: "管理入口按平台权限显示", detail: "AppIndex.vue 底部的管理入口改为只在平台权限非空时显示。", unitIds: ["g1.u6"], evidenceIds: [] },
    { title: "守卫错误态收紧", detail: "AdminRoutePermissionGuard.vue 与 WorkspaceRoutePermissionGuard.vue 去掉了几行重复判断，行为不变。", unitIds: ["g1.u3", "g1.u4"], evidenceIds: [] },
  ],
  evidence: [],
};

interface DevCompareState {
  /** When「生成说明」was asked for; the demo explanation is READY one poll later. */
  requestedAt: number | null;
}

const states = new Map<string, DevCompareState>();

function meta(status: ReviewViewComparisonMeta["status"], requestedAt: string, tokens: number | null): ReviewViewComparisonMeta {
  return {
    id: "dev-manual",
    kind: "manual",
    status,
    taskId: null,
    triggeredBy: { userId: 7, username: "sample-maintainer", name: "Sample Maintainer" },
    tokens,
    createdAt: requestedAt,
    readyAt: status === "READY" ? requestedAt : null,
  };
}

export async function devCompare(toId: string, fromId: string): Promise<ReviewViewCompareResponse> {
  await new Promise((resolve) => window.setTimeout(resolve, 300));
  const versions = devVersions(toId);
  const to = versions.find((version) => version.id === toId);
  const from = versions.find((version) => version.id === fromId);
  if (!to || !from || from.id === to.id) throw new ApiError(404, "找不到要对比的版本");
  if (from.expired) throw new ApiError(410, "该版本已过期删除，不能用作对比基线");
  const base = {
    from,
    to,
    structural: compare688.structural as ReviewViewStructuralDiff,
    rangeDiff: compare688.rangeDiff as ReviewViewRangeDiff,
  };
  if (toId === "sample-compare") {
    return { ...base, explanation: EXPLANATION, comparison: meta("READY", "2026-11-09T02:42:00.000Z", 186_240), estimate: { tokens: 186_240, samples: 1 }, capabilities: { explain: false, reason: "已有这两个版本的说明" } };
  }
  const requestedAt = states.get(toId)?.requestedAt ?? null;
  if (requestedAt === null) {
    return { ...base, estimate: { tokens: null, samples: 0 }, capabilities: { explain: true } };
  }
  const at = new Date(requestedAt).toISOString();
  if (Date.now() - requestedAt < 4_000) {
    return { ...base, comparison: meta("GENERATING", at, null), estimate: { tokens: null, samples: 0 }, capabilities: { explain: false, reason: "说明正在生成" } };
  }
  return { ...base, explanation: EXPLANATION, comparison: meta("READY", at, 186_240), estimate: { tokens: null, samples: 0 }, capabilities: { explain: false, reason: "已有这两个版本的说明" } };
}

export async function devExplain(toId: string): Promise<ReviewViewComparisonMeta> {
  await new Promise((resolve) => window.setTimeout(resolve, 300));
  const requestedAt = Date.now();
  states.set(toId, { requestedAt });
  return meta("GENERATING", new Date(requestedAt).toISOString(), null);
}
