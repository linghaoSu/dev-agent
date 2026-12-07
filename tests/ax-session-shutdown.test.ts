import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { SessionManager } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createSecretRedactor } from "../packages/shared/src/index.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";
import type { InteractiveSessionRuntime } from "../apps/server/src/ports/interactive-session-runtime.ts";
import type { AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { confirmedAxBusinessTask } from "./helpers/ax-console-session.ts";
import { enforceConfig, enforceSessionGate, seedSystemCredentials } from "./helpers/enforce-fixture.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
class Process extends EventEmitter {
  readonly write = vi.fn();
  readonly attach = vi.fn();
  readonly terminate = vi.fn(async () => { this.emit("close"); });
}
class Socket extends EventEmitter {
  readonly send = vi.fn();
  readonly close = vi.fn();
}
const user = (): AuthenticatedGitLabUser => ({ id: 1, username: "alice", scopes: ["api", "write_repository"],
  accessToken: "synthetic-token", accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
// Enforce, the only credential mode left after consolidation (enforce-fixture.ts).
const config = () => enforceConfig({ ...loadConfig({}), runnerBackend: "ax" as const,
  gitlabOAuthClientId: "synthetic-client", gitlabOAuthClientSecret: "synthetic-secret",
  gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64") });
/** The business task, with a codex system credential seeded in the same store. */
async function businessTask(store: InMemoryStore) {
  await seedSystemCredentials(store);
  return confirmedAxBusinessTask(store);
}
/** SessionManager's credential attribution resolver and scope gate (5th and 6th arguments). */
function sessionGate(store: InMemoryStore) {
  const { resolveCredentialAttribution, credentialScopeGate } = enforceSessionGate(store, config());
  return [resolveCredentialAttribution, credentialScopeGate] as const;
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
async function activeSession(detach: (() => Promise<void>) | null = async () => {}) {
  const store = new InMemoryStore(), task = await businessTask(store), process = new Process();
  const start = vi.fn<InteractiveSessionRuntime["start"]>(async () => ({ process, redactor: createSecretRedactor([]), ...(detach ? { detach } : {}) }));
  const sessions = new SessionManager(store, config(), {} as AgentRunner,
    undefined, ...sessionGate(store), undefined, { start });
  await sessions.open(task, user());
  const socket = new Socket();
  await sessions.attach(task.id, user(), socket);
  return { store, task, process, sessions, socket, start };
}

describe("AX Session shutdown detach", () => {
  it("drains an already-started attach without abort, Stop, CLOSED or a new expiry timer", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore(), task = await businessTask(store);
    const process = new Process(), entered = deferred<void>(), release = deferred<void>();
    const detach = vi.fn(async () => {});
    let signal: AbortSignal | undefined;
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async input => {
      signal = input.signal; entered.resolve(); await release.promise;
      return { process, redactor: createSecretRedactor([]), detach };
    });
    const sessions = new SessionManager(store, config(), {} as AgentRunner,
      undefined, ...sessionGate(store), undefined, { start });
    await sessions.open(task, user());
    const before = await store.getSession(task.id), originalTask = await store.getTask(task.id);
    const socket = new Socket(), attaching = sessions.attach(task.id, user(), socket);
    await entered.promise;
    let drained = false;
    const shutdown = sessions.shutdownAxSessions();
    shutdown.then(() => { drained = true; });
    expect(signal?.aborted).toBe(false);
    await Promise.resolve();
    expect(drained).toBe(false);
    release.resolve();
    await Promise.all([attaching, shutdown]);
    expect(detach).toHaveBeenCalledOnce();
    expect(process.terminate).not.toHaveBeenCalled();
    expect(process.attach).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(await store.getSession(task.id)).toEqual(before);
    expect(await store.getTask(task.id)).toEqual(originalTask);
    socket.emit("message", Buffer.from("must not reach Guest"), true);
    expect(process.write).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(1012, "Server is restarting; reconnect");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("fences active input immediately and shares one drain while preserving OPEN, expiry and the original Task", async () => {
    vi.useFakeTimers();
    const entered = deferred<void>(), release = deferred<void>();
    const detach = vi.fn(async () => { entered.resolve(); await release.promise; });
    const f = await activeSession(detach), before = await f.store.getSession(f.task.id), original = await f.store.getTask(f.task.id);
    f.socket.emit("message", Buffer.from("before drain"), true);
    expect(f.process.write).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    const shutdown = f.sessions.shutdownAxSessions();
    expect(f.sessions.shutdownAxSessions()).toBe(shutdown);
    f.socket.emit("message", Buffer.from("after drain"), true);
    expect(f.process.write).toHaveBeenCalledOnce();
    await entered.promise;
    const late = new Socket();
    await f.sessions.attach(f.task.id, user(), late);
    expect(late.close).toHaveBeenCalledWith(1012, "Server is restarting; reconnect");
    await expect(f.sessions.open(f.task, user())).rejects.toMatchObject({ statusCode: 503 });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(f.process.terminate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    release.resolve(); await shutdown;
    expect(detach).toHaveBeenCalledOnce();
    expect(f.sessions.hasActiveProcess(f.task.id)).toBe(true);
    expect(await f.store.getSession(f.task.id)).toEqual(before);
    expect(await f.store.getTask(f.task.id)).toEqual(original);
  });

  it("rejects an AX handle without safe detach instead of falling back to termination", async () => {
    vi.useFakeTimers();
    const f = await activeSession(null), before = await f.store.getSession(f.task.id);
    await expect(f.sessions.shutdownAxSessions()).rejects.toThrow("cannot safely detach");
    expect(f.process.terminate).not.toHaveBeenCalled();
    expect(await f.store.getSession(f.task.id)).toEqual(before);
  });

  it("tracks an attach before its first database await and never starts Guest after the admission fence", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore(), task = await businessTask(store), start = vi.fn<InteractiveSessionRuntime["start"]>();
    const sessions = new SessionManager(store, config(), {} as AgentRunner,
      undefined, ...sessionGate(store), undefined, { start });
    await sessions.open(task, user());
    const before = await store.getSession(task.id), entered = deferred<void>(), release = deferred<void>();
    const read = store.getSession.bind(store);
    vi.spyOn(store, "getSession").mockImplementationOnce(async id => { entered.resolve(); await release.promise; return read(id); });
    const socket = new Socket(), attaching = sessions.attach(task.id, user(), socket);
    await entered.promise;
    let drained = false;
    const shutdown = sessions.shutdownAxSessions().then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false);
    release.resolve(); await Promise.all([attaching, shutdown]);
    expect(start).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(1012, "Server is restarting; reconnect");
    expect(await store.getSession(task.id)).toEqual(before);
  });

  it("does not bind input or send ready when drain begins during the final attach identity read", async () => {
    vi.useFakeTimers();
    const detach = vi.fn(async () => {}), f = await activeSession(detach);
    const entered = deferred<void>(), release = deferred<void>(), read = f.store.getSession.bind(f.store);
    let reads = 0;
    vi.spyOn(f.store, "getSession").mockImplementation(async id => {
      if (++reads === 2) { entered.resolve(); await release.promise; }
      return read(id);
    });
    const socket = new Socket(), attaching = f.sessions.attach(f.task.id, user(), socket, { terminalProtocol: "ci-agent-terminal.v2" });
    await entered.promise;
    const shutdown = f.sessions.shutdownAxSessions();
    release.resolve(); await Promise.all([attaching, shutdown]);
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.listenerCount("message")).toBe(0);
    expect(socket.close).toHaveBeenCalledWith(1012, "Server is restarting; reconnect");
    expect(detach).toHaveBeenCalledOnce();
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.process.terminate).not.toHaveBeenCalled();
  });

  it("waits a public close already entered before its first store await without issuing another termination", async () => {
    vi.useFakeTimers();
    const detach = vi.fn(async () => {}), f = await activeSession(detach), before = (await f.store.getSession(f.task.id))!;
    const entered = deferred<void>(), release = deferred<void>(), close = f.store.closeSession.bind(f.store);
    vi.spyOn(f.store, "closeSession").mockImplementationOnce(async (...args) => { entered.resolve(); await release.promise; return close(...args); });
    const closing = f.sessions.close(f.task.id, before);
    await entered.promise;
    let drained = false;
    const shutdown = f.sessions.shutdownAxSessions().then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false);
    release.resolve(); await Promise.all([closing, shutdown]);
    expect(f.process.terminate).toHaveBeenCalledOnce();
    expect(detach).not.toHaveBeenCalled();
    expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
  });

  it("also drains a replaced unconfirmed handle whose original IO may still be pending", async () => {
    vi.useFakeTimers();
    const oldDetach = vi.fn(async () => {}), newDetach = vi.fn(async () => {}), f = await activeSession(oldDetach);
    const original = await f.store.getSession(f.task.id), replacement = new Process();
    f.process.emit("transportError", new Error("lost input reply"));
    f.start.mockResolvedValueOnce({ process: replacement, redactor: createSecretRedactor([]), detach: newDetach });
    await f.sessions.attach(f.task.id, user(), new Socket());
    await f.sessions.shutdownAxSessions();
    expect(oldDetach).toHaveBeenCalledOnce(); expect(newDetach).toHaveBeenCalledOnce();
    expect(f.process.terminate).not.toHaveBeenCalled(); expect(replacement.terminate).not.toHaveBeenCalled();
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(await f.store.getSession(f.task.id)).toEqual(original);
  });

  it("waits an already-issued observational log write before detaching the backend handle", async () => {
    vi.useFakeTimers();
    const detach = vi.fn(async () => {}), f = await activeSession(detach), entered = deferred<void>(), release = deferred<void>();
    const log = f.store.addLog.bind(f.store);
    vi.spyOn(f.store, "addLog").mockImplementationOnce(async (...args) => { entered.resolve(); await release.promise; return log(...args); });
    f.process.emit("transportError", new Error("input reply unknown"));
    await entered.promise;
    let drained = false;
    const shutdown = f.sessions.shutdownAxSessions().then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false); expect(detach).not.toHaveBeenCalled();
    release.resolve(); await shutdown;
    expect(detach).toHaveBeenCalledOnce(); expect(f.process.terminate).not.toHaveBeenCalled();
    expect((await f.store.getSession(f.task.id))?.status).toBe("OPEN");
  });

  it("finishes authorization revalidation in an expiry round admitted before shutdown", async () => {
    vi.useFakeTimers();
    const detach = vi.fn(async () => {}), f = await activeSession(detach), entered = deferred<void>(), release = deferred<void>();
    vi.spyOn(f.store, "closeExpiredOpenSessions").mockImplementationOnce(async () => { entered.resolve(); await release.promise; return []; });
    const authorized = vi.fn(async () => false);
    f.sessions.setAuthorizationValidator(authorized);
    f.sessions.startExpirySweep();
    await vi.advanceTimersByTimeAsync(60_000); await entered.promise;
    const shutdown = f.sessions.shutdownAxSessions();
    release.resolve(); await shutdown;
    expect(authorized).toHaveBeenCalledOnce();
    expect(f.process.terminate).toHaveBeenCalledOnce();
    expect(detach).not.toHaveBeenCalled();
    expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits unknown launch failure without aborting or replaying it and retains the OPEN row", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore(), task = await businessTask(store), entered = deferred<void>(), release = deferred<void>();
    const failure = Object.assign(new Error("unknown native launch outcome"), { axSessionRuntimeRetained: true });
    let signal: AbortSignal | undefined;
    const start = vi.fn<InteractiveSessionRuntime["start"]>(async input => { signal = input.signal; entered.resolve(); await release.promise; throw failure; });
    const sessions = new SessionManager(store, config(), {} as AgentRunner,
      undefined, ...sessionGate(store), undefined, { start });
    await sessions.open(task, user());
    const before = await store.getSession(task.id), attaching = sessions.attach(task.id, user(), new Socket());
    const rejected = expect(attaching).rejects.toBe(failure);
    await entered.promise;
    const shutdown = sessions.shutdownAxSessions();
    expect(signal?.aborted).toBe(false);
    release.resolve(); await Promise.all([rejected, shutdown]);
    expect(start).toHaveBeenCalledOnce();
    expect(await store.getSession(task.id)).toEqual(before);
  });

  it("leaves Docker admission and its expiry sweep unchanged", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore(), sessions = new SessionManager(store,
      enforceConfig({ ...loadConfig({}), runnerBackend: "docker" as const }), {} as AgentRunner);
    const expire = vi.spyOn(store, "closeExpiredOpenSessions");
    sessions.startExpirySweep();
    expect(vi.getTimerCount()).toBe(1);
    await sessions.shutdownAxSessions();
    expect(vi.getTimerCount()).toBe(1);
    await sessions.closeExpired();
    expect(expire).toHaveBeenCalledOnce();
    await sessions.stopExpirySweep();
    expect(vi.getTimerCount()).toBe(0);
  });
});
