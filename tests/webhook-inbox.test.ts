import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore, type CreateTaskInput, type ReserveMergeRequestReviewTaskResult } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import {
  WebhookInboxReplayer,
  webhookInboxSubject,
  webhookReplayDelayMs,
  type WebhookInboxConfig,
  type WebhookInboxLogger,
} from "../apps/server/src/webhook-inbox.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabWebhookPayload } from "../packages/shared/src/index.ts";

// 2026-11-06 14:30:19: four merge requests of project 1001 (!163–!166) were
// pushed at once. !166's reservation aborted with P2034 after the store's
// retries, the route answered 500, and GitLab — which never redelivers a
// failed webhook — dropped the review without a trace on the MR or in the
// console. A conflict that outlasts the retry policy now parks the event and
// answers 202; the server replays it.
describe("webhook inbox: deliveries that keep conflicting are parked, not lost", () => {
  const conflicts = [
    ["P2034", () => Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), { code: "P2034" })],
    ["40001 (P2010)", () => Object.assign(new Error("could not serialize access"), { code: "P2010", meta: { code: "40001" } })],
    ["40P01", () => Object.assign(new Error("deadlock detected"), { code: "40P01" })],
  ] as const;

  it.each(conflicts)("answers 202 and parks the event when %s outlasts the retries, posting nothing", async (_label, makeError) => {
    const harness = await createHarness({ conflictError: makeError, conflicts: Number.POSITIVE_INFINITY });
    try {
      const response = await harness.postUpdate(166, "sha-166");

      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ status: "accepted", reason: "deferred_transaction_conflict" });
      expect(await harness.store.listTasks()).toEqual([]);
      expect(harness.queue.enqueue).not.toHaveBeenCalled();
      expect(harness.notes).not.toHaveBeenCalled();
      const [entry] = await harness.store.listWebhookInboxEntries();
      expect(entry).toMatchObject({
        status: "PENDING",
        eventKind: "merge_request",
        projectId: 1001,
        mergeRequestIid: 166,
        attempts: 0,
      });
      expect(entry?.lastError).toContain(makeError().message);
    } finally {
      await harness.app.close();
    }
  });

  it("keeps answering 500 for an error that is not a transaction conflict", async () => {
    const harness = await createHarness({
      conflictError: () => new Error("GitLab API is down"),
      conflicts: Number.POSITIVE_INFINITY,
    });
    try {
      const response = await harness.postUpdate(166, "sha-166");

      expect(response.statusCode).toBe(500);
      expect(await harness.store.listWebhookInboxEntries()).toEqual([]);
    } finally {
      await harness.app.close();
    }
  });

  it("replays the parked event into exactly one task, then never again", async () => {
    const harness = await createHarness({ conflicts: 1 });
    try {
      expect((await harness.postUpdate(166, "sha-166")).statusCode).toBe(202);
      await waitForDue();

      await harness.app.webhookInbox.tick();

      const tasks = await harness.store.listTasks();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ headSha: "sha-166", mergeRequest: { iid: 166 } });
      expect(harness.queue.enqueue).toHaveBeenCalledTimes(1);
      const [entry] = await harness.store.listWebhookInboxEntries();
      expect(entry).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
      const replayAudit = (await harness.store.listAuditEvents({ taskId: tasks[0]!.id }))
        .find((event) => event.action === "webhook_replay");
      expect(replayAudit).toMatchObject({ result: "succeeded", projectId: 1001, mergeRequestIid: 166 });

      // A second poll finds nothing due, and a manual "Resend request" of the
      // same delivery dedupes onto the replayed task.
      await harness.app.webhookInbox.tick();
      const resent = await harness.postUpdate(166, "sha-166");
      expect(resent.statusCode).toBe(200);
      expect(await harness.store.listTasks()).toHaveLength(1);
      // The still-PENDING task is re-offered under its own id, which the queue dedupes.
      expect(new Set(vi.mocked(harness.queue.enqueue).mock.calls.map(([taskId]) => taskId))).toEqual(new Set([tasks[0]!.id]));
    } finally {
      await harness.app.close();
    }
  });

  // Review of the first round: push B parked, push C processed normally, then
  // B replayed with its old payload head — that superseded C and put B back
  // in line, so the newest commit was never reviewed.
  it("drops a parked push whose head a newer push already replaced", async () => {
    const harness = await createHarness({ conflicts: 1, conflictOnlyForHead: "sha-b" });
    try {
      expect((await harness.postUpdate(166, "sha-a")).json()).toMatchObject({ status: "queued" });
      expect((await harness.postUpdate(166, "sha-b")).statusCode).toBe(202);
      // sha-c supersedes the still-queued sha-a review (head change, 2026-11-11).
      expect((await harness.postUpdate(166, "sha-c")).json()).toMatchObject({ status: "queued" });
      harness.currentHeads.set(166, "sha-c");
      await waitForDue();

      await harness.app.webhookInbox.tick();

      const lifecycle = await harness.store.getMergeRequestLifecycle(1001, 166);
      expect(lifecycle?.activeHeadSha).toBe("sha-c");
      const tasks = await harness.store.listTasks();
      expect(tasks.map((task) => [task.headSha, task.status]).sort()).toEqual([["sha-a", "SUPERSEDED"], ["sha-c", "PENDING"]]);
      expect((await harness.store.listWebhookInboxEntries())[0]).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
    } finally {
      await harness.app.close();
    }
  });

  it("still replays a parked push whose head is the MR's current head", async () => {
    const harness = await createHarness({ conflicts: 1, conflictOnlyForHead: "sha-b" });
    try {
      await harness.postUpdate(166, "sha-a");
      expect((await harness.postUpdate(166, "sha-b")).statusCode).toBe(202);
      harness.currentHeads.set(166, "sha-b");
      await waitForDue();

      await harness.app.webhookInbox.tick();

      expect((await harness.store.getMergeRequestLifecycle(1001, 166))?.activeHeadSha).toBe("sha-b");
    } finally {
      await harness.app.close();
    }
  });

  it("queues all four of a burst when one of them had to be parked", async () => {
    const harness = await createHarness({ conflicts: 1, conflictOnlyFor: 166 });
    try {
      const responses = await Promise.all([163, 164, 165, 166].map((iid) => harness.postUpdate(iid, `sha-${iid}`)));
      expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 202]);
      expect(responses.some((response) => response.statusCode >= 500)).toBe(false);
      await waitForDue();

      await harness.app.webhookInbox.tick();

      const tasks = await harness.store.listTasks();
      expect(tasks.map((task) => task.mergeRequest?.iid).sort()).toEqual([163, 164, 165, 166]);
    } finally {
      await harness.app.close();
    }
  });
});

describe("WebhookInboxReplayer", () => {
  const config: WebhookInboxConfig = { maxAttempts: 3, pollIntervalMs: 1_000, baseDelayMs: 1_000, maxDelayMs: 8_000 };

  it("reschedules a failed replay with backoff and gives up with an error log after the last attempt", async () => {
    const store = new InMemoryStore();
    let now = new Date("2026-11-06T06:30:20.000Z");
    const logger = createLogger();
    const dispatch = vi.fn(async () => {
      throw Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), { code: "P2034" });
    });
    const replayer = new WebhookInboxReplayer({ store, dispatch, config, logger, now: () => now, random: () => 0 });
    const entry = await store.enqueueWebhookInboxEntry({
      eventKind: "merge_request",
      projectId: 1001,
      mergeRequestIid: 166,
      payload: { object_kind: "merge_request" },
      lastError: "P2034",
      nextAttemptAt: now.toISOString(),
    });

    await replayer.tick();
    let [current] = await store.listWebhookInboxEntries();
    expect(current).toMatchObject({ status: "PENDING", attempts: 1 });
    // Equal jitter with random 0: half of base * 2^1.
    expect(current?.nextAttemptAt).toBe(new Date(now.getTime() + 1_000).toISOString());
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "webhook_replay_failed", inboxId: entry.id, attempt: 1, conflict: true }),
      expect.any(String),
    );

    // Not due yet: nothing replays.
    await replayer.tick();
    expect(dispatch).toHaveBeenCalledTimes(1);

    now = new Date(now.getTime() + 1_000);
    await replayer.tick();
    now = new Date(now.getTime() + 10_000);
    await replayer.tick();

    [current] = await store.listWebhookInboxEntries();
    expect(current).toMatchObject({ status: "FAILED", attempts: 3 });
    expect(current?.completedAt).toBe(now.toISOString());
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "webhook_replay_exhausted", inboxId: entry.id, attempt: 3, maxAttempts: 3 }),
      expect.any(String),
    );

    now = new Date(now.getTime() + 60_000);
    await replayer.tick();
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it("replays an entry whose previous replay died holding the lease", async () => {
    const store = new InMemoryStore();
    let now = new Date("2026-11-06T06:30:20.000Z");
    const dispatch = vi.fn(async () => ({ statusCode: 200, body: { status: "queued", taskId: "task-1" } }));
    const replayer = new WebhookInboxReplayer({ store, dispatch, config, logger: createLogger(), now: () => now });
    await store.enqueueWebhookInboxEntry({
      eventKind: "merge_request",
      projectId: 1001,
      payload: {},
      lastError: "P2034",
      nextAttemptAt: now.toISOString(),
    });
    // A replay that claimed the row and then lost its process.
    await store.claimDueWebhookInboxEntries({ now: now.toISOString(), claimUntil: new Date(now.getTime() + 5_000).toISOString(), limit: 1 });

    await replayer.tick();
    expect(dispatch).not.toHaveBeenCalled();

    now = new Date(now.getTime() + 6_000);
    await replayer.tick();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await store.listWebhookInboxEntries())[0]).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
  });

  it("spreads replays with growing, capped, jittered delays", () => {
    expect(webhookReplayDelayMs(0, config, () => 0)).toBe(500);
    expect(webhookReplayDelayMs(0, config, () => 0.999)).toBeLessThan(1_000);
    expect(webhookReplayDelayMs(2, config, () => 0)).toBe(2_000);
    expect(webhookReplayDelayMs(10, config, () => 0.999)).toBeLessThan(8_000);
    expect(webhookReplayDelayMs(10, config, () => 0)).toBe(4_000);
  });

  it("names the merge request or issue a parked event is about", () => {
    const project = { id: 7, path_with_namespace: "g/p", web_url: "https://gitlab.example/g/p", default_branch: "main" };
    expect(webhookInboxSubject({
      object_kind: "note",
      project,
      object_attributes: { noteable_type: "MergeRequest", note: "/review" },
      merge_request: { iid: 12 },
    } as unknown as GitLabWebhookPayload)).toEqual({ eventKind: "note", projectId: 7, mergeRequestIid: 12 });
    expect(webhookInboxSubject({
      object_kind: "note",
      project,
      object_attributes: { noteable_type: "Issue", iid: 99 },
      issue: { iid: 3 },
    } as unknown as GitLabWebhookPayload)).toEqual({ eventKind: "note", projectId: 7, issueIid: 3 });
    expect(webhookInboxSubject({
      object_kind: "issue",
      project,
      object_attributes: { iid: 4 },
    } as unknown as GitLabWebhookPayload)).toEqual({ eventKind: "issue", projectId: 7, issueIid: 4 });
  });
});

class ConflictingStore extends InMemoryStore {
  constructor(
    private conflicts: number,
    private readonly makeError: () => Error,
    private readonly conflictOnlyFor?: number,
    private readonly conflictOnlyForHead?: string,
  ) {
    super();
  }

  override async reserveMergeRequestReviewTask(input: CreateTaskInput): Promise<ReserveMergeRequestReviewTaskResult> {
    const targeted = (this.conflictOnlyFor === undefined || input.mergeRequest?.iid === this.conflictOnlyFor) &&
      (this.conflictOnlyForHead === undefined || input.headSha === this.conflictOnlyForHead);
    if (targeted && this.conflicts > 0) {
      this.conflicts -= 1;
      throw this.makeError();
    }
    return super.reserveMergeRequestReviewTask(input);
  }
}

async function createHarness(options: {
  conflicts: number;
  conflictError?: () => Error;
  conflictOnlyFor?: number;
  conflictOnlyForHead?: string;
}) {
  const store = new ConflictingStore(
    options.conflicts,
    options.conflictError ?? (() => Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), { code: "P2034" })),
    options.conflictOnlyFor,
    options.conflictOnlyForHead,
  );
  /** The MR head GitLab reports now; unset means "not asked about", which never marks an event stale. */
  const currentHeads = new Map<number, string>();
  const queue: TaskQueueAdapter = {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const notes = vi.fn(async () => ({ id: 1 }));
  const app = await createEnforceServerApp({
    config: createConfig(),
    store,
    queue,
    runner: {
      ensurePersistentContainer: vi.fn(async () => "container"),
      stopPersistentContainer: vi.fn(async () => undefined),
    } as unknown as DockerAgentRunner,
    gitlabClient: {
      createMergeRequestNote: notes,
      getMergeRequest: vi.fn(async (_projectId: number, iid: number) => ({ iid, sha: currentHeads.get(iid) })),
    } as never,
  });
  return {
    app,
    store,
    queue,
    notes,
    currentHeads,
    postUpdate: (mergeRequestIid: number, headSha: string) => app.inject({
      method: "POST",
      url: "/gitlab/webhook",
      payload: assignedMergeRequestPayload(mergeRequestIid, headSha),
    }),
  };
}

/** The harness parks with a 1–2 ms first delay (`baseDelayMs: 2`). */
async function waitForDue(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function assignedMergeRequestPayload(mergeRequestIid: number, headSha: string): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: 1001,
      path_with_namespace: "fe/fe-agent",
      web_url: "https://gitlab.example/fe/fe-agent",
      default_branch: "main",
    },
    object_attributes: {
      iid: mergeRequestIid,
      title: `MR ${mergeRequestIid}`,
      state: "opened",
      action: "update",
      source_branch: `feature-${mergeRequestIid}`,
      target_branch: "main",
      url: `https://gitlab.example/fe/fe-agent/-/merge_requests/${mergeRequestIid}`,
      last_commit: { id: headSha },
    },
    changes: {
      assignees: { current: [{ username: "labmate" }] },
      last_commit: { current: { id: headSha } },
    },
  };
}

function createLogger(): WebhookInboxLogger & {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
} {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mergeRequestReviewTrigger: "assignee",
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    webhookInbox: { maxAttempts: 3, pollIntervalMs: 60_000, baseDelayMs: 2, maxDelayMs: 4 },
  };
}
