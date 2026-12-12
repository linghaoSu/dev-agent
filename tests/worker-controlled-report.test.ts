import { describe, expect, it } from "vitest";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";
import type { AgentLog, Task } from "../packages/shared/src/index.ts";

const head = "a".repeat(40);
async function fixture(kind: "mr" | "issue" = "mr") {
  const store = new InMemoryStore(), config = loadConfig({ GITLAB_URL: "https://gitlab.example.test", PUBLIC_BASE_URL: "https://console.example.test" });
  const task = await store.createTask({ agent: "codex", project: { id: 7, pathWithNamespace: "synthetic/controlled-plan" }, headSha: head,
    ...(kind === "mr" ? { trigger: "MR_FIX_PLAN" as const, generation: 3, mergeRequest: { iid: 13, sourceBranch: "synthetic-plan", targetBranch: "main" } }
      : { trigger: "ISSUE_ASSIGNED_PLAN" as const, issue: { iid: 14, title: "Synthetic issue plan" } }),
    payload: { runnerControlledStop: { version: 1 } } });
  await store.updateTask(task.id, { status: "COMPLETED" });
  await store.addLog(task.id, "stdout", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "HUMAN_PRIVATE_ANSWER" } }) + "\n");
  const worker = await createEnforceWorker(store, config, {} as AgentRunner);
  const selected = () => (worker as unknown as { agentReportLogs(task: Task): Promise<AgentLog[]> }).agentReportLogs(task);
  return selected;
}

describe("retired controlled Worker reports", () => {
  it.each(["mr", "issue"] as const)("does not republish human output from %s runs", async kind => {
    const selected = await fixture(kind);
    await expect(selected()).rejects.toThrow("Controlled AX reports are no longer supported");
  });
});
