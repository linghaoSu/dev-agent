import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { AxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import { withAxNodeGypCache } from "@ci-agent/runner/src/ax/node-gyp-cache.ts";
import type { AgentName } from "@ci-agent/shared";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { AppConfig } from "../../../config.ts";
import { isAxTerminalCleanupStatus, type AxTerminalCleanupStatus, type TaskQueueStore, type TaskStore } from "../../../store.ts";
import { assertInjectionUnderEnforce, type CredentialInjection } from "../../../credential-injection.ts";
import { axCredentialPrivatePath, readAxPrivateSourceFile } from "./ax-credential-files.ts";
import { credentialFilesFor, readCredentialTokenFields, credentialFingerprintForFiles, CURSOR_AUTH_FILE, OPENCODE_AUTH_FILE } from "../../../credential-storage.ts";
import { credentialContainerDir, credentialDirEnvKey } from "../../../runner-options.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import { AxCredentialWritebackRefusedError, axNativeCredentialKey, writeAxReservedCredential } from "./ax-credential-reservation.ts";
import { sameAxExecution } from "../execution/checkpoint.ts";
import { writeSecretFile } from "../../../file-write-queue.ts";
import { credentialServerDir } from "../../../credential-dirs.ts";
import { clearCredentialVerification } from "../../../credential-verify.ts";
import { axSessionExecutionId, axSessionStoppedForCleanup, ownedAxSessionRuntime, readAxSessionCheckpoint } from "../session/runtime.ts";
import { assertControlledBootstrapFailure, assertControlledRuntimeTransition, type ControlledRuntimeRecord } from "../../../task-control-runtime.ts";
import { codexBridgeBindingHash } from "../../../../../../packages/runner/src/codex-controlled-bridge.ts";
import { validateCodexControlledEnvironment } from "../../../../../../docker/codex-controlled-environment.mjs";
import { validateControlledRequestEnvironment } from "../../controlled-request-environment.ts";

type RefreshInput = {
  cleanupStatus?: AxTerminalCleanupStatus;
  store: Pick<TaskQueueStore, "getTask">; guest: AxGuestClient; taskId: string; runOwner: string;
  config: AppConfig; injection?: CredentialInjection; actualProvider: string; signal?: AbortSignal;
  /** Session-only stopped-writer authority; generic Task refresh still needs exit. */
  session?: { db: Parameters<typeof ownedAxSessionRuntime>[0]; sessionId: string; gitlabUserId: number };
};

/** Secret-bearing proposal only. Applying it requires a credential-wide lock and
 * a fresh fingerprint/claim check at commit; the in-process file queue is insufficient. */
export async function readAxCredentialRefresh(input: RefreshInput): Promise<{ status: "unchanged" | "already-persisted" | "not-oauth" } | {
  status: "refreshed"; sourceDir: string; filename: string; content: Buffer; expectedFingerprint: string;
}> {
  const task = await claimed(input);
  const resolved = providerResolvedFromTask(task);
  const controlled = controlledRecord(task.runnerExecution!);
  if (resolved?.actual !== input.actualProvider) throw new Error("AX credential refresh differs from the task provider");
  if (controlled?.bootstrapFailure && (resolved.actual !== "default" || !["oauth", "apiKey"].includes(resolved.nativeMethod ?? ""))) {
    throw new Error("AX bootstrap failure credential verification requires a native credential");
  }
  if (!controlled?.bootstrapFailure && (resolved.nativeMethod !== "oauth" || resolved.actual !== "default")) return { status: "not-oauth" };
  const injection = input.injection;
  assertInjectionUnderEnforce(injection, input.actualProvider);
  if (controlled?.bootstrapFailure && (!injection || injection.method !== (resolved.nativeMethod === "apiKey" ? "apikey" : "oauth"))) {
    throw new Error("AX bootstrap failure credential method differs from the task");
  }
  if (injection && (injection.agent !== task.agent || injection.credentialId !== resolved.credentialId)) {
    throw new Error("AX credential refresh differs from the task credential");
  }
  const sourceDir = injection ? injection.serverDir : credentialContainerDir(task.agent, input.config);
  if (!sourceDir || !path.isAbsolute(sourceDir)) throw new Error("AX credential refresh source is not server-readable");
  const execution = task.runnerExecution!.execution;
  // Recover baseline from the original authenticated request, never an agent-
  // writable baseline sidecar. Only its descriptor's hash is persisted in Task.
  const raw = await readGuest(execution.requestPath, 256 * 1024 * 1024);
  if (digest(raw) !== execution.requestHash) throw new Error("AX credential baseline request no longer matches its persisted hash");
  const request = parseRecord(raw);
  if (controlled && (controlled.plan.launch.taskId !== task.id || controlled.plan.launch.provider !== resolved.actual
    || controlled.plan.launch.credentialId !== resolved.credentialId
    || (controlled.plan.launch.sourceWorkspacePath ?? controlled.plan.launch.cwd) !== task.workspacePath)) {
    throw new Error("AX controlled credential attribution differs from the task");
  }
  const layout = credentialLayout(request, execution, task.agent, controlled);
  const home = `${execution.directory}/private${layout.prefix ? "/home" : ""}`;
  const expectedDir = path.posix.dirname(`${home}/${axCredentialPrivatePath(task.agent, credentialFilesFor(task.agent)[0]!)}`);
  const agentDir = task.agent === "opencode" ? `${home}/.config/opencode` : task.agent === "cursor" ? `${home}/.cursor` : expectedDir;
  const env = layout.env;
  if (request.version !== 1 || request.executionId !== execution.executionId || !Array.isArray(request.files) ||
      env?.CI_AGENT_RUNNER_AGENT !== task.agent || env?.[credentialDirEnvKey(task.agent)] !== agentDir) {
    throw new Error("AX credential baseline does not describe this agent's private home");
  }
  const original = new Map<string, Buffer>();
  const current = new Map<string, Buffer>();
  for (const name of credentialFilesFor(task.agent)) {
    const target = `${layout.prefix}${axCredentialPrivatePath(task.agent, name)}`;
    const matching = request.files.filter((file: unknown) => file && typeof file === "object" && (file as { path?: unknown }).path === target);
    if (matching.length > 1) throw new Error("Duplicate AX credential baseline file");
    if (matching.length) {
      const encoded = (matching[0] as Record<string, unknown>).content;
      if (typeof encoded !== "string" || encoded.length > 1_398_104 || Buffer.from(encoded, "base64").toString("base64") !== encoded) {
        throw new Error("Invalid AX credential baseline content");
      }
      original.set(name, Buffer.from(encoded, "base64"));
    }
    const content = await readAxPrivateSourceFile(sourceDir, name);
    if (content !== undefined) current.set(name, content);
  }
  const filename = { codex: "auth.json", claude: ".credentials.json", opencode: OPENCODE_AUTH_FILE, cursor: CURSOR_AUTH_FILE }[task.agent];
  if (!original.has(filename)) throw new Error("AX OAuth baseline file is missing");
  const content = await readGuest(`${home}/${axCredentialPrivatePath(task.agent, filename)}`, 1024 * 1024);
  parseRecord(content);
  const expectedFingerprint = credentialFingerprintForFiles(task.agent, original);
  const refreshed = new Map(original).set(filename, content);
  const currentFingerprint = credentialFingerprintForFiles(task.agent, current);
  const refreshedFingerprint = credentialFingerprintForFiles(task.agent, refreshed);
  const latest = await claimed(input);
  if (latest.runnerExecution!.execution.requestHash !== execution.requestHash ||
      latest.runnerExecution!.execution.executionId !== execution.executionId) throw new Error("AX credential refresh execution changed");
  const latestResolved = providerResolvedFromTask(latest);
  if (latest.agent !== task.agent || latestResolved?.actual !== resolved.actual || latestResolved?.nativeMethod !== resolved.nativeMethod ||
      latestResolved?.credentialId !== resolved.credentialId) throw new Error("AX credential attribution changed during refresh");
  if (controlled?.bootstrapFailure) {
    if (currentFingerprint !== expectedFingerprint || refreshedFingerprint !== expectedFingerprint) {
      throw new Error("AX bootstrap failure credential must remain unchanged from launch");
    }
    // The failed bootstrap has no native refresh authority, including a source
    // replacement while the bounded Guest read was pending.
    const latestSource = new Map<string, Buffer>();
    for (const name of credentialFilesFor(task.agent)) {
      const value = await readAxPrivateSourceFile(sourceDir, name);
      if (value !== undefined) latestSource.set(name, value);
    }
    if (credentialFingerprintForFiles(task.agent, latestSource) !== expectedFingerprint) {
      throw new Error("AX bootstrap failure source credential changed during verification");
    }
    return { status: "unchanged" };
  }
  if (currentFingerprint === refreshedFingerprint && refreshedFingerprint !== expectedFingerprint) return { status: "already-persisted" };
  if (currentFingerprint !== expectedFingerprint) {
    throw new AxCredentialWritebackRefusedError("changed", "AX source credential changed since launch; refresh must not overwrite it");
  }
  if (refreshedFingerprint === expectedFingerprint) return { status: "unchanged" };
  return { status: "refreshed", sourceDir, filename, content, expectedFingerprint };

  async function readGuest(filename: string, limit: number): Promise<Buffer> {
    return readGuestFile(input.guest, execution, filename, limit, input.signal);
  }
}

/** Call only after acquiring before the launch snapshot and binding before StartProcess.
 * All manual writers must share this reservation; an out-of-band file editor is not fenced. */
export async function persistAxCredentialRefresh(
  db: Parameters<typeof writeAxReservedCredential>[0],
  reservation: Parameters<typeof writeAxReservedCredential>[1],
  input: RefreshInput & { store: Pick<TaskStore, "getTask" | "updateCredential"> },
): Promise<"written" | "already-completed"> {
  const task = await claimed(input);
  const resolved = providerResolvedFromTask(task);
  const injection = input.injection;
  if (reservation.taskId !== input.taskId || reservation.runOwner !== input.runOwner || reservation.cleanupStatus !== input.cleanupStatus ||
      reservation.key !== axNativeCredentialKey(task.agent, injection?.credentialId) ||
      (input.session && (reservation.session?.sessionId !== input.session.sessionId || reservation.session.gitlabUserId !== input.session.gitlabUserId ||
        reservation.attemptId !== task.runnerExecution!.execution.executionId))) {
    throw new Error("AX credential refresh reservation differs from the task credential");
  }
  if (resolved?.actual !== "default" || resolved.nativeMethod !== "oauth") throw new Error("AX credential writeback requires native OAuth");
  assertInjectionUnderEnforce(injection, input.actualProvider);
  if (injection && (injection.agent !== task.agent || injection.credentialId !== resolved.credentialId)) {
    throw new Error("AX credential refresh differs from the task credential");
  }
  await scopeStillUsable();
  return writeAxReservedCredential(db, reservation, async () => {
    const proposal = await readAxCredentialRefresh(input);
    if (proposal.status !== "refreshed") {
      if (controlledRecord(task.runnerExecution!)?.bootstrapFailure) await scopeStillUsable();
      return;
    }
    // Guest reads can take arbitrarily long. Re-read the server source AFTER
    // them, under the durable reservation, immediately before the atomic write.
    const current = new Map<string, Buffer>();
    for (const name of credentialFilesFor(task.agent)) {
      const value = await readAxPrivateSourceFile(proposal.sourceDir, name);
      if (value !== undefined) current.set(name, value);
    }
    if (credentialFingerprintForFiles(task.agent, current) !== proposal.expectedFingerprint) {
      throw new AxCredentialWritebackRefusedError("changed", "AX source credential changed before writeback; refresh must not overwrite it");
    }
    const latest = await claimed(input);
    const latestResolved = providerResolvedFromTask(latest);
    if (latest.agent !== task.agent || !sameAxExecution(task.runnerExecution!.execution, latest.runnerExecution!.execution) ||
        latestResolved?.actual !== resolved.actual || latestResolved?.nativeMethod !== resolved.nativeMethod ||
        latestResolved?.credentialId !== resolved.credentialId) throw new Error("AX credential attribution changed before writeback");
    await scopeStillUsable();
    input.signal?.throwIfAborted();
    // Clear before changing bytes: a crash between filesystem and DB writes
    // must never leave a successful verdict attached to the previous secret.
    if (injection) await clearCredentialVerification(input.store, injection.credentialId, { fingerprint: null });
    await writeSecretFile(path.join(proposal.sourceDir, proposal.filename), proposal.content);
    if (injection) await clearCredentialVerification(input.store, injection.credentialId, {
      fingerprint: credentialFingerprintForFiles(task.agent, current.set(proposal.filename, proposal.content)),
    });
  });

  async function scopeStillUsable() {
    if (!injection) return;
    const credential = await db.agentCredential.findUnique({ where: { id: injection.credentialId },
      select: { agent: true, method: true, disabledReason: true, storageDir: true } });
    const message = "AX credential writeback source is no longer an active native credential";
    if (!credential) throw new AxCredentialWritebackRefusedError("deleted", message);
    if (credential.agent !== task.agent || credential.method !== "oauth") throw new Error(message);
    if (credential.disabledReason !== null) throw new AxCredentialWritebackRefusedError("disabled", message);
    if (!injection.serverDir || path.resolve(credentialServerDir(input.config, credential.storageDir ?? injection.credentialId)) !== path.resolve(injection.serverDir)) {
      throw new AxCredentialWritebackRefusedError("moved", message);
    }
  }
}

/** Reuse the local extractor via private, short-lived files. Controlled runtime
 * reads may also run before shutdown to redact live output; they never grant
 * credential writeback or release authority. No auth bytes reach logs/errors. */
export async function readAxExecutionCredentialTokens(guest: AxGuestClient, execution: AxExecution, agent: AgentName,
  controlled?: ControlledRuntimeRecord): Promise<string[]> {
  const directory = await mkdtemp(path.join(tmpdir(), "ax-cleanup-auth-"));
  try {
    const raw = await readGuestFile(guest, execution, execution.requestPath, 256 * 1024 * 1024);
    if (digest(raw) !== execution.requestHash) throw new Error("AX cleanup request hash changed");
    const request = parseRecord(raw);
    const layout = credentialLayout(request, execution, agent, controlled);
    if (request.version !== 1 || request.executionId !== execution.executionId || !Array.isArray(request.files) ||
        layout.env.CI_AGENT_RUNNER_AGENT !== agent) throw new Error("AX cleanup request differs from the agent");
    // Actor write auth belongs to the sealed launch too; the user's current
    // OAuth token may differ when another Worker resumes or cleans up logs.
    const env = layout.env;
    const tokens = ["GITLAB_TOKEN", "GITLAB_FE_PR_TOKEN"].flatMap(key => typeof env[key] === "string" && env[key] ? [env[key] as string] : []);
    for (const source of ["baseline", "current"] as const) {
      const dir = path.join(directory, source); await mkdir(dir, { mode: 0o700 });
      for (const name of credentialFilesFor(agent)) {
        const target = `${layout.prefix}${axCredentialPrivatePath(agent, name)}`;
        let content: Buffer | undefined;
        if (source === "baseline") {
          const matches = request.files.filter((file: unknown) => file && typeof file === "object" && (file as { path?: unknown }).path === target);
          if (matches.length > 1) throw new Error("Duplicate AX cleanup credential file");
          if (matches.length) {
            const encoded = (matches[0] as Record<string, unknown>).content;
            if (typeof encoded !== "string" || encoded.length > 1_398_104 || Buffer.from(encoded, "base64").toString("base64") !== encoded) throw new Error("Invalid AX cleanup credential file");
            content = Buffer.from(encoded, "base64");
          }
        } else {
          try { content = await readGuestFile(guest, execution, `${execution.directory}/private/${target}`, 1024 * 1024); }
          catch (error) { if (!(error && typeof error === "object" && "code" in error && error.code === 5)) throw error; }
        }
        if (content) {
          await mkdir(path.dirname(path.join(dir, name)), { recursive: true, mode: 0o700 });
          await writeFile(path.join(dir, name), content, { mode: 0o600 });
        }
      }
      tokens.push(...await readCredentialTokenFields(dir, agent));
    }
    return [...new Set(tokens)];
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function readGuestFile(guest: AxGuestClient, execution: AxExecution, filename: string, limit: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of guest.readFile(execution.task, filename, signal)) {
    size += chunk.length;
    if (size > limit) throw new Error("AX cleanup credential input exceeds its size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function claimed(input: RefreshInput) {
  input.signal?.throwIfAborted();
  const record = await input.store.getTask(input.taskId);
  if (input.cleanupStatus !== undefined && !isAxTerminalCleanupStatus(input.cleanupStatus)) throw new Error("Invalid AX terminal cleanup status");
  if (!record || record.status !== (input.cleanupStatus ?? "RUNNING") || record.runOwner !== input.runOwner ||
      !(Date.parse(record.runClaimUntil ?? "") > Date.now()) || !record.runnerExecution ||
      (!input.session && record.runnerExecution.phase !== "exited")) {
    throw new Error("AX credential refresh requires a live claim and confirmed execution exit");
  }
  const controlled = controlledRecord(record.runnerExecution);
  if (controlled) {
    assertControlledRuntimeTransition(controlled, controlled);
    if (controlled.bootstrapFailure) {
      assertControlledBootstrapFailure(controlled);
      if ((record.approvalActor ?? record.triggerActor)?.gitlabUserId !== controlled.plan.launch.userId) {
        throw new Error("AX bootstrap failure credential actor differs from the task");
      }
    }
    const owner = controlled.bootstrapFailure?.owner ?? controlled.shutdown?.receipt?.owner;
    if (input.session || record.agent !== "codex" || controlled.phase !== "exited" || (!controlled.bootstrapFailure && controlled.shutdown?.state !== "CONFIRMED")
      || !sameAxExecution(controlled.plan.execution, record.runnerExecution.execution)
      || record.runnerExecution.processId !== controlled.processId || record.runnerExecution.exitCode !== owner?.exitCode
      || !isDeepStrictEqual(record.runnerExecution.offsets, owner?.offsets)) {
      throw new Error("AX controlled credential refresh requires its confirmed shutdown");
    }
  }
  if (input.session) {
    const runtime = await ownedAxSessionRuntime(input.session.db, { taskId: input.taskId, runOwner: input.runOwner,
      sessionId: input.session.sessionId, gitlabUserId: input.session.gitlabUserId });
    const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
    const appServerId = axSessionExecutionId(input.session.sessionId, input.session.gitlabUserId, "app-server");
    const paired = record.runnerExecution.execution.executionId === appServerId;
    const source = paired ? checkpoint.credentialGuest?.appServer : checkpoint;
    if (!source || (paired && (checkpoint.credentialGuest?.phase !== "ready" || source.phase !== "exited")) ||
        !axSessionStoppedForCleanup(source) || !isDeepStrictEqual(source, record.runnerExecution)) {
      throw new Error("AX Session credential refresh requires its exact stopped-writer proof");
    }
  }
  return record;
}

function controlledRecord(checkpoint: NonNullable<Awaited<ReturnType<TaskQueueStore["getTask"]>>>["runnerExecution"]): ControlledRuntimeRecord | undefined {
  return (checkpoint as typeof checkpoint & { controlledRuntime?: ControlledRuntimeRecord })?.controlledRuntime;
}

/** Verify the controlled launch format without returning any environment or credentials. */
export function validateSealedAxControlledRequest(raw: Buffer, execution: AxExecution, controlled: ControlledRuntimeRecord): void {
  if (digest(raw) !== execution.requestHash) throw new Error("AX controlled request hash differs from its checkpoint");
  const request = parseRecord(raw);
  credentialLayout(request, execution, "codex", controlled);
}

/** Only the trusted runtime checkpoint can select this second, fixed layout.
 * Paths and environment come from the original hash-bound request; mutable
 * launch/capsule files in the Guest never establish a credential baseline. */
function credentialLayout(request: Record<string, unknown>, execution: AxExecution, agent: AgentName,
  controlled?: ControlledRuntimeRecord): { prefix: "" | "home/"; env: Record<string, unknown> } {
  const home = `${execution.directory}/private/home`;
  const daemon = ["node", "/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", `${execution.directory}/private/bridge`];
  const cachedDaemon = withAxNodeGypCache(daemon, home, path.posix.join(home, ".cache"));
  if (!controlled) {
    if ((Array.isArray(request.command) && request.command.includes("/opt/ci-agent/codex-controlled-bridge.mjs")) ||
        isDeepStrictEqual(request.command, cachedDaemon)) {
      throw new Error("AX controlled credential request requires its trusted checkpoint");
    }
    return { prefix: "", env: request.env as Record<string, unknown> ?? {} };
  }
  assertControlledRuntimeTransition(controlled, controlled);
  if (controlled.bootstrapFailure) assertControlledBootstrapFailure(controlled);
  const plan = controlled.plan;
  if (agent !== "codex" || !["running", "exited"].includes(controlled.phase) || (!controlled.bootstrapFailure && (!controlled.frozen || !controlled.isolationRoles))
    || plan.launch.backend !== "ax" || !sameAxExecution(plan.execution, execution)
    || plan.bridgeLaunch.binding.home !== home || request.version !== 1 || request.executionId !== execution.executionId
    || request.cwd !== plan.launch.cwd || !(isDeepStrictEqual(request.command, daemon) || isDeepStrictEqual(request.command, cachedDaemon))
    || request.stdinMode !== undefined || request.stdinFile !== undefined || request.stdinSha256 !== undefined
    || !Array.isArray(request.files) || request.files.length > 10_003) {
    throw new Error("AX controlled credential request differs from its runtime");
  }
  const files = request.files as Array<Record<string, unknown>>, seen = new Set<string>();
  if (files.some(file => {
    if (!file || typeof file.path !== "string" || !file.path || file.path.includes("\\") || file.path.includes("\0")
      || path.posix.isAbsolute(file.path) || file.path.split("/").some(part => !part || part === "." || part === "..")
      || seen.has(file.path)) return true;
    seen.add(file.path); return false;
  })) throw new Error("Invalid AX controlled credential private files");
  const readSealed = (filename: string, limit: number) => {
    const file = files.find(file => file.path === filename), encoded = file?.content;
    if (!file || file.executable === true || typeof encoded !== "string" || encoded.length > Math.ceil(limit / 3) * 4
      || Buffer.from(encoded, "base64").toString("base64") !== encoded) throw new Error("Invalid AX controlled credential sealed file");
    const content = Buffer.from(encoded, "base64");
    if (content.length > limit) throw new Error("Invalid AX controlled credential sealed file");
    return content;
  };
  const launch = parseRecord(readSealed("bridge/launch.json", 64 * 1024));
  if (!isDeepStrictEqual(launch, plan.bridgeLaunch)) throw new Error("AX controlled credential launch differs from its checkpoint");
  const descriptor = launch.environment as { sha256?: unknown } | undefined;
  const scope = { bindingHash: codexBridgeBindingHash(plan.bridgeLaunch.binding), home };
  let env: Record<string, unknown> = { HOME: home, CODEX_HOME: `${home}/.codex`, CI_AGENT_RUNNER_AGENT: "codex" };
  let capsule: unknown = { version: 1, bindingHash: scope.bindingHash, env };
  if (descriptor !== undefined) {
    if (!descriptor || Object.keys(descriptor).length !== 1 || typeof descriptor.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(descriptor.sha256)) {
      throw new Error("Invalid AX controlled credential environment descriptor");
    }
    const raw = readSealed("bridge/task-env.json", 256 * 1024);
    if (digest(raw) !== descriptor.sha256) throw new Error("AX controlled credential environment hash changed");
    capsule = parseRecord(raw);
    env = validateCodexControlledEnvironment(capsule, scope);
  } else if (seen.has("bridge/task-env.json")) throw new Error("AX controlled credential environment is not bound");
  validateControlledRequestEnvironment(request.env, capsule, scope);
  if (env.HOME !== home || env.CODEX_HOME !== `${home}/.codex` || env.CI_AGENT_RUNNER_AGENT !== "codex") {
    throw new Error("AX controlled credential environment differs from its private home");
  }
  return { prefix: "home/", env };
}

function digest(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function parseRecord(value: Buffer): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* Never expose JSON parser snippets containing credential bytes. */ }
  throw new Error("Invalid AX credential refresh JSON object");
}
