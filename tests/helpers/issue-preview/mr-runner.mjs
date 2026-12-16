// The production Go supervisor and its restore wrapper start the model only
// after the registry, tarball and node_modules have been removed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync, rmSync } from "node:fs";
import { prepareStore } from "/tmp/substrate-playwright-offline.mjs";

if (process.argv[2] === "seed") {
  await prepareStore();
  assert(!existsSync("/workspace/node_modules"));
  process.exit(0);
}
assert(!existsSync("/workspace/node_modules"));
const git = (...args) => execFileSync("git", args, { cwd: "/workspace", uid: 1000, gid: 1000, encoding: "utf8" }).trim();
git("init", "-q");
git("add", "package.json", "pnpm-lock.yaml", ".pnpmfile.cjs", ...(existsSync("/tmp/rsbuild.mjs") ? ["src"] : []));
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Review fixture");
rmSync("/usr/local/bin/codex");
writeFileSync("/usr/local/bin/codex", `#!/usr/local/bin/node
const assert = require("node:assert/strict");
const { readFileSync, existsSync, writeFileSync } = require("node:fs");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
async function review() {
  assert.equal(process.getuid(), 1000);
  const prompt = readFileSync(0, "utf8");
  assert(prompt.includes("Review"));
  const testApi = existsSync("/tmp/test-api.mjs");
  assert(!existsSync("/tmp/forbidden-hook"));
  const real = existsSync("/tmp/rsbuild.mjs");
  assert(!existsSync("/workspace/forbidden-hook"));
  const text = real ? "offline-installed" : require("/workspace/node_modules/fixture-preview");
  assert.equal(text, "offline-installed");
  const server = testApi ? (await import("/tmp/test-api.mjs")).preview(prompt) : real ? await (await import("/tmp/rsbuild.mjs")).serve() : require("node:http").createServer((req, res) =>
    res.writeHead(200, { "content-type": "text/html" }).end("<h1>" + text + "</h1>"));
  if (!real) await once(server.listen(4173, "127.0.0.1"), "listening");
  // Async client calls leave the event loop free to serve Chromium.
  const cli = require("node:util").promisify(require("node:child_process").execFile);
  const call = (...args) => cli("ci-agent-playwright", args, { timeout: 12000, encoding: "utf8" });
  await call("open", "http://127.0.0.1:4173");
  if (testApi) {
    const loaded = AbortSignal.timeout(12000);
    while ((await call("text", "h1")).stdout.trim() !== text) await delay(80, null, { signal: loaded });
  } else assert.equal((await call("text", "h1")).stdout.trim(), text);
  await call("shot", "--selector", "h1");
  writeFileSync("/tmp/mr-rendered", "");
  const signal = AbortSignal.timeout(22000);
  while (!existsSync("/tmp/mr-viewed")) await delay(60, null, { signal });
  writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1],
    JSON.stringify({ changeSummary: text, comments: [] }));
  if (real) { server.kill(); return; }
  server.closeAllConnections();
  server.close();
}
review().catch(error => { console.error(error.name); process.exit(1); });
`, { mode: 0o755 });
writeFileSync("/tmp/mr-head", git("rev-parse", "HEAD"));
