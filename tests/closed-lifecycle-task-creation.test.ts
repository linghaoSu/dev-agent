// Characterization of what CAN and CANNOT create a task once a merge-request
// lifecycle row is CLOSED.
//
// This exists because dc6bb75 concluded, from an in-process experiment, that
// "once the row is CLOSED every producer is shut". That conclusion was drawn
// only from payloads the e2e harness builds, and those deliberately omit
// `updated_at` (the probe discipline in tests/e2e/negative.e2e.ts). Real GitLab
// stamps `updated_at` on every merge_request delivery, and a post-close one
// REOPENS the lifecycle at generation+1 via lifecycleForReservation
// (apps/server/src/store.ts) -> lifecycleEventTimeFromPayload
// (apps/server/src/http/task-enqueue.ts), which applies no object_kind and no state
// check. Every downstream guard then passes honestly, because the lifecycle
// really is OPEN again.
//
// The reopen is intended behaviour (tests/prisma-store.integration.test.ts asserts it), so
// this file PINS the boundary rather than closing it: any change to either the
// reopen rule or the CLOSED guards has to state which side it is moving.
//
// It also pins the facts tests/e2e/negative.e2e.ts now depends on, so that
// case's design is verifiable without spending a CI runner:
//   1. Re-firing the Phase 1 probe at assertion time still DISCRIMINATES —
//      `merge_request_lifecycle_closed` when closed, otherwise not. It is inert
//      when the reopening event replays the seed head (it re-adopts the
//      existing reservation) but NOT when that event carries a NEW head, so the
//      e2e case LISTS ROWS BEFORE PROBING. Both halves are pinned below, and
//      the second is what makes that read order load-bearing rather than
//      incidental.
//   2. A genuine LEAK (the note handled while the row is still OPEN — the
//      ordering a prior CI run hit) leaves the lifecycle CLOSED and stamps the row
//      with the generation that then gets closed. So it fails the row count
//      while the liveness check passes: the OPPOSITE signature from a reopen.
//      That separation is what lets the e2e case stop conflating the two
//      WITHOUT going blind to either.
//   3. A note event can NEVER reopen, no matter how fresh its timestamps.
//      `lifecycleEventTime` is threaded into the store from exactly one call
//      site — queueAssignedMergeRequestReview in
//      apps/server/src/http/merge-request-review.ts
//      — which only a merge_request-kind delivery reaches. This kills the
//      standing hypothesis that the e2e case provokes its own reopen via the
//      `/review` note it posts.

import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import type { GitLabWebhookPayload, Task } from "../packages/shared/src/index.ts";

const PROJECT_ID = 123;
const MR_IID = 45;
const SEED_SHA = "sha-seed";

/** Deterministic clock: the close below is always stamped at T(10). */
const T = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const CLOSED_AT = T(10);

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
    executePromptInContainer: vi.fn(async (_options: unknown, _events: RunnerEvents) => 0),
    executePrompt: vi.fn(async () => 0),
  } as unknown as DockerAgentRunner;
}

function mergeRequestPayload(options: {
  state: string;
  action: string;
  headSha?: string;
  updatedAt?: string;
  assignees?: { current: { username: string }[]; previous?: { username: string }[] };
}): GitLabWebhookPayload {
  const headSha = options.headSha ?? SEED_SHA;
  const objectAttributes: Record<string, unknown> = {
    iid: MR_IID,
    title: "Add feature",
    state: options.state,
    action: options.action,
    source_branch: "feature",
    target_branch: "main",
    last_commit: { id: headSha },
  };
  // Omitted entirely when undefined — that omission is what makes the e2e
  // probe inert, and what made experiment H reach the wrong conclusion.
  if (options.updatedAt !== undefined) {
    objectAttributes.updated_at = options.updatedAt;
  }
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: PROJECT_ID,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: objectAttributes,
    changes: {
      assignees: options.assignees ?? { current: [{ username: "labmate" }] },
      last_commit: { current: { id: headSha } },
    },
  } as GitLabWebhookPayload;
}

function slashCommandNotePayload(note: string, updatedAt?: string): GitLabWebhookPayload {
  // For a NOTE event, lifecycleEventTimeFromPayload reads the NOTE's own
  // object_attributes.updated_at — not the merge_request's. Real GitLab always
  // sends those, so `updatedAt` here is how a real-shaped note is built. It
  // still cannot reopen (fact 3 in the header); that is pinned below.
  const noteAttributes: Record<string, unknown> = { note, noteable_type: "MergeRequest" };
  if (updatedAt !== undefined) {
    noteAttributes.created_at = updatedAt;
    noteAttributes.updated_at = updatedAt;
  }
  return {
    object_kind: "note",
    user: { username: "driver" },
    project: {
      id: PROJECT_ID,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: noteAttributes,
    merge_request: {
      iid: MR_IID,
      title: "Add feature",
      state: "opened",
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: SEED_SHA },
    },
  } as GitLabWebhookPayload;
}

interface Harness {
  store: InMemoryStore;
  post: (payload: GitLabWebhookPayload) => Promise<{ status: number; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

/** `liveAssignees` stands in for GitLab's live MR (the MR is open); without it the app has no GitLab client. */
async function createHarness(options: { liveAssignees?: () => string[] } = {}): Promise<Harness> {
  const store = new InMemoryStore();
  const liveAssignees = options.liveAssignees;
  const app = await createEnforceServerApp({
    config: createConfig(),
    store,
    queue: createQueue(),
    runner: createRunner(),
    ...(liveAssignees
      ? {
        gitlabClient: {
          getMergeRequest: vi.fn(async () => ({ state: "opened", sha: SEED_SHA, assignees: liveAssignees().map((username) => ({ username })) })),
          getProjectMemberAccessLevel: vi.fn(async () => 30),
        } as unknown as NonNullable<Parameters<typeof createEnforceServerApp>[0]["gitlabClient"]>,
      }
      : {}),
  });
  return {
    store,
    post: async (payload) => {
      const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
      return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
    },
    close: () => app.close(),
  };
}

/**
 * Replays the exact sequence tests/e2e/negative.e2e.ts performs: seed an MR
 * review task, close the MR, confirm CLOSED via the synthetic probe (no
 * `updated_at`), take the cursor, then deliver `lateEvent` followed by a
 * `/review` note. Returns only rows created AFTER the cursor.
 */
async function runClosedLifecycleScenario(lateEvent: {
  state: string;
  action: string;
  headSha?: string;
  updatedAt?: string;
}): Promise<{
  probeConfirmedClosed: boolean;
  reprobeConfirmedClosed: boolean;
  reprobeCreatedRows: boolean;
  lifecycleStatus?: string;
  generation?: number;
  freshTasks: Task[];
}> {
  const harness = await createHarness();
  try {
    await harness.post(mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(0) }));
    await harness.post(mergeRequestPayload({ state: "closed", action: "close", updatedAt: CLOSED_AT }));

    // Phase 1 of the e2e case: the synthetic probe, carrying no updated_at.
    const probe = await harness.post(mergeRequestPayload({ state: "opened", action: "update" }));
    const probeConfirmedClosed = probe.body.reason === "merge_request_lifecycle_closed";

    // Phase 2 cursor, placed exactly where the e2e case places it.
    const cursor = new Set((await harness.store.listTasks()).map((task) => task.id));

    await harness.post(mergeRequestPayload(lateEvent));
    await harness.post(slashCommandNotePayload("/review"));

    const lifecycleBeforeReprobe = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
    const freshTasks = (await harness.store.listTasks()).filter((task) => !cursor.has(task.id));

    // The e2e case's conjunct 1: the SAME probe, re-fired at assertion time to
    // read whether the lifecycle is still closed. The e2e case LISTS BEFORE
    // PROBING so the probe cannot inflate the set it annotates; this mirrors
    // that order, and `reprobeCreatedRows` MEASURES whether the order actually
    // matters for the shape under test rather than assuming it does not. It
    // does, for a reopen carrying a new head — pinned below.
    const reprobe = await harness.post(mergeRequestPayload({ state: "opened", action: "update" }));
    const reprobeConfirmedClosed = reprobe.body.reason === "merge_request_lifecycle_closed";
    const rowsAfterReprobe = (await harness.store.listTasks()).filter((task) => !cursor.has(task.id)).length;

    const lifecycle = lifecycleBeforeReprobe;
    return {
      probeConfirmedClosed,
      reprobeConfirmedClosed,
      reprobeCreatedRows: rowsAfterReprobe !== freshTasks.length,
      lifecycleStatus: lifecycle?.status,
      generation: lifecycle?.generation,
      freshTasks,
    };
  } finally {
    await harness.close();
  }
}

const triggersOf = (tasks: Task[]) => tasks.map((task) => task.trigger).sort();

describe("task creation against a CLOSED merge-request lifecycle", () => {
  describe("stays CLOSED and creates nothing", () => {
    const inertCases = [
      { name: "state=closed with a newer updated_at", state: "closed", action: "update", updatedAt: T(20) },
      { name: "state=merged with a newer updated_at", state: "merged", action: "merge", updatedAt: T(20) },
      { name: "state=opened with NO updated_at (the e2e probe shape)", state: "opened", action: "update", updatedAt: undefined },
      { name: "state=opened with updated_at EQUAL to closedAt", state: "opened", action: "update", updatedAt: CLOSED_AT },
      { name: "state=opened with updated_at OLDER than closedAt", state: "opened", action: "update", updatedAt: T(5) },
      // MR 3082 / a prior CI run, the delivery that failed the e2e case on
      // five consecutive runs. GitLab defers the `open` hook until async
      // prepare finishes, so this payload's state/action describe the MR's
      // CREATION while its updated_at is stamped at prepare-completion —
      // AFTER the close. It must not reopen. See
      // lifecycleReopenEligibleFromPayload in apps/server/src/http/task-enqueue.ts.
      { name: "state=opened action=open (the deferred prepare hook) with a NEWER updated_at", state: "opened", action: "open", updatedAt: T(20) },
      // Same shape at an absurd distance: the block is unconditional on
      // `action: open`, not a timestamp window, because `open` announces a
      // creation that necessarily predates any close of the same MR.
      { name: "state=opened action=open with a FAR newer updated_at", state: "opened", action: "open", updatedAt: T(9000) },
    ];

    for (const testCase of inertCases) {
      it(testCase.name, async () => {
        const result = await runClosedLifecycleScenario(testCase);
        expect(result.probeConfirmedClosed).toBe(true);
        expect(result.lifecycleStatus).toBe("CLOSED");
        expect(result.generation).toBe(1);
        expect(triggersOf(result.freshTasks)).toEqual([]);
        // Conjunct 1 of the reworked e2e assertion agrees with the row count on
        // every inert shape: still closed, and the re-probe created nothing.
        expect(result.reprobeConfirmedClosed).toBe(true);
        expect(result.reprobeCreatedRows).toBe(false);
      }, 30_000);
    }
  });

  describe("REOPENS to generation 2 and creates tasks", () => {
    // These two rows are the shape CI reported in pipelines 439286 / 439346 /
    // 439407: two tasks where the assertion expects zero.
    it("state=opened action=update with updated_at NEWER than closedAt", async () => {
      const result = await runClosedLifecycleScenario({ state: "opened", action: "update", updatedAt: T(20) });
      expect(result.probeConfirmedClosed).toBe(true);
      expect(result.lifecycleStatus).toBe("OPEN");
      expect(result.generation).toBe(2);
      expect(triggersOf(result.freshTasks)).toEqual(["MR_ASSIGNED_REVIEW", "SLASH_REVIEW"]);
      // generation is what the e2e failure message now prints; it is the
      // discriminator between "reopened" and "some other door".
      expect(result.freshTasks.map((task) => task.generation)).toEqual([2, 2]);
      // What the reworked e2e assertion adds: conjunct 1 SEES the reopen. This
      // is the case that used to fail as an unexplained "expected 0, got 2" and
      // now fails naming its cause.
      expect(result.reprobeConfirmedClosed).toBe(false);
      // And the re-probe does not inflate what it is reported next to: the
      // reopen cleared headSha/activeHeadSha and the probe's head is pinned to
      // the seed's, so it re-adopts the existing reservation.
      expect(result.reprobeCreatedRows).toBe(false);
    }, 30_000);

    it("state=opened action=reopen with updated_at NEWER than closedAt", async () => {
      const result = await runClosedLifecycleScenario({ state: "opened", action: "reopen", updatedAt: T(20) });
      expect(result.lifecycleStatus).toBe("OPEN");
      expect(result.generation).toBe(2);
      expect(triggersOf(result.freshTasks)).toEqual(["MR_ASSIGNED_REVIEW", "SLASH_REVIEW"]);
    }, 30_000);

    it("carries a NEW head, yielding MR_UPDATED_REVIEW instead of MR_ASSIGNED_REVIEW", async () => {
      // The MR-side trigger's identity is a function of the late event's head,
      // not of the reopen itself. Both shapes produce exactly two rows, so
      // either matches the CI count; only `head=` in the e2e message tells
      // them apart.
      const result = await runClosedLifecycleScenario({
        state: "opened",
        action: "update",
        headSha: "sha-new-head",
        updatedAt: T(20),
      });
      expect(result.lifecycleStatus).toBe("OPEN");
      expect(triggersOf(result.freshTasks)).toEqual(["MR_UPDATED_REVIEW", "SLASH_REVIEW"]);
      expect(result.reprobeConfirmedClosed).toBe(false);

      // WHY THE E2E CASE LISTS BEFORE IT PROBES. On this shape the re-probe is
      // NOT inert: the reopening event carried a head the Phase 1 pin does not
      // match, so the probe misses the `activeHeadSha === headSha` adopt branch,
      // takes reservePendingLatestHead instead, and MANUFACTURES a third row.
      // Harmless here only because `freshTasks` is snapshotted before the probe
      // runs — which is exactly the ordering tests/e2e/negative.e2e.ts uses.
      // This assertion is what keeps that ordering deliberate: flip the two
      // reads there and a reopen-with-new-head starts fabricating the very row
      // the assertion counts, which is discipline 1's trap re-entered by the
      // diagnostic meant to explain it.
      expect(result.reprobeCreatedRows).toBe(true);
    }, 30_000);
  });

  it("reads updated_at with no object_kind or state gate, which is the reopen door", async () => {
    // Guards the precise conjunction: it is state=opened AND a strictly newer
    // timestamp together. Either alone leaves the row CLOSED (covered above).
    const reopened = await runClosedLifecycleScenario({ state: "opened", action: "update", updatedAt: T(11) });
    expect(reopened.lifecycleStatus).toBe("OPEN");

    const oneSecondEarlier = await runClosedLifecycleScenario({ state: "opened", action: "update", updatedAt: T(9) });
    expect(oneSecondEarlier.lifecycleStatus).toBe("CLOSED");
  }, 30_000);

  // ---- Fact 3: only a merge_request delivery can reopen ------------------
  //
  // The intuitive suspect for the e2e failure was that the case provokes its
  // own reopen: it posts a `/review` note, and a note carries its own fresh
  // timestamps. It CANNOT, and the reason is structural rather than
  // incidental. `lifecycleEventTime` reaches the store from exactly one call
  // site — queueAssignedMergeRequestReview in
  // apps/server/src/http/merge-request-review.ts,
  // reachable only from an object_kind: "merge_request" delivery. The note path
  // (app.ts -> tryCreateTask) never sets it, so lifecycleForReservation takes
  // its `!input.lifecycleEventTime` early return.
  //
  // Measured here with a note shaped the way real GitLab sends one, rather than
  // argued from the source, because the e2e probe discipline cannot exercise
  // this shape and the source argument alone has been wrong before.
  it("a real-shaped /review note with a FRESH updated_at leaves the CLOSED row alone", async () => {
    const harness = await createHarness();
    try {
      await harness.post(mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(0) }));
      await harness.post(mergeRequestPayload({ state: "closed", action: "close", updatedAt: CLOSED_AT }));
      const cursor = new Set((await harness.store.listTasks()).map((task) => task.id));

      // object_attributes IS the note, carrying created_at/updated_at at T(20)
      // against a close at T(10) — strictly fresher, i.e. the exact condition
      // that reopens when it arrives on a merge_request delivery.
      const response = await harness.post(slashCommandNotePayload("/review", T(20)));

      expect(response.body).toMatchObject({ reason: "merge_request_lifecycle_closed" });
      const lifecycle = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
      expect(lifecycle?.status).toBe("CLOSED");
      expect(lifecycle?.generation).toBe(1);
      expect((await harness.store.listTasks()).filter((task) => !cursor.has(task.id))).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  // ---- Fact 2: a leak and a reopen have OPPOSITE signatures --------------
  //
  // Everything above characterizes the REOPEN, which is legitimate. This
  // characterizes the LEAK, which is not — and the two are distinguishable,
  // which is the entire reason the e2e case can stop conflating them without
  // going blind to either.
  //
  // The leak is the ordering the e2e case was built to catch and which job
  // 439286 actually hit: the `/review` note is handled while the lifecycle row
  // is still OPEN, because the close webhook has not been delivered yet. The
  // resulting task is stamped with the generation that then gets closed, and it
  // is CANCELLED milliseconds later by cancelActiveMergeRequestTasks — but a
  // cancelled task is still a CREATED task, and it is a real product defect:
  // work was dispatched against an MR the user had closed.
  describe("a genuine leak is still distinguishable from a legitimate reopen", () => {
    async function runLeakScenario(): Promise<{
      reprobeConfirmedClosed: boolean;
      lifecycleStatus?: string;
      generation?: number;
      freshTasks: Task[];
    }> {
      const harness = await createHarness();
      try {
        await harness.post(mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(0) }));
        const cursor = new Set((await harness.store.listTasks()).map((task) => task.id));

        // THE defect ordering: note first, close webhook second.
        await harness.post(slashCommandNotePayload("/review"));
        await harness.post(mergeRequestPayload({ state: "closed", action: "close", updatedAt: CLOSED_AT }));

        // Same read order as the e2e case: list, THEN probe.
        const freshTasks = (await harness.store.listTasks()).filter((task) => !cursor.has(task.id));
        const reprobe = await harness.post(mergeRequestPayload({ state: "opened", action: "update" }));
        const lifecycle = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
        return {
          reprobeConfirmedClosed: reprobe.body.reason === "merge_request_lifecycle_closed",
          lifecycleStatus: lifecycle?.status,
          generation: lifecycle?.generation,
          freshTasks,
        };
      } finally {
        await harness.close();
      }
    }

    it("leaks a SLASH_REVIEW stamped with the CLOSED generation, which the row count still fails on", async () => {
      const result = await runLeakScenario();

      // Conjunct 1 PASSES — the lifecycle really is closed at assertion time,
      // so the reworked e2e case does NOT bail out early and misattribute this
      // to a reopen. The more serious bug still speaks in its own voice.
      expect(result.reprobeConfirmedClosed).toBe(true);
      expect(result.lifecycleStatus).toBe("CLOSED");

      // Conjunct 3: the leaked row belongs to the generation that got closed,
      // i.e. the generation assertion does NOT excuse it.
      expect(result.generation).toBe(1);
      expect(result.freshTasks.map((task) => task.generation ?? 1)).toEqual([1]);

      // Conjunct 2: and so the row count still fails, exactly as before.
      expect(triggersOf(result.freshTasks)).toEqual(["SLASH_REVIEW"]);
      expect(result.freshTasks).toHaveLength(1);
      // Cancelled, but created — which is the point.
      expect(result.freshTasks[0]?.status).toBe("CANCELLED");
    }, 30_000);

    it("the reopen and the leak differ on conjunct 1, so the e2e case can tell them apart", async () => {
      const leak = await runLeakScenario();
      const reopen = await runClosedLifecycleScenario({ state: "opened", action: "update", updatedAt: T(20) });

      // Both produce a non-empty row set, which is why the OLD assertion could
      // not distinguish them and failed identically on each.
      expect(leak.freshTasks.length).toBeGreaterThan(0);
      expect(reopen.freshTasks.length).toBeGreaterThan(0);

      // Conjunct 1 separates them cleanly.
      expect(leak.reprobeConfirmedClosed).toBe(true);
      expect(reopen.reprobeConfirmedClosed).toBe(false);
    }, 60_000);
  });

  // ---- The /cancel asymmetry, pinned as executable fact ------------------
  //
  // A real close/merge is SELF-PROTECTING: later deliveries carry
  // state=closed/merged, which shouldCloseMergeRequestLifecycle catches before
  // the review path ever runs (the first two inert cases at the top of this
  // file). `/cancel` has no such protection — the MR stays OPEN in GitLab, so
  // every later delivery legitimately carries state=opened, and a bare `update`
  // (a label, a description edit, an approval) is enough to resurrect the
  // cancelled lifecycle and re-queue a review.
  //
  // This is NOT asserted as desired behaviour. It is pinned so that if the
  // reopen rule is ever narrowed (see the product note in
  // tests/e2e/negative.e2e.ts), this test fails and forces the change to state
  // which side it is moving.
  it("/cancel makes the generation's review views read-only (review-view-design §5.2)", async () => {
    const harness = await createHarness();
    try {
      await harness.post(mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(0) }));
      const generation = (await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID))!.generation;
      const { view } = await harness.store.createReviewView({
        projectId: PROJECT_ID, mergeRequestIid: MR_IID, generation, headSha: SEED_SHA, baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING",
      });
      await harness.store.updateReviewView(view.id, { status: "FAILED", statusReason: "V2.fatal" });

      const cancelled = await harness.post(slashCommandNotePayload("/cancel", CLOSED_AT));

      expect(cancelled.body.status).toBe("cancelled");
      expect(await harness.store.getReviewView(view.id)).toMatchObject({ status: "CLOSED", statusReason: "V2.fatal" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  describe("the /cancel door reopens on a benign edit, unlike a real close", () => {
    it("a bare state=opened update re-queues a review after /cancel", async () => {
      const harness = await createHarness();
      try {
        await harness.post(mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(0) }));

        // The MR itself is untouched in GitLab; only our lifecycle row closes.
        const cancelled = await harness.post(slashCommandNotePayload("/cancel", CLOSED_AT));
        expect(cancelled.body.status).toBe("cancelled");
        const afterCancel = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
        expect(afterCancel?.status).toBe("CLOSED");
        expect(afterCancel?.generation).toBe(1);

        const cursor = new Set((await harness.store.listTasks()).map((task) => task.id));

        // A benign edit. Nobody reopened anything; state=opened is simply the
        // truth about an MR that was never closed in GitLab.
        const benign = await harness.post(
          mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(20) }),
        );
        expect(benign.body.status).toBe("queued");

        const lifecycle = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
        expect(lifecycle?.status).toBe("OPEN");
        expect(lifecycle?.generation).toBe(2);

        const fresh = (await harness.store.listTasks()).filter((task) => !cursor.has(task.id));
        expect(triggersOf(fresh)).toEqual(["MR_ASSIGNED_REVIEW"]);
      } finally {
        await harness.close();
      }
    }, 30_000);
  });

  // ---- Guards against OVER-narrowing the reopen rule --------------------
  //
  // The tempting fix for the stale `open` pinned above is to require an
  // affirmative `action === "reopen"` (optionally plus a head advance). The
  // case below was MEASURED to break under that narrowing on this branch,
  // which is why the shipped rule blocks `action: "open"` and nothing else.
  //
  // shouldStopMergeRequestLifecycle (packages/gitlab/src/webhook.ts) closes the
  // lifecycle when the bot is REMOVED as assignee/reviewer — not only on
  // close/merge. Re-adding the bot then arrives as `action: "update"` with an
  // UNCHANGED head: the same payload shape as the /cancel resurrection pinned
  // just above. A rule keyed on `action === "reopen"` or on a head advance
  // rejects it, and the user loses the ability to re-request a review by
  // re-assigning the bot. There is no other door — nothing was pushed, and
  // nothing was reopened in GitLab.
  //
  // So the /cancel resurrection and this cannot be separated by action shape.
  // That is precisely why this fix does not touch either: see the /cancel note
  // above, which remains an open product decision.
  describe("re-assigning the bot after an un-assign still re-queues a review", () => {
    // D-17 (docs/design/debt-list.md): GitLab does not touch the MR's
    // `updated_at` for an assignee/reviewer change, so the un-assign and the
    // re-assign carry the SAME timestamp. GitLab's live MR decides instead,
    // and both stay on GitLab's clock: the close lands just before that
    // `updated_at`, so the re-assign carrying it reopens.
    it("survives the real shape: the re-assign carries the un-assign's updated_at", async () => {
      let live: string[] = ["labmate"];
      const harness = await createHarness({ liveAssignees: () => live });
      try {
        const assigned = await harness.post(
          mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(0) }),
        );
        expect(assigned.body.status).toBe("queued");

        live = [];
        const unassigned = await harness.post(mergeRequestPayload({
          state: "opened",
          action: "update",
          updatedAt: CLOSED_AT,
          assignees: { current: [], previous: [{ username: "labmate" }] },
        }));
        expect(unassigned.body.status).toBe("lifecycle_closed");
        const afterUnassign = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
        expect(afterUnassign?.status).toBe("CLOSED");
        expect(afterUnassign?.generation).toBe(1);

        const cursor = new Set((await harness.store.listTasks()).map((task) => task.id));

        live = ["labmate"];
        const reassigned = await harness.post(mergeRequestPayload({
          state: "opened",
          action: "update",
          updatedAt: CLOSED_AT,
          assignees: { current: [{ username: "labmate" }], previous: [] },
        }));
        expect(reassigned.body.status).toBe("queued");

        const lifecycle = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
        expect(lifecycle?.status).toBe("OPEN");
        expect(lifecycle?.generation).toBe(2);
        const fresh = (await harness.store.listTasks()).filter((task) => !cursor.has(task.id));
        expect(triggersOf(fresh)).toEqual(["MR_ASSIGNED_REVIEW"]);
        expect(fresh.map((task) => task.headSha)).toEqual([SEED_SHA]);
      } finally {
        await harness.close();
      }
    }, 30_000);

    it("still survives the old shape (a later updated_at) when GitLab cannot be read", async () => {
      // No GitLab client: both deliveries fall back to their payload time, as
      // before D-17, and a re-assign stamped after the close still reopens.
      const harness = await createHarness();
      try {
        const assigned = await harness.post(
          mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(0) }),
        );
        expect(assigned.body.status).toBe("queued");

        const unassigned = await harness.post(mergeRequestPayload({
          state: "opened",
          action: "update",
          updatedAt: CLOSED_AT,
          assignees: { current: [], previous: [{ username: "labmate" }] },
        }));
        expect(unassigned.body.status).toBe("lifecycle_closed");
        const afterUnassign = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
        expect(afterUnassign?.status).toBe("CLOSED");
        expect(afterUnassign?.closedAt).toBe(CLOSED_AT);

        const cursor = new Set((await harness.store.listTasks()).map((task) => task.id));

        const reassigned = await harness.post(
          mergeRequestPayload({ state: "opened", action: "update", updatedAt: T(20) }),
        );
        expect(reassigned.body.status).toBe("queued");

        const lifecycle = await harness.store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
        expect(lifecycle?.status).toBe("OPEN");
        expect(lifecycle?.generation).toBe(2);
        const fresh = (await harness.store.listTasks()).filter((task) => !cursor.has(task.id));
        expect(triggersOf(fresh)).toEqual(["MR_ASSIGNED_REVIEW"]);
      } finally {
        await harness.close();
      }
    }, 30_000);
  });
});
