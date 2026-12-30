// Hosted CI only, inside substrate-codex-playwright-client with --network none.
// Use the Manager's exact synthetic wire shape. Only replace the SHA with a real
// local commit. The model has no credentials and is not part of this contract.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, chownSync, mkdirSync, readFileSync, existsSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const restored = process.argv[3] === "restored";
const probe = restored ? (await import("/tmp/probe.mts")).reviewDependencyProbe : undefined;
if (restored) await (await import("./substrate-playwright-offline.mjs")).prepareStore(probe);
const mode = process.argv[3];
if (mode && !restored) {
  mkdirSync("/run/ci-agent-vue-cache", { recursive: true });
  if (mode === "symlink") symlinkSync("/tmp", "/run/ci-agent-vue-cache/store");
  else if (mode !== "unavailable") mkdirSync("/run/ci-agent-vue-cache/store");
  if (mode === "inaccessible") chmodSync("/run/ci-agent-vue-cache/store", 0o700);
  writeFileSync("/workspace/package.json", '{"name":"fixture","dependencies":{"missing":"1.0.0"}}');
  writeFileSync("/workspace/pnpm-lock.yaml", 'lockfileVersion: "9.0"\n');
  if (mode === "skipped") mkdirSync("/workspace/node_modules");
  rmSync("/usr/local/bin/codex");
  writeFileSync("/usr/local/bin/codex", `#!/bin/bash
set -eu
test ! -e /proc/self/fd/3
test -n "$(cat)"
touch /tmp/continued
`, { mode: 0o755 });
}
const issue = process.argv[2] === "issue-recording";
const start = JSON.parse(readFileSync(`/tmp/manager-start/${process.argv[2]}.json`, "utf8"));
assert.equal(start.implementation, issue ? true : undefined);
assert.equal(start.targetSha, "a".repeat(40));
const git = (...args) => execFileSync("git", args, { cwd: "/workspace", uid: 1000, gid: 1000, encoding: "utf8" }).trim();
git("init", "-q");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "base");
start.targetSha = git("rev-parse", "HEAD");

const token = randomBytes(32).toString("hex");
mkdirSync("/run/ci-agent-control", { mode: 0o700 });
writeFileSync("/run/ci-agent-control/token", token, { mode: 0o400 });
const dir = "/run/ci-agent-browser-command/ci-playwright-fixture";
const socket = dir + "/browser.sock";
const capability = "/run/ci-agent-browser-command/ready.json";
const taskId = "start-contract";
// Count status launches inside this disposable image, then exec the unmodified CLI.
const cli = "/usr/local/bin/ci-agent-playwright";
const counter = "/run/ci-agent-control/status-starts";
writeFileSync(counter, "", { flag: "wx", mode: 0o600 });
renameSync(cli, cli + ".mjs");
writeFileSync(cli, `#!/bin/sh
set -e
if [ "$1" = status ]; then printf . >> ${counter}; fi
exec ${cli}.mjs "$@"
`, { mode: 0o755 });
// Match the native coding-agent capabilities after the synthetic setup.
const drop = ["--bounding-set=-all,+chown,+dac_override,+fowner,+fsetid,+kill,+setgid,+setuid"];
if (restored) {
  execFileSync("setpriv", [...drop, "node", "-e", String.raw`
    const fs = require("node:fs"), assert = require("node:assert/strict");
    assert.equal(process.getuid(), 0);
    assert.equal(parseInt(fs.readFileSync("/proc/self/status", "utf8").match(/CapEff:\s*([a-f0-9]+)/i)[1], 16), 0xfb);
    assert.ok(fs.lstatSync("/run/ci-agent-vue-cache/store").isDirectory());
  `]);
}
const runner = spawn("setpriv", [...drop, "/usr/local/bin/ci-agent-runner"], {
  env: { ...process.env, RESERVEDDYNAMIC: "platform", CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE: capability },
  stdio: ["ignore", "ignore", "inherit"],
});
const exited = once(runner, "exit");
const origin = "http://127.0.0.1:8091";
const put = body => fetch(origin + "/runs/" + taskId, {
  method: "PUT", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
});

const probes = [];
async function probeStart(phase, status, expectedStarts) {
  const before = readFileSync(counter).length;
  const started = performance.now();
  const result = await put(start);
  const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
  const starts = readFileSync(counter).length - before;
  assert.equal(result.status, status, phase);
  assert.equal(starts, expectedStarts, phase);
  probes.push({ phase, status, starts, elapsedMs });
  if (status !== 202) await result.arrayBuffer();
  return result;
}

// Only the sidecar's status peer is a fixture. The real browser client validates
// the socket, owner and capability before it can unblock the Go supervisor.
let active = false;
const peer = createServer({ allowHalfOpen: true }, connection => {
  let data = "";
  connection.on("data", part => { data += part; });
  connection.on("end", () => {
    const request = JSON.parse(data);
    assert.deepEqual(request.argv, ["status"]);
    assert.equal(request.taskId, taskId);
    connection.end(JSON.stringify({ ok: true, result: { active } }));
  });
});
try {
  for (let i = 0; i < 100; i++) {
    if ((await fetch(origin + "/healthz").catch(() => undefined))?.status === 204) break;
    assert.equal(runner.exitCode, null);
    await delay(50);
  }
  assert.equal((await put({ ...start, unexpected: true })).status, 400);
  const withEnv = (values, revision = "eeeeeeee-eeee-4eee-beee-eeeeeeeeeeee") => put({ ...start, taskEnvironment: { revision, values } });
  for (const key of ["HOME", "Path", "LD_PRELOAD", "GIT_CONFIG", "http_proxy", "CODEX_HOME", "docker_host",
    "SSH_AUTH_SOCK", "node_options", "CI_AGENT_PLAYWRIGHT_TOKEN", "ReservedDynamic", "1key", "foo.bar", "*", "lang", "lc_foo", "term", "node_version", "yarn_version"]) {
    assert.equal((await withEnv({ [key]: "blocked" })).status, 409);
  }
  for (const values of [{}, { a: "x", A: "" }, { a: "\0" }, { a: "中".repeat(1366) },
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["v" + i, ""])),
    Object.fromEntries(Array.from({ length: 5 }, (_, i) => ["v" + i, "x".repeat(4096)]))]) {
    assert.equal((await withEnv(values)).status, 409);
  }
  assert.equal((await withEnv({ key: "ok" }, "invalid")).status, 409);
  assert.equal((await withEnv({ key: "", TEST_TOKEN: "ok" })).status, issue ? 409 : 425);
  assert(["baseline", "optimized"].includes(process.env.READINESS_VARIANT));
  const expectedMissing = process.env.READINESS_VARIANT === "baseline" ? 1 : 0;
  for (let i = 0; i < 5; i++) await probeStart("missing", 425, expectedMissing);
  mkdirSync(dir, { recursive: true });
  peer.listen(socket);
  await once(peer, "listening");
  writeFileSync(capability, JSON.stringify({
    CI_AGENT_PLAYWRIGHT_SOCKET: socket, CI_AGENT_PLAYWRIGHT_TASK: taskId, CI_AGENT_PLAYWRIGHT_TOKEN: "a".repeat(64),
  }));
  for (const [path, mode] of [[dir, 0o700], [socket, 0o600], [capability, 0o600]]) {
    chownSync(path, 1000, 1000);
    chmodSync(path, mode);
  }
  await probeStart("inactive", 425, 1);
  for (let i = 0; i < 5; i++) await probeStart("warmInactive", 425, 1);
  active = true;
  const accepted = await probeStart("active", 202, 1);
  const receipt = await accepted.json();
  assert.equal(receipt.runId, taskId);
  assert.equal(receipt.targetSha, start.targetSha);
  assert.equal(receipt.promptDigest, createHash("sha256").update(start.prompt).digest("hex"));
  assert.equal(receipt.implementation, start.implementation);
  await probeStart("duplicate", 200, 0);
  const statNs = Number(execFileSync("/tmp/stat-probe", { encoding: "utf8" }).trim());
  assert(statNs > 0);
  console.log("Browser readiness probes", JSON.stringify({ task: process.argv[2], store: mode ?? "none", probes, statNs }));
  assert.equal((await put({ ...start, implementation: !issue })).status, 409);
  if (restored) {
    let page;
    for (let i = 0; i < 200 && !page; i++) {
      page = await fetch("http://127.0.0.1:4173/", { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      if (!page) await delay(100);
    }
    assert.equal(await page?.text(), "offline-installed");
    assert.equal(execFileSync("/bin/sh", ["-ec", probe], {
      cwd: "/workspace", uid: 1000, gid: 1000, encoding: "utf8",
    }).trim(), "modules-present");
    console.log("Restored dependency served a real loopback page before any model command");
  }
  const statusFile = "/run/ci-agent-output/review-store.status";
  if (mode && !restored) {
    for (let i = 0; i < 200 && !existsSync("/tmp/continued"); i++) await delay(100);
    assert(existsSync("/tmp/continued"), "review must continue after skipped or failed install");
  }
  if (issue) assert(!existsSync(statusFile));
  else {
    const status = readFileSync(statusFile, "utf8");
    if (mode === "failed" || mode === "inaccessible") assert.match(status, /^exit:[1-9][0-9]{0,2}\n$/);
    else if (mode === "symlink") assert.equal(status, "unavailable\n");
    else assert.equal(status, (restored ? "exit:0" : mode ?? "unmounted") + "\n");
    console.log("Bounded system preparation", status.trim());
  }
  console.log(process.argv[2], "Runner rejected unknown field, waited for browser, started once and rejected mode change");
} finally {
  peer.close();
  runner.kill("SIGTERM");
  await exited;
}
