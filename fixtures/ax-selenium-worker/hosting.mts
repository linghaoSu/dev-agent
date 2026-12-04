import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import path from "node:path";
import { createServer, type IncomingMessage } from "node:http";
import { createConnection, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
// @ts-expect-error The standalone relay script is JavaScript.
import { createPreviewRelay } from "../../scripts/selenium-preview-relay.mjs";
import { taskAxAgentExecutionId } from "../../apps/server/src/ax-task-agent.ts";
import { createAxSeleniumRuntime } from "../../apps/server/src/ax-selenium-runtime.ts";
import type { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import type { GridCreateReceipt, PendingBrowserSession } from "../../apps/server/src/ax-browser-session-binding.ts";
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

export async function hostTaskBrowser(input: {
  bind: string;
  grid: string;
  nodeId: string;
  noVnc: string;
  artifactRoot: string;
  videoRoot: string;
  db: PrismaClient;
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
  let task: Task | undefined;
  let issued: PendingBrowserSession | undefined;
  let bound: GridCreateReceipt | undefined;
  let firstPlayback: ReturnType<typeof browserPlayback> | undefined;
  let reopenedPlayback: ReturnType<typeof browserPlayback> | undefined;
  const finished: GridCreateReceipt[] = [];
  let relay: ReturnType<typeof createPreviewRelay> | undefined;
  let displayPort: number | undefined;
  let released = false;
  let pauseFinalize: (() => void) | undefined;

  const diagnostic = { attempts: 0, create: 0, commands: 0, checkpointReady: false, rejected: 0, errors: 0 };
  const runtime = createAxSeleniumRuntime({
    db: input.db, getTask: input.readTask,
    provision: {
      slotId: input.nodeId, slotEpoch: "worker-reopen-ci",
      open(request, displayId) {
        let ownRelay: ReturnType<typeof createPreviewRelay> | undefined;
        let ownPlayback: ReturnType<typeof browserPlayback> | undefined;
        let ownReceipt: GridCreateReceipt | undefined;
        let finalized = false;
        const upstreamUrl = `ws://127.0.0.1:${viewerPort}/websockify`;
        return {
          nodeId: input.nodeId, gridEndpoint: input.grid, previewWebSocket: upstreamUrl,
          async observeCreated(receipt) {
            assert(task && task.id === request.taskId && displayId === receipt.displayId);
            ownReceipt = receipt;
            bound = receipt;
            if (!finished.length) ownPlayback = firstPlayback = browserPlayback(task, input.artifactRoot, input.videoRoot);
            else ownPlayback = reopenedPlayback = browserPlayback({ ...task, id: task.id + "-reopen" }, input.artifactRoot, input.videoRoot);
            ownPlayback.started();
            const recording = path.join(input.videoRoot, `${receipt.gridSessionId}.mp4`);
            const recorderDeadline = Date.now() + 20_000;
            while (!await stat(recording).then(info => info.isFile() && info.size > 0, () => false)) {
              assert(Date.now() < recorderDeadline, "Recorder did not begin the exact session");
              await sleep(200);
            }
            relay = ownRelay = createPreviewRelay({
              taskId: request.taskId, upstreamUrl,
              authorizeDisplay: async (signal: AbortSignal) => {
                const current = await input.readTask(request.taskId);
                const display = current && !signal.aborted && await runtime.resolvePreview(current, receipt);
                return Boolean(display && display.upstreamUrl === upstreamUrl);
              },
            });
            ownRelay.server.listen(0, "127.0.0.1");
            await once(ownRelay.server, "listening");
            displayPort = (ownRelay.server.address() as AddressInfo).port;
          },
          async observeScreenshot(session, response) { ownPlayback!.observe(session, response); },
          async stopPreview() { await ownRelay?.stop(); },
          async finalizeRecording(session, signal) {
            if (finalized) return;
            if (pauseFinalize) {
              const entered = pauseFinalize;
              pauseFinalize = undefined;
              entered();
              await sleep(120_000, undefined, { signal });
            }
            await ownPlayback!.finalize(session, signal);
            finalized = true;
          },
          async release() {
            assert(finalized && ownReceipt);
            if (!finished.some(record => record.displayId === displayId)) finished.push(ownReceipt);
          },
        };
      },
    },
  });

  const server = createServer(async (request, response) => {
    try {
      const url = request.url;
      if (!url?.startsWith(basePath + "/") || !task) { response.writeHead(404).end(); return; }
      if (request.headers.authorization !== `Bearer ${grant}`) { response.writeHead(403).end(); return; }
      if (url === `${basePath}/fixture-release` && request.method === "GET") {
        response.writeHead(released ? 204 : 409).end();
        return;
      }
      if (url === `${basePath}/fixture-reopen` && request.method === "GET") {
        const row = await input.readTask(task.id);
        const preview = row && await runtime.previewStatus(row);
        response.writeHead(finished.length === 1 && !preview ? 204 : 409).end();
        return;
      }
      const prefix = `${basePath}/wd/hub`;
      const isStatus = request.method === "GET" && url === prefix + "/status";
      if ((!isStatus && !url.startsWith(prefix + "/session")) || !request.method) { response.writeHead(404).end(); return; }
      diagnostic.attempts++;
      if (url === prefix + "/session" && request.method === "POST") {
        diagnostic.create++;
        if (finished.length === 1 && !reopenedPlayback) issued = undefined;
      }
      else diagnostic.commands++;
      if (!issued && (isStatus || url === prefix + "/session" && request.method === "POST")) {
        const deadline = performance.now() + 4_000;
        do {
          const current = await input.readTask(task.id);
          const checkpoint = current?.runnerExecution;
          if (current?.runOwner && checkpoint?.backend === "ax" && checkpoint.phase === "running" && checkpoint.processId &&
              checkpoint.execution.executionId === taskAxAgentExecutionId(task.id, "initial")) {
            diagnostic.checkpointReady = true;
            issued ??= { taskId: task.id, generation: current.generation ?? 0, runOwner: current.runOwner, execution: checkpoint.execution, requestId: randomUUID() };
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
      const upstream = await runtime.forward(issued, request.method, url.slice(prefix.length), body);
      if (!upstream.ok) diagnostic.rejected++;
      const bytes = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, { "Content-Type": "application/json" }).end(bytes);
    } catch {
      diagnostic.errors++;
      response.writeHead(502, { "Content-Type": "application/json" }).end(JSON.stringify({ value: { error: "isolated browser broker failed" } }));
    }
  });
  server.listen(0, input.bind);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    remote: `http://${input.bind}:${port}${basePath}/wd/hub`,
    grant,
    previewStatus: runtime.previewStatus,
    get receipt() { return bound; },
    get displayPort() { return displayPort; },
    get screenshot() { return firstPlayback?.screenshot; },
    get closed() { return !!bound && finished.some(record => record.gridSessionId === bound!.gridSessionId); },
    get releasedSessions() { return finished.slice(); },
    diagnostic: () => ({ ...diagnostic, sessionBound: Boolean(bound), screenshot: Boolean(firstPlayback?.screenshot), relay: Boolean(displayPort) }),
    attach(owned: Task) { assert(!task); task = owned; },
    openReleaseGate() { released = true; },
    retire: runtime.retire,
    pauseNextFinalize() { return new Promise<void>(resolve => { pauseFinalize = resolve; }); },
    range: () => firstPlayback!,
    get reopenedVideo() { return reopenedPlayback?.video; },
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
