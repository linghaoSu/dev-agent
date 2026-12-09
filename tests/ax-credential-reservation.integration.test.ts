import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { status as grpcStatus } from "@grpc/grpc-js";
import { tmpdir } from "node:os";
import path from "node:path";
import { acquireAxCredentialReservation, axNativeCredentialKey, bindAxCredentialExecution, axMergeRequestWriterKey, axIssueWorkspaceWriterKey, releaseAxWorkspaceWriter, readAxMrAgentResult, restoreAxNativeAgentResult, claimAxSandboxRetirement, claimAxTerminalCleanup, renewAxTerminalCleanup, acquireAxManualCredentialReservation, bindAxManualProbe, completeAxManualProbe, releaseAxManualCredentialReservation, releaseAxCredentialReservation, releaseAxUnstartedCredentialReservation, withAxManualCredentialWrite, writeAxReservedCredential, AxCredentialWritebackRefusedError, recordAxProviderAgentResult, restoreAxProviderAgentResult, listAxTerminalCleanupTaskIds, claimAxSandboxIdleSuspend, claimAxSourceSandboxRead, renewAxSourceSandboxRead, releaseAxSourceSandboxRead, axSourceSandboxSuspendable } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { createNativeCodexModelAuthorization } from "../apps/server/src/agents/codex/native-oauth-gateway.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { retireTaskAxSandbox, suspendIdleAxTaskSandboxes } from "../apps/server/src/runtime/ax/task/retention.ts";
import { axSessionExecutionId } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { cleanupTaskAxNativeAgent, runTaskAxNativeAgent, taskAxAgentExecutionId } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { createTaskRedactor } from "../packages/shared/src/secret-redaction.ts";
import { PrismaTaskControlStore, taskControlHash } from "../apps/server/src/task-control.ts";
import { createAxControlledPersistence, prepareControlledRuntime, CONTROLLED_BOOTSTRAP_FAILURE_PINS } from "../apps/server/src/task-control-runtime.ts";
import { createTaskControlledBootstrapFailureStopAttestation } from "../apps/server/src/task-controlled-retention.ts";
import { syntheticIsolationPolicy } from "./helpers/controlled-runtime-fixture.ts";
import { syntheticBootstrapFailureRecord } from "./helpers/controlled-bootstrap-failure.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import type { AxExecution } from "../packages/runner/src/ax/execution.ts";
import type { AxClient, AxTask } from "../packages/runner/src/ax/client.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { credentialsApp } from "./helpers/credentials-api.ts";
import { InteractiveLoginManager, type InteractiveLoginDeps } from "../apps/server/src/interactive-login.ts";
import type { AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { AxOpencodeLogin } from "../apps/server/src/runtime/ax/native-credentials.ts";
import { createDockerSessionCredentialOwner } from "../apps/server/src/runtime/docker/credential-reservation.ts";
import { createDockerMrWorkspaceFence } from "../apps/server/src/runtime/docker/mr-workspace-fence.ts";
import type { RunnerExecutionCheckpoint } from "../packages/shared/src/types.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

// Same values the AX task agent uses (ax-workspace.ts / ax-task-agent.ts, later slices).
const WORKSPACE_ROOT = "/workspace/.ci-agent-runtime";
const agentExecutionId = (taskId: string) => `agent-${createHash("sha256").update(`${taskId}\0agent`).digest("hex")}`;

// Real PostgreSQL only; skipped unless TEST_DATABASE_URL is set. Cases that drive
// the AX task agent, retention, credential refresh or the Worker arrive with
// those slices.
const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type PrismaClient = Parameters<typeof acquireAxCredentialReservation>[0];
integration("AX credential persistent PostgreSQL exclusion", () => {
  let first: PrismaClient;
  let second: PrismaClient;
  let root: string;
  let databaseUrl: string;
  let app: Awaited<ReturnType<typeof credentialsApp>> | undefined;
  let logins: InteractiveLoginManager[] = [];
  beforeAll(async () => {
    databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "ax_reservation");
    await resetPrismaDatabase(databaseUrl);
  }, 60_000);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "ax-writeback-"));
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    first = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    second = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await truncateAllTables(first);
  });
  afterEach(async () => {
    await app?.cleanup(); app = undefined;
    await Promise.all(logins.map((manager) => manager.closeAll())); logins = [];
    vi.unstubAllGlobals();
    await Promise.all([first?.$disconnect(), second?.$disconnect(), rm(root, { recursive: true, force: true })]);
  });

  async function loginFixture() {
    const store = new PrismaTaskStore(first);
    const credential = await store.createCredential({ agent: "codex", method: "oauth", label: "login", ownerGitlabUserId: 7, ownerUsername: "alice" });
    const config = loadConfig({ CREDENTIALS_ROOT: root, CREDENTIALS_ROOT_HOST: "/host/credentials" });
    const user = { id: 7, username: "alice", accessToken: "test", scopes: ["api"] } as unknown as AuthenticatedGitLabUser;
    const processes: EventEmitter[] = [];
    const start = vi.fn(() => {
      const process = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => {}), write: vi.fn() });
      processes.push(process);
      return process as never;
    });
    const verify = vi.fn(async () => ({ outcome: { persisted: true,
      verified: { ok: true, at: new Date().toISOString(), code: "ok" as const, message: "验证通过" } } }));
    const manager = (db = first, overrides: Partial<InteractiveLoginDeps> = {}) => {
      const value = new InteractiveLoginManager({ store, config, runner: { startInteractiveLogin: start }, verify,
        readTokenFields: async () => [], readDirectory: async () => {}, snapshotFiles: async () => "before",
        axCredentialDb: db, axConfirmStopped: async () => {}, ...overrides });
      logins.push(value);
      return value;
    };
    return { store, credential, user, start, verify, manager, processes, key: axNativeCredentialKey("codex", credential.id) };
  }

  async function claimed(owner: string, mrIid?: number, issueIid?: number) {
    const store = new PrismaTaskStore(first);
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" },
      ...(mrIid ? { mergeRequest: { iid: mrIid, sourceBranch: "feature", targetBranch: "main" } } : {}),
      ...(issueIid ? { issue: { iid: issueIid } } : {}),
      payload: { providerResolved: { actual: "default", nativeMethod: "oauth" } }, dedupeSuffix: owner });
    await store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    return { store, task, input: { key: axNativeCredentialKey("codex", "shared"), taskId: task.id, runOwner: owner, attemptId: "agent-1" } };
  }

  // Real PostgreSQL ownership/CAS/locking tests. The namespace stop receipt is
  // explicitly synthetic: these fixtures never start a Guest or native process.
  async function bootstrapGuardFixture(owner: string, backendCancellation = false) {
    const store = new PrismaTaskStore(first), hash = taskControlHash;
    const credential = await store.createCredential({ agent: "codex", method: "oauth", label: "bootstrap", ownerGitlabUserId: 7, ownerUsername: "alice" });
    const config = loadConfig({ CREDENTIALS_ROOT: root });
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" },
      mergeRequest: { iid: 57, sourceBranch: "feature", targetBranch: "main" }, triggerActor: { gitlabUserId: 7, username: "alice" },
      payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: credential.id, model: "synthetic" } }, dedupeSuffix: owner });
    await store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    const ref = { name: `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`, atespace: "ci-agent" }, cwd = `${WORKSPACE_ROOT}/repositories/bootstrap`, pins = { ...CONTROLLED_BOOTSTRAP_FAILURE_PINS, censusModuleHash: hash("synthetic-census") };
    const image = `runner@sha256:${hash("image")}`, creationNonce = randomUUID(), anchorCommand = ["synthetic-anchor"];
    const creation = { actorUid: randomUUID(), templateUid: randomUUID() }; const receiptBody = { creation: { ...creation, currentTemplateUid: creation.templateUid }, manifest: {}, manifestHash: hash("synthetic-manifest") };
    const backendReceiptHash = backendCancellation ? hash({ version: 1, taskId: task.id, ref, image, creationNonce, anchorCommand, ...receiptBody }) : hash("exclusive-creation");
    const prepared = prepareControlledRuntime({ backend: "ax", route: ref, binding: { taskId: task.id, userId: 7, credentialId: credential.id,
      provider: "default", model: "synthetic", modelProvider: "openai", cwd }, executionRoot: WORKSPACE_ROOT, executionId: agentExecutionId(task.id),
      executable: "/native/codex", executableHash: hash("synthetic-native"), sandbox: "read-only", pins, isolationPolicy: syntheticIsolationPolicy("ax", backendReceiptHash) });
    await store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 57, status: "OPEN", generation: 1,
      headSha: "a".repeat(40), containerId: ref.name, workspacePath: cwd, activeTaskId: task.id });
    await store.updateTask(task.id, { generation: 1, headSha: "a".repeat(40), workspacePath: cwd, payload: { ...(task.payload as object), runnerSandbox: { version: 1, backend: "ax", ...ref, image: `runner@sha256:${hash("image")}` },
      runnerControlledBackend: { version: 1, taskId: task.id, backend: "ax", kind: "dedicated-task-guest", state: "ready", ref,
        ...(backendCancellation ? { image, creationNonce, anchorCommand } : {}), receipt: { ...(backendCancellation ? receiptBody : {}), hash: prepared.plan.isolationPolicy.receiptHash } } } });
    const claim = { taskId: task.id, runOwner: owner, attemptId: prepared.plan.execution.executionId, key: axNativeCredentialKey("codex", credential.id) };
    const writerClaim = { ...claim, key: axMergeRequestWriterKey(1, 57), mrWriter: true as const };
    const native = (await acquireAxCredentialReservation(first, claim))!, writer = (await acquireAxCredentialReservation(second, writerClaim))!;
    const controlStore = new PrismaTaskControlStore(first, Buffer.alloc(32, 1));
    const persistence = createAxControlledPersistence({ store, claim, registerLaunch: async launch => { await controlStore.registerLaunch({ ...claim, launch }); } });
    const original = { version: 1 as const, plan: prepared.plan, phase: "prepared" as const, initialize: { state: "PLANNED" as const }, threadStart: { state: "PLANNED" as const } };
    await persistence.compareAndSet(undefined, original); await persistence.registerLaunch(prepared.plan.launch);
    const nativeOwned = { ...claim, token: native.token }, writerOwned = { ...writerClaim, token: writer.token };
    await bindAxCredentialExecution(first, nativeOwned, prepared.plan.execution); await bindAxCredentialExecution(second, writerOwned, prepared.plan.execution);
    await persistence.compareAndSet(0, { ...original, phase: "starting" });
    const running = { ...original, phase: "running" as const, processId: "synthetic-original-wrapper", ownerPid: 2 };
    await persistence.compareAndSet(1, running);
    const record = syntheticBootstrapFailureRecord(running); if (!backendCancellation) await persistence.compareAndSet(2, record);
    const state = (await controlStore.get(task.id))!, stopped = (await store.getTask(task.id))!;
    const marker = createTaskControlledBootstrapFailureStopAttestation(task.id, state, record);
    if (!backendCancellation) await store.updateTask(task.id, { payload: { ...(stopped.payload as object), runnerControlledBootstrapFailureStop: marker } });
    const sourceDir = path.join(root, credential.id); await mkdir(sourceDir, { recursive: true }); await writeFile(path.join(sourceDir, "auth.json"), "synthetic-auth");
    return { store, task, state, record, marker, nativeOwned, writerOwned, controlStore, config, credential, sourceDir, ref, creation };
  }

  async function exit(f: Awaited<ReturnType<typeof claimed>>, execution: AxExecution = {
    task: { name: "task-1", atespace: "ci-agent" }, executionId: "agent-1", requestHash: "a".repeat(64),
    requestPath: "/workspace/input/request.json", directory: "/workspace/execution" }) {
    let checkpoint: RunnerExecutionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", execution, offsets: { stdout: 0, stderr: 0 } };
    for (const phase of ["prepared", "starting", "running", "exited"] as const) {
      checkpoint = { ...checkpoint, phase, ...(phase === "running" || phase === "exited" ? { processId: "process-1" } : {}),
        ...(phase === "exited" ? { exitCode: 0 } : {}) };
      expect(await f.store.checkpointRunnerExecution({ ...f.input, expectedRevision: checkpoint.revision - 1, checkpoint })).toBeDefined();
      checkpoint = { ...checkpoint, revision: checkpoint.revision + 1 };
    }
    return execution;
  }

  it("bootstrap guard stop releases only the exact original PostgreSQL rows and keeps original numeric failure", async () => {
    const f = await bootstrapGuardFixture("bootstrap-pg-release");
    await writeAxReservedCredential(first, f.nativeOwned, async () => {});
    await releaseAxCredentialReservation(second, f.nativeOwned, f.writerOwned);
    const after = (await f.store.getTask(f.task.id))!;
    expect(after.runnerExecution?.exitCode).toBe(1); expect((after.payload as any).axNativeResult.agentResult.exitCode).toBe(1);
    expect((await f.controlStore.get(f.task.id))).toEqual(f.state);
    await releaseAxWorkspaceWriter(first, f.writerOwned);
    expect(await second.axCredentialReservation.count({ where: { taskId: f.task.id } })).toBe(0);
  });

  it("bootstrap guard stop retains PostgreSQL reservations after control or marker mutation", async () => {
    const f = await bootstrapGuardFixture("bootstrap-pg-retain");
    await first.taskControl.update({ where: { taskId: f.task.id }, data: { revision: 1 } });
    await expect(writeAxReservedCredential(second, f.nativeOwned, async () => {})).rejects.toThrow();
    expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id } })).toBe(2);
    await first.taskControl.update({ where: { taskId: f.task.id }, data: { revision: 0 } });
    const current = (await f.store.getTask(f.task.id))!;
    await f.store.updateTask(f.task.id, { payload: { ...(current.payload as object), runnerControlledBootstrapFailureStop: { ...f.marker, hash: taskControlHash("changed marker") } } });
    await expect(writeAxReservedCredential(first, f.nativeOwned, async () => {})).rejects.toThrow();
    await expect(releaseAxWorkspaceWriter(second, f.writerOwned)).rejects.toThrow();
    expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id } })).toBe(2);
  });

  it("assigns AX to rows written before and by clients unaware of the discriminator", async () => {
    const migration = await readFile(new URL(
      "../apps/server/prisma/migrations/20261205201500_credential_reservation_backend/migration.sql", import.meta.url,
    ), "utf8");
    const insertLegacyRow = (tx: Pick<PrismaClient, "$executeRaw">, key: string) => tx.$executeRaw`
      INSERT INTO "AxCredentialReservation" (key, token, "taskId", "attemptId", "updatedAt")
      VALUES (${key}, ${randomUUID()}, 'legacy', 'legacy-agent', CURRENT_TIMESTAMP)`;
    await first.$transaction(async tx => {
      // Keep the schema round-trip in this isolated transaction. A failure rolls it back.
      await tx.$executeRaw`ALTER TABLE "AxCredentialReservation" DROP COLUMN backend`;
      await insertLegacyRow(tx, "pre-migration");
      await tx.$executeRawUnsafe(migration);
      await insertLegacyRow(tx, "old-client");
      expect(await tx.axCredentialReservation.findMany({ select: { backend: true }, orderBy: { key: "asc" } }))
        .toEqual([{ backend: "ax" }, { backend: "ax" }]);
    });
  });

  it("leaves a Docker-labeled occupied key to its owner even when AX is given the same task and token", async () => {
    const owner = await claimed("docker-labeled-owner");
    const other = await claimed("other-owner");
    const occupant = await first.axCredentialReservation.create({ data: {
      backend: "docker", key: owner.input.key, taskId: owner.task.id, attemptId: owner.input.attemptId,
    } });
    const owned = { ...owner.input, token: occupant.token };
    const write = vi.fn(async () => {});
    expect(await acquireAxCredentialReservation(second, owner.input)).toBeUndefined();
    expect(await acquireAxCredentialReservation(second, other.input)).toBeUndefined();
    expect(await listAxTerminalCleanupTaskIds(second)).not.toContain(owner.task.id);
    await expect(writeAxReservedCredential(second, owned, write)).rejects.toThrow("ownership changed");
    await expect(releaseAxUnstartedCredentialReservation(second, owned)).rejects.toThrow("ownership changed");
    expect(write).not.toHaveBeenCalled();

    const legacy = await acquireAxCredentialReservation(second, { ...other.input, key: axNativeCredentialKey("codex", "other") });
    expect(legacy?.backend).toBe("ax");
    expect(await listAxTerminalCleanupTaskIds(first)).toContain(other.task.id);
    expect(await second.axCredentialReservation.findUnique({ where: { key: occupant.key } })).toEqual(occupant);
  });

  it("binds a Docker native credential only while the signed-in owner matches the Session opening", async () => {
    const { store, task } = await claimed("docker-session-opening");
    const session = await store.createSession(task.id, "codex", "opening", new Date(Date.now() + 60_000).toISOString());
    await store.bindSessionUser(task.id, 7, "alice");
    const claim = { taskId: task.id, sessionId: session.id, sessionCreatedAt: session.createdAt,
      credentialId: "shared", attemptId: "docker-session-attempt", engineId: "fixture-engine", gitlabUserId: 7 };
    const reserve = createDockerSessionCredentialOwner(first);
    const identity = { containerId: "a".repeat(64), imageId: `sha256:${"b".repeat(64)}` };
    await expect(reserve({ ...claim, gitlabUserId: 8 })).rejects.toThrow("session has closed");
    const owner = await reserve(claim);
    // Change the persisted attribution between reservation and bind using a second database client.
    await second.agentSession.update({ where: { id: session.id }, data: { gitlabUserId: 8 } });
    await expect(owner.bind(identity)).resolves.toBe(false);
    await expect(owner.releaseUnbound()).resolves.toBe(true);
    const current = await createDockerSessionCredentialOwner(second)({ ...claim, gitlabUserId: 8 });
    await expect(current.bind(identity)).resolves.toBe(true);
    const remove = vi.fn(async () => true);
    await expect(current.retire(identity, remove)).resolves.toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(claim.engineId, identity.containerId);
  });

  it("fences a gateway Docker terminal across replicas without locking its shared native OAuth refresh", async () => {
    const { store, task } = await claimed("docker-gateway-session", 71);
    const worker = await claimed("docker-gateway-worker", 71);
    const credential = await store.createCredential({ agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 8, ownerUsername: "bob" });
    const session = await store.createSession(task.id, "codex", "opening", new Date(Date.now() + 60_000).toISOString());
    await store.bindSessionUser(task.id, 7, "alice");
    const owner = await createDockerSessionCredentialOwner(first)({ taskId: task.id, sessionId: session.id,
      sessionCreatedAt: session.createdAt, credentialId: credential.id, attemptId: "gateway-session", engineId: "fixture-engine",
      gitlabUserId: 7, workspaceOnly: true });
    const identity = { containerId: "a".repeat(64), imageId: `sha256:${"b".repeat(64)}` };
    const fence = createDockerMrWorkspaceFence(second);
    const firstWorker = await fence(worker.task, worker.input.runOwner);
    expect(firstWorker).toBeDefined();
    await expect(owner.bind(identity, true)).rejects.toThrow("Merge request is busy");
    await firstWorker!();
    await expect(owner.bind(identity, true)).resolves.toBe(true);
    await expect(owner.ownsBoundSession?.(identity)).resolves.toBe(true);
    await expect(owner.renewBoundSession?.(identity)).resolves.toBe(true);
    await expect(fence(worker.task, worker.input.runOwner)).resolves.toBeUndefined();
    await expect(withAxManualCredentialWrite(second, axNativeCredentialKey("codex", credential.id), async () => "refreshed"))
      .resolves.toBe("refreshed");
    await expect(owner.retire(identity, async () => true)).resolves.toBe(true);
    const nextWorker = await fence(worker.task, worker.input.runOwner);
    expect(nextWorker).toBeDefined();
    await nextWorker!();
  });

  it("exchanges the same expired Codex OAuth generation once across gateway replicas", async () => {
    const store = new PrismaTaskStore(first);
    const credential = await store.createCredential({
      agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 7, ownerUsername: "alice",
    });
    const config = { credentialsRoot: root };
    const directory = path.join(root, credential.id);
    const jwt = (lifetimeSeconds: number) => {
      const exp = Math.floor(Date.now() / 1000) + lifetimeSeconds;
      return `fixture.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`;
    };
    await writeCredentialMaterial(directory, "codex", "json", JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: jwt(-60), refresh_token: "fixture-refresh-original", account_id: "fixture-workspace" },
    }));
    const replacement = jwt(300);
    let allowRefresh!: () => void;
    const responseGate = new Promise<void>(resolve => { allowRefresh = resolve; });
    const fetcher = vi.fn<typeof fetch>(async () => {
      await responseGate;
      return Response.json({ access_token: replacement, refresh_token: "fixture-refresh-rotated" });
    });
    const authorize = createNativeCodexModelAuthorization({ config, store, db: first, fetcher });
    const authorizeElsewhere = createNativeCodexModelAuthorization({ config, store: new PrismaTaskStore(second), db: second, fetcher });
    const original = authorize(credential);
    let concurrent: ReturnType<typeof authorize> | undefined;
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1), { timeout: 4_000 });
      concurrent = authorizeElsewhere(credential);
      await vi.waitFor(async () => {
        const [row] = await first.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE 'INSERT INTO %AxCredentialReservation%' AND cardinality(pg_blocking_pids(pid)) > 0
        ) AS waiting`;
        expect(row?.waiting).toBe(true);
      }, { timeout: 4_000 });
      allowRefresh();
      const refreshed = { bearer: replacement, accountId: "fixture-workspace" };
      await expect(Promise.all([original, concurrent])).resolves.toEqual([refreshed, refreshed]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const [, init] = fetcher.mock.calls[0]!;
      expect(JSON.parse(String(init?.body))).toMatchObject({ grant_type: "refresh_token", refresh_token: "fixture-refresh-original" });
      expect(await store.getCredential(credential.id)).toMatchObject({ id: credential.id, fingerprint: expect.any(String) });
      expect(await first.axCredentialReservation.count()).toBe(0);
    } finally {
      allowRefresh();
      await Promise.allSettled([original, concurrent]);
    }
  }, 15_000);

  it("excludes MR writers across independent clients and releases only the exact confirmed attempt under a live claim", async () => {
    const a = await claimed("writer-a", 7);
    const b = await claimed("writer-b", 7);
    const key = axMergeRequestWriterKey(1, 7);
    const claims = [a, b].map(f => ({ ...f.input, key, mrWriter: true as const }));
    const slots = await Promise.all([acquireAxCredentialReservation(first, claims[0]!), acquireAxCredentialReservation(second, claims[1]!)]);
    expect(slots.filter(Boolean)).toHaveLength(1);
    const winner = slots[0] ? 0 : 1;
    const f = [a, b][winner]!;
    const owned = { ...claims[winner]!, token: slots[winner]!.token };
    const execution = { task: { name: "task-1", atespace: "ci-agent" }, executionId: "agent-1", requestHash: "a".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
    await expect(bindAxCredentialExecution(first, owned, { ...execution, executionId: "foreign" })).rejects.toThrow("execution attempt");
    await bindAxCredentialExecution(first, owned, execution);
    await expect(releaseAxWorkspaceWriter(first, owned)).rejects.toThrow("confirmed execution exit");
    await f.store.updateTask(f.task.id, { runClaimUntil: new Date(Date.now() - 1000).toISOString() });
    expect(await acquireAxCredentialReservation(second, claims[1 - winner]!)).toBeUndefined();
    await expect(releaseAxWorkspaceWriter(first, owned)).rejects.toThrow("live Task claim");
    await f.store.updateTask(f.task.id, { runOwner: "replacement", runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
    await expect(releaseAxWorkspaceWriter(first, owned)).rejects.toThrow("live Task claim");
    f.input.runOwner = "replacement";
    const replacement = { ...owned, runOwner: "replacement" };
    await exit(f, execution);
    await expect(releaseAxWorkspaceWriter(first, { ...replacement, key: axNativeCredentialKey("codex", "shared") })).rejects.toThrow("Task MR");
    await releaseAxWorkspaceWriter(second, replacement);
    expect(await acquireAxCredentialReservation(first, claims[1 - winner]!)).toBeDefined();
  });

  it("keeps one MR writer across native completion, postflight and completion-marker recovery", async () => {
    const f = await claimed("span-writer", 9);
    const other = await claimed("span-contender", 9);
    const native = (await acquireAxCredentialReservation(first, f.input))!;
    await expect(acquireAxCredentialReservation(second, { ...f.input, key: axNativeCredentialKey("codex", "changed") })).rejects.toThrow("another native credential");
    const writerClaim = { ...f.input, key: axMergeRequestWriterKey(1, 9), mrWriter: true as const };
    const writer = (await acquireAxCredentialReservation(first, writerClaim))!;
    const owned = { ...writerClaim, token: writer.token };
    const nativeOwned = { ...f.input, token: native.token };
    const execution = { task: { name: "task-1", atespace: "ci-agent" }, executionId: "agent-1", requestHash: "a".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
    await bindAxCredentialExecution(first, nativeOwned, execution);
    await bindAxCredentialExecution(first, owned, execution);
    await exit(f, execution);
    await writeAxReservedCredential(first, nativeOwned, async () => {});
    await releaseAxCredentialReservation(first, nativeOwned, owned);
    expect(await first.axCredentialReservation.findUnique({ where: { key: f.input.key } })).toBeNull();
    const completed = (await first.axCredentialReservation.findUnique({ where: { key: owned.key } }))!;
    expect(readAxMrAgentResult(completed.executionJson)?.execution).toEqual(execution);
    const next = { ...execution, executionId: "ws-attribution", requestHash: "b".repeat(64) };
    const nextClaim = { ...owned, attemptId: next.executionId };
    expect((await acquireAxCredentialReservation(second, nextClaim))?.token).toBe(writer.token);
    await bindAxCredentialExecution(second, nextClaim, next);
    expect(await acquireAxCredentialReservation(second, { ...other.input, key: owned.key, mrWriter: true })).toBeUndefined();
    await expect(bindAxCredentialExecution(first, { ...nextClaim, attemptId: "ws-changes" }, { ...next, executionId: "ws-changes" })).rejects.toThrow("confirmed execution exit");
    const previous = (await f.store.getTask(f.task.id))!.runnerExecution!;
    let state = { ...previous, execution: next, revision: previous.revision + 1 };
    for (const phase of ["prepared", "starting", "running", "exited"] as const) {
      state = { ...state, phase, processId: phase === "running" || phase === "exited" ? "postflight-pid" : undefined,
        exitCode: phase === "exited" ? 0 : undefined };
      expect(await f.store.checkpointRunnerExecution({ ...f.input, expectedRevision: state.revision - 1, checkpoint: state })).toBeDefined();
      state = { ...state, revision: state.revision + 1 };
    }
    await f.store.updateTask(f.task.id, { payload: { ...(await f.store.getTask(f.task.id))!.payload as object,
      providerResolved: { actual: "changed" } } });
    expect((await restoreAxNativeAgentResult(first, owned, owned)).execution).toEqual(execution);
    expect((await f.store.getTask(f.task.id))!.payload).toMatchObject({ providerResolved: { actual: "default", nativeMethod: "oauth" } });
    await expect(releaseAxWorkspaceWriter(first, owned)).rejects.toThrow();
    await releaseAxWorkspaceWriter(second, nextClaim);
    // Simulate death after releasing the writer but before marking the Task completed.
    const recovered = (await acquireAxCredentialReservation(first, writerClaim))!;
    expect((await restoreAxNativeAgentResult(first, owned, { ...owned, token: recovered.token })).execution).toEqual(execution);
    const restored = (await first.axCredentialReservation.findUnique({ where: { key: owned.key } }))!;
    expect(restored.attemptId).toBe(next.executionId);
    expect(readAxMrAgentResult(restored.executionJson)?.execution.executionId).toBe("agent-1");
    await releaseAxWorkspaceWriter(first, { ...nextClaim, token: recovered.token });
    expect(await acquireAxCredentialReservation(second, { ...other.input, key: owned.key, mrWriter: true })).toBeDefined();
  });

  it("keeps each non-initial stage's native result and restores only the requested stage (phase 2 2.3-1)", async () => {
    // A task without a workspace writer, as a handler's own rounds run: each round is its own execution in one sandbox.
    const f = await claimed("stage-results", undefined, 11);
    const stages = ["agent-1", "agent-round-1", "agent-round-2"].map((executionId, index) => ({ task: { name: "task-1", atespace: "ci-agent" },
      executionId, requestHash: String(index + 1).repeat(64), requestPath: `/workspace/input/${executionId}/request.json`, directory: `/workspace/${executionId}` }));
    let revision = 0;
    for (const [index, execution] of stages.entries()) {
      const claim = { ...f.input, attemptId: execution.executionId };
      const owned = { ...claim, token: (await acquireAxCredentialReservation(first, claim))!.token };
      await bindAxCredentialExecution(first, owned, execution);
      let checkpoint: RunnerExecutionCheckpoint = { backend: "ax", revision, phase: "prepared", execution, offsets: { stdout: 0, stderr: 0 } };
      for (const phase of ["prepared", "starting", "running", "exited"] as const) {
        checkpoint = { ...checkpoint, phase, processId: phase === "running" || phase === "exited" ? `pid-${index}` : undefined,
          exitCode: phase === "exited" ? index : undefined };
        expect(await f.store.checkpointRunnerExecution({ ...claim, expectedRevision: checkpoint.revision - 1, checkpoint })).toBeDefined();
        checkpoint = { ...checkpoint, revision: checkpoint.revision + 1 };
      }
      revision = checkpoint.revision;
      await writeAxReservedCredential(first, owned, async () => {});
      // The task's single run ("initial") keeps the old payload shape; only later stages are also kept by id.
      await releaseAxCredentialReservation(first, owned, undefined, index === 0 ? undefined : { keepStageResult: true });
      if (index === 0) expect((await f.store.getTask(f.task.id))!.payload).not.toHaveProperty("axNativeStageResults");
    }
    const payload = (await f.store.getTask(f.task.id))!.payload as { axNativeResult: unknown; axNativeStageResults: Record<string, unknown> };
    expect(readAxMrAgentResult(payload.axNativeResult as never)?.execution.executionId).toBe("agent-round-2");
    expect(Object.keys(payload.axNativeStageResults).sort()).toEqual(["agent-round-1", "agent-round-2"]);
    // Each stage restores its own result, never the latest one of another stage.
    expect((await restoreAxNativeAgentResult(first, { ...f.input, attemptId: "agent-round-2" })).exitCode).toBe(2);
    expect((await restoreAxNativeAgentResult(first, { ...f.input, attemptId: "agent-round-1" })).exitCode).toBe(1);
    // The initial result was overwritten by later stages and never kept by id: restoring it here refuses. Before it gets
    // here, runTaskAxNativeAgent fails closed for this case (tests/ax-task-agent-stage-result.test.ts), so the initial
    // stage never runs again.
    await expect(restoreAxNativeAgentResult(first, { ...f.input, attemptId: "agent-1" })).rejects.toThrow("differs from the requested stage");
  });

  it("runs a review view's rounds beside a review that holds the MR writer, restores each round and fails its initial stage closed (phase 2 2.3-2)", async () => {
    // A review holds the MR's workspace writer for its whole pipeline.
    const review = await claimed("view-chain-review", 31);
    const writerKey = axMergeRequestWriterKey(1, 31);
    const reviewWriter = (await acquireAxCredentialReservation(first, { ...review.input, key: writerKey, mrWriter: true }))!;
    // The review view of the same MR: a read-only snapshot task, run on AX in its own sandbox.
    const store = new PrismaTaskStore(first);
    const workspacePath = `${WORKSPACE_ROOT}/repositories/view-chain`;
    const view = await store.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" },
      mergeRequest: { iid: 31, sourceBranch: "feature", targetBranch: "main" }, payload: {}, dedupeSuffix: "view-chain" });
    await store.claimProcessTask({ taskId: view.id, runOwner: "view-owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    await store.updateTask(view.id, { workspacePath });
    const sandbox = { name: "view-sandbox", atespace: "ci-agent" };
    const stages = ["initial", "round-group-1-of-2-fork", "round-compare"];
    const executionOf = (stage: string) => taskAxAgentExecutionId(view.id, stage);
    // Each round completes as runTaskAxNativeAgent completes it: native reservation only, no writer, non-initial results kept by id.
    let revision = 0;
    for (const [index, stage] of stages.entries()) {
      const execution = { task: sandbox, executionId: executionOf(stage), requestHash: String(index + 4).repeat(64),
        requestPath: `/workspace/input/${stage}/request.json`, directory: `/workspace/${stage}` };
      const claim = { key: axNativeCredentialKey("codex", undefined), taskId: view.id, runOwner: "view-owner", attemptId: execution.executionId };
      const owned = { ...claim, token: (await acquireAxCredentialReservation(first, claim))!.token };
      await bindAxCredentialExecution(first, owned, execution);
      let checkpoint: RunnerExecutionCheckpoint = { backend: "ax", revision, phase: "prepared", execution, offsets: { stdout: 0, stderr: 0 } };
      for (const phase of ["prepared", "starting", "running", "exited"] as const) {
        checkpoint = { ...checkpoint, phase, processId: phase === "running" || phase === "exited" ? `view-pid-${index}` : undefined,
          exitCode: phase === "exited" ? 10 + index : undefined };
        expect(await store.checkpointRunnerExecution({ ...claim, expectedRevision: checkpoint.revision - 1, checkpoint })).toBeDefined();
        checkpoint = { ...checkpoint, revision: checkpoint.revision + 1 };
      }
      revision = checkpoint.revision;
      await writeAxReservedCredential(first, owned, async () => {});
      await releaseAxCredentialReservation(first, owned, undefined, stage === "initial" ? undefined : { keepStageResult: true });
    }
    // Reclaimed: the real agent stage, on the real database, for each round of the view.
    const runStage = (stage: string) => runTaskAxNativeAgent({ store, db: first, config: {} as never, guest: {} as never, taskRef: sandbox,
      taskId: view.id, runOwner: "view-owner", stage, timeoutMs: 1000, redactor: {} as never,
      options: { taskId: view.id, agent: "codex", workspaceContainerPath: workspacePath, projectPath: "test/ax" } as never });
    // A round restores its own result. Had the view claimed the MR writer, the review's row would make it wait instead
    // ("AX MR writer is still occupied by another execution").
    expect(await runStage("round-group-1-of-2-fork")).toBe(11);
    expect(await runStage("round-compare")).toBe(12);
    // The initial stage's result was replaced by the later rounds: it fails closed and does not run again.
    await expect(runStage("initial")).rejects.toThrow("cannot run its initial stage again");
    // The review's writer row is untouched by everything the view did.
    const held = (await first.axCredentialReservation.findUnique({ where: { key: writerKey } }))!;
    expect(held).toMatchObject({ taskId: review.task.id, token: reviewWriter.token, attemptId: review.input.attemptId });
    expect(await first.axCredentialReservation.count({ where: { taskId: view.id } })).toBe(0);
  });

  it("fences Issue workspace stages by Task and preserves the original native result", async () => {
    const f = await claimed("issue-writer", undefined, 9);
    const native = (await acquireAxCredentialReservation(first, f.input))!;
    const nativeOwned = { ...f.input, token: native.token };
    const execution = await exit(f);
    await bindAxCredentialExecution(first, nativeOwned, execution);
    await writeAxReservedCredential(first, nativeOwned, async () => {});
    await releaseAxCredentialReservation(first, nativeOwned);
    const next = { ...execution, executionId: "ws-issue-changes", requestHash: "b".repeat(64) };
    const claim = { ...f.input, key: axIssueWorkspaceWriterKey(f.task.id), attemptId: next.executionId, issueWriter: true as const };
    const row = (await acquireAxCredentialReservation(first, claim))!;
    const owned = { ...claim, token: row.token };
    await bindAxCredentialExecution(second, owned, next);
    expect(readAxMrAgentResult((await first.axCredentialReservation.findUnique({ where: { key: claim.key } }))!.executionJson)?.execution).toEqual(execution);
    const other = await claimed("foreign-issue-writer", undefined, 9);
    await expect(acquireAxCredentialReservation(second, { ...claim, taskId: other.task.id, runOwner: other.input.runOwner })).rejects.toThrow("Task Issue workspace");
    await expect(releaseAxWorkspaceWriter(first, owned)).rejects.toThrow("confirmed execution exit");
    const previous = (await f.store.getTask(f.task.id))!.runnerExecution!;
    let state = { ...previous, execution: next, revision: previous.revision + 1 };
    for (const phase of ["prepared", "starting", "running", "exited"] as const) {
      state = { ...state, phase, processId: phase === "running" || phase === "exited" ? "postflight-pid" : undefined,
        exitCode: phase === "exited" ? 0 : undefined };
      expect(await f.store.checkpointRunnerExecution({ ...f.input, expectedRevision: state.revision - 1, checkpoint: state })).toBeDefined();
      state = { ...state, revision: state.revision + 1 };
    }
    const final = { ...next, executionId: "ws-issue-discard", requestHash: "c".repeat(64) };
    await bindAxCredentialExecution(second, { ...owned, attemptId: final.executionId }, final);
    await expect(releaseAxWorkspaceWriter(first, owned)).rejects.toThrow();
    expect((await first.axCredentialReservation.findUnique({ where: { key: claim.key } }))!.attemptId).toBe(final.executionId);
    const last = (await f.store.getTask(f.task.id))!.runnerExecution!;
    state = { ...last, execution: final, revision: last.revision + 1 };
    for (const phase of ["prepared", "starting", "running", "exited"] as const) {
      state = { ...state, phase, processId: phase === "running" || phase === "exited" ? "discard-pid" : undefined,
        exitCode: phase === "exited" ? 0 : undefined };
      await f.store.checkpointRunnerExecution({ ...f.input, expectedRevision: state.revision - 1, checkpoint: state });
      state = { ...state, revision: state.revision + 1 };
    }
    await releaseAxWorkspaceWriter(second, { ...owned, attemptId: final.executionId });
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  // phase2 2.8 N2: a provider (Copilot / custom gateway) stage holds no native reservation; its result lands where a native one does.
  it("records a provider stage's result on the MR writer and the Task only after its own exit", async () => {
    const f = await claimed("provider-writer", 11);
    const claim = { taskId: f.task.id, runOwner: f.input.runOwner, attemptId: "agent-1" };
    const writerClaim = { ...claim, key: axMergeRequestWriterKey(1, 11), mrWriter: true as const };
    const writer = { ...writerClaim, token: (await acquireAxCredentialReservation(first, writerClaim))!.token };
    const execution = { task: { name: "task-1", atespace: "ci-agent" }, executionId: "agent-1", requestHash: "a".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
    await bindAxCredentialExecution(first, writer, execution);
    await expect(recordAxProviderAgentResult(first, claim, writer)).rejects.toThrow("confirmed execution exit");
    await exit(f, execution);
    await expect(recordAxProviderAgentResult(first, { ...claim, attemptId: "agent-other" }, writer)).rejects.toThrow("differs from the MR writer");
    await recordAxProviderAgentResult(second, claim, writer);
    const row = (await first.axCredentialReservation.findUnique({ where: { key: writer.key } }))!;
    expect(readAxMrAgentResult(row.executionJson)).toMatchObject({ execution, exitCode: 0 });
    const task = (await f.store.getTask(f.task.id))!;
    expect(readAxMrAgentResult((task.payload as any).axNativeResult)).toEqual(readAxMrAgentResult(row.executionJson));
    // Only the writer row: no native credential reservation was ever taken.
    expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id } })).toBe(1);
  });

  it("records a provider stage's result on the Task without a writer (an Issue task), for its own exited stage under a live claim", async () => {
    const f = await claimed("provider-issue", undefined, 12);
    const claim = { taskId: f.task.id, runOwner: f.input.runOwner, attemptId: "agent-1" };
    await expect(recordAxProviderAgentResult(first, claim)).rejects.toThrow("confirmed execution exit");
    const execution = await exit(f);
    await expect(recordAxProviderAgentResult(first, { ...claim, attemptId: "agent-other" })).rejects.toThrow("differs from the requested stage");
    await recordAxProviderAgentResult(second, claim);
    const task = (await f.store.getTask(f.task.id))!;
    expect(readAxMrAgentResult((task.payload as any).axNativeResult)).toMatchObject({ execution, exitCode: 0 });
    expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id } })).toBe(0);
    // Recovery restores this stage's own result under the claim, never another stage's.
    expect(await restoreAxProviderAgentResult(first, claim)).toMatchObject({ execution, exitCode: 0 });
    await expect(restoreAxProviderAgentResult(first, { ...claim, attemptId: "agent-other" })).rejects.toThrow("differs from the requested stage");
    await first.task.update({ where: { id: f.task.id }, data: { runOwner: "replacement" } });
    await expect(recordAxProviderAgentResult(first, claim)).rejects.toThrow("live Task claim");
    await expect(restoreAxProviderAgentResult(first, claim)).rejects.toThrow("live Task claim");
  });

  // phase2 2.8 N3.5 (debt-list D-64): terminal cleanup of a provider execution against PostgreSQL. The executions are
  // already exited (recorded checkpoints), so runAxExecution makes no Guest call and no process is touched.
  async function cancelledAfterExit(f: Awaited<ReturnType<typeof claimed>>, providerResolved: Record<string, unknown>) {
    await f.store.updateTask(f.task.id, { payload: { providerResolved } });
    await first.task.update({ where: { id: f.task.id }, data: { status: "CANCELLED", runClaimUntil: null } });
  }
  const cleanupInput = (f: Awaited<ReturnType<typeof claimed>>) => ({ store: f.store, db: first, config: loadConfig({ CREDENTIALS_ROOT: root }),
    guest: {} as AxGuestClient, taskId: f.task.id, timeoutMs: 1000, redactor: createTaskRedactor({ secrets: [] }) });

  it("releases a cancelled provider execution's MR writer and gives up the cleanup claim", async () => {
    const f = await claimed("provider-cleanup", 13);
    const writerClaim = { ...f.input, key: axMergeRequestWriterKey(1, 13), mrWriter: true as const };
    const writer = { ...writerClaim, token: (await acquireAxCredentialReservation(first, writerClaim))!.token };
    const execution = { task: { name: "task-1", atespace: "ci-agent" }, executionId: "agent-1", requestHash: "a".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
    await bindAxCredentialExecution(first, writer, execution);
    await exit(f, execution);
    await cancelledAfterExit(f, { actual: "copilot", credentialId: "cred-copilot" });

    expect(await cleanupTaskAxNativeAgent(cleanupInput(f))).toBe("released");

    expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id } })).toBe(0);
    const after = (await first.task.findUnique({ where: { id: f.task.id } }))!;
    expect(after.runOwner).toBeNull();
    expect(after.runClaimUntil).toBeNull();
  });

  it.each(["sealed", "legacy", "wrong-process", "unsent-intent", "lost-ack", "foreign-receipt", "retire-foreign-birth"] as const)(
    "settles a provider writer only from its sealed result or original physical stop: %s", async mode => {
      const f = await claimed(`ordinary-stop-${mode}`, 13);
      const writerClaim = { ...f.input, key: axMergeRequestWriterKey(1, 13), mrWriter: true as const };
      const writer = { ...writerClaim, token: (await acquireAxCredentialReservation(first, writerClaim))!.token };
      const ref = { name: `ci-agent-${createHash("sha256").update(f.task.id).digest("hex").slice(0, 40)}`, atespace: "ci-agent" };
      const execution = { task: ref, executionId: writer.attemptId, requestHash: "a".repeat(64),
        requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
      await bindAxCredentialExecution(first, writer, execution);
      for (const [revision, phase] of (["prepared", "starting", "running"] as const).entries()) {
        const checkpoint: RunnerExecutionCheckpoint = { backend: "ax", revision, phase, execution, offsets: { stdout: 0, stderr: 0 },
          ...(phase === "running" ? { processId: "original-process" } : {}) };
        expect(await f.store.checkpointRunnerExecution({ ...writer, expectedRevision: revision - 1, checkpoint })).toBeDefined();
      }
      const incarnation = { id: "original", created: { seconds: "1796688000", nanos: 123 } };
      const original = { actorUid: randomUUID(), templateUid: randomUUID(), templateName: `${ref.name}-tmpl-deadbeef`, templateAtespace: ref.atespace,
        taskId: incarnation.id, taskBirthSeconds: Number(incarnation.created.seconds), taskBirthNanos: incarnation.created.nanos };
      await f.store.updateTask(f.task.id, { payload: { providerResolved: { actual: "copilot", credentialId: "fixture-provider" },
        runnerSandbox: { ...ref, image: "fixture-runner", version: 1, backend: "ax", ...(mode === "legacy" ? {} : { incarnation }) } } });
      await first.task.update({ where: { id: f.task.id }, data: { status: "SUPERSEDED", runClaimUntil: null } });

      const status: NonNullable<AxTask["status"]> = { id: incarnation.id, phase: "Running", actor: ref.name,
        conditions: [{ type: "Ready", status: "True" }, { type: "OriginalTaskActor", status: "True", reason: "Created", message: JSON.stringify(original) }] };
      const sandbox: AxTask = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: { ...ref, creationTimestamp: incarnation.created },
        spec: { image: "fixture-runner", command: ["sleep", "infinity"] }, status };
      const stopProcess = vi.fn().mockResolvedValue({ processId: mode === "wrong-process" ? "foreign-process" : "original-process",
        state: "PROCESS_STATE_EXITED", exitCode: 130 });
      const readFile = vi.fn(async function* (_ref: unknown, filePath: string) {
        if (!filePath.endsWith("/result.json")) return;
        if (mode !== "sealed") throw Object.assign(new Error("Original sealed result is unavailable"), { code: grpcStatus.NOT_FOUND });
        yield Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 130 }));
      });
      const startProcess = vi.fn();
      const lostAck = new Error("synthetic Control response lost after persistence");
      const stopOrdinaryTaskBackend = vi.fn<AxClient["stopOrdinaryTaskBackend"]>(async (actualRef, birth, operationId) => {
        expect(actualRef).toEqual(ref);
        expect(birth).toEqual(incarnation);
        status.phase = "Terminating";
        status.strictStop = { completed: true,
          identity: { operationId, actorUid: mode === "foreign-receipt" ? randomUUID() : original.actorUid,
            actorTemplateUid: original.templateUid, workerUid: randomUUID(), workerPodUid: randomUUID() },
          templateRef: { atespace: ref.atespace, name: original.templateName, uid: original.templateUid } };
        if (mode === "lost-ack" || mode === "retire-foreign-birth") throw lostAck;
      });
      const input = { ...cleanupInput(f), guest: { stopProcess, readFile, startProcess } as unknown as AxGuestClient,
        client: { getTask: vi.fn<AxClient["getTask"]>().mockResolvedValue(sandbox), observeTaskBackend: vi.fn<AxClient["observeTaskBackend"]>(), stopOrdinaryTaskBackend } };
      if (mode === "sealed") {
        await expect(cleanupTaskAxNativeAgent(input)).resolves.toBe("released");
        expect(stopOrdinaryTaskBackend).not.toHaveBeenCalled();
        await expect(f.store.getTask(f.task.id)).resolves.toMatchObject({ runnerExecution: { phase: "exited", exitCode: 130 } });
      } else if (mode === "legacy" || mode === "wrong-process") {
        await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow("no durable exit receipt");
        expect(stopOrdinaryTaskBackend).not.toHaveBeenCalled();
        expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id, token: writer.token } })).toBe(1);
      } else if (mode === "unsent-intent") {
        const disconnected = new Proxy(first, { get(target, property) {
          if (property === "$transaction") return async (callback: Parameters<PrismaClient["$transaction"]>[0]) => {
            const result = await target.$transaction(callback);
            if (result && typeof result === "object" && "dispatch" in result && result.dispatch) {
              throw new Error("synthetic process disconnect after committing the app intent");
            }
            return result;
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        } });
        await expect(cleanupTaskAxNativeAgent({ ...input, db: disconnected })).rejects.toThrow("after committing the app intent");
        expect(stopOrdinaryTaskBackend).not.toHaveBeenCalled();
        expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id, token: writer.token } })).toBe(1);
        const saved = await f.store.getTask(f.task.id);
        const operationId = (saved?.payload as { axProviderWriterStop: { operationId: string } }).axProviderWriterStop.operationId;
        await expect(cleanupTaskAxNativeAgent({ ...input, db: second, store: new PrismaTaskStore(second) })).resolves.toBe("released");
        expect(stopOrdinaryTaskBackend).toHaveBeenCalledOnce();
        expect(stopOrdinaryTaskBackend).toHaveBeenCalledWith(ref, incarnation, operationId, expect.any(AbortSignal));
        expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id } })).toBe(0);
      } else {
        const ackLost = mode === "lost-ack" || mode === "retire-foreign-birth";
        await expect(cleanupTaskAxNativeAgent(input)).rejects.toThrow(ackLost ? lostAck.message : "matching physical receipt");
        expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id, token: writer.token } })).toBe(1);
        const retry = cleanupTaskAxNativeAgent({ ...input, db: second, store: new PrismaTaskStore(second) });
        if (ackLost) {
          await expect(retry).resolves.toBe("released");
          expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id } })).toBe(0);
          await expect(f.store.getTask(f.task.id)).resolves.toMatchObject({ payload: { axProviderWriterStop: { receipt: status.strictStop } } });
        } else {
          await expect(retry).rejects.toThrow("matching physical receipt");
          expect(await first.axCredentialReservation.count({ where: { taskId: f.task.id, token: writer.token } })).toBe(1);
        }
        expect(stopOrdinaryTaskBackend).toHaveBeenCalledOnce();
        await expect(f.store.getTask(f.task.id)).resolves.toMatchObject({ status: "SUPERSEDED", runnerExecution: { phase: "unconfirmed", execution } });
        if (ackLost) {
          const completedAt = new Date(Date.now() - 5_000);
          await first.task.update({ where: { id: f.task.id }, data: { completedAt } });
          const beforeExpiry = new Date(completedAt.getTime() - 1);
          const cutoff = new Date(completedAt.getTime() + 1);
          const deleteTask = vi.fn<AxClient["deleteTask"]>();
          const stopped = mode === "retire-foreign-birth" ? { ...sandbox,
            metadata: { ...sandbox.metadata, creationTimestamp: { ...incarnation.created, nanos: incarnation.created.nanos + 1 } } } : sandbox;
          const getTask = vi.fn<AxClient["getTask"]>().mockResolvedValueOnce(stopped).mockResolvedValue(undefined);
          const retirement = vi.fn<AxClient["retireStoppedTask"]>().mockResolvedValue({ completed: true, identity: status.strictStop!.identity! });
          const client = { deleteTask, getTask, retireStoppedTask: retirement };
          expect(await claimAxSandboxIdleSuspend(first, f.task.id, cutoff)).toBeUndefined();
          expect(await retireTaskAxSandbox(first, client, f.task.id, beforeExpiry)).toBe(false);
          expect(getTask).not.toHaveBeenCalled();
          if (mode === "retire-foreign-birth") {
            await expect(retireTaskAxSandbox(first, client, f.task.id, cutoff)).rejects.toThrow("different Task or physical stop");
            expect(retirement).not.toHaveBeenCalled();
            await expect(f.store.getTask(f.task.id)).resolves.toMatchObject({ runnerExecution: { phase: "unconfirmed" } });
          } else {
            expect(await retireTaskAxSandbox(first, client, f.task.id, cutoff)).toBe(true);
            expect(retirement).toHaveBeenCalledOnce();
            expect(retirement).toHaveBeenCalledWith(ref, status.strictStop!.identity);
            expect(getTask).toHaveBeenCalledTimes(2);
            const retired = await f.store.getTask(f.task.id);
            expect(retired?.runnerExecution).toBeUndefined();
            expect(retired?.payload).not.toHaveProperty("runnerSandbox");
            expect(retired?.payload).toMatchObject({ axProviderWriterStop: { receipt: status.strictStop } });
          }
          expect(deleteTask).not.toHaveBeenCalled();
        }
      }
      expect(stopProcess).toHaveBeenCalledOnce();
      expect(stopProcess).toHaveBeenCalledWith(ref, "original-process");
      expect(startProcess).not.toHaveBeenCalled();
    });

  it.each(["legacy Guest diagnostics", "current Control observation"] as const)(
    "fences a superseded provider review until AX yields its original exit receipt: %s", async diagnostic => {
    const store = new PrismaTaskStore(first);
    const review = { agent: "claude", project: { id: 1, pathWithNamespace: "test/ax" },
      mergeRequest: { iid: 13, sourceBranch: "feature", targetBranch: "main" },
      payload: { providerResolved: { actual: "copilot", credentialId: "synthetic-provider" } } } as const;
    const original = await store.reserveMergeRequestReviewTask({ ...review, trigger: "MR_ASSIGNED_REVIEW", headSha: "a".repeat(40) });
    expect(original.status).toBe("enqueue");
    const originalId = original.enqueueTaskId!;
    const key = axMergeRequestWriterKey(1, 13);
    const writerClaim = (taskId: string, runOwner: string) => ({ taskId, runOwner, key, mrWriter: true as const,
      attemptId: taskAxAgentExecutionId(taskId, "initial") });
    const oldClaim = writerClaim(originalId, "old-worker");
    const claimTask = (claim: ReturnType<typeof writerClaim>, workerPhase: "PREPARING" | "EXECUTING") => store.claimProcessTask({ ...claim,
      now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase });
    expect(await claimTask(oldClaim, "EXECUTING")).toBeDefined();
    const reservation = (await acquireAxCredentialReservation(first, oldClaim))!;
    const ref = { name: "old-review-sandbox", atespace: "synthetic" };
    const execution: AxExecution = { task: ref, executionId: oldClaim.attemptId, requestHash: "c".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
    await bindAxCredentialExecution(first, { ...oldClaim, token: reservation.token }, execution);
    let checkpoint: RunnerExecutionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", execution, offsets: { stdout: 0, stderr: 0 } };
    for (const phase of ["prepared", "starting", "running", "unconfirmed"] as const) {
      checkpoint = { ...checkpoint, phase, ...(phase === "running" ? { processId: "old-process" } : {}) };
      expect(await store.checkpointRunnerExecution({ ...oldClaim, expectedRevision: checkpoint.revision - 1, checkpoint })).toBeDefined();
      checkpoint = { ...checkpoint, revision: checkpoint.revision + 1 };
    }
    const newer = await store.reserveMergeRequestReviewTask({ ...review, trigger: "MR_UPDATED_REVIEW", headSha: "b".repeat(40), rerunReason: "head_sha_changed" });
    expect(newer).toMatchObject({ status: "enqueue", preemptedTaskId: originalId, task: { status: "PENDING" } });
    const newClaim = writerClaim(newer.enqueueTaskId!, "new-worker");
    expect(await claimTask(newClaim, "PREPARING")).toBeDefined();

    const crashed = `AssignWorker prerequisite not met for Actor: ${ref.atespace}/${ref.name} (got: ACTOR_STATE_CRASHED, want ACTOR_STATE_SUSPENDED or ACTOR_STATE_PAUSED)`;
    const missing = Object.assign(new Error("Process or file not found"), { code: grpcStatus.NOT_FOUND });
    const stopProcess = vi.fn().mockRejectedValue(missing);
    const startProcess = vi.fn();
    const stdout = "recovered synthetic output\n";
    let receipt: { version: number; executionId: string; requestHash: string; exitCode: number } | undefined;
    const readFile = vi.fn(async function* (_ref: unknown, filePath: string) {
      if (filePath.endsWith("/result.json")) {
        if (!receipt) throw missing;
        yield Buffer.from(JSON.stringify(receipt));
      } else if (filePath.endsWith("/stdout.log")) {
        yield Buffer.from(stdout);
      }
    });
    const guest = { stopProcess, startProcess, readFile } as unknown as AxGuestClient;
    const sandbox: AxTask = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
      spec: { image: "synthetic-runner", command: ["sleep", "infinity"] }, status: { phase: "Suspended", actor: ref.name,
        conditions: [{ type: "Ready", status: "False", reason: "TaskSuspended" }] } };
    const getTask = vi.fn<AxClient["getTask"]>().mockResolvedValue(sandbox);
    const observeTaskBackend = vi.fn<AxClient["observeTaskBackend"]>().mockResolvedValue(undefined);
    const cleanup = { taskId: originalId, timeoutMs: 1000, config: loadConfig({}), redactor: createTaskRedactor({ secrets: [] }),
      store: new PrismaTaskStore(second), db: second, guest, client: { getTask, observeTaskBackend } };

    if (diagnostic === "current Control observation") {
      const observation = { actorIdentity: "unknown", actorUid: "11111111-1111-4111-8111-111111111111", actorState: "ACTOR_STATE_CRASHED",
        assignment: "unknown", externalSnapshot: true, localSnapshot: false, snapshotInProgress: false } as const;
      const unavailable = new Error("Synthetic Control observation unavailable");
      observeTaskBackend.mockRejectedValueOnce(unavailable).mockResolvedValueOnce(observation);
      await expect(cleanupTaskAxNativeAgent(cleanup)).rejects.toBe(unavailable);
      await expect(cleanupTaskAxNativeAgent(cleanup)).rejects.toThrow("AX Control observed a crashed Actor");
      expect(observeTaskBackend).toHaveBeenLastCalledWith(sandbox, expect.any(AbortSignal));
      expect(stopProcess).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
      expect(startProcess).not.toHaveBeenCalled();
      expect(await first.axCredentialReservation.findUnique({ where: { key } })).toMatchObject({ taskId: originalId, token: reservation.token });
      await expect(store.getTask(originalId)).resolves.toMatchObject({ status: "SUPERSEDED", runnerExecution: { phase: "unconfirmed", execution } });
      observeTaskBackend.mockResolvedValue({ ...observation, actorState: "ACTOR_STATE_SUSPENDED" });
    } else {
      stopProcess.mockRejectedValueOnce(Object.assign(new Error(crashed), { code: grpcStatus.UNAVAILABLE, details: crashed }));
      await expect(cleanupTaskAxNativeAgent(cleanup)).rejects.toThrow("Guest router reports a crashed Actor");
    }
    expect(getTask).toHaveBeenCalledWith(ref, expect.any(AbortSignal));
    await expect(cleanupTaskAxNativeAgent(cleanup)).rejects.toBe(missing);
    receipt = { version: 1, executionId: execution.executionId, requestHash: "d".repeat(64), exitCode: 130 };
    await expect(cleanupTaskAxNativeAgent(cleanup)).rejects.toThrow("Invalid AX execution result identity");
    expect(await first.axCredentialReservation.findUnique({ where: { key } })).toMatchObject({ taskId: originalId, token: reservation.token });
    await expect(store.getTask(originalId)).resolves.toMatchObject({ status: "SUPERSEDED", runnerExecution: { phase: "unconfirmed" } });
    expect(await acquireAxCredentialReservation(first, newClaim)).toBeUndefined();

    receipt = { ...receipt, requestHash: execution.requestHash };
    await expect(cleanupTaskAxNativeAgent(cleanup)).resolves.toBe("released");
    expect(stopProcess).toHaveBeenLastCalledWith(ref, "old-process");
    expect(startProcess).not.toHaveBeenCalled();
    await expect(store.getTask(originalId)).resolves.toMatchObject({ status: "SUPERSEDED",
      runnerExecution: { phase: "exited", exitCode: 130, execution, offsets: { stdout: Buffer.byteLength(stdout), stderr: 0 } } });
    await expect(store.getLogs(originalId)).resolves.toEqual([expect.objectContaining({ stream: "stdout", message: stdout })]);
    await expect(acquireAxCredentialReservation(first, newClaim)).resolves.toMatchObject({ taskId: newClaim.taskId });
  });

  it("leaves a cancelled native task without rows exactly as before: nothing to do", async () => {
    const f = await claimed("native-no-rows", 14);
    await exit(f);
    await cancelledAfterExit(f, { actual: "default", nativeMethod: "oauth" });

    expect(await cleanupTaskAxNativeAgent(cleanupInput(f))).toBe("no-reservation");
    expect((await first.task.findUnique({ where: { id: f.task.id } }))!.runOwner).toBeNull();
  });

  it("retains a deleted Task's MR writer and rejects a foreign MR key", async () => {
    const a = await claimed("orphan-writer", 7);
    const b = await claimed("other-writer", 7);
    const key = axMergeRequestWriterKey(1, 7);
    await expect(acquireAxCredentialReservation(first, { ...a.input, key: axMergeRequestWriterKey(1, 8), mrWriter: true })).rejects.toThrow("Task MR");
    await acquireAxCredentialReservation(first, { ...a.input, key, mrWriter: true });
    await first.task.delete({ where: { id: a.task.id } });
    expect(await acquireAxCredentialReservation(second, { ...b.input, key, mrWriter: true })).toBeUndefined();
    expect(await first.axCredentialReservation.count()).toBe(1);
  });

  it("grants one contender across clients and never frees an expired, cancelled or deleted Task", async () => {
    const a = await claimed("a");
    const b = await claimed("b");
    const grants = await Promise.all([acquireAxCredentialReservation(first, a.input), acquireAxCredentialReservation(second, b.input)]);
    expect(grants.filter(Boolean)).toHaveLength(1);
    const winner = grants[0] ? a : b;
    const loser = grants[0] ? b : a;
    const original = grants.find(Boolean)!;
    expect(await acquireAxCredentialReservation(second, winner.input)).toEqual(original);
    await first.task.update({ where: { id: winner.task.id }, data: { runClaimUntil: new Date(Date.now() - 1_000), status: "CANCELLED" } });
    expect(await acquireAxCredentialReservation(second, loser.input)).toBeUndefined();
    await first.task.delete({ where: { id: winner.task.id } });
    expect(await acquireAxCredentialReservation(second, loser.input)).toBeUndefined();
    expect(await second.axCredentialReservation.findUnique({ where: { key: winner.input.key } })).toMatchObject({ token: original.token, taskId: winner.task.id });
  });

  it("leases a finished source for a history read against idle suspend, retirement and terminal cleanup (2.3-6b-1)", async () => {
    const f = await claimed("source-read");
    const ref = { name: `ci-agent-${createHash("sha256").update(f.task.id).digest("hex").slice(0, 40)}`, atespace: "ci-agent" };
    const payload = { runnerSandbox: { version: 1, backend: "ax", ...ref, image: "runner:test" } };
    await f.store.updateTask(f.task.id, { payload });
    await exit(f, { task: ref, executionId: "agent-1", requestHash: "a".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" });
    // CANCELLED so terminal cleanup would also be eligible once the claim expires.
    const baseline = { status: "CANCELLED" as const, reportStatus: "REPORTED" as const, completedAt: new Date(0).toISOString(),
      runOwner: "previous-owner", runClaimUntil: new Date(Date.now() - 60_000).toISOString(), statusNoteId: undefined, statusNoteState: undefined, payload };
    await f.store.updateTask(f.task.id, baseline);
    const saved = (await f.store.getTask(f.task.id))!.runnerExecution!;
    // Not finished, no sandbox, or no exited execution: not leased, nothing changed.
    for (const patch of [{ status: "RUNNING" as const }, { payload: {} }]) {
      await f.store.updateTask(f.task.id, patch);
      expect(await claimAxSourceSandboxRead(first, f.task.id)).toEqual({ kind: "ineligible" });
      await f.store.updateTask(f.task.id, baseline);
    }
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: { ...saved, phase: "running", exitCode: null } as never } });
    expect(await claimAxSourceSandboxRead(first, f.task.id)).toEqual({ kind: "ineligible" });
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: saved as never } });
    expect(await claimAxSourceSandboxRead(first, "missing-task")).toEqual({ kind: "ineligible" });
    // A live claim (here another owner's) makes the source busy.
    await f.store.updateTask(f.task.id, { runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
    expect(await claimAxSourceSandboxRead(first, f.task.id)).toEqual({ kind: "busy" });
    await f.store.updateTask(f.task.id, baseline);
    // Unlike idle suspend, a reservation row does not stop a read.
    await first.axCredentialReservation.create({ data: { key: f.input.key, taskId: f.task.id, attemptId: "agent-1" } });
    const before = await first.task.findUnique({ where: { id: f.task.id } });
    // One lease across two clients.
    const grants = await Promise.all([claimAxSourceSandboxRead(first, f.task.id), claimAxSourceSandboxRead(second, f.task.id)]);
    expect(grants.map(grant => grant.kind).sort()).toEqual(["busy", "leased"]);
    const leased = grants.find(grant => grant.kind === "leased")!;
    if (leased.kind !== "leased") throw new Error("expected a lease");
    const lease = leased.lease;
    expect(lease.task.runOwner).toMatch(/^ax-history-read-/);
    // While it is live, idle suspend, retirement and terminal cleanup all skip the row.
    await first.axCredentialReservation.delete({ where: { key: f.input.key } });
    expect(await claimAxSandboxIdleSuspend(first, f.task.id, new Date(Date.now() - 1000))).toBeUndefined();
    expect(await claimAxSandboxRetirement(first, f.task.id, new Date(Date.now() - 1000))).toBeUndefined();
    expect(await claimAxTerminalCleanup(first, f.task.id)).toBeUndefined();
    expect((await f.store.getTask(f.task.id))!.runOwner).toBe(lease.task.runOwner);
    // Renewed while live; suspendable only while nothing uses the sandbox.
    expect(await renewAxSourceSandboxRead(second, lease)).toBe(true);
    expect(await axSourceSandboxSuspendable(first, lease)).toBe(true);
    await first.axCredentialReservation.create({ data: { key: f.input.key, taskId: f.task.id, attemptId: "agent-1" } });
    expect(await axSourceSandboxSuspendable(first, lease)).toBe(false);
    await first.axCredentialReservation.delete({ where: { key: f.input.key } });
    await f.store.createSession(f.task.id, "codex", "source-read-session", new Date(0).toISOString());
    expect(await axSourceSandboxSuspendable(first, lease)).toBe(false);
    await f.store.closeSession(f.task.id);
    // Released: the replaced claim comes back exactly; a second release and a late renewal change nothing.
    expect(await releaseAxSourceSandboxRead(first, lease)).toBe(true);
    const after = await first.task.findUnique({ where: { id: f.task.id } });
    expect({ runOwner: after!.runOwner, runClaimUntil: after!.runClaimUntil }).toEqual({ runOwner: before!.runOwner, runClaimUntil: before!.runClaimUntil });
    expect(await releaseAxSourceSandboxRead(first, lease)).toBe(false);
    expect(await renewAxSourceSandboxRead(first, lease)).toBe(false);
    expect(await axSourceSandboxSuspendable(first, lease)).toBe(false);
    // A lapsed lease is neither renewed nor taken as suspendable, and others may claim the row again.
    const again = await claimAxSourceSandboxRead(first, f.task.id);
    if (again.kind !== "leased") throw new Error("expected a lease");
    await first.task.update({ where: { id: f.task.id }, data: { runClaimUntil: new Date(Date.now() - 1000) } });
    expect(await renewAxSourceSandboxRead(first, again.lease)).toBe(false);
    expect(await axSourceSandboxSuspendable(first, again.lease)).toBe(false);
    expect(await claimAxSandboxRetirement(first, f.task.id, new Date(Date.now() - 1000))).toBeDefined();
  });

  it("guards sandbox retirement and grants only one competing database owner", async () => {
    const f = await claimed("sandbox-retirement");
    const ref = { name: `ci-agent-${createHash("sha256").update(f.task.id).digest("hex").slice(0, 40)}`, atespace: "ci-agent" };
    const payload = { runnerSandbox: { version: 1, backend: "ax", ...ref, image: "runner:test" } };
    await f.store.updateTask(f.task.id, { payload });
    await exit(f, { task: ref, executionId: "agent-1", requestHash: "a".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" });
    const baseline = { status: "COMPLETED" as const, reportStatus: "REPORTED" as const, completedAt: new Date(0).toISOString(),
      runOwner: undefined, runClaimUntil: undefined, statusNoteId: undefined, statusNoteState: undefined, payload };
    await f.store.updateTask(f.task.id, baseline);
    const cutoff = new Date(Date.now() - 1000);
    const claim = (db = first) => claimAxSandboxRetirement(db, f.task.id, cutoff);
    for (const patch of [
      { status: "RUNNING" as const }, { payload: {} }, { completedAt: cutoff.toISOString() }, { completedAt: new Date().toISOString() },
      { runOwner: "live-owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString() },
      { reportStatus: "PENDING" as const }, { reportStatus: "SENDING" as const },
      { reportStatus: "RETRY_SCHEDULED" as const }, { reportStatus: undefined, statusNoteId: "note" },
      { reportStatus: undefined, statusNoteState: "CREATING" as const },
    ]) {
      await f.store.updateTask(f.task.id, patch);
      expect(await claim()).toBeUndefined();
      await f.store.updateTask(f.task.id, baseline);
    }
    await f.store.createSession(f.task.id, "codex", "retirement-test", new Date(0).toISOString());
    expect(await claim()).toBeUndefined(); // Even expired OPEN sessions must close first.
    await f.store.closeSession(f.task.id);
    await first.axCredentialReservation.create({ data: { key: f.input.key, taskId: f.task.id, attemptId: "agent-1" } });
    expect(await claim()).toBeUndefined();
    await first.axCredentialReservation.delete({ where: { key: f.input.key } });
    const saved = (await f.store.getTask(f.task.id))!.runnerExecution!;
    for (const phase of ["starting", "running", "unconfirmed"] as const) {
      await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: { ...saved, phase, exitCode: null } as never } });
      expect(await claim()).toBeUndefined();
    }
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: { ...saved,
      execution: { ...saved.execution, task: { ...ref, name: "wrong-route" } } } } });
    await expect(claim()).rejects.toThrow("differs from execution route");
    expect((await f.store.getTask(f.task.id))?.runOwner).toBeUndefined();
    await first.task.update({ where: { id: f.task.id }, data: { runnerExecutionJson: saved as never } });
    const grants = await Promise.all([claim(first), claim(second)]);
    expect(grants.filter(Boolean)).toHaveLength(1);
    expect(grants.find(Boolean)?.runOwner).toMatch(/^ax-retirement-/);
    expect(await claim(second)).toBeUndefined();
    const otherStore = new PrismaTaskStore(second);
    await expect(otherStore.createSession(f.task.id, "codex", "during-retirement", new Date().toISOString())).rejects.toThrow("沙箱正在回收");
    expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
    await first.task.update({ where: { id: f.task.id }, data: { runClaimUntil: new Date(0) } });
    await expect(otherStore.createSession(f.task.id, "codex", "expired-retirement", new Date().toISOString())).rejects.toThrow("沙箱正在回收");
    const replacement = await claim(second);
    expect(replacement?.runOwner).toBeDefined();
    expect(replacement?.runOwner).not.toBe(grants.find(Boolean)?.runOwner);
    await expect(claimAxSandboxRetirement(first, f.task.id, new Date(Date.now() + 60_000))).rejects.toThrow("cutoff");
    await f.store.updateTask(f.task.id, baseline);
    const concurrent = await Promise.allSettled([claim(first), otherStore.createSession(f.task.id, "codex", "racing-session", new Date().toISOString())]);
    const retirement = concurrent[0]!;
    const session = concurrent[1]!;
    expect(retirement.status).toBe("fulfilled");
    if (retirement.status === "fulfilled" && retirement.value) {
      expect(session.status).toBe("rejected");
      expect((await f.store.getSession(f.task.id))?.status).toBe("CLOSED");
    } else {
      expect(session.status).toBe("fulfilled");
      expect((await f.store.getSession(f.task.id))?.status).toBe("OPEN");
      expect(await claim()).toBeUndefined();
    }

  });

  it("keeps terminal credential cleanup distinct from sandbox retirement permission", async () => {
    const f = await claimed("retirement-boundary");
    await exit(f);
    await f.store.updateTask(f.task.id, { status: "COMPLETED", reportStatus: "REPORTED",
      completedAt: new Date(0).toISOString(), runOwner: undefined, runClaimUntil: undefined });
    // A fully completed task is not eligible for the cancellation-only claim.
    expect(await claimAxTerminalCleanup(second, f.task.id)).toBeUndefined();
    const session = await f.store.createSession(f.task.id, "codex", "retirement-boundary-token",
      new Date(Date.now() + 60_000).toISOString());
    await f.store.updateTask(f.task.id, { status: "CANCELLED", reportStatus: "RETRY_SCHEDULED",
      completedAt: new Date().toISOString(), nextReportAt: new Date(Date.now() + 60_000).toISOString() });
    // Conversely this claim grants credential cleanup even with live session,
    // pending reporting, and no elapsed retention window. It cannot authorize DeleteTask.
    expect(await claimAxTerminalCleanup(second, f.task.id)).toMatchObject({ status: "CANCELLED" });
    expect(await f.store.getSession(f.task.id)).toMatchObject({ id: session.id, status: "OPEN" });
    expect(await f.store.getTask(f.task.id)).toMatchObject({ reportStatus: "RETRY_SCHEDULED" });
  });

  it("grants terminal cleanup for a FAILED task and renews it, but never for a RUNNING one (D-72 MR-2)", async () => {
    const f = await claimed("failed-cleanup");
    await exit(f);
    // RUNNING with its claim released (as a retained run leaves it): not a terminal status, so never cleaned.
    await f.store.updateTask(f.task.id, { runOwner: undefined, runClaimUntil: undefined });
    expect(await claimAxTerminalCleanup(second, f.task.id)).toBeUndefined();
    await f.store.updateTask(f.task.id, { status: "FAILED", completedAt: new Date().toISOString(), runOwner: undefined, runClaimUntil: undefined });
    const cleanup = await claimAxTerminalCleanup(second, f.task.id);
    expect(cleanup).toMatchObject({ status: "FAILED" });
    expect(cleanup!.runOwner).toMatch(/^ax-cleanup-/);
    expect(await renewAxTerminalCleanup(second, { taskId: f.task.id, cleanupStatus: "FAILED", runOwner: cleanup!.runOwner! })).toBe(true);
    // A second contender gets nothing while that lease is live.
    expect(await claimAxTerminalCleanup(first, f.task.id)).toBeUndefined();
  });

  it("lists for terminal cleanup the tasks with a business row, not those with only Session or manual rows (D-72 MR-2)", async () => {
    const business = await claimed("list-business"), session = await claimed("list-session"), manual = await claimed("list-manual");
    const both = await claimed("list-both");
    const sessionAttempt = (stage: "workspace" | "agent", userId: number) => axSessionExecutionId(randomUUID(), userId, stage);
    const key = () => createHash("sha256").update(randomUUID()).digest("hex");
    await first.axCredentialReservation.createMany({ data: [
      { key: key(), taskId: business.task.id, attemptId: taskAxAgentExecutionId(business.task.id, "initial") },
      // A Session opened on the finished task: both of its stages, named by the Session code itself.
      { key: key(), taskId: session.task.id, attemptId: sessionAttempt("agent", 7) },
      { key: key(), taskId: session.task.id, attemptId: sessionAttempt("workspace", 7) },
      { key: key(), taskId: manual.task.id, attemptId: "manual" },
      { key: key(), taskId: both.task.id, attemptId: taskAxAgentExecutionId(both.task.id, "initial") },
      { key: key(), taskId: both.task.id, attemptId: sessionAttempt("agent", 8) },
    ] });

    const ours = new Set([business.task.id, session.task.id, manual.task.id, both.task.id]);
    const listed = (await listAxTerminalCleanupTaskIds(second)).filter((taskId) => ours.has(taskId));

    expect(listed.sort()).toEqual([business.task.id, both.task.id].sort());
  });

  // the !650 / !652 sandbox leak, docs/development/ax-runtime.md: an automatic review superseded while its workspace preparation ran. Its sandbox and
  // a `ws-…` execution are on record; a preparation takes no reservation row.
  async function endedDuringStage(owner: string, input: { stage?: string; last: "none" | "prepared" | "starting" | "running" | "exited";
    status?: "SUPERSEDED" | "CANCELLED" | "FAILED" | "RUNNING"; completedAt?: Date }) {
    const f = await claimed(owner);
    const ref = { name: `ci-agent-${createHash("sha256").update(f.task.id).digest("hex").slice(0, 40)}`, atespace: "ci-agent" };
    await f.store.updateTask(f.task.id, { payload: { ...(f.task.payload as object), runnerSandbox: { version: 1, backend: "ax", ...ref, image: "runner:test" } } });
    const execution = { task: ref, executionId: input.stage ?? `ws-${"0".repeat(24)}-${"d".repeat(64)}`, requestHash: "a".repeat(64),
      requestPath: "/workspace/input/request.json", directory: "/workspace/execution" };
    let revision = -1;
    for (const phase of (["prepared", "starting", "running", "exited"] as const).slice(0, ["prepared", "starting", "running", "exited"].indexOf(input.last) + 1)) {
      expect(await f.store.checkpointRunnerExecution({ ...f.input, expectedRevision: revision, checkpoint: { backend: "ax", revision: ++revision, phase, execution,
        offsets: { stdout: 0, stderr: 0 }, ...(phase === "running" || phase === "exited" ? { processId: "process-1" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) } })).toBeDefined();
    }
    if (input.status !== "RUNNING") {
      await f.store.updateTask(f.task.id, { status: input.status ?? "SUPERSEDED", completedAt: (input.completedAt ?? new Date(Date.now() - 5 * 60_000)).toISOString(),
        reportStatus: "REPORTED", statusNoteId: undefined, statusNoteState: undefined });
      // Superseding clears the run claim (head-change.ts interruptOldHeadTasks).
      await first.task.update({ where: { id: f.task.id }, data: { runOwner: null, runClaimUntil: null } });
    }
    return { ...f, ref };
  }

  it("lists for terminal cleanup a finished task whose workspace stage never exited, though it holds no row (the !650 / !652 sandbox leak, docs/development/ax-runtime.md)", async () => {
    const leaked = await endedDuringStage("stage-running", { last: "running" });
    const starting = await endedDuringStage("stage-starting", { last: "starting" });
    const exited = await endedDuringStage("stage-exited", { last: "exited" });
    const prepared = await endedDuringStage("stage-prepared", { last: "prepared" });
    const agent = await endedDuringStage("stage-agent", { last: "running", stage: taskAxAgentExecutionId(randomUUID(), "initial") });
    const live = await endedDuringStage("stage-live", { last: "running", status: "RUNNING" });

    const ours = new Set([leaked, starting, exited, prepared, agent, live].map((f) => f.task.id));
    const listed = (await listAxTerminalCleanupTaskIds(second)).filter((taskId) => ours.has(taskId));

    expect(listed.sort()).toEqual([leaked.task.id, starting.task.id].sort());
  });

  it("retries a failed token revocation on another replica after the writerless provider execution stops", async () => {
    const executionId = taskAxAgentExecutionId(randomUUID(), "initial");
    const f = await endedDuringStage("token-cleanup-executing", { last: "running", stage: executionId, status: "FAILED" });
    const saved = (await f.store.getTask(f.task.id))!;
    const provider = { actual: "copilot", credentialId: "test-provider" };
    await f.store.updateTask(f.task.id, { payload: { ...(saved.payload as object), providerResolved: provider } });
    const tokens = createProxyTaskTokenService(f.store);
    const issued = await tokens.issue({ taskId: f.task.id, credentialId: provider.credentialId });
    const sessionExpiresAt = new Date(Date.now() + 60_000).toISOString();
    const session = await f.store.createSession(f.task.id, "codex", undefined, sessionExpiresAt);
    await f.store.bindSessionUser(f.task.id, 7, "alice");
    const sessionToken = await tokens.issue({
      taskId: f.task.id, credentialId: provider.credentialId,
      session: { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: sessionExpiresAt },
    });
    const stopProcess = vi.fn(async () => ({ state: "PROCESS_STATE_EXITED", exitCode: 130 }));
    const guest = {
      stopProcess,
      readFile: async function* (_ref: unknown, filePath: string) {
        if (filePath.endsWith("/result.json")) yield Buffer.from(JSON.stringify({
          version: 1, executionId, requestHash: "a".repeat(64), exitCode: 130,
        }));
      },
    } as unknown as AxGuestClient;
    const cleanup = { taskId: f.task.id, timeoutMs: 1000, config: loadConfig({}), guest, redactor: createTaskRedactor({ secrets: [] }) };
    vi.spyOn(f.store, "revokeProxyTaskTokens").mockRejectedValueOnce(new Error("synthetic database timeout"));
    await expect(cleanupTaskAxNativeAgent({ ...cleanup, store: f.store, db: first })).resolves.toBe("released");
    expect(stopProcess).toHaveBeenCalledOnce();
    await expect(f.store.getTask(f.task.id)).resolves.toMatchObject({ runnerExecution: { phase: "exited" } });
    await expect(tokens.resolve(issued.token)).resolves.toMatchObject({ taskId: f.task.id });

    const replicaStore = new PrismaTaskStore(second);
    expect(await listAxTerminalCleanupTaskIds(second)).toContain(f.task.id);
    await expect(cleanupTaskAxNativeAgent({ ...cleanup, store: replicaStore, db: second })).resolves.toBe("no-reservation");
    await expect(tokens.resolve(issued.token)).resolves.toBeUndefined();
    await expect(tokens.resolve(sessionToken.token)).resolves.toMatchObject({ sessionId: session.id });
    expect(await listAxTerminalCleanupTaskIds(second)).not.toContain(f.task.id);
    expect(stopProcess).toHaveBeenCalledOnce();
  });

  it("idle-suspends a sandbox whose execution exited at a later cleanup, however long ago its task ended, and skips the rest (the !650 / !652 sandbox leak, docs/development/ax-runtime.md)", async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    const old = await endedDuringStage("suspend-old", { last: "exited", completedAt: twoDaysAgo });
    const stillRunning = await endedDuringStage("suspend-running", { last: "running", completedAt: new Date(twoDaysAgo.getTime() + 1000) });
    // Newer and refused by the claim (a reservation row): it must not use up the single claim of this sweep.
    const held = await endedDuringStage("suspend-held", { last: "exited", completedAt: new Date(Date.now() - 60 * 60_000) });
    await first.axCredentialReservation.create({ data: { key: createHash("sha256").update(randomUUID()).digest("hex"), taskId: held.task.id, attemptId: "agent-1" } });
    const phases = new Map<string, string>([old, stillRunning, held].map((f) => [f.ref.name, "Running"]));
    const client = {
      getTask: vi.fn(async (ref: { name: string }) => ({ status: { phase: phases.get(ref.name) } })),
      suspendTask: vi.fn(async (ref: { name: string }) => { phases.set(ref.name, "Suspended"); return { status: { phase: "Suspended" } }; }),
      deleteTask: vi.fn(),
    } as unknown as Pick<AxClient, "getTask" | "suspendTask" | "deleteTask">;
    const settled = new Set<string>();
    const sweep = () => suspendIdleAxTaskSandboxes(first as never, client, { completedBefore: new Date(Date.now() - 60_000),
      routeOnlySettledBefore: new Date(Date.now() - 30 * 60_000), max: 1, settled, suspendTimeoutMs: 1000 });

    expect(await sweep()).toBe(1);
    expect(vi.mocked(client.suspendTask).mock.calls.map(([ref]) => ref.name)).toEqual([old.ref.name]);
    expect(vi.mocked(client.getTask).mock.calls.map(([ref]) => ref.name)).toEqual([old.ref.name]);

    // The terminal cleanup has now stopped the running stage and written it exited: the next sweep suspends it.
    const saved = (await first.task.findUnique({ where: { id: stillRunning.task.id } }))!.runnerExecutionJson as Record<string, unknown>;
    await first.task.update({ where: { id: stillRunning.task.id }, data: { runnerExecutionJson: { ...saved, revision: (saved.revision as number) + 1, phase: "exited", exitCode: 143 } as never } });
    expect(await sweep()).toBe(1);
    expect(vi.mocked(client.suspendTask).mock.calls.map(([ref]) => ref.name)).toEqual([old.ref.name, stillRunning.ref.name]);
    expect(phases.get(held.ref.name)).toBe("Running");
  });

  // The A case of the same leak: the task ended after its sandbox was bound and before any execution (only `runnerSandbox`).
  it("idle-suspends and retires a route-only task, rereading it inside the late-resume window without using up the sweep", async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    const routeOnly = await endedDuringStage("route-only", { last: "none", completedAt: new Date(Date.now() - 5 * 60_000) });
    // Failed at the retention limit (D-72 MR-3) with only its route: the same condition, long past the window.
    const failedRouteOnly = await endedDuringStage("route-only-failed", { last: "none", status: "FAILED", completedAt: new Date(twoDaysAgo.getTime() + 1000) });
    const held = await endedDuringStage("route-only-held", { last: "none", completedAt: new Date(Date.now() - 10 * 60_000) });
    await first.axCredentialReservation.create({ data: { key: createHash("sha256").update(randomUUID()).digest("hex"), taskId: held.task.id, attemptId: "agent-1" } });
    const controlled = await endedDuringStage("route-only-controlled", { last: "none", completedAt: new Date(Date.now() - 15 * 60_000) });
    await first.task.update({ where: { id: controlled.task.id }, data: { payloadJson: {
      ...((await first.task.findUnique({ where: { id: controlled.task.id } }))!.payloadJson as object), runnerControlledBackend: { version: 1 } } } });
    const older = await endedDuringStage("route-only-older", { last: "exited", completedAt: twoDaysAgo });
    expect((await first.task.findUnique({ where: { id: routeOnly.task.id } }))!.runnerExecutionJson).toBeNull();
    const phases = new Map<string, string>([routeOnly, failedRouteOnly, held, controlled, older].map((f) => [f.ref.name, "Running"]));
    const client = {
      getTask: vi.fn(async (ref: { name: string }) => ({ status: { phase: phases.get(ref.name) } })),
      suspendTask: vi.fn(async (ref: { name: string }) => { phases.set(ref.name, "Suspended"); return { status: { phase: "Suspended" } }; }),
      deleteTask: vi.fn(),
    } as unknown as Pick<AxClient, "getTask" | "suspendTask" | "deleteTask">;
    const settled = new Set<string>();
    const sweep = () => suspendIdleAxTaskSandboxes(first as never, client, { completedBefore: new Date(Date.now() - 60_000),
      routeOnlySettledBefore: new Date(Date.now() - 30 * 60_000), max: 1, settled, suspendTimeoutMs: 1000 });
    const suspendedNames = () => vi.mocked(client.suspendTask).mock.calls.map(([ref]) => ref.name);

    // Newest first: the route-only task takes the sweep's one claim; the held and controlled ones are refused by the claim.
    expect(await sweep()).toBe(1);
    expect(suspendedNames()).toEqual([routeOnly.ref.name]);
    expect(settled.has(routeOnly.task.id)).toBe(false);
    // Read again (still inside the window): found Suspended, it does not count, so the older tasks are reached.
    expect(await sweep()).toBe(1);
    expect(await sweep()).toBe(1);
    expect(suspendedNames()).toEqual([routeOnly.ref.name, failedRouteOnly.ref.name, older.ref.name]);
    expect(settled.has(failedRouteOnly.task.id)).toBe(true);
    // A late ResumeTask completed on AX: the route-only sandbox is Running again and suspended again.
    phases.set(routeOnly.ref.name, "Running");
    expect(await sweep()).toBe(1);
    expect(suspendedNames().at(-1)).toBe(routeOnly.ref.name);
    expect(phases.get(held.ref.name)).toBe("Running");
    expect(phases.get(controlled.ref.name)).toBe("Running");

    // Retirement takes the route-only task too, never the controlled one.
    expect(await claimAxSandboxRetirement(first, routeOnly.task.id, new Date(Date.now() - 1000))).toBeDefined();
    expect(await claimAxSandboxRetirement(first, controlled.task.id, new Date(Date.now() - 1000))).toBeUndefined();
  });

  it("releases only an unbound preparation under its exact live owner", async () => {
    const f = await claimed("prepare");
    const row = (await acquireAxCredentialReservation(first, f.input))!;
    const input = { ...f.input, token: row.token };
    await expect(releaseAxUnstartedCredentialReservation(second, { ...input, token: "wrong" })).rejects.toThrow("ownership changed");
    await first.task.update({ where: { id: f.task.id }, data: { runOwner: "replacement" } });
    await expect(releaseAxUnstartedCredentialReservation(first, input)).rejects.toThrow("live Task claim");
    await releaseAxUnstartedCredentialReservation(second, { ...input, runOwner: "replacement" });
    expect(await first.axCredentialReservation.findUnique({ where: { key: input.key } })).toBeNull();
    const g = await claimed("bound");
    const bound = { ...g.input, token: (await acquireAxCredentialReservation(first, g.input))!.token };
    await bindAxCredentialExecution(first, bound, await exit(g));
    await expect(releaseAxUnstartedCredentialReservation(second, bound)).rejects.toThrow("already has execution");
    expect(await first.axCredentialReservation.findUnique({ where: { key: bound.key } })).not.toBeNull();
  });

  it("requires the exact exited execution and completed write, fences stale owners and prevents write replay", async () => {
    const f = await claimed("worker");
    const row = (await acquireAxCredentialReservation(first, f.input))!;
    const input = { ...f.input, token: row.token };
    let writes = 0;
    await expect(writeAxReservedCredential(first, input, async () => { writes++; })).rejects.toThrow("confirmed execution exit");
    await expect(writeAxReservedCredential(second, { ...input, token: "foreign" }, async () => { writes++; })).rejects.toThrow("ownership changed");
    const execution = await exit(f);
    await bindAxCredentialExecution(first, input, execution);
    await bindAxCredentialExecution(second, input, execution);
    await expect(bindAxCredentialExecution(second, input, { ...execution, requestHash: "b".repeat(64) })).rejects.toThrow("another execution");
    await expect(releaseAxCredentialReservation(first, input)).rejects.toThrow("has not completed");
    expect(await writeAxReservedCredential(first, input, async () => { writes++; })).toBe("written");
    expect(await writeAxReservedCredential(second, input, async () => { writes++; })).toBe("already-completed");
    expect(writes).toBe(1);
    await first.task.update({ where: { id: f.task.id }, data: { runOwner: "new-worker" } });
    await expect(releaseAxCredentialReservation(first, input)).rejects.toThrow("live Task claim");
    await releaseAxCredentialReservation(second, { ...input, runOwner: "new-worker" });
    expect(await first.axCredentialReservation.findUnique({ where: { key: input.key } })).toBeNull();
  });

  it("retains an uncertain write and permits only its original operation to record completion after claim loss", async () => {
    const f = await claimed("worker");
    const row = (await acquireAxCredentialReservation(first, f.input))!;
    const input = { ...f.input, token: row.token };
    await bindAxCredentialExecution(first, input, await exit(f));
    let ready!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const writing = writeAxReservedCredential(first, input, async () => { ready(); await gate; });
    await entered;
    try {
      await first.task.update({ where: { id: f.task.id }, data: { runOwner: "new-worker" } });
      const replacement = { ...input, runOwner: "new-worker" };
      await expect(writeAxReservedCredential(second, replacement, async () => {})).rejects.toThrow("unconfirmed");
      await expect(releaseAxCredentialReservation(second, replacement)).rejects.toThrow("has not completed");
      finish();
      expect(await writing).toBe("written");
      await releaseAxCredentialReservation(second, replacement);
    } finally { finish(); await writing; }
    const other = await claimed("other");
    const another = (await acquireAxCredentialReservation(first, other.input))!;
    const anotherInput = { ...other.input, token: another.token };
    await bindAxCredentialExecution(first, anotherInput, await exit(other));
    await expect(writeAxReservedCredential(first, anotherInput, async () => { throw new Error("disk failure"); })).rejects.toThrow("disk failure");
    await expect(writeAxReservedCredential(second, anotherInput, async () => {})).rejects.toThrow("unconfirmed");
    await expect(withAxManualCredentialWrite(second, anotherInput.key, async () => {})).rejects.toThrow("凭证正在使用");
  });

  // D-72 MR-6: a writeback refused before any byte was written leaves nothing unconfirmed, so its operation mark is cleared
  // (only for this exact operation) and the next write, a discarding one, settles the reservation for release.
  it("clears only a refused write's operation mark so the reservation can be discarded and released", async () => {
    const f = await claimed("worker");
    const row = (await acquireAxCredentialReservation(first, f.input))!;
    const input = { ...f.input, token: row.token };
    await bindAxCredentialExecution(first, input, await exit(f));
    await expect(writeAxReservedCredential(first, input, async () => {
      throw new AxCredentialWritebackRefusedError("changed", "AX source credential changed before writeback; refresh must not overwrite it");
    })).rejects.toBeInstanceOf(AxCredentialWritebackRefusedError);
    expect(await first.axCredentialReservation.findUnique({ where: { key: input.key } }))
      .toMatchObject({ syncOperationToken: null, syncComplete: false });
    await expect(releaseAxCredentialReservation(second, input)).rejects.toThrow("has not completed");
    let writes = 0;
    expect(await writeAxReservedCredential(second, input, async () => { writes++; })).toBe("written");
    expect(writes).toBe(1);
    await releaseAxCredentialReservation(second, input);
    expect(await first.axCredentialReservation.findUnique({ where: { key: input.key } })).toBeNull();
  });

  it("does not clear a refused write's mark once another operation replaced it", async () => {
    const f = await claimed("worker");
    const row = (await acquireAxCredentialReservation(first, f.input))!;
    const input = { ...f.input, token: row.token };
    await bindAxCredentialExecution(first, input, await exit(f));
    await expect(writeAxReservedCredential(first, input, async () => {
      // Another operation's mark (an unconfirmed writer) lands while this one is still running.
      await second.axCredentialReservation.update({ where: { key: input.key }, data: { syncOperationToken: "another-operation" } });
      throw new AxCredentialWritebackRefusedError("disabled", "AX credential writeback source is no longer an active native credential");
    })).rejects.toBeInstanceOf(AxCredentialWritebackRefusedError);
    expect(await first.axCredentialReservation.findUnique({ where: { key: input.key } })).toMatchObject({ syncOperationToken: "another-operation" });
    await expect(writeAxReservedCredential(second, input, async () => {})).rejects.toThrow("unconfirmed");
  });

  it("shares exclusion with manual writers and releases failed manual writes", async () => {
    const f = await claimed("worker");
    let ready!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const writing = withAxManualCredentialWrite(first, f.input.key, async () => { ready(); await gate; return 42; });
    await entered;
    try {
      expect(await acquireAxCredentialReservation(second, f.input)).toBeUndefined();
      finish();
      expect(await writing).toBe(42);
      expect(await acquireAxCredentialReservation(second, f.input)).toBeDefined();
    } finally { finish(); await writing; }
    const key = axNativeCredentialKey("claude");
    await expect(withAxManualCredentialWrite(first, key, async () => { throw new Error("unknown write"); })).rejects.toThrow("unknown write");
    // A failed local write has no writer left: the same key is writable again.
    await expect(withAxManualCredentialWrite(second, key, async () => "rewritten")).resolves.toBe("rewritten");
    expect(await first.axCredentialReservation.findUnique({ where: { key } })).toBeNull();
  });

  it("binds one child probe before launch and refuses release, replay or foreign completion while it is unresolved", async () => {
    const row = await acquireAxManualCredentialReservation(first, axNativeCredentialKey("codex"), "manual-login:resource-1");
    await bindAxManualProbe(first, row, "probe-1");
    await expect(bindAxManualProbe(second, row, "probe-2")).rejects.toMatchObject({ code: "credential_in_use" });
    await expect(releaseAxManualCredentialReservation(second, row)).rejects.toThrow("lost its reservation");
    await expect(completeAxManualProbe(second, { ...row, token: "foreign" }, "probe-1")).rejects.toThrow("lost its reservation");
    await expect(completeAxManualProbe(second, row, "probe-2")).rejects.toThrow("lost its reservation");
    expect(await second.axCredentialReservation.findUnique({ where: { key: row.key } })).toMatchObject({ executionJson: { kind: "native-probe", resourceName: "probe-1" } });
    await completeAxManualProbe(first, row, "probe-1");
    await releaseAxManualCredentialReservation(second, row);
  });

  it("judges reservation and cleanup leases by the database clock, not this process's clock", async () => {
    const { input } = await claimed("db-clock-owner", 91);
    // The lease runs 60s from the real (database-aligned) time. Pretend this
    // process's clock is an hour ahead: that alone must not expire the lease.
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + 3_600_000);
    try {
    const reserved = await acquireAxCredentialReservation(first, input);
    expect(reserved?.token).toEqual(expect.any(String));
    await releaseAxUnstartedCredentialReservation(first, { ...input, token: reserved!.token });
    // Now the lease has expired by the database clock while the process clock lags behind.
    vi.setSystemTime(Date.now() - 7_200_000);
    await first.$executeRawUnsafe('UPDATE "Task" SET "runClaimUntil" = clock_timestamp() - interval \'1 second\' WHERE id = $1', input.taskId);
    await expect(acquireAxCredentialReservation(first, input)).rejects.toThrow("live Task claim");
    // A cancelled AX task's cleanup lease is likewise granted from the database clock.
    await first.$executeRawUnsafe('UPDATE "Task" SET status = \'CANCELLED\', "runOwner" = NULL, "runClaimUntil" = clock_timestamp() + interval \'30 seconds\', "runnerExecutionJson" = \'{"backend":"ax"}\'::jsonb WHERE id = $1', input.taskId);
    expect(await claimAxTerminalCleanup(first, input.taskId)).toBeUndefined();
    await first.$executeRawUnsafe('UPDATE "Task" SET "runClaimUntil" = clock_timestamp() - interval \'1 second\' WHERE id = $1', input.taskId);
    const cleanup = (await claimAxTerminalCleanup(first, input.taskId))!;
    const [{ remaining }] = await first.$queryRawUnsafe<Array<{ remaining: number }>>(
      'SELECT EXTRACT(EPOCH FROM ("runClaimUntil" - clock_timestamp()))::float AS remaining FROM "Task" WHERE id = $1', input.taskId);
    expect(remaining).toBeGreaterThan(30); expect(remaining).toBeLessThanOrEqual(60);
    expect(await renewAxTerminalCleanup(first, { taskId: input.taskId, cleanupStatus: "CANCELLED", runOwner: cleanup.runOwner! })).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("protects credential creation and both owner/admin HTTP deletes with the same native key", async () => {
    const f = await claimed("worker");
    app = await credentialsApp({ store: f.store, axCredentialDb: first, managers: ["alice"] });
    const response = await app.app.inject({ method: "POST", url: "/api/credentials", headers: app.headers,
      payload: { agent: "codex", label: "personal", method: "apikey", value: "personal-key" } });
    expect(response.statusCode).toBe(201);
    const credential = (await f.store.getCredential(response.json().id))!;
    const file = path.join(app.config.credentialsRoot!, credential.id, "auth.json");
    const original = await readFile(file);
    const claim = { ...f.input, key: axNativeCredentialKey("codex", credential.id) };
    expect(await first.axCredentialReservation.findUnique({ where: { key: claim.key } })).toBeNull();
    const reservation = { ...claim, token: (await acquireAxCredentialReservation(second, claim))!.token };
    for (const url of [`/api/credentials/${credential.id}`, `/api/admin/credentials/${credential.id}`]) {
      const denied = await app.app.inject({ method: "DELETE", url, headers: app.headers });
      expect(denied.statusCode).toBe(409);
      expect(await f.store.getCredential(credential.id)).toBeDefined();
      expect(await readFile(file)).toEqual(original);
      expect((await f.store.listAuditEvents({ credentialId: credential.id })).filter((event) => event.action === "credential_delete")).toEqual([]);
    }
    await bindAxCredentialExecution(first, reservation, await exit(f));
    await writeAxReservedCredential(first, reservation, async () => {});
    await releaseAxCredentialReservation(second, reservation);
    const removed = await app.app.inject({ method: "DELETE", url: `/api/credentials/${credential.id}`, headers: app.headers });
    expect(removed.statusCode).toBe(204);
    expect(await f.store.getCredential(credential.id)).toBeUndefined();
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await first.axCredentialReservation.findUnique({ where: { key: claim.key } })).toBeNull();
  });

  it("holds login occupancy across managers, attach closure, remote stop confirmation and verification", async () => {
    const f = await loginFixture();
    let acknowledge!: () => void;
    let entered!: () => void;
    const confirming = new Promise<void>((resolve) => { entered = resolve; });
    const receipt = new Promise<void>((resolve) => { acknowledge = resolve; });
    const a = f.manager(first, { axConfirmStopped: async () => { entered(); await receipt; } });
    const b = f.manager(second);
    await a.start(f.credential, f.user);
    await expect(b.start(f.credential, f.user)).rejects.toMatchObject({ statusCode: 409, code: "credential_in_use" });
    expect(f.start).toHaveBeenCalledTimes(1);
    const stopping = a.stop(f.credential.id, f.user);
    await confirming;
    try {
      f.processes[0]!.emit("close", 0);
      expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).not.toBeNull();
      expect(f.verify).not.toHaveBeenCalled();
      await expect(withAxManualCredentialWrite(second, f.key, async () => {})).rejects.toMatchObject({ code: "credential_in_use" });
      acknowledge();
      expect(await stopping).toBe(true);
      expect(f.verify).toHaveBeenCalledOnce();
      expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).toBeNull();
      await b.start(f.credential, f.user);
      await b.closeAll();
      expect(await first.axCredentialReservation.findUnique({ where: { key: f.key } })).toBeNull();
    } finally { acknowledge(); await stopping; }
  });

  it("persists real opencode login checkpoints in the manual reservation and releases only after private writeback and native deletion", async () => {
    const store = new PrismaTaskStore(first);
    const credential = await store.createCredential({ agent: "opencode", method: "oauth", label: "native login", ownerGitlabUserId: 7, ownerUsername: "alice" });
    await mkdir(path.join(root, credential.id, "data"), { recursive: true });
    const config = loadConfig({ CREDENTIALS_ROOT: root, CREDENTIALS_ROOT_HOST: root });
    config.runnerBackend = "ax";
    config.ax = { address: "unused", guestAddress: "unused", atespace: "test", image: "test:image", insecure: true, timeoutMs: 1000, resources: {} };
    const resourceName = "ci-agent-login-opencode-pg";
    const reservation = await acquireAxManualCredentialReservation(first, axNativeCredentialKey("opencode", credential.id), `manual-login:${resourceName}`);
    const files = new Map<string, Buffer>();
    const nativeStart = vi.fn(async () => ({ processId: "login-pg", state: "PROCESS_STATE_RUNNING", exitCode: 0 }));
    const guest = {
      writeFile: async (_ref: unknown, filename: string, content: Buffer | string) => { files.set(filename, Buffer.from(content)); },
      readFile: async function* (_ref: unknown, filename: string) {
        const content = files.get(filename); if (!content) throw Object.assign(new Error("not found"), { code: 5 }); yield content;
      },
      startProcess: vi.fn(async (_ref: unknown, options: { command: string[] }) => options.command[2] === "initialize"
        ? { processId: "initialize-pg", state: "PROCESS_STATE_RUNNING", exitCode: 0 } : nativeStart()),
      followProcess: vi.fn(async (_ref: unknown, processId: string) => {
        expect(processId).toBe("initialize-pg");
        expect(files.size).toBe(0); expect(nativeStart).not.toHaveBeenCalled();
        return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 } };
      }),
      stopProcess: async () => ({ processId: "login-pg", state: "PROCESS_STATE_EXITED", exitCode: 0 }),
    } as unknown as AxGuestClient;
    let absent = false;
    const client = { ensureTask: async () => ({ status: { phase: "Suspended" } }), resumeTask: async () => {}, waitForReady: async () => {},
      deleteTask: async () => { absent = true; }, getTask: async () => absent ? undefined : {} } as unknown as AxClient;
    const adapter = new AxOpencodeLogin({ db: first, store, guest, client, config });
    await adapter.start({ containerName: resourceName, agent: "opencode", runnerImage: "unused", command: ["opencode", "auth", "login"], labels: {} });
    expect(nativeStart).toHaveBeenCalledOnce();
    expect(guest.startProcess).toHaveBeenCalledTimes(2);
    const persisted = await second.axCredentialReservation.findUniqueOrThrow({ where: { key: reservation.key } });
    const runtime = persisted.executionJson as unknown as { checkpoint: RunnerExecutionCheckpoint };
    expect(runtime.checkpoint).toMatchObject({ phase: "running", processId: "login-pg" });
    await expect(releaseAxManualCredentialReservation(second, reservation)).rejects.toThrow("lost its reservation");
    await expect(withAxManualCredentialWrite(second, reservation.key, async () => {})).rejects.toMatchObject({ code: "credential_in_use" });
    const execution = runtime.checkpoint.execution;
    files.set(`${execution.directory}/result.json`, Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0 })));
    files.set(`${execution.directory}/stdout.log`, Buffer.alloc(0)); files.set(`${execution.directory}/stderr.log`, Buffer.alloc(0));
    files.set(`${execution.directory}/private/.local/share/opencode/auth.json`, Buffer.from('{"fixture":{"type":"api","key":"synthetic-opencode-pg"}}'));
    await adapter.confirmStopped(resourceName);
    expect(absent).toBe(true);
    expect(JSON.parse(await readFile(path.join(root, credential.id, "data/auth.json"), "utf8"))).toHaveProperty("fixture.key", "synthetic-opencode-pg");
    await releaseAxManualCredentialReservation(second, reservation);
    expect(await first.axCredentialReservation.findUnique({ where: { key: reservation.key } })).toBeNull();
  });

  it.each([false, true])("answers safe 503 for a prepared login failure and keeps unconfirmed cleanup occupancy=%s", async unconfirmed => {
    const store = new PrismaTaskStore(first);
    const failure = Object.assign(new Error("AX native login sandbox preparation failed", {
      cause: new Error("synthetic-private-material"),
    }), { axLoginPrepared: true });
    const startInteractiveLogin = vi.fn(() => { throw failure; });
    const confirmStopped = vi.fn(async () => { if (unconfirmed) throw new Error("cleanup response lost"); });
    app = await credentialsApp({ store, axCredentialDb: first, runner: { startInteractiveLogin }, axConfirmLoginStopped: confirmStopped });
    const created = await app.app.inject({ method: "POST", url: "/api/credentials", headers: app.headers,
      payload: { agent: "codex", label: "prepared-login", method: "oauth", source: "interactive" } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const before = await store.getCredential(id);
    const response = await app.app.inject({ method: "POST", url: `/api/credentials/${id}/interactive-login`, headers: app.headers });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: "runner_unavailable", error: "AX 登录沙箱暂不可用，凭证已保留；请稍后重试交互登录" });
    expect(response.body).not.toContain("synthetic-private-material");
    expect(await store.getCredential(id)).toEqual(before);
    expect(startInteractiveLogin).toHaveBeenCalledOnce();
    expect(confirmStopped).toHaveBeenCalledOnce();
    const reservation = await second.axCredentialReservation.findUnique({ where: { key: axNativeCredentialKey("codex", id) } });
    if (unconfirmed) {
      expect(reservation).toMatchObject({ taskId: expect.stringMatching(/^manual-login:/), attemptId: "manual" });
      const repeated = await app.app.inject({ method: "POST", url: `/api/credentials/${id}/interactive-login`, headers: app.headers });
      expect(repeated.statusCode).toBe(409);
      expect(repeated.json().code).toBe("credential_in_use");
      expect(startInteractiveLogin).toHaveBeenCalledOnce();
    } else expect(reservation).toBeNull();
  });

  it("releases an unstarted AX probe without a remote stop and does not judge the credential", async () => {
    const store = new PrismaTaskStore(first);
    const checkAuth = vi.fn(async () => { throw Object.assign(new Error("AX native login preparation failed before launch: AX native login proxy file is unavailable"),
      { axLoginUnstarted: true }); });
    const confirmStopped = vi.fn(async () => {});
    app = await credentialsApp({ store, axCredentialDb: first, runner: { checkAuth }, axConfirmProbeStopped: confirmStopped });
    const created = await app.app.inject({ method: "POST", url: "/api/credentials", headers: app.headers,
      payload: { agent: "codex", label: "unstarted-probe", method: "oauth", value: "{}" } });
    const id = created.json().id as string;
    await store.updateCredential(id, { verifiedOk: true, verifiedAt: "2026-01-01T00:00:00.000Z", verificationCode: "ok" });
    const before = await store.getCredential(id);
    const response = await app.app.inject({ method: "POST", url: `/api/credentials/${id}/verify`, headers: app.headers });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe("runner_unavailable");
    expect(await store.getCredential(id)).toEqual(before);
    expect(checkAuth).toHaveBeenCalledOnce();
    expect(confirmStopped).not.toHaveBeenCalled();
    expect(await second.axCredentialReservation.findUnique({ where: { key: axNativeCredentialKey("codex", id) } })).toBeNull();
  });

  it.each([false, true])("does not judge a credential after AX probe preparation fails; cleanup unconfirmed=%s", async unconfirmed => {
    const store = new PrismaTaskStore(first);
    const checkAuth = vi.fn(async () => { throw Object.assign(new Error("AX native login sandbox preparation failed", {
      cause: new Error("synthetic-private-material"),
    }), { axLoginPrepared: true }); });
    const confirmStopped = vi.fn(async () => { if (unconfirmed) throw new Error("cleanup response lost"); });
    app = await credentialsApp({ store, axCredentialDb: first, runner: { checkAuth }, axConfirmProbeStopped: confirmStopped });
    const created = await app.app.inject({ method: "POST", url: "/api/credentials", headers: app.headers,
      payload: { agent: "codex", label: "prepared-probe", method: "oauth", value: "{}" } });
    const id = created.json().id as string;
    await store.updateCredential(id, { verifiedOk: true, verifiedAt: "2026-01-01T00:00:00.000Z", verificationCode: "ok" });
    const before = await store.getCredential(id);
    const response = await app.app.inject({ method: "POST", url: `/api/credentials/${id}/verify`, headers: app.headers });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe(unconfirmed ? "probe_completion_unconfirmed" : "runner_unavailable");
    expect(response.body).not.toContain("synthetic-private-material");
    expect(await store.getCredential(id)).toEqual(before);
    expect(checkAuth).toHaveBeenCalledOnce();
    expect(confirmStopped).toHaveBeenCalledOnce();
    const reservation = await second.axCredentialReservation.findUnique({ where: { key: axNativeCredentialKey("codex", id) } });
    if (unconfirmed) expect(reservation).toMatchObject({ executionJson: { kind: "native-probe" } });
    else expect(reservation).toBeNull();
  });

  it("releases an AX login that failed on local reads before any checkpoint without a remote stop", async () => {
    const f = await loginFixture();
    const config = loadConfig({ CREDENTIALS_ROOT: root, CREDENTIALS_ROOT_HOST: "/host/credentials" });
    config.runnerBackend = "ax";
    config.ax = { address: "unused", guestAddress: "unused", atespace: "test", image: "test:image", insecure: true, timeoutMs: 1000, resources: {},
      socksProxyFile: path.join(root, "missing", "socks-proxy-url") };
    const client = { ensureTask: vi.fn() }, guest = { startProcess: vi.fn(), writeFile: vi.fn() };
    const adapter = new AxOpencodeLogin({ db: first, store: f.store, guest: guest as unknown as AxGuestClient, client: client as unknown as AxClient, config });
    const confirm = vi.fn(async () => {});
    const manager = f.manager(first, { runner: { startInteractiveLogin: options => adapter.start(options) as never }, axConfirmStopped: confirm });
    await expect(manager.start(f.credential, f.user)).rejects.toMatchObject({ axLoginUnstarted: true,
      message: expect.stringContaining("AX native login proxy file is unavailable") });
    expect(confirm).not.toHaveBeenCalled();
    expect(client.ensureTask).not.toHaveBeenCalled(); expect(guest.startProcess).not.toHaveBeenCalled();
    expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).toBeNull();
    await f.manager(second).start(f.credential, f.user);
    expect(f.start).toHaveBeenCalledOnce();
  });

  it("retains a failed remote stop and never probes or permits another login", async () => {
    const f = await loginFixture();
    const manager = f.manager(first, { axConfirmStopped: async () => { throw new Error("router unavailable"); } });
    await manager.start(f.credential, f.user);
    await manager.stop(f.credential.id, f.user);
    expect(manager.get(f.credential.id, f.user.id)).toMatchObject({ status: "closed", verified: { code: "login_completion_unconfirmed" } });
    expect(f.verify).not.toHaveBeenCalled();
    expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).toMatchObject({ taskId: expect.stringMatching(/^manual-login:ci-agent-login-/) });
    await expect(f.manager(second).start(f.credential, f.user)).rejects.toMatchObject({ code: "credential_in_use" });
    expect(f.start).toHaveBeenCalledOnce();
  });

  it("releases provably pre-launch failures, keeps uncertain launches, and requires an AX stop confirmer", async () => {
    const f = await loginFixture();
    await expect(f.manager(first, { axConfirmStopped: undefined }).start(f.credential, f.user)).rejects.toMatchObject({ code: "runner_unavailable" });
    const beforeLaunch = f.manager(first, { snapshotFiles: async () => { throw new Error("snapshot failed"); } });
    await expect(beforeLaunch.start(f.credential, f.user)).rejects.toThrow("snapshot failed");
    expect(f.start).not.toHaveBeenCalled();
    expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).toBeNull();
    const uncertain = f.manager(first, { runner: { startInteractiveLogin: () => { throw new Error("launch response lost"); } } });
    await expect(uncertain.start(f.credential, f.user)).rejects.toThrow("launch response lost");
    expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).not.toBeNull();
    await expect(f.manager(second).start(f.credential, f.user)).rejects.toMatchObject({ code: "credential_in_use" });
  });

  it("never releases an in-progress verifier when closeAll races finish", async () => {
    const f = await loginFixture();
    let finish!: () => void;
    let entered!: () => void;
    const verifying = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const manager = f.manager(first, { verify: async () => { entered(); await gate; return { refusal: "runner_unavailable" }; } });
    await manager.start(f.credential, f.user);
    const stopping = manager.stop(f.credential.id, f.user);
    await verifying;
    try {
      await manager.closeAll();
      expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).not.toBeNull();
      await expect(withAxManualCredentialWrite(second, f.key, async () => {})).rejects.toMatchObject({ code: "credential_in_use" });
      finish(); await stopping;
      expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).toBeNull();
    } finally { finish(); await stopping; }
  });

  it("confirms a natural attach close before marking login complete and retains failed shutdown stops", async () => {
    const f = await loginFixture();
    const confirm = vi.fn(async () => {});
    const manager = f.manager(first, { axConfirmStopped: confirm });
    await manager.start(f.credential, f.user);
    f.processes[0]!.emit("close", 0);
    await vi.waitFor(async () => {
      expect(manager.get(f.credential.id, f.user.id)).toMatchObject({ status: "closed", verified: { ok: true } });
      expect(await second.axCredentialReservation.findUnique({ where: { key: f.key } })).toBeNull();
    });
    expect(confirm).toHaveBeenCalledOnce();
    const uncertain = f.manager(second, { axConfirmStopped: async () => { throw new Error("stop not confirmed"); } });
    await uncertain.start(f.credential, f.user);
    await uncertain.closeAll();
    expect(await first.axCredentialReservation.findUnique({ where: { key: f.key } })).not.toBeNull();
    await expect(f.manager(first).start(f.credential, f.user)).rejects.toMatchObject({ code: "credential_in_use" });
  });

  it("keeps a successful native HTTP probe occupied until stop confirmation and inherits login occupancy without deadlock", async () => {
    const store = new PrismaTaskStore(first);
    let acknowledge!: () => void;
    let entered!: () => void;
    const confirming = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { acknowledge = resolve; });
    const checkAuth = vi.fn(async (options: { taskId: string }) => {
      const rows = await second.axCredentialReservation.findMany();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.executionJson).toEqual({ kind: "native-probe", resourceName: options.taskId });
      return 0;
    });
    const process = Object.assign(new EventEmitter(), { terminate: vi.fn(async () => {}), write: vi.fn() });
    let probeCount = 0;
    app = await credentialsApp({ store, axCredentialDb: first, managers: ["alice"], runner: { checkAuth, startInteractiveLogin: () => process as never },
      axConfirmLoginStopped: async () => {}, axConfirmProbeStopped: async () => { if (++probeCount === 1) { entered(); await gate; } } });
    const created = await app.app.inject({ method: "POST", url: "/api/credentials", headers: app.headers,
      payload: { agent: "codex", label: "probe", method: "oauth", value: '{"tokens":{"refresh_token":"fake-test-secret"}}' } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const key = axNativeCredentialKey("codex", id);
    const request = app.app.inject({ method: "POST", url: `/api/credentials/${id}/verify`, headers: app.headers });
    await confirming;
    try {
      expect((await store.getCredential(id))?.verifiedOk).toBeUndefined();
      const denied = await app.app.inject({ method: "DELETE", url: `/api/credentials/${id}`, headers: app.headers });
      expect(denied.statusCode).toBe(409);
      acknowledge();
      expect((await request).statusCode).toBe(200);
      expect((await store.getCredential(id))?.verifiedOk).toBe(true);
      expect(await second.axCredentialReservation.findUnique({ where: { key } })).toBeNull();
      const started = await app.app.inject({ method: "POST", url: `/api/credentials/${id}/interactive-login`, headers: app.headers });
      expect(started.statusCode).toBe(201);
      const parent = await second.axCredentialReservation.findUnique({ where: { key } });
      expect(parent?.taskId).toMatch(/^manual-login:/);
      const stopped = await app.app.inject({ method: "DELETE", url: `/api/credentials/${id}/interactive-login`, headers: app.headers });
      expect(stopped.statusCode).toBe(204);
      expect(checkAuth).toHaveBeenCalledTimes(2);
      expect((await store.getCredential(id))?.verifiedOk).toBe(true);
      expect(await second.axCredentialReservation.findUnique({ where: { key } })).toBeNull();
    } finally { acknowledge(); await request; }
  });

  it("never persists success or releases when a native probe returns zero but its remote stop is unconfirmed", async () => {
    const store = new PrismaTaskStore(first);
    app = await credentialsApp({ store, axCredentialDb: first, runner: { checkAuth: async () => 0 },
      axConfirmProbeStopped: async () => { throw new Error("unconfirmed actor"); } });
    const created = await app.app.inject({ method: "POST", url: "/api/credentials", headers: app.headers,
      payload: { agent: "codex", label: "unconfirmed", method: "oauth", value: "{}" } });
    const id = created.json().id as string;
    const response = await app.app.inject({ method: "POST", url: `/api/credentials/${id}/verify`, headers: app.headers });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe("probe_completion_unconfirmed");
    expect(response.json().error).toContain("认证探针结束尚未确认");
    expect((await store.getCredential(id))?.verifiedOk).toBeUndefined();
    expect(await second.axCredentialReservation.findUnique({ where: { key: axNativeCredentialKey("codex", id) } })).toMatchObject({ executionJson: { kind: "native-probe" } });
  });
});
