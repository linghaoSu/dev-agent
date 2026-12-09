import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import type { AxControlledAgentInput } from "../apps/server/src/runtime/ax/execution/ax-task-controlled-agent.ts";
import { runTaskAxControlledAgent } from "../apps/server/src/runtime/ax/execution/ax-task-controlled-agent.ts";
import { runTaskAxNativeAgent, taskAxAgentExecutionId, cleanupTaskAxNativeAgent } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { axNativeCredentialKey, axMergeRequestWriterKey } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { taskControlHash as hash, createTaskControl, reduceTaskControl, registerTaskControlInitialTurn,
  claimTaskControlInitialTurn, reduceTaskControlUsage, requestTaskControl, dispatchTaskControl, createTaskControlWriterHeadProof,
  PrismaTaskControlStore, type TaskControlState } from "../apps/server/src/task-control.ts";
import { assertControlledMrWriterRelease } from "../apps/server/src/task-controlled-writer.ts";
import { assertControlledRuntimeTransition, prepareControlledRuntime, type ControlledRuntimePlan, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { codexBridgeBindingHash } from "../packages/runner/src/codex-controlled-bridge.ts";
import { syntheticBootstrapFailureRecord } from "./helpers/controlled-bootstrap-failure.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { createTaskControlledBootstrapFailureStopAttestation } from "../apps/server/src/task-controlled-retention.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";
import { controlledAxExecutionKey } from "../apps/server/src/runtime/native-credential-key.ts";
import { codexChatGptOAuthGatewayOverrides, codexChatGptOAuthModelProvider } from "../apps/server/src/agents/codex/gateway-options.ts";

const h = vi.hoisted(() => ({ events: [] as string[], task: undefined as any, state: undefined as any, record: undefined as any,
  rows: new Map<string, any>(), factory: undefined as any, worker: vi.fn(), actualWorker: undefined as any,
  completeAfter: 1, loops: 0, unknown: false, stopPending: false, syncUnknown: false, sweepTruncated: false, stopClaimLost: false,
  claimCleanup: vi.fn(), acquire: vi.fn(), bind: vi.fn(), release: vi.fn(), releaseWriter: vi.fn(), unstarted: vi.fn(), restore: vi.fn(), write: vi.fn(), credentials: vi.fn(),
  tokens: vi.fn(), refresh: vi.fn(), readRefresh: vi.fn(), transport: vi.fn(), persistence: vi.fn(), prepare: vi.fn(), advance: vi.fn(), nativeExecution: vi.fn(), importScreenshot: vi.fn<(_: unknown) => Promise<void>>(async () => undefined) }));
vi.mock("../apps/server/src/runtime/ax/browser-artifact.ts", () => ({ importAxBrowserScreenshot: h.importScreenshot }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async original => ({ ...await original<object>(),
  claimAxTerminalCleanup: h.claimCleanup, acquireAxCredentialReservation: h.acquire, bindAxCredentialExecution: h.bind, releaseAxCredentialReservation: h.release,
  releaseAxUnstartedCredentialReservation: h.unstarted, releaseAxWorkspaceWriter: h.releaseWriter, restoreAxNativeAgentResult: h.restore, writeAxReservedCredential: h.write }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-files.ts", async original => ({ ...await original<object>(), prepareAxCredentialFiles: h.credentials }));
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-refresh.ts", () => ({ readAxExecutionCredentialTokens: h.tokens, persistAxCredentialRefresh: h.refresh, readAxCredentialRefresh: h.readRefresh }));
vi.mock("../apps/server/src/runtime/ax/execution/checkpoint.ts", async original => ({ ...await original<object>(), runAxExecution: h.nativeExecution }));
vi.mock("../apps/server/src/task-control-worker.ts", async original => {
  const actual = await original<any>(); h.actualWorker = actual.runControlledTaskWorker;
  return { ...actual, runControlledTaskWorker: h.worker };
});
vi.mock("../apps/server/src/task-control-loop.ts", async original => ({ ...await original<object>(), advanceControlledTask: h.advance }));
vi.mock("../apps/server/src/task-control-runtime.ts", async original => {
  const actual = await original<any>();
  return { ...actual, prepareControlledRuntime: h.prepare, createAxControlledTransport: h.transport, createAxControlledPersistence: h.persistence,
    ControlledTaskRuntimeFactory: class {
      plan: ControlledRuntimePlan;
      launch = vi.fn(async (_prepared: any) => {
        h.events.push("launch"); await this.reservations.assertHeld(this.plan.launch);
        h.task.runnerExecution = { backend: "ax", revision: 1, phase: "prepared", execution: this.plan.execution, offsets: { stdout: 0, stderr: 0 } };
        await this.persistence.registerLaunch(this.plan.launch); await this.reservations.bindExecution(this.plan.launch);
        h.record = runningRecord(this.plan); saveTaskRecord(); h.events.push("owner-start-once");
        return { revision: 1, record: h.record };
      });
      recover = vi.fn(async () => { h.events.push("recover"); await this.reservations.assertHeld(this.plan.launch);
        if (h.unknown) throw Error("synthetic UNKNOWN original owner"); return { revision: 1, record: h.record }; });
      freshThreadReceipt = vi.fn(() => { h.events.push("fresh-thread-receipt"); return { freshThread: true,
        native: h.record.frozen.native, usageBaseline: { kind: "fresh_thread_zero", receiptHash: h.record.frozen.threadStartReceiptHash } }; });
      coordinatorRuntime = vi.fn(() => ({ executionId: this.plan.execution.executionId, requestHash: this.plan.execution.requestHash,
        processId: "managed-owner", client: { observe: vi.fn(async () => { h.events.push("observe-only"); return {}; }),
          status: vi.fn(), startTurn: vi.fn(), interruptTurn: vi.fn() } }));
      collectCensusPair = vi.fn();
      finalizeCompleted = vi.fn(async (input: any) => { h.events.push("stop");
        if (h.stopPending) return { revision: 1, record: h.record };
        h.record = stoppedRecord(h.record, input); saveTaskRecord(); return { revision: 2, record: h.record }; });
      finalizeFailedHandoff = vi.fn(async (input: any) => { h.events.push("failure-stop");
        if (h.stopPending) return { revision: 1, record: h.record };
        h.record = stoppedRecord(h.record, { failure: { reason: "writer_head_fenced_handoff", hash: input.failureHash }, quietFence: input.quietFence });
        saveTaskRecord(); return { revision: 2, record: h.record }; });
      constructor(plan: ControlledRuntimePlan, private persistence: any, _transport: any, private reservations: any) {
        this.plan = plan; h.factory = this;
        if (!h.state) h.state = createTaskControl(plan.launch, hash("synthetic-facts"));
      }
    } };
});

// All native/quiet/stop/sync receipts below are synthetic control-flow fixtures.
// The tests never read auth files, start a native process or prove OS quiescence.
function runningRecord(plan: ControlledRuntimePlan): ControlledRuntimeRecord {
  const thread = { ...plan.bootstrap.threadStart, kind: "thread-start" as const, state: "ACKNOWLEDGED" as const };
  return syntheticIsolationRecord({ version: 1, plan, phase: "running", processId: "managed-owner", ownerPid: 2,
    initialize: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
    threadStart: { state: "ACKNOWLEDGED", receipt: thread }, frozen: { daemonBirth: syntheticBirth(4), nativeBirth: syntheticBirth(3),
      native: { processId: "managed-owner", pid: 3, birthTime: hash(syntheticBirth(3)), threadId: "original-thread", model: plan.launch.model,
        modelProvider: plan.launch.modelProvider, cwd: plan.launch.cwd, executableHash: plan.launch.executableHash }, freshThread: true, threadStartReceiptHash: hash(thread) } });
}
function stoppedRecord(record: ControlledRuntimeRecord, input: any): ControlledRuntimeRecord {
  const opId = hash({ kind: "shutdown", taskId: record.plan.launch.taskId, executionId: record.plan.execution.executionId,
    requestHash: record.plan.execution.requestHash, ...(input.failure ? { failure: input.failure } : { completionHash: input.completionHash }), quietFence: input.quietFence });
  const result: ControlledRuntimeRecord = { ...record, phase: "exited", shutdown: { opId,
    bodyHash: hash({ version: 1, bindingHash: codexBridgeBindingHash(record.plan.bridgeLaunch.binding), kind: "shutdown", opId, quietFence: input.quietFence, ...(input.failure?{failure:input.failure}:{}) }),
    ...input, state: "CONFIRMED", receipt: { nativeExitHash: hash("synthetic-native-exit"), acknowledgementHash: hash("synthetic-stop-ACK"), journalCursor: "200",
      postCensusHash: hash("synthetic-stop-census"), owner: { processId: "managed-owner", executionId: record.plan.execution.executionId,
        requestHash: record.plan.execution.requestHash, exitCode: 0, resultHash: hash("synthetic-owner-result"), offsets: { stdout: 1, stderr: 0 } } } } };
  assertControlledRuntimeTransition(result, result); return result;
}
function saveTaskRecord() { h.task.runnerExecution = { backend: "ax", revision: 1, phase: h.record.phase, processId: h.record.processId,
  execution: h.record.plan.execution, offsets: h.record.bootstrapFailure?.owner.offsets ?? h.record.shutdown?.receipt?.owner.offsets ?? { stdout: 0, stderr: 0 },
  ...(h.record.phase === "exited" ? { exitCode: h.record.bootstrapFailure ? 1 : 0 } : {}), controlledRuntime: h.record }; }
function acknowledgedInitial(state: TaskControlState): TaskControlState {
  const key = Buffer.alloc(32, 1), native = h.record.frozen.native;
  const planned = registerTaskControlInitialTurn(state, { native, freshThreadReceiptHash: h.record.frozen.threadStartReceiptHash,
    prompt: "original AUTO prompt" }, key);
  const dispatch = claimTaskControlInitialTurn(planned, key);
  return reduceTaskControl(dispatch.state, { kind: "initial_turn_ack", native, bridgeOpId: dispatch.command.bridgeOpId,
    bridgeBodyHash: dispatch.command.bridgeBodyHash, turnId: "original-auto", receiptHash: hash("synthetic-start") });
}
function complete(outcome: "completed" | "interrupted" | "failed" | "auto-failed" = "completed") {
  const native = h.state.native;
  if (outcome !== "completed" && outcome !== "auto-failed") {
    const key = Buffer.alloc(32, 1);
    h.state = requestTaskControl(h.state, "takeover", { opId: "fenced-takeover", observedEpoch: 0, userId: 79, accessLevel: 30,
      connectionId: "original-cli", text: "inspect" }, key);
    const command = dispatchTaskControl(h.state, "fenced-takeover", key); h.state = command.state;
    h.state = reduceTaskControl(h.state, { kind: "interrupt_ack", opId: "fenced-takeover", bridgeOpId: command.command.bridgeOpId,
      bridgeBodyHash: command.command.bridgeBodyHash, nativeHash: hash(native), turnId: "original-auto", receiptHash: hash("actual-interrupt-ack") });
  }
  h.state.journal = { offset: "10", lastSequence: 1, lastLogCursor: "1", batches: [],
    turnLogs: [{ turnId: "original-auto", epoch: 0, count: 1, firstCursor: "1", lastCursor: "1" }] };
  h.state = reduceTaskControlUsage(h.state, { turnId: "original-auto", epoch: 0, eventId: hash("synthetic-usage"), journalSequence: 1,
    model: h.state.launch.model, threadTotal: { inputTokens: 10, outputTokens: 2, totalTokens: 12,
      cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 } }).state;
  h.state = reduceTaskControl(h.state, { kind: "turn_end", nativeHash: hash(native), turnId: "original-auto", epoch: 0, status: outcome === "auto-failed" ? "failed" : outcome, receiptHash: hash("synthetic-end") });
  h.state = reduceTaskControl(h.state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: hash(native),
    executionId: h.state.launch.initialExecutionId, requestHash: h.state.launch.initialRequestHash, turnId: "original-auto", epoch: 0,
    turnEndReceiptHash: hash("synthetic-end"), journalCursor: "10", evidenceHash: hash("synthetic-quiet") } });
  if (outcome === "completed" || outcome === "auto-failed") h.state = reduceTaskControl(h.state, { kind: "claim_completion", turnId: "original-auto", epoch: 0, endReceiptHash: hash("synthetic-end"),
    quiescenceHash: hash(h.state.activeTurn.quiescence), logCursor: "1" });
  else h.state = reduceTaskControl(h.state, { kind: "reject_fenced_takeover", opId: "fenced-takeover", proof: createTaskControlWriterHeadProof(h.state, h.task.runOwner,
    { baseSha: h.task.headSha, finalHeadSha: "b".repeat(40), sourceProjectId: 2, sourceBranch: "branch", attributionHash: hash("canonical-attribution") }) });
}
function confirmSavedStop() {
  const quiet = h.state.activeTurn.quiescence;
  h.record = stoppedRecord(h.record, { completionHash: hash(h.state.completion), quietFence: {
    journalCursor: quiet.journalCursor, turnEndReceiptHash: quiet.turnEndReceiptHash, turnId: quiet.turnId, epoch: quiet.epoch,
    threadId: h.state.native.threadId, nativeBirthHash: h.state.native.birthTime,
  } });
  saveTaskRecord();
}
function releasedResult() {
  const payloadResult = { ...h.record.plan.execution, agentResult: { execution: h.record.plan.execution, exitCode: 0,
    providerResolved: h.task.payload.providerResolved } };
  h.task.payload.axNativeResult = payloadResult; h.restore.mockResolvedValue(payloadResult.agentResult);
}
function fixture(method: "oauth" | "apiKey" = "oauth", mr = true): AxControlledAgentInput {
  const task: Task = { id: "original-task", trigger: "SLASH_REVIEW", status: "RUNNING", agent: "codex", project: { id: 1, pathWithNamespace: "test/project" },
    ...(mr ? { mergeRequest: { iid: 7, sourceBranch: "branch", targetBranch: "main", title: "synthetic" } } : {}),
    payload: { providerResolved: { actual: "default", nativeMethod: method, credentialId: "selected", model: "synthetic" } },
    triggerActor: { gitlabUserId: 79, username: "synthetic" }, dedupeKey: "synthetic", createdAt: new Date().toISOString(),
    workspacePath: `${AX_WORKSPACE_ROOT}/repositories/original`, runOwner: "worker", runClaimUntil: new Date(Date.now() + 60_000).toISOString() };
  h.task = task;
  const config = loadConfig({ CREDENTIALS_ROOT: "/synthetic-private-credentials" });
  return { taskId: task.id, stage: "initial", runOwner: "worker", taskRef: { name: "owned-task", atespace: "test-space" }, config,
    // Task claims are judged against the database clock (databaseClock), here the test's own clock.
    db: { $queryRaw: vi.fn(async (query: any) => query.sql.includes("clock_timestamp()") ? [{ now: new Date() }] : []),
      $transaction: vi.fn(async (operation: any) => operation({
      $queryRaw: vi.fn(async (query: any) => query.sql.includes("clock_timestamp()") ? [{ now: new Date() }]
        : query.sql.includes("TaskControl") ? [{ taskId: h.task.id, revision: h.state.revision,
        epoch: h.state.epoch, mode: h.state.mode, bindingHash: h.state.bindingHash, stateJson: h.state }] : [{ id: h.task.id }]),
      task: { findUnique: vi.fn(async () => ({ status: h.task.status, runOwner: h.stopClaimLost ? "other-worker" : h.task.runOwner,
        runClaimUntil: new Date(h.task.runClaimUntil), payloadJson: { ...h.task.payload, concurrentPayloadKey: "preserved" },
        runnerExecutionJson: h.task.runnerExecution, id: h.task.id, agent: h.task.agent, trigger: h.task.trigger,
        projectId: h.task.project.id, projectPath: h.task.project.pathWithNamespace, mergeRequestIid: h.task.mergeRequest?.iid ?? null,
        sourceBranch: h.task.mergeRequest?.sourceBranch, targetBranch: h.task.mergeRequest?.targetBranch, issueIid: null,
        headSha: h.task.headSha ?? null, generation: h.task.generation ?? null, workspacePath: h.task.workspacePath,
        triggerActorJson: h.task.triggerActor, approvalActorJson: h.task.approvalActor ?? null, createdAt: new Date("2025-01-01") })), update: vi.fn(async ({ data }: any) => {
          h.events.push("persist-stop"); h.task.payload = data.payloadJson;
        }) },
    })), axCredentialReservation: { findUnique: vi.fn(async ({ where }: any) => h.rows.get(where.key) ?? null) },
      agentCredential: { findUnique: vi.fn(async () => ({ id: "selected", agent: "codex", method: method === "apiKey" ? "apikey" : "oauth",
        disabledReason: null, storageDir: "selected" })) } } as any,
    guest: {} as any, store: { getTask: vi.fn(async () => h.task), redactStoredTaskText: vi.fn(async () => { h.events.push("sweep"); return { logScanTruncated: h.sweepTruncated }; }) } as any,
    options: { taskId: task.id, agent: "codex", prompt: "original AUTO prompt", projectPath: "test/project", sourceBranch: "branch", runnerImage: "synthetic",
      workspaceContainerPath: task.workspacePath, env: { GITLAB_TOKEN: "synthetic-actor", GITLAB_FE_PR_TOKEN: "synthetic-bot" } },
    injection: { credentialId: "selected", agent: "codex", method: method === "apiKey" ? "apikey" : "oauth",
      serverDir: "/synthetic-private-credentials/selected", hostDir: "/synthetic-host/selected" }, privateFiles: [{ path: "skills/a.md", content: "synthetic skill" }],
    timeoutMs: 10_000, redactor: createTaskRedactor({ secrets: [] }), runtime: { executable: "/native/codex", executableHash: hash("synthetic-native"), model: "synthetic", modelProvider: "synthetic",
      pins: { bridgeModuleHash: hash("bridge"), censusModuleHash: hash("census"), executeModuleHash: hash("execute"), environmentModuleHash: hash("environment"),
        gitProof: { workspaceModuleHash: hash("workspace"), gitExecutableHash: hash("git") } } as any,
      isolationPolicy: syntheticIsolationPolicy("ax", hash("synthetic-isolation")), assertPrepared: vi.fn(async () => undefined) },
    controlStore: { get: vi.fn(async () => h.state), registerLaunch: vi.fn(async ({ launch }: any) => { h.events.push("register-launch"); h.state = createTaskControl(launch, hash("facts")); return h.state; }),
      registerInitialTurn: vi.fn(async () => { h.events.push("register-original-prompt"); h.state = acknowledgedInitial(h.state); return h.state; }) } as any };
}

beforeEach(() => {
  vi.clearAllMocks(); h.events = []; h.rows.clear(); h.task = h.state = h.record = h.factory = undefined;
  h.completeAfter = 1; h.loops = 0; h.unknown = h.stopPending = h.syncUnknown = h.sweepTruncated = h.stopClaimLost = false;
  h.worker.mockImplementation(input => h.actualWorker(input));
  h.acquire.mockImplementation(async (_db, claim) => { const writer = claim.mrWriter === true; h.events.push(writer ? "acquire-writer" : "acquire-native");
    const row = h.rows.get(claim.key) ?? { ...claim, token: writer ? "synthetic-writer-token" : "synthetic-native-token", executionJson: null, syncComplete: false, syncOperationToken: null };
    h.rows.set(claim.key, row); return row; });
  h.bind.mockImplementation(async (_db, claim, execution) => {
    h.events.push(claim.mrWriter ? "bind-writer" : "bind-native"); const row = h.rows.get(claim.key);
    if (claim.mrWriter && row.executionJson && row.executionJson.executionId !== execution.executionId
      && (h.task.runnerExecution?.phase !== "exited" || h.task.runnerExecution.execution.executionId !== row.executionJson.executionId)) {
      throw Error("synthetic old workspace proof lost before writer bind");
    }
    Object.assign(row, { executionJson: execution, attemptId: execution.executionId });
  });
  h.unstarted.mockImplementation(async (_db, claim) => { h.events.push("release-unstarted"); h.rows.delete(claim.key); });
  // main's prepareAxCredentialFiles returns the proxy as socksProxyUrl; it is never a private file.
  h.credentials.mockImplementation(async () => { h.events.push("snapshot-auth-once"); return { env: { CODEX_HOME: "/discarded-legacy-home" }, privateFiles: [
    { path: ".codex/auth.json", content: "synthetic-auth-bytes" } ], socksProxyUrl: "socks5h://synthetic-proxy:1080" }; });
  // The spy delegates to the real pure builder after async module setup; no
  // filesystem/auth/process side effect is needed to test sealed mappings.
  h.prepare.mockImplementation(() => { throw Error("test fixture preparation must be installed asynchronously"); });
  h.persistence.mockImplementation(({ registerLaunch }) => ({ registerLaunch })); h.transport.mockReturnValue({});
  h.tokens.mockImplementation(async (_guest, _execution, _agent, record) => { h.events.push(record.phase === "exited" ? "tokens-after-stop" : "live-redaction"); return ["synthetic-auth-secret"]; });
  const sync = async (_db: unknown, claim: any) => { h.events.push("sync"); if (h.syncUnknown) throw Error("synthetic sync ACK unknown");
    Object.assign(h.rows.get(claim.key), { syncComplete: true, syncOperationToken: "synthetic-sync-operation" }); return "written"; };
  h.refresh.mockImplementation(sync); h.write.mockImplementation(async (db, claim, callback) => { if (callback) await callback(); return sync(db, claim); });
  h.readRefresh.mockImplementation(async () => { h.events.push("verify-unchanged"); return { status: "unchanged" }; });
  h.release.mockImplementation(async (_db, claim, writer) => { h.events.push("release-native"); if (!h.rows.get(claim.key)?.syncComplete) throw Error("sync not confirmed");
    h.rows.delete(claim.key);
    if (h.record.bootstrapFailure) {
      const execution = h.record.plan.execution, completed = { ...execution, agentResult: { execution, exitCode: 1, providerResolved: h.task.payload.providerResolved } };
      h.task.payload.axNativeResult = completed; if (writer) h.rows.get(writer.key).executionJson = completed;
    } else if (writer) h.rows.get(writer.key).agentResult = { exitCode: 0 }; });
  h.releaseWriter.mockImplementation(async (_db, claim, guard) => {
    if (!h.record.bootstrapFailure) assertControlledMrWriterRelease(h.task, h.state, guard); h.events.push("release-failed-writer"); h.rows.delete(claim.key);
  });
  h.advance.mockImplementation(async (_store, _claim, runtime) => { h.loops++; h.events.push("AUTO-step"); await runtime.client.observe();
    if (h.loops >= h.completeAfter) complete(); return { state: h.state, completionReady: !!h.state.completion }; });
});
afterEach(() => vi.useRealTimers());
async function installPrepare() {
  const actual = await vi.importActual<any>("../apps/server/src/task-control-runtime.ts");
  h.prepare.mockImplementation((input: any) => { h.events.push("prepare-once"); return actual.prepareControlledRuntime(input); });
}
async function savedFixture(completeAlready: boolean | "auto-failed" = false, method: "oauth" | "apiKey" = "oauth") {
  const f = fixture(method); await installPrepare();
  const prepared = prepareControlledRuntime({ backend: "ax", route: f.taskRef, binding: { taskId: f.taskId, userId: 79, credentialId: "selected", provider: "default",
    model: f.runtime.model, modelProvider: f.runtime.modelProvider, cwd: f.options.workspaceContainerPath! }, executionRoot: AX_WORKSPACE_ROOT,
    executionId: taskAxAgentExecutionId(f.taskId, f.stage), executable: f.runtime.executable, executableHash: f.runtime.executableHash, sandbox: "workspace-write",
    pins: f.runtime.pins, isolationPolicy: f.runtime.isolationPolicy });
  h.record = runningRecord(prepared.plan); saveTaskRecord(); h.state = createTaskControl(prepared.plan.launch, hash("facts"));
  h.state = acknowledgedInitial(h.state);
  for (const key of [axNativeCredentialKey("codex", "selected"), axMergeRequestWriterKey(1, 7)]) h.rows.set(key, { key, taskId: f.taskId, attemptId: prepared.plan.execution.executionId,
    token: key === axNativeCredentialKey("codex", "selected") ? "synthetic-native-token" : "synthetic-writer-token", executionJson: prepared.plan.execution, syncComplete: false });
  if (completeAlready) complete(completeAlready === "auto-failed" ? "auto-failed" : "completed"); h.events = []; h.prepare.mockClear(); return f;
}

async function savedFailureFixture(outcome: "interrupted" | "failed" = "interrupted") {
  const f = await savedFixture(), actual = await vi.importActual<any>("../apps/server/src/task-control-runtime.ts");
  h.task.trigger = "SLASH_FIX"; h.task.headSha = "a".repeat(40); h.task.generation = 1;
  h.task.mergeRequest.sourceProject = { id: 2, pathWithNamespace: "fork/project" };
  const scope = { kind: "ax-mr-writer" as const, trigger: "SLASH_FIX" as const, projectId: 1, mergeRequestIid: 7,
    headSha: h.task.headSha, generation: 1, sourceProjectId: 2, sourceBranch: "branch", targetBranch: "main" };
  const p = actual.prepareControlledRuntime({ backend: "ax", route: f.taskRef, binding: { taskId: f.taskId, userId: 79, credentialId: "selected", provider: "default",
    model: f.runtime.model, modelProvider: f.runtime.modelProvider, cwd: f.options.workspaceContainerPath }, executionRoot: AX_WORKSPACE_ROOT,
    executionId: taskAxAgentExecutionId(f.taskId, f.stage), executable: f.runtime.executable, executableHash: f.runtime.executableHash, sandbox: "danger-full-access",
    pins: f.runtime.pins, isolationPolicy: f.runtime.isolationPolicy, writeScope: scope });
  h.record = runningRecord(p.plan); saveTaskRecord();
  const facts = { id: h.task.id, status: "RUNNING", agent: "codex", trigger: h.task.trigger, projectId: 1, projectPath: h.task.project.pathWithNamespace,
    mergeRequestIid: 7, sourceBranch: "branch", targetBranch: "main", sourceProjectId: 2, issueIid: null, headSha: h.task.headSha, generation: 1,
    workspacePath: h.task.workspacePath, payloadJson: h.task.payload, triggerActorJson: h.task.triggerActor, approvalActorJson: null,
    runOwner: h.task.runOwner, runClaimUntil: new Date(h.task.runClaimUntil), runnerExecutionJson: h.task.runnerExecution };
  const registration: any = { async $transaction(fn: any) { return fn(registration); }, async $queryRawUnsafe(sql: string) {
    if (sql.includes("AS live")) return [{ live: true }]; if (sql.includes('FROM "TaskControl"')) return [];
    if (sql.includes('FROM "MergeRequestLifecycle"')) return [{ status: "OPEN", generation: 1, headSha: h.task.headSha }];
    return [facts];
  }, async $executeRawUnsafe(_sql: string, ...args: any[]) { h.state = JSON.parse(args[5]); return 1; } };
  await new PrismaTaskControlStore(registration, Buffer.alloc(32, 1)).registerLaunch({ taskId: f.taskId, runOwner: f.runOwner, launch: p.plan.launch });
  h.state = acknowledgedInitial(h.state); complete(outcome);
  for (const [key, row] of h.rows) h.rows.set(key, { ...row, executionJson: p.plan.execution, syncComplete: false });
  f.verifyWriterHeadChange = vi.fn(async () => { h.events.push("verify-canonical-head"); }); h.events = [];
  return f;
}

describe("AX original controlled agent reservation adapter", () => {
  it.each(["interrupted", "failed"] as const)("recovers the durable %s original AUTO, confirms failure EOF/sync and releases only that writer", async outcome => {
    const f = await savedFailureFixture(outcome);
    expect(await runTaskAxControlledAgent(f)).toBe(1);
    expect(h.events).toEqual(["acquire-writer", "acquire-native", "verify-canonical-head", "failure-stop", "tokens-after-stop", "sweep", "sync", "release-native", "persist-stop", "verify-canonical-head", "release-failed-writer"]);
    expect(h.state.completion).toBeUndefined(); expect(h.task.payload.runnerControlledStop).toBeUndefined();
    expect(h.task.payload.runnerControlledFailureStop).toMatchObject({ reason: "writer_head_fenced_handoff", failureHash: hash(h.state.failure) });
    expect(h.task.runnerExecution.exitCode).toBe(0); expect(h.rows.size).toBe(0);
    expect(h.factory.launch).not.toHaveBeenCalled(); expect(h.factory.recover).not.toHaveBeenCalled(); expect(h.prepare).not.toHaveBeenCalled();
    releasedResult(); h.events = []; h.releaseWriter.mockClear(); h.refresh.mockClear();
    expect(await runTaskAxControlledAgent(f)).toBe(1); expect(h.refresh).not.toHaveBeenCalled();
    expect(h.events).not.toContain("failure-stop"); expect(h.releaseWriter).toHaveBeenCalledOnce();
  });

  it.each(["stop-unknown", "sync-unknown", "external-head"])("holds the original failed writer with %s proof and recovers without a fabricated completion", async fault => {
    const f = await savedFailureFixture();
    f.onFinalizing = vi.fn();
    if (fault === "stop-unknown") h.stopPending = true;
    if (fault === "sync-unknown") h.syncUnknown = true;
    if (fault === "external-head") f.verifyWriterHeadChange = vi.fn(async () => { throw Error("authenticated canonical source changed to external C"); });
    await expect(runTaskAxControlledAgent(f)).rejects.toHaveProperty("code", "ax_agent_execution_pending");
    expect(h.rows.size).toBe(2); expect(h.releaseWriter).not.toHaveBeenCalled(); expect(h.state.completion).toBeUndefined();
    expect(h.task.payload.runnerControlledFailureStop).toBeUndefined();
    if (fault === "external-head") { expect(h.events).not.toContain("failure-stop"); expect(f.onFinalizing).not.toHaveBeenCalled(); }
  });

  it("refuses fresh writer Git proof pins and never fills missing old writer pins from a late runtime", async () => {
    const f = await savedFailureFixture(); delete h.record.plan.pins.gitProof; saveTaskRecord();
    await expect(runTaskAxControlledAgent(f)).rejects.toHaveProperty("code", "ax_agent_execution_pending");
    expect(h.events).not.toContain("failure-stop"); expect(h.prepare).not.toHaveBeenCalled();
  });
  it("freezes authenticated fork writer scope only in the original launch before native dispatch", async () => {
    await installPrepare(); const f = fixture();
    h.task.trigger = "SLASH_FIX"; h.task.headSha = "a".repeat(40); h.task.generation = 1;
    h.task.mergeRequest!.sourceProject = { id: 2, pathWithNamespace: "fork/project" };
    f.writeScope = { kind: "ax-mr-writer", trigger: "SLASH_FIX", projectId: 1, mergeRequestIid: 7, headSha: h.task.headSha,
      generation: 1, sourceProjectId: 2, sourceBranch: "branch", targetBranch: "main" };
    expect(await runTaskAxControlledAgent(f)).toBe(0);
    expect(h.record.plan.launch.writeScope).toEqual(f.writeScope);
    expect(h.prepare.mock.calls[0][0].writeScope).toEqual(f.writeScope);
    expect(h.record.plan.bridgeLaunch.binding).not.toHaveProperty("writeScope");
    expect(h.factory.launch).toHaveBeenCalledTimes(1);
  });

  it("refuses a fresh writer without authenticated frozen source facts before credential upload or native start", async () => {
    await installPrepare(); const f = fixture(); h.task.trigger = "SLASH_FIX";
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("authenticated original MR launch facts");
    expect(h.credentials).not.toHaveBeenCalled(); expect(h.prepare).not.toHaveBeenCalled();
    expect(h.events).not.toContain("owner-start-once"); expect(h.rows.size).toBe(0);
  });

  it("does not backfill a supplied writer scope into an existing launch", async () => {
    const f = await savedFixture();
    f.writeScope = { kind: "ax-mr-writer", trigger: "SLASH_FIX", projectId: 1, mergeRequestIid: 7, headSha: "a".repeat(40),
      generation: 1, sourceProjectId: 2, sourceBranch: "branch", targetBranch: "main" };
    expect(await runTaskAxControlledAgent(f)).toBe(0);
    expect(h.record.plan.launch.writeScope).toBeUndefined(); expect(h.prepare).not.toHaveBeenCalled();
    expect(h.factory.launch).not.toHaveBeenCalled();
  });

  it("binds browser output to the initial controlled execution and collects after the confirmed stop", async () => {
    await installPrepare();
    const f = fixture();
    Object.assign(f.options.env!, { SELENIUM_REMOTE_URL: "http://selenium.test", BROWSER_TASK_ARTIFACT_DIR: "/host/browser" });
    let previousEvent: string | undefined;
    h.importScreenshot.mockImplementationOnce(async () => { previousEvent = h.events.at(-1); });
    expect(await runTaskAxControlledAgent(f)).toBe(0);
    expect(h.prepare.mock.calls[0][0].environment.BROWSER_TASK_ARTIFACT_DIR).toBe(
      `${h.record.plan.execution.directory}/browser-artifacts`,
    );
    expect(h.importScreenshot).toHaveBeenCalledTimes(1);
    expect(h.importScreenshot).toHaveBeenCalledWith(expect.objectContaining({
      execution: h.record.plan.execution, task: expect.objectContaining({ id: f.taskId }), runOwner: f.runOwner,
    }));
    expect(previousEvent).toBe("persist-stop");
  });

  it("keeps the native task's reasoning preference without opening arbitrary config arguments", async () => {
    await installPrepare(); const f = fixture();
    f.options.commandConfig = { agent: "codex", overrides: [`model=${f.runtime.model}`, "model_reasoning_effort=high"] };
    expect(await runTaskAxControlledAgent(f)).toBe(0);
    expect(h.prepare.mock.calls[0][0]).toMatchObject({ sandbox: "danger-full-access", reasoningEffort: "high" });
  });
  it.each(["different model", "quoted model", "unknown config", "duplicate effort"] as const)(
    "rejects %s before acquiring credentials or preparing a controlled launch", async scenario => {
      const f = fixture();
      const invalid = {
        "different model": ["model=not-the-bound-model"],
        "quoted model": [`model="${f.runtime.model}"`],
        "unknown config": ["model_provider=openai"],
        "duplicate effort": ["model_reasoning_effort=high", "model_reasoning_effort=low"],
      } as const;
      f.options.commandConfig = { agent: "codex", overrides: [...invalid[scenario]] };
      await expect(runTaskAxControlledAgent(f)).rejects.toThrow("additional native arguments");
      expect(h.rows.size).toBe(0);
      expect(h.prepare).not.toHaveBeenCalled();
    },
  );

  it.each(["oauth", "apiKey"] as const)("holds %s reservations until actual-bound stop/sweep/sync sequence then leaves MR writer for postflight", async method => {
    await installPrepare(); const f = fixture(method); expect(await runTaskAxControlledAgent(f)).toBe(0);
    expect(h.events).toEqual(["acquire-writer", "acquire-native", "snapshot-auth-once", "prepare-once", "launch", "register-launch", "bind-native", "bind-writer",
      "owner-start-once", "live-redaction", "fresh-thread-receipt", "register-original-prompt", "AUTO-step", "observe-only", "stop", "tokens-after-stop", "sweep", "sync", "release-native", "persist-stop"]);
    expect(h.rows.has(axNativeCredentialKey("codex", "selected"))).toBe(false); expect(h.rows.has(axMergeRequestWriterKey(1, 7))).toBe(true);
    expect(h.factory.launch).toHaveBeenCalledTimes(1); expect(h.factory.recover).not.toHaveBeenCalled();
    expect(method === "oauth" ? h.refresh : h.write).toHaveBeenCalledTimes(1);
    expect(h.task.payload).toMatchObject({ concurrentPayloadKey: "preserved", runnerControlledStop: {
      taskId: f.taskId, controlStateHash: hash(h.state), record: { phase: "exited", shutdown: { state: "CONFIRMED" } },
    } });
    expect(h.prepare.mock.calls[0][0]).toMatchObject({ executionId: taskAxAgentExecutionId(f.taskId, "initial"), environment: { GITLAB_TOKEN: "synthetic-actor",
      CI_AGENT_AX_SOCKS_PROXY_FILE: `${AX_WORKSPACE_ROOT}/.ci-agent/executions/${taskAxAgentExecutionId(f.taskId, "initial")}/private/network/socks-proxy-url` },
      privateFiles: [{ path: "home/.codex/auth.json" }, { path: "skills/a.md" }], socksProxyUrl: "socks5h://synthetic-proxy:1080" });
  });
  it("launches, retires and restores scoped OAuth without acquiring the shared credential or copying auth files", async () => {
    await installPrepare();
    const input = fixture();
    const gateway = "codex-native-oauth";
    const credentialId = "selected";
    const token = "synthetic-controlled-gateway-token";
    input.config.publicBaseUrl = "https://gateway.example";
    h.task.payload.providerResolved = { actual: "custom", gateway, credentialId, model: input.runtime.model };
    input.runtime.modelProvider = codexChatGptOAuthModelProvider;
    input.injection = { credentialId, agent: "codex", method: "oauth" };
    input.options.commandConfig = { agent: "codex", overrides: codexChatGptOAuthGatewayOverrides(input.config.publicBaseUrl, credentialId) };
    input.options.env = { ...input.options.env, CODEX_API_KEY: token };
    input.store.getProxyTaskToken = vi.fn(async tokenHash => ({
      tokenHash, credentialId, taskId: input.taskId, createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));

    expect(await runTaskAxControlledAgent(input)).toBe(0);
    const key = controlledAxExecutionKey(input.taskId, credentialId, gateway);
    expect(key).not.toBe(controlledAxExecutionKey("other-task", credentialId, gateway));
    expect(h.acquire.mock.calls.map(([, claim]) => claim.key)).toEqual([axMergeRequestWriterKey(1, 7), key]);
    expect(h.prepare.mock.calls[0][0]).toMatchObject({
      binding: { provider: "custom", modelProvider: codexChatGptOAuthModelProvider },
      environment: { CODEX_API_KEY: token },
      privateFiles: [{ path: "home/.codex/config.toml", content: expect.stringContaining('env_key = "CODEX_API_KEY"') },
        { path: "skills/a.md" }],
    });
    expect(h.credentials).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.rows.has(key)).toBe(false);

    const marker = h.task.payload.runnerControlledStop;
    expect(marker).toBeDefined();
    releasedResult();
    h.task.runnerExecution = { backend: "ax", revision: 3, phase: "exited", exitCode: 0, offsets: { stdout: 0, stderr: 0 },
      execution: { ...h.record.plan.execution, executionId: "original-postflight" } };
    delete input.options.commandConfig;
    delete input.options.env.CODEX_API_KEY;
    h.acquire.mockClear();

    expect(await runTaskAxControlledAgent(input)).toBe(0);
    expect(h.restore).toHaveBeenCalledOnce();
    expect(h.task.payload.runnerControlledStop).toEqual(marker);
    expect(h.acquire.mock.calls.map(([, claim]) => claim.key)).toEqual([axMergeRequestWriterKey(1, 7)]);
    expect(h.prepare).toHaveBeenCalledOnce();
    expect(input.store.getProxyTaskToken).toHaveBeenCalledOnce();
  });
  it("continues original AUTO without CLI input and yields between iterations", async () => {
    vi.useFakeTimers(); await installPrepare(); const f = fixture(); h.completeAfter = 3;
    const result = runTaskAxControlledAgent(f).catch(error => error); await vi.advanceTimersByTimeAsync(0); expect(h.loops).toBe(1);
    await vi.advanceTimersByTimeAsync(249); expect(h.loops).toBe(1); await vi.advanceTimersByTimeAsync(251);
    expect(await result).toBe(0); expect(h.loops).toBe(3); expect(h.worker.mock.calls[0][0].prompt).toBe("original AUTO prompt");
    expect(h.factory.launch).toHaveBeenCalledTimes(1); expect(h.factory.freshThreadReceipt).toHaveBeenCalledTimes(1);
  });
  it("recovers the same controlled runtime with no credential snapshot, prepare, launch or prompt registration", async () => {
    const f = await savedFixture(); expect(await runTaskAxControlledAgent(f)).toBe(0);
    expect(h.factory.recover).toHaveBeenCalledTimes(1); expect(h.factory.launch).not.toHaveBeenCalled(); expect(h.prepare).not.toHaveBeenCalled();
    expect(h.credentials).not.toHaveBeenCalled(); expect(f.controlStore.registerInitialTurn).not.toHaveBeenCalled(); expect(h.events).not.toContain("owner-start-once");
  });
  it("finalizes durable completion after recovery with zero native observe or launch", async () => {
    const f = await savedFixture(true); expect(await runTaskAxControlledAgent(f)).toBe(0);
    expect(h.factory.recover).not.toHaveBeenCalled(); expect(h.factory.launch).not.toHaveBeenCalled(); expect(h.advance).not.toHaveBeenCalled();
    expect(h.tokens).toHaveBeenCalledTimes(1); expect(h.events).toContain("stop"); expect(h.events).toContain("release-native");
  });
  it("stops, syncs and releases a failed original AUTO turn like a completion but reports failure", async () => {
    const f = await savedFixture("auto-failed"); expect(await runTaskAxControlledAgent(f)).toBe(1);
    expect(h.factory.launch).not.toHaveBeenCalled(); expect(h.tokens).toHaveBeenCalledTimes(1);
    expect(h.events).toContain("stop"); expect(h.events).toContain("release-native");
  });
  it.each(["completion", "failure"] as const)("lets %s finalization finish after shutdown stops aborting it", async kind => {
    const f = kind === "completion" ? await savedFixture(true) : await savedFailureFixture();
    const cancel = new AbortController(), shutdownAborts = new Set([cancel]);
    f.options.abortSignal = cancel.signal;
    f.onFinalizing = vi.fn(() => { h.events.push("finalizing"); shutdownAborts.delete(cancel); });
    let release!: () => void, started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    h.worker.mockImplementationOnce((input: any) => {
      const finalize = kind === "completion" ? h.factory.finalizeCompleted : h.factory.finalizeFailedHandoff;
      const finish = finalize.getMockImplementation();
      finalize.mockImplementation(async (value: any) => {
        h.events.push("finalize-rpc"); started(); await pending; return finish(value);
      });
      return h.actualWorker(input);
    });
    const result = runTaskAxControlledAgent(f).catch(error => error);
    try {
      await entered;
      expect(f.onFinalizing).toHaveBeenCalledOnce();
      expect(h.events.indexOf("finalizing")).toBeLessThan(h.events.indexOf("finalize-rpc"));
      if (kind === "failure") expect(h.events.indexOf("verify-canonical-head")).toBeLessThan(h.events.indexOf("finalizing"));
      for (const active of shutdownAborts) active.abort(Error("server shutdown"));
      expect(h.worker.mock.calls[0][0].signal.aborted).toBe(false);
      expect(h.release).not.toHaveBeenCalled();
      release();
      expect(await result).toBe(kind === "completion" ? 0 : 1);
      expect(h.release).toHaveBeenCalledOnce();
      expect(h.task.payload[kind === "completion" ? "runnerControlledStop" : "runnerControlledFailureStop"]).toBeDefined();
    } finally { release(); await result; }
  });
  it("still forwards user cancellation during credential sync after leaving shutdown registration", async () => {
    const f = await savedFixture(true), cancel = new AbortController(), shutdownAborts = new Set([cancel]);
    f.options.abortSignal = cancel.signal;
    f.onFinalizing = vi.fn(() => { h.events.push("finalizing"); shutdownAborts.delete(cancel); });
    let release!: () => void, started!: () => void, refreshSignal!: AbortSignal;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const sync = h.refresh.getMockImplementation()!;
    h.refresh.mockImplementationOnce(async (db, claim, options) => {
      refreshSignal = options.signal; started(); await pending; refreshSignal.throwIfAborted(); return sync(db, claim, options);
    });
    const result = runTaskAxControlledAgent(f).catch(error => error);
    try {
      await entered;
      expect(f.onFinalizing).toHaveBeenCalledOnce();
      expect(h.events.indexOf("finalizing")).toBeLessThan(h.events.indexOf("stop"));
      for (const active of shutdownAborts) active.abort(Error("server shutdown"));
      expect(refreshSignal).toBe(h.worker.mock.calls[0][0].signal);
      expect(refreshSignal.aborted).toBe(false);
      const reason = Error("explicit user cancellation");
      cancel.abort(reason);
      expect(refreshSignal.aborted).toBe(true); expect(refreshSignal.reason).toBe(reason);
      release();
      expect(await result).toHaveProperty("code", "ax_agent_execution_pending");
      expect(h.release).not.toHaveBeenCalled(); expect(h.releaseWriter).not.toHaveBeenCalled();
      expect(h.rows.size).toBe(2); expect(h.task.payload.runnerControlledStop).toBeUndefined();
    } finally { release(); await result; }
  });
  it.each(["runtime", "stop", "sync", "sweep"] as const)("keeps native and writer reservations for %s UNKNOWN/pending", async kind => {
    const f = await savedFixture(); h.unknown = kind === "runtime"; h.stopPending = kind === "stop"; h.syncUnknown = kind === "sync"; h.sweepTruncated = kind === "sweep";
    await expect(runTaskAxControlledAgent(f)).rejects.toMatchObject({ code: "ax_agent_execution_pending" });
    expect(h.rows.has(axNativeCredentialKey("codex", "selected"))).toBe(true); expect(h.rows.has(axMergeRequestWriterKey(1, 7))).toBe(true);
    expect(h.release).not.toHaveBeenCalled(); expect(h.unstarted).not.toHaveBeenCalled(); expect(h.factory.launch).not.toHaveBeenCalled();
    if (kind === "runtime" || kind === "stop") expect(h.refresh).not.toHaveBeenCalled();
  });
  it("never reconstructs a bound attempt that lost its controlled checkpoint", async () => {
    const f = await savedFixture(); delete h.task.runnerExecution;
    await expect(runTaskAxControlledAgent(f)).rejects.toMatchObject({ code: "ax_agent_execution_pending" });
    expect(h.prepare).not.toHaveBeenCalled(); expect(h.credentials).not.toHaveBeenCalled(); expect(h.factory).toBeUndefined(); expect(h.release).not.toHaveBeenCalled();
  });
  it("refuses a read-only snapshot task before any reservation, writer or controlled launch (phase 2 2.3-2)", async () => {
    const f = fixture(); h.task.trigger = "MR_REVIEW_VIEW";
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("AX controlled launch does not run read-only snapshot tasks");
    expect(h.acquire).not.toHaveBeenCalled(); expect(h.prepare).not.toHaveBeenCalled(); expect(h.factory).toBeUndefined();
  });
  it("rejects an unfinished legacy execution and explicit unsupported resume before any controlled launch", async () => {
    const f = await savedFixture(); delete h.task.runnerExecution.controlledRuntime;
    await expect(runTaskAxControlledAgent(f)).rejects.toMatchObject({ code: "ax_agent_execution_pending" });
    expect(h.prepare).not.toHaveBeenCalled(); expect(h.release).not.toHaveBeenCalled();
    f.options.codexResumeSessionId = "legacy-session";
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("does not support legacy resume"); expect(h.factory).toBeUndefined();
    delete f.options.codexResumeSessionId;
    f.options.continuation = { kind: "resume", id: "intent-session" };
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("does not support legacy resume"); expect(h.factory).toBeUndefined();
  });
  it("keeps an existing controlled runtime pending on claim loss before reacquiring reservations", async () => {
    const f = await savedFixture(); h.task.runClaimUntil = new Date(Date.now() - 1_000).toISOString();
    f.onFinalizing = vi.fn();
    await expect(runTaskAxControlledAgent(f)).rejects.toMatchObject({ code: "ax_agent_execution_pending" });
    expect(h.acquire).not.toHaveBeenCalled(); expect(h.worker).not.toHaveBeenCalled(); expect(h.rows.size).toBe(2); expect(h.release).not.toHaveBeenCalled();
    expect(f.onFinalizing).not.toHaveBeenCalled();
  });
  it("returns a previously released original result without reopening runtime or reading credentials", async () => {
    const f = await savedFixture(true); confirmSavedStop(); releasedResult();
    expect(await runTaskAxControlledAgent(f)).toBe(0); expect(h.restore).toHaveBeenCalledTimes(1); expect(h.worker).not.toHaveBeenCalled();
    expect(h.credentials).not.toHaveBeenCalled(); expect(h.tokens).not.toHaveBeenCalled();
    expect(h.task.payload.runnerControlledStop.record).toEqual(h.record);
  });
  it("reports a released original result as failed when its finalized AUTO turn failed", async () => {
    const f = await savedFixture("auto-failed"); confirmSavedStop(); releasedResult();
    expect(await runTaskAxControlledAgent(f)).toBe(1); expect(h.worker).not.toHaveBeenCalled(); expect(h.releaseWriter).not.toHaveBeenCalled();
    expect(h.task.payload.runnerControlledStop.record).toEqual(h.record);
  });
  it("does not let a released result stand in for an unconfirmed native stop", async () => {
    const f = await savedFixture(true); releasedResult();
    await expect(runTaskAxControlledAgent(f)).rejects.toMatchObject({ code: "ax_agent_execution_pending" });
    expect(h.task.payload.runnerControlledStop).toBeUndefined(); expect(h.worker).not.toHaveBeenCalled();
  });
  it("retains the original writer when stop persistence loses its live claim after native release", async () => {
    const f = await savedFixture(); h.stopClaimLost = true;
    await expect(runTaskAxControlledAgent(f)).rejects.toMatchObject({ code: "ax_agent_execution_pending" });
    expect(h.rows.has(axNativeCredentialKey("codex", "selected"))).toBe(false);
    expect(h.rows.has(axMergeRequestWriterKey(1, 7))).toBe(true);
    expect(h.task.payload.runnerControlledStop).toBeUndefined(); expect(h.record.shutdown.state).toBe("CONFIRMED");
  });
  it("keeps a saved stop marker idempotently after the original postflight replaces the checkpoint", async () => {
    const f = await savedFixture(true); confirmSavedStop(); releasedResult();
    expect(await runTaskAxControlledAgent(f)).toBe(0);
    const marker = h.task.payload.runnerControlledStop;
    h.task.runnerExecution = { backend: "ax", revision: 3, phase: "exited", exitCode: 0, offsets: { stdout: 0, stderr: 0 },
      execution: { ...h.record.plan.execution, executionId: "original-postflight" } };
    h.events = [];
    expect(await runTaskAxControlledAgent(f)).toBe(0);
    expect(h.task.payload.runnerControlledStop).toEqual(marker); expect(h.events).not.toContain("persist-stop");
    expect(h.worker).not.toHaveBeenCalled(); expect(h.tokens).not.toHaveBeenCalled();
  });
  it("releases unbound preparation failures before any runtime intent", async () => {
    await installPrepare(); const f = fixture(); h.credentials.mockRejectedValueOnce(Error("synthetic source unavailable"));
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("synthetic source unavailable"); expect(h.unstarted).toHaveBeenCalledTimes(2);
    expect(h.factory).toBeUndefined();
  });

  it("retains a bound old workspace writer when the new credential snapshot fails", async () => {
    await installPrepare(); const f = fixture(), oldExecution = { task: f.taskRef, executionId: "old-workspace-stage", directory: "/workspace/old",
      requestPath: "/workspace/old/request.json", requestHash: hash("old-sealed-request") };
    h.task.runnerExecution = { backend: "ax", revision: 9, phase: "exited", exitCode: 0, execution: oldExecution, offsets: { stdout: 0, stderr: 0 } };
    const writerKey = axMergeRequestWriterKey(1, 7);
    h.rows.set(writerKey, { key: writerKey, taskId: f.taskId, attemptId: oldExecution.executionId, token: "synthetic-writer-token", executionJson: oldExecution, syncComplete: false });
    h.credentials.mockRejectedValueOnce(Error("synthetic source unavailable"));
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("synthetic source unavailable");
    expect(h.unstarted).toHaveBeenCalledTimes(1); expect(h.rows.size).toBe(1); expect(h.rows.get(writerKey).executionJson).toEqual(oldExecution);
    expect(h.factory).toBeUndefined();
  });

  it("prebinds an exited old workspace writer before the new prepared CAS and keeps factory binding idempotent", async () => {
    await installPrepare(); const f = fixture(), oldExecution = { task: f.taskRef, executionId: "old-workspace-stage", directory: "/workspace/old",
      requestPath: "/workspace/old/request.json", requestHash: hash("old-sealed-request") };
    h.task.runnerExecution = { backend: "ax", revision: 9, phase: "exited", exitCode: 0, processId: "old-proc", execution: oldExecution, offsets: { stdout: 0, stderr: 0 } };
    const writerKey = axMergeRequestWriterKey(1, 7);
    h.rows.set(writerKey, { key: writerKey, taskId: f.taskId, attemptId: oldExecution.executionId, token: "synthetic-writer-token", executionJson: oldExecution, syncComplete: false });
    expect(await runTaskAxControlledAgent(f)).toBe(0);
    const launch = h.events.indexOf("launch"); expect(h.events.slice(0, launch)).toEqual(["acquire-writer", "acquire-native", "snapshot-auth-once", "prepare-once", "bind-native", "bind-writer"]);
    expect(h.bind).toHaveBeenCalledTimes(4); expect(h.factory.launch).toHaveBeenCalledTimes(1);
    expect(h.rows.get(writerKey).attemptId).toBe(taskAxAgentExecutionId(f.taskId, "initial"));
  });

  it("holds both reservations after unknown prebind ACK without upload/launch or another snapshot", async () => {
    await installPrepare(); const f = fixture(), oldExecution = { task: f.taskRef, executionId: "old-workspace-stage", directory: "/workspace/old",
      requestPath: "/workspace/old/request.json", requestHash: hash("old-sealed-request") };
    h.task.runnerExecution = { backend: "ax", revision: 9, phase: "exited", exitCode: 0, execution: oldExecution, offsets: { stdout: 0, stderr: 0 } };
    const writerKey = axMergeRequestWriterKey(1, 7);
    h.rows.set(writerKey, { key: writerKey, taskId: f.taskId, attemptId: oldExecution.executionId, token: "synthetic-writer-token", executionJson: oldExecution, syncComplete: false });
    h.bind.mockRejectedValueOnce(Error("synthetic prebind ACK unknown"));
    await expect(runTaskAxControlledAgent(f)).rejects.toMatchObject({ code: "ax_agent_execution_pending" });
    expect(h.worker).not.toHaveBeenCalled(); expect(h.factory).toBeUndefined(); expect(h.unstarted).not.toHaveBeenCalled();
    expect(h.credentials).toHaveBeenCalledTimes(1); expect(h.rows.size).toBe(2); expect(h.task.runnerExecution.execution).toEqual(oldExecution);
  });
});

async function savedNativeFixture() {
  const f = await savedFixture();
  h.task.runnerExecution = { backend: "ax", revision: 1, phase: "running", processId: "synthetic-native-owner",
    execution: h.record.plan.execution, offsets: { stdout: 0, stderr: 0 } };
  h.tokens.mockImplementation(async () => { h.events.push("native-tokens"); return ["synthetic-auth-secret"]; });
  h.nativeExecution.mockImplementation(async () => {
    h.events.push("native-exit"); h.task.runnerExecution = { ...h.task.runnerExecution, phase: "exited", exitCode: 0 }; return 0;
  });
  return f;
}

describe("AX native agent finalization", () => {
  it("keeps user cancellation during refresh after shutdown stops aborting confirmed native exit", async () => {
    const f = await savedNativeFixture(), cancel = new AbortController(), shutdownAborts = new Set([cancel]);
    f.options.abortSignal = cancel.signal;
    f.onFinalizing = vi.fn(() => { h.events.push("native-finalizing"); shutdownAborts.delete(cancel); });
    let release!: () => void, started!: () => void, refreshSignal!: AbortSignal;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const sync = h.refresh.getMockImplementation()!;
    h.refresh.mockImplementationOnce(async (db, claim, options) => {
      h.events.push("native-refresh"); refreshSignal = options.signal; started(); await pending;
      refreshSignal.throwIfAborted(); return sync(db, claim, options);
    });
    const result = runTaskAxNativeAgent(f).catch(error => error);
    try {
      await entered;
      expect(h.nativeExecution).toHaveBeenCalledOnce(); expect(f.onFinalizing).toHaveBeenCalledOnce();
      expect(h.events.indexOf("native-exit")).toBeLessThan(h.events.indexOf("native-finalizing"));
      expect(h.events.indexOf("native-finalizing")).toBeLessThan(h.events.indexOf("native-refresh"));
      for (const active of shutdownAborts) active.abort(Error("server shutdown"));
      expect(refreshSignal).toBe(cancel.signal); expect(refreshSignal.aborted).toBe(false);
      const reason = Error("explicit user cancellation"); cancel.abort(reason);
      expect(refreshSignal.aborted).toBe(true); expect(refreshSignal.reason).toBe(reason);
      release();
      expect(await result).toHaveProperty("code", "ax_agent_execution_pending");
      expect(h.release).not.toHaveBeenCalled(); expect(h.releaseWriter).not.toHaveBeenCalled();
      expect(h.rows.size).toBe(2); expect(h.credentials).not.toHaveBeenCalled(); expect(h.prepare).not.toHaveBeenCalled();
    } finally { release(); await result; }
  });
  it("notifies finalization before restoring its saved native result without executing or preparing", async () => {
    const f = await savedNativeFixture(); releasedResult();
    f.onFinalizing = vi.fn(() => { h.events.push("native-finalizing"); });
    const restore = h.restore.getMockImplementation()!;
    h.restore.mockImplementationOnce(async (...args) => { h.events.push("native-restore"); return restore(...args); });
    expect(await runTaskAxNativeAgent(f)).toBe(0);
    expect(f.onFinalizing).toHaveBeenCalledOnce(); expect(h.restore).toHaveBeenCalledOnce();
    expect(h.events.indexOf("native-finalizing")).toBeLessThan(h.events.indexOf("native-restore"));
    expect(h.nativeExecution).not.toHaveBeenCalled(); expect(h.credentials).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled(); expect(h.tokens).not.toHaveBeenCalled(); expect(h.refresh).not.toHaveBeenCalled();
  });
  it.each(["before-run", "after-exit"])("retains reservations without finalization notification when cancelled %s", async when => {
    const f = await savedNativeFixture(), cancel = new AbortController(), reason = Error("explicit user cancellation");
    f.options.abortSignal = cancel.signal; f.onFinalizing = vi.fn();
    if (when === "before-run") cancel.abort(reason);
    else {
      const execute = h.nativeExecution.getMockImplementation()!;
      h.nativeExecution.mockImplementationOnce(async (...args) => { const exit = await execute(...args); cancel.abort(reason); return exit; });
    }
    await expect(runTaskAxNativeAgent(f)).rejects.toThrow(reason.message);
    expect(f.onFinalizing).not.toHaveBeenCalled(); expect(h.refresh).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled(); expect(h.unstarted).not.toHaveBeenCalled(); expect(h.rows.size).toBe(2);
    expect(h.nativeExecution).toHaveBeenCalledTimes(when === "before-run" ? 0 : 1);
  });
});

/** Only control-flow/DB-boundary mocks; no actual Guest or credential release. */
describe("AX original prebootstrap failure release recovery", () => {
  async function failedFixture(method: "oauth" | "apiKey" = "oauth") {
    const f = await savedFixture(false, method), plan = h.record.plan;
    h.record = syntheticBootstrapFailureRecord({ version: 1, plan, phase: "running", processId: "managed-owner", ownerPid: 2,
      initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" } });
    f.runtime.pins = structuredClone(h.record.plan.pins); saveTaskRecord();
    const provider = h.task.payload.providerResolved;
    h.state = createTaskControl(h.record.plan.launch, hash({ id: h.task.id, agent: h.task.agent, projectId: 1, mergeRequestIid: 7, issueIid: null,
      headSha: null, generation: null, workspacePath: h.task.workspacePath, actor: h.task.triggerActor,
      provider: { actual: provider.actual, credentialId: provider.credentialId, nativeMethod: provider.nativeMethod, model: provider.model },
      execution: { backend: "ax", execution: h.record.plan.execution } }));
    h.task.payload.runnerControlledBackend = { version: 1, taskId: h.task.id, backend: "ax", kind: "dedicated-task-guest", state: "ready",
      ref: h.record.plan.launch.route, receipt: { hash: h.record.plan.isolationPolicy.receiptHash } };
    h.events = []; h.acquire.mockClear(); return f;
  }
  async function terminalFailureFixture(method: "oauth" | "apiKey" = "apiKey") {
    const f = await failedFixture(method), native = h.rows.get(axNativeCredentialKey("codex", "selected"));
    h.task.status = "CANCELLED";
    h.task.payload.runnerControlledBootstrapFailureStop = createTaskControlledBootstrapFailureStopAttestation(h.task.id, h.state, h.record);
    h.claimCleanup.mockImplementation(async () => h.task);
    f.config.credentialsRootHost = "/synthetic-host";
    (f.store as any).getCredential = vi.fn(async () => ({ id: "selected", method: method === "apiKey" ? "apikey" : "oauth", storageDir: "selected" }));
    (f.db as any).task = { updateMany: vi.fn(async () => ({ count: 1 })) };
    (f.db.axCredentialReservation as any).findMany = vi.fn(async () => [...h.rows.values()]);
    h.nativeExecution.mockResolvedValue(1);
    const input = { store: f.store, db: f.db, config: f.config, guest: f.guest, taskId: f.taskId, timeoutMs: f.timeoutMs, redactor: f.redactor };
    return { f, native, input };
  }
  it("revalidates unchanged terminal bootstrap auth even when the original sync ACK is already complete", async () => {
    const { native, input } = await terminalFailureFixture(); native.syncComplete = true;
    h.write.mockImplementation(async () => "already-completed");
    expect(await cleanupTaskAxNativeAgent(input)).toBe("released");
    expect(h.readRefresh).toHaveBeenCalledTimes(2); expect(h.write).toHaveBeenCalledOnce();
    expect(h.rows.size).toBe(0); expect(h.acquire).not.toHaveBeenCalled(); expect(h.factory).toBeUndefined();
  });
  it.each(["already-synced changed", "method changed"])("retains terminal bootstrap reservations with %s source evidence", async fault => {
    const { f, native, input } = await terminalFailureFixture();
    const active = { id: "selected", agent: "codex", method: "apikey", disabledReason: null, storageDir: "selected" };
    if (fault === "already-synced changed") { native.syncComplete = true; h.write.mockImplementation(async () => "already-completed"); h.readRefresh.mockResolvedValue({ status: "refreshed" }); }
    if (fault === "disabled") (f.db.agentCredential.findUnique as any).mockResolvedValue({ ...active, disabledReason: "owner_blocked" });
    if (fault === "disabled during read") h.readRefresh.mockImplementation(async () => {
      (f.db.agentCredential.findUnique as any).mockResolvedValue({ ...active, disabledReason: "owner_blocked" }); return { status: "unchanged" };
    });
    if (fault === "method changed") (f.db.agentCredential.findUnique as any).mockResolvedValue({ ...active, method: "oauth" });
    if (fault === "directory changed") (f.db.agentCredential.findUnique as any).mockResolvedValue({ ...active, storageDir: "other" });
    const checkpoint = structuredClone(h.task.runnerExecution);
    await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow();
    expect(h.rows.size).toBe(2); expect(h.task.runnerExecution).toEqual(checkpoint);
    expect(h.release).not.toHaveBeenCalled(); expect(h.releaseWriter).not.toHaveBeenCalled(); expect(h.acquire).not.toHaveBeenCalled();
  });
  // D-72 MR-6: an API key credential deleted, disabled or moved since the failed bootstrap no longer keeps its reservation
  // forever. Nothing is written back (an API key never is): the write only settles the reservation, which is then released.
  it.each([["disabled", "disabled"], ["disabled during read", "disabled"], ["directory changed", "moved"], ["deleted", "deleted"]] as const)(
    "releases terminal bootstrap reservations whose API key credential was %s, writing nothing back", async (fault, reason) => {
      const { f, input } = await terminalFailureFixture();
      const active = { id: "selected", agent: "codex", method: "apikey", disabledReason: null, storageDir: "selected" };
      if (fault === "disabled") (f.db.agentCredential.findUnique as any).mockResolvedValue({ ...active, disabledReason: "owner_blocked" });
      if (fault === "disabled during read") h.readRefresh.mockImplementation(async () => {
        (f.db.agentCredential.findUnique as any).mockResolvedValue({ ...active, disabledReason: "owner_blocked" }); return { status: "unchanged" };
      });
      if (fault === "directory changed") (f.db.agentCredential.findUnique as any).mockResolvedValue({ ...active, storageDir: "other" });
      if (fault === "deleted") (f.db.agentCredential.findUnique as any).mockResolvedValue(null);
      const addLog = vi.fn(async () => undefined); (f.store as any).addLog = addLog;
      h.release.mockClear(); h.releaseWriter.mockClear();

      expect(await cleanupTaskAxNativeAgent(input)).toBe("released");

      expect(h.rows.size).toBe(0);
      expect(h.release).toHaveBeenCalledOnce(); expect(h.releaseWriter).toHaveBeenCalledOnce(); expect(h.acquire).not.toHaveBeenCalled();
      expect(addLog).toHaveBeenCalledWith(h.task.id, "system", expect.stringContaining(
        { disabled: "已被停用", moved: "改了存放位置", deleted: "已被删除" }[reason]));
    });
  it("persists the pristine stop marker before unchanged sync and reports original failure", async () => {
    const f = await failedFixture();
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("Controlled runtime failed before native start: unsafe_directory");
    expect(h.acquire).not.toHaveBeenCalled(); expect(h.rows.size).toBe(0);
    expect(h.events).toEqual(["persist-stop", "tokens-after-stop", "sweep", "verify-unchanged", "sync", "release-native", "release-failed-writer"]);
    expect(h.task.payload.runnerControlledBootstrapFailureStop).toMatchObject({ reason: "bootstrap_guard_failed", controlRevision: 0 });
    expect(h.state.initial).toBeUndefined(); expect(h.state.native).toBeUndefined(); expect(h.state.completion).toBeUndefined();
    expect(h.task.runnerExecution.exitCode).toBe(1); expect(h.factory).toBeUndefined();
    h.events = []; h.refresh.mockClear();
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("Controlled runtime failed before native start");
    expect(h.acquire).not.toHaveBeenCalled(); expect(h.refresh).not.toHaveBeenCalled(); expect(h.events).toEqual([]);
  });
  it("uses the positive original release result after a lost native or writer release reply without reacquiring", async () => {
    const f = await failedFixture(); const release = h.release.getMockImplementation()!;
    h.release.mockImplementationOnce(async (...args) => { await release(...args); throw Error("synthetic lost native release ACK"); });
    await expect(runTaskAxControlledAgent(f)).rejects.toHaveProperty("code", "ax_agent_execution_pending");
    expect(h.rows.size).toBe(1); expect(h.task.payload.axNativeResult.agentResult.exitCode).toBe(1);
    h.events = []; h.refresh.mockClear();
    const writerRelease = h.releaseWriter.getMockImplementation()!;
    h.releaseWriter.mockImplementationOnce(async (...args) => { await writerRelease(...args); throw Error("synthetic lost writer release ACK"); });
    await expect(runTaskAxControlledAgent(f)).rejects.toHaveProperty("code", "ax_agent_execution_pending");
    expect(h.rows.size).toBe(0);
    await expect(runTaskAxControlledAgent(f)).rejects.toThrow("Controlled runtime failed before native start");
    expect(h.acquire).not.toHaveBeenCalled(); expect(h.refresh).not.toHaveBeenCalled();
  });
  it.each(["control changed", "missing native", "wrong reservation", "missing writer", "missing result", "changed credentials", "sync unknown", "guard unknown", "dispatch intent"])("retains the original failure with %s", async fault => {
    const f = await failedFixture(), key = axNativeCredentialKey("codex", "selected");
    if (fault === "control changed") h.state.revision++;
    if (fault === "missing native" || fault === "missing result") h.rows.delete(key);
    if (fault === "wrong reservation") h.rows.get(key).executionJson.requestHash = hash("different original request");
    if (fault === "missing writer") h.rows.delete(axMergeRequestWriterKey(1, 7));
    if (fault === "changed credentials") h.readRefresh.mockResolvedValue({ status: "refreshed" });
    if (fault === "sync unknown") h.syncUnknown = true;
    if (fault === "guard unknown") h.record.plan.pins.bridgeModuleHash = hash("unknown guard image");
    if (fault === "dispatch intent") h.record.initialize = { state: "DISPATCHING" };
    const before = structuredClone(h.task.runnerExecution), size = h.rows.size;
    await expect(runTaskAxControlledAgent(f)).rejects.toHaveProperty("code", "ax_agent_execution_pending");
    expect(h.rows.size).toBe(size); expect(h.acquire).not.toHaveBeenCalled(); expect(h.task.runnerExecution).toEqual(before);
    expect(h.release).not.toHaveBeenCalled(); expect(h.releaseWriter).not.toHaveBeenCalled();
  });
});
