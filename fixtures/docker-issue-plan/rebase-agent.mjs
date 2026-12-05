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
function worktreeState() {
  const status = execFileSync("git", ["status", "--porcelain", "--no-renames"], { encoding: "utf8" }).trimEnd();
  const entries = status ? status.split("\n") : [];
  const generated = [".codegraph/", ".agents/", ".claude/", ".codex/", ".ci-agent/", "AGENTS.md", "inputs/"];
  const untracked = entries.filter(entry => entry.startsWith("?? ")).length;
  const presence = generated.map(name => entries.some(entry => entry.slice(3).startsWith(name)) ? "1" : "0").join("");
  return `${entries.length - untracked},${untracked},${presence}`;
}
const before = worktreeState();
execFileSync("git", ["rebase", target], { stdio: ["ignore", "pipe", "pipe"] });
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message",
  text: `fixture rebase worktree before=${before} after=${worktreeState()}` } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "rebase 候选已准备: 已校验本地提交。" } }));
