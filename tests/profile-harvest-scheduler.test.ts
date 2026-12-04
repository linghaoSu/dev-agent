import { afterEach, describe, expect, it, vi } from "vitest";

import type { GitLabMergeRequestDetails } from "../packages/gitlab/src/index.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import {
  maintainProfileCandidates,
  profileHarvestTaskPayload,
  runProfileHarvestRound,
  startProfileHarvestScheduler,
  type ProfileHarvestSchedulerDeps,
} from "../apps/server/src/modules/project-profile/harvest-scheduler.ts";
import {
  nextProfileHarvestRunAt,
  profileHarvestDateKey,
  profileHarvestMonthKey,
  profileHarvestSlotMinute,
} from "../apps/server/src/modules/project-profile/harvest-time.ts";
import { projectProfileScope } from "../apps/server/src/project-profile.ts";

/** docs/design/project-profile-design.md §2.2.2, §2.2.6, §2.2.9, §5; §9 phase 2 acceptance 1, 6, 7. */

const NOW = new Date("2026-11-17T03:00:00.000Z"); // 11:00 in UTC+8
const PROJECT = 2048;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

afterEach(() => {
  vi.useRealTimers();
});

function gitlab(ended: { merged?: GitLabMergeRequestDetails[]; closed?: GitLabMergeRequestDetails[] } = {}) {
  return {
    listEndedMergeRequests: vi.fn(async (_projectId: number | string, options: { state: "merged" | "closed" }) => ({
      items: (options.state === "merged" ? ended.merged : ended.closed) ?? [],
      truncated: false,
    })),
    getProject: vi.fn(async () => ({ id: PROJECT, path_with_namespace: "fe/app", web_url: "https://gitlab.example/fe/app", default_branch: "main" })),
  };
}

function deps(store: InMemoryStore, client = gitlab(), now = NOW): ProfileHarvestSchedulerDeps & { enqueueTask: ReturnType<typeof vi.fn> } {
  const enqueueTask = vi.fn(async () => undefined);
  return {
    store,
    gitlab: client,
    enqueueTask,
    tasks: taskEnqueuePort({ store, enqueue: enqueueTask }),
    config: { defaultAgent: "codex" },
    now: () => now,
  };
}

async function enabledProject(store: InMemoryStore, patch: Parameters<InMemoryStore["updateProfileHarvestState"]>[1] = {}) {
  return store.updateProfileHarvestState(PROJECT, {
    enabled: true,
    cursorAt: "2026-11-15T00:00:00.000Z",
    cursorIid: 10,
    nextRunAt: new Date(NOW.getTime() - HOUR).toISOString(),
    ...patch,
  });
}

describe("harvest clock (§2.2.2)", () => {
  it("puts each project at a fixed minute of the 02:00–06:00 UTC+8 window, strictly after now", () => {
    for (const projectId of [1, 7, 2048, 99999]) {
      const next = new Date(nextProfileHarvestRunAt(projectId, NOW));
      const local = new Date(next.getTime() + 8 * HOUR);
      const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
      expect(minutes).toBeGreaterThanOrEqual(120);
      expect(minutes).toBeLessThan(360);
      expect(minutes - 120).toBe(profileHarvestSlotMinute(projectId));
      expect(next.getTime()).toBeGreaterThan(NOW.getTime());
      // 11:00 local is past every slot: the next one is tomorrow.
      expect(local.getUTCDate()).toBe(18);
    }
  });

  it("spreads projects over the window", () => {
    const minutes = new Set(Array.from({ length: 50 }, (_, index) => profileHarvestSlotMinute(index + 1)));
    expect(minutes.size).toBeGreaterThan(30);
  });

  it("takes today's slot while it is still ahead, and reads dates and months in UTC+8", () => {
    const earlyMorning = new Date("2026-11-16T17:30:00.000Z"); // 01:30 on 11-17 in UTC+8
    const next = new Date(nextProfileHarvestRunAt(PROJECT, earlyMorning));
    expect(profileHarvestDateKey(next)).toBe("2026-11-17");
    expect(profileHarvestDateKey(earlyMorning)).toBe("2026-11-17");
    expect(profileHarvestMonthKey(new Date("2026-11-30T16:30:00.000Z"))).toBe("2026-12");
  });
});

describe("runProfileHarvestRound", () => {
  it("only moves nextRunAt when no MR ended after the cursor: no task, no tokens (acceptance 1)", async () => {
    const store = new InMemoryStore();
    await enabledProject(store);
    // Updated recently, but ended before the cursor.
    const client = gitlab({ merged: [{ iid: 9, merged_at: "2026-11-14T00:00:00.000Z", updated_at: "2026-11-16T00:00:00.000Z" }] });
    const run = deps(store, client);

    const result = await runProfileHarvestRound(run);

    expect(result.idle).toEqual([PROJECT]);
    expect(result.enqueued).toEqual([]);
    expect(await store.listTasks()).toHaveLength(0);
    expect(run.enqueueTask).not.toHaveBeenCalled();
    expect((await store.getProfileHarvestState(PROJECT)).nextRunAt).toBe(nextProfileHarvestRunAt(PROJECT, NOW));
    // updated_after is the cursor minus a day; the cursor itself compares merged_at / closed_at.
    expect(client.listEndedMergeRequests).toHaveBeenCalledWith(PROJECT, expect.objectContaining({ updatedAfter: "2026-11-14T00:00:00.000Z" }));
  });

  it("enqueues one PROFILE_HARVEST per project and day when an MR ended after the cursor", async () => {
    const store = new InMemoryStore();
    await enabledProject(store, { modelOverride: { agent: "claude", model: "claude-haiku" } });
    const client = gitlab({ closed: [{ iid: 11, closed_at: "2026-11-16T09:00:00.000Z", updated_at: "2026-11-16T09:00:00.000Z" }] });
    const run = deps(store, client);

    const first = await runProfileHarvestRound(run);
    expect(first.enqueued).toEqual([PROJECT]);
    const [task] = await store.listTasks();
    expect(task).toMatchObject({
      trigger: "PROFILE_HARVEST",
      status: "PENDING",
      agent: "claude",
      project: { id: PROJECT, pathWithNamespace: "fe/app", defaultBranch: "main" },
      dedupeKey: `${PROJECT}:profile-harvest:2026-11-17`,
    });
    expect(task!.mergeRequest).toBeUndefined();
    expect(task!.payload).toMatchObject({ providerRequest: { model: "claude-haiku" } });
    expect(profileHarvestTaskPayload(task!.payload)).toEqual({ manual: false });
    expect(run.enqueueTask).toHaveBeenCalledWith(task!.id);
    expect((await store.getProfileHarvestState(PROJECT)).nextRunAt).toBe(nextProfileHarvestRunAt(PROJECT, NOW));

    // While that run is pending, the project waits: harvests of one project never overlap.
    await store.updateProfileHarvestState(PROJECT, { nextRunAt: new Date(NOW.getTime() - HOUR).toISOString() });
    const second = await runProfileHarvestRound(deps(store, client));
    expect(second).toMatchObject({ enqueued: [], busy: [PROJECT] });
    expect(client.listEndedMergeRequests).toHaveBeenCalledTimes(2);

    // Done, and forced due again the same day (or by another process): the dedupe key keeps it to one.
    await store.updateTask(task!.id, { status: "COMPLETED" });
    const third = await runProfileHarvestRound(deps(store, client));
    expect(third.enqueued).toEqual([PROJECT]);
    expect(await store.listTasks()).toHaveLength(1);
  });

  it("skips paused, disabled and not-yet-due projects", async () => {
    const store = new InMemoryStore();
    await enabledProject(store, { pausedReason: "consecutive_failures" });
    await store.updateProfileHarvestState(7, { enabled: false });
    await store.updateProfileHarvestState(8, { enabled: true, nextRunAt: new Date(NOW.getTime() + HOUR).toISOString() });
    const client = gitlab({ merged: [{ iid: 11, merged_at: "2026-11-16T09:00:00.000Z" }] });

    const result = await runProfileHarvestRound(deps(store, client));

    expect(result).toMatchObject({ enqueued: [], idle: [], failed: [] });
    expect(client.listEndedMergeRequests).not.toHaveBeenCalled();
  });

  it("tries a project again an hour later when GitLab fails", async () => {
    const store = new InMemoryStore();
    await enabledProject(store);
    const client = gitlab();
    client.listEndedMergeRequests.mockRejectedValue(new Error("502"));

    const result = await runProfileHarvestRound(deps(store, client));

    expect(result.failed).toEqual([PROJECT]);
    expect((await store.getProfileHarvestState(PROJECT)).nextRunAt).toBe(new Date(NOW.getTime() + HOUR).toISOString());
  });

  it("rolls the month over: zero tokens and lift a monthly_cap pause", async () => {
    const store = new InMemoryStore();
    await enabledProject(store, { monthKey: "2026-10", monthTokens: 1_600_000, pausedReason: "monthly_cap" });
    await store.updateProfileHarvestState(9, { enabled: true, monthKey: "2026-11", monthTokens: 5 });

    await runProfileHarvestRound(deps(store));

    expect(await store.getProfileHarvestState(PROJECT)).toMatchObject({ monthKey: "2026-11", monthTokens: 0 });
    expect((await store.getProfileHarvestState(PROJECT)).pausedReason).toBeUndefined();
    expect(await store.getProfileHarvestState(9)).toMatchObject({ monthKey: "2026-11", monthTokens: 5 });
  });
});

describe("maintainProfileCandidates (§2.2.6, §2.2.9)", () => {
  const scope = projectProfileScope(PROJECT);
  const content = {
    title: "接口金额用 string",
    body: "金额字段一律用 string。",
    category: "correctness" as const,
    strength: "should" as const,
    pathGlobs: [],
    languages: [],
    triggers: ["review" as const],
    examples: {},
    pinned: false,
  };
  const evidence = (iid: number) => ({ kind: "mr_note" as const, sourceKey: `note:${iid}:1`, mergeRequestIid: iid, observedAt: NOW.toISOString() });

  it("expires a candidate nobody touched for 30 days, whatever the harvest switch", async () => {
    const store = new InMemoryStore();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW.getTime() - 31 * DAY));
    const old = await store.createProfileRule(scope, { ...content, status: "candidate", origin: "harvest_comment", evidence: [evidence(1)] });
    vi.setSystemTime(new Date(NOW.getTime() - 5 * DAY));
    const fresh = await store.createProfileRule(scope, { ...content, title: "另一条", status: "candidate", origin: "manual" });
    vi.useRealTimers();

    const result = await maintainProfileCandidates({ store }, NOW);

    expect(result).toEqual({ expired: 1, promoted: 0 });
    const rules = await store.listProfileRules(scope);
    expect(rules.find((rule) => rule.seq === old.seq)).toMatchObject({ status: "expired", statusNote: "30 天无人处理，已过期" });
    expect(rules.find((rule) => rule.seq === fresh.seq)?.status).toBe("candidate");
    const audits = await store.listAuditEvents({ projectId: PROJECT });
    expect(audits).toEqual([expect.objectContaining({ action: "profile_rule_update", source: "system", result: `P-${old.seq} expired` })]);
  });

  it("activates a threshold candidate whose review window ran out, audited as the system", async () => {
    const store = new InMemoryStore();
    await store.updateProfileSettings(scope, { promotionPolicy: "threshold", promotionThreshold: 2, promotionDelayDays: 3 });
    const rule = await store.createProfileRule(scope, { ...content, status: "candidate", origin: "harvest_comment", evidence: [evidence(1), evidence(2)] });
    await store.updateProfileRule(scope, rule.seq, { promotionDueAt: new Date(NOW.getTime() - HOUR).toISOString() });

    const result = await maintainProfileCandidates({ store }, NOW);

    expect(result.promoted).toBe(1);
    const [after] = await store.listProfileRules(scope);
    expect(after).toMatchObject({ status: "active", statusNote: "自动通过 · 依据 2 条信号" });
    expect(after!.promotionDueAt).toBeUndefined();
    expect(after!.confirmedByUsername).toBeUndefined();
    const audits = await store.listAuditEvents({ projectId: PROJECT });
    expect(audits).toEqual([expect.objectContaining({ action: "profile_rule_confirm", source: "system", detail: expect.stringContaining("依据 2 条信号") })]);
    expect(audits[0]!.actor).toBeUndefined();
  });

  it("never auto-promotes an avoid candidate and drops a due date the policy no longer honours", async () => {
    const store = new InMemoryStore();
    await store.updateProfileSettings(scope, { promotionPolicy: "threshold", promotionThreshold: 2 });
    const avoid = await store.createProfileRule(scope, { ...content, strength: "avoid", status: "candidate", origin: "calibration", evidence: [evidence(1), evidence(2)] });
    await store.updateProfileRule(scope, avoid.seq, { promotionDueAt: new Date(NOW.getTime() - HOUR).toISOString() });

    const result = await maintainProfileCandidates({ store }, NOW);

    expect(result.promoted).toBe(0);
    const [after] = await store.listProfileRules(scope);
    expect(after!.status).toBe("candidate");
    expect(after!.promotionDueAt).toBeUndefined();
  });
});

describe("startProfileHarvestScheduler", () => {
  it("does nothing when the deployment turned it off", () => {
    const store = new InMemoryStore();
    const listDue = vi.spyOn(store, "listDueProfileHarvests");
    const stop = startProfileHarvestScheduler({
      ...deps(store),
      config: { defaultAgent: "codex", profileHarvest: { schedulerEnabled: false, intervalMs: 1000 } },
      runImmediately: true,
    });
    stop();
    expect(listDue).not.toHaveBeenCalled();
  });

  it("never overlaps a slow round", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    let release: () => void = () => undefined;
    const roll = vi.spyOn(store, "rollProfileHarvestMonth").mockImplementation(() => new Promise((resolve) => {
      release = () => resolve(0);
    }));
    const stop = startProfileHarvestScheduler({
      ...deps(store),
      config: { defaultAgent: "codex", profileHarvest: { schedulerEnabled: true, intervalMs: 1000 } },
    });
    await vi.advanceTimersByTimeAsync(3500);
    expect(roll).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(roll).toHaveBeenCalledTimes(2);
    stop();
  });
});
