import { describe, expect, it, vi } from "vitest";
import { createSecretRedactor, type IssueContextSnapshot } from "../packages/shared/src/index.ts";
import { runnerContextReuseEnabled, type PlanRevisionContext } from "../apps/server/src/context-reuse.ts";
import { buildPrompt } from "../apps/server/src/prompts.ts";
import {
  assertIssuePlanArtifactTextHash,
  assertIssuePlanArtifactTextSource,
  resolveAxIssuePlanText,
} from "../apps/server/src/worker-support/issue-plan-text-source.ts";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import { InMemoryStore, type IssuePlanArtifact } from "../apps/server/src/store.ts";

const task = {
  id: "next",
  project: { id: 1001, pathWithNamespace: "example/project", webUrl: "https://example.test/project" },
  issue: { iid: 5, title: "Issue", webUrl: "https://example.test/project/issues/5" },
};
const markdown = "# Plan\n";
const artifact: IssuePlanArtifact = {
  id: "selected-plan",
  taskId: "plan-task",
  projectId: task.project.id,
  issueIid: task.issue.iid,
  planHash: planHash(markdown),
  sourcePath: "/unused",
  sourceTokenHash: "unused",
  publicSourceUrl: "",
  plannotatorUrl: "",
  approvalStatus: "APPROVED",
  implementationTaskId: task.id,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};
const revision: PlanRevisionContext = {
  source: "plan_artifact",
  taskId: artifact.taskId,
  artifactId: artifact.id,
  planHash: artifact.planHash,
  projectId: artifact.projectId,
  issueIid: artifact.issueIid,
};
async function failedSource() {
  const store = new InMemoryStore();
  const queued = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project: task.project, issue: task.issue, payload: {} });
  const previous = await store.updateTask(queued.id, { status: "FAILED" });
  const snapshot: IssueContextSnapshot = {
    taskId: previous.id, contextSnapshotId: "selected-snapshot", trigger: previous.trigger, selector: "issue-plan",
    issue: { ...task.issue, description: "", state: "opened" }, notes: [], projectId: task.project.id,
    contextFetchedAt: "2026-12-01T00:00:00Z", maxItems: 10, maxBytes: 1000, includedBytes: 0,
    truncated: false, omittedItemCount: 0, redaction: { applied: false, rules: [] },
  };
  const current = { source: "task", taskId: previous.id, projectId: "1001", issueIid: task.issue.iid } as const;
  const reference = { ...current, contextSnapshotId: snapshot.contextSnapshotId };
  const next = await store.createTask({ trigger: "ISSUE_PLAN_REVISED", agent: "codex", project: task.project, issue: task.issue, payload: {} });
  const resolve = (pin: PlanRevisionContext = reference) => resolveAxIssuePlanText(store, next, pin, createSecretRedactor([]));
  return { store, previous, snapshot, reference, current, resolve };
}

describe("AX issue plan text sources", () => {
  it("accepts the exact revision artifact and rejects a neighboring artifact or modified file", () => {
    expect(() => assertIssuePlanArtifactTextSource(task, revision, artifact)).not.toThrow();
    expect(() => assertIssuePlanArtifactTextHash(artifact, markdown)).not.toThrow();
    for (const change of [
      { id: "other-plan" }, { taskId: "other-task" }, { projectId: 18 }, { issueIid: 6 },
      { planHash: planHash("other text") },
    ]) {
      expect(() => assertIssuePlanArtifactTextSource(task, revision, { ...artifact, ...change })).toThrow(/pinned reference/);
    }
    expect(() => assertIssuePlanArtifactTextHash(artifact, "modified file")).toThrow(/source hash/);
  });

  it("allows a pinned failed result with its own snapshot, and rejects a missing pinned snapshot", async () => {
    const f = await failedSource();
    await expect(f.resolve(f.current)).resolves.toMatchObject({ taskId: f.previous.id, taskStatus: "FAILED" });
    await expect(f.resolve()).rejects.toThrow(/pinned issue task/);
    await f.store.saveGitLabContextSnapshot(f.snapshot);
    await expect(f.resolve()).resolves.toMatchObject({ contextSnapshot: { taskId: f.previous.id } });
  });

  it("puts bounded, redacted historical description and notes into the Issue agent prompt", async () => {
    const f = await failedSource();
    const secret = "synthetic-secret-for-prompt-test";
    await f.store.saveGitLabContextSnapshot({
      ...f.snapshot, maxBytes: 512, issue: { ...f.snapshot.issue, description: `ORIGINAL_DESCRIPTION ${secret}` },
      notes: [{ id: 9, orderKey: "9", authorIsBot: false, system: false, body: `ORIGINAL_NOTE ${"文".repeat(200)} LOST_TAIL`,
        redactedBodyHash: "synthetic-hash", redacted: false }],
    });
    const candidate = await f.store.createTask({
      trigger: "ISSUE_PLAN_REVISED", agent: "codex", project: task.project, issue: task.issue, payload: {},
    });
    const previous = await resolveAxIssuePlanText(f.store, candidate, f.reference, createSecretRedactor([secret]));
    const reuse = { ...runnerContextReuseEnabled("issue_plan"), previous };
    const prompt = buildPrompt(candidate, [], undefined, reuse);
    expect(prompt).toContain("ORIGINAL_DESCRIPTION");
    expect(prompt).toContain("ORIGINAL_NOTE");
    expect(prompt).toContain("[Historical text truncated]");
    expect(prompt).not.toContain(secret);
    expect(prompt).not.toContain("LOST_TAIL");
    expect(Buffer.byteLength(previous.issueSnapshotText ?? "")).toBeLessThanOrEqual(512);
  });

  it("refuses mismatched snapshots before reading prior logs", async () => {
    const f = await failedSource();
    const readSnapshot = vi.spyOn(f.store, "getGitLabContextSnapshot");
    const readLogs = vi.spyOn(f.store, "getLogs");
    for (const change of [{ taskId: "different-task" }, { contextSnapshotId: "different-snapshot" }]) {
      readSnapshot.mockResolvedValueOnce({ ...f.snapshot, ...change });
      await expect(f.resolve()).rejects.toThrow(/pinned issue task/);
    }
    expect(readLogs).not.toHaveBeenCalled();
  });

  it("rejects absent or mismatched project scope before loading the source task", async () => {
    const f = await failedSource();
    const readTask = vi.spyOn(f.store, "getTask");
    await expect(f.resolve({ ...f.current, projectId: "3402" })).rejects.toThrow(/does not belong/);
    await expect(f.resolve({ source: "task", issueIid: task.issue.iid, taskId: f.previous.id })).rejects.toThrow(/does not belong/);
    expect(readTask).not.toHaveBeenCalled();
  });
});
