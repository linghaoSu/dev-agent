import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { SessionTerminalReplay } from "../apps/server/src/session-terminal-replay.ts";

const ESC = "\u001b";
const csi = (data: string) => `${ESC}[${data}`;
let TerminalCtor: typeof Terminal;

beforeAll(() => {
  // The installed browser distribution needs self at module loading time.
  // This is a test-only oracle: no DOM/open(), network or remote input handler.
  vi.stubGlobal("self", globalThis);
  const require = createRequire(new URL("../apps/server/package.json", import.meta.url));
  TerminalCtor = require("@xterm/xterm").Terminal;
});
afterAll(() => vi.unstubAllGlobals());

async function observe(output: string, host = "") {
  const terminal = new TerminalCtor({ cols: 120, rows: 40, scrollback: 100, allowProposedApi: true });
  const reports: string[] = [];
  terminal.onData(data => reports.push(data));
  const write = (data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
  try {
    await write(host + output);
    await write(csi("?1006$p")); // Public query only inside the isolated oracle.
    return {
      buffer: terminal.buffer.active.type,
      mouse: terminal.modes.mouseTrackingMode,
      sgr: reports.includes(csi("?1006;1$y")),
      rows: Array.from({ length: 3 }, (_, index) => terminal.buffer.active.getLine(index)?.translateToString(true)),
      normalFirst: terminal.buffer.normal.getLine(0)?.translateToString(true),
    };
  } finally { terminal.dispose(); }
}

describe("Session terminal mode replay", () => {
  it("does not enable or disable a mode before observing it, and bounds plain output", () => {
    const replay = new SessionTerminalReplay(8);
    expect(replay.read()).toBe("");
    expect(replay.modes()).toBe("");
    for (let index = 0; index < 1000; index++) replay.append("plain text");
    expect(replay.read()).toBe("ain text");
    expect(replay.modes()).toBe("");
  });

  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects an invalid budget %s", budget => {
    expect(() => new SessionTerminalReplay(budget)).toThrow("budget must be positive");
  });

  it("replays the missing startup modes before the retained screen and preserves normal scrollback", async () => {
    const start = csi("?1049h") + csi("?1000;1002;1003h") + csi("?1006h") + csi("?1007l");
    const paint = csi("1;1H") + "最后屏幕";
    const stream = start + " ".repeat(210_000) + paint;
    const replay = new SessionTerminalReplay();
    replay.append(stream);
    const restored = replay.read();
    expect(restored.endsWith(paint)).toBe(true);
    expect(restored.lastIndexOf(csi("?1049h"))).toBeLessThan(restored.indexOf("最后屏幕"));
    expect(await observe(restored, "host history\r\n")).toEqual(await observe(stream, "host history\r\n"));
    expect((await observe(restored, "host history\r\n")).normalFirst).toBe("host history");
    expect((await observe(stream.slice(-200_000))).mouse).toBe("none"); // The original tail-only failure.
  });

  it.each([47, 1047, 1049])("keeps alternate alias %s at the cut and applies later exits", async mode => {
    const replay = new SessionTerminalReplay(24);
    const stream = csi(`?${mode}h`) + " ".repeat(100) + csi("1;1H") + "screen";
    replay.append(stream);
    expect((await observe(replay.read())).buffer).toBe("alternate");
    replay.append(csi(`?${mode}l`) + " ".repeat(100) + csi("1;1H") + "normal");
    expect((await observe(replay.read())).buffer).toBe("normal");
    expect(replay.modes()).not.toContain(csi(`?${mode}h`));
  });

  it("honors latest mouse and encoding resets rather than keeping initial capture", async () => {
    const replay = new SessionTerminalReplay(40);
    replay.append(csi("?1049h") + csi("?1003;1006h") + " ".repeat(100));
    replay.append(csi("?1003;1002;1000;1006l") + csi("?1007h") + " ".repeat(100));
    expect(await observe(replay.read())).toMatchObject({ buffer: "alternate", mouse: "none", sgr: false });
    expect(replay.modes()).toContain(csi("?1007h"));
    expect(replay.modes()).not.toContain(csi("?1003h"));
    replay.append(csi("?1007l") + csi("?1000;1002;1003;1006h"));
    expect(await observe(replay.read())).toMatchObject({ mouse: "any", sgr: true });
    expect(replay.modes()).toContain(csi("?1007l"));
  });

  it("preserves every chunk boundary of mode sequences, including C1 CSI", async () => {
    const stream = csi("?1049h") + csi("?1003h") + "\u009b?1006h" + csi("?1007l")
      + " ".repeat(150) + csi("2J") + csi("1;1H") + "跨块屏幕";
    const replay = new SessionTerminalReplay(100);
    for (const character of stream) replay.append(character);
    expect(await observe(replay.read())).toEqual(await observe(stream));
    expect(replay.modes()).toContain(csi("?1006h"));
  });

  it("continues a retained partial mode token when the next live output arrives", async () => {
    const replay = new SessionTerminalReplay(16);
    replay.append("old text ".repeat(20) + csi("?100"));
    const initial = replay.read();
    expect(initial.endsWith(csi("?100"))).toBe(true);
    replay.append("3h");
    expect((await observe(initial + "3h")).mouse).toBe("any");
    expect((await observe(replay.read())).mouse).toBe("any");
  });

  it.each([csi("?1003h"), "\u009b?1003h"])("keeps numeric mode continuation across every recovered offset (%j)", async sequence => {
    for (let split = 1; split < sequence.length; split++) {
      const replay = new SessionTerminalReplay(4);
      replay.append("discarded synthetic text");
      replay.append(sequence.slice(0, split));
      const modes = replay.modes();
      expect(modes).not.toContain("synthetic");
      expect((await observe(modes + sequence.slice(split))).mouse).toBe("any");
    }
  });

  it("returns current control bytes without historical text, payloads or queries", async () => {
    const replay = new SessionTerminalReplay(100);
    replay.append(csi("?1049h") + csi("?1003;1006h") + csi("?1007l"));
    replay.append("synthetic rotated credential text" + `${ESC}]0;old title\u0007` + csi("6n"));
    const modes = replay.modes();
    expect(modes).toMatch(/^(?:\u001b\[\?[\d;]+[hl])+$/);
    expect(modes).not.toContain("credential");
    expect(modes).not.toContain("title");
    expect(modes).not.toContain(csi("6n"));
    expect(await observe(modes)).toMatchObject({ buffer: "alternate", mouse: "any", sgr: true });
  });

  it.each([
    `${ESC}]0;literal-[?1003h\u0007`,
    `${ESC}Pq literal-[?1003h${ESC}\\`,
    "\u009d0;literal-[?1003h\u009c",
    "\u0090q literal-[?1003h\u009c",
  ])("never interprets OSC/DCS payload as a mode (%j)", control => {
    const replay = new SessionTerminalReplay(12);
    for (const character of control + "safe") replay.append(character);
    expect(replay.read()).toBe("safe");
    expect(replay.modes()).toBe("");
  });

  it("lets a new ESC cancel an opaque string, matching the actual parser", async () => {
    const replay = new SessionTerminalReplay(32);
    const stream = `${ESC}]0;aborted title${csi("?1003h")}safe`;
    for (const character of stream) replay.append(character);
    expect(await observe(replay.read())).toEqual(await observe(stream));
    expect((await observe(replay.modes())).mouse).toBe("any");
  });

  it.each(["\u0018", "\u001a"])("cancels an incomplete mode on %j", cancel => {
    const replay = new SessionTerminalReplay(16);
    replay.append(csi("?1003") + cancel + "h" + " ".repeat(20));
    expect(replay.modes()).toBe("");
  });

  it("handles C0 execution within a mode without losing its numeric parameters", async () => {
    const replay = new SessionTerminalReplay(8);
    replay.append(csi("?100\n3h") + " ".repeat(20));
    expect((await observe(replay.modes())).mouse).toBe("any");
  });

  it("ignores DEL in numeric modes and recovers a partial header without replaying C0 actions", async () => {
    const replay = new SessionTerminalReplay(8);
    replay.append(csi("?100\n\u007f"));
    expect(replay.modes()).toBe(csi("?100"));
    expect((await observe(replay.modes() + "3h")).mouse).toBe("any");
    replay.append("3h");
    expect((await observe(replay.modes())).mouse).toBe("any");
  });

  it.each([
    csi("?100") + "\u009d0;literal-[?1003h\u0007",
    csi("?100") + "\u0090q literal-[?1003h\u009c",
    `${ESC}]0;aborted title\u009b?1003h`,
    `${ESC}Pq aborted payload\u009b?1003h`,
  ])("honors C1 introducers cancelling another partial control (%j)", async stream => {
    const replay = new SessionTerminalReplay(16);
    for (const character of stream) replay.append(character);
    expect((await observe(replay.modes())).mouse).toBe((await observe(stream)).mouse);
    expect((await observe(replay.read())).mouse).toBe((await observe(stream)).mouse);
  });

  it("trims whole CSI controls and Unicode characters instead of unsafe fragments", () => {
    const replay = new SessionTerminalReplay(5);
    replay.append(csi("31m") + "abcdef");
    expect(replay.read()).toBe("bcdef");
    replay.append("😀abcd");
    expect(replay.read()).toBe("abcd");
    expect(replay.read()).not.toMatch(/[\uDC00-\uDFFF]/);
  });

  it("holds a partial opaque control and drops an oversized complete string as a unit", () => {
    const replay = new SessionTerminalReplay(16);
    replay.append("old" + `${ESC}]0;title`);
    expect(replay.read()).toBe("old" + `${ESC}]0;title`);
    replay.append("z".repeat(10_000));
    expect(() => replay.read()).toThrow("control state is unavailable");
    expect(replay.modes()).toBe("");
    replay.append(`${ESC}\\safe`);
    expect(replay.read()).toBe("safe");
  });

  it("rejects unknown mode effects of an oversized CSI until an actual RIS reset", async () => {
    const replay = new SessionTerminalReplay(32);
    replay.append(csi("?1003h"));
    replay.append(csi("?" + "1;".repeat(3000) + "1000h"));
    expect(() => replay.read()).toThrow("control state is unavailable");
    expect(() => replay.modes()).toThrow("mode state is unavailable");
    replay.append(`${ESC}c` + " ".repeat(100));
    expect(await observe(replay.read())).toMatchObject({ buffer: "normal", mouse: "none", sgr: false });
  });
});
