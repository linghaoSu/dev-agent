#!/usr/bin/env node
import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";

async function main() {
  const { CI_AGENT_PLAYWRIGHT_TASK: taskId, CI_AGENT_PLAYWRIGHT_SOCKET: socketPath,
    CI_AGENT_PLAYWRIGHT_TOKEN: token } = process.env;
  if (!taskId || !socketPath || !path.isAbsolute(socketPath) || !/^[a-f0-9]{64}$/.test(token ?? "")) {
    throw new Error("No Playwright supervisor is bound to this task");
  }
  const parent = await lstat(path.dirname(socketPath));
  const endpoint = await lstat(socketPath);
  const uid = process.getuid();
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700
      || !endpoint.isSocket() || endpoint.uid !== uid || (endpoint.mode & 0o777) !== 0o600) {
    throw new Error("Invalid task browser socket");
  }

  const argv = process.argv.slice(2);
  const request = JSON.stringify({ taskId, token, argv });
  if (Buffer.byteLength(request) > 40_960) throw new Error("Browser command is too large");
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
  if (reply.result?.screenshotError) console.warn(reply.result.screenshotError);
  if (argv[0] === "text") console.log(reply.result);
  else console.log(JSON.stringify(reply.result ?? {}, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
