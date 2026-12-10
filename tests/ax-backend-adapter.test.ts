import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../apps/server/src/config.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { inertSecretRedactor, type Task } from "../packages/shared/src/index.ts";
import { createAxBackend } from "../apps/server/src/runtime/ax/ax-backend.ts";
import type { CredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { AxGuestClient } from "../packages/runner/src/ax/guest.ts";

const h = vi.hoisted(() => ({
  count: vi.fn(), query: vi.fn(), disconnect: vi.fn(), prismaConstruct: vi.fn(),
  getTask: vi.fn(), stopTaskBackend: vi.fn(), readBackendStopReceipt: vi.fn(), deleteTask: vi.fn(),
  getActor: vi.fn(), getWorkerForActor: vi.fn(), substrateConstruct: vi.fn(),
  guestStopProcess: vi.fn(), runAxExecution: vi.fn(), close: vi.fn(),
}));
// Exercise the real backend construction and its default adapter without
// connecting to a database, Guest or control-plane transport.
vi.mock("../apps/server/node_modules/@prisma/client", async original => ({ ...await original<object>(),
  PrismaClient: class {
    axCredentialReservation = { count: h.count };
    axSessionRuntime = { count: h.count };
    axSessionHistoryArchive = { count: h.count };
    $queryRawUnsafe = h.query;
    $disconnect = h.disconnect;
    constructor() { h.prismaConstruct(); }
  },
}));
vi.mock("../packages/runner/src/ax/client.ts", async original => ({ ...await original<object>(),
  AxClient: class {
    getTask = h.getTask;
    stopTaskBackend = h.stopTaskBackend;
    readBackendStopReceipt = h.readBackendStopReceipt;
    deleteTask = h.deleteTask;
    close = h.close;
  },
}));
vi.mock("../packages/runner/src/ax/guest.ts", async original => ({ ...await original<object>(),
  AxGuestClient: class { stopProcess = h.guestStopProcess; close = h.close; },
}));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async original => ({ ...await original<object>(),
  runAxExecution: h.runAxExecution,
}));
vi.mock("../packages/runner/src/ax/substrate-read.ts", async original => ({ ...await original<object>(),
  AxSubstrateReadClient: class {
    getActor = h.getActor;
    getWorkerForActor = h.getWorkerForActor;
    close = h.close;
    constructor() { h.substrateConstruct(); }
  },
}));

const ref = { atespace: "ci-agent", name: "original-task" };
const expected = { actorUid: "11111111-1111-4111-8111-111111111111", actorTemplateUid: "22222222-2222-4222-8222-222222222222" };
const identity = { ...expected, operationId: "33333333-3333-4333-8333-333333333333",
  workerUid: "44444444-4444-4444-8444-444444444444", workerPodUid: "55555555-5555-4555-8555-555555555555" };
const receipt = { identity, completed: true as const };
function task() {
  return { metadata: ref, status: { phase: "Running", actor: ref.name, conditions: [{ type: "Ready", status: "True" }] } };
}
function actor() {
  return { metadata: { ...ref, uid: expected.actorUid }, status: { state: 2, currentActorTemplateUid: expected.actorTemplateUid,
    workerAssignment: { worker: { name: "hosting-worker", atespace: "" }, workerPodUid: identity.workerPodUid } } };
}
function worker() {
  // Workers are cluster scoped; the Task's atespace does not apply to them.
  return { metadata: { name: "hosting-worker", atespace: "", uid: identity.workerUid }, workerPodUid: identity.workerPodUid };
}
function config(controlled = true, enabled = true): AppConfig {
  return { runnerBackend: "ax", databaseUrl: "postgresql://synthetic.invalid/test",
    gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64"),
    ...(controlled ? { taskControl: { codexModel: "synthetic-model" } } : {}),
    ax: { address: "synthetic-ax.invalid", guestAddress: "synthetic-guest.invalid", substrateAddress: "synthetic-control.invalid",
      // main requires an explicit Guest channel decision (axGuestClientOptions).
      insecure: true, guestAuth: { mode: "isolated-network" }, atespace: ref.atespace, image: "synthetic-image", timeoutMs: 1000, backendStopEnabled: enabled },
  } as AppConfig;
}
const backends: Array<Awaited<ReturnType<typeof createAxBackend>>> = [];
// The production entry point builds one Copilot delivery and hands it to createAxBackend (1.6 C3).
const credentialDelivery = { method: "copilot", revoke: vi.fn(async () => 0) } as unknown as CredentialDelivery;
async function backend(configuration = config(), store = new PrismaTaskStore({} as never)) {
  const result = await createAxBackend(configuration, store, { credentialDelivery });
  backends.push(result);
  return result;
}
beforeEach(() => {
  vi.resetAllMocks();
  h.count.mockResolvedValue(0); h.query.mockResolvedValue([]); h.disconnect.mockResolvedValue(undefined);
  h.getTask.mockResolvedValue(task()); h.getActor.mockResolvedValue(actor()); h.getWorkerForActor.mockResolvedValue(worker());
  h.stopTaskBackend.mockResolvedValue(receipt); h.readBackendStopReceipt.mockResolvedValue(receipt);
});
afterEach(async () => { for (const value of backends.splice(0)) await value.close(); });

describe("Worker's saved process cancellation adapter", () => {
  const frozenRef = { atespace: "saved-space", name: "saved-sandbox" };
  const checkpoint: NonNullable<Task["runnerExecution"]> = {
    backend: "ax", phase: "running", revision: 4, processId: "saved-process",
    execution: { task: frozenRef, executionId: "saved-execution", requestHash: "a".repeat(64),
      requestPath: "/workspace/request.json", directory: "/workspace/execution" },
    offsets: { stdout: 0, stderr: 0 },
  };
  const terminal = { id: "saved-task", status: "CANCELLED", runnerExecution: checkpoint } as Task;
  async function fixture(row: Task | undefined) {
    const store = new PrismaTaskStore({} as never);
    const read = vi.spyOn(store, "getTask").mockResolvedValue(row);
    const result = await backend(config(false), store);
    return { read, cancel: () => result.worker.cancelSavedProcess(terminal.id, checkpoint.revision) };
  }

  it("stops the frozen sandbox and process of the exact terminal checkpoint with task control disabled", async () => {
    const { read, cancel } = await fixture(terminal);
    await expect(cancel()).resolves.toEqual({ status: "stopped" });
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith(terminal.id);
    expect(h.guestStopProcess).toHaveBeenCalledOnce();
    expect(h.guestStopProcess).toHaveBeenCalledWith(frozenRef, checkpoint.processId);
    expect(h.stopTaskBackend).not.toHaveBeenCalled();
  });

  it.each([
    ["task missing", undefined],
    ["replacement owner running", { ...terminal, status: "RUNNING" as const, runOwner: "new" }],
    ["checkpoint replaced", { ...terminal, runnerExecution: { ...checkpoint, revision: 5, processId: "another-process" } }],
    ["checkpoint removed", { ...terminal, runnerExecution: undefined }],
    ["prepared", { ...terminal, runnerExecution: { ...checkpoint, phase: "prepared" as const, processId: undefined } }],
    ["exited", { ...terminal, runnerExecution: { ...checkpoint, phase: "exited" as const, exitCode: 0 } }],
  ] as const)("does not stop a process when the current row is %s", async (_case, row) => {
    const { cancel } = await fixture(row);
    await expect(cancel()).resolves.toEqual({ status: "not-applicable" });
    expect(h.guestStopProcess).not.toHaveBeenCalled();
    expect(h.stopTaskBackend).not.toHaveBeenCalled();
  });

  it("preserves the unknown Start failure until cleanup can reconcile it", async () => {
    const { cancel } = await fixture({ ...terminal, runnerExecution: { ...checkpoint,
      phase: "unconfirmed", processId: undefined } });
    await expect(cancel()).resolves.toMatchObject({
      status: "unconfirmed", cause: { message: "AX start is unconfirmed; cancellation retains its reservation for reconciliation" },
    });
    expect(h.guestStopProcess).not.toHaveBeenCalled();
  });
});

it.each([undefined, "project-reference-preparer"] as const)("recovers the saved checkpoint through Guest role %s", async (guestRole) => {
  const store = new PrismaTaskStore({} as never);
  const input = {
    taskId: "saved-task", runOwner: "replacement-worker", redactor: inertSecretRedactor,
    signal: new AbortController().signal,
  };
  const execution = {
    task: ref, executionId: "saved-execution", requestHash: "a".repeat(64),
    requestPath: "/workspace/request.json", directory: "/workspace/execution",
    ...(guestRole ? { guestRole } : {}),
  };
  vi.spyOn(store, "getTask").mockResolvedValue({ id: input.taskId, runnerExecution: {
    backend: "ax", phase: "running", revision: 4, execution, offsets: { stdout: 0, stderr: 0 },
  } } as Task);
  const preparer = new AxGuestClient({ address: "synthetic-preparer.invalid", insecure: true });
  const preparerRoute = vi.fn();
  const result = await createAxBackend(config(false), store, { credentialDelivery,
    withProjectPreparerGuest: (actor, useGuest) => {
      preparerRoute(actor);
      return useGuest(preparer);
    },
  });
  backends.push(result);
  h.runAxExecution.mockResolvedValue(17);

  await expect(result.worker.recoverSavedExecution(input)).resolves.toBe(17);

  if (guestRole) {
    expect(preparerRoute).toHaveBeenCalledOnce();
    expect(preparerRoute).toHaveBeenCalledWith(ref);
  } else {
    expect(preparerRoute).not.toHaveBeenCalled();
  }
  expect(h.runAxExecution).toHaveBeenCalledWith({
    ...input, store, guest: guestRole ? preparer : result.worker.guest, execution, resumeOnly: true, timeoutMs: 1000,
  });
});

describe("default AX controlled backend stop adapter", () => {
  it("passes the optional business placement default to Worker without enabling backend stop", async () => {
    const configuration = config(true, false); configuration.ax!.workerOptIn = "strict-business-1";
    const result = await backend(configuration);
    expect(result.worker.workerOptIn).toBe("strict-business-1");
    expect(result.worker.backendStop).toBeUndefined();
    expect(h.stopTaskBackend).not.toHaveBeenCalled();
  });

  it("binds the saved Actor and its exact current hosting Worker, including cluster-scoped Worker identity", async () => {
    const adapter = (await backend()).worker.backendStop!;
    expect(await adapter.inspect(ref, expected)).toEqual({ ...expected, workerUid: identity.workerUid, workerPodUid: identity.workerPodUid });
    expect(h.getTask).toHaveBeenCalledWith(ref);
    expect(h.getActor).toHaveBeenCalledWith(ref);
    expect(h.getWorkerForActor).toHaveBeenCalledWith("hosting-worker", { actor: ref, ...expected, workerPodUid: identity.workerPodUid });
    expect(h.stopTaskBackend).not.toHaveBeenCalled();
    expect(h.guestStopProcess).not.toHaveBeenCalled();
  });

  it.each([
    ["Actor name", () => ({ ...actor(), metadata: { ...actor().metadata, name: "foreign-task" } })],
    ["Actor atespace", () => ({ ...actor(), metadata: { ...actor().metadata, atespace: "foreign-space" } })],
    ["Actor UID", () => ({ ...actor(), metadata: { ...actor().metadata, uid: identity.workerUid } })],
    ["Actor template UID", () => ({ ...actor(), status: { ...actor().status, currentActorTemplateUid: identity.workerUid } })],
    ["Actor state", () => ({ ...actor(), status: { ...actor().status, state: 1 } })],
    ["Worker assignment", () => ({ ...actor(), status: { ...actor().status, workerAssignment: undefined } })],
  ] as const)("rejects a changed %s before reading or stopping any Worker", async (_name, invalid) => {
    h.getActor.mockResolvedValue(invalid());
    await expect((await backend()).worker.backendStop!.inspect(ref, expected)).rejects.toThrow("identity is unconfirmed");
    expect(h.getWorkerForActor).not.toHaveBeenCalled();
    expect(h.stopTaskBackend).not.toHaveBeenCalled();
    expect(h.deleteTask).not.toHaveBeenCalled();
    expect(h.guestStopProcess).not.toHaveBeenCalled();
  });

  it.each([
    ["Worker name", () => ({ ...worker(), metadata: { ...worker().metadata, name: "foreign-worker" } })],
    ["Worker UID", () => ({ ...worker(), metadata: { ...worker().metadata, uid: "" } })],
    ["hosting Pod UID", () => ({ ...worker(), workerPodUid: expected.actorUid })],
  ] as const)("rejects an unconfirmed %s without a stop command", async (_name, invalid) => {
    h.getWorkerForActor.mockResolvedValue(invalid());
    await expect((await backend()).worker.backendStop!.inspect(ref, expected)).rejects.toThrow("identity is unconfirmed");
    expect(h.stopTaskBackend).not.toHaveBeenCalled();
    expect(h.deleteTask).not.toHaveBeenCalled();
    expect(h.guestStopProcess).not.toHaveBeenCalled();
  });

  it("forwards termination only to the dedicated StopTaskBackend client and reconciliation only to its read receipt", async () => {
    const adapter = (await backend()).worker.backendStop!;
    expect(await adapter.terminate(ref, identity)).toEqual(receipt);
    expect(await adapter.readReceipt(ref, identity)).toEqual(receipt);
    expect(h.stopTaskBackend).toHaveBeenCalledOnce();
    expect(h.stopTaskBackend).toHaveBeenCalledWith(ref, identity);
    expect(h.readBackendStopReceipt).toHaveBeenCalledOnce();
    expect(h.readBackendStopReceipt).toHaveBeenCalledWith(ref, identity);
    expect(h.deleteTask).not.toHaveBeenCalled();
    expect(h.guestStopProcess).not.toHaveBeenCalled();
    expect(h.getActor).not.toHaveBeenCalled();
  });

  it("propagates unsupported strict RPC failures without a legacy stop or delete fallback", async () => {
    h.stopTaskBackend.mockRejectedValue(new Error("AX backend stop receipt is unconfirmed"));
    const adapter = (await backend()).worker.backendStop!;
    await expect(adapter.terminate(ref, identity)).rejects.toThrow("receipt is unconfirmed");
    expect(h.stopTaskBackend).toHaveBeenCalledOnce();
    expect(h.readBackendStopReceipt).not.toHaveBeenCalled();
    expect(h.deleteTask).not.toHaveBeenCalled();
    expect(h.guestStopProcess).not.toHaveBeenCalled();
  });

  it("leaves controlled backend stop disabled until the explicit deployment gate is enabled", async () => {
    const configuration = config();
    delete configuration.ax!.backendStopEnabled;
    expect((await backend(configuration)).worker.backendStop).toBeUndefined();
    expect((await backend(config(true, false))).worker.backendStop).toBeUndefined();
    expect(h.getActor).not.toHaveBeenCalled();
    expect(h.stopTaskBackend).not.toHaveBeenCalled();
  });

  it("does not add the strict adapter to ordinary AX startup", async () => {
    const result = await backend(config(false));
    expect(result.worker.backendStop).toBeUndefined();
    expect(h.substrateConstruct).not.toHaveBeenCalled();
    expect(h.query).not.toHaveBeenCalled();
  });

  it("rejects a configuration without AX before constructing AX clients or querying its database", async () => {
    // loadConfig gives Compose no `ax` unless RUNNER_AX_PROJECTS is set (2.9 R1); the backend checks `ax`, not the main backend.
    const { ax: _ax, ...compose } = { ...config(), runnerBackend: "docker" } as AppConfig;
    await expect(backend(compose as AppConfig)).rejects.toThrow("AX backend requires its explicit configuration");
    expect(h.prismaConstruct).not.toHaveBeenCalled();
    expect(h.count).not.toHaveBeenCalled();
    expect(h.substrateConstruct).not.toHaveBeenCalled();
  });
});

describe("AX backend under the 2.9 rollout (RUNNER_AX_PROJECTS with docker as the main backend)", () => {
  it("builds from the AX configuration and checks the AX migrations at startup, as RUNNER_BACKEND=ax does", async () => {
    const result = await backend({ ...config(false), runnerBackend: "docker", axProjects: ["123"] } as AppConfig);
    expect(h.prismaConstruct).toHaveBeenCalledTimes(1);
    expect(h.count).toHaveBeenCalled();
    expect(result.worker.atespace).toBe(ref.atespace);
  });
});

describe("AX backend surface before the Worker and Session slices", () => {
  it.each([
    ["execution", (runner: Awaited<ReturnType<typeof createAxBackend>>["runner"]) => runner.executePrompt({} as never, {} as never)],
    ["container execution", (runner: Awaited<ReturnType<typeof createAxBackend>>["runner"]) =>
      runner.executePromptInContainer({} as never, {} as never)],
    ["interactive session", async (runner: Awaited<ReturnType<typeof createAxBackend>>["runner"]) => runner.startInteractive({} as never)],
  ] as const)("refuses %s instead of falling back to Docker", async (_name, run) => {
    const { runner } = await backend(config(false));
    await expect(run(runner)).rejects.toThrow("refusing Docker fallback");
    expect(h.guestStopProcess).not.toHaveBeenCalled();
  });

  // The login slice wires these three to the AX login adapter (they were
  // refused above until then). An agent outside the AX native set is refused by
  // that adapter, before any Guest call, and never by a Docker fallback.
  it.each([
    ["native auth probe", (runner: Awaited<ReturnType<typeof createAxBackend>>["runner"]) => runner.checkAuth({} as never, {} as never)],
    ["model catalog probe", (runner: Awaited<ReturnType<typeof createAxBackend>>["runner"]) => runner.listModels({} as never, {} as never)],
    ["interactive login", async (runner: Awaited<ReturnType<typeof createAxBackend>>["runner"]) => runner.startInteractiveLogin({} as never)],
  ] as const)("routes %s to the AX login adapter instead of Docker", async (_name, run) => {
    const backendInstance = await backend(config(false));
    await expect(run(backendInstance.runner)).rejects.toThrow("AX native credentials currently support opencode and codex only");
    expect(h.guestStopProcess).not.toHaveBeenCalled();
    expect(backendInstance.nativeCredentialAgents).toEqual(["opencode", "codex"]);
  });

  it("refuses a Guest channel without an explicit authorization mode and closes what it opened", async () => {
    const configuration = config(false);
    delete (configuration.ax as { guestAuth?: unknown }).guestAuth;
    await expect(backend(configuration)).rejects.toThrow("AX Guest channel has no authorization mode");
    expect(h.close).toHaveBeenCalled();
    expect(h.disconnect).toHaveBeenCalled();
  });
});

describe("AX OAuth Session credential delivery wiring (1.6 C3)", () => {
  it("hands the delivery createAxBackend receives to the AX OAuth Sessions, which revoke through it", async () => {
    const result = await backend();
    // The Sessions' revokes read deps.delivery (runtime/ax/session/oauth.ts); the same instance must arrive there.
    expect((result.sessions as unknown as { deps: { delivery: unknown } }).deps.delivery).toBe(credentialDelivery);
  });
});
