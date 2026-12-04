// @covers webhook,worker,reporter
//
// End-to-end scenario for the MR review view (docs/design/review-view-design.md
// §2, §5.2, §6.1; the E2E row of §9):
//
//   0. the sandbox project opts in to review views from the console API
//      (§14: every project starts off), generated right after the review
//      (§20.2: the system default is on open);
//   1. the bot self-assigns as reviewer on a fresh MR -> MR_ASSIGNED_REVIEW;
//   2. the review's status note links the view on the line right after
//      "- 完整任务记录: …" (apps/server/src/reporter.ts), and the view id is
//      parsed out of that link;
//   3. the MR_REVIEW_VIEW task the writeback enqueues completes, and
//      GET /api/review-views/:id is READY with every diff hunk placed in a
//      unit and approve / adopt still off (REVIEW_VIEW_ACTIONS_AVAILABLE);
//   4. closing the MR turns the view CLOSED (read-only, content kept), and
//      regenerate answers 409 review_view_closed.
//
// The cases share one MR and run in order, like mr-review.e2e.ts: each `it`
// spends at most one agent-sized budget so no case nears the vitest timeout.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Task } from "../../packages/shared/src/types.ts";
import type { ReviewViewResponse } from "../../packages/shared/src/review-view.ts";
import { loadE2eEnv, taskTimeout } from "./support/env.ts";
import { GitLabE2eClient } from "./support/gitlab.ts";
import { E2eServerClient } from "./support/server.ts";
import { cleanup, createManifest, trackBranch, trackMr, type RunManifest } from "./support/manifest.ts";
import { assertEventually } from "./support/retry.ts";
import { pollBudget } from "./support/budgets.ts";
import {
  REVIEW_TARGET_FILE,
  REVIEW_VIEW_BATCH_TITLE,
  REVIEW_VIEW_UNIT_TITLE,
} from "./fixtures/fake-agent/scenarios.mjs";

const env = loadE2eEnv();
const gitlab = new GitLabE2eClient({
  gitlabUrl: env.gitlabUrl,
  projectId: env.projectId,
  sandboxPath: env.sandboxPath,
  botToken: env.botToken,
  driverToken: env.driverToken,
});
const server = new E2eServerClient({ baseUrl: env.baseUrl });


/** reporter.ts renders the status note's marker as `ci-agent:comment-kind=status trigger=<TRIGGER>`. */
const REVIEW_STATUS_MARKER = "<!-- ci-agent:comment-kind=status trigger=MR_ASSIGNED_REVIEW -->";
const TASK_RECORD_PREFIX = "- 完整任务记录: ";
/** reviewViewPageUrl (apps/server/src/modules/review-view/task.ts): `<PUBLIC_BASE_URL>/reviews/<encoded id>`. */
const REVIEW_VIEW_LINE = /^- 审查视图: (\S*\/reviews\/([^/\s]+))$/;

function hunkIdsOfDiff(response: ReviewViewResponse): string[] {
  return (response.diff?.files ?? []).flatMap((file) => file.hunks.map((hunk) => hunk.hunkId));
}

function hunkIdsOfUnits(response: ReviewViewResponse): string[] {
  return (response.content?.units ?? []).flatMap((unit) => unit.hunkIds);
}

describe("review-view e2e", () => {
  let manifest: RunManifest;
  let mrIid: number;
  let tasksBeforeReview: ReadonlySet<string>;
  let reviewTask: Task | undefined;
  let viewId: string | undefined;
  let viewTask: Task | undefined;
  let readyUnitCount = 0;

  beforeAll(async () => {
    manifest = createManifest(env.projectId);

    // §14.8: views are opt-in (the system layer starts at default_off). Set the
    // sandbox project itself to 「开启」 — the nearest layer, so no group
    // setting on the sandbox's namespace can override it — and fail here, not
    // three agent runs later, if the stack would still keep it off: the PUT
    // throws (409) under a system `disabled` or REVIEW_VIEW_ENABLED=false, and
    // REVIEW_VIEW_DISABLED_PROJECTS by id shows up as an `operator` decision.
    // Left on afterwards: only this file depends on it (the other files never
    // assert on the view link), and switching it back in afterAll would race
    // another pipeline's run against the same sandbox.
    const switched = await server.setProjectReviewView(env.projectId, "on");
    expect(switched).toMatchObject({
      mode: "on",
      lock: null,
      effective: { enabled: true, source: { layer: "project", projectId: env.projectId } },
    });
    // §20.2: the system default is 「打开时生成」, which would leave the view
    // waiting for a browser open this scenario never makes. The project's own
    // timing is set to 「立即生成」 so the writeback enqueues the view task.
    const timed = await server.setProjectReviewViewTiming(env.projectId, "immediate");
    expect(timed).toMatchObject({
      timing: "immediate",
      effectiveTiming: { timing: "immediate", source: { layer: "project", projectId: env.projectId } },
    });

    // R2: this scenario closes its MR, after which the lifecycle is CLOSED
    // for good — it must never share that MR with another case or file.
    const branchName = `e2e/review-view-${manifest.runId}`;
    await gitlab.createBranch(branchName);
    trackBranch(manifest, branchName);
    // REVIEW_TARGET_FILE line 3 is where fake-codex's review comment lands,
    // so the review writeback (which creates the view row) has a real
    // diff line to anchor on.
    await gitlab.commitFile({
      branch: branchName,
      filePath: REVIEW_TARGET_FILE,
      content: ["line one", "line two", "line three (review view)", ""].join("\n"),
      commitMessage: "e2e: seed review view target file",
    });
    const mr = await gitlab.createMr({
      sourceBranch: branchName,
      title: `E2E review view scenario (${manifest.runId})`,
      description: "Created by tests/e2e/review-view.e2e.ts. Safe to close/delete automatically.",
    });
    mrIid = mr.iid;
    trackMr(manifest, mrIid);
  });

  afterAll(async () => {
    const result = await cleanup(manifest, gitlab);
    if (!result.ok) {
      // eslint-disable-next-line no-console
      console.error("review-view e2e cleanup had errors:", result.errors);
    }
  });

  it("runs the bot review on the MR", async () => {
    // R1: id snapshot, never a timestamp cursor. Taken before the trigger so
    // both the review task and the view task it leads to are "new".
    tasksBeforeReview = await server.snapshotTaskIds();

    // R4: reviewer self-assignment must come from the BOT —
    // shouldConsiderBotSelfReviewTask (packages/gitlab/src/webhook.ts)
    // requires the actor to be the bot itself. Same trigger as mr-review.e2e.ts.
    const botUserId = await gitlab.botUserId(env.botUsername);
    await gitlab.setMrReviewers(mrIid, [botUserId]);

    reviewTask = await server.waitForNewTask(
      tasksBeforeReview,
      (task) => task.mergeRequest?.iid === mrIid && task.trigger === "MR_ASSIGNED_REVIEW",
      {
        until: ["COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 3_000,
        label: "MR_ASSIGNED_REVIEW completion",
      },
    );
    expect(reviewTask.status).toBe("COMPLETED");
  });

  it("links the review view on the line after the task record in the status note", async () => {
    expect(reviewTask, "the review case did not complete").toBeDefined();

    // The view row is created before the GitLab writeback and the link is
    // written with the review's status note, which lands after the task is
    // COMPLETED — the same chain reportWriteback budgets for.
    const link = await assertEventually(
      async () => {
        const notes = await gitlab.getMrNotes(mrIid);
        const statusNotes = notes.filter((note) => !note.system && note.body.includes(REVIEW_STATUS_MARKER));
        expect(statusNotes.length, "no MR_ASSIGNED_REVIEW status note yet").toBeGreaterThan(0);
        // The adjacency IS the assertion: a link elsewhere in the note fails.
        const followers = statusNotes.map((note) => {
          const lines = note.body.split("\n");
          const recordIndex = lines.findIndex((line) => line.startsWith(TASK_RECORD_PREFIX));
          return recordIndex >= 0 ? (lines[recordIndex + 1] ?? "") : undefined;
        });
        const match = followers
          .map((line) => (line === undefined ? null : REVIEW_VIEW_LINE.exec(line)))
          .find((found) => found !== null);
        expect(
          match,
          `no status note has the review view link right after "${TASK_RECORD_PREFIX.trim()}"; ` +
            `lines found there: ${JSON.stringify(followers)}`,
        ).toBeDefined();
        return { url: match![1]!, id: decodeURIComponent(match![2]!) };
      },
      { ...pollBudget(env.mode, "reportWriteback"), label: "review status note links the review view" },
    );

    viewId = link.id;
    expect(viewId).not.toBe("");
  });

  it("generates the view: MR_REVIEW_VIEW completes and the view is READY", async () => {
    expect(viewId, "no review view id was parsed from the status note").toBeDefined();
    const id = viewId!;

    // The view task is enqueued only after the writeback succeeds; the
    // pre-review snapshot keeps the match clock-skew-proof (R1).
    viewTask = await server.waitForNewTask(
      tasksBeforeReview,
      (task) => task.mergeRequest?.iid === mrIid && task.trigger === "MR_REVIEW_VIEW",
      {
        until: ["COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 3_000,
        label: "MR_REVIEW_VIEW completion",
      },
    );

    // The worker stores READY / FAILED / SUPERSEDED on the row before it
    // marks the task COMPLETED (modules/review-view/view-agent-task.ts complete), so a
    // single read is enough here.
    const response = await server.getReviewView(id);
    expect(
      response.view.status,
      `view ${id} is ${response.view.status}: ${response.view.statusReason ?? "<no reason>"}; ` +
        `fatal=${JSON.stringify(response.validation?.fatal ?? [])}`,
    ).toBe("READY");
    expect(response.view.viewTaskId).toBe(viewTask.id);
    expect(response.view.reviewTaskId).toBe(reviewTask!.id);
    expect(response.view.mergeRequestIid).toBe(mrIid);
    expect(response.readOnly).toBe(false);

    // Every hunk of the diff is placed in exactly one unit (rule V2).
    const diffHunks = hunkIdsOfDiff(response);
    expect(diffHunks.length, "the stored diff has no hunks").toBeGreaterThan(0);
    const unitHunks = hunkIdsOfUnits(response);
    expect([...unitHunks].sort()).toEqual([...diffHunks].sort());

    // §6.3 actions do not exist yet (REVIEW_VIEW_ACTIONS_AVAILABLE = false).
    expect(response.capabilities.approve).toBe(false);
    expect(response.capabilities.adopt).toBe(false);

    // §15: whatever the agent wrote, the server completes the reading order and
    // every unit's role, and the seed MR is small enough for the diff layout.
    const units = response.content?.units ?? [];
    expect([...(response.content?.readingOrder ?? [])].sort()).toEqual(units.map((unit) => unit.unitId).sort());
    expect(units.every((unit) => unit.role !== undefined)).toBe(true);
    expect(response.content?.layout).toBe("diff");

    // fake-codex's buildReviewView (fixtures/fake-agent/scenarios.mjs):
    // one unit with every hunk, self-assessed clean (§18.12), approve without items.
    expect(response.content?.batch.title).toBe(REVIEW_VIEW_BATCH_TITLE);
    expect(response.content?.units).toHaveLength(1);
    expect(response.content?.units[0]).toMatchObject({
      title: REVIEW_VIEW_UNIT_TITLE,
      tier: "human",
      selfAssessment: { level: "clean" },
      role: "core",
      suggestion: { verdict: "approve", items: [] },
    });
    expect(response.content?.readingOrder).toEqual(["u1"]);
    readyUnitCount = response.content?.units.length ?? 0;

    const ref = await server.getMergeRequestReviewView(env.projectId, mrIid);
    expect(ref).toEqual({ id, status: "READY" });
  });

  it("closing the MR makes the view read-only, keeps its content, and refuses regenerate", async () => {
    expect(viewId, "no review view id was parsed from the status note").toBeDefined();
    expect(readyUnitCount, "the view never reached READY").toBeGreaterThan(0);
    const id = viewId!;

    await gitlab.closeMr(mrIid);

    // R3: wait on the SERVER's own state, not GitLab's `state=closed`. The
    // view flips to CLOSED only once the close webhook reaches app.ts and
    // closeReviewViewsOfLifecycle runs, so polling the view is the positive
    // signal; same webhook hop the mr-review.e2e.ts close case budgets with
    // remoteState.
    const closed = await assertEventually(
      async () => {
        const response = await server.getReviewView(id);
        expect(response.view.status).toBe("CLOSED");
        return response;
      },
      { ...pollBudget(env.mode, "remoteState"), label: "review view CLOSED after the MR closed" },
    );
    expect(closed.readOnly).toBe(true);
    expect(closed.view.closedAt).toBeTruthy();
    expect(closed.capabilities.regenerate).toBe(false);
    expect(closed.content, "the closed view lost its content").toBeDefined();
    expect(closed.content!.units).toHaveLength(readyUnitCount);
    expect([...hunkIdsOfUnits(closed)].sort()).toEqual([...hunkIdsOfDiff(closed)].sort());

    const ref = await server.getMergeRequestReviewView(env.projectId, mrIid);
    expect(ref).toEqual({ id, status: "CLOSED" });

    const beforeRegenerate = await server.snapshotTaskIds({ mergeRequestIid: mrIid });
    const regenerate = await server.regenerateReviewView(id);
    expect(regenerate.status).toBe(409);
    expect(regenerate.body).toMatchObject({ error: "review_view_closed" });
    // The synchronous 409 above is the positive signal (R3): the handler has
    // finished, so a task it wrongly created would already be listed.
    expect(await server.listTasks({ mergeRequestIid: mrIid, excludeIds: beforeRegenerate })).toHaveLength(0);
  });
});
