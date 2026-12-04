// startModuleSchedulers (consolidation-plan-2026-11「P2 的 MR 拆分」P2-4; assertions made effective in P2-5 after the
// !553 review): what each of the profile's two schedulers is handed, as index.ts handed it before — the bot client and
// enqueueing from the ports, the sweep project read with the same listMemberProjects call and mapped the same way —
// and that the returned stop stops both, harvest first.
import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { ModuleGitLabClient } from "../apps/server/src/ports/gitlab-access.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const calls = vi.hoisted(() => ({ order: [] as string[], harvest: [] as unknown[], dependency: [] as unknown[] }));
vi.mock("../apps/server/src/modules/project-profile/harvest-scheduler.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startProfileHarvestScheduler: (input: unknown) => {
    calls.harvest.push(input);
    return () => calls.order.push("harvest stopped");
  },
}));
vi.mock("../apps/server/src/modules/project-profile/dependency-task.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startProfileDependencyScheduler: (input: unknown) => {
    calls.dependency.push(input);
    return () => calls.order.push("dependency stopped");
  },
}));

const { startModuleSchedulers } = await import("../apps/server/src/modules/index.ts");

type HarvestInput = { store: unknown; gitlab: unknown; tasks: unknown; config: unknown; log: unknown; onError: unknown };
type DependencyInput = {
  store: unknown;
  tasks: unknown;
  defaultAgent: string;
  config?: unknown;
  sweepProject(): Promise<unknown>;
  log: unknown;
};

describe("startModuleSchedulers", () => {
  it("hands both schedulers the ports' bot client and enqueueing, and stops both, harvest first", async () => {
    const project = { id: 9, path_with_namespace: "fe/app", web_url: "https://gitlab.example/fe/app", default_branch: "main" };
    const listMemberProjects = vi.fn(async () => ({ items: [project], truncated: false }));
    const bot = { listMemberProjects } as unknown as ModuleGitLabClient;
    const enqueue = vi.fn(async () => undefined);
    const tasks = { create: vi.fn(), enqueue };
    const ports = { gitlab: { asBot: vi.fn(() => bot) }, tasks } as unknown as Pick<ModulePorts, "gitlab" | "tasks">;
    const store = new InMemoryStore();
    const config = loadConfig({});
    const log = vi.fn();
    const onHarvestError = vi.fn();

    const stop = startModuleSchedulers({ store, config, log, onHarvestError }, ports);

    const harvest = calls.harvest[0] as HarvestInput;
    // Phase 2 2.0 E2b-1: both schedulers create and queue through the ports' task port itself.
    expect(harvest).toMatchObject({ store, gitlab: bot, config, log, onError: onHarvestError });
    expect(harvest.tasks).toBe(tasks);

    const dependency = calls.dependency[0] as DependencyInput;
    expect(dependency).toMatchObject({ store, defaultAgent: config.defaultAgent, config: config.profileDependency, log });
    expect(dependency.tasks).toBe(tasks);
    expect(await dependency.sweepProject()).toEqual({ id: 9, pathWithNamespace: "fe/app", webUrl: "https://gitlab.example/fe/app", defaultBranch: "main" });
    expect(listMemberProjects).toHaveBeenCalledWith({ minAccessLevel: 20, page: 1, perPage: 1 });
    listMemberProjects.mockResolvedValueOnce({ items: [], truncated: false });
    expect(await dependency.sweepProject()).toBeUndefined();

    expect(calls.order).toEqual([]);
    stop();
    expect(calls.order).toEqual(["harvest stopped", "dependency stopped"]);
  });

  it("leaves the dependency scheduler's config out when the deployment has none, as before", () => {
    calls.dependency.length = 0;
    const config = loadConfig({});
    config.profileDependency = undefined;
    const ports = { gitlab: { asBot: vi.fn(() => ({}) as ModuleGitLabClient) }, tasks: { enqueue: vi.fn() } } as unknown as Pick<ModulePorts, "gitlab" | "tasks">;
    startModuleSchedulers({ store: new InMemoryStore(), config, log: vi.fn(), onHarvestError: vi.fn() }, ports)();
    expect(calls.dependency[0]).not.toHaveProperty("config");
  });
});
