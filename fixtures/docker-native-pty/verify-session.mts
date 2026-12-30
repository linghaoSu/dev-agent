import assert from "node:assert/strict";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabUserAuth } from "../../apps/server/src/http/gitlab-user-auth.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { DOCKER_SESSION_OPEN_HEAD_KEY } from "../../apps/server/src/review-question/public-task.ts";
import { createDockerSessionCredentialOwner, reconcileDockerCredentialReservations } from "../../apps/server/src/runtime/docker/credential-reservation.ts";
import { createDockerMrWorkspaceFence } from "../../apps/server/src/runtime/docker/mr-workspace-fence.ts";
import { nativeCredentialKey } from "../../apps/server/src/runtime/native-credential-key.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { tryAcquireWorkspaceLease, tryAcquireMergeRequestLease } from "../../apps/server/src/workspace-lease.ts";
import { workspaceContainerPathForTask } from "../../apps/server/src/workspace-container-path.ts";
import { PROTECTED_GIT_HOOKS_PATH, WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import type { InteractiveSessionOptions } from "../../packages/runner/src/agent-runner.ts";
import { startDockerCodexOAuthEgress } from "../../packages/runner/src/docker-codex-oauth-egress.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { enforceCredentialId, enforceSessionGate } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceSessionManager } from "../../tests/helpers/enforce-session.ts";
import { startFixtureCodexOAuthWire } from "../docker-issue-plan/codex-oauth-wire.mts";

const { Terminal } = createRequire(import.meta.url)("@xterm/headless") as typeof import("@xterm/headless");

assert.equal(process.env.GITHUB_ACTIONS, "true");
const native = process.argv[2] === "--agy-native";
const agyOAuth = native || process.argv[2] === "--agy-oauth";
const agy = process.argv[2] === "--agy" || agyOAuth;
const runnerImage = agy ? process.env.AGY_DOCKER_CANDIDATE : process.env.INTEGRATED_RUNNER_IMAGE;
assert(runnerImage && (agy || /^sha256:[a-f0-9]{64}$/.test(runnerImage)));

const ownerReplicaRoot = process.argv[2] === "--docker-lease-owner" ? process.argv[3] : undefined;
const root = ownerReplicaRoot ?? await mkdtemp(join(tmpdir(), "docker-webtty-oauth-"));
await mkdir(join(root, "credentials", enforceCredentialId("claude")), { recursive: true, mode: 0o700 });
const origin = "http://console.fixture.invalid";
const durableHead = agyOAuth ? process.env.AGY_REVISION! : "a".repeat(40);
const gitlab = createServer(async (request, reply) => {
  const path = request.url?.split("?", 1)[0];
  if (path === "/oauth/token") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const code = new URLSearchParams(body).get("code");
    if (code !== "owner" && code !== "other") {
      reply.writeHead(400).end();
      return;
    }
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      access_token: `access-${code}`, refresh_token: `refresh-${code}`,
      expires_in: 7200, scope: "api write_repository",
    }));
    return;
  }
  if (path === "/api/v4/user") {
    const owner = request.headers.authorization === "Bearer access-owner";
    if (!owner && request.headers.authorization !== "Bearer access-other") {
      reply.writeHead(401).end();
      return;
    }
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: owner ? 1 : 2, username: owner ? "owner" : "other",
    }));
    return;
  }
  const durableMr = "/api/v4/projects/123/merge_requests/3";
  if (path === durableMr) {
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: 901, iid: 3, project_id: 123, source_project_id: 123, target_project_id: 123,
      state: "opened", source_branch: "feature", target_branch: "main", sha: durableHead, diff_refs: { head_sha: durableHead } }));
    return;
  }
  if (path === "/api/v4/projects/123") {
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: 123, permissions: { project_access: { access_level: 30 } },
    }));
    return;
  }
  reply.writeHead(404).end();
});
gitlab.listen(0, "127.0.0.1");
await once(gitlab, "listening");
gitlab.unref();
const gitlabAddress = gitlab.address();
assert(gitlabAddress && typeof gitlabAddress !== "string");

const config = loadConfig({
  PUBLIC_BASE_URL: origin,
  GITLAB_URL: `http://127.0.0.1:${gitlabAddress.port}`,
  GITLAB_FE_PR_TOKEN: "fixture-bot",
  GITLAB_OAUTH_CLIENT_ID: "fixture-client",
  GITLAB_OAUTH_CLIENT_SECRET: "fixture-secret",
  GITLAB_USER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  WORKSPACE_ROOT: root,
  CREDENTIALS_ROOT: join(root, "credentials"),
  CREDENTIALS_ROOT_HOST: join(root, "credentials"),
  RUNNER_BACKEND: "docker",
  RUNNER_DOCKER_NETWORK: "none",
  RUNNER_IMAGE: runnerImage,
  ...(agy && { CODING_AGENT_ADDONS: JSON.stringify([{
    id: "addon-agy", displayName: "AGY", image: runnerImage, login: ["apikey", "interactive"], serviceId: "gemini",
    ...(native && { operations: ["review", "session"], substrateGeminiImage: "example.test/unused-review@sha256:" + "a".repeat(64),
      substrateGeminiSession: { projectId: 123, projectPath: "synthetic/project", image: process.env.AGY_SESSION_IMAGE } }),
  }]) }),
  CLAUDE_EXECUTABLE: "/fixture-native",
  CODEGRAPH_INSTALL_ENABLED: "0",
  CODEGRAPH_INIT_ENABLED: "0",
  BROWSER_ARTIFACT_ROOT: "",
});

class FixtureStore extends InMemoryStore {
  deadline?: { taskId: string; expiresAt: string };

  override createSession(...args: Parameters<InMemoryStore["createSession"]>) {
    if (args[0] === this.deadline?.taskId) args[3] = this.deadline.expiresAt;
    return super.createSession(...args);
  }
}

if (native) assert.match(process.env.DATABASE_URL!, /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:[0-9]+\/plan_editor$/);
const db = native ? await openDurableFixtureDatabase() : undefined;
let disposeNative: (() => Promise<void>) | undefined;
const store = db ? new PrismaTaskStore(db) : new FixtureStore();
const runner = new DockerAgentRunner();
const startInteractive = runner.startInteractive.bind(runner);
const sessions = createEnforceSessionManager(store, config, runner);
const userAuth = new GitLabUserAuth(config, store);
const queue = createTaskQueue(undefined);
const app = await createEnforceServerApp({ config, store, runner, sessions, userAuth, queue });
app.log.level = "silent";
const tasks: string[] = [];
const sockets: WebSocket[] = [];

function cookie(header: string | string[] | undefined, name: string): string {
  const match = [header].flat().find(value => value?.startsWith(`${name}=`));
  assert(match, `Missing ${name} cookie`);
  return match.split(";")[0]!;
}

async function login(code: string, server = app): Promise<string> {
  const start = await server.inject("/api/auth/gitlab/start");
  assert.equal(start.statusCode, 302);
  const state = new URL(String(start.headers.location)).searchParams.get("state");
  assert(state);
  const callback = await server.inject({
    url: `/api/auth/gitlab/callback?${new URLSearchParams({ code, state })}`,
    headers: { cookie: cookie(start.headers["set-cookie"], "ci_agent_oauth_state") },
  });
  assert.equal(callback.statusCode, 302);
  return cookie(callback.headers["set-cookie"], "ci_agent_gitlab_session");
}

async function until<T>(description: string, read: () => T | undefined | Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error(`Did not observe ${description}`);
}

function attach(address: string, taskId: string, cookieValue: string, resize = true) {
  const ws = new WebSocket(`${address}/api/tasks/${taskId}/session${resize ? "?terminalResize=1" : ""}`, "ci-agent-terminal.v2", {
    headers: { origin, cookie: cookieValue },
  });
  sockets.push(ws);
  let output = "";
  const controls: Array<{ type: string; resize?: boolean; cols?: number; rows?: number; selectCompletedTurn?: boolean; confirmCompletedTurn?: boolean; turnId?: string | null;
    preview?: { text: string; answer: string }; approvalId?: string | null }> = [];
  const closed = once(ws, "close");
  ws.on("message", data => {
    const frame = JSON.parse(data.toString());
    if (frame.type === "data") output += frame.data;
    else controls.push(frame);
  });
  return { ws, closed, control: (type: string) => controls.find(frame => frame.type === type),
    takeControl: (type: string) => {
      const index = controls.findIndex(frame => frame.type === type);
      return index === -1 ? undefined : controls.splice(index, 1)[0];
    },
    text: (pattern: RegExp) => pattern.exec(output) ?? undefined };
}

function hasContainer(taskId: string): boolean {
  return spawnSync("docker", ["inspect", taskId], { stdio: "ignore", timeout: 5_000 }).status === 0;
}

function containerId(taskId: string): string {
  return execFileSync("docker", ["inspect", "--format", "{{.Id}}", taskId], { encoding: "utf8", timeout: 5_000 }).trim();
}

async function openDurableFixtureDatabase() {
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
  const { PrismaClient } = await import("../../apps/server/node_modules/@prisma/client/index.js");
  return new PrismaClient({ datasources: { db: { url: databaseUrl } } });
}

async function verifyDurableOwnerRestart(): Promise<void> {
  const db = await openDurableFixtureDatabase();
  const durableStore = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
  const durableRunner = new DockerAgentRunner();
  const start = durableRunner.startInteractive.bind(durableRunner);
  const directory = await mkdtemp(join(root, "durable-owner-"));
  const credentials = join(directory, "credentials");
  const credentialId = enforceCredentialId("codex");
  const codexHome = join(credentials, credentialId);
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  const workspacePath = join(directory, "workspace");
  await mkdir(workspacePath);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", workspacePath], { stdio: "ignore", timeout: 5_000 });
  const draftFile = join(workspacePath, "draft.txt");
  {
    await writeFile(draftFile, "original tracked file\n");
    execFileSync("git", ["-C", workspacePath, "add", "draft.txt"], { stdio: "ignore", timeout: 5_000 });
    execFileSync("git", ["-C", workspacePath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "--quiet", "-m", "Fixture checkout"], { stdio: "ignore", timeout: 5_000 });
  }
  const durableConfig = { ...config, credentialsRoot: credentials, credentialsRootHost: credentials,
    codexExecutable: "/usr/local/bin/codex" };
  const gate = enforceSessionGate(durableStore, durableConfig);
  const workspaceProvider = new WorkspaceProvider(durableConfig);
  const durableSessions = new SessionManager(durableStore, durableConfig, durableRunner, workspaceProvider,
    gate.resolveCredentialAttribution, gate.credentialScopeGate, undefined, undefined, undefined,
    createDockerSessionCredentialOwner(db));
  const bot = new GitLabClient({ baseUrl: durableConfig.gitlabUrl, token: "fixture-bot" });
  const durableApp = await createEnforceServerApp({ config: durableConfig, store: durableStore, runner: durableRunner,
    sessions: durableSessions, userAuth: new GitLabUserAuth(durableConfig, durableStore), gitlabClient: bot, queue }, { seedCredentials: false });
  durableApp.log.level = "silent";
  const headSha = durableHead;
  const lastReviewedSha = "c".repeat(40);
  await durableStore.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 3, generation: 1,
    containerId: "synthetic-durable-owner", workspacePath, headSha, lastReviewedSha, status: "OPEN" });
  const task = await durableStore.createTask({ trigger: "SESSION_OPEN", agent: "codex", workspacePath, generation: 1,
    dedupeSuffix: "docker-lease-owner",
    payload: { [DOCKER_SESSION_OPEN_HEAD_KEY]: headSha },
    triggerActor: { gitlabUserId: 1, username: "owner" }, project: { id: 123, pathWithNamespace: "synthetic/project" },
    mergeRequest: { iid: 3, sourceBranch: "feature", targetBranch: "main", title: "Synthetic durable Docker owner" } });
  await durableStore.createCredential({ id: credentialId, agent: "codex", method: "oauth", storageDir: credentialId,
    label: "Synthetic Docker owner credential", ownerGitlabUserId: 1, ownerUsername: "owner" });
  await durableStore.createCredentialBinding({ credentialId, runnerAgent: "codex", targetKind: "project", targetRef: "123", boundByUserId: 1 });
  await writeFile(join(codexHome, "config.toml"),
    `model = "gpt-5"\n[projects.${JSON.stringify(workspaceContainerPathForTask(task))}]\ntrust_level = "trusted"\n`);
  const wire = await startFixtureCodexOAuthWire(directory, codexHome, []);
  let relay: Awaited<ReturnType<typeof startDockerCodexOAuthEgress>> | undefined;
  const screen = new Terminal({ cols: 120, rows: 40, scrollback: 0, allowProposedApi: true });
  try {
    const address = (await durableApp.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
    const owner = await login("owner", durableApp);
    const other = await login("other", durableApp);
    await durableSessions.open(task);
    const opening = await durableStore.getSession(task.id);
    assert(opening?.status === "OPEN");
    const activeRelay = relay = await startDockerCodexOAuthEgress({ root: directory, connect: wire.connect, async stillCurrent() {
      const current = await durableStore.getSession(task.id);
      return current?.id === opening.id && current.createdAt === opening.createdAt && current.gitlabUserId === 1 && current.status === "OPEN";
    } });
    Object.assign(durableRunner, { startInteractive(options: InteractiveSessionOptions) {
      assert(options.taskId === task.id && options.agent === "codex" && options.nativeTerminal && options.ownedNativeCodexPeer);
      assert.equal(options.command?.[0], "/usr/local/bin/codex");
      assert.equal(options.dockerNetwork, "none");
      return start({ ...options,
        env: { ...options.env, CI_AGENT_NATIVE_PTY_FIXTURE_MODEL: "1", CODEX_CA_CERTIFICATE: "/run/ci-agent-codex-fixture-ca.pem" },
        volumeMounts: [...(options.volumeMounts ?? []),
          { source: activeRelay.socketPath, destination: "/run/ci-agent-codex-oauth.sock", readOnly: true },
          { source: wire.ca, destination: "/run/ci-agent-codex-fixture-ca.pem", readOnly: true }] });
    } });
    {
      assert(process.send);
      const gitConfig = join(workspacePath, ".git", "config");
      const originalGitConfig = await readFile(gitConfig);
      const startCompetingAttach = once(process, "message", { signal: AbortSignal.timeout(30_000) });
      process.send({ taskId: task.id });
      const [firstAttach] = await startCompetingAttach;
      assert.equal(firstAttach, "worker-preparing");
      assert.equal((await attach(address, task.id, owner).closed)[0], 1011);
      assert.deepEqual(await readFile(gitConfig), originalGitConfig);
      await assert.rejects(stat(join(workspacePath, PROTECTED_GIT_HOOKS_PATH)), { code: "ENOENT" });
      const beginOwnedAttach = once(process, "message", { signal: AbortSignal.timeout(30_000) });
      process.send("terminal-refused-while-worker-preparing");
      const [secondAttach] = await beginOwnedAttach;
      assert.equal(secondAttach, "worker-finished");
    }
    const terminal = attach(address, task.id, owner);
    terminal.ws.on("message", raw => {
      const packet = JSON.parse(raw.toString());
      if (packet.type === "data") screen.write(packet.data);
    });
    const send = (frame: object) => terminal.ws.send(JSON.stringify(frame));
    screen.onData(data => { if (terminal.ws.readyState === WebSocket.OPEN) send({ type: "input", data }); });
    const ready = await until("normal owned Docker terminal readiness", () => terminal.control("ready"));
    assert.equal(ready.resize, true);
    assert.equal(ready.selectCompletedTurn, undefined);
    assert.equal(ready.confirmCompletedTurn, undefined);
    assert.equal((await attach(address, task.id, other).closed)[0], 4403);
    const key = nativeCredentialKey("codex", credentialId);
    const reservation = await db.axCredentialReservation.findUnique({ where: { key } });
    const identity = reservation?.executionJson as { engineId: string; imageId: string; containerId: string; sessionId: string; sessionCreatedAt: string } | undefined;
    assert(reservation?.backend === "docker" && reservation.attemptId && identity?.engineId && identity.containerId);
    assert.equal(reservation.taskId, task.id);
    assert.equal(identity.sessionId, opening.id);
    assert.equal(identity.sessionCreatedAt, opening.createdAt);
    assert.equal(identity.imageId, runnerImage);
    assert.equal(containerId(identity.containerId), identity.containerId);
    {
      const initialLease = reservation.dockerSessionOwnerLeaseUntil;
      assert(initialLease && process.send);
      assert((await stat(join(workspacePath, PROTECTED_GIT_HOOKS_PATH, "pre-push"))).isFile());
      await writeFile(draftFile, "uncommitted terminal edit\n");
      await until("the original native terminal renewed its durable owner lease", async () => {
        const saved = await db.axCredentialReservation.findUnique({ where: { key } });
        if (saved?.dockerSessionOwnerLeaseUntil && saved.dockerSessionOwnerLeaseUntil > initialLease) return true;
        await delay(250);
      });
      const probe = once(process, "message", { signal: AbortSignal.timeout(30_000) });
      process.send({ taskId: task.id, sessionId: opening.id, containerId: identity.containerId });
      const [command] = await probe;
      assert.equal(command, "check-terminal");
      send({ type: "resize", sequence: 1, cols: 114, rows: 34 });
      assert.deepEqual(await until("the same native terminal resized after startup on another process", () => terminal.takeControl("resized")),
        { type: "resized", sequence: 1, cols: 114, rows: 34 });
      process.send("original-terminal-alive");
      await new Promise<never>(() => {}); // The hosted supervisor interrupts this process without application cleanup.
    }
  } finally {
    screen.dispose();
    try { await durableSessions.close(task.id); }
    finally {
      await relay?.close();
      await wire.close();
      await durableApp.close();
      await db.$disconnect();
      execFileSync("sudo", ["chown", "--no-dereference", "-R", String(process.getuid!()), codexHome], { stdio: "ignore", timeout: 5_000 });
    }
  }
}

async function verifyDockerOwnerRestartIsolation(): Promise<void> {
  const db = await openDurableFixtureDatabase();
  const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
  const key = nativeCredentialKey("codex", enforceCredentialId("codex"));
  const ownerRoot = await mkdtemp(join(root, "lease-owner-process-"));
  const ownerProcess = fork(process.argv[1]!, ["--docker-lease-owner", ownerRoot], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  let finishWorkerPreparation: (() => void) | undefined;
  let firstRun: Promise<void> | undefined;
  try {
    const [{ taskId }] = await once(ownerProcess, "message", { signal: AbortSignal.timeout(60_000) }) as [{ taskId: string }];
    const source = await store.getTask(taskId);
    assert(source?.workspacePath && source.mergeRequest && source.generation);
    const workspacePath = source.workspacePath;
    const draftFile = join(workspacePath, "draft.txt");
    const credentialId = enforceCredentialId("claude");
    await store.createCredential({ id: credentialId, agent: "claude", method: "oauth", storageDir: credentialId,
      label: "Synthetic competing Docker credential", ownerGitlabUserId: 2, ownerUsername: "other" });
    await store.createCredentialBinding({ credentialId, runnerAgent: "claude", targetKind: "project", targetRef: "123", boundByUserId: 2 });
    const workerTask = (dedupeSuffix: string) => store.createTask({ project: source.project, mergeRequest: source.mergeRequest,
      generation: source.generation, headSha: "a".repeat(40), trigger: "SESSION_ASK", agent: "claude", payload: {}, dedupeSuffix,
      triggerActor: { gitlabUserId: 2, username: "other" }, command: { kind: "ask", message: "Fixture ordinary question" } });
    let preparationCalls = 0;
    const waiting = new Promise<void>(resolve => { finishWorkerPreparation = resolve; });
    const worker = createWorkerForQueue({ store, config, queue, runner: new DockerAgentRunner(),
      ...enforceSessionGate(store, config), ownDockerMrWorkspace: createDockerMrWorkspaceFence(db), workspaceProvider: {
        async prepareMergeRequest() {
          preparationCalls++;
          await waiting;
          execFileSync("git", ["-C", workspacePath, "reset", "--hard", "HEAD"], { stdio: "ignore", timeout: 5_000 });
          throw new Error("Fixture stops after shared checkout preparation");
        },
        async prepareIssue() { throw new Error("Unexpected Issue task in MR workspace fixture"); },
        async isWorkspaceDirty() { return false; },
        async discardIssueWorkspace() {},
      } });
    const firstTask = await workerTask("worker-first");
    firstRun = worker.processTask(firstTask.id);
    await until("the ordinary Worker is preparing the shared checkout", () => preparationCalls === 1 || undefined);
    assert(await store.updateTaskIfStatus(firstTask.id, "RUNNING", { status: "CANCELLED" }));
    const competing = once(ownerProcess, "message", { signal: AbortSignal.timeout(30_000) });
    ownerProcess.send("worker-preparing");
    const [refused] = await competing;
    assert.equal(refused, "terminal-refused-while-worker-preparing");
    finishWorkerPreparation!();
    await firstRun;
    const started = once(ownerProcess, "message", { signal: AbortSignal.timeout(30_000) });
    ownerProcess.send("worker-finished");
    const [receipt] = await started as [{ taskId: string; sessionId: string; containerId: string }];
    const opening = await store.getSession(receipt.taskId);
    const reservation = await db.axCredentialReservation.findUnique({ where: { key } });
    assert(opening?.status === "OPEN" && opening.id === receipt.sessionId && reservation?.dockerSessionOwnerLeaseUntil);
    assert(!((await store.closeOpenSessions()).includes(receipt.taskId)));
    await reconcileDockerCredentialReservations(db);
    assert.deepEqual(await store.getSession(receipt.taskId), opening);
    assert.equal((await db.axCredentialReservation.findUnique({ where: { key } }))?.token, reservation.token);
    const secondTask = await workerTask("terminal-first");
    await worker.processTask(secondTask.id);
    assert.equal((await store.getTask(secondTask.id))?.status, "PENDING");
    assert((await store.getLogs(secondTask.id)).some(log => log.message.includes("Workspace is busy")));
    assert.equal(preparationCalls, 1);
    assert.equal(await readFile(draftFile, "utf8"), "uncommitted terminal edit\n");
    const acknowledged = once(ownerProcess, "message", { signal: AbortSignal.timeout(30_000) });
    ownerProcess.send("check-terminal");
    const [response] = await acknowledged;
    assert.equal(response, "original-terminal-alive");
    const exited = once(ownerProcess, "exit");
    assert(ownerProcess.kill("SIGKILL"));
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    await until("the interrupted owner's exact lease expires on the database clock", async () => {
      const [row] = await db.$queryRaw<Array<{ expired: boolean }>>`
        SELECT "dockerSessionOwnerLeaseUntil" <= (clock_timestamp() AT TIME ZONE 'UTC') AS expired
        FROM "AxCredentialReservation" WHERE key = ${key} AND token = ${reservation.token}`;
      if (row?.expired) return true;
      await delay(500);
    }, 60_000);
    await worker.processTask(secondTask.id);
    assert.equal((await store.getTask(secondTask.id))?.status, "PENDING");
    assert.equal(preparationCalls, 1);
    assert.equal(await readFile(draftFile, "utf8"), "uncommitted terminal edit\n");
    await reconcileDockerCredentialReservations(db);
    const reclaimed = await store.getSession(receipt.taskId);
    assert(reclaimed?.status === "CLOSED" && reclaimed.id === opening.id && reclaimed.createdAt === opening.createdAt);
    assert.equal(hasContainer(receipt.containerId), false);
    assert.equal(await db.axCredentialReservation.findUnique({ where: { key } }), null);
    await reconcileDockerCredentialReservations(db);
    assert.deepEqual(await store.getSession(receipt.taskId), reclaimed);
    await worker.processTask(secondTask.id);
    assert.equal(preparationCalls, 2);
    console.log("Docker startup preserved another process's live native Session and reclaimed its exact container and credential after confirmed owner loss");
    console.log("Docker WebTTY and the ordinary Worker excluded each other before checkout across processes and preserved the uncommitted edit");
  } finally {
    finishWorkerPreparation?.();
    await firstRun?.catch(() => undefined);
    if (ownerProcess.exitCode === null && ownerProcess.signalCode === null) {
      const interrupted = once(ownerProcess, "exit");
      if (ownerProcess.kill("SIGKILL")) await interrupted;
    }
    await db.$disconnect();
    execFileSync("sudo", ["chown", "--no-dereference", "-R", String(process.getuid!()), ownerRoot], { stdio: "ignore", timeout: 5_000 });
  }
}

async function verifyAgySession(address: string, owner: string, other: string) {
  const agent = "addon-agy";
  const credentialId = "fixture-agy";
  const credentials = join(root, "credentials", credentialId);
  await mkdir(credentials, { mode: 0o700 });
  if (agyOAuth) {
    assert(process.env.AGY_SESSION_AUTH_DIR);
    await copyFile(join(process.env.AGY_SESSION_AUTH_DIR, "auth.json"), join(credentials, "auth.json"));
  } else await writeFile(join(credentials, "auth.json"), JSON.stringify({ apiKey: "synthetic-agy" }), { mode: 0o600 });
  let starts = 0;
  if (agyOAuth && !native) {
    // Keep the production PTY and Session command, with a loopback-only Google simulator in this container.
    const tls = join(process.env.RUNNER_TEMP!, "agy-tls");
    Object.assign(runner, { startInteractive(options: InteractiveSessionOptions) {
      starts++;
      assert(options.nativeTerminal && options.dockerNetwork === "none" && options.command?.length);
      return startInteractive({ ...options, command: ["/usr/local/bin/node", "/fixture/session-oauth.mjs", ...options.command],
        volumeMounts: [...(options.volumeMounts ?? []),
          { source: join(process.cwd(), "fixtures/agy-addon"), destination: "/fixture" },
          { source: tls, destination: "/fixture-tls" }, { source: join(tls, "hosts"), destination: "/etc/hosts" }] });
    } });
  }
  await store.createCredential({ id: credentialId, agent, addonServiceId: "gemini", method: agyOAuth ? "oauth" : "apikey",
    ...(agyOAuth && { addonLoginMethod: "interactive" as const }),
    label: "Synthetic AGY", storageDir: credentialId, ownerGitlabUserId: 1, ownerUsername: "owner" });
  const binding = await store.createCredentialBinding({ credentialId, runnerAgent: agent, targetKind: "project", targetRef: "123", boundByUserId: 1 });
  const project = { id: 123, pathWithNamespace: "synthetic/project" };
  const workspacePath = join(process.env.RUNNER_TEMP!, "agy-workspace");
  const workspace = { workspacePath, containerId: "fixture-completed-review" };
  const task = await store.createTask({ agent, project, triggerActor: { gitlabUserId: 1, username: "owner" },
    ...(agyOAuth ? { trigger: "SLASH_REVIEW" as const, headSha: durableHead, generation: 1,
      mergeRequest: { iid: 3, sourceBranch: "feature", targetBranch: "main", title: "Fixture" },
      ...(!native && workspace), payload: {
        ...(native ? { runnerSubstrateReview: true } : { runnerRoute: "docker" }),
        providerResolved: { credentialId, addonBindingId: binding.id, ...(native
          ? { actual: "custom", gateway: "agy-native-oauth", model: "agy-default" } : { actual: "default" }) } } }
      : { trigger: "SESSION_OPEN" as const, payload: {}, workspacePath }) });
  tasks.push(task.id);
  const post = async (action: string, cookie: string, sessionId?: string, status = 200) => {
    const response = await app.inject({ method: "POST", url: "/api/tasks/" + task.id + "/session/" + action,
      headers: { origin, cookie }, payload: sessionId ? { sessionId } : {} });
    assert.equal(response.statusCode, status, action + " " + response.statusCode + " " + response.json().reason);
    return response.json().session;
  };
  const terminal = db && await (await import("../substrate-agy/terminal.mts")).installNativeTerminal(
    db, store, config, sessions, task, credentialId);
  disposeNative = terminal?.dispose;
  if (agyOAuth) {
    await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: 3, generation: 1, headSha: durableHead,
      status: "OPEN", ...(native ? { workspacePath: "", containerId: "" } : workspace) });
    if (!native) await store.updateTask(task.id, { status: "COMPLETED", startedAt: new Date().toISOString() });
    assert.equal((await post("open", owner)).status, "OPEN");
  } else await sessions.open(task);

  async function connect(cols: number) {
    const peer = attach(address, task.id, owner);
    assert.equal((await until("AGY terminal readiness", () => {
      if (peer.ws.readyState === WebSocket.CLOSED) throw new Error("WebTTY closed before readiness");
      return peer.control("ready");
    }, 100_000)).resize, true);
    await until("AGY terminal output", () => peer.text(/\x1b\[/));
    const size = { sequence: 1, cols, rows: 31 };
    peer.ws.send(JSON.stringify({ type: "resize", ...size }));
    assert.deepEqual(await until("AGY PTY resize", () => peer.control("resized")), { type: "resized", ...size });
    return peer;
  }
  const first = await connect(99);
  const opening = await store.getSession(task.id);
  assert(opening && opening.status === "OPEN" && opening.gitlabUserId === 1);
  const reconnect = async () => {
    first.ws.terminate();
    assert.equal((await first.closed)[0], 1006);
    assert.equal((await attach(address, task.id, other).closed)[0], 4403);
    if (agyOAuth) {
      await post("close", other, opening.id, 403);
      assert.equal((await post("open", owner)).id, opening.id);
    }
    const again = await connect(98);
    assert.equal((await store.getSession(task.id))?.id, opening.id);
    return again;
  };
  const close = async (peer: typeof first) => {
    if (agyOAuth) assert.equal((await post("close", owner, opening.id)).status, "CLOSED");
    else await sessions.close(task.id);
    await peer.closed;
    const closed = await store.getSession(task.id);
    assert.equal(closed?.id, opening.id);
    assert.equal(closed?.status, "CLOSED");
    assert.equal(sessions.hasActiveProcess(task.id), false);
    assert.equal(sessions.hasPendingProcess(task.id), false);
    assert.equal((await store.getCredential(credentialId))?.agent, agent);
    assert.equal((await attach(address, task.id, owner).closed)[0], 4404);
  };
  const receipt = { source: process.env.GITHUB_SHA, revision: durableHead, sessionId: opening.id, owner: 1, disconnect: 1006,
    foreignAttach: 4403, foreignClose: 403, sameSession: true, resized: [99, 98], status: "CLOSED", lateAttach: 4404 };
  if (terminal) {
    await terminal.observe(opening.id, 1);
    const again = await reconnect();
    await terminal.observe(opening.id, 2);
    await close(again);
    await terminal.collect(opening.id, receipt);
    return;
  }
  const container = containerId(task.id);
  const details = JSON.parse(execFileSync("docker", ["inspect", "--format",
    '{"network":{{json .HostConfig.NetworkMode}},"mounts":{{json .Mounts}}}', container], { encoding: "utf8" }));
  assert.equal(details.network, "none");
  // Closing this disposable container must remove the CLI home with its writable layer.
  assert(!details.mounts.some(({ Destination }: { Destination: string }) => Destination === "/tmp" || Destination.startsWith("/tmp/")));
  const identity = () => execFileSync("docker", ["exec", container, "sh", "-ec", String.raw`
    for proc in /proc/[0-9]*; do
      [ "$(readlink "$proc/exe")" = /usr/local/bin/agy ] || continue
      # AGY also starts a helper with the same executable and home.
      parent=$(awk '{print $4}' "$proc/stat")
      grep -zFxq /usr/local/bin/dev-agent-addon "/proc/$parent/cmdline" || continue
      home=$(tr '\0' '\n' < "$proc/environ" | sed -n 's/^HOME=//p')
      test -d "$home"
      awk '{printf "%s %s ", $1, $22}' "$proc/stat"
      echo "$home"
    done
  `], { encoding: "utf8", timeout: 5000 }).trim();
  const original = identity();
  assert.match(original, /^\d+ \d+ \/tmp\/dev-agent-agy-[A-Za-z0-9]+$/);
  const checkAccount = () => execFileSync("docker", ["exec", container, "/usr/local/bin/node",
    "/fixture/session-oauth.mjs", "check", original.split(" ")[2]!], { timeout: 5_000 });
  if (agyOAuth) checkAccount();
  assert.equal(tryAcquireWorkspaceLease(workspacePath), undefined);
  if (agyOAuth) assert.equal(tryAcquireMergeRequestLease(project.id, 3, 1), undefined);
  const again = await reconnect();
  assert.equal(containerId(task.id), container);
  assert.equal(identity(), original);
  if (agyOAuth) checkAccount();
  await close(again);
  assert.equal((await again.closed)[0], 4403);
  assert.equal(hasContainer(container), false);
  const releaseWorkspace = tryAcquireWorkspaceLease(workspacePath);
  assert(releaseWorkspace);
  releaseWorkspace();
  if (agyOAuth) {
    assert.equal(starts, 1);
    const releaseMr = tryAcquireMergeRequestLease(project.id, 3, 1);
    assert(releaseMr);
    releaseMr();
    const result = { ...receipt, backend: "docker", starts, pid: original.split(" ")[0], startTime: original.split(" ")[1],
      sameCliAndHome: true, containerRemoved: true, homeOnRemovedLayer: true, workspaceAndMrLocksReleased: true };
    console.log(JSON.stringify(result));
    await writeFile(join(process.env.RUNNER_TEMP!, "agy-docker.json"), JSON.stringify(result, null, 2));
  }
  console.log("AGY WebTTY", agyOAuth ? "OAuth" : "API Key",
    "rejected another user, preserved the session, CLI PID and start time on reconnect, and removed its container and temporary HOME");
}

async function verifyNativeSessions(address: string, owner: string, other: string) {
  for (const expires of [false, true]) {
    const workspacePath = await mkdtemp(join(root, "workspace-"));
    const task = await store.createTask({
      trigger: "SESSION_OPEN", project: { id: 123, pathWithNamespace: "synthetic/project" },
      agent: "claude", payload: {}, workspacePath, dedupeSuffix: expires ? "expiry" : "reconnect",
    });
    tasks.push(task.id);
    if (expires && store instanceof FixtureStore) store.deadline = { taskId: task.id, expiresAt: new Date(Date.now() + 15_000).toISOString() };
    await sessions.open(task);
    if (!expires) {
      const url = `/web/tasks/${task.id}/terminal`;
      assert.equal((await app.inject(url)).statusCode, 401);
      const authenticated = await app.inject({ url, headers: { cookie: owner } });
      assert.equal(authenticated.statusCode, 200);
    }
    const first = attach(address, task.id, owner);
    assert.equal((await until("native resize readiness", () => first.control("ready"))).resize, true);
    const [, pid] = await until("native process startup", () => first.text(/READY (\d+) 120 40 xterm-256color/));
    first.ws.send(JSON.stringify({ type: "resize", sequence: 1, cols: 96, rows: 28 }));
    assert.deepEqual(await until("96×28 resize receipt", () => first.control("resized")), { type: "resized", sequence: 1, cols: 96, rows: 28 });
    first.ws.send(JSON.stringify({ type: "input", data: "first\n" }));
    await until("96×28 native response", () => first.text(new RegExp(`first ${pid} 96 28`)));
    if (expires) {
      assert.equal((await first.closed)[0], 4401);
      await until("natural expiry and container removal", async () =>
        (await store.getSession(task.id))?.status === "CLOSED" && !hasContainer(task.id) ? true : undefined);
      console.log("Signed-in Docker WebTTY expired naturally and removed the exact container");
      continue;
    }

    first.ws.close(1000);
    await first.closed;
    const unauthorized = attach(address, task.id, other);
    assert.equal((await unauthorized.closed)[0], 4403);

    const reconnected = attach(address, task.id, owner);
    assert.equal((await until("reconnect resize readiness", () => reconnected.control("ready"))).resize, true);
    reconnected.ws.send(JSON.stringify({ type: "resize", sequence: 1, cols: 132, rows: 42 }));
    assert.deepEqual(await until("132×42 resize receipt", () => reconnected.control("resized")), { type: "resized", sequence: 1, cols: 132, rows: 42 });
    reconnected.ws.send(JSON.stringify({ type: "input", data: "reconnected\n" }));
    await until("same native PID after reconnect", () => reconnected.text(new RegExp(`reconnected ${pid} 132 42`)));
    const originalContainer = containerId(task.id);
    await sessions.close(task.id);
    assert.equal((await reconnected.closed)[0], 4403);
    assert.equal(hasContainer(task.id), false);
    console.log("Signed-in Docker WebTTY confirmed owner-only reconnect, same native PID and exact kernel sizes");

    await sessions.open(task);
    const replacement = attach(address, task.id, other);
    await until("replacement terminal readiness", () => replacement.control("ready"));
    assert.notEqual(containerId(task.id), originalContainer);
    const retiredOwner = attach(address, task.id, owner);
    assert.equal((await retiredOwner.closed)[0], 4403);
    replacement.ws.send(JSON.stringify({ type: "input", data: "replacement\n" }));
    await until("replacement owner's native reply", () => replacement.text(/replacement \d+/));
    await sessions.close(task.id);
    await replacement.closed;
    assert.equal(hasContainer(task.id), false);
    console.log("Signed-in Docker WebTTY isolated the replacement owner and removed both containers");
  }

  config.claudeExecutable = "/fixture-claude-not-installed";
  const missingTask = await store.createTask({
    trigger: "SESSION_OPEN", project: { id: 123, pathWithNamespace: "synthetic/project" },
    agent: "claude", payload: {}, dedupeSuffix: "missing-executable", workspacePath: await mkdtemp(join(root, "workspace-")),
  });
  tasks.push(missingTask.id);
  await sessions.open(missingTask);
  const missing = attach(address, missingTask.id, owner);
  const [code, reason] = await missing.closed;
  assert.equal(code, 4410);
  assert.equal(String(reason), "agent_executable_unavailable");
  assert.equal(missing.control("ready"), undefined);
  await until("missing executable session and container cleanup", async () =>
    (await store.getSession(missingTask.id))?.status === "CLOSED" && !hasContainer(missingTask.id) ? true : undefined);
  console.log("Signed-in Docker WebTTY reported the missing Claude executable and cleaned the container");

  const codexHome = join(root, "credentials", enforceCredentialId("codex"));
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await verifyDockerOwnerRestartIsolation();

  const producerRoot = await mkdtemp(join(root, "native-producer-"));
  const producerWorkspace = join(producerRoot, "workspace");
  await mkdir(producerWorkspace);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", producerWorkspace], { stdio: "ignore", timeout: 5_000 });
  const producerTask = await store.createTask({ trigger: "SESSION_OPEN", agent: "codex", payload: {}, workspacePath: producerWorkspace,
    project: { id: 123, pathWithNamespace: "synthetic/project" },
    mergeRequest: { iid: 2, sourceBranch: "feature", targetBranch: "main", title: "Synthetic ordinary Docker producer" } });
  tasks.push(producerTask.id);
  const producerContainerWorkspace = workspaceContainerPathForTask(producerTask);
  await writeFile(join(codexHome, "config.toml"),
    `model = "gpt-5"\n[projects.${JSON.stringify(producerContainerWorkspace)}]\ntrust_level = "trusted"\n`);
  const inputs = [
    { prompt: "Open the ordinary fresh Docker thread", answer: "The ordinary fresh Docker thread is ready." },
    { prompt: "Continue the ordinary resumed Docker thread", answer: "The ordinary resumed Docker thread is ready." },
  ];
  const producerWire = await startFixtureCodexOAuthWire(producerRoot, codexHome, inputs);
  type ProducerReceipt = { threadId: string; turnId: string; items: Array<{ id: string; type: string }> };
  const receipts: ProducerReceipt[] = [];
  const engines: string[] = [];
  try {
    config.codexExecutable = "/fixture-owned-codex";
    for (const [index, input] of inputs.entries()) {
      const control = await mkdtemp(join(producerRoot, "turn-"));
      await sessions.open(producerTask);
      const opening = await store.getSession(producerTask.id);
      assert(opening?.status === "OPEN");
      const relay = await startDockerCodexOAuthEgress({ root: producerRoot, connect: producerWire.connect, async stillCurrent() {
        const session = await store.getSession(producerTask.id);
        return session?.id === opening.id && session.createdAt === opening.createdAt && session.status === "OPEN" && session.gitlabUserId === 1;
      } });
      try {
        Object.assign(runner, { startInteractive(options: InteractiveSessionOptions) {
          assert(options.taskId === producerTask.id && options.agent === "codex" && options.nativeTerminal && options.dockerNetwork === "none");
          assert.deepEqual(options.command, ["/fixture-owned-codex", "--yolo", "resume", "--last",
            "--include-non-interactive", "-C", producerContainerWorkspace]);
          return startInteractive({ ...options, env: { ...options.env, CODEX_CA_CERTIFICATE: "/run/ci-agent-codex-fixture-ca.pem" },
            volumeMounts: [...(options.volumeMounts ?? []),
              { source: control, destination: "/run/ci-agent-selected-item-fixture", readOnly: false },
              { source: relay.socketPath, destination: "/run/ci-agent-codex-oauth.sock", readOnly: true },
              { source: producerWire.ca, destination: "/run/ci-agent-codex-fixture-ca.pem", readOnly: true }] });
        } });
        const terminal = attach(address, producerTask.id, owner);
        const screen = new Terminal({ cols: 120, rows: 40, scrollback: 0, allowProposedApi: true });
        const write = (data: string) => terminal.ws.send(JSON.stringify({ type: "input", data }));
        terminal.ws.on("message", raw => {
          const packet = JSON.parse(raw.toString());
          if (packet.type === "data") screen.write(packet.data);
        });
        screen.onData(data => { if (terminal.ws.readyState === WebSocket.OPEN) write(data); });
        const visible = () => {
          const buffer = screen.buffer.active;
          return Array.from({ length: screen.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true)).join("\n");
        };
        try {
          await until("signed-in native owned producer WebTTY readiness", () => terminal.control("ready"));
          const exactContainer = containerId(producerTask.id);
          engines.push(exactContainer);
          const ready = await until("stock producer trust prompt or composer", () => {
            const view = visible();
            return view.includes("Trust this folder?") ? "trust" : view.includes("Ask Codex to do anything") ? "composer" : undefined;
          });
          if (ready === "trust") {
            write("1");
            write("\r");
            await until("stock producer composer after trust", () => !visible().includes("Trust this folder?") &&
              visible().includes("Ask Codex to do anything") || undefined);
          }
          write(input.prompt);
          await until("stock producer rendered the complete draft", () => visible().includes(input.prompt) || undefined);
          await delay(125);
          write("\r");
          await until("real stock producer answer in signed-in WebTTY", () => visible().includes(input.answer) || undefined);
          const receipt = await until("one receipt for the live TUI turn", async () => {
            const lines = await readFile(join(control, "produced.jsonl"), "utf8").catch(() => "");
            if (!lines.endsWith("\n")) return;
            const [entry, ...extra] = lines.trim().split("\n").map(line => JSON.parse(line));
            assert.deepEqual(extra, []);
            assert.deepEqual(Object.keys(entry).sort(), ["items", "threadId", "turnId", "type"]);
            assert.equal(entry.type, "codexCompletedTurn");
            assert.match(entry.threadId, /^[a-f0-9-]{36}$/);
            assert.match(entry.turnId, /^[a-f0-9-]{36}$/);
            assert.deepEqual(entry.items.map((item: { type: string }) => item.type).sort(), ["agentMessage", "userMessage"]);
            assert(entry.items.every((item: object) => Object.keys(item).sort().join(",") === "id,type"));
            return entry as ProducerReceipt;
          });
          receipts.push(receipt);
          assert.equal(containerId(producerTask.id), exactContainer);
          assert.equal((await store.getSession(producerTask.id))?.createdAt, opening.createdAt);
          assert.equal((await attach(address, producerTask.id, other).closed)[0], 4403);
          write("/exit");
          await until("stock producer rendered the exit command", () => visible().includes("/exit") || undefined);
          await delay(125);
          write("\r");
          const stopped = await until("exact stock terminal and native app-server shutdown", async () => {
            const raw = await readFile(join(control, "produced.jsonl"), "utf8");
            if (!raw.endsWith("\n")) return;
            return raw.trim().split("\n").map(line => JSON.parse(line))
              .find(entry => entry.type === "codexPeerStopped");
          });
          assert.deepEqual(stopped, { type: "codexPeerStopped", terminalExitCode: 0 });
          await sessions.close(producerTask.id);
          await terminal.closed;
          assert.equal(hasContainer(exactContainer), false);
          assert.equal(producerWire.turnResponses[index], 1);
        } finally {
          screen.dispose();
        }
      } finally {
        Object.assign(runner, { startInteractive });
        await relay.close();
      }
    }
    assert.equal(receipts[0]?.threadId, receipts[1]?.threadId);
    assert.notEqual(receipts[0]?.turnId, receipts[1]?.turnId);
    assert.notEqual(engines[0], engines[1]);
    assert(receipts[0]!.items.every(item => !receipts[1]!.items.some(next => item.id === next.id)));
    console.log("Signed-in Docker stock resume-last produced only live turn IDs and stopped both native app-servers after fresh and resumed openings");
  } finally {
    await sessions.close(producerTask.id);
    await producerWire.close();
    execFileSync("sudo", ["chown", "--no-dereference", "-R", String(process.getuid!()), codexHome], { stdio: "ignore", timeout: 5_000 });
  }
}

if (ownerReplicaRoot) await verifyDurableOwnerRestart();

try {
  const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
  const owner = await login("owner");
  const other = await login("other");
  if (agy) await verifyAgySession(address, owner, other);
  else await verifyNativeSessions(address, owner, other);
} catch (error) {
  console.error("Docker WebTTY fixture failed", error);
  throw error;
} finally {
  for (const socket of sockets) socket.terminate();
  try {
    for (const taskId of tasks) await sessions.close(taskId);
  } finally {
    await app.close();
    await queue.close();
    await disposeNative?.();
    await db?.$disconnect();
    gitlab.close();
    await once(gitlab, "close");
    await rm(root, { force: true, recursive: true });
  }
}
