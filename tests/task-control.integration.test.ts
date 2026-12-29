import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { parseAgentTokenUsage } from "../packages/shared/src/agent-transcript.ts";
import { prepareControlledRuntime, assertControlledRuntimeTransition, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { PrismaTaskControlStore, reduceTaskControl, taskControlHash, taskControlJournalBatchHash, type TaskControlAction, type TaskControlJournalBatch, type TaskControlLaunch, type TaskControlNative, type TaskControlQuiescence, type TaskControlRequest, type TaskControlState, type TaskControlUsageSample } from "../apps/server/src/task-control.ts";
import { controlledBridgeBindingHash, dispatchControlledOperation, projectControlledJournal, type ControlledTaskRuntime } from "../apps/server/src/task-control-coordinator.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase } from "./helpers/test-database.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const hash = (text: string) => taskControlHash(text);
const key = randomBytes(32);
type PrismaClient = ConstructorParameters<typeof PrismaTaskControlStore>[0];
const owner = "task-control-coordinator-one";
const request = (connectionId = "first-cli", opId = "first-input"): TaskControlRequest => ({ opId, observedEpoch: 0, userId: 79, accessLevel: 30, connectionId, text: "PRIVATE_DB_INPUT_SENTINEL" });

integration("TaskControl PostgreSQL ownership and completion fences", () => {
  let first: PrismaClient, second: PrismaClient;
  let one: PrismaTaskControlStore, two: PrismaTaskControlStore;
  let iid = 0;
  // What these cases guard is "no turn output and no input plaintext reached
  // AgentLog". A mode change itself writes one stream=system row
  // ({"type":"controlled.mode",...}, task-control.ts) in the same transaction,
  // so a bare row count of 0 was never true; any other system row still fails.
  const expectNoTurnOrInputLogs = async (taskId: string) => {
    expect(await first.agentLog.count({ where: { taskId, stream: { not: "system" } } })).toBe(0);
    for (const row of await first.agentLog.findMany({ where: { taskId, stream: "system" } })) {
      expect(JSON.parse(row.message).type).toBe("controlled.mode");
    }
  };
  beforeAll(async () => {
    const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "task_control");
    await resetPrismaDatabase(url);
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    first = new PrismaClient({ datasources: { db: { url } } });
    second = new PrismaClient({ datasources: { db: { url } } });
    // Verify the checked-in additive migration, including its SQL constraints,
    // rather than accepting a db-push table with a different definition.
    await first.$executeRawUnsafe('DROP TABLE "TaskControl"');
    await first.$executeRawUnsafe('ALTER TABLE "AgentLog" DROP COLUMN "controlTurnId", DROP COLUMN "controlEpoch"');
    await first.$executeRawUnsafe('ALTER TABLE "TokenUsageEvent" DROP COLUMN "controlTurnId", DROP COLUMN "controlEpoch", DROP COLUMN "controlMode"');
    for (const name of ["20261005120000_task_control", "20261005210000_task_control_usage"]) {
      const migration = await readFile(new URL(`../apps/server/prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
      for (const sql of migration.split(";").filter(value => value.trim())) await first.$executeRawUnsafe(sql);
    }
    one = new PrismaTaskControlStore(first, key); two = new PrismaTaskControlStore(second, key);
  }, 45_000);
  afterAll(async () => { await Promise.all([first?.$disconnect(), second?.$disconnect()]); });

  async function fixture(bind = true, usage = false) {
    const store = new PrismaTaskStore(first);
    const nextIid = ++iid;
    const task = await store.createTask({ trigger: "SLASH_FIX", agent: "codex", project: { id: 1, pathWithNamespace: "owned/task-control" },
      mergeRequest: { iid: nextIid, sourceBranch: "feature", targetBranch: "main" }, headSha: "a".repeat(40), triggerActor: { gitlabUserId: 79, username: "original-user" },
      payload: { providerResolved: { actual: "default", credentialId: "individual-credential", nativeMethod: "oauth", model: "gpt-test" } } });
    await first.task.update({ where: { id: task.id }, data: { generation: 1, workspacePath: `/workspace/repo-${nextIid}`, status: "RUNNING", runOwner: owner } });
    await first.$executeRawUnsafe('UPDATE "Task" SET "runClaimUntil" = clock_timestamp() + interval \'10 minutes\' WHERE id = $1', task.id);
    await first.mergeRequestLifecycle.create({ data: { key: `1:${nextIid}`, projectId: 1, mergeRequestIid: nextIid, generation: 1, headSha: task.headSha, status: "OPEN", containerId: `owned-${nextIid}`, workspacePath: `/workspace/repo-${nextIid}` } });
    const claim = { taskId: task.id, runOwner: owner };
    const launch: TaskControlLaunch = { taskId: task.id, userId: 79, credentialId: "individual-credential", provider: "default", model: "gpt-test", modelProvider: "openai",
      cwd: `/workspace/repo-${nextIid}`, home: `/workspace/private-home/${task.id}`, executableHash: hash("binary"), backend: "ax", route: { name: `owned-${nextIid}`, atespace: "owned-test-space" },
      initialExecutionId: `controlled-${task.id}`, initialRequestHash: hash(`request:${task.id}`) };
    const native: TaskControlNative = { processId: `process-${randomUUID()}`, pid: 321, birthTime: taskControlHash(syntheticBirth(321)), threadId: `thread-${randomUUID()}`, model: launch.model,
      modelProvider: launch.modelProvider, cwd: launch.cwd, executableHash: launch.executableHash };
    await first.task.update({ where: { id: task.id }, data: { runnerExecutionJson: { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
      execution: { task: launch.route, executionId: launch.initialExecutionId, requestHash: launch.initialRequestHash, requestPath: "/workspace/private/request.json", directory: "/workspace/private/execution" } } } });
    if (bind) {
      await one.registerLaunch({ ...claim, launch });
      await one.apply({ ...claim, action: { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start"),
        ...(usage ? { usageBaseline: { kind: "fresh_thread_zero" as const, receiptHash: hash(`confirmed-new-thread:${native.threadId}`) } } : {}) } });
    }
    return { claim, launch, native, task, nextIid };
  }
  async function dockerFixture(register = false) {
    const f = await fixture(false);
    await first.$executeRawUnsafe('UPDATE "Task" SET "runnerExecutionJson" = NULL WHERE id = $1', f.task.id);
    const prepared = prepareControlledRuntime({ backend: "docker", route: { containerId: hash(`owned-docker:${f.task.id}`), imageId: `sha256:${hash("image")}`,
      labels: { "ci-agent.controlled": `owned-test-${f.task.id}` }, isolationReceiptHash: hash("synthetic-isolation") },
      binding: { taskId: f.task.id, userId: f.launch.userId, credentialId: f.launch.credentialId, provider: f.launch.provider, model: f.launch.model,
        modelProvider: f.launch.modelProvider, cwd: `/work-${f.nextIid}` }, sourceWorkspacePath: f.launch.cwd,
      executionRoot: "/workspace/controlled-runtime", executionId: f.launch.initialExecutionId, executable: "/native/codex", executableHash: f.launch.executableHash,
      sandbox: "read-only", pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment") },
      isolationPolicy: syntheticIsolationPolicy("docker", hash("synthetic-isolation")) });
    const launch = prepared.plan.launch, native = { ...f.native, cwd: launch.cwd };
    const record: ControlledRuntimeRecord = { version: 1, plan: prepared.plan, phase: "prepared", initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } };
    if (register) await one.registerLaunch({ ...f.claim, launch });
    return { ...f, launch, native, record };
  }
  async function freezeDocker(f: Awaited<ReturnType<typeof dockerFixture>>, roles = true) {
    let snapshot = await one.compareAndSetRuntime({ ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition });
    const save = async (record: ControlledRuntimeRecord) => snapshot = await one.compareAndSetRuntime({ ...f.claim, expectedRevision: snapshot.revision, record, assertTransition: assertControlledRuntimeTransition });
    await save({ ...snapshot.record, phase: "starting", processId: f.native.processId });
    await save({ ...snapshot.record, phase: "running", ownerPid: 1234 });
    for (const stage of ["initialize", "threadStart"] as const) {
      await save({ ...snapshot.record, [stage]: { state: "DISPATCHING" } });
      await save({ ...snapshot.record, [stage]: { state: "ACKNOWLEDGED", receipt: { ...f.record.plan.bootstrap[stage],
        kind: stage === "initialize" ? "initialize" : "thread-start", state: "ACKNOWLEDGED" } } });
    }
    const birth = (pid: number) => ({ platform: "linux" as const, pid, startTicks: `${pid * 100}`, bootId: "a27e2ca4-836c-4ce9-902b-0d4e1903a7d4" });
    await save({ ...snapshot.record, frozen: { daemonBirth: birth(1235), nativeBirth: birth(f.native.pid), native: f.native,
      freshThread: true, threadStartReceiptHash: hash("synthetic-confirmed-new-thread") } });
    if (roles) await save(syntheticIsolationRecord(snapshot.record));
    return snapshot;
  }
  async function initialFixture(backend: "docker" | "ax" = "docker") {
    let f: Awaited<ReturnType<typeof fixture>>, launch: TaskControlLaunch, record: ControlledRuntimeRecord;
    if (backend === "docker") {
      const docker = await dockerFixture(); f = docker; launch = docker.launch; record = (await freezeDocker(docker)).record;
    } else {
      f = await fixture(false);
      const prepared = prepareControlledRuntime({ backend: "ax", route: { name: f.launch.route.name, atespace: f.launch.route.atespace! },
        binding: { taskId: f.task.id, userId: f.launch.userId, credentialId: f.launch.credentialId, provider: f.launch.provider,
          model: f.launch.model, modelProvider: f.launch.modelProvider, cwd: f.launch.cwd },
        executionRoot: "/workspace/initial-runtime", executionId: f.launch.initialExecutionId, executable: "/native/codex", executableHash: f.launch.executableHash,
        sandbox: "read-only", pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment") },
        isolationPolicy: syntheticIsolationPolicy("ax", hash("synthetic-ax-isolation")) });
      launch = prepared.plan.launch;
      const birth = (pid: number) => ({ platform: "linux" as const, pid, startTicks: `${pid * 100}`, bootId: "a27e2ca4-836c-4ce9-902b-0d4e1903a7d4" });
      record = syntheticIsolationRecord({ version: 1, plan: prepared.plan, phase: "running", processId: f.native.processId, ownerPid: 1234,
        initialize: { state: "ACKNOWLEDGED", receipt: { ...prepared.plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
        threadStart: { state: "ACKNOWLEDGED", receipt: { ...prepared.plan.bootstrap.threadStart, kind: "thread-start", state: "ACKNOWLEDGED" } },
        frozen: { daemonBirth: birth(1235), nativeBirth: birth(f.native.pid), native: f.native, freshThread: true,
          threadStartReceiptHash: hash(`synthetic-new-ax-thread:${f.native.threadId}`) } });
      await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: { backend: "ax", revision: 6, phase: "running", processId: record.processId,
        offsets: { stdout: 0, stderr: 0 }, execution: prepared.plan.execution, controlledRuntime: record } as object } });
      await one.registerLaunch({ ...f.claim, launch });
    }
    const native = record.frozen!.native, freshThreadReceiptHash = record.frozen!.threadStartReceiptHash;
    return { ...f, launch, native, record, freshThreadReceiptHash,
      input: { ...f.claim, native, freshThreadReceiptHash, prompt: "DB_PRIVATE_INITIAL_SENTINEL_" + "x".repeat(60_000) } };
  }
  const initialAck = (f: Awaited<ReturnType<typeof initialFixture>>, command: Awaited<ReturnType<PrismaTaskControlStore["claimInitialTurn"]>>) => ({
    ...f.claim, native: f.native, bridgeOpId: command.bridgeOpId, bridgeBodyHash: command.bridgeBodyHash,
    turnId: "actual-first-auto-turn", receiptHash: hash("verified-initial-journal-start") });
  async function ready(f: Awaited<ReturnType<typeof fixture>>): Promise<TaskControlState> {
    const endHash = hash("auto-end");
    const state = await one.apply({ ...f.claim, action: { kind: "turn_end", nativeHash: taskControlHash(f.native), turnId: "initial-auto-turn", epoch: 0, status: "completed", receiptHash: endHash } });
    const receipt: TaskControlQuiescence = { kind: "codex_bridge_tools_quiescent", nativeHash: taskControlHash(f.native), executionId: f.launch.initialExecutionId,
      requestHash: f.launch.initialRequestHash, turnId: "initial-auto-turn", epoch: 0, turnEndReceiptHash: endHash, journalCursor: state.journal?.offset ?? "100", evidenceHash: hash("real-adapter-proof-placeholder") };
    return one.apply({ ...f.claim, action: { kind: "quiescence", receipt } });
  }
  const completion = (state: TaskControlState) => ({ kind: "claim_completion" as const, turnId: state.activeTurn!.id, epoch: state.activeTurn!.epoch,
    endReceiptHash: state.activeTurn!.endReceiptHash!, quiescenceHash: taskControlHash(state.activeTurn!.quiescence), logCursor: "9007199254740999" });
  const message = (text: string) => JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text } }) + "\n";
  const batch = (body: Omit<TaskControlJournalBatch, "batchHash">): TaskControlJournalBatch => ({ ...body, batchHash: taskControlJournalBatchHash(body) });
  const initialBatch = (text = "VISIBLE_AUTO_OUTPUT") => batch({ afterOffset: "0", nextOffset: "100", afterSequence: 0, nextSequence: 1, actions: [],
    logs: [{ turnId: "initial-auto-turn", epoch: 0, stream: "stdout", message: message(text) }] });
  const usageSample = (turnId: string, epoch: number, sequence: number, total: number): TaskControlUsageSample => ({ turnId, epoch, journalSequence: sequence,
    eventId: hash(`journal-usage:${sequence}:${turnId}:${total}`), model: "gpt-test",
    threadTotal: { inputTokens: total - 20, cachedInputTokens: 10, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: total } });
  const usageBatch = (sequence: number, total: number, turnId = "initial-auto-turn", epoch = 0) => batch({ afterOffset: `${(sequence - 1) * 100}`,
    nextOffset: `${sequence * 100}`, afterSequence: sequence - 1, nextSequence: sequence, actions: [], logs: [], usage: [usageSample(turnId, epoch, sequence, total)] });
  async function startCurrent(f: Awaited<ReturnType<typeof fixture>>, opId: string, turnId: string) {
    const command = await one.claimDispatch({ ...f.claim, opId });
    expect(command.kind).toBe("turn_start");
    return one.apply({ ...f.claim, action: { kind: "turn_start_ack", opId, bridgeOpId: command.bridgeOpId, bridgeBodyHash: command.bridgeBodyHash,
      native: f.native, turnId, receiptHash: hash(`start:${turnId}`) } });
  }
  async function quietCurrent(f: Awaited<ReturnType<typeof fixture>>) {
    const state = (await one.get(f.task.id))!, turn = state.activeTurn!, endHash = hash(`end:${turn.id}`);
    await one.apply({ ...f.claim, action: { kind: "turn_end", nativeHash: taskControlHash(f.native), turnId: turn.id, epoch: turn.epoch, status: "completed", receiptHash: endHash } });
    return one.apply({ ...f.claim, action: { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: taskControlHash(f.native),
      executionId: f.launch.initialExecutionId, requestHash: f.launch.initialRequestHash, turnId: turn.id, epoch: turn.epoch, turnEndReceiptHash: endHash, journalCursor: state.journal?.offset ?? "300", evidenceHash: hash(`synthetic-quiet:${turn.id}`) } } });
  }

  async function endedInterruptFixture(kind: "takeover" | "return" = "takeover") {
    const f = await fixture();
    if (kind === "return") {
      await ready(f);
      await one.request({ ...f.claim, kind: "takeover", request: request() });
      await startCurrent(f, "first-input", "human-turn-before-return");
    }
    const opId = kind === "return" ? "explicit-return" : "first-input";
    await one.request({ ...f.claim, kind, request: { ...request("first-cli", opId), observedEpoch: kind === "return" ? 1 : 0,
      ...(kind === "return" ? { text: "Resume the original task in this native thread." } : {}) } });
    const command = await one.claimDispatch({ ...f.claim, opId });
    if (command.kind !== "interrupt") throw Error("test requires an interrupt dispatch claim");
    const state = (await two.get(f.task.id))!, operation = state.operations.find(value => value.opId === opId)!;
    const bindingHash = controlledBridgeBindingHash(state);
    const end = { version: 1 as const, bindingHash, sequence: 1, kind: "turn-ended", threadId: f.native.threadId,
      turnId: command.turnId, status: "completed", toolsQuiescent: false };
    const receipt = { version: 1 as const, bindingHash, sequence: 2, kind: "operation-receipt", opId: command.bridgeOpId,
      bodyHash: command.bridgeBodyHash, state: "ACKNOWLEDGED", threadId: f.native.threadId, turnId: command.turnId,
      nativeDispatch: "not-needed", turnEndReceiptHash: taskControlHash(end) };
    // Exercise the real journal projector as well as SQL persistence; the
    // journal records are synthetic fixtures, never live native/model calls.
    const projection = projectControlledJournal(state, { kind: "observe", records: [end, receipt], nextOffset: "600", hasMore: false },
      { offset: "0", sequence: 0 }, text => text);
    return { ...f, opId, command, state, operation, end, receipt, projection, journalBatch: batch(projection) };
  }

  function noRuntimeCalls(f: Awaited<ReturnType<typeof endedInterruptFixture>>) {
    let calls = 0;
    const unexpected = async (): Promise<never> => { calls++; throw Error("unexpected-runtime-call"); };
    const runtime: ControlledTaskRuntime = { executionId: f.launch.initialExecutionId, requestHash: f.launch.initialRequestHash, processId: f.native.processId,
      client: { status: unexpected, observe: unexpected, interruptTurn: unexpected, startTurn: unexpected } };
    return { runtime, count: () => calls };
  }

  it.each(["takeover", "return"] as const)("atomically persists the natural end and no-dispatch interrupt receipt for %s, but requires separate quiet before handoff", async kind => {
    const f = await endedInterruptFixture(kind), rpc = noRuntimeCalls(f);
    expect(f.projection.actions.map(action => action.kind)).toEqual(["turn_end", "interrupt_already_ended"]);
    const memory = f.projection.actions.reduce(reduceTaskControl, f.state);
    const results = await Promise.all([one.ingestBridgeBatch({ ...f.claim, batch: f.journalBatch }), two.ingestBridgeBatch({ ...f.claim, batch: f.journalBatch })]);
    expect(results[0]).toEqual(results[1]);
    const current = (await two.get(f.task.id))!, expectedMode = kind === "return" ? "RETURNING" : "REQUESTING";
    expect(current.mode).toBe(expectedMode); expect(current.mode).toBe(memory.mode); expect(current.activeTurn).toEqual(memory.activeTurn);
    expect(current.operations).toEqual(memory.operations); expect(current.controller).toEqual(memory.controller);
    expect(current.operations.find(value => value.opId === f.opId)).toMatchObject({ phase: "ACKNOWLEDGED", dispatch: "interrupt", interruptOutcome: "already_ended",
      interruptReceiptHash: taskControlHash(f.receipt) });
    expect(current.activeTurn).toMatchObject({ id: f.command.turnId, status: "completed", endReceiptHash: taskControlHash(f.end) });
    expect(current.activeTurn!.quiescence).toBeUndefined(); expect(current.completion).toBeUndefined(); expect(current.pendingOpId).toBe(f.opId);
    expect(current.journal).toMatchObject({ offset: "600", lastSequence: 2, lastLogCursor: "0" }); expect(current.journal!.batches).toHaveLength(1);
    await expect(two.apply({ ...f.claim, action: { kind: "advance_handoff", opId: f.opId } })).rejects.toThrow("handoff_quiescence_required");
    await expect(two.claimDispatch({ ...f.claim, opId: f.opId })).rejects.toThrow("dispatch_already_claimed");
    expect(await dispatchControlledOperation(two, f.claim, rpc.runtime)).toEqual(current); expect(rpc.count()).toBe(0);
    const quiet: TaskControlQuiescence = { kind: "codex_bridge_tools_quiescent", nativeHash: taskControlHash(f.native), executionId: f.launch.initialExecutionId,
      requestHash: f.launch.initialRequestHash, turnId: current.activeTurn!.id, epoch: current.activeTurn!.epoch,
      turnEndReceiptHash: taskControlHash(f.end), journalCursor: "600", evidenceHash: hash(`synthetic-separate-census:${f.opId}`) };
    await one.apply({ ...f.claim, action: { kind: "quiescence", receipt: quiet } });
    const advanced = await two.apply({ ...f.claim, action: { kind: "advance_handoff", opId: f.opId } });
    expect(advanced.mode).toBe(expectedMode); expect(advanced.pendingOpId).toBe(f.opId);
    expect(advanced.operations.find(value => value.opId === f.opId)).toMatchObject({ dispatch: "turn_start", phase: "QUEUED" });
    expect(advanced.activeTurn!.id).toBe(f.command.turnId); expect(advanced.completion).toBeUndefined();
    await expectNoTurnOrInputLogs(f.task.id); expect(await first.tokenUsageEvent.count({ where: { taskId: f.task.id } })).toBe(0);
    const task = await first.task.findUniqueOrThrow({ where: { id: f.task.id } });
    expect(task.status).toBe("RUNNING"); expect(task.reportStatus).toBeNull(); expect(task.completedAt).toBeNull(); expect(task.runOwner).toBe(owner);
  });

  it.each(["end-hash", "body-hash", "native-hash", "expected-turn", "bridge-operation", "receipt-before-end"])("rolls back both journal actions and cursor for a changed already-ended interrupt (%s)", async change => {
    const f = await endedInterruptFixture(), actions = structuredClone(f.projection.actions);
    const ack = actions[1] as Extract<TaskControlAction, { kind: "interrupt_already_ended" }>;
    if (change === "end-hash") ack.turnEndReceiptHash = hash("different-natural-end");
    else if (change === "body-hash") ack.bridgeBodyHash = hash("different-command-body");
    else if (change === "native-hash") ack.nativeHash = hash("different-native-birth");
    else if (change === "expected-turn") ack.turnId = "other-native-turn";
    else if (change === "bridge-operation") ack.bridgeOpId = hash("other-bridge-operation");
    else actions.reverse();
    const invalid = batch({ ...f.projection, actions });
    // Direct proof of "the rejected batch leaves no new row": whatever the
    // fixture already wrote (its mode change) stays exactly as it was.
    const logsBefore = await first.agentLog.count({ where: { taskId: f.task.id } });
    await expect(two.ingestBridgeBatch({ ...f.claim, batch: invalid })).rejects.toThrow(change === "native-hash" ? "native_binding_changed" : "ended_interrupt_receipt_changed");
    expect(await one.get(f.task.id)).toEqual(f.state);
    expect((await first.task.findUniqueOrThrow({ where: { id: f.task.id } })).status).toBe("RUNNING");
    expect(await first.agentLog.count({ where: { taskId: f.task.id } })).toBe(logsBefore);
    await expectNoTurnOrInputLogs(f.task.id);
  });

  it("observes a lost natural-end/late-interrupt transaction ACK once and never reclaims dispatch or calls the runtime", async () => {
    const f = await endedInterruptFixture(); await one.apply({ ...f.claim, action: { kind: "unknown", opId: f.opId } });
    const rpc = noRuntimeCalls(f);
    expect(await dispatchControlledOperation(two, f.claim, rpc.runtime)).toMatchObject({ mode: "UNKNOWN" }); expect(rpc.count()).toBe(0);
    let transactions = 0;
    const opaque = new Proxy(first, { get(target, property) {
      if (property === "$transaction") return async (...args: Parameters<PrismaClient["$transaction"]>) => {
        transactions++; await (target.$transaction as (...values: unknown[]) => Promise<unknown>)(...args); throw Error("synthetic-ended-interrupt-commit-ack-lost");
      };
      const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
    } });
    await expect(new PrismaTaskControlStore(opaque, key).ingestBridgeBatch({ ...f.claim, batch: f.journalBatch })).rejects.toThrow("synthetic-ended-interrupt-commit-ack-lost");
    expect(transactions).toBe(1);
    const saved = (await two.get(f.task.id))!;
    expect(saved.mode).toBe("REQUESTING"); expect(saved.operations[0]).toMatchObject({ phase: "ACKNOWLEDGED", interruptOutcome: "already_ended" });
    expect(await two.ingestBridgeBatch({ ...f.claim, batch: f.journalBatch })).toEqual(saved);
    expect(await one.apply({ ...f.claim, action: f.projection.actions[1]! })).toEqual(saved);
    await expect(two.claimDispatch({ ...f.claim, opId: f.opId })).rejects.toThrow("dispatch_already_claimed");
    expect(await dispatchControlledOperation(two, f.claim, rpc.runtime)).toEqual(saved); expect(rpc.count()).toBe(0);
    const changed = structuredClone(f.projection.actions[1]) as Extract<TaskControlAction, { kind: "interrupt_already_ended" }>;
    changed.receiptHash = hash("different-receipt-after-ack");
    await expect(one.apply({ ...f.claim, action: changed })).rejects.toThrow("ended_interrupt_receipt_changed");
    await expect(one.apply({ ...f.claim, action: { kind: "interrupt_ack", opId: f.opId, bridgeOpId: f.command.bridgeOpId,
      bridgeBodyHash: f.command.bridgeBodyHash, nativeHash: taskControlHash(f.native), turnId: f.command.turnId, receiptHash: taskControlHash(f.receipt) } })).rejects.toThrow("interrupt_receipt_changed");
    expect((await one.get(f.task.id))!.revision).toBe(saved.revision);
    const task = await first.task.findUniqueOrThrow({ where: { id: f.task.id } });
    expect(task.status).toBe("RUNNING"); expect(task.reportStatus).toBeNull(); expect(task.completedAt).toBeNull();
  });

  it("atomically registers one encrypted initial intent across clients without plaintext logs, native binding or checkpoint mutation", async () => {
    const f = await initialFixture(), before = (await one.get(f.task.id))!;
    const results = await Promise.all([one.registerInitialTurn(f.input), two.registerInitialTurn(f.input)]);
    expect(results[0]).toEqual(results[1]); expect(results[0]!.revision).toBe(before.revision + 1);
    expect(results[0]).toMatchObject({ mode: "AUTO", epoch: 0, initial: { phase: "PLANNED", promptBytes: Buffer.byteLength(f.input.prompt) } });
    expect(results[0]!.native).toBeUndefined(); expect(results[0]!.usage).toBeUndefined(); expect(results[0]!.journal).toBeUndefined();
    const saved = await second.taskControl.findUniqueOrThrow({ where: { taskId: f.task.id } });
    expect(JSON.stringify(saved.stateJson)).not.toContain("DB_PRIVATE_INITIAL_SENTINEL_");
    expect(await first.agentLog.count({ where: { taskId: f.task.id } })).toBe(0); expect(await first.auditEvent.count({ where: { taskId: f.task.id } })).toBe(0);
    await expect(one.registerInitialTurn({ ...f.input, prompt: "different original prompt" })).rejects.toThrow("initial_intent_already_frozen");
    expect((await two.get(f.task.id))!.revision).toBe(results[0]!.revision);
    const task = await first.task.findUniqueOrThrow({ where: { id: f.task.id } });
    expect(task.runnerExecutionJson).toBeNull(); expect(task.status).toBe("RUNNING"); expect(task.reportStatus).toBeNull(); expect(task.completedAt).toBeNull();
  });

  it("allows only one initial dispatch and recovers UNKNOWN with the same original ACK after a coordinator change", async () => {
    const f = await initialFixture(); await one.registerInitialTurn(f.input);
    const results = await Promise.allSettled([one.claimInitialTurn(f.claim), two.claimInitialTurn(f.claim)]);
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1);
    const result = results.find(value => value.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<PrismaTaskControlStore["claimInitialTurn"]>>>;
    expect(result.value.text).toBe(f.input.prompt); await one.markInitialTurnUnknown(f.claim);
    expect(await one.get(f.task.id)).toMatchObject({ mode: "UNKNOWN", initial: { phase: "UNKNOWN" } });
    await first.$executeRawUnsafe('UPDATE "Task" SET "runOwner" = $2, "runClaimUntil" = clock_timestamp() + interval \'10 minutes\' WHERE id = $1', f.task.id, "replacement-coordinator");
    const replacement = { taskId: f.task.id, runOwner: "replacement-coordinator" }, ack = { ...initialAck(f, result.value), ...replacement };
    await expect(one.claimInitialTurn(f.claim)).rejects.toThrow("live_task_claim_required");
    await expect(two.claimInitialTurn(replacement)).rejects.toThrow("initial_dispatch_already_claimed");
    for (const change of [{ bridgeBodyHash: hash("wrong-body") }, { bridgeOpId: hash("wrong-id") }, { native: { ...f.native, threadId: "replacement-thread" } }]) {
      await expect(two.acknowledgeInitialTurn({ ...ack, ...change })).rejects.toThrow("initial_receipt_changed");
    }
    const recovered = await two.acknowledgeInitialTurn(ack);
    expect(recovered).toMatchObject({ mode: "AUTO", epoch: 0, initial: { phase: "ACKNOWLEDGED", turnId: ack.turnId },
      native: f.native, activeTurn: { id: ack.turnId, kind: "AUTO", status: "running" }, usage: { baselineReceiptHash: f.freshThreadReceiptHash, threadTotal: { totalTokens: 0 } } });
    expect(recovered.controller).toBeUndefined(); expect(recovered.completion).toBeUndefined();
    expect(await two.acknowledgeInitialTurn(ack)).toEqual(recovered);
    await expect(two.acknowledgeInitialTurn({ ...ack, turnId: "replacement-turn" })).rejects.toThrow("initial_receipt_changed");
    await expect(two.claimInitialTurn(replacement)).rejects.toThrow("initial_dispatch_already_claimed");
    expect((await first.task.findUniqueOrThrow({ where: { id: f.task.id } })).status).toBe("RUNNING");
  });

  it("fails closed without encryption, a frozen fresh thread or immutable source binding", async () => {
    const f = await initialFixture(), before = (await one.get(f.task.id))!.revision;
    await expect(new PrismaTaskControlStore(first, undefined).registerInitialTurn(f.input)).rejects.toThrow("encryption key");
    await expect(one.registerInitialTurn({ ...f.input, native: { ...f.native, threadId: "resumed" } })).rejects.toThrow("initial_fresh_thread_required");
    await expect(one.registerInitialTurn({ ...f.input, freshThreadReceiptHash: hash("guessed-zero") })).rejects.toThrow("initial_fresh_thread_required");
    expect((await two.get(f.task.id))!.revision).toBe(before); expect((await one.get(f.task.id))!.initial).toBeUndefined();
    const prepared = await dockerFixture(); await one.compareAndSetRuntime({ ...prepared.claim, expectedRevision: undefined, record: prepared.record, assertTransition: assertControlledRuntimeTransition });
    await expect(one.registerInitialTurn({ ...prepared.claim, native: prepared.native, freshThreadReceiptHash: hash("guessed"), prompt: "original goal" })).rejects.toThrow("initial_fresh_thread_required");
    const changed = await initialFixture(); await one.registerInitialTurn(changed.input);
    await first.task.update({ where: { id: changed.task.id }, data: { payloadJson: { providerResolved: { actual: "default", credentialId: "replacement", model: "gpt-test", nativeMethod: "oauth" } } } });
    await expect(two.claimInitialTurn(changed.claim)).rejects.toThrow("task_launch_binding_changed");
    expect((await one.get(changed.task.id))!.initial!.phase).toBe("PLANNED");
  });

  it("cannot install a prepared Docker runtime after an initial intent already exists", async () => {
    const f = await initialFixture(); const registered = await one.registerInitialTurn(f.input);
    // A future adapter or malformed imported row must not turn a saved native
    // initial intent back into authority to create a second runtime.
    const withoutRuntime = structuredClone(registered); delete withoutRuntime.runtime;
    await first.taskControl.update({ where: { taskId: f.task.id }, data: { stateJson: withoutRuntime as object } });
    const record: ControlledRuntimeRecord = { version: 1, plan: f.record.plan, phase: "prepared", initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } };
    await expect(two.compareAndSetRuntime({ ...f.claim, expectedRevision: undefined, record, assertTransition: assertControlledRuntimeTransition })).rejects.toThrow("runtime_install_requires_pristine_control");
    expect((await one.get(f.task.id))!.initial).toEqual(registered.initial); expect(await one.getRuntime(f.task.id)).toBeUndefined();
    await expect(one.claimInitialTurn(f.claim)).rejects.toThrow("initial_fresh_thread_required");
  });

  it("requires the AX controlled checkpoint's exact frozen new thread, including on later claims", async () => {
    const f = await initialFixture("ax"); await one.registerInitialTurn(f.input);
    const before = (await first.task.findUniqueOrThrow({ where: { id: f.task.id } })).runnerExecutionJson as Record<string, unknown>;
    const forged = structuredClone(f.record); forged.frozen!.freshThread = false as true;
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: { ...before, controlledRuntime: forged } as object } });
    await expect(one.claimInitialTurn(f.claim)).rejects.toThrow("initial_fresh_thread_required");
    forged.frozen!.freshThread = true; forged.frozen!.native.threadId = "other-thread";
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: { ...before, controlledRuntime: forged } as object } });
    await expect(two.claimInitialTurn(f.claim)).rejects.toThrow("initial_fresh_thread_required");
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: before as object } });
    const command = await two.claimInitialTurn(f.claim), ack = initialAck(f, command);
    expect(await one.acknowledgeInitialTurn(ack)).toMatchObject({ initial: { phase: "ACKNOWLEDGED" }, native: f.native });
    expect((await first.task.findUniqueOrThrow({ where: { id: f.task.id } })).runnerExecutionJson).toEqual(before);
    const legacy = await fixture(false); await one.registerLaunch({ ...legacy.claim, launch: legacy.launch });
    await expect(one.registerInitialTurn({ ...legacy.claim, native: legacy.native, freshThreadReceiptHash: hash("legacy-resume"), prompt: "original goal" })).rejects.toThrow("initial_fresh_thread_required");
  });

  it("observes a synthetic lost initial dispatch commit acknowledgement without retrying or redispatch authorization", async () => {
    const f = await initialFixture(); await one.registerInitialTurn(f.input); let transactions = 0;
    const opaque = new Proxy(first, { get(target, property) {
      if (property === "$transaction") return async (...args: Parameters<PrismaClient["$transaction"]>) => {
        transactions++; await (target.$transaction as (...values: unknown[]) => Promise<unknown>)(...args); throw Error("synthetic-initial-commit-ack-lost");
      };
      const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
    } });
    await expect(new PrismaTaskControlStore(opaque, key).claimInitialTurn(f.claim)).rejects.toThrow("synthetic-initial-commit-ack-lost");
    expect(transactions).toBe(1); const saved = (await two.get(f.task.id))!;
    expect(saved.initial?.phase).toBe("DISPATCHING"); expect(saved.native).toBeUndefined();
    await expect(two.claimInitialTurn(f.claim)).rejects.toThrow("initial_dispatch_already_claimed");
    await two.markInitialTurnUnknown(f.claim);
    await expect(two.claimInitialTurn(f.claim)).rejects.toThrow("initial_dispatch_already_claimed");
    const ack = { ...f.claim, native: f.native, bridgeOpId: saved.initial!.opId, bridgeBodyHash: saved.initial!.bodyHash,
      turnId: "original-unknown-turn", receiptHash: hash("observed-original-start") };
    expect(await two.acknowledgeInitialTurn(ack)).toMatchObject({ mode: "AUTO", initial: { phase: "ACKNOWLEDGED" } });
  });

  it("commits initial ACK, fast turn completion, logs, usage and cursor atomically without prematurely completing Task", async () => {
    const f = await initialFixture(); await one.registerInitialTurn(f.input);
    const command = await one.claimInitialTurn(f.claim), ack = initialAck(f, command), endHash = hash("initial-fast-turn-end");
    const body = { afterOffset: "0", nextOffset: "300", afterSequence: 0, nextSequence: 3,
      actions: [{ kind: "initial_turn_ack" as const, native: ack.native, bridgeOpId: ack.bridgeOpId, bridgeBodyHash: ack.bridgeBodyHash, turnId: ack.turnId, receiptHash: ack.receiptHash },
        { kind: "turn_end" as const, nativeHash: taskControlHash(f.native), turnId: ack.turnId, epoch: 0, status: "completed" as const, receiptHash: endHash }],
      logs: [{ turnId: ack.turnId, epoch: 0, stream: "stdout" as const, message: message("ACTUAL_AUTO_FINAL_ANSWER") }],
      usage: [usageSample(ack.turnId, 0, 3, 100)] };
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: batch({ ...body, logs: [{ ...body.logs[0]!, message: "not a complete frame" }] }) })).rejects.toThrow("complete_codex_stdout_required");
    expect(await two.get(f.task.id)).toMatchObject({ initial: { phase: "DISPATCHING" } });
    expect((await one.get(f.task.id))!.native).toBeUndefined(); expect(await first.agentLog.count({ where: { taskId: f.task.id } })).toBe(0);
    const state = await two.ingestBridgeBatch({ ...f.claim, batch: batch(body) });
    expect(state).toMatchObject({ initial: { phase: "ACKNOWLEDGED" }, activeTurn: { id: ack.turnId, status: "completed" },
      journal: { offset: "300", lastSequence: 3 }, usage: { threadTotal: { totalTokens: 100 }, baselineReceiptHash: f.freshThreadReceiptHash } });
    expect(state.completion).toBeUndefined();
    expect(await one.ingestBridgeBatch({ ...f.claim, batch: batch(body) })).toEqual(state);
    expect(await first.tokenUsageEvent.count({ where: { taskId: f.task.id, controlTurnId: ack.turnId, controlEpoch: 0, controlMode: "AUTO" } })).toBe(1);
    await expect(one.apply({ ...f.claim, action: { kind: "claim_completion", turnId: ack.turnId, epoch: 0, endReceiptHash: endHash,
      quiescenceHash: hash("no-tools-proof"), logCursor: state.journal!.turnLogs[0]!.lastCursor } })).rejects.toThrow("final_auto_turn_required");
    const task = await first.task.findUniqueOrThrow({ where: { id: f.task.id } });
    expect(task.status).toBe("RUNNING"); expect(task.reportStatus).toBeNull(); expect(task.completedAt).toBeNull(); expect(task.runnerExecutionJson).toBeNull();
  });

  it("rechecks DB-clock lease after waiting for the Task lock before claiming initial dispatch", async () => {
    const f = await initialFixture(); await one.registerInitialTurn(f.input);
    let release!: () => void, acquired!: () => void;
    const locked = new Promise<void>(resolve => { acquired = resolve; }), unlock = new Promise<void>(resolve => { release = resolve; });
    const blocker = first.$transaction(async tx => {
      await tx.$queryRawUnsafe('SELECT id FROM "Task" WHERE id = $1 FOR UPDATE', f.task.id); acquired(); await unlock;
      await tx.$executeRawUnsafe('UPDATE "Task" SET "runClaimUntil" = clock_timestamp() - interval \'1 second\' WHERE id = $1', f.task.id);
    });
    await locked; const pending = two.claimInitialTurn(f.claim);
    try {
      let waiting = false; const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const rows = await first.$queryRawUnsafe<{ waiting: number }[]>('SELECT count(*)::integer AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = \'Lock\' AND query LIKE \'%FROM "Task" WHERE id = $1 FOR UPDATE%\'');
        if (rows[0]!.waiting > 0) { waiting = true; break; } await delay(10);
      }
      expect(waiting).toBe(true);
    } finally { release(); await blocker; }
    await expect(pending).rejects.toThrow("live_task_claim_required");
    expect((await one.get(f.task.id))!.initial!.phase).toBe("PLANNED");
  });

  it("watch creates no control row; immutable registration is idempotent across clients", async () => {
    const f = await fixture(false);
    expect(await one.get(f.task.id)).toBeUndefined(); expect(await second.taskControl.count({ where: { taskId: f.task.id } })).toBe(0);
    const results = await Promise.all([one.registerLaunch({ ...f.claim, launch: f.launch }), two.registerLaunch({ ...f.claim, launch: f.launch })]);
    expect(results[0]).toEqual(results[1]); expect(results[0]!.revision).toBe(0);
    expect(await first.taskControl.count({ where: { taskId: f.task.id } })).toBe(1);
    await expect(two.registerLaunch({ ...f.claim, launch: { ...f.launch, route: { ...f.launch.route, name: "other-route" } } })).rejects.toThrow("initial_execution_binding_changed");
    await expect(two.registerLaunch({ ...f.claim, launch: { ...f.launch, home: "/workspace/other-private-home" } })).rejects.toThrow("launch_already_frozen");
    expect((await first.task.findUniqueOrThrow({ where: { id: f.task.id } })).runOwner).toBe(owner);
  });

  it("atomically creates the initial Docker runtime intent and launch before registration without writing an AX checkpoint", async () => {
    const f = await dockerFixture(); expect(await one.getRuntime(f.task.id)).toBeUndefined();
    const initial = await one.compareAndSetRuntime({ ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition });
    expect(initial.revision).toBe(0); const state = (await two.get(f.task.id))!;
    expect(state).toMatchObject({ revision: 0, runtime: initial, launch: f.launch, mode: "AUTO", epoch: 0 });
    expect(state.native).toBeUndefined(); expect(state.operations).toHaveLength(0);
    expect(await one.registerLaunch({ ...f.claim, launch: f.launch })).toEqual(state);
    initial.record.phase = "unconfirmed"; expect((await two.getRuntime(f.task.id))!.record.phase).toBe("prepared");
    await expect(one.compareAndSetRuntime({ ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition })).rejects.toThrow("runtime_cas_rejected");
    const task = await first.task.findUniqueOrThrow({ where: { id: f.task.id } });
    expect(task.runnerExecutionJson).toBeNull(); expect(task.status).toBe("RUNNING"); expect(task.runOwner).toBe(owner);
    const denied = await dockerFixture();
    await expect(one.compareAndSetRuntime({ ...denied.claim, expectedRevision: undefined, record: denied.record, assertTransition: () => { throw Error("synthetic-validator-rejection"); } })).rejects.toThrow("synthetic-validator-rejection");
    expect(await second.taskControl.count({ where: { taskId: denied.task.id } })).toBe(0);
  });

  it("two database clients can win initial and subsequent runtime CAS only once", async () => {
    const f = await dockerFixture(), input = { ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition };
    const initial = await Promise.allSettled([one.compareAndSetRuntime(input), two.compareAndSetRuntime(input)]);
    expect(initial.filter(value => value.status === "fulfilled")).toHaveLength(1); expect(initial.filter(value => value.status === "rejected")).toHaveLength(1);
    const next = { ...f.record, phase: "starting" as const, processId: f.native.processId }, advance = { ...f.claim, expectedRevision: 0, record: next, assertTransition: assertControlledRuntimeTransition };
    const results = await Promise.allSettled([one.compareAndSetRuntime(advance), two.compareAndSetRuntime(advance)]);
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1); expect(results.filter(value => value.status === "rejected")).toHaveLength(1);
    expect(await one.get(f.task.id)).toMatchObject({ revision: 1, runtime: { revision: 1, record: next } });
    await expect(two.compareAndSetRuntime({ ...advance, runOwner: "another-owner", expectedRevision: 1 })).rejects.toThrow("live_task_claim_required");
  });

  it("early isolation roles are installed once under two-client CAS and cannot be replaced by a permissive callback", async () => {
    const f = await dockerFixture(), snapshot = await freezeDocker(f, false), record = syntheticIsolationRecord(snapshot.record);
    await expect(one.registerInitialTurn({ ...f.claim, native: f.native, freshThreadReceiptHash: snapshot.record.frozen!.threadStartReceiptHash, prompt: "original goal" })).rejects.toThrow("initial_fresh_thread_required");
    const input = { ...f.claim, expectedRevision: snapshot.revision, record, assertTransition: assertControlledRuntimeTransition };
    const raced = await Promise.allSettled([one.compareAndSetRuntime(input), two.compareAndSetRuntime(input)]);
    expect(raced.filter(result => result.status === "fulfilled")).toHaveLength(1); expect(raced.filter(result => result.status === "rejected")).toHaveLength(1);
    const saved = (await two.getRuntime(f.task.id))!, altered = structuredClone(saved.record);
    altered.isolationRoles!.isolation.pidNamespace = "pid:[99999]";
    await expect(one.compareAndSetRuntime({ ...input, expectedRevision: saved.revision, record: altered, assertTransition: () => {} })).rejects.toThrow("runtime_isolation_roles_already_frozen");
    expect(await one.getRuntime(f.task.id)).toEqual(saved); expect((await first.task.findUniqueOrThrow({ where: { id: f.task.id } })).runnerExecutionJson).toBeNull();
    const registered = await one.registerInitialTurn({ ...f.claim, native: f.native, freshThreadReceiptHash: record.frozen!.threadStartReceiptHash, prompt: "original goal" });
    expect(registered.initial!.phase).toBe("PLANNED"); expect((await one.get(f.task.id))!.native).toBeUndefined();
  });

  it("journal activity before the first role freeze blocks later baseline installation", async () => {
    const f = await dockerFixture(), snapshot = await freezeDocker(f, false);
    await one.ingestBridgeBatch({ ...f.claim, batch: batch({ afterOffset: "0", nextOffset: "100", afterSequence: 0, nextSequence: 1, actions: [], logs: [] }) });
    await expect(two.compareAndSetRuntime({ ...f.claim, expectedRevision: snapshot.revision, record: syntheticIsolationRecord(snapshot.record), assertTransition: assertControlledRuntimeTransition })).rejects.toThrow("runtime_install_requires_pristine_control");
    expect((await one.getRuntime(f.task.id))!.record.isolationRoles).toBeUndefined();
  });

  it("an AX bootstrap ACK without its early isolation record cannot register or claim the original prompt", async () => {
    const f = await initialFixture("ax");
    const task = await first.task.findUniqueOrThrow({ where: { id: f.task.id } }), checkpoint = task.runnerExecutionJson as any;
    delete checkpoint.controlledRuntime.isolationRoles; delete checkpoint.controlledRuntime.executionWrapper;
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: checkpoint } });
    await expect(one.registerInitialTurn(f.input)).rejects.toThrow("initial_fresh_thread_required");
    expect((await one.get(f.task.id))!.initial).toBeUndefined();
  });

  it("native journal advance invalidates quiet before handoff and again before queued turn dispatch", async () => {
    const f = await endedInterruptFixture(), initial = await one.ingestBridgeBatch({ ...f.claim, batch: f.journalBatch }), turn = initial.activeTurn!;
    const receipt: TaskControlQuiescence = { kind: "codex_bridge_tools_quiescent", nativeHash: taskControlHash(f.native), executionId: f.launch.initialExecutionId,
      requestHash: f.launch.initialRequestHash, turnId: turn.id, epoch: turn.epoch, turnEndReceiptHash: turn.endReceiptHash!, journalCursor: initial.journal!.offset, evidenceHash: hash("synthetic-census-at-original-cursor") };
    await expect(two.apply({ ...f.claim, action: { kind: "quiescence", receipt: { ...receipt, journalCursor: "0" } } })).rejects.toThrow("quiescence_cursor_changed");
    let state = await one.apply({ ...f.claim, action: { kind: "quiescence", receipt } });
    const next = (actions: TaskControlAction[] = []) => batch({ afterOffset: state.journal!.offset, nextOffset: `${BigInt(state.journal!.offset) + 100n}`,
      afterSequence: state.journal!.lastSequence, nextSequence: state.journal!.lastSequence + 1, actions, logs: [] });
    // A journal batch carries native observations only; a handoff can never ride on one.
    await expect(two.ingestBridgeBatch({ ...f.claim, batch: next([{ kind: "advance_handoff", opId: f.opId }]) })).rejects.toThrow("journal_action_not_observation");
    expect(await one.get(f.task.id)).toEqual(state);
    state = await two.ingestBridgeBatch({ ...f.claim, batch: next() }); expect(state.activeTurn!.quiescence).toBeUndefined();
    await expect(one.apply({ ...f.claim, action: { kind: "quiescence", receipt } })).rejects.toThrow("quiescence_cursor_changed");
    await expect(one.apply({ ...f.claim, action: { kind: "advance_handoff", opId: f.opId } })).rejects.toThrow("handoff_quiescence_required");
    state = await one.apply({ ...f.claim, action: { kind: "quiescence", receipt: { ...receipt, journalCursor: state.journal!.offset, evidenceHash: hash("synthetic-new-census") } } });
    state = await one.apply({ ...f.claim, action: { kind: "advance_handoff", opId: f.opId } });
    state = await two.ingestBridgeBatch({ ...f.claim, batch: next() });
    await expect(one.claimDispatch({ ...f.claim, opId: f.opId })).rejects.toThrow("handoff_quiescence_required");
    expect((await one.get(f.task.id))!.operations[0]!.phase).toBe("QUEUED");
    await one.apply({ ...f.claim, action: { kind: "quiescence", receipt: { ...receipt, journalCursor: state.journal!.offset, evidenceHash: hash("synthetic-third-census") } } });
    expect((await two.claimDispatch({ ...f.claim, opId: f.opId })).kind).toBe("turn_start");
    expect((await first.task.findUniqueOrThrow({ where: { id: f.task.id } })).status).toBe("RUNNING");
  });

  it("final AUTO completion freezes every new journal event including empty output batches", async () => {
    const f = await fixture(); await one.ingestBridgeBatch({ ...f.claim, batch: initialBatch() });
    let state = await ready(f); state = await one.apply({ ...f.claim, action: { ...completion(state), logCursor: state.journal!.lastLogCursor } });
    expect(await two.ingestBridgeBatch({ ...f.claim, batch: initialBatch() })).toEqual(state);
    await expect(two.ingestBridgeBatch({ ...f.claim, batch: batch({ afterOffset: "100", nextOffset: "200", afterSequence: 1, nextSequence: 2, actions: [], logs: [] }) })).rejects.toThrow("completion_journal_provenance_frozen");
    expect(await one.get(f.task.id)).toEqual(state);
  });

  it("installs runtime only into pristine registered launch state and cannot authorize native before freezing it", async () => {
    const f = await dockerFixture(true);
    await one.compareAndSetRuntime({ ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition });
    expect(await one.get(f.task.id)).toMatchObject({ revision: 1, runtime: { revision: 0 } });
    await expect(one.apply({ ...f.claim, action: { kind: "bind_native", native: f.native, initialTurnId: "initial-auto-turn", receiptHash: hash("unconfirmed") } })).rejects.toThrow("runtime_native_binding_changed");
    expect((await two.get(f.task.id))!.native).toBeUndefined();
    const alreadyNative = await dockerFixture(true);
    await one.apply({ ...alreadyNative.claim, action: { kind: "bind_native", native: alreadyNative.native, initialTurnId: "initial-auto-turn", receiptHash: hash("legacy-native") } });
    await expect(one.compareAndSetRuntime({ ...alreadyNative.claim, expectedRevision: undefined, record: alreadyNative.record, assertTransition: assertControlledRuntimeTransition })).rejects.toThrow("runtime_install_requires_pristine_control");
    expect(await one.getRuntime(alreadyNative.task.id)).toBeUndefined();
  });

  it("runtime CAS preserves native, pending control intent, journal and usage written since the runtime snapshot", async () => {
    const f = await dockerFixture(), snapshot = await freezeDocker(f);
    await one.apply({ ...f.claim, action: { kind: "bind_native", native: f.native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start"),
      usageBaseline: { kind: "fresh_thread_zero", receiptHash: snapshot.record.frozen!.threadStartReceiptHash } } });
    const { batchHash: initialHash, ...initialBody } = initialBatch();
    await one.ingestBridgeBatch({ ...f.claim, batch: batch({ ...initialBody, usage: [usageSample("initial-auto-turn", 0, 1, 100)] }) });
    await one.request({ ...f.claim, kind: "takeover", request: request() }); const before = (await two.get(f.task.id))!;
    const current = await two.compareAndSetRuntime({ ...f.claim, expectedRevision: snapshot.revision, record: snapshot.record, assertTransition: assertControlledRuntimeTransition });
    const after = (await one.get(f.task.id))!;
    expect(after.revision).toBe(before.revision + 1); expect(current.revision).toBe(snapshot.revision + 1);
    const { revision: beforeRev, runtime: beforeRuntime, ...beforeFacts } = before, { revision: afterRev, runtime: afterRuntime, ...afterFacts } = after;
    expect(afterFacts).toEqual(beforeFacts); expect(after.runtime?.record.frozen?.native).toEqual(f.native);
    const mismatch = { ...snapshot.record, frozen: { ...snapshot.record.frozen!, native: { ...f.native, pid: 999 } } };
    await expect(one.compareAndSetRuntime({ ...f.claim, expectedRevision: current.revision, record: mismatch, assertTransition: () => {} })).rejects.toThrow("invalid_runtime_isolation_roles");
    expect(await two.get(f.task.id)).toEqual(after);
  });

  it("rejects stale claims, noninitial records, changed plans, oversized data and AX runtime records", async () => {
    const f = await dockerFixture(), input = { ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition };
    await expect(one.compareAndSetRuntime({ ...input, record: { ...f.record, phase: "starting", processId: f.native.processId } })).rejects.toThrow("initial_runtime_intent_required");
    const ax = await fixture(false), axRecord: ControlledRuntimeRecord = { ...f.record, plan: { ...f.record.plan, launch: ax.launch } };
    await expect(one.compareAndSetRuntime({ ...ax.claim, expectedRevision: undefined, record: axRecord, assertTransition: assertControlledRuntimeTransition })).rejects.toThrow("invalid_runtime_record");
    const huge = { ...f.record, plan: { ...f.record.plan, docker: { ...f.record.plan.docker!, labels: { large: "x".repeat(64 * 1024) } } } };
    await expect(one.compareAndSetRuntime({ ...input, record: huge })).rejects.toThrow("invalid_runtime_record");
    await one.compareAndSetRuntime(input);
    const altered = { ...f.record, plan: { ...f.record.plan, pins: { ...f.record.plan.pins, bridgeModuleHash: hash("other-bridge") } } };
    await expect(one.compareAndSetRuntime({ ...input, expectedRevision: 0, record: altered })).rejects.toThrow("runtime_plan_already_frozen");
    await first.$executeRawUnsafe('UPDATE "Task" SET "runClaimUntil" = clock_timestamp() - interval \'1 second\' WHERE id = $1', f.task.id);
    await expect(two.compareAndSetRuntime({ ...input, expectedRevision: 0 })).rejects.toThrow("live_task_claim_required");
    expect((await one.getRuntime(f.task.id))!.revision).toBe(0);
  });

  it("checks every Task source/lifecycle fence before creating the first runtime intent", async () => {
    for (const change of ["head", "generation", "CLOSED", "credential", "workspace", "actor", "terminal", "owner"] as const) {
      const f = await dockerFixture();
      if (["head", "generation", "CLOSED"].includes(change)) {
        await first.mergeRequestLifecycle.update({ where: { key: `1:${f.nextIid}` }, data: change === "head" ? { headSha: "b".repeat(40) }
          : change === "generation" ? { generation: 2 } : { status: "CLOSED" } });
      } else {
        await first.task.update({ where: { id: f.task.id }, data: change === "workspace" ? { workspacePath: "/workspace/moved" }
          : change === "actor" ? { triggerActorJson: { gitlabUserId: 80, username: "other-user" } }
          : change === "terminal" ? { status: "CANCELLED" } : change === "owner" ? { runOwner: "other-owner" }
          : { payloadJson: { providerResolved: { actual: "default", credentialId: "another-credential", nativeMethod: "oauth", model: "gpt-test" } } } });
      }
      const code = ["head", "generation", "CLOSED"].includes(change) ? "merge_request_freshness_required" : change === "terminal" ? "running_task_required"
        : change === "owner" ? "live_task_claim_required" : "task_launch_binding_changed";
      await expect(one.compareAndSetRuntime({ ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition })).rejects.toThrow(code);
      expect(await second.taskControl.count({ where: { taskId: f.task.id } })).toBe(0);
    }
  });

  it("rechecks the database lease after waiting for the Task lock before runtime creation", async () => {
    const f = await dockerFixture(); let release!: () => void, acquired!: () => void;
    const acquiredLock = new Promise<void>(resolve => { acquired = resolve; }), unlock = new Promise<void>(resolve => { release = resolve; });
    const blocker = first.$transaction(async tx => {
      await tx.$queryRawUnsafe('SELECT id FROM "Task" WHERE id = $1 FOR UPDATE', f.task.id); acquired(); await unlock;
      await tx.$executeRawUnsafe('UPDATE "Task" SET "runClaimUntil" = clock_timestamp() - interval \'1 second\' WHERE id = $1', f.task.id);
    });
    await acquiredLock;
    const pending = two.compareAndSetRuntime({ ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition });
    try {
      let waiting = false; const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const rows = await first.$queryRawUnsafe<{ waiting: number }[]>('SELECT count(*)::integer AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = \'Lock\' AND query LIKE \'%FROM "Task" WHERE id = $1 FOR UPDATE%\'');
        if (rows[0]!.waiting > 0) { waiting = true; break; } await delay(10);
      }
      expect(waiting).toBe(true);
    } finally { release(); await blocker; }
    await expect(pending).rejects.toThrow("live_task_claim_required");
    expect(await second.taskControl.count({ where: { taskId: f.task.id } })).toBe(0);
  });

  it("propagates a synthetic lost commit acknowledgement without retrying or recreating a runtime intent", async () => {
    const f = await dockerFixture(); let transactions = 0;
    const opaque = new Proxy(first, { get(target, property) {
      if (property === "$transaction") return async (...args: Parameters<PrismaClient["$transaction"]>) => {
        transactions++; await (target.$transaction as (...values: unknown[]) => Promise<unknown>)(...args); throw Error("synthetic-runtime-commit-ack-lost");
      };
      const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
    } });
    const store = new PrismaTaskControlStore(opaque, key), input = { ...f.claim, expectedRevision: undefined, record: f.record, assertTransition: assertControlledRuntimeTransition };
    await expect(store.compareAndSetRuntime(input)).rejects.toThrow("synthetic-runtime-commit-ack-lost");
    expect(transactions).toBe(1); expect((await two.getRuntime(f.task.id))!.revision).toBe(0);
    await expect(two.compareAndSetRuntime(input)).rejects.toThrow("runtime_cas_rejected");
    expect(await first.taskControl.count({ where: { taskId: f.task.id } })).toBe(1);
  });

  it("two live database clients can grant only one controller and persist no input plaintext", async () => {
    const f = await fixture();
    const results = await Promise.allSettled([one.request({ ...f.claim, kind: "takeover", request: request("first-cli") }), two.request({ ...f.claim, kind: "takeover", request: request("second-cli", "second-input") })]);
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(value => value.status === "rejected")).toHaveLength(1);
    const current = (await one.get(f.task.id))!;
    expect(current.mode).toBe("REQUESTING"); expect(current.epoch).toBe(1); expect(current.operations).toHaveLength(1);
    const row = await first.taskControl.findUniqueOrThrow({ where: { taskId: f.task.id } });
    expect(JSON.stringify(row.stateJson)).not.toContain("PRIVATE_DB_INPUT_SENTINEL");
    await expectNoTurnOrInputLogs(f.task.id);
    expect(await first.auditEvent.count({ where: { taskId: f.task.id } })).toBe(0);
  });

  it("concurrent same-body retries return one saved intent, while changed text is rejected", async () => {
    const f = await fixture();
    const results = await Promise.all([one.request({ ...f.claim, kind: "takeover", request: request() }), two.request({ ...f.claim, kind: "takeover", request: request() })]);
    expect(results[0]).toEqual(results[1]); expect(results[0]!.operations).toHaveLength(1);
    await expect(two.request({ ...f.claim, kind: "takeover", request: { ...request(), text: "different input" } })).rejects.toThrow("operation_payload_changed");
  });

  it("serializes withdrawal against the coordinator's first HUMAN dispatch claim", async () => {
    const f = await fixture(); await one.ingestBridgeBatch({ ...f.claim, batch: initialBatch() }); await ready(f);
    await one.request({ ...f.claim, kind: "takeover", request: request() });
    const [withdrawal, dispatch] = await Promise.allSettled([
      one.request({ ...f.claim, kind: "withdraw_takeover", request: { ...request(), observedEpoch: 1, text: "" } }),
      two.claimDispatch({ ...f.claim, opId: "first-input" }),
    ]);
    expect([withdrawal, dispatch].filter(result => result.status === "fulfilled")).toHaveLength(1);
    const actual = await two.get(f.task.id);
    if (withdrawal.status === "fulfilled") {
      expect(actual).toMatchObject({ mode: "AUTO", operations: [{ phase: "REJECTED", rejection: { reason: "withdrawn_by_requester" } }] });
      expect(actual?.pendingOpId).toBeUndefined();
    } else {
      expect(dispatch).toMatchObject({ value: { kind: "turn_start", turnKind: "HUMAN" } });
      expect(actual?.operations[0]?.phase).toBe("DISPATCHING");
      expect(actual?.operations[0]?.rejection).toBeUndefined();
    }
  });

  it("concurrent dispatch yields exactly one authorization and UNKNOWN survives coordinator reclaim", async () => {
    const f = await fixture(); await one.request({ ...f.claim, kind: "takeover", request: request() });
    const results = await Promise.allSettled([one.claimDispatch({ ...f.claim, opId: "first-input" }), two.claimDispatch({ ...f.claim, opId: "first-input" })]);
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1);
    await one.apply({ ...f.claim, action: { kind: "unknown", opId: "first-input" } });
    await first.$executeRawUnsafe('UPDATE "Task" SET "runOwner" = $2, "runClaimUntil" = clock_timestamp() + interval \'10 minutes\' WHERE id = $1', f.task.id, "task-control-coordinator-two");
    const replacement = { taskId: f.task.id, runOwner: "task-control-coordinator-two" };
    await expect(one.claimDispatch({ ...f.claim, opId: "first-input" })).rejects.toThrow("live_task_claim_required");
    await expect(two.claimDispatch({ ...replacement, opId: "first-input" })).rejects.toThrow("outcome_unknown");
    expect((await two.get(f.task.id))!.mode).toBe("UNKNOWN");
    const recovered = await two.apply({ ...replacement, action: { kind: "interrupt_ack", opId: "first-input", bridgeOpId: (await two.get(f.task.id))!.operations[0]!.bridgeInterruptOpId, bridgeBodyHash: (await two.get(f.task.id))!.operations[0]!.bridgeInterruptBodyHash!,
      nativeHash: taskControlHash(f.native), turnId: "initial-auto-turn", receiptHash: hash("confirmed-original-interrupt") } });
    expect(recovered.mode).toBe("REQUESTING"); expect(recovered.operations).toHaveLength(1);
    await expect(two.claimDispatch({ ...replacement, opId: "first-input" })).rejects.toThrow("dispatch_already_claimed");
  });

  it("two PostgreSQL clients claim exactly one native start with the prior quiet cursor/end/turn/epoch frozen in its body",async()=>{
    const f=await fixture(); await one.ingestBridgeBatch({...f.claim,batch:initialBatch()}); const stopped=await ready(f);
    await one.request({...f.claim,kind:"takeover",request:request()});
    const results=await Promise.allSettled([one.claimDispatch({...f.claim,opId:"first-input"}),two.claimDispatch({...f.claim,opId:"first-input"})]);
    const winners=results.filter((value):value is PromiseFulfilledResult<Awaited<ReturnType<PrismaTaskControlStore["claimDispatch"]>>>=>value.status==="fulfilled");
    expect(winners).toHaveLength(1); const command=winners[0]!.value;
    if(command.kind!=="turn_start") throw Error("expected native start");
    const expected={journalCursor:"100",turnEndReceiptHash:stopped.activeTurn!.endReceiptHash!,turnId:"initial-auto-turn",epoch:0,threadId:f.native.threadId,nativeBirthHash:f.native.birthTime};
    expect(command.quietFence).toEqual(expected); expect(command.epoch).toBe(1);
    const persisted=(await two.get(f.task.id))!;
    expect(persisted.operations[0]!.bridgeTurnStartQuietFence).toEqual(expected);
    expect(command.bridgeBodyHash).toBe(taskControlHash({version:1,bindingHash:controlledBridgeBindingHash(persisted),kind:"turn-start",opId:command.bridgeOpId,input:command.text,quietFence:expected}));
    await one.apply({...f.claim,action:{kind:"unknown",opId:"first-input"}});
    await expect(two.claimDispatch({...f.claim,opId:"first-input"})).rejects.toThrow("outcome_unknown");
    expect((await first.task.findUniqueOrThrow({where:{id:f.task.id}})).status).toBe("RUNNING");
  });

  it("atomically observes a lost no-send quiet-fence rejection without replaying the native start or clearing the original writer",async()=>{
    const f=await fixture(); await one.ingestBridgeBatch({...f.claim,batch:initialBatch()}); await ready(f);
    await one.request({...f.claim,kind:"takeover",request:request()}); const command=await one.claimDispatch({...f.claim,opId:"first-input"});
    if(command.kind!=="turn_start") throw Error("expected native start");
    const before=(await two.get(f.task.id))!, record={version:1 as const,bindingHash:controlledBridgeBindingHash(before),sequence:2,kind:"operation-receipt",opId:command.bridgeOpId,
      bodyHash:command.bridgeBodyHash,state:"UNKNOWN",nativeDispatch:"not-sent",code:"quiet_fence_changed",threadId:f.native.threadId};
    const projection=projectControlledJournal(before,{kind:"observe",records:[record],nextOffset:"200",hasMore:false},{offset:"100",sequence:1},text=>text), observed=batch(projection);
    await one.ingestBridgeBatch({...f.claim,batch:observed}); // Simulate the commit ACK being lost to the observing coordinator.
    const unknown=await two.ingestBridgeBatch({...f.claim,batch:observed});
    expect(unknown).toMatchObject({mode:"UNKNOWN",pendingOpId:"first-input",native:f.native,journal:{offset:"200"}});
    expect(unknown.activeTurn!.quiescence).toBeUndefined(); expect(unknown.operations[0]!.phase).toBe("UNKNOWN");
    expect(unknown.operations[0]!.bridgeTurnStartQuietFence).toEqual(command.quietFence); expect(unknown.completion).toBeUndefined();
    const unexpected=async()=>{throw Error("UNKNOWN must remain observe-only");}, runtime:ControlledTaskRuntime={executionId:f.launch.initialExecutionId,requestHash:f.launch.initialRequestHash,
      processId:f.native.processId,client:{status:unexpected,observe:unexpected,interruptTurn:unexpected,startTurn:unexpected}};
    expect(await dispatchControlledOperation(two,f.claim,runtime)).toEqual(unknown);
    await expect(two.claimDispatch({...f.claim,opId:"first-input"})).rejects.toThrow("outcome_unknown");
    expect((await first.task.findUniqueOrThrow({where:{id:f.task.id}})).status).toBe("RUNNING");
  });

  it("completion and takeover have one transaction winner; completion never changes Task/report status", async () => {
    const f = await fixture(); const state = await ready(f);
    const results = await Promise.allSettled([one.apply({ ...f.claim, action: completion(state) }), two.request({ ...f.claim, kind: "takeover", request: request() })]);
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1);
    const current = (await one.get(f.task.id))!;
    expect(Boolean(current.completion)).toBe(current.mode === "AUTO");
    const task = await first.task.findUniqueOrThrow({ where: { id: f.task.id } });
    expect(task.status).toBe("RUNNING"); expect(task.reportStatus).toBeNull(); expect(task.completedAt).toBeNull(); expect(task.runOwner).toBe(owner);
  });

  it.each(["CLOSED", "head", "generation"])("rejects a changed MR lifecycle (%s) before dispatch", async change => {
    const f = await fixture();
    await first.mergeRequestLifecycle.update({ where: { key: `1:${f.nextIid}` }, data: change === "CLOSED" ? { status: "CLOSED" } : change === "head" ? { headSha: "b".repeat(40) } : { generation: 2 } });
    await expect(one.request({ ...f.claim, kind: "takeover", request: request() })).rejects.toThrow("merge_request_freshness_required");
    expect((await one.get(f.task.id))!.operations).toHaveLength(0);
  });

  it.each(["actor", "credential", "provider", "model", "workspace"])("rejects immutable task binding changes (%s)", async change => {
    const f = await fixture();
    const provider = { actual: "default", credentialId: "individual-credential", nativeMethod: "oauth", model: "gpt-test" };
    await first.task.update({ where: { id: f.task.id }, data: change === "actor" ? { triggerActorJson: { gitlabUserId: 80, username: "other-user" } }
      : change === "workspace" ? { workspacePath: "/workspace/other" } : { payloadJson: { providerResolved: { ...provider, ...(change === "credential" ? { credentialId: "other" } : change === "provider" ? { actual: "custom" } : { model: "other" }) } } } });
    await expect(one.request({ ...f.claim, kind: "takeover", request: request() })).rejects.toThrow("task_launch_binding_changed");
    expect((await one.get(f.task.id))!.operations).toHaveLength(0);
  });

  it("uses database lease time after waiting on the Task lock", async () => {
    const f = await fixture();
    let release!: () => void, acquired!: () => void;
    const blocked = new Promise<void>(resolve => { acquired = resolve; });
    const unlock = new Promise<void>(resolve => { release = resolve; });
    const blocker = first.$transaction(async tx => {
      await tx.$queryRawUnsafe('SELECT id FROM "Task" WHERE id = $1 FOR UPDATE', f.task.id); acquired();
      await unlock;
      await tx.$executeRawUnsafe('UPDATE "Task" SET "runClaimUntil" = clock_timestamp() - interval \'1 second\' WHERE id = $1', f.task.id);
    });
    await blocked;
    const pending = two.request({ ...f.claim, kind: "takeover", request: request() });
    try {
      let waiting = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const rows = await first.$queryRawUnsafe<{ waiting: number }[]>('SELECT count(*)::integer AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = \'Lock\' AND query LIKE \'%FROM "Task" WHERE id = $1 FOR UPDATE%\'');
        if (rows[0]!.waiting > 0) { waiting = true; break; }
        await delay(10);
      }
      expect(waiting).toBe(true);
    } finally { release(); await blocker; }
    await expect(pending).rejects.toThrow("live_task_claim_required");
    expect((await one.get(f.task.id))!.operations).toHaveLength(0);
  });

  it("allows mutable checkpoint progress but rejects moving to another initial execution", async () => {
    const f = await fixture();
    const before = (await first.task.findUniqueOrThrow({ where: { id: f.task.id } })).runnerExecutionJson as Record<string, unknown>;
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: { ...before, phase: "running", revision: 1, processId: f.native.processId, offsets: { stdout: 500, stderr: 9 } } } });
    await one.request({ ...f.claim, kind: "takeover", request: request() });
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: { ...before, execution: { ...(before.execution as object), executionId: "different-initial-execution" } } } });
    await expect(one.claimDispatch({ ...f.claim, opId: "first-input" })).rejects.toThrow("initial_execution_binding_changed");
    expect((await one.get(f.task.id))!.operations[0]!.phase).toBe("QUEUED");
  });

  it.each(["CANCELLED", "COMPLETED", "SUPERSEDED"])("never reopens a terminal business Task (%s)", async status => {
    const f = await fixture(); await first.task.update({ where: { id: f.task.id }, data: { status: status as "CANCELLED" | "COMPLETED" | "SUPERSEDED" } });
    await expect(one.request({ ...f.claim, kind: "takeover", request: request() })).rejects.toThrow("running_task_required");
    expect((await one.get(f.task.id))!.mode).toBe("AUTO"); expect((await one.get(f.task.id))!.operations).toHaveLength(0);
  });

  it("retains UNKNOWN control rows through ordinary Task deletion and enforces additive SQL constraints", async () => {
    const f = await fixture(); await one.request({ ...f.claim, kind: "takeover", request: request() });
    await one.claimDispatch({ ...f.claim, opId: "first-input" }); await one.apply({ ...f.claim, action: { kind: "unknown", opId: "first-input" } });
    await expect(first.task.delete({ where: { id: f.task.id } })).rejects.toThrow();
    expect((await one.get(f.task.id))!.mode).toBe("UNKNOWN");
    await expect(first.$executeRawUnsafe('UPDATE "TaskControl" SET mode = $2 WHERE "taskId" = $1', f.task.id, "EXPIRED_UNLOCKED")).rejects.toThrow();
    await expect(first.$executeRawUnsafe('UPDATE "TaskControl" SET epoch = -1 WHERE "taskId" = $1', f.task.id)).rejects.toThrow();
    await first.$executeRawUnsafe('UPDATE "TaskControl" SET epoch = 999 WHERE "taskId" = $1', f.task.id);
    await expect(two.get(f.task.id)).rejects.toThrow("saved_columns_changed");
  });

  it("atomically stores cursor and tagged stdout; concurrent same-batch replay appends exactly once", async () => {
    const f = await fixture(), input = { ...f.claim, batch: initialBatch() };
    const results = await Promise.all([one.ingestBridgeBatch(input), two.ingestBridgeBatch(input)]);
    expect(results[0]).toEqual(results[1]);
    const rows = await first.agentLog.findMany({ where: { taskId: f.task.id } });
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ controlTurnId: "initial-auto-turn", controlEpoch: 0, stream: "stdout" });
    expect(results[0]!.journal).toMatchObject({ offset: "100", lastSequence: 1, lastLogCursor: rows[0]!.sequence.toString() });
    await one.ingestBridgeBatch({ ...f.claim, batch: batch({ afterOffset: "100", nextOffset: "200", afterSequence: 1, nextSequence: 2, actions: [], logs: [] }) });
    await two.ingestBridgeBatch(input);
    expect(await first.agentLog.count({ where: { taskId: f.task.id } })).toBe(1);
    expect((await one.get(f.task.id))!.journal!.offset).toBe("200");
  });

  it("rolls back earlier frame writes and control receipts when a later frame is incomplete", async () => {
    const f = await fixture(), before = (await one.get(f.task.id))!;
    const invalid = batch({ afterOffset: "0", nextOffset: "200", afterSequence: 0, nextSequence: 2,
      actions: [{ kind: "turn_end", nativeHash: taskControlHash(f.native), turnId: "initial-auto-turn", epoch: 0, status: "completed", receiptHash: hash("complete") }],
      logs: [{ turnId: "initial-auto-turn", epoch: 0, stream: "stdout", message: message("first complete frame") }, { turnId: "initial-auto-turn", epoch: 0, stream: "stdout", message: '{"type":"item.completed",' }] });
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: invalid })).rejects.toThrow("complete_codex_stdout_required");
    expect(await one.get(f.task.id)).toEqual(before); expect(await first.agentLog.count({ where: { taskId: f.task.id } })).toBe(0);
  });

  it("atomically accounts one native counter delta across two clients and keeps repeated counters at zero cost", async () => {
    const f = await fixture(true, true), input = { ...f.claim, batch: usageBatch(1, 100) };
    const results = await Promise.all([one.ingestBridgeBatch(input), two.ingestBridgeBatch(input)]);
    expect(results[0]).toEqual(results[1]); expect(results[0]!.usage!.threadTotal.totalTokens).toBe(100);
    let events = await first.tokenUsageEvent.findMany({ where: { taskId: f.task.id } });
    expect(events).toHaveLength(1); expect(events[0]).toMatchObject({ totalTokens: 100n, inputTokens: 80n, outputTokens: 20n, cachedInputTokens: 10n,
      controlTurnId: "initial-auto-turn", controlEpoch: 0, controlMode: "AUTO", source: f.native.threadId, model: f.launch.model });
    const rows = await first.agentLog.findMany({ where: { taskId: f.task.id } });
    expect(rows).toHaveLength(1); expect(rows[0]!.stream).toBe("system"); expect(events[0]!.logId).toBe(rows[0]!.id);
    expect(JSON.parse(rows[0]!.message)).toMatchObject({ type: "controlled.token_usage", totalTokens: 100, reasoningOutputTokens: 5 });
    const repeated = await one.ingestBridgeBatch({ ...f.claim, batch: usageBatch(2, 100) });
    expect(repeated.usage!.lastSequence).toBe(2); expect(repeated.usage!.turns[0]!.events).toBe(1);
    events = await first.tokenUsageEvent.findMany({ where: { taskId: f.task.id } }); expect(events).toHaveLength(1);
    expect(await first.agentLog.count({ where: { taskId: f.task.id } })).toBe(1);
    expect(await one.getControlledUsageTotals(f.task.id)).toMatchObject({ AUTO: { totalTokens: 100 }, HUMAN: { totalTokens: 0 } });
    expect(await one.getControlledUsageTotals((await fixture()).task.id)).toBeUndefined();
  });

  it("rolls back logs, control receipts, earlier usage events and cursor when a later usage outcome is uncertain", async () => {
    const f = await fixture(true, true), before = (await one.get(f.task.id))!;
    const input = batch({ afterOffset: "0", nextOffset: "200", afterSequence: 0, nextSequence: 2,
      actions: [{ kind: "turn_end", nativeHash: taskControlHash(f.native), turnId: "initial-auto-turn", epoch: 0, status: "completed", receiptHash: hash("usage-rollback-end") }],
      logs: [{ turnId: "initial-auto-turn", epoch: 0, stream: "stdout", message: message("ROLLBACK_OUTPUT") }],
      usage: [usageSample("initial-auto-turn", 0, 1, 100), usageSample("initial-auto-turn", 0, 2, 90)] });
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: input })).rejects.toThrow("usage_outcome_unconfirmed");
    expect(await two.get(f.task.id)).toEqual(before);
    expect(await first.agentLog.count({ where: { taskId: f.task.id } })).toBe(0);
    expect(await first.tokenUsageEvent.count({ where: { taskId: f.task.id } })).toBe(0);
  });

  it("refuses unknown baselines, fabricated context totals, changed models and foreign turn or sequence usage", async () => {
    const unconfirmed = await fixture();
    await expect(one.ingestBridgeBatch({ ...unconfirmed.claim, batch: usageBatch(1, 100) })).rejects.toThrow("usage_baseline_required");
    const f = await fixture(true, true), sample = usageSample("initial-auto-turn", 0, 1, 100);
    for (const [change, code] of [
      [{ model: "another-model" }, "usage_model_changed"], [{ turnId: "foreign-turn" }, "log_turn_binding_changed"],
      [{ epoch: 1 }, "log_turn_binding_changed"], [{ journalSequence: 2 }, "usage_sequence_changed"],
      [{ threadTotal: { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 200_000 } }, "usage_outcome_unconfirmed"],
      [{ threadTotal: { ...sample.threadTotal, totalTokens: 200_100 } }, "usage_outcome_unconfirmed"],
    ] as const) {
      const input = batch({ afterOffset: "0", nextOffset: "100", afterSequence: 0, nextSequence: 1, actions: [], logs: [], usage: [{ ...sample, ...change }] });
      await expect(one.ingestBridgeBatch({ ...f.claim, batch: input })).rejects.toThrow(code);
    }
    expect((await one.get(f.task.id))!.usage!.threadTotal.totalTokens).toBe(0);
    expect(await first.tokenUsageEvent.count({ where: { taskId: f.task.id } })).toBe(0);
  });

  it("keeps historical AUTO and HUMAN use out of the frozen final AUTO report and validates delta rows before filtering", async () => {
    const f = await fixture(true, true);
    await one.ingestBridgeBatch({ ...f.claim, batch: usageBatch(1, 100) });
    await ready(f); await one.request({ ...f.claim, kind: "takeover", request: request() }); await startCurrent(f, "first-input", "human-turn");
    await one.ingestBridgeBatch({ ...f.claim, batch: usageBatch(2, 140, "human-turn", 1) }); await quietCurrent(f);
    await one.request({ ...f.claim, kind: "return", request: { ...request("first-cli", "return-control"), observedEpoch: 1, text: "Continue original goal" } });
    await startCurrent(f, "return-control", "final-auto-turn");
    const deltas = ["assistant", "command"].map((kind, index) => ({ turnId: "final-auto-turn", epoch: 1, stream: "stdout" as const,
      message: JSON.stringify({ type: "controlled.output.delta", kind, item_id: `item-${index}`, text: `PARTIAL_${kind}` }) + "\n" }));
    await one.ingestBridgeBatch({ ...f.claim, batch: batch({ afterOffset: "200", nextOffset: "300", afterSequence: 2, nextSequence: 3, actions: [],
      logs: [...deltas, { turnId: "final-auto-turn", epoch: 1, stream: "stdout", message: message("FINAL_AUTO_ANSWER") }],
      usage: [usageSample("final-auto-turn", 1, 3, 170)] }) });
    let state = await quietCurrent(f), finalCursor = state.journal!.turnLogs.find(turn => turn.turnId === "final-auto-turn")!.lastCursor;
    expect(BigInt(state.journal!.lastLogCursor)).toBeGreaterThan(BigInt(finalCursor));
    state = await one.apply({ ...f.claim, action: { ...completion(state), logCursor: finalCursor } });
    const selection = { taskId: f.task.id, turnId: "final-auto-turn", epoch: 1, logCursor: finalCursor }, logs = await two.getControlledReportLogs(selection);
    expect(logs).toHaveLength(2); expect(JSON.parse(logs[0]!.message).item.text).toBe("FINAL_AUTO_ANSWER");
    expect(JSON.parse(logs[1]!.message)).toMatchObject({ type: "turn.completed", model: "gpt-test", usage: { input_tokens: 30, total_tokens: 30 } });
    expect(parseAgentTokenUsage(logs).total.totalTokens).toBe(30);
    expect(await one.getControlledUsageTotals(f.task.id)).toMatchObject({ AUTO: { totalTokens: 130 }, HUMAN: { totalTokens: 40 }, finalAuto: { totals: { totalTokens: 30 } } });
    const events = await first.tokenUsageEvent.findMany({ where: { taskId: f.task.id }, orderBy: { createdAt: "asc" } });
    expect(events.map(event => [event.controlMode, event.totalTokens])).toEqual([["AUTO", 100n], ["HUMAN", 40n], ["AUTO", 30n]]);
    for (const event of events) {
      expect(event).toMatchObject({ credentialId: f.launch.credentialId, usageActorGitlabUserId: f.launch.userId });
    }
    expect((await one.get(f.task.id))!.native).toEqual(f.native);
    expect(await first.agentLog.count({ where: { taskId: f.task.id, stream: "stdout" } })).toBe(3);
    expect(await one.getControlledReportLogs(selection)).toEqual(logs);
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: usageBatch(4, 180, "final-auto-turn", 1) })).rejects.toThrow("completion_usage_provenance_frozen");
    const rows = await first.agentLog.findMany({ where: { taskId: f.task.id, stream: "stdout" }, orderBy: { sequence: "asc" } });
    await first.agentLog.update({ where: { id: rows[0]!.id }, data: { message: '{"type":"controlled.output.delta","kind":"assistant","item_id":"one","text":"partial","extra":"hidden"}' } });
    await expect(two.getControlledReportLogs(selection)).rejects.toThrow("complete_codex_stdout_required");
    await first.agentLog.update({ where: { id: rows[0]!.id }, data: { message: '{"type":"controlled.output.delta","kind":["assistant"],"item_id":"one","text":"partial"}' } });
    await expect(two.getControlledReportLogs(selection)).rejects.toThrow("complete_codex_stdout_required");
    await first.agentLog.update({ where: { id: rows[0]!.id }, data: { message: '{"type":["item.completed"],"item":{"text":"wrong-type"}}' } });
    await expect(two.getControlledReportLogs(selection)).rejects.toThrow("complete_codex_stdout_required");
    await first.agentLog.delete({ where: { id: rows[0]!.id } });
    await expect(two.getControlledReportLogs(selection)).rejects.toThrow("report_logs_unavailable");
  });

  it("pages more than 5000 live deltas without truncating raw provenance or the final complete answer", async () => {
    const f = await fixture(), frames = Array.from({ length: 5001 }, (_, index) => ({ turnId: "initial-auto-turn", epoch: 0, stream: "stdout" as const,
      message: JSON.stringify({ type: "controlled.output.delta", kind: "assistant", item_id: `item-${index}`, text: "a" }) + "\n" }));
    frames.push({ turnId: "initial-auto-turn", epoch: 0, stream: "stdout", message: message("LONG_STREAM_FINAL_ANSWER") });
    let sequence = 0;
    for (let offset = 0; offset < frames.length; offset += 100) {
      const logs = frames.slice(offset, offset + 100), next = sequence + logs.length;
      await one.ingestBridgeBatch({ ...f.claim, batch: batch({ afterOffset: `${sequence * 100}`, nextOffset: `${next * 100}`,
        afterSequence: sequence, nextSequence: next, actions: [], logs }) });
      sequence = next;
    }
    let state = await ready(f);
    state = await one.apply({ ...f.claim, action: { ...completion(state), logCursor: state.journal!.turnLogs[0]!.lastCursor } });
    const selection = { taskId: f.task.id, turnId: "initial-auto-turn", epoch: 0, logCursor: state.completion!.logCursor };
    expect(state.journal!.turnLogs[0]!.count).toBe(5002);
    const logs = await two.getControlledReportLogs(selection);
    expect(logs).toHaveLength(1); expect(JSON.parse(logs[0]!.message).item.text).toBe("LONG_STREAM_FINAL_ANSWER");
    expect(await first.agentLog.count({ where: { taskId: f.task.id, stream: "stdout" } })).toBe(5002);
    const firstDelta = await first.agentLog.findFirstOrThrow({ where: { taskId: f.task.id, stream: "stdout" }, orderBy: { sequence: "asc" } });
    await first.agentLog.delete({ where: { id: firstDelta.id } });
    await expect(one.getControlledReportLogs(selection)).rejects.toThrow("report_logs_unavailable");
  }, 20_000);

  it("keeps legacy ledger columns nullable and enforces the controlled usage tuple as a whole", async () => {
    const f = await fixture(true, true); await one.ingestBridgeBatch({ ...f.claim, batch: usageBatch(1, 100) });
    const event = (await first.tokenUsageEvent.findFirstOrThrow({ where: { taskId: f.task.id } }));
    await expect(first.$executeRawUnsafe('UPDATE "TokenUsageEvent" SET "controlMode" = NULL WHERE id = $1', event.id)).rejects.toThrow();
    await expect(first.$executeRawUnsafe('UPDATE "TokenUsageEvent" SET "controlEpoch" = -1 WHERE id = $1', event.id)).rejects.toThrow();
    await expect(first.$executeRawUnsafe('UPDATE "TokenUsageEvent" SET "controlMode" = $2 WHERE id = $1', event.id, "UNKNOWN")).rejects.toThrow();
    await first.$executeRawUnsafe('UPDATE "TokenUsageEvent" SET "controlTurnId" = NULL, "controlEpoch" = NULL, "controlMode" = NULL WHERE id = $1', event.id);
    expect(await first.tokenUsageEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({ controlTurnId: null, controlEpoch: null, controlMode: null });
  });

  it("refuses changed batch bodies, skipped cursors, unknown turns and batch limits", async () => {
    const f = await fixture(); await one.ingestBridgeBatch({ ...f.claim, batch: initialBatch() });
    await expect(two.ingestBridgeBatch({ ...f.claim, batch: initialBatch("changed output") })).rejects.toThrow("journal_batch_changed");
    const shifted = batch({ afterOffset: "200", nextOffset: "300", afterSequence: 2, nextSequence: 3, actions: [], logs: [] });
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: shifted })).rejects.toThrow("journal_cursor_changed");
    const unknown = batch({ afterOffset: "100", nextOffset: "200", afterSequence: 1, nextSequence: 2, actions: [], logs: [{ turnId: "other-turn", epoch: 0, stream: "stdout", message: message("foreign") }] });
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: unknown })).rejects.toThrow("log_turn_binding_changed");
    const excessive = batch({ afterOffset: "100", nextOffset: "300", afterSequence: 1, nextSequence: 102, actions: [], logs: [] });
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: excessive })).rejects.toThrow("journal_batch_limit");
    const huge = batch({ afterOffset: "100", nextOffset: "200", afterSequence: 1, nextSequence: 2, actions: [], logs: [{ turnId: "initial-auto-turn", epoch: 0, stream: "stdout", message: message("x".repeat(1024 * 1024)) }] });
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: huge })).rejects.toThrow("journal_batch_limit");
    const rpc = batch({ afterOffset: "100", nextOffset: "200", afterSequence: 1, nextSequence: 2, actions: [], logs: [{ turnId: "initial-auto-turn", epoch: 0, stream: "stdout", message: JSON.stringify({ method: "turn/start", params: { input: "private request" } }) }] });
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: rpc })).rejects.toThrow("complete_codex_stdout_required");
    expect(await first.agentLog.count({ where: { taskId: f.task.id } })).toBe(1);
    expect((await one.get(f.task.id))!.journal!.offset).toBe("100");
  });

  it("selects only the frozen final AUTO turn and rejects missing, late or foreign report frames", async () => {
    const f = await fixture();
    await one.ingestBridgeBatch({ ...f.claim, batch: initialBatch("INITIAL_AUTO_EXCLUDED") });
    await ready(f); await one.request({ ...f.claim, kind: "takeover", request: request() }); await startCurrent(f, "first-input", "human-turn");
    await one.ingestBridgeBatch({ ...f.claim, batch: batch({ afterOffset: "100", nextOffset: "200", afterSequence: 1, nextSequence: 2, actions: [],
      logs: [{ turnId: "human-turn", epoch: 1, stream: "stdout", message: message("HUMAN_OUTPUT_EXCLUDED") }] }) });
    await quietCurrent(f);
    await one.request({ ...f.claim, kind: "return", request: { ...request("first-cli", "return-control"), observedEpoch: 1, text: "Continue original goal" } });
    await startCurrent(f, "return-control", "final-auto-turn");
    await one.ingestBridgeBatch({ ...f.claim, batch: batch({ afterOffset: "200", nextOffset: "400", afterSequence: 2, nextSequence: 4, actions: [], logs: [
      { turnId: "final-auto-turn", epoch: 1, stream: "stdout", message: message("FINAL_AUTO_ONE") }, { turnId: "final-auto-turn", epoch: 1, stream: "stdout", message: message("FINAL_AUTO_TWO") }] }) });
    let state = await quietCurrent(f);
    state = await one.apply({ ...f.claim, action: { ...completion(state), logCursor: state.journal!.lastLogCursor } });
    await first.agentLog.create({ data: { taskId: f.task.id, stream: "stdout", message: message("LEGACY_FRAME_EXCLUDED") } });
    const other = await fixture(); await first.agentLog.create({ data: { taskId: other.task.id, stream: "stdout", message: message("OTHER_TASK_EXCLUDED"), controlTurnId: "final-auto-turn", controlEpoch: 1 } });
    const selection = { taskId: f.task.id, turnId: "final-auto-turn", epoch: 1, logCursor: state.completion!.logCursor };
    const logs = await two.getControlledReportLogs(selection);
    expect(logs.map(log => JSON.parse(log.message).item.text)).toEqual(["FINAL_AUTO_ONE", "FINAL_AUTO_TWO"]);
    await expect(one.getControlledReportLogs({ ...selection, turnId: "human-turn" })).rejects.toThrow("final_auto_log_provenance_required");
    const late = batch({ afterOffset: "400", nextOffset: "500", afterSequence: 4, nextSequence: 5, actions: [], logs: [{ turnId: "final-auto-turn", epoch: 1, stream: "stdout", message: message("late output") }] });
    await expect(one.ingestBridgeBatch({ ...f.claim, batch: late })).rejects.toThrow("completion_log_provenance_frozen");
    await first.agentLog.delete({ where: { id: logs[0]!.id } });
    await expect(two.getControlledReportLogs(selection)).rejects.toThrow("report_logs_unavailable");
  });

  it("freezes Docker host-to-container workspace mapping while AX keeps its exact cwd", async () => {
    const f = await fixture(false);
    await first.$executeRawUnsafe('UPDATE "Task" SET "runnerExecutionJson" = NULL WHERE id = $1', f.task.id);
    const docker: TaskControlLaunch = { ...f.launch, backend: "docker", route: { name: `docker-${f.nextIid}` }, sourceWorkspacePath: f.launch.cwd,
      cwd: `/work-1-mr-${f.nextIid}`, home: `/home/ci-agent-private/${f.task.id}` };
    const state = await one.registerLaunch({ ...f.claim, launch: docker });
    await one.apply({ ...f.claim, action: { kind: "bind_native", native: { ...f.native, cwd: docker.cwd }, initialTurnId: "initial-auto-turn", receiptHash: hash("docker-initial") } });
    await one.request({ ...f.claim, kind: "takeover", request: request() });
    expect(state.launch.sourceWorkspacePath).toBe(f.launch.cwd);
    const source = await first.task.findUniqueOrThrow({ where: { id: f.task.id } });
    expect(source.workspacePath).toBe(f.launch.cwd); expect(source.status).toBe("RUNNING");
    await expect(two.registerLaunch({ ...f.claim, launch: { ...docker, sourceWorkspacePath: "/workspace/other-host-repo" } })).rejects.toThrow("task_launch_binding_changed");
    const ax = await fixture(false);
    await expect(one.registerLaunch({ ...ax.claim, launch: { ...ax.launch, sourceWorkspacePath: "/workspace/other" } })).rejects.toThrow("invalid_launch_source_workspace");
  });
});
