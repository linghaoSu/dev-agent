import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { NormalizedReviewView, NormalizedUnit, ReviewGroup } from "@ci-agent/shared";

import { Icon } from "./icons.tsx";
import { tip } from "./Tooltip.tsx";
import type { Depth, ReviewIndex } from "./model.ts";
import { groupSearch, unitSearch, type Progress } from "./navigation.ts";
import {
  GRAPH_MIN_SCALE,
  adjacentGroup,
  drillGroups,
  edgeStroke,
  entryGroupIds,
  firstUnreadUnit,
  groupGraph,
  groupNeighbours,
  groupRollup,
  groupTone,
  isUnitDone,
  pendingPlaceholder,
  type DrillGroup,
  type GroupRollup,
} from "./groups.ts";
import { ASSESSMENT_TAGS, RISK_LABELS, ROLE_LABELS, edgePath, entryUnitIds, layoutGraph, readsOutsideIn, roleOf, unitNumbers, type Cubic, type Point } from "./readability.ts";
import { EntryTag } from "./ReadabilityViews.tsx";

/**
 * §18.13 group drill-down (docs/design/review-view-design.md): the MR level's
 * group graph and group map, the group page, and the breadcrumb that leads
 * back up. Shown only when the view has more than one group.
 */

export interface DrillState {
  index: ReviewIndex;
  viewed: ReadonlySet<string>;
  decided: ReadonlySet<string>;
}

// Smaller than the unit graph's 212 × 56 (§15.2.3) so 13 groups fit one screen at 1440 × 900 (§18.13.7).
const NODE_WIDTH = 172;
const NODE_HEIGHT = 48;
const RANK_GAP = 40;
const NODE_GAP = 14;

function ProgressBar({ progress, label }: { progress: Progress; label: string }) {
  return (
    <span aria-label={label} aria-valuemax={progress.total} aria-valuemin={0} aria-valuenow={progress.seen} className="rv-group-progress" role="progressbar">
      <i style={{ width: `${progress.total ? (progress.seen / progress.total) * 100 : 0}%` }} />
    </span>
  );
}

/** 「觉得有问题 2 · 冲突 1」: the non-zero worrying counts of a rollup, for one-line summaries. */
export function rollupFlags(rollup: GroupRollup): string[] {
  return [
    rollup.levels.defect ? `${ASSESSMENT_TAGS.defect.short} ${rollup.levels.defect}` : "",
    rollup.levels.concern ? `${ASSESSMENT_TAGS.concern.short} ${rollup.levels.concern}` : "",
    rollup.conflicts.total ? `冲突 ${rollup.conflicts.total}` : "",
  ].filter(Boolean);
}

/** A group's page; for a group still being organized, its placeholder (the raw diff). */
function groupHref(entry: { group: ReviewGroup; units: readonly NormalizedUnit[] }, depth: Depth): string {
  const placeholder = pendingPlaceholder(entry);
  return placeholder ? unitSearch(placeholder.unitId, depth) : groupSearch(entry.group.groupId, depth);
}

function statusBadge(group: ReviewGroup): ReactNode {
  if (group.status === "pending") return <span className="rv-mini-badge rv-running-badge">整理中</span>;
  if (group.status === "failed") return <span className="rv-mini-badge rv-unorganized-badge">未整理</span>;
  return null;
}

// ---------------------------------------------------------------------------
// Group graph (§18.13.2)
// ---------------------------------------------------------------------------

/** The point halfway along an edge, where its weight is written. */
function routeMidpoint(route: Cubic[]): Point {
  const piece = route[Math.floor((route.length - 1) / 2)]!;
  const t = route.length % 2 === 1 ? 0.5 : 1;
  const mt = 1 - t;
  return {
    x: mt ** 3 * piece.from.x + 3 * mt ** 2 * t * piece.c1.x + 3 * mt * t ** 2 * piece.c2.x + t ** 3 * piece.to.x,
    y: mt ** 3 * piece.from.y + 3 * mt ** 2 * t * piece.c1.y + 3 * mt * t ** 2 * piece.c2.y + t ** 3 * piece.to.y,
  };
}

function ExpandButton({ group, open, onToggle }: { group: ReviewGroup; open: boolean; onToggle: (groupId: string, open: boolean) => void }) {
  if (group.status === "pending") return null;
  return (
    <button
      aria-expanded={open}
      aria-label={open ? `收起「${group.title}」` : `展开「${group.title}」的单元`}
      className="rv-group-node-toggle"
      onClick={() => onToggle(group.groupId, !open)}
      type="button"
    >
      {open ? "⊖" : "⊕"}
    </button>
  );
}

/** One collapsed group: ⊕, its title (to the group page), its size and progress; outline by its heaviest self-assessment. */
function GroupNodeBody({
  entry,
  rollup,
  depth,
  onToggle,
  number,
  isEntry = false,
}: {
  entry: { group: ReviewGroup; units: NormalizedUnit[] };
  rollup: GroupRollup;
  depth: Depth;
  onToggle: (groupId: string, open: boolean) => void;
  /** Its place in reading order, when groups are laid out in that order. */
  number?: number;
  /** §18.15: an entry group of an outside-in view. */
  isEntry?: boolean;
}) {
  const { group } = entry;
  return (
    <div className={`rv-group-node rv-tone-${groupTone(rollup.levels)}`} data-group={group.groupId}>
      <ExpandButton group={group} onToggle={onToggle} open={false} />
      <span className="rv-group-node-text">
        <Link className="rv-group-node-title" to={groupHref(entry, depth)} {...tip(group.summary || group.title)}>
          {number !== undefined ? <span className="rv-faint">{number} </span> : null}
          {isEntry ? <EntryTag title="入口组：从这一组开始读" /> : null}
          {group.title}
        </Link>
        <span className="rv-group-node-meta">
          {rollup.units} 个单元 · 已看完 {rollup.progress.seen}/{rollup.progress.total}
          {statusBadge(group)}
        </span>
      </span>
    </div>
  );
}

export function GroupGraphView({
  content,
  expanded,
  onToggle,
  depth,
  state,
  numbers,
}: {
  content: NormalizedReviewView;
  expanded: ReadonlySet<string>;
  onToggle: (groupId: string, open: boolean) => void;
  depth: Depth;
  state: DrillState;
  numbers: Map<string, number>;
}) {
  const graph = groupGraph(content, expanded);
  const outsideIn = readsOutsideIn(content);
  const entryGroups = entryGroupIds(content);
  const entryUnits = entryUnitIds(content);
  const rollupOf = (units: NormalizedUnit[]) => groupRollup(units, state.index, state.viewed, state.decided);
  const layout = graph.nodes.length
    ? layoutGraph(
        { nodes: graph.nodes.map((node) => (node.kind === "unit" ? { id: node.id, parent: node.group.groupId } : { id: node.id })), edges: graph.edges },
        { nodeWidth: NODE_WIDTH, nodeHeight: NODE_HEIGHT, rankGap: RANK_GAP, nodeGap: NODE_GAP },
      )
    : null;
  const weightOf = new Map(graph.edges.map((edge) => [`${edge.from}\n${edge.to}`, edge.weight]));
  const readingPosition = new Map(
    drillGroups(content)
      .filter((entry) => !entry.handled)
      .map((entry, index) => [entry.group.groupId, index + 1]),
  );
  const clusterCount = graph.clusters.length;
  return (
    <figure className="rv-dep-graph rv-group-graph">
      {layout ? (
        <div className="rv-dep-graph-scroll">
          <svg
            aria-label={`分组依赖图：${graph.nodes.length - graph.nodes.filter((node) => node.kind === "unit").length} 个组${clusterCount ? `，展开了 ${clusterCount} 个组` : ""}、${graph.edges.length} 条依赖`}
            role="img"
            style={{ width: "100%", maxWidth: layout.width, minWidth: Math.round(layout.width * GRAPH_MIN_SCALE) }}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
          >
            <defs>
              <marker id="rv-group-arrow" markerHeight="7" markerUnits="userSpaceOnUse" markerWidth="7" orient="auto" refX="6" refY="3.5">
                <path className="rv-dep-arrow" d="M0 0 7 3.5 0 7z" />
              </marker>
            </defs>
            {graph.clusters.map((group) => {
              const box = layout.clusters.get(group.groupId)!;
              return (
                <g key={group.groupId}>
                  <rect className="rv-group-cluster" height={box.height} rx="8" width={box.width} x={box.x} y={box.y} />
                  <foreignObject height={18} width={Math.max(box.width - 20, 40)} x={box.x + 10} y={box.y - 9}>
                    <div className="rv-group-cluster-title">
                      <ExpandButton group={group} onToggle={onToggle} open />
                      <Link to={groupSearch(group.groupId, depth)}>{group.title}</Link>
                    </div>
                  </foreignObject>
                </g>
              );
            })}
            {layout.edges.map((edge) => {
              const weight = weightOf.get(`${edge.from}\n${edge.to}`) ?? 1;
              const middle = routeMidpoint(edge.route);
              // Weight 0: declared by the plan between groups, no unit pair behind it — dashed, no count.
              const edgeClass = weight === 0 ? "rv-dep-edge rv-edge-declared" : `rv-dep-edge rv-edge-w${edgeStroke(weight)}`;
              return (
                <g key={`${edge.from}-${edge.to}`}>
                  <path className={edgeClass} d={edgePath(edge.route)} markerEnd="url(#rv-group-arrow)" />
                  {weight >= 2 ? (
                    <g className="rv-edge-weight">
                      <rect height="16" rx="8" width={weight >= 10 ? 24 : 18} x={middle.x - (weight >= 10 ? 12 : 9)} y={middle.y - 8} />
                      <text dominantBaseline="central" textAnchor="middle" x={middle.x} y={middle.y}>
                        {weight}
                      </text>
                    </g>
                  ) : null}
                </g>
              );
            })}
            {graph.nodes.map((node) => {
              const at = layout.nodes.get(node.id)!;
              if (node.kind === "group") {
                return (
                  <foreignObject height={NODE_HEIGHT} key={node.id} width={NODE_WIDTH} x={at.x} y={at.y}>
                    <GroupNodeBody depth={depth} entry={node} isEntry={entryGroups.has(node.group.groupId)} onToggle={onToggle} rollup={rollupOf(node.units)} />
                  </foreignObject>
                );
              }
              const role = roleOf(node.unit);
              const done = isUnitDone(node.unit, state.index, state.viewed, state.decided);
              return (
                <a href={unitSearch(node.unit.unitId, depth)} key={node.id}>
                  <title>{`${numbers.get(node.unit.unitId) ?? ""} ${node.unit.title}（${ROLE_LABELS[role]}）`}</title>
                  <rect className={`rv-dep-node rv-role-${role}`} height={NODE_HEIGHT} rx="6" width={NODE_WIDTH} x={at.x} y={at.y} />
                  <foreignObject height={NODE_HEIGHT} width={NODE_WIDTH} x={at.x} y={at.y}>
                    <div className="rv-dep-label">
                      <span className="rv-faint">{numbers.get(node.unit.unitId)}</span>
                      {entryUnits.has(node.unit.unitId) ? <EntryTag /> : null}
                      <span>{node.unit.title}</span>
                      {done ? <Icon className="rv-unit-done" name="check" /> : null}
                    </div>
                  </foreignObject>
                </a>
              );
            })}
          </svg>
        </div>
      ) : null}
      {graph.isolated.length > 0 ? (
        <div className={graph.unlinked ? "rv-isolated-groups rv-reading-order-groups" : "rv-isolated-groups"}>
          {/* !219 review: a view without any known dependency between groups is laid out in reading order, never called independent. */}
          <span className="rv-isolated-label">
            {graph.unlinked ? (layout ? "其他组 · 按推荐阅读顺序" : "这个视图没有记录组之间的依赖，按推荐阅读顺序排列") : "独立的组"}
          </span>
          <div className="rv-isolated-list">
            {graph.isolated.map((entry) => (
              <GroupNodeBody
                depth={depth}
                entry={entry}
                key={entry.group.groupId}
                onToggle={onToggle}
                rollup={rollupOf(entry.units)}
                {...(graph.unlinked ? { number: readingPosition.get(entry.group.groupId)! } : {})}
              />
            ))}
          </div>
        </div>
      ) : null}
      <figcaption>
        <span className="rv-dep-legend rv-tone-defect">有确定的问题</span>
        <span className="rv-dep-legend rv-tone-concern">有觉得的问题</span>
        <span className="rv-dep-legend rv-tone-neutral">其他</span>
        <span>
          {graph.unlinked
            ? "点 ⊕ 展开组的单元和组内依赖"
            : outsideIn
              ? "箭头从调用方指向被调用方：从入口组往里读，数字是连接的单元对数，虚线是规划时声明的组间关系；点 ⊕ 在图里展开组的单元"
              : "箭头指向依赖它的下游组，数字是依赖的单元对数，虚线是规划时声明的组间依赖；点 ⊕ 在图里展开组的单元"}
        </span>
      </figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------------------
// Group map (§18.13.1): one row per group at the MR level
// ---------------------------------------------------------------------------

/** 「要修改 1 · 要决定 2」; empty when every unit is approve. */
function verdictSummary(rollup: GroupRollup): string {
  return [
    rollup.verdicts.requestChanges ? `要修改 ${rollup.verdicts.requestChanges}` : "",
    rollup.verdicts.needsDecision ? `要决定 ${rollup.verdicts.needsDecision}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function RollupCells({ rollup }: { rollup: GroupRollup }) {
  const levels = (["defect", "concern", "clean", "unassessed"] as const).filter((level) => rollup.levels[level] > 0);
  return (
    <>
      <span className="rv-group-map-levels" role="cell">
        {levels.map((level) => (
          <span className={`rv-assess-count rv-assess-${level}`} key={level} {...tip(ASSESSMENT_TAGS[level].full)}>
            {ASSESSMENT_TAGS[level].short} {rollup.levels[level]}
          </span>
        ))}
      </span>
      <span role="cell">{rollup.conflicts.total ? <span className="rv-mini-badge rv-conflict-badge">冲突 {rollup.conflicts.total}</span> : <span className="rv-faint">—</span>}</span>
      <span role="cell">
        {rollup.risks.length ? rollup.risks.map((risk) => `${RISK_LABELS[risk.kind].split(" ")[0]} ×${risk.count}`).join(" · ") : <span className="rv-faint">—</span>}
      </span>
      <span role="cell">{verdictSummary(rollup) || <span className="rv-faint">—</span>}</span>
    </>
  );
}

export function GroupMap({ groups, state, depth }: { groups: DrillGroup[]; state: DrillState; depth: Depth }) {
  const main = groups.filter((entry) => !entry.handled);
  const handled = groups.filter((entry) => entry.handled);
  return (
    <div className="rv-unit-map rv-group-map" role="table">
      <div className="rv-unit-map-row rv-unit-map-head" role="row">
        <span role="columnheader">组</span>
        <span role="columnheader">规模</span>
        <span role="columnheader">自评</span>
        <span role="columnheader">冲突</span>
        <span role="columnheader">风险</span>
        <span role="columnheader">结论</span>
        <span role="columnheader">进度</span>
      </div>
      {main.map((entry) => {
        const rollup = groupRollup(entry.units, state.index, state.viewed, state.decided);
        return (
          <div className="rv-unit-map-row" data-group={entry.group.groupId} key={entry.group.groupId} role="row">
            <span role="cell">
              <Link to={groupHref(entry, depth)}>{entry.group.title}</Link>
              {statusBadge(entry.group)}
            </span>
            <span className="rv-muted" role="cell">
              {rollup.units} 单元 · {rollup.hunks} hunk
            </span>
            <RollupCells rollup={rollup} />
            <span className="rv-group-map-progress" role="cell">
              <ProgressBar label={`${entry.group.title} 已看完进度`} progress={rollup.progress} />
              <span className="rv-faint">
                {rollup.progress.seen}/{rollup.progress.total}
              </span>
            </span>
          </div>
        );
      })}
      {handled.map((entry) => (
        <div className="rv-unit-map-row rv-synthetic-group" key={entry.group.groupId} role="row">
          <span role="cell">{entry.group.title}</span>
          <span className="rv-muted" role="cell">
            {entry.units.reduce((sum, unit) => sum + unit.hunkCount, 0)} hunk
          </span>
          <span className="rv-faint" role="cell">
            生成 · 不计进度
          </span>
          <span role="cell" />
          <span role="cell" />
          <span role="cell" />
          <span role="cell" />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Breadcrumb (§18.13.5)
// ---------------------------------------------------------------------------

export function Breadcrumb({ homeHref, group, depth }: { homeHref: string; group: ReviewGroup; depth?: Depth | undefined }) {
  return (
    <nav aria-label="位置" className="rv-breadcrumb">
      <Link to={homeHref}>总览</Link>
      <span aria-hidden="true">›</span>
      <Link to={groupSearch(group.groupId, depth)}>{group.title}</Link>
    </nav>
  );
}

// ---------------------------------------------------------------------------
// Group page (§18.13.1, §18.13.6)
// ---------------------------------------------------------------------------

export function GroupPage({
  content,
  entry,
  state,
  depth,
  homeHref,
  unitMap,
  unitGraph,
}: {
  content: NormalizedReviewView;
  entry: DrillGroup;
  state: DrillState;
  depth: Depth;
  homeHref: string;
  /** The group's own unit map and dependency graph (ReadabilityViews), rendered by the caller. */
  unitMap: ReactNode;
  unitGraph: ReactNode;
}) {
  const { group } = entry;
  const rollup = groupRollup(entry.units, state.index, state.viewed, state.decided);
  const start = firstUnreadUnit(entry.units, state.index, state.viewed, state.decided);
  const neighbours = groupNeighbours(content, group.groupId);
  // §18.15: an outside-in group starts from its entry; the button names it until the reader has begun.
  const outsideIn = readsOutsideIn(content);
  const entryUnits = entryUnitIds(content);
  const entryUnit = outsideIn ? entry.units.find((unit) => entryUnits.has(unit.unitId)) : undefined;
  const fromEntry = entryUnit && start && !start.allDone && rollup.progress.seen === 0 && start.unit.unitId === entryUnit.unitId;
  const placeholder = pendingPlaceholder(entry);
  const entryOf = (target: ReviewGroup) => drillGroups(content).find((candidate) => candidate.group.groupId === target.groupId) ?? { group: target, units: [] };
  const previous = adjacentGroup(content, group.groupId, -1);
  const next = adjacentGroup(content, group.groupId, 1);
  const lines = rollup.additions === null ? "改动行按需加载" : `+${rollup.additions} −${rollup.deletions}`;
  const neighbourLinks = (items: Array<{ group: ReviewGroup; weight: number }>) =>
    items.map((item) => (
      <Link className="rv-chain-link" key={item.group.groupId} to={groupHref(entryOf(item.group), depth)}>
        {item.group.title}
        {item.weight >= 2 ? <span className="rv-faint"> ×{item.weight}</span> : null}
      </Link>
    ));
  return (
    <div className="rv-overview rv-group-page">
      <div className="rv-eyebrow">
        <Icon name="layers" />
        <Breadcrumb depth={depth} group={group} homeHref={homeHref} />
        {statusBadge(group)}
      </div>
      <section className="rv-card rv-overview-intent">
        <div className="rv-card-heading">
          <h1>{group.title}</h1>
          <span className="rv-small rv-faint">
            {rollup.units} 个单元 · {rollup.hunks} 个 hunk · {lines}
          </span>
        </div>
        {group.summary ? <p className="rv-overview-lead">{group.summary}</p> : null}
        <dl className="rv-overview-stats">
          {(["defect", "concern", "clean", "unassessed"] as const).map((level) => (
            <div key={level}>
              <dt>{ASSESSMENT_TAGS[level].full}</dt>
              <dd>{rollup.levels[level]}</dd>
            </div>
          ))}
          <div>
            <dt>冲突（未定）</dt>
            <dd>
              {rollup.conflicts.total}
              {rollup.conflicts.total ? <span className="rv-faint rv-small">（{rollup.conflicts.open}）</span> : null}
            </dd>
          </div>
          <div>
            <dt>要修改 / 要决定</dt>
            <dd>
              {rollup.verdicts.requestChanges} / {rollup.verdicts.needsDecision}
            </dd>
          </div>
        </dl>
        {rollup.risks.length ? (
          <p className="rv-small rv-muted">风险：{rollup.risks.map((risk) => `${RISK_LABELS[risk.kind].split(" ")[0]} ×${risk.count}`).join(" · ")}</p>
        ) : null}
        <div className="rv-group-start">
          <span className="rv-group-start-progress">
            <span>
              已看完 {rollup.progress.seen}/{rollup.progress.total}
            </span>
            <ProgressBar label={`${group.title} 已看完进度`} progress={rollup.progress} />
          </span>
          {placeholder ? (
            <Link className="rv-btn rv-primary" to={unitSearch(placeholder.unitId, depth)}>
              这一组还在整理 · 查看原始 diff <Icon name="arrow" />
            </Link>
          ) : start ? (
            <Link className="rv-btn rv-primary" to={unitSearch(start.unit.unitId, depth)}>
              {fromEntry
                ? `从入口开始：${unitNumbers(content).get(entryUnit.unitId) ?? ""} ${entryUnit.title}`
                : start.allDone
                  ? "重新浏览"
                  : rollup.progress.seen > 0
                    ? "继续阅读"
                    : "开始阅读"}{" "}
              <Icon name="arrow" />
            </Link>
          ) : null}
        </div>
      </section>
      {neighbours.upstream.length || neighbours.downstream.length ? (
        <nav aria-label="组的依赖" className="rv-chain-bar rv-group-neighbours">
          {neighbours.upstream.length ? (
            <>
              <span className="rv-chain-label">{outsideIn ? "从这些组进入" : "本组依赖"}</span>
              {neighbourLinks(neighbours.upstream)}
              <Icon name="arrow" />
            </>
          ) : null}
          <span className="rv-chain-self">本组</span>
          {neighbours.downstream.length ? (
            <>
              <Icon name="arrow" />
              <span className="rv-chain-label">{outsideIn ? "接着看这些组" : "依赖本组"}</span>
              {neighbourLinks(neighbours.downstream)}
            </>
          ) : null}
        </nav>
      ) : null}
      <section className="rv-overview-section">
        <div className="rv-section-heading">
          <h2>单元地图</h2>
          <span className="rv-small rv-faint">按阅读顺序 · 点击单元继续审查</span>
        </div>
        {unitMap}
      </section>
      <section className="rv-overview-section">
        <div className="rv-section-heading">
          <h2>组内依赖</h2>
          {outsideIn ? <span className="rv-small rv-faint">箭头从入口指向它调用的单元，按序号由外向内读</span> : null}
        </div>
        {unitGraph}
      </section>
      <nav aria-label="相邻的组" className="rv-group-pager">
        {previous ? (
          <Link to={groupHref(entryOf(previous), depth)}>
            <span className="rv-faint">上一组</span> {previous.title}
          </Link>
        ) : (
          <span />
        )}
        {next ? (
          <Link to={groupHref(entryOf(next), depth)}>
            <span className="rv-faint">下一组</span> {next.title} <Icon name="arrow" />
          </Link>
        ) : (
          <Link to={homeHref}>
            回到总览 <Icon name="arrow" />
          </Link>
        )}
      </nav>
    </div>
  );
}

