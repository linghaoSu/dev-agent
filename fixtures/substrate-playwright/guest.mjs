import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { poll } from "./actor-io.mjs";
import { browserRecordingBundle, browserRecordingStarted, finalizeBrowserRecording } from "./browser-artifacts.mjs";
import { protectedPreviewRequest, protectedPreviewName } from "/opt/ci-agent/substrate-playwright-preview.mjs";
import { guestSample, pressure } from "./pressure.mjs";

const marker = process.env.FIXTURE_MARKER;
assert.match(marker, /^substrate-playwright-[0-9]+-[0-9]+$/);
const origin = "http://127.0.0.1:4173";
const commands = "/run/ci-agent-browser-command";
const artifacts = "/run/ci-agent-browser-artifacts";
const finalize = "/run/ci-agent-browser-finalize";
const ready = commands + "/ready.json";
const preview = artifacts + "/" + protectedPreviewName;
const optionalJson = file => readFile(file, "utf8").then(JSON.parse, error => {
  if (error.code !== "ENOENT") throw error;
});
const cli = (env, ...args) => promisify(execFile)("/usr/local/bin/ci-agent-playwright", args,
  { env: { PATH: process.env.PATH, ...env }, uid: 1000, gid: 1000, timeout: 30_000 });

const actorNode = (...args) => promisify(execFile)("/usr/bin/setpriv",
  ["--reuid=1000", "--regid=1000", "--clear-groups", process.execPath, ...args], { timeout: 10_000 });
async function permissions(path) {
  const { uid, gid, mode } = await stat(path);
  return [uid, gid, (mode & 0o7777).toString(8)].join(":");
}

let stage = "prepare", result, layout;
async function loaderCheck() {
  const directory = "/usr/lib/x86_64-linux-gnu";
  const library = await realpath(directory + "/libatomic.so.1");
  const paths = ["/", "/usr", "/usr/lib", directory, library];
  const modes = await Promise.all(paths.map(permissions));
  const mounts = new Set((await Promise.all(paths.map(path => stat(path)))).map(file => file.dev));
  layout = "root-to-libatomic " + modes.join(",") + " devices=" + mounts.size;
  if (modes[0] !== "0:0:700") return false;
  await assert.rejects(actorNode("--version"), error => {
    if (!error.stderr?.includes("Permission denied")) return false;
    layout += error.stderr.includes("libatomic.so.1") ? " node=libatomic-denied" : " node=denied";
    return true;
  });
  return true;
}

async function verifyLauncher(privateRoot) {
  const root = await permissions("/");
  layout += " root=" + root;
  if (!privateRoot) return;
  assert.equal(root, "0:1000:710");
  await actorNode("-e", `
    const assert = require("node:assert/strict");
    const { constants, accessSync } = require("node:fs");
    assert.equal(process.getuid(), 1000);
    accessSync("/", constants.X_OK);
    for (const mode of [constants.R_OK, constants.W_OK]) {
      assert.throws(() => accessSync("/", mode), { code: "EACCES" });
    }
  `);
  layout += " node=ok access=x";
}

// Exercise both real Go readiness checks in one Actor, without replacing the CLI.
async function compareReadiness(active) {
  const samples = { baseline: [], optimized: [] };
  for (const variant of ["baseline", "optimized", "optimized", "baseline", "optimized", "baseline", "baseline", "optimized"]) {
    stage = "readiness " + variant + (active ? " active" : " missing");
    const { stdout } = await promisify(execFile)("/fixture/probe-" + variant,
      ["-test.run=^TestActorBrowserReadinessTiming$", "-test.v"], {
        env: { PATH: process.env.PATH, EXPECT_READY: active ? "yes" : "no" }, timeout: 15_000,
      });
    const group = JSON.parse(/^PROBE_NS (\[.*\])$/m.exec(stdout)[1]);
    assert.equal(group.length, 5);
    samples[variant].push(...group);
  }
  return samples;
}

async function verify() {
  const privateRoot = await loaderCheck();
  const site = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
    <style>body{margin:0} #proof{width:96px;height:64px;background:#1257b0}
    input{position:absolute;left:120px;top:20px;width:100px;height:40px;background:red}</style>
    <div id="proof"></div><p id="marker">${marker}</p><input type="password" value="synthetic">`));
  await once(site.listen(4173, "127.0.0.1"), "listening");
  for (const root of [commands, artifacts, finalize]) await mkdir(root);
  await assert.rejects(access(ready), { code: "ENOENT" });
  const missing = await compareReadiness(false);
  // Only this synthetic harness orchestrates both sides of the on-disk protocol.
  // The owner keeps its production UID, Chromium sandbox and localhost policy.
  const owner = spawn("/bin/bash", ["/opt/ci-agent/substrate-playwright-start.sh"], {
    env: { ...process.env, CI_AGENT_PLAYWRIGHT_PREVIEW_ORIGIN: origin, DEBUG: "pw:browser" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  // Report a fixed failure category without exposing child process output.
  owner.stderr.on("data", chunk => {
    const log = chunk.toString();
    if (/^chown:|^setpriv:/m.test(log)) stage = "owner permissions";
    if (/No usable sandbox|Failed to move to new namespace|zygote_host_impl_linux/.test(log)) stage = "Chromium sandbox";
    // Distinguish a missing image library from a loader denied by the sandbox.
    const loader = /error while loading shared libraries: ([A-Za-z0-9. +_:-]{1,105})/.exec(log);
    if (loader) stage = "loader " + loader[1].trim();
  });
  const exited = once(owner, "exit");
  const signal = AbortSignal.timeout(120_000);
  try {
    stage = "owner startup";
    const capability = await poll(() => {
      assert.equal(owner.exitCode, null);
      return optionalJson(ready);
    }, signal);
    stage = "owner traversal";
    await verifyLauncher(privateRoot);
    const active = await compareReadiness(true);
    const env = { CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE: ready };
    stage = "task isolation";
    await cli(env, "open", origin);
    await assert.rejects(cli({ ...capability, CI_AGENT_PLAYWRIGHT_TASK: "foreign" }, "end"),
      { code: 1, stderr: /outside this task/ });
    await assert.rejects(cli(env, "open", "http://127.0.0.1:4174"), { code: 1, stderr: /outside this task/ });
    stage = "capture";
    assert.equal((await cli(env, "text", "#marker")).stdout.trim(), marker);
    stage = "isolated workload";
    const profile = await pressure({
      scope: "gVisor guest process RSS sum, shared pages may overlap", sample: guestSample,
      browser: async () => assert.equal((await cli(env, "text", "#marker")).stdout.trim(), marker),
      extractor: "/fixture/ci-agent-code-index.mjs",
    });
    stage = "post-load capture";
    await cli(env, "shot", "--selector", "#proof");
    assert(await browserRecordingStarted());
    stage = "masked preview";
    await writeFile(finalize + "/" + protectedPreviewRequest, "", { flag: "wx", mode: 0o640 });
    const frame = await poll(async () => {
      const current = await optionalJson(preview);
      if (current?.kind === "frame") return current;
    }, signal);
    assert.equal(frame.policy, "preview-masked-v1");
    stage = "finalization";
    assert(await finalizeBrowserRecording(signal, false));
    assert.deepEqual(await exited, [0, null]);
    for (const file of [ready, capability.CI_AGENT_PLAYWRIGHT_SOCKET, preview]) {
      await assert.rejects(access(file), { code: "ENOENT" });
    }
    const { payload, video } = await browserRecordingBundle("a".repeat(40), true);
    const shot = payload.operations.find(entry => entry.action === "screenshot" && entry.status === "ok");
    assert(shot?.pngBase64 && Number.isFinite(shot.videoTimeMs));
    assert.equal(video.length, payload.recording.bytes);
    return { marker, layout, png: shot.pngBase64, preview: frame.jpegBase64, video: video.toString("base64"),
      profile: { ...profile, readinessNs: { missing, active } }, afterClose: await guestSample() };
  } finally {
    if (owner.exitCode === null) owner.kill();
    site.close();
  }
}

createServer((req, res) => {
  if (req.method === "GET" && req.url === "/readyz") return res.writeHead(200).end();
  if (req.method !== "POST" || req.url !== "/result") return res.writeHead(404).end();
  if (!result) return res.writeHead(202).end();
  if (result.failed) return res.writeHead(502).end(stage + " " + (layout ?? ""));
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
}).listen(80, "0.0.0.0");
// Never print the socket capability or a child command's environment.
verify().then(proof => { result = proof; }, async () => {
  if (layout && !layout.includes(" root=")) layout += " root=" + await permissions("/");
  result = { failed: true };
});
