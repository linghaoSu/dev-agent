import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { AxSessionCheckpoint } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { createTaskRedactor } from "../packages/shared/src/index.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { prepareAxSessionWorkspace } from "../apps/server/src/runtime/ax/session/workspace.ts";
import { measureAxSessionStartupPhase, type AxSessionStartupTiming } from "../apps/server/src/runtime/ax/session/oauth.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

describe("AX Session workspace initialization", () => {
  let temporary: string;
  let bundle: string;
  let gitlab: string;
  let headSha: string;
  const secret = "synthetic-workspace-token";

  beforeAll(async () => {
    temporary = await realpath(await mkdtemp(path.join(tmpdir(), "ax-session-workspace-")));
    bundle = path.join(temporary, "workspace.mjs");
    execFileSync(process.execPath, ["scripts/bundle-ax-workspace.mjs", bundle]);
    gitlab = path.join(temporary, "gitlab");
    const seed = path.join(temporary, "seed");
    await mkdir(path.join(gitlab, "group"), { recursive: true });
    await mkdir(seed);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: seed, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "fixture"); git("config", "user.email", "fixture@example.com");
    await writeFile(path.join(seed, "fixture.txt"), "synthetic repository");
    git("add", "."); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
    git("branch", "feature");
    git("clone", "-q", "--bare", seed, path.join(gitlab, "group/project.git"));
    headSha = git("rev-parse", "HEAD");
  });
  afterAll(async () => { if (temporary) await rm(temporary, { recursive: true, force: true }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function fixture(elapse = (_durationMs: number) => {}, suspended = false, image = "fixture-image") {
    const localWorkspace = path.join(temporary, randomUUID(), "workspace");
    await mkdir(localWorkspace, { recursive: true });
    const local = (value: string) => (value === "/workspace" ? localWorkspace : value.replaceAll("/workspace/", `${localWorkspace}/`))
      .replaceAll("/opt/ci-agent/ax-workspace.mjs", bundle);
    const virtual = (value: string) => value.replaceAll(localWorkspace, "/workspace");
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_FIX", agent: "codex", project: { id: 101, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 7, title: "fixture", sourceBranch: "feature", targetBranch: "main" }, payload: {} });
    await store.updateTask(task.id, { status: "COMPLETED", headSha, workspacePath: "/business/unchanged" });
    const before = await store.getTask(task.id);
    const session = { id: randomUUID(), taskId: task.id, gitlabUserId: 79, status: "OPEN", expiresAt: new Date(Date.now() + 60_000), workspacePath: null as string | null };
    type Row = { sessionId: string; gitlabUserId: number; runOwner: string; runClaimUntil: Date; checkpointJson: AxSessionCheckpoint };
    let row: Row | undefined;
    const logs: unknown[] = [];
    // Only database transport is substituted: production claim, owner/open
    // fences, checkpoints and workspace execution orchestration run unchanged.
    const db = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db),
      $queryRaw: async (query: { sql: string }) => query.sql.includes("clock_timestamp") ? [{ now: new Date() }]
        : query.sql.includes('FROM "Task"') ? [{ id: task.id, runOwner: null }] : [],
      agentSession: { findUnique: async () => session, update: async ({ data }: { data: Partial<typeof session> }) => {
        elapse(59); return Object.assign(session, data);
      } },
      axSessionRuntime: {
        findUnique: async () => row,
        create: async ({ data }: { data: Row }) => (row = structuredClone(data)),
        update: async ({ data }: { data: Partial<Row> }) => Object.assign(row!, structuredClone(data)),
        updateMany: async ({ where, data }: {
          where: { sessionId: string; runOwner: string; session?: { status: string } }; data: Partial<Row>;
        }) => {
          if (!row || row.sessionId !== where.sessionId || row.runOwner !== where.runOwner ||
              (where.session && session.status !== where.session.status)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      },
      agentLog: { create: async ({ data }: { data: unknown }) => { logs.push(data); return data; } },
    };
    const events: string[] = [];
    let afterInitialize: (() => void) | undefined;
    let loseInitializationReply = false;
    let loseFollowReply = false;
    let initializationExit: number | undefined;
    const initializations = vi.fn();
    const preparations = vi.fn();
    const processResults = new Map<string, number>();
    const guest = {
      startProcess: vi.fn(async (_ref, options) => {
        expect(row).toBeDefined();
        if (options.command[2] === "initialize") {
          elapse(23);
          initializations(options);
          expect(row!.checkpointJson.phase).toBe("prepared");
          expect(options.env).toBeUndefined(); expect(options.stdin).toBeUndefined();
          expect(JSON.stringify(options)).not.toContain(secret);
          events.push("initialize");
          const result = spawnSync(process.execPath, [bundle, ...options.command.slice(2).map(local)], { encoding: "utf8" });
          processResults.set("initializer", initializationExit ?? result.status!);
          if (loseInitializationReply) throw new Error("lost initializer response");
          return { processId: "initializer", state: "PROCESS_STATE_RUNNING", exitCode: 0 };
        }
        elapse(37); preparations(options); events.push("prepare");
        expect(row!.checkpointJson.phase).toBe("starting");
        const execution = row!.checkpointJson.execution;
        const raw = await readFile(local(execution.requestPath), "utf8");
        expect(createHash("sha256").update(raw).digest("hex")).toBe(execution.requestHash);
        const request = JSON.parse(raw);
        const directory = local(execution.directory);
        // Guest execution transport maps virtual paths to this local fixture.
        // Run the actual planned initialize && prepare CLI with real Git/FS.
        await mkdir(path.join(directory, "private"), { mode: 0o700 });
        const result = spawnSync(request.command[0], request.command.slice(1).map(local), {
          cwd: local(request.cwd), env: { ...process.env, HOME: local(request.env.HOME) },
          input: await readFile(path.join(path.dirname(local(execution.requestPath)), request.stdinFile)), encoding: "utf8",
        });
        expect(result.status, result.stderr.replaceAll(secret, "[REDACTED]")).toBe(0);
        for (const source of ["stdout", "stderr"] as const) await writeFile(path.join(directory, `${source}.log`), result[source], { mode: 0o600 });
        await writeFile(path.join(directory, "result.json"), JSON.stringify({ version: 1, executionId: execution.executionId,
          requestHash: execution.requestHash, exitCode: result.status }), { mode: 0o600 });
        processResults.set("preparation", result.status!);
        return { processId: "preparation", state: "PROCESS_STATE_EXITED", exitCode: result.status! };
      }),
      followProcess: vi.fn(async (_ref, processId) => {
        elapse(29);
        if (loseFollowReply) throw new Error("lost initializer follow response");
        if (processId === "initializer") { events.push("initialized"); afterInitialize?.(); }
        return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: processResults.get(processId)! }, offsets: { stdout: 0, stderr: 0 } };
      }),
      writeFile: vi.fn(async (_ref, filename, content) => {
        elapse(31);
        events.push("upload");
        // Model a Guest which auto-creates 0755 parents. mkdir mode does not
        // tighten existing directories, so upload first makes the guard fail.
        await mkdir(path.dirname(local(filename)), { recursive: true, mode: 0o755 });
        await writeFile(local(filename), content, { mode: 0o600 });
      }),
      readFile: async function* (_ref: unknown, filename: string) {
        if (filename.endsWith("result.json")) elapse(41);
        if (filename.endsWith("stdout.log")) elapse(43);
        if (filename.endsWith("stderr.log")) elapse(47);
        if (filename.endsWith("workspace.json")) elapse(53);
        let data: Buffer;
        try { data = await readFile(local(filename)); }
        catch { throw Object.assign(new Error("missing sealed input"), { code: 5 }); }
        if (filename.endsWith("workspace.json")) {
          const receipt = JSON.parse(data.toString()); receipt.workspacePath = virtual(receipt.workspacePath);
          data = Buffer.from(JSON.stringify(receipt));
        }
        yield data;
      },
    } as unknown as AxGuestClient;
    let native: unknown;
    const client = {
      ensureTask: vi.fn(async spec => {
        elapse(11); expect(row!.checkpointJson.phase).toBe("prepared");
        const acknowledged = spec.spec.workerOptIn ? { ...spec, status: { workerOptIn: spec.spec.workerOptIn } } : spec;
        native = acknowledged;
        return suspended ? { ...acknowledged, status: { phase: "Suspended", ...(spec.spec.workerOptIn ? { workerOptIn: spec.spec.workerOptIn } : {}) } } : acknowledged;
      }),
      getTask: vi.fn(async () => { elapse(11); return native; }),
      resumeTask: vi.fn(async () => { elapse(17); }), waitForReady: vi.fn(async () => { elapse(19); return native; }),
    } as unknown as Parameters<typeof prepareAxSessionWorkspace>[0]["client"];
    const input = { db: db as unknown as Parameters<typeof prepareAxSessionWorkspace>[0]["db"], store, client, guest, taskId: task.id, sessionId: session.id, gitlabUserId: 79,
      atespace: "fixture", image, config: { gitlabUrl: gitlab, gitlabToken: secret, defaultBranch: "main" },
      redactor: createTaskRedactor({ secrets: [secret] }), timeoutMs: 10_000 };
    return { input, before, events, session, initializations, preparations, row: () => row!, local,
      afterInitialize: (fn: () => void) => { afterInitialize = fn; }, loseReply: () => { loseInitializationReply = true; },
      loseFollowReply: () => { loseFollowReply = true; },
      failInitialization: () => { initializationExit = 1; }, reclaim: () => { row!.runClaimUntil = new Date(0); } };
  }

  it("initializes private parents before Guest upload and actually prepares the pinned repository", async () => {
    const f = await fixture();
    const result = await prepareAxSessionWorkspace(f.input);
    expect(f.events).toEqual(["initialize", "initialized", "upload", "upload", "prepare"]);
    expect(result.headSha).toBe(headSha);
    expect(result.workspacePath).toBe("/workspace/.ci-agent-runtime/repositories/101-mr-7");
    const directory = f.row().checkpointJson.execution.directory;
    for (const p of ["/workspace/.ci-agent-runtime", "/workspace/.ci-agent-runtime/state", directory, `${directory}/inputs`])
      expect((await stat(f.local(p))).mode & 0o777).toBe(0o700);
    expect(f.row().checkpointJson).toMatchObject({ phase: "exited", exitCode: 0 });
    expect(await f.input.store.getTask(f.input.taskId)).toEqual(f.before);
    const saved = structuredClone(f.row().checkpointJson);
    f.reclaim();
    await prepareAxSessionWorkspace(f.input);
    expect(f.initializations).toHaveBeenCalledTimes(1); expect(f.preparations).toHaveBeenCalledTimes(1);
    expect(f.input.guest.writeFile).toHaveBeenCalledTimes(2);
    expect(f.row().checkpointJson).toEqual(saved);
  });

  it("keeps the server-saved immutable image after a default upgrade without provisioning or preparing again", async () => {
    const image = `fixture/runner@sha256:${"a".repeat(64)}`, f = await fixture(undefined, false, image);
    await prepareAxSessionWorkspace(f.input);
    const saved = structuredClone(f.row().checkpointJson);
    expect(saved.sandboxImage).toBe(image);
    expect(vi.mocked(f.input.client.ensureTask).mock.calls[0]![0].spec.image).toBe(image);
    f.reclaim();
    await prepareAxSessionWorkspace({ ...f.input, image: `fixture/runner@sha256:${"b".repeat(64)}` });
    expect(f.row().checkpointJson).toEqual(saved);
    expect(f.input.client.ensureTask).toHaveBeenCalledOnce(); expect(f.input.client.resumeTask).not.toHaveBeenCalled();
    expect(f.initializations).toHaveBeenCalledOnce(); expect(f.preparations).toHaveBeenCalledOnce();
    expect(f.input.guest.writeFile).toHaveBeenCalledTimes(2);
  });

  it("saves explicit Session placement before provisioning and retains it on recovery after a default changes", async () => {
    const f = await fixture(), marker = "session-capacity-1";
    const ensure = vi.mocked(f.input.client.ensureTask).getMockImplementation()!;
    vi.mocked(f.input.client.ensureTask).mockImplementationOnce(async spec => {
      expect(f.row().checkpointJson.sandboxWorkerOptIn).toBe(marker);
      expect(spec.spec.workerOptIn).toBe(marker);
      return ensure(spec);
    });
    await prepareAxSessionWorkspace({ ...f.input, workerOptIn: marker });
    expect(f.row().checkpointJson.sandboxWorkerOptIn).toBe(marker);
    expect(vi.mocked(f.input.client.ensureTask).mock.calls[0]![0].spec.workerOptIn).toBe(marker);
    const saved = structuredClone(f.row().checkpointJson);
    f.reclaim();
    await prepareAxSessionWorkspace({ ...f.input, workerOptIn: "session-capacity-2" });
    expect(f.row().checkpointJson).toEqual(saved);
    expect(f.input.client.ensureTask).toHaveBeenCalledOnce(); expect(f.input.client.resumeTask).not.toHaveBeenCalled();
    expect(f.initializations).toHaveBeenCalledOnce(); expect(f.preparations).toHaveBeenCalledOnce();
    expect(await f.input.store.getTask(f.input.taskId)).toEqual(f.before);
  });

  it("keeps legacy Session placement empty when a new default is configured", async () => {
    const f = await fixture(); await prepareAxSessionWorkspace(f.input);
    const saved = structuredClone(f.row().checkpointJson); f.reclaim();
    await prepareAxSessionWorkspace({ ...f.input, workerOptIn: "new-session-capacity" });
    expect(Object.hasOwn(f.row().checkpointJson, "sandboxWorkerOptIn")).toBe(false);
    expect(f.row().checkpointJson).toEqual(saved);
    expect(vi.mocked(f.input.client.ensureTask).mock.calls[0]![0].spec.workerOptIn).toBeUndefined();
    expect(f.input.client.ensureTask).toHaveBeenCalledOnce(); expect(f.input.client.resumeTask).not.toHaveBeenCalled();
    expect(f.initializations).toHaveBeenCalledOnce(); expect(f.preparations).toHaveBeenCalledOnce();
  });

  it("rejects a nonempty server placement acknowledgment for a saved legacy Session without reprovisioning or resuming", async () => {
    const f = await fixture(); await prepareAxSessionWorkspace(f.input);
    const saved = structuredClone(f.row().checkpointJson), spec = vi.mocked(f.input.client.ensureTask).mock.calls[0]![0];
    vi.mocked(f.input.client.getTask).mockResolvedValueOnce({ ...spec,
      status: { phase: "Suspended", workerOptIn: "unexpected-capacity" } });
    f.reclaim();
    await expect(prepareAxSessionWorkspace({ ...f.input, workerOptIn: "new-session-capacity" })).rejects.toThrow("placement");
    expect(f.row().checkpointJson).toEqual(saved); expect(Object.hasOwn(saved, "sandboxWorkerOptIn")).toBe(false);
    expect(f.input.client.ensureTask).toHaveBeenCalledOnce(); expect(f.input.client.resumeTask).not.toHaveBeenCalled();
    expect(f.input.client.waitForReady).toHaveBeenCalledOnce(); expect(f.initializations).toHaveBeenCalledOnce();
    expect(f.preparations).toHaveBeenCalledOnce(); expect(f.input.guest.writeFile).toHaveBeenCalledTimes(2);
    expect(await f.input.store.getTask(f.input.taskId)).toEqual(f.before);
  });

  it.each(["placement", "ack"] as const)("rejects fresh Session %s drift before Resume or Guest preparation", async change => {
    const f = await fixture(), marker = "session-capacity-1";
    vi.mocked(f.input.client.ensureTask).mockImplementationOnce(async spec => ({ ...spec,
      spec: { ...spec.spec, ...(change === "placement" ? { workerOptIn: "other-capacity" } : {}) },
      status: { phase: "Suspended", ...(change === "ack" ? {} : { workerOptIn: marker }) } }));
    await expect(prepareAxSessionWorkspace({ ...f.input, workerOptIn: marker })).rejects.toThrow("placement");
    expect(f.row().checkpointJson).toMatchObject({ phase: "prepared", sandboxWorkerOptIn: marker });
    expect(f.input.client.resumeTask).not.toHaveBeenCalled(); expect(f.input.client.waitForReady).not.toHaveBeenCalled();
    expect(f.input.guest.startProcess).not.toHaveBeenCalled(); expect(f.input.guest.writeFile).not.toHaveBeenCalled();
    expect(await f.input.store.getTask(f.input.taskId)).toEqual(f.before);
  });

  it.each(["placement", "ack"] as const)("rejects saved Session %s drift without reprovisioning or resuming", async change => {
    const f = await fixture(), marker = "session-capacity-1";
    await prepareAxSessionWorkspace({ ...f.input, workerOptIn: marker });
    const saved = structuredClone(f.row().checkpointJson), spec = vi.mocked(f.input.client.ensureTask).mock.calls[0]![0];
    vi.mocked(f.input.client.getTask).mockResolvedValueOnce({ ...spec,
      spec: { ...spec.spec, ...(change === "placement" ? { workerOptIn: "other-capacity" } : {}) },
      status: { phase: "Suspended", ...(change === "ack" ? {} : { workerOptIn: marker }) } });
    f.reclaim();
    await expect(prepareAxSessionWorkspace({ ...f.input, workerOptIn: "session-capacity-2" })).rejects.toThrow("placement");
    expect(f.row().checkpointJson).toEqual(saved);
    expect(f.input.client.ensureTask).toHaveBeenCalledOnce(); expect(f.input.client.resumeTask).not.toHaveBeenCalled();
    expect(f.input.client.waitForReady).toHaveBeenCalledOnce(); expect(f.initializations).toHaveBeenCalledOnce();
    expect(f.preparations).toHaveBeenCalledOnce(); expect(f.input.guest.writeFile).toHaveBeenCalledTimes(2);
  });

  it("rejects marked Session placement drift returned by Ready before Guest initialization", async () => {
    const f = await fixture(), marker = "session-capacity-1";
    vi.mocked(f.input.client.waitForReady).mockImplementationOnce(async () => {
      const native = vi.mocked(f.input.client.ensureTask).mock.calls[0]![0];
      return { ...native, status: { workerOptIn: "other-capacity" } };
    });
    await expect(prepareAxSessionWorkspace({ ...f.input, workerOptIn: marker })).rejects.toThrow("placement");
    expect(f.row().checkpointJson).toMatchObject({ phase: "prepared", sandboxWorkerOptIn: marker });
    expect(f.input.guest.startProcess).not.toHaveBeenCalled(); expect(f.input.guest.writeFile).not.toHaveBeenCalled();
  });

  it("rejects invalid Session placement before saving a runtime or contacting native services", async () => {
    const f = await fixture();
    await expect(prepareAxSessionWorkspace({ ...f.input, workerOptIn: "bad/value" })).rejects.toThrow("Kubernetes label value");
    expect(f.row()).toBeUndefined(); expect(f.input.client.ensureTask).not.toHaveBeenCalled();
    expect(f.input.client.getTask).not.toHaveBeenCalled(); expect(f.input.guest.startProcess).not.toHaveBeenCalled();
  });

  it("keeps legacy checkpoints unpinned and uses only the explicit old immutable image after a default upgrade", async () => {
    const image = `fixture/runner@sha256:${"a".repeat(64)}`, f = await fixture(undefined, false, image);
    await prepareAxSessionWorkspace(f.input);
    // Model a pre-upgrade database record, not a production checkpoint update.
    delete f.row().checkpointJson.sandboxImage;
    const saved = structuredClone(f.row().checkpointJson), upgraded = `fixture/runner@sha256:${"b".repeat(64)}`;
    f.reclaim();
    await expect(prepareAxSessionWorkspace({ ...f.input, image: upgraded })).rejects.toThrow("configuration changed");
    f.reclaim();
    await prepareAxSessionWorkspace({ ...f.input, image: upgraded, legacyImage: image });
    expect(f.row().checkpointJson).toEqual(saved); expect(Object.hasOwn(f.row().checkpointJson, "sandboxImage")).toBe(false);
    expect(f.input.client.ensureTask).toHaveBeenCalledOnce(); expect(f.preparations).toHaveBeenCalledOnce();
    expect(f.input.guest.writeFile).toHaveBeenCalledTimes(2);
  });

  it("refuses a changed default for a saved mutable image without replaying its preparation", async () => {
    const f = await fixture(); await prepareAxSessionWorkspace(f.input);
    const saved = structuredClone(f.row().checkpointJson); f.reclaim();
    await expect(prepareAxSessionWorkspace({ ...f.input, image: "fixture-image:new" })).rejects.toThrow("saved mutable image");
    expect(f.row().checkpointJson).toEqual(saved); expect(f.input.client.getTask).not.toHaveBeenCalled();
    expect(f.input.client.ensureTask).toHaveBeenCalledOnce(); expect(f.preparations).toHaveBeenCalledOnce();
  });

  it.each(["image", "route", "command", "debug"] as const)("refuses actual native %s drift despite a valid saved immutable image", async change => {
    const image = `fixture/runner@sha256:${"a".repeat(64)}`, f = await fixture(undefined, false, image);
    await prepareAxSessionWorkspace(f.input);
    const saved = structuredClone(f.row().checkpointJson), native = structuredClone(vi.mocked(f.input.client.ensureTask).mock.calls[0]![0]);
    if (change === "image") native.spec.image = `fixture/runner@sha256:${"b".repeat(64)}`;
    if (change === "route") native.metadata.name = "foreign-session";
    if (change === "command") native.spec.command = ["sh"];
    if (change === "debug") native.spec.debug = false;
    vi.mocked(f.input.client.getTask).mockResolvedValueOnce(native); f.reclaim();
    await expect(prepareAxSessionWorkspace({ ...f.input, image: "fixture-image:new" })).rejects.toThrow("configuration changed");
    expect(f.row().checkpointJson).toEqual(saved); expect(f.input.client.ensureTask).toHaveBeenCalledOnce();
    expect(f.input.client.resumeTask).not.toHaveBeenCalled(); expect(f.preparations).toHaveBeenCalledOnce();
  });

  it("drains a heartbeat already issued during workspace startup before returning", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const gate = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      return { promise, resolve };
    };
    const initializing = gate(), initialized = gate(), renewing = gate(), renewed = gate(), workspaceSaved = gate();
    const start = vi.mocked(f.input.guest.startProcess).getMockImplementation()!;
    vi.mocked(f.input.guest.startProcess).mockImplementation(async (ref, options, signal) => {
      if (options.command[2] === "initialize") { initializing.resolve(); await initialized.promise; }
      return start(ref, options, signal);
    });
    const runtime = f.input.db.axSessionRuntime as unknown as { update(arg: { data: { runClaimUntil?: Date } }): Promise<unknown> };
    const update = runtime.update.bind(runtime);
    vi.spyOn(runtime, "update").mockImplementation(async arg => {
      if (arg.data.runClaimUntil) { renewing.resolve(); await renewed.promise; }
      return update(arg);
    });
    const session = f.input.db.agentSession as unknown as { update(arg: unknown): Promise<unknown> };
    const save = session.update.bind(session);
    vi.spyOn(session, "update").mockImplementation(async arg => { const result = await save(arg); workspaceSaved.resolve(); return result; });
    let returned = false;
    const preparing = prepareAxSessionWorkspace(f.input).then(result => { returned = true; return result; });
    await initializing.promise;
    await vi.advanceTimersByTimeAsync(20_000); await renewing.promise;
    initialized.resolve(); await workspaceSaved.promise;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(returned).toBe(false);
    renewed.resolve(); await preparing;
    expect(vi.getTimerCount()).toBe(0);
    expect(f.row().checkpointJson).toMatchObject({ phase: "exited", exitCode: 0 });
    expect(f.initializations).toHaveBeenCalledOnce(); expect(f.preparations).toHaveBeenCalledOnce();
  });

  it("attributes native resume, Guest operations and durable receipt costs without preparing again on recovery", async () => {
    let clock = 0;
    const f = await fixture(duration => { clock += duration; }, true);
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const timings: AxSessionStartupTiming[] = [];
    const measure: NonNullable<Parameters<typeof prepareAxSessionWorkspace>[0]["measure"]> =
      (phase, operation) => measureAxSessionStartupPhase(phase, operation, timings);
    const result = await measureAxSessionStartupPhase("workspace", () => prepareAxSessionWorkspace({ ...f.input, measure }), timings);
    expect(timings).toEqual([
      { phase: "native_ensure", durationMs: 11, outcome: "completed" },
      { phase: "native_ready", durationMs: 36, outcome: "completed" },
      { phase: "guest_init", durationMs: 52, outcome: "completed" },
      { phase: "workspace_upload", durationMs: 62, outcome: "completed" },
      { phase: "workspace_run", durationMs: 168, outcome: "completed" },
      { phase: "workspace_receipt", durationMs: 243, outcome: "completed" },
      { phase: "workspace", durationMs: 572, outcome: "completed" },
    ]);
    expect(f.input.client.resumeTask).toHaveBeenCalledTimes(1);
    for (const timing of timings) expect(Object.keys(timing).sort()).toEqual(["durationMs", "outcome", "phase"]);
    for (const privateValue of [secret, gitlab, temporary, result.workspacePath, f.row().checkpointJson.execution.requestHash])
      expect(JSON.stringify(timings)).not.toContain(privateValue);

    const saved = structuredClone(f.row().checkpointJson);
    timings.length = 0; f.reclaim();
    await prepareAxSessionWorkspace({ ...f.input, measure });
    expect(timings).toEqual([
      { phase: "native_ensure", durationMs: 11, outcome: "completed" },
      { phase: "native_ready", durationMs: 19, outcome: "completed" },
      { phase: "workspace_run", durationMs: 0, outcome: "completed" },
      { phase: "workspace_receipt", durationMs: 243, outcome: "completed" },
    ]);
    expect(f.input.client.ensureTask).toHaveBeenCalledTimes(1);
    expect(f.input.client.getTask).toHaveBeenCalledTimes(1);
    expect(f.initializations).toHaveBeenCalledTimes(1); expect(f.preparations).toHaveBeenCalledTimes(1);
    expect(f.input.guest.writeFile).toHaveBeenCalledTimes(2);
    expect(f.row().checkpointJson).toEqual(saved);
    expect(await f.input.store.getTask(f.input.taskId)).toEqual(f.before);
  });

  it.each(["native_ensure", "native_ready", "guest_init", "workspace_upload", "workspace_run", "workspace_receipt"] as const)(
    "records only the reached stages and preserves the original %s failure", async phase => {
      const f = await fixture();
      const failure = new Error(`${secret} ${gitlab} private stdout request env`);
      if (phase === "native_ensure") vi.mocked(f.input.client.ensureTask).mockRejectedValueOnce(failure);
      if (phase === "native_ready") vi.mocked(f.input.client.waitForReady).mockRejectedValueOnce(failure);
      if (phase === "guest_init") vi.mocked(f.input.guest.followProcess).mockRejectedValueOnce(failure);
      if (phase === "workspace_upload") vi.mocked(f.input.guest.writeFile).mockRejectedValueOnce(failure);
      if (phase === "workspace_run") {
        const start = vi.mocked(f.input.guest.startProcess).getMockImplementation()!;
        vi.mocked(f.input.guest.startProcess).mockImplementation(async (ref, options, signal) => {
          if (options.command[2] !== "initialize") throw failure;
          return start(ref, options, signal);
        });
      }
      if (phase === "workspace_receipt") {
        const read = f.input.guest.readFile.bind(f.input.guest);
        vi.spyOn(f.input.guest, "readFile").mockImplementation(async function* (ref, filename, signal) {
          if (filename.endsWith("workspace.json")) throw failure;
          yield* read(ref, filename, signal);
        });
      }
      const timings: AxSessionStartupTiming[] = [];
      await expect(prepareAxSessionWorkspace({ ...f.input,
        measure: (stage, operation) => measureAxSessionStartupPhase(stage, operation, timings),
      })).rejects.toBe(failure);
      const phases = ["native_ensure", "native_ready", "guest_init", "workspace_upload", "workspace_run", "workspace_receipt"];
      expect(timings.map(timing => timing.phase)).toEqual(phases.slice(0, phases.indexOf(phase) + 1));
      expect(timings.at(-1)).toEqual({ phase, durationMs: expect.any(Number), outcome: "failed" });
      expect(timings.slice(0, -1).every(timing => timing.outcome === "completed")).toBe(true);
      for (const timing of timings) expect(Object.keys(timing).sort()).toEqual(["durationMs", "outcome", "phase"]);
      expect(JSON.stringify(timings)).not.toMatch(/synthetic-workspace-token|private stdout|request|env|\/workspace|gitlab/);
      expect(f.session.workspacePath).toBeNull();
      expect(await f.input.store.getTask(f.input.taskId)).toEqual(f.before);
    },
  );

  it.each(["nonzero", "lost reply", "lost follow reply", "cancelled", "owner changed", "closed", "expired"])(
    "blocks private upload after initializer is %s and does not replay on recovery", async failure => {
      const f = await fixture(); const abort = new AbortController();
      if (failure === "nonzero") f.failInitialization();
      if (failure === "lost reply") f.loseReply();
      if (failure === "lost follow reply") f.loseFollowReply();
      if (failure === "cancelled") f.afterInitialize(() => abort.abort(new Error("cancelled initialization")));
      if (failure === "owner changed") f.afterInitialize(() => { f.row().runOwner = "another-owner"; });
      if (failure === "closed") f.afterInitialize(() => { f.session.status = "CLOSED"; });
      if (failure === "expired") f.afterInitialize(() => { f.session.expiresAt = new Date(0); });
      await expect(prepareAxSessionWorkspace({ ...f.input, signal: abort.signal })).rejects.toThrow();
      expect(f.initializations).toHaveBeenCalledTimes(1); expect(f.input.guest.writeFile).not.toHaveBeenCalled();
      expect(f.preparations).not.toHaveBeenCalled(); expect(f.row().checkpointJson.phase).toBe("prepared");
      expect(await f.input.store.getTask(f.input.taskId)).toEqual(f.before);
      // Even after restoring synthetic availability, previous prepared may
      // only read its sealed request; a missing upload must not be recreated.
      f.session.status = "OPEN"; f.session.expiresAt = new Date(Date.now() + 60_000); f.reclaim();
      await expect(prepareAxSessionWorkspace(f.input)).rejects.toThrow("missing sealed input");
      expect(f.initializations).toHaveBeenCalledTimes(1); expect(f.input.guest.writeFile).not.toHaveBeenCalled();
      expect(f.preparations).not.toHaveBeenCalled(); expect(f.row().checkpointJson.phase).toBe("prepared");
    },
  );
});
