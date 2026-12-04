/**
 * §18.13 group drill-down, the pure half: unit-based progress, a group's
 * rollup, the group-level dependency graph (with groups expanded in place),
 * and reading-order navigation across groups.
 *
 * Everything is derived from what a view already stores (`groups`, the units'
 * `dependsOn`, `selfAssessment`, `conflicts`, `risks`, `suggestion`), so views
 * made before §18.13 get the drill-down without a migration (§18.13.11).
 */

import type { DiffSnapshot, NormalizedReviewView, NormalizedUnit, ReviewGroup, UnitRisk } from "@ci-agent/shared";

import { assessmentOf, isReviewable, viewableHunkIds, type AssessmentKey, type ReviewIndex } from "./model.ts";
import type { Progress } from "./navigation.ts";
import { hunkLineCounts, orderedUnits, readsOutsideIn } from "./readability.ts";

// ---------------------------------------------------------------------------
// Progress (§18.13.4): counted in units
// ---------------------------------------------------------------------------

/**
 * A unit is「已看完」once decided, or once every hunk of it outside generated
 * files is ticked「已看」. A unit with no such hunk (only `fileIds`: binary,
 * pure rename) has nothing to tick and counts as done.
 */
export function isUnitDone(unit: NormalizedUnit, index: ReviewIndex, viewed: ReadonlySet<string>, decided: ReadonlySet<string>): boolean {
  if (decided.has(unit.unitId)) return true;
  return viewableHunkIds(unit, index).every((hunkId) => viewed.has(hunkId));
}

/** 已看完 x/y over the reviewable units (not generated, not a placeholder) among `units`. */
export function unitProgress(units: readonly NormalizedUnit[], index: ReviewIndex, viewed: ReadonlySet<string>, decided: ReadonlySet<string>): Progress {
  const reviewable = units.filter(isReviewable);
  return { seen: reviewable.filter((unit) => isUnitDone(unit, index, viewed, decided)).length, total: reviewable.length };
}

/** Hunks in generated files: outside every「已看 N/M」, named in its tooltip. */
export function generatedHunkCount(diff: DiffSnapshot): number {
  return diff.files.filter((file) => file.generated).reduce((sum, file) => sum + file.hunks.length, 0);
}

// ---------------------------------------------------------------------------
// Groups of the drill-down
// ---------------------------------------------------------------------------

/** The server's「生成文件」group, and any group of only generated units: outside the graph and the progress. */
export function isHandledGroup(units: readonly NormalizedUnit[]): boolean {
  return units.length > 0 && units.every((unit) => unit.tier === "static");
}

export interface DrillGroup {
  group: ReviewGroup;
  /** In reading order. */
  units: NormalizedUnit[];
  handled: boolean;
}

/**
 * The view's groups with their units in reading order. Units no group names
 * (a malformed stored view) are left out here; the sidebar's own
 * `groupEntries` still lists them under「其他单元」.
 */
export function drillGroups(content: NormalizedReviewView): DrillGroup[] {
  const ordered = orderedUnits(content);
  const position = new Map(ordered.map((unit, index) => [unit.unitId, index]));
  const byId = new Map(content.units.map((unit) => [unit.unitId, unit]));
  return (content.groups ?? []).map((group) => {
    const units = group.unitIds
      .map((id) => byId.get(id))
      .filter((unit): unit is NormalizedUnit => unit !== undefined)
      .sort((left, right) => (position.get(left.unitId) ?? 0) - (position.get(right.unitId) ?? 0));
    return { group, units, handled: isHandledGroup(units) };
  });
}

export function groupById(content: NormalizedReviewView, groupId: string): DrillGroup | undefined {
  return drillGroups(content).find((entry) => entry.group.groupId === groupId);
}

// ---------------------------------------------------------------------------
// Rollup (§18.13.6)
// ---------------------------------------------------------------------------

export interface GroupRollup {
  /** Reviewable units. */
  units: number;
  /** Hunks outside generated files. */
  hunks: number;
  /** Null when some hunk came without its lines (§13.4). */
  additions: number | null;
  deletions: number | null;
  levels: Record<AssessmentKey, number>;
  conflicts: { open: number; total: number };
  /** Risk kinds with their count, most frequent first. */
  risks: Array<{ kind: UnitRisk["kind"]; count: number }>;
  verdicts: { requestChanges: number; needsDecision: number };
  progress: Progress;
}

export function groupRollup(units: readonly NormalizedUnit[], index: ReviewIndex, viewed: ReadonlySet<string>, decided: ReadonlySet<string>): GroupRollup {
  const reviewable = units.filter(isReviewable);
  const levels: Record<AssessmentKey, number> = { defect: 0, concern: 0, clean: 0, unassessed: 0, generated: 0 };
  const risks = new Map<UnitRisk["kind"], number>();
  let hunks = 0;
  const lined = [];
  let open = 0;
  let total = 0;
  let requestChanges = 0;
  let needsDecision = 0;
  for (const unit of reviewable) {
    levels[assessmentOf(unit)] += 1;
    const ids = viewableHunkIds(unit, index);
    hunks += ids.length;
    for (const id of ids) lined.push(index.hunkById.get(id)!.hunk);
    total += unit.conflicts.length;
    open += unit.conflicts.filter((conflict) => conflict.current === null).length;
    for (const risk of unit.risks ?? []) risks.set(risk.kind, (risks.get(risk.kind) ?? 0) + 1);
    if (unit.suggestion.verdict === "request_changes") requestChanges += 1;
    if (unit.suggestion.verdict === "needs_decision") needsDecision += 1;
  }
  const { additions, deletions } = hunkLineCounts(lined);
  return {
    units: reviewable.length,
    hunks,
    additions,
    deletions,
    levels,
    conflicts: { open, total },
    risks: [...risks].map(([kind, count]) => ({ kind, count })).sort((left, right) => right.count - left.count),
    verdicts: { requestChanges, needsDecision },
    progress: unitProgress(units, index, viewed, decided),
  };
}

/** The outline of a group node: its heaviest self-assessment (§18.13.2). */
export function groupTone(levels: Record<AssessmentKey, number>): "defect" | "concern" | "neutral" {
  if (levels.defect > 0) return "defect";
  if (levels.concern > 0) return "concern";
  return "neutral";
}

// ---------------------------------------------------------------------------
// Group graph (§18.13.2)
// ---------------------------------------------------------------------------

export const GROUP_NODE_PREFIX = "group:";

export type GroupGraphNode =
  | { id: string; kind: "group"; group: ReviewGroup; units: NormalizedUnit[] }
  | { id: string; kind: "unit"; group: ReviewGroup; unit: NormalizedUnit };

export interface GroupGraphEdge {
  /** Node ids: `group:<groupId>` for a collapsed group, the unit id inside an expanded one. */
  from: string;
  to: string;
  /** Unit pairs behind the edge; 0 for an edge only the plan's group `dependsOn` declares. */
  weight: number;
}

export interface GroupGraph {
  /** Drawn by dagre: collapsed groups with an edge, and every unit of an expanded group. */
  nodes: GroupGraphNode[];
  edges: GroupGraphEdge[];
  /** Expanded groups, drawn as a framed cluster around their units. */
  clusters: ReviewGroup[];
  /** Collapsed groups without any cross-group dependency: the「独立的组」row. */
  isolated: Array<{ group: ReviewGroup; units: NormalizedUnit[] }>;
  /**
   * No dependency between groups is known at all — every batched view made
   * before the plan declared group `dependsOn`: unit rounds see only their own
   * group (§13.2). The groups are then laid out in reading order instead.
   */
  unlinked: boolean;
}

/**
 * Nodes are groups, edges the units' `dependsOn` across groups, merged per
 * pair of groups with the number of unit pairs as weight. An expanded group
 * is replaced by its units: edges inside it are drawn unit to unit, and the
 * aggregated edges touching it are split back onto the units that actually
 * depend or are depended on (still merged per unit and outside node).
 * Generated-only groups are left out; a pending group is a plain node and
 * cannot be expanded (its one unit is a placeholder).
 */
export function groupGraph(content: NormalizedReviewView, expanded: ReadonlySet<string>): GroupGraph {
  const groups = drillGroups(content).filter((entry) => !entry.handled && entry.units.length > 0);
  const open = (entry: DrillGroup) => expanded.has(entry.group.groupId) && entry.group.status !== "pending";
  const owner = new Map<string, string>();
  const unitGroup = new Map<string, string>();
  for (const entry of groups) {
    for (const unit of entry.units) {
      owner.set(unit.unitId, open(entry) ? unit.unitId : GROUP_NODE_PREFIX + entry.group.groupId);
      unitGroup.set(unit.unitId, entry.group.groupId);
    }
  }
  const groupOfNode = (id: string) => (id.startsWith(GROUP_NODE_PREFIX) ? id.slice(GROUP_NODE_PREFIX.length) : unitGroup.get(id));
  const weights = new Map<string, GroupGraphEdge>();
  for (const entry of groups) {
    for (const unit of entry.units) {
      for (const upstream of unit.dependsOn ?? []) {
        const from = owner.get(upstream);
        const to = owner.get(unit.unitId)!;
        if (from === undefined || upstream === unit.unitId || from === to) continue;
        const key = `${from}\n${to}`;
        const edge = weights.get(key);
        if (edge) edge.weight += 1;
        else weights.set(key, { from, to, weight: 1 });
      }
    }
  }
  // The plan's group-level dependencies (§18.13.2): drawn where no unit pair backs them, with weight 0.
  // An expanded end attaches to the group's first unit in reading order.
  const byGroup = new Map(groups.map((entry) => [entry.group.groupId, entry]));
  const anchor = (entry: DrillGroup) => (open(entry) ? entry.units[0]!.unitId : GROUP_NODE_PREFIX + entry.group.groupId);
  for (const entry of groups) {
    for (const upstreamId of entry.group.dependsOn ?? []) {
      const upstream = byGroup.get(upstreamId);
      if (!upstream || upstream === entry) continue;
      const from = anchor(upstream);
      const to = anchor(entry);
      const pairCovered = [...weights.values()].some((edge) => groupOfNode(edge.from) === upstreamId && groupOfNode(edge.to) === entry.group.groupId);
      if (!pairCovered && !weights.has(`${from}\n${to}`)) weights.set(`${from}\n${to}`, { from, to, weight: 0 });
    }
  }
  const edges = [...weights.values()];
  const linked = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  const nodes: GroupGraphNode[] = [];
  const clusters: ReviewGroup[] = [];
  const isolated: GroupGraph["isolated"] = [];
  for (const entry of groups) {
    if (open(entry)) {
      clusters.push(entry.group);
      for (const unit of entry.units) nodes.push({ id: unit.unitId, kind: "unit", group: entry.group, unit });
      continue;
    }
    const id = GROUP_NODE_PREFIX + entry.group.groupId;
    if (linked.has(id)) nodes.push({ id, kind: "group", group: entry.group, units: entry.units });
    else isolated.push({ group: entry.group, units: entry.units });
  }
  return { nodes, edges, clusters, isolated, unlinked: edges.length === 0 };
}

/**
 * §18.15: entry groups of an outside-in view — on the group graph, groups
 * with an edge going out and none coming in. Empty for an older view.
 */
export function entryGroupIds(content: NormalizedReviewView): ReadonlySet<string> {
  if (!readsOutsideIn(content)) return new Set();
  const graph = groupGraph(content, new Set());
  const into = new Set(graph.edges.map((edge) => edge.to));
  return new Set(
    graph.edges
      .map((edge) => edge.from)
      .filter((id) => id.startsWith(GROUP_NODE_PREFIX) && !into.has(id))
      .map((id) => id.slice(GROUP_NODE_PREFIX.length)),
  );
}

/** §18.13.2 edge stroke: 1 px for one unit pair, 2 px for 2–3, 3 px from 4. */
export function edgeStroke(weight: number): 1 | 2 | 3 {
  return weight >= 4 ? 3 : weight >= 2 ? 2 : 1;
}

/**
 * §18.13.2 fit to one screen: the drawing follows the container's width, never
 * wider than its natural size and never below 70 % of it (narrower scrolls).
 */
export const GRAPH_MIN_SCALE = 0.7;

// ---------------------------------------------------------------------------
// Navigation (§18.13.5)
// ---------------------------------------------------------------------------

/** The units a reader steps through: organized and reviewable, in reading order, across groups. */
export function readingSequence(content: NormalizedReviewView): NormalizedUnit[] {
  // The order of the whole content first: dropping placeholders before would make `readingOrder` incomplete
  // and fall back to the stored order (!219 review).
  return orderedUnits(content).filter(isReviewable);
}

export interface Step {
  unit: NormalizedUnit;
  /** Set when the step leaves the current unit's group: the group it enters. */
  entersGroup?: ReviewGroup;
}

/** The next (`1`) or previous (`-1`) unit in reading order; null at either end. */
export function adjacentUnit(content: NormalizedReviewView, unitId: string, direction: 1 | -1): Step | null {
  const sequence = readingSequence(content);
  const at = sequence.findIndex((unit) => unit.unitId === unitId);
  // A unit outside the sequence (generated, placeholder): start from the beginning.
  const target = at === -1 ? (direction === 1 ? sequence[0] : undefined) : sequence[at + direction];
  if (!target) return null;
  const current = content.units.find((unit) => unit.unitId === unitId);
  if (current && current.groupId !== target.groupId) {
    const group = content.groups?.find((candidate) => candidate.groupId === target.groupId);
    if (group) return { unit: target, entersGroup: group };
  }
  return { unit: target };
}

/** 「开始阅读」: the group's first unit not done yet, or its first unit once all are done. */
export function firstUnreadUnit(units: readonly NormalizedUnit[], index: ReviewIndex, viewed: ReadonlySet<string>, decided: ReadonlySet<string>): { unit: NormalizedUnit; allDone: boolean } | null {
  const reviewable = units.filter(isReviewable);
  if (reviewable.length === 0) return null;
  const unread = reviewable.find((unit) => !isUnitDone(unit, index, viewed, decided));
  return unread ? { unit: unread, allDone: false } : { unit: reviewable[0]!, allDone: true };
}

/** The previous / next group with something to read, for the group page's footer. */
export function adjacentGroup(content: NormalizedReviewView, groupId: string, direction: 1 | -1): ReviewGroup | null {
  const groups = drillGroups(content).filter((entry) => !entry.handled);
  const at = groups.findIndex((entry) => entry.group.groupId === groupId);
  return at === -1 ? null : (groups[at + direction]?.group ?? null);
}

/** Cross-group neighbours of a group with their weights: the groups it depends on, and those depending on it. */
export function groupNeighbours(content: NormalizedReviewView, groupId: string): { upstream: Array<{ group: ReviewGroup; weight: number }>; downstream: Array<{ group: ReviewGroup; weight: number }> } {
  const graph = groupGraph(content, new Set());
  const byId = new Map((content.groups ?? []).map((group) => [group.groupId, group]));
  // Weight 0 (declared by the plan only) is listed too: the group page shows it without a count.
  const self = GROUP_NODE_PREFIX + groupId;
  const groupOf = (id: string) => byId.get(id.slice(GROUP_NODE_PREFIX.length))!;
  return {
    upstream: graph.edges.filter((edge) => edge.to === self).map((edge) => ({ group: groupOf(edge.from), weight: edge.weight })),
    downstream: graph.edges.filter((edge) => edge.from === self).map((edge) => ({ group: groupOf(edge.to), weight: edge.weight })),
  };
}

/**
 * Where a group's links go: its page, or — for a group still being organized
 * (§17.1) — straight to its placeholder, the raw diff that turns into the
 * group's first unit once done (!219 review).
 */
export function pendingPlaceholder(entry: { group: ReviewGroup; units: readonly NormalizedUnit[] }): NormalizedUnit | undefined {
  return entry.group.status === "pending" ? entry.units.find((unit) => unit.placeholder) : undefined;
}
