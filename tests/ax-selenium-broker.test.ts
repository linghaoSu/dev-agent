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

function fixture(options?: Parameters<typeof createAxSeleniumBroker>[2]) {
  const bindings = {
    reserve: vi.fn(async () => true), confirm: vi.fn(async () => true),
    permitsCommand: vi.fn(async () => true), markClosed: vi.fn(async () => true),
    retireRejected: vi.fn(async () => false), hasClosed: vi.fn(async () => false),
    readReservation: vi.fn(async (): Promise<{ gridSessionId: string | null; closedAt: Date | null } | null> => null),
  };
  const lease = {
    nodeId: "isolated-node", displayId: "display-lease", gridEndpoint: "http://private-grid.invalid/wd/hub",
    stopPreview: vi.fn(async () => undefined), observeCreated: vi.fn(async () => undefined),
    observeScreenshot: vi.fn(async () => undefined), finalizeRecording: vi.fn(async (): Promise<void> => {}),
    release: vi.fn(async (target: { nodeId: string; displayId: string }) => target),
  };
  const grid = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return Response.json({ value: null });
    if (_url.endsWith("/window")) return Response.json({ value: `CDwindow-${"d".repeat(32)}` });
    return Response.json({ value: { sessionId: gridSessionId, capabilities: {
      browserName: "chrome", "se:cdp": `ws://grid-advertisement.invalid/session/${gridSessionId}/se/cdp`, webSocketUrl: "ws://private-grid.invalid/bidi",
    } } });
  });
  vi.stubGlobal("fetch", grid);
  const allocator = { acquire: vi.fn(async () => lease) };
  return { bindings, lease, grid, allocator, broker: createAxSeleniumBroker(bindings, allocator, options) };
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

  it("returns a broker-only CDP endpoint and permits only its exact live binding", async () => {
    const publicCdp = `ws://broker.invalid/session/${gridSessionId}/se/cdp`;
    const { broker, bindings } = fixture({ cdpUrlForSession: () => publicCdp });
    const created = await broker.forward(request, "POST", "/session");
    expect(await created.json()).toMatchObject({ value: { capabilities: { "se:cdp": publicCdp } } });
    bindings.permitsCommand.mockResolvedValue(false);
    expect(await broker.resolveCdp(request, gridSessionId)).toBeUndefined();
    bindings.permitsCommand.mockResolvedValue(true);
    expect(await broker.resolveCdp({ ...request, runOwner: "different" }, gridSessionId)).toBeUndefined();
    expect(await broker.resolveCdp(request, "b".repeat(32))).toBeUndefined();
    const current = await broker.resolveCdp(request, gridSessionId);
    expect(current?.endpoint).toBe(`ws://private-grid.invalid/session/${gridSessionId}/se/cdp`);
    await broker.forward(request, "DELETE", `/session/${gridSessionId}`);
    expect(current?.closed.aborted).toBe(true);
    expect(await broker.resolveCdp(request, gridSessionId)).toBeUndefined();
  });

  it("drains old control sockets and rechecks a still-live session after close fails", async () => {
    const { broker, bindings, grid } = fixture({ cdpUrlForSession: id => `ws://broker.invalid/session/${id}/se/cdp` });
    await broker.forward(request, "POST", "/session");
    bindings.permitsCommand.mockResolvedValue(true);
    const before = await broker.resolveCdp(request, gridSessionId);
    grid.mockResolvedValueOnce(Response.json({ value: { error: "unavailable" } }, { status: 503 }));
    await expect(broker.forward(request, "DELETE", `/session/${gridSessionId}`)).rejects.toThrow("Grid did not confirm browser close");
    expect(before?.closed.aborted).toBe(true);
    const reconnected = await broker.resolveCdp(request, gridSessionId);
    expect(reconnected?.closed.aborted).toBe(false);
    expect(reconnected?.closed).not.toBe(before?.closed);
    bindings.permitsCommand.mockResolvedValue(false);
    expect(await broker.resolveCdp(request, gridSessionId)).toBeUndefined();
  });

  it("returns legacy capacity when reservation throws before dispatch", async () => {
    const { bindings, broker, lease, grid } = fixture();
    bindings.reserve.mockRejectedValueOnce(new Error("database offline"));
    await expect(broker.forward(request, "POST", "/session")).rejects.toThrow("database offline");
    expect(grid).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lease.release).toHaveBeenCalledOnce());
  });

  it.each([true, false])("releases only a definitive rejected Grid Create (%s)", async definitive => {
    const { bindings, broker, grid, lease } = fixture();
    grid.mockResolvedValueOnce(Response.json({ value: { error: definitive ? "invalid argument" : "unknown error" } },
      { status: definitive ? 400 : 503 }));
    bindings.retireRejected.mockResolvedValueOnce(true);
    expect((await broker.forward(request, "POST", "/session")).status).toBe(definitive ? 400 : 503);
    if (definitive) {
      await vi.waitFor(() => expect(bindings.retireRejected).toHaveBeenCalledWith(request, "confirmed-no-session", lease));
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

  it("acknowledges explicit DELETE while retrying finalization for the same recording and lease", async () => {
    const { lease, bindings, broker } = fixture();
    let finishRecording!: () => void;
    const recording = new Promise<void>(resolve => { finishRecording = resolve; });
    lease.finalizeRecording.mockRejectedValueOnce(new Error("recorder busy")).mockImplementationOnce(async () => recording);
    expect((await broker.forward(request, "POST", "/session")).status).toBe(200);
    expect((await broker.forward(request, "DELETE", `/session/${gridSessionId}`)).status).toBe(200);
    expect(bindings.markClosed).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();
    finishRecording();
    await vi.waitFor(() => expect(bindings.markClosed).toHaveBeenCalledOnce());
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("keeps the same release identity after an unknown ACK and rejects a different receipt", async () => {
    const { broker, bindings, lease, grid } = fixture();
    await broker.forward(request, "POST", "/session");
    lease.release.mockRejectedValueOnce(new Error("release acknowledgement lost"))
      .mockResolvedValueOnce({ nodeId: lease.nodeId, displayId: "replacement" });
    const retire = () => broker.retireTerminal(request.taskId, async () => true);
    await expect(retire()).rejects.toThrow("acknowledgement lost");
    await expect(retire()).rejects.toThrow("Original browser lease release was not acknowledged");
    expect(bindings.markClosed).not.toHaveBeenCalled();
    await expect(retire()).resolves.toBeUndefined();
    expect(lease.release.mock.calls).toEqual(Array.from({ length: 3 }, () => [{
      nodeId: lease.nodeId, displayId: lease.displayId,
    }]));
    expect(lease.finalizeRecording).toHaveBeenCalledOnce();
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(1);
  });

  it("tries the other independent terminal lease even when the first cannot finalize", async () => {
    const { broker, lease, grid, allocator } = fixture();
    const successor = { ...lease, displayId: "successor", finalizeRecording: vi.fn(async () => {}),
      release: vi.fn(async (target: { nodeId: string; displayId: string }) => target) };
    await broker.forward(request, "POST", "/session");
    const nextSessionId = "d".repeat(32);
    allocator.acquire.mockResolvedValueOnce(successor);
    grid.mockResolvedValueOnce(Response.json({ value: { sessionId: nextSessionId } }));
    await broker.forward({ ...request, generation: request.generation + 1, requestId: "successor-browser" }, "POST", "/session");

    lease.finalizeRecording.mockRejectedValueOnce(new Error("first recording unavailable"));
    await expect(broker.retireTerminal(request.taskId, async () => true)).rejects.toThrow("first recording unavailable");
    expect(lease.release).not.toHaveBeenCalled();
    expect(successor.release).toHaveBeenCalledWith({ nodeId: lease.nodeId, displayId: successor.displayId });
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE").map(([url]) => url)).toEqual([
      `http://private-grid.invalid/wd/hub/session/${gridSessionId}`,
      `http://private-grid.invalid/wd/hub/session/${nextSessionId}`,
    ]);
  });

  it.each([false, true])("recovers exact cleanup when creation confirmation is unresolved (lost ACK %s)", async lostAck => {
    const { bindings, broker, grid, lease } = fixture();
    bindings.markClosed.mockRejectedValueOnce(new Error("close acknowledgement lost")).mockResolvedValueOnce(false);
    bindings.retireRejected.mockResolvedValueOnce(!lostAck);
    bindings.hasClosed.mockResolvedValueOnce(lostAck);
    if (lostAck) bindings.confirm.mockRejectedValueOnce(new Error("creation confirmation acknowledgement lost"));
    else bindings.confirm.mockResolvedValueOnce(false);
    const created = broker.forward(request, "POST", "/session");
    if (lostAck) await expect(created).rejects.toThrow("acknowledgement lost");
    else expect((await created).status).toBe(409);
    expect(lease.observeCreated).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(bindings.markClosed).toHaveBeenCalledTimes(2));
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(1);
    expect(lease.finalizeRecording).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it.each(["reserve acknowledgement", "definitive Grid rejection"])("keeps the exact pending binding after %s", async mode => {
    const { bindings, broker, grid, lease } = fixture();
    bindings.readReservation.mockResolvedValue({ gridSessionId: null, closedAt: null });
    bindings.retireRejected.mockRejectedValueOnce(new Error("transient close failure")).mockResolvedValueOnce(true);
    if (mode === "reserve acknowledgement") {
      bindings.reserve.mockRejectedValueOnce(new Error("reserve acknowledgement lost"));
      await expect(broker.forward(request, "POST", "/session")).rejects.toThrow("reserve acknowledgement lost");
    } else {
      grid.mockResolvedValueOnce(Response.json({ value: { error: "invalid argument" } }, { status: 400 }));
      expect((await broker.forward(request, "POST", "/session")).status).toBe(400);
    }
    await vi.waitFor(() => expect(bindings.retireRejected).toHaveBeenCalledTimes(2));
    expect(bindings.readReservation).toHaveBeenCalledWith(request, lease);
    expect(lease.release).toHaveBeenCalledOnce();
    expect(grid).toHaveBeenCalledTimes(mode === "reserve acknowledgement" ? 0 : 1);
  });

  it("retires a confirmed browser that could not be exposed", async () => {
    const { bindings, broker, grid, lease } = fixture();
    lease.observeCreated.mockRejectedValueOnce(new Error("recorder setup failed"));
    await expect(broker.forward(request, "POST", "/session")).rejects.toThrow("recorder setup failed");
    await vi.waitFor(() => expect(bindings.markClosed).toHaveBeenCalledOnce());
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(1);
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("retries an unexposed session whose close failed twice before creating the next session", async () => {
    const { bindings, broker, grid, lease, allocator } = fixture();
    const fetchGrid = grid.getMockImplementation()!;
    let failures = 0;
    grid.mockImplementation(async (url, init) => {
      if (init?.method === "DELETE" && failures < 2) {
        failures++;
        return Response.json({ value: { error: "unavailable" } }, { status: 503 });
      }
      return fetchGrid(url, init);
    });
    lease.observeCreated.mockRejectedValueOnce(new Error("recorder setup failed"));
    await expect(broker.forward(request, "POST", "/session")).rejects.toThrow("recorder setup failed");
    await vi.waitFor(() => expect(failures).toBe(2));
    expect(lease.release).not.toHaveBeenCalled();

    const nextId = "d".repeat(32);
    const successor = { ...lease, displayId: "successor" };
    allocator.acquire.mockImplementationOnce(async () => {
      expect(bindings.markClosed).toHaveBeenCalledWith(request, { gridSessionId, displayId: lease.displayId });
      grid.mockResolvedValueOnce(Response.json({ value: { sessionId: nextId } }));
      return successor;
    });
    const next = await broker.forward({ ...request, requestId: "next-browser" }, "POST", "/session");
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ value: { sessionId: nextId } });
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(3);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(lease.release).toHaveBeenCalledWith({ nodeId: lease.nodeId, displayId: lease.displayId });
  });

  it("does not expose a session closed during the final permission read", async () => {
    const { bindings, broker, lease } = fixture();
    let atPermission!: () => void;
    let finishPermission!: (allowed: boolean) => void;
    const pendingRead = new Promise<void>(resolve => { atPermission = resolve; });
    const permission = new Promise<boolean>(resolve => { finishPermission = resolve; });
    bindings.permitsCommand.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      atPermission();
      return permission;
    });
    const opened = broker.forward(request, "POST", "/session");
    await pendingRead;
    try {
      await broker.retireTerminal(request.taskId, async () => true);
      expect(lease.release).toHaveBeenCalledOnce();
    } finally {
      finishPermission(true);
    }
    expect((await opened).status).toBe(409);
  });

  it("fences new commands and drains a screenshot before terminal retirement", async () => {
    const { bindings, broker, grid, lease } = fixture();
    let started!: () => void;
    let finish!: () => void;
    const observing = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<void>(resolve => { finish = resolve; });
    lease.observeScreenshot.mockImplementationOnce(async () => { started(); await pending; });
    expect((await broker.forward(request, "POST", "/session")).status).toBe(200);
    const screenshot = broker.forward(request, "GET", `/session/${gridSessionId}/screenshot`);
    await observing;
    const retirement = broker.retireTerminal(request.taskId, async () => true);
    await vi.waitFor(async () => {
      expect((await broker.forward(request, "GET", `/session/${gridSessionId}/url`)).status).toBe(404);
    });
    expect(grid.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(0);
    expect(lease.finalizeRecording).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();
    finish();
    await screenshot;
    await retirement;
    expect(bindings.markClosed).toHaveBeenCalledOnce();
  });

  it("denies HTTP control routes that are outside the scoped WebSocket", async () => {
    const { broker, grid } = fixture();
    await broker.forward(request, "POST", "/session");
    grid.mockClear();
    expect((await broker.forward(request, "POST", `/session/${gridSessionId}/goog/cdp/execute`)).status).toBe(404);
    expect(grid).not.toHaveBeenCalled();
  });
});
