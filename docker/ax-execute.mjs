#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, realpath, rm, writeFile, rename } from "node:fs/promises";
import { constants } from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import { parseSocksProxy, startSocksProxy } from "./ax-socks-proxy.mjs";
import { snapshotAxSessionHistory } from "./ax-session-history.mjs";

async function requestStop(directory, requestHash) {
  const executionId = path.basename(directory);
  const expectedDirectory = `/workspace/.ci-agent-runtime/.ci-agent/executions/${executionId}`;
  if (directory !== expectedDirectory || !/^agent-[a-f0-9]{64}$/.test(executionId) ||
      !/^[a-f0-9]{64}$/.test(requestHash) || await realpath(directory) !== directory) {
    throw new Error("Invalid AX execution stop scope");
  }
  const started = JSON.parse(await readFile(path.join(directory, "started.json"), "utf8"));
  if (started.version !== 1 || started.executionId !== executionId || started.requestHash !== requestHash) {
    throw new Error("AX execution stop does not match the started request");
  }
  const marker = path.join(directory, "stop-request");
  const temporary = `${marker}.${randomUUID()}`;
  try {
    await writeFile(temporary, requestHash, { flag: "wx", mode: 0o600 });
    await rename(temporary, marker);
  } finally {
    await rm(temporary, { force: true });
  }
  return 0;
}

// One directory per execution attempt in the retained AX workspace.
// started.json is deliberately never cleared: an interrupted execution needs
// inspection or an explicit new attempt, not automatic replay of git push.
async function execute(requestPath, executionDirectory, expectedHash) {
  const raw = await readFile(requestPath);
  if (expectedHash !== undefined && (!/^[a-f0-9]{64}$/.test(expectedHash) || createHash("sha256").update(raw).digest("hex") !== expectedHash)) {
    throw new Error("AX request does not match its persisted hash");
  }
  const request = JSON.parse(raw);
  if (request.version !== 1 || typeof request.executionId !== "string" || !request.executionId ||
      !Array.isArray(request.command) || !request.command.length || !request.command[0] ||
      request.command.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
      typeof request.cwd !== "string" || !path.isAbsolute(request.cwd) || request.cwd.includes("\0") ||
      (request.playwright !== undefined && (request.playwright !== true || !expectedHash ||
        !/^agent-[a-f0-9]{64}$/.test(request.executionId) || request.stdinMode !== undefined || request.stdinFile === undefined)) ||
      (request.stdinMode !== undefined && request.stdinMode !== "interactive") ||
      (request.stdinMode === "interactive" && request.stdinFile !== undefined) ||
      (request.stdinFile !== undefined && (typeof request.stdinFile !== "string" ||
        !request.stdinFile || [".", ".."].includes(request.stdinFile) || request.stdinFile.includes("\0") ||
        path.basename(request.stdinFile) !== request.stdinFile ||
        typeof request.stdinSha256 !== "string" || !/^[a-f0-9]{64}$/.test(request.stdinSha256))) ||
      (request.socksProxyFile === undefined) !== (request.socksProxySha256 === undefined) ||
      (request.socksProxyFile !== undefined && (typeof request.socksProxyFile !== "string" ||
        !request.socksProxyFile || [".", ".."].includes(request.socksProxyFile) || request.socksProxyFile.includes("\0") ||
        path.basename(request.socksProxyFile) !== request.socksProxyFile || request.socksProxyFile === request.stdinFile ||
        typeof request.socksProxySha256 !== "string" || !/^[a-f0-9]{64}$/.test(request.socksProxySha256)))) {
    throw new Error("Invalid AX execution request");
  }
  if (request.env !== undefined && (!request.env || typeof request.env !== "object" || Array.isArray(request.env) ||
      Object.entries(request.env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0")))) {
    throw new Error("Invalid AX private environment");
  }
  const files = request.files;
  const names = new Set();
  if (files !== undefined && (!Array.isArray(files) || files.some((file) => {
    if (!file || typeof file.path !== "string" || !file.path || file.path.includes("\0") || file.path.includes("\\") ||
        path.isAbsolute(file.path) || file.path.split("/").some((part) => ["", ".", ".."].includes(part)) || names.has(file.path) ||
        typeof file.content !== "string" || Buffer.from(file.content, "base64").toString("base64") !== file.content ||
        (file.executable !== undefined && typeof file.executable !== "boolean")) return true;
    names.add(file.path);
    return false;
  }))) throw new Error("Invalid AX private files");
  // The upstream SOCKS URL may carry credentials. The request stays readable
  // to the command (it is kept for hash-bound recovery), so the URL must never
  // be part of it, neither as a private file nor through the environment.
  if (request.env?.CI_AGENT_AX_SOCKS_PROXY_FILE !== undefined || files?.some((file) => file.path === "network/socks-proxy-url")) {
    throw new Error("AX SOCKS proxy must be a separate private input, not part of the execution request");
  }
  if (executionDirectory !== undefined && (!path.isAbsolute(executionDirectory) || executionDirectory.includes("\0"))) {
    throw new Error("Invalid AX execution directory");
  }
  const inputDirectory = path.dirname(path.resolve(requestPath));
  const directory = executionDirectory ?? inputDirectory;
  const isolatedAppServer = request.command[0] === "node" &&
    request.command[1] === "/opt/ci-agent/ax-codex-session-server.mjs" && request.command[2] === "--isolated-server";
  if (isolatedAppServer && (!expectedHash || request.command.length !== 4 ||
      !/^session-app-server-[a-f0-9]{64}$/.test(request.executionId) ||
      directory !== `/workspace/.ci-agent/executions/${request.executionId}` ||
      !/^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(request.cwd) ||
      [".", ".."].includes(path.basename(request.cwd)) ||
      request.env?.HOME !== path.join(directory, "private") || request.env?.CI_AGENT_RUNNER_AGENT !== "codex" ||
      request.stdinMode !== undefined || request.stdinFile !== undefined || request.playwright !== undefined)) {
    throw new Error("Invalid AX isolated Codex app-server request");
  }
  const { pairedSessionDeadline } = request;
  if (pairedSessionDeadline !== undefined) {
    const workspaceTerminal = /^session-agent-[a-f0-9]{64}$/.test(request.executionId) &&
      directory === `/workspace/.ci-agent/executions/${request.executionId}` &&
      request.env?.CI_AGENT_RUNNER_AGENT === "codex" && request.stdinMode === "interactive" && !request.playwright;
    const remaining = pairedSessionDeadline - Date.now();
    if (!expectedHash || (!isolatedAppServer && !workspaceTerminal) ||
        !Number.isSafeInteger(pairedSessionDeadline) || remaining <= 0 || remaining > 0x7fffffff) {
      throw new Error("Invalid AX paired Session deadline");
    }
  }
  // Hold the upstream URL only in this process: its input file is removed as
  // soon as it is read (or rejected), before any execution effect, so neither
  // the command nor a later process with the same UID can find it on disk.
  let proxyUrl;
  if (request.socksProxyFile !== undefined) {
    const proxyPath = path.join(inputDirectory, request.socksProxyFile);
    let proxyInput;
    try { proxyInput = await readFile(proxyPath); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    finally { await rm(proxyPath, { force: true }); }
    if (proxyInput) {
      if (createHash("sha256").update(proxyInput).digest("hex") !== request.socksProxySha256) {
        throw new Error("AX SOCKS proxy input does not match the execution request");
      }
      proxyUrl = proxyInput.toString("utf8").trim();
      parseSocksProxy(proxyUrl);
    }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.uid !== process.getuid?.() || await realpath(directory) !== directory) {
    throw new Error("Invalid AX execution directory");
  }
  const startedPath = path.join(directory, "started.json");
  const resultPath = path.join(directory, "result.json");
  if (request.socksProxyFile !== undefined && proxyUrl === undefined &&
      await lstat(startedPath).then(() => false, (error) => { if (error.code === "ENOENT") return true; throw error; })) {
    // Only a replay of an already started execution may find it consumed.
    throw new Error("AX SOCKS proxy input is missing");
  }
  const requestHash = createHash("sha256").update(raw).digest("hex");
  const identity = { version: 1, executionId: request.executionId, requestHash };
  try {
    await writeFile(startedPath, JSON.stringify(identity), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const previous = JSON.parse(await readFile(startedPath, "utf8"));
    if (previous.version !== 1 || previous.requestHash !== requestHash || previous.executionId !== request.executionId) {
      throw new Error("AX execution identity already belongs to another request");
    }
    let result;
    try { result = JSON.parse(await readFile(resultPath, "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") throw new Error("AX execution already started; inspect durable state before retrying");
      throw error;
    }
    if (result.version !== 1 || result.requestHash !== requestHash || result.executionId !== request.executionId ||
        !Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255 || result.playwrightClosed !== request.playwright) {
      throw new Error("Invalid AX execution result");
    }
    return result.exitCode;
  }
  // Guest uploads may create 0755 parents; only a fresh execution owns this change.
  await chmod(directory, 0o700);

  // Read input before starting anything: a missing prompt must not launch a
  // command that could perform writes without the intended instructions.
  const input = request.stdinFile === undefined ? undefined
    : await readFile(path.join(inputDirectory, request.stdinFile));
  if (input && createHash("sha256").update(input).digest("hex") !== request.stdinSha256) {
    throw new Error("AX private input does not match the execution request");
  }
  // The input may carry GitLab tokens; later commands share this UID, so it
  // must not outlive this launch once it is held in memory.
  if (input) await rm(path.join(inputDirectory, request.stdinFile), { force: true });
  if (files !== undefined) {
    const privateDirectory = path.join(directory, "private");
    // A pre-existing private directory is not trusted with new credentials.
    await mkdir(privateDirectory, { mode: 0o700 });
    for (const file of files) {
      const filename = path.join(privateDirectory, file.path);
      await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
      await writeFile(filename, Buffer.from(file.content, "base64"), { flag: "wx", mode: file.executable === true ? 0o700 : 0o600 });
    }
  }
  let stdoutHandle;
  let stderrHandle;
  try {
    stdoutHandle = await open(path.join(directory, "stdout.log"), "wx", 0o600);
    stderrHandle = await open(path.join(directory, "stderr.log"), "wx", 0o600);
  } catch (error) {
    await stdoutHandle?.close();
    throw error;
  }
  const stdout = stdoutHandle.createWriteStream();
  const stderr = stderrHandle.createWriteStream();
  const logsFinished = Promise.all([finished(stdout), finished(stderr)]);
  // Attach rejection handling before spawning, so a disk failure cannot become
  // an unhandled rejection while the command is still running.
  const proxy = proxyUrl ? await startSocksProxy(proxyUrl) : undefined;
  proxyUrl = undefined;
  const childEnv = { ...process.env, ...request.env };
  delete childEnv.CI_AGENT_AX_SOCKS_PROXY_FILE;
  if (proxy) {
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) childEnv[name] = proxy.url;
    childEnv.NO_PROXY = childEnv.no_proxy = request.env?.NO_PROXY ?? `localhost,127.0.0.1,${request.env?.GITLAB_HOST ?? ""}`;
  }
  const child = spawn(request.command[0], request.command.slice(1), {
    // The checkout exists only in the remote executor. Preserve request.cwd
    // for the history manifest without creating or mounting a checkout here.
    cwd: isolatedAppServer ? "/workspace" : request.cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe", ...(request.playwright ? ["pipe"] : [])],
  });
  const closedMessage = "playwright-closed";
  let browserClose = "";
  child.stdio[3]?.on("data", chunk => {
    if (browserClose.length <= closedMessage.length) browserClose += chunk.subarray(0, closedMessage.length + 1);
  });
  child.stdio[3]?.on("error", () => { browserClose = "unconfirmed"; });
  let interrupted;
  const terminate = (signal) => { interrupted = signal; child.kill(signal); };
  const onTerm = () => terminate("SIGTERM");
  const onInt = () => terminate("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  const sessionExpiry = pairedSessionDeadline === undefined ? undefined : setTimeout(() => {
    // Keep the wrapper alive to flush logs and seal the exact exit and history.
    if (!interrupted && child.exitCode === null && child.signalCode === null) onTerm();
  }, Math.max(0, pairedSessionDeadline - Date.now()));
  sessionExpiry?.unref();
  const marker = path.join(directory, "stop-request");
  let stopDeadline;
  const checkStopRequest = () => {
    void readFile(marker, "utf8").then(hash => {
      if (hash !== requestHash || interrupted || child.exitCode !== null || child.signalCode !== null) return;
      onTerm();
      stopDeadline = setTimeout(() => child.kill("SIGKILL"), request.playwright ? 50_000 : 2_000);
      stopDeadline.unref();
    }, () => {});
  };
  const acceptsStopRequest = /^agent-[a-f0-9]{64}$/.test(request.executionId);
  if (acceptsStopRequest) {
    watchFile(marker, { interval: 250, persistent: false }, checkStopRequest);
    checkStopRequest();
  }
  stdout.on("error", () => child.kill("SIGTERM"));
  stderr.on("error", () => child.kill("SIGTERM"));
  child.stdout.pipe(stdout);
  child.stderr.pipe(stderr);
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  // A CLI may stop reading early; EPIPE is not a second process result.
  child.stdin.on("error", () => {});
  if (request.stdinMode === "interactive") process.stdin.pipe(child.stdin);
  else child.stdin.end(input);
  try {
    const [exit] = await Promise.all([
      new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      }),
      logsFinished,
    ]);
    // The agent only inherits standard IO. The foreground owner sends this
    // acknowledgement over a separate descriptor after its browser is closed.
    if (request.playwright && browserClose !== closedMessage) throw new Error("AX browser owner did not confirm cleanup");
    const signal = interrupted ?? exit.signal;
    const exitCode = signal ? 128 + constants.signals[signal] : exit.code;
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) throw new Error("AX command exited without a valid status");
    await proxy?.close();
    // A confirmed result makes the private history transport durable too.
    // Collection errors are represented privately without altering agent status;
    // persistence failures leave completion unconfirmed and prohibit replay.
    await snapshotAxSessionHistory(directory, request, identity);
    const temporary = `${resultPath}.tmp`;
    await writeFile(temporary, JSON.stringify({ ...identity, exitCode, signal,
      ...(request.playwright ? { playwrightClosed: true } : {}) }), { flag: "wx", mode: 0o600 });
    await rename(temporary, resultPath);
    return exitCode;
  } finally {
    if (request.stdinMode === "interactive") {
      process.stdin.unpipe(child.stdin);
      process.stdin.pause();
    }
    process.removeListener("SIGTERM", onTerm);
    process.removeListener("SIGINT", onInt);
    clearTimeout(sessionExpiry);
    if (acceptsStopRequest) unwatchFile(marker, checkStopRequest);
    clearTimeout(stopDeadline);
    await proxy?.close();
  }
}

try {
  if (process.argv.length < 3 || process.argv.length > 5) throw new Error("Usage: ax-execute.mjs <request.json> [execution-directory] [expected-hash]");
  process.exitCode = process.argv[2] === "--request-stop"
    ? await requestStop(process.argv[3], process.argv[4])
    : await execute(process.argv[2], process.argv[3], process.argv[4]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 75; // Unconfirmed execution is distinct from an agent exit.
}
