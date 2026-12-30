import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { EventEmitter } from "node:events";
import { execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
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
} from "../apps/server/src/credential-delivery.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";
import { enforceCredentialId, enforceSessionGate, ownCredentialSetup } from "./helpers/enforce-fixture.ts";
import { createCredentialScopeGateRunner, type CredentialScopeGateRunner } from "../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { InMemoryStore, type RunPreferenceScope } from "../apps/server/src/store.ts";
import { resetMirrorDegradedForTests } from "../apps/server/src/run-preference.ts";
import { CopilotAuthManager } from "../apps/server/src/provider-auth.ts";
import { resetWorkspaceLeasesForTests, tryAcquireMergeRequestLease, tryAcquireWorkspaceLease } from "../apps/server/src/workspace-lease.ts";
import { InteractiveExecutableUnavailableError, InteractiveProcess, type DockerAgentRunner, type InteractiveSessionOptions } from "../packages/runner/src/index.ts";
import { buildInteractiveTerminalScript } from "../packages/runner/src/launch-command.ts";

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

  async function resizeFixture(supported: boolean | "verified-no-tty" = true) {
    const store = new InMemoryStore();
    const input = createReviewInput();
    const task = await store.createTask(input);
    const process = Object.assign(new FakeInteractiveProcess(), { prepareTerminalResize: vi.fn(async () => supported),
      resize: vi.fn(async (cols: number, rows: number, authorize?: () => Promise<void>) => { await authorize?.(); return { cols, rows }; }) });
    const runner = { startInteractive: () => process } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);
    await sessions.open(task);
    return { store, task, process, sessions };
  }

  it("records only supported transport error categories", async () => {
    const f = await resizeFixture();
    try {
      await f.sessions.attach(f.task.id, oauthUser(1, "alice"), new FakeSocket(), { terminalProtocol: "ci-agent-terminal.v2" });
      const message = "Interactive session transport is unconfirmed; reconnect or close to reconcile the saved process";
      for (const category of ["terminal_output", "idle_monitor", "not-public", new Error("private")]) {
        f.process.emit("transportError", category);
      }
      await vi.waitFor(async () => {
        const logged = (await f.store.getLogs(f.task.id)).map(log => log.message).filter(text => text.startsWith(message));
        expect(logged).toEqual([message + " (terminal_output)", message + " (idle_monitor)", message, message]);
      });
    } finally { await f.sessions.close(f.task.id); }
  });

  it("acknowledges exact readback only for capable opted-in Docker attachments", async () => {
    const f = await resizeFixture(true), legacy = new FakeSocket(), socket = new FakeSocket();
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
    const f = await resizeFixture(true), current = new FakeSocket(), closed = new FakeSocket();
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

  it("shares the native idle deadline with verified current and later terminal attachments", async () => {
    const f = await resizeFixture(true);
    const first = new FakeSocket(), later = new FakeSocket(), guest = new FakeSocket(), reconnect = new FakeSocket();
    const user = oauthUser(1, "alice");
    const protocol = { terminalProtocol: "ci-agent-terminal.v2" } as const;
    const generation = "01912345-6789-7000-8080-000000000001";
    const closeAt = Date.now() + 300_000;
    let warning = { generation, sequence: 0, closeAt: null as number | null };
    Object.assign(f.process, { getIdleWarning: () => warning });
    try {
      await f.sessions.attach(f.task.id, user, first, protocol);
      warning = { generation, sequence: 1, closeAt };
      f.process.emit("idleWarning");
      await f.sessions.attach(f.task.id, user, later, protocol);
      await f.sessions.attach(f.task.id, oauthUser(2, "guest"), guest, protocol);
      for (const socket of [first, later]) {
        expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: "data", idleWarning: warning });
      }
      expect(guest.sent).toEqual([]);
      warning = { generation, sequence: 2, closeAt: null };
      f.process.emit("idleWarning");
      for (const socket of [first, later]) {
        expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: "data", idleWarning: warning });
      }
      first.emit("close");
      await f.sessions.attach(f.task.id, user, reconnect, protocol);
      expect(reconnect.sent.map(message => JSON.parse(message))).toEqual([{ type: "ready" }]);
      expect(f.process.listenerCount("idleWarning")).toBe(2);
    } finally { await f.sessions.close(f.task.id); }
  });

  it("uses the owned async writer only for authorized terminal input", async () => {
    const f = await resizeFixture(), socket = new FakeSocket();
    const writeUserInput = vi.fn(async (_data: string | Buffer) => undefined);
    Object.assign(f.process, { writeUserInput });
    try {
      await f.sessions.attach(f.task.id, oauthUser(1, "alice"), socket, { terminalProtocol: "ci-agent-terminal.v2", terminalResize: true });
      socket.emit("message", JSON.stringify({ type: "resize", sequence: 1, cols: 120, rows: 40 }), false);
      await vi.waitFor(() => expect(socket.sent).toContain(JSON.stringify({ type: "resized", sequence: 1, cols: 120, rows: 40 })));
      socket.emit("message", JSON.stringify({ type: "wheel", data: "\u001b[A" }), false);
      socket.emit("message", JSON.stringify({ type: "input", data: "user text" }), false);
      expect(writeUserInput).toHaveBeenCalledOnce();
      expect(writeUserInput).toHaveBeenCalledWith("user text");
      expect(f.process.write).toHaveBeenCalledOnce();
      expect(f.process.write).toHaveBeenCalledWith("\u001b[A", { kind: "wheel" });
      writeUserInput.mockRejectedValueOnce(new Error("lease ended"));
      socket.emit("message", JSON.stringify({ type: "input", data: "rejected" }), false);
      await vi.waitFor(() => expect(socket.close).toHaveBeenCalledWith(1011, "Session input is closed or unconfirmed; reconnect"));
      expect(f.process.write).toHaveBeenCalledOnce();
    } finally { await f.sessions.close(f.task.id); }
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
      secretEnv: { GITLAB_TOKEN: "alice-token", CI_AGENT_GLAB_TOKEN: expect.stringMatching(/^ci-agent-glab-/) },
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

  it("records the exact Docker Session when its own timer reaches the deadline", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(async () => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);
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

  it("shares one OAuth process start across concurrent attaches by the same user", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const process = new FakeInteractiveProcess();
    const runner = { startInteractive: vi.fn(() => process) } as unknown as DockerAgentRunner;
    const sessions = createEnforceSessionManager(store, createOAuthConfig(), runner);

    await sessions.open(task);
    await Promise.all([
      sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket()),
      sessions.attach(task.id, oauthUser(1, "alice"), new FakeSocket()),
    ]);

    expect(runner.startInteractive).toHaveBeenCalledTimes(1);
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

    // An otherwise reusable container can still inherit retired browser settings.
    const legacyTask = await store.createTask({ ...createReviewInput(), agent: "codex" });
    const legacyRunner = {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
      containerLaunch: vi.fn(async () => ({
        image: "runner:latest", agent: "codex", running: true, legacyBrowserEnv: true,
        labels: { "ci-agent.credential-id": enforceCredentialId("codex") },
      })),
    } as unknown as DockerAgentRunner;
    const legacySessions = createEnforceSessionManager(store, createConfig(), legacyRunner);
    await legacySessions.open(legacyTask);
    expect(legacyRunner.startInteractive).toHaveBeenCalledWith(expect.objectContaining({ containerName: undefined }));
    await legacySessions.closeExpired(new Date(Date.now() + 3 * 60 * 60 * 1000));

    // Same image AND same agent → the retained container is the right place to exec into.
    const matching = await store.createTask({ ...createReviewInput(), agent: "codex" });
    const matchingRunner = {
      startInteractive: vi.fn(() => new FakeInteractiveProcess()),
      containerLaunch: vi.fn(async () => ({
        image: "runner:latest", agent: "codex", running: true,
        labels: { "ci-agent.credential-id": enforceCredentialId("codex") },
      })),
    } as unknown as DockerAgentRunner;
    await createEnforceSessionManager(store, createConfig(), matchingRunner).open(matching);
    expect(matchingRunner.startInteractive).toHaveBeenCalledWith(
      expect.objectContaining({ containerName: "ci-agent-mr-123-45" }),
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

  it("preserves CLI binary mouse and split UTF8 input through the Docker transport while declining unconfirmed resize", async () => {
    const store = new InMemoryStore(), task = await store.createTask(createReviewInput());
    const received: Array<string | Buffer> = [];
    const write = (data: string | Buffer) => { received.push(data); };
    const child = new EventEmitter();
    Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write },
      kill: () => { child.emit("close", 0); return true; } });
    const process = new InteractiveProcess(child as unknown as ChildProcessWithoutNullStreams);
    const sessions = createEnforceSessionManager(store, { ...createOAuthConfig(), runnerBackend: "docker" },
      { startInteractive: () => process } as unknown as DockerAgentRunner);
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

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

  it.each([
    { agent: "codex", oauth: true }, { agent: "codex", oauth: false },
    { agent: "claude", oauth: true }, { agent: "opencode", oauth: true },
  ] as const)("passes instructions once to $agent, OAuth $oauth, without typing in the terminal", async ({ agent, oauth }) => {
    const store = new InMemoryStore();
    const task = await store.createTask({ ...createReviewInput(), agent });
    const projectPrompt = "Synthetic '$NAME' with \"quotes\"\n$(echo unsafe) `echo unsafe`";
    await store.updateGroupSettings("group", { promptLanguage: "en" });
    if (agent === "opencode") {
      await store.upsertRunPreference({ scopeKind: "group", scopeRef: "group" }, {
        perAgent: { opencode: { model: "synthetic/model" } },
      });
    }
    await store.updateProjectSettings(123, { projectPrompt });
    const child = new FakeInteractiveProcess();
    const startInteractive = vi.fn((_launch: InteractiveSessionOptions) => child);
    const sessions = createEnforceSessionManager(store, ownCredentialSetup(oauth ? createOAuthConfig() : createConfig()),
      { startInteractive } as unknown as DockerAgentRunner);
    const opened = await sessions.open(task);
    try {
      const identity = oauth ? oauthUser(1, "alice") : opened.token;
      await sessions.attach(task.id, identity, new FakeSocket());
      await store.updateProjectSettings(123, { projectPrompt: "replacement", promptLanguage: "zh-CN" });
      await sessions.attach(task.id, identity, new FakeSocket());
      expect(startInteractive).toHaveBeenCalledOnce();
      expect(child.write).not.toHaveBeenCalled();
      const { command, env } = startInteractive.mock.calls[0]![0];
      const probe = [
        "const file = process.env.CI_AGENT_SESSION_INSTRUCTIONS_FILE",
        "console.log(JSON.stringify({ args: process.argv.slice(1), file, text: file && require('fs').readFileSync(file,'utf8'), raw: process.env.CI_AGENT_SESSION_INSTRUCTIONS }))",
      ].join("\n");
      const script = buildInteractiveTerminalScript([process.execPath, "-e", probe, "--", ...command!.slice(1)],
        undefined, undefined, false, agent);
      expect(script).not.toContain("Synthetic");
      const { args, text, file, raw } = JSON.parse(execFileSync("sh", ["-c", script], {
        encoding: "utf8", env: { PATH: process.env.PATH, CI_AGENT_SESSION_INSTRUCTIONS: env!.CI_AGENT_SESSION_INSTRUCTIONS },
      }));
      expect(raw).toBeUndefined();
      if (agent === "codex") expect(args.slice(0, 4)).toEqual(["--yolo", "-c", expect.stringMatching(/^developer_instructions=/), "resume"]);
      if (agent === "claude") expect(args.at(-2)).toBe("--append-system-prompt");
      if (agent === "opencode") {
        expect(args).toContain("synthetic/model");
        expect(JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).instructions).toContain("{env:CI_AGENT_SESSION_INSTRUCTIONS_FILE}");
        await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
      }
      const instructions = agent === "codex" ? JSON.parse(args[2].slice("developer_instructions=".length))
        : agent === "claude" ? args.at(-1) : text;
      expect(instructions).toContain(projectPrompt);
      expect(instructions.match(/## Project instructions/g)).toHaveLength(1);
      expect(instructions.match(/in English/g)).toHaveLength(1);
      expect(instructions).not.toMatch(/replacement|Playwright|project-run/);
    } finally {
      await sessions.close(task.id);
    }
  });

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
    expect(vi.mocked(runner.startInteractive).mock.calls[0]![0].env).not.toHaveProperty("CI_AGENT_SESSION_INSTRUCTIONS");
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
    async function setup(options: { oauth?: boolean; issueFails?: boolean;
      apiKey?: string; model?: string } = {}) {
      const store = new InMemoryStore();
      const task = await store.createTask({ ...createReviewInput(), agent: "claude", containerId: undefined });
      await store.createCredential({
        id: "provider_1", method: "anthropic_messages", label: "provider", ownerGitlabUserId: 42, ownerUsername: "carol",
        encryptedMaterial: encryptCustomProviderSecret({ baseUrl: "https://provider.example/v1", apiKey: options.apiKey ?? apiKey }, encryptionKey),
      });
      const config = ownCredentialSetup({ ...(options.oauth ? { ...createOAuthConfig(), ...CREDENTIAL_CONFIG } : createConfig()),
        runnerBackend: "docker" as const,
        gitlabUserTokenEncryptionKey: encryptionKey.toString("base64") });
      const tokens = createProxyTaskTokenService(store);
      const copilot = createCopilotCredentialDelivery({ tokens, config });
      const custom = createCustomCredentialDelivery({ tokens, config });
      const failing = { ...custom, issue: vi.fn(async () => { throw new Error("token table unavailable"); }) };
      const registry = createCredentialDeliveryRegistry([copilot, options.issueFails ? failing : custom]);
      const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
      const sessions = new SessionManager(store, config, runner, undefined, undefined, allowedGate(options.model), copilot, registry);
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

    it("closes the Docker OAuth session when the custom gateway token cannot be issued", async () => {
      const { store, task, runner, sessions } = await setup({ oauth: true, issueFails: true });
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
        undefined, undefined, { prepare });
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

  it("denies the Docker OAuth session before starting anything and closes the socket 4409", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const proxy = createProxyTaskTokenService(store);
    const sessions = createEnforceSessionManager(
      store,
      ownCredentialSetup({ ...createOAuthConfig(), ...CREDENTIAL_CONFIG, runnerBackend: "docker" }),
      runner,
      undefined,
      undefined,
      blockedGate(),
      proxy,
    );

    await sessions.open(task);
    const socket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), socket);

    expect(runner.startInteractive).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(4409, "no_credential_bound");
    expect((await store.getSession(task.id))?.status).toBe("CLOSED");
    expect(sessions.hasActiveProcess(task.id)).toBe(false);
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
