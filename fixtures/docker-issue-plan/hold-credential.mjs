#!/usr/bin/env node
import { chownSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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
  const input = [];
  if (process.argv.includes("exec")) for await (const chunk of process.stdin) input.push(chunk);
  const prompt = Buffer.concat(input);
  const marker = process.env.CI_AGENT_FIXTURE_CREDENTIAL_MARKER ?? join(process.env.CODEX_HOME, "fixture-running");
  if (prompt.includes("FIXTURE_REFRESH_DOCKER_OAUTH") || prompt.includes("FIXTURE_READ_AX_OAUTH")) {
    const auth = join(process.env.CODEX_HOME, "auth.json");
    const tokens = JSON.parse(readFileSync(auth, "utf8")).tokens;
    const refresh = prompt.includes("FIXTURE_REFRESH_DOCKER_OAUTH");
    const expected = refresh ? "initial" : "ax";
    if (tokens?.access_token !== `synthetic-${expected}-access` || tokens.refresh_token !== `synthetic-${expected}-refresh`) {
      throw new Error("Docker credential fixture received an unexpected OAuth state");
    }
    if (refresh) {
      const refreshed = { tokens: { access_token: "synthetic-docker-access", refresh_token: "synthetic-docker-refresh" } };
      const { uid, gid } = statSync(auth);
      const replacement = `${auth}.fixture`;
      writeFileSync(replacement, JSON.stringify(refreshed), { mode: 0o600, flag: "wx" });
      chownSync(replacement, uid, gid);
      renameSync(replacement, auth);
    }
  }
  writeFileSync(marker, "running\n");
  setInterval(() => {}, 1000);
}
