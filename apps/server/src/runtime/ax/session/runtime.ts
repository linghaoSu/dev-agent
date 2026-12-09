import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { RunnerExecutionCheckpoint } from "@ci-agent/shared";
import { validateAxWorkerOptIn, isNonZeroAxUuid, validateAxTaskRef, type AxTask, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { assertRunnerExecutionCheckpoint, sessionExpiryAudit, type CheckpointRunnerExecutionInput } from "../../../store.ts";
import type { AxBorrowedRetirement } from "./borrowed-retirement.ts";
import type { AxSessionNativeObservation } from "./types.ts";
import { MAX_AX_SESSION_GIT_FINGERPRINTS, readAxGitFingerprints, type AxGitFingerprint } from "./git-redaction.ts";
import { assertAxSessionTerminalState, assertAxSessionTerminalTransition, type AxSessionTerminalState } from "./terminal-state.ts";

export const AX_SESSION_CLEANUP_FAILURE_STAGES = ["quiescence-before:listing", "quiescence-before:records", "quiescence-before:native-pid",
  "quiescence-before:init", "quiescence-before:maintenance", "quiescence-before:systems", "quiescence-before:stable-listing"] as const;
export const MAX_AX_SESSION_CLEANUP_ATTEMPTS = 8;
export interface AxSessionCleanupFailedAttempt {
  state: "failed";
  commandHash: string; processId: string; osPid: number; exitCode: 75;
  stage: typeof AX_SESSION_CLEANUP_FAILURE_STAGES[number];
  stderrHash: string; stderrBytes: number; exportFilesAbsent: true;
}
export interface AxSessionCleanupMissingAttempt {
  state: "missing";
  commandHash: string; processId: string; rpcCode: 5; exportFilesAbsent: true;
}
export type AxSessionCleanupAttempt = AxSessionCleanupFailedAttempt | AxSessionCleanupMissingAttempt;

export interface AxSessionCleanupRecovery {
  version: 1;
  taskId: string; sessionId: string; gitlabUserId: number;
  savedNativeProcessId: string;
  nativeObservation: AxSessionNativeObservation;
  commandHash: string;
  phase: "export-starting" | "export-running" | "confirmed";
  processId?: string;
  manifestHash?: string;
  proofHash?: string;
  /** Missing is an observation, not an exit receipt. Append only on a source upgrade. */
  maintenanceAttempts?: AxSessionCleanupAttempt[];
}
export interface AxCredentialGuestCheckpoint {
  task: AxTaskRef;
  template: AxTaskRef & { uid: string };
  image: string;
  phase: "planned" | "creating" | "bound" | "ready";
  generation?: AxSandboxTaskGeneration;
  actorUid?: string;
  appServer?: RunnerExecutionCheckpoint;
  neverCreated?: true;
  retirement?: AxBorrowedRetirement;
}

export type AxSessionCheckpoint = RunnerExecutionCheckpoint & {
  credentialGuest?: AxCredentialGuestCheckpoint;
  /** No destination sandbox RPC has been issued. Safe to reclaim and re-plan. */
  sourceReadPending?: true;
  sourceCleanupHash?: string;
  /** Only set by closed Session cleanup after observing the exact dedicated sandbox. */
  workspaceDeleteIntent?: true;
  stagedSourceHistory?: import("./types.ts").AxStagedSourceHistory;
  /** Closed Claude Copilot session with a confirmed Guest exit and no durable stdout/stderr tail. */
  cleanupExitProof?: "claude-copilot-guest";
  /** Saved by the server before native provisioning; absent only in legacy records. */
  sandboxImage?: string;
  /** Fixed before native creation; absent retains legacy empty placement. */
  sandboxWorkerOptIn?: string;
  /** The AX Control generation returned when this Session first started its Workspace. */
  sandboxTaskGeneration?: AxSandboxTaskGeneration;
  /** Approved source template and the exact native Actor acknowledged for this Session Workspace. */
  borrowedWorkspace?: { template: AxTaskRef & { uid: string }; createIntent?: true; actorUid?: string;
    neverCreated?: true; retirement?: AxBorrowedRetirement };
  /** Immutable native birth, plus a one-shot resize intent. Unknown work fences input. */
  terminalPty?: AxSessionTerminalState;
  cleanupRecovery?: AxSessionCleanupRecovery;
};

type AxSandboxTaskGeneration = { id: string; created: { seconds: string; nanos: number } };

function validSandboxTaskGeneration(value: AxSandboxTaskGeneration): boolean {
  return typeof value?.id === "string" && value.id.length > 0 && value.id.length <= 128 &&
    typeof value.created?.seconds === "string" && /^[1-9][0-9]{0,11}$/.test(value.created.seconds) &&
    Number.isInteger(value.created.nanos) && value.created.nanos >= 0 && value.created.nanos < 1_000_000_000;
}

export function axSandboxTaskGeneration(task?: AxTask): AxSandboxTaskGeneration | undefined {
  const id = task?.status?.id;
  const created = task?.metadata.creationTimestamp;
  if (!id || typeof created?.seconds !== "string" || typeof created.nanos !== "number") return;
  const binding = { id, created: { seconds: created.seconds, nanos: created.nanos } };
  return validSandboxTaskGeneration(binding) ? binding : undefined;
}

export function resolveAxSessionSandboxImage(checkpoint: AxSessionCheckpoint, config: { image: string; legacyImage?: string }): string {
  assertSandboxLaunch(checkpoint);
  if (Object.hasOwn(checkpoint, "sandboxImage")) {
    const image = checkpoint.sandboxImage!;
    if (image !== config.image && !immutableImage(image)) throw new Error("AX Session saved mutable image differs from runtime configuration");
    return image;
  }
  if (config.legacyImage !== undefined && !immutableImage(config.legacyImage)) throw new Error("AX Session legacy image must be immutable");
  return config.legacyImage ?? config.image;
}

/** A saved image selects the expectation; native metadata cannot establish it. */
export function assertAxSessionSandbox(native: AxTask | undefined, checkpoint: AxSessionCheckpoint,
  config: { image: string; legacyImage?: string }): void {
  const image = resolveAxSessionSandboxImage(checkpoint, config), ref = checkpoint.execution.task;
  if (!native || native.metadata.name !== ref.name || native.metadata.atespace !== ref.atespace || native.spec.image !== image ||
      !isDeepStrictEqual(native.spec.command, ["sleep", "infinity"]) || native.spec.debug !== true) {
    throw new Error("AX Session sandbox is missing or its configuration changed");
  }
  const borrowed = checkpoint.borrowedWorkspace;
  if (borrowed) {
    if (native.spec.pinnedActorTemplateName !== borrowed.template.name || native.spec.pinnedActorTemplateUid !== borrowed.template.uid ||
        (borrowed.actorUid && native.status?.pinnedActorUid !== borrowed.actorUid) ||
        (checkpoint.sandboxTaskGeneration && !isDeepStrictEqual(axSandboxTaskGeneration(native), checkpoint.sandboxTaskGeneration))) {
      throw new Error("AX Session borrowed Workspace identity changed");
    }
  } else {
    const placement = checkpoint.sandboxWorkerOptIn ?? "";
    if (native.spec.pinnedActorTemplateUid || (native.spec.workerOptIn ?? "") !== placement ||
        (native.status?.workerOptIn ?? "") !== placement) {
      throw new Error("AX Session sandbox placement is changed or not acknowledged by the server");
    }
  }
}

function immutableImage(value: string): boolean {
  return typeof value === "string" && value.length <= 512 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(value);
}

function assertSandboxLaunch(checkpoint: AxSessionCheckpoint): void {
  if (Object.hasOwn(checkpoint, "sandboxImage") && (typeof checkpoint.sandboxImage !== "string" ||
      !checkpoint.sandboxImage || checkpoint.sandboxImage.length > 512 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/.test(checkpoint.sandboxImage))) {
    throw new Error("Invalid saved AX Session sandbox image");
  }
  validateAxWorkerOptIn(checkpoint.sandboxWorkerOptIn);
  if (Object.hasOwn(checkpoint, "sandboxWorkerOptIn") && !checkpoint.sandboxWorkerOptIn) {
    throw new Error("Invalid saved AX Session sandbox placement");
  }
  if (checkpoint.sandboxTaskGeneration !== undefined && !validSandboxTaskGeneration(checkpoint.sandboxTaskGeneration)) {
    throw new Error("Invalid saved AX Session sandbox Task generation");
  }
}

/** Session cleanup authorization does not change the original execution result. */
export function axSessionStoppedForCleanup(checkpoint: RunnerExecutionCheckpoint): boolean {
  const saved = readCheckpoint(checkpoint as unknown as Prisma.JsonValue);
  return saved.phase === "exited" || saved.cleanupRecovery?.phase === "confirmed";
}

/** A sealed companion can exit before the Workspace issues its first launch. */
export function axSessionCredentialExit(checkpoint: AxSessionCheckpoint, executionId: string): RunnerExecutionCheckpoint | undefined {
  if (checkpoint.credentialGuest) {
    const appServer = checkpoint.credentialGuest.appServer;
    if (appServer?.execution.executionId === executionId && appServer.phase === "exited" &&
        (checkpoint.phase === "prepared" || axSessionStoppedForCleanup(checkpoint))) return appServer;
  } else if (checkpoint.execution.executionId === executionId && axSessionStoppedForCleanup(checkpoint)) {
    return checkpoint;
  }
}

interface SessionIdentity { taskId: string; sessionId: string; gitlabUserId: number }
interface SessionClaim extends SessionIdentity { runOwner: string }

export function axSessionSandboxName(sessionId: string, gitlabUserId: number): string {
  validateIdentity({ taskId: "name", sessionId, gitlabUserId });
  return `ci-agent-session-${createHash("sha256").update(JSON.stringify([sessionId, gitlabUserId])).digest("hex").slice(0, 32)}`;
}

/** Every Session execution id (and so every Session reservation's attemptId) starts with this; no business execution does. */
export const AX_SESSION_EXECUTION_PREFIX = "session-";

export function axSessionExecutionId(sessionId: string, gitlabUserId: number, stage: "workspace" | "agent" | "app-server"): string {
  validateIdentity({ taskId: "stage", sessionId, gitlabUserId });
  if (!["workspace", "agent", "app-server"].includes(stage)) throw new Error("Invalid AX Session stage");
  return `${AX_SESSION_EXECUTION_PREFIX}${stage}-${createHash("sha256").update(JSON.stringify([sessionId, gitlabUserId])).digest("hex")}`;
}

export function axSessionCredentialGuestName(sessionId: string, gitlabUserId: number): string {
  return `ci-agent-session-credential-${createHash("sha256").update(JSON.stringify([sessionId, gitlabUserId])).digest("hex").slice(0, 32)}`;
}

export function isPreparedAxSessionWorkspace(checkpoint: AxSessionCheckpoint, identity: SessionIdentity): boolean {
  return checkpoint.phase === "prepared" && !checkpoint.processId && checkpoint.exitCode === undefined &&
    checkpoint.offsets?.stdout === 0 && checkpoint.offsets.stderr === 0 &&
    !checkpoint.sourceReadPending && !checkpoint.terminalPty && !checkpoint.cleanupRecovery &&
    checkpoint.execution.executionId === axSessionExecutionId(identity.sessionId, identity.gitlabUserId, "workspace");
}

/** `requireOpen` fences startup steps against a close or expiry committed by any replica. */
export async function ownedAxSessionRuntime(db: PrismaClient, input: SessionClaim, requireOpen = false) {
  validateIdentity(input);
  return db.$transaction(async tx => {
    return (await lockOwnedAxSessionRuntime(tx, input, requireOpen)).runtime;
  });
}

export async function ownedClosedAxSessionRuntime(db: PrismaClient, input: SessionClaim) {
  validateIdentity(input);
  return db.$transaction(async tx => {
    const { session, runtime } = await lockOwnedAxSessionRuntime(tx, input);
    if (session.status === "OPEN" && session.expiresAt > await databaseNow(tx)) throw new Error("AX Session cleanup requires a closed or expired session");
    return runtime;
  });
}

/** Cleanup ownership for a stopped agent. A dispatched resize intent fences cleanup
 * only while the Session is live; see assertAxSessionResizeCleanup. */
export async function ownedAxSessionCleanupRuntime(db: PrismaClient, input: SessionClaim) {
  validateIdentity(input);
  return db.$transaction(async tx => {
    const { session, runtime } = await lockOwnedAxSessionRuntime(tx, input);
    await assertAxSessionResizeCleanup(tx, session, readCheckpoint(runtime.checkpointJson));
    return runtime;
  });
}

/** An unconfirmed resize helper is never replayed or guessed. Once the Session is
 * closed/expired and its agent is stopped, no input remains to fence and deleting
 * the sandbox kills the helper, so cleanup may abandon the intent with it. */
async function assertAxSessionResizeCleanup(tx: Prisma.TransactionClient, session: { status: string; expiresAt: Date },
  checkpoint: AxSessionCheckpoint) {
  if (checkpoint.terminalPty?.resize?.phase !== "pending") return;
  if (axSessionStoppedForCleanup(checkpoint) && (session.status !== "OPEN" || session.expiresAt <= await databaseNow(tx))) return;
  throw new Error("AX Session terminal resize is unconfirmed; cleanup remains fenced");
}

/** Shared transaction fence for credential operations; lock Task then Session. */
export async function lockOwnedAxSessionRuntime(tx: Prisma.TransactionClient, input: SessionClaim, requireOpen = false) {
  validateIdentity(input);
  const session = await lockedSession(tx, input);
  const runtime = await owned(tx, input);
  if (readCheckpoint(runtime.checkpointJson).cleanupRecovery && session.status === "OPEN" && session.expiresAt > await databaseNow(tx)) {
    throw new Error("AX Session cleanup export requires a closed or expired session");
  }
  if (requireOpen && (session.status !== "OPEN" || session.expiresAt <= await databaseNow(tx))) {
    throw new Error("AX Session is closed or expired");
  }
  return { session, runtime };
}

/** Dedicated Session route/launch ownership; never modifies the business Task execution. */
export async function claimAxSessionRuntime(
  db: PrismaClient,
  input: SessionIdentity & { prepared?: AxSessionCheckpoint; allowClosed?: boolean },
) {
  validateIdentity(input);
  return db.$transaction(async (tx) => {
    const session = await lockedSession(tx, input);
    const now = await databaseNow(tx);
    const existing = await tx.axSessionRuntime.findUnique({ where: { sessionId: input.sessionId } });
    if (existing) {
      if (existing.gitlabUserId !== input.gitlabUserId) throw new Error("AX Session belongs to another user");
      const checkpoint = readCheckpoint(existing.checkpointJson);
      assertSessionRoute(input, checkpoint);
      const prepared = input.prepared;
      const replacePendingRead = checkpoint.sourceReadPending && prepared?.sourceReadPending &&
        checkpoint.execution.executionId === axSessionExecutionId(input.sessionId, input.gitlabUserId, "workspace") &&
        prepared.execution.executionId === checkpoint.execution.executionId &&
        isDeepStrictEqual(prepared.execution.task, checkpoint.execution.task) &&
        prepared.sandboxImage === checkpoint.sandboxImage && prepared.sandboxWorkerOptIn === checkpoint.sandboxWorkerOptIn;
      if (prepared && !replacePendingRead && !isDeepStrictEqual(prepared, checkpoint)) throw new Error("AX Session already has a saved launch identity");
      if (!input.allowClosed && (session.status !== "OPEN" || session.expiresAt <= now)) throw new Error("AX Session is closed or expired");
      if (existing.runClaimUntil > now) return undefined;
      // Only a proven unprovisioned workspace can be re-planned with a new OAuth token.
      if (replacePendingRead) readCheckpoint(prepared as unknown as Prisma.JsonValue);
      return tx.axSessionRuntime.update({ where: { sessionId: input.sessionId }, data: {
        runOwner: `ax-session-${randomUUID()}`, runClaimUntil: new Date(now.getTime() + 60_000),
        ...(replacePendingRead ? { checkpointJson: { ...prepared, revision: checkpoint.revision + 1,
          ...(checkpoint.sourceCleanupHash ? { sourceCleanupHash: checkpoint.sourceCleanupHash } : {}) } as unknown as Prisma.InputJsonValue } : {}),
      } });
    }
    if (session.status !== "OPEN" || session.expiresAt <= now || !input.prepared) throw new Error("AX Session requires an open session and a prepared launch");
    readCheckpoint(input.prepared as unknown as Prisma.JsonValue);
    assertRunnerExecutionCheckpoint(undefined, input.prepared);
    assertSessionRoute(input, input.prepared);
    return tx.axSessionRuntime.create({ data: {
      sessionId: input.sessionId, gitlabUserId: input.gitlabUserId,
      runOwner: `ax-session-${randomUUID()}`, runClaimUntil: new Date(now.getTime() + 60_000),
      checkpointJson: input.prepared as unknown as Prisma.InputJsonValue,
    } });
  });
}

export function axSessionGitFingerprints(value: Prisma.JsonValue): AxGitFingerprint[] {
  const stored = value as unknown as { gitRedaction?: unknown } | null;
  return readAxGitFingerprints(stored?.gitRedaction);
}

/** Publish redaction evidence before a separate replica returns the OAuth token. */
export async function recordAxSessionGitFingerprint(db: PrismaClient, identity: SessionIdentity, fingerprint: AxGitFingerprint): Promise<boolean> {
  validateIdentity(identity);
  return db.$transaction(async tx => {
    const session = await lockedSession(tx, identity);
    const now = await databaseNow(tx);
    if (session.status !== "OPEN" || session.expiresAt <= now) return false;
    const runtime = await tx.axSessionRuntime.findUnique({ where: { sessionId: identity.sessionId } });
    if (runtime?.gitlabUserId !== identity.gitlabUserId || runtime.runClaimUntil <= now) return false;
    const checkpoint = readCheckpoint(runtime.checkpointJson);
    assertSessionRoute(identity, checkpoint);
    if (checkpoint.phase !== "running" || checkpoint.execution.executionId !== axSessionExecutionId(identity.sessionId, identity.gitlabUserId, "agent")) {
      return false;
    }
    const known = axSessionGitFingerprints(runtime.checkpointJson);
    if (known.some(entry => entry.digest === fingerprint.digest)) return true;
    if (known.length >= MAX_AX_SESSION_GIT_FINGERPRINTS) return false;
    await tx.axSessionRuntime.update({ where: { sessionId: identity.sessionId }, data: {
      checkpointJson: { ...checkpoint, gitRedaction: [...known, fingerprint] } as unknown as Prisma.InputJsonValue,
    } });
    return true;
  });
}

export async function checkpointAxSessionRuntime(db: PrismaClient, input: SessionClaim & {
  checkpoint: AxSessionCheckpoint; logs?: CheckpointRunnerExecutionInput["logs"];
}) {
  validateIdentity(input);
  return db.$transaction(async (tx) => {
    const session = await lockedSession(tx, input);
    const row = await owned(tx, input);
    const previous = readCheckpoint(row.checkpointJson);
    assertSandboxLaunch(input.checkpoint);
    if (Object.hasOwn(previous, "sandboxImage") !== Object.hasOwn(input.checkpoint, "sandboxImage") ||
        previous.sandboxImage !== input.checkpoint.sandboxImage) throw new Error("AX Session cannot add, remove or change its saved sandbox image");
    if (Object.hasOwn(previous, "sandboxWorkerOptIn") !== Object.hasOwn(input.checkpoint, "sandboxWorkerOptIn") ||
        previous.sandboxWorkerOptIn !== input.checkpoint.sandboxWorkerOptIn) throw new Error("AX Session cannot add, remove or change its saved sandbox placement");
    if (!isDeepStrictEqual(previous.sandboxTaskGeneration, input.checkpoint.sandboxTaskGeneration) &&
        (previous.sandboxTaskGeneration || !input.checkpoint.sandboxTaskGeneration || !isPreparedAxSessionWorkspace(previous, input) ||
          !isDeepStrictEqual({ ...input.checkpoint, revision: previous.revision, sandboxTaskGeneration: undefined,
            borrowedWorkspace: previous.borrowedWorkspace },
            { ...previous, sandboxTaskGeneration: undefined, borrowedWorkspace: previous.borrowedWorkspace }))) {
      throw new Error("AX Session sandbox Task generation cannot be replaced");
    }
    assertSessionRoute(input, previous);
    assertSessionRoute(input, input.checkpoint);
    if (previous.execution.task.atespace !== input.checkpoint.execution.task.atespace) throw new Error("AX Session cannot move to another atespace");
    const pendingWorkspaceSeal = input.checkpoint.borrowedWorkspace !== undefined &&
      previous.sourceReadPending && !previous.sourceCleanupHash &&
      !input.checkpoint.sourceReadPending && isPreparedAxSessionWorkspace({ ...previous, sourceReadPending: undefined }, input) &&
      isPreparedAxSessionWorkspace(input.checkpoint, input) && !previous.sandboxTaskGeneration &&
      !input.checkpoint.sandboxTaskGeneration &&
      isDeepStrictEqual(input.checkpoint.borrowedWorkspace, { template: input.checkpoint.borrowedWorkspace.template });
    const { requestHash, requestPath } = input.checkpoint.execution;
    const uploadRoot = `${previous.execution.directory}/inputs/`;
    if (pendingWorkspaceSeal && (!requestPath.startsWith(uploadRoot) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/request\.json$/.test(requestPath.slice(uploadRoot.length)))) {
      throw new Error("AX Session borrowed Workspace requires a private request upload path");
    }
    const precedingExecution = pendingWorkspaceSeal
      ? { ...previous.execution, requestHash, requestPath } : previous.execution;
    assertRunnerExecutionCheckpoint({ ...previous, execution: precedingExecution }, input.checkpoint);
    let recordsCredentialCleanup = false;
    if (!isDeepStrictEqual(previous.credentialGuest, input.checkpoint.credentialGuest)) {
      const open = session.status === "OPEN" && session.expiresAt > await databaseNow(tx);
      assertCredentialGuestTransition(previous, input.checkpoint, input, open);
      recordsCredentialCleanup = !open && isDeepStrictEqual(
        { ...previous, credentialGuest: input.checkpoint.credentialGuest, revision: input.checkpoint.revision }, input.checkpoint,
      );
    }
    let recordsBorrowedRetirement = false;
    if (!pendingWorkspaceSeal && !isDeepStrictEqual(previous.borrowedWorkspace, input.checkpoint.borrowedWorkspace)) {
      const open = session.status === "OPEN" && session.expiresAt > await databaseNow(tx);
      assertBorrowedWorkspaceTransition(previous, input.checkpoint, open && isPreparedAxSessionWorkspace(previous, input), open);
      recordsBorrowedRetirement = !open;
    }
    if (previous.workspaceDeleteIntent && !isDeepStrictEqual({ ...input.checkpoint, revision: previous.revision }, previous)) {
      throw new Error("AX Session workspace deletion intent cannot be replaced");
    }
    const recordsWorkspaceDeletion = input.checkpoint.workspaceDeleteIntent && !previous.workspaceDeleteIntent;
    if (recordsWorkspaceDeletion &&
        (session.status !== "CLOSED" || !isPreparedAxSessionWorkspace(previous, input) ||
          !isDeepStrictEqual({ ...input.checkpoint, revision: previous.revision, workspaceDeleteIntent: undefined },
            { ...previous, workspaceDeleteIntent: undefined }))) {
      throw new Error("AX Session workspace deletion requires the exact closed prepared checkpoint");
    }
    if (previous.sourceReadPending) {
      if (input.checkpoint.phase !== "prepared" || input.checkpoint.sourceReadPending || previous.sourceCleanupHash) {
        throw new Error("AX Session source read must finish before workspace provisioning");
      }
    } else if (input.checkpoint.sourceReadPending ||
        (previous.execution.executionId === input.checkpoint.execution.executionId
          ? !isDeepStrictEqual(input.checkpoint.stagedSourceHistory, previous.stagedSourceHistory)
          : input.checkpoint.stagedSourceHistory !== undefined)) {
      throw new Error("AX Session cannot replace staged source history");
    }
    readCheckpoint(input.checkpoint as unknown as Prisma.JsonValue);
    assertAxSessionTerminalTransition(previous.terminalPty, input.checkpoint.terminalPty);
    const confirmsSavedResize = previous.terminalPty?.resize?.phase === "pending" && input.checkpoint.terminalPty?.resize?.phase === "confirmed" &&
      isDeepStrictEqual({ ...previous, revision: undefined, terminalPty: undefined }, { ...input.checkpoint, revision: undefined, terminalPty: undefined });
    if (!isDeepStrictEqual(previous.terminalPty, input.checkpoint.terminalPty) &&
        !confirmsSavedResize && (session.status !== "OPEN" || session.expiresAt <= await databaseNow(tx) || input.checkpoint.phase !== "running")) {
      throw new Error("AX Session terminal changes require an open running Session");
    }
    if (previous.cleanupExitProof && previous.cleanupExitProof !== input.checkpoint.cleanupExitProof) {
      throw new Error("AX Session cleanup exit proof cannot be removed");
    }
    if (input.checkpoint.cleanupExitProof && !previous.cleanupExitProof &&
        (session.agent !== "claude" || (session.status === "OPEN" && session.expiresAt > await databaseNow(tx)) ||
         previous.cleanupRecovery || !["running", "unconfirmed"].includes(previous.phase) ||
         input.checkpoint.phase !== "exited" || !previous.processId ||
         previous.execution.executionId !== axSessionExecutionId(input.sessionId, input.gitlabUserId, "agent") ||
         !isDeepStrictEqual(previous.offsets, input.checkpoint.offsets))) {
      throw new Error("AX Session cleanup exit proof requires the original closed Claude execution");
    }
    const recovery = input.checkpoint.cleanupRecovery;
    if (recovery) {
      if (session.status === "OPEN" && session.expiresAt > await databaseNow(tx)) throw new Error("AX Session cleanup export requires a closed or expired session");
      if (recovery.taskId !== input.taskId || recovery.sessionId !== input.sessionId || recovery.gitlabUserId !== input.gitlabUserId ||
          input.checkpoint.execution.executionId !== axSessionExecutionId(input.sessionId, input.gitlabUserId, "agent")) throw new Error("AX Session cleanup export identity changed");
      if (previous.phase !== input.checkpoint.phase || previous.exitCode !== input.checkpoint.exitCode ||
          !isDeepStrictEqual(previous.offsets, input.checkpoint.offsets) || !isDeepStrictEqual(previous.execution, input.checkpoint.execution)) {
        throw new Error("AX Session cleanup export cannot replace the original execution state");
      }
      const before = previous.cleanupRecovery;
      if (!before && (recovery.phase !== "export-starting" || recovery.maintenanceAttempts?.length)) throw new Error("AX Session cleanup export requires its saved intent");
      if (before) {
        const immutable = (value: AxSessionCleanupRecovery) => ({ version: value.version, taskId: value.taskId,
          sessionId: value.sessionId, gitlabUserId: value.gitlabUserId, savedNativeProcessId: value.savedNativeProcessId,
          nativeObservation: value.nativeObservation });
        const attemptsBefore = before.maintenanceAttempts ?? [], attemptsNext = recovery.maintenanceAttempts ?? [];
        const attempt = attemptsNext.at(-1);
        const upgrade = before.phase === "export-running" && recovery.phase === "export-starting" &&
          recovery.commandHash !== before.commandHash && !attemptsBefore.some(attempt => attempt.commandHash === recovery.commandHash) &&
          attemptsNext.length === attemptsBefore.length + 1 && isDeepStrictEqual(attemptsNext.slice(0, -1), attemptsBefore) &&
          attempt?.commandHash === before.commandHash && attempt.processId === before.processId;
        const allowed = { "export-starting": ["export-running"], "export-running": ["export-running", "confirmed"], confirmed: ["confirmed"] };
        if (!isDeepStrictEqual(immutable(before), immutable(recovery)) || (!upgrade &&
            (before.commandHash !== recovery.commandHash || !isDeepStrictEqual(attemptsBefore, attemptsNext) ||
              !allowed[before.phase].includes(recovery.phase) || (before.processId !== undefined && before.processId !== recovery.processId))) ||
            (before.phase === "confirmed" && !isDeepStrictEqual(before, recovery)) ||
            previous.phase !== input.checkpoint.phase || previous.exitCode !== input.checkpoint.exitCode) throw new Error("AX Session cleanup export cannot replay or replace its intent");
      }
    } else if (previous.cleanupRecovery) throw new Error("AX Session cleanup export intent cannot be removed");
    // The only stage transition is successful workspace preparation -> agent.
    // A failed/unconfirmed preparation or completed agent cannot be replayed.
    if (previous.execution.executionId !== input.checkpoint.execution.executionId &&
        !(previous.phase === "exited" && previous.exitCode === 0 && input.checkpoint.phase === "prepared" &&
          previous.execution.executionId === axSessionExecutionId(input.sessionId, input.gitlabUserId, "workspace") &&
          input.checkpoint.execution.executionId === axSessionExecutionId(input.sessionId, input.gitlabUserId, "agent"))) {
      throw new Error("AX Session cannot replace its saved execution");
    }
    if (!recordsWorkspaceDeletion && !recordsBorrowedRetirement && !recordsCredentialCleanup && ["prepared", "starting"].includes(input.checkpoint.phase) &&
        (session.status !== "OPEN" || session.expiresAt <= await databaseNow(tx))) throw new Error("AX Session startup is closed or expired");
    // Other replicas can record a redeemed Git credential without advancing
    // the native execution revision. Preserve that append-only evidence when
    // the observer commits output or a later terminal/lifecycle checkpoint.
    const gitRedaction = axSessionGitFingerprints(row.checkpointJson);
    const saved = await tx.axSessionRuntime.update({ where: { sessionId: input.sessionId }, data: {
      checkpointJson: { ...input.checkpoint, ...(gitRedaction.length ? { gitRedaction } : {}) } as unknown as Prisma.InputJsonValue,
    } });
    // The observer supplies redacted output. Commit it with byte offsets so a
    // crash cannot publish duplicate logs or skip bytes never written to DB.
    for (const log of input.logs ?? []) {
      if (!["stdout", "stderr"].includes(log.stream) || typeof log.message !== "string") throw new Error("Invalid AX Session output log");
      await tx.agentLog.create({ data: { taskId: input.taskId, ...log } });
    }
    return saved;
  });
}

/** Bind native source cleanup before ResumeTask, until SuspendTask confirms release. */
export async function setAxSessionSourceCleanup(db: PrismaClient, input: SessionClaim, sourceHash: string, pending: boolean) {
  await db.$transaction(async tx => {
    const { runtime } = await lockOwnedAxSessionRuntime(tx, input, pending);
    const { sourceCleanupHash, ...checkpoint } = readAxSessionCheckpoint(runtime.checkpointJson);
    if (!checkpoint.sourceReadPending || (sourceCleanupHash !== undefined && sourceCleanupHash !== sourceHash) ||
        !/^[a-f0-9]{64}$/.test(sourceHash)) throw new Error("AX Session source cleanup identity changed");
    await tx.axSessionRuntime.update({ where: { sessionId: input.sessionId }, data: {
      checkpointJson: { ...checkpoint, ...(pending ? { sourceCleanupHash: sourceHash } : {}) } as unknown as Prisma.InputJsonValue,
    } });
  });
}

export async function setAxSessionWorkspace(db: PrismaClient, input: SessionClaim & { workspacePath: string }): Promise<void> {
  validateIdentity(input);
  if (!/^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(input.workspacePath) ||
      [".", ".."].includes(input.workspacePath.split("/").at(-1)!)) throw new Error("Invalid AX Session workspace path");
  await db.$transaction(async tx => {
    await lockedSession(tx, input);
    const row = await owned(tx, input);
    const checkpoint = readCheckpoint(row.checkpointJson);
    if (checkpoint.phase !== "exited" || checkpoint.exitCode !== 0 ||
        checkpoint.execution.executionId !== axSessionExecutionId(input.sessionId, input.gitlabUserId, "workspace")) {
      throw new Error("AX Session workspace requires its confirmed preparation exit");
    }
    await tx.agentSession.update({ where: { id: input.sessionId }, data: { workspacePath: input.workspacePath } });
  });
}

/** Cleanup keeps its owned lease after closure. Interactive observers also
 * learn the exact Session lifecycle so another replica's close is acted on. */
export async function renewAxSessionRuntime(db: PrismaClient, input: SessionClaim): Promise<boolean> {
  validateIdentity(input);
  return db.$transaction(async (tx) => {
    const session = await lockedSession(tx, input);
    await owned(tx, input);
    const now = await databaseNow(tx);
    await tx.axSessionRuntime.update({ where: { sessionId: input.sessionId }, data: { runClaimUntil: new Date(now.getTime() + 60_000) } });
    if (session.status !== "OPEN") return false;
    if (session.expiresAt > now) return true;
    // Record deadline closure before returning false to the observer, which
    // may stop the process and finish cleanup before the periodic sweep.
    const task = await tx.task.findUniqueOrThrow({ where: { id: input.taskId },
      select: { projectId: true, mergeRequestIid: true, issueIid: true } });
    await tx.agentSession.update({ where: { id: input.sessionId }, data: { status: "CLOSED" } });
    await tx.auditEvent.create({ data: sessionExpiryAudit({
      id: input.sessionId, taskId: input.taskId, expiresAt: session.expiresAt.toISOString(), createdAt: session.createdAt.toISOString(),
    }, task, "ax_heartbeat") });
    return false;
  });
}

/** Called only after native credential synchronization and sandbox removal succeed. */
export async function completeAxSessionCleanup(db: PrismaClient, input: SessionClaim & { checkpoint: RunnerExecutionCheckpoint }): Promise<void> {
  return finishSessionCleanup(db, input, false);
}

/** Agent prepared is durable proof that no agent StartProcess RPC was issued.
 * Require CLOSED/expired before releasing it, so a concurrent startup cannot win. */
export async function completeAxUnstartedSessionCleanup(db: PrismaClient, input: SessionClaim & { checkpoint: RunnerExecutionCheckpoint }): Promise<void> {
  return finishSessionCleanup(db, input, true);
}

async function finishSessionCleanup(db: PrismaClient, input: SessionClaim & { checkpoint: RunnerExecutionCheckpoint }, unstarted: boolean): Promise<void> {
  validateIdentity(input);
  await db.$transaction(async (tx) => {
    const session = await lockedSession(tx, input);
    const row = await owned(tx, input);
    const saved = readCheckpoint(row.checkpointJson);
    assertSessionRoute(input, saved);
    await assertAxSessionResizeCleanup(tx, session, saved);
    const safePrepared = unstarted && saved.phase === "prepared" &&
      ((saved.sourceReadPending && !saved.sourceCleanupHash) ||
        saved.execution.executionId === axSessionExecutionId(input.sessionId, input.gitlabUserId, "agent") ||
        (session.status === "CLOSED" && (saved.workspaceDeleteIntent || borrowedWorkspaceRetired(saved)) &&
          isPreparedAxSessionWorkspace(saved, input))) &&
      (session.status !== "OPEN" || session.expiresAt <= await databaseNow(tx));
    if ((saved.borrowedWorkspace && !borrowedWorkspaceRetired(saved)) ||
        (saved.credentialGuest && !saved.credentialGuest.neverCreated && saved.credentialGuest.retirement?.phase !== "retired")) {
      throw new Error("AX Session borrowed Workspace requires strict retirement");
    }
    if (!(safePrepared || (!unstarted && axSessionStoppedForCleanup(saved))) || !isDeepStrictEqual(saved, input.checkpoint)) {
      throw new Error("AX Session cleanup requires its exact confirmed exit checkpoint");
    }
    if (await tx.axCredentialReservation.count({ where: { taskId: input.taskId, attemptId: { in: [saved.execution.executionId,
      axSessionExecutionId(input.sessionId, input.gitlabUserId, "workspace"), axSessionExecutionId(input.sessionId, input.gitlabUserId, "agent"),
      axSessionExecutionId(input.sessionId, input.gitlabUserId, "app-server")] } } })) {
      throw new Error("AX Session credential cleanup is incomplete");
    }
    // Session creation takes these same Task/Session locks. Publish CLOSED and
    // release the retention fence together, before a new user can reopen it.
    await tx.agentSession.update({ where: { id: input.sessionId }, data: {
      status: "CLOSED", attachTokenHash: null, attachTokenUserId: null, attachTokenExpiresAt: null,
    } });
    await tx.axSessionRuntime.delete({ where: { sessionId: input.sessionId } });
  });
}

function assertCredentialGuestTransition(previous: AxSessionCheckpoint, next: AxSessionCheckpoint, owner: SessionIdentity, open: boolean) {
  const before = previous.credentialGuest;
  const after = next.credentialGuest;
  if (after && previous.borrowedWorkspace?.actorUid) {
    if (!before && open && after.phase === "planned" &&
        previous.phase === "exited" && previous.exitCode === 0 &&
        previous.execution.executionId === axSessionExecutionId(owner.sessionId, owner.gitlabUserId, "workspace")) return;
    if (before && isDeepStrictEqual(before.task, after.task) && isDeepStrictEqual(before.template, after.template) && before.image === after.image) {
      if (!open && before.phase === "planned" && isDeepStrictEqual(after, { ...before, neverCreated: true })) return;
      if (open && before.phase === "planned" && isDeepStrictEqual(after, { ...before, phase: "creating" })) return;
      if (open && before.phase === "creating" && after.generation && after.actorUid &&
          isDeepStrictEqual(after, { ...before, phase: "bound", generation: after.generation, actorUid: after.actorUid })) return;
      if (open && before.phase === "bound" && isDeepStrictEqual(after, { ...before, phase: "ready" })) return;
      if (before.phase === "ready" && after.appServer && isDeepStrictEqual(after, { ...before, appServer: after.appServer }) &&
          (open || after.appServer.phase === "exited")) {
        assertRunnerExecutionCheckpoint(before.appServer, after.appServer);
        return;
      }
      const closeSafe = !before.appServer || ["prepared", "exited"].includes(before.appServer.phase);
      if (!open && closeSafe && before.actorUid && after.retirement &&
          isDeepStrictEqual(after, { ...before, retirement: after.retirement })) {
        const phase = before.retirement?.phase;
        if (!phase && (after.retirement.phase === "dispatched" ||
            (after.retirement.pristine && after.retirement.phase === "stopped" &&
              (!before.appServer || before.appServer.phase === "prepared")))) return;
        if (before.retirement?.pristine === after.retirement.pristine &&
            isDeepStrictEqual(before.retirement?.identity, after.retirement.identity) &&
            ((phase === "dispatched" && after.retirement.phase === "stopped") ||
             (phase === "stopped" && after.retirement.phase === "retired"))) return;
      }
    }
  }
  throw new Error("AX Session credential Guest binding, execution or receipt cannot be replaced");
}

function assertBorrowedWorkspaceTransition(previous: AxSessionCheckpoint, next: AxSessionCheckpoint, canProvision: boolean, open: boolean) {
  const before = previous.borrowedWorkspace;
  const after = next.borrowedWorkspace;
  if (before && after && isDeepStrictEqual(before.template, after.template)) {
    if (canProvision && isDeepStrictEqual(before, { template: before.template }) &&
        isDeepStrictEqual(after, { ...before, createIntent: true })) return;
    if (canProvision && isDeepStrictEqual(before, { template: before.template, createIntent: true }) && after.actorUid &&
        Boolean(next.sandboxTaskGeneration) && isDeepStrictEqual(after, { ...before, actorUid: after.actorUid })) return;
    if (!open && (previous.phase === "prepared" || previous.phase === "exited") &&
        isDeepStrictEqual({ ...previous, borrowedWorkspace: after, revision: next.revision }, next)) {
      if (isDeepStrictEqual(before, { template: before.template }) && isDeepStrictEqual(after, { ...before, neverCreated: true })) return;
      if (before.actorUid && after.retirement && isDeepStrictEqual(after, { ...before, retirement: after.retirement })) {
        const phase = before.retirement?.phase;
        if (!phase && (after.retirement.phase === "dispatched" ||
            (after.retirement.pristine && after.retirement.phase === "stopped" && previous.phase === "prepared"))) return;
        if (before.retirement?.pristine === after.retirement.pristine &&
            isDeepStrictEqual(before.retirement?.identity, after.retirement.identity) &&
            ((phase === "dispatched" && after.retirement.phase === "stopped") ||
             (phase === "stopped" && after.retirement.phase === "retired"))) return;
      }
    }
  }
  throw new Error("AX Session borrowed Workspace binding or stop receipt cannot be replaced");
}

function validBorrowedRetirement(stop: AxBorrowedRetirement, actorUid: string | undefined, templateUid: string): boolean {
  if (!actorUid || stop.identity?.actorUid !== actorUid || stop.identity?.actorTemplateUid !== templateUid) return false;
  if (stop.pristine === true) return ["stopped", "retired"].includes(stop.phase);
  return stop.pristine === undefined && ["dispatched", "stopped", "retired"].includes(stop.phase) &&
    [stop.identity.operationId, stop.identity.workerUid, stop.identity.workerPodUid].every(isNonZeroAxUuid);
}

function borrowedWorkspaceRetired(checkpoint: AxSessionCheckpoint): boolean {
  return checkpoint.borrowedWorkspace?.neverCreated === true || checkpoint.borrowedWorkspace?.retirement?.phase === "retired";
}

export function confirmedAxSessionTerminalSize(checkpoint: AxSessionCheckpoint): { cols: number; rows: number } | undefined {
  const resize = checkpoint.terminalPty?.resize;
  if (checkpoint.phase === "running" && resize?.phase === "confirmed") {
    return { cols: resize.cols, rows: resize.rows };
  }
  return undefined;
}

export function readAxSessionCheckpoint(value: Prisma.JsonValue): AxSessionCheckpoint { return readCheckpoint(value); }

function readCheckpoint(value: Prisma.JsonValue): AxSessionCheckpoint {
  const stored = value as unknown as (AxSessionCheckpoint & { gitRedaction?: unknown }) | null;
  if (!stored) throw new Error("Invalid saved AX Session checkpoint");
  const { gitRedaction, ...checkpoint } = stored;
  readAxGitFingerprints(gitRedaction);
  // Validate the saved shape without granting a phase transition or a launch.
  if (!Number.isSafeInteger(checkpoint.revision) || checkpoint.revision < 0 ||
      !["prepared", "starting", "running", "unconfirmed", "exited"].includes(checkpoint.phase)) throw new Error("Invalid saved AX Session checkpoint");
  assertSandboxLaunch(checkpoint);
  const borrowed = checkpoint.borrowedWorkspace;
  if (borrowed) {
    validateAxTaskRef(borrowed.template);
    if (checkpoint.sourceReadPending || borrowed.template.atespace !== checkpoint.execution.task.atespace ||
        !isNonZeroAxUuid(borrowed.template.uid) || (borrowed.actorUid !== undefined && !isNonZeroAxUuid(borrowed.actorUid)) ||
        Boolean(borrowed.actorUid) !== Boolean(checkpoint.sandboxTaskGeneration) || (borrowed.actorUid && !borrowed.createIntent) ||
        (borrowed.createIntent !== undefined && borrowed.createIntent !== true) ||
        (borrowed.neverCreated !== undefined && (borrowed.neverCreated !== true || borrowed.createIntent)) ||
        checkpoint.workspaceDeleteIntent) {
      throw new Error("Invalid AX Session borrowed Workspace binding");
    }
    const retirement = borrowed.retirement;
    if (retirement && (!validBorrowedRetirement(retirement, borrowed.actorUid, borrowed.template.uid) ||
        (retirement.pristine && checkpoint.phase !== "prepared"))) {
      throw new Error("Invalid AX Session borrowed Workspace stop receipt");
    }
  }
  if (checkpoint.credentialGuest) {
    const pair = checkpoint.credentialGuest;
    validateAxTaskRef(pair.task);
    if (!borrowed?.actorUid || pair.task.atespace !== checkpoint.execution.task.atespace ||
        !isDeepStrictEqual(pair.template, borrowed.template) || pair.image !== checkpoint.sandboxImage ||
        !["planned", "creating", "bound", "ready"].includes(pair.phase) ||
        (["bound", "ready"].includes(pair.phase) ? !isNonZeroAxUuid(pair.actorUid) || !pair.generation ||
          !validSandboxTaskGeneration(pair.generation) : pair.actorUid !== undefined || pair.generation !== undefined) ||
        (pair.appServer && (pair.phase !== "ready" || !isDeepStrictEqual(pair.appServer.execution.task, pair.task))) ||
        (pair.neverCreated !== undefined && (pair.neverCreated !== true || pair.phase !== "planned" || pair.appServer || pair.retirement))) {
      throw new Error("Invalid AX Session credential Guest binding");
    }
    if (pair.appServer) assertStoredExecution(pair.appServer);
    const stop = pair.retirement;
    if (stop && (!validBorrowedRetirement(stop, pair.actorUid, pair.template.uid) ||
        (pair.appServer && (stop.pristine ? pair.appServer.phase !== "prepared" :
          !["prepared", "exited"].includes(pair.appServer.phase))))) {
      throw new Error("Invalid AX Session credential Guest stop receipt");
    }
  }
  const staged = checkpoint.stagedSourceHistory;
  if (checkpoint.sourceCleanupHash !== undefined && (!checkpoint.sourceReadPending || !/^[a-f0-9]{64}$/.test(checkpoint.sourceCleanupHash))) {
    throw new Error("Invalid AX Session source cleanup identity");
  }
  if (checkpoint.sourceReadPending !== undefined &&
      (checkpoint.sourceReadPending !== true || checkpoint.phase !== "prepared" || staged !== undefined ||
        !checkpoint.execution?.executionId?.startsWith("session-workspace-") || checkpoint.terminalPty || checkpoint.cleanupRecovery)) {
    throw new Error("Invalid AX Session source read checkpoint");
  }
  if (staged !== undefined && (!checkpoint.execution?.executionId?.startsWith("session-workspace-") || !staged ||
      (staged.scopeKey !== undefined && !/^[a-f0-9]{64}$/.test(staged.scopeKey)) ||
      (staged.status === "fresh" ? typeof staged.reason !== "string" || !/^[a-z_]{1,100}$/.test(staged.reason) || staged.contentHash !== null || staged.encryptedHistory !== null
        : staged.status !== "resumed" || staged.reason !== null || !/^[a-f0-9]{64}$/.test(staged.contentHash) ||
          typeof staged.encryptedHistory !== "string" || staged.encryptedHistory.length > 17 * 1024 * 1024))) {
    throw new Error("Invalid AX Session staged source history");
  }
  if (checkpoint.workspaceDeleteIntent !== undefined && (checkpoint.workspaceDeleteIntent !== true ||
      checkpoint.phase !== "prepared" || checkpoint.sourceReadPending || checkpoint.terminalPty || checkpoint.cleanupRecovery)) {
    throw new Error("Invalid AX Session workspace deletion intent");
  }
  if (checkpoint.cleanupExitProof !== undefined &&
      (checkpoint.cleanupExitProof !== "claude-copilot-guest" || checkpoint.phase !== "exited" || !checkpoint.processId)) {
    throw new Error("Invalid AX Session cleanup exit proof");
  }
  if (checkpoint.terminalPty) {
    assertAxSessionTerminalState(checkpoint.terminalPty, checkpoint.execution, checkpoint.processId);
    if (checkpoint.terminalPty.image !== checkpoint.sandboxImage ||
        Boolean(checkpoint.terminalPty.binding.scope.paired) !== Boolean(checkpoint.borrowedWorkspace)) {
      throw new Error("AX Session terminal image or scope differs from its saved sandbox");
    }
  }
  assertStoredExecution(checkpoint);
  const recovery = checkpoint.cleanupRecovery;
  if (recovery) {
    const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
    const observation = recovery.nativeObservation;
    const attempts = recovery.maintenanceAttempts;
    if (recovery.version !== 1 || !recovery.taskId || !recovery.sessionId || !Number.isSafeInteger(recovery.gitlabUserId) || recovery.gitlabUserId <= 0 ||
        checkpoint.execution.executionId !== axSessionExecutionId(recovery.sessionId, recovery.gitlabUserId, "agent") ||
        checkpoint.execution.task.name !== axSessionSandboxName(recovery.sessionId, recovery.gitlabUserId) ||
        !["running", "unconfirmed"].includes(checkpoint.phase) || !checkpoint.processId || recovery.savedNativeProcessId !== checkpoint.processId ||
        !hash(recovery.commandHash) || !observation || !["missing", "exited"].includes(observation.state) ||
        (observation.state === "exited" && (!Number.isSafeInteger(observation.osPid) || observation.osPid <= 1 ||
          !Number.isInteger(observation.exitCode) || observation.exitCode < 0 || observation.exitCode > 255 || !hash(observation.commandHash))) ||
        !["export-starting", "export-running", "confirmed"].includes(recovery.phase) ||
        (recovery.phase === "export-starting" ? recovery.processId !== undefined : typeof recovery.processId !== "string" || !recovery.processId || recovery.processId.includes("\0")) ||
        (recovery.phase === "confirmed" ? !hash(recovery.manifestHash) || !hash(recovery.proofHash) : recovery.manifestHash !== undefined || recovery.proofHash !== undefined)) {
      throw new Error("Invalid AX Session cleanup export checkpoint");
    }
    if (attempts !== undefined && (!Array.isArray(attempts) || attempts.length > MAX_AX_SESSION_CLEANUP_ATTEMPTS ||
        attempts.some(attempt => {
          if (!attempt || !hash(attempt.commandHash) || attempt.commandHash === recovery.commandHash ||
            typeof attempt.processId !== "string" || !attempt.processId || attempt.processId.includes("\0") ||
            attempt.processId === checkpoint.processId || attempt.processId === recovery.processId ||
            attempt.exportFilesAbsent !== true) return true;
          if (attempt.state === "missing") return Object.keys(attempt).length !== 5 || attempt.rpcCode !== 5;
          if (attempt.state !== "failed" || Object.keys(attempt).length !== 9) return true;
          const stderr = `AX Session recovery export is unconfirmed; stage=${attempt.stage}\n`;
          return !Number.isSafeInteger(attempt.osPid) || attempt.osPid <= 1 || attempt.exitCode !== 75 ||
            !AX_SESSION_CLEANUP_FAILURE_STAGES.includes(attempt.stage) || attempt.exportFilesAbsent !== true ||
            attempt.stderrBytes !== Buffer.byteLength(stderr) || attempt.stderrHash !== createHash("sha256").update(stderr).digest("hex");
        }) || new Set(attempts.map(attempt => attempt.commandHash)).size !== attempts.length ||
        new Set(attempts.map(attempt => attempt.processId)).size !== attempts.length)) {
      throw new Error("Invalid AX Session cleanup maintenance attempt history");
    }
  }
  return checkpoint;
}

function assertStoredExecution(checkpoint: RunnerExecutionCheckpoint) {
  const prepared = { ...checkpoint, phase: "prepared" as const, revision: 0, processId: undefined, exitCode: undefined, offsets: { stdout: 0, stderr: 0 } };
  assertRunnerExecutionCheckpoint(undefined, prepared);
  // starting intentionally has no self-transition: validate it from prepared.
  if (checkpoint.phase === "starting") {
    if (checkpoint.revision < 1) throw new Error("Invalid saved AX Session starting revision");
    assertRunnerExecutionCheckpoint({ ...prepared, revision: checkpoint.revision - 1 }, checkpoint);
  } else {
    // Other self-transitions check process identity, exit receipt and byte offsets.
    assertRunnerExecutionCheckpoint(checkpoint, { ...checkpoint, revision: checkpoint.revision + 1 });
  }
}

async function owned(tx: Prisma.TransactionClient, input: SessionClaim) {
  const row = await tx.axSessionRuntime.findUnique({ where: { sessionId: input.sessionId } });
  if (!row || row.gitlabUserId !== input.gitlabUserId || row.runOwner !== input.runOwner || row.runClaimUntil <= await databaseNow(tx)) throw new Error("AX Session requires its live runtime claim");
  return row;
}

async function lockedSession(tx: Prisma.TransactionClient, input: SessionIdentity) {
  const tasks = await tx.$queryRaw<Array<{ id: string; runOwner: string | null }>>(Prisma.sql`SELECT id, "runOwner" FROM "Task" WHERE id = ${input.taskId} FOR UPDATE`);
  if (!tasks.length || tasks[0]!.runOwner?.startsWith("ax-retirement-")) throw new Error("AX Session task is unavailable or retiring");
  // Existing close/user-binding updates also lock this row; keep validation stable through commit.
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "AgentSession" WHERE "taskId" = ${input.taskId} FOR UPDATE`);
  const session = await tx.agentSession.findUnique({ where: { taskId: input.taskId } });
  if (!session || session.id !== input.sessionId || session.gitlabUserId !== input.gitlabUserId) throw new Error("AX Session user identity changed");
  return session;
}

function validateIdentity(input: SessionIdentity) {
  if (!input.taskId || !input.sessionId || !Number.isSafeInteger(input.gitlabUserId) || input.gitlabUserId <= 0) throw new Error("Invalid AX Session identity");
}

function assertSessionRoute(input: SessionIdentity, checkpoint: AxSessionCheckpoint) {
  const pair = checkpoint.credentialGuest;
  if (pair && (pair.task.name !== axSessionCredentialGuestName(input.sessionId, input.gitlabUserId) ||
      (pair.appServer && pair.appServer.execution.executionId !== axSessionExecutionId(input.sessionId, input.gitlabUserId, "app-server")))) {
    throw new Error("AX Session credential Guest does not belong to this Session");
  }
  if (checkpoint.execution.task.name !== axSessionSandboxName(input.sessionId, input.gitlabUserId)) throw new Error("AX Session requires its user-isolated sandbox route");
}

async function databaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const rows = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
  return rows[0]!.now;
}
