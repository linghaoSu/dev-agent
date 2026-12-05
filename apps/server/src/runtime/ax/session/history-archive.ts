import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { createTaskRedactor, type Task, type AxExecutionIdentity } from "@ci-agent/shared";
import { encrypt, decrypt } from "../../../token-cipher.ts";
import type { AxHistoryArchiveBinding, AxHistoryArchiveScope as Scope, AxSessionHistory, AxStagedSourceHistory } from "../../../ax-session-types.ts";
import { axSessionStoppedForCleanup, lockOwnedAxSessionRuntime, readAxSessionCheckpoint } from "../../../ax-session-runtime.ts";

export type { AxHistoryArchiveBinding } from "../../../ax-session-types.ts";
export const MAX_AX_HISTORY_ROLLOUT_BYTES = 8 * 1024 * 1024;
const MAX_ENVELOPE = 12 * 1024 * 1024;
const MAX_CIPHERTEXT = 17 * 1024 * 1024;
const digest = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
function invalid(): never { throw new Error("AX Session history archive identity or contents are invalid"); }

export function axHistoryArchiveKey(scope: Scope): string {
  if (!scope.taskId || !Number.isSafeInteger(scope.gitlabUserId) || scope.gitlabUserId <= 0 ||
      !["default", "copilot", "custom"].includes(scope.provider) || (scope.credentialId !== undefined && !scope.credentialId)) invalid();
  return digest(JSON.stringify([scope.taskId, scope.gitlabUserId, scope.credentialId ?? null, scope.provider]));
}

function validateDestination(workspace: string, sessionId: string) {
  if (typeof workspace !== "string" || !/^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(workspace) ||
      [".", ".."].includes(workspace.split("/").at(-1)!) || typeof sessionId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) invalid();
}

// Database JSON omits optional undefined properties, so compare its canonical form.
const canonicalBinding = (binding: AxHistoryArchiveBinding): AxHistoryArchiveBinding => JSON.parse(JSON.stringify(binding));

function validateBinding(binding: AxHistoryArchiveBinding) {
  if (!binding || typeof binding !== "object") invalid();
  axHistoryArchiveKey(binding);
  try { readAxSessionCheckpoint({ backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 }, execution: binding.execution } as unknown as Prisma.JsonValue); } catch { invalid(); }
  validateDestination(binding.workspace, binding.sourceSessionId);
  if (binding.version !== 1 || !Number.isSafeInteger(binding.projectId) || binding.projectId <= 0 ||
      [binding.mergeRequestIid, binding.issueIid, binding.generation].some(value => value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) ||
      !binding.execution || !/^[a-f0-9]{64}$/.test(binding.execution.requestHash) || !binding.execution.executionId ||
      [binding.headSha, binding.workspaceHeadSha].some(value => value !== undefined && !/^[a-f0-9]{40}$/.test(value))) invalid();
}

/** Canonical envelope binds encrypted contents to the public owner/source tuple.
 * Only one bounded rollout is retained, never a shared auth directory. */
export function sealAxHistoryArchive(binding: AxHistoryArchiveBinding, history: AxSessionHistory, key: Buffer | undefined): AxStagedSourceHistory {
  validateBinding(binding);
  if (history.status === "fresh") {
    if (history.files.length || !/^[a-z_]{1,100}$/.test(history.reason)) invalid();
    return { status: "fresh", reason: history.reason, contentHash: null, encryptedHistory: null };
  }
  if (!binding.credentialId || !binding.headSha || (binding.workspaceHeadSha !== undefined && binding.workspaceHeadSha !== binding.headSha) || history.files.length !== 1 || !/^[A-Za-z0-9_-]{1,128}$/.test(history.sessionId)) invalid();
  const file = history.files[0]!;
  validateRollout(file.path, Buffer.from(file.content), history.sessionId, binding.workspace);
  const plaintext = JSON.stringify({ version: 1, binding: canonicalBinding(binding), sessionId: history.sessionId,
    file: { path: file.path, content: Buffer.from(file.content).toString("base64") } });
  if (Buffer.byteLength(plaintext) > MAX_ENVELOPE) invalid();
  return { status: "resumed", reason: null, contentHash: digest(plaintext), encryptedHistory: encrypt(plaintext, key) };
}

function validateRollout(filename: string, content: Buffer, sessionId: string, cwd: string): Array<Record<string, any>> {
  if (typeof filename !== "string" || !filename.startsWith(".codex/sessions/") || !filename.endsWith(".jsonl") || filename.includes("\\") || filename.includes("\0") ||
      filename.split("/").length > 11 || filename.split("/").some(part => !part || part === "." || part === "..") || content.length > MAX_AX_HISTORY_ROLLOUT_BYTES) invalid();
  if (!Buffer.from(content.toString("utf8")).equals(content)) invalid();
  let records: Array<Record<string, any>>;
  try { records = content.toString("utf8").split("\n").filter(line => line.trim()).map(line => JSON.parse(line)); } catch { invalid(); }
  if (records.some(row => !row || typeof row !== "object" || Array.isArray(row))) invalid();
  const pending = records.map(value => ({ value: value as unknown, depth: 0 }));
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (depth > 64) invalid();
    if (value && typeof value === "object") for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
  const meta = records[0];
  if (meta?.type !== "session_meta" || meta.payload?.id !== sessionId || meta.payload?.cwd !== cwd || meta.payload?.source !== "cli") invalid();
  return records;
}

export function openAxHistoryArchive(binding: AxHistoryArchiveBinding, saved: {
  status: string; reason: string | null; encryptedHistory: string | null; contentHash: string | null;
}, input: { workspace: string; sessionId: string; secrets: string[]; key: Buffer | undefined }): AxSessionHistory {
  validateBinding(binding);
  validateDestination(input.workspace, input.sessionId);
  if (saved.status === "fresh") {
    if (saved.encryptedHistory !== null || saved.contentHash !== null || !saved.reason || !/^[a-z_]{1,100}$/.test(saved.reason)) invalid();
    return { status: "fresh", reason: `archive_${saved.reason}`, files: [] };
  }
  if (saved.status !== "resumed" || saved.reason !== null || !saved.encryptedHistory || saved.encryptedHistory.length > MAX_CIPHERTEXT || !saved.contentHash) invalid();
  let plaintext: string;
  try { plaintext = decrypt(saved.encryptedHistory, input.key); } catch { throw new Error("AX Session history archive cannot be decrypted"); }
  if (Buffer.byteLength(plaintext) > MAX_ENVELOPE || digest(plaintext) !== saved.contentHash) invalid();
  let envelope: { version: number; binding: AxHistoryArchiveBinding; sessionId: string; file: { path: string; content: string } };
  try { envelope = JSON.parse(plaintext); } catch { invalid(); }
  if (envelope.version !== 1 || !isDeepStrictEqual(envelope.binding, canonicalBinding(binding)) || !binding.credentialId || !binding.headSha ||
      typeof envelope.file?.content !== "string" || envelope.file.content.length > Math.ceil(MAX_AX_HISTORY_ROLLOUT_BYTES / 3) * 4 ||
      typeof envelope.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(envelope.sessionId)) invalid();
  const content = Buffer.from(envelope.file.content, "base64");
  if (content.toString("base64") !== envelope.file.content) invalid();
  const records = validateRollout(envelope.file.path, content, envelope.sessionId, binding.workspace);
  const redactor = createTaskRedactor({ secrets: input.secrets });
  const clean = (value: any, depth = 0): any => {
    if (depth > 64) invalid();
    if (typeof value === "string") return redactor.redact(value);
    if (Array.isArray(value)) return value.map(item => clean(item, depth + 1));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, clean(item, depth + 1)]));
    return value;
  };
  const rewritten = records.map(record => clean(record));
  const meta = rewritten[0]!;
  meta.payload.id = envelope.sessionId; meta.payload.cwd = input.workspace;
  delete meta.payload.ci_agent;
  meta.payload.ciAgent = { taskId: binding.taskId, projectId: binding.projectId, mergeRequestIid: binding.mergeRequestIid,
    issueIid: binding.issueIid, headSha: binding.headSha, generation: binding.generation, credentialId: binding.credentialId,
    gitlabUserId: binding.gitlabUserId, agentSessionId: input.sessionId, sessionId: envelope.sessionId };
  for (const record of rewritten) if (record.type === "turn_context" && record.payload?.cwd === binding.workspace) record.payload.cwd = input.workspace;
  return { status: "resumed", sessionId: envelope.sessionId, files: [{ path: envelope.file.path,
    content: Buffer.from(rewritten.map(record => JSON.stringify(record)).join("\n") + "\n") }] };
}

function matchesTask(binding: AxHistoryArchiveBinding, task: { id: string; agent: string; projectId: number; mergeRequestIid: number | null;
  issueIid: number | null; headSha: string | null; generation: number | null }) {
  return task.agent === "codex" && task.id === binding.taskId && task.projectId === binding.projectId &&
    (task.mergeRequestIid ?? undefined) === binding.mergeRequestIid && (task.issueIid ?? undefined) === binding.issueIid &&
    (task.headSha ?? undefined) === binding.headSha && (task.generation ?? undefined) === binding.generation;
}

export async function saveAxHistoryArchive(db: PrismaClient, input: {
  binding: AxHistoryArchiveBinding; history: AxSessionHistory; runOwner: string; key: Buffer | undefined;
}) {
  const { binding } = input;
  const sealed = sealAxHistoryArchive(binding, input.history, input.key);
  const bindingKey = axHistoryArchiveKey(binding);
  return db.$transaction(async tx => {
    const { session, runtime } = await lockOwnedAxSessionRuntime(tx, { taskId: binding.taskId, sessionId: binding.sourceSessionId,
      gitlabUserId: binding.gitlabUserId, runOwner: input.runOwner });
    const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
    const task = await tx.task.findUniqueOrThrow({ where: { id: binding.taskId } });
    if (!matchesTask(binding, task) || session.agent !== "codex" || session.workspacePath !== binding.workspace || !axSessionStoppedForCleanup(checkpoint) ||
        !isDeepStrictEqual(checkpoint.execution, binding.execution)) invalid();
    const previous = await tx.axSessionHistoryArchive.findUnique({ where: { bindingKey } });
    if (previous?.sourceSessionId === binding.sourceSessionId) {
      if (previous.executionId !== binding.execution.executionId || previous.requestHash !== binding.execution.requestHash ||
          previous.status !== sealed.status || previous.reason !== sealed.reason || previous.contentHash !== sealed.contentHash ||
          !isDeepStrictEqual(previous.bindingJson, JSON.parse(JSON.stringify(binding)))) invalid();
      // A matching digest alone does not prove the stored ciphertext is usable.
      // Refuse cleanup after corruption rather than discarding the only rollout.
      openAxHistoryArchive(binding, previous, { workspace: binding.workspace,
        sessionId: binding.sourceSessionId, secrets: [], key: input.key });
      return previous; // Retry must not re-encrypt, advance time or replay data.
    }
    const data = { taskId: binding.taskId, gitlabUserId: binding.gitlabUserId, credentialId: binding.credentialId ?? null,
      provider: binding.provider, sourceSessionId: binding.sourceSessionId, executionId: binding.execution.executionId,
      requestHash: binding.execution.requestHash, bindingJson: binding as unknown as Prisma.InputJsonValue, ...sealed, updatedAt: new Date() };
    return tx.axSessionHistoryArchive.upsert({ where: { bindingKey }, create: { bindingKey, ...data }, update: data });
  });
}

export async function loadAxHistoryArchive(db: PrismaClient, input: Scope & {
  task: Task; sessionId: string; runOwner: string; workspace: string; headSha?: string; key: Buffer | undefined; secrets: string[];
}): Promise<AxSessionHistory | undefined> {
  const bindingKey = axHistoryArchiveKey(input);
  return db.$transaction(async tx => {
    const { session } = await lockOwnedAxSessionRuntime(tx, input);
    const task = await tx.task.findUniqueOrThrow({ where: { id: input.taskId } });
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    if (session.agent !== "codex" || session.workspacePath !== input.workspace || session.status !== "OPEN" || session.expiresAt <= now!) invalid();
    const saved = await tx.axSessionHistoryArchive.findUnique({ where: { bindingKey } });
    if (!saved) return undefined;
    const binding = saved.bindingJson as unknown as AxHistoryArchiveBinding;
    validateBinding(binding);
    if (axHistoryArchiveKey(binding) !== bindingKey || saved.taskId !== binding.taskId || saved.gitlabUserId !== binding.gitlabUserId ||
        saved.credentialId !== (binding.credentialId ?? null) || saved.provider !== binding.provider ||
        saved.sourceSessionId !== binding.sourceSessionId || saved.executionId !== binding.execution.executionId || saved.requestHash !== binding.execution.requestHash) invalid();
    if (!matchesTask(binding, task) || input.task.id !== binding.taskId || input.task.agent !== "codex" ||
        input.task.project.id !== binding.projectId || input.task.mergeRequest?.iid !== binding.mergeRequestIid || input.task.issue?.iid !== binding.issueIid || input.task.headSha !== binding.headSha || input.task.generation !== binding.generation ||
        (binding.workspaceHeadSha ?? binding.headSha) !== (input.headSha ?? input.task.headSha)) {
      return { status: "fresh", reason: "archive_task_binding_changed", files: [] };
    }
    if (binding.mergeRequestIid !== undefined) {
      await tx.$queryRaw(Prisma.sql`SELECT key FROM "MergeRequestLifecycle" WHERE "projectId" = ${binding.projectId}
        AND "mergeRequestIid" = ${binding.mergeRequestIid} FOR UPDATE`);
      const lifecycle = await tx.mergeRequestLifecycle.findUnique({ where: { projectId_mergeRequestIid:
        { projectId: binding.projectId, mergeRequestIid: binding.mergeRequestIid } } });
      if (lifecycle && (lifecycle.status !== "OPEN" || lifecycle.generation !== (binding.generation ?? 1) ||
          (lifecycle.headSha !== null && lifecycle.headSha !== binding.headSha))) {
        return { status: "fresh", reason: "archive_lifecycle_changed", files: [] };
      }
    }
    return openAxHistoryArchive(binding, saved, input);
  });
}

/** Durable deletion proof, usable even when the Guest disappeared after a
 * successful delete. It must precede any release of the runtime retention fence. */
export async function confirmedAxHistoryArchive(db: PrismaClient, input: {
  taskId: string; sessionId: string; gitlabUserId: number; runOwner: string;
  execution: AxExecutionIdentity; key: Buffer | undefined;
}): Promise<boolean> {
  return db.$transaction(async tx => {
    const { runtime } = await lockOwnedAxSessionRuntime(tx, input);
    const checkpoint = readAxSessionCheckpoint(runtime.checkpointJson);
    if (!axSessionStoppedForCleanup(checkpoint) || !isDeepStrictEqual(checkpoint.execution, input.execution)) invalid();
    const rows = await tx.axSessionHistoryArchive.findMany({ where: { taskId: input.taskId,
      gitlabUserId: input.gitlabUserId, sourceSessionId: input.sessionId,
      executionId: input.execution.executionId, requestHash: input.execution.requestHash }, take: 2 });
    if (!rows.length) return false;
    if (rows.length !== 1) invalid();
    const saved = rows[0]!;
    const binding = saved.bindingJson as unknown as AxHistoryArchiveBinding;
    validateBinding(binding);
    if (axHistoryArchiveKey(binding) !== saved.bindingKey || binding.taskId !== input.taskId ||
        binding.gitlabUserId !== input.gitlabUserId || binding.sourceSessionId !== input.sessionId ||
        binding.credentialId !== (saved.credentialId ?? undefined) || binding.provider !== saved.provider ||
        !isDeepStrictEqual(binding.execution, input.execution)) invalid();
    openAxHistoryArchive(binding, saved, { workspace: binding.workspace, sessionId: input.sessionId,
      secrets: [], key: input.key });
    return true;
  });
}
