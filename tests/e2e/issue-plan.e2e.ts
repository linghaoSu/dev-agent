// @covers webhook,worker,plan
//
// End-to-end scenario: driver creates an issue and assigns it to the bot
// (triggers the handoff note, apps/server/src/http/issue-plan.ts postIssueAssignmentHandoff),
// driver requests `/plan revise`, waits for the plan artifact to be
// annotatable, approves it (`/plan approve`), then verifies the resulting
// implementation task opens a Draft MR whose branch name follows
// ci-agent/issue-<iid>-task-<taskId prefix> (apps/server/src/worker-support/issue-plan.ts:90-93 approvedIssueBranchName).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadE2eEnv, taskTimeout } from "./support/env.ts";
import { GitLabE2eClient } from "./support/gitlab.ts";
import { E2eServerClient } from "./support/server.ts";
import { cleanup, createManifest, trackBranch, trackIssue, trackMr, type RunManifest } from "./support/manifest.ts";
import { assertEventually } from "./support/retry.ts";

const env = loadE2eEnv();
const gitlab = new GitLabE2eClient({
  gitlabUrl: env.gitlabUrl,
  projectId: env.projectId,
  sandboxPath: env.sandboxPath,
  botToken: env.botToken,
  driverToken: env.driverToken,
});
const server = new E2eServerClient({ baseUrl: env.baseUrl });


describe("issue-plan e2e", () => {
  let manifest: RunManifest;
  let issueIid: number;

  beforeAll(async () => {
    manifest = createManifest(env.projectId);

    const issue = await gitlab.createIssue({
      title: `E2E issue plan scenario (${manifest.runId})`,
      description: "Created by tests/e2e/issue-plan.e2e.ts. Safe to close automatically.",
    });
    issueIid = issue.iid;
    trackIssue(manifest, issueIid);
  });

  afterAll(async () => {
    const result = await cleanup(manifest, gitlab);
    if (!result.ok) {
      // eslint-disable-next-line no-console
      console.error("issue-plan e2e cleanup had errors:", result.errors);
    }
  });

  it("posts a handoff note when the bot is assigned to the issue", async () => {
    const botUserId = await gitlab.botUserId(env.botUsername);
    await gitlab.assignIssue(issueIid, [botUserId]);

    await assertEventually(
      async () => {
        const notes = await gitlab.getIssueNotes(issueIid);
        const hasHandoff = notes.some((note) => note.body.includes("CI Agent 已接手 issue"));
        expect(hasHandoff).toBe(true);
      },
      { attempts: 5, delayMs: 2_000, label: "issue assignment handoff note" },
    );
  });

  it("queues a plan task on /plan revise and reaches an annotatable approval", async () => {
    // Snapshot existing task ids instead of a timestamp cursor: the CI runner
    // and the e2e server are different hosts with an unpredictably-signed
    // clock skew (see TaskListFilter.excludeIds in support/server.ts).
    const beforeIds = await server.snapshotTaskIds({ issueIid });
    await gitlab.postIssueNote(issueIid, "/plan revise Please draft an implementation plan for this e2e issue.");

    const planTask = await server.waitForNewTask(
      beforeIds,
      (task) =>
        task.issue?.iid === issueIid &&
        (task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED"),
      {
        until: ["PENDING", "RUNNING", "COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "enqueue"),
        pollMs: 2_000,
        label: "/plan revise enqueue",
      },
    );
    expect(planTask.issue?.iid).toBe(issueIid);

    const completedPlanTask = await server.waitForTask(
      (task) => task.id === planTask.id,
      {
        until: ["COMPLETED"],
        timeoutMs: taskTimeout(env.mode, "completion"),
        pollMs: 3_000,
        label: "plan task completion",
      },
    );
    expect(completedPlanTask.status).toBe("COMPLETED");

    // links.plannotatorUrl is the "pending" sentinel (undefined) while
    // isPlanAnnotationPending(artifact) is true (apps/server/src/http/operator-api.ts);
    // waitForApprovalReady polls until that resolves and approvalStatus is PENDING.
    const approval = await server.waitForApprovalReady(
      (item) => item.type === "issue" && item.target.iid === issueIid,
      { timeoutMs: taskTimeout(env.mode, "approvalReady"), pollMs: 2_000, label: "issue plan approval ready" },
    );
    expect(approval.approvalStatus).toBe("PENDING");
    expect(approval.links.plannotatorUrl).toBeDefined();
  });

  it("runs the implementation task and opens a Draft MR after /plan approve", async () => {
    // Same clock-skew-proof id snapshot as the revise case above.
    const beforeIds = await server.snapshotTaskIds({ issueIid });
    await gitlab.postIssueNote(issueIid, "/plan approve");

    const implementationTask = await server.waitForNewTask(
      beforeIds,
      (task) =>
        task.issue?.iid === issueIid &&
        task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      {
        until: ["COMPLETED"],
        // Strictly below vitest's 180s mock testTimeout so a genuine hang
        // surfaces as waitForTask's diagnostic, not a bare vitest kill.
        timeoutMs: taskTimeout(env.mode, "longCompletion"),
        pollMs: 3_000,
        label: "ISSUE_PLAN_APPROVED_IMPLEMENTATION completion",
      },
    );
    expect(implementationTask.status).toBe("COMPLETED");

    // Branch naming contract: ci-agent/issue-<iid>-task-<taskId prefix>
    // (apps/server/src/worker-support/issue-plan.ts:90-93 approvedIssueBranchName()).
    const expectedBranchPrefix = `ci-agent/issue-${issueIid}-task-${implementationTask.id.slice(0, 8)}`;

    await assertEventually(
      async () => {
        const mrs = await gitlab.findMrs({ sourceBranchStartsWith: expectedBranchPrefix });
        expect(mrs.length).toBeGreaterThan(0);
        for (const mr of mrs) {
          trackMr(manifest, mr.iid);
          trackBranch(manifest, mr.source_branch);
        }
      },
      // The Draft MR is created *after* the task flips COMPLETED and GitLab's
      // MR list is eventually consistent, so widen this window.
      { attempts: 10, delayMs: 3_000, label: "Draft MR for approved issue plan" },
    );
  });
});
