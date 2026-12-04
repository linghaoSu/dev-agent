import { describe, expect, it } from "vitest";

import type { Task } from "../apps/web/src/api.ts";
import {
  activeTaskIdInRow,
  clickParentRow,
  findSelectedRow,
  groupOfSelection,
  mergeTaskGroups,
  needsLocate,
  nestReviewViewRows,
  isExpandableGroup,
  placeSelection,
  projectTaskRowLabel,
  reviewViewChildStatusText,
  taskGroupTargetLabel,
  visibleChildRows,
  type TaskGroup,
  type TaskGroupChildRow,
} from "../apps/web/src/task-groups.ts";

function task(id: string, createdAt = "2026-11-05T00:00:00.000Z"): Task {
  return {
    id,
    trigger: "MR_UPDATED_REVIEW",
    status: "COMPLETED",
    project: { id: 123, pathWithNamespace: "group/project" },
    agent: "codex",
    dedupeKey: id,
    payload: {},
    createdAt,
    updatedAt: createdAt,
  } as Task;
}

function group(key: string, lastActivityAt: string, latestId = `${key}-latest`): TaskGroup {
  const kind = key.startsWith("mr:") ? "mr" : key.startsWith("issue:") ? "issue" : "task";
  return {
    key,
    kind,
    project: { id: 123, pathWithNamespace: "group/project" },
    ...(kind === "task" ? {} : { iid: Number(key.split(":")[2]) }),
    taskCount: 1,
    lastActivityAt,
    latestTask: task(latestId, lastActivityAt),
  };
}

describe("grouped task queue (console)", () => {
  it("merges pages and located groups into one ordered list, keeping the fresher copy", () => {
    const stale = group("mr:123:1", "2026-11-05T00:00:01.000Z", "old");
    const fresh = group("mr:123:1", "2026-11-05T00:00:09.000Z", "new");
    const other = group("issue:123:7", "2026-11-05T00:00:05.000Z");
    const located = group("mr:123:2", "2026-11-04T00:00:00.000Z");
    const merged = mergeTaskGroups([fresh, other], [stale, located]);
    expect(merged.map((item) => item.key)).toEqual(["mr:123:1", "issue:123:7", "mr:123:2"]);
    expect(merged[0]!.latestTask.id).toBe("new");
  });

  // a previous review review (discussion 0e1f26cf): a task finishing does not change
  // createdAt, so the refreshed page summary and an older located copy tie on
  // lastActivityAt — and the located copy, merged last, kept the parent row on
  // RUNNING forever.
  it("prefers the page summary over a located copy with the same activity time", () => {
    const at = "2026-11-05T00:00:05.000Z";
    const running = { ...group("mr:123:1", at, "fix"), latestTask: { ...task("fix", at), status: "RUNNING" as const } };
    const completed = { ...group("mr:123:1", at, "fix"), latestTask: { ...task("fix", at), status: "COMPLETED" as const } };
    // The hook's order: pages first, then located groups.
    const merged = mergeTaskGroups([completed], [running]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.latestTask.status).toBe("COMPLETED");
    // A strictly newer copy still wins, whichever list it is in.
    const newer = group("mr:123:1", "2026-11-05T00:00:09.000Z", "newer");
    expect(mergeTaskGroups([completed], [newer])[0]!.latestTask.id).toBe("newer");
  });

  // a previous review review (discussion 531e86c2): right after a filter switch the
  // effect still sees the previous filter's pages and rows; placing against
  // them marked the selection as placed, so the new filter never located it.
  it("waits for the current filter's data before placing a deep-linked selection", () => {
    const old = group("mr:123:1", "2026-11-05T00:00:05.000Z", "target");
    const rows = new Map([["mr:123:1", [{ task: task("target") }]]]);
    expect(placeSelection({
      selectedId: "target",
      filter: "failed",
      pages: { filter: "all", groups: [old] },
      located: { filter: "all", groups: [] },
      rows: { filter: "all", byKey: rows },
      aliases: new Map(),
    })).toEqual({ kind: "wait" });
    // Once the failed page arrives without the group, it is located.
    expect(placeSelection({
      selectedId: "target",
      filter: "failed",
      pages: { filter: "failed", groups: [] },
      located: { filter: "all", groups: [] },
      rows: { filter: "all", byKey: rows },
      aliases: new Map(),
    })).toEqual({ kind: "locate" });
    // And data of the current filter places it directly.
    expect(placeSelection({
      selectedId: "target",
      filter: "failed",
      pages: { filter: "failed", groups: [old] },
      located: { filter: "failed", groups: [] },
      rows: { filter: "failed", byKey: rows },
      aliases: new Map(),
    })).toEqual({ kind: "row", groupKey: "mr:123:1" });
    expect(placeSelection({
      selectedId: "target",
      filter: "failed",
      pages: { filter: "failed", groups: [old] },
      located: { filter: "failed", groups: [] },
      rows: { filter: "all", byKey: rows },
      aliases: new Map(),
    })).toEqual({ kind: "group", group: old });
  });

  it("labels parent rows by MR, issue, or project for a lone task", () => {
    expect(taskGroupTargetLabel(group("mr:123:64", "2026-11-05T00:00:00.000Z"))).toBe("!64");
    expect(taskGroupTargetLabel(group("issue:123:24", "2026-11-05T00:00:00.000Z"))).toBe("#24");
    expect(taskGroupTargetLabel(group("task:abc", "2026-11-05T00:00:00.000Z"))).toBe("group/project");
  });

  it("shows a project-level group as one expandable row named after its trigger", () => {
    const harvests: TaskGroup = {
      key: "project:123:PROFILE_HARVEST",
      kind: "project",
      project: { id: 123, pathWithNamespace: "group/project" },
      taskCount: 6,
      lastActivityAt: "2026-11-05T00:00:00.000Z",
      latestTask: { ...task("h6"), trigger: "PROFILE_HARVEST" },
    };
    expect(isExpandableGroup(harvests)).toBe(true);
    expect(taskGroupTargetLabel(harvests)).toBe("画像收集");
    expect(taskGroupTargetLabel({ ...harvests, key: "project:123:PROFILE_CHANGE_NOTICE", latestTask: { ...task("n"), trigger: "PROFILE_CHANGE_NOTICE" } })).toBe("变更须知");
    // A project-level trigger without a name of its own still gets a row label.
    expect(taskGroupTargetLabel({ ...harvests, key: "project:123:SKILL_COMMAND", latestTask: { ...task("s"), trigger: "SKILL_COMMAND" } })).toBe("SKILL_COMMAND");
    expect(clickParentRow(harvests, new Set())).toEqual({ expanded: new Set([harvests.key]), select: "h6" });
  });

  it("tells a backfill batch, a manual harvest and the daily harvest apart inside the group", () => {
    const harvest = (payload: unknown) => ({ trigger: "PROFILE_HARVEST", payload });
    expect(projectTaskRowLabel(harvest({ profileHarvest: { manual: false, backfill: { batch: 3 } } }))).toBe("历史回填 · 第 3 批");
    expect(projectTaskRowLabel(harvest({ profileHarvest: { manual: true } }))).toBe("手动收集");
    expect(projectTaskRowLabel(harvest({ profileHarvest: { manual: false } }))).toBe("每日收集");
    expect(projectTaskRowLabel({ trigger: "PROFILE_CHANGE_NOTICE", payload: { changeNotice: { mergeRequestIid: 12, manual: true } } })).toBe("!12 · 手动生成");
    expect(projectTaskRowLabel({ trigger: "PROFILE_CHANGE_NOTICE", payload: {} })).toBeUndefined();
    expect(projectTaskRowLabel({ trigger: "MR_UPDATED_REVIEW", payload: {} })).toBeUndefined();
  });

  describe("selecting rows", () => {
    const review: TaskGroupChildRow = {
      task: task("review"),
      reviewView: { viewId: "v", status: "READY", viewTaskId: "view-task", viewTaskStatus: "COMPLETED" },
    };
    const rows = new Map<string, TaskGroupChildRow[]>([["mr:123:1", [{ task: task("fix") }, review]]]);

    it("finds a row by its own id, by its folded view task, or by a located alias", () => {
      expect(findSelectedRow("fix", rows)).toEqual({ groupKey: "mr:123:1", rowTaskId: "fix" });
      expect(findSelectedRow("view-task", rows)).toEqual({ groupKey: "mr:123:1", rowTaskId: "review" });
      // An older, regenerated view task is not on the row; the server's answer is.
      expect(findSelectedRow("older-view", rows, new Map([["older-view", "review"]]))).toEqual({ groupKey: "mr:123:1", rowTaskId: "review" });
      expect(findSelectedRow("elsewhere", rows)).toBeUndefined();
      expect(findSelectedRow(null, rows)).toBeUndefined();
    });

    it("asks the server only when nothing loaded places the selection", () => {
      const groups = [group("mr:123:1", "2026-11-05T00:00:00.000Z", "fix"), group("issue:123:7", "2026-11-04T00:00:00.000Z")];
      expect(groupOfSelection("issue:123:7-latest", groups)?.key).toBe("issue:123:7");
      expect(needsLocate("view-task", groups, rows, new Map())).toBe(false);
      expect(needsLocate("issue:123:7-latest", groups, new Map(), new Map())).toBe(false);
      expect(needsLocate("very-old-task", groups, rows, new Map())).toBe(true);
      expect(needsLocate(null, groups, rows, new Map())).toBe(false);
    });
  });

  describe("clicking a parent row", () => {
    const mr = group("mr:123:1", "2026-11-05T00:00:00.000Z", "newest");

    it("expands a collapsed group and selects its newest matching task", () => {
      const click = clickParentRow(mr, new Set(["issue:123:7"]));
      expect([...click.expanded].sort()).toEqual(["issue:123:7", "mr:123:1"]);
      expect(click.select).toBe("newest");
    });

    it("collapses an expanded group without moving the selection", () => {
      const click = clickParentRow(mr, new Set(["mr:123:1"]));
      expect([...click.expanded]).toEqual([]);
      expect(click.select).toBeUndefined();
    });

    it("selects a lone task without expanding anything", () => {
      const lone = group("task:abc", "2026-11-05T00:00:00.000Z", "abc");
      expect(clickParentRow(lone, new Set())).toEqual({ expanded: new Set(), select: "abc" });
    });
  });

  it("shows the newest task while a group's rows are still loading, then the fetched rows", () => {
    const mr = group("mr:123:1", "2026-11-05T00:00:00.000Z", "newest");
    expect(visibleChildRows(mr, new Map()).map((row) => row.task.id)).toEqual(["newest"]);
    const loaded = new Map([["mr:123:1", [{ task: task("a") }, { task: task("b") }]]]);
    expect(visibleChildRows(mr, loaded).map((row) => row.task.id)).toEqual(["a", "b"]);
  });
  describe("review-view tasks nested under their review", () => {
    function viewTask(id: string, reviewTaskId: string, createdAt: string, status: Task["status"] = "RUNNING"): Task {
      return {
        ...task(id, createdAt),
        trigger: "MR_REVIEW_VIEW",
        status,
        payload: { reviewView: { viewId: `view-of-${id}`, reviewTaskId, coldStart: false } },
      } as Task;
    }

    it("moves a view task that came back as its own row under its review", () => {
      const rows: TaskGroupChildRow[] = [
        { task: viewTask("view-2", "review", "2026-11-05T00:00:03.000Z") },
        { task: task("fix", "2026-11-05T00:00:02.000Z") },
        {
          task: task("review", "2026-11-05T00:00:01.000Z"),
          viewTasks: [{ task: viewTask("view-1", "review", "2026-11-05T00:00:01.500Z", "CANCELLED"), kind: "view", status: "FAILED" }],
        },
      ];
      const nested = nestReviewViewRows(rows);
      expect(nested.map((row) => row.task.id)).toEqual(["fix", "review"]);
      expect(nested[1]!.viewTasks?.map((child) => child.task.id)).toEqual(["view-2", "view-1"]);
      expect(nested[1]!.viewTasks?.[0]).toMatchObject({ kind: "view", viewId: "view-of-view-2", status: "RUNNING" });
    });

    it("keeps a view task in its own place when its review is not in the list", () => {
      const rows: TaskGroupChildRow[] = [
        { task: viewTask("orphan", "retention-deleted", "2026-11-05T00:00:03.000Z") },
        { task: task("fix", "2026-11-05T00:00:02.000Z") },
      ];
      expect(nestReviewViewRows(rows)).toBe(rows);
    });

    it("selects a nested view task itself while resolving to its review's row", () => {
      const review: TaskGroupChildRow = {
        task: task("review"),
        viewTasks: [
          { task: viewTask("compare-task", "review", "2026-11-05T00:00:02.000Z"), kind: "compare", status: "GENERATING" },
          { task: viewTask("view-task", "review", "2026-11-05T00:00:01.000Z"), kind: "view", status: "READY" },
        ],
      };
      const rows = new Map<string, TaskGroupChildRow[]>([["mr:123:1", [{ task: task("fix") }, review]]]);
      expect(findSelectedRow("compare-task", rows)).toEqual({ groupKey: "mr:123:1", rowTaskId: "review" });
      expect(activeTaskIdInRow("compare-task", review)).toBe("compare-task");
      expect(activeTaskIdInRow("review", review)).toBe("review");
      // An alias (older view task resolved by the server) highlights the review row.
      expect(activeTaskIdInRow("older-view", review)).toBe("review");
      expect(needsLocate("compare-task", [], rows, new Map())).toBe(false);
    });

    it("describes a view task's progress and outcome", () => {
      expect(reviewViewChildStatusText({ status: "GENERATING", progress: { phase: "units", groupsDone: 2, groupsTotal: 5 } })).toBe("整理中 · 第 3/5 组");
      expect(reviewViewChildStatusText({ status: "GENERATING", progress: { phase: "units", groupsDone: 5, groupsTotal: 5 } })).toBe("整理中 · 第 5/5 组");
      expect(reviewViewChildStatusText({ status: "GENERATING", progress: { phase: "plan", groupsDone: 0, groupsTotal: 0 } })).toBe("整理中 · 规划分组");
      expect(reviewViewChildStatusText({ status: "GENERATING" })).toBe("整理中");
      expect(reviewViewChildStatusText({ status: "READY", statusReason: "ignored" })).toBe("就绪");
      expect(reviewViewChildStatusText({ status: "FAILED", statusReason: "审查视图任务已结束（CANCELLED）" })).toBe("生成失败：审查视图任务已结束（CANCELLED）");
      expect(reviewViewChildStatusText({ status: "SUPERSEDED", statusReason: "有新提交，已取消" })).toBe("已过期：有新提交，已取消");
    });
  });
});
