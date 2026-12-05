/**
 * Phase 2 2.3-6a: the Codex session history of a business source task on AX, for a business task that resumes it (the
 * review view resuming its review, phase2-2.3-review-view-ax-plan 2.3-6). The interactive Session's reader
 * (runtime/ax/session/history.ts prepareAxSessionHistory) requires the reader to be the source's trigger user, a privacy rule of
 * the user Session; a business task follows Docker's resume checks instead (worker-support/misc.ts
 * nativeResumeBindingInvalidReason with worker.ts tryPrepareNativeResume): the same merge request, generation and head,
 * and the same credential when both runs know theirs. No user is checked.
 *
 * It only reports: a result with a reason, never a policy. Which reasons let the caller start cold instead is decided
 * with its caller (2.3-6b). Its only caller is ax-source-sandbox-read.ts, called by worker.ts prepareAxSnapshotResume (2.3-6b-3)
 * (tests/ax-task-session-history.test.ts, tests/ax-source-sandbox-read.test.ts keep it so).
 *
 * Reclaimed. Retention deletes a finished task's sandbox and then removes `runnerSandbox` and `runnerExecution` from the
 * task (ax-retention.ts deleteClaimedSandbox); the completed agent result (`axNativeResult`, written by every AX agent
 * stage, ax-credential-reservation.ts) stays. So a source with an AX agent result and no `runnerSandbox` is reclaimed.
 * Nothing here holds off retention while reading: a read that fails is judged again on the task read afresh. Reclaimed
 * by then, it is `source_sandbox_reclaimed`; not reclaimed, the error is thrown (never quietly a cold start).
 *
 * Suspended. A finished Task's sandbox is suspended about a minute after it completes (ax-backend.ts idle suspend), so a
 * source is usually suspended when a view reads it. This function never resumes it: on a suspended sandbox its read
 * throws. Callers go through ax-source-sandbox-read.ts (2.3-6b-1), which leases the source, resumes it and suspends it
 * again around this read.
 */
import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { Prisma } from "@prisma/client";
import { readAxExecutionSessionHistory, type AxSessionHistory } from "./runtime/ax/session/history.ts";
import { readAxMrAgentResult } from "./runtime/ax/workspace/ax-workspace-writer.ts";
import { sameAxExecution } from "./runtime/ax/execution/checkpoint.ts";
import { providerResolvedFromTask } from "./provider-config.ts";
import type { TaskStore } from "./store.ts";
import { TERMINAL_TASK_STATUSES } from "./prisma-store.ts";

/** Why a business task gets no history; the read's own reasons (`source_history_*`) pass through as they are. */
export type AxTaskSessionFreshReason =
  | "agent_has_no_history_adapter" | "source_task_missing" | "source_agent_differs" | "source_generation_differs"
  | "source_head_differs_or_unknown" | "source_credential_differs" | "source_not_run_on_ax"
  | "source_execution_not_confirmed" | "source_sandbox_reclaimed" | "source_history_not_publishable_to_mr";

export type AxTaskSessionHistory = AxSessionHistory;

function invalid(): never { throw new Error("AX task session history source is invalid or its identity changed"); }
const fresh = (reason: AxTaskSessionFreshReason | string): AxTaskSessionHistory => ({ status: "fresh", reason, files: [] });
const sandboxOf = (task: Task) => (task.payload as { runnerSandbox?: { name?: unknown; atespace?: unknown } } | undefined)?.runnerSandbox;
const nativeValueOf = (task: Task) => (task.payload as { axNativeResult?: unknown } | undefined)?.axNativeResult;
const reclaimed = (task: Task | undefined) => Boolean(task && nativeValueOf(task) !== undefined && sandboxOf(task) === undefined);
/**
 * What a read depends on; the source read again after it must still have the same. Not the sandbox: a reclaim after a
 * read whose files were checked against the execution's hashes leaves that history as it was.
 */
const binding = (task: Task | undefined) => task && ({ id: task.id, agent: task.agent, status: task.status,
  project: task.project.id, mergeRequest: task.mergeRequest?.iid, headSha: task.headSha, generation: task.generation,
  workspacePath: task.workspacePath, credentialId: providerResolvedFromTask(task)?.credentialId, nativeResult: nativeValueOf(task) });

export async function prepareAxTaskSessionHistory(input: {
  store: Pick<TaskStore, "getTask">; guest: AxGuestClient;
  /** The business task that resumes (its merge request, generation and head are the expected ones). */
  task: Task;
  /** The task whose session it resumes (a review view: the review the view was made from). */
  sourceTaskId: string;
  /** This run's credential, as tryPrepareNativeResume's `current`; unknown is not "different". */
  credentialId: string | undefined;
  /** The resuming task's workspace in its own sandbox: the history's cwd is rewritten to it. */
  workspace: string;
  currentSecrets: string[]; signal?: AbortSignal;
}): Promise<AxTaskSessionHistory> {
  input.signal?.throwIfAborted();
  // An MR reply can only cite published note evidence. Even a REPORTED
  // review's native rollout includes drafts, tool calls and filtered findings.
  if (input.task.trigger === "SESSION_ASK") return fresh("source_history_not_publishable_to_mr");
  if (input.task.agent !== "codex") return fresh("agent_has_no_history_adapter");
  const source = await input.store.getTask(input.sourceTaskId);
  if (!source) return fresh("source_task_missing");
  // Never another merge request's history (as worker.ts resolveAxTaskContext refuses another one's context).
  if (source.id === input.task.id || source.project.id !== input.task.project.id || !input.task.mergeRequest ||
      source.mergeRequest?.iid !== input.task.mergeRequest.iid) invalid();
  if (source.agent !== "codex") return fresh("source_agent_differs");
  // Docker: staleLifecycleReference (another generation), then the binding's head (findCodexExecSession).
  if ((source.generation ?? 1) !== (input.task.generation ?? 1)) return fresh("source_generation_differs");
  if (!source.headSha || source.headSha !== input.task.headSha) return fresh("source_head_differs_or_unknown");
  // Docker: both runs' credentials known and different (nativeResumeBindingInvalidReason).
  const previousCredential = providerResolvedFromTask(source)?.credentialId;
  if (previousCredential && input.credentialId && previousCredential !== input.credentialId) return fresh("source_credential_differs");
  const nativeValue = nativeValueOf(source);
  if (nativeValue === undefined) return fresh(sandboxOf(source) === undefined ? "source_not_run_on_ax" : "source_execution_not_confirmed");
  if (reclaimed(source)) return fresh("source_sandbox_reclaimed");
  // Any terminal status, as Docker's resume never reads the source's status (tryPrepareNativeResume); what matters is
  // that its execution has ended. A view is made from a COMPLETED or COMPLETED_WITH_POLICY_VIOLATION review.
  if (!(TERMINAL_TASK_STATUSES as readonly string[]).includes(source.status) || (source.runnerExecution && source.runnerExecution.phase !== "exited")) {
    return fresh("source_execution_not_confirmed");
  }
  let native: ReturnType<typeof readAxMrAgentResult>;
  try { native = readAxMrAgentResult(nativeValue as Prisma.JsonValue); } catch { invalid(); }
  const sandbox = sandboxOf(source)!;
  if (!native || !sameAxExecution(nativeValue as typeof native.execution, native.execution) ||
      native.execution.task.name !== sandbox.name || native.execution.task.atespace !== sandbox.atespace || !source.workspacePath) invalid();
  let history: AxTaskSessionHistory;
  try {
    history = await readAxExecutionSessionHistory({ guest: input.guest, task: source, execution: native.execution,
      exitCode: native.exitCode, sourceWorkspace: source.workspacePath, workspace: input.workspace,
      credentialId: input.credentialId, currentSecrets: input.currentSecrets, signal: input.signal });
  } catch (error) {
    input.signal?.throwIfAborted();
    // Reclaimed while it was read: the files are gone, not wrong. Otherwise the error stands.
    if (reclaimed(await input.store.getTask(source.id))) return fresh("source_sandbox_reclaimed");
    throw error;
  }
  input.signal?.throwIfAborted();
  const after = await input.store.getTask(source.id);
  // A history missing because the sandbox went away meanwhile is the reclaim, not "never exported".
  if (history.status === "fresh" && reclaimed(after)) return fresh("source_sandbox_reclaimed");
  if (history.status === "resumed" && !isDeepStrictEqual(binding(source), binding(after))) invalid();
  return history;
}
