import { describe, expect, it, vi } from "vitest";
import { createTaskRedactor } from "../packages/shared/src/index.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { preparePinnedAxProjectInputs } from "../apps/server/src/runtime/ax/workspace/ax-project-reference-inputs.ts";
import { seedPinnedAxProjectReference } from "../apps/server/src/runtime/ax/workspace/ax-project-reference-seed.ts";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { axPlatformInputWorkspacePath } from "../apps/server/src/runtime/ax/workspace/ax-agent-inputs.ts";

const calls = vi.hoisted(() => ({ ensure: vi.fn(), verify: vi.fn(), prepare: vi.fn(), writer: vi.fn(),
  verifyPreparer: vi.fn(), prepareSeed: vi.fn(), execute: vi.fn(), readSeed: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/task/sandbox.ts", () => ({ ensureTaskAxSandbox: calls.ensure }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-reference-template.ts", () => ({
  verifyAxReferenceTemplate: calls.verify, verifyAxReferencePreparer: calls.verifyPreparer,
}));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts", async original => ({ ...await original<object>(), prepareTaskAxWorkspace: calls.prepare }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-agent-input-writer.ts", () => ({ axPlatformAgentInputWriter: calls.writer }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async original => ({ ...await original<object>(), runAxExecution: calls.execute }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-workspace.ts", async original => ({ ...await original<object>(),
  prepareAxProjectReferenceSeedExecution: calls.prepareSeed, readAxProjectReferenceSeedReceipt: calls.readSeed,
}));

describe("AX project reference inputs", () => {
  it.each(["PROFILE_HARVEST", "PROFILE_CHANGE_NOTICE"] as const)("prepares the pinned reference before offering the input writer to %s", async trigger => {
    vi.resetAllMocks();
    const store = new InMemoryStore();
    const project = { id: 7, pathWithNamespace: "fixture/project" };
    const headSha = "a".repeat(40);
    const task = await store.createTask({ trigger, agent: "codex", project, headSha, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    const source = { taskId: task.id, project, headSha, lockSha256: "b".repeat(64) };
    const template = { name: "reference-template", atespace: "fixture", uid: "11111111-1111-4111-8111-111111111111" };
    const actor = { name: "actor", atespace: "fixture", pinnedActorUid: "22222222-2222-4222-8222-222222222222" };
    const workspacePath = axPlatformInputWorkspacePath(AX_WORKSPACE_ROOT, task.id);
    const writer = { path: `${workspacePath}/inputs/example.json`, writeInput: vi.fn() };
    calls.ensure.mockResolvedValue(actor);
    calls.verify.mockImplementation(async ({ readCurrentClaim }) => expect(await readCurrentClaim()).toEqual({ ...source, runOwner: "owner" }));
    calls.prepare.mockResolvedValue({ workspacePath, headSha, executionId: "ws-fixture" });
    calls.writer.mockReturnValue(writer);
    const input: Parameters<typeof preparePinnedAxProjectInputs>[0] = { store, client: {} as never, guest: {} as never, substrate: {} as never,
      trigger, taskId: task.id, runOwner: "owner", timeoutMs: 1_000, config: { gitlabUrl: "", gitlabToken: "", defaultBranch: "" },
      redactor: createTaskRedactor({ secrets: [] }), preparedReference: { source, template, reader: "guest", preparer: "prepare",
        image: `fixture/runner@sha256:${"c".repeat(64)}`, reference: { name: "reference", path: "/mnt/reference" },
        output: { name: "output", path: AX_WORKSPACE_ROOT }, lockPath: "pnpm-lock.yaml" } };
    await expect(preparePinnedAxProjectInputs({ ...input, preparedReference: { ...input.preparedReference, source: { ...source, headSha: "d".repeat(40) } } }))
      .rejects.toThrow("AX 项目工作区与当前任务不一致");
    expect(calls.ensure).not.toHaveBeenCalled();
    const prepared = await preparePinnedAxProjectInputs(input);
    expect(prepared).toMatchObject({ workspacePath, writer: { path: writer.path } });
    await prepared.writer.writeInput({ evidence: ["fixture"] });
    expect(writer.writeInput).toHaveBeenCalledWith({ evidence: ["fixture"],
      projectReference: { path: "/mnt/reference/checkout", headSha } });
    expect(calls.verify).toHaveBeenCalledWith(expect.objectContaining({ binding: expect.objectContaining({ actor: { name: actor.name, atespace: actor.atespace, uid: actor.pinnedActorUid } }) }));
    expect(calls.prepare).toHaveBeenCalledWith(expect.objectContaining({ expectedHeadSha: headSha, source: { kind: "project", ownerId: task.id,
      reference: { mountPath: "/mnt/reference", lockPath: "pnpm-lock.yaml", lockSha256: source.lockSha256 } } }));
    expect(calls.verify.mock.invocationCallOrder[0]).toBeLessThan(calls.prepare.mock.invocationCallOrder[0]!);
  });
});

it("retains the confirmed seed across a worker takeover after the reader replaces the checkpoint", async () => {
  vi.resetAllMocks();
  const store = new InMemoryStore();
  const trigger = "PROFILE_HARVEST" as const;
  const project = { id: 7, pathWithNamespace: "fixture/project" };
  const headSha = "a".repeat(40);
  const task = await store.createTask({ trigger, agent: "codex", project, payload: { retainedInput: true } });
  const now = Date.now();
  await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date(now).toISOString(),
    claimUntil: new Date(now + 60_000).toISOString(), workerPhase: "PREPARING" });
  const actor = { name: "actor", atespace: "fixture" };
  calls.ensure.mockResolvedValue({ ...actor, pinnedActorUid: "22222222-2222-4222-8222-222222222222" });
  const preparerGuest = {} as never;
  calls.prepareSeed.mockImplementation(async (_guest, taskRef, executionId) => ({ task: taskRef, executionId,
    requestHash: "d".repeat(64), requestPath: "/workspace/seed/request.json", directory: "/workspace/seed", guestRole: "project-reference-preparer" }));
  calls.execute.mockImplementation(async ({ execution }) => {
    const common = { backend: "ax" as const, execution, offsets: { stdout: 0, stderr: 0 } };
    await store.checkpointRunnerExecution({ taskId: task.id, runOwner: "owner", expectedRevision: -1,
      checkpoint: { ...common, phase: "prepared", revision: 0 } });
    await store.checkpointRunnerExecution({ taskId: task.id, runOwner: "owner", expectedRevision: 0,
      checkpoint: { ...common, phase: "starting", revision: 1 } });
    expect(await store.checkpointRunnerExecution({ taskId: task.id, runOwner: "owner", expectedRevision: 1,
      checkpoint: { ...common, phase: "exited", exitCode: 0, revision: 2 } })).toBeDefined();
    return 0;
  });
  const lockSha256 = "b".repeat(64);
  calls.readSeed.mockResolvedValue({ lockSha256 });
  const resolveHead = vi.fn().mockResolvedValueOnce(headSha).mockResolvedValue("f".repeat(40));
  const input: Parameters<typeof seedPinnedAxProjectReference>[0] = {
    store, client: {} as never, guest: {} as never, substrate: {} as never, taskId: task.id, trigger, runOwner: "owner", resolveHead,
    timeoutMs: 1_000, config: { gitlabUrl: "", gitlabToken: "", defaultBranch: "" }, redactor: createTaskRedactor({ secrets: [] }),
    withPreparer: (ref, callback) => { expect(ref).toEqual(actor); return callback(preparerGuest); },
    plan: { template: { name: "reference-template", atespace: "fixture", uid: "11111111-1111-4111-8111-111111111111" },
      reader: "guest", preparer: "prepare", image: `fixture/runner@sha256:${"c".repeat(64)}`,
      reference: { name: "reference", path: "/mnt/reference" }, output: { name: "output", path: AX_WORKSPACE_ROOT },
      lockPath: "pnpm-lock.yaml", preparerLaunch: { command: ["/opt/preparer"], args: ["--port=18081"] } },
  };
  const first = await seedPinnedAxProjectReference(input);
  expect(first.source).toEqual({ taskId: task.id, project, headSha, lockSha256 });
  expect((await store.getTask(task.id))?.headSha).toBe(headSha);
  expect(calls.verifyPreparer.mock.invocationCallOrder[0]).toBeLessThan(calls.prepareSeed.mock.invocationCallOrder[0]!);
  const seeded = (await store.getTask(task.id))!.runnerExecution!;
  expect(await store.checkpointRunnerExecution({ taskId: task.id, runOwner: "owner", expectedRevision: seeded.revision,
    checkpoint: { backend: "ax", offsets: { stdout: 0, stderr: 0 }, phase: "prepared", revision: seeded.revision + 1,
      execution: { ...seeded.execution, executionId: "ws-reader", guestRole: undefined } },
  })).toBeDefined();
  await store.claimProcessTask({ taskId: task.id, runOwner: "replacement", now: new Date(now + 61_000).toISOString(),
    claimUntil: new Date(now + 120_000).toISOString(), workerPhase: "PREPARING" });
  await expect(seedPinnedAxProjectReference({ ...input, runOwner: "replacement" })).resolves.toEqual(first);
  expect(resolveHead).toHaveBeenCalledOnce();
  expect((await store.getTask(task.id))?.payload).toMatchObject({ retainedInput: true });
  expect(calls.prepareSeed).toHaveBeenCalledOnce();
  expect(calls.execute).toHaveBeenCalledOnce();
});
