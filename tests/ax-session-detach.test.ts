import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createSecretRedactor, type RunnerExecutionCheckpoint } from "../packages/shared/src/index.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { startOrRecoverAxSession } from "../apps/server/src/runtime/ax/session/execution.ts";
import * as sessionTerminal from "../apps/server/src/runtime/ax/session/terminal.ts";
import type { AxSessionCheckpoint } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { createAxSessionOutput } from "../apps/server/src/runtime/ax/session/output.ts";
import { axSessionSandboxName } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { confirmedAxBusinessTask } from "./helpers/ax-console-session.ts";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
function harness(identity = { taskId: "detach-task", sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", gitlabUserId: 7 }) {
  const prepared: RunnerExecutionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
    execution: { task: { name: axSessionSandboxName(identity.sessionId, identity.gitlabUserId), atespace: "test-space" },
      executionId: "session-exec-1", requestHash: "a".repeat(64),
      requestPath: "/workspace/private/input/request.json", directory: "/workspace/private/execution" } };
  const session = { id: identity.sessionId, gitlabUserId: identity.gitlabUserId, status: "OPEN", createdAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000) };
  type Row = { gitlabUserId: number; runOwner: string; runClaimUntil: Date; checkpointJson: RunnerExecutionCheckpoint };
  let row: Row | undefined;
  // Substitute only database transport; production identity, claim, checkpoint
  // and expiry predicates run unchanged. This fixture opens no database.
  const tx = {
    $queryRaw: vi.fn(async (query: { sql: string }) => query.sql.includes("clock_timestamp") ? [{ now: new Date() }]
      : query.sql.includes('FROM "Task"') ? [{ id: identity.taskId, runOwner: null }] : []),
    agentSession: { findUnique: vi.fn(async () => session), update: vi.fn(async ({ data }: { data: Partial<typeof session> }) => Object.assign(session, data)) },
    axSessionRuntime: {
      findUnique: vi.fn(async () => row), create: vi.fn(async ({ data }: { data: Row }) => (row = structuredClone(data))),
      update: vi.fn(async ({ data }: { data: Partial<Row> }) => Object.assign(row!, structuredClone(data))),
      delete: vi.fn(async () => { const previous = row; row = undefined; return previous; }),
    },
    axCredentialReservation: { count: vi.fn(async () => 0) },
    task: { findUniqueOrThrow: vi.fn(async () => ({ projectId: 123, mergeRequestIid: 45, issueIid: null })) },
    auditEvent: { create: vi.fn() },
    agentLog: { create: vi.fn() },
  };
  const db = { $transaction: vi.fn(async (operation: (client: typeof tx) => unknown) => operation(tx)) };
  const followDone = deferred<void>();
  let followOptions: Parameters<AxGuestClient["followProcess"]>[2] | undefined;
  const guest = {
    startProcess: vi.fn(async () => ({ processId: "original-pid", state: "PROCESS_STATE_RUNNING" as const, exitCode: 0 })),
    writeProcessInput: vi.fn(async () => {}), stopProcess: vi.fn(),
    followProcess: vi.fn<AxGuestClient["followProcess"]>(async (_ref, _id, options) => {
      followOptions = options;
      const aborted = () => followDone.resolve();
      options.signal?.addEventListener("abort", aborted, { once: true });
      try { await followDone.promise; throw options.signal?.reason ?? new Error("detached"); }
      finally { options.signal?.removeEventListener("abort", aborted); }
    }),
    readFile: vi.fn<AxGuestClient["readFile"]>(async function* (_ref, filename) {
      if (filename.endsWith("result.json")) throw Object.assign(new Error("durable result absent"), { code: 5 });
      yield Buffer.alloc(0);
    }),
  };
  const cleanup = vi.fn(async () => {});
  const input = { ...identity, db: db as unknown as Parameters<typeof startOrRecoverAxSession>[0]["db"],
    guest: guest as unknown as AxGuestClient, prepared, timeoutMs: 10_000, followTimeoutMs: 10_000, cleanup };
  return { input, tx, row: () => row!, session, guest, cleanup, followDone,
    output: (data: Buffer, offsets = { stdout: data.length, stderr: 0 }) => followOptions!.onOutput!("stdout", data, offsets) };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("AX Session local observer drain", () => {
  it.each(["closed", "expired"] as const)("stops the owned process once when a heartbeat observes the Session is %s", async state => {
    vi.useFakeTimers();
    const h = harness(), exit = { processId: "original-pid", state: "PROCESS_STATE_EXITED" as const, exitCode: 0 };
    let completed = false;
    h.guest.stopProcess.mockImplementation(async () => { completed = true; return exit; });
    h.guest.readFile.mockImplementation(async function* (_ref, filename) {
      if (filename.endsWith("result.json")) {
        if (!completed) throw Object.assign(new Error("durable result absent"), { code: 5 });
        yield Buffer.from(JSON.stringify({ version: 1, executionId: h.input.prepared.execution.executionId,
          requestHash: h.input.prepared.execution.requestHash, exitCode: 0 }));
      } else yield Buffer.alloc(0);
    });
    const process = await startOrRecoverAxSession(h.input), closed = deferred<void>();
    process.once("close", () => closed.resolve()); process.resumeOutput(); await flush();
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.guest.stopProcess).not.toHaveBeenCalled();
      if (state === "closed") h.session.status = "CLOSED";
      else h.session.expiresAt = new Date(Date.now());
      await vi.advanceTimersByTimeAsync(20_000); await flush();
      expect(h.guest.stopProcess).toHaveBeenCalledOnce();
      expect(h.guest.stopProcess).toHaveBeenCalledWith(h.input.prepared.execution.task, "original-pid", 30_000);
      await closed.promise;
      expect(h.cleanup).toHaveBeenCalledOnce();
      expect(h.tx.axSessionRuntime.delete).toHaveBeenCalledOnce();
      expect(h.session.status).toBe("CLOSED");
      if (state === "expired") {
        expect(h.tx.auditEvent.create).toHaveBeenCalledOnce();
        expect(h.tx.auditEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({
          action: "session_close", source: "system", result: "expired", taskId: h.input.taskId,
          detail: JSON.stringify({ sessionId: h.input.sessionId, openedAt: h.session.createdAt.toISOString(), expiresAt: h.session.expiresAt.toISOString(), via: "ax_heartbeat" }),
        }) });
        expect(h.tx.auditEvent.create.mock.invocationCallOrder[0]!).toBeLessThan(h.guest.stopProcess.mock.invocationCallOrder[0]!);
      } else {
        expect(h.tx.auditEvent.create).not.toHaveBeenCalled();
      }
      expect(h.guest.startProcess).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { await process.detach(); }
  });

  it("retains the cleanup lease without another Stop when a natural exit is followed by CLOSED", async () => {
    vi.useFakeTimers();
    const h = harness(), exitReady = deferred<void>(), cleanupEntered = deferred<void>(), cleanupDone = deferred<void>();
    h.guest.followProcess.mockImplementationOnce(async () => {
      await exitReady.promise;
      return { process: { processId: "original-pid", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } };
    });
    h.guest.readFile.mockImplementation(async function* (_ref, filename) {
      yield filename.endsWith("result.json") ? Buffer.from(JSON.stringify({ version: 1,
        executionId: h.input.prepared.execution.executionId, requestHash: h.input.prepared.execution.requestHash, exitCode: 0 })) : Buffer.alloc(0);
    });
    h.cleanup.mockImplementationOnce(async () => { cleanupEntered.resolve(); await cleanupDone.promise; });
    const process = await startOrRecoverAxSession(h.input), closed = deferred<void>(), close = vi.fn();
    process.once("close", () => { close(); closed.resolve(); }); process.resumeOutput(); await flush();
    const owner = h.row().runOwner;
    exitReady.resolve(); await cleanupEntered.promise;
    h.session.status = "CLOSED";
    try {
      await vi.advanceTimersByTimeAsync(80_000);
      expect(h.row().runOwner).toBe(owner);
      expect(h.row().runClaimUntil.getTime()).toBeGreaterThan(Date.now());
      expect(h.row().checkpointJson.phase).toBe("exited");
      expect(h.guest.stopProcess).not.toHaveBeenCalled();
      expect(h.cleanup).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled();
      cleanupDone.resolve(); await closed.promise;
      expect(h.tx.axSessionRuntime.delete).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { cleanupDone.resolve(); await process.detach(); }
  });

  it("stops renewing after an unconfirmed heartbeat Stop without retrying or releasing the runtime", async () => {
    vi.useFakeTimers();
    const h = harness(), process = await startOrRecoverAxSession(h.input), transport = vi.fn(), close = vi.fn();
    const failure = new Error("native Stop reply lost");
    process.on("transportError", transport).on("close", close); process.resumeOutput(); await flush();
    h.guest.stopProcess.mockRejectedValueOnce(failure);
    h.session.status = "CLOSED";
    try {
      await vi.advanceTimersByTimeAsync(20_000); await flush();
      expect(h.guest.stopProcess).toHaveBeenCalledOnce();
      expect(transport).toHaveBeenCalledOnce(); expect(transport).toHaveBeenCalledWith(failure);
      const saved = structuredClone(h.row()), updates = h.tx.axSessionRuntime.update.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(h.tx.axSessionRuntime.update).toHaveBeenCalledTimes(updates);
      expect(h.row()).toEqual(saved);
      expect(h.row().runClaimUntil.getTime()).toBeLessThanOrEqual(Date.now());
      expect(h.row().checkpointJson).toMatchObject({ phase: "running", processId: "original-pid" });
      expect(h.cleanup).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
      expect(h.tx.axSessionRuntime.delete).not.toHaveBeenCalled();
      await expect(process.terminate()).rejects.toBe(failure);
      expect(h.guest.stopProcess).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { await process.detach(); }
  });

  it("keeps renewing a manual Stop while CLOSED heartbeats reuse its pending termination", async () => {
    vi.useFakeTimers();
    const h = harness(), exit = { processId: "original-pid", state: "PROCESS_STATE_EXITED" as const, exitCode: 0 };
    const stopReply = deferred<typeof exit>();
    h.guest.stopProcess.mockImplementationOnce(() => stopReply.promise);
    h.guest.readFile.mockImplementation(async function* (_ref, filename) {
      yield filename.endsWith("result.json") ? Buffer.from(JSON.stringify({ version: 1,
        executionId: h.input.prepared.execution.executionId, requestHash: h.input.prepared.execution.requestHash, exitCode: 0 })) : Buffer.alloc(0);
    });
    const process = await startOrRecoverAxSession(h.input), close = vi.fn(), owner = h.row().runOwner;
    process.on("close", close); process.resumeOutput(); await flush();
    h.session.status = "CLOSED";
    const terminating = process.terminate(); await flush();
    try {
      await vi.advanceTimersByTimeAsync(80_000);
      expect(h.guest.stopProcess).toHaveBeenCalledOnce();
      expect(h.row().runOwner).toBe(owner);
      expect(h.row().runClaimUntil.getTime()).toBeGreaterThan(Date.now());
      expect(h.cleanup).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
      stopReply.resolve(exit); await terminating;
      expect(h.guest.stopProcess).toHaveBeenCalledOnce();
      expect(h.cleanup).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
      expect(h.tx.axSessionRuntime.delete).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { stopReply.resolve(exit); await process.detach(); }
  });

  it("does not Stop when a committed CLOSED renewal reply arrives after observer detach", async () => {
    vi.useFakeTimers();
    const h = harness(), process = await startOrRecoverAxSession(h.input), close = vi.fn();
    process.on("close", close); process.resumeOutput(); await flush();
    h.session.status = "CLOSED";
    const entered = deferred<void>(), reply = deferred<void>(), update = h.tx.axSessionRuntime.update.getMockImplementation()!;
    h.tx.axSessionRuntime.update.mockImplementationOnce(async arg => {
      const result = await update(arg); entered.resolve(); await reply.promise; return result;
    });
    await vi.advanceTimersByTimeAsync(20_000); await entered.promise;
    const saved = structuredClone(h.row());
    let drained = false;
    const detach = process.detach().then(() => { drained = true; });
    await flush(); expect(drained).toBe(false);
    reply.resolve(); await detach;
    expect(h.row()).toEqual(saved);
    expect(h.row().checkpointJson).toMatchObject({ phase: "running", processId: "original-pid" });
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    expect(h.cleanup).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
    expect(h.tx.axSessionRuntime.delete).not.toHaveBeenCalled();
    const updates = h.tx.axSessionRuntime.update.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_001);
    expect(h.tx.axSessionRuntime.update).toHaveBeenCalledTimes(updates);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["input", "heartbeat"] as const)("keeps a naturally closed production handle drainable until already-issued replies settle (%s last)", async last => {
    vi.useFakeTimers();
    const store = new InMemoryStore(), task = await confirmedAxBusinessTask(store);
    const user = { id: 7, username: "alice", scopes: ["api", "write_repository"], accessToken: "synthetic-token",
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    const exitReady = deferred<void>();
    let h!: ReturnType<typeof harness>;
    const sessions = createEnforceSessionManager(store, { ...loadConfig({}), runnerBackend: "ax",
      gitlabOAuthClientId: "synthetic-client", gitlabOAuthClientSecret: "synthetic-secret",
      gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64") }, {} as AgentRunner,
      undefined, undefined, undefined, undefined, { start: async input => {
        h = harness({ taskId: task.id, sessionId: input.sessionId, gitlabUserId: user.id });
        h.guest.followProcess.mockImplementationOnce(async () => {
          await exitReady.promise;
          return { process: { processId: "original-pid", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: 0, stderr: 0 } };
        });
        h.guest.readFile.mockImplementation(async function* (_ref, filename) {
          yield filename.endsWith("result.json") ? Buffer.from(JSON.stringify({ version: 1,
            executionId: h.input.prepared.execution.executionId, requestHash: h.input.prepared.execution.requestHash, exitCode: 0 })) : Buffer.alloc(0);
        });
        const process = await startOrRecoverAxSession(h.input);
        return { process, redactor: createSecretRedactor([]), logsPersisted: true, detach: () => process.detach() };
      } });
    await sessions.open(task, user);
    // Real SessionManager attaches the production handle; only transports are fixtures.
    const socket = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
    await sessions.attach(task.id, user, socket); await flush();
    const inputEntered = deferred<void>(), inputDone = deferred<void>(), heartbeatEntered = deferred<void>(), heartbeatDone = deferred<void>();
    h.guest.writeProcessInput.mockImplementationOnce(async () => { inputEntered.resolve(); await inputDone.promise; });
    socket.emit("message", Buffer.from("sent exactly once"), true); await inputEntered.promise;
    const update = h.tx.axSessionRuntime.update.getMockImplementation()!;
    h.tx.axSessionRuntime.update.mockImplementationOnce(async arg => {
      // Model a committed renewal whose response is still in transit.
      const result = await update(arg); heartbeatEntered.resolve(); await heartbeatDone.promise; return result;
    });
    await vi.advanceTimersByTimeAsync(20_000); await heartbeatEntered.promise;
    const cleaned = deferred<void>(), remove = h.tx.axSessionRuntime.delete.getMockImplementation()!;
    h.tx.axSessionRuntime.delete.mockImplementationOnce(async () => { const result = await remove(); cleaned.resolve(); return result; });
    const owner = h.row().runOwner, execution = structuredClone(h.row().checkpointJson.execution);
    exitReady.resolve(); await flush();
    // Natural exit must drain sent input before releasing its original runtime.
    expect(h.cleanup).not.toHaveBeenCalled(); expect(h.tx.axSessionRuntime.delete).not.toHaveBeenCalled();
    expect(h.row().runOwner).toBe(owner);
    expect(h.row().checkpointJson).toMatchObject({ phase: "running", processId: "original-pid", execution });
    let drained = false;
    const shutdown = sessions.shutdownAxSessions().then(() => { drained = true; });
    await flush(); expect(drained).toBe(false);
    if (last === "heartbeat") { inputDone.resolve(); await cleaned.promise; }
    else heartbeatDone.resolve();
    await flush(); expect(drained).toBe(false);
    if (last === "input") {
      expect(h.cleanup).not.toHaveBeenCalled(); expect(h.tx.axSessionRuntime.delete).not.toHaveBeenCalled();
      expect(h.row().runOwner).toBe(owner);
      expect(h.row().checkpointJson).toMatchObject({ phase: "running", processId: "original-pid", execution });
    } else expect(h.cleanup).toHaveBeenCalledOnce();
    if (last === "heartbeat") heartbeatDone.resolve(); else inputDone.resolve();
    await shutdown;
    expect(h.cleanup).toHaveBeenCalledOnce();
    expect(h.guest.writeProcessInput).toHaveBeenCalledOnce(); expect(h.guest.startProcess).toHaveBeenCalledOnce();
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    expect(h.tx.axSessionRuntime.delete).toHaveBeenCalledOnce();
    expect((await store.getSession(task.id))?.status).toBe("CLOSED");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits already-issued input, heartbeat and checkpoint operations and retains the native identity", async () => {
    vi.useFakeTimers();
    const h = harness(), process = await startOrRecoverAxSession(h.input), close = vi.fn();
    process.on("close", close); process.resumeOutput(); await flush();
    const savedExecution = structuredClone(h.row().checkpointJson.execution);
    const inputEntered = deferred<void>(), inputDone = deferred<void>();
    h.guest.writeProcessInput.mockImplementationOnce(async () => { inputEntered.resolve(); await inputDone.promise; });
    process.write("sent once"); await inputEntered.promise;
    const heartbeatEntered = deferred<void>(), heartbeatDone = deferred<void>(), checkpointEntered = deferred<void>(), checkpointDone = deferred<void>();
    const update = h.tx.axSessionRuntime.update.getMockImplementation()!;
    h.tx.axSessionRuntime.update.mockImplementation(async arg => {
      if (arg.data.runClaimUntil) { heartbeatEntered.resolve(); await heartbeatDone.promise; }
      if (arg.data.checkpointJson) { checkpointEntered.resolve(); await checkpointDone.promise; }
      return update(arg);
    });
    await vi.advanceTimersByTimeAsync(20_000); await heartbeatEntered.promise;
    const output = h.output(Buffer.from("recorded output")); await checkpointEntered.promise;
    let drained = false;
    const detach = process.detach().then(() => { drained = true; });
    await flush(); expect(drained).toBe(false);
    inputDone.resolve(); heartbeatDone.resolve(); await flush();
    expect(drained).toBe(false);
    checkpointDone.resolve(); await Promise.all([output, detach]);
    expect(h.row().checkpointJson).toMatchObject({ phase: "running", processId: "original-pid", execution: savedExecution,
      offsets: { stdout: Buffer.byteLength("recorded output"), stderr: 0 } });
    expect(h.session.status).toBe("OPEN");
    expect(h.tx.agentSession.update).not.toHaveBeenCalled();
    expect(h.tx.axSessionRuntime.delete).not.toHaveBeenCalled();
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    expect(h.cleanup).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
    const updates = h.tx.axSessionRuntime.update.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.tx.axSessionRuntime.update).toHaveBeenCalledTimes(updates);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not send an input still waiting for its ownership fence when detach begins", async () => {
    vi.useFakeTimers();
    const h = harness(), process = await startOrRecoverAxSession(h.input), entered = deferred<void>(), done = deferred<void>();
    const update = h.tx.axSessionRuntime.update.getMockImplementation()!;
    h.tx.axSessionRuntime.update.mockImplementationOnce(async arg => { entered.resolve(); await done.promise; return update(arg); });
    process.write("not sent yet"); await entered.promise;
    const detach = process.detach();
    done.resolve(); await detach;
    expect(h.guest.writeProcessInput).not.toHaveBeenCalled();
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    expect(h.cleanup).not.toHaveBeenCalled();
  });

  it("retains a lost input reply without replay or release during detach", async () => {
    vi.useFakeTimers();
    const h = harness(), process = await startOrRecoverAxSession(h.input), error = vi.fn();
    process.on("transportError", error);
    h.guest.writeProcessInput.mockRejectedValueOnce(new Error("input reply unknown"));
    process.write("sent once"); process.write("unsent queued input"); await flush();
    expect(error).toHaveBeenCalledOnce();
    await process.detach();
    expect(h.guest.writeProcessInput).toHaveBeenCalledOnce();
    expect(h.row().checkpointJson).toMatchObject({ phase: "running", processId: "original-pid" });
    expect(h.session.status).toBe("OPEN"); expect(h.tx.axSessionRuntime.delete).not.toHaveBeenCalled();
    expect(h.guest.stopProcess).not.toHaveBeenCalled(); expect(h.cleanup).not.toHaveBeenCalled();
  });

  it("saves undelivered durable output once, without duplicating held bytes, when a close confirms the exit", async () => {
    vi.useFakeTimers();
    const h = harness(), secret = "private-session-token-0123";
    const output = createAxSessionOutput({ guest: h.guest as unknown as AxGuestClient, execution: h.input.prepared.execution,
      agent: "codex", secrets: [secret], readNativeFiles: false });
    const log = `live ${secret} final unread result\n`;
    let completed = false;
    h.guest.stopProcess.mockImplementation(async () => { completed = true; return { processId: "original-pid", state: "PROCESS_STATE_EXITED" as const, exitCode: 0 }; });
    h.guest.readFile.mockImplementation(async function* (_ref, filename) {
      if (filename.endsWith("result.json")) {
        if (!completed) throw Object.assign(new Error("durable result absent"), { code: 5 });
        yield Buffer.from(JSON.stringify({ version: 1, executionId: h.input.prepared.execution.executionId,
          requestHash: h.input.prepared.execution.requestHash, exitCode: 0 }));
      } else if (filename.endsWith("stdout.log")) yield Buffer.from(log);
      else yield Buffer.alloc(0);
    });
    const process = await startOrRecoverAxSession({ ...h.input, output, persistOutput: true }), closed = deferred<void>();
    process.once("close", () => closed.resolve()); process.resumeOutput(); await flush();
    try {
      // The live stream delivers only a secret prefix, which the filter holds.
      await h.output(Buffer.from("live private-ses"));
      expect(h.row().checkpointJson.offsets.stdout).toBe("live ".length);
      h.session.status = "CLOSED";
      await vi.advanceTimersByTimeAsync(40_000); await flush();
      await closed.promise;
      const saved = h.tx.agentLog.create.mock.calls.map(([call]) => (call as { data: { message: string } }).data.message).join("");
      expect(saved).toBe("live [REDACTED] final unread result\n");
      expect(saved).not.toContain("private-ses");
      expect(h.tx.axSessionRuntime.delete).toHaveBeenCalledOnce();
    } finally { await process.detach(); }
  });

  it("rejects a failed durable output checkpoint while retaining its last confirmed offsets", async () => {
    vi.useFakeTimers();
    const h = harness(), process = await startOrRecoverAxSession(h.input);
    process.resumeOutput(); await flush();
    const entered = deferred<void>(), done = deferred<void>(), failure = new Error("checkpoint unavailable");
    h.tx.axSessionRuntime.update.mockImplementationOnce(async () => { entered.resolve(); await done.promise; throw failure; });
    const output = h.output(Buffer.from("must remain unread"));
    const outputFailed = expect(output).rejects.toBe(failure);
    await entered.promise;
    const detachFailed = expect(process.detach()).rejects.toBe(failure);
    done.resolve(); await Promise.all([outputFailed, detachFailed]);
    expect(h.row().checkpointJson.offsets).toEqual({ stdout: 0, stderr: 0 });
    expect(h.row().checkpointJson.phase).toBe("running");
    expect(h.tx.axSessionRuntime.delete).not.toHaveBeenCalled(); expect(h.cleanup).not.toHaveBeenCalled();
  });

  it("retains the observer lease until natural expiry and then recovers the same PID without starting again", async () => {
    vi.useFakeTimers();
    const h = harness(), original = await startOrRecoverAxSession(h.input), before = structuredClone(h.row());
    await original.detach();
    expect(h.row()).toEqual(before);
    await expect(startOrRecoverAxSession({ ...h.input, prepared: undefined })).rejects.toThrow("another worker");
    await vi.advanceTimersByTimeAsync(60_001);
    const recovered = await startOrRecoverAxSession({ ...h.input, prepared: undefined });
    expect(h.guest.startProcess).toHaveBeenCalledOnce();
    expect(h.row().checkpointJson).toEqual(before.checkpointJson);
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    await recovered.detach();
  });

  it("renews the claimed observer while saved read-only resize recovery exceeds one lease", async () => {
    vi.useFakeTimers();
    const h = harness(), original = await startOrRecoverAxSession(h.input);
    await original.detach();
    const saved = h.row().checkpointJson as AxSessionCheckpoint;
    const execution = saved.execution;
    const image = `fixture/runner@sha256:${"a".repeat(64)}`;
    const cwd = "/workspace/repo";
    const command = ["node", "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash];
    const member = (pid: number, ppid: number) => ({
      pid, ppid: String(ppid), startTicks: String(pid), pgrp: "2", session: "2", ttyNr: "42", executable: "/usr/local/bin/node",
      executableStat: { dev: "1", ino: "2", rdev: "0", mode: "33261", size: "100", mtimeNs: "10", ctimeNs: "10" },
      cwd, namespaces: { pid: "pid:[3]", mnt: "mnt:[4]", user: "user:[5]" },
    });
    const native = member(124, 123);
    const executionId = "pty-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const directory = `${execution.directory}/pty/.ci-agent/executions/${executionId}`;
    saved.sandboxImage = image;
    saved.terminalPty = {
      version: 1, image, manifestHash: "b".repeat(64), processId: "original-pid",
      binding: {
        version: 1, scope: { wrapperPid: 123, command, cwd }, bootId: "12345678-1234-1234-1234-123456789abc",
        chain: [member(123, 1), native], native, tty: { target: "/dev/pts/1", dev: "1", ino: "9", rdev: "42", mode: "8592" },
      },
      resize: { phase: "pending", sequence: 1, cols: 120, rows: 40,
        execution: { ...execution, executionId, directory, requestPath: `${directory}/inputs/cccccccc-cccc-cccc-cccc-cccccccccccc/request.json` } },
    };
    await vi.advanceTimersByTimeAsync(60_001);
    const recovering = deferred<void>();
    const prepareTerminal = sessionTerminal.createAxSessionTerminal;
    vi.spyOn(sessionTerminal, "createAxSessionTerminal").mockImplementation(options => ({
      ...prepareTerminal(options),
      recoverPending: async signal => {
        recovering.resolve();
        // The attempted reads each have an individual deadline. Their sum can
        // exceed a single observer lease without issuing a new resize.
        await new Promise(resolve => setTimeout(resolve, 55_000));
        await new Promise(resolve => setTimeout(resolve, 8_000));
        signal?.throwIfAborted();
        await options.assertOpen();
        const pending = options.checkpoint().terminalPty!;
        await options.save({ ...pending, resize: { ...pending.resize!, phase: "confirmed" } });
        return true;
      },
    }));
    const renewed = startOrRecoverAxSession({
      ...h.input, prepared: undefined, terminalResize: { cwd, assertSandbox: async () => {} },
    });
    await recovering.promise;
    const leaseBefore = h.row().runClaimUntil;
    await vi.advanceTimersByTimeAsync(63_000);
    const process = await renewed;
    expect(h.row().runClaimUntil.getTime()).toBeGreaterThan(leaseBefore.getTime());
    expect((h.row().checkpointJson as AxSessionCheckpoint).terminalPty?.resize?.phase).toBe("confirmed");
    expect(h.guest.startProcess).toHaveBeenCalledOnce();
    expect(h.guest.stopProcess).not.toHaveBeenCalled();
    await process.detach();
  });

  it("redacts and saves output written while no observer was attached before committing the exit", async () => {
    vi.useFakeTimers();
    const h = harness(), original = await startOrRecoverAxSession(h.input);
    await original.detach();
    await vi.advanceTimersByTimeAsync(60_001);
    const offline = "offline reply private-session-token-0123\n";
    h.guest.readFile.mockImplementation(async function* (_ref, filename) {
      if (filename.endsWith("result.json")) {
        yield Buffer.from(JSON.stringify({ version: 1, executionId: h.input.prepared.execution.executionId,
          requestHash: h.input.prepared.execution.requestHash, exitCode: 0 }));
      } else if (filename.endsWith("stdout.log")) yield Buffer.from(offline);
      else yield Buffer.alloc(0);
    });
    const commits: string[] = [];
    const output = { preview: vi.fn(async (source: "stdout" | "stderr", data: Buffer) => ({
      data: Buffer.from(data.toString("utf8").replace("private-session-token-0123", "[REDACTED]")), heldBytes: 0,
      commit: () => { commits.push(source); } })) };
    await expect(startOrRecoverAxSession({ ...h.input, prepared: undefined, output, persistOutput: true }))
      .rejects.toThrow("already exited; confirmed cleanup is required");
    expect(h.tx.agentLog.create).toHaveBeenCalledWith({ data: { taskId: h.input.taskId, stream: "stdout", message: "offline reply [REDACTED]\n" } });
    expect(JSON.stringify(h.tx.agentLog.create.mock.calls)).not.toContain("private-session-token");
    expect(h.row().checkpointJson).toMatchObject({ phase: "exited", exitCode: 0, offsets: { stdout: Buffer.byteLength(offline), stderr: 0 } });
    expect(commits.sort()).toEqual(["stderr", "stdout"]);
  });
});
