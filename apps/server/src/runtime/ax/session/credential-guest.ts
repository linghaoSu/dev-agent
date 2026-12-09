import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { isNonZeroAxUuid, type AxClient, type AxTask } from "@ci-agent/runner/src/ax/client.ts";
import { uploadAxExecution, type AxExecutionUpload } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { RunnerExecutionCheckpoint } from "@ci-agent/shared";
import { bindAxCredentialExecution } from "../credentials/ax-credential-reservation.ts";
import { assertAxBorrowedTask } from "./borrowed-retirement.ts";
import { verifyPairedAxSessionImage } from "./paired-image.ts";
import { axSandboxTaskGeneration, axSessionCredentialGuestName, axSessionExecutionId, checkpointAxSessionRuntime,
  ownedAxSessionRuntime, readAxSessionCheckpoint, type AxCredentialGuestCheckpoint, type AxSessionCheckpoint } from "./runtime.ts";

type Claim = Parameters<typeof ownedAxSessionRuntime>[1];

function ownerCheck(db: PrismaClient, claim: Claim, signal: AbortSignal) {
  return async () => {
    signal.throwIfAborted();
    return readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
  };
}

function saveCredentialGuest(db: PrismaClient, claim: Claim, current: AxSessionCheckpoint, credentialGuest: AxCredentialGuestCheckpoint) {
  return checkpointAxSessionRuntime(db, { ...claim, checkpoint: {
    ...current, revision: current.revision + 1, credentialGuest,
  } }).then(row => readAxSessionCheckpoint(row.checkpointJson));
}

export async function verifyAxRunningCredentialGuest(client: Pick<AxClient, "getTask" | "verifyRunningPinnedActor">,
  pair: AxCredentialGuestCheckpoint, signal: AbortSignal): Promise<AxTask> {
  if (!pair.actorUid || !pair.generation || pair.retirement) throw new Error("AX credential Guest binding is unavailable");
  const native = await client.getTask(pair.task, signal);
  assertAxBorrowedTask(native, { task: pair.task, template: pair.template, actorUid: pair.actorUid, generation: pair.generation });
  if (native.spec.image !== pair.image || !await client.verifyRunningPinnedActor(native, signal)) {
    throw new Error("AX credential Guest is not the original ready Actor");
  }
  return native;
}

/** A fresh Credential Guest borrows the same approved source as the Workspace. */
export async function prepareAxCredentialGuest(input: {
  db: PrismaClient; claim: Claim; guest: AxGuestClient; signal: AbortSignal; timeoutMs: number;
  client: Pick<AxClient, "getTask" | "ensureTask" | "resumeBorrowedSessionTask" | "waitForReady" | "verifyRunningPinnedActor">;
}) {
  const { db, claim, client, signal } = input;
  const owned = ownerCheck(db, claim, signal);
  let saved = await owned();
  const borrowed = saved.borrowedWorkspace;
  if (!borrowed?.actorUid || !saved.sandboxImage || saved.execution.executionId !== axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "workspace") ||
      saved.phase !== "exited" || saved.exitCode !== 0) throw new Error("AX credential Guest requires its prepared Workspace");
  if (!saved.credentialGuest) {
    saved = await saveCredentialGuest(db, claim, saved, { image: saved.sandboxImage, template: borrowed.template, phase: "planned",
      task: { atespace: saved.execution.task.atespace, name: axSessionCredentialGuestName(claim.sessionId, claim.gitlabUserId) } });
  }
  let pair = saved.credentialGuest!;
  if (pair.phase === "planned") {
    saved = await saveCredentialGuest(db, claim, saved, { ...pair, phase: "creating" });
    pair = saved.credentialGuest!;
  }
  if (pair.phase === "creating") {
    // The fixed ref and pinned template were sealed before EnsureTask. Its
    // same-spec recovery may recover a lost creation reply before we bind a UID.
    await owned();
    const created = await client.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: pair.task,
      spec: { image: pair.image, command: ["sleep", "infinity"], debug: true,
        pinnedActorTemplateName: pair.template.name, pinnedActorTemplateUid: pair.template.uid },
    });
    const generation = axSandboxTaskGeneration(created), actorUid = created.status?.pinnedActorUid;
    if (!generation || !isNonZeroAxUuid(actorUid)) throw new Error("AX credential Guest has no exact native Actor receipt");
    assertAxBorrowedTask(created, { ...pair, generation, actorUid });
    await owned();
    saved = await saveCredentialGuest(db, claim, saved, { ...pair, phase: "bound", generation, actorUid });
    pair = saved.credentialGuest!;
  }
  if (pair.phase === "bound") {
    if (!pair.actorUid || !pair.generation) throw new Error("AX credential Guest binding is missing");
    const native = await client.getTask(pair.task, signal);
    assertAxBorrowedTask(native, { ...pair, actorUid: pair.actorUid, generation: pair.generation });
    const options = { timeoutMs: input.timeoutMs, signal };
    if (native.status?.phase === "Suspended" || native.status?.requireStrictStopWorker !== true) {
      await client.resumeBorrowedSessionTask(native, pair.actorUid, options);
    }
    const ready = await client.waitForReady(pair.task, options);
    if (ready.status?.requireStrictStopWorker !== true) throw new Error("AX credential Guest lacks strict Worker placement");
    await verifyAxRunningCredentialGuest(client, pair, signal);
    if (!await verifyPairedAxSessionImage({ guest: input.guest, task: pair.task, image: pair.image, signal })) {
      throw new Error("AX credential Guest has no pinned paired image");
    }
    await owned();
    saved = await saveCredentialGuest(db, claim, saved, { ...pair, phase: "ready" });
  }
  return saved.credentialGuest!;
}

export async function startAxCredentialAppServer(input: {
  db: PrismaClient; claim: Claim; signal: AbortSignal; timeoutMs: number;
  client: Pick<AxClient, "getTask" | "verifyRunningPinnedActor">;
  guest: Pick<AxGuestClient, "startProcess" | "writeFile">;
  upload: AxExecutionUpload; reservation?: { key: string; token: string };
}) {
  const { db, claim, client, guest, upload, signal } = input;
  const owned = ownerCheck(db, claim, signal);
  let saved = await owned();
  const pair = saved.credentialGuest;
  const execution = upload.execution;
  if (pair?.phase !== "ready" || pair.appServer || saved.phase !== "prepared" ||
      !isDeepStrictEqual(execution.task, pair.task) || execution.executionId !== axSessionExecutionId(claim.sessionId, claim.gitlabUserId, "app-server")) {
    throw new Error("AX credential app-server requires its original unstarted launch");
  }
  const save = async (appServer: RunnerExecutionCheckpoint) => {
    saved = await saveCredentialGuest(db, claim, saved, { ...pair, appServer });
    return appServer;
  };
  await verifyAxRunningCredentialGuest(client, pair, signal);
  const prepared = await save({ backend: "ax", revision: 0, phase: "prepared", execution, offsets: { stdout: 0, stderr: 0 } });
  if (input.reservation) await bindAxCredentialExecution(db, { ...claim, ...input.reservation, attemptId: execution.executionId,
    session: { sessionId: claim.sessionId, gitlabUserId: claim.gitlabUserId },
  }, execution);
  await owned();
  await uploadAxExecution(guest, upload, signal);
  await verifyAxRunningCredentialGuest(client, pair, signal);
  await owned();
  const starting = await save({ ...prepared, revision: prepared.revision + 1, phase: "starting" });
  const process = await guest.startProcess(pair.task, {
    command: ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash],
    cwd: path.posix.dirname(execution.requestPath), timeoutMs: input.timeoutMs,
  }, signal);
  const running = await save({ ...starting, revision: starting.revision + 1, phase: "running", processId: process.processId });
  if (process.state !== "PROCESS_STATE_RUNNING") throw new Error("AX credential app-server exited during launch");
  return running;
}
