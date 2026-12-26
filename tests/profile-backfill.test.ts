import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GitLabRequestError, type GitLabMergeRequestDetails } from "../packages/gitlab/src/index.ts";
import { profileIndependentSignalCount, type ProfileBackfillMergeRequest } from "../packages/shared/src/index.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig } from "../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerProjectProfileRoutes } from "../apps/server/src/modules/project-profile/http/project-profile.ts";
import {
  addProfileBackfillBudget,
  backfillBatchList,
  buildBackfillEstimate,
  clearProfileBackfillSnapshotCache,
  continueProfileBackfill,
  extendProfileBackfill,
  failProfileBackfillBatch,
  finishProfileBackfillBatch,
  gitLabRetryDelay,
  interruptProfileBackfills,
  pauseProfileBackfill,
  planProfileBackfill,
  profileBackfillRangeTo,
  profileHarvestFloor,
  resumeProfileBackfill,
  settleLostProfileBackfillBatch,
  skipProfileBackfillMergeRequest,
  snapshotBackfillMergeRequests,
  tokensPerMergeRequest,
  withGitLabRetry,
} from "../apps/server/src/modules/project-profile/backfill.ts";
import { collectProfileHarvest, HarvestMergeRequestReadError, listEndedMergeRequestsAfter, type ProfileHarvestGitLab } from "../apps/server/src/modules/project-profile/harvest-collect.ts";
import { profileHarvestTaskPayload, runProfileHarvestRound } from "../apps/server/src/modules/project-profile/harvest-scheduler.ts";
import { projectProfileScope } from "../apps/server/src/project-profile.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";

/** docs/design/project-profile-design.md §2.2.12: the history backfill. */

const NOW = new Date("2026-11-19T03:00:00.000Z");
const PROJECT = 2048;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const WEB = "https://gitlab.example/fe/app";

beforeEach(() => {
  clearProfileBackfillSnapshotCache();
});

function mr(iid: number, endedAt: string, extra: Partial<ProfileBackfillMergeRequest> = {}): ProfileBackfillMergeRequest {
  return { iid, state: "merged", endedAt, title: `MR ${iid}`, notes: 2, reviewed: true, ...extra };
}

function listGitLab(merged: GitLabMergeRequestDetails[], closed: GitLabMergeRequestDetails[] = []) {
  return {
    listEndedMergeRequests: vi.fn(async (_project: number | string, options: { state: "merged" | "closed"; updatedAfter?: string }) => ({
      items: options.state === "merged" ? merged : closed,
      truncated: false,
    })),
    getProject: vi.fn(async () => ({ id: PROJECT, path_with_namespace: "fe/app", web_url: WEB, default_branch: "main" })),
  };
}

async function backfill(store: InMemoryStore, mergeRequests: ProfileBackfillMergeRequest[], tokenBudget = 500_000) {
  return (await store.createProfileBackfill({
    projectId: PROJECT,
    rangeFrom: "2026-06-30T00:00:00.000Z",
    rangeTo: "2026-10-18T00:00:00.000Z",
    mergeRequests,
    tokenBudget,
  })).backfill;
}

describe("backfill range (§2.2.12 与日常收集的分界)", () => {
  it("stops where the daily harvest's coverage starts", async () => {
    const store = new InMemoryStore();
    expect(await profileBackfillRangeTo(store, PROJECT, NOW)).toBe(NOW.toISOString());
    await store.updateProfileHarvestState(PROJECT, { cursorAt: "2026-11-10T00:00:00.000Z", cursorIid: 4 });
    // Harvesting since before coveredFromAt existed and no task on record: the cursor's 30 days back.
    expect(await profileBackfillRangeTo(store, PROJECT, NOW)).toBe(new Date(new Date("2026-11-10T00:00:00.000Z").getTime() - 30 * DAY).toISOString());
    await store.updateProfileHarvestState(PROJECT, { coveredFromAt: "2026-10-18T00:00:00.000Z" });
    expect(await profileBackfillRangeTo(store, PROJECT, NOW)).toBe("2026-10-18T00:00:00.000Z");
  });

  it("starts the daily harvest's first window exactly at the backfill's upper edge, however long ago, or what it recorded", () => {
    const thirty = new Date(NOW.getTime() - 30 * DAY).toISOString();
    expect(profileHarvestFloor({}, undefined, NOW)).toBe(thirty);
    expect(profileHarvestFloor({}, { rangeTo: NOW.toISOString() }, NOW)).toBe(NOW.toISOString());
    // Harvesting turned on months after the backfill: no gap between the two ranges.
    expect(profileHarvestFloor({}, { rangeTo: "2026-01-01T00:00:00.000Z" }, NOW)).toBe("2026-01-01T00:00:00.000Z");
    expect(profileHarvestFloor({ coveredFromAt: "2026-10-01T00:00:00.000Z" }, { rangeTo: NOW.toISOString() }, NOW)).toBe("2026-10-01T00:00:00.000Z");
    expect(profileHarvestFloor({ cursorAt: "2026-11-01T00:00:00.000Z" }, undefined, NOW)).toBeUndefined();
  });
});

describe("snapshot and estimate", () => {
  it("harvests a later edit at the backfill boundary only once", async () => {
    const edge = "2026-10-18T00:00:00.000Z";
    const gitlab = listGitLab([
      { iid: 1, merged_at: edge, updated_at: "2026-10-20T00:00:00.000Z" },
      { iid: 2, merged_at: "2026-10-18T00:00:00.001Z" },
    ]);
    const history = await snapshotBackfillMergeRequests(gitlab, PROJECT, { rangeTo: edge }, new Set());
    const daily = await listEndedMergeRequestsAfter(gitlab, PROJECT, {}, NOW, { floor: profileHarvestFloor({}, history, NOW) });
    expect(history.mergeRequests.map(item => item.iid)).toEqual([1]);
    expect(daily.items.map(item => item.iid)).toEqual([2]);
  });

  it("keeps MRs that ended inside the range, oldest first, and marks the reviewed ones", async () => {
    const gitlab = listGitLab(
      [
        { iid: 3, title: "早于第一个任务", merged_at: "2026-06-29T00:00:00.000Z", user_notes_count: 4 },
        { iid: 8, title: "范围内", merged_at: "2026-07-05T00:00:00.000Z", user_notes_count: 0, sha: "h8" },
        { iid: 9, title: "日常收集负责", merged_at: "2026-10-19T00:00:00.000Z", user_notes_count: 1 },
      ],
      [{ iid: 7, title: "关闭", closed_at: "2026-07-01T00:00:00.000Z", user_notes_count: 3 }],
    );
    const snapshot = await snapshotBackfillMergeRequests(gitlab, PROJECT, { rangeFrom: "2026-06-30T00:00:00.000Z", rangeTo: "2026-10-18T00:00:00.000Z" }, new Set([8]));
    expect(snapshot.mergeRequests).toEqual([
      { iid: 7, state: "closed", endedAt: "2026-07-01T00:00:00.000Z", title: "关闭", notes: 3, reviewed: false },
      { iid: 8, state: "merged", endedAt: "2026-07-05T00:00:00.000Z", headSha: "h8", title: "范围内", notes: 0, reviewed: true },
    ]);
    expect(snapshot.cappedFrom).toBeUndefined();
    expect(gitlab.listEndedMergeRequests).toHaveBeenCalledWith(PROJECT, expect.objectContaining({ updatedAfter: "2026-06-30T00:00:00.000Z" }));
  });

  it("keeps only the most recent 5 000 (B3)", async () => {
    const merged = Array.from({ length: 5002 }, (_, index) => ({
      iid: index + 1,
      merged_at: new Date(new Date("2026-07-01T00:00:00.000Z").getTime() + index * MINUTE).toISOString(),
      user_notes_count: 1,
    }));
    const snapshot = await snapshotBackfillMergeRequests(listGitLab(merged), PROJECT, { rangeFrom: "2026-06-30T00:00:00.000Z", rangeTo: "2026-10-18T00:00:00.000Z" }, new Set());
    expect(snapshot.mergeRequests).toHaveLength(5000);
    expect(snapshot.mergeRequests[0]!.iid).toBe(3);
    expect(snapshot.cappedFrom).toBe(snapshot.mergeRequests[0]!.endedAt);
  });

  it("degrades gracefully with sort=desc when GitLab listing hits the page ceiling", async () => {
    const gitlab = {
      listEndedMergeRequests: vi.fn(async (_project: number | string, options: { state: "merged" | "closed"; sort?: "asc" | "desc" }) => ({
        items: options.state === "merged" ? [{ iid: 1, merged_at: "2026-07-01T00:00:00.000Z", user_notes_count: 2 }] : [],
        truncated: options.state === "merged",
      })),
    };
    const snapshot = await snapshotBackfillMergeRequests(gitlab, PROJECT, { rangeTo: "2026-10-18T00:00:00.000Z" }, new Set());
    expect(gitlab.listEndedMergeRequests).toHaveBeenCalledWith(PROJECT, expect.objectContaining({ sort: "desc" }));
    expect(snapshot.listingTruncated).toBe(true);
    expect(snapshot.mergeRequests.map((item) => item.iid)).toEqual([1]);
    expect(snapshot.rangeFrom).toBe("2026-07-01T00:00:00.000Z");
  });

  it("plans all-history backfill even when the project has no CI Agent tasks yet", async () => {
    const store = new InMemoryStore();
    const gitlab = listGitLab([
      { iid: 1, title: "历史 MR", merged_at: "2024-03-10T00:00:00.000Z", user_notes_count: 3 },
      { iid: 2, title: "较新 MR", merged_at: "2026-08-01T00:00:00.000Z", user_notes_count: 1 },
    ]);
    const { snapshot, estimate } = await planProfileBackfill({ store, gitlab, config: {} }, PROJECT, NOW, { fresh: true });
    expect(snapshot.mergeRequests.map((item) => item.iid)).toEqual([1, 2]);
    expect(snapshot.rangeFrom).toBe("2024-03-10T00:00:00.000Z");
    expect(estimate).toMatchObject({ mode: "initial", total: 2, withNotes: 2, reviewed: 0 });
    expect(estimate.reviewTasksRetainedFrom).toBeUndefined();
  });

  it("extends a completed backfill earlier without duplicating MRs or moving rangeTo", async () => {
    const store = new InMemoryStore();
    await store.createProfileBackfill({
      projectId: PROJECT,
      rangeFrom: "2026-07-29T00:00:00.000Z",
      rangeTo: "2026-10-18T00:00:00.000Z",
      mergeRequests: [mr(10, "2026-08-01T00:00:00.000Z")],
      tokenBudget: 500_000,
    });
    await store.updateProfileBackfill(PROJECT, { status: "completed", cursorIndex: 1, tokensUsed: 120_000, completedAt: NOW.toISOString() });
    const gitlab = listGitLab([
      { iid: 5, title: "更早 MR", merged_at: "2025-05-01T00:00:00.000Z", user_notes_count: 4 },
      { iid: 9, title: "边界 MR", merged_at: "2026-07-29T00:00:00.000Z", user_notes_count: 2 },
      { iid: 10, title: "已回填 MR", merged_at: "2026-08-01T00:00:00.000Z", user_notes_count: 2 },
    ]);
    const { snapshot, estimate } = await planProfileBackfill({ store, gitlab, config: {} }, PROJECT, NOW, { extend: true, fresh: true });
    expect(estimate).toMatchObject({ mode: "extend", total: 2, rangeTo: "2026-07-29T00:00:00.000Z", existingTokensUsed: 120_000, existingTokenBudget: 500_000 });
    expect(snapshot.mergeRequests.map((item) => item.iid)).toEqual([5, 9]);

    const extended = await extendProfileBackfill(store, {
      projectId: PROJECT,
      snapshot,
      tokenBudget: 600_000,
      maxBudget: 20_000_000,
      now: NOW,
    });
    expect(extended.status).toBe("running");
    expect(extended.rangeFrom).toBe("2025-05-01T00:00:00.000Z");
    expect(extended.rangeTo).toBe("2026-10-18T00:00:00.000Z");
    expect(extended.cursorIndex).toBe(1);
    expect(extended.total).toBe(3);
    expect(extended.mergeRequests.map((item) => item.iid)).toEqual([10, 5, 9]);
    expect(profileHarvestFloor({}, extended, NOW)).toBe("2026-10-18T00:00:00.000Z");
  });

  it("continues past a tied 5,000-MR cutoff even within the estimate cache lifetime", async () => {
    const store = new InMemoryStore();
    const edge = "2026-06-30T00:00:00.000Z";
    await backfill(store, [mr(6000, "2026-08-01T00:00:00.000Z")]);
    await store.updateProfileBackfill(PROJECT, { status: "completed", cursorIndex: 1 });
    const gitlab = listGitLab(Array.from({ length: 5001 }, (_, i) => ({ iid: i + 1, merged_at: edge })));
    const deps = { store, gitlab, config: {} };
    const { snapshot } = await planProfileBackfill(deps, PROJECT, NOW, { extend: true, fresh: true });
    expect(snapshot.mergeRequests).toHaveLength(5000);
    const extended = await extendProfileBackfill(store, {
      projectId: PROJECT, snapshot, tokenBudget: 500_000, maxBudget: 20_000_000, now: NOW,
    });
    await store.updateProfileBackfill(PROJECT, { status: "completed", cursorIndex: extended.total });
    const next = await planProfileBackfill(deps, PROJECT, NOW, { extend: true });
    expect(next.snapshot.mergeRequests.map(item => item.iid)).toEqual([1]);
    expect(await store.updateProfileBackfill(PROJECT, { total: 2 }, { statuses: ["completed"], total: 1 })).toBeUndefined();
  });

  it("lists again when the daily harvest's first run moved the upper edge since the estimate", async () => {
    const store = new InMemoryStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-30T00:00:00.000Z"));
    await store.tryCreateTask({ trigger: "PROFILE_HARVEST", project: { id: PROJECT, pathWithNamespace: "fe/app" }, agent: "codex", payload: {} });
    vi.useRealTimers();
    const gitlab = listGitLab([{ iid: 8, merged_at: "2026-07-05T00:00:00.000Z", user_notes_count: 1 }]);
    const deps = { store, gitlab, config: {} };
    await planProfileBackfill(deps, PROJECT, NOW, { fresh: true });
    expect((await planProfileBackfill(deps, PROJECT, NOW)).snapshot.rangeTo).toBe(NOW.toISOString());
    expect(gitlab.listEndedMergeRequests).toHaveBeenCalledTimes(2);
    await store.updateProfileHarvestState(PROJECT, { coveredFromAt: "2026-10-20T00:00:00.000Z" });
    expect((await planProfileBackfill(deps, PROJECT, NOW)).snapshot.rangeTo).toBe("2026-10-20T00:00:00.000Z");
    expect(gitlab.listEndedMergeRequests).toHaveBeenCalledTimes(4);
  });

  it("estimates from MRs with content and suggests a budget rounded up to 100k, at least 200k", () => {
    const snapshot = {
      rangeFrom: "2026-06-30T00:00:00.000Z",
      rangeTo: "2026-10-18T00:00:00.000Z",
      mergeRequests: [mr(1, "2026-07-01T00:00:00.000Z"), mr(2, "2026-07-02T00:00:00.000Z", { reviewed: false }), mr(3, "2026-07-03T00:00:00.000Z", { reviewed: false, notes: 0 })],
    };
    const estimate = buildBackfillEstimate(snapshot, { tokens: 1800, source: "default" }, 20_000_000);
    expect(estimate).toMatchObject({ total: 3, reviewed: 1, withNotes: 1, empty: 1, estimatedTokens: { low: 2160, high: 5400 }, estimatedBatches: 1, suggestedBudget: 200_000 });
    const big = buildBackfillEstimate({ ...snapshot, mergeRequests: Array.from({ length: 400 }, (_, index) => mr(index + 1, "2026-07-01T00:00:00.000Z")) }, { tokens: 1800, source: "default" }, 1_000_000);
    expect(big.estimatedTokens.high).toBe(1_080_000);
    expect(big.suggestedBudget).toBe(1_000_000);
  });

  it("averages tokens per MR over past harvests that ran an agent, the default below three", () => {
    const run = (tokens: number, mergeRequests: number, agentRan = true) => ({ payload: { profileHarvestResult: { tokens, mergeRequests, agentRan } } });
    expect(tokensPerMergeRequest([run(1000, 1), run(2000, 1)])).toEqual({ tokens: 1800, source: "default" });
    expect(tokensPerMergeRequest([run(3000, 2), run(3000, 1), run(0, 5, false), run(3000, 3)])).toEqual({ tokens: 1500, source: "history" });
  });
});

describe("batches", () => {
  const queueDeps = (store: InMemoryStore) => {
    const enqueueTask = vi.fn(async (_taskId: string): Promise<void> => undefined);
    return {
      store,
      gitlab: listGitLab([]),
      enqueueTask,
      tasks: taskEnqueuePort({ store, enqueue: (taskId) => enqueueTask(taskId) }),
      config: { defaultAgent: "codex" as const },
    };
  };

  it("queues one batch as a PROFILE_HARVEST task marked as a backfill, and nothing while it runs", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z"), mr(2, "2026-07-02T00:00:00.000Z")]);
    const deps = queueDeps(store);
    // The batch is recorded on the backfill before it is published, so a worker that claims it at once finds it expected.
    deps.enqueueTask.mockImplementation(async (taskId: string) => {
      expect((await store.getProfileBackfill(PROJECT))!.currentTaskId).toBe(taskId);
    });
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("enqueued");
    const current = (await store.getProfileBackfill(PROJECT))!;
    const task = (await store.getTask(current.currentTaskId!))!;
    expect(task.trigger).toBe("PROFILE_HARVEST");
    expect(profileHarvestTaskPayload(task.payload)).toEqual({ manual: false, backfill: { batch: 1 } });
    expect(deps.enqueueTask).toHaveBeenCalledWith(task.id);
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("busy");
    expect(deps.enqueueTask).toHaveBeenCalledTimes(1);
  });

  it("waits for a daily harvest of the same project; a batch that ended without its hooks interrupts the run", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    const deps = queueDeps(store);
    const { task: daily } = await store.tryCreateTask({ trigger: "PROFILE_HARVEST", project: { id: PROJECT, pathWithNamespace: "fe/app" }, agent: "codex", payload: {} });
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("busy");
    await store.updateTask(daily.id, { status: "COMPLETED" });
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("enqueued");
    const first = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    await store.updateTask(first, { status: "CANCELLED" });
    // Never resumed by itself: the run stops as 「已中断」 until a Maintainer continues it.
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("inactive");
    const after = (await store.getProfileBackfill(PROJECT))!;
    expect(after).toMatchObject({ status: "paused", pausedReason: "interrupted" });
    expect(after.currentTaskId).toBeUndefined();
    expect(deps.enqueueTask).toHaveBeenCalledTimes(1);
  });

  it("stops the run as interrupted, with the reason, when the batch cannot even be created", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    const deps = queueDeps(store);
    deps.gitlab.getProject.mockRejectedValueOnce(new GitLabRequestError(503, "unavailable"));
    await expect(continueProfileBackfill(deps, PROJECT, NOW)).rejects.toThrow("503");
    expect(await store.getProfileBackfill(PROJECT)).toMatchObject({ status: "paused", pausedReason: "interrupted", lastError: expect.stringContaining("第 1 批创建失败") });
    expect(await store.listProjectTasksByTrigger(PROJECT, "PROFILE_HARVEST", 10)).toEqual([]);
  });

  it("stops the run as interrupted, with the reason, when the routed runner environment does not support the batch (phase 2 2.0 E2b-2)", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    const deps = { ...queueDeps(store), tasks: taskEnqueuePort({ store, runnerSupport: async () => ({ status: "rejected", reason: "AX 运行环境暂不支持画像收集。" }) }) };
    await expect(continueProfileBackfill(deps, PROJECT, NOW)).rejects.toThrow("AX 运行环境暂不支持画像收集。");
    expect(await store.getProfileBackfill(PROJECT)).toMatchObject({ status: "paused", pausedReason: "interrupted", lastError: "第 1 批创建失败：AX 运行环境暂不支持画像收集。" });
    expect(await store.listProjectTasksByTrigger(PROJECT, "PROFILE_HARVEST", 10)).toEqual([]);
  });

  it("stops the run as interrupted when the batch cannot be published, leaving nothing PENDING", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    const deps = queueDeps(store);
    deps.enqueueTask.mockRejectedValueOnce(new Error("redis down"));
    await expect(continueProfileBackfill(deps, PROJECT, NOW)).rejects.toThrow("redis down");
    const after = (await store.getProfileBackfill(PROJECT))!;
    expect(after).toMatchObject({ status: "paused", pausedReason: "interrupted", lastError: "第 1 批排队失败：redis down" });
    expect(after.currentTaskId).toBeUndefined();
    const tasks = await store.listProjectTasksByTrigger(PROJECT, "PROFILE_HARVEST", 10);
    expect(tasks.map((task) => task.status)).toEqual(["CANCELLED"]);
  });

  it("leaves a FAILED batch to the worker's failure hook, and takes it over only after the grace period", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    await continueProfileBackfill(queueDeps(store), PROJECT, NOW);
    const taskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    await store.updateTask(taskId, { status: "FAILED", completedAt: NOW.toISOString() });
    // The page polls between the task turning FAILED and the hook recording its tokens and error.
    expect(await settleLostProfileBackfillBatch(store, PROJECT, new Date(NOW.getTime() + 30_000))).toMatchObject({ status: "running", currentTaskId: taskId });
    expect(await settleLostProfileBackfillBatch(store, PROJECT, new Date(NOW.getTime() + 3 * MINUTE)))
      .toMatchObject({ status: "paused", pausedReason: "interrupted" });
  });

  it("settles a BLOCKED_CREDENTIAL_SCOPE batch immediately with its error message", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    await continueProfileBackfill(queueDeps(store), PROJECT, NOW);
    const taskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    const errorMessage = "未找到可用凭证：请项目 Maintainer 绑定 codex 凭证后重新触发";
    await store.updateTask(taskId, { status: "BLOCKED_CREDENTIAL_SCOPE", completedAt: NOW.toISOString(), errorMessage });
    const settled = await settleLostProfileBackfillBatch(store, PROJECT, new Date(NOW.getTime() + 1_000));
    expect(settled).toMatchObject({ status: "paused", pausedReason: "interrupted", lastError: errorMessage });
    expect(settled?.currentTaskId).toBeUndefined();
  });

  it("persists triggerActor from startedByUserId/startedByUsername or explicit actor so credential resolution is not actorless", async () => {
    const store = new InMemoryStore();
    await store.createProfileBackfill({
      projectId: PROJECT,
      rangeFrom: "2026-06-30T00:00:00.000Z",
      rangeTo: "2026-10-18T00:00:00.000Z",
      mergeRequests: [mr(1, "2026-07-01T00:00:00.000Z")],
      tokenBudget: 500_000,
      startedByUserId: 42,
      startedByUsername: "alice",
    });
    const deps = { ...queueDeps(store), config: { defaultAgent: "codex" as const, gitlabUrl: "https://gitlab.example" } };
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("enqueued");
    const firstTaskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    expect((await store.getTask(firstTaskId))?.triggerActor).toMatchObject({ gitlabUserId: 42, username: "alice" });

    await store.updateTask(firstTaskId, { status: "CANCELLED" });
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("inactive");
    await resumeProfileBackfill(store, PROJECT, NOW);
    expect(await continueProfileBackfill(deps, PROJECT, NOW, { actor: { gitlabUserId: 99, username: "bob" } })).toBe("enqueued");
    const secondTaskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    expect((await store.getTask(secondTaskId))?.triggerActor).toEqual({ gitlabUserId: 99, username: "bob" });
  });

  it("marks running backfills interrupted at server start and cancels their pending batch", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    const deps = queueDeps(store);
    await continueProfileBackfill(deps, PROJECT, NOW);
    const taskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    expect(await interruptProfileBackfills(store, NOW)).toEqual([PROJECT]);
    expect(await store.getProfileBackfill(PROJECT)).toMatchObject({ status: "paused", pausedReason: "interrupted", pausedAt: NOW.toISOString() });
    expect((await store.getTask(taskId))!.status).toBe("CANCELLED");
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("inactive");
    expect(await interruptProfileBackfills(store, NOW)).toEqual([]);

    // Paused while its batch ran, then restarted: the batch is cancelled, the pause stays.
    await resumeProfileBackfill(store, PROJECT, NOW);
    await continueProfileBackfill(deps, PROJECT, NOW);
    const running = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    await store.updateTask(running, { status: "RUNNING" });
    await pauseProfileBackfill(store, PROJECT, "li.wei", NOW);
    await interruptProfileBackfills(store, NOW);
    expect((await store.getTask(running))!.status).toBe("CANCELLED");
    const paused = (await store.getProfileBackfill(PROJECT))!;
    expect(paused).toMatchObject({ status: "paused", pausedReason: "user" });
    expect(paused.currentTaskId).toBeUndefined();
    await resumeProfileBackfill(store, PROJECT, NOW);
    expect(await continueProfileBackfill(deps, PROJECT, NOW)).toBe("enqueued");
  });

  it("is never started or resumed by the harvest scheduler", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    const enqueueTask = vi.fn(async () => undefined);
    await runProfileHarvestRound({ store, gitlab: listGitLab([]), tasks: taskEnqueuePort({ store, enqueue: enqueueTask }), config: { defaultAgent: "codex" }, now: () => NOW });
    expect(enqueueTask).not.toHaveBeenCalled();
    expect((await store.getProfileBackfill(PROJECT))!.currentTaskId).toBeUndefined();
  });

  it("cancels a batch still waiting in the queue when paused", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    await continueProfileBackfill(queueDeps(store), PROJECT, NOW);
    const taskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    const paused = await pauseProfileBackfill(store, PROJECT, "li.wei", NOW);
    expect(paused).toMatchObject({ status: "paused", pausedReason: "user" });
    expect(paused.currentTaskId).toBeUndefined();
    expect((await store.getTask(taskId))!.status).toBe("CANCELLED");
  });

  it("finishes a batch once: moves the cursor, adds counts, schedules the next after the gap or pauses on the budget", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z"), mr(2, "2026-07-02T00:00:00.000Z"), mr(3, "2026-07-03T00:00:00.000Z")], 10_000);
    await store.updateProfileBackfill(PROJECT, { currentTaskId: "b1" });
    const result = { outcomes: 4, candidatesCreated: 1, evidenceAdded: 2 };
    const after = await finishProfileBackfillBatch(store, { projectId: PROJECT, taskId: "b1", consumed: 2, tokens: 4000, result, now: NOW, gapMs: MINUTE });
    expect(after).toMatchObject({ status: "running", cursorIndex: 2, tokensUsed: 4000, outcomesWritten: 4, candidatesCreated: 1, evidenceAdded: 2, batches: 1, nextBatchAt: new Date(NOW.getTime() + MINUTE).toISOString() });
    expect(after!.currentTaskId).toBeUndefined();
    // A repeated finish of the same task changes nothing.
    expect(await finishProfileBackfillBatch(store, { projectId: PROJECT, taskId: "b1", consumed: 2, tokens: 4000, result, now: NOW, gapMs: MINUTE })).toBeUndefined();

    await store.updateProfileBackfill(PROJECT, { currentTaskId: "b2" });
    expect(await finishProfileBackfillBatch(store, { projectId: PROJECT, taskId: "b2", consumed: 0, tokens: 7000, result, now: NOW, gapMs: MINUTE }))
      .toMatchObject({ status: "paused", pausedReason: "budget", tokensUsed: 11_000 });
  });

  it("completes when the snapshot is used up, and keeps a user pause taken while the batch ran", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z"), mr(2, "2026-07-02T00:00:00.000Z")]);
    await store.updateProfileBackfill(PROJECT, { currentTaskId: "b1" });
    await pauseProfileBackfill(store, PROJECT, "li.wei", NOW);
    const paused = await finishProfileBackfillBatch(store, { projectId: PROJECT, taskId: "b1", consumed: 1, tokens: 10, result: { outcomes: 0, candidatesCreated: 0, evidenceAdded: 0 }, now: NOW, gapMs: MINUTE });
    expect(paused).toMatchObject({ status: "paused", pausedReason: "user", pausedByUsername: "li.wei", cursorIndex: 1 });
    await resumeProfileBackfill(store, PROJECT, NOW);
    await store.updateProfileBackfill(PROJECT, { currentTaskId: "b2" });
    const done = await finishProfileBackfillBatch(store, { projectId: PROJECT, taskId: "b2", consumed: 1, tokens: 10, result: { outcomes: 0, candidatesCreated: 0, evidenceAdded: 0 }, now: NOW, gapMs: MINUTE });
    expect(done).toMatchObject({ status: "completed", cursorIndex: 2, completedAt: NOW.toISOString() });
  });

  it("pauses on the first failed batch, with no automatic retry, and names the stuck MR", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(4, "2026-07-01T00:00:00.000Z"), mr(5, "2026-07-02T00:00:00.000Z")]);
    await store.updateProfileBackfill(PROJECT, { currentTaskId: "b1", nextBatchAt: NOW.toISOString() });
    expect(await failProfileBackfillBatch(store, { projectId: PROJECT, taskId: "b1", message: "读取 !5 失败：GitLab request failed 502", tokens: 100, now: NOW }))
      .toEqual({ failures: 1, paused: true });
    const after = (await store.getProfileBackfill(PROJECT))!;
    expect(after).toMatchObject({ status: "paused", pausedReason: "failures", stuckIid: 5, cursorIndex: 0, tokensUsed: 100, lastError: "读取 !5 失败：GitLab request failed 502" });
    expect(after.nextBatchAt).toBeUndefined();
    expect(await store.listDueProfileBackfills("9999-01-01T00:00:00.000Z", 10)).toEqual([]);
    expect(await failProfileBackfillBatch(store, { projectId: PROJECT, taskId: "stale", message: "x", tokens: 1, now: NOW })).toBeUndefined();

    // A failure of a batch the Maintainer already paused keeps the user pause; without a 「读取 !n」 message the cursor's MR is named.
    await resumeProfileBackfill(store, PROJECT, NOW);
    await store.updateProfileBackfill(PROJECT, { currentTaskId: "b2", status: "paused", pausedReason: "user" });
    await failProfileBackfillBatch(store, { projectId: PROJECT, taskId: "b2", message: "agent output did not parse", tokens: 50, now: NOW });
    expect(await store.getProfileBackfill(PROJECT)).toMatchObject({ status: "paused", pausedReason: "user", stuckIid: 4, tokensUsed: 150 });
  });

  it("lets a Maintainer skip only the stuck MR, retry, and top the budget up to the cap", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(4, "2026-07-01T00:00:00.000Z"), mr(5, "2026-07-02T00:00:00.000Z")], 1000);
    await store.updateProfileBackfill(PROJECT, { status: "paused", pausedReason: "failures", consecutiveFailures: 3, stuckIid: 4 });
    await expect(skipProfileBackfillMergeRequest(store, PROJECT, 5, NOW)).rejects.toMatchObject({ code: "backfill_skip_refused" });
    expect(await skipProfileBackfillMergeRequest(store, PROJECT, 4, NOW)).toMatchObject({ status: "running", cursorIndex: 1, skippedIids: [4], consecutiveFailures: 0 });

    await store.updateProfileBackfill(PROJECT, { status: "paused", pausedReason: "budget", tokensUsed: 1000 });
    await expect(resumeProfileBackfill(store, PROJECT, NOW)).rejects.toMatchObject({ code: "backfill_budget" });
    await expect(addProfileBackfillBudget(store, PROJECT, 5000, 5000, NOW)).rejects.toMatchObject({ code: "budget_over_max" });
    // Two top-ups in parallel: the second one sees the budget changed under it and is refused, not stacked past the cap.
    const [first, second] = await Promise.allSettled([
      addProfileBackfillBudget(store, PROJECT, 3000, 5000, NOW),
      addProfileBackfillBudget(store, PROJECT, 3000, 5000, NOW),
    ]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect((await store.getProfileBackfill(PROJECT))!.tokenBudget).toBe(4000);
    expect(await addProfileBackfillBudget(store, PROJECT, 1000, 5000, NOW)).toMatchObject({ status: "running", tokenBudget: 5000 });
  });

  it("hands the collector the snapshot from the cursor, skipping MRs with nothing to read", () => {
    const list = backfillBatchList({ cursorIndex: 1, mergeRequests: [mr(1, "2026-07-01T00:00:00.000Z"), mr(2, "2026-07-02T00:00:00.000Z", { reviewed: false, notes: 0 }), mr(3, "2026-07-03T00:00:00.000Z")] }, WEB);
    expect(list).toEqual([
      expect.objectContaining({ iid: 2, skipRead: true, webUrl: `${WEB}/-/merge_requests/2` }),
      expect.not.objectContaining({ skipRead: true }),
    ]);
  });
});

describe("collecting a backfill batch", () => {
  const gitlab = (discussions: Record<number, unknown>): ProfileHarvestGitLab => ({
    listEndedMergeRequests: vi.fn(async () => { throw new Error("a backfill batch never lists"); }),
    listAllMergeRequestDiscussions: vi.fn(async (_project: number | string, iid: number) => {
      const value = discussions[iid];
      if (value instanceof Error) throw value;
      return (value ?? []) as never;
    }),
    listMergeRequestCommits: vi.fn(async () => []),
    getCommitDiff: vi.fn(async () => []),
    getFileBlame: vi.fn(async () => []),
    compareRefs: vi.fn(async () => ({ diffs: [] })),
    getProjectFileRaw: vi.fn(async () => ""),
    listRepositoryTree: vi.fn(async () => ({ items: [], truncated: false })),
    getProject: vi.fn(async () => ({ id: PROJECT, path_with_namespace: "fe/app" })),
  });
  const deps = (client: ProfileHarvestGitLab) => ({
    store: new InMemoryStore(),
    gitlab: client,
    config: { botUsername: "bot", ignoredUsers: [], agentGitUserName: "CI Agent", agentGitUserEmail: "ci@example.com" },
  });
  const input = (items: ReturnType<typeof backfillBatchList>) => ({
    task: { id: "b1", project: { id: PROJECT, pathWithNamespace: "fe/app", webUrl: WEB } },
    state: { runInputTokenCap: 60_000 },
    rules: [],
    now: NOW,
    backfill: { mergeRequests: items },
  });

  it("walks the given list, counts empty and deleted MRs as consumed, and never lists", async () => {
    const client = gitlab({ 2: new GitLabRequestError(404, "gone") });
    const items = backfillBatchList({ cursorIndex: 0, mergeRequests: [mr(1, "2026-07-01T00:00:00.000Z", { reviewed: false, notes: 0 }), mr(2, "2026-07-02T00:00:00.000Z"), mr(3, "2026-07-03T00:00:00.000Z")] }, WEB);
    const collection = await collectProfileHarvest(deps(client), input(items));
    expect(collection.consumed).toBe(3);
    expect(collection.input.window.mergeRequests).toEqual([3]);
    expect(collection.notes).toContain("!2 已不存在（404），跳过");
    expect(client.listEndedMergeRequests).not.toHaveBeenCalled();
    expect(client.listAllMergeRequestDiscussions).toHaveBeenCalledTimes(2);
  });

  it("keeps the progress over empty MRs when the next one fails, so the cursor lands on the failing MR", async () => {
    const client = gitlab({ 11: new GitLabRequestError(500, "boom") });
    const items = backfillBatchList({ cursorIndex: 0, mergeRequests: [mr(10, "2026-07-01T00:00:00.000Z", { reviewed: false, notes: 0 }), mr(11, "2026-07-02T00:00:00.000Z")] }, WEB);
    const collection = await collectProfileHarvest(deps(client), input(items));
    expect(collection.consumed).toBe(1);
    expect(collection.truncated).toBe(true);
  });

  it("skips only an MR that is gone: a 404 inside a readable MR is a read failure", async () => {
    const client = gitlab({});
    (client.listMergeRequestCommits as ReturnType<typeof vi.fn>).mockRejectedValue(new GitLabRequestError(404, "commit gone"));
    const items = backfillBatchList({ cursorIndex: 0, mergeRequests: [mr(12, "2026-07-01T00:00:00.000Z", { headSha: "h12" })] }, WEB);
    await expect(collectProfileHarvest(deps(client), input(items))).rejects.toBeInstanceOf(HarvestMergeRequestReadError);
  });

  it("fails on an unreadable first MR, naming it", async () => {
    const client = gitlab({ 2: new GitLabRequestError(500, "boom") });
    const items = backfillBatchList({ cursorIndex: 0, mergeRequests: [mr(2, "2026-07-02T00:00:00.000Z"), mr(3, "2026-07-03T00:00:00.000Z")] }, WEB);
    const failure = await collectProfileHarvest(deps(client), input(items)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HarvestMergeRequestReadError);
    expect(failure).toMatchObject({ mergeRequestIid: 2, message: expect.stringMatching(/^读取 !2 失败/) });
  });
});

describe("listing ended MRs without a cursor", () => {
  it("reads on past a cut page page by page, even when a bulk update gave every MR the same updated_at", async () => {
    const same = "2026-07-02T00:00:00.000Z";
    const pages: Array<number | undefined> = [];
    const gitlab = {
      listEndedMergeRequests: vi.fn(async (_project: number | string, options: { state: "merged" | "closed"; updatedAfter?: string; page?: number }) => {
        if (options.state === "closed") return { items: [], truncated: false };
        pages.push(options.page);
        expect(options.updatedAfter).toBe("2026-07-01T00:00:00.000Z");
        return options.page === undefined
          ? { items: [1, 2, 3].map((iid) => ({ iid, merged_at: "2026-06-01T00:00:00.000Z", updated_at: same })), truncated: true }
          : { items: [{ iid: 9, merged_at: "2026-07-05T00:00:00.000Z", updated_at: same }], truncated: false };
      }),
    };
    const result = await listEndedMergeRequestsAfter(gitlab, PROJECT, {}, NOW, { floor: "2026-07-01T00:00:00.000Z" });
    expect(pages).toEqual([undefined, 21]);
    expect(result.items.map((item) => item.iid)).toEqual([9]);
    expect(result.truncated).toBe(false);
  });

  it("reads a cut list to the end even when it already holds an MR past the cursor, so the shared cursor skips none", async () => {
    let call = 0;
    const gitlab = {
      listEndedMergeRequests: vi.fn(async (_project: number | string, options: { state: "merged" | "closed" }) => {
        if (options.state === "closed") return { items: [{ iid: 20, closed_at: "2026-07-20T00:00:00.000Z", updated_at: "2026-07-20T00:00:00.000Z" }], truncated: false };
        call += 1;
        return (options as { page?: number }).page === undefined
          ? { items: [{ iid: 21, merged_at: "2026-07-25T00:00:00.000Z", updated_at: "2026-07-25T00:00:00.000Z" }], truncated: true }
          // Merged on 07-05 but last updated on 08-10: only on the next page.
          : { items: [{ iid: 22, merged_at: "2026-07-05T00:00:00.000Z", updated_at: "2026-08-10T00:00:00.000Z" }], truncated: false };
      }),
    };
    const result = await listEndedMergeRequestsAfter(gitlab, PROJECT, {}, NOW, { floor: "2026-07-01T00:00:00.000Z" });
    expect(result.items.map((item) => item.iid)).toEqual([22, 20, 21]);
    expect(result.truncated).toBe(false);
    // The scheduler's capped probe reads only what it asked for.
    call = 0;
    expect((await listEndedMergeRequestsAfter(gitlab, PROJECT, {}, NOW, { floor: "2026-07-01T00:00:00.000Z", maxPages: 1 })).truncated).toBe(true);
  });

  it("lets the batch a worker already took finish when a Maintainer pauses (「当前批次跑完」)", async () => {
    const { store, worker, taskId } = await workerSetup();
    await store.updateTask(taskId, { status: "RUNNING" });
    await pauseProfileBackfill(store, PROJECT, "li.wei", NOW);
    await store.updateTask(taskId, { status: "PENDING" });
    await worker.processTask(taskId);
    expect((await store.getTask(taskId))!.status).toBe("COMPLETED");
    expect(await store.getProfileBackfill(PROJECT)).toMatchObject({ status: "completed", cursorIndex: 2 });
  });

  it("leaves a batch that a parallel caller recorded to that caller", async () => {
    const store = new InMemoryStore();
    await backfill(store, [mr(1, "2026-07-01T00:00:00.000Z")]);
    const enqueueTask = vi.fn(async (_taskId: string): Promise<void> => undefined);
    const deps = { store, gitlab: listGitLab([]), enqueueTask, tasks: taskEnqueuePort({ store, enqueue: enqueueTask }), config: { defaultAgent: "codex" as const } };
    const [first, second] = await Promise.all([continueProfileBackfill(deps, PROJECT, NOW), continueProfileBackfill(deps, PROJECT, NOW)]);
    expect([first, second].sort()).toEqual(["busy", "enqueued"]);
    const taskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    expect((await store.getTask(taskId))!.status).toBe("PENDING");
    expect(deps.enqueueTask).toHaveBeenCalledTimes(1);
  });
});

describe("GitLab retries", () => {
  it("retries 429 / 5xx / network errors up to three times and passes the rest through", async () => {
    expect(gitLabRetryDelay(new GitLabRequestError(429, ""), 0)).toBe(10_000);
    expect(gitLabRetryDelay(new GitLabRequestError(503, ""), 1)).toBe(8_000);
    expect(gitLabRetryDelay(new GitLabRequestError(404, ""), 0)).toBeUndefined();
    expect(gitLabRetryDelay(new Error("GitLab request timed out after 30000ms"), 2)).toBe(30_000);
    expect(gitLabRetryDelay(new GitLabRequestError(502, ""), 3)).toBeUndefined();

    const sleep = vi.fn(async () => undefined);
    let calls = 0;
    const client = withGitLabRetry({
      async read(value: number) {
        calls += 1;
        if (calls < 3) throw new GitLabRequestError(502, "bad gateway");
        return value * 2;
      },
      async broken() {
        throw new GitLabRequestError(403, "forbidden");
      },
    }, { sleep });
    expect(await client.read(21)).toBe(42);
    expect(sleep.mock.calls).toEqual([[2_000], [8_000]]);
    await expect(client.broken()).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("auto-promotion ignores backfill evidence (B1)", () => {
  it("counts only signals the daily harvest saw", () => {
    expect(profileIndependentSignalCount([
      { mergeRequestIid: 1, backfill: true },
      { mergeRequestIid: 2, backfill: true },
      { mergeRequestIid: 3 },
    ])).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Through the worker and the API
// ---------------------------------------------------------------------------

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function config(workspaceRoot: string): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "dev-agent-bot",
    agentGitUserName: "CI Agent",
    agentGitUserEmail: "ci-agent@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot,
    defaultBranch: "main",
    reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG },
  };
}

function workerGitLab(failDiscussions = false): ProfileHarvestGitLab {
  return {
    listEndedMergeRequests: vi.fn(async () => ({ items: [], truncated: false })),
    listAllMergeRequestDiscussions: vi.fn(async () => {
      if (failDiscussions) throw new GitLabRequestError(500, "boom");
      return [{ id: "d1", notes: [{ id: 9912, body: "接口层的金额字段一律用 string 传输，不要用 number，避免精度丢失", author: { username: "li.wei" }, created_at: "2026-07-01T00:00:00.000Z" }] }];
    }),
    listMergeRequestCommits: vi.fn(async () => []),
    getCommitDiff: vi.fn(async () => []),
    getFileBlame: vi.fn(async () => []),
    compareRefs: vi.fn(async () => ({ diffs: [] })),
    getProjectFileRaw: vi.fn(async () => ""),
    listRepositoryTree: vi.fn(async () => ({ items: [], truncated: false })),
    getProject: vi.fn(async () => ({ id: PROJECT, path_with_namespace: "fe/app", web_url: WEB, default_branch: "main" })),
  } as unknown as ProfileHarvestGitLab;
}

async function workerSetup(failDiscussions = false, runnerError?: string) {
  root = mkdtempSync(path.join(tmpdir(), "profile-backfill-worker-"));
  const store = new InMemoryStore();
  await store.updateProfileHarvestState(PROJECT, { cursorAt: "2026-11-10T00:00:00.000Z", cursorIid: 5 });
  // Even the auto policy must not activate what a backfill batch found (B1).
  await store.updateProfileSettings(projectProfileScope(PROJECT), { promotionPolicy: "auto" });
  const gitlab = workerGitLab(failDiscussions);
  const answer = JSON.stringify({
    candidates: [{ action: "new", title: "接口金额字段用 string", body: "接口层表示金额的字段必须用 string。", category: "correctness", strength: "must", globs: ["src/api/**"], evidence: ["note:12:9912"], confidence: 0.8 }],
    replies: [],
  });
  const runner = {
    executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
      // consolidation-plan-2026-11 1.3 H5b: a runner failure instead of an answer.
      if (runnerError) throw new Error(runnerError);
      events.onStdout?.(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}\n`);
      return 0;
    }),
  } as unknown as DockerAgentRunner;
  const enqueueTask = vi.fn(async () => undefined);
  const worker = await createEnforceWorker(store, config(root), runner, undefined, { harvestGitLab: gitlab, enqueueTask });
  await backfill(store, [mr(12, "2026-07-01T00:00:00.000Z"), mr(13, "2026-07-02T00:00:00.000Z", { reviewed: false, notes: 0 })]);
  await continueProfileBackfill({ store, gitlab, tasks: taskEnqueuePort({ store, enqueue: enqueueTask }), config: { defaultAgent: "codex" } }, PROJECT, new Date());
  const taskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
  return { store, worker, runner, taskId };
}

describe("a backfill batch through the worker", () => {
  it("writes backfill evidence, never promotes, completes the backfill and leaves the daily cursor and month alone", async () => {
    const { store, worker, taskId } = await workerSetup();
    await worker.processTask(taskId);

    expect((await store.getTask(taskId))!.status).toBe("COMPLETED");
    const [rule] = await store.listProfileRules(projectProfileScope(PROJECT));
    expect(rule).toMatchObject({ status: "candidate", title: "接口金额字段用 string" });
    expect(rule!.evidence).toEqual([expect.objectContaining({ backfill: true, mergeRequestIid: 12 })]);
    expect(await store.getProfileBackfill(PROJECT)).toMatchObject({ status: "completed", cursorIndex: 2, batches: 1, candidatesCreated: 1 });
    expect(await store.getProfileHarvestState(PROJECT)).toMatchObject({ cursorAt: "2026-11-10T00:00:00.000Z", cursorIid: 5, monthTokens: 0, consecutiveFailures: 0 });
  });

  it("pauses the backfill the same way when the batch is blocked on auth, and leaves the daily harvest alone (H5b)", async () => {
    const { store, worker, taskId } = await workerSetup(false, "codex auth expired");
    await worker.processTask(taskId);

    expect((await store.getTask(taskId))!.status).toBe("BLOCKED_AUTH");
    expect(await store.getProfileBackfill(PROJECT)).toMatchObject({ status: "paused", pausedReason: "failures", consecutiveFailures: 1 });
    expect((await store.getProfileBackfill(PROJECT))!.currentTaskId).toBeUndefined();
    expect(await store.getProfileHarvestState(PROJECT)).toMatchObject({ consecutiveFailures: 0 });
  });

  it("pauses the backfill on a failed batch, and leaves the daily harvest alone", async () => {
    const { store, worker, taskId } = await workerSetup(true);
    await worker.processTask(taskId);

    expect((await store.getTask(taskId))!.status).toBe("FAILED");
    expect(await store.getProfileBackfill(PROJECT)).toMatchObject({ status: "paused", pausedReason: "failures", consecutiveFailures: 1, stuckIid: 12, cursorIndex: 0 });
    expect((await store.getProfileBackfill(PROJECT))!.currentTaskId).toBeUndefined();
    expect(await store.getProfileHarvestState(PROJECT)).toMatchObject({ consecutiveFailures: 0 });
  });
});

describe("backfill API", () => {
  async function api(access = 40) {
    const store = new InMemoryStore();
    const fastify = Fastify();
    fastify.addHook("preHandler", async (request) => {
      setOauthUser(request, { id: 42, username: "alice", name: "Alice", accessToken: "token", scopes: ["api"] } as AuthenticatedGitLabUser);
    });
    const gitlab = listGitLab([
      { iid: 12, title: "金额", merged_at: "2026-07-05T00:00:00.000Z", user_notes_count: 3 },
      { iid: 13, title: "空", merged_at: "2026-07-06T00:00:00.000Z", user_notes_count: 0 },
    ]);
    const enqueueTask = vi.fn(async () => undefined);
    registerProjectProfileRoutes(fastify, {
      store,
      config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [], defaultAgent: "codex" },
      userAuth: { enabled: true, projectAccessLevel: vi.fn(async () => access) } as never,
      gitlab,
      tasks: taskEnqueuePort({ store, enqueue: enqueueTask }),
      now: () => NOW,
    });
    await fastify.ready();
    // The project's first task predates the MRs in range.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-30T00:00:00.000Z"));
    await store.tryCreateTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: PROJECT, pathWithNamespace: "fe/app" },
      mergeRequest: { iid: 12, title: "金额", sourceBranch: "feat", targetBranch: "main" },
      agent: "codex",
      payload: {},
    });
    vi.useRealTimers();
    return { fastify, store, enqueueTask };
  }

  it("estimates, starts once, and audits; the batch is queued at once", async () => {
    const { fastify, store, enqueueTask } = await api();
    const estimate = await fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill/estimate`, payload: {} });
    expect(estimate.statusCode).toBe(200);
    expect(estimate.json()).toMatchObject({ total: 2, reviewed: 1, withNotes: 0, empty: 1, rangeTo: NOW.toISOString(), suggestedBudget: 200_000 });

    const started = await fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill`, payload: { tokenBudget: 300_000 } });
    expect(started.statusCode).toBe(201);
    expect(started.json()).toMatchObject({ role: "maintainer", backfill: { status: "running", total: 2, tokenBudget: 300_000, startedByUsername: "alice" } });
    expect(started.json().backfill.mergeRequests).toBeUndefined();
    expect(enqueueTask).toHaveBeenCalledTimes(1);
    const batchTaskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    expect((await store.getTask(batchTaskId))?.triggerActor).toMatchObject({ gitlabUserId: 42, username: "alice" });
    const again = await fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill`, payload: { tokenBudget: 300_000 } });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: "backfill_exists" });
    const audits = await store.listAuditEvents({ projectId: PROJECT });
    expect(audits.map((event) => event.result)).toContain("backfill_start");

    const paused = await fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill/pause`, payload: {} });
    expect(paused.json()).toMatchObject({ backfill: { status: "paused", pausedReason: "user", pausedByUsername: "alice" } });
  });

  it("shows a batch cancelled from the task list as interrupted on the next read", async () => {
    const { fastify, store } = await api();
    await fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill`, payload: { tokenBudget: 300_000 } });
    const taskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    await store.updateTask(taskId, { status: "CANCELLED" });
    const read = await fastify.inject({ method: "GET", url: `/api/projects/${PROJECT}/profile/backfill` });
    expect(read.json()).toMatchObject({ backfill: { status: "paused", pausedReason: "interrupted" } });
    const resumed = await fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill/resume`, payload: {} });
    expect(resumed.json()).toMatchObject({ backfill: { status: "running" } });
    const resumedTaskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    expect(resumedTaskId).not.toBe(taskId);
    expect((await store.getTask(resumedTaskId))?.triggerActor).toMatchObject({ gitlabUserId: 42, username: "alice" });
  });

  it("queues the due batch of a running backfill that was left waiting on a harvest that got cancelled", async () => {
    const { fastify, store, enqueueTask } = await api();
    const { task: daily } = await store.tryCreateTask({ trigger: "PROFILE_HARVEST", project: { id: PROJECT, pathWithNamespace: "fe/app" }, agent: "codex", payload: {} });
    await fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill`, payload: { tokenBudget: 300_000 } });
    expect(enqueueTask).not.toHaveBeenCalled();
    await store.updateTask(daily.id, { status: "CANCELLED" });
    const read = await fastify.inject({ method: "GET", url: `/api/projects/${PROJECT}/profile/backfill` });
    expect(read.json()).toMatchObject({ backfill: { status: "running", currentTaskId: expect.any(String) } });
    expect(enqueueTask).toHaveBeenCalledTimes(1);
  });

  it("refuses budgets outside the limits and writes for non-Maintainers; Reporters can read", async () => {
    const { fastify } = await api();
    const tooSmall = await fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill`, payload: { tokenBudget: 1000 } });
    expect(tooSmall.statusCode).toBe(400);
    const developer = await api(30);
    expect((await developer.fastify.inject({ method: "POST", url: `/api/projects/${PROJECT}/profile/backfill/estimate`, payload: {} })).statusCode).toBe(403);
    const reporter = await api(20);
    const read = await reporter.fastify.inject({ method: "GET", url: `/api/projects/${PROJECT}/profile/backfill` });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ role: "reporter", defaultBudget: 2_000_000, maxBudget: 20_000_000 });
    expect(read.json().firstTaskAt).toBeTruthy();
  });

  it("keeps the extending maintainer when an active daily harvest defers the first batch", async () => {
    const { fastify, store, enqueueTask } = await api();
    await store.createProfileBackfill({
      projectId: PROJECT, rangeFrom: "2026-08-01T00:00:00.000Z", rangeTo: NOW.toISOString(),
      mergeRequests: [mr(9, "2026-08-05T00:00:00.000Z")], tokenBudget: 300_000,
      startedByUserId: 99, startedByUsername: "bob",
    });
    await store.updateProfileBackfill(PROJECT, { status: "completed", cursorIndex: 1, completedAt: NOW.toISOString() });
    const { task: daily } = await store.tryCreateTask({
      trigger: "PROFILE_HARVEST", project: { id: PROJECT, pathWithNamespace: "fe/app" }, agent: "codex", payload: {},
    });
    const url = `/api/projects/${PROJECT}/profile/backfill`;
    const response = await fastify.inject({ method: "POST", url: url + "/extend", payload: {} });
    expect(response.statusCode).toBe(200);
    expect(enqueueTask).not.toHaveBeenCalled();
    await store.updateTask(daily.id, { status: "COMPLETED" });
    await fastify.inject({ method: "GET", url });
    const taskId = (await store.getProfileBackfill(PROJECT))!.currentTaskId!;
    expect((await store.getTask(taskId))?.triggerActor).toMatchObject({ gitlabUserId: 42, username: "alice" });
  });

  it("estimates and extends a completed backfill earlier via HTTP and audits the extension", async () => {
    const { fastify, store, enqueueTask } = await api();
    await store.createProfileBackfill({
      projectId: PROJECT,
      rangeFrom: "2026-08-01T00:00:00.000Z",
      rangeTo: NOW.toISOString(),
      mergeRequests: [mr(9, "2026-08-05T00:00:00.000Z")],
      tokenBudget: 300_000,
    });
    await store.updateProfileBackfill(PROJECT, { status: "completed", cursorIndex: 1, tokensUsed: 50_000, completedAt: NOW.toISOString() });

    const est = await fastify.inject({
      method: "POST",
      url: `/api/projects/${PROJECT}/profile/backfill/estimate`,
      payload: { extend: true, rangeFrom: "2026-01-01T00:00:00.000Z" },
    });
    expect(est.statusCode).toBe(200);
    expect(est.json()).toMatchObject({ mode: "extend", total: 2, rangeTo: "2026-08-01T00:00:00.000Z" });

    const ext = await fastify.inject({
      method: "POST",
      url: `/api/projects/${PROJECT}/profile/backfill/extend`,
      payload: { rangeFrom: "2026-01-01T00:00:00.000Z", tokenBudget: 400_000 },
    });
    expect(ext.statusCode).toBe(200);
    expect(ext.json()).toMatchObject({
      backfill: {
        status: "running",
        total: 3,
        cursorIndex: 1,
        tokenBudget: 400_000,
        rangeFrom: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(enqueueTask).toHaveBeenCalledTimes(1);
    const audits = await store.listAuditEvents({ projectId: PROJECT });
    expect(audits.map((event) => event.result)).toContain("backfill_extend");
  });
});
