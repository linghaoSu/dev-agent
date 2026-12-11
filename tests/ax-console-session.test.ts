import { EventEmitter } from "node:events";
// @ts-expect-error the ws dependency ships no type declarations in this repo.
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerApp } from "../apps/server/src/app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { InteractiveSessionRuntime } from "../apps/server/src/ports/interactive-session-runtime.ts";
import { GitLabUserAuth, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { SessionManager } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { createSecretRedactor } from "../packages/shared/src/index.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabMergeRequestDetails, GitLabMergeRequestDiffVersion, GitLabMergeRequestNote } from "../packages/gitlab/src/index.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { confirmedAxBusinessTask } from "./helpers/ax-console-session.ts";

afterEach(() => vi.restoreAllMocks());

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return { port: 8787, publicBaseUrl: "https://ci-agent.example", gitlabUrl: "https://gitlab.example",
    gitlabToken: "synthetic-bot-token", botUsername: "synthetic-bot", ignoredUsers: [], mrAutoFixEnabled: false,
    agentGitUserName: "synthetic-user", agentGitUserEmail: "synthetic@example.com",
    defaultAgent: "codex", runnerImage: "synthetic:test", workspaceRoot: "/tmp/synthetic", defaultBranch: "main",
    runnerBackend: "ax", gitlabOAuthClientId: "synthetic-client",
    gitlabOAuthClientSecret: "synthetic-secret", gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64"), ...overrides };
}
function user(id = 1, username = "alice"): AuthenticatedGitLabUser {
  return { id, username, scopes: ["api", "write_repository"], accessToken: `synthetic-${username}-token`,
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString() };
}
class Process extends EventEmitter {
  readonly write = vi.fn();
  readonly terminate = vi.fn(async () => { this.emit("close"); });
}
class Socket extends EventEmitter {
  readonly send = vi.fn();
  readonly close = vi.fn();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(overrides: Partial<AppConfig> = {}, options: { adapter?: boolean; native?: boolean } = {}) {
  const receipts = new Set<string>();
  const consumeAxMrSessionNote = vi.fn(async (projectId: number, iid: number, noteId: number) => {
    const key = JSON.stringify([projectId, iid, noteId]);
    if (receipts.has(key)) return false;
    receipts.add(key);
    return true;
  });
  const cfg = config(overrides);
  const store = Object.assign(new InMemoryStore(), { consumeAxMrSessionNote });
  const source = options.native ? await store.createTask({
    trigger: "SLASH_REVIEW", agent: "codex", project: { id: 123, pathWithNamespace: "test/ax" },
    mergeRequest: { iid: 45, title: "Synthetic business task", sourceBranch: "feature", targetBranch: "main" },
    headSha: "a".repeat(40), payload: { runnerSubstrateReview: true },
  }) : undefined;
  const task = source ? await store.updateTask(source.id, { status: "COMPLETED", startedAt: new Date().toISOString() })
    : await confirmedAxBusinessTask(store);
  const process = new Process(), runner = { startInteractive: vi.fn() } as unknown as AgentRunner;
  const proxy = createProxyTaskTokenService(store);
  const start = vi.fn(async () => ({ process, redactor: createSecretRedactor([]) }));
  const readTerminalSize = vi.fn<NonNullable<InteractiveSessionRuntime["readTerminalSize"]>>()
    .mockResolvedValue(undefined);
  const sessions = options.native ? new SessionManager(store, cfg, runner,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      acceptsProject: id => id === 123, start, close: vi.fn(async () => {}),
    }) : createEnforceSessionManager(store, cfg, runner, undefined, undefined, undefined, proxy,
    options.adapter === false ? undefined : { start, readTerminalSize });
  const userAuth = new GitLabUserAuth(cfg, store);
  let signedIn: AuthenticatedGitLabUser | undefined = user();
  vi.spyOn(userAuth, "authenticate").mockImplementation(async () => signedIn);
  const access = vi.spyOn(userAuth, "hasProjectAccess").mockResolvedValue(true);
  const authenticateUserId = vi.spyOn(userAuth, "authenticateUserId").mockImplementation(async (id) => signedIn?.id === id ? signedIn : undefined);
  const getMergeRequestNote = vi.fn<(...args: [number | string, number, number | string]) => Promise<GitLabMergeRequestNote>>();
  const createMergeRequestNote = vi.fn(async () => ({ id: 45 }));
  const mr: GitLabMergeRequestDetails = { id: 1045, iid: task.mergeRequest!.iid, project_id: 123, source_branch: "feature", target_branch: "main", state: "opened", sha: task.headSha };
  const getMergeRequest = vi.fn(async (): Promise<GitLabMergeRequestDetails> => ({ ...mr }));
  const diffVersion: GitLabMergeRequestDiffVersion = { id: 401, merge_request_id: 1045, head_commit_sha: task.headSha!,
    base_commit_sha: "b".repeat(40), start_commit_sha: "c".repeat(40), state: "collected",
    created_at: new Date(Date.now() - 60_000).toISOString() };
  const listMergeRequestDiffVersions = vi.fn(async () => [diffVersion]);
  const factory = vi.fn((_token: string) => ({ getMergeRequest }));
  const queue = { enqueue: vi.fn(), enqueueReportRetry: vi.fn(), start: vi.fn(), close: vi.fn() } as unknown as TaskQueueAdapter;
  // The session manager above switched cfg to enforce, so the app gets the gate too.
  const app = await createEnforceServerApp({ config: cfg, store, queue, runner, sessions, userAuth,
    gitlabClient: { createMergeRequestNote, getMergeRequestNote, listMergeRequestDiffVersions, getMergeRequest: async () => ({ ...mr }) },
    gitlabUserClientFactory: factory as unknown as NonNullable<Parameters<typeof createServerApp>[0]["gitlabUserClientFactory"]> });
  const post = (action: "open" | "close", payload: Record<string, unknown> = {}, origin = cfg.publicBaseUrl) => app.inject({
    method: "POST", url: `/api/tasks/${task.id}/session/${action}`, payload, headers: { origin, cookie: "synthetic-test-cookie" },
  });
  const commandPayload = (note: string, id = 1) => ({
    object_kind: "note", event_type: "note", user: { id, username: id === 1 ? "alice" : "bob" },
    project: { id: 123, path_with_namespace: "test/ax" }, object_attributes: { id: 301, note },
    merge_request: { iid: 45, title: "Synthetic business task", state: "opened",
      source_branch: "feature", target_branch: "main", last_commit: { id: task.headSha } },
  });
  const command = (note: string, id = 1) => app.inject({
    method: "POST", url: "/gitlab/webhook", headers: { "x-gitlab-token": "synthetic-webhook" },
    payload: commandPayload(note, id),
  });
  return { app, store, task, sessions, process, runner, proxy, start, access, factory, getMergeRequest, mr, post,
    command, commandPayload, authenticateUserId, createMergeRequestNote, getMergeRequestNote, listMergeRequestDiffVersions, diffVersion, readTerminalSize,
    setUser: (next: AuthenticatedGitLabUser | undefined) => { signedIn = next; } };
}

describe("Substrate task console and GitLab Session alias", () => {
  it("keeps only owned native terminal sockets alive without writing input or delaying the warning", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: [], webhookSecret: "synthetic-webhook" }, { native: true });
    const signedIn = user();
    const terminal = Object.assign(new Socket(), { ping: vi.fn() });
    const second = Object.assign(new Socket(), { ping: vi.fn() });
    const foreign = Object.assign(new Socket(), { ping: vi.fn() });
    const warning = { generation: "014256cb-05a5-4d25-bde3-1a175818113c", sequence: 0, closeAt: null as number | null };
    Object.assign(f.process, { getIdleWarning: () => warning });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      f.setUser(signedIn);
      expect((await f.post("open")).statusCode).toBe(200);
      await f.sessions.attach(f.task.id, user(2, "bob"), foreign);
      await f.sessions.attach(f.task.id, signedIn, terminal, { terminalProtocol: "ci-agent-terminal.v2" });
      await f.sessions.attach(f.task.id, signedIn, second, { terminalProtocol: "ci-agent-terminal.v2" });
      vi.advanceTimersByTime(30_000);
      expect(terminal.ping).toHaveBeenCalledTimes(1);
      expect(second.ping).toHaveBeenCalledTimes(1);
      expect(foreign.ping).not.toHaveBeenCalled();

      terminal.emit("close");
      vi.advanceTimersByTime(14.5 * 60_000);
      expect(terminal.ping).toHaveBeenCalledTimes(1);
      expect(second.ping).toHaveBeenCalledTimes(30);
      expect(f.process.write).not.toHaveBeenCalled();
      warning.sequence = 1;
      warning.closeAt = Date.now() + 5 * 60_000;
      f.process.emit("idleWarning");
      const frame = second.send.mock.calls.at(-1)?.[0];
      expect(typeof frame === "string" ? JSON.parse(frame) : undefined).toMatchObject({ type: "data", idleWarning: { ...warning } });

      const time = vi.spyOn(Date, "now").mockReturnValue(Date.parse(signedIn.accessTokenExpiresAt));
      try {
        vi.advanceTimersByTime(30_000);
        expect(second.close).toHaveBeenCalledWith(4403, "Session authorization expired");
        expect(second.ping).toHaveBeenCalledTimes(30);
      } finally { time.mockRestore(); }
    } finally {
      vi.useRealTimers();
      await f.sessions.close(f.task.id);
      await f.app.close();
    }
  });

  it("denies native terminal input and output as soon as the OAuth grant expires", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: [], webhookSecret: "synthetic-webhook" }, { native: true });
    const signedIn = user(), terminal = new Socket();
    try {
      f.setUser(signedIn);
      expect((await f.post("open")).statusCode).toBe(200);
      await f.sessions.attach(f.task.id, signedIn, terminal);
      expect(f.start).toHaveBeenCalledTimes(1);
      f.process.emit("data", "Before the expiry");
      expect(terminal.send).toHaveBeenCalledWith("Before the expiry");

      // Advance the expiry read without executing the scheduled cleanup callback.
      const time = vi.spyOn(Date, "now").mockReturnValue(Date.parse(signedIn.accessTokenExpiresAt));
      try {
        f.process.emit("data", "After the expiry");
        terminal.emit("message", "Blocked input");
        expect(terminal.close).toHaveBeenCalledWith(4403, "Session authorization expired");
        expect(terminal.send).not.toHaveBeenCalledWith("After the expiry");
        expect(f.process.write).not.toHaveBeenCalled();
      } finally { time.mockRestore(); }
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("reuse one opening for the same owner and reject a different user before attach", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: [], webhookSecret: "synthetic-webhook" }, { native: true });
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const original = await f.store.getSession(f.task.id);
      expect(original).toMatchObject({ status: "OPEN", gitlabUserId: 1 });
      expect((await f.command("/session open")).json()).toMatchObject({ status: "session_opened", taskId: f.task.id });
      expect((await f.store.getSession(f.task.id))?.id).toBe(original?.id);
      const unauthorized = new Socket();
      await f.sessions.attach(f.task.id, user(2, "bob"), unauthorized);
      expect(unauthorized.close).toHaveBeenCalledWith(4403, "Session belongs to another GitLab user");
      expect(f.start).not.toHaveBeenCalled();
      const terminal = new Socket();
      await f.sessions.attach(f.task.id, user(), terminal);
      expect(f.start).toHaveBeenCalledTimes(1);
      expect(f.runner.startInteractive).not.toHaveBeenCalled();

      f.process.emit("close");
      expect(terminal.close).toHaveBeenCalledWith(1000, "Session closed");
      await vi.waitFor(async () => expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED"));
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });
  it("keeps native close, status and URL private after rollout is disabled", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: [], webhookSecret: "synthetic-webhook" }, { native: true });
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const opening = (await f.store.getSession(f.task.id))!;
      const authHeaders = { cookie: "synthetic-test-cookie" };
      const taskUrl = `/api/tasks/${f.task.id}`;
      const terminalUrl = `/web/tasks/${f.task.id}/terminal`;
      vi.spyOn(f.sessions, "substrateSessionsAvailable").mockReturnValue(false);
      const priorOpeningId = "dc4e9d58-4ade-439e-84df-001360da7a90";
      await f.store.createAuditEvent({ taskId: f.task.id, projectId: f.task.project.id,
        action: "session_close", source: "system", result: "expired", detail: JSON.stringify({ sessionId: priorOpeningId }) });

      f.setUser(user(2, "bob"));
      const deniedClose = await f.command("/session close", 2);
      expect(deniedClose.json()).toEqual({ status: "session_close_skipped", reason: "oauth_session_owner_required" });
      const deniedUrl = await f.command("/session url", 2);
      expect(deniedUrl.json()).toEqual({ status: "session_url_posted", active: false });
      const deniedConsoleClose = await f.post("close", { sessionId: opening.id });
      expect(deniedConsoleClose.statusCode).toBe(403);
      const deniedTerminal = await f.app.inject({ url: terminalUrl, headers: authHeaders });
      expect(deniedTerminal.statusCode).toBe(404);
      const status = await f.app.inject({ url: taskUrl, headers: authHeaders });
      expect(status.statusCode).toBe(200);
      expect(status.json()).not.toHaveProperty("session");
      expect(status.json()).not.toHaveProperty("sessionTerminalOpen");
      for (const response of [deniedClose, deniedUrl, deniedConsoleClose, deniedTerminal, status]) {
        expect(response.body).not.toContain(opening.id);
        expect(response.body).not.toContain(priorOpeningId);
      }
      expect(await f.store.getSession(f.task.id)).toMatchObject({ id: opening.id, status: "OPEN" });

      f.setUser(user());
      const ownerStatus = await f.app.inject({ url: taskUrl, headers: authHeaders });
      expect(ownerStatus.json().session).toMatchObject({ id: opening.id, status: "OPEN" });
      expect(ownerStatus.body).not.toContain(priorOpeningId);
      const ownerUrl = await f.command("/session url");
      expect(ownerUrl.json()).toEqual({ status: "session_url_posted", taskId: f.task.id, webUrl: `https://ci-agent.example${terminalUrl}` });
      expect((await f.app.inject({ url: terminalUrl, headers: authHeaders })).statusCode).toBe(200);

      const disabledNativeRuntime = new Socket();
      await f.sessions.attach(f.task.id, user(), disabledNativeRuntime);
      expect(disabledNativeRuntime.close).toHaveBeenCalledWith(1011, "Substrate Session runtime is unavailable");
      expect(f.runner.startInteractive).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();

      expect((await f.command("/session close")).json()).toEqual({ status: "session_closed", taskId: f.task.id });
      expect(await f.store.getSession(f.task.id)).toMatchObject({ id: opening.id, status: "CLOSED" });
      expect((await f.command("/session url")).json()).not.toHaveProperty("webUrl");
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });
});

describe("MR AX /session open", () => {
  const realNote = { id: 301, body: "/session open", author: { id: 1, username: "alice" }, system: false };

  it("opens once for the verified commenter even if the unsigned delivery repeats after close", async () => {
    const f = await fixture();
    try {
      f.getMergeRequestNote.mockResolvedValue({ ...realNote, created_at: new Date().toISOString() });
      await f.store.updateTask(f.task.id, { startedAt: new Date().toISOString() });
      expect((await f.command(realNote.body)).json()).toMatchObject({ status: "session_opened" });
      expect(f.getMergeRequestNote).toHaveBeenCalledWith(123, 45, 301);
      expect(f.authenticateUserId).toHaveBeenCalledWith(1);
      expect(await f.store.getSession(f.task.id)).toMatchObject({ status: "OPEN", gitlabUserId: 1 });
      expect((await f.command(realNote.body)).json()).toMatchObject({ reason: "session_note_already_consumed" });
      await f.sessions.close(f.task.id);
      expect((await f.command(realNote.body)).json()).toMatchObject({ reason: "session_note_already_consumed" });
      expect(await f.store.getSession(f.task.id)).toMatchObject({ status: "CLOSED", gitlabUserId: 1 });
    } finally { await f.app.close(); }
  });

  it.each(["login", "source"])("only posts one unsigned failure reply when %s is missing", async (missing) => {
    const f = await fixture();
    try {
      f.getMergeRequestNote.mockResolvedValue({ ...realNote, created_at: new Date().toISOString() });
      if (missing === "login") f.setUser(undefined);
      else vi.spyOn(f.store, "findAxMergeRequestSessionSource").mockResolvedValue(undefined);
      const responses = await Promise.all([f.command(realNote.body), f.command(realNote.body)]);
      expect(responses.map(response => response.json().reason)).toEqual(expect.arrayContaining([
        missing === "login" ? "gitlab_login_required" : "no_resumable_context",
        "session_note_already_consumed",
      ]));
      expect(f.createMergeRequestNote).toHaveBeenCalledTimes(1);
      expect(await f.store.getSession(f.task.id)).toBeUndefined();
    } finally { await f.app.close(); }
  });

  it("bounds unsigned verification across arbitrary note IDs", async () => {
    const f = await fixture();
    try {
      f.getMergeRequestNote.mockRejectedValue(new Error("Note not found"));
      for (let id = 1; id <= 9; id++) {
        const payload = f.commandPayload(realNote.body);
        const response = await f.app.inject({ method: "POST", url: "/gitlab/webhook",
          payload: { ...payload, object_attributes: { ...payload.object_attributes, id } } });
        expect(response.json()).toMatchObject({
          reason: id <= 8 ? "gitlab_webhook_auth_required" : "session_note_rate_limited",
        });
      }
      expect(f.getMergeRequestNote).toHaveBeenCalledTimes(8);
      expect(f.authenticateUserId).not.toHaveBeenCalled();
      expect(f.store.consumeAxMrSessionNote).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });

  it("rejects a third concurrent unsigned verification while the first two are waiting on GitLab", async () => {
    const f = await fixture();
    const started = deferred<void>();
    const waiting = deferred<GitLabMergeRequestNote>();
    let readers = 0;
    f.getMergeRequestNote.mockImplementation(() => {
      if (++readers === 2) started.resolve();
      return waiting.promise;
    });
    const first = f.command(realNote.body);
    const second = f.command(realNote.body);
    try {
      await started.promise;
      const response = await f.command(realNote.body);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ reason: "session_note_rate_limited" });
      expect(f.getMergeRequestNote).toHaveBeenCalledTimes(2);
      expect(f.createMergeRequestNote).not.toHaveBeenCalled();
      expect(f.authenticateUserId).not.toHaveBeenCalled();
    } finally {
      waiting.resolve({ ...realNote, system: true });
      await Promise.all([first, second]);
      await f.app.close();
    }
  });

  it("leaves an old unconsumed note untouched even when the webhook claims it is new", async () => {
    const f = await fixture();
    try {
      f.getMergeRequestNote.mockResolvedValue({ ...realNote, created_at: new Date(Date.now() - 16 * 60_000).toISOString() });
      const payload = f.commandPayload(realNote.body);
      const response = await f.app.inject({ method: "POST", url: "/gitlab/webhook",
        payload: { ...payload, object_attributes: { ...payload.object_attributes, created_at: new Date().toISOString() } } });
      expect(response.json()).toMatchObject({ reason: "session_note_stale" });
      expect(f.authenticateUserId).not.toHaveBeenCalled();
      expect(f.store.consumeAxMrSessionNote).not.toHaveBeenCalled();
      expect(await f.store.getSession(f.task.id)).toBeUndefined();
    } finally { await f.app.close(); }
  });

  it("rejects a fresh note from before a newer diff version, including when the same head returns", async () => {
    const f = await fixture();
    try {
      await f.store.updateTask(f.task.id, { startedAt: new Date().toISOString() });
      const now = Date.now();
      f.getMergeRequestNote.mockResolvedValue({ ...realNote, created_at: new Date(now - 30_000).toISOString() });
      const otherHead = { ...f.diffVersion, id: 402, head_commit_sha: "f".repeat(40),
        created_at: new Date(now - 20_000).toISOString() };
      const returnedHead = { ...f.diffVersion, id: 403, created_at: new Date(now - 10_000).toISOString() };
      f.listMergeRequestDiffVersions.mockResolvedValueOnce([f.diffVersion, otherHead])
        .mockResolvedValueOnce([f.diffVersion, otherHead, returnedHead]);
      expect((await f.command(realNote.body)).json()).toMatchObject({ reason: "session_note_head_unverified" });
      expect((await f.command(realNote.body)).json()).toMatchObject({ reason: "session_note_head_unverified" });
      expect(f.createMergeRequestNote).not.toHaveBeenCalled();
      expect(f.store.consumeAxMrSessionNote).not.toHaveBeenCalled();
      expect(await f.store.getSession(f.task.id)).toBeUndefined();
    } finally { await f.app.close(); }
  });

  it.each([
    { ...realNote, id: 302 },
    { ...realNote, author: { id: 2, username: "bob" } },
    { ...realNote, author: { id: 1, username: "synthetic-bot" } },
    { ...realNote, author: { id: 1, username: "ignored-user" } },
    { ...realNote, body: "/session open --agent claude" },
    { ...realNote, system: true },
    undefined,
  ])("rejects an unverifiable note before OAuth or session changes (%j)", async (note) => {
    const f = await fixture({ ignoredUsers: ["ignored-user"] });
    try {
      if (note) f.getMergeRequestNote.mockResolvedValue(note);
      else f.getMergeRequestNote.mockRejectedValue(new Error("GitLab unavailable"));
      expect((await f.command(realNote.body)).json()).toMatchObject({ reason: "gitlab_webhook_auth_required" });
      expect(f.authenticateUserId).not.toHaveBeenCalled();
      expect(f.store.consumeAxMrSessionNote).not.toHaveBeenCalled();
      expect(f.createMergeRequestNote).not.toHaveBeenCalled();
      expect(await f.store.getSession(f.task.id)).toBeUndefined();
    } finally { await f.app.close(); }
  });
  it("uses the authenticated commenter and posts only the protected terminal link", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: ["123"], webhookSecret: "synthetic-webhook" });
    try {
      await f.store.updateTask(f.task.id, { startedAt: new Date().toISOString() });
      const response = await f.command("/session open");
      const webUrl = `https://ci-agent.example/web/tasks/${f.task.id}/terminal`;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "session_opened", taskId: f.task.id, webUrl });
      expect(f.authenticateUserId).toHaveBeenCalledWith(1);
      expect(f.getMergeRequestNote).not.toHaveBeenCalled();
      expect(f.access).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), 123, 30);
      expect(f.factory).toHaveBeenCalledWith("synthetic-alice-token");
      expect(await f.store.getSession(f.task.id)).toMatchObject({ status: "OPEN", gitlabUserId: 1 });
      expect(await f.store.listAuditEvents({ taskId: f.task.id })).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "session_open", source: "gitlab", actor: expect.objectContaining({ gitlabUserId: 1 }) }),
      ]));
      expect(f.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining(`[打开终端](${webUrl})`) }));
      expect(f.start).not.toHaveBeenCalled();
      const session = await f.store.getSession(f.task.id);
      expect((await f.command("/session open")).json()).toMatchObject({ status: "session_opened" });
      expect((await f.store.getSession(f.task.id))?.id).toBe(session?.id);

      f.getMergeRequest.mockClear();
      expect((await f.command("/session url")).json()).toEqual({ status: "session_url_posted", taskId: f.task.id, webUrl });
      expect(f.getMergeRequest).not.toHaveBeenCalled();
      expect((await f.store.getSession(f.task.id))?.id).toBe(session?.id);

      f.setUser(user(2, "bob"));
      expect((await f.command("/session open", 2)).json()).toMatchObject({ reason: "session_owned_by_other_user" });
      expect((await f.command("/session url", 2)).json()).toMatchObject({ status: "session_url_posted", active: false });
      expect((await f.command("/session close", 2)).json()).toMatchObject({ reason: "oauth_session_owner_required" });
      expect(await f.store.getSession(f.task.id)).toMatchObject({ status: "OPEN", gitlabUserId: 1 });
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("finds the existing AX session URL after its project leaves the rollout", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: [], webhookSecret: "synthetic-webhook" });
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const webUrl = `https://ci-agent.example/web/tasks/${f.task.id}/terminal`;
      expect((await f.command("/session url")).json()).toEqual({ status: "session_url_posted", taskId: f.task.id, webUrl });
      f.setUser(user(2, "bob"));
      expect((await f.command("/session url", 2)).json()).toEqual({ status: "session_url_posted", active: false });
      const docker = await f.store.createTask({
        trigger: "SLASH_REVIEW", agent: "codex", project: f.task.project, mergeRequest: f.task.mergeRequest,
        headSha: f.task.headSha, payload: { runnerRoute: "docker" },
      });
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      await f.store.createSession(docker.id, "codex", undefined, expiresAt);
      vi.spyOn(f.sessions, "hasActiveProcess").mockImplementation((id) => id === docker.id);
      vi.spyOn(f.sessions, "getAttachDetails").mockReturnValue({ webUrl: "https://ci-agent.example/legacy", cliCommand: "", expiresAt });
      expect((await f.command("/session url", 2)).json()).toEqual({ status: "session_url_posted", taskId: docker.id });
      f.setUser(user());
      expect((await f.command("/session url")).json()).toEqual({ status: "session_url_posted", taskId: f.task.id, webUrl });
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("keeps the existing Docker session URL when its project joins the rollout", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: ["123"], webhookSecret: "synthetic-webhook" });
    try {
      const legacy = await f.store.createTask({
        trigger: "SLASH_REVIEW", agent: "codex", project: f.task.project, mergeRequest: f.task.mergeRequest,
        headSha: f.task.headSha, payload: { runnerRoute: "docker" },
      });
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      await f.store.createSession(legacy.id, "codex", undefined, expiresAt);
      vi.spyOn(f.sessions, "hasActiveProcess").mockImplementation((id) => id === legacy.id);
      const webUrl = `https://ci-agent.example/web/tasks/${legacy.id}/terminal`;
      vi.spyOn(f.sessions, "getAttachDetails").mockReturnValue({ webUrl, cliCommand: "", expiresAt });
      expect((await f.command("/session url")).json()).toEqual({ status: "session_url_posted", taskId: legacy.id });
      expect(f.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining(webUrl) }));
      expect(f.authenticateUserId).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });

  it("opens the retained Docker workspace after the project joins the rollout", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: ["123"], webhookSecret: "synthetic-webhook" });
    try {
      await f.store.upsertMergeRequestLifecycle({
        projectId: f.task.project.id, mergeRequestIid: f.task.mergeRequest!.iid, generation: 1,
        status: "OPEN", containerId: "retained-docker", workspacePath: "/workspace/retained-docker",
      });
      const open = vi.spyOn(f.sessions, "open").mockResolvedValue({
        token: "test-token", webUrl: "https://ci-agent.example/legacy", cliCommand: "", itermUrl: "",
      });
      expect((await f.command("/session open")).json()).toMatchObject({ status: "session_opened", webUrl: "https://ci-agent.example/legacy" });
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ trigger: "SESSION_OPEN", containerId: "retained-docker" }));
      expect(f.authenticateUserId).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });

  it("skips a newer unconfirmed AX task at the same commit", async () => {
    const f = await fixture({ webhookSecret: "synthetic-webhook" });
    try {
      const newer = await f.store.createTask({
        trigger: "SLASH_REVIEW", agent: "codex", project: f.task.project, mergeRequest: f.task.mergeRequest,
        headSha: f.task.headSha, payload: { runnerRoute: "ax" },
      });
      await f.store.updateTask(newer.id, { status: "FAILED", startedAt: new Date(Date.parse(f.task.startedAt!) + 1).toISOString() });
      expect((await f.command("/session open")).json()).toMatchObject({ status: "session_opened", taskId: f.task.id });
      expect(await f.store.getSession(newer.id)).toBeUndefined();
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("requires a fresh authenticated delivery before using the commenter's OAuth", async () => {
    const f = await fixture({ webhookSecret: "synthetic-webhook" });
    try {
      await f.store.enqueueWebhookInboxEntry({
        eventKind: "note", projectId: f.task.project.id, mergeRequestIid: f.task.mergeRequest!.iid,
        payload: f.commandPayload("/session open"), lastError: "transaction conflict",
        nextAttemptAt: new Date(0).toISOString(),
      });
      await f.app.webhookInbox.tick();
      expect((await f.store.listWebhookInboxEntries())[0]).toMatchObject({ attempts: 1, status: "SUCCEEDED" });
      expect(f.authenticateUserId).not.toHaveBeenCalled();
      expect(await f.store.getSession(f.task.id)).toBeUndefined();
      expect((await f.command("/session open")).json()).toMatchObject({ status: "session_opened", taskId: f.task.id });
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("replays a verified delivery with the original authentication proof", async () => {
    const f = await fixture({ webhookSecret: "synthetic-webhook",
      webhookInbox: { baseDelayMs: 0, maxDelayMs: 0, maxAttempts: 2, pollIntervalMs: 60_000 } });
    try {
      vi.spyOn(f.store, "findAxMergeRequestSessionSource").mockRejectedValueOnce(
        Object.assign(new Error("Transaction conflict"), { code: "P2034" }),
      );
      expect((await f.command("/session open")).statusCode).toBe(202);
      expect(await f.store.getSession(f.task.id)).toBeUndefined();
      await f.app.webhookInbox.tick();
      expect(await f.store.getSession(f.task.id)).toMatchObject({ status: "OPEN", gitlabUserId: 1 });
      expect((await f.store.listWebhookInboxEntries())[0]).toMatchObject({ attempts: 1, status: "SUCCEEDED" });
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("requires a verified webhook and rejects missing login, scope and project access", async () => {
    const unsigned = await fixture();
    try {
      expect((await unsigned.command("/session open")).json()).toMatchObject({ reason: "gitlab_webhook_auth_required" });
      expect(unsigned.authenticateUserId).not.toHaveBeenCalled();
      expect(await unsigned.store.getSession(unsigned.task.id)).toBeUndefined();
    } finally { await unsigned.app.close(); }

    const f = await fixture({ webhookSecret: "synthetic-webhook" });
    try {
      f.setUser(undefined);
      expect((await f.command("/session open")).json()).toMatchObject({ reason: "gitlab_login_required" });
      f.setUser({ ...user(), scopes: ["read_api"] });
      expect((await f.command("/session open")).json()).toMatchObject({ reason: "insufficient_project_access" });
      f.setUser(user());
      f.access.mockResolvedValue(false);
      expect((await f.command("/session open")).json()).toMatchObject({ reason: "insufficient_project_access" });
      expect(f.factory).not.toHaveBeenCalled();
      expect(await f.store.getSession(f.task.id)).toBeUndefined();
    } finally { await f.app.close(); }
  });
});

describe("AX console Session OAuth routes", () => {
  it("opens the raw standalone link at the confirmed AX size or the nominal remote grid", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: ["123"] });
    try {
      const docker = await f.store.createTask({
        trigger: "SLASH_REVIEW", agent: "codex", project: f.task.project,
        mergeRequest: f.task.mergeRequest, headSha: f.task.headSha, payload: { runnerRoute: "docker" },
      });
      const getLink = (taskId: string) => f.app.inject({
        method: "GET", url: `/web/tasks/${taskId}/terminal`, headers: { cookie: "synthetic-test-cookie" },
      });
      f.readTerminalSize.mockResolvedValue({ cols: 80, rows: 24 });
      const ax = await getLink(f.task.id);
      expect(ax.statusCode).toBe(200);
      expect(ax.body).toContain('const fixedSize = {"cols":80,"rows":24}');
      expect(ax.headers["cache-control"]).toBe("no-store");
      expect(f.readTerminalSize).toHaveBeenCalledOnce();
      expect(f.readTerminalSize).toHaveBeenCalledWith(f.task.id, 1);

      const dockerLink = await getLink(docker.id);
      expect(dockerLink.statusCode).toBe(200);
      expect(dockerLink.body).toContain('const fixedSize = {"cols":120,"rows":40}');
      expect(f.readTerminalSize).toHaveBeenCalledTimes(1);

      f.readTerminalSize.mockResolvedValue(undefined);
      const legacy = await getLink(f.task.id);
      expect(legacy.body).toContain('const fixedSize = {"cols":120,"rows":40}');
    } finally { await f.app.close(); }
  });

  it.each([undefined, "ci-agent-terminal.v1", "ci-agent-terminal.v2"])("negotiates ready packets only for versioned websocket clients (%s)", async protocol => {
    const f = await fixture();
    let socket: WebSocket | undefined;
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const attached = deferred<void>(), original = f.sessions.attach.bind(f.sessions);
      vi.spyOn(f.sessions, "attach").mockImplementation(async (...args) => { await original(...args); attached.resolve(); });
      const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
      socket = new WebSocket(`${address.replace(/^http/, "ws")}/api/tasks/${f.task.id}/session`, protocol ? [protocol] : [],
        { headers: { origin: "https://ci-agent.example", cookie: "synthetic-test-cookie" } });
      const messages: string[] = [], output = 'CLI JSON: {"type":"ready"}\n\u001b[1mFolder access\u001b[0m';
      const received = new Promise<void>((resolve, reject) => {
        socket!.on("error", reject);
        socket!.on("message", (data: { toString(): string }) => {
          messages.push(data.toString());
           if (protocol?.startsWith("ci-agent-terminal.v") ? JSON.parse(data.toString()).data === output : data.toString() === output) resolve();
        });
      });
      await attached.promise;
      f.process.emit("data", output);
      await received;
      expect(socket.protocol).toBe(protocol ?? "");
      expect(messages).toEqual(protocol?.startsWith("ci-agent-terminal.v")
        ? [JSON.stringify({ type: "ready" }), JSON.stringify({ type: "data", data: output })] : [output]);
    } finally {
      socket?.terminate(); await f.sessions.close(f.task.id); await f.app.close();
    }
  });

  // The handshake confirms only the terminal subprotocols the server speaks. An
  // unknown one is not echoed back, so a ws client refuses the connection
  // instead of believing it negotiated a protocol and receiving a raw stream.
  it("refuses an unsupported terminal subprotocol at the handshake and sends nothing (legacy-terminal)", async () => {
    const f = await fixture();
    let socket: WebSocket | undefined;
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
      socket = new WebSocket(`${address.replace(/^http/, "ws")}/api/tasks/${f.task.id}/session`, ["legacy-terminal"],
        { headers: { origin: "https://ci-agent.example", cookie: "synthetic-test-cookie" } });
      const messages: string[] = [];
      socket.on("message", (data: { toString(): string }) => messages.push(data.toString()));
      const outcome = await new Promise<Error | "opened">((resolve) => {
        socket!.once("error", resolve);
        socket!.once("open", () => resolve("opened"));
      });
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe("Server sent no subprotocol");
      expect(messages).toEqual([]);
    } finally {
      socket?.terminate(); await f.sessions.close(f.task.id); await f.app.close();
    }
  });

  it.each(["ci-agent-terminal.v1", "ci-agent-terminal.v2"])("routes actual %s websocket input without changing keyboard bytes", async protocol => {
    const f = await fixture(); let socket: WebSocket | undefined;
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const attached = deferred<void>(), written = deferred<void>(), original = f.sessions.attach.bind(f.sessions);
      vi.spyOn(f.sessions, "attach").mockImplementation(async (...args) => { await original(...args); attached.resolve(); });
      f.process.write.mockImplementation(() => { if (f.process.write.mock.calls.length === 2) written.resolve(); });
      const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
      socket = new WebSocket(`${address.replace(/^http/, "ws")}/api/tasks/${f.task.id}/session`, [protocol],
        { headers: { origin: "https://ci-agent.example", cookie: "synthetic-test-cookie" } });
      await new Promise<void>((resolve, reject) => { socket!.once("open", resolve); socket!.once("error", reject); });
      await attached.promise;
      const paste = '{"type":"wheel","data":"human paste"}';
      socket.send(protocol === "ci-agent-terminal.v2" ? JSON.stringify({ type: "input", data: paste }) : paste);
      socket.send(protocol === "ci-agent-terminal.v2" ? JSON.stringify({ type: "wheel", data: "\u001bOB" }) : "\u001bOB");
      await written.promise;
      expect(f.process.write.mock.calls).toEqual(protocol === "ci-agent-terminal.v2"
        ? [[paste], ["\u001bOB", { kind: "wheel" }]] : [[paste], ["\u001bOB"]]);
    } finally { socket?.terminate(); await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("only hints at dynamic size for the same user's confirmed AX Session", async () => {
    const f = await fixture();
    try {
      const opened = await f.post("open");
      expect(opened.statusCode).toBe(200);
      const sessionId = opened.json().session.id;
      const detail = () => f.app.inject({ method: "GET", url: `/api/tasks/${f.task.id}`,
        headers: { cookie: "synthetic-test-cookie" } });
      expect((await detail()).json()).not.toHaveProperty("sessionTerminalResize");
      f.readTerminalSize.mockResolvedValue({ cols: 100, rows: 32 });
      expect((await detail()).json()).toMatchObject({ sessionTerminalResize: true });
      expect(f.readTerminalSize).toHaveBeenLastCalledWith(f.task.id, 1, sessionId);
      f.readTerminalSize.mockClear();
      f.setUser(user(2, "bob"));
      expect((await detail()).json()).not.toHaveProperty("sessionTerminalResize");
      expect(f.readTerminalSize).not.toHaveBeenCalled();
    } finally {
      await f.sessions.close(f.task.id);
      await f.app.close();
    }
  });

  it("rejects the first fixed v2 connection when existing input is unconfirmed", async () => {
    const f = await fixture();
    let socket: WebSocket | undefined;
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const prepareTerminalResize = vi.fn(async () => true);
      const resize = vi.fn(async (cols: number, rows: number) => ({ cols, rows }));
      const readFixedTerminalSize = vi.fn(() => { throw new Error("Unconfirmed input operation"); });
      Object.assign(f.process, { prepareTerminalResize, resize, readFixedTerminalSize });
      const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
      socket = new WebSocket(`${address.replace(/^http/, "ws")}/api/tasks/${f.task.id}/session`, ["ci-agent-terminal.v2"],
        { headers: { origin: "https://ci-agent.example", cookie: "synthetic-test-cookie" } });
      const packets: string[] = [];
      socket.on("message", (data: Buffer) => packets.push(data.toString()));
      await expect(new Promise<number>((resolve, reject) => {
        socket!.once("close", resolve);
        socket!.once("error", reject);
      })).resolves.toBe(1011);
      expect(packets).toEqual([]);
      expect(readFixedTerminalSize).toHaveBeenCalledOnce();
      expect(prepareTerminalResize).not.toHaveBeenCalled();
      expect(resize).not.toHaveBeenCalled();
      expect(f.process.write).not.toHaveBeenCalled();
    } finally {
      socket?.terminate();
      await f.sessions.close(f.task.id);
      await f.app.close();
    }
  });

  it.each(["browser", "cli"] as const)("limits verified fixed fallback to the OAuth browser (%s)", async client => {
    const f = await fixture();
    let socket: WebSocket | undefined;
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const prepareTerminalResize = vi.fn(async () => "verified-no-tty" as const);
      const resize = vi.fn(async (cols: number, rows: number) => ({ cols, rows }));
      const readFixedTerminalSize = vi.fn(() => undefined);
      Object.assign(f.process, { prepareTerminalResize, resize, readFixedTerminalSize });
      const headers: Record<string, string> = { origin: "https://ci-agent.example" };
      if (client === "browser") headers.cookie = "synthetic-test-cookie";
      else {
        const attach = await f.sessions.createCliToken(f.task.id, user());
        const token = /CI_AGENT_SESSION_TOKEN='([A-Za-z0-9_-]{32})'/.exec(attach?.cliCommand ?? "")?.[1];
        if (!token) throw new Error("Synthetic CLI token fixture did not return a command");
        headers.authorization = `Bearer ${token}`;
        f.setUser(undefined);
        f.authenticateUserId.mockResolvedValue(user());
      }
      const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
      socket = new WebSocket(`${address.replace(/^http/, "ws")}/api/tasks/${f.task.id}/session?terminalResize=1`,
        ["ci-agent-terminal.v2"], { headers });
      const ready = await new Promise<string>((resolve, reject) => {
        socket!.once("message", (data: Buffer) => resolve(data.toString()));
        socket!.once("close", (code: number) => reject(new Error(`Terminal closed before ready: ${code}`)));
        socket!.once("error", reject);
      });
      expect(JSON.parse(ready)).toEqual({ type: "ready" });
      expect(prepareTerminalResize).toHaveBeenCalledOnce();
      expect(resize).not.toHaveBeenCalled();
      expect(readFixedTerminalSize).toHaveBeenCalledTimes(client === "browser" ? 1 : 0);
      if (client === "cli") expect((await f.store.getSession(f.task.id))?.attachTokenHash).toBeUndefined();
    } finally {
      socket?.terminate();
      await f.sessions.close(f.task.id);
      await f.app.close();
    }
  });

  it.each(["raw input", JSON.stringify({ type: "wheel", data: "paste\r" })])("rejects malformed input on the actual v2 websocket (%s)", async input => {
    const f = await fixture(); let socket: WebSocket | undefined;
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      const attached = deferred<void>(), original = f.sessions.attach.bind(f.sessions);
      vi.spyOn(f.sessions, "attach").mockImplementation(async (...args) => { await original(...args); attached.resolve(); });
      const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
      socket = new WebSocket(`${address.replace(/^http/, "ws")}/api/tasks/${f.task.id}/session`, ["ci-agent-terminal.v2"],
        { headers: { origin: "https://ci-agent.example", cookie: "synthetic-test-cookie" } });
      await new Promise<void>((resolve, reject) => { socket!.once("open", resolve); socket!.once("error", reject); });
      await attached.promise;
      const closed = new Promise<number>(resolve => socket!.once("close", (code: number) => resolve(code)));
      socket.send(input); expect(await closed).toBe(1002);
      expect(f.process.write).not.toHaveBeenCalled();
    } finally { socket?.terminate(); await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("opens the original business task, atomically owns it, and reuses an unexpired OPEN identity", async () => {
    const f = await fixture();
    try {
      const before = structuredClone(await f.store.getTask(f.task.id));
      const opened = await f.post("open");
      expect(opened.statusCode).toBe(200);
      const session = opened.json().session;
      expect(Object.keys(session).sort()).toEqual(["expiresAt", "gitlabUsername", "id", "status"]);
      expect(session).toMatchObject({ status: "OPEN", gitlabUsername: "alice" });
      expect(await f.store.getSession(f.task.id)).toMatchObject({ id: session.id, gitlabUserId: 1 });
      expect(f.factory).toHaveBeenCalledWith(user().accessToken);
      expect(f.getMergeRequest).toHaveBeenCalledWith(123, 45);
      expect(f.access).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), 123, 30);
      expect(f.start).not.toHaveBeenCalled();
      expect((await f.post("open")).json().session.id).toBe(session.id);
      const other = new Socket(); await f.sessions.attach(f.task.id, user(2, "bob"), other);
      expect(other.close).toHaveBeenCalledWith(4403, "Session belongs to another GitLab user");
      await f.sessions.attach(f.task.id, user(), new Socket());
      expect(f.start).toHaveBeenCalledWith(expect.objectContaining({ task: expect.objectContaining({ id: f.task.id }), user: expect.objectContaining({ id: 1 }) }));
      expect((await f.post("open")).json().session.id).toBe(session.id);
      expect(f.start).toHaveBeenCalledTimes(1);
      expect(await f.store.getTask(f.task.id)).toEqual(before);
      expect(await f.store.listAuditEvents({ taskId: f.task.id })).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "session_open", source: "console", actor: expect.objectContaining({ gitlabUserId: 1 }) }),
      ]));
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("requires OAuth, write scope, same origin and Developer access before starting", async () => {
    const f = await fixture();
    try {
      f.setUser(undefined); expect((await f.post("open")).statusCode).toBe(401);
      f.setUser({ ...user(), scopes: ["read_api"] }); expect((await f.post("open")).statusCode).toBe(403);
      f.setUser(user()); expect((await f.post("open", {}, "https://evil.example")).statusCode).toBe(403);
      f.access.mockResolvedValue(false); expect((await f.post("open")).statusCode).toBe(404);
      expect(f.factory).not.toHaveBeenCalled(); expect(await f.store.getSession(f.task.id)).toBeUndefined();
    } finally { await f.app.close(); }
  });

  // 2.9 R5-1: the Docker case is a Docker deployment without the AX Session adapter (no rollout); with the adapter see below.
  it.each([
    [{ runnerBackend: "docker" as const }, false],
    [{ gitlabOAuthClientId: undefined, gitlabOAuthClientSecret: undefined, gitlabUserTokenEncryptionKey: undefined }, true],
  ] as const)("leaves disabled OAuth and Docker creation unavailable (%j, adapter %s)", async (overrides, adapter) => {
    const f = await fixture(overrides, { adapter });
    try {
      expect((await f.post("open")).statusCode).toBe(503); expect(await f.store.getSession(f.task.id)).toBeUndefined();
      expect((await f.post("close", { sessionId: "00000000-0000-4000-8000-000000000000" })).json()).toMatchObject({ reason: "oauth_ax_required" });
    } finally { await f.app.close(); }
  });

  it("under the rollout (Docker main backend, AX Session adapter loaded) opens the Session of a task routed to AX, on AX (phase 2 2.9 R5-1)", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: ["test/ax"] });
    try {
      expect(f.sessions.axSessionsAvailable()).toBe(true);
      const opened = await f.post("open");
      expect(opened.statusCode).toBe(200);
      expect(await f.store.getSession(f.task.id)).toMatchObject({ status: "OPEN", gitlabUserId: 1 });
      await f.sessions.attach(f.task.id, user(), new Socket());
      expect(f.start).toHaveBeenCalledTimes(1);
      expect(f.runner.startInteractive).not.toHaveBeenCalled();
      expect((await f.post("close", { sessionId: opened.json().session.id })).statusCode).toBe(200);
    } finally { await f.app.close(); }
  });

  it("under the rollout refuses a console Session on a task that ran on Docker (phase 2 2.9 R5-1)", async () => {
    const f = await fixture({ runnerBackend: "docker", axProjects: ["test/ax"] });
    try {
      const docker = await f.store.createTask({ trigger: "SLASH_FIX", agent: "codex", project: { id: 123, pathWithNamespace: "test/ax" },
        mergeRequest: { iid: 45, title: "Synthetic Docker task", sourceBranch: "feature", targetBranch: "main" },
        headSha: "a".repeat(40), payload: { runnerRoute: "docker" }, workspacePath: "/tmp/synthetic/mr-45" });
      await f.store.updateTask(docker.id, { status: "COMPLETED" });
      const refused = await f.app.inject({ method: "POST", url: `/api/tasks/${docker.id}/session/open`, payload: {},
        headers: { origin: "https://ci-agent.example", cookie: "synthetic-test-cookie" } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ reason: "task_not_resumable" });
      expect(await f.store.getSession(docker.id)).toBeUndefined();
      expect(f.start).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });

  it("rejects caller-supplied owner, agent and credential fields", async () => {
    const f = await fixture();
    try { expect((await f.post("open", { gitlabUserId: 2, agent: "codex", credentialId: "other" })).statusCode).toBe(400); expect(await f.store.getSession(f.task.id)).toBeUndefined(); }
    finally { await f.app.close(); }
  });

  it.each(["closed", "head", "inconsistent-head", "source-branch", "target-branch", "mr-id", "project-id", "generation", "unavailable", "retirement", "running", "checkpoint", "route", "claim", "changed-during-read"])("refuses unsafe business history (%s)", async mode => {
    const f = await fixture();
    try {
      if (mode === "closed") f.getMergeRequest.mockResolvedValue({ ...f.mr, state: "closed" });
      if (mode === "head") f.getMergeRequest.mockResolvedValue({ ...f.mr, sha: "c".repeat(40) });
      if (mode === "inconsistent-head") f.getMergeRequest.mockResolvedValue({ ...f.mr, sha: "c".repeat(40), diff_refs: { head_sha: f.task.headSha } });
      if (mode === "source-branch") f.getMergeRequest.mockResolvedValue({ ...f.mr, source_branch: "different" });
      if (mode === "target-branch") f.getMergeRequest.mockResolvedValue({ ...f.mr, target_branch: "different" });
      if (mode === "mr-id") f.getMergeRequest.mockResolvedValue({ ...f.mr, iid: 46 });
      if (mode === "project-id") f.getMergeRequest.mockResolvedValue({ ...f.mr, project_id: 124 });
      if (mode === "generation") await f.store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 45, status: "OPEN", generation: 2,
        headSha: f.task.headSha, containerId: "synthetic-lifecycle", workspacePath: f.task.workspacePath! });
      if (mode === "unavailable") f.getMergeRequest.mockRejectedValue(new Error("synthetic-private-auth-detail"));
      if (mode === "retirement") await f.store.updateTask(f.task.id, { runOwner: "ax-retirement-synthetic" });
      if (mode === "running") await f.store.updateTask(f.task.id, { status: "RUNNING" });
      if (mode === "checkpoint") (await f.store.getTask(f.task.id))!.runnerExecution = undefined;
      if (mode === "route") await f.store.updateTask(f.task.id, { payload: {} });
      if (mode === "claim") await f.store.updateTask(f.task.id, { runOwner: "active-worker", runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
      if (mode === "changed-during-read") f.getMergeRequest.mockImplementation(async () => { await f.store.updateTask(f.task.id, { headSha: "c".repeat(40) }); return { ...f.mr }; });
      const response = await f.post("open");
      expect(response.statusCode).toBe(mode === "unavailable" ? 503 : 409);
      expect(response.json().reason).toBeTruthy(); expect(response.body).not.toContain("synthetic-private-auth-detail");
      expect(await f.store.getSession(f.task.id)).toBeUndefined(); expect(f.start).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });

  it("refuses competing opens while the first is provisional and refuses expired identity reuse", async () => {
    const f = await fixture();
    try {
      const entered = deferred<void>(), resume = deferred<void>(), create = f.store.createSession.bind(f.store);
      vi.spyOn(f.store, "createSession").mockImplementationOnce(async (...args) => { entered.resolve(); await resume.promise; return create(...args); });
      const opening = f.post("open"); await entered.promise;
      expect((await f.post("open")).json().reason).toBe("session_busy");
      resume.resolve(); expect((await opening).statusCode).toBe(200);
      const session = (await f.store.getSession(f.task.id))!;
      session.expiresAt = new Date(0).toISOString();
      const expired = await f.post("open");
      expect(expired.statusCode).toBe(409); expect(expired.json().reason).toBe("session_expired");
      expect((await f.store.getSession(f.task.id))!.id).toBe(session.id);
      expect((await f.post("close", { sessionId: session.id })).statusCode).toBe(200);
      expect((await f.post("open")).json().session.id).not.toBe(session.id);
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("closes only the bound owner and observed UUID, supports retry, and reopens with a fresh identity", async () => {
    const f = await fixture();
    try {
      const first = (await f.post("open")).json().session;
      f.setUser(user(2, "bob"));
      expect((await f.post("open")).statusCode).toBe(403);
      expect((await f.post("close", { sessionId: first.id })).statusCode).toBe(403);
      f.setUser(user());
      expect((await f.post("close", { sessionId: first.id, gitlabUserId: 1 })).statusCode).toBe(400);
      await f.sessions.attach(f.task.id, user(), new Socket());
      f.getMergeRequest.mockResolvedValue({ ...f.mr, state: "closed", sha: "c".repeat(40) });
      expect((await f.post("close", { sessionId: first.id })).json().session.status).toBe("CLOSED");
      expect(f.process.terminate).toHaveBeenCalledTimes(1);
      expect((await f.post("close", { sessionId: first.id })).statusCode).toBe(200);
      f.getMergeRequest.mockResolvedValue({ ...f.mr });
      const second = (await f.post("open")).json().session;
      expect(second.id).not.toBe(first.id);
      expect((await f.post("close", { sessionId: first.id })).statusCode).toBe(409);
      expect(await f.store.getSession(f.task.id)).toMatchObject({ id: second.id, status: "OPEN", gitlabUserId: 1 });
      expect(await f.store.listAuditEvents({ taskId: f.task.id })).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "session_close", source: "console", actor: expect.objectContaining({ gitlabUserId: 1 }) }),
      ]));
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("registers its closing gate before the owner CAS and never tears down on a lost CAS", async () => {
    const f = await fixture();
    try {
      await f.sessions.open(f.task, user()); await f.sessions.attach(f.task.id, user(), new Socket());
      const current = (await f.store.getSession(f.task.id))!;
      const waiting = deferred<void>(), entered = deferred<void>();
      const cas = vi.spyOn(f.store, "closeSession").mockImplementationOnce(async () => { entered.resolve(); await waiting.promise; return undefined; });
      const closing = f.sessions.closeForUser(f.task.id, current.id, user());
      const rejected = expect(closing).rejects.toMatchObject({ reason: "session_changed" });
      await entered.promise;
      await expect(f.sessions.open(f.task, user())).rejects.toMatchObject({ reason: "session_busy" });
      expect(cas).toHaveBeenCalledWith(f.task.id, current.id, 1);
      waiting.resolve(); await rejected;
      expect(f.process.terminate).not.toHaveBeenCalled();
      expect(await f.store.getSession(f.task.id)).toMatchObject({ id: current.id, status: "OPEN" });
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("closes durable OPEN Sessions of the closed MR generation that this replica never tracked", async () => {
    const f = await fixture();
    try {
      const id = (await f.post("open")).json().session.id;
      const sessionToken = await f.proxy.issue({ taskId: f.task.id, credentialId: "synthetic-user-credential",
        session: { id, gitlabUserId: 1, accessTokenExpiresAt: user().accessTokenExpiresAt } });
      await f.store.updateTask(f.task.id, { generation: 2 });
      // Another replica, or this one after a restart: no in-memory registry entry.
      const replica = createEnforceSessionManager(f.store, config(), { startInteractive: vi.fn() } as unknown as AgentRunner,
        undefined, undefined, undefined, f.proxy, { start: f.start });
      await replica.closeMergeRequestSessions(123, 46, 2);
      await replica.closeMergeRequestSessions(124, 45, 2);
      await replica.closeMergeRequestSessions(123, 45, 1);
      expect(await f.store.getSession(f.task.id)).toMatchObject({ id, status: "OPEN" });
      await replica.closeMergeRequestSessions(123, 45, 2);
      expect(await f.store.getSession(f.task.id)).toMatchObject({ id, status: "CLOSED" });
      expect((await f.store.getProxyTaskToken(sessionToken.tokenHash))!.revokedAt).toBeTruthy();
      expect(f.start).not.toHaveBeenCalled();
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("re-checks the MR lifecycle before handing an active AX process to a new socket", async () => {
    const f = await fixture();
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      await f.sessions.attach(f.task.id, user(), new Socket());
      const lifecycle = { projectId: 123, mergeRequestIid: 45, generation: 1, containerId: "synthetic-lifecycle", workspacePath: f.task.workspacePath! };
      // A same-generation HEAD change is ordinary MR activity and stays attachable.
      await f.store.upsertMergeRequestLifecycle({ ...lifecycle, status: "OPEN", headSha: "c".repeat(40) });
      await f.sessions.attach(f.task.id, user(), new Socket());
      // The close webhook was handled by another replica; this handle has not observed it yet.
      await f.store.upsertMergeRequestLifecycle({ ...lifecycle, status: "CLOSED", headSha: "c".repeat(40) });
      await expect(f.sessions.attach(f.task.id, user(), new Socket())).rejects.toThrow("closed merge request lifecycle");
      expect(f.start).toHaveBeenCalledTimes(1);
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it.each(["retained-start", "cleanup-error", "transport-error"])("reports pending durable cleanup instead of claiming successful close (%s)", async mode => {
    const f = await fixture();
    try {
      const id = (await f.post("open")).json().session.id;
      const business = await f.proxy.issue({ taskId: f.task.id, credentialId: "synthetic-business-credential" });
      const sessionToken = await f.proxy.issue({ taskId: f.task.id, credentialId: "synthetic-user-credential",
        session: { id, gitlabUserId: 1, accessTokenExpiresAt: user().accessTokenExpiresAt } });
      const runtime = vi.spyOn(f.store, "hasAxSessionRuntime").mockResolvedValue(true);
      if (mode === "retained-start") {
        f.start.mockRejectedValueOnce(Object.assign(new Error("synthetic unconfirmed launch"), { axSessionRuntimeRetained: true }));
        await expect(f.sessions.attach(f.task.id, user(), new Socket())).rejects.toThrow("unconfirmed launch");
        expect(f.sessions.hasActiveProcess(f.task.id)).toBe(false);
      } else {
        await f.sessions.attach(f.task.id, user(), new Socket());
        f.process.terminate.mockImplementationOnce(async () => {
          if (mode === "transport-error") throw new Error("synthetic stop transport failure");
          f.process.emit("cleanupError", new Error("synthetic cleanup failure"));
          f.process.emit("close");
        });
      }
      const result = await f.post("close", { sessionId: id });
      expect(result.statusCode).toBe(409); expect(result.json().reason).toBe("cleanup_pending");
      const detail = () => f.app.inject({ method: "GET", url: `/api/tasks/${f.task.id}`,
        headers: { cookie: "synthetic-test-cookie" } });
      expect((await detail()).json()).toMatchObject({ session: { id, status: "CLOSED" }, sessionCleanupPending: true });
      expect((await f.store.getProxyTaskToken(sessionToken.tokenHash))!.revokedAt).toBeTruthy();
      expect((await f.store.getProxyTaskToken(business.tokenHash))!.revokedAt).toBeUndefined();
      expect(await f.store.getSession(f.task.id)).toMatchObject({ id, status: "CLOSED", gitlabUserId: 1 });
      expect(await f.store.listAuditEvents({ taskId: f.task.id })).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "session_close", result: "closed", source: "console" }),
      ]));
      expect(runtime).toHaveBeenCalledWith(f.task.id, id);
      expect((await f.post("close", { sessionId: id })).json().reason).toBe("cleanup_pending");
      runtime.mockResolvedValue(false);
      expect((await detail()).json()).not.toHaveProperty("sessionCleanupPending");
      expect((await f.post("close", { sessionId: id })).statusCode).toBe(200);
      expect((await f.post("open")).json().session.id).not.toBe(id);
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });
});
