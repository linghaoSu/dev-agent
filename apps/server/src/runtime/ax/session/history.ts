import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createTaskRedactor, type Task } from "@ci-agent/shared";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { recoverAxExecution, type AxPrivateFile } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxSessionHistory } from "../../../ax-session-types.ts";
import type { TaskStore } from "../../../store.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import { readAxMrAgentResult } from "../../../ax-credential-reservation.ts";
import { sameAxExecution } from "../../../ax-execution.ts";
import { validateSealedAxControlledRequest } from "../../../ax-credential-refresh.ts";
import { assertControlledRuntimeTransition } from "../../../task-control-runtime.ts";
import type { ControlledRuntimeRecord } from "../../../task-control-types.ts";
import type { PrismaClient } from "@prisma/client";
import { ownedAxSessionRuntime, readAxSessionCheckpoint } from "../../../ax-session-runtime.ts";

interface SealedRequest { version: number; executionId: string; cwd: string; env: Record<string, string>; files: Array<{ path?: string; content: string }> }
export type { AxSessionHistory } from "../../../ax-session-types.ts";
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 32 * 1024 * 1024;
function invalid(): never { throw new Error("AX Session history is invalid or its source identity changed"); }
const missing = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 5;
const hash = (content: Buffer) => createHash("sha256").update(content).digest("hex");

async function read(guest: AxGuestClient, execution: NonNullable<Task["runnerExecution"]>["execution"], filename: string, limit: number, signal?: AbortSignal) {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of guest.readFile(execution.task, filename, signal)) {
    bytes += chunk.length; if (bytes > limit) invalid(); chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Values from the sealed launch, never a shared or newly selected auth home. */
export function axHistorySecrets(request: Pick<SealedRequest, "env" | "files">): string[] {
  const secrets: string[] = [];
  const collect = (value: unknown, key = "", depth = 0): void => {
    if (depth > 32) invalid();
    if (typeof value === "string" && value.length >= 8 && /token|key|secret|access|refresh|password|grant|credential/i.test(key)) secrets.push(value);
    else if (value && typeof value === "object") Object.entries(value).forEach(([name, item]) => collect(item, name, depth + 1));
  };
  for (const [key, value] of Object.entries(request.env)) {
    collect(value, key);
    let decoded: unknown;
    try { decoded = JSON.parse(value); } catch { continue; }
    collect(decoded);
  }
  for (const file of request.files) {
    if (file.path?.startsWith(".codex/sessions/")) continue;
    const value = Buffer.from(file.content, "base64").toString("utf8");
    let decoded: unknown;
    try { decoded = JSON.parse(value); } catch { if (value.trim().length >= 8) secrets.push(value.trim()); continue; }
    collect(decoded);
  }
  return secrets;
}

/** Source is always loaded from the store: SessionManager projects the attached
 * actor onto its input Task, which must never grant access to another user's history. */
export async function prepareAxSessionHistory(input: {
  store: Pick<TaskStore, "getTask" | "getMergeRequestLifecycle">; guest: AxGuestClient;
  task: Task; gitlabUserId: number; sessionId: string; workspace: string; headSha: string;
  provider: "default" | "copilot" | "custom"; credentialId?: string; nativeMethod?: "apiKey" | "oauth" | "unknown";
  currentSecrets: string[]; signal?: AbortSignal;
  readSource?: (source: Task, read: (signal: AbortSignal) => Promise<AxSessionHistory>) => Promise<AxSessionHistory>;
}): Promise<AxSessionHistory> {
  const fresh = (reason: string): AxSessionHistory => ({ status: "fresh", reason, files: [] });
  input.signal?.throwIfAborted();
  if (input.task.agent !== "codex") return fresh("agent_has_no_history_adapter");
  const source = await input.store.getTask(input.task.id);
  if (!source || source.agent !== "codex" || source.project.id !== input.task.project.id ||
      source.mergeRequest?.iid !== input.task.mergeRequest?.iid || source.issue?.iid !== input.task.issue?.iid ||
      source.headSha !== input.task.headSha || source.generation !== input.task.generation) invalid();
  if ((source.approvalActor ?? source.triggerActor)?.gitlabUserId !== input.gitlabUserId) return fresh("source_user_differs_or_unknown");
  const provider = providerResolvedFromTask(source);
  if (!input.credentialId || !provider?.credentialId) return fresh("source_credential_binding_unknown");
  const sameCodexKey = provider.actual === "custom" && provider.gateway === "codex-apikey" &&
    input.provider === "default" && input.nativeMethod === "apiKey";
  if ((provider.actual !== input.provider && !sameCodexKey) || provider.credentialId !== input.credentialId) {
    return fresh("source_credential_or_provider_differs");
  }
  if (!source.headSha || source.headSha !== input.headSha) return fresh("source_head_differs_or_unknown");
  if (source.mergeRequest) {
    const lifecycle = await input.store.getMergeRequestLifecycle(source.project.id, source.mergeRequest.iid);
    if (lifecycle && (lifecycle.status !== "OPEN" || (source.generation ?? 1) !== lifecycle.generation ||
        (lifecycle.headSha !== undefined && lifecycle.headSha !== source.headSha))) return fresh("source_lifecycle_changed");
  }
  const checkpoint = source.runnerExecution;
  if (!checkpoint || checkpoint.phase !== "exited" || !["COMPLETED", "FAILED", "CANCELLED"].includes(source.status)) return fresh("source_execution_not_confirmed");
  let execution = checkpoint.execution, exitCode = checkpoint.exitCode!;
  const nativeValue = (source.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult;
  if (nativeValue !== undefined) {
    // Postflight workspace operations replace the latest checkpoint, while the
    // confirmed agent execution and its provider snapshot remain on the Task.
    let native: ReturnType<typeof readAxMrAgentResult>;
    try { native = readAxMrAgentResult(nativeValue as Parameters<typeof readAxMrAgentResult>[0]); } catch { invalid(); }
    if (!native || !sameAxExecution(nativeValue as typeof native.execution, native.execution) ||
        native.execution.task.name !== checkpoint.execution.task.name ||
        native.execution.task.atespace !== checkpoint.execution.task.atespace) invalid();
    const nativeProvider = providerResolvedFromTask({ payload: { providerResolved: native.providerResolved } });
    if (!nativeProvider?.credentialId) return fresh("source_credential_binding_unknown");
    if (nativeProvider.actual !== provider.actual || nativeProvider.credentialId !== provider.credentialId ||
        nativeProvider.nativeMethod !== provider.nativeMethod || nativeProvider.gateway !== provider.gateway) return fresh("source_credential_or_provider_differs");
    execution = native.execution; exitCode = native.exitCode;
  }
  const controlled = (checkpoint as typeof checkpoint & { controlledRuntime?: ControlledRuntimeRecord }).controlledRuntime;
  if (controlled !== undefined) {
    const exit = controlled?.shutdown?.receipt?.owner;
    if (controlled?.phase !== "exited" || controlled.shutdown?.state !== "CONFIRMED" || !exit) invalid();
    try {
      assertControlledRuntimeTransition(controlled, controlled);
      const { plan } = controlled;
      const launch = plan.launch;
      if (!sameAxExecution(checkpoint.execution, execution) || !sameAxExecution(plan.execution, execution) ||
          exit.processId !== checkpoint.processId || exit.exitCode !== exitCode ||
          launch.backend !== "ax" || launch.writeScope !== undefined ||
          launch.taskId !== source.id || launch.userId !== input.gitlabUserId ||
          !isDeepStrictEqual(launch.route, execution.task) || launch.cwd !== source.workspacePath ||
          launch.provider !== provider.actual || launch.provider !== input.provider || launch.credentialId !== input.credentialId) invalid();
    } catch { invalid(); }
    const verifySource = async (signal?: AbortSignal) => {
      try {
        const result = await read(input.guest, execution, path.posix.join(execution.directory, "result.json"), 16 * 1024, signal);
        if (hash(result) !== exit.resultHash) invalid();
        const receipt = JSON.parse(result.toString("utf8"));
        if (receipt?.version !== 1 || receipt.executionId !== execution.executionId || receipt.requestHash !== execution.requestHash ||
            receipt.exitCode !== exitCode || receipt.outputLimitExceeded !== undefined) invalid();
        const raw = await read(input.guest, execution, execution.requestPath, 16 * 1024 * 1024, signal);
        validateSealedAxControlledRequest(raw, execution, controlled);
      } catch {
        signal?.throwIfAborted();
        invalid();
      }
      // Controlled bridge requests deliberately omit CI_AGENT_RUNNER_AGENT.
      // The Guest history exporter therefore never produces their rollout manifest.
      return fresh("source_controlled_history_not_exported");
    };
    const history = input.readSource ? await input.readSource(source, verifySource) : await verifySource(input.signal);
    input.signal?.throwIfAborted();
    await assertAxSessionHistorySource(input.store, source);
    return history;
  }
  const readSource = (signal?: AbortSignal) => readAxExecutionSessionHistory({ ...input, signal, task: source, execution,
    exitCode, sourceWorkspace: source.workspacePath! });
  const history = input.readSource ? await input.readSource(source, readSource) : await readSource(input.signal);
  if (history.status === "resumed") {
    input.signal?.throwIfAborted();
    await assertAxSessionHistorySource(input.store, source);
  }
  return history;
}

export async function assertAxSessionHistorySource(store: Pick<TaskStore, "getTask" | "getMergeRequestLifecycle">, source: Task, allowHeadAdvance = false) {
  if (!isDeepStrictEqual(axSessionHistorySourceBinding(source), axSessionHistorySourceBinding(await store.getTask(source.id)))) invalid();
  if (source.mergeRequest) {
    const lifecycle = await store.getMergeRequestLifecycle(source.project.id, source.mergeRequest.iid);
    if (lifecycle && (lifecycle.status !== "OPEN" || (source.generation ?? 1) !== lifecycle.generation)) invalid();
    if (lifecycle?.headSha !== undefined && lifecycle.headSha !== source.headSha) {
      if (allowHeadAdvance && /^[a-f0-9]{40}$/.test(lifecycle.headSha)) return false;
      invalid();
    }
  }
  return true;
}

export function axSessionHistorySourceBinding(task: Task | undefined) {
  return task && { id: task.id, agent: task.agent, status: task.status,
    project: task.project, mergeRequest: task.mergeRequest, issue: task.issue, headSha: task.headSha, generation: task.generation,
    workspacePath: task.workspacePath, actor: task.approvalActor ?? task.triggerActor,
    provider: providerResolvedFromTask(task), checkpoint: task.runnerExecution,
    nativeResult: (task.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult };
}

function redactHistoryValue(value: any, redact: (value: string) => string, depth = 0): any {
  if (depth > 64) invalid();
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(item => redactHistoryValue(item, redact, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactHistoryValue(item, redact, depth + 1)]));
  }
  return value;
}

/** Transport/parser only. The caller must establish source authorization and an
 * owned confirmed exit before reading. Business and user Session histories share
 * the same bounded manifest validation; user Session access does not use actors. */
type HistoryReadInput = {
  guest: AxGuestClient; task: Task; execution: NonNullable<Task["runnerExecution"]>["execution"];
  sourceWorkspace: string; workspace: string;
  /** The user Session's ids, recorded in the promoted history; a business task (ax-task-session-history.ts) has none. */
  sessionId?: string; gitlabUserId?: number;
  credentialId?: string; currentSecrets: string[]; signal?: AbortSignal; requestLimit?: number;
};
export async function readAxExecutionSessionHistory(input: HistoryReadInput & { exitCode: number }): Promise<AxSessionHistory> {
  const receipt = await recoverAxExecution(input.guest, input.execution, { signal: input.signal });
  if (!receipt || receipt.exitCode !== input.exitCode) invalid();
  return readValidatedHistory(input);
}

/** Private Session cleanup path: a verified one-shot maintenance export, never
 * a replacement receipt for a business execution. */
export async function readClosedAxSessionHistory(input: HistoryReadInput & { sessionId: string; gitlabUserId: number; db: PrismaClient; runOwner: string }): Promise<AxSessionHistory> {
  const claim = { taskId: input.task.id, sessionId: input.sessionId, gitlabUserId: input.gitlabUserId, runOwner: input.runOwner };
  const saved = readAxSessionCheckpoint((await ownedAxSessionRuntime(input.db, claim)).checkpointJson);
  const recovery = saved.cleanupRecovery;
  if (!recovery || recovery.phase !== "confirmed" || !isDeepStrictEqual(saved.execution, input.execution)) invalid();
  const proof = await read(input.guest, input.execution, path.posix.join(input.execution.directory, "session-cleanup-export.json"), 64 * 1024, input.signal);
  if (hash(proof) !== recovery.proofHash) invalid();
  const history = await readValidatedHistory(input, recovery.manifestHash);
  const latest = readAxSessionCheckpoint((await ownedAxSessionRuntime(input.db, claim)).checkpointJson);
  if (!isDeepStrictEqual(saved, latest)) invalid();
  return history;
}

async function readValidatedHistory(input: HistoryReadInput, manifestHash?: string): Promise<AxSessionHistory> {
  const source = input.task, execution = input.execution;
  const fresh = (reason: string): AxSessionHistory => ({ status: "fresh", reason, files: [] });
  const raw = await read(input.guest, execution, execution.requestPath, input.requestLimit ?? 16 * 1024 * 1024, input.signal);
  if (hash(raw) !== execution.requestHash) invalid();
  let request: SealedRequest;
  try { request = JSON.parse(raw.toString("utf8")); } catch { invalid(); }
  if (request.version !== 1 || request.executionId !== execution.executionId || request.env?.CI_AGENT_RUNNER_AGENT !== "codex" ||
      typeof request.env !== "object" || Array.isArray(request.env) || Object.values(request.env).some(value => typeof value !== "string") ||
      request.cwd !== input.sourceWorkspace || !Array.isArray(request.files) ||
      request.files.some(file => typeof file?.content !== "string" || Buffer.from(file.content, "base64").toString("base64") !== file.content)) invalid();
  let manifest: { version: number; executionId: string; requestHash: string; agent: string; cwd: string; status: string;
    files: Array<{ path: string; sessionId: string; sha256: string; content: string }> };
  try {
    const bytes = await read(input.guest, execution, path.posix.join(execution.directory, "session-history.json"), 48 * 1024 * 1024, input.signal);
    if (manifestHash !== undefined && hash(bytes) !== manifestHash) invalid();
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch (error) { if (missing(error)) return fresh("source_history_not_exported"); throw new Error("AX Session history manifest cannot be validated"); }
  if (manifest.version !== 1 || manifest.executionId !== execution.executionId || manifest.requestHash !== execution.requestHash ||
      manifest.agent !== "codex" || manifest.cwd !== request.cwd || !Array.isArray(manifest.files) || manifest.files.length > 64 ||
      !["available", "empty", "unavailable"].includes(manifest.status)) invalid();
  if (manifest.status !== "available") {
    if (manifest.files.length) invalid();
    return fresh(`source_history_${manifest.status}`);
  }
  if (!manifest.files.length) invalid();
  const redactor = createTaskRedactor({ secrets: [...input.currentSecrets, ...axHistorySecrets(request)] });
  const names = new Set<string>(); let total = 0;
  const candidates: Array<{ file: AxPrivateFile; sessionId: string; timestamp: number }> = [];
  for (const file of manifest.files) {
    if (typeof file.path !== "string" || !file.path.startsWith(".codex/sessions/") || !file.path.endsWith(".jsonl") ||
        file.path.includes("\\") || file.path.includes("\0") || file.path.split("/").some(part => !part || part === "." || part === "..") ||
        file.path.split("/").length > 11 || names.has(file.path) || typeof file.content !== "string" || file.content.length > Math.ceil(MAX_FILE / 3) * 4) invalid();
    names.add(file.path);
    const content = Buffer.from(file.content, "base64"); total += content.length;
    if (content.toString("base64") !== file.content || content.length > MAX_FILE || total > MAX_TOTAL || hash(content) !== file.sha256) invalid();
    if (!Buffer.from(content.toString("utf8")).equals(content)) invalid();
    const lines = content.toString("utf8").split("\n");
    let records: Array<Record<string, any>>;
    try { records = lines.filter(line => line.trim()).map(line => JSON.parse(line)); } catch { invalid(); }
    if (records.some(record => !record || typeof record !== "object" || Array.isArray(record))) invalid();
    const meta = records[0];
    if (meta?.type !== "session_meta" || meta.payload?.cwd !== request.cwd || meta.payload?.id !== file.sessionId ||
        typeof file.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(file.sessionId)) invalid();
    // Subagent conversations share cwd but are not the main task's conversation.
    if (!["exec", "cli"].includes(meta.payload.source)) continue;
    const timestamp = Date.parse(meta.timestamp);
    if (!Number.isFinite(timestamp)) invalid();
    records = records.map(record => redactHistoryValue(record, redactor.redact));
    const promoted = records[0]!;
    promoted.payload.id = file.sessionId;
    promoted.payload.cwd = input.workspace; promoted.payload.source = "cli"; promoted.payload.originator = "codex-tui";
    delete promoted.payload.ci_agent;
    promoted.payload.ciAgent = { taskId: source.id, projectId: source.project.id, mergeRequestIid: source.mergeRequest?.iid,
      issueIid: source.issue?.iid, headSha: source.headSha, generation: source.generation,
      credentialId: input.credentialId, gitlabUserId: input.gitlabUserId, agentSessionId: input.sessionId, sessionId: file.sessionId };
    for (const record of records) if (record.type === "turn_context" && record.payload?.cwd === request.cwd) record.payload.cwd = input.workspace;
    candidates.push({ file: { path: file.path, content: Buffer.from(records.map(record => JSON.stringify(record)).join("\n") + "\n") }, sessionId: file.sessionId, timestamp });
  }
  candidates.sort((left, right) => right.timestamp - left.timestamp || left.file.path.localeCompare(right.file.path));
  const selected = candidates[0];
  return selected ? { status: "resumed", sessionId: selected.sessionId, files: [selected.file] } : fresh("source_has_no_main_conversation");
}
