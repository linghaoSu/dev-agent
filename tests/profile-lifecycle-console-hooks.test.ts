// P2-6 (consolidation-plan-2026-11「P2 的 MR 拆分」): the profile's merge-time change notice draft through the
// onMerged lifecycle hook, and the dependency sweep's "only a system manager cancels it" through a console hook.
// Pins the same arguments, limit and warning the webhook route used, that the dispatcher never lets a hook fail the
// webhook, and which scan tasks the console hook marks.
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import { mergedDispatcher } from "../apps/server/src/module-request-hooks.ts";
import type { ModuleLifecycleHooks } from "../apps/server/src/ports/module-hooks.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskConsoleRegistry } from "../apps/server/src/task-handlers.ts";
import type { Task } from "../packages/shared/src/index.ts";

const enqueueChangeNotice = vi.hoisted(() => vi.fn());
vi.mock("../apps/server/src/modules/project-profile/change-notice.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueueChangeNotice,
}));

const { profileLifecycleHooks } = await import("../apps/server/src/modules/project-profile/lifecycle-hooks.ts");
const { DEFAULT_NOTICE_MONTHLY_LIMIT } = await import("../apps/server/src/modules/project-profile/change-notice.ts");
const { moduleLifecycleHooks, moduleTaskConsoleHooks } = await import("../apps/server/src/modules/index.ts");

const merge = { project: { id: 7, pathWithNamespace: "fe/app", webUrl: "https://gitlab.example/fe/app" }, mergeRequestIid: 512, now: new Date("2026-11-26T00:00:00Z") };

describe("the profile's onMerged (P2-6)", () => {
  it("queues the change notice draft with the arguments and limit the webhook route used", async () => {
    enqueueChangeNotice.mockReset().mockResolvedValue({ status: "queued" });
    const store = new InMemoryStore();
    // Phase 2 2.0 E2b-1: the module task port, read when the MR merges.
    const tasks = { create: vi.fn(), enqueue: vi.fn(async () => undefined) };
    const log = { warn: vi.fn() };
    await profileLifecycleHooks({ store, config: { defaultAgent: "codex", profileNoticeMonthlyLimit: 5 } as AppConfig, tasks: () => tasks }).onMerged!(merge, log);
    expect(enqueueChangeNotice).toHaveBeenCalledWith({ store, tasks, defaultAgent: "codex", monthlyLimit: 5 }, merge);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("falls back to the default monthly limit, as before", async () => {
    enqueueChangeNotice.mockReset().mockResolvedValue({ status: "queued" });
    await profileLifecycleHooks({ store: new InMemoryStore(), config: { defaultAgent: "codex" } as AppConfig, tasks: () => ({ create: vi.fn(), enqueue: vi.fn() }) }).onMerged!(merge, { warn: vi.fn() });
    expect(enqueueChangeNotice.mock.calls[0]![0]).toMatchObject({ monthlyLimit: DEFAULT_NOTICE_MONTHLY_LIMIT });
  });

  it("skips a draft the runner environment refuses without a warning, like a monthly-limit skip (phase 2 2.0 E3)", async () => {
    enqueueChangeNotice.mockReset().mockResolvedValue({ status: "refused", reason: "AX 运行环境暂不支持这种任务。" });
    const log = { warn: vi.fn() };
    await expect(profileLifecycleHooks({ store: new InMemoryStore(), config: { defaultAgent: "codex" } as AppConfig, tasks: () => ({ create: vi.fn(), enqueue: vi.fn() }) }).onMerged!(merge, log)).resolves.toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("only logs the same warning when queueing fails, and does not throw", async () => {
    const error = new Error("store down");
    enqueueChangeNotice.mockReset().mockRejectedValue(error);
    const log = { warn: vi.fn() };
    await expect(profileLifecycleHooks({ store: new InMemoryStore(), config: { defaultAgent: "codex" } as AppConfig, tasks: () => ({ create: vi.fn(), enqueue: vi.fn() }) }).onMerged!(merge, log)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith({ err: error }, "Change notice draft could not be queued");
  });

  it("is registered by the composition root after the review view's hooks", () => {
    const hooks = moduleLifecycleHooks({ store: new InMemoryStore(), config: { defaultAgent: "codex" } as AppConfig, tasks: () => ({ create: vi.fn(), enqueue: vi.fn() }) });
    expect(hooks.map((hook) => Boolean(hook.onMerged))).toEqual([false, true]);
  });
});

describe("mergedDispatcher (P2-6)", () => {
  it("calls every hook in order and never lets one fail the webhook", async () => {
    const order: string[] = [];
    const log = { warn: vi.fn() };
    const hooks: ModuleLifecycleHooks[] = [
      { onMerged: async () => { order.push("first"); throw new Error("boom"); } },
      {},
      { onMerged: async () => { order.push("second"); } },
    ];
    await expect(mergedDispatcher(hooks)(merge, log)).resolves.toBeUndefined();
    expect(order).toEqual(["first", "second"]);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ projectId: 7, mergeRequestIid: 512 }), "module merge hook failed");
  });
});

describe("the dependency sweep's console hook (P2-6)", () => {
  const registry = createTaskConsoleRegistry(moduleTaskConsoleHooks({ store: new InMemoryStore() }));
  const scan = (kind: string) => ({ trigger: "PROFILE_DEPENDENCY_SCAN", payload: { profileDependencyScan: { kind } } }) as unknown as Task;

  it("marks only the daily sweep as cancellable by a system manager alone", () => {
    const hook = registry.forTrigger("PROFILE_DEPENDENCY_SCAN");
    expect(hook?.cancelRequiresSystemManager?.(scan("manifest-sweep"))).toBe(true);
    expect(hook?.cancelRequiresSystemManager?.(scan("manifest"))).toBe(false);
    expect(hook?.cancelRequiresSystemManager?.(scan("symbols"))).toBe(false);
  });

  it("keeps dependency scans and change notices out of the console rerun (moved from the kernel's exclusion table), and adds no module cancel or task-list fields", () => {
    expect(registry.forTrigger("PROFILE_CHANGE_NOTICE")).toBe(registry.forTrigger("PROFILE_DEPENDENCY_SCAN"));
    expect(registry.forTrigger("PROFILE_HARVEST")).toBeUndefined();
    const hook = registry.forTrigger("PROFILE_DEPENDENCY_SCAN");
    expect(hook?.cancelRequiresSystemManager?.({ trigger: "PROFILE_CHANGE_NOTICE", payload: {} } as unknown as Task)).toBe(false);
    expect(hook?.rerunnable).toBeUndefined();
    expect(hook?.cancel).toBeUndefined();
    expect(hook?.describe).toBeUndefined();
    expect(hook?.parentTaskId).toBeUndefined();
    expect(hook?.parentRowFields).toBeUndefined();
  });
});
