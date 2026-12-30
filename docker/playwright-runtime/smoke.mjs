import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { loadPackagedPlaywrightChromium, openPlaywrightBrowserSession } from "/opt/ci-agent/playwright-browser-session.mjs";
import { startPlaywrightTaskSupervisor } from "/opt/ci-agent/playwright-task-supervisor.mjs";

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
const popupUrl = "http://runner-image.invalid/popup";
const longFixtureUrl = fixtureUrl + "/" + "x".repeat(3000);
let fixtureRequests = 0;
const server = createServer((request, response) => {
  if (request.url === popupUrl) {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end('<!doctype html><title>Focused pop-up</title><body style="background:orange">Pop-up evidence' +
      '<button id="action" onclick="count.textContent = Number(count.textContent) + 1">Activate</button><output id="count">0</output></body>');
    return;
  }
  if (request.url !== fixtureUrl && request.url !== longFixtureUrl) {
    response.writeHead(404).end();
    return;
  }
  fixtureRequests += 1;
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(`<!doctype html><title>Runner image browser</title>
    <input id="name" oninput="document.querySelector('#seen').textContent=this.value">
    <a id="popup" href="/popup" target="_blank">Open pop-up</a>
    <output id="seen"></output><button id="go" onclick="document.body.style.background='lightblue'">Go</button>`);
});
let session;
let supervisor;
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

  let nativeSpool;
  const nativeBrowser = { launch: (options) => {
    nativeSpool = options.artifactsDir;
    return chromium.launch(options);
  } };
  const openNativeRecording = (sessionId) => openPlaywrightBrowserSession(nativeBrowser, {
    artifactRoot, sessionId, recordVideo: "on-demand", chromiumSandbox: false,
    proxy: { server: `http://127.0.0.1:${server.address().port}` },
  });
  session = await openNativeRecording("native-unused");
  assert.deepEqual(await readdir(path.join(artifactRoot, "sessions/native-unused/videos")), []);
  assert.deepEqual(await session.close(), {});
  assert.deepEqual(await readdir(path.join(artifactRoot, "sessions/native-unused/videos")), []);

  session = await openNativeRecording("native-capture");
  assert.equal((await session.navigate(fixtureUrl)).status, 200);
  const before = await session.screenshot();
  await session.click("#go");
  const after = await session.screenshot();
  assert.notDeepEqual(await readFile(path.join(artifactRoot, before.screenshotPath)),
    await readFile(path.join(artifactRoot, after.screenshotPath)));
  const recordingDeadline = AbortSignal.timeout(10_000);
  while (!(await readdir(nativeSpool)).some(file => /^[a-f0-9]{32}\.webm$/.test(file))) {
    await setTimeout(25, undefined, { signal: recordingDeadline });
  }
  assert.deepEqual(await readdir(path.join(artifactRoot, "sessions/native-capture/videos")), []);
  const captured = await session.close();
  const capturedBytes = await readFile(path.join(artifactRoot, captured.videoPath));
  assert.equal(capturedBytes.subarray(0, 4).toString("hex"), "1a45dfa3");
  assert(capturedBytes.length < 8 * 1024 * 1024);
  const capturedTimeline = (await readFile(path.join(artifactRoot, "sessions/native-capture/timeline.jsonl"), "utf8"))
    .trimEnd().split("\n").map(JSON.parse);
  assert.equal(capturedTimeline[0].action, "start");
  assert.equal(capturedTimeline[0].videoTimeMs, undefined);
  assert(capturedTimeline[1].videoTimeMs >= 0);
  assert.equal(capturedTimeline[1].videoPath, captured.videoPath);
  await assert.rejects(lstat(nativeSpool), { code: "ENOENT" });

  session = await openNativeRecording("native-video-unavailable");
  assert.equal((await session.navigate(fixtureUrl)).status, 200);
  const survivingShot = await session.screenshot();
  await mkdir(path.join(artifactRoot, "sessions/native-video-unavailable/videos/session.webm"));
  assert.deepEqual(await session.close(), {});
  assert.equal((await readFile(path.join(artifactRoot, survivingShot.screenshotPath))).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

  // The build has no network beyond local sockets, and only serves this
  // synthetic HTTP origin. Chromium sandbox opt-out is confined to this smoke.
  const origin = new URL(fixtureUrl).origin;
  const owner = new AbortController();
  const manifestPath = path.join(artifactRoot, "manifest.json");
  await writeFile(manifestPath, JSON.stringify({ sessions: ["legacy"], fixture: "preserved" }));
  let launchedBrowser;
  supervisor = await startPlaywrightTaskSupervisor({
    async launch(options) {
      launchedBrowser = await chromium.launch(options);
      return launchedBrowser;
    },
  }, {
    taskId: "task-smoke", artifactRoot, signal: owner.signal, permittedOrigins: [origin], chromiumSandbox: false, captureFrames: true,
    proxy: { server: "http://127.0.0.1:" + server.address().port },
    configureContext: context => context.route("**/*", route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()),
  });
  const cli = (args, overrides = {}) => promisify(execFile)("/usr/local/bin/ci-agent-playwright", args, {
    env: { ...process.env, ...supervisor.env, ...overrides }, timeout: 30_000,
  });
  const inactiveStatus = { active: false, allowedOrigins: [origin], batch: true };
  assert.deepEqual(JSON.parse((await cli([])).stdout), inactiveStatus);
  await assert.rejects(cli(["open", origin], { CI_AGENT_PLAYWRIGHT_TASK: "other-task" }), /outside this task/);
  await assert.rejects(cli(["open", origin], { CI_AGENT_PLAYWRIGHT_TOKEN: "0".repeat(64) }), /outside this task/);
  await assert.rejects(cli(["eval", "document.title"]), /Unsupported browser command/);
  await assert.rejects(cli(["open", "https://outside.invalid"]), /outside this task/);
  assert.deepEqual(JSON.parse((await cli(["status"])).stdout), inactiveStatus);
  const sessionsDir = path.join(artifactRoot, "sessions");
  const registeredDirs = await readdir(sessionsDir);
  await writeFile(manifestPath, JSON.stringify({ sessions: Array.from({ length: 20 }, (_, index) => "legacy-" + index) }));
  await assert.rejects(cli(["start"]), /Browser command failed/);
  assert.deepEqual(await readdir(sessionsDir), registeredDirs);
  await writeFile(manifestPath, JSON.stringify({ sessions: ["legacy"], fixture: "preserved" }));

  const opened = JSON.parse((await cli(["open", longFixtureUrl])).stdout);
  assert.equal(opened.status, 200);
  const filled = JSON.parse((await cli(["fill", "#name", "persisted", "--shot"])).stdout);
  assert.equal((await cli(["text", "#seen"])).stdout.trim(), "persisted");
  assert.equal((await readFile(path.join(artifactRoot, filled.screenshotPath))).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const status = JSON.parse((await cli(["status"])).stdout);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(status.batch, true);
  assert.deepEqual(status.allowedOrigins, [origin]);
  assert.equal(manifest.fixture, "preserved");
  assert.equal(manifest.sessions[0].sessionId, status.sessionId);
  assert.equal(manifest.sessions[1], "legacy");

  const [initialPage] = JSON.parse((await cli(["pages"])).stdout);
  const waitForPageFrame = async (pageId) => {
    const signal = AbortSignal.timeout(10_000);
    while (true) {
      const candidate = supervisor.latestFrame();
      if (candidate?.pageId === pageId) return candidate.data;
      await setTimeout(25, undefined, { signal });
    }
  };
  const initialFrame = await waitForPageFrame(initialPage.id);
  await cli(["click", "#popup"]);
  let popup;
  const popupDeadline = AbortSignal.timeout(10_000);
  while (!popup) {
    popup = JSON.parse((await cli(["pages"])).stdout).find(page => page.url === popupUrl);
    if (!popup) await setTimeout(25, undefined, { signal: popupDeadline });
  }
  await cli(["focus", popup.id]);
  assert.equal(JSON.parse((await cli(["title"])).stdout).title, "Focused pop-up");
  const focusedFrame = await waitForPageFrame(popup.id);
  assert.equal(focusedFrame.subarray(0, 2).toString("hex"), "ffd8");
  assert.notDeepEqual(focusedFrame, initialFrame);
  await cli(["focus", initialPage.id]);
  await waitForPageFrame(initialPage.id);
  await cli(["focus", popup.id]);
  const popupPage = launchedBrowser.contexts().flatMap(context => context.pages()).find(page => page.url() === popupUrl);
  assert(popupPage);
  const screenshot = popupPage.screenshot.bind(popupPage);
  popupPage.screenshot = async options => {
    if (options?.type === "png") throw new Error("Synthetic optional screenshot failure");
    return screenshot(options);
  };
  const clicked = JSON.parse((await cli(["click", "#action", "--shot"])).stdout);
  assert.equal(clicked.screenshotPath, undefined);
  assert.equal(clicked.screenshotError, "Screenshot could not be captured");
  assert.equal((await cli(["text", "#count"])).stdout.trim(), "1");
  const batch = (...commands) => cli(["batch", JSON.stringify(commands)]);
  const click = ["click", "#action"];
  const count = ["text", "#count"];
  await assert.rejects(batch(click, ["text", false]), { code: 1, stdout: "", stderr: /Invalid browser batch/ });
  assert.equal((await batch(count, click, count)).stdout, "1\n{}\n2\n");
  await assert.rejects(batch(click, ["focus", "missing"], click), {
    code: 1, stdout: "{}\n", stderr: /Batch stopped at step 2 of 3: Browser command failed/,
  });
  assert.equal((await cli(count)).stdout.trim(), "3");
  await popupPage.close();
  await waitForPageFrame(initialPage.id);
  assert.equal(JSON.parse((await cli(["title"])).stdout).title, "Runner image browser");

  const timeline = (await readFile(path.join(sessionsDir, status.sessionId, "timeline.jsonl"), "utf8")).trimEnd().split("\n");
  const openRow = timeline.map(JSON.parse).find(row => row.action === "open");
  assert.equal(openRow?.screenshotPath, opened.screenshotPath);
  assert.equal(openRow.url, undefined);
  const popupClick = timeline.map(JSON.parse).find(row => row.action === "click" && row.screenshotError === clicked.screenshotError);
  assert.equal(popupClick?.url, popupUrl);
  assert.equal(popupClick.videoPath, undefined);
  assert.equal(popupClick.status, "ok");

  // Occupy the final video path so this task exercises a failed close.
  await mkdir(path.join(sessionsDir, status.sessionId, "videos", "session.webm"));
  await assert.rejects(cli(["end"]), /Browser command failed/);
  assert.deepEqual(JSON.parse((await cli(["status"])).stdout), inactiveStatus);
  await cli(["open", fixtureUrl]);
  const reopened = JSON.parse((await cli(["status"])).stdout);
  assert(reopened.active && reopened.sessionId !== status.sessionId);
  await launchedBrowser.close();
  assert.deepEqual(JSON.parse((await cli(["status"])).stdout), inactiveStatus);
  await cli(["open", fixtureUrl]);
  const replacement = JSON.parse((await cli(["status"])).stdout);
  assert(replacement.active && replacement.sessionId !== reopened.sessionId);
  owner.abort();
  const stopped = await supervisor.close();
  assert.equal(stopped.videoPath, "sessions/" + replacement.sessionId + "/videos/session.webm");
  assert.equal((await readFile(path.join(artifactRoot, stopped.videoPath))).subarray(0, 4).toString("hex"), "1a45dfa3");
  await assert.rejects(lstat(supervisor.env.CI_AGENT_PLAYWRIGHT_SOCKET), { code: "ENOENT" });
} finally {
  await supervisor?.close().catch(() => {});
  await session?.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  await rm(artifactRoot, { recursive: true, force: true });
}
