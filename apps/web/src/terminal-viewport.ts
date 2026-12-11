import type { Terminal } from "@xterm/xterm";

function scrollDelta(start: number, end: number, min: number, max: number): number {
  if (start < min) return start - min;
  return Math.max(0, end - max);
}

/** Keep the live PTY prompt reachable without leaving inspected history. */
export function bindTerminalViewport(terminal: Terminal, frame: HTMLElement) {
  const terminalScreen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!terminalScreen) return undefined;
  const screen = terminalScreen;
  const detail = frame.closest<HTMLElement>(".detail-body");
  const containers = [frame, ...(detail ? [detail] : [])];
  // A fitted frame already contains the PTY height. Let the task panel follow
  // it vertically, while the frame can still correct a clipped rightmost caret.
  const fitted = () => frame.classList.contains("terminal-frame-resizable");
  const position = () => containers.map(element => [element.scrollLeft, element === frame && fitted() ? 0 : element.scrollTop] as const);
  const viewportGeometry = () => containers.flatMap(element =>
    [element.clientWidth, element.clientHeight, element.scrollWidth, element.scrollHeight]);
  let saved = position();
  let geometry = viewportGeometry();
  let following = true;
  // Only carets visited by local editing can mark continuation rows. Static
  // terminal decorations below the caret never claim space by themselves.
  const draftRows = new Map<number, string>();
  const terminalGeometry = () => `${terminal.buffer.active.type}:${terminal.cols}:${terminal.rows}`;
  let draftGeometry = terminalGeometry();
  let outputParsed = false;
  let animation = 0;

  function offset(element: HTMLElement, stickToBottom = false) {
    const buffer = terminal.buffer.active;
    if (buffer.viewportY !== buffer.baseY) return undefined;
    const cell = screen.getBoundingClientRect();
    const width = cell.width / terminal.cols;
    const height = cell.height / terminal.rows;
    if (!(width > 0 && height > 0)) return undefined;
    const bounds = element.getBoundingClientRect();
    const left = bounds.left + element.clientLeft;
    const top = bounds.top + element.clientTop;
    const x = cell.left + Math.min(buffer.cursorX, terminal.cols - 1) * width;
    // At wide columns the DOM renderer's accumulated glyph advances can
    // exceed the nominal grid, even though both use the same terminal font.
    const paintedCursor = screen.querySelector(`.xterm-rows > div:nth-child(${buffer.cursorY + 1}) .xterm-cursor`)
      ?.getBoundingClientRect();
    const cursorLeft = paintedCursor && paintedCursor.width > 0 ? paintedCursor.left : x;
    const cursorRight = paintedCursor && paintedCursor.width > 0 ? paintedCursor.right : x + width;
    const right = left + element.clientWidth;
    // Fitting can leave a fixed-width scroll offset that clips the prompt
    // even though the caret itself is visible. Retain only what it needs.
    const horizontal = element === frame && fitted()
      ? Math.max(-element.scrollLeft, cursorRight - right)
      : scrollDelta(cursorLeft, cursorRight, left, right);
    const y = cell.top + buffer.cursorY * height;
    const bottom = top + element.clientHeight;
    // A native redraw can move the prompt upward after printing an answer.
    // While following in task detail, keep the prompt at the bottom to make
    // room for the preceding output, even if the prompt is already visible.
    let vertical = scrollDelta(y, y + height, top, bottom);
    if (detail && stickToBottom) {
      const extents = containers.map(container => {
        const start = container.getBoundingClientRect().top + container.clientTop;
        return { start, end: start + container.clientHeight };
      });
      const visibleTop = Math.max(0, ...extents.map(extent => extent.start));
      const visibleBottom = Math.min(window.innerHeight, ...extents.map(extent => extent.end));
      const showsDraftTail = [...draftRows.keys()].some(row => {
        const rowTop = cell.top + (row - buffer.baseY) * height;
        return rowTop > y && rowTop < visibleBottom && rowTop + height > visibleTop;
      });
      // Keep a visible draft tail in place. For new output, use the vacant
      // space below the caret to show more of the preceding answer.
      const preferred = showsDraftTail ? 0 : y + height - visibleBottom;
      // Clamp to the full caret visibility interval and the physical scroll
      // range. A sub-row viewport shows the lower edge of the caret.
      const caretDelta = Math.max(y + height - visibleBottom, Math.min(preferred, y - visibleTop));
      vertical = Math.max(-element.scrollTop,
        Math.min(caretDelta, element.scrollHeight - element.clientHeight - element.scrollTop));
    }
    return {
      x: horizontal,
      y: element === frame && fitted() ? 0 : vertical,
    };
  }

  function trackScroll() {
    const current = position();
    const nextGeometry = viewportGeometry();
    // A width change can reflow the controls and move the terminal's scroll
    // offset. Preserve the operator's follow mode through that layout change.
    const changedGeometry = nextGeometry.some((value, index) => value !== geometry[index]);
    geometry = nextGeometry;
    if (!changedGeometry && containers.some((element, index) => {
      // Resizing can clamp last frame's scroll offsets without a user scroll.
      const [x, y] = saved[index]!;
      const [scrollLeft, scrollTop] = current[index]!;
      return Math.abs(scrollLeft - Math.min(x, element.scrollWidth - element.clientWidth)) >= 1 ||
        (element !== frame || !fitted()) && Math.abs(scrollTop - Math.min(y, element.scrollHeight - element.clientHeight)) >= 1;
    })) {
      following = containers.every(element => {
        const delta = offset(element);
        return delta && Math.abs(delta.x) < 1 && Math.abs(delta.y) < 1;
      });
    }
    saved = current;
  }

  function schedule() {
    if (animation || terminal.options.disableStdin) return;
    animation = requestAnimationFrame(() => {
      animation = 0;
      const showRecentOutput = outputParsed;
      outputParsed = false;
      if (fitted() && frame.scrollTop !== 0) frame.scrollTop = 0;
      trackScroll();
      if (!following || terminal.options.disableStdin) return;
      for (const element of containers) {
        const delta = offset(element, showRecentOutput);
        if (!delta) break;
        // Browsers can round scrollLeft to whole pixels. Round toward visible content.
        element.scrollLeft += delta.x < 0 ? Math.floor(delta.x) : Math.ceil(delta.x);
        element.scrollTop += delta.y;
      }
      saved = position();
    });
  }

  function resumeFollowing() {
    following = true;
    saved = position();
    schedule();
  }

  function recordLocalInput() {
    const buffer = terminal.buffer.active;
    if (buffer.viewportY === buffer.baseY) {
      const row = buffer.baseY + buffer.cursorY;
      const text = buffer.getLine(row)?.translateToString(true).trim();
      if (text) draftRows.set(row, text);
    }
    resumeFollowing();
  }

  const observer = new ResizeObserver(schedule);
  for (const element of containers) {
    element.addEventListener("scroll", trackScroll);
    observer.observe(element);
  }
  observer.observe(screen);
  frame.addEventListener("input", recordLocalInput);
  frame.addEventListener("paste", recordLocalInput, true);
  frame.addEventListener("focusin", schedule);
  const render = terminal.onRender(schedule);
  const parsed = terminal.onWriteParsed(() => {
    const buffer = terminal.buffer.active;
    const geometry = terminalGeometry();
    if (draftGeometry !== geometry) {
      draftRows.clear();
      draftGeometry = geometry;
    }
    const first = buffer.baseY;
    const end = first + terminal.rows;
    const textAt = (row: number) => buffer.getLine(row)?.translateToString(true).trim();
    let movedRows: Map<string, number | null> | undefined;
    const tracked = [...draftRows];
    draftRows.clear();
    for (const [row, text] of tracked) {
      if (row >= first && row < end && textAt(row) === text) {
        draftRows.set(row, text);
        continue;
      }
      // A paste can move unchanged continuation lines. Follow a unique
      // match in the live screen; identical candidates provide no position.
      if (!movedRows) {
        movedRows = new Map();
        for (let candidate = first; candidate < end; candidate++) {
          const value = textAt(candidate);
          if (value) movedRows.set(value, movedRows.has(value) ? null : candidate);
        }
      }
      const moved = movedRows.get(text);
      if (moved != null) draftRows.set(moved, text);
    }
    outputParsed = true;
    schedule();
  });
  const key = terminal.onKey(recordLocalInput);
  function dispose() {
    cancelAnimationFrame(animation);
    observer.disconnect();
    for (const element of containers) element.removeEventListener("scroll", trackScroll);
    frame.removeEventListener("input", recordLocalInput);
    frame.removeEventListener("paste", recordLocalInput, true);
    frame.removeEventListener("focusin", schedule);
    render.dispose();
    parsed.dispose();
    key.dispose();
  }
  return {
    dispose,
    focusPrompt(returnToLive: boolean) {
      // Browser focus scrolling would look like a user leaving the live cursor.
      terminal.textarea?.focus({ preventScroll: true });
      if (!returnToLive) {
        schedule();
        return;
      }
      terminal.scrollToBottom();
      draftRows.clear();
      draftGeometry = terminalGeometry();
      outputParsed = false;
      resumeFollowing();
    },
  };
}
