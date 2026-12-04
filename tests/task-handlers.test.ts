import { describe, expect, it, vi } from "vitest";

import { applyTaskPrecheck, runLaneTask, type LaneTaskRunnerDeps } from "../apps/server/src/lane-task-runner.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { AgentTaskHandler, LaneTaskHandler, TaskHandler } from "../apps/server/src/ports/task-handler.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskConsoleRegistry, createTaskHandlerRegistry, MODULE_TRIGGERS } from "../apps/server/src/task-handlers.ts";
import { moduleTaskConsoleHooks } from "../apps/server/src/modules/index.ts";
import { isRerunnableTaskTrigger } from "../apps/server/src/http/task-rerun.ts";
import { TRIGGER_TRAITS } from "../apps/server/src/trigger-traits.ts";
import type { Task, TriggerType } from "../packages/shared/src/index.ts";

// consolidation-plan-2026-11「1.3 的 MR 拆分」H1：注册表与车道调用框架。

function laneHandler(overrides: Partial<LaneTaskHandler> = {}): LaneTaskHandler {
  return { kind: "lane", triggers: ["PROFILE_DEPENDENCY_SCAN"], lane: "background", backendSupport: () => ({ status: "supported" }), run: async () => ({ status: "COMPLETED" }), ...overrides };
}

/**
 * 1.2 M8d-3 起没有过渡表，注册表要求每种模块触发类型都有处理器。这几条用例只看依赖扫描这一个处理器，
 * 其余模块触发类型各给一个替身：悬停是 background 的车道处理器，其余是 agent 处理器（与生产上的通道相同）。
 */
function otherModuleHandlers(): TaskHandler[] {
  return MODULE_TRIGGERS.filter((trigger) => trigger !== "PROFILE_DEPENDENCY_SCAN").map((trigger) =>
    trigger === "MR_REVIEW_VIEW_HOVER"
      ? laneHandler({ triggers: [trigger], lane: "background" })
      : ({ kind: "agent", triggers: [trigger] } as unknown as AgentTaskHandler));
}

describe("createTaskHandlerRegistry", () => {
  it("routes the lanes: the hover and dependency scan lane handlers background, everything else foreground; core triggers have no handler", () => {
    const registry = createTaskHandlerRegistry([laneHandler(), ...otherModuleHandlers()]);
    for (const trigger of Object.keys(TRIGGER_TRAITS) as TriggerType[]) {
      const background = trigger === "MR_REVIEW_VIEW_HOVER" || trigger === "PROFILE_DEPENDENCY_SCAN";
      expect(registry.laneOf(trigger), trigger).toBe(background ? "background" : "foreground");
      expect(Boolean(registry.forTrigger(trigger)), trigger).toBe(MODULE_TRIGGERS.includes(trigger));
    }
  });

  it("routes a registered lane handler by trigger and lane", () => {
    const handler = laneHandler({ lane: "foreground" });
    const registry = createTaskHandlerRegistry([handler, ...otherModuleHandlers()]);
    expect(registry.forTrigger("PROFILE_DEPENDENCY_SCAN")).toBe(handler);
    expect(registry.laneOf("PROFILE_DEPENDENCY_SCAN")).toBe("foreground");
  });

  it("refuses conflicts, core triggers, and a module trigger left without handler", () => {
    expect(() => createTaskHandlerRegistry([laneHandler(), laneHandler(), ...otherModuleHandlers()])).toThrow(/Two task handlers claim trigger PROFILE_DEPENDENCY_SCAN/);
    expect(() => createTaskHandlerRegistry([laneHandler({ triggers: ["SLASH_BATCH"] })])).toThrow(/not a module trigger/);
    expect(() => createTaskHandlerRegistry(otherModuleHandlers())).toThrow(/No task handler for module trigger PROFILE_DEPENDENCY_SCAN/);
  });

  it("routes a registered agent handler by trigger, on the foreground lane (H4 wired the agent extension points)", () => {
    const agent = { kind: "agent", triggers: ["PROFILE_DEPENDENCY_SCAN"] } as unknown as AgentTaskHandler;
    const registry = createTaskHandlerRegistry([agent, ...otherModuleHandlers()]);
    expect(registry.forTrigger("PROFILE_DEPENDENCY_SCAN")).toBe(agent);
    expect(registry.laneOf("PROFILE_DEPENDENCY_SCAN")).toBe("foreground");
  });
});

describe("createTaskConsoleRegistry (H6)", () => {
  it("routes exactly the three review view triggers to the module's console hooks", () => {
    const registry = createTaskConsoleRegistry(moduleTaskConsoleHooks({ store: new InMemoryStore() }));
    for (const trigger of Object.keys(TRIGGER_TRAITS) as TriggerType[]) {
      const reviewView = trigger === "MR_REVIEW_VIEW" || trigger === "MR_REVIEW_VIEW_COMPARE" || trigger === "MR_REVIEW_VIEW_HOVER";
      expect(Boolean(registry.forTrigger(trigger)?.cancel), trigger).toBe(reviewView);
    }
  });

  it("keeps the rerun exclusions of before: review view and profile scan/notice triggers through their modules, the rest in the kernel table (H6b-2, P2-6)", () => {
    const registry = createTaskConsoleRegistry(moduleTaskConsoleHooks({ store: new InMemoryStore() }));
    const notRerunnable = new Set<TriggerType>([
      "SESSION_OPEN", "SESSION_CLOSE", "MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE", "MR_REVIEW_VIEW_HOVER",
      "PROFILE_DEPENDENCY_SCAN", "PROFILE_CHANGE_NOTICE",
    ]);
    for (const trigger of Object.keys(TRIGGER_TRAITS) as TriggerType[]) {
      const entry = registry.forTrigger(trigger);
      const moduleRerunnable = entry ? entry.rerunnable === true : undefined;
      expect(moduleRerunnable ?? isRerunnableTaskTrigger(trigger), trigger).toBe(!notRerunnable.has(trigger));
    }
  });

  it("hangs only comparison tasks under a parent and adds the review view summary only when a view task is among the children (H6b-2)", async () => {
    const store = new InMemoryStore();
    const hooks = createTaskConsoleRegistry(moduleTaskConsoleHooks({ store })).forTrigger("MR_REVIEW_VIEW")!;
    const ports = {} as ModulePorts;
    const hover = { id: "h1", trigger: "MR_REVIEW_VIEW_HOVER", status: "COMPLETED", payload: {} } as unknown as Task;
    expect(await hooks.parentTaskId?.(hover, ports)).toBeUndefined();
    expect(await hooks.parentRowFields?.([hover], ports)).toBeUndefined();
    const view = { id: "v1", trigger: "MR_REVIEW_VIEW", status: "RUNNING", payload: {} } as unknown as Task;
    expect(await hooks.parentRowFields?.([hover, view], ports)).toEqual({ reviewView: { status: "RUNNING", viewTaskId: "v1", viewTaskStatus: "RUNNING" } });
  });

  it("clears its orphaned pending index even when the PostgreSQL handoff delete fails", async () => {
    const store = new InMemoryStore();
    const { view } = await store.createReviewView({ projectId: 7, mergeRequestIid: 3, generation: 1,
      headSha: "head", baseSha: "base", startSha: "start", reviewTaskId: "review", status: "GENERATING" });
    await store.updateReviewView(view.id, { viewTaskId: "producer" });
    const task = await store.createTask({
      trigger: "MR_REVIEW_VIEW_HOVER", project: { id: 7, pathWithNamespace: "group/project" }, agent: "codex",
      mergeRequest: { iid: 3, sourceBranch: "feature", targetBranch: "main" }, headSha: "head", generation: 1,
      payload: { reviewViewHover: { viewId: view.id, reviewTaskId: "review", viewTaskId: "producer", handoff: "postgres" } },
    });
    const saved = await store.saveReviewViewHover(view.id, { status: "pending", summary: { status: "pending", source: {}, headSha: "head",
      newDiagnostics: 0, newDiagnosticsOutsideDiff: 0, diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: [] }, files: {} }, "producer");
    expect(saved).toBe(true);
    const remove = vi.fn(async () => { throw new Error("connection timeout"); });
    const hoverDiffPostgres = { remove, read: async () => undefined, write: async () => "stored" as const,
      retention: { key: "test", owner: "reviewView" as const, sweep: async () => ({ removed: 0 }) } };
    const hooks = createTaskConsoleRegistry(moduleTaskConsoleHooks({ store, config: loadConfig({}), hoverDiffPostgres })).forTrigger(task.trigger)!;
    const cancel = async () => Boolean(await store.updateTaskIfStatus(task.id, "PENDING", { status: "CANCELLED" }));
    await expect(hooks.cancel!(task, cancel, {} as ModulePorts)).resolves.toBe(true);
    await expect(store.getTask(task.id)).resolves.toMatchObject({ status: "CANCELLED" });
    await expect(store.getReviewViewHoverSummary(view.id)).resolves.toBeUndefined();
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ viewId: view.id, viewTaskId: "producer" }));
    expect((await store.getLogs(task.id)).map(log => log.message)).toContain("临时类型差异清理未完成");
  });

  it("does not delete a bound hover index when cancelling a historical unbound task", async () => {
    const store = new InMemoryStore();
    const { view } = await store.createReviewView({ projectId: 7, mergeRequestIid: 3, generation: 1,
      headSha: "head", baseSha: "base", startSha: "start", reviewTaskId: "review", status: "GENERATING" });
    const task = await store.createTask({ trigger: "MR_REVIEW_VIEW_HOVER", project: { id: 7, pathWithNamespace: "group/project" }, agent: "codex",
      mergeRequest: { iid: 3, sourceBranch: "feature", targetBranch: "main" }, headSha: "head", generation: 1,
      payload: { reviewViewHover: { viewId: view.id, reviewTaskId: "review" } } });
    await store.updateReviewView(view.id, { status: "READY", viewTaskId: "new-producer" });
    const index = { status: "ready" as const, summary: { status: "ready" as const, source: {}, headSha: "head",
      newDiagnostics: 0, newDiagnosticsOutsideDiff: 0, diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: [] }, files: {} };
    expect(await store.saveReviewViewHover(view.id, index, "new-producer")).toBe(true);
    const hooks = createTaskConsoleRegistry(moduleTaskConsoleHooks({ store })).forTrigger(task.trigger)!;
    const cancel = async () => Boolean(await store.updateTaskIfStatus(task.id, "PENDING", { status: "CANCELLED" }));
    await expect(hooks.cancel!(task, cancel, {} as ModulePorts)).resolves.toBe(true);
    expect(await store.getTask(task.id)).toMatchObject({ status: "CANCELLED" });
    expect(await store.getReviewViewHoverSummary(view.id)).toMatchObject({ status: "ready" });
  });

  it("refuses two console hooks for one trigger", () => {
    expect(() => createTaskConsoleRegistry([{ triggers: ["MR_REVIEW_VIEW"] }, { triggers: ["MR_REVIEW_VIEW"] }])).toThrow(/Two console hooks claim trigger MR_REVIEW_VIEW/);
  });
});

describe("applyTaskPrecheck: a module that stood the task down itself (1.2 M8d-3)", () => {
  it("does not claim the task and writes nothing: no status, no log, no afterStandDown", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "MR_REVIEW_VIEW",
      project: { id: 7, pathWithNamespace: "group/project" },
      agent: "codex",
      payload: {},
    });
    const afterStandDown = vi.fn(async () => undefined);
    const handler = { precheck: async () => ({ stoodDown: true as const }), afterStandDown };
    const logsBefore = (await store.getLogs(task.id)).length;

    expect(await applyTaskPrecheck(handler, task, { store, ports: { log: vi.fn() } as unknown as ModulePorts })).toBe(false);
    expect((await store.getTask(task.id))?.status).toBe(task.status);
    expect(await store.getLogs(task.id)).toHaveLength(logsBefore);
    expect(afterStandDown).not.toHaveBeenCalled();
  });
});

describe("runLaneTask", () => {
  async function harness(overrides: Partial<Task> = {}) {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "PROFILE_DEPENDENCY_SCAN",
      project: { id: 7, pathWithNamespace: "group/project" },
      agent: "codex",
      payload: {},
      ...(overrides.processAfter ? { processAfter: overrides.processAfter } : {}),
    });
    const portLog = vi.fn();
    const enqueue = vi.fn<LaneTaskRunnerDeps["enqueue"]>(async () => undefined);
    const watch = vi.fn<LaneTaskRunnerDeps["startCancellationWatch"]>(() => () => undefined);
    const registerAbort = vi.fn<LaneTaskRunnerDeps["registerAbort"]>(() => () => undefined);
    const deps: LaneTaskRunnerDeps = {
      store,
      ports: { log: portLog } as unknown as ModulePorts,
      enqueue,
      runOwner: () => "owner-1",
      claimUntil: (now) => new Date(now.getTime() + 60_000).toISOString(),
      startClaimHeartbeat: () => () => undefined,
      startCancellationWatch: watch,
      registerAbort,
      snapshotWorkspace: async () => ({ path: "/tmp/snapshot", release: async () => undefined }),
    };
    const logs = async () => (await store.getLogs(task.id)).map((log) => log.message);
    return { store, task, deps, portLog, enqueue, watch, registerAbort, logs };
  }

  it("claims, logs the start, writes COMPLETED and then the completion line with the summary (dependency scan wording)", async () => {
    const { store, task, deps, logs, watch } = await harness();
    let phase: string | undefined;
    await runLaneTask(laneHandler({
      claimPhase: "EXECUTING",
      run: async (ctx) => { phase = ctx.task.workerPhase; return { status: "COMPLETED", summary: "3 manifests" }; },
    }), task, deps);
    expect(phase).toBe("EXECUTING");
    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect(await logs()).toEqual(["Starting PROFILE_DEPENDENCY_SCAN", "Task completed: 3 manifests"]);
    expect(watch).not.toHaveBeenCalled();
  });

  it("logs a failure before writing FAILED with the reason, for a thrown run too", async () => {
    const { store, task, deps, logs } = await harness();
    await runLaneTask(laneHandler({ run: async () => { throw new Error("boom"); } }), task, deps);
    const failed = await store.getTask(task.id);
    expect(failed?.status).toBe("FAILED");
    expect(failed?.errorMessage).toBe("boom");
    expect(await logs()).toEqual(["Starting PROFILE_DEPENDENCY_SCAN", "Task failed: boom"]);
  });

  it("writes a given end log verbatim, without prefix, before the status (pre-warm wording)", async () => {
    const { store, task, deps, logs } = await harness();
    await runLaneTask(laneHandler({ run: async () => ({ status: "FAILED", reason: "Task failed: x", log: "Task failed: x" }) }), task, deps);
    expect((await store.getTask(task.id))?.errorMessage).toBe("Task failed: x");
    expect(await logs()).toEqual(["Starting PROFILE_DEPENDENCY_SCAN", "Task failed: x"]);
  });

  it("writes nothing when the run reports it ended elsewhere", async () => {
    const { store, task, deps, logs } = await harness();
    await runLaneTask(laneHandler({ run: async () => ({ endedElsewhere: true }) }), task, deps);
    expect((await store.getTask(task.id))?.status).toBe("RUNNING");
    expect(await logs()).toEqual(["Starting PROFILE_DEPENDENCY_SCAN"]);
  });

  it("leaves a waiting task PENDING, unclaimed and not requeued", async () => {
    const { store, task, deps, logs, enqueue } = await harness();
    const run = vi.fn<LaneTaskHandler["run"]>();
    await runLaneTask(laneHandler({ precheck: async () => ({ wait: true }), run }), task, deps);
    expect((await store.getTask(task.id))?.status).toBe("PENDING");
    expect(run).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(await logs()).toEqual([]);
  });

  it("stands down with the handler's status, then its log, then its cleanup; no run and no onSettled", async () => {
    const { store, task, deps, logs } = await harness();
    const afterStandDown = vi.fn<NonNullable<LaneTaskHandler["afterStandDown"]>>(async () => undefined);
    const onSettled = vi.fn<NonNullable<LaneTaskHandler["onSettled"]>>(async () => undefined);
    const run = vi.fn<LaneTaskHandler["run"]>();
    await runLaneTask(laneHandler({
      precheck: async () => ({ standDown: { status: "CANCELLED", reason: "off", log: "类型信息任务未运行：off" } }),
      afterStandDown,
      onSettled,
      run,
    }), task, deps);
    const ended = await store.getTask(task.id);
    expect([ended?.status, ended?.errorMessage]).toEqual(["CANCELLED", "off"]);
    expect(await logs()).toEqual(["类型信息任务未运行：off"]);
    expect(afterStandDown).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }), "CANCELLED", deps.ports);
    expect(run).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("catches a stand-down cleanup or settle hook that throws synchronously, logging it through the ports", async () => {
    const stoodDown = await harness();
    await expect(runLaneTask(laneHandler({
      precheck: async () => ({ standDown: { status: "SUPERSEDED", reason: "stale" } }),
      afterStandDown: () => { throw new Error("sync cleanup"); },
    }), stoodDown.task, stoodDown.deps)).resolves.toBeUndefined();
    expect(stoodDown.portLog).toHaveBeenCalledWith(expect.stringContaining("sync cleanup"));

    const settled = await harness();
    await expect(runLaneTask(laneHandler({
      onSettled: () => { throw new Error("sync settle"); },
    }), settled.task, settled.deps)).resolves.toBeUndefined();
    expect(settled.portLog).toHaveBeenCalledWith(expect.stringContaining("sync settle"));
  });

  it("releases every snapshot and still settles when one release fails", async () => {
    const { task, deps, portLog } = await harness();
    const second = vi.fn<() => Promise<void>>(async () => undefined);
    const releases = [vi.fn<() => Promise<void>>(async () => { throw new Error("busy"); }), second];
    deps.snapshotWorkspace = async () => ({ path: "/tmp/snapshot", release: releases.shift()! });
    const onSettled = vi.fn<NonNullable<LaneTaskHandler["onSettled"]>>(async () => undefined);
    await runLaneTask(laneHandler({
      run: async (ctx) => {
        await ctx.snapshotWorkspace({ shas: [], readOnly: true });
        await ctx.snapshotWorkspace({ shas: [], readOnly: true });
        return { status: "COMPLETED" };
      },
      onSettled,
    }), task, deps);
    expect(second).toHaveBeenCalledOnce();
    expect(onSettled).toHaveBeenCalledOnce();
    expect(portLog).toHaveBeenCalledWith(expect.stringContaining("snapshot release failed: busy"));
  });

  it("tells onSettled when the terminal status was written elsewhere, and keeps a failing end log from failing the run", async () => {
    const elsewhere = await harness();
    const onSettled = vi.fn<NonNullable<LaneTaskHandler["onSettled"]>>(async () => undefined);
    await runLaneTask(laneHandler({
      run: async (ctx) => {
        await elsewhere.store.updateTask(ctx.task.id, { status: "CANCELLED" });
        return { endedElsewhere: true };
      },
      onSettled,
    }), elsewhere.task, elsewhere.deps);
    expect(onSettled).toHaveBeenCalledWith(expect.anything(), "CANCELLED", elsewhere.deps.ports, { settledByThisRun: false });

    const logFails = await harness();
    const addLog = logFails.store.addLog.bind(logFails.store);
    vi.spyOn(logFails.store, "addLog").mockImplementation(async (taskId, stream, message) => {
      if (message === "依赖预热完成") throw new Error("log down");
      return addLog(taskId, stream, message);
    });
    await runLaneTask(laneHandler({ run: async () => ({ status: "COMPLETED", log: "依赖预热完成" }) }), logFails.task, logFails.deps);
    expect((await logFails.store.getTask(logFails.task.id))?.status).toBe("COMPLETED");
  });

  it("returns without logging or running when the claim is lost", async () => {
    const { store, task, deps, logs } = await harness();
    vi.spyOn(store, "claimProcessTask").mockResolvedValue(undefined);
    const run = vi.fn<LaneTaskHandler["run"]>();
    await runLaneTask(laneHandler({ run }), task, deps);
    expect(run).not.toHaveBeenCalled();
    expect(await logs()).toEqual([]);
  });

  it("writes nothing when the run throws after its cancellation fired", async () => {
    const { store, task, deps, logs } = await harness();
    let abort: (() => void) | undefined;
    deps.registerAbort = (_taskId, fire) => { abort = fire; return () => undefined; };
    await runLaneTask(laneHandler({
      watchCancellation: true,
      run: async () => { abort?.(); throw new Error("killed"); },
    }), task, deps);
    expect((await store.getTask(task.id))?.status).toBe("RUNNING");
    expect(await logs()).toEqual(["Starting PROFILE_DEPENDENCY_SCAN"]);
  });

  it("does not log or clean up a stand-down whose write lost to another writer", async () => {
    const { store, task, deps, logs } = await harness();
    const afterStandDown = vi.fn<NonNullable<LaneTaskHandler["afterStandDown"]>>(async () => undefined);
    await runLaneTask(laneHandler({
      precheck: async () => {
        await store.updateTask(task.id, { status: "CANCELLED" });
        return { standDown: { status: "SUPERSEDED", reason: "stale", log: "类型信息任务未运行：stale" } };
      },
      afterStandDown,
    }), task, deps);
    expect((await store.getTask(task.id))?.status).toBe("CANCELLED");
    expect(await logs()).toEqual([]);
    expect(afterStandDown).not.toHaveBeenCalled();
  });

  it("marks a re-run after a restart in the start log and tells startLog", async () => {
    const first = await harness();
    await first.store.claimProcessTask({ taskId: first.task.id, runOwner: "old", claimUntil: new Date(Date.now() - 1).toISOString(), workerPhase: "EXECUTING", now: new Date().toISOString() });
    const running = (await first.store.getTask(first.task.id))!;
    expect(running.status).toBe("RUNNING");
    await runLaneTask(laneHandler(), running, first.deps);
    expect((await first.logs())[0]).toBe("Starting PROFILE_DEPENDENCY_SCAN (again, after a restart)");

    const second = await harness();
    await second.store.claimProcessTask({ taskId: second.task.id, runOwner: "old", claimUntil: new Date(Date.now() - 1).toISOString(), workerPhase: "EXECUTING", now: new Date().toISOString() });
    const startLog = vi.fn<NonNullable<LaneTaskHandler["startLog"]>>(() => "custom start");
    await runLaneTask(laneHandler({ startLog }), (await second.store.getTask(second.task.id))!, second.deps);
    expect(startLog).toHaveBeenCalledWith(expect.objectContaining({ status: "RUNNING" }), { rerun: true });
  });

  it("does not call onSettled while the task is still RUNNING", async () => {
    const { task, deps } = await harness();
    const onSettled = vi.fn<NonNullable<LaneTaskHandler["onSettled"]>>(async () => undefined);
    await runLaneTask(laneHandler({ run: async () => ({ endedElsewhere: true }), onSettled }), task, deps);
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("requeues a PENDING task before processAfter without calling the precheck", async () => {
    const { task, deps, enqueue } = await harness({ processAfter: new Date(Date.now() + 60_000).toISOString() });
    const precheck = vi.fn<NonNullable<LaneTaskHandler["precheck"]>>();
    await runLaneTask(laneHandler({ precheck }), task, deps);
    expect(enqueue).toHaveBeenCalledWith(task.id, { delayMs: expect.any(Number) });
    expect(precheck).not.toHaveBeenCalled();
  });

  it("decides cancellation watching per task when the handler gives a function", async () => {
    const { task, deps, watch, registerAbort } = await harness();
    const decide = vi.fn<(task: Task) => boolean>(() => false);
    await runLaneTask(laneHandler({ watchCancellation: decide }), task, deps);
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ id: task.id, status: "RUNNING" }));
    expect(watch).not.toHaveBeenCalled();
    expect(registerAbort).not.toHaveBeenCalled();
  });

  it("watches cancellation when the handler asks, releases snapshots, and calls onSettled with the latest terminal status", async () => {
    const { task, deps, watch, registerAbort } = await harness();
    const release = vi.fn<() => Promise<void>>(async () => undefined);
    deps.snapshotWorkspace = async () => ({ path: "/tmp/snapshot", release });
    const onSettled = vi.fn<NonNullable<LaneTaskHandler["onSettled"]>>(async () => undefined);
    await runLaneTask(laneHandler({
      watchCancellation: true,
      run: async (ctx) => { await ctx.snapshotWorkspace({ shas: ["abc"], readOnly: true }); return { status: "COMPLETED" }; },
      onSettled,
    }), task, deps);
    expect(watch).toHaveBeenCalledOnce();
    expect(registerAbort).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }), "COMPLETED", deps.ports, { settledByThisRun: true });
  });
});
