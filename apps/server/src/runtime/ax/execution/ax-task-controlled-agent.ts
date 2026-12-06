import path from "node:path";
import { Prisma } from "@prisma/client";
import type { BatchExecutionOptions } from "@ci-agent/runner";
import { requestedBatchResumeId } from "@ci-agent/runner/src/commands.ts";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { axBrowserArtifactEnvironment, axExecutionDirectory, type AxExecution, type AxPrivateFile } from "@ci-agent/runner/src/ax/execution.ts";
import { composeRedactors, createTaskRedactor, type SecretRedactor } from "@ci-agent/shared";
import type { AppConfig } from "../../../config.ts";
import type { TaskStore } from "../../../store.ts";
import { assertInjectionUnderEnforce, type CredentialInjection } from "../../../credential-injection.ts";
import { credentialServerDir } from "../../../credential-dirs.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import { importAxBrowserScreenshot } from "../browser-artifact.ts";
import { prepareAxCredentialFiles } from "../credentials/ax-credential-files.ts";
import { persistAxCredentialRefresh, readAxCredentialRefresh, readAxExecutionCredentialTokens } from "../credentials/ax-credential-refresh.ts";
import { acquireAxCredentialReservation, axNativeCredentialKey, AxCredentialBusyError,
  bindAxCredentialExecution, restoreAxNativeAgentResult, releaseAxCredentialReservation,
  releaseAxUnstartedCredentialReservation, writeAxReservedCredential } from "../../../ax-credential-reservation.ts";
import { acquireAxWorkspaceWriter, axAgentStageWriterClaim, findAxWorkspaceWriterRow, isAxReadOnlySnapshotTask, readAxMrAgentResult, releaseAxWorkspaceWriter } from "../workspace/ax-workspace-writer.ts";
import { AxAgentExecutionPendingError, AxMrWriterBusyError, taskAxAgentExecutionId } from "../../../ax-task-agent.ts";
import { databaseClock, taskFromRow } from "../../../prisma-store.ts";
import { sameAxExecution } from "./checkpoint.ts";
import { AX_WORKSPACE_ROOT } from "../workspace/ax-workspace.ts";
import { taskControlHash, createTaskControlWriterHeadProof, failedFinalTurn, assertTaskControlTaskSnapshot, type PrismaTaskControlStore, type TaskControlState, type TaskControlAxMrWriteScope } from "../../../task-control.ts";
import { taskWritesToRepo } from "../../../worker-support/issue-plan.ts";
import { createTaskControlledStopAttestation, createTaskControlledFailureStopAttestation, createTaskControlledBootstrapFailureStopAttestation, assertTaskControlledBootstrapFailureStop, assertTaskControlledBootstrapFailureState, type TaskControlledStopAttestation,
  type TaskControlledFailureStopAttestation } from "../../../task-controlled-retention.ts";
import { controlledMrFailureReleaseGuard, type ControlledMrLocalProof } from "../../../task-controlled-writer.ts";
import { ControlledTaskRuntimeFactory, prepareControlledRuntime, createAxControlledPersistence, createAxControlledTransport,
  assertControlledRuntimeTransition, assertControlledBootstrapFailure, type PreparedControlledRuntime } from "../../../task-control-runtime.ts";
import type { ControlledRuntimeRecord, ControlledRuntimePlan, ControlledRuntimePins, ControlledRuntimeIsolationPolicy } from "../../../task-control-types.ts";
import { runControlledTaskWorker, ControlledWorkerHandoffFailedError, type ControlledTaskWorkerInput } from "../../../task-control-worker.ts";

type ControlStore = ControlledTaskWorkerInput["controlStore"] & Pick<PrismaTaskControlStore, "registerLaunch">;
export interface AxControlledAgentInput {
  store: TaskStore; db: Parameters<typeof acquireAxCredentialReservation>[0]; config: AppConfig;
  guest: AxGuestClient; taskRef: AxTaskRef; taskId: string; runOwner: string; stage: string;
  options: BatchExecutionOptions & { codexResumeSessionId?: string }; injection?: CredentialInjection; privateFiles?: AxPrivateFile[];
  timeoutMs: number; redactor: SecretRedactor; controlStore: ControlStore;
  /** Immutable backend creation/image evidence, never a later census or CLI input. */
  runtime: { pins: ControlledRuntimePins; isolationPolicy: ControlledRuntimeIsolationPolicy;
    executable: string; executableHash: string; model: string; modelProvider: string;
    assertPrepared(plan: ControlledRuntimePlan): Promise<void> };
  assertRunnable?: () => Promise<void>;
  /** The Worker stops shutdown aborts once durable completion is being finalized. */
  onFinalizing?: () => void;
  writeScope?: TaskControlAxMrWriteScope;
  verifyWriterHeadChange?: (state: TaskControlState, local: ControlledMrLocalProof) => Promise<void>;
}

/** The original Task retains its claim, credential and MR writer. This adapter
 * does not create a Session/Task, dispatch legacy exec or report a result. */
export async function runTaskAxControlledAgent(input: AxControlledAgentInput): Promise<number> {
  const task = await input.store.getTask(input.taskId), injection = input.injection;
  const saved = (task?.runnerExecution as NonNullable<typeof task>["runnerExecution"] & { controlledRuntime?: ControlledRuntimeRecord })?.controlledRuntime;
  function initialFailure(message: string): never { const error = new Error(message); if (saved) throw new AxAgentExecutionPendingError(error); throw error; }
  try { input.options.abortSignal?.throwIfAborted(); } catch (error) { if (saved) throw new AxAgentExecutionPendingError(error); throw error; }
  if (!task || task.status !== "RUNNING" || task.runOwner !== input.runOwner
    || !(Date.parse(task.runClaimUntil ?? "") > (await databaseClock(input.db)).getTime())) {
    initialFailure("AX controlled agent requires a live Task claim");
  }
  const actor = task.approvalActor ?? task.triggerActor, resolved = providerResolvedFromTask(task);
  if (saved?.plan.launch.writeScope && !saved.plan.pins.gitProof) initialFailure("AX controlled writer has no frozen build-time Git proof pins");
  const method = resolved?.nativeMethod === "apiKey" ? "apikey" : resolved?.nativeMethod;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.stage) || task.agent !== "codex" || input.options.agent !== "codex"
    || input.options.taskId !== task.id || !task.workspacePath?.startsWith(`${AX_WORKSPACE_ROOT}/repositories/`)
    || input.options.workspaceContainerPath !== task.workspacePath || input.options.projectPath !== task.project.pathWithNamespace
    || !Number.isSafeInteger(actor?.gitlabUserId) || (actor?.gitlabUserId ?? 0) < 1 || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 2_147_483_647) {
    initialFailure("AX controlled agent differs from the prepared task workspace or actor");
  }
  // The model is bound in the controlled launch. Only its exact legacy pair
  // may be dropped, and only one reasoning preference can reach the bridge.
  const [effortOverride, conflictingOverride] = (input.options.codexConfigOverrides ?? [])
    .filter(value => value !== `model=${input.runtime.model}`);
  const reasoningEffort = /^model_reasoning_effort=(low|medium|high|xhigh)$/.exec(effortOverride ?? "")?.[1] as
    "low" | "medium" | "high" | "xhigh" | undefined;
  if (requestedBatchResumeId(input.options) || conflictingOverride !== undefined ||
    (effortOverride !== undefined && reasoningEffort === undefined) || input.options.extraArgs?.length
    || input.options.executables?.codex && input.options.executables.codex !== input.runtime.executable) {
    initialFailure("AX controlled agent does not support legacy resume or additional native arguments");
  }
  // Phase 2 2.3-2: a read-only snapshot task (review view, comparison) never takes the controlled launch. It holds no MR
  // writer, while the controlled stop and release paths expect an MR task's native and writer rows as a pair
  // (ax-controlled-backend-stop.ts reservation keys); its sandbox is decided apart from prepareAxTask (2.3-5).
  if (isAxReadOnlySnapshotTask(task)) initialFailure("AX controlled launch does not run read-only snapshot tasks");
  const executionId = taskAxAgentExecutionId(task.id, input.stage), previous = task.runnerExecution;
  if (previous && (previous.execution.task.name !== input.taskRef.name || previous.execution.task.atespace !== input.taskRef.atespace)) {
    throw new AxAgentExecutionPendingError(new Error("AX controlled agent cannot move to another sandbox"));
  }
  const claim = { key: axNativeCredentialKey("codex", injection?.credentialId), taskId: task.id, runOwner: input.runOwner, attemptId: executionId };
  const writerClaim = axAgentStageWriterClaim(task, claim);
  // A stopped original execution must never reacquire a native/MR reservation
  // after a lost release ACK. Its immutable marker and positive native result
  // are the only authority for completing that same failure.
  if (saved?.bootstrapFailure) {
    try { await finalizeBootstrapFailure(saved); } catch (error) { throw new AxAgentExecutionPendingError(error); }
    throw new Error(`Controlled runtime failed before native start: ${saved.bootstrapFailure.reason}`);
  }
  const writerRow = writerClaim ? await acquireAxWorkspaceWriter(input.db, writerClaim).catch(error => {
    if (saved) throw new AxAgentExecutionPendingError(error); throw error;
  }) : undefined;
  if (writerClaim && !writerRow) throw new AxAgentExecutionPendingError(new AxMrWriterBusyError());
  const writer = writerClaim && writerRow ? { ...writerClaim, token: writerRow.token } : undefined;
  const taskResult = readAxMrAgentResult(((task.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult ?? null) as Parameters<typeof readAxMrAgentResult>[0]);
  if ((writer && (readAxMrAgentResult(writerRow!.executionJson) || taskResult)) || (!writer && taskResult)) {
    const result = await restoreAxNativeAgentResult(input.db, writer ?? claim, writer).catch(error => { throw new AxAgentExecutionPendingError(error); });
    if (result.exitCode !== 0) throw new AxAgentExecutionPendingError(new Error("AX controlled native result did not complete successfully"));
    // A lost reply after native release must not skip the durable stop marker
    // needed once the original postflight overwrites its execution checkpoint.
    try {
      const state = await input.controlStore.get(task.id);
      const markers = task.payload as { runnerControlledStop?: TaskControlledStopAttestation; runnerControlledFailureStop?: TaskControlledFailureStopAttestation } | undefined;
      const stop = state?.failure ? markers?.runnerControlledFailureStop : markers?.runnerControlledStop;
      if (!state || !saved && !stop) throw new Error("AX controlled released result has no confirmed stop identity");
      const record = saved ?? stop!.record;
      await persistStop(state, record);
      if (state.failure) { await releaseFailureWriter(state); return 1; }
      // The native owner exits 0 after a confirmed stop even when Codex failed
      // the turn; recovery must report that failure like the first attempt.
      if (failedFinalTurn(state)) return 1;
      await collectScreenshot(record.plan.execution, input.options.abortSignal);
    } catch (error) { throw new AxAgentExecutionPendingError(error); }
    return result.exitCode;
  }
  try {
    if (resolved?.actual !== "default" || !["oauth", "apiKey"].includes(resolved.nativeMethod ?? "") || !injection
      || resolved.credentialId !== injection.credentialId || injection.agent !== "codex" || injection.method !== method
      || resolved.model !== undefined && resolved.model !== input.runtime.model) {
      throw new Error("AX controlled agent requires the task's selected native credential");
    }
    assertInjectionUnderEnforce(injection, "default");
    if (saved) {
      assertControlledRuntimeTransition(saved, saved);
      if (saved.plan.execution.executionId !== executionId || !sameAxExecution(saved.plan.execution, previous!.execution)) {
        throw new Error("AX controlled checkpoint differs from the stable agent attempt");
      }
    } else if (previous && (previous.phase !== "exited" || previous.exitCode !== 0 || previous.execution.executionId === executionId)) {
      throw new Error("AX controlled agent cannot replace an existing execution intent");
    }
    await checkCredential();
  } catch (error) {
    if (writer && !writerRow!.executionJson && !saved) await releaseAxUnstartedCredentialReservation(input.db, writer);
    if (saved || writerRow?.executionJson || previous && previous.phase !== "exited") throw new AxAgentExecutionPendingError(error);
    throw error;
  }
  const row = await acquireAxCredentialReservation(input.db, claim).catch(async error => {
    if (writer && !writerRow!.executionJson && !saved) await releaseAxUnstartedCredentialReservation(input.db, writer);
    if (saved) throw new AxAgentExecutionPendingError(error);
    throw error;
  });
  if (!row) {
    if (writer && !writerRow!.executionJson && !saved) await releaseAxUnstartedCredentialReservation(input.db, writer);
    throw new AxAgentExecutionPendingError(new AxCredentialBusyError());
  }
  const reservation = { ...claim, token: row.token };
  let prepared: PreparedControlledRuntime | undefined, plan: ControlledRuntimePlan;
  if (saved) {
    plan = saved.plan;
  } else {
    if (row.executionJson) throw new AxAgentExecutionPendingError(new Error("AX controlled reservation has no matching saved runtime intent"));
    try {
      // AX rebase prepares a local candidate. The Worker publishes it after the controlled stop.
      const mergeRequest = task.mergeRequest;
      if (mergeRequest && task.trigger !== "CI_REBASE" && taskWritesToRepo(task) && (!input.runtime.pins.gitProof || !input.writeScope || input.writeScope.trigger !== task.trigger
        || input.writeScope.projectId !== task.project.id || input.writeScope.mergeRequestIid !== mergeRequest.iid
        || input.writeScope.headSha !== task.headSha || input.writeScope.generation !== task.generation
        || input.writeScope.sourceBranch !== mergeRequest.sourceBranch || input.writeScope.targetBranch !== mergeRequest.targetBranch
        || mergeRequest.sourceProject && input.writeScope.sourceProjectId !== mergeRequest.sourceProject.id)) {
        throw new Error("AX controlled writer requires its authenticated original MR launch facts");
      }
      const credentials = await prepareAxCredentialFiles({ config: input.config, agent: "codex", injection,
        executionRoot: AX_WORKSPACE_ROOT, executionId, actualProvider: "default" });
      const privateFiles = credentials.privateFiles.map(file => ({ ...file, path: file.path.startsWith(".codex/") ? `home/${file.path}` : file.path }));
      // The upstream SOCKS URL travels as the execution's own hashed input
      // (prepareControlledRuntime -> socksProxyUrl). The sealed environment
      // only carries the fixed marker path the bridge requires, never the URL.
      const proxyMarker: Record<string, string> = credentials.socksProxyUrl === undefined ? {}
        : { CI_AGENT_AX_SOCKS_PROXY_FILE: `${axExecutionDirectory(AX_WORKSPACE_ROOT, executionId)}/private/network/socks-proxy-url` };
      const preparation: Parameters<typeof prepareControlledRuntime>[0] & { environment: Record<string, string> } = {
        backend: "ax", route: input.taskRef, binding: { taskId: task.id, userId: actor!.gitlabUserId!, credentialId: injection!.credentialId,
          provider: "default", model: input.runtime.model, modelProvider: input.runtime.modelProvider, cwd: task.workspacePath! },
        executionRoot: AX_WORKSPACE_ROOT, executionId, executable: input.runtime.executable, executableHash: input.runtime.executableHash,
        // Preserve the original --yolo task behavior inside its dedicated AX
        // sandbox, including Git/network tools. CLI input cannot change this.
        sandbox: "danger-full-access", ...(reasoningEffort ? { reasoningEffort } : {}),
        pins: input.runtime.pins, isolationPolicy: input.runtime.isolationPolicy,
        ...(input.writeScope ? { writeScope: input.writeScope } : {}),
        environment: { GITLAB_PROJECT: task.project.pathWithNamespace, ...(input.options.sourceBranch ? { GITLAB_PROJECT_BRANCH: input.options.sourceBranch } : {}),
          ...input.options.env, ...credentials.env, ...proxyMarker,
          ...axBrowserArtifactEnvironment(input.options.env, axExecutionDirectory(AX_WORKSPACE_ROOT, executionId)) }, privateFiles: [...privateFiles, ...input.privateFiles ?? []],
        ...(credentials.socksProxyUrl !== undefined ? { socksProxyUrl: credentials.socksProxyUrl } : {}),
      };
      prepared = prepareControlledRuntime(preparation); plan = prepared.plan;
    } catch (error) {
      await releaseAxUnstartedCredentialReservation(input.db, reservation);
      if (writer && !writerRow!.executionJson) await releaseAxUnstartedCredentialReservation(input.db, writer);
      throw error;
    }
  }
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(new Error("AX controlled task timeout")), input.timeoutMs);
  timer.unref();
  const abort = () => controller.abort(input.options.abortSignal?.reason);
  input.options.abortSignal?.addEventListener("abort", abort, { once: true });
  if (input.options.abortSignal?.aborted) abort();
  let redactor = input.redactor;
  try {
    assertPlan(plan);
    // The existing writer's old stage is confirmed against the still-saved
    // exited checkpoint. A new prepared CAS would remove that authority.
    // This binds sealed identities only: no upload, process or model starts.
    if (prepared && writer && writerRow!.executionJson) {
      if (!previous || previous.phase !== "exited" || previous.exitCode !== 0
        || !sameAxExecution(writerRow!.executionJson as unknown as AxExecution, previous.execution)) {
        throw new Error("AX controlled writer does not match its exited workspace stage");
      }
      await assertRunnable(); await bindAxCredentialExecution(input.db, reservation, plan.execution);
      await bindAxCredentialExecution(input.db, writer, plan.execution); await checkHeld(true);
    }
    const runtimeClaim = { taskId: task.id, runOwner: input.runOwner };
    const persistence = createAxControlledPersistence({ store: input.store, claim: runtimeClaim,
      registerLaunch: async launch => { await input.controlStore.registerLaunch({ ...runtimeClaim, launch }); } });
    const transport = createAxControlledTransport(input.guest, { ownerTimeoutMs: input.timeoutMs,
      assertPrepared: async actual => { assertPlan(actual); await assertRunnable(); await input.runtime.assertPrepared(actual); } });
    const factory = new ControlledTaskRuntimeFactory(plan, persistence, transport, {
      assertHeld: async launch => { if (taskControlHash(launch) !== taskControlHash(plan.launch)) throw new Error("AX controlled reservation launch changed");
        await assertRunnable(); await checkHeld(false); },
      assertBootstrapFailureScope: async launch => {
        if (taskControlHash(launch) !== taskControlHash(plan.launch)) throw new Error("AX bootstrap failure launch changed");
        await assertRunnable(); await checkHeld(true);
        const state = await input.controlStore.get(task.id), current = await input.store.getTask(task.id);
        if (!state || !current) throw new Error("AX bootstrap failure lost its original intent");
        assertTaskControlledBootstrapFailureState(task.id, state, launch);
        assertTaskControlTaskSnapshot(current, state, plan.execution);
      },
      bindExecution: async launch => { if (taskControlHash(launch) !== taskControlHash(plan.launch)) throw new Error("AX controlled reservation launch changed");
        await assertRunnable(); await bindAxCredentialExecution(input.db, reservation, plan.execution);
        if (writer) await bindAxCredentialExecution(input.db, writer, plan.execution); await checkHeld(true); },
    });
    const withLiveRedaction = async (snapshot: Awaited<ReturnType<typeof factory.recover>>) => {
      if (snapshot.record.phase === "running" && snapshot.record.frozen && snapshot.record.isolationRoles) {
        redactor = composeRedactors(input.redactor, createTaskRedactor({ secrets: await readAxExecutionCredentialTokens(input.guest, plan.execution, "codex", snapshot.record) }));
      }
      return snapshot;
    };
    const workerFactory: ControlledTaskWorkerInput["factory"] = { plan: factory.plan,
      launch: async value => withLiveRedaction(await factory.launch(value)), recover: async () => withLiveRedaction(await factory.recover()),
      freshThreadReceipt: value => factory.freshThreadReceipt(value), coordinatorRuntime: value => factory.coordinatorRuntime(value),
      collectCensusPair: () => factory.collectCensusPair() };
    await runControlledTaskWorker({ factory: workerFactory, controlStore: input.controlStore, claim: runtimeClaim, prepared, prompt: input.options.prompt,
      ...(input.verifyWriterHeadChange ? { proveWriterHeadChange: async state => {
        const local = await factory.probeWriterHead({ gitlabUrl: input.config.gitlabUrl, gitlabToken: "", defaultBranch: input.config.defaultBranch,
          gitUserName: input.config.agentGitUserName, gitUserEmail: input.config.agentGitUserEmail, gitCoAuthorPolicy: input.config.agentGitCoAuthorPolicy });
        await input.verifyWriterHeadChange!(state, local);
        return createTaskControlWriterHeadProof(state, input.runOwner, local);
      } } : {}),
      finalizeFailure: async (state, signal) => {
        await verifyFailureRemote(state);
        signal.throwIfAborted();
        input.onFinalizing?.();
        const quiet = state.activeTurn!.quiescence!, native = state.native!;
        const stopped = await factory.finalizeFailedHandoff({ failureHash: taskControlHash(state.failure), quietFence: {
          journalCursor: quiet.journalCursor, turnEndReceiptHash: quiet.turnEndReceiptHash, turnId: quiet.turnId, epoch: quiet.epoch,
          threadId: native.threadId, nativeBirthHash: native.birthTime } });
        if (stopped.record.phase !== "exited" || stopped.record.shutdown?.state !== "CONFIRMED") return { state: "pending" };
        await syncReleaseAndPersist(state, stopped.record, signal);
        await releaseFailureWriter(state);
        return { state: "confirmed", failureHash: taskControlHash(state.failure) };
      },
      signal: controller.signal, assertRunnable, redact: text => redactor.redact(text), finalize: async ({ state, signal }) => {
        const quiet = state.activeTurn?.quiescence;
        if (!quiet || !state.native) return { state: "pending" };
        signal.throwIfAborted();
        input.onFinalizing?.();
        const stopped = await factory.finalizeCompleted({ completionHash: taskControlHash(state.completion), quietFence: {
          journalCursor: quiet.journalCursor, turnEndReceiptHash: quiet.turnEndReceiptHash, turnId: quiet.turnId, epoch: quiet.epoch,
          threadId: state.native.threadId, nativeBirthHash: state.native.birthTime } });
        if (stopped.record.phase !== "exited" || stopped.record.shutdown?.state !== "CONFIRMED") return { state: "pending" };
        assertControlledRuntimeTransition(stopped.record, stopped.record);
        await assertRunnable(); await checkHeld(true);
        redactor = composeRedactors(input.redactor, createTaskRedactor({ secrets: await readAxExecutionCredentialTokens(input.guest, plan.execution, "codex", stopped.record) }));
        const swept = await input.store.redactStoredTaskText(task.id, { text: redactor, snapshot: redactor });
        if (swept.logScanTruncated) throw new Error("AX controlled log redaction did not complete");
        const sync = resolved!.nativeMethod === "oauth"
          ? await persistAxCredentialRefresh(input.db, reservation, { store: input.store, config: input.config, injection, guest: input.guest,
            taskId: task.id, runOwner: input.runOwner, actualProvider: "default", signal })
          : await writeAxReservedCredential(input.db, reservation, async () => {});
        const synced = await checkHeld(true);
        if (!synced.syncComplete) throw new Error("AX controlled credential synchronization is unconfirmed");
        await releaseAxCredentialReservation(input.db, reservation, writer);
        if (await input.db.axCredentialReservation.findUnique({ where: { key: reservation.key } })) throw new Error("AX controlled native reservation release is unconfirmed");
        await persistStop(state, stopped.record);
        return { state: "confirmed", taskId: task.id, executionId, requestHash: plan.execution.requestHash, nativeHash: taskControlHash(state.native),
          completionHash: taskControlHash(state.completion), stopReceiptHash: taskControlHash(stopped.record.shutdown.receipt),
          syncReceiptHash: taskControlHash({ key: reservation.key, token: reservation.token, attemptId: executionId, sync, syncComplete: synced.syncComplete,
            operation: synced.syncOperationToken }), releaseReceiptHash: taskControlHash({ key: reservation.key, taskId: task.id, attemptId: executionId, requestHash: plan.execution.requestHash, nativeAbsent: true }) };
      } });
    // The final AUTO turn was finalized either way; only a completed turn succeeds.
    const final = await input.controlStore.get(task.id);
    if (!final?.completion || final.activeTurn?.id !== final.completion.turnId || final.activeTurn.status !== "completed") return 1;
    await collectScreenshot(plan.execution, controller.signal);
    return 0;
  } catch (error) {
    if (error instanceof ControlledWorkerHandoffFailedError) return 1;
    const stopped = ((await input.store.getTask(task.id))?.runnerExecution as typeof previous & { controlledRuntime?: ControlledRuntimeRecord })?.controlledRuntime;
    if (stopped?.bootstrapFailure) {
      try { await finalizeBootstrapFailure(stopped); } catch (failure) { throw new AxAgentExecutionPendingError(failure); }
      // Ordinary Worker failure reporting now sees numeric original EXIT1 and
      // zero reservations; it does not manufacture a TaskControl completion.
      throw new Error(`Controlled runtime failed before native start: ${stopped.bootstrapFailure.reason}`);
    }
    throw new AxAgentExecutionPendingError(error);
  }
  finally { clearTimeout(timer); input.options.abortSignal?.removeEventListener("abort", abort); }

  async function collectScreenshot(execution: AxExecution, signal: AbortSignal | undefined): Promise<void> {
    if (input.stage === "initial" && task) {
      await importAxBrowserScreenshot({ ...input, task, execution, signal }).catch(() => undefined);
    }
  }

  async function finalizeBootstrapFailure(record: ControlledRuntimeRecord): Promise<void> {
    assertControlledRuntimeTransition(record, record); assertControlledBootstrapFailure(record); assertPlan(record.plan);
    if (resolved?.actual !== "default" || !["oauth", "apiKey"].includes(resolved.nativeMethod ?? "") || !injection
      || resolved.credentialId !== injection.credentialId || injection.agent !== "codex" || injection.method !== method) {
      throw new Error("AX bootstrap failure requires its original native credential");
    }
    assertInjectionUnderEnforce(injection, "default");
    const state = await input.controlStore.get(task!.id);
    if (!state) throw new Error("AX bootstrap failure has no original control intent");
    createTaskControlledBootstrapFailureStopAttestation(task!.id, state, record);
    await assertBootstrapRunnable();
    // This durable, state-bound stop marker precedes every credential effect.
    await persistStop(state, record);
    const native = await input.db.axCredentialReservation.findUnique({ where: { backend: "ax", key: claim.key } });
    const workspace = writerClaim ? await input.db.axCredentialReservation.findUnique({ where: { backend: "ax", key: writerClaim.key } }) : undefined;
    const exact = (row: typeof native, key: string) => row && row.key === key && row.taskId === task!.id && row.attemptId === executionId
      && !!row.token && !!row.executionJson && sameAxExecution(row.executionJson as unknown as AxExecution, record.plan.execution);
    if (native && !exact(native, claim.key) || workspace && !exact(workspace, writerClaim!.key) || native && writerClaim && !workspace) {
      throw new Error("AX bootstrap failure reservation changed its original execution");
    }
    const heldWriter = writerClaim && workspace ? { ...writerClaim, token: workspace.token } : undefined;
    if (native) {
      const heldNative = { ...claim, token: native.token };
      input.onFinalizing?.();
      const stoppedRedactor = composeRedactors(input.redactor, createTaskRedactor({ secrets: await readAxExecutionCredentialTokens(input.guest, record.plan.execution, "codex", record) }));
      const swept = await input.store.redactStoredTaskText(task!.id, { text: stoppedRedactor, snapshot: stoppedRedactor });
      if (swept.logScanTruncated) throw new Error("AX controlled log redaction did not complete");
      const refresh = { store: input.store, config: input.config, injection, guest: input.guest, taskId: task!.id,
        runOwner: input.runOwner, actualProvider: "default", signal: input.options.abortSignal };
      // Even an already-completed sync must re-prove unchanged source/Guest
      // credentials. A marker alone never substitutes for the fingerprint.
      if ((await readAxCredentialRefresh(refresh)).status !== "unchanged") throw new Error("AX bootstrap failure credentials changed");
      await assertBootstrapRunnable();
      if (resolved.nativeMethod === "oauth") await persistAxCredentialRefresh(input.db, heldNative, refresh);
      else await writeAxReservedCredential(input.db, heldNative, async () => {
        if ((await readAxCredentialRefresh(refresh)).status !== "unchanged") throw new Error("AX bootstrap failure credentials changed");
        await assertBootstrapRunnable();
      });
      await assertBootstrapRunnable();
      const synced = await input.db.axCredentialReservation.findUnique({ where: { backend: "ax", key: claim.key } });
      if (!exact(synced, claim.key) || synced?.token !== native.token || !synced.syncComplete) throw new Error("AX bootstrap failure credential synchronization is unconfirmed");
      await releaseAxCredentialReservation(input.db, heldNative, heldWriter);
      if (await input.db.axCredentialReservation.findUnique({ where: { key: claim.key } })) throw new Error("AX bootstrap failure native release is unconfirmed");
    }
    const current = await assertBootstrapRunnable();
    const result = readAxMrAgentResult(((current.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult ?? null) as Parameters<typeof readAxMrAgentResult>[0]);
    if (!result || result.exitCode !== 1 || !sameAxExecution(result.execution, record.plan.execution)
      || taskControlHash(result.providerResolved) !== taskControlHash((current.payload as { providerResolved?: unknown }).providerResolved)) {
      throw new Error("AX bootstrap failure has no positive original native release receipt");
    }
    if (heldWriter) await releaseAxWorkspaceWriter(input.db, heldWriter);
    if (writerClaim && await findAxWorkspaceWriterRow(input.db, writerClaim.key)) throw new Error("AX bootstrap failure writer release is unconfirmed");
    await assertBootstrapRunnable();

    async function assertBootstrapRunnable() {
      input.options.abortSignal?.throwIfAborted(); await input.assertRunnable?.(); await checkCredential();
      const current = await input.store.getTask(task!.id), actualState = await input.controlStore.get(task!.id);
      if (!current || current.status !== "RUNNING" || current.runOwner !== input.runOwner
        || !(Date.parse(current.runClaimUntil ?? "") > (await databaseClock(input.db)).getTime())
        || !actualState || taskControlHash(actualState) !== taskControlHash(state)) throw new Error("AX bootstrap failure lost its original live claim or control state");
      assertTaskControlTaskSnapshot(current, state!, record.plan.execution);
      const checkpoint = current.runnerExecution as NonNullable<typeof current.runnerExecution> & { controlledRuntime?: ControlledRuntimeRecord };
      if (checkpoint?.phase !== "exited" || checkpoint.exitCode !== 1 || checkpoint.processId !== record.processId
        || !sameAxExecution(checkpoint.execution, record.plan.execution) || taskControlHash(checkpoint.controlledRuntime) !== taskControlHash(record)
        || taskControlHash(checkpoint.offsets) !== taskControlHash(record.bootstrapFailure!.owner.offsets)) throw new Error("AX bootstrap failure stopped checkpoint changed");
      if (Object.prototype.hasOwnProperty.call(current.payload ?? {}, "runnerControlledBootstrapFailureStop")) {
        assertTaskControlledBootstrapFailureStop(current, { taskId: current.id, revision: state!.revision, epoch: state!.epoch,
          mode: state!.mode, bindingHash: state!.bindingHash, stateJson: actualState });
      }
      await input.runtime.assertPrepared(record.plan); input.options.abortSignal?.throwIfAborted();
      return current;
    }
  }

  async function verifyFailureRemote(state: TaskControlState): Promise<void> {
    const operation = state.operations.find(value => value.opId === state.failure?.opId), scope = state.launch.writeScope;
    if (!state.failure || !scope || !operation?.rejection || !input.verifyWriterHeadChange) throw new Error("AX failed handoff requires its canonical writer proof");
    await input.verifyWriterHeadChange(state, { baseSha: scope.headSha, sourceProjectId: scope.sourceProjectId, sourceBranch: scope.sourceBranch,
      finalHeadSha: operation.rejection.proof.finalHeadSha, attributionHash: operation.rejection.proof.attributionHash });
  }

  async function releaseFailureWriter(state: TaskControlState): Promise<void> {
    await verifyFailureRemote(state);
    const current = await input.store.getTask(input.taskId), actual = await input.controlStore.get(input.taskId);
    if (!current || !actual || taskControlHash(actual) !== taskControlHash(state)) throw new Error("AX failed handoff changed its frozen control state");
    const guard = controlledMrFailureReleaseGuard(current, actual);
    if (!writer) throw new Error("AX failed handoff lost its original workspace writer");
    const held = await findAxWorkspaceWriterRow(input.db, writer.key);
    if (held) await releaseAxWorkspaceWriter(input.db, writer, guard);
  }

  async function syncReleaseAndPersist(state: TaskControlState, record: ControlledRuntimeRecord, signal: AbortSignal): Promise<void> {
    assertControlledRuntimeTransition(record, record);
    await assertRunnable(); await checkHeld(true);
    redactor = composeRedactors(input.redactor, createTaskRedactor({ secrets: await readAxExecutionCredentialTokens(input.guest, plan.execution, "codex", record) }));
    const swept = await input.store.redactStoredTaskText(task!.id, { text: redactor, snapshot: redactor });
    if (swept.logScanTruncated) throw new Error("AX controlled log redaction did not complete");
    if (resolved!.nativeMethod === "oauth") await persistAxCredentialRefresh(input.db, reservation, { store: input.store, config: input.config, injection, guest: input.guest,
      taskId: task!.id, runOwner: input.runOwner, actualProvider: "default", signal });
    else await writeAxReservedCredential(input.db, reservation, async () => {});
    if (!(await checkHeld(true)).syncComplete) throw new Error("AX controlled credential synchronization is unconfirmed");
    await releaseAxCredentialReservation(input.db, reservation, writer);
    if (await input.db.axCredentialReservation.findUnique({ where: { key: reservation.key } })) throw new Error("AX controlled native reservation release is unconfirmed");
    await persistStop(state, record);
  }

  async function persistStop(state: TaskControlState, record: ControlledRuntimeRecord): Promise<void> {
    if (state.launch.writeScope && !record.plan.pins.gitProof) throw new Error("AX controlled writer has no frozen build-time Git proof pins");
    const marker = record.bootstrapFailure ? createTaskControlledBootstrapFailureStopAttestation(task!.id, state, record)
      : state.failure ? createTaskControlledFailureStopAttestation(task!.id, state, record) : createTaskControlledStopAttestation(task!.id, state, record);
    const markerKey = record.bootstrapFailure ? "runnerControlledBootstrapFailureStop" : state.failure ? "runnerControlledFailureStop" : "runnerControlledStop";
    await input.db.$transaction(async tx => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${task!.id} FOR UPDATE`);
      const current = await tx.task.findUnique({ where: { id: task!.id }, ...(record.bootstrapFailure ? {} : { select: {
        status: true, runOwner: true, runClaimUntil: true, payloadJson: true, runnerExecutionJson: true,
      } }) });
      if (!current || current.status !== "RUNNING" || current.runOwner !== input.runOwner
        || !(current.runClaimUntil && current.runClaimUntil > await databaseClock(tx))) throw new Error("AX controlled stop persistence lost the Task claim");
      const controls = await tx.$queryRaw<Array<{ revision: number; epoch: number; mode: string; bindingHash: string; stateJson: Prisma.JsonValue }>>(
        Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${task!.id} FOR UPDATE`);
      const control = controls[0];
      if (!control || control.revision !== state.revision || control.epoch !== state.epoch || control.mode !== state.mode
        || control.bindingHash !== state.bindingHash || taskControlHash(control.stateJson) !== marker.controlStateHash) {
        throw new Error("AX controlled stop persistence changed the original control state");
      }
      const payload = current.payloadJson && typeof current.payloadJson === "object" && !Array.isArray(current.payloadJson)
        ? current.payloadJson as Record<string, unknown> : {};
      if (!record.bootstrapFailure && Object.prototype.hasOwnProperty.call(payload, markerKey)) {
        if (taskControlHash(payload[markerKey]) !== taskControlHash(marker)) throw new Error("AX controlled stop attestation changed");
        return;
      }
      const checkpoint = current.runnerExecutionJson as unknown as { controlledRuntime?: ControlledRuntimeRecord } | null;
      if (!checkpoint?.controlledRuntime || taskControlHash(checkpoint.controlledRuntime) !== taskControlHash(record)) {
        throw new Error("AX controlled stop persistence lost the original stopped checkpoint");
      }
      if (record.bootstrapFailure) {
        const currentTask = taskFromRow(current as Parameters<typeof taskFromRow>[0]);
        assertTaskControlledBootstrapFailureStop({ ...currentTask, payload: { ...payload, [markerKey]: marker } }, { ...control, taskId: task!.id });
      }
      if (Object.prototype.hasOwnProperty.call(payload, markerKey)) {
        if (taskControlHash(payload[markerKey]) !== taskControlHash(marker)) throw new Error("AX controlled stop attestation changed");
        return;
      }
      await tx.task.update({ where: { id: task!.id }, data: { payloadJson: {
        ...payload, [markerKey]: marker,
      } as unknown as Prisma.InputJsonValue } });
      if (!(current.runClaimUntil > await databaseClock(tx))) throw new Error("AX controlled stop persistence expired the Task claim");
    }, { isolationLevel: "Serializable" });
  }

  function assertPlan(actual: ControlledRuntimePlan) {
    if (actual.launch.backend !== "ax" || actual.execution.executionId !== executionId || actual.launch.taskId !== task!.id || actual.launch.userId !== actor!.gitlabUserId
      || actual.launch.credentialId !== injection!.credentialId || actual.launch.provider !== "default" || actual.launch.cwd !== task!.workspacePath
      || actual.launch.model !== input.runtime.model || actual.launch.modelProvider !== input.runtime.modelProvider
      || actual.bridgeLaunch.executable !== input.runtime.executable || actual.launch.executableHash !== input.runtime.executableHash
      || actual.execution.task.name !== input.taskRef.name || actual.execution.task.atespace !== input.taskRef.atespace
      || taskControlHash(actual.pins) !== taskControlHash(input.runtime.pins) || taskControlHash(actual.isolationPolicy) !== taskControlHash(input.runtime.isolationPolicy)) {
      throw new Error("AX controlled runtime differs from its trusted backend binding");
    }
  }
  async function assertRunnable() {
    controller.signal.throwIfAborted(); await input.assertRunnable?.();
    const current = await input.store.getTask(task!.id), provider = current && providerResolvedFromTask(current);
    if (!current || current.status !== "RUNNING" || current.runOwner !== input.runOwner
      || !(Date.parse(current.runClaimUntil ?? "") > (await databaseClock(input.db)).getTime())
      || current.agent !== "codex" || current.workspacePath !== task!.workspacePath || provider?.actual !== resolved!.actual
      || provider?.nativeMethod !== resolved!.nativeMethod || provider?.credentialId !== resolved!.credentialId
      || (current.approvalActor ?? current.triggerActor)?.gitlabUserId !== actor!.gitlabUserId) throw new Error("AX controlled Task claim or attribution changed");
    await checkCredential(); controller.signal.throwIfAborted();
  }
  async function checkCredential() {
    if (!injection) throw new Error("AX controlled agent has no selected credential");
    const credential = await input.db.agentCredential.findUnique({ where: { id: injection.credentialId } });
    if (!credential || credential.agent !== "codex" || credential.method !== method || credential.disabledReason !== null || !injection.serverDir
      || path.resolve(credentialServerDir(input.config, credential.storageDir ?? credential.id)) !== path.resolve(injection.serverDir)) {
      throw new Error("AX controlled source is no longer an active native credential");
    }
  }
  async function checkHeld(bound: boolean) {
    const native = await input.db.axCredentialReservation.findUnique({ where: { backend: "ax", key: reservation.key } });
    const exact = (value: typeof native, owned: typeof reservation, requireBinding: boolean) => value && value.key === owned.key && value.token === owned.token
      && value.taskId === owned.taskId && (value.attemptId === owned.attemptId || (!requireBinding && owned.key === writer?.key))
      && (!requireBinding || !!value.executionJson && sameAxExecution(value.executionJson as unknown as AxExecution, plan.execution));
    if (!exact(native, reservation, bound || !!native?.executionJson)) throw new Error("AX controlled native reservation changed");
    if (writer) { const mr = await input.db.axCredentialReservation.findUnique({ where: { backend: "ax", key: writer.key } });
      if (!exact(mr, writer, bound || !!saved)) throw new Error("AX controlled MR writer reservation changed"); }
    return native!;
  }
}
