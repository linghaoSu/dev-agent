import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import Fastify from "fastify";
import { setOauthUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerControlledWorkerStopRoutes } from "../apps/server/src/http/ax-worker-controlled-stop.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertAxControlledBackendStop, stopAxTerminalControlledBackend, type AxBackendStopReceipt,
  type AxControlledBackendStopAdapter, type ControlledOperatorStop } from "../apps/server/src/runtime/ax/task/ax-controlled-backend-stop.ts";
import { controlledAxExecutionKey, nativeCredentialKey as axNativeCredentialKey } from "../apps/server/src/runtime/native-credential-key.ts";
import { axMergeRequestWriterKey } from "../apps/server/src/runtime/ax/workspace/writer-keys.ts";
import { claimTaskControlInitialTurn, PrismaTaskControlStore, reduceTaskControl, registerTaskControlInitialTurn, taskControlHash } from "../apps/server/src/task-control.ts";
import { prepareControlledRuntime, CONTROLLED_BOOTSTRAP_FAILURE_PINS, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { PrismaTaskStore, taskFromRow } from "../apps/server/src/prisma-store.ts";
import { credentialFingerprintForFiles } from "../apps/server/src/credential-storage.ts";
import { AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC } from "../apps/server/src/credential-system-fallback.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";
import { cleanupTaskAxNativeAgent, taskAxAgentExecutionId } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { createTaskControlledRetirementAttestation } from "../apps/server/src/task-controlled-retention.ts";
import { AX_WORKER_STOP_OWNER_PREFIX } from "../apps/server/src/task-execution-ownership.ts";
import { inertSecretRedactor } from "../packages/shared/src/secret-redaction.ts";

// Same values the AX task agent uses (ax-workspace.ts / ax-task-agent.ts).
const WORKSPACE_ROOT = "/workspace/.ci-agent-runtime";
const agentExecutionId = (taskId: string) => taskAxAgentExecutionId(taskId, "agent");

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

// The transaction model rolls back candidate writes on rejection. Most tests take
// the `ax-cleanup-` lease on the row directly; the "terminal cleanup entry"
// tests go through the real caller (cleanupTaskAxNativeAgent), which claims it.
async function fixture(failedReview = false, workerOptIn?: string) {
  const root = await mkdtemp(path.join(tmpdir(), "ax-backend-stop-")); directories.push(root);
  const taskId = randomUUID(), credentialId = "synthetic-selected", source = Buffer.from('{"synthetic":"unchanged"}\n');
  const sourceDir = path.join(root, credentialId); await mkdir(sourceDir); await writeFile(path.join(sourceDir, "auth.json"), source);
  const ref = { name: `ci-agent-${createHash("sha256").update(taskId).digest("hex").slice(0, 40)}`, atespace: "synthetic" };
  const identity = { actorUid: randomUUID(), actorTemplateUid: randomUUID(), workerUid: randomUUID(), workerPodUid: randomUUID() };
  const image = `runner@sha256:${taskControlHash("synthetic-image")}`;
  const imageHash = taskControlHash("synthetic executable");
  const manifest = {
    version: 1, backend: "ax", platform: "linux", arch: "amd64",
    executables: {
      codex: { path: "/pnpm/global/5/synthetic/vendor/x86_64-unknown-linux-musl/bin/codex", sha256: imageHash },
      guest: { path: "/usr/local/bin/ax-task-runner", sha256: imageHash },
      node: { path: "/usr/local/bin/node", sha256: imageHash },
    },
    helpers: { bridgeModuleHash: imageHash, censusModuleHash: imageHash, environmentModuleHash: imageHash, executeModuleHash: imageHash },
  };
  const creationNonce = randomUUID(), anchorCommand = ["/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"], receiptBody = { creation: { actorUid: identity.actorUid,
    templateUid: identity.actorTemplateUid, currentTemplateUid: identity.actorTemplateUid }, manifest, manifestHash: taskControlHash(manifest) };
  const receiptHash = taskControlHash({ version: 1, taskId, ref, image, anchorCommand, creationNonce, ...receiptBody, ...(workerOptIn ? { workerOptIn } : {}) });
  const provider = failedReview ? "custom" : "default";
  const prepared = prepareControlledRuntime({ backend: "ax", route: ref, binding: { taskId, userId: 7, credentialId, provider,
    model: "synthetic", modelProvider: failedReview ? "ci_agent_chatgpt_oauth" : "openai", cwd: `${WORKSPACE_ROOT}/repositories/bootstrap` }, executionRoot: WORKSPACE_ROOT,
    executionId: agentExecutionId(taskId), executable: "/native/codex", executableHash: taskControlHash("synthetic-native"), sandbox: "read-only",
    pins: { ...CONTROLLED_BOOTSTRAP_FAILURE_PINS, censusModuleHash: taskControlHash("synthetic-census") }, isolationPolicy: syntheticIsolationPolicy("ax", receiptHash) });
  const processId = "synthetic-original-owner";
  const record: ControlledRuntimeRecord = { version: 1, plan: prepared.plan, phase: "running", initialize: { state: "PLANNED" }, threadStart: { state: "PLANNED" },
    processId, ownerPid: 2 };
  const row: any = { id: taskId, status: "RUNNING", agent: "codex", trigger: "SLASH_REVIEW", dedupeKey: taskId,
    projectId: 1, projectPath: "synthetic/project", mergeRequestIid: 57, issueIid: null, sourceBranch: "feature", targetBranch: "main", sourceProjectId: null,
    generation: 1, headSha: "a".repeat(40), workspacePath: prepared.plan.launch.cwd, triggerActorJson: { gitlabUserId: 7, username: "alice" }, approvalActorJson: null,
    createdAt: new Date(), completedAt: null, runOwner: "synthetic-original-claim", runClaimUntil: new Date(Date.now() + 60_000),
    runnerExecutionJson: { backend: "ax", revision: 2, phase: "running", execution: prepared.plan.execution, processId,
      offsets: { stdout: 0, stderr: 0 }, controlledRuntime: record }, payloadJson: { providerResolved: { actual: provider, ...(failedReview ? { gateway: "codex-native-oauth" } : { nativeMethod: "oauth" }), credentialId, model: "synthetic" },
      runnerSandbox: { version: 1, backend: "ax", ...ref, image }, runnerControlledBackend: { version: 1, taskId, backend: "ax", kind: "dedicated-task-guest",
        state: "ready", ref, image, creationNonce, anchorCommand, ...(workerOptIn ? { workerOptIn } : {}), receipt: { ...receiptBody, hash: receiptHash } } } };
  const bag = { row, pending: null as typeof row | null, control: undefined as any, sessions: 0, runtimes: 0, usage: 0, databaseSkewMs: 0,
    proxyGrants: 1, lifecycle: { key: "synthetic-lifecycle", status: "OPEN", generation: 1, activeTaskId: taskId, activeHeadSha: row.headSha,
      pendingTaskId: null as string | null, pendingHeadSha: null as string | null },
    credential: { id: credentialId, ownerGitlabUserId: 7, agent: "codex", method: "oauth", storageDir: credentialId, fingerprint: credentialFingerprintForFiles("codex", new Map([["auth.json", source]])),
      disabledReason: null as string | null, verifiedOk: true, verifiedAt: new Date(), verificationCode: "ok" },
    rows: [axMergeRequestWriterKey(1, 57),
      failedReview ? controlledAxExecutionKey(taskId, credentialId, "codex-native-oauth") : axNativeCredentialKey("codex", credentialId)].sort().map(key => ({ backend: "ax", key, token: randomUUID(), taskId,
      attemptId: prepared.plan.execution.executionId, executionJson: structuredClone(prepared.plan.execution), syncComplete: false, syncOperationToken: null as string | null })) };
  const matches = (value: any, where: any): boolean => Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return (expected as any[]).some(test => matches(value, test));
    if (key === "runnerExecutionJson") return value.runnerExecutionJson.backend === "ax";
    if (expected && typeof expected === "object" && "not" in expected && "startsWith" in (expected as any).not) {
      return typeof value[key] === "string" && !value[key].startsWith((expected as any).not.startsWith);
    }
    if (expected && typeof expected === "object" && "in" in expected) return (expected as any).in.includes(value[key]);
    if (expected && typeof expected === "object" && "lte" in expected) return value[key] && value[key] <= (expected as any).lte;
    return value[key] === expected;
  });
  const query = async (sql: any, ...args: any[]) => {
    const text = typeof sql === "string" ? sql : Array.isArray(sql) ? sql.join("?") : sql.sql;
    if (text.includes('FROM "TaskControl"')) return bag.control ? [structuredClone(bag.control)] : [];
    if (text.includes('FROM "MergeRequestLifecycle"')) return [{ status: "OPEN", generation: 1, headSha: bag.row.headSha }];
    if (text.includes('AS live')) return [{ live: bag.row.runOwner === args[1] && bag.row.runClaimUntil > new Date() }];
    if (text.includes('FROM "Task"')) return [structuredClone(bag.row)];
    // Leases are judged by PostgreSQL's clock; tests may skew it from this process's clock.
    if (text.includes("clock_timestamp()")) return [{ now: new Date(Date.now() + bag.databaseSkewMs) }];
    return [];
  };
  const db: any = { $queryRaw: query, $queryRawUnsafe: query,
    $executeRawUnsafe: async (_sql: any, taskId: string, revision: number, epoch: number, mode: string, bindingHash: string, state: string) => {
      bag.control = { taskId, revision, epoch, mode, bindingHash, stateJson: JSON.parse(state) }; return 1;
    },
    mergeRequestLifecycle: { findUnique: async () => structuredClone(bag.lifecycle),
      upsert: async ({ update }: any) => { Object.assign(bag.lifecycle, update); return structuredClone(bag.lifecycle); },
      updateMany: async ({ where, data }: any) => { if (!matches(bag.lifecycle, where)) return { count: 0 }; Object.assign(bag.lifecycle, data); return { count: 1 }; } },
    proxyTaskToken: { updateMany: async () => { const count = bag.proxyGrants; bag.proxyGrants = 0; return { count }; } },
    task: { findUnique: async ({ where }: any) => structuredClone(where.id === bag.row.id ? bag.row : bag.pending?.id === where.id ? bag.pending : null),
      findMany: async ({ where }: any) => [bag.row, bag.pending].filter(row => row && matches(row, where)).map(row => structuredClone(row)),
      update: async ({ where, data }: any) => {
        const updated = where.id === bag.row.id ? bag.row : bag.pending;
        Object.assign(updated, structuredClone(data)); return structuredClone(updated);
      },
      updateMany: async ({ where, data }: any) => { if (!matches(bag.row, where)) return { count: 0 }; Object.assign(bag.row, structuredClone(data)); return { count: 1 }; } },
    axCredentialReservation: { findMany: async ({ where }: any) => structuredClone(bag.rows.filter(row => matches(row, where))),
      count: async () => bag.rows.length,
      deleteMany: async ({ where }: any) => { const before = bag.rows.length; bag.rows = bag.rows.filter(row => !matches(row, where)); return { count: before - bag.rows.length }; } },
    agentCredential: { findUnique: async () => structuredClone(bag.credential),
      updateMany: async ({ where, data }: any) => { if (!matches(bag.credential, where)) return { count: 0 }; Object.assign(bag.credential, structuredClone(data)); return { count: 1 }; } },
    agentSession: { count: async () => bag.sessions }, axSessionRuntime: { count: async () => bag.runtimes }, tokenUsageEvent: { count: async () => bag.usage } };
  db.$transaction = async (fn: any) => { const snapshot = structuredClone(bag); try { return await fn(db); } catch (e) { Object.assign(bag, snapshot); throw e; } };
  const key = Buffer.alloc(32, 1), controlStore = new PrismaTaskControlStore(db, key);
  const launch = prepared.plan.launch;
  const state = await controlStore.registerLaunch({ taskId, runOwner: bag.row.runOwner, launch });
  if (failedReview) {
    const nativeBirth = syntheticBirth(3), freshThreadReceiptHash = taskControlHash("synthetic fresh thread");
    const native = { processId, pid: nativeBirth.pid, birthTime: taskControlHash(nativeBirth), threadId: "initial-thread",
      model: launch.model, modelProvider: launch.modelProvider, cwd: launch.cwd, executableHash: launch.executableHash };
    bag.row.runnerExecutionJson.controlledRuntime = syntheticIsolationRecord({ ...record, phase: "running",
      initialize: { state: "ACKNOWLEDGED", receipt: { ...prepared.plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
      threadStart: { state: "ACKNOWLEDGED", receipt: { ...prepared.plan.bootstrap.threadStart, kind: "thread-start", state: "ACKNOWLEDGED" } },
      frozen: { daemonBirth: syntheticBirth(4), nativeBirth, native, freshThread: true, threadStartReceiptHash: freshThreadReceiptHash } });
    const planned = registerTaskControlInitialTurn(state, { native, freshThreadReceiptHash, prompt: "synthetic review" }, key);
    const { state: dispatching, command } = claimTaskControlInitialTurn(planned, key);
    const acknowledged = reduceTaskControl(dispatching, { kind: "initial_turn_ack", native, bridgeOpId: command.bridgeOpId,
      bridgeBodyHash: command.bridgeBodyHash, turnId: "initial-turn", receiptHash: taskControlHash("synthetic accepted turn") });
    bag.control = { ...bag.control, revision: acknowledged.revision, stateJson: acknowledged };
    bag.usage = 2;
  }
  bag.row.status = failedReview ? "FAILED" : "CANCELLED";
  bag.row.completedAt = new Date(); bag.row.runOwner = null; bag.row.runClaimUntil = null;
  let remoteReceipt: AxBackendStopReceipt | undefined;
  const adapter: AxControlledBackendStopAdapter = { inspect: vi.fn(async () => identity),
    terminate: vi.fn(async (_ref, actual) => remoteReceipt = { identity: structuredClone(actual), completed: true }), readReceipt: vi.fn(async () => remoteReceipt) };
  const config = loadConfig({ CREDENTIALS_ROOT: root });
  /** Takes the exact terminal cleanup lease, as the cleanup caller would. */
  const stop = (runOwner = `ax-cleanup-${randomUUID()}`, claimUntil = new Date(Date.now() + 60_000), operator?: ControlledOperatorStop) => {
    bag.row.runOwner = runOwner; bag.row.runClaimUntil = claimUntil;
    return stopAxTerminalControlledBackend({ db, config, taskId, runOwner, adapter, operator });
  };
  const guest = { startProcess: vi.fn(), stopProcess: vi.fn(), readFile: vi.fn(), getProcess: vi.fn() };
  const store: any = { createAuditEvent: vi.fn(async () => undefined), getTask: async () => taskFromRow(bag.row), revokeProxyTaskTokens: vi.fn(async () => 1) };
  const input: any = { store, db, config, guest, taskId, timeoutMs: 1000, redactor: inertSecretRedactor, backendStop: adapter };
  const operator: ControlledOperatorStop = { pool: { namespace: "synthetic", name: "review", incarnation: { id: randomUUID(), created: { seconds: "1700000000", nanos: 0 } } },
    executionId: prepared.plan.execution.executionId, operationId: randomUUID(), assignment: { actorUid: identity.actorUid, workerUid: identity.workerUid, workerPodUid: identity.workerPodUid },
    verifyIncarnation: vi.fn(async () => {}) };
  return { bag, db, adapter, guest, input, taskId, source, sourceDir, stop, operator, ref, identity, controlStore, controlRow: () => bag.control };
}

describe("cancelled pristine AX backend stop", () => {
  it("stops the original guest once, discards its auth without writeback and releases exactly its two rows", async () => {
    const f = await fixture();
    await f.stop();
    const marker = f.bag.row.payloadJson.runnerControlledBackendStop;
    expect(marker).toMatchObject({ state: "ACKNOWLEDGED", authRefresh: "discarded_without_writeback", reason: "backend_stopped_before_initial_dispatch" });
    expect(f.adapter.inspect).toHaveBeenCalledOnce(); expect(f.adapter.terminate).toHaveBeenCalledOnce();
    expect(f.adapter.terminate).toHaveBeenCalledWith(marker.ref, marker.identity); expect(f.adapter.readReceipt).not.toHaveBeenCalled();
    expect(f.bag.credential).toMatchObject({ disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC, verifiedOk: null, verificationCode: null });
    expect(f.bag.rows).toEqual([]);
    expect(await readFile(path.join(f.sourceDir, "auth.json"))).toEqual(f.source);
    expect(assertAxControlledBackendStop(taskFromRow(f.bag.row), f.controlRow())).toEqual(marker);
    expect(marker.reservations.map((row: { key: string }) => row.key).sort())
      .toEqual([axMergeRequestWriterKey(1, 57), axNativeCredentialKey("codex", f.bag.credential.id)].sort());
  });

  it("never re-dispatches after an unknown ACK and keeps both rows and the credential", async () => {
    const f = await fixture();
    vi.mocked(f.adapter.terminate).mockRejectedValueOnce(new Error("synthetic lost terminate reply"));
    await expect(f.stop()).rejects.toThrow("synthetic lost terminate reply");
    expect(f.bag.row.payloadJson.runnerControlledBackendStop.state).toBe("UNKNOWN");
    await expect(f.stop()).rejects.toThrow();
    expect(f.adapter.terminate).toHaveBeenCalledOnce(); expect(f.adapter.readReceipt).toHaveBeenCalledOnce();
    expect(f.bag.rows).toHaveLength(2); expect(f.bag.credential.disabledReason).toBeNull();
    expect(() => assertAxControlledBackendStop(taskFromRow(f.bag.row), f.controlRow())).toThrow();
  });

  it.each(["rotated source", "expired lease"])("withdraws its unsent intent when the pre-dispatch re-check sees a %s, so a later owner dispatches once", async fault => {
    const f = await fixture(), transaction = f.db.$transaction;
    let calls = 0;
    // Call 1 commits the DISPATCHING intent; call 2 is the re-check right before terminate.
    f.db.$transaction = async (fn: any) => {
      if (++calls === 2) {
        if (fault === "rotated source") await writeFile(path.join(f.sourceDir, "auth.json"), '{"synthetic":"rotated"}\n');
        else f.bag.row.runClaimUntil = new Date(Date.now() - 1_000);
      }
      return transaction(fn);
    };
    await expect(f.stop()).rejects.toThrow();
    expect(f.adapter.terminate).not.toHaveBeenCalled();
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerControlledBackendStop");
    expect(f.bag.rows).toHaveLength(2); expect(f.bag.credential.disabledReason).toBeNull();
    f.db.$transaction = transaction;
    await f.stop();
    expect(f.adapter.terminate).toHaveBeenCalledOnce(); expect(f.adapter.readReceipt).not.toHaveBeenCalled();
    expect(f.bag.row.payloadJson.runnerControlledBackendStop.state).toBe("ACKNOWLEDGED"); expect(f.bag.rows).toEqual([]);
  });

  it("a later owner that only reads no receipt keeps a saved unsent intent DISPATCHING", async () => {
    const f = await fixture(), transaction = f.db.$transaction;
    let calls = 0;
    // The first owner's re-check sees its lease expired and its withdrawal is lost.
    f.db.$transaction = async (fn: any) => {
      calls++;
      if (calls === 2) f.bag.row.runClaimUntil = new Date(Date.now() - 1_000);
      if (calls === 3) throw new Error("synthetic lost withdrawal");
      return transaction(fn);
    };
    await expect(f.stop()).rejects.toThrow();
    const saved = f.bag.row.payloadJson.runnerControlledBackendStop;
    expect(saved.state).toBe("DISPATCHING");
    f.db.$transaction = transaction;
    await expect(f.stop()).rejects.toThrow();
    expect(f.adapter.readReceipt).toHaveBeenCalledOnce(); expect(f.adapter.terminate).not.toHaveBeenCalled();
    expect(f.bag.row.payloadJson.runnerControlledBackendStop).toEqual(saved);
  });

  it("refuses a lease that expired by the database clock even if this process's clock still sees it live", async () => {
    const f = await fixture();
    f.bag.databaseSkewMs = 3_600_000;
    await expect(f.stop(undefined, new Date(Date.now() + 60_000))).rejects.toThrow();
    expect(f.adapter.terminate).not.toHaveBeenCalled();
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerControlledBackendStop");
  });

  it("accepts a lease that is live by the database clock even if this process's clock sees it expired", async () => {
    const f = await fixture();
    f.bag.databaseSkewMs = -3_600_000;
    await f.stop(undefined, new Date(Date.now() - 60_000));
    expect(f.adapter.terminate).toHaveBeenCalledOnce();
    expect(f.bag.row.payloadJson.runnerControlledBackendStop.state).toBe("ACKNOWLEDGED");
  });

  it.each(["foreign owner", "expired lease", "open session", "recorded usage"])("refuses to dispatch with a %s", async fault => {
    const f = await fixture();
    if (fault === "open session") f.bag.sessions = 1;
    if (fault === "recorded usage") f.bag.usage = 1;
    const attempt = fault === "foreign owner" ? f.stop("synthetic-other-owner")
      : fault === "expired lease" ? f.stop(undefined, new Date(Date.now() - 1_000)) : f.stop();
    await expect(attempt).rejects.toThrow();
    expect(f.adapter.terminate).not.toHaveBeenCalled();
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerControlledBackendStop");
    expect(f.bag.rows).toHaveLength(2); expect(f.bag.credential.disabledReason).toBeNull();
  });

  it.each(["identity", "credential", "reservations", "hash"])("rejects an acknowledged marker with a changed %s", async field => {
    const f = await fixture();
    await f.stop();
    const marker = f.bag.row.payloadJson.runnerControlledBackendStop;
    if (field === "identity") marker.identity.workerUid = randomUUID();
    if (field === "credential") marker.credential.sourceFingerprint = taskControlHash("other source");
    if (field === "reservations") marker.reservations.pop();
    if (field === "hash") marker.hash = taskControlHash("other marker");
    expect(() => assertAxControlledBackendStop(taskFromRow(f.bag.row), f.controlRow())).toThrow();
  });

  it("loads the production ESM entry without a retention/Prisma initialization cycle", () => {
    const imported = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      "await import('./apps/server/src/runtime/ax/task/ax-controlled-backend-stop.ts')"], { cwd: path.resolve(import.meta.dirname, ".."), env: {}, timeout: 10_000, encoding: "utf8" });
    expect(imported.error).toBeUndefined(); expect(imported.status, imported.stderr).toBe(0);
  });
});

describe("cancelled pristine AX backend stop through the terminal cleanup entry", () => {
  it("releases exact original rows atomically after strict ACK without rewriting auth or CP/native state", async () => {
    const f = await fixture(), before = structuredClone(f.bag), fingerprint = f.bag.credential.fingerprint;
    expect(await cleanupTaskAxNativeAgent(f.input)).toBe("released");
    expect(f.bag.rows).toEqual([]); expect(f.bag.row.status).toBe("CANCELLED");
    expect(f.bag.row.runnerExecutionJson).toEqual(before.row.runnerExecutionJson); expect(f.bag.control).toEqual(before.control);
    expect(f.bag.credential).toMatchObject({ fingerprint, disabledReason: AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC, verifiedOk: null, verifiedAt: null, verificationCode: null });
    expect(await readFile(path.join(f.sourceDir, "auth.json"))).toEqual(f.source);
    expect(f.bag.row.payloadJson.axNativeResult).toBeUndefined();
    expect(assertAxControlledBackendStop(taskFromRow(f.bag.row), f.bag.control)).toMatchObject({ state: "ACKNOWLEDGED", authRefresh: "discarded_without_writeback" });
    expect(f.adapter.terminate).toHaveBeenCalledOnce(); expect(f.adapter.readReceipt).not.toHaveBeenCalled();
    expect(Object.values(f.guest).every(fn => fn.mock.calls.length === 0)).toBe(true);
    expect(await cleanupTaskAxNativeAgent(f.input)).toBe("no-reservation"); expect(f.adapter.terminate).toHaveBeenCalledOnce();
  });

  it("reconciles a lost strict ACK using only the saved operation receipt", async () => {
    const f = await fixture(), terminate = f.adapter.terminate;
    f.adapter.terminate = vi.fn(async (ref, identity) => { await terminate(ref, identity); throw Error("synthetic lost ACK"); });
    await expect(cleanupTaskAxNativeAgent(f.input)).rejects.toThrow("synthetic lost ACK");
    const intent = structuredClone(f.bag.row.payloadJson.runnerControlledBackendStop);
    expect(intent.state).toBe("UNKNOWN"); expect(f.bag.rows).toHaveLength(2); expect(f.bag.credential.disabledReason).toBeNull();
    expect(await cleanupTaskAxNativeAgent(f.input)).toBe("released");
    expect(f.adapter.terminate).toHaveBeenCalledOnce(); expect(f.adapter.inspect).toHaveBeenCalledOnce(); expect(f.adapter.readReceipt).toHaveBeenCalledWith(intent.ref, intent.identity);
  });

  it("does not retry or treat remote absence as completion after an unknown ACK", async () => {
    const f = await fixture(); f.adapter.terminate = vi.fn(async () => { throw Error("synthetic unavailable"); });
    await expect(cleanupTaskAxNativeAgent(f.input)).rejects.toThrow();
    await expect(cleanupTaskAxNativeAgent(f.input)).rejects.toThrow();
    expect(f.adapter.terminate).toHaveBeenCalledOnce(); expect(f.adapter.readReceipt).toHaveBeenCalledOnce(); expect(f.bag.rows).toHaveLength(2);
    expect(f.bag.credential.disabledReason).toBeNull();
  });

  it("uses the committed atomic release after its local reply is lost without repeating backend stop", async () => {
    const f = await fixture(), transaction = f.db.$transaction; let lost = false;
    f.db.$transaction = async (fn: any) => {
      const result = await transaction(fn);
      if (!lost && f.bag.row.payloadJson.runnerControlledBackendStop?.state === "ACKNOWLEDGED") { lost = true; throw Error("synthetic release commit ACK lost"); }
      return result;
    };
    await expect(cleanupTaskAxNativeAgent(f.input)).rejects.toThrow("synthetic release commit ACK lost");
    expect(f.bag.rows).toEqual([]); expect(f.bag.credential.disabledReason).toBe(AX_BACKEND_STOPPED_WITHOUT_AUTH_SYNC);
    expect(await cleanupTaskAxNativeAgent(f.input)).toBe("no-reservation"); expect(f.adapter.terminate).toHaveBeenCalledOnce(); expect(f.adapter.readReceipt).not.toHaveBeenCalled();
  });

  it.each(["unknown-worker", "00000000-0000-0000-0000-000000000000"])(
    "rejects invalid inspected worker UID %s before saving an intent", async workerUid => {
      const f = await fixture();
      const inspect = f.adapter.inspect;
      f.adapter.inspect = vi.fn<AxControlledBackendStopAdapter["inspect"]>(async (ref, expected) => ({ ...await inspect(ref, expected), workerUid }));
      await expect(cleanupTaskAxNativeAgent(f.input)).rejects.toThrow();
      expect(f.adapter.terminate).not.toHaveBeenCalled();
      expect(f.bag.row.payloadJson).not.toHaveProperty("runnerControlledBackendStop");
    });

  it.each(["running", "superseded", "starting", "unconfirmed", "initial dispatch", "native frozen", "usage", "session", "foreign actor", "sync token", "sync complete"])("never sends strict stop for %s", async fault => {
    const f = await fixture();
    if (fault === "running") f.bag.row.status = "RUNNING";
    if (fault === "superseded") f.bag.row.status = "SUPERSEDED";
    if (fault === "starting" || fault === "unconfirmed") f.bag.row.runnerExecutionJson.phase = f.bag.row.runnerExecutionJson.controlledRuntime.phase = fault;
    if (fault === "initial dispatch") f.bag.row.runnerExecutionJson.controlledRuntime.initialize.state = "DISPATCHING";
    if (fault === "native frozen") f.bag.row.runnerExecutionJson.controlledRuntime.frozen = {};
    if (fault === "usage") f.bag.usage = 1;
    if (fault === "session") f.bag.sessions = 1;
    if (fault === "sync token") f.bag.rows[0].syncOperationToken = randomUUID();
    if (fault === "sync complete") f.bag.rows[0].syncComplete = true;
    if (fault === "foreign actor") f.adapter.inspect = vi.fn(async () => ({ actorUid: randomUUID(), actorTemplateUid: randomUUID(), workerUid: randomUUID(), workerPodUid: randomUUID() }));
    const result = cleanupTaskAxNativeAgent(f.input);
    if (fault === "running") expect(await result).toBe("not-claimed"); else await expect(result).rejects.toThrow();
    expect(f.adapter.terminate).not.toHaveBeenCalled(); expect(f.bag.rows).toHaveLength(2); expect(f.bag.credential.disabledReason).toBeNull();
    expect(Object.values(f.guest).every(fn => fn.mock.calls.length === 0)).toBe(true);
  });
});


describe("failed AX automatic review backend stop", () => {
  it("does not dispatch or release reservations if the selected Worker or AX Task incarnation is replaced", async () => {
    const f = await fixture(true);
    const moved = { ...f.operator, assignment: { ...f.operator.assignment, workerUid: randomUUID() } };
    await expect(f.stop(undefined, undefined, moved)).rejects.toThrow();
    const replaced = { ...f.operator, verifyIncarnation: vi.fn(async () => { throw new Error("replacement incarnation"); }) };
    await expect(f.stop(undefined, undefined, replaced)).rejects.toThrow("replacement incarnation");
    expect(f.bag.rows).toHaveLength(2);
    expect(f.bag.row.payloadJson).not.toHaveProperty("runnerControlledBackendStop");
    expect(f.adapter.terminate).not.toHaveBeenCalled();
  });

  it("recovers a lost first response using the caller's original operation without sending another stop", async () => {
    const f = await fixture(true, "synthetic-pool");
    vi.mocked(f.adapter.terminate).mockRejectedValueOnce(new Error("lost physical receipt"));
    await expect(f.stop(undefined, undefined, f.operator)).rejects.toThrow("lost physical receipt");
    const pending = f.bag.row.payloadJson.runnerControlledBackendStop;
    expect(pending).toMatchObject({ state: "UNKNOWN", operatorPool: f.operator.pool, identity: { operationId: f.operator.operationId } });
    expect(f.bag.rows).toHaveLength(2);
    const unrelated = { ...f.bag.rows[0]!, taskId: randomUUID(), token: randomUUID() };
    f.bag.rows.push(unrelated);
    const wrong = { ...f.operator, operationId: randomUUID(), resumeOnly: true as const };
    await expect(f.stop(undefined, undefined, wrong)).rejects.toThrow();
    expect(f.adapter.readReceipt).not.toHaveBeenCalled();
    vi.mocked(f.adapter.readReceipt).mockResolvedValue({ identity: pending.identity, completed: true });
    await f.stop(undefined, undefined, { ...f.operator, resumeOnly: true });
    expect(f.adapter.terminate).toHaveBeenCalledOnce();
    expect(f.adapter.readReceipt).toHaveBeenCalledOnce();
    expect(f.adapter.readReceipt).toHaveBeenCalledWith(pending.ref, pending.identity);
    expect(f.bag.rows).toEqual([unrelated]);
    expect(f.bag.row.payloadJson.runnerControlledBackendStop.state).toBe("ACKNOWLEDGED");
  });

  it.each(["FAILED", "RUNNING"] as const)("recovers a dropped initial HTTP response for a %s review by the caller's ID", async status => {
    const f = await fixture(true);
    if (status === "RUNNING") Object.assign(f.bag.row, { status, runOwner: "initial-live-worker", completedAt: null });
    const app = Fastify();
    const store = new PrismaTaskStore(f.db);
    const enqueue = vi.fn(async (id: string) => {
      const now = new Date().toISOString();
      expect(f.bag.rows).toEqual([]);
      expect((await store.claimProcessTask({ taskId: id, runOwner: "next-head-worker", now, claimUntil: now, workerPhase: "PREPARING" }))?.status).toBe("RUNNING");
    });
    const worker = { metadata: { name: "synthetic-worker", uid: f.identity.workerUid },
      workerNamespace: f.operator.pool.namespace, workerPool: f.operator.pool.name, workerPodUid: randomUUID() };
    const substrate = { listWorkers: vi.fn(async () => [worker]),
      listAssignments: vi.fn(async () => [{ actor: f.ref, actorUid: f.identity.actorUid }]) };
    app.addHook("onRequest", async request => setOauthUser(request, { id: 7, username: "alice", scopes: ["api"],
      accessToken: "synthetic", accessTokenExpiresAt: "2099-01-01T00:00:00Z" }));
    registerControlledWorkerStopRoutes(app, { isSystemManager: () => true, taskForUser: async () => taskFromRow(f.bag.row) }, f.input.store, f.input.config, {
      db: f.db, substrate, atespace: f.ref.atespace, pools: [], getPool: vi.fn(),
      client: { getTask: async () => ({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: { ...f.ref, creationTimestamp: f.operator.pool.incarnation.created },
        spec: { image: "synthetic", command: [] }, status: { phase: "Running", id: f.operator.pool.incarnation.id } }) },
      controlledStop: { db: f.db, adapter: f.adapter }, controlledStopPools: new Set(["synthetic/review"]),
      runningControlledStopPools: new Set(["synthetic/review"]),
    }, enqueue);
    try {
      const url = "/api/system/ax/worker-pools/synthetic/review/controlled-stop";
      const operationId = f.operator.operationId;
      const payload = { taskId: f.taskId, workerId: f.identity.workerUid, workerPodUid: f.identity.workerPodUid,
        actorId: f.identity.actorUid, executionId: f.operator.executionId, operationId };
      expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(409);
      expect(f.adapter.terminate).not.toHaveBeenCalled();
      worker.workerPodUid = f.identity.workerPodUid;
      vi.mocked(f.adapter.terminate).mockRejectedValueOnce(new Error("lost AX receipt"));
      await app.inject({ method: "POST", url, payload }); // Treat the entire HTTP response as lost.
      const lookup = `${url}/${operationId}?taskId=${f.taskId}`;
      expect((await app.inject(lookup)).json()).toEqual({ operationId, state: "pending" });
      expect(f.bag.rows).toHaveLength(2);
      let followUpTaskId: string | undefined;
      if (status === "RUNNING") {
        const headSha = "b".repeat(40);
        followUpTaskId = randomUUID();
        f.bag.pending = { ...f.bag.row, id: followUpTaskId, headSha, status: "PENDING", runOwner: null, runnerExecutionJson: null };
        f.bag.lifecycle.pendingTaskId = followUpTaskId;
        f.bag.lifecycle.pendingHeadSha = headSha;
        const task = taskFromRow(f.bag.row);
        const reserved = await store.reserveMergeRequestReviewTask({ project: task.project, mergeRequest: task.mergeRequest!,
          headSha, generation: 1, trigger: "MR_UPDATED_REVIEW", agent: "codex", payload: {} });
        expect(reserved).toMatchObject({ status: "pending_latest_head", task: { id: followUpTaskId, status: "PENDING" } });
        expect(f.bag.pending.status).toBe("PENDING");
        expect(enqueue).not.toHaveBeenCalled();
      }
      const marker = f.bag.row.payloadJson.runnerControlledBackendStop;
      vi.mocked(f.adapter.readReceipt).mockResolvedValue({ identity: marker.identity, completed: true });
      worker.workerPodUid = randomUUID();
      expect((await app.inject({ method: "POST", url, payload })).json()).toEqual({ operationId, state: "confirmed" });
      expect((await app.inject(lookup)).json()).toEqual({ operationId, state: "confirmed" });
      expect(f.adapter.terminate).toHaveBeenCalledOnce();
      expect(f.adapter.readReceipt).toHaveBeenCalledWith(f.ref, marker.identity);
      if (followUpTaskId) {
        expect(enqueue).toHaveBeenCalledOnce();
        expect(enqueue).toHaveBeenCalledWith(followUpTaskId);
        expect(f.bag.pending.status).toBe("RUNNING");
        expect((await app.inject({ method: "POST", url, payload })).json()).toEqual({ operationId, state: "confirmed" });
        expect(enqueue).toHaveBeenCalledOnce();
      }
      expect(f.bag.rows).toEqual([]);
    } finally { await app.close(); }
  });

  it("holds the running review against reclaim and cancellation until the physical receipt commits", async () => {
    const f = await fixture(true);
    const original = "initial-live-worker";
    Object.assign(f.bag.row, { status: "RUNNING", runOwner: original, runClaimUntil: new Date(Date.now() + 60_000), completedAt: null });
    const operator = { ...f.operator, running: true as const };
    const owner = `${AX_WORKER_STOP_OWNER_PREFIX}${operator.operationId}`;
    const input = { db: f.db, config: f.input.config, taskId: f.taskId, runOwner: owner, adapter: f.adapter };
    vi.mocked(f.adapter.terminate).mockRejectedValueOnce(new Error("physical receipt unavailable"));
    await expect(stopAxTerminalControlledBackend({ ...input, operator })).rejects.toThrow("physical receipt unavailable");
    expect(f.bag.row).toMatchObject({ status: "RUNNING", runOwner: owner, runClaimUntil: null });
    expect(f.bag.rows).toHaveLength(2);
    expect(f.bag.proxyGrants).toBe(1);
    const store = new PrismaTaskStore(f.db);
    const now = new Date().toISOString();
    expect(await store.listRecoverableProcessTasks(now)).toEqual([]);
    expect(await store.claimProcessTask({ taskId: f.taskId, runOwner: "replacement", now, claimUntil: now, workerPhase: "EXECUTING" })).toBeUndefined();
    expect(await store.updateTaskIfStatusAndRunOwner(f.taskId, "RUNNING", original, { status: "COMPLETED" })).toBeUndefined();
    expect(await store.updateTaskIfStatus(f.taskId, "RUNNING", { status: "CANCELLED" })).toBeUndefined();
    expect((await store.cancelMergeRequestReviewTask({ taskId: f.taskId, completedAt: now })).cancelled).toBe(false);
    await expect(f.controlStore.registerLaunch({ taskId: f.taskId, runOwner: owner, launch: f.controlRow().stateJson.launch }))
      .rejects.toThrow("running_task_required");
    const current = f.bag.row.payloadJson.runnerControlledBackendStop;
    vi.mocked(f.adapter.readReceipt).mockResolvedValue({ identity: current.identity, completed: true });
    await stopAxTerminalControlledBackend({ ...input, operator: { ...operator, resumeOnly: true } });
    expect(f.bag.row).toMatchObject({ status: "CANCELLED", runOwner: null, reportStatus: "SUPPRESSED" });
    expect(assertAxControlledBackendStop(taskFromRow(f.bag.row), f.controlRow()).reason).toBe("backend_stopped_during_auto_review");
    expect(f.adapter.terminate).toHaveBeenCalledOnce();
    expect(f.adapter.readReceipt).toHaveBeenCalledWith(f.ref, current.identity);
    expect(f.bag.rows).toEqual([]);
    expect(f.bag.proxyGrants).toBe(0);
    expect(f.bag.lifecycle.activeTaskId).toBeNull();
    expect(await cleanupTaskAxNativeAgent(f.input)).toBe("no-reservation");
    expect(f.guest.stopProcess).not.toHaveBeenCalled();
  });

  it("withdraws an unsent running hold and allows a new owner to recover the same execution", async () => {
    const f = await fixture(true);
    const original = "initial-live-worker";
    Object.assign(f.bag.row, { status: "RUNNING", runOwner: original, completedAt: null });
    const operator = { ...f.operator, running: true as const, verifyIncarnation: async () => { throw new Error("AX Task changed"); } };
    await expect(stopAxTerminalControlledBackend({ db: f.db, config: f.input.config, taskId: f.taskId,
      runOwner: `${AX_WORKER_STOP_OWNER_PREFIX}${operator.operationId}`, adapter: f.adapter, operator })).rejects.toThrow("AX Task changed");
    expect(f.bag.row).toMatchObject({ status: "RUNNING", runOwner: null, runClaimUntil: null });
    expect(f.bag.row.payloadJson.runnerControlledBackendStop).toBeUndefined();
    expect(f.adapter.terminate).not.toHaveBeenCalled();
    expect(f.bag.rows).toHaveLength(2);
    const store = new PrismaTaskStore(f.db);
    const now = new Date().toISOString();
    expect(await store.updateTaskIfStatusAndRunOwner(f.taskId, "RUNNING", original, { status: "COMPLETED" })).toBeUndefined();
    expect(await store.claimProcessTask({ taskId: f.taskId, runOwner: "recovery-worker", now, claimUntil: now, workerPhase: "EXECUTING" }))
      .toMatchObject({ status: "RUNNING", runOwner: "recovery-worker", runnerExecution: { execution: { executionId: operator.executionId } } });
  });

  it("does not create a replacement intent for an operation that is no longer recorded", async () => {
    const f = await fixture(true);
    await expect(f.stop(undefined, undefined, { ...f.operator, operationId: randomUUID(), resumeOnly: true as const })).rejects.toThrow();
    expect(f.adapter.inspect).not.toHaveBeenCalled();
    expect(f.adapter.terminate).not.toHaveBeenCalled();
    expect(f.bag.rows).toHaveLength(2);
  });
  it("releases both owned rows only after an exact physical stop and preserves task failure, usage and credentials", async () => {
    const f = await fixture(true), before = structuredClone(f.bag);
    expect(await cleanupTaskAxNativeAgent(f.input)).toBe("released");
    const stopped = assertAxControlledBackendStop(taskFromRow(f.bag.row), f.bag.control);
    expect(stopped).toMatchObject({ reason: "backend_stopped_after_failed_auto_review", state: "ACKNOWLEDGED", authRefresh: "server_owned" });
    expect(f.input.store.revokeProxyTaskTokens).toHaveBeenCalledWith({ taskId: f.taskId });
    expect(f.adapter.terminate).toHaveBeenCalledWith(stopped.ref, stopped.identity);
    expect(f.bag.rows).toEqual([]);
    expect(f.bag.credential).toEqual(before.credential);
    expect(f.bag.usage).toBe(2);
    expect(f.bag.row.status).toBe("FAILED");
    expect(f.bag.row.payloadJson.axNativeResult).toBeUndefined();
    expect(f.bag.row.runnerExecutionJson).toEqual(before.row.runnerExecutionJson);
    expect(f.bag.control).toEqual(before.control);
    expect(Object.values(f.guest).every(fn => fn.mock.calls.length === 0)).toBe(true);
    const task = taskFromRow({ ...f.bag.row, runOwner: "ax-retirement-synthetic" });
    expect(createTaskControlledRetirementAttestation(task, f.bag.control)).toMatchObject({ stopHash: stopped.hash });
  });

  it("settles a lost reply through the same operation receipt without replaying stop", async () => {
    const f = await fixture(true), terminate = f.adapter.terminate;
    f.adapter.terminate = vi.fn(async (ref, identity) => { await terminate(ref, identity); throw Error("synthetic lost ACK"); });
    await expect(cleanupTaskAxNativeAgent(f.input)).rejects.toThrow("synthetic lost ACK");
    const marker = f.bag.row.payloadJson.runnerControlledBackendStop;
    expect(marker.state).toBe("UNKNOWN");
    expect(f.bag.rows).toHaveLength(2);
    expect(await cleanupTaskAxNativeAgent(f.input)).toBe("released");
    expect(f.adapter.inspect).toHaveBeenCalledOnce();
    expect(f.adapter.terminate).toHaveBeenCalledOnce();
    expect(f.adapter.readReceipt).toHaveBeenCalledWith(marker.ref, marker.identity);
    expect(f.bag.rows).toEqual([]);
  });

  it.each(["worker lookup unavailable", "different turn", "native credential", "writer task", "live session", "sync concurrent"])(
    "retains both rows and sends no physical stop for %s", async fault => {
      const f = await fixture(true);
      if (fault === "worker lookup unavailable") f.adapter.inspect = vi.fn(async () => { throw Error("synthetic GetWorker unavailable"); });
      if (fault === "different turn") f.bag.control.stateJson.activeTurn.id = "foreign-turn";
      if (fault === "native credential") delete f.bag.row.payloadJson.providerResolved.gateway;
      if (fault === "writer task") f.bag.row.trigger = "SLASH_FIX";
      if (fault === "live session") f.bag.sessions = 1;
      if (fault === "sync concurrent") f.bag.rows[0]!.syncOperationToken = randomUUID();
      await expect(cleanupTaskAxNativeAgent(f.input)).rejects.toThrow();
      expect(f.adapter.terminate).not.toHaveBeenCalled();
      expect(f.bag.row.payloadJson).not.toHaveProperty("runnerControlledBackendStop");
      expect(f.bag.rows).toHaveLength(2);
    },
  );
});
