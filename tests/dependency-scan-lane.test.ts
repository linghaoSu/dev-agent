// The dependency scan as a lane task handler (modules/project-profile/dependency-scan-lane.ts,
// consolidation-plan-2026-11 「1.3 的 MR 拆分」 H2): moved from worker.ts's processDependencyScanTask; the platform's runLaneTask
// claims, logs and writes back, so these check that the module's part keeps what the worker did.
import { describe, expect, it, vi } from "vitest";

import { loadConfig, type AppConfig } from "../apps/server/src/config.ts";
import { runLaneTask, type LaneTaskRunnerDeps } from "../apps/server/src/lane-task-runner.ts";
import { createModulePorts } from "../apps/server/src/module-ports.ts";
import { SubstrateDependencyScanDispatcher } from "../apps/server/src/runtime/substrate/dependency-scan-dispatch.ts";
import type { ProjectGoScanPort } from "../apps/server/src/modules/project-profile/dependency-scan-runner.ts";
import { moduleTaskHandlers } from "../apps/server/src/modules/index.ts";
import { dependencyScanLaneHandler } from "../apps/server/src/modules/project-profile/dependency-scan-lane.ts";
import { PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY, runDependencyScanTask } from "../apps/server/src/modules/project-profile/dependency-task.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";
import { Worker, type WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { GitLabClient } from "../packages/gitlab/src/client.ts";
import { SubstrateControlError } from "../packages/runner/src/substrate/control.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";

async function harness(runDependencyScan: (store: InMemoryStore, taskId: string) => Promise<string>) {
  const store = new InMemoryStore();
  const task = await store.createTask({
    trigger: "PROFILE_DEPENDENCY_SCAN",
    project: { id: 7, pathWithNamespace: "group/project" },
    agent: "codex",
    payload: {},
  });
  const watch = vi.fn<LaneTaskRunnerDeps["startCancellationWatch"]>(() => () => undefined);
  const deps: LaneTaskRunnerDeps = {
    store,
    ports: { log: vi.fn() } as unknown as ModulePorts,
    enqueue: vi.fn(async () => undefined),
    runOwner: () => "owner-1",
    claimUntil: (now) => new Date(now.getTime() + 60_000).toISOString(),
    startClaimHeartbeat: () => () => undefined,
    startCancellationWatch: watch,
    registerAbort: () => () => undefined,
    snapshotWorkspace: async () => ({ path: "/tmp/snapshot", release: async () => undefined }),
  };
  const handler = dependencyScanLaneHandler({ runDependencyScan: (scanTask) => runDependencyScan(store, scanTask.id) });
  const logs = async () => (await store.getLogs(task.id)).map((log) => log.message);
  return { store, task, deps, handler, watch, logs };
}

function scanRegistry(store: InMemoryStore, config: AppConfig, prepareDefaultBranchCheckout = vi.fn(), projectGoScan?: ProjectGoScanPort) {
  return createTaskHandlerRegistry(moduleTaskHandlers({
    store,
    config,
    prepareDefaultBranchCheckout,
    ...(projectGoScan ? { projectGoScan } : {}),
    log: vi.fn(),
    gitlabClient: () => undefined,
    enqueueTask: () => undefined,
    tasks: () => undefined,
    harvestGitLab: () => undefined,
  }));
}

describe("dependency scan lane handler", () => {
  it("is registered by the composition root on the background lane, like before", () => {
    const registry = scanRegistry(new InMemoryStore(), {} as AppConfig);
    expect(registry.forTrigger("PROFILE_DEPENDENCY_SCAN")?.kind).toBe("lane");
    expect(registry.laneOf("PROFILE_DEPENDENCY_SCAN")).toBe("background");
  });

  it("scans a manifest through GitLab on an AX Worker without routing or preparing a sandbox", async () => {
    const store = new InMemoryStore();
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token" });
    config.runnerBackend = "ax";
    const project = { id: 7, pathWithNamespace: "group/project", defaultBranch: "main" };
    const sha = "a".repeat(40);
    await store.createTask({ trigger: "SLASH_REVIEW", project, agent: "codex", payload: {} });
    const task = await store.createTask({
      trigger: "PROFILE_DEPENDENCY_SCAN", project, agent: "codex",
      payload: { [PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY]: { kind: "manifest" } },
    });
    const gitlab = new GitLabClient({ baseUrl: config.gitlabUrl, token: "fixture-token" });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(init?.method ?? "GET").toBe("GET");
      const url = new URL(String(input));
      switch (url.pathname) {
        case "/api/v4/projects/7":
          return Response.json({ id: 7, path_with_namespace: project.pathWithNamespace, default_branch: "main", visibility: "private" });
        case "/api/v4/projects/7/repository/branches/main":
          return Response.json({ commit: { id: sha } });
        case "/api/v4/projects/7/repository/files/package.json/raw":
          return Response.json({ name: "profile-fixture" });
        case "/api/v4/projects/7/repository/commits":
        case "/api/v4/projects/7/repository/tree":
          return Response.json([]);
        default:
          expect(url.pathname).toMatch(/^\/api\/v4\/projects\/7\/repository\/files\/(pnpm-workspace\.yaml|go\.(mod|work))\/raw$/);
          return new Response(null, { status: 404 });
      }
    });
    try {
      const prepareDefaultBranchCheckout = vi.fn();
      const ensureTask = vi.fn();
      const executePrompt = vi.fn();
      const ports = createModulePorts({
        store, config, userAuth: { projectAccessLevel: async () => "unavailable" },
        enqueue: async () => undefined, log: () => undefined, gitlabBotRateLimited: () => gitlab,
      });
      const worker = new Worker(store, config, { executePrompt } as unknown as AgentRunner, undefined, {
        ax: { client: { ensureTask } } as unknown as NonNullable<WorkerPreparationDependencies["ax"]>,
        taskHandlers: { registry: scanRegistry(store, config, prepareDefaultBranchCheckout), ports },
      });

      await worker.processTask(task.id);

      const saved = await store.getTask(task.id);
      expect(saved?.status).toBe("COMPLETED");
      expect(saved?.runnerExecution).toBeUndefined();
      expect(saved?.payload).toEqual(task.payload);
      expect(await store.getDependencyScanProject(project.id)).toMatchObject({ manifestSha: sha, manifestStatus: "ok" });
      expect(fetch.mock.calls.map(([input]) => String(input))).toContain(
        `${config.gitlabUrl}/api/v4/projects/7/repository/files/package.json/raw?ref=${sha}`,
      );
      expect(ensureTask).not.toHaveBeenCalled();
      expect(prepareDefaultBranchCheckout).not.toHaveBeenCalled();
      expect(executePrompt).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("runs an explicitly admitted Go scan through the native dispatcher and writes existing usage rows", async () => {
    const store = new InMemoryStore();
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token" });
    const project = { id: 7, pathWithNamespace: "group/project", defaultBranch: "main" };
    const sha = "a".repeat(40);
    const module = "example.test/api";
    await store.replaceProjectManifest(project.id, {
      scan: {
        projectId: project.id, pathWithNamespace: project.pathWithNamespace, scopeGroup: "group", visibility: "internal",
        repositoryAccess: "enabled", forkedFromId: null, defaultBranch: "main", manifestStatus: "ok", manifestSha: sha,
        manifestScannedAt: null, rawDeps: [], resolvedCatalogVersion: null, symbolStatus: null, symbolSha: null,
        symbolScannedAt: null, lastError: null,
      },
      apiRoots: [], packages: [],
      dependencies: [{ consumerProjectId: project.id, ecosystem: "go", packageName: module, providerProjectId: 9,
        versionSpec: "v1.0.0", manifestPath: "go.mod", depKind: "require", scannedSha: sha, scannedAt: new Date().toISOString() }],
    });
    const task = await store.createTask({
      trigger: "PROFILE_DEPENDENCY_SCAN", project, agent: "codex",
      payload: { [PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY]: { kind: "symbols" } },
    });
    const input = { runId: "scan-1", targetSha: sha, repositoryUrl: "https://gitlab.example/group/project.git", modules: [module] };
    const staged = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(input);
    const stage = vi.fn(async () => input);
    const result = vi.fn(async () => start.mock.calls.length ? {
      targetSha: sha, status: "completed" as const, files: { "client.go": [{ spec: module + "/v1", name: "List", line: 3 }] },
    } : undefined);
    const start = vi.fn(async (_plan, _signal, assertOwner: () => Promise<void>) => {
      await assertOwner();
      staged.mockResolvedValueOnce({ ...input, targetSha: "f".repeat(40) });
      await expect(assertOwner()).rejects.toThrow("Go scan lost its task claim");
      throw new SubstrateControlError("ResumeActor", 14);
    });
    const getBranchHeadSha = vi.fn(async () => sha);
    const dispatcher = new SubstrateDependencyScanDispatcher({
      project, gitlabBaseUrl: config.gitlabUrl,
      gitlab: { getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "main" }), getBranchHeadSha },
      receipts: { stage, staged, result, indexResult: async () => undefined }, actors: { start }, runs: { get: async () => undefined },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "go-symbols" },
        templateVersion: "v1", rules: [] }),
    });
    const gitlab = new GitLabClient({ baseUrl: config.gitlabUrl, token: "fixture-token" });
    const ports = createModulePorts({
      store, config, userAuth: { projectAccessLevel: async () => "unavailable" },
      enqueue: async () => undefined, log: () => undefined, gitlabBotRateLimited: () => gitlab,
    });
    const checkout = vi.fn();
    const executePrompt = vi.fn();
    const worker = new Worker(store, config, { executePrompt } as unknown as AgentRunner, undefined, {
      taskHandlers: { registry: scanRegistry(store, config, checkout, dispatcher), ports },
    });
    await worker.processTask(task.id);
    expect(getBranchHeadSha).toHaveBeenCalledWith(project.id, "main");
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ runId: "scan-1", taskId: task.id, targetSha: sha }),
      expect.any(AbortSignal), expect.any(Function));
    expect(stage).toHaveBeenCalledWith({ taskId: task.id, runOwner: expect.any(String) }, {
      targetSha: sha, repositoryUrl: input.repositoryUrl, modules: [module],
    });
    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect(await store.listDependencySymbolUsage({ consumerProjectId: project.id })).toEqual([expect.objectContaining({
      language: "go", packageName: module, entry: "./v1", exportName: "List", count: 1, scannedSha: sha,
      samples: [{ path: "client.go", line: 3 }],
    })]);
    expect(checkout).not.toHaveBeenCalled();
    expect(executePrompt).not.toHaveBeenCalled();
  });

  it("claims straight into EXECUTING, runs the scan and completes with its summary, without a cancellation watch", async () => {
    let phase: string | undefined;
    const { store, task, deps, handler, watch, logs } = await harness(async (scanStore, id) => {
      phase = (await scanStore.getTask(id))?.workerPhase;
      return "3 manifests";
    });
    await runLaneTask(handler, task, deps);
    expect(phase).toBe("EXECUTING");
    expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
    expect(await logs()).toEqual(["Starting PROFILE_DEPENDENCY_SCAN", "Task completed: 3 manifests"]);
    expect(watch).not.toHaveBeenCalled();
  });

  it("fails with the scan's error as before", async () => {
    const { store, task, deps, handler, logs } = await harness(async () => {
      throw new Error("清单读取失败");
    });
    await runLaneTask(handler, task, deps);
    const ended = await store.getTask(task.id);
    expect(ended?.status).toBe("FAILED");
    expect(ended?.errorMessage).toBe("清单读取失败");
    expect(await logs()).toEqual(["Starting PROFILE_DEPENDENCY_SCAN", "Task failed: 清单读取失败"]);
  });

  it("lets a PENDING manifest scan wait while another scan of this process runs; a RUNNING one or a symbol scan goes ahead", async () => {
    const handler = dependencyScanLaneHandler({ runDependencyScan: async () => "" });
    const ports = {} as ModulePorts;
    const manifest = { [PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY]: { kind: "manifest" } };
    const symbols = { [PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY]: { kind: "symbols", batchTaskId: "b" } };
    // Nothing in flight: nobody waits.
    expect(await handler.precheck!({ status: "PENDING", payload: manifest } as never, ports)).toEqual({});

    // Another manifest scan of this process, held mid-run: every store call waits on the gate.
    let release!: () => void;
    const gate = new Promise<undefined>((resolve) => { release = () => resolve(undefined); });
    const stalled = new Proxy({}, { get: () => () => gate }) as never;
    const running = runDependencyScanTask(
      { store: stalled, gitlab: stalled },
      { id: "other", trigger: "PROFILE_DEPENDENCY_SCAN", project: { id: 8, pathWithNamespace: "g/other" }, payload: manifest } as never,
    ).catch(() => undefined);
    try {
      expect(await handler.precheck!({ status: "PENDING", payload: manifest } as never, ports)).toEqual({ wait: true });
      expect(await handler.precheck!({ status: "RUNNING", payload: manifest } as never, ports)).toEqual({});
      expect(await handler.precheck!({ status: "PENDING", payload: symbols } as never, ports)).toEqual({});
    } finally {
      release();
      await running;
    }
    expect(await handler.precheck!({ status: "PENDING", payload: manifest } as never, ports)).toEqual({});
  });

});
