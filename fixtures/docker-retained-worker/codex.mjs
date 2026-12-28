#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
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
  if (existsSync("resume-approved-mr")) {
    if (process.env.GITLAB_TOKEN || process.env.GITLAB_FE_PR_TOKEN || process.env.GLAB_TOKEN) throw Error("Unexpected publish token");
    for (let i = 0; i < 17; i++) {
      if (readFileSync("draft-" + i, "utf8") !== "original-" + i) throw Error("Missing retained draft");
    }
    const git = (...args) => execFileSync("git", ["-c", "safe.directory=" + process.cwd(), ...args], { encoding: "utf8" }).trim();
    if (git("show", ":draft-0") !== "staged") throw Error("Lost staged edit");
    unlinkSync("resume-approved-mr");
    unlinkSync("retained-worker-untracked.txt");
    git("add", "--", "draft-*");
    git("commit", "-m", "fix: finish approved work");
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已修复: " + git("rev-parse", "HEAD") } }));
    process.exit(0);
  }
  for (let attempts = 0; !existsSync("/tmp/retained-worker-release"); attempts++) {
    if (attempts === 240) throw Error("Fixture execution was not released");
    await sleep(250);
  }
  const token = process.env.OPENAI_API_KEY;
  const text = `Synthetic retained review complete.${token ? ` Runtime token: ${token}` : ""}`;
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
}
