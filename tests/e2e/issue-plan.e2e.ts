// @covers webhook,worker,plan
//
// End-to-end scenario: driver creates an issue and assigns it to the bot
// (triggers the handoff note, apps/server/src/http/issue-plan.ts postIssueAssignmentHandoff),
// driver requests `/plan revise`, waits for the plan artifact to be
// annotatable, approves it (`/plan approve`), then verifies the resulting
// implementation task opens a Draft MR whose branch name follows
// ci-agent/issue-<iid>-task-<taskId prefix> (apps/server/src/worker-support/issue-plan.ts:90-93 approvedIssueBranchName).
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadE2eEnv, taskTimeout } from "./support/env.ts";
import { GitLabE2eClient } from "./support/gitlab.ts";
import { E2eServerClient } from "./support/server.ts";
import { cleanup, createManifest, trackBranch, trackIssue, trackMr, type RunManifest } from "./support/manifest.ts";
import type { Task, TaskStatus, TriggerType } from "../../packages/shared/src/types.ts";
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


// Four serial commands and two annotation waits each retain their existing budget.
const retryScenarioTimeout = 4 * (taskTimeout(env.mode, "enqueue") + taskTimeout(env.mode, "completion"))
  + 2 * taskTimeout(env.mode, "approvalReady") + 90_000; // Draft lookup, HTTP and cleanup.

it("retries an approved Issue in a clean Docker workspace and creates one Draft", async () => {
  const manifest = createManifest(env.projectId);
  let branchPrefix: string | undefined;
  let scenarioFailed = false;
  try {
    const issue = await gitlab.createIssue({
      title: `E2E issue retry scenario (${manifest.runId})`,
      description: "Exercise revision and retry on a new Issue.",
    });
    const issueIid = issue.iid;
    trackIssue(manifest, issueIid);
    branchPrefix = `ci-agent/issue-${issueIid}-task-`;

    async function runCommand(note: string, trigger: TriggerType, status: TaskStatus) {
      const before = await server.snapshotTaskIds({ issueIid });
      await gitlab.postIssueNote(issueIid, note);
      const queued = await server.waitForNewTask(before, (task) => task.issue?.iid === issueIid && task.trigger === trigger, {
        until: ["PENDING", "RUNNING", status],
        timeoutMs: taskTimeout(env.mode, "enqueue"),
        label: `${trigger} enqueue`,
      });
      const finished = await server.waitForTask((task) => task.id === queued.id, {
        until: [status],
        timeoutMs: taskTimeout(env.mode, "completion"),
        label: `${trigger} ${status}`,
      });
      const task = await server.getTask(finished.id);
      const payload = task.payload as { runnerRoute?: string; runnerSandbox?: unknown };
      expect(payload.runnerRoute ?? "docker").toBe("docker");
      expect(payload.runnerSandbox).toBeUndefined();
      expect(task.workspacePath).toBeTruthy();
      return task;
    }

    const approvalFor = (task: Task) => server.waitForApprovalReady(
      (item) => item.type === "issue" && item.target.iid === issueIid && item.task.id === task.id,
      { timeoutMs: taskTimeout(env.mode, "approvalReady"), label: "specific revision artifact" },
    );
    const initial = await runCommand("/plan revise Draft an implementation plan.", "ISSUE_PLAN_REVISED", "COMPLETED");
    const initialApproval = await approvalFor(initial);
    const revised = await runCommand("/plan revise Include a rollback step.", "ISSUE_PLAN_REVISED", "COMPLETED");
    const approval = await approvalFor(revised);
    expect(approval.id).not.toBe(initialApproval.id);
    expect(revised.payload).toMatchObject({
      runnerContextReuse: { previous: { source: "plan_artifact", artifactId: initialApproval.id, taskId: initial.id } },
    });

    const failed = await runCommand("/plan approve", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "FAILED");
    const { approvedPlan } = failed.payload as {
      approvedPlan: { artifactId: string; planHash: string; publicSourceUrl: string };
    };
    expect(approvedPlan).toMatchObject({ artifactId: approval.id, planHash: approval.planHash });
    const previousLogs = await server.getTaskLogs(failed.id);
    expect(previousLogs.some(({ message }) => message.includes("issue retry fixture stopped before writeback"))).toBe(true);
    const premature = await gitlab.findMrs({ sourceBranchStartsWith: branchPrefix });
    for (const mr of premature) {
      trackMr(manifest, mr.iid);
      trackBranch(manifest, mr.source_branch);
    }
    expect(premature).toHaveLength(0);

    // The generated Markdown heading comes from the artifact writer, not the fake CLI transcript.
    const artifactHeading = `# Issue #${issueIid} Implementation Plan`;
    const source = new URL(approvedPlan.publicSourceUrl);
    const response = await fetch(new URL(source.pathname + source.search, env.baseUrl), { redirect: "error" });
    expect(response.status).toBe(200);
    const markdown = await response.text();
    expect(markdown).toContain(artifactHeading);
    expect(createHash("sha256").update(markdown).digest("hex")).toBe(approvedPlan.planHash);
    expect((await server.getTaskLogs(revised.id)).filter(({ stream }) => stream === "stdout")
      .some(({ message }) => message.includes(artifactHeading))).toBe(false);

    const retry = await runCommand("/plan approve", "ISSUE_PLAN_APPROVED_IMPLEMENTATION", "COMPLETED");
    expect(retry.payload).toMatchObject({
      approvedPlan: {
        artifactId: approvedPlan.artifactId,
        planHash: approvedPlan.planHash,
        publicSourceUrl: approvedPlan.publicSourceUrl,
        previousTaskId: failed.id,
      },
    });
    expect((await server.getTaskLogs(retry.id)).some(({ message }) => message.includes("issue retry observed a clean workspace"))).toBe(true);

    await assertEventually(async () => {
      const mrs = await gitlab.findMrs({ sourceBranchStartsWith: branchPrefix });
      for (const mr of mrs) {
        trackMr(manifest, mr.iid);
        trackBranch(manifest, mr.source_branch);
      }
      expect(mrs).toHaveLength(1);
      expect(mrs[0]).toMatchObject({ draft: true, source_branch: `${branchPrefix}${retry.id.slice(0, 8)}` });
    }, { attempts: 10, delayMs: 3_000, label: "single Draft for the retried Issue" });
  } catch (error) {
    scenarioFailed = true;
    throw error;
  } finally {
    const cleanupErrors: string[] = [];
    if (branchPrefix) {
      const discovery = await Promise.allSettled([
        gitlab.findMrs({ sourceBranchStartsWith: branchPrefix }).then(mrs => {
          for (const mr of mrs) trackMr(manifest, mr.iid);
        }),
        gitlab.findBranchesByPrefix(branchPrefix).then(branches => {
          for (const branch of branches) trackBranch(manifest, branch);
        }),
      ]);
      if (discovery[0]?.status === "rejected") cleanupErrors.push("Draft discovery failed");
      if (discovery[1]?.status === "rejected") cleanupErrors.push("branch discovery failed");
    }
    try {
      const result = await cleanup(manifest, gitlab);
      if (!result.ok) cleanupErrors.push(`cleanup failed for ${result.errors.length} objects`);
    } catch {
      cleanupErrors.push("sandbox cleanup could not start");
    }
    if (cleanupErrors.length) {
      const message = `Isolated Issue cleanup: ${cleanupErrors.join(", ")}`;
      if (scenarioFailed) console.error(message);
      else throw new Error(message);
    }
  }
}, retryScenarioTimeout);
