import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_PROFILE_SETTINGS, type ProfileRuleContent } from "../packages/shared/src/index.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import {
  applyProfileHarvest,
  finishHarvestState,
  isStale,
  originOf,
  parseProfileHarvestOutput,
  ProfileHarvestOutputError,
  recordProfileHarvestFailure,
  settleFailedHarvestTokens,
  settleHarvestTokens,
  type ParsedHarvestOutput,
} from "../apps/server/src/modules/project-profile/harvest-apply.ts";
import type { HarvestEvidenceRef, ProfileHarvestCollection } from "../apps/server/src/modules/project-profile/harvest-collect.ts";
import { projectProfileScope } from "../apps/server/src/project-profile.ts";

/**
 * docs/design/project-profile-design.md §2.2.5–§2.2.9, phase 3; §9 phase 2
 * acceptance 2, 3, 5, 6, 7.
 */

const NOW = new Date("2026-11-17T03:00:00.000Z");
const PROJECT = 2048;
const scope = projectProfileScope(PROJECT);
const TASK = { id: "harvest-1", project: { id: PROJECT, pathWithNamespace: "fe/app", webUrl: "https://gitlab.example/fe/app" }, createdAt: NOW.toISOString() };
const harvestTask = (store: InMemoryStore, key: string) =>
  store.createTask({ trigger: "PROFILE_HARVEST", project: TASK.project, agent: "codex", payload: {}, dedupeSuffix: key });

const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

function note(iid: number, id: number, overrides: Partial<HarvestEvidenceRef> = {}): [string, HarvestEvidenceRef] {
  const key = `note:${iid}:${id}`;
  return [key, {
    kind: "mr_note",
    sourceKey: key,
    mergeRequestIid: iid,
    url: `https://gitlab.example/fe/app/-/merge_requests/${iid}#note_${id}`,
    quote: "接口层的金额字段一律用 string",
    authorUsername: "li.wei",
    observedAt: "2026-11-16T08:00:00.000Z",
    ...overrides,
  }];
}

function collection(evidence: Array<[string, HarvestEvidenceRef]> = [], overrides: Partial<ProfileHarvestCollection> = {}): ProfileHarvestCollection {
  return {
    input: {
      version: 1,
      project: { id: PROJECT, path: "fe/app" },
      window: { mergeRequests: [12] },
      rules: [],
      comments: [],
      rejectedFindings: [],
      fixRewrites: [],
      repliesToClassify: [],
    },
    evidence: Object.fromEntries(evidence),
    outcomes: [],
    pending: [],
    cursor: { at: "2026-11-16T08:00:00.000Z", iid: 12 },
    truncated: false,
    notes: [],
    consumed: 1,
    ...overrides,
  };
}

const CONTENT: ProfileRuleContent = {
  title: "接口金额字段用 string",
  body: "接口层表示金额的字段必须用 string。",
  category: "correctness",
  strength: "must",
  pathGlobs: ["src/api/**"],
  languages: [],
  triggers: ["review", "fix"],
  examples: {},
  pinned: false,
};

function newCandidate(evidence: string[], content: Partial<ProfileRuleContent> = {}, confidence = 0.7): ParsedHarvestOutput["candidates"][number] {
  return { action: "new", content: { ...CONTENT, ...content }, evidence, confidence };
}

function output(candidates: ParsedHarvestOutput["candidates"], replies: Array<[string, "agree" | "disagree" | "unclear"]> = []): ParsedHarvestOutput {
  return { candidates, replies: new Map(replies), dropped: 0 };
}

const apply = (
  store: InMemoryStore,
  input: ProfileHarvestCollection,
  parsed?: ParsedHarvestOutput,
  task: Parameters<typeof applyProfileHarvest>[1]["task"] = TASK,
) =>
  applyProfileHarvest({ store }, { task, collection: input, ...(parsed ? { output: parsed } : {}), now: NOW });

describe("parseProfileHarvestOutput (§2.2.9 输出契约)", () => {
  const context = {
    evidenceKeys: new Set(["note:12:1", "note:12:2", "outcome:t1:0"]),
    replyKeys: new Set(["note:12:2"]),
    rules: [{ seq: 1, status: "active" }, { seq: 2, status: "rejected" }],
  };
  const fenced = (value: unknown) => `分析如下。\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
  const entry = { action: "new", title: "金额用 string", body: "金额字段用 string。", category: "correctness", strength: "must", globs: ["src/api/**"], evidence: ["note:12:1"], confidence: 0.6 };

  it("keeps entries whose evidence is all from the input and drops the rest", () => {
    const parsed = parseProfileHarvestOutput(fenced({
      candidates: [
        entry,
        { ...entry, title: "编造证据", evidence: ["note:12:1", "note:99:9"] },
        { ...entry, title: "没有证据", evidence: [] },
        { ...entry, category: "nonsense" },
        { action: "support", seq: 1, evidence: ["outcome:t1:0"] },
        { action: "support", seq: 2, evidence: ["outcome:t1:0"] },
        { action: "support", seq: 7, evidence: ["outcome:t1:0"] },
        { action: "delete", seq: 1, evidence: ["note:12:1"] },
      ],
      replies: [{ key: "note:12:2", stance: "disagree" }, { key: "note:12:1", stance: "disagree" }, { key: "note:12:2x", stance: "agree" }],
    }), context);

    expect(parsed.candidates).toEqual([
      expect.objectContaining({ action: "new", evidence: ["note:12:1"], content: expect.objectContaining({ title: "金额用 string", pathGlobs: ["src/api/**"], triggers: ["review", "fix"] }) }),
      expect.objectContaining({ action: "support", seq: 1, evidence: ["outcome:t1:0"] }),
    ]);
    expect(parsed.dropped).toBe(6);
    expect([...parsed.replies]).toEqual([["note:12:2", "disagree"]]);
  });

  it("parses bad/good examples and tolerates malformed examples fields", () => {
    const parsed = parseProfileHarvestOutput(fenced({
      candidates: [
        { ...entry, examples: { bad: "const amount: number = 100;", good: "const amount: string = '100';" } },
        { ...entry, title: "异常示例字段降级", examples: "not-an-object" },
      ],
    }), context);
    expect(parsed.dropped).toBe(0);
    expect(parsed.candidates).toEqual([
      expect.objectContaining({
        action: "new",
        content: expect.objectContaining({ examples: { bad: "const amount: number = 100;", good: "const amount: string = '100';" } }),
      }),
      expect.objectContaining({
        action: "new",
        content: expect.objectContaining({ title: "异常示例字段降级", examples: {} }),
      }),
    ]);
  });

  it("keeps at most 15, by confidence, in the agent's order", () => {
    const many = Array.from({ length: 18 }, (_, index) => ({ ...entry, title: `规则 ${index}`, confidence: index / 20 }));
    const parsed = parseProfileHarvestOutput(JSON.stringify({ candidates: many }), context);
    expect(parsed.candidates).toHaveLength(15);
    expect(parsed.dropped).toBe(3);
    expect(parsed.candidates.map((candidate) => candidate.action === "new" && candidate.content.title)).toEqual(
      Array.from({ length: 15 }, (_, index) => `规则 ${index + 3}`),
    );
  });

  it("fails on a message without the JSON: the task fails and the cursor stays", () => {
    expect(() => parseProfileHarvestOutput("我没有发现约定。", context)).toThrow(ProfileHarvestOutputError);
    expect(() => parseProfileHarvestOutput(undefined, context)).toThrow(ProfileHarvestOutputError);
    expect(() => parseProfileHarvestOutput(JSON.stringify({ candidates: "none" }), context)).toThrow(ProfileHarvestOutputError);
    expect(parseProfileHarvestOutput(JSON.stringify({ candidates: [] }), context).candidates).toEqual([]);
  });

  it("names the origin by the evidence most of it came from", () => {
    expect(originOf([{ kind: "fix_rewrite" }, { kind: "fix_rewrite" }, { kind: "mr_note" }])).toBe("harvest_fix");
    expect(originOf([{ kind: "finding_outcome" }])).toBe("harvest_finding");
    expect(originOf([{ kind: "mr_note" }])).toBe("harvest_comment");
  });
});

describe("applyProfileHarvest", () => {
  it("creates a candidate with clickable evidence, and a re-run of the same window adds nothing (acceptance 2)", async () => {
    const store = new InMemoryStore();
    const input = collection([note(12, 9912)]);

    const first = await apply(store, input, output([newCandidate(["note:12:9912"])]));
    expect(first).toMatchObject({ candidatesCreated: 1, evidenceAdded: 0, agentRan: true, mergeRequests: 1 });
    const [rule] = await store.listProfileRules(scope);
    expect(rule).toMatchObject({ seq: 1, status: "candidate", origin: "harvest_comment" });
    expect(rule!.evidence).toEqual([expect.objectContaining({ kind: "mr_note", mergeRequestIid: 12, url: "https://gitlab.example/fe/app/-/merge_requests/12#note_9912" })]);

    const second = await apply(store, input, output([newCandidate(["note:12:9912"])]));
    expect(second).toMatchObject({ candidatesCreated: 0, evidenceAdded: 0 });
    const rules = await store.listProfileRules(scope);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.evidence).toHaveLength(1);
  });

  it("only adds evidence for `support`, never a new rule (acceptance 2)", async () => {
    const store = new InMemoryStore();
    await store.createProfileRule(scope, { ...CONTENT, status: "active", origin: "manual" });
    const result = await apply(store, collection([note(12, 1), note(13, 2)]), output([{ action: "support", seq: 1, evidence: ["note:12:1", "note:13:2"], confidence: 0.5 }]));
    expect(result).toMatchObject({ candidatesCreated: 0, evidenceAdded: 2 });
    const rules = await store.listProfileRules(scope);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.evidence.map((item) => item.mergeRequestIid)).toEqual([12, 13]);
  });

  it("merges a new candidate into the candidate with the same fingerprint", async () => {
    const store = new InMemoryStore();
    await store.createProfileRule(scope, { ...CONTENT, title: "接口金额字段，用 String！", status: "candidate", origin: "harvest_comment", evidence: [{ kind: "mr_note", sourceKey: "note:10:1", mergeRequestIid: 10, observedAt: "2026-11-10T00:00:00.000Z" }] });
    const result = await apply(store, collection([note(12, 9)]), output([newCandidate(["note:12:9"])]));
    expect(result).toMatchObject({ candidatesCreated: 0, evidenceAdded: 1 });
    const rules = await store.listProfileRules(scope);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.evidence).toHaveLength(2);
  });

  it("suppresses a rejected fingerprint for 90 days, absorbing evidence until it doubles, then revives it (acceptance 6)", async () => {
    const store = new InMemoryStore();
    const old = { kind: "mr_note" as const, mergeRequestIid: 1, observedAt: "2026-10-01T00:00:00.000Z" };
    await store.createProfileRule(scope, { ...CONTENT, status: "candidate", origin: "harvest_comment", evidence: [{ ...old, sourceKey: "note:1:1" }, { ...old, sourceKey: "note:1:2" }] });
    vi.setSystemTime(new Date("2026-11-02T02:00:00.000Z"));
    await store.updateProfileRule(scope, 1, { status: "rejected", statusNote: "不是项目约定" });
    await store.createAuditEvent({ action: "profile_rule_reject", source: "console", result: "P-1", projectId: PROJECT });
    vi.setSystemTime(NOW);

    const once = await apply(store, collection([note(12, 1)]), output([newCandidate(["note:12:1"])]));
    expect(once).toMatchObject({ candidatesCreated: 0, evidenceAdded: 1, revived: 0 });
    let rules = await store.listProfileRules(scope);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ status: "rejected" });

    const twice = await apply(store, collection([note(13, 1)]), output([newCandidate(["note:13:1"])]));
    expect(twice).toMatchObject({ candidatesCreated: 0, revived: 1 });
    rules = await store.listProfileRules(scope);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ status: "candidate", statusNote: "曾于 11/02 驳回，新增证据 2 条" });
    const audits = await store.listAuditEvents({ projectId: PROJECT, actions: ["profile_rule_restore"] });
    expect(audits).toEqual([expect.objectContaining({ source: "system", result: "P-1" })]);
  });

  it("creates a new candidate once the rejection is older than 90 days", async () => {
    const store = new InMemoryStore();
    vi.setSystemTime(new Date(NOW.getTime() - 100 * DAY));
    await store.createProfileRule(scope, { ...CONTENT, status: "rejected", origin: "harvest_comment" });
    vi.setSystemTime(NOW);
    const result = await apply(store, collection([note(12, 1)]), output([newCandidate(["note:12:1"])]));
    expect(result.candidatesCreated).toBe(1);
    expect((await store.listProfileRules(scope)).map((rule) => rule.status)).toEqual(["rejected", "candidate"]);
  });

  it("notes a likely duplicate on the new candidate (相似提示)", async () => {
    const store = new InMemoryStore();
    await store.createProfileRule(scope, { ...CONTENT, title: "别的标题", pathGlobs: ["src/api/**", "src/x/**"], status: "active", origin: "manual" });
    await apply(store, collection([note(12, 1)]), output([newCandidate(["note:12:1"])]));
    const created = (await store.listProfileRules(scope)).find((rule) => rule.seq === 2);
    expect(created).toMatchObject({ status: "candidate", statusNote: "可能与 P-1 重复" });
  });

  it("applies the promotion policy: auto activates, avoid never does, threshold schedules (acceptance 7)", async () => {
    const store = new InMemoryStore();
    await store.updateProfileSettings(scope, { promotionPolicy: "auto" });
    await apply(store, collection([note(12, 1), note(12, 2)]), output([
      newCandidate(["note:12:1"]),
      newCandidate(["note:12:2"], { title: "不要提命名风格", strength: "avoid", category: "style", pathGlobs: [] }),
    ]));
    let rules = await store.listProfileRules(scope);
    expect(rules.map((rule) => [rule.title, rule.status])).toEqual([["接口金额字段用 string", "active"], ["不要提命名风格", "candidate"]]);
    expect(rules[0]).toMatchObject({ statusNote: "自动通过 · 依据 1 条信号" });
    expect(await store.listAuditEvents({ projectId: PROJECT, actions: ["profile_rule_confirm"] })).toEqual([
      expect.objectContaining({ source: "system", detail: expect.stringContaining("策略 auto") }),
    ]);

    const other = new InMemoryStore();
    await other.updateProfileSettings(scope, { promotionPolicy: "threshold", promotionThreshold: 2, promotionDelayDays: 3 });
    await applyProfileHarvest({ store: other }, { task: TASK, collection: collection([note(12, 1), note(13, 1)]), output: output([newCandidate(["note:12:1", "note:13:1"])]), now: NOW });
    rules = await other.listProfileRules(scope);
    expect(rules[0]).toMatchObject({ status: "candidate", promotionDueAt: new Date(NOW.getTime() + 3 * DAY).toISOString() });
  });

  it("judges the replies the agent classified: only disagree rejects (§2.2.9)", async () => {
    const store = new InMemoryStore();
    const record = (index: number) => ({
      projectId: PROJECT, mergeRequestIid: 12, reviewTaskId: "review-1", findingIndex: index,
      outcome: "ignored" as const, signal: "open_at_merge" as const, decidedAt: "2026-11-16T08:00:00.000Z",
    });
    const input = collection([note(12, 5), note(12, 6)], {
      pending: [{ record: record(0), replyKeys: ["note:12:5"] }, { record: record(1), replyKeys: ["note:12:6"] }],
    });
    await apply(store, input, output([], [["note:12:5", "disagree"], ["note:12:6", "unclear"]]));
    const outcomes = await store.listFindingOutcomes(PROJECT);
    expect(outcomes.map((outcome) => [outcome.findingIndex, outcome.outcome, outcome.signal])).toEqual([
      [0, "rejected", "replied_disagree"],
      [1, "ignored", "open_at_merge"],
    ]);
  });

  it("turns a category rejected 60%+ of 10+ times into one avoid calibration candidate (acceptance 4)", async () => {
    const store = new InMemoryStore();
    await store.recordFindingOutcomes(Array.from({ length: 12 }, (_, index) => ({
      projectId: PROJECT, mergeRequestIid: 100 + index, reviewTaskId: `review-${index}`, findingIndex: 0,
      category: "style", severity: "low", excerpt: `命名问题 ${index}`,
      outcome: index < 9 ? "rejected" as const : "accepted" as const,
      signal: index < 9 ? "resolved_unchanged" as const : "fixed" as const,
      decidedAt: new Date(NOW.getTime() - (index + 1) * DAY).toISOString(),
    })));
    const first = await apply(store, collection());
    expect(first.candidatesCreated).toBe(1);
    const [rule] = await store.listProfileRules(scope);
    expect(rule).toMatchObject({ origin: "calibration", strength: "avoid", status: "candidate", title: "少提 style/low 类意见" });
    expect(rule!.evidence).toHaveLength(9);
    expect(rule!.evidence[0]).toMatchObject({ kind: "finding_outcome", url: expect.stringContaining("/-/merge_requests/") });

    const again = await apply(store, collection());
    expect(again).toMatchObject({ candidatesCreated: 0, evidenceAdded: 0 });
    expect(await store.listProfileRules(scope)).toHaveLength(1);
  });

  it("recounts cited rules and disables one past the negative-signal threshold (acceptance 7)", async () => {
    const store = new InMemoryStore();
    await store.createProfileRule(scope, { ...CONTENT, status: "active", origin: "manual" });
    await store.recordFindingOutcomes(Array.from({ length: 6 }, (_, index) => ({
      projectId: PROJECT, mergeRequestIid: 100 + index, reviewTaskId: `review-${index}`, findingIndex: 0,
      ruleSeqs: [1], outcome: index < 5 ? "rejected" as const : "accepted" as const,
      signal: index < 5 ? "replied_disagree" as const : "fixed" as const,
      decidedAt: new Date(NOW.getTime() - DAY).toISOString(),
    })));
    const result = await apply(store, collection());
    expect(result.disabled).toBe(1);
    const [rule] = await store.listProfileRules(scope);
    expect(rule).toMatchObject({ status: "disabled", acceptCount: 1, rejectCount: 5, statusNote: "近 90 天被否决 5 次（否决率 83%），系统自动停用" });
    expect(await store.listAuditEvents({ projectId: PROJECT, actions: ["profile_rule_disable"] })).toEqual([expect.objectContaining({ source: "system", result: "P-1" })]);
    expect(DEFAULT_PROFILE_SETTINGS.negativeAutoDisable).toBe(true);
  });
});

describe("harvest state: cursor, tokens, failures (acceptance 3, 5)", () => {
  it("moves the cursor, last run and task, adds the month's tokens, and clears failures", async () => {
    const store = new InMemoryStore();
    const task = await harvestTask(store, "daily");
    await store.updateProfileHarvestState(PROJECT, { enabled: true, monthKey: "2026-11", monthTokens: 1000, consecutiveFailures: 2, lastError: "boom" });
    vi.spyOn(store, "listTokenUsageEvents").mockResolvedValue([
      { id: "e1", logId: "l1", frameIndex: 0, taskId: task.id, projectPath: "fe/app", timestamp: NOW.toISOString(), inputTokens: 300, outputTokens: 200, cachedInputTokens: 0, totalTokens: 500 },
      { id: "e2", logId: "l2", frameIndex: 0, taskId: "other", projectPath: "fe/app", timestamp: NOW.toISOString(), inputTokens: 9, outputTokens: 9, cachedInputTokens: 0, totalTokens: 18 },
    ]);
    const result = await apply(store, collection([note(12, 1)]), output([]), task);
    expect(result.tokens).toBe(500);
    const state = await store.getProfileHarvestState(PROJECT);
    expect(state).toMatchObject({
      cursorAt: "2026-11-16T08:00:00.000Z",
      cursorIid: 12,
      lastRunAt: NOW.toISOString(),
      lastTaskId: task.id,
      monthTokens: 1500,
      consecutiveFailures: 0,
    });
    expect(state.lastError).toBeUndefined();
  });

  it("pauses with monthly_cap once the month's tokens reach the cap, and starts a new month from zero", async () => {
    const store = new InMemoryStore();
    await store.updateProfileHarvestState(PROJECT, { enabled: true, monthKey: "2026-11", monthTokens: 1_499_000 });
    await finishHarvestState(store, PROJECT, (await harvestTask(store, "t2")).id, undefined, 2_000, NOW);
    expect(await store.getProfileHarvestState(PROJECT)).toMatchObject({ monthTokens: 1_501_000, pausedReason: "monthly_cap" });

    await store.updateProfileHarvestState(PROJECT, { monthKey: "2026-10" });
    await finishHarvestState(store, PROJECT, (await harvestTask(store, "t3")).id, undefined, 10, NOW);
    const state = await store.getProfileHarvestState(PROJECT);
    expect(state).toMatchObject({ monthKey: "2026-11", monthTokens: 10 });
    expect(state.pausedReason).toBeUndefined();
  });

  it("leaves the cursor alone on failure and pauses after three in a row", async () => {
    const store = new InMemoryStore();
    await store.updateProfileHarvestState(PROJECT, { enabled: true, cursorAt: "2026-11-01T00:00:00.000Z", cursorIid: 3 });
    expect(await recordProfileHarvestFailure(store, PROJECT, "t1", "Runner exited with code 1")).toBe(1);
    expect(await recordProfileHarvestFailure(store, PROJECT, "t2", "Runner exited with code 1")).toBe(2);
    expect((await store.getProfileHarvestState(PROJECT)).pausedReason).toBeUndefined();
    expect(await recordProfileHarvestFailure(store, PROJECT, "t3", "agent 的最终回答里没有合法的候选 JSON")).toBe(3);
    const state = await store.getProfileHarvestState(PROJECT);
    expect(state).toMatchObject({
      cursorAt: "2026-11-01T00:00:00.000Z",
      cursorIid: 3,
      consecutiveFailures: 3,
      pausedReason: "consecutive_failures",
      lastError: "agent 的最终回答里没有合法的候选 JSON",
      enabled: true,
    });

    // A later success (a manual run) clears the pause and the count.
    await finishHarvestState(store, PROJECT, "t4", { at: "2026-11-02T00:00:00.000Z", iid: 4 }, 0, NOW);
    const after = await store.getProfileHarvestState(PROJECT);
    expect(after).toMatchObject({ consecutiveFailures: 0, cursorIid: 4 });
    expect(after.pausedReason).toBeUndefined();
  });
});

describe("token settlement and the monotonic cursor (copilot !283 review)", () => {
  const usage = (store: InMemoryStore, taskId: string, totalTokens: number) => vi.spyOn(store, "listTokenUsageEvents").mockResolvedValue([
    { id: "e1", logId: "l1", frameIndex: 0, taskId, projectPath: "fe/app", timestamp: NOW.toISOString(), inputTokens: totalTokens, outputTokens: 0, cachedInputTokens: 0, totalTokens },
  ]);

  it("never moves the cursor back: a run that read an older window keeps the newer cursor", async () => {
    const store = new InMemoryStore();
    await store.updateProfileHarvestState(PROJECT, { enabled: true, cursorAt: "2026-11-16T08:00:00.000Z", cursorIid: 12 });
    await finishHarvestState(store, PROJECT, "older-run", { at: "2026-11-14T00:00:00.000Z", iid: 30 }, 0, NOW);
    expect(await store.getProfileHarvestState(PROJECT)).toMatchObject({ cursorAt: "2026-11-16T08:00:00.000Z", cursorIid: 12, lastTaskId: "older-run" });
    await finishHarvestState(store, PROJECT, "same-time", { at: "2026-11-16T08:00:00.000Z", iid: 13 }, 0, NOW);
    expect(await store.getProfileHarvestState(PROJECT)).toMatchObject({ cursorIid: 13 });
  });

  it("adds a task's tokens to the month once, however often it is settled", async () => {
    const store = new InMemoryStore();
    const { task } = await store.tryCreateTask({ trigger: "PROFILE_HARVEST", project: TASK.project, agent: "codex", payload: {}, dedupeSuffix: "2026-11-17" });
    await store.updateProfileHarvestState(PROJECT, { enabled: true, monthKey: "2026-11", monthTokens: 100 });
    await settleHarvestTokens(store, PROJECT, task.id, 400, NOW);
    await settleHarvestTokens(store, PROJECT, task.id, 400, NOW);
    expect((await store.getProfileHarvestState(PROJECT)).monthTokens).toBe(500);
    expect((await store.getTask(task.id))!.payload).toMatchObject({ profileHarvestTokensSettled: 400 });
  });

  it("counts a failed run's tokens against the month and pauses at the cap, leaving the cursor", async () => {
    const store = new InMemoryStore();
    const { task } = await store.tryCreateTask({ trigger: "PROFILE_HARVEST", project: TASK.project, agent: "codex", payload: {}, dedupeSuffix: "2026-11-17" });
    await store.updateProfileHarvestState(PROJECT, { enabled: true, monthKey: "2026-11", monthTokens: 1_499_000, cursorAt: "2026-11-01T00:00:00.000Z", cursorIid: 3 });
    usage(store, task.id, 5_000);

    expect(await settleFailedHarvestTokens(store, task, NOW)).toBe(5_000);
    expect(await settleFailedHarvestTokens(store, task, NOW)).toBe(5_000);

    expect(await store.getProfileHarvestState(PROJECT)).toMatchObject({
      monthTokens: 1_504_000,
      pausedReason: "monthly_cap",
      cursorAt: "2026-11-01T00:00:00.000Z",
      cursorIid: 3,
    });
  });
});

describe("isStale (§2.2.6 可能过期)", () => {
  const base = {
    id: "r", scopeKind: "project" as const, scopeRef: String(PROJECT), seq: 1, status: "active" as const, origin: "manual" as const,
    version: 1, injectCount: 0, citeCount: 0, acceptCount: 0, rejectCount: 0, evidence: [],
    createdAt: new Date(NOW.getTime() - 400 * DAY).toISOString(), updatedAt: NOW.toISOString(), ...CONTENT,
  };

  it("needs 180 days without a citation plus dead globs or many uncited injections", () => {
    expect(isStale(base, NOW, ["src/views/a.vue"])).toBe(true);
    expect(isStale(base, NOW, ["src/api/order.ts"])).toBe(false);
    expect(isStale(base, NOW, undefined)).toBe(false);
    expect(isStale({ ...base, injectCount: 30, lastInjectedAt: new Date(NOW.getTime() - DAY).toISOString() }, NOW, undefined)).toBe(true);
    expect(isStale({ ...base, lastCitedAt: new Date(NOW.getTime() - 10 * DAY).toISOString() }, NOW, [])).toBe(false);
    expect(isStale({ ...base, status: "candidate" }, NOW, [])).toBe(false);
    expect(isStale({ ...base, pathGlobs: [] }, NOW, [])).toBe(false);
  });
});
