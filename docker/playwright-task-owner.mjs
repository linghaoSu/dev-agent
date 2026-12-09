import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { constants } from "node:os";
import { createConnection, createServer } from "node:net";
import { lchown, lstat, rename, rm, writeFile } from "node:fs/promises";
import { startPlaywrightTaskSupervisor } from "./playwright-task-supervisor.mjs";

const controller = new AbortController();
let child;
let receivedSignal;
let killTimer;
let supervisor;
let stopPreview;
let stopEgress;
let exitCode = 1;
let awaitingGuestReceipt = false;
let service = false;

async function startEgressListener() {
  const socketPath = "/run/ci-agent-playwright-egress.sock";
  if (!(await lstat(socketPath)).isSocket()) throw new Error("Missing task egress mount");
  const sockets = new Set();
  const server = createServer(client => {
    const remote = createConnection(socketPath);
    for (const socket of [client, remote]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => sockets.delete(socket));
    }
    client.once("close", () => remote.destroy());
    remote.once("close", () => client.destroy());
    client.pipe(remote).pipe(client);
  });
  server.maxConnections = 32;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return {
    url: "http://127.0.0.1:" + server.address().port,
    async close() {
      const done = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await done;
    },
  };
}

function readSocksProxyInput(signal) {
  return new Promise((resolve, reject) => {
    let input = Buffer.alloc(0);
    const stop = error => {
      process.stdin.off("data", receive);
      process.stdin.off("end", incomplete);
      process.stdin.pause();
      signal.removeEventListener("abort", incomplete);
      if (error) reject(error);
    };
    const incomplete = () => stop(new Error("Missing AX browser proxy input"));
    const receive = bytes => {
      if (input.length + bytes.length > 16 * 1024) return incomplete();
      input = Buffer.concat([input, bytes]);
      const end = input.indexOf(10);
      if (end < 0) return;
      if (end === 0 || end !== input.length - 1) return incomplete();
      stop();
      resolve(input.subarray(0, end).toString("utf8"));
    };
    if (signal.aborted || process.stdin.readableEnded) return incomplete();
    signal.addEventListener("abort", incomplete, { once: true });
    process.stdin.once("end", incomplete);
    process.stdin.on("data", receive);
    process.stdin.resume();
  });
}

async function publishPreview(destination, readFrame) {
  const pending = destination + ".pending";
  let stopped = false;
  let working;
  const update = () => {
    if (stopped || working) return;
    working = (async () => {
      const frame = readFrame();
      if (!frame) return rm(destination, { force: true });
      await writeFile(pending, frame.data, { mode: 0o644, flag: "wx" });
      await rename(pending, destination);
    })().catch(() => rm(destination, { force: true }).catch(() => {})).finally(async () => {
      await rm(pending, { force: true }).catch(() => {});
      working = undefined;
    });
  };
  const timer = setInterval(update, 500);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await working;
    await rm(destination, { force: true });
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
  const axPublisher = separator === "--ax-browser-service";
  const dockerPublisher = separator === "--browser-service";
  service = axPublisher || dockerPublisher;
  if (!service && (separator !== "--" || !executable)) throw new Error("Missing agent command");
  const { taskId, artifactRoot, origins, proxyUrl, chromiumSandbox, recordVideo, createArtifactRoot, preview, relay,
    readSocksProxy } = JSON.parse(serialized);
  awaitingGuestReceipt = createArtifactRoot === true;
  if (preview === true && !service && !awaitingGuestReceipt) throw new Error("Shared preview requires a separate browser publisher");
  const egress = relay === true ? await startEgressListener() : undefined;
  stopEgress = egress?.close;
  const proxy = new URL(egress?.url ?? proxyUrl);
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
  let browserProxy = proxy.origin;
  if (readSocksProxy !== undefined) {
    if (readSocksProxy !== true || !axPublisher || egress) throw new Error("Invalid AX browser proxy mode");
    const { startSocksProxy } = await import("./ax-socks-proxy.mjs");
    const { url, addresses } = JSON.parse(await readSocksProxyInput(controller.signal));
    const local = await startSocksProxy(url, allowed, new Map(Object.entries(addresses)));
    stopEgress = local.close;
    browserProxy = local.url;
  }
  if (axPublisher) {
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
  const owner = await lstat(artifactRoot);
  const ownArtifact = owner.uid !== process.getuid() || owner.gid !== process.getgid()
    ? destination => lchown(destination, owner.uid, owner.gid)
    : undefined;
  supervisor = await startPlaywrightTaskSupervisor(undefined, {
    taskId, artifactRoot, ownArtifact, signal: controller.signal, permittedOrigins: [...allowed],
    ...(dockerPublisher ? { transportRoot: "/run/ci-agent-playwright-command" } : {}),
    chromiumSandbox, recordVideo, captureFrames: preview === true, replayCommands: axPublisher, proxy: { server: browserProxy, bypass: "<-loopback>" },
    configureContext: async context => {
      await context.route("**/*", route => allowed.has(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort("blockedbyclient"));
      await context.routeWebSocket("**/*", socket => socket.close({ code: 1008, reason: "Task browser policy" }));
    },
  });

  if (preview === true) {
    const destination = axPublisher ? "/workspace/frame.jpg" : dockerPublisher
      ? "/run/ci-agent-playwright-preview/frame.jpg" : artifactRoot + "/.live-frame.jpg";
    stopPreview = await publishPreview(destination, supervisor.latestFrame);
  }
  controller.signal.throwIfAborted();
  if (service) {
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
  if (service && receivedSignal) exitCode = 0;
  else if (!receivedSignal) console.error("ci-agent: could not start the task browser owner or agent process");
} finally {
  clearTimeout(killTimer);
  if (service) process.stdin.pause();
  await stopPreview?.().catch(() => undefined);
  try {
    try {
      await supervisor?.close();
    } finally {
      await stopEgress?.();
    }
    // Setup can fail before the agent starts. No browser can be opened until
    // the new supervisor has handed its command capability to the agent.
    if (awaitingGuestReceipt) writeSync(3, "playwright-closed");
  } catch {
    console.error("ci-agent: task browser cleanup did not finish");
    if (exitCode === 0) exitCode = 1;
  }
  process.exitCode = receivedSignal && !service ? 128 + constants.signals[receivedSignal] : exitCode;
}
