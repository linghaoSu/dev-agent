import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { bindTerminalWheel } from "../apps/web/src/terminal-wheel.ts";

function setup(type: "normal" | "alternate", mouse: string = "none", applicationCursorKeysMode = false) {
  let handler!: (event: WheelEvent) => boolean;
  let time = 0;
  const send = vi.fn();
  const element = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const terminal = {
    element,
    buffer: { active: { type } }, modes: { mouseTrackingMode: mouse, applicationCursorKeysMode },
    attachCustomWheelEventHandler: (callback: typeof handler) => { handler = callback; },
  } as unknown as Terminal;
  const dispose = bindTerminalWheel(terminal, send, () => time);
  const wheel = (deltaY: number, deltaMode = 0, extras = {}) => {
    const event = { deltaY, deltaMode, ctrlKey: false, shiftKey: false, stopPropagation: vi.fn(), preventDefault: vi.fn(), ...extras } as unknown as WheelEvent;
    return { allowed: handler(event), event };
  };
  return { wheel, send, element, dispose, advance: (ms: number) => { time += ms; } };
}

describe("terminal wheel input", () => {
  it.each(["none", "x10"])("keeps normal history scrolling local and contains parent propagation (mouse %s)", (mouse) => {
    const f = setup("normal", mouse);
    const { allowed, event } = f.wheel(10000);
    expect(allowed).toBe(true);
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(["none", "x10"].flatMap((mouse) => [0, 1, 2].map((mode) => [mouse, mode] as const)))("sends one fallback arrow for a large alternate-screen wheel event (mouse %s, mode %s)", (mouse, mode) => {
    const f = setup("alternate", mouse);
    expect(f.wheel(-10000, mode).allowed).toBe(false);
    expect(f.send.mock.calls).toEqual([["\u001b[A"]]);
    for (let index = 0; index < 50; index += 1) { f.advance(0.5); f.wheel(-1000, mode); }
    expect(f.send).toHaveBeenCalledOnce();
    f.advance(50);
    expect(f.send).toHaveBeenCalledOnce(); // No timer flushes a backlog.
    f.wheel(1, mode);
    expect(f.send.mock.calls).toEqual([["\u001b[A"], ["\u001b[B"]]);
  });

  it.each(["normal", "alternate"] as const)("preserves mouse-aware TUI encoding but drops excessive momentum events in the %s buffer", (type) => {
    const f = setup(type, "any");
    expect(f.wheel(60).allowed).toBe(true);
    for (let index = 0; index < 20; index += 1) { f.advance(1); expect(f.wheel(60).allowed).toBe(false); }
    f.advance(50);
    expect(f.wheel(60).allowed).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("uses application arrows only when explicitly negotiated and preserves zoom/horizontal gestures", () => {
    const f = setup("alternate", "none", true);
    f.wheel(100);
    expect(f.send).toHaveBeenCalledWith("\u001bOB");
    expect(f.wheel(100, 0, { ctrlKey: true }).allowed).toBe(true);
    expect(f.wheel(100, 0, { shiftKey: true }).allowed).toBe(true);
    expect(f.wheel(0).allowed).toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("contains browser gestures before xterm handles them without cancelling their default action, and disposes the listener", () => {
    const f = setup("alternate");
    const [name, capture, options] = f.element.addEventListener.mock.calls[0];
    expect(name).toBe("wheel");
    expect(options).toEqual({ capture: true });
    for (const gesture of [{ ctrlKey: true }, { shiftKey: true }, { deltaY: 0 }]) {
      const event = { deltaY: 30, stopPropagation: vi.fn(), preventDefault: vi.fn(), ...gesture };
      capture(event);
      expect(event.stopPropagation).toHaveBeenCalledOnce();
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    const vertical = { deltaY: 30, stopPropagation: vi.fn() };
    capture(vertical);
    expect(vertical.stopPropagation).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    f.dispose();
    expect(f.element.removeEventListener).toHaveBeenCalledWith("wheel", capture, { capture: true });
  });
});
