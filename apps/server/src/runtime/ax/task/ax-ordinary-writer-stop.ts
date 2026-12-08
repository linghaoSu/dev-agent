import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { isNonZeroAxUuid, type AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { SecretRedactor, Task } from "@ci-agent/shared";
import type { TaskStore } from "../../../store.ts";
import { withAxTerminalMrWriterClaim, type AxTerminalMrWriterClaim } from "../credentials/ax-credential-reservation.ts";
import { AX_ORDINARY_WRITER_STOP_FIELD as STOP_FIELD, hasAxOrdinaryWriterStopIntent, ordinaryControlStopReceipt, ordinaryStopExecutionBinding,
  originalOrdinaryActor, type WriterBinding, type WriterStopIntent } from "./ax-ordinary-stop-evidence.ts";

function payloadOf(task: Task): Record<string, unknown> {
  return task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload as Record<string, unknown> : {};
}

function exactBinding(task: Task, claim: AxTerminalMrWriterClaim): WriterBinding | undefined {
  const execution = ordinaryStopExecutionBinding(task, claim.attemptId);
  return execution && { ...execution, writerHash: createHash("sha256").update(claim.token).digest("hex") };
}

function assertCurrentIntent(task: Task, claim: AxTerminalMrWriterClaim, intent: WriterStopIntent): void {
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
  const original = running ? originalOrdinaryActor(candidate, binding) : undefined;
  if (!hasAxOrdinaryWriterStopIntent(task) && !original) return false;
  const { intent, dispatch } = await withAxTerminalMrWriterClaim(db, claim, async (tx, current) => {
    if (!isDeepStrictEqual(exactBinding(current, claim), binding)) throw new Error("AX writer stop lost its original attempt");
    const payload = payloadOf(current);
    const saved = payload[STOP_FIELD] as Partial<WriterStopIntent> | undefined;
    if (hasAxOrdinaryWriterStopIntent(current)) {
      if (saved?.version !== 1 || !isDeepStrictEqual(saved.binding, binding) || !isNonZeroAxUuid(saved.operationId) || !saved.original) {
        throw new Error("AX writer stop intent does not match the original reservation");
      }
      // The app may have saved its intent without reaching Control. Only a
      // fresh observation without a Control marker permits the same operation.
      return { intent: saved as WriterStopIntent, dispatch: isDeepStrictEqual(original, saved.original) };
    }
    if (!original) throw new Error("AX writer stop lost its original Actor");
    const intent: WriterStopIntent = { version: 1, binding, original, operationId: randomUUID() };
    await tx.task.update({ where: { id: current.id }, data: { payloadJson: { ...payload, [STOP_FIELD]: intent } as unknown as Prisma.InputJsonValue } });
    return { intent, dispatch: true };
  });

  if (dispatch) {
    await withAxTerminalMrWriterClaim(db, claim, async (_tx, current) => assertCurrentIntent(current, claim, intent));
    signal.throwIfAborted();
    await client.stopOrdinaryTaskBackend(binding.ref, binding.incarnation, intent.operationId, signal);
  }
  const receipt = ordinaryControlStopReceipt(dispatch ? await client.getTask(binding.ref, signal) : candidate, intent);
  if (!receipt) {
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
