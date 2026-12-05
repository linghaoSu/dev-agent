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
  let onMessage: (event: { data: string }) => void = () => {};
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
    onCursorMove(callback: typeof cursor) { cursor = callback; }
    onKey(callback: typeof keyboard) { keyboard = callback; }
    onData(callback: typeof input) { input = callback; }
  }
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send = send;
    addEventListener(event: string, listener: typeof onMessage) { if (event === "message") onMessage = listener; }
  }
  runInNewContext(script, {
    document: { getElementById: (id: string) => id === "terminal" ? frame : {} },
    window: { Terminal, devicePixelRatio, requestAnimationFrame: (fn: () => void) => fn() },
    location: { protocol: "https:", host: "fixture.example" },
    WebSocket: Socket,
    ResizeObserver: class {
      constructor(callback: typeof resize) { resize = callback; }
      observe() {}
    },
  });
  onMessage({ data: JSON.stringify({ type: "ready" }) });
  return {
    markup, frame, active, send, ctor,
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
