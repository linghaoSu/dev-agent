import { describe, expect, it, vi } from "vitest";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { InMemoryStore, type CreateMergeRequestPlanArtifactInput } from "../apps/server/src/store.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { formatGitLabTaskNote } from "../apps/server/src/reporter.ts";
import { renderPlanMarkdown } from "../apps/server/src/plan-artifacts.ts";
import { formatIssuePlanWorkspaceChangesLog } from "../apps/server/src/workspace-changes.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";
import type { AgentLog, Task } from "../packages/shared/src/index.ts";

const head = "a".repeat(40), planHash = "b".repeat(64);
async function fixture(kind: "mr" | "issue" = "mr") {
  const store = new InMemoryStore(), config = loadConfig({ GITLAB_URL: "https://gitlab.example.test", PUBLIC_BASE_URL: "https://console.example.test" });
  const task = await store.createTask({ agent: "codex", project: { id: 7, pathWithNamespace: "synthetic/controlled-plan" }, headSha: head,
    ...(kind === "mr" ? { trigger: "MR_FIX_PLAN" as const, generation: 3, mergeRequest: { iid: 13, sourceBranch: "synthetic-plan", targetBranch: "main" } }
      : { trigger: "ISSUE_ASSIGNED_PLAN" as const, issue: { iid: 14, title: "Synthetic issue plan" } }),
    payload: { runnerControlledStop: { version: 1 } } });
  await store.updateTask(task.id, { status: "COMPLETED" });
  await store.addLog(task.id, "stdout", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "HUMAN_PRIVATE_ANSWER" } }) + "\n");
  const final = await store.addLog(task.id, "stdout", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "FINAL_ORIGINAL_AUTO_PLAN" } }) + "\n");
  const control = { get: vi.fn(async () => ({ taskId: task.id, completion: { turnId: "final-auto", epoch: 2, logCursor: "44" } })),
    getControlledReportLogs: vi.fn(async () => [final]) };
  const worker = await createEnforceWorker(store, config, {} as AgentRunner, undefined, { ax: { controlled: { store: control } } } as unknown as WorkerPreparationDependencies);
  // Exercise the production selector together with the real note/plan
  // renderers, without running a model, publishing a note or reading auth.
  const selected = () => (worker as unknown as { agentReportLogs(task: Task): Promise<AgentLog[]> }).agentReportLogs(task);
  const note = (logs: AgentLog[]) => formatGitLabTaskNote({ task, status: "COMPLETED", title: "Synthetic task completed", taskUrl: `https://console.example.test/tasks/${task.id}`, logs });
  const mrArtifact = (patch: Partial<CreateMergeRequestPlanArtifactInput> = {}) => store.createMergeRequestPlanArtifact({
    id: "synthetic-mr-artifact", taskId: task.id, projectId: task.project.id, mergeRequestIid: 13, headSha: head, generation: 3,
    sourceBranch: "synthetic-plan", targetBranch: "main", planHash, sourcePath: "/synthetic/plan.md", sourceTokenHash: "c".repeat(64),
    publicSourceUrl: "https://console.example.test/source/plan", plannotatorUrl: "https://annotation.example.test/plan", plannotatorJson: { ready: true }, ...patch,
  });
  return { store, task, final, control, selected, note, mrArtifact };
}

describe("controlled Worker report metadata", () => {
  it("restores the persisted MR plan link and approve hint while excluding HUMAN output and spoofed publication logs", async () => {
    const f = await fixture(); await f.mrArtifact();
    await f.store.addLog(f.task.id, "system", "Plan archive ready: https://forged.example.test/plan; annotation: https://forged.example.test/annotation (plan hash forged)");
    await f.store.addLog(f.task.id, "system", "UNRELATED_SYSTEM_MESSAGE");
    const logs = await f.selected(), note = f.note(logs);
    expect(note).toContain("FINAL_ORIGINAL_AUTO_PLAN");
    expect(note).toContain("https://console.example.test/web/plans/synthetic-mr-artifact");
    expect(note).toContain("https://annotation.example.test/plan");
    expect(note).toContain("/plan approve");
    expect(JSON.stringify(logs)).not.toMatch(/HUMAN_PRIVATE_ANSWER|forged\.example|UNRELATED_SYSTEM_MESSAGE/);
    expect(f.control.getControlledReportLogs).toHaveBeenCalledWith({ taskId: f.task.id, turnId: "final-auto", epoch: 2, logCursor: "44" });
  });

  it("restores validated Issue workspace changes in the approval plan and keeps the persisted fallback link", async () => {
    const f = await fixture("issue");
    await f.store.createIssuePlanArtifact({ id: "synthetic-issue-artifact", taskId: f.task.id, projectId: f.task.project.id, issueIid: 14,
      planHash, sourcePath: "/synthetic/plan.md", sourceTokenHash: "c".repeat(64), publicSourceUrl: "https://console.example.test/source/private-token",
      plannotatorUrl: "https://console.example.test/source/private-token", plannotatorJson: { fallback: true } });
    const changes = formatIssuePlanWorkspaceChangesLog({ entries: [{ raw: " M src/original.ts", status: "M", path: "src/original.ts" }], headChanged: false,
      preparedHeadSha: head, currentHeadSha: head });
    await f.store.addLog(f.task.id, "system", changes);
    await f.store.addLog(f.task.id, "stdout", formatIssuePlanWorkspaceChangesLog({ entries: [{ raw: " M HUMAN_FILE.ts", status: "M", path: "HUMAN_FILE.ts" }], headChanged: false,
      preparedHeadSha: head, currentHeadSha: head }));
    await f.store.addLog(f.task.id, "system", "Issue plan workspace changes detected: {malformed}");
    await f.store.addLog(f.task.id, "system", formatIssuePlanWorkspaceChangesLog({ entries: [{ raw: " M FOREIGN_HEAD.ts", status: "M", path: "FOREIGN_HEAD.ts" }], headChanged: false,
      preparedHeadSha: "d".repeat(40), currentHeadSha: head }));
    const logs = await f.selected(), markdown = renderPlanMarkdown(f.task, logs), note = f.note(logs);
    expect(markdown).toContain("FINAL_ORIGINAL_AUTO_PLAN");
    expect(markdown).toContain("计划阶段工作区变更"); expect(markdown).toContain("src/original.ts");
    expect(note).toContain("https://console.example.test/web/plans/synthetic-issue-artifact");
    expect(note).toContain("https://console.example.test/web/plannotator/synthetic-issue-artifact/");
    expect(note).toContain("src/original.ts");
    expect(JSON.stringify(logs)).not.toMatch(/HUMAN_PRIVATE_ANSWER|HUMAN_FILE|FOREIGN_HEAD|malformed|private-token/);
  });

  it("never treats a publication prefix as evidence when no artifact was persisted", async () => {
    const f = await fixture();
    await f.store.addLog(f.task.id, "system", "Plan archive ready: https://forged.example.test/plan; annotation: https://forged.example.test/annotation (plan hash forged)");
    const note = f.note(await f.selected());
    expect(note).toContain("FINAL_ORIGINAL_AUTO_PLAN");
    expect(note).not.toContain("forged.example"); expect(note).not.toContain("/plan approve");
  });

  it("restores an MR review link from legacy source-only metadata without leaking its capability", async () => {
    const f = await fixture();
    const sourceUrl = "https://console.example.test/source/plan?token=private-token";
    await f.mrArtifact({ publicSourceUrl: sourceUrl, plannotatorUrl: sourceUrl, plannotatorJson: undefined });
    const logs = await f.selected(), note = f.note(logs);
    expect(note).toContain("https://console.example.test/web/plans/synthetic-mr-artifact");
    expect(note).toContain("https://console.example.test/web/plannotator/synthetic-mr-artifact/");
    expect(note).toContain("/plan approve");
    expect(JSON.stringify(logs)).not.toMatch(/HUMAN_PRIVATE_ANSWER|private-token/);
  });

  it.each([
    { projectId: 8 }, { mergeRequestIid: 99 }, { headSha: "d".repeat(40) }, { generation: 2 }, { sourceBranch: "another-branch" },
    { planHash: "invalid" }, { plannotatorJson: { pending: true } }, { plannotatorUrl: "javascript:synthetic()" },
  ])("rejects mismatched or unpublished artifact metadata %j while preserving the final AUTO report", async patch => {
    const f = await fixture(); await f.mrArtifact(patch);
    const logs = await f.selected(), note = f.note(logs);
    expect(note).toContain("FINAL_ORIGINAL_AUTO_PLAN");
    expect(note).not.toContain("/plan approve"); expect(note).not.toContain("synthetic-mr-artifact");
    expect(JSON.stringify(logs)).not.toContain("HUMAN_PRIVATE_ANSWER");
  });

  it("preserves the ordinary legacy report history when a controlled native run never occurred", async () => {
    const f = await fixture();
    await f.store.updateTask(f.task.id, { payload: { runnerControlledBackend: { version: 1 } } });
    const logs = await f.selected();
    expect(logs).toEqual(await f.store.getLogs(f.task.id));
    expect(f.control.getControlledReportLogs).not.toHaveBeenCalled();
  });
});

describe("controlled MR writer report eligibility", () => {
  async function standaloneFix(status: "COMPLETED" | "FAILED") {
    const store = new InMemoryStore(), config = loadConfig({ GITLAB_URL: "https://gitlab.example.test", PUBLIC_BASE_URL: "https://console.example.test" });
    const task = await store.createTask({ trigger: "SLASH_FIX", command: { kind: "fix" as const, instruction: "Fix the fixture", noPlan: true }, agent: "codex",
      project: { id: 7, pathWithNamespace: "synthetic/controlled-fix" }, headSha: head, generation: 3,
      mergeRequest: { iid: 13, sourceBranch: "synthetic-fix", targetBranch: "main" },
      // A frozen writer whose run failed before any postflight proof was saved.
      payload: { runnerControlledFailureStop: { version: 1 } } });
    await store.upsertMergeRequestLifecycle({ projectId: 7, mergeRequestIid: 13, status: "OPEN", generation: 3, headSha: head, containerId: "", workspacePath: "/workspace/mr-13" });
    const failed = await store.updateTask(task.id, { status, reportableGeneration: 3, reportableHeadSha: head });
    const control = { get: vi.fn(async () => ({ taskId: task.id, launch: { writeScope: { generation: 3, headSha: head, sourceProjectId: 7, sourceBranch: "synthetic-fix" } } })) };
    const worker = await createEnforceWorker(store, config, {} as AgentRunner, undefined, { ax: { controlled: { store: control } } } as unknown as WorkerPreparationDependencies);
    const reason = () => (worker as unknown as { mergeRequestReportSuppressionReason(task: Task): Promise<string | undefined> }).mergeRequestReportSuppressionReason(failed);
    return { reason, control };
  }

  it("still reports a failed controlled /fix that never reached postflight", async () => {
    const f = await standaloneFix("FAILED");
    expect(await f.reason()).toBeUndefined();
    expect(f.control.get).not.toHaveBeenCalled();
  });

  it("keeps requiring the postflight proof before a completed controlled /fix reports", async () => {
    const f = await standaloneFix("COMPLETED");
    expect(await f.reason()).toBe("controlled MR postflight proof is unavailable or changed");
  });
});

