import {
  ignoreRuleId,
  type EffectiveReviewViewIgnoreRule,
  type ReviewViewIgnoreRule,
  type ReviewViewIgnoreRuleSource,
} from "@ci-agent/shared";
import { projectGroupChain } from "./scope.ts";
import type { PreferenceSettingsStore } from "../../store.ts";

// Parsing and reading back one layer's table moved to @ci-agent/shared (consolidation-plan-2026-11 1.4: the store reads
// stored tables back without importing this module); re-exported for the module's callers and tests.
export { describeIgnoreRule, ignoreRuleId, IgnoreRuleValidationError, parseIgnoreRules, storedIgnoreRules } from "@ci-agent/shared";

/**
 * review-view-design §18.2: ignore rules — a glob or a file type whose files
 * are treated as generated (large generated code the agent should not
 * organize) — kept at each §14.8 layer (system → group → project) and merged
 * so a lower layer overrides the same rule above it. Matching lives with V3
 * in `modules/review-view/diff.ts`.
 *
 * There are no tier rules: every unit is for people to read, and a rule that
 * marks code as routine invites skipping it (user decision, 2026-11-10).
 */

export interface IgnoreRuleLayers {
  system: readonly ReviewViewIgnoreRule[];
  /** The group chain, nearest first. */
  groups: ReadonlyArray<{ groupPath: string; rules: readonly ReviewViewIgnoreRule[] }>;
  project?: { projectId: number; rules: readonly ReviewViewIgnoreRule[] };
}

/**
 * §18.2.2: the project's rules first, then each group from the nearest up,
 * then the system's. A rule whose identity a lower layer also has is dropped
 * from the layer above; `off` entries only do that and are removed after.
 * Order only shows where a rule comes from: every rule ignores, so the first
 * match and any match are the same verdict.
 */
export function mergeIgnoreRules(layers: IgnoreRuleLayers): EffectiveReviewViewIgnoreRule[] {
  const ordered: Array<{ rules: readonly ReviewViewIgnoreRule[]; source: ReviewViewIgnoreRuleSource }> = [];
  if (layers.project) {
    ordered.push({ rules: layers.project.rules, source: { layer: "project", projectId: layers.project.projectId } });
  }
  for (const group of layers.groups) {
    ordered.push({ rules: group.rules, source: { layer: "group", groupPath: group.groupPath } });
  }
  ordered.push({ rules: layers.system, source: { layer: "system" } });

  const taken = new Set<string>();
  const merged: EffectiveReviewViewIgnoreRule[] = [];
  for (const layer of ordered) {
    for (const rule of layer.rules) {
      const id = ignoreRuleId(rule.match);
      if (taken.has(id)) continue;
      taken.add(id);
      if (rule.action === "off") continue;
      merged.push({ id, match: rule.match, ...(rule.note ? { note: rule.note } : {}), source: layer.source });
    }
  }
  return merged;
}

type IgnoreRuleStore = Pick<PreferenceSettingsStore, "getSystemSettings" | "listGroupSettings" | "getProjectSettings">;

/** The rows a scope merges over, nearest group first. */
export async function readIgnoreRuleLayers(
  store: IgnoreRuleStore,
  scope: { projectId?: number; groupPaths: readonly string[] },
): Promise<IgnoreRuleLayers> {
  const [system, groups, project] = await Promise.all([
    store.getSystemSettings(),
    store.listGroupSettings(scope.groupPaths),
    scope.projectId === undefined ? Promise.resolve(undefined) : store.getProjectSettings(scope.projectId),
  ]);
  return {
    system: system.reviewViewIgnoreRules,
    groups: groups.map((group) => ({ groupPath: group.groupPath, rules: group.reviewViewIgnoreRules })),
    ...(project && scope.projectId !== undefined ? { project: { projectId: scope.projectId, rules: project.reviewViewIgnoreRules } } : {}),
  };
}

/** The merged table a review of this project applies (§18.2.3: read once, at prepare). */
export async function resolveProjectIgnoreRules(
  store: IgnoreRuleStore,
  project: { id: number; pathWithNamespace: string },
): Promise<EffectiveReviewViewIgnoreRule[]> {
  return mergeIgnoreRules(await readIgnoreRuleLayers(store, { projectId: project.id, groupPaths: projectGroupChain(project.pathWithNamespace) }));
}
