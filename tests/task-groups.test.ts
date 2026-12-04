import { describe, expect, it } from "vitest";

import {
  compareTaskGroups,
  foldReviewViewTasks,
  isTaskGroupRow,
  parseTaskGroupKey,
  reviewViewOwnerTaskId,
  summarizeScanBatch,
  summarizeTaskGroup,
  taskGroupComesAfterCursor,
  taskGroupKey,
  taskGroupKeyWithoutId,
  type Task,
} from "../packages/shared/src/index.ts";

function task(id: string, patch: Partial<Task> = {}): Task {
  return {
    id,
    trigger: "MR_UPDATED_REVIEW",
    status: "COMPLETED",
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: { iid: 45, title: "Add feature", sourceBranch: "feature", targetBranch: "main" },
    agent: "codex",
    dedupeKey: id,
    payload: {},
    createdAt: "2026-11-05T00:00:00.000Z",
    updatedAt: "2026-11-05T00:00:00.000Z",
    ...patch,
  } as Task;
}

function viewTask(id: string, owner: string, createdAt: string): Task {
  return task(id, { trigger: "MR_REVIEW_VIEW", createdAt, payload: { reviewView: { viewId: `v-${id}`, reviewTaskId: owner, coldStart: false } } });
}

describe("task group keys", () => {
  it("keys MR tasks by MR, issue tasks by issue, and project-level tasks by project and trigger — the MR winning", () => {
    expect(taskGroupKey(task("a"))).toBe("mr:123:45");
    expect(taskGroupKey(task("b", { mergeRequest: undefined, issue: { iid: 7 } }))).toBe("issue:123:7");
    expect(taskGroupKey(task("c", { issue: { iid: 7 } }))).toBe("mr:123:45");
    expect(taskGroupKey(task("d", { mergeRequest: undefined }))).toBe("project:123:MR_UPDATED_REVIEW");
  });

  it("puts a project's harvests (daily, manual and backfill) in one group, and change notices in another", () => {
    const { mergeRequest: _mr, ...bare } = task("x");
    const harvest = (id: string, payload: unknown, projectId = 123): Task =>
      ({ ...bare, id, trigger: "PROFILE_HARVEST", payload, project: { id: projectId, pathWithNamespace: "group/project" } });
    const keys = new Set([
      taskGroupKey(harvest("h1", { profileHarvest: { manual: false } })),
      taskGroupKey(harvest("h2", { profileHarvest: { manual: true } })),
      taskGroupKey(harvest("h3", { profileHarvest: { manual: false, backfill: { batch: 2 } } })),
    ]);
    expect([...keys]).toEqual(["project:123:PROFILE_HARVEST"]);
    expect(taskGroupKey(harvest("h4", {}, 9))).toBe("project:9:PROFILE_HARVEST");
    expect(taskGroupKey({ ...bare, id: "n1", trigger: "PROFILE_CHANGE_NOTICE", payload: { changeNotice: { mergeRequestIid: 4, manual: false } } }))
      .toBe("project:123:PROFILE_CHANGE_NOTICE");
  });

  it("knows the key before the row exists unless it names the task's own id", () => {
    const { mergeRequest: _mr, ...bare } = task("x");
    expect(taskGroupKeyWithoutId({ ...bare, trigger: "PROFILE_HARVEST" })).toBe("project:123:PROFILE_HARVEST");
    expect(taskGroupKeyWithoutId(task("a"))).toBe("mr:123:45");
    expect(taskGroupKeyWithoutId({ ...bare, trigger: "PROFILE_DEPENDENCY_SCAN", payload: { profileDependencyScan: { kind: "manifest-sweep" } } })).toBeUndefined();
    expect(taskGroupKeyWithoutId({ ...bare, trigger: "PROFILE_DEPENDENCY_SCAN", payload: { profileDependencyScan: { kind: "symbols", batchTaskId: "b" } } })).toBe("scan:b");
    expect(taskGroupKeyWithoutId({ project: { id: 1 } })).toBeUndefined();
    expect(taskGroupKey({ id: "t", project: { id: 1 } })).toBe("task:t");
  });

  it("summarizes a project-level group with its project and no iid", () => {
    const { mergeRequest: _mr, ...bare } = task("x");
    const rows: Task[] = [
      { ...bare, id: "h2", trigger: "PROFILE_HARVEST", status: "FAILED", createdAt: "2026-11-05T00:00:02.000Z" },
      { ...bare, id: "h1", trigger: "PROFILE_HARVEST", status: "COMPLETED", createdAt: "2026-11-05T00:00:01.000Z" },
    ];
    const summary = summarizeTaskGroup("project:123:PROFILE_HARVEST", rows);
    expect(summary).toMatchObject({ kind: "project", taskCount: 2, lastActivityAt: "2026-11-05T00:00:02.000Z", project: { id: 123 } });
    expect(summary.latestTask.id).toBe("h2");
    expect(summary.iid).toBeUndefined();
  });

  it("parses exactly the keys it produces", () => {
    expect(parseTaskGroupKey("mr:123:45")).toEqual({ kind: "mr", projectId: 123, iid: 45 });
    expect(parseTaskGroupKey("issue:1:2")).toEqual({ kind: "issue", projectId: 1, iid: 2 });
    expect(parseTaskGroupKey("project:123:PROFILE_HARVEST")).toEqual({ kind: "project", projectId: 123, trigger: "PROFILE_HARVEST" });
    expect(parseTaskGroupKey("task:abc")).toEqual({ kind: "task", taskId: "abc" });
    for (const bad of ["", "mr:1", "mr:a:1", "task:", "pipeline:1:2", "project:1:", "project:a:PROFILE_HARVEST", "project:1:profile"]) {
      expect(parseTaskGroupKey(bad), bad).toBeUndefined();
    }
  });

  it("orders groups newest activity first with the key as tiebreak, and cursors agree with the order", () => {
    const groups = [
      { lastActivityAt: "2026-11-05T00:00:01.000Z", key: "mr:1:1" },
      { lastActivityAt: "2026-11-05T00:00:02.000Z", key: "mr:1:2" },
      { lastActivityAt: "2026-11-05T00:00:01.000Z", key: "mr:1:3" },
    ];
    const sorted = [...groups].sort(compareTaskGroups);
    expect(sorted.map((group) => group.key)).toEqual(["mr:1:2", "mr:1:3", "mr:1:1"]);
    for (const [index, cursor] of sorted.entries()) {
      expect(sorted.filter((group) => taskGroupComesAfterCursor(group, cursor))).toEqual(sorted.slice(index + 1));
    }
  });
});

describe("dependency-scan batches (project-profile §2.7.7)", () => {
  const { mergeRequest: _mr, ...bare } = task("x");
  const scan = (id: string, payload: Record<string, unknown>, patch: Partial<Task> = {}): Task => ({ ...bare, id, trigger: "PROFILE_DEPENDENCY_SCAN", payload: { profileDependencyScan: payload }, ...patch });

  it("groups a sweep and the symbol scans it queued under the sweep's id", () => {
    expect(taskGroupKey(scan("sweep-1", { kind: "manifest-sweep" }))).toBe("scan:sweep-1");
    expect(taskGroupKey(scan("sym-1", { kind: "symbols", batchTaskId: "sweep-1" }))).toBe("scan:sweep-1");
    // Written before batch ids existed: a batch of its own.
    expect(taskGroupKey(scan("sym-old", { kind: "symbols" }))).toBe("scan:sym-old");
    expect(parseTaskGroupKey("scan:sweep-1")).toEqual({ kind: "scan", batchTaskId: "sweep-1" });
  });

  it("counts projects and progress without the sweep itself", () => {
    const rows = [
      scan("sweep-1", { kind: "manifest-sweep" }, { status: "COMPLETED", project: { id: 1, pathWithNamespace: "a/one" } }),
      scan("s1", { kind: "symbols", batchTaskId: "sweep-1" }, { status: "COMPLETED", project: { id: 2, pathWithNamespace: "a/two" } }),
      scan("s2", { kind: "symbols", batchTaskId: "sweep-1" }, { status: "FAILED", project: { id: 3, pathWithNamespace: "a/three" } }),
      scan("s3", { kind: "symbols", batchTaskId: "sweep-1" }, { status: "RUNNING", project: { id: 4, pathWithNamespace: "a/four" } }),
    ];
    expect(summarizeScanBatch(rows)).toEqual({ projects: 3, completed: 1, failed: 1, active: 1 });
    expect(summarizeTaskGroup("scan:sweep-1", rows)).toMatchObject({ kind: "scan", taskCount: 4, scanBatch: { projects: 3 } });
  });
});

describe("review-view folding", () => {
  it("reads the owning review from a view task's payload only", () => {
    expect(reviewViewOwnerTaskId(viewTask("v", "r", "2026-11-05T00:00:00.000Z"))).toBe("r");
    expect(reviewViewOwnerTaskId(task("r", { payload: { reviewView: { reviewTaskId: "x" } } }))).toBeUndefined();
    expect(reviewViewOwnerTaskId(task("v", { trigger: "MR_REVIEW_VIEW", payload: {} }))).toBeUndefined();
    expect(isTaskGroupRow(viewTask("v", "r", "2026-11-05T00:00:00.000Z"))).toBe(false);
  });

  it("attaches view tasks to their review, newest first, and keeps orphans as rows", () => {
    const review = task("review", { createdAt: "2026-11-05T00:00:01.000Z" });
    const regenerated = viewTask("view-2", "review", "2026-11-05T00:00:04.000Z");
    const first = viewTask("view-1", "review", "2026-11-05T00:00:02.000Z");
    const orphan = viewTask("view-x", "retention-deleted", "2026-11-05T00:00:03.000Z");
    const rows = foldReviewViewTasks([regenerated, orphan, first, review]);
    expect(rows.map((row) => row.task.id)).toEqual(["view-x", "review"]);
    expect(rows[1]!.viewTasks.map((item) => item.id)).toEqual(["view-2", "view-1"]);
  });

  it("summarizes a group from its newest row, taking the title from the newest row that has one", () => {
    const rows = [
      task("new", { createdAt: "2026-11-05T00:00:02.000Z", mergeRequest: { iid: 45, sourceBranch: "f", targetBranch: "m" } }),
      task("old", { createdAt: "2026-11-05T00:00:01.000Z" }),
    ];
    expect(summarizeTaskGroup("mr:123:45", rows)).toMatchObject({
      key: "mr:123:45",
      kind: "mr",
      iid: 45,
      title: "Add feature",
      taskCount: 2,
      lastActivityAt: "2026-11-05T00:00:02.000Z",
      latestTask: { id: "new" },
    });
  });
});
