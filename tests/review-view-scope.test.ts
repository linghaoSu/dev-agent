import { describe, expect, it } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

import type { ReviewViewScopeMode, ReviewViewSystemMode } from "../packages/shared/src/index.ts";
import {
  decideProjectReviewView,
  groupChain,
  projectGroupChain,
  resolveReviewView,
  resolveReviewViewTiming,
  reviewViewLock,
  reviewViewOffReason,
} from "../apps/server/src/modules/review-view/scope.ts";

/** review-view-design §14.8: the layered decision, as a pure function. */

const SYSTEM_MODES: ReviewViewSystemMode[] = ["default_on", "default_off", "disabled"];
const SCOPE_MODES: ReviewViewScopeMode[] = ["inherit", "on", "off"];

/** The rule written out the long way, independently of the implementation. */
function expected(system: ReviewViewSystemMode, group: ReviewViewScopeMode, project: ReviewViewScopeMode) {
  if (system === "disabled") return { enabled: false, source: { layer: "system", mode: "disabled" } };
  if (project !== "inherit") return { enabled: project === "on", source: { layer: "project", projectId: 7 } };
  if (group !== "inherit") return { enabled: group === "on", source: { layer: "group", groupPath: "org" } };
  return { enabled: system === "default_on", source: { layer: "system", mode: system } };
}

describe("resolveReviewView", () => {
  const matrix = SYSTEM_MODES.flatMap((system) =>
    SCOPE_MODES.flatMap((group) => SCOPE_MODES.map((project) => ({ system, group, project }))));

  it.each(matrix)("system $system × group $group × project $project", ({ system, group, project }) => {
    expect(resolveReviewView({
      deploymentEnabled: true,
      systemMode: system,
      project: { projectId: 7, mode: project },
      groups: [{ groupPath: "org", mode: group }],
    })).toEqual(expected(system, group, project));
  });

  it("covers all 27 combinations", () => {
    expect(matrix).toHaveLength(27);
  });

  // Subgroups inherit from their parents: the nearest explicit group wins.
  it.each([
    { chain: ["inherit", "inherit", "on"], result: { enabled: true, source: { layer: "group", groupPath: "org" } } },
    { chain: ["inherit", "off", "on"], result: { enabled: false, source: { layer: "group", groupPath: "org/team" } } },
    { chain: ["on", "off", "off"], result: { enabled: true, source: { layer: "group", groupPath: "org/team/sub" } } },
    { chain: ["inherit", "inherit", "inherit"], result: { enabled: true, source: { layer: "system", mode: "default_on" } } },
  ] as const)("group chain $chain (nearest first) → $result.enabled", ({ chain, result }) => {
    const paths = ["org/team/sub", "org/team", "org"];
    expect(resolveReviewView({
      deploymentEnabled: true,
      systemMode: "default_on",
      project: { projectId: 7, mode: "inherit" },
      groups: chain.map((mode, index) => ({ groupPath: paths[index]!, mode })),
    })).toEqual(result);
  });

  it("puts REVIEW_VIEW_ENABLED=false above every layer", () => {
    for (const system of SYSTEM_MODES) {
      expect(resolveReviewView({
        deploymentEnabled: false,
        systemMode: system,
        project: { projectId: 7, mode: "on" },
        groups: [{ groupPath: "org", mode: "on" }],
      })).toEqual({ enabled: false, source: { layer: "deployment" } });
    }
  });

  it("puts REVIEW_VIEW_DISABLED_PROJECTS above the console layers but below the deployment switch", () => {
    const layers = {
      operatorDisabled: true,
      systemMode: "default_on" as const,
      project: { projectId: 7, mode: "on" as const },
      groups: [{ groupPath: "org", mode: "on" as const }],
    };
    expect(resolveReviewView({ ...layers, deploymentEnabled: true })).toEqual({ enabled: false, source: { layer: "operator" } });
    expect(resolveReviewView({ ...layers, deploymentEnabled: false })).toEqual({ enabled: false, source: { layer: "deployment" } });
  });

  it("resolves a group scope without a project layer", () => {
    expect(resolveReviewView({ deploymentEnabled: true, systemMode: "default_off", groups: [] }))
      .toEqual({ enabled: false, source: { layer: "system", mode: "default_off" } });
  });
});

describe("reviewViewLock", () => {
  it.each([
    [{ deploymentEnabled: false, systemMode: "default_on" as const }, "deployment"],
    [{ deploymentEnabled: false, systemMode: "disabled" as const, operatorDisabled: true }, "deployment"],
    [{ deploymentEnabled: true, systemMode: "disabled" as const, operatorDisabled: true }, "system"],
    [{ deploymentEnabled: true, systemMode: "default_off" as const, operatorDisabled: true }, "operator"],
    [{ deploymentEnabled: true, systemMode: "default_off" as const }, null],
    [{ deploymentEnabled: true, systemMode: "default_on" as const }, null],
  ])("%o → %s", (layers, lock) => {
    expect(reviewViewLock(layers)).toBe(lock);
  });
});

describe("group chains", () => {
  it("walks a group up to its root", () => {
    expect(groupChain("org/team/sub")).toEqual(["org/team/sub", "org/team", "org"]);
    expect(groupChain("org")).toEqual(["org"]);
  });

  it("takes a project's groups from its path_with_namespace", () => {
    expect(projectGroupChain("org/team/sub/app")).toEqual(["org/team/sub", "org/team", "org"]);
    expect(projectGroupChain("org/app")).toEqual(["org"]);
    expect(projectGroupChain("app")).toEqual([]);
  });
});

describe("reviewViewOffReason", () => {
  it("names the deciding layer in the task log", () => {
    expect(reviewViewOffReason({ layer: "deployment" })).toBe("review view disabled for this deployment");
    expect(reviewViewOffReason({ layer: "operator" })).toBe("review view disabled for this project by the operator");
    expect(reviewViewOffReason({ layer: "system", mode: "disabled" })).toBe("review view disabled in the system settings");
    expect(reviewViewOffReason({ layer: "system", mode: "default_off" })).toContain("off by default");
    expect(reviewViewOffReason({ layer: "group", groupPath: "org/team" })).toBe("review view turned off by group org/team");
    expect(reviewViewOffReason({ layer: "project", projectId: 7 })).toBe("review view turned off in this project's settings");
  });
});

describe("resolveReviewViewTiming (§20.2)", () => {
  const TIMINGS = ["inherit", "immediate", "on_open"] as const;
  it.each(TIMINGS.flatMap((group) => TIMINGS.map((project) => [group, project] as const)))(
    "group %s, project %s",
    (group, project) => {
      for (const systemTiming of ["immediate", "on_open"] as const) {
        const want = project !== "inherit"
          ? { timing: project, source: { layer: "project", projectId: 7 } }
          : group !== "inherit"
            ? { timing: group, source: { layer: "group", groupPath: "org" } }
            : { timing: systemTiming, source: { layer: "system" } };
        expect(resolveReviewViewTiming({
          systemTiming,
          project: { projectId: 7, timing: project },
          groups: [{ groupPath: "org/team", timing: "inherit" }, { groupPath: "org", timing: group }],
        })).toEqual(want);
      }
    },
  );

  it("is decided apart from the switch, and reads the system default under a deployment override", async () => {
    const store = new InMemoryStore();
    await store.updateGroupSettings("org", { reviewViewMode: "on" });
    await store.updateProjectSettings(7, { reviewViewTiming: "immediate" });
    const project = { id: 7, pathWithNamespace: "org/app" };
    expect(await decideProjectReviewView({ store, config: { reviewView: DEFAULT_REVIEW_VIEW_CONFIG } }, project)).toEqual({
      enabled: true,
      source: { layer: "group", groupPath: "org" },
      timing: { timing: "immediate", source: { layer: "project", projectId: 7 } },
    });
    expect(await decideProjectReviewView({ store, config: { reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, enabled: false } } }, project)).toEqual({
      enabled: false,
      source: { layer: "deployment" },
      timing: { timing: "on_open", source: { layer: "system" } },
    });
  });
});
