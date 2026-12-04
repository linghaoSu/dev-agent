import {
  DEFAULT_REVIEW_VIEW_TIMING,
  type ReviewViewDecision,
  type ReviewViewDecisionSource,
  type ReviewViewLock,
  type ReviewViewTiming,
  type ReviewViewTimingDecision,
  type ReviewViewTimingScopeMode,
} from "@ci-agent/shared";
import { isReviewViewEnabledForProject, reviewViewConfig, type AppConfig } from "../../config.ts";
import { groupChain, projectGroupChain, resolveReviewView, type ReviewViewLayers } from "../../scope-resolution.ts";
import type { PreferenceSettingsStore } from "../../store.ts";

/**
 * review-view-design §14.8: whether a scope gets review views, decided over
 * three console layers (system → group → project) under two deployment
 * overrides. Pure so the matrix is testable without a store; the async
 * helpers below only fetch the rows this needs.
 */

// ReviewViewLayers / resolveReviewView / groupChain / projectGroupChain moved to the kernel's
// scope-resolution.ts (1.2 M5a: the review auto-resolve switch uses them too); re-exported here.
export { groupChain, projectGroupChain, resolveReviewView, type ReviewViewLayers };

/**
 * Why a group / project cannot be switched right now, or null. The deployment
 * switch and a system `disabled` lock every scope; the operator list locks the
 * one project it names.
 */
export function reviewViewLock(
  layers: Pick<ReviewViewLayers, "deploymentEnabled" | "operatorDisabled" | "systemMode">,
): ReviewViewLock | null {
  if (!layers.deploymentEnabled) return "deployment";
  if (layers.systemMode === "disabled") return "system";
  if (layers.operatorDisabled) return "operator";
  return null;
}

/** §20.2: the timing chain, resolved apart from the switch's. */
export interface ReviewViewTimingLayers {
  systemTiming: ReviewViewTiming;
  project?: { projectId: number; timing: ReviewViewTimingScopeMode };
  /** Nearest first, like `ReviewViewLayers.groups`. */
  groups: ReadonlyArray<{ groupPath: string; timing: ReviewViewTimingScopeMode }>;
}

/** The nearest explicit timing (project, then each group up the chain); with none, the system's. */
export function resolveReviewViewTiming(layers: ReviewViewTimingLayers): ReviewViewTimingDecision {
  if (layers.project && layers.project.timing !== "inherit") {
    return { timing: layers.project.timing, source: { layer: "project", projectId: layers.project.projectId } };
  }
  for (const group of layers.groups) {
    if (group.timing !== "inherit") {
      return { timing: group.timing, source: { layer: "group", groupPath: group.groupPath } };
    }
  }
  return { timing: layers.systemTiming, source: { layer: "system" } };
}

/** The log line a review task records when no view is built (§14.2). */
export function reviewViewOffReason(source: ReviewViewDecisionSource): string {
  switch (source.layer) {
    case "deployment":
      return "review view disabled for this deployment";
    case "operator":
      return "review view disabled for this project by the operator";
    case "system":
      return source.mode === "disabled"
        ? "review view disabled in the system settings"
        : "review view off by default in the system settings and not turned on for this project or its groups";
    case "group":
      return `review view turned off by group ${source.groupPath}`;
    case "project":
      return "review view turned off in this project's settings";
  }
}

/** What this file reads through the store; exported so callers can include it in their own store types. */
export type ScopeSettingsStore = Pick<PreferenceSettingsStore, "getSystemSettings" | "listGroupSettings" | "getProjectSettings">;

/** §20.2: the switch's decision with the timing a generated view gets. */
export interface ProjectReviewViewDecision extends ReviewViewDecision {
  timing: ReviewViewTimingDecision;
}

/**
 * The project's decision as the next review sees it. Rows are read only once
 * neither deployment override has already decided, so a deployment with the
 * switch off never touches the database here (the timing then reads as the
 * system default; nothing is generated anyway).
 */
export async function decideProjectReviewView(
  deps: { store: ScopeSettingsStore; config: Pick<AppConfig, "reviewView"> },
  project: { id: number; pathWithNamespace: string },
): Promise<ProjectReviewViewDecision> {
  const deploymentEnabled = reviewViewConfig(deps.config).enabled;
  const operatorDisabled = deploymentEnabled && !isReviewViewEnabledForProject(deps.config, project);
  if (!deploymentEnabled || operatorDisabled) {
    return {
      ...resolveReviewView({ deploymentEnabled, operatorDisabled, systemMode: "default_off", groups: [] }),
      timing: { timing: DEFAULT_REVIEW_VIEW_TIMING, source: { layer: "system" } },
    };
  }
  const layers = await readProjectLayers(deps.store, project.id, projectGroupChain(project.pathWithNamespace));
  return {
    ...resolveReviewView({ deploymentEnabled, operatorDisabled, ...layers }),
    timing: resolveReviewViewTiming(layers.timing),
  };
}

export async function readProjectLayers(
  store: ScopeSettingsStore,
  projectId: number,
  groupPaths: readonly string[],
): Promise<Pick<ReviewViewLayers, "systemMode" | "project" | "groups"> & { timing: ReviewViewTimingLayers }> {
  const [system, project, groups] = await Promise.all([
    store.getSystemSettings(),
    store.getProjectSettings(projectId),
    store.listGroupSettings(groupPaths),
  ]);
  return {
    systemMode: system.reviewViewMode,
    project: { projectId, mode: project.reviewViewMode },
    groups: groups.map((group) => ({ groupPath: group.groupPath, mode: group.reviewViewMode })),
    timing: {
      systemTiming: system.reviewViewTiming,
      project: { projectId, timing: project.reviewViewTiming },
      groups: groups.map((group) => ({ groupPath: group.groupPath, timing: group.reviewViewTiming })),
    },
  };
}
