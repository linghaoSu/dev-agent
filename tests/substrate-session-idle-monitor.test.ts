import type { SubstrateActor } from "../packages/runner/src/substrate/control.ts";
import { sessionSnapshot } from "../apps/server/src/runtime/substrate/session-runtime.ts";
import { describe, expect, it, vi } from "vitest";
import { SubstrateSessionProcess } from "../apps/server/src/runtime/substrate/session-process.ts";
import { monitorSubstrateSessionIdle } from "../apps/server/src/runtime/substrate/session-idle-monitor.ts";

const owner = { taskId: "task", sessionId: "opening", actorUid: "actor", gitlabUserId: 17,
  openedAt: "2026-12-11T10:00:00.000Z", runOwner: "claim" };
const generation = "native-1";
const activity = { generation, sequence: 3, inputRevision: 2, main: "idle" as const,
  descendants: "idle" as const, pendingInput: false };

describe("Substrate Session idle monitor", () => {
  it("suspends a detached warning with fresh activity without closing the opening", async () => {
    const store = {
      claim: vi.fn(async () => true),
      view: vi.fn(async () => ({ phase: "warning" as const, closeAt: Date.now() + 60_000 })),
      invalidate: vi.fn(async () => undefined),
      observe: vi.fn(async () => undefined),
      closeWhenIdle: vi.fn(async () => true),
    };
    const suspendDetached = vi.fn(async () => true);
    await monitorSubstrateSessionIdle({ store, owner, generation, signal: new AbortController().signal,
      readActivity: async () => activity, suspendDetached, publish: vi.fn(), finishIdleClose: vi.fn() });
    expect(suspendDetached).toHaveBeenCalledWith(activity, expect.any(Number));
    expect(store.closeWhenIdle).not.toHaveBeenCalled();
  });

  it("requires the current Actor's durable detached volume snapshot", () => {
    const snapshot = { uuid: "checkpoint", generation: 1, owner: 1, fidelity: 1, durableSnapshot: { state: 2 } };
    const actor = { metadata: { uid: "original" }, status: { state: 4, lastAssignedGeneration: 1, snapshots: [snapshot] } } as unknown as SubstrateActor;
    expect(sessionSnapshot(actor, "original")).toBe("checkpoint");
    expect(() => sessionSnapshot(actor, "other")).toThrow();
    for (const change of [{ state: 2 }, { lastAssignedGeneration: 2 }, { workerAssignment: { workerPodUid: "still-running" } },
      { snapshots: [{ ...snapshot, fidelity: 2 }] }, { snapshots: [{ ...snapshot, durableSnapshot: { state: 1 } }] }]) {
      expect(() => sessionSnapshot({ ...actor, status: { ...actor.status, ...change } } as SubstrateActor, "original")).toThrow();
    }
  });

  it("consults the live Actor and finishes only after the durable guard wins", async () => {
    const signal = new AbortController().signal;
    const store = {
      claim: vi.fn(async () => true),
      view: vi.fn(async () => ({ phase: "warning" as const, closeAt: 1 })),
      invalidate: vi.fn(async () => undefined),
      observe: vi.fn(async () => undefined),
      closeWhenIdle: vi.fn(async () => true),
    };
    const readActivity = vi.fn(async () => activity);
    const finishIdleClose = vi.fn(async () => {});
    await monitorSubstrateSessionIdle({ store, owner, generation, signal, readActivity,
      publish: vi.fn(), finishIdleClose });
    expect(readActivity).toHaveBeenCalledTimes(1);
    expect(store.closeWhenIdle).toHaveBeenCalledWith(owner, activity, expect.any(Number));
    expect(store.closeWhenIdle.mock.invocationCallOrder[0]).toBeLessThan(finishIdleClose.mock.invocationCallOrder[0]!);
    expect(finishIdleClose).toHaveBeenCalledTimes(1);
  });

  it("cannot restore a warning based on activity observed before another attachment's accepted input", async () => {
    vi.useFakeTimers();
    const closeAt = Date.now() + 300_000;
    const warning = { phase: "warning" as const, closeAt };
    let resolveWarning!: (view: typeof warning) => void;
    const pending = new Promise<typeof warning>(resolve => { resolveWarning = resolve; });
    const store = {
      claim: vi.fn(async () => true), view: vi.fn(async () => undefined),
      invalidate: vi.fn(async () => undefined), closeWhenIdle: vi.fn(async () => false),
      acceptInput: vi.fn(async () => 3),
      observe: vi.fn(async () => pending),
    };
    const identity = { actorUid: owner.actorUid, sessionId: owner.sessionId, generation };
    const channel = {
      activity: vi.fn(async () => ({ ...identity, ...activity })),
      output: vi.fn(async () => ({ ...identity, chunks: [], exited: false, offset: 0 })),
      input: vi.fn(async () => ({ ...identity, inputRevision: 3 })),
      resize: vi.fn(async () => ({ cols: 80, rows: 24 })),
      stop: vi.fn(async () => ({ ...identity, stopped: true as const })), close: vi.fn(),
    };
    const process = new SubstrateSessionProcess({ store, channel, owner, generation,
      checkpointAndSuspend: async () => {}, reserveTeardown: async () => true });
    const changed = vi.fn();
    process.on("idleWarning", changed);
    try {
      process.resumeOutput();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.observe).toHaveBeenCalledWith(owner, { ...identity, ...activity }, expect.any(Number));
      await process.writeUserInput("keep this session");
      resolveWarning(warning);
      await vi.advanceTimersByTimeAsync(0);
      expect(process.getIdleWarning()).toEqual({ generation, sequence: 0, closeAt: null });
      expect(changed).not.toHaveBeenCalled();
    } finally { await process.detach(); vi.useRealTimers(); }
  });

  it("never attempts to close on a lost Actor response or cancelled attachment", async () => {
    const controller = new AbortController();
    const store = {
      claim: vi.fn(async () => true),
      view: vi.fn(async () => ({ phase: "warning" as const, closeAt: 1 })),
      invalidate: vi.fn(async () => undefined),
      observe: vi.fn(async () => undefined),
      closeWhenIdle: vi.fn(async () => true),
    };
    const finishIdleClose = vi.fn(async () => {});
    await monitorSubstrateSessionIdle({ store, owner, generation, signal: controller.signal,
      readActivity: async () => {
        controller.abort();
        throw new Error("Actor disappeared");
      },
      publish: vi.fn(), finishIdleClose });
    expect(store.invalidate).toHaveBeenCalledWith(owner);
    expect(store.closeWhenIdle).not.toHaveBeenCalled();
    expect(finishIdleClose).not.toHaveBeenCalled();
  });
});
