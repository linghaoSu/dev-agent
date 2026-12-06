// Phase 2 2.3-5c: prepareTaskAxWorkspace returns the execution id of the preparation it ran, and that is the execution the
// task records. prepareTaskAxWorkspace runs for real; only the layers under it are replaced:
// - ../apps/server/src/ax-workspace.ts (imported by ax-task-workspace.ts as "../../../ax-workspace.ts"): the upload of the
//   preparation and the reading of its receipt;
// - ../apps/server/src/runtime/ax/execution/checkpoint.ts: running it, which here checkpoints the given
//   execution through its phases on the real in-memory store, as the real one does after the sandbox exits.
import { describe, expect, it, vi } from "vitest";

import type { RunnerExecutionCheckpoint } from "../packages/shared/src/types.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskRedactor } from "../packages/shared/src/index.ts";

const lower = vi.hoisted(() => ({ upload: vi.fn(), receipt: vi.fn(), run: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-workspace.ts", async (original) => ({ ...await original<object>(),
  prepareAxWorkspaceExecution: lower.upload, readAxPreparedWorkspace: lower.receipt }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async (original) => ({ ...await original<object>(), runAxExecution: lower.run }));

const { prepareTaskAxWorkspace } = await import("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts");
const { axCommitsWorkspaceSource } = await import("../apps/server/src/runtime/ax/workspace/ax-workspace-commits.ts");

describe("prepareTaskAxWorkspace and the preparation's execution id", () => {
  it.each([
    { description: "records the task-owned snapshot", owned: true },
    { description: "refuses another task's snapshot at the same commit", owned: false },
  ])("$description", async ({ owned }) => {
    vi.clearAllMocks();
    const store = new InMemoryStore();
    const head = "a".repeat(40);
    const task = await store.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project: { id: 1, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: head, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    const taskRef = { name: "sandbox", atespace: "ci-agent" };
    const workspacePath = `/workspace/.ci-agent-runtime/repositories/1-commits-${owned ? task.id : "other-task"}`;
    lower.upload.mockImplementation(async (_guest: unknown, ref: typeof taskRef, executionId: string) => ({ task: { ...ref }, executionId,
      requestHash: "e".repeat(64), requestPath: `/workspace/.ci-agent-runtime/state/.ci-agent/executions/${executionId}/inputs/r/request.json`,
      directory: `/workspace/.ci-agent-runtime/state/.ci-agent/executions/${executionId}` }));
    lower.run.mockImplementation(async (input: { execution: RunnerExecutionCheckpoint["execution"] }) => {
      let checkpoint = { backend: "ax", revision: 0, phase: "prepared", execution: input.execution, offsets: { stdout: 0, stderr: 0 } } as RunnerExecutionCheckpoint;
      for (const phase of ["prepared", "starting", "running", "exited"] as const) {
        checkpoint = { ...checkpoint, phase, ...(phase === "running" || phase === "exited" ? { processId: "pid" } : {}),
          ...(phase === "exited" ? { exitCode: 0 } : {}) } as RunnerExecutionCheckpoint;
        expect(await store.checkpointRunnerExecution({ taskId: task.id, runOwner: "owner", expectedRevision: checkpoint.revision - 1, checkpoint })).toBeDefined();
        checkpoint = { ...checkpoint, revision: checkpoint.revision + 1 };
      }
      return 0;
    });
    lower.receipt.mockResolvedValue({ workspacePath, headSha: head });

    const preparing = prepareTaskAxWorkspace({ store, guest: {} as never, taskRef, taskId: task.id, runOwner: "owner", stage: "prepare",
      config: { gitlabUrl: "https://gitlab.example.com", gitlabToken: "probe", defaultBranch: "main" }, timeoutMs: 10_000,
      redactor: createTaskRedactor({ secrets: [] }), expectedHeadSha: head, source: axCommitsWorkspaceSource(task, ["b".repeat(40)]) });

    if (!owned) {
      await expect(preparing).rejects.toThrow("AX workspace receipt differs from the task-owned snapshot");
      expect((await store.getTask(task.id))?.workspacePath).toBeUndefined();
      return;
    }
    const prepared = await preparing;
    const uploaded = lower.upload.mock.calls[0]![2] as string;
    expect(uploaded).toMatch(/^ws-[a-f0-9]{24}-[a-f0-9]{64}$/);
    expect(prepared).toEqual({ workspacePath, headSha: head, executionId: uploaded });
    const after = (await store.getTask(task.id))!;
    expect(after.runnerExecution?.execution.executionId).toBe(uploaded);
    expect(after.runnerExecution?.phase).toBe("exited");
    expect(after.workspacePath).toBe(workspacePath);
    // The commits source went into the uploaded preparation as given.
    expect((lower.upload.mock.calls[0]![3] as { source: unknown }).source).toEqual({ kind: "commits",
      mergeRequest: task.mergeRequest, ownerId: task.id, shas: [head, "b".repeat(40)] });
  });
});
