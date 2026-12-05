import path from "node:path";
import type { PreparedWorkspace } from "./workspace.ts";
import { assertFixedRevisionProject, isCommitSha } from "./fixed-revision-workspace.ts";
import { assertAxCommitsSource, assertAxProjectSource } from "./runtime/ax/workspace/ax-workspace-commits.ts";
import { assertAxInstallInputs } from "./runtime/ax/workspace/ax-agent-inputs.ts";
import type { AxWorkspaceInput, AxWorkspaceOperation, AxWorkspaceOperationInput, AxWorkspaceOperationResult } from "./runtime/ax/workspace/ax-workspace-types.ts";
import { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { axExecutionDirectory, planAxExecution, prepareAxExecution, recoverAxExecution, type AxExecution } from "@ci-agent/runner/src/ax/execution.ts";

export const AX_WORKSPACE_ROOT = "/workspace/.ci-agent-runtime";
/** Every AX workspace stage execution id starts with this (ax-task-workspace.ts); an agent execution's never does. */
export const AX_WORKSPACE_EXECUTION_PREFIX = "ws-";

export type { AxWorkspaceInput, AxWorkspaceOperation, AxWorkspaceOperationInput, AxWorkspaceOperationResult } from "./runtime/ax/workspace/ax-workspace-types.ts";

/** Session journals the preparation before native I/O; private directories must
 * be initialized separately before uploading its secret-bearing input. */
export function planAxSessionWorkspace(task: AxTaskRef, executionId: string, input: AxWorkspaceInput) {
  if ((input.expectedHeadSha !== undefined ? !/^[a-f0-9]{40}$/.test(input.expectedHeadSha) : input.source.kind !== "issue") ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(executionId)) throw new Error("AX workspace requires a pinned commit SHA and valid execution identity");
  const root = path.posix.join(AX_WORKSPACE_ROOT, "state");
  const directory = axExecutionDirectory(root, executionId);
  // All shell arguments here are fixed paths or validated alphanumeric IDs;
  // OAuth credentials and repository input travel exclusively in private stdin.
  const command = `node /opt/ci-agent/ax-workspace.mjs initialize ${AX_WORKSPACE_ROOT} ${executionId} && exec node /opt/ci-agent/ax-workspace.mjs prepare ${AX_WORKSPACE_ROOT} ${directory}/workspace.json`;
  return planAxExecution(task, { executionId, workspace: root, cwd: "/workspace",
    command: ["/bin/sh", "-c", command], prompt: JSON.stringify(input), privateFiles: [],
    env: { HOME: path.posix.join(directory, "private") } });
}

/** Same WorkspaceProvider runs in the guest; credentials travel only in private stdin. */
export async function prepareAxWorkspaceExecution(
  guest: AxGuestClient, task: AxTaskRef, executionId: string, input: AxWorkspaceInput, signal?: AbortSignal,
): Promise<AxExecution> {
  if ((input.expectedHeadSha !== undefined ? !/^[a-f0-9]{40}$/.test(input.expectedHeadSha) : input.source.kind !== "issue") || !/^[a-zA-Z0-9_-]{1,128}$/.test(executionId)) {
    throw new Error("AX workspace requires a pinned commit SHA and valid execution identity");
  }
  // Phase 2 2.3-3: checked here before upload, and again by the in-sandbox command before any Git.
  if (input.source.kind === "commits") {
    assertAxCommitsSource(input.source, input.expectedHeadSha);
    assertFixedRevisionProject(input.project, input.source.mergeRequest);
  }
  if (input.source.kind === "project") assertAxProjectSource(input.source, input.project, input.expectedHeadSha);
  return prepareWorkspaceCommand(guest, task, executionId, "prepare", input, signal);
}

export function prepareAxWorkspaceOperation(
  guest: AxGuestClient, task: AxTaskRef, executionId: string, input: AxWorkspaceOperationInput, signal?: AbortSignal,
): Promise<AxExecution> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(executionId)) throw new Error("Invalid AX workspace execution identity");
  // Phase 2 2.3-5b: checked here before upload, and again by the in-sandbox command before anything is read or written.
  if (input.operation.kind === "installInputs") assertAxInstallInputs(input.operation, AX_WORKSPACE_ROOT);
  return prepareWorkspaceCommand(guest, task, executionId, "operate", input, signal);
}

/** Contains no credentials or Git operations. A lost reply must not permit
 * input upload; Session recovery keeps its saved preparation fail-closed. */
export async function initializeAxWorkspaceExecution(
  guest: Pick<AxGuestClient, "startProcess" | "followProcess">, task: AxTaskRef, executionId: string, signal?: AbortSignal,
): Promise<void> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(executionId)) throw new Error("Invalid AX workspace execution identity");
  signal?.throwIfAborted();
  const initialized = await guest.startProcess(task, {
    command: ["node", "/opt/ci-agent/ax-workspace.mjs", "initialize", AX_WORKSPACE_ROOT, executionId],
    cwd: "/workspace", timeoutMs: 10_000,
  }, signal);
  const initialization = await guest.followProcess(task, initialized.processId, { timeoutMs: 10_000, signal });
  signal?.throwIfAborted();
  if (initialization.process.exitCode !== 0) throw new Error("AX workspace directory initialization failed");
}

async function prepareWorkspaceCommand(
  guest: AxGuestClient, task: AxTaskRef, executionId: string, command: "prepare" | "operate",
  input: AxWorkspaceInput | AxWorkspaceOperationInput, signal?: AbortSignal,
): Promise<AxExecution> {
  await initializeAxWorkspaceExecution(guest, task, executionId, signal);
  const executionRoot = path.posix.join(AX_WORKSPACE_ROOT, "state");
  const directory = axExecutionDirectory(executionRoot, executionId);
  return prepareAxExecution(guest, task, {
    executionId, workspace: executionRoot, cwd: AX_WORKSPACE_ROOT,
    command: ["node", "/opt/ci-agent/ax-workspace.mjs", command, AX_WORKSPACE_ROOT, path.posix.join(directory, "workspace.json")],
    prompt: JSON.stringify(input), privateFiles: [], env: { HOME: path.posix.join(directory, "private") },
  }, signal);
}

/** Require the durable bridge result, not just a workspace-shaped file. */
export async function readAxPreparedWorkspace(
  guest: AxGuestClient, execution: AxExecution, expectedHeadSha: string | undefined, signal?: AbortSignal,
): Promise<PreparedWorkspace> {
  const result = await readWorkspaceReceipt(guest, execution, signal);
  const prefix = `${AX_WORKSPACE_ROOT}/repositories/`;
  if (result.version !== 1 || !isCommitSha(result.headSha) ||
      (expectedHeadSha !== undefined && result.headSha !== expectedHeadSha) || typeof result.workspacePath !== "string" ||
      !result.workspacePath.startsWith(prefix) || result.workspacePath.slice(prefix.length).includes("/") ||
      !/^[A-Za-z0-9_.-]+$/.test(result.workspacePath.slice(prefix.length)) ||
      [".", ".."].includes(result.workspacePath.slice(prefix.length))) throw new Error("Invalid AX workspace receipt");
  return { workspacePath: result.workspacePath, headSha: result.headSha };
}

export async function readAxWorkspaceOperationResult(
  guest: AxGuestClient, execution: AxExecution, kind: AxWorkspaceOperation["kind"], signal?: AbortSignal,
): Promise<AxWorkspaceOperationResult> {
  const result = await readWorkspaceReceipt(guest, execution, signal);
  const value = result.value;
  const sha = (candidate: unknown) => typeof candidate === "string" && /^[a-f0-9]{40}$/.test(candidate);
  let valid = result.version === 1 && result.kind === kind;
  if (kind === "changes") {
    valid &&= value && typeof value.headChanged === "boolean" && sha(value.preparedHeadSha) && sha(value.currentHeadSha) &&
      Array.isArray(value.entries) && value.entries.every((entry: Record<string, unknown>) => entry &&
        typeof entry.raw === "string" && typeof entry.status === "string" && typeof entry.path === "string");
  } else if (kind === "commitIssue") {
    valid &&= value && sha(value.headSha) && typeof value.branchName === "string" && /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(value.branchName);
  } else if (kind === "publishVerifiedRebase") {
    valid &&= value && sha(value.headSha) && typeof value.alreadyPublished === "boolean";
  } else if (kind === "rebaseCandidateProof") {
    valid &&= value && sha(value.sourceSha) && sha(value.targetSha) && sha(value.candidateSha) && sha(value.candidateTree)
      && typeof value.sourceBranch === "string" && value.sourceBranch.length > 0 && value.sourceBranch.length <= 256;
  } else if (kind === "controlledMrPostflight") {
    valid &&= value && sha(value.baseSha) && sha(value.finalHeadSha) && Number.isSafeInteger(value.sourceProjectId) && value.sourceProjectId > 0
      && typeof value.sourceBranch === "string" && value.sourceBranch.length > 0 && value.sourceBranch.length <= 256
      && typeof value.attributionHash === "string" && /^[a-f0-9]{64}$/.test(value.attributionHash);
  } else valid &&= value === null;
  if (!valid) throw new Error("Invalid AX workspace operation receipt");
  return { kind: result.kind, value } as AxWorkspaceOperationResult;
}

async function readWorkspaceReceipt(guest: AxGuestClient, execution: AxExecution, signal?: AbortSignal) {
  const confirmed = await recoverAxExecution(guest, execution, { signal });
  if (confirmed?.exitCode !== 0) throw new Error("AX workspace preparation has not completed successfully");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of guest.readFile(execution.task, path.posix.join(execution.directory, "workspace.json"), signal)) {
    bytes += chunk.length;
    // ponytail: summaries are capped at 2 MiB; page changes when real repositories exceed this.
    if (bytes > 2_097_152) throw new Error("AX workspace receipt is too large");
    chunks.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid AX workspace receipt");
  return result;
}
