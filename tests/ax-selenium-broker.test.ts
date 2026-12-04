import { afterEach, describe, expect, it, vi } from "vitest";
import { createAxSeleniumBroker } from "../apps/server/src/ax-selenium-broker.ts";

const request = {
  taskId: "fixture-task", generation: 1, runOwner: "fixture-owner", requestId: "browser-request",
  execution: {
    task: { atespace: "fixture", name: "actor" }, executionId: "agent", requestHash: "a".repeat(64),
    requestPath: "/workspace/request.json", directory: "/workspace",
  },
};
const gridSessionId = "a".repeat(32);

function fixture() {
  const bindings = {
    reserve: vi.fn(async () => true), confirm: vi.fn(async () => true),
    beginSlotDispatch: vi.fn(async () => true), permitsCommand: vi.fn(async () => true), markClosed: vi.fn(async () => true),
    retireRejected: vi.fn(async () => false), hasClosed: vi.fn(async () => false),
  };
  const lease = {
    nodeId: "isolated-node", displayId: "display-lease", gridEndpoint: "http://private-grid.invalid/wd/hub",
    stopPreview: vi.fn(async () => undefined), observeCreated: vi.fn(async () => undefined),
    observeScreenshot: vi.fn(async () => undefined), finalizeRecording: vi.fn(async (): Promise<void> => {}),
    release: vi.fn(async () => undefined),
  };
  const grid = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return Response.json({ value: null });
    return Response.json({ value: { sessionId: gridSessionId, capabilities: {
      browserName: "chrome", "se:cdp": "ws://private-grid.invalid/cdp", webSocketUrl: "ws://private-grid.invalid/bidi",
    } } });
  });
  vi.stubGlobal("fetch", grid);
  return { bindings, lease, grid, broker: createAxSeleniumBroker(bindings, { async acquire() { return lease; } }) };
}

describe("isolated AX Selenium broker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports its own status and never discloses Grid endpoints in capabilities", async () => {
    const { broker, grid } = fixture();
    const status = await broker.forward(request, "GET", "/status");
    expect(status.ok).toBe(true);
    expect(await status.json()).toEqual({ value: { ready: true, message: expect.any(String) } });
    expect(grid).not.toHaveBeenCalled();
    const created = await broker.forward(request, "POST", "/session");
    expect(await created.json()).toEqual({ value: { sessionId: gridSessionId, capabilities: { browserName: "chrome" } } });
  });

  it("returns legacy capacity when reservation throws before dispatch", async () => {
    const { bindings, broker, lease, grid } = fixture();
    bindings.reserve.mockRejectedValueOnce(new Error("database offline"));
    await expect(broker.forward(request, "POST", "/session")).rejects.toThrow("database offline");
    expect(grid).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it.each([true, false])("releases only a definitive rejected Grid Create (%s)", async definitive => {
    const { bindings, broker, grid, lease } = fixture();
    grid.mockResolvedValueOnce(Response.json({ value: { error: definitive ? "invalid argument" : "unknown error" } },
      { status: definitive ? 400 : 503 }));
    bindings.retireRejected.mockResolvedValueOnce(true);
    expect((await broker.forward(request, "POST", "/session")).status).toBe(definitive ? 400 : 503);
    if (definitive) {
      expect(bindings.retireRejected).toHaveBeenCalledWith(request, "confirmed-no-session", undefined);
      expect(lease.release).toHaveBeenCalledOnce();
    } else {
      expect(bindings.retireRejected).not.toHaveBeenCalled();
      expect(lease.release).not.toHaveBeenCalled();
    }
  });

  it("waits for the exact creation observer before releasing a terminal session", async () => {
    const { lease, broker, grid } = fixture();
    let atObserver!: () => void;
    let finishObserver!: () => void;
    const observationStarted = new Promise<void>(resolve => { atObserver = resolve; });
    const observationMayFinish = new Promise<void>(resolve => { finishObserver = resolve; });
    lease.observeCreated.mockImplementationOnce(async () => {
      atObserver();
      await observationMayFinish;
    });
    const creation = broker.forward(request, "POST", "/session");
    await observationStarted;
    const terminal = broker.retireTerminal(request.taskId, async () => true);
    await Promise.resolve();
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(0);
    expect(lease.release).not.toHaveBeenCalled();
    finishObserver();
    expect((await creation).status).toBe(409);
    await terminal;
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("acknowledges explicit DELETE while finalizing the same recording and releasing its lease", async () => {
    const { lease, bindings, broker } = fixture();
    let finishRecording!: () => void;
    const recording = new Promise<void>(resolve => { finishRecording = resolve; });
    lease.finalizeRecording.mockImplementationOnce(async () => recording);
    expect((await broker.forward(request, "POST", "/session")).status).toBe(200);
    expect((await broker.forward(request, "DELETE", `/session/${gridSessionId}`)).status).toBe(200);
    expect(bindings.markClosed).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();
    finishRecording();
    await vi.waitFor(() => expect(lease.release).toHaveBeenCalledOnce());
    expect(bindings.markClosed).toHaveBeenCalledOnce();
  });

  it("keeps a restored lease's confirmed recorder and release progress after an unacknowledged close write", async () => {
    const { bindings, broker, lease, grid } = fixture();
    const exact = { gridSessionId, displayId: lease.displayId };
    const provisioned = { ...lease, slot: { slotId: "isolated-slot", slotEpoch: "one-provision", displayId: lease.displayId } };
    const restoredAgain = { ...provisioned, finalizeRecording: vi.fn(async () => undefined), release: vi.fn(async () => undefined) };
    bindings.markClosed.mockRejectedValueOnce(new Error("close write acknowledgement lost"));
    const signal = AbortSignal.timeout(10_000);

    await expect(broker.retireRestored(request, exact, provisioned, signal)).rejects.toThrow("acknowledgement lost");
    await expect(broker.retireRestored(request, exact, restoredAgain, signal)).resolves.toBeUndefined();
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(1);
    expect(lease.finalizeRecording).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledOnce();
    expect(restoredAgain.finalizeRecording).not.toHaveBeenCalled();
    expect(restoredAgain.release).not.toHaveBeenCalled();
  });

  it.each([false, true])("retains the exact created browser when confirmation is unresolved (lost ACK %s)", async lostAck => {
    const { bindings, broker, grid, lease } = fixture();
    if (lostAck) bindings.confirm.mockRejectedValueOnce(new Error("creation confirmation acknowledgement lost"));
    else bindings.confirm.mockResolvedValueOnce(false);
    const created = broker.forward(request, "POST", "/session");
    if (lostAck) await expect(created).rejects.toThrow("acknowledgement lost");
    else expect((await created).status).toBe(409);
    expect(lease.observeCreated).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();

    bindings.markClosed.mockRejectedValueOnce(new Error("close acknowledgement lost")).mockResolvedValueOnce(false);
    bindings.retireRejected.mockResolvedValueOnce(!lostAck);
    bindings.hasClosed.mockResolvedValueOnce(lostAck);
    await expect(broker.retireTerminal(request.taskId, async () => true)).rejects.toThrow("close acknowledgement lost");
    await expect(broker.retireTerminal(request.taskId, async () => true)).resolves.toBeUndefined();
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE")).toEqual([
      [`http://private-grid.invalid/wd/hub/session/${gridSessionId}`, expect.objectContaining({ method: "DELETE" })],
    ]);
    expect(lease.finalizeRecording).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledOnce();
  });
});
