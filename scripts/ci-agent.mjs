#!/usr/bin/env node
import process from "node:process";
import { WebSocket } from "ws";

function usage(exitCode = 0) {
  const output = exitCode === 0 ? process.stdout : process.stderr;
  output.write([
    "Usage:",
    "  CI_AGENT_SESSION_TOKEN=<session-token> ci-agent attach <task-id> --url <ws-url>",
    "  ci-agent attach <task-id> --token <session-token> --url <ws-url>   (still accepted; leaves the token in",
    "                                                                    process listings and shell history)",
    "",
  ].join("\n"));
  process.exit(exitCode);
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    usage(0);
  }
  const [command, taskId, ...rest] = argv;
  if (command !== "attach" || !taskId) {
    usage(1);
  }
  const options = { taskId };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (arg === "--token" || arg === "--url") {
      if (!value || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      options[arg.slice(2).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  // An explicit --token wins, so commands copied before the environment form
  // existed keep working unchanged.
  if (!options.token) {
    const fromEnvironment = process.env.CI_AGENT_SESSION_TOKEN?.trim();
    if (fromEnvironment) options.token = fromEnvironment;
  }
  if (!options.token) {
    throw new Error("Session token required: set CI_AGENT_SESSION_TOKEN (or pass --token)");
  }
  if (!options.url) {
    throw new Error("--url is required");
  }
  return options;
}

function buildSessionUrl(baseUrl, taskId) {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/$/, "");
  if (!url.pathname.endsWith(`/api/tasks/${taskId}/session`)) {
    url.pathname = `/api/tasks/${taskId}/session`;
  }
  // The token travels in the Authorization header below, never the URL,
  // which proxies and server access logs record.
  url.searchParams.delete("token");
  return url;
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n`);
  usage(1);
}

// The session WebSocket accepts the one-time attach token as
// `Authorization: Bearer` (the server also still reads `?token=`, for browser
// links and older clients).
const socket = new WebSocket(buildSessionUrl(options.url, options.taskId), {
  headers: { Authorization: `Bearer ${options.token}` },
});

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();

socket.on("open", () => {
  process.stderr.write("Connected. Close this terminal to detach.\n");
  process.stdin.on("data", (chunk) => {
    socket.send(chunk);
  });
});

socket.on("message", (chunk) => {
  process.stdout.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
});

socket.on("close", (code, reason) => {
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
  const suffix = reason.length > 0 ? `: ${reason.toString()}` : "";
  process.stderr.write(`\nDisconnected (${code})${suffix}\n`);
  process.exit(code === 1000 ? 0 : 1);
});

socket.on("error", (error) => {
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
  process.stderr.write(`Connection failed: ${error.message}\n`);
  process.exit(1);
});
