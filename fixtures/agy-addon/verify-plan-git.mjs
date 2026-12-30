// Run Git with the exact environment handed to the packaged CLI. The verifier
// itself runs as root, while the read-only checkout belongs to the host user.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const { spawnSync, execFileSync } = childProcess;
let launches = 0;
childProcess.spawnSync = (file, args, options) => {
  if (file !== "/usr/local/bin/agy") return spawnSync(file, args, options);
  launches++;
  const git = (...argv) => execFileSync("git", argv, { env: options.env, encoding: "utf8" }).trimEnd();
  assert.equal(git("rev-parse", "--verify", "HEAD"), process.env.FIXTURE_REVISION);
  assert.equal(git("config", "--get", "core.hooksPath"), ".git/ci-agent-hooks");
  assert.equal(args[args.indexOf("--mode") + 1], "plan");
  assert(!args.includes("--disable-slash-commands"));
  const result = spawnSync(file, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
  assert.ok(!result.stderr?.includes("--mode plan has no effect"), "AGY ignored plan mode");
  assert.equal(git("status", "--porcelain"), "");
  return result;
};
syncBuiltinESMExports();
process.on("exit", () => assert.equal(launches, 1));
