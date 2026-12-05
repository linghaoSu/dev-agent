import { describe, expect, it, vi } from "vitest";
import { ensureTaskAxSandbox } from "../apps/server/src/runtime/ax/task/sandbox.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { AxDeterministicRefusalError } from "../apps/server/src/runtime/ax/task/refusal.ts";
import { createHash } from "node:crypto";
import type { AxTask, AxTaskRef } from "../packages/runner/src/ax/client.ts";

describe("AX sandbox capacity recovery", () => {
  it.each([undefined, "strict-business-1"])("freezes the original worker opt-in %s before creation and ignores later defaults", async workerOptIn => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    let sandbox: AxTask;
    const client = {
      getTask: vi.fn(),
      ensureTask: vi.fn(async (launch: AxTask) => {
        const binding = ((await store.getTask(task.id))!.payload as any).runnerSandbox;
        expect(binding.workerOptIn).toBe(workerOptIn);
        if (workerOptIn === undefined) expect(binding).not.toHaveProperty("workerOptIn");
        expect(launch.spec.workerOptIn).toBe(workerOptIn);
        sandbox = { ...launch, status: { phase: "Running", ...(workerOptIn ? { workerOptIn } : {}) } };
        return sandbox;
      }),
      resumeTask: vi.fn(), waitForReady: vi.fn(async () => sandbox),
    };
    const input = { store, client, taskId: task.id, runOwner: "owner", atespace: "ci-agent", image: "runner:test", timeoutMs: 1000, workerOptIn };
    const ref = await ensureTaskAxSandbox(input), saved = (await store.getTask(task.id))!.payload;
    expect(await ensureTaskAxSandbox({ ...input, workerOptIn: "new-default" })).toEqual(ref);
    expect((await store.getTask(task.id))!.payload).toEqual(saved);
    expect(client.resumeTask).not.toHaveBeenCalled();
  });

  // D-72 MR-4 (R3b): the saved launch differs from this process's configuration, which will not change while it runs.
  it("refuses deterministically when the saved launch differs from the runtime configuration", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    let sandbox: AxTask;
    const client = { getTask: vi.fn(), ensureTask: vi.fn(async (launch: AxTask) => sandbox = { ...launch, status: { phase: "Running" } }),
      resumeTask: vi.fn(), waitForReady: vi.fn(async () => sandbox) };
    const input = { store, client, taskId: task.id, runOwner: "owner", atespace: "ci-agent", image: "runner:test", timeoutMs: 1000 };
    await ensureTaskAxSandbox(input);
    const changed = ensureTaskAxSandbox({ ...input, image: "runner:other" });
    await expect(changed).rejects.toBeInstanceOf(AxDeterministicRefusalError);
    await expect(changed).rejects.toThrow("AX 运行环境的沙箱配置在这次任务运行期间改变了");
    await expect(changed).rejects.toThrow("AX saved sandbox launch differs from runtime configuration");
    expect(client.ensureTask).toHaveBeenCalledOnce();
  });

  it("rejects a saved placement change during readiness", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    let sandbox: AxTask;
    const client = { getTask: vi.fn(), ensureTask: vi.fn(async (launch: AxTask) => sandbox = { ...launch, status: { phase: "Running", workerOptIn: "strict-business-1" } }),
      resumeTask: vi.fn(), waitForReady: vi.fn(async () => {
        const saved = (await store.getTask(task.id))!.payload as any;
        await store.updateTask(task.id, { payload: { ...saved, runnerSandbox: { ...saved.runnerSandbox, workerOptIn: "foreign-pool" } } });
        return sandbox;
      }) };
    await expect(ensureTaskAxSandbox({ store, client, taskId: task.id, runOwner: "owner", atespace: "ci-agent", image: "runner:test", timeoutMs: 1000,
      workerOptIn: "strict-business-1" })).rejects.toThrow("binding changed during readiness");
    expect(client.resumeTask).not.toHaveBeenCalled();
  });

  it.each(["capacity", "existing-workspace", "existing-execution", "other-failure"] as const)("recovers only a resource failure before execution (%s)", async mode => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
      project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    if (mode === "existing-workspace") await store.updateTask(task.id, { workspacePath: "/workspace/existing" });
    if (mode === "existing-execution") {
      const name = `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`;
      await store.updateTask(task.id, { payload: { runnerSandbox: { version: 1, backend: "ax", name, atespace: "ci-agent", image: "runner:test" } } });
      await store.checkpointRunnerExecution({ taskId: task.id, runOwner: "owner", expectedRevision: -1,
        checkpoint: { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
          execution: { task: { name, atespace: "ci-agent" }, executionId: "existing", requestHash: "a".repeat(64),
            requestPath: "/workspace/request.json", directory: "/workspace/existing" } } });
    }
    const result = (ref: AxTaskRef): AxTask => ({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
      spec: { image: "runner:test", command: ["sleep", "infinity"] } });
    const resumeTask = vi.fn(async (ref: AxTaskRef) => result(ref));
    const waitForReady = vi.fn(async (ref: AxTaskRef) => {
      if (mode !== "capacity") throw new Error("AX sandbox remains Failed");
      return result(ref);
    });
    const client = {
      getTask: vi.fn(),
      ensureTask: vi.fn(async (input: AxTask) => ({ ...input, status: { phase: "Failed", conditions: [{
        type: "Ready", status: "False", reason: "ActorResumeFailed",
        message: mode === "other-failure" ? "snapshot restore failed" : "rpc error: code = ResourceExhausted desc = no free workers available",
      }] } })), resumeTask, waitForReady,
    };
    const operation = ensureTaskAxSandbox({ store, client, taskId: task.id, runOwner: "owner",
      atespace: "ci-agent", image: "runner:test", timeoutMs: 1000 });
    if (mode === "capacity") {
      const ref = await operation;
      expect(resumeTask).toHaveBeenCalledWith(ref, expect.objectContaining({ timeoutMs: expect.any(Number) }));
      expect(waitForReady).toHaveBeenCalledWith(ref, expect.any(Object));
      expect(client.ensureTask).toHaveBeenCalledOnce();
    } else {
      await expect(operation).rejects.toThrow("remains Failed");
      expect(resumeTask).not.toHaveBeenCalled();
    }
  });
});
