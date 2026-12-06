import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AX_TOOL_BRIDGE, AX_TOOL_OUTPUT_MAX_BYTES, AX_TOOL_STREAM_MAX_BYTES } from "../apps/server/src/runtime/ax/tool/ax-tool-bridge.ts";

describe("dedicated AX tool bridge", () => {
  const executionId = "tool-10ef916e-b37f-4bb5-8409-d29ae1f696e5";
  let directory: string;
  let cwd: string;
  let requestPath: string;
  let child: ReturnType<typeof spawn> | undefined;

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "ci-agent-tool-bridge-")));
    cwd = path.join(directory, "inputs");
    requestPath = path.join(cwd, "request.json");
    await mkdir(cwd);
  });

  afterEach(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(directory, { force: true, recursive: true });
    child = undefined;
  });

  async function prepare(command: string[]) {
    const raw = JSON.stringify({ version: 1, executionId, cwd, command });
    await writeFile(requestPath, raw, { mode: 0o600 });
    return createHash("sha256").update(raw).digest("hex");
  }

  function start(hash: string, captureText = true) {
    const running = child = spawn(process.execPath, ["--input-type=commonjs", "-e", AX_TOOL_BRIDGE, requestPath, directory, hash, executionId]);
    const output = { stdout: "", stderr: "" };
    const byteCounts = { stdout: 0, stderr: 0 };
    for (const source of ["stdout", "stderr"] as const) {
      running[source]?.on("data", bytes => {
        byteCounts[source] += bytes.length;
        if (captureText) output[source] += String(bytes);
      });
    }
    return {
      running, output, byteCounts,
      done: new Promise<number | null>((resolve, reject) => {
        running.once("error", reject);
        running.once("close", resolve);
      }),
    };
  }

  async function receipt() {
    return JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"));
  }

  it("preserves stdout, stderr and real exit from a command that spawned", async () => {
    const hash = await prepare([process.execPath, "-e", 'process.stdout.write("hello");process.stderr.write("note");process.exitCode=19']);
    const tool = start(hash);
    expect(await tool.done).toBe(19);
    expect(tool.output).toEqual({ stdout: "hello", stderr: "note" });
    await expect(readFile(path.join(directory, "stdout.log"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(directory, "stderr.log"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await receipt()).toMatchObject({ executionId, requestHash: hash, exitCode: 19 });
  });

  it.each([false, true])("bounds Guest output without Follow (one stream: %s)", async singleStream => {
    const hash = await prepare([process.execPath, "-e", `
      const bytes = Buffer.alloc(1024 * 1024);
      if (!${singleStream}) for (let count = 0; count < 9; count += 1) process.stderr.write(bytes);
      for (let count = 0; count < 17; count += 1) process.stdout.write(bytes);
    `]);
    const tool = start(hash, false);
    expect(await tool.done).toBe(0);
    expect(tool.byteCounts.stdout).toBeLessThanOrEqual(AX_TOOL_STREAM_MAX_BYTES);
    expect(tool.byteCounts.stderr).toBeLessThanOrEqual(AX_TOOL_STREAM_MAX_BYTES);
    expect(tool.byteCounts.stdout + tool.byteCounts.stderr).toBe(singleStream ? AX_TOOL_STREAM_MAX_BYTES : AX_TOOL_OUTPUT_MAX_BYTES);
    await expect(readFile(path.join(directory, "stdout.log"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(directory, "stderr.log"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await receipt()).toMatchObject({ executionId, requestHash: hash, exitCode: 0, outputLimitExceeded: true });
  });

  it.each([{ unavailable: true, code: 127 }, { unavailable: false, code: 126 }])(
    "records an exact receipt for a native launch rejection with code $code", async ({ unavailable, code }) => {
      const file = path.join(cwd, "tool");
      if (!unavailable) await writeFile(file, "not executable", { mode: 0o600 });
      const hash = await prepare([file]);
      expect(await start(hash).done).toBe(code);
      expect(await receipt()).toMatchObject({ executionId, requestHash: hash, exitCode: code });
    },
  );

  it("records a non-start when the kernel synchronously rejects a large argv", async () => {
    const hash = await prepare([process.execPath, "x".repeat(3 * 1024 * 1024)]);
    expect(await start(hash).done).toBe(126);
    expect(await receipt()).toMatchObject({ executionId, requestHash: hash, exitCode: 126 });
  });

  it("refuses a changed request before any start record or result", async () => {
    const hash = await prepare([process.execPath, "-e", 'process.exitCode=19']);
    await prepare([process.execPath, "-e", 'process.exitCode=2']);
    expect(await start(hash).done).toBe(75);
    await expect(readFile(path.join(directory, "started.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(receipt()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("forwards cancellation to the tool and publishes the confirmed exit", async () => {
    const hash = await prepare([process.execPath, "-e", 'process.stdout.write("ready");setInterval(() => {}, 1000)']);
    const tool = start(hash);
    const firstOutput = await new Promise<string>((resolve, reject) => {
      tool.running.stdout!.once("data", chunk => resolve(String(chunk)));
      tool.running.once("error", reject);
      void tool.done.then(() => reject(new Error("Tool exited before readiness")), reject);
    });
    expect(firstOutput).toBe("ready");
    tool.running.kill("SIGTERM");
    expect(await tool.done).toBe(143);
    expect(await receipt()).toMatchObject({ executionId, requestHash: hash, exitCode: 143, signal: "SIGTERM" });
  });
});
