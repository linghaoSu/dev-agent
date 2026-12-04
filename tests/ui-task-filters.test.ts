import { describe, expect, it } from "vitest";

import type { ActorIdentity, ApprovalItem } from "../apps/web/src/api.ts";
import { makeWebTask } from "./helpers/web-task.ts";
import {
  approvalNotificationBody,
  filterApprovals,
  groupApprovals,
  isApprovalMine,
} from "../apps/web/src/task-status.ts";

describe("approval task filters", () => {
  it("filters and groups pending approvals by project and type", () => {
    const approvals = [
      makeApproval({ id: "issue-1", type: "issue", project: "group/app", iid: 29 }),
      makeApproval({ id: "mr-1", type: "merge_request", project: "group/app", iid: 7 }),
      makeApproval({ id: "issue-2", type: "issue", project: "group/api", iid: 30 }),
    ];

    expect(filterApprovals(approvals, { project: "group/app", type: "all" }).map((item) => item.id)).toEqual([
      "issue-1",
      "mr-1",
    ]);
    expect(filterApprovals(approvals, { project: "all", type: "issue" }).map((item) => item.id)).toEqual([
      "issue-1",
      "issue-2",
    ]);
    expect(groupApprovals(approvals, "project")).toMatchObject([
      { key: "group/app", items: [{ id: "issue-1" }, { id: "mr-1" }] },
      { key: "group/api", items: [{ id: "issue-2" }] },
    ]);
    expect(groupApprovals(approvals, "type")).toMatchObject([
      { key: "Issue", items: [{ id: "issue-1" }, { id: "issue-2" }] },
      { key: "Merge Request", items: [{ id: "mr-1" }] },
    ]);
  });

  it("scopes approvals to the signed-in operator by user id, falling back to username", () => {
    const alice = { gitlabUserId: 1, username: "alice" };
    const approvals = [
      makeApproval({ id: "mine-trigger", type: "issue", project: "group/app", iid: 1, triggerActor: alice }),
      makeApproval({ id: "mine-approval", type: "issue", project: "group/app", iid: 2, triggerActor: { gitlabUserId: 2, username: "bob" }, approvalActor: alice }),
      makeApproval({ id: "renamed", type: "issue", project: "group/app", iid: 3, triggerActor: { gitlabUserId: 1, username: "alice-old" } }),
      makeApproval({ id: "same-name-other-id", type: "issue", project: "group/app", iid: 4, triggerActor: { gitlabUserId: 9, username: "alice" } }),
      makeApproval({ id: "no-id", type: "issue", project: "group/api", iid: 5, triggerActor: { username: "Alice" } }),
      makeApproval({ id: "automation", type: "issue", project: "group/api", iid: 6 }),
    ];

    expect(approvals.map((approval) => isApprovalMine(approval, { id: 1, username: "alice" }))).toEqual([
      true, true, true, false, true, false,
    ]);
    expect(filterApprovals(approvals, { project: "all", type: "all", actor: "mine", viewer: { id: 1, username: "alice" } }).map((item) => item.id)).toEqual([
      "mine-trigger",
      "mine-approval",
      "renamed",
      "no-id",
    ]);
    expect(filterApprovals(approvals, { project: "all", type: "all", actor: "all", viewer: { id: 1, username: "alice" } })).toHaveLength(6);
    // Without a viewer (auth not settled yet) "mine" must not hide everything.
    expect(filterApprovals(approvals, { project: "all", type: "all", actor: "mine" })).toHaveLength(6);
  });

  it("builds concise notification copy for issue and branch approvals", () => {
    expect(approvalNotificationBody(makeApproval({ type: "issue", project: "group/app", iid: 29 }))).toBe(
      "group/app issue plan #29",
    );
    expect(approvalNotificationBody(makeApproval({ type: "merge_request", project: "group/app", iid: 7 }))).toBe(
      "group/app feature -> main",
    );
  });
});

function makeApproval(input: {
  id?: string;
  type: ApprovalItem["type"];
  project: string;
  iid: number;
  triggerActor?: ActorIdentity;
  approvalActor?: ActorIdentity;
}): ApprovalItem {
  const base = {
    id: input.id ?? `${input.type}-${input.iid}`,
    type: input.type,
    approvalStatus: "PENDING" as const,
    planHash: "plan-hash",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    project: { id: 123, pathWithNamespace: input.project },
    task: makeWebTask({
      trigger: "ISSUE_ASSIGNED_PLAN",
      project: { id: 123, pathWithNamespace: input.project },
      dedupeKey: `dedupe-${input.iid}`,
      createdAt: new Date(0).toISOString(),
      triggerActor: input.triggerActor,
      approvalActor: input.approvalActor,
    }),
    links: {
      plannotatorPending: false,
      planArchiveUrl: "https://ci-agent.example/web/plans/artifact",
      gitlabTargetUrl: "https://gitlab.example/group/app/-/issues/29",
    },
  };
  return input.type === "issue"
    ? {
        ...base,
        target: { kind: "issue", iid: input.iid, title: "Plan work" },
      }
    : {
        ...base,
        target: {
          kind: "merge_request",
          iid: input.iid,
          title: "Fix branch",
          sourceBranch: "feature",
          targetBranch: "main",
          headSha: "sha",
          generation: 1,
        },
      };
}
