import { EventEmitter, once } from "node:events";
// @ts-expect-error the ws dependency ships no type declarations in this repo.
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerApp } from "../apps/server/src/app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { GitLabUserAuth, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";
import type { SubstrateInteractiveSessions, SubstrateSessionLaunchModel } from "../apps/server/src/session.ts";
import { parseCodingAgentAddons } from "../apps/server/src/coding-agent-addons.ts";
import { applyStoredStateRetention } from "../apps/server/src/retention.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { tryAcquireMergeRequestLease, tryAcquireWorkspaceLease } from "../apps/server/src/workspace-lease.ts";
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
async function fixture(overrides: Partial<AppConfig> = {}, backend: "docker" | "substrate" = "substrate",
  agent: "codex" | "addon-agy" = "codex", agyMethod: "apikey" | "oauth" = "apikey") {
  const receipts = new Set<string>();
  const consumeAxMrSessionNote = vi.fn(async (projectId: number, iid: number, noteId: number) => {
    const key = JSON.stringify([projectId, iid, noteId]);
    if (receipts.has(key)) return false;
    receipts.add(key);
    return true;
  });
  const cfg = config(overrides);
  const store = Object.assign(new InMemoryStore(), { consumeAxMrSessionNote });
  const docker = backend === "docker";
  const agy = agent === "addon-agy";
  const credentialId = "fixture-agy-binding";
  const grant = { credentialId, runnerAgent: agent, targetKind: "project" as const, targetRef: "123", boundByUserId: 1 };
  let addonBindingId: string | undefined;
  if (agy) {
    await store.createCredential({ id: credentialId, agent, addonServiceId: "gemini", method: agyMethod, storageDir: credentialId,
      ...(agyMethod === "oauth" && { addonLoginMethod: "interactive" }),
      label: "Synthetic AGY", ownerGitlabUserId: 1, ownerUsername: "alice" });
    addonBindingId = (await store.createCredentialBinding({ ...grant, boundAt: "2026-01-01T00:00:00.000Z" })).id;
  }
  const workspace = { containerId: "fixture-mr-45", workspacePath: "/tmp/synthetic/test/mr-45" };
  const source = await store.createTask({
    trigger: "SLASH_REVIEW", agent, project: { id: 123, pathWithNamespace: "test/substrate" },
    mergeRequest: { iid: 45, title: "Synthetic business task", sourceBranch: "feature", targetBranch: "main" },
    headSha: "a".repeat(40), payload: {
      ...(docker ? { runnerRoute: "docker" } : { runnerSubstrateReview: true }),
      ...(agy && { providerResolved: { actual: docker ? "default" : "custom", credentialId, addonBindingId,
        ...(!docker && (agyMethod === "oauth" ? { gateway: "agy-native-oauth", model: "agy-default" }
          : { gateway: "gemini-apikey", model: "fixture-model" })) } }),
    },
    ...(docker && workspace),
  });
  const task = await store.updateTask(source.id, { status: "COMPLETED", startedAt: new Date().toISOString() });
  if (docker || agy) await store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 45, status: "OPEN", generation: 1,
    headSha: task.headSha, ...workspace });
  const process = new Process(), runner = { startInteractive: vi.fn(() => process) } as unknown as AgentRunner;
  const proxy = createProxyTaskTokenService(store);
  const grants: SubstrateSessionLaunchModel[] = [];
  const start = vi.fn(async (...args: Parameters<SubstrateInteractiveSessions["start"]>) => {
    if (agy) grants.push(await args[4]());
    return { process, redactor: createSecretRedactor([]) };
  });
  const sessions = createEnforceSessionManager(store, cfg, runner, undefined, undefined, undefined, proxy);
  sessions.installSubstrateSessions({
    acceptsProject: id => !docker && id === 123, acceptsTask: task => task.project.pathWithNamespace === "test/substrate", start, close: vi.fn(async () => {}),
  });
  const userAuth = new GitLabUserAuth(cfg, store);
  let signedIn: AuthenticatedGitLabUser | undefined = user();
  vi.spyOn(userAuth, "authenticate").mockImplementation(async () => signedIn);
  const access = vi.spyOn(userAuth, "hasProjectAccess").mockResolvedValue(true);
  const authenticateUserId = vi.spyOn(userAuth, "authenticateUserId").mockImplementation(async (id) => signedIn?.id === id ? signedIn : undefined);
  const getMergeRequestNote = vi.fn<(...args: [number | string, number, number | string]) => Promise<GitLabMergeRequestNote>>();
  const createMergeRequestNote = vi.fn(async () => ({ id: 45 }));
  const mr: GitLabMergeRequestDetails = { id: 1045, iid: task.mergeRequest!.iid, project_id: 123, source_branch: "feature", target_branch: "main", state: "opened", sha: task.headSha,
    ...(agy && { source_project_id: 123, target_project_id: 123 }) };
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
  const post = (action: "open" | "close" | "token", payload: Record<string, unknown> = {}, origin = cfg.publicBaseUrl) => app.inject({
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
  return { app, store, task, sessions, process, runner, proxy, start, grants, grant, addonBindingId, access, factory, getMergeRequest, mr, post,
    command, commandPayload, authenticateUserId, createMergeRequestNote, getMergeRequestNote, listMergeRequestDiffVersions, diffVersion,
    setUser: (next: AuthenticatedGitLabUser | undefined) => { signedIn = next; } };
}

const agyAddon = {
  id: "addon-agy", displayName: "AGY", serviceId: "gemini", login: ["apikey"], operations: ["review", "session"],
  image: "example.test/agy@sha256:" + "1".repeat(64),
  substrateGeminiImage: "example.test/review@sha256:" + "2".repeat(64),
  substrateGeminiSession: { projectId: 123, projectPath: "test/substrate", image: "example.test/terminal@sha256:" + "3".repeat(64) },
};
const addons = (value: unknown) => parseCodingAgentAddons(JSON.stringify([value]));

it("requires the separate, pinned AGY terminal role without extending proposal or ordinary review permissions", async () => {
  for (const image of ["example.test/terminal:latest", agyAddon.image, agyAddon.substrateGeminiImage]) {
    expect(() => addons({ ...agyAddon, substrateGeminiSession: { ...agyAddon.substrateGeminiSession, image } })).toThrow();
  }
  expect(() => addons({ ...agyAddon, substrateGeminiImage: undefined })).toThrow();
  const scope = { projectId: 123, projectPath: "test/substrate" };
  const approval = { ...agyAddon, operations: ["review"], approvedMrPatch: scope };
  for (const role of [undefined, { ...agyAddon.substrateGeminiSession, projectId: 124 },
    { ...agyAddon.substrateGeminiSession, projectPath: "other/project" }, agyAddon.substrateGeminiSession]) {
    const f = await fixture({ codingAgentAddons: addons({ ...approval, substrateGeminiSession: role }) }, "substrate", "addon-agy");
    try {
      expect(f.sessions.acceptsSubstrateSession(f.task)).toBe(role === agyAddon.substrateGeminiSession);
      expect(f.sessions.acceptsSubstrateSession({ ...f.task, trigger: "MR_FIX_PLAN" })).toBe(false);
      expect(f.sessions.acceptsSubstrateSession({ ...f.task, payload: { runnerSubstrateReview: true } })).toBe(false);
      if (role !== agyAddon.substrateGeminiSession) expect((await f.post("open")).statusCode).toBe(503);
      expect(f.start).not.toHaveBeenCalled();
      expect(f.runner.startInteractive).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  }
});

describe.each(["docker", "substrate"] as const)("%s task terminal", backend => {
  it.each(["launch", "reconnect"])("rejects %s after an owner binds the same AGY key again", async phase => {
    const f = await fixture({ codingAgentAddons: addons(agyAddon) }, backend, "addon-agy");
    try {
      expect((await f.post("open")).json().session.status).toBe("OPEN");
      if (phase === "reconnect") {
        const first = new Socket();
        await f.sessions.attach(f.task.id, user(), first);
        expect(f.sessions.hasActiveProcess(f.task.id)).toBe(true);
        f.process.emit("data", "private-buffer");
        first.emit("close");
      }
      expect(await f.store.deleteCredentialBinding(f.addonBindingId!)).toBe(true);
      expect((await f.store.createCredentialBinding(f.grant)).id).not.toBe(f.addonBindingId);
      const socket = new Socket();
      await f.sessions.attach(f.task.id, user(), socket);
      expect(socket.close).toHaveBeenCalledWith(4409, "no_credential_bound");
      expect(socket.send).not.toHaveBeenCalled();
      expect(f.runner.startInteractive).toHaveBeenCalledTimes(backend === "docker" && phase === "reconnect" ? 1 : 0);
      expect(f.grants).toHaveLength(backend === "substrate" && phase === "reconnect" ? 1 : 0);
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it.each(["apikey", "oauth"] as const)("reattaches the owner to the same AGY %s process, denies other users and tears down exactly once", async method => {
    const f = await fixture({ codingAgentAddons: addons({ ...agyAddon, login: ["apikey", "interactive"] }) },
      backend, "addon-agy", method);
    try {
      if (backend === "substrate") {
        f.mr.source_project_id = 124;
        expect((await f.post("open")).statusCode).toBe(409);
        f.mr.source_project_id = 123;
      }
      const opening = (await f.post("open")).json().session;
      expect(opening).toMatchObject({ gitlabUsername: "alice", status: "OPEN" });
      const first = new Socket();
      await f.sessions.attach(f.task.id, user(), first);
      f.process.emit("data", "fixture-terminal-output");
      first.emit("close");
      const other = user(2, "bob");
      const stranger = new Socket();
      await f.sessions.attach(f.task.id, other, stranger);
      expect(stranger.close).toHaveBeenCalledWith(4403, "Session belongs to another GitLab user");
      expect(stranger.send).not.toHaveBeenCalled();
      f.setUser(other);
      expect((await f.post("close", { sessionId: opening.id })).statusCode).toBe(403);
      f.setUser(user());
      expect((await f.post("open")).json().session.id).toBe(opening.id);
      const otherKey = await f.store.createCredential({ agent: "addon-agy", addonServiceId: "gemini", method: "apikey",
        label: "Synthetic second key", ownerGitlabUserId: 1, ownerUsername: "alice" });
      await f.store.createCredentialBinding({ ...f.grant, credentialId: otherKey.id, boundAt: "2026-02-01T00:00:00.000Z" });
      const resumed = new Socket();
      await f.sessions.attach(f.task.id, user(), resumed);
      expect(resumed.send).toHaveBeenCalledWith(expect.stringContaining("fixture-terminal-output"));
      expect(f.start).toHaveBeenCalledTimes(backend === "substrate" ? 1 : 0);
      expect(f.runner.startInteractive).toHaveBeenCalledTimes(backend === "docker" ? 1 : 0);
      expect(f.grants).toEqual(backend === "substrate"
        ? [{ credentialId: "fixture-agy-binding", model: method === "oauth" ? "agy-default" : "fixture-model" }] : []);
      expect((await f.post("close", { sessionId: opening.id })).json().session.status).toBe("CLOSED");
      expect(f.process.terminate).toHaveBeenCalledTimes(1);
      expect(f.sessions.hasActiveProcess(f.task.id)).toBe(false);
      expect(f.sessions.hasPendingProcess(f.task.id)).toBe(false);
      expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("opens once, replays only to its owner and closes only the observed session", async () => {
    const f = await fixture({ webhookSecret: "synthetic-webhook" }, backend);
    const detail = () => f.app.inject({ url: `/api/tasks/${f.task.id}`, headers: { cookie: "synthetic-test-cookie" } });
    const start = backend === "docker" ? f.runner.startInteractive : f.start;
    try {
      expect((await detail()).json().sessionTerminalOpen).toBe(true);
      const opening = (await f.post("open")).json().session;
      expect(opening).toMatchObject({ gitlabUsername: "alice", status: "OPEN" });
      expect((await f.post("open")).json().session).toEqual(opening);
      // A project can move to native sessions while its Docker terminal is still open.
      if (backend === "docker") vi.spyOn(f.sessions, "substrateSessionsAvailable").mockReturnValue(true);
      expect((await f.command("/session open")).json()).toMatchObject({ status: "session_opened", taskId: f.task.id });
      expect((await f.command("/session url")).json()).toMatchObject({ status: "session_url_posted", taskId: f.task.id });
      expect((await f.store.listTasks())).toHaveLength(1);
      expect(start).not.toHaveBeenCalled();
      const first = new Socket();
      await f.sessions.attach(f.task.id, user(), first);
      f.process.emit("data", "private synthetic output");
      expect(first.send).toHaveBeenCalledWith("private synthetic output");
      first.emit("close");
      expect((await f.post("token")).statusCode).toBe(200);
      const owner = await detail();
      expect(owner.json().session).toEqual(opening);
      expect(owner.body).not.toMatch(/private synthetic output|attachTokenHash|synthetic-alice-token/);

      const other = user(2, "bob");
      f.setUser(other);
      const foreign = await detail();
      expect(foreign.json()).not.toHaveProperty("session");
      expect(foreign.json().sessionTerminalOpen).toBe(false);
      expect(foreign.body).not.toContain(opening.id);
      expect(foreign.body).not.toContain("private synthetic output");
      expect((await f.post("open")).statusCode).toBe(403);
      expect((await f.post("token")).statusCode).toBe(403);
      expect((await f.post("close", { sessionId: opening.id })).statusCode).toBe(403);
      expect((await f.command("/session url", 2)).json()).toEqual({ status: "session_url_posted", active: false });
      expect((await f.command("/session close", 2)).json()).toMatchObject({ reason: "oauth_session_owner_required" });
      const denied = new Socket();
      await f.sessions.attach(f.task.id, other, denied);
      expect(denied.close).toHaveBeenCalledWith(4403, "Session belongs to another GitLab user");
      expect(denied.send).not.toHaveBeenCalled();

      f.setUser(user());
      const resumed = new Socket();
      await f.sessions.attach(f.task.id, user(), resumed);
      expect(resumed.send).toHaveBeenCalledWith(expect.stringContaining("private synthetic output"));
      expect(start).toHaveBeenCalledTimes(1);
      if (backend === "docker") {
        expect(f.start).not.toHaveBeenCalled();
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ taskId: f.task.id,
          workspaceHostPath: f.task.workspacePath, secretEnv: expect.objectContaining({ GITLAB_TOKEN: user().accessToken }) }));
        expect(vi.mocked(f.runner.startInteractive).mock.calls[0]![0].containerName).toBeUndefined();
      } else {
        expect(f.runner.startInteractive).not.toHaveBeenCalled();
        expect(f.start.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ id: f.task.id, headSha: f.task.headSha })]));
      }
      expect((await f.post("close", { sessionId: opening.id })).json().session.status).toBe("CLOSED");
      expect(f.process.terminate).toHaveBeenCalledTimes(1);
      const reopened = (await f.post("open")).json().session;
      expect(reopened.id).not.toBe(opening.id);
      expect((await f.post("close", { sessionId: opening.id })).statusCode).toBe(409);
      expect((await detail()).json().session).toEqual(reopened);
      expect((await f.command("/session close")).json().status).toBe("session_closed");
      expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("denies a pre-revocation CLI reconnect and stops the remaining attachment when project access is withdrawn", async () => {
    const f = await fixture({}, backend);
    try {
      const address = await f.app.listen({ host: "127.0.0.1", port: 0 });
      expect((await f.post("open")).statusCode).toBe(200);
      const first = new Socket(), remaining = Object.assign(new Socket(), { readyState: 1 });
      await f.sessions.attach(f.task.id, user(), first);
      await f.sessions.attach(f.task.id, user(), remaining);
      f.process.emit("data", "private synthetic output");
      expect(first.send).toHaveBeenCalledWith("private synthetic output");
      remaining.emit("message", "before");
      expect(f.process.write).toHaveBeenCalledWith("before");
      const issued = await f.post("token");
      expect(issued.statusCode).toBe(200);
      const token = /^CI_AGENT_SESSION_TOKEN='?([A-Za-z0-9_-]+)/.exec(issued.json().cliCommand)?.[1];
      expect(Boolean(token)).toBe(true);
      f.access.mockResolvedValue(false);
      first.emit("close");
      const reconnect = new WebSocket(address.replace(/^http/, "ws") + `/api/tasks/${f.task.id}/session`,
        { headers: { authorization: `Bearer ${token}` } });
      const frames = vi.fn();
      reconnect.on("message", frames);
      try {
        const [code] = await once(reconnect, "close", { signal: AbortSignal.timeout(3000) });
        expect(code).toBe(4404);
        expect(frames).not.toHaveBeenCalled();
      } finally { reconnect.terminate(); }
      expect((await f.post("open")).statusCode).toBe(404);
      expect((await f.post("token")).statusCode).toBe(404);
      remaining.close.mockImplementationOnce(() => {
        remaining.readyState = 2; // CLOSING: peer has not yet acknowledged the close frame.
        remaining.emit("message", "late input");
        f.process.emit("data", "late output");
      });
      await f.sessions.revalidateAuthorizations();
      expect(remaining.close).toHaveBeenCalledWith(4403, "Session authorization revoked");
      expect(f.process.write).toHaveBeenCalledTimes(1);
      expect(remaining.send).not.toHaveBeenCalledWith("late output");
      expect(first.send).not.toHaveBeenCalledWith("late output");
      expect(f.process.terminate).toHaveBeenCalledTimes(1);
      expect(backend === "docker" ? f.runner.startInteractive : f.start).toHaveBeenCalledTimes(1);
      expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("survives routine maintenance, reconnects the same opening and releases it at the original deadline", async () => {
    const f = await fixture({}, backend);
    const id = f.task.id, minute = 60_000;
    const owner = { ...user(), accessTokenExpiresAt: new Date(Date.now() + 180 * minute).toISOString() };
    const sweep = async () => {
      await applyStoredStateRetention({ config: config(), store: f.store });
      const closed = await f.sessions.closeExpired();
      await f.sessions.revalidateAuthorizations();
      return closed;
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      f.setUser(owner);
      expect((await f.post("open")).statusCode).toBe(200);
      const opening = (await f.store.getSession(id))!;
      const opened = Date.parse(opening.createdAt), deadline = Date.parse(opening.expiresAt);
      const first = new Socket();
      await f.sessions.attach(id, owner, first);
      const hold = f.start.mock.calls[0]?.[5];
      expect(hold?.(f.process)).toBeUndefined(); // A connected terminal cannot suspend.
      vi.setSystemTime(opened + 15 * minute);
      expect(await sweep()).toEqual([]);
      const maintainedAt = new Date().toISOString();
      expect(await f.store.getSession(id)).toMatchObject({ id: opening.id, status: "OPEN" });
      f.process.emit("data", "fixture after maintenance");
      expect(first.send).toHaveBeenCalledWith("fixture after maintenance");
      first.emit("close");

      let resumedProcess = f.process, suspendedAt: string | null = null;
      if (backend === "substrate") {
        // Drive the runtime's checkpoint callback. PostgreSQL tests check the
        // warning, reservation, snapshot and wake fences independently.
        const finish = hold!(f.process)!;
        const racing = new Socket();
        await f.sessions.attach(id, owner, racing);
        expect(racing.close).toHaveBeenCalledWith(1011, expect.any(String));
        expect(racing.send).not.toHaveBeenCalled();
        racing.emit("close");
        vi.setSystemTime(opened + 16 * minute);
        finish(true);
        suspendedAt = new Date().toISOString();
        resumedProcess = new Process();
        f.start.mockResolvedValueOnce({ process: resumedProcess, redactor: createSecretRedactor([]) });
      }
      expect(await sweep()).toEqual([]);
      expect(f.sessions.hasActiveProcess(id)).toBe(backend === "docker");
      expect(f.process.terminate).not.toHaveBeenCalled();
      vi.setSystemTime(opened + 17 * minute);
      const resumed = new Socket();
      await f.sessions.attach(id, owner, resumed);
      const reconnectedAt = new Date().toISOString();
      expect(resumed.close).not.toHaveBeenCalled();
      expect(await f.store.getSession(id)).toMatchObject({ id: opening.id, createdAt: opening.createdAt,
        expiresAt: opening.expiresAt, status: "OPEN", gitlabUserId: owner.id });
      if (backend === "substrate") {
        expect(f.start).toHaveBeenCalledTimes(2);
        expect(f.start.mock.calls[1]![1]).toMatchObject({ id: opening.id, createdAt: opening.createdAt });
        f.process.emit("close"); // A late event from the pre-checkpoint handle cannot close the wake.
      } else {
        expect(f.runner.startInteractive).toHaveBeenCalledTimes(1);
        expect(tryAcquireWorkspaceLease(f.task.workspacePath!)).toBeUndefined();
        expect(tryAcquireMergeRequestLease(123, 45)).toBeUndefined();
      }
      resumed.emit("message", "accepted after reconnect");
      expect(resumedProcess.write).toHaveBeenCalledWith("accepted after reconnect");
      vi.setSystemTime(deadline - 1);
      expect(await sweep()).toEqual([]);
      expect(f.sessions.hasActiveProcess(id)).toBe(true);
      vi.setSystemTime(deadline);
      expect(await sweep()).toEqual([id]);
      expect(resumedProcess.terminate).toHaveBeenCalledTimes(1);
      expect(f.sessions.hasActiveProcess(id)).toBe(false);
      expect(f.sessions.hasPendingProcess(id)).toBe(false);
      if (backend === "docker") {
        const workspace = tryAcquireWorkspaceLease(f.task.workspacePath!), mr = tryAcquireMergeRequestLease(123, 45);
        workspace?.(); mr?.();
        expect(workspace).toBeDefined();
        expect(mr).toBeDefined();
      }
      const releasedAt = new Date().toISOString();
      expect(await f.store.getSession(id)).toMatchObject({ id: opening.id, status: "CLOSED" });
      const late = new Socket();
      await f.sessions.attach(id, owner, late);
      expect(late.close).toHaveBeenCalledWith(4404, "No active session");
      expect(late.send).not.toHaveBeenCalled();
      expect(await sweep()).toEqual([]);
      const expired = (await f.store.listAuditEvents({ taskId: id, actions: ["session_close"] })).filter(e => e.result === "expired");
      expect(expired).toHaveLength(1);
      expect(JSON.parse(expired[0]!.detail!)).toEqual({ sessionId: opening.id, openedAt: opening.createdAt,
        expiresAt: opening.expiresAt, via: "sweep" });
      console.info("Synthetic session maintenance (controlled clock, local handles)", { backend, openedAt: opening.createdAt,
        maintainedAt, suspendedAt, reconnectedAt, expiresAt: opening.expiresAt, releasedAt });
    } finally { vi.useRealTimers(); await f.sessions.close(id); await f.app.close(); }
  });

  it("closes the terminal after a write grant is downgraded", async () => {
    const f = await fixture({}, backend);
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      await f.sessions.attach(f.task.id, user(), new Socket());
      f.setUser({ ...user(), scopes: ["read_api"] });
      await f.sessions.revalidateAuthorizations();
      expect(f.process.terminate).toHaveBeenCalledTimes(1);
      expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it.each(["closed", "new generation", "new head"])("keeps close available but blocks reopen for a %s lifecycle", async change => {
    const f = await fixture({}, backend);
    const detail = async () => (await f.app.inject({ url: `/api/tasks/${f.task.id}`,
      headers: { cookie: "synthetic-test-cookie" } })).json();
    try {
      const opening = (await f.post("open")).json().session;
      await f.store.upsertMergeRequestLifecycle({
        projectId: 123, mergeRequestIid: 45, generation: change === "new generation" ? 2 : 1,
        status: change === "closed" ? "CLOSED" : "OPEN", headSha: change === "new head" ? "b".repeat(40) : f.task.headSha,
        containerId: f.task.containerId ?? "", workspacePath: f.task.workspacePath ?? "",
      });
      expect(await detail()).toMatchObject({ sessionTerminalOpen: true, session: opening });
      expect((await f.post("close", { sessionId: opening.id })).statusCode).toBe(200);
      expect((await detail()).sessionTerminalOpen).toBe(false);
      expect(f.getMergeRequest).toHaveBeenCalledTimes(1); // Only the first open contacted GitLab.
      const blocked = await f.post("open");
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json()).toMatchObject({ reason: "merge_request_changed" });
    } finally { await f.sessions.close(f.task.id); await f.app.close(); }
  });

  it("refuses a changed MR before opening a terminal", async () => {
    const f = await fixture({}, backend);
    try {
      f.mr.sha = "b".repeat(40);
      expect((await f.post("open")).json()).toMatchObject({ reason: "merge_request_changed" });
      expect(await f.store.getSession(f.task.id)).toBeUndefined();
    } finally { await f.app.close(); }
  });
});

it("does not attach a Docker terminal after the retained workspace changed", async () => {
  const f = await fixture({}, "docker");
  try {
    const session = (await f.post("open")).json().session;
    await f.store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 45, generation: 1, headSha: f.task.headSha,
      status: "OPEN", containerId: f.task.containerId!, workspacePath: "/tmp/synthetic/replacement" });
    await expect(f.sessions.attach(f.task.id, user(), new Socket())).rejects.toThrow(/lifecycle/);
    expect(f.runner.startInteractive).not.toHaveBeenCalled();
    expect((await f.post("close", { sessionId: session.id })).statusCode).toBe(200);
    expect((await f.post("open")).json()).toMatchObject({ reason: "merge_request_changed" });
  } finally { await f.sessions.close(f.task.id); await f.app.close(); }
});

describe("Substrate task console and GitLab Session alias", () => {
  it("distinguishes a secondary native review from the legacy Runner session flow", async () => {
    const f = await fixture();
    try {
      const read = async () => (await f.app.inject({ url: `/api/tasks/${f.task.id}`,
        headers: { cookie: "synthetic-test-cookie" } })).json();
      expect((await read()).sessionTerminalOpen).toBe(true);
      vi.spyOn(f.sessions, "substrateSessionsAvailable").mockImplementation(id => id === 456);
      expect((await read()).sessionTerminalOpen).toBe(false);
      expect((await f.post("open")).statusCode).toBe(503);
      expect(f.start).not.toHaveBeenCalled();
      expect(f.runner.startInteractive).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });

  it.each([
    { type: "select-completed-turn" },
    { type: "confirm-completed-turn", turnId: "85dfe02d-734a-474e-a27a-dc305c8744dc" },
  ])("keeps v2 input while rejecting a retired terminal control packet", async packet => {
    const f = await fixture({ webhookSecret: "synthetic-webhook" });
    const socket = new Socket();
    try {
      expect((await f.post("open")).statusCode).toBe(200);
      await f.sessions.attach(f.task.id, user(), socket, { terminalProtocol: "ci-agent-terminal.v2" });
      expect(socket.send.mock.calls).toEqual([[JSON.stringify({ type: "ready" })]]);
      socket.emit("message", JSON.stringify({ type: "input", data: "ordinary input" }));
      expect(f.process.write.mock.calls).toEqual([["ordinary input"]]);
      socket.emit("message", JSON.stringify(packet));
      expect(socket.close).toHaveBeenCalledWith(1002, "Invalid terminal input packet");
      expect(f.process.write).toHaveBeenCalledTimes(1);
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
      expect(status.json().sessionTerminalOpen).toBe(false);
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
  it.each(["docker", "substrate"] as const)("requires OAuth, write scope, same origin and Developer access on %s", async backend => {
    const f = await fixture({}, backend);
    try {
      f.setUser(undefined); expect((await f.post("open")).statusCode).toBe(401);
      f.setUser({ ...user(), scopes: ["read_api"] }); expect((await f.post("open")).statusCode).toBe(403);
      f.setUser(user()); expect((await f.post("open", {}, "https://evil.example")).statusCode).toBe(403);
      f.access.mockResolvedValue(false); expect((await f.post("open")).statusCode).toBe(404);
      expect(f.factory).not.toHaveBeenCalled(); expect(await f.store.getSession(f.task.id)).toBeUndefined();
    } finally { await f.app.close(); }
  });

  it.each(["docker", "substrate"] as const)("rejects caller-supplied owner, agent and credential fields on %s", async backend => {
    const f = await fixture({}, backend);
    try { expect((await f.post("open", { gitlabUserId: 2, agent: "codex", credentialId: "other" })).statusCode).toBe(400); expect(await f.store.getSession(f.task.id)).toBeUndefined(); }
    finally { await f.app.close(); }
  });

});
