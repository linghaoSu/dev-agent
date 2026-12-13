import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const START_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 10_000;
const VIEWPORT = { width: 1280, height: 720 };
const FOCUSED_FRAME_INTERVAL_MS = 500;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const PROTECTED_PREVIEW_BYTES = 256 * 1024;
const MAX_SCREENSHOT_BYTES = 16 * 1024 * 1024;
const MAX_NATIVE_RECORDING_BYTES = 8 * 1024 * 1024;
const sensitiveScreenshotFields = [
  'input[type="password" i]', '[autocomplete~="current-password" i]', '[autocomplete~="new-password" i]',
  '[autocomplete~="one-time-code" i]', '[autocomplete*="cc-" i]', "[data-sensitive]", "[data-private]",
].join(", ");
const maskedScreenshotFields = "input, textarea, select, [contenteditable], " + sensitiveScreenshotFields;
export const MAX_PLAYWRIGHT_TASK_COMMANDS = 500;
// The server reads the first MiB of a timeline. Reserve start and end rows.
const MAX_TIMELINE_ROW_BYTES = Math.floor(1024 * 1024 / (MAX_PLAYWRIGHT_TASK_COMMANDS + 2));

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function requireDirectory(directory) {
  if (!(await lstat(directory)).isDirectory()) throw new Error("Expected a browser artifact directory");
}

function webUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Browser navigation requires an HTTP or HTTPS URL without credentials");
  }
  return url;
}

/** Load the image-owned package from a dedicated browser supervisor process. */
export async function loadPackagedPlaywrightChromium() {
  process.env.PLAYWRIGHT_BROWSERS_PATH = "/opt/ci-agent/playwright/browsers";
  const { chromium } = await import("/opt/ci-agent/playwright/node_modules/playwright-core/index.mjs");
  return chromium;
}

function visiblePageUrl(page) {
  const value = page.url();
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) ? (url.origin + url.pathname).slice(0, 4096) : undefined;
}

/**
 * Start one task-owned browser session with the image's pinned Playwright Chromium.
 * The supervisor supplies its private artifact root and owns task admission, egress policy,
 * manifest updates and publication. It passes the owning task's cancellation signal
 * and terminates its browser process boundary if graceful cleanup times out.
 * The supervisor specifies the runtime sandbox mode and configured browser proxy.
 * configureContext is trusted runner code and runs before creating the page.
 * No Playwright endpoint or browser object leaves this module.
 */
export async function openPlaywrightBrowserSession(chromium, {
  artifactRoot, ownArtifact, sessionId, signal, configureContext, recordVideo = false, captureFrames = false,
  chromiumSandbox, proxy, protectedScreenshotOrigin, onRecordingStarted,
}) {
  signal?.throwIfAborted();
  if (typeof chromiumSandbox !== "boolean") {
    throw new Error("The browser supervisor must specify the Chromium sandbox mode");
  }
  if (!path.isAbsolute(artifactRoot) || !/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) {
    throw new Error("Invalid browser session destination");
  }
  await requireDirectory(artifactRoot);
  const sessions = path.join(artifactRoot, "sessions");
  await mkdir(sessions, { recursive: true, mode: 0o700 });
  await requireDirectory(sessions);
  await ownArtifact?.(sessions);
  const sessionRelative = "sessions/" + sessionId;
  const sessionDir = path.join(artifactRoot, sessionRelative);
  await mkdir(sessionDir, { mode: 0o700 });

  let timeline;
  let profile;
  let recordingSpool;
  let browser;
  let context;
  let page;
  let recordingPage;
  let frame;
  let recordingFrame;
  let frameTimer;
  let frameRead;
  const pageIds = new WeakMap();
  const sensitivePages = new WeakSet();
  const previewObserved = new WeakSet();
  let previewRevision = 0;
  let previewStarted = false;
  let previewLocked = false;
  let active;
  let closing;
  let closeTimedOut = false;
  const videoPath = recordVideo ? sessionRelative + "/videos/session.webm" : undefined;
  const stagedVideo = path.join(sessionDir, "videos", ".session.webm");
  const onDemand = recordVideo === "on-demand";
  let startedAt;
  let recordingStartedAt;
  let recordingAttempted = false;
  let recordingSizeTimer;
  let recordingStop;

  const timedClose = (promise, message) => withTimeout(promise, CLOSE_TIMEOUT_MS, message);
  const abort = () => { void close().catch(() => {}); };

  function pageId(target) {
    let id = pageIds.get(target);
    if (!id) {
      id = randomUUID();
      pageIds.set(target, id);
    }
    return id;
  }

  function rememberFrame(target, data) {
    if (!closing && target === page && !target.isClosed() && data.length <= MAX_FRAME_BYTES) {
      frame = { data, pageId: pageId(target) };
    }
  }

  function scheduleFocusedFrame() {
    clearTimeout(frameTimer);
    if (closing || !captureFrames || frameRead || !page || (page === recordingPage && frame) || page.isClosed()) return;
    const target = page;
    frameTimer = setTimeout(() => {
      frameRead = target.screenshot({ type: "jpeg", quality: 65, timeout: 2_000 })
        .then(data => rememberFrame(target, data), () => {})
        .finally(() => { frameRead = undefined; scheduleFocusedFrame(); });
    }, FOCUSED_FRAME_INTERVAL_MS);
    frameTimer.unref();
  }

  function selectPage(target) {
    if (target === page) return;
    previewRevision++;
    page = target;
    frame = target === recordingPage ? recordingFrame : undefined;
    scheduleFocusedFrame();
  }

  function close({ interrupt = false } = {}) {
    closing ??= finish(interrupt);
    return closing;
  }

  async function startScreencast() {
    await withTimeout(recordingPage.screencast.start({
      ...(recordVideo ? { path: stagedVideo } : {}),
      ...(captureFrames ? { onFrame: ({ data }) => {
        if (closing || data.length > MAX_FRAME_BYTES) return;
        recordingFrame = { data, pageId: pageId(recordingPage) };
        rememberFrame(recordingPage, data);
      } } : {}),
      size: { width: 960, height: 540 },
    }), onDemand ? ACTION_TIMEOUT_MS : START_TIMEOUT_MS, "Browser screencast did not start");
  }

  async function finishScreencast() {
    if (recordingPage.isClosed()) throw new Error("Browser recording ended when the original page closed");
    await timedClose(recordingPage.screencast.stop(), "Browser screencast did not stop");
    if (!videoPath) return;
    const length = (await stat(stagedVideo)).size;
    if (!length) throw new Error("Browser recording is empty");
    if (onDemand && length > MAX_NATIVE_RECORDING_BYTES) {
      await rm(stagedVideo, { force: true });
      return;
    }
    await ownArtifact?.(stagedVideo);
    await rename(stagedVideo, path.join(artifactRoot, videoPath));
    return videoPath;
  }

  function stopOnDemandRecording() {
    clearInterval(recordingSizeTimer);
    recordingStop ??= finishScreencast().catch(() => undefined);
    return recordingStop;
  }

  async function startOnDemandRecording(target) {
    if (target !== recordingPage || recordingAttempted) return;
    recordingAttempted = true;
    const start = performance.now();
    try {
      await startScreencast();
    } catch {
      return;
    }
    recordingStartedAt = start;
    await onRecordingStarted?.();
    if (closing) return;
    recordingSizeTimer = setInterval(() => {
      void checkRecordingSize().catch(() => undefined);
    }, 500);
    recordingSizeTimer.unref();
  }

  async function checkRecordingSize() {
    // Playwright copies its private encoded artifact to stagedVideo only on stop.
    const files = await readdir(recordingSpool, { withFileTypes: true });
    const encoded = files.find(file => file.isFile() && /^[a-f0-9]{32}\.webm$/.test(file.name));
    if (encoded && (await stat(path.join(recordingSpool, encoded.name))).size > MAX_NATIVE_RECORDING_BYTES) {
      await stopOnDemandRecording();
    }
  }

  async function stopNavigation(target) {
    const control = await context.newCDPSession(target);
    try { await control.send("Page.stopLoading"); }
    finally { await control.detach().catch(() => undefined); }
  }

  async function finish(interrupt) {
    signal?.removeEventListener("abort", abort);
    clearTimeout(frameTimer);
    frame = undefined;
    const errors = [];
    const attempt = async (operation) => {
      try {
        await operation();
      } catch (error) {
        errors.push(error);
      }
    };

    const pending = active;
    if (!interrupt && pending) {
      await attempt(async () => {
        try {
          await withTimeout(pending.catch(() => {}), ACTION_TIMEOUT_MS, "Browser operation did not stop");
        } catch (error) {
          closeTimedOut = true;
          throw error;
        }
      });
    }
    frame = undefined;
    await frameRead;
    const endTimeMs = Math.round(performance.now() - startedAt);
    // Chromium can stop loading this page without tearing down its recorder.
    // Stop the screencast in parallel, then close the context to interrupt
    // actions that are waiting for something other than navigation.
    const navigation = interrupt && pending && page && !page.isClosed()
      ? withTimeout(stopNavigation(page), 1_500, "Browser navigation did not stop").catch(() => undefined) : undefined;
    let finalizedVideo;
    if (onDemand) {
      if (recordingStartedAt !== undefined) finalizedVideo = await stopOnDemandRecording();
    } else if (recordVideo || (captureFrames && !recordingPage.isClosed())) {
      await attempt(async () => {
        finalizedVideo = await finishScreencast();
      });
    }
    if (interrupt) {
      await attempt(() => timedClose(context.close(), "Browser context did not close"));
      if (pending) await attempt(() => withTimeout(pending.catch(() => {}), 2_000, "Browser operation did not stop"));
      await navigation;
    }
    await attempt(() => appendOperation({
      operationId: randomUUID(), action: "end", status: errors.length ? "failed" : "ok",
    }, page, endTimeMs));
    if (!interrupt) await attempt(() => timedClose(context.close(), "Browser context did not close"));
    await attempt(() => timedClose(browser.close(), "Chromium did not close"));
    await attempt(() => timeline.close());
    await attempt(() => rm(profile, { recursive: true, force: true }));
    await attempt(() => rm(stagedVideo, { force: true }));
    if (errors.length) throw new AggregateError(errors, "Browser session cleanup failed");
    return { ...(finalizedVideo ? { videoPath: finalizedVideo } : {}) };
  }

  function run(action, operation, screenshot) {
    if (closing || signal?.aborted || !browser.isConnected() || !page || page.isClosed()) {
      return Promise.reject(new Error("Browser session is closed"));
    }
    if (active) return Promise.reject(new Error("Browser session already has an operation in progress"));
    previewRevision++;
    active = runAndRecord(page, action, operation, screenshot).finally(() => { active = undefined; });
    return active;
  }

  async function runAndRecord(target, action, operation, screenshot) {
    const operationId = randomUUID();
    let result;
    try {
      if (onDemand) await startOnDemandRecording(target);
      result = await operation(target, operationId);
      if (screenshot === "required") result = { ...result, ...await capture(target, operationId) };
      if (screenshot === "optional") {
        try {
          result = { ...result, ...await capture(target, operationId) };
        } catch {
          // An interaction already succeeded. Keep its result if capture is unavailable.
          result = { ...result, screenshotError: "Screenshot could not be captured" };
        }
      }
    } catch (error) {
      try {
        await appendOperation({ operationId, action, status: "failed" }, target);
      } catch (recordingError) {
        throw new AggregateError([error, recordingError], "Browser operation and timeline write failed");
      }
      throw error;
    }
    await appendOperation({
      operationId, action, status: "ok",
      ...(result?.screenshotPath ? {
        screenshotPath: result.screenshotPath,
        ...(protectedScreenshotOrigin && { screenshotPolicy: "preview-masked-v1" }),
      } : {}),
      ...(result?.screenshotError ? { screenshotError: result.screenshotError } : {}),
    }, action === "focus" ? page : target);
    return result;
  }

  async function appendOperation(operation, target = page, videoTimeMs = Math.round(performance.now() - startedAt)) {
    if (closeTimedOut) return;
    const url = target && visiblePageUrl(target);
    const recorded = target === recordingPage && recordingStartedAt !== undefined;
    const row = {
      ...operation,
      timestamp: new Date().toISOString(),
      ...(!onDemand ? { videoTimeMs } : recorded ? { videoTimeMs: Math.round(performance.now() - recordingStartedAt) } : {}),
      ...(videoPath && target === recordingPage && (!onDemand || recorded) ? { videoPath } : {}),
    };
    const withUrl = url ? JSON.stringify({ ...row, url }) : undefined;
    const line = withUrl && Buffer.byteLength(withUrl) < MAX_TIMELINE_ROW_BYTES ? withUrl : JSON.stringify(row);
    await timeline.writeFile(line + "\n");
  }

  function protectedMask(target) {
    const frames = target.frames();
    // A sensitive field's value may also surface elsewhere on the page.
    if (sensitivePages.has(target) || new URL(target.url()).origin !== protectedScreenshotOrigin ||
      frames.some(frame => !["about:blank", "about:srcdoc"].includes(frame.url()) &&
        new URL(frame.url()).origin !== protectedScreenshotOrigin)) {
      throw new Error("Screenshot is unavailable for this page");
    }
    return frames.map(frame => frame.locator(maskedScreenshotFields));
  }

  async function protectedPreviewFrame() {
    const target = page;
    if (!protectedScreenshotOrigin || previewLocked) return;
    previewStarted = true;
    if (closing || active || !browser.isConnected() || !target || target.isClosed()) return;
    if (!previewObserved.has(target)) {
      previewObserved.add(target);
      const invalidate = () => { previewRevision++; };
      for (const event of ["framenavigated", "frameattached", "framedetached"]) target.on(event, invalidate);
    }
    const revision = previewRevision;
    const stillSafe = () => !previewLocked && !closing && !active && !signal?.aborted && browser.isConnected() && page === target &&
      !target.isClosed() && previewRevision === revision;
    try {
      const jpeg = await target.screenshot({ type: "jpeg", quality: 65, timeout: 1_000,
        mask: protectedMask(target), maskColor: "#000000" });
      if (!stillSafe() || jpeg.length > PROTECTED_PREVIEW_BYTES) return;
      protectedMask(target);
      return { jpeg, stillSafe };
    } catch { return; }
  }

  async function canPreviewAfterPress(target, field) {
    if (!previewStarted) return false;
    return (field ?? target.locator(":focus")).evaluate((element, sensitive) => {
      const doc = element.ownerDocument;
      const focused = doc.activeElement;
      return doc.defaultView === doc.defaultView.top && element.getRootNode() === doc &&
        !element.closest(sensitive) && !focused?.closest(sensitive) && !focused?.matches("iframe,frame") &&
        (element.isContentEditable || element.matches("input:not(:disabled),textarea:not(:disabled),select:not(:disabled),button:not(:disabled)"));
    }, sensitiveScreenshotFields, { timeout: 500 }).catch(() => false);
  }

  async function capture(target, operationId, { fullPage = false, selector } = {}) {
    const source = selector ? target.locator(selector) : target;
    const mask = protectedScreenshotOrigin ? protectedMask(target) : undefined;
    const png = await source.screenshot({
      type: "png", ...(!selector ? { fullPage } : {}),
      ...(mask && { mask, maskColor: "#000000", timeout: ACTION_TIMEOUT_MS }),
    });
    if (png.length > MAX_SCREENSHOT_BYTES) throw new Error("Screenshot exceeds the task capture limit");
    const screenshotPath = sessionRelative + "/screenshots/" + operationId + ".png";
    if (closeTimedOut) throw new Error("Browser session closed before capturing the screenshot");
    const destination = path.join(artifactRoot, screenshotPath);
    const staged = destination + ".pending";
    try {
      await writeFile(staged, png, { flag: "wx", mode: 0o600 });
      await ownArtifact?.(staged);
      await rename(staged, destination);
    } finally {
      await rm(staged, { force: true });
    }
    return { screenshotPath };
  }

  try {
    await ownArtifact?.(sessionDir);
    const screenshots = path.join(sessionDir, "screenshots");
    await mkdir(screenshots, { mode: 0o700 });
    await ownArtifact?.(screenshots);
    if (recordVideo) {
      const videos = path.join(sessionDir, "videos");
      await mkdir(videos, { mode: 0o700 });
      await ownArtifact?.(videos);
    }
    const timelinePath = path.join(sessionDir, "timeline.jsonl");
    timeline = await open(timelinePath, "wx", 0o600);
    await ownArtifact?.(timelinePath);
    profile = await mkdtemp(path.join(tmpdir(), "ci-agent-playwright-"));
    if (onDemand) {
      recordingSpool = path.join(profile, "recording");
      await mkdir(recordingSpool, { mode: 0o700 });
    }
    browser = await chromium.launch({
      channel: "chromium", headless: true, chromiumSandbox, timeout: START_TIMEOUT_MS,
      // The task owner drains recording and closes Chromium in its own signal handler.
      handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false,
      ...(recordingSpool ? { artifactsDir: recordingSpool } : {}),
      proxy,
      env: { HOME: profile, PATH: process.env.PATH, LANG: process.env.LANG },
    });
    signal?.throwIfAborted();
    context = await withTimeout(browser.newContext({
      viewport: VIEWPORT, acceptDownloads: false, serviceWorkers: "block",
    }), START_TIMEOUT_MS, "Browser context did not start");
    if (configureContext) {
      await withTimeout(Promise.resolve(configureContext(context)), START_TIMEOUT_MS, "Browser context policy did not start");
    }
    signal?.throwIfAborted();
    context.on("page", candidate => {
      candidate.setDefaultTimeout(ACTION_TIMEOUT_MS);
      candidate.once("close", () => {
        if (!closing && candidate === page) {
          selectPage(context.pages().find(other => other !== candidate && !other.isClosed()));
        }
      });
    });
    recordingPage = page = await withTimeout(context.newPage(), START_TIMEOUT_MS, "Browser page did not start");
    signal?.throwIfAborted();
    startedAt = performance.now();
    if (!onDemand && (recordVideo || captureFrames)) await startScreencast();
    signal?.throwIfAborted();
    await appendOperation({ operationId: randomUUID(), action: "start", status: "ok" });
    signal?.throwIfAborted();
  } catch (error) {
    const results = await Promise.allSettled([
      browser && timedClose(browser.close(), "Chromium did not close after startup failed"),
      timeline?.close(),
    ]);
    results.push(...await Promise.allSettled([
      profile && rm(profile, { recursive: true, force: true }),
      rm(sessionDir, { recursive: true, force: true }),
    ]));
    const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length) throw new AggregateError([error, ...failures], "Browser session startup and cleanup failed");
    throw error;
  }
  signal?.addEventListener("abort", abort, { once: true });
  browser.once("disconnected", abort);

  return {
    sessionId,
    browserVersion: browser.version(),
    isActive: () => !closing && browser.isConnected() && Boolean(page && !page.isClosed()),
    navigate: (url, { shot = false } = {}) => run(shot ? "open" : "navigate", async target => {
      const response = await target.goto(webUrl(url).href, { waitUntil: "domcontentloaded" });
      return { status: response?.status() };
    }, shot ? (protectedScreenshotOrigin ? "optional" : "required") : undefined),
    click: (selector, { shot = false } = {}) => run("click", target => target.locator(selector).click(), shot ? "optional" : undefined),
    fill: (selector, value, { shot = false } = {}) => run("fill", async target => {
      const field = target.locator(selector);
      if (protectedScreenshotOrigin && await field.evaluate(
        (element, fields) => Boolean(element.closest(fields)), sensitiveScreenshotFields,
        { timeout: ACTION_TIMEOUT_MS },
      ).catch(() => true)) {
        sensitivePages.add(target);
        previewLocked = true;
      }
      return field.fill(value);
    }, shot ? "optional" : undefined),
    press: (selector, key) => run("press", async target => {
      const field = selector ? target.locator(selector) : undefined;
      if (protectedScreenshotOrigin && !previewLocked && !await canPreviewAfterPress(target, field)) previewLocked = true;
      return field ? field.press(key) : target.keyboard.press(key);
    }),
    text: (selector) => run("text", async target => (await target.locator(selector).innerText()).slice(0, 16_384)),
    title: () => run("title", async target => ({ title: (await target.title()).slice(0, 1024) })),
    url: () => run("url", async target => ({ url: target.url().slice(0, 4096) })),
    screenshot: (options) => run(options?.label ? "shot " + options.label.slice(0, 200) : "screenshot", (target, operationId) => capture(target, operationId, options)),
    listPages: () => closing ? [] : context.pages().slice(0, 20).map(candidate => ({
      id: pageId(candidate), active: candidate === page, url: visiblePageUrl(candidate),
    })),
    focus: (id) => run("focus", async () => {
      const target = context.pages().slice(0, 20).find(candidate => pageIds.get(candidate) === id);
      if (!target || target.isClosed()) throw new Error("Browser page is no longer available");
      await withTimeout(target.bringToFront(), ACTION_TIMEOUT_MS, "Browser page could not be focused");
      if (target.isClosed()) throw new Error("Browser page closed during focus");
      selectPage(target);
      return { pageId: id };
    }),
    latestFrame: () => frame && { ...frame, data: Buffer.from(frame.data) },
    protectedPreviewFrame,
    close,
  };
}
