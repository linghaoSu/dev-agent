import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

assert.equal(process.env.GITHUB_ACTIONS, "true");
execFileSync("pnpm", ["--filter", "@ci-agent/server", "prisma:generate"], { stdio: "inherit", timeout: 90_000 });
if (process.env.DATABASE_URL) {
  execFileSync("pnpm", ["--filter", "@ci-agent/server", "exec", "prisma", "migrate", "deploy"], { stdio: "inherit", timeout: 90_000 });
}
await import("./scenario.mts");
if (process.env.DATABASE_URL && !process.exitCode && !process.argv.includes("--docker-rebase")) await import("./credential-recovery.mts");
