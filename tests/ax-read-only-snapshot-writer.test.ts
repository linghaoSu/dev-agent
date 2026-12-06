// Phase 2 2.3-2: the review view and its comparison (read-only snapshot tasks) hold no MR workspace writer on AX; every
// other task keeps the writer it held, and a Session on any task keeps taking the MR writer. No module is mocked.
import { describe, expect, it, vi } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import * as writer from "../apps/server/src/runtime/ax/workspace/ax-workspace-writer.ts";
import { axIssueWorkspaceWriterKey, axMergeRequestWriterKey } from "../apps/server/src/runtime/ax/workspace/writer-keys.ts";
import { finishTaskAxWorkspaceWriter } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { TRIGGER_TRAITS } from "../apps/server/src/trigger-traits.ts";
import { defaultTaskHandlers } from "./helpers/enforce-worker.ts";

const project = { id: 7, pathWithNamespace: "fe/app" };
const mergeRequest = { iid: 482, title: "t", sourceBranch: "f", targetBranch: "main" };
const mrTask = (trigger: Task["trigger"]) => ({ id: `task-${trigger}`, trigger, project, mergeRequest }) as unknown as Task;
const base = { taskId: "task", runOwner: "owner-1", attemptId: "agent-1" };
const mrKey = axMergeRequestWriterKey(7, 482);

describe("read-only snapshot tasks and the AX workspace writer", () => {
  it.each(["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE"] as const)("%s has no workspace writer and its agent stage claims none", (trigger) => {
    const task = mrTask(trigger);
    expect(writer.isAxReadOnlySnapshotTask(task)).toBe(true);
    expect(writer.axWorkspaceWriterKey(task)).toBeUndefined();
    expect(writer.axWorkspaceWriterFlag(task, mrKey)).toEqual({});
    expect(writer.axWorkspaceWriterClaim(task, base)).toBeUndefined();
    expect(writer.axAgentStageWriterClaim(task, base)).toBeUndefined();
    // A Session opened on it still takes the MR writer: a Session may change the workspace.
    expect(writer.axMergeRequestWriterClaim(task, base)).toEqual({ ...base, key: mrKey, mrWriter: true });
  });

  it.each(["SLASH_REVIEW", "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "MR_REVIEW_FOLLOWUP", "MR_FIX_PLAN", "MR_FIX_PLAN_REVISED",
    "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "MR_AUTO_FIX", "SLASH_FIX", "SLASH_BATCH", "CI_REBASE", "MR_REVIEW_VIEW_HOVER"] as const)(
    "%s keeps the MR writer it held", (trigger) => {
      const task = mrTask(trigger);
      expect(writer.isAxReadOnlySnapshotTask(task)).toBe(false);
      expect(writer.axWorkspaceWriterKey(task)).toBe(mrKey);
      expect(writer.axAgentStageWriterClaim(task, base)).toEqual(writer.axMergeRequestWriterClaim(task, base));
      expect(writer.axAgentStageWriterClaim(task, base)).toEqual({ ...base, key: mrKey, mrWriter: true });
    });

  it("keeps an Issue task's own writer key and still takes no writer for its agent stage", () => {
    const task = { id: "task-issue", trigger: "ISSUE_ASSIGNED_PLAN", project, issue: { iid: 9, title: "t" } } as unknown as Task;
    expect(writer.axWorkspaceWriterKey(task)).toBe(axIssueWorkspaceWriterKey("task-issue"));
    expect(writer.axAgentStageWriterClaim(task, base)).toBeUndefined();
  });

  it("treats a task without a trigger as before (helpers called with a bare identity)", () => {
    const task = { id: "task-mr", project, mergeRequest } as unknown as Task;
    expect(writer.isAxReadOnlySnapshotTask(task)).toBe(false);
    expect(writer.axWorkspaceWriterKey(task)).toBe(mrKey);
  });
});

describe("finishTaskAxWorkspaceWriter for a read-only snapshot task", () => {
  it("never looks up or releases the MR's writer row, which belongs to another task", async () => {
    const findUnique = vi.fn(async () => ({ key: mrKey, token: "review-token", taskId: "review-task", attemptId: "agent-review" }));
    const db = { axCredentialReservation: { findUnique }, $transaction: vi.fn() };
    await finishTaskAxWorkspaceWriter({ store: { getTask: async () => mrTask("MR_REVIEW_VIEW") }, db: db as never, taskId: "task-MR_REVIEW_VIEW", runOwner: "owner-1" });
    expect(findUnique).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

/**
 * !622 review: the read-only snapshot list in ax-workspace-writer.ts stays the set of triggers whose agent handler runs in a
 * snapshot. The registry is the production one: the composition root's moduleTaskHandlers() through
 * createTaskHandlerRegistry, which refuses to build unless every module trigger is claimed (helpers/enforce-worker.ts).
 */
describe("read-only snapshot triggers follow the task handler registry", () => {
  it("equal the triggers whose registered agent handler declares workspace: \"snapshot\"", () => {
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token" });
    const { registry } = defaultTaskHandlers(new InMemoryStore(), config, {});
    const triggers = Object.keys(TRIGGER_TRAITS) as Task["trigger"][];
    const snapshotHandled = triggers.filter((trigger) => {
      const handler = registry.forTrigger(trigger);
      return handler?.kind === "agent" && handler.workspace === "snapshot";
    });
    const readOnly = triggers.filter((trigger) => writer.isAxReadOnlySnapshotTask({ trigger }));
    expect(new Set(readOnly)).toEqual(new Set(snapshotHandled));
    // Not vacuous: both sides are the review view and its comparison today.
    expect([...snapshotHandled].sort()).toEqual(["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE"]);
  });
});
