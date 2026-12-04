import { describe, expect, it } from "vitest";

import type { ProfileRuleCreateInput } from "../../apps/server/src/project-profile.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";

/**
 * The project profile tables (rules, evidence, settings, harvest state,
 * backfill, finding outcomes) of a TaskStore implementation. Mounted for
 * InMemoryStore in tests/store-contract.test.ts and for PrismaTaskStore on
 * PostgreSQL in tests/prisma-store.integration.test.ts. Moved verbatim from
 * the `describe.each` in tests/prisma-store.test.ts (consolidation plan 1.4,
 * batch F3).
 */
export function defineProfileStoreContract({
  name,
  createStore,
  describeFn = describe,
}: {
  name: string;
  createStore: () => TaskStore | Promise<TaskStore>;
  describeFn?: typeof describe | typeof describe.skip;
}): void {
  describeFn(`${name} project profile`, () => {
    const scope = { scopeKind: "project" as const, scopeRef: "2048" };
    const content = (title: string): Omit<ProfileRuleCreateInput, "status" | "origin"> => ({
      title,
      body: `${title}：正文`,
      category: "correctness",
      strength: "must",
      pathGlobs: ["src/api/**"],
      languages: ["ts"],
      triggers: ["review", "fix"],
      examples: { bad: "amount: number" },
      pinned: false,
    });

    it("numbers rules per scope and lists them with evidence, by seq", async () => {
      const store = await createStore();
      const first = await store.createProfileRule(scope, {
        ...content("金额用 Decimal"),
        status: "active",
        origin: "manual",
        createdBy: { userId: 7, username: "li.wei" },
        confirmedBy: { userId: 7, username: "li.wei" },
        evidence: [
          { kind: "mr_note", sourceKey: "301:9", mergeRequestIid: 301, quote: "又用了 number", authorUsername: "chen.yu", observedAt: "2026-05-28T00:00:00.000Z" },
          { kind: "mr_note", sourceKey: "301:9", mergeRequestIid: 301, observedAt: "2026-05-28T00:00:00.000Z" },
        ],
      });
      const second = await store.createProfileRule(scope, { ...content("日志脱敏"), status: "candidate", origin: "manual" });
      const other = await store.createProfileRule({ scopeKind: "project", scopeRef: "9" }, { ...content("别的项目"), status: "active", origin: "manual" });

      expect([first.seq, second.seq, other.seq]).toEqual([1, 2, 1]);
      expect(first).toMatchObject({ status: "active", version: 1, createdByUsername: "li.wei", confirmedByUsername: "li.wei", examples: { bad: "amount: number" } });
      expect(first.confirmedAt).toBeTruthy();
      expect(second.confirmedAt).toBeUndefined();
      const listed = await store.listProfileRules(scope);
      expect(listed.map((rule) => rule.seq)).toEqual([1, 2]);
      expect(listed[0]!.evidence).toEqual([
        expect.objectContaining({ kind: "mr_note", mergeRequestIid: 301, quote: "又用了 number", authorUsername: "chen.yu", observedAt: "2026-05-28T00:00:00.000Z" }),
      ]);
      expect(listed[0]!.evidence[0]).not.toHaveProperty("sourceKey");
    });

    it("bumps the version only when content changes, and refuses a stale version", async () => {
      const store = await createStore();
      await store.createProfileRule(scope, { ...content("金额用 Decimal"), status: "active", origin: "manual" });
      const { status: _status, origin: _origin, ...same } = { ...content("金额用 Decimal"), status: "active", origin: "manual" };
      const unchanged = await store.updateProfileRule(scope, 1, { content: same }, { version: 1 });
      expect(unchanged).toMatchObject({ ok: true, rule: { version: 1 } });

      const edited = await store.updateProfileRule(scope, 1, { content: { ...same, body: "新的正文", why: "对账差 0.01" } }, { version: 1 });
      expect(edited).toMatchObject({ ok: true, rule: { version: 2, body: "新的正文", why: "对账差 0.01" } });

      const stale = await store.updateProfileRule(scope, 1, { content: { ...same, body: "再改" } }, { version: 1 });
      expect(stale).toMatchObject({ ok: false, reason: "conflict", rule: { version: 2, body: "新的正文" } });
      expect(await store.updateProfileRule(scope, 99, { status: "disabled" })).toEqual({ ok: false, reason: "not_found" });
    });

    it("confirms only a candidate and records who confirmed it", async () => {
      const store = await createStore();
      await store.createProfileRule(scope, { ...content("日志脱敏"), status: "candidate", origin: "manual", createdBy: { username: "wang.lei" } });
      const confirmed = await store.updateProfileRule(scope, 1, { status: "active", confirmedBy: { userId: 7, username: "li.wei" } }, { statuses: ["candidate"] });
      expect(confirmed).toMatchObject({ ok: true, rule: { status: "active", confirmedByUsername: "li.wei", createdByUsername: "wang.lei" } });
      const again = await store.updateProfileRule(scope, 1, { status: "active" }, { statuses: ["candidate"] });
      expect(again).toMatchObject({ ok: false, reason: "conflict" });

      const disabled = await store.updateProfileRule(scope, 1, { status: "disabled", statusNote: "已迁移 dayjs" }, { statuses: ["active"] });
      expect(disabled).toMatchObject({ ok: true, rule: { status: "disabled", statusNote: "已迁移 dayjs" } });
      const enabled = await store.updateProfileRule(scope, 1, { status: "active", statusNote: null }, { statuses: ["disabled"] });
      expect(enabled.ok && enabled.rule.statusNote).toBeUndefined();
    });

    it("merges a candidate's new evidence into another rule and rejects it", async () => {
      const store = await createStore();
      await store.createProfileRule(scope, {
        ...content("金额用 Decimal"),
        status: "active",
        origin: "manual",
        evidence: [{ kind: "mr_note", sourceKey: "1:1", observedAt: "2026-05-01T00:00:00.000Z" }],
      });
      await store.createProfileRule(scope, {
        ...content("金额不要用 number"),
        status: "candidate",
        origin: "harvest_comment",
        evidence: [
          { kind: "mr_note", sourceKey: "1:1", observedAt: "2026-05-01T00:00:00.000Z" },
          { kind: "mr_note", sourceKey: "2:5", mergeRequestIid: 2, observedAt: "2026-06-01T00:00:00.000Z" },
        ],
      });
      const merged = await store.mergeProfileRule(scope, 2, 1);
      expect(merged.ok).toBe(true);
      if (!merged.ok) return;
      expect(merged.rule.from).toMatchObject({ status: "rejected", mergedIntoSeq: 1, statusNote: "已合并到 P-1" });
      expect(merged.rule.into.evidence.map((item) => item.mergeRequestIid ?? null)).toEqual([null, 2]);
      expect(await store.mergeProfileRule(scope, 2, 1)).toMatchObject({ ok: false, reason: "conflict" });
      expect(await store.mergeProfileRule(scope, 1, 1)).toEqual({ ok: false, reason: "not_found" });
    });

    it("counts injections and citations, ignoring unknown seqs", async () => {
      const store = await createStore();
      await store.createProfileRule(scope, { ...content("A"), status: "active", origin: "manual" });
      await store.createProfileRule(scope, { ...content("B"), status: "active", origin: "manual" });
      await store.recordProfileRuleUsage(scope, { injectedSeqs: [1, 2, 9], citedSeqs: [2], at: "2026-11-16T01:00:00.000Z" });
      await store.recordProfileRuleUsage(scope, { injectedSeqs: [1], at: "2026-11-16T02:00:00.000Z" });
      const [a, b] = await store.listProfileRules(scope);
      expect(a).toMatchObject({ injectCount: 2, lastInjectedAt: "2026-11-16T02:00:00.000Z", citeCount: 0 });
      expect(a!.lastCitedAt).toBeUndefined();
      expect(b).toMatchObject({ injectCount: 1, citeCount: 1, lastCitedAt: "2026-11-16T01:00:00.000Z" });
    });

    it("reads default settings and stores a patch", async () => {
      const store = await createStore();
      expect(await store.getProfileSettings(scope)).toEqual({
        injectTokenBudget: 1500, injectMaxRules: 20, citeFooter: true, promotionPolicy: "manual", promotionThreshold: 3, promotionDelayDays: 0,
        negativeAutoDisable: true, negativeDisableThreshold: 5, negativeDisableRate: 0.7,
        outputFilterEnabled: false, outputFilterThreshold: 0.85,
      });
      const saved = await store.updateProfileSettings(scope, { injectTokenBudget: 800, citeFooter: false, promotionPolicy: "threshold", promotionDelayDays: 7 }, 7);
      expect(saved).toMatchObject({ injectTokenBudget: 800, injectMaxRules: 20, citeFooter: false, promotionPolicy: "threshold", promotionThreshold: 3, promotionDelayDays: 7 });
      expect(await store.getProfileSettings(scope)).toMatchObject({ injectTokenBudget: 800, citeFooter: false });
      expect(await store.getProfileSettings({ scopeKind: "project", scopeRef: "9" })).toMatchObject({ injectTokenBudget: 1500 });
      const negative = await store.updateProfileSettings(scope, { negativeAutoDisable: false, negativeDisableThreshold: 9, negativeDisableRate: 0.85 });
      expect(negative).toMatchObject({ injectTokenBudget: 800, negativeAutoDisable: false, negativeDisableThreshold: 9, negativeDisableRate: 0.85 });
      // §2.2.10: the output filter's columns; null clears the optional ones.
      const filter = await store.updateProfileSettings(scope, { outputFilterEnabled: true, outputFilterThreshold: 0.9, embeddingCredentialId: "cred-1", embeddingModel: "text-embedding-3-large" });
      expect(filter).toMatchObject({ outputFilterEnabled: true, outputFilterThreshold: 0.9, embeddingCredentialId: "cred-1", embeddingModel: "text-embedding-3-large" });
      const cleared = await store.updateProfileSettings(scope, { embeddingCredentialId: null, embeddingModel: null });
      expect(cleared.embeddingCredentialId).toBeUndefined();
      expect(cleared.embeddingModel).toBeUndefined();
    });

    // ---- Phase 2 (project-profile-design §3.2) ----

    it("starts rules with zero outcome counters and sets / clears promotionDueAt", async () => {
      const store = await createStore();
      const created = await store.createProfileRule(scope, { ...content("A"), status: "candidate", origin: "harvest_comment" });
      expect(created).toMatchObject({ acceptCount: 0, rejectCount: 0 });
      expect(created.promotionDueAt).toBeUndefined();
      expect(created.staleSince).toBeUndefined();
      const due = await store.updateProfileRule(scope, 1, { promotionDueAt: "2026-11-24T00:00:00.000Z" }, { statuses: ["candidate"] });
      expect(due).toMatchObject({ ok: true, rule: { promotionDueAt: "2026-11-24T00:00:00.000Z", version: 1 } });
      const cleared = await store.updateProfileRule(scope, 1, { promotionDueAt: null });
      expect(cleared.ok && cleared.rule.promotionDueAt).toBeUndefined();
    });

    it("appends evidence once per (kind, sourceKey) and counts what it added", async () => {
      const store = await createStore();
      await store.createProfileRule(scope, {
        ...content("A"),
        status: "candidate",
        origin: "harvest_comment",
        evidence: [{ kind: "mr_note", sourceKey: "1:1", mergeRequestIid: 1, observedAt: "2026-05-01T00:00:00.000Z" }],
      });
      const added = await store.addProfileRuleEvidence(scope, 1, [
        { kind: "mr_note", sourceKey: "1:1", mergeRequestIid: 1, observedAt: "2026-05-01T00:00:00.000Z" },
        { kind: "mr_note", sourceKey: "2:7", mergeRequestIid: 2, quote: "又来了", observedAt: "2026-06-01T00:00:00.000Z", harvestTaskId: "harvest-1" },
        { kind: "mr_note", sourceKey: "2:7", mergeRequestIid: 2, observedAt: "2026-06-01T00:00:00.000Z" },
        { kind: "finding_outcome", sourceKey: "1:1", mergeRequestIid: 3, observedAt: "2026-04-01T00:00:00.000Z" },
      ]);
      expect(added).toBe(2);
      expect(await store.addProfileRuleEvidence(scope, 1, [{ kind: "mr_note", sourceKey: "2:7", observedAt: "2026-06-01T00:00:00.000Z" }])).toBe(0);
      expect(await store.addProfileRuleEvidence(scope, 99, [{ kind: "mr_note", sourceKey: "9:9", observedAt: "2026-06-01T00:00:00.000Z" }])).toBe(0);
      const [rule] = await store.listProfileRules(scope);
      expect(rule!.evidence.map((item) => [item.kind, item.mergeRequestIid])).toEqual([["finding_outcome", 3], ["mr_note", 1], ["mr_note", 2]]);
      expect(rule!.evidence[2]).toMatchObject({ quote: "又来了" });
      expect(rule!.evidence[2]).not.toHaveProperty("sourceKey");
    });

    it("writes outcome counters and the stale mark without touching updatedAt; unknown seqs are ignored", async () => {
      const store = await createStore();
      await store.createProfileRule(scope, { ...content("A"), status: "active", origin: "manual" });
      await store.createProfileRule(scope, { ...content("B"), status: "active", origin: "manual" });
      const [before] = await store.listProfileRules(scope);
      await store.updateProfileRuleStats(scope, [
        { seq: 1, acceptCount: 2, rejectCount: 6, staleSince: "2026-11-01T00:00:00.000Z" },
        { seq: 9, acceptCount: 1, rejectCount: 1, staleSince: null },
      ]);
      const [a, b] = await store.listProfileRules(scope);
      expect(a).toMatchObject({ acceptCount: 2, rejectCount: 6, staleSince: "2026-11-01T00:00:00.000Z", updatedAt: before!.updatedAt, version: 1 });
      expect(b).toMatchObject({ acceptCount: 0, rejectCount: 0 });
      await store.updateProfileRuleStats(scope, [{ seq: 1, acceptCount: 3, rejectCount: 6, staleSince: null }]);
      const [after] = await store.listProfileRules(scope);
      expect(after).toMatchObject({ acceptCount: 3, rejectCount: 6 });
      expect(after!.staleSince).toBeUndefined();
    });

    it("reads harvest-state defaults, upserts a patch and clears with null", async () => {
      const store = await createStore();
      expect(await store.getProfileHarvestState(2048)).toEqual({
        projectId: 2048, enabled: false, monthTokens: 0, monthlyTokenCap: 1_500_000, runInputTokenCap: 60_000, consecutiveFailures: 0,
      });
      const saved = await store.updateProfileHarvestState(2048, {
        enabled: true,
        cursorAt: "2026-11-10T08:00:00.000Z",
        cursorIid: 482,
        nextRunAt: "2026-11-18T02:30:00.000Z",
        monthKey: "2026-11",
        monthTokens: 25_000,
        modelOverride: { agent: "codex", model: "gpt-5-mini" },
        pausedReason: "monthly_cap",
        lastError: "boom",
        updatedByUserId: 7,
      });
      expect(saved).toMatchObject({
        projectId: 2048, enabled: true, cursorAt: "2026-11-10T08:00:00.000Z", cursorIid: 482, nextRunAt: "2026-11-18T02:30:00.000Z",
        monthKey: "2026-11", monthTokens: 25_000, modelOverride: { agent: "codex", model: "gpt-5-mini" }, pausedReason: "monthly_cap",
        lastError: "boom", updatedByUserId: 7, monthlyTokenCap: 1_500_000,
      });
      expect(saved.createdAt).toBeTruthy();
      const cleared = await store.updateProfileHarvestState(2048, { pausedReason: null, lastError: null, modelOverride: null, consecutiveFailures: 2 });
      expect(cleared).toMatchObject({ enabled: true, cursorIid: 482, consecutiveFailures: 2 });
      expect(cleared.pausedReason).toBeUndefined();
      expect(cleared.lastError).toBeUndefined();
      expect(cleared.modelOverride).toBeUndefined();
      expect(await store.getProfileHarvestState(2048)).toEqual(cleared);
      expect((await store.getProfileHarvestState(9)).enabled).toBe(false);
    });

    it("creates one backfill per project, applies guarded patches with increments and lists due ones (§2.2.12)", async () => {
      const store = await createStore();
      const mergeRequests = [
        { iid: 3, state: "merged" as const, endedAt: "2026-07-01T00:00:00.000Z", title: "a", notes: 2, reviewed: true },
        { iid: 5, state: "closed" as const, endedAt: "2026-07-02T00:00:00.000Z", title: "b", notes: 0, reviewed: false },
      ];
      const first = await store.createProfileBackfill({
        projectId: 2048, rangeFrom: "2026-06-30T00:00:00.000Z", rangeTo: "2026-10-18T00:00:00.000Z", mergeRequests, tokenBudget: 500_000,
        startedByUserId: 7, startedByUsername: "li.wei",
      });
      expect(first.created).toBe(true);
      expect(first.backfill).toMatchObject({ status: "running", total: 2, cursorIndex: 0, tokensUsed: 0, skippedIids: [], mergeRequests, startedByUsername: "li.wei" });
      const again = await store.createProfileBackfill({ projectId: 2048, rangeFrom: "2026-01-01T00:00:00.000Z", rangeTo: "2026-02-01T00:00:00.000Z", mergeRequests: [], tokenBudget: 1 });
      expect(again).toMatchObject({ created: false, backfill: { total: 2, tokenBudget: 500_000 } });

      expect(await store.updateProfileBackfill(2048, { currentTaskId: "t1" }, { currentTaskId: null })).toMatchObject({ currentTaskId: "t1" });
      expect(await store.updateProfileBackfill(2048, { currentTaskId: "t2" }, { currentTaskId: null })).toBeUndefined();
      const after = await store.updateProfileBackfill(
        2048,
        { cursorIndex: 2, currentTaskId: null, nextBatchAt: "2026-11-19T10:00:00.000Z", add: { tokensUsed: 1200, batches: 1 } },
        { currentTaskId: "t1", statuses: ["running"] },
      );
      expect(after).toMatchObject({ cursorIndex: 2, tokensUsed: 1200, batches: 1, nextBatchAt: "2026-11-19T10:00:00.000Z" });
      expect(after!.currentTaskId).toBeUndefined();
      expect(await store.updateProfileBackfill(2048, { status: "completed" }, { statuses: ["paused"] })).toBeUndefined();
      expect((await store.listDueProfileBackfills("2026-11-19T09:00:00.000Z", 10)).map((item) => item.projectId)).toEqual([]);
      expect((await store.listDueProfileBackfills("2026-11-19T10:00:00.000Z", 10)).map((item) => item.projectId)).toEqual([2048]);
      expect(await store.updateProfileBackfill(2048, { skippedIids: [5], status: "paused", pausedReason: "failures" })).toMatchObject({ skippedIids: [5], pausedReason: "failures" });
      expect(await store.listDueProfileBackfills("2026-11-19T10:00:00.000Z", 10)).toEqual([]);
      expect(await store.getProfileBackfill(9)).toBeUndefined();
    });

    it("stores the harvest's coveredFromAt (§2.2.12)", async () => {
      const store = await createStore();
      expect(await store.updateProfileHarvestState(2048, { coveredFromAt: "2026-10-18T00:00:00.000Z" })).toMatchObject({ coveredFromAt: "2026-10-18T00:00:00.000Z" });
    });

    it("lists due harvests: enabled, not paused, never scheduled first, then most overdue", async () => {
      const store = await createStore();
      await store.updateProfileHarvestState(1, { enabled: true, nextRunAt: "2026-11-17T03:00:00.000Z" });
      await store.updateProfileHarvestState(2, { enabled: true });
      await store.updateProfileHarvestState(3, { enabled: true, nextRunAt: "2026-11-17T01:00:00.000Z" });
      await store.updateProfileHarvestState(4, { enabled: true, nextRunAt: "2026-11-18T01:00:00.000Z" });
      await store.updateProfileHarvestState(5, { enabled: false, nextRunAt: "2026-11-16T01:00:00.000Z" });
      await store.updateProfileHarvestState(6, { enabled: true, nextRunAt: "2026-11-16T01:00:00.000Z", pausedReason: "consecutive_failures" });
      await store.updateProfileHarvestState(7, { enabled: true, nextRunAt: "2026-11-17T02:00:00.000Z" });
      const now = "2026-11-17T03:00:00.000Z";
      expect((await store.listDueProfileHarvests(now, 10)).map((state) => state.projectId)).toEqual([2, 3, 7, 1]);
      expect((await store.listDueProfileHarvests(now, 2)).map((state) => state.projectId)).toEqual([2, 3]);
      expect(await store.listDueProfileHarvests(now, 0)).toEqual([]);
    });

    it("records finding outcomes once per (reviewTaskId, findingIndex) and lists them by decidedAt", async () => {
      const store = await createStore();
      const base = {
        projectId: 2048, mergeRequestIid: 466, reviewTaskId: "review-1", outcome: "rejected" as const, signal: "resolved_unchanged" as const,
      };
      expect(await store.recordFindingOutcomes([
        { ...base, findingIndex: 0, decidedAt: "2026-11-10T00:00:00.000Z", category: "nitpick", severity: "low", path: "src/a.ts", line: 12, excerpt: "命名", ruleSeqs: [3], discussionId: "d1", harvestTaskId: "h1" },
        { ...base, findingIndex: 1, decidedAt: "2026-11-01T00:00:00.000Z", outcome: "accepted", signal: "fixed" },
        { ...base, findingIndex: 0, decidedAt: "2026-11-12T00:00:00.000Z", outcome: "accepted", signal: "fixed" },
        { ...base, projectId: 9, reviewTaskId: "review-9", findingIndex: 0, decidedAt: "2026-11-10T00:00:00.000Z" },
      ])).toBe(3);
      expect(await store.recordFindingOutcomes([{ ...base, findingIndex: 1, decidedAt: "2026-11-15T00:00:00.000Z" }])).toBe(0);
      expect(await store.recordFindingOutcomes([])).toBe(0);

      const listed = await store.listFindingOutcomes(2048);
      expect(listed.map((item) => [item.findingIndex, item.outcome])).toEqual([[1, "accepted"], [0, "rejected"]]);
      expect(listed[1]).toMatchObject({
        category: "nitpick", severity: "low", path: "src/a.ts", line: 12, excerpt: "命名", ruleSeqs: [3], discussionId: "d1", harvestTaskId: "h1",
      });
      expect(listed[1]!.id).toBeTruthy();
      expect(listed[0]).not.toHaveProperty("ruleSeqs");
      expect((await store.listFindingOutcomes(2048, { since: "2026-11-10T00:00:00.000Z" })).map((item) => item.findingIndex)).toEqual([0]);
    });

    it("drops finding outcomes decided before the retention cutoff", async () => {
      const store = await createStore();
      const base = { projectId: 2048, mergeRequestIid: 1, reviewTaskId: "review-1", outcome: "ignored" as const, signal: "open_at_merge" as const };
      await store.recordFindingOutcomes([
        { ...base, findingIndex: 0, decidedAt: "2025-11-01T00:00:00.000Z" },
        { ...base, findingIndex: 1, decidedAt: "2026-11-01T00:00:00.000Z" },
      ]);
      const cutoffs = {
        terminalTaskCompletedBefore: "2000-01-01T00:00:00.000Z",
        closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
        closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
        promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
        maxLogsPerTask: 1000,
      };
      expect((await store.applyRetention(cutoffs)).findingOutcomesDeleted).toBeUndefined();
      const result = await store.applyRetention({ ...cutoffs, findingOutcomeDecidedBefore: "2025-11-17T00:00:00.000Z" });
      expect(result.findingOutcomesDeleted).toBe(1);
      expect((await store.listFindingOutcomes(2048)).map((item) => item.findingIndex)).toEqual([1]);
    });
  });
}
