// consolidation-plan-2026-11 2.9: the startup warning about tasks that started on AX while this process loaded no AX backend
// (RUNNER_AX_PROJECTS emptied under docker). Pins when the step exists, what it counts (runner-route.ts hasAxRecord) and says,
// that it changes no task, and that index.ts's production assembly reaches it.
import { readFile } from "node:fs/promises";

import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { buildReconcileSteps, loadAxBackend, warnOrphanedAxTasks } from "../apps/server/src/startup-steps.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { CreateTaskInput } from "../apps/server/src/store.ts";

const input = (iid: number): CreateTaskInput => ({
  trigger: "MR_ASSIGNED_REVIEW",
  project: { id: 7, pathWithNamespace: "group/seven" },
  mergeRequest: { iid, title: "t", sourceBranch: `b${iid}`, targetBranch: "main" },
  agent: "codex",
  payload: { object_kind: "merge_request" },
  headSha: "a".repeat(40),
});

async function seeded() {
  const store = new InMemoryStore();
  const sandbox = await store.createTask(input(1));
  await store.updateTask(sandbox.id, { payload: { ...(sandbox.payload as object), runnerSandbox: { backend: "ax" } } });
  const running = await store.createTask(input(2));
  await store.updateTask(running.id, { status: "RUNNING", payload: { runnerControlledBackend: { kind: "controlled" } } });
  // Not counted: finished with an AX record, only routed (runs on Docker once AX is gone), and plain Docker.
  const done = await store.createTask(input(3));
  await store.updateTask(done.id, { status: "COMPLETED", completedAt: new Date().toISOString(), payload: { runnerSandbox: { backend: "ax" } } });
  const routed = await store.createTask(input(4));
  await store.updateTask(routed.id, { payload: { runnerRoute: "ax" } });
  await store.createTask(input(5));
  return { store, orphanIds: [sandbox.id, running.id] };
}

const stepsFor = (store: InMemoryStore, ax: { axPrimary: boolean; hasAxBackend: boolean }, warn = vi.fn()) => buildReconcileSteps({
  store,
  runner: {} as never,
  config: {} as never,
  workspaceProvider: undefined as never,
  queue: { enqueue: vi.fn() } as never,
  app: { log: { info: vi.fn(), warn, error: vi.fn() } as never },
  ...ax,
  worker: { reconcileAxTerminalCredentials: vi.fn(async () => undefined) },
  interruptProfileBackfills: vi.fn(async () => undefined),
});

describe("the orphaned AX task warning at startup (2.9)", () => {
  it("warns once with the count, the ids and what to do, and changes no task, when unfinished tasks carry an AX record", async () => {
    const { store, orphanIds } = await seeded();
    const before = await store.listTasks();
    const warn = vi.fn();
    expect(await warnOrphanedAxTasks(store, { warn })).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    const [details, message] = warn.mock.calls[0]!;
    expect(details).toEqual({ count: 2, taskIds: orphanIds });
    expect(message).toContain("有 2 个已在 AX 上开始的任务尚未结束，但本进程没有加载 AX 后端（主运行环境是 Docker，且 RUNNER_AX_PROJECTS 为空）");
    expect(message).toContain(orphanIds.join("、"));
    expect(message).toContain("把 RUNNER_AX_PROJECTS 设为占位值 0，并配齐 AX 变量");
    expect(await store.listTasks()).toEqual(before);
  });

  it("says nothing when no unfinished task carries an AX record", async () => {
    const store = new InMemoryStore();
    await store.createTask(input(1));
    const warn = vi.fn();
    expect(await warnOrphanedAxTasks(store, { warn })).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it("runs only when AX is neither the main backend nor loaded, ahead of the requeue", async () => {
    const { store } = await seeded();
    const names = (ax: { axPrimary: boolean; hasAxBackend: boolean }) => stepsFor(store, ax).map(([name]) => name);
    const none = names({ axPrimary: false, hasAxBackend: false });
    expect(none.indexOf("warnOrphanedAxTasks")).toBe(none.indexOf("reconcileProcessTasks") - 1);
    // A non-empty rollout list loads AX: its tasks keep running there.
    expect(names({ axPrimary: false, hasAxBackend: true })).not.toContain("warnOrphanedAxTasks");
    // RUNNER_BACKEND=ax.
    expect(names({ axPrimary: true, hasAxBackend: true })).not.toContain("warnOrphanedAxTasks");
  });

  it("is reached by index.ts's production assembly when RUNNER_AX_PROJECTS is unset under docker", async () => {
    // What index.ts computes: loadedAxBackend from loadAxBackend, axBackend only for RUNNER_BACKEND=ax.
    const config = loadConfig({});
    const { store, orphanIds } = await seeded();
    const loadedAxBackend = await loadAxBackend(config, store, { credentialDelivery: {} as never });
    expect(loadedAxBackend).toBeUndefined();
    const axBackend = config.runnerBackend === "ax" ? loadedAxBackend : undefined;
    const warn = vi.fn();
    const step = stepsFor(store, { axPrimary: Boolean(axBackend), hasAxBackend: Boolean(loadedAxBackend) }, warn)
      .find(([name]) => name === "warnOrphanedAxTasks");
    await step![1]();
    expect(warn.mock.calls[0]![0]).toEqual({ count: 2, taskIds: orphanIds });

    // index.ts hands buildReconcileSteps those very two booleans (tests/ax-backend-wiring.test.ts pins the same call).
    const text = await readFile(new URL("../apps/server/src/index.ts", import.meta.url), "utf8");
    const file = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const calls: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(file) === "buildReconcileSteps") calls.push(node.arguments[0]!.getText(file));
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("store,");
    expect(calls[0]).toContain("axPrimary: Boolean(axBackend), hasAxBackend: Boolean(loadedAxBackend)");
  });
});
