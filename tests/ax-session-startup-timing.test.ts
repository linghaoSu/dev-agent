import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AxClient } from "../packages/runner/src/ax/client.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { TaskStore } from "../apps/server/src/store.ts";
import { AxOAuthSessions, measureAxSessionStartupPhase, type AxSessionStartupTiming } from "../apps/server/src/runtime/ax/session/oauth.ts";
import * as workspace from "../apps/server/src/runtime/ax/session/workspace.ts";
import * as runtime from "../apps/server/src/runtime/ax/session/runtime.ts";
import * as credentialFiles from "../apps/server/src/runtime/ax/credentials/ax-credential-files.ts";
import * as sessionExecution from "../apps/server/src/runtime/ax/session/execution.ts";
import * as axExecution from "../packages/runner/src/ax/execution.ts";

type AxSessionDatabase = ConstructorParameters<typeof AxOAuthSessions>[0]["db"];

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("AX Session startup timing", () => {
  it("measures the original await with a monotonic clock and records only safe metadata", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(12.25);
    vi.spyOn(Date, "now").mockReturnValue(9_000_000);
    const timings: AxSessionStartupTiming[] = [];
    const privateResult = { token: "private-test-credential", history: "private-test-history" };
    let resolve!: (value: typeof privateResult) => void;
    const operation = vi.fn(() => new Promise<typeof privateResult>(done => { resolve = done; }));
    const pending = measureAxSessionStartupPhase("native_start", operation, timings);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(timings).toEqual([]);
    now.mockReturnValue(47.75);
    vi.mocked(Date.now).mockReturnValue(-9_000_000);
    resolve(privateResult);
    expect(await pending).toBe(privateResult);
    expect(timings).toEqual([{ phase: "native_start", durationMs: 36, outcome: "completed" }]);
    expect(JSON.stringify(timings)).not.toMatch(/private-test|token|history/);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it.each(["synchronous", "asynchronous"])("keeps the original %s failure without logging its message", async kind => {
    vi.spyOn(performance, "now").mockReturnValueOnce(10).mockReturnValueOnce(22);
    const failure = new Error("private-test-provider-token private-test-history");
    const timings: AxSessionStartupTiming[] = [];
    const operation = vi.fn(() => {
      if (kind === "synchronous") throw failure;
      return Promise.reject(failure);
    });
    await expect(measureAxSessionStartupPhase("credential_resolution", operation, timings)).rejects.toBe(failure);
    expect(timings).toEqual([{ phase: "credential_resolution", durationMs: 12, outcome: "failed" }]);
    expect(JSON.stringify(timings)).not.toContain("private-test");
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it.each(["reject", "throw"])("does not replace a credential failure or start a workspace when telemetry fails (%s)", async mode => {
    const failure = new Error("private-test-invalid-credential");
    const addLog = vi.fn((_taskId: string, _stream: string, _message: string) => {
      if (mode === "throw") throw new Error("private-test-observer-error");
      return Promise.reject(new Error("private-test-observer-error"));
    });
    const findUnique = vi.fn(async () => null);
    const ensureTask = vi.fn();
    const startProcess = vi.fn();
    const service = new AxOAuthSessions({
      // These startups revoke no proxy token (1.6 C3: the delivery only revokes on cleanup).
      delivery: { revoke: vi.fn(async () => 0) },
      db: { axSessionRuntime: { findUnique } } as unknown as AxSessionDatabase,
      client: { ensureTask } as unknown as AxClient,
      guest: { startProcess } as unknown as AxGuestClient,
      config: {} as AppConfig,
      store: { addLog } as unknown as TaskStore,
    });
    const input = {
      task: { id: "timing-task", agent: "codex" },
      sessionId: "01923d87-73be-47a1-b7a2-97f43a78d3ea",
      user: { id: 79 }, signal: new AbortController().signal,
      resolveLaunch: vi.fn(async () => { throw failure; }),
    } as unknown as Parameters<AxOAuthSessions["start"]>[0];
    await expect(service.start(input)).rejects.toBe(failure);
    expect(input.resolveLaunch).toHaveBeenCalledTimes(1);
    expect(ensureTask).not.toHaveBeenCalled();
    expect(startProcess).not.toHaveBeenCalled();
    expect(addLog).toHaveBeenCalledTimes(1);
    const [taskId, stream, message] = addLog.mock.calls[0]!;
    expect(taskId).toBe("timing-task");
    expect(stream).toBe("system");
    expect(message).not.toContain("private-test");
    const event = JSON.parse(String(message).replace(/^AX Session startup timings /, ""));
    expect(event.sessionId).toBe(input.sessionId);
    expect(event.phases).toEqual([{
      phase: "credential_resolution", durationMs: expect.any(Number), outcome: "failed",
    }]);
    expect(Object.keys(event).sort()).toEqual(["elapsedMs", "phases", "sessionId"]);
  });

  it.each(["success", "failure"])("returns the original startup %s while its timing log is still pending", async outcome => {
    let resolveLog!: () => void;
    const addLog = vi.fn(() => new Promise<void>(resolve => { resolveLog = resolve; }));
    const service = new AxOAuthSessions({
      // These startups revoke no proxy token (1.6 C3: the delivery only revokes on cleanup).
      delivery: { revoke: vi.fn(async () => 0) },
      db: { axSessionRuntime: { findUnique: vi.fn(async () => null) } } as unknown as AxSessionDatabase,
      client: {} as AxClient, guest: {} as AxGuestClient,
      config: {} as AppConfig, store: { addLog } as unknown as TaskStore,
    });
    const result = { process: {}, redactor: {}, logsPersisted: true } as unknown as Awaited<ReturnType<AxOAuthSessions["start"]>>;
    const failure = new Error("private-test-startup-failure");
    const startOwned = vi.spyOn(service as unknown as { startOwned: () => Promise<typeof result> }, "startOwned");
    if (outcome === "success") startOwned.mockResolvedValue(result);
    else startOwned.mockRejectedValue(failure);
    const input = {
      task: { id: "timing-task", agent: "codex" }, sessionId: "01923d87-73be-47a1-b7a2-97f43a78d3ea",
      user: { id: 79 }, signal: new AbortController().signal,
    } as unknown as Parameters<AxOAuthSessions["start"]>[0];
    try {
      if (outcome === "success") expect(await service.start(input)).toBe(result);
      else await expect(service.start(input)).rejects.toBe(failure);
      expect(startOwned).toHaveBeenCalledTimes(1);
      expect(addLog).toHaveBeenCalledTimes(1);
    } finally { resolveLog?.(); }
  });

  it("includes workspace subphases in the original startup event and preserves their failure", async () => {
    const failure = new Error("private-test-workspace-error");
    vi.spyOn(workspace, "prepareAxSessionWorkspace").mockImplementation(async ({ measure }) => {
      if (!measure) throw new Error("workspace timing callback missing");
      await measure("native_ensure", () => undefined);
      return measure("native_ready", () => Promise.reject(failure));
    });
    const addLog = vi.fn(async (_taskId: string, _stream: string, _message: string) => {});
    const service = new AxOAuthSessions({
      // These startups revoke no proxy token (1.6 C3: the delivery only revokes on cleanup).
      delivery: { revoke: vi.fn(async () => 0) },
      db: { axSessionRuntime: { findUnique: vi.fn(async () => null) } } as unknown as AxSessionDatabase,
      client: {} as AxClient, guest: {} as AxGuestClient,
      config: { gitlabUrl: "https://gitlab.example", ax: { atespace: "fixture", image: "fixture-image", timeoutMs: 1000 } } as AppConfig,
      store: { addLog } as unknown as TaskStore,
    });
    const input = {
      task: { id: "timing-task", agent: "codex" }, sessionId: "01923d87-73be-47a1-b7a2-97f43a78d3ea",
      user: { id: 79, username: "fixture" }, signal: new AbortController().signal,
      resolveLaunch: async () => ({ env: { TIMING_INPUT: "private-test-credential" }, nativeMethod: "unknown", command: { executable: "codex" } }),
    } as unknown as Parameters<AxOAuthSessions["start"]>[0];
    await expect(service.start(input)).rejects.toBe(failure);
    expect(addLog).toHaveBeenCalledTimes(1);
    const message = addLog.mock.calls[0]![2];
    const event = JSON.parse(message.replace(/^AX Session startup timings /, ""));
    expect(event.phases).toEqual([
      { phase: "credential_resolution", durationMs: expect.any(Number), outcome: "completed" },
      { phase: "native_ensure", durationMs: expect.any(Number), outcome: "completed" },
      { phase: "native_ready", durationMs: expect.any(Number), outcome: "failed" },
      { phase: "workspace", durationMs: expect.any(Number), outcome: "failed" },
    ]);
    expect(message).not.toContain("private-test");
  });
});

describe("AX Session startup close fence", () => {
  it("stops before upload and the agent StartProcess when a startup renewal reports another replica's close", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const execution = { task: { name: "fixture-session", atespace: "fixture" }, executionId: "fixture-agent", requestHash: "b".repeat(64),
      requestPath: "/workspace/private/request.json", directory: "/workspace/private/execution" };
    vi.spyOn(workspace, "prepareAxSessionWorkspace").mockResolvedValue({ workspacePath: "/workspace/.ci-agent-runtime/repositories/fixture",
      headSha: "a".repeat(40), runOwner: "fixture-owner", taskRef: execution.task } as unknown as Awaited<ReturnType<typeof workspace.prepareAxSessionWorkspace>>);
    // The Session row is CLOSED by another replica: the claim still renews, but reports not-open.
    const renew = vi.spyOn(runtime, "renewAxSessionRuntime").mockResolvedValue(false);
    vi.spyOn(runtime, "ownedAxSessionRuntime").mockResolvedValue({ checkpointJson: {} } as Awaited<ReturnType<typeof runtime.ownedAxSessionRuntime>>);
    vi.spyOn(runtime, "readAxSessionCheckpoint").mockReturnValue({ backend: "ax", revision: 1, phase: "exited", exitCode: 0, execution, offsets: { stdout: 0, stderr: 0 } });
    const checkpoint = vi.spyOn(runtime, "checkpointAxSessionRuntime").mockResolvedValue({} as Awaited<ReturnType<typeof runtime.checkpointAxSessionRuntime>>);
    vi.spyOn(credentialFiles, "readAxSocksProxyUrl").mockImplementation(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      return undefined;
    });
    vi.spyOn(axExecution, "planAxInteractiveExecution").mockReturnValue({ execution } as unknown as ReturnType<typeof axExecution.planAxInteractiveExecution>);
    const upload = vi.spyOn(axExecution, "uploadAxExecution").mockResolvedValue();
    const native = vi.spyOn(sessionExecution, "startOrRecoverAxSession");
    const readFile = vi.fn(() => { throw new Error("sealed request must not be read after close"); });
    const startProcess = vi.fn();
    const service = new AxOAuthSessions({
      // These startups revoke no proxy token (1.6 C3: the delivery only revokes on cleanup).
      delivery: { revoke: vi.fn(async () => 0) },
      db: { axSessionRuntime: { findUnique: vi.fn(async () => null) } } as unknown as AxSessionDatabase,
      client: {} as AxClient, guest: { readFile, startProcess } as unknown as AxGuestClient,
      config: { gitlabUrl: "https://gitlab.example", ax: { atespace: "fixture", image: "fixture-image", timeoutMs: 1000 } } as AppConfig,
      store: { addLog: vi.fn(async () => {}) } as unknown as TaskStore,
    });
    const input = {
      task: { id: "close-task", agent: "claude", project: { id: 1, pathWithNamespace: "fixture/project" } },
      sessionId: "01923d87-73be-47a1-b7a2-97f43a78d3ea", user: { id: 79, username: "fixture" }, signal: new AbortController().signal,
      resolveLaunch: async () => ({ env: {}, nativeMethod: "unknown", actualProvider: "custom", command: {} }),
    } as unknown as Parameters<AxOAuthSessions["start"]>[0];
    await expect(service.start(input)).rejects.toThrow("AX Session is closed or expired");
    expect(renew).toHaveBeenCalledTimes(1);
    expect(checkpoint).not.toHaveBeenCalled(); expect(upload).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled(); expect(native).not.toHaveBeenCalled();
    expect(startProcess).not.toHaveBeenCalled();
  });
});
