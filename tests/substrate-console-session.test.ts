import { EventEmitter } from "node:events";
// @ts-expect-error the ws dependency ships no type declarations in this repo.
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerApp } from "../apps/server/src/app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { GitLabUserAuth, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { SessionManager, type SubstrateInteractiveSessions } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { createSecretRedactor } from "../packages/shared/src/index.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabMergeRequestDetails, GitLabMergeRequestDiffVersion, GitLabMergeRequestNote } from "../packages/gitlab/src/index.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";

afterEach(() => vi.restoreAllMocks());

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return { port: 8787, publicBaseUrl: "https://ci-agent.example", gitlabUrl: "https://gitlab.example",
    gitlabToken: "synthetic-bot-token", botUsername: "synthetic-bot", ignoredUsers: [], mrAutoFixEnabled: false,
    agentGitUserName: "synthetic-user", agentGitUserEmail: "synthetic@example.com",
    defaultAgent: "codex", runnerImage: "synthetic:test", workspaceRoot: "/tmp/synthetic", defaultBranch: "main",
    runnerBackend: "docker", gitlabOAuthClientId: "synthetic-client",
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
async function fixture(overrides: Partial<AppConfig> = {}, attachTurn?: SubstrateInteractiveSessions["attachTurn"]) {
  const receipts = new Set<string>();
  const consumeAxMrSessionNote = vi.fn(async (projectId: number, iid: number, noteId: number) => {
    const key = JSON.stringify([projectId, iid, noteId]);
    if (receipts.has(key)) return false;
    receipts.add(key);
    return true;
  });
  const cfg = config(overrides);
  const store = Object.assign(new InMemoryStore(), { consumeAxMrSessionNote });
  const source = await store.createTask({
    trigger: "SLASH_REVIEW", agent: "codex", project: { id: 123, pathWithNamespace: "test/substrate" },
    mergeRequest: { iid: 45, title: "Synthetic business task", sourceBranch: "feature", targetBranch: "main" },
    headSha: "a".repeat(40), payload: { runnerSubstrateReview: true },
  });
  const task = await store.updateTask(source.id, { status: "COMPLETED", startedAt: new Date().toISOString() });
  const process = new Process(), runner = { startInteractive: vi.fn() } as unknown as AgentRunner;
  const proxy = createProxyTaskTokenService(store);
  const start = vi.fn(async () => ({ process, redactor: createSecretRedactor([]) }));
  const sessions = new SessionManager(store, cfg, runner);
  sessions.installSubstrateSessions({
      acceptsProject: id => id === 123, start, attachTurn, close: vi.fn(async () => {}),
  });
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
    project: { id: 123, path_with_namespace: "test/substrate" }, object_attributes: { id: 301, note },
    merge_request: { iid: 45, title: "Synthetic business task", state: "opened",
      source_branch: "feature", target_branch: "main", last_commit: { id: task.headSha } },
  });
  const command = (note: string, id = 1) => app.inject({
    method: "POST", url: "/gitlab/webhook", headers: { "x-gitlab-token": "synthetic-webhook" },
    payload: commandPayload(note, id),
  });
  return { app, store, task, sessions, process, runner, proxy, start, access, factory, getMergeRequest, mr, post,
    command, commandPayload, authenticateUserId, createMergeRequestNote, getMergeRequestNote, listMergeRequestDiffVersions, diffVersion,
    setUser: (next: AuthenticatedGitLabUser | undefined) => { signedIn = next; } };
}

describe("Substrate task console and GitLab Session alias", () => {
  it("keeps v2 selection scoped to a signed-in browser owner and the returned nonce", async () => {
    const terminal = new Socket(), cli = new Socket(), legacy = new Socket(), other = new Socket();
    const options = { terminalProtocol: "ci-agent-terminal.v2" as const, browserOAuth: true };
    const nonce = "d84ca4b8-8093-45f3-a712-b474bea538e4", approvalId = "fc60f01b-4538-4529-ae66-f31fc96f17e3";
    const preview = { text: "synthetic question", answer: "synthetic answer" };
    type Factory = NonNullable<SubstrateInteractiveSessions["attachTurn"]>;
    const confirm = vi.fn(async (_nonce: string) => approvalId);
    const attach = vi.fn<Factory>(source => ({
      async select() {
        if (await source.authorizeOwner(source.lifetime)) {
          return { turnId: nonce, preview: { ...preview, internal: "never send" }, threadId: "never send" };
        }
      },
      confirm,
    }));
    const f = await fixture({ webhookSecret: "synthetic-webhook" }, attach);
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      await f.sessions.attach(f.task.id, user(2, "bob"), other, options);
      await f.sessions.attach(f.task.id, user(), cli, { terminalProtocol: options.terminalProtocol });
      await f.sessions.attach(f.task.id, user(), legacy, { terminalProtocol: "ci-agent-terminal.v1", browserOAuth: true });
      expect(attach).not.toHaveBeenCalled();
      await f.sessions.attach(f.task.id, user(), terminal, options);
      expect(attach).toHaveBeenCalledTimes(1);
      expect(terminal.send).toHaveBeenCalledWith(JSON.stringify({ type: "ready", selectCompletedTurn: true, confirmCompletedTurn: true }));
      const select = () => terminal.emit("message", JSON.stringify({ type: "select-completed-turn" }));
      const echo = (turnId: string) => terminal.emit("message", JSON.stringify({ type: "confirm-completed-turn", turnId }));
      select();
      await vi.waitFor(() => expect(terminal.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "completed-turn", turnId: nonce, preview })));
      echo("forged-turn-id");
      expect(confirm).not.toHaveBeenCalled();
      echo(nonce);
      await vi.waitFor(() => expect(terminal.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "confirmed-completed-turn", approvalId })));
      echo(nonce);
      expect(confirm).toHaveBeenCalledTimes(1);
      // The UTF-8 preview exceeds the browser limit despite a much shorter JS length.
      preview.answer = "文".repeat(6000);
      select();
      await vi.waitFor(() => expect(terminal.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "completed-turn", turnId: null })));
      echo(nonce);
      expect(confirm).toHaveBeenCalledTimes(1);
      preview.answer = "short";
      f.access.mockResolvedValue(false);
      select();
      await vi.waitFor(() => expect(terminal.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "completed-turn", turnId: null })));
      for (const socket of [legacy, cli]) expect(socket.send.mock.calls).toEqual([[JSON.stringify({ type: "ready" })]]);
      expect(f.process.write).not.toHaveBeenCalled();
      terminal.emit("close");
      expect(attach.mock.calls[0]![0].lifetime.aborted).toBe(true);
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("does not advertise without an authenticated runtime or forward forged selection data as input", async () => {
    const f = await fixture({ webhookSecret: "synthetic-webhook" }, () => undefined);
    const socket = new Socket();
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      await f.sessions.attach(f.task.id, user(), socket, { terminalProtocol: "ci-agent-terminal.v2", browserOAuth: true });
      expect(socket.send.mock.calls).toEqual([[JSON.stringify({ type: "ready" })]]);
      socket.emit("message", JSON.stringify({ type: "select-completed-turn", data: "forged" }));
      expect(socket.close).toHaveBeenCalledWith(1002, "Invalid terminal input packet");
      expect(f.process.write).not.toHaveBeenCalled();
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it.each(["close", "transportError"])("discards a pending preview on %s", async event => {
    const socket = new Socket();
    const pending = deferred<{ turnId: string; preview: { text: string; answer: string } }>();
    let lifetime: AbortSignal | undefined;
    const select = vi.fn(() => pending.promise);
    const f = await fixture({ webhookSecret: "synthetic-webhook" }, input => {
      lifetime = input.lifetime;
      return { select, confirm: async () => undefined };
    });
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      await f.sessions.attach(f.task.id, user(), socket, { terminalProtocol: "ci-agent-terminal.v2", browserOAuth: true });
      socket.emit("message", JSON.stringify({ type: "select-completed-turn" }));
      expect(select).toHaveBeenCalledOnce();
      if (event === "close") socket.emit(event);
      else f.process.emit(event);
      expect(lifetime?.aborted).toBe(true);
      pending.resolve({ turnId: "nonce", preview: { text: "late", answer: "late" } });
      await pending.promise;
      expect(socket.send).toHaveBeenCalledTimes(1);
      expect(f.process.write).not.toHaveBeenCalled();
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("keeps only owned native terminal sockets alive without writing input or delaying the warning", async () => {
    const f = await fixture({ runnerBackend: "docker", webhookSecret: "synthetic-webhook" });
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
    const f = await fixture({ runnerBackend: "docker", webhookSecret: "synthetic-webhook" });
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
    const f = await fixture({ runnerBackend: "docker", webhookSecret: "synthetic-webhook" });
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
    const f = await fixture({ runnerBackend: "docker", webhookSecret: "synthetic-webhook" });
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

describe("MR Substrate /session open", () => {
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
      else vi.spyOn(f.store, "findSubstrateMergeRequestSessionSource").mockResolvedValue(undefined);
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
    const f = await fixture({ runnerBackend: "docker", webhookSecret: "synthetic-webhook" });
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
      vi.spyOn(f.store, "findSubstrateMergeRequestSessionSource").mockRejectedValueOnce(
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

  it("rejects caller-supplied owner, agent and credential fields", async () => {
    const f = await fixture();
    try { expect((await f.post("open", { gitlabUserId: 2, agent: "codex", credentialId: "other" })).statusCode).toBe(400); expect(await f.store.getSession(f.task.id)).toBeUndefined(); }
    finally { await f.app.close(); }
  });

});
