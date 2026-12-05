#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.174.0");
  process.exit(0);
}

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const target = prompt.match(/Frozen target commit: ([a-f0-9]{40})/)?.[1];
assert(target && prompt.includes("The Worker publishes the verified source branch"));
assert.equal(process.env.GITLAB_TOKEN, undefined);
assert.equal(process.env.GITLAB_FE_PR_TOKEN, undefined);
execFileSync("git", ["rebase", target], { stdio: ["ignore", "pipe", "pipe"] });
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "rebase 候选已准备: 已校验本地提交。" } }));
