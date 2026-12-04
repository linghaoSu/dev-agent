import { describe, expect, it, vi } from "vitest";
import { readAxSessionTerminalModes } from "../apps/server/src/runtime/ax/session/replay.ts";
import { SessionTerminalReplay } from "../apps/server/src/session-terminal-replay.ts";
import type { AxExecution } from "../packages/runner/src/ax/execution.ts";

const execution = { task: { name: "own-session", atespace: "test" }, directory: "/workspace/own-execution" } as AxExecution;

function fixture(chunks: Buffer[]) {
  const cancelled = vi.fn();
  const readFile = vi.fn(async function* () {
    try { for (const chunk of chunks) yield chunk; } finally { cancelled(); }
  });
  return { guest: { readFile }, readFile, cancelled };
}

describe("AX recovered Session terminal modes", () => {
  it("reads only the frozen stdout prefix and returns controls without historical text or rotated secrets", async () => {
    const history = Buffer.from("\u001b[?1049h\u001b[?1003;1006h" + "历史 rotated-private-token ".repeat(20_000));
    const f = fixture([history.subarray(0, 13), history.subarray(13), Buffer.from("\u001b[?1003l unread future text")]);
    const modes = await readAxSessionTerminalModes({ guest: f.guest, execution, offset: history.length });
    expect(modes).toMatch(/\u001b\[\?[\d;]*1049[\d;]*h/);
    expect(modes).toMatch(/\u001b\[\?[\d;]*1003[\d;]*h/);
    expect(modes).toMatch(/\u001b\[\?[\d;]*1006[\d;]*h/);
    expect(modes.replace(/\u001b\[\?[\d;]+[hl]/g, "")).toBe("");
    expect(f.readFile).toHaveBeenCalledOnce();
    expect(f.readFile.mock.calls[0]).toEqual([execution.task, "/workspace/own-execution/stdout.log", undefined]);
    expect(f.cancelled).toHaveBeenCalledOnce();
  });

  it("ignores new suffix bytes delivered in the same file chunk and respects latest resets", async () => {
    const prefix = Buffer.from("\u001b[?1003;1006h\u001b[?1003l");
    const f = fixture([Buffer.concat([prefix, Buffer.from("\u001b[?1003h")])]);
    const modes = await readAxSessionTerminalModes({ guest: f.guest, execution, offset: prefix.length });
    expect(modes).not.toMatch(/\u001b\[\?[\d;]*1003[\d;]*h/);
    expect(modes).toMatch(/\u001b\[\?[\d;]*1003[\d;]*l/);
  });

  it("carries a split DEC mode header across the saved offset without replaying private text", async () => {
    const prefix = Buffer.from("private-history\u001b[?10");
    const f = fixture([prefix]);
    const modes = await readAxSessionTerminalModes({ guest: f.guest, execution, offset: prefix.length });
    expect(modes).not.toContain("private-history");
    const replay = new SessionTerminalReplay();
    replay.append(modes); replay.append("03hnew screen");
    expect(replay.modes()).toMatch(/\u001b\[\?[\d;]*1003[\d;]*h/);
  });

  it("rejects truncated or unavailable history without synthesizing enabled modes", async () => {
    const f = fixture([Buffer.from("\u001b[?1003h")]);
    await expect(readAxSessionTerminalModes({ guest: f.guest, execution, offset: 100 })).rejects.toThrow("shorter than its saved terminal offset");
    const unavailable = { readFile: vi.fn(async function* () { throw new Error("synthetic unavailable history"); }) };
    await expect(readAxSessionTerminalModes({ guest: unavailable, execution, offset: 1 })).rejects.toThrow("synthetic unavailable history");
  });

  it("does not read a fresh process or invent modes for ordinary stdout, and validates offsets", async () => {
    const f = fixture([Buffer.from("ordinary private text")]);
    expect(await readAxSessionTerminalModes({ guest: f.guest, execution, offset: 0 })).toBe("");
    for (const offset of [-1, NaN, Infinity, 0.5]) await expect(readAxSessionTerminalModes({ guest: f.guest, execution, offset })).rejects.toThrow("Invalid AX Session replay offset");
    expect(f.readFile).not.toHaveBeenCalled();
    expect(await readAxSessionTerminalModes({ guest: f.guest, execution, offset: 21 })).toBe("");
  });
});
