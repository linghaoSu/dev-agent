import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { renderTerminalPage } from "../apps/server/src/http/operator-auth.ts";

function mountTerminal(width: number, height: number, devicePixelRatio: number) {
  const markup = renderTerminalPage("test-task", "");
  const script = /<script>([\s\S]*?)<\/script>/.exec(markup)![1]!;
  const frame = {
    clientWidth: width, clientHeight: height, clientLeft: 0, clientTop: 0,
    scrollLeft: 0, scrollTop: 0, scrollWidth: 1324, scrollHeight: 824, addEventListener: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 38 }),
  };
  const screen = {
    getBoundingClientRect: () => ({ left: 12 - frame.scrollLeft, top: 50 - frame.scrollTop, width: 1200, height: 800 }),
  };
  const active = { cursorX: 119, cursorY: 39, baseY: 3, viewportY: 3 };
  const send = vi.fn();
  let cursor: () => void = () => {};
  let resize: () => void = () => {};
  let keyboard: () => void = () => {};
  let input: (text: string) => void = () => {};
  const ctor = vi.fn();
  let time = 0;
  let timerId = 0;
  const timers = new Map<number, () => void>();
  const warning = { hidden: true };
  const countdown = { textContent: "" };
  const write = vi.fn();
  const listeners = new Map<string, (event: { data?: string; code?: number }) => void>();
  const message = (packet: object) => listeners.get("message")?.({ data: JSON.stringify(packet) });
  class Terminal {
    cols = 120;
    rows = 40;
    options = { disableStdin: false };
    element = { querySelector: () => screen };
    buffer = { active };
    constructor(options: unknown) { ctor(options); }
    open() {}
    focus() {}
    writeln() {}
    write = write;
    onCursorMove(callback: typeof cursor) { cursor = callback; }
    onKey(callback: typeof keyboard) { keyboard = callback; }
    onData(callback: typeof input) { input = callback; }
  }
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send = send;
    addEventListener(event: string, listener: (event: { data?: string; code?: number }) => void) { listeners.set(event, listener); }
  }
  const elements = new Map<string, object>([["terminal", frame], ["idle-warning", warning], ["idle-countdown", countdown]]);
  runInNewContext(script, {
    document: { getElementById: (id: string) => elements.get(id) ?? {} },
    performance: { now: () => time },
    setInterval: (run: () => void) => { timers.set(++timerId, run); return timerId; },
    clearInterval: (id: number) => timers.delete(id),
    window: { Terminal, devicePixelRatio, requestAnimationFrame: (fn: () => void) => fn() },
    location: { protocol: "https:", host: "fixture.example" },
    WebSocket: Socket,
    ResizeObserver: class {
      constructor(callback: typeof resize) { resize = callback; }
      observe() {}
    },
  });
  message({ type: "ready" });
  return {
    markup, frame, active, send, ctor, warning, countdown, write, timers, message,
    advance: (ms: number) => { time += ms; for (const run of timers.values()) run(); },
    close: () => listeners.get("close")?.({ code: 1000 }),
    cursor: () => cursor(),
    resize: () => resize(),
    reply: (text: string) => input(text),
    type: (text: string) => {
      active.viewportY = active.baseY; // xterm scrolls to the prompt before emitting user input.
      keyboard();
      input(text);
    },
  };
}

describe("standalone fixed-size WebTTY", () => {
  it.each([[1300, 720, 1], [1915, 1050, 1], [1300, 720, 1.25], [1915, 1050, 1.25]])(
    "keeps the Docker terminal cursor visible at %s by %s and scale %s", (width, height, scale) => {
      const f = mountTerminal(Math.floor(width / scale), Math.floor(height / scale) - 38, scale);
      expect(f.ctor).toHaveBeenCalledWith(expect.objectContaining({ cols: 120, rows: 40 }));
      expect(f.markup).toContain("overflow: auto");
      f.cursor();
      expect(f.frame.scrollTop).toBe(Math.max(0, 812 - f.frame.clientHeight));
      expect(f.frame.scrollLeft).toBe(Math.max(0, 1212 - f.frame.clientWidth));
    },
  );

  it("reveals the stationary cursor after shrinking the viewport", () => {
    const f = mountTerminal(1300, 850, 1);
    f.cursor();
    expect(f.frame.scrollTop).toBe(0);
    f.frame.clientHeight = 500;
    f.resize();
    expect(f.frame.scrollTop).toBe(312);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("preserves history while viewing scrollback and restores the cursor on explicit input", () => {
    const f = mountTerminal(800, 500, 1);
    f.active.viewportY = 1;
    f.cursor();
    expect(f.frame.scrollTop).toBe(0);
    expect(f.send).not.toHaveBeenCalled();
    f.reply("\u001b[40;120R");
    expect(f.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "input", data: "\u001b[40;120R" }));
    expect(f.active.viewportY).toBe(1);
    expect(f.frame.scrollTop).toBe(0);
    f.type("next prompt\r");
    expect(f.frame.scrollTop).toBe(312);
    expect(f.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "input", data: "next prompt\r" }));
  });
});

describe("standalone WebTTY idle warning", () => {
  it("shows the server deadline on late attach and ignores stale packets after activity or close", () => {
    const generation = "dc4e9d58-4ade-439e-84df-001360da7a90";
    const original = mountTerminal(1300, 720, 1);
    const packet = (sequence: number, now: number, closeAt: number | null, boot = generation) =>
      ({ type: "data", data: "Server warning fallback", idleWarning: { generation: boot, sequence, now, closeAt } });
    expect(original.markup).toContain('id="idle-warning" role="status" hidden');
    original.message(packet(1, 100_000, 400_000));
    expect(original.warning.hidden).toBe(false);
    expect(original.countdown.textContent).toBe("5:00 后关闭");
    expect(original.write).not.toHaveBeenCalled();
    original.advance(75_000);

    const reconnected = mountTerminal(1300, 720, 1);
    reconnected.message(packet(1, 175_000, 400_000));
    expect(reconnected.countdown.textContent).toBe(original.countdown.textContent);
    expect(reconnected.countdown.textContent).toBe("3:45 后关闭");
    reconnected.message(packet(2, 180_000, null));
    reconnected.message(packet(1, 180_000, 400_000));
    reconnected.message(packet(4, 180_000, 400_000, "03a6fadf-cbe9-40f2-b07b-a6dab1a270bd"));
    expect(reconnected.warning.hidden).toBe(true);
    expect(reconnected.timers.size).toBe(0);

    reconnected.message(packet(3, 220_000, 221_000));
    reconnected.advance(1_000);
    expect(reconnected.countdown.textContent).toBe("正在确认是否关闭");
    expect(reconnected.timers.size).toBe(0);
    reconnected.close();
    reconnected.message(packet(4, 222_000, 400_000));
    expect(reconnected.warning.hidden).toBe(true);
    expect(reconnected.countdown.textContent).toBe("");
  });
});
