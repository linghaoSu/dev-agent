// Runs inside the actual AX command wrapper, with no network or credentials.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import path from "node:path";

const [version, project, proofPath] = process.argv.slice(2);
assert.ok(["10.33.2", "10.33.4"].includes(version));
const home = process.env.HOME;
assert.equal(process.getuid(), 0);
assert.equal(process.platform, "linux");
assert.equal(process.arch, "x64");
assert.match(process.versions.node, /^24\./);
assert.equal((await lstat(home)).mode & 0o777, 0o700);
assert.equal((await lstat(home)).isSymbolicLink(), false);
assert.equal(await realpath(home), home);
assert.equal(process.env.XDG_CACHE_HOME, undefined);
assert.equal(process.env.COREPACK_ENABLE_NETWORK, "0");
for (const key of Object.keys(process.env)) assert.doesNotMatch(key, /(?:nodedir|devdir)$/i);
assert.deepEqual(await readdir("/sys/class/net"), ["lo"]);
const capEff = (await readFile("/proc/self/status", "utf8")).match(/^CapEff:\s+(\w+)$/m)?.[1];
// AUDIT_WRITE(29), KILL(5), NET_BIND_SERVICE(10), and no other capabilities.
assert.equal(BigInt(`0x${capEff}`), (1n << 29n) | (1n << 5n) | (1n << 10n));

const sha256 = content => createHash("sha256").update(content).digest("hex");
const fileProof = async file => {
  const info = await stat(file);
  assert.ok(info.isFile());
  return { bytes: info.size, mtimeMs: info.mtimeMs, sha256: sha256(await readFile(file)) };
};
const run = (command, args, cwd, timeoutMs = 180_000) => {
  const start = performance.now();
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    const deadlineExceeded = result.error?.code === "ETIMEDOUT";
    throw new Error(`Native fixture command failed: ${path.basename(command)} exit=${result.status} signal=${result.signal} deadlineExceeded=${deadlineExceeded} elapsedMs=${Math.round(performance.now() - start)} budgetMs=${timeoutMs}\n${result.stderr?.slice(-3500)}`);
  }
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
};
const corepackVersion = run("corepack", ["pnpm", "--version"], project);
assert.equal(corepackVersion.stdout.trim(), version);
const managerRoot = path.join("/opt/ci-agent/corepack/v1/pnpm", version);
const managerPackage = JSON.parse(await readFile(path.join(managerRoot, "package.json"), "utf8"));
assert.equal(managerPackage.version, version);
const pnpmBin = path.resolve(managerRoot, typeof managerPackage.bin === "string" ? managerPackage.bin : managerPackage.bin.pnpm);
assert.ok(pnpmBin.startsWith(`${managerRoot}/`));
const pnpmVersion = run(process.execPath, [pnpmBin, "--version"], project);
assert.equal(pnpmVersion.stdout.trim(), version);
const gypRoot = path.join(managerRoot, "dist/node_modules/node-gyp");
const gypPackage = JSON.parse(await readFile(path.join(gypRoot, "package.json"), "utf8"));
assert.equal(gypPackage.version, "11.5.0");
assert.equal(gypPackage.installVersion, 11);
const gypBin = path.join(gypRoot, "bin/node-gyp.js");
const gypVersion = run(process.execPath, [gypBin, "--version"], project);
assert.equal(gypVersion.stdout.trim(), "v11.5.0");

const headers = path.join(home, ".cache/node-gyp", process.versions.node);
assert.equal((await readFile(path.join(headers, "installVersion"), "utf8")).trim(), "11");
const headerBefore = await fileProof(path.join(headers, "include/node/node.h"));
assert.equal(headerBefore.sha256, sha256(await readFile("/opt/ci-agent/node-gyp-headers/include/node/node.h")));
// The full image header tree must pass the real controlled HOME guard before any native spawn.
const guardRoot = path.join(path.dirname(home), "home-guard");
await mkdir(guardRoot, { mode: 0o700 });
await writeFile(path.join(guardRoot, "launch.json"), JSON.stringify({ version: 1,
  binding: { taskId: "native-smoke", userId: 1, credentialId: "none", provider: "default", modelProvider: "openai", model: "synthetic", cwd: path.dirname(home), home },
  executable: await realpath(process.execPath), executableSha256: "0".repeat(64), sandbox: "read-only",
}), { flag: "wx", mode: 0o600 });
const homeGuard = spawnSync(process.execPath, ["/opt/ci-agent/codex-controlled-bridge.mjs", "daemon", "--root", guardRoot],
  { encoding: "utf8", timeout: 5_000, maxBuffer: 1024 * 1024, env: {} });
assert.equal(homeGuard.error, undefined); assert.equal(homeGuard.signal, null);
assert.equal(homeGuard.status, 1); assert.equal(homeGuard.stdout, "");
assert.deepEqual(JSON.parse(homeGuard.stderr), { version: 1, kind: "error", code: "executable_mismatch" });
assert.deepEqual(await readdir(guardRoot), ["launch.json"]);
const require = createRequire(path.join(project, "package.json"));
const addon = path.dirname(require.resolve("better-sqlite3/package.json"));
assert.ok((await realpath(addon)).startsWith(`${await realpath(project)}/`));
assert.equal(JSON.parse(await readFile(path.join(addon, "package.json"), "utf8")).version, "13.0.3");
await rm(path.join(addon, "build"), { recursive: true, force: true });
await rm(path.join(addon, "prebuilds"), { recursive: true, force: true });
const removeNative = async directory => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await removeNative(file);
    else if (entry.name.endsWith(".node")) await rm(file);
  }
};
await removeNative(addon);
const binding = path.join(addon, "build/Release/better_sqlite3.node");
await assert.rejects(stat(binding), { code: "ENOENT" });
async function cpuSnapshot() {
  const read = path => readFile(path, "utf8").catch(() => "");
  const max = await read("/sys/fs/cgroup/cpu.max");
  const root = max ? "/sys/fs/cgroup" : "/sys/fs/cgroup/cpu";
  const stats = await read(`${root}/cpu.stat`);
  const limit = /^(max|[1-9]\d*) ([1-9]\d*)$/.exec(max.trim());
  const positive = value => /^[1-9]\d*$/.test(value) ? Number(value) : null;
  const quotaMicros = limit ? positive(limit[1]) : positive((await read(`${root}/cpu.cfs_quota_us`)).trim());
  const periodMicros = limit ? positive(limit[2]) : positive((await read(`${root}/cpu.cfs_period_us`)).trim());
  const counter = name => {
    const match = new RegExp(`^${name} ([0-9]+)$`, "m").exec(stats);
    return match ? Number(match[1]) : null;
  };
  const throttledPeriods = counter("nr_throttled");
  const throttledTime = counter("throttled_time");
  const throttledMicros = max ? counter("throttled_usec") : throttledTime === null ? null : Math.round(throttledTime / 1000);
  return { availableParallelism: availableParallelism(), quotaMicros, periodMicros, throttledPeriods, throttledMicros };
}
const delta = (before, after) => before === null || after === null || after < before ? null : after - before;
const priorCpu = await cpuSnapshot();
const startedAt = Date.now();
const started = performance.now();
const rebuildBudgetMs = 360_000;
let rebuilt, buildTiming;
try {
  // Rebuild the same sources from scratch with each pnpm version's own node-gyp.
  rebuilt = run(process.execPath, [pnpmBin, "exec", "node", gypBin, "rebuild", "--release", "--force_build=1"], addon, rebuildBudgetMs);
} finally {
  const elapsedMs = Math.round(performance.now() - started);
  const cpu = await cpuSnapshot();
  buildTiming = { elapsedMs, budgetMs: rebuildBudgetMs,
    availableParallelism: priorCpu.availableParallelism, quotaMicros: priorCpu.quotaMicros, periodMicros: priorCpu.periodMicros,
    throttledPeriods: delta(priorCpu.throttledPeriods, cpu.throttledPeriods), throttledMicros: delta(priorCpu.throttledMicros, cpu.throttledMicros) };
  if (!rebuilt) console.error(JSON.stringify({ kind: "ax-native-rebuild", pnpm: version, ...buildTiming }));
}
const binary = await fileProof(binding);
assert.ok(binary.bytes > 0);
assert.ok(binary.mtimeMs >= startedAt - 1000);
const Database = require("better-sqlite3");
const db = new Database(":memory:", { nativeBinding: binding });
const answer = db.prepare("SELECT 42 AS answer").get().answer;
db.close();
assert.equal(answer, 42);
const headerAfter = await fileProof(path.join(headers, "include/node/node.h"));
assert.deepEqual(headerAfter, headerBefore);
await writeFile(proofPath, JSON.stringify({ pnpm: version, node: process.versions.node, nodeGyp: gypPackage.version,
  installVersion: gypPackage.installVersion, betterSqlite3: "13.0.3", uid: process.getuid(), capEff,
  interfaces: ["lo"], homeMode: "0700", homeGuard: { exitCode: homeGuard.status, code: "executable_mismatch", nativeSpawned: false },
  versionExits: [corepackVersion.exitCode, pnpmVersion.exitCode, gypVersion.exitCode],
  rebuildExit: rebuilt.exitCode, rebuildStartedAt: startedAt, rebuildTiming: buildTiming, nativeBinary: binary, headers: headerAfter,
  gypSha256: sha256(await readFile(gypBin)), stdoutSha256: sha256(rebuilt.stdout), stderrSha256: sha256(rebuilt.stderr),
  queryAnswer: answer }), { flag: "wx", mode: 0o600 });
