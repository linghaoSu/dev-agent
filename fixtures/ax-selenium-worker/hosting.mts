import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { createConnection, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
// @ts-expect-error The standalone relay script is JavaScript.
import { createPreviewRelay } from "../../scripts/selenium-preview-relay.mjs";
import { taskAxAgentExecutionId } from "../../apps/server/src/ax-task-agent.ts";
import { createAxSeleniumCdpUpgrade } from "../../apps/server/src/ax-selenium-cdp-upgrade.ts";
// @ts-expect-error ws is used directly in this integration harness.
import WebSocket from "ws";
import { createAxSeleniumBroker } from "../../apps/server/src/ax-selenium-broker.ts";
import type { GridCreateReceipt, PendingBrowserSession, postgresAxBrowserSessions } from "../../apps/server/src/ax-browser-session-binding.ts";
import type { Task } from "../../packages/shared/src/index.ts";
import { browserPlayback } from "./playback.mts";

async function readBody(request: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    if ((size += bytes.length) > 256 * 1024) throw new Error("Synthetic WebDriver command too large");
    chunks.push(bytes);
  }
  return Uint8Array.from(Buffer.concat(chunks, size));
}

function commandCategory(method: string, path: string): string {
  if (path === "/status") return "status";
  if (path === "/session") return "create";
  if (/^\/session\/[a-f0-9]{32}$/u.test(path) && method === "DELETE") return "close";
  const suffix = path.replace(/^\/session\/[a-f0-9]{32}/u, "");
  if (/^\/element\/[^/]+\/text$/u.test(suffix)) return "element-text";
  if (/^\/element\/[^/]+\/screenshot$/u.test(suffix)) return "element-screenshot";
  if (suffix === "/element") return "find-element";
  if (suffix === "/se/log" || suffix === "/log") return "browser-console";
  if (suffix === "/url") return "page-url";
  if (suffix === "/screenshot") return "screenshot";
  return "other";
}

export async function hostTaskBrowser(input: {
  bind: string;
  grid: string;
  nodeId: string;
  noVnc: string;
  artifactRoot: string;
  videoRoot: string;
  bindings: ReturnType<typeof postgresAxBrowserSessions>;
  readTask: (id: string) => Promise<Task | null | undefined>;
}) {
  const privateIpv4 = /^(?:10[.]|172[.](?:1[6-9]|2[0-9]|3[01])[.]|192[.]168[.])[0-9.]+$/u;
  assert(privateIpv4.test(input.bind));
  const grid = new URL(input.grid);
  const noVnc = new URL(input.noVnc);
  assert(privateIpv4.test(grid.hostname) && grid.origin === `http://${grid.hostname}:4444` && grid.pathname === "/wd/hub");
  assert(noVnc.hostname === grid.hostname && noVnc.origin === `ws://${grid.hostname}:7900` && noVnc.pathname === "/websockify");
  assert.match(input.nodeId, /^[a-f0-9]{64}$/u);
  const viewerTarget = new URL(input.noVnc);
  const bridgeConnections = new Set<Socket>();
  const viewerBridge = createTcpServer(connection => {
    const display = createConnection({ host: viewerTarget.hostname, port: Number(viewerTarget.port) });
    bridgeConnections.add(connection);
    connection.pipe(display).pipe(connection);
    connection.on("error", () => display.destroy());
    display.on("error", () => connection.destroy());
    connection.on("close", () => { bridgeConnections.delete(connection); display.destroy(); });
    display.on("close", () => connection.destroy());
  });
  viewerBridge.listen(0, "127.0.0.1");
  await once(viewerBridge, "listening");
  const viewerPort = (viewerBridge.address() as AddressInfo).port;
  const grant = randomBytes(32).toString("hex");
  const basePath = "/fixture-browser";
  let taskId: string | undefined;
  let issued: PendingBrowserSession | undefined;
  let bound: GridCreateReceipt | undefined;
  let playback: ReturnType<typeof browserPlayback> | undefined;
  let relay: ReturnType<typeof createPreviewRelay> | undefined;
  let displayPort: number | undefined;
  let released = false;
  let grantRevoked = false;
  let leased = false;
  let closed = false;
  let holdScreenshot: ((session: string, response: unknown) => Promise<void>) | undefined;
  const diagnostic = { attempts: 0, create: 0, commands: 0, checkpointReady: false, rejected: 0, errors: 0, cdpUpgrades: 0, cdpAuthentications: 0, cdpResolved: 0 };
  const broker = createAxSeleniumBroker(input.bindings, {
    async acquire(request) {
      if (leased || !playback) return undefined;
      leased = true;
      const displayId = randomUUID();
      return {
        nodeId: input.nodeId, displayId, gridEndpoint: input.grid,
        async observeCreated(receipt) {
          bound = receipt;
          playback!.started();
          relay = createPreviewRelay({
            taskId: request.taskId, upstreamUrl: `ws://127.0.0.1:${viewerPort}/websockify`,
            authorizeDisplay: async (signal: AbortSignal) => {
              const current = await input.readTask(request.taskId);
              return Boolean(current && !signal.aborted && await input.bindings.matchesLiveDisplay(current, receipt));
            },
          });
          relay.server.listen(0, "127.0.0.1");
          await once(relay.server, "listening");
          displayPort = (relay.server.address() as AddressInfo).port;
        },
        async observeScreenshot(session, response) {
          if (holdScreenshot) return holdScreenshot(session, response);
          playback!.observe(session, response);
        },
        async stopPreview() { await relay?.stop(); },
        async finalizeRecording(session) { await playback!.finalize(session); },
        async release(target) {
          assert.deepEqual(target, { nodeId: input.nodeId, displayId });
          closed = Boolean(bound);
          leased = false;
          return target;
        },
      };
    },
  }, { cdpUrlForSession: sessionId => `ws://${input.bind}:${port}${basePath}/session/${sessionId}/se/cdp` });

  const upgrade = createAxSeleniumCdpUpgrade({
    basePath,
    broker: {
      async resolveCdp(request, sessionId) {
        const target = await broker.resolveCdp(request, sessionId);
        if (target) diagnostic.cdpResolved++;
        return target;
      },
    },
    async authenticate(candidate, signal) {
      if (signal.aborted || grantRevoked || candidate !== grant || !issued || !taskId) return undefined;
      const running = await input.readTask(taskId);
      if (running?.status !== "RUNNING" || running.runOwner !== issued.runOwner) return undefined;
      diagnostic.cdpAuthentications++;
      return issued;
    },
  });

  const server = createServer(async (request, response) => {
    let category = "other";
    try {
      const url = request.url;
      if (!url?.startsWith(`${basePath}/`) || !taskId) { response.writeHead(404).end(); return; }
      if (request.headers.authorization !== `Bearer ${grant}`) { response.writeHead(403).end(); return; }
      if (url === `${basePath}/fixture-release` && request.method === "GET") {
        response.writeHead(released ? 204 : 409).end();
        return;
      }
      if (grantRevoked) { response.writeHead(403).end(); return; }
      const prefix = `${basePath}/wd/hub`;
      const isStatus = request.method === "GET" && url === prefix + "/status";
      if ((!isStatus && !url.startsWith(prefix + "/session")) || !request.method) { response.writeHead(404).end(); return; }
      category = commandCategory(request.method, url.slice(prefix.length));
      diagnostic.attempts++;
      if (url === prefix + "/session" && request.method === "POST") diagnostic.create++;
      else diagnostic.commands++;
      if (!issued && (isStatus || url === prefix + "/session" && request.method === "POST")) {
        const deadline = performance.now() + 4_000;
        do {
          const task = await input.readTask(taskId);
          const checkpoint = task?.runnerExecution;
          if (task?.runOwner && checkpoint?.backend === "ax" && checkpoint.phase === "running" && checkpoint.processId &&
              checkpoint.execution.executionId === taskAxAgentExecutionId(taskId, "initial")) {
            diagnostic.checkpointReady = true;
            issued ??= { taskId, generation: task.generation ?? 0, runOwner: task.runOwner, execution: checkpoint.execution, requestId: randomUUID() };
            break;
          }
          await sleep(50);
        } while (performance.now() < deadline);
      }
      if (!issued) {
        diagnostic.rejected++;
        response.writeHead(409).end(JSON.stringify({ value: { error: "task checkpoint not ready" } }));
        return;
      }
      const body = request.method === "POST" ? await readBody(request) : undefined;
      const upstream = await broker.forward(issued, request.method, url.slice(prefix.length), body);
      if (!upstream.ok) {
        diagnostic.rejected++;
        console.log(JSON.stringify({ browserCommandRejected: category, status: upstream.status }));
      }
      const bytes = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, { "Content-Type": "application/json" }).end(bytes);
    } catch {
      diagnostic.errors++;
      console.log(JSON.stringify({ browserCommandRejected: category, status: 502 }));
      response.writeHead(502, { "Content-Type": "application/json" }).end(JSON.stringify({ value: { error: "isolated browser broker failed" } }));
    }
  });
  server.on("upgrade", (request, socket, head) => { diagnostic.cdpUpgrades++; void upgrade(request, socket, head); });
  server.listen(0, input.bind);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    remote: `http://${input.bind}:${port}${basePath}/wd/hub`,
    grant,
    revokeControlGrant() { grantRevoked = true; },
    async holdExactCdp(sessionId: string) {
      const address = `ws://${input.bind}:${port}${basePath}/session/${sessionId}/se/cdp`;
      const socket = new WebSocket(address, {
        headers: { authorization: `Bearer ${grant}` }, handshakeTimeout: 3_000,
      });
      const closed = once(socket, "close");
      void closed.catch(() => undefined);
      await once(socket, "open", { signal: AbortSignal.timeout(4_000) });
      return { closed, stop: () => socket.terminate() };
    },
    async rejectOneExactGridClose(sessionId: string, previousControlClosed: Promise<unknown>) {
      assert(issued && bound?.gridSessionId === sessionId);
      const fetchGrid = globalThis.fetch;
      const session = input.grid + "/session/" + sessionId;
      let injected = 0;
      globalThis.fetch = (resource, init) => {
        if (resource === session && init?.method === "DELETE" && !injected) {
          injected++;
          return Promise.resolve(Response.json({ value: { error: "unavailable" } }, { status: 503 }));
        }
        return fetchGrid(resource, init);
      };
      let screenshotObserved!: () => void;
      let finishScreenshot!: () => void;
      const observed = new Promise<void>(resolve => { screenshotObserved = resolve; });
      const hold = new Promise<void>(resolve => { finishScreenshot = resolve; });
      const elementProof = playback?.screenshot;
      assert.equal(elementProof?.session, sessionId);
      holdScreenshot = (observedSession, response) => {
        assert.equal(observedSession, sessionId);
        const value = (response as { value?: unknown })?.value;
        assert(typeof value === "string" && value.length <= 12 * 1024 * 1024);
        const png = Buffer.from(value, "base64");
        assert(png.length >= 24 && png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
        assert.equal(png.toString("ascii", 12, 16), "IHDR");
        assert(png.readUInt32BE(16) > 96 && png.readUInt32BE(20) > 64, "Expected a viewport screenshot");
        screenshotObserved();
        return hold;
      };
      const screenshot = broker.forward(issued, "GET", "/session/" + sessionId + "/screenshot");
      void screenshot.catch(() => undefined);
      try {
        await Promise.race([observed, sleep(5_000).then(() => { throw new Error("The real screenshot was not observed"); })]);
        const closing = assert.rejects(broker.forward(issued, "DELETE", "/session/" + sessionId), /Grid did not confirm browser close/u);
        void closing.catch(() => undefined);
        await Promise.race([previousControlClosed, sleep(5_000).then(() => { throw new Error("Exact close did not revoke the old control socket"); })]);
        assert.equal(injected, 0);
        finishScreenshot();
        assert.equal((await screenshot).status, 200);
        assert.equal(playback?.screenshot, elementProof);
        await closing;
        assert.equal(injected, 1);
        const live = await fetchGrid(session + "/url", { signal: AbortSignal.timeout(5_000) });
        assert.equal(live.status, 200);
        const { value } = await live.json() as { value: string };
        assert.equal(new URL(value).hostname, "ax-selenium-worker-page");
      } finally {
        finishScreenshot();
        holdScreenshot = undefined;
        globalThis.fetch = fetchGrid;
      }
    },
    async assertOtherPageDenied(sessionId: string) {
      const base = `http://${input.bind}:${port}${basePath}/wd/hub/session/${sessionId}/window`;
      const headers = { authorization: `Bearer ${grant}`, "content-type": "application/json" };
      const call = async (suffix: string, method: string, body?: object) => {
        const response = await fetch(base + suffix, {
          method, headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5_000),
        });
        assert(response.ok);
        return (await response.json() as { value: any }).value;
      };
      const original = await call("", "GET");
      const other = await call("/new", "POST", { type: "tab" });
      assert.equal(typeof original, "string");
      assert.equal(typeof other?.handle, "string");
      assert.notEqual(other.handle, original);
      await call("", "POST", { handle: original });
      const targetId = /^(?:CDwindow-)?([a-f0-9]{32})$/iu.exec(other.handle)?.[1];
      assert(targetId);
      const socket = new WebSocket(`ws://${input.bind}:${port}${basePath}/session/${sessionId}/se/cdp`, {
        headers: { authorization: `Bearer ${grant}` }, handshakeTimeout: 3_000,
      });
      try {
        await once(socket, "open", { signal: AbortSignal.timeout(4_000) });
        const denial = once(socket, "message", { signal: AbortSignal.timeout(4_000) });
        socket.send(JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId, flatten: true } }));
        const [reply] = await denial;
        const message = JSON.parse(reply.toString()) as { id?: number; error?: { code?: number } };
        assert.equal(message.id, 1);
        assert.equal(message.error?.code, -32602);
      } finally {
        socket.terminate();
      }
    },
    async assertCdpDenied(sessionId: string, cookie: string) {
      const address = `ws://${input.bind}:${port}${basePath}/session/`;
      for (const [id, headers] of [[sessionId, { cookie }], [
        sessionId === "f".repeat(32) ? "a".repeat(32) : "f".repeat(32), { authorization: `Bearer ${grant}` },
      ]] as const) {
        const socket = new WebSocket(address + id + "/se/cdp", { headers, handshakeTimeout: 3_000 });
        try {
          const [, reply] = await once(socket, "unexpected-response", { signal: AbortSignal.timeout(4_000) });
          assert.equal(reply.statusCode, 403);
          reply.resume();
        } finally {
          socket.on("error", () => {});
          socket.terminate();
        }
      }
    },
    get receipt() { return bound; },
    get displayPort() { return displayPort; },
    get screenshot() { return playback?.screenshot; },
    get closed() { return closed; },
    diagnostic: () => ({ ...diagnostic, sessionBound: Boolean(bound), screenshot: Boolean(playback?.screenshot), relay: Boolean(displayPort) }),
    attach(task: Task) { assert(!taskId); taskId = task.id; playback = browserPlayback(task, input.artifactRoot, input.videoRoot); },
    openReleaseGate() { released = true; },
    async retire() {
      assert(taskId);
      await broker.retireTerminal(taskId, async request => {
        const current = await input.readTask(request.taskId);
        return Boolean(current && (current.generation ?? 0) === request.generation &&
          ["COMPLETED", "CANCELLED"].includes(current.status));
      });
    },
    range: () => playback!,
    async close() {
      await relay?.stop();
      for (const connection of bridgeConnections) connection.destroy();
      await Promise.all([
        new Promise<void>(resolve => viewerBridge.close(() => resolve())),
        new Promise<void>(resolve => server.close(() => resolve())),
      ]);
    },
  };
}
