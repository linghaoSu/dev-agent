#!/usr/bin/env node
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";

const ACTOR_CAPABILITY_OWNER_UID = 1000;

async function browserCapability() {
  const { CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE: capability } = process.env;
  if (capability === undefined) return { env: process.env, ownerUid: process.getuid() };
  if (capability !== "/run/ci-agent-browser-command/ready.json") throw new Error("Invalid Actor browser capability path");
  const file = await open(capability, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== ACTOR_CAPABILITY_OWNER_UID || (info.mode & 0o777) !== 0o600 || info.size > 4096) {
      throw new Error("Invalid Actor browser capability");
    }
    const value = JSON.parse(await file.readFile("utf8"));
    if (typeof value?.CI_AGENT_PLAYWRIGHT_SOCKET !== "string" ||
      !/^\/run\/ci-agent-browser-command\/ci-playwright-[A-Za-z0-9]+\/browser\.sock$/.test(value.CI_AGENT_PLAYWRIGHT_SOCKET)) {
      throw new Error("Invalid Actor browser socket");
    }
    return { env: value, ownerUid: ACTOR_CAPABILITY_OWNER_UID };
  } finally { await file.close(); }
}

function commandsOf(argv) {
  if (argv[0] !== "batch") return [argv];
  let commands;
  try {
    if (argv.length === 2) commands = JSON.parse(argv[1]);
  } catch { /* Report the expected shape without echoing the input. */ }
  if (!Array.isArray(commands) || !commands.length || commands.some(args =>
    !Array.isArray(args) || !args[0] || args[0] === "batch" || args.some(arg => typeof arg !== "string"))) {
    throw new Error("Invalid browser batch: expected a nonempty JSON array of command argument lists");
  }
  return commands;
}

async function main() {
  const { env: { CI_AGENT_PLAYWRIGHT_TASK: taskId, CI_AGENT_PLAYWRIGHT_SOCKET: socketPath,
    CI_AGENT_PLAYWRIGHT_TOKEN: token }, ownerUid } = await browserCapability();
  if (!taskId || !socketPath || !path.isAbsolute(socketPath) || !/^[a-f0-9]{64}$/.test(token ?? "")) {
    throw new Error("No Playwright supervisor is bound to this task");
  }
  // Preflight every envelope before the first action. Each command still uses
  // its own authenticated socket and the supervisor's ordinary command parser.
  const requests = commandsOf(process.argv.slice(2)).map(argv => {
    const request = JSON.stringify({ taskId, token, argv });
    if (Buffer.byteLength(request) > 40_960) throw new Error("Browser command is too large");
    return { name: argv[0] ?? "status", request };
  });
  for (const [index, { name, request }] of requests.entries()) {
    try {
      await send(socketPath, ownerUid, name, request);
    } catch (error) {
      if (requests.length === 1) throw error;
      throw new Error(`Batch stopped at step ${index + 1} of ${requests.length}: ${error.message}`);
    }
  }
}

async function send(socketPath, ownerUid, name, request) {
  const parent = await lstat(path.dirname(socketPath));
  const endpoint = await lstat(socketPath);
  if (!parent.isDirectory() || parent.uid !== ownerUid || (parent.mode & 0o777) !== 0o700
      || !endpoint.isSocket() || endpoint.uid !== ownerUid || (endpoint.mode & 0o777) !== 0o600) {
    throw new Error("Invalid task browser socket");
  }

  const socket = createConnection(socketPath);
  socket.setTimeout(150_000, () => socket.destroy(new Error("Browser command timed out")));
  socket.on("connect", () => socket.end(request));
  let chunks = Buffer.alloc(0);
  for await (const chunk of socket) {
    if (chunks.length + chunk.length > 256 * 1024) throw new Error("Browser command response is too large");
    chunks = Buffer.concat([chunks, chunk]);
  }
  const reply = JSON.parse(chunks.toString("utf8"));
  if (!reply.ok) throw new Error(reply.error);
  // Only the local CLI knows whether it can expand a batch into ordinary commands.
  if (name === "status") reply.result.batch = true;
  if (reply.result?.screenshotError) console.warn(reply.result.screenshotError);
  if (name === "text") console.log(reply.result);
  else console.log(JSON.stringify(reply.result ?? {}, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
