import type { Terminal } from "@xterm/xterm";

/**
 * Bound remote TUI wheel input without queueing momentum events. Normal-buffer
 * history without mouse tracking stays local; the ready-gated input handles fallback
 * arrows, so scrolling cannot send anything during connection preparation.
 */
export function bindTerminalWheel(terminal: Terminal, sendInput: (data: string) => void, now = () => performance.now()): () => void {
  const element = terminal.element;
  // Keep browser gestures out of xterm's alternate-screen arrow conversion.
  const containGesture = (event: WheelEvent) => {
    if (event.ctrlKey || event.shiftKey || event.deltaY === 0) event.stopPropagation();
  };
  element?.addEventListener("wheel", containGesture, { capture: true });
  let lastRemoteWheel = -Infinity;
  terminal.attachCustomWheelEventHandler((event) => {
    if (event.ctrlKey || event.shiftKey || event.deltaY === 0) return true;
    event.stopPropagation();
    // X10 reports clicks only; handing its wheel to xterm expands it into many arrows.
    const mouseTracking = terminal.modes.mouseTrackingMode !== "none" && terminal.modes.mouseTrackingMode !== "x10";
    if (terminal.buffer.active.type !== "alternate" && !mouseTracking) return true;
    const time = now();
    if (time - lastRemoteWheel < 50) {
      event.preventDefault();
      return false;
    }
    lastRemoteWheel = time;
    // Mouse-aware TUIs need xterm's correctly encoded mouse coordinates.
    if (mouseTracking) return true;
    event.preventDefault();
    const prefix = terminal.modes.applicationCursorKeysMode ? "\u001bO" : "\u001b[";
    sendInput(`${prefix}${event.deltaY < 0 ? "A" : "B"}`);
    return false;
  });
  return () => element?.removeEventListener("wheel", containGesture, { capture: true });
}
