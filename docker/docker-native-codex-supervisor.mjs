import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createReadStream, writeSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { createDockerNativeCodexObservation } from "./docker-native-codex-observation.mjs";

function launch(executable, args, options) {
  const child = spawn(executable, args, options);
  const exited = new Promise(resolve => {
    child.once("error", () => resolve(1));
    child.once("exit", code => resolve(code ?? 1));
  });
  return { child, exited };
}

async function stop(process) {
  if (!process || process.child.exitCode !== null || process.child.signalCode !== null) return;
  process.child.kill("SIGTERM");
  const force = setTimeout(() => process.child.kill("SIGKILL"), 3_000);
  force.unref();
  try { await process.exited; }
  finally { clearTimeout(force); }
}

/** Only this fixed request uses the supervisor's private ID space on the TUI's native peer. */
function readOwnedItems(native, observe, publish, fd) {
  const namespace = `ci-agent-items-${randomUUID()}-`;
  const pipe = createReadStream(null, { fd });
  const requests = createInterface({ input: pipe });
  let pending;
  function finish(rows) {
    if (!pending) return;
    const { id, turn, timer } = pending;
    pending = undefined;
    clearTimeout(timer);
    try {
      if (observe.completedTurn(turn.turnId) === turn && Array.isArray(rows)) {
        publish({ type: "codexTurnItems", id, threadId: turn.threadId, turnId: turn.turnId, items: rows });
      } else publish({ type: "codexTurnItems", id });
    } catch { /* The host waits only for a bounded receipt. */ }
  }
  pipe.on("error", () => finish());
  requests.on("error", () => finish());
  requests.on("line", line => {
    if (pending || line.length > 256 || native.readyState !== WebSocket.OPEN) return;
    try {
      const { id, turnId } = JSON.parse(line);
      if (!Number.isSafeInteger(id) || id <= 0 || typeof turnId !== "string") return;
      const turn = observe.completedTurn(turnId);
      if (!turn) { publish({ type: "codexTurnItems", id }); return; }
      const rpcId = namespace + id;
      const timer = setTimeout(finish, 4_000);
      pending = { id, rpcId, timer, turn };
      native.send(JSON.stringify({ id: rpcId, method: "thread/items/read",
        params: { threadId: turn.threadId, turnId, itemIds: turn.items.map(item => item.id) } }), error => {
        if (error && pending?.rpcId === rpcId) finish();
      });
    } catch { finish(); }
  });
  return {
    intercept(data) {
      if (!data.includes(namespace)) return false;
      // The owned response never passes through to the foreground TUI, even if late or oversized.
      if (data.length <= 60 * 1024) {
        try {
          const frame = JSON.parse(data.toString());
          if (pending && frame.id === pending.rpcId) finish(frame.error ? undefined : frame.result?.data);
        } catch { /* A malformed response cannot satisfy the owned read. */ }
      }
      return true;
    },
    cancel: () => finish(),
    close() { finish(); requests.close(); pipe.destroy(); },
  };
}

async function run(executable, overrides, workspace, terminalArgs, receiptFd, requestFd) {
  const directory = await mkdtemp("/tmp/ci-agent-docker-codex-");
  const nativePath = join(directory, "native.sock");
  const terminalPath = join(directory, "terminal.sock");
  const lifecycle = new AbortController();
  const onExit = () => lifecycle.abort();
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.on(signal, onExit);
  const front = createServer((_request, response) => response.writeHead(403).end());
  const listener = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });
  let server, terminal, native, client, disconnected, ownedItems;
  const publish = record => writeSync(receiptFd, `${JSON.stringify(record)}\n`);
  try {
    const startup = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(15_000)]);
    const settings = [...overrides, 'approval_policy="never"', 'sandbox_mode="danger-full-access"'].flatMap(value => ["-c", value]);
    const serverEnv = { ...process.env };
    delete serverEnv.CI_AGENT_DOCKER_PEER_CONTROL_FD;
    delete serverEnv.CI_AGENT_DOCKER_PEER_REQUEST_FD;
    server = launch(executable, [...settings, "app-server", "--listen", `unix://${nativePath}`],
      { cwd: workspace, env: serverEnv, detached: true, stdio: "ignore" });
    void server.exited.then(onExit);
    while (!(await stat(nativePath).then(entry => entry.isSocket(), () => false))) {
      await delay(50, undefined, { signal: startup });
    }
    native = new WebSocket(`ws+unix://${nativePath}:/rpc`,
      { maxPayload: 16 * 1024 * 1024, handshakeTimeout: 5_000, perMessageDeflate: false });
    native.on("error", onExit).on("close", onExit);
    await once(native, "open", { signal: startup });
    const observe = createDockerNativeCodexObservation(workspace, receipt => {
      try { publish({ type: "codexCompletedTurn", ...receipt }); }
      catch { observe.invalidate(); }
    }, requestFd === undefined ? undefined : () => {
      ownedItems?.cancel();
      try { publish({ type: "codexTurnSelectionReset" }); }
      catch { /* The request pipe cannot restore lost transport. */ }
    });
    if (requestFd !== undefined) ownedItems = readOwnedItems(native, observe, publish, requestFd);
    const forward = (target, inspect) => (data, binary) => {
      if (target.readyState !== WebSocket.OPEN) return;
      if (binary || data.length > 128 * 1024) observe.invalidate();
      else {
        try { inspect(JSON.parse(data.toString())); }
        catch { observe.invalidate(); }
      }
      target.send(data, { binary }, error => { if (error) onExit(); });
    };
    front.on("error", onExit);
    front.on("upgrade", (request, socket, head) => {
      if (client || request.url !== "/rpc") { socket.destroy(); return; }
      listener.handleUpgrade(request, socket, head, accepted => {
        client = accepted;
        front.close();
        client.on("error", onExit).once("close", () => {
          observe.invalidate();
          // A stock /exit closes its socket before its process reports exit.
          disconnected = setTimeout(onExit, 3_000);
          disconnected.unref();
        });
        client.on("message", forward(native, observe.request));
        const toTerminal = forward(client, observe.server);
        native.on("message", (data, binary) => {
          if (!ownedItems?.intercept(data)) toTerminal(data, binary);
        });
      });
    });
    await once(front.listen(terminalPath), "listening", { signal: startup });
    startup.throwIfAborted();
    terminal = launch(executable, ["--remote", `unix://${terminalPath}`, ...terminalArgs],
      { cwd: workspace, env: serverEnv, stdio: "inherit" });
    const closed = once(lifecycle.signal, "abort").then(() => 1);
    return await Promise.race([terminal.exited, closed]);
  } finally {
    ownedItems?.close();
    client?.terminate();
    native?.terminate();
    front.close();
    listener.close();
    await stop(terminal);
    await stop(server);
    clearTimeout(disconnected);
    if (terminal?.child.pid && server?.child.pid && (server.child.exitCode !== null || server.child.signalCode !== null)) {
      try { publish({ type: "codexPeerStopped", terminalExitCode: terminal.child.exitCode }); }
      catch { /* The terminal may have disconnected from the receipt stream. */ }
    }
    await rm(directory, { recursive: true, force: true });
    for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.removeListener(signal, onExit);
  }
}

try {
  const [executable, yolo, ...args] = process.argv.slice(2);
  const receiptFd = Number(process.env.CI_AGENT_DOCKER_PEER_CONTROL_FD);
  // The normal launcher owns the resume selection. Only move the server's
  // existing policy and per-launch -c overrides out of its foreground argv.
  const overrides = [];
  let offset = 0;
  while (args[offset] === "-c" && args[offset + 1]) {
    overrides.push(args[offset + 1]);
    offset += 2;
  }
  const terminalArgs = args.slice(offset);
  const workspace = terminalArgs.at(-1);
  if (executable !== "/usr/local/bin/codex" || yolo !== "--yolo" || terminalArgs[0] !== "resume" ||
      terminalArgs.at(-2) !== "-C" ||
      !workspace?.startsWith("/") || !Number.isSafeInteger(receiptFd) || receiptFd < 3) throw new Error("Invalid native peer launch");
  const requestFd = process.env.CI_AGENT_DOCKER_PEER_REQUEST_FD;
  if (requestFd !== undefined && (!Number.isSafeInteger(Number(requestFd)) || Number(requestFd) < 3 || Number(requestFd) === receiptFd)) {
    throw new Error("Invalid native peer request stream");
  }
  process.exitCode = await run(executable, overrides, workspace, terminalArgs, receiptFd, requestFd === undefined ? undefined : Number(requestFd));
} catch {
  process.stderr.write("Docker Codex owned native peer was unavailable\n");
  process.exitCode = 1;
}
