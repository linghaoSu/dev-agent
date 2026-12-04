import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
// @ts-expect-error ws is installed without declarations in this repository.
import WebSocket, { WebSocketServer } from "ws";
import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { GitLabUserAuth } from "../apps/server/src/http/gitlab-user-auth.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
// @ts-expect-error The standalone relay script is JavaScript.
import { createPreviewRelay } from "../scripts/selenium-preview-relay.mjs";

const origin = "https://ci-agent.example.com";
const preview = "/web/browser-preview";
const previewTask = "task-a";
const taskSocketPath = `${preview}/${previewTask}/websockify`;
const cookie = "ci_agent_session=preview-fixture";

async function nginxFixture(root: string, api: string, noVnc: string, relay: string) {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  const released = once(reservation, "close");
  reservation.close();
  await released;

  const config = path.join(root, "nginx.conf");
  await writeFile(config, `
error_log stderr;
pid nginx.pid;
master_process off;
events {}
http {
  access_log off;
  client_body_temp_path client_body_temp;
  proxy_temp_path proxy_temp;
  fastcgi_temp_path fastcgi_temp;
  uwsgi_temp_path uwsgi_temp;
  scgi_temp_path scgi_temp;
  upstream ci_agent_server { server ${new URL(api).host}; }
  upstream selenium_preview { server ${new URL(noVnc).host}; }
  upstream selenium_preview_relay { server ${new URL(relay).host}; }
  server {
    listen 127.0.0.1:${port};
    location = /health { return 204; }
    include "${path.resolve("deploy/examples/selenium-preview.nginx.conf")}";
  }
}
`);
  const process = spawn("nginx", ["-p", root + "/", "-c", config, "-g", "daemon off;"], { stdio: ["ignore", "ignore", "pipe"] });
  let diagnostics = "";
  process.stderr.setEncoding("utf8").on("data", (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-2048); });
  const stopped = once(process, "close");
  const stop = async () => { process.kill(); await stopped; };
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let attempt = 0; attempt < 40 && process.exitCode === null; attempt++) {
      const result = await fetch(base + "/health", { signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (result?.status === 204) return { base, stop };
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Preview Nginx did not start: ${diagnostics}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

function socketResult(base: string, headers: Record<string, string>, socketPath = taskSocketPath): Promise<number | Buffer> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(base.replace(/^http/, "ws") + socketPath, ["binary"], {
      headers, handshakeTimeout: 3000,
    });
    socket.once("error", reject);
    socket.once("unexpected-response", (_: unknown, response: { statusCode: number; resume(): void }) => {
      response.resume();
      resolve(response.statusCode);
      socket.terminate();
    });
    socket.once("message", (data: Buffer) => {
      resolve(data);
      socket.terminate();
    });
  });
}

describe.runIf(process.env.SELENIUM_TEST_NGINX === "1")("Selenium preview with Nginx", () => {
  it.each([true, false])("gates static resources and WebSocket with OAuth enabled=%s", async (oauthEnabled) => {
    const root = await mkdtemp(path.join(tmpdir(), "selenium-preview-nginx-"));
    const served: Array<{ path: string | undefined; cookie: string | undefined; authorization: string | undefined }> = [];
    const noVnc = createServer((request, response) => {
      served.push({ path: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization });
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("preview content");
    });
    const frames = new WebSocketServer({ server: noVnc, path: "/websockify" });
    frames.on("connection", (socket: { send(data: Buffer): void }, request: { url?: string; headers: Record<string, string | undefined> }) => {
      served.push({ path: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization });
      socket.send(Buffer.from("preview frame"));
    });

    const config = loadConfig({ PUBLIC_BASE_URL: origin, ...(oauthEnabled ? {
      GITLAB_OAUTH_CLIENT_ID: "preview-test",
      GITLAB_OAUTH_CLIENT_SECRET: "preview-test-secret",
      GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    } : {}) });
    const store = new InMemoryStore();
    const userAuth = new GitLabUserAuth(config, store);
    expect(userAuth.enabled).toBe(oauthEnabled);
    const hasProjectAccess = vi.spyOn(userAuth, "hasProjectAccess").mockResolvedValue(false);
    let signedIn = oauthEnabled;
    if (oauthEnabled) {
      const authenticate = userAuth.authenticate.bind(userAuth);
      vi.spyOn(userAuth, "authenticate").mockImplementation(async (request) => signedIn && request.headers.cookie === cookie
        ? { id: 42, username: "reader", scopes: ["read_api"], accessToken: "synthetic-read-token",
          accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() }
        : authenticate(request));
    }
    const app = await createEnforceServerApp({
      config, store, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
    });
    let ingress: Awaited<ReturnType<typeof nginxFixture>> | undefined;
    let relay: ReturnType<typeof createPreviewRelay> | undefined;
    try {
      noVnc.listen(0, "127.0.0.1");
      await once(noVnc, "listening");
      const noVncPort = (noVnc.address() as AddressInfo).port;
      const api = await app.listen({ host: "127.0.0.1", port: 0 });
      relay = createPreviewRelay({ taskId: previewTask, upstreamUrl: `ws://127.0.0.1:${noVncPort}/websockify`, connectionMs: 1_000 });
      relay.server.listen(0, "127.0.0.1");
      await once(relay.server, "listening");
      const relayPort = (relay.server.address() as AddressInfo).port;
      ingress = await nginxFixture(root, api, `http://127.0.0.1:${noVncPort}`, `http://127.0.0.1:${relayPort}`);
      const { base } = ingress;
      const rejected = oauthEnabled ? 401 : 500;
      expect((await fetch(base + preview + "/vnc.html")).status).toBe(rejected);
      expect((await fetch(base + preview + "/app/ui.js")).status).toBe(rejected);
      expect(await socketResult(base, { origin })).toBe(rejected);
      expect((await fetch(base + "/_selenium_preview_auth", { headers: { cookie } })).status).toBe(404);
      expect(served).toEqual([]);

      const headers = { cookie, authorization: "Bearer do-not-forward" };
      if (!oauthEnabled) {
        expect((await fetch(base + preview + "/vnc.html", { headers })).status).toBe(500);
        expect(await socketResult(base, { ...headers, origin })).toBe(500);
        expect(served).toEqual([]);
        return;
      }
      expect(await socketResult(base, { ...headers, origin: "https://other.example.net" })).toBe(403);
      expect(await socketResult(base, { ...headers, origin }, preview + "/websockify")).toBe(404);
      expect(await socketResult(base, { ...headers, origin }, preview + "/task-old/websockify")).toBe(404);
      expect(served).toEqual([]);
      const html = await fetch(base + preview + "/vnc.html", { headers });
      expect(html.status).toBe(200);
      expect(html.headers.get("cache-control")).toBe("no-store");
      expect(await html.text()).toBe("preview content");
      expect((await fetch(base + preview + "/app/ui.js", { headers })).status).toBe(200);
      expect(await socketResult(base, { ...headers, origin })).toEqual(Buffer.from("preview frame"));
      expect(served).toEqual(["/vnc.html", "/app/ui.js", "/websockify"].map(url => ({
        path: url, cookie: undefined, authorization: undefined,
      })));
      const viewer = new WebSocket(base.replace(/^http/, "ws") + taskSocketPath, ["binary"], {
        headers: { ...headers, origin }, handshakeTimeout: 3000,
      });
      const closed = once(viewer, "close");
      try {
        await once(viewer, "message");
        signedIn = false;
        const nextFrame = once(viewer, "message");
        for (const client of frames.clients) client.send(Buffer.from("existing connection frame"));
        const [data] = await nextFrame;
        expect(data).toEqual(Buffer.from("existing connection frame"));
        expect(await socketResult(base, { ...headers, origin })).toBe(401);
        await closed;
      } finally {
        viewer.terminate();
      }
      expect(hasProjectAccess).not.toHaveBeenCalled();
    } finally {
      await ingress?.stop();
      await relay?.stop();
      await app.close();
      for (const client of frames.clients) client.terminate();
      await new Promise<void>(resolve => frames.close(() => resolve()));
      await new Promise<void>(resolve => noVnc.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);
});

describe.runIf(process.env.SELENIUM_TEST_LIVE_DISPLAY === "1")("Authenticated preview of a real read-only display", () => {
  it("lets a non-initiator view without accepting their raw pointer or keyboard input", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "selenium-preview-live-"));
    const noVnc = "http://127.0.0.1:7900";
    const config = loadConfig({
      PUBLIC_BASE_URL: origin,
      GITLAB_OAUTH_CLIENT_ID: "preview-test", GITLAB_OAUTH_CLIENT_SECRET: "preview-test-secret",
      GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    });
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "synthetic/preview" },
      triggerActor: { gitlabUserId: 7, username: "initiator" }, payload: {},
    });
    await store.updateTask(task.id, { status: "RUNNING" });
    const socketPath = `${preview}/${task.id}/websockify`;
    const userAuth = new GitLabUserAuth(config, store);
    const authenticate = userAuth.authenticate.bind(userAuth);
    const hasProjectAccess = vi.spyOn(userAuth, "hasProjectAccess").mockResolvedValue(false);
    const viewerId = 42;
    expect(viewerId).not.toBe(task.triggerActor?.gitlabUserId);
    vi.spyOn(userAuth, "authenticate").mockImplementation(async request => request.headers.cookie === cookie
      ? { id: viewerId, username: "viewer", scopes: ["read_api"], accessToken: "synthetic-read-token",
        accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() }
      : authenticate(request));
    const app = await createEnforceServerApp({ config, store, userAuth, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter });
    const pinnedDisplay = { session: "browser-one", display: "display-one" };
    let currentDisplay = pinnedDisplay;
    const authorizeDisplay = vi.fn(async () =>
      currentDisplay.session === pinnedDisplay.session && currentDisplay.display === pinnedDisplay.display);
    const relay = createPreviewRelay({
      taskId: task.id, upstreamUrl: "ws://127.0.0.1:7900/websockify", authorizeDisplay,
    });
    let ingress: Awaited<ReturnType<typeof nginxFixture>> | undefined;
    let bridge: ReturnType<typeof createTcpServer> | undefined;
    try {
      const api = await app.listen({ host: "127.0.0.1", port: 0 });
      relay.server.listen(0, "127.0.0.1");
      await once(relay.server, "listening");
      const relayPort = (relay.server.address() as AddressInfo).port;
      ingress = await nginxFixture(root, api, noVnc, `http://127.0.0.1:${relayPort}`);
      const { base } = ingress;
      expect((await fetch(base + preview + "/vnc.html")).status).toBe(401);
      expect(await socketResult(base, { origin }, socketPath)).toBe(401);
      expect(authorizeDisplay).not.toHaveBeenCalled();
      const headers = { cookie, origin };
      const page = await fetch(base + preview + "/vnc.html", { headers });
      expect(page.status).toBe(200);
      expect(await page.text()).toMatch(/noVNC/u);
      expect(await socketResult(base, headers, preview + "/other-task/websockify")).toBe(404);
      const socketUrl = base.replace(/^http/u, "ws") + socketPath;
      // Adapt the existing raw RFB probe to the authenticated WebSocket. It
      // verifies a framebuffer response after sending input and observes X11
      // while the connection is still open.
      bridge = createTcpServer(connection => {
        connection.pause();
        const websocket = new WebSocket(socketUrl, ["binary"], { headers, handshakeTimeout: 3000 });
        websocket.on("open", () => connection.resume());
        websocket.on("message", (data: Buffer) => connection.write(data));
        websocket.on("close", () => connection.destroy());
        websocket.on("error", () => connection.destroy());
        connection.on("data", data => websocket.send(data));
        connection.on("error", () => websocket.terminate());
        connection.on("close", () => websocket.terminate());
      });
      bridge.listen(0, "127.0.0.1");
      await once(bridge, "listening");
      const result = await promisify(execFile)("python3", ["tests/fixtures/selenium-preview-display/assert-readonly-input.py"], {
        timeout: 10_000,
        env: { ...process.env, PREVIEW_RFB_PORT: String((bridge.address() as AddressInfo).port) },
      });
      expect(result.stdout).toContain("without relaying key or mouse input");
      expect(hasProjectAccess).not.toHaveBeenCalled();
      const openViewer = new WebSocket(socketUrl, ["binary"], { headers, handshakeTimeout: 3000 });
      const closed = once(openViewer, "close");
      try {
        const [banner] = await once(openViewer, "message");
        expect(banner.toString()).toBe("RFB 003.008\n");
        currentDisplay = { session: "browser-two", display: "display-two" };
        // The old authorized URL must not attach to a replaced display.
        expect(await socketResult(base, headers, socketPath)).toBe(403);
        await relay.stop();
        await closed;
      } finally {
        openViewer.terminate();
      }
      console.log("Live noVNC: authenticated non-initiator saw the framebuffer, anonymous denied, input held at X11 and relay drained.");
    } finally {
      bridge?.close();
      await ingress?.stop();
      await relay.stop();
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 25_000);
});
