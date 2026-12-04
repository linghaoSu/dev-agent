// @covers webhook,worker,reporter
//
// End-to-end scenario: slash-command positive paths and task lifecycle on
// an MR. Covers the "command正向路径 + 任务生命周期" subset of the
// researcher-verified behavior checklist for issue #65:
//   - `/review` note produces a SLASH_REVIEW task (distinct from the
//     reviewer-assignment MR_ASSIGNED_REVIEW/MR_UPDATED_REVIEW paths already
//     covered by mr-review.e2e.ts) and reports back to the MR.
//   - `/cancel` cancels an active task (best-effort: fake-codex in mock mode
//     completes so fast the RUNNING window may already be gone by the time
//     `/cancel` lands, so both a real CANCELLED outcome and an idempotent
//     "already terminal" outcome are accepted).
//   - supersede timing: pushing a new head while the first review task is
//     still active. Because fake-codex in mock mode replies almost
//     instantly, the RUNNING window is too narrow to reliably observe before
//     COMPLETED, so this scenario accepts either legitimate outcome (old
//     task SUPERSEDED + new task COMPLETED, or old task COMPLETED and new
//     head still gets its own review) and asserts on the convergent end
//     state instead of a single rigid sequence.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadE2eEnv, taskTimeout } from "./support/env.ts";
import { GitLabE2eClient } from "./support/gitlab.ts";
import { E2eServerClient } from "./support/server.ts";
import { cleanup, createManifest, trackBranch, trackMr, type RunManifest } from "./support/manifest.ts";
import { assertAfterSettle, assertEventually } from "./support/retry.ts";
import { WEBHOOK_SETTLE_MS } from "./support/budgets.ts";

// See tests/e2e/mr-review.e2e.ts for the rationale behind this
// import-with-fallback pattern.
let REVIEW_TARGET_FILE = "e2e-target.txt";
let REVIEW_COMMENT_MARKER = "fake-codex 示例审查意见";
try {
  const scenarios = await import("./fixtures/fake-agent/scenarios.mjs");
  REVIEW_TARGET_FILE = scenarios.REVIEW_TARGET_FILE ?? REVIEW_TARGET_FILE;
  REVIEW_COMMENT_MARKER = scenarios.REVIEW_COMMENT?.title ?? REVIEW_COMMENT_MARKER;
} catch {
  // fixture not present yet; local fallbacks above are used instead.
}

const env = loadE2eEnv();
const gitlab = new GitLabE2eClient({
  gitlabUrl: env.gitlabUrl,
  projectId: env.projectId,
  sandboxPath: env.sandboxPath,
  botToken: env.botToken,
  driverToken: env.driverToken,
});
const server = new E2eServerClient({ baseUrl: env.baseUrl });


// Terminal-ish statuses a task can settle into once a worker has had a
// chance to pick it up; used by best-effort assertions below where the
// exact terminal state depends on scheduling timing we don't control.
const ANY_TERMINAL = ["COMPLETED", "CANCELLED", "SUPERSEDED", "FAILED"];

describe("slash-commands e2e", () => {
  let manifest: RunManifest;
  let branchName: string;
  let mrIid: number;

  beforeAll(async () => {
    manifest = createManifest(env.projectId);
    branchName = `e2e/slash-commands-${manifest.runId}`;

    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);

    await gitlab.commitFile({
      branch: branchName,
      filePath: REVIEW_TARGET_FILE,
      content: ["line one", "line two", "line three (slash-commands e2e)", ""].join("\n"),
      commitMessage: "e2e: seed slash-commands target file",
    });

    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E slash-commands scenario (${manifest.runId})`,
      description: "Created by tests/e2e/slash-commands.e2e.ts. Safe to close/delete automatically.",
    });
    mrIid = mr.iid;
    trackMr(manifest, mrIid);
  });

  afterAll(async () => {
    const result = await cleanup(manifest, gitlab);
    if (!result.ok) {
      // eslint-disable-next-line no-console
      console.error("slash-commands e2e cleanup had errors:", result.errors);
    }
  });

  /**
   * Seed a dedicated branch + MR. Used by the `/cancel` and supersede
   * scenarios: `/cancel` permanently closes its MR's lifecycle
   * (closeMergeRequestLifecycle, apps/server/src/app.ts), and a
   * closed lifecycle makes reserveMergeRequestReviewTask return
   * `{status:"ignored", reason:"merge_request_closed"}` — so no
   * MR_ASSIGNED_REVIEW/MR_UPDATED_REVIEW can ever be created on it again.
   */
  async function seedMr(prefix: string): Promise<{ branchName: string; mrIid: number }> {
    const branch = `e2e/${prefix}-${manifest.runId}`;
    await gitlab.createBranch(branch);
    trackBranch(manifest, branch);
    await gitlab.commitFile({
      branch,
      filePath: REVIEW_TARGET_FILE,
      content: ["line one", "line two", `line three (${prefix})`, ""].join("\n"),
      commitMessage: `e2e: seed ${prefix} target file`,
    });
    const mr = await gitlab.createMr({
      sourceBranch: branch,
      title: `E2E slash-commands ${prefix} (${manifest.runId})`,
      description: "Created by tests/e2e/slash-commands.e2e.ts. Safe to close/delete automatically.",
    });
    trackMr(manifest, mr.iid);
    return { branchName: branch, mrIid: mr.iid };
  }

  it("`/review` produces a SLASH_REVIEW task distinct from reviewer-assignment triggers", async () => {
    const beforeReview = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/review");

    const task = await server.waitForNewTask(
      beforeReview,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "SLASH_REVIEW",
      {
        until: ["PENDING", "RUNNING", "COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "enqueue"),
        pollMs: 2_000,
        label: "SLASH_REVIEW enqueue",
      },
    );
    expect(task.trigger).toBe("SLASH_REVIEW");

    const completed = await server.waitForTask(
      (t) => t.id === task.id,
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "SLASH_REVIEW completion" },
    );
    expect(completed.status).toBe("COMPLETED");

    // What a finished review must leave behind is its status note; inline
    // discussions only appear when the agent actually found something.
    // fake-codex always flags one issue, so mock mode can assert the inline
    // comment too — but a real agent that judges the diff clean correctly
    // posts no discussion at all (that is issue #31's behaviour), so
    // requiring one there would fail on a perfectly good review.
    await assertEventually(
      async () => {
        const notes = await gitlab.getMrNotes(mrIid);
        const hasStatusNote = notes.some((note) =>
          !note.system && note.body.includes("<!-- ci-agent:comment-kind=status trigger=SLASH_REVIEW -->"),
        );
        expect(hasStatusNote).toBe(true);
      },
      { attempts: 5, delayMs: 2_000, label: "SLASH_REVIEW status note present" },
    );

    await assertEventually(
      async () => {
        const discussions = await gitlab.getMrDiscussions(mrIid);
        const hasReviewNote = discussions.some((discussion) =>
          discussion.notes.some((note) => !note.system && note.body.includes(REVIEW_COMMENT_MARKER)),
        );
        expect(hasReviewNote).toBe(true);
      },
      { attempts: 5, delayMs: 2_000, label: "SLASH_REVIEW discussion present (mock fixture)" },
    );

    // reportStatus transitions COMPLETED -> PENDING -> SENDING -> REPORTED
    // asynchronously (finalTaskPatch/reportSuccessWithRetry,
    // apps/server/src/store.ts + worker.ts), including up to a 45s GitLab
    // writeback timeout (withReportWritebackTimeout, status-note.ts) plus
    // retry backoff. Widen the polling window well beyond that, and only
    // fail on a genuinely terminal failure state rather than any
    // in-flight status.
    await assertEventually(
      async () => {
        const refreshed = await server.getTask(task.id);
        expect(refreshed.reportStatus).not.toBe("FAILED_FINAL");
        expect(refreshed.reportStatus).toBe("REPORTED");
      },
      { attempts: 30, delayMs: 2_000, label: "SLASH_REVIEW reportStatus REPORTED" },
    );
  });

  it("a repeat `/review` while the first is still active is deduped to the same task", async () => {
    const beforeSecond = await server.snapshotTaskIds();
    // The first task from the previous case may already be terminal by the
    // time this runs; dedupe (makeTaskDedupeKey / findOrCreateTask,
    // apps/server/src/prisma-store.ts) only reuses tasks that are still
    // PENDING/RUNNING. If it has already completed, this second `/review`
    // legitimately creates a *new* SLASH_REVIEW task instead — both are
    // valid, so we only assert that at least one SLASH_REVIEW task exists
    // for this MR and that it settles.
    await gitlab.postMrNoteAsDriver(mrIid, "/review");

    const task = await server.waitForTask(
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "SLASH_REVIEW",
      {
        until: ["PENDING", "RUNNING", "COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "enqueue"),
        pollMs: 2_000,
        label: "repeat /review observation",
      },
    );
    expect(task.trigger).toBe("SLASH_REVIEW");
    void beforeSecond; // kept for readability/documentation of intent only

    // Leave no active SLASH_REVIEW behind. Slash tasks are created without a
    // headSha (apps/server/src/app.ts), so their dedupe key degrades to
    // "no-head" and *every* `/review` on this MR shares one key: an
    // still-PENDING/RUNNING task here would be silently reused by the next
    // case's `/review` instead of producing a new task.
    await server.waitForTask(
      (t) => t.id === task.id,
      {
        until: ANY_TERMINAL,
        failOn: ["FAILED", "FAILED_POLICY"],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 2_000,
        label: "repeat /review settle",
      },
    );
  });

  it("`/cancel` cancels an active task or is a no-op if it already completed (best-effort cancel)", async () => {
    // A dedicated MR (hard rule 2, docs/development/e2e-testing.md). On the
    // shared MR, the dedupe case above posts a second `/review` whose webhook
    // can land after that case has passed; this case then took that task for
    // its own and saw its own `/review`'s task appear after the
    // `beforeCancelExchange` snapshot, failing the absence check below
    // (e2e:mock jobs 2953172, 2955685). `/cancel` also closes the lifecycle
    // for good, which no other case should inherit.
    const { mrIid: cancelMrIid } = await seedMr("cancel");
    // NOTE: pushing a fresh head here would NOT defeat dedupe — slash-command
    // tasks are created with no headSha (apps/server/src/app.ts), so
    // dedupeHeadKey is the constant "no-head" (apps/server/src/store.ts) and
    // headSha plays no part in the slash dedupe key. Instead of a
    // timestamp-cursor predicate (which never matches when this `/review` is
    // deduped onto an earlier still-active task), snapshot the known
    // SLASH_REVIEW task ids and accept either a genuinely new task or the
    // reused active one.
    const beforeIds = await server.snapshotTaskIds({ mergeRequestIid: cancelMrIid, trigger: "SLASH_REVIEW" });

    await gitlab.postMrNoteAsDriver(cancelMrIid, "/review");

    const reviewTask = await server.waitForNewTask(
      beforeIds,
      (t) => t.mergeRequest?.iid === cancelMrIid && t.trigger === "SLASH_REVIEW",
      {
        until: ["PENDING", "RUNNING", "COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "enqueue"),
        pollMs: 1_000,
        label: "/cancel setup: SLASH_REVIEW enqueue",
      },
    ).catch(async (error: unknown) => {
      // Deduped onto an already-known task: fall back to the most recent
      // SLASH_REVIEW row for this MR, which is what `/cancel` will act on.
      const existing = await server.listTasks({ mergeRequestIid: cancelMrIid, trigger: "SLASH_REVIEW" });
      // Comparing two server-stamped createdAt values against each other is
      // safe (same clock); only createdAt-vs-runner-timestamp is skew-prone.
      const latest = existing.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
      if (!latest) throw error;
      return latest;
    });

    // Cursor for the idempotence assertion at the end of this case. It is
    // taken before the FIRST `/cancel`, not before the second, and that is
    // load-bearing rather than incidental.
    //
    // Slash tasks are created with no headSha, so dedupeHeadKey is the
    // constant "no-head" (apps/server/src/store.ts) and BOTH `/cancel` notes
    // share one dedupe key. tryCreateTaskUnlocked reuses any PENDING/RUNNING
    // row with that key. So if `/cancel` ever regressed into a task-creating
    // command, the first note would create the row and the second would fold
    // onto it — a cursor taken between the two notes would list that
    // wrongly-created row in `excludeIds` and filter out its own evidence.
    // Measured: with the cancel branch short-circuited, a between-the-notes
    // cursor reports 0 new tasks (false pass) whenever cancel #1's task is
    // still PENDING; this wider cursor reports >=1 in both drained and
    // undrained states.
    //
    // Widening only ever removes ids from `excludeIds`, so the assertion
    // becomes strictly stricter, never weaker. It does stretch the absence
    // window across the settle wait below; that is safe here because the
    // first `/cancel` closes the MR lifecycle, which short-circuits every
    // review-task reservation for this MR (see seedMr's doc comment).
    const beforeCancelExchange = await server.snapshotTaskIds({ mergeRequestIid: cancelMrIid });

    // Fire /cancel immediately; in mock mode fake-codex may have already
    // completed the task by now (narrow RUNNING window), so both outcomes
    // below are accepted as correct per the researcher checklist (item 4):
    // stale/late cancel -> {status:"ignored", reason:"stale_lifecycle_event"}
    // is a *lifecycle* concept though — /cancel operates at the MR-lifecycle
    // level (closeMergeRequestLifecycle cascades to cancelActiveMergeRequestTasks),
    // not per-task, so we assert on the task's resulting status rather than
    // the webhook response body (which this suite doesn't intercept
    // directly — it only observes effects via the operator API/GitLab).
    await gitlab.postMrNoteAsDriver(cancelMrIid, "/cancel");

    const settled = await server.waitForTask(
      (t) => t.id === reviewTask.id,
      {
        until: ANY_TERMINAL,
        // CANCELLED is itself in DEFAULT_FAIL_ON for waitForTask, which
        // would make it throw as "unexpected". Pass an explicit failOn that
        // excludes CANCELLED/SUPERSEDED since both are acceptable terminal
        // outcomes here.
        failOn: ["FAILED", "FAILED_POLICY"],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 2_000,
        label: "/cancel settle (best-effort)",
      },
    );
    expect(ANY_TERMINAL).toContain(settled.status);

    // `/cancel` on an MR whose lifecycle is already closed/has no active
    // tasks is idempotent (researcher checklist item 4/9): re-sending it
    // must not throw, error, or create a new task.
    //
    // NO POSITIVE SIGNAL EXISTS for a no-op `/cancel`, so R3's dwell
    // exception applies literally. Verified against the product rather than
    // assumed, by replaying this exact sequence in-process:
    //   - no command note: the cancel branch returns before writeCommandNote,
    //     and cancelActiveMergeRequestTasks filters to PENDING/RUNNING while
    //     `settled` is already terminal, so zero tasks flip and zero notes
    //     are emitted (measured 0 createMergeRequestNote calls).
    //   - the webhook's synchronous response does not discriminate: both
    //     `/cancel`s answer {"status":"cancelled"}, because
    //     closeMergeRequestLifecycle returns a CLOSED row on both the
    //     already-closed short-circuit and the fresh-close path, making
    //     `stale_lifecycle_event` unreachable for a second cancel. That also
    //     rules out a synthetic-webhook probe here: it would fail probe
    //     discipline #2 (same answer in both states), and a replayed
    //     `/cancel` is itself a mutation of the lifecycle it would measure.
    //   - audit events carry no taskId and have no MR-scoped route.
    //   - no task transitions, per the first bullet.
    // If an MR-scoped audit route is ever added, this dwell should become a
    // poll on it and drop to zero.
    //
    // Note the note POST returning proves only that GitLab stored the note,
    // not that our server consumed the hook — the dwell, not the POST, is
    // what covers delivery.
    const secondCancel = await gitlab.postMrNoteAsDriver(cancelMrIid, "/cancel");
    expect(secondCancel.body).toBe("/cancel");
    const newTasksAfterSecondCancel = await assertAfterSettle(
      WEBHOOK_SETTLE_MS,
      "GitLab must deliver the second /cancel note webhook and our handler must run to completion; only then is 'no new task' evidence of idempotence rather than of undelivered input",
      () => server.listTasks({ mergeRequestIid: cancelMrIid, excludeIds: beforeCancelExchange }),
    );
    expect(newTasksAfterSecondCancel).toHaveLength(0);
  });

  it(
    "pushing a new head while the previous review is still active converges without a stuck task",
    async () => {
      // Use a dedicated MR: it needs a reviewer assignment and an open
      // lifecycle of its own (see seedMr's doc comment).
      //
      // MR_UPDATED_REVIEW is only ever created for an MR that already has
      // the bot assigned as a reviewer (resolveAssignedReviewTask /
      // shouldQueryMergeRequestReviewers, apps/server/src/http/merge-request-review.ts)
      // — a bare push with no reviewer assignment never reaches that path.
      const { branchName: supersedeBranch, mrIid: supersedeMrIid } = await seedMr("supersede");
      const botUserId = await gitlab.botUserId(env.botUsername);
      await gitlab.setMrReviewers(supersedeMrIid, [botUserId]);
      await server.waitForTask(
        (t) => t.mergeRequest?.iid === supersedeMrIid && t.trigger === "MR_ASSIGNED_REVIEW",
        {
          until: ["PENDING", "RUNNING", "COMPLETED"],
          timeoutMs: taskTimeout(env.mode, "enqueue"),
          pollMs: 1_000,
          label: "supersede setup: initial MR_ASSIGNED_REVIEW enqueue",
        },
      );

      const beforeFirstPush = await server.snapshotTaskIds();
      await gitlab.commitFile({
        branch: supersedeBranch,
        filePath: REVIEW_TARGET_FILE,
        content: ["line one", "line two (supersede-1)", "line three (slash-commands e2e)", ""].join("\n"),
        commitMessage: "e2e: supersede scenario push #1",
        action: "update",
        // Driver-authored: a bot-authored update webhook is rejected by
        // shouldConsiderMergeRequestReviewTask before MR_UPDATED_REVIEW is
        // ever considered (packages/gitlab/src/webhook.ts).
        actor: "driver",
      });

      const firstReview = await server.waitForNewTask(
        beforeFirstPush,
        (t) =>
          t.mergeRequest?.iid === supersedeMrIid &&
          t.trigger === "MR_UPDATED_REVIEW",
        {
          until: ["PENDING", "RUNNING", "COMPLETED"],
          timeoutMs: taskTimeout(env.mode, "enqueue"),
          pollMs: 1_000,
          label: "supersede setup: first MR_UPDATED_REVIEW enqueue",
        },
      );

      // Push the second head immediately, without waiting for the first
      // review to reach RUNNING — in mock mode the window between
      // PENDING/RUNNING and COMPLETED is too narrow to synchronize on
      // reliably (fake-codex replies almost instantly). This is the
      // "enqueue then immediately push" strategy called out in the task
      // description.
      const beforeSecondPush = await server.snapshotTaskIds();
      const latestCommit = await gitlab.commitFile({
        branch: supersedeBranch,
        filePath: REVIEW_TARGET_FILE,
        content: ["line one", "line two (supersede-2, latest)", "line three (slash-commands e2e)", ""].join("\n"),
        commitMessage: "e2e: supersede scenario push #2 (latest head)",
        action: "update",
        actor: "driver",
      });

      // Wait on the latest head itself with the suite's completion budget.
      // A fixed 45s polling loop is too short when the previous review must
      // finish before the pending latest-head task can run.
      await server.waitForNewTask(
        beforeSecondPush,
        (t) =>
          t.mergeRequest?.iid === supersedeMrIid &&
          t.trigger === "MR_UPDATED_REVIEW" &&
          t.headSha === latestCommit.id,
        {
          until: ["COMPLETED"],
          failOn: ["FAILED", "FAILED_POLICY", "CANCELLED", "SUPERSEDED"],
          timeoutMs: taskTimeout(env.mode, "completion"),
          pollMs: 2_000,
          label: "supersede convergence: latest head reviewed",
        },
      );

      // Allowed set per the task description: either the first task was
      // SUPERSEDED (queued-but-not-started got preempted by the newer
      // head) or it ran to completion normally (fake-codex too fast to
      // preempt) — both are legitimate given the narrow mock-mode timing.
      const finalTasks = await server.listTasks({ mergeRequestIid: supersedeMrIid, excludeIds: beforeFirstPush });
      const reviewLikeTasks = finalTasks.filter(
        (t) => t.trigger === "MR_UPDATED_REVIEW" || t.trigger === "MR_ASSIGNED_REVIEW",
      );
      expect(reviewLikeTasks.length).toBeGreaterThan(0);
      expect(reviewLikeTasks.filter((t) => t.status === "PENDING" || t.status === "RUNNING")).toHaveLength(0);
      expect(reviewLikeTasks.every((t) => ["COMPLETED", "SUPERSEDED", "CANCELLED"].includes(t.status))).toBe(true);

      const firstTaskFinal = finalTasks.find((t) => t.id === firstReview.id);
      if (firstTaskFinal) {
        expect(["COMPLETED", "SUPERSEDED", "CANCELLED"]).toContain(firstTaskFinal.status);
      }
    },
  );
});
