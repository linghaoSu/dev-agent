#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.174.0");
} else {
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  const prompt = Buffer.concat(input);
  if (prompt.includes("WAIT_FOR_AX_CREDENTIAL_PEER")) {
    const marker = ".fixture-credential-continue";
    const timeout = AbortSignal.timeout(60_000);
    while (!await access(marker).then(() => true, () => false)) await delay(100, undefined, { signal: timeout });
    await rm(marker);
  }
  if (prompt.includes("FIXTURE_REFRESH_AX_OAUTH")) {
    const auth = join(process.env.CODEX_HOME, "auth.json");
    const { tokens } = JSON.parse(await readFile(auth, "utf8"));
    if (tokens?.access_token !== "synthetic-docker-access" || tokens.refresh_token !== "synthetic-docker-refresh") {
      throw new Error("AX credential fixture received an unexpected OAuth state");
    }
    const refreshed = { tokens: { access_token: "synthetic-ax-access", refresh_token: "synthetic-ax-refresh" } };
    await writeFile(`${auth}.fixture`, JSON.stringify(refreshed), { mode: 0o600 });
    await rename(`${auth}.fixture`, auth);
  }
  const child = spawn("/opt/fixture/fake-codex", process.argv.slice(2), { stdio: ["pipe", "inherit", "inherit"] });
  child.stdin.end(prompt);
  const [code] = await once(child, "exit");
  process.exitCode = code ?? 1;
}
