// Phase 2 2.3-6b-1: reading a source Task's history in its sandbox (readAxSourceSessionHistory): lease, resume, read,
// suspend again, restore.
//
// Mocked module: ../apps/server/src/runtime/ax/session/ax-task-session-history.ts (the reader imports it as "./ax-task-session-history.ts"):
// prepareAxTaskSessionHistory is a spy (its own reads are tests/ax-task-session-history.test.ts). The database is an
// in-memory stand-in shaped like tests/ax-idle-sandbox-suspend.test.ts's, under which the real lease functions
// (ax-credential-reservation.ts claimAxSourceSandboxRead, axSourceSandboxSuspendable, releaseAxSourceSandboxRead) run;
// the PostgreSQL locking and the exclusion against idle suspend, retirement and terminal cleanup are in
// tests/ax-credential-reservation.integration.test.ts. The AX client is a stand-in whose calls are recorded.
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";

const prepare = vi.hoisted(() => vi.fn());
vi.mock("../apps/server/src/runtime/ax/session/ax-task-session-history.ts", async (original) => ({ ...await original<object>(), prepareAxTaskSessionHistory: prepare }));
const { AxSourceSandboxBusyError, AxSourceSandboxUnavailableError, readAxSourceSessionHistory } = await import("../apps/server/src/runtime/ax/session/ax-source-sandbox-read.ts");
const { AX_SOURCE_READ_HEARTBEAT_MS } = await import("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts");

const RESUMED = { status: "resumed", sessionId: "review-session", files: [] };
type PrepareArgs = { guest: { readFile(): unknown }; signal?: AbortSignal };
/** A history read that needs the source's files: without a lease the reader's Guest throws on the first read. */
const reading = (result: unknown) => async (args: PrepareArgs) => { args.guest.readFile(); return result; };
afterEach(() => { prepare.mockReset(); });

function fixture(overrides: { status?: string; phase?: string; executionPhase?: string; sandbox?: boolean; liveClaim?: boolean;
  reservations?: number; sessions?: number } = {}) {
  const taskId = randomUUID();
  const ref = { name: `ci-agent-${createHash("sha256").update(taskId).digest("hex").slice(0, 40)}`, atespace: "synthetic" };
  const previous = { runOwner: "review-worker", runClaimUntil: overrides.liveClaim ? new Date(Date.now() + 60_000) : new Date(Date.now() - 1_000) };
  const row: any = { id: taskId, status: overrides.status ?? "COMPLETED", agent: "codex", trigger: "SLASH_REVIEW", dedupeKey: taskId,
    projectId: 1, projectPath: "synthetic/project", mergeRequestIid: 57, issueIid: null, sourceBranch: "feature", targetBranch: "main", sourceProjectId: null,
    generation: 1, headSha: "a".repeat(40), workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-57", triggerActorJson: { gitlabUserId: 7, username: "alice" },
    approvalActorJson: null, createdAt: new Date(Date.now() - 10 * 60_000), completedAt: new Date(Date.now() - 5 * 60_000), ...previous,
    runnerExecutionJson: { backend: "ax", revision: 3, phase: overrides.executionPhase ?? "exited", exitCode: 0, processId: "synthetic-process", offsets: { stdout: 0, stderr: 0 },
      execution: { task: ref, executionId: "agent-synthetic", requestHash: "b".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" } },
    payloadJson: overrides.sandbox === false ? {} : { runnerSandbox: { version: 1, backend: "ax", ...ref, image: `runner@sha256:${"c".repeat(64)}` } } };
  const bag = { row, reservations: overrides.reservations ?? 0, sessions: overrides.sessions ?? 0, renewals: 0 };
  const tx: any = {
    $queryRaw: async (query: { sql: string }) => query.sql.includes("clock_timestamp()") ? [{ now: new Date() }]
      : query.sql.includes('FROM "Task"') ? [{ id: taskId }] : [],
    task: { findUnique: async () => structuredClone(bag.row),
      update: async ({ data }: any) => { Object.assign(bag.row, structuredClone(data)); return structuredClone(bag.row); },
      updateMany: async ({ where, data }: any) => {
        if (where.id !== bag.row.id || where.runOwner !== bag.row.runOwner ||
            (where.runClaimUntil?.gt && !(bag.row.runClaimUntil > where.runClaimUntil.gt))) return { count: 0 };
        if (where.runClaimUntil?.gt) bag.renewals++;
        Object.assign(bag.row, structuredClone(data)); return { count: 1 };
      } },
    axCredentialReservation: { count: async () => bag.reservations },
    agentSession: { count: async () => bag.sessions }, axSessionRuntime: { count: async () => 0 },
  };
  const db: any = { ...tx, $transaction: async (fn: any) => fn(tx) };
  const phases = [overrides.phase ?? "Suspended"];
  let phase = phases[0]!;
  const client = {
    getTask: vi.fn(async () => (phase === "absent" ? undefined : { status: { phase } }) as any),
    resumeTask: vi.fn(async () => { phase = "Running"; return { status: { phase } } as any; }),
    waitForReady: vi.fn(async () => ({ status: { phase } }) as any),
    suspendTask: vi.fn(async () => { phase = "Suspended"; return { status: { phase } } as any; }),
  };
  const logs: string[] = [];
  const view = { id: "view-task", agent: "codex", project: { id: 1 }, mergeRequest: { iid: 57 } } as unknown as Task;
  const input = { db, client, timeoutMs: 1_000, retryDelayMs: 0, busyWaitMs: 0, log: (message: string) => { logs.push(message); },
    store: { getTask: vi.fn() }, guest: { readFile: vi.fn() } as never, task: view, sourceTaskId: taskId, credentialId: "credential-a",
    workspace: "/workspace/view", currentSecrets: [] as string[] };
  return { bag, client, input, logs, previous, ref, setPhase: (value: string) => { phase = value; } };
}

describe("readAxSourceSessionHistory (2.3-6b-1)", () => {
  it("leases the source, resumes its suspended sandbox, reads, suspends it again and restores the claim exactly", async () => {
    const f = fixture();
    let ownerDuringRead: string | undefined;
    prepare.mockImplementation(async (args: PrepareArgs) => {
      args.guest.readFile();
      ownerDuringRead = f.bag.row.runOwner;
      expect(args.guest).toBe(f.input.guest);
      expect(args.signal?.aborted).toBe(false);
      return RESUMED;
    });
    expect(await readAxSourceSessionHistory(f.input)).toBe(RESUMED);
    // Once without the sandbox (it needed a read), once with it.
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(ownerDuringRead).toMatch(/^ax-history-read-/);
    expect(f.client.resumeTask).toHaveBeenCalledWith(f.ref, expect.objectContaining({ timeoutMs: 1_000 }));
    expect(f.client.waitForReady).toHaveBeenCalledOnce();
    expect(f.client.suspendTask).toHaveBeenCalledWith(f.ref, { timeoutMs: 1_000 });
    expect({ runOwner: f.bag.row.runOwner, runClaimUntil: f.bag.row.runClaimUntil }).toEqual(f.previous);
    expect(f.logs).toEqual([]);
  });

  it("reads a running sandbox as it is: no resume, no suspend", async () => {
    const f = fixture({ phase: "Running" });
    prepare.mockImplementation(reading(RESUMED));
    expect(await readAxSourceSessionHistory(f.input)).toBe(RESUMED);
    expect(f.client.resumeTask).not.toHaveBeenCalled();
    expect(f.client.suspendTask).not.toHaveBeenCalled();
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);
  });

  it("returns what the history reader decides without reading, never leasing, resuming or suspending the source for it", async () => {
    const f = fixture();
    const fresh = { status: "fresh", reason: "source_credential_differs", files: [] };
    prepare.mockResolvedValue(fresh);
    expect(await readAxSourceSessionHistory(f.input)).toBe(fresh);
    expect(prepare).toHaveBeenCalledOnce();
    expect(f.client.getTask).not.toHaveBeenCalled();
    expect({ runOwner: f.bag.row.runOwner, runClaimUntil: f.bag.row.runClaimUntil }).toEqual(f.previous);
  });

  it("throws what the history reader refuses without reading (another merge request's source), never touching that sandbox", async () => {
    const f = fixture();
    prepare.mockRejectedValue(new Error("AX task session history source is invalid or its identity changed"));
    await expect(readAxSourceSessionHistory(f.input)).rejects.toThrow("AX task session history source is invalid or its identity changed");
    expect(f.client.getTask).not.toHaveBeenCalled();
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);
  });

  it.each([
    ["not finished", { status: "RUNNING" }],
    ["without a sandbox", { sandbox: false }],
    ["with an execution that has not exited", { executionPhase: "running" }],
  ])("never leases a source %s that still looks readable: no exited execution to read", async (_name, overrides) => {
    const f = fixture(overrides);
    prepare.mockImplementation(reading(RESUMED));
    expect(await readAxSourceSessionHistory(f.input)).toEqual({ status: "fresh", reason: "source_execution_not_confirmed", files: [] });
    expect(f.client.getTask).not.toHaveBeenCalled();
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);
  });

  it("throws AxSourceSandboxBusyError once its wait is over while another claim holds the source, never reading it", async () => {
    const f = fixture({ liveClaim: true });
    prepare.mockImplementation(reading(RESUMED));
    const read = readAxSourceSessionHistory(f.input);
    await expect(read).rejects.toBeInstanceOf(AxSourceSandboxBusyError);
    await expect(read).rejects.toThrow("AX source sandbox is busy: another claim holds the source task");
    expect(prepare).toHaveBeenCalledOnce();
    expect(f.client.getTask).not.toHaveBeenCalled();
    expect({ runOwner: f.bag.row.runOwner, runClaimUntil: f.bag.row.runClaimUntil }).toEqual(f.previous);
  });

  it("waits out a sandbox being suspended: releases, tries again within its wait and reads once it can", async () => {
    const f = fixture({ phase: "Running" });
    f.client.getTask.mockImplementationOnce(async () => ({ status: { phase: "Suspending" } }));
    prepare.mockImplementation(reading(RESUMED));
    expect(await readAxSourceSessionHistory({ ...f.input, busyWaitMs: 60_000 })).toBe(RESUMED);
    expect(f.client.getTask).toHaveBeenCalledTimes(2);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);
  });

  it.each([
    ["tries again 5 min 59 s in", 5 * 60_000 + 59_000, true],
    ["gives up 6 min 1 s in", 6 * 60_000 + 1_000, false],
  ])("waits an idle suspend's claim (1 min) plus its suspend (min(timeoutMs, 5 min)) by default: %s", async (_name, elapsed, reads) => {
    const f = fixture({ phase: "Running" });
    let current = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => current);
    // The deadline is set before the first look at the sandbox; from that look on, `elapsed` has passed.
    f.client.getTask.mockImplementationOnce(async () => { current += elapsed; return { status: { phase: "Suspending" } }; });
    prepare.mockImplementation(reading(RESUMED));
    try {
      const read = readAxSourceSessionHistory({ ...f.input, busyWaitMs: undefined, timeoutMs: 10 * 60_000 });
      if (reads) expect(await read).toBe(RESUMED);
      else await expect(read).rejects.toThrow("AX source sandbox is busy: sandbox is Suspending");
    } finally { now.mockRestore(); }
  });

  it.each([["Failed"], ["Terminating"], ["absent"]])("reports a sandbox that is %s as unavailable at once, without waiting", async (phase) => {
    const f = fixture({ phase });
    prepare.mockImplementation(reading(RESUMED));
    await expect(readAxSourceSessionHistory({ ...f.input, busyWaitMs: 60_000 })).rejects.toBeInstanceOf(AxSourceSandboxUnavailableError);
    expect(f.client.getTask).toHaveBeenCalledOnce();
    expect(f.client.resumeTask).not.toHaveBeenCalled();
    expect(f.client.suspendTask).not.toHaveBeenCalled();
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);
  });

  it("retries a failed resume as busy, suspending what it may have resumed", async () => {
    const f = fixture();
    f.client.resumeTask.mockRejectedValueOnce(new Error("resume deadline exceeded"));
    prepare.mockImplementation(reading(RESUMED));
    expect(await readAxSourceSessionHistory({ ...f.input, busyWaitMs: 60_000 })).toBe(RESUMED);
    expect(f.client.resumeTask).toHaveBeenCalledTimes(2);
    // Still Suspended after the failed resume: nothing to suspend then; once after the read.
    expect(f.client.suspendTask).toHaveBeenCalledOnce();
    expect(f.logs.join("\n")).toContain("not suspended again now: it is Suspended");
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);

    const late = fixture();
    late.client.resumeTask.mockRejectedValue(new Error("resume deadline exceeded"));
    prepare.mockImplementation(reading(RESUMED));
    await expect(readAxSourceSessionHistory(late.input)).rejects.toThrow("AX source sandbox is busy: resume failed: resume deadline exceeded");
  });

  it("suspends again a sandbox an earlier try resumed, even when a later try finds it Running", async () => {
    const f = fixture();
    // The first try's resume gives up while AX goes on resuming, and its suspend is not confirmed.
    f.client.resumeTask.mockImplementationOnce(async () => { f.setPhase("Running"); throw new Error("resume deadline exceeded"); });
    f.client.suspendTask.mockResolvedValueOnce({ status: { phase: "Running" } });
    prepare.mockImplementation(reading(RESUMED));
    expect(await readAxSourceSessionHistory({ ...f.input, busyWaitMs: 60_000 })).toBe(RESUMED);
    expect(f.client.resumeTask).toHaveBeenCalledOnce();
    // Once after the failed try, once after the read that found it Running.
    expect(f.client.suspendTask).toHaveBeenCalledTimes(2);
    expect((await f.client.getTask())?.status.phase).toBe("Suspended");
  });

  it("sends no suspend to a sandbox AX is still moving after a failed resume: left to a later try that finds it Running", async () => {
    const f = fixture();
    f.client.resumeTask.mockImplementationOnce(async () => { f.setPhase("Pending"); throw new Error("resume deadline exceeded"); });
    prepare.mockImplementation(reading(RESUMED));
    await expect(readAxSourceSessionHistory(f.input)).rejects.toThrow("AX source sandbox is busy: resume failed: resume deadline exceeded");
    expect(f.client.suspendTask).not.toHaveBeenCalled();
    expect(f.logs.join("\n")).toContain("not suspended again now: it is Pending");
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);
  });

  it.each([
    ["a credential reservation", { reservations: 1 }],
    ["an open Session", { sessions: 1 }],
  ])("reads despite %s but leaves the resumed sandbox running for it", async (_name, overrides) => {
    const f = fixture(overrides);
    prepare.mockImplementation(reading(RESUMED));
    expect(await readAxSourceSessionHistory(f.input)).toBe(RESUMED);
    expect(f.client.suspendTask).not.toHaveBeenCalled();
    expect(f.logs.join("\n")).toContain("left running: it is in use or the read's lease lapsed");
  });

  it("only logs a suspend that is not confirmed: the history read stands", async () => {
    const f = fixture();
    f.client.suspendTask.mockResolvedValueOnce({ status: { phase: "Running" } });
    prepare.mockImplementation(reading(RESUMED));
    expect(await readAxSourceSessionHistory(f.input)).toBe(RESUMED);
    expect(f.logs.join("\n")).toContain("was not suspended again: it is Running");
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);
  });

  it("suspends again and releases when the read itself throws, and passes the error on", async () => {
    const f = fixture();
    prepare.mockImplementation(async (args: PrepareArgs) => {
      args.guest.readFile();
      throw new Error("AX Session history manifest cannot be validated");
    });
    await expect(readAxSourceSessionHistory(f.input)).rejects.toThrow("AX Session history manifest cannot be validated");
    expect(f.client.suspendTask).toHaveBeenCalledOnce();
    expect(f.bag.row.runOwner).toBe(f.previous.runOwner);
  });

  it("logs a lease that lapsed before its release and leaves the newer claim alone", async () => {
    const f = fixture({ phase: "Running" });
    prepare.mockImplementation(async (args: PrepareArgs) => { args.guest.readFile(); f.bag.row.runOwner = "ax-retirement-newer"; return RESUMED; });
    expect(await readAxSourceSessionHistory(f.input)).toBe(RESUMED);
    expect(f.bag.row.runOwner).toBe("ax-retirement-newer");
    expect(f.logs.join("\n")).toContain("its lease had already lapsed when released");
  });

  it("renews its lease while reading; once it is lost it stops the read, leaves the sandbox running and reports busy", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const f = fixture();
      let readSignal: AbortSignal | undefined;
      prepare.mockImplementation(async (args: PrepareArgs) => {
        args.guest.readFile();
        readSignal = args.signal;
        return new Promise((_resolve, reject) => args.signal!.addEventListener("abort", () => reject(args.signal!.reason), { once: true }));
      });
      const outcome = readAxSourceSessionHistory(f.input).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(AX_SOURCE_READ_HEARTBEAT_MS);
      expect(f.bag.renewals).toBe(1);
      expect(readSignal?.aborted).toBe(false);
      // Retirement (or cleanup) took the row after the lease lapsed.
      f.bag.row.runOwner = "ax-retirement-other";
      await vi.advanceTimersByTimeAsync(AX_SOURCE_READ_HEARTBEAT_MS);
      const error = await outcome;
      expect(error).toBeInstanceOf(AxSourceSandboxBusyError);
      expect((error as Error).message).toBe("AX source sandbox is busy: the read lost its lease");
      expect(readSignal?.aborted).toBe(true);
      // Not suspended under the new owner: only logged.
      expect(f.client.suspendTask).not.toHaveBeenCalled();
      expect(f.logs.join("\n")).toContain("left running: it is in use or the read's lease lapsed");
      expect(f.bag.row.runOwner).toBe("ax-retirement-other");
    } finally { vi.useRealTimers(); }
  });
});

describe("readAxSourceSessionHistory's only production caller is the Worker's AX review view resume (2.3-6b-3)", () => {
  it("is referenced in apps/server/src by its own file and worker.ts only", () => {
    const root = new URL("../apps/server/src/", import.meta.url).pathname;
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts"));
    const callers = files.filter((file) => file !== path.join("runtime", "ax", "session", "ax-source-sandbox-read.ts") && readFileSync(path.join(root, file), "utf8").includes("readAxSourceSessionHistory"));
    expect(callers).toEqual(["worker.ts"]);
  });
});
