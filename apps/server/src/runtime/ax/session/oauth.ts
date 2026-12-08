import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { InteractiveExecutableUnavailableError } from "@ci-agent/runner";
import { createSecretRedactor, type Task } from "@ci-agent/shared";
import { buildRunnerCommand } from "@ci-agent/runner/src/commands.ts";
import type { AxClient, AxTask, AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxSubstrateReader } from "@ci-agent/runner/src/ax/substrate-read.ts";
import type { AxGuestClient, AxProcess } from "@ci-agent/runner/src/ax/guest.ts";
import { axExecutionDirectory, planAxCredentialCodexServer, planAxInteractiveExecution, planAxRemoteCodexTerminal, uploadAxExecution, type AxExecution, type AxPrivateFile, readAxExecutionReceipt, recoverAxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { AppConfig } from "../../../config.ts";
import { gitCredentialEnv, GIT_CREDENTIAL_GRANT_ENV, issueSessionGitCredentialGrant, issueSessionGitTransportGrant, SESSION_GIT_CREDENTIAL_GRANT_PREFIX,
  sessionGitRepositories, type SessionGitCredentialGrant } from "../../../git-credential-grant.ts";
import { runnerCallbackBaseUrl } from "../../../provider-config.ts";
import type { TaskStore } from "../../../store.ts";
import type { CredentialDelivery } from "../../../credential-delivery.ts";
import type { CredentialInjection } from "../../../credential-injection.ts";
import { hasReadScope, hasWriteScope, type AuthenticatedGitLabUser, type GitLabUserAuth } from "../../../http/gitlab-user-auth.ts";
import { DEVELOPER_ACCESS } from "../../../http/route-access.ts";
import { AX_OWNED_GIT_URL, startAxOwnedGit } from "./owned-git.ts";
import type { AxLiveQuestionScope, InteractiveSessionLaunch, InteractiveSessionRuntime } from "../../../ports/interactive-session-runtime.ts";
import { actorIdentityFromOAuth, resolveTaskGitIdentity } from "../../../actor-identity.ts";
import { prepareAxSessionWorkspace, type AxSessionWorkspacePhase } from "./workspace.ts";
import { axSessionExecutionId, claimAxSessionRuntime, ownedAxSessionRuntime, ownedAxSessionCleanupRuntime, ownedClosedAxSessionRuntime, readAxSessionCheckpoint, confirmedAxSessionTerminalSize, isPreparedAxSessionWorkspace,
  renewAxSessionRuntime, checkpointAxSessionRuntime, completeAxUnstartedSessionCleanup, axSessionGitFingerprints, recordAxSessionGitFingerprint,
  completeAxSessionCleanup, axSessionStoppedForCleanup, assertAxSessionSandbox, type AxSessionCheckpoint } from "./runtime.ts";
import { assertAxCredentialGuestActor, assertAxCredentialGuestTask, prepareAxCredentialGuest, startOrRecoverAxCredentialAppServer, verifyAxRunningCredentialGuest, type AxCredentialGuestStartupPhase } from "./credential-guest.ts";
import { startAxCodexGuestRelay, startAxCodexWorkspaceExecutorRelay } from "./codex-guest-relay.ts";
import { createAxCodexSessionPolicy } from "./codex-session-policy.ts";
import { startAxCodexSessionWebSocketBridge } from "./codex-session-websocket.ts";
import { answerAxApprovedTurn, type AxOwnedQuestionSession } from "./codex-approved-turn.ts";
import { recoverClosedAxSessionHistory } from "./cleanup-recovery.ts";
import { createAxSessionOutput } from "./output.ts";
import { startOrRecoverAxSession } from "./execution.ts";
import { recoverAxSessionTerminalResize, supportsAxSessionPairedAppServer } from "./terminal.ts";
import { prepareAxCredentialFiles, readAxSocksProxyUrl } from "../credentials/ax-credential-files.ts";
import { databaseClock } from "../../../prisma-store.ts";
import { acquireAxCredentialReservation, axNativeCredentialKey,
  bindAxCredentialExecution, releaseAxCredentialReservation,
  writeAxReservedCredential, releaseAxUnstartedCredentialReservation, AxCredentialBusyError } from "../credentials/ax-credential-reservation.ts";
import { acquireAxWorkspaceWriter, axMergeRequestWriterClaim, axMergeRequestWriterKey, releaseAxWorkspaceWriter } from "../workspace/ax-workspace-writer.ts";
import { persistAxCredentialRefresh, readAxExecutionCredentialTokens } from "../credentials/ax-credential-refresh.ts";
import { assertAxSessionHistorySource, axHistorySecrets, axSessionHistorySourceBinding, prepareAxSessionHistory,
  readAxExecutionSessionHistory, readClosedAxSessionHistory, type AxSessionHistory } from "./history.ts";

import { readAxSourceForSession, recoverAxSessionSourceWorker } from "./ax-source-sandbox-read.ts";
import { axHistoryArchiveKey, confirmedAxHistoryArchive, MAX_AX_HISTORY_ROLLOUT_BYTES, loadAxHistoryArchive, openAxHistoryArchive, saveAxHistoryArchive,
  sealAxHistoryArchive, type AxHistoryArchiveBinding } from "./history-archive.ts";
import { parseEncryptionKey, requireEncryptionKey } from "../../../token-cipher.ts";
import { fingerprintAxGitCredential, matchAxGitFingerprints, redactAxGitFingerprints } from "./git-redaction.ts";
import type { AxHistoryArchiveScope, AxStagedSourceHistory } from "./types.ts";

const SOURCE_HISTORY_CWD = "/workspace/.ci-agent-runtime/repositories/staged-source";
function stagedSourceBinding(source: Task, scope: AxHistoryArchiveScope, sessionId: string) {
  if (!source.runnerExecution || !source.headSha) throw new Error("AX Session history source identity changed");
  return { ...scope, version: 1 as const, sourceSessionId: sessionId, workspace: SOURCE_HISTORY_CWD,
    projectId: source.project.id, mergeRequestIid: source.mergeRequest?.iid, issueIid: source.issue?.iid,
    headSha: source.headSha, generation: source.generation, execution: source.runnerExecution.execution,
    // Include the full confirmed source binding inside the authenticated archive envelope.
    sourceHash: createHash("sha256").update(JSON.stringify(axSessionHistorySourceBinding(source))).digest("hex") };
}

interface Metadata {
  sessionId: string; gitlabUserId: number;
  agent: Task["agent"];
  nativeMethod: InteractiveSessionLaunch["nativeMethod"];
  actualProvider?: InteractiveSessionLaunch["actualProvider"];
  proxyTokenHash?: string;
  renewableOAuth?: true;
  injection?: CredentialInjection;
  archive?: Omit<AxHistoryArchiveBinding, "execution">;
  history?: { status: "fresh" | "resumed"; reason?: string; sessionId?: string };
  terminalHandoff?: string;
}
const META = "CI_AGENT_AX_SESSION_METADATA";
const PAIRED_SESSION_SHUTDOWN_MS = 15_000;

export type AxSessionStartupPhase = AxSessionWorkspacePhase | AxCredentialGuestStartupPhase | "credential_resolution" | "workspace" | "credential_preparation" |
  "history" | "source_template" | "source_borrow_probe" | "app_server_image" | "credential_guest" | "paired_transport" | "upload" |
  "recovery_validation" | "execution_validation" | "output_preparation" | "native_start";
export interface AxSessionStartupTiming {
  phase: AxSessionStartupPhase;
  durationMs: number;
  outcome: "completed" | "failed";
  grpcCode?: number;
}

/** Measure one local await window. Never record the operation's arguments,
 * returned value or error; each can contain private credentials or history. */
export async function measureAxSessionStartupPhase<T>(phase: AxSessionStartupPhase,
  operation: () => T | Promise<T>, timings: AxSessionStartupTiming[]): Promise<T> {
  const started = performance.now();
  let outcome: AxSessionStartupTiming["outcome"] = "completed";
  let grpcCode: number | undefined;
  try { return await operation(); }
  catch (error) {
    outcome = "failed";
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 16) grpcCode = code;
    throw error;
  }
  finally { timings.push({ phase, durationMs: Math.max(0, Math.round(performance.now() - started)), outcome,
    ...(grpcCode === undefined ? {} : { grpcCode }) }); }
}

/** The saved-image check reads `legacyImage`; the config names it `sessionLegacyImage`.
 * Every assertAxSessionSandbox call in this module goes through this mapping. */
export const axSessionSandboxImages = (config: AppConfig) => ({ image: config.ax!.image, legacyImage: config.ax!.sessionLegacyImage });

/** User sessions own their route and checkpoints; business Task metadata is read-only. */
export class AxOAuthSessions implements InteractiveSessionRuntime {
  private readonly ownedQuestions = new Map<string, AxOwnedQuestionSession & { runOwner: string }>();
  constructor(private readonly deps: {
    db: PrismaClient; client: AxClient; guest: AxGuestClient; config: AppConfig; store: TaskStore;
    substrate?: Pick<AxSubstrateReader, "getActor">;
    gitTransportBaseUrl?: string;
    ownedGit?: { gitlabUrl: string; auth: Pick<GitLabUserAuth, "authenticateUserId" | "hasProjectAccess"> };
    observeOwnedQuestionSession?: (question: AxOwnedQuestionSession) => void;
    observeOrdinarySourceTemplate?: (source: Task, native: AxTask, template: AxTaskRef & { uid: string }, signal: AbortSignal) => Promise<void>;
    credentialGuestTemplate?: (workspace: AxExecution["task"], image: string, signal: AbortSignal) => Promise<AxExecution["task"] & { uid: string }>;
    /** Revokes this Session's per-Session proxy tokens (consolidation-plan-2026-11 1.6 C3); reading a token row stays on the store. */
    delivery: Pick<CredentialDelivery, "revoke">;
  }) {}

  async liveQuestionChannel(scope: AxLiveQuestionScope, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const source = this.ownedQuestions.get(scope.sessionId);
    if (!source || source.taskId !== scope.taskId || source.gitlabUserId !== scope.gitlabUserId ||
        source.credentialId !== scope.credentialId || !source.hasCompletedTurn(scope.turnId)) return;
    const current = await this.deps.store.getTask(scope.taskId);
    if (!current || current.project.id !== scope.projectId || current.mergeRequest?.iid !== scope.mergeRequestIid ||
        current.generation !== scope.generation || current.headSha !== scope.headSha) return;
    await source.assertOwned();
    return { runOwner: source.runOwner, async answer(question: string, options: { stillAuthorized(): Promise<boolean>; signal: AbortSignal }) {
      const answer = await source.answer(scope.turnId, question, async () => {
        options.signal.throwIfAborted();
        if (!await options.stillAuthorized()) throw new Error("AX public question authorization changed");
      }, options.signal);
      if (!answer) throw new Error("AX original Session did not confirm the approved answer");
      return answer;
    } };
  }

  recordGitCredentialRedemption(grant: SessionGitCredentialGrant, token: string): Promise<boolean> {
    const key = requireEncryptionKey(parseEncryptionKey(this.deps.config.gitlabUserTokenEncryptionKey));
    const fingerprint = fingerprintAxGitCredential(key, grant.sessionId, token);
    return fingerprint ? recordAxSessionGitFingerprint(this.deps.db, grant, fingerprint) : Promise.resolve(false);
  }

  async isGitCredentialGrantLive(grant: SessionGitCredentialGrant): Promise<boolean> {
    const saved = await this.gitGrantCheckpoint(grant);
    return saved?.phase === "running" && Boolean(saved.processId) && saved.execution.executionId === axSessionExecutionId(grant.sessionId, grant.gitlabUserId, "agent");
  }

  async isGitTransportGrantLive(grant: SessionGitCredentialGrant, write: boolean): Promise<boolean> {
    if (!this.deps.gitTransportBaseUrl) return false;
    const saved = await this.gitGrantCheckpoint(grant);
    if (!saved) return false;
    if (!write && saved.execution.executionId === axSessionExecutionId(grant.sessionId, grant.gitlabUserId, "workspace")) {
      return !saved.sourceReadPending && ["starting", "running"].includes(saved.phase);
    }
    return saved.phase === "running" && Boolean(saved.processId) && saved.credentialGuest?.phase === "ready" &&
      saved.credentialGuest.appServer?.phase === "running" &&
      saved.execution.executionId === axSessionExecutionId(grant.sessionId, grant.gitlabUserId, "agent");
  }

  private async gitGrantCheckpoint(grant: SessionGitCredentialGrant) {
    const { db } = this.deps;
    const now = await databaseClock(db);
    const runtime = await db.axSessionRuntime.findFirst({ where: {
      sessionId: grant.sessionId, gitlabUserId: grant.gitlabUserId, runClaimUntil: { gt: now },
      session: { taskId: grant.taskId, gitlabUserId: grant.gitlabUserId, status: "OPEN", expiresAt: { gt: now } },
    }, select: { checkpointJson: true } });
    return runtime ? readAxSessionCheckpoint(runtime.checkpointJson) : undefined;
  }

  async readTerminalSize(taskId: string, gitlabUserId: number, sessionId?: string): Promise<{ cols: number; rows: number } | undefined> {
    const session = await this.deps.db.agentSession.findUnique({
      where: { taskId, ...(sessionId ? { id: sessionId } : {}), gitlabUserId, status: "OPEN", expiresAt: { gt: new Date() } },
      select: { axRuntime: { select: { gitlabUserId: true, checkpointJson: true } } },
    });
    const runtime = session?.axRuntime;
    if (runtime?.gitlabUserId !== gitlabUserId) return undefined;
    return confirmedAxSessionTerminalSize(readAxSessionCheckpoint(runtime.checkpointJson));
  }

  async start(input: Parameters<InteractiveSessionRuntime["start"]>[0]) {
    let owner: string | undefined;
    let closePairedTransport: (() => Promise<void>) | undefined;
    const timings: AxSessionStartupTiming[] = [];
    const started = performance.now();
    const measure = <T>(phase: AxSessionStartupPhase, operation: () => T | Promise<T>) =>
      measureAxSessionStartupPhase(phase, operation, timings);
    try { return await this.startOwned(input, value => { owner = value; }, measure, close => { closePairedTransport = close; }); }
    catch (error) {
      // Only this caller's live claim may dispose a proven unstarted agent.
      // Unknown launches/running processes retain their route and reservations.
      await closePairedTransport?.().catch(() => {});
      if (owner) await this.cleanupUnstarted(input, owner).catch(() => {});
      let retained = false;
      try {
        const saved = await this.deps.db.axSessionRuntime.findUnique({ where: { sessionId: input.sessionId } });
        retained = !!saved && readAxSessionCheckpoint(saved.checkpointJson).execution.executionId === axSessionExecutionId(input.sessionId, input.user.id, "agent");
      } catch { retained = !!owner; } // A failed observation cannot prove cleanup.
      if (retained && error && typeof error === "object") Object.assign(error, { axSessionRuntimeRetained: true });
      throw error;
    } finally {
      // One fixed-schema event observes startup without delaying terminal ready.
      // A slow or failed log write must not change the process/ownership result.
      const elapsedMs = Math.max(0, Math.round(performance.now() - started));
      try {
        void Promise.resolve(this.deps.store.addLog(input.task.id, "system", `AX Session startup timings ${JSON.stringify({
          sessionId: input.sessionId, elapsedMs, phases: timings,
        })}`)).catch(() => {});
      } catch { /* Startup telemetry is observational. */ }
    }
  }

  private async startOwned(input: Parameters<InteractiveSessionRuntime["start"]>[0], onOwned: (owner: string) => void,
    measure: <T>(phase: AxSessionStartupPhase, operation: () => T | Promise<T>) => Promise<T>,
    onPairedTransport: (close: () => Promise<void>) => void) {
    const { db, client, guest, config, store } = this.deps;
    const startupAbort = new AbortController();
    const startupSignal = AbortSignal.any([input.signal, startupAbort.signal]);
    const identity = { taskId: input.task.id, sessionId: input.sessionId, gitlabUserId: input.user.id };
    const agentId = axSessionExecutionId(input.sessionId, input.user.id, "agent");
    const saved = await db.axSessionRuntime.findUnique({ where: { sessionId: input.sessionId } });
    let runOwner: string;
    let execution: AxExecution;
    let credentialExecution: AxExecution | undefined;
    let pairedSessionDeadline: number | undefined;
    let closePairedTransport: (() => Promise<void>) | undefined;
    let closeOwnedGit: (() => Promise<void>) | undefined;
    let pairedTransportConnected: Promise<void> | undefined;
    let registerPairedQuestion: ((credentialId: string, allowText: (text: string) => boolean) => void) | undefined;
    let metadata: Metadata;
    if (saved && readAxSessionCheckpoint(saved.checkpointJson).execution.executionId === agentId) {
      const row = await claimAxSessionRuntime(db, identity);
      if (!row) throw new Error("AX Session is observed by another worker");
      runOwner = row.runOwner;
      const checkpoint = readAxSessionCheckpoint(row.checkpointJson);
      execution = checkpoint.execution;
      await measure("native_ensure", async () => assertAxSessionSandbox(await client.getTask(execution.task), checkpoint,
        axSessionSandboxImages(config)));
      onOwned(runOwner);
      if (checkpoint.credentialGuest) {
        // Browser reconnects reuse the active local handle. A lost host bridge
        // cannot be reconstructed from terminal output or by replaying Start.
        await store.closeSession(input.task.id, input.sessionId, input.user.id);
        throw new Error("AX Session transport ended; reopen after its saved runtime retires");
      }
      metadata = (await measure("recovery_validation", () => this.readRequest(execution, identity))).metadata;
    } else {
      startupSignal.throwIfAborted();
      const launch = await measure("credential_resolution", () => input.resolveLaunch());
      let transport: { baseUrl: string; grant: string } | undefined;
      const transportBaseUrl = this.deps.gitTransportBaseUrl;
      const pairedEligible = this.deps.substrate && input.task.agent === "codex" &&
        (launch.actualProvider ?? "default") === "default" && launch.injection && ["oauth", "apiKey"].includes(launch.nativeMethod) &&
        (launch.command.executable === undefined || launch.command.executable === "codex");
      const ownedGit = pairedEligible && input.task.mergeRequest ? this.deps.ownedGit : undefined;
      if (ownedGit) {
        const session = await db.agentSession.findUniqueOrThrow({ where: { id: input.sessionId } });
        pairedSessionDeadline = Math.min(session.expiresAt.getTime(), Date.parse(input.user.accessTokenExpiresAt));
      } else if (transportBaseUrl && pairedEligible) {
        const session = await db.agentSession.findUniqueOrThrow({ where: { id: input.sessionId } });
        const key = requireEncryptionKey(parseEncryptionKey(config.gitlabUserTokenEncryptionKey));
        transport = { baseUrl: transportBaseUrl,
          grant: issueSessionGitTransportGrant({ ...identity, projectId: input.task.project.id,
            repositories: sessionGitRepositories(input.task), expiresAt: session.expiresAt.toISOString() }, key) };
      }
      const basicGrant = transport && Buffer.from(`oauth2:${transport.grant}`).toString("base64");
      const redactor = createSecretRedactor([...Object.values(launch.env), ...(transport && basicGrant ? [transport.grant, basicGrant] : [])]);
      const historyScope = { taskId: input.task.id, gitlabUserId: input.user.id,
        provider: launch.actualProvider ?? "default", credentialId: launch.injection?.credentialId };
      const scopeKey = axHistoryArchiveKey(historyScope);
      const readBeforeEnsure = async (runOwner: string, signal: AbortSignal, sourceCleanupHash?: string): Promise<AxStagedSourceHistory | undefined> => {
        const preparingSession = { sessionId: input.sessionId, gitlabUserId: input.user.id, runOwner };
        const sourceOptions = { db, client, timeoutMs: config.ax!.timeoutMs, signal, preparingSession,
          log: (message: string) => store.addLog(input.task.id, "system", message) };
        if (sourceCleanupHash) await recoverAxSessionSourceWorker({ ...sourceOptions, taskId: input.task.id, sourceHash: sourceCleanupHash });
        const archive = await db.axSessionHistoryArchive.findUnique({ where: { bindingKey: scopeKey },
          select: { bindingKey: true } });
        if (archive) return;
        let historySource: Task | undefined;
        let templateProof: { source: Task; native: AxTask; template: AxTaskRef & { uid: string } } | undefined;
        const history = await prepareAxSessionHistory({ ...historyScope, store, guest, task: input.task,
          sessionId: input.sessionId, workspace: SOURCE_HISTORY_CWD, headSha: input.task.headSha ?? "",
          nativeMethod: launch.nativeMethod, currentSecrets: axHistorySecrets({ env: launch.env, files: [] }), signal,
          readSource: (source, read) => {
            historySource = source;
            return readAxSourceForSession({ ...sourceOptions, source }, async readSignal => {
              const history = await read(readSignal);
              if (ownedGit && this.deps.observeOrdinarySourceTemplate && source.runnerExecution) {
                const task = source.runnerExecution.execution.task;
                templateProof = await measure("source_template", async () => {
                  const native = await client.getTask(task, readSignal);
                  const template = native && await client.observeGeneratedWorkspaceTemplate(native, readSignal);
                  if (!native || !template) throw new Error("AX ordinary review template did not prove its sealed launch");
                  return { source, native, template };
                });
              }
              return history;
            });
          } });
        if (templateProof) {
          const { source, native, template } = templateProof;
          await measure("source_borrow_probe", () => this.deps.observeOrdinarySourceTemplate?.(source, native, template, signal));
        }
        const reason = history.status === "fresh" ? history.reason : history.files.some(file =>
          Buffer.byteLength(file.content) > MAX_AX_HISTORY_ROLLOUT_BYTES) ? "source_history_too_large" : undefined;
        if (reason) return { status: "fresh", reason, encryptedHistory: null, contentHash: null, scopeKey };
        if (!historySource) throw new Error("AX Session history source identity changed");
        return { ...sealAxHistoryArchive(stagedSourceBinding(historySource, historyScope, input.sessionId), history,
          parseEncryptionKey(config.gitlabUserTokenEncryptionKey)), scopeKey };
      };
      const workspace = await measure("workspace", () => prepareAxSessionWorkspace({ ...identity, db, store, client, guest,
        atespace: config.ax!.atespace, image: config.ax!.image, resources: config.ax!.resources,
        workerOptIn: config.ax!.sessionWorkerOptIn,
        legacyImage: config.ax!.sessionLegacyImage,
        config: { gitlabUrl: ownedGit ? AX_OWNED_GIT_URL : transport?.baseUrl ?? config.gitlabUrl,
          gitlabToken: ownedGit ? "" : transport?.grant ?? input.user.accessToken,
          gitlabUsername: transport || ownedGit ? "oauth2" : input.user.username, defaultBranch: config.defaultBranch,
          gitUserName: config.agentGitUserName, gitUserEmail: config.agentGitUserEmail,
          gitCoAuthorPolicy: config.agentGitCoAuthorPolicy },
        identity: resolveTaskGitIdentity(input.task, { name: config.agentGitUserName, email: config.agentGitUserEmail },
          actorIdentityFromOAuth(input.user, config.gitlabUrl)),
        redactor, timeoutMs: config.ax!.timeoutMs, signal: startupSignal, measure,
        ...(transport ? { gitTransport: true } : {}),
        ...(ownedGit ? { beforeWorkspaceStage: async (claim, placement, signal) => {
          const { name, atespace, creationTimestamp } = placement.metadata;
          const task = { name, atespace };
          const nativeId = placement.status?.id;
          if (!creationTimestamp || !nativeId) throw new Error("AX Workspace Git requires a current native Task identity");
          const checkpoint = readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
          if (!await measure("app_server_image", () => supportsAxSessionPairedAppServer(guest, checkpoint, signal))) {
            throw new Error("AX Workspace Git requires the pinned paired terminal image");
          }
          await ownedAxSessionRuntime(db, claim, true);
          const repositories = sessionGitRepositories(input.task);
          const mergeRequest = input.task.mergeRequest!;
          const checkpointAllowsGit = async (write: boolean) => {
            const runtime = await ownedAxSessionRuntime(db, claim, true);
            const saved = readAxSessionCheckpoint(runtime.checkpointJson);
            if (!isDeepStrictEqual(saved.execution.task, task)) return false;
            if (saved.execution.executionId === axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "workspace")) {
              return !write && !saved.sourceReadPending && ["starting", "running"].includes(saved.phase);
            }
            return saved.execution.executionId === agentId && saved.phase === "running" && !!saved.processId &&
              saved.credentialGuest?.phase === "ready" && saved.credentialGuest.appServer?.phase === "running";
          };
          const relay = await startAxOwnedGit({ guest, task, gitlabUrl: ownedGit.gitlabUrl, repositories,
            deadline: pairedSessionDeadline!, startupSignal: signal,
            accessToken: async write => {
              if (!await checkpointAllowsGit(write)) return;
              const user = await ownedGit.auth.authenticateUserId(claim.gitlabUserId);
              if (!user || user.id !== claim.gitlabUserId || !hasReadScope(user) ||
                (write && !hasWriteScope(user)) || !await ownedGit.auth.hasProjectAccess(user, input.task.project.id, DEVELOPER_ACCESS)) return;
              const current = await store.getTask(claim.taskId);
              const lifecycle = await store.getMergeRequestLifecycle(input.task.project.id, mergeRequest.iid);
              if (!current || current.project.id !== input.task.project.id || current.mergeRequest?.iid !== mergeRequest.iid ||
                current.headSha !== input.task.headSha || current.generation !== input.task.generation ||
                !isDeepStrictEqual(repositories, sessionGitRepositories(current)) || lifecycle?.status !== "OPEN" ||
                lifecycle.headSha !== current.headSha || lifecycle.generation !== current.generation ||
                !await checkpointAllowsGit(write)) return;
              const observed = await client.getTask(task, AbortSignal.timeout(5_000));
              if (observed?.status?.id !== nativeId || observed.status.phase !== "Running" ||
                !isDeepStrictEqual(observed.metadata.creationTimestamp, creationTimestamp)) return;
              return user.accessToken;
            },
          });
          closeOwnedGit = relay.close;
          onPairedTransport(closeOwnedGit);
        } } : {}),
        ...(input.task.agent === "codex" ? { beforeEnsure: (runOwner, signal, sourceCleanupHash) => measure("history", () => readBeforeEnsure(runOwner, signal, sourceCleanupHash)) } : {}) }));
      runOwner = workspace.runOwner;
      onOwned(runOwner);
      metadata = { sessionId: input.sessionId, gitlabUserId: input.user.id, agent: input.task.agent, nativeMethod: launch.nativeMethod, actualProvider: launch.actualProvider ?? "default",
        ...(launch.proxyTokenHash ? { proxyTokenHash: launch.proxyTokenHash } : {}),
        ...(launch.renewableOAuth ? { renewableOAuth: true } : {}),
        ...(launch.injection ? { injection: launch.injection } : {}) };
      if (input.task.agent === "codex") metadata.archive = { version: 1, taskId: input.task.id,
        projectId: input.task.project.id, mergeRequestIid: input.task.mergeRequest?.iid, issueIid: input.task.issue?.iid,
        headSha: input.task.headSha, generation: input.task.generation, workspace: workspace.workspacePath,
        workspaceHeadSha: workspace.headSha, sourceSessionId: input.sessionId, gitlabUserId: input.user.id,
        credentialId: metadata.injection?.credentialId, provider: metadata.actualProvider ?? "default" };
      const claim = { ...identity, runOwner };
      await this.assertProxyToken(input.task.id, identity, metadata.proxyTokenHash, metadata.injection?.credentialId);
      let previous = readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
      const usePaired = !!ownedGit || transport !== undefined;
      if (usePaired) {
        if (!ownedGit && !await measure("app_server_image", () => supportsAxSessionPairedAppServer(guest, previous, startupSignal))) {
          throw new Error("AX scoped Git workspace requires the pinned paired terminal image");
        }
        if (pairedSessionDeadline === undefined) {
          const session = await db.agentSession.findUniqueOrThrow({ where: { id: input.sessionId } });
          pairedSessionDeadline = Math.min(session.expiresAt.getTime(), Date.parse(input.user.accessTokenExpiresAt));
        }
        if (!(pairedSessionDeadline > Date.now())) throw new Error("AX Session is closed or expired");
      }
      const credentialAttempt = usePaired ? axSessionExecutionId(input.sessionId, input.user.id, "app-server") : agentId;
      const privateHome = `${axExecutionDirectory("/workspace", credentialAttempt)}/private`;
      const renewals = new Set<Promise<boolean>>();
      const heartbeat = setInterval(() => {
        // false means another replica closed or the Session expired: stop before StartProcess.
        const renewal = renewAxSessionRuntime(db, claim).then(open => {
          if (!open) startupAbort.abort(new Error("AX Session is closed or expired"));
          return open;
        }, error => { startupAbort.abort(error); return false; });
        renewals.add(renewal);
        void renewal.then(() => renewals.delete(renewal), () => renewals.delete(renewal));
      }, 20_000);
      heartbeat.unref();
      try {
        const substrate = this.deps.substrate;
        if (usePaired && substrate) {
          const image = previous.sandboxImage!;
          const pinnedTemplate = previous.credentialGuest?.pinnedTemplate ?? (!previous.credentialGuest
            ? await this.deps.credentialGuestTemplate?.(workspace.taskRef, image, startupSignal) : undefined);
          previous = await measure("credential_guest", () => prepareAxCredentialGuest({ db, claim, client, substrate,
            image, pinnedTemplate, resources: config.ax!.resources, timeoutMs: config.ax!.timeoutMs, signal: startupSignal, measure }));
        }
        const reservations = await this.reserve(input.task, claim, agentId, metadata, credentialAttempt);
        // The upstream SOCKS URL (it may carry credentials) is never an env
        // pointer or private file: it travels as its own hash-bound execution
        // input, which ax-execute deletes before the agent starts.
        const auth: { env: Record<string, string>; privateFiles: AxPrivateFile[]; socksProxyUrl?: string } =
          await measure("credential_preparation", async () => metadata.actualProvider === "default"
          ? prepareAxCredentialFiles({ config, agent: input.task.agent, executionRoot: "/workspace",
            executionId: credentialAttempt, injection: launch.injection, actualProvider: "default" })
          : { env: {}, privateFiles: [], socksProxyUrl: await readAxSocksProxyUrl(config) });
        startupSignal.throwIfAborted();
        await ownedAxSessionRuntime(db, claim, true);
        if (input.task.agent === "claude") {
          const [executable] = buildRunnerCommand({ ...launch.command, agent: "claude",
            workspace: workspace.workspacePath, mode: "interactive", supportsYolo: true });
          const timeoutMs = 5_000;
          // The interactive bridge runs a login shell with this private HOME.
          const probe = await guest.startProcess(workspace.taskRef, {
            command: ["sh", "-lc", 'if resolved=$(command -v "$1") && [ -x "$resolved" ]; then exit 0; fi; exit 1', "ci-agent-check-executable", executable!],
            cwd: workspace.workspacePath, timeoutMs,
            env: { HOME: privateHome, ...(launch.env.PATH !== undefined ? { PATH: launch.env.PATH } : {}) },
          }, startupSignal);
          const { process } = await guest.followProcess(workspace.taskRef, probe.processId, { timeoutMs, signal: startupSignal });
          startupSignal.throwIfAborted();
          if (process.exitCode === 1) throw new InteractiveExecutableUnavailableError();
          if (process.exitCode !== 0) throw new Error("AX could not confirm the Claude Code executable");
        }
        const env = { ...launch.env };
        for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) delete env[key];
        const gitKey = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
        if (transport) {
          delete env.GITLAB_TOKEN;
          env.CI_AGENT_AX_GIT_TRANSPORT_GRANT = transport.grant;
          env.CI_AGENT_AX_GIT_TRANSPORT_BASIC_TOKEN = basicGrant!;
        }
        else if (ownedGit) {
          delete env.GITLAB_TOKEN;
        }
        else if (gitKey) {
          const session = await db.agentSession.findUniqueOrThrow({ where: { id: input.sessionId } });
          const grant = issueSessionGitCredentialGrant({ ...identity, projectId: input.task.project.id,
            repositories: sessionGitRepositories(input.task), expiresAt: session.expiresAt.toISOString() }, gitKey);
          Object.assign(env, gitCredentialEnv(runnerCallbackBaseUrl(config, input.task), grant));
          const gitSettings = Number(env.GIT_CONFIG_COUNT ?? "0");
          const gitLabCredential = `credential.${config.gitlabUrl.replace(/\/$/, "")}`;
          env[`GIT_CONFIG_KEY_${gitSettings}`] = `${gitLabCredential}.useHttpPath`;
          env[`GIT_CONFIG_VALUE_${gitSettings}`] = "true";
          env[`GIT_CONFIG_KEY_${gitSettings + 1}`] = `${gitLabCredential}.helper`;
          env[`GIT_CONFIG_VALUE_${gitSettings + 1}`] = "";
          env.GIT_CONFIG_COUNT = String(gitSettings + 2);
        }
        Object.assign(env, { XDG_CONFIG_HOME: `${privateHome}/.config`, XDG_DATA_HOME: `${privateHome}/.local/share` }, auth.env);
        const currentSecrets = [...axHistorySecrets({ env, files: auth.privateFiles.map(file => ({ content: Buffer.from(file.content).toString("base64") })) }),
          ...(auth.socksProxyUrl !== undefined ? [auth.socksProxyUrl] : [])];
        const history = await measure("history", async () => {
          const archived = input.task.agent === "codex" ? await loadAxHistoryArchive(db, { taskId: input.task.id,
            task: input.task, gitlabUserId: input.user.id, sessionId: input.sessionId, runOwner, workspace: workspace.workspacePath,
            headSha: workspace.headSha, provider: metadata.actualProvider ?? "default", credentialId: metadata.injection?.credentialId,
            key: parseEncryptionKey(config.gitlabUserTokenEncryptionKey), secrets: currentSecrets }) : undefined;
          if (archived) return archived;
          const staged = workspace.stagedSourceHistory;
          if (staged && staged.scopeKey !== scopeKey) {
            return { status: "fresh", reason: "source_credential_or_provider_differs", files: [] } satisfies AxSessionHistory;
          }
          if (staged?.status === "resumed") {
            const source = await store.getTask(input.task.id);
            if (!source || source.headSha !== workspace.headSha) throw new Error("AX Session history source head changed");
            const sameHead = await assertAxSessionHistorySource(store, source, true);
            const history = openAxHistoryArchive(stagedSourceBinding(source, historyScope, input.sessionId), staged,
              { workspace: workspace.workspacePath, sessionId: input.sessionId, secrets: currentSecrets,
                key: parseEncryptionKey(config.gitlabUserTokenEncryptionKey) });
            return sameHead ? history : { status: "fresh", reason: "source_lifecycle_changed", files: [] } satisfies AxSessionHistory;
          }
          return { status: "fresh", reason: staged?.reason ?? (input.task.agent === "codex"
            ? "source_history_not_staged" : "agent_has_no_history_adapter"), files: [] } satisfies AxSessionHistory;
        });
        metadata.history = history.status === "resumed" ? { status: "resumed", sessionId: history.sessionId } : { status: "fresh", reason: history.reason };
        startupSignal.throwIfAborted();
        await ownedAxSessionRuntime(db, claim, true);
        if (metadata.agent === "codex") metadata.terminalHandoff = randomBytes(16).toString("hex");
        startupSignal.throwIfAborted();
        const launchInputs = { env: { ...env, [META]: JSON.stringify(metadata) },
          privateFiles: [...auth.privateFiles, ...history.files],
          ...(auth.socksProxyUrl !== undefined ? { socksProxyUrl: auth.socksProxyUrl } : {}) };
        const upload = usePaired ? planAxRemoteCodexTerminal(workspace.taskRef, {
          executionId: agentId, workspace: workspace.workspacePath, executionRoot: "/workspace",
          projectPath: input.task.project.pathWithNamespace, sourceBranch: input.task.mergeRequest?.sourceBranch,
          terminalHandoff: metadata.terminalHandoff!, pairedSessionDeadline,
          ...(history.status === "resumed" ? { threadId: history.sessionId } : {}),
        }) : planAxInteractiveExecution(workspace.taskRef, {
          ...launch.command, agent: input.task.agent, workspace: workspace.workspacePath, executionRoot: "/workspace",
          ...(input.task.agent === "codex" ? { codexInteractiveFresh: history.status === "fresh",
            ...(history.status === "resumed" ? { codexResumeSessionId: history.sessionId } : {}) } : {}),
          ...(metadata.terminalHandoff ? { terminalHandoff: metadata.terminalHandoff } : {}),
          executionId: agentId, projectPath: input.task.project.pathWithNamespace,
          sourceBranch: input.task.mergeRequest?.sourceBranch,
          ...launchInputs,
        });
        execution = upload.execution;
        await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
          backend: "ax", revision: previous.revision + 1, phase: "prepared", execution, offsets: { stdout: 0, stderr: 0 },
          ...(Object.hasOwn(previous, "sandboxImage") ? { sandboxImage: previous.sandboxImage } : {}),
          ...(Object.hasOwn(previous, "sandboxWorkerOptIn") ? { sandboxWorkerOptIn: previous.sandboxWorkerOptIn } : {}),
          ...(previous.credentialGuest ? { credentialGuest: previous.credentialGuest } : {}),
        } });
        if (reservations.credential && !usePaired) await bindAxCredentialExecution(db, reservations.credential, execution);
        if (reservations.writer) await bindAxCredentialExecution(db, reservations.writer, execution);
        if (input.task.agent === "codex") await store.addLog(input.task.id, "system", history.status === "resumed"
          ? "AX Session 已校验并接续当前任务的 Codex 历史"
          : `AX Session 新建 Codex 会话，未继承历史：${history.reason}`);
        startupSignal.throwIfAborted();
        await measure("upload", () => uploadAxExecution(guest, upload, startupSignal));
        if (usePaired) {
          const reservation = reservations.credential, companion = previous.credentialGuest;
          const deadline = pairedSessionDeadline;
          if (!reservation || !companion || deadline === undefined) throw new Error("AX paired Session ownership is unavailable");
          const pair = await measure("paired_transport", () => this.startPairedTransport({ claim, route: companion.task, workspace: workspace.workspacePath,
            threadId: metadata.history?.sessionId, credentialExecutionId: credentialAttempt,
            launchInputs, configOverrides: launch.command.codexConfigOverrides, reservation,
            pairedSessionDeadline: deadline, signal: startupSignal, onPairedTransport: closePair => {
              closePairedTransport = async () => { await Promise.all([closePair(), closeOwnedGit?.()]); };
              onPairedTransport(closePairedTransport);
            } }));
          credentialExecution = pair.execution;
          pairedTransportConnected = pair.connected;
          registerPairedQuestion = pair.registerQuestion;
        }
      } finally { clearInterval(heartbeat); await Promise.all([...renewals]); }
    }
    const claim = { ...identity, runOwner };
    if (metadata.agent !== input.task.agent) throw new Error("AX Session agent identity changed");
    await this.assertProxyToken(input.task.id, identity, metadata.proxyTokenHash, metadata.injection?.credentialId);
    await this.reserve(input.task, claim, agentId, metadata, credentialExecution?.executionId);
    const sealed = await measure("execution_validation", () => this.readRequest(credentialExecution ?? execution, identity));
    const redactor = createSecretRedactor(sealed.secrets);
    startupSignal.throwIfAborted();
    const session = await db.agentSession.findUniqueOrThrow({ where: { id: input.sessionId } });
    const oauthExpiry = Date.parse(input.user.accessTokenExpiresAt);
    if (!(oauthExpiry > Date.now())) throw new Error("AX Session authorization is expired");
    const deadline = Math.min(session.expiresAt.getTime(), sealed.metadata.renewableOAuth ? Infinity : oauthExpiry);
    if (pairedSessionDeadline !== undefined && deadline !== pairedSessionDeadline) throw new Error("AX Session expiry changed during paired launch");
    const timeoutMs = Math.floor(deadline - Date.now());
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("AX Session is closed or expired");
    const shutdownMs = pairedSessionDeadline === undefined ? 0 : PAIRED_SESSION_SHUTDOWN_MS;
    const readGitMatch = sealed.sessionGitGrant ? async () => {
      const runtime = await db.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: input.sessionId },
        select: { checkpointJson: true, gitlabUserId: true, runOwner: true } });
      if (runtime.gitlabUserId !== identity.gitlabUserId || runtime.runOwner !== runOwner) throw new Error("AX Session output owner changed");
      const fingerprints = axSessionGitFingerprints(runtime.checkpointJson);
      if (!fingerprints.length) return;
      const key = requireEncryptionKey(parseEncryptionKey(config.gitlabUserTokenEncryptionKey));
      return matchAxGitFingerprints(key, identity.sessionId, fingerprints);
    } : undefined;
    const output = await measure("output_preparation", () => createAxSessionOutput({ guest, execution: credentialExecution ?? execution, agent: input.task.agent,
      secrets: sealed.secrets, readNativeFiles: (metadata.actualProvider ?? "default") === "default", readGitMatch }));
    const process = await measure("native_start", () => startOrRecoverAxSession({ ...identity, runOwner, db, guest,
      timeoutMs: timeoutMs + shutdownMs, followTimeoutMs: timeoutMs + shutdownMs, inputDeadline: pairedSessionDeadline,
      persistOutput: true,
      output,
      ...(metadata.agent === "codex" ? { terminalResize: {
        cwd: sealed.cwd,
        ...(sealed.metadata.terminalHandoff ? { handoff: sealed.metadata.terminalHandoff } : {}),
        assertSandbox: async () => {
          const owned = await ownedAxSessionRuntime(db, claim);
          assertAxSessionSandbox(await client.getTask(execution.task), readAxSessionCheckpoint(owned.checkpointJson),
            axSessionSandboxImages(config));
        },
        onPreparationFailure: diagnostic => {
          void Promise.resolve(store.addLog(input.task.id, "system", `AX Session terminal preparation failed ${JSON.stringify({
            sessionId: input.sessionId, ...diagnostic,
          })}`)).catch(() => {});
        },
      } } : {}),
      cleanup: async () => {
        if (!closePairedTransport) return this.cleanupExited(input.task, claim, metadata, execution);
        await closePairedTransport();
        await store.closeSession(input.task.id, input.sessionId, input.user.id);
        const current = readAxSessionCheckpoint((await ownedClosedAxSessionRuntime(db, claim)).checkpointJson);
        const retired = await this.cleanupPairedCredential(input.task, claim, current);
        await this.cleanupPairedWorkspace(input.task, claim, retired);
        return retired;
      },
    }));
    if (pairedTransportConnected) {
      try { await pairedTransportConnected; }
      catch (error) { await process.terminate().catch(() => {}); throw error; }
    }
    if (registerPairedQuestion && metadata.injection?.credentialId && !input.signal.aborted) {
      registerPairedQuestion(metadata.injection.credentialId, text => redactor.redact(text) === text);
    }
    if (input.signal.aborted) await process.terminate();
    return { process, redactor, logsPersisted: true, ...(sealed.metadata.renewableOAuth ? { renewableOAuth: true as const } : {}),
      detach: async () => {
        await process.detach();
        await closePairedTransport?.();
      } };
  }

  private async startPairedTransport(input: {
    claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string };
    route: AxExecution["task"]; workspace: string; threadId?: string; credentialExecutionId: string;
    launchInputs: { env: Record<string, string>; privateFiles: AxPrivateFile[]; socksProxyUrl?: string };
    configOverrides?: string[]; reservation: { key: string; token: string }; pairedSessionDeadline: number; signal: AbortSignal;
    onPairedTransport: (close: () => Promise<void>) => void;
  }) {
    const { db, guest, substrate, client } = this.deps;
    if (!substrate) throw new Error("AX paired Session requires its Actor reader");
    const timeoutMs = Math.floor(input.pairedSessionDeadline - Date.now());
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("AX Session is closed or expired");
    const lifecycle = new AbortController();
    const signal = AbortSignal.any([input.signal, lifecycle.signal, AbortSignal.timeout(timeoutMs)]);
    const options = { db, guest, substrate, claim: input.claim, timeoutMs, signal };
    const relays: Array<() => Promise<unknown>> = [];
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      lifecycle.abort();
      if (this.ownedQuestions.get(input.claim.sessionId)?.runOwner === input.claim.runOwner) {
        this.ownedQuestions.delete(input.claim.sessionId);
      }
      await Promise.allSettled(relays.map(stop => stop()));
    })();
    input.onPairedTransport(close);
    const executor = await startAxCodexWorkspaceExecutorRelay({ ...options, workspace: input.workspace });
    relays.push(executor.close);
    const server = await startOrRecoverAxCredentialAppServer({ ...options, client,
      timeoutMs: input.pairedSessionDeadline - Date.now() + PAIRED_SESSION_SHUTDOWN_MS, launch: {
      reservation: input.reservation, upload: planAxCredentialCodexServer(input.route, { ...input.launchInputs,
        executionId: input.credentialExecutionId, executionRoot: "/workspace", workspace: input.workspace,
        configOverrides: input.configOverrides, pairedSessionDeadline: input.pairedSessionDeadline }),
    } });
    const credential = await startAxCodexGuestRelay({ ...options, role: "app-server" });
    relays.push(credential.close);
    const terminal = await startAxCodexGuestRelay({ ...options, role: "workspace" });
    relays.push(terminal.close);
    const recentTurns = new Map<string, string>();
    const policy = createAxCodexSessionPolicy({ workspace: input.workspace, executorId: "remote", threadId: input.threadId,
      assertOwner: async () => {
        signal.throwIfAborted();
        await ownedAxSessionRuntime(db, input.claim, true);
        if (Date.now() >= input.pairedSessionDeadline) throw new Error("AX Session is closed or expired");
      },
      allowWorkspaceTrust: true, projectTrust: async () => undefined, requirements: async () => null,
      onCompletedTurn: (threadId, turnId) => {
        recentTurns.set(turnId, threadId);
        if (recentTurns.size > 8) recentTurns.delete(recentTurns.keys().next().value!);
      },
    });
    const bridge = await startAxCodexSessionWebSocketBridge({ workspace: terminal.stream, credential: credential.stream, policy, signal });
    // A failure before the native terminal connects must leave the saved
    // Guest receipts for the same close/reconciliation path.
    const startup = setTimeout(() => { void close(); }, 30_000);
    startup.unref();
    void bridge.connected.finally(() => clearTimeout(startup)).catch(() => {});
    const registerQuestion = (credentialId: string, allowText: (text: string) => boolean) => {
      const assertPinned = async () => {
        await policy.assertOwner();
        const current = readAxSessionCheckpoint((await ownedAxSessionRuntime(db, input.claim, true)).checkpointJson);
        const paired = current.credentialGuest;
        if (paired?.phase !== "ready" || paired.appServer?.phase !== "running" ||
            !isDeepStrictEqual(paired.appServer.execution, server.execution)) throw new Error("AX question changed its native credential execution");
        await verifyAxRunningCredentialGuest(client, paired, current.sandboxWorkerOptIn, signal);
        await policy.assertOwner();
      };
      const binding: AxOwnedQuestionSession & { runOwner: string } = { ...input.claim, credentialId, assertOwned: assertPinned,
        latestCompletedTurn: () => signal.aborted ? undefined : [...recentTurns.keys()].at(-1),
        hasCompletedTurn: turnId => !signal.aborted && recentTurns.has(turnId),
        async answer(turnId, question, assertAuthorization, workerSignal) {
          const threadId = recentTurns.get(turnId);
          if (!threadId || signal.aborted) return;
          const authorized = async () => { await assertAuthorization(); await policy.assertOwner(); };
          await authorized();
          await assertPinned();
          const askSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000), ...(workerSignal ? [workerSignal] : [])]);
          const peer = await startAxCodexGuestRelay({ ...options, signal: askSignal, timeoutMs: 30_000, role: "app-server" });
          try { return await answerAxApprovedTurn({ stream: peer.stream, signal: askSignal, threadId, turnId, question,
            assertAuthorization: authorized, allowText }); }
          finally { await peer.close(); }
        },
      };
      this.ownedQuestions.set(input.claim.sessionId, binding);
      this.deps.observeOwnedQuestionSession?.(binding);
    };
    return { execution: server.execution, connected: bridge.connected, close, registerQuestion };
  }

  /** Cleanup retries use only the original ledger; they never reacquire credentials
   * already released by a confirmed exit. Unknown launches remain quarantined. */
  async reconcile(): Promise<{ cleaned: number; retained: number }> {
    const { db, guest, client, store } = this.deps;
    const now = await databaseClock(db);
    const rows = await db.axSessionRuntime.findMany({ include: { session: true } });
    let cleaned = 0, retained = 0;
    for (const saved of rows) {
      try {
        let checkpoint = readAxSessionCheckpoint(saved.checkpointJson);
        const expired = saved.session.status === "OPEN" && saved.session.expiresAt <= now;
        if (expired) await store.closeExpiredOpenSessions(now.toISOString(), {
          id: saved.sessionId, taskId: saved.session.taskId, createdAt: saved.session.createdAt.toISOString(), via: "ax_reconcile",
        });
        const closed = saved.session.status !== "OPEN" || expired;
        const agentId = axSessionExecutionId(saved.sessionId, saved.gitlabUserId, "agent");
        if (!closed && !(checkpoint.phase === "exited" && checkpoint.execution.executionId === agentId)) continue;
        const identity = { taskId: saved.session.taskId, sessionId: saved.sessionId, gitlabUserId: saved.gitlabUserId };
        const row = await claimAxSessionRuntime(db, { ...identity, allowClosed: true });
        if (!row) continue;
        const claim = { ...identity, runOwner: row.runOwner };
        checkpoint = readAxSessionCheckpoint(row.checkpointJson);
        const renewals = new Set<Promise<boolean>>();
        const heartbeat = setInterval(() => {
          const renewal = renewAxSessionRuntime(db, claim).catch(() => false);
          renewals.add(renewal);
          void renewal.then(() => renewals.delete(renewal), () => renewals.delete(renewal));
        }, 20_000);
        heartbeat.unref();
        try {
          const task = await store.getTask(identity.taskId);
          if (!task || task.agent !== saved.session.agent) throw new Error("AX Session business task or agent identity changed");
          const observeStrictStop = closed && checkpoint.execution.executionId === agentId && checkpoint.phase !== "prepared";
          // Guest routing attempts to resume the Actor even for resize, result and request reads.
          // Observe the exact agent sandbox before any of those recovery paths can run.
          const native = observeStrictStop ? await client.getTask(checkpoint.execution.task) : undefined;
          const strictStop = native?.status?.strictStop;
          if (native?.status?.phase === "Terminating" && strictStop && !strictStop.completed) {
            assertAxSessionSandbox(native, checkpoint, axSessionSandboxImages(this.deps.config));
            retained++;
            continue;
          }
          if (checkpoint.credentialGuest?.appServer &&
              checkpoint.credentialGuest.appServer.phase !== "prepared" && checkpoint.credentialGuest.phase !== "retired") {
            checkpoint = await this.cleanupPairedCredential(task, claim, checkpoint);
          }
          const pairedWorkspace = checkpoint.credentialGuest?.appServer !== undefined;
          if (checkpoint.terminalPty?.resize?.phase === "pending") {
            if (!closed) throw new Error("AX Session terminal resize is unconfirmed; cleanup remains fenced");
            assertAxSessionSandbox(observeStrictStop ? native : await client.getTask(checkpoint.execution.task), checkpoint,
              axSessionSandboxImages(this.deps.config));
            const confirmed = await recoverAxSessionTerminalResize(guest, checkpoint.terminalPty, { closedSession: true });
            // Unless the resize succeeded, leave the intent pending without replaying it.
            // The closed Session proceeds to stop its agent; cleanup then deletes
            // the sandbox and the helper with it (assertAxSessionResizeCleanup).
            if (confirmed) {
              await ownedAxSessionRuntime(db, claim);
              assertAxSessionSandbox(await client.getTask(checkpoint.execution.task), checkpoint, axSessionSandboxImages(this.deps.config));
              const updated = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: { ...checkpoint,
                revision: checkpoint.revision + 1, terminalPty: confirmed } });
              checkpoint = readAxSessionCheckpoint(updated.checkpointJson);
            }
          }
          if (checkpoint.sourceReadPending) {
            if (checkpoint.sourceCleanupHash) {
              await recoverAxSessionSourceWorker({ db, client, taskId: identity.taskId, preparingSession: claim,
                sourceHash: checkpoint.sourceCleanupHash, timeoutMs: this.deps.config.ax!.timeoutMs,
                log: message => store.addLog(identity.taskId, "system", message) });
              checkpoint = readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim)).checkpointJson);
            }
            await this.deps.delivery.revoke({ taskId: identity.taskId, sessionId: identity.sessionId });
            await completeAxUnstartedSessionCleanup(db, { ...claim, checkpoint });
            cleaned++; continue;
          }
          if (closed && isPreparedAxSessionWorkspace(checkpoint, identity)) {
            await this.cleanupPreparedWorkspace(claim);
            cleaned++; continue;
          }
          if (checkpoint.phase === "prepared") {
            if (checkpoint.execution.executionId !== agentId) throw new Error("AX Session workspace creation is unconfirmed");
            await this.cleanupUnstarted({ task, sessionId: identity.sessionId,
              user: { id: identity.gitlabUserId } }, claim.runOwner);
            cleaned++; continue;
          }
          if (!axSessionStoppedForCleanup(checkpoint)) {
            if (pairedWorkspace) {
              await ownedClosedAxSessionRuntime(db, claim);
              assertAxSessionSandbox(await client.getTask(checkpoint.execution.task), checkpoint, axSessionSandboxImages(this.deps.config));
            }
            let result = await recoverAxExecution(guest, checkpoint.execution);
            if (!result) {
              if (!checkpoint.processId) throw new Error("AX Session launch is unconfirmed");
              if (closed && !pairedWorkspace && task.agent === "codex" && checkpoint.execution.executionId === agentId) {
                const { metadata } = await this.readRequest(checkpoint.execution, identity);
                if (metadata.agent !== "codex" || !metadata.archive) throw new Error("AX Session cleanup history binding is unavailable");
                checkpoint = await recoverClosedAxSessionHistory({ ...claim, db, guest, client, image: this.deps.config.ax!.image,
                  legacyImage: this.deps.config.ax!.sessionLegacyImage,
                  archive: metadata.archive });
              } else {
                const receipt = await guest.stopProcess(checkpoint.execution.task, checkpoint.processId);
                result = await recoverAxExecution(guest, checkpoint.execution);
                if (!result && closed && task.agent === "claude" && checkpoint.execution.executionId === agentId) {
                  checkpoint = await this.confirmClaudeCopilotGuestExit(claim, checkpoint, receipt);
                } else if (!result || receipt.exitCode !== result.exitCode ||
                    (pairedWorkspace && (receipt.processId !== checkpoint.processId || receipt.state !== "PROCESS_STATE_EXITED"))) {
                  throw new Error("AX Session exit is unconfirmed");
                }
              }
            }
            if (result) {
              const updated = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: { ...checkpoint,
                phase: "exited", revision: checkpoint.revision + 1, exitCode: result.exitCode, offsets: result.offsets } });
              checkpoint = readAxSessionCheckpoint(updated.checkpointJson);
            }
          }
          if (pairedWorkspace) {
            await this.cleanupPairedWorkspace(task, claim, checkpoint);
          } else if (checkpoint.cleanupExitProof === "claude-copilot-guest") {
            if (!closed || task.agent !== "claude" || checkpoint.execution.executionId !== agentId) {
              throw new Error("AX Session cleanup exit proof belongs to a different execution");
            }
            await this.cleanupClaudeCopilotGuestExit(task, claim, checkpoint);
          } else if (checkpoint.execution.executionId === agentId) {
            const reservations = await db.axCredentialReservation.count({ where: { backend: "ax", taskId: task.id, attemptId: agentId } });
            // Deletion may have succeeded immediately before a server crash.
            if (!reservations && task.agent === "codex" && await confirmedAxHistoryArchive(db, { ...claim,
                execution: checkpoint.execution, key: parseEncryptionKey(this.deps.config.gitlabUserTokenEncryptionKey) })) {
              // A partial delete can remove the Guest before the AX Task record.
              await ownedAxSessionRuntime(db, claim);
              await this.deps.delivery.revoke({ taskId: task.id, sessionId: identity.sessionId });
              await client.deleteTask(checkpoint.execution.task);
              if (await client.getTask(checkpoint.execution.task)) throw new Error("AX Session sandbox deletion is unconfirmed");
            } else if (reservations || await client.getTask(checkpoint.execution.task)) {
              const { metadata } = await this.readRequest(checkpoint.execution, identity);
              if (metadata.agent !== task.agent) throw new Error("AX Session agent identity changed");
              await this.cleanupExited(task, claim, metadata, checkpoint.execution);
            } else if (task.agent === "codex") {
              throw new Error("AX Session sandbox is absent without a confirmed history archive");
            }
          } else {
            await client.deleteTask(checkpoint.execution.task);
            if (await client.getTask(checkpoint.execution.task)) throw new Error("AX Session sandbox deletion is unconfirmed");
          }
          await completeAxSessionCleanup(db, { ...claim, checkpoint });
          cleaned++;
        } finally { clearInterval(heartbeat); await Promise.all([...renewals]); }
      } catch { retained++; } // Preserve uncertain ownership; never log sealed inputs.
    }
    return { cleaned, retained };
  }

  private async confirmCredentialAppServerExit(
    claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    checkpoint: AxSessionCheckpoint,
  ): Promise<AxSessionCheckpoint> {
    const { db, guest } = this.deps;
    const credentialGuest = checkpoint.credentialGuest;
    const appServer = credentialGuest?.appServer;
    if (!credentialGuest || !appServer || appServer.phase === "prepared" || appServer.phase === "exited") return checkpoint;
    await assertAxCredentialGuestActor(credentialGuest, this.deps.substrate);
    await ownedAxSessionRuntime(db, claim);
    let result = await readAxExecutionReceipt(guest, appServer.execution);
    if (!result && appServer.processId) {
      const stopped = await guest.stopProcess(credentialGuest.task, appServer.processId, PAIRED_SESSION_SHUTDOWN_MS);
      result = await readAxExecutionReceipt(guest, appServer.execution);
      if (!result || stopped.state !== "PROCESS_STATE_EXITED" || stopped.processId !== appServer.processId ||
          stopped.exitCode !== result.exitCode) {
        throw new Error("AX Session credential app-server exit is unconfirmed");
      }
    }
    if (!result) throw new Error("AX Session credential app-server exit is unconfirmed");
    const saved = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
      ...checkpoint, revision: checkpoint.revision + 1,
      credentialGuest: { ...credentialGuest, appServer: {
        ...appServer, phase: "exited", revision: appServer.revision + 1, exitCode: result.exitCode,
      } },
    } });
    return readAxSessionCheckpoint(saved.checkpointJson);
  }

  private async cleanupPairedCredential(
    task: Task, claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string }, checkpoint: AxSessionCheckpoint,
  ) {
    const stopped = await this.confirmCredentialAppServerExit(claim, checkpoint);
    const paired = stopped.credentialGuest;
    const appServer = paired?.appServer;
    if (paired?.phase === "retired") return stopped;
    if (paired?.phase !== "ready" || appServer?.phase !== "exited") throw new Error("AX Session credential Guest cannot be retired");
    await this.archiveExited(task, claim, appServer.execution);
    const rows = await this.deps.db.axCredentialReservation.findMany({
      where: { backend: "ax", taskId: task.id, attemptId: appServer.execution.executionId },
    });
    if (rows.length) {
      await assertAxCredentialGuestActor(paired, this.deps.substrate);
      const { metadata } = await this.readRequest(appServer.execution, claim);
      const key = axNativeCredentialKey("codex", metadata.injection?.credentialId);
      if (rows.length !== 1 || rows[0]!.key !== key || metadata.agent !== "codex" || metadata.actualProvider !== "default" ||
          !["oauth", "apiKey"].includes(metadata.nativeMethod) || !metadata.injection) {
        throw new Error("AX Session credential app-server reservation identity changed");
      }
      await this.syncExitedNativeCredential(task, claim, metadata, appServer.execution, rows[0]!);
    }
    return this.retireCredentialGuest(claim, stopped, paired);
  }

  private async retireCredentialGuest(
    claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    checkpoint: AxSessionCheckpoint,
    paired: NonNullable<AxSessionCheckpoint["credentialGuest"]>,
  ) {
    const { db, client, substrate } = this.deps;
    if (!substrate || (paired.appServer && !["prepared", "exited"].includes(paired.appServer.phase))) {
      throw new Error("AX Session credential Guest is not ready for retirement");
    }
    if (paired.appServer && await db.axCredentialReservation.count({ where: { backend: "ax",
        taskId: claim.taskId, attemptId: paired.appServer.execution.executionId } })) {
      throw new Error("AX Session credential Guest still holds a credential reservation");
    }
    const current = readAxSessionCheckpoint((await ownedClosedAxSessionRuntime(db, claim)).checkpointJson);
    if (!isDeepStrictEqual(current, checkpoint)) throw new Error("AX Session credential Guest checkpoint changed");
    const remote = await client.getTask(paired.task);
    if (remote) {
      assertAxCredentialGuestTask(remote, paired, checkpoint.sandboxWorkerOptIn);
      await assertAxCredentialGuestActor(paired, this.deps.substrate);
      await ownedClosedAxSessionRuntime(db, claim);
      await client.deleteTask(paired.task);
    }
    const [remainingTask, remainingActor] = await Promise.all([
      client.getTask(paired.task),
      substrate.getActor(paired.task),
    ]);
    if (remainingTask || remainingActor) throw new Error("AX Session credential Guest retirement is unconfirmed");
    const retired = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
      ...checkpoint, revision: checkpoint.revision + 1, credentialGuest: { ...paired, phase: "retired" },
    } });
    return readAxSessionCheckpoint(retired.checkpointJson);
  }

  private async cleanupPairedWorkspace(
    task: Task, claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    checkpoint: AxSessionCheckpoint,
  ) {
    const { db } = this.deps;
    const attemptId = checkpoint.execution.executionId;
    const writerKey = task.mergeRequest ? axMergeRequestWriterKey(task.project.id, task.mergeRequest.iid) : undefined;
    const rows = await db.axCredentialReservation.findMany({ where: { backend: "ax", taskId: task.id, attemptId } });
    if (rows.some(row => row.key !== writerKey)) throw new Error("AX Session workspace writer changed");
    await this.removePairedWorkspace(claim, checkpoint);
    if (rows[0]) await releaseAxWorkspaceWriter(db, { taskId: task.id, runOwner: claim.runOwner, attemptId,
      key: rows[0].key, token: rows[0].token, mrWriter: true, session: { sessionId: claim.sessionId, gitlabUserId: claim.gitlabUserId } });
  }

  private async removePairedWorkspace(
    claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    checkpoint: AxSessionCheckpoint,
  ) {
    const { db, client, substrate, config } = this.deps;
    if (!substrate || checkpoint.credentialGuest?.phase !== "retired") throw new Error("AX Session credential Guest retirement is unconfirmed");
    const ref = checkpoint.execution.task;
    const native = await client.getTask(ref);
    if (native) assertAxSessionSandbox(native, checkpoint, axSessionSandboxImages(config));
    await ownedClosedAxSessionRuntime(db, claim);
    await this.deps.delivery.revoke({ taskId: claim.taskId, sessionId: claim.sessionId });
    if (native) await client.deleteTask(ref);
    if (await client.getTask(ref) || await substrate.getActor(ref)) throw new Error("AX Session workspace retirement is unconfirmed");
  }

  private async confirmClaudeCopilotGuestExit(
    claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    checkpoint: AxSessionCheckpoint, receipt: AxProcess,
  ): Promise<AxSessionCheckpoint> {
    const { db, client, config } = this.deps;
    const { execution } = checkpoint;
    const command = ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash];
    if (receipt.processId !== checkpoint.processId || receipt.state !== "PROCESS_STATE_EXITED" ||
        !isDeepStrictEqual(receipt.command, command) || !Number.isInteger(receipt.exitCode) ||
        receipt.exitCode < 0 || receipt.exitCode > 255) throw new Error("AX Session exit is unconfirmed");
    assertAxSessionSandbox(await client.getTask(execution.task), checkpoint, axSessionSandboxImages(config));
    const { metadata } = await this.readRequest(execution, claim);
    if (metadata.agent !== "claude" || metadata.actualProvider !== "copilot") throw new Error("AX Session exit is unconfirmed");
    await ownedClosedAxSessionRuntime(db, claim);
    const saved = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
      ...checkpoint, phase: "exited", revision: checkpoint.revision + 1, exitCode: receipt.exitCode,
      cleanupExitProof: "claude-copilot-guest",
    } });
    return readAxSessionCheckpoint(saved.checkpointJson);
  }

  private async cleanupClaudeCopilotGuestExit(
    task: Task, claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    checkpoint: AxSessionCheckpoint,
  ): Promise<void> {
    const { db, client, config } = this.deps;
    const { execution } = checkpoint;
    const writerKey = task.mergeRequest ? axMergeRequestWriterKey(task.project.id, task.mergeRequest.iid) : undefined;
    const rows = await db.axCredentialReservation.findMany({ where: { backend: "ax", taskId: task.id, attemptId: execution.executionId } });
    if (rows.some(row => row.key !== writerKey)) throw new Error("AX Session reservation identity changed");
    const remote = await client.getTask(execution.task);
    if (remote) {
      assertAxSessionSandbox(remote, checkpoint, axSessionSandboxImages(config));
      await ownedClosedAxSessionRuntime(db, claim);
      await client.deleteTask(execution.task);
      if (await client.getTask(execution.task)) throw new Error("AX Session sandbox deletion is unconfirmed");
    }
    await ownedClosedAxSessionRuntime(db, claim);
    await this.deps.delivery.revoke({ taskId: task.id, sessionId: claim.sessionId });
    const writer = rows[0];
    if (writer) await releaseAxWorkspaceWriter(db, { taskId: task.id, runOwner: claim.runOwner,
      attemptId: execution.executionId, key: writer.key, token: writer.token, mrWriter: true,
      session: { sessionId: claim.sessionId, gitlabUserId: claim.gitlabUserId } });
  }

  private async cleanupExited(task: Task, claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    metadata: Metadata, execution: AxExecution) {
    const { db, client } = this.deps;
    await ownedAxSessionCleanupRuntime(db, claim);
    if (task.agent === "codex") await this.archiveExited(task, claim, execution, metadata);
    const rows = await db.axCredentialReservation.findMany({ where: { backend: "ax", taskId: task.id, attemptId: execution.executionId } });
    const nativeKey = (metadata.actualProvider ?? "default") === "default"
      ? axNativeCredentialKey(task.agent, metadata.injection?.credentialId) : undefined;
    const writerKey = task.mergeRequest ? axMergeRequestWriterKey(task.project.id, task.mergeRequest.iid) : undefined;
    if (rows.some(row => row.key !== nativeKey && row.key !== writerKey)) throw new Error("AX Session reservation identity changed");
    const base = { taskId: task.id, runOwner: claim.runOwner, attemptId: execution.executionId,
      session: { sessionId: claim.sessionId, gitlabUserId: claim.gitlabUserId } };
    const native = rows.find(row => row.key === nativeKey);
    if (native) await this.syncExitedNativeCredential(task, claim, metadata, execution, native);
    const writer = rows.find(row => row.key === writerKey);
    if (writer) await releaseAxWorkspaceWriter(db, { ...base, key: writer.key, token: writer.token, mrWriter: true });
    await ownedAxSessionRuntime(db, claim);
    await this.revokeProxyToken(task.id, claim, metadata.proxyTokenHash, metadata.injection?.credentialId);
    await client.deleteTask(execution.task);
    if (await client.getTask(execution.task)) throw new Error("AX Session sandbox deletion is unconfirmed");
  }

  private async syncExitedNativeCredential(
    task: Task, claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    metadata: Metadata, execution: AxExecution, native: { key: string; token: string },
  ) {
    const { db, store, guest, config } = this.deps;
    const reservation = { taskId: task.id, runOwner: claim.runOwner, attemptId: execution.executionId,
      session: { sessionId: claim.sessionId, gitlabUserId: claim.gitlabUserId }, key: native.key, token: native.token };
    const adaptedStore = { getTask: async (id: string) => {
      if (id !== task.id) return undefined;
      const runtime = await ownedAxSessionRuntime(db, claim);
      const business = await store.getTask(id);
      if (!business) throw new Error("AX Session business task is missing");
      const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
      const runnerExecution = execution.executionId === axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "app-server")
        ? checkpoint.credentialGuest?.appServer : checkpoint;
      if (!runnerExecution || !isDeepStrictEqual(runnerExecution.execution, execution)) {
        throw new Error("AX Session credential execution changed");
      }
      return { ...business, status: "RUNNING" as const, runOwner: claim.runOwner, runClaimUntil: runtime.runClaimUntil.toISOString(),
        runnerExecution, payload: { providerResolved: { actual: "default", nativeMethod: metadata.nativeMethod,
          ...(metadata.injection ? { credentialId: metadata.injection.credentialId } : {}) } } };
    }, updateCredential: store.updateCredential.bind(store) };
    if (metadata.nativeMethod === "oauth") await persistAxCredentialRefresh(db, reservation, { store: adaptedStore,
      guest, config, taskId: task.id, runOwner: claim.runOwner, injection: metadata.injection, actualProvider: "default",
      session: { db, sessionId: claim.sessionId, gitlabUserId: claim.gitlabUserId } });
    else await writeAxReservedCredential(db, reservation, async () => {});
    await releaseAxCredentialReservation(db, reservation);
  }

  private async archiveExited(task: Task, claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string },
    execution: AxExecution, expectedMetadata?: Metadata) {
    const { db, guest, config } = this.deps;
    const key = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
    if (await confirmedAxHistoryArchive(db, { ...claim, execution, key })) return;
    const runtime = await ownedAxSessionRuntime(db, claim);
    const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
    const paired = checkpoint.credentialGuest;
    const source = paired ? paired.appServer : checkpoint;
    if (!source || !axSessionStoppedForCleanup(source) || !isDeepStrictEqual(source.execution, execution)) {
      throw new Error("AX Session history requires its stopped-writer proof");
    }
    if (paired) await assertAxCredentialGuestActor(paired, this.deps.substrate);
    const sealed = await this.readRequest(execution, claim);
    const { metadata } = sealed;
    if (metadata.agent !== "codex" ||
        (expectedMetadata && !isDeepStrictEqual(metadata, JSON.parse(JSON.stringify(expectedMetadata)))) ||
        !metadata.archive || metadata.archive.taskId !== task.id ||
        metadata.archive.sourceSessionId !== claim.sessionId || metadata.archive.gitlabUserId !== claim.gitlabUserId ||
        metadata.archive.credentialId !== metadata.injection?.credentialId || metadata.archive.provider !== (metadata.actualProvider ?? "default") || metadata.archive.workspace !== sealed.cwd) {
      throw new Error("AX Session history launch binding is unavailable");
    }
    const binding = { ...metadata.archive, execution };
    let history;
    if (!binding.credentialId || !binding.headSha || binding.workspaceHeadSha !== binding.headSha) {
      history = { status: "fresh" as const, reason: "session_history_binding_unknown", files: [] as [] };
    } else {
      const refreshed = metadata.actualProvider === "default" ? await readAxExecutionCredentialTokens(guest, execution, task.agent) : [];
      const gitMatch = sealed.sessionGitGrant
        ? matchAxGitFingerprints(requireEncryptionKey(key), claim.sessionId, axSessionGitFingerprints(runtime.checkpointJson)) : undefined;
      const historyInput = { guest, execution, task,
        sourceWorkspace: binding.workspace, workspace: binding.workspace, sessionId: claim.sessionId,
        gitlabUserId: claim.gitlabUserId, credentialId: binding.credentialId,
        currentSecrets: [...sealed.secrets, ...refreshed], requestLimit: 32 * 1024 * 1024,
        ...(gitMatch ? { redactAdditional: (text: string) => redactAxGitFingerprints(text, gitMatch) } : {}) };
      history = !paired && checkpoint.cleanupRecovery?.phase === "confirmed"
        ? await readClosedAxSessionHistory({ ...historyInput, db, runOwner: claim.runOwner })
        : await readAxExecutionSessionHistory({ ...historyInput, exitCode: source.exitCode! });
      if (history.status === "fresh" && ["source_history_not_exported", "source_history_unavailable"].includes(history.reason)) {
        throw new Error("AX Session history export is unavailable; retaining sandbox");
      }
    }
    await saveAxHistoryArchive(db, { binding, history, runOwner: claim.runOwner, key });
  }

  private async cleanupPreparedWorkspace(claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string }) {
    const { db, client } = this.deps;
    let checkpoint = readAxSessionCheckpoint((await ownedClosedAxSessionRuntime(db, claim)).checkpointJson);
    if (!isPreparedAxSessionWorkspace(checkpoint, claim)) throw new Error("AX Session workspace launch is unconfirmed");
    const ref = checkpoint.execution.task;
    const reservations = await db.axCredentialReservation.count({ where: {
      backend: "ax", taskId: claim.taskId, attemptId: { in: [checkpoint.execution.executionId, axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "agent")] },
    } });
    if (reservations) throw new Error("AX Session workspace credentials are retained");
    const native = await client.getTask(ref);
    if (native || !checkpoint.workspaceDeleteIntent) {
      assertAxSessionSandbox(native, checkpoint, axSessionSandboxImages(this.deps.config));
    }
    if (!checkpoint.workspaceDeleteIntent) {
      // Create/Resume and directory initialization can precede the workspace
      // launch, but that launch must save "starting" before issuing its RPC.
      // Record the observed dedicated sandbox before deleting it so a later
      // owner can distinguish a lost delete reply from a lost create reply.
      const updated = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
        ...checkpoint, revision: checkpoint.revision + 1, workspaceDeleteIntent: true,
      } });
      checkpoint = readAxSessionCheckpoint(updated.checkpointJson);
    }
    await this.deps.delivery.revoke({ taskId: claim.taskId, sessionId: claim.sessionId });
    const beforeDelete = readAxSessionCheckpoint((await ownedClosedAxSessionRuntime(db, claim)).checkpointJson);
    if (!isDeepStrictEqual(beforeDelete, checkpoint)) throw new Error("AX Session workspace cleanup checkpoint changed");
    if (native) await client.deleteTask(ref);
    if (await client.getTask(ref)) throw new Error("AX Session workspace deletion is unconfirmed");
    await completeAxUnstartedSessionCleanup(db, { ...claim, checkpoint });
  }

  private async cleanupUnstarted(input: { task: Task; sessionId: string; user: Pick<AuthenticatedGitLabUser, "id"> }, runOwner: string) {
    const { db, store, client, substrate } = this.deps;
    const identity = { taskId: input.task.id, sessionId: input.sessionId, gitlabUserId: input.user.id, runOwner };
    const runtime = await ownedAxSessionRuntime(db, identity);
    let checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
    const agentId = axSessionExecutionId(input.sessionId, input.user.id, "agent");
    const workspaceId = axSessionExecutionId(input.sessionId, input.user.id, "workspace");
    if (!((checkpoint.phase === "prepared" && checkpoint.execution.executionId === agentId) ||
        (checkpoint.phase === "exited" && checkpoint.execution.executionId === workspaceId))) return;
    await store.closeSession(input.task.id, input.sessionId);
    const credentialGuest = checkpoint.credentialGuest;
    if (credentialGuest?.phase === "ready") {
      const appServer = credentialGuest.appServer;
      if (appServer && appServer.phase !== "prepared") throw new Error("AX Session credential app-server launch is unconfirmed");
      const attemptId = axSessionExecutionId(identity.sessionId, identity.gitlabUserId, "app-server");
      const reservations = await db.axCredentialReservation.findMany({
        where: { backend: "ax", taskId: input.task.id, attemptId },
      });
      for (const row of reservations) await releaseAxUnstartedCredentialReservation(db, {
        ...identity, attemptId, key: row.key, token: row.token,
        session: { sessionId: identity.sessionId, gitlabUserId: identity.gitlabUserId },
      });
      checkpoint = await this.retireCredentialGuest(identity, checkpoint, credentialGuest);
    } else if (credentialGuest?.phase === "planned") {
      if (!substrate || await client.getTask(credentialGuest.task) || await substrate.getActor(credentialGuest.task)) {
        throw new Error("AX Session credential Guest still needs retirement");
      }
      const updated = await checkpointAxSessionRuntime(db, { ...identity, checkpoint: {
        ...checkpoint, revision: checkpoint.revision + 1, credentialGuest: { ...credentialGuest, phase: "retired" },
      } });
      checkpoint = readAxSessionCheckpoint(updated.checkpointJson);
    }
    // No agent RPC was issued. The closed Session scope is safe even when
    // upload failed before a sealed request became readable.
    await this.deps.delivery.revoke({ taskId: input.task.id, sessionId: input.sessionId });
    const rows = await db.axCredentialReservation.findMany({ where: { backend: "ax", taskId: input.task.id, attemptId: agentId } });
    for (const row of rows) await releaseAxUnstartedCredentialReservation(db, { taskId: input.task.id, runOwner,
      attemptId: agentId, key: row.key, token: row.token, session: { sessionId: input.sessionId, gitlabUserId: input.user.id },
      ...(input.task.mergeRequest && row.key === axMergeRequestWriterKey(input.task.project.id, input.task.mergeRequest.iid) ? { mrWriter: true as const } : {}) });
    if (credentialGuest?.actorUid) await this.removePairedWorkspace(identity, checkpoint);
    else {
      await client.deleteTask(checkpoint.execution.task);
      if (await client.getTask(checkpoint.execution.task)) throw new Error("AX Session unstarted sandbox deletion is unconfirmed");
    }
    if (checkpoint.phase === "prepared") await completeAxUnstartedSessionCleanup(db, { ...identity, checkpoint });
    else await completeAxSessionCleanup(db, { ...identity, checkpoint });
  }

  private async reserve(task: Task, claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string }, attemptId: string,
    meta: Metadata, credentialAttemptId = attemptId) {
    const base = { taskId: claim.taskId, runOwner: claim.runOwner, attemptId,
      session: { sessionId: claim.sessionId, gitlabUserId: claim.gitlabUserId } };
    const native = (meta.actualProvider ?? "default") === "default";
    const credentialBase = { ...base, attemptId: credentialAttemptId };
    const credential = native ? await acquireAxCredentialReservation(this.deps.db, { ...credentialBase,
      key: axNativeCredentialKey(task.agent, meta.injection?.credentialId) }) : undefined;
    if (native && !credential) throw new AxCredentialBusyError();
    // A Session holds only the MR workspace writer; it has an independent Issue workspace (ax-workspace-writer.ts).
    const writerClaim = axMergeRequestWriterClaim(task, base);
    const writer = writerClaim ? await acquireAxWorkspaceWriter(this.deps.db, writerClaim) : undefined;
    if (task.mergeRequest && !writer) throw new AxCredentialBusyError();
    return { credential: credential ? { ...credentialBase, key: credential.key, token: credential.token } : undefined,
      writer: writer ? { ...base, mrWriter: true as const, key: writer.key, token: writer.token } : undefined };
  }

  private async assertProxyToken(taskId: string, identity: { sessionId: string; gitlabUserId: number }, tokenHash?: string, credentialId?: string) {
    if (!tokenHash) return;
    const token = await this.deps.store.getProxyTaskToken(tokenHash);
    if (!token || token.taskId !== taskId || token.sessionId !== identity.sessionId || token.gitlabUserId !== identity.gitlabUserId || (credentialId !== undefined && token.credentialId !== credentialId) ||
        token.revokedAt !== undefined || Date.parse(token.expiresAt) <= Date.now()) {
      throw new Error("AX Session proxy token is not usable for this saved identity");
    }
  }

  private async revokeProxyToken(taskId: string, identity: { sessionId: string; gitlabUserId: number }, tokenHash?: string, credentialId?: string) {
    if (!tokenHash) return;
    const token = await this.deps.store.getProxyTaskToken(tokenHash);
    if (!token) return; // Retention may already have removed the expired exact hash.
    if (token.taskId !== taskId || token.sessionId !== identity.sessionId || token.gitlabUserId !== identity.gitlabUserId || (credentialId !== undefined && token.credentialId !== credentialId)) {
      throw new Error("AX Session proxy token identity changed");
    }
    await this.deps.delivery.revoke({ tokenHash });
  }

  private async readRequest(execution: AxExecution, identity: { sessionId: string; gitlabUserId: number }) {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of this.deps.guest.readFile(execution.task, execution.requestPath)) {
      size += chunk.length; if (size > 32 * 1024 * 1024) throw new Error("AX Session sealed request is too large"); chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    if (createHash("sha256").update(raw).digest("hex") !== execution.requestHash) throw new Error("AX Session sealed request changed");
    let request: { version: number; cwd: string; executionId: string; env: Record<string, string>; files: Array<{ path?: string; content: string }> };
    let metadata: Metadata;
    try { request = JSON.parse(raw.toString("utf8")); metadata = JSON.parse(request.env[META]!); }
    catch { throw new Error("AX Session sealed launch metadata is invalid"); }
    if (request.version !== 1 || typeof request.cwd !== "string" || request.executionId !== execution.executionId || metadata.sessionId !== identity.sessionId ||
        metadata.gitlabUserId !== identity.gitlabUserId || !["apiKey", "oauth", "unknown"].includes(metadata.nativeMethod)) {
      throw new Error("AX Session sealed launch belongs to another identity");
    }
    if (metadata.actualProvider !== undefined && !["default", "copilot", "custom"].includes(metadata.actualProvider)) {
      throw new Error("AX Session sealed provider is invalid");
    }
    if (metadata.terminalHandoff !== undefined && (metadata.agent !== "codex" ||
        typeof metadata.terminalHandoff !== "string" || !/^[a-f0-9]{32}$/.test(metadata.terminalHandoff))) {
      throw new Error("AX Session sealed terminal handoff is invalid");
    }
    if (metadata.renewableOAuth !== undefined && (metadata.renewableOAuth !== true || !metadata.proxyTokenHash ||
        (metadata.actualProvider !== "copilot" && metadata.actualProvider !== "custom"))) {
      throw new Error("AX Session renewable authorization requires a sealed scoped model route");
    }
    if (metadata.proxyTokenHash !== undefined && !/^[a-f0-9]{64}$/.test(metadata.proxyTokenHash)) {
      throw new Error("AX Session sealed proxy token identity is invalid");
    }
    // Value redaction includes token-shaped leaves in the exact launch snapshot,
    // rather than today's source files which might have changed after a crash.
    if (request.env.CI_AGENT_RUNNER_AGENT !== metadata.agent || !Array.isArray(request.files)) throw new Error("AX Session sealed agent request is invalid");
    // Includes the Git push grant (CI_AGENT_GIT_CREDENTIAL_GRANT, !347 review). Not
    // "credential": the sealed metadata's credentialId is an identity, not a secret.
    const secrets = Object.entries(request.env).filter(([key]) => /token|key|secret|password|grant/i.test(key)).map(([, value]) => value);
    const collect = (value: unknown, key = ""): void => {
      if (typeof value === "string" && value.length >= 8 && /token|key|secret|access|refresh|password|grant/i.test(key)) secrets.push(value);
      else if (value && typeof value === "object") Object.entries(value).forEach(([key, value]) => collect(value, key));
    };
    for (const value of Object.values(request.env)) {
      try { collect(JSON.parse(value)); } catch { /* Plain env values are already covered by their key. */ }
    }
    for (const file of request.files) {
      if (file.path?.startsWith(".codex/sessions/")) continue; // Conversation text is not an auth snapshot.
      const content = Buffer.from(file.content, "base64").toString("utf8");
      try { collect(JSON.parse(content)); } catch { if (content.length >= 8) secrets.push(content.trim()); }
    }
    const sessionGitGrant = request.env[GIT_CREDENTIAL_GRANT_ENV]?.startsWith(SESSION_GIT_CREDENTIAL_GRANT_PREFIX) ?? false;
    return { metadata, secrets, cwd: request.cwd, sessionGitGrant };
  }
}
