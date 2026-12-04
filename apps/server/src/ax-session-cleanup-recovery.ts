import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient, AxProcess } from "@ci-agent/runner/src/ax/guest.ts";
import { recoverAxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxHistoryArchiveBinding } from "./ax-session-history-archive.ts";
import { buildAxSessionRecoveryCommand, type AxSessionNativeObservation } from "./ax-session-recovery-command.ts";
import { AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT, AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT_SHA256 } from "./ax-session-recovery-predecessor.ts";
import { AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT, AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT_SHA256 } from "./ax-session-recovery-predecessor-v2.ts";
import { AX_SESSION_CLEANUP_FAILURE_STAGES, MAX_AX_SESSION_CLEANUP_ATTEMPTS,
  checkpointAxSessionRuntime, ownedClosedAxSessionRuntime, readAxSessionCheckpoint, type AxSessionCheckpoint, type AxSessionCleanupAttempt,
  type AxSessionCleanupRecovery, assertAxSessionSandbox,
} from "./ax-session-runtime.ts";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const commandHash = (command: string[]) => digest(JSON.stringify(command));
const missing = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 5;
function unconfirmed(): never { throw new Error("AX Session cleanup export is unconfirmed; retaining sandbox"); }

/** Independent maintenance of a CLOSED Session. It cannot authorize a business
 * Task result, repeat the agent command, or manufacture its missing exit code. */
export async function recoverClosedAxSessionHistory(input: {
  db: PrismaClient; guest: AxGuestClient; client: AxClient; image: string;
  legacyImage?: string;
  taskId: string; sessionId: string; gitlabUserId: number; runOwner: string;
  archive: Omit<AxHistoryArchiveBinding, "execution">;
}): Promise<AxSessionCheckpoint> {
  let checkpoint = readAxSessionCheckpoint((await ownedClosedAxSessionRuntime(input.db, input)).checkpointJson);
  if (!checkpoint.processId || !["running", "unconfirmed"].includes(checkpoint.phase)) unconfirmed();
  const originalProcessId = checkpoint.processId;
  let recovery = checkpoint.cleanupRecovery;
  if (recovery?.phase === "confirmed") return checkpoint;
  if (recovery?.phase === "export-starting") unconfirmed(); // Lost launch ACK must never be replayed.
  const execution = checkpoint.execution;
  try { assertAxSessionSandbox(await input.client.getTask(execution.task), checkpoint, input); }
  catch { unconfirmed(); }
  const originalCommand = ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash];
  let needsLaunch = !recovery;
  if (!recovery) {
    let observation: AxSessionNativeObservation;
    let process: AxProcess | undefined;
    try { process = await input.guest.getProcess(execution.task, checkpoint.processId); }
    catch (error) { if (!missing(error)) throw error; }
    if (process) {
      if (process.processId !== checkpoint.processId || !isDeepStrictEqual(process.command, originalCommand) ||
          !Number.isSafeInteger(process.pid) || process.pid! <= 1) unconfirmed();
      if (process.state === "PROCESS_STATE_RUNNING") {
        await ownedClosedAxSessionRuntime(input.db, input);
        process = await input.guest.stopProcess(execution.task, checkpoint.processId, 30_000);
      }
      if (process.processId !== checkpoint.processId || process.state !== "PROCESS_STATE_EXITED" ||
          !isDeepStrictEqual(process.command, originalCommand) || !Number.isSafeInteger(process.pid) || process.pid! <= 1 ||
          !Number.isInteger(process.exitCode) || process.exitCode < 0 || process.exitCode > 255) unconfirmed();
      const result = await recoverAxExecution(input.guest, execution);
      if (result) {
        if (process.exitCode !== result.exitCode) unconfirmed();
        return readAxSessionCheckpoint((await checkpointAxSessionRuntime(input.db, { ...input, checkpoint: {
          ...checkpoint, phase: "exited", exitCode: result.exitCode, offsets: result.offsets, revision: checkpoint.revision + 1,
        } })).checkpointJson);
      }
      observation = { state: "exited", osPid: process.pid!, exitCode: process.exitCode, commandHash: commandHash(originalCommand) };
    } else observation = { state: "missing" }; // This is absence, never an exit receipt.
    const launch = buildAxSessionRecoveryCommand({ ...input, execution, savedNativeProcessId: checkpoint.processId,
      nativeObservation: observation });
    recovery = { version: 1, taskId: input.taskId, sessionId: input.sessionId, gitlabUserId: input.gitlabUserId,
      savedNativeProcessId: checkpoint.processId, nativeObservation: observation, commandHash: commandHash(launch.command), phase: "export-starting" };
  }
  const launch = buildAxSessionRecoveryCommand({ ...input, execution, savedNativeProcessId: originalProcessId,
    nativeObservation: recovery.nativeObservation });
  const nextCommandHash = commandHash(launch.command);
  if (!needsLaunch && nextCommandHash !== recovery.commandHash) {
    const attempts = recovery.maintenanceAttempts ?? [];
    if (attempts.length >= MAX_AX_SESSION_CLEANUP_ATTEMPTS || attempts.some(attempt => attempt.commandHash === nextCommandHash)) unconfirmed();
    const attempt = await readMaintenanceAttempt(input.guest, checkpoint, recovery, launch.command);
    recovery = { ...recovery, commandHash: nextCommandHash, phase: "export-starting", processId: undefined,
      maintenanceAttempts: [...attempts, attempt] };
    needsLaunch = true;
  }
  if (needsLaunch) {
    checkpoint = readAxSessionCheckpoint((await checkpointAxSessionRuntime(input.db, { ...input,
      checkpoint: { ...checkpoint, revision: checkpoint.revision + 1, cleanupRecovery: recovery } })).checkpointJson);
    // A missing reply or failed acknowledgement retains export-starting.
    const started = await input.guest.startProcess(execution.task, { ...launch, timeoutMs: 120_000, stdin: false });
    if (!started.processId || started.processId === checkpoint.processId) unconfirmed();
    recovery = { ...recovery, phase: "export-running", processId: started.processId };
    checkpoint = readAxSessionCheckpoint((await checkpointAxSessionRuntime(input.db, { ...input,
      checkpoint: { ...checkpoint, revision: checkpoint.revision + 1, cleanupRecovery: recovery } })).checkpointJson);
  }
  if (commandHash(launch.command) !== recovery.commandHash || !recovery.processId) unconfirmed();
  let receipt = await input.guest.getProcess(execution.task, recovery.processId);
  if (receipt.state === "PROCESS_STATE_RUNNING") {
    receipt = (await input.guest.followProcess(execution.task, recovery.processId, { timeoutMs: 120_000 })).process;
  }
  if (receipt.processId !== recovery.processId || receipt.state !== "PROCESS_STATE_EXITED" || receipt.exitCode !== 0 ||
      !isDeepStrictEqual(receipt.command, launch.command) || !Number.isSafeInteger(receipt.pid) || receipt.pid! <= 1) unconfirmed();
  const proofRaw = await readBoundedAxSessionRecoveryFile(input.guest, execution, `${execution.directory}/session-cleanup-export.json`, 64 * 1024);
  let proof: Record<string, any>;
  try { proof = JSON.parse(proofRaw.toString("utf8")); } catch { unconfirmed(); }
  const quiescence = proof.quiescence;
  if (proof.version !== 1 || proof.taskId !== input.taskId || proof.sessionId !== input.sessionId || proof.gitlabUserId !== input.gitlabUserId ||
      proof.executionId !== execution.executionId || proof.requestHash !== execution.requestHash || proof.savedNativeProcessId !== checkpoint.processId ||
      !isDeepStrictEqual(proof.nativeObservation, recovery.nativeObservation) || !/^[a-f0-9]{64}$/.test(proof.manifestHash) ||
      quiescence?.method !== "linux-proc-all" || quiescence.maintenancePid !== receipt.pid ||
      typeof quiescence.maintenanceStartTicks !== "string" || !/^\d+$/.test(quiescence.maintenanceStartTicks) ||
      !Array.isArray(quiescence.systemPids) || quiescence.systemPids.length < 1 || quiescence.systemPids.length > 2 ||
      !quiescence.systemPids.some((row: any) => row?.pid === 1 && row.kind === "ax-task-runner") ||
      quiescence.systemPids.some((row: any) => !row || !Number.isSafeInteger(row.pid) || row.pid < 1 ||
        typeof row.startTicks !== "string" || !/^\d+$/.test(row.startTicks) ||
        (row.pid === 1 ? row.kind !== "ax-task-runner" : row.kind !== "sleep-infinity")) ||
      new Set(quiescence.systemPids.map((row: any) => row.pid)).size !== quiescence.systemPids.length ||
      !Array.isArray(quiescence.observedPids) ||
      quiescence.observedPids.length > 4096 || !quiescence.observedPids.includes(receipt.pid) ||
      quiescence.systemPids.some((row: any) => !quiescence.observedPids.includes(row.pid)) ||
      new Set(quiescence.observedPids).size !== quiescence.observedPids.length ||
      quiescence.observedPids.some((pid: unknown) => !Number.isSafeInteger(pid) || Number(pid) < 1)) unconfirmed();
  const manifest = await readBoundedAxSessionRecoveryFile(input.guest, execution, `${execution.directory}/session-history.json`, 48 * 1024 * 1024);
  if (digest(manifest) !== proof.manifestHash) unconfirmed();
  recovery = { ...recovery, phase: "confirmed", manifestHash: proof.manifestHash, proofHash: digest(proofRaw) };
  return readAxSessionCheckpoint((await checkpointAxSessionRuntime(input.db, { ...input,
    checkpoint: { ...checkpoint, revision: checkpoint.revision + 1, cleanupRecovery: recovery } })).checkpointJson);
}

/** A source upgrade may attempt independent maintenance of an acknowledged
 * prior launch. Missing metadata cannot revalidate the old argv or prove exit;
 * the saved intent must match a fixed reviewed predecessor with this binding.
 * The new fixed script's
 * all-process quiescence and exclusive export, then EXIT0/full proof, authorize
 * cleanup. A lost launch ACK or any partial export always retains its fences. */
async function readMaintenanceAttempt(guest: AxGuestClient, checkpoint: AxSessionCheckpoint,
  recovery: AxSessionCleanupRecovery, nextCommand: string[]): Promise<AxSessionCleanupAttempt> {
  if (recovery.phase !== "export-running" || !recovery.processId) unconfirmed();
  const execution = checkpoint.execution, processId = recovery.processId;
  const predecessors = [
    { script: AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT, hash: AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT_SHA256 },
    { script: AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT, hash: AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT_SHA256 },
  ];
  if (predecessors.some(value => digest(value.script) !== value.hash)) unconfirmed();
  const predecessor = predecessors.find(value => recovery.commandHash === commandHash(["node", "-e", value.script, nextCommand[3]!]));
  if (!predecessor) unconfirmed();
  let actual: AxProcess | undefined, processMissing = false;
  try { actual = await guest.getProcess(execution.task, processId); }
  catch (error) { if (!missing(error)) throw error; processMissing = true; }
  if (processMissing) {
    await assertExportFilesAbsent(guest, checkpoint);
    try { await guest.getProcess(execution.task, processId); unconfirmed(); }
    catch (error) { if (!missing(error)) throw error; }
    return { state: "missing", commandHash: recovery.commandHash, processId, rpcCode: 5, exportFilesAbsent: true };
  }
  if (!actual) unconfirmed();
  const exactFailure = (process: AxProcess) => process.processId === processId && process.state === "PROCESS_STATE_EXITED" &&
    process.exitCode === 75 && Number.isSafeInteger(process.pid) && process.pid! > 1 && Array.isArray(process.command) &&
    process.command.every(value => typeof value === "string") && commandHash(process.command) === recovery.commandHash &&
    process.command.length === 4 && process.command[0] === "node" && process.command[1] === "-e" &&
    digest(process.command[2]!) === predecessor.hash && process.command[3] === nextCommand[3];
  if (!exactFailure(actual)) unconfirmed();
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] }; let bytes = 0, frames = 0;
  const streamed = await guest.followProcess(execution.task, processId, { timeoutMs: 10_000, offsets: { stdout: 0, stderr: 0 },
    onOutput(source, data) { bytes += data.length; frames++; if (bytes > 4096 || frames > 64) unconfirmed(); output[source].push(data); } });
  if (streamed.process.processId !== processId || streamed.process.state !== "PROCESS_STATE_EXITED" || streamed.process.exitCode !== 75) unconfirmed();
  const stderr = Buffer.concat(output.stderr);
  const stage = AX_SESSION_CLEANUP_FAILURE_STAGES.find(value => stderr.equals(Buffer.from(`AX Session recovery export is unconfirmed; stage=${value}\n`)));
  if (Buffer.concat(output.stdout).length !== 0 || !stage) unconfirmed();
  const after = await guest.getProcess(execution.task, processId);
  if (!exactFailure(after) || after.pid !== actual.pid) unconfirmed();
  await assertExportFilesAbsent(guest, checkpoint);
  return { state: "failed", commandHash: recovery.commandHash, processId, osPid: actual.pid!, exitCode: 75, stage,
    stderrHash: digest(stderr), stderrBytes: stderr.length, exportFilesAbsent: true };
}

async function assertExportFilesAbsent(guest: AxGuestClient, checkpoint: AxSessionCheckpoint): Promise<void> {
  const execution = checkpoint.execution;
  for (const filename of ["session-history.json", "session-history.json.tmp", "session-cleanup-export.json", "session-cleanup-export.json.tmp"]) {
    try {
      // An empty file or even a single output chunk is presence, never absence.
      for await (const _chunk of guest.readFile(execution.task, `${execution.directory}/${filename}`)) unconfirmed();
      unconfirmed();
    } catch (error) { if (!missing(error)) throw error; }
  }
}

export async function readBoundedAxSessionRecoveryFile(guest: AxGuestClient, execution: AxSessionCheckpoint["execution"], filename: string, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of guest.readFile(execution.task, filename)) {
    size += chunk.length; if (size > limit) unconfirmed(); chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
