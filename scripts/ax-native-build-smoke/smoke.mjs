import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withAxNodeGypCache } from "./node-gyp-cache.ts";

const fixture = "/opt/ci-agent/native-build-smoke";
const sha256 = content => createHash("sha256").update(content).digest("hex");

// Run only in this gate's isolated, networkless container. A version check or
// ax-execute invocation never exercises the runner's strict Task YAML decoder.
async function verifyTaskRunnerStartup(root) {
  const marker = "schema-smoke";
  const task = { metadata: { name: marker, atespace: marker }, spec: { image: "synthetic-image", debug: true,
    workerOptIn: marker, workspaces: [{ name: marker, path: path.join(root, "runner-workspace") }] },
    status: { phase: "Running", workerOptIn: marker } };
  const child = spawn("/usr/local/bin/ax-task-runner", ["--port", "18080"], {
    cwd: root, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: path.join(root, "runner-home"),
      AX_TASK_YAML: JSON.stringify(task), AX_WORKSPACES_YAML: "" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "", spawnError;
  child.on("error", error => { spawnError = error; });
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  let receipt;
  closed.then(value => { receipt = value; });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
    output = (output + chunk.toString()).slice(-64 * 1024);
  });
  let ready = false, metadata;
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (spawnError || receipt) throw new Error(`AX runner exited before ready: ${spawnError ?? JSON.stringify(receipt)}\n${output}`);
      try {
        const response = await fetch("http://127.0.0.1:18080/readyz", { signal: AbortSignal.timeout(1_000) });
        if (response.status === 200 && await response.text() === "ok\n") { ready = true; break; }
      } catch { /* The child may still be initializing its empty workspace. */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, `AX runner readiness timed out\n${output}`);
    const response = await fetch("http://127.0.0.1:18080/metadata/v1alpha1/ax/task", { signal: AbortSignal.timeout(1_000) });
    assert.equal(response.status, 200);
    metadata = await response.text();
    assert.ok(Buffer.byteLength(metadata) <= 64 * 1024);
    assert.equal(metadata.split("\n").filter(line => line.trim() === `workerOptIn: ${marker}`).length, 2,
      "actual runner metadata must preserve spec7 and status10 placement fields");
    assert.ok(!receipt && !spawnError, "AX runner must still be serving after the metadata read");
  } finally {
    if (!receipt) child.kill("SIGTERM");
    const graceful = await Promise.race([closed, new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 5_000); timer.unref();
    })]);
    if (!graceful) { child.kill("SIGKILL"); await closed; throw new Error("AX runner did not stop gracefully"); }
    assert.deepEqual(graceful, { code: 0, signal: null }, `AX runner shutdown failed\n${output}`);
  }
  return { readyStatus: 200, placementFields: 2, exitCode: receipt.code,
    taskYamlSha256: sha256(JSON.stringify(task)), metadataSha256: sha256(metadata), outputSha256: sha256(output) };
}

assert.equal(process.env.HOME, "/workspace/ax-native-smoke/private");
assert.match(process.env.AX_NATIVE_SMOKE_BASE_IMAGE_ID, /^sha256:[a-f0-9]{64}$/);
await mkdir("/workspace/ax-native-smoke", { mode: 0o700 });
await mkdir(process.env.HOME, { mode: 0o700 });
const root = await mkdtemp("/workspace/ax-native-smoke/run-");
const results = [];
try {
  const startup = await verifyTaskRunnerStartup(root);
  // Missing assets must fail this new-image gate, even though the production
  // wrapper deliberately tolerates old images when restoring existing tasks.
  assert.ok((await stat("/opt/ci-agent/node-gyp-headers/installVersion")).isFile());
  for (const version of ["10.33.2", "10.33.4"]) {
    const directory = path.join(root, version);
    const project = path.join(directory, "project");
    await mkdir(directory, { mode: 0o755 });
    await chmod(directory, 0o755);
    const directoryModeBefore = (await stat(directory)).mode & 0o777;
    assert.equal(directoryModeBefore, 0o755);
    await cp(path.join(fixture, "project"), project, { recursive: true, verbatimSymlinks: true });
    const manifest = JSON.parse(await readFile(path.join(project, "package.json"), "utf8"));
    manifest.packageManager = `pnpm@${version}`;
    await writeFile(path.join(project, "package.json"), JSON.stringify(manifest));
    const proofPath = path.join(directory, "native-build-proof.json");
    const home = path.join(directory, "private");
    const command = withAxNodeGypCache([process.execPath, path.join(fixture, "rebuild.mjs"), version, project, proofPath], home);
    const request = JSON.stringify({ version: 1, executionId: `native-smoke-${version}`, cwd: project, command,
      env: { HOME: home, COREPACK_ENABLE_NETWORK: "0", NPM_CONFIG_USERCONFIG: "/dev/null",
        NPM_CONFIG_REGISTRY: "https://registry.npmjs.org" }, files: [] });
    const requestPath = path.join(directory, "request.json");
    const requestHash = sha256(request);
    await writeFile(requestPath, request, { flag: "wx", mode: 0o600 });
    // Actual ax-execute owns private HOME creation, cache initialization and
    // durable exit. No manual seed, fake agent or credentials participate.
    const bridgeBudgetMs = 450_000;
    const bridgeStarted = performance.now();
    const bridge = spawnSync(process.execPath, ["/opt/ci-agent/ax-execute.mjs", requestPath, directory, requestHash], {
      encoding: "utf8", timeout: bridgeBudgetMs, maxBuffer: 12 * 1024 * 1024,
    });
    const bridgeElapsedMs = Math.round(performance.now() - bridgeStarted);
    if (bridge.error || bridge.status !== 0) {
      throw new Error(`AX native build bridge failed: pnpm=${version} exit=${bridge.status} signal=${bridge.signal} deadlineExceeded=${bridge.error?.code === "ETIMEDOUT"} elapsedMs=${bridgeElapsedMs} budgetMs=${bridgeBudgetMs}\n${bridge.stderr?.slice(-5000)}`);
    }
    const directoryModeAfter = (await stat(directory)).mode & 0o777;
    assert.equal(directoryModeAfter, 0o700);
    const receipt = JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"));
    assert.equal(receipt.executionId, `native-smoke-${version}`);
    assert.equal(receipt.requestHash, requestHash);
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.signal, null);
    const proof = JSON.parse(await readFile(proofPath, "utf8"));
    assert.equal(proof.rebuildExit, 0);
    assert.equal(proof.queryAnswer, 42);
    assert.equal(proof.pnpm, version);
    console.error(JSON.stringify({ kind: "ax-native-rebuild", pnpm: version, ...proof.rebuildTiming, bridgeElapsedMs, bridgeBudgetMs }));
    results.push({ ...proof, directoryModeBefore, directoryModeAfter, bridgeExit: bridge.status, durableExit: receipt.exitCode, requestHash,
      commandSha256: sha256(JSON.stringify(command)), bridgeStdoutSha256: sha256(bridge.stdout), bridgeStderrSha256: sha256(bridge.stderr) });
  }
  assert.equal(results.length, 2);
  console.log(JSON.stringify({ kind: "ax-native-build-smoke", baseImageId: process.env.AX_NATIVE_SMOKE_BASE_IMAGE_ID,
    startup,
    wrapperSha256: sha256(await readFile(path.join(fixture, "node-gyp-cache.ts"))),
    network: "none", capabilities: ["AUDIT_WRITE", "KILL", "NET_BIND_SERVICE"], results }));
} finally {
  await rm(root, { recursive: true, force: true });
}
