#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.0.0");
} else if (process.argv[2] === "login" && process.argv[3] === "status") {
  console.log("Synthetic fixture is authenticated");
} else {
  console.error("retained fixture reached synthetic command");
  const head = execFileSync("git", ["-c", `safe.directory=${process.cwd()}`, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  appendFileSync("/tmp/retained-worker-starts", `${process.pid} ${head}\n`);
  for (let attempts = 0; !existsSync("/tmp/retained-worker-release"); attempts++) {
    if (attempts === 240) throw Error("Fixture execution was not released");
    await sleep(250);
  }
  const token = process.env.OPENAI_API_KEY;
  const text = `Synthetic retained review complete.${token ? ` Runtime token: ${token}` : ""}`;
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
}
