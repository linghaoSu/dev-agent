import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { OutgoingHttpHeaders } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import { createServerApp } from "../apps/server/src/app.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { ArtifactService } from "../apps/server/src/artifacts/service.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { hashToken, SessionManager } from "../apps/server/src/session.ts";
import type { SkillRegistry } from "../apps/server/src/skills/registry.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabWebhookPayload } from "../packages/shared/src/index.ts";
import { enforceConfig, enforceSessionGate, seedSystemCredentials } from "./helpers/enforce-fixture.ts";

// A legacy operator bearer token. The mode was removed; these tests pin that
// presenting one grants nothing anywhere.
const OPERATOR_TOKEN = "operator-secret";
const WEBHOOK_SECRET = "gitlab-secret";

describe("operator/API auth boundary", () => {
  it("publishes one locale enum before sign-in while keeping the setting protected", async () => {
    const harness = await createHarness({
      gitlabOAuthClientId: "sample-id",
      gitlabOAuthClientSecret: "sample-secret",
      gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    });
    try {
      const first = await harness.app.inject({ method: "GET", url: "/api/locale" });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({ locale: "zh-CN" });
      expect(first.headers["cache-control"]).toBe("no-store");
      expect((await harness.app.inject({
        method: "PUT", url: "/api/system/locale", headers: { origin: "http://localhost:8787" },
        payload: { locale: "en" },
      })).statusCode).toBe(401);
      await harness.store.updateSystemSettings({ locale: "en" }, 3);
      expect((await harness.app.inject({ method: "GET", url: "/api/locale" })).json()).toEqual({ locale: "en" });
    } finally {
      await harness.close();
    }
  });

  it("uses the configured system locale when the GitLab webhook reserves a task", async () => {
    const harness = await createHarness();
    try {
      await harness.store.updateSystemSettings({ locale: "en" });
      const reply = await harness.app.inject({ method: "POST", url: "/gitlab/webhook",
        headers: { "x-gitlab-token": WEBHOOK_SECRET }, payload: assignedMergeRequestPayload() });
      expect(reply.json()).toMatchObject({ status: "queued" });
      const task = (await harness.store.listTasks())[0]!;
      await harness.store.updateSystemSettings({ locale: "zh-CN" });
      expect(await harness.store.getTask(task.id)).toMatchObject({ outputLocale: "en" });
    } finally {
      await harness.close();
    }
  });

  it("keeps GitLab webhook auth isolated from the open console API", async () => {
    const harness = await createHarness();
    try {
      const missingGitLabSecret = await harness.app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        payload: assignedMergeRequestPayload(),
      });
      expect(missingGitLabSecret.statusCode).toBe(401);
      expect(missingGitLabSecret.json<{ error: string }>()).toEqual({ error: "Invalid GitLab webhook token" });

      const validWebhook = await harness.app.inject({
        method: "POST",
        url: "/gitlab/webhook",
        headers: { "x-gitlab-token": WEBHOOK_SECRET },
        payload: assignedMergeRequestPayload(),
      });
      expect(validWebhook.statusCode).toBe(200);
      expect(validWebhook.json<{ status: string }>()).toMatchObject({ status: "queued" });
      expect(harness.queue.enqueue).toHaveBeenCalledTimes(1);
    } finally {
      await harness.close();
    }
  });

  it("allows operator HTTP routes and websocket attach without OAuth configured", async () => {
    const harness = await createHarness();
    try {
      const task = await harness.store.createTask(createReviewInput());

      const list = await harness.app.inject({ method: "GET", url: "/api/tasks" });
      expect(list.statusCode).toBe(200);
      expect(list.json<{ tasks: unknown[] }>().tasks).toHaveLength(1);

      const input = await harness.app.inject({
        method: "POST",
        url: `/api/tasks/${task.id}/input`,
        headers: { origin: "https://untrusted.example" },
        payload: { input: "status\n" },
      });
      expect(input.statusCode).toBe(404);

      await harness.store.createSession(
        task.id,
        "codex",
        hashToken("session-token"),
        new Date(Date.now() + 60_000).toISOString(),
      );
      const terminal = await harness.app.inject({
        method: "GET",
        url: `/web/tasks/${task.id}/terminal?token=session-token`,
      });
      expect(terminal.statusCode).toBe(200);
      expect(terminal.body).toContain("token=session-token");

      await harness.app.listen({ host: "127.0.0.1", port: 0 });
      const baseUrl = websocketBaseUrl(harness.app.server.address());
      await expect(readRawWebSocketMessage(`${baseUrl}/api/tasks/${task.id}/session?token=session-token`, {})).resolves.toBe("attached");
      expect(harness.sessions.attach).toHaveBeenCalledWith(
        task.id,
        "session-token",
        expect.objectContaining({ send: expect.any(Function), close: expect.any(Function) }),
      );
    } finally {
      await harness.close();
    }
  });

  it("passes a negotiated terminal subprotocol to attach and keeps unknown or absent ones on the legacy stream", async () => {
    const harness = await createHarness();
    try {
      const task = await harness.store.createTask(createReviewInput());
      await harness.store.createSession(task.id, "codex", hashToken("session-token"), new Date(Date.now() + 60_000).toISOString());
      await harness.app.listen({ host: "127.0.0.1", port: 0 });
      const url = `${websocketBaseUrl(harness.app.server.address())}/api/tasks/${task.id}/session?token=session-token`;
      for (const [header, expected] of [
        ["ci-agent-terminal.v2, ci-agent-terminal.v1", "ci-agent-terminal.v2"],
        ["ci-agent-terminal.v1", "ci-agent-terminal.v1"],
        // A future version first must not be echoed: the server falls back to v2.
        ["ci-agent-terminal.v3, ci-agent-terminal.v2", "ci-agent-terminal.v2"],
        ["some-other-protocol", undefined],
        [undefined, undefined],
      ] as const) {
        const attach = vi.mocked(harness.sessions.attach);
        attach.mockClear();
        const result = await rawWebSocketRequest(url, header ? { "Sec-WebSocket-Protocol": header } : {});
        expect(result).toMatchObject({ statusCode: 101, message: "attached" });
        // The handshake confirms exactly the protocol the session will speak.
        expect(result.protocol).toBe(expected);
        const args: unknown[] = attach.mock.calls[0]!;
        expect(args.slice(0, 2)).toEqual([task.id, "session-token"]);
        if (expected) expect(args[3]).toEqual({ terminalProtocol: expected });
        else expect(args).toHaveLength(3);
      }
    } finally {
      await harness.close();
    }
  });

  it("does not bootstrap operator auth from URL query parameters in the web client", async () => {
    const apiSource = await readFile(new URL("../apps/web/src/api.ts", import.meta.url), "utf8");

    expect(apiSource).not.toContain("window.location");
    expect(apiSource).not.toContain("URLSearchParams");
    expect(apiSource).not.toContain("operatorToken");
    expect(apiSource).not.toContain("operator_token");
  });

  it("requires a same-origin OAuth cookie for websocket attach but keeps CLI tokens origin-independent", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 7200,
          scope: "api write_repository",
        });
      }
      if (url.endsWith("/api/v4/user")) return Response.json({ id: 42, username: "alice" });
      if (url.endsWith("/api/v4/projects/123")) {
        return Response.json({ permissions: { project_access: { access_level: 30 } } });
      }
      if (url.endsWith("/oauth/revoke")) return new Response(null, { status: 200 });
      throw new Error(`unexpected request: ${url}`);
    }));
    const config = createConfig();
    const harness = await createHarness({
      gitlabOAuthClientId: "client-id",
      gitlabOAuthClientSecret: "client-secret",
      gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    });
    try {
      const task = await harness.store.createTask(createReviewInput());
      const start = await harness.app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const callback = await harness.app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(firstSetCookie(start)) },
      });
      const sessionCookie = cookieHeader(firstSetCookie(callback));

      await harness.app.listen({ host: "127.0.0.1", port: 0 });
      const baseUrl = websocketBaseUrl(harness.app.server.address());
      await expectWebSocketRejected(`${baseUrl}/api/tasks/${task.id}/session`, 403, {
        cookie: sessionCookie,
        origin: "https://evil.example",
      });
      await expect(readRawWebSocketMessage(`${baseUrl}/api/tasks/${task.id}/session`, {
        cookie: sessionCookie,
        origin: config.publicBaseUrl,
      })).resolves.toBe("attached");
      await expect(readRawWebSocketMessage(`${baseUrl}/api/tasks/${task.id}/session?token=cli-token`, {}))
        .resolves.toBe("attached");
      expect(harness.sessions.attach).toHaveBeenCalledTimes(2);
    } finally {
      await harness.close();
      vi.unstubAllGlobals();
    }
  });

  // Session attach token in `Authorization: Bearer` (CLI) besides `?token=`
  // (browser links, older clients). Tokens are 32 base64url characters.
  const HEADER_TOKEN = "H".repeat(32);
  const QUERY_TOKEN = "Q".repeat(32);

  it("accepts the Session attach token as a Bearer header and rejects a header/query mismatch", async () => {
    const harness = await createHarness();
    try {
      const task = await harness.store.createTask(createReviewInput());
      await harness.app.listen({ host: "127.0.0.1", port: 0 });
      const url = `${websocketBaseUrl(harness.app.server.address())}/api/tasks/${task.id}/session`;
      const attach = vi.mocked(harness.sessions.attach);

      await expect(readRawWebSocketMessage(url, { authorization: `Bearer ${HEADER_TOKEN}` })).resolves.toBe("attached");
      expect(attach.mock.calls[0]!.slice(0, 2)).toEqual([task.id, HEADER_TOKEN]);

      attach.mockClear();
      await expect(readRawWebSocketMessage(`${url}?token=${HEADER_TOKEN}`, { authorization: `Bearer ${HEADER_TOKEN}` })).resolves.toBe("attached");
      expect(attach.mock.calls[0]!.slice(0, 2)).toEqual([task.id, HEADER_TOKEN]);

      attach.mockClear();
      expect(await rawWebSocketClose(`${url}?token=${QUERY_TOKEN}`, { authorization: `Bearer ${HEADER_TOKEN}` }))
        .toEqual({ statusCode: 101, closeCode: 4400 });
      expect(attach).not.toHaveBeenCalled();

      const getTask = harness.store.getTask.bind(harness.store);
      vi.spyOn(harness.store, "getTask").mockImplementation(async id => {
        const saved = await getTask(id);
        return saved && id === task.id ? { ...saved, privateReviewQuestion: true } : saved;
      });
      expect(await rawWebSocketClose(url, { authorization: `Bearer ${HEADER_TOKEN}` }))
        .toEqual({ statusCode: 101, closeCode: 4404 });
      expect(attach).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("with OAuth on, an invalid Bearer attach token never reaches attach", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 7200, scope: "api write_repository" });
      }
      if (url.endsWith("/api/v4/user")) return Response.json({ id: 42, username: "alice" });
      if (url.endsWith("/api/v4/projects/123")) return Response.json({ permissions: { project_access: { access_level: 30 } } });
      if (url.endsWith("/oauth/revoke")) return new Response(null, { status: 200 });
      throw new Error(`unexpected request: ${url}`);
    }));
    const harness = await createHarness({
      gitlabOAuthClientId: "client-id",
      gitlabOAuthClientSecret: "client-secret",
      gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    });
    try {
      const task = await harness.store.createTask(createReviewInput());
      // Log alice (id 42) in once, so a valid CLI token can resolve to her.
      const start = await harness.app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      await harness.app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(firstSetCookie(start)) },
      });
      await harness.app.listen({ host: "127.0.0.1", port: 0 });
      const url = `${websocketBaseUrl(harness.app.server.address())}/api/tasks/${task.id}/session`;
      const attach = vi.mocked(harness.sessions.attach);
      const consume = vi.mocked(harness.sessions.consumeCliToken);

      // Well-formed but unknown token: the route rejects it itself.
      consume.mockResolvedValueOnce(undefined);
      expect(await rawWebSocketClose(url, { authorization: `Bearer ${HEADER_TOKEN}` })).toEqual({ statusCode: 101, closeCode: 4401 });
      expect(consume).toHaveBeenLastCalledWith(task.id, HEADER_TOKEN);
      expect(attach).not.toHaveBeenCalled();

      // Not the attach token shape (a 43-character CLI watch/control grant
      // included): no exemption, so the OAuth preValidation answers before the
      // route — 401 for a same-origin handshake, 403 without an Origin.
      consume.mockClear();
      for (const authorization of ["Bearer short", `Bearer ${"W".repeat(43)}`, `Basic ${HEADER_TOKEN}`]) {
        await expectWebSocketRejected(url, 401, { authorization, origin: "http://localhost:8787" });
        await expectWebSocketRejected(url, 403, { authorization });
      }
      expect(consume).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();

      // A valid header token attaches as its user.
      await expect(readRawWebSocketMessage(url, { authorization: `Bearer ${HEADER_TOKEN}` })).resolves.toBe("attached");
      expect(consume).toHaveBeenLastCalledWith(task.id, HEADER_TOKEN);
      expect(attach).toHaveBeenCalledTimes(1);

      const getTask = harness.store.getTask.bind(harness.store);
      vi.spyOn(harness.store, "getTask").mockImplementation(async id => {
        const saved = await getTask(id);
        return saved && id === task.id ? { ...saved, privateReviewQuestion: true } : saved;
      });
      attach.mockClear();
      expect(await rawWebSocketClose(url, { authorization: `Bearer ${HEADER_TOKEN}` }))
        .toEqual({ statusCode: 101, closeCode: 4404 });
      expect(attach).not.toHaveBeenCalled();
    } finally {
      await harness.close();
      vi.unstubAllGlobals();
    }
  });

  it("does not log the Authorization header of a request", async () => {
    // The real app's logger: run the request serializer it actually uses on a
    // request that carries the header, so a custom serializer added to
    // createServerApp that copies headers into the log turns this red.
    const harness = await createHarness();
    try {
      let logger: object | null = harness.app.log;
      let serializers: { req?: (request: unknown) => unknown } | undefined;
      while (logger && !serializers) {
        const symbol = Object.getOwnPropertySymbols(logger).find((candidate) => candidate.description === "pino.serializers");
        if (symbol) serializers = (logger as Record<symbol, typeof serializers>)[symbol];
        logger = Object.getPrototypeOf(logger) as object | null;
      }
      expect(serializers?.req, "the app logger has a request serializer").toBeTypeOf("function");
      const serialized = JSON.stringify(serializers!.req!({
        method: "GET",
        url: "/api/tasks/task-1/session",
        headers: { authorization: `Bearer ${HEADER_TOKEN}`, host: "ci-agent.example" },
        hostname: "ci-agent.example",
        ip: "127.0.0.1",
        socket: { remotePort: 40000 },
      }));
      expect(serialized).toContain("/api/tasks/task-1/session");
      expect(serialized).not.toContain(HEADER_TOKEN);
    } finally {
      await harness.close();
    }
    // Fastify's default serializer end to end, through a real log line.
    const lines: string[] = [];
    const { default: Fastify } = await import("fastify");
    const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => { lines.push(line); } } } });
    app.get("/api/tasks/:taskId/session", async () => "ok");
    await app.inject({ method: "GET", url: "/api/tasks/task-1/session", headers: { authorization: `Bearer ${HEADER_TOKEN}` } });
    await app.close();
    const log = lines.join("");
    expect(log).toContain("/api/tasks/task-1/session");
    expect(log).not.toContain(HEADER_TOKEN);
  });

  it("does not expose operator credentials in generated session URLs or CLI command values", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(createReviewInput());
    const runner = {
      startInteractive: vi.fn(() => createInteractiveProcess()),
      ensurePersistentContainer: vi.fn(),
      stopPersistentContainer: vi.fn(),
    };
    // Enforce, the only credential mode left after consolidation: the open runs
    // the real scope gate and injects the seeded system credential (enforce-fixture.ts).
    const config = enforceConfig(createConfig());
    await seedSystemCredentials(store);
    const { resolveCredentialAttribution, credentialScopeGate } = enforceSessionGate(store, config);
    const sessions = new SessionManager(store, config, runner as unknown as DockerAgentRunner,
      undefined, resolveCredentialAttribution, credentialScopeGate);

    const result = await sessions.open(task);

    expect(result.webUrl).toContain(`/web/tasks/${task.id}/terminal?token=`);
    expect(result.webUrl).not.toContain("operatorToken");
    expect(result.webUrl).not.toContain(OPERATOR_TOKEN);
    expect(result.cliCommand).toContain("ci-agent attach");
    expect(result.cliCommand).toContain("--url");
    expect(result.cliCommand).not.toContain("<OPERATOR_AUTH_TOKEN>");
    expect(result.cliCommand).not.toContain(OPERATOR_TOKEN);
    expect(result.itermUrl).toContain("iterm2:/command?c=");
    expect(result.itermUrl).not.toContain(OPERATOR_TOKEN);
  });

  it("renders terminal pages only for valid open session links", async () => {
    const harness = await createHarness();
    try {
      const task = await harness.store.createTask(createReviewInput());
      await harness.store.createSession(
        task.id,
        "codex",
        hashToken("session-token"),
        new Date(Date.now() + 60_000).toISOString(),
      );

      const ok = await harness.app.inject({
        method: "GET",
        url: `/web/tasks/${task.id}/terminal?token=session-token`,
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toContain("Task ");
      expect(ok.body).toContain("Terminal");
      expect(ok.body).toContain("token=session-token");
      expect(ok.body).toContain("/api/assets/xterm.js");
      expect(ok.body).toContain("new TerminalCtor");
      expect(ok.body).not.toContain("<pre id=\"terminal\">");

      const handlers = new Map<string, (event: { code?: number; reason?: string; data?: string }) => void>();
      const write = vi.fn();
      const send = vi.fn();
      const onData = vi.fn<(handler: (text: string) => void) => void>();
      const resize = vi.fn();
      const terminal = { options: { disableStdin: false }, open() {}, focus() {}, writeln() {},
        onData, onCursorMove() {}, onKey() {}, resize, write };
      const status = { textContent: "" };
      const element = { clientWidth: 800, clientHeight: 600, addEventListener() {} };
      const pageScript = ok.body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
      expect(pageScript).toBeDefined();
      const startPage = () => runInNewContext(pageScript!, {
        document: { getElementById: (id: string) => id === "terminal" ? element : status },
        location: { protocol: "https:", host: "ci-agent.example" },
        window: { Terminal: function () { return terminal; } },
        ResizeObserver: class { observe() {} },
        WebSocket: class {
          static readonly OPEN = 1;
          readonly readyState = 1;
          constructor(_url: string, protocol: string) { expect(protocol).toBe("ci-agent-terminal.v2"); }
          readonly send = send;
          addEventListener(event: string, handler: (input: { code?: number; reason?: string; data?: string }) => void) {
            handlers.set(event, handler);
          }
        },
      });
      startPage();
      handlers.get("open")!({});
      handlers.get("close")!({ code: 1011, reason: "Session attach failed" });
      expect(write).toHaveBeenLastCalledWith("\r\n终端未能启动。请在任务详情的运行过程查看启动日志和会话状态。\r\n");

      startPage();
      handlers.get("open")!({});
      const [type] = onData.mock.lastCall!;
      expect(status.textContent).toBe("preparing");
      expect(terminal.options.disableStdin).toBe(true);
      type("queued before readiness");
      expect(send).not.toHaveBeenCalled();
      handlers.get("message")!({ data: JSON.stringify({ type: "ready", size: { cols: 80, rows: 24 } }) });
      expect(status.textContent).toBe("ready");
      expect(terminal.options.disableStdin).toBe(false);
      expect(resize).toHaveBeenCalledWith(80, 24);
      handlers.get("message")!({ data: JSON.stringify({ type: "data", data: "agent output" }) });
      expect(write).toHaveBeenLastCalledWith("agent output", expect.any(Function));
      type("after readiness");
      expect(send.mock.calls).toEqual([[JSON.stringify({ type: "input", data: "after readiness" })]]);
      handlers.get("close")!({ code: 4409, reason: "custom_gateway_token_issue_failed" });
      expect(write).toHaveBeenLastCalledWith("\r\n自定义网关的代理令牌签发失败。请稍后开启新会话，或在 MR 中重新执行 /session open。\r\n");
      handlers.get("close")!({ code: 4409, reason: "copilot_token_issue_failed" });
      expect(write).toHaveBeenLastCalledWith("\r\nCopilot 代理令牌签发失败。请稍后开启新会话，或在 MR 中重新执行 /session open。\r\n");
      handlers.get("close")!({ code: 4409, reason: "unrelated" });
      expect(write).toHaveBeenLastCalledWith("\r\nDisconnected (4409).\r\n");


      const script = await harness.app.inject({
        method: "GET",
        url: "/api/assets/xterm.js",
      });
      expect(script.statusCode).toBe(200);
      expect(script.headers["content-type"]).toContain("application/javascript");
      expect(script.body).toContain("Terminal");
      expect(script.body).not.toContain("<!doctype html>");

      const styles = await harness.app.inject({
        method: "GET",
        url: "/api/assets/xterm.css",
      });
      expect(styles.statusCode).toBe(200);
      expect(styles.headers["content-type"]).toContain("text/css");
      expect(styles.body).toContain(".xterm");
      expect(styles.body).not.toContain("<!doctype html>");

      const missingToken = await harness.app.inject({
        method: "GET",
        url: `/web/tasks/${task.id}/terminal`,
      });
      expect(missingToken.statusCode).toBe(400);
      expect(missingToken.headers["content-type"]).toContain("text/html");
      expect(missingToken.body).toContain("Session token required");
      expect(missingToken.body).not.toContain("new WebSocket");

      const invalidToken = await harness.app.inject({
        method: "GET",
        url: `/web/tasks/${task.id}/terminal?token=wrong-token`,
      });
      expect(invalidToken.statusCode).toBe(401);
      expect(invalidToken.body).toContain("Session token invalid");
      expect(invalidToken.body).not.toContain("new WebSocket");

      const expiredTask = await harness.store.createTask(createReviewInput({ headSha: "expired-session" }));
      await harness.store.createSession(
        expiredTask.id,
        "codex",
        hashToken("expired-token"),
        new Date(Date.now() - 60_000).toISOString(),
      );
      const expired = await harness.app.inject({
        method: "GET",
        url: `/web/tasks/${expiredTask.id}/terminal?token=expired-token`,
      });
      expect(expired.statusCode).toBe(410);
      expect(expired.body).toContain("Session token expired");
      expect(expired.body).not.toContain("new WebSocket");

      const closedTask = await harness.store.createTask(createReviewInput({ headSha: "closed-session" }));
      await harness.store.createSession(
        closedTask.id,
        "codex",
        hashToken("closed-token"),
        new Date(Date.now() + 60_000).toISOString(),
      );
      await harness.store.closeSession(closedTask.id);
      const closed = await harness.app.inject({
        method: "GET",
        url: `/web/tasks/${closedTask.id}/terminal?token=closed-token`,
      });
      expect(closed.statusCode).toBe(410);
      expect(closed.body).toContain("Session is no longer active");
      expect(closed.body).not.toContain("new WebSocket");

      const missingSession = await harness.app.inject({
        method: "GET",
        url: "/web/tasks/missing-task/terminal?token=session-token",
      });
      expect(missingSession.statusCode).toBe(404);
      expect(missingSession.body).toContain("Session is no longer active");
      expect(missingSession.body).not.toContain("new WebSocket");
    } finally {
      await harness.close();
    }
  });

  it("reports skill registry admins from AGENT_AUTH_MANAGER_USERS", async () => {
    let gitlabUsername = "bob";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: `access-${gitlabUsername}`, refresh_token: "r", expires_in: 7200, scope: "api write_repository" });
      }
      if (url.endsWith("/api/v4/user")) {
        return Response.json({ id: gitlabUsername === "alice" ? 42 : 41, username: gitlabUsername });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    const oauth = {
      gitlabOAuthClientId: "client-id",
      gitlabOAuthClientSecret: "client-secret",
      gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    };
    const me = async (harness: Awaited<ReturnType<typeof createHarness>>, username: string) => {
      gitlabUsername = username;
      const start = await harness.app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const callback = await harness.app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(firstSetCookie(start)) },
      });
      const response = await harness.app.inject({
        method: "GET",
        url: "/api/auth/gitlab/me",
        headers: { cookie: cookieHeader(firstSetCookie(callback)) },
      });
      return response.json();
    };
    const skillRegistry = {} as SkillRegistry;
    try {
      const managed = await createHarness({ ...oauth, agentAuthManagerUsers: ["Alice"] }, undefined, { skillRegistry });
      try {
        expect(await me(managed, "alice")).toMatchObject({ skillRegistryEnabled: true, canAdminSkills: true });
        expect(await me(managed, "bob")).toMatchObject({ skillRegistryEnabled: true, canAdminSkills: false });
      } finally {
        await managed.close();
      }
      // An empty manager list keeps the registry on with no admin.
      const unmanaged = await createHarness({ ...oauth, agentAuthManagerUsers: [] }, undefined, { skillRegistry });
      try {
        expect(await me(unmanaged, "alice")).toMatchObject({ skillRegistryEnabled: true, canAdminSkills: false });
      } finally {
        await unmanaged.close();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lets only a system manager cancel the daily dependency sweep, through the profile's console hook (P2-6)", async () => {
    let gitlabUsername = "bob";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: `access-${gitlabUsername}`, refresh_token: "r", expires_in: 7200, scope: "api write_repository" });
      }
      if (url.endsWith("/api/v4/user")) {
        return Response.json({ id: gitlabUsername === "alice" ? 42 : 41, username: gitlabUsername });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    const harness = await createHarness({
      gitlabOAuthClientId: "client-id",
      gitlabOAuthClientSecret: "client-secret",
      gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
      agentAuthManagerUsers: ["alice"],
    });
    const signIn = async (username: string) => {
      gitlabUsername = username;
      const start = await harness.app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const callback = await harness.app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(firstSetCookie(start)) },
      });
      return cookieHeader(firstSetCookie(callback));
    };
    try {
      const sweep = await harness.store.createTask({
        trigger: "PROFILE_DEPENDENCY_SCAN",
        project: { id: 123, pathWithNamespace: "group/project-123" },
        agent: "codex",
        payload: { profileDependencyScan: { kind: "manifest-sweep" } },
        dedupeSuffix: "manifest-sweep",
      });
      const refused = { error: "依赖巡扫只能由系统管理员取消" };
      const origin = createConfig().publicBaseUrl;
      // A signed-in developer who is not a system manager is refused by the sweep gate, not the session guard.
      const bob = await harness.app.inject({ method: "POST", url: `/api/tasks/${sweep.id}/cancel`, headers: { cookie: await signIn("bob"), origin } });
      expect(bob.statusCode).toBe(403);
      expect(bob.json()).toEqual(refused);
      // A system manager passes the gate (whatever the cancel itself then answers).
      const alice = await harness.app.inject({ method: "POST", url: `/api/tasks/${sweep.id}/cancel`, headers: { cookie: await signIn("alice"), origin } });
      expect(alice.statusCode).not.toBe(403);
    } finally {
      await harness.close();
      vi.unstubAllGlobals();
    }
  });

  it("gates the read-only task watch route with the OAuth session and project Reporter access", async () => {
    let gitlabUsername = "reporter";
    const projectReads: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: `access-${gitlabUsername}`, refresh_token: "r", expires_in: 7200, scope: "api" });
      }
      // Session checks re-verify the stored token on every request, so the
      // identity must follow the bearer token, not the last login.
      const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("authorization") ?? "";
      const tokenUser = auth.includes("access-reporter") ? "reporter" : "guest";
      if (url.endsWith("/api/v4/user")) {
        return Response.json({ id: tokenUser === "reporter" ? 51 : 52, username: tokenUser });
      }
      if (url.includes("/api/v4/projects/")) {
        projectReads.push(url);
        if (url.includes("/members/all/")) return Response.json({ message: "404 Not found" }, { status: 404 });
        const level = auth.includes("access-reporter") ? 20 : auth.includes("access-guest") ? 10 : 0;
        return Response.json({ id: 123, permissions: { project_access: level ? { access_level: level } : null, group_access: null } });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    const harness = await createHarness({
      gitlabOAuthClientId: "client-id",
      gitlabOAuthClientSecret: "client-secret",
      gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    });
    const login = async (username: string) => {
      gitlabUsername = username;
      const start = await harness.app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const callback = await harness.app.inject({
        method: "GET",
        url: `/api/auth/gitlab/callback?code=code&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookieHeader(firstSetCookie(start)) },
      });
      return cookieHeader(firstSetCookie(callback));
    };
    try {
      const task = await harness.store.createTask(createReviewInput());
      await harness.store.addLog(task.id, "system", "watch-visible-line");
      const getLogPage = vi.spyOn(harness.store, "getLogPage");
      const watch = (taskId: string, cookie?: string) => harness.app.inject({
        method: "GET",
        url: `/api/tasks/${taskId}/watch`,
        headers: cookie ? { cookie } : {},
      });

      const anonymous = await watch(task.id);
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.body).not.toContain("watch-visible-line");
      // A CLI bearer skips the cookie gate but must be an issued task:watch
      // pairing grant; an unknown one is rejected before any log is read.
      const bearer = await harness.app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}/watch`,
        headers: { authorization: `Bearer ${"a".repeat(43)}` },
      });
      expect(bearer.statusCode).toBe(401);
      expect(bearer.json()).toEqual({ error: "CLI watch grant expired or invalid" });
      expect(bearer.body).not.toContain("watch-visible-line");

      const guest = await login("guest");
      const denied = await watch(task.id, guest);
      expect(denied.statusCode).toBe(404);
      expect(denied.json()).toEqual({ error: "Task not found" });
      const missing = await watch("00000000-0000-4000-8000-000000000000", guest);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual(denied.json());
      expect(getLogPage).not.toHaveBeenCalled();

      const reporter = await login("reporter");
      const allowed = await watch(task.id, reporter);
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json()).toMatchObject({
        logs: [{ message: "watch-visible-line", sequence: "1" }],
        cursor: "1",
        hasMore: false,
        control: { mode: "AUTO", capabilities: { watch: true, takeover: false } },
      });
      expect(projectReads.length).toBeGreaterThan(0);
    } finally {
      await harness.close();
      vi.unstubAllGlobals();
    }
  });

  it("uses an audited GitLab OAuth manager session for artifact registry writes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fe-agent-artifact-auth-"));
    let gitlabUsername = "bob";
    let gitlabScope = "api write_repository";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return Response.json({
          access_token: `access-${gitlabUsername}`,
          refresh_token: `refresh-${gitlabUsername}`,
          expires_in: 7200,
          scope: gitlabScope,
        });
      }
      if (url.endsWith("/api/v4/user")) {
        return Response.json({ id: gitlabUsername === "alice" ? 42 : 41, username: gitlabUsername });
      }
      if (url.endsWith("/oauth/revoke")) return new Response(null, { status: 200 });
      throw new Error(`unexpected request: ${url}`);
    }));
    try {
      const artifacts = new ArtifactService({
        root,
        connectTimeoutMs: 1000,
        syncTimeoutMs: 1000,
        allowHttp: true,
        sweepIntervalMs: 0,
      });
      await artifacts.init();
      const noOauthHarness = await createHarness(
        {
          artifactRoot: root,
          artifactAllowHttp: true,
          artifactManagerUsers: ["alice"],
        },
        artifacts,
      );
      try {
        const oauthRequired = await noOauthHarness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/sources",
          headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
          payload: {},
        });
        expect(oauthRequired.statusCode).toBe(503);
        expect(oauthRequired.json()).toMatchObject({
          code: "unavailable",
          message: "GitLab OAuth is required for artifact source management",
        });
        const listOauthRequired = await noOauthHarness.app.inject({
          method: "GET",
          url: "/api/artifacts/v1/sources",
          headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
        });
        expect(listOauthRequired.statusCode).toBe(503);
        expect(listOauthRequired.json()).toMatchObject({ code: "unavailable" });
      } finally {
        await noOauthHarness.close();
      }
      const harness = await createHarness(
        {
          artifactRoot: root,
          artifactAllowHttp: true,
          artifactManagerUsers: ["Alice"],
          gitlabOAuthClientId: "client-id",
          gitlabOAuthClientSecret: "client-secret",
          gitlabUserTokenEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
        },
        artifacts,
      );
      try {
        const body = {
          sourceId: "dce6",
          kind: "design-source",
          format: "sketch",
          url: "https://files.example.test/design.sketch",
          aliases: ["d9e18f58-c54d-480f-9e7e-97003dcc055a"],
          checkMethod: "hash",
          intervalMs: 0,
          enabled: true,
        };

        const anonymous = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/sources",
          headers: { origin: createConfig().publicBaseUrl },
          payload: body,
        });
        expect(anonymous.statusCode).toBe(401);
        expect(anonymous.json()).toMatchObject({ code: "unauthorized" });

        const operatorToken = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/sources",
          headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, origin: createConfig().publicBaseUrl },
          payload: body,
        });
        expect(operatorToken.statusCode).toBe(401);
        expect(operatorToken.json()).toMatchObject({ code: "unauthorized" });
        for (const request of [
          { method: "GET", url: "/api/artifacts/v1/sources" },
          { method: "DELETE", url: "/api/artifacts/v1/sources/dce6" },
          { method: "POST", url: "/api/artifacts/v1/gc", payload: { dryRun: true } },
        ] as const) {
          const response = await harness.app.inject({
            ...request,
            headers: {
              authorization: `Bearer ${OPERATOR_TOKEN}`,
              origin: createConfig().publicBaseUrl,
            },
          });
          expect(response.statusCode, `${request.method} ${request.url}`).toBe(401);
          expect(response.json()).toMatchObject({ code: "unauthorized" });
        }

        const login = async (): Promise<string> => {
          const start = await harness.app.inject({ method: "GET", url: "/api/auth/gitlab/start" });
          const state = new URL(start.headers.location!).searchParams.get("state")!;
          const callback = await harness.app.inject({
            method: "GET",
            url: `/api/auth/gitlab/callback?code=code&state=${encodeURIComponent(state)}`,
            headers: { cookie: cookieHeader(firstSetCookie(start)) },
          });
          return cookieHeader(firstSetCookie(callback));
        };

        const bobCookie = await login();
        const bobMe = await harness.app.inject({
          method: "GET",
          url: "/api/auth/gitlab/me",
          headers: { cookie: bobCookie },
        });
        expect(bobMe.json()).toMatchObject({ canManageArtifacts: false });
        const nonManager = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/sources",
          headers: { cookie: bobCookie, origin: createConfig().publicBaseUrl },
          payload: body,
        });
        expect(nonManager.statusCode).toBe(403);
        expect(nonManager.json()).toMatchObject({ code: "forbidden" });
        const nonManagerList = await harness.app.inject({
          method: "GET",
          url: "/api/artifacts/v1/sources",
          headers: { cookie: bobCookie },
        });
        expect(nonManagerList.statusCode).toBe(403);
        expect(nonManagerList.json()).toMatchObject({ code: "forbidden" });
        await expect(harness.store.listAuditEvents({ projectId: 0 })).resolves.toEqual([]);

        gitlabUsername = "alice";
        gitlabScope = "read_api";
        const readOnlyAliceCookie = await login();
        const readOnlyList = await harness.app.inject({
          method: "GET",
          url: "/api/artifacts/v1/sources",
          headers: { cookie: readOnlyAliceCookie },
        });
        expect(readOnlyList.statusCode).toBe(403);
        expect(readOnlyList.json()).toMatchObject({
          code: "forbidden",
          message: "GitLab write authorization required",
        });
        const readOnlyMe = await harness.app.inject({
          method: "GET",
          url: "/api/auth/gitlab/me",
          headers: { cookie: readOnlyAliceCookie },
        });
        expect(readOnlyMe.json()).toMatchObject({ canManageArtifacts: false });

        gitlabScope = "api write_repository";
        const aliceCookie = await login();
        const managerMe = await harness.app.inject({
          method: "GET",
          url: "/api/auth/gitlab/me",
          headers: { cookie: aliceCookie },
        });
        expect(managerMe.json()).toMatchObject({ canManageArtifacts: true });
        const createSource = vi.spyOn(artifacts, "createSource");
        vi.spyOn(harness.store, "createAuditEvent").mockRejectedValueOnce(new Error("audit unavailable"));
        const auditUnavailable = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/sources",
          headers: { cookie: aliceCookie, origin: createConfig().publicBaseUrl },
          payload: body,
        });
        expect(auditUnavailable.statusCode).toBe(503);
        expect(auditUnavailable.json()).toMatchObject({
          code: "unavailable",
          message: "Artifact source audit is unavailable",
        });
        expect(createSource).not.toHaveBeenCalled();

        const managerOk = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/sources",
          headers: { cookie: aliceCookie, origin: createConfig().publicBaseUrl },
          payload: body,
        });
        expect(managerOk.statusCode).toBe(201);
        expect(managerOk.json()).toMatchObject({ sourceId: "dce6" });

        const list = await harness.app.inject({
          method: "GET",
          url: "/api/artifacts/v1/sources",
          headers: { cookie: aliceCookie },
        });
        expect(list.statusCode).toBe(200);
        expect(list.json()).toMatchObject({
          sources: [{ sourceId: "dce6", generation: 0 }],
        });

        const rejectedDeleteOrigin = await harness.app.inject({
          method: "DELETE",
          url: "/api/artifacts/v1/sources/dce6",
          headers: { cookie: aliceCookie, origin: "https://evil.example" },
        });
        expect(rejectedDeleteOrigin.statusCode).toBe(403);
        expect(rejectedDeleteOrigin.json()).toMatchObject({ code: "forbidden" });

        const rejectedGcOrigin = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/gc",
          headers: { cookie: aliceCookie, origin: "https://evil.example" },
          payload: { dryRun: true },
        });
        expect(rejectedGcOrigin.statusCode).toBe(403);
        expect(rejectedGcOrigin.json()).toMatchObject({ code: "forbidden" });

        const invalidGc = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/gc",
          headers: { cookie: aliceCookie, origin: createConfig().publicBaseUrl },
          payload: { dryRun: "yes" },
        });
        expect(invalidGc.statusCode).toBe(400);
        expect(invalidGc.json()).toMatchObject({ code: "invalid-request" });

        vi.spyOn(artifacts, "syncSource").mockResolvedValue({
          ...body,
          kind: "design-source" as const,
          format: "sketch" as const,
          checkMethod: "hash" as const,
          generation: 1,
          createdAt: "2026-08-20T00:00:00.000Z",
          updatedAt: "2026-08-20T00:00:00.000Z",
        });
        const sync = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/sources/dce6/sync",
          headers: { cookie: aliceCookie, origin: createConfig().publicBaseUrl },
        });
        expect(sync.statusCode).toBe(200);

        const gc = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/gc",
          headers: { cookie: aliceCookie, origin: createConfig().publicBaseUrl },
          payload: { dryRun: true },
        });
        expect(gc.statusCode).toBe(200);
        expect(gc.json()).toMatchObject({
          dryRun: true,
          snapshotHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          scanned: { count: 0, bytes: 0 },
          deleted: { count: 0, bytes: 0 },
          capabilities: { scanned: { count: 0, bytes: 0 } },
        });
        const gcExecute = await harness.app.inject({
          method: "POST",
          url: "/api/artifacts/v1/gc",
          headers: { cookie: aliceCookie, origin: createConfig().publicBaseUrl },
          payload: { dryRun: false, expectedSnapshot: gc.json().snapshotHash },
        });
        expect(gcExecute.statusCode).toBe(200);
        expect(gcExecute.json()).toMatchObject({
          dryRun: false,
          snapshotHash: gc.json().snapshotHash,
        });

        const deleted = await harness.app.inject({
          method: "DELETE",
          url: "/api/artifacts/v1/sources/dce6",
          headers: { cookie: aliceCookie, origin: createConfig().publicBaseUrl },
        });
        expect(deleted.statusCode).toBe(200);
        expect(deleted.json()).toMatchObject({ deleted: { sourceId: "dce6" } });

        // Sorted rather than taken in list order: all five rows land in the
        // same millisecond, so their relative order is decided by the uuid
        // tiebreak and is not something this test is about.
        const audited = [...await harness.store.listAuditEvents({ projectId: 0 })]
          .sort((a, b) => `${a.action}:${a.artifactId}`.localeCompare(`${b.action}:${b.artifactId}`));
        expect(audited).toMatchObject([
          {
            actor: { gitlabUserId: 42, username: "alice" },
            action: "artifact_gc",
            result: "authorized",
            artifactId: "gc:dry-run",
          },
          {
            actor: { gitlabUserId: 42, username: "alice" },
            action: "artifact_gc",
            result: "authorized",
            artifactId: "gc:execute",
          },
          {
            actor: { gitlabUserId: 42, username: "alice" },
            action: "artifact_source_delete",
            result: "authorized",
            artifactId: "dce6",
          },
          {
            actor: { gitlabUserId: 42, username: "alice" },
            action: "artifact_source_sync",
            result: "authorized",
            artifactId: "dce6",
          },
          {
            actor: { gitlabUserId: 42, username: "alice" },
            action: "artifact_source_upsert",
            result: "authorized",
            artifactId: "dce6",
          },
        ]);
      } finally {
        await harness.close();
      }
    } finally {
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function createHarness(
  configOverrides: Partial<AppConfig> = {},
  artifacts?: ArtifactService,
  extra: Pick<Parameters<typeof createServerApp>[0], "skillRegistry"> = {},
): Promise<{
  app: Awaited<ReturnType<typeof createServerApp>>;
  close: () => Promise<void>;
  store: InMemoryStore;
  queue: ReturnType<typeof createQueue>;
  runner: ReturnType<typeof createRunner>;
  sessions: ReturnType<typeof createSessions>;
}> {
  const config = { ...createConfig(), ...configOverrides };
  const store = new InMemoryStore();
  const queue = createQueue();
  const runner = createRunner();
  const sessions = createSessions();
  const app = await createEnforceServerApp({
    config,
    store,
    queue,
    runner: runner as unknown as DockerAgentRunner,
    sessions: sessions as unknown as SessionManager,
    artifacts,
    ...extra,
  });
  return {
    app,
    close: async () => {
      await app.close();
    },
    store,
    queue,
    runner,
    sessions,
  };
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): Pick<DockerAgentRunner, "ensurePersistentContainer" | "stopPersistentContainer"> {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    stopPersistentContainer: vi.fn(async () => undefined),
  };
}

function createSessions(): Pick<
  SessionManager,
  "attach" | "close" | "closeUserSessions" | "consumeCliToken" | "setAuthorizationValidator"
> {
  return {
    attach: vi.fn(async (_taskId, _token, socket) => {
      socket.send("attached");
    }),
    close: vi.fn(async () => undefined),
    closeUserSessions: vi.fn(async () => undefined),
    consumeCliToken: vi.fn(async () => 42),
    setAuthorizationValidator: vi.fn(),
  };
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    webhookSecret: WEBHOOK_SECRET,
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mergeRequestReviewTrigger: "assignee",
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

function createReviewInput(overrides: Partial<ReturnType<typeof createReviewInputBase>> = {}) {
  return { ...createReviewInputBase(), ...overrides };
}

function createReviewInputBase() {
  return {
    trigger: "MR_ASSIGNED_REVIEW" as const,
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
    },
    agent: "codex" as const,
    payload: assignedMergeRequestPayload(),
    headSha: "sha-1",
    generation: 1,
  };
}

function assignedMergeRequestPayload(): GitLabWebhookPayload {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project: {
      id: 123,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: {
      iid: 45,
      title: "Add feature",
      state: "opened",
      action: "update",
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: "sha-1" },
      target_project_id: 123,
      source: {
        path_with_namespace: "group/project",
        web_url: "https://gitlab.example/group/project",
        default_branch: "main",
      },
      target: {
        path_with_namespace: "group/project",
        web_url: "https://gitlab.example/group/project",
        default_branch: "main",
      },
    },
    changes: {
      assignees: { current: [{ username: "labmate" }] },
    },
  };
}

function firstSetCookie(response: { headers: OutgoingHttpHeaders }): string {
  const header = response.headers["set-cookie"];
  const cookie = Array.isArray(header) ? header[0] : header;
  if (typeof cookie !== "string" || !cookie) {
    throw new Error("set-cookie header missing");
  }
  return cookie;
}

function cookieHeader(setCookie: string): string {
  return setCookie.split(";")[0] ?? setCookie;
}

function createInteractiveProcess() {
  return {
    on: vi.fn(),
    off: vi.fn(),
    write: vi.fn(),
    terminate: vi.fn(),
  };
}

function websocketBaseUrl(address: string | AddressInfo | null): string {
  if (!address || typeof address === "string") {
    throw new Error("server did not expose an address");
  }
  return `ws://127.0.0.1:${address.port}`;
}

async function expectWebSocketRejected(
  url: string,
  statusCode: number,
  headers: Record<string, string> = {},
): Promise<void> {
  const result = await rawWebSocketRequest(url, headers);
  expect(result.statusCode).toBe(statusCode);
}

async function readRawWebSocketMessage(url: string, headers: Record<string, string>): Promise<string> {
  const result = await rawWebSocketRequest(url, headers);
  if (result.statusCode !== 101) {
    throw new Error(`websocket rejected with ${result.statusCode}`);
  }
  if (result.message === undefined) {
    throw new Error("websocket message missing");
  }
  return result.message;
}

async function rawWebSocketRequest(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; message?: string; protocol?: string }> {
  const parsed = new URL(url);
  let protocol: string | undefined;
  return new Promise((resolve, reject) => {
    const socket = createConnection(Number(parsed.port), parsed.hostname);
    let buffer = Buffer.alloc(0);
    let statusCode: number | undefined;
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("websocket response timed out"));
    }, 1000);
    const finish = (result: { statusCode: number; message?: string }) => {
      clearTimeout(timeout);
      socket.removeAllListeners();
      socket.destroy();
      resolve(protocol === undefined ? result : { ...result, protocol });
    };
    const fail = (error: Error) => {
      clearTimeout(timeout);
      socket.removeAllListeners();
      socket.destroy();
      reject(error);
    };
    socket.once("error", fail);
    socket.once("connect", () => {
      const requestHeaders = [
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
        `Host: ${parsed.host}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      ];
      socket.write(`${requestHeaders.join("\r\n")}\r\n\r\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (statusCode === undefined) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
          return;
        }
        const header = buffer.subarray(0, headerEnd).toString("utf8");
        const statusMatch = header.match(/^HTTP\/1\.1 (\d+)/);
        if (!statusMatch) {
          fail(new Error("websocket response status missing"));
          return;
        }
        statusCode = Number(statusMatch[1]);
        protocol = header.match(/^Sec-WebSocket-Protocol:\s*(.+)$/im)?.[1]?.trim();
        buffer = buffer.subarray(headerEnd + 4);
        if (statusCode !== 101) {
          finish({ statusCode });
          return;
        }
      }
      const message = readServerTextFrame(buffer);
      if (message !== undefined) {
        finish({ statusCode, message });
      }
    });
  });
}

/** Opens a WebSocket and reports the HTTP status and, after 101, the close code of the first frame. */
async function rawWebSocketClose(url: string, headers: Record<string, string> = {}): Promise<{ statusCode: number; closeCode?: number }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = createConnection(Number(parsed.port), parsed.hostname);
    let buffer = Buffer.alloc(0);
    let statusCode: number | undefined;
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("websocket response timed out")); }, 1000);
    const finish = (result: { statusCode: number; closeCode?: number }) => {
      clearTimeout(timeout);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
    socket.once("connect", () => {
      socket.write([
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1`, `Host: ${parsed.host}`, "Connection: Upgrade", "Upgrade: websocket",
        "Sec-WebSocket-Version: 13", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      ].join("\r\n") + "\r\n\r\n");
    });
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (statusCode === undefined) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        statusCode = Number(buffer.subarray(0, headerEnd).toString("utf8").match(/^HTTP\/1\.1 (\d+)/)?.[1]);
        buffer = buffer.subarray(headerEnd + 4);
        if (statusCode !== 101) return finish({ statusCode });
      }
      if (buffer.length < 4) return;
      const opcode = buffer[0]! & 0x0f;
      finish(opcode === 8 ? { statusCode, closeCode: buffer.readUInt16BE(2) } : { statusCode });
    });
  });
}

function readServerTextFrame(buffer: Buffer): string | undefined {
  if (buffer.length < 2) {
    return undefined;
  }
  const opcode = buffer[0] & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) {
      return undefined;
    }
    length = buffer.readUInt16BE(2);
    offset = 4;
  }
  if (length === 127) {
    throw new Error("large websocket frames are not supported in this test");
  }
  if (buffer.length < offset + length) {
    return undefined;
  }
  if (opcode !== 1) {
    throw new Error(`expected text frame, got opcode ${opcode}`);
  }
  return buffer.subarray(offset, offset + length).toString("utf8");
}
