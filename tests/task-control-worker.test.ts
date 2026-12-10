import { afterEach, describe, expect, it, vi } from "vitest";
import { runControlledTaskWorker, type ControlledTaskWorkerInput, type ControlledWorkerFinalization } from "../apps/server/src/task-control-worker.ts";
import { ControlledRuntimeError, prepareControlledRuntime, type ControlledRuntimeSnapshot } from "../apps/server/src/task-control-runtime.ts";
import { createTaskControl, reduceTaskControl, registerTaskControlInitialTurn, claimTaskControlInitialTurn,
  controlledCompletionStopFence, markTaskControlInitialTurnUnknown, requestTaskControl, taskControlHash as hash, type PrismaTaskControlStore } from "../apps/server/src/task-control.ts";
import { claimControlledCompletion, controlledBridgeBindingHash, type ControlledTaskRuntime } from "../apps/server/src/task-control-coordinator.ts";
import type { CodexBridgeJournalRecord, CodexBridgeStatus } from "../packages/runner/src/codex-controlled-bridge.ts";

const key = Buffer.alloc(32, 7), digest = hash("synthetic-runtime");
const birth = { platform: "linux" as const, pid: 3, bootId: "00000000-0000-0000-0000-000000000001", startTicks: "103" };

/** Control-flow fixtures only. These synthetic quiet/stop/sync/release receipts
 * are never evidence that an actual native process or tool writer stopped. */
function fixture(mode: "fresh" | "running" | "unknown" | "complete" | "unregistered" = "running") {
  const prepared = prepareControlledRuntime({ backend: "ax", route: { name: "original-ax-task", atespace: "owned-test-space" },
    binding: { taskId: "original-task", userId: 79, credentialId: "owned-test-credential", provider: "default",
      model: "synthetic", modelProvider: "synthetic", cwd: "/repository" }, executionRoot: "/workspace",
    executionId: "original-execution", executable: "/native/codex", executableHash: digest, sandbox: "read-only",
    pins: { bridgeModuleHash: digest, censusModuleHash: digest, executeModuleHash: digest, environmentModuleHash: digest },
    isolationPolicy: { kind: "exclusive-linux-pid-namespace", receiptHash: digest, nodeExecutableHash: digest,
      pid1: { role: "guest", command: ["/opt/ax/guest", "serve"], executableHash: digest } } });
  const launch = prepared.plan.launch, claim = { taskId: launch.taskId, runOwner: "original-worker" };
  const native = { processId: "original-owner", pid: birth.pid, birthTime: hash(birth), threadId: "original-thread",
    model: launch.model, modelProvider: launch.modelProvider, cwd: launch.cwd, executableHash: launch.executableHash };
  let state = createTaskControl(launch, hash("original-task-facts"));
  if (mode === "running" || mode === "complete") {
    state = reduceTaskControl(state, { kind: "bind_native", native, initialTurnId: "original-auto-turn", receiptHash: hash("synthetic-start") });
  } else if (mode === "unknown") {
    state = registerTaskControlInitialTurn(state, { native, freshThreadReceiptHash: hash("synthetic-fresh-thread"), prompt: "original AUTO goal" }, key);
    state = claimTaskControlInitialTurn(state, key).state;
    state = markTaskControlInitialTurnUnknown(state);
  }
  const complete = () => {
    state = reduceTaskControl(state, { kind: "turn_end", nativeHash: hash(native), turnId: "original-auto-turn", epoch: 0,
      status: "completed", receiptHash: hash("synthetic-end") });
    state = reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: hash(native),
      executionId: launch.initialExecutionId, requestHash: launch.initialRequestHash, turnId: "original-auto-turn", epoch: 0,
      turnEndReceiptHash: hash("synthetic-end"), journalCursor: state.journal?.offset ?? "0", evidenceHash: hash("synthetic-census") } });
    state = reduceTaskControl(state, { kind: "claim_completion", turnId: "original-auto-turn", epoch: 0,
      endReceiptHash: hash("synthetic-end"), quiescenceHash: hash(state.activeTurn!.quiescence), logCursor: "1" });
  };
  if (mode === "complete") complete();
  const events: string[] = [], logs: string[] = [], journal: CodexBridgeJournalRecord[] = [];
  const controller = new AbortController();
  const status = (): CodexBridgeStatus => ({ kind: "status", runtime: "LIVE", native: { pid: birth.pid, birth },
    initialized: true, threadId: native.threadId, ...(state.activeTurn?.status === "running" ? { activeTurnId: state.activeTurn.id } : {}),
    journalOffset: String(journal.length), toolsQuiescent: false, capabilities: { watch: true, takeover: false } });
  const runtime: ControlledTaskRuntime = { executionId: launch.initialExecutionId, requestHash: launch.initialRequestHash,
    processId: native.processId, client: { status: vi.fn(async () => status()),
      observe: vi.fn(async (offset = "0", limit = 100) => ({ kind: "observe" as const, records: journal.slice(Number(offset), Number(offset) + limit),
        nextOffset: String(Math.min(journal.length, Number(offset) + limit)), hasMore: Number(offset) + limit < journal.length })),
      interruptTurn: vi.fn(), startTurn: vi.fn(async (opId, text) => {
        events.push("native-turn-dispatch");
        const bodyHash = hash({ version: 1, bindingHash: controlledBridgeBindingHash(state), kind: "turn-start", opId, input: text });
        journal.push({ version: 1, bindingHash: controlledBridgeBindingHash(state), sequence: journal.length + 1, kind: "operation-receipt",
          opId, bodyHash, state: "ACKNOWLEDGED", threadId: native.threadId, turnId: "original-auto-turn" });
        return { opId, kind: "turn-start" as const, bodyHash, state: "DISPATCHING" as const };
      }) } };
  const store = {
    get: vi.fn<PrismaTaskControlStore["get"]>(async () => structuredClone(state)),
    apply: vi.fn<PrismaTaskControlStore["apply"]>(async input => (state = reduceTaskControl(state, input.action))),
    claimDispatch: vi.fn<PrismaTaskControlStore["claimDispatch"]>(),
    registerInitialTurn: vi.fn<PrismaTaskControlStore["registerInitialTurn"]>(async input => {
      events.push("register-initial"); state = registerTaskControlInitialTurn(state, input, key); return structuredClone(state);
    }),
    claimInitialTurn: vi.fn<PrismaTaskControlStore["claimInitialTurn"]>(async () => {
      const claimed = claimTaskControlInitialTurn(state, key); state = claimed.state; return claimed.command;
    }),
    markInitialTurnUnknown: vi.fn<PrismaTaskControlStore["markInitialTurnUnknown"]>(async () => (state = markTaskControlInitialTurnUnknown(state))),
    ingestBridgeBatch: vi.fn<PrismaTaskControlStore["ingestBridgeBatch"]>(async input => {
      for (const action of input.batch.actions) state = reduceTaskControl(state, action);
      logs.push(...input.batch.logs.map(log => log.message));
      const previous = state.journal;
      state.journal = { offset: input.batch.nextOffset, lastSequence: input.batch.nextSequence,
        lastLogCursor: String(logs.length), batches: previous?.batches ?? [], turnLogs: previous?.turnLogs ?? [] };
      return structuredClone(state);
    }),
  };
  const snapshot: ControlledRuntimeSnapshot = { revision: 1, record: { version: 1, plan: prepared.plan, phase: "running",
    processId: native.processId, initialize: { state: "ACKNOWLEDGED" }, threadStart: { state: "ACKNOWLEDGED" },
    frozen: { daemonBirth: { ...birth, pid: 4, startTicks: "104" }, nativeBirth: birth, native,
      freshThread: true, threadStartReceiptHash: hash("synthetic-fresh-thread") } } };
  const factory = { plan: prepared.plan,
    launch: vi.fn(async () => { events.push("launch"); return snapshot; }), recover: vi.fn(async () => { events.push("recover"); return snapshot; }),
    freshThreadReceipt: vi.fn(() => { events.push("fresh-receipt"); return { freshThread: true as const, native,
      usageBaseline: { kind: "fresh_thread_zero" as const, receiptHash: hash("synthetic-fresh-thread") } }; }),
    coordinatorRuntime: vi.fn(() => runtime), collectCensusPair: vi.fn() };
  const confirmed = (): ControlledWorkerFinalization => ({ state: "confirmed", taskId: claim.taskId,
    executionId: launch.initialExecutionId, requestHash: launch.initialRequestHash, nativeHash: hash(native),
    completionHash: hash(state.completion), stopReceiptHash: hash("synthetic-stop"), syncReceiptHash: hash("synthetic-sync"),
    releaseReceiptHash: hash("synthetic-release") });
  const finalize = vi.fn<ControlledTaskWorkerInput["finalize"]>(async () => confirmed());
  const input: ControlledTaskWorkerInput = { factory, controlStore: store, claim, prompt: "original AUTO goal",
    ...(mode === "fresh" ? { prepared } : {}), assertRunnable: vi.fn(async () => undefined), signal: controller.signal,
    redact: text => text.replaceAll("private-test-value", "[REDACTED]"), finalize };
  const output = () => journal.push({ version: 1, bindingHash: controlledBridgeBindingHash(state), sequence: journal.length + 1,
    kind: "controlled-notification", message: { method: "item/agentMessage/delta", params: {
      threadId: native.threadId, turnId: "original-auto-turn", itemId: "live-item", delta: "AUTO continues private-test-value" } } });
  return { input, factory, store, runtime, controller, events, logs, native, output, confirmed, complete, state: () => state };
}

afterEach(() => vi.useRealTimers());
describe("private original Task worker adapter", () => {
  it("launches once, registers the original prompt after the fresh receipt, and ingests its durable ACK without CLI input", async () => {
    const f = fixture("fresh"), originalIngest = f.store.ingestBridgeBatch.getMockImplementation()!;
    f.store.ingestBridgeBatch.mockImplementation(async input => { const result = await originalIngest(input); f.controller.abort(); return result; });
    await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_aborted" });
    expect(f.events).toEqual(["launch", "fresh-receipt", "register-initial", "native-turn-dispatch"]);
    expect(f.factory.launch).toHaveBeenCalledTimes(1); expect(f.factory.recover).not.toHaveBeenCalled();
    expect(f.store.registerInitialTurn).toHaveBeenCalledWith(expect.objectContaining({ prompt: "original AUTO goal", native: f.native }));
    expect(f.runtime.client.startTurn).toHaveBeenCalledTimes(1); expect(f.state().initial?.phase).toBe("ACKNOWLEDGED");
    expect(f.logs.map(log => JSON.parse(log))).toContainEqual(expect.objectContaining({ type: "thread.started", thread_id: "original-thread" }));
    expect(f.input.finalize).not.toHaveBeenCalled();
  });

  it("continues the same AUTO turn and persists redacted output without input, yielding between bounded iterations", async () => {
    vi.useFakeTimers(); const f = fixture(); f.output();
    const result = runControlledTaskWorker(f.input).catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    const reads = vi.mocked(f.runtime.client.observe).mock.calls.length;
    expect(reads).toBeGreaterThan(0); expect(f.logs).toHaveLength(1);
    expect(JSON.parse(f.logs[0])).toMatchObject({ type: "controlled.output.delta", text: "AUTO continues [REDACTED]" });
    await vi.advanceTimersByTimeAsync(249); expect(f.runtime.client.observe).toHaveBeenCalledTimes(reads);
    await vi.advanceTimersByTimeAsync(1); expect(vi.mocked(f.runtime.client.observe).mock.calls.length).toBeGreaterThan(reads);
    expect(f.state()).toMatchObject({ mode: "AUTO", native: { pid: 3, threadId: "original-thread" }, activeTurn: { id: "original-auto-turn", status: "running" } });
    f.controller.abort(); expect(await result).toMatchObject({ code: "controlled_worker_aborted" });
    expect(f.factory.recover).toHaveBeenCalledTimes(1); expect(f.factory.launch).not.toHaveBeenCalled();
    expect(f.runtime.client.startTurn).not.toHaveBeenCalled(); expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled();
    expect(f.input.finalize).not.toHaveBeenCalled(); expect(f.logs).toHaveLength(1);
  });

  it("observes the original UNKNOWN initial operation after recovery without registering or sending the prompt again", async () => {
    vi.useFakeTimers(); const f = fixture("unknown"); f.input.prompt = "must never be resent";
    const result = runControlledTaskWorker(f.input).catch(error => error);
    await vi.advanceTimersByTimeAsync(500); f.controller.abort();
    expect(await result).toMatchObject({ code: "controlled_worker_aborted" });
    expect(f.factory.recover).toHaveBeenCalledTimes(1); expect(f.factory.launch).not.toHaveBeenCalled();
    expect(f.factory.freshThreadReceipt).not.toHaveBeenCalled(); expect(f.store.registerInitialTurn).not.toHaveBeenCalled();
    expect(f.store.claimInitialTurn).not.toHaveBeenCalled(); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
    expect(f.state().initial?.phase).toBe("UNKNOWN"); expect(f.input.finalize).not.toHaveBeenCalled();
  });

  it("leaves a recovered runtime without its original initial intent pending instead of inventing input", async () => {
    const f = fixture("unregistered");
    await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_initial_missing" });
    expect(f.factory.recover).toHaveBeenCalledTimes(1); expect(f.store.registerInitialTurn).not.toHaveBeenCalled();
    expect(f.runtime.client.startTurn).not.toHaveBeenCalled(); expect(f.input.finalize).not.toHaveBeenCalled();
  });

  it("does not turn a lost launch acknowledgement into recover/relaunch or a successful Runner exit", async () => {
    const f = fixture("fresh"); f.factory.launch.mockRejectedValueOnce(new Error("synthetic lost ACK"));
    await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_backend_pending" });
    expect(f.factory.launch).toHaveBeenCalledTimes(1); expect(f.factory.recover).not.toHaveBeenCalled();
    expect(f.store.registerInitialTurn).not.toHaveBeenCalled(); expect(f.input.finalize).not.toHaveBeenCalled();
  });

  it("names the runtime error code of a retained launch without exposing its message", async () => {
    const f = fixture("fresh");
    f.factory.launch.mockRejectedValueOnce(Object.assign(new Error("private detail"), { code: "owner_ready_unconfirmed" }));
    const error = await runControlledTaskWorker(f.input).catch(value => value);
    expect(error).toMatchObject({ code: "controlled_worker_backend_pending",
      message: "Controlled task execution pending: controlled_worker_backend_pending (owner_ready_unconfirmed)" });
    expect(error.message).not.toContain("private detail");
  });

  it("adds only the runtime's bounded process detail to a retained census failure", async () => {
    const f = fixture("fresh");
    f.factory.launch.mockRejectedValueOnce(new ControlledRuntimeError("unexpected_census_process", "pid=6 ppid=1(ax-task-runner) state=S exe=esbuild"));
    expect((await runControlledTaskWorker(f.input).catch(value => value)).message).toBe(
      "Controlled task execution pending: controlled_worker_backend_pending (unexpected_census_process: pid=6 ppid=1(ax-task-runner) state=S exe=esbuild)");
    const g = fixture("fresh");
    g.factory.launch.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "unexpected_census_process", detail: "/home/private/secret" }));
    expect((await runControlledTaskWorker(g.input).catch(value => value)).message).toBe(
      "Controlled task execution pending: controlled_worker_backend_pending (unexpected_census_process)");
  });

  it("checks the live claim immediately before dispatch and does not send after claim loss", async () => {
    const f = fixture("fresh"); let lost = false; f.input.assertRunnable = vi.fn(async () => {
      if (f.state().initial?.phase === "DISPATCHING") lost = true;
      if (lost) throw new Error("synthetic claim replaced");
    });
    await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_backend_pending" });
    expect(f.store.claimInitialTurn).toHaveBeenCalledTimes(1); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
    expect(f.state().initial?.phase).toBe("UNKNOWN"); expect(f.input.finalize).not.toHaveBeenCalled();
  });

  it("resumes already durable completion through finalize without consulting the stopped native", async () => {
    const f = fixture("complete"), before = hash(f.state());
    const result = await runControlledTaskWorker(f.input);
    expect(result.state.completion).toEqual(f.state().completion); expect(result.finalization).toEqual(f.confirmed());
    expect(f.input.finalize).toHaveBeenCalledTimes(1);
    expect(f.input.finalize).toHaveBeenCalledWith(expect.objectContaining({ claim: f.input.claim, state: f.state(), signal: f.controller.signal }));
    expect(f.factory.recover).not.toHaveBeenCalled(); expect(f.factory.launch).not.toHaveBeenCalled();
    expect(f.factory.coordinatorRuntime).not.toHaveBeenCalled(); expect(f.runtime.client.status).not.toHaveBeenCalled();
    expect(hash(f.state())).toBe(before);
  });

  it("seals an observed terminal-only AUTO result at the durable cursor and excludes takeover", async () => {
    const f = fixture(), turnId = "original-auto-turn", endReceiptHash = hash("terminal-auto-end");
    await f.store.apply({ ...f.input.claim, action: { kind: "turn_end", nativeHash: hash(f.native), turnId, epoch: 0, status: "completed", receiptHash: endReceiptHash } });
    f.state().journal = { offset: "10", lastSequence: 2, lastLogCursor: "5", batches: [],
      turnLogs: [{ turnId, epoch: 0, count: 1, firstCursor: "5", lastCursor: "5" }] };
    const readyStatus: CodexBridgeStatus = { ...await f.runtime.client.status(), journalOffset: "11",
      turnObservation: { turnId, turnEnded: true, turnEndReceiptHash: endReceiptHash, activeToolItems: [], unknownNativeRequests: 0,
        unsupportedChildThreads: false, activeChildThreads: 1, terminalStopReady: true } };
    vi.mocked(f.runtime.client.status).mockResolvedValueOnce(readyStatus).mockResolvedValueOnce({ ...readyStatus, journalOffset: "10" });
    expect((await claimControlledCompletion(f.store, f.input.claim, f.runtime))?.completion).toBeUndefined();
    const completed = await claimControlledCompletion(f.store, f.input.claim, f.runtime);
    expect(completed?.activeTurn?.quiescence).toBeUndefined();
    expect(completed?.completion).toMatchObject({ terminalStopCursor: "10", endReceiptHash, logCursor: "5" });
    expect(controlledCompletionStopFence(completed!)).toMatchObject({ terminalOnly: true, journalCursor: "10", turnId });
    expect(() => requestTaskControl(completed!, "takeover", { opId: "attempt-takeover", userId: completed!.launch.userId,
      connectionId: "synthetic-client", text: "manual input", observedEpoch: 0, accessLevel: 40 }, key)).toThrow("completion_already_claimed");
    vi.mocked(f.input.finalize).mockResolvedValueOnce({ state: "pending" });
    await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_finalization_pending" });
    expect(f.input.finalize).toHaveBeenCalledTimes(1);
    expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
  });

  it("returns from a running original Task only after its durable completion reaches the loop and finalize confirms", async () => {
    const f = fixture(); let reads = 0;
    f.store.get.mockImplementation(async () => {
      // Represents a durable completion recorded between Worker observations.
      if (++reads === 3) f.complete();
      return structuredClone(f.state());
    });
    const result = await runControlledTaskWorker(f.input);
    expect(result.state.completion).toEqual(f.state().completion); expect(f.input.finalize).toHaveBeenCalledTimes(1);
    expect(f.input.finalize).toHaveBeenCalledWith(expect.objectContaining({ snapshot: expect.objectContaining({ revision: 1 }) }));
    expect(f.factory.recover).toHaveBeenCalledTimes(1); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
  });

  it("refuses a different Task claim before any runtime or finalize operation", async () => {
    const f = fixture("complete"); f.input.claim = { ...f.input.claim, taskId: "another-task" };
    await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_binding_changed" });
    expect(f.factory.recover).not.toHaveBeenCalled(); expect(f.factory.launch).not.toHaveBeenCalled();
    expect(f.input.finalize).not.toHaveBeenCalled();
  });

  it("requires finalize confirmation before returning completion and preserves the durable state when stopping is pending", async () => {
    const f = fixture("complete"), before = hash(f.state()); vi.mocked(f.input.finalize).mockResolvedValueOnce({ state: "pending" });
    await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_finalization_pending" });
    expect(f.input.finalize).toHaveBeenCalledTimes(1); expect(hash(f.state())).toBe(before);
    expect(f.store.apply).not.toHaveBeenCalled(); expect(f.factory.launch).not.toHaveBeenCalled();
  });

  it.each(["taskId", "executionId", "requestHash", "nativeHash", "completionHash", "stopReceiptHash", "syncReceiptHash", "releaseReceiptHash"] as const)(
    "rejects an unbound or missing %s finalize receipt", async field => {
      const f = fixture("complete"); const receipt = f.confirmed(); receipt[field] = "wrong-binding";
      vi.mocked(f.input.finalize).mockResolvedValueOnce(receipt);
      await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_finalization_pending" });
      expect(f.input.finalize).toHaveBeenCalledTimes(1); expect(f.store.apply).not.toHaveBeenCalled();
    });

  it("does not finalize after abort or claim loss, and never treats a finalize failure as success", async () => {
    const aborted = fixture("complete"); aborted.controller.abort();
    await expect(runControlledTaskWorker(aborted.input)).rejects.toMatchObject({ code: "controlled_worker_aborted" });
    expect(aborted.input.finalize).not.toHaveBeenCalled();
    const lost = fixture("complete"); lost.input.assertRunnable = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("claim lost"));
    await expect(runControlledTaskWorker(lost.input)).rejects.toMatchObject({ code: "controlled_worker_backend_pending" });
    expect(lost.input.finalize).not.toHaveBeenCalled();
    const failed = fixture("complete"); vi.mocked(failed.input.finalize).mockRejectedValueOnce(new Error("actual stop unknown"));
    await expect(runControlledTaskWorker(failed.input)).rejects.toMatchObject({ code: "controlled_worker_backend_pending" });
    expect(failed.input.finalize).toHaveBeenCalledTimes(1); expect(failed.store.apply).not.toHaveBeenCalled();
  });

  it("keeps completion pending when abort arrives while backend finalization is in flight", async () => {
    const f = fixture("complete"); vi.mocked(f.input.finalize).mockImplementationOnce(async input => {
      expect(input.signal).toBe(f.controller.signal); f.controller.abort(); return f.confirmed();
    });
    await expect(runControlledTaskWorker(f.input)).rejects.toMatchObject({ code: "controlled_worker_aborted" });
    expect(f.input.finalize).toHaveBeenCalledTimes(1); expect(f.store.apply).not.toHaveBeenCalled();
  });
});
