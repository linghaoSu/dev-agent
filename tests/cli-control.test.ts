import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/index.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { GitLabUserAuth } from "../apps/server/src/http/gitlab-user-auth.ts";
import { buildCliReturnText, CLI_CONTROL_MAX_BODY_BYTES, CLI_CONTROL_MAX_TEXT_BYTES, registerCliControlRoutes,
  type CliControlAuthorization, type CliControlDependencies } from "../apps/server/src/http/cli-control.ts";
import { registerCliWatchRoutes } from "../apps/server/src/http/cli-watch.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { createTaskControl, dispatchTaskControl, reduceTaskControl, requestTaskControl, TaskControlError, taskControlHash,
  type TaskControlLaunch, type TaskControlState } from "../apps/server/src/task-control.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

const key = randomBytes(32), hash = (value: string) => taskControlHash(value);
const launch: TaskControlLaunch = { taskId: "controlled-task", userId: 79, credentialId: "private-credential", provider: "default", model: "test-model",
  modelProvider: "openai", cwd: "/workspace/repo", home: "/private/home/controlled-task", executableHash: hash("binary"), backend: "docker",
  route: { name: "private-container" }, initialExecutionId: "initial-execution", initialRequestHash: hash("request") };
const native = { processId: "private-native-process", pid: 123, birthTime: hash("frozen-native-birth"), threadId: "private-original-thread", model: launch.model,
  modelProvider: launch.modelProvider, cwd: launch.cwd, executableHash: launch.executableHash };
const originalTask: Task = { id: launch.taskId, trigger: "SLASH_FIX", agent: "codex", status: "RUNNING", project: { id: 123, pathWithNamespace: "team/project" },
  mergeRequest: { iid: 45, sourceBranch: "feature", targetBranch: "main" }, command: { kind: "fix", instruction: "PRIVATE_ORIGINAL_FULL_PROMPT" },
  triggerActor: { gitlabUserId: 79, username: "original-user" }, runOwner: "trusted-original-worker", headSha: "original-head", generation: 1,
  workspacePath: launch.cwd, dedupeKey: "unique-task", createdAt: "2026-10-05T00:00:00Z", payload: {} };
const authorization: CliControlAuthorization = { scope: "task:control", taskId: launch.taskId, userId: 79, accessLevel: 30 };
const firstBody = { opId: "first-input", observedEpoch: 0, connectionId: "original-cli", kind: "input" as const, text: "PRIVATE_FIRST_INPUT" };
const initial = () => reduceTaskControl(createTaskControl(launch, hash("task-facts")), { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start") });
const apps: { close(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

function human() {
  let state = reduceTaskControl(initial(), { kind: "turn_end", nativeHash: taskControlHash(native), turnId: "initial-auto-turn", epoch: 0, status: "completed", receiptHash: hash("auto-end") });
  state = reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: taskControlHash(native), executionId: launch.initialExecutionId,
    requestHash: launch.initialRequestHash, turnId: "initial-auto-turn", epoch: 0, turnEndReceiptHash: hash("auto-end"), journalCursor: "100", evidenceHash: hash("quiet") } });
  state = requestTaskControl(state, "takeover", { ...firstBody, userId: 79, accessLevel: 30 }, key);
  state = dispatchTaskControl(state, firstBody.opId, key).state;
  const op = state.operations[0]!;
  return reduceTaskControl(state, { kind: "turn_start_ack", opId: op.opId, bridgeOpId: op.bridgeTurnStartOpId, bridgeBodyHash: op.bridgeTurnStartBodyHash!,
    native, turnId: "original-human-turn", receiptHash: hash("human-start") });
}

function fixture(value: TaskControlState | undefined = initial()) {
  let state: TaskControlState | undefined = value;
  let task: Task | undefined = structuredClone(originalTask);
  const store: CliControlDependencies["store"] = {
    get: vi.fn(async () => state),
    request: vi.fn(async input => {
      if (!state) throw new TaskControlError("control_not_registered");
      state = requestTaskControl(state, input.kind, input.request, key); return state;
    }),
  };
  const deps: CliControlDependencies = { store, getTask: vi.fn(async () => task), authorizeControl: vi.fn(async () => authorization), available: vi.fn(async () => true) };
  const app = Fastify(); apps.push(app); registerCliControlRoutes(app, deps);
  const post = (payload: unknown = firstBody, url = `/api/tasks/${launch.taskId}/control`) => app.inject({ method: "POST", url, payload: payload as object });
  return { app, deps, store, post, state: () => state, setState: (next: TaskControlState | undefined) => { state = next; }, setTask: (next: Task | undefined) => { task = next; } };
}

describe("CLI control durable HTTP adapter", () => {
  it("queues first actual input against the current coordinator without exposing private native data or plaintext", async () => {
    const f = fixture(), response = await f.post();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ taskId: launch.taskId, opId: firstBody.opId, operation: { kind: "takeover", phase: "QUEUED" },
      control: { mode: "REQUESTING", epoch: 1, capabilities: { watch: true, takeover: true } } });
    expect(f.store.request).toHaveBeenCalledWith({ taskId: launch.taskId, runOwner: originalTask.runOwner, kind: "takeover", request: {
      opId: firstBody.opId, observedEpoch: 0, userId: 79, accessLevel: 30, connectionId: firstBody.connectionId, text: firstBody.text } });
    for (const secret of [firstBody.text, native.threadId, native.processId, launch.home, launch.credentialId]) expect(response.body).not.toContain(secret);
    expect(JSON.stringify(f.state())).not.toContain(firstBody.text);
    expect(f.state()?.native).toEqual(native);
    expect(response.headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
  });

  it("keeps the initial takeover kind for exact retries in REQUESTING, HUMAN and UNKNOWN; changed payload fails", async () => {
    const f = fixture(); await f.post(); const queued = f.state()!;
    expect((await f.post()).statusCode).toBe(200); expect(f.state()).toBe(queued);
    f.setState(human()); expect((await f.post()).statusCode).toBe(200); expect(f.state()?.mode).toBe("HUMAN");
    f.setState(reduceTaskControl(dispatchTaskControl(queued, firstBody.opId, key).state, { kind: "unknown", opId: firstBody.opId }));
    const before = f.state(); const retry = await f.post();
    expect(retry.json()).toMatchObject({ operation: { kind: "takeover", phase: "UNKNOWN" }, control: { mode: "UNKNOWN" } });
    expect(f.state()).toBe(before);
    expect((await f.post({ ...firstBody, text: "different" })).json()).toMatchObject({ code: "operation_payload_changed" });
    expect((await f.post({ ...firstBody, connectionId: "different-cli" })).statusCode).toBe(409);
  });

  it("never redispatches an UNKNOWN operation or accepts a new one while the outcome is unknown", async () => {
    const f = fixture(); await f.post();
    f.setState(reduceTaskControl(dispatchTaskControl(f.state()!, firstBody.opId, key).state, { kind: "unknown", opId: firstBody.opId }));
    const before = f.state();
    expect((await f.post({ ...firstBody, opId: "new-input", observedEpoch: 1 })).json()).toMatchObject({ code: "outcome_unknown" });
    expect(f.state()).toBe(before); expect(f.state()?.operations).toHaveLength(1);
  });

  it("withdraws the original unsent AX takeover through return and exposes only the terminal reason", async () => {
    const ax = createTaskControl({ ...launch, backend: "ax", route: { name: "owned-ax", atespace: "owned-space" } }, hash("task-facts"));
    const f = fixture(reduceTaskControl(ax, { kind: "bind_native", native, initialTurnId: "initial-auto-turn", receiptHash: hash("initial-start") }));
    expect((await f.post()).statusCode).toBe(200);
    const returnBody = { opId: firstBody.opId, observedEpoch: 1, connectionId: firstBody.connectionId, kind: "return" };
    expect((await f.post(returnBody)).json()).toMatchObject({ code: "takeover_withdrawal_unavailable" });
    f.setState(reduceTaskControl(f.state()!, { kind: "turn_end", nativeHash: taskControlHash(native), turnId: "initial-auto-turn", epoch: 0, status: "completed", receiptHash: hash("auto-end") }));
    expect((await f.post({ ...returnBody, connectionId: "other-connection" })).json()).toMatchObject({ code: "operation_payload_changed" });
    const operation = { kind: "takeover", phase: "REJECTED", reason: "withdrawn_by_requester" };
    expect((await f.post(returnBody)).json()).toMatchObject({ operation, control: { mode: "AUTO", epoch: 1 } });
    const lookup = await f.app.inject({ method: "GET", url: `/api/tasks/${launch.taskId}/control/operations/${firstBody.opId}` });
    expect(lookup.json().operation).toEqual({ ...operation, epoch: 1 });
    expect(lookup.body).not.toContain(firstBody.text);
  });

  it.each(["", " \t\r\n", "\u0000", "\u0003", "\u001b[5n", "\ud800"])("rejects blank, terminal control or invalid UTF-8 text %j without writing", async text => {
    const f = fixture(); const response = await f.post({ ...firstBody, text });
    expect(response.statusCode).toBe(400); expect(f.store.request).not.toHaveBeenCalled(); expect(f.store.get).not.toHaveBeenCalled();
    expect(f.state()?.operations).toEqual([]);
  });

  it("bounds UTF-8 text and serialized HTTP body separately", async () => {
    const f = fixture();
    expect((await f.post({ ...firstBody, text: "汉".repeat(Math.floor(CLI_CONTROL_MAX_TEXT_BYTES / 3) + 1) })).statusCode).toBe(413);
    const oversized = await f.post({ ...firstBody, text: "x".repeat(CLI_CONTROL_MAX_BODY_BYTES) });
    expect(oversized.statusCode).toBe(413); expect(f.store.request).not.toHaveBeenCalled();
    expect(oversized.headers["cache-control"]).toBe("no-store");
  });

  it.each([
    { ...firstBody, native: { pid: 123 } }, { ...firstBody, userId: 79 }, { ...firstBody, runOwner: "spoofed-worker" },
    { ...firstBody, kind: "takeover" }, { ...firstBody, observedEpoch: -1 }, { ...firstBody, observedEpoch: 0.5 },
    { ...firstBody, opId: "unsafe/id" }, { ...firstBody, connectionId: "" }, { ...firstBody, text: undefined },
  ])("rejects unknown fields or malformed protocol bodies", async payload => {
    const f = fixture(); expect((await f.post(payload)).statusCode).toBe(400); expect(f.store.request).not.toHaveBeenCalled();
  });

  it("requires an independent exact task:control scope and cannot promote a watch grant", async () => {
    const f = fixture();
    vi.mocked(f.deps.authorizeControl).mockResolvedValueOnce({ ...authorization, scope: "task:watch" } as unknown as CliControlAuthorization);
    const denied = await f.post(); expect(denied.statusCode).toBe(403); expect(denied.json()).toMatchObject({ code: "control_scope_required" });
    vi.mocked(f.deps.authorizeControl).mockResolvedValueOnce({ ...authorization, taskId: "other-task" });
    expect((await f.post()).statusCode).toBe(403); expect(f.deps.getTask).not.toHaveBeenCalled(); expect(f.store.request).not.toHaveBeenCalled();
  });

  it("rechecks authorization on every write and rejects Reporter, a read owner, or a different user", async () => {
    const f = fixture();
    vi.mocked(f.deps.authorizeControl).mockResolvedValueOnce({ ...authorization, accessLevel: 20 });
    expect((await f.post()).statusCode).toBe(403);
    vi.mocked(f.deps.authorizeControl).mockResolvedValueOnce({ ...authorization, userId: 80 });
    expect((await f.post()).json()).toMatchObject({ code: "original_user_required" });
    vi.mocked(f.deps.authorizeControl).mockResolvedValueOnce(undefined);
    expect((await f.post()).statusCode).toBe(401);
    expect(f.deps.authorizeControl).toHaveBeenCalledTimes(3); expect(f.store.request).not.toHaveBeenCalled();
  });

  it("uses the approval actor when present and fails closed on missing original identity", async () => {
    const f = fixture(); f.setTask({ ...originalTask, approvalActor: { gitlabUserId: 80, username: "approver" } });
    expect((await f.post()).json()).toMatchObject({ code: "original_user_required" });
    f.setTask({ ...originalTask, triggerActor: undefined }); expect((await f.post()).statusCode).toBe(403);
    f.setTask({ ...originalTask, triggerActor: undefined, approvalActor: originalTask.triggerActor }); expect((await f.post()).statusCode).toBe(200);
  });

  it("never creates control for an unregistered, legacy, completed or unowned task", async () => {
    const f = fixture();
    f.setState(undefined); expect((await f.post()).json()).toMatchObject({ code: "control_not_registered" });
    f.setState(initial()); f.setTask({ ...originalTask, agent: "opencode" }); expect((await f.post()).statusCode).toBe(409);
    f.setTask({ ...originalTask, status: "COMPLETED" }); expect((await f.post()).statusCode).toBe(409);
    f.setTask({ ...originalTask, runOwner: undefined }); expect((await f.post()).statusCode).toBe(409);
    expect(f.store.request).not.toHaveBeenCalled();
  });

  it("requires the actual configured runtime gate and does not advertise control after it is disabled", async () => {
    const f = fixture();
    vi.mocked(f.deps.available).mockResolvedValue(false);
    expect((await f.post()).json()).toMatchObject({ code: "control_not_registered" });
    expect(f.store.request).not.toHaveBeenCalled();
    vi.mocked(f.deps.available).mockImplementation(async (_task, _state, purpose) => purpose === "read");
    const response = await f.app.inject({ url: `/api/tasks/${launch.taskId}/control`, headers: { "x-ci-agent-connection-id": "original-cli" } });
    expect(response.json().control).toMatchObject({ connection: { authorized: false }, capabilities: { watch: true, takeover: false } });
    expect((await f.post()).statusCode).toBe(409);
  });

  it("asks the CLI to retry a running task's temporarily unreadable control instead of ending the watch", async () => {
    const f = fixture();
    vi.mocked(f.deps.available).mockResolvedValue(false);
    const read = () => f.app.inject({ url: `/api/tasks/${launch.taskId}/control`, headers: { "x-ci-agent-connection-id": "original-cli" } });
    f.setTask({ ...originalTask, runClaimUntil: new Date(Date.now() - 1_000).toISOString() });
    const running = await read();
    expect(running.statusCode).toBe(503); expect(running.json()).toMatchObject({ code: "control_temporarily_unavailable" });
    // A live claim that still cannot read is drift, not a gap between Worker steps.
    f.setTask({ ...originalTask, runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
    expect((await read()).json()).toMatchObject({ code: "control_not_registered" });
    f.setTask({ ...originalTask, status: "COMPLETED" });
    expect((await read()).json()).toMatchObject({ code: "control_not_registered" });
  });

  it("maps fresh head, claim and credential binding rejection from the transaction without retrying", async () => {
    const f = fixture();
    for (const code of ["merge_request_freshness_required", "live_task_claim_required", "task_launch_binding_changed", "initial_execution_binding_changed"]) {
      vi.mocked(f.store.request).mockRejectedValueOnce(new TaskControlError(code));
      expect((await f.post()).json()).toMatchObject({ code });
    }
    expect(f.store.request).toHaveBeenCalledTimes(4); expect(f.state()?.operations).toEqual([]);
  });

  it("returns a safe unavailable error for authorization or database failure and preserves the unknown result", async () => {
    const f = fixture(); vi.mocked(f.deps.authorizeControl).mockRejectedValueOnce(new Error("PRIVATE_OAUTH_TOKEN"));
    const authFailure = await f.post(); expect(authFailure.statusCode).toBe(503); expect(authFailure.body).not.toContain("PRIVATE_OAUTH_TOKEN");
    vi.mocked(f.store.request).mockRejectedValueOnce(new Error("PRIVATE_DATABASE_URL_AND_INPUT"));
    const result = await f.post(); expect(result.statusCode).toBe(503); expect(result.body).not.toContain("PRIVATE_DATABASE");
    expect(f.store.request).toHaveBeenCalledTimes(1);
  });

  it("queues a HUMAN input only when the original controller's prior turn and tools are quiet", async () => {
    const f = fixture(human()), next = { ...firstBody, opId: "second-input", observedEpoch: 1 };
    expect((await f.post(next)).json()).toMatchObject({ code: "human_turn_still_active" });
    let state = reduceTaskControl(f.state()!, { kind: "turn_end", nativeHash: taskControlHash(native), turnId: "original-human-turn", epoch: 1, status: "completed", receiptHash: hash("human-end") });
    state = reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: taskControlHash(native), executionId: launch.initialExecutionId,
      requestHash: launch.initialRequestHash, turnId: "original-human-turn", epoch: 1, turnEndReceiptHash: hash("human-end"), journalCursor: "200", evidenceHash: hash("human-quiet") } });
    f.setState(state); expect((await f.post(next)).json()).toMatchObject({ operation: { kind: "input", phase: "QUEUED" }, control: { mode: "HUMAN" } });
  });

  it("returns only from the same controller and supplies a deterministic continuation from the original context", async () => {
    const f = fixture(human()), body = { opId: "explicit-return", kind: "return", observedEpoch: 1, connectionId: "original-cli" };
    const before = f.state()!, expected = buildCliReturnText(originalTask, before);
    expect((await f.post({ ...body, connectionId: "different-cli" })).json()).toMatchObject({ code: "controller_changed" });
    expect(f.store.request).not.toHaveBeenCalled();
    const response = await f.post(body); expect(response.json()).toMatchObject({ operation: { kind: "return", phase: "QUEUED" }, control: { mode: "RETURNING" } });
    expect(vi.mocked(f.store.request).mock.calls.at(-1)?.[0].request.text).toBe(expected);
    expect(expected).toContain("same thread"); expect(expected).toContain(native.threadId); expect(expected).toContain(originalTask.trigger);
    expect(expected).not.toContain("PRIVATE_ORIGINAL_FULL_PROMPT"); expect(expected).not.toContain(firstBody.text); expect(expected).not.toContain(launch.home);
    const queued = f.state(); expect((await f.post(body)).statusCode).toBe(200); expect(f.state()).toBe(queued);
    expect(f.state()?.native).toEqual(native); expect(originalTask.status).toBe("RUNNING");
  });

  it.each(["", "client resume prompt", null])("rejects any client return text %j", async text => {
    const f = fixture(human()); const response = await f.post({ opId: "return", kind: "return", observedEpoch: 1, connectionId: "original-cli", text });
    expect(response.statusCode).toBe(400); expect(response.json()).toMatchObject({ code: "return_text_forbidden" }); expect(f.store.request).not.toHaveBeenCalled();
  });

  it("observes an unknown POST outcome by operation id with no state change or repeated POST", async () => {
    const f = fixture(); await f.post(); f.setState(reduceTaskControl(dispatchTaskControl(f.state()!, firstBody.opId, key).state, { kind: "unknown", opId: firstBody.opId }));
    const before = f.state(); vi.mocked(f.store.request).mockClear();
    const response = await f.app.inject(`/api/tasks/${launch.taskId}/control/operations/${firstBody.opId}`);
    expect(response.json()).toEqual({ taskId: launch.taskId, opId: firstBody.opId, operation: { kind: "takeover", phase: "UNKNOWN", epoch: 1 } });
    expect(f.store.request).not.toHaveBeenCalled(); expect(f.state()).toBe(before);
    for (const secret of [firstBody.text, native.threadId, launch.home, launch.credentialId, firstBody.connectionId]) expect(response.body).not.toContain(secret);
    expect((await f.app.inject(`/api/tasks/${launch.taskId}/control/operations/not-created`)).statusCode).toBe(404);
  });

  it("shows only whether the supplied connection owns control, without exposing another connection's identity", async () => {
    const f = fixture(human()), url = `/api/tasks/${launch.taskId}/control`;
    const own = await f.app.inject({ url, headers: { "x-ci-agent-connection-id": "original-cli" } });
    expect(own.json()).toEqual({ taskId: launch.taskId, control: { mode: "HUMAN", epoch: 1, connection: { authorized: true }, capabilities: { watch: true, takeover: true } } });
    const other = await f.app.inject({ url, headers: { "x-ci-agent-connection-id": "another-cli" } });
    expect(other.json().control.connection.authorized).toBe(false); expect(other.body).not.toContain("original-cli");
    expect((await f.app.inject(url)).statusCode).toBe(400);
    expect((await f.app.inject(`${url}?connectionId=original-cli`)).statusCode).toBe(400); expect(f.store.request).not.toHaveBeenCalled();
  });

  it("fresh control authorization is required for both read endpoints even for the original read owner", async () => {
    const f = fixture(human());
    for (const denied of [{ ...authorization, scope: "task:watch" }, { ...authorization, accessLevel: 20 }, { ...authorization, userId: 80 }]) {
      vi.mocked(f.deps.authorizeControl).mockResolvedValue(denied as CliControlAuthorization);
      const read = await f.app.inject({ url: `/api/tasks/${launch.taskId}/control`, headers: { "x-ci-agent-connection-id": "original-cli" } });
      const op = await f.app.inject(`/api/tasks/${launch.taskId}/control/operations/${firstBody.opId}`);
      expect(read.statusCode).toBe(403); expect(op.statusCode).toBe(403);
    }
    expect(f.store.get).not.toHaveBeenCalled();
  });

  it("can read an existing operation after coordinator loss or task completion without authorizing any write", async () => {
    const f = fixture(human()); f.setTask({ ...originalTask, status: "COMPLETED", runOwner: undefined });
    expect((await f.app.inject(`/api/tasks/${launch.taskId}/control/operations/${firstBody.opId}`)).statusCode).toBe(200);
    const closed = await f.app.inject({ url: `/api/tasks/${launch.taskId}/control`, headers: { "x-ci-agent-connection-id": "original-cli" } });
    expect(closed.json().control.connection.authorized).toBe(false);
    expect((await f.post({ ...firstBody, opId: "new-input", observedEpoch: 1 })).statusCode).toBe(409); expect(f.store.request).not.toHaveBeenCalled();
  });

  it("ordinary no-input watch does not read or write control and the active task continues unchanged", async () => {
    const f = fixture(), taskStore = new InMemoryStore();
    const task = await taskStore.createTask({ trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project: originalTask.project, mergeRequest: originalTask.mergeRequest, payload: {} });
    const running = await taskStore.updateTask(task.id, { status: "RUNNING", runOwner: "original-worker" });
    await taskStore.addLog(task.id, "system", "original task is executing");
    registerCliWatchRoutes(f.app, { store: taskStore, authorizeWatch: async () => running });
    const before = await taskStore.getTask(task.id); const controlBefore = f.state();
    const watched = await f.app.inject(`/api/tasks/${task.id}/watch`);
    expect(watched.statusCode).toBe(200); expect(watched.json().logs[0].message).toBe("original task is executing");
    expect(f.store.get).not.toHaveBeenCalled(); expect(f.store.request).not.toHaveBeenCalled(); expect(f.deps.authorizeControl).not.toHaveBeenCalled();
    expect(await taskStore.getTask(task.id)).toEqual(before); expect(await taskStore.getSession(task.id)).toBeUndefined(); expect(f.state()).toBe(controlBefore);
  });

  it("does not inherit the existing application's watch-bearer exemption on control or adjacent task routes", async () => {
    const store = new InMemoryStore(), f = fixture();
    const userAuth = { enabled: true, authenticate: vi.fn(async () => undefined), authenticateUserId: vi.fn(async () => undefined),
      projectAccessLevel: vi.fn(async () => 30) } as unknown as GitLabUserAuth;
    const queue: TaskQueueAdapter = { enqueue: vi.fn(async () => undefined), enqueueReportRetry: vi.fn(async () => undefined), start: vi.fn(), close: vi.fn(async () => undefined) };
    const runner = { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner;
    const config: AppConfig = { port: 8787, publicBaseUrl: "http://localhost:8787", gitlabUrl: "https://gitlab.example", gitlabToken: "synthetic-bot", botUsername: "bot",
      agentGitUserName: "bot", agentGitUserEmail: "bot@example.test", ignoredUsers: [], mergeRequestReviewTrigger: "assignee", mrAutoFixEnabled: false,
      defaultAgent: "codex", runnerImage: "synthetic-runner", workspaceRoot: "/tmp/synthetic", defaultBranch: "main", providerProxyToken: "synthetic-proxy" };
    const app = await createEnforceServerApp({ config, store, queue, runner, userAuth }); apps.push(app);
    registerCliControlRoutes(app, f.deps);
    const headers = { authorization: `Bearer ${"a".repeat(43)}`, origin: config.publicBaseUrl };
    for (const [method, url] of [["POST", `/api/tasks/${launch.taskId}/control`], ["GET", `/api/tasks/${launch.taskId}/control`],
      ["GET", `/api/tasks/${launch.taskId}/control/operations/${firstBody.opId}`], ["GET", `/api/tasks/${launch.taskId}/logs`]] as const) {
      const response = await app.inject({ method, url, headers, ...(method === "POST" ? { payload: firstBody } : {}) });
      expect(response.statusCode).toBe(401); expect(response.json()).toMatchObject({ error: "GitLab authentication required" });
    }
    expect(f.deps.authorizeControl).not.toHaveBeenCalled(); expect(f.store.request).not.toHaveBeenCalled();
  });

  it("registers independent browser approval and task control in the real application without promoting watch or cookies", async () => {
    const f = fixture(), store = new InMemoryStore();
    vi.spyOn(store, "getTask").mockImplementation(async id => id === launch.taskId ? structuredClone(originalTask) : undefined);
    const user = { id: authorization.userId, username: "original-user", scopes: ["api", "write_repository"], accessToken: "SYNTHETIC_PRIVATE_OAUTH" };
    const userAuth = { enabled: true, authenticate: vi.fn(async (request: { headers: { cookie?: string } }) => request.headers.cookie === "synthetic-signed-in" ? user : undefined),
      authenticateUserId: vi.fn(async () => user), projectAccessLevel: vi.fn(async () => 30), hasProjectAccess: vi.fn(async () => true) } as unknown as GitLabUserAuth;
    const queue: TaskQueueAdapter = { enqueue: vi.fn(async () => undefined), enqueueReportRetry: vi.fn(async () => undefined), start: vi.fn(), close: vi.fn(async () => undefined) };
    const runner = { ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() } as unknown as DockerAgentRunner;
    const config: AppConfig = { port: 8787, publicBaseUrl: "http://localhost:8787", gitlabUrl: "https://gitlab.example", gitlabToken: "synthetic-bot", botUsername: "bot",
      agentGitUserName: "bot", agentGitUserEmail: "bot@example.test", ignoredUsers: [], mergeRequestReviewTrigger: "assignee", mrAutoFixEnabled: false,
      defaultAgent: "codex", runnerImage: "synthetic-runner", workspaceRoot: "/tmp/synthetic", defaultBranch: "main", providerProxyToken: "synthetic-proxy" };
    const app = await createEnforceServerApp({ config, store, queue, runner, userAuth, cliControl: { store: f.store, available: f.deps.available } }); apps.push(app);
    const created = await app.inject({ method: "POST", url: "/api/cli/control-pairings", payload: { taskId: launch.taskId } });
    expect(created.statusCode).toBe(200); expect(userAuth.authenticate).not.toHaveBeenCalled();
    const pairing = created.json<{ pairingId: string; pollSecret: string; verificationUri: string }>();
    const pageUrl = new URL(pairing.verificationUri).pathname;
    expect((await app.inject({ url: pageUrl, headers: { accept: "text/html" } })).statusCode).toBe(302);
    const page = await app.inject({ url: pageUrl, headers: { cookie: "synthetic-signed-in", accept: "text/html" } });
    expect(page.statusCode).toBe(200); expect(page.body).toContain("允许接管当前任务");
    const csrf = page.body.match(/"csrfToken":"([A-Za-z0-9_-]+)"/)?.[1]; expect(csrf).toBeDefined();
    expect((await app.inject({ method: "POST", url: `${pageUrl}/approve`, headers: { cookie: "synthetic-signed-in", origin: config.publicBaseUrl }, payload: { csrfToken: csrf } })).statusCode).toBe(200);
    const polled = await app.inject({ method: "POST", url: `${pageUrl}/poll`, headers: { authorization: `Bearer ${pairing.pollSecret}` }, payload: {} });
    expect(polled.statusCode).toBe(200);
    const grant = polled.json<{ controlGrant: string; scope: string }>(); expect(grant.scope).toBe("task:control");
    const authorizationHeader = { authorization: `Bearer ${grant.controlGrant}` };
    const response = await app.inject({ method: "POST", url: `/api/tasks/${launch.taskId}/control`, headers: authorizationHeader, payload: firstBody });
    expect(response.statusCode).toBe(200); expect(response.json().control.capabilities.takeover).toBe(true);
    expect((await app.inject({ url: `/api/tasks/${launch.taskId}/watch`, headers: authorizationHeader })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/tasks/${launch.taskId}/logs`, headers: authorizationHeader })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: `/api/tasks/${launch.taskId}/control`, headers: { cookie: "synthetic-signed-in", origin: config.publicBaseUrl }, payload: firstBody })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/tasks/${launch.taskId}/control/operations/${firstBody.opId}`, headers: authorizationHeader })).statusCode).toBe(200);
    expect(f.store.request).toHaveBeenCalledTimes(1); expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();

    // After the original runtime ends only the exact persisted rejection stays readable
    // through the real grant chain; any other control read revokes the grant.
    vi.mocked(f.deps.available).mockImplementation(async (_task, _state, purpose, operationId) => purpose === "read" && operationId === firstBody.opId);
    vi.mocked(store.getTask).mockImplementation(async id => id === launch.taskId ? { ...structuredClone(originalTask), status: "COMPLETED", runOwner: undefined } : undefined);
    const exact = await app.inject({ url: `/api/tasks/${launch.taskId}/control/operations/${firstBody.opId}`, headers: authorizationHeader });
    expect(exact.statusCode).toBe(200);
    expect(f.deps.available).toHaveBeenCalledWith(expect.objectContaining({ id: launch.taskId }), expect.anything(), "read", firstBody.opId);
    expect((await app.inject({ url: `/api/tasks/${launch.taskId}/control`, headers: { ...authorizationHeader, "x-ci-agent-connection-id": firstBody.connectionId } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/tasks/${launch.taskId}/control/operations/${firstBody.opId}`, headers: authorizationHeader })).statusCode).toBe(401);
  });
});
