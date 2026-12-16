// The end-to-end Runner fixture runs in Docker --network none. Seed pnpm's
// package store through a loopback-only registry, then remove the registry,
// tarball and all installed modules before submitting the signed launch.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmodSync, chownSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";

export async function prepareStore(probe) {
  const workspace = "/workspace";
  const cache = "/run/ci-agent-vue-cache/store";
  const pack = "/tmp/package";
  for (const dir of [pack, cache]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chownSync(dir, 1000, 1000);
  }
  chmodSync("/run/ci-agent-vue-cache", 0o700);
  chownSync("/run/ci-agent-vue-cache", 1000, 1000);
  const asUser = { uid: 1000, gid: 1000, cwd: workspace, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/node", CI: "1" } };
  const check = async expected => {
    if (!probe) return;
    const { stdout } = await promisify(execFile)("/bin/sh", ["-ec", probe], asUser);
    assert.equal(stdout.trim(), expected);
  };
  await check("no-store");
  const pkg = { name: "fixture-preview", version: "1.0.0", main: "index.js", bin: { "fixture-preview": "check.js" } };
  writeFileSync(pack + "/package.json", JSON.stringify(pkg));
  writeFileSync(pack + "/check.js", '#!/usr/bin/env node\nconsole.log(require("./index.js"));\n', { mode: 0o755 });
  writeFileSync(pack + "/index.js", 'module.exports = "offline-installed";');
  await promisify(execFile)("tar", ["-czf", "/tmp/preview.tgz", "-C", "/tmp", "package"], asUser);
  const bytes = readFileSync("/tmp/preview.tgz");
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const registry = "http://127.0.0.1:4873";
  const server = createServer((req, res) => {
    if (req.url === "/preview.tgz") return res.end(bytes);
    assert.equal(req.url, "/fixture-preview");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ name: pkg.name, "dist-tags": { latest: pkg.version },
      versions: { [pkg.version]: { ...pkg, dist: { integrity, tarball: registry + "/preview.tgz" } } } }));
  });
  server.listen(4873, "127.0.0.1");
  await once(server, "listening");
  writeFileSync(workspace + "/package.json", JSON.stringify({
    name: "offline-root", version: "1.0.0", packageManager: "pnpm@10.30.0",
    scripts: { postinstall: "touch /tmp/forbidden-hook" }, devDependencies: { [pkg.name]: pkg.version },
  }));
  try {
    await promisify(execFile)("pnpm", ["install", "--ignore-scripts", "--registry", registry, "--store-dir", cache], asUser);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
  for (const path of [workspace + "/node_modules", pack, "/tmp/preview.tgz"]) rmSync(path, { recursive: true });
  await check("store-only");
  writeFileSync(workspace + "/.pnpmfile.cjs", 'require("node:fs").writeFileSync("/tmp/forbidden-hook", "bad");');
  writeFileSync(workspace + "/preview.cjs", `
    const text = require("fixture-preview");
    require("node:http").createServer((req, res) => res.end(text)).listen(4173, "127.0.0.1");
  `);
  // Replace only the final model executable. The real supervisor and wrapper
  // must finish installing first and preserve the request on stdin.
  rmSync("/usr/local/bin/codex");
  writeFileSync("/usr/local/bin/codex", `#!/bin/bash
set -eu
test "$(id -u)" = 1000
test -n "$(cat)"
test ! -e /proc/self/fd/3
test -x node_modules/.bin/fixture-preview
test "$(node_modules/.bin/fixture-preview)" = offline-installed
test ! -e /tmp/forbidden-hook
exec node preview.cjs
`);
  chmodSync("/usr/local/bin/codex", 0o755);
}
