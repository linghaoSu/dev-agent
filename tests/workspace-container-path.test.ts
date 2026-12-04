import { describe, expect, it } from "vitest";

import { workspaceContainerPathForTask } from "../apps/server/src/workspace-container-path.ts";

describe("workspaceContainerPathForTask", () => {
  it("derives stable target-specific container workspace paths", () => {
    expect(workspaceContainerPathForTask({
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: {
        iid: 45,
        sourceBranch: "feature",
        targetBranch: "main",
      },
    })).toBe("/work-123-mr-45");

    expect(workspaceContainerPathForTask({
      project: { id: 123, pathWithNamespace: "group/project" },
      issue: { iid: 7 },
    })).toBe("/work-123-issue-7");

    expect(workspaceContainerPathForTask({
      project: { id: 123, pathWithNamespace: "group/project" },
    })).toBe("/work");
  });
});
