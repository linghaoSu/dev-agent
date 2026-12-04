import { describe, expect, it, vi } from "vitest";

import { createServerApp } from "../apps/server/src/app.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskQueue } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabWebhookPayload } from "../packages/shared/src/index.ts";
import { ENFORCE_CREDENTIALS_ROOT, ENFORCE_CREDENTIALS_ROOT_HOST, enforceLaunchGate, seedSystemCredentials } from "./helpers/enforce-fixture.ts";

// GitLab emits BOTH `action:"close"` and `action:"update"` for a single MR
// close (see the comment at docker-runner.ts stopPersistentContainer), and
// retries a delivery that timed out. Every one of those re-enters the close arm
// and re-runs teardown, because an already-CLOSED lifecycle still returns
// status "CLOSED" and so does not trip the `stale_lifecycle_event` guard.
//
// That repetition is LOAD-BEARING, not waste. The CLOSED row is committed
// before teardown runs, and teardown runs outside any transaction, so a pass
// that dies midway leaves a CLOSED row with a live container. Startup
// reconciliation only reads `status: "OPEN"` lifecycles, so nothing else in the
// system will ever reap that container. The redelivery is the only recovery
// path that exists.
//
// These tests pin that property. A short-circuit that skips teardown whenever
// the row is already CLOSED turns the second test red — it would trade cheap
// duplicated work for permanently abandoned work.
describe("merge request close redelivery", () => {
  it("re-runs teardown on the duplicate delivery without duplicating GitLab writes", async () => {
    const harness = await createCloseHarness();
    try {
      await harness.openLifecycle();
      const task = await harness.createActiveTask();

      const eventTime = harness.eventTime();
      const first = await harness.postClose(eventTime, "close");
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ status: "lifecycle_closed" });
      expect((await harness.store.getTask(task.id))?.status).toBe("CANCELLED");
      expect(harness.runner.stopPersistentContainer).toHaveBeenCalledTimes(1);
      expect(harness.terminalNotes).toHaveBeenCalledTimes(1);

      const second = await harness.postClose(eventTime, "update");
      expect(second.statusCode).toBe(200);
      expect(second.json()).toMatchObject({ status: "lifecycle_closed" });

      // The duplicate pass repeats the teardown *calls* but performs no
      // duplicated externally visible work: the task is already CANCELLED, so
      // the status-note write is gated out by the compare-and-set in
      // cancelTaskIfActive, and stopPersistentContainer returns at its
      // `container inspect` guard without running `docker rm -f`.
      expect(harness.terminalNotes).toHaveBeenCalledTimes(1);
      expect(harness.runner.stopPersistentContainer).toHaveBeenCalledTimes(2);
      expect((await harness.store.getTask(task.id))?.status).toBe("CANCELLED");
    } finally {
      await harness.close();
    }
  });

  it("makes the lifecycle's review views read-only, keeping their content (review-view-design §5.2)", async () => {
    const harness = await createCloseHarness();
    try {
      await harness.openLifecycle();
      const generation = (await harness.store.getMergeRequestLifecycle(123, 45))!.generation;
      const { view } = await harness.store.createReviewView({
        projectId: 123, mergeRequestIid: 45, generation, headSha: "sha-1", baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING",
      });
      const content = { schemaVersion: 1 as const, batch: { title: "t", summary: "s" }, groups: [], units: [], evidence: [] };
      await harness.store.updateReviewView(view.id, { status: "READY", view: content });

      const closed = await harness.postClose(harness.eventTime(), "close");

      expect(closed.json()).toMatchObject({ status: "lifecycle_closed" });
      const lifecycle = await harness.store.getMergeRequestLifecycle(123, 45);
      expect(await harness.store.getReviewView(view.id)).toMatchObject({
        status: "CLOSED",
        closedAt: lifecycle?.closedAt,
        view: content,
      });
    } finally {
      await harness.close();
    }
  });

  it("lets the redelivery finish a teardown whose first pass died at the container stop", async () => {
    const harness = await createCloseHarness({ failFirstContainerStop: true });
    try {
      await harness.openLifecycle();

      const eventTime = harness.eventTime();
      const first = await harness.postClose(eventTime, "close");
      // The first pass committed CLOSED, then died before the container went away.
      expect(first.statusCode).toBe(500);

      const stranded = await harness.store.getMergeRequestLifecycle(123, 45);
      expect(stranded?.status).toBe("CLOSED");
      expect(stranded?.containerId).toBe("ci-agent-mr-123-45");
      // Nothing else can reap it: reconciliation only sees OPEN lifecycles.
      expect(await harness.store.listOpenMergeRequestLifecycles()).toEqual([]);

      const second = await harness.postClose(eventTime, "update");
      expect(second.statusCode).toBe(200);
      expect(second.json()).toMatchObject({ status: "lifecycle_closed" });

      // The redelivery is what actually removes the container. If the close arm
      // short-circuited on `status === "CLOSED"`, this would stay at 1 and the
      // container would leak forever.
      expect(harness.runner.stopPersistentContainer).toHaveBeenCalledTimes(2);
      expect(harness.runner.stopPersistentContainer).toHaveBeenLastCalledWith("ci-agent-mr-123-45");
    } finally {
      await harness.close();
    }
  });
});

async function createCloseHarness(options: { failFirstContainerStop?: boolean } = {}) {
  const store = new InMemoryStore();
  const queue = createTaskQueue(undefined);
  let stopCalls = 0;
  const runner = {
    stopPersistentContainer: vi.fn(async () => {
      stopCalls += 1;
      if (options.failFirstContainerStop && stopCalls === 1) {
        throw new Error("container stop aborted mid-teardown");
      }
    }),
    cancelTask: vi.fn(async () => undefined),
  };
  const terminalNotes = vi.fn(async () => undefined);
  // Enforce, the only credential mode left after consolidation: a claude
  // system credential and the real launch gate (enforce-fixture.ts).
  await seedSystemCredentials(store, { agents: ["claude"] });
  const app = await createServerApp({
    config: {
      gitlabToken: "token",
      gitlabUrl: "https://gitlab.example",
      webhookSecret: undefined,
      defaultAgent: "claude",
      runnerImage: "img",
      workspaceRoot: "/tmp/ci-agent",
      credentialsRoot: ENFORCE_CREDENTIALS_ROOT,
      credentialsRootHost: ENFORCE_CREDENTIALS_ROOT_HOST,
    } as never,
    store,
    queue,
    launchGate: enforceLaunchGate(store),
    runner: runner as unknown as DockerAgentRunner,
    gitlabClient: { getMergeRequest: vi.fn(), createIssueNote: vi.fn(async () => ({ id: 1 })) } as never,
    statusReporter: { reportSuppressedStatus: terminalNotes } as never,
  });

  return {
    app,
    store,
    runner,
    terminalNotes,
    eventTime: () => new Date(Date.now() + 60_000).toISOString(),
    openLifecycle: () =>
      store.upsertMergeRequestLifecycle({
        projectId: 123,
        mergeRequestIid: 45,
        status: "OPEN",
        containerId: "ci-agent-mr-123-45",
        workspacePath: "/tmp/ci-agent/123-mr-45",
      } as never),
    createActiveTask: async () => {
      const task = await store.createTask({
        project: { id: 123, pathWithNamespace: "group/project" },
        mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main", title: "t" },
        trigger: "MR_ASSIGNED_REVIEW",
        agent: "claude",
        headSha: "sha-1",
        payload: {},
      } as never);
      await store.updateTask(task.id, { statusNoteId: 777 } as never);
      return task;
    },
    postClose: (updatedAt: string, action: string) =>
      app.inject({ method: "POST", url: "/gitlab/webhook", payload: closePayload(updatedAt, action) }),
    close: async () => {
      await app.close();
      await queue.close();
    },
  };
}

function closePayload(updatedAt: string, action: string): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: { id: 123, path_with_namespace: "group/project" },
    object_attributes: {
      iid: 45,
      title: "Add feature",
      state: "closed",
      action,
      source_branch: "feature",
      target_branch: "main",
      updated_at: updatedAt,
    },
  } as GitLabWebhookPayload;
}
