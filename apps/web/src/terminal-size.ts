import type { Terminal } from "@xterm/xterm";

/** Fit only a Session that can confirm the same remote PTY dimensions. */
export function fitSessionTerminal(terminal: Terminal, frame: HTMLElement): void {
  // shortcut: Cell metrics use the app's xterm screen CSS; use a supported fit API if its DOM changes.
  const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  const cellWidth = Number.parseFloat(screen?.style.width ?? "") / terminal.cols;
  const cellHeight = Number.parseFloat(screen?.style.height ?? "") / terminal.rows;
  if (!(cellWidth > 0 && cellHeight > 0)) return;
  const style = getComputedStyle(frame);
  const viewport = terminal.element?.querySelector<HTMLElement>(".xterm-viewport");
  const scrollbar = viewport ? Math.max(0, viewport.offsetWidth - viewport.clientWidth) : 0;
  const width = frame.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight) - scrollbar;
  const height = frame.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
  if (width < 2 * cellWidth || height < 2 * cellHeight || !Number.isFinite(width) || !Number.isFinite(height)) return;
  terminal.resize(Math.min(500, Math.floor(width / cellWidth)), Math.min(400, Math.floor(height / cellHeight)));
}
