import { createHash } from "node:crypto";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { Task } from "@ci-agent/shared";
import type { GitIdentity } from "../../../actor-identity.ts";
import type { TaskQueueStore } from "../../../store.ts";
import { assertAxRebaseOperation } from "./ax-rebase-publication.ts";
import { runAxExecution } from "../execution/checkpoint.ts";
import { databaseClock } from "../../../prisma-store.ts";
import { acquireAxCredentialReservation, bindAxCredentialExecution } from "../credentials/ax-credential-reservation.ts";
import { acquireAxWorkspaceWriter, axWorkspaceWriterClaim, readAxMrAgentResult, releaseAxWorkspaceWriter } from "./ax-workspace-writer.ts";
import { axPlatformInputExecutionId, axPlatformInputExecutionPrefix, axPlatformInputFile, axPlatformInputWorkspacePath,
  axPlatformPreparationMatches, type AxPlatformInputTrigger } from "./ax-agent-inputs.ts";
import { AxAgentExecutionPendingError } from "../execution/ax-task-agent.ts";
import { axRefusal } from "../task/refusal.ts";
import { fixedRevisionWorkspacePath } from "../../../workspace.ts";
import { AX_WORKSPACE_EXECUTION_PREFIX, AX_WORKSPACE_ROOT, prepareAxWorkspaceExecution, prepareAxWorkspaceOperation,
  readAxPreparedWorkspace, readAxWorkspaceOperationResult,
  type AxWorkspaceInput, type AxWorkspaceOperation, type AxWorkspaceOperationInput } from "./ax-workspace.ts";

export interface AxTaskWorkspaceContext extends Omit<Parameters<typeof runAxExecution>[0], "execution" | "store"> {
  store: Pick<TaskQueueStore, "getTask" | "checkpointRunnerExecution">;
  taskRef: AxTaskRef;
  config: AxWorkspaceInput["config"];
  /** Stable Worker stage; a new attempt must use an explicit different stage. */
  stage: string;
  /** MR and Issue postflight bind a durable workspace writer before launch. */
  db?: Parameters<typeof acquireAxCredentialReservation>[0];
}

export async function prepareTaskAxWorkspace(context: AxTaskWorkspaceContext & { expectedHeadSha?: string; identity?: GitIdentity;
  /** A fixed MR snapshot or an admitted project reference. Defaults to the task's MR or issue. */
  source?: Extract<AxWorkspaceInput["source"], { kind: "commits" | "project" }> }) {
  const task = await readClaimedAxWorkspaceTask(context);
  if (task.headSha && task.headSha !== context.expectedHeadSha) throw new Error("AX preparation SHA differs from the task snapshot");
  const source: AxWorkspaceInput["source"] = context.source ?? (task.mergeRequest
    ? { kind: "mergeRequest", mergeRequest: task.mergeRequest, generation: task.generation }
    : task.issue ? { kind: "issue", issue: task.issue, ownerId: task.id }
    : (() => { throw new Error("AX workspace requires a task MR or issue"); })());
  if (source.kind === "project" && (!axPlatformInputFile(task.trigger) || task.mergeRequest || task.issue ||
      source.ownerId !== task.id || !task.headSha || !source.reference)) {
    throw new Error("AX project reference differs from the claimed task");
  }
  const config = source.kind === "project" ? { gitlabUrl: "", gitlabToken: "", defaultBranch: "" } : context.config;
  const input: AxWorkspaceInput = { config, project: task.project, source,
    expectedHeadSha: context.expectedHeadSha, identity: context.identity };
  const execution = await workspaceExecution(context, task, input, "prepare");
  const workspace = await readAxPreparedWorkspace(context.guest, execution, context.expectedHeadSha, context.signal);
  if (source.kind === "commits" &&
      workspace.workspacePath !== fixedRevisionWorkspacePath(`${AX_WORKSPACE_ROOT}/repositories`, task.project.id, task.id)) {
    throw axRefusal("AX 审查快照目录与当前任务不符", "AX workspace receipt differs from the task-owned snapshot");
  }
  if (source.kind === "project" && workspace.workspacePath !== axPlatformInputWorkspacePath(AX_WORKSPACE_ROOT, task.id)) {
    throw new Error("AX project reference did not prepare the task's private input directory");
  }
  const latest = await readClaimedAxWorkspaceTask(context);
  if (source.kind === "project" && (latest.headSha !== task.headSha || latest.project.id !== task.project.id ||
      latest.project.pathWithNamespace !== task.project.pathWithNamespace)) {
    throw new Error("AX project reference changed during preparation");
  }
  const state = latest.runnerExecution;
  if (!state || state.execution.executionId !== execution.executionId) throw new Error("AX workspace checkpoint changed before metadata commit");
  const saved = await context.store.checkpointRunnerExecution({
    taskId: task.id, runOwner: context.runOwner, expectedRevision: state.revision,
    checkpoint: { ...state, revision: state.revision + 1 }, preparedWorkspace: workspace,
  });
  if (!saved) throw new Error("AX workspace metadata lost its task claim");
  // Phase 2 2.3-5c: with the preparation's execution id, which names this repository's preparation (ax-agent-input-writer.ts).
  return { ...workspace, executionId: execution.executionId };
}

export async function operateTaskAxWorkspace(context: AxTaskWorkspaceContext, operation: AxWorkspaceOperation) {
  const task = await readClaimedAxWorkspaceTask(context);
  const workspace = operation.kind === "commitIssue" || operation.kind === "publishVerifiedRebase"
    ? operation.input.workspacePath : operation.workspacePath;
  if (operation.kind === "rebaseCandidateProof" || operation.kind === "publishVerifiedRebase") assertAxRebaseOperation(task, operation);
  if (!task.workspacePath || workspace !== task.workspacePath || !workspace.startsWith(`${AX_WORKSPACE_ROOT}/repositories/`)) {
    throw new Error("AX workspace operation differs from the task workspace");
  }
  if (operation.kind === "installInputs" && operation.platform &&
      (operation.platform.taskId !== task.id || context.config.gitlabToken ||
        !axPlatformPreparationMatches(task, AX_WORKSPACE_ROOT, operation.platform.trigger, operation.platform.preparation))) {
    throw new Error("AX project inputs differ from the claimed platform task");
  }
  if (operation.kind === "changes" && operation.preparedHeadSha !== task.headSha) throw new Error("AX change query differs from the task SHA");
  if (operation.kind === "commitIssue" && (!task.issue || operation.input.issue.iid !== task.issue.iid ||
      operation.input.project.id !== task.project.id || operation.input.project.pathWithNamespace !== task.project.pathWithNamespace)) {
    throw new Error("AX issue push differs from the task project or issue");
  }
  if (operation.kind === "commitIssue" && (!task.headSha || operation.input.preparedHeadSha !== task.headSha)) {
    throw new Error("AX issue push differs from the task SHA");
  }
  const execution = await workspaceExecution(context, task, { config: context.config, operation }, "operate");
  const result = await readAxWorkspaceOperationResult(context.guest, execution, operation.kind, context.signal);
  await readClaimedAxWorkspaceTask(context);
  return result;
}

/** A reclaimed platform install observes only its existing sealed execution. */
export async function recoverAxPlatformInputInstall(context: Omit<AxTaskWorkspaceContext, "stage">, trigger: AxPlatformInputTrigger,
  digest: string, preparation?: string, beforeExecution?: () => void): Promise<boolean> {
  const task = await readClaimedAxWorkspaceTask(context);
  const checkpoint = task.runnerExecution;
  const prefix = axPlatformInputExecutionPrefix(task.id, trigger);
  if (!checkpoint?.execution.executionId.startsWith(prefix)) return false;
  const executionId = checkpoint.execution.executionId;
  const suffix = executionId.slice(prefix.length);
  if (task.trigger !== trigger || task.mergeRequest || task.issue ||
      task.workspacePath !== axPlatformInputWorkspacePath(AX_WORKSPACE_ROOT, task.id) ||
      !/^[a-f0-9]{24}-[a-f0-9]{64}$/.test(suffix) || suffix.slice(25) !== digest ||
      (preparation !== undefined && executionId !== axPlatformInputExecutionId(task.id, trigger, preparation, digest))) {
    throw new Error("AX platform input differs from the sealed installation");
  }
  beforeExecution?.();
  const exitCode = await runAxExecution({ ...context, execution: checkpoint.execution, resumeOnly: true });
  if (exitCode !== 0) throw new Error(`AX workspace execution failed with exit code ${exitCode}`);
  await readAxWorkspaceOperationResult(context.guest, checkpoint.execution, "installInputs", context.signal);
  const latest = await readClaimedAxWorkspaceTask(context);
  if (latest.runnerExecution?.execution.executionId !== executionId) throw new Error("AX platform input lost its confirmed installation");
  return true;
}

export async function readClaimedAxWorkspaceTask(context: Omit<AxTaskWorkspaceContext, "stage">): Promise<Task> {
  context.signal?.throwIfAborted();
  const task = await context.store.getTask(context.taskId);
  // The lease is stamped by the database clock; compare against the same clock
  // whenever there is a database. Without one the store is in-process and its
  // lease was stamped by this process's clock.
  const now = context.db ? (await databaseClock(context.db)).getTime() : Date.now();
  if (!task || task.status !== "RUNNING" || task.runOwner !== context.runOwner ||
      !task.runClaimUntil || !(Date.parse(task.runClaimUntil) > now)) {
    throw new Error("AX workspace task claim is no longer valid");
  }
  const route = task.runnerExecution?.execution.task;
  if (route && (route.name !== context.taskRef.name || route.atespace !== context.taskRef.atespace)) {
    throw new Error("AX workspace task cannot move to another sandbox");
  }
  return task;
}

/**
 * The input an AX workspace execution's identity is derived from. An actor-authorized push differs from the
 * uploaded input: its actor OAuth token is left out, because a refresh rotates it between a crash and the reclaim, and the
 * reclaimed push must still match its sealed execution (replaying its result) instead of failing with "stage input
 * changed" (docs/design/ax-reclaim-d72.md: fix plan MR-7, state table R9d; debt-list D-74). Everything that decides
 * where and what is pushed stays in it:
 * project, issue, workspace, branch, message, body, prepared SHA, Git identity and the credential username. Every other
 * stage hashes its input unchanged.
 */
export function workspaceIdentityInput(input: AxWorkspaceInput | AxWorkspaceOperationInput): unknown {
  if (!("operation" in input) || (input.operation.kind !== "commitIssue" && input.operation.kind !== "publishVerifiedRebase") ||
      !input.operation.input.auth) return input;
  const { token: _token, ...auth } = input.operation.input.auth;
  return { ...input, operation: { ...input.operation, input: { ...input.operation.input, auth } } };
}

async function workspaceExecution(context: AxTaskWorkspaceContext, task: Task,
  input: AxWorkspaceInput | AxWorkspaceOperationInput, command: "prepare" | "operate") {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(context.stage)) throw new Error("Invalid AX workspace stage");
  // Prisma JSONB reorders keys. Canonicalize recursively before deriving identity
  // and uploading input, so a restart cannot change a request's byte hash.
  const canonical = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
  const serialized = canonical(input);
  const normalized = JSON.parse(serialized);
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const platform = "operation" in input && input.operation.kind === "installInputs" ? input.operation.platform : undefined;
  const prefix = platform ? axPlatformInputExecutionPrefix(task.id, platform.trigger)
    : `${AX_WORKSPACE_EXECUTION_PREFIX}${hash(`${task.id}\0${context.stage}\0${command}`).slice(0, 24)}-`;
  // Actor-authorized pushes exclude the rotating token. The platform stage binds the prior preparation and staged byte digest.
  const executionId = platform ? axPlatformInputExecutionId(task.id, platform.trigger, platform.preparation, platform.inputSha256)
    : `${prefix}${hash(canonical(workspaceIdentityInput(input)))}`;
  const previous = task.runnerExecution;
  if (previous?.execution.executionId.startsWith(prefix) && previous.execution.executionId !== executionId) {
    // D-72 MR-4 (R4b): the stage's input (the deployment's configuration, or the task's parameters) differs from the one
    // its earlier execution ran with, and will on every retry. Failed at once only when that execution has exited
    // (the Worker checks); one still unfinished is retained and bounded by the retention limit.
    throw axRefusal("AX 工作区这一步的输入与之前不同（部署配置或任务参数变了），无法续接原来的工作区步骤。",
      "AX workspace stage input changed; use an explicit new attempt");
  }
  if (previous && previous.execution.executionId !== executionId && previous.phase !== "exited") {
    throw new Error("AX workspace previous execution is unconfirmed or still running");
  }
  // The MR or Issue workspace writer (ax-workspace-writer.ts); none for a task with neither.
  const writerClaim = command === "operate" && context.db
    ? axWorkspaceWriterClaim(task, { taskId: task.id, runOwner: context.runOwner, attemptId: executionId }) : undefined;
  const issueResult = task.issue ? readAxMrAgentResult(((task.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult ?? null) as Parameters<typeof readAxMrAgentResult>[0]) : undefined;
  if (writerClaim && task.issue && (!issueResult || (issueResult.exitCode !== 0 && !("operation" in input && input.operation.kind === "discardIssue")))) throw new Error("AX Issue postflight requires its completed native execution");
  const writerRow = writerClaim ? await acquireAxWorkspaceWriter(context.db!, writerClaim) : undefined;
  if (writerClaim && (!writerRow || (!readAxMrAgentResult(writerRow.executionJson) && !issueResult))) {
    throw new AxAgentExecutionPendingError(new Error("AX postflight requires its completed native writer"));
  }
  if (writerRow?.attemptId.startsWith(prefix) && writerRow.attemptId !== executionId) {
    throw new AxAgentExecutionPendingError(new Error("AX workspace stage input changed before its checkpoint"));
  }
  const saved = writerRow?.attemptId === executionId && writerRow.executionJson
    ? writerRow.executionJson as unknown as import("@ci-agent/runner/src/ax/execution.ts").AxExecution : undefined;
  const execution = previous?.execution.executionId === executionId ? previous.execution : saved
    ?? (command === "prepare"
      ? await prepareAxWorkspaceExecution(context.guest, context.taskRef, executionId, normalized, context.signal)
      : await prepareAxWorkspaceOperation(context.guest, context.taskRef, executionId, normalized, context.signal));
  if (writerClaim) await bindAxCredentialExecution(context.db!, { ...writerClaim, token: writerRow!.token }, execution);
  const exitCode = await runAxExecution({ ...context, execution });
  if (exitCode !== 0) {
    if (writerClaim) await releaseAxWorkspaceWriter(context.db!, { ...writerClaim, token: writerRow!.token });
    throw new Error(`AX workspace execution failed with exit code ${exitCode}`);
  }
  return execution;
}
