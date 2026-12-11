import { describe, expect, it, vi } from "vitest";
import { monitorSubstrateSessionIdle } from "../apps/server/src/runtime/substrate/session-idle-monitor.ts";

const owner = { taskId: "task", sessionId: "opening", actorUid: "actor", gitlabUserId: 17,
  openedAt: "2026-12-11T10:00:00.000Z", runOwner: "claim" };
const generation = "native-1";
const activity = { generation, sequence: 3, inputRevision: 2, main: "idle" as const,
  descendants: "idle" as const, pendingInput: false };

describe("Substrate Session idle monitor", () => {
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
