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
    permitsCommand: vi.fn(async () => false), markClosed: vi.fn(async () => true),
    retireRejected: vi.fn(async () => false), hasClosed: vi.fn(async () => false),
  };
  const lease = {
    nodeId: "isolated-node", displayId: "display-lease", gridEndpoint: "http://private-grid.invalid/wd/hub",
    stopPreview: vi.fn(async () => undefined), observeCreated: vi.fn(async () => undefined),
    observeScreenshot: vi.fn(async () => undefined), finalizeRecording: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
  };
  const grid = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return Response.json({ value: null });
    if (_url.endsWith("/window")) return Response.json({ value: `CDwindow-${"d".repeat(32)}` });
    return Response.json({ value: { sessionId: gridSessionId, capabilities: {
      browserName: "chrome", "se:cdp": `ws://grid-advertisement.invalid/session/${gridSessionId}/se/cdp`, webSocketUrl: "ws://private-grid.invalid/bidi",
    } } });
  });
  vi.stubGlobal("fetch", grid);
  return { bindings, lease, grid, broker: createAxSeleniumBroker(bindings, { async acquire() { return lease; } }, options) };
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
    expect(lease.release).toHaveBeenCalledOnce();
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
