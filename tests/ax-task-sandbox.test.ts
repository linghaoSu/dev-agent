import { describe, expect, it, vi } from "vitest";
import { ensureTaskAxSandbox } from "../apps/server/src/runtime/ax/task/sandbox.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { AxDeterministicRefusalError } from "../apps/server/src/runtime/ax/task/refusal.ts";
import { createHash } from "node:crypto";
import type { AxTask, AxTaskRef } from "../packages/runner/src/ax/client.ts";

describe("AX sandbox capacity recovery", () => {
  it("saves the pinned Actor before resuming and requires the same Actor after recovery", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "PROFILE_HARVEST", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    const pinnedTemplate = { name: "project-reference", uid: "11111111-1111-4111-8111-111111111111" };
    const pinnedActorUid = "22222222-2222-4222-8222-222222222222";
    let remote: AxTask;
    const client = {
      getTask: vi.fn(),
      ensureTask: vi.fn(async (launch: AxTask) => remote ??= { ...launch, status: { phase: "Suspended", pinnedActorUid } }),
      resumeTask: vi.fn(),
      resumePinnedTask: vi.fn(async () => {
        expect((await store.getTask(task.id))?.payload).toMatchObject({ runnerSandbox: { pinnedTemplate, pinnedActorUid } });
        remote = { ...remote, status: { phase: "Running", pinnedActorUid } };
        return remote;
      }),
      waitForReady: vi.fn(async () => remote),
    };
    const input = { store, client, taskId: task.id, runOwner: "owner", atespace: "ci-agent", image: "runner:test", timeoutMs: 1000, pinnedTemplate };
    await expect(ensureTaskAxSandbox(input)).resolves.toMatchObject({ pinnedActorUid });
    await expect(ensureTaskAxSandbox(input)).resolves.toMatchObject({ pinnedActorUid });
    expect(client.ensureTask).toHaveBeenLastCalledWith(expect.objectContaining({ spec: expect.objectContaining({ pinnedActorTemplateUid: pinnedTemplate.uid }) }), { pinnedActorUid });
    expect(client.resumePinnedTask).toHaveBeenCalledTimes(1);
    expect(client.resumeTask).not.toHaveBeenCalled();
    remote = { ...remote!, status: { phase: "Running", pinnedActorUid: pinnedTemplate.uid } };
    await expect(ensureTaskAxSandbox(input)).rejects.toThrow("Actor changed during readiness");
  });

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

  it.each(["capacity", "existing-workspace", "existing-execution", "other-failure", "image-deadline",
    "existing-image-deadline", "startup-deadline", "controlled-startup-deadline", "confirmed-existing-execution"] as const)("handles an AX failure based on the prelaunch condition (%s)", async mode => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
      project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    if (mode === "existing-workspace" || mode === "existing-image-deadline") {
      await store.updateTask(task.id, { workspacePath: "/workspace/existing" });
    }
    if (mode === "existing-execution" || mode === "confirmed-existing-execution") {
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
    const capacityFailure = "rpc error: code = ResourceExhausted desc = no free workers available";
    const imageDeadline = "creating guest OCI bundle: in imageCache.EnsureImage: while unpacking layer: context deadline exceeded";
    const startupDeadline = mode === "startup-deadline" || mode === "controlled-startup-deadline";
    const detail = mode === "other-failure" ? "snapshot restore failed"
      : startupDeadline ? "resuming actor: rpc error: code = DeadlineExceeded desc = context deadline exceeded"
      : mode === "image-deadline" || mode === "existing-image-deadline" ? imageDeadline : capacityFailure;
    const client = {
      getTask: vi.fn(),
      ensureTask: vi.fn(async (input: AxTask) => ({ ...input, status: { phase: "Failed", conditions: [{
        type: "Ready", status: "False", reason: "ActorResumeFailed",
        message: detail,
      }, ...(mode === "confirmed-existing-execution" ? [{ type: "ResumeFailureConfirmed", status: "True", reason: "OriginalActorReleased" }] : [])] } })), resumeTask, waitForReady,
    };
    const operation = ensureTaskAxSandbox({ store, client, taskId: task.id, runOwner: "owner",
      atespace: "ci-agent", image: "runner:test", timeoutMs: 1000,
      ...(mode === "controlled-startup-deadline" ? { controlledLaunch: true as const } : {}) });
    if (mode === "capacity") {
      const ref = await operation;
      expect(resumeTask).toHaveBeenCalledWith(ref, expect.objectContaining({ timeoutMs: expect.any(Number) }));
      expect(waitForReady).toHaveBeenCalledWith(ref, expect.any(Object));
      expect(client.ensureTask).toHaveBeenCalledOnce();
    } else if (mode === "image-deadline" || mode === "startup-deadline") {
      await expect(operation).rejects.toBeInstanceOf(AxDeterministicRefusalError);
      await expect(operation).rejects.toThrow(mode === "image-deadline"
        ? "AX Runner image preparation deadline exceeded" : "AX sandbox startup deadline exceeded");
      expect(resumeTask).not.toHaveBeenCalled();
      expect(waitForReady).not.toHaveBeenCalled();
    } else {
      await expect(operation).rejects.toThrow("remains Failed");
      expect(resumeTask).not.toHaveBeenCalled();
    }
  });
});
