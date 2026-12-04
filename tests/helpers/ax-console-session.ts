import type { AgentName } from "../../packages/shared/src/index.ts";
import { createHash } from "node:crypto";
import type { TaskStore } from "../../apps/server/src/store.ts";

/** Uses the production Task checkpoint contract; no remote sandbox or credentials. */
export async function confirmedAxBusinessTask(store: TaskStore, agent: AgentName = "codex") {
  let task = await store.createTask({ trigger: "SLASH_FIX", agent,
    project: { id: 123, pathWithNamespace: "test/ax" },
    mergeRequest: { iid: 45, title: "Synthetic business task", sourceBranch: "feature", targetBranch: "main" },
    triggerActor: { gitlabUserId: 99, username: "original-author" }, headSha: "a".repeat(40), payload: {},
    workspacePath: "/workspace/.ci-agent-runtime/repositories/synthetic-business" });
  await store.claimProcessTask({ taskId: task.id, runOwner: "synthetic-owner", now: new Date().toISOString(),
    claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
  const ref = { name: `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`, atespace: "test-ax" };
  await store.updateTask(task.id, { payload: { runnerSandbox: { version: 1, backend: "ax", ...ref, image: "synthetic:test" } } });
  const execution = { task: ref, executionId: "synthetic-business-execution", requestHash: "b".repeat(64),
    requestPath: "/workspace/request.json", directory: "/workspace/execution" };
  for (const [revision, phase] of ["prepared", "starting", "exited"].entries()) {
    await store.checkpointRunnerExecution({ taskId: task.id, runOwner: "synthetic-owner", expectedRevision: revision - 1,
      checkpoint: { backend: "ax", revision, phase: phase as "prepared" | "starting" | "exited", execution,
        offsets: { stdout: 0, stderr: 0 }, ...(phase === "exited" ? { exitCode: 0 } : {}) } });
  }
  task = await store.updateTask(task.id, { status: "COMPLETED", runOwner: undefined, runClaimUntil: undefined });
  return task;
}
