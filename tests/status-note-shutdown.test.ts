import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import { taskForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { payloadWithoutProviderPreResolved } from "../apps/server/src/provider-config.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";
import { SUBSTRATE_WORKER_WAIT_KEY } from "../apps/server/src/runner-route.ts";
import {
  registerStatusNoteDrain,
  drainStatusNoteWork as drain,
  enableStatusNoteDrain as enableDrain,
  REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS,
  scheduleClaimedQueuedStatusNote,
  scheduleRunningStatusNoteUpdate,
  scheduleTerminalStatusNoteUpdate,
  stopStatusNoteRetries as stopRetries,
  type StatusReporter,
} from "../apps/server/src/status-note.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function task(store: InMemoryStore, status: Task["status"] = "CANCELLED", noteId = "note-1") {
  const created = await store.createTask({
    trigger: "SLASH_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project", webUrl: "https://gitlab.example/group/project", defaultBranch: "main" },
    agent: "codex",
    command: { kind: "review", scope: "diff" },
    payload: { object_kind: "note" },
  });
  return store.updateTask(created.id, { status, ...(noteId ? { statusNoteId: noteId, statusNoteState: "CREATED" } : {}) });
}

afterEach(() => { vi.useRealTimers(); });

describe("GitLab status note shutdown", () => {
  it("updates the existing note for a capacity wait and orders cancellation after an in-flight waiting update", async () => {
    const store = new InMemoryStore();
    const running = await task(store, "RUNNING");
    const claimUntil = new Date(Date.now() + 60_000).toISOString();
    const waiting = await store.updateTask(running.id, { runOwner: "current", runClaimUntil: claimUntil,
      payload: { runnerSubstrateReview: true, [SUBSTRATE_WORKER_WAIT_KEY]: running.id } });
    expect(taskForOperatorApi(waiting)).toMatchObject({
      status: "RUNNING", waitingReason: "substrate_worker_ready", payload: { runnerSubstrateReview: true },
    });
    expect(taskForOperatorApi(waiting).payload).not.toHaveProperty(SUBSTRATE_WORKER_WAIT_KEY);
    expect(taskForOperatorApi({ ...waiting, runClaimUntil: undefined }).waitingReason).toBeUndefined();
    expect(payloadWithoutProviderPreResolved(waiting.payload)).not.toHaveProperty(SUBSTRATE_WORKER_WAIT_KEY);

    const entered = deferred(), put = deferred<undefined>();
    const reportSuppressedStatus = vi.fn<GitLabReporter["reportSuppressedStatus"]>()
      .mockImplementationOnce(async () => { entered.resolve(); return put.promise; });
    const reporter = { reportSuppressedStatus };
    await scheduleRunningStatusNoteUpdate(running.id, store, reporter, { runOwner: "expired", waiting: true });
    expect(reportSuppressedStatus).not.toHaveBeenCalled();
    const waitingNote = scheduleRunningStatusNoteUpdate(running.id, store, reporter, { runOwner: "current", waiting: true });
    await entered.promise;
    const cancelled = await store.updateTask(running.id, { status: "CANCELLED", runOwner: undefined, runClaimUntil: undefined });
    expect(taskForOperatorApi(cancelled).waitingReason).toBeUndefined();
    const terminalNote = scheduleTerminalStatusNoteUpdate(running.id, "CANCELLED", "cancelled", store, reporter);
    expect(reportSuppressedStatus).toHaveBeenCalledTimes(1);
    put.resolve(undefined);
    await Promise.all([waitingNote, terminalNote]);
    expect(reportSuppressedStatus.mock.calls.map(([target, input]) => [target.statusNoteId, input.status]))
      .toEqual([["note-1", "WAITING_FOR_WORKER"], ["note-1", "CANCELLED"]]);
  });

  it("keeps the raw PUT alive in drain after the HTTP 5s response timeout", async () => {
    const app = Fastify();
    const store = new InMemoryStore();
    registerStatusNoteDrain(app, store);
    const closing = deferred();
    app.addHook("onClose", async () => { closing.resolve(); });
    await app.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pendingTask = await task(store);
    const entered = deferred();
    const put = deferred<undefined>();
    const enqueue = vi.fn(async () => undefined);
    const reporter = { reportSuppressedStatus: vi.fn(async () => { entered.resolve(); return put.promise; }) };
    const response = scheduleTerminalStatusNoteUpdate(
      pendingTask.id, "CANCELLED", "cancelled", store, reporter, enqueue,
      { writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS },
    );
    await entered.promise;
    await vi.advanceTimersByTimeAsync(5_000);
    await response;
    expect(enqueue).toHaveBeenCalledWith(pendingTask.id, 60_000);
    expect(await store.getTask(pendingTask.id)).toMatchObject({ reportStatus: "RETRY_SCHEDULED", reportAttempts: 0 });
    let drained = false;
    const stopped = app.close().then(() => { drained = true; });
    await closing.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    put.resolve(undefined);
    await stopped;
    expect(drained).toBe(true);
  });

  it.each(["RUNNING", "CANCELLED"] as const)("drains a late queued POST and its spawned %s PUT and DB log", async (status) => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    enableDrain(store);
    // An earlier empty drain must not memoize completion for later entered work.
    await drain(store);
    const queuedTask = await task(store, "PENDING", "");
    const claimed = await store.claimStatusNoteCreation(queuedTask.id);
    const queuedEntered = deferred();
    const queued = deferred<string>();
    const putEntered = deferred();
    const put = deferred<undefined>();
    const logEntered = deferred();
    const log = deferred();
    const originalAddLog = store.addLog.bind(store);
    vi.spyOn(store, "addLog").mockImplementation(async (id, stream, message) => {
      if (message.startsWith("Updated GitLab status note")) { logEntered.resolve(); await log.promise; }
      return originalAddLog(id, stream, message);
    });
    const reporter: StatusReporter = {
      reportQueued: vi.fn(async () => { queuedEntered.resolve(); return queued.promise; }),
      reportSuppressedStatus: vi.fn(async () => { putEntered.resolve(); return put.promise; }),
    };
    scheduleClaimedQueuedStatusNote(claimed, store, reporter);
    await queuedEntered.promise;
    await store.updateTask(queuedTask.id, { status });
    stopRetries(store);
    let drained = false;
    const stopped = drain(store).then(() => { drained = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    queued.resolve("late-note");
    await putEntered.promise;
    expect(reporter.reportSuppressedStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: queuedTask.id, statusNoteId: "late-note" }),
      expect.objectContaining({ status }),
    );
    expect(drained).toBe(false);
    put.resolve(undefined);
    await logEntered.promise;
    expect(drained).toBe(false);
    log.resolve();
    await stopped;
    expect(await store.getLogs(queuedTask.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: `Updated GitLab status note late-note as ${status}` }),
    ]));
  });

  it("cancels an existing local retry timer and keeps durable retry state", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    enableDrain(store);
    const pendingTask = await task(store);
    const secondEntered = deferred();
    const reporter = { reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => {
      if (reporter.reportSuppressedStatus.mock.calls.length === 2) secondEntered.resolve();
      throw new TypeError("fetch failed");
    }) };
    await scheduleTerminalStatusNoteUpdate(pendingTask.id, "CANCELLED", "cancelled", store, reporter);
    await secondEntered.promise;
    await vi.advanceTimersByTimeAsync(0);
    const saved = await store.getTask(pendingTask.id);
    expect(saved).toMatchObject({ reportStatus: "RETRY_SCHEDULED", reportAttempts: 1 });
    expect(saved?.nextReportAt).toBeDefined();
    stopRetries(store);
    await drain(store);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reporter.reportSuppressedStatus).toHaveBeenCalledTimes(2);
    expect(await store.getTask(pendingTask.id)).toMatchObject({ reportStatus: "RETRY_SCHEDULED", nextReportAt: saved?.nextReportAt });
  });

  it("persists a failure during stop without starting an immediate fallback or future timer", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    enableDrain(store);
    const pendingTask = await task(store);
    const entered = deferred();
    const put = deferred<undefined>();
    const reporter = { reportSuppressedStatus: vi.fn(async () => { entered.resolve(); await put.promise; throw new TypeError("fetch failed"); }) };
    const response = scheduleTerminalStatusNoteUpdate(pendingTask.id, "CANCELLED", "cancelled", store, reporter);
    await entered.promise;
    stopRetries(store);
    const stopped = drain(store);
    put.resolve(undefined);
    await Promise.all([response, stopped]);
    expect(await store.getTask(pendingTask.id)).toMatchObject({ reportStatus: "RETRY_SCHEDULED", reportAttempts: 0 });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reporter.reportSuppressedStatus).toHaveBeenCalledTimes(1);
  });

  it("does not enroll or stop the retry path of a different unregistered store", async () => {
    vi.useFakeTimers();
    const nativeStore = new InMemoryStore();
    const dockerStore = new InMemoryStore();
    enableDrain(nativeStore);
    stopRetries(nativeStore);
    const pendingTask = await task(dockerStore);
    const secondEntered = deferred();
    const reporter = { reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => {
      if (reporter.reportSuppressedStatus.mock.calls.length === 2) secondEntered.resolve();
      throw new TypeError("fetch failed");
    }) };
    await scheduleTerminalStatusNoteUpdate(pendingTask.id, "CANCELLED", "cancelled", dockerStore, reporter);
    await secondEntered.promise;
    await vi.advanceTimersByTimeAsync(0);
    stopRetries(dockerStore);
    await Promise.all([drain(nativeStore), drain(dockerStore)]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reporter.reportSuppressedStatus).toHaveBeenCalledTimes(3);
  });

  it("waits for an already entered local retry tick through its raw PUT and durable state update", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    enableDrain(store);
    const pendingTask = await task(store);
    const tickEntered = deferred();
    const put = deferred<undefined>();
    const stateEntered = deferred();
    const state = deferred();
    const originalUpdate = store.updateTaskIfReportState.bind(store);
    vi.spyOn(store, "updateTaskIfReportState").mockImplementation(async (input) => {
      if (input.patch.reportStatus === "SUPPRESSED" && input.patch.reportAttempts === 2) {
        stateEntered.resolve();
        await state.promise;
      }
      return originalUpdate(input);
    });
    const reporter = { reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>(async () => {
      if (reporter.reportSuppressedStatus.mock.calls.length < 3) throw new TypeError("fetch failed");
      tickEntered.resolve();
      return put.promise;
    }) };
    await scheduleTerminalStatusNoteUpdate(pendingTask.id, "CANCELLED", "cancelled", store, reporter);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await tickEntered.promise;
    stopRetries(store);
    let drained = false;
    const stopped = drain(store).then(() => { drained = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    put.resolve(undefined);
    await stateEntered.promise;
    expect(drained).toBe(false);
    state.resolve();
    await stopped;
    expect(await store.getTask(pendingTask.id)).toMatchObject({ reportStatus: "SUPPRESSED", reportAttempts: 2 });
  });

  it("rejects shutdown when a queued background chain cannot finish its error log", async () => {
    const store = new InMemoryStore();
    enableDrain(store);
    const pendingTask = await task(store, "PENDING", "");
    const claimed = await store.claimStatusNoteCreation(pendingTask.id);
    const queuedEntered = deferred();
    const queued = deferred<string>();
    vi.spyOn(store, "addLog").mockRejectedValue(new Error("database unavailable"));
    scheduleClaimedQueuedStatusNote(claimed, store, {
      reportQueued: async () => { queuedEntered.resolve(); return queued.promise; },
    });
    await queuedEntered.promise;
    stopRetries(store);
    const stopped = drain(store);
    queued.resolve("late-note");
    await expect(stopped).rejects.toThrow("GitLab status note drain failed");
  });

  it("waits for this task's raw PUT without coupling another task or the final store drain", async () => {
    vi.useFakeTimers();
    const store = new InMemoryStore();
    enableDrain(store);
    const main = await task(store);
    const other = await task(store);
    expect(main.id).not.toBe(other.id);
    const entered = deferred(), put = deferred<undefined>();
    const response = scheduleTerminalStatusNoteUpdate(other.id, "CANCELLED", "cancelled", store, {
      reportSuppressedStatus: async () => { entered.resolve(); return put.promise; },
    }, async () => undefined, { writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(5_000);
    await response;
    await drain(store, main.id);
    let taskDrained = false, storeDrained = false;
    const taskStopped = drain(store, other.id).then(() => { taskDrained = true; });
    const storeStopped = drain(store).then(() => { storeDrained = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(taskDrained).toBe(false); expect(storeDrained).toBe(false);
    put.resolve(undefined);
    await Promise.all([taskStopped, storeStopped]);
  });

  it("retains a failed task's writeback boundary without failing another task's drain", async () => {
    const store = new InMemoryStore();
    enableDrain(store);
    const main = await task(store);
    const other = await task(store, "PENDING", "");
    const claimed = await store.claimStatusNoteCreation(other.id);
    const entered = deferred(), queued = deferred<string>();
    vi.spyOn(store, "addLog").mockRejectedValue(new Error("database unavailable"));
    scheduleClaimedQueuedStatusNote(claimed, store, { reportQueued: async () => { entered.resolve(); return queued.promise; } });
    await entered.promise;
    const failed = expect(drain(store, other.id)).rejects.toThrow("GitLab status note drain failed");
    queued.resolve("late-note");
    await failed;
    await drain(store, main.id);
    await expect(drain(store)).rejects.toThrow("GitLab status note drain failed");
  });
});
