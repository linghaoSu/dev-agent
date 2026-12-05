import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, writeFile, rm, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AxGuestClient, loadAxGuestServiceDefinition, type AxProcess } from "../packages/runner/src/ax/guest.ts";
import { planAxExecution, uploadAxExecution, prepareAxExecution, prepareAxAgentExecution, prepareAxInteractiveExecution, startAxInteractiveExecution, startAxExecution, followAxExecution, recoverAxExecution, withAxNodeGypCache } from "../packages/runner/src/ax/execution.ts";
import { buildInteractiveRunnerCommand } from "../packages/runner/src/docker-runner.ts";
import { buildRunnerCommand } from "../packages/runner/src/commands.ts";
import { runAxExecution } from "../apps/server/src/runtime/ax/execution/checkpoint.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskRedactor } from "../packages/shared/src/index.ts";

describe("AX guest process contract", () => {
  let server: grpc.Server;
  let client: AxGuestClient;
  let omitExit: boolean;
  let exitOverride: Partial<AxProcess>;
  let loseStartReply: boolean;
  let failSignal: boolean;
  let fileRoot: string;
  let fileWriteFrames: number;
  let loseInputReply: boolean;
  let shortInputReply: boolean;
  const inputWrites = vi.fn();
  const task = { atespace: "ci-agent", name: "task-1" };
  const processes = new Map<string, {
    child: ChildProcess; process: AxProcess; stdout: Buffer[]; stderr: Buffer[];
  }>();
  const starts = vi.fn();
  const signals = vi.fn();
  let killPrecondition: "exited" | "running" | undefined;
  const routes: string[] = [];
  // Child process startup/exit uses real OS scheduling; match the fixture RPC
  // budget instead of vi.waitFor's implicit 1s under full-suite CI contention.
  const fixtureWait = { timeout: 5_000 };

  it("plans secret-bearing inputs without Guest effects and rejects changed input before upload", async () => {
    const upload = planAxExecution(task, { executionId: "planned", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", "process.exit(0)"], prompt: "private-prompt",
      env: { SECRET: "private-env" }, privateFiles: [{ path: "auth.json", content: "private-auth" }] });
    expect(fileWriteFrames).toBe(0);
    const descriptor = JSON.stringify(upload.execution);
    for (const secret of ["private-prompt", "private-env", "private-auth"]) expect(descriptor).not.toContain(secret);
    await expect(uploadAxExecution(client, { ...upload, prompt: "changed-prompt" })).rejects.toThrow("planned execution input");
    await expect(uploadAxExecution(client, { ...upload, request: upload.request + " " })).rejects.toThrow("planned request hash");
    expect(fileWriteFrames).toBe(0);
    await uploadAxExecution(client, upload);
    expect((await readFile(upload.execution.requestPath, "utf8"))).toBe(upload.request);
    expect((await readFile(path.join(path.dirname(upload.execution.requestPath), "prompt.txt"), "utf8"))).toBe(upload.prompt);
    expect(starts).not.toHaveBeenCalled();
  });

  beforeEach(async () => {
    processes.clear();
    starts.mockReset();
    signals.mockReset();
    routes.length = 0;
    omitExit = false;
    exitOverride = {};
    loseStartReply = false;
    failSignal = false;
    killPrecondition = undefined;
    fileRoot = await realpath(await mkdtemp(path.join(tmpdir(), "ci-agent-ax-guest-")));
    fileWriteFrames = 0;
    loseInputReply = false;
    shortInputReply = false;
    inputWrites.mockReset();
    server = new grpc.Server();
    server.addService(loadAxGuestServiceDefinition(), {
      StartProcess: (call: grpc.ServerUnaryCall<{ command: string[]; cwd: string; env: Record<string, string>; stdin: boolean }, AxProcess>, done: grpc.sendUnaryData<AxProcess>) => {
        routes.push(String(call.metadata.get("ate-target-actor")[0]));
        starts(call.request);
        const id = `process-${processes.size + 1}`;
        const command = [...call.request.command];
        if (command[1] === "/opt/ci-agent/ax-execute.mjs") {
          command[0] = process.execPath;
          command[1] = fileURLToPath(new URL("../docker/ax-execute.mjs", import.meta.url));
        }
        const child = spawn(command[0]!, command.slice(1), {
          cwd: call.request.cwd, env: { ...process.env, ...call.request.env }, detached: true,
          stdio: [call.request.stdin ? "pipe" : "ignore", "pipe", "pipe"],
        });
        const processInfo: AxProcess = { processId: id, state: "PROCESS_STATE_RUNNING", exitCode: 0 };
        const record = { child, process: processInfo, stdout: [] as Buffer[], stderr: [] as Buffer[] };
        processes.set(id, record);
        child.stdout!.on("data", (chunk: Buffer) => record.stdout.push(chunk));
        child.stderr!.on("data", (chunk: Buffer) => record.stderr.push(chunk));
        child.once("error", (error) => done({ code: grpc.status.INTERNAL, details: error.message }));
        child.once("spawn", () => done(loseStartReply ? { code: grpc.status.UNAVAILABLE } : null, processInfo));
        child.once("close", (code, signal) => {
          processInfo.state = "PROCESS_STATE_EXITED";
          processInfo.exitCode = code ?? (signal === "SIGKILL" ? 137 : 143);
        });
      },
      WriteProcessInput: async (call: grpc.ServerReadableStream<{ processId: string; data: Buffer; close: boolean }, unknown>, done: grpc.sendUnaryData<unknown>) => {
        routes.push(String(call.metadata.get("ate-target-actor")[0]));
        inputWrites();
        let child: ChildProcess | undefined;
        let bytes = 0;
        try {
          for await (const request of call) {
            child ??= processes.get(request.processId)?.child;
            if (!child?.stdin || child.stdin.writableEnded) {
              done({ code: grpc.status.FAILED_PRECONDITION, details: "stdin is closed" });
              return;
            }
            await new Promise<void>((resolve, reject) => child!.stdin!.write(request.data, error => error ? reject(error) : resolve()));
            bytes += request.data.length;
            if (request.close) child.stdin.end();
          }
          done(loseInputReply ? { code: grpc.status.UNAVAILABLE } : null, { bytesWritten: String(shortInputReply ? bytes - 1 : bytes) });
        } catch (error) {
          done({ code: grpc.status.INTERNAL, details: String(error) });
        }
      },
      GetProcess: (call: grpc.ServerUnaryCall<{ processId: string }, AxProcess>, done: grpc.sendUnaryData<AxProcess>) => {
        routes.push(String(call.metadata.get("ate-target-actor")[0]));
        const record = processes.get(call.request.processId);
        done(record ? null : { code: grpc.status.NOT_FOUND }, record?.process);
      },
      StreamProcessOutput: (call: grpc.ServerWritableStream<{ processId: string; stdoutOffset: string; stderrOffset: string }, unknown>) => {
        routes.push(String(call.metadata.get("ate-target-actor")[0]));
        const record = processes.get(call.request.processId)!;
        const deliver = () => {
          const stdout = Buffer.concat(record.stdout).subarray(Number(call.request.stdoutOffset));
          const stderr = Buffer.concat(record.stderr).subarray(Number(call.request.stderrOffset));
          // Split inside a UTF-8 sequence to assert byte-accurate transport.
          // Keep large binary probes in realistic frames instead of emitting
          // 75,000 tiny RPC messages for a 150 KiB stdin round trip.
          if (stdout.length) {
            const frameSize = stdout.length > 64 * 1024 ? 64 * 1024 : 2;
            for (let offset = 0; offset < stdout.length; offset += frameSize) call.write({ stdout: stdout.subarray(offset, offset + frameSize) });
          }
          if (stderr.length) call.write({ stderr });
          if (!omitExit) call.write({ exit: { ...record.process, ...exitOverride } });
          call.end();
        };
        if (record.process.state === "PROCESS_STATE_EXITED") deliver();
        else {
          record.child.once("close", deliver);
          call.once("cancelled", () => record.child.removeListener("close", deliver));
        }
      },
      SignalProcess: (call: grpc.ServerUnaryCall<{ processId: string; signal: string }, AxProcess>, done: grpc.sendUnaryData<AxProcess>) => {
        routes.push(String(call.metadata.get("ate-target-actor")[0]));
        signals(call.request.signal);
        if (failSignal) {
          done({ code: grpc.status.UNAVAILABLE, details: "signal delivery failed" });
          return;
        }
        const record = processes.get(call.request.processId)!;
        if (call.request.signal === "SIGNAL_KILL" && killPrecondition) {
          const reject = () => done({ code: grpc.status.FAILED_PRECONDITION, details: "signal precondition failed" });
          if (killPrecondition === "exited") {
            record.child.once("close", reject);
            process.kill(-record.child.pid!, "SIGKILL");
          } else reject();
          return;
        }
        process.kill(-record.child.pid!, call.request.signal === "SIGNAL_KILL" ? "SIGKILL" : "SIGTERM");
        done(null, record.process);
      },
    });
    server.addService(loadAxGuestServiceDefinition("FileSystemService"), {
      WriteFile: async (call: grpc.ServerReadableStream<{ path: string; mode: number; chunk: Buffer }, unknown>, done: grpc.sendUnaryData<unknown>) => {
        routes.push(String(call.metadata.get("ate-target-actor")[0]));
        const chunks: Buffer[] = [];
        let filename = "";
        let mode = 0;
        for await (const request of call) {
          if (!filename) { filename = request.path; mode = request.mode; }
          chunks.push(request.chunk);
          fileWriteFrames += 1;
        }
        const data = Buffer.concat(chunks);
        await mkdir(path.dirname(filename), { recursive: true });
        await writeFile(filename, data, { mode });
        done(null, { bytesWritten: String(data.length) });
      },
      ReadFile: async (call: grpc.ServerWritableStream<{ path: string }, unknown>) => {
        routes.push(String(call.metadata.get("ate-target-actor")[0]));
        try {
          const data = await readFile(call.request.path);
          for (let offset = 0; offset < data.length; offset += 64 * 1024) {
            call.write({ chunk: data.subarray(offset, offset + 64 * 1024) });
          }
          call.end();
        } catch {
          call.emit("error", Object.assign(new Error("missing"), { code: grpc.status.NOT_FOUND }));
        }
      },
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, value) => {
        if (error) reject(error);
        else resolve(value);
      });
    });
    // Full-suite CI contention can delay even loopback file uploads beyond 1s.
    // Keep the fixture RPC budget below Vitest's 15s per-test ceiling.
    client = new AxGuestClient({ address: `127.0.0.1:${port}`, insecure: true, rpcTimeoutMs: 5_000 });
  });

  afterEach(async () => {
    client.close();
    server.forceShutdown();
    for (const record of processes.values()) {
      if (record.process.state === "PROCESS_STATE_EXITED") continue;
      const closed = once(record.child, "close");
      process.kill(-record.child.pid!, "SIGKILL");
      await closed;
    }
    await rm(fileRoot, { recursive: true, force: true });
  });

  const start = (code: string) => client.startProcess(task, {
    command: [process.execPath, "-e", code], cwd: process.cwd(), timeoutMs: 10_000,
  });

  it("delivers multiple binary input streams and EOF without changing batch launches", async () => {
    const started = await client.startProcess(task, { command: [process.execPath, "-e",
      'const parts=[];process.stdin.on("data",d=>parts.push(d));process.stdin.on("end",()=>process.stdout.write(Buffer.concat(parts)));'],
      cwd: process.cwd(), timeoutMs: 10_000, stdin: true });
    const data = Buffer.concat([Buffer.alloc(150_000, 0xab), Buffer.from("交互✓")]);
    await client.writeProcessInput(task, started.processId, data);
    await client.writeProcessInput(task, started.processId, "末尾");
    await client.writeProcessInput(task, started.processId, "", { close: true });
    const output: Buffer[] = [];
    expect((await client.followProcess(task, started.processId, { timeoutMs: 5_000,
      onOutput: (source, bytes) => { if (source === "stdout") output.push(bytes); } })).process.exitCode).toBe(0);
    expect(Buffer.concat(output)).toEqual(Buffer.concat([data, Buffer.from("末尾")]));
    expect(inputWrites).toHaveBeenCalledTimes(3);
    expect(routes.every(route => route === "ci-agent/task-1")).toBe(true);
    const batch = await start('setInterval(()=>{},1000)');
    expect(starts.mock.calls.at(-1)?.[0].stdin).toBe(false);
    await expect(client.writeProcessInput(task, batch.processId, "denied")).rejects.toMatchObject({ code: grpc.status.FAILED_PRECONDITION });
  });

  it("does not replay input after a lost acknowledgment or incomplete receipt", async () => {
    const started = await client.startProcess(task, { command: [process.execPath, "-e",
      'process.stdin.on("data",d=>process.stdout.write(d));'], cwd: process.cwd(), timeoutMs: 10_000, stdin: true });
    loseInputReply = true;
    await expect(client.writeProcessInput(task, started.processId, "once")).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    expect(inputWrites).toHaveBeenCalledTimes(1);
    loseInputReply = false;
    shortInputReply = true;
    await expect(client.writeProcessInput(task, started.processId, "receipt")).rejects.toThrow("complete process input write");
    expect(inputWrites).toHaveBeenCalledTimes(2);
    shortInputReply = false;
    await client.writeProcessInput(task, started.processId, "", { close: true });
    const output: Buffer[] = [];
    await client.followProcess(task, started.processId, { timeoutMs: 5_000,
      onOutput: (source, bytes) => { if (source === "stdout") output.push(bytes); } });
    expect(Buffer.concat(output).toString()).toBe("oncereceipt");
  });

  it("rejects pre-aborted input without an RPC", async () => {
    const signal = AbortSignal.abort(new Error("session closed"));
    await expect(client.writeProcessInput(task, "process-1", "unused", { signal })).rejects.toThrow("session closed");
    expect(inputWrites).not.toHaveBeenCalled();
  });

  async function claimedTask() {
    const store = new InMemoryStore();
    const record = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: record.id, runOwner: "worker-a", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    return { store, taskId: record.id, runOwner: "worker-a", guest: client, timeoutMs: 5_000, redactor: createTaskRedactor({ secrets: ["secret-token-1234567890"] }) };
  }

  it.each(["missing", "mismatched"] as const)("retains cancelled cleanup when the durable exit is %s", async (receipt) => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "cancel-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", "process.exit(0)"] });
    let revision = -1;
    for (const phase of ["prepared", "starting", "running"] as const) {
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision,
        checkpoint: { backend: "ax", phase, revision: ++revision, execution, offsets: { stdout: 0, stderr: 0 }, ...(phase === "running" ? { processId: "saved-process" } : {}) } });
    }
    if (receipt === "mismatched") {
      await client.writeFile(task, `${execution.directory}/result.json`, JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0 }));
      await client.writeFile(task, `${execution.directory}/stdout.log`, "");
      await client.writeFile(task, `${execution.directory}/stderr.log`, "");
    }
    await input.store.updateTask(input.taskId, { status: "CANCELLED" });
    const stop = vi.spyOn(client, "stopProcess").mockResolvedValue({ processId: "saved-process", state: "PROCESS_STATE_EXITED", exitCode: 143 });
    try {
      await expect(runAxExecution({ ...input, cleanupStatus: "CANCELLED" })).rejects.toThrow(receipt === "missing" ? "no durable exit" : "differs");
      expect((await input.store.getTask(input.taskId))?.runnerExecution).toMatchObject({ phase: "unconfirmed", processId: "saved-process" });
      expect(starts).not.toHaveBeenCalled();
    } finally { stop.mockRestore(); }
  });

  it("coordinates persisted execution and redacts secrets across frames without corrupting UTF-8 or EOF tails", async () => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'process.stdout.write("你好 secret-token-1234567890\\n最后");process.stderr.write("failure");process.exitCode=7;'],
    });
    expect(await runAxExecution({ ...input, execution })).toBe(7);
    const state = (await input.store.getTask(input.taskId))!.runnerExecution!;
    expect(state).toMatchObject({ phase: "exited", exitCode: 7, processId: "process-1",
      offsets: { stdout: Buffer.byteLength("你好 secret-token-1234567890\n最后"), stderr: 7 } });
    const logs = await input.store.getLogs(input.taskId);
    expect(logs.filter((log) => log.stream === "stdout").map((log) => log.message).join("")).toBe("你好 [REDACTED]\n最后");
    expect(logs.filter((log) => log.stream === "stderr").map((log) => log.message).join("")).toBe("failure");
    expect(JSON.stringify(state)).not.toContain("secret-token");
    expect(await runAxExecution(input)).toBe(7);
    expect(starts).toHaveBeenCalledTimes(1);
    expect(await input.store.getLogs(input.taskId)).toHaveLength(logs.length);
  });

  it("recovers a lost start reply from persisted identity and never restarts an unknown process", async () => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'const fs=require("node:fs");fs.appendFileSync("effects","once");process.stdout.write("你好\\n");const timer=setInterval(()=>{if(fs.existsSync("release"))clearInterval(timer)},10);'],
    });
    loseStartReply = true;
    await expect(runAxExecution({ ...input, execution })).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    expect((await input.store.getTask(input.taskId))!.runnerExecution!.phase).toBe("unconfirmed");
    await vi.waitFor(async () => expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once"), fixtureWait);
    await expect(runAxExecution(input)).rejects.toThrow("start is unconfirmed");
    expect(starts).toHaveBeenCalledTimes(1);
    await writeFile(path.join(fileRoot, "release"), "continue");
    await vi.waitFor(() => expect(processes.get("process-1")!.process.state).toBe("PROCESS_STATE_EXITED"), fixtureWait);
    expect(await runAxExecution(input)).toBe(0);
    expect((await input.store.getLogs(input.taskId)).map((log) => log.message).join("")).toBe("你好\n");
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once");
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("reattaches from the last committed line after a log write fails, without replaying effects or losing a secret tail", async () => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'require("node:fs").appendFileSync("effects","once");process.stdout.write("first\\nsecret-token-1234567890\\n最后");'],
    });
    const original = input.store.checkpointRunnerExecution.bind(input.store);
    let logWrites = 0;
    const fault = vi.spyOn(input.store, "checkpointRunnerExecution").mockImplementation(async (checkpoint) => {
      if (checkpoint.logs?.length && ++logWrites === 2) throw new Error("database unavailable");
      return original(checkpoint);
    });
    await expect(runAxExecution({ ...input, execution })).rejects.toThrow("database unavailable");
    expect((await input.store.getTask(input.taskId))!.runnerExecution).toMatchObject({ phase: "unconfirmed", offsets: { stdout: 6, stderr: 0 } });
    fault.mockRestore();
    expect(await runAxExecution(input)).toBe(0);
    expect((await input.store.getLogs(input.taskId)).map((log) => log.message).join("")).toBe("first\n[REDACTED]\n最后");
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once");
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("fails before launching when the persisted starting checkpoint loses its worker claim", async () => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'require("node:fs").writeFileSync("effects","wrong");'],
    });
    const original = input.store.checkpointRunnerExecution.bind(input.store);
    vi.spyOn(input.store, "checkpointRunnerExecution").mockImplementation(async (checkpoint) => {
      if (checkpoint.checkpoint.phase === "starting") await input.store.updateTask(input.taskId, { runOwner: "worker-b" });
      return original(checkpoint);
    });
    await expect(runAxExecution({ ...input, execution })).rejects.toThrow("lost its worker claim");
    expect(starts).not.toHaveBeenCalled();
    await expect(readFile(path.join(fileRoot, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("recovers a crash after the start RPC but before process identity was saved", async () => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'require("node:fs").appendFileSync("effects","once");process.stdout.write("result\\n");'],
    });
    const original = input.store.checkpointRunnerExecution.bind(input.store);
    const fault = vi.spyOn(input.store, "checkpointRunnerExecution").mockImplementation(async (checkpoint) => {
      if (checkpoint.checkpoint.phase === "running") throw new Error("crash before saving process ID");
      return original(checkpoint);
    });
    await expect(runAxExecution({ ...input, execution })).rejects.toThrow("crash before saving");
    expect((await input.store.getTask(input.taskId))!.runnerExecution).toMatchObject({ phase: "starting" });
    fault.mockRestore();
    await vi.waitFor(() => expect(processes.get("process-1")!.process.state).toBe("PROCESS_STATE_EXITED"), fixtureWait);
    expect(await runAxExecution(input)).toBe(0);
    expect((await input.store.getLogs(input.taskId)).map((log) => log.message).join("")).toBe("result\n");
    expect(starts).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once");
  });

  it("requires a new explicit attempt identity to execute again after a confirmed result", async () => {
    const input = await claimedTask();
    const request = { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'require("node:fs").appendFileSync("effects","once");process.exitCode=7;'],
    };
    const first = await prepareAxExecution(client, task, request);
    expect(await runAxExecution({ ...input, execution: first })).toBe(7);
    const changed = await prepareAxExecution(client, task, { ...request, command: [process.execPath, "-e", "process.exitCode=0;"] });
    await expect(runAxExecution({ ...input, execution: changed })).rejects.toThrow("persisted identity");
    const next = await prepareAxExecution(client, task, { ...request, executionId: "attempt-2" });
    expect(await runAxExecution({ ...input, execution: next })).toBe(7);
    expect(starts).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("onceonce");
  });

  it("starts a follow-up execution without the previous checkpoint's controlled runtime record", async () => {
    const input = await claimedTask();
    const request = { executionId: "native-1", workspace: fileRoot, cwd: fileRoot, command: [process.execPath, "-e", "process.exitCode=0;"] };
    const native = await prepareAxExecution(client, task, request);
    let revision = -1;
    for (const phase of ["prepared", "starting", "running", "exited"] as const) {
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision,
        checkpoint: { backend: "ax", phase, revision: ++revision, execution: native, offsets: { stdout: 0, stderr: 0 },
          ...(phase !== "prepared" && phase !== "starting" ? { processId: "native-process" } : {}),
          ...(phase === "exited" ? { exitCode: 1, controlledRuntime: { phase: "exited" } } : {}) } as never });
    }
    const postflight = await prepareAxExecution(client, task, { ...request, executionId: "postflight-1" });
    expect(await runAxExecution({ ...input, execution: postflight })).toBe(0);
    const state = (await input.store.getTask(input.taskId))!.runnerExecution!;
    expect(state).toMatchObject({ phase: "exited", exitCode: 0, execution: { executionId: "postflight-1" } });
    expect(Object.prototype.hasOwnProperty.call(state, "controlledRuntime")).toBe(false);
  });

  it("reloads a committed log checkpoint when the database acknowledgement is lost", async () => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'process.stdout.write("committed\\n剩余");'],
    });
    const original = input.store.checkpointRunnerExecution.bind(input.store);
    let loseAcknowledgement = true;
    const fault = vi.spyOn(input.store, "checkpointRunnerExecution").mockImplementation(async (checkpoint) => {
      const saved = await original(checkpoint);
      if (checkpoint.logs?.length && loseAcknowledgement) {
        loseAcknowledgement = false;
        throw new Error("database reply lost after commit");
      }
      return saved;
    });
    await expect(runAxExecution({ ...input, execution })).rejects.toThrow("revision");
    expect((await input.store.getTask(input.taskId))!.runnerExecution!.offsets.stdout).toBe(10);
    fault.mockRestore();
    expect(await runAxExecution(input)).toBe(0);
    expect((await input.store.getLogs(input.taskId)).map((log) => log.message).join("")).toBe("committed\n剩余");
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it.each(["codex", "claude", "opencode", "cursor"] as const)("uses shared %s argv and private prompt, environment and credential files", async (agent) => {
    const input = await claimedTask();
    const executable = path.join(fileRoot, "fake agent");
    const repository = path.join(fileRoot, "repo");
    await mkdir(repository);
    await writeFile(executable, `#!${process.execPath}\nlet prompt="";process.stdin.on("data",d=>prompt+=d);process.stdin.on("end",()=>{console.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),prompt,home:process.env.HOME,project:process.env.GITLAB_PROJECT,branch:process.env.GITLAB_PROJECT_BRANCH,agent:process.env.CI_AGENT_RUNNER_AGENT,key:process.env.PRIVATE_KEY,credential:require("node:fs").readFileSync(require("node:path").join(process.env.HOME,".codex/auth.json"),"utf8")}))});`, { mode: 0o700 });
    const options = { agent, executionId: "attempt-1", workspace: repository, executionRoot: fileRoot, executable, projectPath: "test/project", sourceBranch: "feature",
      prompt: "私有 prompt with 'quotes'", codexResumeSessionId: "session-1", codexConfigOverrides: ["model=example"], extraArgs: ["--model", "example"],
      env: { PRIVATE_KEY: "secret-token-1234567890", CODEGRAPH_INIT_ENABLED: "0", CI_AGENT_RUNNER_AGENT: "wrong" },
      privateFiles: [{ path: ".codex/auth.json", content: "secret-token-1234567890" }],
    };
    const execution = await prepareAxAgentExecution(client, task, options);
    const request = JSON.parse(await readFile(execution.requestPath, "utf8"));
    expect(request.command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(request.command[2]).toContain(`'initialize-node-cache' '${path.join(execution.directory, "private")}'`);
    expect(await runAxExecution({ ...input, execution })).toBe(0);
    const output = JSON.parse((await input.store.getLogs(input.taskId)).filter((log) => log.stream === "stdout").map((log) => log.message).join(""));
    expect(output).toEqual({ args: buildRunnerCommand({ ...options, mode: "nonInteractive", supportsYolo: true }).slice(1),
      cwd: await realpath(repository), prompt: options.prompt, home: path.join(execution.directory, "private"), project: "test/project", branch: "feature", agent,
      key: "[REDACTED]", credential: "[REDACTED]" });
    expect((await stat(path.join(execution.directory, "private"))).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(execution.directory, "private", ".codex/auth.json"))).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(starts.mock.calls)).not.toContain("secret-token");
    expect(JSON.stringify(starts.mock.calls)).not.toContain(options.prompt);
    expect(JSON.stringify((await input.store.getTask(input.taskId))!.runnerExecution)).not.toContain("secret-token");
    await expect(prepareAxAgentExecution(client, task, { ...options, executionRoot: repository })).rejects.toThrow("outside the repository");
  });

  it.each(["codex", "claude", "opencode", "cursor"] as const)("prepares owned %s terminal argv with private credentials outside the repository", async (agent) => {
    const options = { agent, executionId: "interactive-1", workspace: path.join(fileRoot, "repo"), executionRoot: fileRoot,
      projectPath: "test/project", env: { GITLAB_TOKEN: "private-oauth-value", HOME: "/wrong" },
      privateFiles: [{ path: ".codex/auth.json", content: "private-auth-value" }],
    };
    const execution = await prepareAxInteractiveExecution(client, task, options);
    const request = JSON.parse(await readFile(execution.requestPath, "utf8"));
    const native = buildRunnerCommand({ ...options, mode: "interactive", supportsYolo: true });
    const expected = agent === "codex" ? [native[0]!, "--no-daemon", ...native.slice(1)] : native;
    expect(request.command).toEqual(withAxNodeGypCache(buildInteractiveRunnerCommand(expected, options.workspace), path.join(execution.directory, "private")));
    if (agent === "codex") expect(native).not.toContain("--no-daemon"); // Compose keeps its existing command.
    expect(request).toMatchObject({ stdinMode: "interactive", env: { GITLAB_TOKEN: options.env.GITLAB_TOKEN, HOME: path.join(execution.directory, "private") } });
    expect(request.stdinFile).toBeUndefined();
    expect(JSON.stringify(execution)).not.toContain("private-oauth-value");
    expect(JSON.stringify(execution)).not.toContain("private-auth-value");
    expect(starts).not.toHaveBeenCalled();
    await expect(prepareAxInteractiveExecution(client, task, { ...options, executionRoot: options.workspace })).rejects.toThrow("outside the repository");
  });

  it("forwards live Guest input through the durable private bridge and does not replay completed effects", async () => {
    const execution = await prepareAxExecution(client, task, { executionId: "interactive-1", workspace: fileRoot, cwd: fileRoot,
      stdinMode: "interactive", privateFiles: [{ path: "auth", content: "private-auth-value" }], env: { PRIVATE_KEY: "private-oauth-value" },
      command: [process.execPath, "-e", 'require("node:fs").appendFileSync("effects","once");process.stdout.write("ready\\n");process.stdin.on("data",d=>{process.stdout.write(d);if(d.toString().includes("STOP"))process.exit(9)})'],
    });
    const running = await startAxInteractiveExecution(client, execution, 5_000);
    await vi.waitFor(() => expect(Buffer.concat(processes.get(running.processId)!.stdout).toString()).toBe("ready\n"), fixtureWait);
    await client.writeProcessInput(task, running.processId, "你好\n");
    await vi.waitFor(() => expect(Buffer.concat(processes.get(running.processId)!.stdout).toString()).toBe("ready\n你好\n"), fixtureWait);
    await client.writeProcessInput(task, running.processId, "STOP\n");
    const output: Buffer[] = [];
    expect(await followAxExecution(client, execution, running.processId, { timeoutMs: 5_000, onOutput: (_source, data) => { output.push(data); } })).toMatchObject({ exitCode: 9 });
    expect(Buffer.concat(output).toString()).toBe("ready\n你好\nSTOP\n");
    expect((await stat(path.join(execution.directory, "private", "auth"))).mode & 0o777).toBe(0o600);
    const duplicate = await startAxInteractiveExecution(client, execution, 5_000);
    expect(await followAxExecution(client, execution, duplicate.processId, { timeoutMs: 5_000 })).toMatchObject({ exitCode: 9 });
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once");
    expect(JSON.stringify(starts.mock.calls)).not.toContain("private-oauth-value");
    expect(JSON.stringify(starts.mock.calls)).not.toContain("private-auth-value");
  });

  it("rejects mixed interactive and prompt input before upload", async () => {
    await expect(prepareAxExecution(client, task, { executionId: "mixed", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath], stdinMode: "interactive", prompt: "wrong" })).rejects.toThrow("cannot also consume");
    expect(fileWriteFrames).toBe(0);
  });

  it("rejects tampered requests before command effects and validates private paths before uploading", async () => {
    const request = { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot, command: [process.execPath, "-e", 'require("node:fs").writeFileSync("effects","wrong");'] };
    await expect(prepareAxExecution(client, task, { ...request, privateFiles: [{ path: "../auth.json", content: "secret" }] })).rejects.toThrow("private file");
    await expect(prepareAxExecution(client, task, { ...request, env: { "BAD=KEY": "value" } })).rejects.toThrow("environment");
    expect(fileWriteFrames).toBe(0);
    const execution = await prepareAxExecution(client, task, request);
    const modified = JSON.parse(await readFile(execution.requestPath, "utf8"));
    modified.command = [process.execPath, "-e", 'require("node:fs").writeFileSync("effects","tampered");'];
    await writeFile(execution.requestPath, JSON.stringify(modified));
    const running = await startAxExecution(client, execution, 5_000);
    await expect(followAxExecution(client, execution, running.processId, { timeoutMs: 5_000 })).rejects.toThrow("unconfirmed");
    await expect(readFile(path.join(fileRoot, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(execution.directory, "started.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("runs a real command and returns both binary output streams and the actual nonzero exit", async () => {
    const current = await start('process.stdout.write("你好\\n");process.stderr.write("failure\\n");process.exitCode=7;');
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const result = await client.followProcess(task, current.processId, {
      timeoutMs: 5_000,
      onOutput: (source, data) => { (source === "stdout" ? stdout : stderr).push(data); },
    });
    expect(Buffer.concat(stdout).toString()).toBe("你好\n");
    expect(Buffer.concat(stderr).toString()).toBe("failure\n");
    expect(result.process.exitCode).toBe(7);
    expect(result.process.state).toBe("PROCESS_STATE_EXITED");
    expect(result.offsets).toEqual({ stdout: Buffer.byteLength("你好\n"), stderr: 8 });
    expect(routes.every((route) => route === "ci-agent/task-1")).toBe(true);
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![0]).toMatchObject({
      stdin: false, timeout: { seconds: "10", nanos: 0 },
    });
  });

  it("reattaches at persisted byte offsets without restarting or repeating prior output", async () => {
    const current = await start('process.stdout.write("old你好");process.stderr.write("old-error");');
    await client.followProcess(task, current.processId, { timeoutMs: 5_000 });
    const output: Buffer[] = [];
    const result = await client.followProcess(task, current.processId, {
      timeoutMs: 5_000, offsets: { stdout: 3, stderr: 3 },
      onOutput: (_source, data) => { output.push(data); },
    });
    expect(Buffer.concat(output).toString()).toBe("你好-error");
    expect(result.offsets).toEqual({ stdout: 9, stderr: 9 });
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("does not turn a stream ending without an exit receipt into success", async () => {
    omitExit = true;
    const current = await start('process.stdout.write("partial");');
    await expect(client.followProcess(task, current.processId, { timeoutMs: 5_000 }))
      .rejects.toThrow("execution is unconfirmed");
  });

  it.each([
    { processId: "another-process" },
    { state: "PROCESS_STATE_RUNNING" },
  ] satisfies Array<Partial<AxProcess>>)("rejects a mismatched process exit receipt (%o)", async override => {
    exitOverride = override;
    const current = await start("process.exitCode = 0;");
    await expect(client.followProcess(task, current.processId, { timeoutMs: 5_000 }))
      .rejects.toThrow("invalid process exit receipt");
  });

  it("confirms termination and escalates a command that ignores SIGTERM", async () => {
    const current = await start('process.on("SIGTERM",()=>{});process.stdout.write("ready");setInterval(()=>{},1000);');
    await vi.waitFor(() => expect(Buffer.concat(processes.get(current.processId)!.stdout).toString()).toBe("ready"), fixtureWait);
    const stopped = await client.stopProcess(task, current.processId, 100);
    expect(stopped.state).toBe("PROCESS_STATE_EXITED");
    expect(stopped.exitCode).toBe(137);
    expect(signals.mock.calls.map(([signal]) => signal)).toEqual(["SIGNAL_TERM", "SIGNAL_KILL"]);
    expect((await client.getProcess(task, current.processId)).state).toBe("PROCESS_STATE_EXITED");
  });

  it.each(["exited", "running"] as const)("checks the exact process after a rejected escalation when it is %s", async state => {
    const current = await start('process.on("SIGTERM",()=>{});process.stdout.write("ready");setInterval(()=>{},1000);');
    await vi.waitFor(() => expect(Buffer.concat(processes.get(current.processId)!.stdout).toString()).toBe("ready"), fixtureWait);
    killPrecondition = state;
    const stopping = client.stopProcess(task, current.processId, 100);
    if (state === "exited") {
      await expect(stopping).resolves.toMatchObject({ processId: current.processId, state: "PROCESS_STATE_EXITED", exitCode: 137 });
    } else {
      await expect(stopping).rejects.toMatchObject({ code: grpc.status.FAILED_PRECONDITION });
      expect((await client.getProcess(task, current.processId)).state).toBe("PROCESS_STATE_RUNNING");
    }
    expect(signals.mock.calls.map(([signal]) => signal)).toEqual(["SIGNAL_TERM", "SIGNAL_KILL"]);
    expect(routes.every(route => route === `${task.atespace}/${task.name}`)).toBe(true);
  });

  it("detaches on abort and requires explicit cancellation to stop the remote process", async () => {
    const current = await start('setInterval(()=>{},1000);');
    const controller = new AbortController();
    const reason = new Error("detach");
    const following = client.followProcess(task, current.processId, { timeoutMs: 5_000, signal: controller.signal });
    const rejected = expect(following).rejects.toBe(reason);
    controller.abort(reason);
    await rejected;
    expect((await client.getProcess(task, current.processId)).state).toBe("PROCESS_STATE_RUNNING");
    expect(signals).not.toHaveBeenCalled();
    expect((await client.stopProcess(task, current.processId)).state).toBe("PROCESS_STATE_EXITED");
  });

  it("never starts a process after cancellation or with an invalid runtime budget", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled before launch"));
    const request = { command: [process.execPath, "-e", ""], cwd: process.cwd(), timeoutMs: 5_000 };
    await expect(client.startProcess(task, request, controller.signal)).rejects.toThrow("cancelled before launch");
    await expect(client.startProcess(task, { ...request, timeoutMs: 0 })).rejects.toThrow("timeoutMs");
    expect(starts).not.toHaveBeenCalled();
  });

  it("does not retry StartProcess when the response is lost after launching the command", async () => {
    loseStartReply = true;
    await expect(start('setInterval(()=>{},1000);')).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    expect(starts).toHaveBeenCalledTimes(1);
    expect(processes.size).toBe(1);
  });

  it("does not report termination when signal delivery fails and the command still runs", async () => {
    const current = await start('setInterval(()=>{},1000);');
    failSignal = true;
    await expect(client.stopProcess(task, current.processId)).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    expect((await client.getProcess(task, current.processId)).state).toBe("PROCESS_STATE_RUNNING");
  });

  it("streams a private file across bounded frames without placing it in task metadata", async () => {
    const filename = path.join(fileRoot, "prompt.txt");
    const content = Buffer.from("私有内容".repeat(30_000));
    await client.writeFile(task, filename, content);
    const chunks: Buffer[] = [];
    for await (const chunk of client.readFile(task, filename)) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(content);
    expect((await stat(filename)).mode & 0o777).toBe(0o600);
    expect(fileWriteFrames).toBe(Math.ceil(content.length / (64 * 1024)));
    expect(routes.every((route) => route === "ci-agent/task-1")).toBe(true);
    expect(starts).not.toHaveBeenCalled();
  });

  it("preserves empty files and distinguishes missing state from an empty file", async () => {
    const filename = path.join(fileRoot, "state.json");
    await client.writeFile(task, filename, "");
    const chunks: Buffer[] = [];
    for await (const chunk of client.readFile(task, filename)) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toHaveLength(0);
    const missing = async () => { for await (const _chunk of client.readFile(task, `${filename}.missing`)) { /* drain */ } };
    await expect(missing()).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
  });

  it("recovers a durable agent result after the guest start response is lost, without replaying effects", async () => {
    const input = {
      executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot, prompt: "私有 prompt",
      command: [process.execPath, "-e", 'require("node:fs").appendFileSync("effects","once");process.stdin.on("data",d=>process.stdout.write(d));process.stderr.write("error");process.exitCode=7;'],
    };
    const execution = await prepareAxExecution(client, task, input);
    expect(await recoverAxExecution(client, execution)).toBeUndefined();
    loseStartReply = true;
    await expect(startAxExecution(client, execution, 5_000)).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    await vi.waitFor(() => expect(processes.get("process-1")!.process.state).toBe("PROCESS_STATE_EXITED"), fixtureWait);
    const output: Buffer[] = [];
    const result = await recoverAxExecution(client, JSON.parse(JSON.stringify(execution)), {
      offsets: { stdout: 3, stderr: 0 },
      onOutput: (_source, data) => { output.push(data); },
    });
    expect(result).toEqual({ exitCode: 7, offsets: { stdout: Buffer.byteLength(input.prompt), stderr: 5 } });
    expect(Buffer.concat(output).toString()).toBe("有 prompterror");
    expect(starts).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once");
    // A new upload for the same attempt keeps identity but cannot overwrite the
    // original input. The bridge reuses its receipt without running the agent.
    const preparedAgain = await prepareAxExecution(client, task, input);
    expect(preparedAgain.requestPath).not.toBe(execution.requestPath);
    expect(preparedAgain.requestHash).toBe(execution.requestHash);
    loseStartReply = false;
    const duplicate = await startAxExecution(client, preparedAgain, 5_000);
    expect((await client.followProcess(task, duplicate.processId, { timeoutMs: 5_000 })).process.exitCode).toBe(7);
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once");
  });

  it("refuses a changed request and rejects mismatched results or lost log bytes", async () => {
    const input = { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot, command: [process.execPath, "-e", 'process.stdout.write("original");'] };
    const execution = await prepareAxExecution(client, task, input);
    const running = await startAxExecution(client, execution, 5_000);
    await client.followProcess(task, running.processId, { timeoutMs: 5_000 });
    const changed = await prepareAxExecution(client, task, { ...input, command: [process.execPath, "-e", 'require("node:fs").writeFileSync("effects","wrong");'] });
    const rejected = await startAxExecution(client, changed, 5_000);
    expect((await client.followProcess(task, rejected.processId, { timeoutMs: 5_000 })).process.exitCode).toBe(75);
    await expect(recoverAxExecution(client, changed)).rejects.toThrow("identity");
    await expect(readFile(path.join(fileRoot, "effects"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(recoverAxExecution(client, execution, { offsets: { stdout: 100, stderr: 0 } })).rejects.toThrow("shorter");
    await rm(path.join(execution.directory, "stderr.log"));
    await expect(recoverAxExecution(client, execution)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
  });

  it("arbitrates independent uploads racing to start one attempt and does not mistake the losing bridge for completion", async () => {
    const input = { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'require("node:fs").appendFileSync("effects","once");process.stdout.write("ready");setInterval(()=>{},1000);'],
    };
    const executions = await Promise.all([prepareAxExecution(client, task, input), prepareAxExecution(client, task, input)]);
    const first = await startAxExecution(client, executions[0]!, 5_000);
    await vi.waitFor(() => expect(Buffer.concat(processes.get(first.processId)!.stdout).toString()).toBe("ready"), fixtureWait);
    const duplicate = await startAxExecution(client, executions[1]!, 5_000);
    await expect(followAxExecution(client, executions[1]!, duplicate.processId, { timeoutMs: 5_000 })).rejects.toThrow("unconfirmed");
    expect(await recoverAxExecution(client, executions[0]!)).toBeUndefined();
    await client.stopProcess(task, first.processId);
    expect(await followAxExecution(client, executions[0]!, first.processId, { timeoutMs: 5_000 })).toEqual({
      exitCode: 143, offsets: { stdout: 5, stderr: 0 },
    });
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once");
  });
});
