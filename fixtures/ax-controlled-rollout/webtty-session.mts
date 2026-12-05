import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

import { createServerApp } from "../../apps/server/src/app.ts";
import { readAxSessionCheckpoint } from "../../apps/server/src/ax-session-runtime.ts";
import type { AppConfig } from "../../apps/server/src/config.ts";
import type { CredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { createCredentialAttributionResolver, createCredentialScopeGateRunner } from "../../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../../apps/server/src/credential-resolver.ts";
import type { PrismaTaskStore } from "../../apps/server/src/prisma-store.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { assertAxBusinessTaskSessionAllowed } from "../../apps/server/src/store.ts";
import { taskAxSandboxRef } from "../../apps/server/src/ax-task-sandbox.ts";
import type { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { createTaskLaunchGate } from "../../apps/server/src/task-launch-request.ts";
import type { createTaskQueue } from "../../apps/server/src/task-queue.ts";
import type { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import type { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import type { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";

type Backend = NonNullable<Awaited<ReturnType<typeof loadAxBackend>>>;
type WireFrame = { type: string; data?: string; resize?: boolean; cols?: number; rows?: number; sequence?: number };
const protocol = "ci-agent-terminal.v2";

async function until<T>(label: string, callback: () => Promise<T | undefined> | T | undefined, ms = 25_000): Promise<T> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const result = await callback();
    if (result !== undefined) return result;
    await sleep(120);
  }
  throw new Error(`WebTTY fixture did not observe ${label}`);
}

function openSocket(origin: string, pathname: string, cookies: string) {
  const url = new URL(`${pathname}?terminalResize=1`, origin.replace(/^http:/, "ws:"));
  const socket = new WebSocket(url, protocol, { headers: { Cookie: cookies, Origin: origin }, maxPayload: 64 * 1024 });
  let closeCode: number | undefined;
  let text = "";
  let invalid = false;
  const control: WireFrame[] = [];
  socket.on("error", () => { invalid = true; });
  socket.on("close", code => { closeCode = code; });
  socket.on("message", frame => {
    try {
      const packet = JSON.parse(frame.toString()) as WireFrame;
      if (packet.type === "data" && typeof packet.data === "string") text = (text + packet.data).slice(-64 * 1024);
      else if (control.length < 16) control.push(packet);
      else invalid = true;
    } catch { invalid = true; }
  });
  return {
    send(packet: object) { socket.send(JSON.stringify(packet)); },
    close() { socket.close(1000); },
    terminate() { socket.terminate(); },
    closeCode: () => closeCode,
    control(type: string) {
      assert(!invalid, "WebTTY fixture socket failed");
      return control.find(packet => packet.type === type);
    },
    hasReply(marker: string) {
      return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").includes(marker);
    },
  };
}

export async function verifyHostedWebtty(input: {
  config: AppConfig; taskId: string; hostGitLab: string; backend: Backend; db: PrismaClient;
  store: PrismaTaskStore; queue: ReturnType<typeof createTaskQueue>; runner: DockerAgentRunner;
  workspace: WorkspaceProvider; delivery: CredentialDelivery; workerFinished: () => boolean;
}) {
  const { taskId, db, store, backend, queue, runner, delivery } = input;
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.KUBECTL_CONTEXT, "kind-ax-data-cache");
  assert.equal(new URL(input.hostGitLab).hostname, "127.0.0.1");
  const config = { ...input.config, publicBaseUrl: "http://127.0.0.1", gitlabUrl: input.hostGitLab,
    gitlabOAuthClientId: "fixture-session-client", gitlabOAuthClientSecret: "fixture-session-secret" };
  const gitlab = new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken });
  const gates = { config, gitlab, store, cache: createCredentialResolverCache() };
  const sessions = new SessionManager(store, config, runner, input.workspace,
    createCredentialAttributionResolver(gates), createCredentialScopeGateRunner(gates), delivery, backend.sessions);
  const app = await createServerApp({ config, store, queue, runner, gitlabClient: gitlab, sessions,
    credentialDelivery: delivery, launchGate: createTaskLaunchGate(gates) });
  app.log.level = "silent"; // OAuth callback query parameters never enter hosted job output.
  const sockets: ReturnType<typeof openSocket>[] = [];
  let opened: { id: string; createdAt: Date } | undefined;
  let expectedExit: { processId: string; task: { name: string; atespace: string } } | undefined;
  let exitedBeforeDelete = false;
  const deleteTask = backend.worker.client.deleteTask.bind(backend.worker.client);
  backend.worker.client.deleteTask = async (...args: Parameters<typeof deleteTask>) => {
    const bound = expectedExit;
    if (bound && isDeepStrictEqual(args[0], bound.task)) {
      try {
        const process = await backend.worker.guest.getProcess(bound.task, bound.processId, AbortSignal.timeout(2_000));
        exitedBeforeDelete ||= process.processId === bound.processId && process.state === "PROCESS_STATE_EXITED";
      } catch { /* Leave the fixture proof missing without altering product cleanup. */ }
    }
    return deleteTask(...args);
  };
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    config.publicBaseUrl = origin;
    const headers = { Origin: origin };
    const get = (url: string, cookie?: string) => fetch(new URL(url, origin), {
      redirect: "manual", headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) }, signal: AbortSignal.timeout(10_000),
    });
    async function login(user: string) {
      const start = await get("/api/auth/gitlab/start");
      assert.equal(start.status, 302);
      const authorize = new URL(start.headers.get("location")!);
      assert.equal(authorize.origin, new URL(input.hostGitLab).origin);
      authorize.searchParams.set("fixture_user", user);
      const authorized = await get(authorize.href);
      assert.equal(authorized.status, 302);
      const callback = new URL(authorized.headers.get("location")!);
      assert.equal(callback.origin, origin);
      const state = start.headers.getSetCookie()[0]?.split(";")[0];
      assert(state);
      const verified = await get(callback.href, state);
      assert.equal(verified.status, 302);
      const cookies = verified.headers.getSetCookie().filter(value => !value.includes("Max-Age=0")).map(value => value.split(";")[0]).join("; ");
      assert(cookies);
      assert.equal((await get("/api/auth/gitlab/me", cookies)).status, 200);
      return cookies;
    }
    const owner = await login("owner");
    const other = await login("other");
    const endpoint = `/api/tasks/${taskId}`;
    const detail = await get(endpoint, owner);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).task.id, taskId);
    const post = (operation: string, body: object) => fetch(new URL(`${endpoint}/session/${operation}`, origin), {
      method: "POST", headers: { ...headers, Cookie: owner, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    async function openFailure(response: Response) {
      const receipt = await response.json().catch(() => undefined) as { reason?: unknown } | undefined;
      switch (receipt?.reason) {
        case "task_not_resumable": case "task_retiring": case "merge_request_changed":
        case "session_busy": case "session_changed": case "session_cleanup_incomplete":
        case "oauth_ax_required": case "gitlab_unavailable": case "session_unavailable":
          return receipt.reason;
        default: return "unclassified";
      }
    }
    async function exerciseClaimExpiry(reason: string, status: number) {
      const byOwner = await store.getTask(taskId);
      assert(byOwner);
      const cp = byOwner.runnerExecution;
      const validExit = Number.isInteger(cp?.exitCode) && cp!.exitCode! >= 0 && cp!.exitCode! <= 255;
      const routeMatches = (() => {
        try { return isDeepStrictEqual(taskAxSandboxRef(byOwner), cp?.execution.task); }
        catch { return false; }
      })();
      const owner = byOwner.runOwner;
      const lease = byOwner.runClaimUntil;
      console.log("WebTTY fixture source admission", {
        status, reason, taskStatus: byOwner.status, runnerPhase: cp?.phase ?? "none",
        ordinaryReview: byOwner.trigger === "SLASH_REVIEW", axExecution: cp?.backend === "ax",
        validExit, validHead: /^[a-f0-9]{40}$/.test(byOwner.headSha ?? ""),
        routeMatches, noContainer: !byOwner.containerId,
        repositoryWorkspace: /^\/workspace\/\.ci-agent-runtime\/repositories\/[A-Za-z0-9_.-]+$/.test(byOwner.workspacePath ?? ""),
        retiring: owner?.startsWith("ax-retirement-") === true,
        activeClaim: Boolean(owner && Date.parse(lease ?? "") > Date.now()),
      });
      assert.equal(status, 409);
      assert.equal(reason, "task_not_resumable");
      assert(byOwner.status === "COMPLETED" && byOwner.trigger === "SLASH_REVIEW" && cp?.phase === "exited");
      assert(owner && lease && Date.parse(lease) > Date.now());
      assertAxBusinessTaskSessionAllowed({ ...byOwner, runClaimUntil: new Date(0).toISOString() });
      await until("source Worker returned after finalization", () => input.workerFinished() || undefined);
      assert.equal(await db.$executeRaw`UPDATE "Task"
        SET "runClaimUntil" = clock_timestamp() - interval '1 second'
        WHERE id = ${taskId} AND status = 'COMPLETED' AND "runOwner" = ${owner}
          AND "runClaimUntil" = ${new Date(lease)} AND "runClaimUntil" > clock_timestamp()
          AND "headSha" = ${byOwner.headSha}
          AND "runnerExecutionJson"->>'phase' = 'exited'
          AND "runnerExecutionJson"->>'revision' = ${String(cp.revision)}
          AND "runnerExecutionJson"#>>'{execution,executionId}' = ${cp.execution.executionId}
          AND "runnerExecutionJson"#>>'{execution,requestHash}' = ${cp.execution.requestHash}`, 1);
      const expired = await store.getTask(taskId);
      assert(expired && expired.runOwner === owner && isDeepStrictEqual(expired.runnerExecution, cp));
      assertAxBusinessTaskSessionAllowed(expired);
      console.log("WebTTY fixture: the original review was refused while its claim was live; only its isolated lease time was advanced");
    }
    async function open(verifySourceGate = false) {
      let response = await post("open", {});
      if (verifySourceGate && response.status !== 200) {
        await exerciseClaimExpiry(await openFailure(response), response.status);
        response = await post("open", {});
      }
      if (response.status !== 200) {
        throw new Error(`Authorized AX Session open returned ${response.status} (${await openFailure(response)})`);
      }
      const session = (await response.json()).session;
      assert.equal(session.status, "OPEN");
      const row = await db.agentSession.findUniqueOrThrow({ where: { id: session.id } });
      assert.equal(row.taskId, taskId);
      assert.equal(row.gitlabUserId, 1);
      opened = row;
      return row;
    }
    let row = await open(true);
    const attach = (cookie: string) => {
      const connection = openSocket(origin, `${endpoint}/session`, cookie);
      sockets.push(connection);
      return connection;
    };
    async function checkpoint() {
      const runtime = await db.axSessionRuntime.findUniqueOrThrow({ where: { sessionId: row.id } });
      const observed = readAxSessionCheckpoint(runtime.checkpointJson);
      assert(observed.processId && observed.terminalPty, "Native AX process has no pinned PTY binding");
      return { processId: observed.processId, execution: observed.execution, pty: observed.terminalPty };
    }
    async function resize(connection: ReturnType<typeof attach>, cols: number, rows: number) {
      const ready = await until("native terminal readiness", () => connection.control("ready"), 85_000);
      assert.equal(ready.resize, true, "Fixed/unsupported terminal mode cannot prove native PTY resize");
      connection.send({ type: "resize", sequence: 1, cols, rows });
      assert.deepEqual(await until("PTY resize ACK", () => connection.control("resized")),
        { type: "resized", sequence: 1, cols, rows });
      const result = await checkpoint();
      assert.equal(result.pty.resize?.phase, "confirmed");
      assert.deepEqual([result.pty.resize?.cols, result.pty.resize?.rows], [cols, rows]);
      return result;
    }

    const first = attach(owner);
    const before = await resize(first, 112, 37);
    const unauthorized = attach(other);
    assert.equal(await until("another developer refused", unauthorized.closeCode), 4403);
    first.close();
    assert.equal(await until("first socket disconnected", first.closeCode), 1000);
    const next = attach(owner);
    const after = await resize(next, 94, 31);
    assert.equal(after.processId, before.processId);
    assert.deepEqual(after.execution, before.execution);
    assert.deepEqual(after.pty.binding, before.pty.binding);
    assert.equal((await store.getSession(taskId))?.id, row.id);
    assert(!next.hasReply("WEBTTY_FIXTURE_RESPONSE"));
    next.send({ type: "input", data: "WEBTTY_FIXTURE_REQUEST\r" });
    assert(await until("native synthetic answer", () => next.hasReply("WEBTTY_FIXTURE_RESPONSE") || undefined, 45_000));
    expectedExit = { task: after.execution.task, processId: after.processId };
    assert.equal((await post("close", { sessionId: row.id })).status, 200);
    async function requireCleanup(sessionId: string) {
      await until("native exit, sandbox deletion and release", async () => {
        const current = await store.getSession(taskId);
        const bound = expectedExit!;
        return exitedBeforeDelete && current?.status === "CLOSED" && current.id === sessionId &&
          !(await backend.worker.client.getTask(bound.task, AbortSignal.timeout(3_000))) &&
          await db.axSessionRuntime.count({ where: { sessionId } }) === 0 &&
          await db.axCredentialReservation.count({ where: { taskId } }) === 0 || undefined;
      });
    }
    await requireCleanup(row.id);
    console.log("WebTTY fixture: authenticated task, pinned native PTY changed twice, same process on reconnect, native response and close verified");

    const firstSession = row.id;
    row = await open();
    assert.notEqual(row.id, firstSession);
    // Shorten only this isolated PostgreSQL fixture row before it has a native process.
    // SessionManager still reads the row and schedules the production expiration itself.
    assert.equal(await db.$executeRaw`UPDATE "AgentSession"
      SET "expiresAt" = clock_timestamp() + interval '105 seconds'
      WHERE id = ${row.id} AND "taskId" = ${taskId} AND "createdAt" = ${row.createdAt}
        AND status = 'OPEN' AND "gitlabUserId" = 1`, 1);
    const expiring = attach(owner);
    const expiryProcess = await resize(expiring, 100, 33);
    assert.notEqual(expiryProcess.execution.executionId, after.execution.executionId);
    exitedBeforeDelete = false;
    expectedExit = { task: expiryProcess.execution.task, processId: expiryProcess.processId };
    await until("production expiry audit", async () => {
      const events = await db.auditEvent.findMany({ where: { taskId, action: "session_close", source: "system", result: "expired" } });
      return events.some(event => {
        const detail = event.detail ? JSON.parse(event.detail) : undefined;
        return detail?.sessionId === row.id && ["timer", "ax_heartbeat"].includes(detail.via);
      }) || undefined;
    }, 120_000);
    await requireCleanup(row.id);
    const reconnect = attach(owner);
    assert.equal(await until("expired Session refuses reconnect", reconnect.closeCode), 4404);
    console.log("WebTTY fixture: distinct native Session expired without manual close; original Guest exit, sandbox deletion and reservation release verified");
  } finally {
    backend.worker.client.deleteTask = deleteTask;
    for (const socket of sockets) socket.terminate();
    try {
      if (opened && (await store.getSession(taskId))?.status === "OPEN") await sessions.close(taskId);
    } finally {
      await app.close();
    }
  }
}
