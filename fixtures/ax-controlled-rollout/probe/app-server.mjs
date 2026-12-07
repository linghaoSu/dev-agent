import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createConnection, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline";
import { connect as tlsConnect } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import { startNativeWire } from "../native-wire.mjs";
import { probeSelectedTurn } from "./selected-turn.mjs";

assert(Object.values(networkInterfaces()).flat().every(address => address.internal));
const apiHost = "api.openai.com";
const proxy = "http://127.0.0.1:8080";
const pin = JSON.parse(await readFile("/opt/ci-agent/codex-controlled-image-pins.json", "utf8")).executables.codex;
assert.equal(createHash("sha256").update(await readFile(pin.path)).digest("hex"), pin.sha256);
console.log(`Pinned Codex ELF sha256=${pin.sha256}`);
const ca = await readFile("/etc/ssl/certs/ca-certificates.crt");
const syntheticKey = "fixture-native-api-key";
const diagnostic = () => fetch(`${proxy}/diagnostics`, { signal: AbortSignal.timeout(2_000) }).then(response => response.json());
const receipt = () => fetch(`${proxy}/receipt`, { signal: AbortSignal.timeout(2_000) }).then(response => response.json());
let relay;
const send = (child, message) => child.stdin.write(JSON.stringify(message) + "\n");

function tunnel() {
  return new Promise((resolve, reject) => {
    const req = request(proxy, { method: "CONNECT", path: `${apiHost}:443` });
    req.setTimeout(3_000, () => req.destroy(new Error("Fixture CONNECT timed out")));
    req.on("error", reject);
    req.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) {
        socket.destroy();
        reject(new Error("Fixture CONNECT was not accepted"));
      } else resolve(socket);
    });
    req.end();
  });
}

async function positiveCheck() {
  const socket = tlsConnect({ socket: await tunnel(), servername: apiHost, ca });
  socket.setTimeout(3_000, () => socket.destroy(new Error("Fixture TLS timed out")));
  try {
    await once(socket, "secureConnect");
    assert(socket.authorized);
    socket.write(`GET /v1/responses HTTP/1.1\r\nHost: ${apiHost}\r\nConnection: close\r\n\r\n`);
    let response = "";
    for await (const chunk of socket) {
      response += chunk.toString("ascii");
      assert(response.length < 4096);
    }
    assert(response.startsWith("HTTP/1.1 426 "));
  } finally {
    socket.destroy();
  }
  console.log("Positive CONNECT/TLS check verified the fixture CA and reached the HTTPS handler");
}

async function appServer(label, base, viaProxy, selectedTurn = false, nativeTerminal = false) {
  const home = await mkdtemp("/tmp/ax-native-app-server-");
  const codexHome = `${home}/.codex`;
  const wireBefore = await diagnostic();
  const responsesBefore = (await receipt()).responseCount;
  const observed = { initialize: false, thread: false, turn: false, completed: false, rpcError: false, marker: false };
  let child;
  let controlRelay;
  const controlConnections = new Set();
  try {
    await mkdir(codexHome, { mode: 0o700 });
    const terminalHome = `${home}/terminal-client`;
    if (nativeTerminal) {
      const terminalCodexHome = `${terminalHome}/.codex`;
      await mkdir(terminalCodexHome, { mode: 0o700, recursive: true });
      // This brand-new fixture workspace contains no checkout or user files.
      const config = `[projects.${JSON.stringify(home)}]\ntrust_level = "trusted"\n`;
      await writeFile(`${codexHome}/config.toml`, config, { mode: 0o600 });
      await writeFile(`${terminalCodexHome}/config.toml`, config, { mode: 0o600 });
    }
    await writeFile(`${codexHome}/auth.json`, JSON.stringify({ OPENAI_API_KEY: syntheticKey }), { mode: 0o600 });
    const env = { HOME: home, CODEX_HOME: codexHome, PATH: "/usr/local/bin:/usr/bin:/bin",
      OPENAI_BASE_URL: base, SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt", CODEX_API_KEY: syntheticKey,
      ...(viaProxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
        http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1" } : {}),
    };
    const version = execFileSync(pin.path, ["--version"], { env, cwd: home, timeout: 5_000 }).toString().trim();
    assert(/^codex-cli [0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.]+)?$/.test(version));
    console.log(`${label}: ${version}`);
    const socketPath = `${home}/native.sock`;
    const transport = selectedTurn ? ["--listen", `unix://${socketPath}`] : ["--stdio"];
    const args = ["app-server", ...transport, "--disable", "multi_agent", "--disable", "plugins",
      "--disable", "remote_plugin", "--disable", "apps", "-c", "cli_auth_credentials_store=file", "-c", "check_for_update_on_startup=false"];
    const provider = viaProxy ? "openai" : "fixture";
    if (!viaProxy) args.push("-c", 'model_providers.fixture.name="Fixture"',
      "-c", `model_providers.fixture.base_url="${base}"`, "-c", 'model_providers.fixture.wire_api="responses"',
      "-c", 'model_providers.fixture.env_key="CODEX_API_KEY"');
    child = spawn(pin.path, args, { env, cwd: home, stdio: ["pipe", "pipe", "ignore"], signal: AbortSignal.timeout(selectedTurn ? 90_000 : 35_000) });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    if (selectedTurn) {
      const deadline = performance.now() + 8_000;
      let listening = false;
      do {
        listening = await stat(socketPath).then(info => info.isSocket(), error => {
          if (error.code === "ENOENT") return false;
          throw error;
        });
        if (listening) break;
        assert(child.exitCode === null, "Native app-server exited before opening its socket");
        await sleep(100);
      } while (performance.now() < deadline);
      assert(listening, "Native app-server did not open its Unix socket");
      // The only TCP listener is loopback in a networkless fixture. Relay
      // WebSocket bytes to the native Unix socket without exposing credentials.
      controlRelay = createServer(socket => {
        controlConnections.add(socket);
        const upstream = createConnection(socketPath);
        socket.on("close", () => { controlConnections.delete(socket); upstream.destroy(); });
        socket.on("error", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
        upstream.on("close", () => socket.destroy());
        socket.pipe(upstream).pipe(socket);
      });
      controlRelay.listen(0, "127.0.0.1");
      await once(controlRelay, "listening");
      await probeSelectedTurn(`ws://127.0.0.1:${controlRelay.address().port}`, {
        cwd: home, model: nativeTerminal ? "gpt-6-sol" : "gpt-5.4", modelProvider: provider, approvalPolicy: "never", sandbox: "read-only",
      }, nativeTerminal ? { binary: pin.path, socketPath, home: terminalHome } : undefined);
    } else {
      send(child, { id: 1, method: "initialize", params: { clientInfo: { name: "fixture", version: "1" },
        capabilities: { experimentalApi: false, explicitGatewayOauth: true } } });
      let threadId;
      let turnId;
      let completed;
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      for await (const line of lines) {
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.id && frame.error) { observed.rpcError = true; break; }
        if (frame.id === 1 && frame.result) {
          observed.initialize = true;
          send(child, { method: "initialized", params: {} });
          send(child, { id: 2, method: "thread/start", params: { cwd: home, model: "gpt-5.4", modelProvider: provider,
            approvalPolicy: "never", sandbox: "read-only", ephemeral: true } });
        } else if (frame.id === 2 && frame.result?.thread?.id) {
          threadId = frame.result.thread.id;
          observed.thread = true;
          send(child, { id: 3, method: "turn/start", params: { threadId,
            input: [{ type: "text", text: "Return a synthetic response", text_elements: [] }] } });
        } else if (frame.id === 3 && frame.result?.turn?.id) {
          turnId = frame.result.turn.id;
          observed.turn = true;
        } else if (frame.params?.threadId === threadId &&
            (frame.method === "item/agentMessage/delta" || frame.method === "item/completed")) {
          observed.marker ||= JSON.stringify(frame.params).includes("SYNTHETIC_CONTROLLED_RESULT");
        } else if (frame.method === "turn/completed" && frame.params?.threadId === threadId && frame.params?.turn?.id) {
          completed = frame.params.turn;
        }
        if (completed && turnId === completed.id) {
          observed.completed = completed.status === "completed";
          break;
        }
      }
      lines.close();
    }
  } finally {
    for (const socket of controlConnections) socket.destroy();
    controlRelay?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "close").catch(() => {});
    }
    await rm(home, { recursive: true, force: true });
  }
  const wire = Object.fromEntries(Object.entries(await diagnostic()).map(([key, value]) => [key, value - wireBefore[key]]));
  const responses = (await receipt()).responseCount - responsesBefore;
  if (selectedTurn) {
    console.log(`${label}: ${JSON.stringify({ wire, responses })}`);
    if (nativeTerminal) {
      assert.equal(wire.selectedTurnTuiPromptRequests, 4, "Each prompt entered in the native TUI should send one model request");
      assert.equal(wire.selectedTurnTuiModelMatches, responses, "The native TUI and follow-up must use the same model");
    } else {
      assert.equal(responses, 5, "Each synthetic turn should send one model request");
    }
    assert.equal(wire.selectedTurnRequests, 1, "The isolated continuation should send one request");
    assert.equal(wire.selectedTurnMatches, 1, "The model request must carry only the selected turn");
    assert.equal(wire.selectedTurnParentContinuations, 1, "The original thread should still carry its private turns");
    return;
  }
  console.log(`${label}: ${JSON.stringify({ observed, wire, responses })}`);
  return { success: observed.completed && observed.marker && responses === 1, wire };
}

const stop = await startNativeWire("127.0.0.1");
try {
  await positiveCheck();
  const primary = await appServer("native-proxy", `https://${apiHost}/v1`, true);
  if (!primary.success && primary.wire.connect === 0 && primary.wire.denied === 0) {
    // The explicit-provider control connects to local TLS through a transparent
    // loopback tunnel. The native process itself has no proxy configuration.
    relay = createServer(async client => {
      try {
        const upstream = await tunnel();
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
        client.on("close", () => upstream.destroy());
        client.pipe(upstream).pipe(client);
      } catch { client.destroy(); }
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    await appServer("explicit-loopback-provider-control", `https://127.0.0.1:${relay.address().port}/v1`, false);
  }
  assert(primary.success, "The native HTTP proxy turn did not complete");
  if (process.env.FIXTURE_SELECTED_TURN === "1") {
    await appServer("selected-turn", `https://${apiHost}/v1`, true, true);
  }
  if (process.env.FIXTURE_SELECTED_TURN_TUI === "1") {
    await appServer("selected-turn-native-terminal", `https://${apiHost}/v1`, true, true, true);
  }
} finally {
  relay?.close();
  stop();
}
