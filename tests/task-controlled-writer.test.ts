import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitLabClient } from "../packages/gitlab/src/client.ts";
import { Worker } from "../apps/server/src/worker.ts";
import { taskFromRow } from "../apps/server/src/prisma-store.ts";
import { PrismaTaskControlStore, registerTaskControlInitialTurn, claimTaskControlInitialTurn, reduceTaskControl, reduceTaskControlUsage,
  requestTaskControl, dispatchTaskControl, createTaskControlWriterHeadProof,
  taskControlHash as hash, type TaskControlState } from "../apps/server/src/task-control.ts";
import { prepareControlledRuntime, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { assertTaskControlledStop, createTaskControlledStopAttestation, createTaskControlledFailureStopAttestation } from "../apps/server/src/task-controlled-retention.ts";
import { ControlledMrProofError, assertControlledMrWriterRelease, controlledMrFailureReleaseGuard, controlledMrScope, controlledMrStop, controlledMrWriterReleaseGuard,
  createControlledMrPostflight, readControlledMrPostflight } from "../apps/server/src/task-controlled-writer.ts";
import { planAxExecution } from "../packages/runner/src/ax/execution.ts";
import { codexBridgeBindingHash } from "../packages/runner/src/codex-controlled-bridge.ts";
import { releaseAxWorkspaceWriter, axMergeRequestWriterKey } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";
import { createAxTaskControlAvailability } from "../apps/server/src/runtime/ax/task/task-control-availability.ts";
import { registerCliControlRoutes } from "../apps/server/src/http/cli-control.ts";

// Proof checks for the controlled AX MR writer, and the Worker finalization,
// report suppression, release and HTTP availability paths that consume them.

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);
/** Synthetic stop receipts verify the real frozen-domain/Worker boundary. No
 * database, credential, model, actual AX process or business GitLab is used. */
async function fixture(outcome: "completed" | "interrupted" | "failed" = "completed", rejectedTakeover = false) {
  const scope = { kind: "ax-mr-writer" as const, trigger: "SLASH_FIX" as const, projectId: 1, mergeRequestIid: 42,
    headSha: A, generation: 1, sourceProjectId: 2, sourceBranch: "fork-feature", targetBranch: "main" };
  const { plan } = prepareControlledRuntime({ backend: "ax", route: { name: "dedicated-writer", atespace: "test-owned" },
    binding: { taskId: "original-writer", userId: 79, credentialId: "synthetic-credential", provider: "default", model: "gpt-test", modelProvider: "openai", cwd: "/workspace/repositories/owned" },
    executionRoot: "/workspace", executionId: "original-runtime", executable: "/native/codex", executableHash: hash("binary"), sandbox: "danger-full-access",
    pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment"),
      gitProof: { workspaceModuleHash: hash("workspace"), gitExecutableHash: hash("git") } },
    isolationPolicy: syntheticIsolationPolicy("ax", hash("real-creation-fixture")), writeScope: scope });
  const native = { processId: "native-owner", pid: 123, birthTime: hash(syntheticBirth(123)), threadId: "original-thread", model: plan.launch.model,
    modelProvider: plan.launch.modelProvider, cwd: plan.launch.cwd, executableHash: plan.launch.executableHash };
  const fresh = hash("fresh-thread"), key = randomBytes(32);
  const row: any = { id: plan.launch.taskId, dedupeKey: "synthetic-original", status: "RUNNING", agent: "codex", trigger: "SLASH_FIX",
    projectId: 1, projectPath: "target/repo", mergeRequestIid: 42,
    sourceBranch: "fork-feature", targetBranch: "main", sourceProjectId: 2, sourceProjectPath: "fork/repo", issueIid: null, commandJson: { kind: "fix" },
    headSha: A, generation: 1, workspacePath: plan.launch.cwd, triggerActorJson: { username: "original-user", gitlabUserId: 79 }, approvalActorJson: null,
    createdAt: new Date(), runOwner: "original-worker", runClaimUntil: new Date(Date.now() + 60_000),
    runnerExecutionJson: { backend: "ax", phase: "running", revision: 4, execution: plan.execution, processId: native.processId, offsets: { stdout: 0, stderr: 0 } },
    payloadJson: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: plan.launch.credentialId, model: plan.launch.model },
      runnerControlledBackend: { version: 1, taskId: plan.launch.taskId, backend: "ax", kind: "dedicated-task-guest", state: "ready", ref: plan.launch.route,
        receipt: { hash: plan.isolationPolicy.receiptHash } } } };
  let state: TaskControlState | undefined;
  const registration: any = { async $transaction(fn: any) { return fn(registration); }, async $queryRawUnsafe(sql: string) {
    if (sql.includes("AS live")) return [{ live: true }];
    if (sql.includes('FROM "TaskControl"')) return [];
    if (sql.includes('FROM "MergeRequestLifecycle"')) return [{ status: "OPEN", generation: 1, headSha: A }];
    if (sql.includes('FROM "Task"')) return [row];
    throw new Error("unexpected SQL");
  }, async $executeRawUnsafe(_sql: string, ...args: any[]) { state = JSON.parse(args[5]); return 1; } };
  await new PrismaTaskControlStore(registration, key).registerLaunch({ taskId: row.id, runOwner: row.runOwner, launch: plan.launch });
  state = registerTaskControlInitialTurn(state!, { native, freshThreadReceiptHash: fresh, prompt: "original goal" }, key);
  state = claimTaskControlInitialTurn(state, key).state;
  state = reduceTaskControl(state, { kind: "initial_turn_ack", native, bridgeOpId: state.initial!.opId, bridgeBodyHash: state.initial!.bodyHash,
    turnId: "original-auto", receiptHash: hash("start-ack") });
  state.journal = { offset: "999", lastSequence: 1, lastLogCursor: "42", batches: [], turnLogs: [{ turnId: "original-auto", epoch: 0, count: 1, firstCursor: "42", lastCursor: "42" }] };
  state = reduceTaskControlUsage(state, { turnId: "original-auto", epoch: 0, eventId: hash("usage"), journalSequence: 1, model: plan.launch.model,
    threadTotal: { inputTokens: 2, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: 3 } }).state;
  if (outcome !== "completed" || rejectedTakeover) {
    state = requestTaskControl(state, "takeover", { opId: "fenced-takeover", observedEpoch: 0, userId: 79, accessLevel: 30,
      connectionId: "original-cli", text: "PRIVATE_OPERATOR_INPUT" }, key);
    const dispatch = dispatchTaskControl(state, "fenced-takeover", key); state = dispatch.state;
    state = reduceTaskControl(state, { kind: "interrupt_ack", opId: "fenced-takeover", bridgeOpId: dispatch.command.bridgeOpId,
      bridgeBodyHash: dispatch.command.bridgeBodyHash, nativeHash: hash(native), turnId: "original-auto", receiptHash: hash("actual-interrupt-ack") });
  }
  state = reduceTaskControl(state, { kind: "turn_end", nativeHash: hash(native), turnId: "original-auto", epoch: 0, status: outcome, receiptHash: hash("end") });
  state = reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: hash(native), executionId: plan.launch.initialExecutionId,
    requestHash: plan.launch.initialRequestHash, turnId: "original-auto", epoch: 0, turnEndReceiptHash: hash("end"), journalCursor: "999", evidenceHash: hash("census") } });
  if (outcome !== "completed" || rejectedTakeover) state = reduceTaskControl(state, { kind: "reject_fenced_takeover", opId: "fenced-takeover", proof: createTaskControlWriterHeadProof(state, row.runOwner,
    { baseSha: A, finalHeadSha: B, sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("actual-attribution") }) });
  if (outcome === "completed") state = reduceTaskControl(state, { kind: "claim_completion", turnId: "original-auto", epoch: 0, endReceiptHash: hash("end"), quiescenceHash: hash(state.activeTurn!.quiescence), logCursor: "42" });
  const record: ControlledRuntimeRecord = syntheticIsolationRecord({ version: 1, plan, phase: "running", processId: native.processId, ownerPid: 2,
    initialize: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
    threadStart: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.threadStart, kind: "thread-start", state: "ACKNOWLEDGED" } },
    frozen: { daemonBirth: syntheticBirth(124), nativeBirth: syntheticBirth(123), native, freshThread: true, threadStartReceiptHash: fresh } });
  const terminal = outcome === "completed" ? { completionHash: hash(state.completion) } : { failure: { reason: "writer_head_fenced_handoff" as const, hash: hash(state.failure) } };
  const quietFence = { journalCursor: "999", turnEndReceiptHash: hash("end"), turnId: "original-auto", epoch: 0, threadId: native.threadId, nativeBirthHash: native.birthTime };
  const opId = hash({ kind: "shutdown", taskId: row.id, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash, ...terminal, quietFence });
  record.phase = "exited"; record.shutdown = { opId, bodyHash: hash({ version: 1, bindingHash: codexBridgeBindingHash(plan.bridgeLaunch.binding), kind: "shutdown", opId, quietFence, ...(terminal.failure?{failure:terminal.failure}:{}) }),
    ...terminal, quietFence, state: "CONFIRMED", receipt: { nativeExitHash: hash("native-exit"), acknowledgementHash: hash("stop-ack"), journalCursor: "2000", postCensusHash: hash("post-census"),
      owner: { processId: native.processId, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash, exitCode: 0, resultHash: hash("result"), offsets: { stdout: 42, stderr: 0 } } } };
  if (outcome === "completed") row.payloadJson.runnerControlledStop = createTaskControlledStopAttestation(row.id, state, record);
  else row.payloadJson.runnerControlledFailureStop = createTaskControlledFailureStopAttestation(row.id, state, record);
  row.runnerExecutionJson = { backend: "ax", phase: "exited", exitCode: 0, revision: 9, processId: "actual-postflight-owner", offsets: { stdout: 0, stderr: 0 },
    execution: planAxExecution({ name: plan.launch.route.name, atespace: plan.launch.route.atespace! }, { executionId: "actual-postflight", workspace: "/workspace/state", cwd: plan.launch.cwd,
      command: ["node", "/opt/ci-agent/ax-workspace.mjs"], prompt: "synthetic-postflight" }).execution };
  if (outcome !== "completed") row.runnerExecutionJson = { backend: "ax", phase: "exited", exitCode: 0, revision: 9,
    processId: record.processId, offsets: record.shutdown!.receipt!.owner.offsets, execution: plan.execution, controlledRuntime: record };
  const local = { baseSha: A, finalHeadSha: B, sourceProjectId: 2, sourceBranch: "fork-feature", attributionHash: hash("actual-attribution") };
  const lifecycle: any = { status: "OPEN", generation: 1, headSha: B };
  const mr: any = { iid: 42, project_id: 1, target_project_id: 1, source_project_id: 2, source_branch: "fork-feature", target_branch: "main", state: "opened", sha: B, diff_refs: { head_sha: B } };
  const branch: any = { name: "fork-feature", can_push: true, commit: { id: B } };
  const worker: any = Object.create(Worker.prototype);
  worker.config = { gitlabUrl: "https://synthetic.invalid" };
  worker.store = { getTask: vi.fn(async () => taskFromRow(row)), getMergeRequestLifecycle: vi.fn(async () => lifecycle),
    updateTaskIfStatusAndRunOwner: vi.fn(async (_id, status, owner, patch) => {
      if (row.status !== status || row.runOwner !== owner) return undefined;
      Object.assign(row, patch); return taskFromRow(row);
    }) };
  worker.preparation = { ax: { finishWorkspaceWriter: vi.fn(async () => undefined), controlled: { store: { get: vi.fn(async () => structuredClone(state)) } } } };
  worker.cleanupTerminalBrowserResources = vi.fn();
  vi.spyOn(worker, "resolveFinalActorWriteAuthForTask").mockResolvedValue({ ok: true, token: "synthetic-oauth-only" });
  vi.spyOn(GitLabClient.prototype, "getMergeRequest").mockImplementation(async () => structuredClone(mr));
  vi.spyOn(GitLabClient.prototype, "getRepositoryBranch").mockImplementation(async () => structuredClone(branch));
  let nativeHeld = false, controlRevision = state.revision;
  const sql: string[] = [];
  const tx: any = { async $queryRaw(query: { sql: string; values: unknown[] }) {
    sql.push(query.sql);
    // main judges leases on the database clock (databaseClock); answer it like PostgreSQL would.
    if (query.sql.includes("clock_timestamp() AS now")) return [{ now: new Date() }];
    if (query.sql.includes('FROM "TaskControl"')) return [{ revision: controlRevision, epoch: state!.epoch, mode: state!.mode, bindingHash: state!.bindingHash, stateJson: structuredClone(state) }];
    if (query.sql.includes('FROM "MergeRequestLifecycle"')) return [lifecycle];
    if (query.sql.includes('FROM "Task"')) {
      const live = row.status === "RUNNING" && row.runOwner === query.values[1] && row.runClaimUntil > new Date();
      return query.sql.includes("AS live") ? [{ live }] : live ? [{ id: row.id }] : [];
    }
    throw new Error("unexpected postflight SQL");
  }, task: { findUnique: vi.fn(async () => structuredClone(row)), updateMany: vi.fn(async ({ data }: any) => {
    if (data.payloadJson !== undefined) row.payloadJson = data.payloadJson; return { count: 1 };
  }) }, axCredentialReservation: { findFirst: vi.fn(async () => nativeHeld ? { key: "synthetic-native" } : undefined) } };
  worker.preparation.ax.db = { async $queryRaw(query: { sql: string }) {
    if (query.sql.includes("clock_timestamp() AS now")) return [{ now: new Date() }];
    throw new Error("unexpected database query outside a transaction");
  }, async $transaction(fn: any) {
    const before = structuredClone(row);
    try { return await fn(tx); } catch (error) { Object.assign(row, before); throw error; }
  } };
  return { row, task: () => taskFromRow(row), state, local, scope, lifecycle, mr, branch, worker, tx, sql,
    holdNative: () => { nativeHeld = true; }, changeRevision: () => { controlRevision++; } };
}
afterEach(() => vi.restoreAllMocks());

describe("controlled AX MR writer proofs", () => {
  it.each(["before-stop", "EOF-unknown", "confirmed-stop", "postflight", "postflight-running"])("reads only its durable rejection during the actual RUNNING %s window", async window => {
    const f = await fixture(window.startsWith("postflight") ? "completed" : "interrupted", true);
    const checkpoint = f.row.runnerExecutionJson;
    if (["before-stop", "EOF-unknown"].includes(window)) {
      checkpoint.phase = "running"; delete checkpoint.exitCode; checkpoint.controlledRuntime.phase = "running";
      if (window === "before-stop") delete checkpoint.controlledRuntime.shutdown;
      else { checkpoint.controlledRuntime.shutdown.state = "UNKNOWN"; delete checkpoint.controlledRuntime.shutdown.receipt; }
      delete f.row.payloadJson.runnerControlledFailureStop;
    }
    if (window === "postflight-running") { checkpoint.phase = "running"; delete checkpoint.exitCode; }
    const getProcess = vi.fn(), request = vi.fn(), available = createAxTaskControlAvailability({ getProcess } as any), app = Fastify();
    registerCliControlRoutes(app, { store: { get: async () => f.state, request }, getTask: async () => f.task(),
      authorizeControl: async () => ({ scope: "task:control", taskId: f.row.id, userId: 79, accessLevel: 30 }), available });
    const before = JSON.stringify({ task: f.row, state: f.state });
    try {
      const response = await app.inject(`/api/tasks/${f.row.id}/control/operations/fenced-takeover`);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ taskId: f.row.id, opId: "fenced-takeover", operation: { kind: "takeover", phase: "REJECTED", epoch: 1 } });
      expect(JSON.stringify({ task: f.row, state: f.state })).toBe(before); expect(request).not.toHaveBeenCalled(); expect(getProcess).not.toHaveBeenCalled();
      expect(await available(f.task(), f.state, "approve", "fenced-takeover")).toBe(false);
      expect(await available(f.task(), f.state, "write", "fenced-takeover")).toBe(false);
      expect((await app.inject({ url: `/api/tasks/${f.row.id}/control`, headers: { "x-ci-agent-connection-id": "original-cli" } })).statusCode).toBe(409);
      expect(getProcess).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each(["full-state", "launch", "native", "early-pair", "backend-receipt", "actor", "provider", "task-binding", "UNKNOWN-intent"])("does not expose a RUNNING rejection after %s drift", async fault => {
    const f = await fixture("interrupted"), checkpoint = f.row.runnerExecutionJson;
    checkpoint.phase = "running"; delete checkpoint.exitCode; checkpoint.controlledRuntime.phase = "running";
    delete checkpoint.controlledRuntime.shutdown; delete f.row.payloadJson.runnerControlledFailureStop;
    if (fault === "full-state") {
      const rejection = f.state.operations[0]!.rejection;
      if (rejection?.reason !== "original_auto_head_advanced") throw new Error("missing fixture writer rejection");
      rejection.proof.hash = hash("forged-rejection");
    }
    if (fault === "launch") checkpoint.controlledRuntime.plan.launch.model = "another-model";
    if (fault === "native") checkpoint.controlledRuntime.frozen.native.pid++;
    if (fault === "early-pair") delete checkpoint.controlledRuntime.plan.pins.gitProof;
    if (fault === "backend-receipt") f.row.payloadJson.runnerControlledBackend.receipt.hash = hash("another-creation");
    if (fault === "actor") f.row.triggerActorJson.gitlabUserId = 80;
    if (fault === "provider") f.row.payloadJson.providerResolved.actual = "custom";
    if (fault === "task-binding") f.row.headSha = C;
    if (fault === "UNKNOWN-intent") f.state.operations[0]!.phase = "UNKNOWN";
    const getProcess = vi.fn(), request = vi.fn(), app = Fastify();
    registerCliControlRoutes(app, { store: { get: async () => f.state, request }, getTask: async () => f.task(),
      authorizeControl: async () => ({ scope: "task:control", taskId: f.row.id, userId: 79, accessLevel: 30 }),
      available: createAxTaskControlAvailability({ getProcess } as any) });
    try {
      expect((await app.inject(`/api/tasks/${f.row.id}/control/operations/fenced-takeover`)).statusCode).toBe(fault === "actor" ? 403 : 409);
      expect(request).not.toHaveBeenCalled(); expect(getProcess).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each(["completed", "interrupted", "failed"] as const)("reads the exact durable rejected takeover through actual HTTP availability after %s EXIT0", async outcome => {
    const f = await fixture(outcome, true); f.row.status = outcome === "completed" ? "COMPLETED" : "FAILED";
    delete f.row.runOwner; delete f.row.runClaimUntil;
    const getProcess = vi.fn(async () => { throw new Error("original native owner is absent"); });
    const available = createAxTaskControlAvailability({ getProcess } as any), request = vi.fn();
    const app = Fastify(); registerCliControlRoutes(app, { store: { get: async () => f.state, request },
      getTask: async () => f.task(), authorizeControl: async () => ({ scope: "task:control", taskId: f.row.id, userId: 79, accessLevel: 30 }), available });
    try {
      const response = await app.inject(`/api/tasks/${f.row.id}/control/operations/fenced-takeover`);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ taskId: f.row.id, opId: "fenced-takeover", operation: { kind: "takeover", phase: "REJECTED", epoch: 1 } });
      for (const secret of ["PRIVATE_OPERATOR_INPUT", "original-thread", "original-cli", "synthetic-credential", f.scope.sourceBranch]) expect(response.body).not.toContain(secret);
      expect((await app.inject({ url: `/api/tasks/${f.row.id}/control`, headers: { "x-ci-agent-connection-id": "original-cli" } })).statusCode).toBe(409);
      expect((await app.inject(`/api/tasks/${f.row.id}/control/operations/unknown-operation`)).statusCode).toBe(409);
      expect(await available(f.task(), f.state, "approve", "fenced-takeover")).toBe(false);
      expect(await available(f.task(), f.state, "write", "fenced-takeover")).toBe(false);
      expect((await app.inject({ method: "POST", url: `/api/tasks/${f.row.id}/control`, payload: { kind: "input", opId: "new-input",
        observedEpoch: 1, connectionId: "original-cli", text: "PRIVATE_NEW_INPUT" } })).statusCode).toBe(409);
      expect(request).not.toHaveBeenCalled(); expect(getProcess).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each(["non-rejected", "actor", "credential", "task-binding", "stop-marker", "route", "unknown-exit", "unauthorized"])("cannot read a durable rejection after %s drift through the real HTTP predicate", async fault => {
    const f = await fixture("interrupted"); f.row.status = "FAILED"; delete f.row.runOwner; delete f.row.runClaimUntil;
    if (fault === "non-rejected") f.state.operations[0]!.phase = "UNKNOWN";
    if (fault === "actor") f.row.triggerActorJson.gitlabUserId = 80;
    if (fault === "credential") f.row.payloadJson.providerResolved.credentialId = "other-credential";
    if (fault === "task-binding") f.row.headSha = C;
    if (fault === "stop-marker") f.row.payloadJson.runnerControlledFailureStop.hash = hash("forged-stop");
    if (fault === "route") f.row.runnerExecutionJson.execution.task.name = "another-task";
    if (fault === "unknown-exit") { f.row.runnerExecutionJson.phase = "unconfirmed"; delete f.row.runnerExecutionJson.exitCode; }
    const getProcess = vi.fn(), request = vi.fn(), app = Fastify();
    registerCliControlRoutes(app, { store: { get: async () => f.state, request }, getTask: async () => f.task(),
      authorizeControl: async () => fault === "unauthorized" ? undefined : { scope: "task:control", taskId: f.row.id, userId: 79, accessLevel: 30 },
      available: createAxTaskControlAvailability({ getProcess } as any) });
    try {
      const response = await app.inject(`/api/tasks/${f.row.id}/control/operations/fenced-takeover`);
      expect(response.statusCode).toBe(fault === "actor" ? 403 : fault === "unauthorized" ? 401 : 409);
      expect(response.body).not.toContain("PRIVATE_OPERATOR_INPUT"); expect(request).not.toHaveBeenCalled(); expect(getProcess).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each(["interrupted", "failed"] as const)("only releases a %s fenced handoff after its distinct actual EOF stop and retains truthful failure accounting", async outcome => {
    const f = await fixture(outcome), guard = controlledMrFailureReleaseGuard(f.task(), f.state);
    const claim = { key: axMergeRequestWriterKey(1, 42), taskId: f.row.id, runOwner: f.row.runOwner,
      attemptId: f.row.runnerExecutionJson.execution.executionId, token: "synthetic-owned", mrWriter: true as const };
    f.tx.axCredentialReservation.findUnique = vi.fn(async () => ({ ...claim, executionJson: f.row.runnerExecutionJson.execution }));
    f.tx.axCredentialReservation.delete = vi.fn();
    await releaseAxWorkspaceWriter(f.worker.preparation.ax.db, claim, guard);
    expect(f.tx.axCredentialReservation.delete).toHaveBeenCalledOnce(); expect(f.state.completion).toBeUndefined();
    expect(f.row.payloadJson.runnerControlledStop).toBeUndefined(); expect(f.state.usage!.threadTotal.totalTokens).toBe(3);
    expect(JSON.stringify(f.row.payloadJson.runnerControlledFailureStop)).not.toContain("PRIVATE_OPERATOR_INPUT");
    f.row.status = "FAILED";
    expect(() => assertTaskControlledStop(f.task(), { taskId: f.row.id, revision: f.state.revision, epoch: f.state.epoch,
      mode: f.state.mode, bindingHash: f.state.bindingHash, stateJson: f.state })).not.toThrow();
  });

  it.each(["unknown-stop", "missing-ACK", "external-C", "generation", "control-changed", "running-native", "old-owner"])("does not release a failure writer with %s evidence", async fault => {
    const f = await fixture("interrupted"), guard = controlledMrFailureReleaseGuard(f.task(), f.state);
    const claim = { key: axMergeRequestWriterKey(1, 42), taskId: f.row.id, runOwner: f.row.runOwner,
      attemptId: f.row.runnerExecutionJson.execution.executionId, token: "synthetic-owned", mrWriter: true as const };
    f.tx.axCredentialReservation.delete = vi.fn();
    if (fault === "unknown-stop") f.row.payloadJson.runnerControlledFailureStop.record.shutdown.state = "UNKNOWN";
    if (fault === "missing-ACK") delete f.row.payloadJson.runnerControlledFailureStop.record.shutdown.receipt;
    if (fault === "external-C") f.lifecycle.headSha = C;
    if (fault === "generation") f.lifecycle.generation++;
    if (fault === "control-changed") f.changeRevision();
    if (fault === "running-native") f.row.runnerExecutionJson.phase = "running";
    if (fault === "old-owner") f.row.runOwner = "replacement";
    await expect(releaseAxWorkspaceWriter(f.worker.preparation.ax.db, claim, guard)).rejects.toThrow();
    expect(f.tx.axCredentialReservation.delete).not.toHaveBeenCalled();
  });

  it("binds trusted fork source facts and final B without modifying original A or claiming a pusher", async () => {
    const f = await fixture();
    expect(controlledMrScope(f.task(), f.mr, f.branch, B, f.scope)).toEqual(f.scope);
    const marker = createControlledMrPostflight(f.task(), f.state, f.local);
    f.row.payloadJson.runnerControlledMrPostflight = marker;
    expect(readControlledMrPostflight(f.task(), f.state)).toEqual(marker);
    await f.worker.finalizeStandaloneMergeRequestFixTask(f.task(), { status: "COMPLETED", completedAt: new Date().toISOString() }, f.row.runOwner);
    expect(f.row).toMatchObject({ status: "COMPLETED", headSha: A, reportableHeadSha: B, reportableGeneration: 1 });
    expect(await f.worker.mergeRequestReportSuppressionReason(f.task())).toBeUndefined();
    expect(GitLabClient.prototype.getRepositoryBranch).toHaveBeenCalledWith(2, "fork-feature");
    f.lifecycle.headSha = A; // An installation without push-review webhooks.
    expect(await f.worker.mergeRequestReportSuppressionReason(f.task())).toBeUndefined();
  });

  it("binds trusted fork source facts and final B without modifying original A", async () => {
    const f = await fixture();
    expect(controlledMrScope(f.task(), f.mr, f.branch, B, f.scope)).toEqual(f.scope);
    const marker = createControlledMrPostflight(f.task(), f.state, f.local);
    expect(marker).toMatchObject({ taskId: f.row.id, finalHeadSha: B, scope: { headSha: A } });
    f.row.payloadJson.runnerControlledMrPostflight = marker;
    expect(readControlledMrPostflight(f.task(), f.state)).toEqual(marker);
    expect(f.task().headSha).toBe(A);
  });

  it.each(["unknown-source", "target-instead-of-fork", "source-branch", "target-branch", "source-permission", "external-head", "inconsistent-diff", "closed", "frozen-scope"])("refuses authenticated %s source facts", async fault => {
    const f = await fixture();
    let frozen = f.scope;
    if (fault === "unknown-source") delete f.mr.source_project_id;
    if (fault === "target-instead-of-fork") f.mr.source_project_id = 1;
    if (fault === "source-branch") f.mr.source_branch = "other";
    if (fault === "target-branch") f.mr.target_branch = "other";
    if (fault === "source-permission") f.branch.can_push = false;
    if (fault === "external-head") f.branch.commit.id = C;
    if (fault === "inconsistent-diff") f.mr.diff_refs.head_sha = C;
    if (fault === "closed") f.mr.state = "closed";
    if (fault === "frozen-scope") frozen = { ...f.scope, sourceBranch: "frozen-elsewhere" };
    expect(() => controlledMrScope(f.task(), f.mr, f.branch, B, frozen)).toThrow();
  });

  it.each(["missing-stop", "unknown-stop", "native-binding", "actor", "credential", "model", "original-head", "generation", "source", "initial-cp", "running-cp", "failed-cp", "route", "wrong-base", "read-trigger"])("never certifies a %s result", async fault => {
    const f = await fixture();
    if (fault === "missing-stop") delete f.row.payloadJson.runnerControlledStop;
    if (fault === "unknown-stop") f.row.payloadJson.runnerControlledStop.record.shutdown.state = "UNKNOWN";
    if (fault === "native-binding") f.state.native!.birthTime = hash("replacement");
    if (fault === "actor") f.row.triggerActorJson.gitlabUserId++;
    if (fault === "credential") f.row.payloadJson.providerResolved.credentialId = "other";
    if (fault === "model") f.row.payloadJson.providerResolved.model = "other";
    if (fault === "original-head") f.row.headSha = B;
    if (fault === "generation") f.row.generation++;
    if (fault === "source") f.row.sourceProjectId = 1;
    if (fault === "initial-cp") f.row.runnerExecutionJson.execution = f.row.payloadJson.runnerControlledStop.record.plan.execution;
    if (fault === "running-cp") f.row.runnerExecutionJson.phase = "running";
    if (fault === "failed-cp") f.row.runnerExecutionJson.exitCode = 1;
    if (fault === "route") f.row.runnerExecutionJson.execution.task.name = "other";
    if (fault === "wrong-base") f.local.baseSha = C;
    if (fault === "read-trigger") f.row.trigger = "MR_FIX_PLAN";
    expect(() => createControlledMrPostflight(f.task(), f.state, f.local)).toThrow();
  });

  it.each(["external-C", "closed", "generation", "permission", "proof", "report-head", "read-trigger"])("rechecks %s before report/retry and suppresses stale output", async fault => {
    const f = await fixture(); f.row.payloadJson.runnerControlledMrPostflight = createControlledMrPostflight(f.task(), f.state, f.local);
    f.row.status = "COMPLETED"; f.row.reportableHeadSha = B; f.row.reportableGeneration = 1;
    if (fault === "external-C") { f.mr.sha = C; f.mr.diff_refs.head_sha = C; f.branch.commit.id = C; }
    if (fault === "closed") f.lifecycle.status = "CLOSED";
    if (fault === "generation") f.lifecycle.generation++;
    if (fault === "permission") f.branch.can_push = false;
    if (fault === "proof") f.row.payloadJson.runnerControlledMrPostflight.attributionHash = hash("changed");
    if (fault === "report-head") f.row.reportableHeadSha = A;
    if (fault === "read-trigger") f.row.trigger = "MR_FIX_PLAN";
    expect(await f.worker.mergeRequestReportSuppressionReason(f.task())).toBeTypeOf("string");
  });

  it("does not convert a temporary GitLab read outage into permanent proof or suppression", async () => {
    const f = await fixture(); f.row.payloadJson.runnerControlledMrPostflight = createControlledMrPostflight(f.task(), f.state, f.local);
    f.row.status = "COMPLETED"; f.row.reportableHeadSha = B; f.row.reportableGeneration = 1;
    vi.mocked(GitLabClient.prototype.getRepositoryBranch).mockRejectedValueOnce(new TypeError("synthetic fetch unavailable"));
    await expect(f.worker.mergeRequestReportSuppressionReason(f.task())).rejects.toThrow("synthetic fetch unavailable");
  });

  it("does not backfill scope from a legacy launch or fall through if a scoped aggregate was lost", async () => {
    const f = await fixture();
    delete f.state.launch.writeScope;
    delete f.row.payloadJson.runnerControlledStop;
    expect(await f.worker.controlledMrWriterState(f.task())).toBeUndefined();
    f.row.payloadJson.runnerControlledMrPostflight = null;
    await expect(f.worker.controlledMrWriterState(f.task())).rejects.toThrow("lost its frozen launch scope");
  });

  it("atomically merges an idempotent postflight proof into the latest payload under Task/Control/lifecycle locks", async () => {
    const f = await fixture(); f.row.payloadJson.concurrent = "preserve-other-worker-metadata";
    await f.worker.persistControlledMrPostflight(f.row.id, f.row.runOwner, f.state, f.local);
    const marker = f.row.payloadJson.runnerControlledMrPostflight;
    expect(readControlledMrPostflight(f.task(), f.state)).toEqual(marker);
    expect(f.row.payloadJson.concurrent).toBe("preserve-other-worker-metadata");
    expect(f.sql.join("\n")).toContain('"runClaimUntil" > clock_timestamp() FOR UPDATE');
    expect(f.sql.join("\n")).toContain('FROM "TaskControl"'); expect(f.sql.join("\n")).toContain("FOR SHARE");
    expect(f.tx.axCredentialReservation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ taskId: f.row.id }) }));
    await f.worker.persistControlledMrPostflight(f.row.id, f.row.runOwner, f.state, f.local);
    expect(f.row.payloadJson.runnerControlledMrPostflight).toEqual(marker); expect(f.row.headSha).toBe(A);
  });

  it.each(["old-owner", "expired", "generation", "closed", "native-held", "control-revision", "external-C", "running-postflight", "checkpoint-route"])("does not persist proof after %s changes", async fault => {
    const f = await fixture(), owner = f.row.runOwner;
    if (fault === "old-owner") f.row.runOwner = "replacement";
    if (fault === "expired") f.row.runClaimUntil = new Date(0);
    if (fault === "generation") f.lifecycle.generation++;
    if (fault === "closed") f.lifecycle.status = "CLOSED";
    if (fault === "native-held") f.holdNative();
    if (fault === "control-revision") f.changeRevision();
    if (fault === "external-C") f.branch.commit.id = C;
    if (fault === "running-postflight") f.row.runnerExecutionJson.phase = "running";
    if (fault === "checkpoint-route") f.row.runnerExecutionJson.execution.task.name = "replacement";
    await expect(f.worker.persistControlledMrPostflight(f.row.id, owner, f.state, f.local)).rejects.toThrow();
    expect(f.row.payloadJson.runnerControlledMrPostflight).toBeUndefined(); expect(f.tx.task.updateMany).not.toHaveBeenCalled();
  });

  it("rechecks the actual DB-clock claim after authenticated remote observation", async () => {
    const f = await fixture();
    vi.mocked(GitLabClient.prototype.getRepositoryBranch).mockImplementationOnce(async () => {
      f.row.runClaimUntil = new Date(0); return f.branch;
    });
    await expect(f.worker.persistControlledMrPostflight(f.row.id, f.row.runOwner, f.state, f.local)).rejects.toThrow("lost the original Task claim");
    expect(f.tx.task.updateMany).not.toHaveBeenCalled(); expect(f.row.payloadJson.runnerControlledMrPostflight).toBeUndefined();
  });

  it.each(["generation", "control-state", "checkpoint"])("rejects a %s race after the trusted release precheck", async fault => {
    const f = await fixture(), guard = controlledMrWriterReleaseGuard(f.task(), f.state, f.local);
    const claim = { key: axMergeRequestWriterKey(1, 42), taskId: f.row.id, runOwner: f.row.runOwner,
      attemptId: f.row.runnerExecutionJson.execution.executionId, token: "synthetic-owned", mrWriter: true as const };
    f.tx.axCredentialReservation.findUnique = vi.fn(async () => ({ ...claim, executionJson: f.row.runnerExecutionJson.execution }));
    f.tx.axCredentialReservation.delete = vi.fn();
    if (fault === "generation") f.lifecycle.generation++;
    if (fault === "control-state") f.changeRevision();
    if (fault === "checkpoint") f.row.runnerExecutionJson.revision++;
    await expect(releaseAxWorkspaceWriter(f.worker.preparation.ax.db, claim, guard)).rejects.toThrow();
    expect(f.tx.axCredentialReservation.delete).not.toHaveBeenCalled();
    expect(f.sql.some((sql: string) => sql.includes('FROM "TaskControl"') && sql.includes("FOR UPDATE"))).toBe(true);
  });

  it("releases the exact guarded writer and preserves the legacy release path without control queries", async () => {
    const f = await fixture(), guard = controlledMrWriterReleaseGuard(f.task(), f.state, f.local);
    const claim = { key: axMergeRequestWriterKey(1, 42), taskId: f.row.id, runOwner: f.row.runOwner,
      attemptId: f.row.runnerExecutionJson.execution.executionId, token: "synthetic-owned", mrWriter: true as const };
    f.tx.axCredentialReservation.findUnique = vi.fn(async () => ({ ...claim, executionJson: f.row.runnerExecutionJson.execution }));
    f.tx.axCredentialReservation.delete = vi.fn();
    await releaseAxWorkspaceWriter(f.worker.preparation.ax.db, claim, guard);
    expect(f.tx.axCredentialReservation.delete).toHaveBeenCalledOnce();
    expect(f.sql.join("\n")).toContain("FOR SHARE NOWAIT");
    f.sql.length = 0;
    await releaseAxWorkspaceWriter(f.worker.preparation.ax.db, claim);
    expect(f.tx.axCredentialReservation.delete).toHaveBeenCalledTimes(2);
    // main judges the Task lease on the database clock (lockedTask -> databaseClock);
    // those reads are not control queries, so only they may remain.
    expect(f.sql.filter((sql: string) => !sql.includes("clock_timestamp() AS now"))).toEqual([]);
  });

  it("reads authenticated GitLab outside locked transactions and refuses a checkpoint change during the read", async () => {
    const f = await fixture(); let locked = false;
    const originalTransaction = f.worker.preparation.ax.db.$transaction;
    f.worker.preparation.ax.db.$transaction = async (...args: any[]) => {
      locked = true; try { return await originalTransaction(...args); } finally { locked = false; }
    };
    vi.mocked(GitLabClient.prototype.getRepositoryBranch).mockImplementationOnce(async () => {
      expect(locked).toBe(false); f.row.runnerExecutionJson.revision++; return f.branch;
    });
    await expect(f.worker.persistControlledMrPostflight(f.row.id, f.row.runOwner, f.state, f.local)).rejects.toThrow();
    expect(f.row.payloadJson.runnerControlledMrPostflight).toBeUndefined();
  });

  it("releases only a confirmed stopped writer on a definite external C failure, leaving no report proof", async () => {
    const f = await fixture(); f.branch.commit.id = C;
    const release = f.worker.preparation.ax.finishWorkspaceWriter;
    await expect(f.worker.confirmControlledMrPostflight(f.task(), f.row.runOwner, f.state, f.local)).rejects.toBeInstanceOf(ControlledMrProofError);
    expect(release).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith({
      taskId: f.row.id, runOwner: f.row.runOwner, controlledMr: expect.objectContaining({ local: f.local }),
    });
    expect(f.row.payloadJson.runnerControlledMrPostflight).toBeUndefined();
    expect(f.row.headSha).toBe(A); expect(f.row.status).toBe("RUNNING"); // Original Worker failure finalization follows this rejection.
  });

  it.each(["temporary-read", "database-unknown", "running-cp", "stop-unknown", "old-owner", "generation"])("keeps the writer held for %s rather than releasing an uncertain result", async fault => {
    const f = await fixture(), owner = f.row.runOwner;
    const release = f.worker.preparation.ax.finishWorkspaceWriter;
    if (fault === "temporary-read") vi.mocked(GitLabClient.prototype.getRepositoryBranch).mockRejectedValueOnce(new TypeError("synthetic read unavailable"));
    if (fault === "database-unknown") f.worker.preparation.ax.db.$transaction = vi.fn(async () => { throw new Error("synthetic database response unknown"); });
    if (fault === "running-cp") f.row.runnerExecutionJson.phase = "running";
    if (fault === "stop-unknown") f.row.payloadJson.runnerControlledStop.record.shutdown.state = "UNKNOWN";
    if (fault === "old-owner") f.row.runOwner = "replacement";
    if (fault === "generation") f.lifecycle.generation++;
    await expect(f.worker.confirmControlledMrPostflight(f.task(), owner, f.state, f.local)).rejects.toThrow();
    expect(release).not.toHaveBeenCalled(); expect(f.row.payloadJson.runnerControlledMrPostflight).toBeUndefined();
  });

  it("preserves Compose/default standalone reporting without a control query", async () => {
    const f = await fixture(), get = f.worker.preparation.ax.controlled.store.get;
    delete f.worker.preparation.ax;
    expect(await f.worker.mergeRequestReportSuppressionReason(f.task())).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(() => controlledMrStop(f.task(), f.state)).not.toThrow();
  });

  it.each(["base", "source-project", "source-branch", "final-head", "attribution"])("refuses a local postflight with a different %s", async fault => {
    const f = await fixture(), local = { ...f.local };
    if (fault === "base") local.baseSha = C;
    if (fault === "source-project") local.sourceProjectId = 1;
    if (fault === "source-branch") local.sourceBranch = "other";
    if (fault === "final-head") local.finalHeadSha = "not-a-sha";
    if (fault === "attribution") local.attributionHash = "short";
    expect(() => createControlledMrPostflight(f.task(), f.state, local)).toThrow();
  });

  it.each(["failed-exit", "initial-execution", "other-route", "controlled-runtime"])("refuses a postflight from the %s checkpoint", async fault => {
    const f = await fixture();
    if (fault === "failed-exit") f.row.runnerExecutionJson.exitCode = 1;
    if (fault === "initial-execution") f.row.runnerExecutionJson.execution.executionId = f.state.launch.initialExecutionId;
    if (fault === "other-route") f.row.runnerExecutionJson.execution.task = { ...f.row.runnerExecutionJson.execution.task, name: "other-guest" };
    if (fault === "controlled-runtime") f.row.runnerExecutionJson.controlledRuntime = null;
    expect(() => createControlledMrPostflight(f.task(), f.state, f.local)).toThrow();
  });

  it("rejects a tampered saved postflight and a missing or changed normal stop", async () => {
    const f = await fixture();
    f.row.payloadJson.runnerControlledMrPostflight = { ...createControlledMrPostflight(f.task(), f.state, f.local), finalHeadSha: C };
    expect(() => readControlledMrPostflight(f.task(), f.state)).toThrow();
    const stop = f.row.payloadJson.runnerControlledStop;
    f.row.payloadJson.runnerControlledStop = { ...stop, hash: hash("changed stop") };
    expect(() => controlledMrStop(f.task(), f.state)).toThrow();
    delete f.row.payloadJson.runnerControlledStop;
    expect(() => controlledMrStop(f.task(), f.state)).toThrow();
  });

  it("releases the writer only with the exact guard for the same state and checkpoint", async () => {
    const f = await fixture();
    const guard = controlledMrWriterReleaseGuard(f.task(), f.state, f.local);
    if (guard.kind) throw new Error("expected a normal writer release guard");
    expect(guard).toMatchObject({ generation: 1, local: f.local });
    expect(() => assertControlledMrWriterRelease(f.task(), f.state, guard)).not.toThrow();
    expect(() => assertControlledMrWriterRelease(f.task(), f.state, { ...guard, generation: 2 })).toThrow();
    expect(() => assertControlledMrWriterRelease(f.task(), f.state, { ...guard, checkpointHash: hash("other checkpoint") })).toThrow();
    // The guard re-derives the proof from the local facts it carries: a base other than original A is refused.
    expect(() => assertControlledMrWriterRelease(f.task(), f.state, { ...guard, local: { ...f.local, baseSha: C } })).toThrow();
    f.row.runnerExecutionJson.revision++;
    expect(() => assertControlledMrWriterRelease(f.task(), f.state, guard)).toThrow();
    // A normal completion is not a fenced handoff failure.
    expect(() => controlledMrFailureReleaseGuard(f.task(), f.state)).toThrow();
  });

  it.each(["interrupted", "failed"] as const)("releases a %s fenced handoff only with its confirmed failure stop", async outcome => {
    const f = await fixture(outcome);
    const guard = controlledMrFailureReleaseGuard(f.task(), f.state);
    expect(guard).toMatchObject({ kind: "handoff-failure", generation: 1, finalHeadSha: B });
    if (guard.kind !== "handoff-failure") throw new Error("expected a handoff failure guard");
    expect(() => assertControlledMrWriterRelease(f.task(), f.state, guard)).not.toThrow();
    expect(() => assertControlledMrWriterRelease(f.task(), f.state, { ...guard, finalHeadSha: C })).toThrow();
    expect(() => controlledMrStop(f.task(), f.state)).toThrow();
    expect(JSON.stringify(f.row.payloadJson.runnerControlledFailureStop)).not.toContain("PRIVATE_OPERATOR_INPUT");
    f.row.status = "FAILED";
    expect(() => assertTaskControlledStop(f.task(), { taskId: f.row.id, revision: f.state.revision, epoch: f.state.epoch,
      mode: f.state.mode, bindingHash: f.state.bindingHash, stateJson: f.state })).not.toThrow();
    f.row.runnerExecutionJson.exitCode = 1;
    expect(() => controlledMrFailureReleaseGuard(f.task(), f.state)).toThrow();
  });

  it.each(["unknown-stop", "missing-ACK"])("does not issue a failure release guard with %s evidence", async fault => {
    const f = await fixture("interrupted");
    if (fault === "unknown-stop") f.row.payloadJson.runnerControlledFailureStop.record.shutdown.state = "UNKNOWN";
    if (fault === "missing-ACK") delete f.row.payloadJson.runnerControlledFailureStop.record.shutdown.receipt;
    expect(() => controlledMrFailureReleaseGuard(f.task(), f.state)).toThrow();
  });
});
