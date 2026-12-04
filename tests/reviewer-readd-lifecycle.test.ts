// D-17 (docs/design/debt-list.md): removing the bot from an MR's reviewers
// and adding it back left the lifecycle CLOSED for good. GitLab does not touch
// the MR's `updated_at` for a reviewer change, so both deliveries carry the
// same timestamp, and the re-add could never order after the close. Reviewer
// changes are now judged by GitLab's live MR (liveBotReviewAssignment); their
// lifecycle times stay on GitLab's clock (closeTimeForConfirmedRemoval,
// reopenTimeForConfirmedReAdd), so later deliveries compare as before.
//
// tests/closed-lifecycle-task-creation.test.ts pins the same story in
// assignee mode, plus the fallback without a GitLab client.

import { afterEach, describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { LIVE_REVIEW_ASSIGNMENT_TIMEOUT_MS, closeTimeForConfirmedRemoval, liveBotReviewAssignment, reopenTimeForConfirmedReAdd } from "../apps/server/src/http/merge-request-review.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { botReviewAssignmentTransition } from "../packages/gitlab/src/index.ts";
import type { GitLabWebhookPayload } from "../packages/shared/src/index.ts";

const PROJECT_ID = 123;
const MR_IID = 45;
const HEAD = "sha-head";
const BOT = "labmate";
/** The removal and the re-add carry this `updated_at`, as GitLab does for reviewer changes. */
const UPDATED_AT = new Date(Date.UTC(2026, 0, 1, 0, 0, 10)).toISOString();
/** The first assignment's `updated_at`: the MR row was written again (a push, an edit) before the removal. */
const EARLIER = new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString();
const MS_BEFORE_UPDATED_AT = new Date(Date.parse(UPDATED_AT) - 1).toISOString();
/** A delivery after the MR row was written again since the removal. */
const LATER = new Date(Date.UTC(2026, 0, 1, 0, 0, 20)).toISOString();

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: BOT,
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mergeRequestReviewTrigger: "reviewer",
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  } as AppConfig;
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): DockerAgentRunner {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    stopPersistentContainer: vi.fn(async () => undefined),
    executePromptInContainer: vi.fn(async () => 0),
    executePrompt: vi.fn(async () => 0),
  } as unknown as DockerAgentRunner;
}

/** A reviewer-change delivery; omit `previous` for a change block without a previous side. */
function reviewerChange(current: string[], previous?: string[], updatedAt = UPDATED_AT, actor = "alice"): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: actor },
    project: {
      id: PROJECT_ID,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      iid: MR_IID,
      title: "Add feature",
      state: "opened",
      action: "update",
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: HEAD },
      updated_at: updatedAt,
    },
    changes: {
      reviewers: {
        current: current.map((username) => ({ username })),
        ...(previous ? { previous: previous.map((username) => ({ username })) } : {}),
      },
    },
  } as GitLabWebhookPayload;
}

/** GitLab's live MR as the stub serves it; mutate between deliveries. */
interface LiveMr {
  state: string;
  reviewers: string[];
  fails?: boolean;
  /** The MR's head; HEAD unless a push moved it. */
  sha?: string;
  /** The MR's author; a human unless set. */
  author?: string;
}

async function createHarness(live: LiveMr) {
  const store = new InMemoryStore();
  const getMergeRequest = vi.fn(async () => {
    if (live.fails) throw new Error("GitLab unavailable");
    return { state: live.state, sha: live.sha ?? HEAD, author: { username: live.author ?? "alice" }, reviewers: live.reviewers.map((username) => ({ username })) };
  });
  const app = await createEnforceServerApp({
    config: createConfig(),
    store,
    queue: createQueue(),
    runner: createRunner(),
    gitlabClient: {
      getMergeRequest,
      getProjectMemberAccessLevel: vi.fn(async () => 30),
    } as unknown as NonNullable<Parameters<typeof createEnforceServerApp>[0]["gitlabClient"]>,
  });
  const post = async (payload: GitLabWebhookPayload) => {
    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
    expect(response.statusCode).toBe(200);
    return response.json<Record<string, unknown>>();
  };
  const lifecycle = () => store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
  const taskIds = async () => new Set((await store.listTasks()).map((task) => task.id));
  const newTasks = async (before: Set<string>) => (await store.listTasks()).filter((task) => !before.has(task.id));
  /** Finishes the review task as the worker would, so its head counts as reviewed. */
  const complete = async (taskId: string) => {
    await store.updateTask(taskId, { status: "RUNNING", startedAt: new Date().toISOString() });
    await store.finalizeMergeRequestReviewTask({ taskId, status: "COMPLETED", completedAt: new Date().toISOString() });
  };
  return { store, post, lifecycle, taskIds, newTasks, complete, close: () => app.close() };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

/** Bot added and its review completed, then the bot removed: the lifecycle is CLOSED. */
async function reviewedThenRemoved(harness: Harness, live: LiveMr): Promise<void> {
  live.reviewers = [BOT];
  const assigned = await harness.post(reviewerChange([BOT], [], EARLIER));
  expect(assigned.status).toBe("queued");
  await harness.complete(assigned.taskId as string);
  live.reviewers = [];
  expect(await harness.post(reviewerChange([], [BOT]))).toMatchObject({ status: "lifecycle_closed" });
  // Just before the removal's updated_at, on GitLab's clock.
  expect(await harness.lifecycle()).toMatchObject({ status: "CLOSED", closedAt: MS_BEFORE_UPDATED_AT });
}

/** A push of `sha` by a user: GitLab stamps it with `updatedAt` and lists the current reviewers at the top level. */
function push(sha: string, updatedAt: string): GitLabWebhookPayload {
  const payload = reviewerChange([BOT], [], updatedAt);
  const shaped = payload as unknown as Record<string, unknown>;
  delete shaped.changes;
  shaped.reviewers = [{ username: BOT }];
  shaped.object_attributes = { ...(shaped.object_attributes as Record<string, unknown>), oldrev: HEAD, last_commit: { id: sha } };
  return payload;
}

describe("re-adding the bot as reviewer after removing it (D-17)", () => {
  it("reopens the lifecycle and reviews the same head again, though the re-add carries the removal's updated_at", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      const before = await harness.taskIds();

      live.reviewers = [BOT];
      expect(await harness.post(reviewerChange([BOT], []))).toMatchObject({ status: "queued" });

      // Reopened at the re-add's own updated_at: GitLab's clock, not this server's.
      expect(await harness.lifecycle()).toMatchObject({ status: "OPEN", generation: 2, generationStartedAt: UPDATED_AT });
      const fresh = await harness.newTasks(before);
      expect(fresh.map((task) => [task.trigger, task.headSha, task.generation])).toEqual([["MR_ASSIGNED_REVIEW", HEAD, 2]]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("after the reopen still accepts a push whose updated_at equals the removal's", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      live.reviewers = [BOT];
      const readded = await harness.post(reviewerChange([BOT], []));
      expect(readded.status).toBe("queued");
      await harness.complete(readded.taskId as string);
      const before = await harness.taskIds();

      live.sha = "sha-pushed";
      const pushed = await harness.post(push("sha-pushed", UPDATED_AT));

      expect(pushed).toMatchObject({ status: "queued" });
      const fresh = await harness.newTasks(before);
      expect(fresh.map((task) => [task.trigger, task.headSha, task.generation])).toEqual([["MR_UPDATED_REVIEW", "sha-pushed", 2]]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  // The close sits one millisecond before UPDATED_AT, so each re-add below
  // carries a payload time past it: only the missing live confirmation keeps
  // the lifecycle closed (`heldClosed` in queueAssignedMergeRequestReview).
  it.each([
    ["GitLab shows the bot is not a reviewer (a stale re-add)", { state: "opened", reviewers: [] }],
    ["GitLab shows the MR closed", { state: "closed", reviewers: [BOT] }],
    ["GitLab cannot be read", { state: "opened", reviewers: [BOT], fails: true }],
  ] satisfies Array<[string, LiveMr]>)("stays CLOSED when %s", async (_name, liveAtReAdd) => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      const before = await harness.taskIds();

      Object.assign(live, liveAtReAdd);
      expect(await harness.post(reviewerChange([BOT], []))).toMatchObject({ status: "ignored", reason: "merge_request_lifecycle_closed" });

      expect(await harness.lifecycle()).toMatchObject({ status: "CLOSED", generation: 1 });
      expect(await harness.newTasks(before)).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("does not reopen on a change block without a previous side (a redelivered assignment, not a re-add)", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      const before = await harness.taskIds();

      live.reviewers = [BOT];
      expect(await harness.post(reviewerChange([BOT]))).toMatchObject({ status: "ignored", reason: "merge_request_lifecycle_closed" });

      expect((await harness.lifecycle())?.status).toBe("CLOSED");
      expect(await harness.newTasks(before)).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("closes again on a second removal, though it still carries the old updated_at", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      live.reviewers = [BOT];
      expect(await harness.post(reviewerChange([BOT], []))).toMatchObject({ status: "queued" });
      expect((await harness.lifecycle())?.status).toBe("OPEN");

      live.reviewers = [];
      expect(await harness.post(reviewerChange([], [BOT]))).toMatchObject({ status: "lifecycle_closed" });
      expect(await harness.lifecycle()).toMatchObject({ status: "CLOSED", generation: 2 });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("when the re-add is handled before the removal: no second review, the removal is ignored as stale, the lifecycle stays open", async () => {
    // Indistinguishable here from a first assignment or a redelivered one, so
    // the reviewed head is not rerun (see the two cases below). The lifecycle
    // stays OPEN, so `/review` still works; nothing is silently ignored.
    const live: LiveMr = { state: "opened", reviewers: [BOT] };
    const harness = await createHarness(live);
    try {
      const assigned = await harness.post(reviewerChange([BOT], []));
      expect(assigned.status).toBe("queued");
      await harness.complete(assigned.taskId as string);
      const before = await harness.taskIds();

      // GitLab already shows the bot back; the removal has not been handled yet.
      expect(await harness.post(reviewerChange([BOT], []))).toMatchObject({ status: "ignored", reason: "head_sha_already_reviewed" });

      expect(await harness.post(reviewerChange([], [BOT]))).toMatchObject({ status: "ignored", reason: "stale_lifecycle_event" });
      expect(await harness.lifecycle()).toMatchObject({ status: "OPEN", generation: 1 });
      expect(await harness.newTasks(before)).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it.each(["still pending", "completed"])(
    "does not review the head again on a redelivered re-add (first review %s)",
    async (firstReview) => {
      const live: LiveMr = { state: "opened", reviewers: [BOT] };
      const harness = await createHarness(live);
      try {
        const assigned = await harness.post(reviewerChange([BOT], []));
        expect(assigned.status).toBe("queued");
        if (firstReview === "completed") await harness.complete(assigned.taskId as string);
        const before = await harness.taskIds();

        await harness.post(reviewerChange([BOT], []));

        expect(await harness.newTasks(before)).toEqual([]);
        expect(await harness.lifecycle()).toMatchObject({ status: "OPEN", generation: 1 });
      } finally {
        await harness.close();
      }
    },
    30_000,
  );

  it.each(["still pending", "completed"])(
    "does not review the head again on the reviewer webhook that follows the bot adding itself (first review %s)",
    async (firstReview) => {
      // AUTO_ASSIGN_BOT_REVIEWER: the server adds the bot as reviewer and
      // queues the review from the `open` event (resolveAutoAssignedBotReviewerTask);
      // GitLab then delivers that reviewer change with the bot as actor. On a
      // bot-authored MR it reaches queueAssignedMergeRequestReview through
      // shouldConsiderBotSelfReviewTask, on a lifecycle already OPEN.
      const live: LiveMr = { state: "opened", reviewers: [BOT], author: BOT };
      const harness = await createHarness(live);
      try {
        const assigned = await harness.post(reviewerChange([BOT], [], EARLIER));
        expect(assigned.status).toBe("queued");
        if (firstReview === "completed") await harness.complete(assigned.taskId as string);
        const before = await harness.taskIds();

        await harness.post(reviewerChange([BOT], [], EARLIER, BOT));

        expect(await harness.newTasks(before)).toEqual([]);
        expect(await harness.lifecycle()).toMatchObject({ status: "OPEN", generation: 1 });
      } finally {
        await harness.close();
      }
    },
    30_000,
  );

  it("closes on a removal at the payload time when GitLab cannot be read, as before", async () => {
    const live: LiveMr = { state: "opened", reviewers: [BOT] };
    const harness = await createHarness(live);
    try {
      expect(await harness.post(reviewerChange([BOT], []))).toMatchObject({ status: "queued" });
      live.fails = true;
      expect(await harness.post(reviewerChange([], [BOT]))).toMatchObject({ status: "lifecycle_closed" });
      expect(await harness.lifecycle()).toMatchObject({ status: "CLOSED", closedAt: UPDATED_AT });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("keeps a CLOSED lifecycle closed when GitLab says the bot is gone, though the re-add's updated_at is newer", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      expect(await harness.post(reviewerChange([BOT], [], LATER))).toMatchObject({ status: "ignored", reason: "merge_request_lifecycle_closed" });
      expect(await harness.lifecycle()).toMatchObject({ status: "CLOSED", generation: 1, closedAt: MS_BEFORE_UPDATED_AT });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("without GitLab, reopens a CLOSED lifecycle on a re-add whose updated_at is past the close, as before", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      live.fails = true;
      expect(await harness.post(reviewerChange([BOT], [], LATER))).toMatchObject({ status: "queued" });
      expect(await harness.lifecycle()).toMatchObject({ status: "OPEN", generation: 2, generationStartedAt: LATER });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("leaves a CLOSED lifecycle as it was on a redelivered confirmed removal", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      expect(await harness.post(reviewerChange([], [BOT]))).toMatchObject({ status: "lifecycle_closed" });
      expect(await harness.lifecycle()).toMatchObject({ status: "CLOSED", generation: 1, closedAt: MS_BEFORE_UPDATED_AT });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("ignores a removal handled after the bot is back, leaving the CLOSED lifecycle for the re-add to reopen", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      live.reviewers = [BOT];
      expect(await harness.post(reviewerChange([], [BOT]))).toMatchObject({ status: "ignored", reason: "stale_lifecycle_event" });
      expect(await harness.lifecycle()).toMatchObject({ status: "CLOSED", generation: 1, closedAt: MS_BEFORE_UPDATED_AT });
      expect(await harness.post(reviewerChange([BOT], []))).toMatchObject({ status: "queued" });
      expect(await harness.lifecycle()).toMatchObject({ status: "OPEN", generation: 2 });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("without GitLab, a removal redelivered to a CLOSED lifecycle moves the close to its payload time, as before", async () => {
    const live: LiveMr = { state: "opened", reviewers: [] };
    const harness = await createHarness(live);
    try {
      await reviewedThenRemoved(harness, live);
      live.fails = true;
      expect(await harness.post(reviewerChange([], [BOT]))).toMatchObject({ status: "lifecycle_closed" });
      expect(await harness.lifecycle()).toMatchObject({ status: "CLOSED", generation: 1, closedAt: UPDATED_AT });
    } finally {
      await harness.close();
    }
  }, 30_000);
});

describe("liveBotReviewAssignment", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const config = { botUsername: BOT, mergeRequestReviewTrigger: "reviewer" as const };

  it("reads the reviewers, or the assignees in assignee mode", async () => {
    const gitlabClient = { getMergeRequest: vi.fn(async () => ({ state: "opened", reviewers: [{ username: BOT }], assignees: [] })) };
    const base = { gitlabClient: gitlabClient as never, projectId: 1, mergeRequestIid: 2 };
    expect(await liveBotReviewAssignment({ ...base, config })).toEqual({ open: true, botAssigned: true, state: "opened" });
    expect(await liveBotReviewAssignment({ ...base, config: { ...config, mergeRequestReviewTrigger: "assignee" } })).toEqual({ open: true, botAssigned: false, state: "opened" });
  });

  it("uses details already fetched instead of asking GitLab again", async () => {
    const gitlabClient = { getMergeRequest: vi.fn() };
    const result = await liveBotReviewAssignment({
      gitlabClient: gitlabClient as never,
      config,
      projectId: 1,
      mergeRequestIid: 2,
      details: { state: "merged", reviewers: [{ username: BOT }] } as never,
    });
    expect(result).toEqual({ open: false, botAssigned: true, state: "merged" });
    expect(gitlabClient.getMergeRequest).not.toHaveBeenCalled();
  });

  it("gives up after the timeout and logs the fallback", async () => {
    vi.useFakeTimers();
    const log = { warn: vi.fn() };
    const pending = liveBotReviewAssignment({
      gitlabClient: { getMergeRequest: vi.fn(() => new Promise(() => undefined)) } as never,
      config,
      projectId: 1,
      mergeRequestIid: 2,
      log,
    });
    await vi.advanceTimersByTimeAsync(LIVE_REVIEW_ASSIGNMENT_TIMEOUT_MS);
    expect(await pending).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith({ projectId: 1, mergeRequestIid: 2 }, expect.stringContaining("timed out, falling back to the payload"));
  });

  it("logs the fallback when the lookup fails or there is no client", async () => {
    const log = { warn: vi.fn() };
    const failing = { getMergeRequest: vi.fn(async () => { throw new Error("boom"); }) };
    expect(await liveBotReviewAssignment({ gitlabClient: failing as never, config, projectId: 1, mergeRequestIid: 2, log })).toBeUndefined();
    expect(log.warn).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 1, mergeRequestIid: 2 }), expect.stringContaining("failed, falling back to the payload"));
    expect(await liveBotReviewAssignment({ gitlabClient: undefined, config, projectId: 1, mergeRequestIid: 2, log })).toBeUndefined();
    expect(log.warn).toHaveBeenLastCalledWith({ projectId: 1, mergeRequestIid: 2 }, expect.stringContaining("no GitLab client"));
  });
});

describe("lifecycle times for a confirmed reviewer change", () => {
  const at = (seconds: number, ms = 0) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds, ms)).toISOString();

  it("closes one millisecond before the removal's updated_at, never before the generation started", () => {
    expect(closeTimeForConfirmedRemoval(at(10), at(0))).toBe(at(9, 999));
    // No row write between the assignment and the removal: both carry the same updated_at.
    expect(closeTimeForConfirmedRemoval(at(10), at(10))).toBe(at(10));
    expect(closeTimeForConfirmedRemoval(at(10), undefined)).toBe(at(9, 999));
    expect(closeTimeForConfirmedRemoval(undefined, at(0))).toBe(at(0));
    expect(closeTimeForConfirmedRemoval(undefined, undefined)).toBeUndefined();
  });

  it("reopens at the re-add's updated_at, or one millisecond after the close when that is not earlier", () => {
    expect(reopenTimeForConfirmedReAdd(at(10), at(9, 999))).toBe(at(10));
    expect(reopenTimeForConfirmedReAdd(at(10), at(10))).toBe(at(10, 1));
    expect(reopenTimeForConfirmedReAdd(undefined, at(10))).toBe(at(10, 1));
    expect(reopenTimeForConfirmedReAdd("not a time", at(10))).toBe(at(10, 1));
  });
});

describe("botReviewAssignmentTransition", () => {
  const config = { botUsername: BOT, mergeRequestReviewTrigger: "reviewer" as const };

  it("tells a re-add from a removal, and neither from other changes", () => {
    expect(botReviewAssignmentTransition(reviewerChange([BOT], []), config)).toBe("added");
    expect(botReviewAssignmentTransition(reviewerChange([BOT, "bob"], ["bob"]), config)).toBe("added");
    expect(botReviewAssignmentTransition(reviewerChange([], [BOT]), config)).toBe("removed");
    expect(botReviewAssignmentTransition(reviewerChange([BOT], [BOT]), config)).toBeUndefined();
    expect(botReviewAssignmentTransition(reviewerChange(["bob"], []), config)).toBeUndefined();
  });

  it("needs a previous side, in either change-block form", () => {
    expect(botReviewAssignmentTransition(reviewerChange([BOT]), config)).toBeUndefined();
    const tuple = reviewerChange([]);
    tuple.changes = { reviewers: [[], [{ username: BOT }]] } as never;
    expect(botReviewAssignmentTransition(tuple, config)).toBe("added");
  });

  it("reads the assignees in assignee mode, and only merge_request events", () => {
    const assigneeChange = { ...reviewerChange([]), changes: { assignees: { current: [{ username: BOT }], previous: [] } } } as GitLabWebhookPayload;
    expect(botReviewAssignmentTransition(assigneeChange, { ...config, mergeRequestReviewTrigger: "assignee" })).toBe("added");
    expect(botReviewAssignmentTransition(assigneeChange, config)).toBeUndefined();
    expect(botReviewAssignmentTransition({ ...reviewerChange([BOT], []), object_kind: "note" } as GitLabWebhookPayload, config)).toBeUndefined();
  });
});
