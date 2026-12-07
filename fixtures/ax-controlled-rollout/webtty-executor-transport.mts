import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { AxTaskRef } from "../../packages/runner/src/ax/client.ts";
import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import { startScopedWebttyProxy } from "./webtty-session-protocol.mts";

const { Terminal } = createRequire(import.meta.url)("@xterm/headless") as typeof import("@xterm/headless");

type Guest = Pick<AxGuestClient, "startProcess" | "followProcess" | "writeProcessInput" | "stopProcess">;

// The fixture only relays between two private loopback sockets. No Guest
// receives a cluster route or an address supplied by a repository.
const socketRelay = String.raw`
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const side = process.argv[1];
const input = createInterface({ input: process.stdin });
input.pause();
function attach(socket) {
  socket.on("data", chunk => process.stdout.write("data " + chunk.toString("base64") + "\n"));
  socket.on("end", () => process.stdout.write("end\n"));
  socket.on("error", () => { process.exitCode = 1; input.close(); });
  input.on("line", line => {
    if (line === "end") socket.end();
    else if (line.startsWith("data ")) socket.write(Buffer.from(line.slice(5), "base64"));
    else socket.destroy(new Error("invalid relay frame"));
  });
  input.once("close", () => socket.destroy());
  input.resume();
}

if (side === "listener") {
  const listener = createServer(socket => { listener.close(); attach(socket); });
  input.once("close", () => listener.close());
  listener.listen(0, "127.0.0.1", () => process.stdout.write("ready " + listener.address().port + "\n"));
} else if (side === "app-client") {
  const socket = connect(49219, "127.0.0.1");
  socket.once("connect", () => {
    process.stdout.write("ready connected\n");
    attach(socket);
  });
  socket.once("error", () => { process.exitCode = 1; input.close(); });
} else {
  const cwd = mkdtempSync("/tmp/ax-workspace-relay-");
  writeFileSync(cwd + "/executor-proof", "FIXTURE_COMMAND_RAN_IN_WORKSPACE", { mode: 0o600 });
  const { executables } = JSON.parse(readFileSync("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
  const port = 49218;
  const child = spawn(executables.codex.path, ["exec-server", "--listen", "ws://127.0.0.1:" + port], {
    cwd, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: cwd, CODEX_HOME: cwd }, stdio: "ignore",
  });
  const closed = new Promise(resolve => child.once("close", resolve));
  child.once("error", () => { process.exitCode = 1; input.close(); });
  const stop = () => child.kill("SIGTERM");
  process.on("SIGTERM", stop);
  input.once("close", stop);
  try {
    const deadline = performance.now() + 5000;
    let socket;
    while (!socket && child.exitCode === null && performance.now() < deadline) {
      const candidate = connect(port, "127.0.0.1");
      socket = await new Promise(resolve => {
        candidate.once("connect", () => resolve(candidate));
        candidate.once("error", () => { candidate.destroy(); resolve(undefined); });
      });
      if (!socket) await sleep(80);
    }
    if (!socket) throw new Error("fixture executor loopback was unavailable");
    process.stdout.write("ready " + cwd + "\n");
    attach(socket);
    await closed;
  } finally {
    input.close();
    process.off("SIGTERM", stop);
    stop();
    await closed;
    rmSync(cwd, { recursive: true, force: true });
  }
}
`;

const appServerClient = String.raw`
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [port, executorCwd] = process.argv.slice(1);
const callId = "fixture_distinct_guest";
const marker = "FIXTURE_COMMAND_RAN_IN_WORKSPACE";
const modelName = "gpt-5.4";
let toolResultReceived = false;
let toolOutputConfirmed = false;
let toolFailure = null;
const modelServer = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/responses") {
    response.writeHead(404).end();
    return;
  }
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 1024 * 1024) { response.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const followUp = body.input?.some(item =>
      item.role === "user" && JSON.stringify(item.content ?? []).includes("Verify the scoped terminal follow-up"));
    const output = !followUp && body.input?.find(item => item.type === "function_call_output" && item.call_id === callId);
    const reply = followUp ? "FIXTURE_SCOPED_FOLLOWUP_OK" : "FIXTURE_VERIFIED_WORKSPACE";
    const replying = Boolean(followUp || output);
    if (output) {
      toolResultReceived = true;
      const text = JSON.stringify(output.output);
      toolOutputConfirmed = text.includes(marker);
      if (!toolOutputConfirmed) {
        toolFailure = /sandbox|namespace|bubblewrap/i.test(text) ? "sandbox"
          : /not found|no such file/i.test(text) ? "missing-file"
          : /permission denied|not permitted/i.test(text) ? "permission"
          : /approval|reject/i.test(text) ? "approval" : "other";
      }
    }
    const item = replying ? {
      id: followUp ? "msg_fixture_followup" : "msg_fixture_workspace", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: reply, annotations: [] }],
    } : {
      id: "fc_fixture_workspace", type: "function_call", name: "exec_command", call_id: callId, status: "completed",
      arguments: JSON.stringify({
        cmd: "/bin/cat " + executorCwd + "/executor-proof",
        workdir: executorCwd,
      }),
    };
    const envelope = { id: followUp ? "fixture-followup" : output ? "fixture-final" : "fixture-command", object: "response", model: modelName,
      status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
    const events = [
      { type: "response.created", response: { ...envelope, output: [] } },
      { type: "response.output_item.added", output_index: 0,
        item: { ...item, ...(replying ? { content: [] } : { arguments: "" }), status: "in_progress" } },
      ...(replying ? [
        { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0,
          part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: reply },
        { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: reply },
      ] : [
        { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
        { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments },
      ]),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: envelope },
    ];
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""));
  } catch {
    response.writeHead(400).end();
  }
});
await new Promise((resolve, reject) => {
  modelServer.once("error", reject);
  modelServer.listen(0, "127.0.0.1", resolve);
});
const modelBase = "http://127.0.0.1:" + modelServer.address().port + "/v1";
const { executables } = JSON.parse(readFileSync("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
const child = spawn(executables.codex.path, ["app-server", "--listen", "ws://127.0.0.1:49219", "--disable", "multi_agent",
  "--disable", "plugins", "--disable", "remote_plugin", "--disable", "apps",
  "-c", "cli_auth_credentials_store=file", "-c", "check_for_update_on_startup=false",
  "-c", 'model_provider="fixture"',
  "-c", 'model_providers.fixture.name="Fixture"', "-c", 'model_providers.fixture.base_url="' + modelBase + '"',
  "-c", 'model_providers.fixture.wire_api="responses"', "-c", 'model_providers.fixture.env_key="CODEX_API_KEY"'], {
  cwd: "/workspace", env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/workspace", CODEX_API_KEY: "fixture",
    CODEX_EXEC_SERVER_URL: "ws://127.0.0.1:" + port },
  stdio: "ignore",
});
const closed = new Promise(resolve => child.once("close", resolve));
let client, timeout, resumableThreadId;
let persistedReply = false;
try {
  const deadline = performance.now() + 5000;
  while (!client && child.exitCode === null && performance.now() < deadline) {
    const candidate = new WebSocket("ws://127.0.0.1:49219");
    const connected = await new Promise(resolve => {
      candidate.addEventListener("open", () => resolve(true), { once: true });
      candidate.addEventListener("error", () => resolve(false), { once: true });
    });
    if (connected) client = candidate;
    else await sleep(80);
  }
  if (!client) throw new Error("fixture app-server did not open its loopback listener");
  let reachedExecutor = false;
  const completedTurn = await new Promise(resolve => {
    timeout = setTimeout(() => resolve(false), 28_000);
    child.once("error", () => resolve(false));
    child.once("close", () => resolve(false));
    client.addEventListener("close", () => resolve(false), { once: true });
    const send = frame => client.send(JSON.stringify(frame));
    client.addEventListener("message", event => {
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (frame.id === 1 && frame.result) {
        send({ method: "initialized" });
        send({ id: 2, method: "environment/info", params: { environmentId: "remote" } });
      }
      if (frame.id === 2) {
        reachedExecutor = frame.result?.cwd === pathToFileURL(executorCwd).href;
        if (!reachedExecutor) { resolve(false); return; }
        send({ id: 3, method: "thread/start", params: { cwd: executorCwd, model: modelName, modelProvider: "fixture",
          approvalPolicy: "never", sandbox: "danger-full-access",
          environments: [{ environmentId: "remote", cwd: executorCwd }] } });
      }
      if (frame.id === 3) {
        resumableThreadId = frame.result?.thread?.id;
        if (!resumableThreadId) { resolve(false); return; }
        send({ id: 4, method: "turn/start", params: { threadId: resumableThreadId,
          input: [{ type: "text", text: "Verify the isolated workspace.", text_elements: [] }] } });
      }
      if (frame.id === 4 && frame.error) resolve(false);
      if (frame.method === "turn/completed" && frame.params?.threadId === resumableThreadId) {
        if (frame.params?.turn?.status !== "completed") { resolve(false); return; }
        send({ id: 5, method: "thread/read", params: { threadId: resumableThreadId, includeTurns: true } });
      }
      if (frame.id === 5) {
        const thread = frame.result?.thread;
        persistedReply = thread?.id === resumableThreadId && thread.turns?.some(turn =>
          turn.status === "completed" && turn.items?.some(item =>
            item.type === "agentMessage" && item.text?.includes("FIXTURE_VERIFIED_WORKSPACE"))) === true;
        resolve(persistedReply);
      }
    });
    send({ id: 1, method: "initialize",
      params: { clientInfo: { name: "ax-boundary-fixture", version: "1" }, capabilities: { experimentalApi: true } } });
  });
  console.log(JSON.stringify({ reachedExecutor, completedTurn, toolResultReceived, toolOutputConfirmed, toolFailure, persistedReply }));
  if (completedTurn && toolOutputConfirmed && /^[a-f0-9-]{36}$/.test(resumableThreadId ?? "")) {
    const input = createInterface({ input: process.stdin });
    const finish = Promise.race([once(input, "line"), once(input, "close"), closed]);
    console.log("ready " + resumableThreadId);
    await finish;
    input.close();
  }
} finally {
  clearTimeout(timeout);
  client?.close();
  child.kill("SIGKILL");
  await closed;
  modelServer.closeAllConnections();
  await new Promise(resolve => modelServer.close(resolve));
}
`;

// The actual remote CLI runs under a blank home in the workspace Guest.
const deniedTerminalOperations = String.raw`
const socket = new WebSocket("ws://127.0.0.1:" + process.argv[1]);
const replies = new Map();
try {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("fixture authorization response timed out")), 5000);
    const finish = (error) => { clearTimeout(timeout); if (error) reject(error); else resolve(); };
    socket.addEventListener("error", () => finish(new Error("fixture authorization socket failed")), { once: true });
    socket.addEventListener("close", () => finish(new Error("fixture authorization socket closed")), { once: true });
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "account/logout" }));
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread/read",
        params: { threadId: "00000000-0000-4000-8000-000000000001" } }));
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "config/read",
        params: { cwd: "/other-fixture-workspace", includeLayers: true } }));
    }, { once: true });
    socket.addEventListener("message", event => {
      const frame = JSON.parse(event.data);
      if (frame.id !== 1 && frame.id !== 2 && frame.id !== 3) return;
      replies.set(frame.id, frame.error?.code === -32601 && frame.result === undefined);
      if (replies.size === 3) finish();
    });
  });
  console.log(JSON.stringify({ accountDenied: replies.get(1), otherThreadDenied: replies.get(2), otherWorkspaceDenied: replies.get(3) }));
} finally {
  socket.close();
}
`;

const remoteTerminal = String.raw`
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

const [port, threadId, cwd] = process.argv.slice(1);
const home = mkdtempSync("/tmp/ax-remote-terminal-");
const codexHome = home + "/.codex";
mkdirSync(codexHome, { mode: 0o700 });
const { executables } = JSON.parse(readFileSync("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const command = [executables.codex.path, "--remote", "ws://127.0.0.1:" + port, "--no-alt-screen",
  "resume", threadId, "--include-non-interactive", "-C", cwd].map(quote).join(" ");
const child = spawn("script", ["-qefc", "stty cols 120 rows 40; exec " + command, "/dev/null"], {
  cwd, stdio: ["pipe", "pipe", "ignore"],
  env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, CODEX_HOME: codexHome, TERM: "xterm-256color" },
});
let rendered = false;
let followUpRendered = false;
let output = "";
let trustSelected = false;
const timer = setTimeout(() => child.kill("SIGTERM"), 20_000);
try {
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
    child.stdout.on("data", chunk => {
      output = (output + chunk).slice(-65536);
      const screen = stripVTControlCharacters(output);
      if (!trustSelected && screen.includes("Trust this folder?") && screen.includes("Trust and continue")) {
        trustSelected = true;
        child.stdin.write("1");
        const enter = setTimeout(() => {
          if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write("\r");
        }, 125);
        enter.unref();
      }
      if (!rendered && screen.includes("FIXTURE_VERIFIED_WORKSPACE") && screen.includes("Ask Codex to do anything")) {
        rendered = true;
        child.stdin.write("Verify the scoped terminal follow-up");
        const submit = setTimeout(() => {
          if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write("\r");
        }, 125);
        submit.unref();
      }
      if (!followUpRendered && screen.includes("FIXTURE_SCOPED_FOLLOWUP_OK")) {
        followUpRendered = true;
        child.stdin.write("\x03");
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGTERM"), 500);
        stop.unref();
      }
    });
  });
  const screen = stripVTControlCharacters(output);
  console.log(JSON.stringify({
    transcript: Buffer.from(output).toString("base64"),
    rendered, followUpRendered, trustSelected, hadScreenOutput: screen.trim().length > 0,
    composer: screen.includes("Ask Codex to do anything"),
    resumeUnavailable: /no (matching |saved )?(thread|session|rollout)|failed to resume/i.test(screen),
    connectionError: /failed to connect|connection refused|handshake failed/i.test(screen),
    exitCode: child.exitCode,
  }));
} finally {
  clearTimeout(timer);
  child.kill("SIGTERM");
  rmSync(home, { recursive: true, force: true });
}
`;

type TerminalRpcFrame = {
  id?: string | number;
  method?: string;
  params?: { threadId?: unknown };
  result?: unknown;
  error?: { code?: number };
};

// Observe only synthetic protocol milestones; never retain or log request payloads.
function observeTerminalRpc(threadId: string) {
  const { Receiver } = createRequire(import.meta.url)("ws");
  const methods = ["initialize", "initialized", "account/read", "thread/start", "thread/read",
    "thread/resume", "thread/turns/list", "thread/items/list"];
  const requests = Object.fromEntries(methods.map(method => [method, 0]));
  let initializeId: string | number | undefined;
  let initializeReply: "missing" | "result" | "error" = "missing";
  let initializeErrorCode: number | undefined;
  let accountId: string | number | undefined;
  let accountRequiresOpenAiAuth: boolean | undefined;
  let matchedResume = false;

  function observeDirection(isServer: boolean, onMessage: (frame: TerminalRpcFrame) => void) {
    const frames = new Receiver({ isServer, maxPayload: 128 * 1024 });
    let header = Buffer.alloc(0);
    let handshake = false;
    let parseFailed = false;
    frames.on("error", () => { parseFailed = true; });
    frames.on("message", (bytes: Buffer) => {
      try {
        onMessage(JSON.parse(bytes.toString()));
      } catch {
        parseFailed = true;
      }
    });
    return {
      observe(chunk: Buffer) {
        if (parseFailed) return;
        if (handshake) {
          frames.write(chunk);
          return;
        }
        header = Buffer.concat([header, chunk]);
        const end = header.indexOf("\r\n\r\n");
        if (end < 0) {
          if (header.length > 8192) parseFailed = true;
          return;
        }
        handshake = true;
        frames.write(header.subarray(end + 4));
        header = Buffer.alloc(0);
      },
      status: () => ({ handshake, parseFailed }),
    };
  }

  const client = observeDirection(true, frame => {
    if (!frame.method || !methods.includes(frame.method)) return;
    requests[frame.method] += 1;
    if (frame.method === "initialize") initializeId = frame.id;
    if (frame.method === "account/read") accountId = frame.id;
    if (frame.method === "thread/resume" && frame.params?.threadId === threadId) matchedResume = true;
  });
  const server = observeDirection(false, frame => {
    if (accountId !== undefined && frame.id === accountId) {
      const requiresAuth = (frame.result as { requiresOpenaiAuth?: unknown } | null)?.requiresOpenaiAuth;
      if (typeof requiresAuth === "boolean") accountRequiresOpenAiAuth = requiresAuth;
    }
    if (initializeId !== undefined && frame.id === initializeId) {
      if (frame.error) {
        initializeReply = "error";
        if (Number.isInteger(frame.error.code)) initializeErrorCode = frame.error.code;
      } else if (frame.result) initializeReply = "result";
    }
  });
  return { client, server, receipt: () => ({
    client: client.status(), server: server.status(), initializeReply, initializeErrorCode,
    accountRequiresOpenAiAuth, matchedResume, requests,
  }) };
}

export async function verifyNativeExecutorTransport(guest: Guest, credential: AxTaskRef, workspace: AxTaskRef) {
  assert.equal(credential.atespace, "ax-controlled-rollout");
  assert.equal(workspace.atespace, credential.atespace);
  assert.notEqual(workspace.name, credential.name);
  const signal = AbortSignal.timeout(85_000);
  const start = (ref: AxTaskRef, side: string) => guest.startProcess(ref, {
    command: ["/usr/local/bin/node", "--input-type=module", "-e", socketRelay, side],
    cwd: "/workspace", stdin: true, timeoutMs: 85_000,
  }, signal);
  const sender = await start(credential, "listener");
  try {
    const receiver = await start(workspace, "executor");
    try {
      const connect = (source: AxTaskRef, sourceId: string, target: AxTaskRef, targetId: string,
        observe?: (chunk: Buffer) => void) => {
        const output = new PassThrough();
        const lines = createInterface({ input: output });
        const iterator = lines[Symbol.asyncIterator]();
        let received = 0;
        const followed = guest.followProcess(source, sourceId, {
          timeoutMs: 85_000, signal,
          onOutput(stream, chunk) {
            if (stream !== "stdout") return;
            received += chunk.length;
            if (received > 512 * 1024) throw new Error("too many fixture relay bytes");
            output.write(chunk);
          },
        });
        void followed.then(() => output.end(), () => output.end());
        const first = iterator.next();
        return { first, async transfer(write = (line: string) => guest.writeProcessInput(target, targetId, line + "\n", { signal })) {
          for (;;) {
            const line = await iterator.next();
            if (line.done) return;
            assert.match(line.value, /^(?:data [A-Za-z0-9+/=]+|end)$/);
            if (observe && line.value.startsWith("data ")) observe(Buffer.from(line.value.slice(5), "base64"));
            await write(line.value);
          }
        } };
      };
      const fromCredential = connect(credential, sender.processId, workspace, receiver.processId);
      const fromExecutor = connect(workspace, receiver.processId, credential, sender.processId);
      const [listener, executor] = await Promise.all([fromCredential.first, fromExecutor.first]);
      assert(!listener.done && !executor.done, "fixture relay exited before readiness");
      assert.match(listener.value, /^ready [0-9]{1,5}$/);
      assert.match(executor.value, /^ready \/tmp\/ax-workspace-relay-[A-Za-z0-9]+$/);
      void Promise.all([fromCredential.transfer(), fromExecutor.transfer()]).catch(() => undefined);
      const probe = await guest.startProcess(credential, {
        command: ["/usr/local/bin/node", "--input-type=module", "-e", appServerClient,
          listener.value.slice(6), executor.value.slice(6)],
        cwd: "/workspace", stdin: true, timeoutMs: 75_000,
      }, signal);
      try {
        const output = new PassThrough();
        const lines = createInterface({ input: output })[Symbol.asyncIterator]();
        const completion = guest.followProcess(credential, probe.processId, {
          timeoutMs: 80_000, signal, onOutput(name, chunk) { if (name === "stdout") output.write(chunk); },
        });
        void completion.then(() => output.end(), () => output.end());
        const proof = await lines.next();
        assert(!proof.done, "fixture app-server exited before its model receipt");
        assert.deepEqual(JSON.parse(proof.value), {
          reachedExecutor: true, completedTurn: true, toolResultReceived: true, toolOutputConfirmed: true, toolFailure: null, persistedReply: true,
        });
        console.log("WebTTY distinct Guest transport: native model turn received the proof read by a tool in the workspace Guest");
        const ready = await lines.next();
        assert(!ready.done, "fixture app-server did not expose a resumable thread");
        assert.match(ready.value, /^ready [a-f0-9-]{36}$/);

        const threadId = ready.value.slice(6);
        async function withScopedTransport(exercise: (
          port: string, rpc: ReturnType<typeof observeTerminalRpc>,
          proxy: Awaited<ReturnType<typeof startScopedWebttyProxy>>, traffic: Promise<void[]>,
        ) => Promise<void>) {
          const terminalRelay = await start(workspace, "listener");
          try {
            const appRelay = await start(credential, "app-client");
            try {
              const rpc = observeTerminalRpc(threadId);
              const fromTerminal = connect(workspace, terminalRelay.processId, credential, appRelay.processId, rpc.client.observe);
              const fromApp = connect(credential, appRelay.processId, workspace, terminalRelay.processId);
              const [terminalListener, appConnector] = await Promise.all([fromTerminal.first, fromApp.first]);
              assert(!terminalListener.done && !appConnector.done, "fixture terminal relay exited before readiness");
              assert.match(terminalListener.value, /^ready [0-9]{1,5}$/);
              assert.equal(appConnector.value, "ready connected");
              const proxy = await startScopedWebttyProxy(threadId, executor.value.slice(6));
              try {
                const writeSocket = async (socket: import("node:net").Socket, line: string) => {
                  if (line === "end") { socket.end(); return; }
                  await new Promise<void>((resolve, reject) => socket.write(Buffer.from(line.slice(5), "base64"),
                    error => error ? reject(error) : resolve()));
                };
                const toGuest = async (socket: import("node:net").Socket, ref: AxTaskRef, id: string, observe?: (chunk: Buffer) => void) => {
                  for await (const chunk of socket) {
                    const bytes = Buffer.from(chunk);
                    observe?.(bytes);
                    await guest.writeProcessInput(ref, id, "data " + bytes.toString("base64") + "\n", { signal });
                  }
                  await guest.writeProcessInput(ref, id, "end\n", { signal });
                };
                const traffic = Promise.all([
                  fromTerminal.transfer(line => writeSocket(proxy.workspace, line)),
                  toGuest(proxy.workspace, workspace, terminalRelay.processId, rpc.server.observe),
                  proxy.credential.then(socket => fromApp.transfer(line => writeSocket(socket, line))),
                  proxy.credential.then(socket => toGuest(socket, credential, appRelay.processId)),
                ]);
                void traffic.catch(() => undefined);
                await exercise(terminalListener.value.slice(6), rpc, proxy, traffic);
              } finally {
                proxy.close();
              }
            } finally {
              await guest.stopProcess(credential, appRelay.processId);
            }
          } finally {
            await guest.stopProcess(workspace, terminalRelay.processId);
          }
        }

        await withScopedTransport(async (port, _rpc, proxy) => {
          const check = await guest.startProcess(workspace, {
            command: ["/usr/local/bin/node", "--input-type=module", "-e", deniedTerminalOperations, port],
            cwd: "/workspace", timeoutMs: 10_000,
          }, signal);
          const chunks: Buffer[] = [];
          const result = await guest.followProcess(workspace, check.processId, {
            timeoutMs: 12_000, signal, onOutput(name, chunk) { if (name === "stdout") chunks.push(chunk); },
          });
          assert.equal(result.process.exitCode, 0);
          assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { accountDenied: true, otherThreadDenied: true, otherWorkspaceDenied: true });
          assert.deepEqual(proxy.receipt(), { forwarded: {}, denied: ["operation", "thread-scope", "workspace-scope"], localConfigReads: 0, localRequirementsReads: 0 });
          console.log("WebTTY scoped authorization: denied three forbidden operations over the workspace socket");
        });

        await withScopedTransport(async (port, rpc, proxy, traffic) => {
          const terminal = await guest.startProcess(workspace, {
            command: ["/usr/local/bin/node", "--input-type=module", "-e", remoteTerminal,
              port, threadId, executor.value.slice(6)],
            cwd: "/workspace", timeoutMs: 25_000,
          }, signal);
          const chunks: Buffer[] = [];
          const finished = guest.followProcess(workspace, terminal.processId, {
            timeoutMs: 28_000, signal, onOutput(name, chunk) { if (name === "stdout") chunks.push(chunk); },
          });
          // The TUI may send a final WebSocket close frame after the scoped
          // relay has already half-closed. The PTY result and exact protocol
          // receipts decide success, while unexpected transport errors still fail.
          const result = await Promise.race([finished, traffic.then(() => finished, (error: unknown) => {
            if (error && typeof error === "object" && "code" in error && error.code === "EPIPE") return finished;
            throw error;
          })]);
          console.log("WebTTY distinct Guest app-server receipt", JSON.stringify(rpc.receipt()));
          console.log("WebTTY scoped protocol receipt", JSON.stringify(proxy.receipt()));
          const { transcript, ...screen } = JSON.parse(Buffer.concat(chunks).toString());
          const emulator = new Terminal({ cols: 120, rows: 40, scrollback: 100, allowProposedApi: true });
          try {
            await new Promise<void>(resolve => emulator.write(Buffer.from(transcript, "base64"), resolve));
            const buffer = emulator.buffer.active;
            const visibleText = Array.from({ length: buffer.length },
              (_, row) => buffer.getLine(row)?.translateToString(true) ?? "").join("\n");
            const renderedInTerminal = visibleText.includes("FIXTURE_VERIFIED_WORKSPACE");
            console.log("WebTTY distinct Guest terminal receipt", JSON.stringify({ ...screen, renderedInTerminal }));
            assert.equal(renderedInTerminal, true, "The native TUI must render the earlier app-server reply");
            assert(visibleText.includes("FIXTURE_SCOPED_FOLLOWUP_OK"), "The native TUI must render the reply to follow-up input");
            assert(proxy.receipt().localConfigReads > 0, "TUI must read the generated workspace trust");
            assert.equal(proxy.receipt().forwarded["config/read"], undefined);
            assert.equal(proxy.receipt().localRequirementsReads, 1);
            assert.equal(proxy.receipt().forwarded["configRequirements/read"], undefined);
            assert.equal(proxy.receipt().forwarded["turn/start"], 1);
          } finally {
            emulator.dispose();
          }
          assert.equal(result.process.exitCode, 0);
          console.log("WebTTY distinct Guest terminal: native TUI rendered the previous and follow-up replies through the scoped connection");
        });
        await guest.writeProcessInput(credential, probe.processId, "done\n", { signal });
        assert.equal((await completion).process.exitCode, 0);
      } finally {
        await guest.stopProcess(credential, probe.processId);
      }
    } finally {
      await guest.stopProcess(workspace, receiver.processId);
    }
  } finally {
    await guest.stopProcess(credential, sender.processId);
  }
}
