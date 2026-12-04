/**
 * 三级开关解析（系统 → 群组链 → 项目，最近的显式取值优先），内核与能力模块共用
 * （consolidation-plan-2026-11 §2.3，阶段一 1.2 M5a）。审查视图开关与评审自动 resolve 开关都用它。
 * 从 modules/review-view/scope.ts 原样搬来（review-view-design §14.8），名字未改；那里保留同名再导出。
 */
import type { ReviewViewDecision, ReviewViewScopeMode, ReviewViewSystemMode } from "@ci-agent/shared";

/**
 * review-view-design §14.8: whether a scope gets review views, decided over
 * three console layers (system → group → project) under two deployment
 * overrides. Pure so the matrix is testable without a store.
 */
export interface ReviewViewLayers {
  /** `REVIEW_VIEW_ENABLED`; false outranks everything, like a system `disabled` the console cannot lift. */
  deploymentEnabled: boolean;
  /** `REVIEW_VIEW_DISABLED_PROJECTS` names the project. Only meaningful for a project. */
  operatorDisabled?: boolean;
  systemMode: ReviewViewSystemMode;
  /** The project's own mode, when the scope is a project. */
  project?: { projectId: number; mode: ReviewViewScopeMode };
  /** The group chain, nearest first (a project's own group, then its parent, …). */
  groups: ReadonlyArray<{ groupPath: string; mode: ReviewViewScopeMode }>;
}

/**
 * Deployment off → off. Operator list → off. System `disabled` → off.
 * Otherwise the nearest explicit `on` / `off` (project, then each group up the
 * chain) wins, and with none the system default applies.
 */
export function resolveReviewView(layers: ReviewViewLayers): ReviewViewDecision {
  if (!layers.deploymentEnabled) return { enabled: false, source: { layer: "deployment" } };
  if (layers.operatorDisabled) return { enabled: false, source: { layer: "operator" } };
  if (layers.systemMode === "disabled") return { enabled: false, source: { layer: "system", mode: "disabled" } };
  if (layers.project && layers.project.mode !== "inherit") {
    return { enabled: layers.project.mode === "on", source: { layer: "project", projectId: layers.project.projectId } };
  }
  for (const group of layers.groups) {
    if (group.mode !== "inherit") {
      return { enabled: group.mode === "on", source: { layer: "group", groupPath: group.groupPath } };
    }
  }
  return { enabled: layers.systemMode === "default_on", source: { layer: "system", mode: layers.systemMode } };
}

/** `a/b/c` → `["a/b/c", "a/b", "a"]`: the group itself, then each ancestor. */
export function groupChain(groupPath: string): string[] {
  const segments = groupPath.split("/").filter((segment) => segment !== "");
  const chain: string[] = [];
  for (let length = segments.length; length > 0; length -= 1) {
    chain.push(segments.slice(0, length).join("/"));
  }
  return chain;
}

/**
 * The groups a project sits in, nearest first, from its `path_with_namespace`
 * (`a/b/proj` → `["a/b", "a"]`). A personal namespace yields its user
 * namespace as a "group": no group row can exist for it, so it reads inherit.
 */
export function projectGroupChain(pathWithNamespace: string): string[] {
  const separator = pathWithNamespace.lastIndexOf("/");
  return separator > 0 ? groupChain(pathWithNamespace.slice(0, separator)) : [];
}
