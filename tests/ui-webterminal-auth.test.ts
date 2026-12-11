import { createRequire } from "node:module";
import type { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionIdleWarning, WebTerminal } from "../apps/web/src/WebTerminal.tsx";
import { bindSessionTerminalSocket, SESSION_TERMINAL_PROTOCOL, sessionTerminalCloseMessage, sessionWebSocketUrl } from "../apps/web/src/session-terminal.ts";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js");
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js");
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function connection(protocol = SESSION_TERMINAL_PROTOCOL, resize = false, onIdleWarning?: (delayMs: number | null) => void) {
  vi.stubGlobal("WebSocket", { OPEN: 1 });
  const socket = { protocol, readyState: 1, send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
  let resized: (() => void) | undefined;
  const dispose = vi.fn();
  const terminal = { options: { disableStdin: false }, cols: 120, rows: 40, write: vi.fn(), writeln: vi.fn(), focus: vi.fn(),
    resize: vi.fn((cols: number, rows: number) => Object.assign(terminal, { cols, rows })),
    onResize: vi.fn(callback => { resized = callback; return { dispose }; }) } as unknown as Terminal;
  let current = true;
  const status = vi.fn(), close = vi.fn(), onPreparationFailure = vi.fn();
  const input = bindSessionTerminalSocket(socket, terminal, { isCurrent: () => current, onStatus: status, onClose: close,
    onPreparationFailure, onIdleWarning,
    ...(resize ? { onResizeSupported: (supported: boolean) => {
      Object.assign(terminal, supported ? { cols: 100, rows: 30 } : { cols: 120, rows: 40 });
    } } : {}) });
  const packet = (data: unknown) => socket.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  return { socket, terminal, status, close, input, packet, dispose, onPreparationFailure, resize: (cols: number, rows: number) => {
    Object.assign(terminal, { cols, rows }); resized?.();
  }, stale: () => { current = false; } };
}

describe("WebTerminal preparation handshake", () => {
  it("renders an accessible idle countdown outside the terminal", () => {
    const warning = renderToStaticMarkup(createElement(SessionIdleWarning, { seconds: 299 }));
    expect(warning).toContain('role="status"');
    expect(warning).toContain("终端已空闲 15 分钟");
    expect(warning).toContain("4:59 后关闭");
  });

  it("rejects stale boot and stale order and clears the countdown independently of PTY output", () => {
    const current = vi.fn(), f = connection(SESSION_TERMINAL_PROTOCOL, false, current);
    const generation = "01912345-6789-7000-8080-000000000001";
    const packet = (sequence: number, closeAt: number | null, boot = generation) => ({
      type: "data", data: "text for older terminal clients",
      idleWarning: { generation: boot, sequence, closeAt, now: 60_000 },
    });
    f.packet({ type: "ready" });
    f.packet(packet(4, 360_000));
    f.packet({ type: "data", data: "Codex redraw" });
    f.packet(packet(5, null));
    f.packet(packet(4, 360_000));
    f.packet(packet(6, 360_000, "01912345-6789-7000-8080-000000000002"));
    f.stale();
    f.packet(packet(7, 360_000));
    expect(current.mock.calls).toEqual([[300_000], [null]]);
    expect(f.terminal.write).toHaveBeenCalledOnce();
    expect(f.terminal.write).toHaveBeenCalledWith("Codex redraw");
  });

  it("continues displaying output while resize gates input and confirms only the latest dimensions", () => {
    const f = connection(SESSION_TERMINAL_PROTOCOL, true);
    f.packet({ type: "ready", resize: true }); f.input("early\r");
    expect(f.status).toHaveBeenLastCalledWith("resizing");
    expect(f.terminal.options.disableStdin).toBe(true);
    expect(f.socket.send).toHaveBeenCalledOnce();
    expect(f.socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "resize", sequence: 1, cols: 100, rows: 30 }));
    f.packet({ type: "data", data: "still running" });
    expect(f.terminal.write).toHaveBeenCalledWith("still running");
    f.resize(90, 28); f.resize(80, 25);
    expect(f.socket.send).toHaveBeenCalledOnce();
    f.packet({ type: "resized", sequence: 1, cols: 100, rows: 30 });
    expect(f.socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "resize", sequence: 2, cols: 80, rows: 25 }));
    expect(f.terminal.options.disableStdin).toBe(true);
    f.packet({ type: "resized", sequence: 2, cols: 80, rows: 25 });
    expect(f.status).toHaveBeenLastCalledWith("ready");
    f.input("explicit human input");
    expect(f.socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "input", data: "explicit human input" }));
    f.socket.onclose?.({ code: 1000 } as CloseEvent);
    expect(f.dispose).toHaveBeenCalledOnce();
  });

  it("keeps the old server path unchanged when resize was requested but not advertised", () => {
    const f = connection(SESSION_TERMINAL_PROTOCOL, true); f.packet({ type: "ready" });
    f.input("legacy input");
    expect(f.terminal.onResize).not.toHaveBeenCalled();
    expect(f.socket.send).toHaveBeenCalledOnce();
    expect(f.socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", data: "legacy input" }));
    expect([f.terminal.cols, f.terminal.rows]).toEqual([120, 40]);
  });

  it.each([null, "true", 1])("rejects malformed resize capability before enabling input (%j)", resize => {
    const f = connection(SESSION_TERMINAL_PROTOCOL, true);
    f.packet({ type: "ready", resize }); f.input("must not send");
    expect(f.terminal.options.disableStdin).toBe(true);
    expect(f.socket.send).not.toHaveBeenCalled();
    expect(f.socket.close).toHaveBeenCalledWith(4002, "Invalid terminal packet");
  });

  it("releases a stale socket's resize listener without changing the newer connection", () => {
    vi.useFakeTimers();
    const f = connection(SESSION_TERMINAL_PROTOCOL, true);
    f.packet({ type: "ready", resize: true });
    f.stale();
    f.socket.onclose?.({ code: 1000 } as CloseEvent);
    expect(f.dispose).toHaveBeenCalledOnce();
    expect(f.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(f.socket.close).not.toHaveBeenCalled();
  });

  it("resets negotiated dimensions when the next connection does not advertise resize", () => {
    const f = connection(SESSION_TERMINAL_PROTOCOL, true);
    f.packet({ type: "ready", resize: true });
    f.packet({ type: "resized", sequence: 1, cols: 100, rows: 30 });
    f.stale();
    f.socket.onclose?.({ code: 1000 } as CloseEvent);
    const next = { protocol: SESSION_TERMINAL_PROTOCOL, readyState: 1, send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    const support = vi.fn((supported: boolean) => {
      if (!supported) Object.assign(f.terminal, { cols: 120, rows: 40 });
    });
    const input = bindSessionTerminalSocket(next, f.terminal, {
      isCurrent: () => true, onStatus: vi.fn(), onClose: vi.fn(), onResizeSupported: support,
    });
    next.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    expect(support).toHaveBeenCalledWith(false);
    expect([f.terminal.cols, f.terminal.rows]).toEqual([120, 40]);
    input("legacy input");
    expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", data: "legacy input" }));
  });

  it.each([{ sequence: 2, cols: 100, rows: 30 }, { sequence: 1, cols: 101, rows: 30 }, { sequence: 1, cols: 100, rows: 31 }])("rejects a changed resize acknowledgment without resending input (%j)", ack => {
    const f = connection(SESSION_TERMINAL_PROTOCOL, true); f.packet({ type: "ready", resize: true });
    f.packet({ type: "resized", ...ack }); f.input("must not send");
    expect(f.terminal.options.disableStdin).toBe(true);
    expect(f.status).toHaveBeenLastCalledWith("error");
    expect(f.socket.send).toHaveBeenCalledOnce();
    expect(f.socket.close).toHaveBeenCalledWith(4002, "Invalid terminal packet");
  });

  it("fences an unconfirmed resize at the deadline without retrying it", () => {
    vi.useFakeTimers();
    const f = connection(SESSION_TERMINAL_PROTOCOL, true); f.packet({ type: "ready", resize: true });
    vi.advanceTimersByTime(30_000); f.input("must not send");
    expect(f.socket.send).toHaveBeenCalledOnce();
    expect(f.socket.close).toHaveBeenCalledWith(4011, "Terminal resize was not confirmed");
    expect(f.terminal.options.disableStdin).toBe(true);
  });

  it("blocks input through websocket open, then forwards only explicit input after ready", () => {
    const f = connection();
    expect(f.terminal.options.disableStdin).toBe(true);
    expect(f.status).toHaveBeenLastCalledWith("connecting");
    f.socket.onopen?.({} as Event);
    expect(f.status).toHaveBeenLastCalledWith("preparing");
    f.input("early text\r");
    expect(f.socket.send).not.toHaveBeenCalled();
    expect(f.terminal.focus).not.toHaveBeenCalled();
    f.packet({ type: "ready" });
    expect(f.terminal.options.disableStdin).toBe(false);
    expect(f.status).toHaveBeenLastCalledWith("ready");
    // The trust prompt remains ordinary terminal output; no queued Return accepts it.
    const trust = "\u001b[2JFolder access: 1. Trust and continue";
    f.packet({ type: "data", data: trust });
    expect(f.terminal.write).toHaveBeenCalledWith(trust);
    expect(f.socket.send).not.toHaveBeenCalled();
    f.input("human input");
    expect(f.socket.send).toHaveBeenCalledOnce();
    expect(f.socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", data: "human input" }));
  });

  it("distinguishes slow transport from slow preparation without closing or replaying input", () => {
    vi.useFakeTimers();
    const f = connection();
    vi.advanceTimersByTime(15_000);
    expect(f.status).toHaveBeenLastCalledWith("connecting-slow");
    f.socket.onopen?.({} as Event);
    expect(f.status).toHaveBeenLastCalledWith("preparing");
    vi.advanceTimersByTime(15_000);
    expect(f.status).toHaveBeenLastCalledWith("preparing-slow");
    f.input("premature input");
    expect(f.socket.send).not.toHaveBeenCalled();
    expect(f.socket.close).not.toHaveBeenCalled();
    expect(f.terminal.options.disableStdin).toBe(true);
    f.packet({ type: "ready" });
    vi.advanceTimersByTime(15_000);
    expect(f.status).toHaveBeenLastCalledWith("ready");
    expect(f.terminal.options.disableStdin).toBe(false);
    expect(f.socket.send).not.toHaveBeenCalled();
  });

  it("does not report slow preparation after a backend failure", () => {
    vi.useFakeTimers();
    const f = connection();
    f.socket.onopen?.({} as Event);
    f.socket.onclose?.({ code: 1011 } as CloseEvent);
    vi.advanceTimersByTime(60_000);
    expect(f.status).toHaveBeenLastCalledWith("disconnected");
    expect(f.terminal.options.disableStdin).toBe(true);
    expect(sessionTerminalCloseMessage({ code: 1011, reason: "" })).toContain("服务端无法连接终端");
    expect(sessionTerminalCloseMessage({ code: 4410, reason: "agent_executable_unavailable" })).toContain("Runner 镜像找不到");
    expect(sessionTerminalCloseMessage({ code: 4401, reason: "Session token expired" })).toContain("会话已过期");
    expect(sessionTerminalCloseMessage({ code: 4401, reason: "GitLab authentication required" })).toContain("登录或连接凭据无效");
  });

  it("distinguishes a revoked or ended session from attempting to attach as another user", () => {
    expect(sessionTerminalCloseMessage({ code: 4403, reason: "Session authorization revoked" }))
      .toBe("会话已结束或访问权限已撤销，请刷新任务查看状态，需要时重新开启会话。");
    expect(sessionTerminalCloseMessage({ code: 4403, reason: "Session belongs to another GitLab user" }))
      .toBe("当前登录用户不能连接这条会话。");
  });

  it("uses the confirmed remote geometry before enabling fixed terminal input", () => {
    const fixed = connection();
    vi.mocked(fixed.terminal.resize).mockImplementation((cols, rows) => {
      expect(fixed.terminal.options.disableStdin).toBe(true);
      Object.assign(fixed.terminal, { cols, rows });
    });
    fixed.packet({ type: "ready", size: { cols: 100, rows: 30 } });
    expect(fixed.terminal.resize).toHaveBeenCalledWith(100, 30);
    expect(fixed.terminal.options.disableStdin).toBe(false);
    expect(fixed.socket.send).not.toHaveBeenCalled();

    const invalid = connection();
    invalid.packet({ type: "ready", size: { cols: 100, rows: 0 } });
    expect(invalid.terminal.resize).not.toHaveBeenCalled();
    expect(invalid.terminal.options.disableStdin).toBe(true);
  });

  it("offers fixed-size reconnect only for a failed attach before terminal readiness", () => {
    const failure = { code: 1011, reason: "Session attach failed" } as CloseEvent;
    const first = connection();
    first.socket.onopen?.({} as Event);
    first.socket.onclose?.(failure);
    expect(first.onPreparationFailure).toHaveBeenCalledOnce();
    expect(first.terminal.options.disableStdin).toBe(true);

    const denied = connection();
    denied.socket.onclose?.({ code: 4403, reason: "Session belongs to another GitLab user" } as CloseEvent);
    expect(denied.onPreparationFailure).not.toHaveBeenCalled();

    const resizing = connection(SESSION_TERMINAL_PROTOCOL, true);
    resizing.packet({ type: "ready", resize: true });
    resizing.socket.onerror?.({} as Event);
    resizing.socket.onclose?.(failure);
    expect(resizing.onPreparationFailure).not.toHaveBeenCalled();
    expect(resizing.terminal.options.disableStdin).toBe(true);
  });

  it("marks only explicit wheel navigation and keeps keyboard JSON and arrows as input", () => {
    const f = connection();
    f.input("\u001b[A", { kind: "wheel" });
    expect(f.socket.send).not.toHaveBeenCalled();
    f.packet({ type: "ready" });
    const paste = '{"type":"wheel","data":"human paste"}';
    f.input(paste); f.input("\u001b[A"); f.input("\u001bOB", { kind: "wheel" });
    expect(vi.mocked(f.socket.send).mock.calls.map(([data]) => JSON.parse(String(data)))).toEqual([
      { type: "input", data: paste }, { type: "input", data: "\u001b[A" }, { type: "wheel", data: "\u001bOB" },
    ]);
  });

  it("renders native JSON and ANSI as output rather than lifecycle messages", () => {
    const f = connection(); f.packet({ type: "ready" });
    const data = '{"type":"ready"}\n\u001b[1mhello\u001b[0m';
    f.packet({ type: "data", data });
    expect(f.terminal.write).toHaveBeenCalledWith(data);
    expect(f.status.mock.calls).toEqual([["connecting"], ["ready"]]);
  });

  it.each(["", "ci-agent-terminal.v1", "unrecognized-protocol"])("never enables input without the negotiated protocol (%s)", protocol => {
    const f = connection(protocol); f.socket.onopen?.({} as Event);
    f.packet({ type: "ready" }); f.input("\r");
    expect(f.terminal.options.disableStdin).toBe(true);
    expect(f.socket.send).not.toHaveBeenCalled();
    expect(f.socket.close).toHaveBeenCalledWith(4002, "Terminal protocol not negotiated");
  });

  it("keeps raw output from an older server from authorizing input", () => {
    const f = connection();
    f.socket.onmessage?.({ data: "\u001b[2Jraw CLI prompt" } as MessageEvent);
    f.input("\r");
    expect(f.terminal.options.disableStdin).toBe(true);
    expect(f.socket.send).not.toHaveBeenCalled();
    expect(f.socket.close).toHaveBeenCalledWith(4002, "Invalid terminal packet");
  });

  it("ignores a stale socket and disables input when the active socket closes", () => {
    const f = connection(); f.packet({ type: "ready" });
    f.socket.onclose?.({ code: 1000 } as CloseEvent); f.input("late input");
    expect(f.terminal.options.disableStdin).toBe(true);
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.socket.send).not.toHaveBeenCalled();
    const next = connection(); next.stale(); next.packet({ type: "ready" }); next.input("stale input");
    expect(next.terminal.options.disableStdin).toBe(true);
    expect(next.status.mock.calls).toEqual([["connecting"]]);
    expect(next.socket.send).not.toHaveBeenCalled();
  });
});

describe("WebTerminal OAuth opt-in", () => {
  it("opts into dimensions explicitly while preserving token encoding", () => {
    const location = { protocol: "https:", host: "console.example" };
    const oauth = new URL(sessionWebSocketUrl("task", location, undefined, true));
    expect(oauth.searchParams.get("terminalResize")).toBe("1");
    expect(oauth.searchParams.has("token")).toBe(false);
    const token = new URL(sessionWebSocketUrl("task", location, "one-time/token+", true));
    expect(token.searchParams.get("token")).toBe("one-time/token+");
    expect(token.searchParams.get("terminalResize")).toBe("1");
  });
  it("uses the same-origin cookie route without reading a token from the page URL", () => {
    const location = { protocol: "https:", host: "console.example", search: "?token=unrelated-token" };
    expect(sessionWebSocketUrl("task/id", location)).toBe("wss://console.example/api/tasks/task%2Fid/session");
  });

  it("keeps the token even where URLSearchParams has no size property", () => {
    const descriptor = Object.getOwnPropertyDescriptor(URLSearchParams.prototype, "size");
    if (descriptor) Object.defineProperty(URLSearchParams.prototype, "size", { configurable: true, get: () => undefined });
    try {
      const url = new URL(sessionWebSocketUrl("task", { protocol: "http:", host: "localhost:3000" }, "one-time/token+"));
      expect(url.searchParams.get("token")).toBe("one-time/token+");
    } finally {
      if (descriptor) Object.defineProperty(URLSearchParams.prototype, "size", descriptor);
    }
  });

  it("closes only with codes a browser accepts from a client", () => {
    for (const close of [() => { const f = connection("unrecognized-protocol"); f.socket.onopen?.({} as Event); return f; },
      () => { const f = connection(); f.packet({ type: "nope" }); return f; }]) {
      const f = close();
      for (const [code] of vi.mocked(f.socket.close).mock.calls) {
        expect(code === 1000 || (Number(code) >= 3000 && Number(code) <= 4999)).toBe(true);
      }
      expect(f.socket.close).toHaveBeenCalled();
    }
  });

  it("preserves the explicit token route used by Docker", () => {
    const url = new URL(sessionWebSocketUrl("task", { protocol: "http:", host: "localhost:3000" }, "one-time/token+"));
    expect(url.protocol).toBe("ws:");
    expect(url.searchParams.get("token")).toBe("one-time/token+");
  });

  it("keeps token entry and the plain frame for Docker sessions", () => {
    const docker = renderToStaticMarkup(createElement(WebTerminal, { taskId: "task" }));
    expect(docker).toContain("来自 /session open 的会话令牌");
    expect(docker).toContain("<input");
    expect(docker).toContain('class="terminal-frame"');
  });
});

describe("WebTerminal legacy server fallback", () => {
  function legacyConnection(protocol: string) {
    vi.stubGlobal("WebSocket", { OPEN: 1 });
    const socket = { protocol, readyState: 1, send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    const terminal = { options: { disableStdin: false }, cols: 80, rows: 24, write: vi.fn(), writeln: vi.fn(), focus: vi.fn(),
      onResize: vi.fn() } as unknown as Terminal;
    const status = vi.fn();
    const input = bindSessionTerminalSocket(socket, terminal, { isCurrent: () => true, onStatus: status, onClose: vi.fn(), allowLegacy: true });
    return { socket, terminal, status, input };
  }

  it("uses the raw stream when the server confirms no subprotocol", () => {
    const f = legacyConnection("");
    f.socket.onopen?.({} as Event);
    expect(f.status).toHaveBeenLastCalledWith("ready");
    expect(f.terminal.options.disableStdin).toBe(false);
    f.socket.onmessage?.({ data: "\u001b[2Jraw prompt" } as MessageEvent);
    f.socket.onmessage?.({ data: new Uint8Array([0xe4, 0xbd, 0xa0]).buffer } as MessageEvent);
    expect(vi.mocked(f.terminal.write).mock.calls).toEqual([["\u001b[2Jraw prompt"], [new Uint8Array([0xe4, 0xbd, 0xa0])]]);
    f.input("ls\r"); f.input("\u001b[A", { kind: "wheel" });
    expect(vi.mocked(f.socket.send).mock.calls).toEqual([["ls\r"], ["\u001b[A"]]);
    expect(f.socket.close).not.toHaveBeenCalled();
  });

  it("falls back when an older server echoes the protocol but streams raw output", () => {
    const f = legacyConnection(SESSION_TERMINAL_PROTOCOL);
    f.socket.onopen?.({} as Event);
    f.input("early");
    expect(f.socket.send).not.toHaveBeenCalled();
    f.socket.onmessage?.({ data: '{"type":"item.completed"}\n' } as MessageEvent);
    expect(f.terminal.write).toHaveBeenCalledWith('{"type":"item.completed"}\n');
    f.input("typed\r");
    expect(f.socket.send).toHaveBeenCalledWith("typed\r");
    expect(f.socket.close).not.toHaveBeenCalled();
  });

  it("stays on the framed protocol when the server sends ready", () => {
    const f = legacyConnection(SESSION_TERMINAL_PROTOCOL);
    f.socket.onopen?.({} as Event);
    f.socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    f.socket.onmessage?.({ data: JSON.stringify({ type: "data", data: "framed" }) } as MessageEvent);
    expect(f.terminal.write).toHaveBeenCalledWith("framed");
    f.input("x");
    expect(f.socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", data: "x" }));
  });
});
