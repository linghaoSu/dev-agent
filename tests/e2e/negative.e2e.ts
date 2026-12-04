// @covers webhook,plan
//
// Defensive / negative-path e2e scenarios for the GitLab webhook entrypoint:
// entry-guard rejections (bad secret, bad operator token), identity-based
// silent ignores (bot's own notes, unsupported commands), permission gates
// (non-Developer write commands), lifecycle guards (closed MR), and
// idempotency (duplicate webhook delivery, missing-plan-artifact approve).
//
// Unlike mr-review.e2e.ts / issue-plan.e2e.ts, several scenarios here POST
// directly to /gitlab/webhook with a hand-built payload instead of driving
// real GitLab actions, because the behavior under test is entry-level
// rejection that happens *before* any GitLab-side side effect would occur
// (wrong secret, malformed slash command, etc). Scenarios that assert a
// real permission/lifecycle decision (developer-access gate, closed-MR
// ignore, missing-plan-artifact rejection) go through real GitLab notes so
// the assertions exercise the full webhook handler, not just payload shape.
//
// "Does not happen" scenarios synchronize on a deterministic positive
// signal first (a note appearing, a task reaching a status, or an immediate
// webhook response) rather than a bare sleep, then check for the absence of
// the negative side effect.
//
// The closed-MR /review scenario used to be documented here as the file's one
// forced exception, on the claim that a closed lifecycle emits "no note, no
// task, and no webhook body to wait on". That claim was false and rested on a
// misread line: the cited `helpers.ts` line is inside
// queueMergeRequestReviewFollowup (now in http/merge-request-review.ts),
// not on the `/review` path at all. `/review` reaches app.ts:686-697, which
// answers SYNCHRONOUSLY and DIFFERENTLY in the two lifecycle states, so a
// server-side positive signal existed on that path the whole time. The case
// now synchronizes on it (same probe as mr-review.e2e.ts, 0db1fed). It still
// keeps a bounded dwell afterwards, but for a different and narrower reason —
// see the call site.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadE2eEnv, taskTimeout } from "./support/env.ts";
import { GitLabE2eClient } from "./support/gitlab.ts";
import { E2eServerClient } from "./support/server.ts";
import { cleanup, createManifest, trackBranch, trackIssue, trackMr, type RunManifest } from "./support/manifest.ts";
import { assertAfterSettle, assertEventually } from "./support/retry.ts";
import { pollBudget, WEBHOOK_SETTLE_MS } from "./support/budgets.ts";

const env = loadE2eEnv();
const gitlab = new GitLabE2eClient({
  gitlabUrl: env.gitlabUrl,
  projectId: env.projectId,
  sandboxPath: env.sandboxPath,
  botToken: env.botToken,
  driverToken: env.driverToken,
  guestToken: env.guestToken,
});
const server = new E2eServerClient({ baseUrl: env.baseUrl });

const WEBHOOK_URL = `${env.baseUrl}/gitlab/webhook`;

async function postWebhook(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

/**
 * Minimal but validation-shape-complete note payload on the sandbox MR,
 * mirroring tests/webhook-validation.test.ts's validMergeRequestNotePayload
 * so validateActionableWebhookPayload's project/MR shape checks pass.
 */
function notePayload(input: {
  note: string;
  username: string;
  mergeRequestIid: number;
  sourceBranch: string;
  targetBranch: string;
}): Record<string, unknown> {
  return {
    object_kind: "note",
    event_type: "note",
    user: { id: 1, username: input.username },
    project: {
      id: env.projectId,
      path_with_namespace: env.sandboxPath,
    },
    object_attributes: { note: input.note, noteable_type: "MergeRequest" },
    merge_request: {
      iid: input.mergeRequestIid,
      title: "negative e2e note payload",
      state: "opened",
      action: "update",
      source_branch: input.sourceBranch,
      target_branch: input.targetBranch,
    },
  };
}

function webhookSecretHeaders(): Record<string, string> {
  return env.webhookSecret ? { "X-Gitlab-Token": env.webhookSecret } : {};
}

describe("negative/defensive e2e", () => {
  let manifest: RunManifest;

  beforeAll(() => {
    manifest = createManifest(env.projectId);
  });

  afterAll(async () => {
    const result = await cleanup(manifest, gitlab);
    if (!result.ok) {
      // eslint-disable-next-line no-console
      console.error("negative e2e cleanup had errors:", result.errors);
    }
  });

  // --- item 1: invalid webhook secret --------------------------------------
  it.skipIf(!env.webhookSecret)(
    "rejects a webhook with a wrong X-Gitlab-Token with 401 and does not parse the payload",
    async () => {
      const branchName = `e2e/negative-secret-${manifest.runId}`;
      await gitlab.createBranch(branchName);
      trackBranch(manifest, branchName);
      const mr = await gitlab.createMr({
        sourceBranch: branchName,
        title: `E2E negative secret scenario (${manifest.runId})`,
      });
      trackMr(manifest, mr.iid);

      const payload = notePayload({
        note: "/review",
        username: env.botUsername,
        mergeRequestIid: mr.iid,
        sourceBranch: branchName,
        targetBranch: mr.target_branch,
      });

      const wrong = await postWebhook(payload, { "X-Gitlab-Token": `${env.webhookSecret}-wrong` });
      expect(wrong.status).toBe(401);
      expect(wrong.body).toEqual({ error: "Invalid GitLab webhook token" });

      // control: same payload with the correct secret is accepted (200).
      const correct = await postWebhook(payload, { "X-Gitlab-Token": env.webhookSecret! });
      expect(correct.status).toBe(200);
    },
  );

  // --- item 2: bot's own note is silently ignored --------------------------
  it("ignores a slash command note authored by the bot itself (no task created)", async () => {
    const branchName = `e2e/negative-botnote-${manifest.runId}`;
    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);
    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E negative bot-note scenario (${manifest.runId})`,
    });
    trackMr(manifest, mr.iid);

    const beforeNote = await server.snapshotTaskIds();

    // Synchronous signal: the webhook response itself, since shouldProcessSlashCommand
    // short-circuits to false for the bot's own username and no other should*
    // trigger matches a bare "/review" note on an otherwise-uneventful MR, so
    // the handler falls through to the final `{status:"ignored"}`.
    const payload = notePayload({
      note: "/review",
      username: env.botUsername,
      mergeRequestIid: mr.iid,
      sourceBranch: branchName,
      targetBranch: mr.target_branch,
    });
    const response = await postWebhook(payload, webhookSecretHeaders());
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ignored" });

    // No new task should have been created for this MR as a result.
    const tasks = await server.listTasks({ mergeRequestIid: mr.iid, excludeIds: beforeNote });
    expect(tasks).toHaveLength(0);
  });

  // --- item 3: non-Developer actor issuing a write command (/fix) ----------
  //
  // WHY THIS NEEDS A THIRD TOKEN (do not switch it back to the driver):
  // authorizeWriteSlashCommand (apps/server/src/http/gitlab-webhook.ts) resolves the
  // note author's project access level and lets anything >= Developer (30)
  // through without a note. The driver is the account that issues every real
  // /fix and /plan approve elsewhere in this suite, so it is by construction
  // >= Developer: driving this scenario with it means authorization passes,
  // no rejection note is ever posted, and the case fails fast on the note
  // assertion (~12s) — which is exactly how it failed in real a prior CI run.
  // A genuinely sub-Developer actor (E2E_GUEST_TOKEN) is the only way to
  // reach the rejection branch, so the scenario skips itself without one
  // rather than asserting something the environment cannot produce.
  it.skipIf(!env.guestToken)(
    "rejects /fix from a non-Developer actor with a rejection note and no task",
    async () => {
      const branchName = `e2e/negative-devaccess-${manifest.runId}`;
      await gitlab.createBranch(branchName);
      trackBranch(manifest, branchName);
      const mr = await gitlab.createMr({
        sourceBranch: branchName,
        title: `E2E negative developer-access scenario (${manifest.runId})`,
      });
      trackMr(manifest, mr.iid);

      // Guard against a mis-provisioned guest token: if the account was
      // granted Developer on the sandbox project, the rejection branch is
      // unreachable and a bare timeout would misattribute that to the server.
      const guestAccess = await gitlab.projectAccessLevel(env.guestToken!);
      expect(
        guestAccess,
        `E2E_GUEST_TOKEN must belong to an account with less than Developer (30) access on project ${env.projectId}, got access_level=${guestAccess}`,
      ).toBeLessThan(30);

      const beforeNote = await server.snapshotTaskIds();
      const note = await gitlab.postMrNoteAsGuest(mr.iid, "/fix 修复xxx");
      expect(note.body).toContain("/fix 修复xxx");

      // Synchronize on the rejection note appearing (webhook is processed
      // async relative to the GitLab note create call), then assert no task.
      await assertEventually(
        async () => {
          const notes = await gitlab.getMrNotes(mr.iid);
          const hasRejection = notes.some((n) => n.body.includes("仅 Developer 及以上项目成员可执行该命令"));
          expect(hasRejection).toBe(true);
        },
        { ...pollBudget(env.mode, "remoteNote"), label: "developer-access rejection note" },
      );

      const tasks = await server.listTasks({ mergeRequestIid: mr.iid, excludeIds: beforeNote });
      expect(tasks).toHaveLength(0);
    },
  );

  // --- item 6: unknown / malformed slash commands ---------------------------
  it("silently ignores an unknown slash command word", async () => {
    const branchName = `e2e/negative-unknowncmd-${manifest.runId}`;
    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);
    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E negative unknown-command scenario (${manifest.runId})`,
    });
    trackMr(manifest, mr.iid);

    const beforeNote = await server.snapshotTaskIds();
    const payload = notePayload({
      note: "/notacommand foo",
      username: "alice-nonbot",
      mergeRequestIid: mr.iid,
      sourceBranch: branchName,
      targetBranch: mr.target_branch,
    });
    const response = await postWebhook(payload, webhookSecretHeaders());
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ignored" });

    const tasks = await server.listTasks({ mergeRequestIid: mr.iid, excludeIds: beforeNote });
    expect(tasks).toHaveLength(0);
  });

  it("returns 400 for a malformed (but recognized) slash command", async () => {
    const branchName = `e2e/negative-malformedcmd-${manifest.runId}`;
    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);
    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E negative malformed-command scenario (${manifest.runId})`,
    });
    trackMr(manifest, mr.iid);

    const beforeNote = await server.snapshotTaskIds();
    // "/session badaction" -> parseSlashCommand throws (session action must
    // be open/close/url) -> app.ts catches and returns 400.
    const payload = notePayload({
      note: "/session badaction",
      username: "alice-nonbot",
      mergeRequestIid: mr.iid,
      sourceBranch: branchName,
      targetBranch: mr.target_branch,
    });
    const response = await postWebhook(payload, webhookSecretHeaders());
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: "Invalid GitLab webhook payload",
      reason: "invalid slash command",
    });

    const tasks = await server.listTasks({ mergeRequestIid: mr.iid, excludeIds: beforeNote });
    expect(tasks).toHaveLength(0);
  });

  // --- item 8: unauthenticated operator API --------------------------------
  //
  // The operator-token mode was removed: without GitLab OAuth configured the
  // console API runs open by design. This case pins that contract so a future
  // auth regression (e.g. accidental 401s on the e2e stack) is caught here.
  it("serves /api/tasks without authentication when OAuth is not configured", async () => {
    const response = await fetch(`${env.baseUrl}/api/tasks`);
    expect(response.status).toBe(200);
  });

  // --- item 7: non-open MR (lifecycle closed) ignores further commands ----
  //
  // PRODUCT QUESTION RAISED BY THIS CASE, DELIBERATELY NOT ACTED ON HERE.
  //
  // This case's premise — "a closed MR produces no tasks" — is not
  // unconditionally true, and a prior CI run is where that surfaced. The
  // reopen rule is `lifecycleForReservation` (apps/server/src/store.ts): a
  // CLOSED row returns to OPEN at generation+1 whenever
  // `lifecycleEventTimeFromPayload` (apps/server/src/http/task-enqueue.ts) reads an
  // `object_attributes.updated_at` strictly greater than `closedAt`. That
  // reader applies NO `object_kind` and NO `state` check, and `updated_at` is a
  // MODIFICATION timestamp, not a state-transition one — GitLab advances it for
  // a label change, a description edit, an approval, a merge-status recompute.
  // So the predicate we reopen on is "something about this MR changed", while
  // the proposition we infer is "this MR was reopened". Those differ, and
  // `action` (`reopen` vs `update`) — which would distinguish them — is read for
  // the CLOSE decision (`shouldCloseMergeRequestLifecycle`) but not the reopen.
  //
  // The two close doors do NOT have symmetric exposure:
  //   - MR really closed/merged in GitLab. Later deliveries carry
  //     `state: "closed"`/`"merged"`, which shouldCloseMergeRequestLifecycle
  //     catches before the review path. Self-correcting — which is why this
  //     case, whose MR is genuinely closed, only ever sees the reopen via the
  //     narrow window described below rather than constantly.
  //   - `/cancel`. The MR stays OPEN in GitLab; only OUR row is CLOSED. Every
  //     later delivery therefore carries `state: "opened"` legitimately, and any
  //     one with a fresher `updated_at` resurrects the row and re-queues a
  //     review. Verified in-process and pinned as an executable test in
  //     tests/closed-lifecycle-task-creation.test.ts ("the /cancel door reopens
  //     on a benign edit"): `/cancel`, then one benign `state=opened
  //     action=update`, yields `{"status":"queued"}`, lifecycle OPEN at
  //     generation 2, and a fresh MR_ASSIGNED_REVIEW. Nobody reopened anything;
  //     someone edited the description.
  //
  // That second case is the one I would call wrong. docs/design/feature-brief.md
  // 5.11 specifies `/cancel` as a dangerous operation on par with UI Cancel; an
  // operator who runs it to stop a runaway agent has no reason to expect an
  // unrelated label change to restart it, and no way to make it stick short of
  // closing the MR.
  //
  // What I would change, if taken up as product work: require an affirmative
  // reopen signal rather than a bare timestamp advance — gate
  // `lifecycleForReservation` on `object_kind === "merge_request"` AND
  // (`action === "reopen"` OR a head-SHA advance), keeping `eventTime >
  // closedAt` as a staleness filter rather than as the trigger. A real GitLab
  // reopen sends `action: "reopen"`; a genuine push after a cancel sends a new
  // head. Both intended resurrections survive; only "something was edited"
  // stops counting.
  //
  // NOT DONE HERE, on purpose. The reopen is CONTRACTED behaviour —
  // tests/prisma-store.integration.test.ts and tests/helpers/task-store-contract.ts assert
  // it directly, and tests/closed-lifecycle-task-creation.test.ts pins the whole
  // boundary. Narrowing it is a product decision with its own blast radius, not
  // a test-side repair to make one e2e case green. This comment is the ask; the
  // assertion below is written to survive either answer.
  it("ignores /review once the MR lifecycle has been closed", async () => {
    const branchName = `e2e/negative-closedmr-${manifest.runId}`;
    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);
    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E negative closed-MR scenario (${manifest.runId})`,
    });
    trackMr(manifest, mr.iid);

    // Establish an MR lifecycle row by getting the bot to notice the MR
    // first (self-assign as reviewer, same trigger mr-review.e2e.ts uses),
    // then close the MR for real so GitLab sends a close webhook that
    // shouldStopMergeRequestLifecycle picks up.
    const botUserId = await gitlab.botUserId(env.botUsername);
    await gitlab.setMrReviewers(mr.iid, [botUserId]);
    const seed = await server.waitForTask(
      (task) => task.mergeRequest?.iid === mr.iid && task.trigger === "MR_ASSIGNED_REVIEW",
      { until: ["PENDING", "RUNNING", "COMPLETED"], timeoutMs: taskTimeout(env.mode, "enqueue"), pollMs: 2_000, label: "lifecycle seed review task" },
    );

    // The probe below MUST replay the head the seed already reserved (see the
    // pinning note there). Read it off the seed task, not off
    // gitlab.getMrCommits(): the sibling in mr-review.e2e.ts can use the
    // commits API because its fixture commits a file to the branch first
    // (mr-review.e2e.ts:64), but this branch is created off the default branch
    // and never committed to, so GET /merge_requests/:iid/commits returns []
    // for this MR. The server resolves the seed's head from
    // headShaFromMergeRequestDetails -> details.sha instead, which is why the
    // seed has one at all.
    const seedHeadSha = seed.headSha;
    expect(seedHeadSha).toBeTruthy();

    // The generation this case is ABOUT. Everything below asserts against the
    // lifecycle generation that gets closed, not against "the lifecycle" in the
    // abstract — see the premise note above Phase 2 for why that distinction is
    // the whole fix. Read off the seed rather than hardcoded to 1: the seed is
    // by construction the first task on a freshly created MR, but pinning the
    // number here would silently retarget the assertion if that ever changed.
    const closedGeneration = seed.generation ?? 1;

    await gitlab.closeMr(mr.iid);

    // ---- PHASE 1: synchronize on a SERVER-SIDE positive signal ----
    //
    // This case used to poll GitLab for `state === "closed"`. That proves
    // GITLAB processed the close, not that WE did. Our lifecycle row only
    // flips at app.ts:430, when GitLab delivers the close webhook — an
    // independently-scheduled Sidekiq delivery that can lose the race to this
    // note's own delivery. Until that row is CLOSED, `/review` is not ignored
    // at all: it has no dedicated branch in app.ts, so it falls through to
    // triggerFromCommand (apps/server/src/http/slash-commands.ts:40, default arm) as
    // SLASH_REVIEW and reaches app.ts:697 tryCreateTask. The server then
    // legitimately creates the very task this case hunts.
    //
    // That is what a prior CI run hit the moment 5e0604d turned the vacuous
    // assertEventually into a real dwell: 2 tasks, two shapes. Reproduced
    // in-process against createServerApp + a real InMemoryStore driving the
    // real /gitlab/webhook route, cursor placed identically each time:
    //   close webhook BEFORE the note          -> 0 new tasks
    //   note BEFORE close                      -> 1  SLASH_REVIEW
    //   note, then a 2nd head, then close      -> 2  MR_UPDATED_REVIEW +
    //                                               SLASH_REVIEW
    // The last ordering is the CI failure exactly. Both rows are created while
    // the lifecycle is still OPEN and both are CANCELLED afterwards by
    // cancelActiveMergeRequestTasks — a cancelled task is still a created
    // task, and toHaveLength(0) counts it.
    //
    // Seed convergence is NOT the cause of the CI failure, and `until` is
    // deliberately left as it is. Note the probe fires only in Phase 1, i.e.
    // strictly BEFORE the cursor below, so any row a probe manufactures lands
    // in `beforeNote` and is excluded by construction — the probe cannot be
    // one of the rows this assertion reports.
    //
    // The claim that used to stand here — "once the row is CLOSED every
    // producer is shut regardless of seed state" — is FALSE, and believing it
    // is why dc6bb75 did not fix this. It was measured only against payloads
    // the harness builds, and discipline 3 below deliberately strips
    // `updated_at` from those. Re-measured against createServerApp + a real
    // InMemoryStore driving the real /gitlab/webhook route, close stamped
    // updated_at=T+10, cursor placed exactly where Phase 2 places it, one
    // fresh app per row:
    //   state=closed action=update  T+20             -> CLOSED/gen1, 0 new
    //   state=merged action=merge   T+20             -> CLOSED/gen1, 0 new
    //   state=opened action=update  (no updated_at)  -> CLOSED/gen1, 0 new
    //   state=opened action=update  T+10 (==closedAt)-> CLOSED/gen1, 0 new
    //   state=opened action=update  T+05 (< closedAt)-> CLOSED/gen1, 0 new
    //   state=opened action=update  T+20 (> closedAt)-> OPEN/gen2, 2 new
    //   state=opened action=reopen  T+20             -> OPEN/gen2, 2 new
    // The two OPEN rows are the CI failure's shape exactly: two tasks, the
    // /review note as SLASH_REVIEW plus one MR-side row — MR_ASSIGNED_REVIEW
    // when the late event replays the seed head, MR_UPDATED_REVIEW when it
    // carries a new one (measured both). The door is lifecycleForReservation
    // (apps/server/src/store.ts:2648, Prisma twin prisma-store.ts:3272), the
    // only CLOSED -> OPEN transition. It fires whenever
    // lifecycleEventTimeFromPayload(payload) > lifecycle.closedAt, and that
    // helper (apps/server/src/http/task-enqueue.ts) reads
    // object_attributes.updated_at with NO object_kind and NO state check.
    // Real GitLab stamps updated_at on every merge_request delivery; our probe
    // does not. So the guards are not buggy — once reopened, the lifecycle is
    // genuinely OPEN again and every downstream producer passes honestly.
    //
    // This is NOT fixed here, deliberately. The reopen is intended behaviour —
    // tests/prisma-store.integration.test.ts asserts it directly ("clears reviewed head
    // state when a closed lifecycle reopens to a new generation") — so
    // suppressing it would break a real contract, and nothing yet proves GitLab
    // actually delivered such an event in 439286/439346/439407. The `gen=`
    // field in this case's failure message decides that in one run.
    //
    // No REST route exposes the lifecycle row, so we manufacture the signal
    // the way the mr-review.e2e.ts sibling does (0db1fed, which named this
    // case as the one still left on the GitLab-side proxy): replay a synthetic
    // reviewer-assign payload and let the handler answer synchronously out of
    // its own store. R3 admits "webhook 的同步 HTTP 响应" as a positive signal,
    // and unlike GitLab's `state` this one reads US.
    //
    // The three probe disciplines re-verified for THIS fixture by execution,
    // not by argument — they do not transfer from the sibling, whose tasks are
    // all COMPLETED where this seed is still PENDING:
    //   1. Inert in both states. Measured, 3 replays per state:
    //        OPEN   -> {"status":"queued","taskId":<the seed's own id>}  1 -> 1
    //        CLOSED -> {"reason":"merge_request_lifecycle_closed"}       1 -> 1
    //      The OPEN branch does NOT create: pinning the payload to the seed's
    //      own head makes reserveMergeRequestReviewTask take the
    //      `activeHeadSha === headSha` adopt branch
    //      (apps/server/src/store.ts:846) and re-adopt
    //      the existing row. Measured what happens if the pin is wrong: with a
    //      differing head the same probe answers "pending_latest_head" and
    //      CREATES a MR_UPDATED_REVIEW row (apps/server/src/store.ts:862
    //      reservePendingLatestHead) — i.e. the probe
    //      would manufacture the exact second row a prior CI run reported. The pin
    //      is load-bearing, not cosmetic.
    //   2. Discriminating — the two bodies above differ, so this is a signal
    //      and not a bare 200.
    //   3. No updated_at/created_at. lifecycleEventTimeFromPayload then returns
    //      undefined and lifecycleRowForReservation leaves a CLOSED row alone.
    //      Measured the negative: the same probe WITH updated_at answered
    //      {"status":"queued"}, created a new MR_ASSIGNED_REVIEW row, and
    //      advanced the lifecycle generation 1 -> 2. A probe that can reopen
    //      the lifecycle destroys what it measures.
    //
    // `user` is the BOT, matching the sibling. This MR is bot-authored —
    // support/gitlab.ts:182 createMr posts with botToken — so
    // shouldConsiderBotSelfReviewTask (webhook.ts:207) and its author check in
    // resolveAssignedReviewTask (merge-request-review.ts) both pass. Measured the
    // counterfactual too: against a NON-bot-authored MR the same payload
    // answers a bare {"status":"ignored"} with no task in either state, which
    // would fail discipline 2. It is the MR's author that decides this, not
    // the probe's user, and here that author is the bot.
    const probe = {
      object_kind: "merge_request",
      user: { username: env.botUsername },
      project: { id: env.projectId, path_with_namespace: await gitlab.pathWithNamespace() },
      object_attributes: {
        iid: mr.iid,
        title: `E2E negative closed-MR scenario (${manifest.runId})`,
        state: "opened",
        action: "update",
        source_branch: branchName,
        target_branch: await gitlab.defaultBranch(),
        last_commit: { id: seedHeadSha },
      },
      changes: { reviewers: { previous: [], current: [{ username: env.botUsername }] } },
    };

    const probeOnce = async () => postWebhook(probe, webhookSecretHeaders());

    // Pre-flight, NOT retried. A payload-shape rejection (400) or a secret
    // mismatch (401) would otherwise fail identically to a lifecycle that
    // never closed, and the poll's message would blame the lifecycle.
    expect((await probeOnce()).status).toBe(200);

    await assertEventually(
      async () => {
        // "The SERVER has processed the close" — not "GitLab has".
        expect((await probeOnce()).body).toMatchObject({ reason: "merge_request_lifecycle_closed" });
      },
      { ...pollBudget(env.mode, "remoteState"), label: "server lifecycle CLOSED for this MR" },
    );

    // ---- PHASE 2: provoke, then assert absence ----
    //
    // THE PREMISE, CORRECTED. This case used to assert "a closed MR produces no
    // tasks". a prior CI run proved that premise false — not the guards:
    //   e617d351 trigger=SLASH_REVIEW       status=CANCELLED gen=2 head=-
    //            dedupe=...:SLASH_REVIEW:status:codex:no-head:g2
    //   501fc3bf trigger=MR_ASSIGNED_REVIEW status=COMPLETED gen=2 head=<seed>
    //            dedupe=...:MR_ASSIGNED_REVIEW:auto:codex:<seed>:g2 rerun=assigned_to_bot
    // Both rows gen=2 against a gen=1 seed, both dedupe keys suffixed `:g2`
    // (makeTaskDedupeKey emits that suffix ONLY when generation > 1, so it is
    // independent confirmation). head == seedHead, so no new commit: a bare
    // `updated_at` advance reopened the lifecycle after Phase 1 confirmed it
    // closed — row 6 of the matrix in
    // tests/closed-lifecycle-task-creation.test.ts. Once reopened the lifecycle
    // GENUINELY IS open and every producer passes honestly. There is no guard to
    // repair and no product bug in those rows.
    //
    // WHAT DELIVERED IT is NOT established, and this case does not pretend
    // otherwise. Two things ARE established, both by measurement:
    //   - It was NOT the `/review` note this case posts. A note can never
    //     reopen: `lifecycleEventTime` reaches the store from exactly one call
    //     site (queueAssignedMergeRequestReview in merge-request-review.ts), which only a
    //     merge_request-kind delivery reaches; the note path takes
    //     lifecycleForReservation's `!input.lifecycleEventTime` early return.
    //     Pinned as "a real-shaped /review note with a FRESH updated_at leaves
    //     the CLOSED row alone".
    //   - So it was a genuine merge_request delivery. Which one — a late
    //     redelivery of the reviewer-assign PUT, or a GitLab-internal
    //     post-close update — needs the webhook delivery log for the
    //     16:18:18-16:18:27 window. That log is free to read and costs no
    //     runner time; read it before spending another 11-minute run.
    // The assertion below is correct regardless of which it was, which is why
    // it was written without waiting for that answer.
    //
    // So the scenario now asserts what is actually true, and what it always
    // MEANT: `/review` is ignored WHILE THE LIFECYCLE REMAINS CLOSED. Three
    // conjuncts after the dwell:
    //   (1) no task was created since the cursor — UNCHANGED, same set;
    //   (2) any task that IS reported belongs to `closedGeneration`;
    //   (3) the server still answers merge_request_lifecycle_closed.
    //
    // ORDER OF THE ASSERTIONS is deliberate: the row count speaks FIRST, so a
    // genuine CLOSED-guard leak (rows present, row still closed) is never
    // misreported as a reopen. (3) fires only when the count is clean but the
    // premise silently evaporated — which is REACHABLE, not hypothetical:
    // measured in-process, if the reopening delivery arrives just BEFORE the
    // cursor its rows land in `beforeNote` and are excluded, and the `/review`
    // stimulus then dedupes onto the gen-2 SLASH_REVIEW row already there
    // (slash tasks carry no headSha, so `dedupeHeadKey` is the constant
    // "no-head" and the key collides). Observed: freshRows 0, stillClosed
    // false. The row count alone reports a clean green for a lifecycle that
    // spent the entire dwell open. That vacuous pass is what (3) closes.
    //
    // ORDER OF THE READS is separately load-bearing: LIST FIRST, PROBE SECOND.
    // Re-firing the probe is inert when the reopening event replays the seed
    // head — it re-adopts the existing reservation via the `activeHeadSha ===
    // headSha` branch. But when that event carries a NEW head the pin no longer
    // matches, the probe takes reservePendingLatestHead instead and CREATES an
    // MR_UPDATED_REVIEW row: discipline 1's trap, re-entered by the diagnostic
    // meant to explain it. CI's row happened to replay the seed head, but
    // nothing makes that permanent. Listing first makes the probe physically
    // incapable of inflating the set it annotates, under any head. Attribution
    // is unaffected because the reopen is monotonic — a lifecycle that reopened
    // before the listing is still reopened when the probe reads it. Both halves
    // are pinned as `reprobeCreatedRows` in
    // tests/closed-lifecycle-task-creation.test.ts, so this ordering stays
    // deliberate rather than decaying into folklore.
    //
    // NOTE this is not a flake fix. If CI's reopen recurs, this case still goes
    // RED — it now fails on (3), naming its cause, instead of on (1) with a
    // mystery. Converting an unexplained red into a diagnosed one is the point.
    //
    // Discipline 3 (probe carries no updated_at) still holds, and now matters
    // twice over: a probe carrying one would reopen the very row (3) reads.
    //
    // Cursor AFTER the confirmed close and BEFORE the stimulus. Taken any
    // earlier — as it was, before Phase 1 existed — it would fold rows produced
    // during the still-open window into the exclude set, filtering out the very
    // rows the assertion exists to catch.
    const beforeNote = await server.snapshotTaskIds();
    const note = await gitlab.postMrNoteAsDriver(mr.iid, "/review");
    expect(note.body).toBe("/review");

    // The dwell stays, and it is now the ONLY thing standing between the note
    // being accepted by GitLab's REST API and its webhook actually reaching us.
    // Phase 1 fixed the synchronization defect — it did not make the note's own
    // delivery synchronous. `postMrNoteAsDriver` returns when GitLab has
    // written the note; the webhook is a separate Sidekiq job with no ordering
    // guarantee against this test's next HTTP read. Reading /api/tasks
    // immediately would re-vacuize the assertion by a new route: it would be
    // observing a t=0 at which the stimulus may not have arrived at all, which
    // is exactly the failure mode 5e0604d removed. That, and not seed
    // convergence, is why the dwell is kept. Note the dwell is ALSO the window
    // in which a real post-close GitLab merge_request delivery can reopen the
    // lifecycle (see the matrix above) — so it buys delivery latency and, if
    // that is what CI is hitting, the evidence for it.
    await assertAfterSettle(
      WEBHOOK_SETTLE_MS,
      "give GitLab's webhook delivery for this note time to wrongly create a task",
      async () => {
        // READ ORDER IS LOAD-BEARING — see the note above. Listing FIRST makes
        // the probe incapable of adding to the set it annotates.
        const tasksNow = await server.listTasks({ mergeRequestIid: mr.iid, excludeIds: beforeNote });
        const probeBody = (await probeOnce()).body as { reason?: string };
        const stillClosed = probeBody.reason === "merge_request_lifecycle_closed";
        // Failure legibility. Three CI runs (439286/439346/439407) printed only
        // `[ {…(15)}, {…(20)} ]` — object KEY COUNTS — and taught us nothing
        // about which rows appeared. The obvious repair, asserting over
        // `tasksNow.map(describe)`, does NOT work: chai's inline formatter
        // truncates the received value at ~40 chars, so a row string of any
        // useful length renders as `[ …(2) ]` — strictly LESS than the key
        // counts we already had. Measured in this repo (vitest 2.1.9):
        //   expect([<2 rows, ~160 chars each>]).toHaveLength(0)
        //     -> "expected [ …(2) ] to have a length of +0 but got 2"
        // The message ARGUMENT is not truncated, so the rows go there and the
        // array stays the asserted value. `toHaveLength(0)` is unchanged.
        const describeTask = (task: (typeof tasksNow)[number]) => [
          task.id,
          `trigger=${task.trigger}`,
          `status=${task.status}`,
          // THE discriminator. gen > closedGen means the CLOSED lifecycle was
          // REOPENED after Phase 1 confirmed it closed; see the note above.
          `gen=${task.generation ?? "-"}`,
          `closedGen=${closedGeneration}`,
          `head=${task.headSha ?? "-"}`,
          `seedHead=${seedHeadSha}`,
          `created=${task.createdAt}`,
          `seedCreated=${seed.createdAt}`,
          `dedupe=${task.dedupeKey}`,
          `rerun=${task.rerunReason ?? "-"}`,
          `err=${task.errorMessage ?? "-"}`,
        ].join(" ");
        const rowReport = tasksNow.length === 0 ? "(no rows)" : tasksNow.map(describeTask).join("\n");
        const context = `probe at assertion time=${JSON.stringify(probeBody)}\n` +
          `closedGeneration=${closedGeneration}\nrows since the Phase 1 cursor:\n${rowReport}`;

        // CONJUNCT 1 — UNCHANGED. Same cursor, same dwell, same set, same
        // toHaveLength(0). No trigger filter, no generation filter, no widened
        // exclude set. It speaks FIRST so a genuine CLOSED-guard leak is never
        // misattributed to a reopen by the assertions below.
        expect(
          tasksNow,
          `unexpected tasks on a server-confirmed CLOSED lifecycle (cursor taken after Phase 1);\n` +
            `lifecycle at ASSERTION time: ${
              stillClosed
                ? "still CLOSED -> these rows leaked past a CLOSED guard (product bug)"
                : "REOPENED -> a post-close merge_request delivery advanced updated_at past " +
                  "closedAt, so these rows are legitimate; see the product note above this case"
            }\n${context}`,
        ).toHaveLength(0);

        // CONJUNCT 2. An assertion ABOUT the set above, not an exclusion FROM
        // it — `tasksNow` is asserted empty either way. This catches a row
        // stamped with a generation that no longer tracks the lifecycle row,
        // which the count alone would report without explaining.
        const wrongGeneration = tasksNow.filter((task) => (task.generation ?? closedGeneration) !== closedGeneration);
        expect(
          wrongGeneration,
          `rows from a generation other than the closed one.\n${context}`,
        ).toHaveLength(0);

        // CONJUNCT 3. Asserted LAST, deliberately: it fires only when the count
        // is clean but the premise evaporated mid-case (the reopen-before-cursor
        // + dedupe path measured in the note above, where freshRows is 0 and the
        // lifecycle was open the whole dwell). Without this, that combination is
        // a silent green.
        expect(
          stillClosed,
          "the lifecycle did not stay CLOSED across the dwell, so the zero-row result above " +
            "proves nothing about the CLOSED guards: no rows appeared, but the premise this " +
            "case asserts (a closed MR ignores /review) stopped holding mid-case. " +
            `A post-close merge_request delivery whose object_attributes.updated_at is newer ` +
            `than closedAt reopens the row at generation+1 (lifecycleForReservation in ` +
            `apps/server/src/store.ts).\n${context}`,
        ).toBe(true);
      },
    );
  });

  // --- item 10: duplicate webhook delivery does not duplicate tasks -------
  it("does not create a second task when the same slash-command note webhook is replayed", async () => {
    const branchName = `e2e/negative-dup-${manifest.runId}`;
    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);
    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E negative duplicate-delivery scenario (${manifest.runId})`,
    });
    trackMr(manifest, mr.iid);

    const payload = notePayload({
      note: "/review",
      username: "alice-nonbot",
      mergeRequestIid: mr.iid,
      sourceBranch: branchName,
      targetBranch: mr.target_branch,
    });
    const headers = webhookSecretHeaders();

    const first = await postWebhook(payload, headers);
    expect(first.status).toBe(200);
    const firstTaskId = (first.body as { taskId?: string }).taskId;
    expect(typeof firstTaskId).toBe("string");

    // Replay the identical webhook body immediately, before the first task
    // has necessarily reached a terminal status; findOrCreateTask's dedupe
    // only reuses PENDING/RUNNING rows, so this must happen promptly.
    const second = await postWebhook(payload, headers);
    expect(second.status).toBe(200);
    const secondTaskId = (second.body as { taskId?: string }).taskId;

    expect(secondTaskId).toBe(firstTaskId);

    // Deterministic core assertion: exactly one SLASH_REVIEW task exists for
    // this MR (the replay did not create a duplicate row).
    const tasks = await server.listTasks({ mergeRequestIid: mr.iid, trigger: "SLASH_REVIEW" });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.id).toBe(firstTaskId);
  });

  // --- item 12: /plan approve with no pending artifact --------------------
  it("rejects /plan approve on an issue with no plan artifact yet", async () => {
    const issue = await gitlab.createIssue({
      title: `E2E negative missing-plan scenario (${manifest.runId})`,
      description: "Created by tests/e2e/negative.e2e.ts. Safe to close automatically.",
    });
    trackIssue(manifest, issue.iid);

    const beforeApprove = await server.snapshotTaskIds();
    await gitlab.postIssueNote(issue.iid, "/plan approve");

    await assertEventually(
      async () => {
        const notes = await gitlab.getIssueNotes(issue.iid);
        const hasRejection = notes.some((note) =>
          note.body.includes("还没有可审批的 issue plan 制品") && note.body.includes("计划审批被拒绝"),
        );
        // On timeout, say what the bot did reply (an access refusal, say),
        // not just that the expected note is absent.
        const replies = notes.filter((note) => note.body.trim() !== "/plan approve").map((note) => note.body.slice(0, 120));
        expect(hasRejection, `other notes on the issue: ${JSON.stringify(replies)}`).toBe(true);
      },
      { ...pollBudget(env.mode, "remoteNote"), label: "missing-plan rejection note" },
    );

    // Deliberately NO dwell here: the rejection note is written by the same
    // synchronous handler branch that would otherwise have enqueued the task
    // (handleIssuePlanCommand's `if (!latest)` in issue-plan.ts returns `{status:"ignored"}` without
    // touching the queue), so having observed the note already proves the
    // decision was made. A dwell would be pure theatre.
    const tasks = await server.listTasks({ issueIid: issue.iid, excludeIds: beforeApprove });
    expect(tasks).toHaveLength(0);
  });
});
