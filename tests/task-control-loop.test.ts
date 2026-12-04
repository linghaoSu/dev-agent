import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { advanceControlledTask, observeControlledQuiet, type ControlledQuietEvidence } from "../apps/server/src/task-control-loop.ts";
import { createTaskControl, reduceTaskControl, requestTaskControl, dispatchTaskControl, TaskControlError, taskControlHash as hash, type TaskControlAction, type TaskControlClaim,
  type TaskControlLaunch, type PrismaTaskControlStore, registerTaskControlInitialTurn, claimTaskControlInitialTurn, reduceTaskControlUsage,
  createTaskControlWriterHeadProof } from "../apps/server/src/task-control.ts";
import { controlledBridgeBindingHash, type ControlledTaskRuntime } from "../apps/server/src/task-control-coordinator.ts";
import type { CodexBridgeStatus } from "../packages/runner/src/codex-controlled-bridge.ts";

const bootId = "00000000-0000-0000-0000-000000000001";
const birth = (pid: number) => ({ platform: "linux" as const, pid, startTicks: String(100 + pid), bootId });
function processRow(pid: number, name: string) {
  return { pid, birth: birth(pid), ppid: pid === 1 ? 0 : 1, pgrp: pid, session: 1, state: "S", numThreads: 1,
    startTicks: birth(pid).startTicks, executableBasename: name, executableHash: hash("exe-" + name), executableError: null,
    commandHash: hash("argv-" + pid), cmdlineHash: hash("cmd-" + pid), tidsHash: hash([String(pid)]), fdCount: 3, stoppedThreadsVerified: false };
}
type Row = ReturnType<typeof processRow>;
const reference = (row: Row) => ({ pid: row.pid, birth: row.birth, commandHash: row.commandHash, cmdlineHash: row.cmdlineHash, executableHash: row.executableHash });
function fixture(ended = true, writer = false) {
  const rows = [processRow(1, "sleep"), processRow(2, "node"), processRow(3, "codex"), processRow(4, "node"), processRow(5, "node")];
  rows[0].commandHash = hash(["sleep", "infinity"]);
  const execution = { directory: "/private/initial-execution", requestPath: "/private/initial-execution/inputs/nonce/request.json", requestHash: hash("request") };
  rows[4].commandHash = hash(["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash]);
  const launch: TaskControlLaunch = { taskId: "original-task", userId: 79, credentialId: "owned-credential", provider: "default",
    model: "synthetic", modelProvider: "synthetic", cwd: "/workspace/repo", home: "/private/home", executableHash: rows[2].executableHash,
    backend: "docker", route: { name: "dedicated-container" }, initialExecutionId: "initial-execution", initialRequestHash: execution.requestHash };
  const native = { processId: "original-owner", pid: 3, birthTime: hash(birth(3)), threadId: "original-thread", model: launch.model,
    modelProvider: launch.modelProvider, cwd: launch.cwd, executableHash: launch.executableHash };
  if (writer) { launch.backend = "ax"; launch.route = { name: "exclusive-task", atespace: "owned-space" }; launch.writeScope = {
    kind: "ax-mr-writer", trigger: "SLASH_FIX", projectId: 1, mergeRequestIid: 42, headSha: "a".repeat(40), generation: 1,
    sourceProjectId: 2, sourceBranch: "fork-feature", targetBranch: "main" }; }
  let state = createTaskControl(launch, hash("task-facts"));
  if (writer) {
    const key = randomBytes(32); state = registerTaskControlInitialTurn(state, { native, freshThreadReceiptHash: hash("fresh-thread"), prompt: "original instruction" }, key);
    state = claimTaskControlInitialTurn(state, key).state;
    state = reduceTaskControl(state, { kind: "initial_turn_ack", native, bridgeOpId: state.initial!.opId, bridgeBodyHash: state.initial!.bodyHash,
      turnId: "original-auto-turn", receiptHash: hash("initial-native-ack") });
  } else state = reduceTaskControl(state, { kind: "bind_native", native, initialTurnId: "original-auto-turn", receiptHash: hash("initial-native-ack") });
  state.journal = { offset: "100", lastSequence: 1, lastLogCursor: "1", batches: [],
    turnLogs: [{ turnId: "original-auto-turn", epoch: 0, count: 1, firstCursor: "1", lastCursor: "1" }] };
  if (writer) state = reduceTaskControlUsage(state, { turnId: "original-auto-turn", epoch: 0, eventId: hash("actual-usage"), journalSequence: 1,
    model: launch.model, threadTotal: { inputTokens: 2, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: 3 } }).state;
  if (ended) state = reduceTaskControl(state, { kind: "turn_end", nativeHash: hash(native), turnId: "original-auto-turn", epoch: 0, status: "completed", receiptHash: hash("actual-end") });
  const status = (): CodexBridgeStatus => ({ kind: "status", runtime: "LIVE", native: { pid: 3, birth: birth(3) }, threadId: native.threadId,
    ...(ended ? {} : { activeTurnId: "original-auto-turn" }), journalOffset: "100", toolsQuiescent: false,
    turnObservation: { turnId: "original-auto-turn", turnEnded: ended, ...(ended ? { turnEndReceiptHash: hash("actual-end") } : {}),
      activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false }, capabilities: { watch: true, takeover: false } });
  const moduleHash = createHash("sha256").update(fs.readFileSync("docker/codex-controlled-quiescence.mjs")).digest("hex");
  const sample = { platform: "linux", startedAtNs: "100000000", finishedAtNs: "110000000", bootId, pidNamespace: "pid:[42]",
    collectorPid: 4, collectorModuleHash: moduleHash, processes: rows };
  const a = structuredClone(sample), b = structuredClone(sample); b.startedAtNs = "200000000"; b.finishedAtNs = "210000000";
  const wrapper = { ...reference(rows[4]), launchReceiptHash: hash("actual-owner-launch"), execution };
  const evidence: ControlledQuietEvidence = { before: status(), after: status(), pair: { version: 1, kind: "census-pair", moduleHash, samples: [a, b] },
    collector: { ...reference(rows[3]), moduleHash, receiptHash: hash("actual-census-exit-zero") }, executionWrapper: wrapper,
    isolationRoles: { isolation: { kind: "exclusive-linux-pid-namespace", pidNamespace: "pid:[42]", bootId, receiptHash: hash("dedicated-creation") },
      pid1: { role: "anchor", reference: reference(rows[0]) }, native: reference(rows[2]), daemon: reference(rows[1]), executionWrapper: wrapper } };
  const claim: TaskControlClaim = { taskId: state.taskId, runOwner: "live-worker" };
  const runtime: ControlledTaskRuntime = { executionId: launch.initialExecutionId, requestHash: launch.initialRequestHash, processId: native.processId,
    client: { status: vi.fn(async () => status()), observe: vi.fn(async (afterOffset = "0") => ({ kind: "observe" as const, nextOffset: afterOffset, records: [], hasMore: false })),
      interruptTurn: vi.fn(), startTurn: vi.fn() } };
  const store = { get: vi.fn(async () => state), apply: vi.fn(async (input: TaskControlClaim & { action: TaskControlAction }) => (state = reduceTaskControl(state, input.action))),
    claimDispatch: vi.fn(), claimInitialTurn: vi.fn(), markInitialTurnUnknown: vi.fn(), ingestBridgeBatch: vi.fn<PrismaTaskControlStore["ingestBridgeBatch"]>() };
  const collect = vi.fn(async () => evidence);
  return { store, claim, runtime, collect, evidence, first: a, second: b, state: () => state };
}

describe("private controlled task loop", () => {
  const queueTakeover = (f: ReturnType<typeof fixture>) => {
    Object.assign(f.state(), requestTaskControl(f.state(), "takeover", { opId: "queued-takeover", observedEpoch: 0, userId: 79,
      accessLevel: 30, connectionId: "original-cli", text: "inspect" }, randomBytes(32)));
  };

  it.each(["completed", "interrupted"] as const)("resolves only the proven old takeover after original AUTO %s and remains terminal after loop recovery", async outcome => {
    const f = fixture(false, true); queueTakeover(f);
    Object.assign(f.state(), reduceTaskControl(f.state(), { kind: "turn_end", nativeHash: hash(f.state().native),
      turnId: "original-auto-turn", epoch: 0, status: outcome, receiptHash: hash("actual-end") }));
    for (const status of [f.evidence.before, f.evidence.after]) {
      delete status.activeTurnId; status.turnObservation = { turnId: "original-auto-turn", turnEnded: true, turnEndReceiptHash: hash("actual-end"),
        activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false };
    }
    f.runtime.client.status = vi.fn(async () => f.evidence.before);
    f.store.claimDispatch.mockRejectedValue(new TaskControlError("merge_request_freshness_required"));
    const prove = vi.fn(async (state) => createTaskControlWriterHeadProof(state, f.claim.runOwner,
      { baseSha: "a".repeat(40), finalHeadSha: "b".repeat(40), sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("canonical-attribution") }));
    const result = await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value, proveWriterHeadChange: prove });
    expect(result).toMatchObject(outcome === "completed" ? { completionReady: true } : { completionReady: false, failureReady: true });
    expect(f.state()).toMatchObject({ mode: "AUTO", epoch: 1, operations: [{ phase: "REJECTED" }] }); expect(prove).toHaveBeenCalledOnce();
    expect(f.runtime.client.startTurn).not.toHaveBeenCalled(); expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled();
    vi.mocked(f.runtime.client.observe).mockClear(); f.store.claimDispatch.mockClear();
    await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value, proveWriterHeadChange: prove });
    expect(f.runtime.client.observe).not.toHaveBeenCalled(); expect(f.store.claimDispatch).not.toHaveBeenCalled(); expect(prove).toHaveBeenCalledOnce();
  });

  it.each(["completed", "interrupted"] as const)("settles a never-sent quiet takeover after original AUTO %s once HEAD freshness refuses its send", async outcome => {
    const f = fixture(false, true);
    Object.assign(f.state(), reduceTaskControl(f.state(), { kind: "turn_end", nativeHash: hash(f.state().native),
      turnId: "original-auto-turn", epoch: 0, status: outcome, receiptHash: hash("actual-end") }));
    for (const status of [f.evidence.before, f.evidence.after]) {
      delete status.activeTurnId; status.turnObservation = { turnId: "original-auto-turn", turnEnded: true, turnEndReceiptHash: hash("actual-end"),
        activeToolItems: [], unknownNativeRequests: 0, unsupportedChildThreads: false };
    }
    f.runtime.client.status = vi.fn(async () => f.evidence.before);
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: true });
    queueTakeover(f); expect(f.state().operations[0]).toMatchObject({ dispatch: "turn_start", phase: "QUEUED" });
    f.store.claimDispatch.mockRejectedValue(new TaskControlError("merge_request_freshness_required"));
    const prove = vi.fn(async (state) => createTaskControlWriterHeadProof(state, f.claim.runOwner,
      { baseSha: "a".repeat(40), finalHeadSha: "b".repeat(40), sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("canonical-attribution") }));
    const result = await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value, proveWriterHeadChange: prove });
    expect(result).toMatchObject(outcome === "completed" ? { completionReady: true } : { completionReady: false, failureReady: true });
    expect(f.state()).toMatchObject({ mode: "AUTO", epoch: 1, operations: [{ phase: "REJECTED", dispatch: "turn_start", rejection: { priorPhase: "QUEUED" } }] });
    expect(prove).toHaveBeenCalledOnce(); expect(f.store.claimDispatch).toHaveBeenCalledOnce();
    expect(f.runtime.client.startTurn).not.toHaveBeenCalled(); expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled();
  });

  it("continues original native output when HEAD freshness refuses a queued operator send", async () => {
    const f = fixture(false); queueTakeover(f);
    const intent = hash(f.state().operations), epoch = f.state().epoch;
    f.store.claimDispatch.mockRejectedValue(new TaskControlError("merge_request_freshness_required"));
    f.runtime.client.observe = vi.fn(async (offset = "0") => ({ kind: "observe" as const, nextOffset: "200", hasMore: false,
      records: offset === "100" ? [{ version: 1 as const, bindingHash: controlledBridgeBindingHash(f.state()), sequence: 2, kind: "controlled-notification",
        message: { method: "item/agentMessage/delta", params: { threadId: "original-thread", turnId: "original-auto-turn", itemId: "live-item", delta: "original AUTO output" } } }] : [] }));
    const logs: string[] = [];
    f.store.ingestBridgeBatch.mockImplementation(async input => {
      logs.push(...input.batch.logs.map(log => log.message));
      f.state().journal!.offset = input.batch.nextOffset; f.state().journal!.lastSequence = input.batch.nextSequence; return f.state();
    });
    expect(await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value })).toMatchObject({
      completionReady: false, blockedCode: "merge_request_freshness_required" });
    expect(logs).toHaveLength(1); expect(JSON.parse(logs[0])).toMatchObject({ type: "controlled.output.delta", text: "original AUTO output" });
    expect(hash(f.state().operations)).toBe(intent); expect(f.state().epoch).toBe(epoch);
    expect(f.state().pendingOpId).toBe("queued-takeover"); expect(f.state().completion).toBeUndefined();
    expect(f.store.claimDispatch).toHaveBeenCalledTimes(1); expect(f.store.apply).not.toHaveBeenCalled();
    expect(f.runtime.client.startTurn).not.toHaveBeenCalled(); expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled();
  });

  it("preserves an acknowledged pending handoff when HEAD rejects advancing to another native turn", async () => {
    const f = fixture(); queueTakeover(f);
    const dispatched = dispatchTaskControl(f.state(), "queued-takeover", randomBytes(32));
    Object.assign(f.state(), reduceTaskControl(dispatched.state, { kind: "interrupt_ack", opId: "queued-takeover",
      bridgeOpId: dispatched.command.bridgeOpId, bridgeBodyHash: dispatched.command.bridgeBodyHash, nativeHash: hash(f.state().native),
      turnId: "original-auto-turn", receiptHash: hash("actual-interrupt-ack") }));
    f.store.apply.mockImplementation(async input => {
      if (input.action.kind === "advance_handoff") throw new TaskControlError("merge_request_freshness_required");
      Object.assign(f.state(), reduceTaskControl(f.state(), input.action)); return f.state();
    });
    expect(await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value })).toMatchObject({
      completionReady: false, blockedCode: "merge_request_freshness_required" });
    expect(f.state()).toMatchObject({ mode: "REQUESTING", epoch: 1, pendingOpId: "queued-takeover", operations: [{ phase: "ACKNOWLEDGED", dispatch: "interrupt" }] });
    expect(f.state().activeTurn?.quiescence).toBeDefined(); expect(f.state().completion).toBeUndefined();
    expect(f.store.claimDispatch).not.toHaveBeenCalled(); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
  });

  it("propagates lifecycle/owner observation failure instead of interpreting a refused operator send as writer authority", async () => {
    const f = fixture(false); queueTakeover(f);
    f.store.claimDispatch.mockRejectedValue(new TaskControlError("merge_request_freshness_required"));
    f.runtime.client.observe = vi.fn(async () => ({ kind: "observe" as const, nextOffset: "200", hasMore: false,
      records: [{ version: 1 as const, bindingHash: controlledBridgeBindingHash(f.state()), sequence: 2, kind: "controlled-notification",
        message: { method: "item/agentMessage/delta", params: { threadId: "original-thread", turnId: "original-auto-turn", itemId: "live-item", delta: "pending output" } } }] }));
    f.store.ingestBridgeBatch.mockRejectedValue(new TaskControlError("merge_request_freshness_required"));
    await expect(advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value })).rejects.toThrow("merge_request_freshness_required");
    expect(f.state().completion).toBeUndefined(); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
    const lostOwner = fixture(false); queueTakeover(lostOwner);
    lostOwner.store.claimDispatch.mockRejectedValue(new TaskControlError("live_task_claim_required"));
    await expect(advanceControlledTask(lostOwner.store, lostOwner.claim, lostOwner.runtime, { collect: lostOwner.collect, redact: value => value })).rejects.toThrow("live_task_claim_required");
  });

  it("does not interrupt, pair or create a Session when watching an AUTO turn without input", async () => {
    const f = fixture(false);
    const before = hash(f.state());
    for (let i = 0; i < 3; i++) expect(await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value })).toMatchObject({ completionReady: false });
    expect(hash(f.state())).toBe(before); expect(f.state().mode).toBe("AUTO");
    expect(f.collect).not.toHaveBeenCalled(); expect(f.store.claimDispatch).not.toHaveBeenCalled();
    expect(f.runtime.client.startTurn).not.toHaveBeenCalled(); expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled();
  });

  it("keeps ingesting visible output from the same running AUTO turn without input", async () => {
    const f = fixture(false), text = "original AUTO keeps working";
    f.state().journal = { offset: "0", lastSequence: 0, lastLogCursor: "0", batches: [], turnLogs: [] };
    f.runtime.client.observe = vi.fn(async (offset = "0") => ({ kind: "observe" as const, nextOffset: "100", hasMore: false,
      records: offset === "0" ? [{ version: 1 as const, bindingHash: controlledBridgeBindingHash(f.state()), sequence: 1, kind: "controlled-notification",
        message: { method: "item/agentMessage/delta", params: { threadId: "original-thread", turnId: "original-auto-turn", itemId: "live-item", delta: text } } }] : [] }));
    const logs: string[] = [];
    f.store.ingestBridgeBatch.mockImplementation(async input => {
      const batch = input.batch; logs.push(...batch.logs.map((log: { message: string }) => log.message));
      f.state().journal!.offset = batch.nextOffset; f.state().journal!.lastSequence = batch.nextSequence;
      return f.state();
    });
    await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value });
    expect(logs).toHaveLength(1); expect(JSON.parse(logs[0])).toMatchObject({ type: "controlled.output.delta", text });
    expect(f.state()).toMatchObject({ mode: "AUTO", activeTurn: { id: "original-auto-turn", status: "running" }, native: { pid: 3, threadId: "original-thread" } });
    expect(f.runtime.client.interruptTurn).not.toHaveBeenCalled(); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
  });

  it("requires end, full cursor and both actual role-bound census samples before recording quiet", async () => {
    const f = fixture();
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: true });
    expect(f.state().activeTurn?.quiescence).toMatchObject({ journalCursor: "100", turnId: "original-auto-turn", turnEndReceiptHash: hash("actual-end") });
    expect(f.store.apply).toHaveBeenCalledTimes(1); expect(f.runtime.client.startTurn).not.toHaveBeenCalled();
    await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect); expect(f.collect).toHaveBeenCalledTimes(1);
  });

  it("does not authorize a background tool writer merely because the turn ended", async () => {
    const f = fixture();
    f.first.processes.push(processRow(9, "node")); f.second.processes.push(processRow(9, "node"));
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: false, blockedCode: "unowned_process" });
    expect(f.state().activeTurn?.quiescence).toBeUndefined(); expect(f.store.apply).not.toHaveBeenCalled();
  });

  it("waits, without failing the Worker, while the bridge has not caught up with a recorded turn end", async () => {
    const f = fixture();
    f.collect.mockRejectedValueOnce(Object.assign(new Error("turn_not_ready_for_census"), { code: "turn_not_ready_for_census" }));
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: false, blockedCode: "turn_not_ready_for_census" });
    expect(f.store.apply).not.toHaveBeenCalled();
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: true });
    // Any other census failure still stops the step.
    const g = fixture(); g.collect.mockRejectedValueOnce(Object.assign(new Error("unexpected_census_process"), { code: "unexpected_census_process" }));
    await expect(observeControlledQuiet(g.store, g.claim, g.runtime, g.collect)).rejects.toMatchObject({ code: "unexpected_census_process" });
  });

  it("passes the census's code-mode host to the reducer as the native's bound helper", async () => {
    const f = fixture(), host = { ...processRow(9, "codex-code-mode-host"), ppid: 3 };
    f.first.processes.push(structuredClone(host)); f.second.processes.push(structuredClone(host));
    f.evidence.codeModeHost = reference(host);
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: true });
  });

  it.each(["namespace", "native-birth", "native-argv", "collector-module", "anchor-identity"])("refuses changed %s census evidence", async fault => {
    const f = fixture();
    if (fault === "namespace") f.second.pidNamespace = "pid:[99]";
    if (fault === "native-birth") f.second.processes[2].birth.startTicks = "999";
    if (fault === "native-argv") f.second.processes[2].commandHash = hash("changed argv");
    if (fault === "collector-module") f.second.collectorModuleHash = hash("another helper");
    if (fault === "anchor-identity") f.second.processes[0].executableHash = hash("another ELF");
    expect((await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).quiet).toBe(false);
    expect(f.store.apply).not.toHaveBeenCalled(); expect(f.state().activeTurn?.quiescence).toBeUndefined();
  });

  it("rejects journal movement while the census was collected", async () => {
    const f = fixture(); f.collect.mockImplementation(async () => { f.state().journal!.offset = "101"; return f.evidence; });
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: false, blockedCode: "controlled_journal_pending" });
    expect(f.store.apply).not.toHaveBeenCalled();
  });

  it("waits for native output ahead of the database without treating it as quiet", async () => {
    const f = fixture(); f.evidence.before.journalOffset = "101";
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: false, blockedCode: "controlled_journal_pending" });
    expect(f.store.apply).not.toHaveBeenCalled();
  });

  it("retries observation after the database cursor wins the quiet apply race", async () => {
    const f = fixture(); f.store.apply.mockImplementation(async () => {
      f.state().journal!.offset = "101";
      throw new (await import("../apps/server/src/task-control.ts")).TaskControlError("quiescence_cursor_changed");
    });
    expect(await observeControlledQuiet(f.store, f.claim, f.runtime, f.collect)).toMatchObject({ quiet: false, blockedCode: "controlled_journal_pending" });
    expect(f.state().activeTurn?.quiescence).toBeUndefined();
  });

  it("resumes postflight from durable completion without consulting an exited native process", async () => {
    const f = fixture();
    expect((await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value })).completionReady).toBe(true);
    f.runtime.client.status = vi.fn(async () => { throw new Error("native already exited"); });
    f.runtime.client.observe = vi.fn(async () => { throw new Error("journal is frozen"); });
    expect(await advanceControlledTask(f.store, f.claim, f.runtime, { collect: f.collect, redact: value => value })).toMatchObject({ completionReady: true });
    expect(f.runtime.client.status).not.toHaveBeenCalled(); expect(f.runtime.client.observe).not.toHaveBeenCalled();
    expect(f.store.claimInitialTurn).not.toHaveBeenCalled(); expect(f.store.claimDispatch).not.toHaveBeenCalled();
  });
});
