// @covers webhook,worker,reporter
//
// End-to-end scenario: bot opens an MR, self-assigns as reviewer (triggers
// shouldConsiderBotSelfReviewTask, packages/gitlab/src/webhook.ts:207), the
// worker runs a review task, the reporter posts review discussion(s) back
// to the MR, then a follow-up push triggers a re-review.
//
// The closing case is a negative assertion and deliberately does NOT follow
// the negative.e2e.ts:335 shape (GitLab-side state=closed + dwell). That
// sibling's proxy proves GitLab processed the close, not that we did. Here a
// synthetic webhook replay gives a genuine SERVER-side positive signal, so
// R3's dwell exception does not apply and there is no dwell. See the call
// site for the inertness proof and the mutation matrix.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadE2eEnv, taskTimeout } from "./support/env.ts";
import { GitLabE2eClient } from "./support/gitlab.ts";
import { E2eServerClient } from "./support/server.ts";
import { cleanup, createManifest, trackBranch, trackMr, type RunManifest } from "./support/manifest.ts";
import { assertEventually } from "./support/retry.ts";
import { pollBudget } from "./support/budgets.ts";

// tests/e2e/fixtures/fake-agent/scenarios.mjs is created by a parallel
// PLAN-3 workstream (scenario-aware fake `codex`). Import its constants so
// this scenario's diff/assertions line up with what fake-codex actually
// emits in mock mode; fall back to local literals if that module isn't
// present yet so this file still type-checks/parses standalone.
// TODO(PLAN-3 integration): once tests/e2e/fixtures/fake-agent/scenarios.mjs
// is confirmed stable, drop the fallback constants below.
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


describe("mr-review e2e", () => {
  let manifest: RunManifest;
  let branchName: string;
  let mrIid: number;
  let tasksBeforeRun: ReadonlySet<string>;

  beforeAll(async () => {
    manifest = createManifest(env.projectId);
    tasksBeforeRun = await server.snapshotTaskIds();
    branchName = `e2e/mr-review-${manifest.runId}`;

    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);

    await gitlab.commitFile({
      branch: branchName,
      filePath: REVIEW_TARGET_FILE,
      content: [
        "line one",
        "line two",
        "line three (this is the reviewed line)",
        "",
      ].join("\n"),
      commitMessage: "e2e: seed review target file",
    });

    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E MR review scenario (${manifest.runId})`,
      description: "Created by tests/e2e/mr-review.e2e.ts. Safe to close/delete automatically.",
    });
    mrIid = mr.iid;
    trackMr(manifest, mrIid);
  });

  afterAll(async () => {
    const result = await cleanup(manifest, gitlab);
    if (!result.ok) {
      // eslint-disable-next-line no-console
      console.error("mr-review e2e cleanup had errors:", result.errors);
    }
  });

  it("triggers a review task when the bot self-assigns as reviewer", async () => {
    const botUserId = await gitlab.botUserId(env.botUsername);
    await gitlab.setMrReviewers(mrIid, [botUserId]);

    await server.waitForTask(
      (task) => task.mergeRequest?.iid === mrIid && task.trigger === "MR_ASSIGNED_REVIEW",
      {
        until: ["PENDING", "RUNNING", "COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "enqueue"),
        pollMs: 2_000,
        label: "MR_ASSIGNED_REVIEW enqueue",
      },
    ).catch((error) => {
      throw new Error(
        `reviewer payload 未触发 review 任务入队 (MR iid=${mrIid}): ${error instanceof Error ? error.message : error}`,
      );
    });
  });

  it("completes the review task and reports it back to the MR", async () => {
    const completed = await server.waitForNewTask(
      tasksBeforeRun,
      (task) =>
        task.mergeRequest?.iid === mrIid &&
        task.trigger === "MR_ASSIGNED_REVIEW",
      {
        until: ["COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 3_000,
        label: "MR_ASSIGNED_REVIEW completion",
      },
    );
    expect(completed.status).toBe("COMPLETED");

    await assertEventually(
      async () => {
        const discussions = await gitlab.getMrDiscussions(mrIid);
        const hasReviewNote = discussions.some((discussion) =>
          discussion.notes.some((note) => !note.system),
        );
        expect(hasReviewNote).toBe(true);
        const hasFixtureMarker = discussions.some((discussion) =>
          discussion.notes.some((note) => note.body.includes(REVIEW_COMMENT_MARKER)),
        );
        expect(hasFixtureMarker).toBe(true);
      },
      { attempts: 5, delayMs: 2_000, label: "MR review discussion present" },
    );

    // wait for the task's reportStatus to settle to REPORTED, polling the
    // task itself since /api/tasks doesn't filter on reportStatus.
    //
    // Budgeted by mechanism, not by attempt count: REPORTED is written by
    // markReportReportedSafely only after two serial server budgets
    // (FUNNEL_PERSIST_TIMEOUT_MS then REPORT_WRITEBACK_TIMEOUT_MS) that
    // together allow 50s. See "reportWriteback" in support/budgets.ts.
    // FAILED_FINAL is asserted against separately so a terminal writeback
    // failure fails fast and distinctly instead of burning the whole budget.
    await assertEventually(
      async () => {
        const task = await server.getTask(completed.id);
        expect(task.reportStatus).not.toBe("FAILED_FINAL");
        expect(task.reportStatus).toBe("REPORTED");
      },
      { ...pollBudget(env.mode, "reportWriteback"), label: "review task reportStatus REPORTED" },
    );

    // The review extraction funnel (#55) is persisted by the worker right
    // after reportSuccess and before reportStatus flips to REPORTED
    // (apps/server/src/worker.ts reportSuccess -> updateTask), so by this
    // point it must be present on the task for any review that reached
    // writeReviewDiscussions.
    const reported = await server.getTask(completed.id);
    const funnel = reported.reviewExtractionFunnel;
    expect(funnel).toBeDefined();
    if (funnel) {
      expect(funnel.parsedBlocks).toBeLessThanOrEqual(funnel.candidateBlocks);
      // fake-codex emits exactly one fenced ```json block containing one
      // review comment (tests/e2e/fixtures/fake-agent/fake-codex), so the
      // funnel counts are deterministic. A candidateBlocks > parsedBlocks
      // gap here would mean the extractor silently dropped the block.
      expect(funnel.candidateBlocks).toBe(1);
      expect(funnel.parsedBlocks).toBe(1);
      expect(funnel.extractedComments).toBe(1);
    }
  });

  it(
    "re-reviews on a follow-up push",
    async () => {
      const beforeSecondPush = await server.snapshotTaskIds();
      await gitlab.commitFile({
        branch: branchName,
        filePath: REVIEW_TARGET_FILE,
        content: [
          "line one",
          "line two (updated)",
          "line three (this is the reviewed line)",
          "line four (new)",
          "",
        ].join("\n"),
        commitMessage: "e2e: follow-up push to trigger re-review",
        action: "update",
        // Must be the driver, not the bot: a bot-authored merge_request
        // update webhook is rejected by shouldConsiderMergeRequestReviewTask
        // (packages/gitlab/src/webhook.ts) before the MR_UPDATED_REVIEW
        // branch in apps/server/src/http/merge-request-review.ts is ever evaluated, so a
        // bot push silently produces no re-review task at all.
        actor: "driver",
      });

      const updated = await server.waitForNewTask(
        beforeSecondPush,
        (task) =>
          task.mergeRequest?.iid === mrIid &&
          task.trigger === "MR_UPDATED_REVIEW",
        {
          until: ["COMPLETED"],
          timeoutMs: taskTimeout(env.mode, "completion"),
          pollMs: 2_000,
          label: "MR_UPDATED_REVIEW completion",
        },
      );
      expect(updated.status).toBe("COMPLETED");
    },
  );

  it("stops producing new tasks once the MR is closed", async () => {
    // The head every review in this file has already been driven to
    // COMPLETED against. Resolved BEFORE the close so it describes the MR as
    // the earlier cases left it; the probe below depends on it.
    const headSha = (await gitlab.getMrCommits(mrIid))[0]?.id;
    expect(headSha).toBeTruthy();

    await gitlab.closeMr(mrIid);

    // ---- PHASE 1: synchronize on a SERVER-SIDE positive signal ----
    //
    // `closeMr` returns as soon as GitLab accepts the REST write. What
    // actually stops task creation is OUR lifecycle row flipping to CLOSED,
    // which happens only once GitLab delivers the close webhook to
    // app.ts:430. Those are two machines with two clocks. GitLab-side
    // `state === "closed"` — what the negative.e2e.ts:335 sibling polls —
    // proves GitLab processed the close, NOT that we did, so anchoring an
    // absence assertion on it leaves a window in which the code under test
    // may never have run.
    //
    // No REST route exposes the lifecycle row: checked against every
    // registered route in apps/server/src/app.ts + http/artifacts-api.ts, none
    // reads getMergeRequestLifecycle. (The comment this replaces claimed
    // "only /api/tasks and /api/approvals" — stale in its inventory, right in
    // its conclusion.) The close writes nothing else observable here either:
    // its one API-visible effect, cancelActiveMergeRequestTasks, filters to
    // PENDING/RUNNING (apps/server/src/store.ts:1250
    // listActiveMergeRequestTasks) and every task for this MR is already
    // COMPLETED by now, so it cancels nothing.
    //
    // So we MANUFACTURE the signal rather than proxy it. Replaying a
    // synthetic merge_request payload — the same bot-self-assigns-reviewer
    // shape case 1 used — makes the handler answer SYNCHRONOUSLY out of its
    // own store. R3 names "webhook 的同步 HTTP 响应" as a valid positive
    // signal, and unlike GitLab's `state` field this one reads OUR state.
    // That is why this case needs no dwell at all.
    //
    // The probe is inert in BOTH lifecycle states, so polling it cannot
    // create the task we are about to assert against — verified by executing
    // the real InMemoryStore against a bot-authored MR with the bot as
    // reviewer (the fixture shape beforeAll builds):
    //   OPEN   -> {"reason":"head_sha_already_reviewed"}      tasks 1 -> 1
    //   CLOSED -> {"reason":"merge_request_lifecycle_closed"} tasks 1 -> 1
    // The OPEN branch is reserveMergeRequestReviewTask's head guard
    // (apps/server/src/store.ts:799 hasCompletedReviewForHead), reached
    // because a COMPLETED review for this exact head
    // and generation already exists; the CLOSED branch is the earlier
    // `merge_request_closed` guard (apps/server/src/store.ts:784), surfaced by
    // queueAssignedMergeRequestReview in
    // apps/server/src/http/merge-request-review.ts. The two reasons differ, which is exactly what makes
    // this a discriminating signal rather than a bare 200.
    //
    // `updated_at`/`created_at` are omitted ON PURPOSE:
    // lifecycleEventTimeFromPayload then returns undefined, which makes
    // lifecycleRowForReservation (prisma-store.ts:3279) return null for a
    // CLOSED row instead of REOPENING it at generation+1. A probe that could
    // reopen the lifecycle would destroy the very state it measures.
    const probe = {
      object_kind: "merge_request",
      user: { username: env.botUsername },
      project: { id: env.projectId, path_with_namespace: await gitlab.pathWithNamespace() },
      object_attributes: {
        iid: mrIid,
        title: `E2E MR review scenario (${manifest.runId})`,
        state: "opened",
        action: "update",
        source_branch: branchName,
        target_branch: await gitlab.defaultBranch(),
        last_commit: { id: headSha },
      },
      changes: { reviewers: { previous: [], current: [{ username: env.botUsername }] } },
    };

    const probeOnce = async () => {
      const response = await fetch(`${env.baseUrl}/gitlab/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(env.webhookSecret ? { "X-Gitlab-Token": env.webhookSecret } : {}),
        },
        body: JSON.stringify(probe),
      });
      return { status: response.status, body: await response.json() };
    };

    // Pre-flight, NOT retried. A payload-shape rejection (400 from
    // validateMergeRequestProjectRefs) or a secret mismatch (401) would
    // otherwise fail identically to a lifecycle that never closed, and the
    // poll's message would blame the lifecycle. Assert the transport first so
    // the two failures stay distinguishable.
    expect((await probeOnce()).status).toBe(200);

    await assertEventually(
      async () => {
        // The assertion that means "the SERVER has processed the close" —
        // not "GitLab has".
        expect((await probeOnce()).body).toMatchObject({ reason: "merge_request_lifecycle_closed" });
      },
      { ...pollBudget(env.mode, "remoteState"), label: "server lifecycle CLOSED for this MR" },
    );

    // ---- PHASE 2: provoke, then assert absence ----
    //
    // Cursor AFTER the confirmed close and BEFORE the stimulus. Taking it
    // after `closeMr` (as this case used to) folded any task the close itself
    // wrongly produced into the exclude set — the very row the assertion
    // exists to catch was filtered out of it, a false PASS by ordering.
    const beforeCommand = await server.snapshotTaskIds();

    // Without a post-close stimulus this assertion cannot fail: no trigger
    // path creates a task from a close webhook, so "no new task" holds even
    // with every lifecycle guard deleted. `/review` is the trigger this file
    // is about; on an OPEN lifecycle it enqueues a SLASH_REVIEW task
    // (app.ts:697 tryCreateTask, reached only past the CLOSED guard at
    // app.ts:690-692). A driver note is also the one post-close delivery this
    // suite already depends on — negative.e2e.ts:351 rests on GitLab
    // delivering note webhooks for closed MRs.
    const note = await gitlab.postMrNoteAsDriver(mrIid, "/review");
    expect(note.body).toBe("/review");

    // D-17: the ignored `/review` is now answered on the MR with the reason
    // (apps/server/src/http/closed-lifecycle-reply.ts; GitLab's live MR is
    // closed, so the reason is "已关闭"). That note is the server's positive
    // signal that this delivery was handled, before the absence below.
    await assertEventually(
      async () => {
        const notes = await gitlab.getMrNotes(mrIid);
        expect(notes.some((n) =>
          n.author.username === env.botUsername && n.body.includes("`/review` 未执行") && n.body.includes("这个 MR 已关闭"),
        )).toBe(true);
      },
      { ...pollBudget(env.mode, "remoteNote"), label: "bot explains the ignored /review on the closed MR" },
    );

    // Phase 1 established the server is CLOSED, so this note's own delivery
    // is the only thing outstanding — and a note webhook that DID wrongly
    // create a task would create it before /api/tasks could report otherwise.
    // Mutation matrix, run in-process against createServerApp +
    // InMemoryStore (both phases asserted; guard restored after each):
    //   guard intact                    P1 GREEN  P2 GREEN  new tasks 0
    //   app.ts:690 CLOSED guard removed P1 GREEN  P2 RED    new tasks 1
    //   app.ts:430 close handler removed P1 RED   P2 RED    new tasks 1
    //   apps/server/src/store.ts:784 reserve guard removed  P1 RED P2 GREEN  new tasks 0
    // The two phases are complementary: neither alone catches all three.
    const tasksAfterClose = await server.listTasks({ mergeRequestIid: mrIid, excludeIds: beforeCommand });
    expect(tasksAfterClose).toHaveLength(0);

    // Same premise check as the sibling in tests/e2e/negative.e2e.ts, and for
    // the same reason: "no new tasks" only means "the CLOSED guards held" if
    // the row was still closed when it was counted. A post-close merge_request
    // delivery whose `updated_at` beats `closedAt` reopens the row at
    // generation+1 (lifecycleForReservation in apps/server/src/store.ts), after
    // which every producer passes honestly and this zero reports nothing.
    //
    // Ordered AFTER the count, so a genuine guard leak always speaks first and
    // is never misattributed to a reopen. Reading after the count also means
    // the probe cannot inflate the set just asserted — see the read-order note
    // on the sibling for the new-head case where that matters.
    //
    // This case has no dwell, so its exposure is smaller than the sibling's —
    // but it is not zero, and it was previously silent.
    const lifecycleAfter = (await probeOnce()).body as { reason?: string };
    expect(
      lifecycleAfter.reason === "merge_request_lifecycle_closed",
      "the lifecycle did not stay CLOSED across the stimulus, so the zero above proves " +
        "nothing about the CLOSED guards. " +
        `Probe answered ${JSON.stringify(lifecycleAfter.reason ?? lifecycleAfter)}.`,
    ).toBe(true);
  });

  // ---- D-17: remove the bot from reviewers, add it back -------------------
  //
  // docs/design/debt-list.md D-17: GitLab does not touch the MR's
  // `updated_at` for a reviewer change, so the removal (which closes the
  // lifecycle) and the re-add carried the same timestamp and the re-add never
  // reopened it. The server now judges both by GitLab's live MR
  // (liveBotReviewAssignment, apps/server/src/http/merge-request-review.ts).
  //
  // R2: its own MR, since the cases above close theirs. R4: the bot sets its
  // own reviewers, the shouldConsiderBotSelfReviewTask door. R1: task id
  // snapshots only. R3: the re-add waits for a server-side positive signal
  // that the removal closed the lifecycle (a synthetic probe, below), because
  // a re-add handled before the removal is, to the server, the same as a
  // redelivered assignment and does not rerun a reviewed head. Split in two
  // cases so each stays within one `completion` budget (30 s probe + 120 s
  // completion < 180 s).
  let readdMrIid: number;
  let readdBranch: string;
  let readdFirstReview: { id: string; headSha?: string };

  it("D-17: reviews a fresh MR the bot self-assigns as reviewer", async () => {
    readdBranch = `e2e/mr-review-readd-${manifest.runId}`;
    await gitlab.createBranch(readdBranch);
    trackBranch(manifest, readdBranch);
    await gitlab.commitFile({
      branch: readdBranch,
      filePath: REVIEW_TARGET_FILE,
      content: ["line one", "line two", "line three (reviewer re-add)", ""].join("\n"),
      commitMessage: "e2e: seed reviewer re-add target file",
    });
    const mr = await gitlab.createMr({
      sourceBranch: readdBranch,
      title: `E2E MR reviewer re-add scenario (${manifest.runId})`,
      description: "Created by tests/e2e/mr-review.e2e.ts. Safe to close/delete automatically.",
    });
    readdMrIid = mr.iid;
    trackMr(manifest, readdMrIid);

    const before = await server.snapshotTaskIds({ mergeRequestIid: readdMrIid });
    await gitlab.setMrReviewers(readdMrIid, [await gitlab.botUserId(env.botUsername)]);
    const first = await server.waitForNewTask(
      before,
      (task) => task.mergeRequest?.iid === readdMrIid && task.trigger === "MR_ASSIGNED_REVIEW",
      {
        until: ["COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 3_000,
        label: "D-17 first MR_ASSIGNED_REVIEW completion",
      },
    );
    expect(first.headSha).toBeTruthy();
    readdFirstReview = { id: first.id, headSha: first.headSha };
  });

  it("D-17: reviews the same head again after the bot is removed and re-added as reviewer", async () => {
    expect(readdFirstReview, "the previous case did not complete the first review").toBeDefined();
    const botUserId = await gitlab.botUserId(env.botUsername);
    const before = await server.snapshotTaskIds({ mergeRequestIid: readdMrIid });

    await gitlab.setMrReviewers(readdMrIid, []);

    // Probe: a synthetic "bot added as reviewer" delivery from a non-bot actor,
    // pinned to the reviewed head, without `updated_at`. Inert in both states:
    //   OPEN   -> {"reason":"head_sha_already_reviewed"} (reviewed head, not a re-request)
    //   CLOSED -> {"reason":"merge_request_lifecycle_closed"} (GitLab's live MR no
    //             longer lists the bot, so queueAssignedMergeRequestReview keeps it closed)
    const probe = {
      object_kind: "merge_request",
      user: { username: "e2e-readd-probe" },
      project: { id: env.projectId, path_with_namespace: await gitlab.pathWithNamespace() },
      object_attributes: {
        iid: readdMrIid,
        title: `E2E MR reviewer re-add scenario (${manifest.runId})`,
        state: "opened",
        action: "update",
        source_branch: readdBranch,
        target_branch: await gitlab.defaultBranch(),
        last_commit: { id: readdFirstReview.headSha },
      },
      changes: { reviewers: { previous: [], current: [{ username: env.botUsername }] } },
    };
    const probeOnce = async () => {
      const response = await fetch(`${env.baseUrl}/gitlab/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(env.webhookSecret ? { "X-Gitlab-Token": env.webhookSecret } : {}),
        },
        body: JSON.stringify(probe),
      });
      return { status: response.status, body: await response.json() as { reason?: string } };
    };
    expect((await probeOnce()).status).toBe(200);
    await assertEventually(
      async () => {
        expect((await probeOnce()).body).toMatchObject({ reason: "merge_request_lifecycle_closed" });
      },
      { ...pollBudget(env.mode, "remoteState"), label: "D-17 server lifecycle CLOSED after the bot's removal" },
    );

    await gitlab.setMrReviewers(readdMrIid, [botUserId]);

    const again = await server.waitForNewTask(
      before,
      (task) => task.mergeRequest?.iid === readdMrIid && task.trigger === "MR_ASSIGNED_REVIEW",
      {
        until: ["COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 3_000,
        label: "D-17 MR_ASSIGNED_REVIEW after reviewer re-add",
      },
    ).catch((error) => {
      throw new Error(
        `移除再加回机器人评审人后没有重新评审 (MR iid=${readdMrIid})，D-17 回归: ${error instanceof Error ? error.message : error}`,
      );
    });
    expect(again.id).not.toBe(readdFirstReview.id);
    expect(again.headSha).toBe(readdFirstReview.headSha);
  });
});
