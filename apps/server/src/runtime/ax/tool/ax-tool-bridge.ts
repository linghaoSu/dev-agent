import type { AxExecution } from "@ci-agent/runner/src/ax/execution.ts";

export const AX_TOOL_REQUEST_MAX_BYTES = 16 * 1024 * 1024;
export const AX_TOOL_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
export const AX_TOOL_MAX_FILES = 32;
export const AX_TOOL_OUTPUT_READ_TIMEOUT_MS = 10_000;
// Match the pinned Guest tracker default per-stream spool cap.
export const AX_TOOL_STREAM_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The tool-only Guest bridge uses the runner's existing Node. Keep the
 * controlled agent bridge and its audited image digest outside this path.
 */
export const AX_TOOL_BRIDGE = String.raw`
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { constants } = require("node:fs");
const { lstat, mkdir, open, realpath, writeFile, rename } = require("node:fs/promises");
const { constants: os } = require("node:os");
const { Transform } = require("node:stream");
const { finished } = require("node:stream/promises");
const path = require("node:path");
const [requestPath, directory, expectedHash, executionId] = process.argv.slice(1);

async function run() {
  const root = await lstat(directory);
  if (!root.isDirectory() || root.uid !== process.getuid() || await realpath(directory) !== directory ||
      !requestPath.startsWith(directory + "/inputs/") || await realpath(requestPath) !== requestPath) {
    throw new Error("Invalid AX tool request directory");
  }
  const handle = await open(requestPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > ${AX_TOOL_REQUEST_MAX_BYTES}) throw new Error("Invalid AX tool request file");
    raw = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (raw.length > ${AX_TOOL_REQUEST_MAX_BYTES} || createHash("sha256").update(raw).digest("hex") !== expectedHash) {
    throw new Error("AX tool request does not match its persisted hash");
  }
  const request = JSON.parse(raw);
  if (request.version !== 1 || request.executionId !== executionId || !executionId.startsWith("tool-") ||
      request.cwd !== path.join(directory, "inputs") || await realpath(request.cwd) !== request.cwd ||
      request.stdinFile !== undefined || request.stdinMode !== undefined || request.files !== undefined ||
      request.env !== undefined || request.socksProxyFile !== undefined || !Array.isArray(request.command) || !request.command[0] ||
      request.command.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("Invalid AX tool request");
  }
  const identity = { version: 1, executionId, requestHash: expectedHash };
  await writeFile(path.join(directory, "started.json"), JSON.stringify(identity), { flag: "wx", mode: 0o600 });
  const home = path.join(directory, "home");
  await mkdir(home, { mode: 0o700 });
  // Persist overflow outside the Guest's own bounded output spools.
  let remainingOutput = ${AX_TOOL_OUTPUT_MAX_BYTES};
  let outputLimitExceeded = false;
  function forward(source, destination) {
    if (!source) return;
    let remainingStream = ${AX_TOOL_STREAM_MAX_BYTES};
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        const count = Math.min(chunk.length, remainingOutput, remainingStream);
        remainingOutput -= count;
        remainingStream -= count;
        if (count < chunk.length) outputLimitExceeded = true;
        callback(null, count ? chunk.subarray(0, count) : undefined);
      },
    });
    const drained = finished(limit);
    source.pipe(limit).pipe(destination, { end: false });
    return drained;
  }
  let child;
  let interrupted;
  const onTerm = () => { interrupted = "SIGTERM"; child?.kill(interrupted); };
  const onInt = () => { interrupted = "SIGINT"; child?.kill(interrupted); };
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);

  function rejected(error, syscall) {
    // Node reports native spawn failures separately from later kill/IPC/abort errors.
    return error?.syscall === syscall && typeof error.errno === "number" ? (error.code === "ENOENT" ? 127 : 126) : undefined;
  }

  let exit;
  try {
    try {
      child = spawn(request.command[0], request.command.slice(1), {
        cwd: request.cwd, env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const exitCode = rejected(error, "spawn");
      if (exitCode === undefined) throw error;
      exit = { code: exitCode, signal: null };
    }
    if (child) {
      const closed = new Promise((resolve, reject) => {
        let spawned = false;
        let failed;
        child.once("spawn", () => { spawned = true; });
        child.once("error", error => {
          failed = !spawned && child.pid === undefined ? rejected(error, "spawn " + request.command[0]) : undefined;
          if (failed === undefined) reject(error);
        });
        child.once("close", (code, signal) => resolve({ code: failed ?? code, signal }));
      });
      [exit] = await Promise.all([closed, forward(child.stdout, process.stdout), forward(child.stderr, process.stderr)]);
    }
    const signal = interrupted ?? exit.signal;
    const exitCode = signal ? 128 + os.signals[signal] : exit.code;
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) throw new Error("Invalid AX tool exit");
    const result = path.join(directory, "result.json");
    await writeFile(result + ".tmp", JSON.stringify({ ...identity, exitCode, signal, ...(outputLimitExceeded ? { outputLimitExceeded } : {}) }), { flag: "wx", mode: 0o600 });
    await rename(result + ".tmp", result);
    return exitCode;
  } finally {
    process.removeListener("SIGTERM", onTerm);
    process.removeListener("SIGINT", onInt);
  }
}
run().then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 75; });
`;


export function toolBridgeCommand(execution: AxExecution): string[] {
  return ["node", "--input-type=commonjs", "-e", AX_TOOL_BRIDGE, execution.requestPath, execution.directory,
    execution.requestHash, execution.executionId];
}

export function retryableGuestRead(error: unknown): boolean {
  // gRPC DEADLINE_EXCEEDED and UNAVAILABLE; keep invalid receipts as errors.
  return typeof error === "object" && error !== null && "code" in error && (error.code === 4 || error.code === 14);
}
