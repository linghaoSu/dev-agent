#!/usr/bin/env node
import { once } from "node:events";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import path from "node:path";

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

async function workspaceSocket(portText) {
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
    // One relay process belongs to one terminal transport.
    server.close();
  }
}

async function appServerSocket(executionId) {
  if (!/^session-app-server-[a-f0-9]{64}$/.test(executionId ?? "")) throw new Error("Invalid AX app-server scope");
  const home = `/workspace/.ci-agent/executions/${executionId}/private`;
  const descriptor = path.join(home, "native-app-server.json");
  const info = await lstat(descriptor);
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

let socket;
try {
  const [role, target] = process.argv.slice(2);
  if (process.argv.length !== 4) throw new Error("Invalid AX relay arguments");
  if (role === "workspace") socket = await workspaceSocket(target);
  else if (role === "app-server") socket = await appServerSocket(target);
  else throw new Error("Invalid AX relay role");
  await Promise.all([sendToSocket(socket), sendToController(socket)]);
} catch {
  // Neither app-server frames nor descriptor values belong in process logs.
  console.error("AX Codex session relay failed");
  process.exitCode = 1;
} finally {
  socket?.destroy();
  process.stdin.pause();
}
