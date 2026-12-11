import { assertControlledBootstrapFailure, type ControlledRuntimeRecord } from "../../../task-control-runtime.ts";
import { assertTaskControlledBootstrapFailureStop, type TaskControlledRetentionRow } from "../../../task-controlled-retention.ts";
import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { databaseClock, taskFromRow } from "../../../prisma-store.ts";
import path from "node:path";
import { codexCommandOverrides, codexEvidenceAnswer } from "@ci-agent/runner/src/agents/codex.ts";
import type { AxClient, AxTask, AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { isAxGuestActorCrashReport, type AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { prepareAxAgentExecution, prepareAxCodexEvidenceExecution, prepareAxExecution, readAxExecutionReceipt, type AxExecution, type AxPrivateFile } from "@ci-agent/runner/src/ax/execution.ts";
import type { BatchExecutionOptions } from "@ci-agent/runner/src/agent-runner.ts";
import { requestedBatchForkId, requestedBatchResumeId, selectBatchContinuation, type RunnerCommandOptions } from "@ci-agent/runner/src/commands.ts";
import { composeRedactors, createShapeRedactor, createTaskRedactor, type SecretRedactor, type Task } from "@ci-agent/shared";
import { isAxTerminalCleanupStatus, type TaskQueueStore, type TaskStore } from "../../../store.ts";
import type { AppConfig } from "../../../config.ts";
import type { PrivateQuestionExecution, PrivateReviewQuestionTask } from "../../../ports/review-view-question.ts";
import { assertInjectionUnderEnforce, MissingCredentialInjectionError, resolveCredentialInjection, type CredentialInjection } from "../../../credential-injection.ts";
import { AxDeterministicRefusalError, axRefusal } from "../task/refusal.ts";
import { credentialServerDir } from "../../../credential-dirs.ts";
import { claudeApiKeyGatewayBaseUrl, providerResolvedFromTask, type ProviderResolvedRecord } from "../../../provider-config.ts";
import { codexChatGptOAuthGatewayOverrides, matchesCodexApiKeyGatewayOverrides, matchesCodexChatGptOAuthGatewayOverrides } from "../../../agents/codex/gateway-options.ts";
import { prepareAxCredentialFiles, readAxSocksProxyUrl } from "../credentials/ax-credential-files.ts";
import { axProxyEnv } from "../../../runner-options.ts";
import { persistAxCredentialRefresh, readAxCredentialRefresh, readAxExecutionCredentialTokens } from "../credentials/ax-credential-refresh.ts";
import { acquireAxCredentialReservation, AxCredentialBusyError, axNativeCredentialKey,
  restoreAxNativeAgentResult, claimAxTerminalCleanup, bindAxCredentialExecution, releaseAxCredentialReservation, releaseAxUnstartedCredentialReservation, writeAxReservedCredential,
  AxCredentialWritebackRefusedError, type AxCredentialWritebackRefusal,
  recordAxProviderAgentResult, restoreAxProviderAgentResult, boundExecution,
  renewAxTerminalCleanup, AX_TERMINAL_CLEANUP_HEARTBEAT_MS } from "../credentials/ax-credential-reservation.ts";
import {
  acquireAxWorkspaceWriter, axAgentStageWriterClaim, axWorkspaceWriterClaim, axWorkspaceWriterFlag, axWorkspaceWriterKey,
  findAxWorkspaceWriterRow, readAxMrAgentResult, releaseAxWorkspaceWriter,
} from "../workspace/ax-workspace-writer.ts";
import { AxCleanupMissingExecutionReceiptError, runAxExecution, sameAxExecution, withAxCheckpointGuest, type WithAxProjectPreparerGuest } from "./checkpoint.ts";
import { importAxBrowserScreenshot } from "../browser-artifact.ts";
import { AxRoundOutput } from "./round-output.ts";
import { AX_WORKSPACE_EXECUTION_PREFIX, AX_WORKSPACE_ROOT } from "../workspace/ax-workspace.ts";
import { createProxyTaskTokenRedactor, createProxyTaskTokenService } from "../../../proxy-task-token.ts";
import { AX_CONTROLLED_BACKEND_STOP_FIELD, canStopAxFailedAutoReview, stopAxTerminalControlledBackend, type AxControlledBackendStopAdapter } from "../task/ax-controlled-backend-stop.ts";
import { controlledAxExecutionKey } from "../../native-credential-key.ts";
import { hasAxOrdinaryWriterStopIntent } from "../task/ax-ordinary-stop-evidence.ts";
import { settleAxOrdinaryWriterStop } from "../task/ax-ordinary-writer-stop.ts";
import { TaskExecutionPendingError } from "../../task-execution-pending.ts";
import { assertLaunchWithholdsSecrets } from "../../launch-secrets.ts";

export class AxAgentExecutionPendingError extends TaskExecutionPendingError {
  readonly code = "ax_agent_execution_pending";
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "AX native execution remains reserved", cause,
      cause instanceof AxCredentialBusyError || cause instanceof AxMrWriterBusyError ? "occupancy" : "recovery");
  }
}

/** The MR workspace writer is held by another execution: this one waits (D-72 MR-3 tells waiting from failing to recover). */
export class AxMrWriterBusyError extends Error {
  constructor() {
    super("AX MR writer is still occupied by another execution");
    this.name = "AxMrWriterBusyError";
  }
}

export function taskAxAgentExecutionId(taskId: string, stage: string): string {
  if (!taskId || !/^[A-Za-z0-9_-]{1,64}$/.test(stage)) throw new Error("Invalid AX agent stage");
  return `agent-${createHash("sha256").update(`${taskId}\0${stage}`).digest("hex")}`;
}

/**
 * Phase 2 2.3-1: the AX stage of one try of a handler's own round (AgentRoundRunner.runRound's attempt, given by the
 * round itself, never by the call order). The attempt is checked here, so every stage name fits taskAxAgentExecutionId.
 */
export function axRoundStage(attempt: string): string {
  if (!/^[A-Za-z0-9_-]{1,50}$/.test(attempt)) throw new Error(`Invalid agent round attempt: ${attempt}`);
  return `round-${attempt}`;
}

/**
 * Phase 2 2.3-1: the completed native result of this execution only. A task with several stages (a handler's own
 * rounds) keeps the latest in `axNativeResult` and every non-initial one in `axNativeStageResults`; another stage's
 * result is never this one's. A single-stage task always finds its own "initial" result in `axNativeResult`, as before.
 */
export function ownAxNativeResult(task: Pick<Task, "payload">, executionId: string) {
  const payload = task.payload as { axNativeResult?: unknown; axNativeStageResults?: Record<string, unknown> } | undefined;
  const latest = readAxMrAgentResult((payload?.axNativeResult ?? null) as Parameters<typeof readAxMrAgentResult>[0]);
  if (latest?.execution.executionId === executionId) return latest;
  const staged = payload?.axNativeStageResults?.[executionId];
  const result = staged === undefined ? undefined : readAxMrAgentResult(staged as Parameters<typeof readAxMrAgentResult>[0]);
  return result?.execution.executionId === executionId ? result : undefined;
}

function assertAxResumeExecution(expected: AxExecution | undefined, actual: AxExecution | undefined): void {
  if (expected && (!actual || !sameAxExecution(expected, actual))) {
    throw new AxDeterministicRefusalError("AX /ask 恢复时找不到完全匹配的原始执行请求");
  }
}

/** Reads the durable output from byte zero even when an earlier owner advanced the checkpoint offsets. */
async function readSealedPrivateAnswer(guest: AxGuestClient, execution: AxExecution, expectedBytes: number,
  redactor: SecretRedactor, signal?: AbortSignal, plainText = false): Promise<string | undefined> {
  const maxBytes = 1024 * 1024;
  try {
    const receipt = await readAxExecutionReceipt(guest, execution, signal);
    if (receipt?.exitCode !== 0) throw new Error("Invalid private answer receipt");
    if (receipt.outputLimitExceeded || expectedBytes < 1 || expectedBytes > maxBytes) return undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of guest.readFile(execution.task, path.posix.join(execution.directory, "stdout.log"), signal)) {
      bytes += chunk.length;
      if (bytes > expectedBytes) throw new Error("Private answer output is too large");
      chunks.push(chunk);
    }
    if (bytes !== expectedBytes) throw new Error("Private answer output is incomplete");
    const text = Buffer.concat(chunks).toString("utf8");
    if (plainText) return text.trim() ? redactor.redact(text.trim()) : undefined;
    const answer = codexEvidenceAnswer(text)?.trim();
    return answer ? redactor.redact(answer) : undefined;
  } catch {
    signal?.throwIfAborted();
    // Do not propagate guest or parser details to ordinary Task error paths.
    throw new Error("Private AX answer could not be verified");
  }
}

export interface AxPrivateQuestionResponses {
  endpoint(taskId: string): string;
  issue(taskId: string, questionId: string, grant: {
    runOwner: string; fingerprint: string; promptSha256: string; execution: PrivateQuestionExecution;
  }): Promise<boolean>;
}

/** Run the stateless private question client inside its empty AX workspace.
 * Its only input is a short-lived grant. The server supplies the model prompt. */
export async function runTaskAxPrivateApiKeyQuestion(input: {
  store: TaskStore; db: Parameters<typeof recordAxProviderAgentResult>[0];
  guest: AxGuestClient; taskRef: AxTaskRef; task: Task; runOwner: string;
  responses: AxPrivateQuestionResponses; questionId: string; prompt: string;
  stage: PrivateReviewQuestionTask["stage"]; workspacePath: string; timeoutMs: number;
  redactor: SecretRedactor; signal: AbortSignal;
}): Promise<void> {
  const { task, runOwner, signal } = input;
  const executionId = taskAxAgentExecutionId(task.id, "initial");
  const previous = task.runnerExecution;
  let execution = previous?.execution.executionId === executionId ? previous.execution : undefined;
  if (!execution) {
    const endpoint = new URL(input.responses.endpoint(task.id));
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash) throw new Error("AX private question relay URL is invalid");
    const token = "aq1." + randomBytes(32).toString("base64url");
    execution = await prepareAxExecution(input.guest, input.taskRef, {
      executionId, workspace: AX_WORKSPACE_ROOT, cwd: input.workspacePath, prompt: token,
      command: ["/usr/local/bin/node", "/opt/ci-agent/private-evidence-responses.mjs", "--ax-relay", endpoint.toString()],
    }, signal);
    if (!await input.responses.issue(task.id, input.questionId, {
      runOwner, fingerprint: createHash("sha256").update(token).digest("hex"),
      promptSha256: createHash("sha256").update(input.prompt).digest("hex"),
      execution: { executionId, task: execution.task, requestHash: execution.requestHash },
    })) throw new Error("AX private question lost its response grant");
  }
  if (execution.task.name !== input.taskRef.name || execution.task.atespace !== input.taskRef.atespace) {
    throw new Error("AX private question lost its sandbox");
  }
  const redactor = composeRedactors(input.redactor, createShapeRedactor([/aq1\.[A-Za-z0-9_-]{43}/g]));
  const exitCode = await runAxExecution({ store: input.store, guest: input.guest, taskId: task.id, runOwner,
    execution, timeoutMs: input.timeoutMs, redactor, signal });
  signal.throwIfAborted();
  if (exitCode === 0) {
    const checkpoint = (await input.store.getTask(task.id))?.runnerExecution;
    if (checkpoint?.phase !== "exited" || checkpoint.exitCode !== 0 || !sameAxExecution(execution, checkpoint.execution)) {
      throw new Error("Private AX answer has no matching successful checkpoint");
    }
    const answer = await readSealedPrivateAnswer(input.guest, execution, checkpoint.offsets.stdout, redactor, signal, true);
    if (answer) await input.stage(task.id, runOwner, execution, answer);
  }
  await recordAxProviderAgentResult(input.db, { taskId: task.id, runOwner, attemptId: executionId });
}

/** Direct AX launches still accept legacy Codex session IDs at the adapter. */
type AxAgentLaunchOptions = BatchExecutionOptions & Pick<RunnerCommandOptions, "codexResumeSessionId" | "codexForkSessionId">;

/** Native execution segment under the Worker's live claim. Recovery reuses the
 * sealed request, never resnapshots auth or uploads another launch request. */
export async function runTaskAxNativeAgent(input: {
  store: TaskStore; db: Parameters<typeof acquireAxCredentialReservation>[0]; config: AppConfig;
  guest: AxGuestClient; taskRef: AxTaskRef; taskId: string; runOwner: string; stage: string;
  options: AxAgentLaunchOptions; injection?: CredentialInjection; privateFiles?: AxPrivateFile[]; resumeExecution?: AxExecution;
  evidenceOnly?: true;
  privateQuestion?: Pick<PrivateReviewQuestionTask, "stage"> & { stillCurrent(): Promise<boolean> };
  timeoutMs: number; redactor: SecretRedactor; onFinalizing?: () => void; tokenPhase?: string;
  /**
   * The agent's output as persisted (runtime/ax/execution/checkpoint.ts onPersistedOutput), for a caller that parses the round: handed on
   * once the execution exited and the log was swept, redacted with the credential tokens it ended with.
   */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}): Promise<number> {
  const continuation = selectBatchContinuation(input.options);
  const forkedFrom = continuation?.kind === "fork" ? continuation.id : undefined;
  const signal = input.options.abortSignal;
  signal?.throwIfAborted();
  const task = await input.store.getTask(input.taskId);
  if (!task || task.status !== "RUNNING" || task.runOwner !== input.runOwner ||
      !(Date.parse(task.runClaimUntil ?? "") > (await databaseClock(input.db)).getTime())) throw new Error("AX agent requires a live Task claim");
  if (Boolean(task.privateReviewQuestion) !== Boolean(input.privateQuestion) ||
      (input.privateQuestion && (!input.evidenceOnly || input.onOutput || input.stage !== "initial"))) {
    throw new AxDeterministicRefusalError("Private AX task requires its bound answer sink");
  }
  const resolved = providerResolvedFromTask(task);
  const method = resolved?.nativeMethod === "apiKey" ? "apikey" : resolved?.nativeMethod;
  const injection = input.injection;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.stage) || input.options.taskId !== task.id || input.options.agent !== task.agent ||
      !task.workspacePath?.startsWith(`${AX_WORKSPACE_ROOT}/repositories/`) || input.options.workspaceContainerPath !== task.workspacePath ||
      input.options.projectPath !== task.project.pathWithNamespace) throw new Error("AX agent differs from the prepared task workspace");
  if (input.options.playwrightBrowser && (task.trigger !== "ISSUE_PLAN_APPROVED_IMPLEMENTATION" || input.stage !== "initial" || input.evidenceOnly)) {
    throw new AxDeterministicRefusalError("The AX Playwright pilot requires an ordinary Issue implementation");
  }
  const executionId = taskAxAgentExecutionId(task.id, input.stage);
  const previous = task.runnerExecution;
  if (previous && (previous.execution.task.name !== input.taskRef.name || previous.execution.task.atespace !== input.taskRef.atespace)) {
    throw new Error("AX agent cannot move to another sandbox");
  }
  const claim = { key: axNativeCredentialKey(task.agent, injection?.credentialId), taskId: task.id,
    runOwner: input.runOwner, attemptId: executionId };
  // The native agent stage holds only the MR workspace writer (an Issue workspace is the Task's own); a read-only
  // snapshot task (review view, comparison) holds none (phase 2 2.3-2).
  // Evidence-only questions have their own empty workspace.
  const writerClaim = input.evidenceOnly ? undefined : axAgentStageWriterClaim(task, claim);
  const writerRow = writerClaim ? await acquireAxWorkspaceWriter(input.db, writerClaim) : undefined;
  if (writerClaim && !writerRow) throw new AxAgentExecutionPendingError(new AxMrWriterBusyError());
  const writer = writerClaim && writerRow ? { ...writerClaim, token: writerRow.token } : undefined;
  const completedNative = !writer ? ownAxNativeResult(task, executionId) : undefined;
  if (completedNative) {
    assertAxResumeExecution(input.resumeExecution, completedNative.execution);
    signal?.throwIfAborted(); input.onFinalizing?.();
    return (await restoreAxNativeAgentResult(input.db, claim)).exitCode;
  }
  // Fail closed (phase 2 2.3-1): once later rounds finished, the initial stage's result was replaced and is not kept by
  // id. Running it again would plan anew while the later rounds keep their earlier identities; how a reclaimed run
  // resumes is decided with the continuation work (2.3-6).
  if (!writer && input.stage === "initial" && (task.payload as { axNativeStageResults?: unknown } | undefined)?.axNativeStageResults !== undefined) {
    // D-72 MR-4 (R8s): deterministic, the initial stage's result is gone for good.
    throw axRefusal("这个任务的初始阶段结果已被后续轮次覆盖，无法在 AX 上重新运行初始阶段。",
      "AX agent cannot run its initial stage again after later rounds completed; its result is no longer kept");
  }
  if (writer && (readAxMrAgentResult(writerRow!.executionJson) || readAxMrAgentResult(((task.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult ?? null) as Parameters<typeof readAxMrAgentResult>[0]))) {
    signal?.throwIfAborted(); input.onFinalizing?.();
    const completed = await restoreAxNativeAgentResult(input.db, writer, writer);
    if (completed.exitCode !== 0) {
      const latest = await findAxWorkspaceWriterRow(input.db, writer.key);
      await releaseAxWorkspaceWriter(input.db, { ...writer, attemptId: latest!.attemptId });
    }
    return completed.exitCode;
  }
  try {
    if (previous && previous.execution.executionId !== executionId && previous.phase !== "exited") throw new Error("AX agent previous execution is unconfirmed or still running");
    if (resolved?.actual !== "default" || !["oauth", "apiKey"].includes(resolved.nativeMethod ?? "") ||
        (injection && (resolved.credentialId !== injection.credentialId || injection.agent !== task.agent || injection.method !== method))) {
      // D-72 MR-4 (R7b): the recorded route and today's credential do not match; retrying does not change either.
      throw axRefusal("这个任务记录的凭证与当前可用的原生凭证不一致（凭证可能已被换绑），AX 无法继续。请确认凭证绑定后重新触发。",
        "AX native agent differs from the task credential");
    }
    assertInjectionUnderEnforce(injection, "default");
    await checkCredential();
  } catch (error) {
    if (writer && !writerRow!.executionJson) await releaseAxUnstartedCredentialReservation(input.db, writer);
    // An execution already bound to the writer is still one this task must settle: retained (bounded by D-72 MR-3).
    if (writerRow?.executionJson) throw new AxAgentExecutionPendingError(error);
    // D-72 MR-4 (R7b): no usable credential. Only `userMessage` may reach errorMessage (its `message` names deployment
    // configuration); the cause keeps the rest for the log.
    if (error instanceof MissingCredentialInjectionError) {
      // A failed log write must not replace the refusal (it would be retained or fail as an ordinary error instead).
      await input.store.addLog(task.id, "system", error.message).catch(() => undefined);
      throw new AxDeterministicRefusalError(error.userMessage, { cause: error });
    }
    throw error;
  }
  // This precedes every read of shared native material, including first launch.
  const row = await acquireAxCredentialReservation(input.db, claim).catch(async (error) => {
    if (writer && !writerRow!.executionJson) await releaseAxUnstartedCredentialReservation(input.db, writer);
    throw error;
  });
  if (!row) {
    if (writer && !writerRow!.executionJson) await releaseAxUnstartedCredentialReservation(input.db, writer);
    throw new AxAgentExecutionPendingError(new AxCredentialBusyError());
  }
  const reservation = { ...claim, token: row.token };
  let execution = previous?.execution.executionId === executionId ? previous.execution
    : row.executionJson ? row.executionJson as unknown as AxExecution : undefined;
  if (execution && execution.executionId !== executionId) throw new Error("AX reservation differs from the agent attempt");
  if (execution) assertAxResumeExecution(input.resumeExecution, execution);
  if (!execution) {
    try {
      assertAxResumeExecution(input.resumeExecution, execution);
      const credentials = await prepareAxCredentialFiles({ config: input.config, agent: task.agent, injection,
        executionRoot: AX_WORKSPACE_ROOT, executionId, actualProvider: "default" });
      const codexConfigOverrides = codexCommandOverrides(input.options);
      if (input.evidenceOnly) {
        if (task.agent !== "codex" || task.trigger !== "SESSION_ASK" || method !== "oauth" ||
            requestedBatchResumeId(input.options) || requestedBatchForkId(input.options) || input.privateFiles?.length ||
            credentials.privateFiles.length !== 1 || !credentials.privateFiles[0]) {
          throw new AxDeterministicRefusalError("AX 公开问答需要独立的 Codex OAuth 只读执行");
        }
        execution = await prepareAxCodexEvidenceExecution(input.guest, input.taskRef, {
          executionId, executionRoot: AX_WORKSPACE_ROOT, workspace: task.workspacePath!, prompt: input.options.prompt,
          executable: input.options.executables?.codex, modelConfig: codexConfigOverrides,
          codexAuth: credentials.privateFiles[0], proxyEnv: axProxyEnv(input.config, true), socksProxyUrl: credentials.socksProxyUrl,
        }, signal);
      } else execution = await prepareAxAgentExecution(input.guest, input.taskRef, {
        installNativeCodeGraph: true,
        agent: task.agent, workspace: task.workspacePath!, executionRoot: AX_WORKSPACE_ROOT, executionId,
        projectPath: task.project.pathWithNamespace, sourceBranch: input.options.sourceBranch, prompt: input.options.prompt,
        executable: input.options.executables?.[task.agent], ...(continuation ? { continuation } : {}),
        codexConfigOverrides, extraArgs: input.options.extraArgs,
        env: { ...input.options.env, ...credentials.env }, privateFiles: [...credentials.privateFiles, ...input.privateFiles ?? []],
        ...(input.options.playwrightBrowser ? { playwrightBrowser: { ...input.options.playwrightBrowser, taskId: task.id } } : {}),
        // The configured upstream SOCKS proxy (AX_SOCKS_PROXY_FILE) as its own hash-bound input: docker/ax-execute.mjs
        // starts the loopback CONNECT adapter and sets HTTP(S)_PROXY / ALL_PROXY for the agent only when it is present.
        ...(credentials.socksProxyUrl !== undefined ? { socksProxyUrl: credentials.socksProxyUrl } : {}),
      }, signal);
    } catch (error) {
      await releaseAxUnstartedCredentialReservation(input.db, reservation);
      if (writer) await releaseAxUnstartedCredentialReservation(input.db, writer);
      throw error;
    }
  }
  try {
    if (input.privateQuestion && !await input.privateQuestion.stillCurrent()) {
      if (!row.executionJson && previous?.execution.executionId !== executionId) {
        await releaseAxUnstartedCredentialReservation(input.db, reservation);
      }
      throw new Error("Private question scope changed before AX execution");
    }
    await bindAxCredentialExecution(input.db, reservation, execution);
    if (writer) await bindAxCredentialExecution(input.db, writer, execution);
    await checkCredential();
    const redactor = composeRedactors(input.redactor, createTaskRedactor({ secrets: await readAxExecutionCredentialTokens(input.guest, execution, task.agent) }));
    // Held until the sweep below: a token the agent refreshed during the run is known only at its end, and the caller
    // parses this output into content of its own (the review view's rounds), which the log sweep never reaches (!662 review).
    // Bounded per stream, as the Worker collects it (runtime/ax/execution/round-output.ts); the log keeps all of it.
    const held = input.onOutput ? new AxRoundOutput() : undefined;
    const exitCode = await runAxExecution({ store: input.store, guest: input.guest, taskId: task.id, runOwner: input.runOwner,
      execution, timeoutMs: input.timeoutMs, redactor, signal,
      ...(input.tokenPhase || forkedFrom
        ? { agentUsage: {
          ...(input.tokenPhase ? { tokenPhase: input.tokenPhase } : {}),
          ...(forkedFrom ? { forkedFrom } : {}),
        } } : {}),
      ...(held ? { onPersistedOutput: (stream, chunk) => held.push(stream, chunk) } : {}) });
    // The durable coordinator confirmed exit. Shutdown now waits for refresh
    // and release; the original signal still carries explicit cancellation.
    signal?.throwIfAborted(); input.onFinalizing?.();
    const completedRedactor = composeRedactors(redactor, createTaskRedactor({ secrets: await readAxExecutionCredentialTokens(input.guest, execution, task.agent) }));
    if (input.privateQuestion) {
      if (exitCode === 0) {
        const checkpoint = (await input.store.getTask(task.id))?.runnerExecution;
        if (checkpoint?.phase !== "exited" || checkpoint.exitCode !== 0 || !sameAxExecution(execution, checkpoint.execution)) {
          throw new Error("Private AX answer has no matching successful checkpoint");
        }
        const answer = await readSealedPrivateAnswer(input.guest, execution, checkpoint.offsets.stdout, completedRedactor, signal);
        if (answer) await input.privateQuestion.stage(task.id, input.runOwner, execution, answer);
      }
    } else {
      const swept = await input.store.redactStoredTaskText(task.id, { text: completedRedactor, snapshot: completedRedactor });
      if (swept.logScanTruncated) throw new Error("AX native log redaction did not complete");
      // As the log now reads: redacted again with the tokens the execution ended with.
      if (input.stage === "initial" && exitCode === 0) {
        await importAxBrowserScreenshot({ ...input, task, execution, signal }).catch(() => undefined);
      }
      const notice = held?.droppedNotice();
      if (notice) await input.store.addLog(task.id, "system", notice).catch(() => undefined);
      for (const entry of held?.entries() ?? []) input.onOutput?.(entry.stream, completedRedactor.redact(entry.message));
    }
    if (resolved.nativeMethod === "oauth") {
      await persistAxCredentialRefresh(input.db, reservation, { store: input.store, config: input.config, injection,
        guest: input.guest, taskId: task.id, runOwner: input.runOwner, actualProvider: "default", signal });
    } else {
      await writeAxReservedCredential(input.db, reservation, async () => {});
    }
    await releaseAxCredentialReservation(input.db, reservation, writer, input.stage === "initial" ? undefined : { keepStageResult: true });
    if (writer && exitCode !== 0) await releaseAxWorkspaceWriter(input.db, writer);
    return exitCode;
  } catch (error) {
    throw new AxAgentExecutionPendingError(error);
  }

  async function checkCredential() {
    if (!injection) return;
    const credential = await input.db.agentCredential.findUnique({ where: { id: injection.credentialId } });
    if (!credential || credential.agent !== task!.agent || credential.method !== method || credential.disabledReason !== null ||
        !injection.serverDir || path.resolve(credentialServerDir(input.config, credential.storageDir ?? credential.id)) !== path.resolve(injection.serverDir)) {
      // D-72 MR-4 (R7b): deterministic until someone binds a usable credential again. After the launch (bound above) this
      // runs inside the execution's own try, which keeps it a retained "execution pending" instead.
      throw axRefusal("这个任务使用的原生凭证已被解绑、停用、删除或改了存放位置，AX 无法继续。请绑定可用的凭证后重新触发。",
        "AX agent source is no longer an active native credential");
    }
  }
}

/** The provider routes a provider (non-native) AX agent stage serves: a credential row's Copilot or custom gateway. */
const AX_PROVIDER_ACTUALS: readonly string[] = ["copilot", "custom"];

/**
 * A credential row's Copilot or custom gateway route: the executions runTaskAxProviderAgent runs (phase2 2.8). The Worker's
 * AX dispatch and recovery (phase2 2.8 N4) and terminal cleanup (N3.5) all decide by this one check.
 */
export function isAxProviderRoute(
  resolved: ProviderResolvedRecord | undefined,
): resolved is ProviderResolvedRecord & { actual: "copilot" | "custom"; credentialId: string } {
  return Boolean(resolved?.actual && AX_PROVIDER_ACTUALS.includes(resolved.actual) && resolved.credentialId);
}

/** This stage's own completed result on the Task (by execution id): another stage's result is never this one's. */
function ownAxProviderResult(task: { payload?: unknown }, executionId: string) {
  const result = readAxMrAgentResult(((task.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult ?? null) as Parameters<typeof readAxMrAgentResult>[0]);
  return result?.execution.executionId === executionId ? result : undefined;
}

/**
 * Provider (non-native) execution segment under the Worker's live claim (phase2 2.8 N2): a Copilot or custom
 * gateway credential row reaches its upstream through this server's proxy, so no native credential is reserved
 * and no native credential file is uploaded; the sandbox gets the launch env (the per-task proxy token) only.
 * Only the MR workspace writer is held, as on the native path. Recovery reuses the persisted execution.
 *
 * Called by the Worker's AX dispatch (phase2 2.8 N4) for a task whose recorded route is a credential row's Copilot or
 * custom gateway (isAxProviderRoute); every other AX task still goes to runTaskAxNativeAgent.
 */
export async function runTaskAxProviderAgent(input: {
  store: TaskStore; db: Parameters<typeof acquireAxCredentialReservation>[0]; config: AppConfig;
  guest: AxGuestClient; taskRef: AxTaskRef; taskId: string; runOwner: string; stage: string;
  options: AxAgentLaunchOptions; privateFiles?: AxPrivateFile[]; resumeExecution?: AxExecution; evidenceOnly?: true;
  timeoutMs: number; redactor: SecretRedactor; onFinalizing?: () => void; tokenPhase?: string;
  /**
   * As runTaskAxNativeAgent's, handed on as persisted: a provider execution refreshes no credential of its own, and its
   * per-task proxy token is redacted by its shape while it runs.
   */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  /** Secrets this launch must not hand to the sandbox: a custom gateway's real upstream key, for one. */
  withheldSecrets: readonly string[];
}): Promise<number> {
  const continuation = selectBatchContinuation(input.options);
  const forkedFrom = continuation?.kind === "fork" ? continuation.id : undefined;
  const signal = input.options.abortSignal;
  signal?.throwIfAborted();
  const task = await input.store.getTask(input.taskId);
  if (!task || task.status !== "RUNNING" || task.runOwner !== input.runOwner ||
      !(Date.parse(task.runClaimUntil ?? "") > (await databaseClock(input.db)).getTime())) throw new Error("AX agent requires a live Task claim");
  const resolved = providerResolvedFromTask(task);
  if (!isAxProviderRoute(resolved)) throw new Error("AX provider agent requires a credential-bound Copilot or custom gateway route");
  const claudeGateway = resolved.gateway === "claude-apikey";
  if (claudeGateway && (resolved.actual !== "custom" || task.agent !== "claude")) {
    throw new Error("AX Claude API-key gateway requires a Claude provider route");
  }
  const codexGateway = claudeGateway ? undefined : resolved.gateway;
  if (codexGateway && (resolved.actual !== "custom" || task.agent !== "codex")) {
    throw new Error("AX Codex gateway requires a Codex provider route");
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.stage) || input.options.taskId !== task.id || input.options.agent !== task.agent ||
      !task.workspacePath?.startsWith(`${AX_WORKSPACE_ROOT}/repositories/`) || input.options.workspaceContainerPath !== task.workspacePath ||
      input.options.projectPath !== task.project.pathWithNamespace) throw new Error("AX agent differs from the prepared task workspace");
  const executionId = taskAxAgentExecutionId(task.id, input.stage);
  const previous = task.runnerExecution;
  if (previous && (previous.execution.task.name !== input.taskRef.name || previous.execution.task.atespace !== input.taskRef.atespace)) {
    throw new Error("AX agent cannot move to another sandbox");
  }
  const withheld = [...input.withheldSecrets, ...input.config.providerProxyToken ? [input.config.providerProxyToken] : []];
  const privateFiles = input.privateFiles ?? [];
  const codexConfigOverrides = codexCommandOverrides(input.options);
  assertLaunchWithholdsSecrets({ env: input.options.env, codexConfigOverrides, extraArgs: input.options.extraArgs, privateFiles }, withheld);
  if (input.evidenceOnly && (task.trigger !== "SESSION_ASK" || codexGateway !== "codex-native-oauth" ||
      continuation || privateFiles.length || input.options.playwrightBrowser)) {
    throw new AxDeterministicRefusalError("AX 公开问答需要独立的 Codex OAuth 只读执行");
  }
  const writerClaim = input.evidenceOnly ? undefined
    : axAgentStageWriterClaim(task, { taskId: task.id, runOwner: input.runOwner, attemptId: executionId });
  const writerRow = writerClaim ? await acquireAxWorkspaceWriter(input.db, writerClaim) : undefined;
  if (writerClaim && !writerRow) throw new AxAgentExecutionPendingError(new AxMrWriterBusyError());
  const writer = writerClaim && writerRow ? { ...writerClaim, token: writerRow.token } : undefined;
  const claim = { taskId: task.id, runOwner: input.runOwner, attemptId: executionId };
  // No writer (an Issue or project task, or a read-only snapshot task): this stage's own result on the Task, as the native path restores it.
  const completedProvider = !writer ? ownAxProviderResult(task, executionId) : undefined;
  if (completedProvider) {
    assertAxResumeExecution(input.resumeExecution, completedProvider.execution);
    signal?.throwIfAborted(); input.onFinalizing?.();
    // Confirmed under the Task's claim and row lock, as the native path's restore does, not read off this snapshot.
    return (await restoreAxProviderAgentResult(input.db, claim)).exitCode;
  }
  if (writer && (readAxMrAgentResult(writerRow!.executionJson) || ownAxProviderResult(task, executionId))) {
    signal?.throwIfAborted(); input.onFinalizing?.();
    const completed = await restoreAxNativeAgentResult(input.db, writer, writer);
    if (completed.exitCode !== 0) {
      const latest = await findAxWorkspaceWriterRow(input.db, writer.key);
      await releaseAxWorkspaceWriter(input.db, { ...writer, attemptId: latest!.attemptId });
    }
    return completed.exitCode;
  }
  if (previous && previous.execution.executionId !== executionId && previous.phase !== "exited") {
    if (writer && !writerRow!.executionJson) await releaseAxUnstartedCredentialReservation(input.db, writer);
    throw new Error("AX agent previous execution is unconfirmed or still running");
  }
  // phase2 2.8 N4: a crash after the MR writer row was bound to this stage's execution but before its first checkpoint
  // leaves the sealed execution (with the earlier run's token in its request) only on the writer row. It never started
  // (runAxExecution checkpoints "prepared" before StartProcess), so it is reused as the native path reuses its
  // reservation row's, rather than prepared again from a recovery launch that has no token. Only this Task's row and
  // this stage's execution id; a completed result returned above; anything else is unchanged.
  const writerJson = writerRow && writerRow.taskId === task.id ? writerRow.executionJson : null;
  const sealed = writerJson && typeof writerJson === "object" && !Array.isArray(writerJson) && writerJson.executionId === executionId
    ? boundExecution(writerJson) : undefined;
  let execution = previous?.execution.executionId === executionId ? previous.execution : sealed;
  if (execution && (execution.task.name !== input.taskRef.name || execution.task.atespace !== input.taskRef.atespace)) {
    throw new Error("AX agent cannot move to another sandbox");
  }
  if (execution) assertAxResumeExecution(input.resumeExecution, execution);
  if (!execution) {
    try {
      assertAxResumeExecution(input.resumeExecution, execution);
      // A new OpenAI gateway launch must prove its task token and fixed base URL.
      // General custom gateways still check their upstream key for leaks.
      // Recovery observes the already sealed request without rotating its token.
      const token = input.options.env?.CODEX_API_KEY;
      if (codexGateway) {
        const credential = await input.store.getCredential(resolved.credentialId);
        const bound = token ? await createProxyTaskTokenService(input.store).resolve(token) : undefined;
        const method = codexGateway === "codex-apikey" ? "apikey" : "oauth";
        const matchesOverrides = codexGateway === "codex-apikey" ? matchesCodexApiKeyGatewayOverrides : matchesCodexChatGptOAuthGatewayOverrides;
        if (!token || credential?.agent !== "codex" || credential.method !== method || credential.disabledReason !== undefined ||
            bound?.credentialId !== resolved.credentialId || bound.taskId !== task.id || bound.sessionId !== undefined ||
            !matchesOverrides(codexConfigOverrides ?? [], input.config.publicBaseUrl, resolved.credentialId) ||
            input.options.volumeMounts?.length || privateFiles.some((file) => file.path.split("/").at(-1) === "auth.json")) {
          throw new Error("AX Codex gateway launch does not match its credential and scoped token");
        }
      } else if (claudeGateway) {
        const credential = await input.store.getCredential(resolved.credentialId);
        const env = input.options.env;
        const token = env?.ANTHROPIC_API_KEY;
        const bound = token ? await createProxyTaskTokenService(input.store).resolve(token) : undefined;
        if (credential?.agent !== "claude" || credential.method !== "apikey" || credential.disabledReason !== undefined ||
            bound?.credentialId !== resolved.credentialId || bound.taskId !== task.id || bound.sessionId !== undefined ||
            env?.ANTHROPIC_BASE_URL !== claudeApiKeyGatewayBaseUrl(input.config.publicBaseUrl, resolved.credentialId) ||
            env?.ANTHROPIC_AUTH_TOKEN || env?.CLAUDE_CONFIG_DIR || input.options.volumeMounts?.length ||
            privateFiles.some((file) => /(?:^|\/)(?:settings|\.credentials)\.json$/.test(file.path))) {
          throw new Error("AX Claude API-key gateway launch does not match its credential and scoped token");
        }
      } else if (resolved.actual === "custom" && !input.withheldSecrets.some((secret) => secret.trim().length > 0)) {
        throw new Error("AX provider agent for a custom gateway requires the upstream key it withholds");
      }
      if (input.evidenceOnly) {
        if (!token) throw new Error("AX public question requires its scoped gateway token");
        execution = await prepareAxCodexEvidenceExecution(input.guest, input.taskRef, {
          executionId, executionRoot: AX_WORKSPACE_ROOT, workspace: task.workspacePath!, prompt: input.options.prompt,
          executable: input.options.executables?.codex, modelConfig: codexConfigOverrides,
          gateway: {
            token,
            routingOverrides: codexChatGptOAuthGatewayOverrides(input.config.publicBaseUrl, resolved.credentialId),
          },
          proxyEnv: axProxyEnv(input.config, true), socksProxyUrl: await readAxSocksProxyUrl(input.config),
        }, signal);
      } else execution = await prepareAxAgentExecution(input.guest, input.taskRef, {
        ...(claudeGateway ? { installNativeCodeGraph: true } : {}),
        agent: task.agent, workspace: task.workspacePath!, executionRoot: AX_WORKSPACE_ROOT, executionId,
        projectPath: task.project.pathWithNamespace, sourceBranch: input.options.sourceBranch, prompt: input.options.prompt,
        executable: input.options.executables?.[task.agent], ...(continuation ? { continuation } : {}),
        codexConfigOverrides, extraArgs: input.options.extraArgs,
        env: { ...input.options.env }, privateFiles,
      }, signal);
    } catch (error) {
      if (writer && !writerRow!.executionJson) await releaseAxUnstartedCredentialReservation(input.db, writer);
      throw error;
    }
  }
  try {
    if (writer) await bindAxCredentialExecution(input.db, writer, execution);
    // The per-task proxy token by its shape too: a recovered execution's token was issued by an earlier run, whose
    // plaintext this run never had (phase2 2.8 N4).
    const redactor = composeRedactors(input.redactor, createTaskRedactor({ secrets: withheld }), createProxyTaskTokenRedactor());
    const exitCode = await runAxExecution({ store: input.store, guest: input.guest, taskId: task.id, runOwner: input.runOwner,
      execution, timeoutMs: input.timeoutMs, redactor, signal, onPersistedOutput: input.onOutput,
      ...(input.tokenPhase || forkedFrom
        ? { agentUsage: {
          ...(input.tokenPhase ? { tokenPhase: input.tokenPhase } : {}),
          ...(forkedFrom ? { forkedFrom } : {}),
        } } : {}) });
    signal?.throwIfAborted(); input.onFinalizing?.();
    if (input.stage === "initial" && exitCode === 0) {
      await importAxBrowserScreenshot({ ...input, task, execution, signal }).catch(() => undefined);
    }
    // Recorded with or without the writer: the Issue postflight and recovery read it from the Task.
    await recordAxProviderAgentResult(input.db, claim, writer);
    if (writer && exitCode !== 0) await releaseAxWorkspaceWriter(input.db, writer);
    return exitCode;
  } catch (error) {
    throw new AxAgentExecutionPendingError(error);
  }
}

/** End the workspace pipeline, not the native credential's shorter lifetime. */
export async function finishTaskAxWorkspaceWriter(input: { store: Pick<TaskQueueStore, "getTask">; db: Parameters<typeof releaseAxWorkspaceWriter>[0]; taskId: string; runOwner: string;
  controlledMr?: Parameters<typeof releaseAxWorkspaceWriter>[2] }) {
  const task = await input.store.getTask(input.taskId);
  if (!task || (!task.mergeRequest && !task.issue)) return;
  // A read-only snapshot task holds no writer (phase 2 2.3-2); the MR's writer row, if any, is another task's.
  const key = axWorkspaceWriterKey(task);
  if (!key) return;
  const row = await findAxWorkspaceWriterRow(input.db, key);
  if (!row) return;
  await releaseAxWorkspaceWriter(input.db, axWorkspaceWriterClaim(task, { token: row.token, attemptId: row.attemptId, taskId: task.id, runOwner: input.runOwner })!, input.controlledMr);
}

/**
 * D-72 MR-6: the task log line when a terminal cleanup released a native reservation without writing back. An OAuth
 * credential's sandbox may have refreshed a token that is now discarded; one whose files another writer changed may still be
 * in use, and if its login later fails it was the sandbox that refreshed last. An API key is never written back.
 */
export function axCredentialDiscardedLog(reason: AxCredentialWritebackRefusal, nativeMethod: string | undefined): string {
  const what = { changed: "凭证文件在任务运行期间被其他写入方更新过（重新登录，或共用这条凭证的 Docker 任务刷新）",
    deleted: "这个任务使用的原生凭证已被删除", disabled: "这个任务使用的原生凭证已被停用", moved: "这个任务使用的原生凭证改了存放位置" }[reason];
  if (nativeMethod !== "oauth") return `AX 终态清理：${what}，远端执行已停止，占用已释放。`;
  const after = { changed: "如果之后这条凭证登录失效，需要重新登录。", deleted: "", disabled: "凭证恢复后可能需要重新登录。",
    moved: "凭证恢复后可能需要重新登录。" }[reason];
  return `AX 终态清理：${what}，沙箱里刷新出的令牌已丢弃，没有回写；远端执行已停止，占用已释放。${after}`;
}

function isSuspendedAxTask(task: AxTask | undefined, ref: AxTaskRef): task is AxTask {
  return task?.metadata.atespace === ref.atespace && task.metadata.name === ref.name &&
    task.status?.phase === "Suspended" && task.status.actor === ref.name &&
    Boolean(task.status.conditions?.some(condition => condition.type === "Ready" && condition.status === "False" && condition.reason === "TaskSuspended"));
}

/**
 * Terminal cleanup never reopens the Task or launches another attempt. A native execution also writes back and
 * verifies its credential; a provider execution (Copilot or a custom gateway, phase2 2.8 N3.5) holds no native
 * reservation, so it is only stopped, its logs redacted and its MR writer, if any, released.
 */
export async function cleanupTaskAxNativeAgent(input: {
  store: TaskStore; db: Parameters<typeof acquireAxCredentialReservation>[0]; config: AppConfig;
  guest: AxGuestClient; taskId: string; timeoutMs: number; redactor: SecretRedactor;
  client?: Pick<AxClient, "getTask" | "observeTaskBackend"> & Partial<Pick<AxClient, "stopOrdinaryTaskBackend">>;
  backendStop?: AxControlledBackendStopAdapter;
  withProjectPreparerGuest?: WithAxProjectPreparerGuest;
}): Promise<"not-claimed" | "no-reservation" | "released"> {
  const candidate = await input.store.getTask(input.taskId);
  if (!candidate || !isAxTerminalCleanupStatus(candidate.status)) return "not-claimed";
  if (isAxProviderRoute(providerResolvedFromTask(candidate))) {
    // A failed token update cannot prevent the independent stop attempt.
    // The writer still requires the same validated exit receipt to be released.
    await createProxyTaskTokenService(input.store).revoke({ taskId: candidate.id }).catch(async () => {
      await input.store.addLog(candidate.id, "system", "Failed to revoke terminal AX task proxy tokens").catch(() => undefined);
    });
  }
  const task = await claimAxTerminalCleanup(input.db, input.taskId);
  if (!task || !isAxTerminalCleanupStatus(task.status)) return "not-claimed";
  const cleanupStatus = task.status;
  const runOwner = task.runOwner!;
  // A provider execution's proxy token is redacted by its shape (phase2 2.8 N4): the cleaning run may not have issued it.
  if (isAxProviderRoute(providerResolvedFromTask(task))) input = { ...input, redactor: composeRedactors(input.redactor, createProxyTaskTokenRedactor()) };
  // Stop, log replay and OAuth writeback may each outlive one lease. Losing the
  // lease aborts cleanup; the reservation stays held for the next owner.
  const abort = new AbortController();
  const signal = abort.signal;
  let renewal: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (renewal) return;
    renewal = renewAxTerminalCleanup(input.db, { taskId: task.id, cleanupStatus, runOwner })
      .then(renewed => { if (!renewed) abort.abort(new Error("AX terminal cleanup lost its claim")); }, error => { abort.abort(error); })
      .finally(() => { renewal = undefined; });
  }, AX_TERMINAL_CLEANUP_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    const rows = await input.db.axCredentialReservation.findMany({ where: { taskId: task.id, backend: "ax" } });
    if (!rows.length) {
      if (task.payload && typeof task.payload === "object" && AX_CONTROLLED_BACKEND_STOP_FIELD in task.payload) return "no-reservation";
      // A provider execution without a writer (an Issue or project task, or a read-only snapshot task) holds no row at
      // all: it is still stopped. So is a workspace stage execution a task was ended during (its preparation takes no
      // reservation): left running, its sandbox would never be suspended and would hold an AX worker for good.
      // Everything else returns as before, including a native task whose reservations are already released.
      const state = task.runnerExecution;
      const workspaceStage = (state?.execution.guestRole === "project-reference-preparer" ||
        state?.execution.executionId.startsWith(AX_WORKSPACE_EXECUTION_PREFIX)) &&
        !Object.prototype.hasOwnProperty.call(state, "controlledRuntime");
      if ((!isAxProviderRoute(providerResolvedFromTask(task)) && !workspaceStage) || !state || state.phase === "prepared" || state.phase === "exited") {
        return "no-reservation";
      }
      // Only such a workspace stage may be recorded stopped when its process is gone without a receipt (gRPC NOT_FOUND).
      await withAxCheckpointGuest(state.execution, input.guest, input.withProjectPreparerGuest, (savedGuest) =>
        runAxExecution({ ...input, guest: savedGuest, execution: state.execution, resumeOnly: true, runOwner, cleanupStatus, signal,
          ...(workspaceStage ? { cleanupMissingProcess: true } : {}) }));
      const swept = await input.store.redactStoredTaskText(task.id, { text: input.redactor, snapshot: input.redactor });
      if (swept.logScanTruncated) throw new Error("AX cleanup log redaction did not complete");
      return "released";
    }
    const writerKey = axWorkspaceWriterKey(task);
    const writerRow = rows.find(row => row.key === writerKey);
    const nativeRows = rows.filter(row => row.key !== writerKey);
    if (nativeRows.length > 1) throw new Error("AX terminal cleanup has multiple credential bindings");
    const row = nativeRows[0] ?? writerRow!;
    const controlled = (task.runnerExecution as NonNullable<typeof task.runnerExecution> & { controlledRuntime?: ControlledRuntimeRecord })?.controlledRuntime;
    const execution = task.runnerExecution!.execution;
    const owned = (row: typeof rows[number]) => ({ key: row.key, token: row.token, taskId: task.id, attemptId: row.attemptId, runOwner, cleanupStatus,
      ...axWorkspaceWriterFlag(task, row.key) });
    const reservation = owned(row);
    if (!row.executionJson || row.attemptId !== execution.executionId || task.runnerExecution!.phase === "prepared") {
      for (const row of rows) await releaseAxUnstartedCredentialReservation(input.db, owned(row));
      return "released";
    }
    const cancelledPristine = cleanupStatus === "CANCELLED" && controlled?.phase === "running"
      && controlled.initialize.state === "PLANNED" && controlled.threadStart.state === "PLANNED" && !controlled.frozen;
    if (input.backendStop && (cancelledPristine || canStopAxFailedAutoReview(task, controlled))) {
      await stopAxTerminalControlledBackend({ db: input.db, config: input.config, taskId: task.id, runOwner, adapter: input.backendStop });
      return "released";
    }
    if (task.runnerExecution && Object.prototype.hasOwnProperty.call(task.runnerExecution, "controlledRuntime")) {
      // Generic StopProcess cannot establish a controlled native stop. Unknown
      // owned runtimes keep their original reservations and process identity.
      if (!controlled?.bootstrapFailure) throw new Error("AX controlled terminal cleanup requires its original stopped bootstrap proof");
      assertControlledBootstrapFailure(controlled);
      await input.db.$transaction(async tx => {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM "Task" WHERE id = ${task.id} FOR UPDATE`);
        const current = await tx.task.findUnique({ where: { id: task.id } });
        const controls = await tx.$queryRaw<TaskControlledRetentionRow[]>(Prisma.sql`SELECT * FROM "TaskControl" WHERE "taskId" = ${task.id} FOR UPDATE`);
        if (!current || current.status !== cleanupStatus || current.runOwner !== runOwner || !(current.runClaimUntil && current.runClaimUntil > await databaseClock(tx))) {
          throw new Error("AX bootstrap terminal cleanup lost its original claim");
        }
        assertTaskControlledBootstrapFailureStop(taskFromRow(current), controls[0]);
      });
    }
    if (rows.some(row => row.attemptId !== execution.executionId || !row.executionJson || !sameAxExecution(row.executionJson as unknown as AxExecution, execution))) {
      throw new Error("AX terminal cleanup requires the saved native execution checkpoint");
    }
    const resolved = providerResolvedFromTask(task);
    // No recorded route: the same refusal as before (it is neither native nor a provider route).
    if (!resolved) throw new Error("AX terminal cleanup differs from the native provider");
    const provider = isAxProviderRoute(resolved);
    const scopedControlledOwner = controlled && resolved.gateway === "codex-native-oauth" && resolved.credentialId &&
      nativeRows[0]?.key === controlledAxExecutionKey(task.id, resolved.credentialId, resolved.gateway);
    // A scoped controlled execution can hold its own stop ledger. Ordinary
    // provider executions can only hold their workspace writer.
    if (provider && nativeRows.length && !scopedControlledOwner) throw new Error("AX terminal cleanup found a native credential binding for a provider execution");
    if (!provider && (resolved.actual !== "default" || !["oauth", "apiKey"].includes(resolved.nativeMethod ?? ""))) throw new Error("AX terminal cleanup differs from the native provider");
    const { client } = input;
    const ref = execution.task;
    const stopOrdinaryTaskBackend = client?.stopOrdinaryTaskBackend?.bind(client);
    const settleWriterStop = client && stopOrdinaryTaskBackend && provider && writerRow && task.mergeRequest && !controlled
      ? () => settleAxOrdinaryWriterStop({ db: input.db, store: input.store, signal, redactor: input.redactor,
        claim: { ...owned(writerRow), mrWriter: true },
        client: { getTask: client.getTask.bind(client), stopOrdinaryTaskBackend } })
      : undefined;
    if (settleWriterStop && hasAxOrdinaryWriterStopIntent(task)) {
      if (!await settleWriterStop()) throw new Error("AX writer stop lost its original Task");
      return "released";
    }
    if (client && provider && writerRow && task.mergeRequest && !controlled && task.runnerExecution!.phase === "unconfirmed") {
      const sandbox = await client.getTask(ref, signal);
      // Even a Guest read attempts to resume this route. A fresh crash observation
      // fences that request and leaves the original execution and writer intact.
      if (isSuspendedAxTask(sandbox, ref) && (await client.observeTaskBackend(sandbox, signal))?.actorState === "ACTOR_STATE_CRASHED") {
        throw new Error("AX Control observed a crashed Actor. The workspace writer requires a matching execution exit receipt");
      }
    }
    const nativeCredentialHeld = nativeRows.length > 0 && !scopedControlledOwner;
    const injection = nativeCredentialHeld ? await resolveCredentialInjection({ config: input.config, agent: task.agent,
      credentialId: resolved.credentialId, getCredential: (id) => input.store.getCredential(id) }) : undefined;
    // D-72 MR-6: a credential that can no longer take the sandbox's refreshed token back (its row deleted here; disabled,
    // moved or its files changed by another writer, found at the writeback) does not keep the reservation forever: the
    // execution is still stopped, the refreshed token is discarded and the reservation released.
    let refused: AxCredentialWritebackRefusal | undefined = nativeCredentialHeld && !injection && resolved.credentialId ? "deleted" : undefined;
    if (nativeCredentialHeld) {
      if (!refused) assertInjectionUnderEnforce(injection, "default");
      if (row.key !== axNativeCredentialKey(task.agent, injection?.credentialId ?? resolved.credentialId)) throw new Error("AX terminal cleanup differs from the credential key");
    }
    let cleanupRedactor = input.redactor;
    const readRedactor = async () => {
      if (provider && !scopedControlledOwner) return cleanupRedactor;
      const source = !nativeRows.length && writerRow ? readAxMrAgentResult(writerRow.executionJson)?.execution ?? execution : execution;
      cleanupRedactor = composeRedactors(input.redactor, createTaskRedactor({ secrets: await readAxExecutionCredentialTokens(input.guest, source, task.agent, controlled) }));
      return cleanupRedactor;
    };
    if (task.runnerExecution!.phase === "exited") await readRedactor();
    try {
      await runAxExecution({ ...input, runOwner, cleanupStatus, onCleanupExit: readRedactor, signal });
    } catch (error) {
      if (settleWriterStop && error instanceof AxCleanupMissingExecutionReceiptError && await settleWriterStop()) return "released";
      if (provider && writerRow && client && isAxGuestActorCrashReport(error, ref)) {
        if (isSuspendedAxTask(await client.getTask(ref, signal).catch(() => undefined), ref)) {
          throw new Error("AX Control reports Suspended, but the Guest router reports a crashed Actor. The workspace writer requires a matching execution exit receipt", { cause: error });
        }
      }
      throw error;
    }
    const swept = await input.store.redactStoredTaskText(task.id, { text: cleanupRedactor, snapshot: cleanupRedactor });
    if (swept.logScanTruncated) throw new Error("AX cleanup log redaction did not complete");
    signal.throwIfAborted();
    if (nativeCredentialHeld && !refused) {
      try {
        // A completed sync ACK does not replace the unchanged baseline proof on
        // a later terminal retry. Verify it outside the idempotent writer callback.
        if (controlled?.bootstrapFailure) await assertBootstrapCredentialUnchanged();
        if (resolved.nativeMethod === "oauth") {
          await persistAxCredentialRefresh(input.db, reservation, { ...input, runOwner, cleanupStatus, injection, actualProvider: "default", signal });
        } else { await writeAxReservedCredential(input.db, reservation, async () => {
          if (controlled?.bootstrapFailure) await assertBootstrapCredentialUnchanged();
        }); }
        if (controlled?.bootstrapFailure) await assertBootstrapCredentialUnchanged();
      } catch (error) {
        if (!(error instanceof AxCredentialWritebackRefusedError)) throw error;
        refused = error.reason;
      }
    }
    // Nothing is written back: this only records that the reservation's writeback is settled, so it can be released.
    if (refused || scopedControlledOwner) await writeAxReservedCredential(input.db, reservation, async () => {});
    signal.throwIfAborted();
    if (nativeRows.length) await releaseAxCredentialReservation(input.db, reservation);
    if (writerRow) await releaseAxWorkspaceWriter(input.db, owned(writerRow));
    if (refused) await input.store.addLog(task.id, "system", axCredentialDiscardedLog(refused, resolved.nativeMethod)).catch(() => undefined);
    return "released";

    async function assertBootstrapCredentialUnchanged() {
      await assertActiveSource();
      if ((await readAxCredentialRefresh({ ...input, runOwner, cleanupStatus, injection, actualProvider: "default", signal })).status !== "unchanged") {
        throw new Error("AX bootstrap failure credentials changed during cleanup");
      }
      await assertActiveSource();
    }
    async function assertActiveSource() {
      const method = resolved?.nativeMethod === "apiKey" ? "apikey" : resolved?.nativeMethod;
      const credential = injection && await input.db.agentCredential.findUnique({ where: { id: injection.credentialId } });
      const message = "AX bootstrap cleanup source is no longer an active native credential";
      if (!injection || injection.credentialId !== controlled?.plan.launch.credentialId) throw new Error(message);
      // D-72 MR-6: an API key credential too (the controlled bootstrap failure checks either method); nothing was written.
      if (!credential) throw new AxCredentialWritebackRefusedError("deleted", message);
      if (credential.agent !== task!.agent || credential.method !== method) throw new Error(message);
      if (credential.disabledReason !== null) throw new AxCredentialWritebackRefusedError("disabled", message);
      if (!injection.serverDir || path.resolve(credentialServerDir(input.config, credential.storageDir ?? credential.id)) !== path.resolve(injection.serverDir)) {
        throw new AxCredentialWritebackRefusedError("moved", message);
      }
    }
  } finally {
    clearInterval(heartbeat);
    await renewal;
    await input.db.task.updateMany({ where: { id: task.id, status: cleanupStatus, runOwner }, data: { runOwner: null, runClaimUntil: null } });
  }
}
