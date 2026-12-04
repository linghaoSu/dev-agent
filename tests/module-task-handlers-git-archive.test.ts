// The composition root hands git archive to the profile's dependency-scan runner (consolidation-plan-2026-11
// 「P2 的 MR 拆分」P2-5, !553 review): the symbol scan's exportTree comes from moduleTaskHandlers, the one production
// path (moduleTaskHandlers → profileDependencyScanRunner → profileSymbolScanDeps).
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import { gitArchive } from "../apps/server/src/git-archive.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const profileDependencyScanRunner = vi.hoisted(() => vi.fn());
vi.mock("../apps/server/src/modules/project-profile/dependency-scan-runner.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../apps/server/src/modules/project-profile/dependency-scan-runner.ts")>();
  profileDependencyScanRunner.mockImplementation(original.profileDependencyScanRunner);
  return { ...original, profileDependencyScanRunner };
});

const { moduleTaskHandlers } = await import("../apps/server/src/modules/index.ts");

describe("moduleTaskHandlers: the dependency scan's git archive", () => {
  it("hands the runner gitArchive along with the platform dependencies index.ts gave the composition root", () => {
    const store = new InMemoryStore();
    const config = {} as AppConfig;
    const prepareCheckout = vi.fn();
    const log = vi.fn();
    // Phase-1 exit X2: index.ts hands one set of platform dependencies; the composition root builds the scan's from it.
    moduleTaskHandlers({
      store,
      config,
      prepareDefaultBranchCheckout: prepareCheckout,
      log,
      gitlabClient: () => undefined,
      enqueueTask: () => undefined,
      tasks: () => undefined,
      harvestGitLab: () => undefined,
    });
    expect(profileDependencyScanRunner).toHaveBeenCalledOnce();
    expect(profileDependencyScanRunner).toHaveBeenCalledWith({ store, config, prepareCheckout, log, exportTree: gitArchive });
  });
});
