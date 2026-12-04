import { describe, expect, it } from "vitest";

import type { FindingOutcomeRecord, ProfileRule, ProfileSettings } from "../packages/shared/src/index.ts";
import { DEFAULT_PROFILE_SETTINGS } from "../packages/shared/src/index.ts";
import {
  calibrationCandidates,
  falsePositiveStats,
  FINDING_DISAGREE_PHRASES,
  independentSignalCount,
  isRevivedProfileRule,
  judgeFindingOutcome,
  negativeDisableDecisions,
  profileRevivedNote,
  promotionDecision,
  replyDisagrees,
  ruleOutcomeTally,
} from "../apps/server/src/modules/project-profile/outcome.ts";

/** docs/design/project-profile-design.md §2.2.1, §2.2.6, §2.2.7, §2.2.9. */

const NOW = "2026-11-17T00:00:00.000Z";
const daysAgo = (days: number) => new Date(new Date(NOW).getTime() - days * 24 * 60 * 60 * 1000).toISOString();

let nextIndex = 0;
function outcome(overrides: Partial<FindingOutcomeRecord>): FindingOutcomeRecord {
  nextIndex += 1;
  return {
    id: `o${nextIndex}`,
    projectId: 2048,
    mergeRequestIid: 1,
    reviewTaskId: `task-${nextIndex}`,
    findingIndex: 0,
    category: "nitpick",
    severity: "low",
    outcome: "rejected",
    signal: "resolved_unchanged",
    decidedAt: daysAgo(1),
    createdAt: daysAgo(1),
    ...overrides,
  };
}

function many(count: number, overrides: Partial<FindingOutcomeRecord>): FindingOutcomeRecord[] {
  return Array.from({ length: count }, (_, index) => outcome({ mergeRequestIid: index + 1, ...overrides }));
}

describe("judgeFindingOutcome", () => {
  it("counts a resolved discussion whose anchored lines changed as accepted", () => {
    expect(judgeFindingOutcome({ resolved: true, anchorChanged: true })).toEqual({ outcome: "accepted", signal: "fixed" });
    // A reply does not overturn a fix that happened.
    expect(judgeFindingOutcome({ resolved: true, anchorChanged: true, replies: ["won't fix"] })).toEqual({ outcome: "accepted", signal: "fixed" });
  });

  it("counts resolving without a change as rejected, ahead of any reply", () => {
    expect(judgeFindingOutcome({ resolved: true, anchorChanged: false })).toEqual({ outcome: "rejected", signal: "resolved_unchanged" });
    expect(judgeFindingOutcome({ resolved: true, anchorChanged: false, replies: ["不修复"] }))
      .toEqual({ outcome: "rejected", signal: "resolved_unchanged" });
  });

  it("rejects on a disagreeing reply or stance when not resolved-unchanged", () => {
    expect(judgeFindingOutcome({ resolved: false, anchorChanged: false, replies: ["这里暂不处理，下个迭代再说"] }))
      .toEqual({ outcome: "rejected", signal: "replied_disagree" });
    expect(judgeFindingOutcome({ resolved: false, replies: ["That's As Designed."] }))
      .toEqual({ outcome: "rejected", signal: "replied_disagree" });
    expect(judgeFindingOutcome({ resolved: false, replies: ["我觉得没必要，这个参数调用方保证不为空"], agentStance: "disagree" }))
      .toEqual({ outcome: "rejected", signal: "replied_disagree" });
  });

  it("treats a changed but unresolved finding, an agreeing reply and an unclear stance as ignored", () => {
    expect(judgeFindingOutcome({ resolved: false, anchorChanged: true })).toEqual({ outcome: "ignored", signal: "open_at_merge" });
    expect(judgeFindingOutcome({ resolved: false, replies: ["好的，已改"], agentStance: "agree" })).toEqual({ outcome: "ignored", signal: "open_at_merge" });
    expect(judgeFindingOutcome({ resolved: false, agentStance: "unclear" })).toEqual({ outcome: "ignored", signal: "open_at_merge" });
  });

  it("does not guess when a resolved discussion's anchor could not be mapped", () => {
    expect(judgeFindingOutcome({ resolved: true })).toEqual({ outcome: "ignored", signal: "open_at_merge" });
    expect(judgeFindingOutcome({ resolved: true, replies: ["wontfix"] })).toEqual({ outcome: "rejected", signal: "replied_disagree" });
  });
});

describe("replyDisagrees", () => {
  it("matches every phrase case-insensitively, curly apostrophes included", () => {
    for (const phrase of FINDING_DISAGREE_PHRASES) expect(replyDisagrees(`  ${phrase.toUpperCase()}  `)).toBe(true);
    expect(replyDisagrees("Won’t  fix, it is intentional")).toBe(true);
    expect(replyDisagrees("fixed in 3f2a")).toBe(false);
    expect(replyDisagrees("")).toBe(false);
  });
});

describe("falsePositiveStats", () => {
  it("groups the last 90 days by category × severity and withholds a rate below 10 decided samples", () => {
    const stats = falsePositiveStats([
      ...many(7, { outcome: "rejected" }),
      ...many(2, { outcome: "accepted" }),
      ...many(5, { outcome: "ignored" }),
      outcome({ outcome: "rejected", decidedAt: daysAgo(91) }),
      outcome({ outcome: "rejected", decidedAt: daysAgo(-1) }),
      outcome({ category: "issue", severity: "high", outcome: "accepted" }),
    ], NOW);
    expect(stats).toEqual([
      { category: "issue", severity: "high", accepted: 1, rejected: 0, ignored: 0, rate: null, mergeRequestIids: [1] },
      { category: "nitpick", severity: "low", accepted: 2, rejected: 7, ignored: 5, rate: null, mergeRequestIids: [1, 2, 3, 4, 5, 6, 7] },
    ]);
  });

  it("computes the rate from accepted + rejected only, at exactly 10 samples", () => {
    const [group] = falsePositiveStats([...many(6, { outcome: "rejected" }), ...many(4, { outcome: "accepted" }), ...many(3, { outcome: "ignored" })], NOW);
    expect(group).toMatchObject({ accepted: 4, rejected: 6, ignored: 3, rate: 0.6 });
  });

  it("keeps the boundary sample decided exactly 90 days ago", () => {
    const [group] = falsePositiveStats([outcome({ decidedAt: daysAgo(90) })], NOW);
    expect(group!.rejected).toBe(1);
  });

  it("normalizes taxonomy aliases and missing values", () => {
    const stats = falsePositiveStats([
      outcome({ category: "nit", severity: "低" }),
      outcome({ category: undefined, severity: undefined }),
    ], NOW);
    expect(stats.map((group) => `${group.category}/${group.severity}`)).toEqual(["nitpick/low", "unknown/unknown"]);
  });
});

describe("calibrationCandidates", () => {
  it("proposes an avoid rule for a group at or above 60%, worded as the design shows", () => {
    const stats = falsePositiveStats([...many(18, { outcome: "rejected", category: "style" }), ...many(7, { outcome: "accepted", category: "style" })], NOW);
    expect(calibrationCandidates(stats)).toEqual([{
      dedupeKey: "calibration:style/low",
      findingCategory: "style",
      severity: "low",
      title: "少提 style/low 类意见",
      body: "本项目 style/low 类意见近 90 天否决率 72%（18/25）。除非能说明具体后果，否则不要提。",
      category: "style",
      strength: "avoid",
      origin: "calibration",
      pathGlobs: [],
      rate: 0.72,
      rejected: 18,
      decided: 25,
      signalCount: 18,
    }]);
  });

  it("includes exactly 60%, skips just below and groups without a rate", () => {
    const at = falsePositiveStats([...many(6, { outcome: "rejected" }), ...many(4, { outcome: "accepted" })], NOW);
    expect(calibrationCandidates(at)).toHaveLength(1);
    // A finding category that is not a rule category becomes a style rule; the key keeps the original.
    expect(calibrationCandidates(at)[0]).toMatchObject({ dedupeKey: "calibration:nitpick/low", category: "style" });
    const below = falsePositiveStats([...many(11, { outcome: "rejected" }), ...many(8, { outcome: "accepted" })], NOW);
    expect(calibrationCandidates(below)).toEqual([]);
    const thin = falsePositiveStats(many(9, { outcome: "rejected" }), NOW);
    expect(calibrationCandidates(thin)).toEqual([]);
  });

  it("gives the same key on every run for the same group", () => {
    const stats = falsePositiveStats(many(12, { outcome: "rejected", category: "suggestion", severity: "medium" }), NOW);
    expect(calibrationCandidates(stats)[0]!.dedupeKey).toBe(calibrationCandidates(stats)[0]!.dedupeKey);
    expect(calibrationCandidates(stats)[0]!.dedupeKey).toBe("calibration:suggestion/medium");
  });
});

describe("ruleOutcomeTally", () => {
  it("counts accepted and rejected per cited seq within 90 days, once per finding", () => {
    const tally = ruleOutcomeTally([
      outcome({ ruleSeqs: [3, 3, 5], outcome: "rejected" }),
      outcome({ ruleSeqs: [3], outcome: "accepted" }),
      outcome({ ruleSeqs: [3], outcome: "ignored" }),
      outcome({ ruleSeqs: [3], outcome: "rejected", decidedAt: daysAgo(120) }),
      outcome({ outcome: "rejected" }),
    ], NOW);
    expect(Object.fromEntries(tally)).toEqual({ 3: { accepted: 1, rejected: 1 }, 5: { accepted: 0, rejected: 1 } });
  });
});

describe("negativeDisableDecisions", () => {
  const settings: Pick<ProfileSettings, "negativeAutoDisable" | "negativeDisableThreshold" | "negativeDisableRate"> = DEFAULT_PROFILE_SETTINGS;
  const rules: Array<Pick<ProfileRule, "seq" | "status">> = [
    { seq: 1, status: "active" },
    { seq: 2, status: "active" },
    { seq: 3, status: "candidate" },
    { seq: 4, status: "active" },
    { seq: 5, status: "active" },
  ];
  const tally = new Map([
    [1, { accepted: 2, rejected: 6 }], // 75%, 6 ≥ 5
    [2, { accepted: 3, rejected: 6 }], // 67% < 70%
    [3, { accepted: 0, rejected: 9 }], // not active
    [4, { accepted: 0, rejected: 4 }], // below threshold
    [5, { accepted: 3, rejected: 7 }], // exactly 70%
  ]);

  it("disables an active rule at or above both the count and the rate", () => {
    expect(negativeDisableDecisions(rules, tally, settings)).toEqual([
      { seq: 1, statusNote: "近 90 天被否决 6 次（否决率 75%），系统自动停用" },
      { seq: 5, statusNote: "近 90 天被否决 7 次（否决率 70%），系统自动停用" },
    ]);
  });

  it("decides nothing when the setting is off, and follows custom thresholds", () => {
    expect(negativeDisableDecisions(rules, tally, { ...settings, negativeAutoDisable: false })).toEqual([]);
    expect(negativeDisableDecisions(rules, tally, { ...settings, negativeDisableThreshold: 4, negativeDisableRate: 1 }).map((item) => item.seq)).toEqual([4]);
  });
});

describe("independentSignalCount", () => {
  it("counts distinct MRs, and each evidence without an MR once", () => {
    expect(independentSignalCount([])).toBe(0);
    expect(independentSignalCount([{ mergeRequestIid: 1 }, { mergeRequestIid: 1 }, { mergeRequestIid: 2 }, {}, {}])).toBe(4);
  });
});

describe("promotionDecision", () => {
  const evidence = (iids: number[]) => iids.map((iid, index) => ({ id: `e${index}`, kind: "mr_note" as const, mergeRequestIid: iid, observedAt: daysAgo(3) }));
  const candidate = (overrides: Partial<Parameters<typeof promotionDecision>[0]> = {}): Parameters<typeof promotionDecision>[0] => ({
    origin: "harvest_comment",
    status: "candidate",
    strength: "should",
    evidence: evidence([1, 2, 3]),
    ...overrides,
  });
  const threshold = { promotionPolicy: "threshold" as const, promotionThreshold: 3, promotionDelayDays: 0 };

  it("never promotes manual, avoid, non-candidate or revived rules", () => {
    const auto = { ...threshold, promotionPolicy: "auto" as const };
    expect(promotionDecision(candidate({ origin: "manual" }), auto, NOW)).toEqual({ action: "none" });
    expect(promotionDecision(candidate({ strength: "avoid" }), auto, NOW)).toEqual({ action: "none" });
    expect(promotionDecision(candidate({ origin: "calibration", strength: "avoid" }), auto, NOW)).toEqual({ action: "none" });
    expect(promotionDecision(candidate({ status: "active" }), auto, NOW)).toEqual({ action: "none" });
    expect(promotionDecision(candidate({ statusNote: profileRevivedNote("2026-11-02T03:00:00.000Z", 6) }), auto, NOW)).toEqual({ action: "none" });
  });

  it("follows the policy: manual none, auto activate", () => {
    expect(promotionDecision(candidate(), { ...threshold, promotionPolicy: "manual" }, NOW)).toEqual({ action: "none" });
    expect(promotionDecision(candidate({ origin: "harvest_fix", evidence: [] }), { ...threshold, promotionPolicy: "auto" }, NOW)).toEqual({ action: "activate" });
  });

  it("threshold: none below, activate at it without a delay", () => {
    expect(promotionDecision(candidate({ evidence: evidence([1, 1, 2]) }), threshold, NOW)).toEqual({ action: "none" });
    expect(promotionDecision(candidate(), threshold, NOW)).toEqual({ action: "activate" });
  });

  it("threshold with a delay: schedules once, waits, then activates when due", () => {
    const delayed = { ...threshold, promotionDelayDays: 7 };
    expect(promotionDecision(candidate(), delayed, NOW)).toEqual({ action: "schedule", setDueAt: "2026-11-24T00:00:00.000Z" });
    expect(promotionDecision(candidate({ promotionDueAt: "2026-11-24T00:00:00.000Z" }), delayed, NOW)).toEqual({ action: "none" });
    expect(promotionDecision(candidate({ promotionDueAt: NOW }), delayed, NOW)).toEqual({ action: "activate" });
    expect(promotionDecision(candidate({ promotionDueAt: "2026-11-10T00:00:00.000Z" }), delayed, NOW)).toEqual({ action: "activate" });
  });
});

describe("revived marker", () => {
  it("writes the design's wording in UTC+8 and recognizes it", () => {
    const note = profileRevivedNote("2026-11-01T17:00:00.000Z", 6);
    expect(note).toBe("曾于 11/02 驳回，新增证据 6 条");
    expect(isRevivedProfileRule({ statusNote: note })).toBe(true);
    expect(isRevivedProfileRule({ statusNote: "已迁移 dayjs" })).toBe(false);
    expect(isRevivedProfileRule({})).toBe(false);
  });
});

describe("replyDisagrees substring guard", () => {
  it("does not read 不改变 / 改不改 as a refusal", async () => {
    const { replyDisagrees } = await import("../apps/server/src/modules/project-profile/outcome.ts");
    expect(replyDisagrees("这里行为不改变，只是重构")).toBe(false);
    expect(replyDisagrees("改不改都行")).toBe(false);
    expect(replyDisagrees("as designed，暂不处理")).toBe(true);
  });
});
