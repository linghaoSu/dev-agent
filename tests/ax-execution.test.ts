// runAxExecution (apps/server/src/runtime/ax/execution/checkpoint.ts) against the same in-process
// AX Guest gRPC fixture as tests/ax-guest.test.ts. Kept in its own file so the
// server-side checkpoint coordinator lands without editing the guest suite.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, writeFile, rm, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskExecutionUnconfirmedError } from "../packages/runner/src/agent-runner.ts";
import { AxGuestClient, loadAxGuestServiceDefinition, type AxProcess } from "../packages/runner/src/ax/guest.ts";
import { AX_CODEX_WORKSPACE_RELAY_PORT, prepareAxExecution, prepareAxAgentExecution, planAxInteractiveExecution, planAxRemoteCodexTerminal, planAxCredentialCodexServer } from "../packages/runner/src/ax/execution.ts";
import { buildRunnerCommand } from "../packages/runner/src/commands.ts";
import { runAxExecution } from "../apps/server/src/runtime/ax/execution/checkpoint.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskRedactor } from "../packages/shared/src/index.ts";

it.each([
  [{ codexResumeSessionId: "verified-history", codexInteractiveFresh: true }, "-C /workspace/review"],
  [{ codexResumeSessionId: "verified-history" }, "resume verified-history --include-non-interactive -C /workspace/review"],
  [{}, "resume --last --include-non-interactive -C /workspace/review"],
] as const)("seals the Codex interactive continuation in the AX wrapper (%j)", (continuation, argv) => {
  const upload = planAxInteractiveExecution({ atespace: "fixture", name: "review" }, {
    agent: "codex", workspace: "/workspace/review", executionRoot: "/workspace/state", projectPath: "fixture/repo",
    executionId: "interactive", executable: "/opt/bin/custom-codex", ...continuation,
  });
  const request = JSON.parse(upload.request);
  expect(request.stdinMode).toBe("interactive");
  expect(request.command[2]).toContain("script -q /dev/null -c");
  expect(request.command[2]).toContain(`exec /opt/bin/custom-codex --no-daemon --yolo ${argv}`);
  if ("codexInteractiveFresh" in continuation) expect(request.command[2]).not.toContain("verified-history");
});

it("seals the native app-server and terminal client in the same AX Session launch", () => {
  const upload = planAxInteractiveExecution({ atespace: "fixture", name: "review" }, {
    agent: "codex", workspace: "/workspace/review", executionRoot: "/workspace/state", projectPath: "fixture/repo",
    executionId: "interactive", codexSessionServer: true, codexResumeSessionId: "verified-history",
    codexConfigOverrides: ["model=fixture"],
  });
  const request = JSON.parse(upload.request);
  expect(request.command.slice(0, 3)).toEqual([
    "node", "/opt/ci-agent/ax-codex-session-server.mjs", '["model=fixture"]',
  ]);
  expect(request.command[5]).toContain("script -qe /dev/null -c");
  expect(request.command[5]).toContain("--remote");
  expect(request.command[5]).toContain("resume verified-history");
  expect(request.command[5]).not.toContain("--no-daemon");
  expect(request.command[5]).not.toContain("--yolo");
});

it("seals a workspace-side Codex terminal with only the local relay and native thread", () => {
  const task = { atespace: "fixture", name: "review" };
  const threadId = "019b3b86-58ab-73b8-b673-561f888b09dd";
  const input = { workspace: "/workspace/review", executionRoot: "/workspace/state", projectPath: "fixture/repo",
    executionId: "workspace-terminal", terminalHandoff: "1".repeat(32), threadId };
  const upload = planAxRemoteCodexTerminal(task, input);
  const request = JSON.parse(upload.request);
  expect(request.stdinMode).toBe("interactive");
  const command = request.command.join(" ");
  expect(command).toContain("script -qe /dev/null -c");
  expect(command).toContain(`codex --remote ws://127.0.0.1:${AX_CODEX_WORKSPACE_RELAY_PORT}`);
  expect(command).toContain(`resume ${threadId}`);
  expect(command).not.toMatch(/ax-codex-session-server|--yolo|--no-daemon/);
  expect(Object.keys(request.env).sort()).toEqual(["CI_AGENT_RUNNER_AGENT", "GITLAB_PROJECT", "HOME"]);
  expect(request.files).toHaveLength(1);
  expect(upload.socksProxy).toBeUndefined();
  expect(request.pairedSessionDeadline).toBeUndefined();
  const fresh = JSON.parse(planAxRemoteCodexTerminal(task, { ...input, threadId: undefined }).request);
  expect(fresh.command.join(" ")).not.toContain("resume");
  const paired = JSON.parse(planAxRemoteCodexTerminal(task, { ...input, pairedSessionDeadline: 1_800_000_000_000 }).request);
  expect(paired.pairedSessionDeadline).toBe(1_800_000_000_000);
  expect(paired.command.join(" ")).toContain("exec script -qe");
});

it("seals credential files and the executor relay into the separate app-server request", () => {
  const task = { atespace: "fixture", name: "review-auth" };
  const input = { executionRoot: "/workspace", workspace: "/workspace/.ci-agent-runtime/repositories/review",
    executionId: `session-app-server-${"a".repeat(64)}`, env: { OPENAI_API_KEY: "synthetic-fixture" },
    privateFiles: [{ path: ".codex/auth.json", content: "{}" }], configOverrides: ["model=fixture"] };
  const upload = planAxCredentialCodexServer(task, input);
  const request = JSON.parse(upload.request);
  expect(upload.execution.task).toEqual(task);
  expect(request.command).toEqual(["node", "/opt/ci-agent/ax-codex-session-server.mjs", "--isolated-server", '["model=fixture"]']);
  expect(request.cwd).toBe(input.workspace);
  expect(request.env.CODEX_EXEC_SERVER_URL).toBe("ws://127.0.0.1:42020");
  expect(request.env.CODEX_HOME).toBe(`${upload.execution.directory}/private/.codex`);
  expect(request.stdinMode).toBeUndefined();
  expect(request.pairedSessionDeadline).toBeUndefined();
  expect(request.files[0].path).toBe(".codex/auth.json");
  const paired = JSON.parse(planAxCredentialCodexServer(task, { ...input, pairedSessionDeadline: 1_800_000_000_000 }).request);
  expect(paired.pairedSessionDeadline).toBe(1_800_000_000_000);
  expect(() => planAxCredentialCodexServer(task, { ...input, workspace: "/workspace" })).toThrow("app-server scope");
});

describe("AX execution checkpoint coordinator", () => {
  let server: grpc.Server;
  let client: AxGuestClient;
  let omitExit: boolean;
  let hideResult: boolean;
  let loseStartReply: boolean;
  let failSignal: boolean;
  let fileRoot: string;
  let loseInputReply: boolean;
  let shortInputReply: boolean;
  const inputWrites = vi.fn();
  const task = { atespace: "ci-agent", name: "task-1" };
  const processes = new Map<string, {
    child: ChildProcess; process: AxProcess; stdout: Buffer[]; stderr: Buffer[];
  }>();
  const starts = vi.fn();
  const signals = vi.fn();
  const routes: string[] = [];
  // Child process startup/exit uses real OS scheduling; match the fixture RPC
  // budget instead of vi.waitFor's implicit 1s under full-suite CI contention.
  const fixtureWait = { timeout: 5_000 };


  beforeEach(async () => {
    processes.clear();
    starts.mockReset();
    signals.mockReset();
    routes.length = 0;
    omitExit = false;
    hideResult = false;
    loseStartReply = false;
    failSignal = false;
    fileRoot = await realpath(await mkdtemp(path.join(tmpdir(), "ci-agent-ax-guest-")));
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
          if (!omitExit) call.write({ exit: record.process });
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
        }
        const data = Buffer.concat(chunks);
        await mkdir(path.dirname(filename), { recursive: true });
        await writeFile(filename, data, { mode });
        done(null, { bytesWritten: String(data.length) });
      },
      ReadFile: async (call: grpc.ServerWritableStream<{ path: string }, unknown>) => {
        routes.push(String(call.metadata.get("ate-target-actor")[0]));
        try {
          if (hideResult && path.basename(call.request.path) === "result.json") throw new Error("hidden result");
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

  // A workspace stage a task was ended during, hours later: the Guest no longer knows its process (the !650 / !652 sandbox
  // leak, docs/development/ax-runtime.md). Only gRPC NOT_FOUND, and only with cleanupMissingProcess, is taken as "gone".
  async function cancelledRunningStage(executionId: string) {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId, workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", "process.exit(0)"] });
    let revision = -1;
    for (const phase of ["prepared", "starting", "running"] as const) {
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision,
        checkpoint: { backend: "ax", phase, revision: ++revision, execution, offsets: { stdout: 0, stderr: 0 }, ...(phase === "running" ? { processId: "saved-process" } : {}) } });
    }
    await input.store.updateTask(input.taskId, { status: "SUPERSEDED" });
    return { input, execution };
  }
  const grpcError = (code: grpc.status, details: string) => Object.assign(new Error(`${code} ${grpc.status[code]}: ${details}`), { code, details });
  const GONE = "AX terminal cleanup: the workspace stage's process no longer exists and left no exit receipt; recorded as stopped without a receipt";

  it("records a workspace stage whose process is gone (NOT_FOUND) and left no receipt as stopped, exit 137", async () => {
    const { input } = await cancelledRunningStage("gone-1");
    const stop = vi.spyOn(client, "stopProcess").mockRejectedValue(grpcError(grpc.status.NOT_FOUND, "process not found"));
    try {
      expect(await runAxExecution({ ...input, cleanupStatus: "SUPERSEDED", cleanupMissingProcess: true })).toBe(137);
      expect((await input.store.getTask(input.taskId))?.runnerExecution).toMatchObject({ phase: "exited", exitCode: 137, processId: "saved-process", revision: 3 });
      expect((await input.store.getLogs(input.taskId)).map((log) => log.message)).toContain(GONE);
      expect(starts).not.toHaveBeenCalled();
    } finally { stop.mockRestore(); }
  });

  it("still takes the receipt when the process is gone but its result was written", async () => {
    const { input, execution } = await cancelledRunningStage("gone-2");
    await client.writeFile(task, `${execution.directory}/result.json`, JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0 }));
    await client.writeFile(task, `${execution.directory}/stdout.log`, "");
    await client.writeFile(task, `${execution.directory}/stderr.log`, "");
    const stop = vi.spyOn(client, "stopProcess").mockRejectedValue(grpcError(grpc.status.NOT_FOUND, "process not found"));
    try {
      expect(await runAxExecution({ ...input, cleanupStatus: "SUPERSEDED", cleanupMissingProcess: true })).toBe(0);
      expect((await input.store.getTask(input.taskId))?.runnerExecution).toMatchObject({ phase: "exited", exitCode: 0 });
      expect((await input.store.getLogs(input.taskId)).map((log) => log.message)).not.toContain(GONE);
    } finally { stop.mockRestore(); }
  });

  it.each([
    ["any other gRPC status, even with cleanupMissingProcess", grpcError(grpc.status.UNAVAILABLE, "no route to actor"), true],
    ["a plain error, even with cleanupMissingProcess", new Error("process not found"), true],
    ["NOT_FOUND without cleanupMissingProcess (an agent execution, or one with reservations)", grpcError(grpc.status.NOT_FOUND, "process not found"), false],
  ] as const)("keeps the stage unconfirmed and running on %s", async (_name, error, missing) => {
    const { input } = await cancelledRunningStage(`kept-${missing ? "a" : "b"}-${(error as { code?: number }).code ?? "plain"}`);
    const stop = vi.spyOn(client, "stopProcess").mockRejectedValue(error);
    try {
      await expect(runAxExecution({ ...input, cleanupStatus: "SUPERSEDED", ...(missing ? { cleanupMissingProcess: true } : {}) })).rejects.toBe(error);
      expect((await input.store.getTask(input.taskId))?.runnerExecution).toMatchObject({ phase: "running", revision: 2 });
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

  it("hands each persisted output row to onPersistedOutput, redacted as persisted, and nothing again once exited (!658 review)", async () => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "attempt-output", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'process.stdout.write("{\\"type\\":\\"a\\"}\\n secret-token-1234567890\\n");process.stderr.write("failure");'],
    });
    const seen: Array<[string, string]> = [];
    expect(await runAxExecution({ ...input, execution, onPersistedOutput: (stream, chunk) => { seen.push([stream, chunk]); } })).toBe(0);
    const logs = (await input.store.getLogs(input.taskId)).filter((log) => log.stream !== "system");
    // Exactly the rows the Task's log got, in order: the same text a round parser would read back from the log.
    expect(seen).toEqual(logs.map((log) => [log.stream, log.message]));
    expect(seen.map(([, chunk]) => chunk).join("")).not.toContain("secret-token");
    expect(seen.filter(([stream]) => stream === "stdout").map(([, chunk]) => chunk).join("")).toBe('{"type":"a"}\n [REDACTED]\n');
    // An execution that already exited replays nothing: its output is in the log already.
    const again: unknown[] = [];
    expect(await runAxExecution({ ...input, onPersistedOutput: (...args) => { again.push(args); } })).toBe(0);
    expect(again).toEqual([]);
  });

  it("checkpoints private output bytes without publishing lines or calling the ordinary output callback", async () => {
    const input = await claimedTask();
    await input.store.updateTask(input.taskId, { status: "RUNNING", ...{ privateReviewQuestion: true } });
    const execution = await prepareAxExecution(client, task, { executionId: "private-run", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'process.stdout.write("私人回答\\nEOF"); process.stderr.write("private diagnostic");'],
    });
    const onPersistedOutput = vi.fn();
    expect(await runAxExecution({ ...input, execution, onPersistedOutput, agentUsage: { tokenPhase: "fixture" } })).toBe(0);
    expect((await input.store.getTask(input.taskId))?.runnerExecution).toMatchObject({
      phase: "exited", exitCode: 0, offsets: { stdout: Buffer.byteLength("私人回答\nEOF"), stderr: Buffer.byteLength("private diagnostic") },
    });
    expect((await input.store.getTask(input.taskId))?.runnerExecution).not.toHaveProperty("agentUsage");
    expect(await input.store.getLogs(input.taskId)).toEqual([]);
    expect(onPersistedOutput).not.toHaveBeenCalled();
  });

  it("keeps sealed output private during terminal cleanup with a saved process", async () => {
    const { input, execution } = await cancelledRunningStage("private-cleanup");
    await input.store.updateTask(input.taskId, { status: "SUPERSEDED", ...{ privateReviewQuestion: true } });
    await client.writeFile(task, `${execution.directory}/result.json`, JSON.stringify({
      version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 143,
    }));
    await client.writeFile(task, `${execution.directory}/stdout.log`, "private cleanup answer");
    await client.writeFile(task, `${execution.directory}/stderr.log`, "private cleanup stderr");
    const stop = vi.spyOn(client, "stopProcess").mockResolvedValue({ processId: "saved-process", state: "PROCESS_STATE_EXITED", exitCode: 143 });
    const onPersistedOutput = vi.fn();
    try {
      expect(await runAxExecution({ ...input, cleanupStatus: "SUPERSEDED", onPersistedOutput })).toBe(143);
      expect(stop).toHaveBeenCalledOnce();
      expect(starts).not.toHaveBeenCalled();
      expect(await input.store.getLogs(input.taskId)).toEqual([]);
      expect(onPersistedOutput).not.toHaveBeenCalled();
      expect((await input.store.getTask(input.taskId))?.runnerExecution).toMatchObject({
        phase: "exited", exitCode: 143, offsets: { stdout: Buffer.byteLength("private cleanup answer"), stderr: Buffer.byteLength("private cleanup stderr") },
      });
    } finally { stop.mockRestore(); }
  });

  it.each([false, true])("recovers a lost start reply without restarting an unknown process (private: %s)", async (privateOutput) => {
    const input = await claimedTask();
    if (privateOutput) await input.store.updateTask(input.taskId, { status: "RUNNING", ...{ privateReviewQuestion: true } });
    const execution = await prepareAxExecution(client, task, { executionId: "attempt-1", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'const fs=require("node:fs");fs.appendFileSync("effects","once");process.stdout.write("你好\\n");const timer=setInterval(()=>{if(fs.existsSync("release"))clearInterval(timer)},10);'],
    });
    loseStartReply = true;
    await expect(runAxExecution({ ...input, execution })).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE });
    const unknown = (await input.store.getTask(input.taskId))!.runnerExecution;
    expect(unknown).toMatchObject({ phase: "unconfirmed" });
    await vi.waitFor(async () => expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once"), fixtureWait);
    const unconfirmed = runAxExecution(input);
    await expect(unconfirmed).rejects.toBeInstanceOf(TaskExecutionUnconfirmedError);
    await expect(unconfirmed).rejects.toThrow("start is unconfirmed");
    expect((await input.store.getTask(input.taskId))!.runnerExecution).toEqual(unknown);
    expect(starts).toHaveBeenCalledTimes(1);
    await writeFile(path.join(fileRoot, "release"), "continue");
    await vi.waitFor(() => expect(processes.get("process-1")!.process.state).toBe("PROCESS_STATE_EXITED"), fixtureWait);
    expect(await runAxExecution(input)).toBe(0);
    expect((await input.store.getLogs(input.taskId)).map((log) => log.message).join("")).toBe(privateOutput ? "" : "你好\n");
    expect(await readFile(path.join(fileRoot, "effects"), "utf8")).toBe("once");
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("keeps the revision stable while an exited process has no durable result and recovers if the result appears", async () => {
    const input = await claimedTask();
    const execution = await prepareAxExecution(client, task, { executionId: "delayed-result", workspace: fileRoot, cwd: fileRoot,
      command: [process.execPath, "-e", 'require("node:fs").appendFileSync("effects", "once"); process.stdout.write("retained\\n");'],
    });
    hideResult = true;
    const missing = "AX process exited without a matching durable execution result";
    await expect(runAxExecution({ ...input, execution })).rejects.toThrow(missing);
    const checkpoint = (await input.store.getTask(input.taskId))!.runnerExecution!;
    expect(checkpoint).toMatchObject({ phase: "unconfirmed", processId: "process-1", offsets: { stdout: 9, stderr: 0 } });
    expect(processes.get("process-1")?.process.state).toBe("PROCESS_STATE_EXITED");

    for (let retry = 0; retry < 2; retry++) {
      await expect(runAxExecution(input)).rejects.toThrow(missing);
      expect((await input.store.getTask(input.taskId))!.runnerExecution).toEqual(checkpoint);
    }

    hideResult = false;
    expect(await runAxExecution(input)).toBe(0);
    expect((await input.store.getTask(input.taskId))!.runnerExecution).toMatchObject({
      revision: checkpoint.revision + 1, phase: "exited", exitCode: 0, offsets: checkpoint.offsets,
    });
    expect((await input.store.getLogs(input.taskId)).filter(log => log.stream === "stdout").map(log => log.message)).toEqual(["retained\n"]);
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

  it.each(["claude", "opencode"] as const)("seals native %s CodeGraph setup without Codex startup arguments", async (agent) => {
    const repository = path.join(fileRoot, `${agent}-repository`);
    await mkdir(repository);
    const execution = await prepareAxAgentExecution(client, task, { agent, executionId: `${agent}-codegraph`,
      executionRoot: fileRoot, workspace: repository, prompt: "Native agent task", projectPath: "test/project",
      installNativeCodeGraph: true });
    const request = JSON.parse(await readFile(execution.requestPath, "utf8"));
    expect(request.command[2]).toContain("ax-native-codegraph-install");
    expect(request.command[2]).not.toContain("mcp_optional_startup_grace_ms");
    expect(request.env.CI_AGENT_RUNNER_AGENT).toBe(agent);
  });

  it.each([
    [{ codexForkSessionId: "parent-session" }, "fork parent-session"],
    [{ continuation: { kind: "fork", id: "parent-session" }, codexForkSessionId: "ignored-parent" }, "fork parent-session"],
    [{ codexResumeSessionId: "chosen-session", codexForkSessionId: "ignored-parent" }, "resume chosen-session"],
    [{ continuation: { kind: "resume", id: "chosen-session" }, codexResumeSessionId: "ignored-parent" }, "resume chosen-session"],
  ] as const)("seals the Codex noninteractive continuation in the AX request (%j)", async (continuation, argv) => {
    const repository = path.join(fileRoot, "repo-continuation");
    await mkdir(repository);
    const execution = await prepareAxAgentExecution(client, task, { agent: "codex", executionId: "attempt-continuation", workspace: repository,
      executionRoot: fileRoot, projectPath: "test/project", prompt: "continuation round", ...continuation });
    const request = JSON.parse(await readFile(execution.requestPath, "utf8"));
    // The sealed wrapper script carries the argv as shell words.
    expect(request.command[2]).toContain(`codex --yolo exec -C ${repository} ${argv} --json -`);
    expect(request.command[2]).not.toContain("ignored-parent");
  });
});
