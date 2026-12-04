/**
 * Pure derivations for the §15 readability layer (docs/design/review-view-design.md
 * §15.1–§15.2): the reading order and its numbering, the layout and landing
 * page, the chain bar, the overview's unit map and dependency graph, the
 * diff-first page's file order and decisions, and image previews.
 *
 * Views stored before §15 come with an order, roles and coverage filled in
 * by the read API; everything here still tolerates their absence.
 */

import type {
  DiffFile,
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
  ReviewLayout,
  UnitRiskKind,
  UnitRole,
} from "@ci-agent/shared";

import dagre from "@dagrejs/dagre";
import { SELF_ASSESSMENT_LABELS } from "@ci-agent/shared";
import { assessmentOf, filePath, needsAttention, reviewableUnits, type AssessmentKey, type ReviewIndex } from "./model.ts";

// ---------------------------------------------------------------------------
// Reading order
// ---------------------------------------------------------------------------

/** The view's order when it names every unit once, otherwise the units as stored. */
export function readingOrderOf(content: Pick<NormalizedReviewView, "units" | "readingOrder">): string[] {
  const ids = content.units.map((unit) => unit.unitId);
  const order = content.readingOrder;
  const complete = order !== undefined && order.length === ids.length && new Set(order).size === ids.length && order.every((id) => ids.includes(id));
  return complete ? order : ids;
}

/** Units in reading order. */
export function orderedUnits(content: Pick<NormalizedReviewView, "units" | "readingOrder">): NormalizedUnit[] {
  const byId = new Map(content.units.map((unit) => [unit.unitId, unit]));
  return readingOrderOf(content).map((id) => byId.get(id)!);
}

/** 1-based position of each unit in the reading order: the sidebar's and the chain bar's number. */
export function unitNumbers(content: Pick<NormalizedReviewView, "units" | "readingOrder">): Map<string, number> {
  return new Map(readingOrderOf(content).map((id, index) => [id, index + 1]));
}

/** ① … ⑳ for the guide's reading-order chain; plain numbers beyond. */
export function circledNumber(value: number): string {
  return value >= 1 && value <= 20 ? String.fromCodePoint(0x2460 + value - 1) : `${value}.`;
}

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

export const ROLE_LABELS: Record<UnitRole, string> = { core: "核心", wiring: "接线", mechanical: "机械" };

/** §18.12.1: the tag words; `full` on the unit page and overview, `short` in the sidebar. */
export const ASSESSMENT_TAGS: Record<AssessmentKey, { short: string; full: string }> = {
  defect: { short: SELF_ASSESSMENT_LABELS.defect, full: `agent：${SELF_ASSESSMENT_LABELS.defect}` },
  concern: { short: SELF_ASSESSMENT_LABELS.concern, full: `agent：${SELF_ASSESSMENT_LABELS.concern}` },
  clean: { short: SELF_ASSESSMENT_LABELS.clean, full: `agent：${SELF_ASSESSMENT_LABELS.clean}` },
  unassessed: { short: "未自评", full: "未自评" },
  generated: { short: "生成", full: "生成" },
};

export const RISK_LABELS: Record<UnitRiskKind, string> = { subtle: "隐蔽 Subtle", breaking: "破坏性 Breaking", race: "竞态 Race", perf: "性能 Perf" };

export function roleOf(unit: NormalizedUnit): UnitRole {
  return unit.role ?? (unit.tier === "static" ? "mechanical" : "core");
}

// ---------------------------------------------------------------------------
// Layout and landing (§15.1.1, §15.1.3)
// ---------------------------------------------------------------------------

/** `?layout=` overrides the view's own layout; views stored before §15 are "units". */
export function layoutOf(content: Pick<NormalizedReviewView, "layout">, params: URLSearchParams): ReviewLayout {
  const requested = params.get("layout");
  if (requested === "diff" || requested === "units") return requested;
  return content.layout ?? "units";
}

/** The landing page in the given layout. */
export function layoutSearch(layout: ReviewLayout): string {
  return `?layout=${layout}`;
}

// ---------------------------------------------------------------------------
// Chain bar (§15.1.3)
// ---------------------------------------------------------------------------

export interface Chain {
  upstream: NormalizedUnit[];
  downstream: NormalizedUnit[];
}

/** One hop each way: the units this one depends on, and the units that depend on it, in reading order. */
export function chainOf(unit: NormalizedUnit, content: Pick<NormalizedReviewView, "units" | "readingOrder">): Chain {
  const ordered = orderedUnits(content);
  const upstreamIds = new Set(unit.dependsOn ?? []);
  return {
    upstream: ordered.filter((candidate) => upstreamIds.has(candidate.unitId)),
    downstream: ordered.filter((candidate) => candidate.dependsOn?.includes(unit.unitId)),
  };
}

/** The chain bar shows at most three per side; the rest folds into「另有 N 个」. */
export const CHAIN_VISIBLE = 3;

/**
 * §18.15: the view reads outside in — `dependsOn` names where the reader
 * comes from, and the page says「从 … 进入」「接着看」「入口」. Views made
 * before keep the old wording (「上游」「下游」).
 */
export function readsOutsideIn(content: Pick<NormalizedReviewView, "readingPath">): boolean {
  return content.readingPath?.direction === "outside-in";
}

/** §18.15: the entry units of an outside-in view; empty for an older one. */
export function entryUnitIds(content: Pick<NormalizedReviewView, "readingPath">): ReadonlySet<string> {
  return new Set(readsOutsideIn(content) ? (content.readingPath?.entries ?? []) : []);
}

/** §18.15「阅读路径 i / N」: the unit's step among its group's organized units, in reading order. */
export function readingStep(unit: NormalizedUnit, content: Pick<NormalizedReviewView, "units" | "readingOrder">): { step: number; total: number } | null {
  if (unit.synthetic) return null;
  const path = orderedUnits(content).filter((candidate) => candidate.groupId === unit.groupId && !candidate.synthetic);
  const at = path.findIndex((candidate) => candidate.unitId === unit.unitId);
  return at === -1 || path.length < 2 ? null : { step: at + 1, total: path.length };
}

// ---------------------------------------------------------------------------
// Overview (§15.2)
// ---------------------------------------------------------------------------

/** §18.12.5: the units a person reads, by the agent's self-assessment; generated files are not counted. */
export interface OverviewStats {
  defect: number;
  concern: number;
  clean: number;
  unassessed: number;
  risks: number;
}

export function overviewStats(units: readonly NormalizedUnit[]): OverviewStats {
  const reviewable = reviewableUnits([...units]);
  const count = (key: AssessmentKey) => reviewable.filter((unit) => assessmentOf(unit) === key).length;
  return {
    defect: count("defect"),
    concern: count("concern"),
    clean: count("clean"),
    unassessed: count("unassessed"),
    risks: units.reduce((sum, unit) => sum + (unit.risks?.length ?? 0), 0),
  };
}

export interface UnitMapRow {
  unit: NormalizedUnit;
  number: number;
  /** Null when the diff left the lines out (§13.4 lazy loading): the count is unknown, not zero. */
  additions: number | null;
  deletions: number | null;
  paths: string[];
}

/** Added / deleted lines of some hunks; null when any of them came without its lines. */
export function hunkLineCounts(hunks: ReadonlyArray<{ lines?: Array<{ kind: string }> }>): { additions: number | null; deletions: number | null } {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    if (!hunk.lines) return { additions: null, deletions: null };
    for (const line of hunk.lines) {
      if (line.kind === "add") additions += 1;
      else if (line.kind === "del") deletions += 1;
    }
  }
  return { additions, deletions };
}

/** Added / deleted lines and the files of a unit, counted from its hunks (plus its hunkless files). */
export function unitMapRow(unit: NormalizedUnit, number: number, index: ReviewIndex, diff: DiffSnapshot): UnitMapRow {
  const paths = new Set<string>();
  const hunks = [];
  for (const hunkId of unit.hunkIds) {
    const ref = index.hunkById.get(hunkId);
    if (!ref) continue;
    paths.add(filePath(ref.file));
    hunks.push(ref.hunk);
  }
  const { additions, deletions } = hunkLineCounts(hunks);
  for (const fileId of unit.fileIds ?? []) {
    const file = diff.files.find((candidate) => candidate.fileId === fileId);
    if (file) paths.add(filePath(file));
  }
  return { unit, number, additions, deletions, paths: [...paths] };
}

export const VERDICT_LABELS = { approve: "批准", request_changes: "需要修改", needs_decision: "需要决定" } as const;

export interface GraphNode {
  unit: NormalizedUnit;
  number: number;
  column: number;
  row: number;
}

export interface DependencyGraph {
  nodes: GraphNode[];
  /** from = the unit depended on (upstream), to = the dependent. */
  edges: Array<{ from: string; to: string }>;
  columns: number;
  rows: number;
  /** Units without any dependency, left out of the drawing. */
  isolated: number;
}

/**
 * §15.2.3: only units that take part in a dependency are drawn. A node's
 * column is the length of its longest upstream path; rows follow the reading
 * order within a column.
 */
export function dependencyGraph(content: Pick<NormalizedReviewView, "units" | "readingOrder">): DependencyGraph {
  const ordered = orderedUnits(content);
  const numbers = unitNumbers(content);
  const ids = new Set(ordered.map((unit) => unit.unitId));
  const edges = ordered.flatMap((unit) =>
    (unit.dependsOn ?? []).filter((id) => ids.has(id) && id !== unit.unitId).map((id) => ({ from: id, to: unit.unitId })),
  );
  const involved = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  const depth = new Map<string, number>();
  const depthOf = (id: string, seen: Set<string>): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0; // a cycle the server would have broken; never loop
    seen.add(id);
    const upstream = edges.filter((edge) => edge.to === id).map((edge) => depthOf(edge.from, seen) + 1);
    const value = upstream.length ? Math.max(...upstream) : 0;
    depth.set(id, value);
    return value;
  };
  const rowsPerColumn = new Map<number, number>();
  const nodes: GraphNode[] = [];
  for (const unit of ordered) {
    if (!involved.has(unit.unitId)) continue;
    const column = depthOf(unit.unitId, new Set());
    const row = rowsPerColumn.get(column) ?? 0;
    rowsPerColumn.set(column, row + 1);
    nodes.push({ unit, number: numbers.get(unit.unitId)!, column, row });
  }
  return {
    nodes,
    edges,
    columns: nodes.length ? Math.max(...nodes.map((node) => node.column)) + 1 : 0,
    rows: rowsPerColumn.size ? Math.max(...rowsPerColumn.values()) : 0,
    isolated: ordered.length - involved.size,
  };
}

export interface Point {
  x: number;
  y: number;
}

/** One cubic Bézier piece of an edge; a straight run has its controls on its ends. */
export interface Cubic {
  from: Point;
  c1: Point;
  c2: Point;
  to: Point;
}

const CLUSTER_PREFIX = "cluster:";
const CLUSTER_TITLE_HALF = 9;

export interface GraphLayout {
  width: number;
  height: number;
  /** §18.13.2: the frame of each cluster, by its id (the expanded group's id). */
  clusters: Map<string, { x: number; y: number; width: number; height: number }>;
  /** Top-left corner of each node, by unit id. */
  nodes: Map<string, Point>;
  /** Each edge's route, from the upstream node's right side to the dependent's left side. */
  edges: Array<{ from: string; to: string; route: Cubic[] }>;
}

const PORT_INSET = 10;

/**
 * Lays the graph out left to right with dagre: layers by dependency, nodes
 * reordered within a layer to cut crossings, and a lane for every edge that
 * skips a layer.
 *
 * dagre's own edge points can't be drawn as they are: it clips an edge where
 * the line towards its next point leaves the node, so a steep edge enters
 * through the top or bottom and its last stretch cuts across the neighbour
 * in the same layer (!189 review). Edges are therefore re-routed: they leave
 * from the right side and enter on the left, run straight through a layer at
 * the height of dagre's lane, and bend only in the empty gaps between layers.
 */
export function layoutDependencyGraph(graph: DependencyGraph, size: GraphSize): GraphLayout {
  return layoutGraph({ nodes: graph.nodes.map((node) => ({ id: node.unit.unitId })), edges: graph.edges }, size);
}

export interface GraphSize {
  nodeWidth: number;
  nodeHeight: number;
  rankGap: number;
  nodeGap: number;
}

/**
 * The layout behind `layoutDependencyGraph`, for any nodes of one size. §18.13.2:
 * a node with a `parent` sits in that cluster (an expanded group); dagre lays
 * the cluster out as a compound node and its frame comes back in `clusters`.
 */
export function layoutGraph(
  spec: { nodes: ReadonlyArray<{ id: string; parent?: string }>; edges: ReadonlyArray<{ from: string; to: string }> },
  size: GraphSize,
): GraphLayout {
  const parents = [...new Set(spec.nodes.flatMap((node) => (node.parent ? [node.parent] : [])))];
  const g = new dagre.graphlib.Graph({ compound: parents.length > 0 });
  g.setGraph({ rankdir: "LR", ranksep: size.rankGap, nodesep: size.nodeGap, edgesep: 12, marginx: 2, marginy: 2 });
  g.setDefaultEdgeLabel(() => ({}));
  // Insert in reading order: dagre seeds each layer's order from insertion order.
  for (const node of spec.nodes) g.setNode(node.id, { width: size.nodeWidth, height: size.nodeHeight });
  for (const parent of parents) g.setNode(CLUSTER_PREFIX + parent, {});
  for (const node of spec.nodes) if (node.parent) g.setParent(node.id, CLUSTER_PREFIX + node.parent);
  for (const edge of spec.edges) g.setEdge(edge.from, edge.to);
  dagre.layout(g);
  const graph = { nodes: spec.nodes.map((node) => ({ id: node.id })), edges: spec.edges };
  const nodes = new Map<string, Point>();
  for (const node of spec.nodes) {
    const at = g.node(node.id);
    nodes.set(node.id, { x: at.x - size.nodeWidth / 2, y: at.y - size.nodeHeight / 2 });
  }
  const clusterBoxes = new Map<string, { x: number; y: number; width: number; height: number }>();
  for (const parent of parents) {
    const at = g.node(CLUSTER_PREFIX + parent);
    clusterBoxes.set(parent, { x: at.x - at.width / 2, y: at.y - at.height / 2, width: at.width, height: at.height });
  }
  // The x-extent of every layer that holds nodes; all nodes share one width.
  const layers = [...new Set([...nodes.values()].map((at) => at.x))].map((left) => ({ left, right: left + size.nodeWidth }));
  // Ports: a node's outgoing edges spread down its right side, incoming ones down its left,
  // each side ordered by where the edge heads (or comes from) so neighbouring edges don't cross at the node.
  const pointsOf = new Map(graph.edges.map((edge) => [`${edge.from}\n${edge.to}`, (g.edge(edge.from, edge.to).points ?? []) as Point[]]));
  const port = new Map<string, number>();
  const spread = (side: "out" | "in") => {
    for (const node of graph.nodes) {
      const id = node.id;
      const own = graph.edges.filter((edge) => (side === "out" ? edge.from : edge.to) === id);
      const toward = (edge: { from: string; to: string }) => {
        const points = pointsOf.get(`${edge.from}\n${edge.to}`)!;
        return (side === "out" ? points[1] : points.at(-2))?.y ?? 0;
      };
      own.sort((a, b) => toward(a) - toward(b));
      const top = nodes.get(id)!.y;
      own.forEach((edge, i) => port.set(`${side}\n${edge.from}\n${edge.to}`, top + PORT_INSET + ((size.nodeHeight - 2 * PORT_INSET) * (i + 1)) / (own.length + 1)));
    }
  };
  spread("out");
  spread("in");
  const edges = graph.edges.map((edge) => {
    const points = pointsOf.get(`${edge.from}\n${edge.to}`)!;
    const source = nodes.get(edge.from)!;
    const target = nodes.get(edge.to)!;
    const start = { x: source.x + size.nodeWidth, y: port.get(`out\n${edge.from}\n${edge.to}`)! };
    const end = { x: target.x, y: port.get(`in\n${edge.from}\n${edge.to}`)! };
    const route: Cubic[] = [];
    let at = start;
    for (const point of points.slice(1, -1)) {
      // A lane inside a layer runs straight across it; a point in a gap is just passed through.
      const layer = layers.find((span) => point.x > span.left && point.x < span.right);
      if (layer && (layer.left <= start.x || layer.right >= end.x)) continue;
      const enter = layer ? { x: layer.left, y: point.y } : { x: point.x, y: point.y };
      route.push(bend(at, enter));
      at = enter;
      if (layer) {
        const leave = { x: layer.right, y: point.y };
        route.push({ from: at, c1: at, c2: leave, to: leave });
        at = leave;
      }
    }
    route.push(bend(at, end));
    return { ...edge, route };
  });
  // dagre may put a lane just outside the node area: fit the drawing to nodes and routes alike.
  const xs = [...nodes.values()].flatMap((corner) => [corner.x, corner.x + size.nodeWidth]);
  const ys = [...nodes.values()].flatMap((corner) => [corner.y, corner.y + size.nodeHeight]);
  // A cluster's title sits on its top border (§18.13.2): keep half a line above it inside the drawing.
  for (const box of clusterBoxes.values()) xs.push(box.x, box.x + box.width), ys.push(box.y - CLUSTER_TITLE_HALF, box.y + box.height);
  for (const { route } of edges) for (const piece of route) for (const p of [piece.from, piece.c1, piece.c2, piece.to]) xs.push(p.x), ys.push(p.y);
  const dx = 2 - Math.min(...xs);
  const dy = 2 - Math.min(...ys);
  const shift = (p: Point) => ({ x: p.x + dx, y: p.y + dy });
  return {
    width: Math.ceil(Math.max(...xs) + dx + 2),
    height: Math.ceil(Math.max(...ys) + dy + 2),
    nodes: new Map([...nodes].map(([id, corner]) => [id, shift(corner)])),
    edges: edges.map((edge) => ({ ...edge, route: edge.route.map((piece) => ({ from: shift(piece.from), c1: shift(piece.c1), c2: shift(piece.c2), to: shift(piece.to) })) })),
    clusters: new Map([...clusterBoxes].map(([id, box]) => [id, { ...box, ...shift(box) }])),
  };
}

/** An S-curve with horizontal tangents at both ends; its x only moves between the two ends, so it stays in the gap. */
function bend(from: Point, to: Point): Cubic {
  const mid = (from.x + to.x) / 2;
  return { from, c1: { x: mid, y: from.y }, c2: { x: mid, y: to.y }, to };
}

export function edgePath(route: Cubic[]): string {
  if (route.length === 0) return "";
  const round = (value: number) => Math.round(value * 10) / 10;
  const point = ({ x, y }: Point) => `${round(x)} ${round(y)}`;
  return `M${point(route[0].from)}` + route.map((piece) => ` C${point(piece.c1)} ${point(piece.c2)} ${point(piece.to)}`).join("");
}

// ---------------------------------------------------------------------------
// Diff-first page (§15.1.5)
// ---------------------------------------------------------------------------

export interface Decision {
  unit: NormalizedUnit;
  /** The unit's first suggestion item, when it has one. */
  item: string | undefined;
}

/**「需要你决定」: units the agent is unsure or sure of a problem in (§18.12.5), and needs_decision ones, in reading order. */
export function decisionsOf(content: Pick<NormalizedReviewView, "units" | "readingOrder">): Decision[] {
  return orderedUnits(content)
    .filter((unit) => needsAttention(unit) || unit.suggestion.verdict === "needs_decision")
    .map((unit) => ({ unit, item: unit.suggestion.items[0]?.text }));
}

export interface OrderedFiles {
  /** Files placed with a unit: by the reading position of the unit owning their first hunk, or naming them in `fileIds`. */
  placed: Array<{ file: DiffFile; unitId: string }>;
  /** Files no unit covers (hunkless files outside every `fileIds`). */
  unassigned: DiffFile[];
}

/**
 * The full diff in reading order: a file goes where the unit owning its first
 * hunk sits in the reading order (path order within a unit, as the snapshot
 * already is); hunkless files go after the unit that names them in `fileIds`,
 * or into the trailing「未纳入单元的文件」.
 */
export function orderedFiles(diff: DiffSnapshot, content: NormalizedReviewView, index: ReviewIndex): OrderedFiles {
  const numbers = unitNumbers(content);
  const fileOwner = new Map<string, string>();
  for (const unit of content.units) {
    for (const fileId of unit.fileIds ?? []) fileOwner.set(fileId, unit.unitId);
  }
  const placed: Array<{ file: DiffFile; unitId: string; position: number; hunkless: boolean; order: number }> = [];
  const unassigned: DiffFile[] = [];
  diff.files.forEach((file, order) => {
    const owner = file.hunks.length > 0 ? index.unitByHunkId.get(file.hunks[0]!.hunkId)?.unitId : fileOwner.get(file.fileId);
    if (owner === undefined) {
      unassigned.push(file);
      return;
    }
    placed.push({ file, unitId: owner, position: numbers.get(owner) ?? Number.MAX_SAFE_INTEGER, hunkless: file.hunks.length === 0, order });
  });
  placed.sort((left, right) => left.position - right.position || Number(left.hunkless) - Number(right.hunkless) || left.order - right.order);
  return { placed: placed.map(({ file, unitId }) => ({ file, unitId })), unassigned };
}

/** The first hunk of each unit in the diff-first page's order: where its side note hangs. */
export function sideNoteHunks(placed: OrderedFiles["placed"], index: ReviewIndex): Map<string, string> {
  const notes = new Map<string, string>();
  const seen = new Set<string>();
  for (const { file } of placed) {
    for (const hunk of file.hunks) {
      const owner = index.unitByHunkId.get(hunk.hunkId);
      if (!owner || seen.has(owner.unitId)) continue;
      seen.add(owner.unitId);
      notes.set(hunk.hunkId, owner.unitId);
    }
  }
  return notes;
}

/** The DOM id of a unit's first hunk on the diff-first page, for the guide's links. */
export function firstHunkOf(unitId: string, notes: ReadonlyMap<string, string>): string | undefined {
  for (const [hunkId, owner] of notes) {
    if (owner === unitId) return hunkId;
  }
  return undefined;
}

/**
 * The hunk that holds a source line, for a jump whose line is not on screen
 * (a folded wiring hunk, a mechanical unit's file list): the new side first,
 * then the old; the given unit's hunks are preferred over the rest of the diff.
 */
export function hunkAtLine(
  diff: DiffSnapshot,
  path: string,
  line: number,
  preferred: readonly string[] = [],
): { hunkId: string; side: "old" | "new" } | null {
  const candidates: Array<{ hunkId: string; side: "old" | "new" }> = [];
  for (const file of diff.files) {
    for (const hunk of file.hunks) {
      if (file.newPath === path && line >= hunk.newStart && line < hunk.newStart + Math.max(hunk.newLines, 1)) candidates.push({ hunkId: hunk.hunkId, side: "new" });
      else if (file.oldPath === path && line >= hunk.oldStart && line < hunk.oldStart + Math.max(hunk.oldLines, 1)) candidates.push({ hunkId: hunk.hunkId, side: "old" });
    }
  }
  const rank = (candidate: { side: "old" | "new"; hunkId: string }) => (preferred.includes(candidate.hunkId) ? 0 : 2) + (candidate.side === "new" ? 0 : 1);
  return candidates.sort((left, right) => rank(left) - rank(right))[0] ?? null;
}

// ---------------------------------------------------------------------------
// Images (§15.1.4)
// ---------------------------------------------------------------------------

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico"]);

/** Whether a binary file is an image the blob route previews. */
export function isPreviewableImage(file: DiffFile): boolean {
  const path = (file.newPath ?? file.oldPath ?? "").toLowerCase();
  const match = path.match(/\.[a-z0-9]+$/);
  return file.binary && match !== null && IMAGE_EXTENSIONS.has(match[0]);
}

/** Which sides a preview shows: the new image, the old one, or both side by side. */
export function previewSides(file: DiffFile): Array<"old" | "new"> {
  if (file.change === "added") return ["new"];
  if (file.change === "deleted") return ["old"];
  return ["old", "new"];
}

export function blobUrl(viewId: string, fileId: string, side: "old" | "new"): string {
  return `/api/review-views/${encodeURIComponent(viewId)}/files/${encodeURIComponent(fileId)}/blob?side=${side}`;
}

export function imageFormat(file: DiffFile): string {
  return (file.newPath ?? file.oldPath ?? "").split(".").pop()?.toUpperCase() ?? "";
}

/** The MR's diff page, which GitLab opens on the file when given its path hash; the path is shown there anyway. */
export function mergeRequestDiffUrl(mergeRequestWebUrl: string): string {
  return `${mergeRequestWebUrl.replace(/\/$/, "")}/diffs`;
}
