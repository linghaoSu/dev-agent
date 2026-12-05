#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.includes("app-server")) {
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    const result = request.method === "account/read" ? { account: { type: "chatgpt" } } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
  }
} else if (process.argv.includes("login") && process.argv.includes("status")) {
  process.stdout.write("Logged in using ChatGPT\n");
} else if (process.argv.includes("login")) {
  process.stdout.write("Waiting for synthetic device login\n");
  process.stdin.resume();
} else {
  const marker = process.env.CI_AGENT_FIXTURE_CREDENTIAL_MARKER ?? join(process.env.CODEX_HOME, "fixture-running");
  writeFileSync(marker, "running\n");
  setInterval(() => {}, 1000);
}
