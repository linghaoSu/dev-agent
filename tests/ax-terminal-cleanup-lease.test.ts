import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AX_TERMINAL_CLEANUP_LEASE_MS, axNativeCredentialKey, claimAxSandboxIdleSuspend, claimAxSandboxRetirement, claimAxTerminalCleanup,
  renewAxTerminalCleanup } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { cleanupTaskAxNativeAgent } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { prepareAxCredentialFiles } from "../apps/server/src/runtime/ax/credentials/ax-credential-files.ts";
import { taskFromRow } from "../apps/server/src/prisma-store.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { inertSecretRedactor } from "../packages/shared/src/secret-redaction.ts";

// Leases are judged by PostgreSQL's clock_timestamp(), not this process's clock
// (!145 review). This in-memory model answers clock_timestamp() with its own
// `dbNow`, deliberately skewed from Date.now(). The terminal cleanup caller's
// slow-Guest renewal tests are at the end of this file.
function fixture(skewMs: number) {
  const taskId = randomUUID();
  const row: any = { id: taskId, status: "CANCELLED", agent: "codex", trigger: "SLASH_REVIEW", dedupeKey: taskId,
    projectId: 1, projectPath: "synthetic/project", mergeRequestIid: null, issueIid: null, sourceBranch: null, targetBranch: null, sourceProjectId: null,
    generation: null, headSha: null, workspacePath: null, triggerActorJson: null, approvalActorJson: null,
    createdAt: new Date(), completedAt: new Date(), runOwner: null, runClaimUntil: null,
    runnerExecutionJson: { backend: "ax", revision: 3, phase: "exited", execution: { task: { name: "task-1", atespace: "ci-agent" }, executionId: "agent-1",
      requestHash: "0".repeat(64), requestPath: "/workspace/input/request.json", directory: "/workspace/runtime/.ci-agent/executions/agent-1" },
      processId: "process-1", exitCode: 0, offsets: { stdout: 0, stderr: 0 } },
    payloadJson: { providerResolved: { actual: "default", nativeMethod: "apiKey" } } };
  const state = { row, dbNow: new Date(Date.now() + skewMs), sql: [] as string[] };
  const matches = (value: any, where: any): boolean => Object.entries(where).every(([key, expected]: [string, any]) => {
    if (key === "OR") return expected.some((test: any) => matches(value, test));
    if (key === "runnerExecutionJson") return value.runnerExecutionJson?.backend === expected.equals;
    if (expected && typeof expected === "object" && "in" in expected) return expected.in.includes(value[key]);
    if (expected && typeof expected === "object" && "gt" in expected) return !!value[key] && value[key] > expected.gt;
    if (expected && typeof expected === "object" && "lte" in expected) return !!value[key] && value[key] <= expected.lte;
    return value[key] === expected;
  });
  const db: any = {
    async $queryRaw(query: { sql?: string } | TemplateStringsArray) {
      const text = "sql" in query && typeof query.sql === "string" ? query.sql : String(query);
      state.sql.push(text);
      if (text.includes("clock_timestamp()")) return [{ now: new Date(state.dbNow) }];
      if (text.includes('FROM "Task"')) return [{ id: state.row.id }];
      return [];
    },
    task: { findUnique: async () => structuredClone(state.row),
      update: async ({ data }: any) => { Object.assign(state.row, structuredClone(data)); return structuredClone(state.row); },
      updateMany: async ({ where, data }: any) => {
        if (!matches(state.row, where)) return { count: 0 };
        Object.assign(state.row, structuredClone(data)); return { count: 1 };
      } },
  };
  db.$transaction = async (fn: any) => { const snapshot = structuredClone(state.row); try { return await fn(db); } catch (e) { state.row = snapshot; throw e; } };
  return { state, db, taskId };
}

const HOUR = 3_600_000;

describe("AX terminal cleanup lease by the database clock", () => {
  it("grants the lease from the database time, not this process's time", async () => {
    const f = fixture(HOUR);
    const claimed = await claimAxTerminalCleanup(f.db, f.taskId);
    expect(claimed?.runOwner).toMatch(/^ax-cleanup-/);
    expect(f.state.row.runClaimUntil).toEqual(new Date(f.state.dbNow.getTime() + AX_TERMINAL_CLEANUP_LEASE_MS));
    expect(f.state.sql.some(sql => sql.includes('FROM "Task"') && sql.includes("FOR UPDATE"))).toBe(true);
  });

  it("does not take over a lease that is live by the database clock even if this process's clock says it expired", async () => {
    const f = fixture(-HOUR);
    f.state.row.runOwner = "ax-cleanup-other"; f.state.row.runClaimUntil = new Date(f.state.dbNow.getTime() + 1_000);
    expect(await claimAxTerminalCleanup(f.db, f.taskId)).toBeUndefined();
    expect(f.state.row.runOwner).toBe("ax-cleanup-other");
  });

  it("takes over a lease that expired by the database clock even if this process's clock says it is live", async () => {
    const f = fixture(HOUR);
    f.state.row.runOwner = "ax-cleanup-other"; f.state.row.runClaimUntil = new Date(f.state.dbNow.getTime() - 1_000);
    expect(Date.now()).toBeLessThan(f.state.row.runClaimUntil.getTime());
    expect((await claimAxTerminalCleanup(f.db, f.taskId))?.runOwner).not.toBe("ax-cleanup-other");
  });

  it("renews only the exact owner's live lease, from the database time, inside a locked transaction", async () => {
    const f = fixture(HOUR), owner = "ax-cleanup-owner";
    f.state.row.runOwner = owner; f.state.row.runClaimUntil = new Date(f.state.dbNow.getTime() + 5_000);
    expect(await renewAxTerminalCleanup(f.db, { taskId: f.taskId, cleanupStatus: "CANCELLED", runOwner: owner })).toBe(true);
    expect(f.state.row.runClaimUntil).toEqual(new Date(f.state.dbNow.getTime() + AX_TERMINAL_CLEANUP_LEASE_MS));
    expect(f.state.sql.some(sql => sql.includes("FOR UPDATE"))).toBe(true);
    expect(await renewAxTerminalCleanup(f.db, { taskId: f.taskId, cleanupStatus: "CANCELLED", runOwner: "ax-cleanup-other" })).toBe(false);
    // Expired by the database clock, although this process's clock (an hour behind) still sees it live.
    f.state.row.runClaimUntil = new Date(f.state.dbNow.getTime() - 1_000);
    expect(await renewAxTerminalCleanup(f.db, { taskId: f.taskId, cleanupStatus: "CANCELLED", runOwner: owner })).toBe(false);
  });

  it("grants and renews the lease for a FAILED task too, and still refuses a COMPLETED or RUNNING one (D-72 MR-2)", async () => {
    const failed = fixture(0);
    failed.state.row.status = "FAILED";
    const claimed = await claimAxTerminalCleanup(failed.db, failed.taskId);
    expect(claimed).toMatchObject({ status: "FAILED" });
    expect(await renewAxTerminalCleanup(failed.db, { taskId: failed.taskId, cleanupStatus: "FAILED", runOwner: claimed!.runOwner! })).toBe(true);
    for (const status of ["COMPLETED", "RUNNING"]) {
      const other = fixture(0);
      other.state.row.status = status;
      expect(await claimAxTerminalCleanup(other.db, other.taskId)).toBeUndefined();
      expect(other.state.row.runOwner).toBeNull();
    }
  });

  it.each([["retirement", claimAxSandboxRetirement], ["idle suspend", claimAxSandboxIdleSuspend]] as const)(
    "rejects a %s cutoff later than the database time even if it is in this process's past", async (_name, claim) => {
      const f = fixture(-HOUR);
      const cutoff = new Date(Date.now() - HOUR / 2);
      await expect(claim(f.db, f.taskId, cutoff)).rejects.toThrow(/cutoff/);
      expect(f.state.row.runOwner).toBeNull();
    });
});

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

// In-memory Prisma model for the terminal cleanup caller; PostgreSQL locking is
// covered by tests/ax-credential-reservation.integration.test.ts. Its database
// clock follows the (faked) process clock so a lease can visibly run out.
async function cleanupFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "ax-cleanup-lease-")); directories.push(root);
  const original = Buffer.from('{"tokens":{"refresh_token":"synthetic-secret"}}');
  // Enforce: the task's resolved credential lives in its own directory under
  // CREDENTIALS_ROOT, and its reservation key names that credential.
  const credentialDir = path.join(root, "selected");
  await mkdir(credentialDir);
  await writeFile(path.join(credentialDir, "auth.json"), original);
  const config = { ...loadConfig({ CODEX_HOME: root }), credentialsRoot: root,
    credentialsRootHost: "/host/credentials" };
  const injection = { credentialId: "selected", agent: "codex" as const, method: "apikey" as const,
    hostDir: "/host/credentials/selected", serverDir: credentialDir };
  const taskId = randomUUID(), executionId = "agent-1";
  const credentials = await prepareAxCredentialFiles({ config, agent: "codex", injection, executionRoot: "/workspace/runtime", executionId, actualProvider: "default" });
  const raw = Buffer.from(JSON.stringify({ version: 1, executionId, env: { CI_AGENT_RUNNER_AGENT: "codex", ...credentials.env },
    files: credentials.privateFiles.map(entry => ({ path: entry.path, content: Buffer.from(entry.content).toString("base64") })) }));
  const execution = { task: { name: "task-1", atespace: "ci-agent" }, executionId, requestHash: createHash("sha256").update(raw).digest("hex"),
    requestPath: "/workspace/input/request.json", directory: `/workspace/runtime/.ci-agent/executions/${executionId}` };
  const row: any = { id: taskId, status: "CANCELLED", agent: "codex", trigger: "SLASH_REVIEW", dedupeKey: taskId,
    projectId: 1, projectPath: "synthetic/project", mergeRequestIid: null, issueIid: null, sourceBranch: null, targetBranch: null, sourceProjectId: null,
    generation: null, headSha: null, workspacePath: null, triggerActorJson: null, approvalActorJson: null,
    createdAt: new Date(), completedAt: new Date(), runOwner: null, runClaimUntil: null,
    runnerExecutionJson: { backend: "ax", revision: 3, phase: "exited", execution, processId: "process-1", exitCode: 0, offsets: { stdout: 0, stderr: 0 } },
    payloadJson: { providerResolved: { actual: "default", nativeMethod: "apiKey", credentialId: "selected" } } };
  const bag = { row, renewals: 0, rows: [{ backend: "ax", key: axNativeCredentialKey("codex", "selected"), token: randomUUID(), taskId, attemptId: executionId,
    executionJson: structuredClone(execution), syncComplete: false, syncOperationToken: null as string | null }] };
  const matches = (value: any, where: any): boolean => Object.entries(where).every(([key, expected]: [string, any]) => {
    if (key === "OR") return expected.some((test: any) => matches(value, test));
    if (key === "runnerExecutionJson") return value.runnerExecutionJson?.backend === expected.equals;
    if (expected && typeof expected === "object" && "in" in expected) return expected.in.includes(value[key]);
    if (expected && typeof expected === "object" && "gt" in expected) return !!value[key] && value[key] > expected.gt;
    if (expected && typeof expected === "object" && "lte" in expected) return !!value[key] && value[key] <= expected.lte;
    return value[key] === expected;
  });
  const reservation = (key: string) => bag.rows.find(entry => entry.key === key);
  const db: any = {
    async $queryRaw(query: { sql?: string } | TemplateStringsArray) {
      const text = "sql" in query && typeof query.sql === "string" ? query.sql : String(query);
      if (text.includes("clock_timestamp()")) return [{ now: new Date() }];
      if (text.includes('FROM "Task"')) return [{ id: bag.row.id }];
      return [];
    },
    task: { findUnique: async () => structuredClone(bag.row),
      update: async ({ data }: any) => { Object.assign(bag.row, structuredClone(data)); return structuredClone(bag.row); },
      updateMany: async ({ where, data }: any) => {
        if (!matches(bag.row, where)) return { count: 0 };
        if (where.runClaimUntil?.gt && Object.keys(data).length === 1 && data.runClaimUntil) bag.renewals++;
        Object.assign(bag.row, structuredClone(data)); return { count: 1 };
      } },
    axCredentialReservation: { findMany: async () => structuredClone(bag.rows),
      findUnique: async ({ where }: any) => structuredClone(reservation(where.key)) ?? null,
      update: async ({ where, data }: any) => Object.assign(reservation(where.key)!, structuredClone(data)),
      updateMany: async ({ where, data }: any) => {
        const found = bag.rows.filter(entry => matches(entry, where));
        found.forEach(entry => Object.assign(entry, structuredClone(data))); return { count: found.length };
      },
      delete: async ({ where }: any) => { const found = reservation(where.key)!; bag.rows = bag.rows.filter(entry => entry !== found); return found; } },
  };
  db.$transaction = async (fn: any) => { const snapshot = structuredClone(bag); try { return await fn(db); } catch (e) { Object.assign(bag, snapshot); throw e; } };
  let started!: () => void, release!: () => void, slow = true;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const guest = { stopProcess: vi.fn(), startProcess: vi.fn(), getProcess: vi.fn(),
    readFile: vi.fn(async function* (_task: unknown, filename: string) {
      if (filename === execution.requestPath) {
        if (slow) { slow = false; started(); await released; }
        yield raw;
      } else if (filename === `${execution.directory}/private/.codex/auth.json`) yield original;
      else throw Object.assign(new Error("not found"), { code: 5 });
    }) };
  const store: any = { getTask: async () => taskFromRow(structuredClone(bag.row)), redactStoredTaskText: async () => ({ logScanTruncated: false }),
    getCredential: async (id: string) => id === "selected" ? { id, agent: "codex", method: "apikey", storageDir: "selected" } : undefined };
  const input: any = { store, db, config, guest, taskId, timeoutMs: 1000, redactor: inertSecretRedactor };
  return { bag, input, reading, release };
}

describe("AX terminal cleanup caller lease", () => {
  it("renews its claim while a slow Guest read outlives one lease and then releases the reservation", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = await cleanupFixture();
    const cleanup = cleanupTaskAxNativeAgent(f.input);
    await f.reading;
    // 100s of wall time: past the 60s lease granted at claim.
    for (let step = 0; step < 5; step++) await vi.advanceTimersByTimeAsync(20_000);
    f.release();
    expect(await cleanup).toBe("released");
    expect(f.bag.renewals).toBeGreaterThanOrEqual(4);
    expect(f.bag.rows).toHaveLength(0);
    expect(f.bag.row).toMatchObject({ status: "CANCELLED", runOwner: null, runClaimUntil: null });
  });

  it("aborts cleanup and keeps the reservation when renewal matches no row", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = await cleanupFixture();
    const settled = cleanupTaskAxNativeAgent(f.input).catch((error: unknown) => error);
    await f.reading;
    // Another cleanup owner took over the lease.
    f.bag.row.runOwner = "ax-cleanup-other"; f.bag.row.runClaimUntil = new Date(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(20_000);
    f.release();
    expect(((await settled) as Error).message).toBe("AX terminal cleanup lost its claim");
    expect(f.bag.rows).toHaveLength(1);
    expect(f.bag.rows[0]).toMatchObject({ syncComplete: false, syncOperationToken: null });
    expect(f.bag.row.runOwner).toBe("ax-cleanup-other");
  });
});
