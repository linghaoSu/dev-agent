import { describe, expect, it, vi } from "vitest";

import { defaultReviewViewHoverConfig, loadConfig } from "../apps/server/src/config.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { runProfileHarvestRound } from "../apps/server/src/modules/project-profile/harvest-scheduler.ts";
import { nextProfileHarvestRunAt } from "../apps/server/src/modules/project-profile/harvest-time.ts";
import { reviewViewLifecycleHooks } from "../apps/server/src/modules/review-view/lifecycle-hooks.ts";
import { reviewViewRunnerRefusal } from "../apps/server/src/modules/review-view/task.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

// consolidation-plan-2026-11 阶段二 2.0 E3：调度器与自动触发点按支持表跳过，不再制造被拒或失败。

const REASON = "运行环境暂不支持这种任务。";
const PROJECT = 2048;
const NOW = new Date("2026-11-17T03:00:00.000Z");
const refusing = async () => ({ status: "rejected" as const, reason: REASON });

describe("the harvest scheduler skips a project the runner environment refuses (phase 2 2.0 E3)", () => {
  async function dueProject() {
    const store = new InMemoryStore();
    await store.updateProfileHarvestState(PROJECT, {
      enabled: true,
      cursorAt: "2026-11-15T00:00:00.000Z",
      cursorIid: 10,
      nextRunAt: new Date(NOW.getTime() - 60_000).toISOString(),
    });
    const gitlab = {
      listEndedMergeRequests: vi.fn(async (_projectId: number | string, options: { state: "merged" | "closed" }) => ({
        items: options.state === "merged" ? [{ iid: 11, merged_at: "2026-11-16T09:00:00.000Z", updated_at: "2026-11-16T09:00:00.000Z" }] : [],
        truncated: false,
      })),
      getProject: vi.fn(async () => ({ id: PROJECT, path_with_namespace: "fe/app" })),
    };
    return { store, gitlab };
  }

  it("records a skip, not a failure: no task, nextRunAt moves to the next day's slot, one log line", async () => {
    const { store, gitlab } = await dueProject();
    const log = vi.fn();
    const result = await runProfileHarvestRound({
      store, gitlab, tasks: taskEnqueuePort({ store, runnerSupport: refusing }), config: { defaultAgent: "codex" }, now: () => NOW, log,
    });

    expect(result).toMatchObject({ enqueued: [], skipped: [PROJECT], failed: [] });
    expect(await store.listTasks()).toEqual([]);
    // Not the error retry an hour later: the next regular slot looks again.
    expect((await store.getProfileHarvestState(PROJECT)).nextRunAt).toBe(nextProfileHarvestRunAt(PROJECT, NOW));
    expect(log.mock.calls).toEqual([[`Profile harvest for project ${PROJECT} skipped: ${REASON}`]]);
  });

  it("enqueues a due project on Docker", async () => {
    const { store, gitlab } = await dueProject();
    const tasks = taskEnqueuePort({ store, enqueue: async () => undefined });
    expect(await runProfileHarvestRound({ store, gitlab, tasks, config: { defaultAgent: "codex" }, now: () => NOW }))
      .toMatchObject({ enqueued: [PROJECT], skipped: [], failed: [] });
  });
});

describe("the review view entry skips the row when its task would be refused (phase 2 2.0 E3)", () => {
  async function reviewed(viewsOn: boolean) {
    const store = new InMemoryStore();
    if (viewsOn) await store.updateProjectSettings(7, { reviewViewMode: "on", reviewViewTiming: "immediate" });
    const review = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 7, pathWithNamespace: "group/app" },
      mergeRequest: { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main" },
      agent: "codex",
      payload: {},
      headSha: "a".repeat(40),
      generation: 1,
    });
    const hooks = reviewViewLifecycleHooks({ store, config: loadConfig({}), mergeRequestClient: () => undefined });
    const ports = { tasks: taskEnqueuePort({ store, runnerSupport: refusing }) } as unknown as ModulePorts;
    const contribution = await hooks.beforeWriteback!({ task: review, mergeRequest: { projectId: 7, iid: 3, headSha: review.headSha! }, extraction: { parsedBlocks: 1, parseFailed: false, comments: [] } }, ports);
    const logs = (await store.getLogs(review.id)).map((entry) => entry.message);
    const views = await store.listReviewViews({ projectId: 7, mergeRequestIid: 3, generation: "all" });
    return { contribution, logs, views };
  }

  it("creates no view row and no link, and says why on the review's log", async () => {
    const { contribution, logs, views } = await reviewed(true);
    expect(contribution).toBeUndefined();
    expect(views).toEqual([]);
    expect(logs).toContain(`Review view not generated: ${REASON}`);
  });

  it("keeps the project's own reason when it gets no review views anyway", async () => {
    const { logs } = await reviewed(false);
    expect(logs.some((message) => message.startsWith("Review view not generated: review view off"))).toBe(true);
    expect(logs).not.toContain(`Review view not generated: ${REASON}`);
  });

  it("queues no hover pre-warm for a review whose view task would be refused, and still does without a refusal", async () => {
    for (const refuse of [true, false]) {
      const store = new InMemoryStore();
      await store.updateProjectSettings(7, { reviewViewMode: "on", reviewViewTiming: "immediate" });
      const review = await store.createTask({
        trigger: "MR_ASSIGNED_REVIEW",
        project: { id: 7, pathWithNamespace: "group/app" },
        mergeRequest: { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main" },
        agent: "codex",
        payload: {},
        headSha: "a".repeat(40),
        generation: 1,
      });
      const config = loadConfig({});
      config.reviewViewHover = { ...defaultReviewViewHoverConfig("/tmp/hover"), enabled: true };
      const getMergeRequest = vi.fn(async () => ({ diff_refs: { base_sha: "b".repeat(40), start_sha: "s".repeat(40), head_sha: "a".repeat(40) } }));
      const hooks = reviewViewLifecycleHooks({ store, config, mergeRequestClient: () => ({ getMergeRequest }) as never });
      const tasks = taskEnqueuePort({ store, enqueue: async () => undefined, ...(refuse ? { runnerSupport: refusing } : {}) });
      await hooks.onReviewStarted!({ task: review, mergeRequest: { projectId: 7, iid: 3, headSha: review.headSha! } }, { tasks } as unknown as ModulePorts);

      const prewarms = (await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW_HOVER");
      expect(prewarms).toHaveLength(refuse ? 0 : 1);
      expect(getMergeRequest).toHaveBeenCalledTimes(refuse ? 0 : 1);
    }
  });

  it("admits review view tasks on Docker", async () => {
    const review = await new InMemoryStore().createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 7, pathWithNamespace: "group/app" },
      mergeRequest: { iid: 3, title: "Retry", sourceBranch: "fix", targetBranch: "main" },
      agent: "codex",
      payload: {},
      headSha: "a".repeat(40),
      generation: 1,
    });
    expect(await reviewViewRunnerRefusal(taskEnqueuePort({ store: new InMemoryStore() }), review)).toBeUndefined();
  });
});
