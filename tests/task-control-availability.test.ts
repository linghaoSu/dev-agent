import { describe, expect, it, vi } from "vitest";
import { createAxTaskControlAvailability } from "../apps/server/src/runtime/ax/task/task-control-availability.ts";
import { codexChatGptOAuthModelProvider } from "../apps/server/src/agents/codex/gateway-options.ts";
import { createTaskControl, taskControlHash as hash } from "../apps/server/src/task-control.ts";
import { prepareControlledRuntime } from "../apps/server/src/task-control-runtime.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";

function fixture(scopedOAuth = false) {
  const provider = scopedOAuth ? { actual: "custom", gateway: "codex-native-oauth", credentialId: "credential" } :
    { actual: "default", credentialId: "credential", nativeMethod: "oauth" };
  const modelProvider = scopedOAuth ? codexChatGptOAuthModelProvider : "openai";
  const p = prepareControlledRuntime({ backend: "ax", route: { name: "own-task", atespace: "own-space" },
    binding: { taskId: "task", userId: 79, credentialId: "credential", provider: scopedOAuth ? "custom" : "default", model: "synthetic", modelProvider, cwd: "/repository" },
    executionRoot: "/workspace", executionId: "own-execution", executable: "/native/codex", executableHash: hash("binary"), sandbox: "workspace-write",
    pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment") },
    isolationPolicy: syntheticIsolationPolicy("ax", hash("creation")) });
  const native = { processId: "owner", pid: 3, birthTime: hash(syntheticBirth(3)), threadId: "thread", model: "synthetic", modelProvider, cwd: "/repository", executableHash: hash("binary") };
  const record = syntheticIsolationRecord({ version: 1, plan: p.plan, phase: "running", processId: "owner", ownerPid: 2,
    initialize: { state: "ACKNOWLEDGED", receipt: { ...p.plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
    threadStart: { state: "ACKNOWLEDGED", receipt: { ...p.plan.bootstrap.threadStart, kind: "thread-start", state: "ACKNOWLEDGED" } },
    frozen: { daemonBirth: syntheticBirth(4), nativeBirth: syntheticBirth(3), native, freshThread: true, threadStartReceiptHash: hash("fresh") } });
  const task: any = { id: "task", agent: "codex", status: "RUNNING", runOwner: "claim", runClaimUntil: new Date(Date.now() + 60_000).toISOString(), triggerActor: { gitlabUserId: 79 },
    payload: { providerResolved: provider },
    runnerExecution: { backend: "ax", phase: "running", revision: 2, processId: "owner", execution: p.plan.execution, offsets: { stdout: 0, stderr: 0 }, controlledRuntime: record } };
  const state = { ...createTaskControl(p.plan.launch, hash("facts")), native };
  const process = { processId: "owner", pid: 2, state: "PROCESS_STATE_RUNNING" as const, exitCode: 0,
    command: ["node", "/opt/ci-agent/ax-execute.mjs", p.plan.execution.requestPath, p.plan.execution.directory, p.plan.execution.requestHash] };
  const getProcess = vi.fn(async () => process);
  return { task, state, process, getProcess, available: createAxTaskControlAvailability({ getProcess } as any) };
}
describe("public AX task control capability", () => {
  it("requires the actual managed owner of the frozen launch, using a read RPC only", async () => {
    const f = fixture(); expect(await f.available(f.task, f.state, "approve")).toBe(true);
    expect(f.getProcess).toHaveBeenCalledWith({ name: "own-task", atespace: "own-space" }, "owner");
    f.process.pid = 99; expect(await f.available(f.task, f.state, "write")).toBe(false);
    f.process.pid = 2; f.process.command = ["replacement-owner"];
    expect(await f.available(f.task, f.state, "read")).toBe(false);
  });
  it("allows the frozen scoped OAuth gateway to pair and control its managed owner", async () => {
    const f = fixture(true);
    for (const purpose of ["approve", "read", "write"] as const) {
      expect(await f.available(f.task, f.state, purpose)).toBe(true);
    }
    f.getProcess.mockClear();
    delete f.task.payload.providerResolved.gateway;
    expect(await f.available(f.task, f.state, "approve")).toBe(false);
    f.task.payload.providerResolved = { actual: "default", credentialId: "credential", nativeMethod: "oauth" };
    expect(await f.available(f.task, f.state, "write")).toBe(false);
    expect(f.getProcess).not.toHaveBeenCalled();
  });

  it("limits rollout access to the frozen AX route of a listed project without probing other tasks", async () => {
    const f = fixture();
    f.task.project = { id: 123, pathWithNamespace: "synthetic/project" };
    const available = createAxTaskControlAvailability({ getProcess: f.getProcess }, ["synthetic/project"]);
    for (const route of [undefined, "docker"]) {
      f.task.payload.runnerRoute = route;
      for (const purpose of ["approve", "read", "write"] as const) expect(await available(f.task, f.state, purpose)).toBe(false);
    }
    f.task.payload.runnerRoute = "ax";
    expect(await createAxTaskControlAvailability({ getProcess: f.getProcess }, ["0", "999"])(f.task, f.state, "approve")).toBe(false);
    f.task.containerId = "retained-docker";
    expect(await available(f.task, f.state, "write")).toBe(false);
    expect(f.getProcess).not.toHaveBeenCalled();
    delete f.task.containerId;
    expect(await available(f.task, f.state, "approve")).toBe(true);
    expect(f.getProcess).toHaveBeenCalledOnce();
  });

  it.each(["actor", "credential", "legacy", "expired", "native"])("does not advertise control after %s binding drift", async kind => {
    const f = fixture();
    if (kind === "actor") f.task.triggerActor.gitlabUserId = 80;
    if (kind === "credential") f.task.payload.providerResolved.credentialId = "another";
    if (kind === "legacy") delete f.task.runnerExecution.controlledRuntime;
    if (kind === "expired") f.task.runClaimUntil = new Date(Date.now() - 1).toISOString();
    if (kind === "native") f.state.native = { ...f.state.native, pid: 99 };
    expect(await f.available(f.task, f.state, "approve")).toBe(false); expect(f.getProcess).not.toHaveBeenCalled();
  });
  it("returns unavailable when the owner is absent or observation fails without attempting a replacement", async () => {
    const f = fixture(); f.getProcess.mockRejectedValue(new Error("not found"));
    expect(await f.available(f.task, f.state, "write")).toBe(false); expect(f.getProcess).toHaveBeenCalledOnce();
  });
});
