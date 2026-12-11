import { isDeepStrictEqual } from "node:util";
import { isNonZeroAxUuid, readAxTaskIncarnation, type AxBackendStopIdentity, type AxTask, type AxTaskIncarnation, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { Task } from "@ci-agent/shared";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import { taskAxSandboxIncarnation, taskAxSandboxRef } from "./sandbox.ts";

export const AX_ORDINARY_WRITER_STOP_FIELD = "axProviderWriterStop";
const REVIEW_TRIGGERS = new Set<Task["trigger"]>(["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW"]);

type OriginalActor = { actorUid: string; templateRef: AxTaskRef & { uid: string } };
type ExecutionBinding = { ref: AxTaskRef; incarnation: AxTaskIncarnation; revision: number; attemptId: string; requestHash: string; processId: string };
export type WriterBinding = ExecutionBinding & { writerHash: string };
export type WriterStopIntent = { version: 1; binding: WriterBinding; original: OriginalActor; operationId: string };
type StopReceipt = { completed: true; identity: AxBackendStopIdentity; templateRef: OriginalActor["templateRef"] };

export function hasAxOrdinaryWriterStopIntent(task: Task): boolean {
  return !!task.payload && Object.hasOwn(task.payload, AX_ORDINARY_WRITER_STOP_FIELD);
}

export function ordinaryStopExecutionBinding(task: Task, attemptId: string): ExecutionBinding | undefined {
  const state = task.runnerExecution;
  const provider = providerResolvedFromTask(task);
  if (!task.mergeRequest || task.privateReviewQuestion || !REVIEW_TRIGGERS.has(task.trigger) || !provider?.credentialId ||
      (provider.actual !== "copilot" && provider.actual !== "custom") || state?.phase !== "unconfirmed" ||
      !state.processId || state.execution.guestRole || Object.hasOwn(state, "controlledRuntime")) return;
  const incarnation = taskAxSandboxIncarnation(task);
  if (!incarnation) return;
  const ref = taskAxSandboxRef(task);
  if (!isDeepStrictEqual(state.execution.task, ref) || state.execution.executionId !== attemptId) return;
  return { ref, incarnation, revision: state.revision, attemptId, requestHash: state.execution.requestHash, processId: state.processId };
}

export function originalOrdinaryActor(task: AxTask | undefined, binding: Pick<ExecutionBinding, "ref" | "incarnation">): OriginalActor | undefined {
  if (task?.metadata.name !== binding.ref.name || task.metadata.atespace !== binding.ref.atespace || task.status?.actor !== binding.ref.name ||
      !isDeepStrictEqual(readAxTaskIncarnation(task), binding.incarnation)) return;
  const conditions = task.status.conditions?.filter(c => c.type === "OriginalTaskActor");
  const condition = conditions?.[0];
  if (conditions?.length !== 1 || condition?.status !== "True" || condition.reason !== "Created" || !condition.message || condition.message.length > 1024) return;
  let original;
  try { original = JSON.parse(condition.message); } catch { return; }
  if (!isNonZeroAxUuid(original?.actorUid) || !isNonZeroAxUuid(original?.templateUid) || original.taskId !== binding.incarnation.id ||
      original.taskBirthSeconds !== Number(binding.incarnation.created.seconds) || original.taskBirthNanos !== binding.incarnation.created.nanos ||
      original.templateAtespace !== binding.ref.atespace || typeof original.templateName !== "string" ||
      !new RegExp(`^${binding.ref.name}-tmpl-[0-9a-f]{8}$`).test(original.templateName)) return;
  return { actorUid: original.actorUid, templateRef: { name: original.templateName, atespace: original.templateAtespace, uid: original.templateUid } };
}

function matchingReceipt(receipt: NonNullable<AxTask["status"]>["strictStop"],
  intent: WriterStopIntent): StopReceipt | undefined {
  const identity = receipt?.identity;
  if (receipt?.completed !== true || identity?.operationId !== intent.operationId || identity.actorUid !== intent.original.actorUid ||
      identity.actorTemplateUid !== intent.original.templateRef.uid || !isNonZeroAxUuid(identity.workerUid) || !isNonZeroAxUuid(identity.workerPodUid) ||
      !isDeepStrictEqual(receipt.templateRef, intent.original.templateRef)) return;
  return { completed: true, identity, templateRef: intent.original.templateRef };
}

export function ordinaryControlStopReceipt(task: AxTask | undefined, intent: WriterStopIntent): StopReceipt | undefined {
  if (task?.status?.phase !== "Terminating" || !isDeepStrictEqual(originalOrdinaryActor(task, intent.binding), intent.original)) return;
  return matchingReceipt(task.status.strictStop, intent);
}

/** The app keeps this completed receipt after atomically giving up its exact writer. */
export function ordinaryWriterStopForRetirement(task: Task): (WriterStopIntent & { receipt: StopReceipt }) | undefined {
  const saved = (task.payload as { axProviderWriterStop?: Partial<WriterStopIntent> & { receipt?: StopReceipt } } | undefined)?.axProviderWriterStop;
  const original = saved?.original;
  if (saved?.version !== 1 || !saved.binding || typeof saved.binding.writerHash !== "string" || !/^[a-f0-9]{64}$/.test(saved.binding.writerHash) ||
      !isNonZeroAxUuid(saved.operationId) || !original?.templateRef || !isNonZeroAxUuid(original.actorUid) || !isNonZeroAxUuid(original.templateRef.uid)) return;
  const { writerHash: _writer, ...execution } = saved.binding;
  if (!isDeepStrictEqual(ordinaryStopExecutionBinding(task, execution.attemptId), execution) ||
      original.templateRef.atespace !== execution.ref.atespace ||
      !new RegExp(`^${execution.ref.name}-tmpl-[0-9a-f]{8}$`).test(original.templateRef.name)) return;
  const intent: WriterStopIntent = { version: 1, binding: saved.binding, operationId: saved.operationId, original };
  const receipt = matchingReceipt(saved.receipt, intent);
  return receipt ? { ...intent, receipt } : undefined;
}
