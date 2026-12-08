import { describe, expect, it, vi } from "vitest";

import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { observeAxWorkerExecutionFailure } from "../apps/server/src/runtime/ax/worker-runtime.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { AgentTaskHandler, BackendSupport } from "../apps/server/src/ports/task-handler.ts";
import { RUNNER_ROUTE_PAYLOAD_KEY } from "../apps/server/src/runner-route.ts";
import { backendSupport } from "../apps/server/src/trigger-backend-support.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";
import { moduleTaskHandlers } from "../apps/server/src/modules/index.ts";
import * as workerModule from "../apps/server/src/worker.ts";
import type { WorkerAxRuntime, WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { createEnforceWorker, defaultTaskHandlers } from "./helpers/enforce-worker.ts";

/**
 * consolidation-plan-2026-11 阶段二 2.9 R2b: with docker as the main backend and RUNNER_AX_PROJECTS set, an agent task is
 * routed when it is claimed (runner-route.ts), the route is written onto its payload once, and a type AX rejects fails with
 * its explanation (2.0 E4). From 2.9 R4a the worker runs a task routed to AX on the rollout's AX runtime (`axRollout`); a worker
 * given none refuses it, and such a task waits and is never run on Docker instead. Without the list nothing changes.
 */
/**
 * A stand-in for the rollout's AX runtime: it has no AX client, so a task that reaches the AX path fails there. These tests
 * only check that the task went to AX, not to Docker, and was not refused; tests/worker-ax.test.ts runs one to completion.
 */
function fakeAxRollout(): WorkerAxRuntime {
  const runtime = { workspaceConfig: { gitlabToken: "token" } } as unknown as WorkerAxRuntime;
  runtime.observeExecutionFailure = (input) => observeAxWorkerExecutionFailure(runtime, input);
  return runtime;
}
const REFUSED = "AX task requires its AX Worker; refusing Docker fallback";
const PROJECT = { id: 123, pathWithNamespace: "group/project", webUrl: "https://gitlab.example/group/project", defaultBranch: "main" };

function config(axProjects?: string[]): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    ...(axProjects ? { axProjects } : {}),
  };
}

type RunWorker = Awaited<ReturnType<typeof createEnforceWorker>>;

async function run(options: {
  axProjects?: string[]; axSupport?: BackendSupport; workspacePath?: string; axRollout?: WorkerAxRuntime; payload?: Record<string, unknown>;
  runner?: DockerAgentRunner; whileRunning?: (worker: RunWorker) => Promise<void>;
}) {
  const store = new InMemoryStore();
  const task = await store.createTask({
    trigger: "PROFILE_HARVEST",
    project: PROJECT,
    agent: "codex",
    payload: { object_kind: "note", ...options.payload },
    ...(options.workspacePath ? { workspacePath: options.workspacePath } : {}),
  });
  const failures: Array<string | undefined> = [];
  const handler: AgentTaskHandler<{ built: true }> = {
    kind: "agent",
    triggers: ["PROFILE_HARVEST"],
    workspace: "platform",
    reportsToGitLab: false,
    backendSupport: (backend) => backend === "ax" ? options.axSupport ?? { status: "supported" } : { status: "supported" },
    prepare: async () => ({ state: { built: true } }),
    complete: async (ctx) => {
      await store.updateTaskIfStatusAndRunOwner(ctx.task.id, "RUNNING", ctx.runOwner, { status: "COMPLETED", completedAt: new Date().toISOString() });
    },
    fail: async (failedTask, input, runOwner) => {
      failures.push(input.errorMessage);
      const failed = await store.updateTaskIfStatusAndRunOwner(failedTask.id, "RUNNING", runOwner!, input);
      return { ...(failed ? { task: failed } : {}), shouldReport: false };
    },
    prompt: (_task, kit) => [kit.header, kit.contractPrecedence].join("\n\n"),
  };
  const runner = options.runner ?? { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
  const appConfig = config(options.axProjects);
  const preparation: WorkerPreparationDependencies = options.axRollout ? { axRollout: options.axRollout } : {};
  preparation.taskHandlers = defaultTaskHandlers(store, appConfig, preparation, { handlers: [handler] });
  const worker = await createEnforceWorker(store, appConfig, runner, undefined, preparation);
  // On the stand-in AX runtime the run fails on the AX path; what it leaves on the task is what the tests read.
  const processing = worker.processTask(task.id).catch(() => undefined);
  await options.whileRunning?.(worker);
  await processing;
  const after = (await store.getTask(task.id))!;
  const logs = (await store.getLogs(task.id)).map((log) => log.message);
  return { after, logs, failures, runnerCalls: (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls.length };
}

/** The kernel table's AX explanation for a type it rejects. */
function backendSupportReason(trigger: "CI_REBASE"): string {
  const support = backendSupport(trigger, "ax", {}, { forTrigger: () => undefined });
  if (support.status !== "rejected") throw new Error(`${trigger} is not rejected on AX`);
  return support.reason;
}

const routeOf = (task: { payload?: unknown }) => (task.payload as Record<string, unknown> | undefined)?.[RUNNER_ROUTE_PAYLOAD_KEY];

describe("2.9 R2b: the route is decided when an agent task is claimed", () => {
  it("changes nothing without RUNNER_AX_PROJECTS: the task runs on Docker and no route is written", async () => {
    const { after, runnerCalls } = await run({});
    expect(after.status).toBe("COMPLETED");
    expect(runnerCalls).toBe(1);
    expect(routeOf(after)).toBeUndefined();
  });

  it("runs a project outside the list on Docker and writes its route once", async () => {
    const { after, runnerCalls } = await run({ axProjects: ["other/project"] });
    expect(after.status).toBe("COMPLETED");
    expect(runnerCalls).toBe(1);
    expect(routeOf(after)).toBe("docker");
  });

  it("refuses a listed project's task when the worker has no AX runtime: it waits and never runs on Docker", async () => {
    for (const entry of ["123", "group/project"]) {
      const { after, logs, runnerCalls } = await run({ axProjects: [entry] });
      expect(after.status, entry).toBe("PENDING");
      expect(runnerCalls, entry).toBe(0);
      expect(logs, entry).toContain(REFUSED);
      // Not claimed, so not written: the next claim decides again.
      expect(routeOf(after), entry).toBeUndefined();
    }
  });

  it("runs a listed project's task on the rollout's AX runtime (2.9 R4a): claimed, routed to AX, never on Docker", async () => {
    for (const entry of ["123", "group/project"]) {
      const { after, logs, runnerCalls } = await run({ axProjects: [entry], axRollout: fakeAxRollout() });
      expect(after.status, entry).not.toBe("PENDING");
      expect(routeOf(after), entry).toBe("ax");
      expect(logs, entry).not.toContain(REFUSED);
      expect(runnerCalls, entry).toBe(0);
    }
  });

  it("still runs a project outside the list on Docker when the worker has the rollout's AX runtime (2.9 R4a)", async () => {
    const { after, runnerCalls } = await run({ axProjects: ["other/project"], axRollout: fakeAxRollout() });
    expect(after.status).toBe("COMPLETED");
    expect(runnerCalls).toBe(1);
    expect(routeOf(after)).toBe("docker");
  });

  it("fails a listed task whose type AX rejects, with its explanation (2.0 E4), without running the agent", async () => {
    const reason = "AX 运行环境暂不支持画像收集，请先从灰度名单中移除该项目。";
    const { after, failures, runnerCalls } = await run({ axProjects: ["123"], axSupport: { status: "rejected", reason } });
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe(reason);
    expect(failures).toEqual([reason]);
    expect(runnerCalls).toBe(0);
    expect(routeOf(after)).toBe("ax");
  });

  it("refuses a rejected type again when it is reclaimed with its route written but no AX execution record (2.9 R4a)", async () => {
    // Interrupted after the claim wrote the route and before the task failed: the next claim refuses it again. Before this
    // check the saved route skipped 2.0 E4, so the task waited here and, given the rollout's runtime, ran on AX.
    const reason = "AX 运行环境暂不支持画像收集，请先从灰度名单中移除该项目。";
    const { after, failures, runnerCalls } = await run({
      axProjects: ["123"], axSupport: { status: "rejected", reason }, payload: { [RUNNER_ROUTE_PAYLOAD_KEY]: "ax" },
    });
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe(reason);
    expect(failures).toEqual([reason]);
    expect(runnerCalls).toBe(0);
  });

  it("never fails a task already started on AX because its type is rejected: an AX execution record skips 2.0 E4", async () => {
    const reason = "AX 运行环境暂不支持画像收集，请先从灰度名单中移除该项目。";
    const { after, failures, logs } = await run({
      axProjects: ["123"], axSupport: { status: "rejected", reason },
      payload: { [RUNNER_ROUTE_PAYLOAD_KEY]: "ax", runnerSandbox: { backend: "ax" } },
    });
    // No AX runtime in this worker: the started task waits for one, as any saved AX route does, and is not failed.
    expect(after.status).toBe("PENDING");
    expect(failures).toEqual([]);
    expect(logs).toContain(REFUSED);
  });

  it("returns a Docker task stopped mid-run by shutdown() under the rollout to PENDING, its route still docker (2.9 R4a)", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const executePrompt = vi.fn((options: { abortSignal?: AbortSignal }) => {
      started();
      return new Promise<number>((_resolve, reject) => {
        options.abortSignal?.addEventListener("abort", () => reject(options.abortSignal!.reason), { once: true });
      });
    });
    let drained: unknown = "not called";
    const { after, logs } = await run({
      axProjects: ["other/project"],
      axRollout: fakeAxRollout(),
      runner: { executePrompt } as unknown as DockerAgentRunner,
      whileRunning: async (worker) => {
        await running;
        drained = await worker.shutdown(5000).then(() => "drained", (error: unknown) => error);
      },
    });
    expect(executePrompt).toHaveBeenCalledTimes(1);
    expect(drained).toBe("drained");
    expect(after.status, JSON.stringify(logs)).toBe("PENDING");
    expect(routeOf(after)).toBe("docker");
    expect(after.runOwner ?? undefined).toBeUndefined();
    expect(logs).toContain("AX worker detached for shutdown");
  });

  it("clears a workspace path copied from an AX sandbox when the task routes to Docker", async () => {
    const stale = `${AX_WORKSPACE_ROOT}/repositories/group-project-7`;
    const { after, logs } = await run({ axProjects: ["other/project"], workspacePath: stale });
    expect(routeOf(after)).toBe("docker");
    expect(after.workspacePath ?? "").not.toBe(stale);
    expect(logs).toContain(`Preparing a fresh Docker workspace; ${stale} belongs to an earlier task's AX sandbox`);
  });
});

describe("2.0 E4 for a kernel task type (2.9 R2b)", () => {
  it("fails a listed project's /ci-rebase without a frozen target through the ordinary failure path", async () => {
    const store = new InMemoryStore();
    const appConfig = config(["123"]);
    const task = await store.createTask({ trigger: "CI_REBASE", project: PROJECT, agent: "codex", payload: {} });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, appConfig, runner);

    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe(backendSupportReason("CI_REBASE"));
    expect(routeOf(after)).toBe("ax");
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain(`Task failed: ${backendSupportReason("CI_REBASE")}`);
  });
});

describe("2.9 R2b through the production factory", () => {
  /** The composition root's handlers and createWorkerForQueue, with the config's RUNNER_AX_PROJECTS list. */
  function productionWorker(store: InMemoryStore, appConfig: AppConfig, runner: DockerAgentRunner, axRollout?: WorkerAxRuntime) {
    const registry = createTaskHandlerRegistry(moduleTaskHandlers({
      store,
      config: appConfig,
      prepareDefaultBranchCheckout: async () => { throw new Error("unused"); },
      log: () => undefined,
      gitlabClient: () => undefined,
      enqueueTask: () => undefined,
      tasks: () => undefined,
      harvestGitLab: () => undefined,
    }));
    return workerModule.createWorkerForQueue({
      store,
      config: appConfig,
      runner,
      reporter: {} as never,
      workspaceProvider: {} as never,
      queue: { enqueue: async () => undefined, enqueueReportRetry: async () => undefined } as never,
      taskHandlers: { registry, ports: {} as ModulePorts },
      // index.ts hands the rollout's AX runtime only when the main backend is not AX (2.9 R4a).
      ...(axRollout ? { axRollout } : {}),
    });
  }

  it("refuses a listed task of a type AX supports before any claim when no rollout runtime is handed in", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", project: PROJECT, agent: "codex", payload: {} });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;

    await productionWorker(store, config(["123"]), runner).processTask(task.id);

    expect((await store.getTask(task.id))?.status).toBe("PENDING");
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain(REFUSED);
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("hands axRollout through createWorkerForQueue: a listed task is claimed and routed to AX, not refused (2.9 R4a)", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", project: PROJECT, agent: "codex", payload: {} });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;

    await productionWorker(store, config(["123"]), runner, fakeAxRollout()).processTask(task.id).catch(() => undefined);

    const after = (await store.getTask(task.id))!;
    expect(after.status).not.toBe("PENDING");
    expect(routeOf(after)).toBe("ax");
    expect((await store.getLogs(task.id)).map((log) => log.message)).not.toContain(REFUSED);
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("drains on shutdown under the rollout: after shutdown() the worker claims nothing, Docker tasks included (2.9 R4a)", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", project: PROJECT, agent: "codex", payload: {} });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const worker = productionWorker(store, config(["other/project"]), runner, fakeAxRollout());

    await worker.shutdown(1000);
    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("PENDING");
    expect(routeOf(after)).toBeUndefined();
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("accepts no report retry after shutdown() under the rollout, as on an AX main backend; without AX it still runs (2.9 R4b)", async () => {
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    type Owned = { processReportRetryOwned: (taskId: string, now: Date) => Promise<void> };
    const rollout = productionWorker(new InMemoryStore(), config(["other/project"]), runner, fakeAxRollout());
    const rolloutOwned = vi.spyOn(rollout as unknown as Owned, "processReportRetryOwned").mockResolvedValue(undefined);
    await rollout.shutdown(1000);
    await rollout.processReportRetry("task-1", new Date());
    expect(rolloutOwned).not.toHaveBeenCalled();

    const docker = productionWorker(new InMemoryStore(), config(), runner);
    const dockerOwned = vi.spyOn(docker as unknown as Owned, "processReportRetryOwned").mockResolvedValue(undefined);
    await docker.shutdown(1000);
    await docker.processReportRetry("task-1", new Date());
    expect(dockerOwned).toHaveBeenCalledTimes(1);
  });

  it("reads the controlled MR writer state from the rollout's AX runtime only for a task routed to AX (2.9 R4b)", async () => {
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const state = { taskId: "t", launch: { writeScope: { generation: 1 } } };
    const get = vi.fn(async () => state);
    const worker = productionWorker(new InMemoryStore(), config(["123"]), runner,
      { ...fakeAxRollout(), controlled: { store: { get } } } as unknown as WorkerAxRuntime);
    const writerState = (task: unknown) => (worker as unknown as { controlledMrWriterState: (task: unknown) => Promise<unknown> })
      .controlledMrWriterState(task);
    const task = (route: "ax" | "docker") => ({ id: "t", project: PROJECT, mergeRequest: { iid: 1 },
      payload: { runnerControlledMrPostflight: {}, [RUNNER_ROUTE_PAYLOAD_KEY]: route } });

    expect(await writerState(task("docker"))).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(await writerState(task("ax"))).toBe(state);
    expect(get).toHaveBeenCalledWith("t");
  });

  it("routes a listed review view to AX and never refuses it there (2.3-8): it waits for its AX Worker, or runs on AX, never on Docker", async () => {
    const store = new InMemoryStore();
    const create = (iid: number) => store.createTask({ trigger: "MR_REVIEW_VIEW", project: PROJECT, agent: "codex",
      mergeRequest: { iid, sourceBranch: "feature", targetBranch: "main" }, headSha: "a".repeat(40), payload: {} });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const appConfig = config(["123"]);
    expect(backendSupport("MR_REVIEW_VIEW", "ax", {}, createTaskHandlerRegistry(moduleTaskHandlers({
      store, config: appConfig, prepareDefaultBranchCheckout: async () => { throw new Error("unused"); }, log: () => undefined,
      gitlabClient: () => undefined, enqueueTask: () => undefined, tasks: () => undefined, harvestGitLab: () => undefined,
    })))).toEqual({ status: "supported" });

    // No rollout AX runtime handed in: the view waits, as any listed task does, and is not failed by 2.0 E4.
    const waiting = await create(7);
    await productionWorker(store, appConfig, runner).processTask(waiting.id);
    expect((await store.getTask(waiting.id))?.status).toBe("PENDING");
    expect((await store.getLogs(waiting.id)).map((log) => log.message)).toContain(REFUSED);

    // With it, the view is claimed and routed to AX (the stand-in runtime then fails on the AX path), never run on Docker.
    const routed = await create(8);
    await productionWorker(store, appConfig, runner, fakeAxRollout()).processTask(routed.id).catch(() => undefined);
    const after = (await store.getTask(routed.id))!;
    expect(after.status).not.toBe("PENDING");
    expect(routeOf(after)).toBe("ax");
    expect((await store.getLogs(routed.id)).map((log) => log.message)).not.toContain(REFUSED);
    expect(after.errorMessage ?? "").not.toContain("暂不支持生成审查视图");
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("fails a listed profile harvest with the profile handler's own AX explanation (its backendSupport rejects AX)", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "PROFILE_HARVEST", project: PROJECT, agent: "codex", payload: {} });
    const runner = { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
    const appConfig = config(["123"]);
    const expected = backendSupport("PROFILE_HARVEST", "ax", {}, createTaskHandlerRegistry(moduleTaskHandlers({
      store, config: appConfig, prepareDefaultBranchCheckout: async () => { throw new Error("unused"); }, log: () => undefined,
      gitlabClient: () => undefined, enqueueTask: () => undefined, tasks: () => undefined, harvestGitLab: () => undefined,
    })));
    expect(expected.status).toBe("rejected");

    await productionWorker(store, appConfig, runner).processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toBe(expected.status === "rejected" ? expected.reason : "");
    expect(routeOf(after)).toBe("ax");
    expect(runner.executePrompt).not.toHaveBeenCalled();
  });

  it("admits both AX project tasks when the deployment provides project reference preparation", () => {
    const registry = createTaskHandlerRegistry(moduleTaskHandlers({
      store: new InMemoryStore(), config: config(["123"]), axProjectReferences: true,
      prepareDefaultBranchCheckout: async () => { throw new Error("unused"); }, log: () => undefined,
      gitlabClient: () => undefined, enqueueTask: () => undefined, tasks: () => undefined, harvestGitLab: () => undefined,
    }));
    expect(backendSupport("PROFILE_HARVEST", "ax", {}, registry)).toEqual({ status: "supported" });
    expect(backendSupport("PROFILE_CHANGE_NOTICE", "ax", {}, registry)).toEqual({ status: "supported" });
  });
});
