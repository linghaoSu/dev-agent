#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.174.0");
} else {
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  const prompt = Buffer.concat(input);
  if (prompt.includes("WAIT_FOR_AX_CREDENTIAL_PEER")) {
    console.error("AX Issue credential holder is running");
    const marker = ".fixture-credential-continue";
    const timeout = AbortSignal.timeout(60_000);
    while (!await access(marker).then(() => true, () => false)) await delay(100, undefined, { signal: timeout });
    await rm(marker);
  }
  const child = spawn("/opt/fixture/fake-codex", process.argv.slice(2), { stdio: ["pipe", "inherit", "inherit"] });
  child.stdin.end(prompt);
  const [code] = await once(child, "exit");
  process.exitCode = code ?? 1;
}
