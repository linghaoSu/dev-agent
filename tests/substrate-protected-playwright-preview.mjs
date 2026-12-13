import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { loadPackagedPlaywrightChromium } from "/opt/ci-agent/playwright-browser-session.mjs";
import { startPlaywrightTaskSupervisor } from "/opt/ci-agent/playwright-task-supervisor.mjs";
import { protectedPreviewName, publishProtectedPlaywrightPreview } from "/opt/ci-agent/substrate-playwright-preview.mjs";

const root = await mkdtemp(join(tmpdir(), "substrate-preview-"));
const destination = join(root, protectedPreviewName);
const origin = "http://127.0.0.1:4173";
const { mode } = process.env;
assert(["fill", "press"].includes(mode));
let pageRequests = 0;
const owner = new AbortController(), sample = new AbortController();
const app = createServer((request, reply) => {
  if (request.method !== "GET" || request.url !== "/") return reply.writeHead(404).end();
  pageRequests++;
  reply.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
    <div style="position:absolute;left:20px;top:30px;width:100px;height:40px;background:#168238"></div>
    <input type="password" id="protected" style="position:absolute;left:20px;top:100px;width:120px;height:40px;background:#ff2200"
      oninput="localStorage.setItem('test', document.querySelector('#echo').textContent=this.value)">
    <output id="echo" style="position:absolute;left:190px;top:100px"></output>
    <a id="other-page" href="/" target="_blank">Open same-origin page</a>
    <script>document.querySelector('#echo').textContent=localStorage.getItem('test') || '';</script>`);
});

async function waitFor(read, test) {
  const deadline = AbortSignal.timeout(12_000);
  for (;;) {
    const state = await read();
    if (state && test(state)) return state;
    await delay(25, undefined, { signal: deadline });
  }
}

const readFrameFile = () => readFile(destination, "utf8").then(JSON.parse, error => {
  if (error.code === "ENOENT") return;
  throw error;
});

let browser, publisher;
try {
  await once(app.listen(4173, "127.0.0.1"), "listening");
  const chromium = await loadPackagedPlaywrightChromium();
  const supervisor = await startPlaywrightTaskSupervisor(chromium, {
    taskId: "protected-preview", artifactRoot: root, signal: owner.signal, permittedOrigins: [origin],
    protectedScreenshotOrigin: origin, chromiumSandbox: false, captureFrames: false, recordVideo: false,
    configureContext: context => context.route("**/*", route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort("blockedbyclient")),
  });
  const cli = (...args) => promisify(execFile)("/usr/local/bin/ci-agent-playwright", args,
    { env: { ...process.env, ...supervisor.env }, timeout: 8_000 });
  await cli("open", origin);
  assert(pageRequests > 0);
  assert.equal(supervisor.latestFrame(), undefined);
  let invalidateDuringPublish = false;
  const value = mode === "press" ? "A" : "synthetic value outside the protected field";
  publisher = publishProtectedPlaywrightPreview(root, async () => {
    const frame = await supervisor.protectedPreviewFrame();
    if (frame && invalidateDuringPublish) {
      invalidateDuringPublish = false;
      if (mode === "press") {
        await cli("click", "#protected");
        await cli("press", "A");
      } else await cli("fill", "#protected", value);
      assert.equal(frame.stillSafe(), false);
    }
    return frame;
  }, sample.signal);
  const first = await waitFor(readFrameFile, frame => frame.kind === "frame");
  assert.equal(first.policy, "preview-masked-v1");
  const file = await stat(destination);
  assert.equal(file.mode & 0o777, 0o640);
  assert.equal(file.nlink, 1);
  browser = await chromium.launch({ channel: "chromium", chromiumSandbox: false });
  const page = await browser.newPage();
  const pixels = await page.evaluate(async base64 => {
    const image = new Image();
    image.src = "data:image/jpeg;base64," + base64;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    return [[70, 50], [70, 120]].map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
  }, first.jpegBase64);
  assert(pixels[0][1] > 100 && pixels[0][0] < 60);
  assert(pixels[1].slice(0, 3).every(channel => channel < 12));
  invalidateDuringPublish = true;
  const clear = await waitFor(readFrameFile, frame => frame.kind === "clear" && frame.sequence > first.sequence);
  assert.deepEqual(Object.keys(clear).sort(), ["kind", "policy", "sequence"]);
  assert.notEqual((await stat(destination)).ino, file.ino);
  assert.equal((await cli("text", "#echo")).stdout.trim(), value);
  await cli("click", "#other-page");
  const pages = await waitFor(async () => JSON.parse((await cli("pages")).stdout), list => list.some(candidate => !candidate.active));
  const other = pages.find(candidate => !candidate.active);
  assert(other);
  await cli("focus", other.id);
  assert.equal((await cli("text", "#echo")).stdout.trim(), value);
  assert.equal(await supervisor.protectedPreviewFrame(), undefined);
  sample.abort();
  await publisher;
  await assert.rejects(stat(destination), { code: "ENOENT" });
  await supervisor.close();
  console.log("Protected loopback preview verified with real Chromium");
} finally {
  sample.abort();
  owner.abort();
  await publisher?.catch(() => {});
  await browser?.close();
  app.closeAllConnections();
  app.close();
  await rm(root, { recursive: true, force: true });
}
