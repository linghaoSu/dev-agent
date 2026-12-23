import { describe, expect, it, vi } from "vitest";

import type { TriggerType } from "../packages/shared/src/index.ts";

import { headChangeCategory, interruptOldHeadTasks, type HeadChangeCategory } from "../apps/server/src/head-change.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import { TRIGGER_TRAITS } from "../apps/server/src/trigger-traits.ts";

/**
 * 2026-11-11: a code change (a new MR head) interrupts the work still bound to
 * the old head. One whitelist says what that is; every trigger is placed here
 * on purpose, so a new trigger fails this test until someone decides.
 */
describe("headChangeCategory", () => {
  it("places every trigger", () => {
    const expected: Record<TriggerType, HeadChangeCategory | undefined> = {
      MR_ASSIGNED_REVIEW: "automaticReview",
      MR_UPDATED_REVIEW: "automaticReview",
      SLASH_REVIEW: "review",
      MR_FIX_PLAN: "fix",
      MR_FIX_PLAN_REVISED: "fix",
      MR_FIX_PLAN_APPROVED_IMPLEMENTATION: "fix",
      MR_REVIEW_FOLLOWUP: "fix",
      MR_AUTO_FIX: "fix",
      SLASH_FIX: "fix",
      SLASH_BATCH: "fix",
      MR_REVIEW_VIEW: "view",
      MR_REVIEW_VIEW_COMPARE: "view",
      MR_REVIEW_VIEW_HOVER: "view",
      // Not interrupted by a head change.
      CI_REBASE: undefined,
      CI_COMMITS: undefined,
      ISSUE_ASSIGNED_PLAN: undefined,
      ISSUE_PLAN_REVISED: undefined,
      ISSUE_PLAN_APPROVED_IMPLEMENTATION: undefined,
      ISSUE_PLANNED_IMPLEMENTATION: undefined,
      SESSION_OPEN: undefined,
      SESSION_CLOSE: undefined,
      SESSION_ASK: undefined,
      SKILL_COMMAND: undefined,
      // No MR: a project-wide harvest has no head to go stale.
      PROFILE_HARVEST: undefined,
      PROFILE_DEPENDENCY_SCAN: undefined,
      PROFILE_CHANGE_NOTICE: undefined,
    };
    expect(Object.keys(expected).sort()).toEqual(Object.keys(TRIGGER_TRAITS).sort());
    for (const trigger of Object.keys(TRIGGER_TRAITS) as TriggerType[]) {
      expect([trigger, headChangeCategory(trigger)]).toEqual([trigger, expected[trigger]]);
    }
  });
});

const PROJECT = { id: 1, pathWithNamespace: "g/p" };
const MERGE_REQUEST = { iid: 2, title: "t", sourceBranch: "s", targetBranch: "main" };

function input(patch: Partial<CreateTaskInput>): CreateTaskInput {
  return { trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: {}, generation: 1, ...patch };
}

describe("interruptOldHeadTasks", () => {
  it("supersedes /review and fix tasks on an older head, stops running ones, and leaves the rest", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 1, mergeRequestIid: 2, generation: 1, containerId: "", workspacePath: "", headSha: "new", status: "OPEN",
    });
    const runningReview = await store.createTask(input({ headSha: "old" }));
    await store.updateTask(runningReview.id, { status: "RUNNING", runOwner: "w", workerPhase: "EXECUTING" });
    await store.addLog(runningReview.id, "stdout", "tokens already spent");
    const queuedFix = await store.createTask(input({ trigger: "MR_AUTO_FIX", headSha: "old" }));
    const sameHead = await store.createTask(input({ trigger: "SLASH_FIX", headSha: "new" }));
    const headless = await store.createTask(input({ trigger: "SLASH_BATCH" }));
    const otherGeneration = await store.createTask(input({ trigger: "MR_FIX_PLAN", headSha: "old", generation: 0 }));
    const pusher = await store.createTask(input({ trigger: "SLASH_FIX", headSha: "old" }));
    await store.updateTask(pusher.id, { status: "RUNNING" });
    const ask = await store.createTask(input({ trigger: "SESSION_ASK", headSha: "old" }));
    const stopRunner = vi.fn(async () => undefined);
    const writeStatusNote = vi.fn(async () => undefined);

    const interrupted = await interruptOldHeadTasks({
      store, projectId: 1, mergeRequestIid: 2, headSha: "new", generation: 1,
      exceptTaskIds: new Set([pusher.id]), stopRunner, writeStatusNote,
    });

    expect(interrupted.sort()).toEqual([runningReview.id, queuedFix.id].sort());
    const review = (await store.getTask(runningReview.id))!;
    expect(review).toMatchObject({ status: "SUPERSEDED", errorMessage: "Superseded by newer merge request head" });
    expect(review.runOwner).toBeUndefined();
    expect(review.workerPhase).toBeUndefined();
    expect((await store.getLogs(runningReview.id)).map((log) => log.message)).toContain("tokens already spent");
    expect((await store.getTask(queuedFix.id))?.status).toBe("SUPERSEDED");
    expect(stopRunner).toHaveBeenCalledTimes(1);
    expect(stopRunner).toHaveBeenCalledWith(runningReview.id, expect.any(String));
    expect(writeStatusNote).toHaveBeenCalledTimes(2);
    for (const task of [sameHead, headless, otherGeneration, ask]) {
      expect((await store.getTask(task.id))?.status).toBe("PENDING");
    }
    expect((await store.getTask(pusher.id))?.status).toBe("RUNNING");
  });

  it("revokes only the superseded review's business token even when stopping fails", async () => {
    const store = new InMemoryStore();
    const old = await store.createTask(input({ headSha: "old" }));
    await store.updateTask(old.id, { status: "RUNNING" });
    const current = await store.createTask(input({ headSha: "new" }));
    const service = createProxyTaskTokenService(store);
    const credentialId = "shared-provider";
    const oldToken = await service.issue({ taskId: old.id, credentialId });
    const currentToken = await service.issue({ taskId: current.id, credentialId });
    const expires = new Date(Date.now() + 60_000).toISOString();
    const session = await store.createSession(old.id, "codex", undefined, expires);
    await store.bindSessionUser(old.id, 7, "alice");
    const sessionToken = await service.issue({
      taskId: old.id, credentialId, session: { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: expires },
    });
    const stopRunner = vi.fn(async () => { throw new Error("no stop receipt"); });
    await expect(interruptOldHeadTasks({
      store, projectId: 1, mergeRequestIid: 2, headSha: "new", stopRunner, writeStatusNote: async () => undefined,
    })).resolves.toEqual([old.id]);
    expect(stopRunner).toHaveBeenCalledOnce();
    await expect(service.resolve(oldToken.token)).resolves.toBeUndefined();
    await expect(service.resolve(currentToken.token)).resolves.toMatchObject({ taskId: current.id });
    await expect(service.resolve(sessionToken.token)).resolves.toMatchObject({ taskId: old.id, sessionId: session.id });
  });

  it("leaves a write task running when the own-push check says the new head is its own, or cannot tell", async () => {
    const store = new InMemoryStore();
    const own = await store.createTask(input({ trigger: "SLASH_FIX", headSha: "old" }));
    await store.updateTask(own.id, { status: "RUNNING" });
    const unknown = await store.createTask(input({ trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", headSha: "old" }));
    await store.updateTask(unknown.id, { status: "RUNNING" });
    const foreign = await store.createTask(input({ trigger: "SLASH_BATCH", headSha: "old" }));
    await store.updateTask(foreign.id, { status: "RUNNING" });

    const interrupted = await interruptOldHeadTasks({
      store, projectId: 1, mergeRequestIid: 2, headSha: "new",
      isOwnPush: async (task) => {
        if (task.id === own.id) return true;
        if (task.id === unknown.id) throw new Error("workspace unreadable");
        return false;
      },
      stopRunner: async () => undefined,
      writeStatusNote: async () => undefined,
    });

    expect(interrupted).toEqual([foreign.id]);
    expect((await store.getTask(own.id))?.status).toBe("RUNNING");
    expect((await store.getTask(unknown.id))?.status).toBe("RUNNING");
  });

  it("does not touch the lifecycle slot's own tasks: the reservation settles those", async () => {
    const store = new InMemoryStore();
    const active = await store.createTask(input({ headSha: "old" }));
    await store.updateTask(active.id, { status: "RUNNING" });
    await store.upsertMergeRequestLifecycle({
      projectId: 1, mergeRequestIid: 2, generation: 1, containerId: "", workspacePath: "", headSha: "new",
      activeTaskId: active.id, activeHeadSha: "old", status: "OPEN",
    });

    const interrupted = await interruptOldHeadTasks({
      store, projectId: 1, mergeRequestIid: 2, headSha: "new",
      stopRunner: async () => undefined, writeStatusNote: async () => undefined,
    });

    expect(interrupted).toEqual([]);
    expect((await store.getTask(active.id))?.status).toBe("RUNNING");
  });
});
