import { describe, expect, it, vi } from "vitest";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskRedactor } from "../packages/shared/src/index.ts";
import { prepareTaskAxWorkspace, operateTaskAxWorkspace } from "../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts";

describe("Task-bound AX workspace guards", () => {
  it("rejects expired and foreign owners before any Guest effects", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project: { id: 1, pathWithNamespace: "group/project" },
      issue: { iid: 1 }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    const startProcess = vi.fn();
    const context = { store, guest: { startProcess } as unknown as AxGuestClient, taskId: task.id, runOwner: "foreign",
      taskRef: { name: "task", atespace: "ci-agent" }, config: { gitlabUrl: "https://gitlab.example.com", gitlabToken: "probe", defaultBranch: "main" },
      stage: "prepare", timeoutMs: 10_000, redactor: createTaskRedactor({ secrets: [] }) };
    await expect(prepareTaskAxWorkspace({ ...context, expectedHeadSha: "a".repeat(40) })).rejects.toThrow("claim");
    await store.updateTask(task.id, { runClaimUntil: new Date(Date.now() - 1).toISOString() });
    await expect(prepareTaskAxWorkspace({ ...context, runOwner: "owner", expectedHeadSha: "a".repeat(40) })).rejects.toThrow("claim");
    expect(startProcess).not.toHaveBeenCalled();
  });

  it("rejects mismatched workspace, SHA and issue before any Guest effects", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project: { id: 1, pathWithNamespace: "group/project" },
      issue: { iid: 1 }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    const workspace = "/workspace/.ci-agent-runtime/repositories/1-issue-1";
    await store.updateTask(task.id, { workspacePath: workspace, headSha: "a".repeat(40) });
    const startProcess = vi.fn();
    const context = { store, guest: { startProcess } as unknown as AxGuestClient, taskId: task.id, runOwner: "owner",
      taskRef: { name: "task", atespace: "ci-agent" }, config: { gitlabUrl: "https://gitlab.example.com", gitlabToken: "probe", defaultBranch: "main" },
      stage: "query", timeoutMs: 10_000, redactor: createTaskRedactor({ secrets: [] }) };
    await expect(operateTaskAxWorkspace(context, { kind: "discardIssue", workspacePath: "/tmp/other" })).rejects.toThrow("task workspace");
    await expect(operateTaskAxWorkspace(context, { kind: "changes", workspacePath: workspace, preparedHeadSha: "b".repeat(40) })).rejects.toThrow("task SHA");
    await expect(operateTaskAxWorkspace(context, { kind: "commitIssue", input: { project: task.project, issue: { iid: 2 },
      workspacePath: workspace, branchName: "codex/test", message: "test" } })).rejects.toThrow("task project or issue");
    for (const preparedHeadSha of [undefined, "b".repeat(40)]) {
      await expect(operateTaskAxWorkspace(context, { kind: "commitIssue", input: { project: task.project, issue: task.issue!,
        workspacePath: workspace, branchName: "codex/test", message: "test", preparedHeadSha } })).rejects.toThrow("task SHA");
    }
    expect(startProcess).not.toHaveBeenCalled();
  });
});
