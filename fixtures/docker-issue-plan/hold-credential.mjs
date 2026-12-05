#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("app-server")) {
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    const result = request.method === "account/read" ? { account: { type: "chatgpt" } } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
  }
} else if (process.argv.includes("login")) {
  process.stdout.write("Waiting for synthetic device login\n");
  process.stdin.resume();
} else {
  writeFileSync(process.env.CI_AGENT_FIXTURE_CREDENTIAL_MARKER, "running\n");
  setInterval(() => {}, 1000);
}
