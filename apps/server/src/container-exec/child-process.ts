import { spawn, type ChildProcessByStdio } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

import type { CommandResult } from "../ports/container-exec.ts";

export function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  onTimeout?: () => void,
  cwd?: string,
  onStdout?: (chunk: string) => void,
): Promise<CommandResult> {
  return collectProcess(spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...(cwd ? { cwd } : {}) }), timeoutMs, onTimeout, onStdout);
}

/** Collects a spawned process's output until it closes or `timeoutMs` passes. */
export function collectProcess(
  child: ChildProcessByStdio<null, Readable, Readable>,
  timeoutMs: number,
  onTimeout?: () => void,
  onStdout?: (chunk: string) => void,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (onTimeout) onTimeout();
      else child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();
    // One decoder across chunks: a multi-byte character split between two reads stays whole.
    const decoder = onStdout ? new StringDecoder("utf8") : undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      if (decoder) onStdout!(decoder.write(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + String(chunk)).slice(-8000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout: "", stderr: String(error.message), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout: Buffer.concat(stdout).toString("utf8"), stderr, timedOut });
    });
  });
}
