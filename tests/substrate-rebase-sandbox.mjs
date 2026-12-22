// Exercise conflict reproduction under the installed production Codex sandbox.
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolutionRequest } from "../docker/substrate-review/rebase-resolution.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

if (process.argv[2] === "child") {
  const [root, baseSha, targetSha] = process.argv.slice(3);
  const before = git(root, "status", "--porcelain=v1");
  assert.throws(() => git(root, "update-ref", "refs/heads/blocked", targetSha));
  let path;
  try {
    const prompt = resolutionRequest({ targetSha, baseSha });
    // Run the exact copy, checkout, identity and rebase commands given to the model.
    const commands = prompt.split("\n").slice(2, 6).join("\n");
    const attempt = spawnSync("/bin/sh", ["-c", commands], { cwd: root, encoding: "utf8" });
    assert.equal(attempt.status, 1);
    assert.match(attempt.stderr, /CONFLICT|could not apply/);
    // The prompt chooses its own temp directory; locate it from the clone diagnostic.
    path = /Cloning into '([^']+)'/.exec(attempt.stderr)?.[1];
    assert(path);
    assert.equal(git(path, "rev-parse", "REBASE_HEAD"), targetSha);
    assert.equal(git(path, "ls-files", "-u").split("\n").length, 3);
    writeFileSync(join(path, "sample.txt"), "Base sample: 4\nSource sample: 5\nCombined total: 9\n");
    git(path, "add", "sample.txt");
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "rebase", "--continue"],
      { cwd: path, env: { ...process.env, GIT_EDITOR: "true" }, stdio: "pipe" });
    assert.equal(git(path, "rev-parse", "HEAD^"), baseSha);
    assert.equal(readFileSync(join(path, "sample.txt"), "utf8"), "Base sample: 4\nSource sample: 5\nCombined total: 9\n");
    assert.equal(git(root, "rev-parse", "HEAD"), targetSha);
    assert.equal(git(root, "status", "--porcelain=v1"), before);
  } finally { if (path) rmSync(join(path, ".."), { recursive: true, force: true }); }
} else {
  const root = mkdtempSync(join(tmpdir(), "codex-rebase-fixture-"));
  try {
    git(root, "init", "-q", "--initial-branch=main");
    git(root, "config", "user.name", "Fixture");
    git(root, "config", "user.email", "fixture@example.invalid");
    const commit = text => {
      writeFileSync(join(root, "sample.txt"), text);
      git(root, "add", "sample.txt");
      git(root, "commit", "-qm", "Synthetic sample");
      return git(root, "rev-parse", "HEAD");
    };
    commit("Base sample: 2\nSource sample: 3\nCombined total: 5\n");
    git(root, "branch", "feature");
    const base = commit("Base sample: 4\nSource sample: 3\nCombined total: 7\n");
    git(root, "checkout", "-q", "feature");
    const target = commit("Base sample: 2\nSource sample: 5\nCombined total: 7\n");
    execFileSync(process.argv[2], ["-c", 'sandbox_mode="workspace-write"', "sandbox", "--",
      process.execPath, fileURLToPath(import.meta.url), "child", root, base, target], { cwd: root, stdio: "inherit" });
    console.log("Codex protected original Git state; local copy completed a verified conflict rebase");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
