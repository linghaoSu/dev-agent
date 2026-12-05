import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { loadPackagedPlaywrightChromium, openPlaywrightBrowserSession } from "/opt/ci-agent/playwright-browser-session.mjs";

const packageRoot = "/opt/ci-agent/playwright/node_modules/playwright-core";
const browsersPath = "/opt/ci-agent/playwright/browsers";
const chromium = await loadPackagedPlaywrightChromium();
const release = JSON.parse(await readFile(`${packageRoot}/package.json`, "utf8"));
const manifest = JSON.parse(await readFile(`${packageRoot}/browsers.json`, "utf8"));
const pinnedChromium = manifest.browsers.find((browser) => browser.name === "chromium");
const archiveDirectory = { x64: "chrome-linux64", arm64: "chrome-linux-arm64" }[process.arch];
assert(archiveDirectory, `Unexpected Chromium architecture ${process.arch}`);
assert.equal(release.version, "1.65.2");
assert.equal(pinnedChromium.browserVersion, "159.0.8154.6");
assert.equal(pinnedChromium.revision, "1255");
const executable = path.join(browsersPath, "chromium-1255", archiveDirectory, "chrome");
assert.equal(chromium.executablePath(), executable);
assert.match(execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 5_000 }), /\b159\.0\.8154\.6\s*$/u);

const artifactRoot = await mkdtemp(path.join(tmpdir(), "playwright-image-smoke-"));
const fixtureUrl = "http://runner-image.invalid/fixture";
let fixtureRequests = 0;
const server = createServer((request, response) => {
  if (request.url !== fixtureUrl) {
    response.writeHead(404).end();
    return;
  }
  fixtureRequests += 1;
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(`<!doctype html><title>Runner image browser</title>
    <input id="name"><button id="go" onclick="document.body.style.background='lightblue'">Go</button>`);
});
let session;
try {
  await once(server.listen(0, "127.0.0.1"), "listening");
  await assert.rejects(openPlaywrightBrowserSession(chromium, { artifactRoot, sessionId: "missing-sandbox-mode" }),
    /must specify the Chromium sandbox mode/u);
  session = await openPlaywrightBrowserSession(chromium, {
    artifactRoot, sessionId: "image-smoke", recordVideo: true, captureFrames: true, chromiumSandbox: false,
    proxy: { server: `http://127.0.0.1:${server.address().port}` },
  });
  assert.equal((await session.navigate(fixtureUrl)).status, 200);
  assert(fixtureRequests > 0, "Chromium must use the configured browser proxy");
  await session.fill("#name", "runner image");
  await session.click("#go");
  const { screenshotPath } = await session.screenshot();
  const png = await readFile(path.join(artifactRoot, screenshotPath));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

  const frameDeadline = AbortSignal.timeout(10_000);
  let frame = session.latestFrame();
  while (!frame) {
    await setTimeout(25, undefined, { signal: frameDeadline });
    frame = session.latestFrame();
  }
  assert.equal(frame.data.subarray(0, 2).toString("hex"), "ffd8");

  const { videoPath } = await session.close();
  assert.equal(videoPath, "sessions/image-smoke/videos/session.webm");
  const video = path.join(artifactRoot, videoPath);
  assert((await stat(video)).size > 0);
  assert.equal((await readFile(video)).subarray(0, 4).toString("hex"), "1a45dfa3");
} finally {
  await session?.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  await rm(artifactRoot, { recursive: true, force: true });
}
