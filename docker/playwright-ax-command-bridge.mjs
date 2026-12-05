import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const { CI_AGENT_PLAYWRIGHT_TASK: taskId, CI_AGENT_PLAYWRIGHT_TOKEN: token,
  CI_AGENT_PLAYWRIGHT_SOCKET: browserSocket } = process.env;
const maximumRequest = 40_960;
const maximumReply = 256 * 1024;
const invalid = { ok: false, error: "Invalid browser command request" };

async function readBytes(stream, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error("Browser command message is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isCommand(argv) {
  return Array.isArray(argv) && argv.every(arg => typeof arg === "string");
}

async function agentRelay() {
  const directory = await mkdtemp(path.join(tmpdir(), "ax-browser-"));
  const socketPath = path.join(directory, "browser.sock");
  const replies = createInterface({ input: process.stdin });
  let waiting;
  let active;
  let closing = false;
  const server = createServer({ allowHalfOpen: true }, async socket => {
    socket.on("error", () => {});
    if (closing || active) return socket.end(JSON.stringify({ ok: false, error: "Browser command is busy" }));
    active = socket;
    socket.setTimeout(145_000, () => socket.destroy());
    try {
      const request = JSON.parse(await readBytes(socket, maximumRequest));
      if (request?.taskId !== taskId || request?.token !== token || !isCommand(request?.argv)) {
        return socket.end(JSON.stringify(invalid));
      }
      const response = new Promise((resolve, reject) => {
        waiting = resolve;
        socket.once("close", reject);
      });
      process.stdout.write(JSON.stringify(request.argv) + "\n");
      socket.end(await response);
    } catch {
      if (!socket.destroyed) socket.end(JSON.stringify(invalid));
    } finally {
      waiting = undefined;
      active = undefined;
    }
  });
  server.maxConnections = 4;
  replies.on("line", line => waiting?.(line));
  const closed = once(replies, "close");
  try {
    const listening = once(server, "listening");
    server.listen(socketPath);
    await listening;
    await chmod(socketPath, 0o600);
    process.stdout.write(JSON.stringify({ socketPath }) + "\n");
    await closed;
  } finally {
    closing = true;
    active?.destroy();
    replies.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

async function publisherCommand() {
  const argv = JSON.parse(await readBytes(process.stdin, maximumRequest));
  if (!isCommand(argv)) throw new Error(invalid.error);
  const socket = createConnection(browserSocket);
  socket.setTimeout(120_000, () => socket.destroy(new Error("Browser command timed out")));
  socket.on("connect", () => socket.end(JSON.stringify({ taskId, token, argv })));
  process.stdout.write(await readBytes(socket, maximumReply));
}

if (process.argv[2] === "agent") await agentRelay();
else if (process.argv[2] === "publisher") await publisherCommand();
else throw new Error("Browser command bridge role is required");
