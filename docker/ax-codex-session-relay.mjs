#!/usr/bin/env node
import { once } from "node:events";
import { spawn } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const frameBytes = 24 * 1024;
const maxLine = Math.ceil(frameBytes / 3) * 4 + 8;

function write(stream, bytes) {
  return new Promise((resolve, reject) => stream.write(bytes, error => error ? reject(error) : resolve()));
}

async function sendToSocket(socket) {
  let pending = "";
  for await (const chunk of process.stdin) {
    pending += chunk.toString("latin1");
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line === "end") {
        socket.end();
        return;
      }
      if (line.length > maxLine || !line.startsWith("data ")) throw new Error("Invalid AX relay frame");
      const payload = line.slice(5);
      const bytes = Buffer.from(payload, "base64");
      if (!bytes.length || bytes.length > frameBytes || bytes.toString("base64") !== payload) throw new Error("Invalid AX relay frame");
      await write(socket, bytes);
    }
    if (pending.length > maxLine) throw new Error("Invalid AX relay frame");
  }
  if (pending.length) throw new Error("Truncated AX relay frame");
  socket.end();
}

async function sendToController(socket) {
  for await (const chunk of socket) {
    for (let offset = 0; offset < chunk.length; offset += frameBytes) {
      await write(process.stdout, "data " + chunk.subarray(offset, offset + frameBytes).toString("base64") + "\n");
    }
  }
  await write(process.stdout, "end\n");
}

async function listenerSocket(portText) {
  if (!/^(?:0|[1-9][0-9]{0,4})$/.test(portText ?? "")) throw new Error("Invalid AX relay port");
  const port = Number(portText);
  if (port > 65_535) throw new Error("Invalid AX relay port");
  const server = createServer({ allowHalfOpen: true });
  server.maxConnections = 1;
  const connection = once(server, "connection");
  void connection.catch(() => {});
  server.listen(port, "127.0.0.1");
  try {
    await once(server, "listening");
    await write(process.stdout, `ready ${server.address().port}\n`);
    const [socket] = await connection;
    return socket;
  } finally {
    // A Guest relay accepts one connection for the owning Session.
    server.close();
  }
}

async function executorSocket(workspace, signal) {
  if (!/^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(workspace ?? "") ||
      [".", ".."].includes(path.basename(workspace)) || await realpath(workspace) !== workspace) {
    throw new Error("Invalid AX executor workspace");
  }
  const { executables } = JSON.parse(await readFile("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
  const home = await mkdtemp("/tmp/ci-agent-codex-executor-");
  // The pinned binary prints the address after its own bind succeeds.
  // Use its new ephemeral endpoint and keep its environment credential-free.
  const server = spawn(executables.codex.path, ["exec-server", "--listen", "ws://127.0.0.1:0"], {
    cwd: workspace, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, CODEX_HOME: home },
    stdio: ["ignore", "pipe", "ignore"],
  });
  let exited = false;
  const closed = new Promise(resolve => {
    server.once("error", () => { exited = true; resolve(); });
    server.once("close", () => { exited = true; resolve(); });
  });
  const close = async () => {
    if (!exited) server.kill("SIGTERM");
    const force = setTimeout(() => { if (!exited) server.kill("SIGKILL"); }, 2_000);
    force.unref();
    try { await closed; } finally { clearTimeout(force); await rm(home, { recursive: true, force: true }); }
  };
  let socket;
  const startup = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const abort = () => server.stdout.destroy();
  startup.addEventListener("abort", abort, { once: true });
  try {
    startup.throwIfAborted();
    let line = "";
    for await (const chunk of server.stdout.iterator({ destroyOnReturn: false })) {
      line += chunk.toString("latin1");
      if (line.length > 32) throw new Error("Invalid AX executor address");
      if (line.includes("\n")) break;
    }
    startup.throwIfAborted();
    const port = Number(/^ws:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\r?\n$/.exec(line)?.[1]);
    if (!Number.isSafeInteger(port) || port > 65_535 || exited) throw new Error("AX native executor is unavailable");
    server.stdout.resume();
    socket = createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
    await once(socket, "connect", { signal: startup });
    return { socket, close };
  } catch (error) {
    socket?.destroy();
    await close();
    throw error;
  } finally {
    startup.removeEventListener("abort", abort);
  }
}

async function appServerSocket(executionId) {
  if (!/^session-app-server-[a-f0-9]{64}$/.test(executionId ?? "")) throw new Error("Invalid AX app-server scope");
  const home = `/workspace/.ci-agent/executions/${executionId}/private`;
  const descriptor = path.join(home, "native-app-server.json");
  const deadline = performance.now() + 10_000;
  let info;
  do {
    info = await lstat(descriptor).catch(error => { if (error?.code !== "ENOENT") throw error; });
    if (!info) await sleep(80);
  } while (!info && performance.now() < deadline);
  if (!info) throw new Error("AX app-server descriptor is unavailable");
  if (!info.isFile() || info.size > 1024 || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
      info.uid !== process.getuid?.() || await realpath(descriptor) !== descriptor) throw new Error("Invalid AX app-server descriptor");
  const { socketPath } = JSON.parse(await readFile(descriptor, "utf8"));
  if (typeof socketPath !== "string" || !/^\/tmp\/ci-agent-codex-[A-Za-z0-9]+\/native\.sock$/.test(socketPath)) {
    throw new Error("Invalid AX app-server socket");
  }
  const socketInfo = await stat(socketPath);
  if (!socketInfo.isSocket() || socketInfo.uid !== process.getuid?.() || (socketInfo.mode & 0o077) !== 0) {
    throw new Error("Invalid AX app-server socket");
  }
  const socket = createConnection({ path: socketPath, allowHalfOpen: true });
  await once(socket, "connect");
  await write(process.stdout, "ready connected\n");
  return socket;
}

const lifecycle = new AbortController();
let socket, closeExecutor;
const stop = () => {
  lifecycle.abort();
  socket?.destroy();
  process.stdin.destroy();
};
try {
  const [role, target] = process.argv.slice(2);
  if (process.argv.length !== 4) throw new Error("Invalid AX relay arguments");
  if (role === "workspace" || role === "executor-listener") socket = await listenerSocket(target);
  else if (role === "app-server") socket = await appServerSocket(target);
  else if (role === "workspace-executor") {
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    ({ socket, close: closeExecutor } = await executorSocket(target, lifecycle.signal));
    await write(process.stdout, "ready connected\n");
  }
  else throw new Error("Invalid AX relay role");
  await Promise.all([sendToSocket(socket), sendToController(socket)]);
} catch {
  // Neither app-server frames nor descriptor values belong in process logs.
  console.error("AX Codex session relay failed");
  process.exitCode = 1;
} finally {
  socket?.destroy();
  process.stdin.pause();
  if (closeExecutor) await closeExecutor();
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
}
