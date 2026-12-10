import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import type { GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import { assertTaskControlTaskSnapshot, taskControlHash, type TaskControlAxMrWriteScope, type TaskControlState } from "./task-control.ts";
import { createTaskControlledStopAttestation, createTaskControlledFailureStopAttestation, type TaskControlledStopAttestation,
  type TaskControlledFailureStopAttestation } from "./task-controlled-retention.ts";
import type { ControlledMrLocalProof } from "./runtime/ax/workspace/ax-workspace-types.ts";
import { taskWritesToRepo } from "./worker-support/issue-plan.ts";

const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export class ControlledMrProofError extends Error {}
function fail(): never { throw new ControlledMrProofError("Controlled MR writer proof differs from the original task or remote source"); }
export type { ControlledMrLocalProof };
export interface ControlledMrPostflight {
  version: 1; taskId: string; scope: TaskControlAxMrWriteScope; stopHash: string; controlStateHash: string;
  executionId: string; requestHash: string; checkpointHash: string; finalHeadSha: string; attributionHash: string; hash: string;
}
export type ControlledMrWriterReleaseGuard = {
  controlStateHash: string; generation: number; checkpointHash: string; local: ControlledMrLocalProof;
  kind?: never;
} | { kind: "handoff-failure"; controlStateHash: string; generation: number; checkpointHash: string; finalHeadSha: string };

/** Authenticated MR and source-branch reads, never a target-project fallback. */
export function controlledMrScope(task: Task, mr: GitLabMergeRequestDetails,
  branch: { name?: string; can_push?: boolean; commit?: { id?: string } }, expectedHead: string,
  frozen?: TaskControlAxMrWriteScope): TaskControlAxMrWriteScope {
  if (!task.mergeRequest || !taskWritesToRepo(task) || task.agent !== "codex" || !sha(task.headSha) || !sha(expectedHead)
    || !Number.isSafeInteger(task.generation) || (task.generation ?? -1) < 0 || mr.state !== "opened"
    || mr.iid !== task.mergeRequest.iid || mr.project_id !== task.project.id || mr.target_project_id !== task.project.id
    || !Number.isSafeInteger(mr.source_project_id) || (mr.source_project_id ?? 0) < 1
    || mr.source_branch !== task.mergeRequest.sourceBranch || mr.target_branch !== task.mergeRequest.targetBranch
    || !mr.source_branch || !mr.target_branch || (mr.sha ?? mr.diff_refs?.head_sha) !== expectedHead
    || mr.diff_refs?.head_sha !== undefined && mr.diff_refs.head_sha !== expectedHead
    || task.mergeRequest.sourceProject && task.mergeRequest.sourceProject.id !== mr.source_project_id
    || branch.name !== mr.source_branch || branch.can_push !== true || branch.commit?.id !== expectedHead) fail();
  const scope: TaskControlAxMrWriteScope = { kind: "ax-mr-writer", trigger: task.trigger, projectId: task.project.id,
    mergeRequestIid: task.mergeRequest.iid, headSha: task.headSha, generation: task.generation!,
    sourceProjectId: mr.source_project_id!, sourceBranch: mr.source_branch, targetBranch: mr.target_branch };
  if (frozen && !isDeepStrictEqual(scope, frozen)) fail();
  return scope;
}

export function controlledMrStop(task: Task, state: TaskControlState): TaskControlledStopAttestation {
  const scope = state.launch.writeScope, payload = task.payload;
  if (!scope || !object(payload) || !object(payload.runnerControlledStop)) fail();
  const saved = payload.runnerControlledStop as unknown as TaskControlledStopAttestation;
  const expected = createTaskControlledStopAttestation(task.id, state, saved.record);
  if (!isDeepStrictEqual(saved, expected)) fail();
  assertTaskControlTaskSnapshot(task, state, saved.record.plan.execution);
  const backend = payload.runnerControlledBackend;
  if (!object(backend) || backend.version !== 1 || backend.taskId !== task.id || backend.backend !== "ax"
    || backend.kind !== "dedicated-task-guest" || backend.state !== "ready" || !isDeepStrictEqual(backend.ref, state.launch.route)
    || !object(backend.receipt) || backend.receipt.hash !== saved.record.plan.isolationPolicy.receiptHash) fail();
  return expected;
}

/** Construct only after actual local EXIT0 plus authenticated MR/branch reads.
 * It binds the result, not an assertion about which process pushed the commit. */
export function createControlledMrPostflight(task: Task, state: TaskControlState, local: ControlledMrLocalProof): ControlledMrPostflight {
  const stop = controlledMrStop(task, state), scope = state.launch.writeScope!, checkpoint = task.runnerExecution;
  if (local.baseSha !== scope.headSha || local.sourceProjectId !== scope.sourceProjectId || local.sourceBranch !== scope.sourceBranch
    || !sha(local.finalHeadSha) || !/^[a-f0-9]{64}$/.test(local.attributionHash) || checkpoint?.backend !== "ax"
    || checkpoint.phase !== "exited" || checkpoint.exitCode !== 0 || !checkpoint.processId
    || Object.prototype.hasOwnProperty.call(checkpoint, "controlledRuntime")
    || checkpoint.execution.executionId === state.launch.initialExecutionId || !isDeepStrictEqual(checkpoint.execution.task, state.launch.route)) fail();
  const body = { version: 1 as const, taskId: task.id, scope: structuredClone(scope), stopHash: stop.hash,
    controlStateHash: taskControlHash(state), executionId: checkpoint.execution.executionId, requestHash: checkpoint.execution.requestHash,
    checkpointHash: taskControlHash(checkpoint), finalHeadSha: local.finalHeadSha, attributionHash: local.attributionHash };
  return { ...body, hash: taskControlHash(body) };
}

export function readControlledMrPostflight(task: Task, state: TaskControlState): ControlledMrPostflight {
  const payload = task.payload;
  if (!state.launch.writeScope || !object(payload) || !object(payload.runnerControlledMrPostflight)) fail();
  const saved = payload.runnerControlledMrPostflight as unknown as ControlledMrPostflight;
  const expected = createControlledMrPostflight(task, state, { baseSha: state.launch.writeScope!.headSha,
    sourceProjectId: state.launch.writeScope!.sourceProjectId, sourceBranch: state.launch.writeScope!.sourceBranch,
    finalHeadSha: saved.finalHeadSha, attributionHash: saved.attributionHash });
  if (!isDeepStrictEqual(saved, expected)) fail();
  return expected;
}

/** This proof travels only from the trusted Worker to the existing release
 * transaction, which must re-read the locked Task, Control and lifecycle. */
export function controlledMrWriterReleaseGuard(task: Task, state: TaskControlState, local: ControlledMrLocalProof): ControlledMrWriterReleaseGuard {
  const marker = createControlledMrPostflight(task, state, local);
  return { controlStateHash: marker.controlStateHash, generation: state.launch.writeScope!.generation,
    checkpointHash: marker.checkpointHash, local: structuredClone(local) };
}
export function assertControlledMrWriterRelease(task: Task, state: TaskControlState, guard: ControlledMrWriterReleaseGuard): void {
  const actual = guard.kind === "handoff-failure" ? controlledMrFailureReleaseGuard(task, state) : controlledMrWriterReleaseGuard(task, state, guard.local);
  if (!isDeepStrictEqual(actual, guard)) fail();
}

export function controlledMrFailureReleaseGuard(task: Task, state: TaskControlState): ControlledMrWriterReleaseGuard {
  const saved = (task.payload as { runnerControlledFailureStop?: TaskControlledFailureStopAttestation } | undefined)?.runnerControlledFailureStop;
  if (!saved || !state.failure || !state.launch.writeScope) fail();
  const expected = createTaskControlledFailureStopAttestation(task.id, state, saved.record), checkpoint = task.runnerExecution;
  assertTaskControlTaskSnapshot(task, state, saved.record.plan.execution);
  if (!isDeepStrictEqual(saved, expected) || checkpoint?.backend !== "ax" || checkpoint.phase !== "exited" || checkpoint.exitCode !== 0
    || checkpoint.processId !== saved.record.processId || !isDeepStrictEqual(checkpoint.execution, saved.record.plan.execution)
    || !isDeepStrictEqual((checkpoint as typeof checkpoint & { controlledRuntime?: unknown }).controlledRuntime, saved.record)) fail();
  const operation = state.operations.find(value => value.opId === state.failure!.opId);
  if (operation?.rejection?.reason !== "original_auto_head_advanced") fail();
  return { kind: "handoff-failure", controlStateHash: taskControlHash(state), generation: state.launch.writeScope.generation,
    checkpointHash: taskControlHash(checkpoint), finalHeadSha: operation.rejection.proof.finalHeadSha };
}
