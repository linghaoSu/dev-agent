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
export type AxCredentialGuestStartupPhase = "credential_guest_plan" | "credential_guest_ensure" |
  "credential_guest_resume" | "credential_guest_ready" | "credential_guest_actor" | "credential_guest_bind";
type MeasureCredentialGuest = <T>(phase: AxCredentialGuestStartupPhase, operation: () => Promise<T>) => Promise<T>;

export function assertAxCredentialGuestTask(task: AxTask, paired: CredentialGuest, workerOptIn?: string) {
  if (task.metadata.name !== paired.task.name || task.metadata.atespace !== paired.task.atespace ||
      task.spec.image !== paired.image || task.spec.debug !== true || !isDeepStrictEqual(task.spec.command, ["sleep", "infinity"]) ||
      (task.spec.env?.length ?? 0) !== 0 || (task.spec.workspaces?.length ?? 0) !== 0 ||
      (task.spec.pinnedActorTemplateName ?? "") !== (paired.pinnedTemplate?.name ?? "") ||
      (task.spec.pinnedActorTemplateUid ?? "") !== (paired.pinnedTemplate?.uid ?? "") ||
      (task.spec.workerOptIn ?? "") !== (workerOptIn ?? "") || (task.status?.workerOptIn ?? "") !== (workerOptIn ?? "")) {
    throw new Error("AX Session credential Guest Task changed");
  }
}

/** Provision a credential-only Guest before uploading any private files. */
export async function prepareAxCredentialGuest(input: {
  db: PrismaClient;
  claim: Claim;
  client: Pick<AxClient, "ensureTask" | "getTask" | "resumeTask" | "resumePinnedTask" | "waitForReady" | "verifyRunningPinnedActor">;
  substrate: Pick<AxSubstrateReader, "getActor">;
  image: string;
  resources?: AxTask["spec"]["resources"];
  pinnedTemplate?: CredentialGuest["pinnedTemplate"];
  timeoutMs: number;
  signal: AbortSignal;
  measure?: MeasureCredentialGuest;
}): Promise<AxSessionCheckpoint> {
  const { db, claim, client, substrate, signal } = input;
  const measure: MeasureCredentialGuest = input.measure ?? (async (_phase, operation) => operation());
  const readOwned = async () => {
    signal.throwIfAborted();
    return readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
  };
  const name = axSessionCredentialGuestName(claim.sessionId, claim.gitlabUserId);
  const checkpoint = await measure("credential_guest_plan", async () => {
    const current = await readOwned();
    if (!isCompletedAxSessionWorkspace(current, claim) && (current.phase !== "prepared" ||
        current.execution.executionId !== axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "agent"))) {
      throw new Error("AX Session credential Guest requires the prepared terminal execution");
    }
    if (current.credentialGuest) return current;
    const task = { name, atespace: current.execution.task.atespace };
    const saved = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
      ...current, revision: current.revision + 1, credentialGuest: { task, image: input.image, phase: "planned",
        ...(input.pinnedTemplate ? { pinnedTemplate: input.pinnedTemplate } : {}) },
    } });
    return readAxSessionCheckpoint(saved.checkpointJson);
  });
  const paired = checkpoint.credentialGuest!;
  const task = paired.task;
  if (paired.image !== input.image || paired.phase === "retired") throw new Error("AX Session credential Guest launch changed");
  const workerOptIn = checkpoint.sandboxWorkerOptIn;
  const specification: AxTask = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: task,
    spec: { image: paired.image, command: ["sleep", "infinity"], debug: true,
      ...(paired.pinnedTemplate ? { pinnedActorTemplateName: paired.pinnedTemplate.name, pinnedActorTemplateUid: paired.pinnedTemplate.uid } : {}),
      ...(input.resources ? { resources: input.resources } : {}), ...(workerOptIn ? { workerOptIn } : {}) },
  };
  const existing = await measure("credential_guest_ensure", async () => {
    // Earlier checkpoints retain their exact name for reads and retirement.
    const existing = paired.phase === "planned" && task.name === name
      ? await client.ensureTask(specification) : await client.getTask(task, signal);
    if (!existing) throw new Error("AX Session credential Guest is missing");
    assertAxCredentialGuestTask(existing, paired, workerOptIn);
    return existing;
  });
  if (paired.phase === "planned") {
    if (task.name === name && existing.status?.phase === "Suspended") {
      await measure("credential_guest_resume", async () => {
        if (!isDeepStrictEqual(await readOwned(), checkpoint)) throw new Error("AX Session credential Guest checkpoint changed");
        const options = { timeoutMs: input.timeoutMs, signal };
        const resumed = paired.pinnedTemplate
          ? await client.resumePinnedTask(existing, existing.status?.pinnedActorUid ?? "", options)
          : await client.resumeTask(task, options);
        assertAxCredentialGuestTask(resumed, paired, workerOptIn);
      });
    }
    await measure("credential_guest_ready", async () => {
      const ready = await client.waitForReady(task, { timeoutMs: input.timeoutMs, signal });
      assertAxCredentialGuestTask(ready, paired, workerOptIn);
    });
  }
  const actorUid = await measure("credential_guest_actor", async () => {
    if (paired.pinnedTemplate) return verifyAxRunningCredentialGuest(client, paired, workerOptIn, signal);
    const actor = await substrate.getActor(task, signal);
    if (!actor || actor.metadata.name !== task.name || actor.metadata.atespace !== task.atespace ||
        !isNonZeroAxUuid(actor.metadata.uid) || (paired.actorUid && paired.actorUid !== actor.metadata.uid)) {
      throw new Error("AX Session credential Guest Actor is unconfirmed");
    }
    return actor.metadata.uid;
  });
  return measure("credential_guest_bind", async () => {
    if (!isDeepStrictEqual(await readOwned(), checkpoint)) throw new Error("AX Session credential Guest checkpoint changed");
    if (paired.phase === "ready") return checkpoint;
    const saved = await checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
      ...checkpoint, revision: checkpoint.revision + 1, credentialGuest: { ...paired, phase: "ready", actorUid },
    } });
    return readAxSessionCheckpoint(saved.checkpointJson);
  });
}

export async function verifyAxRunningCredentialGuest(client: Pick<AxClient, "getTask" | "verifyRunningPinnedActor">,
  paired: CredentialGuest, workerOptIn?: string, signal?: AbortSignal): Promise<string> {
  const current = await client.getTask(paired.task, signal);
  const uid = current?.status?.pinnedActorUid;
  if (!paired.pinnedTemplate || !current || !isNonZeroAxUuid(uid) || (paired.actorUid && paired.actorUid !== uid)) {
    throw new Error("AX Session credential Guest Actor binding is unavailable");
  }
  assertAxCredentialGuestTask(current, paired, workerOptIn);
  if (!await client.verifyRunningPinnedActor(current, signal)) throw new Error("AX Session credential Guest Actor is unconfirmed by Control");
  return uid;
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
