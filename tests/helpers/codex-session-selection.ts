import { foregroundFixture } from "./session-turn-foreground.ts";
import { randomBytes } from "node:crypto";
import { createServer as createSecureServer } from "node:https";
import { SessionActorChannel } from "../../apps/server/src/runtime/substrate/session-actor-channel.ts";
import { createSessionServer, turnSelectionEnabled } from "../../docker/substrate-session/session-ingress.mjs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "vitest";
// @ts-expect-error the ws dependency ships no type declarations in this repo.
import WebSocket from "ws";
import { CodexSessionObserver } from "../../packages/runner/src/substrate/codex-session-observer.ts";
import { responseStream } from "./codex-responses-fixture.mjs";

// Exercise the production mTLS client, native HTTP listener and live CLI
// observer together. FD3 cancellation is covered separately via the Python PTY.
async function throughIngress(observer: CodexSessionObserver, signal: AbortSignal, turnId: string) {
  const tlsDir = await mkdtemp(join(tmpdir(), "turn-tls-"));
  try {
    const keyPath = join(tlsDir, "key.pem"), crtPath = join(tlsDir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", crtPath],
    { stdio: "ignore", timeout: 5000 });
    const cert = await readFile(crtPath);
    const tls = { key: await readFile(keyPath), cert, ca: cert };
    const f = await foregroundFixture();
    const binding = { sessionId: f.owner.sessionId, actorUid: f.owner.actorUid, generation: f.bootId,
      capability: randomBytes(32).toString("base64url"), actorName: "session", atespace: "test" };
    const origin = "https://synthetic.example";
    const ingress = createSessionServer({
      ...binding, selection: turnSelectionEnabled(origin, { origin, turnSelectionVersion: 1 }),
      currentRoot: () => observer.ownedRootThreadId(),
      pty: { output: after => ({ offset: after, chunks: [], exited: false }),
        readLatestCompletedTurn: (deadline, expected) => observer.readLatestCompletedTurn(deadline, expected) },
    });
    let requests = 0;
    const router = createSecureServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
      if (req.headers["ate-target-actor"] !== "test/session") { res.writeHead(403).end(); return; }
      requests++;
      ingress.emit("request", req, res);
    });
    await once(router.listen(0, "127.0.0.1"), "listening", { signal });
    let allowed = false, checks = 0, direct = true;
    const channel = new SessionActorChannel({
      binding, endpoint: { origin: `https://127.0.0.1:${(router.address() as AddressInfo).port}`, tls },
      async authorizeTurn(deadline) { deadline.throwIfAborted(); return direct ? allowed : f.window.authorize(deadline); },
      async assertAccess(operation, deadline) {
        deadline.throwIfAborted();
        if (operation === "output") return;
        if (operation !== "turn" || !allowed) throw new Error("Unexpected Session operation");
        checks++;
      },
    });
    try {
      expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
      allowed = true;
      expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
      expect(requests).toBe(0);
      await channel.output(0, signal);
      expect(channel.supportsTurns).toBe(true);
      allowed = false;
      expect(await channel.readLatestCompletedTurn(signal)).toBeUndefined();
      allowed = true;
      expect(await channel.readLatestCompletedTurn(AbortSignal.abort())).toBeUndefined();
      expect(requests).toBe(1);
      const value = await channel.readLatestCompletedTurn(signal, turnId);
      expect({ requests, checks }).toEqual({ requests: 2, checks: 2 });
      direct = false;
      f.register(channel);
      const selection = f.attach()!;
      f.live.owner = false;
      expect(await selection.select()).toBeUndefined();
      f.live.owner = true;
      const preview = await selection.select();
      expect(preview?.preview.text === value?.preview.text).toBe(true);
      const approval = await selection.confirm(preview!.turnId);
      expect(!!approval).toBe(true);
      const scope = f.scope(approval!);
      expect(await f.attachments.bind(scope, signal)).toBe(true);
      const answer = await f.attachments.read(scope, signal);
      expect(!!answer && answer.answer === value?.preview.answer).toBe(true);
      expect(await f.attachments.read(scope, signal)).toBeUndefined();
      expect({ requests, checks }).toEqual({ requests: 5, checks: 8 });
      return value;
    } finally {
      channel.close();
      router.close();
      router.closeAllConnections();
    }
  } finally { await rm(tlsDir, { recursive: true, force: true }); }
}

export async function verifyCodexTurnSelection(cli: string) {
  const root = await mkdtemp(join(tmpdir(), "selection-"));
  const path = join(root, "native.sock");
  const signal = AbortSignal.timeout(25_000);
  const text = "synthetic session question", answer = "synthetic single answer";
  let calls = 0;
  const server = createServer((request, response) => {
    request.resume();
    if (request.url !== "/v1/responses") return response.writeHead(404).end();
    calls++;
    response.writeHead(200, { "Content-Type": "text/event-stream" }).end(responseStream(answer, "gpt-5.4"));
  });
  await once(server.listen(0, "127.0.0.1"), "listening", { signal });
  const config = ['model_provider="fixture"', 'model="gpt-5.4"', 'model_providers.fixture.name="fixture"',
    'model_providers.fixture.wire_api="responses"', 'model_providers.fixture.env_key="CODEX_API_KEY"',
    'model_providers.fixture.requires_openai_auth=false', 'model_providers.fixture.supports_websockets=false',
    `model_providers.fixture.base_url="http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"`];
  // Keep plugin Git helpers in this fixture's group, never in the test runner's group.
  const isolated = process.platform !== "win32";
  const child = spawn(cli, [...config.flatMap(value => ["-c", value]), "app-server", "--listen", "unix://" + path], {
    cwd: root, detached: isolated, stdio: "ignore", env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, CODEX_API_KEY: "fixture" },
  });
  const exited = once(child, "close");
  let socket: { send(line: string): void; terminate(): void } | undefined;
  const selections = new Set<string>();
  let oversized = false, suppressed = 0, leaked = false;
  const observer = new CodexSessionObserver(root, async line => {
    const { id, method } = JSON.parse(line);
    if (method === "thread/items/read") selections.add(id);
    socket!.send(line);
  });
  try {
    while (!(await stat(path).then(info => info.isSocket(), () => false))) {
      if (child.exitCode !== null) throw new Error("Codex app-server exited before binding");
      await delay(50, undefined, { signal });
    }
    const native = new WebSocket("ws+unix://" + path + ":/rpc", { perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
    socket = native;
    await once(native, "open", { signal });
    await unlink(path);
    type Reply = { thread: { id: string }; turn: { id: string } };
    const responses = new Map<number, (value: Reply) => void>();
    const timeout = once(signal, "abort").then((): never => { throw new Error("Session RPC timeout"); });
    let complete!: (status: string) => void;
    const completed = new Promise<string>(resolve => { complete = resolve; });
    native.on("message", (wire: Buffer, binary: boolean) => {
      const message = JSON.parse(wire.toString("utf8"));
      const selected = selections.has(message.id);
      // Preserve the real serialized response header. Increase only the
      // synthetic payload, so the client does not have to generate a huge turn.
      const frame = selected && oversized ? Buffer.concat([wire, Buffer.alloc(1024 * 1024, 32)]) : wire;
      if (!observer.relayFrame("native", frame, binary)) {
        if (selected) suppressed++;
        return;
      }
      if (selected) leaked = true;
      responses.get(message.id)?.(message.result);
      if (message.method === "turn/completed") complete(message.params.turn.status);
    });
    let id = 0;
    async function rpc(method: string, params: object) {
      const wire = JSON.stringify({ method, params, id: ++id });
      const result = new Promise<Reply>(resolve => responses.set(id, resolve));
      expect(observer.relayFrame("tui", Buffer.from(wire), false)).toBe(true);
      native.send(wire);
      const value = await Promise.race([result, timeout]);
      expect(Boolean(value), method).toBe(true);
      return value;
    }
    await rpc("initialize", { clientInfo: { name: "ci_session", version: "1" }, capabilities: { experimentalApi: true } });
    const ready = JSON.stringify({ method: "initialized" });
    observer.relayFrame("tui", Buffer.from(ready), false);
    native.send(ready);
    const { thread } = await rpc("thread/start", { cwd: root, historyMode: "paginated", sandbox: "read-only", approvalPolicy: "never" });
    expect(observer.ownedRootThreadId()).toBe(thread.id);
    const { turn } = await rpc("turn/start", { threadId: thread.id, input: [{ type: "text", text, text_elements: [] }] });
    expect(await Promise.race([completed, timeout])).toBe("completed");
    expect(selections.size).toBe(0);
    const result = await observer.readLatestCompletedTurn(signal);
    expect(result?.turnId).toBe(turn.id);
    expect(result?.preview.text === text && result.preview.answer === answer).toBe(true);
    const projected = await throughIngress(observer, signal, turn.id);
    expect(projected?.turnId === turn.id && projected?.threadId === thread.id &&
      projected?.preview.text === text && projected?.preview.answer === answer).toBe(true);
    oversized = true;
    expect(await observer.readLatestCompletedTurn(signal, turn.id) === undefined).toBe(true);
    expect(await observer.snapshot(signal)).toEqual({ main: "idle", descendants: "idle" });
    expect({ reads: selections.size, suppressed, leaked, calls }).toEqual({ reads: 6, suppressed: 6, leaked: false, calls: 1 });
  } finally {
    observer.disconnect();
    socket?.terminate();
    try {
      if (child.exitCode === null && child.signalCode === null) {
        if (isolated && child.pid !== undefined && child.pid > 1) {
          try { process.kill(-child.pid, "SIGKILL"); }
          catch (error) {
            child.kill("SIGKILL");
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        } else {
          // Windows does not implement POSIX process groups.
          child.kill("SIGKILL");
        }
      }
    } finally {
      server.close();
      server.closeAllConnections();
      try { await exited; }
      finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    }
  }
}
