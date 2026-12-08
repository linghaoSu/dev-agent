import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { isNonZeroAxUuid, readAxTaskIncarnation, type AxClient, type AxTask, type AxTaskIncarnation, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { SecretRedactor, Task } from "@ci-agent/shared";
import { providerResolvedFromTask } from "../../../provider-config.ts";
import type { TaskStore } from "../../../store.ts";
import { withAxTerminalMrWriterClaim, type AxTerminalMrWriterClaim } from "../credentials/ax-credential-reservation.ts";
import { taskAxSandboxIncarnation, taskAxSandboxRef } from "./sandbox.ts";

const STOP_FIELD = "axProviderWriterStop";
const REVIEW_TRIGGERS = new Set<Task["trigger"]>(["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW"]);

type OriginalActor = { actorUid: string; templateRef: AxTaskRef & { uid: string } };
type Binding = { ref: AxTaskRef; incarnation: AxTaskIncarnation; revision: number; attemptId: string; requestHash: string; processId: string; writerHash: string };
type Intent = { version: 1; binding: Binding; original: OriginalActor; operationId: string };

function payloadOf(task: Task): Record<string, unknown> {
  return task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload as Record<string, unknown> : {};
}

export function hasAxOrdinaryWriterStopIntent(task: Task): boolean {
  return Object.hasOwn(payloadOf(task), STOP_FIELD);
}

function exactBinding(task: Task, claim: AxTerminalMrWriterClaim): Binding | undefined {
  const state = task.runnerExecution;
  const provider = providerResolvedFromTask(task);
  if (!task.mergeRequest || task.privateReviewQuestion || !REVIEW_TRIGGERS.has(task.trigger) || !provider?.credentialId ||
      (provider.actual !== "copilot" && provider.actual !== "custom") || state?.phase !== "unconfirmed" ||
      !state.processId || state.execution.guestRole || Object.hasOwn(state, "controlledRuntime")) return;
  const incarnation = taskAxSandboxIncarnation(task);
  if (!incarnation) return;
  const ref = taskAxSandboxRef(task);
  if (!isDeepStrictEqual(state.execution.task, ref) || state.execution.executionId !== claim.attemptId) return;
  return { ref, incarnation, revision: state.revision, attemptId: claim.attemptId, requestHash: state.execution.requestHash,
    processId: state.processId, writerHash: createHash("sha256").update(claim.token).digest("hex") };
}

function originalActor(task: AxTask | undefined, binding: Binding): OriginalActor | undefined {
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

function assertCurrentIntent(task: Task, claim: AxTerminalMrWriterClaim, intent: Intent): void {
  if (!isDeepStrictEqual(exactBinding(task, claim), intent.binding) || !isDeepStrictEqual(payloadOf(task)[STOP_FIELD], intent)) {
    throw new Error("AX writer stop lost its original attempt or intent");
  }
}

/** The caller either observed the exact StopProcess without a sealed result or owns an already recorded stop intent. */
export async function settleAxOrdinaryWriterStop(input: {
  db: PrismaClient; store: Pick<TaskStore, "getTask" | "redactStoredTaskText">; client: Pick<AxClient, "getTask" | "stopOrdinaryTaskBackend">;
  claim: AxTerminalMrWriterClaim; signal: AbortSignal; redactor: SecretRedactor;
}): Promise<boolean> {
  const { db, store, client, claim, signal } = input;
  const task = await store.getTask(claim.taskId);
  const binding = task && exactBinding(task, claim);
  if (!task || !binding) return false;
  const candidate = await client.getTask(binding.ref, signal);
  const running = candidate?.status?.phase === "Running" && !candidate.status.strictStop &&
    candidate.status.conditions?.some(c => c.type === "Ready" && c.status === "True");
  const original = running ? originalActor(candidate, binding) : undefined;
  if (!hasAxOrdinaryWriterStopIntent(task) && !original) return false;
  const { intent, dispatch } = await withAxTerminalMrWriterClaim(db, claim, async (tx, current) => {
    if (!isDeepStrictEqual(exactBinding(current, claim), binding)) throw new Error("AX writer stop lost its original attempt");
    const payload = payloadOf(current);
    const saved = payload[STOP_FIELD] as Partial<Intent> | undefined;
    if (hasAxOrdinaryWriterStopIntent(current)) {
      if (saved?.version !== 1 || !isDeepStrictEqual(saved.binding, binding) || !isNonZeroAxUuid(saved.operationId) || !saved.original) {
        throw new Error("AX writer stop intent does not match the original reservation");
      }
      // The app may have saved its intent without reaching Control. Only a
      // fresh observation without a Control marker permits the same operation.
      return { intent: saved as Intent, dispatch: isDeepStrictEqual(original, saved.original) };
    }
    if (!original) throw new Error("AX writer stop lost its original Actor");
    const intent: Intent = { version: 1, binding, original, operationId: randomUUID() };
    await tx.task.update({ where: { id: current.id }, data: { payloadJson: { ...payload, [STOP_FIELD]: intent } as unknown as Prisma.InputJsonValue } });
    return { intent, dispatch: true };
  });

  if (dispatch) {
    await withAxTerminalMrWriterClaim(db, claim, async (_tx, current) => assertCurrentIntent(current, claim, intent));
    signal.throwIfAborted();
    await client.stopOrdinaryTaskBackend(binding.ref, binding.incarnation, intent.operationId, signal);
  }
  const observed = dispatch ? await client.getTask(binding.ref, signal) : candidate;
  const receipt = observed?.status?.strictStop;
  const identity = receipt?.identity;
  if (observed?.status?.phase !== "Terminating" || !isDeepStrictEqual(originalActor(observed, binding), intent.original) || receipt?.completed !== true ||
      identity?.operationId !== intent.operationId || identity.actorUid !== intent.original.actorUid || identity.actorTemplateUid !== intent.original.templateRef.uid ||
      !isNonZeroAxUuid(identity.workerUid) || !isNonZeroAxUuid(identity.workerPodUid) || !isDeepStrictEqual(receipt.templateRef, intent.original.templateRef)) {
    throw new Error("AX writer stop is awaiting a matching physical receipt");
  }
  const swept = await store.redactStoredTaskText(task.id, { text: input.redactor, snapshot: input.redactor });
  if (swept.logScanTruncated) throw new Error("AX cleanup log redaction did not complete");
  signal.throwIfAborted();
  await withAxTerminalMrWriterClaim(db, claim, async (tx, current) => {
    assertCurrentIntent(current, claim, intent);
    const payload = payloadOf(current);
    const removed = await tx.axCredentialReservation.deleteMany({ where: { backend: "ax", key: claim.key, taskId: task.id,
      token: claim.token, attemptId: claim.attemptId } });
    if (removed.count !== 1) throw new Error("AX workspace writer changed before release");
    await tx.task.update({ where: { id: task.id }, data: { payloadJson: { ...payload, [STOP_FIELD]: { ...intent, receipt } } as unknown as Prisma.InputJsonValue } });
  });
  return true;
}
