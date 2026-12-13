import { spawn } from "node:child_process";
import { once } from "node:events";
import { type Duplex, PassThrough } from "node:stream";
import { it, expect } from "vitest";
import { turnClient } from "../docker/substrate-session/turn-channel.mjs";

it.skipIf(process.platform !== "linux")("keeps projected data outside the PTY, control stream and native subprocesses", async () => {
  const program = spawn("python3", ["docker/docker-session-pty.py", "--substrate-codex-peer-fd3",
    process.execPath, "tests/helpers/turn-channel-peer.mjs"], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  const exited = once(program, "close");
  const signal = AbortSignal.timeout(12_000);
  const turnId = "01234567-89ab-cdef-9087-654321abcdef";
  let stderr = "", stdout = "";
  program.stderr!.on("data", data => { stderr += data; });
  program.stdout!.on("data", data => { stdout += data; });
  const wait = async (marker: string) => {
    while (!stdout.includes(marker)) {
      if (program.exitCode !== null) throw new Error("Peer exited too soon");
      await once(program.stdout!, "data", { signal });
    }
  };
  const read = turnClient(program.stdio[3] as Duplex);
  try {
    await wait("READY");
    expect(await read(signal, "../other")).toBeUndefined();
    expect(await read(AbortSignal.abort())).toBeUndefined();
    const value = await read(signal);
    expect(value).toEqual({ turnId, threadId: "88888888-2222-3333-4444-555555555555",
      preview: { text: "synthetic-private-input", answer: "synthetic-private-answer" } });
    const cancelled = new AbortController();
    const pending = read(cancelled.signal, turnId);
    await wait("PENDING");
    expect(await read(signal)).toBeUndefined();
    cancelled.abort();
    expect(await pending).toBeUndefined();
    await wait("CANCELLED");
    expect(await read(signal, turnId)).toEqual(value);
    program.stdin!.write(JSON.stringify({ type: "input", id: 1, data: Buffer.from("quit\n").toString("base64") }) + "\n");
    expect((await exited)[0]).toBe(0);
    expect(stdout.includes("READS=3")).toBe(true);
    expect(stderr.includes("input-confirmed")).toBe(true);
    expect(/synthetic-private|private-diagnostic|tool-output/.test(stderr + stdout)).toBe(false);
  } finally {
    program.stdin!.end();
    if (program.exitCode === null) program.kill();
  }
}, 15_000);

it("ignores an unrelated response and disables the private channel on overflow", async () => {
  const pipe = new PassThrough();
  const read = turnClient(pipe);
  // Do not loop the request into this synthetic peer.
  pipe.write = () => true;
  const selection = read(AbortSignal.timeout(500));
  pipe.push(Buffer.from('{"id":2}\n'));
  pipe.push(Buffer.alloc(128 * 1024));
  expect(await selection).toBeUndefined();
  expect(pipe.destroyed).toBe(true);
});
