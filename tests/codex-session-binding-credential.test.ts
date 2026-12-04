import { describe, expect, it } from "vitest";

import type { ResolvedPlanRevisionContext } from "../apps/server/src/context-reuse.ts";
import {
  codexSessionBindingForCurrentTask,
  nativeResumeBindingForTask,
  nativeResumeBindingInvalidReason,
} from "../apps/server/src/worker-support/misc.ts";
import type { Task } from "../packages/shared/src/index.ts";

const task = {
  id: "task-1",
  agent: "codex",
  trigger: "ISSUE_PLAN",
  project: { id: 9 },
  issue: { iid: 3 },
  payload: {},
} as unknown as Task;

const previous: ResolvedPlanRevisionContext = {
  taskId: "task-0",
  taskTrigger: "ISSUE_PLAN",
  projectId: 9,
  issueIid: 3,
} as unknown as ResolvedPlanRevisionContext;

const DIFFERENT_CREDENTIAL = "Previous context was produced with a different credential";

function reasonFor(previousCredentialId: string | undefined, currentCredentialId: string | undefined) {
  const binding = nativeResumeBindingForTask(task, "issue_plan", previous, currentCredentialId);
  return nativeResumeBindingInvalidReason(binding, task, previous, {
    previous: previousCredentialId,
    current: currentCredentialId,
  });
}

describe("codex session bindings carry the credential", () => {
  it("omits credentialId entirely when the caller passes none", () => {
    expect(nativeResumeBindingForTask(task, "issue_plan", previous, undefined))
      .not.toHaveProperty("credentialId");
    expect(codexSessionBindingForCurrentTask(task, "issue_plan", undefined))
      .not.toHaveProperty("credentialId");
  });

  it("writes the credential the caller resolved for this run", () => {
    expect(nativeResumeBindingForTask(task, "issue_plan", previous, "cred-a").credentialId).toBe("cred-a");
    expect(codexSessionBindingForCurrentTask(task, "issue_plan", "cred-a").credentialId).toBe("cred-a");
  });
});

describe("nativeResumeBindingInvalidReason credential check", () => {
  it("rejects a previous context produced with another credential", () => {
    expect(reasonFor("cred-a", "cred-b")).toBe(DIFFERENT_CREDENTIAL);
  });

  it("accepts either side being empty so pre-enforce contexts keep resuming", () => {
    expect(reasonFor("cred-a", undefined)).toBeUndefined();
    expect(reasonFor(undefined, "cred-a")).toBeUndefined();
    expect(reasonFor(undefined, undefined)).toBeUndefined();
    expect(reasonFor("cred-a", "cred-a")).toBeUndefined();
  });
});
