import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AxGuestClient, AxProcess } from "../packages/runner/src/ax/guest.ts";
import type { AxClient } from "../packages/runner/src/ax/client.ts";
import { recoverClosedAxSessionHistory } from "../apps/server/src/runtime/ax/session/cleanup-recovery.ts";
import { buildAxSessionRecoveryCommand } from "../apps/server/src/runtime/ax/session/recovery-command.ts";
import { AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT, AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT_SHA256 } from "../apps/server/src/runtime/ax/session/recovery-predecessor.ts";
import { AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT, AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT_SHA256 } from "../apps/server/src/runtime/ax/session/recovery-predecessor-v2.ts";
import { axSessionExecutionId, axSessionSandboxName, checkpointAxSessionRuntime, readAxSessionCheckpoint,
  type AxSessionCheckpoint, type AxSessionCleanupAttempt, type AxSessionCleanupFailedAttempt } from "../apps/server/src/runtime/ax/session/runtime.ts";

type PrismaClient = Parameters<typeof checkpointAxSessionRuntime>[0];
type JsonValue = Parameters<typeof readAxSessionCheckpoint>[0];

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const stage = "quiescence-before:records";
const diagnostic = Buffer.from(`AX Session recovery export is unconfirmed; stage=${stage}\n`);
const exportNames = ["session-history.json", "session-history.json.tmp", "session-cleanup-export.json", "session-cleanup-export.json.tmp"];
// Historical immutable argv source, never executed by these coordinator tests.
const previousScript = AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT;

function harness(predecessor = previousScript) {
  const identity = { taskId: "cleanup-task", sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", gitlabUserId: 7, runOwner: "owner" };
  const executionId = axSessionExecutionId(identity.sessionId, 7, "agent");
  const directory = `/workspace/.ci-agent/executions/${executionId}`;
  const execution = { executionId, directory, requestPath: `${directory}/inputs/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/request.json`,
    requestHash: "a".repeat(64), task: { name: axSessionSandboxName(identity.sessionId, 7), atespace: "test-space" } };
  const archive = { version: 1 as const, taskId: identity.taskId, sourceSessionId: identity.sessionId, gitlabUserId: 7,
    projectId: 3533, mergeRequestIid: 5, headSha: "b".repeat(40), workspaceHeadSha: "b".repeat(40), generation: 1,
    credentialId: "personal-cid", provider: "default" as const, workspace: "/workspace/.ci-agent-runtime/repositories/test" };
  const nativeObservation = { state: "missing" as const };
  const launch = buildAxSessionRecoveryCommand({ ...identity, execution, archive, savedNativeProcessId: "original-process", nativeObservation });
  const oldCommand = [...launch.command]; oldCommand[2] = predecessor;
  const checkpoint: AxSessionCheckpoint = { backend: "ax", revision: 41, phase: "running", processId: "original-process",
    offsets: { stdout: 9, stderr: 3 }, execution,
    cleanupRecovery: { version: 1, ...identity, savedNativeProcessId: "original-process", nativeObservation,
      commandHash: hash(JSON.stringify(oldCommand)), phase: "export-running", processId: "old-maintenance" } };
  const row = { gitlabUserId: 7, runOwner: identity.runOwner, runClaimUntil: new Date(Date.now() + 60_000), checkpointJson: structuredClone(checkpoint) };
  const session = { id: identity.sessionId, gitlabUserId: 7, status: "CLOSED", expiresAt: new Date(0) };
  const updates: AxSessionCheckpoint[] = [];
  const tx = {
    $queryRaw: vi.fn(async (query: { strings: string[] }) => query.strings.join("").includes("clock_timestamp")
      ? [{ now: new Date() }] : query.strings.join("").includes('FROM "Task"') ? [{ id: identity.taskId, runOwner: null }] : []),
    agentSession: { findUnique: vi.fn(async () => session) },
    axSessionRuntime: { findUnique: vi.fn(async () => structuredClone(row)), update: vi.fn(async ({ data }: { data: { checkpointJson: AxSessionCheckpoint } }) => {
      row.checkpointJson = structuredClone(data.checkpointJson); updates.push(structuredClone(data.checkpointJson)); return row;
    }) },
  };
  const db = { $transaction: vi.fn(async (operation: (client: typeof tx) => unknown) => operation(tx)) } as unknown as PrismaClient;
  const old: AxProcess = { processId: "old-maintenance", state: "PROCESS_STATE_EXITED", pid: 1228, exitCode: 75, command: oldCommand };
  const files = new Map<string, Buffer>();
  const state = { output: diagnostic, stdout: Buffer.alloc(0), emptyFrames: 0, startExitCode: 0, loseStartReply: false, reappears: false, invalidOldReply: false, invalidAfterReply: false,
    oldError: undefined as Error | undefined, streamError: undefined as Error | undefined, readError: undefined as Error | undefined,
    afterError: undefined as Error | undefined, partialMissingFile: undefined as string | undefined,
    streamed: undefined as AxProcess | undefined, afterPid: undefined as number | undefined };
  let oldReads = 0, current: AxProcess | undefined;
  const getProcess = vi.fn<AxGuestClient["getProcess"]>(async (ref, processId) => {
    expect(ref).toEqual(execution.task);
    if (processId === "old-maintenance") {
      oldReads++;
      if (state.invalidOldReply || (oldReads > 1 && state.invalidAfterReply)) return undefined as never;
      if (oldReads > 1 && state.afterError) throw state.afterError;
      if (state.oldError && !(oldReads > 1 && state.reappears)) throw state.oldError;
      return { ...old, pid: oldReads > 1 && state.afterPid !== undefined ? state.afterPid : old.pid };
    }
    expect(processId).toBe("new-maintenance"); return current!;
  });
  const startProcess = vi.fn<AxGuestClient["startProcess"]>(async (ref, options) => {
    expect(ref).toEqual(execution.task);
    expect(row.checkpointJson.cleanupRecovery).toMatchObject({ phase: "export-starting" });
    expect(row.checkpointJson.cleanupRecovery?.maintenanceAttempts?.at(-1)).toMatchObject({ processId: old.processId });
    expect(row.checkpointJson.cleanupRecovery?.processId).toBeUndefined();
    current = { processId: "new-maintenance", state: "PROCESS_STATE_EXITED", pid: 1230, exitCode: state.startExitCode, command: options.command };
    if (state.startExitCode === 0) {
      const manifest = Buffer.from("synthetic exported history"); files.set(`${directory}/session-history.json`, manifest);
      files.set(`${directory}/session-cleanup-export.json`, Buffer.from(JSON.stringify({ version: 1, ...identity,
        executionId, requestHash: execution.requestHash, savedNativeProcessId: checkpoint.processId, nativeObservation,
        manifestHash: hash(manifest), quiescence: { method: "linux-proc-all", maintenancePid: current.pid,
          maintenanceStartTicks: "1234", systemPids: [{ pid: 1, kind: "ax-task-runner", startTicks: "1" }], observedPids: [1, current.pid] } })));
    }
    if (state.loseStartReply) throw new Error("unknown start outcome");
    return { ...current, state: "PROCESS_STATE_RUNNING" };
  });
  const followProcess = vi.fn<AxGuestClient["followProcess"]>(async (ref, processId, options) => {
    expect(ref).toEqual(execution.task); expect(processId).toBe(old.processId);
    if (state.streamError) throw state.streamError;
    for (let i = 0; i < state.emptyFrames; i++) await options.onOutput?.("stderr", Buffer.alloc(0), { stdout: 0, stderr: 0 });
    if (state.stdout.length) await options.onOutput?.("stdout", state.stdout, { stdout: state.stdout.length, stderr: 0 });
    const middle = Math.floor(state.output.length / 2);
    await options.onOutput?.("stderr", state.output.subarray(0, middle), { stdout: state.stdout.length, stderr: middle });
    await options.onOutput?.("stderr", state.output.subarray(middle), { stdout: state.stdout.length, stderr: state.output.length });
    return { process: state.streamed ?? old, offsets: { stdout: state.stdout.length, stderr: state.output.length } };
  });
  const readFile = vi.fn<AxGuestClient["readFile"]>(async function* (ref, filename) {
    expect(ref).toEqual(execution.task);
    if (state.readError) throw state.readError;
    if (filename === state.partialMissingFile) { yield Buffer.from("partial"); throw Object.assign(new Error("absent after a chunk"), { code: 5 }); }
    if (!files.has(filename)) throw Object.assign(new Error("absent"), { code: 5 });
    yield files.get(filename)!;
  });
  const guest = { getProcess, startProcess, followProcess, readFile } as unknown as AxGuestClient;
  const image = "test@sha256:" + "f".repeat(64);
  const client = { getTask: vi.fn(async () => ({ metadata: execution.task, spec: { image, command: ["sleep", "infinity"], debug: true } })) } as unknown as AxClient;
  const input = { ...identity, db, guest, client, image, archive };
  const recover = () => recoverClosedAxSessionHistory(input);
  const save = (next: AxSessionCheckpoint) => checkpointAxSessionRuntime(db, { ...identity, checkpoint: next });
  const failure = (command = oldCommand, processId = old.processId): AxSessionCleanupFailedAttempt => ({ state: "failed", commandHash: hash(JSON.stringify(command)),
    processId, osPid: old.pid!, exitCode: 75, stage, stderrHash: hash(diagnostic), stderrBytes: diagnostic.length, exportFilesAbsent: true });
  return { identity, checkpoint, row, session, updates, old, state, files, execution, launch, getProcess, startProcess,
    followProcess, readFile, input, recover, save, failure };
}

describe("AX Session known failed maintenance upgrades", () => {
  it.each(["saved", "legacy"] as const)("uses the original %s immutable image for CLOSED maintenance after a default upgrade without backfilling", async mode => {
    const h = harness(), originalImage = h.input.image;
    if (mode === "saved") h.row.checkpointJson.sandboxImage = originalImage;
    h.input.image = `test@sha256:${"b".repeat(64)}`;
    const result = await recoverClosedAxSessionHistory({ ...h.input, ...(mode === "legacy" ? { legacyImage: originalImage } : {}) });
    expect(result.cleanupRecovery?.phase).toBe("confirmed"); expect(h.startProcess).toHaveBeenCalledOnce();
    expect(Object.hasOwn(result, "sandboxImage")).toBe(mode === "saved");
    if (mode === "saved") expect(h.updates.every(checkpoint => checkpoint.sandboxImage === originalImage)).toBe(true);
    else expect(h.updates.every(checkpoint => !Object.hasOwn(checkpoint, "sandboxImage"))).toBe(true);
  });

  it("rejects an unexpected native image before CLOSED maintenance observation or launch", async () => {
    const h = harness(); h.row.checkpointJson.sandboxImage = `test@sha256:${"b".repeat(64)}`;
    const saved = structuredClone(h.row.checkpointJson);
    await expect(h.recover()).rejects.toThrow("unconfirmed");
    expect(h.getProcess).not.toHaveBeenCalled(); expect(h.startProcess).not.toHaveBeenCalled();
    expect(h.readFile).not.toHaveBeenCalled(); expect(h.updates).toEqual([]); expect(h.row.checkpointJson).toEqual(saved);
  });

  it.each(["delete", "change", "backfill"] as const)("rejects a sandbox image %s before saving any checkpoint", async change => {
    const h = harness();
    if (change !== "backfill") h.row.checkpointJson.sandboxImage = h.input.image;
    const saved = structuredClone(h.row.checkpointJson), next = { ...saved, revision: saved.revision + 1 };
    if (change === "delete") delete next.sandboxImage;
    else next.sandboxImage = `test@sha256:${"b".repeat(64)}`;
    await expect(h.save(next)).rejects.toThrow("saved sandbox image");
    expect(h.row.checkpointJson).toEqual(saved); expect(h.updates).toEqual([]);
  });

  it.each([null, 1, "", " image", "image\nprivate"])("rejects malformed saved image metadata (%j)", value => {
    const h = harness();
    expect(() => readAxSessionCheckpoint({ ...h.checkpoint, sandboxImage: value } as unknown as JsonValue)).toThrow("sandbox image");
  });

  it("pins the historical production source to the reviewed predecessor hash", () => {
    expect(hash(previousScript)).toBe(AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT_SHA256);
    expect(AX_SESSION_RECOVERY_PREDECESSOR_SCRIPT_SHA256).toBe("3e08a17f37aef8c9f017c27a68aeb2882f38614dc7c397af05eebc2c37418efa");
    expect(hash(AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT)).toBe(AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT_SHA256);
    expect(AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT_SHA256).toBe("97da1875ec6e5f0c3a0edd819a5feedc7cf1211d5aa25a96df3605372a3e552f");
  });
  it.each(["failed", "pruned"])("upgrades the exact 74 predecessor after %s observation without replaying its launch", async observation => {
    const h = harness(AX_SESSION_RECOVERY_PREDECESSOR_V2_SCRIPT);
    if (observation === "pruned") h.state.oldError = Object.assign(new Error("absent"), { code: 5 });
    const saved = await h.recover();
    expect(saved.cleanupRecovery).toMatchObject({ phase: "confirmed", processId: "new-maintenance" });
    expect(saved.cleanupRecovery!.maintenanceAttempts).toHaveLength(1);
    const attempt = saved.cleanupRecovery!.maintenanceAttempts![0]!;
    expect(attempt).toMatchObject({ state: observation === "failed" ? "failed" : "missing", commandHash: h.checkpoint.cleanupRecovery!.commandHash, exportFilesAbsent: true });
    if (observation === "pruned") {
      expect(attempt).not.toHaveProperty("exitCode"); expect(attempt).not.toHaveProperty("osPid"); expect(h.followProcess).not.toHaveBeenCalled();
    }
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(await h.recover()).toEqual(saved); expect(h.startProcess).toHaveBeenCalledTimes(1);
  });
  it("upgrades a v1 exact pre-export failure once and keeps the original agent checkpoint unchanged", async () => {
    const h = harness();
    expect(readAxSessionCheckpoint(h.row.checkpointJson as unknown as JsonValue).cleanupRecovery?.maintenanceAttempts).toBeUndefined();
    const saved = await h.recover();
    expect(saved.cleanupRecovery).toMatchObject({ phase: "confirmed", processId: "new-maintenance", maintenanceAttempts: [h.failure()] });
    expect(h.updates.map(cp => cp.cleanupRecovery?.phase)).toEqual(["export-starting", "export-running", "confirmed"]);
    const original = ({ cleanupRecovery: _recovery, revision: _revision, ...rest }: AxSessionCheckpoint) => rest;
    expect(h.updates.every(cp => JSON.stringify(original(cp)) === JSON.stringify(original(h.checkpoint)))).toBe(true);
    expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(h.getProcess.mock.calls.map(([, id]) => id)).toEqual(["old-maintenance", "old-maintenance", "new-maintenance"]);
    expect(h.readFile.mock.calls.slice(0, 4).map(([, filename]) => filename)).toEqual(exportNames.map(n => `${h.execution.directory}/${n}`));
    expect(await h.recover()).toEqual(saved); expect(h.startProcess).toHaveBeenCalledTimes(1);
  });

  it.each(["running", "permission", "invalid-code", "undefined-reply", "process-id", "argv", "unreviewed-script", "binding", "pid", "exit-zero", "exit-other", "no-diagnostic", "stdout", "extra-stderr",
    "post-export-stage", "oversize", "frame-limit", "stream-id", "stream-query", "changed-pid", "file-query", ...exportNames])(
    "keeps all fences without relaunch when the old attempt has %s", async fault => {
      const h = harness();
      if (fault === "running") h.old.state = "PROCESS_STATE_RUNNING";
      else if (fault === "permission") h.state.oldError = Object.assign(new Error("denied"), { code: 13 });
      else if (fault === "invalid-code") h.state.oldError = Object.assign(new Error("not numeric"), { code: "5" });
      else if (fault === "undefined-reply") h.state.invalidOldReply = true;
      else if (fault === "process-id") h.old.processId = "foreign-maintenance";
      else if (fault === "argv") h.old.command = ["foreign"];
      else if (fault === "unreviewed-script") {
        h.old.command![2] += "\n// not a reviewed maintenance script";
        h.row.checkpointJson.cleanupRecovery!.commandHash = hash(JSON.stringify(h.old.command));
      } else if (fault === "binding") {
        h.old.command![3] = JSON.stringify({ taskId: "another-task" });
        h.row.checkpointJson.cleanupRecovery!.commandHash = hash(JSON.stringify(h.old.command));
      }
      else if (fault === "pid") h.old.pid = 0;
      else if (fault === "exit-zero") h.old.exitCode = 0;
      else if (fault === "exit-other") h.old.exitCode = 137;
      else if (fault === "no-diagnostic") h.state.output = Buffer.alloc(0);
      else if (fault === "stdout") h.state.stdout = Buffer.from("unexpected");
      else if (fault === "extra-stderr") h.state.output = Buffer.concat([diagnostic, Buffer.from("unexpected\n")]);
      else if (fault === "post-export-stage") h.state.output = Buffer.from("AX Session recovery export is unconfirmed; stage=history-export\n");
      else if (fault === "oversize") h.state.output = Buffer.alloc(4097);
      else if (fault === "frame-limit") h.state.emptyFrames = 65;
      else if (fault === "stream-id") h.state.streamed = { ...h.old, processId: "foreign" };
      else if (fault === "stream-query") h.state.streamError = Object.assign(new Error("unavailable"), { code: 14 });
      else if (fault === "changed-pid") h.state.afterPid = 1231;
      else if (fault === "file-query") h.state.readError = Object.assign(new Error("unavailable"), { code: 14 });
      else h.files.set(`${h.execution.directory}/${fault}`, Buffer.alloc(0));
      await expect(h.recover()).rejects.toThrow();
      if (!["unreviewed-script", "binding"].includes(fault)) expect(h.row.checkpointJson).toEqual(h.checkpoint);
      expect(h.updates).toEqual([]); expect(h.startProcess).not.toHaveBeenCalled();
    });

  it("does not relaunch the same command after its positively failed exit", async () => {
    const h = harness(); h.old.command = h.launch.command;
    h.row.checkpointJson.cleanupRecovery!.commandHash = hash(JSON.stringify(h.launch.command));
    await expect(h.recover()).rejects.toThrow("unconfirmed"); await expect(h.recover()).rejects.toThrow("unconfirmed");
    expect(h.updates).toEqual([]); expect(h.startProcess).not.toHaveBeenCalled();
  });

  it("does not query or launch maintenance for an OPEN unexpired Session", async () => {
    const h = harness(); h.session.status = "OPEN"; h.session.expiresAt = new Date(Date.now() + 60_000);
    await expect(h.recover()).rejects.toThrow("closed or expired");
    expect(h.getProcess).not.toHaveBeenCalled(); expect(h.startProcess).not.toHaveBeenCalled(); expect(h.updates).toEqual([]);
  });

  it("persists an upgraded intent before launch and never replays a lost acknowledgement", async () => {
    const h = harness(); h.state.loseStartReply = true;
    await expect(h.recover()).rejects.toThrow("unknown start outcome");
    expect(h.row.checkpointJson.cleanupRecovery).toMatchObject({ phase: "export-starting", maintenanceAttempts: [h.failure()] });
    const saved = structuredClone(h.row.checkpointJson);
    await expect(h.recover()).rejects.toThrow("unconfirmed");
    expect(h.row.checkpointJson).toEqual(saved); expect(h.startProcess).toHaveBeenCalledTimes(1);
  });

  it("does not launch the new version again when its first attempt also exits 75", async () => {
    const h = harness(); h.state.startExitCode = 75;
    await expect(h.recover()).rejects.toThrow("unconfirmed");
    const saved = structuredClone(h.row.checkpointJson);
    await expect(h.recover()).rejects.toThrow("unconfirmed");
    expect(h.row.checkpointJson).toEqual(saved); expect(h.startProcess).toHaveBeenCalledTimes(1);
  });

  it("refuses a command already present in failure history and a ninth failed version", async () => {
    for (const rollback of [true, false]) {
      const h = harness();
      h.row.checkpointJson.cleanupRecovery!.maintenanceAttempts = rollback ? [h.failure(h.launch.command, "previous-version")]
        : Array.from({ length: 8 }, (_, i) => h.failure(["node", `previous-${i}`], `previous-${i}`));
      await expect(h.recover()).rejects.toThrow("unconfirmed");
      expect(h.getProcess).not.toHaveBeenCalled(); expect(h.startProcess).not.toHaveBeenCalled(); expect(h.updates).toEqual([]);
    }
  });

  it("retains a new-version launch when the saved revision changed during its observations", async () => {
    const h = harness();
    vi.mocked(h.input.client.getTask).mockImplementation(async () => {
      h.row.checkpointJson.revision++;
      return { metadata: h.execution.task, spec: { image: h.input.image, command: ["sleep", "infinity"], debug: true } } as never;
    });
    await expect(h.recover()).rejects.toThrow("checkpoint"); expect(h.startProcess).not.toHaveBeenCalled(); expect(h.updates).toEqual([]);
  });
});

describe("AX Session missing maintenance source upgrades", () => {
  const missingAttempt = (h: ReturnType<typeof harness>) => ({ state: "missing", commandHash: h.checkpoint.cleanupRecovery!.commandHash,
    processId: "old-maintenance", rpcCode: 5, exportFilesAbsent: true });

  it("records two actual NOT_FOUND observations without inventing an old exit or PID", async () => {
    const h = harness(); h.state.oldError = Object.assign(new Error("pruned"), { code: 5 });
    const saved = await h.recover();
    expect(saved.cleanupRecovery).toMatchObject({ phase: "confirmed", maintenanceAttempts: [missingAttempt(h)] });
    expect(Object.keys(saved.cleanupRecovery!.maintenanceAttempts![0]!).sort()).toEqual(["commandHash", "exportFilesAbsent", "processId", "rpcCode", "state"]);
    expect(h.getProcess.mock.calls.map(([, id]) => id)).toEqual(["old-maintenance", "old-maintenance", "new-maintenance"]);
    expect(h.followProcess).not.toHaveBeenCalled(); expect(h.startProcess).toHaveBeenCalledTimes(1);
    expect(h.updates.every(cp => cp.phase === h.checkpoint.phase && cp.processId === h.checkpoint.processId &&
      cp.exitCode === h.checkpoint.exitCode && JSON.stringify(cp.execution) === JSON.stringify(h.checkpoint.execution) &&
      JSON.stringify(cp.offsets) === JSON.stringify(h.checkpoint.offsets))).toBe(true);
  });

  it.each(["reappeared-exited", "reappeared-running", "undefined-after", "permission-after", "unavailable-after", "file-permission", "file-unavailable", ...exportNames])(
    "retains a missing maintenance record when its second observations have %s", async fault => {
      const h = harness(); h.state.oldError = Object.assign(new Error("pruned"), { code: 5 });
      if (fault.startsWith("reappeared")) { h.state.reappears = true; if (fault === "reappeared-running") h.old.state = "PROCESS_STATE_RUNNING"; }
      else if (fault === "undefined-after") h.state.invalidAfterReply = true;
      else if (fault === "permission-after") h.state.afterError = Object.assign(new Error("denied"), { code: 13 });
      else if (fault === "unavailable-after") h.state.afterError = Object.assign(new Error("unavailable"), { code: 14 });
      else if (fault === "file-permission") h.state.readError = Object.assign(new Error("denied"), { code: 13 });
      else if (fault === "file-unavailable") h.state.readError = Object.assign(new Error("unavailable"), { code: 14 });
      else h.files.set(`${h.execution.directory}/${fault}`, Buffer.alloc(0));
      await expect(h.recover()).rejects.toThrow();
      expect(h.row.checkpointJson).toEqual(h.checkpoint); expect(h.updates).toEqual([]); expect(h.startProcess).not.toHaveBeenCalled();
    });

  it.each(exportNames)("rejects a partial %s file even when its stream later reports NOT_FOUND", async filename => {
    const h = harness(); h.state.oldError = Object.assign(new Error("pruned"), { code: 5 });
    h.state.partialMissingFile = `${h.execution.directory}/${filename}`;
    await expect(h.recover()).rejects.toThrow("unconfirmed");
    expect(h.row.checkpointJson).toEqual(h.checkpoint); expect(h.updates).toEqual([]); expect(h.startProcess).not.toHaveBeenCalled();
  });

  it("keeps a missing observation separate from preceding failed attempt evidence", async () => {
    const h = harness(); h.state.oldError = Object.assign(new Error("pruned"), { code: 5 });
    const prior = h.failure(["node", "earlier-reviewed-version"], "earlier-process");
    h.row.checkpointJson.cleanupRecovery!.maintenanceAttempts = [prior];
    expect((await h.recover()).cleanupRecovery?.maintenanceAttempts).toEqual([prior, missingAttempt(h)]);
  });

  it("does not replay an upgraded missing attempt after a lost launch ACK", async () => {
    const h = harness(); h.state.oldError = Object.assign(new Error("pruned"), { code: 5 }); h.state.loseStartReply = true;
    await expect(h.recover()).rejects.toThrow("unknown start outcome");
    expect(h.row.checkpointJson.cleanupRecovery).toMatchObject({ phase: "export-starting", maintenanceAttempts: [missingAttempt(h)] });
    const saved = structuredClone(h.row.checkpointJson);
    await expect(h.recover()).rejects.toThrow("unconfirmed");
    expect(h.row.checkpointJson).toEqual(saved); expect(h.startProcess).toHaveBeenCalledTimes(1);
  });

  it("retains fences when the upgraded helper still finds a live writer and exits 75", async () => {
    const h = harness(); h.state.oldError = Object.assign(new Error("pruned"), { code: 5 }); h.state.startExitCode = 75;
    await expect(h.recover()).rejects.toThrow("unconfirmed");
    const saved = structuredClone(h.row.checkpointJson);
    expect(saved.cleanupRecovery).toMatchObject({ phase: "export-running", maintenanceAttempts: [missingAttempt(h)] });
    await expect(h.recover()).rejects.toThrow("unconfirmed");
    expect(h.row.checkpointJson).toEqual(saved); expect(h.startProcess).toHaveBeenCalledTimes(1);
  });

  it.each(["same-version", "unreviewed-predecessor", "foreign-binding", "starting"])("refuses a missing attempt with %s", async fault => {
    const h = harness(); h.state.oldError = Object.assign(new Error("pruned"), { code: 5 });
    if (fault === "same-version") h.row.checkpointJson.cleanupRecovery!.commandHash = hash(JSON.stringify(h.launch.command));
    else if (fault === "unreviewed-predecessor") h.row.checkpointJson.cleanupRecovery!.commandHash = "f".repeat(64);
    else if (fault === "foreign-binding") h.input.archive.credentialId = "foreign-credential";
    else { h.row.checkpointJson.cleanupRecovery!.phase = "export-starting"; delete h.row.checkpointJson.cleanupRecovery!.processId; }
    const saved = structuredClone(h.row.checkpointJson);
    await expect(h.recover()).rejects.toThrow();
    expect(h.row.checkpointJson).toEqual(saved); expect(h.updates).toEqual([]); expect(h.startProcess).not.toHaveBeenCalled();
    if (fault !== "same-version") expect(h.getProcess).not.toHaveBeenCalled();
  });
});

describe("AX Session cleanup maintenance history persistence", () => {
  it("permits only an appended current failure when saving a new starting intent", async () => {
    const h = harness();
    await h.save({ ...h.checkpoint, revision: 42, cleanupRecovery: { ...h.checkpoint.cleanupRecovery!, phase: "export-starting",
      processId: undefined, commandHash: hash(JSON.stringify(h.launch.command)), maintenanceAttempts: [h.failure()] } });
    expect(h.row.checkpointJson.cleanupRecovery?.maintenanceAttempts).toEqual([h.failure()]);
  });

  it.each(["same-command", "missing-failure", "wrong-failure", "original-process", "offset", "exit", "observation", "history-rewrite"])(
    "rejects an upgraded intent with %s", async fault => {
      const h = harness();
      const next: AxSessionCheckpoint = { ...h.checkpoint, revision: 42, cleanupRecovery: { ...h.checkpoint.cleanupRecovery!, phase: "export-starting",
        processId: undefined, commandHash: hash(JSON.stringify(h.launch.command)), maintenanceAttempts: [h.failure()] } };
      if (fault === "same-command") next.cleanupRecovery!.commandHash = h.checkpoint.cleanupRecovery!.commandHash;
      else if (fault === "missing-failure") delete next.cleanupRecovery!.maintenanceAttempts;
      else if (fault === "wrong-failure") next.cleanupRecovery!.maintenanceAttempts![0].processId = "foreign";
      else if (fault === "original-process") next.processId = "foreign";
      else if (fault === "offset") next.offsets = { stdout: 10, stderr: 3 };
      else if (fault === "exit") { next.phase = "exited"; next.exitCode = 75; }
      else if (fault === "observation") next.cleanupRecovery!.nativeObservation = { state: "exited", osPid: 8, exitCode: 137, commandHash: "c".repeat(64) };
      else {
        const previous = h.failure(["node", "older"], "older-process");
        h.row.checkpointJson.cleanupRecovery!.maintenanceAttempts = [previous];
        next.cleanupRecovery!.maintenanceAttempts = [{ ...previous, osPid: 555 }, h.failure()];
      }
      await expect(h.save(next)).rejects.toThrow(); expect(h.updates).toEqual([]);
    });

  it.each(["exit", "pid", "stage", "hash", "bytes", "absence", "extra-field", "duplicate", "overflow"])("rejects malformed failed history: %s", fault => {
    const h = harness(), cp = structuredClone(h.checkpoint);
    const entry = h.failure(["node", "older"], "older-process"); cp.cleanupRecovery!.maintenanceAttempts = [entry];
    if (fault === "exit") Object.assign(entry, { exitCode: 0 });
    else if (fault === "pid") entry.osPid = 0;
    else if (fault === "stage") Object.assign(entry, { stage: "history-export" });
    else if (fault === "hash") entry.stderrHash = "a".repeat(64);
    else if (fault === "bytes") entry.stderrBytes++;
    else if (fault === "absence") Object.assign(entry, { exportFilesAbsent: false });
    else if (fault === "extra-field") Object.assign(entry, { unexpectedOutput: "never-persisted" });
    else if (fault === "duplicate") cp.cleanupRecovery!.maintenanceAttempts.push({ ...entry });
    else cp.cleanupRecovery!.maintenanceAttempts = Array.from({ length: 9 }, (_, i) => h.failure([`older-${i}`], `older-${i}`));
    expect(() => readAxSessionCheckpoint(cp as unknown as JsonValue)).toThrow("maintenance attempt history");
  });

  it.each(["exit", "pid", "stage", "wrong-rpc", "absence", "state", "duplicate"])("rejects malformed missing history: %s", fault => {
    const h = harness(), cp = structuredClone(h.checkpoint);
    const entry = { state: "missing", commandHash: "c".repeat(64), processId: "older-process", rpcCode: 5, exportFilesAbsent: true };
    if (fault === "exit") Object.assign(entry, { exitCode: 75 });
    else if (fault === "pid") Object.assign(entry, { osPid: 1228 });
    else if (fault === "stage") Object.assign(entry, { stage: "quiescence-before:records" });
    else if (fault === "wrong-rpc") entry.rpcCode = 13;
    else if (fault === "absence") entry.exportFilesAbsent = false;
    else if (fault === "state") entry.state = "failed";
    cp.cleanupRecovery!.maintenanceAttempts = [entry] as unknown as AxSessionCleanupAttempt[];
    if (fault === "duplicate") cp.cleanupRecovery!.maintenanceAttempts!.push({ ...entry } as unknown as AxSessionCleanupAttempt);
    expect(() => readAxSessionCheckpoint(cp as unknown as JsonValue)).toThrow("maintenance attempt history");
  });
});
