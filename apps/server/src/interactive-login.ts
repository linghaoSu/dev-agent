import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import type { acquireAxManualCredentialReservation } from "./runtime/ax/credentials/ax-credential-reservation.ts";

import type { AgentRunner, InteractiveProcessHandle } from "@ci-agent/runner";
import {
  INTERACTIVE_LOGIN_CREDENTIAL_LABEL,
  INTERACTIVE_LOGIN_PURPOSE,
  INTERACTIVE_LOGIN_PURPOSE_LABEL,
} from "@ci-agent/runner";

import { actorIdentityFromOAuth } from "./actor-identity.ts";
import type { AppConfig } from "./config.ts";
import { credentialHostDir, credentialServerDir } from "./credential-dirs.ts";
import { AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC } from "./credential-system-fallback.ts";
import {
  credentialFilesFor,
  readCredentialTokenFields,
  type AuthConfigurableAgent,
} from "./credential-storage.ts";
import type { CredentialProbeRefusal, CredentialVerifyOutcome } from "./credential-verify.ts";
import type { AuthenticatedGitLabUser } from "./http/gitlab-user-auth.ts";
import { loginCommandFor } from "./interactive-login-command.ts";
import { interactiveLoginEnv, interactiveLoginMounts, runnerImageForAgent } from "./runner-options.ts";
import type { AgentCredentialRecord, TaskStore } from "./store.ts";

/**
 * Interactive credential login (#82 P2-9).
 *
 * A login runs in its OWN container type, not in a task session: it mounts one
 * credential directory and nothing else, carries no GitLab token, and never
 * touches a workspace or an MR lease. That is also why this is a separate
 * module rather than another lane in `SessionManager` — every map in there is
 * keyed by task and means something task-shaped.
 *
 * Sessions are memory-only. One lives at most `INTERACTIVE_LOGIN_TIMEOUT_MS`
 * (10 minutes by default) and holds a handle on a container owned by this
 * process, so a persisted row could only ever be a ghost after a restart.
 * Containers a dead process left behind are reaped by the startup reconcile
 * step instead (`reconcileInteractiveLoginContainers`).
 * Credential occupancy for shared OAuth writers is retained in PostgreSQL across restarts.
 * A Docker login with a reservation is recovered by the reservation reaper.
 */

/**
 * Cap on concurrent logins across the whole process. Each one is a container
 * running a CLI image and holding a plaintext credential directory open for up
 * to the timeout; the per-credential map bounds a single row, not a user who
 * walks down a list of six clicking every button.
 */
export const MAX_CONCURRENT_INTERACTIVE_LOGINS = 4;

/** 10 minutes. Long enough for a device flow typed on a phone, short enough to bound a RW credential mount. */
export const DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS = 600_000;
const ORPHANED_AX_LOGIN_GRACE_MS = 5 * 60_000;

/** Grace after the browser tab goes away before the container is torn down. */
const SOCKET_REATTACH_GRACE_MS = 30_000;

/** How long a finished session stays readable so the console can fetch its verdict. */
const CLOSED_SESSION_RETENTION_MS = 60_000;

/** Token literals only land on disk part-way through the flow, so they are re-sampled. */
const LITERAL_RESAMPLE_MS = 5_000;

export type InteractiveLoginStatus = "starting" | "running" | "closed";

export interface InteractiveLoginView {
  sessionId: string;
  credentialId: string;
  agent: AuthConfigurableAgent;
  status: InteractiveLoginStatus;
  expiresAt: string;
  /** Relative ws path; the console never assembles one itself. */
  websocketPath: string;
  /** Present once the session closed: the verdict of the automatic re-verify. */
  verified?: { ok: boolean; at: string; code: string; message: string };
}

export class InteractiveLoginError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code: string) {
    super(message);
    this.name = "InteractiveLoginError";
  }
}

/** Minimal socket surface, mirroring the one `SessionManager` attaches to. */
export interface LoginSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (message: { toString(): string }, isBinary?: boolean) => void): void;
  on(event: "close", listener: () => void): void;
}

export type VerifyCredentialRun =
  | { outcome: CredentialVerifyOutcome }
  | { refusal: CredentialProbeRefusal };

export interface InteractiveLoginDeps {
  store: Pick<TaskStore, "getCredential" | "createAuditEvent" | "updateCredential">;
  config: AppConfig;
  runner: Pick<AgentRunner, "startInteractiveLogin">;
  axCredentialDb?: PrismaClient;
  dockerCredentialProbeOwner?: ReturnType<typeof import("./runtime/docker/credential-reservation.ts").createDockerCredentialProbeOwner>;
  /** AX must confirm the remote writer stopped. Explicit abandonment may
   * discard only its independent login sandbox after confirmed deletion. */
  axConfirmStopped?: (resourceName: string, options?: { discardAuth?: boolean }) => Promise<void>;
  axLoginAgents?: readonly AuthConfigurableAgent[];
  /**
   * The same body `POST /api/credentials/:id/verify` runs, so a login's verdict
   * and a manual verify can never be produced by two drifting probe setups.
   */
  verify: (
    credential: AgentCredentialRecord,
    user: AuthenticatedGitLabUser,
    options: { auditDetail: "interactive_login"; axReservation?: Awaited<ReturnType<typeof acquireAxManualCredentialReservation>> },
  ) => Promise<VerifyCredentialRun>;
  /** Test seam. */
  readTokenFields?: typeof readCredentialTokenFields;
  /** Test seam: readability self-check of the credential directory. */
  readDirectory?: (dir: string, agent: AuthConfigurableAgent) => Promise<void>;
  /** Test seam: fingerprint of the credential files, compared across an abandoned login. */
  snapshotFiles?: typeof snapshotCredentialFiles;
  now?: () => number;
}

interface InteractiveLoginSession {
  id: string;
  credentialId: string;
  ownerGitlabUserId: number;
  disabledReason?: string;
  agent: AuthConfigurableAgent;
  containerName: string;
  storageDir: string;
  expiresAt: string;
  status: InteractiveLoginStatus;
  process?: InteractiveProcessHandle;
  launch?: Promise<InteractiveProcessHandle>;
  axReservation?: Awaited<ReturnType<typeof acquireAxManualCredentialReservation>>;
  /** Only a successful adapter reply confirms this exact login sandbox cleanup. */
  axLoginStopped?: boolean;
  launchAttempted?: boolean;
  socket?: LoginSocketLike;
  verified?: InteractiveLoginView["verified"];
  finished: boolean;
  /** Set when the credential itself went away (deleted/disabled) under the flow. */
  aborted?: boolean;
  /** Owner gave up: the container stops but no probe runs and no 验证失败 is recorded. */
  abandoned?: boolean;
  /** Credential files as they were before the CLI started, for the abandon check. */
  filesBefore?: string;
  /** Captured at start so every exit — including ones no request drives — can audit. */
  user: AuthenticatedGitLabUser;
  timers: NodeJS.Timeout[];
  redactor?: LoginOutputRedactor;
  onData?: (chunk: string) => void;
  /**
   * Redacted output produced so far, oldest first. The CLI starts before the
   * browser finishes its handshake, so the verification URL and the device code
   * — the only two things the user has to read — are routinely emitted while
   * `socket` is still undefined; without this they were dropped and the user got
   * a connected terminal with nothing to act on. Same for the reattach window.
   */
  backlog: string[];
  backlogBytes: number;
  /** Set once anything was dropped, so a replay can reset the terminal first. */
  backlogTrimmed?: boolean;
}

/**
 * Cap on the retained output. A login screen is a few hundred bytes; the cap is
 * there so a CLI that decides to stream progress bars for ten minutes cannot
 * grow a per-session buffer without bound. Overflow drops the oldest text,
 * because what the user still needs is always the tail.
 */
export const LOGIN_BACKLOG_MAX_BYTES = 64 * 1024;

/** SGR reset, sent ahead of a trimmed replay so a half escape cannot tint the screen. */
const TERMINAL_RESET = "\u001b[0m";

/**
 * Tail of `text` fitting in `maxBytes`, cut at a character boundary and — when
 * one is available in the kept part — at the next newline, so a replay does not
 * begin mid escape sequence.
 */
function tailWithinBytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;
  let tail = new TextDecoder("utf8").decode(buffer.subarray(buffer.byteLength - maxBytes));
  const newline = tail.indexOf("\n");
  if (newline >= 0 && newline < tail.length - 1) tail = tail.slice(newline + 1);
  return tail;
}

type AxManualReservationRow = Pick<Awaited<ReturnType<typeof acquireAxManualCredentialReservation>>, "key" | "token" | "taskId" | "attemptId">;

/** A `native-probe` binding on a manual reservation; `started` when its runtime was saved. */
function boundAxProbe(executionJson: unknown): { resourceName: string; started: boolean } | undefined {
  if (!executionJson || typeof executionJson !== "object") return undefined;
  const { kind, resourceName, checkpoint } = executionJson as { kind?: unknown; resourceName?: unknown; checkpoint?: unknown };
  if (kind !== "native-probe" || typeof resourceName !== "string") return undefined;
  return { resourceName, started: checkpoint !== undefined };
}

export class InteractiveLoginManager {
  /** Local double-click guard; AX also uses persistent cross-worker occupancy. */
  private readonly sessions = new Map<string, InteractiveLoginSession>();
  /**
   * Verdicts of sessions that already ended, kept briefly so the console can
   * still fetch one after the container stopped. Deliberately NOT the same map
   * as `sessions`: while a finished session stayed keyed there, every retry
   * inside the retention window answered 409 「已有正在进行的登录会话」 even
   * though nothing was running — which is exactly the state a failed login
   * leaves the user in.
   */
  private readonly recentVerdicts = new Map<string, InteractiveLoginView>();
  /** Owner of each retained verdict, so a stale one cannot leak to another user. */
  private readonly owners = new Map<string, number>();

  constructor(private readonly deps: InteractiveLoginDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  get(credentialId: string, ownerGitlabUserId: number): InteractiveLoginView | undefined {
    const session = this.sessions.get(credentialId);
    if (session) {
      return session.ownerGitlabUserId === ownerGitlabUserId ? viewOf(session) : undefined;
    }
    const recent = this.recentVerdicts.get(credentialId);
    return recent && this.owners.get(credentialId) === ownerGitlabUserId ? recent : undefined;
  }

  /**
   * Starts a login container.
   *
   * The placeholder goes into the map BEFORE the first await. `has()` followed
   * by awaits and a later `set()` is not mutual exclusion: a double-clicked
   * button puts two requests through the check on an empty map, both start a
   * container RW-mounting the same directory, and the second overwrites the
   * first in the map — leaving the first container with no handle, so neither
   * DELETE nor the expiry timer can ever stop it.
   */
  async start(
    credential: AgentCredentialRecord,
    user: AuthenticatedGitLabUser,
  ): Promise<InteractiveLoginView> {
    const agent = requireLoginableAgent(credential);
    if (this.deps.axCredentialDb && (!this.deps.axConfirmStopped ||
        (this.deps.axLoginAgents && !this.deps.axLoginAgents.includes(agent)))) {
      throw new InteractiveLoginError(503,
        "当前 AX 部署尚未支持凭证交互登录；请在本机完成 CLI 登录后，通过「登录产物 JSON」录入凭证",
        "runner_unavailable");
    }
    const existing = this.sessions.get(credential.id);
    if (existing?.ownerGitlabUserId === user.id && existing.agent === agent && existing.status === "closed" &&
        existing.axReservation && existing.verified?.code === "login_completion_unconfirmed") {
      return viewOf(existing);
    }
    if (existing) {
      throw new InteractiveLoginError(409, "该凭证已有正在进行的登录会话", "login_in_progress");
    }
    if (this.sessions.size >= MAX_CONCURRENT_INTERACTIVE_LOGINS) {
      throw new InteractiveLoginError(
        409,
        `本服务同时进行的登录会话已达上限（${MAX_CONCURRENT_INTERACTIVE_LOGINS}），请结束其中一个后重试`,
        "login_capacity_reached",
      );
    }
    // A fresh attempt supersedes the previous verdict rather than reading as
    // the result of this one.
    this.recentVerdicts.delete(credential.id);
    this.owners.delete(credential.id);
    const { config, runner, dockerCredentialProbeOwner } = this.deps;
    const reserveDockerLogin = !this.deps.axCredentialDb && agent === "codex" ? dockerCredentialProbeOwner : undefined;
    const timeoutMs = config.interactiveLoginTimeoutMs ?? DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS;
    const storageDir = credential.storageDir ?? credential.id;
    const sessionId = randomSessionId();
    const session: InteractiveLoginSession = {
      id: sessionId,
      credentialId: credential.id,
      ownerGitlabUserId: credential.ownerGitlabUserId,
      disabledReason: credential.disabledReason,
      agent,
      containerName: `ci-agent-login-${sanitize(credential.id)}-${sessionId.slice(0, 8)}`,
      storageDir,
      expiresAt: new Date(this.now() + timeoutMs).toISOString(),
      status: "starting",
      finished: false,
      user,
      timers: [],
      backlog: [],
      backlogBytes: 0,
    };
    this.sessions.set(credential.id, session);
    try {
      const hostDir = credentialHostDir(config, storageDir);
      if (!hostDir) {
        throw new InteractiveLoginError(
          503,
          "本部署未配置 CREDENTIALS_ROOT_HOST，无法启动登录容器",
          "credentials_root_host_unset",
        );
      }
      if (this.deps.axCredentialDb) {
        const { axNativeCredentialKey, acquireAxManualCredentialReservation } = await import("./runtime/ax/credentials/ax-credential-reservation.ts");
        session.axReservation = await acquireAxManualCredentialReservation(this.deps.axCredentialDb,
          axNativeCredentialKey(agent, credential.id), `manual-login:${session.containerName}`);
      }
      const snapshot = async (requiresCurrentCredential: boolean) => {
        session.filesBefore = await (this.deps.snapshotFiles ?? snapshotCredentialFiles)(credentialServerDir(config, storageDir), agent);
        if (requiresCurrentCredential) {
          const fresh = await this.deps.store.getCredential(credential.id);
          if (!fresh || fresh.disabledReason !== credential.disabledReason || fresh.agent !== agent || fresh.method !== "oauth" ||
              fresh.ownerGitlabUserId !== credential.ownerGitlabUserId || (fresh.storageDir ?? fresh.id) !== storageDir) {
            throw new InteractiveLoginError(409, "凭证在登录启动期间已被删除或停用", "credential_unavailable");
          }
        }
        if (session.finished || this.sessions.get(credential.id) !== session) {
          throw new InteractiveLoginError(409, "登录启动已取消", "credential_unavailable");
        }
      };
      if (!reserveDockerLogin) await snapshot(Boolean(session.axReservation));
      session.launchAttempted = true;
      session.launch = Promise.resolve(runner.startInteractiveLogin({
        containerName: session.containerName,
        agent,
        runnerImage: runnerImageForAgent(config, agent),
        command: loginCommandFor(agent, config),
        env: interactiveLoginEnv(agent, config),
        volumeMounts: interactiveLoginMounts(agent, hostDir, config),
        ...(config.runnerDockerNetwork ? { dockerNetwork: config.runnerDockerNetwork } : {}),
        labels: {
          [INTERACTIVE_LOGIN_PURPOSE_LABEL]: reserveDockerLogin ? "reserved-interactive-login" : INTERACTIVE_LOGIN_PURPOSE,
          [INTERACTIVE_LOGIN_CREDENTIAL_LABEL]: credential.id,
        },
        ...(reserveDockerLogin ? { reserveDisposableCredential: async (attemptId: string, engineId: string) => {
          const ownership = await reserveDockerLogin({ credentialId: credential.id, taskId: session.containerName, attemptId, engineId }, timeoutMs);
          try {
            await snapshot(true);
            return ownership;
          } catch (error) {
            await ownership.releaseUnbound();
            throw error;
          }
        } } : {}),
      }));
      session.process = await session.launch;
      if (session.finished) throw new InteractiveLoginError(409, "登录启动已取消", "credential_unavailable");
      session.status = "running";
      // Awaited so the returned view — and therefore the console's handshake —
      // never precedes the first literal sample.
      await this.wireProcess(session);
      session.process.resumeOutput?.();
      this.arm(session, setTimeout(() => void this.finish(session), timeoutMs));
      this.arm(
        session,
        setInterval(() => void this.resampleLiterals(session), LITERAL_RESAMPLE_MS),
      );
      return viewOf(session);
    } catch (error) {
      if (session.axReservation) {
        session.finished = true;
        // Before launch, this exact caller can prove no process request was issued.
        // A thrown launch may have reached the remote service: keep its durable name.
        if (!session.launchAttempted) await this.releaseAxReservation(session).catch(() => undefined);
        // The adapter failed on local reads before any checkpoint or remote
        // call, so there is no sandbox or process to stop.
        else if (!session.process && error && typeof error === "object" && "axLoginUnstarted" in error && error.axLoginUnstarted === true) {
          await this.releaseAxReservation(session).catch(() => undefined);
        } else {
          await session.process?.terminate().catch(() => undefined);
          // The remote adapter can prove a prepared launch never started, or
          // confirm the exact process exit. Uncertain launch replies still fail
          // this check and retain their durable occupancy.
          if (session.process || (error && typeof error === "object" && "axLoginPrepared" in error && error.axLoginPrepared === true)) {
            await this.deps.axConfirmStopped!(session.containerName)
              .then(() => session.axReservation ? this.releaseAxReservation(session) : undefined)
              .catch(() => undefined);
          }
        }
      }
      // The placeholder must not outlive a failed start, or the credential is
      // wedged at 409 until the process restarts. Only our own placeholder,
      // though: an abort may already have replaced or removed it.
      if (this.sessions.get(credential.id) === session) this.sessions.delete(credential.id);
      if (this.deps.axCredentialDb && error && typeof error === "object" && "axLoginPrepared" in error && error.axLoginPrepared === true) {
        throw new InteractiveLoginError(503,
          "AX 登录沙箱暂不可用，凭证已保留；请稍后重试交互登录", "runner_unavailable");
      }
      throw error;
    }
  }

  /**
   * Owner-initiated stop. Returns false when there was nothing to stop.
   *
   * `abandon` is the 「放弃登录」 button: the owner never completed the CLI flow
   * (device code not entered, wrong account, hung terminal), so re-probing
   * would only stamp a 验证失败 onto a credential whose files never changed.
   * The container is still torn down the same way.
   */
  async stop(
    credentialId: string,
    user: AuthenticatedGitLabUser,
    options: { abandon?: boolean } = {},
  ): Promise<boolean> {
    const session = this.sessions.get(credentialId);
    if (!session || session.ownerGitlabUserId !== user.id) return false;
    if (session.finished) {
      if (!options.abandon || session.status !== "closed" || !session.axReservation ||
          session.verified?.code !== "login_completion_unconfirmed") return false;
      // Clear the verdict before yielding so a second abandon cannot enter cleanup.
      session.verified = undefined;
      session.finished = false;
    }
    if (options.abandon) session.abandoned = true;
    await this.finish(session);
    return true;
  }

  /**
   * Stops the login for a credential that just went away or was disabled, with
   * no caller identity to check against.
   *
   * Deleting the row (or the owner sweep disabling it) does nothing to a
   * running container: it keeps the RW bind mount of a directory that has since
   * been `rm -rf`'d, and the CLI goes on writing auth files into a ghost inode
   * for the rest of the timeout. So every writer of `disabledReason` and every
   * delete path calls this.
   */
  async abort(credentialId: string): Promise<boolean> {
    const session = this.sessions.get(credentialId);
    if (!session || session.finished) return false;
    session.aborted = true;
    await this.finish(session);
    return true;
  }

  /**
   * Binds a websocket to a live session. The owner is re-checked here rather
   * than trusted from creation time: the row's owner can change between the
   * POST and the handshake, and this socket carries the credential's plaintext
   * login flow.
   */
  async attach(
    credentialId: string,
    user: AuthenticatedGitLabUser,
    socket: LoginSocketLike,
  ): Promise<void> {
    const session = this.sessions.get(credentialId);
    if (!session || session.finished || !session.process) {
      socket.close(4404, "No active login session");
      return;
    }
    if (session.ownerGitlabUserId !== user.id) {
      socket.close(4403, "Login session belongs to another user");
      return;
    }
    const credential = await this.deps.store.getCredential(credentialId);
    if (!credential) {
      socket.close(4404, "No active login session");
      return;
    }
    if (credential.ownerGitlabUserId !== user.id) {
      socket.close(4403, "Login session belongs to another user");
      return;
    }
    // Re-read rather than trust the start-time check: the owner sweep can
    // disable the row between the POST and the handshake, and a credential the
    // deployment just judged unusable must not gain a terminal that writes to
    // its directory.
    if (credential.disabledReason !== session.disabledReason) {
      void this.abort(credentialId);
      socket.close(4409, "Credential disabled");
      return;
    }
    if (session.socket) {
      // One terminal per flow: a second viewer of a device-flow screen has no
      // use case and doubles the surface the redactor has to cover.
      socket.close(4409, "Login session already attached");
      return;
    }
    session.socket = socket;
    // Replay before the first live chunk can reach this socket. The backlog is
    // kept rather than drained: a reattach within the grace window is the same
    // terminal being re-opened, and it needs the whole screen, not the part
    // that happened to arrive while it was gone.
    //
    // A trimmed backlog starts at a byte boundary that has nothing to do with
    // the terminal's state, so the first text can carry half an escape
    // sequence; the reset keeps that from tinting the rest of the screen.
    if (session.backlogTrimmed) socket.send(TERMINAL_RESET);
    for (const chunk of session.backlog) socket.send(chunk);
    const process = session.process;
    socket.on("message", (message, isBinary) => process.write(
      isBinary && Buffer.isBuffer(message) ? message : message.toString(),
    ));
    socket.on("close", () => {
      if (session.socket !== socket) return;
      session.socket = undefined;
      if (session.finished) return;
      this.arm(
        session,
        setTimeout(() => {
          if (!session.socket) void this.finish(session);
        }, SOCKET_REATTACH_GRACE_MS),
      );
    });
    process.resumeOutput?.();
  }

  /** Stops every live session. Used by tests and by the existing fatal-error path. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map(async (session) => {
      // finish may be verifying under this same reservation. Shutdown must not
      // release it beneath that still-running writer.
      if (session.axReservation && session.finished) return;
      for (const timer of session.timers) clearTimeout(timer as NodeJS.Timeout);
      session.timers = [];
      session.finished = true;
      // A launch still in flight owns its process only once it resolves; the
      // start path no longer terminates it, so take ownership here (as finish does).
      if (!session.process && session.launch) session.process = await session.launch.catch(() => undefined);
      await session.process?.terminate().catch(() => undefined);
      if (session.axReservation) {
        try {
          if (session.launchAttempted) await this.deps.axConfirmStopped!(session.containerName);
          await this.releaseAxReservation(session);
        } catch { /* Preserve durable occupancy if stop or release was unconfirmed. */ }
      }
      this.sessions.delete(session.credentialId);
    }));
  }

  private arm(session: InteractiveLoginSession, timer: NodeJS.Timeout): void {
    timer.unref?.();
    session.timers.push(timer);
  }

  private wireProcess(session: InteractiveLoginSession): Promise<void> {
    const process = session.process;
    if (!process) return Promise.resolve();
    const redactor = createLoginOutputRedactor();
    session.redactor = redactor;
    // The first literal sample is awaited before anything is forwarded OR
    // retained: until it lands only `LOGIN_TOKEN_PATTERNS` apply, and a
    // credential string of some other shape printed early would otherwise
    // reach the backlog in clear text and be replayed on attach. Chunks that
    // arrive meanwhile are held raw rather than dropped — the handler is
    // attached now, not after the await, so no early output is lost.
    let sampled = false;
    const pending: string[] = [];
    const forward = (chunk: string) => {
      const safe = redactor.push(chunk);
      if (safe) this.emit(session, safe);
    };
    const sampling = this.resampleLiterals(session).then(() => {
      sampled = true;
      for (const chunk of pending.splice(0)) forward(chunk);
    });
    const onData = (chunk: string) => {
      if (!sampled) {
        pending.push(chunk);
        return;
      }
      forward(chunk);
    };
    session.onData = onData;
    process.on("data", onData);
    process.on("close", () => {
      void sampling.then(() => {
        const trailing = redactor.flush();
        if (trailing) this.emit(session, trailing);
        void this.finish(session);
      });
    });
    return sampling;
  }

  /**
   * Retains the (already redacted) chunk for replay and forwards it if a
   * terminal is attached. Only redacted text is ever retained — the buffer must
   * not become a place a token outlives the redactor.
   */
  private emit(session: InteractiveLoginSession, safe: string): void {
    session.backlog.push(safe);
    session.backlogBytes += Buffer.byteLength(safe);
    while (session.backlogBytes > LOGIN_BACKLOG_MAX_BYTES && session.backlog.length > 1) {
      session.backlogBytes -= Buffer.byteLength(session.backlog.shift()!);
      session.backlogTrimmed = true;
    }
    // A single chunk can exceed the cap on its own (one huge stack trace, or a
    // docker read that coalesced many writes), and the loop above cannot drop
    // it without emptying the backlog. Keep its tail instead, so the retained
    // bytes stay bounded no matter how the stream is chunked.
    if (session.backlogBytes > LOGIN_BACKLOG_MAX_BYTES) {
      const only = session.backlog[0]!;
      const trimmed = tailWithinBytes(only, LOGIN_BACKLOG_MAX_BYTES);
      session.backlog[0] = trimmed;
      session.backlogBytes = Buffer.byteLength(trimmed);
      session.backlogTrimmed = true;
    }
    session.socket?.send(safe);
  }

  private async resampleLiterals(session: InteractiveLoginSession): Promise<void> {
    if (!session.redactor || session.finished) return;
    const read = this.deps.readTokenFields ?? readCredentialTokenFields;
    try {
      session.redactor.setLiterals(
        await read(credentialServerDir(this.deps.config, session.storageDir), session.agent),
      );
    } catch {
      // A directory the server cannot read yields no literals; the pattern
      // fallback still applies and `finish` reports the permission problem.
    }
  }

  /**
   * The single exit. Reached from four directions — user DELETE, socket gone
   * past the grace window, expiry, container exit — so it must be idempotent:
   * a container that exits *because* the expiry stopped it would otherwise
   * write a second audit row.
   */
  private async finish(session: InteractiveLoginSession): Promise<void> {
    if (session.finished) return;
    session.finished = true;
    for (const timer of session.timers) clearTimeout(timer as NodeJS.Timeout);
    session.timers = [];
    if (session.process && session.onData) session.process.off("data", session.onData);
    if (!session.process && session.launch) session.process = await session.launch.catch(() => undefined);
    await session.process?.terminate().catch(() => undefined);
    if (session.axReservation) {
      try {
        if (session.launchAttempted && !session.axLoginStopped) {
          if (session.abandoned || session.aborted) await this.deps.axConfirmStopped!(session.containerName, { discardAuth: true });
          else await this.deps.axConfirmStopped!(session.containerName);
          session.axLoginStopped = true;
        }
        session.verified = await this.verdictFor(session);
        await this.releaseAxReservation(session);
      } catch {
        session.verified = { ok: false, at: new Date(this.now()).toISOString(), code: "login_completion_unconfirmed",
          message: "登录结束尚未确认，凭证占用已保留；请管理员确认远程进程与写入者停止后处理" };
      }
    } else if (session.process?.confirmCredentialStopped) {
      try {
        await session.process.confirmCredentialStopped();
        session.verified = await this.verdictFor(session);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "credential_in_use") {
          session.verified = { ok: false, at: new Date(this.now()).toISOString(), code: "credential_in_use",
            message: "登录容器已停止；凭证正在使用，请稍后手动验证" };
        } else {
          session.verified = { ok: false, at: new Date(this.now()).toISOString(), code: "login_completion_unconfirmed",
            message: "无法确认登录和验证已结束，请稍后重试" };
        }
      }
    } else session.verified = await this.verdictFor(session);
    session.status = "closed";
    session.socket?.close(1000, "Login session closed");
    session.socket = undefined;
    // Retain an unconfirmed AX login so its owner can explicitly abandon it;
    // releasing the UI handle cannot prove that the remote writer stopped.
    if (!session.axReservation && this.sessions.get(session.credentialId) === session) {
      this.sessions.delete(session.credentialId);
    }
    const view = viewOf(session);
    this.recentVerdicts.set(session.credentialId, view);
    this.owners.set(session.credentialId, session.ownerGitlabUserId);
    const retention = setTimeout(() => {
      if (this.recentVerdicts.get(session.credentialId) === view) {
        this.recentVerdicts.delete(session.credentialId);
        this.owners.delete(session.credentialId);
      }
    }, CLOSED_SESSION_RETENTION_MS);
    retention.unref?.();
  }

  /**
   * A server restart (or a rolling deploy) loses the memory-only session, but
   * its durable AX login reservation keeps the credential at 409 forever. No
   * live login outlives AX preparation plus its own expiry, so an older
   * reservation that no session of this process holds is an orphan: its exact
   * login sandbox is deleted (its unconfirmed auth discarded) and the
   * reservation released. Younger ones may belong to another replica.
   */
  async reclaimOrphanedAxLogins(): Promise<number> {
    const db = this.deps.axCredentialDb;
    if (!db || !this.deps.axConfirmStopped) return 0;
    const config = this.deps.config;
    const maxAgeMs = (config.ax?.timeoutMs ?? 0) + (config.interactiveLoginTimeoutMs ?? DEFAULT_INTERACTIVE_LOGIN_TIMEOUT_MS) + ORPHANED_AX_LOGIN_GRACE_MS;
    const held = new Set([...this.sessions.values()].map(session => session.axReservation?.key).filter(Boolean));
    const select = { key: true, token: true, taskId: true, attemptId: true, executionJson: true } as const;
    const createdAt = { lt: new Date(this.now() - maxAgeMs) };
    // A standalone verification probe whose stop or completion could not be
    // confirmed keeps its `manual-probe:` row; nothing else ever retries it.
    // No live probe outlives AX preparation plus its 60s run, far below the cutoff.
    const probes = (await db.axCredentialReservation.findMany({ where: { backend: "ax", taskId: { startsWith: "manual-probe:" }, attemptId: "manual",
      createdAt }, select })).filter(row => row.taskId.startsWith("manual-probe:"));
    const logins = (await db.axCredentialReservation.findMany({ where: { backend: "ax", taskId: { startsWith: "manual-login:" }, attemptId: "manual",
      createdAt }, select })).filter(row => row.taskId.startsWith("manual-login:"));
    const { releaseAxManualCredentialReservation } = await import("./runtime/ax/credentials/ax-credential-reservation.ts");
    let reclaimed = 0;
    const failures: unknown[] = [];
    // One row that cannot be confirmed must not starve the others: each row is
    // settled on its own and every failure is reported once all were tried.
    for (const row of [...logins, ...probes]) {
      if (held.has(row.key)) continue;
      try {
        const probe = boundAxProbe(row.executionJson);
        // A login's post-login verification probe binds the login row; that
        // login sandbox was already confirmed stopped before verification ran.
        if (probe) await this.settleBoundAxProbe(row, probe);
        // The binding is persisted before any remote call; none means no sandbox.
        else if (row.executionJson !== null && row.taskId.startsWith("manual-login:")) {
          await this.deps.axConfirmStopped(row.taskId.slice("manual-login:".length), { discardAuth: true });
        }
        await releaseAxManualCredentialReservation(db, row);
        reclaimed++;
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, failures.map(error => error instanceof Error ? error.message : String(error)).join("; "));
    }
    return reclaimed;
  }

  /** Confirms a bound probe stopped, then clears its binding. A binding without
   * a saved runtime never reached a remote call (or was already confirmed and
   * deleted), so only its completion remains. */
  private async settleBoundAxProbe(row: AxManualReservationRow, probe: { resourceName: string; started: boolean }): Promise<void> {
    if (probe.started) await this.deps.axConfirmStopped!(probe.resourceName);
    const { completeAxManualProbe } = await import("./runtime/ax/credentials/ax-credential-reservation.ts");
    await completeAxManualProbe(this.deps.axCredentialDb!, row, probe.resourceName);
  }

  private async releaseAxReservation(session: InteractiveLoginSession): Promise<void> {
    const { releaseAxManualCredentialReservation } = await import("./runtime/ax/credentials/ax-credential-reservation.ts");
    const reservation = session.axReservation!;
    // The post-login verification binds a probe to this same row; if its end
    // was unconfirmed the row still carries it and release would never match.
    const saved = await this.deps.axCredentialDb!.axCredentialReservation.findUnique({
      where: { backend: "ax", key: reservation.key }, select: { token: true, executionJson: true },
    });
    const probe = saved?.token === reservation.token ? boundAxProbe(saved.executionJson) : undefined;
    if (probe) await this.settleBoundAxProbe(reservation, probe);
    try {
      await releaseAxManualCredentialReservation(this.deps.axCredentialDb!, reservation);
    } catch (error) {
      if (!session.axLoginStopped) throw error;
      // A lost delete reply is complete only when the whole key is absent;
      // an existing or replacement reservation still blocks this cleanup.
      const current = await this.deps.axCredentialDb!.axCredentialReservation.findUnique({
        where: { key: reservation.key }, select: { token: true },
      });
      if (current) throw error;
    }
    session.axReservation = undefined;
  }

  private async verdictFor(
    session: InteractiveLoginSession,
  ): Promise<InteractiveLoginView["verified"]> {
    const user = session.user;
    const { config, store } = this.deps;
    const at = new Date(this.now()).toISOString();
    const credential = await this.deps.store.getCredential(session.credentialId);
    if (session.abandoned && credential && credential.disabledReason === session.disabledReason
      && credential.ownerGitlabUserId === session.ownerGitlabUserId && credential.agent === session.agent
      && credential.method === "oauth" && (credential.storageDir ?? credential.id) === session.storageDir) {
      // The CLI writes straight into the mounted directory, so "abandon" cannot
      // roll anything back. What it can do is tell the truth: if the files are
      // as they were, nothing happened; if the CLI already rewrote them, the
      // old 验证通过 no longer describes what is on disk and must not survive
      // to pick this directory for a task.
      const filesAfter = await (this.deps.snapshotFiles ?? snapshotCredentialFiles)(
        credentialServerDir(config, session.storageDir),
        session.agent,
      ).catch(() => undefined);
      if (filesAfter !== undefined && filesAfter === session.filesBefore) {
        return {
          ok: false,
          at,
          code: "login_abandoned",
          message: "已放弃本次登录，凭证文件未变更；如需重试请再次点「交互登录」",
        };
      }
      const updated = await store.updateCredential(credential.id,
        { verifiedOk: null, verifiedAt: null, verificationCode: null }, credential);
      if (!updated) {
        return {
          ok: false,
          at,
          code: "credential_unavailable",
          message: "登录已中止：该凭证已被删除或停用",
        };
      }
      await store.createAuditEvent({
        actor: actorIdentityFromOAuth(user, config.gitlabUrl),
        action: "credential_verify",
        source: "console",
        result: `${credential.method}:login_abandoned_changed:interactive_login`,
        projectId: 0,
        credentialId: credential.id,
      }).catch(() => undefined);
      return {
        ok: false,
        at,
        code: "login_abandoned_changed",
        message: "已放弃本次登录，但登录工具已改写了凭证文件，原验证状态已清除；请点「验证」确认，或重新登录",
      };
    }
    if (session.aborted || !credential || credential.disabledReason !== session.disabledReason
      || credential.ownerGitlabUserId !== session.ownerGitlabUserId || credential.agent !== session.agent
      || credential.method !== "oauth" || (credential.storageDir ?? credential.id) !== session.storageDir) {
      // No probe: there is nothing left to verify, and a 「验证失败」 here would
      // read as "your account is bad" for a credential the operator removed.
      // Still a verdict rather than `undefined`, so a console that polls after
      // its terminal dropped learns why instead of spinning.
      return {
        ok: false,
        at,
        code: "credential_unavailable",
        message: "登录已中止：该凭证已被删除或停用",
      };
    }
    const readDirectory = this.deps.readDirectory ?? assertCredentialDirReadable;
    try {
      await readDirectory(credentialServerDir(config, session.storageDir), session.agent);
    } catch {
      // Not a probe failure: the CLI may well have logged in successfully, and
      // recording 验证失败 would point the owner at their account instead of at
      // the file mode the container wrote. The probe is not run at all.
      await store.createAuditEvent({
        actor: actorIdentityFromOAuth(user, config.gitlabUrl),
        action: "credential_verify",
        source: "console",
        result: `${credential.method}:credential_dir_unreadable:interactive_login`,
        projectId: 0,
        credentialId: credential.id,
      }).catch(() => undefined);
      return {
        ok: false,
        at,
        code: "credential_dir_unreadable",
        message: "登录已完成，但服务端无法读取写入的凭证文件，请检查 CREDENTIALS_ROOT 目录与文件权限（容器内写入的属主可能与服务进程不同）",
      };
    }
    const run = await this.deps.verify(credential, user, { auditDetail: "interactive_login",
      ...(session.axReservation ? { axReservation: session.axReservation } : {}) });
    if ("refusal" in run) {
      return { ok: false, at, code: run.refusal, message: "登录已结束，但本次无法自动验证该凭证" };
    }
    return run.outcome.verified;
  }
}

function viewOf(session: InteractiveLoginSession): InteractiveLoginView {
  return {
    sessionId: session.id,
    credentialId: session.credentialId,
    agent: session.agent,
    status: session.status,
    expiresAt: session.expiresAt,
    websocketPath: interactiveLoginWebsocketPath(session.credentialId),
    ...(session.verified ? { verified: session.verified } : {}),
  };
}

export function interactiveLoginWebsocketPath(credentialId: string): string {
  return `/api/credentials/${encodeURIComponent(credentialId)}/interactive-login/session`;
}

/**
 * Why a login handshake is refused before it reaches a session, or undefined
 * when it may proceed. Split out from the route so the close codes are
 * assertable: `inject` cannot perform a real upgrade, and these two are the
 * ones a deployment answers on its own configuration rather than on session
 * state.
 *
 * `4503` rather than `4403` for a deployment without OAuth: it is the same
 * cause as the HTTP `503 oauth_required`, and answering one question two
 * different ways across the two transports only lengthens the triage.
 */
export function interactiveLoginHandshakeRefusal(input: {
  oauthEnabled: boolean;
  authenticated: boolean;
}): { code: number; reason: string } | undefined {
  if (!input.oauthEnabled) return { code: 4503, reason: "oauth_required" };
  if (!input.authenticated) return { code: 4403, reason: "GitLab authentication required" };
  return undefined;
}

/**
 * Only an OAuth credential of a known agent can be logged in interactively: an
 * API key is pasted, and a copilot row has no agent directory to log into.
 */
export function requireLoginableAgent(credential: AgentCredentialRecord): AuthConfigurableAgent {
  if (credential.disabledReason !== undefined && credential.disabledReason !== AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC) {
    throw new InteractiveLoginError(409, "该凭证已被禁用", "credential_disabled");
  }
  if (credential.method !== "oauth" || credential.agent === undefined) {
    throw new InteractiveLoginError(400, "只有 OAuth 凭证支持交互登录", "method_not_supported");
  }
  return credential.agent as AuthConfigurableAgent;
}

/**
 * Throws when the server process cannot read what the container wrote. Only
 * files that exist are opened — a flow the user abandoned leaves none, and
 * that is the probe's verdict to give, not a permission error.
 */
async function assertCredentialDirReadable(dir: string, agent: AuthConfigurableAgent): Promise<void> {
  await readdir(dir);
  for (const file of credentialFilesFor(agent)) {
    try {
      await readFile(path.join(dir, file));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") throw error;
    }
  }
}

/**
 * Cheap fingerprint of the credential files: size + mtime per expected file,
 * missing files included as such. Enough to tell "the CLI wrote something"
 * from "nothing happened" without reading plaintext into the process.
 */
export async function snapshotCredentialFiles(dir: string, agent: AuthConfigurableAgent): Promise<string> {
  const parts: string[] = [];
  for (const file of credentialFilesFor(agent)) {
    try {
      const info = await stat(path.join(dir, file));
      parts.push(`${file}:${info.size}:${info.mtimeMs}`);
    } catch {
      parts.push(`${file}:-`);
    }
  }
  return parts.join("|");
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 48) || "cred";
}

function randomSessionId(): string {
  return Math.random().toString(36).slice(2).padEnd(12, "0") + Date.now().toString(36);
}

/* ---- output redaction --------------------------------------------------- */

const PLACEHOLDER = "[REDACTED]";

/**
 * Shapes worth hiding even before the literal lands on disk.
 *
 * Deliberately NOT matching a device-flow user code (`WXYZ-ABCD`) or a
 * verification URL: those are what the user has to read off the terminal, and
 * redacting them would leave a screen of `[REDACTED]` and a feature that
 * cannot be used at all.
 */
const LOGIN_TOKEN_PATTERNS: readonly RegExp[] = [
  /eyJ[A-Za-z0-9_-]{10,}/g,
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
];

/**
 * Upper bound on how much trailing text is held back so a token split across
 * two docker stdout chunks is still matched as one string.
 */
const TAIL_BUFFER_BYTES = 256;

/** Hard cap so a stream with neither newlines nor separators cannot stall. */
const MAX_HELD_BYTES = TAIL_BUFFER_BYTES * 8;

/** Characters a token can be made of; the cut point never splits a run of them. */
const TOKEN_CHAR = /[A-Za-z0-9_.:@/+=-]/;

export interface LoginOutputRedactor {
  /** Feeds a chunk in, returns the part that is safe to forward now. */
  push(chunk: string): string;
  /** Forwards whatever is still held, redacted. Call once at end of stream. */
  flush(): string;
  /** Replaces the exact token values sampled from the credential directory. */
  setLiterals(literals: readonly string[]): void;
}

/**
 * Stateful because per-chunk replacement is not enough: docker splits stdout
 * at arbitrary byte boundaries, and a JWT cut in half matches no pattern, so
 * both halves would reach the terminal verbatim. Text is therefore held back
 * up to the next safe boundary — a newline (tokens do not span lines) or a
 * point that does not sit inside a run of token characters.
 */
export function createLoginOutputRedactor(literals: readonly string[] = []): LoginOutputRedactor {
  let held = "";
  let ordered: string[] = orderLiterals(literals);

  const redact = (text: string): string => {
    let result = text;
    for (const literal of ordered) {
      if (result.includes(literal)) result = result.replaceAll(literal, PLACEHOLDER);
    }
    for (const pattern of LOGIN_TOKEN_PATTERNS) {
      result = result.replace(pattern, PLACEHOLDER);
    }
    return result;
  };

  return {
    setLiterals(next) {
      ordered = orderLiterals(next);
    },
    push(chunk) {
      if (!chunk) return "";
      // Held text stays RAW. Redacting on the way in would turn the leading
      // half of a token split across two chunks into a placeholder, and the
      // trailing half — arriving with no recognizable prefix — would then match
      // nothing and reach the terminal verbatim. Joining first, redacting only
      // what leaves, is what closes that.
      const buffer = held + chunk;
      // Where the buffer may be cut with no boundary evidence at all: far
      // enough back that a token straddling the chunk edge is still held, and
      // never inside a run of token characters.
      const safeCut = retreatOutOfToken(buffer, buffer.length - TAIL_BUFFER_BYTES);
      // A newline is the one piece of positive evidence that outranks that
      // window. It is not a token character, so no secret spans it and nothing
      // before the LAST one can straddle the chunk edge. Without this the
      // terminal would stay blank until 256 bytes had accumulated — and the
      // device code the user has to read is usually the last short line.
      const newline = buffer.lastIndexOf("\n");
      let cut = Math.max(safeCut, newline + 1);
      // Backstop for a stream offering neither: hold rather than guess, but do
      // not grow without bound.
      if (cut <= 0 && buffer.length > MAX_HELD_BYTES * 2) {
        cut = buffer.length;
      }
      if (cut <= 0) {
        held = buffer;
        return "";
      }
      held = buffer.slice(cut);
      return redact(buffer.slice(0, cut));
    },
    flush() {
      const rest = redact(held);
      held = "";
      return rest;
    },
  };
}

/** Longest first, so a token that is a prefix of another cannot leave a tail exposed. */
function orderLiterals(literals: readonly string[]): string[] {
  return [...new Set(literals.filter((value) => value.length >= 12))]
    .sort((left, right) => right.length - left.length);
}

/**
 * Walks `index` back until it no longer sits inside a run of token characters,
 * so a cut there can never split a secret across two forwarded chunks. Returns
 * 0 when the entire prefix is one such run.
 */
function retreatOutOfToken(buffer: string, index: number): number {
  let cut = Math.min(index, buffer.length);
  while (cut > 0 && TOKEN_CHAR.test(buffer[cut - 1] ?? "")) cut -= 1;
  return Math.max(cut, 0);
}
