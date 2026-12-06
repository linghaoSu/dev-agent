import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { AxToolSandboxInvocation, planAxToolExecution } from "../apps/server/src/runtime/ax/tool/ax-tool-sandbox-invocation.ts";
import { sweepAxToolSandboxRetirement } from "../apps/server/src/runtime/ax/tool/ax-tool-sandbox-retirement.ts";
import { AxToolSandboxStore, type AxToolSandboxScope } from "../apps/server/src/runtime/ax/tool/ax-tool-sandbox-store.ts";
import { planAxExecution } from "../packages/runner/src/ax/execution.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import type { AxClient, AxTask, AxTaskRef } from "../packages/runner/src/ax/client.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase } from "./helpers/test-database.ts";

type Database = ConstructorParameters<typeof AxToolSandboxStore>[0] & { $disconnect(): Promise<void> };
const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const retryDelayMs = 60_000;
const batch = { fresh: 1, retry: 1 };
const before = new Date("2100-01-01T00:00:00Z");
const scope = (hex: string, atespace = "tools"): AxToolSandboxScope => ({ atespace, scopeKey: hex.repeat(64) });

integration("AX tool sandbox ownership across PostgreSQL connections", () => {
  let first: Database;
  let second: Database;
  let owner: AxToolSandboxStore;
  let sweep: AxToolSandboxStore;

  beforeAll(async () => {
    const url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "ax_tool_sandbox_store");
    await resetPrismaDatabase(url);
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    first = new PrismaClient({ datasources: { db: { url } } });
    second = new PrismaClient({ datasources: { db: { url } } });
    owner = new AxToolSandboxStore(first);
    sweep = new AxToolSandboxStore(second);
  }, 60_000);

  afterEach(async () => {
    await first?.axToolSandbox.deleteMany();
  });

  afterAll(async () => {
    await Promise.all([first?.$disconnect(), second?.$disconnect()]);
  });

  it("retires only a timed-out checkout generation after restart and fences its late tool Start", async () => {
    const target = scope("a");
    const use = (await owner.tryAcquire(target))!;
    const unrelated = (await owner.tryAcquire(scope("b")))!;
    const invocation = new AxToolSandboxInvocation(first);
    await invocation.beginCheckout(use, 60_000);
    expect(await sweep.retirementCandidates("tools", before, batch)).toEqual({ fresh: [], retry: [] });
    expect(await sweep.claimRetirement(use, before, retryDelayMs)).toBe(false);
    await first.axToolSandbox.updateMany({ where: { name: use.name }, data: { probeAfter: new Date(0) } });

    const launch = { startProcess: vi.fn<AxGuestClient["startProcess"]>() };
    await expect(invocation.start(use, planAxToolExecution(use, ["tool"]), launch, 10_000)).rejects.toThrow("current owner");
    expect(launch.startProcess).not.toHaveBeenCalled();
    const observable: AxTaskRef[] = [];
    const retired = await sweepAxToolSandboxRetirement(sweep, {
      getTask: async ref => { observable.push(ref); return undefined; },
      deleteTask: vi.fn(),
    }, { atespace: "tools", before, limits: batch, retryDelayMs });
    expect(retired).toEqual({ retired: 1, pending: 0, skipped: 0 });
    expect(observable).toEqual(Array(2).fill({ atespace: use.atespace, name: use.name }));
    const next = await sweep.tryAcquire(target);
    expect(next?.scopeKey).toBe(use.scopeKey);
    expect(next?.name).not.toBe(use.name);
    expect(await sweep.tryAcquire(unrelated)).toBeUndefined();
  });

  it("consumes the checkout deadline atomically before dispatching the tool", async () => {
    const use = (await owner.tryAcquire(scope("a")))!;
    const invocation = new AxToolSandboxInvocation(first);
    await invocation.beginCheckout(use, 60_000);
    const launch = { startProcess: vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({
      processId: "tool-process", state: "PROCESS_STATE_RUNNING", exitCode: 0,
    }) };
    await expect(invocation.start(use, planAxToolExecution(use, ["tool"]), launch, 10_000)).resolves.toBe("tool-process");
    const active = await first.axToolSandbox.findFirst({ where: { name: use.name } });
    expect(active?.probeAfter).toBeInstanceOf(Date);
    expect(active?.invocationJson).toMatchObject({ phase: "running", processId: "tool-process" });
    expect(await sweep.claimRetirement(use, before, retryDelayMs)).toBe(false);
  });

  it("recovers an expired tool only with matching exit evidence and never reuses its actor before deletion", async () => {
    const completedScope = scope("1");
    const unknownScope = scope("2");
    const finished = (await owner.tryAcquire(completedScope))!;
    const unknown = (await owner.tryAcquire(unknownScope))!;
    const producer = new AxToolSandboxInvocation(first);
    const observer = new AxToolSandboxInvocation(second);
    const finishedUpload = planAxToolExecution(finished, ["tool"]);
    const startProcess = vi.fn<AxGuestClient["startProcess"]>()
      .mockResolvedValueOnce({ processId: "process-one", state: "PROCESS_STATE_RUNNING", exitCode: 0 })
      .mockRejectedValueOnce(new Error("lost Start response"));
    await producer.start(finished, finishedUpload, { startProcess }, 5_000);
    await expect(producer.start(unknown, planAxToolExecution(unknown, ["tool"]), { startProcess }, 5_000)).rejects.toThrow("lost Start response");
    const queried: string[] = [];
    const guest = {
      async *readFile(ref: AxTaskRef) {
        queried.push(ref.name);
        if (ref.name === unknown.name) throw Object.assign(new Error("result not present"), { code: 5 });
        yield Buffer.from(JSON.stringify({ version: 1, executionId: finishedUpload.execution.executionId,
          requestHash: finishedUpload.execution.requestHash, exitCode: 0 }));
      },
      getProcess: vi.fn<AxGuestClient["getProcess"]>(),
    };
    const options = { limit: 2, retryDelayMs, signal: new AbortController().signal, onError: vi.fn() };
    await observer.recoverExpired("tools", guest, options);
    expect(queried).toEqual([]);

    await first.axToolSandbox.updateMany({ where: { name: { in: [finished.name, unknown.name] } }, data: { probeAfter: new Date(0) } });
    await observer.recoverExpired("tools", guest, options);
    expect(queried).toEqual(expect.arrayContaining([finished.name, unknown.name]));
    expect(guest.getProcess).not.toHaveBeenCalled();
    expect(options.onError).not.toHaveBeenCalled();
    expect(await sweep.tryAcquire(completedScope)).toBeUndefined();
    expect(await sweep.tryAcquire(unknownScope)).toBeUndefined();
    expect(await sweep.confirmRetirement(unknown, { getTask: async () => undefined })).toBe(false);
    expect(await sweep.confirmRetirement(finished, { getTask: async () => undefined })).toBe(true);
    expect((await sweep.tryAcquire(completedScope))?.name).not.toBe(finished.name);
  });

  it("retries old records until exact exit, then preserves their full result window", async () => {
    const use = (await owner.tryAcquire(scope("3")))!;
    const primary = new AxToolSandboxInvocation(first);
    const observer = new AxToolSandboxInvocation(second);
    const upload = planAxToolExecution(use, ["tool"]);
    await primary.start(use, upload, {
      startProcess: async () => ({ processId: "legacy-process", state: "PROCESS_STATE_RUNNING", exitCode: 0 }),
    }, 5_000);
    const where = { name: use.name };
    await first.axToolSandbox.updateMany({ where, data: { probeAfter: null } });
    const getProcess = vi.fn<AxGuestClient["getProcess"]>()
      .mockResolvedValueOnce({ processId: "legacy-process", state: "PROCESS_STATE_RUNNING", exitCode: 0 })
      .mockResolvedValueOnce({ processId: "legacy-process", state: "PROCESS_STATE_RUNNING", exitCode: 0 })
      .mockResolvedValue({ processId: "legacy-process", state: "PROCESS_STATE_EXITED", exitCode: 0 });
    let receiptError = 14;
    const guest = {
      readFile: vi.fn(async function* () {
        if (receiptError) throw Object.assign(new Error("guest file service unavailable"), { code: receiptError });
        yield Buffer.from(JSON.stringify({ version: 1, executionId: upload.execution.executionId,
          requestHash: upload.execution.requestHash, exitCode: 0 }));
      }),
      getProcess,
    };
    const options = { limit: 2, retryDelayMs, signal: new AbortController().signal, onError: vi.fn() };
    const runBoth = () => Promise.all([primary.recoverExpired("tools", guest, options), observer.recoverExpired("tools", guest, options)]);
    const read = () => first.axToolSandbox.findFirstOrThrow({ where });
    const expire = () => first.axToolSandbox.updateMany({ where, data: { probeAfter: new Date(0) } });
    const initialInvocation = (await read()).invocationJson;

    await runBoth();
    const firstProbe = await read();
    expect(firstProbe).toMatchObject({ phase: "IN_USE", owner: use.owner, invocationJson: initialInvocation, legacyExitProbe: true });
    expect(guest.readFile).toHaveBeenCalledOnce();
    await runBoth();
    expect((await read()).probeAfter).toEqual(firstProbe.probeAfter);
    expect(guest.readFile).toHaveBeenCalledOnce();

    receiptError = 5;
    await expire();
    await runBoth();
    expect(await read()).toMatchObject({ phase: "IN_USE", owner: use.owner, invocationJson: initialInvocation, legacyExitProbe: true });
    expect(getProcess).toHaveBeenCalledTimes(2);

    await expire();
    await runBoth();
    const [grace] = await first.$queryRaw<Array<{ scheduled: boolean }>>`
      SELECT "probeAfter" BETWEEN (clock_timestamp() AT TIME ZONE 'UTC') + INTERVAL '11 minutes'
        AND (clock_timestamp() AT TIME ZONE 'UTC') + INTERVAL '12 minutes' AS "scheduled"
      FROM "AxToolSandbox" WHERE "name" = ${use.name}`;
    expect(grace?.scheduled).toBe(true);
    expect(await read()).toMatchObject({ phase: "IN_USE", owner: use.owner, invocationJson: initialInvocation, legacyExitProbe: null });
    await runBoth();
    expect(guest.readFile).toHaveBeenCalledTimes(3);

    receiptError = 4;
    await expire();
    await runBoth();
    expect(guest.readFile).toHaveBeenCalledTimes(4);
    expect(getProcess).toHaveBeenCalledTimes(4);
    expect(options.onError).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ phase: "RETIRING", owner: null });
  });

  it.each(["wrong process", "bad receipt"] as const)("holds the scoped owner after an expired probe with %s", async evidence => {
    const use = (await owner.tryAcquire(scope("4")))!;
    const journal = new AxToolSandboxInvocation(first);
    await journal.start(use, planAxToolExecution(use, ["tool"]), {
      startProcess: async () => ({ processId: "exact-process", state: "PROCESS_STATE_RUNNING", exitCode: 0 }),
    }, 5_000);
    const where = { name: use.name };
    await first.axToolSandbox.updateMany({ where, data: { probeAfter: new Date(0) } });
    const getProcess = vi.fn<AxGuestClient["getProcess"]>().mockResolvedValue({
      processId: "other-process", state: "PROCESS_STATE_EXITED", exitCode: 0,
    });
    const onError = vi.fn();
    await new AxToolSandboxInvocation(second).recoverExpired("tools", {
      async *readFile() {
        if (evidence === "wrong process") throw Object.assign(new Error("guest file read timed out"), { code: 4 });
        yield Buffer.from("{ invalid json");
      }, getProcess,
    }, { limit: 2, retryDelayMs, signal: new AbortController().signal, onError });
    expect(getProcess).toHaveBeenCalledTimes(evidence === "wrong process" ? 1 : 0);
    expect(onError).toHaveBeenCalledTimes(evidence === "bad receipt" ? 1 : 0);
    expect(await first.axToolSandbox.findFirstOrThrow({ where })).toMatchObject({ phase: "IN_USE", owner: use.owner });
  });

  it("persists a single exclusive owner; age, worker restart and stale owner cannot release it", async () => {
    const target = scope("a");
    const [one, two] = await Promise.all([owner.tryAcquire(target), sweep.tryAcquire(target)]);
    const use = one ?? two;
    expect(Boolean(one) !== Boolean(two)).toBe(true);
    expect(use).toBeDefined();
    expect(await sweep.retirementCandidates("tools", before, batch)).toEqual({ fresh: [], retry: [] });
    expect(await sweep.claimRetirement(use!, before, retryDelayMs)).toBe(false);
    const restarted = new AxToolSandboxStore(second);
    expect(await restarted.tryAcquire(target)).toBeUndefined();
    expect(await restarted.release({ ...use!, owner: "another-worker" })).toBe(false);
    expect(await owner.release(use!)).toBe(true);

    const next = await restarted.tryAcquire(target);
    expect(next?.name).toBe(use?.name);
    expect(next?.owner).not.toBe(use?.owner);
    expect(await owner.release(use!)).toBe(false);
  });

  it("arbitrates a new use against retirement even if the scanner already selected the generation", async () => {
    const target = scope("b");
    const use = (await owner.tryAcquire(target))!;
    await owner.release(use);
    const { fresh: [candidate] } = await sweep.retirementCandidates("tools", before, batch);
    expect(candidate?.name).toBe(use.name);
    const [acquired, retiring] = await Promise.all([owner.tryAcquire(target), sweep.claimRetirement(candidate!, before, retryDelayMs)]);
    expect(Boolean(acquired) !== retiring).toBe(true);
    if (acquired) {
      expect(acquired.name).toBe(use.name);
      expect(await sweep.claimRetirement(candidate!, before, retryDelayMs)).toBe(false);
    } else {
      expect(await owner.tryAcquire(target)).toBeUndefined();
    }
    expect(await owner.tryAcquire(scope("b", "another-space"))).toBeDefined();
    expect(await owner.tryAcquire(scope("c"))).toBeDefined();
  });

  it("retains the fence for existing or unknown AX objects and never reuses the retired AX name", async () => {
    const target = scope("d");
    const use = (await owner.tryAcquire(target))!;
    await owner.release(use);
    expect(await sweep.claimRetirement(use, new Date(0), retryDelayMs)).toBe(false);
    expect(await sweep.claimRetirement(use, before, retryDelayMs)).toBe(true);
    const getTask = vi.fn<(ref: AxTaskRef) => Promise<AxTask | undefined>>();
    getTask.mockResolvedValueOnce({
      apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: { name: use.name, atespace: use.atespace },
      spec: { image: "test", command: ["sleep", "infinity"] },
    }).mockRejectedValueOnce(new Error("lost AX reply")).mockResolvedValue(undefined);
    expect(await sweep.confirmRetirement(use, { getTask })).toBe(false);
    await expect(sweep.confirmRetirement(use, { getTask })).rejects.toThrow("lost AX reply");
    expect(await owner.tryAcquire(target)).toBeUndefined();

    // A new sweeper can resume exactly the original retirement.
    expect((await owner.retirementCandidates("tools", new Date(0), batch)).retry).toEqual([]);
    await first.axToolSandbox.updateMany({ where: { name: use.name }, data: { probeAfter: new Date(0) } });
    const { retry: [candidate] } = await owner.retirementCandidates("tools", new Date(0), batch);
    expect(candidate?.name).toBe(use.name);
    expect(await owner.claimRetirement(candidate!, new Date(0), retryDelayMs)).toBe(true);
    expect(await owner.confirmRetirement(candidate!, { getTask })).toBe(true);
    expect(getTask).toHaveBeenLastCalledWith({ atespace: use.atespace, name: use.name });
    const next = await sweep.tryAcquire(target);
    expect(next).toBeDefined();
    expect(next!.name).not.toBe(use.name);
    expect(await owner.claimRetirement(use, before, retryDelayMs)).toBe(false);
    expect(await owner.confirmRetirement(use, { getTask })).toBe(false);
    expect(getTask).toHaveBeenCalledTimes(3);
  });
  it("retires only configured atespace generations and keeps the fence when shutdown aborts a probe", async () => {
    const local = (await owner.tryAcquire(scope("1")))!;
    const foreignIdle = (await owner.tryAcquire(scope("1", "foreign")))!;
    const foreignRetiring = (await owner.tryAcquire(scope("2", "foreign")))!;
    await owner.release(local);
    await owner.release(foreignIdle);
    expect(await new AxToolSandboxInvocation(first).retireBeforeStart(foreignRetiring)).toBe(true);
    const limits = { fresh: 2, retry: 2 };
    const candidates = await sweep.retirementCandidates("tools", before, limits);
    expect(candidates.fresh.map(generation => generation.name)).toEqual([local.name]);
    expect(candidates.retry).toEqual([]);
    const controller = new AbortController();
    const reason = new Error("shutdown");
    const getTask = vi.fn<AxClient["getTask"]>(async (ref, signal) => {
      expect(ref).toEqual({ atespace: local.atespace, name: local.name });
      expect(signal).toBe(controller.signal);
      controller.abort(reason);
      return { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
        spec: { image: "runner:test", command: ["sleep", "infinity"] } };
    });
    const deleteTask = vi.fn<AxClient["deleteTask"]>();
    await expect(sweepAxToolSandboxRetirement(sweep, { getTask, deleteTask }, {
      atespace: "tools", before, limits, retryDelayMs, signal: controller.signal,
    })).rejects.toBe(reason);
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(deleteTask).not.toHaveBeenCalled();
    expect(await owner.tryAcquire(scope("1"))).toBeUndefined();
    expect((await owner.tryAcquire(scope("1", "foreign")))?.name).toBe(foreignIdle.name);
    const foreign = await sweep.retirementCandidates("foreign", before, batch);
    expect(foreign.retry).toEqual([{
      atespace: foreignRetiring.atespace, scopeKey: foreignRetiring.scopeKey, name: foreignRetiring.name,
    }]);
  });

  it("keeps a fresh retirement slot when prior probes repeatedly fail and fences retry claims", async () => {
    const old = (await owner.tryAcquire(scope("9")))!;
    const idle = (await owner.tryAcquire(scope("8")))!;
    expect(await owner.release(old)).toBe(true);
    expect(await owner.release(idle)).toBe(true);
    expect(await sweep.claimRetirement(old, before, retryDelayMs)).toBe(true);
    expect(await owner.claimRetirement(old, before, retryDelayMs)).toBe(false);
    // Model the database clock having crossed the retry deadline without sleeping.
    await first.axToolSandbox.updateMany({ where: { name: old.name }, data: { probeAfter: new Date(0) } });
    const candidates = await sweep.retirementCandidates("tools", before, batch);
    expect(candidates.fresh.map(candidate => candidate.name)).toEqual([idle.name]);
    expect(candidates.retry.map(candidate => candidate.name)).toEqual([old.name]);
    const contenders = await Promise.all([owner.claimRetirement(old, before, retryDelayMs), sweep.claimRetirement(old, before, retryDelayMs)]);
    expect(contenders.filter(Boolean)).toHaveLength(1);
    expect(await sweep.claimRetirement(idle, before, retryDelayMs)).toBe(true);
  });

  it("retires a fresh scope while a failing old AX probe holds the retry arm", async () => {
    const stuck = (await owner.tryAcquire(scope("9")))!;
    const other = (await owner.tryAcquire(scope("8")))!;
    const fresh = (await owner.tryAcquire(scope("7")))!;
    expect(await owner.release(stuck)).toBe(true);
    expect(await owner.release(fresh)).toBe(true);
    expect(await sweep.claimRetirement(stuck, before, retryDelayMs)).toBe(true);
    await first.axToolSandbox.updateMany({ where: { name: stuck.name }, data: { probeAfter: new Date(0) } });

    let entered!: () => void;
    const oldEntered = new Promise<void>(resolve => { entered = resolve; });
    let unblock!: () => void;
    const oldProbe = new Promise<void>(resolve => { unblock = resolve; });
    let deleted!: () => void;
    const newProbe = new Promise<void>(resolve => { deleted = resolve; });
    const deletedNames = new Set<string>();
    const getTask = vi.fn<(ref: AxTaskRef) => Promise<AxTask | undefined>>(async ref => {
      if (ref.name === stuck.name) {
        entered();
        await oldProbe;
        throw new Error("AX unavailable for older generation");
      }
      // Require overlap irrespective of which arm reaches its first read first.
      if (ref.name === fresh.name) await oldEntered;
      if (!deletedNames.has(ref.name)) {
        return { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
          spec: { image: "runner:test", command: ["sleep", "infinity"] } };
      }
      return undefined;
    });
    const deleteTask = vi.fn<(ref: AxTaskRef) => Promise<void>>(async ref => {
      deletedNames.add(ref.name);
      deleted();
    });
    const onError = vi.fn();
    const inProgress = sweepAxToolSandboxRetirement(sweep, { getTask, deleteTask }, { atespace: "tools", before, limits: batch, retryDelayMs, onError });
    const deadline = new AbortController();
    let result;
    try {
      const overlapped = await Promise.race([
        Promise.all([oldEntered, newProbe]).then(() => true),
        delay(7_500, false, { signal: deadline.signal }),
      ]);
      expect(overlapped, "The fresh generation should retire while the old probe is blocked").toBe(true);
      expect(deleteTask).toHaveBeenCalledWith({ atespace: fresh.atespace, name: fresh.name });
    } finally {
      deadline.abort();
      entered();
      unblock();
      result = await inProgress;
    }
    expect(result).toEqual({ retired: 1, pending: 1, skipped: 0 });
    expect(deleteTask).toHaveBeenCalledOnce();
    expect(await owner.tryAcquire(scope("9"))).toBeUndefined();
    expect(await owner.tryAcquire(scope("8"))).toBeUndefined();
    expect(await owner.release(other)).toBe(true);
    const restored = await owner.tryAcquire(scope("7"));
    expect(restored).toBeDefined();
    expect(restored!.name).not.toBe(fresh.name);
  });

  it("recovers a lost retirement reply without deleting the subsequent generation", async () => {
    const target = scope("6");
    const use = (await owner.tryAcquire(target))!;
    expect(await owner.release(use)).toBe(true);
    let present = true;
    const getTask = vi.fn<(ref: AxTaskRef) => Promise<AxTask | undefined>>(async ref => present ? {
      apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
      spec: { image: "runner:test", command: ["sleep", "infinity"] },
    } : undefined);
    const deleteTask = vi.fn<(ref: AxTaskRef) => Promise<void>>(async () => {
      present = false;
      throw new Error("lost delete acknowledgement");
    });
    const options = { atespace: "tools", before, limits: batch, retryDelayMs };
    await expect(sweepAxToolSandboxRetirement(sweep, { getTask, deleteTask }, options)).resolves.toEqual({ retired: 0, pending: 1, skipped: 0 });
    expect(await owner.tryAcquire(target)).toBeUndefined();
    await first.axToolSandbox.updateMany({ where: { name: use.name }, data: { probeAfter: new Date(0) } });
    await expect(sweepAxToolSandboxRetirement(owner, { getTask, deleteTask }, options)).resolves.toEqual({ retired: 1, pending: 0, skipped: 0 });
    expect(deleteTask).toHaveBeenCalledOnce();
    const next = await owner.tryAcquire(target);
    expect(next).toBeDefined();
    expect(next!.name).not.toBe(use.name);
  });

  it("leaves no pending Start when a local descriptor is invalid", async () => {
    const target = scope("f");
    const use = (await owner.tryAcquire(target))!;
    const upload = planAxToolExecution(use, ["tool"]);
    const { execution } = upload;
    const launcher = new AxToolSandboxInvocation(first);
    const startProcess = vi.fn<AxGuestClient["startProcess"]>();
    await expect(launcher.start(use, { ...upload, execution: { ...execution, requestHash: "bad" } }, { startProcess }, 5000)).rejects.toThrow(/invalid AX execution/i);
    await expect(launcher.start(use, { ...upload, execution: { ...execution, requestPath: "/workspace/foreign/request.json" } }, { startProcess }, 5000)).rejects.toThrow(/durable owner/);
    expect(startProcess).not.toHaveBeenCalled();
    expect(await owner.release(use)).toBe(true);
  });

  it("requires the dedicated canonical request and rejects generic agent fields before dispatch", async () => {
    const use = (await owner.tryAcquire(scope("3")))!;
    const upload = planAxToolExecution(use, ["tool"]);
    const { execution } = upload;
    const request = JSON.parse(upload.request);
    const workspace = execution.directory.split("/.ci-agent/")[0]!;
    const generic = planAxExecution(execution.task, {
      executionId: execution.executionId, workspace, cwd: request.cwd, command: ["tool"], privateFiles: [],
    });
    const launcher = new AxToolSandboxInvocation(first);
    const startProcess = vi.fn<AxGuestClient["startProcess"]>();
    await expect(launcher.start(use, generic, { startProcess }, 5000)).rejects.toThrow(/dedicated plan/);
    await expect(launcher.start(use, { ...upload, request: upload.request.replace('"tool"', '"different"') },
      { startProcess }, 5000)).rejects.toThrow(/dedicated plan/);
    expect(startProcess).not.toHaveBeenCalled();
    expect(await sweep.release(use)).toBe(true);
  });

  it("clears the starting journal when cancellation wins during the acknowledged database write", async () => {
    const target = scope("e");
    const use = (await owner.tryAcquire(target))!;
    const upload = planAxToolExecution(use, ["tool"]);
    const controller = new AbortController();
    const abort = new Error("cancelled during journal write");
    const db = new Proxy(first, {
      get(client, key) {
        if (key !== "$queryRaw") return Reflect.get(client, key);
        return async (...args: Parameters<Database["$queryRaw"]>) => {
          const result = await client.$queryRaw(...args);
          controller.abort(abort);
          return result;
        };
      },
    });
    const startProcess = vi.fn<AxGuestClient["startProcess"]>();
    await expect(new AxToolSandboxInvocation(db).start(use, upload, { startProcess }, 5000, controller.signal))
      .rejects.toBe(abort);
    const saved = await first.axToolSandbox.findFirst({ where: { name: use.name } });
    expect(saved?.invocationJson).toBeNull();
    expect(startProcess).not.toHaveBeenCalled();
    expect(await sweep.release(use)).toBe(true);
    expect(await sweep.tryAcquire(target)).toBeDefined();
  });

  it("journals the actual owner before Start and settles a lost reply only from a matching durable receipt", async () => {
    const target = scope("e");
    const use = (await owner.tryAcquire(target))!;
    const ref = { name: use.name, atespace: use.atespace };
    const upload = planAxToolExecution(use, ["tool"]);
    const { execution } = upload;
    const launcher = new AxToolSandboxInvocation(first);
    const recovery = new AxToolSandboxInvocation(second);
    const startProcess = vi.fn<AxGuestClient["startProcess"]>(async () => {
      expect(await sweep.release(use)).toBe(false);
      expect(await sweep.tryAcquire(target)).toBeUndefined();
      throw new Error("lost native Start reply");
    });
    await expect(launcher.start(use, upload, { startProcess }, 5000)).rejects.toThrow("lost native Start reply");
    await expect(recovery.start(use, upload, { startProcess }, 5000)).rejects.toThrow(/new invocation/);
    expect(await recovery.retireBeforeStart(use)).toBe(false);
    expect(startProcess).toHaveBeenCalledOnce();
    expect(startProcess.mock.calls[0]?.[1].command).toContain(execution.requestHash);

    let receipt: object | undefined;
    const paths: string[] = [];
    const guest = { async *readFile(task: AxTaskRef, path: string) {
      expect(task).toEqual(ref);
      paths.push(path);
      if (!receipt) throw Object.assign(new Error("not found"), { code: 5 });
      yield Buffer.from(JSON.stringify(receipt));
    } };
    expect(await recovery.recover(target, guest)).toEqual({ status: "unconfirmed" });
    receipt = { version: 1, executionId: execution.executionId, requestHash: "incorrect", exitCode: 0 };
    await expect(recovery.recover(target, guest)).rejects.toThrow("Invalid AX execution result");
    expect(await owner.release(use)).toBe(false);
    receipt = { ...receipt, requestHash: execution.requestHash };
    expect(await recovery.recover(target, guest)).toEqual({ status: "exited", exitCode: 0 });
    expect(new Set(paths)).toEqual(new Set([`${execution.directory}/result.json`]));
    expect(await owner.release(use)).toBe(false);
    expect(await launcher.retireAfterExit(use, execution)).toBe(true);
    expect(await recovery.recover(target, guest)).toEqual({ status: "missing" });
    expect(await sweep.tryAcquire(target)).toBeUndefined();

    const physicalTask: AxTask = {
      apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
      spec: { image: "runner:test", command: ["sleep", "infinity"] },
    };
    const getTask = vi.fn<AxClient["getTask"]>().mockResolvedValue(physicalTask);
    const deleteTask = vi.fn<AxClient["deleteTask"]>().mockResolvedValue(undefined);
    const options = { atespace: "tools", before, limits: batch, retryDelayMs };
    await expect(sweepAxToolSandboxRetirement(sweep, { getTask, deleteTask }, options))
      .resolves.toEqual({ retired: 0, pending: 1, skipped: 0 });
    expect(deleteTask).toHaveBeenCalledWith(ref);
    expect(await sweep.tryAcquire(target)).toBeUndefined();

    await first.axToolSandbox.updateMany({ where: { name: use.name }, data: { probeAfter: new Date(0) } });
    getTask.mockResolvedValue(undefined);
    await expect(sweepAxToolSandboxRetirement(sweep, { getTask, deleteTask }, options))
      .resolves.toEqual({ retired: 1, pending: 0, skipped: 0 });
    const replacement = await sweep.tryAcquire(target);
    expect(replacement).toBeDefined();
    expect(replacement?.name).not.toBe(use.name);
  });

  it.each([0, 19])("checks the previously recorded code %i when another connection wins receipt CAS", async competingCode => {
    const target = scope("7");
    const use = (await owner.tryAcquire(target))!;
    const upload = planAxToolExecution(use, ["tool"]);
    const original = new AxToolSandboxInvocation(first);
    const concurrent = new AxToolSandboxInvocation(second);
    const startProcess = vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({
      processId: "original-process", state: "PROCESS_STATE_RUNNING", exitCode: 0,
    });
    await original.start(use, upload, { startProcess }, 5000);
    const identity = { version: 1, executionId: upload.execution.executionId, requestHash: upload.execution.requestHash };
    const result = await original.recover(use, { async *readFile() {
      expect(await concurrent.recover(target, { async *readFile() {
        yield Buffer.from(JSON.stringify({ ...identity, exitCode: competingCode }));
      } })).toEqual({ status: "exited", exitCode: competingCode });
      yield Buffer.from(JSON.stringify({ ...identity, exitCode: 0 }));
    } });
    expect(result).toEqual(competingCode === 0 ? { status: "exited", exitCode: 0 } : { status: "unconfirmed" });
  });

  it("uses an observed matching terminal receipt even when Guest no longer responds", async () => {
    const target = scope("2");
    const use = (await owner.tryAcquire(target))!;
    const invocation = new AxToolSandboxInvocation(first);
    const recovery = new AxToolSandboxInvocation(second);
    const startProcess = vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({
      processId: "actual-process", state: "PROCESS_STATE_RUNNING", exitCode: 0,
    });
    await invocation.start(use, planAxToolExecution(use, ["tool"]), { startProcess }, 5000);
    const getProcess = vi.fn<AxGuestClient["getProcess"]>().mockRejectedValue(new Error("Guest unavailable"));
    const terminal = { processId: "actual-process", state: "PROCESS_STATE_EXITED" as const, exitCode: 137 };
    expect(await recovery.retireUnconfirmed(use, { getProcess }, { ...terminal, processId: "wrong-process" })).toBe(false);
    expect(await recovery.retireUnconfirmed(use, { getProcess }, terminal)).toBe(true);
    expect(getProcess).not.toHaveBeenCalled();
    expect(await sweep.tryAcquire(target)).toBeUndefined();
    expect(await sweep.confirmRetirement(use, { getTask: async () => undefined })).toBe(true);
    const next = await sweep.tryAcquire(target);
    expect(next).toBeDefined();
    expect(next!.name).not.toBe(use.name);
  });

  it("fences a post-exit scratch error only for the current owner and exact durable receipt", async () => {
    const target = scope("d");
    const use = (await owner.tryAcquire(target))!;
    const upload = planAxToolExecution(use, ["tool"]);
    const original = new AxToolSandboxInvocation(first);
    const observer = new AxToolSandboxInvocation(second);
    const startProcess = vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({
      processId: "actual-process", state: "PROCESS_STATE_RUNNING", exitCode: 0,
    });
    await original.start(use, upload, { startProcess }, 5000);
    expect(await observer.retireAfterExit(use, upload.execution)).toBe(false);
    await original.recover(use, { async *readFile() {
      yield Buffer.from(JSON.stringify({
        version: 1, executionId: upload.execution.executionId, requestHash: upload.execution.requestHash, exitCode: 0,
      }));
    } });
    expect(await observer.retireAfterExit({ ...use, owner: "wrong-owner" }, upload.execution)).toBe(false);
    expect(await observer.retireAfterExit(use, planAxToolExecution(use, ["other"]).execution)).toBe(false);
    const terminal = { processId: "actual-process", state: "PROCESS_STATE_EXITED" as const, exitCode: 137 };
    expect(await observer.retireAfterExit(use, upload.execution, { ...terminal, processId: "another-process" })).toBe(false);
    expect(await observer.retireAfterExit(use, upload.execution, { ...terminal, state: "PROCESS_STATE_RUNNING" })).toBe(false);
    expect(await observer.retireAfterExit(use, upload.execution, terminal)).toBe(true);
    expect(await owner.tryAcquire(target)).toBeUndefined();
    const getTask = vi.fn<AxClient["getTask"]>().mockResolvedValue(undefined);
    expect(await sweep.confirmRetirement(use, { getTask })).toBe(true);
    expect((await owner.tryAcquire(target))?.name).not.toBe(use.name);
  });

  it("lets only the current owner fence a pre-start sandbox and prevents reuse until verified absence", async () => {
    const target = scope("d");
    const use = (await owner.tryAcquire(target))!;
    const retirement = new AxToolSandboxInvocation(second);
    expect(await retirement.retireBeforeStart({ ...use, owner: "wrong-owner" })).toBe(false);
    expect(await retirement.retireBeforeStart(use)).toBe(true);
    expect(await owner.release(use)).toBe(false);
    expect(await owner.tryAcquire(target)).toBeUndefined();
    const getTask = vi.fn<AxClient["getTask"]>().mockResolvedValue(undefined);
    expect(await sweep.confirmRetirement(use, { getTask })).toBe(true);
    expect((await owner.tryAcquire(target))?.name).not.toBe(use.name);
  });

  it("keeps a due retirement ahead of newly retiring tools", async () => {
    const old = (await owner.tryAcquire(scope("4")))!;
    expect(await owner.release(old)).toBe(true);
    expect(await sweep.claimRetirement(old, before, retryDelayMs)).toBe(true);
    await first.axToolSandbox.updateMany({ where: { name: old.name }, data: { probeAfter: new Date(0) } });
    const launcher = new AxToolSandboxInvocation(first);
    const guest = {
      startProcess: vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({
        processId: "original-process", state: "PROCESS_STATE_RUNNING", exitCode: 0,
      }),
      getProcess: vi.fn<AxGuestClient["getProcess"]>().mockResolvedValue({
        processId: "original-process", state: "PROCESS_STATE_EXITED", exitCode: 137,
      }),
    };
    for (const key of ["5", "6"]) {
      const incoming = (await owner.tryAcquire(scope(key)))!;
      await launcher.start(incoming, planAxToolExecution(incoming, ["tool"]), guest, 5000);
      expect(await launcher.retireUnconfirmed(incoming, guest)).toBe(true);
    }
    const candidates = await sweep.retirementCandidates("tools", before, batch);
    expect(candidates.retry.map(candidate => candidate.name)).toEqual([old.name]);
  });

  it("fences a confirmed terminal process without a tool result until its whole generation disappears", async () => {
    const target = scope("7");
    const use = (await owner.tryAcquire(target))!;
    const ref = { atespace: use.atespace, name: use.name };
    const upload = planAxToolExecution(use, ["tool"]);
    const launcher = new AxToolSandboxInvocation(first);
    const observer = new AxToolSandboxInvocation(second);
    const startProcess = vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue({
      processId: "original-process", state: "PROCESS_STATE_RUNNING", exitCode: 0,
    });
    const getProcess = vi.fn<AxGuestClient["getProcess"]>()
      .mockResolvedValueOnce({ processId: "other-process", state: "PROCESS_STATE_EXITED", exitCode: 137 })
      .mockResolvedValueOnce({ processId: "original-process", state: "PROCESS_STATE_RUNNING", exitCode: 0 })
      .mockResolvedValue({ processId: "original-process", state: "PROCESS_STATE_EXITED", exitCode: 137 });

    expect(await observer.retireUnconfirmed(use, { getProcess })).toBe(false);
    expect(getProcess).not.toHaveBeenCalled();
    await launcher.start(use, upload, { startProcess }, 5000);
    expect(await observer.retireUnconfirmed({ ...use, owner: "wrong-owner" }, { getProcess })).toBe(false);
    expect(getProcess).not.toHaveBeenCalled();
    expect(await observer.retireUnconfirmed(use, { getProcess })).toBe(false);
    expect(await observer.retireUnconfirmed(use, { getProcess })).toBe(false);
    expect(await sweep.tryAcquire(target)).toBeUndefined();
    expect(await observer.retireUnconfirmed(use, { getProcess })).toBe(true);
    expect(getProcess).toHaveBeenLastCalledWith(ref, "original-process");
    expect(await owner.release(use)).toBe(false);
    expect(await sweep.tryAcquire(target)).toBeUndefined();

    const provisioned = new Map([[ref.name, { metadata: ref } as AxTask]]);
    const getTask = vi.fn<AxClient["getTask"]>(async task => provisioned.get(task.name));
    const deleteTask = vi.fn<AxClient["deleteTask"]>(async task => {
      expect(task).toEqual(ref);
      expect(await owner.tryAcquire(target)).toBeUndefined();
      provisioned.delete(task.name);
    });
    await expect(sweepAxToolSandboxRetirement(sweep, { getTask, deleteTask }, { atespace: "tools", before, limits: batch, retryDelayMs }))
      .resolves.toEqual({ retired: 1, pending: 0, skipped: 0 });
    expect(deleteTask).toHaveBeenCalledOnce();
    expect(deleteTask).toHaveBeenCalledWith(ref);
    expect(provisioned.has(ref.name)).toBe(false);
    const next = await sweep.tryAcquire(target);
    expect(next).toBeDefined();
    expect(next!.name).not.toBe(use.name);
  });

  it("accepts the original Start acknowledgement when a concurrent recovery already saw its receipt", async () => {
    const target = scope("f");
    const use = (await owner.tryAcquire(target))!;
    const upload = planAxToolExecution(use, ["tool"]);
    const { execution } = upload;
    const launcher = new AxToolSandboxInvocation(first);
    const recovery = new AxToolSandboxInvocation(second);
    const reader = { async *readFile() {
      yield Buffer.from(JSON.stringify({ version: 1, executionId: execution.executionId, requestHash: execution.requestHash, exitCode: 0 }));
    } };
    const startProcess = vi.fn<AxGuestClient["startProcess"]>(async () => {
      expect(await recovery.recover(target, reader)).toEqual({ status: "exited", exitCode: 0 });
      expect(await sweep.tryAcquire(target)).toBeUndefined();
      return { processId: "remote-1", state: "PROCESS_STATE_RUNNING", exitCode: 0 };
    });
    expect(await recovery.recover({ ...use, owner: "another-owner" }, reader)).toEqual({ status: "missing" });
    expect(await recovery.recover(target, reader)).toEqual({ status: "preparing" });
    await expect(launcher.start(use, upload, { startProcess }, 5000)).resolves.toBe("remote-1");
    expect(await owner.release(use)).toBe(false);
    expect(await launcher.retireAfterExit(use, execution)).toBe(true);
  });
});
