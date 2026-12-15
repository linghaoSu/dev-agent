import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { installReviewStore } from "./review-install.mts";

const meta = { name: "fixture", version: "1.0.0" };
mkdirSync("/tmp/package");
const packages = {};
for (const name of ["fixture", "ready"]) {
  writeFileSync("/tmp/package/package.json", JSON.stringify({ ...meta, name }));
  const archive = execFileSync("tar", ["-czf", "-", "-C", "/tmp", "package"]);
  packages[name] = { archive, integrity: "sha512-" + createHash("sha512").update(archive).digest("base64") };
}
async function run(mode) {
  const cwd = "/tmp/" + mode;
  mkdirSync(cwd);
  const env = { HOME: cwd, PATH: "/usr/local/bin:/usr/bin:/bin", CI: "1",
    NPM_CONFIG_USERCONFIG: "/dev/null", NPM_CONFIG_GLOBALCONFIG: "/dev/null" };
  const cancel = new AbortController();
  const count = { fixture: 0, ready: 0 };
  const open = new Set();
  const server = createServer((req, res) => {
    const name = req.url.slice(1, -4);
    assert.ok(Object.hasOwn(count, name), req.url);
    count[name]++;
    const { archive } = packages[name];
    res.setHeader("Content-Length", archive.length);
    if (name === "ready" || mode === "retry" && count[name] === 2) return res.end(archive);
    if (mode === "deny") {
      res.writeHead(403);
      return res.end(archive);
    }
    open.add(res);
    res.on("close", () => open.delete(res));
    res.write(archive.subarray(0, 1));
    if (mode === "abort") setTimeout(() => cancel.abort(), 200);
    if (mode === "slow") {
      let i = 1;
      const timer = setInterval(() => {
        if (i === 5) res.end(archive.subarray(i));
        else res.write(archive.subarray(i, ++i));
      }, 7000);
      res.once("close", () => clearInterval(timer));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const registry = "http://127.0.0.1:" + server.address().port;
  const dependencies = mode === "retry" ? { ready: "1.0.0", fixture: "1.0.0" } : { fixture: "1.0.0" };
  const keys = Object.keys(dependencies);
  writeFileSync(cwd + "/package.json", JSON.stringify({ name: "root", version: "1.0.0", dependencies }));
  const map = fn => Object.fromEntries(keys.map(fn));
  writeFileSync(cwd + "/pnpm-lock.yaml", JSON.stringify({
    lockfileVersion: "9.0", settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
    importers: { ".": { dependencies: map(name => [name, { specifier: "1.0.0", version: "1.0.0" }]) } },
    packages: map(name => [name + "@1.0.0", { resolution: { integrity: packages[name].integrity, tarball: registry + "/" + name + ".tgz" } }]),
    snapshots: map(name => [name + "@1.0.0", {}]),
  }));
  const args = ["install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--prefer-offline",
    "--store-dir", cwd + "/store", "--registry", registry];
  const start = performance.now();
  try {
    const result = installReviewStore(cwd, args, env, mode === "deadline" ? 12000 : 95000, cancel.signal);
    if (mode === "slow" || mode === "retry") {
      await result;
      assert.deepEqual(JSON.parse(readFileSync(cwd + "/node_modules/fixture/package.json")), meta);
      if (mode === "retry") {
        assert.equal(count.ready, 1);
        rmSync(cwd + "/node_modules", { recursive: true });
        await installReviewStore(cwd, args, env, 12000);
        assert.equal(count.ready, 1);
      }
    } else {
      await assert.rejects(result, error => {
        if (mode === "deadline") assert.equal(error.code, 124);
        if (mode === "abort") assert.ok(cancel.signal.aborted);
        if (mode === "stall") assert.match(error.stdout + error.stderr, /REVIEW_TARBALL_IDLE|ETIMEDOUT/);
        if (mode === "deny") assert.match(error.stdout + error.stderr, /403/);
        return true;
      });
    }
    assert.equal(count.fixture, ["retry", "stall"].includes(mode) ? 2 : 1);
    for (let i = 0; i < 20 && open.size; i++) await wait(50);
    assert.equal(open.size, 0);
    console.log(mode, count, Math.round(performance.now() - start));
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(cwd, { recursive: true, force: true });
  }
}
await Promise.all(["abort", "deadline", "retry", "slow", "stall", "deny"].map(run));
