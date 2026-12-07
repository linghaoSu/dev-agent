import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import { isNonZeroAxUuid, type AxClient, type AxTask } from "@ci-agent/runner/src/ax/client.ts";
import { uploadAxExecution, type AxExecutionUpload } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { RunnerExecutionCheckpoint } from "@ci-agent/shared";
import type { AxSubstrateReader } from "@ci-agent/runner/src/ax/substrate-read.ts";
import { bindAxCredentialExecution } from "../credentials/ax-credential-reservation.ts";
import { axSessionCredentialGuestName, axSessionExecutionId, checkpointAxSessionRuntime, isCompletedAxSessionWorkspace,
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
  if (!isCompletedAxSessionWorkspace(checkpoint, claim) && (checkpoint.phase !== "prepared" ||
      checkpoint.execution.executionId !== axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "agent"))) {
    throw new Error("AX Session credential Guest requires the prepared terminal execution");
  }
  const name = axSessionCredentialGuestName(claim.sessionId, claim.gitlabUserId);
  const task = checkpoint.credentialGuest?.task ?? { name, atespace: checkpoint.execution.task.atespace };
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
  // Earlier checkpoints retain their exact name for reads and retirement.
  const existing = paired.phase === "planned" && task.name === name
    ? await client.ensureTask(specification) : await client.getTask(task, signal);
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

export async function assertAxCredentialGuestActor(paired: CredentialGuest, substrate?: Pick<AxSubstrateReader, "getActor">, signal?: AbortSignal) {
  const actor = await substrate?.getActor(paired.task, signal);
  if (!actor || actor.metadata.uid !== paired.actorUid ||
      actor.metadata.name !== paired.task.name || actor.metadata.atespace !== paired.task.atespace) {
    throw new Error("AX Session credential app-server Actor is unconfirmed");
  }
}

/** The caller owns the relay. This starts or observes exactly its persisted credential-side process. */
export async function startOrRecoverAxCredentialAppServer(input: {
  db: PrismaClient;
  claim: Claim;
  client: Pick<AxClient, "getTask">;
  guest: Pick<AxGuestClient, "startProcess" | "getProcess" | "writeFile">;
  substrate: Pick<AxSubstrateReader, "getActor">;
  launch?: { upload: AxExecutionUpload; reservation: { key: string; token: string } };
  timeoutMs: number;
  signal: AbortSignal;
}) {
  const { db, claim, client, guest, substrate, launch, signal } = input;
  const readOwned = async () => {
    signal.throwIfAborted();
    return readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
  };
  let checkpoint = await readOwned();
  const paired = checkpoint.credentialGuest;
  if (paired?.phase !== "ready") throw new Error("AX Session credential Guest is unavailable");
  const native = await client.getTask(paired.task, signal);
  if (!native) throw new Error("AX Session credential Guest is missing");
  assertAxCredentialGuestTask(native, paired, checkpoint.sandboxWorkerOptIn);
  await assertAxCredentialGuestActor(paired, substrate, signal);

  const saved = paired.appServer;
  if (saved?.phase === "running" && saved.processId) {
    const observed = await guest.getProcess(paired.task, saved.processId, signal);
    if (observed.state !== "PROCESS_STATE_RUNNING" || observed.processId !== saved.processId ||
        !isDeepStrictEqual(await readOwned(), checkpoint)) throw new Error("AX Session credential app-server is no longer running");
    return saved;
  }
  if (saved && saved.phase !== "prepared") throw new Error("AX Session credential app-server launch is unconfirmed");
  if (!launch || checkpoint.phase !== "prepared") throw new Error("AX Session credential app-server has no prepared launch");
  const execution = launch.upload.execution;
  const attemptId = axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "app-server");
  if (!isDeepStrictEqual(execution.task, paired.task) || execution.executionId !== attemptId ||
      (saved && !isDeepStrictEqual(saved.execution, execution))) throw new Error("AX Session credential app-server execution changed");

  const save = async (appServer: RunnerExecutionCheckpoint) => {
    checkpoint = readAxSessionCheckpoint((await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
      ...checkpoint, revision: checkpoint.revision + 1, credentialGuest: { ...paired, appServer },
    } })).checkpointJson);
    return appServer;
  };
  const prepared = saved ?? await save({ backend: "ax", revision: 0, phase: "prepared", execution,
    offsets: { stdout: 0, stderr: 0 } });
  await bindAxCredentialExecution(db, { ...claim, ...launch.reservation, attemptId,
    session: { sessionId: claim.sessionId, gitlabUserId: claim.gitlabUserId },
  }, execution);
  await assertAxCredentialGuestActor(paired, substrate, signal);
  await readOwned();
  await uploadAxExecution(guest, launch.upload, signal);
  await assertAxCredentialGuestActor(paired, substrate, signal);
  await readOwned();
  const starting = await save({ ...prepared, revision: prepared.revision + 1, phase: "starting" });
  await readOwned();
  const process = await guest.startProcess(paired.task, {
    command: ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash],
    cwd: path.posix.dirname(execution.requestPath), timeoutMs: input.timeoutMs,
  }, signal);
  const running = await save({ ...starting, revision: starting.revision + 1, phase: "running", processId: process.processId });
  if (process.state !== "PROCESS_STATE_RUNNING") throw new Error("AX Session credential app-server exited during launch");
  return running;
}
