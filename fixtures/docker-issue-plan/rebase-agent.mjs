#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.174.0");
  process.exit(0);
}

if (process.argv[2] === "login" && process.argv[3] === "status") {
  console.log("Logged in using ChatGPT");
  process.exit(0);
}

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const target = prompt.match(/Frozen target commit: ([a-f0-9]{40})/)?.[1];
const git = (...args) => execFileSync("git", args, { encoding: "utf8", timeout: 30_000 }).trim();
if (!prompt.includes("The Worker publishes the verified source branch")) {
  const commits = prompt.includes("CI commits reorganization trigger:");
  assert(commits || prompt.includes("Task: Rebase the current MR source branch onto the target remote ref"));
  assert.equal(process.env.GITLAB_TOKEN === "synthetic-oauth", true);
  assert.equal(process.cwd(), "/work-1-mr-1");
  assert.equal(git("rev-parse", "--is-inside-work-tree"), "true");
  const sourceRemote = git("config", "--local", "--get", "ci-agent.pushRemote");
  assert.equal(sourceRemote, "source");
  const origin = new URL(git("remote", "get-url", sourceRemote));
  assert.equal(origin.hostname, "127.0.0.1");
  assert.equal(origin.pathname, "/synthetic/fork.git");
  const source = git("rev-parse", "HEAD");
  if (commits) {
    assert(prompt.includes("no (keep original merge-base)"));
    assert(prompt.includes("--force-with-lease="));
    assert(prompt.includes("HEAD^{tree}"));
    const base = git("merge-base", "refs/remotes/origin/main", source);
    assert.equal(git("rev-list", "--count", base + "..HEAD"), "2");
    const correcting = prompt.includes("Publication verification failed:");
    if (correcting) {
      assert(prompt.includes("original source lease " + source));
      assert(prompt.includes("User instruction: 合并为一笔提交") || prompt.includes("User instruction: fixture-unchanged"));
    }
    if (prompt.includes("User instruction: fixture-unchanged") ||
        (prompt.includes("User instruction: 合并为一笔提交") && !correcting)) {
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已整理提交: " + source } }));
      process.exit(0);
    }
    git("reset", "--soft", base);
    git("commit", "-m", "feat: combine work");
    assert.equal(git("rev-parse", "HEAD^{tree}"), git("rev-parse", source + "^{tree}"));
  } else git("rebase", "refs/remotes/origin/main");
  const pushed = spawnSync("git", ["push", `--force-with-lease=refs/heads/feature:${source}`, sourceRemote, "HEAD:refs/heads/feature"], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, LC_ALL: "C" },
  });
  if (pushed.error) throw pushed.error;
  let result;
  if (pushed.status === 0) result = (commits ? "已整理提交: " : "已完成 rebase: ") + git("rev-parse", "HEAD");
  else {
    assert.match(pushed.stderr, /\(stale info\)/);
    result = "无法安全 rebase: 源分支已更新，Git 拒绝了租约。";
  }
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: result } }));
  process.exit(0);
}

assert(target);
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
