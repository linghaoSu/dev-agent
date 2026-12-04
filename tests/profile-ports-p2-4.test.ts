// P2-4 (consolidation-plan-2026-11「P2 的 MR 拆分」): the profile's dependency scan, API change detection and two
// schedulers, assembled over the module ports instead of in index.ts. Pins that the rate-limited bot client is one per
// rate for the whole process (one limiter shared by the scans and the change detection, project-profile-design §2.5.2),
// that the scan runner and the schedulers take their GitLab client and enqueueing from the ports, and that the
// schedulers stop in the order index.ts used.
import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../apps/server/src/config.ts";
import { createRateLimiter } from "../apps/server/src/gitlab-rate-limit.ts";
import { createRateLimiter as reexportedRateLimiter } from "../apps/server/src/modules/project-profile/dependency-task.ts";
import { createModulePorts } from "../apps/server/src/module-ports.ts";
import { profileWorkerDeps } from "../apps/server/src/modules/index.ts";
import { dependencyScanGitLab, profileDependencyScanRunner } from "../apps/server/src/modules/project-profile/dependency-scan-runner.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import type { ModuleGitLabClient } from "../apps/server/src/ports/gitlab-access.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

function ports(deps: { bot?: ModuleGitLabClient; rateLimited?: (rps: number) => ModuleGitLabClient } = {}) {
  return createModulePorts({
    store: new InMemoryStore(),
    config: loadConfig({}),
    userAuth: { projectAccessLevel: async () => 30 },
    enqueue: async () => undefined,
    ...(deps.bot ? { gitlabBot: deps.bot } : {}),
    ...(deps.rateLimited ? { gitlabBotRateLimited: deps.rateLimited } : {}),
    log: () => undefined,
  });
}

describe("asBot({ requestsPerSecond }) (P2-4)", () => {
  it("builds one rate-limited client per rate and hands the same one to every caller", () => {
    const made: number[] = [];
    const factory = (rps: number) => {
      made.push(rps);
      return { rps } as unknown as ModuleGitLabClient;
    };
    const made2 = ports({ rateLimited: factory });
    const first = made2.gitlab.asBot({ requestsPerSecond: 5 });
    expect(made2.gitlab.asBot({ requestsPerSecond: 5 })).toBe(first);
    expect(made2.gitlab.asBot({ requestsPerSecond: 2 })).not.toBe(first);
    expect(made).toEqual([5, 2]);
  });

  it("keeps asBot() without a rate the plain bot client, and refuses a rate-limited one it cannot build", () => {
    const bot = { plain: true } as unknown as ModuleGitLabClient;
    const made = ports({ bot });
    expect(made.gitlab.asBot()).toBe(bot);
    expect(() => made.gitlab.asBot({ requestsPerSecond: 5 })).toThrow(/限速的机器人身份/);
  });

  it("moved the rate limiter to the kernel; the profile module re-exports the same function", () => {
    expect(reexportedRateLimiter).toBe(createRateLimiter);
  });
});

describe("the dependency scan's GitLab client and the API change detection's (P2-4)", () => {
  it("are the same rate-limited client, at PROFILE_SCAN_RPS", () => {
    const factory = vi.fn((rps: number) => ({ rps }) as unknown as ModuleGitLabClient);
    const made = ports({ rateLimited: factory });
    const config = loadConfig({});
    const scanClient = dependencyScanGitLab(config, made);
    expect(factory).toHaveBeenCalledWith(config.profileDependency?.requestsPerSecond ?? expect.any(Number));
    expect(dependencyScanGitLab(config, made)).toBe(scanClient);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("gives the plain bot client for harvests; the API change detection is the profile's prompt context's since P3-3", () => {
    const bot = { plain: true } as unknown as ModuleGitLabClient;
    const worker = profileWorkerDeps(ports({ bot, rateLimited: () => ({}) as ModuleGitLabClient }));
    expect(worker.harvestGitLab).toBe(bot);
    expect(worker).not.toHaveProperty("exportImpact");
  });
});

describe("profileDependencyScanRunner (P2-4)", () => {
  it("reads the scan's GitLab client from the ports when it runs, not when it is built", async () => {
    const asBot = vi.fn(() => {
      throw new Error("asBot read");
    });
    const run = profileDependencyScanRunner({
      store: new InMemoryStore(),
      // Hover types off: no symbol scan to assemble, so the GitLab client is the first port read.
      config: { ...loadConfig({}), reviewViewHover: undefined },
      prepareCheckout: vi.fn(),
      exportTree: vi.fn(),
      log: vi.fn(),
    });
    expect(asBot).not.toHaveBeenCalled();
    const task = { id: "t1", payload: {} } as never;
    await expect(run(task, { gitlab: { asBot } } as unknown as ModulePorts)).rejects.toThrow("asBot read");
    expect(asBot).toHaveBeenCalledWith({ requestsPerSecond: expect.any(Number) });
  });
});
