import { serveTurns, peerChildStdio } from "./turn-channel.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream, unlinkSync, writeSync } from "node:fs";
import { mkdtemp, rm, stat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { CodexSessionObserver } from "./codex-session-observer.ts";
import { codexSessionCommands } from "./codex-commands.mjs";

const selection = process.argv[2] === "--selection-fd3";
const codex = "/usr/local/bin/codex";
const workspace = "/workspace";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const lifecycle = new AbortController();
const abort = () => lifecycle.abort();
const outwardFd = Number(process.env.CI_AGENT_SUBSTRATE_PEER_CONTROL_FD);
const inwardFd = Number(process.env.CI_AGENT_SUBSTRATE_PEER_REQUEST_FD);
const childEnv = { ...process.env };
delete childEnv.CI_AGENT_SUBSTRATE_PEER_CONTROL_FD;
delete childEnv.CI_AGENT_SUBSTRATE_PEER_REQUEST_FD;
let requestedStop = false;
let launchPhase = "binding";
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(name, () => { requestedStop = true; abort(); });

function child(args, stdio) {
  const process = spawn(codex, args, { cwd: workspace, stdio: peerChildStdio(stdio, selection), env: childEnv });
  const result = new Promise(resolve => {
    process.once("error", () => resolve(1));
    process.once("exit", code => resolve(code ?? 1));
  });
  return { process, result };
}

async function stop(child) {
  if (!child || child.process.exitCode !== null || child.process.signalCode !== null) return;
  child.process.kill("SIGTERM");
  const timer = setTimeout(() => child.process.kill("SIGKILL"), 3000);
  try { await child.result; } finally { clearTimeout(timer); }
}

function send(target, data, binary = false) {
  return new Promise((resolve, reject) => {
    if (target.readyState !== WebSocket.OPEN || target.bufferedAmount > 8 * 1024 * 1024) {
      reject(new Error("Codex private relay is unavailable"));
      return;
    }
    target.send(data, { binary }, error => error ? reject(error) : resolve());
  });
}

function relayFrame(observer, direction, data, binary) {
  if (binary || data.length > 1024 * 1024) {
    observer.disconnect();
    // The TUI still owns normal traffic. Only the idle watcher loses authority.
    return direction === "tui" || !data.includes("ci-agent-census-");
  }
  try {
    const frame = JSON.parse(data.toString("utf8"));
    return direction === "tui" ? observer.tuiFrame(frame) : observer.nativeFrame(frame);
  } catch {
    observer.disconnect();
    return false;
  }
}

async function openPeer(frontPath, native, observer, startup) {
  const server = createServer((_request, reply) => reply.writeHead(403).end());
  const front = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
  let peer;
  server.on("error", abort);
  server.on("upgrade", (request, socket, head) => {
    if (peer || request.url !== "/rpc") {
      socket.destroy();
      return;
    }
    front.handleUpgrade(request, socket, head, accepted => {
      peer = accepted;
      try { unlinkSync(frontPath); }
      catch (error) { if (error.code !== "ENOENT") { abort(); return; } }
      server.close();
      accepted.on("error", abort).on("close", () => observer.disconnect());
      accepted.on("message", (data, binary) => {
        if (relayFrame(observer, "tui", data, binary)) void send(native, data, binary).catch(abort);
      });
      native.on("message", (data, binary) => {
        if (relayFrame(observer, "native", data, binary)) void send(accepted, data, binary).catch(abort);
      });
    });
  });
  await once(server.listen(frontPath), "listening", { signal: startup });
  return () => { peer?.terminate(); front.close(); server.close(); };
}

function ownActivity(observer) {
  const pipe = createReadStream(null, { fd: inwardFd });
  const requests = createInterface({ input: pipe });
  let pending = false;
  pipe.on("error", abort);
  requests.on("line", async line => {
    const id = Number(line);
    if (pending || !/^\d{1,12}$/.test(line) || !Number.isSafeInteger(id)) return;
    pending = true;
    try {
      const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(3000)]);
      const activity = await observer.snapshot(signal);
      writeSync(outwardFd, JSON.stringify({ id, ...activity, rootThreadId: observer.ownedRootThreadId() }) + "\n");
    } catch {
      abort();
    } finally {
      pending = false;
    }
  });
  return () => { requests.close(); pipe.destroy(); };
}

function modelSettings() {
  const { CI_AGENT_SUBSTRATE_MODEL_ORIGIN: origin, CI_AGENT_SUBSTRATE_MODEL: model,
    CI_AGENT_SUBSTRATE_MODEL_EFFORT: effort } = process.env;
  const url = URL.parse(origin ?? "");
  if (!url || url.protocol !== "https:" || url.origin !== origin ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model ?? "") ||
    (effort && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(effort))) throw new Error("Invalid Session model gateway");
  const provider = "ci_agent_session";
  const key = `model_providers.${provider}`;
  const settings = [
    `model_provider="${provider}"`, `model=${JSON.stringify(model)}`,
    `${key}.name="CI Agent Session"`, `${key}.base_url=${JSON.stringify(origin + "/internal/substrate/session/model/v1")}`,
    `${key}.wire_api="responses"`, `${key}.env_key="CODEX_API_KEY"`,
    `${key}.requires_openai_auth=false`, `${key}.supports_websockets=false`,
    ...(effort ? [`model_reasoning_effort=${JSON.stringify(effort)}`] : []),
  ];
  return settings.flatMap(setting => ["-c", setting]);
}

async function run(resume) {
  launchPhase = "app-server";
  const directory = await mkdtemp("/tmp/ci-agent-native-codex-");
  const startup = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(15_000)]);
  const nativePath = join(directory, "native.sock");
  const terminalPath = join(directory, "terminal.sock");
  let server, terminal, native, observer, closeFront, closeActivity, closeSelection;
  try {
    const commands = codexSessionCommands(modelSettings(), nativePath, terminalPath, resume);
    server = child(commands.server, "ignore");
    void server.result.then(abort);
    while (!(await stat(nativePath).then(entry => entry.isSocket(), () => false))) {
      await delay(50, undefined, { signal: startup });
    }
    native = new WebSocket(`ws+unix://${nativePath}:/rpc`, {
      handshakeTimeout: 5000, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false,
    });
    native.on("error", abort).on("close", abort);
    await once(native, "open", { signal: startup });
    // The native socket must never have a path during a coding-agent turn.
    await unlink(nativePath);
    launchPhase = "terminal-relay";
    observer = new CodexSessionObserver(workspace, data => send(native, data));
    closeFront = await openPeer(terminalPath, native, observer, startup);
    closeActivity = ownActivity(observer);
    if (selection) closeSelection = serveTurns(observer);
    startup.throwIfAborted();
    launchPhase = "terminal";
    terminal = child(commands.terminal, "inherit");
    const code = await Promise.race([terminal.result, once(lifecycle.signal, "abort").then(() => 1)]);
    if (!requestedStop && code !== 0) console.error("Private Codex terminal exited", code);
    return requestedStop ? 0 : code;
  } finally {
    observer?.disconnect();
    closeSelection?.();
    closeActivity?.();
    closeFront?.();
    native?.terminate();
    await Promise.all([stop(terminal), stop(server)]);
    await rm(directory, { recursive: true, force: true });
  }
}

try {
  const [resume, ...unexpected] = process.argv.slice(selection ? 3 : 2);
  if (!process.stdin.isTTY || !process.stdout.isTTY || !Number.isSafeInteger(outwardFd) || inwardFd === outwardFd ||
      !Number.isSafeInteger(inwardFd) || outwardFd < 3 || inwardFd < 3 || unexpected.length || (resume !== undefined && !uuid.test(resume))) throw new Error("Invalid Codex session binding");
  process.exitCode = await run(resume);
} catch {
  console.error("Could not run the private Codex terminal peer", launchPhase);
  process.exitCode = 1;
}
