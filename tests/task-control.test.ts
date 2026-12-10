import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTaskControl, createTaskControlWriterHeadProof, dispatchTaskControl, MAX_TASK_CONTROL_TEXT_BYTES, reduceTaskControl, reduceTaskControlUsage, requestTaskControl, taskControlHash,
  registerTaskControlInitialTurn, claimTaskControlInitialTurn, markTaskControlInitialTurnUnknown, MAX_TASK_CONTROL_INITIAL_PROMPT_BYTES, failedFinalTurn, finalAutoReportUsage,
  type TaskControlLaunch, type TaskControlNative, type TaskControlQuiescence, type TaskControlRequest, type TaskControlState, type TaskControlUsageSample } from "../apps/server/src/task-control.ts";
import { CodexControlledBridgeClient } from "../packages/runner/src/codex-controlled-bridge.ts";
import { prepareControlledRuntime } from "../apps/server/src/task-control-runtime.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";

const hash = (text: string) => taskControlHash(text);
const key = randomBytes(32);
const launch: TaskControlLaunch = { taskId: "task-control-unit", userId: 79, credentialId: "individual-credential", provider: "default", model: "gpt-test",
  modelProvider: "openai", cwd: "/workspace/repo", home: "/workspace/private-home/task-control-unit", executableHash: hash("binary"), backend: "docker",
  route: { name: "owned-container" }, initialExecutionId: "initial-controlled-execution", initialRequestHash: hash("request") };
const native: TaskControlNative = { processId: "original-process", pid: 123, birthTime: taskControlHash(syntheticBirth(123)), threadId: "original-thread", model: launch.model,
  modelProvider: launch.modelProvider, cwd: launch.cwd, executableHash: launch.executableHash };
const nativeHash = taskControlHash(native);
const freshThreadReceiptHash = hash("confirmed-initial-fresh-thread");
function initialFixture(prompt = "ORIGINAL_INITIAL_PRIVATE_SENTINEL", taskId = launch.taskId) {
  const prepared = prepareControlledRuntime({ backend: "docker", route: { containerId: hash("initial-owned-docker"), imageId: `sha256:${hash("image")}`,
    labels: { "ci-agent.controlled": "initial-unit-fixture" }, isolationReceiptHash: hash("isolated") },
    binding: { taskId, userId: launch.userId, credentialId: launch.credentialId, provider: launch.provider, model: launch.model,
      modelProvider: launch.modelProvider, cwd: launch.cwd }, executionRoot: "/owned-runtime", executionId: "initial-unit-runtime", executable: "/native/codex",
    executableHash: launch.executableHash, sandbox: "read-only", pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment") },
    isolationPolicy: syntheticIsolationPolicy("docker", hash("isolated")) });
  const state = createTaskControl(prepared.plan.launch, hash("task-facts"));
  const birth = (pid: number) => ({ platform: "linux" as const, pid, startTicks: `${pid * 100}`, bootId: "a27e2ca4-836c-4ce9-902b-0d4e1903a7d4" });
  state.runtime = { revision: 0, record: syntheticIsolationRecord({ version: 1, plan: prepared.plan, phase: "running", processId: native.processId, ownerPid: 2,
    initialize: { state: "ACKNOWLEDGED", receipt: { ...prepared.plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
    threadStart: { state: "ACKNOWLEDGED", receipt: { ...prepared.plan.bootstrap.threadStart, kind: "thread-start", state: "ACKNOWLEDGED" } },
    frozen: { daemonBirth: birth(124), nativeBirth: birth(native.pid), native, freshThread: true, threadStartReceiptHash: freshThreadReceiptHash } }) };
  return { state, input: { native, freshThreadReceiptHash, prompt } };
}
const request = (opId = "first-input", text = "Remember PRIVATE_INPUT_SENTINEL"): TaskControlRequest => ({ opId, observedEpoch: 0, userId: 79, accessLevel: 30, connectionId: "cli-connection-one", text });
const fixture = () => reduceTaskControl(createTaskControl(launch, hash("task-facts")), { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start") });
const bridgeOp = (state: TaskControlState, opId: string, kind: "interrupt" | "turn_start") => {
  const operation = state.operations.find(value => value.opId === opId)!;
  return kind === "interrupt" ? operation.bridgeInterruptOpId : operation.bridgeTurnStartOpId;
};
const bridgeBody = (state: TaskControlState, opId: string, kind: "interrupt" | "turn_start") => {
  const operation = state.operations.find(value => value.opId === opId)!;
  return (kind === "interrupt" ? operation.bridgeInterruptBodyHash : operation.bridgeTurnStartBodyHash)!;
};

function end(state: TaskControlState, status: "completed" | "interrupted" | "failed" = "completed"): TaskControlState {
  return reduceTaskControl(state, { kind: "turn_end", nativeHash, turnId: state.activeTurn!.id, epoch: state.activeTurn!.epoch, status, receiptHash: hash(`end:${state.activeTurn!.id}:${status}`) });
}
function quiet(state: TaskControlState): TaskControlState {
  const turn = state.activeTurn!;
  return reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash, executionId: launch.initialExecutionId,
    requestHash: launch.initialRequestHash, turnId: turn.id, epoch: turn.epoch, turnEndReceiptHash: turn.endReceiptHash!, journalCursor: state.journal?.offset ?? "999", evidenceHash: hash(`quiet:${turn.id}`) } });
}
function start(state: TaskControlState, opId: string, turnId: string): TaskControlState {
  state = dispatchTaskControl(state, opId, key).state;
  return reduceTaskControl(state, { kind: "turn_start_ack", opId, bridgeOpId: bridgeOp(state, opId, "turn_start"), bridgeBodyHash: bridgeBody(state, opId, "turn_start"), native, turnId, receiptHash: hash(`start:${turnId}`) });
}
function human(base = fixture()): TaskControlState {
  let state = requestTaskControl(base, "takeover", request(), key);
  state = dispatchTaskControl(state, "first-input", key).state;
  state = reduceTaskControl(state, { kind: "interrupt_ack", opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "interrupt"), bridgeBodyHash: bridgeBody(state, "first-input", "interrupt"), nativeHash, turnId: "initial-auto-turn", receiptHash: hash("interrupt") });
  state = quiet(end(state, "interrupted"));
  state = reduceTaskControl(state, { kind: "advance_handoff", opId: "first-input" });
  return start(state, "first-input", "first-human-turn");
}
const completionAction = (state: TaskControlState) => ({ kind: "claim_completion" as const, turnId: state.activeTurn!.id, epoch: state.activeTurn!.epoch,
  endReceiptHash: state.activeTurn!.endReceiptHash!, quiescenceHash: taskControlHash(state.activeTurn!.quiescence), logCursor: "9007199254740999" });
const usageFixture = () => reduceTaskControl(createTaskControl(launch, hash("task-facts")), { kind: "bind_native", native, initialTurnId: "initial-auto-turn",
  receiptHash: hash("initial-start"), usageBaseline: { kind: "fresh_thread_zero", receiptHash: hash("confirmed-new-thread-start") } });
const usageSample = (state: TaskControlState, sequence: number, total: number): TaskControlUsageSample => ({ turnId: state.activeTurn!.id, epoch: state.activeTurn!.epoch,
  eventId: hash(`usage:${sequence}:${total}`), journalSequence: sequence, model: launch.model,
  threadTotal: { inputTokens: total - 20, cachedInputTokens: 10, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: total } });
function account(state: TaskControlState, sequence: number, total: number) {
  state = structuredClone(state);
  state.journal ??= { offset: "0", lastSequence: 0, lastLogCursor: "0", batches: [], turnLogs: [] };
  state.journal.offset = `${sequence * 100}`; state.journal.lastSequence = sequence;
  return reduceTaskControlUsage(state, usageSample(state, sequence, total));
}

describe("durable TaskControl domain", () => {
  it("preserves frozen Docker roles in exited metadata and requires the exact final AUTO completion", () => {
    const f = initialFixture();
    let state = reduceTaskControl(f.state, { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start") });
    state = end(state);
    state = reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash,
      executionId: state.launch.initialExecutionId, requestHash: state.launch.initialRequestHash, turnId: state.activeTurn!.id,
      epoch: state.activeTurn!.epoch, turnEndReceiptHash: state.activeTurn!.endReceiptHash!, journalCursor: "999", evidenceHash: hash("final-census") } });
    state = reduceTaskControl(state, completionAction(state));
    const record = state.runtime!.record, completionHash = taskControlHash(state.completion), quietFence = { journalCursor: "999",
      turnEndReceiptHash: state.activeTurn!.endReceiptHash!, turnId: state.activeTurn!.id, epoch: state.activeTurn!.epoch, threadId: native.threadId, nativeBirthHash: native.birthTime };
    const opId = taskControlHash({ kind: "shutdown", taskId: state.taskId, executionId: state.launch.initialExecutionId,
      requestHash: state.launch.initialRequestHash, completionHash, quietFence });
    const binding = record.plan.bridgeLaunch.binding;
    record.phase = "exited";
    record.shutdown = { opId, bodyHash: taskControlHash({ version: 1, bindingHash: taskControlHash(binding), kind: "shutdown", opId, quietFence }),
      completionHash, quietFence, state: "CONFIRMED", receipt: { nativeExitHash: hash("native-exit"), acknowledgementHash: hash("native-exit-ACK"), journalCursor: "2000",
        postCensusHash: hash("strict-post-stop-census"), owner: { processId: record.processId!, executionId: state.launch.initialExecutionId,
          requestHash: state.launch.initialRequestHash, exitCode: 0, resultHash: hash("sealed-result"), offsets: { stdout: 42, stderr: 0 } } } };
    expect(reduceTaskControl(state, completionAction(state))).toBe(state);
    const wrong = structuredClone(state); wrong.runtime!.record.shutdown!.completionHash = hash("unrelated-marker");
    // Even a coherently rehashed stop cannot substitute another completion.
    const stop = wrong.runtime!.record.shutdown!;
    stop.opId = taskControlHash({ kind: "shutdown", taskId: wrong.taskId, executionId: wrong.launch.initialExecutionId,
      requestHash: wrong.launch.initialRequestHash, completionHash: stop.completionHash, quietFence });
    stop.bodyHash = taskControlHash({ version: 1, bindingHash: taskControlHash(binding), kind: "shutdown", opId: stop.opId, quietFence });
    expect(() => reduceTaskControl(wrong, completionAction(wrong))).toThrow("runtime_shutdown_completion_required");
    const unconfirmed = structuredClone(state); delete unconfirmed.runtime!.record.shutdown!.receipt;
    expect(() => reduceTaskControl(unconfirmed, completionAction(unconfirmed))).toThrow("invalid_runtime_shutdown_receipt");
    const reused = structuredClone(state); reused.runtime!.record.isolationRoles!.native.birth.startTicks = "999999";
    expect(() => reduceTaskControl(reused, completionAction(reused))).toThrow("invalid_runtime_isolation_roles");
  });
  it("encrypts the full first AUTO prompt before dispatch and preserves exact registration across phases", () => {
    const f = initialFixture("PRIVATE_INITIAL_INPUT_" + "中".repeat(20_000));
    const registered = registerTaskControlInitialTurn(f.state, f.input, key);
    expect(registered.initial).toMatchObject({ phase: "PLANNED", promptBytes: Buffer.byteLength(f.input.prompt), native });
    expect(registered.initial!.opId).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(registered)).not.toContain("PRIVATE_INITIAL_INPUT_");
    expect(registered.native).toBeUndefined(); expect(registered.activeTurn).toBeUndefined(); expect(registered.usage).toBeUndefined();
    expect(registerTaskControlInitialTurn(registered, f.input, key)).toBe(registered);
    const dispatched = claimTaskControlInitialTurn(registered, key);
    expect(dispatched.command.text).toBe(f.input.prompt); expect(dispatched.state.initial?.phase).toBe("DISPATCHING");
    expect(registerTaskControlInitialTurn(dispatched.state, f.input, key)).toBe(dispatched.state);
    expect(() => registerTaskControlInitialTurn(dispatched.state, { ...f.input, prompt: "different prompt" }, key)).toThrow("initial_intent_already_frozen");
    expect(() => claimTaskControlInitialTurn(dispatched.state, key)).toThrow("initial_dispatch_already_claimed");
  });

  it("bounds initial input separately from human input and checks complete serialized command expansion", () => {
    const f = initialFixture();
    const full = registerTaskControlInitialTurn(f.state, { ...f.input, prompt: "\"".repeat(MAX_TASK_CONTROL_INITIAL_PROMPT_BYTES) }, key);
    expect(claimTaskControlInitialTurn(full, key).command.text.length).toBe(MAX_TASK_CONTROL_INITIAL_PROMPT_BYTES);
    expect(() => registerTaskControlInitialTurn(f.state, { ...f.input, prompt: "x".repeat(MAX_TASK_CONTROL_INITIAL_PROMPT_BYTES + 1) }, key)).toThrow("initial_prompt_budget_exceeded");
    expect(() => registerTaskControlInitialTurn(f.state, { ...f.input, prompt: "\u0001".repeat(400_000) }, key)).toThrow("initial_prompt_budget_exceeded");
    for (const prompt of ["", " \n\t", "unsafe\0prompt", "\ud800"]) expect(() => registerTaskControlInitialTurn(f.state, { ...f.input, prompt }, key)).toThrow("invalid_initial_prompt");
    expect(() => requestTaskControl(fixture(), "takeover", request("human-too-large", "x".repeat(MAX_TASK_CONTROL_TEXT_BYTES + 1)), key)).toThrow("invalid_control_text");
  });

  it("requires encryption and rejects malformed or cross-binding ciphertext without granting dispatch", () => {
    const f = initialFixture();
    expect(() => registerTaskControlInitialTurn(f.state, f.input, undefined)).toThrow("encryption key");
    const registered = registerTaskControlInitialTurn(f.state, f.input, key);
    expect(() => claimTaskControlInitialTurn(registered, randomBytes(32))).toThrow("initial_ciphertext_invalid");
    const different = initialFixture("OTHER_INITIAL_PROMPT"), other = registerTaskControlInitialTurn(different.state, different.input, key);
    const forged = structuredClone(registered); forged.initial!.encryptedPrompt = other.initial!.encryptedPrompt;
    expect(() => claimTaskControlInitialTurn(forged, key)).toThrow("initial_ciphertext_binding_changed");
    const crossTask = initialFixture(f.input.prompt, "other-control-task"), bound = registerTaskControlInitialTurn(crossTask.state, crossTask.input, key);
    forged.initial!.encryptedPrompt = bound.initial!.encryptedPrompt;
    expect(() => claimTaskControlInitialTurn(forged, key)).toThrow("initial_ciphertext_binding_changed");
    const plaintext = structuredClone(registered); plaintext.initial!.encryptedPrompt = f.input.prompt;
    expect(() => claimTaskControlInitialTurn(plaintext, key)).toThrow("invalid_saved_initial_intent");
    const extraPlaintext = structuredClone(registered) as TaskControlState & { initial: Record<string, unknown> };
    extraPlaintext.initial.prompt = f.input.prompt;
    expect(() => claimTaskControlInitialTurn(extraPlaintext, key)).toThrow("invalid_saved_initial_intent");
    expect(registered.initial?.phase).toBe("PLANNED");
  });

  it("keeps unknown initial dispatch controller-free and only accepts its exact original journal ACK", () => {
    const f = initialFixture(), registered = registerTaskControlInitialTurn(f.state, f.input, key);
    const dispatch = claimTaskControlInitialTurn(registered, key);
    const unknown = markTaskControlInitialTurnUnknown(dispatch.state);
    expect(unknown.mode).toBe("UNKNOWN"); expect(unknown.controller).toBeUndefined(); expect(unknown.native).toBeUndefined();
    expect(markTaskControlInitialTurnUnknown(unknown)).toBe(unknown);
    expect(() => claimTaskControlInitialTurn(unknown, key)).toThrow("initial_dispatch_already_claimed");
    const ack = { kind: "initial_turn_ack" as const, native, bridgeOpId: dispatch.command.bridgeOpId, bridgeBodyHash: dispatch.command.bridgeBodyHash,
      turnId: "actual-initial-turn", receiptHash: hash("actual-start-journal") };
    expect(() => reduceTaskControl(registered, ack)).toThrow("initial_dispatch_not_claimed");
    for (const change of [{ native: { ...native, threadId: "replacement" } }, { bridgeBodyHash: hash("other-body") }, { bridgeOpId: hash("other-id") }]) {
      expect(() => reduceTaskControl(unknown, { ...ack, ...change })).toThrow("initial_receipt_changed");
    }
    const acknowledged = reduceTaskControl(unknown, ack);
    expect(acknowledged).toMatchObject({ mode: "AUTO", epoch: 0, initial: { phase: "ACKNOWLEDGED", turnId: ack.turnId },
      native, activeTurn: { id: ack.turnId, kind: "AUTO", status: "running" }, usage: { baselineReceiptHash: freshThreadReceiptHash, threadTotal: { totalTokens: 0 } } });
    expect(acknowledged.completion).toBeUndefined(); expect(reduceTaskControl(acknowledged, ack)).toBe(acknowledged);
    expect(() => reduceTaskControl(acknowledged, { ...ack, turnId: "replacement-turn" })).toThrow("initial_receipt_changed");
    expect(() => reduceTaskControl(acknowledged, { ...ack, receiptHash: hash("different-receipt") })).toThrow("initial_receipt_changed");
  });

  it("requires frozen fresh-thread identity and forbids native authorization before the initial ACK", () => {
    const f = initialFixture();
    expect(() => registerTaskControlInitialTurn(f.state, { ...f.input, native: { ...native, threadId: "resumed-thread" } }, key)).toThrow("initial_fresh_thread_required");
    expect(() => registerTaskControlInitialTurn(f.state, { ...f.input, freshThreadReceiptHash: hash("guessed-zero") }, key)).toThrow("initial_fresh_thread_required");
    const registered = registerTaskControlInitialTurn(f.state, f.input, key);
    expect(() => reduceTaskControl(registered, { kind: "bind_native", native, initialTurnId: "guessed-turn", receiptHash: hash("guessed-start") })).toThrow("initial_acknowledgement_required");
    expect(() => requestTaskControl(registered, "takeover", request(), key)).toThrow();
    expect(() => markTaskControlInitialTurnUnknown(registered)).toThrow("initial_dispatch_not_claimed");
    expect(() => registerTaskControlInitialTurn(fixture(), f.input, key)).toThrow("initial_pristine_control_required");
  });

  it("a bootstrap thread ACK alone cannot register initial AUTO input without early isolation roles", () => {
    const f = initialFixture(); delete f.state.runtime!.record.isolationRoles; delete f.state.runtime!.record.executionWrapper;
    expect(() => registerTaskControlInitialTurn(f.state, f.input, key)).toThrow("initial_fresh_thread_required");
    const wrong = initialFixture(); wrong.state.runtime!.record.isolationRoles!.daemon.executableHash = hash("different-node-ELF");
    expect(() => registerTaskControlInitialTurn(wrong.state, wrong.input, key)).toThrow("invalid_runtime_isolation_roles");
    const statusOnly = initialFixture(); delete statusOnly.state.runtime!.record.threadStart.receipt;
    expect(() => registerTaskControlInitialTurn(statusOnly.state, statusOnly.input, key)).toThrow("invalid_runtime_bootstrap");
  });

  it("requires the exact ingested journal cursor for quiet evidence and every new turn dispatch", () => {
    let state = end(fixture()); state.journal = { offset: "100", lastSequence: 1, lastLogCursor: "0", batches: [], turnLogs: [] };
    const stopped = quiet(state), receipt = stopped.activeTurn!.quiescence!;
    expect(() => reduceTaskControl(state, { kind: "quiescence", receipt: { ...receipt, journalCursor: "99" } })).toThrow("quiescence_cursor_changed");
    state = requestTaskControl(stopped, "takeover", request(), key);
    state.journal!.offset = "200"; state.journal!.lastSequence = 2; delete state.activeTurn!.quiescence;
    expect(() => dispatchTaskControl(state, "first-input", key)).toThrow("handoff_quiescence_required");
    expect(() => reduceTaskControl(state, { kind: "quiescence", receipt })).toThrow("quiescence_cursor_changed");
    state = reduceTaskControl(state, { kind: "quiescence", receipt: { ...receipt, journalCursor: "200", evidenceHash: hash("new-census-after-native-event") } });
    expect(dispatchTaskControl(state, "first-input", key).command.kind).toBe("turn_start");
  });

  it("retains the prior turn epoch and end receipt in a claimed quiet fence, including after an unknown send",()=>{
    const ready=requestTaskControl(quiet(end(fixture())),"takeover",request(),key), dispatched=dispatchTaskControl(ready,"first-input",key);
    if(dispatched.command.kind!=="turn_start") throw Error("expected new turn");
    expect(dispatched.command.epoch).toBe(1); expect(dispatched.command.quietFence.epoch).toBe(0);
    const unknown=reduceTaskControl(dispatched.state,{kind:"unknown",opId:"first-input"});
    expect(unknown.operations[0]!.bridgeTurnStartQuietFence).toEqual(dispatched.command.quietFence);
    for(const change of [{epoch:1},{turnId:"other-ended-turn"},{turnEndReceiptHash:hash("other-end")},{nativeBirthHash:hash("reused-pid")},{threadId:"resumed-thread"}]){
      const broken=structuredClone(unknown); Object.assign(broken.operations[0]!.bridgeTurnStartQuietFence!,change);
      expect(()=>reduceTaskControl(broken,{kind:"unknown",opId:"first-input"})).toThrow("invalid_saved_quiet_fence");
    }
    expect(()=>dispatchTaskControl(unknown,"first-input",key)).toThrow("outcome_unknown");
  });

  it("keeps native authorization behind the Docker runtime freeze without changing the legacy no-runtime path", () => {
    const prepared = prepareControlledRuntime({ backend: "docker", route: { containerId: hash("owned-docker"), imageId: `sha256:${hash("image")}`,
      labels: { "ci-agent.controlled": "unit-fixture" }, isolationReceiptHash: hash("isolated") },
      binding: { taskId: launch.taskId, userId: launch.userId, credentialId: launch.credentialId, provider: launch.provider, model: launch.model,
        modelProvider: launch.modelProvider, cwd: launch.cwd }, executionRoot: "/owned-runtime", executionId: "unit-runtime", executable: "/native/codex",
      executableHash: launch.executableHash, sandbox: "read-only", pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment") },
      isolationPolicy: syntheticIsolationPolicy("docker", hash("isolated")) });
    const state = createTaskControl(prepared.plan.launch, hash("task-facts"));
    state.runtime = { revision: 0, record: { version: 1, plan: prepared.plan, phase: "prepared", initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } } };
    expect(() => reduceTaskControl(state, { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("start") })).toThrow("runtime_native_binding_changed");
    const malformed = structuredClone(state); malformed.runtime!.record.plan.launch.backend = "ax";
    expect(() => reduceTaskControl(malformed, { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("start") })).toThrow("invalid_runtime_record");
    const tampered = structuredClone(state); tampered.runtime!.record.plan.bootstrap.threadStart.bodyHash = hash("different-thread-intent");
    expect(() => reduceTaskControl(tampered, { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("start") })).toThrow("invalid_runtime_bootstrap");
    const ahead = structuredClone(state); ahead.runtime!.revision = 1;
    expect(() => reduceTaskControl(ahead, { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("start") })).toThrow("invalid_runtime_revision");
    expect(fixture().native).toEqual(native);
  });
  it("accepts a zero usage baseline only in the original native bind, never as a later upgrade or resumed history", () => {
    const state = usageFixture(); expect(state.usage?.threadTotal.totalTokens).toBe(0);
    expect(() => reduceTaskControl(fixture(), { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start"),
      usageBaseline: { kind: "fresh_thread_zero", receiptHash: hash("confirmed-new-thread-start") } })).toThrow("usage_baseline_changed");
    expect(() => account(fixture(), 1, 100)).toThrow("usage_baseline_required");
  });

  it("attributes raw thread counter deltas to exact AUTO/HUMAN/AUTO turns without mixing historical use", () => {
    let state = account(usageFixture(), 1, 100).state;
    state = human(state); state = account(state, 2, 140).state;
    state = quiet(end(state)); state = requestTaskControl(state, "return", { ...request("return", "Continue original goal"), observedEpoch: 1 }, key);
    state = start(state, "return", "final-auto-turn"); const result = account(state, 3, 170);
    expect(result.delta.totalTokens).toBe(30); expect(result.mode).toBe("AUTO");
    expect(result.state.usage?.turns.map(turn => [turn.mode, turn.totals.totalTokens])).toEqual([["AUTO", 100], ["HUMAN", 40], ["AUTO", 30]]);
    expect(result.state.usage?.threadTotal.totalTokens).toBe(170);
  });

  it("keeps repeated totals at zero delta and rejects reset, fabricated context estimates, changed model and stale sequences", () => {
    const first = account(usageFixture(), 1, 100).state, repeated = account(first, 2, 100);
    expect(repeated.delta.totalTokens).toBe(0); expect(repeated.state.usage?.turns[0]?.events).toBe(1);
    expect(() => account(first, 2, 90)).toThrow("usage_outcome_unconfirmed");
    const next = structuredClone(first); next.journal!.lastSequence = 2;
    const sample = usageSample(next, 2, 140);
    expect(() => reduceTaskControlUsage(next, { ...sample, model: "another-model" })).toThrow("usage_model_changed");
    expect(() => reduceTaskControlUsage(next, { ...sample, journalSequence: 1 })).toThrow("usage_sequence_changed");
    expect(() => reduceTaskControlUsage(next, { ...sample, threadTotal: { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 200_000 } })).toThrow("usage_outcome_unconfirmed");
    expect(() => reduceTaskControlUsage(next, { ...sample, threadTotal: { ...sample.threadTotal, totalTokens: 200_140 } })).toThrow("usage_outcome_unconfirmed");
    expect(first.usage?.threadTotal.totalTokens).toBe(100);
  });

  it("binds final AUTO completion to its positive turn usage and freezes the resulting usage provenance", () => {
    const noModel = quiet(end(usageFixture())); expect(() => reduceTaskControl(noModel, completionAction(noModel))).toThrow("final_auto_usage_required");
    let state = account(usageFixture(), 1, 100).state;
    state.journal!.lastLogCursor = "1";
    state.journal!.turnLogs = [{ turnId: "initial-auto-turn", epoch: 0, count: 1, firstCursor: "1", lastCursor: "1" }];
    state = quiet(end(state)); state = reduceTaskControl(state, { ...completionAction(state), logCursor: "1" });
    expect(state.completion?.usageHash).toMatch(/^[a-f0-9]{64}$/);
    expect(() => reduceTaskControlUsage(state, usageSample(state, 2, 120))).toThrow("completion_usage_provenance_frozen");
    const changed = structuredClone(state); changed.completion!.usageHash = hash("other-usage");
    expect(() => reduceTaskControl(changed, { ...completionAction(changed), logCursor: "1" })).toThrow("invalid_saved_completion_usage");
  });

  it("counts cache-write input and reasoning output as subsets of their input/output totals", () => {
    const state = usageFixture(); state.journal = { offset: "100", lastSequence: 1, lastLogCursor: "0", batches: [], turnLogs: [] };
    const result = reduceTaskControlUsage(state, { ...usageSample(state, 1, 110), threadTotal: { inputTokens: 100, cachedInputTokens: 40,
      cacheWriteInputTokens: 60, outputTokens: 10, reasoningOutputTokens: 5, totalTokens: 110 } });
    expect(result.delta).toEqual({ inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 60, outputTokens: 10, reasoningOutputTokens: 5, totalTokens: 110 });
    expect(result.state.usage!.threadTotal.totalTokens).toBe(110);
  });

  it("hashes reordered keys identically and refuses silently omitted values", () => {
    expect(taskControlHash({ b: 1, a: { d: "value", c: true } })).toBe(taskControlHash({ a: { c: true, d: "value" }, b: 1 }));
    expect(() => taskControlHash({ value: undefined })).toThrow("invalid_hash_payload");
  });

  it("freezes private launch/native identities and never replaces the original PID/thread", () => {
    const state = fixture();
    expect(() => reduceTaskControl(state, { kind: "bind_native", native: { ...native, pid: 124 }, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start") })).toThrow("native_binding_changed");
    expect(() => createTaskControl({ ...launch, home: launch.cwd }, hash("facts"))).toThrow("private_home_required");
    expect(() => createTaskControl({ ...launch, home: "/" }, hash("facts"))).toThrow("invalid_launch_path");
    expect(() => reduceTaskControl(createTaskControl(launch, hash("facts")), { kind: "bind_native", native: { ...native, model: "other-model" }, initialTurnId: "initial-auto-turn", receiptHash: hash("start") })).toThrow("native_binding_changed");
    expect(reduceTaskControl(state, { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start") })).toBe(state);
  });

  it("persists only encrypted first input and waits for actual tool quiescence before delivery", () => {
    let state = requestTaskControl(fixture(), "takeover", request(), key);
    expect(state.mode).toBe("REQUESTING"); expect(state.epoch).toBe(1);
    expect(JSON.stringify(state)).not.toContain("PRIVATE_INPUT_SENTINEL");
    const dispatch = dispatchTaskControl(state, "first-input", key);
    expect(dispatch.command).toMatchObject({ kind: "interrupt", turnId: "initial-auto-turn", epoch: 1 });
    expect(dispatch.command).not.toHaveProperty("text");
    state = reduceTaskControl(dispatch.state, { kind: "interrupt_ack", opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "interrupt"), bridgeBodyHash: bridgeBody(dispatch.state, "first-input", "interrupt"), nativeHash, turnId: "initial-auto-turn", receiptHash: hash("interrupt") });
    state = end(state, "interrupted");
    expect(() => reduceTaskControl(state, { kind: "advance_handoff", opId: "first-input" })).toThrow("handoff_quiescence_required");
    state = quiet(state);
    state = reduceTaskControl(state, { kind: "advance_handoff", opId: "first-input" });
    const firstInput = dispatchTaskControl(state, "first-input", key);
    expect(firstInput.command).toMatchObject({ kind: "turn_start", turnKind: "HUMAN", text: request().text });
    expect(firstInput.command.bridgeOpId).not.toBe(dispatch.command.bridgeOpId);
    expect(firstInput.command.bridgeOpId).toMatch(/^[a-f0-9]{64}$/);
    expect(dispatch.command.bridgeOpId).toMatch(/^[a-f0-9]{64}$/);
    expect(firstInput.command.bridgeOpId).toBe(state.operations[0]!.bridgeTurnStartOpId);
    expect(firstInput.state.native).toEqual(native);
  });

  it("does not confuse a turn end, another process, or a mismatched epoch with stopped tool writers", () => {
    const state = end(fixture());
    expect(() => reduceTaskControl(state, completionAction({ ...state, activeTurn: { ...state.activeTurn!, quiescence: undefined } }))).toThrow();
    const receipt = quiet(state).activeTurn!.quiescence!;
    for (const replacement of [{ nativeHash: hash("other-native") }, { epoch: 7 }, { turnId: "another-turn" }, { executionId: "different-execution" }, { requestHash: hash("other-request") }, { turnEndReceiptHash: hash("other-end") }]) {
      expect(() => reduceTaskControl(state, { kind: "quiescence", receipt: { ...receipt, ...replacement } })).toThrow();
    }
    expect(() => reduceTaskControl(state, { kind: "quiescence", receipt: true as unknown as TaskControlQuiescence })).toThrow();
  });

  it("allows an identical operation retry but rejects changed text or connection", () => {
    const state = requestTaskControl(fixture(), "takeover", request(), key);
    expect(requestTaskControl(state, "takeover", request(), undefined)).toBe(state);
    expect(() => requestTaskControl(state, "takeover", request("first-input", "changed"), key)).toThrow("operation_payload_changed");
    expect(() => requestTaskControl(state, "takeover", { ...request(), connectionId: "second-cli" }, key)).toThrow("operation_payload_changed");
    const acknowledged = human();
    expect(requestTaskControl(acknowledged, "takeover", request(), key)).toBe(acknowledged);
  });

  it("requires the original user, Developer permission and the current control epoch", () => {
    for (const replacement of [{ userId: 80 }, { accessLevel: 20 }, { observedEpoch: 1 }]) expect(() => requestTaskControl(fixture(), "takeover", { ...request(), ...replacement }, key)).toThrow();
    const state = human();
    expect(() => requestTaskControl(state, "return", { ...request("return", "Continue original goal"), observedEpoch: 1, connectionId: "other-cli" }, key)).toThrow("controller_changed");
    expect(() => requestTaskControl(state, "takeover", { ...request("other-input"), observedEpoch: 1 }, key)).toThrow("automatic_control_required");
  });

  it("rejects empty/control-only, oversized and invalid UTF-8 inputs before state mutation", () => {
    const state = fixture();
    for (const text of ["", " \n\t", "\0", "\x03", "\x1b[5n", "\ud800", "a".repeat(MAX_TASK_CONTROL_TEXT_BYTES + 1)]) expect(() => requestTaskControl(state, "takeover", request("op", text), key)).toThrow("invalid_control_text");
    expect(state.operations).toHaveLength(0); expect(state.mode).toBe("AUTO");
  });

  it("leaves a dispatch outcome UNKNOWN across retries and reconciles only the exact original receipt", () => {
    let state = requestTaskControl(fixture(), "takeover", request(), key);
    state = dispatchTaskControl(state, "first-input", key).state;
    expect(() => dispatchTaskControl(state, "first-input", key)).toThrow("dispatch_already_claimed");
    state = reduceTaskControl(state, { kind: "unknown", opId: "first-input" });
    expect(state.mode).toBe("UNKNOWN");
    expect(() => dispatchTaskControl(state, "first-input", key)).toThrow("outcome_unknown");
    expect(() => requestTaskControl(state, "takeover", { ...request("new-operation"), observedEpoch: 1 }, key)).toThrow("outcome_unknown");
    expect(() => reduceTaskControl(state, { kind: "interrupt_ack", opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "interrupt"), bridgeBodyHash: bridgeBody(state, "first-input", "interrupt"), nativeHash, turnId: "wrong-turn", receiptHash: hash("interrupt") })).toThrow("interrupt_receipt_changed");
    expect(() => reduceTaskControl(state, { kind: "interrupt_ack", opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "turn_start"), bridgeBodyHash: bridgeBody(state, "first-input", "turn_start"), nativeHash, turnId: "initial-auto-turn", receiptHash: hash("interrupt") })).toThrow("interrupt_receipt_changed");
    expect(() => reduceTaskControl(state, { kind: "interrupt_ack", opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "interrupt"), bridgeBodyHash: hash("wrong-command-body"), nativeHash, turnId: "initial-auto-turn", receiptHash: hash("interrupt") })).toThrow("interrupt_receipt_changed");
    state = reduceTaskControl(state, { kind: "interrupt_ack", opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "interrupt"), bridgeBodyHash: bridgeBody(state, "first-input", "interrupt"), nativeHash, turnId: "initial-auto-turn", receiptHash: hash("interrupt") });
    expect(state.mode).toBe("REQUESTING"); expect(state.pendingOpId).toBe("first-input");
  });

  it("serializes HUMAN turns and refuses to dispatch another input while tools are active", () => {
    let state = human();
    const next = { ...request("second-input", "second message"), observedEpoch: 1 };
    expect(() => requestTaskControl(state, "input", next, key)).toThrow("human_turn_still_active");
    state = end(state);
    expect(() => requestTaskControl(state, "input", next, key)).toThrow("human_turn_still_active");
    state = quiet(state); state = requestTaskControl(state, "input", next, key);
    expect(dispatchTaskControl(state, "second-input", key).command).toMatchObject({ kind: "turn_start", turnKind: "HUMAN", text: "second message" });
  });

  it("keeps HUMAN on detach and resumes the original process/thread only on explicit return", () => {
    let state = human();
    const disconnected = structuredClone(state);
    expect(disconnected.mode).toBe("HUMAN"); expect(disconnected.native).toEqual(native);
    state = requestTaskControl(state, "return", { ...request("return", "Continue the original goal after human changes"), observedEpoch: 1 }, key);
    expect(state.mode).toBe("RETURNING");
    state = dispatchTaskControl(state, "return", key).state;
    state = reduceTaskControl(state, { kind: "interrupt_ack", opId: "return", bridgeOpId: bridgeOp(state, "return", "interrupt"), bridgeBodyHash: bridgeBody(state, "return", "interrupt"), nativeHash, turnId: "first-human-turn", receiptHash: hash("human-interrupt") });
    state = quiet(end(state, "interrupted")); state = reduceTaskControl(state, { kind: "advance_handoff", opId: "return" });
    const dispatch = dispatchTaskControl(state, "return", key);
    expect(dispatch.command).toMatchObject({ kind: "turn_start", turnKind: "AUTO" });
    state = reduceTaskControl(dispatch.state, { kind: "turn_start_ack", opId: "return", bridgeOpId: bridgeOp(state, "return", "turn_start"), bridgeBodyHash: bridgeBody(dispatch.state, "return", "turn_start"), native, turnId: "continued-auto-turn", receiptHash: hash("continued-start") });
    expect(state.mode).toBe("AUTO"); expect(state.controller).toBeUndefined(); expect(state.native).toEqual(native); expect(state.activeTurn!.epoch).toBe(1);
  });

  it("recovers a start ACK without sending a second turn, and never reuses the initial turn id", () => {
    let state = quiet(end(fixture())); state = requestTaskControl(state, "takeover", request(), key);
    state = dispatchTaskControl(state, "first-input", key).state;
    state = reduceTaskControl(state, { kind: "unknown", opId: "first-input" });
    expect(() => reduceTaskControl(state, { kind: "turn_start_ack", opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "turn_start"), bridgeBodyHash: bridgeBody(state, "first-input", "turn_start"), native: { ...native, threadId: "new-thread" }, turnId: "new-human-turn", receiptHash: hash("human-start") })).toThrow("native_binding_changed");
    expect(() => reduceTaskControl(state, { kind: "turn_start_ack", opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "turn_start"), bridgeBodyHash: bridgeBody(state, "first-input", "turn_start"), native, turnId: "initial-auto-turn", receiptHash: hash("human-start") })).toThrow("turn_identity_reused");
    const action = { kind: "turn_start_ack" as const, opId: "first-input", bridgeOpId: bridgeOp(state, "first-input", "turn_start"), bridgeBodyHash: bridgeBody(state, "first-input", "turn_start"), native, turnId: "new-human-turn", receiptHash: hash("human-start") };
    state = reduceTaskControl(state, action); expect(state.mode).toBe("HUMAN");
    expect(reduceTaskControl(state, action)).toBe(state);
    expect(() => dispatchTaskControl(state, "first-input", key)).toThrow("pending_operation_changed");
  });

  it("binds encrypted input to Task/launch/op and refuses ciphertext mutation without dispatch", () => {
    const state = requestTaskControl(quiet(end(fixture())), "takeover", request(), key);
    const broken = structuredClone(state); broken.operations[0]!.encryptedBody = "broken";
    expect(() => dispatchTaskControl(broken, "first-input", key)).toThrow("encrypted_input_unavailable");
    expect(broken.operations[0]!.phase).toBe("QUEUED");
    expect(() => dispatchTaskControl(state, "first-input", randomBytes(32))).toThrow("encrypted_input_unavailable");
  });

  it("gives completion and takeover a single winner without finalizing Task status", () => {
    const ready = quiet(end(fixture()));
    const completed = reduceTaskControl(ready, completionAction(ready));
    expect(completed.completion?.logCursor).toBe("9007199254740999");
    expect(completed).not.toHaveProperty("taskStatus");
    expect(reduceTaskControl(completed, completionAction(ready))).toBe(completed);
    expect(() => requestTaskControl(completed, "takeover", request(), key)).toThrow("completion_already_claimed");
    const takeover = requestTaskControl(ready, "takeover", request(), key);
    expect(() => reduceTaskControl(takeover, completionAction(ready))).toThrow("final_auto_turn_required");
  });

  it("withdraws only the original unsent AX takeover after AUTO ends naturally", () => {
    const ax = createTaskControl({ ...launch, backend: "ax", route: { name: "owned-ax", atespace: "owned-space" } }, hash("task-facts"));
    const running = reduceTaskControl(ax, { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start") });
    const queued = requestTaskControl(running, "takeover", request(), key);
    const withdrawal = { ...request(), observedEpoch: 1, text: "" };
    const withdraw = (state: TaskControlState) => requestTaskControl(state, "withdraw_takeover", withdrawal, key);
    expect(() => withdraw(queued)).toThrow("takeover_withdrawal_unavailable");
    expect(() => withdraw(end(queued, "interrupted"))).toThrow("takeover_withdrawal_unavailable");
    expect(() => requestTaskControl(end(queued), "withdraw_takeover", { ...withdrawal, connectionId: "new-connection" }, key)).toThrow("controller_changed");

    const completed = end(dispatchTaskControl(queued, "first-input", key).state);
    expect(() => withdraw(completed)).toThrow("takeover_withdrawal_unavailable");
    const receipt = { kind: "interrupt_already_ended" as const, opId: "first-input", bridgeOpId: bridgeOp(completed, "first-input", "interrupt"),
      bridgeBodyHash: bridgeBody(completed, "first-input", "interrupt"), nativeHash, turnId: "initial-auto-turn",
      turnEndReceiptHash: completed.activeTurn!.endReceiptHash!, receiptHash: hash("interrupt-not-sent") };
    for (const eligible of [end(queued), reduceTaskControl(completed, receipt)]) {
      const settled = withdraw(eligible);
      expect(settled).toMatchObject({ mode: "AUTO", activeTurn: { status: "completed", epoch: 0 }, operations: [{ phase: "REJECTED",
        rejection: { reason: "withdrawn_by_requester", endReceiptHash: eligible.activeTurn!.endReceiptHash } }] });
      expect(settled.pendingOpId).toBeUndefined();
      expect(settled.controller).toBeUndefined();
      expect(withdraw(settled)).toBe(settled);
      expect(() => dispatchTaskControl(settled, "first-input", key)).toThrow("pending_operation_changed");
      if (eligible.operations[0]!.interruptReceiptHash) expect(reduceTaskControl(settled, receipt)).toBe(settled);
      settled.journal = { offset: "10", lastSequence: 2, lastLogCursor: "5", batches: [],
        turnLogs: [{ turnId: "initial-auto-turn", epoch: 0, count: 1, firstCursor: "5", lastCursor: "5" }] };
      expect(reduceTaskControl(settled, { kind: "claim_completion", turnId: "initial-auto-turn", epoch: 0,
        endReceiptHash: settled.activeTurn!.endReceiptHash!, terminalStopCursor: "10", logCursor: "5" }).completion)
        .toMatchObject({ terminalStopCursor: "10", turnId: "initial-auto-turn", epoch: 0 });
    }
    const manualSent = dispatchTaskControl(requestTaskControl(quiet(end(running)), "takeover", request(), key), "first-input", key).state;
    expect(() => withdraw(manualSent)).toThrow("takeover_withdrawal_unavailable");
  });

  it("finalizes a failed original AUTO turn through completion so its native is stopped and reported", () => {
    const failed = quiet(end(fixture(), "failed"));
    expect(reduceTaskControl(failed, completionAction(failed))).toMatchObject({ completion: { turnId: completionAction(failed).turnId } });
    // A credential rejected before any model call leaves no usage sample; only a failed turn may bind zero usage.
    const unusedFailed = quiet(end(usageFixture(), "failed"));
    expect(reduceTaskControl(unusedFailed, completionAction(unusedFailed)).completion?.usageHash).toMatch(/^[a-f0-9]{64}$/);
    const unusedCompleted = quiet(end(usageFixture()));
    expect(() => reduceTaskControl(unusedCompleted, completionAction(unusedCompleted))).toThrow("final_auto_usage_required");
  });

  it("never authorizes completion from HUMAN, an interrupted AUTO turn, or an obsolete receipt", () => {
    const humanReady = quiet(end(human()));
    expect(() => reduceTaskControl(humanReady, completionAction(humanReady))).toThrow("final_auto_turn_required");
    const interrupted = quiet(end(fixture(), "interrupted"));
    expect(() => reduceTaskControl(interrupted, completionAction(interrupted))).toThrow("final_auto_turn_required");
    const ready = quiet(end(fixture()));
    expect(() => reduceTaskControl(ready, { ...completionAction(ready), epoch: 1 })).toThrow("final_auto_turn_required");
    expect(() => reduceTaskControl(ready, { ...completionAction(ready), logCursor: "9223372036854775808" })).toThrow("invalid_cursor");
  });

  it("settles a never-sent quiet takeover after the writer HEAD advances but holds a claimed turn_start", () => {
    const writer: TaskControlLaunch = { ...launch, backend: "ax", route: { name: "exclusive-task", atespace: "owned-space" }, writeScope: { kind: "ax-mr-writer",
      trigger: "SLASH_FIX", projectId: 1, mergeRequestIid: 42, headSha: "a".repeat(40), generation: 1, sourceProjectId: 2, sourceBranch: "fork-feature", targetBranch: "main" } };
    let base = registerTaskControlInitialTurn(createTaskControl(writer, hash("task-facts")), { native, freshThreadReceiptHash, prompt: "original instruction" }, key);
    base = claimTaskControlInitialTurn(base, key).state;
    base = reduceTaskControl(base, { kind: "initial_turn_ack", native, bridgeOpId: base.initial!.opId, bridgeBodyHash: base.initial!.bodyHash, turnId: "initial-auto-turn", receiptHash: hash("initial-start") });
    base = account(base, 1, 100).state; base.journal!.lastLogCursor = "1"; base.journal!.turnLogs = [{ turnId: "initial-auto-turn", epoch: 0, count: 1, firstCursor: "1", lastCursor: "1" }];
    const proof = (state: TaskControlState) => createTaskControlWriterHeadProof(state, "live-worker", { baseSha: "a".repeat(40), finalHeadSha: "b".repeat(40),
      sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("canonical-attribution") });
    for (const status of ["completed", "interrupted"] as const) {
      const queued = requestTaskControl(quiet(end(base, status)), "takeover", request(), key);
      expect(queued.operations[0]).toMatchObject({ dispatch: "turn_start", phase: "QUEUED" }); expect(queued.operations[0]!.expectedTurnId).toBeUndefined();
      const rejected = reduceTaskControl(queued, { kind: "reject_fenced_takeover", opId: "first-input", proof: proof(queued) });
      expect(rejected).toMatchObject({ mode: "AUTO", epoch: 1, operations: [{ phase: "REJECTED", dispatch: "turn_start", rejection: { priorPhase: "QUEUED" } }] });
      expect(rejected.pendingOpId).toBeUndefined(); expect(rejected.controller).toBeUndefined();
      expect(reduceTaskControl(rejected, { kind: "reject_fenced_takeover", opId: "first-input", proof: proof(queued) })).toBe(rejected);
      if (status === "completed") {
        expect(rejected.failure).toBeUndefined();
        expect(reduceTaskControl(rejected, { ...completionAction(rejected), logCursor: "1" }).completion).toMatchObject({ turnId: "initial-auto-turn", epoch: 0 });
      } else expect(rejected.failure).toMatchObject({ reason: "writer_head_fenced_handoff", opId: "first-input", turnId: "initial-auto-turn" });
      for (const forge of [(state: TaskControlState) => { state.operations[0]!.rejection!.priorPhase = "ACKNOWLEDGED"; },
        (state: TaskControlState) => { state.operations[0]!.expectedTurnId = "initial-auto-turn"; }]) {
        const forged = structuredClone(rejected); forge(forged);
        expect(() => reduceTaskControl(forged, { kind: "reject_fenced_takeover", opId: "first-input", proof: proof(queued) })).toThrow("invalid_saved_rejection");
      }
      const claimed = dispatchTaskControl(queued, "first-input", key).state;
      for (const held of [claimed, reduceTaskControl(claimed, { kind: "unknown", opId: "first-input" })]) {
        expect(() => reduceTaskControl(held, { kind: "reject_fenced_takeover", opId: "first-input", proof: proof(held) })).toThrow("fenced_takeover_outcome_unknown");
      }
    }
  });

  it("binds the final report marker to the new AUTO turn after an explicit return", () => {
    let state = quiet(end(human()));
    state = requestTaskControl(state, "return", { ...request("return", "Continue the original goal"), observedEpoch: 1 }, key);
    expect(state.operations.at(-1)!.dispatch).toBe("turn_start");
    state = start(state, "return", "final-auto-turn");
    state = quiet(end(state));
    state = reduceTaskControl(state, completionAction(state));
    expect(state.completion).toMatchObject({ turnId: "final-auto-turn", epoch: 1 });
    expect(state.native).toEqual(native);
    expect(() => reduceTaskControl(state, { ...completionAction(state), turnId: "first-human-turn" })).toThrow("completion_receipt_changed");
  });

  it("freezes stage body hashes matching the actual private bridge client serialization", async () => {
    const { taskId, userId, credentialId, provider, modelProvider, model, cwd, home } = launch;
    const commands: Record<string, unknown>[] = [];
    const client: CodexControlledBridgeClient = new CodexControlledBridgeClient("/workspace/private/control", { taskId, userId, credentialId, provider, modelProvider, model, cwd, home }, async invocation => {
      const command = JSON.parse(invocation.stdin) as Record<string, unknown>;
      commands.push(command);
      return JSON.stringify({ version: 1, bindingHash: client.bindingHash, kind: "operation", toolsQuiescent: false,
        operation: { opId: command.opId, kind: command.kind, bodyHash: taskControlHash(command), state: "DISPATCHING" } });
    });
    const interrupt = dispatchTaskControl(requestTaskControl(fixture(), "takeover", request(), key), "first-input", key);
    expect(interrupt.command.kind).toBe("interrupt");
    if (interrupt.command.kind !== "interrupt") throw new Error("expected interrupt");
    const interruptAck = await client.interruptTurn(interrupt.command.bridgeOpId, interrupt.command.turnId);
    expect(interruptAck.bodyHash).toBe(interrupt.command.bridgeBodyHash);
    expect(interrupt.state.operations[0]!.bridgeInterruptBodyHash).toBe(interruptAck.bodyHash);
    const start = dispatchTaskControl(requestTaskControl(quiet(end(fixture())), "takeover", request(), key), "first-input", key);
    if (start.command.kind !== "turn_start") throw new Error("expected turn start");
    const startAck = await client.startTurn(start.command.bridgeOpId, start.command.text, start.command.quietFence);
    expect(startAck.bodyHash).toBe(start.command.bridgeBodyHash);
    expect(start.state.operations[0]!.bridgeTurnStartBodyHash).toBe(startAck.bodyHash);
    expect(start.state.operations[0]!.bridgeTurnStartQuietFence).toEqual(start.command.quietFence);
    expect(start.command.quietFence).toEqual({ journalCursor: start.state.activeTurn!.quiescence!.journalCursor,
      turnEndReceiptHash: start.state.activeTurn!.endReceiptHash, turnId: start.state.activeTurn!.id, epoch: 0,
      threadId: native.threadId, nativeBirthHash: native.birthTime });
    expect(commands[0]!.opId).not.toBe(commands[1]!.opId);
    expect(commands[0]).not.toHaveProperty("input");
  });

  it("reserves a ledger slot for explicit return when HUMAN inputs reach the limit", () => {
    let state = human();
    for (let index = 1; index <= 62; index++) {
      state = quiet(end(state));
      state = requestTaskControl(state, "input", { ...request(`input-${index}`, `message-${index}`), observedEpoch: 1 }, key);
      state = start(state, `input-${index}`, `human-turn-${index}`);
    }
    state = quiet(end(state));
    expect(state.operations).toHaveLength(63);
    expect(() => requestTaskControl(state, "input", { ...request("last-input", "another message"), observedEpoch: 1 }, key)).toThrow("operation_limit_reached");
    state = requestTaskControl(state, "return", { ...request("return", "Continue original goal"), observedEpoch: 1 }, key);
    state = start(state, "return", "last-auto-turn");
    expect(state.operations).toHaveLength(64); expect(state.mode).toBe("AUTO");
  });
});

/**
 * !145 review (high): a first AUTO turn that a rejected credential (401) fails
 * before any model call must still reach completion, so its native is stopped,
 * its credential synced and its reservations released. The fix is in
 * finalUsageHash (task-control.ts, merged with C1); this drives it through the
 * real initial path, whose ACK creates the empty fresh-thread usage ledger.
 */
describe("failed first AUTO turn without usage", () => {
  const acknowledged = () => {
    const f = initialFixture(), registered = registerTaskControlInitialTurn(f.state, f.input, key);
    const dispatch = claimTaskControlInitialTurn(registered, key);
    return reduceTaskControl(dispatch.state, { kind: "initial_turn_ack", native, bridgeOpId: dispatch.command.bridgeOpId,
      bridgeBodyHash: dispatch.command.bridgeBodyHash, turnId: "actual-initial-turn", receiptHash: hash("actual-start-journal") });
  };
  const quietInitial = (state: TaskControlState) => {
    const turn = state.activeTurn!;
    return reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash,
      executionId: state.launch.initialExecutionId, requestHash: state.launch.initialRequestHash, turnId: turn.id, epoch: turn.epoch,
      turnEndReceiptHash: turn.endReceiptHash!, journalCursor: "999", evidenceHash: hash(`quiet:${turn.id}`) } });
  };

  it("claims completion with an explicit zero-usage receipt and reports the turn as failed", () => {
    const state = acknowledged();
    expect(state.usage).toMatchObject({ turns: [], threadTotal: { totalTokens: 0 } });
    const failed = quietInitial(end(state, "failed"));
    const completed = reduceTaskControl(failed, completionAction(failed));
    expect(completed.completion).toMatchObject({ turnId: "actual-initial-turn", usageHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(failedFinalTurn(completed)).toBe(true);
    // The final report reads this same frozen turn; before, it dereferenced the
    // missing usage turn (`find(...)!.totals`) and threw a TypeError.
    expect(finalAutoReportUsage(completed)).toEqual({ inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 });
  });

  it("reports the frozen positive usage of a completed final AUTO turn", () => {
    let state = account(usageFixture(), 1, 100).state;
    state.journal!.lastLogCursor = "1";
    state.journal!.turnLogs = [{ turnId: "initial-auto-turn", epoch: 0, count: 1, firstCursor: "1", lastCursor: "1" }];
    state = quiet(end(state)); state = reduceTaskControl(state, { ...completionAction(state), logCursor: "1" });
    expect(finalAutoReportUsage(state).totalTokens).toBe(100);
    const changed = structuredClone(state); changed.completion!.usageHash = hash("other-usage");
    expect(() => finalAutoReportUsage(changed)).toThrow("final_auto_usage_provenance_required");
  });

  it("still requires positive usage for a completed first AUTO turn", () => {
    const completedWithoutUsage = quietInitial(end(acknowledged()));
    expect(() => reduceTaskControl(completedWithoutUsage, completionAction(completedWithoutUsage))).toThrow("final_auto_usage_required");
  });
});
