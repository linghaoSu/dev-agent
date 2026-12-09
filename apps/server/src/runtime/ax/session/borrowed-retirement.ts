import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AxBackendStopIdentity, AxClient, AxTask, AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { axSandboxTaskGeneration } from "./runtime.ts";

export type AxBorrowedRetirement = {
  pristine?: never;
  phase: "dispatched" | "stopped" | "retired";
  identity: AxBackendStopIdentity;
} | {
  pristine: true;
  phase: "stopped" | "retired";
  identity: Pick<AxBackendStopIdentity, "actorUid" | "actorTemplateUid">;
};

type BoundBorrower = {
  task: AxTaskRef;
  template: AxTaskRef & { uid: string };
  actorUid: string;
  generation: NonNullable<ReturnType<typeof axSandboxTaskGeneration>>;
};

export function assertAxBorrowedTask(native: AxTask | undefined, expected: BoundBorrower): asserts native is AxTask {
  if (!native || native.metadata.name !== expected.task.name || native.metadata.atespace !== expected.task.atespace ||
      !isDeepStrictEqual(axSandboxTaskGeneration(native), expected.generation) ||
      native.spec.pinnedActorTemplateName !== expected.template.name || native.spec.pinnedActorTemplateUid !== expected.template.uid ||
      native.status?.pinnedActorUid !== expected.actorUid) {
    throw new Error("AX Session borrowed Task is not the original generation and Actor");
  }
}

/** Persist one operation for the exact Actor. Control can accept the same
 * operation once if a worker stopped before sending it. */
export async function retireAxBorrowedSessionGuest(input: BoundBorrower & {
  client: Pick<AxClient, "getTask" | "observeRunningPinnedActorStopCoordinates" |
    "stopTaskBackend" | "readBackendStopReceipt" | "retireStoppedTask">;
  retirement?: AxBorrowedRetirement;
  assertOwned(): Promise<void>;
  save(next: AxBorrowedRetirement): Promise<void>;
}) {
  const { task, client } = input;
  let retirement = input.retirement;
  if (retirement?.phase === "retired") return;
  if (retirement?.pristine) throw new Error("AX pristine retirement must use its original receipt route");
  const dispatch = async (identity: AxBackendStopIdentity) => {
    await input.assertOwned();
    return client.stopTaskBackend(task, identity).catch(() => client.readBackendStopReceipt(task, identity));
  };
  await input.assertOwned();
  if (!retirement) {
    const native = await client.getTask(task);
    assertAxBorrowedTask(native, input);
    const coordinates = await client.observeRunningPinnedActorStopCoordinates(native, input.template);
    if (!coordinates || coordinates.actorUid !== input.actorUid) {
      throw new Error("AX Session borrowed Task has no exact current stop coordinates");
    }
    const identity = { ...coordinates, operationId: randomUUID() };
    retirement = { phase: "dispatched", identity };
    await input.save(retirement);
    const receipt = await dispatch(identity);
    if (!receipt) throw new Error("AX Session borrowed Task stop is unconfirmed");
  } else if (retirement.phase === "dispatched") {
    const native = await client.getTask(task);
    assertAxBorrowedTask(native, input);
    const receipt = native.status?.strictStop
      ? await client.readBackendStopReceipt(task, retirement.identity)
      : await dispatch(retirement.identity);
    if (!receipt) throw new Error("AX Session borrowed Task stop is unconfirmed");
  }
  if (retirement.phase === "dispatched") {
    retirement = { ...retirement, phase: "stopped" };
    await input.save(retirement);
  }
  await input.assertOwned();
  const stopped = await client.getTask(task);
  if (stopped) {
    assertAxBorrowedTask(stopped, input);
    try { await client.retireStoppedTask(task, retirement.identity); }
    catch (error) { if (await client.getTask(task)) throw error; }
    if (await client.getTask(task)) throw new Error("AX Session borrowed Task retirement is unconfirmed");
  }
  await input.save({ ...retirement, phase: "retired" });
}
