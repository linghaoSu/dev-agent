import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { isNonZeroAxUuid, type AxClient, type AxTask } from "@ci-agent/runner/src/ax/client.ts";
import type { AxSubstrateReader } from "@ci-agent/runner/src/ax/substrate-read.ts";
import { axSessionCredentialGuestName, axSessionExecutionId, checkpointAxSessionRuntime,
  ownedAxSessionRuntime, readAxSessionCheckpoint, type AxSessionCheckpoint } from "./runtime.ts";

type Claim = { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string };
type CredentialGuest = NonNullable<AxSessionCheckpoint["credentialGuest"]>;

export function assertAxCredentialGuestTask(task: AxTask, paired: CredentialGuest, workerOptIn?: string) {
  if (task.metadata.name !== paired.task.name || task.metadata.atespace !== paired.task.atespace ||
      task.spec.image !== paired.image || task.spec.debug !== true || !isDeepStrictEqual(task.spec.command, ["sleep", "infinity"]) ||
      (task.spec.env?.length ?? 0) !== 0 || (task.spec.workspaces?.length ?? 0) !== 0 ||
      (task.spec.workerOptIn ?? "") !== (workerOptIn ?? "") || (task.status?.workerOptIn ?? "") !== (workerOptIn ?? "")) {
    throw new Error("AX Session credential Guest Task changed");
  }
}

/** Provision a credential-only Guest before uploading any private files. */
export async function prepareAxCredentialGuest(input: {
  db: PrismaClient;
  claim: Claim;
  client: Pick<AxClient, "ensureTask" | "getTask" | "waitForReady">;
  substrate: Pick<AxSubstrateReader, "getActor">;
  image: string;
  resources?: AxTask["spec"]["resources"];
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<AxSessionCheckpoint> {
  const { db, claim, client, substrate, signal } = input;
  const readOwned = async () => {
    signal.throwIfAborted();
    return readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
  };
  let checkpoint = await readOwned();
  if (checkpoint.phase !== "prepared" ||
      checkpoint.execution.executionId !== axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "agent")) {
    throw new Error("AX Session credential Guest requires the prepared terminal execution");
  }
  const task = { name: axSessionCredentialGuestName(claim.sessionId, claim.gitlabUserId),
    atespace: checkpoint.execution.task.atespace };
  if (!checkpoint.credentialGuest) {
    const saved = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
      ...checkpoint, revision: checkpoint.revision + 1, credentialGuest: { task, image: input.image, phase: "planned" },
    } });
    checkpoint = readAxSessionCheckpoint(saved.checkpointJson);
  }
  const paired = checkpoint.credentialGuest!;
  if (paired.image !== input.image || paired.phase === "retired") throw new Error("AX Session credential Guest launch changed");
  const workerOptIn = checkpoint.sandboxWorkerOptIn;
  const specification: AxTask = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: task,
    spec: { image: paired.image, command: ["sleep", "infinity"], debug: true,
      ...(input.resources ? { resources: input.resources } : {}), ...(workerOptIn ? { workerOptIn } : {}) },
  };
  const existing = paired.phase === "planned" ? await client.ensureTask(specification) : await client.getTask(task, signal);
  if (!existing) throw new Error("AX Session credential Guest is missing");
  assertAxCredentialGuestTask(existing, paired, workerOptIn);
  if (paired.phase === "planned") {
    const ready = await client.waitForReady(task, { timeoutMs: input.timeoutMs, signal });
    assertAxCredentialGuestTask(ready, paired, workerOptIn);
  }
  const actor = await substrate.getActor(task, signal);
  if (!actor || actor.metadata.name !== task.name || actor.metadata.atespace !== task.atespace ||
      !isNonZeroAxUuid(actor.metadata.uid) || (paired.actorUid && paired.actorUid !== actor.metadata.uid)) {
    throw new Error("AX Session credential Guest Actor is unconfirmed");
  }
  if (!isDeepStrictEqual(await readOwned(), checkpoint)) throw new Error("AX Session credential Guest checkpoint changed");
  if (paired.phase === "ready") return checkpoint;
  const saved = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
    ...checkpoint, revision: checkpoint.revision + 1, credentialGuest: { ...paired, phase: "ready", actorUid: actor.metadata.uid },
  } });
  return readAxSessionCheckpoint(saved.checkpointJson);
}
