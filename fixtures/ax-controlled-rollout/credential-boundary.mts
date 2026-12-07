import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { verifyNativeExecutorTransport } from "./webtty-executor-transport.mts";

type WorkerRuntime = NonNullable<Awaited<ReturnType<typeof loadAxBackend>>>["worker"];

// This Guest receives no repository, provider, or session inputs. The probe
// prints only fixed classifications of the sandbox prerequisites.
const probe = String.raw`
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

async function unixSocketProbe(filename) {
  const socket = createServer();
  return new Promise(resolve => {
    socket.once("error", () => resolve(false));
    socket.listen(filename, () => socket.close(error => resolve(!error)));
  });
}

const { executables } = JSON.parse(readFileSync("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
const offlineArgs = ["--disable", "multi_agent", "--disable", "plugins", "--disable", "remote_plugin",
  "--disable", "apps", "-c", "cli_auth_credentials_store=file", "-c", "check_for_update_on_startup=false"];

function launchAppServer(directory, transport, stdio, env = {}) {
  return spawn(executables.codex.path, ["app-server", ...transport, ...offlineArgs], {
    cwd: directory, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: directory, CODEX_HOME: directory, ...env }, stdio,
  });
}

async function stdioAppServerProbe(directory) {
  const child = launchAppServer(directory, ["--stdio"], ["pipe", "pipe", "ignore"]);
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise(resolve => child.once("close", resolve));
  let timer;
  try {
    return await new Promise(resolve => {
      timer = setTimeout(() => resolve(false), 4000);
      child.once("error", () => resolve(false));
      child.once("close", () => resolve(false));
      child.stdin.once("error", () => resolve(false));
      lines.on("line", line => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (frame.id === 1) resolve(!!frame.result);
      });
      child.stdin.write(JSON.stringify({ id: 1, method: "initialize",
        params: { clientInfo: { name: "fixture", version: "1" }, capabilities: {} } }) + "\n");
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill("SIGKILL");
    await closed;
  }
}

async function remoteOnlyAppServerProbe(directory, sample) {
  const endpoint = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    endpoint.once("error", reject);
    endpoint.listen(0, "127.0.0.1", resolve);
  });
  // The declared executor accepts a loopback socket and closes it, so the
  // remote lookup fails without any external traffic.
  const child = launchAppServer(directory, ["--stdio"], ["pipe", "pipe", "ignore"], {
    CODEX_EXEC_SERVER_URL: "ws://127.0.0.1:" + endpoint.address().port,
  });
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise(resolve => child.once("close", resolve));
  const observed = { directCommandDenied: false, localFileDenied: false, disconnectedExecutorFailed: false };
  let timer;
  try {
    await new Promise(resolve => {
      timer = setTimeout(resolve, 12_000);
      child.once("error", resolve);
      child.stdin.once("error", resolve);
      child.once("close", resolve);
      const send = message => child.stdin.write(JSON.stringify(message) + "\n");
      const seen = new Set();
      lines.on("line", line => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (frame.id === 1) {
          if (!frame.result) { resolve(); return; }
          send({ method: "initialized" });
          send({ id: 2, method: "command/exec", params: { command: ["/bin/echo", "unwanted-local-command"] } });
          send({ id: 3, method: "fs/readFile", params: { path: sample } });
          send({ id: 4, method: "environment/info", params: { environmentId: "remote" } });
        }
        if (frame.id === 2) observed.directCommandDenied = frame.error?.message === "local environment is not configured";
        if (frame.id === 3) observed.localFileDenied = frame.error?.message === "local filesystem is not configured";
        if (frame.id === 4) observed.disconnectedExecutorFailed = frame.error?.message?.startsWith("failed to get info for environment") === true;
        if ([2, 3, 4].includes(frame.id)) seen.add(frame.id);
        if (seen.size === 3) resolve();
      });
      send({ id: 1, method: "initialize",
        params: { clientInfo: { name: "fixture", version: "1" }, capabilities: { experimentalApi: true } } });
    });
    return observed;
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill("SIGKILL");
    await closed;
    await new Promise(resolve => endpoint.close(resolve));
  }
}

async function pinnedAppServerProbe(directory) {
  const filename = join(directory, "codex.sock");
  const child = launchAppServer(directory, ["--listen", "unix://" + filename], "ignore");
  let ended;
  const finished = new Promise(resolve => {
    child.once("error", () => { ended = "spawn-failed"; resolve(); });
    child.once("close", () => { ended ??= "exited-before-listen"; resolve(); });
  });
  try {
    const deadline = performance.now() + 4000;
    while (!ended && performance.now() < deadline) {
      if (statSync(filename, { throwIfNoEntry: false })?.isSocket()) return "listening";
      await sleep(100);
    }
    return ended ?? "listen-deadline";
  } finally {
    if (!ended) child.kill("SIGKILL");
    await finished;
  }
}

async function nativeExecServerProbe(directory, protectedPath) {
  const url = "ws://127.0.0.1:49217";
  const child = spawn(executables.codex.path, ["exec-server", "--listen", url], {
    cwd: directory, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: directory, CODEX_HOME: directory },
    stdio: "ignore",
  });
  let ended = false;
  const closed = new Promise(resolve => {
    child.once("error", () => { ended = true; resolve(); });
    child.once("close", () => { ended = true; resolve(); });
  });
  let client;
  let timer;
  try {
    const deadline = performance.now() + 4000;
    while (!ended && performance.now() < deadline) {
      client = new WebSocket(url);
      const opened = await new Promise(resolve => {
        client.addEventListener("open", () => resolve(true), { once: true });
        client.addEventListener("error", () => resolve(false), { once: true });
      });
      if (opened) break;
      await sleep(100);
    }
    if (client?.readyState !== WebSocket.OPEN) return false;
    return await new Promise(resolve => {
      timer = setTimeout(() => resolve(false), 4000);
      client.addEventListener("close", () => resolve(false), { once: true });
      let output = "";
      const send = message => client.send(JSON.stringify(message));
      client.addEventListener("message", event => {
        let frame;
        try { frame = JSON.parse(event.data); } catch { resolve(false); return; }
        if (frame.error) return resolve(false);
        if (frame.id === 1 && frame.result?.sessionId) {
          send({ method: "initialized", params: {} });
          send({ id: 2, method: "process/start", params: {
            processId: "synthetic", argv: protectedPath
              ? ["/bin/sh", "-c", 'test ! -r "$1" && printf native-exec-ready', "boundary-probe", protectedPath]
              : ["/bin/sh", "-c", "printf native-exec-ready"],
            cwd: pathToFileURL(directory).href, env: { PATH: "/usr/bin:/bin" },
            tty: false, pipeStdin: false,
          } });
        }
        if (frame.params?.processId !== "synthetic") return;
        if (frame.method === "process/output") output += Buffer.from(frame.params.chunk, "base64").toString("utf8");
        if (frame.method === "process/exited") resolve(frame.params.exitCode === 0 && output === "native-exec-ready");
      });
      send({ id: 1, method: "initialize", params: { clientName: "ax-exec-fixture" } });
    });
  } finally {
    clearTimeout(timer);
    client?.close();
    if (!ended) child.kill("SIGKILL");
    await closed;
  }
}

const privateHome = mkdtempSync("/tmp/ax-credential-boundary-");
try {
  const protectedPath = process.argv[1];
  if (protectedPath) {
    console.log(JSON.stringify({ isolatedExecutorCannotRead: await nativeExecServerProbe(privateHome, protectedPath) }));
  } else {
    const sample = join(privateHome, "synthetic");
    writeFileSync(sample, "fixture", { mode: 0o600 });
    const lowerIdentity = spawnSync(process.execPath, ["--input-type=module", "-e", [
      'import { readFileSync } from "node:fs";',
      'if (process.getuid() !== 65534 || process.getgid() !== 65534) process.exit(2);',
      'try { readFileSync(process.argv[1]); process.exit(3); }',
      'catch (error) { process.exit(error.code === "EACCES" ? 0 : 4); }',
    ].join("\n"), sample], { uid: 65534, gid: 65534, timeout: 3000, stdio: "ignore" });
    const namespace = spawnSync("/usr/bin/unshare", ["--user", "--map-root-user", "--mount", "--", "/bin/true"],
      { timeout: 3000, stdio: "ignore" });
    console.log(JSON.stringify({
      separateIdentityDeniesSyntheticRead: lowerIdentity.status === 0,
      nestedUserAndMountNamespace: namespace.status === 0,
      unixSocketAvailable: await unixSocketProbe(join(privateHome, "node.sock")),
      pinnedAppServer: await pinnedAppServerProbe(privateHome),
      stdioAppServerInitialized: await stdioAppServerProbe(privateHome),
      nativeExecServerRanCommand: await nativeExecServerProbe(privateHome),
      remoteOnlyAppServer: await remoteOnlyAppServerProbe(privateHome, sample),
    }));
  }
} finally {
  rmSync(privateHome, { recursive: true, force: true });
}
`;

export async function verifyCredentialBoundaryCapabilities(runtime: WorkerRuntime) {
  const task = { atespace: runtime.atespace, name: `webtty-boundary-${randomUUID().replaceAll("-", "")}` };
  assert.match(runtime.image, /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/);
  assert.equal(task.atespace, "ax-controlled-rollout");
  const executor = { atespace: task.atespace, name: `webtty-executor-${randomUUID().replaceAll("-", "")}` };
  const protectedPath = "/workspace/ax-credential-boundary-fixture";
  async function startGuest(ref: typeof task) {
    const created = await runtime.client.ensureTask({
      apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
      spec: { image: runtime.image, command: ["sleep", "infinity"], debug: true,
        ...(runtime.workerOptIn ? { workerOptIn: runtime.workerOptIn } : {}),
        ...(runtime.resources ? { resources: runtime.resources } : {}) },
    });
    if (created.status?.phase === "Suspended") await runtime.client.resumeTask(ref, { timeoutMs: 60_000 });
    await runtime.client.waitForReady(ref, { timeoutMs: 60_000 });
  }
  try {
    await startGuest(task);
    const execution = await runtime.guest.startProcess(task, {
      command: ["/usr/local/bin/node", "--input-type=module", "-e", probe],
      cwd: "/workspace", timeoutMs: 45_000,
    });
    const chunks: Buffer[] = [];
    const result = await runtime.guest.followProcess(task, execution.processId, {
      timeoutMs: 50_000, onOutput: (source, chunk) => { if (source === "stdout") chunks.push(chunk); },
    });
    assert(result.process.state === "PROCESS_STATE_EXITED" && result.process.exitCode === 0);
    const receipt = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    const { separateIdentityDeniesSyntheticRead, nestedUserAndMountNamespace, unixSocketAvailable, pinnedAppServer, stdioAppServerInitialized, nativeExecServerRanCommand, remoteOnlyAppServer } = receipt;
    assert(typeof separateIdentityDeniesSyntheticRead === "boolean" && typeof nestedUserAndMountNamespace === "boolean");
    assert(typeof unixSocketAvailable === "boolean" && typeof stdioAppServerInitialized === "boolean" && typeof nativeExecServerRanCommand === "boolean");
    assert(typeof pinnedAppServer === "string" && ["listening", "spawn-failed", "exited-before-listen", "listen-deadline"].includes(pinnedAppServer));
    console.log("WebTTY credential boundary capabilities", JSON.stringify({
      separateIdentityDeniesSyntheticRead, nestedUserAndMountNamespace, unixSocketAvailable, pinnedAppServer, stdioAppServerInitialized, nativeExecServerRanCommand, remoteOnlyAppServer,
    }));
    assert.deepEqual(remoteOnlyAppServer, { directCommandDenied: true, localFileDenied: true, disconnectedExecutorFailed: true });
    await runtime.guest.writeFile(task, protectedPath, "synthetic-boundary-marker");
    const owner = await runtime.guest.startProcess(task, {
      command: ["/usr/local/bin/node", "-e",
        'if (require("node:fs").readFileSync(process.argv[1], "utf8") !== "synthetic-boundary-marker") process.exit(1);',
        protectedPath],
      cwd: "/workspace", timeoutMs: 5000,
    });
    const ownerResult = await runtime.guest.followProcess(task, owner.processId, { timeoutMs: 7000 });
    assert.equal(ownerResult.process.exitCode, 0, "the credential-side Guest must read the synthetic marker");
    await startGuest(executor);
    const run = await runtime.guest.startProcess(executor, {
      command: ["/usr/local/bin/node", "--input-type=module", "-e", probe, protectedPath],
      cwd: "/workspace", timeoutMs: 15_000,
    });
    const executorOutput: Buffer[] = [];
    const observed = await runtime.guest.followProcess(executor, run.processId, {
      timeoutMs: 20_000, onOutput: (source, chunk) => { if (source === "stdout") executorOutput.push(chunk); },
    });
    assert.equal(observed.process.exitCode, 0);
    assert.deepEqual(JSON.parse(Buffer.concat(executorOutput).toString()), { isolatedExecutorCannotRead: true });
    console.log("WebTTY distinct Guest boundary: credential-side read succeeded and native workspace command could not read");
    await verifyNativeExecutorTransport(runtime.guest, task, executor);
  } finally {
    try {
      await runtime.client.deleteTask(executor);
    } finally {
      await runtime.client.deleteTask(task);
    }
  }
}
