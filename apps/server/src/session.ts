import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";

import { DOCKER_NATIVE_TERMINAL_IMAGE_LABEL, DOCKER_OWNED_CODEX_PEER_IMAGE_LABEL, InteractiveExecutableUnavailableError, RETAINED_CREDENTIAL_OWNER_LABEL, terminalResizeCapability, type AgentRunner, type InteractiveProcessHandle, type InteractiveSessionOptions, type RunnerVolumeMount } from "@ci-agent/runner";
import { buildRunnerCommand } from "@ci-agent/runner/src/commands.ts";
import { createSecretRedactor, type SecretRedactor, type Task } from "@ci-agent/shared";
import { codexStartedThreadId, promoteLatestCodexExecSession } from "./agents/codex/session-history.ts";
import type { CodexGatewayHistory } from "./runtime/docker/codex-gateway-history.ts";
import { CODEX_GATEWAY_HISTORY_LABEL, codexGatewayHistoryMount } from "./runtime/docker/codex-history-dir.ts";
import type { AppConfig } from "./config.ts";
import type { createDockerSessionCredentialOwner } from "./runtime/docker/credential-reservation.ts";
import { captureDockerCodexAccess } from "./runtime/docker/native-reply-auth.ts";
import { rootedDockerTurn } from "./runtime/docker/live-question-note.ts";
import { CopilotRouteUnavailableError, launchPreferenceFromTask, mergeProviderResolvedPayload, providerCommandConfig, providerConfigInput, providerLaunchForAgent, providerLaunchForResolved, providerRequestFromTask, providerResolvedFromTask, runnerCallbackBaseUrl, UnroutableCredentialError, withClaudeApiKeyGateway, withCodexOAuthGateway, type ProviderInjection, type ResolvedLaunchProvider } from "./provider-config.ts";
import type { SessionGitCredentialGrant } from "./git-credential-grant.ts";
import type { CredentialAttributionResolver, CredentialAttribution } from "./credential-attribution.ts";
import { dockerLiveTurnDigest } from "./review-question/public-task.ts";
import { credentialDeniedNote } from "./credential-attribution.ts";
import {
  axRolloutCredentialWarning,
  blockedOutcomeFrom,
  credentialAuditToStoreInput,
  credentialLookupErrorMessage,
  credentialLookupErrorNote,
  credentialScopeRetryCountOf,
  credentialUsedAuditRecord,
  type CredentialScopeGateOutcome,
  type CredentialScopeGateRunner,
} from "./credential-gate.ts";
import { assertInjectionUnderEnforce, MissingCredentialInjectionError, resolveCredentialInjection, type CredentialInjection } from "./credential-injection.ts";
import { credentialServerDir } from "./credential-dirs.ts";
import { deliveredMethodOf, type CredentialDelivery, type CredentialDeliveryRegistry } from "./credential-delivery.ts";
import type { IssuedProxyTaskToken } from "./proxy-task-token.ts";
import {
  PROXY_TOKEN_CONTAINER_PATH,
  PROXY_TOKEN_ENV_NAME_ENV,
  PROXY_TOKEN_FILE_ENV,
  RUNNER_PROXY_TOKEN_FILE_LABEL,
  type ProxyTokenDelivery,
} from "./proxy-token-file.ts";
import { credentialIdFromLabels } from "./retained-credential-label.ts";
import { CopilotAuthManager, CopilotUnreachableError, ProviderAuthError } from "./provider-auth.ts";
import {
  runnerEnvForMergeRequest,
  runnerEnvForSession,
  runnerExecutables,
  runnerImageForAgent,
  runnerVolumeMounts,
} from "./runner-options.ts";
import type { AuthenticatedGitLabUser } from "./http/gitlab-user-auth.ts";
import { actorIdentityFromOAuth, resolveTaskGitIdentity, type GitIdentity } from "./actor-identity.ts";
import { SessionActionError, assertAxBusinessTaskSessionAllowed, isSubstrateSessionSource, sameSessionOpening, type SessionOpening, type ExpiredSession, type ExpiringSessionTarget, type TaskStore } from "./store.ts";
import { CustomProviderError, loadCustomProvider } from "./custom-provider.ts";
import { parseEncryptionKey } from "./token-cipher.ts";
import { workspaceContainerPathForTask } from "./workspace-container-path.ts";
import { tryAcquireMergeRequestLease, tryAcquireWorkspaceLease, type MergeRequestLeaseRelease } from "./workspace-lease.ts";
import type { AxLiveQuestionScope, InteractiveSessionRuntime } from "./ports/interactive-session-runtime.ts";
import { assertLaunchWithholdsSecrets } from "./runtime/launch-secrets.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "./runner-route.ts";
import { SessionTerminalReplay } from "./session-terminal-replay.ts";

export type InteractiveSessionRunner = Pick<AgentRunner, "startInteractive"> &
  Partial<Pick<AgentRunner, "containerLaunch" | "imageId" | "imageLabels">>;

export type SessionTerminalProtocol = "ci-agent-terminal.v1" | "ci-agent-terminal.v2";

const NATIVE_TERMINAL_PING_MS = 30_000;

interface SessionExpiryLogger {
  warn(details: { taskId?: string; stage: string }, message: string): void;
}

export interface SessionWorkspaceProvider {
  configureLocalGitIdentity(workspacePath: string, identity?: GitIdentity): Promise<void>;
}

interface SocketLike {
  readonly readyState?: number;
  send(data: string): void;
  ping?(): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (message: { toString(): string }, isBinary?: boolean) => void): void;
  on(event: "close", listener: () => void): void;
}

type SessionAttachOptions = {
  terminalProtocol?: SessionTerminalProtocol;
  terminalResize?: boolean;
  allowFixedFallback?: boolean;
  advertiseDockerTurnConfirmation?: boolean;
};
type SessionAuthorizationValidator = (gitlabUserId: number, projectId: number) => Promise<boolean | string>;

export interface SessionOpenResult {
  token: string;
  webUrl: string;
  cliCommand: string;
  itermUrl: string;
  waitingForAttach?: true;
}

export interface SessionAttachDetails {
  webUrl: string;
  cliCommand: string;
  itermUrl?: string;
  expiresAt: string;
  waitingForAttach?: true;
}

/**
 * enforce 下凭证解析拒绝会话。`reason` 与 web / CLI 的判别码一致；`userMessage`
 * 是唯一允许出现在 task.errorMessage 与 GitLab 备注里的措辞（具体
 * CredentialDeniedReason 只进 addLog 与审计）。`comment` 是闸门给出的备注体，
 * 带补绑定入口链接——调用方发这一条，SessionManager 自己不发备注。
 */
export class SessionCredentialDeniedError extends Error {
  /** `credential_lookup_error`：闸门 / 注入查询抛错，不是缺凭证，用户稍后重开即可。 */
  readonly reason: "no_credential_bound" | "credential_lookup_error";
  readonly userMessage: string;
  readonly comment: string;

  constructor(
    userMessage: string,
    comment: string,
    reason: "no_credential_bound" | "credential_lookup_error" = "no_credential_bound",
  ) {
    super(userMessage);
    this.name = "SessionCredentialDeniedError";
    this.userMessage = userMessage;
    this.comment = comment;
    this.reason = reason;
  }
}

/**
 * 会话没有任务队列可重试：闸门 / 注入查询抛错直接拒绝本次 open，文案让用户稍后
 * 重新执行 /session open。错误原文只进 addLog。
 */
function sessionCredentialLookupError(agent: string): SessionCredentialDeniedError {
  return new SessionCredentialDeniedError(
    credentialLookupErrorMessage("请稍后重新执行 /session open；持续出现请联系 CI Agent 管理员"),
    credentialLookupErrorNote({ agent, retried: false }),
    "credential_lookup_error",
  );
}

type CodexSessionOAuthGateway = "codex-native-oauth";

function isOrdinaryCodexMrSession(task: Task): boolean {
  return task.agent === "codex" && Boolean(task.mergeRequest) &&
    (task.payload as { runnerControlledBackend?: unknown } | undefined)?.runnerControlledBackend === undefined;
}

/** 一次 open 只跑一次闸门，产出供「复用比对 / 凭证注入 / 归属盖印」三处共用。 */
interface SessionCredentialResolution {
  outcome: CredentialScopeGateOutcome;
  /**
   * 闸门是否真的跑过。跑过就不该再回落到独立的归属解析 seam：那会再跑一次
   * 完整分层解析，并可能与闸门的结论不一致。
   */
  gateRan: boolean;
  /** 闸门 allowed 且注入解析成功才有值。 */
  injection?: CredentialInjection;
  attribution?: CredentialAttribution;
  oauthGateway?: CodexSessionOAuthGateway;
  claudeApiKeyGateway?: boolean;
}

/** attach 的 retained 容器复用判定结果。 */
interface ReusableContainerDecision {
  containerName?: string;
  retainedCredentialContainerId?: string;
  nativeTerminal?: boolean;
}

/** The scoped token and its delivery method, when the session uses the proxy. */
interface SessionProxyToken {
  issued?: IssuedProxyTaskToken;
  delivery: ProxyTokenDelivery;
  /** 供 providerConfigInput 使用：已到手的令牌明文。 */
  token?: string;
  oauthGateway?: CodexSessionOAuthGateway;
}

const NO_SESSION_PROXY_TOKEN: SessionProxyToken = { delivery: "env" };

/** A route whose CLI presents this server's per-task token: Copilot, and a custom gateway since phase2 2.8 N7a. */
function routedThroughProxy(provider: ResolvedLaunchProvider["provider"]): boolean {
  return provider === "copilot" || provider === "custom";
}

class SessionProxyTokenIssueError extends SessionCredentialDeniedError {
  readonly closeReason: string;

  constructor(method: "copilot" | "custom") {
    const provider = method === "copilot" ? "Copilot " : "自定义网关的";
    const message = `${provider}代理令牌签发失败，本次会话未启动，请稍后重试`;
    super(message, message, "credential_lookup_error");
    this.closeReason = method === "copilot" ? "copilot_token_issue_failed" : "custom_gateway_token_issue_failed";
  }
}

export interface SubstrateSessionLaunchModel {
  credentialId: string;
  model: string;
  effort?: string;
}

export interface SubstrateInteractiveSessions {
  acceptsProject(projectId: number): boolean;
  start(task: Task, opening: SessionOpening, user: AuthenticatedGitLabUser, signal: AbortSignal,
    resolveModel: () => Promise<SubstrateSessionLaunchModel>,
    holdDetached?: (process: InteractiveProcessHandle) => ((retired: boolean) => void) | undefined): Promise<{
    process: InteractiveProcessHandle;
    redactor: SecretRedactor;
  }>;
  prepareClose?(taskId: string, opening: SessionOpening): Promise<void>;
  close(taskId: string, opening: SessionOpening): Promise<void>;
}

export class SessionManager {
  private catalogManager?: CopilotAuthManager;
  private readonly processes = new Map<string, InteractiveProcessHandle>();
  private readonly dockerQuestionGateway = new WeakMap<InteractiveProcessHandle, { token: string; model?: string }>();
  /** A lost AX transport cannot reuse an input queue or an expired observer claim. */
  private readonly unconfirmedAxProcesses = new WeakSet<InteractiveProcessHandle>();
  private readonly localSessionOpenings = new Map<string, SessionOpening>();
  private readonly processSessionOpenings = new WeakMap<InteractiveProcessHandle, SessionOpening>();
  private readonly terminalGeometryOwners = new WeakMap<InteractiveProcessHandle, SocketLike>();
  private readonly fixedTerminalSockets = new WeakMap<InteractiveProcessHandle, Set<SocketLike>>();
  private readonly attachDetails = new Map<string, SessionAttachDetails>();
  /**
   * Task ids whose attach details are PUBLISHABLE. Details are registered
   * before an open's final gate so the close path can clear them (a previous review
   * review), but until the gate passes they are provisional: publishing them
   * would hand a concurrent/redelivered webhook a terminal link that dies if
   * the original open then fails into cleanup (a previous review review).
   */
  private readonly readyAttachDetails = new Set<string>();
  /**
   * Task ids whose open() has created the session row but has NOT yet passed
   * its final gate. The task page shows such a session as open, so a user (or
   * a redelivered webhook) could attach over the WebSocket — starting the
   * interactive process — or mint a CLI token while the open is still in
   * flight. If the gate then fails, the undo path closes the row but the
   * runtime it never knew about would keep the container, workspace and MR
   * leases alive under a FAILED task (a previous review review). Attaches and CLI
   * tokens are refused while the id is in this set; it is cleared as soon as
   * open() settles, so it can never outlive a process restart and strand a
   * resumable session.
   */
  private readonly provisionalOpens = new Set<string>();
  private readonly scrollback = new Map<string, SessionTerminalReplay>();
  /** 本会话的脱敏器，按 taskId：stdout 三个出口（实时 socket / scrollback / 任务日志）共用同一实例。 */
  private readonly redactors = new Map<string, SecretRedactor>();
  private readonly pendingTasks = new Map<string, Task>();
  private readonly starts = new Map<string, {
    promise: Promise<InteractiveProcessHandle>;
    controller: AbortController;
    opening: SessionOpening;
  }>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly expiringDockerProcesses = new WeakSet<InteractiveProcessHandle>();
  private readonly quarantinedWorkspaces = new Set<string>();
  private readonly workspaceReleases = new Map<string, () => void>();
  private readonly closings = new Map<string, Promise<void>>();
  private readonly mergeRequestLeaseReleases = new Map<string, MergeRequestLeaseRelease>();
  /**
   * MR identity each tracked session belongs to, cached at open time so the
   * lifecycle-close sweep never depends on a task-row read (a previous review review):
   * a transient store failure must neither keep a doomed session alive nor
   * tear down sessions of OTHER merge requests.
   */
  private readonly sessionMergeRequests = new Map<string, {
    projectId: number | string;
    mergeRequestIid: number;
    generation?: number;
  }>();
  private readonly authorizations = new Map<string, {
    gitlabUserId: number;
    projectId: number;
    sockets: Set<SocketLike>;
  }>();
  private authorizationValidator?: SessionAuthorizationValidator;
  private readonly ownedSessionOAuthExpiries = new WeakMap<InteractiveProcessHandle, number>();
  private authorizationSweep?: Promise<void>;
  private expirySweep: ReturnType<typeof setInterval> | undefined;
  private axDraining = false;
  private axShutdown?: Promise<void>;
  private readonly axOperations = new Set<Promise<void>>();
  private readonly suspending = new WeakSet<InteractiveProcessHandle>();
  private readonly substrateHandles = new WeakSet<InteractiveProcessHandle>();
  private readonly axHandles = new Set<InteractiveProcessHandle>();
  private readonly axDetachers = new WeakMap<InteractiveProcessHandle, () => Promise<void>>();
  /**
   * 2.9 R5: Tasks whose Session this process has found to run on AX under the rollout (Docker main backend with the AX
   * Session adapter loaded); written only by {@link rememberAxSession}. Never cleared, on purpose: a Task's route never
   * changes, so an entry is never wrong, and dropping one at close would let an attach still in flight on the same Task
   * lose its AX checks (ensureOAuthProcess reads only the id). It grows by one id per Task given an AX Session since
   * the process started.
   */
  private readonly axSessionTaskIds = new Set<string>();

  localDockerLiveQuestionOpenings(): Array<SessionOpening & { taskId: string }> {
    const openings: Array<SessionOpening & { taskId: string }> = [];
    for (const [taskId, process] of this.processes) {
      const opening = this.processSessionOpenings.get(process);
      if (process.readOwnedDockerCodexTurn && opening) openings.push({ taskId, id: opening.id, createdAt: opening.createdAt });
    }
    return openings;
  }

  ownsDockerLiveQuestionOpening(taskId: string, opening: SessionOpening): boolean {
    const process = this.processes.get(taskId);
    return Boolean(process?.readOwnedDockerCodexTurn && sameSessionOpening(this.processSessionOpenings.get(process), opening));
  }

  async readDockerLiveQuestionTurn(source: import("./store.ts").OpenMergeRequestSession, approvalId: string, authorized: () => Promise<boolean>) {
    const approval = rootedDockerTurn(source, approvalId);
    const { task, session } = source;
    if (!approval || session.status !== "OPEN" || Date.parse(session.expiresAt) <= Date.now()) return { state: "invalid" } as const;
    const process = this.processes.get(task.id);
    if (!process) return { state: "elsewhere" } as const;
    const current = async () => {
      const saved = await this.store.getSession(task.id);
      return this.processes.get(task.id) === process && sameSessionOpening(this.processSessionOpenings.get(process), session) &&
        saved?.status === "OPEN" && sameSessionOpening(saved, session) && saved.gitlabUserId === approval.gitlabUserId &&
        Date.parse(saved.expiresAt) > Date.now();
    };
    if (!process.readOwnedDockerCodexTurn || !await current() || !await authorized()) return { state: "invalid" } as const;
    const turn = await process.readOwnedDockerCodexTurn(approval.turnId);
    const gateway = this.dockerQuestionGateway.get(process);
    if (!turn || (!turn.borrowOAuth && !gateway) || turn.binding.engineId !== approval.engineId || turn.binding.attemptId !== approval.attemptId ||
        turn.binding.imageId !== approval.imageId || turn.binding.containerId !== approval.containerId || !await current() || !turn.isCurrent()) {
      return { state: "invalid" } as const;
    }
    const redactor = this.redactors.get(task.id);
    const preview = { text: redactor?.redact(turn.preview.text) ?? turn.preview.text, answer: redactor?.redact(turn.preview.answer) ?? turn.preview.answer };
    if (dockerLiveTurnDigest(turn, preview) !== approval.digest) return { state: "invalid" } as const;
    return { state: "ready" as const, preview, binding: turn.binding,
      gateway,
      async isCurrent() { return await current() && turn.isCurrent(); },
      async borrowOAuth() { return await current() ? turn.borrowOAuth?.() : undefined; },
      onExit(stop: () => void) { process.once("close", stop); return () => process.off("close", stop); },
    };
  }

  async liveQuestionChannel(scope: AxLiveQuestionScope, signal?: AbortSignal) {
    if (!this.axDraining) return this.axOAuthSessions?.liveQuestionChannel?.(scope, signal);
  }

  constructor(
    private readonly store: TaskStore,
    private readonly config: AppConfig,
    private readonly runner: InteractiveSessionRunner,
    private readonly workspaceProvider?: SessionWorkspaceProvider,
    /** Absent (production, until stage 2) means sessions record no attribution. */
    private readonly resolveCredentialAttribution?: CredentialAttributionResolver,
    /**
     * Absent means the pre-P2-6 behaviour: no resolution, no label comparison,
     * no injection. Production injects one built by createCredentialScopeGateRunner.
     */
    private readonly credentialScopeGate?: CredentialScopeGateRunner,
    /**
     * Absent means "this deployment issues no per-session proxy tokens": the
     * session falls back to the deployment-wide static token, byte-identical
     * to the pre-P3-2 behaviour. Production wires the Copilot credential
     * delivery over the same token service the worker and the proxy use
     * (consolidation-plan-2026-11 1.6 C3).
     */
    private readonly credentialDelivery?: CredentialDelivery,
    private readonly axOAuthSessions?: InteractiveSessionRuntime,
    /**
     * phase2 2.8 N7a: which delivery issues a Session's token, by the credential's method (Copilot, custom gateway).
     * Absent means Copilot only, through `credentialDelivery` (the pre-N7a behaviour); revocation and file writes keep
     * going through `credentialDelivery` (every method shares its one token table).
     */
    private readonly credentialDeliveries?: CredentialDeliveryRegistry,
    private readonly codexGatewayHistory?: Pick<CodexGatewayHistory, "prepare"> & Partial<Pick<CodexGatewayHistory, "homeForTask">>,
    private readonly ownDockerSessionCredential?: ReturnType<typeof createDockerSessionCredentialOwner>,
    private substrateSessions?: SubstrateInteractiveSessions,
  ) {}

  /**
   * 2.9 R5, process-wide: AX Sessions can exist in this process — the main backend is AX, or the AX Session adapter
   * was handed over (the rollout). Drain admission, shutdown detach and the durable sweeps read this.
   */
  private get axLoaded(): boolean {
    return this.config.runnerBackend === "ax" || this.axOAuthSessions !== undefined;
  }

  /** Console Sessions (http/task-session.ts) are available: the same process-wide condition. */
  installSubstrateSessions(runtime: SubstrateInteractiveSessions): void {
    if (this.substrateSessions) throw new Error("Substrate Session runtime already configured");
    this.substrateSessions = runtime;
  }

  substrateSessionsAvailable(projectId: number): boolean {
    return this.substrateSessions?.acceptsProject(projectId) === true;
  }

  acceptsSubstrateSession(task: Task | undefined): boolean {
    return isSubstrateSessionSource(task) && this.substrateSessionsAvailable(task.project.id);
  }

  axSessionsAvailable(): boolean {
    return this.axLoaded;
  }

  /**
   * 2.9 R5, per Session: this Task's Session runs on AX. Every Session does on an AX main backend; under the rollout,
   * the Session of a Task routed to AX (runner-route.ts savedRunnerRoute) does. Without the adapter, none does (a Docker
   * deployment, unchanged). Records the answer for {@link axSessionTask}: every path that starts from a Task id alone
   * reads the Task and calls this first — open (openForOAuth), attach (performAttach, then ensureOAuthProcess /
   * startOAuthProcess / registerProcess), close (performClose, performCloseForUser) — so a process that has seen nothing
   * yet (a restart, another replica) still classifies the Session before any id-only check.
   */
  private rememberAxSession(task: Task | undefined): boolean {
    const ax = this.usesAxSession(task);
    if (ax && task && this.config.runnerBackend !== "ax") this.axSessionTaskIds.add(task.id);
    return ax;
  }

  private usesAxSession(task: Task | undefined): boolean {
    return this.config.runnerBackend === "ax" || Boolean(this.axOAuthSessions && task && savedRunnerRoute(task) === "ax");
  }

  /** Use the durable geometry of this user's AX Session without resizing it or taking ownership from an existing client. */
  async webTerminalGeometry(task: Task, gitlabUserId: number | undefined): Promise<{ cols: number; rows: number } | undefined> {
    if (!this.usesAxSession(task) || gitlabUserId === undefined) return undefined;
    return this.axOAuthSessions?.readTerminalSize?.(task.id, gitlabUserId);
  }

  /** A hint for the same OPEN Session with confirmed geometry. Attach still checks the live process. */
  async hasConfirmedTerminalResize(task: Task, sessionId: string, gitlabUserId: number): Promise<boolean> {
    return this.usesAxSession(task) && Boolean(await this.axOAuthSessions?.readTerminalSize?.(task.id, gitlabUserId, sessionId));
  }

  /** {@link rememberAxSession}'s answer for paths with only a Task id: what open, attach or close established for it. */
  private axSessionTask(taskId: string): boolean {
    return this.config.runnerBackend === "ax" || this.axSessionTaskIds.has(taskId);
  }

  /** Register before calling an operation, including its first store await. */
  private trackAxOperation<T>(operation: () => Promise<T>, admitted = false): Promise<T> {
    if (!this.axLoaded) return operation();
    if (this.axDraining && !admitted) return Promise.reject(new SessionActionError("server_draining", 503, "Server is restarting; reconnect"));
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    this.axOperations.add(gate);
    const done = () => { this.axOperations.delete(gate); finish(); };
    try { return operation().finally(done); }
    catch (error) { done(); return Promise.reject(error); }
  }

  private async drainAxOperations(): Promise<void> {
    while (this.axOperations.size) await Promise.all([...this.axOperations]);
  }

  /** AX-only shutdown: detach this server, retaining native state and reservations. */
  shutdownAxSessions(): Promise<void> {
    if (!this.axLoaded) return Promise.resolve();
    if (this.axShutdown) return this.axShutdown;
    this.axDraining = true;
    const sweep = this.stopExpirySweep();
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
    for (const taskId of this.authorizations.keys()) this.closeTrackedSockets(taskId, 1012, "Server is restarting; reconnect");
    return this.axShutdown = (async () => {
      await sweep;
      await this.drainAxOperations();
      // Never abort a start: its existing final gate may otherwise stop a live process.
      await Promise.allSettled([...this.starts.values()].map(start => start.promise));
      await Promise.allSettled([...this.closings.values()]);
      // An unconfirmed handle can have been replaced in processes while its
      // old input/Follow reply is still pending. Drain every registered handle.
      const detachers = [...this.axHandles].map(process => {
        const detach = this.axDetachers.get(process);
        if (!detach) throw new Error("AX Session handle cannot safely detach; refusing termination fallback");
        return detach;
      });
      await Promise.all(detachers.map(detach => detach()));
      // A confirmed natural exit already being handled may have queued bookkeeping.
      await this.drainAxOperations();
    })();
  }

  /** 每会话令牌的文件交付句柄，close 时删目录。 */
  private readonly proxyTokenCleanups = new Map<string, () => Promise<void>>();
  /** 镜像能力探测结果，键是 imageId（与 worker 同口径）。 */
  private readonly runnerImageLabels = new Map<string, Record<string, string>>();

  /**
   * Runs the credential gate once per open.
   *
   * `blocked` (and `retry`, which a session has no queue to honour and so is
   * degraded to `blocked`) rejects the session. Anything else lets it launch;
   * only `allowed` produces an injection.
   *
   * A FAILED LOOKUP (the gate or `resolveCredentialInjection` throwing, e.g. a
   * DB hiccup) is not "no credential" either, but it no longer launches on the
   * global credentials: the open is rejected as a credential gate / injection
   * lookup error and the user simply reopens the session. Sessions have no
   * queue, so there is no automatic retry here (the worker retries instead).
   */
  private async resolveSessionCredential(task: Task, signedIn = false): Promise<SessionCredentialResolution> {
    if (!this.credentialScopeGate) return { outcome: { kind: "skipped", halt: false }, gateRan: false };
    let outcome: CredentialScopeGateOutcome;
    // The try ends the moment an outcome exists, never around the branches
    // below: a `blocked` outcome must be able to throw its denial without this
    // catch swallowing it back into a launch.
    try {
      const gated = await this.credentialScopeGate({
        task,
        retryCount: credentialScopeRetryCountOf(task),
      });
      // Sessions are a one-shot path with no queue: a retry the caller cannot
      // honour must become a hard denial rather than silently continue.
      outcome = gated.kind === "retry"
        ? blockedOutcomeFrom(gated, { task, publicBaseUrl: this.config.publicBaseUrl })
        : gated;
    } catch (error) {
      // A gate that cannot run is not a denial, but it is no permission to
      // launch on the global credentials either.
      await this.store.addLog(
        task.id,
        "system",
        `凭证门禁异常，拒绝开启会话：${error instanceof Error ? error.message : String(error)}`,
      ).catch(() => undefined);
      throw sessionCredentialLookupError(task.agent);
    }
    if (outcome.kind === "blocked") {
      await this.store.addLog(task.id, "system", outcome.logLine).catch(() => undefined);
      await this.store.createAuditEvent(credentialAuditToStoreInput(outcome.audit)).catch(() => undefined);
      throw new SessionCredentialDeniedError(outcome.errorMessage, outcome.comment);
    }
    if (outcome.kind !== "allowed") return { outcome, gateRan: true };
    const method = outcome.resolution.method;
    const oauthGateway = method === "oauth" && signedIn && isOrdinaryCodexMrSession(task) && this.credentialDeliveries?.forMethod("codex-native-oauth")
        ? "codex-native-oauth" : undefined;
    const claudeApiKeyGateway = signedIn && task.agent === "claude" && method === "apikey";
    let injection: CredentialInjection | undefined;
    try {
      injection = await resolveCredentialInjection({
        config: this.config,
        agent: task.agent,
        credentialId: outcome.resolution.credentialId,
        codexNativeOAuthGateway: oauthGateway === "codex-native-oauth",
        claudeApiKeyGateway,
        getCredential: (id) => this.store.getCredential(id),
      });
    } catch (error) {
      await this.store.addLog(
        task.id,
        "system",
        `凭证注入查询异常，拒绝开启会话：${error instanceof Error ? error.message : String(error)}`,
      ).catch(() => undefined);
      throw sessionCredentialLookupError(task.agent);
    }
    if (!injection) {
      // A definite "the credential row is gone": fail closed as "no credential",
      // unlike the throw branch above (a lookup error, not an absence).
      const denied = new SessionCredentialDeniedError(
        `未找到可用凭证：请项目 Maintainer 绑定 ${task.agent} 凭证后重新触发`,
        credentialDeniedNote({
          agent: task.agent,
          consoleUrl: `${this.config.publicBaseUrl.replace(/\/$/, "")}/settings`,
        }),
      );
      await this.store.addLog(
        task.id,
        "system",
        `凭证注入失败：解析命中的凭证行已不存在 credentialId=${outcome.resolution.credentialId}`,
      ).catch(() => undefined);
      throw denied;
    }
    return { outcome, gateRan: true, injection, attribution: outcome.attribution, oauthGateway, claudeApiKeyGateway };
  }

  /**
   * enforce 下起容器前的第二道防线，与 worker 主路径同一函数、同一二分口径：
   * 成因（可能带部署配置细节）只进 addLog，userMessage 才允许外泄给 MR。
   *
   * 只在解析确实产出了 injection 时调用：injection 缺失只剩「无闸门」的未接线
   * 调用点（闸门/注入查询抛错已在 resolveSessionCredential 拒绝）。
   */
  private async assertInjectionBeforeLaunch(
    task: Task,
    injection: CredentialInjection | undefined,
    actualProvider: string | undefined,
  ): Promise<void> {
    try {
      assertInjectionUnderEnforce(injection, actualProvider);
    } catch (error) {
      if (error instanceof MissingCredentialInjectionError) {
        await this.store.addLog(task.id, "system", error.message).catch(() => undefined);
        throw new SessionCredentialDeniedError(
          error.userMessage,
          credentialDeniedNote({
            agent: task.agent,
            consoleUrl: `${this.config.publicBaseUrl.replace(/\/$/, "")}/settings`,
          }),
        );
      }
      throw error;
    }
  }

  /** Records `credential_used` once the process is actually up (never before). */
  private async recordCredentialUsed(task: Task, credential: CredentialAttribution): Promise<void> {
    await this.store.createAuditEvent(credentialAuditToStoreInput(credentialUsedAuditRecord({
      task,
      agent: task.agent,
      credential,
    }))).catch(() => undefined);
  }

  /**
   * Records which credential a session launch used, best-effort.
   *
   * Called only after the interactive process is up, so the record means "this
   * credential was actually used", not "we were about to use it" — a launch
   * that throws leaves a FAILED task with no attribution.
   *
   * Nothing at all happens without an attribution — not even a read. The payload
   * is re-read first because several awaits separate `open()`'s input task
   * from here, and the status CAS alone would not catch a payload written in
   * between.
   *
   * `resolved` from this open's gate wins over the standalone resolver seam:
   * re-resolving would cost a second layered lookup and could disagree with
   * the credential the container was actually compared against. Once the gate
   * HAS run, an absent attribution is itself the answer; re-resolving would
   * stamp a credential this run never used. The seam is only for call sites with no gate at all.
   */
  private async stampCredentialAttribution(
    task: Task,
    resolved: ResolvedLaunchProvider,
    gated: { attribution?: CredentialAttribution; gateRan: boolean },
  ): Promise<void> {
    const credential = gated.attribution ?? (gated.gateRan
      ? undefined
      : await Promise.resolve()
        .then(() => this.resolveCredentialAttribution?.(task))
        .catch(() => undefined));
    if (!credential) return;
    try {
      const latest = await this.store.getTask(task.id);
      if (!latest) return;
      await this.store.updateTaskIfStatus(task.id, "PENDING", {
        payload: mergeProviderResolvedPayload(latest.payload, resolved, { credential }),
      });
    } catch (error) {
      // Losing the attribution silently would be indistinguishable from having
      // none; leave a searchable trace without failing the session.
      this.recordLog(task.id, "system", `凭证归属记录失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The retained MR container to `docker exec` into, or undefined to launch an
   * ephemeral one. `docker exec` inherits the container as created: neither the
   * image we compute nor `CI_AGENT_RUNNER_AGENT` (which drives the entrypoint's
   * RTK/CodeGraph setup) is re-applied. So `/session open --agent claude` on a
   * Codex MR must not exec into the Codex container — even on the shared image,
   * it was initialised for the wrong agent. Fall back to a fresh container; the
   * worker recreates the retained one on its next task (same rule as
   * planPersistentContainerReuse's env check).
   */
  private async reusableContainerFor(
    task: Task,
    runnerImage: string,
    injection: CredentialInjection | undefined,
    needsCodexNativeKey = false,
    needsCredentialOwner = false,
  ): Promise<ReusableContainerDecision> {
    if (!task.containerId) return {};
    const expectedCredentialId = injection?.credentialId;
    if (needsCodexNativeKey && providerResolvedFromTask(task)?.gateway === "codex-apikey") {
      return {};
    }
    const inspect = this.runner.containerLaunch;
    if (typeof inspect !== "function") {
      if (expectedCredentialId !== undefined || needsCredentialOwner) return {};
      return { containerName: task.containerId };
    }
    const actual = await inspect.call(this.runner, task.containerId);
    // A mutable tag may have moved since the container was created; compare
    // the immutable IDs when the runner can resolve the tag locally.
    const currentImageId = actual?.imageId && typeof this.runner.imageId === "function"
      ? await this.runner.imageId(runnerImage)
      : undefined;
    const actualCredentialId = credentialIdFromLabels(actual?.labels);
    const owned = actual?.labels?.[RETAINED_CREDENTIAL_OWNER_LABEL] === "true";
    const retainedCredentialContainerId = owned && needsCredentialOwner && actualCredentialId === expectedCredentialId
      ? actual?.containerId : undefined;
    if ((owned || needsCredentialOwner) && !retainedCredentialContainerId) {
      return {};
    }
    // An old container without this label may still carry deployment-wide
    // mounts. Open a fresh container on the same workspace for a scoped session.
    const credentialMismatch = expectedCredentialId !== undefined && actualCredentialId !== expectedCredentialId;
    const credentialMountMissing = injection?.hostDir && actual?.mountSources &&
      !actual.mountSources.includes(injection.hostDir);
    // A recorded container the daemon no longer knows about (pruned, host
    // reset) cannot be exec'd into; the ephemeral fallback is the recovery.
    if (needsCodexNativeKey && actual?.labels?.[CODEX_GATEWAY_HISTORY_LABEL] === "true") {
      return {};
    }
    const reason = !actual
      ? "no longer exists"
      : !actual.running && !retainedCredentialContainerId
        ? "is not running"
        : actual.image !== runnerImage
          ? `runs ${actual.image}; ${task.agent} needs ${runnerImage}`
          : currentImageId && actual.imageId && currentImageId !== actual.imageId
            ? `runs a stale build of ${runnerImage}`
            : actual.agent && actual.agent !== task.agent
              ? `was initialised for ${actual.agent}; this session is ${task.agent}`
              : credentialMismatch
                // No credential id / label / owner in this line: it is visible to
                // project REPORTER+, and the same open's attribution log already
                // carries the credential identity for anyone allowed to see it.
                ? (actualCredentialId ? "was initialised with a different credential; this session resolved another one" : "has no credential label")
                : credentialMountMissing ? "is missing the credential mount selected for this session" : undefined;
    if (reason) {
      await this.store.addLog(
        task.id,
        "system",
        `Retained container ${task.containerId} ${reason}. Starting an ephemeral session container instead.`,
      );
      return {};
    }
    return {
      containerName: task.containerId,
      retainedCredentialContainerId,
      nativeTerminal: actual?.labels?.[DOCKER_NATIVE_TERMINAL_IMAGE_LABEL] === "1",
    };
  }

  setAuthorizationValidator(validator: SessionAuthorizationValidator): void {
    this.authorizationValidator = validator;
  }

  recordAxGitCredentialRedemption(grant: SessionGitCredentialGrant, token: string): Promise<boolean> {
    return this.axOAuthSessions?.recordGitCredentialRedemption?.(grant, token) ?? Promise.resolve(false);
  }

  isAxGitCredentialGrantLive(grant: SessionGitCredentialGrant): Promise<boolean> {
    return this.axOAuthSessions?.isGitCredentialGrantLive?.(grant) ?? Promise.resolve(false);
  }

  /**
   * Same launch-time provider input the worker uses, INCLUDING the bearer
   * usability check (a previous review review): a session start must degrade to native
   * credentials when the on-disk GitHub token is revoked, not inject a
   * Copilot route whose every call will 503. Constructed per call so a
   * disconnect done by the API process against the shared dir is observed.
   */
  private providerInput(task: Task, proxyToken?: SessionProxyToken, credentialId?: string) {
    return {
      ...providerConfigInput(
        this.config,
        async () => {
          try {
            await new CopilotAuthManager({ dir: this.config.providerAuthDir }).getBearer();
            return "ok" as const;
          } catch (error) {
            return error instanceof CopilotUnreachableError ? ("unreachable" as const) : ("invalid" as const);
          }
        },
        () => this.copilotCatalog(credentialId),
        { store: this.store },
      ),
      ...(proxyToken?.token ? { taskProxyToken: proxyToken.token } : {}),
      ...(proxyToken?.oauthGateway ? { taskProxyTokenExpected: true } : {}),
      ...(proxyToken ? { proxyTokenDeliveryCapability: proxyToken.delivery } : {}),
      loadCustomProvider: (credentialId: string) =>
        loadCustomProvider(this.store, credentialId, parseEncryptionKey(this.config.gitlabUserTokenEncryptionKey)),
      // 2.9 R5: the Session's sandbox calls back where its Task's runs did (a rollout AX Task: PUBLIC_BASE_URL), as the worker.
      proxyBaseUrl: proxyToken?.oauthGateway && this.axSessionTask(task.id)
        ? this.config.publicBaseUrl : runnerCallbackBaseUrl(this.config, task),
    };
  }

  private async copilotCatalog(credentialId?: string) {
    this.catalogManager ??= new CopilotAuthManager({
      dir: this.config.providerAuthDir,
      store: this.store,
      encryptionKey: parseEncryptionKey(this.config.gitlabUserTokenEncryptionKey),
    });
    return this.catalogManager.catalogForLaunch(credentialId);
  }

  /** Issue a token for the bound proxy credential before constructing the launch. */
  private async issueSessionProxyToken(
    task: Task,
    credential: SessionCredentialResolution,
    options: { retained: boolean; session?: { id: string; gitlabUserId: number; accessTokenExpiresAt: string; renewableOAuth?: true } },
  ): Promise<SessionProxyToken> {
    const outcome = credential.outcome;
    if (outcome.kind !== "allowed") return NO_SESSION_PROXY_TOKEN;

    const { oauthGateway, claudeApiKeyGateway } = credential;
    if (oauthGateway && !isOrdinaryCodexMrSession(task)) throw new SessionProxyTokenIssueError("custom");
    if (oauthGateway || claudeApiKeyGateway) {
      if (!options.session) throw new SessionProxyTokenIssueError("custom");
      const row = await this.store.getCredential(outcome.resolution.credentialId);
      if (row?.method !== outcome.resolution.method || row.agent !== task.agent || row.disabledReason !== undefined) {
        throw new SessionProxyTokenIssueError("custom");
      }
    }
    const method = claudeApiKeyGateway ? "custom" : oauthGateway ?? deliveredMethodOf(outcome.resolution.method);
    if (method !== "copilot" && method !== "custom" && method !== "codex-native-oauth") return NO_SESSION_PROXY_TOKEN;

    const delivery = this.credentialDeliveries ? this.credentialDeliveries.forMethod(method)
      : method === "copilot" ? this.credentialDelivery : undefined;
    if (!delivery) {
      if (method === "copilot") {
        await this.store.addLog(task.id, "system", "会话的 Copilot 代理令牌签发服务未配置").catch(() => undefined);
        throw new SessionProxyTokenIssueError(method);
      }
      if (oauthGateway || claudeApiKeyGateway) throw new SessionProxyTokenIssueError("custom");
      return NO_SESSION_PROXY_TOKEN;
    }
    let issued: IssuedProxyTaskToken;
    try {
      issued = await delivery.issue({
        taskId: task.id,
        credentialId: outcome.resolution.credentialId,
        // AX Session startups may race across replicas before the runtime claim;
        // keep the scope's other tokens and revoke exact hashes instead.
        ...(options.session ? { session: options.session, rotate: false } : {}),
        ...(options.retained && task.containerId ? { containerId: task.containerId } : {}),
      });
    } catch (error) {
      const provider = method === "copilot" ? " Copilot " : "自定义网关";
      await this.store.addLog(task.id, "system",
        `会话的每任务${provider}代理令牌签发失败，本次会话不启动：${error instanceof Error ? error.message : String(error)}`).catch(() => undefined);
      throw new SessionProxyTokenIssueError(method === "copilot" ? method : "custom");
    }
    const hostRootConfigured = Boolean(this.config.credentialsRootHost);
    const capability = delivery.capability({
      retained: options.retained,
      hostRootConfigured,
      // AX Sessions launch through Guest and do not run the Docker mount or entrypoint.
      imageSupportsTokenFile: hostRootConfigured && !options.session && !options.retained && method === "copilot"
        ? await this.runnerImageSupportsTokenFile(task)
        : false,
    });
    return {
      issued,
      token: issued.token,
      delivery: delivery.deliveryFor({ capability, tokenAvailable: true }),
      oauthGateway,
    };
  }

  private async runnerImageSupportsTokenFile(task: Task): Promise<boolean> {
    const image = await this.inspectRunnerImage(runnerImageForAgent(this.config, task.agent));
    return image?.labels[RUNNER_PROXY_TOKEN_FILE_LABEL] === "1";
  }

  private async inspectRunnerImage(reference: string): Promise<{ imageId: string; labels: Record<string, string> } | undefined> {
    if (!this.runner.imageId || !this.runner.imageLabels) return undefined;
    try {
      const imageId = await this.runner.imageId(reference);
      if (!imageId) return undefined;
      const labels = this.runnerImageLabels.get(imageId) ?? await this.runner.imageLabels(imageId);
      if (!labels) return undefined;
      this.runnerImageLabels.set(imageId, labels);
      return { imageId, labels };
    } catch {
      return undefined;
    }
  }

  /**
   * 令牌交付收口：provider-config 在签发之后拿到明文，已经把正确的键写进
   * injection.env；这里只处理「选中文件交付但写文件失败」的回退，以及本次路由最终
   * 不是 copilot（预检降级 native）时把令牌作废。
   *
   * 返回的 env 直接覆盖到 startInteractive 的 env 上；mount 追加到 volumeMounts。
   */
  private async deliverSessionProxyToken(
    task: Task,
    proxyToken: SessionProxyToken,
    launch: { provider: ResolvedLaunchProvider["provider"]; proxyTokenEnvKey?: string },
  ): Promise<{ env: Record<string, string>; dropEnvKeys: string[]; volumeMounts: RunnerVolumeMount[] }> {
    // A token was only issued through the credential delivery, so an issued token implies one.
    const delivery = this.credentialDelivery;
    if (!proxyToken.issued || !delivery) return { env: {}, dropEnvKeys: [], volumeMounts: [] };
    if (!routedThroughProxy(launch.provider)) {
      // 预检把路由降级成 native：令牌永远不会被用到，留着只会延长有效窗口。
      await delivery.revoke({ taskId: task.id }).catch(() => undefined);
      return { env: {}, dropEnvKeys: [], volumeMounts: [] };
    }
    if (proxyToken.delivery !== "file") return { env: {}, dropEnvKeys: [], volumeMounts: [] };
    try {
      const handle = await delivery.writeTokenFile(task.id, proxyToken.issued.token);
      this.proxyTokenCleanups.set(task.id, handle.cleanup);
      return {
        env: {},
        dropEnvKeys: [],
        volumeMounts: [{ source: handle.hostPath, destination: PROXY_TOKEN_CONTAINER_PATH, readOnly: true }],
      };
    } catch (error) {
      await this.store.addLog(
        task.id,
        "system",
        `代理令牌文件写入失败，回退 env 注入：${error instanceof Error ? error.message : String(error)}`,
      ).catch(() => undefined);
      // 留着两个路径 env 会让容器看到「指向不存在文件的路径」，违反 entrypoint
      // 契约「路径 env 存在 ⟺ 文件已落盘」。
      return {
        env: launch.proxyTokenEnvKey ? { [launch.proxyTokenEnvKey]: proxyToken.issued.token } : {},
        dropEnvKeys: [PROXY_TOKEN_FILE_ENV, PROXY_TOKEN_ENV_NAME_ENV],
        volumeMounts: [],
      };
    }
  }

  /** 启动时注入的明文进本会话 redactor，stdout 与系统日志两条路径同时覆盖。 */
  private sessionRedactor(
    proxyToken: SessionProxyToken,
    providerSecrets: readonly string[] = [],
  ): SecretRedactor | undefined {
    const secrets = [...(proxyToken.issued ? [proxyToken.issued.token] : []), ...providerSecrets];
    return secrets.length > 0 ? createSecretRedactor(secrets) : undefined;
  }

  /**
   * 作废本会话的每任务令牌并删掉宿主机令牌文件。幂等（`revoke` 是按 taskId 的
   * UPDATE，重复调用只是匹配零行）。
   */
  private async releaseSessionProxyToken(taskId: string, expectedSessionId?: string): Promise<void> {
    const cleanup = this.proxyTokenCleanups.get(taskId);
    this.proxyTokenCleanups.delete(taskId);
    await cleanup?.().catch(() => undefined);
    const ax = this.axSessionTask(taskId);
    const sessionId = expectedSessionId ?? (ax ? (await this.store.getSession(taskId).catch(() => undefined))?.id : undefined);
    if (sessionId) await this.credentialDelivery?.revoke({ taskId, sessionId }).catch(() => undefined);
    // Legacy Docker sessions issue a task-scoped token. AX shares its Task id
    // with the original Worker, so its cleanup must only revoke Session tokens.
    if (!ax) await this.credentialDelivery?.revoke({ taskId }).catch(() => undefined);
  }

  /**
   * 会话的 provider 路由。闸门 allowed 时按凭证 method 路由；其余分支
   * （仅剩无闸门的 skipped——闸门抛错已拒绝开启）没有可信的 method，
   * 回落今天的 providers.json 口径——与 worker 「credential 缺失即回落」同一取舍：
   * 拒绝点晚一步，但 assertInjectionBeforeLaunch 与 attach 的容器标签比对仍兜底。
   */
  private providerLaunchFor(task: Task, credential: SessionCredentialResolution, proxyToken?: SessionProxyToken) {
    const outcome = credential.outcome;
    const input = this.providerInput(task, proxyToken, outcome.kind === "allowed" ? outcome.resolution.credentialId : undefined);
    const launch = outcome.kind === "allowed"
      ? providerLaunchForResolved(
        input,
        {
          credentialId: outcome.resolution.credentialId,
          method: outcome.resolution.method,
          agent: task.agent,
          ...(outcome.resolution.modelMapping ? { modelMapping: outcome.resolution.modelMapping } : {}),
        },
        launchPreferenceFromTask(this.store, task),
      )
      : providerLaunchForAgent(
        input,
        task.agent,
        providerRequestFromTask(task),
        launchPreferenceFromTask(this.store, task),
      );
    // 与 assertInjectionBeforeLaunch 同口径：成因（凭证 id、部署配置项名）只进
    // addLog，对外只给 userMessage。
    return launch.then(result => {
      if (outcome.kind !== "allowed") return result;
      if (credential.claudeApiKeyGateway) {
        if (!proxyToken?.issued) throw new SessionProxyTokenIssueError("custom");
        const baseUrl = this.axSessionTask(task.id) ? this.config.publicBaseUrl : input.proxyBaseUrl;
        return withClaudeApiKeyGateway(result, baseUrl, outcome.resolution.credentialId, proxyToken.issued.token);
      }
      if (credential.oauthGateway !== "codex-native-oauth") return result;
      return withCodexOAuthGateway(result, input.proxyBaseUrl, outcome.resolution.credentialId,
        credential.oauthGateway, proxyToken?.token);
    }).catch(async (error: unknown) => {
      if (error instanceof UnroutableCredentialError
        || error instanceof CopilotRouteUnavailableError
        || error instanceof ProviderAuthError
        || error instanceof CustomProviderError) {
        await this.store.addLog(task.id, "system", error.message).catch(() => undefined);
        throw new SessionCredentialDeniedError(
          error instanceof ProviderAuthError || error instanceof CustomProviderError ? error.message : error.userMessage,
          credentialDeniedNote({
            agent: task.agent,
            consoleUrl: `${this.config.publicBaseUrl.replace(/\/$/, "")}/settings`,
          }),
        );
      }
      throw error;
    });
  }

  closeUserSessions(gitlabUserId: number): Promise<void> {
    return this.trackAxOperation(() => this.performCloseUserSessions(gitlabUserId));
  }

  private async performCloseUserSessions(gitlabUserId: number): Promise<void> {
    await Promise.all(
      [...this.authorizations.entries()]
        .filter(([, authorization]) => authorization.gitlabUserId === gitlabUserId)
        .map(([taskId]) => this.close(taskId)),
    );
  }

  /**
   * Close every pending or active session belonging to one merge request
   * GENERATION. Called from the lifecycle-close and /cancel paths (a previous review
   * review): an OAuth session survives cancelActiveMergeRequestTasks (its
   * interactive container is separate from the persistent MR container) and
   * would keep holding the generation-less MR lease into the reopened
   * lifecycle, deferring every new-generation task until the session or
   * token expired — while still being able to mutate the closed lifecycle's
   * workspace.
   *
   * `generation` scopes the sweep exactly like cancelActiveMergeRequestTasks:
   * a close request for generation 1 that is still running after the MR was
   * reopened as generation 2 must not tear down the brand-new generation-2
   * session (a previous review review). Tasks without a recorded generation are treated
   * as belonging to the closing generation.
   *
   * Failures are NOT swallowed silently: an unreachable store while closing
   * a candidate leaves a live container holding leases, so each failure is
   * logged against the task and the sweep still attempts every candidate.
   */
  closeMergeRequestSessions(projectId: number | string, mergeRequestIid: number, generation?: number): Promise<void> {
    return this.trackAxOperation(() => this.performCloseMergeRequestSessions(projectId, mergeRequestIid, generation));
  }

  private async performCloseMergeRequestSessions(
    projectId: number | string,
    mergeRequestIid: number,
    generation?: number,
  ): Promise<void> {
    const candidateTaskIds = new Set<string>([
      ...this.processes.keys(),
      ...this.pendingTasks.keys(),
      ...this.starts.keys(),
      ...this.attachDetails.keys(),
      // Token sessions register their MR identity BEFORE the awaits in
      // open() (git identity, createSession, audit); until the process is
      // registered they exist in no other map, and the sweep must still
      // reach them (a previous review review).
      ...this.sessionMergeRequests.keys(),
    ]);
    await Promise.all([...candidateTaskIds].map(async (taskId) => {
      // MR identity comes from the runtime registry cached at open time —
      // never from a task-row read (a previous review review): a transient store failure
      // must neither keep a doomed session alive nor tear down sessions of
      // OTHER merge requests. A tracked session without a registry entry is
      // not an MR session (or predates MR tracking) and is left alone.
      const identity = this.sessionMergeRequests.get(taskId) ?? mergeRequestIdentityOf(this.pendingTasks.get(taskId));
      if (
        identity &&
        String(identity.projectId) === String(projectId) &&
        identity.mergeRequestIid === mergeRequestIid &&
        (generation === undefined || identity.generation === undefined || identity.generation === generation)
      ) {
        await this.close(taskId).catch((error) => {
          this.recordLog(taskId, "system", `Session close failed during lifecycle close: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }));
    if (!this.axLoaded) return;
    // AX Sessions are durable and multi-replica: after a restart, or when
    // another replica owns the runtime, the local maps above miss them. Close
    // the durable row by its exact id; the owner's heartbeat (or reconcile
    // after a restart) observes CLOSED and tears the runtime down.
    const durable = await this.store.listOpenMergeRequestSessions(Number(projectId), mergeRequestIid).catch(() => []);
    await Promise.all(durable.map(async ({ task, session }) => {
      if (generation !== undefined && task.generation !== undefined && task.generation !== generation) return;
      await this.close(task.id, session).catch((error) => {
        this.recordLog(task.id, "system", `Session close failed during lifecycle close: ${error instanceof Error ? error.message : String(error)}`);
      });
    }));
  }

  revalidateAuthorizations(): Promise<void> {
    return this.trackAxOperation(() => this.performRevalidateAuthorizations());
  }

  private async performRevalidateAuthorizations(): Promise<void> {
    if (!this.authorizationValidator) return;
    await Promise.all([...this.authorizations.entries()].map(async ([taskId, authorization]) => {
      const process = this.processes.get(taskId);
      const durable = this.axSessionTask(taskId) || (process && this.substrateHandles.has(process));
      const opening = durable ? this.localSessionOpenings.get(taskId) : undefined;
      let allowed = false;
      try {
        allowed = Boolean(await this.authorizationValidator!(
          authorization.gitlabUserId,
          authorization.projectId,
        ));
      } catch {
        // Permission checks fail closed; credentials are managed by GitLabUserAuth.
      }
      // This permission check was admitted before drain. Finish its existing
      // fail-closed teardown instead of treating it as a new public close.
      if (!allowed && this.authorizations.get(taskId) === authorization) await this.performClose(taskId, opening);
    }));
  }

  open(task: Task, user?: AuthenticatedGitLabUser, source?: "gitlab"): Promise<SessionOpenResult> {
    return this.trackAxOperation(() => this.performOpen(task, user, source));
  }

  private async performOpen(task: Task, user?: AuthenticatedGitLabUser, source?: "gitlab"): Promise<SessionOpenResult> {
    if (isPinnedSubstrateReview(task)) {
      if (!user || !this.oauthEnabled() || !this.acceptsSubstrateSession(task)) {
        throw new SessionActionError("session_unavailable", 503, "Substrate Session runtime is unavailable");
      }
      if (this.closings.has(task.id) || this.provisionalOpens.has(task.id)) {
        throw new SessionActionError("session_busy", 409, "Session startup or cleanup is in progress");
      }
      this.provisionalOpens.add(task.id);
      try { return await this.performOpenForOAuth(task, new Date(Date.now() + 2 * 60 * 60_000).toISOString(), user, source); }
      finally { this.provisionalOpens.delete(task.id); }
    }
    if (user && (!this.oauthEnabled() || !this.axLoaded)) throw new SessionActionError("oauth_ax_required", 503, "AX OAuth Sessions are required");
    if (user) assertAxBusinessTaskSessionAllowed(task);
    if (this.oauthEnabled()) return this.openForOAuth(task, user, source);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    // Hold the SAME MR-identity lease the worker takes before touching the
    // shared persistent container (see Worker.processTask). Without it a
    // follow-up/auto-fix of this MR could pass its managed-mount check and
    // delete-recreate the container while it is hosting this WebTTY session
    // (a previous review review). Released when the interactive process closes.
    let releaseMergeRequest: MergeRequestLeaseRelease | undefined;
    let releaseWorkspace: (() => void) | undefined;
    if (task.mergeRequest) {
      releaseMergeRequest = tryAcquireMergeRequestLease(task.project.id, task.mergeRequest.iid, task.generation);
      if (!releaseMergeRequest) {
        throw new Error("Merge request is busy with another task or session; try again shortly");
      }
      this.sessionMergeRequests.set(task.id, {
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        generation: task.generation,
      });
    }
    try {
      if (task.workspacePath) {
        releaseWorkspace = tryAcquireWorkspaceLease(task.workspacePath);
        if (!releaseWorkspace) throw new Error("Session workspace is busy");
        await this.workspaceProvider?.configureLocalGitIdentity(
          task.workspacePath,
          resolveTaskGitIdentity(task, {
            name: this.config.agentGitUserName,
            email: this.config.agentGitUserEmail,
          }),
        );
      }
      const openedSession = await this.store.createSession(task.id, task.agent, hashToken(token), expiresAt, {
        containerId: task.containerId,
        workspacePath: task.workspacePath,
      });
      await this.audit(task, "session_open", task.triggerActor, "gitlab", "opened");
      // Reuse, credential injection, history and attribution share this one resolution.
      const runnerImage = runnerImageForAgent(this.config, task.agent);
      const credential = await this.resolveSessionCredential(task);
      const credentialOwner = this.dockerSessionCredential(task.id, openedSession, credential.injection);
      const reuse = await this.reusableContainerFor(
        task,
        runnerImage,
        credential.injection,
        task.agent === "codex" && credential.injection?.method === "apikey",
        Boolean(credentialOwner.reserveDisposableCredential),
      );
      await this.promoteDockerNativeHistory(task, credential.injection);
      // Re-check the session AFTER the awaits above: a concurrent
      // `/session close` that ran between createSession and here sees no
      // registered process yet, marks the row CLOSED, and returns — starting
      // the interactive process anyway would create a ghost that no close or
      // expiry path can reach while it holds the MR lease (a previous review review).
      const session = await this.store.getSession(task.id);
      if (session?.status !== "OPEN" || !sameSessionOpening(session, openedSession)) {
        throw new Error("Session was closed before startup completed");
      }
      // Lifecycle re-check for the token path (a previous review review): the MR may
      // have closed during the awaits above. The sweep sees this task via
      // sessionMergeRequests and closes the session row, which the re-check
      // above catches — but a lifecycle closed WITHOUT the sweep reaching us
      // (e.g. closed before our registration was visible to it) must also
      // refuse to start docker exec against the closed generation. A failed
      // lifecycle query is not "no lifecycle": fail the open.
      if (task.mergeRequest) {
        const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
        if (
          lifecycle &&
          (lifecycle.status !== "OPEN" ||
            (task.generation !== undefined && lifecycle.generation !== task.generation))
        ) {
          throw new Error("Merge request lifecycle closed before the session could start");
        }
      }

      const containerName = reuse.containerName;
      const gatewayHistory = !containerName ? await this.codexGatewayHistoryForSession(task, credential.injection) : undefined;
      // Sessions get the same per-launch provider routing as worker tasks —
      // an interactive resume must talk to the same upstream the task used.
      // 令牌先签发再解析路由：provider-config 只有拿到明文才能把它写进正确的键，
      // 否则注入的仍是部署级静态令牌（即以部署账号调用，与归属记录矛盾）。
      const proxyToken = await this.issueSessionProxyToken(task, credential, {
        retained: Boolean(containerName),
      });
      const providerLaunch = await this.providerLaunchFor(task, credential, proxyToken);
      const providerInjection = providerLaunch.injection;
      const proxyTokenDelivery = await this.deliverSessionProxyToken(task, proxyToken, {
        provider: providerLaunch.resolved.provider,
        ...(providerInjection.proxyTokenEnvKey ? { proxyTokenEnvKey: providerInjection.proxyTokenEnvKey } : {}),
      });
      if (credential.injection) {
        await this.assertInjectionBeforeLaunch(task, credential.injection, providerLaunch.resolved.provider);
      }
      const launchEnv: Record<string, string> = {
        ...runnerEnvForMergeRequest(this.config, credential.injection),
        ...providerInjection.env,
        ...gatewayHistory?.env,
      };
      for (const key of proxyTokenDelivery.dropEnvKeys) delete launchEnv[key];
      Object.assign(launchEnv, proxyTokenDelivery.env);
      let process: InteractiveProcessHandle;
      try {
        process = await this.startDockerInteractive({
          taskId: task.id,
          agent: task.agent,
          projectPath: task.project.pathWithNamespace,
          sourceBranch: task.mergeRequest?.sourceBranch,
          runnerImage,
          containerName,
          ...(reuse.nativeTerminal ? { nativeTerminal: true } : {}),
          ...credentialOwner,
          retainedCredentialContainerId: reuse.retainedCredentialContainerId,
          workspaceHostPath: task.workspacePath,
          workspaceContainerPath: workspaceContainerPathForTask(task),
          env: launchEnv,
          executables: runnerExecutables(this.config),
          // Retained containers ignore new mounts (docker exec); ephemeral
          // sessions still need the task capabilities parent when a pin exists.
          volumeMounts: [
            ...runnerVolumeMounts(this.config, {
              agent: task.agent,
              // Mounts and env must move together: passing the field means
              // "this call site is wired", so the narrowed branch never falls
              // back to the global directories.
              ...(credential.injection ? { credentialInjection: { hostDir: credential.injection.hostDir } } : {}),
            }),
            ...(gatewayHistory ? [gatewayHistory.mount] : []),
            ...proxyTokenDelivery.volumeMounts,
          ],
          // Ignored for docker exec; an ephemeral fallback container needs the
          // Compose network to reach the provider proxy (`http://server:8787`).
          dockerNetwork: this.config.runnerDockerNetwork,
        }, providerInjection);
      } catch (error) {
        await this.releaseSessionProxyToken(task.id);
        await this.store.closeSession(task.id, openedSession.id, undefined, openedSession.createdAt);
        throw error;
      }
      if (releaseMergeRequest) this.mergeRequestLeaseReleases.set(task.id, releaseMergeRequest);
      if (releaseWorkspace) this.workspaceReleases.set(task.id, releaseWorkspace);
      if (gatewayHistory) process.once("close", () => void gatewayHistory.release().catch(() => undefined));
      this.registerProcess(task.id, process, this.sessionRedactor(proxyToken, providerLaunch.redactSecrets), false, openedSession);
      // The process close handler now owns the leases, even if its executable is missing.
      releaseMergeRequest = undefined;
      releaseWorkspace = undefined;
      await this.confirmDockerExecutable(task.id, openedSession, process);
      // After the process is up so the record only ever describes a launch that
      // happened. Purely informational: a failure here must not fail `open()`,
      // which would mark the task FAILED while the WebTTY process is running.
      await this.stampCredentialAttribution(task, providerLaunch.resolved, {
        ...(credential.attribution ? { attribution: credential.attribution } : {}),
        gateRan: credential.gateRan,
      }).catch(() => undefined);
      if (credential.attribution) {
        await this.recordCredentialUsed(task, credential.attribution);
      }
      const webUrl = `${this.config.publicBaseUrl}/web/tasks/${task.id}/terminal?token=${token}`;
      const websocketUrl = `${this.config.publicBaseUrl.replace(/^http/, "ws")}/api/tasks/${task.id}/session`;
      const cliCommand = sessionCliCommand(task.id, token, websocketUrl);
      const itermUrl = buildItermCommandUrl(cliCommand);
      // Publish the attach details BEFORE the final status await (a previous review
      // review): registering them afterwards let a process that exited during
      // the await write them back after the close handler had already cleared
      // them, leaving a link whose attach answers "No active process".
      this.attachDetails.set(task.id, { webUrl, cliCommand, itermUrl, expiresAt });
      // Close the remaining registration race: a `/session close` that ran
      // between the OPEN re-check above and processes.set() saw neither a
      // start nor a process to terminate. Now that the process IS registered,
      // one final status read catches that close and tears the process down
      // through the normal path (releasing the MR lease via its close
      // handler). The registry identity is re-checked too: a process that
      // exited on its own during this await is already deregistered, and its
      // asynchronous closeSession may not have landed yet — so an OPEN row is
      // not proof that this process is still usable (a previous review review).
      const finalSession = await this.store.getSession(task.id).catch(() => undefined);
      if (finalSession?.status !== "OPEN" || !sameSessionOpening(finalSession, openedSession) || this.processes.get(task.id) !== process) {
        await this.closeProcess(task.id, openedSession);
        await this.store.closeSession(task.id, openedSession.id, undefined, openedSession.createdAt).catch(() => undefined);
        throw new Error("Session was closed before startup completed");
      }
      // Gate passed: the details are no longer provisional and may be
      // published to other requests (a previous review review).
      this.readyAttachDetails.add(task.id);
      this.scheduleProcessExpiry(openedSession, process);

      return { token, webUrl, cliCommand, itermUrl };
    } catch (error) {
      // 签发之后、起容器之前抛错（凭证不可路由 / copilot 凭证却解析到原生路由）不会
      // 经过 startInteractive 的 catch，令牌会挂到 24h TTL，让「活跃任务令牌数」与在跑
      // 的会话对不上。幂等，与已有的两处撤销重复调用无冲突。
      await this.releaseSessionProxyToken(task.id);
      // enforce 下缺绑定是常规路径而非竞态：留一行 OPEN 的会话直到两小时后被
      // closeExpiredOpenSessions 扫掉，会让任务详情显示会话开着、终端链接校验判
      // 定「会话仍有效」，而任务本身已被调用方打成 FAILED。与 startInteractive
      // 失败分支同样立刻收尾。
      if (error instanceof SessionCredentialDeniedError) {
        await this.store.closeSession(task.id).catch(() => undefined);
      }
      throw error;
    } finally {
      // Failed open: release the lease AND drop the identity registration so
      // the aborted attempt doesn't linger as a sweep candidate.
      releaseWorkspace?.();
      if (releaseMergeRequest) {
        releaseMergeRequest();
        this.sessionMergeRequests.delete(task.id);
      }
    }
  }

  private async openForOAuth(task: Task, user?: AuthenticatedGitLabUser, source?: "gitlab"): Promise<SessionOpenResult> {
    if (this.rememberAxSession(task) && (this.closings.has(task.id) || this.provisionalOpens.has(task.id) ||
        (!user && (this.starts.has(task.id) || this.processes.has(task.id))))) throw new SessionActionError("session_busy", 409, "AX Session startup or cleanup is incomplete; cannot reopen the session");
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    // Refuse attaches / CLI tokens until this open settles (a previous review
    // review). The token path needs no equivalent guard: it only runs when
    // OAuth is disabled, and then both attaching and minting a CLI token
    // require the attach token that open() returns only after its final gate.
    this.provisionalOpens.add(task.id);
    try {
      if (user) {
        const current = await this.store.getSession(task.id);
        if (current?.status === "OPEN") {
          await this.store.createSession(task.id, task.agent, undefined, current.expiresAt, {
            freshAxIdentity: true, owner: { gitlabUserId: user.id, gitlabUsername: user.username }, expectedOpenSessionId: current.id,
            axSource: { headSha: task.headSha!, executionId: task.runnerExecution!.execution.executionId, revision: task.runnerExecution!.revision },
          });
          await this.audit(task, "session_open", actorIdentityFromOAuth(user, this.config.gitlabUrl), source ?? "console", "reused");
          return { token: "", webUrl: `${this.config.publicBaseUrl}/web/tasks/${task.id}/terminal`, cliCommand: "", itermUrl: "" };
        }
        if (current?.status === "CLOSED") await this.forgetReconciledAxProcess(task.id, current.id);
        if (this.starts.has(task.id) || this.processes.has(task.id)) throw new SessionActionError("session_busy", 409, "AX Session startup or cleanup is incomplete; cannot reopen the session");
      }
      return await this.performOpenForOAuth(task, expiresAt, user, source);
    } finally {
      this.provisionalOpens.delete(task.id);
    }
  }

  private async performOpenForOAuth(task: Task, expiresAt: string, user?: AuthenticatedGitLabUser, source?: "gitlab"): Promise<SessionOpenResult> {
    const openedSession = await this.store.createSession(task.id, task.agent, undefined, expiresAt, {
      workspacePath: task.workspacePath,
      ...(this.axSessionTask(task.id) && !this.acceptsSubstrateSession(task) ? { freshAxIdentity: true } : {}),
      ...(user ? { owner: { gitlabUserId: user.id, gitlabUsername: user.username },
        ...(this.acceptsSubstrateSession(task)
          ? { substrateSource: { headSha: task.headSha!, generation: task.generation ?? 1 } }
          : { axSource: { headSha: task.headSha!, executionId: task.runnerExecution!.execution.executionId, revision: task.runnerExecution!.revision } }),
      } : {}),
    });
    this.localSessionOpenings.set(task.id, openedSession);
    await this.audit(task, "session_open", user ? actorIdentityFromOAuth(user, this.config.gitlabUrl) : task.triggerActor, user ? source ?? "console" : "gitlab", "opened");
    this.pendingTasks.set(task.id, task);
    if (task.mergeRequest) {
      this.sessionMergeRequests.set(task.id, {
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        generation: task.generation,
      });
    }
    // Re-validate the lifecycle AFTER registration (a previous review review): a
    // lifecycle close that swept sessions while this open was still awaiting
    // createSession/audit found nothing to close — the task was not yet in
    // any runtime map. Now that it IS registered, a lifecycle that closed (or
    // moved to a newer generation) in the meantime must win: undo the session
    // instead of publishing a link into the closed generation.
    //
    // A FAILED lifecycle QUERY is not "no lifecycle" (a previous review review): treating
    // it as absent published a stale link that later attaches reject, and
    // /session open kept reusing it for up to two hours. The query error
    // undoes the session and fails the open — the caller marks the task
    // FAILED with a retry hint. Only a successful query returning no record
    // keeps the historical no-lifecycle behavior.
    if (task.mergeRequest) {
      let lifecycle;
      try {
        lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
      } catch (error) {
        this.pendingTasks.delete(task.id);
        this.sessionMergeRequests.delete(task.id);
        await this.store.closeSession(task.id, openedSession.id, undefined, openedSession.createdAt).catch(() => undefined);
        throw new Error(`Could not verify merge request lifecycle: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (
        lifecycle &&
        (lifecycle.status !== "OPEN" ||
          (user ? lifecycle.generation !== (task.generation ?? 1) : task.generation !== undefined && lifecycle.generation !== task.generation))
      ) {
        this.pendingTasks.delete(task.id);
        this.sessionMergeRequests.delete(task.id);
        await this.store.closeSession(task.id, openedSession.id, undefined, openedSession.createdAt).catch(() => undefined);
        throw new Error("Merge request lifecycle closed before the session could start");
      }
    }
    const webUrl = `${this.config.publicBaseUrl}/web/tasks/${task.id}/terminal`;
    const details: SessionAttachDetails = { webUrl, cliCommand: "", expiresAt,
      ...(this.axSessionTask(task.id) ? {} : { waitingForAttach: true }) };
    this.attachDetails.set(task.id, details);
    // Final gate (a previous review review): the lifecycle query above can return
    // a stale OPEN snapshot while an MR close / `/cancel` concurrently marks
    // the lifecycle CLOSED and closeMergeRequestSessions clears this task's
    // pending/runtime registration and the session row. The delayed original
    // would then write attachDetails back and return success, leaving a
    // COMPLETED task advertising a dead WebTTY link. Re-confirm the session
    // row is still OPEN and that the runtime registration still belongs to
    // THIS task and generation before publishing anything.
    let finalSession;
    try {
      finalSession = await this.store.getSession(task.id);
    } catch (error) {
      await this.undoOAuthOpen(task, openedSession);
      throw new Error(`Could not verify session state: ${error instanceof Error ? error.message : String(error)}`);
    }
    const identity = this.sessionMergeRequests.get(task.id);
    if (
      finalSession?.status !== "OPEN" || !sameSessionOpening(finalSession, openedSession) ||
      this.pendingTasks.get(task.id) !== task ||
      (task.mergeRequest && (
        !identity ||
        String(identity.projectId) !== String(task.project.id) ||
        identity.mergeRequestIid !== task.mergeRequest.iid ||
        identity.generation !== task.generation
      ))
    ) {
      await this.undoOAuthOpen(task, openedSession);
      throw new Error("Session was closed before startup completed");
    }
    this.readyAttachDetails.add(task.id);
    return { token: "", webUrl, cliCommand: "", itermUrl: "",
      ...(details.waitingForAttach ? { waitingForAttach: true } : {}) };
  }

  private async undoOAuthOpen(task: Task, opening: SessionOpening): Promise<void> {
    if (!sameSessionOpening(this.localSessionOpenings.get(task.id), opening)) return;
    this.attachDetails.delete(task.id);
    this.readyAttachDetails.delete(task.id);
    // Backstop for any runtime that raced in before the gate failed (a previous review
    // round-3 review): an attach that slipped through — or one already in
    // flight when the guard was installed — may have started the interactive
    // process, and dropping the maps below would strip the MR identity the
    // lifecycle sweep needs to find it. closeProcess() aborts a pending start,
    // terminates a live process and releases both leases; it is a no-op when
    // nothing was ever started.
    await this.closeProcess(task.id, opening).catch(() => undefined);
    if (sameSessionOpening(this.localSessionOpenings.get(task.id), opening)) {
      this.pendingTasks.delete(task.id);
      this.sessionMergeRequests.delete(task.id);
      this.localSessionOpenings.delete(task.id);
    }
    await this.store.closeSession(task.id, opening.id, undefined, opening.createdAt).catch(() => undefined);
  }

  close(taskId: string, opening?: SessionOpening): Promise<void> {
    return this.trackAxOperation(() => this.performClose(taskId, opening));
  }

  private async performClose(taskId: string, opening?: SessionOpening): Promise<void> {
    const active = this.processes.get(taskId);
    const nativeOpening = active && this.substrateHandles.has(active) && this.processSessionOpenings.get(active);
    if (nativeOpening && (!opening || sameSessionOpening(nativeOpening, opening))) {
      await this.substrateSessions?.prepareClose?.(taskId, nativeOpening).catch(() => undefined);
      opening ??= nativeOpening;
    }
    // Internal AX expiry callbacks must not close a replacement opened by a
    // different server worker while the old process's close event is in flight.
    let closedSession = opening ? await this.store.closeSession(taskId, opening.id, undefined, opening.createdAt) : undefined;
    if (opening && !closedSession) return;
    // Runtime teardown starts FIRST and never waits on a task-row read
    // (a previous review review): the row is only needed for the best-effort audit event,
    // but a slow or stalled store would otherwise keep the interactive
    // container — and with it the workspace and MR leases — alive after a
    // webhook already reported the lifecycle closed, letting users keep
    // editing a closed MR's workspace.
    const closing = this.closeProcess(taskId, opening);
    const taskRead = this.store.getTask(taskId).catch(() => undefined);
    if (!opening) closedSession = await this.store.closeSession(taskId);
    await closing;
    // 在 closeProcess 之后：close handler 也会调，两次都幂等。进程从未起来的会话
    // （启动中被关、pending）没有 close handler 可依赖，只有这里能兜住。
    // 2.9 R5: under the rollout a durable AX Session this process never tracked (another replica, a restart) is known
    // from its Task; the read already started above. A Docker deployment or an AX main backend never waits on it here.
    const ax = this.axSessionTask(taskId) || (this.axOAuthSessions !== undefined && this.rememberAxSession(await taskRead));
    if (!ax || closedSession) await this.releaseSessionProxyToken(taskId, closedSession?.id);
    const task = await taskRead;
    if (task) await this.audit(task, "session_close", undefined, "system", "closed");
  }

  /** Owner and observed UUID are checked atomically before any runtime teardown. */
  closeForUser(taskId: string, expectedSessionId: string, user: AuthenticatedGitLabUser, source: "console" | "gitlab" = "console"): Promise<void> {
    return this.trackAxOperation(() => this.performCloseForUser(taskId, expectedSessionId, user, source));
  }

  private async performCloseForUser(taskId: string, expectedSessionId: string, user: AuthenticatedGitLabUser, source: "console" | "gitlab"): Promise<void> {
    if (!this.oauthEnabled()) throw new SessionActionError("oauth_ax_required", 503, "AX OAuth Sessions are required");
    if (this.closings.has(taskId) || this.provisionalOpens.has(taskId)) throw new SessionActionError("session_busy", 409, "Session startup or cleanup is in progress");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // Register before the first await: CLOSED must never expose a local reopen
    // gap while the old process, history archive or credentials are still live.
    this.closings.set(taskId, gate);
    try {
      const sourceTask = await this.store.getTask(taskId);
      const native = sourceTask && isPinnedSubstrateReview(sourceTask);
      if (!native && !this.axLoaded) throw new SessionActionError("oauth_ax_required", 503, "AX OAuth Sessions are required");
      if (!native && !this.axSessionTask(taskId)) this.rememberAxSession(sourceTask);
      const current = await this.store.getSession(taskId);
      if (native && current?.gitlabUserId !== user.id) {
        throw new SessionActionError("session_owned_by_other_user", 403, "Session belongs to another GitLab user");
      }
      if (!current || current.id !== expectedSessionId) throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
      if (current.gitlabUserId !== user.id) throw new SessionActionError("session_owned_by_other_user", 403, "Session belongs to another GitLab user");
      if (native) await this.substrateSessions?.prepareClose?.(taskId, current);
      const closed = await this.store.closeSession(taskId, expectedSessionId, user.id);
      if (!closed) throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
      try {
        const local = this.processes.get(taskId);
        if (native && (!local || !sameSessionOpening(this.processSessionOpenings.get(local), closed))) {
          await this.substrateSessions?.close(taskId, closed);
        }
        if (current.status === "CLOSED") await this.forgetReconciledAxProcess(taskId, closed.id);
        try { await this.performCloseProcess(taskId, closed); }
        catch (error) {
          if (!(await this.forgetReconciledAxProcess(taskId, closed.id))) throw error;
        }
      }
      finally { await this.releaseSessionProxyToken(taskId, closed.id); }
      if (await this.store.hasAxSessionRuntime(taskId, closed.id)) throw new SessionActionError("cleanup_pending", 409, "Session is closed; AX cleanup is pending confirmation");
      if (sourceTask && source === "console") {
        await this.audit(sourceTask, "session_close", actorIdentityFromOAuth(user, this.config.gitlabUrl), source, "closed");
      }
    } finally {
      release();
      if (this.closings.get(taskId) === gate) this.closings.delete(taskId);
    }
  }

  getAttachDetails(taskId: string): SessionAttachDetails | undefined {
    // Provisional details (registered before an open's final gate) are never
    // exposed: only details marked ready survived that gate (a previous review).
    if (!this.readyAttachDetails.has(taskId)) return undefined;
    return this.attachDetails.get(taskId);
  }

  hasActiveProcess(taskId: string): boolean {
    return this.processes.has(taskId);
  }

  hasPendingProcess(taskId: string): boolean {
    return this.pendingTasks.has(taskId);
  }

  closeExpired(now: Date = new Date(), logger?: SessionExpiryLogger): Promise<string[]> {
    return this.trackAxOperation(() => this.performCloseExpired(now, undefined, logger));
  }

  private async performCloseExpired(now: Date, target?: ExpiringSessionTarget, logger?: SessionExpiryLogger): Promise<string[]> {
    const rowFailure = (taskId: string, stage: "expiry-audit" | "expiry-cleanup", message: string) => {
      logger?.warn({ taskId, stage }, message);
      this.recordLog(taskId, "system", message);
    };
    const closed = await this.store.closeExpiredOpenSessions(now.toISOString(), target, target ? undefined : taskId => {
      rowFailure(taskId, "expiry-audit", "Session expiry could not be recorded; background sweep will retry");
    });
    await Promise.all(closed.map(opening => this.closeProcess(opening.taskId, opening, "expired").catch(error => {
      if (target) throw error;
      rowFailure(opening.taskId, "expiry-cleanup", "Expired Session runtime cleanup failed");
    })));
    return closed.map(({ taskId }) => taskId);
  }

  startExpirySweep(logger?: SessionExpiryLogger): void {
    if (this.axLoaded && this.axDraining) return;
    if (this.expirySweep) return;
    const intervalMs = Math.min(this.config.retention?.sweepIntervalMs ?? 60_000, 60_000);
    const reportScanFailure = () => logger?.warn({ stage: "expiry-scan" }, "Could not scan expired Sessions; authorization revalidation will continue");
    const timer = setInterval(() => {
      if (this.expirySweep !== timer || this.authorizationSweep) return;
      // Admit the whole AX round once. Drain must not fence off the second
      // authorization step after its expiry cleanup has already begun.
      const sweep = (this.axLoaded
        ? this.trackAxOperation(async () => {
          await this.performCloseExpired(new Date(), undefined, logger).catch(reportScanFailure);
          await this.performRevalidateAuthorizations();
        })
        : (async () => {
          await this.closeExpired(new Date(), logger).catch(reportScanFailure);
          await this.revalidateAuthorizations();
        })()).catch(() => undefined);
      this.authorizationSweep = sweep;
      void sweep.finally(() => {
        if (this.authorizationSweep === sweep) this.authorizationSweep = undefined;
      });
    }, intervalMs);
    this.expirySweep = timer;
    this.expirySweep.unref?.();
  }

  stopExpirySweep(): Promise<void> {
    if (this.expirySweep) clearInterval(this.expirySweep);
    this.expirySweep = undefined;
    return this.authorizationSweep ?? Promise.resolve();
  }

  /**
   * `options.terminalProtocol` is set only when the client negotiated a
   * WebSocket subprotocol. Without it the socket carries the legacy raw stream:
   * output and input are unframed text, exactly as before. `terminalResize`
   * additionally opts into resize control frames when the process supports them.
   */
  attach(taskId: string, userOrToken: AuthenticatedGitLabUser | string, socket: SocketLike,
    options?: SessionAttachOptions): Promise<void> {
    if (this.axLoaded && this.axDraining) {
      socket.close(1012, "Server is restarting; reconnect");
      return Promise.resolve();
    }
    return this.trackAxOperation(() => this.performAttach(taskId, userOrToken, socket, options));
  }

  private async performAttach(taskId: string, userOrToken: AuthenticatedGitLabUser | string, socket: SocketLike,
    options?: SessionAttachOptions): Promise<void> {
    // AX guards the durable process during admission. A resize probe is also
    // asynchronous on a non-AX handle, even when AX is not loaded.
    let ax = this.axSessionTask(taskId);
    let closed = false;
    if (this.axLoaded || (options?.terminalProtocol && options.terminalResize)) {
      socket.on("close", () => { closed = true; });
    }
    const socketDisconnected = () => closed || (socket.readyState !== undefined && socket.readyState !== 1);
    const disconnected = () => ax && socketDisconnected();
    // An open that has not passed its final gate is not attachable: starting
    // the interactive process here would leave a container holding the
    // workspace and MR leases behind a session the gate may still fail
    // (a previous review review).
    if (this.provisionalOpens.has(taskId)) {
      socket.close(4404, "No active session");
      return;
    }
    const session = await this.store.getSession(taskId);
    if (this.axLoaded && this.axDraining) {
      socket.close(1012, "Server is restarting; reconnect");
      return;
    }
    if (disconnected()) return;
    if (!session || session.status !== "OPEN") {
      socket.close(4404, "No active session");
      return;
    }
    if (new Date(session.expiresAt).getTime() <= Date.now()) {
      socket.close(4401, "Session token expired");
      return;
    }
    const task = this.pendingTasks.get(taskId) ?? await this.store.getTask(taskId);
    if (task && isPinnedSubstrateReview(task) &&
        (typeof userOrToken === "string" || session.gitlabUserId !== userOrToken.id)) {
      socket.close(4403, "Session belongs to another GitLab user");
      return;
    }
    let attachedSession = session;
    let fixedSize: { cols: number; rows: number } | undefined;
    let axAuthorization: { gitlabUserId: number; projectId: number } | undefined;
    if (typeof userOrToken === "string") {
      if (session.attachTokenHash !== hashToken(userOrToken)) {
        socket.close(4401, "Invalid session token");
        return;
      }
    } else {
      const bound = await this.store.bindSessionUser(taskId, userOrToken.id, userOrToken.username);
      if (!bound) {
        socket.close(4403, "Session belongs to another GitLab user");
        return;
      }
      if (!sameSessionOpening(bound, session)) {
        socket.close(4404, "Session changed; reconnect");
        return;
      }
      attachedSession = bound;
      if (!task) {
        socket.close(4404, "No active session");
        return;
      }
      if (!session.gitlabUserId) {
        await this.audit(
          task,
          "session_bind",
          actorIdentityFromOAuth(userOrToken, this.config.gitlabUrl),
          "session",
          "bound",
        );
      }
      if (this.rememberAxSession(task)) ax = true;
      if (ax) axAuthorization = { gitlabUserId: userOrToken.id, projectId: task.project.id };
      else {
        this.trackAuthorization(taskId, userOrToken.id, task.project.id, socket);
        if (isPinnedSubstrateReview(task)) {
          socket.on("close", () => { this.authorizations.get(taskId)?.sockets.delete(socket); });
          if (socketDisconnected()) {
            this.authorizations.get(taskId)?.sockets.delete(socket);
            return;
          }
        }
      }
      if (disconnected()) return;
      if (this.axLoaded && this.axDraining) {
        socket.close(1012, "Server is restarting; reconnect");
        return;
      }
      try {
        await this.ensureOAuthProcess(taskId, userOrToken, attachedSession);
      } catch (error) {
        // The credential denial is the one startup failure a user can act on,
        // so it gets its own close code instead of the generic 1011 the route
        // falls back to.
        if (error instanceof SessionCredentialDeniedError) {
          socket.close(4409, error instanceof SessionProxyTokenIssueError ? error.closeReason : error.reason);
          return;
        }
        if (error instanceof InteractiveExecutableUnavailableError) {
          socket.close(4410, "agent_executable_unavailable");
          return;
        }
        if (error instanceof SessionActionError && error.reason === "session_unavailable") {
          socket.close(1011, "Substrate Session runtime is unavailable");
          return;
        }
        throw error;
      }
    }

    if (this.axLoaded && this.axDraining) {
      socket.close(1012, "Server is restarting; reconnect");
      return;
    }
    if (disconnected()) return;
    const process = this.processes.get(taskId);
    if (!process || !sameSessionOpening(this.processSessionOpenings.get(process), attachedSession)) {
      socket.close(4404, "No active process");
      return;
    }
    if (this.unconfirmedAxProcesses.has(process)) {
      socket.close(1011, ax ? "AX Session transport is unconfirmed; reconnect" : "Session transport is unconfirmed; reconnect");
      return;
    }
    let fixedV2 = ax && options?.terminalProtocol === "ci-agent-terminal.v2" && !options.terminalResize;
    if (ax) {
      const current = await this.store.getSession(taskId);
      if (this.axDraining) {
        socket.close(1012, "Server is restarting; reconnect");
        return;
      }
      if (this.processes.get(taskId) !== process || this.unconfirmedAxProcesses.has(process) ||
          !sameSessionOpening(this.processSessionOpenings.get(process), attachedSession) || current?.status !== "OPEN" || !sameSessionOpening(current, attachedSession) ||
          (axAuthorization && current.gitlabUserId !== axAuthorization.gitlabUserId)) {
        socket.close(4404, "Session changed; reconnect");
        return;
      }
      if (disconnected()) return;
      if (axAuthorization) this.trackAuthorization(taskId, axAuthorization.gitlabUserId, axAuthorization.projectId, socket);
    }

    const resizeCapability = terminalResizeCapability(process);
    let resizeTerminal: InteractiveProcessHandle["resize"];
    const assertGeometrySession = async () => {
      const current = await this.store.getSession(taskId);
      if (socketDisconnected() || this.processes.get(taskId) !== process
          || (ax && (this.axDraining || this.unconfirmedAxProcesses.has(process)))
          || !sameSessionOpening(this.processSessionOpenings.get(process), attachedSession)
          || current?.status !== "OPEN" || !sameSessionOpening(current, attachedSession) || Date.parse(current.expiresAt) <= Date.now()
          || (axAuthorization && current.gitlabUserId !== axAuthorization.gitlabUserId)) throw new Error("Session terminal geometry owner changed");
      return current;
    };
    const assertGeometryOwner = async () => {
      await assertGeometrySession();
      if (this.terminalGeometryOwners.get(process) !== socket) throw new Error("Session terminal geometry owner changed");
    };
    if (options?.terminalProtocol && options.terminalResize && resizeCapability.kind === "probe") {
      const preparation = new AbortController();
      socket.on("close", () => {
        preparation.abort();
        this.authorizations.get(taskId)?.sockets.delete(socket);
      });
      if (socketDisconnected()) return;
      try {
        const prepared = await resizeCapability.prepare(preparation.signal);
        if (prepared === "native") resizeTerminal = resizeCapability.resize;
        if (ax && prepared === "verified-no-tty" && options.terminalProtocol === "ci-agent-terminal.v2" &&
            options.allowFixedFallback && axAuthorization && !socketDisconnected()) {
          const { gitlabUserId, projectId } = axAuthorization;
          if (!await this.authorizationValidator?.(gitlabUserId, projectId)) {
            socket.close(4403, "Session authorization revoked");
            return;
          }
          const current = await this.store.getSession(taskId);
          if (socketDisconnected()) return;
          if (this.axDraining || this.processes.get(taskId) !== process || this.unconfirmedAxProcesses.has(process)
            || !sameSessionOpening(this.processSessionOpenings.get(process), attachedSession) || current?.status !== "OPEN"
            || !sameSessionOpening(current, attachedSession) || Date.parse(current.expiresAt) <= Date.now()
            || current.gitlabUserId !== gitlabUserId) {
            socket.close(4404, "Session changed; reconnect");
            return;
          }
          if (!process.readFixedTerminalSize) throw new Error("AX Session fixed input gate is unavailable");
          fixedV2 = true;
        }
      } catch (error) {
        if (socketDisconnected()) return;
        throw error;
      }
      if (socketDisconnected()) return;
      if (resizeTerminal) {
        try { await assertGeometrySession(); } catch {
          if (!socketDisconnected()) socket.close(4404, "Session changed; reconnect");
          return;
        }
        if (socketDisconnected()) return;
        const previous = this.terminalGeometryOwners.get(process);
        this.terminalGeometryOwners.set(process, socket);
        previous?.close(1000, "Terminal geometry moved to another attachment");
      }
    }

    if (fixedV2) {
      try {
        fixedSize = process.readFixedTerminalSize?.();
      } catch {
        socket.close(1011, "Session input is closed or unconfirmed; reconnect");
        return;
      }
    }

    const resize = resizeTerminal;
    const supportsSelection = options?.terminalProtocol === "ci-agent-terminal.v2";
    const dockerAuthorization = supportsSelection && !ax && typeof userOrToken !== "string" && process.readOwnedDockerCodexTurn
      ? this.authorizations.get(taskId) : undefined;
    const selectionAuthorization = supportsSelection ? axAuthorization ?? dockerAuthorization : undefined;
    const readDockerCompletedTurn = async (turnId?: string) => {
      const turn = await process.readOwnedDockerCodexTurn?.(turnId);
      return turn ? { ...turn, backend: "docker" as const } : undefined;
    };
    const readCompletedTurn = axAuthorization && selectionAuthorization ? async () => {
      const turnId = await this.axOAuthSessions?.latestCompletedTurn?.(taskId, attachedSession.id, selectionAuthorization.gitlabUserId);
      return turnId === undefined ? undefined : { turnId, backend: "ax" as const };
    } : dockerAuthorization ? readDockerCompletedTurn : undefined;
    // The existing copy action stays gated on the answering runtime.
    const canSelectCompletedTurn = ax ? await readCompletedTurn?.() !== undefined : Boolean(readCompletedTurn);
    const canConfirmDockerTurn = Boolean(dockerAuthorization && options?.advertiseDockerTurnConfirmation);
    if (socketDisconnected()) return;

    // 实时终端与 scrollback / 任务日志用同一个脱敏器：否则同一段 stdout 在三个出口
    // 的口径不一致，实时画面里仍是明文令牌。
    let scrollback: string | undefined;
    try {
      scrollback = this.scrollback.get(taskId)?.read();
    } catch {
      // The replay refuses to guess terminal modes it could not parse (an
      // oversized mode control). Attach without history rather than fail.
      scrollback = undefined;
    }
    const fixedSockets = fixedV2 ? this.fixedTerminalSockets.get(process) ?? new Set<SocketLike>() : undefined;
    if (fixedSockets) {
      fixedSockets.add(socket);
      this.fixedTerminalSockets.set(process, fixedSockets);
    }
    const redactor = this.redactors.get(taskId);
    const sendOutput = (data: string) => socket.send(options?.terminalProtocol
      ? JSON.stringify({ type: "data", data }) : data);
    const liveOAuth = () => {
      const cutoff = this.ownedSessionOAuthExpiries.get(process);
      return cutoff === undefined || Math.min(cutoff, Date.parse(attachedSession.expiresAt)) > Date.now();
    };
    let keepalive: ReturnType<typeof setInterval> | undefined;
    const stopKeepalive = () => clearInterval(keepalive);
    const onData = (chunk: string) => {
      if (fixedSockets && !fixedSockets.has(socket)) return;
      if (ax && (this.axDraining || this.processes.get(taskId) !== process || this.unconfirmedAxProcesses.has(process))) return;
      if (!liveOAuth()) { socket.close(4403, "Session authorization expired"); return; }
      sendOutput(redactor ? redactor.redact(chunk) : chunk);
    };
    const sendIdleWarning = () => {
      const warning = process.getIdleWarning?.();
      if (!warning || !liveOAuth()) return;
      const now = Date.now();
      const minutes = warning.closeAt === null ? 0 : Math.ceil((warning.closeAt - now) / 60_000);
      const data = warning.closeAt === null ? "\r\n本次自动关闭已取消。\r\n"
        : minutes > 0 ? `\r\n终端已空闲 15 分钟，将在 ${minutes} 分钟内自动关闭。继续输入可保持会话。\r\n`
        : "\r\n终端已达到空闲时限，正在确认是否关闭。\r\n";
      socket.send(options?.terminalProtocol
        ? JSON.stringify({ type: "data", data, idleWarning: { ...warning, now } }) : data);
    };
    if (process.getIdleWarning) process.on("idleWarning", sendIdleWarning);
    process.on("data", onData);
    let inputClosed = false;
    let selectingTurn = false;
    let dockerSelection: { turnId: string; digest: string; approvalId: string } | undefined;
    let resizeSequence = 0, resizing = false;
    const closeExpiredSocket = () => {
      if (inputClosed) return;
      inputClosed = true;
      socket.close(4401, "Session token expired");
    };
    const onExit = () => { if (this.expiringDockerProcesses.has(process)) closeExpiredSocket(); };
    if (!ax) process.once("close", onExit);
    socket.on("message", (message, isBinary) => {
      if (inputClosed || (fixedSockets && !fixedSockets.has(socket))) return;
      if (Date.parse(attachedSession.expiresAt) <= Date.now()) return closeExpiredSocket();
      if (!liveOAuth()) { inputClosed = true; socket.close(4403, "Session authorization expired"); return; }
      if (ax && (this.axDraining || this.processes.get(taskId) !== process || this.unconfirmedAxProcesses.has(process))) return;
      if (resize && this.terminalGeometryOwners.get(process) !== socket) return;
      // ws delivers binary frames as Buffer; legacy mouse coordinates need those exact bytes.
      let data: string | Buffer = isBinary && Buffer.isBuffer(message) ? message : message.toString(), wheel = false;
      // Control frames are opt-in text only. v1 binary terminal bytes remain
      // byte-exact; a pasted JSON string in a legacy stream is still input.
      if ((resize || canSelectCompletedTurn) && !isBinary) {
        let packet: { type?: unknown; sequence?: unknown; cols?: unknown; rows?: unknown; turnId?: unknown } | undefined;
        try { packet = JSON.parse(data.toString()); } catch { /* v1 text input stays input */ }
        const selectTurn = packet?.type === "select-completed-turn" && Object.keys(packet).length === 1;
        const confirmTurn = dockerAuthorization && packet?.type === "confirm-completed-turn" &&
          typeof packet.turnId === "string" && Object.keys(packet).length === 2 ? packet.turnId : undefined;
        if ((selectTurn || confirmTurn !== undefined) && canSelectCompletedTurn && selectionAuthorization && readCompletedTurn) {
          if (selectingTurn) return;
          const before = dockerSelection;
          if (confirmTurn !== undefined && before?.turnId !== confirmTurn) {
            socket.send(JSON.stringify({ type: "confirmed-completed-turn", approvalId: null }));
            return;
          }
          selectingTurn = true;
          void (async () => {
            try {
              await assertGeometrySession();
              const { gitlabUserId, projectId } = selectionAuthorization;
              const allowed = await this.authorizationValidator?.(gitlabUserId, projectId);
              const turn = allowed ? await (confirmTurn === undefined ? readCompletedTurn() : readDockerCompletedTurn(confirmTurn)) : undefined;
              const stillAllowed = !dockerAuthorization || !turn || await this.authorizationValidator?.(gitlabUserId, projectId);
              const current = await assertGeometrySession();
              if (dockerAuthorization && (current.gitlabUserId !== gitlabUserId || this.authorizations.get(taskId) !== dockerAuthorization)) return;
              const selected = stillAllowed && turn && (turn.backend !== "docker" || turn.isCurrent()) ? turn : undefined;
              const owned = selected?.backend === "docker" ? selected : undefined;
              const preview = owned ? {
                text: redactor?.redact(owned.preview.text) ?? owned.preview.text,
                answer: redactor?.redact(owned.preview.answer) ?? owned.preview.answer,
              } : undefined;
              const digest = owned && preview && dockerLiveTurnDigest(owned, preview);
              if (confirmTurn !== undefined) {
                const approvalId = before && digest === before.digest && owned?.turnId === before.turnId &&
                  await owned.confirm?.(before.approvalId, before.digest) ? before.approvalId : null;
                const authorized = approvalId && await this.authorizationValidator?.(gitlabUserId, projectId);
                await assertGeometrySession();
                socket.send(JSON.stringify({ type: "confirmed-completed-turn", approvalId: authorized && owned?.isCurrent() ? approvalId : null }));
                return;
              }
              dockerSelection = owned?.confirm && digest ? { turnId: owned.turnId, digest,
                approvalId: before && before.digest === digest ? before.approvalId : randomUUID() } : undefined;
              socket.send(JSON.stringify({ type: "completed-turn", turnId: selected?.turnId ?? null, ...(preview ? { preview } : {}) }));
            } catch { /* The attachment lost authority while selecting the turn. */ }
            finally { selectingTurn = false; }
          })();
          return;
        }
        if (resize && packet?.type === "resize") {
          if (resizing || Object.keys(packet).length !== 4 || !Number.isSafeInteger(packet.sequence) || (packet.sequence as number) <= resizeSequence
              || !Number.isSafeInteger(packet.cols) || (packet.cols as number) < 2 || (packet.cols as number) > 500
              || !Number.isSafeInteger(packet.rows) || (packet.rows as number) < 2 || (packet.rows as number) > 400) {
            inputClosed = true; socket.close(1002, "Invalid terminal resize packet"); return;
          }
          resizeSequence = packet.sequence as number; resizing = true;
          const sequence = resizeSequence, cols = packet.cols as number, rows = packet.rows as number;
          void (async () => {
            try {
              // A fixed observer has no resize readback. Fence it before the
              // new dimensions can affect output or input interpretation.
              const observers = this.fixedTerminalSockets.get(process);
              if (observers?.size) {
                const stale = [...observers];
                observers.clear();
                for (const observer of stale) observer.close(1000, "Terminal size changed in another connection");
              }
              const size = await resize(cols, rows, assertGeometryOwner);
              await assertGeometryOwner();
              if (size.cols !== cols || size.rows !== rows) throw new Error("Terminal readback differs");
              socket.send(JSON.stringify({ type: "resized", sequence, cols, rows }));
            } catch { inputClosed = true; socket.close(1011, "Terminal resize is unconfirmed; reconnect"); }
            finally { resizing = false; }
          })();
          return;
        }
      }
      if (resizing) { inputClosed = true; socket.close(1002, "Terminal resize acknowledgement is pending"); return; }
      if (options?.terminalProtocol === "ci-agent-terminal.v2") {
        let packet: { type?: unknown; data?: unknown } | undefined;
        try { packet = JSON.parse(data.toString()); } catch { /* Invalid v2 input is never raw terminal input. */ }
        if (!packet || typeof packet !== "object" || Array.isArray(packet) || Object.keys(packet).length !== 2
          || typeof packet.data !== "string" || (packet.type !== "input" && packet.type !== "wheel")
          || (packet.type === "wheel" && !/^\u001b(?:\[|O)[AB]$/.test(packet.data))) {
          inputClosed = true;
          socket.close(1002, "Invalid terminal input packet");
          return;
        }
        data = packet.data;
        wheel = packet.type === "wheel";
      }
      const closeInput = () => {
        // A closing handle can reject synchronously before its close event arrives.
        inputClosed = true;
        socket.close(1011, "Session input is closed or unconfirmed; reconnect");
      };
      try {
        if (wheel) process.write(data, { kind: "wheel" });
        else if (process.writeUserInput) void process.writeUserInput(data).catch(closeInput);
        else process.write(data);
      } catch {
        closeInput();
      }
    });
    socket.on("close", () => {
      stopKeepalive();
      if (this.terminalGeometryOwners.get(process) === socket) this.terminalGeometryOwners.delete(process);
      fixedSockets?.delete(socket);
      process.off("data", onData);
      process.off("idleWarning", sendIdleWarning);
      if (!ax) process.off("close", onExit);
      this.authorizations.get(taskId)?.sockets.delete(socket);
    });
    // Ready confirms authorized input binding, not that the CLI passed its trust prompt.
    // Only opted-in clients receive packets; existing raw CLI/Docker streams are unchanged.
    if (options?.terminalProtocol) socket.send(JSON.stringify({
      type: "ready", ...(resize ? { resize: true } : {}), ...(fixedSize ? { size: fixedSize } : {}),
      ...(ax && canSelectCompletedTurn ? { selectCompletedTurn: true } : {}),
      ...(canConfirmDockerTurn ? { selectCompletedTurn: true, confirmCompletedTurn: true } : {}),
    }));
    if (scrollback && liveOAuth()) sendOutput(scrollback);
    const warning = process.getIdleWarning?.();
    if (warning && warning.closeAt !== null) sendIdleWarning();
    if (task && isPinnedSubstrateReview(task) && socket.ping && !socketDisconnected()) {
      // Keep the proxy connection open for the warning without sending PTY input.
      keepalive = setInterval(() => {
        if (socketDisconnected()) { stopKeepalive(); return; }
        if (!liveOAuth()) {
          stopKeepalive();
          socket.close(4403, "Session authorization expired");
          return;
        }
        try { socket.ping?.(); }
        catch { stopKeepalive(); socket.close(1011, "Session connection failed"); }
      }, NATIVE_TERMINAL_PING_MS);
      keepalive.unref?.();
    }
  }

  async createCliToken(taskId: string, user: AuthenticatedGitLabUser): Promise<SessionAttachDetails | undefined> {
    // Same gate as attach(): a token minted against a provisional open would
    // let the CLI start the process the failed open can no longer reach.
    if (this.provisionalOpens.has(taskId)) return undefined;
    const task = await this.store.getTask(taskId);
    if (task && isPinnedSubstrateReview(task) && (await this.store.getSession(taskId))?.gitlabUserId !== user.id) return undefined;
    const session = await this.store.bindSessionUser(taskId, user.id, user.username);
    if (!session) return undefined;
    const token = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Math.min(Date.now() + 5 * 60_000, new Date(session.expiresAt).getTime())).toISOString();
    if (!(await this.store.setSessionAttachToken(taskId, hashToken(token), user.id, expiresAt))) return undefined;
    const websocketUrl = `${this.config.publicBaseUrl.replace(/^http/, "ws")}/api/tasks/${taskId}/session`;
    const cliCommand = sessionCliCommand(taskId, token, websocketUrl);
    return { webUrl: `${this.config.publicBaseUrl}/web/tasks/${taskId}/terminal`, cliCommand, itermUrl: buildItermCommandUrl(cliCommand), expiresAt };
  }

  async consumeCliToken(taskId: string, token: string): Promise<number | undefined> {
    const session = await this.store.consumeSessionAttachToken(taskId, hashToken(token), new Date().toISOString());
    return session?.gitlabUserId;
  }

  private async ensureOAuthProcess(taskId: string, user: AuthenticatedGitLabUser, opening: SessionOpening): Promise<InteractiveProcessHandle> {
    if (this.axLoaded && this.axDraining) throw new SessionActionError("server_draining", 503, "Server is restarting; reconnect");
    const active = this.processes.get(taskId);
    if (active && this.suspending.has(active)) throw new SessionActionError("session_unavailable", 503, "Session is suspending; reconnect");
    if (active && !sameSessionOpening(this.processSessionOpenings.get(active), opening)) {
      throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
    }
    if (active && !this.unconfirmedAxProcesses.has(active) && (!active.waitForExecutable || !this.starts.has(taskId))) {
      // A lifecycle close handled elsewhere reaches this handle only through its
      // heartbeat; never attach a new socket to it in the meantime.
      if (this.axSessionTask(taskId)) await this.assertAxSessionLifecycle(this.pendingTasks.get(taskId) ?? await this.store.getTask(taskId));
      return active;
    }
    const starting = this.starts.get(taskId);
    if (starting) {
      if (!sameSessionOpening(starting.opening, opening)) throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
      return starting.promise;
    }
    this.localSessionOpenings.set(taskId, opening);
    const controller = new AbortController();
    const promise = this.trackAxOperation(() => this.startOAuthProcess(taskId, user, controller.signal, opening));
    const start = { promise, controller, opening };
    this.starts.set(taskId, start);
    try {
      return await promise;
    } finally {
      if (this.starts.get(taskId) === start) this.starts.delete(taskId);
    }
  }

  private async startOAuthProcess(
    taskId: string,
    user: AuthenticatedGitLabUser,
    signal: AbortSignal,
    opening: SessionOpening,
  ): Promise<InteractiveProcessHandle> {
    const task = this.pendingTasks.get(taskId) ?? await this.store.getTask(taskId);
    if (task && this.acceptsSubstrateSession(task)) {
      await this.assertAxSessionLifecycle(task);
      const started = await this.substrateSessions!.start(task, opening, user, signal, async () => {
        const launchTask = { ...task, approvalActor: undefined, triggerActor: actorIdentityFromOAuth(user, this.config.gitlabUrl) };
        const credential = await this.resolveSessionCredential(launchTask, true);
        const model = providerResolvedFromTask(task);
        if (credential.outcome.kind !== "allowed" || credential.oauthGateway !== "codex-native-oauth" ||
          model?.gateway !== "codex-native-oauth" || !model.model) throw new SessionProxyTokenIssueError("custom");
        return { credentialId: credential.outcome.resolution.credentialId, model: model.model, effort: model.modelEffort };
      }, process => {
        // Both socket registration and this fence are synchronous. A racing attach must reconnect.
        if (this.processes.get(taskId) !== process || this.authorizations.get(taskId)?.sockets.size ||
          this.starts.has(taskId) || this.unconfirmedAxProcesses.has(process)) return;
        this.suspending.add(process);
        return retired => {
          this.suspending.delete(process);
          if (retired && this.processes.get(taskId) === process) this.cleanupRuntime(taskId);
        };
      });
      const session = await this.store.getSession(taskId);
      if (signal.aborted || !session || session.status !== "OPEN" || session.gitlabUserId !== user.id || !sameSessionOpening(session, opening)) {
        await started.process.terminate();
        throw new SessionActionError("session_changed", 409, "Session changed; refresh the task");
      }
      const oauthExpiry = Date.parse(user.accessTokenExpiresAt);
      if (!(oauthExpiry > Date.now())) {
        await started.process.terminate();
        throw new SessionActionError("session_expired", 403, "Session authorization expired");
      }
      this.ownedSessionOAuthExpiries.set(started.process, oauthExpiry);
      this.substrateHandles.add(started.process);
      this.registerProcess(taskId, started.process, started.redactor, false, session);
      this.scheduleProcessExpiry(session, started.process, user.accessTokenExpiresAt);
      return started.process;
    }
    if (task && isPinnedSubstrateReview(task)) {
      throw new SessionActionError("session_unavailable", 503, "Substrate Session runtime is unavailable");
    }
    // 2.9 R5: the most consequential check — a Docker main backend must never start an AX-routed Session locally.
    if (this.axSessionTask(taskId) || this.rememberAxSession(task)) {
      if (!task) throw new Error("Session task is unavailable");
      const sessionId = opening.id;
      try { return await this.startAxOAuthProcess(task, user, signal, sessionId); }
      catch (error) {
        // startAxOAuthProcess revokes only the exact token this attempt issued;
        // the Session scope may hold the live token of another replica's claim.
        if (error instanceof SessionCredentialDeniedError) {
          if (error instanceof SessionProxyTokenIssueError) {
            // Issuance precedes the durable AX claim. Never close a Session
            // already claimed by another replica or revoke its token scope.
            const closed = await this.store.closeUnclaimedAxSession(taskId, sessionId, user.id).catch(() => undefined);
            if (!closed) throw new Error("AX Session startup ownership could not be closed", { cause: error });
          } else {
            await this.store.closeSession(taskId, sessionId).catch(() => undefined);
          }
          await this.releaseSessionProxyToken(taskId, sessionId);
          this.cleanupRuntime(taskId);
        }
        // Ambiguous native launches keep their durable runtime/reservations.
        throw error;
      }
    }
    if (!task?.workspacePath) throw new Error("Session workspace is unavailable");
    // Same acquisition order as Worker.processTask: MR-identity lease first,
    // then the workspace lease. Without the MR lease an OAuth session held
    // only the workspace lease, which the worker checks AFTER its Git
    // preparation (checkout -B / reset --hard) has already rewritten the
    // shared workspace under the user's uncommitted changes (a previous review review).
    let releaseMergeRequest: MergeRequestLeaseRelease | undefined;
    if (task.mergeRequest) {
      releaseMergeRequest = tryAcquireMergeRequestLease(task.project.id, task.mergeRequest.iid, task.generation);
      if (!releaseMergeRequest) throw new Error("Merge request is busy with another task or session");
      this.mergeRequestLeaseReleases.set(taskId, releaseMergeRequest);
    }
    const releaseWorkspace = tryAcquireWorkspaceLease(task.workspacePath);
    if (!releaseWorkspace) {
      releaseMergeRequest?.();
      this.mergeRequestLeaseReleases.delete(taskId);
      throw new Error("Session workspace is busy");
    }
    this.workspaceReleases.set(taskId, releaseWorkspace);
    let fenceDockerWorkspace = false;
    let issuedGatewayTokenHash: string | undefined;
    const workspacePath = task.workspacePath;
    const prepareWorkspace = this.workspaceProvider && (async () => {
      await this.workspaceProvider?.configureLocalGitIdentity(
        workspacePath,
        resolveTaskGitIdentity(task, {
          name: this.config.agentGitUserName,
          email: this.config.agentGitUserEmail,
        }, actorIdentityFromOAuth(user, this.config.gitlabUrl)),
      );
    });
    try {
      const session = await this.store.getSession(task.id);
      if (
        signal.aborted ||
        session?.status !== "OPEN" ||
        !sameSessionOpening(session, opening) ||
        session.gitlabUserId !== user.id ||
        new Date(session.expiresAt).getTime() <= Date.now() ||
        new Date(user.accessTokenExpiresAt).getTime() <= Date.now()
      ) {
        throw new Error("Session startup cancelled");
      }
      // Lifecycle generation gate (a previous review review): a session link minted
      // before the MR was closed and reopened must not start against the new
      // lifecycle — its task belongs to the closed generation's workspace.
      // No lifecycle record at all keeps the historical behavior (sessions
      // opened outside the lifecycle bookkeeping).
      if (task.mergeRequest) {
        const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
        if (
          lifecycle &&
          (lifecycle.status !== "OPEN" ||
            (task.generation !== undefined && lifecycle.generation !== task.generation))
        ) {
          throw new Error("Session belongs to a closed merge request lifecycle");
        }
      }
      // Gate runs before anything is started: a denied session must not reach
      // startInteractive at all.
      const credential = await this.resolveSessionCredential(task, true);
      fenceDockerWorkspace = credential.oauthGateway === "codex-native-oauth";
      await this.promoteDockerNativeHistory(task, credential.injection);
      signal.throwIfAborted();
      const sessionEnv = runnerEnvForSession(this.config, user, credential.injection);
      const { GITLAB_TOKEN, ...env } = sessionEnv;
      // The full launch rather than the providerInjectionForAgent thin wrapper:
      // enforce's second line of defence needs the route actually resolved for
      // this launch, not just the injection.
      // OAuth 路径永远起临时容器（不传 containerName），故 retained 恒 false。
      const proxyToken = await this.issueSessionProxyToken(task, credential, { retained: false,
        ...(credential.oauthGateway || credential.claudeApiKeyGateway ? { session: {
          id: session.id, gitlabUserId: user.id, accessTokenExpiresAt: user.accessTokenExpiresAt,
        } } : {}),
      });
      if (fenceDockerWorkspace || credential.claudeApiKeyGateway) issuedGatewayTokenHash = proxyToken.issued?.tokenHash;
      const providerLaunch = await this.providerLaunchFor(task, credential, proxyToken);
      const providerInjection = providerLaunch.injection;
      const proxyTokenDelivery = await this.deliverSessionProxyToken(task, proxyToken, {
        provider: providerLaunch.resolved.provider,
        ...(providerInjection.proxyTokenEnvKey ? { proxyTokenEnvKey: providerInjection.proxyTokenEnvKey } : {}),
      });
      if (credential.injection) {
        await this.assertInjectionBeforeLaunch(task, credential.injection, providerLaunch.resolved.provider);
      }
      const gatewayHistory = await this.codexGatewayHistoryForSession(task, credential.injection, credential.oauthGateway);
      const prepareOwnedWorkspace = fenceDockerWorkspace ? async () => {
        await prepareWorkspace?.();
        await gatewayHistory?.promote();
      } : prepareWorkspace;
      const launchEnv: Record<string, string> = {
        ...env,
        ...providerInjection.env,
        ...gatewayHistory?.env,
      };
      for (const key of proxyTokenDelivery.dropEnvKeys) delete launchEnv[key];
      Object.assign(launchEnv, proxyTokenDelivery.env);
      const process = await this.startDockerInteractive({
        taskId: task.id,
        agent: task.agent,
        projectPath: task.project.pathWithNamespace,
        sourceBranch: task.mergeRequest?.sourceBranch,
        runnerImage: runnerImageForAgent(this.config, task.agent),
        workspaceHostPath: task.workspacePath,
        workspaceContainerPath: workspaceContainerPathForTask(task),
        env: launchEnv,
        secretEnv: { GITLAB_TOKEN },
        abortSignal: signal,
        ...this.dockerSessionCredential(task.id, session, credential.injection, user.id, fenceDockerWorkspace),
        ...(fenceDockerWorkspace ? { fenceDockerWorkspace: true as const } : {}),
        executables: runnerExecutables(this.config),
        volumeMounts: [
          ...runnerVolumeMounts(this.config, {
            agent: task.agent,
            ...(credential.injection ? { credentialInjection: { hostDir: credential.injection.hostDir } } : {}),
          }),
          ...(gatewayHistory ? [gatewayHistory.mount] : []),
          ...proxyTokenDelivery.volumeMounts,
        ],
        dockerNetwork: this.config.runnerDockerNetwork,
      }, providerInjection, task.mergeRequest && task.agent === "codex" && this.ownDockerSessionCredential &&
        credential.injection?.method === "oauth" &&
        (fenceDockerWorkspace || (credential.injection.hostDir && providerLaunch.resolved.provider === "default")) &&
        !this.config.serverEgressProxy ? { credentialId: credential.injection.credentialId, gitlabUserId: user.id,
          serverDir: credential.injection.serverDir } : undefined,
      prepareOwnedWorkspace);
      if (gatewayHistory) process.once("close", () => void gatewayHistory.release().catch(() => undefined));
      if (fenceDockerWorkspace && proxyToken.token) {
        this.dockerQuestionGateway.set(process, { token: proxyToken.token, model: providerLaunch.model });
      }
      this.registerProcess(task.id, process, this.sessionRedactor(proxyToken, providerLaunch.redactSecrets), false, session);
      await this.confirmDockerExecutable(task.id, session, process, signal);
      const details = this.attachDetails.get(task.id);
      if (details?.waitingForAttach && this.processes.get(task.id) === process) delete details.waitingForAttach;
      if (credential.attribution) {
        await this.recordCredentialUsed(task, credential.attribution);
      }
      this.scheduleProcessExpiry(session, process, user.accessTokenExpiresAt);
      return process;
    } catch (error) {
      // 启动失败的会话不会有 close 走到撤销点：就地作废，否则令牌要一直挂到 24h TTL。
      if (fenceDockerWorkspace || issuedGatewayTokenHash) {
        // A competing Docker owner may have won the workspace bind. Revoke only this attempt.
        if (issuedGatewayTokenHash) await this.credentialDelivery?.revoke({ tokenHash: issuedGatewayTokenHash }).catch(() => undefined);
      } else await this.releaseSessionProxyToken(taskId);
      if (error instanceof SessionCredentialDeniedError && !fenceDockerWorkspace) {
        await this.store.closeSession(taskId).catch(() => undefined);
        // No process was created. Clear the pending link and authorization
        // registrations directly: closeProcess would await this same start.
        this.cleanupRuntime(taskId);
      }
      releaseWorkspace();
      if (this.workspaceReleases.get(taskId) === releaseWorkspace) {
        this.workspaceReleases.delete(taskId);
      }
      releaseMergeRequest?.();
      if (releaseMergeRequest && this.mergeRequestLeaseReleases.get(taskId) === releaseMergeRequest) {
        this.mergeRequestLeaseReleases.delete(taskId);
      }
      throw error;
    }
  }

  private dockerSessionCredential(taskId: string, session: SessionOpening, injection?: CredentialInjection, gitlabUserId?: number,
    workspaceOnly = false): Pick<InteractiveSessionOptions, "reserveDisposableCredential"> {
    const own = this.ownDockerSessionCredential;
    if (!own || injection?.agent !== "codex" || injection.method !== "oauth" || (!workspaceOnly && !injection.hostDir)) return {};
    return {
      reserveDisposableCredential: (attemptId, engineId) => own({
        taskId, attemptId, engineId, credentialId: injection.credentialId,
        sessionId: session.id, sessionCreatedAt: session.createdAt,
        gitlabUserId, ...(workspaceOnly ? { workspaceOnly: true } : {}),
      }),
    };
  }

  private async startDockerInteractive(
    options: InteractiveSessionOptions & { workspaceContainerPath: string },
    injection: Pick<ProviderInjection, "codexConfigOverrides" | "extraArgs">,
    peerOwner?: { credentialId: string; gitlabUserId: number; serverDir?: string },
    prepareWorkspace?: () => Promise<void>,
  ): Promise<InteractiveProcessHandle> {
    const command = buildRunnerCommand({
      agent: options.agent, mode: "interactive", workspace: options.workspaceContainerPath,
      supportsYolo: true, executable: options.executables?.[options.agent],
      commandConfig: providerCommandConfig(injection), extraArgs: injection.extraArgs,
    });
    const launch = { ...options, command };
    const image = launch.containerName ? undefined : await this.inspectRunnerImage(launch.runnerImage);
    if (image?.labels[DOCKER_NATIVE_TERMINAL_IMAGE_LABEL] !== "1") {
      if (launch.fenceDockerWorkspace) return this.runner.startInteractive({ ...launch, prepareOwnedDockerWorkspace: prepareWorkspace });
      await prepareWorkspace?.();
      return this.runner.startInteractive(launch);
    }
    const credential = peerOwner && image.labels[DOCKER_OWNED_CODEX_PEER_IMAGE_LABEL] === "2" &&
      image.labels["io.dev-agent.codex-cli.version"] === "0.174.0" && !this.config.codexExecutableHost && (command[0] === "codex" || command[0] === "/usr/local/bin/codex")
      ? await this.store.getCredential(peerOwner.credentialId).catch(() => undefined) : undefined;
    const ownedNativeCodexPeer = credential && !credential.disabledReason && credential.agent === "codex" &&
      credential.method === "oauth" && credential.ownerGitlabUserId === peerOwner?.gitlabUserId;
    if (!ownedNativeCodexPeer && !launch.fenceDockerWorkspace) await prepareWorkspace?.();
    const serverDir = peerOwner?.serverDir;
    return this.runner.startInteractive({ ...launch, runnerImage: image.imageId, nativeTerminal: true,
      ...(launch.fenceDockerWorkspace ? { prepareOwnedDockerWorkspace: prepareWorkspace } : {}),
      ...(ownedNativeCodexPeer ? { ownedNativeCodexPeer: true as const, prepareOwnedDockerWorkspace: prepareWorkspace,
        ...(serverDir ? { captureDockerCodexAccess: () => captureDockerCodexAccess(serverDir) } : {}) } : {}) });
  }

  private async confirmDockerExecutable(taskId: string, opening: SessionOpening, process: InteractiveProcessHandle, signal?: AbortSignal): Promise<void> {
    if (!process.waitForExecutable) return;
    try {
      await process.waitForExecutable(signal);
    } catch (error) {
      await process.terminate().catch(() => undefined);
      await this.store.closeSession(taskId, opening.id, undefined, opening.createdAt).catch(() => undefined);
      throw error;
    }
  }

  /** Lifecycle status and generation only; ordinary same-generation HEAD changes stay attachable. */
  private async assertAxSessionLifecycle(task: Task | undefined): Promise<void> {
    if (!task) throw new Error("Session task is unavailable");
    if (!task.mergeRequest) return;
    const lifecycle = await this.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (lifecycle && (lifecycle.status !== "OPEN" || (task.generation ?? 1) !== lifecycle.generation)) {
      throw new Error("Session belongs to a closed merge request lifecycle");
    }
  }

  private async startAxOAuthProcess(task: Task, user: AuthenticatedGitLabUser, signal: AbortSignal, expectedSessionId: string): Promise<InteractiveProcessHandle> {
    if (!this.axOAuthSessions) throw new Error("AX OAuth session adapter is unavailable");
    const session = await this.store.getSession(task.id);
    if (signal.aborted || session?.id !== expectedSessionId || session?.status !== "OPEN" || session.gitlabUserId !== user.id ||
        Date.parse(session.expiresAt) <= Date.now() || Date.parse(user.accessTokenExpiresAt) <= Date.now()) {
      throw new Error("Session startup cancelled");
    }
    await this.assertAxSessionLifecycle(task);
    // Resolve using the attached human, not the Task's earlier trigger/approver.
    // This projection never writes provider or actor facts back to the Task.
    const launchTask = { ...task, approvalActor: undefined, triggerActor: actorIdentityFromOAuth(user, this.config.gitlabUrl) };
    let issuedProxyTokenHash: string | undefined;
    const revokeIssuedProxyToken = () => issuedProxyTokenHash
      ? this.credentialDelivery?.revoke({ tokenHash: issuedProxyTokenHash }).catch(() => 0) : undefined;
    let started: Awaited<ReturnType<InteractiveSessionRuntime["start"]>>;
    try {
      started = await this.axOAuthSessions.start({ task: launchTask, sessionId: session.id, user, signal,
        resolveLaunch: async () => {
          const credential = await this.resolveSessionCredential(launchTask, true);
          const proxy = await this.issueSessionProxyToken(launchTask, credential, { retained: false,
            session: { id: session.id, gitlabUserId: user.id, accessTokenExpiresAt: user.accessTokenExpiresAt,
              ...(this.authorizationValidator ? { renewableOAuth: true } : {}) } });
          if (proxy.issued) issuedProxyTokenHash = proxy.issued.tokenHash;
          const provider = await this.providerLaunchFor(launchTask, credential, proxy);
          if (proxy.issued && !routedThroughProxy(provider.resolved.provider)) await revokeIssuedProxyToken();
          // phase2 2.8 N7a: a custom gateway's upstream key never enters the AX sandbox (the launch carries the token instead).
          if (provider.resolved.provider === "custom") {
            // The key the CLI presents must be this attempt's own token (so a launch without one is refused here too).
            const tokenKey = provider.injection.proxyTokenEnvKey;
            if (!proxy.issued || !tokenKey || provider.injection.env[tokenKey] !== proxy.issued.token) {
              throw new Error("AX Session launch for a custom gateway must carry its per-session proxy token");
            }
            assertLaunchWithholdsSecrets({ env: provider.injection.env,
              codexConfigOverrides: provider.injection.codexConfigOverrides, extraArgs: provider.injection.extraArgs }, provider.redactSecrets ?? []);
          }
          if (credential.injection) await this.assertInjectionBeforeLaunch(launchTask, credential.injection, provider.resolved.provider);
          // 2.9 R5: an AX Session off an AX main backend is the rollout's; it warns as the rollout's AX tasks do (worker R4a).
          const rolloutWarning = this.config.runnerBackend !== "ax" ? axRolloutCredentialWarning({ agent: task.agent,
            provider: provider.resolved.provider,
            credential: credential.outcome.kind === "allowed" ? credential.outcome.resolution : credential.attribution }) : undefined;
          if (rolloutWarning) this.recordLog(task.id, "system", rolloutWarning);
          const method = credential.injection?.method;
          return { injection: credential.injection, actualProvider: provider.resolved.provider,
            ...(credential.oauthGateway === "codex-native-oauth" ? { codexNativeOAuthGateway: true as const } : {}),
            ...(routedThroughProxy(provider.resolved.provider) && proxy.issued
              ? { proxyTokenHash: proxy.issued.tokenHash, ...(proxy.issued.renewableOAuth ? { renewableOAuth: true } : {}) } : {}),
            nativeMethod: credential.claudeApiKeyGateway ? "unknown"
              : !credential.oauthGateway && method === "oauth" ? "oauth" : method === "apikey" ? "apiKey" : "unknown",
            // 2.9 R5: an AX Session gets the AX egress proxy under the rollout too (runner-options.ts axProxyEnv).
            env: { ...runnerEnvForSession(this.config, user, credential.injection, true), ...provider.injection.env },
            command: { executable: runnerExecutables(this.config)[task.agent], extraArgs: provider.injection.extraArgs,
              commandConfig: providerCommandConfig(provider.injection) } };
        },
      });
    } catch (error) {
      // A retained runtime may have sealed this token; cleanup revokes it by hash.
      // Otherwise (including losing the claim to another replica) revoke only
      // the exact token this attempt issued, never the Session scope.
      if (!(error && typeof error === "object" && "axSessionRuntimeRetained" in error)) await revokeIssuedProxyToken();
      throw error;
    }
    if (started.detach) this.axDetachers.set(started.process, started.detach);
    this.registerProcess(task.id, started.process, started.redactor, started.logsPersisted, session);
    const finalSession = await this.store.getSession(task.id);
    if (signal.aborted || finalSession?.id !== session.id || finalSession?.status !== "OPEN" || finalSession.gitlabUserId !== user.id) {
      await started.process.terminate();
      throw new Error("Session startup cancelled");
    }
    if (!this.axDraining) {
      const renewable = started.renewableOAuth ? { gitlabUserId: user.id, projectId: task.project.id } : undefined;
      if (renewable) this.ownedSessionOAuthExpiries.set(started.process, Date.parse(user.accessTokenExpiresAt));
      this.scheduleProcessExpiry(session, started.process, user.accessTokenExpiresAt, renewable);
    }
    return started.process;
  }

  private scheduleProcessExpiry(session: ExpiredSession, process: InteractiveProcessHandle, oauthExpiresAt?: string,
    renewable?: { gitlabUserId: number; projectId: number }): void {
    const { taskId, id, expiresAt, createdAt } = session;
    const naturalExpiry = Date.parse(expiresAt);
    const oauthExpiry = oauthExpiresAt === undefined ? Infinity : Date.parse(oauthExpiresAt);
    const stillCurrent = () => !this.axDraining && this.processes.get(taskId) === process &&
      sameSessionOpening(this.localSessionOpenings.get(taskId), session);
    const refreshEarlyMs = renewable && oauthExpiry < naturalExpiry && oauthExpiry - Date.now() > 5_000 ? 5_000 : 0;
    const timer = setTimeout(() => {
      if (!stillCurrent()) return;
      void this.trackAxOperation(async () => {
        if (naturalExpiry <= oauthExpiry) {
          if (Date.now() < naturalExpiry) return this.scheduleProcessExpiry(session, process, oauthExpiresAt, renewable);
          const docker = !this.axSessionTask(taskId);
          const expiry = this.performCloseExpired(new Date(), { taskId, id, createdAt, via: "timer" });
          if (docker) {
            await Promise.all([expiry, this.closeProcess(taskId, session, "expired")]);
            return;
          }
          if ((await expiry).length > 0) return;
          // A different replica may have committed the expiry without stopping this handle.
          const current = await this.store.getSession(taskId);
          if (current?.status !== "OPEN" || !sameSessionOpening(current, session)) await this.closeProcess(taskId, session);
          return;
        }
        if (renewable) {
          const refreshed = await this.authorizationValidator?.(renewable.gitlabUserId, renewable.projectId).catch(() => false);
          if (!stillCurrent()) return;
          const next = typeof refreshed === "string" ? Date.parse(refreshed) : NaN;
          if (typeof refreshed === "string" && next > Math.max(Date.now(), oauthExpiry)) {
            this.ownedSessionOAuthExpiries.set(process, next);
            this.scheduleProcessExpiry(session, process, refreshed, renewable);
            return;
          }
        }
        await this.performClose(taskId, session);
      }).catch(() => {
        if (naturalExpiry > oauthExpiry && (this.axSessionTask(taskId) || this.ownedSessionOAuthExpiries.has(process)) && stillCurrent()) {
          return process.terminate().catch(() => undefined);
        }
      });
    }, Math.max(0, Math.min(naturalExpiry, oauthExpiry) - Date.now() - refreshEarlyMs));
    timer.unref?.();
    const previousTimer = this.expiryTimers.get(taskId);
    if (previousTimer) clearTimeout(previousTimer);
    this.expiryTimers.set(taskId, timer);
  }

  private registerProcess(taskId: string, process: InteractiveProcessHandle, redactor?: SecretRedactor, persistedOutput = false, opening?: SessionOpening): void {
    const ax = this.axSessionTask(taskId);
    if (ax) this.axHandles.add(process);
    if (opening) {
      this.localSessionOpenings.set(taskId, opening);
      this.processSessionOpenings.set(process, opening);
    }
    const replay = new SessionTerminalReplay();
    replay.append(process.getInitialTerminalModes?.() ?? "");
    this.scrollback.set(taskId, replay);
    if (redactor) this.redactors.set(taskId, redactor);
    else this.redactors.delete(taskId);
    process.on("data", (chunk) => {
      if (opening && (this.processes.get(taskId) !== process || this.unconfirmedAxProcesses.has(process))) return;
      const text = redactor ? redactor.redact(chunk) : chunk;
      this.appendScrollback(taskId, text);
      if (!persistedOutput) this.recordLog(taskId, "stdout", text);
    });
    process.on("close", () => {
      this.axHandles.delete(process);
      if (this.processes.get(taskId) !== process || (opening && !sameSessionOpening(this.localSessionOpenings.get(taskId), opening))) return;
      if (this.substrateHandles.has(process)) this.closeTrackedSockets(taskId, 1000, "Session closed");
      this.cleanupRuntime(taskId);
      if (ax) {
        void this.trackAxOperation(async () => {
          await Promise.all([this.releaseSessionProxyToken(taskId, opening?.id),
            this.store.closeSession(taskId, opening?.id, undefined, opening?.createdAt).catch(() => undefined)]);
        }, true).catch(() => undefined);
      } else {
        void this.releaseSessionProxyToken(taskId, opening?.id);
        if (!this.expiringDockerProcesses.has(process)) {
          void this.store.closeSession(taskId, opening?.id, undefined, opening?.createdAt).catch(() => undefined);
        }
      }
      this.recordLog(taskId, "system", "Interactive session closed");
    });
    process.on("transportError", () => {
      if (opening && this.processes.get(taskId) !== process) return;
      // A lost remote stream or input reply leaves the process unconfirmed.
      // Keep its active ownership; only actual cleanup failure quarantines it.
      // The durable adapter reclaims the same saved process after its observer
      // lease expires; never reuse this handle's potentially failed input queue.
      if (ax || this.substrateHandles.has(process)) {
        this.unconfirmedAxProcesses.add(process);
        this.closeTrackedSockets(taskId, 1011, ax ? "AX Session transport is unconfirmed; reconnect" : "Session transport is unconfirmed; reconnect");
      }
      this.recordLog(taskId, "system", "Interactive session transport is unconfirmed; reconnect or close to reconcile the saved process");
    });
    process.on("cleanupError", (error) => {
      if (opening && this.processes.get(taskId) !== process) return;
      this.quarantinedWorkspaces.add(taskId);
      this.recordLog(taskId, "system", `Interactive session cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.processes.set(taskId, process);
    if (!ax || !this.axDraining) process.resumeOutput?.();
  }

  private oauthEnabled(): boolean {
    return Boolean(this.config.gitlabOAuthClientId && this.config.gitlabOAuthClientSecret && this.config.gitlabUserTokenEncryptionKey);
  }

  private recordLog(taskId: string, stream: "stdout" | "system", message: string): void {
    if (this.axLoaded) {
      void this.trackAxOperation(async () => { await this.store.addLog(taskId, stream, message).catch(() => undefined); }, true).catch(() => undefined);
    } else void this.store.addLog(taskId, stream, message).catch(() => undefined);
  }

  private async audit(
    task: Task,
    action: "session_open" | "session_close" | "session_bind",
    actor: Task["triggerActor"],
    source: "gitlab" | "console" | "session" | "system",
    result: string,
  ): Promise<void> {
    await this.store.createAuditEvent({
      actor,
      action,
      source,
      result,
      taskId: task.id,
      projectId: task.project.id,
      mergeRequestIid: task.mergeRequest?.iid,
      issueIid: task.issue?.iid,
    }).catch(() => undefined);
  }

  private async codexGatewayHistoryForSession(task: Task, injection: CredentialInjection | undefined, oauthGateway?: CodexSessionOAuthGateway) {
    if (task.agent !== "codex" || !injection || !this.codexGatewayHistory) return;
    const gateway = injection.method === "apikey" ? "codex-apikey" : oauthGateway;
    if (!gateway) return;
    const sourceTask = await this.codexHistorySourceTask(task);
    if (!sourceTask) return;
    const source = providerResolvedFromTask(sourceTask);
    if (!source || source.credentialId !== injection.credentialId) return;
    const legacyOAuthSource = oauthGateway && source.actual === "default" && source.nativeMethod === "oauth" && !source.gateway;
    if (!legacyOAuthSource && source.gateway !== gateway) return;
    const session = await this.store.getSession(task.id);
    if (!session || session.status !== "OPEN" || (oauthGateway &&
        (session.gitlabUserId === undefined || (sourceTask.approvalActor ?? sourceTask.triggerActor)?.gitlabUserId !== session.gitlabUserId))) return;
    const historyOwner = { taskId: task.id, sessionId: session.id };
    const history = oauthGateway
      ? await this.codexGatewayHistory.prepare(injection.credentialId, historyOwner, session.gitlabUserId)
      : await this.codexGatewayHistory.prepare(injection.credentialId, historyOwner);
    if (!history) return;
    const promote = async () => {
      if (!oauthGateway) return this.promoteCodexSessionHistory(sourceTask, history.home);
      let sourceHome: string | undefined;
      if (legacyOAuthSource) {
        const credential = await this.store.getCredential(injection.credentialId);
        if (!credential || credential.disabledReason !== undefined || credential.agent !== "codex" || credential.method !== "oauth") return;
        sourceHome = credentialServerDir(this.config, credential.storageDir ?? credential.id);
      } else {
        sourceHome = await this.codexGatewayHistory?.homeForTask?.(injection.credentialId, sourceTask.id);
      }
      await this.promoteCodexSessionHistory(task, sourceHome, { sourceTask, credentialId: injection.credentialId }, history.home);
    };
    if (gateway !== "codex-native-oauth") await promote();
    const mount = codexGatewayHistoryMount(this.config, history.sessionsHostPath);
    return { mount, env: { CODEX_HOME: path.posix.dirname(mount.destination) }, promote,
      release: () => history.release({ kind: "stopped" }) };
  }

  private async promoteDockerNativeHistory(
    task: Task,
    injection: CredentialInjection | undefined,
  ): Promise<void> {
    if (task.agent !== "codex" || injection?.method !== "oauth" || !injection.serverDir) return;
    const sourceTask = await this.codexHistorySourceTask(task);
    if (!sourceTask) return;
    await this.promoteCodexSessionHistory(task, injection.serverDir, { sourceTask, credentialId: injection.credentialId });
  }

  private async codexHistorySourceTask(task: Task): Promise<Task | undefined> {
    const source = task.trigger === "SESSION_OPEN" && task.mergeRequest
      ? await this.store.getLatestStartedMergeRequestTask(task.project.id, task.mergeRequest.iid)
      : task;
    if (source?.agent === "codex" && source.project.id === task.project.id &&
        source.mergeRequest?.iid === task.mergeRequest?.iid && (source.generation ?? 1) === (task.generation ?? 1) &&
        source.workspacePath === task.workspacePath && (!task.headSha || source.headSha === task.headSha)) return source;
  }

  private async promoteCodexSessionHistory(
    task: Task,
    home: string | undefined,
    scope?: { sourceTask: Task; credentialId: string },
    destinationHome?: string,
  ): Promise<void> {
    if (task.agent !== "codex" || !home) return;
    try {
      const sourceTask = scope?.sourceTask;
      const previous = sourceTask && providerResolvedFromTask(sourceTask);
      const unboundSessionId = (sourceTask?.status === "FAILED" || sourceTask?.status === "CANCELLED") && previous?.nativeMethod === "oauth" &&
        previous.credentialId === scope?.credentialId
        ? codexStartedThreadId(await this.store.getLogs(sourceTask.id))
        : undefined;
      const result = await promoteLatestCodexExecSession({
        codexHome: home,
        destinationHome,
        cwd: workspaceContainerPathForTask(task),
        scope: scope && {
          binding: {
            taskId: scope.sourceTask.id,
            projectId: scope.sourceTask.project.id,
            mergeRequestIid: scope.sourceTask.mergeRequest?.iid,
            issueIid: scope.sourceTask.issue?.iid,
            headSha: scope.sourceTask.headSha,
            generation: scope.sourceTask.generation,
            credentialId: scope.credentialId,
          },
          unboundSessionId,
        },
      });
      if (result.status === "promoted") {
        this.recordLog(task.id, "system", "Promoted Codex exec session for interactive resume");
      }
    } catch {
      this.recordLog(task.id, "system", "Codex exec session promotion failed");
    }
  }

  private async closeProcess(taskId: string, opening?: SessionOpening, reason?: "expired"): Promise<void> {
    if (opening && !sameSessionOpening(this.localSessionOpenings.get(taskId), opening)) return;
    const activeClosing = this.closings.get(taskId);
    if (activeClosing) return activeClosing;
    const closing = this.performCloseProcess(taskId, opening, reason);
    this.closings.set(taskId, closing);
    try {
      await closing;
    } finally {
      if (this.closings.get(taskId) === closing) this.closings.delete(taskId);
    }
  }

  private async performCloseProcess(taskId: string, opening?: SessionOpening, reason?: "expired"): Promise<void> {
    const belongsToSession = () => opening === undefined || sameSessionOpening(this.localSessionOpenings.get(taskId), opening);
    if (!belongsToSession()) return;
    const active = this.processes.get(taskId);
    if (opening && reason === "expired" && !this.axSessionTask(taskId)) {
      if (active && sameSessionOpening(this.processSessionOpenings.get(active), opening)) this.expiringDockerProcesses.add(active);
      this.closeTrackedSockets(taskId, 4401, "Session token expired");
    } else {
      this.closeTrackedSockets(taskId);
    }
    const start = this.starts.get(taskId);
    if (start && (!opening || sameSessionOpening(start.opening, opening))) {
      start.controller.abort();
      await start.promise.catch(() => undefined);
    }
    if (!belongsToSession()) return;
    const process = this.processes.get(taskId);
    if (opening && process && !sameSessionOpening(this.processSessionOpenings.get(process), opening)) return;
    await process?.terminate();
    if (belongsToSession()) this.cleanupRuntime(taskId);
  }

  private async forgetReconciledAxProcess(taskId: string, sessionId: string): Promise<boolean> {
    if (!this.axSessionTask(taskId) || this.starts.has(taskId)) return false;
    const process = this.processes.get(taskId);
    if (!process || this.processSessionOpenings.get(process)?.id !== sessionId) return false;
    const current = await this.store.getSession(taskId);
    if (current?.id !== sessionId || current.status !== "CLOSED") return false;
    // A transport failure is not an exit. Only the coordinator's removal of
    // this exact durable runtime confirms that stop/archive/cleanup completed.
    if (await this.store.hasAxSessionRuntime(taskId, sessionId)) return false;
    if (this.processes.get(taskId) !== process || this.starts.has(taskId)) return false;
    this.closeTrackedSockets(taskId);
    this.cleanupRuntime(taskId);
    return true;
  }

  private cleanupRuntime(taskId: string): void {
    this.localSessionOpenings.delete(taskId);
    this.processes.delete(taskId);
    this.attachDetails.delete(taskId);
    this.readyAttachDetails.delete(taskId);
    this.scrollback.delete(taskId);
    this.redactors.delete(taskId);
    this.pendingTasks.delete(taskId);
    const timer = this.expiryTimers.get(taskId);
    if (timer) clearTimeout(timer);
    this.expiryTimers.delete(taskId);
    // A quarantined workspace (container cleanup failed while it may hold
    // uncommitted session changes) keeps BOTH leases. Releasing only the MR
    // lease let a rerun task — which starts without a workspacePath — pass
    // the MR gate and run checkout -B / reset --hard before ever checking the
    // workspace lease, destroying the very changes quarantine protects
    // (a previous review review). The leases are only reclaimed by process restart,
    // matching the workspace lease's existing semantics.
    //
    // The MR lease is marked QUARANTINED instead (a previous review review):
    // this holder's process is confirmed gone (cleanupRuntime runs from the
    // process close handler / after terminate), only its container removal
    // failed. That is the ONLY state in which a newer generation may
    // supersede the lease — an active holder must never be superseded, or two
    // generations would push the same MR source branch concurrently.
    if (!this.quarantinedWorkspaces.has(taskId)) {
      this.workspaceReleases.get(taskId)?.();
      this.workspaceReleases.delete(taskId);
      this.mergeRequestLeaseReleases.get(taskId)?.();
      this.mergeRequestLeaseReleases.delete(taskId);
    } else {
      this.mergeRequestLeaseReleases.get(taskId)?.quarantine();
    }
    this.sessionMergeRequests.delete(taskId);
    this.authorizations.delete(taskId);
  }

  private trackAuthorization(
    taskId: string,
    gitlabUserId: number,
    projectId: number,
    socket: SocketLike,
  ): void {
    const current = this.authorizations.get(taskId);
    if (current) {
      current.sockets.add(socket);
      return;
    }
    this.authorizations.set(taskId, {
      gitlabUserId,
      projectId,
      sockets: new Set([socket]),
    });
  }

  private closeTrackedSockets(taskId: string, code = 4403, reason = "Session authorization revoked"): void {
    const authorization = this.authorizations.get(taskId);
    if (!authorization) return;
    for (const socket of authorization.sockets) {
      socket.close(code, reason);
    }
  }

  private appendScrollback(taskId: string, chunk: string): void {
    this.scrollback.get(taskId)?.append(chunk);
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The attach command shown in the console, the MR note and the iTerm link.
 * The token travels as CI_AGENT_SESSION_TOKEN, an environment assignment for
 * this one command, instead of a `--token` argument: it no longer appears in
 * the client's argv (process listings). Both clients read it — the Go CLI
 * (`cli/main.go`) and the Node script (`scripts/ci-agent.mjs`) — and both still
 * accept `--token`, so commands copied before this change keep working.
 */
export function sessionCliCommand(taskId: string, token: string, websocketUrl: string): string {
  return `CI_AGENT_SESSION_TOKEN=${shellQuote(token)} ci-agent attach ${shellQuote(taskId)} --url ${shellQuote(websocketUrl)}`;
}

/**
 * iTerm link for the attach command. Prefixed with `env`: a leading
 * `VAR=value` assignment is shell syntax, and if iTerm2 ever splits the
 * command itself instead of handing it to a shell, `env` (an ordinary program)
 * still sets CI_AGENT_SESSION_TOKEN and runs ci-agent. Under a shell the two
 * forms are equivalent.
 */
export function buildItermCommandUrl(cliCommand: string): string {
  return `iterm2:/command?c=${encodeURIComponent(`env ${cliCommand}`)}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function mergeRequestIdentityOf(task: Task | undefined): {
  projectId: number | string;
  mergeRequestIid: number;
  generation?: number;
} | undefined {
  return task?.mergeRequest
    ? { projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid, generation: task.generation }
    : undefined;
}
