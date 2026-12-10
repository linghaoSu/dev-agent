import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { CODEX_GATEWAY_HISTORY_LABEL } from "../apps/server/src/runtime/docker/codex-history-dir.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { SessionCredentialDeniedError, SessionManager } from "../apps/server/src/session.ts";
import {
  createCopilotCredentialDelivery,
  createCredentialDeliveryRegistry,
  createCustomCredentialDelivery,
  type CredentialDelivery,
} from "../apps/server/src/credential-delivery.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";
import { enforceCredentialId, enforceSessionGate, ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import { createCredentialScopeGateRunner, type CredentialScopeGateRunner } from "../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { InMemoryStore, type RunPreferenceScope } from "../apps/server/src/store.ts";
import { resetMirrorDegradedForTests } from "../apps/server/src/run-preference.ts";
import { CopilotAuthManager } from "../apps/server/src/provider-auth.ts";
import { resetWorkspaceLeasesForTests, tryAcquireMergeRequestLease, tryAcquireWorkspaceLease } from "../apps/server/src/workspace-lease.ts";
import { InteractiveExecutableUnavailableError, InteractiveProcess, type DockerAgentRunner } from "../packages/runner/src/index.ts";
import { createSecretRedactor } from "../packages/shared/src/index.ts";
import type { InteractiveSessionRuntime, InteractiveSessionLaunch } from "../apps/server/src/ports/interactive-session-runtime.ts";
import { SESSION_PROJECT_INSTRUCTIONS_ENV } from "../packages/runner/src/launch-command.ts";
import { AxInteractiveProcess, type AxInteractiveGuest } from "../packages/runner/src/ax/interactive.ts";

interface SessionRuntime {
  getAttachDetails(taskId: string): { webUrl: string; cliCommand: string; expiresAt: string } | undefined;
  hasActiveProcess(taskId: string): boolean;
  hasPendingProcess(taskId: string): boolean;
  closeExpired(now?: Date): Promise<string[]>;
}

describe("SessionManager runtime ownership", () => {
  // Sessions now hold a module-level MR-identity lease until their process
  // closes; tests that never close their fake process would otherwise leak
  // the lease into later tests using the same MR fixture.
  beforeEach(() => {
    resetWorkspaceLeasesForTests();
  });

  async function resizeFixture(supported: boolean | "verified-no-tty" = true, backend: "ax" | "docker" = "ax") {
    const store = new InMemoryStore();
    const input = createReviewInput();
    const task = await store.createTask(backend === "ax" ? { ...input, workspacePath: undefined } : input);
    const process = Object.assign(new FakeInteractiveProcess(), { prepareTerminalResize: vi.fn(async () => supported),
      resize: vi.fn(async (cols: number, rows: number, authorize?: () => Promise<void>) => { await authorize?.(); return { cols, rows }; }) });
    const runner = { startInteractive: () => process } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: backend }, runner,
      undefined, undefined, undefined, undefined, { start: async () => ({ process, redactor: createSecretRedactor([]) }) });
    await sessions.open(task);
    return { store, task, process, sessions };
  }

  it.each(["ax", "docker"] as const)("acknowledges exact readback only for capable opted-in %s attachments", async backend => {
    const f = await resizeFixture(true, backend), legacy = new FakeSocket(), socket = new FakeSocket();
    await f.sessions.attach(f.task.id, oauthUser(1, "alice"), legacy, { terminalProtocol: "ci-agent-terminal.v1" });
    expect(f.process.prepareTerminalResize).not.toHaveBeenCalled(); expect(JSON.parse(legacy.sent[0]!)).toEqual({ type: "ready" });
    await f.sessions.attach(f.task.id, oauthUser(1, "alice"), socket, { terminalProtocol: "ci-agent-terminal.v1", terminalResize: true });
    expect(JSON.parse(socket.sent[0]!)).toEqual({ type: "ready", resize: true });
    socket.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: 189, rows: 64 }), false);
    await new Promise(resolve => setImmediate(resolve));
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "resized", sequence: 1, cols: 189, rows: 64 });
    expect(f.process.resize).toHaveBeenCalledWith(189, 64, expect.any(Function));
    const binary = Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x80, 0x21]); socket.emit("message", binary, true);
    expect(f.process.write).toHaveBeenCalledWith(binary); await f.sessions.close(f.task.id);
  });

  it("does not transfer geometry to a Docker attachment that disconnected during its probe", async () => {
    const f = await resizeFixture(true, "docker"), current = new FakeSocket(), closed = new FakeSocket();
    const user = oauthUser(1, "alice");
    const options = { terminalProtocol: "ci-agent-terminal.v1" as const, terminalResize: true };
    try {
      await f.sessions.attach(f.task.id, user, current, options);
      const entered = createDeferred<void>(), prepared = createDeferred<boolean>();
      f.process.prepareTerminalResize.mockImplementationOnce(async () => {
        entered.resolve();
        return prepared.promise;
      });
      const attaching = f.sessions.attach(f.task.id, user, closed, options);
      await entered.promise;
      closed.emit("close");
      prepared.resolve(true);
      await attaching;
      expect(current.close).not.toHaveBeenCalled();
      expect(closed.sent).toEqual([]);
      expect(closed.listenerCount("message")).toBe(0);
      current.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: 120, rows: 40 }), false);
      await vi.waitFor(() => expect(current.sent).toContain(JSON.stringify({ type: "resized", sequence: 1, cols: 120, rows: 40 })));
    } finally { await f.sessions.close(f.task.id); }
  });

  it("moves geometry to the newest opted-in observer without terminating the Session", async () => {
    const f = await resizeFixture(), first = new FakeSocket(), next = new FakeSocket();
    for (const s of [first, next]) await f.sessions.attach(f.task.id, oauthUser(1, "alice"), s, { terminalProtocol: "ci-agent-terminal.v2", terminalResize: true });
    expect(first.close).toHaveBeenCalledWith(1000, "Terminal geometry moved to another attachment");
    expect(f.process.terminate).not.toHaveBeenCalled();
    first.emit("message", JSON.stringify({ type: "input", data: "buffered old observer input" }), false);
    expect(f.process.write).not.toHaveBeenCalled();
    next.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: 120, rows: 40 }), false);
    await new Promise(resolve => setImmediate(resolve));
    expect(JSON.parse(next.sent.at(-1)!)).toEqual({ type: "resized", sequence: 1, cols: 120, rows: 40 });
    await f.sessions.close(f.task.id);
  });

  it.each(["closed", "readback", "pending-input", "bounds"])("does not acknowledge %s resize and preserves the native process", async scenario => {
    const f = await resizeFixture(), socket = new FakeSocket();
    await f.sessions.attach(f.task.id, oauthUser(1, "alice"), socket, { terminalProtocol: "ci-agent-terminal.v2", terminalResize: true });
    if (scenario === "closed") await f.store.closeSession(f.task.id);
    if (scenario === "readback") f.process.resize.mockResolvedValueOnce({ cols: 120, rows: 40 });
    if (scenario === "pending-input") f.process.resize.mockImplementationOnce(() => new Promise(() => {}));
    socket.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: scenario === "bounds" ? 501 : 189, rows: 64 }), false);
    if (scenario === "pending-input") socket.emit("message", JSON.stringify({ type: "input", data: "typed before ACK" }), false);
    await new Promise(resolve => setImmediate(resolve));
    expect(socket.sent.map(s => JSON.parse(s).type)).not.toContain("resized"); expect(socket.close).toHaveBeenCalled();
    expect(f.process.terminate).not.toHaveBeenCalled(); expect(f.process.write).not.toHaveBeenCalled(); await f.sessions.close(f.task.id);
  });

  it("does not send a resize ACK to an observer disconnected during exact readback", async () => {
    const f = await resizeFixture(), socket = new FakeSocket(); let release!: () => void;
    f.process.resize.mockImplementationOnce(async (cols, rows, authorize) => {
      await authorize?.(); await new Promise<void>(resolve => { release = resolve; }); return { cols, rows };
    });
    await f.sessions.attach(f.task.id, oauthUser(1, "alice"), socket, { terminalProtocol: "ci-agent-terminal.v2", terminalResize: true });
    socket.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: 189, rows: 64 }), false);
    await new Promise(resolve => setImmediate(resolve)); socket.emit("close"); release();
    await new Promise(resolve => setImmediate(resolve));
    expect(socket.sent.map(s => JSON.parse(s).type)).not.toContain("resized"); expect(f.process.terminate).not.toHaveBeenCalled();
    await f.sessions.close(f.task.id);
  });

  it("keeps unsupported images on the original protocol despite explicit resize preference", async () => {
    const f = await resizeFixture(false), socket = new FakeSocket();
    await f.sessions.attach(f.task.id, oauthUser(1, "alice"), socket, { terminalProtocol: "ci-agent-terminal.v1", terminalResize: true });
    expect(JSON.parse(socket.sent[0]!)).toEqual({ type: "ready" });
    socket.emit("message", "legacy text", false); expect(f.process.write).toHaveBeenCalledWith("legacy text"); await f.sessions.close(f.task.id);
  });

  it.each([undefined, { cols: 100, rows: 30 }])(
    "attaches the same AX session in fixed v2 mode after a failed resize probe (confirmed size: %j)", async size => {
      const f = await resizeFixture(), negotiated = new FakeSocket(), socket = new FakeSocket();
      const owner = oauthUser(1, "alice");
      Object.assign(f.process, { readFixedTerminalSize: () => size });
      f.process.prepareTerminalResize.mockRejectedValueOnce(new Error("read-only resize probe failed"));
      await expect(f.sessions.attach(f.task.id, owner, negotiated, { terminalProtocol: "ci-agent-terminal.v2", terminalResize: true }))
        .rejects.toThrow("read-only resize probe failed");
      expect(negotiated.sent).toEqual([]);
      await f.sessions.attach(f.task.id, owner, socket, { terminalProtocol: "ci-agent-terminal.v2" });
      expect(f.process.prepareTerminalResize).toHaveBeenCalledOnce();
      expect(JSON.parse(socket.sent[0]!)).toEqual({ type: "ready", ...(size ? { size } : {}) });
      socket.emit("message", JSON.stringify({ type: "input", data: "typed" }), false);
      expect(f.process.write).toHaveBeenCalledWith("typed");
      await f.sessions.close(f.task.id);
    },
  );

  it.each(["allowed", "revoked", "closed", "pending"] as const)(
    "uses the full fixed input gate after verified no-tty preparation (%s)", async scenario => {
      const f = await resizeFixture("verified-no-tty"), socket = new FakeSocket();
      try {
        const owner = oauthUser(1, "alice");
        const authorization = vi.fn(async () => {
          if (scenario === "closed") await f.store.closeSession(f.task.id);
          return scenario !== "revoked";
        });
        f.sessions.setAuthorizationValidator(authorization);
        const readFixedTerminalSize = vi.fn(() => {
          if (scenario === "pending") throw new Error("unconfirmed input");
          return undefined;
        });
        Object.assign(f.process, { readFixedTerminalSize });
        await f.sessions.attach(f.task.id, owner, socket, {
          terminalProtocol: "ci-agent-terminal.v2", terminalResize: true, allowFixedFallback: true,
        });
        expect(f.process.prepareTerminalResize).toHaveBeenCalledOnce();
        expect(authorization).toHaveBeenCalledOnce();
        expect(f.process.resize).not.toHaveBeenCalled();
        if (scenario === "allowed") {
          expect(readFixedTerminalSize).toHaveBeenCalledOnce();
          expect(socket.sent).toEqual([JSON.stringify({ type: "ready" })]);
          socket.emit("message", JSON.stringify({ type: "input", data: "typed" }), false);
          expect(f.process.write).toHaveBeenCalledWith("typed");
          f.process.prepareTerminalResize.mockResolvedValueOnce(true);
          const resizeOwner = new FakeSocket();
          await f.sessions.attach(f.task.id, owner, resizeOwner, { terminalProtocol: "ci-agent-terminal.v2", terminalResize: true });
          resizeOwner.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: 100, rows: 30 }), false);
          expect(socket.close).toHaveBeenCalledWith(1000, "Terminal size changed in another connection");
          await new Promise<void>(resolve => setImmediate(resolve));
        } else {
          expect(socket.sent).toEqual([]);
          expect(socket.close).toHaveBeenCalled();
          socket.emit("message", JSON.stringify({ type: "input", data: "stale input" }), false);
          expect(f.process.write).not.toHaveBeenCalled();
        }
      } finally {
        await f.sessions.close(f.task.id);
      }
    },
  );

  it("fences a fixed AX observer before another connection changes the dimensions", async () => {
    const f = await resizeFixture(), fixed = new FakeSocket(), negotiated = new FakeSocket(), raw = new FakeSocket();
    try {
      const owner = oauthUser(1, "alice");
      await f.sessions.attach(f.task.id, owner, fixed, { terminalProtocol: "ci-agent-terminal.v2" });
      await f.sessions.attach(f.task.id, owner, raw);
      await f.sessions.attach(f.task.id, owner, negotiated, { terminalProtocol: "ci-agent-terminal.v2", terminalResize: true });
      expect(fixed.close).not.toHaveBeenCalled();

      negotiated.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: 100, rows: 30 }), false);
      expect(fixed.close).toHaveBeenCalledWith(1000, "Terminal size changed in another connection");
      expect(raw.close).not.toHaveBeenCalled();
      fixed.emit("message", JSON.stringify({ type: "input", data: "stale input" }), false);
      expect(f.process.write).not.toHaveBeenCalled();

      await new Promise<void>(resolve => setImmediate(resolve));
      expect(JSON.parse(negotiated.sent.at(-1)!)).toEqual({ type: "resized", sequence: 1, cols: 100, rows: 30 });
      f.process.emit("data", "resized output");
      expect(raw.sent.at(-1)).toBe("resized output");
      expect(fixed.sent).toEqual([JSON.stringify({ type: "ready" })]);
    } finally {
      await f.sessions.close(f.task.id);
    }
  });

  it("does not send fixed v2 ready or accept input while the same AX process has an unconfirmed resize", async () => {
    const store = new InMemoryStore(), task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const guest: AxInteractiveGuest = {
      followProcess: async () => new Promise(() => {}),
      writeProcessInput: vi.fn(async () => undefined),
      stopProcess: async () => ({ processId: "fixed-test", state: "PROCESS_STATE_EXITED", exitCode: 0 }),
    };
    const dispatched = createDeferred<void>();
    const resize = createDeferred<{ cols: number; rows: number }>();
    const process = new AxInteractiveProcess(guest, { name: "fixed-test", atespace: "test" }, "fixed-test", {
      followTimeoutMs: 1000,
      prepareTerminalResize: async () => true,
      resize: async () => { dispatched.resolve(); return resize.promise; },
    });
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: async () => ({ process, redactor: createSecretRedactor([]) }) });
    await sessions.open(task);
    try {
      const negotiated = new FakeSocket(), fixed = new FakeSocket();
      const owner = oauthUser(1, "alice");
      await sessions.attach(task.id, owner, negotiated, { terminalProtocol: "ci-agent-terminal.v2", terminalResize: true });
      expect(JSON.parse(negotiated.sent[0]!)).toEqual({ type: "ready", resize: true });
      negotiated.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: 100, rows: 30 }), false);
      await dispatched.promise;

      await sessions.attach(task.id, owner, fixed, { terminalProtocol: "ci-agent-terminal.v2" });
      expect(fixed.close).toHaveBeenCalledWith(1011, "Session input is closed or unconfirmed; reconnect");
      expect(fixed.sent).toEqual([]);
      fixed.emit("message", JSON.stringify({ type: "input", data: "must not be written" }), false);
      expect(guest.writeProcessInput).not.toHaveBeenCalled();
    } finally {
      resize.resolve({ cols: 100, rows: 30 });
      await new Promise<void>(resolve => setImmediate(resolve));
      await sessions.close(task.id);
    }
  });

  it("routes an OAuth AX attach with no local workspace to the user session adapter", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), workspacePath: undefined,
      triggerActor: { gitlabUserId: 99, username: "earlier-author", name: "Earlier" } });
    const before = await store.getTask(task.id);
    const process = new FakeInteractiveProcess();
    const adapter: InteractiveSessionRuntime = { start: vi.fn<InteractiveSessionRuntime["start"]>(async input => {
      expect(input.task.triggerActor?.gitlabUserId).toBe(1);
      expect(input.user.accessToken).toBe("alice-token");
      expect(input.task.workspacePath).toBeUndefined();
      return { process, redactor: createSecretRedactor(["synthetic-alice-access-token"]), logsPersisted: true };
    }) };
    const runner = { startInteractive: vi.fn() } as unknown as DockerAgentRunner;
    const workspace = { configureLocalGitIdentity: vi.fn() };
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, runner,
      workspace, undefined, undefined, undefined, adapter);
    await sessions.open(task);
    const socket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), socket);
    expect(adapter.start).toHaveBeenCalledTimes(1);
    expect(runner.startInteractive).not.toHaveBeenCalled();
    expect(workspace.configureLocalGitIdentity).not.toHaveBeenCalled();
    process.emit("data", "private synthetic-alice-access-token");
    expect(socket.sent.join("\n")).not.toContain("synthetic-alice-access-token");
    expect((await store.getLogs(task.id)).filter(log => log.stream === "stdout")).toEqual([]);
    expect(await store.getTask(task.id)).toEqual(before);
    await sessions.close(task.id);
    expect(process.terminate).toHaveBeenCalledTimes(1);
  });

  it("refuses an AX OAuth attach without its adapter instead of falling through to Docker", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn() } as unknown as DockerAgentRunner;
    const workspace = { configureLocalGitIdentity: vi.fn() };
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, runner, workspace);
    await sessions.open(task);
    const socket = new FakeSocket();
    await expect(sessions.attach(task.id, oauthUser(1, "alice"), socket)).rejects.toThrow("AX OAuth session adapter is unavailable");
    expect(runner.startInteractive).not.toHaveBeenCalled();
    expect(workspace.configureLocalGitIdentity).not.toHaveBeenCalled();
    await sessions.close(task.id);
  });

  it.each(["ci-agent-terminal.v1", "ci-agent-terminal.v2"] as const)("sends %s ready only after startup, authorization and input binding, before replaying the trust prompt", async terminalProtocol => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const process = new FakeInteractiveProcess(), starting = createDeferred<void>(), release = createDeferred<void>();
    const trust = "\u001b[2JFolder access: 1. Trust and continue";
    Object.assign(process, { resumeOutput: () => process.emit("data", trust) });
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async () => {
      starting.resolve(); await release.promise; return { process, redactor: createSecretRedactor([]) };
    });
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    await sessions.open(task);
    const socket = new FakeSocket();
    socket.send.mockImplementation(data => {
      socket.sent.push(data);
      if (JSON.parse(data).type === "ready") expect(socket.listenerCount("message")).toBe(1);
    });
    const attached = sessions.attach(task.id, oauthUser(1, "alice"), socket, { terminalProtocol });
    await starting.promise;
    socket.emit("message", JSON.stringify({ type: "wheel", data: "\u001b[A" }));
    expect(socket.sent).toEqual([]);
    expect(process.write).not.toHaveBeenCalled();
    release.resolve(); await attached;
    expect(socket.sent.map(data => JSON.parse(data))).toEqual([{ type: "ready" }, { type: "data", data: trust }]);
    expect(process.write).not.toHaveBeenCalled();
    socket.emit("message", terminalProtocol === "ci-agent-terminal.v2"
      ? JSON.stringify({ type: "input", data: '{"type":"ready"}\r' }) : '{"type":"ready"}\r');
    expect(process.write).toHaveBeenCalledWith('{"type":"ready"}\r');
    await sessions.close(task.id);
  });

  it("delays OAuth session startup, binds the first user, and starts an isolated user-token container", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);

    const opened = await sessions.open(task);
    expect(opened.webUrl).not.toContain("token=");
    expect(runner.startInteractive).not.toHaveBeenCalled();

    const aliceSocket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), aliceSocket);
    const options = (runner.startInteractive as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(options).toEqual(expect.objectContaining({
      workspaceHostPath: "/tmp/ci-agent/group/project/mr-45",
      env: expect.not.objectContaining({ GITLAB_TOKEN: expect.anything(), GITLAB_FE_PR_TOKEN: expect.anything() }),
      secretEnv: { GITLAB_TOKEN: "alice-token" },
    }));
    expect(options).not.toHaveProperty("containerName");
    await expect(store.getSession(task.id)).resolves.toMatchObject({ gitlabUserId: 1, gitlabUsername: "alice" });

    const bobSocket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(2, "bob"), bobSocket);
    expect(bobSocket.close).toHaveBeenCalledWith(4403, "Session belongs to another GitLab user");
    expect(runner.startInteractive).toHaveBeenCalledTimes(1);
    await sessions.close(task.id);
  });

  it("cancels and waits for an OAuth session start before closing and releasing its workspace", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner) as SessionManager & SessionRuntime;
    const validationStarted = createDeferred<void>();
    const validation = createDeferred<Awaited<ReturnType<InMemoryStore["getSession"]>>>();
    const getSession = store.getSession.bind(store);
    await sessions.open(task);
    // Counting starts after open(): the open path's own session reads are not
    // part of the attach-time validation this test stalls.
    let getSessionCalls = 0;
    vi.spyOn(store, "getSession").mockImplementation(async (taskId) => {
      getSessionCalls += 1;
      if (getSessionCalls === 2) {
        validationStarted.resolve();
        return validation.promise;
      }
      return getSession(taskId);
    });

    const socket = new FakeSocket();
    const attaching = sessions.attach(task.id, oauthUser(1, "alice"), socket);
    const attachResult = expect(attaching).rejects.toThrow("Session startup cancelled");
    await validationStarted.promise;
    const staleOpenSession = await getSession(task.id);
    let closeFinished = false;
    const closing = sessions.close(task.id).then(() => {
      closeFinished = true;
    });

    await vi.waitFor(async () => {
      expect((await getSession(task.id))?.status).toBe("CLOSED");
    });
    expect(closeFinished).toBe(false);
    expect(runner.startInteractive).not.toHaveBeenCalled();

    validation.resolve(staleOpenSession);
    await attachResult;
    await closing;

    expect(socket.listenerCount("message")).toBe(0);
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    expect(sessions.hasPendingProcess(task.id)).toBe(false);

    await sessions.open(task);
    await sessions.attach(task.id, oauthUser(2, "bob"), new FakeSocket());
    expect(runner.startInteractive).toHaveBeenCalledTimes(1);
    await sessions.close(task.id);
  });

  it("cancels an OAuth session start when the session expires", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner) as SessionManager & SessionRuntime;
    const validationStarted = createDeferred<void>();
    const validation = createDeferred<Awaited<ReturnType<InMemoryStore["getSession"]>>>();
    const getSession = store.getSession.bind(store);
    await sessions.open(task);
    // Counting starts after open(): the open path's own session reads are not
    // part of the attach-time validation this test stalls.
    let getSessionCalls = 0;
    vi.spyOn(store, "getSession").mockImplementation(async (taskId) => {
      getSessionCalls += 1;
      if (getSessionCalls === 2) {
        validationStarted.resolve();
        return validation.promise;
      }
      return getSession(taskId);
    });

    const socket = new FakeSocket();
    const attaching = sessions.attach(task.id, oauthUser(1, "alice"), socket);
    const attachResult = expect(attaching).rejects.toThrow("Session startup cancelled");
    await validationStarted.promise;
    const staleOpenSession = await getSession(task.id);
    const expiring = sessions.closeExpired(new Date(Date.now() + 3 * 60 * 60_000));

    await vi.waitFor(async () => {
      expect((await getSession(task.id))?.status).toBe("CLOSED");
    });
    validation.resolve(staleOpenSession);

    await attachResult;
    await expect(expiring).resolves.toEqual([task.id]);
    expect(runner.startInteractive).not.toHaveBeenCalled();
    expect(socket.listenerCount("message")).toBe(0);
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    expect(sessions.hasPendingProcess(task.id)).toBe(false);
  });

  it("does not tear down a replacement process when the previous expiry commit returns late", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const oldProcess = new FakeInteractiveProcess();
    const replacementProcess = new FakeInteractiveProcess();
    const runner = {
      startInteractive: vi.fn().mockResolvedValueOnce(oldProcess).mockResolvedValueOnce(replacementProcess),
    } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createConfig(), runner);
    await sessions.open(task);
    const original = (await store.getSession(task.id))!;
    const committed = createDeferred<void>();
    const resume = createDeferred<void>();
    const expire = store.closeExpiredOpenSessions.bind(store);
    vi.spyOn(store, "closeExpiredOpenSessions").mockImplementationOnce(async (...args) => {
      const expired = await expire(...args);
      committed.resolve();
      await resume.promise;
      return expired;
    });
    const sweeping = sessions.closeExpired(new Date(Date.parse(original.expiresAt) + 1));
    try {
      await committed.promise;
      await sessions.close(task.id);
      expect(oldProcess.terminate).toHaveBeenCalledOnce();
      await sessions.open(task);
      const replacement = (await store.getSession(task.id))!;
      expect(replacement.id).toBe(original.id);
      expect(Date.parse(replacement.createdAt)).toBeGreaterThan(Date.parse(original.createdAt));
      resume.resolve();
      await expect(sweeping).resolves.toEqual([task.id]);
      expect(replacementProcess.terminate).not.toHaveBeenCalled();
      expect(sessions.hasActiveProcess(task.id)).toBe(true);
      expect(await store.getSession(task.id)).toEqual(replacement);
      const expiryEvents = (await store.listAuditEvents({ taskId: task.id, actions: ["session_close"] }))
        .filter(event => event.result === "expired");
      expect(expiryEvents).toEqual([expect.objectContaining({ detail: JSON.stringify({
        sessionId: original.id, openedAt: original.createdAt, expiresAt: original.expiresAt, via: "sweep",
      }) })]);
    } finally {
      resume.resolve();
      await sweeping;
      await sessions.close(task.id);
    }
  });

  it("stops the exact Docker opening at its deadline even if the expiry audit cannot commit", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess(), replacementProcess = new FakeInteractiveProcess();
    const stopped = createDeferred<void>();
    process.terminate.mockImplementationOnce(async () => { await stopped.promise; process.emit("close"); });
    const runner = { startInteractive: vi.fn().mockResolvedValueOnce(process).mockResolvedValueOnce(replacementProcess) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createConfig(), runner);
    const expiry = vi.spyOn(store, "closeExpiredOpenSessions").mockRejectedValue(new Error("audit unavailable"));
    try {
      const opened = await sessions.open(task);
      const original = (await store.getSession(task.id))!;
      const socket = new FakeSocket();
      await sessions.attach(task.id, opened.token, socket);
      await vi.advanceTimersByTimeAsync(Date.parse(original.expiresAt) - Date.now() - 1);
      socket.emit("message", "allowed\n");
      expect(process.write).toHaveBeenCalledWith("allowed\n");
      expect(process.terminate).not.toHaveBeenCalled();
      expect(socket.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(process.terminate).toHaveBeenCalledOnce();
      socket.emit("message", "past deadline\n");
      expect(process.write).toHaveBeenCalledOnce();
      expect(socket.close).toHaveBeenCalledWith(4401, "Session token expired");

      stopped.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions.hasActiveProcess(task.id)).toBe(false);
      expect((await store.getSession(task.id))?.status).toBe("OPEN");
      expect(await store.listAuditEvents({ taskId: task.id, actions: ["session_close"] })).toEqual([]);
      expiry.mockRestore();
      await expect(sessions.closeExpired()).resolves.toEqual([task.id]);
      expect(await store.listAuditEvents({ taskId: task.id, actions: ["session_close"] })).toEqual([
        expect.objectContaining({ result: "expired", detail: JSON.stringify({
          sessionId: original.id, openedAt: original.createdAt, expiresAt: original.expiresAt, via: "sweep",
        }) }),
      ]);
      await sessions.open(task);
      process.emit("close");
      expect(replacementProcess.terminate).not.toHaveBeenCalled();
      expect((await store.getSession(task.id))?.status).toBe("OPEN");
    } finally {
      stopped.resolve();
      expiry.mockRestore();
      await sessions.close(task.id);
      vi.useRealTimers();
    }
  });

  it.each(["docker", "ax"] as const)("records the exact %s Session when its own timer reaches the deadline", async backend => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(async () => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: backend }, runner,
      undefined, undefined, undefined, undefined, backend === "ax"
        ? { start: async () => ({ process, redactor: createSecretRedactor([]) }) }
        : undefined);
    try {
      await sessions.open(task);
      const original = (await store.getSession(task.id))!;
      const user = { ...oauthUser(1, "alice"), accessTokenExpiresAt: new Date(Date.parse(original.expiresAt) + 60_000).toISOString() };
      await sessions.attach(task.id, user, new FakeSocket());
      await vi.advanceTimersByTimeAsync(Date.parse(original.expiresAt) - Date.now());
      expect(process.terminate).toHaveBeenCalledOnce();
      const audit = await store.listAuditEvents({ taskId: task.id, actions: ["session_close"] });
      expect(audit).toEqual([expect.objectContaining({ result: "expired", detail: JSON.stringify({
        sessionId: original.id, openedAt: original.createdAt, expiresAt: original.expiresAt, via: "timer",
      }) })]);
      await expect(sessions.closeExpired()).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an AX scoped-model Session attached through OAuth refresh and closes the exact opening on revocation", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const start = vi.fn(async () => ({ process, redactor: createSecretRedactor([]), renewableOAuth: true as const }));
    const runner = { startInteractive: vi.fn() } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, runner,
      undefined, undefined, undefined, undefined, { start });
    const renewedDeadline = new Date(Date.now() + 90_000).toISOString();
    const authorize = vi.fn(async (): Promise<string | false> => false).mockResolvedValueOnce(renewedDeadline);
    sessions.setAuthorizationValidator(authorize);
    try {
      const originalDeadline = new Date(Date.now() + 40_000).toISOString();
      const owner = { ...oauthUser(1, "alice"), accessTokenExpiresAt: originalDeadline };
      await sessions.open(task);
      const original = (await store.getSession(task.id))!;
      const socket = new FakeSocket();
      await sessions.attach(task.id, owner, socket);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await store.getSession(task.id)).toMatchObject({ id: original.id, status: "OPEN" });
      expect(authorize).toHaveBeenCalledWith(owner.id, task.project.id);
      expect(start).toHaveBeenCalledOnce();
      socket.emit("message", "input after refresh");
      expect(process.write).toHaveBeenCalledWith("input after refresh");
      expect(process.terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await store.getSession(task.id)).toMatchObject({ id: original.id, status: "CLOSED" });
      expect(process.terminate).toHaveBeenCalledOnce();
    } finally {
      await sessions.close(task.id);
      vi.useRealTimers();
    }
  });

  it("uses one Docker launch prompt for concurrent attaches and reconnects", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    await store.updateProjectSettings(task.project.id, { projectPrompt: "Original Docker project guidance." }, 1);
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);

    await sessions.open(task);
    await Promise.all([
      sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket()),
      sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket()),
    ]);

    expect(runner.startInteractive).toHaveBeenCalledWith(expect.objectContaining({ env: expect.objectContaining({
      [SESSION_PROJECT_INSTRUCTIONS_ENV]: expect.stringContaining("Original Docker project guidance."),
    }) }));
    await store.updateProjectSettings(task.project.id, { projectPrompt: "Updated Docker project guidance." }, 1);
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());
    expect(runner.startInteractive).toHaveBeenCalledTimes(1);
    expect(process.write).not.toHaveBeenCalled();
    await sessions.close(task.id);
  });

  it("keeps the workspace leased until asynchronous process cleanup finishes", async () => {
    const store = new InMemoryStore();
    const workspacePath = "/tmp/ci-agent/quarantined-workspace";
    const firstTask = await store.createTask({ ...createReviewInput(), workspacePath });
    const secondTask = await store.createTask({
      ...createReviewInput(),
      workspacePath,
      mergeRequest: { ...createReviewInput().mergeRequest, iid: 46 },
    });
    const firstProcess = new DeferredInteractiveProcess();
    const secondProcess = new FakeInteractiveProcess();
    const runner = {
      startInteractive: vi.fn()
        .mockReturnValueOnce(firstProcess)
        .mockReturnValueOnce(secondProcess),
    } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);

    await sessions.open(firstTask);
    await sessions.attach(firstTask.id, oauthUser(1, "alice"), new FakeSocket());
    const closing = sessions.close(firstTask.id);
    await vi.waitFor(() => expect(firstProcess.terminate).toHaveBeenCalledTimes(1));

    await sessions.open(secondTask);
    await expect(
      sessions.attach(secondTask.id, oauthUser(2, "bob"), new FakeSocket()),
    ).rejects.toThrow("Session workspace is busy");

    firstProcess.finish();
    await closing;
    await sessions.attach(secondTask.id, oauthUser(2, "bob"), new FakeSocket());
    expect(runner.startInteractive).toHaveBeenCalledTimes(2);
    await sessions.close(secondTask.id);
  });

  it("quarantines the workspace when interactive container cleanup fails", async () => {
    const store = new InMemoryStore();
    const workspacePath = "/tmp/ci-agent/cleanup-failed-workspace";
    const firstTask = await store.createTask({ ...createReviewInput(), workspacePath });
    const secondTask = await store.createTask({
      ...createReviewInput(),
      workspacePath,
      mergeRequest: { ...createReviewInput().mergeRequest, iid: 46 },
    });
    const runner = {
      startInteractive: vi.fn()
        .mockReturnValueOnce(new CleanupFailingInteractiveProcess())
        .mockReturnValueOnce(new FakeInteractiveProcess()),
    } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);

    await sessions.open(firstTask);
    await sessions.attach(firstTask.id, oauthUser(1, "alice"), new FakeSocket());
    await sessions.close(firstTask.id);
    expect(sessions.hasActiveProcess(firstTask.id)).toBe(false);
    await expect(store.getSession(firstTask.id)).resolves.toMatchObject({ status: "CLOSED" });

    await sessions.open(secondTask);
    await expect(sessions.attach(secondTask.id, oauthUser(2, "bob"), new FakeSocket()))
      .rejects.toThrow("Session workspace is busy");
    expect(runner.startInteractive).toHaveBeenCalledTimes(1);
  });

  it("fails closed when periodic user project authorization cannot be revalidated", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);
    const socket = new FakeSocket();
    sessions.setAuthorizationValidator(vi.fn(async () => false));

    await sessions.open(task);
    await sessions.attach(task.id, oauthUser(1, "alice"), socket);
    await sessions.revalidateAuthorizations();

    expect(socket.close).toHaveBeenCalledWith(4403, "Session authorization revoked");
    expect(process.terminate).toHaveBeenCalledTimes(1);
    await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
  });

  it("closes only the logging-out user's active sessions", async () => {
    const store = new InMemoryStore();
    const aliceTask = await store.createTask(createReviewInput());
    const bobTask = await store.createTask({
      ...createReviewInput(),
      workspacePath: "/tmp/ci-agent/group/project/mr-46",
      mergeRequest: { ...createReviewInput().mergeRequest, iid: 46 },
    });
    const aliceProcess = new FakeInteractiveProcess();
    const bobProcess = new FakeInteractiveProcess();
    const runner = {
      startInteractive: vi.fn()
        .mockReturnValueOnce(aliceProcess)
        .mockReturnValueOnce(bobProcess),
    } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);
    const aliceSocket = new FakeSocket();
    const bobSocket = new FakeSocket();

    await sessions.open(aliceTask);
    await sessions.open(bobTask);
    await sessions.attach(aliceTask.id, oauthUser(1, "alice"), aliceSocket);
    await sessions.attach(bobTask.id, oauthUser(2, "bob"), bobSocket);
    await sessions.closeUserSessions(1);

    expect(aliceSocket.close).toHaveBeenCalledWith(4403, "Session authorization revoked");
    expect(aliceProcess.terminate).toHaveBeenCalledTimes(1);
    expect(bobSocket.close).not.toHaveBeenCalled();
    expect(bobProcess.terminate).not.toHaveBeenCalled();
    await expect(store.getSession(bobTask.id)).resolves.toMatchObject({ status: "OPEN" });
    await sessions.close(bobTask.id);
  });

  it("issues a short-lived CLI token that can be consumed only once", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), { startInteractive: vi.fn() } as unknown as DockerAgentRunner);
    await sessions.open(task);

    const details = await sessions.createCliToken(task.id, oauthUser(1, "alice"));
    const token = details?.cliCommand.match(/^CI_AGENT_SESSION_TOKEN='([^']+)' ci-agent attach /)?.[1];
    expect(token).toBeTruthy();
    await expect(sessions.consumeCliToken(task.id, token!)).resolves.toBe(1);
    await expect(sessions.consumeCliToken(task.id, token!)).resolves.toBeUndefined();
  });

  it("mounts artifacts for an OAuth session even when the task has a retained container", async () => {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-session-oauth-"));
    try {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const capsDir = path.join(artifactRoot, "private-task-caps", task.id);
      await mkdir(capsDir, { recursive: true });
      await writeFile(path.join(capsDir, "agent-capabilities.json"), JSON.stringify({
        artifact_workspace: {
          version: "1",
          root: "/run/ci-agent/artifact-blobs",
          pins: [{
            kind: "design-source",
            format: "sketch",
            sourceId: "design-main",
            pin: {
              hash: `sha256:${"f".repeat(64)}`,
              path: `/run/ci-agent/artifact-blobs/sha256-${"f".repeat(64)}.sketch`,
              downloadPath: `/api/artifacts/v1/blobs/sha256-${"f".repeat(64)}`,
            },
            stale: false,
          }],
        },
      }));
      const process = new FakeInteractiveProcess();
      const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
      const sessions = createEnforceSessionManager(
        store,
        { ...createOAuthConfig(), artifactRoot },
        runner,
      );

      await sessions.open(task);
      await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());

      const options = (runner.startInteractive as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      // The OAuth path starts a fresh container (no containerName), so omitting
      // the mounts would give the agent a manifest it cannot open.
      expect(options).not.toHaveProperty("containerName");
      expect(options.env.AGENT_CAPABILITIES_FILE).toBe(
        `/run/ci-agent/artifact-caps/${task.id}/agent-capabilities.json`,
      );
      expect(options.volumeMounts).toEqual(expect.arrayContaining([
        {
          source: `${artifactRoot}/private-task-caps`,
          destination: "/run/ci-agent/artifact-caps",
        },
        {
          source: `${artifactRoot}/blobs`,
          destination: "/run/ci-agent/artifact-blobs",
        },
      ]));
      await sessions.close(task.id);
    } finally {
      await rm(artifactRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("mounts only the session task's agent credential dir under enforce", async () => {
    const store = new InMemoryStore();
    // The task selects Claude even though Codex is the deployment default.
    const task = await store.createTask({ ...createReviewInput(), agent: "claude" });
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(
      store,
      {
        ...createOAuthConfig(),
        defaultAgent: "codex",
        credentialsRootHost: "/host/credentials",
        codexHome: "/run/secrets/codex-home",
        codexHomeHost: "/host/codex-home",
        claudeConfigDir: "/run/secrets/claude",
        claudeConfigHost: "/host/claude-home",
        opencodeConfigDir: "/run/secrets/opencode",
        opencodeConfigHost: "/host/opencode-home",
      },
      runner,
    );

    await sessions.open(task);
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());

    const options = (runner.startInteractive as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(options.volumeMounts).toContainEqual({
      source: `/host/credentials/${enforceCredentialId("claude")}`,
      destination: "/run/secrets/claude",
      readOnly: false,
    });
    expect(options.volumeMounts).not.toContainEqual(
      expect.objectContaining({ destination: "/run/secrets/codex-home" }),
    );
    expect(options.volumeMounts).not.toContainEqual(
      expect.objectContaining({ destination: "/run/secrets/opencode" }),
    );
    await sessions.close(task.id);
  });

  it.each(["COMPLETED", "FAILED", "CANCELLED"] as const)("promotes only the scoped Codex rollout selected for WebTTY (%s)", async (status) => {
    const credentialsRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-session-credentials-"));
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "ci-agent-session-codex-home-"));
    try {
      const store = new InMemoryStore();
      const interrupted = status !== "COMPLETED";
      const task = await store.createTask({
        ...createReviewInput(),
        payload: { providerResolved: interrupted
          ? { actual: "default", nativeMethod: "oauth", credentialId: "credx" }
          : { actual: "custom", gateway: "codex-apikey", credentialId: "old-key" } },
        triggerActor: { gitlabUserId: 1, username: "alice" },
      });
      await store.updateTask(task.id, { status });
      if (interrupted) {
        await store.addLog(task.id, "stdout", '{"type":"thread.');
        await store.addLog(task.id, "stderr", "Codex diagnostic\n");
        await store.addLog(task.id, "stdout", 'started","thread_id":"credential-session"}\n');
      }
      const credential = await store.createCredential({
        id: "credx",
        agent: "codex",
        method: "oauth",
        label: "A",
        ownerGitlabUserId: 1,
        ownerUsername: "alice",
        storageDir: "credx",
      });
      await store.createCredentialBinding({
        credentialId: credential.id,
        runnerAgent: "codex",
        targetKind: "project",
        targetRef: String(task.project.id),
        boundByUserId: 1,
      });
      const cwd = `/work-123-mr-45`;
      const writeRollout = async (home: string, id: string, binding?: { taskId: string; headSha: string }) => {
        const dir = path.join(home, "sessions", "2026", "06", "18");
        await mkdir(dir, { recursive: true });
        const filePath = path.join(dir, `rollout-${id}.jsonl`);
        await writeFile(filePath, `${
          JSON.stringify({
            timestamp: "2026-06-18T00:00:00.000Z",
            type: "session_meta",
            payload: { id, cwd, originator: "codex_exec", source: "exec", ciAgent: binding && {
              ...binding, projectId: task.project.id, mergeRequestIid: 45,
              credentialId: credential.id, generation: task.generation,
            } },
          })
        }\n`, "utf8");
        return filePath;
      };
      const globalRollout = await writeRollout(codexHome, "global-session");
      const scopedHome = path.join(credentialsRoot, "credx");
      const credentialRollout = await writeRollout(scopedHome, "credential-session", interrupted ? undefined : { taskId: task.id, headSha: "sha-1" });
      const staleRollout = await writeRollout(scopedHome, "stale-session", interrupted ? undefined : { taskId: task.id, headSha: "old-head" });
      await utimes(credentialRollout, 1, 1);

      const process = new FakeInteractiveProcess();
      const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
      const config = ownCredentialSetup({
        ...createOAuthConfig(),
        codexHome,
        codexHomeHost: "/host/codex-home",
        credentialsRoot,
        credentialsRootHost: credentialsRoot,
      });
      const { resolveCredentialAttribution, credentialScopeGate } = enforceSessionGate(store, config);
      const sessions = createEnforceSessionManager(
        store,
        config,
        runner,
        undefined,
        resolveCredentialAttribution,
        credentialScopeGate,
      );

      await sessions.open((await store.getTask(task.id))!);
      await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());
      expect(runner.startInteractive).toHaveBeenCalledWith(expect.objectContaining({
        volumeMounts: expect.arrayContaining([
          expect.objectContaining({ source: path.join(credentialsRoot, "credx"), destination: codexHome }),
        ]),
      }));
      await sessions.close(task.id);

      const promoted = JSON.parse((await readFile(credentialRollout, "utf8")).split("\n")[0]!) as {
        payload: { originator: string; ciAgent: { taskId: string } };
      };
      expect(promoted.payload.originator).toBe("codex-tui");
      expect(promoted.payload.ciAgent.taskId).toBe(task.id);
      const promotionLogs = (await store.getLogs(task.id))
        .map((log) => log.message)
        .filter((message) => message.startsWith("Promoted Codex exec session"));
      expect(promotionLogs).toEqual(["Promoted Codex exec session for interactive resume"]);
      const untouched = JSON.parse((await readFile(globalRollout, "utf8")).split("\n")[0]!) as {
        payload: { originator: string };
      };
      expect(untouched.payload.originator).toBe("codex_exec");
      expect(await readFile(staleRollout, "utf8")).toContain('"originator":"codex_exec"');
    } finally {
      await rm(credentialsRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(codexHome, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("upgrades a pre-mount capabilities snapshot before injecting it into a session", async () => {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-session-artifact-"));
    try {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const hash = `sha256:${"d".repeat(64)}`;
      const capsDir = path.join(artifactRoot, "private-task-caps", task.id);
      await mkdir(capsDir, { recursive: true });
      // A session can be the first thing to touch a task after an upgrade.
      await writeFile(path.join(capsDir, "agent-capabilities.json"), JSON.stringify({
        artifact_workspace: {
          version: "1",
          root: "",
          pins: [{
            kind: "design-source",
            format: "sketch",
            sourceId: "design-main",
            pin: {
              hash,
              path: "",
              downloadPath: `/api/artifacts/v1/blobs/sha256-${"d".repeat(64)}`,
            },
            stale: false,
          }],
        },
      }));
      const process = new FakeInteractiveProcess();
      const runner = {
        startInteractive: vi.fn(() => process),
      } as unknown as DockerAgentRunner;
      const sessions = createEnforceSessionManager(
        store,
        { ...createConfig(), artifactRoot },
        runner,
      );

      await sessions.open(task);

      const rewritten = JSON.parse(
        await readFile(path.join(capsDir, "agent-capabilities.json"), "utf8"),
      );
      expect(rewritten.artifact_workspace.pins[0].pin.hash).toBe(hash);
      expect(rewritten.artifact_workspace.pins[0].pin.path).toBe(
        `/run/ci-agent/artifact-blobs/sha256-${"d".repeat(64)}.sketch`,
      );
      const options = (runner.startInteractive as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(options.env.AGENT_CAPABILITIES_FILE).toBe(
        `/run/ci-agent/artifact-caps/${task.id}/agent-capabilities.json`,
      );
      process.emit("close");
    } finally {
      await rm(artifactRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("does not inject session capabilities that cannot be upgraded", async () => {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "ci-agent-session-bad-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "ci-agent-session-out-"));
    try {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const capsRoot = path.join(artifactRoot, "private-task-caps");
      await mkdir(capsRoot, { recursive: true });
      // Escapes ARTIFACT_ROOT, so the rewrite is refused for every UID.
      await symlink(outside, path.join(capsRoot, task.id));
      await writeFile(path.join(outside, "agent-capabilities.json"), JSON.stringify({
        artifact_workspace: {
          version: "1",
          root: "",
          pins: [{
            kind: "design-source",
            format: "sketch",
            sourceId: "design-main",
            pin: {
              hash: `sha256:${"e".repeat(64)}`,
              path: "",
              downloadPath: `/api/artifacts/v1/blobs/sha256-${"e".repeat(64)}`,
            },
            stale: false,
          }],
        },
      }));
      const process = new FakeInteractiveProcess();
      const runner = {
        startInteractive: vi.fn(() => process),
      } as unknown as DockerAgentRunner;
      const sessions = createEnforceSessionManager(
        store,
        { ...createConfig(), artifactRoot },
        runner,
      );

      await sessions.open(task);

      const options = (runner.startInteractive as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(options.env.AGENT_CAPABILITIES_FILE).toBeUndefined();
      process.emit("close");
    } finally {
      await rm(artifactRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(outside, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("retains attach details only while the process is live and clears them on expiry", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = {
      startInteractive: vi.fn(() => process),
      containerLaunch: vi.fn(async () => ({
        image: "runner:latest", agent: "codex", running: true,
        labels: { "ci-agent.credential-id": enforceCredentialId("codex") },
      })),
    } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createConfig(), runner) as SessionManager & SessionRuntime;

    const result = await sessions.open(task);

    expect(sessions.getAttachDetails(task.id)).toMatchObject({
      webUrl: result.webUrl,
      cliCommand: result.cliCommand,
    });
    expect(sessions.hasActiveProcess(task.id)).toBe(true);
    expect(runner.startInteractive).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: "ci-agent-mr-123-45",
        workspaceHostPath: "/tmp/ci-agent/group/project/mr-45",
        workspaceContainerPath: "/work-123-mr-45",
      }),
    );
    await expect(store.getSession(task.id)).resolves.toMatchObject({
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/group/project/mr-45",
    });

    const closed = await sessions.closeExpired(new Date(Date.now() + 3 * 60 * 60 * 1000));

    expect(closed).toEqual([task.id]);
    expect(process.terminate).toHaveBeenCalledTimes(1);
    expect(sessions.getAttachDetails(task.id)).toBeUndefined();
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
  });

  it.each([false, true])("closes a missing Docker executable attempt without a ready terminal (OAuth: %s)", async oauth => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = Object.assign(new FakeInteractiveProcess(), {
      waitForExecutable: async () => { throw new InteractiveExecutableUnavailableError(); },
    });
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, oauth ? createOAuthConfig() : createConfig(), runner);
    if (oauth) {
      await expect(sessions.open(task)).resolves.toMatchObject({ waitingForAttach: true });
      expect(runner.startInteractive).not.toHaveBeenCalled();
      const socket = new FakeSocket();
      await sessions.attach(task.id, oauthUser(1, "alice"), socket, { terminalProtocol: "ci-agent-terminal.v1" });
      expect(socket.close).toHaveBeenCalledWith(4410, "agent_executable_unavailable");
      expect(socket.sent).toEqual([]);
    } else {
      await expect(sessions.open(task)).rejects.toBeInstanceOf(InteractiveExecutableUnavailableError);
    }
    expect(process.terminate).toHaveBeenCalledOnce();
    expect(sessions.getAttachDetails(task.id)).toBeUndefined();
    await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
  });

  it("does not exec into a retained container built from a different agent's image", async () => {
    const store = new InMemoryStore();
    // `/session open --agent claude` on an MR whose retained container is the
    // Codex image: docker exec ignores the image we compute, so reusing the
    // container would run the session in an image that may lack `claude`.
    const task = await store.createTask({ ...createReviewInput(), agent: "claude" });
    const process = new FakeInteractiveProcess();
    const runner = {
      startInteractive: vi.fn(() => process),
      containerLaunch: vi.fn(async () => ({ image: "ci/codex-runner:1", agent: "codex", running: true })),
    } as unknown as DockerAgentRunner;
    const config = { ...createConfig(), runnerImages: { claude: "ci/claude-runner:2" }, runnerDockerNetwork: "fe-agent_default" };
    const sessions = createEnforceSessionManager(store, config, runner);

    await sessions.open(task);

    expect(runner.containerLaunch).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(runner.startInteractive).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "claude",
        runnerImage: "ci/claude-runner:2",
        containerName: undefined,
        // The fallback container must sit on the Compose network or a
        // Copilot-routed launch cannot resolve the provider proxy host.
        dockerNetwork: "fe-agent_default",
      }),
    );
    await expect(store.getLogs(task.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining("Starting an ephemeral session container") }),
    ]));

    // Shared image but the container's entrypoint ran for codex: RTK/CodeGraph
    // were set up for the wrong agent, so it is still not reusable for claude.
    await sessions.closeExpired(new Date(Date.now() + 3 * 60 * 60 * 1000));
    const sharedImage = await store.createTask({ ...createReviewInput(), agent: "claude" });
    const sharedRunner = {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", agent: "codex", running: true })),
    } as unknown as DockerAgentRunner;
    const sharedSessions = createEnforceSessionManager(store, createConfig(), sharedRunner);
    await sharedSessions.open(sharedImage);
    expect(sharedRunner.startInteractive).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "claude", containerName: undefined }),
    );

    // A container the daemon no longer knows about cannot be exec'd into either.
    await sharedSessions.closeExpired(new Date(Date.now() + 3 * 60 * 60 * 1000));
    const orphaned = await store.createTask({ ...createReviewInput(), agent: "codex" });
    const orphanRunner = {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
      containerLaunch: vi.fn(async () => undefined),
    } as unknown as DockerAgentRunner;
    const orphanSessions = createEnforceSessionManager(store, createConfig(), orphanRunner);
    await orphanSessions.open(orphaned);
    expect(orphanRunner.startInteractive).toHaveBeenCalledWith(
      expect.objectContaining({ containerName: undefined }),
    );
    await expect(store.getLogs(orphaned.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining("no longer exists") }),
    ]));
    await orphanSessions.closeExpired(new Date(Date.now() + 3 * 60 * 60 * 1000));

    // Stopped (docker stop / host reboot, no restart policy): exec would fail
    // with "is not running", so treat it like a missing container.
    const stopped = await store.createTask({ ...createReviewInput(), agent: "codex" });
    const stoppedRunner = {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", agent: "codex", running: false })),
    } as unknown as DockerAgentRunner;
    const stoppedSessions = createEnforceSessionManager(store, createConfig(), stoppedRunner);
    await stoppedSessions.open(stopped);
    expect(stoppedRunner.startInteractive).toHaveBeenCalledWith(
      expect.objectContaining({ containerName: undefined }),
    );
    await expect(store.getLogs(stopped.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining("is not running") }),
    ]));
    await stoppedSessions.closeExpired(new Date(Date.now() + 3 * 60 * 60 * 1000));

    // Same tag, but the tag has moved to a newer image since the container was created.
    const staleTask = await store.createTask({ ...createReviewInput(), agent: "codex" });
    const staleRunner = {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", imageId: "sha256:old", agent: "codex", running: true })),
      imageId: vi.fn(async () => "sha256:new"),
    } as unknown as DockerAgentRunner;
    const staleSessions = createEnforceSessionManager(store, createConfig(), staleRunner);
    await staleSessions.open(staleTask);
    expect(staleRunner.imageId).toHaveBeenCalledWith("runner:latest");
    expect(staleRunner.startInteractive).toHaveBeenCalledWith(expect.objectContaining({ containerName: undefined }));
    await expect(store.getLogs(staleTask.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining("stale build") }),
    ]));
    await staleSessions.closeExpired(new Date(Date.now() + 3 * 60 * 60 * 1000));

    // Same image AND same agent → the retained container is the right place to exec into.
    const matching = await store.createTask({ ...createReviewInput(), agent: "codex" });
    await store.updateProjectSettings(matching.project.id, { projectPrompt: "Retained workspace project guidance." }, 1);
    const matchingRunner = {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
      containerLaunch: vi.fn(async () => ({
        image: "runner:latest", agent: "codex", running: true,
        labels: { "ci-agent.credential-id": enforceCredentialId("codex") },
      })),
    } as unknown as DockerAgentRunner;
    await createEnforceSessionManager(store, createConfig(), matchingRunner).open(matching);
    expect(matchingRunner.startInteractive).toHaveBeenCalledWith(
      expect.objectContaining({ containerName: "ci-agent-mr-123-45", env: expect.objectContaining({
        [SESSION_PROJECT_INSTRUCTIONS_ENV]: expect.stringContaining("Retained workspace project guidance."),
      }) }),
    );
  });

  it("configures retained workspace git identity before opening an interactive session", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      ...createReviewInput(),
      triggerActor: {
        username: "alice",
        name: "Alice Reviewer",
        email: "alice@example.test",
      },
    });
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit unavailable"));
    const process = new FakeInteractiveProcess();
    const runner = {
      startInteractive: vi.fn(() => process),
    } as unknown as DockerAgentRunner;
    const workspaceProvider = {
      configureLocalGitIdentity: vi.fn(async (_workspacePath: string) => undefined),
    };
    const sessions = createEnforceSessionManager(store, createConfig(), runner, workspaceProvider);

    await sessions.open(task);

    expect(workspaceProvider.configureLocalGitIdentity).toHaveBeenCalledWith(
      "/tmp/ci-agent/group/project/mr-45",
      expect.objectContaining({
        name: "Alice Reviewer",
        email: "alice@example.test",
        source: "trigger",
      }),
    );
    expect(workspaceProvider.configureLocalGitIdentity.mock.invocationCallOrder[0]).toBeLessThan(
      (runner.startInteractive as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    );
  });

  it("does not create a session or start an interactive process when git identity configuration fails", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
    } as unknown as DockerAgentRunner;
    const workspaceProvider = {
      configureLocalGitIdentity: vi.fn(async () => {
        throw new Error("git config failed");
      }),
    };
    const sessions = createEnforceSessionManager(store, createConfig(), runner, workspaceProvider);

    await expect(sessions.open(task)).rejects.toThrow("git config failed");

    expect(runner.startInteractive).not.toHaveBeenCalled();
    await expect(store.getSession(task.id)).resolves.toBeUndefined();
    const release = tryAcquireWorkspaceLease(task.workspacePath!);
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("replays live session scrollback before streaming new output to attached sockets", async () => {    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = {
      startInteractive: vi.fn(() => process),
    } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createConfig(), runner);
    const opened = await sessions.open(task);

    process.emit("data", "previous output\n");
    const socket = new FakeSocket();
    await sessions.attach(task.id, opened.token, socket);
    process.emit("data", "new output\n");

    expect(socket.sent).toEqual(["previous output\n", "new output\n"]);
  });

  it("keeps recovered terminal modes when a late CLI attaches after the output tail is trimmed", async () => {
    const store = new InMemoryStore(), task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const process = new FakeInteractiveProcess();
    Object.assign(process, { getInitialTerminalModes: () => "\u001b[?1049h\u001b[?1003;1006h",
      resumeOutput: () => process.emit("data", "discarded private history" + "x".repeat(200_050)) });
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: async () => ({ process, redactor: createSecretRedactor([]), logsPersisted: true }) });
    try {
      await sessions.open(task); const socket = new FakeSocket();
      await sessions.attach(task.id, oauthUser(1, "alice"), socket, { terminalProtocol: "ci-agent-terminal.v1" });
      const packets = socket.sent.map(data => JSON.parse(data));
      expect(packets[0]).toEqual({ type: "ready" });
      expect(packets[1].data).not.toContain("discarded private history");
      expect(packets[1].data).toMatch(/\u001b\[\?[\d;]*1049[\d;]*h/);
      expect(packets[1].data).toMatch(/\u001b\[\?[\d;]*1003[\d;]*h/);
      expect(packets[1].data).toMatch(/\u001b\[\?[\d;]*1006[\d;]*h/);
      expect(packets[1].data.length).toBeLessThan(200_300);
      expect((await store.getLogs(task.id)).filter(log => log.stream === "stdout")).toEqual([]);
      socket.emit("message", "\u001b[<64;1;2M");
      expect(process.write).toHaveBeenCalledOnce();
      expect(process.write).toHaveBeenCalledWith("\u001b[<64;1;2M");
    } finally { await sessions.close(task.id); }
  });

  describe("terminal subprotocol", () => {
    async function dockerSession() {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const process = new FakeInteractiveProcess();
      const sessions = createEnforceSessionManager(store, createConfig(),
        { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner);
      const opened = await sessions.open(task);
      return { store, task, process, sessions, opened };
    }

    it("keeps the legacy raw stream byte-for-byte when no subprotocol is negotiated", async () => {
      const f = await dockerSession();
      try {
        const history = "\u001b[?1049h\u001b[?1000hprevious 你好\n";
        f.process.emit("data", history);
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket);
        f.process.emit("data", "new output\n");
        expect(socket.sent).toEqual([history, "new output\n"]);
        // JSON-looking text is still plain input on the legacy stream.
        for (const input of ['{"type":"input","data":"x"}', "\u001b[A", "plain\r"]) socket.emit("message", Buffer.from(input), false);
        expect(f.process.write.mock.calls).toEqual([['{"type":"input","data":"x"}'], ["\u001b[A"], ["plain\r"]]);
        expect(socket.close).not.toHaveBeenCalled();
      } finally { await f.sessions.close(f.task.id); }
    });

    it("replays the same bytes as the old 200k tail when output is within the budget", async () => {
      const f = await dockerSession();
      try {
        const chunks = ["\u001b", "[?25l line one\n", "\u001b]0;title\u0007中文\u001b[3;1Hx", "\u001b[1"];
        for (const chunk of chunks) f.process.emit("data", chunk);
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket);
        expect(socket.sent).toEqual([chunks.join("")]);
      } finally { await f.sessions.close(f.task.id); }
    });

    it("bounds scrollback and restores modes that were trimmed out of the tail", async () => {
      const f = await dockerSession();
      try {
        f.process.emit("data", "\u001b[?1049h\u001b[?1003h");
        for (let index = 0; index < 50; index += 1) f.process.emit("data", `old ${index} ` + "x".repeat(10_000));
        f.process.emit("data", "recent tail");
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket);
        expect(socket.sent).toHaveLength(1);
        const replay = socket.sent[0]!;
        expect(replay.length).toBeLessThanOrEqual(200_000 + 64);
        expect(replay).not.toContain("old 0 ");
        expect(replay.endsWith("recent tail")).toBe(true);
        expect(replay.startsWith("\u001b[?1049h")).toBe(true);
        expect(replay).toMatch(/\u001b\[\?1003h/);
      } finally { await f.sessions.close(f.task.id); }
    });

    it("attaches without history instead of failing when the replay cannot vouch for terminal modes", async () => {
      const f = await dockerSession();
      try {
        // An oversized mode control (> 4096 chars) leaves the mode state unknown.
        f.process.emit("data", `before\u001b[?${"1;".repeat(3000)}1000h`);
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket);
        f.process.emit("data", "live");
        expect(socket.sent).toEqual(["live"]);
        expect(socket.close).not.toHaveBeenCalled();
      } finally { await f.sessions.close(f.task.id); }
    });

    it.each(["ci-agent-terminal.v1", "ci-agent-terminal.v2"] as const)("frames %s output after a ready packet", async terminalProtocol => {
      const f = await dockerSession();
      try {
        f.process.emit("data", "history\n");
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket, { terminalProtocol });
        f.process.emit("data", "live\n");
        expect(socket.sent.map(data => JSON.parse(data))).toEqual([
          { type: "ready" }, { type: "data", data: "history\n" }, { type: "data", data: "live\n" },
        ]);
      } finally { await f.sessions.close(f.task.id); }
    });

    it("passes v1 text input through unchanged, including JSON-looking text", async () => {
      const f = await dockerSession();
      try {
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket, { terminalProtocol: "ci-agent-terminal.v1" });
        socket.emit("message", Buffer.from('{"type":"ready"}\r'), false);
        expect(f.process.write).toHaveBeenCalledWith('{"type":"ready"}\r');
      } finally { await f.sessions.close(f.task.id); }
    });

    it.each([false, true])("passes v2 wheel kind without misclassifying keyboard arrows or pasted JSON (binary=%s)", async isBinary => {
      const f = await dockerSession();
      try {
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket, { terminalProtocol: "ci-agent-terminal.v2" });
        const paste = '{"type":"wheel","data":"human paste你好"}';
        for (const packet of [{ type: "wheel", data: "\u001bOB" }, { type: "input", data: "\u001b[A" }, { type: "input", data: paste }]) {
          socket.emit("message", Buffer.from(JSON.stringify(packet)), isBinary);
        }
        expect(f.process.write.mock.calls).toEqual([["\u001bOB", { kind: "wheel" }], ["\u001b[A"], [paste]]);
      } finally { await f.sessions.close(f.task.id); }
    });

  it.each([undefined, "ci-agent-terminal.v1", "ci-agent-terminal.v2"] as const)("contains a synchronous input failure for %s without stopping the Session or resending input", async terminalProtocol => {
    const store = new InMemoryStore(), task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const process = new FakeInteractiveProcess();
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: async () => ({ process, redactor: createSecretRedactor([]) }) });
    try {
      await sessions.open(task); const socket = new FakeSocket();
      await sessions.attach(task.id, oauthUser(1, "alice"), socket, { terminalProtocol });
      process.write.mockImplementation(() => { throw new Error("AX interactive input is closed or unconfirmed: private-token"); });
      const input = terminalProtocol === "ci-agent-terminal.v2" ? JSON.stringify({ type: "wheel", data: "\u001b[A" }) : "\u001b[<64;1;2M";
      expect(() => socket.emit("message", input)).not.toThrow();
      expect(() => socket.emit("message", input)).not.toThrow();
      expect(process.write).toHaveBeenCalledOnce();
      expect(process.terminate).not.toHaveBeenCalled();
      expect((await store.getSession(task.id))?.status).toBe("OPEN");
      expect(socket.close).toHaveBeenCalledOnce();
      expect(socket.close).toHaveBeenCalledWith(1011, "Session input is closed or unconfirmed; reconnect");
      expect(socket.sent.join("\n")).not.toContain("private-token");
    } finally { await sessions.close(task.id); }
  });

    it.each([
      "raw input", "{", "null", "[]", '"input"',
      JSON.stringify({ type: "unknown", data: "\u001b[A" }),
      JSON.stringify({ type: "wheel", data: "\u001b[A\r" }),
      JSON.stringify({ type: "wheel", data: "\u001b[<65;1;3M" }),
      JSON.stringify({ type: "input", data: 12 }),
      JSON.stringify({ type: "input", data: "text", extra: true }),
      Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x80, 0x21]),
    ])("closes malformed v2 input before writing anything and fences later frames (%s)", async input => {
      const f = await dockerSession();
      try {
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket, { terminalProtocol: "ci-agent-terminal.v2" });
        socket.emit("message", input, Buffer.isBuffer(input));
        socket.emit("message", JSON.stringify({ type: "input", data: "late input" }));
        expect(socket.close).toHaveBeenCalledOnce();
        expect(socket.close).toHaveBeenCalledWith(1002, "Invalid terminal input packet");
        expect(f.process.write).not.toHaveBeenCalled();
      } finally { await f.sessions.close(f.task.id); }
    });

    it.each([undefined, "ci-agent-terminal.v1", "ci-agent-terminal.v2"] as const)("contains a synchronous input failure for %s without stopping the session", async terminalProtocol => {
      const f = await dockerSession();
      try {
        const socket = new FakeSocket();
        await f.sessions.attach(f.task.id, f.opened.token, socket, terminalProtocol ? { terminalProtocol } : undefined);
        f.process.write.mockImplementation(() => { throw new Error("stdin closed: private-token"); });
        const input = terminalProtocol === "ci-agent-terminal.v2" ? JSON.stringify({ type: "input", data: "x" }) : "x";
        expect(() => socket.emit("message", input)).not.toThrow();
        expect(() => socket.emit("message", input)).not.toThrow();
        expect(f.process.write).toHaveBeenCalledOnce();
        expect(f.process.terminate).not.toHaveBeenCalled();
        expect(socket.close).toHaveBeenCalledWith(1011, "Session input is closed or unconfirmed; reconnect");
        expect(socket.sent.join("\n")).not.toContain("private-token");
      } finally { await f.sessions.close(f.task.id); }
    });

    it("delivers v2 fallback arrows to the original Docker process stdin", async () => {
      const store = new InMemoryStore(), task = await store.createTask(createReviewInput());
      const stdin = { write: vi.fn() };
      const child = new EventEmitter();
      Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin,
        kill: vi.fn(() => { child.emit("close", 0); return true; }) });
      const process = new InteractiveProcess(child as unknown as ChildProcessWithoutNullStreams);
      const sessions = createEnforceSessionManager(store, createConfig(), { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner);
      try {
        const opened = await sessions.open(task), socket = new FakeSocket();
        await sessions.attach(task.id, opened.token, socket, { terminalProtocol: "ci-agent-terminal.v2" });
        socket.emit("message", JSON.stringify({ type: "wheel", data: "\u001b[A" }));
        socket.emit("message", JSON.stringify({ type: "input", data: "compose input\r" }));
        expect(stdin.write.mock.calls).toEqual([["\u001b[A"], ["compose input\r"]]);
      } finally { await sessions.close(task.id); }
    });

  it.each(["docker", "ax"] as const)("preserves CLI binary mouse and split UTF8 input through the %s transport while declining unconfirmed resize", async backend => {
    const store = new InMemoryStore(), task = await store.createTask(createReviewInput());
    const received: Array<string | Buffer> = [];
    const write = (data: string | Buffer) => { received.push(data); };
    const child = new EventEmitter();
    Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write },
      kill: () => { child.emit("close", 0); return true; } });
    const guest: AxInteractiveGuest = { followProcess: async () => new Promise(() => {}),
      writeProcessInput: async (_task, _id, data) => { write(data); },
      stopProcess: async () => ({ processId: "mouse-test", state: "PROCESS_STATE_EXITED", exitCode: 0 }) };
    const process = backend === "ax"
      ? new AxInteractiveProcess(guest, { name: "mouse-test", atespace: "test" }, "mouse-test", { followTimeoutMs: 1000 })
      : new InteractiveProcess(child as unknown as ChildProcessWithoutNullStreams);
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: backend },
      { startInteractive: () => process } as unknown as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: async () => ({ process, redactor: createSecretRedactor([]) }) });
    try {
      await sessions.open(task); const socket = new FakeSocket();
      await sessions.attach(task.id, oauthUser(1, "alice"), socket, { terminalProtocol: "ci-agent-terminal.v1", terminalResize: true });
      expect(JSON.parse(socket.sent[0]!)).toEqual({ type: "ready" });
      // Legacy wheel at column 96 contains 0x80, which cannot be decoded as UTF8.
      const legacy = Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x80, 0x21]);
      const sgr = Buffer.from("\u001b[<64;96;1M"), utf8 = Buffer.from("你好\r");
      for (const bytes of [legacy, sgr, utf8.subarray(0, 1), utf8.subarray(1)]) {
        socket.emit("message", bytes, true);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      socket.emit("message", Buffer.from("网页输入\r"), false);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(received).toEqual([legacy, sgr, utf8.subarray(0, 1), utf8.subarray(1), "网页输入\r"]);
      expect(Buffer.concat(received.map(data => typeof data === "string" ? Buffer.from(data) : data)))
        .toEqual(Buffer.concat([legacy, sgr, utf8, Buffer.from("网页输入\r")]));
    } finally { await sessions.close(task.id); }
  });

  it("does not send v1 ready to a denied owner or a socket closed during startup", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const process = new FakeInteractiveProcess(), starting = createDeferred<void>(), release = createDeferred<void>();
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async () => {
      starting.resolve(); await release.promise; return { process, redactor: createSecretRedactor([]) };
    });
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    await sessions.open(task);
    await store.bindSessionUser(task.id, 1, "alice");
    const denied = new FakeSocket();
    await sessions.attach(task.id, oauthUser(2, "bob"), denied, { terminalProtocol: "ci-agent-terminal.v1" });
    expect(denied.sent).toEqual([]); expect(denied.close).toHaveBeenCalledWith(4403, "Session belongs to another GitLab user");
    const closed = new FakeSocket();
    const attached = sessions.attach(task.id, oauthUser(1, "alice"), closed, { terminalProtocol: "ci-agent-terminal.v1" });
    await starting.promise; closed.emit("close"); release.resolve(); await attached;
    expect(closed.sent).toEqual([]); expect(closed.listenerCount("message")).toBe(0);
    expect(start).toHaveBeenCalledOnce();
    await sessions.close(task.id);
  });

  it("reuses a healthy AX observer when only the browser socket reconnects", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const process = new FakeInteractiveProcess();
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async () => ({ process, redactor: createSecretRedactor([]) }));
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    await sessions.open(task);
    const first = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), first);
    const identity = (await store.getSession(task.id))!.id;
    first.emit("close");
    const next = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), next);
    next.emit("message", "new input"); process.emit("data", "new output");
    expect(start).toHaveBeenCalledTimes(1);
    expect(process.write).toHaveBeenCalledWith("new input");
    expect(next.sent).toContain("new output");
    expect(await store.getSession(task.id)).toMatchObject({ id: identity, status: "OPEN" });
    await sessions.close(task.id);
  });

  it("recovers an unconfirmed AX handle once under the same Session and fences its delayed socket events", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const original = Object.assign(new FakeInteractiveProcess(), { resumeOutput: vi.fn() });
    const recovered = Object.assign(new FakeInteractiveProcess(), { resumeOutput: vi.fn() });
    const recovering = createDeferred<void>();
    const release = createDeferred<void>();
    const start = vi.fn<InteractiveSessionRuntime["start"]>()
      .mockResolvedValueOnce({ process: original, redactor: createSecretRedactor([]) })
      .mockImplementationOnce(async () => {
        recovering.resolve(); await release.promise;
        return { process: recovered, redactor: createSecretRedactor([]) };
      });
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    await sessions.open(task);
    const oldSocket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), oldSocket);
    const identity = (await store.getSession(task.id))!.id;
    original.emit("transportError", new Error("input reply lost"));
    expect(oldSocket.close).toHaveBeenCalledWith(1011, "AX Session transport is unconfirmed; reconnect");
    oldSocket.emit("message", "ambiguous input must not be replayed");
    original.emit("data", "unconfirmed output");
    expect(original.write).not.toHaveBeenCalled();
    expect(oldSocket.sent).not.toContain("unconfirmed output");
    expect(original.terminate).not.toHaveBeenCalled();
    const first = new FakeSocket(), second = new FakeSocket();
    const firstAttach = sessions.attach(task.id, oauthUser(1, "alice"), first);
    await recovering.promise;
    const secondAttach = sessions.attach(task.id, oauthUser(1, "alice"), second);
    release.resolve(); await Promise.all([firstAttach, secondAttach]);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls.map(([input]) => input.sessionId)).toEqual([identity, identity]);
    expect(original.resumeOutput).toHaveBeenCalledTimes(1);
    expect(recovered.resumeOutput).toHaveBeenCalledTimes(1);
    original.emit("data", "old output"); original.emit("transportError", new Error("late failure"));
    original.emit("cleanupError", new Error("late cleanup")); original.emit("close");
    expect(first.close).not.toHaveBeenCalled(); expect(second.close).not.toHaveBeenCalled();
    expect(first.sent).not.toContain("old output"); expect(second.sent).not.toContain("old output");
    first.emit("message", "fresh input"); recovered.emit("data", "confirmed output");
    expect(recovered.write).toHaveBeenCalledWith("fresh input");
    expect(first.sent).toContain("confirmed output"); expect(second.sent).toContain("confirmed output");
    expect(await store.getSession(task.id)).toMatchObject({ id: identity, status: "OPEN", gitlabUserId: 1 });
    expect(sessions.hasActiveProcess(task.id)).toBe(true);
    await sessions.close(task.id);
    expect(original.terminate).not.toHaveBeenCalled(); expect(recovered.terminate).toHaveBeenCalledTimes(1);
  });

  it("retains an unconfirmed AX handle for close when another observer claim prevents recovery", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const process = new FakeInteractiveProcess();
    const start = vi.fn<InteractiveSessionRuntime["start"]>()
      .mockResolvedValueOnce({ process, redactor: createSecretRedactor([]) })
      .mockRejectedValueOnce(new Error("AX Session is observed by another worker"));
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    await sessions.open(task);
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());
    const identity = (await store.getSession(task.id))!.id;
    process.emit("transportError", new Error("output disconnect"));
    await expect(sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket())).rejects.toThrow("observed by another worker");
    expect(await store.getSession(task.id)).toMatchObject({ id: identity, status: "OPEN" });
    expect(sessions.hasActiveProcess(task.id)).toBe(true);
    expect(process.terminate).not.toHaveBeenCalled();
    await sessions.close(task.id);
    expect(process.terminate).toHaveBeenCalledTimes(1);
    expect(await store.getSession(task.id)).toMatchObject({ id: identity, status: "CLOSED" });
  });

  it.each(["retry close", "reopen"])("forgets a reconciled closed AX handle on %s without reusing its cached termination failure", async action => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const original = new FakeInteractiveProcess(), next = new FakeInteractiveProcess();
    original.terminate.mockRejectedValue(new Error("saved observer no longer owns the runtime"));
    const start = vi.fn<InteractiveSessionRuntime["start"]>()
      .mockResolvedValueOnce({ process: original, redactor: createSecretRedactor([]) })
      .mockResolvedValueOnce({ process: next, redactor: createSecretRedactor([]) });
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    const user = oauthUser(1, "alice");
    await sessions.open(task, user);
    await sessions.attach(task.id, user, new FakeSocket());
    const previousId = (await store.getSession(task.id))!.id;
    original.emit("transportError", new Error("observer stream lost"));
    const runtime = vi.spyOn(store, "hasAxSessionRuntime").mockResolvedValue(true);
    await expect(sessions.closeForUser(task.id, previousId, user)).rejects.toThrow("saved observer no longer owns");
    expect(await store.getSession(task.id)).toMatchObject({ id: previousId, status: "CLOSED" });
    expect(sessions.hasActiveProcess(task.id)).toBe(true);
    // The background coordinator has now confirmed exit, archived history,
    // and removed this exact runtime. No second stop through the old handle.
    runtime.mockResolvedValue(false);
    if (action === "retry close") await sessions.closeForUser(task.id, previousId, user);
    await sessions.open(task, user);
    const currentId = (await store.getSession(task.id))!.id;
    expect(currentId).not.toBe(previousId);
    const socket = new FakeSocket();
    await sessions.attach(task.id, user, socket);
    original.emit("data", "previous private output"); original.emit("close");
    original.emit("cleanupError", new Error("late cleanup")); original.emit("transportError", new Error("late transport"));
    expect(socket.close).not.toHaveBeenCalled();
    expect(socket.sent).not.toContain("previous private output");
    socket.emit("message", "new session input");
    expect(next.write).toHaveBeenCalledWith("new session input");
    expect(original.terminate).toHaveBeenCalledTimes(1);
    expect(await store.getSession(task.id)).toMatchObject({ id: currentId, status: "OPEN", gitlabUserId: 1 });
    await sessions.closeForUser(task.id, currentId, user);
  });

  it.each(["runtime retained", "runtime query failed"])("keeps the closed AX handle fenced when %s", async failure => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const process = new FakeInteractiveProcess();
    process.terminate.mockRejectedValue(new Error("stop remains unconfirmed"));
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async () => ({ process, redactor: createSecretRedactor([]) }));
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    const user = oauthUser(1, "alice");
    await sessions.open(task, user); await sessions.attach(task.id, user, new FakeSocket());
    const identity = (await store.getSession(task.id))!.id;
    const runtime = vi.spyOn(store, "hasAxSessionRuntime").mockResolvedValue(true);
    await expect(sessions.closeForUser(task.id, identity, user)).rejects.toThrow("stop remains unconfirmed");
    if (failure === "runtime query failed") runtime.mockRejectedValue(new Error("database unavailable"));
    await expect(sessions.open(task, user)).rejects.toThrow(failure === "runtime retained" ? "cleanup is incomplete" : "database unavailable");
    expect(sessions.hasActiveProcess(task.id)).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(await store.getSession(task.id)).toMatchObject({ id: identity, status: "CLOSED" });
    runtime.mockResolvedValue(false);
    await sessions.closeForUser(task.id, identity, user);
  });

  it("refuses a different worker's new Session before publishing the cached previous user's scrollback or accepting input", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const previous = new FakeInteractiveProcess(), current = new FakeInteractiveProcess();
    const oldStart = vi.fn<InteractiveSessionRuntime["start"]>(async () => ({ process: previous, redactor: createSecretRedactor([]) }));
    const manager = (start: InteractiveSessionRuntime["start"]) => createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" },
      {} as DockerAgentRunner, undefined, undefined, undefined, undefined, { start });
    const oldWorker = manager(oldStart), newWorker = manager(async () => ({ process: current, redactor: createSecretRedactor([]) }));
    const alice = oauthUser(1, "alice"), bob = oauthUser(2, "bob");
    await oldWorker.open(task, alice); await oldWorker.attach(task.id, alice, new FakeSocket());
    previous.emit("data", "alice private scrollback");
    const oldId = (await store.getSession(task.id))!.id;
    // The other worker has completed cleanup and reopened, while the old
    // worker has not yet received a transport or close event.
    await store.closeSession(task.id, oldId);
    await newWorker.open(task, bob); await newWorker.attach(task.id, bob, new FakeSocket());
    const newId = (await store.getSession(task.id))!.id;
    const socket = new FakeSocket();
    await expect(oldWorker.attach(task.id, bob, socket)).rejects.toThrow("Session changed");
    expect(socket.sent).toEqual([]);
    socket.emit("message", "bob private input");
    expect(previous.write).not.toHaveBeenCalled(); expect(current.write).not.toHaveBeenCalled();
    expect(oldStart).toHaveBeenCalledTimes(1);
    expect(await store.getSession(task.id)).toMatchObject({ id: newId, status: "OPEN", gitlabUserId: 2 });
    previous.emit("close");
    expect(await store.getSession(task.id)).toMatchObject({ id: newId, status: "OPEN" });
    await newWorker.closeForUser(task.id, newId, bob);
  });

  it("refuses a pending AX startup from a replaced UUID instead of attaching the next user to its promise", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const launch = createDeferred<void>(), finish = createDeferred<void>();
    const process = new FakeInteractiveProcess();
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async () => {
      launch.resolve(); await finish.promise;
      return { process, redactor: createSecretRedactor([]) };
    });
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    await sessions.open(task, oauthUser(1, "alice"));
    const oldId = (await store.getSession(task.id))!.id;
    const firstAttach = sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());
    // Attach a rejection handler before the held start settles.
    const firstFailure = expect(firstAttach).rejects.toThrow("Session startup cancelled");
    await launch.promise;
    await store.closeSession(task.id, oldId);
    const next = await store.createSession(task.id, task.agent, undefined, new Date(Date.now() + 60_000).toISOString(), { freshAxIdentity: true });
    await store.bindSessionUser(task.id, 2, "bob");
    const socket = new FakeSocket();
    await expect(sessions.attach(task.id, oauthUser(2, "bob"), socket)).rejects.toThrow("Session changed");
    expect(socket.sent).toEqual([]);
    expect(start).toHaveBeenCalledTimes(1);
    finish.resolve(); await firstFailure;
    expect(process.terminate).toHaveBeenCalledTimes(1);
    expect(await store.getSession(task.id)).toMatchObject({ id: next.id, status: "OPEN", gitlabUserId: 2 });
    await store.closeSession(task.id, next.id);
  });

  it("does not publish AX scrollback when transport fails during the final attach state query", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const process = new FakeInteractiveProcess();
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: async () => ({ process, redactor: createSecretRedactor([]) }) });
    const user = oauthUser(1, "alice");
    await sessions.open(task, user); await sessions.attach(task.id, user, new FakeSocket());
    process.emit("data", "private scrollback before lost transport");
    const current = (await store.getSession(task.id))!;
    const queried = createDeferred<void>(), result = createDeferred<typeof current>();
    const read = vi.spyOn(store, "getSession").mockResolvedValueOnce(current).mockImplementationOnce(async () => {
      queried.resolve(); return result.promise;
    });
    const socket = new FakeSocket();
    const attaching = sessions.attach(task.id, user, socket);
    await queried.promise;
    process.emit("transportError", new Error("lost during final state query"));
    result.resolve(current); await attaching;
    expect(socket.close).toHaveBeenCalledWith(4404, "Session changed; reconnect");
    expect(socket.sent).toEqual([]);
    socket.emit("message", "input after failed attach");
    expect(process.write).not.toHaveBeenCalled();
    read.mockRestore(); await sessions.closeForUser(task.id, current.id, user);
  });

  it("reopens AX with a new identity and ignores delayed events from the previous user's process", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), workspacePath: undefined });
    const firstProcess = new FakeInteractiveProcess(), secondProcess = new FakeInteractiveProcess();
    const start = vi.fn<InteractiveSessionRuntime["start"]>()
      .mockResolvedValueOnce({ process: firstProcess, redactor: createSecretRedactor([]) })
      .mockResolvedValueOnce({ process: secondProcess, redactor: createSecretRedactor([]) });
    const proxy = createProxyTaskTokenService(store);
    const create = vi.spyOn(store, "createSession");
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "ax" }, {} as DockerAgentRunner,
      undefined, undefined, undefined, proxy, { start });
    await sessions.open(task);
    expect(create.mock.calls[0]![4]).toMatchObject({ freshAxIdentity: true });
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());
    const old = (await store.getSession(task.id))!;
    await expect(sessions.open(task)).rejects.toThrow("incomplete");
    expect((await store.getSession(task.id))!.id).toBe(old.id);
    await sessions.close(task.id);
    await sessions.open(task);
    const socket = new FakeSocket(); const bob = oauthUser(2, "bob");
    await sessions.attach(task.id, bob, socket);
    const current = (await store.getSession(task.id))!;
    expect(current.id).not.toBe(old.id); expect(current.gitlabUserId).toBe(2);
    const issued = await proxy.issue({ taskId: task.id, credentialId: "bob-credential", session: { id: current.id, gitlabUserId: 2, accessTokenExpiresAt: bob.accessTokenExpiresAt } });
    await sessions.close(task.id, old); // Late timeout from an earlier server observer.
    expect(secondProcess.terminate).not.toHaveBeenCalled();
    firstProcess.emit("data", "old-user-private-output");
    firstProcess.emit("transportError", new Error("old transport"));
    firstProcess.emit("cleanupError", new Error("old cleanup"));
    firstProcess.emit("close");
    expect(await proxy.resolve(issued.token)).toBeDefined();
    expect(await store.getSession(task.id)).toMatchObject({ id: current.id, status: "OPEN", gitlabUserId: 2 });
    expect(socket.sent.join("\n")).not.toContain("old-user-private-output");
    expect(sessions.hasActiveProcess(task.id)).toBe(true); expect(secondProcess.terminate).not.toHaveBeenCalled();
    await sessions.close(task.id);
  });

  it("awaits asynchronous interactive startup and closing before releasing session ownership", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const start = createDeferred<FakeInteractiveProcess>();
    const launching = createDeferred<void>();
    const runner = { startInteractive: vi.fn(() => { launching.resolve(); return start.promise; }) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner) as SessionManager & SessionRuntime;
    await sessions.open(task);
    const attaching = sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());
    await launching.promise;
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    expect(tryAcquireWorkspaceLease(task.workspacePath!)).toBeUndefined();
    let closed = false;
    const closing = sessions.close(task.id).then(() => { closed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    start.resolve(process);
    await Promise.all([attaching, closing]);
    expect(process.terminate).toHaveBeenCalledTimes(1);
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    const release = tryAcquireWorkspaceLease(task.workspacePath!);
    expect(release).toBeDefined();
    release?.();
  });

    it("preserves binary mouse and split UTF-8 bytes while decoding text frames", async () => {
      const store = new InMemoryStore(), task = await store.createTask(createReviewInput());
      const received: Array<string | Buffer> = [];
      const child = new EventEmitter();
      Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write: (data: string | Buffer) => { received.push(data); } },
        kill: () => { child.emit("close", 0); return true; } });
      const process = new InteractiveProcess(child as unknown as ChildProcessWithoutNullStreams);
      const sessions = createEnforceSessionManager(store, createConfig(), { startInteractive: () => process } as unknown as DockerAgentRunner);
      try {
        const opened = await sessions.open(task), socket = new FakeSocket();
        await sessions.attach(task.id, opened.token, socket);
        // Legacy wheel at column 96 contains 0x80, which cannot be decoded as UTF-8.
        const legacy = Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x80, 0x21]);
        const utf8 = Buffer.from("你好\r");
        for (const bytes of [legacy, utf8.subarray(0, 1), utf8.subarray(1)]) socket.emit("message", bytes, true);
        socket.emit("message", Buffer.from("网页输入\r"), false);
        expect(received).toEqual([legacy, utf8.subarray(0, 1), utf8.subarray(1), "网页输入\r"]);
      } finally { await sessions.close(task.id); }
    });
  });

  it("terminates the interactive process without waiting for the audit task read", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createConfig(), runner);
    await sessions.open(task);

    const stalledTaskRead = createDeferred<Awaited<ReturnType<InMemoryStore["getTask"]>>>();
    const getTask = store.getTask.bind(store);
    vi.spyOn(store, "getTask").mockImplementation(() => stalledTaskRead.promise);

    let closeFinished = false;
    const closing = sessions.close(task.id).then(() => {
      closeFinished = true;
    });

    // The container, its leases, and the session row must all be gone while
    // the task read is still stalled.
    await vi.waitFor(() => expect(process.terminate).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => {
      expect((await store.getSession(task.id))?.status).toBe("CLOSED");
    });
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    expect(closeFinished).toBe(false);

    stalledTaskRead.resolve(await getTask(task.id));
    await closing;
    expect(closeFinished).toBe(true);
  });

  it("fails the open when the interactive process exits while the final status query is in flight", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createConfig(), runner);
    const getSession = store.getSession.bind(store);
    let getSessionCalls = 0;
    vi.spyOn(store, "getSession").mockImplementation(async (taskId) => {
      getSessionCalls += 1;
      // Final gate: the process exits here and its close handler runs, but the
      // asynchronous closeSession it fires has not landed yet, so the row this
      // query returns is still OPEN.
      if (getSessionCalls === 2) {
        const stale = await getSession(taskId);
        process.emit("close");
        return stale;
      }
      return getSession(taskId);
    });

    await expect(sessions.open(task)).rejects.toThrow("Session was closed before startup completed");

    expect(sessions.getAttachDetails(task.id)).toBeUndefined();
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    await vi.waitFor(async () => {
      await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
    });
  });

  it("lets a newer merge request generation take over the lease held by a quarantined session", async () => {
    const store = new InMemoryStore();
    const input = createReviewInput();
    const task = await store.createTask({ ...input, generation: 1 });
    const runner = {
      startInteractive: vi.fn(() => new CleanupFailingInteractiveProcess()),
    } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);

    await sessions.open(task);
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());
    await sessions.close(task.id);

    // Quarantine deliberately keeps the generation-1 leases, so a retry within
    // the SAME generation must still be refused...
    expect(tryAcquireMergeRequestLease(input.project.id, input.mergeRequest.iid, 1)).toBeUndefined();
    // ...but generation 2 owns a different container and workspace, so it must
    // not be blocked forever by the dead generation.
    const releaseGeneration2 = tryAcquireMergeRequestLease(input.project.id, input.mergeRequest.iid, 2);
    expect(releaseGeneration2).toBeTypeOf("function");
    // The superseded generation-1 holder must not be able to drop it.
    expect(tryAcquireMergeRequestLease(input.project.id, input.mergeRequest.iid, 2)).toBeUndefined();
    releaseGeneration2!();
    expect(tryAcquireMergeRequestLease(input.project.id, input.mergeRequest.iid, 2)).toBeTypeOf("function");
  });

  it("refuses to let a newer generation supersede the lease of a still-running session", async () => {
    const store = new InMemoryStore();
    const input = createReviewInput();
    const task = await store.createTask({ ...input, generation: 1 });
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);

    await sessions.open(task);
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());

    // The generation-1 session is ACTIVE: close() only sends asynchronous
    // termination signals, so generation 2 must NOT be able to take the lease
    // and push the same MR source branch concurrently.
    expect(tryAcquireMergeRequestLease(input.project.id, input.mergeRequest.iid, 2)).toBeUndefined();

    // Once the holder releases normally the lease becomes available again.
    await sessions.close(task.id);
    expect(tryAcquireMergeRequestLease(input.project.id, input.mergeRequest.iid, 2)).toBeTypeOf("function");
  });

  it("does not publish attach details before the token open passes its final gate", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createConfig(), runner) as SessionManager & SessionRuntime;
    const getSession = store.getSession.bind(store);
    const gateReached = createDeferred<void>();
    const gateRelease = createDeferred<Awaited<ReturnType<InMemoryStore["getSession"]>>>();
    let getSessionCalls = 0;
    vi.spyOn(store, "getSession").mockImplementation(async (taskId) => {
      getSessionCalls += 1;
      if (getSessionCalls === 2) {
        gateReached.resolve();
        return gateRelease.promise;
      }
      return getSession(taskId);
    });

    const opening = sessions.open(task);
    const openResult = expect(opening).rejects.toThrow("Session was closed before startup completed");
    await gateReached.promise;

    // A concurrent/redelivered webhook sees an OPEN row and a live process at
    // this point; it must NOT be handed the still-provisional link.
    expect(sessions.hasActiveProcess(task.id)).toBe(true);
    expect(sessions.getAttachDetails(task.id)).toBeUndefined();

    gateRelease.resolve({ ...(await getSession(task.id))!, status: "CLOSED" });
    await openResult;
    expect(sessions.getAttachDetails(task.id)).toBeUndefined();
  });

  it("publishes attach details once the token open passes its final gate", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createConfig(), runner);

    const opened = await sessions.open(task);

    expect(sessions.getAttachDetails(task.id)).toMatchObject({ webUrl: opened.webUrl });
    await sessions.close(task.id);
  });

  it("undoes an OAuth open whose session was closed while its lifecycle query was in flight", async () => {
    const store = new InMemoryStore();
    const input = createReviewInput();
    const task = await store.createTask({ ...input, generation: 1 });
    const runner = { startInteractive: vi.fn() } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);
    const lifecycleReached = createDeferred<void>();
    const lifecycleRelease = createDeferred<undefined>();
    vi.spyOn(store, "getMergeRequestLifecycle").mockImplementation(async () => {
      lifecycleReached.resolve();
      // Stale OPEN snapshot: the lifecycle actually closed while this query
      // was in flight.
      await lifecycleRelease.promise;
      return { projectId: input.project.id, mergeRequestIid: input.mergeRequest.iid, status: "OPEN", generation: 1 } as never;
    });

    const opening = sessions.open(task);
    const openResult = expect(opening).rejects.toThrow("Session was closed before startup completed");
    await lifecycleReached.promise;
    // MR close / `/cancel` sweeps the session while the original is delayed.
    await sessions.closeMergeRequestSessions(input.project.id, input.mergeRequest.iid, 1);
    lifecycleRelease.resolve(undefined);
    await openResult;

    expect(sessions.getAttachDetails(task.id)).toBeUndefined();
    expect(sessions.hasPendingProcess(task.id)).toBe(false);
    await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
  });

  it("refuses attaches and CLI tokens until an OAuth open passes its final gate, and tears down a raced runtime", async () => {
    const store = new InMemoryStore();
    const input = createReviewInput();
    const task = await store.createTask({ ...input, generation: 1 });
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner) as SessionManager & SessionRuntime;
    const getSession = store.getSession.bind(store);
    const gateReached = createDeferred<void>();
    const gateRelease = createDeferred<Awaited<ReturnType<InMemoryStore["getSession"]>>>();
    let getSessionCalls = 0;
    // The spy is installed BEFORE open() here (unlike the attach tests above),
    // so the count covers the open path's own reads: the OAuth open's final
    // gate is its first getSession call.
    vi.spyOn(store, "getSession").mockImplementation(async (taskId) => {
      getSessionCalls += 1;
      if (getSessionCalls === 1) {
        gateReached.resolve();
        return gateRelease.promise;
      }
      return getSession(taskId);
    });

    const opening = sessions.open(task);
    const openResult = expect(opening).rejects.toThrow("Session was closed before startup completed");
    await gateReached.promise;

    // The task page already shows this session as open; neither entry point may
    // start the interactive process while the gate is still in flight.
    const socket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), socket);
    expect(socket.close).toHaveBeenCalledWith(4404, "No active session");
    await expect(sessions.createCliToken(task.id, oauthUser(1, "alice"))).resolves.toBeUndefined();
    expect(runner.startInteractive).not.toHaveBeenCalled();

    // Even so, undo must tear down any runtime that raced in: simulate one.
    const opened = (await getSession(task.id))!;
    (sessions as unknown as {
      registerProcess(taskId: string, process: FakeInteractiveProcess, redactor: undefined, persisted: boolean,
        opening: { id: string; createdAt: string }): void;
    }).registerProcess(task.id, process, undefined, false, opened);
    gateRelease.resolve({ ...opened, status: "CLOSED" });
    await openResult;

    expect(process.terminate).toHaveBeenCalledTimes(1);
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    expect(sessions.hasPendingProcess(task.id)).toBe(false);
    expect(sessions.getAttachDetails(task.id)).toBeUndefined();
    await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
    // The MR lease must be free again for the next task on this MR.
    expect(tryAcquireMergeRequestLease(input.project.id, input.mergeRequest.iid, 1)).toBeTypeOf("function");
  });
});


class FakeInteractiveProcess extends EventEmitter {
  readonly write = vi.fn();
  readonly terminate = vi.fn(async () => {
    this.emit("close");
  });
}

class DeferredInteractiveProcess extends EventEmitter {
  private readonly done = createDeferred<void>();
  readonly write = vi.fn();
  readonly terminate = vi.fn(() => this.done.promise);
  readonly finish = () => this.done.resolve();
}

class CleanupFailingInteractiveProcess extends EventEmitter {
  readonly write = vi.fn();
  readonly terminate = vi.fn(async () => {
    this.emit("cleanupError", new Error("docker rm failed"));
    this.emit("close");
  });
}

class FakeSocket extends EventEmitter {
  readonly sent: string[] = [];
  readonly send = vi.fn((data: string) => {
    this.sent.push(data);
  });
  readonly close = vi.fn();
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

function createOAuthConfig(): AppConfig {
  return {
    ...createConfig(),
    gitlabOAuthClientId: "client-id",
    gitlabOAuthClientSecret: "client-secret",
    gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64"),
  };
}

function oauthUser(id: number, username: string) {
  return {
    id,
    username,
    name: username,
    email: `${username}@example.com`,
    scopes: ["api", "write_repository"],
    accessToken: `${username}-token`,
    accessTokenExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  };
}

function createReviewInput() {
  return {
    trigger: "MR_ASSIGNED_REVIEW" as const,
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
    },
    agent: "codex" as const,
    payload: { object_kind: "merge_request" },
    headSha: "sha-1",
    containerId: "ci-agent-mr-123-45",
    workspacePath: "/tmp/ci-agent/group/project/mr-45",
  };
}

async function createConfirmedAxTask(store: InMemoryStore) {
  const task = await store.createTask({ ...createReviewInput(), containerId: undefined,
    workspacePath: "/workspace/.ci-agent-runtime/repositories/project", headSha: "b".repeat(40) });
  const route = { name: `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`, atespace: "validation" };
  const runOwner = "fixture-business-worker";
  await store.claimProcessTask({ taskId: task.id, runOwner, workerPhase: "EXECUTING",
    now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString() });
  const execution = { task: route, executionId: "business-execution", requestHash: "a".repeat(64),
    requestPath: "/workspace/request.json", directory: "/workspace/execution" };
  for (const [revision, phase] of (["prepared", "starting", "exited"] as const).entries()) {
    await store.checkpointRunnerExecution({ taskId: task.id, runOwner, expectedRevision: revision - 1,
      checkpoint: { backend: "ax", phase, revision, offsets: { stdout: 0, stderr: 0 }, execution,
        ...(phase === "exited" ? { exitCode: 0 } : {}) } });
  }
  return (await store.updateTask(task.id, { status: "COMPLETED", runOwner: undefined, runClaimUntil: undefined,
    payload: { runnerSandbox: { ...route, version: 1, backend: "ax", image: "test-image" } },
  }))!;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/**
 * consolidation-plan-2026-11 phase 2 2.9 R5-1: the shape after R5-2 — a Docker main backend with the AX Session adapter
 * handed over (the RUNNER_AX_PROJECTS rollout). Which kind a Session is follows its Task's route, not the deployment.
 */
describe("SessionManager under the AX rollout (phase 2 2.9 R5-1)", () => {
  beforeEach(() => {
    resetWorkspaceLeasesForTests();
  });

  const rolloutConfig = (): AppConfig => ({ ...createOAuthConfig(), runnerBackend: "docker", axProjects: ["group/project"] });

  it("uses the startup project instructions on the AX adapter and keeps them on reconnect", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const process = new FakeInteractiveProcess();
    await store.updateProjectSettings(task.project.id, { projectPrompt: "Original AX project guidance." }, 1);
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async input => {
      expect((await input.resolveLaunch()).projectInstructions).toContain("Original AX project guidance.");
      return { process, redactor: createSecretRedactor([]) };
    });
    const runner = { startInteractive: vi.fn() } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, rolloutConfig(), runner, undefined, undefined, undefined, undefined, { start });
    expect(sessions.axSessionsAvailable()).toBe(true);
    const user = oauthUser(1, "alice");
    await sessions.open(task, user);
    await sessions.attach(task.id, user, new FakeSocket());
    await store.updateProjectSettings(task.project.id, { projectPrompt: "Updated AX project guidance." }, 1);
    await sessions.attach(task.id, user, new FakeSocket());
    expect(process.write).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    expect(runner.startInteractive).not.toHaveBeenCalled();
    await sessions.close(task.id);
    expect(process.terminate).toHaveBeenCalledTimes(1);
  });

  it("keeps a Docker task's Session on the local Docker runner, and refuses it a console Session", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const start = vi.fn<InteractiveSessionRuntime["start"]>();
    const sessions = createEnforceSessionManager(store, rolloutConfig(), runner, undefined, undefined, undefined, undefined, { start });
    await expect(sessions.open(task, oauthUser(1, "alice"))).rejects.toMatchObject({ reason: "task_not_resumable" });
    await sessions.open(task);
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());
    expect(runner.startInteractive).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    await sessions.close(task.id);
  });

  it("revokes the exact Session on either backend and the legacy task token only on Docker after restart", async () => {
    const store = new InMemoryStore();
    const user = oauthUser(1, "alice");
    const opener = createEnforceSessionManager(store, rolloutConfig(), {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: vi.fn<InteractiveSessionRuntime["start"]>() });
    const axTask = await createConfirmedAxTask(store);
    await opener.open(axTask, user);
    const axSession = (await store.getSession(axTask.id))!;
    const dockerTask = await store.createTask(createReviewInput());
    await store.createSession(dockerTask.id, "codex", undefined, new Date(Date.now() + 60 * 60_000).toISOString(), {});
    const dockerSession = (await store.getSession(dockerTask.id))!;
    const revoke = vi.fn(async () => 0);
    // A restarted (or another) process: nothing tracked in memory, only the durable rows.
    const restarted = (adapter?: InteractiveSessionRuntime) => new SessionManager(store, rolloutConfig(), {} as DockerAgentRunner,
      undefined, undefined, undefined, { revoke } as unknown as CredentialDelivery, adapter);

    await restarted({ start: vi.fn<InteractiveSessionRuntime["start"]>() }).close(axTask.id, axSession);
    expect(revoke.mock.calls).toEqual([[{ taskId: axTask.id, sessionId: axSession.id }]]);
    revoke.mockClear();
    await restarted({ start: vi.fn<InteractiveSessionRuntime["start"]>() }).close(dockerTask.id);
    expect(revoke.mock.calls).toEqual([
      [{ taskId: dockerTask.id, sessionId: dockerSession.id }],
      [{ taskId: dockerTask.id }],
    ]);
  });

  // 2.9 R5-2 review: an id-only check reads what open, attach or close recorded (SessionManager.rememberAxSession). A process
  // that has recorded nothing yet — a restart, another replica — must still classify a durable AX Session on each path.
  it("after a restart, attaches a durable Session of a task routed to AX on the adapter, not the local runner", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const user = oauthUser(1, "alice");
    await createEnforceSessionManager(store, rolloutConfig(), {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: vi.fn<InteractiveSessionRuntime["start"]>() }).open(task, user);
    const process = new FakeInteractiveProcess();
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async () => ({ process, redactor: createSecretRedactor([]) }));
    const runner = { startInteractive: vi.fn() } as unknown as DockerAgentRunner;
    const restarted = createEnforceSessionManager(store, rolloutConfig(), runner, undefined, undefined, undefined, undefined, { start });
    const socket = new FakeSocket();
    await restarted.attach(task.id, user, socket);
    expect(start).toHaveBeenCalledTimes(1);
    expect(runner.startInteractive).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    await restarted.close(task.id);
    expect(process.terminate).toHaveBeenCalledTimes(1);
  });

  it("after a restart, the expiry sweep closes a durable AX Session's row without starting or revoking anything", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    await createEnforceSessionManager(store, rolloutConfig(), {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start: vi.fn<InteractiveSessionRuntime["start"]>() }).open(task, oauthUser(1, "alice"));
    const revoke = vi.fn(async () => 0);
    const start = vi.fn<InteractiveSessionRuntime["start"]>();
    const runner = { startInteractive: vi.fn() } as unknown as DockerAgentRunner;
    const restarted = new SessionManager(store, rolloutConfig(), runner, undefined, undefined, undefined,
      { revoke } as unknown as CredentialDelivery, { start });
    expect(await restarted.closeExpired(new Date(Date.now() + 3 * 60 * 60_000))).toEqual([task.id]);
    expect((await store.getSession(task.id))?.status).toBe("CLOSED");
    // The AX runtime and its Session token are the 30s reconciliation's (index.ts), as on an AX main backend; above all
    // the sweep never revokes the Task-scoped (worker) token, which a Docker Session would.
    expect(revoke).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(runner.startInteractive).not.toHaveBeenCalled();
  });

  it("does not infer AX session authentication from an unmounted legacy home", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const user = oauthUser(1, "alice");
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "ax-session-legacy-home-"));
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async input => {
      expect(await input.resolveLaunch()).toMatchObject({ injection: undefined, nativeMethod: "unknown" });
      return { process: new FakeInteractiveProcess(), redactor: createSecretRedactor([]) };
    });
    const sessions = new SessionManager(store, { ...rolloutConfig(), codexHome }, {} as DockerAgentRunner,
      undefined, undefined, undefined, undefined, { start });
    try {
      await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "fixture-legacy-key" }));
      const socket = new FakeSocket();
      await sessions.open(task, user);
      await sessions.attach(task.id, user, socket);
      expect(start).toHaveBeenCalledTimes(1);
      expect(socket.close).not.toHaveBeenCalled();
    } finally {
      await sessions.close(task.id);
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  it("warns, as the rollout's AX tasks do, when an AX Session runs on a native credential not bound to the project alone", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const user = oauthUser(1, "alice");
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async input => {
      await input.resolveLaunch();
      return { process: new FakeInteractiveProcess(), redactor: createSecretRedactor([]) };
    });
    // createEnforceSessionManager seeds a codex OAuth credential bound at the system layer (seedSystemCredentials).
    const sessions = createEnforceSessionManager(store, rolloutConfig(), {} as DockerAgentRunner, undefined, undefined, undefined, undefined, { start });
    await sessions.open(task, user);
    await sessions.attach(task.id, user, new FakeSocket());
    expect(start).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => expect((await store.getLogs(task.id)).map((log) => log.message))
      .toContainEqual(expect.stringMatching(/^AX rollout warning: codex runs on AX with a native credential bound at the system layer/)));
    await sessions.close(task.id);
  });

  it("detaches an AX Session at shutdown under the rollout; without the adapter nothing is AX", async () => {
    const store = new InMemoryStore();
    const task = await createConfirmedAxTask(store);
    const detach = vi.fn(async () => undefined);
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async () => ({ process: new FakeInteractiveProcess(), redactor: createSecretRedactor([]), detach }));
    const sessions = createEnforceSessionManager(store, rolloutConfig(), {} as DockerAgentRunner, undefined, undefined, undefined, undefined, { start });
    const user = oauthUser(1, "alice");
    await sessions.open(task, user);
    await sessions.attach(task.id, user, new FakeSocket());
    await sessions.shutdownAxSessions();
    expect(detach).toHaveBeenCalledTimes(1);

    // A Docker deployment without the adapter, as today: no console Session and no AX shutdown.
    const docker = createEnforceSessionManager(new InMemoryStore(), rolloutConfig(), {} as DockerAgentRunner);
    expect(docker.axSessionsAvailable()).toBe(false);
    await expect(docker.open(task, user)).rejects.toMatchObject({ reason: "oauth_ax_required" });
    await expect(docker.shutdownAxSessions()).resolves.toBeUndefined();
  });
});

/**
 * #82 P1b-3: both session start paths must hand the launch its preference
 * context. Omitting the argument leaves the resolver with an empty chain and
 * silently runs a different model, with every other assertion still green.
 */
describe("SessionManager layered run preference wiring", () => {
  beforeEach(() => {
    resetWorkspaceLeasesForTests();
    resetMirrorDegradedForTests();
  });

  function scopeRecordingStore() {
    const store = new InMemoryStore();
    const chains: RunPreferenceScope[][] = [];
    vi.spyOn(store, "listRunPreferences").mockImplementation(async (scopes) => {
      chains.push([...scopes]);
      return [];
    });
    return { store, chains };
  }

  function expectProjectAndGroup(chains: RunPreferenceScope[][]): void {
    expect(chains).toHaveLength(1);
    expect(chains[0]).toEqual(expect.arrayContaining([
      { scopeKind: "project", scopeRef: "123" },
      { scopeKind: "group", scopeRef: "group" },
    ]));
  }

  it("resolves the task's scope chain when a WebTTY session starts", async () => {
    const { store, chains } = scopeRecordingStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, ownCredentialSetup({ ...createConfig() }), runner);

    await sessions.open(task);

    expectProjectAndGroup(chains);
    await sessions.close(task.id);
  });

  it("resolves the task's scope chain when an OAuth session attaches", async () => {
    const { store, chains } = scopeRecordingStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, ownCredentialSetup({ ...createOAuthConfig() }), runner);

    await sessions.open(task);
    expect(chains).toHaveLength(0);
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());

    expectProjectAndGroup(chains);
    await sessions.close(task.id);
  });
});

// The attribution seam without a gate. `ownCredentialSetup` makes
// createEnforceSessionManager skip its gate injection, so these cases exercise
// the no-gate path; production always wires a gate.
describe("SessionManager credential attribution", () => {
  beforeEach(() => {
    resetWorkspaceLeasesForTests();
  });

  const attribution = {
    credentialId: "cred_1",
    ownerUsername: "alice",
    label: "team-key",
    source: "project",
  } as const;

  it("writes no launch record when no resolver is injected", async () => {
    // Sessions record nothing today; stage 2 turns this on, not this task.
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const update = vi.spyOn(store, "updateTaskIfStatus");
    const sessions = createEnforceSessionManager(store, ownCredentialSetup({ ...createConfig() }), runner);

    await sessions.open(task);

    expect((await store.getTask(task.id))?.payload).not.toHaveProperty("providerResolved");
    expect(update).not.toHaveBeenCalled();
    await sessions.close(task.id);
    update.mockRestore();
  });

  it("stamps the attribution on the token path only", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, ownCredentialSetup({ ...createConfig() }), runner, undefined, async () => attribution);

    await sessions.open(task);

    expect((await store.getTask(task.id))?.payload).toMatchObject({
      providerResolved: { actual: "default", ...attribution },
    });
    await sessions.close(task.id);

    // The OAuth path resolves its provider again at attach time, so stamping
    // at open would record a route the run may never take (left to P2-6).
    const oauthStore = new InMemoryStore();
    const oauthTask = await oauthStore.createTask(createReviewInput());
    const oauthSessions = createEnforceSessionManager(
      oauthStore,
      ownCredentialSetup({ ...createOAuthConfig() }),
      { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner,
      undefined,
      async () => attribution,
    );

    await oauthSessions.open(oauthTask);
    expect((await oauthStore.getTask(oauthTask.id))?.payload).not.toHaveProperty("providerResolved");
    await oauthSessions.close(oauthTask.id);
  });

  it("opens the session even when stamping fails", async () => {
    // A purely informational record must never push the task to FAILED while
    // the WebTTY process is already running.
    for (const resolver of [
      (() => { throw new Error("resolver down"); }) as never,
      async () => attribution,
    ]) {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
      vi.spyOn(store, "updateTaskIfStatus").mockRejectedValue(new Error("db down"));
      const sessions = createEnforceSessionManager(store, ownCredentialSetup({ ...createConfig() }), runner, undefined, resolver);

      const opened = await sessions.open(task);
      expect(opened.webUrl).toContain("token=");
      expect((await store.getTask(task.id))?.status).not.toBe("FAILED");
      await sessions.close(task.id);
      vi.restoreAllMocks();
      resetWorkspaceLeasesForTests();
    }
  });

  it("leaves a log trace when the attribution write fails", async () => {
    // "No attribution" and "the write blew up" must be distinguishable, or the
    // gap is unexplainable from the task detail alone.
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    vi.spyOn(store, "updateTaskIfStatus").mockRejectedValue(new Error("db down"));
    const sessions = createEnforceSessionManager(store, ownCredentialSetup({ ...createConfig() }), runner, undefined, async () => attribution);

    await sessions.open(task);
    await sessions.close(task.id);

    const logs = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
    expect(logs).toContain("凭证归属记录失败");
    expect(logs).not.toContain(attribution.label);
    vi.restoreAllMocks();
  });

  it("records nothing when the interactive launch itself fails", async () => {
    // A task that never ran an agent must not claim it used a credential.
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = {
      startInteractive: vi.fn(() => {
        throw new Error("image pull failed");
      }),
    } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, ownCredentialSetup({ ...createConfig() }), runner, undefined, async () => attribution);

    await expect(sessions.open(task)).rejects.toThrow("image pull failed");

    expect((await store.getTask(task.id))?.payload).not.toHaveProperty("providerResolved");
  });

  it("stamps onto the payload as it stands now, not the one open() was handed", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, ownCredentialSetup({ ...createConfig() }), runner, undefined, async () => {
      // Several awaits separate open()'s input task from the stamp; a write
      // landing in that window must survive it.
      await store.updateTask(task.id, { payload: { ...(task.payload as object), late: true } });
      return attribution;
    });

    await sessions.open(task);

    expect((await store.getTask(task.id))?.payload).toMatchObject({
      late: true,
      providerResolved: { actual: "default", ...attribution },
    });
    await sessions.close(task.id);
  });
});

/**
 * #82 P2-6: both session launch paths run the credential gate once per open and
 * feed its result to three consumers — the retained-container comparison, the
 * mount/env injection, and the attribution stamp.
 */
describe("SessionManager credential scope", () => {
  beforeEach(() => {
    resetWorkspaceLeasesForTests();
    resetMirrorDegradedForTests();
  });

  const CREDENTIAL_CONFIG: Partial<AppConfig> = {
    credentialsRootHost: "/opt/fe-agent/credentials",
    credentialsRoot: "/opt/fe-agent/credentials",
    codexHomeHost: "/opt/fe-agent/secrets/codex-home",
    claudeConfigHost: "/opt/fe-agent/secrets/claude",
    opencodeConfigHost: "/opt/fe-agent/secrets/opencode",
  };

  function allowedGate(credentialId = "cred_new", method: "oauth" | "apikey" = "oauth"): CredentialScopeGateRunner {
    return async () => ({
      kind: "allowed",
      halt: false,
      resolution: {
        ok: true,
        credentialId,
        bindingId: "bind_1",
        ownerGitlabUserId: 42,
        ownerUsername: "carol",
        label: "team-label",
        method,
        source: "project",
        exclusions: [],
      },
      attribution: { credentialId, ownerUsername: "carol", label: "team-label", source: "project" },
    });
  }

  /** allowedGate 的 copilot 变体：method 是 enforce 下路由的唯一依据。 */
  function copilotGate(credentialId = "cred_new"): CredentialScopeGateRunner {
    return async () => ({
      kind: "allowed",
      halt: false,
      resolution: {
        ok: true,
        credentialId,
        bindingId: "bind_1",
        ownerGitlabUserId: 42,
        ownerUsername: "carol",
        label: "team-label",
        method: "copilot",
        source: "system",
        exclusions: [],
      },
      attribution: { credentialId, ownerUsername: "carol", label: "team-label", source: "system" },
    });
  }

  function blockedGate(): CredentialScopeGateRunner {    return async ({ task }) => ({
      kind: "blocked",
      halt: true,
      reason: "no_binding",
      audit: {
        action: "credential_denied",
        source: "system",
        projectId: 123,
        taskId: task.id,
        result: JSON.stringify({ reason: "no_binding" }),
      },
      logLine: "凭证解析被拒：reason=no_binding agent=codex projectId=123",
      errorMessage: "未找到可用凭证：请项目 Maintainer 绑定 codex 凭证后重新触发",
      comment: "CI Agent 未找到可用凭证，请到控制台设置页绑定。",
    });
  }

  function credentialRow() {
    return {
      id: "cred_new",
      agent: "codex" as const,
      method: "oauth" as const,
      label: "team-label",
      ownerGitlabUserId: 42,
      ownerUsername: "carol",
      storageDir: "cred_new",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
  }

  function runnerWithLabels(labels?: Record<string, string>, mountSources?: string[]) {
    return {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
      containerLaunch: vi.fn(async () => ({
        image: "runner:latest",
        running: true,
        agent: "codex",
        ...(labels ? { labels } : {}),
        ...(mountSources ? { mountSources } : {}),
      })),
    } as unknown as DockerAgentRunner;
  }

  function launchCall(runner: DockerAgentRunner) {
    return (runner.startInteractive as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      containerName?: string;
      env: Record<string, string>;
      volumeMounts: Array<{ source: string; destination: string }>;
    } | undefined;
  }

  /**
   * P3-4：会话与任务必须走同一条路由，否则 WebTTY attach 上去的容器和任务跑的
   * 上游不是一个。enforce + allowed 时按凭证 method，其余分支没有可信 method，
   * 回落今天的 providers.json 口径。
   */
  it("enforce + copilot 凭证：会话按 method 路由到代理", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels();
    vi.spyOn(store, "getCredential").mockResolvedValue({ ...credentialRow(), method: "copilot" as const });
    const config = ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG });
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    const sessions = createEnforceSessionManager(store, config, runner, undefined, undefined,
      copilotGate(), createCopilotCredentialDelivery({ tokens, config }));

    await sessions.open(task);

    expect(issue).toHaveBeenCalledOnce();
    const issued = await issue.mock.results[0]!.value;
    expect(launchCall(runner)?.env.OPENAI_API_KEY).toBe(issued.token);
    await sessions.close(task.id);
    vi.restoreAllMocks();
  });

  it.each([false, true])("injects Copilot group effort and binding model on both session paths (OAuth=%s)", async (oauth) => {
    const store = new InMemoryStore();
    await store.upsertRunPreference({ scopeKind: "system" }, {
      perAgent: { codex: { effort: "low" } },
    });
    await store.upsertRunPreference({ scopeKind: "group", scopeRef: "group" }, {
      perAgent: { codex: { model: "native-preference-model", effort: "high" } },
    });
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels();
    vi.spyOn(store, "getCredential").mockResolvedValue({ ...credentialRow(), method: "copilot" });
    const boundCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModelsForCredential").mockResolvedValue({
      models: [{ id: "bound-model", supportedEndpoints: ["/responses"] }], fetchedAt: new Date().toISOString(),
    });
    const gate: CredentialScopeGateRunner = async (input) => {
      const result = await copilotGate()(input);
      if (result.kind !== "allowed") throw new Error("expected allowed fixture");
      return { ...result, resolution: { ...result.resolution, modelMapping: { model: "bound-model" } } };
    };
    const config = ownCredentialSetup({ ...(oauth ? createOAuthConfig() : createConfig()), ...CREDENTIAL_CONFIG });
    const sessions = createEnforceSessionManager(store, config, runner, undefined, undefined, gate,
      createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }));
    sessions.setAuthorizationValidator(async () => true);
    try {
      await sessions.open(task);
      if (oauth) await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());

      expect(runner.startInteractive).toHaveBeenCalledOnce();
      expect(runner.startInteractive).toHaveBeenCalledWith(expect.objectContaining({
        command: expect.arrayContaining(["-c", "model=bound-model", "model_reasoning_effort=high"]),
      }));
    } finally {
      await sessions.close(task.id);
      boundCatalog.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it.each([false, true])("checks the bound Copilot account catalog on both session paths (OAuth=%s)", async (oauth) => {
    for (const models of [[], ["gpt-other"], ["gpt-selected"], undefined]) {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const runner = runnerWithLabels();
      vi.spyOn(store, "getCredential").mockResolvedValue({ ...credentialRow(), method: "copilot" });
      const boundCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModelsForCredential");
      if (models === undefined) {
        boundCatalog.mockRejectedValue(new Error("catalog temporarily unavailable"));
      } else {
        boundCatalog.mockResolvedValue({
          models: models.map((id) => ({ id, supportedEndpoints: ["/responses"] })), fetchedAt: new Date().toISOString(),
        });
      }
      // A deployment account that serves the model must not authorize its use
      // with a different, explicitly bound account that does not serve it.
      const globalCatalog = vi.spyOn(CopilotAuthManager.prototype, "listModels").mockResolvedValue({
        models: [{ id: "gpt-selected", supportedEndpoints: ["/responses"] }], fetchedAt: new Date().toISOString(),
      });
      const gate: CredentialScopeGateRunner = async (input) => {
        const result = await copilotGate()(input);
        if (result.kind !== "allowed") throw new Error("expected allowed fixture");
        return { ...result, resolution: { ...result.resolution, modelMapping: { model: "gpt-selected" } } };
      };
      const config = ownCredentialSetup({ ...(oauth ? createOAuthConfig() : createConfig()), ...CREDENTIAL_CONFIG });
      const sessions = createEnforceSessionManager(store, config, runner, undefined, undefined, gate,
        createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }));
      const authorize = vi.fn(async () => true);
      sessions.setAuthorizationValidator(authorize);
      try {
        if (oauth) await sessions.open(task);
        const socket = new FakeSocket();
        const launching = oauth
          ? sessions.attach(task.id, oauthUser(1, "alice"), socket)
          : sessions.open(task);
        if (models !== undefined && !models.includes("gpt-selected")) {
          const message = models.length === 0
            ? "当前 Copilot 账号没有可用的聊天模型"
            : "Copilot 目录中没有模型 gpt-selected";
          if (oauth) {
            await launching;
            expect(socket.close).toHaveBeenCalledWith(4409, "no_credential_bound");
          } else {
            await expect(launching).rejects.toThrow(message);
          }
          expect(runner.startInteractive).not.toHaveBeenCalled();
          expect((await store.getSession(task.id))?.status).toBe("CLOSED");
          expect(sessions.hasPendingProcess(task.id)).toBe(false);
          expect(sessions.hasActiveProcess(task.id)).toBe(false);
          expect(sessions.getAttachDetails(task.id)).toBeUndefined();
          authorize.mockClear();
          await sessions.revalidateAuthorizations();
          expect(authorize).not.toHaveBeenCalled();
          expect((await store.getLogs(task.id)).map((log) => log.message).join("\n")).toContain(message);
        } else {
          await launching;
          expect(runner.startInteractive).toHaveBeenCalledOnce();
          expect(runner.startInteractive).toHaveBeenCalledWith(expect.objectContaining({
            command: expect.arrayContaining(["-c", "model=gpt-selected"]),
          }));
        }
        expect(boundCatalog).toHaveBeenCalledOnce();
        expect(boundCatalog).toHaveBeenCalledWith("cred_new");
        expect(globalCatalog).not.toHaveBeenCalled();
      } finally {
        await sessions.close(task.id);
        vi.restoreAllMocks();
        resetWorkspaceLeasesForTests();
      }
    }
  });

  it("redacts a custom provider API key from interactive session output", async () => {
    const apiKey = "custom-provider-session-secret";
    const encryptionKey = Buffer.alloc(32, 9);
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), agent: "claude", containerId: undefined });
    await store.createCredential({
      id: "provider_1",
      method: "anthropic_messages",
      label: "provider",
      ownerGitlabUserId: 42,
      ownerUsername: "carol",
      encryptedMaterial: encryptCustomProviderSecret(
        { baseUrl: "https://provider.example/v1", apiKey },
        encryptionKey,
      ),
    });
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const gate: CredentialScopeGateRunner = async () => ({
      kind: "allowed",
      halt: false,
      resolution: {
        ok: true,
        credentialId: "provider_1",
        bindingId: "bind_1",
        ownerGitlabUserId: 42,
        ownerUsername: "carol",
        label: "provider",
        method: "anthropic_messages",
        modelMapping: { model: "claude-sonnet-5" },
        source: "project",
        exclusions: [],
      },
      attribution: { credentialId: "provider_1", ownerUsername: "carol", label: "provider", source: "project" },
    });
    const sessions = createEnforceSessionManager(store, ownCredentialSetup({
      ...createConfig(),
      gitlabUserTokenEncryptionKey: encryptionKey.toString("base64"),
    }), runner, undefined, undefined, gate);

    const opened = await sessions.open(task);
    process.emit("data", `provider echoed ${apiKey}\n`);
    const socket = new FakeSocket();
    await sessions.attach(task.id, opened.token, socket);

    expect(socket.sent.join("\n")).not.toContain(apiKey);
    expect(socket.sent.join("\n")).toContain("[REDACTED]");
    await sessions.close(task.id);
  });

  describe("custom gateway sessions through the gateway route (phase2 2.8 N7a)", () => {
    const apiKey = "custom-provider-real-key-stays-on-server";
    const encryptionKey = Buffer.alloc(32, 9);
    const allowedGate = (model = "claude-sonnet-5"): CredentialScopeGateRunner => async () => ({
      kind: "allowed",
      halt: false,
      resolution: {
        ok: true, credentialId: "provider_1", bindingId: "bind_1", ownerGitlabUserId: 42, ownerUsername: "carol", label: "provider",
        method: "anthropic_messages", modelMapping: { model }, source: "project", exclusions: [],
      },
      attribution: { credentialId: "provider_1", ownerUsername: "carol", label: "provider", source: "project" },
    });
    async function setup(options: { oauth?: boolean; backend?: "docker" | "ax"; issueFails?: boolean; adapter?: InteractiveSessionRuntime;
      apiKey?: string; model?: string } = {}) {
      const store = new InMemoryStore();
      const task = await store.createTask({ ...createReviewInput(), agent: "claude", containerId: undefined });
      await store.createCredential({
        id: "provider_1", method: "anthropic_messages", label: "provider", ownerGitlabUserId: 42, ownerUsername: "carol",
        encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://provider.example/v1", apiKey: options.apiKey ?? apiKey }, encryptionKey),
      });
      const config = ownCredentialSetup({ ...(options.oauth ? { ...createOAuthConfig(), ...CREDENTIAL_CONFIG } : createConfig()),
        runnerBackend: options.backend ?? "docker",
        gitlabUserTokenEncryptionKey: encryptionKey.toString("base64") });
      const tokens = createProxyTaskTokenService(store);
      const copilot = createCopilotCredentialDelivery({ tokens, config });
      const custom = createCustomCredentialDelivery({ tokens, config });
      const failing = { ...custom, issue: vi.fn(async () => { throw new Error("token table unavailable"); }) };
      const registry = createCredentialDeliveryRegistry([copilot, options.issueFails ? failing : custom]);
      const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
      const sessions = new SessionManager(store, config, runner, undefined, undefined, allowedGate(options.model), copilot, options.adapter, registry);
      return { store, task, tokens, runner, sessions };
    }

    it("starts a Docker session with the per-task token and the gateway URL, never the real key, and revokes it on close", async () => {
      const { task, tokens, runner, sessions } = await setup();

      await sessions.open(task);

      const env = vi.mocked(runner.startInteractive).mock.calls[0]![0].env!;
      expect(JSON.stringify(env)).not.toContain(apiKey);
      expect(env.ANTHROPIC_BASE_URL).toMatch(/\/proxy\/gateway\/provider_1\/claude$/);
      expect(await tokens.resolve(env.ANTHROPIC_API_KEY!)).toMatchObject({ credentialId: "provider_1", taskId: task.id });
      await sessions.close(task.id);
      expect(await tokens.resolve(env.ANTHROPIC_API_KEY!)).toBeUndefined();
    });

    it("refuses the session when the token cannot be issued, rather than handing over the real key", async () => {
      const { store, task, runner, sessions } = await setup({ issueFails: true });

      const error = await sessions.open(task).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SessionCredentialDeniedError);
      expect((error as SessionCredentialDeniedError).userMessage).toBe("自定义网关的代理令牌签发失败，本次会话未启动，请稍后重试");
      expect(runner.startInteractive).not.toHaveBeenCalled();
      expect((await store.getLogs(task.id)).map((log) => log.message).join("\n")).toContain("token table unavailable");
    });

    it.each(["docker", "ax"] as const)("closes the %s OAuth session when the custom gateway token cannot be issued", async (backend) => {
      const adapter: InteractiveSessionRuntime = { start: async (input) => {
        await input.resolveLaunch();
        throw new Error("unexpected AX launch");
      } };
      const { store, task, runner, sessions } = await setup({ oauth: true, backend, issueFails: true, adapter });
      const user = oauthUser(1, "alice");
      await sessions.open(task);
      const socket = new FakeSocket();

      await sessions.attach(task.id, user, socket);

      expect(socket.close).toHaveBeenCalledWith(4409, "custom_gateway_token_issue_failed");
      expect((await store.getSession(task.id))?.status).toBe("CLOSED");
      expect(runner.startInteractive).not.toHaveBeenCalled();

      const retry = new FakeSocket();
      await sessions.attach(task.id, user, retry);
      expect(retry.close).toHaveBeenCalledWith(4404, "No active session");
    });

    it("keeps another AX replica's claimed session and token when local issuance fails", async () => {
      const adapter: InteractiveSessionRuntime = { start: async (input) => {
        await input.resolveLaunch();
        throw new Error("unexpected AX launch");
      } };
      const { store, task, tokens, sessions } = await setup({ oauth: true, backend: "ax", issueFails: true, adapter });
      const user = oauthUser(1, "alice");
      await sessions.open(task);
      const sessionId = (await store.bindSessionUser(task.id, user.id, user.username))!.id;
      const winner = await tokens.issue({ taskId: task.id, credentialId: "provider_1",
        session: { id: sessionId, gitlabUserId: user.id, accessTokenExpiresAt: user.accessTokenExpiresAt } });
      const closeUnclaimed = vi.spyOn(store, "closeUnclaimedAxSession").mockResolvedValue(undefined);
      const socket = new FakeSocket();

      await expect(sessions.attach(task.id, user, socket)).rejects.toThrow("AX Session startup ownership could not be closed");

      expect(closeUnclaimed).toHaveBeenCalledWith(task.id, sessionId, user.id);
      expect(socket.close).not.toHaveBeenCalledWith(4409, "custom_gateway_token_issue_failed");
      expect((await store.getSession(task.id))?.status).toBe("OPEN");
      expect(await tokens.resolve(winner.token)).toMatchObject({ credentialId: "provider_1", taskId: task.id });
    });

    it("hands an AX session the per-task token, never the real key", async () => {
      let launch: InteractiveSessionLaunch | undefined;
      const adapter: InteractiveSessionRuntime = { start: async (input) => {
        launch = await input.resolveLaunch();
        throw new Error("stop before any AX call");
      } };
      const { task, tokens, sessions } = await setup({ oauth: true, backend: "ax", adapter });

      await sessions.open(task);
      await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket()).catch(() => undefined);

      expect(launch).toBeDefined();
      expect(launch!.actualProvider).toBe("custom");
      expect(JSON.stringify(launch)).not.toContain(apiKey);
      expect(launch!.proxyTokenHash).toBeDefined();
      expect(launch!.env.ANTHROPIC_BASE_URL).toMatch(/\/proxy\/gateway\/provider_1\/claude$/);
      // The attempt failed, so the token it issued is revoked.
      expect(await tokens.resolve(launch!.env.ANTHROPIC_API_KEY!)).toBeUndefined();
    });

    it("starts an AX session whose short upstream key (`test`) also appears in its model name (`test-model`)", async () => {
      let launch: InteractiveSessionLaunch | undefined;
      const adapter: InteractiveSessionRuntime = { start: async (input) => {
        launch = await input.resolveLaunch();
        throw new Error("stop before any AX call");
      } };
      const { task, sessions } = await setup({ oauth: true, backend: "ax", adapter, apiKey: "test", model: "test-model" });

      await sessions.open(task);
      await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket()).catch(() => undefined);

      // resolveLaunch returned (it did not throw "would hand an upstream secret"): the model keeps its name, the key is the token.
      expect(launch?.env.ANTHROPIC_MODEL).toBe("test-model");
      expect(launch?.env.ANTHROPIC_API_KEY).toMatch(/^ci-agent-task-/);
    });
  });

  it.each([
    { oauth: false, corruption: "rotated key" },
    { oauth: false, corruption: "damaged ciphertext" },
    { oauth: true, corruption: "rotated key" },
    { oauth: true, corruption: "damaged ciphertext" },
  ])("closes a custom-provider session on $corruption (OAuth=$oauth)", async ({ oauth, corruption }) => {
    const storedKey = Buffer.alloc(32, 9);
    // Both deployment keys are valid. A restarted server can accept the new
    // key while an existing provider row is still encrypted with the old one.
    const deploymentKey = corruption === "rotated key" ? Buffer.alloc(32, 8) : storedKey;
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), containerId: undefined });
    await store.createCredential({
      id: "provider_unreadable",
      method: "openai_responses",
      label: "provider",
      ownerGitlabUserId: 42,
      ownerUsername: "carol",
      encryptedMaterial: corruption === "damaged ciphertext"
        ? Buffer.from("damaged-ciphertext")
        : encryptCustomProviderSecret({ baseUrl: "https://provider.example/v1", apiKey: "test-provider-key" }, storedKey),
    });
    await store.createCredentialBinding({
      credentialId: "provider_unreadable",
      runnerAgent: "codex",
      modelMapping: { model: "test-model" },
      targetKind: "system",
      boundByUserId: 42,
    });
    const config: AppConfig = ownCredentialSetup({
      ...(oauth ? createOAuthConfig() : createConfig()),
      ...CREDENTIAL_CONFIG,
      gitlabUserTokenEncryptionKey: deploymentKey.toString("base64"),
    });
    const gate = createCredentialScopeGateRunner({
      store,
      gitlab: {
        getUser: async (id: number) => ({ id, state: "active" }),
        getProjectMemberAll: async () => ({ access_level: 40 }),
        getGroupMemberAll: async () => ({ access_level: 40 }),
      },
      cache: createCredentialResolverCache(),
      config,
    });
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, config, runner, undefined, undefined, gate);
    const authorize = vi.fn(async () => true);
    sessions.setAuthorizationValidator(authorize);
    try {
      if (oauth) {
        await sessions.open(task);
        const socket = new FakeSocket();
        await sessions.attach(task.id, oauthUser(1, "alice"), socket);
        expect(socket.close).toHaveBeenCalledWith(4409, "no_credential_bound");
      } else {
        await expect(sessions.open(task)).rejects.toBeInstanceOf(SessionCredentialDeniedError);
      }
      expect(runner.startInteractive).not.toHaveBeenCalled();
      expect((await store.getSession(task.id))?.status).toBe("CLOSED");
      expect(sessions.hasPendingProcess(task.id)).toBe(false);
      expect(sessions.hasActiveProcess(task.id)).toBe(false);
      expect(sessions.getAttachDetails(task.id)).toBeUndefined();
      await sessions.revalidateAuthorizations();
      expect(authorize).not.toHaveBeenCalled();
      expect((await store.getLogs(task.id)).map((log) => log.message).join("\n"))
        .toContain("自定义 Provider 凭证无法解密");
    } finally {
      await sessions.close(task.id);
    }
  });

  it("enforce + 闸门 fail-open（skipped）：回落 providers.json 口径，会话仍可开", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels();
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      undefined,
      async () => ({ kind: "skipped", halt: false }),
    );

    await sessions.open(task);

    // 没有 method 就没有可信路由依据；回落后仍由容器标签比对与注入断言兜底。
    expect(runner.startInteractive).toHaveBeenCalled();
    expect(launchCall(runner)?.env.OPENAI_API_KEY).toBeUndefined();
    await sessions.close(task.id);
  });

  it.each(["stamped", "slash", "different credential"] as const)(
    "keeps the native Docker session out of a token-only container and attaches only matching history (%s)",
    async (mode) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codex-gateway-session-"));
      const config = ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG, credentialsRoot: root, credentialsRootHost: root });
      const store = new InMemoryStore();
      const source = await store.createTask({ ...createReviewInput(), payload: { providerResolved: {
        actual: "custom", credentialId: mode === "different credential" ? "cred_old" : "cred_new", gateway: "codex-apikey",
      } } });
      await store.updateTask(source.id, { startedAt: new Date().toISOString(), status: "COMPLETED" });
      const task = mode === "stamped" ? source : await store.createTask({
        ...createReviewInput(), trigger: "SESSION_OPEN", payload: {},
      });
      const runner = runnerWithLabels({ "ci-agent.credential-id": "cred_new", [CODEX_GATEWAY_HISTORY_LABEL]: "true" });
      await store.createCredential({ ...credentialRow(), method: "apikey" });
      const history = path.join(root, "isolated-history");
      const release = vi.fn(async () => undefined);
      const prepare = vi.fn(async () => ({ home: history, sessionsHostPath: path.join(history, "sessions"), release }));
      const sessions = new SessionManager(store, config, runner, undefined, undefined, allowedGate("cred_new", "apikey"),
        undefined, undefined, undefined, { prepare });
      try {
        await sessions.open(task);
        const launch = launchCall(runner);
        expect(launch?.containerName).toBeUndefined();
        expect(launch?.volumeMounts).toContainEqual(expect.objectContaining({ source: path.join(root, "cred_new") }));
        const mount = launch?.volumeMounts.find(({ source }) => source === path.join(history, "sessions"));
        if (mode === "different credential") {
          expect(prepare).not.toHaveBeenCalled();
          expect(mount).toBeUndefined();
        } else {
          expect(prepare).toHaveBeenCalledWith("cred_new", { taskId: task.id, sessionId: (await store.getSession(task.id))?.id });
          expect(mount?.destination).toBe(path.posix.join(launch!.env.CODEX_HOME, "sessions"));
        }
      } finally {
        await sessions.close(task.id);
        const process = (runner.startInteractive as ReturnType<typeof vi.fn>).mock.results[0]?.value as FakeInteractiveProcess | undefined;
        process?.emit("close");
        expect(release).toHaveBeenCalledTimes(mode === "different credential" ? 0 : 1);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("refuses a mismatched container under enforce without naming the credential", async () => {    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels({ "ci-agent.credential-id": "cred_old" });
    vi.spyOn(store, "getCredential").mockResolvedValue(credentialRow());
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      undefined,
      allowedGate(),
    );

    await sessions.open(task);

    expect(launchCall(runner)?.containerName).toBeUndefined();
    const refusal = (await store.getLogs(task.id))
      .map((log) => log.message)
      .find((message) => message.includes("different credential"))!;
    // This log reaches project REPORTER+; the credential identity belongs in
    // the attribution line, which is scoped to the task detail.
    expect(refusal).not.toContain("cred_");
    expect(refusal).toContain("ephemeral");
    await sessions.close(task.id);
    vi.restoreAllMocks();
  });

  for (const [name, labels] of [["an empty label set", {}], ["no labels at all", undefined]] as const) {
    it(`reopens the retained workspace with scoped credentials when the container has ${name}`, async () => {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const runner = runnerWithLabels(labels);
      vi.spyOn(store, "getCredential").mockResolvedValue(credentialRow());
      const sessions = createEnforceSessionManager(
        store,
        ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
        runner,
        undefined,
        undefined,
        allowedGate(),
      );

      await sessions.open(task);

      const call = launchCall(runner);
      expect(call).toMatchObject({
        workspaceHostPath: task.workspacePath,
        env: { CODEX_HOME: "/run/secrets/codex-home" },
      });
      expect(call?.containerName).not.toBe(task.containerId);
      expect(call?.volumeMounts.filter(({ source }) =>
        source.startsWith("/opt/fe-agent/credentials/") || source.startsWith("/opt/fe-agent/secrets/"),
      )).toEqual([expect.objectContaining({
        source: "/opt/fe-agent/credentials/cred_new",
        destination: "/run/secrets/codex-home",
      })]);
      expect((await store.listAuditEvents({ taskId: task.id }))
        .some((event) => event.action === "credential_used" && event.credentialId === "cred_new")).toBe(true);
      await sessions.close(task.id);
      vi.restoreAllMocks();
    });
  }

  it("reopens an existing workspace when the labelled container lacks its credential mount", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels({ "ci-agent.credential-id": "cred_new" }, [task.workspacePath!]);
    vi.spyOn(store, "getCredential").mockResolvedValue(credentialRow());
    const sessions = createEnforceSessionManager(
      store, ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }), runner,
      undefined, undefined, allowedGate(),
    );

    await sessions.open(task);
    try {
      expect(launchCall(runner)).toMatchObject({
        containerName: undefined,
        workspaceHostPath: task.workspacePath,
        volumeMounts: expect.arrayContaining([
          expect.objectContaining({ source: "/opt/fe-agent/credentials/cred_new" }),
        ]),
      });
      expect((await store.getLogs(task.id)).some(log =>
        log.message.includes("is missing the credential mount selected for this session"),
      )).toBe(true);
    } finally {
      await sessions.close(task.id);
      vi.restoreAllMocks();
    }
  });

  it("closes the session row when the gate denies an open", async () => {
    // enforce + a missing binding is a routine path, not a race: leaving the
    // row OPEN for two hours makes the task page advertise a live terminal for
    // a task the caller has already marked FAILED.
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels();
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      undefined,
      blockedGate(),
    );

    await expect(sessions.open(task)).rejects.toBeInstanceOf(SessionCredentialDeniedError);

    expect(runner.startInteractive).not.toHaveBeenCalled();
    await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
    resetWorkspaceLeasesForTests();
  });

  it("does not re-resolve attribution through the standalone seam once the gate has run", async () => {
    // A gate that throws no longer launches at all (credential gate / injection
    // lookup error); it must not fall back to the standalone seam either.
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels();
    const seam = vi.fn(async () => ({
      credentialId: "cred_other",
      ownerUsername: "dave",
      label: "other",
      source: "system" as const,
    }));
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      seam,
      async () => { throw new Error("db hiccup"); },
    );

    const error = await sessions.open(task).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SessionCredentialDeniedError);
    expect((error as SessionCredentialDeniedError).reason).toBe("credential_lookup_error");
    expect(runner.startInteractive).not.toHaveBeenCalled();
    expect(seam).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.payload as { providerResolved?: unknown }).not.toHaveProperty("providerResolved");
    resetWorkspaceLeasesForTests();
  });

  it("pairs mounts with env on the ephemeral attach fallback under enforce", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels({ "ci-agent.credential-id": "cred_old" });
    vi.spyOn(store, "getCredential").mockResolvedValue(credentialRow());
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      undefined,
      allowedGate(),
    );

    await sessions.open(task);

    const call = launchCall(runner)!;
    expect(call.volumeMounts).toContainEqual(expect.objectContaining({
      source: "/opt/fe-agent/credentials/cred_new",
      destination: "/run/secrets/codex-home",
    }));
    expect(call.volumeMounts).not.toContainEqual(expect.objectContaining({
      source: "/opt/fe-agent/secrets/claude",
    }));
    expect(call.env).toMatchObject({ CODEX_HOME: "/run/secrets/codex-home" });
    expect(call.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(call.env).not.toHaveProperty("OPENCODE_CONFIG_DIR");
    await sessions.close(task.id);
    vi.restoreAllMocks();
  });

  it("pairs mounts with env on the OAuth path under enforce", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    vi.spyOn(store, "getCredential").mockResolvedValue(credentialRow());
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createOAuthConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      undefined,
      allowedGate(),
    );

    await sessions.open(task);
    await sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket());

    const call = launchCall(runner)!;
    expect(call.volumeMounts).toContainEqual(expect.objectContaining({
      source: "/opt/fe-agent/credentials/cred_new",
      destination: "/run/secrets/codex-home",
    }));
    expect(call.env).toMatchObject({ CODEX_HOME: "/run/secrets/codex-home" });
    expect(call.env).not.toHaveProperty("OPENCODE_CONFIG_DIR");
    await sessions.close(task.id);
    vi.restoreAllMocks();
  });

  it.each(["docker", "ax"] as const)("denies the %s OAuth session before starting anything and closes the socket 4409", async backend => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const proxy = createProxyTaskTokenService(store);
    const business = await proxy.issue({ taskId: task.id, credentialId: "business-credential" });
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createOAuthConfig(), ...CREDENTIAL_CONFIG, runnerBackend: backend }),
      runner,
      undefined,
      undefined,
      blockedGate(),
      proxy,
      backend === "ax" ? { start: async input => {
        await input.resolveLaunch();
        throw new Error("denied credentials must never launch an AX process");
      } } : undefined,
    );

    await sessions.open(task);
    const socket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), socket);

    expect(runner.startInteractive).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(4409, "no_credential_bound");
    expect((await store.getSession(task.id))?.status).toBe("CLOSED");
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
    if (backend === "ax") expect(await proxy.resolve(business.token)).toBeDefined();
    const audits = await store.listAuditEvents({ taskId: task.id });
    const denied = audits.find((event) => event.action === "credential_denied")!;
    expect(JSON.parse(denied.result as string)).toMatchObject({ reason: "no_binding" });
  });

  it("denies the OAuth session before starting anything and closes the socket 4409", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createOAuthConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      undefined,
      blockedGate(),
    );

    await sessions.open(task);
    const socket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), socket);

    expect(runner.startInteractive).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(4409, "no_credential_bound");
    const audits = await store.listAuditEvents({ taskId: task.id });
    const denied = audits.find((event) => event.action === "credential_denied")!;
    expect(JSON.parse(denied.result as string)).toMatchObject({ reason: "no_binding" });
  });

  it("rejects the token-path open with the gate's own note, posting none itself", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels();
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      undefined,
      // A retry a session has no queue to honour must degrade to a hard denial,
      // not leave the open hanging.
      async () => ({
        kind: "retry",
        halt: true,
        reason: "access_check_unavailable",
        delayMs: 30_000,
        nextRetryCount: 1,
        audit: {
          action: "credential_denied",
          source: "system",
          projectId: 123,
          result: JSON.stringify({ reason: "access_check_unavailable" }),
        },
        logLine: "凭证解析被拒：reason=access_check_unavailable",
      }),
    );

    const error = await sessions.open(task).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SessionCredentialDeniedError);
    expect((error as SessionCredentialDeniedError).reason).toBe("no_credential_bound");
    expect((error as SessionCredentialDeniedError).comment).toContain("/settings");
    expect(runner.startInteractive).not.toHaveBeenCalled();
  });

  it("rejects the open as a lookup error when the credential lookup blows up, and denies when it is simply gone", async () => {
    // A store hiccup is not "no credential" (different message, no rebinding
    // advice), but it no longer launches on the global credentials either.
    const failing = new InMemoryStore();
    const failingTask = await failing.createTask(createReviewInput());
    const failingRunner = runnerWithLabels();
    vi.spyOn(failing, "getCredential").mockRejectedValue(new Error("db down"));
    const failingSessions = createEnforceSessionManager(
      failing,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      failingRunner,
      undefined,
      undefined,
      allowedGate(),
    );

    const failure = await failingSessions.open(failingTask).catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(SessionCredentialDeniedError);
    expect((failure as SessionCredentialDeniedError).reason).toBe("credential_lookup_error");
    expect((failure as SessionCredentialDeniedError).userMessage).toContain("凭证门禁 / 凭证注入查询异常");
    expect((failure as SessionCredentialDeniedError).userMessage).toContain("/session open");
    expect((failure as SessionCredentialDeniedError).userMessage).not.toContain("未找到可用凭证");
    expect((failure as SessionCredentialDeniedError).userMessage).not.toContain("db down");
    expect((failure as SessionCredentialDeniedError).comment).toContain("凭证门禁 / 凭证注入查询异常");
    expect(failingRunner.startInteractive).not.toHaveBeenCalled();
    expect((await failing.getLogs(failingTask.id)).map((log) => log.message).join("\n"))
      .toContain("凭证注入查询异常，拒绝开启会话：db down");
    vi.restoreAllMocks();
    resetWorkspaceLeasesForTests();

    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels();
    vi.spyOn(store, "getCredential").mockResolvedValue(undefined);
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      runner,
      undefined,
      undefined,
      allowedGate(),
    );

    await expect(sessions.open(task)).rejects.toBeInstanceOf(SessionCredentialDeniedError);
    expect(runner.startInteractive).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("rejects the open as a lookup error when the gate itself blows up, on both session paths", async () => {
    // Sessions have no queue to retry on: a gate that cannot run rejects this
    // open with the credential gate / injection lookup error (the user reopens
    // later) instead of launching on the global credentials.
    {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const runner = runnerWithLabels({ "ci-agent.credential-id": "cred_old" });
      const sessions = createEnforceSessionManager(
        store,
        ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
        runner,
        undefined,
        undefined,
        async () => { throw new Error("bindings query timed out"); },
      );

      const error = await sessions.open(task).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SessionCredentialDeniedError);
      expect((error as SessionCredentialDeniedError).reason).toBe("credential_lookup_error");
      expect((error as SessionCredentialDeniedError).userMessage).toContain("凭证门禁 / 凭证注入查询异常");
      expect((error as SessionCredentialDeniedError).userMessage).not.toContain("bindings query timed out");
      expect(runner.startInteractive).not.toHaveBeenCalled();
      expect((await store.getLogs(task.id)).map((log) => log.message).join("\n"))
        .toContain("凭证门禁异常，拒绝开启会话：bindings query timed out");
      await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
      resetWorkspaceLeasesForTests();
    }

    {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
      const sessions = createEnforceSessionManager(
        store,
        ownCredentialSetup({ ...createOAuthConfig(), ...CREDENTIAL_CONFIG }),
        runner,
        undefined,
        undefined,
        async () => { throw new Error("bindings query timed out"); },
      );

      await sessions.open(task);
      const socket = new FakeSocket();
      await sessions.attach(task.id, oauthUser(1, "alice"), socket);

      expect(runner.startInteractive).not.toHaveBeenCalled();
      expect(socket.close).toHaveBeenCalledWith(4409, "credential_lookup_error");
      resetWorkspaceLeasesForTests();
    }
  });

  it("refuses to launch a copilot credential on the native route, on both session paths", async () => {
    // Under enforce the mounts are narrowed to the resolved credential, and a
    // copilot credential has no directory at all: without this check the
    // container comes up with neither a credential mount nor *_CONFIG_DIR and
    // fails later as a plain auth error, while the task record says
    // credential_used.
    const copilotRow = { ...credentialRow(), method: "copilot" as const };
    for (const oauth of [false, true]) {
      const store = new InMemoryStore();
      const task = await store.createTask(createReviewInput());
      const runner = oauth
        ? { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner
        : runnerWithLabels();
      vi.spyOn(store, "getCredential").mockResolvedValue(copilotRow);
      const sessions = createEnforceSessionManager(
        store,
        ownCredentialSetup({ ...(oauth ? createOAuthConfig() : createConfig()), ...CREDENTIAL_CONFIG }),
        runner,
        undefined,
        undefined,
        allowedGate(),
      );

      if (oauth) {
        await sessions.open(task);
        const socket = new FakeSocket();
        await sessions.attach(task.id, oauthUser(1, "alice"), socket);
        expect(socket.close).toHaveBeenCalledWith(4409, "no_credential_bound");
      } else {
        const error = await sessions.open(task).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(SessionCredentialDeniedError);
        // The cause (with its deployment detail) stays in the log; the message
        // the user and GitLab see does not carry it.
        expect((error as SessionCredentialDeniedError).userMessage).not.toContain("provider=");
      }
      expect(runner.startInteractive).not.toHaveBeenCalled();
      expect((await store.getLogs(task.id)).map((log) => log.message).join("\n"))
        .toContain("Copilot 代理");
      vi.restoreAllMocks();
      resetWorkspaceLeasesForTests();
    }
  });

  it("refuses a native credential with no host dir under enforce", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = runnerWithLabels();
    vi.spyOn(store, "getCredential").mockResolvedValue(credentialRow());
    const sessions = createEnforceSessionManager(
      store,
      // CREDENTIALS_ROOT_HOST unset: narrowing would mount nothing at all.
      ownCredentialSetup({ ...createConfig() }),
      runner,
      undefined,
      undefined,
      allowedGate(),
    );

    await expect(sessions.open(task)).rejects.toBeInstanceOf(SessionCredentialDeniedError);
    expect(runner.startInteractive).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    resetWorkspaceLeasesForTests();
  });

  it("records credential_used only once the process is actually up", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    vi.spyOn(store, "getCredential").mockResolvedValue(credentialRow());
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      runnerWithLabels({ "ci-agent.credential-id": "cred_new" }),
      undefined,
      undefined,
      allowedGate(),
    );

    await sessions.open(task);

    const used = (await store.listAuditEvents({ taskId: task.id }))
      .find((event) => event.action === "credential_used")!;
    expect(JSON.parse(used.result as string)).toMatchObject({
      source: "project",
      agent: "codex",
    });
    await sessions.close(task.id);
    vi.restoreAllMocks();
    resetWorkspaceLeasesForTests();

    const failing = new InMemoryStore();
    const failingTask = await failing.createTask(createReviewInput());
    vi.spyOn(failing, "getCredential").mockResolvedValue(credentialRow());
    const failingSessions = createEnforceSessionManager(
      failing,
      ownCredentialSetup({ ...createConfig(), ...CREDENTIAL_CONFIG }),
      {
        startInteractive: vi.fn(() => { throw new Error("image pull failed"); }),
        containerLaunch: vi.fn(async () => undefined),
      } as unknown as DockerAgentRunner,
      undefined,
      undefined,
      allowedGate(),
    );

    await expect(failingSessions.open(failingTask)).rejects.toThrow("image pull failed");
    expect((await failing.listAuditEvents({ taskId: failingTask.id }))
      .some((event) => event.action === "credential_used")).toBe(false);
    vi.restoreAllMocks();
  });
});
