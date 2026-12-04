import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PrismaTaskControlStore, createTaskControl, createTaskControlWriterHeadProof, taskControlHash as hash, taskControlJournalBatchHash,
  type TaskControlAction, type TaskControlAxMrWriteScope, type TaskControlJournalBatch, type TaskControlState, type TaskControlRequest } from "../apps/server/src/task-control.ts";
import { prepareControlledRuntime, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { syntheticAxNodeAnchoredPolicy, syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";

const originalHead = "a".repeat(40), advancedHead = "b".repeat(40);
const taskSchema = readFileSync(new URL("../apps/server/prisma/schema.prisma", import.meta.url), "utf8").match(/model Task \{([\s\S]*?)\n\}/)![1]!;
const request = (opId = "takeover", observedEpoch = 0): TaskControlRequest => ({ opId, observedEpoch, userId: 79,
  accessLevel: 30, connectionId: "original-cli", text: "inspect the original task" });

/** Exercise the actual store's SQL/domain path without a database or resources.
 * The fixture persists only SQL results; no freshness/reducer is reimplemented. */
async function fixture(scope = true, nodeAnchor = false) {
  const claim = { taskId: "original-writer", runOwner: "live-worker" };
  const writeScope: TaskControlAxMrWriteScope = { kind: "ax-mr-writer", trigger: "SLASH_FIX", projectId: 1,
    mergeRequestIid: 42, headSha: originalHead, generation: 1, sourceProjectId: 2, sourceBranch: "fork-feature", targetBranch: "main" };
  const prepared = prepareControlledRuntime({ backend: "ax", route: { name: "exclusive-task", atespace: "owned-space" },
    binding: { taskId: claim.taskId, userId: 79, credentialId: "selected-native", provider: "default", model: "gpt-test", modelProvider: "openai", cwd: "/workspace/repo" },
    executionRoot: "/workspace/private", executionId: "original-execution", executable: "/native/codex", executableHash: hash("codex"),
    sandbox: "danger-full-access", pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment") },
    isolationPolicy: nodeAnchor ? syntheticAxNodeAnchoredPolicy(hash("trusted-creation")) : syntheticIsolationPolicy("ax", hash("trusted-creation")) });
  if (scope) prepared.plan.launch.writeScope = writeScope;
  const launch = prepared.plan.launch;
  const native = { processId: "original-owner-process", pid: 321, birthTime: hash(syntheticBirth(321)), threadId: "original-native-thread",
    model: launch.model, modelProvider: launch.modelProvider, cwd: launch.cwd, executableHash: launch.executableHash };
  const record = syntheticIsolationRecord({ version: 1, plan: prepared.plan, phase: "running", processId: native.processId, ownerPid: 1234,
    initialize: { state: "ACKNOWLEDGED", receipt: { ...prepared.plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
    threadStart: { state: "ACKNOWLEDGED", receipt: { ...prepared.plan.bootstrap.threadStart, kind: "thread-start", state: "ACKNOWLEDGED" } },
    frozen: { daemonBirth: syntheticBirth(1235), nativeBirth: syntheticBirth(native.pid), native, freshThread: true,
      threadStartReceiptHash: hash("fresh-original-thread") } });
  const task = { id: claim.taskId, status: "RUNNING", agent: "codex", trigger: "SLASH_FIX", projectId: 1, projectPath: "owned/project",
    mergeRequestIid: 42, sourceBranch: "fork-feature", targetBranch: "main", sourceProjectId: 2, issueIid: null, headSha: originalHead, generation: 1, workspacePath: launch.cwd,
    payloadJson: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: launch.credentialId, model: launch.model } },
    triggerActorJson: { gitlabUserId: 79 }, approvalActorJson: null, runOwner: claim.runOwner, runClaimUntil: new Date(Date.now() + 60_000),
    runnerExecutionJson: { backend: "ax", revision: 6, phase: "running", processId: native.processId,
      execution: prepared.plan.execution, controlledRuntime: record } };
  const lifecycle = { status: "OPEN", generation: 1, headSha: originalHead };
  let live = true, state: TaskControlState | undefined, writes = 0, sequence = 0n;
  const logs: Array<{ id: string; sequence: bigint; timestamp: Date; message: string; stream?: string }> = [], usage: unknown[] = [];
  const tx = {
    async $queryRawUnsafe(sql: string, ...args: unknown[]) {
      if (sql.includes("AS live")) return [{ live: live && args[1] === task.runOwner }];
      if (sql.includes('FROM "Task"')) {
        for (const [, column] of sql.slice(0, sql.indexOf('FROM "Task"')).matchAll(/"([A-Za-z_]\w*)"/g)) {
          if (!new RegExp(`^\\s*${column}\\s`, "m").test(taskSchema)) throw new Error(`Task query references nonexistent schema column: ${column}`);
        }
        return [structuredClone(task)];
      }
      if (sql.includes('FROM "MergeRequestLifecycle"')) return [structuredClone(lifecycle)];
      if (sql.includes('FROM "TaskControl"')) return state ? [{ taskId: state.taskId, revision: state.revision, epoch: state.epoch,
        mode: state.mode, bindingHash: state.bindingHash, stateJson: structuredClone(state) }] : [];
      throw new Error("Unexpected fixture SQL read");
    },
    async $executeRawUnsafe(sql: string, ...args: unknown[]) {
      if (sql.startsWith('INSERT INTO "TaskControl"')) state = JSON.parse(args[5] as string);
      else if (sql.startsWith('UPDATE "TaskControl"') && state?.revision === args[5]) state = JSON.parse(args[4] as string);
      else throw new Error("Unexpected fixture SQL write");
      writes++; return 1;
    },
    agentLog: { async create({ data }: { data: { message: string } }) {
      const row = { ...data, id: `log-${++sequence}`, sequence, timestamp: new Date() }; logs.push(row); return row;
    } },
    tokenUsageEvent: { async create({ data }: { data: unknown }) { usage.push(data); return data; } },
  };
  const db = { ...tx, async $transaction<T>(work: (value: typeof tx) => Promise<T>) {
    const saved = structuredClone(state), beforeLogs = logs.length, beforeUsage = usage.length, beforeSequence = sequence;
    try { return await work(tx); }
    catch (error) { state = saved; logs.length = beforeLogs; usage.length = beforeUsage; sequence = beforeSequence; throw error; }
  } };
  const encryptionKey = randomBytes(32), store = new PrismaTaskControlStore(db as never, encryptionKey);
  await store.registerLaunch({ ...claim, launch });
  const initial = { ...claim, native, freshThreadReceiptHash: record.frozen!.threadStartReceiptHash, prompt: "original AUTO instruction" };
  const registerInitial = () => store.registerInitialTurn(initial);
  const acknowledge = async (command: Awaited<ReturnType<typeof store.claimInitialTurn>>) => store.acknowledgeInitialTurn({ ...claim, native,
    bridgeOpId: command.bridgeOpId, bridgeBodyHash: command.bridgeBodyHash, turnId: "original-auto-turn", receiptHash: hash("initial-real-ack") });
  const start = async () => { await registerInitial(); await acknowledge(await store.claimInitialTurn(claim)); };
  const ingestTurn = async (turnId: string, epoch: number, ended = true, status: "completed" | "interrupted" | "failed" = "completed") => {
    const afterOffset = state!.journal?.offset ?? "0", afterSequence = state!.journal?.lastSequence ?? 0;
    const total = (state!.usage?.threadTotal.totalTokens ?? 0) + 3;
    const batch: Omit<TaskControlJournalBatch, "batchHash"> = { afterOffset, nextOffset: String(BigInt(afterOffset) + 100n), afterSequence, nextSequence: afterSequence + 3,
      actions: ended ? [{ kind: "turn_end", nativeHash: hash(native), turnId, epoch, status, receiptHash: hash(`actual-end:${turnId}`) }] : [],
      logs: [{ turnId, epoch, stream: "stdout", message: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "original task result" } }) + "\n" }],
      usage: [{ turnId, epoch, journalSequence: afterSequence + 3, eventId: hash(`native-usage:${turnId}:${afterSequence}`), model: launch.model,
        threadTotal: { inputTokens: total / 3 * 2, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: total / 3, reasoningOutputTokens: 0, totalTokens: total } }] };
    return store.ingestBridgeBatch({ ...claim, batch: { ...batch, batchHash: taskControlJournalBatchHash(batch) } });
  };
  const ingest = (ended = true) => ingestTurn("original-auto-turn", 0, ended);
  const quiet = async () => store.apply({ ...claim, action: { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: hash(native),
    executionId: launch.initialExecutionId, requestHash: launch.initialRequestHash, turnId: state!.activeTurn!.id, epoch: state!.activeTurn!.epoch,
    turnEndReceiptHash: state!.activeTurn!.endReceiptHash!, journalCursor: state!.journal!.offset, evidenceHash: hash("actual-paired-census") } } });
  const complete = async () => store.apply({ ...claim, action: { kind: "claim_completion", turnId: state!.activeTurn!.id, epoch: state!.activeTurn!.epoch,
    endReceiptHash: state!.activeTurn!.endReceiptHash!, quiescenceHash: hash(state!.activeTurn!.quiescence),
    logCursor: state!.journal!.turnLogs.find(turn => turn.turnId === state!.activeTurn!.id && turn.epoch === state!.activeTurn!.epoch)!.lastCursor } });
  const acknowledgeTurn = (opId: string, command: Awaited<ReturnType<typeof store.claimDispatch>>, turnId: string) => store.apply({ ...claim,
    action: { kind: "turn_start_ack", opId, native, bridgeOpId: command.bridgeOpId, bridgeBodyHash: command.bridgeBodyHash, turnId, receiptHash: hash(`actual-start:${turnId}`) } });
  const enterHuman = async () => {
    await start(); await ingest(); await quiet(); await store.request({ ...claim, kind: "takeover", request: request() });
    await acknowledgeTurn("takeover", await store.claimDispatch({ ...claim, opId: "takeover" }), "human-turn");
    await ingestTurn("human-turn", 1); await quiet();
  };
  return { claim, launch, native, record, task, lifecycle, store, registerInitial, acknowledge, start, ingest, ingestTurn, quiet, complete, initial, enterHuman, acknowledgeTurn,
    state: () => structuredClone(state!), writes: () => writes, logs, usage, setLive: (value: boolean) => { live = value; },
    restart: () => new PrismaTaskControlStore(db as never, encryptionKey) };
}

describe("controlled mode change events", () => {
  it("logs each mode change once as a turnless system row without moving the report cursor", async () => {
    const f = await fixture();
    await f.enterHuman();
    await f.store.request({ ...f.claim, kind: "return", request: request("return", 1) });
    await f.acknowledgeTurn("return", await f.store.claimDispatch({ ...f.claim, opId: "return" }), "returned-auto-turn");
    const modes = f.logs.filter(row => row.stream === "system" && row.message.includes('"controlled.mode"'));
    expect(modes.map(row => JSON.parse(row.message))).toEqual([
      { type: "controlled.mode", from: "AUTO", to: "REQUESTING", epoch: 1 },
      { type: "controlled.mode", from: "REQUESTING", to: "HUMAN", epoch: 1 },
      { type: "controlled.mode", from: "HUMAN", to: "RETURNING", epoch: 1 },
      { type: "controlled.mode", from: "RETURNING", to: "AUTO", epoch: 1 },
    ]);
    expect(modes.every(row => !("controlTurnId" in row) && !("controlEpoch" in row))).toBe(true);
    const state = f.state();
    expect(modes.map(row => String(row.sequence))).not.toContain(state.journal!.lastLogCursor);
    expect(state.journal!.turnLogs.flatMap(turn => [turn.firstCursor, turn.lastCursor])).not.toEqual(expect.arrayContaining(modes.map(row => String(row.sequence))));
  });
});

describe("existing AX writer observation freshness", () => {
  it.each(["QUEUED", "ACKNOWLEDGED"] as const)("rejects the old %s takeover after real completed AUTO and resumes completion with the same epoch after restart", async phase => {
    const f = await fixture(); await f.start(); await f.store.request({ ...f.claim, kind: "takeover", request: request() });
    if (phase === "ACKNOWLEDGED") {
      const command = await f.store.claimDispatch({ ...f.claim, opId: "takeover" });
      await f.store.apply({ ...f.claim, action: { kind: "interrupt_ack", opId: "takeover", bridgeOpId: command.bridgeOpId,
        bridgeBodyHash: command.bridgeBodyHash, nativeHash: hash(f.native), turnId: "original-auto-turn", receiptHash: hash("real-interrupt-ack") } });
    }
    f.lifecycle.headSha = advancedHead; await f.ingest(); await f.quiet();
    const proof = createTaskControlWriterHeadProof(f.state(), f.claim.runOwner, { baseSha: originalHead, finalHeadSha: advancedHead,
      sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("canonical-descendant-attribution") });
    await f.restart().apply({ ...f.claim, action: { kind: "reject_fenced_takeover", opId: "takeover", proof } });
    await f.complete();
    expect(await f.restart().get(f.claim.taskId)).toMatchObject({ mode: "AUTO", epoch: 1, native: f.native,
      completion: { turnId: "original-auto-turn", epoch: 0 }, operations: [{ phase: "REJECTED", dispatch: "interrupt", rejection: { priorPhase: phase } }] });
    expect(f.state().pendingOpId).toBeUndefined(); expect(f.state().controller).toBeUndefined(); expect(f.state().failure).toBeUndefined();
    expect(f.state().operations[0].startReceiptHash).toBeUndefined();
  });

  it.each(["completed", "interrupted"] as const)("rejects a never-sent quiet takeover after real %s AUTO once HEAD freshness refuses its send", async status => {
    const f = await fixture(); await f.start(); await f.ingestTurn("original-auto-turn", 0, true, status); await f.quiet();
    await f.store.request({ ...f.claim, kind: "takeover", request: request() });
    expect(f.state().operations[0]).toMatchObject({ dispatch: "turn_start", phase: "QUEUED" });
    f.lifecycle.headSha = advancedHead;
    await expect(f.store.claimDispatch({ ...f.claim, opId: "takeover" })).rejects.toThrow("merge_request_freshness_required");
    const proof = createTaskControlWriterHeadProof(f.state(), f.claim.runOwner, { baseSha: originalHead, finalHeadSha: advancedHead,
      sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("canonical-descendant-attribution") });
    await f.restart().apply({ ...f.claim, action: { kind: "reject_fenced_takeover", opId: "takeover", proof } });
    expect(await f.restart().get(f.claim.taskId)).toMatchObject({ mode: "AUTO", epoch: 1, native: f.native,
      operations: [{ phase: "REJECTED", dispatch: "turn_start", rejection: { priorPhase: "QUEUED" } }] });
    expect(f.state().pendingOpId).toBeUndefined(); expect(f.state().operations[0].bridgeTurnStartBodyHash).toBeUndefined();
    if (status === "completed") {
      await f.complete(); expect(f.state()).toMatchObject({ completion: { turnId: "original-auto-turn", epoch: 0 } }); expect(f.state().failure).toBeUndefined();
    } else {
      expect(f.state().failure).toMatchObject({ reason: "writer_head_fenced_handoff", turnId: "original-auto-turn", proofHash: proof.hash });
      await expect(f.complete()).rejects.toThrow("final_auto_turn_required");
    }
  });

  it.each(["interrupted", "failed"] as const)("seals an actual %s AUTO as a distinct failure instead of completing it, surviving restart", async status => {
    const f = await fixture(); await f.start(); await f.store.request({ ...f.claim, kind: "takeover", request: request() });
    const command = await f.store.claimDispatch({ ...f.claim, opId: "takeover" });
    await f.store.apply({ ...f.claim, action: { kind: "interrupt_ack", opId: "takeover", bridgeOpId: command.bridgeOpId,
      bridgeBodyHash: command.bridgeBodyHash, nativeHash: hash(f.native), turnId: "original-auto-turn", receiptHash: hash("real-interrupt-ack") } });
    f.lifecycle.headSha = advancedHead; await f.ingestTurn("original-auto-turn", 0, true, status); await f.quiet();
    const proof = createTaskControlWriterHeadProof(f.state(), f.claim.runOwner, { baseSha: originalHead, finalHeadSha: advancedHead,
      sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("canonical-descendant-attribution") });
    await f.store.apply({ ...f.claim, action: { kind: "reject_fenced_takeover", opId: "takeover", proof } });
    expect(await f.restart().get(f.claim.taskId)).toMatchObject({ mode: "AUTO", epoch: 1, native: f.native,
      failure: { reason: "writer_head_fenced_handoff", turnId: "original-auto-turn", epoch: 0, proofHash: proof.hash } });
    expect(f.state().completion).toBeUndefined(); await expect(f.complete()).rejects.toThrow("final_auto_turn_required");
    await expect(f.ingest(false)).rejects.toThrow("completion_log_provenance_frozen");
  });

  it.each(["DISPATCHING", "UNKNOWN", "external-head", "proof-state", "owner", "generation", "CLOSED", "no-quiet", "already-turn-start"])("keeps a %s takeover held without a rejected intent or fake completion", async fault => {
    const f = await fixture(); await f.start(); await f.store.request({ ...f.claim, kind: "takeover", request: request() });
    if (["DISPATCHING", "UNKNOWN"].includes(fault)) {
      await f.store.claimDispatch({ ...f.claim, opId: "takeover" });
      if (fault === "UNKNOWN") await f.store.apply({ ...f.claim, action: { kind: "unknown", opId: "takeover" } });
    }
    await f.ingest(); await f.quiet();
    const proof = createTaskControlWriterHeadProof(f.state(), f.claim.runOwner, { baseSha: originalHead, finalHeadSha: advancedHead,
      sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("canonical-descendant-attribution") });
    f.lifecycle.headSha = fault === "external-head" ? "c".repeat(40) : advancedHead;
    if (fault === "proof-state") await f.ingest(false);
    if (fault === "owner") f.task.runOwner = "replacement";
    if (fault === "generation") f.lifecycle.generation++;
    if (fault === "CLOSED") f.lifecycle.status = "CLOSED";
    if (fault === "no-quiet") await f.ingest(false);
    if (fault === "already-turn-start") {
      // A quiet takeover whose turn_start was already claimed may have reached native.
      f.lifecycle.headSha = originalHead;
      const second = await fixture(); await second.start(); await second.ingest(); await second.quiet();
      await second.store.request({ ...second.claim, kind: "takeover", request: request() });
      await second.store.claimDispatch({ ...second.claim, opId: "takeover" });
      second.lifecycle.headSha = advancedHead;
      await expect(second.store.apply({ ...second.claim, action: { kind: "reject_fenced_takeover", opId: "takeover",
        proof: createTaskControlWriterHeadProof(second.state(), second.claim.runOwner, { baseSha: originalHead, finalHeadSha: advancedHead,
          sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("canonical-descendant-attribution") }) } })).rejects.toThrow();
      expect((await second.restart().get(second.claim.taskId))!.pendingOpId).toBe("takeover"); return;
    }
    const before = f.state();
    await expect(f.restart().apply({ ...f.claim, action: { kind: "reject_fenced_takeover", opId: "takeover", proof } })).rejects.toThrow();
    expect(f.state()).toEqual(before); expect(f.state().failure).toBeUndefined(); expect(f.state().completion).toBeUndefined();
  });
  it("registers the initial turn under the production AX policy anchored by the pinned image Node", async () => {
    const f = await fixture(true, true);
    expect(f.record.plan.isolationPolicy.anchor?.command[0]).toBe("/usr/local/bin/node");
    await f.registerInitial();
    await expect(f.store.claimInitialTurn(f.claim)).resolves.toMatchObject({ bridgeOpId: expect.any(String) });
  });
  it("persists original AUTO output, usage, quiet and completion after its same-generation HEAD advances", async () => {
    const f = await fixture(); await f.start(); f.lifecycle.headSha = advancedHead;
    await f.ingest(); await f.quiet(); await f.complete();
    expect(f.state()).toMatchObject({ mode: "AUTO", epoch: 0, native: f.native, completion: { turnId: "original-auto-turn", epoch: 0, logCursor: "1" } });
    expect(f.logs).toHaveLength(2); expect(f.usage).toHaveLength(1);
    expect(f.task.headSha).toBe(originalHead); expect(f.task.runnerExecutionJson.controlledRuntime.plan.launch).toEqual(f.launch);
  });

  it.each(["DISPATCHING", "UNKNOWN"] as const)("observes an already %s initial native ACK after HEAD moves without another send", async phase => {
    const f = await fixture(); await f.registerInitial(); const command = await f.store.claimInitialTurn(f.claim);
    if (phase === "UNKNOWN") await f.store.markInitialTurnUnknown(f.claim);
    f.lifecycle.headSha = advancedHead; await f.acknowledge(command);
    expect(f.state()).toMatchObject({ native: f.native, initial: { phase: "ACKNOWLEDGED" }, activeTurn: { id: "original-auto-turn", epoch: 0 } });
    await expect(f.store.claimInitialTurn(f.claim)).rejects.toThrow("merge_request_freshness_required");
  });

  it("completes the same native AUTO turn after an already sent return and subsequent HEAD advance", async () => {
    const f = await fixture(); await f.enterHuman();
    await f.store.request({ ...f.claim, kind: "return", request: request("return-original", 1) });
    const command = await f.store.claimDispatch({ ...f.claim, opId: "return-original" });
    f.lifecycle.headSha = advancedHead;
    await f.acknowledgeTurn("return-original", command, "returned-auto-turn");
    await f.ingestTurn("returned-auto-turn", 1); await f.quiet(); await f.complete();
    expect(f.state()).toMatchObject({ mode: "AUTO", epoch: 1, native: f.native, completion: { turnId: "returned-auto-turn", epoch: 1 } });
    expect(f.state().usage!.turns.map(turn => [turn.turnId, turn.mode, turn.totals.totalTokens])).toEqual([
      ["original-auto-turn", "AUTO", 3], ["human-turn", "HUMAN", 3], ["returned-auto-turn", "AUTO", 3],
    ]);
    expect(f.task.headSha).toBe(originalHead);
  });

  it.each(["input", "return"] as const)("refuses new HUMAN %s after HEAD advances without changing its epoch or controller", async kind => {
    const f = await fixture(); await f.enterHuman(); f.lifecycle.headSha = advancedHead;
    const before = f.state();
    await expect(f.store.request({ ...f.claim, kind, request: request(`new-${kind}`, 1) })).rejects.toThrow("merge_request_freshness_required");
    expect(f.state()).toEqual(before); expect(f.state().mode).toBe("HUMAN"); expect(f.state().completion).toBeUndefined();
  });

  it.each(["legacy", "read-task", "no-initial-dispatch", "missing-freeze", "native-birth", "execution", "frozen-scope"])("refuses the HEAD exception for %s", async fault => {
    const f = await fixture(fault !== "legacy");
    if (fault !== "no-initial-dispatch") await f.start(); else await f.registerInitial();
    if (fault === "read-task") f.task.trigger = "SLASH_REVIEW";
    if (fault === "missing-freeze") delete (f.task.runnerExecutionJson.controlledRuntime as Partial<ControlledRuntimeRecord>).frozen;
    if (fault === "native-birth") f.task.runnerExecutionJson.controlledRuntime.frozen!.native.birthTime = hash("replacement-native");
    if (fault === "execution") f.task.runnerExecutionJson.execution.requestHash = hash("another-request");
    if (fault === "frozen-scope") f.task.runnerExecutionJson.controlledRuntime.plan.launch.writeScope!.generation = 9;
    f.lifecycle.headSha = advancedHead;
    const before = f.writes(); await expect(f.ingest(false)).rejects.toThrow();
    expect(f.writes()).toBe(before); expect(f.logs).toHaveLength(0); expect(f.usage).toHaveLength(0);
  });

  it.each(["CLOSED", "generation", "old-owner", "expired-owner", "terminal"])("keeps the existing %s fence on native observation", async fault => {
    const f = await fixture(); await f.start(); f.lifecycle.headSha = advancedHead;
    if (fault === "CLOSED") f.lifecycle.status = "CLOSED";
    if (fault === "generation") f.lifecycle.generation++;
    if (fault === "old-owner") f.task.runOwner = "new-owner";
    if (fault === "expired-owner") f.setLive(false);
    if (fault === "terminal") f.task.status = "CANCELLED";
    const before = f.writes(); await expect(f.ingest(false)).rejects.toThrow(fault === "terminal" ? "running_task_required"
      : fault.endsWith("owner") ? "live_task_claim_required" : "merge_request_freshness_required");
    expect(f.writes()).toBe(before); expect(f.logs).toHaveLength(0);
  });

  it("keeps new input, initial registration, launch and queued native dispatch strict", async () => {
    const f = await fixture(); await f.start(); await f.store.request({ ...f.claim, kind: "takeover", request: request() });
    const before = f.state(); f.lifecycle.headSha = advancedHead;
    await expect(f.store.request({ ...f.claim, kind: "takeover", request: request("second-input", 1) })).rejects.toThrow("merge_request_freshness_required");
    await expect(f.store.claimDispatch({ ...f.claim, opId: "takeover" })).rejects.toThrow("merge_request_freshness_required");
    await expect(f.store.registerInitialTurn(f.initial)).rejects.toThrow("merge_request_freshness_required");
    await expect(f.store.registerLaunch({ ...f.claim, launch: f.launch })).rejects.toThrow("merge_request_freshness_required");
    expect(f.state()).toEqual(before);
  });

  it("records an already sent interrupt ACK but refuses advancing its handoff after HEAD moves", async () => {
    const f = await fixture(); await f.start(); await f.store.request({ ...f.claim, kind: "takeover", request: request() });
    const command = await f.store.claimDispatch({ ...f.claim, opId: "takeover" });
    f.lifecycle.headSha = advancedHead;
    await f.store.apply({ ...f.claim, action: { kind: "interrupt_ack", opId: "takeover", bridgeOpId: command.bridgeOpId,
      bridgeBodyHash: command.bridgeBodyHash, nativeHash: hash(f.native), turnId: "original-auto-turn", receiptHash: hash("real-interrupt-ack") } });
    await f.ingest(); await f.quiet();
    const before = f.state();
    await expect(f.store.apply({ ...f.claim, action: { kind: "advance_handoff", opId: "takeover" } })).rejects.toThrow("merge_request_freshness_required");
    await expect(f.complete()).rejects.toThrow("final_auto_turn_required");
    expect(f.state()).toEqual(before); expect(f.state()).toMatchObject({ mode: "REQUESTING", epoch: 1, pendingOpId: "takeover", operations: [{ phase: "ACKNOWLEDGED", dispatch: "interrupt" }] });
  });

  it.each(["advance_handoff", "bind_native"] as const)("does not smuggle %s through the journal observation entry point", async kind => {
    const f = await fixture(); await f.start(); f.lifecycle.headSha = advancedHead;
    const action: TaskControlAction = kind === "advance_handoff" ? { kind, opId: "takeover" }
      : { kind, native: f.native, initialTurnId: "replacement-turn", receiptHash: hash("fabricated-native-ack") };
    const body: Omit<TaskControlJournalBatch, "batchHash"> = { afterOffset: "0", nextOffset: "100", afterSequence: 0, nextSequence: 1, actions: [action], logs: [] };
    const before = f.state(), writes = f.writes();
    await expect(f.store.ingestBridgeBatch({ ...f.claim, batch: { ...body, batchHash: taskControlJournalBatchHash(body) } })).rejects.toThrow("journal_action_not_observation");
    expect(f.state()).toEqual(before); expect(f.writes()).toBe(writes);
  });

  it("rejects fabricated write scope and does not infer it from a current writable Task trigger", async () => {
    const f = await fixture(false); await f.start(); f.lifecycle.headSha = advancedHead;
    await expect(f.ingest(false)).rejects.toThrow("merge_request_freshness_required");
    expect(() => createTaskControl({ ...f.launch, writeScope: { kind: "ax-mr-writer", trigger: "SLASH_REVIEW", projectId: 1, mergeRequestIid: 42,
      headSha: originalHead, generation: 1, sourceProjectId: 2, sourceBranch: "fork-feature", targetBranch: "main" } }, hash("facts"))).toThrow("invalid_launch_write_scope");
    expect(() => createTaskControl({ ...f.launch, backend: "docker", route: { name: "docker" }, writeScope: { kind: "ax-mr-writer", trigger: "SLASH_FIX",
      projectId: 1, mergeRequestIid: 42, headSha: originalHead, generation: 1, sourceProjectId: 2, sourceBranch: "fork-feature", targetBranch: "main" } }, hash("facts"))).toThrow("invalid_launch_write_scope");
  });
});
