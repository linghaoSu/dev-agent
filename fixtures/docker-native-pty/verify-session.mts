import assert from "node:assert/strict";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { dockerLiveTurnDigest, DOCKER_LIVE_TURN_APPROVAL_KEY, DOCKER_SESSION_OPEN_HEAD_KEY } from "../../apps/server/src/review-question/public-task.ts";
import { buildDockerLiveQuestionPrompt, createDockerLiveQuestionWorker } from "../../apps/server/src/runtime/docker/live-question-worker.ts";
import { readDockerLiveQuestionExecution } from "../../apps/server/src/runtime/docker/live-question-task.ts";
import { startDockerLiveQuestionOwnerRecovery } from "../../apps/server/src/runtime/docker/live-question-recovery.ts";
import { createDockerSessionCredentialOwner, reconcileDockerCredentialReservations } from "../../apps/server/src/runtime/docker/credential-reservation.ts";
import { createDockerMrWorkspaceFence } from "../../apps/server/src/runtime/docker/mr-workspace-fence.ts";
import { nativeCredentialKey } from "../../apps/server/src/runtime/native-credential-key.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { dockerAskNoteDedupeKey, InMemoryStore } from "../../apps/server/src/store.ts";
import { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import { createWorkerForQueue } from "../../apps/server/src/worker.ts";
import { workspaceContainerPathForTask } from "../../apps/server/src/workspace-container-path.ts";
import { PROTECTED_GIT_HOOKS_PATH, WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import type { InteractiveProcessHandle, InteractiveSessionOptions } from "../../packages/runner/src/agent-runner.ts";
import { startDockerCodexOAuthEgress } from "../../packages/runner/src/docker-codex-oauth-egress.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { createEnforceServerApp } from "../../tests/helpers/enforce-app.ts";
import { enforceCredentialId, enforceSessionGate } from "../../tests/helpers/enforce-fixture.ts";
import { createEnforceSessionManager } from "../../tests/helpers/enforce-session.ts";
import { defaultTaskHandlers } from "../../tests/helpers/enforce-worker.ts";
import { startFixtureCodexOAuthWire } from "../docker-issue-plan/codex-oauth-wire.mts";
import { verifyBorrowedStockReply } from "./borrowed-codex-reply.mts";
import { openSelectedCodexItems } from "./selected-codex-items.mts";

const { Terminal } = createRequire(import.meta.url)("@xterm/headless") as typeof import("@xterm/headless");

assert.equal(process.env.GITHUB_ACTIONS, "true");
const runnerImage = process.env.INTEGRATED_RUNNER_IMAGE;
assert(runnerImage && /^sha256:[a-f0-9]{64}$/.test(runnerImage));

const ownerReplicaRoot = process.argv[2] === "--docker-lease-owner" ? process.argv[3] : undefined;
const root = ownerReplicaRoot ?? await mkdtemp(join(tmpdir(), "docker-webtty-oauth-"));
await mkdir(join(root, "credentials", enforceCredentialId("claude")), { recursive: true, mode: 0o700 });
const origin = "http://console.fixture.invalid";
const durableHead = "a".repeat(40);
const canonicalNotes = new Map<number, { body: string; by: "owner" | "other" }>();
const replyNotes = new Map<number, string>();
const liveAnswerLine = "The approved earlier Docker turn was completed.";
let liveAnswerWrites = 0;
let nextReplyNote = 801;
const versionCreated = new Date(Date.now() - 60_000).toISOString();
let unavailableNote: number | undefined;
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
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: 901, iid: 3, project_id: 123,
      state: "opened", source_branch: "feature", target_branch: "main", sha: durableHead, diff_refs: { head_sha: durableHead } }));
    return;
  }
  if (path === `${durableMr}/versions`) {
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([
      { id: 902, merge_request_id: 901, head_commit_sha: durableHead, created_at: versionCreated },
    ]));
    return;
  }
  if ((path === `${durableMr}/notes` && request.method === "POST") ||
      (path?.startsWith(`${durableMr}/notes/`) && request.method === "PUT")) {
    let requestBody = "";
    for await (const chunk of request) requestBody += chunk;
    const body = JSON.parse(requestBody).body;
    const id = request.method === "POST" ? nextReplyNote++ : Number(path.slice(`${durableMr}/notes/`.length));
    if (request.method === "PUT") assert(replyNotes.has(id));
    assert.equal(typeof body, "string");
    replyNotes.set(id, body);
    if (request.method === "PUT" && body.includes(liveAnswerLine) && ++liveAnswerWrites === 1) {
      request.socket.destroy();
      return;
    }
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, body }));
    return;
  }
  if (path === `${durableMr}/notes`) {
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(
      [...replyNotes].map(([id, body]) => ({ id, body, author: { username: "ci-agent" } }))));
    return;
  }
  if (path?.startsWith(`${durableMr}/notes/`)) {
    const id = Number(path.slice(`${durableMr}/notes/`.length));
    if (id === unavailableNote) { reply.writeHead(503).end(); return; }
    const note = canonicalNotes.get(id);
    const replyBody = replyNotes.get(id);
    if (replyBody !== undefined) {
      reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, body: replyBody, author: { username: "ci-agent" } }));
      return;
    }
    if (!note) { reply.writeHead(404).end(); return; }
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, body: note.body, system: false, internal: false,
      author: { id: note.by === "owner" ? 1 : 2, username: note.by }, created_at: new Date().toISOString() }));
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

const store = new FixtureStore();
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

async function verifyDurableOwnerTurn(interruptOwner = false): Promise<void> {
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
  if (interruptOwner) {
    await writeFile(draftFile, "original tracked file\n");
    execFileSync("git", ["-C", workspacePath, "add", "draft.txt"], { stdio: "ignore", timeout: 5_000 });
    execFileSync("git", ["-C", workspacePath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "--quiet", "-m", "Fixture checkout"], { stdio: "ignore", timeout: 5_000 });
  }
  const durableConfig = { ...config, credentialsRoot: credentials, credentialsRootHost: credentials,
    codexExecutable: "/usr/local/bin/codex" };
  const gate = enforceSessionGate(durableStore, durableConfig);
  const workspaceProvider = interruptOwner ? new WorkspaceProvider(durableConfig) : undefined;
  const durableSessions = new SessionManager(durableStore, durableConfig, durableRunner, workspaceProvider,
    gate.resolveCredentialAttribution, gate.credentialScopeGate, undefined, undefined, undefined, undefined,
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
    ...(interruptOwner ? { dedupeSuffix: "docker-lease-owner" } : {}),
    payload: { [DOCKER_SESSION_OPEN_HEAD_KEY]: headSha },
    triggerActor: { gitlabUserId: 1, username: "owner" }, project: { id: 123, pathWithNamespace: "synthetic/project" },
    mergeRequest: { iid: 3, sourceBranch: "feature", targetBranch: "main", title: "Synthetic durable Docker owner" } });
  if (!interruptOwner) {
    await durableStore.createCredential({ id: credentialId, agent: "codex", method: "oauth", storageDir: credentialId,
      label: "Synthetic Docker owner credential", ownerGitlabUserId: 1, ownerUsername: "owner" });
    await durableStore.createCredentialBinding({ credentialId, runnerAgent: "codex", targetKind: "project", targetRef: "123", boundByUserId: 1 });
  }
  await writeFile(join(codexHome, "config.toml"),
    `model = "gpt-5"\n[projects.${JSON.stringify(workspaceContainerPathForTask(task))}]\ntrust_level = "trusted"\n`);
  const input = { prompt: "Select the completed Docker owner turn 选取轮次", answer: "The selected Docker owner turn is complete. 轮次已完成" };
  const otherTurn = { prompt: "Keep this later Docker terminal turn private", answer: "The later private Docker terminal turn is complete." };
  const question = "Which response was approved?";
  const publicAnswer = `${liveAnswerLine}\n/close`;
  let releaseAnswer!: () => void;
  const holdAnswer = new Promise<void>(resolve => { releaseAnswer = resolve; });
  const wire = await startFixtureCodexOAuthWire(directory, codexHome, [input, otherTurn], {
    prompt: buildDockerLiveQuestionPrompt(question, { text: input.prompt, answer: input.answer }), answer: publicAnswer,
    sourceAlreadyCurrent: true, beforeReply: () => holdAnswer,
  });
  const imageDirectory = await mkdtemp(join(directory, "image-"));
  await copyFile(wire.ca, join(imageDirectory, "ca.pem"));
  await writeFile(join(imageDirectory, "fixture-proxy.mjs"),
    'process.env.CODEX_CA_CERTIFICATE = "/opt/ci-agent/fixture-oauth-ca.pem";\n' +
    'await import("./fixture-original-oauth.mjs");\n');
  const fixtureTag = `native-live-reply:${randomUUID()}`;
  const image = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", "native-pty-integrated:fixture"], { encoding: "utf8" }).trim();
  assert.equal(image, runnerImage);
  execFileSync("docker", ["build", "--network", "none", "-t", fixtureTag, "-f", "-", imageDirectory], { stdio: ["pipe", "ignore", "inherit"],
    input: ["FROM native-pty-integrated:fixture", "COPY ca.pem /opt/ci-agent/fixture-oauth-ca.pem",
      "RUN mv /opt/ci-agent/codex-responses-loopback.mjs /opt/ci-agent/fixture-original-oauth.mjs",
      "COPY fixture-proxy.mjs /opt/ci-agent/codex-responses-loopback.mjs", ""].join("\n"), timeout: 20_000 });
  const replyImage = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", fixtureTag], { encoding: "utf8" }).trim();
  durableConfig.runnerImage = replyImage;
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
    let mutatePreview = false;
    Object.assign(durableRunner, { async startInteractive(options: InteractiveSessionOptions) {
      assert(options.taskId === task.id && options.agent === "codex" && options.nativeTerminal && options.ownedNativeCodexPeer);
      assert.equal(options.command?.[0], "/usr/local/bin/codex");
      assert.equal(options.dockerNetwork, "none");
      const process: InteractiveProcessHandle = await start({ ...options,
        env: { ...options.env, CI_AGENT_NATIVE_PTY_FIXTURE_MODEL: "1", CODEX_CA_CERTIFICATE: "/run/ci-agent-codex-fixture-ca.pem" },
        volumeMounts: [...(options.volumeMounts ?? []),
          { source: activeRelay.socketPath, destination: "/run/ci-agent-codex-oauth.sock", readOnly: true },
          { source: wire.ca, destination: "/run/ci-agent-codex-fixture-ca.pem", readOnly: true }] });
      const read = process.readOwnedDockerCodexTurn?.bind(process);
      assert(read);
      return Object.assign(process, { async readOwnedDockerCodexTurn(turnId?: string) {
        const turn = await read(turnId);
        return turn && mutatePreview ? { ...turn, preview: { ...turn.preview, answer: "Changed synthetic preview" } } : turn;
      } });
    } });
    if (interruptOwner) {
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
    const visible = () => {
      const buffer = screen.buffer.active;
      return Array.from({ length: screen.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true)).join("\n");
    };
    const select = async () => {
      send({ type: "select-completed-turn" });
      return until("signed-in completed-turn response", () => terminal.takeControl("completed-turn"));
    };
    const confirm = async (turnId: string) => {
      send({ type: "confirm-completed-turn", turnId });
      return until("owner confirmation response", () => terminal.takeControl("confirmed-completed-turn"));
    };
    const savedApproval = async () => {
      const origin = await durableStore.getTask(task.id);
      return (origin?.payload as Record<string, unknown> | undefined)?.[DOCKER_LIVE_TURN_APPROVAL_KEY];
    };
    const ready = await until("normal owned Docker terminal readiness", () => terminal.control("ready"));
    assert.equal(ready.selectCompletedTurn, undefined, "Docker does not offer the public reply action until its Worker is wired");
    assert.equal(ready.confirmCompletedTurn, undefined);
    assert.deepEqual(await select(), { type: "completed-turn", turnId: null });
    assert.equal((await attach(address, task.id, other).closed)[0], 4403);
    const key = nativeCredentialKey("codex", credentialId);
    const reservation = await db.axCredentialReservation.findUnique({ where: { key } });
    const identity = reservation?.executionJson as { engineId: string; imageId: string; containerId: string; sessionId: string; sessionCreatedAt: string } | undefined;
    assert(reservation?.backend === "docker" && reservation.attemptId && identity?.engineId && identity.containerId);
    assert.equal(reservation.taskId, task.id);
    assert.equal(identity.sessionId, opening.id);
    assert.equal(identity.sessionCreatedAt, opening.createdAt);
    assert.equal(identity.imageId, replyImage);
    assert.equal(containerId(identity.containerId), identity.containerId);
    if (interruptOwner) {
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
    await until("stock Docker Codex composer", () => visible().includes("Ask Codex to do anything") || undefined);
    send({ type: "input", data: input.prompt });
    await until("stock owner draft rendered", () => visible().includes(input.prompt) || undefined);
    await delay(125);
    send({ type: "input", data: "\r" });
    await until("the real stock owner response rendered", () => visible().includes(input.answer) || undefined);
    const selected = await until("exact completed turn from the owned Docker app-server", async () => (await select()).turnId ?? undefined);
    assert.match(selected, /^[a-f0-9-]{36}$/);
    const receipt = { type: "completed-turn", turnId: selected, preview: { text: input.prompt, answer: input.answer } };
    assert.deepEqual(await select(), receipt);
    assert.equal(wire.turnResponses[0], 1);
    await db.agentCredential.update({ where: { id: credentialId }, data: { disabledReason: "fixture-disabled" } });
    assert.deepEqual(await select(), { type: "completed-turn", turnId: null });
    await db.agentCredential.update({ where: { id: credentialId }, data: { disabledReason: null } });
    assert.deepEqual(await select(), receipt);
    assert.equal(await savedApproval(), undefined, "Reading a preview does not confirm it");
    mutatePreview = true;
    assert.equal((await confirm(selected)).approvalId, null);
    assert.equal(await savedApproval(), undefined, "A changed preview cannot be confirmed under the earlier selection");
    mutatePreview = false;
    const mrKey = { projectId_mergeRequestIid: { projectId: 123, mergeRequestIid: 3 } };
    await db.mergeRequestLifecycle.update({ where: mrKey, data: { headSha: "b".repeat(40) } });
    assert.equal((await confirm(selected)).approvalId, null);
    assert.equal(await savedApproval(), undefined, "The old Session cannot confirm for a new MR head");
    await db.mergeRequestLifecycle.update({ where: mrKey, data: { headSha } });
    const approvalId = (await confirm(selected)).approvalId;
    assert(approvalId && /^[0-9a-f-]{36}$/.test(approvalId));
    assert.equal((await confirm(selected)).approvalId, approvalId, "A duplicate confirmation uses the same rooted approval");
    const record = await savedApproval() as Record<string, unknown>;
    assert.equal(record.approvalId, approvalId);
    assert.equal(record.taskId, task.id);
    assert.equal(record.sessionId, opening.id);
    assert.equal(record.sessionCreatedAt, opening.createdAt);
    assert.equal(record.gitlabUserId, 1);
    assert.equal(record.attemptId, reservation.attemptId);
    assert.equal(record.containerId, identity.containerId);
    assert.equal(record.turnId, selected);
    assert.equal(record.headSha, headSha);
    assert.equal(record.generation, 1);
    assert.equal(record.digest, dockerLiveTurnDigest({ threadId: String(record.threadId), turnId: selected,
      items: record.items as Parameters<typeof dockerLiveTurnDigest>[0]["items"] }, receipt.preview));
    const persisted = JSON.stringify(record);
    assert(!persisted.includes(input.prompt) && !persisted.includes(input.answer));
    const detail = await durableApp.inject({ url: `/api/tasks/${task.id}`, headers: { cookie: owner } });
    assert.equal(detail.statusCode, 200);
    assert(!detail.body.includes(approvalId) && !detail.body.includes(String(record.digest)));

    const noteBody = `/ask approved-terminal-turn=${approvalId}\n${question}`;
    const deliver = async (id: number, body: string, by: "owner" | "other" = "owner", server = durableApp, secret?: string) => {
      const result = await server.inject({ method: "POST", url: "/gitlab/webhook",
        ...(secret ? { headers: { "x-gitlab-token": secret } } : {}), payload: {
          object_kind: "note", event_type: "note", user: { id: by === "owner" ? 1 : 2, username: by },
          project: { id: 123, path_with_namespace: "synthetic/project" },
          merge_request: { iid: 3, state: "opened", source_branch: "feature", target_branch: "main", last_commit: { id: durableHead } },
          object_attributes: { id, noteable_type: "MergeRequest", note: body, system: false },
        } });
      assert.equal(result.statusCode, 200);
      return result.json();
    };
    canonicalNotes.set(701, { body: noteBody, by: "other" });
    assert.deepEqual(await deliver(701, noteBody, "other"), { status: "ask_skipped", reason: "approved_terminal_turn_unavailable" });
    canonicalNotes.set(702, { body: noteBody, by: "owner" });
    unavailableNote = 702;
    assert.deepEqual(await deliver(702, noteBody), { status: "ask_skipped", reason: "ask_note_unverified" });
    assert.deepEqual(await savedApproval(), record);
    unavailableNote = undefined;
    const unavailable = { status: "ask_skipped", reason: "docker_live_reply_unavailable" };
    assert.deepEqual(await Promise.all([deliver(702, noteBody), deliver(702, noteBody)]), [unavailable, unavailable]);
    const bound = await savedApproval() as Record<string, unknown>;
    assert.equal(bound.noteId, 702);
    assert.match(String(bound.noteDigest), /^[0-9a-f]{64}$/);
    assert(!JSON.stringify(bound).includes(noteBody));
    assert.equal((await confirm(selected)).approvalId, approvalId);
    assert.deepEqual(await savedApproval(), bound, "A repeated confirmation cannot release its note reservation");
    const edited = `${noteBody} Edited.`;
    canonicalNotes.set(702, { body: edited, by: "owner" });
    assert.deepEqual(await deliver(702, edited), { status: "ask_skipped", reason: "approved_terminal_turn_unavailable" });
    canonicalNotes.set(703, { body: noteBody, by: "owner" });
    assert.deepEqual(await deliver(703, noteBody), { status: "ask_skipped", reason: "approved_terminal_turn_unavailable" });
    canonicalNotes.set(702, { body: noteBody, by: "owner" });
    assert.deepEqual(await deliver(702, noteBody), unavailable);
    const signedConfig = { ...durableConfig, webhookSecret: randomUUID() };
    const signedQueue = createTaskQueue(undefined);
    const signedApp = await createEnforceServerApp({ config: signedConfig, store: durableStore, runner: durableRunner,
      sessions: durableSessions, userAuth: new GitLabUserAuth(signedConfig, durableStore), gitlabClient: bot, queue: signedQueue }, { seedCredentials: false });
    signedApp.log.level = "silent";
    try {
      canonicalNotes.set(702, { body: edited, by: "owner" });
      assert.deepEqual(await deliver(702, noteBody, "owner", signedApp, signedConfig.webhookSecret),
        { status: "ask_skipped", reason: "ask_note_unverified" });
      canonicalNotes.set(702, { body: noteBody, by: "owner" });
      assert.deepEqual(await deliver(702, noteBody, "owner", signedApp, signedConfig.webhookSecret), unavailable);
      const prior = await durableStore.createTask({ trigger: "SESSION_ASK", agent: "codex", project: task.project,
        mergeRequest: task.mergeRequest, headSha, generation: 1, payload: {}, verifiedDockerAskNoteId: 704,
        dedupeAcrossStatuses: true, command: { kind: "ask", message: "An ordinary Docker question" } });
      await durableStore.updateTask(prior.id, { status: "COMPLETED", reportStatus: "REPORTED" });
      canonicalNotes.set(704, { body: noteBody, by: "owner" });
      assert.deepEqual(await deliver(704, noteBody, "owner", signedApp, signedConfig.webhookSecret),
        { status: "ask_skipped", reason: "ask_note_already_used" });
      const retained = await durableStore.findTaskByDedupeKey(dockerAskNoteDedupeKey(123, 3, 704));
      assert(retained?.id === prior.id && retained.reportStatus === "REPORTED");
    } finally {
      await signedApp.close();
      await signedQueue.close();
    }
    for (const note of [701, 702, 703]) assert.equal(await durableStore.findTaskByDedupeKey(dockerAskNoteDedupeKey(123, 3, note)), undefined);
    assert.deepEqual(await savedApproval(), bound);

    send({ type: "input", data: otherTurn.prompt });
    await until("stock terminal rendered the later unapproved draft", () => visible().includes(otherTurn.prompt) || undefined);
    await delay(125);
    send({ type: "input", data: "\r" });
    await until("stock terminal rendered its later unapproved answer", () => visible().includes(otherTurn.answer) || undefined);
    const authFile = join(codexHome, "auth.json");
    const originalAuth = await readFile(authFile);
    const activeQueue = createTaskQueue(undefined);
    const activeConfig = { ...durableConfig, axProjects: ["456"], taskControl: { codexModel: "fixture-codex" } };
    const activeUserAuth = new GitLabUserAuth(activeConfig, durableStore);
    const reporter = new GitLabReporter(bot, activeConfig.publicBaseUrl);
    const workerDependencies = { store: durableStore, config: activeConfig, runner: durableRunner, reporter,
      queue: activeQueue, ownDockerMrWorkspace: createDockerMrWorkspaceFence(db),
      taskHandlers: defaultTaskHandlers(durableStore, activeConfig, { gitlabClient: bot }),
      credentialScopeGate: gate.credentialScopeGate, resolveCredentialAttribution: gate.resolveCredentialAttribution };
    const readDependencies = { db, store: durableStore, config: activeConfig, userAuth: activeUserAuth,
      resolveCredentialAttribution: gate.resolveCredentialAttribution, connect: wire.connect };
    const ownerWorker = createWorkerForQueue({ ...workerDependencies,
      dockerLiveQuestion: createDockerLiveQuestionWorker({ ...readDependencies, sessions: durableSessions }) });
    const otherSessions = new SessionManager(durableStore, durableConfig, durableRunner);
    const otherWorker = createWorkerForQueue({ ...workerDependencies,
      dockerLiveQuestion: createDockerLiveQuestionWorker({ ...readDependencies, sessions: otherSessions }) });
    const activeApp = await createEnforceServerApp({ config: activeConfig, store: durableStore, runner: durableRunner,
      sessions: otherSessions, userAuth: activeUserAuth, gitlabClient: bot, statusReporter: reporter,
      queue: activeQueue, dockerLiveQuestionWorker: true }, { seedCredentials: false });
    activeApp.log.level = "silent";
    const consumedOffOwner = new Set<string>();
    activeQueue.start({ async processTask(id) {
      await otherWorker.processTask(id);
      consumedOffOwner.add(id);
    }, processReportRetry: (id, now) => otherWorker.processReportRetry(id, now) });
    const stopNonOwnerRecovery = startDockerLiveQuestionOwnerRecovery({ db, sessions: otherSessions,
      processTask: id => otherWorker.processTask(id) });
    let stopOwnerRecovery: (() => Promise<void>) | undefined;
    try {
      const ownerApp = await createEnforceServerApp({ config: durableConfig, store: durableStore, runner: durableRunner,
        sessions: durableSessions, userAuth: activeUserAuth, gitlabClient: bot,
        queue: activeQueue, dockerLiveQuestionWorker: true }, { seedCredentials: false });
      ownerApp.log.level = "silent";
      try {
        const ownerAddress = (await ownerApp.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
        const capable = attach(ownerAddress, task.id, owner, false);
        try {
          const ready = await until("Docker owner sees confirmation after the public Worker is wired", () => capable.control("ready"));
          assert.equal(ready.selectCompletedTurn, true);
          assert.equal(ready.confirmCompletedTurn, true);
        } finally {
          capable.ws.close();
          await capable.closed;
        }
      } finally {
        await ownerApp.close();
      }
      const first = await deliver(702, noteBody, "owner", activeApp);
      assert.equal(first.status, "queued");
      assert.equal(typeof first.taskId, "string");
      await until("the shared queue delivered the note to the replica without the Session", () => consumedOffOwner.has(first.taskId) || undefined);
      const deferred = await durableStore.getTask(first.taskId);
      assert(deferred?.status === "PENDING" && !deferred.processAfter && !deferred.runOwner && !deferred.workspacePath);
      assert.equal(readDockerLiveQuestionExecution(deferred), undefined);
      assert.equal(wire.counts.borrowedReplies, 0);
      stopOwnerRecovery = startDockerLiveQuestionOwnerRecovery({ db, sessions: durableSessions, processTask: id => ownerWorker.processTask(id) });
      await until("the owning Worker sent the one exact no-tool model input", () => wire.counts.borrowedReplies === 1 || undefined);
      const running = await durableStore.getTask(first.taskId);
      assert(running?.status === "RUNNING" && !running.workspacePath);
      const attempt = readDockerLiveQuestionExecution(running);
      assert(attempt?.phase === "bound" && attempt.containerId);
      assert.deepEqual(await deliver(702, noteBody, "owner", activeApp), { status: "queued", taskId: first.taskId, deduped: true });
      const [companion] = JSON.parse(execFileSync("docker", ["inspect", attempt.containerId], { encoding: "utf8", timeout: 5_000 }));
      assert.equal(companion.Config.User, "65534:65534");
      assert(companion.HostConfig.ReadonlyRootfs && companion.HostConfig.NetworkMode === "none");
      assert.deepEqual(companion.Mounts.filter((mount: { Type: string }) => mount.Type !== "tmpfs")
        .map((mount: { Destination: string; RW: boolean }) => [mount.Destination, mount.RW]), [["/run/ci-agent-codex-oauth.sock", false]]);
      terminal.ws.send(JSON.stringify({ type: "resize", sequence: 2, cols: 114, rows: 34 }));
      assert.deepEqual(await until("the original Docker terminal resized during its independent reply", () => terminal.takeControl("resized")),
        { type: "resized", sequence: 2, cols: 114, rows: 34 });
      releaseAnswer();
      const reported = await until("the ordinary GitLab Reporter wrote the approved answer", async () => {
        const row = await durableStore.getTask(first.taskId);
        return row?.status === "COMPLETED" && row.reportStatus === "REPORTED" ? row : undefined;
      });
      assert.equal(readDockerLiveQuestionExecution(reported)?.phase, "answered");
      const replay = await deliver(702, noteBody, "owner", activeApp);
      assert.deepEqual(replay, { status: "completed", taskId: first.taskId, deduped: true });
      assert.equal(wire.counts.borrowedReplies, 1);
      assert.equal(wire.counts.borrowedRefusals, 0);
      assert.equal(wire.counts.refreshes, 0);
      assert.deepEqual(await readFile(authFile), originalAuth);
      assert.equal(liveAnswerWrites, 1);
      const answers = [...replyNotes.values()].filter(note => note.includes(liveAnswerLine));
      assert.deepEqual(answers, [`${liveAnswerLine}\n&#47;close`]);
      assert.equal(hasContainer(attempt.containerId), false);
      assert.equal(containerId(identity.containerId), identity.containerId);
      assert.equal((await durableStore.getMergeRequestLifecycle(123, 3))?.lastReviewedSha, lastReviewedSha);
    } finally {
      releaseAnswer();
      await Promise.all([stopOwnerRecovery?.(), stopNonOwnerRecovery()]);
      await activeQueue.close();
      await activeApp.close();
    }
    canonicalNotes.clear();
    replyNotes.clear();
    send({ type: "input", data: "/new" });
    await until("stock Docker rendered its new-thread command", () => visible().includes("/new") || undefined);
    await delay(125);
    send({ type: "input", data: "\r" });
    await until("the new TUI thread replaced the original view", () =>
      visible().includes("Ask Codex to do anything") && !visible().includes(input.answer) || undefined);
    assert.equal((await confirm(selected)).approvalId, null);
    assert.deepEqual(await select(), { type: "completed-turn", turnId: null });
    assert.equal(containerId(identity.containerId), identity.containerId);
    assert.equal((await durableStore.getSession(task.id))?.gitlabUserId, 1);
    await durableSessions.close(task.id);
    await terminal.closed;
    assert.equal(hasContainer(identity.containerId), false);
    assert.equal(await db.axCredentialReservation.findUnique({ where: { key } }), null);
    console.log("Normal Docker live /ask reached the wrong replica through the queue, recovered on the owning Session process, and reported one workspace-free stock reply");
  } finally {
    screen.dispose();
    releaseAnswer();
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

if (ownerReplicaRoot) await verifyDurableOwnerTurn(true);

try {
  const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
  const owner = await login("owner");
  const other = await login("other");

  for (const expires of [false, true]) {
    const workspacePath = await mkdtemp(join(root, "workspace-"));
    const task = await store.createTask({
      trigger: "SESSION_OPEN", project: { id: 123, pathWithNamespace: "synthetic/project" },
      agent: "claude", payload: {}, workspacePath, dedupeSuffix: expires ? "expiry" : "reconnect",
    });
    tasks.push(task.id);
    if (expires) store.deadline = { taskId: task.id, expiresAt: new Date(Date.now() + 15_000).toISOString() };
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

  const turns = [
    { prompt: "Open the synthetic signed-in thread", answer: "Synthetic signed-in thread is ready." },
    { prompt: "Confirm synthetic selected item alpha", answer: "Synthetic selected item alpha is ready." },
    { prompt: "Confirm synthetic private second item beta", answer: "Synthetic second item beta is ready." },
  ];
  const workspace = await mkdtemp(join(root, "selected-workspace-"));
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", workspace], { stdio: "ignore", timeout: 5_000 });
  const control = await mkdtemp(join(root, "selected-peer-"));
  const codexHome = join(root, "credentials", enforceCredentialId("codex"));
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  const codexTask = await store.createTask({ trigger: "SESSION_OPEN", agent: "codex", payload: {}, workspacePath: workspace,
    project: { id: 123, pathWithNamespace: "synthetic/project" },
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main", title: "Synthetic selected Codex item" } });
  tasks.push(codexTask.id);
  const containerWorkspace = workspaceContainerPathForTask(codexTask);
  await writeFile(join(codexHome, "config.toml"), `model = "gpt-5"\n[projects.${JSON.stringify(containerWorkspace)}]\ntrust_level = "trusted"\n`, { mode: 0o600 });
  const question = "What did the approved turn confirm?";
  const borrowedReply = {
    prompt: JSON.stringify({ question, approvedTurn: { text: turns[1]!.prompt, answer: turns[1]!.answer } }),
    answer: "The isolated reply confirmed the approved alpha turn.",
  };
  const wire = await startFixtureCodexOAuthWire(root, codexHome, turns, borrowedReply);
  let relay: Awaited<ReturnType<typeof startDockerCodexOAuthEgress>> | undefined;
  let peer: Awaited<ReturnType<typeof openSelectedCodexItems>> | undefined;
  try {
    config.codexExecutable = "/fixture-selected-codex";
    await sessions.open(codexTask);
    const opening = await store.getSession(codexTask.id);
    assert(opening && opening.status === "OPEN");
    const stillCurrent = async () => {
      const session = await store.getSession(codexTask.id);
      return session?.id === opening.id && session.createdAt === opening.createdAt && session.status === "OPEN" &&
        session.gitlabUserId === 1 && Date.parse(session.expiresAt) > Date.now();
    };
    relay = await startDockerCodexOAuthEgress({ root, connect: wire.connect, stillCurrent });
    const directStart = runner.startInteractive.bind(runner);
    const socketPath = relay.socketPath;
    let processExit: { code: number | null | undefined } | undefined;
    Object.assign(runner, { startInteractive(options: InteractiveSessionOptions) {
      assert(options.taskId === codexTask.id && options.agent === "codex" && options.nativeTerminal && options.dockerNetwork === "none");
      assert.equal(options.command?.[0], "/fixture-selected-codex");
      return Promise.resolve(directStart({ ...options, env: { ...options.env, CODEX_CA_CERTIFICATE: "/run/ci-agent-codex-fixture-ca.pem" },
        volumeMounts: [...(options.volumeMounts ?? []),
          { source: control, destination: "/run/ci-agent-selected-item-fixture", readOnly: false },
          { source: socketPath, destination: "/run/ci-agent-codex-oauth.sock", readOnly: true },
          { source: wire.ca, destination: "/run/ci-agent-codex-fixture-ca.pem", readOnly: true }] })).then(process => {
        process.once("close", (code: number | null | undefined) => { processExit = { code }; });
        return process;
      });
    } });
    const terminal = attach(address, codexTask.id, owner);
    const screen = new Terminal({ cols: 120, rows: 40, scrollback: 0, allowProposedApi: true });
    const write = (data: string) => terminal.ws.send(JSON.stringify({ type: "input", data }));
    terminal.ws.on("message", raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === "data") screen.write(frame.data);
    });
    screen.onData(data => { if (terminal.ws.readyState === WebSocket.OPEN) write(data); });
    let terminalCloseCode: number | undefined;
    void terminal.closed.then(([code]) => { terminalCloseCode = code; screen.dispose(); });
    const visible = () => {
      if (terminalCloseCode !== undefined) return "";
      const buffer = screen.buffer.active;
      return Array.from({ length: screen.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true)).join("\n");
    };
    await until("signed-in native Codex WebTTY readiness", () => terminal.control("ready"));
    const initialContainer = containerId(codexTask.id);
    assert.equal(execFileSync("docker", ["exec", initialContainer, "/usr/local/bin/codex", "--version"],
      { encoding: "utf8", timeout: 5_000 }).trim(), "codex-cli 0.174.0");
    await until("stock Codex exact private peer readiness", async () => {
      if (terminalCloseCode !== undefined) throw new Error("The fixture PTY closed before the native peer was ready");
      if (processExit) throw new Error("The fixture Runner exited before the native peer was ready");
      if (await stat(join(control, "native-failed")).then(() => true, () => false)) {
        throw new Error("Stock Codex did not open its private socket in the disposable Docker container");
      }
      return stat(join(control, "native-ready")).then(() => true, () => undefined);
    }).catch(async error => {
      const hostFlag = (name: string) => stat(join(control, name)).then(() => true, () => false);
      const [shell, js, nativeFailed, exitText] = await Promise.all([
        hostFlag("wrapper-invoked"), hostFlag("wrapper-js-started"), hostFlag("native-failed"),
        readFile(join(control, "wrapper-status"), "utf8").catch(() => ""),
      ]);
      const result = spawnSync("docker", ["exec", initialContainer, "/usr/local/bin/node", "-e", [
        "const fs = require('node:fs');",
        "const dir = '/run/ci-agent-selected-item-fixture';",
        "const args = fs.readdirSync('/proc').filter(v => /^\\d+$/.test(v) && Number(v) !== process.pid).flatMap(pid => {",
        "  try { return [fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\\0')]; } catch { return []; }",
        "});",
        "console.log(JSON.stringify({ shell: fs.existsSync(dir + '/wrapper-invoked'), js: fs.existsSync(dir + '/wrapper-js-started'),",
        "  privateSocket: fs.existsSync('/tmp/ci-agent-selected-item-native/native.sock'),",
        "  gitlabPreflight: args.some(argv => argv[0]?.split('/').at(-1) === 'glab'),",
        "  wrapper: args.some(argv => argv.includes('/fixture-selected-codex.mjs')),",
        "  appServer: args.some(argv => argv[0]?.includes('codex') && argv.includes('app-server')) }));",
      ].join("\n")], { encoding: "utf8", timeout: 5_000 });
      console.log("Stock Docker selected-item startup", JSON.stringify({ terminalCloseCode, processExit, shell, js, nativeFailed,
        wrapperExit: /^\d{1,3}\s*$/.test(exitText) ? Number(exitText) : undefined,
        exactContainerPresent: hasContainer(initialContainer),
        inspected: result.status === 0 ? JSON.parse(result.stdout) : undefined }));
      throw error;
    });
    peer = await openSelectedCodexItems(initialContainer, control, containerWorkspace);
    await writeFile(join(control, "observer-ready"), "", { flag: "wx", mode: 0o644 });
    const nativeReady = await until("original stock TUI began a thread or asked about workspace trust", () =>
      peer?.threadId() ? "thread" : visible().includes("Trust this folder?") ? "trust" : undefined);
    if (nativeReady === "trust") {
      write("1");
      write("\r");
    }
    const originalThread = await until("original stock TUI thread notification", peer.threadId);
    await until("stock Codex WebTTY composer", () => {
      const view = visible();
      return !view.includes("Trust this folder?") && view.includes("Ask Codex to do anything") || undefined;
    });
    const submit = async (turn: (typeof turns)[number]) => {
      const previous = wire.counts.responses;
      try {
        write(turn.prompt);
        await until("stock Codex rendered the complete fixture draft", () => visible().includes(turn.prompt) || undefined);
        // Codex 0.174 suppresses Enter for 120 ms after the rendered paste.
        await delay(125);
        write("\r");
        await until("synthetic native OAuth wire answered the stock TUI turn", () => wire.counts.responses > previous || undefined);
      } catch (error) {
        const view = visible();
        console.log("Stock Docker selected-item submission", JSON.stringify({ ...wire.counts, processExit, terminalCloseCode,
          draftRendered: view.includes(turn.prompt), composer: view.includes("Ask Codex to do anything"),
          login: /sign in (with|to)|use an api key/i.test(view), reconnecting: /reconnecting/i.test(view) }));
        throw error;
      }
    };
    // Stock Codex announces the new thread before its first input materializes a rollout.
    // Join the exact running thread without history after its first real WebTTY answer.
    await submit(turns[0]!);
    await until("first stock Codex answer in signed-in WebTTY", () => visible().includes(turns[0]!.answer) || undefined);
    await peer.subscribe(originalThread);
    console.log("Signed-in stock Docker WebTTY materialized a native OAuth thread and joined it without loading turns");
    for (const [index, turn] of turns.slice(1).entries()) {
      await submit(turn);
      await until("stock Codex turn completed in the original WebTTY", () => peer?.completedTurn(index));
    }
    const selected = peer.completedTurn(0);
    assert(selected && peer.completedTurn(1) !== selected);
    const projection = await peer.readSelected(selected);
    assert.equal(projection?.text, turns[1]!.prompt);
    assert.equal(projection?.answer, turns[1]!.answer);
    assert.equal(wire.counts.responses, turns.length);
    assert.deepEqual(wire.turnResponses, [1, 1, 1]);
    assert.equal(wire.counts.titleResponses, 1);
    assert.equal(containerId(codexTask.id), initialContainer);
    assert.equal((await store.getSession(codexTask.id))?.id, opening.id);
    const refreshes = wire.counts.refreshes;
    assert.equal(refreshes, 1);
    await verifyBorrowedStockReply({ imageId: runnerImage, authFile: join(codexHome, "auth.json"), ca: wire.ca, root,
      prompt: JSON.stringify({ question, approvedTurn: projection }), answer: borrowedReply.answer,
      stillCurrent, connect: wire.connect }).catch(error => {
      console.log("Workspace-free native OAuth fixture scope", JSON.stringify({
        replies: wire.counts.borrowedReplies, scopeRefusals: wire.counts.borrowedRefusals,
        liveRefreshes: wire.counts.refreshes - refreshes, refusal: wire.borrowedScopeRefusal(),
      }));
      throw error;
    });
    assert.equal(wire.counts.borrowedReplies, 1);
    assert.equal(wire.counts.borrowedRefusals, 0);
    assert.equal(wire.counts.refreshes, refreshes);
    assert.equal(containerId(codexTask.id), initialContainer);
    terminal.ws.send(JSON.stringify({ type: "resize", sequence: 1, cols: 112, rows: 34 }));
    assert.deepEqual(await until("the same native terminal resized after the isolated reply", () => terminal.control("resized")),
      { type: "resized", sequence: 1, cols: 112, rows: 34 });
    console.log("The workspace-free stock Docker reply used the same native OAuth account once, denied refresh, and left the original terminal active");
    const otherUser = attach(address, codexTask.id, other);
    assert.equal((await otherUser.closed)[0], 4403);
    peer.close();
    await sessions.close(codexTask.id);
    await terminal.closed;
    assert.equal(hasContainer(initialContainer), false);
    console.log("Signed-in stock Docker WebTTY read the selected completed native OAuth turn by exact text item IDs after a later turn");
  } finally {
    peer?.close();
    try {
      await sessions.close(codexTask.id);
    } finally {
      Object.assign(runner, { startInteractive });
      await relay?.close();
      await wire.close();
      // Stock Codex writes private rollout files as the Runner UID in this disposable fixture home.
      execFileSync("sudo", ["chown", "--no-dereference", "-R", String(process.getuid!()), codexHome], { stdio: "ignore", timeout: 5_000 });
    }
  }

  await verifyDurableOwnerTurn();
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
    gitlab.close();
    await once(gitlab, "close");
    await rm(root, { force: true, recursive: true });
  }
}
