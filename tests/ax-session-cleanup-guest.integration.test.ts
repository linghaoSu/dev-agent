import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import * as grpc from "@grpc/grpc-js";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import type { AxClient, AxTask } from "../packages/runner/src/ax/client.ts";
import { planAxExecution, uploadAxExecution, startAxInteractiveExecution, recoverAxExecution } from "../packages/runner/src/ax/execution.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { axSessionExecutionId, axSessionSandboxName, claimAxSessionRuntime, checkpointAxSessionRuntime,
  readAxSessionCheckpoint, type AxSessionCheckpoint } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { recoverClosedAxSessionHistory } from "../apps/server/src/runtime/ax/session/cleanup-recovery.ts";
import { readClosedAxSessionHistory } from "../apps/server/src/runtime/ax/session/history.ts";
import type { AxHistoryArchiveBinding } from "../apps/server/src/runtime/ax/session/history-archive.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase } from "./helpers/test-database.ts";

const image = process.env.AX_SESSION_CLEANUP_GUEST_TEST_IMAGE;
const integration = image && process.env.TEST_DATABASE_URL ? describe : describe.skip;
const exec = promisify(execFile);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const docker = (args: string[]) => exec("docker", args, { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });

// Actual Go Guest, Linux /proc and production coordinator/parser. All history
// is synthetic. No credentials, models, remote clusters or GitLab are accessed.
integration("AX CLOSED Session cleanup through a real cached Go Guest", () => {
  let db: Parameters<typeof claimAxSessionRuntime>[0];
  beforeEach(async () => {
    const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "ax_session_cleanup_guest");
    await resetPrismaDatabase(url);
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    db = new PrismaClient({ datasources: { db: { url } } });
  });
  afterEach(async () => { await db?.$disconnect(); });

  it.each(["quiescent", "live-writer"] as const)("exports only after real process quiescence: %s", async scenario => {
    const nonce = randomUUID();
    const name = `ci-agent-session-cleanup-guest-${nonce}`;
    const volume = `${name}-workspace`, networkName = `${name}-network`;
    const labels = { "ci-agent.validation": "ax-session-cleanup-guest", "ci-agent.test-run": nonce };
    let containerId: string | undefined, networkId: string | undefined, volumeCreated = false;
    let containerAttempted = false, volumeAttempted = false, networkAttempted = false;
    let guest: AxGuestClient | undefined;
    let diagnosticTask: AxTask["metadata"] | undefined;
    let runtimeSessionId: string | undefined;
    let stage = "image-inspection";
    const evidence: Record<string, unknown> = { scenario, startedAt: new Date().toISOString(), name,
      scope: "cached local Go Guest; real Prisma/proc/parser; synthetic history; no model or cluster verification" };
    const inspectContainer = async () => {
      const target = containerId ?? name;
      const value = JSON.parse((await docker(["inspect", target])).stdout)[0];
      expect(value.Name).toBe(`/${name}`);
      expect(value.Config.Labels).toMatchObject(labels);
      expect(value.Image).toBe(evidence.imageId);
      if (containerId) expect(value.Id).toBe(containerId);
      else containerId = value.Id;
      return value;
    };
    const read = async (task: AxTask["metadata"], filename: string, limit = 48 * 1024 * 1024) => {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of guest!.readFile(task, filename)) {
        size += chunk.length; if (size > limit) throw new Error("Synthetic Guest read exceeded its limit"); chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    };
    try {
      stage = "native-host-architecture";
      const architecture = (await docker(["info", "--format", "{{.Architecture}}"])).stdout.trim();
      expect(architecture, "AX cleanup /proc validation requires a native amd64 Docker host").toMatch(/^(amd64|x86_64)$/);
      stage = "image-inspection";
      const inspected = JSON.parse((await docker(["image", "inspect", image!])).stdout)[0];
      expect(inspected.Architecture).toBe("amd64");
      expect(inspected.Config.Entrypoint).toEqual(["/usr/local/bin/ax-task-runner"]);
      const imageId: string = inspected.Id;
      evidence.imageId = imageId; evidence.imageCreatedAt = inspected.Created;
      const store = new PrismaTaskStore(db);
      const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "synthetic/cleanup" },
        issue: { iid: 1 }, headSha: "b".repeat(40), payload: {} });
      await store.updateTask(task.id, { status: "COMPLETED" });
      const before = await store.getTask(task.id);
      const session = await store.createSession(task.id, "codex", undefined, new Date(Date.now() + 120_000).toISOString());
      runtimeSessionId = session.id;
      await store.bindSessionUser(task.id, 7, "synthetic");
      const identity = { taskId: task.id, sessionId: session.id, gitlabUserId: 7 };
      const ref = { name: axSessionSandboxName(session.id, 7), atespace: "synthetic-cleanup" };
      diagnosticTask = ref;
      const specification: AxTask = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
        spec: { image: imageId, command: ["sleep", "infinity"], debug: true } };
      stage = "isolated-docker-creation";
      volumeAttempted = true;
      await docker(["volume", "create", "--label", `ci-agent.validation=${labels["ci-agent.validation"]}`,
        "--label", `ci-agent.test-run=${nonce}`, volume]); volumeCreated = true;
      const volumeInfo = JSON.parse((await docker(["volume", "inspect", volume])).stdout)[0];
      expect(volumeInfo.Name).toBe(volume); expect(volumeInfo.Labels).toMatchObject(labels);
      networkAttempted = true;
      networkId = (await docker(["network", "create", "--label", `ci-agent.validation=${labels["ci-agent.validation"]}`,
        "--label", `ci-agent.test-run=${nonce}`, networkName])).stdout.trim();
      const network = JSON.parse((await docker(["network", "inspect", networkId])).stdout)[0];
      expect(network.Id).toBe(networkId); expect(network.Name).toBe(networkName);
      expect(network.Internal).toBe(false); expect(network.Labels).toMatchObject(labels);
      containerAttempted = true;
      containerId = (await docker(["create", "--pull", "never", "--platform", "linux/amd64", "--name", name,
        "--label", `ci-agent.validation=${labels["ci-agent.validation"]}`, "--label", `ci-agent.test-run=${nonce}`,
        "--network", networkId, "-p", "127.0.0.1:0:80", "--mount", `type=volume,source=${volume},target=/workspace`,
        "--entrypoint", "/usr/local/bin/ax-task-runner", "-w", "/workspace",
        "-e", `AX_TASK_YAML=${JSON.stringify(specification)}`, imageId])).stdout.trim();
      await inspectContainer(); await docker(["start", containerId!]);
      const running = await inspectContainer();
      evidence.containerState = { running: running.State.Running, status: running.State.Status, exitCode: running.State.ExitCode,
        errorHash: hash(running.State.Error ?? "") };
      evidence.portBindings = running.NetworkSettings.Ports;
      const address = (await docker(["port", containerId!, "80/tcp"])).stdout.trim();
      expect(address).toMatch(/^127\.0\.0\.1:\d+$/);
      stage = "guest-readiness";
      await expect.poll(async () => {
        try { return (await fetch(`http://${address}/readyz`)).status; } catch { return 0; }
      }, { timeout: 15_000, interval: 100 }).toBe(200);
      guest = new AxGuestClient({ address, insecure: true, rpcTimeoutMs: 5000 });
      const starts = vi.spyOn(guest, "startProcess");
      const workspace = `/workspace/.ci-agent-runtime/repositories/synthetic-${nonce}`;
      await guest.writeFile(ref, `${workspace}/synthetic-workspace`, "no authentication or model calls\n");
      const executionId = axSessionExecutionId(session.id, 7, "agent");
      const directory = `/workspace/.ci-agent/executions/${executionId}`;
      const threadId = randomUUID(), historyNonce = `synthetic-memory-${randomUUID()}`;
      const rollout = [
        { timestamp: "2026-10-05T00:00:00.000Z", type: "session_meta", payload: { id: threadId, cwd: workspace, source: "cli" } },
        { type: "event_msg", payload: { type: "user_message", message: historyNonce } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n";
      const sentinel = `${workspace}/original-agent-effects`;
      const command = ["node", "-e", `const fs=require('node:fs'),path=require('node:path');const f=path.join(process.env.CODEX_HOME,'sessions/synthetic-main.jsonl');fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,${JSON.stringify(rollout)},{flag:'wx',mode:0o600});fs.appendFileSync(${JSON.stringify(sentinel)},'once\\n');process.kill(process.ppid,'SIGKILL');process.exit(0);`];
      const archive: Omit<AxHistoryArchiveBinding, "execution"> = { version: 1, taskId: task.id, sourceSessionId: session.id,
        gitlabUserId: 7, projectId: 1, issueIid: 1, headSha: task.headSha, workspaceHeadSha: task.headSha,
        generation: task.generation, workspace, credentialId: "synthetic-credential", provider: "default" };
      const metadata = { sessionId: session.id, gitlabUserId: 7, agent: "codex", nativeMethod: "unknown", actualProvider: "default",
        injection: { credentialId: archive.credentialId }, archive, history: { status: "fresh", reason: "synthetic" } };
      const upload = planAxExecution(ref, { executionId, workspace: "/workspace", cwd: workspace, command, stdinMode: "interactive",
        env: { HOME: `${directory}/private`, CODEX_HOME: `${directory}/private/.codex`, CI_AGENT_RUNNER_AGENT: "codex",
          CI_AGENT_AX_SESSION_METADATA: JSON.stringify(metadata) }, privateFiles: [] });
      let checkpoint: AxSessionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 }, execution: upload.execution };
      await db.agentSession.update({ where: { id: session.id }, data: { workspacePath: workspace } });
      const owner = (await claimAxSessionRuntime(db, { ...identity, prepared: checkpoint }))!;
      const claim = { ...identity, runOwner: owner.runOwner };
      checkpoint = { ...checkpoint, phase: "starting", revision: 1 };
      await checkpointAxSessionRuntime(db, { ...claim, checkpoint });
      await uploadAxExecution(guest, upload);
      stage = "original-wrapper-start";
      const original = await startAxInteractiveExecution(guest, upload.execution, 120_000);
      checkpoint = { ...checkpoint, phase: "running", revision: 2, processId: original.processId };
      await checkpointAxSessionRuntime(db, { ...claim, checkpoint });
      const originalExit = (await guest.followProcess(ref, original.processId, { timeoutMs: 15_000 })).process;
      expect(originalExit.state).toBe("PROCESS_STATE_EXITED"); expect(originalExit.exitCode).toBe(137);
      const originalRecord = await guest.getProcess(ref, original.processId);
      expect(originalRecord.pid).toBeGreaterThan(1);
      expect(originalRecord.command).toEqual(["node", "/opt/ci-agent/ax-execute.mjs", upload.execution.requestPath, directory, upload.execution.requestHash]);
      const sentinelBefore = await read(ref, sentinel, 128); expect(sentinelBefore.toString()).toBe("once\n");
      const startedHash = hash(await read(ref, `${directory}/started.json`, 16 * 1024));
      for (const filename of ["result.json", "session-history.json", "session-cleanup-export.json"]) {
        await expect(read(ref, `${directory}/${filename}`)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
      }
      expect(await recoverAxExecution(guest, upload.execution)).toBeUndefined();
      await store.closeSession(task.id);
      let writerId: string | undefined;
      if (scenario === "live-writer") {
        const writerPath = `${workspace}/writer-process-metadata.json`;
        const writer = await guest.startProcess(ref, { command: ["node", "-e", `const fs=require('node:fs');const s=fs.readFileSync('/proc/self/stat','utf8');const p=s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/);fs.writeFileSync(${JSON.stringify(writerPath)},JSON.stringify({pid:process.pid,ppid:process.ppid,pgid:Number(p[2]),sid:Number(p[3])}));setInterval(()=>{},1000);`],
          cwd: workspace, timeoutMs: 120_000 });
        writerId = writer.processId;
        await expect.poll(async () => { try { return (await read(ref, writerPath, 1024)).length; } catch { return 0; } },
          { timeout: 10_000, interval: 100 }).toBeGreaterThan(0);
        const actualWriter = JSON.parse((await read(ref, writerPath, 1024)).toString());
        expect(actualWriter.pid).toBe(writer.pid); expect(actualWriter.pgid).toBe(writer.pid);
        expect(actualWriter.pgid).not.toBe(originalRecord.pid); evidence.writer = actualWriter;
      }
      // The local control-plane observation is backed by the exact owned
      // Docker identity and actual AX_TASK_YAML, rather than a simulated Guest.
      const client = { getTask: async (requested: AxTask["metadata"]) => {
        expect(requested).toEqual(ref);
        const native = await inspectContainer(); expect(native.State.Running).toBe(true);
        const raw = native.Config.Env.find((value: string) => value.startsWith("AX_TASK_YAML="));
        const observed = JSON.parse(raw.slice("AX_TASK_YAML=".length)); expect(observed).toEqual(specification);
        return observed;
      } } as unknown as AxClient;
      stage = "production-cleanup-recovery";
      const recovery = () => recoverClosedAxSessionHistory({ ...claim, db, guest: guest!, client, image: imageId, archive });
      if (scenario === "live-writer") {
        await expect(recovery()).rejects.toThrow("cleanup export is unconfirmed");
        checkpoint = readAxSessionCheckpoint((await db.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: session.id } })).checkpointJson);
        expect(checkpoint.phase).toBe("running"); expect(checkpoint.exitCode).toBeUndefined();
        expect(checkpoint.cleanupRecovery?.phase).toBe("export-running");
        const maintenance = await guest.getProcess(ref, checkpoint.cleanupRecovery!.processId!);
        expect(maintenance.state).toBe("PROCESS_STATE_EXITED"); expect(maintenance.exitCode).toBe(75);
        for (const filename of ["session-history.json", "session-cleanup-export.json"]) {
          await expect(read(ref, `${directory}/${filename}`)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
        }
        expect((await guest.getProcess(ref, writerId!)).state).toBe("PROCESS_STATE_RUNNING");
        expect(await db.axSessionRuntime.count()).toBe(1);
        evidence.maintenanceExitCode = maintenance.exitCode; evidence.retainedRuntime = true;
        evidence.recoveryDiagnostic = await collectRecoveryDiagnostic(db, guest, ref, session.id);
        expect(evidence.recoveryDiagnostic).toMatchObject({ fixedStages: ["quiescence-before:systems"] });
      } else {
        checkpoint = await recovery();
        expect(checkpoint.phase).toBe("running"); expect(checkpoint.exitCode).toBeUndefined();
        expect(checkpoint.cleanupRecovery?.phase).toBe("confirmed");
        const maintenance = await guest.getProcess(ref, checkpoint.cleanupRecovery!.processId!);
        expect(maintenance.state).toBe("PROCESS_STATE_EXITED"); expect(maintenance.exitCode).toBe(0);
        const proofRaw = await read(ref, `${directory}/session-cleanup-export.json`, 64 * 1024);
        const proof = JSON.parse(proofRaw.toString());
        expect(proof.nativeObservation).toEqual({ state: "exited", osPid: originalRecord.pid, exitCode: 137,
          commandHash: hash(JSON.stringify(originalRecord.command)) });
        expect(proof.quiescence.maintenancePid).toBe(maintenance.pid);
        expect(proof.quiescence.systemPids[0]).toMatchObject({ pid: 1, kind: "ax-task-runner" });
        expect(proof.quiescence.systemPids).toHaveLength(2);
        expect(proof.quiescence.systemPids[1]).toMatchObject({ kind: "sleep-infinity" });
        expect(hash(proofRaw)).toBe(checkpoint.cleanupRecovery!.proofHash);
        expect(hash(await read(ref, `${directory}/session-history.json`))).toBe(proof.manifestHash);
        stage = "production-history-parser";
        const history = await readClosedAxSessionHistory({ ...claim, db, guest, task: before!, execution: upload.execution,
          sourceWorkspace: workspace, workspace, credentialId: archive.credentialId, currentSecrets: [] });
        expect(history.status).toBe("resumed");
        if (history.status !== "resumed") throw new Error("Synthetic history parser did not resume");
        expect(history.sessionId).toBe(threadId); expect(history.files[0]!.content.toString()).toContain(historyNonce);
        evidence.maintenanceExitCode = maintenance.exitCode; evidence.quiescence = proof.quiescence;
        evidence.proofHash = hash(proofRaw); evidence.manifestHash = proof.manifestHash;
        evidence.parsedSyntheticNonce = true;
      }
      expect(starts.mock.calls.filter(([, options]) => options.command[1] === "/opt/ci-agent/ax-execute.mjs")).toHaveLength(1);
      expect(starts.mock.calls.filter(([, options]) => options.command[1] === "-e" && options.cwd === "/workspace")).toHaveLength(1);
      expect(await read(ref, sentinel, 128)).toEqual(sentinelBefore);
      expect(hash(await read(ref, `${directory}/started.json`, 16 * 1024))).toBe(startedHash);
      await expect(read(ref, `${directory}/result.json`)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
      expect(await recoverAxExecution(guest, upload.execution)).toBeUndefined();
      expect(await store.getTask(task.id)).toEqual(before);
      evidence.originalProcessId = original.processId; evidence.originalOsPid = originalRecord.pid;
      evidence.originalExitCode = originalExit.exitCode; evidence.originalStartCount = 1; evidence.maintenanceStartCount = 1;
      evidence.sentinelCopies = 1; evidence.businessResultAbsent = true; evidence.businessTaskUnchanged = true;
      evidence.success = true; stage = "complete";
    } catch (error) {
      evidence.success = false;
      evidence.safeError = error instanceof Error ? error.name : "UnknownError";
      if (guest && diagnosticTask && runtimeSessionId) {
        evidence.recoveryDiagnostic = await collectRecoveryDiagnostic(db, guest, diagnosticTask, runtimeSessionId).catch(() => ({ unavailable: true }));
        evidence.processMetadata = await collectSafeProcessMetadata(guest, diagnosticTask).catch(() => ({ unavailable: true }));
      }
      throw error;
    } finally {
      evidence.stage = stage;
      guest?.close();
      // Lost creation replies are observed by the unique reserved names. Only
      // the exact labels/image may bind an ID for cleanup; never repeat create.
      if (containerAttempted && !containerId && (await docker(["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.ID}}"])).stdout.trim()) {
        await inspectContainer();
      }
      if (volumeAttempted && !volumeCreated) {
        volumeCreated = !!(await docker(["volume", "ls", "--filter", `name=^${volume}$`, "--format", "{{.Name}}"])).stdout.trim();
      }
      if (networkAttempted && !networkId && (await docker(["network", "ls", "--filter", `name=^${networkName}$`, "--format", "{{.ID}}"])).stdout.trim()) {
        const owned = JSON.parse((await docker(["network", "inspect", networkName])).stdout)[0];
        expect(owned.Name).toBe(networkName); expect(owned.Labels).toMatchObject(labels); expect(owned.Internal).toBe(false);
        networkId = owned.Id;
      }
      if (containerId) {
        await inspectContainer(); await docker(["rm", "-f", containerId]);
        expect((await docker(["ps", "-a", "--filter", `id=${containerId}`, "--format", "{{.ID}}"])).stdout.trim()).toBe("");
      }
      if (volumeCreated) {
        const owned = JSON.parse((await docker(["volume", "inspect", volume])).stdout)[0];
        expect(owned.Name).toBe(volume); expect(owned.Labels).toMatchObject(labels);
        await docker(["volume", "rm", volume]);
        expect((await docker(["volume", "ls", "--filter", `name=^${volume}$`, "--format", "{{.Name}}"])).stdout.trim()).toBe("");
      }
      if (networkId) {
        const owned = JSON.parse((await docker(["network", "inspect", networkId])).stdout)[0];
        expect(owned.Id).toBe(networkId); expect(owned.Name).toBe(networkName); expect(owned.Labels).toMatchObject(labels);
        await docker(["network", "rm", networkId]);
        expect((await docker(["network", "ls", "--filter", `id=${networkId}`, "--format", "{{.ID}}"])).stdout.trim()).toBe("");
      }
      evidence.cleanup = { containerAbsent: true, volumeAbsent: true, networkAbsent: true };
      evidence.finishedAt = new Date().toISOString();
      if (process.env.AX_SESSION_CLEANUP_GUEST_EVIDENCE_DIR) {
        const file = await open(path.join(process.env.AX_SESSION_CLEANUP_GUEST_EVIDENCE_DIR, `session-cleanup-guest-${scenario}-${nonce}.json`), "wx", 0o600);
        try { await file.writeFile(JSON.stringify(evidence, null, 2) + "\n"); await file.sync(); } finally { await file.close(); }
      }
      console.info(JSON.stringify(evidence));
    }
  }, 120_000);
});

async function collectRecoveryDiagnostic(db: Parameters<typeof claimAxSessionRuntime>[0], guest: AxGuestClient,
  task: AxTask["metadata"], sessionId: string): Promise<unknown> {
  const row = await db.axSessionRuntime.findUnique({ where: { sessionId } });
  if (!row) return { runtimeAbsent: true };
  const checkpoint = readAxSessionCheckpoint(row.checkpointJson);
  const recovery = checkpoint.cleanupRecovery;
  const result: Record<string, unknown> = { originalPhase: checkpoint.phase, originalProcessId: checkpoint.processId,
    cleanupPhase: recovery?.phase, helperProcessId: recovery?.processId, nativeObservation: recovery?.nativeObservation };
  if (recovery?.processId) {
    const actual = await guest.getProcess(task, recovery.processId);
    result.helper = { processId: actual.processId, state: actual.state, exitCode: actual.exitCode, osPid: actual.pid,
      argvHash: hash(JSON.stringify(actual.command ?? [])), commandPresent: Array.isArray(actual.command) };
    let stderr = "";
    await guest.followProcess(task, recovery.processId, { timeoutMs: 5000, onOutput: (stream, bytes) => {
      if (stream !== "stderr") return;
      stderr += bytes.toString(); if (stderr.length > 16 * 1024) throw new Error("Recovery stage diagnostic exceeded its limit");
    } });
    const prefix = "AX Session recovery export is unconfirmed; stage=";
    result.fixedStages = stderr.split("\n").flatMap(line => {
      const stage = line.startsWith(prefix) ? line.slice(prefix.length) : "";
      return /^[a-z-]+(?::[a-z-]+)?$/.test(stage) ? [stage] : [];
    });
  }
  const files: Record<string, unknown> = {};
  for (const name of ["result.json", "session-history.json", "session-history.json.tmp", "session-cleanup-export.json", "session-cleanup-export.json.tmp"]) {
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of guest.readFile(task, `${checkpoint.execution.directory}/${name}`)) {
        size += chunk.length; if (size > 64 * 1024) throw new Error("Synthetic file diagnostic exceeded its limit"); chunks.push(chunk);
      }
      files[name] = { present: true, size, sha256: hash(Buffer.concat(chunks)) };
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "number" ? error.code : undefined;
      files[name] = { ...(code === grpc.status.NOT_FOUND ? { present: false } : {}), errorCode: code ?? "unavailable" };
    }
  }
  result.files = files;
  return result;
}

async function collectSafeProcessMetadata(guest: AxGuestClient, task: AxTask["metadata"]): Promise<unknown> {
  // A read-only diagnostic after a failed fixed script. Hash argv; never echo
  // sealed requests, environments, logs, history or arbitrary process strings.
  const code = `const fs=require('node:fs'),crypto=require('node:crypto');const out=[];for(const x of fs.readdirSync('/proc').filter(x=>/^\\d+$/.test(x))){try{const s=fs.readFileSync('/proc/'+x+'/stat','utf8'),p=s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/),a=fs.readFileSync('/proc/'+x+'/cmdline');out.push({pid:Number(x),state:p[0],ppid:Number(p[1]),pgid:Number(p[2]),sid:Number(p[3]),threads:Number(p[17]),startTicks:p[19],exe:fs.readlinkSync('/proc/'+x+'/exe'),cwd:fs.readlinkSync('/proc/'+x+'/cwd'),argvHash:crypto.createHash('sha256').update(a).digest('hex'),self:Number(x)===process.pid});}catch(e){out.push({pid:Number(x),errorCode:e.code});}}process.stdout.write(JSON.stringify(out));`;
  const started = await guest.startProcess(task, { command: ["node", "-e", code], cwd: "/workspace", timeoutMs: 10_000 });
  let output = "";
  const receipt = await guest.followProcess(task, started.processId, { timeoutMs: 10_000, onOutput: (_stream, bytes) => {
    output += bytes.toString(); if (output.length > 64 * 1024) throw new Error("Process metadata limit exceeded");
  } });
  if (receipt.process.exitCode !== 0) return { unavailable: true, exitCode: receipt.process.exitCode };
  return JSON.parse(output);
}
