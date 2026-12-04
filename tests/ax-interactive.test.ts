import { describe, expect, it, vi } from "vitest";
import { AxInteractiveProcess, type AxInteractiveGuest } from "../packages/runner/src/ax/interactive.ts";
import type { AxProcess } from "../packages/runner/src/ax/guest.ts";
const ref = { name: "session-probe", atespace: "test" };
const exit: AxProcess = { processId: "proc-test", state: "PROCESS_STATE_EXITED", exitCode: 7 };
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function fixture(onDetachStart?: () => void) {
  const guest: AxInteractiveGuest = { followProcess: vi.fn(), writeProcessInput: vi.fn(async () => {}), stopProcess: vi.fn(async () => exit) };
  const cleanup = vi.fn(async () => {});
  const process = new AxInteractiveProcess(guest, ref, exit.processId, { followTimeoutMs: 1000, cleanup, onDetachStart });
  const close = vi.fn(), error = vi.fn(), data = vi.fn();
  process.on("close", close).on("cleanupError", error).on("transportError", error).on("data", data);
  return { guest, process, cleanup, close, error, data };
}
describe("AX interactive transport", () => {
  it("serializes resize between byte-exact inputs and prevents wheel compaction across geometry", async () => {
    const f = fixture(), events: unknown[] = []; let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementation(async (_r, _p, b) => {
      events.push(b); if (events.length === 1) await new Promise<void>(resolve => { release = resolve; });
    });
    const resize = vi.fn(async (cols: number, rows: number) => { events.push({ cols, rows }); return { cols, rows }; });
    const p = new AxInteractiveProcess(f.guest, ref, exit.processId, { followTimeoutMs: 1000, prepareTerminalResize: async () => true, resize });
    expect(await p.prepareTerminalResize()).toBe(true);
    p.write(Buffer.from("first")); await flush();
    p.write("\u001b[A", { kind: "wheel" }); p.write("\u001b[B", { kind: "wheel" });
    const resized = p.resize(189, 64);
    p.write("\u001b[A", { kind: "wheel" }); p.write("\u001b[B", { kind: "wheel" }); p.write(Buffer.from("last"));
    release(); expect(await resized).toEqual({ cols: 189, rows: 64 }); await flush();
    expect(events).toEqual([Buffer.from("first"), "\u001b[B", { cols: 189, rows: 64 }, "\u001b[B", Buffer.from("last")]);
  });
  it("drains an already-sent resize on detach without stopping the native process or sending queued input", async () => {
    const f = fixture(); let release!: () => void;
    const resize = vi.fn(() => new Promise<{ cols: number; rows: number }>(resolve => { release = () => resolve({ cols: 189, rows: 64 }); }));
    const p = new AxInteractiveProcess(f.guest, ref, exit.processId, { followTimeoutMs: 1000, resize });
    const resized = p.resize(189, 64); await flush(); p.write("queued");
    let drained = false; const detach = p.detach().then(() => { drained = true; }); await flush(); expect(drained).toBe(false);
    release(); await resized; await detach;
    expect(f.guest.writeProcessInput).not.toHaveBeenCalled(); expect(f.guest.stopProcess).not.toHaveBeenCalled();
  });
  it("fences input after unknown resize and never retries the helper", async () => {
    const f = fixture(), resize = vi.fn(async () => { throw new Error("readback lost"); });
    const p = new AxInteractiveProcess(f.guest, ref, exit.processId, { followTimeoutMs: 1000, resize }); p.on("transportError", f.error);
    const resized = p.resize(189, 64); p.write("later");
    await expect(resized).rejects.toThrow("readback lost"); await flush();
    expect(resize).toHaveBeenCalledOnce(); expect(f.guest.writeProcessInput).not.toHaveBeenCalled();
    expect(() => p.write("retry")).toThrow("unconfirmed"); expect(() => p.resize(189, 64)).toThrow("unconfirmed");
  });
  it("drains a sent resize before exit confirmation and retains an unknown intent without cleanup", async () => {
    const f = fixture(); let reject!: (error: Error) => void;
    const resize = vi.fn(() => new Promise<{ cols: number; rows: number }>((_resolve, rejectResize) => { reject = rejectResize; }));
    const confirm = vi.fn(async () => { throw new Error("resize intent remains pending"); });
    const p = new AxInteractiveProcess(f.guest, ref, exit.processId, { followTimeoutMs: 1000, resize, onConfirmedExit: confirm, cleanup: f.cleanup });
    p.on("transportError", f.error); const close = vi.fn(); p.on("close", close);
    const resized = p.resize(189, 64), resizeResult = expect(resized).rejects.toThrow("readback lost"); await flush();
    const termination = p.terminate(), terminationResult = expect(termination).rejects.toThrow("intent remains pending"); await flush();
    expect(confirm).not.toHaveBeenCalled(); expect(f.cleanup).not.toHaveBeenCalled();
    reject(new Error("readback lost")); await resizeResult; await terminationResult;
    expect(confirm).toHaveBeenCalledOnce(); expect(f.cleanup).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
    await p.detach(); expect(resize).toHaveBeenCalledOnce();
  });
  it("discards only a proven unsent stale-owner resize and continues with the new owner's queued input", async () => {
    const f = fixture(), resize = vi.fn(async () => { throw Object.assign(new Error("owner moved before intent"), { code: "AX_RESIZE_NOT_SENT" }); });
    const p = new AxInteractiveProcess(f.guest, ref, exit.processId, { followTimeoutMs: 1000, resize }); p.on("transportError", f.error);
    const resized = p.resize(189, 64); p.write("new owner"); await expect(resized).rejects.toThrow("before intent"); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map(c => c[2])).toEqual(["new owner"]); expect(f.error).not.toHaveBeenCalled();
  });
  it("rejects inherited pending resize state and invalid dimensions without IO", async () => {
    const f = fixture(), resize = vi.fn(async (cols: number, rows: number) => ({ cols, rows }));
    const blocked = new AxInteractiveProcess(f.guest, ref, exit.processId, { followTimeoutMs: 1000, inputBlocked: true, resize });
    expect(() => blocked.write("input")).toThrow("unconfirmed"); expect(() => blocked.resize(189, 64)).toThrow("unconfirmed");
    const p = new AxInteractiveProcess(f.guest, ref, exit.processId, { followTimeoutMs: 1000, resize });
    expect(() => p.resize(501, 64)).toThrow("invalid"); expect(() => p.resize(189, 401)).toThrow("invalid");
    expect(resize).not.toHaveBeenCalled(); expect(f.guest.writeProcessInput).not.toHaveBeenCalled();
  });
  it("keeps an already-confirmed normal close's observer heartbeat until its cleanup settles", async () => {
    const stopObserving = vi.fn(), f = fixture(stopObserving);
    let complete!: () => void;
    f.cleanup.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    vi.mocked(f.guest.followProcess).mockResolvedValueOnce({ process: exit, offsets: { stdout: 0, stderr: 0 } });
    f.process.resumeOutput(); await flush();
    expect(f.cleanup).toHaveBeenCalledOnce();
    const detached = f.process.detach();
    expect(() => f.process.write("new input")).toThrow("closed");
    expect(stopObserving).not.toHaveBeenCalled();
    complete(); await detached;
    expect(stopObserving).toHaveBeenCalledOnce();
    expect(f.cleanup).toHaveBeenCalledOnce(); expect(f.close).toHaveBeenCalledOnce();
    expect(f.guest.stopProcess).not.toHaveBeenCalled();
  });

  it("detaches local IO only after in-flight input and Follow settle without stopping or cleaning the process", async () => {
    const f = fixture();
    let inputDone!: () => void, followDone!: () => void;
    let signal: AbortSignal | undefined;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>(resolve => { inputDone = resolve; }));
    vi.mocked(f.guest.followProcess).mockImplementationOnce(async (_ref, _id, options) => {
      signal = options.signal;
      await new Promise<void>(resolve => { followDone = resolve; });
      throw signal?.reason;
    });
    f.process.resumeOutput();
    f.process.write("already sent"); await flush();
    f.process.write("still queued");
    expect(f.guest.writeProcessInput).toHaveBeenCalledOnce();
    let drained = false;
    const detach = (f.process as AxInteractiveProcess & { detach(): Promise<void> }).detach();
    detach.then(() => { drained = true; });
    expect(signal?.aborted).toBe(true);
    expect(() => f.process.write("new input")).toThrow("closed");
    await flush();
    expect(drained).toBe(false);
    inputDone(); await flush();
    expect(drained).toBe(false);
    followDone(); await detach;
    expect(f.guest.writeProcessInput).toHaveBeenCalledOnce();
    expect(f.guest.stopProcess).not.toHaveBeenCalled();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.error).not.toHaveBeenCalled();
    f.process.resumeOutput();
    expect(f.guest.followProcess).toHaveBeenCalledOnce();
  });

  it("coalesces explicit fallback wheels behind an in-flight write without draining a momentum backlog", async () => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    f.process.write("\u001b[A", { kind: "wheel" }); await flush();
    for (let index = 0; index < 100; index += 1) f.process.write(index % 2 ? "\u001bOB" : "\u001b[A", { kind: "wheel" });
    expect(f.guest.writeProcessInput).toHaveBeenCalledOnce();
    release(); await flush(); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map(call => call[2])).toEqual(["\u001b[A", "\u001bOB"]);
  });

  it("separates fallback wheels from real keyboard arrows, paste and mouse clicks", async () => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    f.process.write("first"); await flush();
    f.process.write("\u001b[A", { kind: "wheel" }); f.process.write("\u001b[B", { kind: "wheel" });
    f.process.write("\u001b[A"); f.process.write("paste\r"); f.process.write("\u001b[<0;2;3M");
    f.process.write("\u001bOA", { kind: "wheel" }); f.process.write("\u001bOB", { kind: "wheel" });
    release(); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map(call => call[2])).toEqual([
      "first", "\u001b[B", "\u001b[A", "paste\r", "\u001b[<0;2;3M", "\u001bOB",
    ]);
  });

  it("rejects arbitrary text marked as wheel and discards pending fallback wheels after unknown input", async () => {
    const f = fixture();
    expect(() => f.process.write("paste\r", { kind: "wheel" })).toThrow("single up/down arrow");
    vi.mocked(f.guest.writeProcessInput).mockRejectedValueOnce(new Error("ambiguous"));
    f.process.write("first"); f.process.write("\u001b[A", { kind: "wheel" }); f.process.write("\u001b[B", { kind: "wheel" });
    await flush();
    expect(f.guest.writeProcessInput).toHaveBeenCalledOnce();
    expect(f.error).toHaveBeenCalledOnce();
    expect(() => f.process.write("\u001b[B", { kind: "wheel" })).toThrow("unconfirmed");
  });

  it("coalesces only unsent adjacent mouse wheels behind one confirmed write", async () => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    f.process.write("keyboard before wheel"); await flush();
    for (let index = 1; index <= 100; index += 1) f.process.write(`\u001b[<65;${index};3M`);
    expect(f.guest.writeProcessInput).toHaveBeenCalledOnce();
    release(); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map((call) => call[2])).toEqual(["keyboard before wheel", "\u001b[<65;100;3M"]);
    await flush();
    expect(f.guest.writeProcessInput).toHaveBeenCalledTimes(2);
  });

  it("coalesces binary SGR samples while preserving legacy mouse and split UTF8 bytes in order", async () => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const first = Buffer.from("first"), latest = Buffer.from("\u001b[<65;96;1M");
    const legacy = Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x80, 0x21]), utf8 = Buffer.from("你好");
    f.process.write(first); await flush();
    f.process.write("\u001b[<64;1;1M"); f.process.write(latest);
    for (const bytes of [legacy, utf8.subarray(0, 1), utf8.subarray(1)]) f.process.write(bytes);
    f.process.write(Buffer.from("\u001b[<64;1;1M")); f.process.write("\u001b[<65;2;1M");
    release(); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map(call => call[2]))
      .toEqual([first, latest, legacy, utf8.subarray(0, 1), utf8.subarray(1), "\u001b[<65;2;1M"]);
  });

  it.each(["batched", "fragmented"])("coalesces pending %s SGR wheels without depending on input chunk boundaries", async kind => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    f.process.write("first"); await flush();
    let latest!: Buffer;
    for (let index = 1; index <= 100; index++) {
      latest = Buffer.from(`\u001b[<65;${index};3M`);
      if (kind === "batched") f.process.write(Buffer.concat([Buffer.from("\u001b[<64;1;3M"), latest]));
      else for (const byte of latest) f.process.write(Buffer.from([byte]));
    }
    expect(f.guest.writeProcessInput).toHaveBeenCalledOnce();
    release(); await flush();
    expect(f.guest.writeProcessInput).toHaveBeenCalledTimes(2);
    expect(Buffer.from(vi.mocked(f.guest.writeProcessInput).mock.calls[1]![2])).toEqual(latest);
  });

  it("still coalesces a pending wheel when an earlier input from the same batch is in flight", async () => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    f.process.write("first"); f.process.write("\u001b[<64;1;3M");
    await flush();
    f.process.write("\u001b[<65;2;3M");
    release(); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map(call => call[2])).toEqual(["first", "\u001b[<65;2;3M"]);
  });

  it("keeps mixed chunks and incomplete prefixes as byte-exact barriers between wheel runs", async () => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const first = Buffer.from("first"), mixed = Buffer.from("\u001b[<64;1;3M你好\u001b[<0;2;3M\u001b[unknown\u001b[<65;2;3M");
    const prefix = Buffer.from("\u001b[<65;1;"), latest = Buffer.from("\u001b[<65;4;3M");
    f.process.write(first); await flush();
    f.process.write("\u001b[<64;1;3M"); f.process.write("\u001b[<65;2;3M");
    f.process.write(mixed); f.process.write(prefix);
    f.process.write(Buffer.from("\u001b[<64;3;3M")); f.process.write(latest);
    release(); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map(call => call[2]))
      .toEqual([first, "\u001b[<65;2;3M", mixed, prefix, latest]);
  });

  it.each(["queued", "already sent"])("keeps split bracketed-paste payload opaque when its start is %s", async kind => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const start = Buffer.from("\u001b[200~"), end = Buffer.from("\u001b[201~"), utf8 = Buffer.from("你好");
    const payload = [Buffer.from("\u001b[<64;1;3M"), Buffer.from("\u001b[<65;2;3M"), utf8.subarray(0, 1), utf8.subarray(1)];
    if (kind === "already sent") f.process.write(start);
    else f.process.write("first");
    await flush();
    if (kind === "queued") for (const byte of start) f.process.write(Buffer.from([byte]));
    for (const chunk of payload) f.process.write(chunk);
    for (const byte of end) f.process.write(Buffer.from([byte]));
    release(); await flush();
    const received = vi.mocked(f.guest.writeProcessInput).mock.calls.slice(kind === "queued" ? 1 : 0).map(call => Buffer.from(call[2]));
    expect(Buffer.concat(received)).toEqual(Buffer.concat([start, ...payload, end]));
    f.process.write(Buffer.from("\u001b[<64;3;3M")); f.process.write(Buffer.from("\u001b[<65;4;3M"));
    await flush();
    expect(Buffer.from(vi.mocked(f.guest.writeProcessInput).mock.calls.at(-1)![2])).toEqual(Buffer.from("\u001b[<65;4;3M"));
  });

  it.each([["\u001b]title;", "\u0007"], ["\u001bPopaque;", "\u001b\\"]])("preserves SGR-looking bytes inside a split opaque input string %j", async (start, end) => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    f.process.write(start); await flush();
    const payload = ["\u001b[<64;1;3M", "\u001b[<65;2;3M"];
    for (const chunk of [...payload, end]) f.process.write(chunk);
    release(); await flush();
    expect(Buffer.concat(vi.mocked(f.guest.writeProcessInput).mock.calls.map(call => Buffer.from(call[2]))))
      .toEqual(Buffer.from(start + payload.join("") + end));
  });

  it.each(["\u001b", "\u001b[<65;1;", "\u001b[unknown"])("sends incomplete or unknown input %j without waiting for another chunk", async input => {
    const f = fixture();
    f.process.write(Buffer.from(input)); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map(call => call[2])).toEqual([Buffer.from(input)]);
  });

  it("does not resend ambiguous binary input or send queued later bytes", async () => {
    const f = fixture(), legacy = Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x80, 0x21]);
    vi.mocked(f.guest.writeProcessInput).mockRejectedValueOnce(new Error("ambiguous"));
    f.process.write(legacy); f.process.write(Buffer.from("\u001b[<65;2;1M"));
    await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map(call => call[2])).toEqual([legacy]);
    expect(f.error).toHaveBeenCalledOnce();
    expect(() => f.process.write(Buffer.from("later"))).toThrow("unconfirmed");
  });

  it("keeps keys, paste and ordinary mouse clicks in their exact order", async () => {
    const f = fixture();
    let release!: () => void;
    vi.mocked(f.guest.writeProcessInput).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const before = "\u001b[<64;1;3M", after = "\u001b[<65;2;3M", click = "\u001b[<0;2;3M";
    f.process.write("first"); await flush();
    for (const text of [before, "\u001b[A", "paste text\r", click, after]) f.process.write(text);
    release(); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls.map((call) => call[2])).toEqual(["first", before, "\u001b[A", "paste text\r", click, after]);
  });

  it("never sends pending wheel samples after an ambiguous write or confirmed stop", async () => {
    const f = fixture();
    vi.mocked(f.guest.writeProcessInput).mockRejectedValueOnce(new Error("ambiguous"));
    f.process.write("first"); f.process.write("\u001b[<65;1;3M"); f.process.write("\u001b[<65;2;3M");
    await flush();
    expect(f.guest.writeProcessInput).toHaveBeenCalledOnce();
    expect(f.error).toHaveBeenCalledOnce();
    expect(() => f.process.write("\u001b[<65;3;3M")).toThrow("unconfirmed");
    const stopped = fixture();
    stopped.process.write("\u001b[<65;1;3M");
    await stopped.process.terminate(); await flush();
    expect(stopped.guest.writeProcessInput).not.toHaveBeenCalled();
  });

  it("decodes split UTF8 independently per stream and closes on the exit receipt", async () => {
    const f = fixture();
    vi.mocked(f.guest.followProcess).mockImplementation(async (_r, _id, options) => {
      const bytes = Buffer.from("你好");
      await options.onOutput?.("stdout", bytes.subarray(0, 2), { stdout: 2, stderr: 0 });
      await options.onOutput?.("stderr", Buffer.from("!"), { stdout: 2, stderr: 1 });
      await options.onOutput?.("stdout", bytes.subarray(2), { stdout: 6, stderr: 1 });
      return { process: exit, offsets: { stdout: 6, stderr: 1 } };
    });
    f.process.resumeOutput(); await flush();
    expect(f.data.mock.calls.map(([text]) => text).join("")).toBe("!你好");
    expect(f.process.getOutputOffsets()).toEqual({ stdout: 6, stderr: 1 });
    expect(f.close.mock.calls).toEqual([[7]]); expect(f.cleanup).toHaveBeenCalledTimes(1);
  });
  it("retains identity and offsets after disconnect and explicitly reconnects without launch", async () => {
    const f = fixture();
    vi.mocked(f.guest.followProcess).mockImplementationOnce(async (_r, _id, o) => { await o.onOutput?.("stdout", Buffer.from("a"), { stdout: 1, stderr: 0 }); throw new Error("disconnected"); })
      .mockResolvedValueOnce({ process: exit, offsets: { stdout: 1, stderr: 0 } });
    f.process.resumeOutput();
    f.process.resumeOutput();
    expect(f.guest.followProcess).toHaveBeenCalledTimes(1);
    await flush();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.error).toHaveBeenCalledTimes(1);
    f.process.resumeOutput();
    await flush();
    expect(f.guest.followProcess).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.guest.followProcess).mock.calls[1].slice(0, 2)).toEqual([ref, exit.processId]);
    expect(vi.mocked(f.guest.followProcess).mock.calls[1][2].offsets).toEqual({ stdout: 1, stderr: 0 });
    expect(f.close.mock.calls).toEqual([[7]]);
  });
  it("never closes on a mismatching process receipt", async () => {
    const f = fixture(); vi.mocked(f.guest.followProcess).mockResolvedValue({ process: { ...exit, processId: "another" }, offsets: { stdout: 0, stderr: 0 } });
    f.process.resumeOutput(); await flush(); expect(f.close).not.toHaveBeenCalled(); expect(f.cleanup).not.toHaveBeenCalled(); expect(f.error).toHaveBeenCalledTimes(1);
  });
  it("serializes input and never retries an ambiguous write or sends queued later input", async () => {
    const f = fixture(); vi.mocked(f.guest.writeProcessInput).mockRejectedValueOnce(new Error("lost reply"));
    f.process.write("first"); f.process.write("second"); await flush();
    expect(vi.mocked(f.guest.writeProcessInput).mock.calls).toEqual([[ref, exit.processId, "first"]]); expect(f.close).not.toHaveBeenCalled(); expect(f.error).toHaveBeenCalledTimes(1);
    expect(() => f.process.write("third")).toThrow("unconfirmed");
  });
  it("terminates once and awaits cleanup before resolving repeated termination", async () => {
    const f = fixture(); let release!: () => void;
    f.cleanup.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    const first = f.process.terminate(), second = f.process.terminate(); await flush();
    expect(f.guest.stopProcess).toHaveBeenCalledTimes(1); expect(f.close).not.toHaveBeenCalled();
    release(); await Promise.all([first, second]); expect(f.close.mock.calls).toEqual([[7]]);
  });
  it("reports actual cleanup failure separately after confirmed exit", async () => {
    const f = fixture(); const transport = vi.fn(), cleanupError = vi.fn();
    f.process.on("transportError", transport).on("cleanupError", cleanupError);
    f.cleanup.mockRejectedValue(new Error("private cleanup failed"));
    await f.process.terminate();
    expect(transport).not.toHaveBeenCalled(); expect(cleanupError).toHaveBeenCalledTimes(1); expect(f.close.mock.calls).toEqual([[7]]);
  });
  it("keeps an unconfirmed stop unclosed", async () => {
    const f = fixture(); vi.mocked(f.guest.stopProcess).mockRejectedValue(new Error("stop unconfirmed"));
    await expect(f.process.terminate()).rejects.toThrow("unconfirmed"); expect(f.close).not.toHaveBeenCalled(); expect(f.cleanup).not.toHaveBeenCalled(); expect(f.error).toHaveBeenCalledTimes(1);
  });

  it("retains the session and skips cleanup until durable exit confirmation succeeds", async () => {
    const f = fixture(); const confirm = vi.fn(async () => { throw new Error("durable result missing"); });
    const process = new AxInteractiveProcess(f.guest, ref, exit.processId, { followTimeoutMs: 1000, cleanup: f.cleanup, onConfirmedExit: confirm });
    const close = vi.fn(), transport = vi.fn(); process.on("close", close).on("transportError", transport);
    await expect(process.terminate()).rejects.toThrow("durable result missing");
    expect(close).not.toHaveBeenCalled(); expect(f.cleanup).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledTimes(1); expect(transport).toHaveBeenCalledTimes(1);
    expect(() => process.write("later")).toThrow("closed or unconfirmed");
  });
});
