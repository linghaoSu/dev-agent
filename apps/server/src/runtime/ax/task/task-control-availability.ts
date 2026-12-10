import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { hasControlledAxRolloutRoute } from "../../../runner-route.ts";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import { assertControlledRuntimeTransition, type ControlledRuntimeRecord } from "../../../task-control-runtime.ts";
import { assertTaskControlTaskSnapshot, reduceTaskControl, type TaskControlState } from "../../../task-control.ts";
import { assertTaskControlledStop } from "../../../task-controlled-retention.ts";
import { controlledMrStop } from "../../../task-controlled-writer.ts";

/** Public capability derives from the original durable launch and actual
 * managed owner. Native input still passes the coordinator's quiet fence;
 * this predicate never starts a helper, turn, replacement or new Session. */
export function createAxTaskControlAvailability(guest: Pick<AxGuestClient, "getProcess">, rolloutProjects?: readonly string[]) {
  return async (task: Task, state: TaskControlState, purpose: "approve" | "read" | "write", operationId?: string): Promise<boolean> => {
    if (rolloutProjects !== undefined && !hasControlledAxRolloutRoute(task, rolloutProjects)) return false;
    const checkpoint = task.runnerExecution as (NonNullable<Task["runnerExecution"]> & { controlledRuntime?: ControlledRuntimeRecord }) | undefined;
    const record = checkpoint?.controlledRuntime, provider = providerResolvedFromTask(task);
    const isNativeProvider = provider?.actual === "default" && ["oauth", "apiKey"].includes(provider.nativeMethod ?? "");
    const isScopedOAuth = provider?.actual === "custom" && provider.gateway === "codex-native-oauth";
    if (task.agent !== "codex" || state.taskId !== task.id || state.launch.backend !== "ax"
      || provider?.actual !== state.launch.provider || provider.credentialId !== state.launch.credentialId
      || !(isNativeProvider || isScopedOAuth)
      || (task.approvalActor ?? task.triggerActor)?.gitlabUserId !== state.launch.userId) return false;
    // Only this already-rejected operation remains readable after the original
    // runtime stopped. It confers no live capability and reveals no proof data.
    const rejected = purpose === "read" && operationId
      ? state.operations.find(operation => operation.opId === operationId && operation.phase === "REJECTED" && operation.kind === "takeover") : undefined;
    if (rejected?.rejection?.reason === "withdrawn_by_requester") return !!state.native;
    if (rejected?.rejection?.reason === "original_auto_head_advanced" && state.launch.writeScope) {
      try {
        // Revalidate the full durable intent, never infer rejection from a
        // stopped process or turn end. UNKNOWN stop remains untouched.
        reduceTaskControl(state, { kind: "reject_fenced_takeover", opId: rejected.opId, proof: rejected.rejection.proof });
        if (task.status === "RUNNING") {
          if (checkpoint?.backend !== "ax" || !isDeepStrictEqual(checkpoint.execution.task, state.launch.route)) return false;
          if (record) {
            assertControlledRuntimeTransition(record, record);
            assertTaskControlTaskSnapshot(task, state, record.plan.execution);
            const backend = (task.payload as { runnerControlledBackend?: { version?: number; taskId?: string; backend?: string; kind?: string;
              state?: string; ref?: unknown; receipt?: { hash?: unknown } } } | undefined)?.runnerControlledBackend;
            return !!record.plan.pins.gitProof && isDeepStrictEqual(record.plan.launch, state.launch)
              && ["running", "exited"].includes(record.phase) && checkpoint.phase === record.phase
              && (record.phase === "exited" ? checkpoint.exitCode === 0 : checkpoint.exitCode === undefined)
              && isDeepStrictEqual(record.frozen?.native, state.native) && record.processId === checkpoint.processId
              && isDeepStrictEqual(record.plan.execution, checkpoint.execution)
              && backend?.version === 1 && backend.taskId === task.id && backend.backend === "ax" && backend.kind === "dedicated-task-guest"
              && backend.state === "ready" && isDeepStrictEqual(backend.ref, state.launch.route)
              && backend.receipt?.hash === record.plan.isolationPolicy.receiptHash;
          }
          if (Object.hasOwn(checkpoint, "controlledRuntime") || checkpoint.execution.executionId === state.launch.initialExecutionId) return false;
          controlledMrStop(task, state); // Original confirmed stop survives the postflight checkpoint.
          return true;
        }
        const stop = assertTaskControlledStop(task, { taskId: state.taskId, revision: state.revision, epoch: state.epoch,
          mode: state.mode, bindingHash: state.bindingHash, stateJson: state });
        if (checkpoint?.backend !== "ax" || checkpoint.phase !== "exited" || checkpoint.exitCode !== 0 || !checkpoint.processId
          || !isDeepStrictEqual(checkpoint.execution.task, state.launch.route)) return false;
        if (state.failure && (!isDeepStrictEqual(record, stop.record) || !isDeepStrictEqual(checkpoint.execution, stop.record.plan.execution)
          || checkpoint.processId !== stop.record.processId)) return false;
        return true;
      } catch { return false; }
    }
    if (checkpoint?.backend !== "ax" || !record || !isDeepStrictEqual(record.plan.launch, state.launch)) return false;
    try { assertControlledRuntimeTransition(record, record); } catch { return false; }
    if (purpose === "read" && state.completion && ["COMPLETED", "COMPLETED_WITH_POLICY_VIOLATION"].includes(task.status)) return true;
    if (task.status !== "RUNNING" || !task.runOwner || !(Date.parse(task.runClaimUntil ?? "") > Date.now())
      || state.completion || state.failure || record.phase !== "running" || checkpoint.phase !== "running"
      || !record.processId || !state.native || record.processId !== checkpoint.processId || record.processId !== state.native.processId
      || !record.frozen || !record.isolationRoles || !isDeepStrictEqual(record.frozen.native, state.native)) return false;
    try {
      const process = await guest.getProcess(record.plan.execution.task, record.processId);
      return process.processId === record.processId && process.state === "PROCESS_STATE_RUNNING" && process.pid === record.ownerPid
        && isDeepStrictEqual(process.command, ["node", "/opt/ci-agent/ax-execute.mjs", record.plan.execution.requestPath,
          record.plan.execution.directory, record.plan.execution.requestHash]);
    } catch { return false; }
  };
}
