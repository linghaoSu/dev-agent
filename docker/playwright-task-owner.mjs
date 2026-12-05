import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { startPlaywrightTaskSupervisor } from "./playwright-task-supervisor.mjs";

const controller = new AbortController();
let child;
let receivedSignal;
let killTimer;
let supervisor;
let previewCleanup;
let exitCode = 1;
let awaitingGuestReceipt = false;
let publisher = false;

function publishAxPreview(frame, latestFrame) {
  const stage = frame + ".pending";
  let working;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || working) return;
    working = (async () => {
      const current = latestFrame();
      if (!current) return rm(frame, { force: true });
      await writeFile(stage, current.data, { flag: "wx", mode: 0o600 });
      await rename(stage, frame);
    })().catch(() => rm(frame, { force: true }).catch(() => {})).finally(async () => {
      await rm(stage, { force: true }).catch(() => {});
      working = undefined;
    });
  }, 500);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await working;
    await rm(frame, { force: true });
  };
}

function terminate(signal) {
  if (receivedSignal) return;
  receivedSignal = signal;
  controller.abort();
  if (child?.pid) {
    child.kill(signal);
    killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
    killTimer.unref();
  }
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, terminate);

try {
  const [serialized, separator, executable, ...args] = process.argv.slice(2);
  publisher = separator === "--ax-browser-service";
  if (!publisher && (separator !== "--" || !executable)) throw new Error("Missing agent command");
  const { taskId, artifactRoot, origins, proxyUrl, chromiumSandbox, recordVideo, createArtifactRoot, preview } = JSON.parse(serialized);
  awaitingGuestReceipt = createArtifactRoot === true;
  const proxy = new URL(proxyUrl);
  if (!["http:", "https:"].includes(proxy.protocol) || proxy.href !== proxy.origin + "/"
      || !Array.isArray(origins) || origins.length === 0 || origins.length > 32) {
    throw new Error("Invalid browser egress policy");
  }
  const allowed = new Set(origins.map(origin => {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/") {
      throw new Error("Invalid browser entry origin");
    }
    return url.origin;
  }));
  if (publisher) {
    if (artifactRoot !== "/workspace/browser-artifacts" || awaitingGuestReceipt || preview !== true) {
      throw new Error("Invalid AX browser publisher directory or mode");
    }
    await mkdir(artifactRoot, { mode: 0o700 });
  } else if (awaitingGuestReceipt) {
    // AX has no Docker bind mount. Only a fresh sealed attempt makes this directory.
    if (!/^\/workspace\/\.ci-agent-runtime\/\.ci-agent\/executions\/agent-[a-f0-9]{64}\/browser-artifacts$/.test(artifactRoot)) {
      throw new Error("Invalid Guest browser artifact directory");
    }
    await mkdir(artifactRoot, { mode: 0o700 });
  }
  // The enclosing task network and its allowlisting proxy enforce the
  // destination policy even for requests that bypass Playwright interception.
  supervisor = await startPlaywrightTaskSupervisor(undefined, {
    taskId, artifactRoot, signal: controller.signal, permittedOrigins: [...allowed],
    chromiumSandbox, recordVideo, captureFrames: preview === true && (publisher || awaitingGuestReceipt), proxy: { server: proxy.origin, bypass: "<-loopback>" },
    configureContext: async context => {
      await context.route("**/*", route => allowed.has(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort("blockedbyclient"));
      await context.routeWebSocket("**/*", socket => socket.close({ code: 1008, reason: "Task browser policy" }));
    },
  });

  if (publisher) previewCleanup = publishAxPreview("/workspace/frame.jpg", supervisor.latestFrame);
  else if (awaitingGuestReceipt && preview === true) {
    previewCleanup = publishAxPreview(artifactRoot + "/.live-frame.jpg", supervisor.latestFrame);
  }
  controller.signal.throwIfAborted();
  if (publisher) {
    process.stdout.write(JSON.stringify(supervisor.env) + "\n");
    const ended = once(process.stdin, "end", { signal: controller.signal });
    process.stdin.resume();
    await ended;
    exitCode = 0;
  } else {
    child = spawn(executable, args, { stdio: "inherit", env: { ...process.env, ...supervisor.env } });
    const [code, signal] = await once(child, "exit");
    exitCode = code ?? 128 + (constants.signals[signal] ?? 0);
  }
} catch {
  if (publisher && receivedSignal) exitCode = 0;
  else if (!receivedSignal) console.error("ci-agent: could not start the task browser owner or agent process");
} finally {
  clearTimeout(killTimer);
  if (publisher) process.stdin.pause();
  try {
    try {
      await previewCleanup?.();
    } finally {
      await supervisor?.close();
    }
    // A failed startup has no browser unless the supervisor started.
    if (awaitingGuestReceipt) writeSync(3, "playwright-closed");
  } catch {
    console.error("ci-agent: task browser cleanup did not finish");
    if (exitCode === 0) exitCode = 1;
  }
  process.exitCode = receivedSignal && !publisher ? 128 + constants.signals[receivedSignal] : exitCode;
}
