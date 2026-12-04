import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { startCredentialOwnerSweep } from "../apps/server/src/credential-owner-sweep.ts";
import { PROCESS_RECLAIM_INTERVAL_MS, startProcessTaskReclaim } from "../apps/server/src/reconciliation.ts";
import { startStoredStateRetentionSweep } from "../apps/server/src/retention.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";
import { InMemoryStore, type TaskStore } from "../apps/server/src/store.ts";
import { ArtifactService } from "../apps/server/src/artifacts/service.ts";
import type { Task } from "../packages/shared/src/index.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("background sweep stop drain", () => {
  it("logs an unavailable expiry scan and still runs authorization revalidation", async () => {
    vi.useFakeTimers();
    const config = loadConfig({ STORE_RETENTION_SWEEP_INTERVAL_MS: "1000" });
    const sessions = createEnforceSessionManager(new InMemoryStore(), config, {} as AgentRunner);
    vi.spyOn(sessions, "closeExpired").mockRejectedValue(new Error("database unavailable"));
    const revalidate = vi.spyOn(sessions, "revalidateAuthorizations").mockResolvedValue(undefined);
    const warn = vi.fn();
    sessions.startExpirySweep({ warn });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith({ stage: "expiry-scan" },
        "Could not scan expired Sessions; authorization revalidation will continue");
      expect(revalidate).toHaveBeenCalledOnce();
    } finally {
      await sessions.stopExpirySweep();
    }
  });

  it("retention stop waits for native retirement and the rest of the current round", async () => {
    vi.useFakeTimers();
    const retirement = deferred<void>();
    const retireRemoteSandboxes = vi.fn(() => retirement.promise);
    const applyRetention = vi.fn().mockResolvedValue({});
    const config = loadConfig({ STORE_RETENTION_SWEEP_INTERVAL_MS: "1000" });
    config.browserArtifactRoot = undefined;
    const stop = startStoredStateRetentionSweep({
      store: { applyRetention } as unknown as TaskStore,
      config, retireRemoteSandboxes, runImmediately: true,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(retireRemoteSandboxes).toHaveBeenCalledTimes(1);
      let drained = false;
      const pending = stop();
      expect(stop()).toBe(pending);
      const drain = Promise.resolve(pending).then(() => { drained = true; });
      expect(vi.getTimerCount()).toBe(0);
      await Promise.resolve();
      expect(drained).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      expect(retireRemoteSandboxes).toHaveBeenCalledTimes(1);
      retirement.resolve();
      await drain;
      expect(applyRetention).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(retireRemoteSandboxes).toHaveBeenCalledTimes(1);
    } finally {
      retirement.resolve();
      stop();
    }
  });

  it("Session stop waits for both expiry cleanup and pending authorization revalidation", async () => {
    vi.useFakeTimers();
    const expiry = deferred<string[]>();
    const authorization = deferred<void>();
    const config = loadConfig({ STORE_RETENTION_SWEEP_INTERVAL_MS: "1000" });
    const sessions = createEnforceSessionManager(new InMemoryStore(), config, {} as AgentRunner);
    const closeExpired = vi.spyOn(sessions, "closeExpired").mockImplementation(() => expiry.promise);
    const revalidate = vi.spyOn(sessions, "revalidateAuthorizations").mockImplementation(() => authorization.promise);
    sessions.startExpirySweep();
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(closeExpired).toHaveBeenCalledTimes(1);
      let drained = false;
      const pending = sessions.stopExpirySweep();
      expect(sessions.stopExpirySweep()).toBe(pending);
      const drain = Promise.resolve(pending).then(() => { drained = true; });
      expect(vi.getTimerCount()).toBe(0);
      await Promise.resolve();
      expect(drained).toBe(false);
      expiry.resolve([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(drained).toBe(false);
      authorization.resolve();
      await drain;
      await vi.advanceTimersByTimeAsync(5000);
      expect(closeExpired).toHaveBeenCalledTimes(1);
      expect(revalidate).toHaveBeenCalledTimes(1);
    } finally {
      expiry.resolve([]);
      authorization.resolve();
      sessions.stopExpirySweep();
    }
  });

  it("retention stop waits for the current round and starts no later round", async () => {
    vi.useFakeTimers();
    const round = deferred<Record<string, never>>();
    const applyRetention = vi.fn(() => round.promise);
    const config = loadConfig({ STORE_RETENTION_SWEEP_INTERVAL_MS: "1000" });
    config.browserArtifactRoot = undefined;
    const stop = startStoredStateRetentionSweep({
      store: { applyRetention } as unknown as TaskStore,
      config, runImmediately: true,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(applyRetention).toHaveBeenCalledTimes(1);
      let drained = false;
      const pending = stop();
      expect(stop()).toBe(pending);
      const drain = Promise.resolve(pending).then(() => { drained = true; });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(drained).toBe(false);
      round.resolve({});
      await drain;
      await vi.advanceTimersByTimeAsync(5000);
      expect(applyRetention).toHaveBeenCalledTimes(1);
    } finally {
      round.resolve({});
      stop();
    }
  });

  it("credential stop waits for an already-started invalidation and prevents later rounds", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    await store.createCredential({ agent: "codex", method: "apikey", label: "sweep-stop",
      ownerGitlabUserId: 7, ownerUsername: "alice" } as never);
    const invalidation = deferred<void>();
    const onCredentialDisabled = vi.fn(() => invalidation.promise);
    const getUser = vi.fn(async () => ({ state: "blocked" }));
    const stop = startCredentialOwnerSweep({
      store, gitlab: { getUser }, onCredentialDisabled,
      config: { credentialOwnerSweep: {
        enabled: true, initialDelayMs: 1000, intervalMs: 1000,
      } },
    });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(onCredentialDisabled).toHaveBeenCalledTimes(1);
      const pending = stop();
      expect(stop()).toBe(pending);
      let drained = false;
      const drain = pending.then(() => { drained = true; });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(drained).toBe(false);
      invalidation.resolve();
      await drain;
      await vi.advanceTimersByTimeAsync(5000);
      expect(getUser).toHaveBeenCalledTimes(1);
      expect(onCredentialDisabled).toHaveBeenCalledTimes(1);
    } finally {
      invalidation.resolve();
      stop();
    }
  });

  it("reclaim stop drains the current list and enqueue without starting another scan", async () => {
    vi.useFakeTimers();
    const listing = deferred<void>();
    const enqueuing = deferred<void>();
    const listRecoverableProcessTasks = vi.fn(async () => {
      await listing.promise;
      return [{ id: "owned-test" } as Task];
    });
    const enqueue = vi.fn(() => enqueuing.promise);
    const stop = startProcessTaskReclaim({ store: { listRecoverableProcessTasks }, queue: { enqueue } });
    try {
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      expect(listRecoverableProcessTasks).toHaveBeenCalledTimes(1);
      const pending = stop();
      expect(stop()).toBe(pending);
      let drained = false;
      const drain = pending.then(() => { drained = true; });
      expect(vi.getTimerCount()).toBe(0);
      listing.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(enqueue).toHaveBeenCalledWith("owned-test", { delayMs: 0 });
      expect(drained).toBe(false);
      enqueuing.resolve();
      await drain;
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS * 3);
      expect(listRecoverableProcessTasks).toHaveBeenCalledTimes(1);
    } finally {
      listing.resolve();
      enqueuing.resolve();
      stop();
    }
  });

  it("artifact stop drains both the current round and a prior round still pending after restart", async () => {
    vi.useFakeTimers();
    const first = deferred<void>();
    const second = deferred<void>();
    const service = new ArtifactService({ root: "/unused-sweep-stop-fixture", allowHttp: false,
      connectTimeoutMs: 1000, syncTimeoutMs: 1000, sweepIntervalMs: 1000 });
    const sync = vi.spyOn(service.fetcher, "syncDueSources")
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    service.startBackgroundSync();
    service.startBackgroundSync();
    try {
      expect(sync).toHaveBeenCalledTimes(2);
      let drained = false;
      const drain = service.stopBackgroundSync().then(() => { drained = true; });
      const repeated = service.stopBackgroundSync();
      expect(vi.getTimerCount()).toBe(0);
      second.resolve();
      await vi.advanceTimersByTimeAsync(5000);
      expect(drained).toBe(false);
      expect(sync).toHaveBeenCalledTimes(2);
      first.resolve();
      await Promise.all([drain, repeated]);
      expect(drained).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(sync).toHaveBeenCalledTimes(2);
    } finally {
      first.resolve();
      second.resolve();
      service.stopBackgroundSync();
    }
  });

  it("artifact stop preserves error reporting and resolves after a failed pending round", async () => {
    vi.useFakeTimers();
    const downloading = deferred<void>();
    const onError = vi.fn();
    const service = new ArtifactService({ root: "/unused-sweep-stop-fixture", allowHttp: false,
      connectTimeoutMs: 1000, syncTimeoutMs: 1000, sweepIntervalMs: 1000 });
    vi.spyOn(service.fetcher, "syncDueSources").mockImplementation(() => downloading.promise);
    service.startBackgroundSync(onError);
    const drain = service.stopBackgroundSync();
    const error = new Error("synthetic download failure");
    downloading.reject(error);
    await expect(drain).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("Session stop keeps a pending failed authorization round handled", async () => {
    vi.useFakeTimers();
    const authorization = deferred<void>();
    const sessions = createEnforceSessionManager(new InMemoryStore(),
      loadConfig({ STORE_RETENTION_SWEEP_INTERVAL_MS: "1000" }), {} as AgentRunner);
    vi.spyOn(sessions, "closeExpired").mockResolvedValue([]);
    vi.spyOn(sessions, "revalidateAuthorizations").mockImplementation(() => authorization.promise);
    sessions.startExpirySweep();
    await vi.advanceTimersByTimeAsync(1000);
    const drain = sessions.stopExpirySweep();
    authorization.reject(new Error("synthetic authorization failure"));
    await expect(drain).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
