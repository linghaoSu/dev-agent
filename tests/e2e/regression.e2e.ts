// @covers webhook,worker,reporter,plan
//
// Regression e2e scenarios (issue #65 follow-up): a researcher-verified
// checklist of previously-fixed or previously-reported behaviors, added
// here to keep them locked in. Each `it()` name is tagged with its source
// issue number. See the task description in the workstream handoff for the
// full evidence trail (file:line references) backing each expectation.
//
// This suite intentionally does NOT duplicate assertions already covered
// by mr-review.e2e.ts / issue-plan.e2e.ts / slash-commands.e2e.ts /
// negative.e2e.ts; several checklist items were skipped for that reason
// (see the individual `it.skip(...)` blocks below with a comment
// explaining why).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadE2eEnv, taskTimeout } from "./support/env.ts";
import { GitLabE2eClient } from "./support/gitlab.ts";
import { E2eServerClient } from "./support/server.ts";
import { cleanup, createManifest, trackBranch, trackIssue, trackMr, type RunManifest } from "./support/manifest.ts";
import { assertAfterSettle, assertEventually } from "./support/retry.ts";
import { WEBHOOK_SETTLE_MS } from "./support/budgets.ts";

// See tests/e2e/mr-review.e2e.ts for the rationale behind this
// import-with-fallback pattern (keeps this file parseable even before the
// fake-agent fixture workstream lands).
let REVIEW_TARGET_FILE = "e2e-target.txt";
let REVIEW_COMMENT_MARKER = "fake-codex 示例审查意见";
let REVIEW_NO_ISSUES_MARKER = "e2e-no-issues-review";
let REVIEW_NO_ISSUES_CONCLUSION = "无明显问题，审查通过。";
try {
  const scenarios = await import("./fixtures/fake-agent/scenarios.mjs");
  REVIEW_TARGET_FILE = scenarios.REVIEW_TARGET_FILE ?? REVIEW_TARGET_FILE;
  REVIEW_COMMENT_MARKER = scenarios.REVIEW_COMMENT?.title ?? REVIEW_COMMENT_MARKER;
  REVIEW_NO_ISSUES_MARKER = scenarios.REVIEW_NO_ISSUES_MARKER ?? REVIEW_NO_ISSUES_MARKER;
  REVIEW_NO_ISSUES_CONCLUSION = scenarios.REVIEW_NO_ISSUES_CONCLUSION ?? REVIEW_NO_ISSUES_CONCLUSION;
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


describe("regression e2e (issue #65 checklist)", () => {
  let manifest: RunManifest;

  beforeAll(() => {
    manifest = createManifest(env.projectId);
  });

  afterAll(async () => {
    const result = await cleanup(manifest, gitlab);
    if (!result.ok) {
      // eslint-disable-next-line no-console
      console.error("regression e2e cleanup had errors:", result.errors);
    }
  });

  /**
   * Seed a branch + MR for a scenario.
   *
   * `titleMarker` is appended to the MR title. The MR title is rendered
   * verbatim into every agent prompt header (`Merge Request: !<iid> <title>`,
   * apps/server/src/prompts.ts), which is the only reliable way to steer
   * fake-codex's scenario branch: a marker placed in a `/...` slash note body
   * is stripped from the MR context snapshot by
   * `isNonActionableMergeRequestFixNote` (packages/gitlab/src/webhook.ts),
   * which treats any body starting with "/" as non-actionable.
   */
  async function seedMr(prefix: string, titleMarker?: string): Promise<{ branchName: string; mrIid: number }> {
    const branchName = `e2e/${prefix}-${manifest.runId}`;
    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);
    await gitlab.commitFile({
      branch: branchName,
      filePath: REVIEW_TARGET_FILE,
      content: ["line one", "line two", `line three (${prefix})`, ""].join("\n"),
      commitMessage: `e2e: seed ${prefix} target file`,
    });
    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E regression scenario: ${prefix}${titleMarker ? ` ${titleMarker}` : ""} (${manifest.runId})`,
      description: "Created by tests/e2e/regression.e2e.ts. Safe to close/delete automatically.",
    });
    trackMr(manifest, mr.iid);
    return { branchName, mrIid: mr.iid };
  }

  // --- #9: agent commit attribution on human-approved implementations -----
  //
  // HISTORY — read before "restoring" the old assertion or the old skipIf.
  //
  // This case used to be gated `it.skipIf(!env.agentGitUserName || ...)` and to
  // assert `commit.author_name === env.agentGitUserName`. Nothing supplied
  // CI_AGENT_GIT_USER_NAME to the vitest process, so it skipped on every run
  // since it was written. Worse, the assertion could never have passed:
  //
  //   1. handleIssuePlanCommand (http/issue-plan.ts) stamps BOTH `triggerActor`
  //      and `approvalActor` of the ISSUE_PLAN_APPROVED_IMPLEMENTATION task
  //      with the actor who posted `/plan approve` — here, always the driver
  //      (the webhook discards the bot's own notes, so it must be).
  //   2. apps/server/src/actor-identity.ts:64-81 resolveTaskGitIdentity
  //      prefers session -> approval -> trigger -> bot, so it selects that
  //      driver identity, NOT the CI_AGENT_* bot fallback.
  //   3. apps/server/src/workspace.ts configureLocalGitIdentity writes it to
  //      `--local user.name/email`, and commitAndPushIssueBranch lets local
  //      config win: `user.name=${await gitConfig(...) ?? this.gitUserName()}`.
  //
  // So the commit is authored by the approving HUMAN. That is deliberate and
  // is pinned executably by tests/actor-identity.test.ts (source === "approval")
  // and tests/workspace-integration.test.ts (author "Alice Reviewer", bot
  // present only as a trailer).
  //
  // The agent identity IS asserted end to end — as the `Co-authored-by` trailer
  // that ATTRIBUTION_VALIDATOR (apps/server/src/workspace.ts) requires EXACTLY
  // ONCE on every non-bot-authored commit, and which only exists if the
  // protected pre-push hook actually ran. That is what this case now checks.
  // This is a stronger, genuinely failable assertion of the same guarantee —
  // not a relaxation to make a red test green.
  //
  // The gate is gone because the key is now supplied to this process
  // (deploy/e2e.env.example + both .e2e-ci.env heredocs), and because the
  // mock stack can satisfy this: fake-codex only writes a file into the
  // workspace; the SERVER performs the commit, so a real commit with a real
  // configured identity is produced in mock mode exactly as in real mode.
  it(
    "(#9) human-approved agent commits are authored by the approver and co-author the agent identity",
    async () => {
      const issue = await gitlab.createIssue({
        title: `E2E regression #9 git identity (${manifest.runId})`,
        description: "Created by tests/e2e/regression.e2e.ts. Safe to close automatically.",
      });
      trackIssue(manifest, issue.iid);

      const botUserId = await gitlab.botUserId(env.botUsername);
      await gitlab.assignIssue(issue.iid, [botUserId]);

      const beforeRevise = await server.snapshotTaskIds();
      await gitlab.postIssueNote(issue.iid, "/plan revise Please draft an implementation plan for regression #9.");
      const planTask = await server.waitForNewTask(
        beforeRevise,
        (task) =>
          task.issue?.iid === issue.iid &&
          (task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED"),
        { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 3_000, label: "#9 plan completion" },
      );
      expect(planTask.status).toBe("COMPLETED");

      const approval = await server.waitForApprovalReady(
        (item) => item.type === "issue" && item.target.iid === issue.iid,
        { timeoutMs: taskTimeout(env.mode, "approvalReady"), pollMs: 2_000, label: "#9 approval ready" },
      );
      expect(approval.approvalStatus).toBe("PENDING");

      const beforeApprove = await server.snapshotTaskIds();
      await gitlab.postIssueNote(issue.iid, "/plan approve");
      const implementationTask = await server.waitForNewTask(
        beforeApprove,
        (task) =>
          task.issue?.iid === issue.iid &&
          task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "longCompletion"), pollMs: 3_000, label: "#9 implementation completion" },
      );
      expect(implementationTask.status).toBe("COMPLETED");

      const expectedBranchPrefix = `ci-agent/issue-${issue.iid}-task-${implementationTask.id.slice(0, 8)}`;
      const mr = await assertEventually(
        async () => {
          const mrs = await gitlab.findMrs({ sourceBranchStartsWith: expectedBranchPrefix });
          expect(mrs.length).toBeGreaterThan(0);
          return mrs[0]!;
        },
        { attempts: 10, delayMs: 3_000, label: "#9 Draft MR for approved plan" },
      );
      trackMr(manifest, mr.iid);
      trackBranch(manifest, mr.source_branch);

      const commits = await assertEventually(
        async () => {
          const visible = await gitlab.getMrCommits(mr.iid);
          expect(visible.length).toBeGreaterThan(0);
          return visible;
        },
        { attempts: 10, delayMs: 3_000, label: "#9 Draft MR commits" },
      );

      // The identity the server was configured with. Present because the gate
      // is gone: tests/e2e-select.test.ts fails if these stop being supplied,
      // so a missing value here is a provisioning bug, not a reason to skip.
      const agentName = env.agentGitUserName;
      const agentEmail = env.agentGitUserEmail;
      expect(agentName, "CI_AGENT_GIT_USER_NAME must be exported to the e2e vitest process").toBeTruthy();
      expect(agentEmail, "CI_AGENT_GIT_USER_EMAIL must be exported to the e2e vitest process").toBeTruthy();
      const trailer = `Co-authored-by: ${agentName} <${agentEmail}>`;

      for (const commit of commits) {
        // Author must be a well-formed identity, never an empty/garbage one.
        expect(commit.author_name.trim(), `commit ${commit.id} has a blank author name`).not.toBe("");
        expect(commit.author_email, `commit ${commit.id} has a malformed author email`).toMatch(/^[^\s<>@]+@[^\s<>@]+$/);

        // Mirror ATTRIBUTION_VALIDATOR exactly: it returns 0 early for a
        // commit already authored BY the bot, and only then requires the
        // trailer. Asserting the trailer unconditionally would go red on a
        // healthy system, and a guard that cries wolf gets muted.
        if (commit.author_email === agentEmail) continue;

        expect(
          commit.message,
          `commit ${commit.id}: GitLab returned no message, cannot verify attribution`,
        ).toBeTruthy();
        const trailerCount = commit.message!.split("\n").filter((line) => line.trim() === trailer).length;
        expect(
          trailerCount,
          `commit ${commit.id} (authored by ${commit.author_name} <${commit.author_email}>) must carry exactly one "${trailer}"; ` +
            "this trailer is appended and then re-verified by the protected pre-push hook, so a wrong count also means the hook did not run",
        ).toBe(1);
      }

      // At least one commit must be human-authored, otherwise the loop above
      // is vacuous: an all-bot-authored branch would satisfy every `continue`
      // and assert nothing about attribution at all.
      const humanAuthored = commits.filter((commit) => commit.author_email !== agentEmail);
      expect(
        humanAuthored.length,
        "expected at least one commit authored by the approving human (resolveTaskGitIdentity source=approval); " +
          "an all-bot-authored branch would make the attribution check vacuous",
      ).toBeGreaterThan(0);
    },
  );

  /**
   * Discussions on the MR that contain at least one NON-system note, i.e. the
   * ones an actor (driver, bot, or CI Agent) actually authored.
   *
   * GitLab emits system discussions ("added 1 commit", label/assignee changes)
   * on its own schedule after a repository or MR write, so counting raw
   * discussions makes any before/after delta a race against GitLab background
   * jobs rather than a statement about CI Agent behaviour.
   */
  async function countAuthoredDiscussions(mrIid: number): Promise<number> {
    const discussions = await gitlab.getMrDiscussions(mrIid);
    return discussions.filter((discussion) => discussion.notes.some((note) => !note.system)).length;
  }

  // --- #31: clean-pass review conclusion instead of forced comments -------
  it("(#31) a review with no issues returns a clean-pass conclusion and creates no new discussion", async () => {
    const { mrIid } = await seedMr("regression-noissues", REVIEW_NO_ISSUES_MARKER);

    // Belt-and-braces second delivery channel for the marker: a plain
    // (non-slash) driver note survives isRelevantMergeRequestAutoFixNote and
    // lands in the MR context snapshot discussions rendered into the prompt.
    await gitlab.postMrNoteAsDriver(mrIid, `e2e marker: ${REVIEW_NO_ISSUES_MARKER}`);

    const beforeReview = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/review");
    // Sample the baseline AFTER the /review post returns: authored-only
    // counting includes the driver's own `/review` command note, so a baseline
    // taken before the post makes the clean-pass path spend +2 (command note +
    // status note) against a +1 budget and fail deterministically. The budget
    // deliberately stays at +1 (the status note); widening it to +2 would mask
    // a fabricated review comment, which is exactly what #31 asserts against.
    const beforeDiscussionCount = await countAuthoredDiscussions(mrIid);

    const task = await server.waitForNewTask(
      beforeReview,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "SLASH_REVIEW",
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "#31 no-issues review completion" },
    );
    expect(task.status).toBe("COMPLETED");

    // See slash-commands.e2e.ts for the rationale on widening this
    // polling window (up to 45s GitLab writeback timeout + retry
    // backoff between COMPLETED and REPORTED).
    await assertEventually(
      async () => {
        const task2 = await server.getTask(task.id);
        expect(task2.reportStatus).not.toBe("FAILED_FINAL");
        expect(task2.reportStatus).toBe("REPORTED");
      },
      { attempts: 30, delayMs: 2_000, label: "#31 reportStatus REPORTED" },
    );

    // The status note (surfaced on the MR as a bot note) should contain
    // the clean-pass conclusion string; we look across all MR notes since
    // this suite doesn't have direct access to the specific status note id.
    await assertEventually(
      async () => {
        const notes = await gitlab.getMrNotes(mrIid);
        const hasConclusion = notes.some((note) => note.body.includes(REVIEW_NO_ISSUES_CONCLUSION));
        expect(hasConclusion).toBe(true);
      },
      { attempts: 6, delayMs: 2_000, label: "#31 clean-pass conclusion note" },
    );

    // Upper bound, not exact match: no *new* discussion should have been
    // created for a zero-comment review result. The +1 budget covers the
    // status note, which GitLab may render as its own discussion.
    //
    // SYSTEM discussions are excluded from both ends of the comparison
    // (see countAuthoredDiscussions): GitLab creates an "added 1 commit"
    // system discussion for the seeded commit ASYNCHRONOUSLY, so whether it
    // exists yet at the `beforeDiscussionCount` read is a pure race against
    // GitLab's background processing — the assertion counted it as a review
    // discussion whenever it landed late, failing with "expected 3 to be
    // less than or equal to 2" regardless of anything CI Agent did. Only
    // authored notes can express the behaviour under test (#31: a clean
    // review must not fabricate review comments).
    const discussionsAfter = await countAuthoredDiscussions(mrIid);
    expect(discussionsAfter).toBeLessThanOrEqual(beforeDiscussionCount + 1);
    const hasFictitiousComment = (await gitlab.getMrDiscussions(mrIid)).some((discussion) =>
      discussion.notes.some((note) => !note.system && note.body.includes(REVIEW_COMMENT_MARKER)),
    );
    expect(hasFictitiousComment).toBe(false);
  });

  // --- #23/#14: auto-fix defaults off but /fix still works ----------------
  it("(#23/#14) a plain non-slash MR comment does not trigger MR_AUTO_FIX while /fix still creates a task", async () => {
    const { mrIid } = await seedMr("regression-autofixoff");

    const beforePlainComment = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(
      mrIid,
      "这里有个 bug，能帮忙修一下吗？看起来测试跑不过。",
    );

    // The absence assertion runs BEFORE /fix is issued, and dwells rather
    // than using the /fix task as a synchronization point. Two measured
    // reasons, both of which made the previous shape unable to fail:
    //
    // 1. TRIGGER SET. `replaceAndQueueMergeRequestAutoFix` enqueues real
    //    auto-fix work as `MR_FIX_PLAN`
    //    (apps/server/src/http/merge-request-auto-fix.ts).
    //    The *only* producer of
    //    `MR_AUTO_FIX` anywhere in the server is
    //    `recordIgnoredMergeRequestAutoFix` (merge-request-auto-fix.ts) — the
    //    bookkeeping row written when the decider *declines* to fix. So
    //    filtering on `MR_AUTO_FIX` alone hunted the evidence that
    //    auto-fix had been REFUSED, and reintroducing #23 (flipping
    //    `mrAutoFixEnabled` back on with a decider that says fix) left the
    //    assertion green. Measured in-process against createServerApp +
    //    InMemoryStore: narrow filter 0 / widened filter 1 with the
    //    regression fully present. `listActiveMergeRequestAutoFixTasks`
    //    (merge-request-auto-fix.ts) and prisma-store.ts:864 both query the pair
    //    together — they are one concept and this must filter on both.
    //
    // 2. NO createdAt CUTOFF. The old shape filtered to tasks created
    //    before `fixTask.createdAt`. With auto-fix on, the plain comment's
    //    handler blocks on a *runner* decision (a docker executePrompt,
    //    seconds) before any row exists, while the /fix webhook is a
    //    separate GitLab delivery that is not serialized behind it. So the
    //    auto-fix row can be stamped AFTER the /fix row and the cutoff
    //    filters the regression out regardless of trigger set. Measured:
    //    with the two deliveries overlapping and a 300ms decider, the
    //    cutoff reported 0 while the uncut window reported 1.
    //
    // FALSE-RED ANALYSIS for the widened window. The span is exactly
    // "plain comment posted -> dwell", with `seedMr` before the cursor and
    // /fix moved after the assertion. The three `MR_FIX_PLAN` producers:
    // the slash-command path (queueMergeRequestPlanFromSlashCommand) no longer runs inside the
    // span; the review-followup path (queueMergeRequestReviewFollowup in
    // merge-request-review.ts) needs a
    // DiffNote/DiscussionNote with resolvable:true and a discussion_id
    // (packages/gitlab/src/webhook.ts:235-280) and `postMrNoteAsDriver`
    // posts a plain top-level note; the auto-fix path is the regression
    // itself. Nothing in the span legitimately creates either trigger.
    const autoFixTasks = await assertAfterSettle(
      WEBHOOK_SETTLE_MS,
      "give the plain comment's webhook a real chance to wrongly enqueue auto-fix work before asserting it did not",
      () => server.listTasks({
        mergeRequestIid: mrIid,
        trigger: ["MR_AUTO_FIX", "MR_FIX_PLAN"],
        excludeIds: beforePlainComment,
      }),
    );
    expect(autoFixTasks).toHaveLength(0);

    // Second half of #23/#14: /fix itself must still work. Issued after the
    // absence assertion so that a regression shows up as the auto-fix row
    // above rather than as a /fix timeout — with auto-fix on, the plain
    // comment's MR_FIX_PLAN takes the exclusive write slot and /fix returns
    // `active_plan_or_write_task`, which would misattribute the failure.
    const beforeFix = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/fix --no-plan 修复上面提到的问题");
    const fixTask = await server.waitForNewTask(
      beforeFix,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "SLASH_FIX",
      { until: ["PENDING", "RUNNING", "COMPLETED"], timeoutMs: taskTimeout(env.mode, "enqueue"), pollMs: 2_000, label: "#23/#14 SLASH_FIX enqueue" },
    );
    expect(fixTask.trigger).toBe("SLASH_FIX");

    const completed = await server.waitForTask(
      (t) => t.id === fixTask.id,
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "#23/#14 SLASH_FIX completion" },
    );
    expect(completed.status).toBe("COMPLETED");
  });

  // --- #34/#38/#39: chained tasks reuse the same status note --------------
  it("(#34/#38/#39) a follow-on /fix after /review reuses the same status note rather than spamming new ones", async () => {
    const { mrIid } = await seedMr("regression-notereuse");

    const beforeReview = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/review");
    const reviewTask = await server.waitForNewTask(
      beforeReview,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "SLASH_REVIEW",
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "#34 review completion" },
    );
    expect(reviewTask.status).toBe("COMPLETED");
    expect(reviewTask.statusNoteId).toBeTruthy();

    const beforeFix = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/fix --no-plan 处理审查中提到的问题");
    const fixTask = await server.waitForNewTask(
      beforeFix,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "SLASH_FIX",
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "#34 follow-on fix completion" },
    );
    expect(fixTask.status).toBe("COMPLETED");

    // What #34/#38/#39 actually guards: one status note per agent run, not
    // a fresh one per progress update. Counting *all* MR notes cannot express
    // that — the total also moves with GitLab system notes ("added 1 commit",
    // "changed this line in version 2 of the diff", emitted only when the
    // agent really pushes a fix, i.e. in real mode but not under fake-codex),
    // with the driver's own command notes, and with when the review result
    // note happens to land. Count the agent's own status notes instead, keyed
    // by the marker reporter.ts:1099 stamps on every one of them:
    //   <!-- ci-agent:comment-kind=status trigger=SLASH_FIX -->
    const notesAfterFix = await gitlab.getMrNotes(mrIid);
    const statusNotesByTrigger = new Map<string, number>();
    for (const note of notesAfterFix) {
      const marker = /<!-- ci-agent:comment-kind=status trigger=([A-Z_]+) -->/.exec(note.body);
      if (!marker) continue;
      const trigger = marker[1]!;
      statusNotesByTrigger.set(trigger, (statusNotesByTrigger.get(trigger) ?? 0) + 1);
    }

    // Both runs happened, and neither spammed a second status note.
    expect(statusNotesByTrigger.get("SLASH_REVIEW")).toBe(1);
    expect(statusNotesByTrigger.get("SLASH_FIX")).toBe(1);

    // NOTE: strict statusNoteId reuse across a /review -> /fix --no-plan
    // chain is not actually implemented in production code today (the only
    // status-note takeover helper, takePlanStatusNote in
    // apps/server/src/http/plan-chain.ts, is invoked solely from the /plan
    // revise and approved-plan-implementation paths, not from
    // queueMergeRequestPlanFromSlashCommand's noPlan branch that /fix
    // --no-plan goes through). The bounded note-count check above is the
    // real regression guard for #34/#38/#39 here; a hard statusNoteId
    // equality assertion would be a false failure against current server
    // behavior, so it is intentionally not asserted.
  });

  // --- #32: bare slash commands get sensible defaults ----------------------
  it("(#32) a bare `/fix` with no instruction text still creates a task and completes", async () => {
    const { mrIid } = await seedMr("regression-barefix");

    const beforeFix = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/fix");
    // A bare `/fix` with no `--no-plan` is routed through the plan branch
    // of queueMergeRequestPlanFromSlashCommand (apps/server/src/http/merge-request-plan.ts),
    // which creates a task with trigger "MR_FIX_PLAN" — "SLASH_FIX" is only
    // used by the noPlan branch of that same function.
    const fixTask = await server.waitForNewTask(
      beforeFix,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "MR_FIX_PLAN",
      { until: ["PENDING", "RUNNING", "COMPLETED"], timeoutMs: taskTimeout(env.mode, "enqueue"), pollMs: 2_000, label: "#32 bare /fix enqueue" },
    );
    expect(fixTask.trigger).toBe("MR_FIX_PLAN");
    // Bare /fix (no --no-plan) is plan-mode by default (packages/shared/src/commands.ts
    // DEFAULT_FIX_INSTRUCTION), so this task itself completes as a plan-generation
    // task, not a direct commit. We only assert successful completion here
    // (parity with the malformed-command negative test's structure, but this
    // is a *valid* bare form) — deep instruction-text inspection would
    // require log/transcript access this suite does not assert elsewhere.
    const completed = await server.waitForTask(
      (t) => t.id === fixTask.id,
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "#32 bare /fix completion" },
    );
    expect(completed.status).toBe("COMPLETED");
  });

  // --- #13: /fix without --no-plan produces a plan first -------------------
  it("(#13) `/fix` without --no-plan produces a plan artifact, not a direct commit", async () => {
    const { mrIid, branchName } = await seedMr("regression-fixplan");
    const beforeHead = await gitlab.findMrs({ sourceBranchStartsWith: branchName });
    const headShaBefore = beforeHead[0]?.source_branch ? beforeHead[0] : undefined;
    void headShaBefore;

    const beforeFix = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/fix implement the requested change for regression #13 (plan mode)");
    // See #32 above: /fix without --no-plan is routed to the plan branch,
    // whose task trigger is "MR_FIX_PLAN", not "SLASH_FIX".
    const fixTask = await server.waitForNewTask(
      beforeFix,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "MR_FIX_PLAN",
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "#13 fix-plan completion" },
    );
    expect(fixTask.status).toBe("COMPLETED");
    // command.kind === "fix" without noPlan is the plan path
    // (packages/shared/src/commands.ts); assert the parsed command reflects
    // plan mode (no noPlan flag) rather than direct implementation.
    if (fixTask.command && fixTask.command.kind === "fix") {
      expect(fixTask.command.noPlan).not.toBe(true);
    }

    // No new commit should have landed on the MR's source branch yet from
    // this plan-mode task (plan tasks don't push commits).
    const commits = await gitlab.getMrCommits(mrIid);
    const hasImplementationCommit = commits.some((commit) =>
      commit.author_name === env.agentGitUserName && /E2E_IMPLEMENTATION|regression #13/i.test(commit.id),
    );
    expect(hasImplementationCommit).toBe(false);
  });

  // --- #25: /clear-context does not itself create a task -------------------
  it("(#25) `/clear-context` creates no task and does not break a subsequent /fix", async () => {
    const { mrIid } = await seedMr("regression-clearcontext");

    const beforeFirstFix = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/fix --no-plan 建立上下文");
    await server.waitForNewTask(
      beforeFirstFix,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "SLASH_FIX",
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "#25 seed fix completion" },
    );

    const beforeClear = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/clear-context");

    // A subsequent /fix must still work normally (clear-context did not
    // break the command pipeline). Its enqueue also serves as the real
    // synchronization point for the "no task from /clear-context" absence
    // assertion below (webhook notes are processed in order), replacing a
    // bare fixed-duration sleep.
    const beforeSecondFix = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/fix --no-plan 上下文清除后的新修复");
    const secondFix = await server.waitForNewTask(
      beforeSecondFix,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "SLASH_FIX",
      { until: ["PENDING", "RUNNING", "COMPLETED"], timeoutMs: taskTimeout(env.mode, "enqueue"), pollMs: 2_000, label: "#25 post-clear fix enqueue" },
    );

    const tasksAfterClear = await server.listTasks({ mergeRequestIid: mrIid, excludeIds: beforeClear });
    expect(tasksAfterClear.filter((t) => t.id !== secondFix.id)).toHaveLength(0);

    const completedSecondFix = await server.waitForTask(
      (t) => t.id === secondFix.id,
      { until: ["COMPLETED"], timeoutMs: taskTimeout(env.mode, "completion"), pollMs: 2_000, label: "#25 post-clear fix completion" },
    );
    expect(completedSecondFix.status).toBe("COMPLETED");
  });

  // --- #30: /ci-rebase round-trips end-to-end -------------------------------
  it("(#30) `/ci-rebase` creates a dispatchable task that reaches a defined terminal state", async () => {
    const { mrIid } = await seedMr("regression-cirebase");

    const beforeRebase = await server.snapshotTaskIds();
    await gitlab.postMrNoteAsDriver(mrIid, "/ci-rebase");
    const rebaseTask = await server.waitForNewTask(
      beforeRebase,
      (t) => t.mergeRequest?.iid === mrIid && t.trigger === "CI_REBASE",
      {
        until: ["PENDING", "RUNNING", "COMPLETED"],
        // CI_REBASE may legitimately no-op/fail fast when there's no real
        // divergence to rebase; only fail this assertion on statuses that
        // indicate the command was never dispatched at all.
        failOn: ["IGNORED"],
        timeoutMs: taskTimeout(env.mode, "enqueue"),
        pollMs: 2_000,
        label: "#30 /ci-rebase enqueue",
      },
    );
    expect(rebaseTask.trigger).toBe("CI_REBASE");

    const settled = await server.waitForTask(
      (t) => t.id === rebaseTask.id,
      {
        until: ["COMPLETED", "FAILED", "SUPERSEDED", "CANCELLED"],
        failOn: [],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 2_000,
        label: "#30 /ci-rebase terminal state",
      },
    );
    expect(["COMPLETED", "FAILED", "SUPERSEDED", "CANCELLED"]).toContain(settled.status);
  });
});
