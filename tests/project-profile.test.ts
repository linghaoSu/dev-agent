import { describe, expect, it } from "vitest";

import {
  estimateProfileTokens,
  matchesPathGlob,
  PROFILE_PREAMBLE,
  profileLanguageOf,
  profileRuleMatchesPath,
  renderProfileBlock,
  renderProfileRule,
  selectProfileRules,
  type ProfileRule,
} from "../packages/shared/src/index.ts";
import { matchesPathGlob as diffGlob } from "../apps/server/src/modules/review-view/diff.ts";
import { parseProfileRuleContent, parseProfileSettingsPatch, profileRuleFingerprint, ProfileValidationError } from "../apps/server/src/project-profile.ts";

let nextSeq = 1;
function rule(overrides: Partial<ProfileRule>): ProfileRule {
  const seq = overrides.seq ?? nextSeq++;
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
    triggers: ["review", "fix"],
    examples: {},
    pinned: false,
    origin: "manual",
    version: 1,
    injectCount: 0,
    citeCount: 0,
    acceptCount: 0,
    rejectCount: 0,
    evidence: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("project profile selection (design §2.1.3)", () => {
  it("keeps the review view's glob matcher as the one in shared", () => {
    expect(diffGlob).toBe(matchesPathGlob);
    expect(matchesPathGlob("src/api/**", "src/api/types/invoice.ts")).toBe(true);
    expect(matchesPathGlob("*.vue", "src/views/List.vue")).toBe(true);
  });

  it("estimates CJK at a token per character and the rest at four characters per token", () => {
    expect(estimateProfileTokens("abcd")).toBe(1);
    expect(estimateProfileTokens("金额用字符串")).toBe(6);
    expect(estimateProfileTokens("金额 amount")).toBe(2 + Math.ceil(7 / 4));
  });

  it("maps extensions to languages", () => {
    expect(profileLanguageOf("src/a.tsx")).toBe("ts");
    expect(profileLanguageOf("src/a.mjs")).toBe("js");
    expect(profileLanguageOf("src/List.vue")).toBe("vue");
    expect(profileLanguageOf("Makefile")).toBe("");
    expect(profileRuleMatchesPath(rule({ pathGlobs: ["src/**"], languages: ["vue"] }), "src/a.ts")).toBe(false);
    expect(profileRuleMatchesPath(rule({ pathGlobs: [], languages: [] }), "anything")).toBe(true);
  });

  it("selects only active rules of the trigger that match a changed path, ranked pinned → strength → specificity → cited → seq", () => {
    const rules = [
      rule({ seq: 1, strength: "should", pathGlobs: ["src/**"] }),
      rule({ seq: 2, strength: "must", pathGlobs: ["src/**"] }),
      rule({ seq: 3, strength: "should", pathGlobs: ["src/api/types/**"] }),
      rule({ seq: 4, strength: "avoid", pathGlobs: [] }),
      rule({ seq: 5, strength: "should", pathGlobs: ["src/**"], pinned: true }),
      rule({ seq: 6, strength: "should", pathGlobs: ["src/**"], lastCitedAt: "2026-11-10T00:00:00.000Z" }),
      rule({ seq: 7, status: "candidate" }),
      rule({ seq: 8, triggers: ["fix"] }),
      rule({ seq: 9, pathGlobs: ["docs/**"] }),
    ];
    const selection = selectProfileRules({ rules, paths: ["src/api/types/invoice.ts"], trigger: "review", budget: 5000, maxRules: 20 });
    expect(selection.selected.map((item) => item.rule.seq)).toEqual([5, 2, 4, 3, 6, 1]);
    expect(selection.unmatched.map((item) => item.seq)).toEqual([9]);
    expect(selection.selected.find((item) => item.rule.seq === 3)).toMatchObject({ matchedGlobs: ["src/api/types/**"], matchedPaths: ["src/api/types/invoice.ts"] });
  });

  it("cuts by rule count and by budget, examples first, and never exceeds the budget", () => {
    const rules = Array.from({ length: 6 }, (_, index) => rule({
      seq: index + 1,
      body: "金额字段一律使用 Decimal 字符串传输，禁止 number。".repeat(2),
      examples: { bad: "amount: number", good: "amount: string" },
    }));
    const byCount = selectProfileRules({ rules, paths: ["a.ts"], trigger: "review", budget: 10_000, maxRules: 2 });
    expect(byCount.selected).toHaveLength(2);
    expect(byCount.omitted.map((item) => item.reason)).toEqual(["max_rules", "max_rules", "max_rules", "max_rules"]);
    expect(byCount.selected.every((item) => item.withExamples)).toBe(true);

    const preamble = estimateProfileTokens(PROFILE_PREAMBLE);
    const oneBody = estimateProfileTokens(renderProfileRule(rules[0]!, false));
    const budget = preamble + oneBody * 3 + 40;
    const byBudget = selectProfileRules({ rules, paths: ["a.ts"], trigger: "review", budget, maxRules: 20 });
    expect(byBudget.selected.length).toBeGreaterThan(0);
    expect(byBudget.omitted.length).toBeGreaterThan(0);
    expect(byBudget.omitted.every((item) => item.reason === "budget")).toBe(true);
    expect(byBudget.usedTokens).toBeLessThanOrEqual(budget);
    expect(byBudget.usedTokens).toBe(estimateProfileTokens(renderProfileBlock(byBudget)));
  });

  it("keeps the whole block, omission line included, within the budget", () => {
    // copilot !268: 50 rules of 60 CJK characters overflowed 1500 by the omission line.
    const many = Array.from({ length: 50 }, (_, index) => rule({ seq: index + 1, body: "金".repeat(60) }));
    for (const budget of [200, 300, 777, 1500, 2000]) {
      for (const maxRules of [5, 20, 50]) {
        const selection = selectProfileRules({ rules: many, paths: ["a.ts"], trigger: "review", budget, maxRules });
        expect(selection.usedTokens).toBeLessThanOrEqual(budget);
        expect(selection.selected.length + selection.omitted.length).toBe(50);
        expect(selection.omitted.map((item) => item.rule.seq)).toEqual([...selection.omitted.map((item) => item.rule.seq)].sort((a, b) => a - b));
      }
    }
    const tight = selectProfileRules({ rules: many, paths: ["a.ts"], trigger: "review", budget: 1500, maxRules: 20 });
    expect(tight.selected.length).toBeGreaterThan(0);
    expect(renderProfileBlock(tight)).toContain(`(${tight.omitted.length} more rules matched`);
  });

  it("renders the block with ids, strength, scope and the omission line", () => {
    const rules = [
      rule({ seq: 12, strength: "must", pathGlobs: ["src/api/**"], title: "金额用 Decimal", body: "接口层金额\n用 string", why: "对账差 0.01", examples: { bad: "amount: number" } }),
      rule({ seq: 13, body: "x".repeat(4000) }),
    ];
    const selection = selectProfileRules({ rules, paths: ["src/api/a.ts"], trigger: "review", budget: 400, maxRules: 20 });
    const block = renderProfileBlock(selection);
    expect(block.startsWith(PROFILE_PREAMBLE)).toBe(true);
    expect(block).toContain("[P-12][MUST][src/api/**] 金额用 Decimal\n  接口层金额 / 用 string\n  Why: 对账差 0.01\n  Bad: amount: number");
    expect(block).toContain("(1 more rules matched but were omitted by the size budget: P-13)");
    expect(renderProfileBlock(selectProfileRules({ rules, paths: ["docs/a.md"], trigger: "plan", budget: 400, maxRules: 20 }))).toBe("");
  });
});

describe("project profile validation", () => {
  it("parses a rule body with defaults and normalizes languages", () => {
    expect(parseProfileRuleContent({ title: " 标题 ", body: "正文", category: "security", pathGlobs: ["src/**", "src/**", " "], languages: [".TS"] })).toEqual({
      title: "标题",
      body: "正文",
      category: "security",
      strength: "should",
      pathGlobs: ["src/**"],
      languages: ["ts"],
      triggers: ["review", "fix"],
      examples: {},
      pinned: false,
    });
  });

  it("refuses unknown fields, bad enums, empty triggers, over-long text and directory globs", () => {
    const base = { title: "t", body: "b", category: "style" };
    expect(() => parseProfileRuleContent({ ...base, colour: 1 })).toThrow(ProfileValidationError);
    expect(() => parseProfileRuleContent({ ...base, category: "vibes" })).toThrow("类别");
    expect(() => parseProfileRuleContent({ ...base, triggers: [] })).toThrow("至少选择");
    expect(() => parseProfileRuleContent({ ...base, title: "长".repeat(61) })).toThrow("60");
    expect(() => parseProfileRuleContent({ ...base, pathGlobs: ["src/"] })).toThrow("glob");
    expect(() => parseProfileRuleContent({ ...base, title: "  " })).toThrow("标题不能为空");
  });

  it("parses settings within limits", () => {
    expect(parseProfileSettingsPatch({ injectTokenBudget: 800, citeFooter: false })).toEqual({ injectTokenBudget: 800, citeFooter: false });
    expect(() => parseProfileSettingsPatch({ injectTokenBudget: 50 })).toThrow("200–6000");
    expect(() => parseProfileSettingsPatch({ injectMaxRules: 2.5 })).toThrow();
    expect(() => parseProfileSettingsPatch({ other: true })).toThrow("不支持");
    expect(parseProfileSettingsPatch({ promotionPolicy: "threshold", promotionThreshold: 5, promotionDelayDays: 0 }))
      .toEqual({ promotionPolicy: "threshold", promotionThreshold: 5, promotionDelayDays: 0 });
    expect(() => parseProfileSettingsPatch({ promotionPolicy: "yolo" })).toThrow("manual / threshold / auto");
    expect(() => parseProfileSettingsPatch({ promotionThreshold: 1 })).toThrow("2–20");
    expect(() => parseProfileSettingsPatch({ promotionDelayDays: 31 })).toThrow("0–30");
    expect(parseProfileSettingsPatch({ negativeAutoDisable: false, negativeDisableThreshold: 2, negativeDisableRate: 0.5 }))
      .toEqual({ negativeAutoDisable: false, negativeDisableThreshold: 2, negativeDisableRate: 0.5 });
    expect(parseProfileSettingsPatch({ negativeDisableThreshold: 50, negativeDisableRate: 1 })).toEqual({ negativeDisableThreshold: 50, negativeDisableRate: 1 });
    expect(() => parseProfileSettingsPatch({ negativeDisableThreshold: 1 })).toThrow("2–50");
    expect(() => parseProfileSettingsPatch({ negativeDisableThreshold: 5.5 })).toThrow("2–50");
    expect(() => parseProfileSettingsPatch({ negativeDisableRate: 0.49 })).toThrow("0.5–1");
    expect(() => parseProfileSettingsPatch({ negativeDisableRate: "0.7" })).toThrow("0.5–1");
    expect(() => parseProfileSettingsPatch({ negativeAutoDisable: "yes" })).toThrow("布尔");
    // §2.2.10 output filter.
    expect(parseProfileSettingsPatch({ outputFilterEnabled: true, outputFilterThreshold: 0.75, embeddingCredentialId: " cred-1 ", embeddingModel: "bge-m3" }))
      .toEqual({ outputFilterEnabled: true, outputFilterThreshold: 0.75, embeddingCredentialId: "cred-1", embeddingModel: "bge-m3" });
    expect(parseProfileSettingsPatch({ embeddingCredentialId: null, embeddingModel: "" })).toEqual({ embeddingCredentialId: null, embeddingModel: null });
    expect(() => parseProfileSettingsPatch({ outputFilterThreshold: 0.74 })).toThrow("0.75–0.97");
    expect(() => parseProfileSettingsPatch({ outputFilterThreshold: 0.98 })).toThrow("0.75–0.97");
    expect(() => parseProfileSettingsPatch({ outputFilterEnabled: "on" })).toThrow("布尔");
    expect(() => parseProfileSettingsPatch({ embeddingModel: "has space" })).toThrow("不含空白");
  });

  it("fingerprints ignore glob order, case and punctuation", () => {
    const a = profileRuleFingerprint({ category: "style", pathGlobs: ["b/**", "a/**"], title: "Use Decimal!" });
    const b = profileRuleFingerprint({ category: "style", pathGlobs: ["a/**", "b/**"], title: "use decimal" });
    expect(a).toBe(b);
    expect(profileRuleFingerprint({ category: "arch", pathGlobs: ["a/**", "b/**"], title: "use decimal" })).not.toBe(a);
  });
});
