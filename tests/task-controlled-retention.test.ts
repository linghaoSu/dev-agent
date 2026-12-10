import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { PrismaTaskStore, taskFromRow } from "../apps/server/src/prisma-store.ts";
import { retireTaskAxSandbox } from "../apps/server/src/runtime/ax/task/retention.ts";
import { axMergeRequestWriterKey, axNativeCredentialKey, releaseAxUnstartedCredentialReservation } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { assertTaskControlledBootstrapFailureStop, assertTaskControlledRetired, assertTaskControlledStop, createTaskControlledRetirementAttestation,
  createTaskControlledStopAttestation, createTaskControlledBootstrapFailureStopAttestation, isTaskControlledPrelaunch } from "../apps/server/src/task-controlled-retention.ts";
import { createTaskControl, registerTaskControlInitialTurn, claimTaskControlInitialTurn, reduceTaskControl, reduceTaskControlUsage, taskControlHash as hash } from "../apps/server/src/task-control.ts";
import { prepareControlledRuntime, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { codexBridgeBindingHash } from "../packages/runner/src/codex-controlled-bridge.ts";
import { syntheticBootstrapFailureRecord } from "./helpers/controlled-bootstrap-failure.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";
const { Prisma } = createRequire(new URL("../apps/server/package.json", import.meta.url))("@prisma/client");

function completed(terminalOnly = false) {
  const key = randomBytes(32), taskId = "controlled-retention-task", receiptHash = hash("early-real-backend-receipt");
  const name = `ci-agent-${createHash("sha256").update(taskId).digest("hex").slice(0, 40)}`;
  const { plan } = prepareControlledRuntime({ backend: "ax", route: { name, atespace: "owned-space" },
    binding: { taskId, userId: 79, credentialId: "sealed-credential", provider: "default", model: "synthetic", modelProvider: "openai", cwd: "/workspace/repo" },
    executionRoot: "/workspace", executionId: "initial-runtime", executable: "/native/codex", executableHash: hash("binary"), sandbox: "read-only",
    pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment") },
    isolationPolicy: syntheticIsolationPolicy("ax", receiptHash) });
  const native = { processId: "native-owner", pid: 123, birthTime: hash(syntheticBirth(123)), threadId: "fresh-owned-thread", model: plan.launch.model,
    modelProvider: plan.launch.modelProvider, cwd: plan.launch.cwd, executableHash: plan.launch.executableHash };
  const freshThreadReceiptHash = hash("fresh-thread-receipt");
  let state = createTaskControl(plan.launch, hash("original-task-facts"));
  state = registerTaskControlInitialTurn(state, { native, freshThreadReceiptHash, prompt: "PRIVATE_INPUT_NEVER_COPIED" }, key);
  state = claimTaskControlInitialTurn(state, key).state;
  state = reduceTaskControl(state, { kind: "initial_turn_ack", native, bridgeOpId: state.initial!.opId, bridgeBodyHash: state.initial!.bodyHash,
    turnId: "final-auto", receiptHash: hash("initial-start") });
  state.journal = { offset: "999", lastSequence: 1, lastLogCursor: "42", batches: [],
    turnLogs: [{ turnId: "final-auto", epoch: 0, count: 1, firstCursor: "42", lastCursor: "42" }] };
  state = reduceTaskControlUsage(state, { turnId: "final-auto", epoch: 0, eventId: hash("confirmed-usage"), journalSequence: 1, model: plan.launch.model,
    threadTotal: { inputTokens: 8, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 3, reasoningOutputTokens: 0, totalTokens: 11 } }).state;
  state = reduceTaskControl(state, { kind: "turn_end", nativeHash: hash(native), turnId: "final-auto", epoch: 0, status: "completed", receiptHash: hash("end") });
  if (!terminalOnly) state = reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: hash(native),
    executionId: plan.launch.initialExecutionId, requestHash: plan.launch.initialRequestHash, turnId: "final-auto", epoch: 0,
    turnEndReceiptHash: hash("end"), journalCursor: "999", evidenceHash: hash("whole-process-census") } });
  state = reduceTaskControl(state, { kind: "claim_completion", turnId: "final-auto", epoch: 0, endReceiptHash: hash("end"),
    ...(terminalOnly ? { terminalStopCursor: "999" } : { quiescenceHash: hash(state.activeTurn!.quiescence) }), logCursor: "42" });
  const record: ControlledRuntimeRecord = syntheticIsolationRecord({ version: 1, plan, phase: "running", processId: native.processId, ownerPid: 2,
    initialize: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
    threadStart: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.threadStart, kind: "thread-start", state: "ACKNOWLEDGED" } },
    frozen: { daemonBirth: syntheticBirth(124), nativeBirth: syntheticBirth(123), native, freshThread: true, threadStartReceiptHash: freshThreadReceiptHash } });
  const completionHash = hash(state.completion), quietFence = { journalCursor: "999", turnEndReceiptHash: hash("end"), turnId: "final-auto", epoch: 0,
    threadId: native.threadId, nativeBirthHash: native.birthTime, ...(terminalOnly ? { terminalOnly: true as const } : {}) };
  const opId = hash({ kind: "shutdown", taskId, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash, completionHash, quietFence });
  record.phase = "exited";
  record.shutdown = { opId, bodyHash: hash({ version: 1, bindingHash: codexBridgeBindingHash(plan.bridgeLaunch.binding), kind: "shutdown", opId, quietFence }),
    completionHash, quietFence, state: "CONFIRMED", receipt: { nativeExitHash: hash("native-exit"), acknowledgementHash: hash("real-ACK"),
      journalCursor: "2000", postCensusHash: hash("post-stop-pair"), owner: { processId: native.processId, executionId: plan.execution.executionId,
        requestHash: plan.execution.requestHash, exitCode: 0, resultHash: hash("sealed-execution-result"), offsets: { stdout: 42, stderr: 0 } } } };
  const stop = createTaskControlledStopAttestation(taskId, state, record);
  const row: any = { id: taskId, status: "COMPLETED", agent: "codex", trigger: "SLASH_FIX", dedupeKey: taskId, projectId: 1, projectPath: "owner/repo",
    workspacePath: plan.launch.cwd, triggerActorJson: { username: "owner", gitlabUserId: plan.launch.userId },
    mergeRequestIid: null, issueIid: null, createdAt: new Date("2025-01-01"), completedAt: new Date("2025-01-02"),
    reportStatus: "SENT", statusNoteId: null, statusNoteState: null, runOwner: "ax-retirement-owned", runClaimUntil: new Date(Date.now() + 60_000),
    runnerExecutionJson: { backend: "ax", revision: 9, execution: plan.execution, phase: "exited", exitCode: 0, processId: "postflight-owner", offsets: { stdout: 3, stderr: 0 } },
    payloadJson: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: plan.launch.credentialId, model: plan.launch.model },
      runnerSandbox: { version: 1, backend: "ax", ...plan.execution.task, image: `runner@sha256:${hash("image")}` }, runnerControlledStop: stop,
      runnerControlledBackend: { version: 1, taskId, backend: "ax", kind: "dedicated-task-guest", state: "ready", ref: plan.launch.route, receipt: { hash: receiptHash } } } };
  const control = { taskId, revision: state.revision, epoch: state.epoch, mode: state.mode, bindingHash: state.bindingHash, stateJson: state };
  const retired = structuredClone(row);
  retired.payloadJson.runnerControlledRetirement = createTaskControlledRetirementAttestation(taskFromRow(row), control);
  delete retired.payloadJson.runnerSandbox; retired.runnerExecutionJson = null; retired.runClaimUntil = null;
  return { state, record, stop, row, retired, control };
}

it("retains AX stop and consumption provenance for a terminal-only seal", () => {
  const f = completed(true);
  expect(f.state.activeTurn?.quiescence).toBeUndefined();
  expect(f.stop).toMatchObject({ completionHash: hash(f.state.completion), record: { shutdown: {
    quietFence: { terminalOnly: true, journalCursor: "999" }, state: "CONFIRMED", receipt: { nativeExitHash: hash("native-exit") },
  } } });
  expect(() => assertTaskControlledRetired(taskFromRow(f.retired), f.control)).not.toThrow();
});

// Faithful transaction/FK behavior for this deletion boundary only. No database,
// cluster resource, model or native process is touched by these tests.
function database(row: any, control?: any) {
  const bag = { tasks: [structuredClone(row)], controls: control ? [structuredClone(control)] : [], logs: [{ taskId: row.id }],
    sessions: [] as any[], skills: [{ taskId: row.id }], contexts: [{ taskId: row.id }], prompts: [{ taskId: row.id }],
    usage: [{ taskId: row.id, totalTokens: 11 }], reservations: 0, runtimes: 0, sqlNull: true, failDelete: false };
  const sql: string[] = [];
  const remove = (table: "logs" | "sessions" | "skills" | "contexts" | "prompts", { where }: any) => {
    const ids = where.taskId?.in; if (!ids) return { count: 0 };
    const previous = bag[table].length; (bag[table] as any) = bag[table].filter((entry: any) => !ids.includes(entry.taskId));
    return { count: previous - bag[table].length };
  };
  const db: any = {
    async $queryRaw(query: { sql: string; values: unknown[] }) {
      sql.push(query.sql);
      // databaseClock(): leases are judged by PostgreSQL's clock_timestamp().
      if (query.sql.includes("clock_timestamp()")) return [{ now: new Date() }];
      if (query.sql.startsWith('DELETE FROM "TaskControl"')) {
        const matches = bag.controls.filter(entry => query.values.includes(entry.taskId)); bag.controls = bag.controls.filter(entry => !query.values.includes(entry.taskId)); return matches;
      }
      if (query.sql.includes('FROM "TaskControl"')) return bag.controls.filter(entry => query.values.includes(entry.taskId));
      if (query.sql.includes('AS "resourceFree"')) return bag.tasks.filter(entry => query.values.includes(entry.id)).map(task => ({ taskId: task.id,
        resourceFree: bag.sqlNull && !task.runClaimUntil && !bag.reservations && !bag.runtimes && !bag.sessions.some(entry => entry.taskId === task.id && entry.status === "OPEN") }));
      if (query.sql.includes('FROM "Task"') && query.sql.includes("FOR UPDATE")) return bag.tasks.filter(entry => query.values.includes(entry.id)).map(entry => ({ id: entry.id }));
      return [];
    },
    async $transaction(fn: any) { const saved = structuredClone(bag); try { return await fn(db); } catch (error) { Object.assign(bag, saved); throw error; } },
    task: {
      async findMany() { return structuredClone(bag.tasks); }, async findUnique({ where }: any) { return structuredClone(bag.tasks.find(entry => entry.id === where.id) ?? null); },
      async update({ where, data }: any) { const task = bag.tasks.find(entry => entry.id === where.id)!; Object.assign(task, data);
        if (data.runnerExecutionJson === Prisma.DbNull) task.runnerExecutionJson = null; return structuredClone(task); },
      async deleteMany({ where }: any) { if (bag.failDelete) throw Error("synthetic Task delete rejected");
        if (bag.controls.some(entry => where.id.in.includes(entry.taskId))) throw Error("TaskControl FK RESTRICT");
        const count = bag.tasks.length; bag.tasks = bag.tasks.filter(entry => !where.id.in.includes(entry.id)); return { count: count - bag.tasks.length }; },
    },
    agentLog: { deleteMany: (args: any) => remove("logs", args) },
    agentSession: { deleteMany: (args: any) => remove("sessions", args), findMany: async () => [], count: async ({ where }: any) => bag.sessions.filter(entry => entry.taskId === where.taskId && entry.status === where.status).length },
    skillSnapshot: { deleteMany: (args: any) => remove("skills", args) }, promptBlockSnapshot: { deleteMany: (args: any) => remove("prompts", args) },
    gitLabContextSnapshot: { deleteMany: (args: any) => remove("contexts", args) }, mergeRequestLifecycle: { findMany: async () => [] },
    // No review view holds a task here; main's retention asks before deleting.
    reviewView: { findMany: async () => [] },
    axCredentialReservation: { count: async () => bag.reservations }, axSessionRuntime: { count: async () => bag.runtimes, findFirst: async () => null },
  };
  return { db, bag, sql, store: new PrismaTaskStore(db) };
}
const cutoff = new Date("2026-01-01");
const retention = { terminalTaskCompletedBefore: cutoff.toISOString(), closedLifecycleClosedBefore: cutoff.toISOString(), closedSessionExpiredBefore: cutoff.toISOString(),
  promptTextCreatedBefore: cutoff.toISOString(), maxLogsPerTask: 100 };

function prelaunch(status = "CANCELLED") {
  const f = completed(), row = structuredClone(f.row);
  row.status = status; row.runClaimUntil = null;
  delete row.payloadJson.runnerControlledStop;
  row.runnerExecutionJson = { backend: "ax", revision: 1, execution: structuredClone(f.record.plan.execution),
    phase: "prepared", offsets: { stdout: 0, stderr: 0 }, controlledRuntime: { version: 1, plan: structuredClone(f.record.plan),
      phase: "prepared", initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } } };
  return { f, row, d: database(row) };
}

const prelaunchChanges: Array<[string, (row: any, controls: any[], f: ReturnType<typeof completed>) => void]> = [
  ["null runtime", row => { row.runnerExecutionJson.controlledRuntime = null; }],
  ["malformed runtime", row => { row.runnerExecutionJson.controlledRuntime = { phase: "prepared" }; }],
  ["runtime processId null", row => { row.runnerExecutionJson.controlledRuntime.processId = null; }],
  ["runtime processId empty", row => { row.runnerExecutionJson.controlledRuntime.processId = ""; }],
  ["runtime ownerPid null", row => { row.runnerExecutionJson.controlledRuntime.ownerPid = null; }],
  ["frozen property", row => { row.runnerExecutionJson.controlledRuntime.frozen = null; }],
  ["wrapper property", row => { row.runnerExecutionJson.controlledRuntime.executionWrapper = null; }],
  ["isolation roles property", row => { row.runnerExecutionJson.controlledRuntime.isolationRoles = null; }],
  ["shutdown property", row => { row.runnerExecutionJson.controlledRuntime.shutdown = null; }],
  ["initialize receipt property", row => { row.runnerExecutionJson.controlledRuntime.initialize.receipt = null; }],
  ["thread receipt property", row => { row.runnerExecutionJson.controlledRuntime.threadStart.receipt = null; }],
  ["initialize dispatch", row => { row.runnerExecutionJson.controlledRuntime.initialize.state = "DISPATCHING"; }],
  ["thread ACK", row => { row.runnerExecutionJson.controlledRuntime.threadStart.state = "ACKNOWLEDGED"; }],
  ["runtime starting", row => { row.runnerExecutionJson.controlledRuntime.phase = "starting"; }],
  ["runtime unconfirmed", row => { row.runnerExecutionJson.controlledRuntime.phase = "unconfirmed"; }],
  ["checkpoint starting", row => { row.runnerExecutionJson.phase = "starting"; }],
  ["checkpoint unconfirmed", row => { row.runnerExecutionJson.phase = "unconfirmed"; }],
  ["checkpoint processId null", row => { row.runnerExecutionJson.processId = null; }],
  ["checkpoint processId empty", row => { row.runnerExecutionJson.processId = ""; }],
  ["checkpoint exit property", row => { row.runnerExecutionJson.exitCode = null; }],
  ["consumed output", row => { row.runnerExecutionJson.offsets.stdout = 1; }],
  ["registered control", (_row, controls, f) => { controls.push(structuredClone(f.control)); }],
  ["execution request mismatch", row => { row.runnerExecutionJson.execution.requestHash = hash("other request"); }],
  ["execution id mismatch", row => { row.runnerExecutionJson.execution.executionId = "other-execution"; }],
  ["execution path mismatch", row => { row.runnerExecutionJson.execution.requestPath += ".other"; }],
  ["execution envelope route mismatch", row => {
    row.runnerExecutionJson.controlledRuntime.plan.execution.task.name += "-other";
    row.runnerExecutionJson.execution = structuredClone(row.runnerExecutionJson.controlledRuntime.plan.execution);
  }],
  ["actor mismatch", row => { row.triggerActorJson.gitlabUserId++; }],
  ["provider mismatch", row => { row.payloadJson.providerResolved.actual = "other"; }],
  ["credential mismatch", row => { row.payloadJson.providerResolved.credentialId = "other"; }],
  ["model mismatch", row => { row.payloadJson.providerResolved.model = "other"; }],
  ["workspace mismatch", row => { row.workspacePath += "/other"; }],
  ["route mismatch", row => { row.payloadJson.runnerControlledBackend.ref.name += "-other"; }],
  ["backend receipt mismatch", row => { row.payloadJson.runnerControlledBackend.receipt.hash = hash("other backend"); }],
  ["stop marker", row => { row.payloadJson.runnerControlledStop = null; }],
  ["retirement marker", row => { row.payloadJson.runnerControlledRetirement = null; }],
  ["failure stop marker", row => { row.payloadJson.runnerControlledFailureStop = null; }],
  ["running Task", row => { row.status = "RUNNING"; }],
  ["completed Task", row => { row.status = "COMPLETED"; }],
];

describe("controlled Task retirement attestation", () => {
  it("persists only bounded metadata and binds the actual normal shutdown to the final AUTO state", () => {
    const f = completed(); expect(JSON.stringify(f.stop)).not.toContain("PRIVATE_INPUT_NEVER_COPIED"); expect(JSON.stringify(f.stop)).not.toContain("encryptedPrompt");
    expect(Buffer.byteLength(JSON.stringify(f.stop))).toBeLessThan(64 * 1024);
    expect(() => assertTaskControlledRetired(taskFromRow(f.retired), f.control)).not.toThrow();
    const wrong = structuredClone(f.record); wrong.shutdown!.receipt!.owner.exitCode = 1;
    expect(() => createTaskControlledStopAttestation(f.state.taskId, f.state, wrong)).toThrow();
    const pending = structuredClone(f.record); pending.phase = "running"; pending.shutdown!.state = "UNKNOWN"; delete pending.shutdown!.receipt;
    expect(() => createTaskControlledStopAttestation(f.state.taskId, f.state, pending)).toThrow();
  });

  it("refuses retirement proof without the exact stop, retirement record, with a live claim or a changed aggregate", () => {
    const f = completed();
    expect(() => assertTaskControlledRetired(taskFromRow(f.retired), f.control)).not.toThrow();
    const missingStop = structuredClone(f.retired); delete missingStop.payloadJson.runnerControlledStop;
    expect(() => assertTaskControlledRetired(taskFromRow(missingStop), f.control)).toThrow();
    const missingRetirement = structuredClone(f.retired); delete missingRetirement.payloadJson.runnerControlledRetirement;
    expect(() => assertTaskControlledRetired(taskFromRow(missingRetirement), f.control)).toThrow();
    const claimed = structuredClone(f.retired); claimed.runClaimUntil = new Date(Date.now() + 60_000);
    expect(() => assertTaskControlledRetired(taskFromRow(claimed), f.control)).toThrow();
    const changedControl = structuredClone(f.control); changedControl.revision++; changedControl.stateJson.revision++;
    expect(() => assertTaskControlledRetired(taskFromRow(f.retired), changedControl)).toThrow();
    expect(() => assertTaskControlledRetired(taskFromRow(f.retired), undefined)).toThrow();
    const cancelled = structuredClone(f.row); cancelled.status = "CANCELLED";
    expect(() => assertTaskControlledStop(taskFromRow(cancelled), f.control)).toThrow();
  });
});

describe("controlled Task proven prelaunch", () => {
  it.each(["CANCELLED", "SUPERSEDED", "FAILED", "FAILED_POLICY", "BLOCKED_AUTH", "IGNORED", "BLOCKED_CREDENTIAL_SCOPE"])("recognizes an original %s prepared runtime with no aggregate", status => {
    const { row } = prelaunch(status);
    expect(isTaskControlledPrelaunch(taskFromRow(row), undefined)).toBe(true);
  });
  it.each(prelaunchChanges)("does not treat %s as prelaunch", (_name, change) => {
    const { f, row } = prelaunch(); const controls: any[] = [];
    change(row, controls, f);
    expect(isTaskControlledPrelaunch(taskFromRow(row), controls[0])).toBe(false);
  });
});

describe("controlled bootstrap failure stop", () => {
  function bootstrapStopped(status = "FAILED") {
    const f = completed(), row = structuredClone(f.row);
    const record = syntheticBootstrapFailureRecord({ version: 1, plan: f.record.plan, phase: "running", processId: "original-wrapper", ownerPid: 2,
      initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } });
    row.status = status; row.runClaimUntil = null; delete row.payloadJson.runnerControlledStop;
    row.runnerExecutionJson = { backend: "ax", revision: 10, execution: record.plan.execution, phase: "exited", exitCode: 1,
      processId: record.processId, offsets: record.bootstrapFailure!.owner.offsets, controlledRuntime: record };
    const state = createTaskControl(record.plan.launch, hash({ id: row.id, agent: row.agent, projectId: row.projectId, mergeRequestIid: null, issueIid: null,
      headSha: null, generation: null, workspacePath: row.workspacePath, actor: row.triggerActorJson,
      provider: { actual: "default", credentialId: record.plan.launch.credentialId, nativeMethod: "oauth", model: record.plan.launch.model },
      execution: { backend: "ax", execution: record.plan.execution } }));
    const marker = createTaskControlledBootstrapFailureStopAttestation(row.id, state, record);
    row.payloadJson.runnerControlledBootstrapFailureStop = marker;
    const control = { taskId: row.id, revision: 0, epoch: 0, mode: "AUTO", bindingHash: state.bindingHash, stateJson: state };
    return { row, record, state, marker, control };
  }
  it.each(["FAILED", "CANCELLED", "SUPERSEDED"])("accepts the exact %s stopped bootstrap", status => {
    const f = bootstrapStopped(status);
    expect(assertTaskControlledBootstrapFailureStop(taskFromRow(f.row), f.control)).toEqual(f.marker);
  });
  it.each(["control changed", "marker changed", "checkpoint changed", "unknown pin", "bootstrap dispatched", "extra writer", "missing owner result", "conflicting marker"])("rejects %s", fault => {
    const f = bootstrapStopped(), row = f.row, control = structuredClone(f.control);
    if (fault === "control changed") control.revision++;
    if (fault === "marker changed") row.payloadJson.runnerControlledBootstrapFailureStop.hash = hash("changed marker");
    if (fault === "checkpoint changed") row.runnerExecutionJson.exitCode = 0;
    if (fault === "unknown pin") row.payloadJson.runnerControlledBootstrapFailureStop.record.plan.pins.bridgeModuleHash = hash("unknown image");
    if (fault === "bootstrap dispatched") row.payloadJson.runnerControlledBootstrapFailureStop.record.initialize.state = "DISPATCHING";
    if (fault === "extra writer") { const proof = row.payloadJson.runnerControlledBootstrapFailureStop.record.bootstrapFailure, pair = JSON.parse(proof.census.stdout);
      pair.samples[1].processes.push({ ...pair.samples[1].processes[0], pid: 99 }); proof.census.stdout = JSON.stringify(pair); }
    if (fault === "missing owner result") delete row.payloadJson.runnerControlledBootstrapFailureStop.record.bootstrapFailure.owner.resultHash;
    if (fault === "conflicting marker") row.payloadJson.runnerControlledStop = null;
    expect(() => assertTaskControlledBootstrapFailureStop(taskFromRow(row), control)).toThrow();
  });
});

describe("controlled Task proven prelaunch cleanup", () => {
  it.each(["CANCELLED", "SUPERSEDED", "FAILED", "FAILED_POLICY", "BLOCKED_AUTH", "IGNORED", "BLOCKED_CREDENTIAL_SCOPE"])("retires an original %s prepared runtime only after exact remote absence", async status => {
    const { f, d } = prelaunch(status); let exists = true, deletes = 0;
    expect(isTaskControlledPrelaunch(taskFromRow(d.bag.tasks[0]), undefined)).toBe(true);
    expect(await retireTaskAxSandbox(d.db, { deleteTask: async ref => { expect(ref).toEqual(f.record.plan.execution.task); deletes++; exists = false; },
      getTask: async ref => { expect(ref).toEqual(f.record.plan.execution.task); return exists ? {} as any : undefined; } }, f.state.taskId, cutoff)).toBe(true);
    expect(deletes).toBe(1); expect(d.bag.tasks[0].runnerExecutionJson).toBeNull();
    expect(d.bag.tasks[0].payloadJson).not.toHaveProperty("runnerSandbox");
    expect(d.bag.tasks[0].payloadJson).not.toHaveProperty("runnerControlledBackend");
    expect(d.bag.tasks[0].payloadJson).not.toHaveProperty("runnerControlledRetirement");
    expect((await d.store.applyRetention(retention)).terminalTasksDeleted).toBe(1);
    expect(d.bag.usage).toHaveLength(1);
  });
  it.each(prelaunchChanges)("retains %s without issuing native deletion", async (_name, change) => {
    const { f, d } = prelaunch(); change(d.bag.tasks[0], d.bag.controls, f);
    const checkpoint = structuredClone(d.bag.tasks[0].runnerExecutionJson);
    expect(isTaskControlledPrelaunch(taskFromRow(d.bag.tasks[0]), d.bag.controls[0])).toBe(false);
    let deletes = 0;
    try { await retireTaskAxSandbox(d.db, { deleteTask: async () => { deletes++; }, getTask: async () => undefined }, f.state.taskId, cutoff); } catch { /* Retention guards may reject or decline a claim. */ }
    expect(deletes).toBe(0); expect(d.bag.tasks[0].runnerExecutionJson).toEqual(checkpoint);
    expect(d.bag.tasks[0].payloadJson).toHaveProperty("runnerSandbox");
  });
  it.each(["reservation", "runtime", "session", "live claim"])("keeps prelaunch resources while a %s is held", async condition => {
    const { f, d } = prelaunch();
    if (condition === "reservation") d.bag.reservations = 1;
    if (condition === "runtime") d.bag.runtimes = 1;
    if (condition === "session") d.bag.sessions.push({ taskId: f.state.taskId, status: "OPEN" });
    if (condition === "live claim") d.bag.tasks[0].runClaimUntil = new Date(Date.now() + 60_000);
    let deletes = 0;
    expect(await retireTaskAxSandbox(d.db, { deleteTask: async () => { deletes++; }, getTask: async () => undefined }, f.state.taskId, cutoff)).toBe(false);
    expect(deletes).toBe(0); expect(d.bag.tasks[0].runnerExecutionJson).not.toBeNull();
  });
  it.each(["still exists", "control appears", "checkpoint changes", "reservation appears", "runtime appears", "session appears"])("preserves saved metadata after DeleteTask when %s", async condition => {
    const { f, d } = prelaunch(); let deletes = 0;
    await expect(retireTaskAxSandbox(d.db, { deleteTask: async () => {
      deletes++;
      if (condition === "control appears") d.bag.controls.push(structuredClone(f.control));
      if (condition === "checkpoint changes") d.bag.tasks[0].runnerExecutionJson.revision++;
      if (condition === "reservation appears") d.bag.reservations = 1;
      if (condition === "runtime appears") d.bag.runtimes = 1;
      if (condition === "session appears") d.bag.sessions.push({ taskId: f.state.taskId, status: "OPEN" });
    }, getTask: async () => condition === "still exists" ? {} as any : undefined }, f.state.taskId, cutoff)).rejects.toThrow();
    expect(deletes).toBe(1); expect(d.bag.tasks[0].runnerExecutionJson).not.toBeNull();
    expect(d.bag.tasks[0].payloadJson).toHaveProperty("runnerSandbox");
    expect(d.bag.tasks[0].payloadJson).toHaveProperty("runnerControlledBackend");
  });
});

describe("controlled Task proven prelaunch reservation release", () => {
  function reservation(mrWriter = false, status = "CANCELLED") {
    const { f, row } = prelaunch(status);
    row.runOwner = "ax-cleanup-original"; row.runClaimUntil = new Date(Date.now() + 60_000);
    if (mrWriter) { row.mergeRequestIid = 21; row.mergeRequestTitle = "original MR"; row.sourceBranch = "source"; row.targetBranch = "main"; }
    const d = database(row), key = mrWriter ? axMergeRequestWriterKey(row.projectId, row.mergeRequestIid) : axNativeCredentialKey("codex", f.record.plan.launch.credentialId);
    const input = { key, taskId: row.id, runOwner: row.runOwner, attemptId: f.record.plan.execution.executionId,
      token: "original-token", cleanupStatus: status as "CANCELLED" | "SUPERSEDED", ...(mrWriter ? { mrWriter: true as const } : {}) };
    let sqlNull = true, saved: any = { key, taskId: input.taskId, token: input.token, attemptId: input.attemptId,
      executionJson: null, syncOperationToken: null, syncComplete: false };
    d.bag.reservations = 1;
    d.db.task.updateMany = async ({ where, data }: any) => {
      const current = d.bag.tasks[0];
      if (!current || current.id !== where.id || current.status !== where.status || current.runOwner !== where.runOwner ||
        !(current.runClaimUntil instanceof Date) || current.runClaimUntil <= where.runClaimUntil.gt) return { count: 0 };
      Object.assign(current, data); return { count: 1 };
    };
    d.db.axCredentialReservation.findUnique = async ({ where }: any) => saved?.key === where.key ? structuredClone(saved) : null;
    d.db.axCredentialReservation.count = async ({ where }: any) => {
      if (!saved || saved.taskId !== where.taskId) return 0;
      if (!where.executionJson) return 1;
      return sqlNull && saved.executionJson === null && where.executionJson.equals === Prisma.DbNull &&
        saved.key === where.key && saved.token === where.token && saved.attemptId === where.attemptId ? 1 : 0;
    };
    d.db.axCredentialReservation.delete = async ({ where }: any) => {
      if (saved?.key !== where.key) throw Error("reservation no longer owned");
      const deleted = saved; saved = undefined; d.bag.reservations = 0; return deleted;
    };
    const transaction = d.db.$transaction;
    d.db.$transaction = async (fn: any) => {
      const previous = structuredClone(saved);
      try { return await transaction(fn); } catch (error) { saved = previous; throw error; }
    };
    return { f, d, input, saved: () => saved, changeSaved: (change: (value: any) => void) => change(saved),
      useJsonNull: () => { sqlNull = false; } };
  }
  it.each([[false, "CANCELLED"], [true, "CANCELLED"], [false, "SUPERSEDED"], [true, "SUPERSEDED"]] as const)("releases only original unbound mrWriter=%s %s preparation", async (mrWriter, status) => {
    const { d, input, saved } = reservation(mrWriter, status);
    const checkpoint = structuredClone(d.bag.tasks[0].runnerExecutionJson);
    await releaseAxUnstartedCredentialReservation(d.db, input);
    expect(saved()).toBeUndefined(); expect(d.bag.reservations).toBe(0);
    expect(d.bag.tasks[0].runnerExecutionJson).toEqual(checkpoint);
    expect(d.bag.tasks[0].status).toBe(status);
    expect(d.sql.some(query => query.includes('FROM "TaskControl"') && query.includes("FOR UPDATE"))).toBe(true);
  });
  it.each(["nonterminal", "claim changed", "claim expired", "registered control", "starting", "unconfirmed", "sync token", "sync complete", "checkpoint mismatch", "checkpoint execution mismatch", "JSON null"])("holds the original unbound reservation on %s", async condition => {
    const { f, d, input, saved, changeSaved, useJsonNull } = reservation();
    if (condition === "nonterminal") d.bag.tasks[0].status = "RUNNING";
    if (condition === "claim changed") d.bag.tasks[0].runOwner = "other-owner";
    if (condition === "claim expired") d.bag.tasks[0].runClaimUntil = new Date(Date.now() - 1_000);
    if (condition === "registered control") d.bag.controls.push(structuredClone(f.control));
    if (condition === "starting" || condition === "unconfirmed") d.bag.tasks[0].runnerExecutionJson.phase = condition;
    if (condition === "sync token") changeSaved(value => { value.syncOperationToken = "unknown-write"; });
    if (condition === "sync complete") changeSaved(value => { value.syncComplete = true; });
    if (condition === "checkpoint mismatch") d.bag.tasks[0].runnerExecutionJson.execution.requestHash = hash("other request");
    if (condition === "checkpoint execution mismatch") d.bag.tasks[0].runnerExecutionJson.execution.executionId = "other-execution";
    if (condition === "JSON null") useJsonNull();
    const original = structuredClone(saved());
    await expect(releaseAxUnstartedCredentialReservation(d.db, input)).rejects.toThrow();
    expect(saved()).toEqual(original); expect(d.bag.reservations).toBe(1);
  });
});

describe("controlled Task terminal retention", () => {
  it("retires the original AX route then atomically deletes its aggregate and Task while preserving usage", async () => {
    const f = completed(), d = database(f.row, f.control); d.bag.tasks[0].runClaimUntil = null;
    let remoteExists = true, deletes = 0;
    expect(await retireTaskAxSandbox(d.db, { deleteTask: async ref => { expect(ref).toEqual(f.record.plan.execution.task); deletes++; remoteExists = false; },
      getTask: async () => remoteExists ? {} as any : undefined }, f.state.taskId, cutoff)).toBe(true);
    expect(deletes).toBe(1); expect(d.bag.tasks[0].runnerExecutionJson).toBeNull();
    expect(d.bag.tasks[0].payloadJson.runnerControlledRetirement).toMatchObject({ stopHash: f.stop.hash, remoteDeletion: "CONFIRMED" });
    expect((await d.store.applyRetention(retention)).terminalTasksDeleted).toBe(1);
    expect(d.bag.tasks).toEqual([]); expect(d.bag.controls).toEqual([]); expect(d.bag.logs).toEqual([]);
    expect(d.bag.usage).toEqual([{ taskId: f.state.taskId, totalTokens: 11 }]);
  });
  it.each(["missing-stop", "missing-retirement", "state-changed", "unknown", "cancelled", "actor-changed", "reservation", "runtime", "open-session", "json-null", "claim"])("retains %s control state and original Task", async condition => {
    const f = completed(), d = database(f.retired, f.control);
    if (condition === "missing-stop") delete d.bag.tasks[0].payloadJson.runnerControlledStop;
    if (condition === "missing-retirement") delete d.bag.tasks[0].payloadJson.runnerControlledRetirement;
    if (condition === "state-changed") { d.bag.controls[0].revision++; d.bag.controls[0].stateJson.revision++; }
    if (condition === "unknown") { d.bag.controls[0].mode = "UNKNOWN"; d.bag.controls[0].stateJson.mode = "UNKNOWN"; }
    if (condition === "cancelled") d.bag.tasks[0].status = "CANCELLED";
    if (condition === "actor-changed") d.bag.tasks[0].triggerActorJson.gitlabUserId++;
    if (condition === "reservation") d.bag.reservations = 1;
    if (condition === "runtime") d.bag.runtimes = 1;
    if (condition === "open-session") d.bag.sessions.push({ taskId: f.state.taskId, status: "OPEN", expiresAt: new Date("2020-01-01") });
    if (condition === "json-null") d.bag.sqlNull = false;
    if (condition === "claim") d.bag.tasks[0].runClaimUntil = new Date(Date.now() + 60_000);
    expect((await d.store.applyRetention(retention)).terminalTasksDeleted).toBe(0);
    expect(d.bag.controls).toHaveLength(1); expect(d.bag.tasks).toHaveLength(1); expect(d.bag.logs).toHaveLength(1); expect(d.bag.usage).toHaveLength(1);
  });
  it("never issues remote deletion for an unknown or cancelled original controlled runtime", async () => {
    for (const condition of ["unknown", "cancelled", "missing-stop"]) {
      const f = completed(), d = database(f.row, f.control); d.bag.tasks[0].runClaimUntil = null;
      if (condition === "unknown") { d.bag.controls[0].mode = "UNKNOWN"; d.bag.controls[0].stateJson.mode = "UNKNOWN"; }
      if (condition === "cancelled") d.bag.tasks[0].status = "CANCELLED";
      if (condition === "missing-stop") delete d.bag.tasks[0].payloadJson.runnerControlledStop;
      let deletes = 0;
      await expect(retireTaskAxSandbox(d.db, { deleteTask: async () => { deletes++; }, getTask: async () => undefined }, f.state.taskId, cutoff)).rejects.toThrow();
      expect(deletes).toBe(0); expect(d.bag.controls).toHaveLength(1); expect(d.bag.tasks[0].runnerExecutionJson).not.toBeNull();
    }
  });
  it("rolls back logs, aggregate and Task together if final deletion fails", async () => {
    const f = completed(), d = database(f.retired, f.control); d.bag.failDelete = true;
    await expect(d.store.applyRetention(retention)).rejects.toThrow("synthetic Task delete rejected");
    expect(d.bag.controls).toHaveLength(1); expect(d.bag.tasks).toHaveLength(1); expect(d.bag.logs).toHaveLength(1);
    expect(d.bag.skills).toHaveLength(1); expect(d.bag.contexts).toHaveLength(1); expect(d.bag.usage).toHaveLength(1);
  });
  it("allows a failed postflight only when the same original model runtime has a fully confirmed normal stop", async () => {
    const f = completed(), d = database({ ...f.retired, status: "FAILED" }, f.control);
    expect((await d.store.applyRetention(retention)).terminalTasksDeleted).toBe(1);
    expect(d.bag.controls).toHaveLength(0); expect(d.bag.usage).toHaveLength(1);
  });
  it("keeps legacy Compose retention free of AX/control schema queries", async () => {
    const f = completed(), row = { ...f.retired, runOwner: null, payloadJson: {} }, d = database(row);
    expect((await d.store.applyRetention(retention)).terminalTasksDeleted).toBe(1);
    expect(d.sql.some(sql => /TaskControl|AxCredentialReservation|AxSessionRuntime/.test(sql))).toBe(false);
    expect(d.bag.usage).toHaveLength(1);
  });
});

describe("early controlled backend failures before native launch", () => {
  function neverControlled() {
    const f = completed(), row = structuredClone(f.row);
    row.status = "FAILED"; row.runClaimUntil = null;
    delete row.payloadJson.runnerControlledStop;
    row.runnerExecutionJson.execution = { ...row.runnerExecutionJson.execution, executionId: "workspace-probe", requestHash: hash("workspace-probe-request") };
    row.runnerExecutionJson.processId = "actual-workspace-probe-owner";
    return { f, d: database(row), row };
  }
  it.each(["FAILED", "BLOCKED_AUTH", "BLOCKED_CREDENTIAL_SCOPE"])("retires %s with no aggregate and an exited ordinary workspace/auth execution", async status => {
    const { f, d } = neverControlled(); d.bag.tasks[0].status = status;
    let deletes = 0;
    expect(await retireTaskAxSandbox(d.db, { deleteTask: async () => { deletes++; }, getTask: async () => undefined }, f.state.taskId, cutoff)).toBe(true);
    expect(deletes).toBe(1); expect(d.bag.tasks[0].runnerExecutionJson).toBeNull();
    expect(d.bag.tasks[0].payloadJson).not.toHaveProperty("runnerControlledBackend");
    expect(d.bag.tasks[0].payloadJson).not.toHaveProperty("runnerControlledStop");
    expect(d.bag.tasks[0].payloadJson).not.toHaveProperty("runnerControlledRetirement");
    expect((await d.store.applyRetention(retention)).terminalTasksDeleted).toBe(1);
    expect(d.bag.usage).toHaveLength(1);
  });
  it.each(["aggregate", "controlled-cp", "null-controlled-cp", "stop-marker", "retirement-marker", "prepared", "unconfirmed", "sql-null", "cancelled", "superseded", "completed", "reservation", "runtime", "open-session", "malformed-backend"])("retains %s without stripping the early marker or issuing remote deletion", async condition => {
    const { f, d } = neverControlled();
    if (condition === "aggregate") d.bag.controls.push(structuredClone(f.control));
    if (condition === "controlled-cp") d.bag.tasks[0].runnerExecutionJson.controlledRuntime = f.record;
    if (condition === "null-controlled-cp") d.bag.tasks[0].runnerExecutionJson.controlledRuntime = null;
    if (condition === "stop-marker") d.bag.tasks[0].payloadJson.runnerControlledStop = null;
    if (condition === "retirement-marker") d.bag.tasks[0].payloadJson.runnerControlledRetirement = null;
    if (condition === "prepared") { d.bag.tasks[0].runnerExecutionJson.phase = "prepared"; delete d.bag.tasks[0].runnerExecutionJson.processId;
      delete d.bag.tasks[0].runnerExecutionJson.exitCode; d.bag.tasks[0].runnerExecutionJson.offsets = { stdout: 0, stderr: 0 }; }
    if (condition === "unconfirmed") { d.bag.tasks[0].runnerExecutionJson.phase = "unconfirmed"; delete d.bag.tasks[0].runnerExecutionJson.exitCode; }
    if (condition === "sql-null") d.bag.tasks[0].runnerExecutionJson = null;
    if (condition === "cancelled") d.bag.tasks[0].status = "CANCELLED";
    if (condition === "superseded") d.bag.tasks[0].status = "SUPERSEDED";
    if (condition === "completed") d.bag.tasks[0].status = "COMPLETED";
    if (condition === "reservation") d.bag.reservations = 1;
    if (condition === "runtime") d.bag.runtimes = 1;
    if (condition === "open-session") d.bag.sessions.push({ taskId: f.state.taskId, status: "OPEN" });
    if (condition === "malformed-backend") d.bag.tasks[0].payloadJson.runnerControlledBackend = null;
    let deletes = 0;
    await retireTaskAxSandbox(d.db, { deleteTask: async () => { deletes++; }, getTask: async () => undefined }, f.state.taskId, cutoff).catch(() => false);
    expect(deletes).toBe(0); expect(d.bag.tasks[0].payloadJson).toHaveProperty("runnerControlledBackend");
    expect(d.bag.tasks).toHaveLength(1); expect(d.bag.logs).toHaveLength(1);
  });
  it("keeps the early fence until remote deletion is actually confirmed", async () => {
    const { f, d } = neverControlled();
    await expect(retireTaskAxSandbox(d.db, { deleteTask: async () => {}, getTask: async () => ({ metadata: {} } as any) }, f.state.taskId, cutoff)).rejects.toThrow("deletion remains unconfirmed");
    expect(d.bag.tasks[0].payloadJson).toHaveProperty("runnerControlledBackend");
    expect(d.bag.tasks[0].runnerExecutionJson.phase).toBe("exited");
  });
  it("rechecks aggregate absence inside the confirmed-deletion transaction", async () => {
    const { f, d } = neverControlled();
    await expect(retireTaskAxSandbox(d.db, { deleteTask: async () => { d.bag.controls.push(structuredClone(f.control)); }, getTask: async () => undefined }, f.state.taskId, cutoff)).rejects.toThrow();
    expect(d.bag.tasks[0].payloadJson).toHaveProperty("runnerControlledBackend");
    expect(d.bag.tasks[0].runnerExecutionJson.phase).toBe("exited"); expect(d.bag.controls).toHaveLength(1);
  });
});

describe("AX retirement with missing payload control markers", () => {
  function missingMarkers() {
    const f = completed(), row = structuredClone(f.row);
    row.status = "FAILED"; row.runClaimUntil = null;
    delete row.payloadJson.runnerControlledBackend; delete row.payloadJson.runnerControlledStop;
    return { f, d: database(row) };
  }
  it.each(["aggregate-unknown", "aggregate-auto", "checkpoint-unknown", "checkpoint-null", "checkpoint-malformed", "aggregate-and-checkpoint-unknown"])("never downgrades %s to legacy retirement", async condition => {
    const { f, d } = missingMarkers();
    if (condition.startsWith("aggregate")) {
      const control = structuredClone(f.control);
      if (condition !== "aggregate-auto") { control.mode = "UNKNOWN"; control.stateJson.mode = "UNKNOWN"; }
      d.bag.controls.push(control);
    }
    if (condition === "checkpoint-null") d.bag.tasks[0].runnerExecutionJson.controlledRuntime = null;
    if (condition === "checkpoint-malformed") d.bag.tasks[0].runnerExecutionJson.controlledRuntime = { invalid: true };
    if (condition.endsWith("checkpoint-unknown")) d.bag.tasks[0].runnerExecutionJson.controlledRuntime = { phase: "running", shutdown: { state: "UNKNOWN" } };
    let deletes = 0;
    await expect(retireTaskAxSandbox(d.db, { deleteTask: async () => { deletes++; }, getTask: async () => undefined }, f.state.taskId, cutoff)).rejects.toThrow();
    expect(deletes).toBe(0); expect(d.bag.tasks[0].runnerExecutionJson.phase).toBe("exited");
    expect(d.bag.tasks[0].payloadJson).toHaveProperty("runnerSandbox");
    expect(d.sql.some(sql => sql.includes('FROM "TaskControl"') && sql.includes("FOR UPDATE"))).toBe(true);
    if (condition.startsWith("aggregate")) expect(d.bag.controls).toHaveLength(1);
  });
  it("retains an independently appearing aggregate after remote absence rather than clearing the original checkpoint", async () => {
    const { f, d } = missingMarkers(); let deletes = 0;
    await expect(retireTaskAxSandbox(d.db, { deleteTask: async () => { deletes++; d.bag.controls.push(structuredClone(f.control)); },
      getTask: async () => undefined }, f.state.taskId, cutoff)).rejects.toThrow();
    expect(deletes).toBe(1); expect(d.bag.tasks[0].runnerExecutionJson.phase).toBe("exited");
    expect(d.bag.tasks[0].payloadJson).toHaveProperty("runnerSandbox"); expect(d.bag.controls).toHaveLength(1);
    expect(d.sql.filter(sql => sql.includes('FROM "TaskControl"') && sql.includes("FOR UPDATE"))).toHaveLength(2);
  });
  it("preserves ordinary AX retirement when all independent controlled evidence is absent", async () => {
    const { f, d } = missingMarkers(); let deletes = 0;
    expect(await retireTaskAxSandbox(d.db, { deleteTask: async () => { deletes++; }, getTask: async () => undefined }, f.state.taskId, cutoff)).toBe(true);
    expect(deletes).toBe(1); expect(d.bag.tasks[0].runnerExecutionJson).toBeNull();
    expect(d.bag.tasks[0].payloadJson).not.toHaveProperty("runnerSandbox");
    expect(d.sql.filter(sql => sql.includes('FROM "TaskControl"') && sql.includes("FOR UPDATE"))).toHaveLength(2);
    expect((await d.store.applyRetention(retention)).terminalTasksDeleted).toBe(1);
  });
});

/** Synthetic stop proof, real retirement boundary logic; no Guest/native I/O. */
describe("controlled Task audited bootstrap failure retirement", () => {
  function bootstrapStopped(status = "FAILED") {
    const f = completed(), row = structuredClone(f.row);
    const record = syntheticBootstrapFailureRecord({ version: 1, plan: f.record.plan, phase: "running", processId: "original-wrapper", ownerPid: 2,
      initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } });
    row.status = status; row.runClaimUntil = null; delete row.payloadJson.runnerControlledStop;
    row.runnerExecutionJson = { backend: "ax", revision: 10, execution: record.plan.execution, phase: "exited", exitCode: 1,
      processId: record.processId, offsets: record.bootstrapFailure!.owner.offsets, controlledRuntime: record };
    const state = createTaskControl(record.plan.launch, hash({ id: row.id, agent: row.agent, projectId: row.projectId, mergeRequestIid: null, issueIid: null,
      headSha: null, generation: null, workspacePath: row.workspacePath, actor: row.triggerActorJson,
      provider: { actual: "default", credentialId: record.plan.launch.credentialId, nativeMethod: "oauth", model: record.plan.launch.model },
      execution: { backend: "ax", execution: record.plan.execution } }));
    const marker = createTaskControlledBootstrapFailureStopAttestation(row.id, state, record);
    row.payloadJson.runnerControlledBootstrapFailureStop = marker;
    const control = { taskId: row.id, revision: 0, epoch: 0, mode: "AUTO", bindingHash: state.bindingHash, stateJson: state };
    return { row, record, state, marker, control, d: database(row, control) };
  }
  it.each(["FAILED", "CANCELLED", "SUPERSEDED"])("uses normal delete/absence/TTL for an exact %s stopped bootstrap", async status => {
    const f = bootstrapStopped(status); let exists = true;
    expect(await retireTaskAxSandbox(f.d.db, { deleteTask: async () => { exists = false; }, getTask: async () => exists ? {} as any : undefined }, f.row.id, cutoff)).toBe(true);
    expect(f.d.bag.tasks[0].runnerExecutionJson).toBeNull(); expect(f.d.bag.controls[0].stateJson).toEqual(f.state);
    expect(f.d.bag.tasks[0].payloadJson.runnerControlledRetirement.stopHash).toBe(f.marker.hash);
    expect((await f.d.store.applyRetention(retention)).terminalTasksDeleted).toBe(1); expect(f.d.bag.controls).toHaveLength(0);
  });
  it.each(["control changed", "marker changed", "checkpoint changed", "unknown pin", "bootstrap dispatched", "extra writer", "missing owner result", "conflicting marker"])("retains %s without deleting the Guest", async fault => {
    const f = bootstrapStopped(), row = f.d.bag.tasks[0], control = f.d.bag.controls[0];
    if (fault === "control changed") control.revision++;
    if (fault === "marker changed") row.payloadJson.runnerControlledBootstrapFailureStop.hash = hash("changed marker");
    if (fault === "checkpoint changed") row.runnerExecutionJson.exitCode = 0;
    if (fault === "unknown pin") row.payloadJson.runnerControlledBootstrapFailureStop.record.plan.pins.bridgeModuleHash = hash("unknown image");
    if (fault === "bootstrap dispatched") row.payloadJson.runnerControlledBootstrapFailureStop.record.initialize.state = "DISPATCHING";
    if (fault === "extra writer") { const proof = row.payloadJson.runnerControlledBootstrapFailureStop.record.bootstrapFailure, pair = JSON.parse(proof.census.stdout);
      pair.samples[1].processes.push({ ...pair.samples[1].processes[0], pid: 99 }); proof.census.stdout = JSON.stringify(pair); }
    if (fault === "missing owner result") delete row.payloadJson.runnerControlledBootstrapFailureStop.record.bootstrapFailure.owner.resultHash;
    if (fault === "conflicting marker") row.payloadJson.runnerControlledStop = null;
    let deletes = 0;
    try { await retireTaskAxSandbox(f.d.db, { deleteTask: async () => { deletes++; }, getTask: async () => undefined }, row.id, cutoff); } catch { /* Failed proof retains. */ }
    expect(deletes).toBe(0); expect(f.d.bag.tasks[0].runnerExecutionJson).not.toBeNull(); expect(f.d.bag.controls).toHaveLength(1);
  });
});
