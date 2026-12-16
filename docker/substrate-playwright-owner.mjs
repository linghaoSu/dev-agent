import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startPlaywrightTaskSupervisor } from "./playwright-task-supervisor.mjs";
import { protectedPreviewRequest, publishProtectedPlaywrightPreview } from "./substrate-playwright-preview.mjs";

// Arguments come from the immutable Actor template, never the reviewed app.
function testOrigins(preview, args) {
  if (args.length && (preview !== "http://127.0.0.1:4173" || args.length > 8)) throw new Error("Unexpected test API access");
  return new Set(args.map(value => {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== value) throw new Error("Invalid test API origin");
    return url.origin;
  }));
}

async function routeReviewRequest(route, preview, allowed) {
  const request = route.request();
  const target = new URL(request.url());
  if (target.origin === preview) return route.continue();
  if (!allowed.has(target.origin) || target.username || target.password || request.isNavigationRequest() ||
      !["fetch", "xhr"].includes(request.resourceType())) return route.abort("blockedbyclient");
  let response;
  try {
    if (new URL(request.frame().url()).origin !== preview) return route.abort("blockedbyclient");
    // Playwright only routes the initial request of a redirect chain.
    response = await route.fetch({ maxRedirects: 0, timeout: 20_000 });
    if (response.status() >= 300 && response.status() < 400 && response.headers().location) {
      return await route.abort("blockedbyclient");
    }
    await route.fulfill({ response });
  } catch {
    await route.abort("failed").catch(() => {});
  } finally {
    await response?.dispose().catch(() => {});
  }
}

const transportRoot = "/run/ci-agent-browser-command";
const artifactRoot = "/run/ci-agent-browser-artifacts";
const finalizeRoot = "/run/ci-agent-browser-finalize";
const ready = transportRoot + "/ready.json";
const staging = transportRoot + "/.ready-" + randomUUID();
const controller = new AbortController();
const stopped = new Promise(resolve => controller.signal.addEventListener("abort", resolve, { once: true }));
const stop = () => controller.abort();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);

async function optionalStat(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function waitForFinalization(maybeStartPreview) {
  while (!controller.signal.aborted) {
    const request = await optionalStat(finalizeRoot + "/request");
    if (request) {
      if (!request.isFile() || request.uid !== 0 || request.nlink !== 1 || request.size !== 0) {
        throw new Error("Invalid browser finalization request");
      }
      const interrupt = await optionalStat(finalizeRoot + "/interrupt");
      if (interrupt && (!interrupt.isFile() || interrupt.uid !== 0 || interrupt.nlink !== 1 ||
          interrupt.size !== 0 || (interrupt.mode & 0o022))) throw new Error("Invalid browser interruption request");
      return interrupt ? "interrupt" : "finalize";
    }
    await maybeStartPreview();
    await delay(100, undefined, { signal: controller.signal }).catch(error => {
      if (!controller.signal.aborted) throw error;
    });
  }
  return undefined;
}

function markRecording(status) {
  return writeFile(artifactRoot + "/.recording-" + status, "", { flag: "wx", mode: 0o640 });
}

async function markRecordingStarted() {
  try { await markRecording("started"); }
  catch (error) {
    if (error.code !== "EEXIST") console.error("Native browser recording start could not be reported");
  }
}

let browser, ownsReady = false, finalizationRequested;
const previewController = new AbortController();
let preview;
try {
  if (process.getuid() !== 1000 || process.getgid() !== 1000) throw new Error("Invalid Playwright owner");
  const origin = new URL(process.env.CI_AGENT_PLAYWRIGHT_PREVIEW_ORIGIN);
  if ((origin.protocol !== "https:" && (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1")) ||
    origin.href !== origin.origin + "/") throw new Error("Invalid Playwright preview origin");
  const allowed = testOrigins(origin.origin, process.argv.slice(2));
  for (const directory of [transportRoot, artifactRoot]) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid()) throw new Error("Invalid browser volume");
  }
  await chmod(transportRoot, 0o700);
  await chmod(artifactRoot, 0o750);
  const finalize = await optionalStat(finalizeRoot);
  if (finalize && (!finalize.isDirectory() || finalize.uid !== 0 || finalize.gid !== 1000 || (finalize.mode & 0o777) !== 0o750)) {
    throw new Error("Invalid browser finalization volume");
  }
  browser = await startPlaywrightTaskSupervisor(undefined, {
    taskId: randomUUID(),
    artifactRoot,
    transportRoot,
    permittedOrigins: [origin.origin],
    chromiumSandbox: true,
    recordVideo: finalize ? "on-demand" : false,
    ...(finalize && { onRecordingStarted: markRecordingStarted }),
    protectedScreenshotOrigin: origin.origin,
    testResources: true,
    signal: controller.signal,
    ownArtifact: async destination => chmod(destination, (await lstat(destination)).isDirectory() ? 0o750 : 0o640),
    configureContext: async context => {
      await context.route("**/*", route => routeReviewRequest(route, origin.origin, allowed));
      await context.routeWebSocket("**/*", socket => socket.close({ code: 1008, reason: "Task browser policy" }));
    },
  });
  await promisify(execFile)(process.execPath, ["/usr/local/bin/ci-agent-playwright", "start"], {
    env: { ...process.env, ...browser.env }, timeout: 45_000, signal: controller.signal,
  });
  controller.signal.throwIfAborted();
  await writeFile(staging, JSON.stringify(browser.env), { flag: "wx", mode: 0o600 });
  await link(staging, ready);
  ownsReady = true;
  await rm(staging);
  if (finalize) {
    await markRecording("ready");
    finalizationRequested = await waitForFinalization(async () => {
      if (origin.origin !== "http://127.0.0.1:4173") return;
      const request = await optionalStat(finalizeRoot + "/" + protectedPreviewRequest);
      if (!request?.isFile() || request.uid !== 0 || request.nlink !== 1 || request.size !== 0 || (request.mode & 0o022)) {
        if (preview) previewController.abort();
        return;
      }
      if (preview) return;
      preview = publishProtectedPlaywrightPreview(artifactRoot, browser.protectedPreviewFrame, previewController.signal)
        .catch(() => console.error("Protected Playwright preview is unavailable"));
    });
  } else {
    await stopped;
  }
} catch {
  if (!controller.signal.aborted) {
    console.error("Substrate Playwright could not become ready");
    process.exitCode = 1;
  }
} finally {
  try {
    previewController.abort();
    await preview;
    if (ownsReady) await rm(ready, { force: true });
    await rm(staging, { force: true });
    await browser?.close({ interrupt: finalizationRequested === "interrupt" });
    if (finalizationRequested) await markRecording("finalized");
  } catch {
    if (finalizationRequested) await markRecording("finalization-failed").catch(() => undefined);
    console.error("Substrate Playwright cleanup was not confirmed");
    process.exitCode = 1;
  }
}
