import type { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";
import { fitSessionTerminal } from "../apps/web/src/terminal-size.ts";

afterEach(() => vi.unstubAllGlobals());

function fixture(width = 500, height = 396, screenWidth = "1080px") {
  vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "20px", paddingRight: "20px", paddingTop: "18px", paddingBottom: "18px" }));
  const terminal = { cols: 120, rows: 40, resize: vi.fn(), element: { querySelector: (selector: string) =>
    selector === ".xterm-screen" ? { style: { width: screenWidth, height: "720px" } } : { offsetWidth: 400, clientWidth: 385 } } };
  const frame = { clientWidth: width, clientHeight: height } as HTMLElement;
  return { terminal, frame, fit: () => fitSessionTerminal(terminal as unknown as Terminal, frame) };
}

it("fits complete cells within the visible frame, excluding padding and the scrollbar", () => {
  const f = fixture(); f.fit();
  expect(f.terminal.resize).toHaveBeenCalledWith(49, 20);
});

it.each([[0, 0, "1080px"], [55, 72, "1080px"], [500, 396, ""], [500, 396, "0px"]])("keeps the last dimensions for hidden or unmeasured terminals (%s %s %s)", (width, height, screenWidth) => {
  const f = fixture(width, height, screenWidth); f.fit();
  expect(f.terminal.resize).not.toHaveBeenCalled();
});

it("caps local dimensions at the server's PTY bounds", () => {
  const f = fixture(100_000, 100_000); f.fit();
  expect(f.terminal.resize).toHaveBeenCalledWith(500, 400);
});
